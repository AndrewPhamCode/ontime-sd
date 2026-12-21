"""The cache for slow, slowly changing views. See DESIGN.md ADR-0064."""

from __future__ import annotations

import asyncio
import json
from collections.abc import AsyncIterator

import asyncpg
import httpx
import pytest
import pytest_asyncio

from ontime_sd.api import _BIAS_CODEC, _EARLY_TAIL_CODEC, create_app
from ontime_sd.heavy_cache import CACHE_VERSION, HeavyCache
from tests.conftest import make_settings


@pytest_asyncio.fixture(loop_scope="session")
async def clean(db_pool: asyncpg.Pool) -> AsyncIterator[None]:
    await db_pool.execute("truncate api_cache")
    yield
    await db_pool.execute("truncate api_cache")


def _cache(pool: asyncpg.Pool, *, ttl: float = 60, persist: bool = True) -> HeavyCache:
    return HeavyCache(lambda: pool, ttl=ttl, persist=persist)


async def test_a_cold_key_is_computed_once_for_concurrent_callers() -> None:
    cache = _cache(None, persist=False)  # type: ignore[arg-type]
    calls = 0

    async def produce() -> int:
        nonlocal calls
        calls += 1
        await asyncio.sleep(0.05)
        return 5

    assert await asyncio.gather(*(cache.get("k", produce) for _ in range(8))) == [5] * 8
    assert calls == 1


async def test_heavy_queries_never_overlap_across_keys() -> None:
    cache = _cache(None, persist=False)  # type: ignore[arg-type]
    running = peak = 0

    def producer(value: int):
        async def produce() -> int:
            nonlocal running, peak
            running += 1
            peak = max(peak, running)
            await asyncio.sleep(0.03)
            running -= 1
            return value

        return produce

    await asyncio.gather(*(cache.get(f"k{i}", producer(i)) for i in range(5)))

    assert peak == 1


async def test_a_stale_value_is_returned_at_once_and_refreshed_behind_it() -> None:
    cache = _cache(None, persist=False, ttl=0.05)  # type: ignore[arg-type]
    gate = asyncio.Event()
    version = 0

    async def produce() -> int:
        nonlocal version
        version += 1
        if version > 1:
            await gate.wait()
        return version

    assert await cache.get("k", produce) == 1
    await asyncio.sleep(0.1)

    # Expired, and the refresh is blocked: the caller still gets the old value now.
    assert await asyncio.wait_for(cache.get("k", produce), 1) == 1
    gate.set()
    await cache.settle()
    assert await cache.get("k", produce) == 2


async def test_a_failed_refresh_keeps_the_old_value() -> None:
    cache = _cache(None, persist=False, ttl=0.05)  # type: ignore[arg-type]
    fail = False

    async def produce() -> int:
        if fail:
            raise RuntimeError("scan failed")
        return 1

    assert await cache.get("k", produce) == 1
    fail = True
    await asyncio.sleep(0.1)

    assert await cache.get("k", produce) == 1
    await cache.settle()
    assert await cache.get("k", produce) == 1


@pytest.mark.usefixtures("clean")
async def test_a_restart_starts_warm_from_the_table(db_pool: asyncpg.Pool) -> None:
    first = _cache(db_pool)

    async def produce() -> dict:
        return {"answer": 42}

    await first.get("k", produce)

    async def must_not_run() -> dict:
        raise AssertionError("a fresh persisted value should be used, not recomputed")

    restarted = _cache(db_pool)
    assert await restarted.get("k", must_not_run) == {"answer": 42}


@pytest.mark.usefixtures("clean")
async def test_an_old_persisted_value_is_served_and_refreshed(db_pool: asyncpg.Pool) -> None:
    await db_pool.execute(
        "insert into api_cache (key, value, computed_at) "
        "values ($1, '1'::jsonb, now() - interval '2 hours')",
        f"{CACHE_VERSION}:k",
    )
    cache = _cache(db_pool, ttl=60)

    async def produce() -> int:
        return 2

    assert await cache.get("k", produce) == 1, "the old value comes back immediately"
    await cache.settle()
    assert await cache.get("k", produce) == 2
    stored = await db_pool.fetchval(
        "select value from api_cache where key = $1", f"{CACHE_VERSION}:k"
    )
    assert json.loads(stored) == 2


@pytest.mark.usefixtures("clean")
async def test_a_row_from_another_version_is_ignored(db_pool: asyncpg.Pool) -> None:
    await db_pool.execute("insert into api_cache (key, value) values ('v0:k', '1'::jsonb)")
    cache = _cache(db_pool)

    async def produce() -> int:
        return 9

    assert await cache.get("k", produce) == 9


def test_the_bias_tables_survive_json() -> None:
    bias = {"stop_route": {("s1", "r1"): (12, -30.5)}, "route": {"r1": (40, 12.0)}}
    assert _BIAS_CODEC.decode(json.loads(json.dumps(_BIAS_CODEC.encode(bias)))) == bias
    tails = {"r1": (40, 12.0, 180.0)}
    assert (
        _EARLY_TAIL_CODEC.decode(json.loads(json.dumps(_EARLY_TAIL_CODEC.encode(tails)))) == tails
    )


async def _get(app, url: str) -> dict:
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.get(url)
    assert response.status_code == 200, response.text
    return response.json()


@pytest.mark.usefixtures("clean")
async def test_a_restarted_api_serves_the_stored_data_quality(db_pool: asyncpg.Pool) -> None:
    first = create_app(make_settings(), pool=db_pool, persist_cache=True)
    await _get(first, "/api/data-quality")
    stored = json.loads(
        await db_pool.fetchval(
            "select value from api_cache where key = $1", f"{CACHE_VERSION}:quality"
        )
    )
    stored["arrivals_total"] = 777
    await db_pool.execute(
        "update api_cache set value = $1::jsonb where key = $2",
        json.dumps(stored),
        f"{CACHE_VERSION}:quality",
    )

    restarted = create_app(make_settings(), pool=db_pool, persist_cache=True)
    body = await _get(restarted, "/api/data-quality")

    assert body["arrivals_total"] == 777


@pytest.mark.usefixtures("clean")
async def test_data_quality_wording_follows_the_filter_not_the_cache(
    db_pool: asyncpg.Pool,
) -> None:
    app = create_app(make_settings(), pool=db_pool, persist_cache=False)
    tight = await _get(app, "/api/data-quality?max_ping_gap=60")
    loose = await _get(app, "/api/data-quality?max_ping_gap=600")

    assert tight["caveats"] != loose["caveats"]
    assert "1 min 0s" in " ".join(tight["caveats"])
    assert "10 min 0s" in " ".join(loose["caveats"])


@pytest.mark.usefixtures("clean")
async def test_warming_stores_every_slow_view(db_pool: asyncpg.Pool) -> None:
    app = create_app(make_settings(), pool=db_pool, persist_cache=True)

    assert await app.state.warm_heavy() == 5

    keys = {r["key"] for r in await db_pool.fetch("select key from api_cache")}
    assert len(keys) == 5
