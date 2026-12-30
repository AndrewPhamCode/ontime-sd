"""The precomputed headline must say exactly what the live query says.

The summary exists to make /api/headline fast (ADR-0054). It is only acceptable if
it is a faster route to the same numbers, so the central test runs one endpoint down
both routes over the same rows and compares. The fallback tests pin the other half
of the bargain: whenever the summary cannot answer exactly, the live query does.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import date

import asyncpg
import httpx
import pytest
import pytest_asyncio

from ontime_sd.api import TIME_BANDS, create_app
from ontime_sd.headline_summary import (
    ERROR_CAP_SECONDS,
    GAP_TIERS,
    days_in,
    percentile_cont,
    refresh_headline_summary,
)
from tests.conftest import make_settings

FIRST = date(2026, 10, 1)
LAST = date(2026, 10, 3)
VERSION = "b" * 64


@pytest_asyncio.fixture(loop_scope="session")
async def clean(db_pool: asyncpg.Pool) -> AsyncIterator[None]:
    async def wipe() -> None:
        for table in (
            "headline_summary",
            "headline_summary_days",
            "prediction_errors",
            "model_runs",
            "feed_versions",
        ):
            await db_pool.execute(f"truncate {table} cascade")

    await wipe()
    yield
    await wipe()


async def _get(pool: asyncpg.Pool, url: str) -> dict:
    # A fresh app each time, so the two routes never share a cache entry.
    app = create_app(make_settings(), pool=pool)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.get(url)
    assert response.status_code == 200, response.text
    return response.json()


# Three days, three sources, with the awkward cases the summary must survive.
#
# Deterministic, built from hashes rather than random numbers, so a failure is the
# same failure every run. Includes: a source missing from some keys (so the matched
# population is smaller than the union), rows without has_all_horizons, a ping gap
# and a service minute shared by every source of one key (as in the real table),
# service minutes on both sides of every band boundary, signed errors, and a tail
# beyond the overflow cap.
def _seed_sql(error: str) -> str:
    return f"""
        insert into prediction_errors (
            start_date, trip_id, stop_sequence, horizon_minutes, source,
            feed_version, stop_id, route_id, arrived_at, predicted_arrival,
            predicted_at, error_seconds, abs_error_seconds, ping_gap_seconds,
            service_minute, is_weekend, has_all_horizons)
        select d, 'trip-' || t, q, hz, s, $1, 'stop', 'route',
               ts, ts + e * interval '1 second', ts - hz * interval '1 minute',
               e, abs(e), gap, minute, false, keep
        from (
            select *,
                   {error} as e
            from (
                select d, t, q, hz, s,
                       abs(hashtext(s || t || q || hz || d::text)) as h,
                       (array[30, 100, 170, 400, 800, 2000])
                           [1 + abs(hashtext(d::text || t || q)) % 6] as gap,
                       (array[0, 359, 360, 539, 540, 899, 900, 1139, 1140, 1439, 1440,
                              1700, 700, 1000, 1300])
                           [1 + abs(hashtext(q || d::text || t)) % 15] as minute,
                       (abs(hashtext(s || t || q || hz || d::text)) % 11) <> 0 as keep,
                       timestamptz '2026-10-01 12:00+00'
                           + (d - $2::date) * interval '1 day'
                           + (t * 7 + q) * interval '1 minute' as ts
                from (
                    select ($2::date + off) as d
                    from generate_series(0, $3::date - $2::date) as g(off)
                ) days
                cross join generate_series(1, 30) as t
                cross join generate_series(1, 6) as q
                cross join (values (1), (5), (10), (20)) as hh(hz)
                cross join (values ('mts'), ('lgbm'), ('segment_mean')) as ss(s)
                where not (s = 'lgbm' and (t + q) % 7 = 0)
            ) base
        ) rows
        """


async def _seed_rows(pool: asyncpg.Pool, error: str | None = None) -> None:
    await pool.execute(
        "insert into feed_versions (feed_version, source_url, loaded_at) "
        "values ($1, 'https://example.test/f.zip', now())",
        VERSION,
    )
    await pool.execute(
        "insert into model_runs (source, train_from, train_to, test_from, test_to, "
        "train_rows, test_rows, features, notes) "
        "values ('lgbm', $1::date, $1::date, $2::date, $3::date, 1, 1, '[]'::jsonb, 'x')",
        date(2026, 9, 30),
        FIRST,
        LAST,
    )
    error = error or ("case when h % 53 = 0 then (h % 9001) - 1000 else (h % 3001) - 1100 end")
    await pool.execute(_seed_sql(error), VERSION, FIRST, LAST)


def _by_cell(body: dict) -> dict[tuple[str, int], dict]:
    return {(r["source"], r["horizon_minutes"]): r for r in body["rows"]}


def _assert_same(summary: dict, live: dict) -> None:
    a, b = _by_cell(summary), _by_cell(live)
    assert a.keys() == b.keys()
    for key in a:
        assert a[key]["n"] == b[key]["n"], key
        for field in ("mae_seconds", "median_seconds", "p90_seconds", "bias_seconds"):
            assert a[key][field] == pytest.approx(b[key][field], abs=1e-6), (key, field)


# --- exactness ---------------------------------------------------------------


@pytest.mark.usefixtures("clean")
async def test_summary_matches_the_live_query_for_every_filter_and_band(
    db_pool: asyncpg.Pool,
) -> None:
    await _seed_rows(db_pool)

    live: dict[tuple[int, str], dict] = {}
    for gap in GAP_TIERS:
        for band in TIME_BANDS:
            live[(gap, band)] = await _get(
                db_pool, f"/api/headline?max_ping_gap={gap}&time_band={band}"
            )
            assert live[(gap, band)]["rows"] or band != "all", "the seed should not be empty"

    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))

    compared = 0
    for gap in GAP_TIERS:
        for band in TIME_BANDS:
            _assert_same(
                await _get(db_pool, f"/api/headline?max_ping_gap={gap}&time_band={band}"),
                live[(gap, band)],
            )
            compared += 1
    assert compared == len(GAP_TIERS) * len(TIME_BANDS)


@pytest.mark.usefixtures("clean")
async def test_no_source_is_scored_as_arriving_before_it_predicted(db_pool: asyncpg.Pool) -> None:
    """ADR-0044: every source gets the model's clamp, so the errors stay comparable."""
    # Every prediction is 2000 s early, which puts all of them before their cutoff.
    await _seed_rows(db_pool, error="-2000")

    async def check() -> None:
        for row in (await _get(db_pool, "/api/headline?max_ping_gap=180"))["rows"]:
            assert row["mae_seconds"] == row["horizon_minutes"] * 60
            assert row["bias_seconds"] == -row["horizon_minutes"] * 60

    await check()
    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))
    await check()


