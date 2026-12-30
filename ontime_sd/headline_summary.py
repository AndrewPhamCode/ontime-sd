"""Read and refresh the precomputed headline. See DESIGN.md ADR-0054.

`headline_summary` holds, per day, a histogram of abs_error_seconds for every cell
the headline can ask about. This module turns it back into the same numbers the live
query produces, or says it cannot, in which case the caller runs the live query.
"""

from __future__ import annotations

import math
from collections.abc import Iterable
from dataclasses import dataclass
from datetime import date, timedelta

import asyncpg

# The label filters the summary can answer exactly. Mirrors LABEL_FILTER_CHOICES in
# web/src/settings/settings.ts, and the default argument of
# refresh_headline_summary() in migration 007. Any other max_ping_gap is answered by
# the live query, which is slower and always correct.
GAP_TIERS: tuple[int, ...] = (60, 180, 600, 900)

# Errors above this are one overflow bin. Far above every percentile the page shows
# (p90 is a few minutes), so it only ever holds the long tail, which still
# contributes to the mean through its stored sums.
ERROR_CAP_SECONDS = 1800
OVERFLOW_BIN = -1


@dataclass(frozen=True)
class CellStats:
    source: str
    horizon_minutes: int
    n: int
    mae_seconds: float
    median_seconds: float
    p90_seconds: float
    bias_seconds: float


def days_in(first: date, last: date) -> list[date]:
    return [first + timedelta(days=i) for i in range((last - first).days + 1)]


async def refresh_headline_summary(conn: asyncpg.Connection | asyncpg.Pool, days: Iterable[date]):
    """Rebuild the summary for each day. Returns the summary rows written.

    One statement per day, each its own transaction, so a long window never holds
    one transaction open and the memory needed is one day's rows.
    """
    total = 0
    for day in days:
        total += await conn.fetchval(
            "select refresh_headline_summary($1, $2::int[], $3)",
            day,
            list(GAP_TIERS),
            ERROR_CAP_SECONDS,
        )
    return total


def percentile_cont(
    histogram: list[tuple[int, int]], fraction: float, total: int | None = None
) -> float | None:
    """Postgres percentile_cont over a (value, count) histogram sorted by value.

    Same definition as the live query: interpolate between the two values either
    side of position fraction * (n - 1). `total` is the row count including any
    overflow rows the histogram leaves out, which sort last, so they shift no
    position below them. Returns None when a position needs a value past the
    histogram, because the overflow bin cannot say what that value is.
    """
    in_range = sum(count for _value, count in histogram)
    n = in_range if total is None else total
    if n == 0:
        return None
    position = fraction * (n - 1)
    lo, hi = math.floor(position), math.ceil(position)
    if hi >= in_range:
        return None

    def at(index: int) -> int:
        seen = 0
        for value, count in histogram:
            seen += count
            if index < seen:
                return value
        raise IndexError(index)

    low = at(lo)
    if lo == hi:
        return float(low)
    return low + (position - lo) * (at(hi) - low)


async def _summary_covers(
    pool: asyncpg.Pool, first: date, last: date, *, routes: bool = False
) -> bool:
    """Whether every day in the window was summarised with today's settings.

    `routes` also requires the route rows, which days summarised before migration 008
    do not have. A model run written after the summary was built means
    prediction_errors gained rows the summary has not seen, so that is distrusted too.
    """
    covered = await pool.fetchval(
        f"""
        select count(*) from headline_summary_days
        where start_date between $1 and $2
          and gap_tiers = $3::int[] and error_cap = $4
          {"and routes_refreshed_at is not null" if routes else ""}
          and refreshed_at >= (select coalesce(max(trained_at), '-infinity') from model_runs)
        """,
        first,
        last,
        list(GAP_TIERS),
        ERROR_CAP_SECONDS,
    )
    return covered == len(days_in(first, last))


