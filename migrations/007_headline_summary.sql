-- A precomputed form of the headline, so the page does not rescan prediction_errors.
--
-- The headline needs, per (source, horizon), the mean, median, p90 and bias of the
-- error over the MATCHED population: keys that every present source scored. Doing
-- that from prediction_errors means sorting ten million rows three times per cold
-- request, which took 34 s on a laptop and timed out on the 1.8 GB host. See
-- DESIGN.md ADR-0054.
--
-- What is stored is a histogram of abs_error_seconds, one row per distinct
-- integer error value, in each cell the API can ask about. A histogram rather
-- than a mean and a p90 per cell because medians and percentiles do not combine
-- across cells, while histograms do, and abs_error_seconds is an integer so the
-- percentile read back from it is exact, not approximate.
--
-- One day at a time. The refresh is delete-then-insert for a single start_date, so
-- it needs memory for one day (about 1.7M rows) and can run next to the collector.

create table headline_summary (
    start_date      date     not null,
    source          text     not null,
    horizon_minutes integer  not null,
    -- Same names and boundaries as TIME_BANDS in api.py. A test pins them.
    time_band       text     not null,
    -- The smallest label filter that admits the row: a 150 s ping gap lands in
    -- tier 180. A query at filter F sums every tier <= F. Rows with a gap above the
    -- largest tier are not stored, because no supported filter admits them.
    gap_tier        integer  not null,
    -- How many sources scored this key. The matched population is the keys where
    -- this equals the number of sources present, so it is stored, not decided here.
    key_sources     smallint not null,
    -- abs_error_seconds, or -1 for everything above the cap. The overflow bin keeps
    -- its sums so the mean stays exact, and a percentile that lands in it makes the
    -- API fall back to the live query rather than guess.
    abs_error_bin   integer  not null,
    n               bigint   not null,
    sum_abs         bigint   not null,
    sum_signed      bigint   not null,
    primary key (start_date, source, horizon_minutes, time_band, gap_tier, key_sources,
                 abs_error_bin)
);

-- Which days have been summarised, and with what settings. The API trusts the
-- summary for a window only when every day in it is listed here with the tiers and
-- cap it expects. A day with no rows is still listed: absent means "never
-- summarised", which is different from "summarised, and empty".
create table headline_summary_days (
    start_date   date primary key,
    gap_tiers    integer[] not null,
    error_cap    integer   not null,
    source_rows  bigint    not null,
    refreshed_at timestamptz not null default now()
);

create function refresh_headline_summary(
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

    -- Mirrors the `win` and `matched` CTEs of the live query. ping_gap_seconds and
    -- service_minute come from the arrival, so they are identical across sources
    -- for one key, which is what lets the key's source count be taken once here
    -- instead of per filter setting.
    with win as (
        select source, horizon_minutes, abs_error_seconds, error_seconds,
               ping_gap_seconds, service_minute,
               count(*) over (partition by trip_id, stop_sequence, horizon_minutes)
                   as key_sources
        from prediction_errors
        where start_date = d
          and has_all_horizons
          and ping_gap_seconds <= widest
    ),
    binned as (
        select source, horizon_minutes, key_sources,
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
    )
    insert into headline_summary
        (start_date, source, horizon_minutes, time_band, gap_tier, key_sources,
         abs_error_bin, n, sum_abs, sum_signed)
    select d, source, horizon_minutes, time_band, gap_tier, key_sources::smallint,
           abs_error_bin, count(*), sum(abs_error_seconds), sum(error_seconds)
    from binned
    group by source, horizon_minutes, time_band, gap_tier, key_sources, abs_error_bin;

    get diagnostics written = row_count;

    insert into headline_summary_days (start_date, gap_tiers, error_cap, source_rows)
    values (d, tiers, cap,
            (select count(*) from prediction_errors where start_date = d))
    on conflict (start_date) do update
        set gap_tiers = excluded.gap_tiers,
            error_cap = excluded.error_cap,
            source_rows = excluded.source_rows,
            refreshed_at = now();

    return written;
end;
$$;
