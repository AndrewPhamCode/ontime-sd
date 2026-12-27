-- ADR-0069's protocol: lgbm_gps vs lgbm_ref (and MTS) on identical rows. Read-only.
--
--   psql "$DATABASE_URL" -f scripts/gps_vs_anchor.sql
--
-- Rows: Nov 30 to Dec 6, label filter ping_gap_seconds <= 180, has_all_horizons,
-- and only where MTS, lgbm_ref and lgbm_gps all predicted. MTS is clamped to the
-- cutoff like both models (ADR-0044). "pinned" is a prediction equal to the cutoff,
-- which is what the clamp produces when the raw prediction was in the past.
create temp table rows3 as
select m.horizon_minutes h,
       abs(extract(epoch from greatest(m.predicted_arrival, m.predicted_at) - m.arrived_at)) mts,
       r.abs_error_seconds ref,
       g.abs_error_seconds gps,
       (r.predicted_arrival = r.predicted_at) ref_pinned,
       (g.predicted_arrival = g.predicted_at) gps_pinned
from prediction_errors m
join prediction_errors r on r.source = 'lgbm_ref'
 and (r.start_date, r.trip_id, r.stop_sequence, r.horizon_minutes)
   = (m.start_date, m.trip_id, m.stop_sequence, m.horizon_minutes)
join prediction_errors g on g.source = 'lgbm_gps'
 and (g.start_date, g.trip_id, g.stop_sequence, g.horizon_minutes)
   = (m.start_date, m.trip_id, m.stop_sequence, m.horizon_minutes)
where m.source = 'mts' and m.start_date between '2026-11-30' and '2026-12-06'
  and m.has_all_horizons and m.ping_gap_seconds <= 180;

select h,
  round(avg(mts)::numeric,1) mts_clamped,
  round(avg(ref)::numeric,1) lgbm_ref,
  round(avg(gps)::numeric,1) lgbm_gps,
  round((avg(gps) - avg(ref))::numeric,1) gps_minus_ref,
  round((percentile_cont(0.9) within group (order by ref))::numeric) p90_ref,
  round((percentile_cont(0.9) within group (order by gps))::numeric) p90_gps,
  round(100*avg(ref_pinned::int)::numeric,1) pct_pinned_ref,
  round(100*avg(gps_pinned::int)::numeric,1) pct_pinned_gps,
  count(*) n
from rows3 group by h order by h;
