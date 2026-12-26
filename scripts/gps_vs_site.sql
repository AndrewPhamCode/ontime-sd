-- ADR-0069's second test: lgbm_gps_exp vs lgbm_exp_lag vs the site, Nov 9 to 22.
-- Read-only (temp tables). Written before either model was trained.
--
--   psql "$DATABASE_URL" -f scripts/gps_vs_site.sql      (DATABASE_URL = ontime_dec16)
\timing on
create temp table weeks(wk_from date, wk_to date);
insert into weeks values ('2026-11-09','2026-11-15'),('2026-11-16','2026-11-22');

-- The site's bias, built only from MTS rows before each week, at its 10 min horizon.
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

create temp table scored as
select w.wk_from, m.horizon_minutes h,
  abs(extract(epoch from greatest(m.predicted_arrival, m.predicted_at) - m.arrived_at)) mts_clamped,
  abs(extract(epoch from (m.predicted_arrival - coalesce(
      case when sb.n >= 10 then sb.bias end, case when rb.n >= 30 then rb.bias end, 0)
      * interval '1 second') - m.arrived_at)) site,
  a.abs_error_seconds anchor, g.abs_error_seconds gps,
  (a.predicted_arrival = a.predicted_at) anchor_pinned,
  (g.predicted_arrival = g.predicted_at) gps_pinned
from weeks w
join prediction_errors m on m.source='mts' and m.start_date between w.wk_from and w.wk_to
     and m.has_all_horizons and m.ping_gap_seconds <= 180
join prediction_errors a on a.source='lgbm_exp_lag'
     and (a.start_date,a.trip_id,a.stop_sequence,a.horizon_minutes)=(m.start_date,m.trip_id,m.stop_sequence,m.horizon_minutes)
join prediction_errors g on g.source='lgbm_gps_exp'
     and (g.start_date,g.trip_id,g.stop_sequence,g.horizon_minutes)=(m.start_date,m.trip_id,m.stop_sequence,m.horizon_minutes)
left join sr_bias sb on sb.wk_from=w.wk_from and sb.stop_id=m.stop_id and sb.route_id=m.route_id
left join r_bias rb on rb.wk_from=w.wk_from and rb.route_id=m.route_id;

\echo == both weeks, by horizon
select h,
  round(avg(mts_clamped)::numeric,1) mts_clamped, round(avg(site)::numeric,1) site,
  round(avg(anchor)::numeric,1) anchor, round(avg(gps)::numeric,1) gps,
  round((avg(site)-avg(gps))::numeric,1) gps_beats_site_by,
  round((avg(anchor)-avg(gps))::numeric,1) gps_beats_anchor_by,
  round((percentile_cont(0.9) within group (order by site))::numeric) p90_site,
  round((percentile_cont(0.9) within group (order by anchor))::numeric) p90_anchor,
  round((percentile_cont(0.9) within group (order by gps))::numeric) p90_gps,
  round(100*avg(anchor_pinned::int)::numeric,1) pinned_anchor,
  round(100*avg(gps_pinned::int)::numeric,1) pinned_gps,
  count(*) n
from scored group by h order by h;

\echo == by week
select wk_from, h, round(avg(site)::numeric,1) site, round(avg(anchor)::numeric,1) anchor,
  round(avg(gps)::numeric,1) gps, round((avg(site)-avg(gps))::numeric,1) gps_beats_site_by, count(*) n
from scored group by wk_from, h order by h, wk_from;
