-- The site-vs-model table again, with the receive-lag fix (RECEIVE_LAG_SECONDS,
-- network_state.py). lgbm_exp is the old expanding model, lgbm_exp_lag the same
-- training rule with anchors known only once the collector had the ping. Rows are
-- those where MTS, both expanding models and the 7 day lgbm all predicted.
-- Written before the lgbm_exp_lag result was seen.
--
-- The README's headline tables: MTS, what the site shows, and the LightGBM model,
-- scored on identical rows. Read-only; it creates temp tables only.
--
--   psql "$DATABASE_URL" -f scripts/site_vs_model.sql
--
-- Needs a database holding the mts, lgbm (7 day) and lgbm_expanding rows for the
-- weeks below. Locally that is the scratch database ontime_hist (ADR-0061's run).
--
-- Rules, each closing a way the comparison could flatter the model:
--   - identical rows: an MTS row counts only where both models predicted (ADR-0043)
--   - mts_clamped applies the model's own correction to MTS: no predicted arrival
--     before the moment of prediction (ADR-0044)
--   - the label filter is the fixed one, ping_gap_seconds <= 180
--   - "site" is MTS minus the stop-and-route bias, falling back to route, with the
--     API's sample minimums and its 10 minute horizon (ontime_sd/api.py), built only
--     from MTS rows BEFORE each test week, as the live site would have had it
\timing on
set max_parallel_workers_per_gather = 4;
create temp table weeks(wk_from date, wk_to date);
insert into weeks values ('2026-11-09','2026-11-15'),('2026-11-16','2026-11-22');

-- Bias per week, exactly as refresh_serving_tables builds it, at the site's 10 min horizon.
create temp table sr_bias as
select w.wk_from, m.stop_id, m.route_id, count(*) n, avg(m.error_seconds) bias
from weeks w join prediction_errors m on m.source='mts' and m.start_date < w.wk_from
 and m.horizon_minutes = 10 and m.ping_gap_seconds <= 180 and m.route_id is not null
group by 1,2,3;
create temp table r_bias as
select w.wk_from, m.route_id, count(*) n, avg(m.error_seconds) bias
from weeks w join prediction_errors m on m.source='mts' and m.start_date < w.wk_from
 and m.horizon_minutes = 10 and m.ping_gap_seconds <= 180 and m.route_id is not null
group by 1,2;

create temp table pairs as
select w.wk_from, m.horizon_minutes h, m.arrived_at,
       m.arrived_at - m.horizon_minutes * interval '1 minute' as cutoff,
       m.predicted_arrival as mts_pred,
       coalesce(case when sb.n >= 10 then sb.bias end, case when rb.n >= 30 then rb.bias end, 0) as bias,
       (sb.n >= 10 or rb.n >= 30) as corrected,
       l.abs_error_seconds as lgbm,
       e.abs_error_seconds as lgbm_exp,
       g.abs_error_seconds as lgbm_lag
from weeks w
join prediction_errors m on m.source='mts' and m.start_date between w.wk_from and w.wk_to
     and m.has_all_horizons and m.ping_gap_seconds <= 180
join prediction_errors l on l.source='lgbm'
     and (l.start_date,l.trip_id,l.stop_sequence,l.horizon_minutes)=(m.start_date,m.trip_id,m.stop_sequence,m.horizon_minutes)
join prediction_errors e on e.source='lgbm_expanding'
     and (e.start_date,e.trip_id,e.stop_sequence,e.horizon_minutes)=(m.start_date,m.trip_id,m.stop_sequence,m.horizon_minutes)
join prediction_errors g on g.source='lgbm_exp_lag'
     and (g.start_date,g.trip_id,g.stop_sequence,g.horizon_minutes)=(m.start_date,m.trip_id,m.stop_sequence,m.horizon_minutes)
left join sr_bias sb on sb.wk_from=w.wk_from and sb.stop_id=m.stop_id and sb.route_id=m.route_id
left join r_bias rb on rb.wk_from=w.wk_from and rb.route_id=m.route_id;

create temp table scored as
select wk_from, h,
  abs(extract(epoch from mts_pred - arrived_at)) mts_raw,
  abs(extract(epoch from greatest(mts_pred, cutoff) - arrived_at)) mts_clamped,
  abs(extract(epoch from (mts_pred - bias*interval '1 second') - arrived_at)) site,
  lgbm, lgbm_exp, lgbm_lag
from pairs;

\echo == overall, by horizon
select h, round(avg(mts_raw)::numeric,1) mts_raw, round(avg(mts_clamped)::numeric,1) mts_clamped,
  round(avg(site)::numeric,1) site,
  round(avg(lgbm_exp)::numeric,1) exp_old, round(avg(lgbm_lag)::numeric,1) exp_lag,
  round((avg(lgbm_lag)-avg(lgbm_exp))::numeric,1) lag_cost,
  round((avg(site)-avg(lgbm_lag))::numeric,1) margin_vs_site,
  round(100*(1-avg(lgbm_lag)/avg(mts_clamped))::numeric,1) pct_vs_mts_clamped,
  round((percentile_cont(0.9) within group (order by site))::numeric,0) p90_site,
  round((percentile_cont(0.9) within group (order by lgbm_lag))::numeric,0) p90_lag,
  count(*) n
from scored group by h order by h;

\echo == by week and horizon
select wk_from, h, round(avg(site)::numeric,1) site, round(avg(lgbm_exp)::numeric,1) exp_old,
  round(avg(lgbm_lag)::numeric,1) exp_lag, round((avg(site)-avg(lgbm_lag))::numeric,1) margin_vs_site, count(*) n
from scored group by wk_from, h order by h, wk_from;
