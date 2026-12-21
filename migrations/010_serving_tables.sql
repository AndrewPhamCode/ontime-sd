-- Small tables the API reads instead of scanning prediction_errors and arrivals.
--
-- The per stop bias, the route early tail and the replay trip list were computed in
-- the request path from full scans. On the 1.8 GB host the bias query alone took
-- 311 s against a 30 s serving timeout, so it was cancelled every time and arrival
-- times at a stop never loaded. These are products of the nightly pipeline and change
-- once a night, so the pipeline builds them and the API reads a few rows by key.
-- See DESIGN.md ADR-0065.

-- MTS's mean signed error per stop and route, and per route, at each horizon, over
-- every scored arrival within the label filter. Same population as the live query it
-- replaces: source mts, route known, ping gap within the filter, all history.
create table stop_route_bias (
    horizon_minutes integer not null,
    max_ping_gap    integer not null,
    stop_id         text    not null,
    route_id        text    not null,
    n               bigint  not null,
    bias            float8  not null,
    primary key (horizon_minutes, max_ping_gap, stop_id, route_id)
);

create table route_bias (
    horizon_minutes integer not null,
    max_ping_gap    integer not null,
    route_id        text    not null,
    n               bigint  not null,
    bias            float8  not null,
    primary key (horizon_minutes, max_ping_gap, route_id)
);

-- Per route: how early the early buses were (mean and p90 of signed error).
create table route_early_tail (
    horizon_minutes integer not null,
    max_ping_gap    integer not null,
    route_id        text    not null,
    n               bigint  not null,
    mean            float8  not null,
    p90             float8  not null,
    primary key (horizon_minutes, max_ping_gap, route_id)
);

-- Every trip that meets the replay standard on its own: at least 2 arrivals, all
-- within the label filter, starting in daylight. The ranking and the coverage cut
-- stay in the API, because the live query ranked before it cut on coverage, and
-- ranking here would fix one min_stops and one limit.
create table replay_candidates (
    start_date        date        not null,
    trip_id           text        not null,
    feed_version      text        not null,
    stops             bigint      not null,
    started_at        timestamptz not null,
    ended_at          timestamptz not null,
    -- Arrivals with both an MTS and an LGBM prediction scored 5 minutes out.
    covered           bigint      not null,
    -- GPS pings for the trip. Counted only for covered trips, the only ones shown.
    pings             bigint,
    has_trip          boolean     not null,
    route_id          text,
    route_short_name  text,
    route_type        smallint,
    headsign          text,
    primary key (start_date, trip_id, feed_version)
);

create table serving_tables_refreshed (
    name         text primary key,
    rows         bigint      not null,
    refreshed_at timestamptz not null default now()
);

-- Rebuild all four. Each table is replaced inside this one transaction, so a reader
-- sees the old rows until the new ones commit, never an empty table. Run by the
-- nightly scoring job and after a model is shipped, with the batch timeout.
create function refresh_serving_tables(
    max_gap integer default 180,
    tz text default 'America/Los_Angeles',
    first_hour integer default 7,
    last_hour integer default 18,
    replay_horizon integer default 5
) returns void
language plpgsql
as $$
begin
    -- Bias, both levels, from one scan of the MTS rows.
    drop table if exists _mts;
    create temp table _mts on commit drop as
        select horizon_minutes, stop_id, route_id, error_seconds
        from prediction_errors
        where source = 'mts' and ping_gap_seconds <= max_gap and route_id is not null;

    delete from stop_route_bias where max_ping_gap = max_gap;
    insert into stop_route_bias
    select horizon_minutes, max_gap, stop_id, route_id, count(*), avg(error_seconds)
    from _mts group by horizon_minutes, stop_id, route_id;

    delete from route_bias where max_ping_gap = max_gap;
    insert into route_bias
    select horizon_minutes, max_gap, route_id, count(*), avg(error_seconds)
    from _mts group by horizon_minutes, route_id;

    delete from route_early_tail where max_ping_gap = max_gap;
    insert into route_early_tail
    select horizon_minutes, max_gap, route_id, count(*), avg(error_seconds),
           percentile_cont(0.9) within group (order by error_seconds)
    from _mts group by horizon_minutes, route_id;

    delete from replay_candidates;
    with good as (
        select a.start_date, a.trip_id, a.feed_version,
               count(*) as stops,
               min(a.arrived_at) as started_at,
               max(a.arrived_at) as ended_at
        from arrivals a
        group by a.start_date, a.trip_id, a.feed_version
        having count(*) >= 2
           and max(a.ping_gap_seconds) <= max_gap
           and bool_and(a.ping_gap_seconds is not null)
           and extract(hour from min(a.arrived_at) at time zone tz)
               between first_hour and last_hour
    ),
    scored as (
        select start_date, trip_id, stop_sequence
        from prediction_errors
        where horizon_minutes = replay_horizon and source in ('mts', 'lgbm')
        group by 1, 2, 3
        having count(distinct source) = 2
    ),
    cov as (
        select a.start_date, a.trip_id, count(*) as covered
        from arrivals a
        join scored s using (start_date, trip_id, stop_sequence)
        group by 1, 2
    )
    insert into replay_candidates
    select g.start_date, g.trip_id, g.feed_version, g.stops, g.started_at, g.ended_at,
           coalesce(c.covered, 0),
           case when coalesce(c.covered, 0) >= 0.7 * g.stops then
               (select count(*) from vehicle_positions v
                 where v.trip_id = g.trip_id and v.start_date = g.start_date
                   and v.lat is not null)
           end,
           t.trip_id is not null, t.route_id, r.route_short_name, r.route_type,
           t.trip_headsign
    from good g
    left join cov c on c.start_date = g.start_date and c.trip_id = g.trip_id
    left join trips t on t.feed_version = g.feed_version and t.trip_id = g.trip_id
    left join routes r on r.feed_version = g.feed_version and r.route_id = t.route_id;

    insert into serving_tables_refreshed (name, rows)
    select 'stop_route_bias', count(*) from stop_route_bias
    union all select 'route_bias', count(*) from route_bias
    union all select 'route_early_tail', count(*) from route_early_tail
    union all select 'replay_candidates', count(*) from replay_candidates
    on conflict (name) do update set rows = excluded.rows, refreshed_at = now();
end;
$$;
