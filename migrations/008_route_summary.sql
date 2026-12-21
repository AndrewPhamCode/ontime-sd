-- Per-route sums for /api/routes, and the error distribution without a new table.
--
-- /api/routes scanned prediction_errors (8 GB) on every cold request and timed out on
-- the 1.8 GB host. See DESIGN.md ADR-0062.
--
-- The route table needs a mean per (route, source) in the matched population, so a
-- count and a sum is enough: no histogram. That keeps this table small. It is split
-- by the same cells as headline_summary (band, gap tier, key_sources) so the same
-- matched-population rule applies, and by feed_version because the route name is
-- joined from the schedule the row was scored against, as the live query does.
--
-- /api/error-distribution needs no table of its own: headline_summary already holds
-- a histogram of abs_error_seconds per source and horizon, which is the distribution.
create table route_summary (
    start_date      date     not null,
    feed_version    text     not null,
    route_id        text     not null,
    source          text     not null,
    horizon_minutes integer  not null,
    time_band       text     not null,
    gap_tier        integer  not null,
    key_sources     smallint not null,
    n               bigint   not null,
    sum_abs         bigint   not null,
    primary key (start_date, feed_version, route_id, source, horizon_minutes, time_band,
                 gap_tier, key_sources)
);

-- Days summarised before this migration have no route rows. Marking when the route
-- rows were built lets the API tell "built, and empty" from "never built", and fall
-- back to the live query for the second.
alter table headline_summary_days add column routes_refreshed_at timestamptz;

-- Same function as migration 007, now also filling route_summary from the same pass
-- over the day, so the two tables cannot disagree and the day is scanned once.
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
        from prediction_errors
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