async def summarised_headline(
    pool: asyncpg.Pool,
    first: date,
    last: date,
    max_ping_gap: int,
    time_band: str,
) -> list[CellStats] | None:
    """The headline from the summary, or None when it cannot be trusted.

    None means "run the live query", and is returned when the filter is not one of
    the tiers, when any day in the window was never summarised or was summarised
    with other settings or before the latest model run, or when a percentile falls
    in the overflow bin. Falling back is the safe direction: the live query is slow, not wrong.
    """
    if max_ping_gap not in GAP_TIERS:
        return None

    if not await _summary_covers(pool, first, last):
        return None

    band_sql = "" if time_band == "all" else " and time_band = $4"
    band_args = [] if time_band == "all" else [time_band]

    # `present` is taken over every band, then the band filters the matched rows,
    # exactly as the live query orders it: the matched population is a property of
    # the whole window, not of the band being looked at.
    rows = await pool.fetch(
        f"""
        with base as (
            select source, horizon_minutes, time_band, key_sources,
                   abs_error_bin, n, sum_abs, sum_signed
            from headline_summary
            where start_date between $1 and $2 and gap_tier <= $3
        ),
        present as (select count(distinct source) as sources from base)
        select source, horizon_minutes, abs_error_bin,
               sum(n)::bigint as n, sum(sum_abs)::bigint as sum_abs,
               sum(sum_signed)::bigint as sum_signed
        from base
        where key_sources = (select sources from present) {band_sql}
        group by source, horizon_minutes, abs_error_bin
        order by source, horizon_minutes, abs_error_bin
        """,
        first,
        last,
        max_ping_gap,
        *band_args,
    )

    cells: dict[tuple[str, int], list[asyncpg.Record]] = {}
    for row in rows:
        cells.setdefault((row["source"], row["horizon_minutes"]), []).append(row)

    out: list[CellStats] = []
    for (source, horizon), cell in sorted(cells.items()):
        n = sum(r["n"] for r in cell)
        histogram = [(r["abs_error_bin"], r["n"]) for r in cell if r["abs_error_bin"] >= 0]
        median = percentile_cont(histogram, 0.5, n)
        p90 = percentile_cont(histogram, 0.9, n)
        if median is None or p90 is None:
            return None
        out.append(
            CellStats(
                source=source,
                horizon_minutes=horizon,
                n=n,
                mae_seconds=sum(r["sum_abs"] for r in cell) / n,
                median_seconds=median,
                p90_seconds=p90,
                bias_seconds=sum(r["sum_signed"] for r in cell) / n,
            )
        )
    return out


async def summarised_distribution(
    pool: asyncpg.Pool,
    first: date,
    last: date,
    horizon: int,
    max_ping_gap: int,
    time_band: str,
) -> list[tuple[str, int, int]] | None:
    """(source, bucket, n) for /api/error-distribution, or None to run the live query.

    Buckets are width_bucket(abs_error, 0, 600, 10), so 1 to 10 are the minutes and
    11 is everything from ten minutes up. The summary keeps every error up to the cap
    exactly and the overflow bin sits above 600 anyway, so this is exact. Restricted to
    the matched population, as the headline and the live query are.
    """
    if max_ping_gap not in GAP_TIERS or not await _summary_covers(pool, first, last):
        return None

    band_sql = "" if time_band == "all" else " and time_band = $5"
    band_args = [] if time_band == "all" else [time_band]
    rows = await pool.fetch(
        f"""
        with base as (
            select source, time_band, key_sources, abs_error_bin, n
            from headline_summary
            where start_date between $1 and $2 and horizon_minutes = $3 and gap_tier <= $4
        ),
        present as (select count(distinct source) as sources from base)
        select source,
               case when abs_error_bin < 0 then 11
                    else width_bucket(abs_error_bin, 0, 600, 10) end as bucket,
               sum(n)::bigint as n
        from base
        where key_sources = (select sources from present) {band_sql}
        group by 1, 2
        order by 1, 2
        """,
        first,
        last,
        horizon,
        max_ping_gap,
        *band_args,
    )
    return [(r["source"], r["bucket"], r["n"]) for r in rows]


