"""The serving tables must hold exactly what the live queries they replaced returned.

The API used to compute these from prediction_errors per request (ADR-0065). The old
queries are kept here, verbatim in what they compute, as the reference.
"""

from __future__ import annotations

import asyncpg
import pytest

from ontime_sd.serving_tables import refresh_serving_tables
from tests.test_headline_summary import clean  # noqa: F401
from tests.test_route_summary import _seed_with_routes

GAP = 180


@pytest.fixture
async def seeded(db_pool: asyncpg.Pool, clean: None) -> asyncpg.Pool:  # noqa: F811
    for table in ("stop_route_bias", "route_bias", "route_early_tail", "replay_candidates"):
        await db_pool.execute(f"truncate {table}")
    await _seed_with_routes(db_pool)
    # Several stops per route, so the stop level differs from the route level.
    await db_pool.execute("update prediction_errors set stop_id = 'S' || (stop_sequence % 3)")
    await refresh_serving_tables(db_pool)
    return db_pool


@pytest.mark.parametrize("horizon", [1, 5, 10, 20])
async def test_bias_matches_the_live_query(seeded: asyncpg.Pool, horizon: int) -> None:
    live_pairs = await seeded.fetch(
        """
        select stop_id, route_id, count(*) as n, avg(error_seconds)::float8 as bias
        from prediction_errors
        where source = 'mts' and horizon_minutes = $1 and ping_gap_seconds <= $2
          and route_id is not null
        group by stop_id, route_id
        """,
        horizon,
        GAP,
    )
    stored_pairs = await seeded.fetch(
        "select stop_id, route_id, n, bias from stop_route_bias "
        "where horizon_minutes = $1 and max_ping_gap = $2",
        horizon,
        GAP,
    )
    live = {(r["stop_id"], r["route_id"]): (r["n"], r["bias"]) for r in live_pairs}
    stored = {(r["stop_id"], r["route_id"]): (r["n"], r["bias"]) for r in stored_pairs}
    assert live, "the seed should not be empty"
    assert live.keys() == stored.keys()
    for key in live:
        assert stored[key][0] == live[key][0]
        assert stored[key][1] == pytest.approx(live[key][1], abs=1e-9)

    live_routes = await seeded.fetch(
        """
        select route_id, count(*) as n, avg(error_seconds)::float8 as bias
        from prediction_errors
        where source = 'mts' and horizon_minutes = $1 and ping_gap_seconds <= $2
          and route_id is not null
        group by route_id
        """,
        horizon,
        GAP,
    )
    stored_routes = {
        r["route_id"]: (r["n"], r["bias"])
        for r in await seeded.fetch(
            "select route_id, n, bias from route_bias "
            "where horizon_minutes = $1 and max_ping_gap = $2",
            horizon,
            GAP,
        )
    }
    assert {r["route_id"] for r in live_routes} == stored_routes.keys()
    for r in live_routes:
        assert stored_routes[r["route_id"]][0] == r["n"]
        assert stored_routes[r["route_id"]][1] == pytest.approx(r["bias"], abs=1e-9)


@pytest.mark.parametrize("horizon", [5, 10])
async def test_early_tail_matches_the_live_query(seeded: asyncpg.Pool, horizon: int) -> None:
    live = await seeded.fetch(
        """
        select route_id, count(*) as n,
               avg(error_seconds)::float8 as mean,
               (percentile_cont(0.9) within group (order by error_seconds))::float8 as p90
        from prediction_errors
        where source = 'mts' and horizon_minutes = $1 and ping_gap_seconds <= $2
          and route_id is not null
        group by route_id
        """,
        horizon,
        GAP,
    )
    stored = {
        r["route_id"]: r
        for r in await seeded.fetch(
            "select route_id, n, mean, p90 from route_early_tail "
            "where horizon_minutes = $1 and max_ping_gap = $2",
            horizon,
            GAP,
        )
    }
    assert live
    assert {r["route_id"] for r in live} == stored.keys()
    for r in live:
        s = stored[r["route_id"]]
        assert s["n"] == r["n"]
        assert s["mean"] == pytest.approx(r["mean"], abs=1e-9)
        assert s["p90"] == pytest.approx(r["p90"], abs=1e-9)


async def test_a_refresh_replaces_rather_than_appends(seeded: asyncpg.Pool) -> None:
    before = await seeded.fetchval("select count(*) from stop_route_bias")
    await refresh_serving_tables(seeded)
    assert await seeded.fetchval("select count(*) from stop_route_bias") == before
    names = {r["name"] for r in await seeded.fetch("select name from serving_tables_refreshed")}
    assert names == {"stop_route_bias", "route_bias", "route_early_tail", "replay_candidates"}
