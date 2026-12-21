"""Routes, the error distribution, the single-flight cache and the warmer.

Same bargain as test_headline_summary.py: the precomputed path is only acceptable if
it says exactly what the live query says, so each test runs one endpoint down both
routes over the same rows. See DESIGN.md ADR-0062.
"""

from __future__ import annotations

import asyncio

import asyncpg
import httpx
import pytest

from ontime_sd.api import TIME_BANDS, _TtlCache, create_app
from ontime_sd.headline_summary import GAP_TIERS, days_in, refresh_headline_summary
from tests.conftest import make_settings
from tests.test_headline_summary import FIRST, LAST, VERSION, _get, _seed_rows, clean  # noqa: F401


async def _seed_with_routes(pool: asyncpg.Pool) -> None:
    await _seed_rows(pool)
    # Four routes and some trips with none. The route belongs to the trip, so every
    # source of one key gets the same one, as in the real table.
    await pool.execute(
        "update prediction_errors set route_id = case "
        "when abs(hashtext(trip_id)) % 5 = 4 then null "
        "else 'R' || (abs(hashtext(trip_id)) % 4) end"
    )
    for route in range(4):
        await pool.execute(
            "insert into routes (feed_version, route_id, route_long_name) values ($1, $2, $3)",
            VERSION,
            f"R{route}",
            f"Route {route}",
        )


def _routes_by_id(body: list[dict]) -> dict[str, dict]:
    return {row["route_id"]: row for row in body}


def _assert_same_routes(summary: list[dict], live: list[dict]) -> None:
    a, b = _routes_by_id(summary), _routes_by_id(live)
    assert a.keys() == b.keys()
    for key in a:
        assert a[key]["n"] == b[key]["n"], key
        assert a[key]["route_name"] == b[key]["route_name"], key
        assert a[key]["mts_mae_seconds"] == pytest.approx(b[key]["mts_mae_seconds"], abs=1e-6)
        if b[key]["model_mae_seconds"] is None:
            assert a[key]["model_mae_seconds"] is None
        else:
            assert a[key]["model_mae_seconds"] == pytest.approx(
                b[key]["model_mae_seconds"], abs=1e-6
            )


@pytest.mark.usefixtures("clean")
async def test_routes_summary_matches_the_live_query(db_pool: asyncpg.Pool) -> None:
    await _seed_with_routes(db_pool)

    def url(gap: int, band: str, horizon: int) -> str:
        return (
            f"/api/routes?horizon={horizon}&max_ping_gap={gap}&time_band={band}"
            "&min_n=1&compare=lgbm"
        )

    live = {}
    for gap in GAP_TIERS:
        for band in TIME_BANDS:
            for horizon in (1, 10):
                live[(gap, band, horizon)] = await _get(db_pool, url(gap, band, horizon))
    assert live[(180, "all", 10)], "the seed should not be empty"

    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))

    for (gap, band, horizon), expected in live.items():
        _assert_same_routes(await _get(db_pool, url(gap, band, horizon)), expected)


@pytest.mark.usefixtures("clean")
async def test_routes_min_n_matches_the_live_query(db_pool: asyncpg.Pool) -> None:
    await _seed_with_routes(db_pool)
    url = "/api/routes?horizon=10&max_ping_gap=180&min_n=2000&compare=lgbm"
    live = await _get(db_pool, url)
    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))
    _assert_same_routes(await _get(db_pool, url), live)


@pytest.mark.usefixtures("clean")
async def test_the_routes_summary_path_is_the_one_being_taken(db_pool: asyncpg.Pool) -> None:
    await _seed_with_routes(db_pool)
    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))
    await db_pool.execute("truncate prediction_errors")

    body = await _get(db_pool, "/api/routes?horizon=10&max_ping_gap=180&min_n=1")

    assert body, "the summary should answer without prediction_errors"


@pytest.mark.usefixtures("clean")
async def test_days_summarised_before_route_rows_existed_use_the_live_query(
    db_pool: asyncpg.Pool,
) -> None:
    await _seed_with_routes(db_pool)
    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))
    await db_pool.execute("update headline_summary_days set routes_refreshed_at = null")
    await db_pool.execute("truncate prediction_errors")

    # With the source rows gone, an empty answer proves the live query ran.
    assert await _get(db_pool, "/api/routes?horizon=10&max_ping_gap=180&min_n=1") == []


@pytest.mark.usefixtures("clean")
async def test_distribution_summary_matches_the_live_query(db_pool: asyncpg.Pool) -> None:
    await _seed_rows(db_pool)

    def url(gap: int, band: str, horizon: int) -> str:
        return f"/api/error-distribution?horizon={horizon}&max_ping_gap={gap}&time_band={band}"

    live = {}
    for gap in GAP_TIERS:
        for band in TIME_BANDS:
            for horizon in (1, 20):
                live[(gap, band, horizon)] = await _get(db_pool, url(gap, band, horizon))
    assert live[(180, "all", 20)], "the seed should not be empty"

    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))

    for (gap, band, horizon), expected in live.items():
        assert await _get(db_pool, url(gap, band, horizon)) == expected, (gap, band, horizon)


@pytest.mark.usefixtures("clean")
async def test_the_distribution_summary_path_is_the_one_being_taken(
    db_pool: asyncpg.Pool,
) -> None:
    await _seed_rows(db_pool)
    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))
    await db_pool.execute("truncate prediction_errors")

    body = await _get(db_pool, "/api/error-distribution?horizon=10&max_ping_gap=180")

    assert body


# --- the cache ---------------------------------------------------------------


async def test_concurrent_requests_for_one_key_run_the_query_once() -> None:
    cache = _TtlCache(ttl=60)
    calls = 0

    async def produce() -> int:
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.05)
        return 7

    results = await asyncio.gather(*(cache.get("k", produce) for _ in range(10)))

    assert results == [7] * 10
    assert calls == 1


async def test_different_keys_do_not_wait_for_each_other() -> None:
    cache = _TtlCache(ttl=60)
    slow = asyncio.Event()

    async def blocked() -> int:
        await slow.wait()
        return 1

    async def quick() -> int:
        return 2

    waiting = asyncio.create_task(cache.get("slow", blocked))
    assert await asyncio.wait_for(cache.get("quick", quick), 1) == 2
    slow.set()
    assert await waiting == 1


@pytest.mark.usefixtures("clean")
async def test_warming_fills_the_cache_for_the_default_views(db_pool: asyncpg.Pool) -> None:
    await _seed_with_routes(db_pool)
    await refresh_headline_summary(db_pool, days_in(FIRST, LAST))
    app = create_app(make_settings(), pool=db_pool)

    # window, model-run, replay, headline, then routes and distribution at 4 horizons.
    assert await app.state.warm_once() == 4 + 2 * 4

    # Now nothing but the cache can answer.
    await db_pool.execute("truncate prediction_errors, headline_summary, route_summary")
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        body = (await client.get("/api/headline?max_ping_gap=180&time_band=all")).json()
    assert body["rows"]
