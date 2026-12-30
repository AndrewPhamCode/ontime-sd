-- Score every source with the same clamp. See DESIGN.md ADR-0044 and ADR-0082.
--
-- No prediction may place an arrival before the moment it was made. The model
-- already obeys that; MTS as published does not, so the site compared a corrected
-- model with uncorrected MTS and overstated the lead. The cutoff is arrived_at minus
-- the horizon, so on a signed error it is a floor of minus the horizon.
--
-- A view, so the live queries and the summary share one definition. The stored rows
-- stay as published: they are what a rider saw, and the stop bias is built on them.
create view scored_errors as
select start_date, trip_id, stop_sequence, horizon_minutes, source, feed_version,
       route_id, ping_gap_seconds, service_minute, has_all_horizons,
       greatest(error_seconds, -60 * horizon_minutes)      as error_seconds,
       abs(greatest(error_seconds, -60 * horizon_minutes)) as abs_error_seconds
from prediction_errors;

-- Migration 008's function, reading the view.
create or replace function refresh_headline_summary(
    d date,
    tiers integer[] default array[60, 180, 600, 900],
    cap integer default 1800
) returns bigint
language plpgsql
as $$
declare
    written bigint;
    widest integer := tiers[array_upper(tiers, 1)];
begin
    delete from headline_summary where start_date = d;
    delete from route_summary where start_date = d;

    -- A route is a property of the trip, so it is the same for every source of one
    -- key, and a key with no route has none for any source. The route rows can
    -- therefore use key_sources counted over all rows, as the live query's matched
    -- population (taken after dropping null routes) agrees with it.
    with win as (
        select source, horizon_minutes, abs_error_seconds, error_seconds,
               ping_gap_seconds, service_minute, feed_version, route_id,
               count(*) over (partition by trip_id, stop_sequence, horizon_minutes)
                   as key_sources
        from scored_errors
        where start_date = d
          and has_all_horizons
          and ping_gap_seconds <= widest
    ),
    binned as (
        select source, horizon_minutes, key_sources, feed_version, route_id,
               case
                   when service_minute >= 1440 or service_minute < 360 then 'late'
                   when service_minute < 540  then 'am_rush'
                   when service_minute < 900  then 'midday'
                   when service_minute < 1140 then 'pm_rush'
                   else 'evening'
               end as time_band,
               (select min(t) from unnest(tiers) as t where t >= ping_gap_seconds)
                   as gap_tier,
               case when abs_error_seconds > cap then -1 else abs_error_seconds end
                   as abs_error_bin,
               abs_error_seconds, error_seconds
        from win
    ),
    headline as (
        insert into headline_summary
            (start_date, source, horizon_minutes, time_band, gap_tier, key_sources,
             abs_error_bin, n, sum_abs, sum_signed)
        select d, source, horizon_minutes, time_band, gap_tier, key_sources::smallint,
               abs_error_bin, count(*), sum(abs_error_seconds), sum(error_seconds)
        from binned
        group by source, horizon_minutes, time_band, gap_tier, key_sources, abs_error_bin
        returning 1
    ),
    route_rows as (
        insert into route_summary
            (start_date, feed_version, route_id, source, horizon_minutes, time_band,
             gap_tier, key_sources, n, sum_abs)
        select d, feed_version, route_id, source, horizon_minutes, time_band, gap_tier,
               key_sources::smallint, count(*), sum(abs_error_seconds)
        from binned
        where route_id is not null
        group by feed_version, route_id, source, horizon_minutes, time_band, gap_tier,
                 key_sources
        returning 1
    )
    select count(*) into written from headline;

    insert into headline_summary_days
        (start_date, gap_tiers, error_cap, source_rows, routes_refreshed_at)
    values (d, tiers, cap,
            (select count(*) from prediction_errors where start_date = d), now())
    on conflict (start_date) do update
        set gap_tiers = excluded.gap_tiers,
            error_cap = excluded.error_cap,
            source_rows = excluded.source_rows,
            refreshed_at = now(),
            routes_refreshed_at = now();

    return written;
end;
$$;

-- Summaries built before this hold unclamped errors. Forget them all, so no stale
-- number is served, then rebuild the week the site shows. Other days fall back to
-- the live query until they are summarised again.
delete from headline_summary_days;

select refresh_headline_summary(day::date)
from (select test_from, test_to from model_runs order by trained_at desc limit 1) as run,
     generate_series(run.test_from, run.test_to, interval '1 day') as day;