@pytest.mark.usefixtures("clean")
async def test_the_distribution_counts_the_same_arrivals_for_every_source(
    db_pool: asyncpg.Pool,
) -> None:
    """ADR-0043 for the histogram. The seed leaves some keys without a model row."""
    await _seed_rows(db_pool)

    async def totals() -> dict[str, int]:
        out: dict[str, int] = {}
        for bucket in await _get(db_pool, "/api/error-distribution?horizon=10"):
            out[bucket["source"]] = out.get(bucket["source"], 0) + bucket["n"]
        return out

    live = await totals()
    assert len(live) == 3
    assert len(set(live.values())) == 1
    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))
    assert await totals() == live


@pytest.mark.usefixtures("clean")
async def test_the_summary_path_is_the_one_being_taken(db_pool: asyncpg.Pool) -> None:
    """Guards the test above against passing because both runs used the live query."""
    await _seed_rows(db_pool)
    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))

    # Remove the source rows. Only the summary can still answer.
    await db_pool.execute("truncate prediction_errors")
    body = await _get(db_pool, "/api/headline?max_ping_gap=180")

    assert body["rows"], "the summary should answer without prediction_errors"


@pytest.mark.usefixtures("clean")
async def test_bands_in_sql_match_the_bands_in_python(db_pool: asyncpg.Pool) -> None:
    """The refresh function hardcodes the band boundaries, and drift would be silent."""
    await _seed_rows(db_pool)
    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))

    stored = {
        row["time_band"]: row["lo"]
        for row in await db_pool.fetch(
            "select time_band, count(*) as lo from headline_summary group by 1"
        )
    }
    assert set(stored) == {name for name, bounds in TIME_BANDS.items() if bounds is not None}


# --- the fallback: refuse to answer rather than answer wrongly ---------------