@dataclass(frozen=True)
class RouteCell:
    route_id: str
    route_name: str | None
    n: int
    mts_mae_seconds: float
    model_mae_seconds: float | None


async def summarised_routes(
    pool: asyncpg.Pool,
    first: date,
    last: date,
    horizon: int,
    max_ping_gap: int,
    min_n: int,
    compare: str,
    time_band: str,
) -> list[RouteCell] | None:
    """The per route table from route_summary, or None to run the live query.

    Same matched population rule as the headline: a key counts only if every source
    present scored it, decided before the band narrows the rows.
    """
    if max_ping_gap not in GAP_TIERS or not await _summary_covers(pool, first, last, routes=True):
        return None

    band_sql = "" if time_band == "all" else " and time_band = $7"
    band_args = [] if time_band == "all" else [time_band]
    rows = await pool.fetch(
        f"""
        with base as (
            select feed_version, route_id, source, time_band, key_sources, n, sum_abs
            from route_summary
            where start_date between $1 and $2 and horizon_minutes = $3
              and gap_tier <= $4
        ),
        present as (select count(distinct source) as sources from base),
        scoped as (
            select feed_version, route_id, source,
                   sum(n) as n, sum(sum_abs) as sum_abs
            from base
            where key_sources = (select sources from present) {band_sql}
            group by 1, 2, 3
        )
        select s.route_id,
               max(r.route_long_name) as route_name,
               coalesce(sum(s.n) filter (where s.source = 'mts'), 0)::bigint as n,
               (sum(s.sum_abs) filter (where s.source = 'mts'))::float8
                   / nullif(sum(s.n) filter (where s.source = 'mts'), 0) as mts_mae,
               (sum(s.sum_abs) filter (where s.source = $6))::float8
                   / nullif(sum(s.n) filter (where s.source = $6), 0) as model_mae
        from scoped s
        left join routes r on r.feed_version = s.feed_version and r.route_id = s.route_id
        group by s.route_id
        having coalesce(sum(s.n) filter (where s.source = 'mts'), 0) >= $5
        order by mts_mae desc
        """,
        first,
        last,
        horizon,
        max_ping_gap,
        min_n,
        compare,
        *band_args,
    )
    return [
        RouteCell(
            route_id=r["route_id"],
            route_name=r["route_name"],
            n=r["n"],
            mts_mae_seconds=r["mts_mae"],
            model_mae_seconds=r["model_mae"],
        )
        for r in rows
    ]


def main() -> None:
    """Entry point for `make headline-summary`: rebuild the summary for a range.

    The pipeline refreshes the days it writes, so this is for the cases it cannot
    cover: the first run after migration 007 on a database that already holds
    scored rows, and any time prediction_errors was changed by hand.
    """
    import argparse
    import asyncio

    from ontime_sd.config import Settings
    from ontime_sd.db import BATCH_COMMAND_TIMEOUT, create_pool
    from ontime_sd.logging_setup import configure_logging

    parser = argparse.ArgumentParser(description="Rebuild the precomputed headline")
    parser.add_argument("--from", dest="start", required=True, help="first day, YYYY-MM-DD")
    parser.add_argument("--to", dest="end", required=True, help="last day, YYYY-MM-DD")
    args = parser.parse_args()

    settings = Settings.from_env()
    configure_logging(settings.log_level)

    async def run() -> int:
        pool = await create_pool(settings, command_timeout=BATCH_COMMAND_TIMEOUT)
        try:
            return await refresh_headline_summary(
                pool, days_in(date.fromisoformat(args.start), date.fromisoformat(args.end))
            )
        finally:
            await pool.close()

    print(f"wrote {asyncio.run(run()):,} summary rows")