@pytest.mark.usefixtures("clean")
async def test_a_filter_between_the_tiers_uses_the_live_query(db_pool: asyncpg.Pool) -> None:
    await _seed_rows(db_pool)
    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))
    await db_pool.execute("truncate prediction_errors")

    # 300 is not a tier, so the summary may not answer. With the source rows gone
    # the live query returns nothing, which proves it was the live query that ran.
    body = await _get(db_pool, "/api/headline?max_ping_gap=300")

    assert body["rows"] == []


@pytest.mark.usefixtures("clean")
async def test_an_unsummarised_day_sends_the_request_to_the_live_query(
    db_pool: asyncpg.Pool,
) -> None:
    await _seed_rows(db_pool)
    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))
    await db_pool.execute("delete from headline_summary_days where start_date = $1", LAST)
    await db_pool.execute("truncate prediction_errors")

    body = await _get(db_pool, "/api/headline?max_ping_gap=180")

    assert body["rows"] == [], "a window with a missing day must not be served from the summary"


@pytest.mark.usefixtures("clean")
async def test_a_summary_built_with_other_settings_is_not_trusted(
    db_pool: asyncpg.Pool,
) -> None:
    await _seed_rows(db_pool)
    for day in days_in(FIRST, LAST):
        await db_pool.fetchval("select refresh_headline_summary($1, array[100, 300], 900)", day)
    await db_pool.execute("truncate prediction_errors")

    body = await _get(db_pool, "/api/headline?max_ping_gap=180")

    assert body["rows"] == []


@pytest.mark.usefixtures("clean")
async def test_a_model_run_newer_than_the_summary_sends_the_request_to_the_live_query(
    db_pool: asyncpg.Pool,
) -> None:
    """Shipping a model adds rows. A summary built before that must not be served."""
    await _seed_rows(db_pool)
    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))
    await db_pool.execute("update model_runs set trained_at = now() + interval '1 minute'")
    await db_pool.execute("truncate prediction_errors")

    body = await _get(db_pool, "/api/headline?max_ping_gap=180")

    assert body["rows"] == []


@pytest.mark.usefixtures("clean")
async def test_a_percentile_in_the_overflow_falls_back_to_the_live_query(
    db_pool: asyncpg.Pool,
) -> None:
    # Every error is beyond the cap, so no percentile can be read from the histogram.
    await _seed_rows(db_pool, error=f"{ERROR_CAP_SECONDS} + 1 + h % 500")
    live = await _get(db_pool, "/api/headline?max_ping_gap=900")
    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))

    after = await _get(db_pool, "/api/headline?max_ping_gap=900")

    assert live["rows"]
    _assert_same(after, live)
    assert min(r["median_seconds"] for r in after["rows"]) > ERROR_CAP_SECONDS


@pytest.mark.usefixtures("clean")
async def test_refreshing_a_day_twice_changes_nothing(db_pool: asyncpg.Pool) -> None:
    await _seed_rows(db_pool)
    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))
    first = await db_pool.fetchval("select sum(n) from headline_summary")

    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))

    assert await db_pool.fetchval("select sum(n) from headline_summary") == first


@pytest.mark.usefixtures("clean")
async def test_a_day_with_no_rows_is_recorded_as_summarised(db_pool: asyncpg.Pool) -> None:
    await refresh_headline_summary(db_pool, [FIRST])

    assert await db_pool.fetchval("select count(*) from headline_summary_days") == 1
    assert await db_pool.fetchval("select count(*) from headline_summary") == 0


# --- the percentile arithmetic ----------------------------------------------


def test_percentile_cont_interpolates_like_postgres() -> None:
    # Values 1, 2, 3, 4: p50 sits between 2 and 3.
    assert percentile_cont([(1, 1), (2, 1), (3, 1), (4, 1)], 0.5) == 2.5
    # Position 0.9 * 3 = 2.7, so 3 + 0.7 * (4 - 3).
    assert percentile_cont([(1, 1), (2, 1), (3, 1), (4, 1)], 0.9) == pytest.approx(3.7)
    # Counts, not values, drive position: ten 5s and one 100.
    assert percentile_cont([(5, 10), (100, 1)], 0.5) == 5.0


def test_percentile_cont_declines_when_the_position_is_in_the_overflow() -> None:
    # Ten in range, ten more in the overflow the histogram omits: p90 is in the tail.
    assert percentile_cont([(5, 10)], 0.9, total=20) is None
    assert percentile_cont([(5, 10)], 0.1, total=20) == 5.0


def test_percentile_cont_of_nothing_is_none() -> None:
    assert percentile_cont([], 0.5) is None
