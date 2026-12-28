"""The live ride endpoint: one running trip, its pings, and each stop's times."""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta

import asyncpg
import httpx
import pytest_asyncio

from ontime_sd.api import create_app
from ontime_sd.config import SERVICE_TZ
from tests.conftest import make_settings

VERSION = "b" * 64
TABLES = (
    "live_predictions",
    "predictions",
    "vehicle_positions",
    "stop_times",
    "shapes",
    "trips",
    "stops",
    "stop_route_bias",
    "route_bias",
    "feed_versions",
)


@pytest_asyncio.fixture(loop_scope="session")
async def seeded(db_pool: asyncpg.Pool) -> AsyncIterator[datetime]:
    async def wipe() -> None:
        for table in TABLES:
            await db_pool.execute(f"truncate {table} cascade")

    await wipe()
    now = datetime.now(UTC)
    await db_pool.execute(
        "insert into feed_versions (feed_version, source_url, loaded_at) "
        "values ($1, 'https://example.test/f.zip', now())",
        VERSION,
    )
    await db_pool.execute(
        "insert into trips (feed_version, trip_id, route_id, service_id, shape_id) "
        "values ($1, 'trip-1', 'route-9', 'svc', 'shape-1')",
        VERSION,
    )
    for seq, stop in ((1, "stop-A"), (2, "stop-B")):
        await db_pool.execute(
            "insert into stops (feed_version, stop_id, stop_name, stop_lat, stop_lon) "
            "values ($1, $2, $2, 32.87, -117.24)",
            VERSION,
            stop,
        )
        await db_pool.execute(
            "insert into stop_times (feed_version, trip_id, stop_sequence, stop_id) "
            "values ($1, 'trip-1', $2, $3)",
            VERSION,
            seq,
            stop,
        )
        await db_pool.execute(
            "insert into shapes (feed_version, shape_id, shape_pt_sequence, "
            "shape_pt_lat, shape_pt_lon) values ($1, 'shape-1', $2, 32.87, -117.24)",
            VERSION,
            seq,
        )
    yield now
    await wipe()


@pytest_asyncio.fixture(loop_scope="session")
async def client(db_pool: asyncpg.Pool) -> AsyncIterator[httpx.AsyncClient]:
    transport = httpx.ASGITransport(app=create_app(make_settings(), pool=db_pool))
    async with httpx.AsyncClient(transport=transport, base_url="http://test") as c:
        yield c


async def _ping(pool: asyncpg.Pool, vehicle: str, at: datetime) -> None:
    await pool.execute(
        "insert into vehicle_positions (vehicle_id, ts, trip_id, start_date, lat, lon) "
        "values ($1, $2, 'trip-1', $3, 32.87, -117.24)",
        vehicle,
        at,
        at.astimezone(SERVICE_TZ).date(),
    )


async def _mts(pool: asyncpg.Pool, now: datetime, seq: int, arrival: datetime, ago: int) -> None:
    await pool.execute(
        "insert into predictions (start_date, trip_id, stop_sequence, observed_at, arrival_time) "
        "values ($1, 'trip-1', $2, $3, $4)",
        now.astimezone(SERVICE_TZ).date(),
        seq,
        now - timedelta(seconds=ago),
        arrival,
    )


async def _gps(
    pool: asyncpg.Pool, now: datetime, seq: int, arrival: datetime, age_seconds: int
) -> None:
    await pool.execute(
        "insert into live_predictions (start_date, trip_id, stop_sequence, stop_id, "
        "predicted_arrival, origin_ts, origin_received_at, predicted_at, model_sha256) "
        "values ($1, 'trip-1', $2, 'x', $3, $4, $4, $4, 'sha')",
        now.astimezone(SERVICE_TZ).date(),
        seq,
        arrival,
        now - timedelta(seconds=age_seconds),
    )


async def test_pings_come_from_the_newest_vehicle_in_time_order(
    client: httpx.AsyncClient, db_pool: asyncpg.Pool, seeded: datetime
) -> None:
    await _ping(db_pool, "old-bus", seeded - timedelta(seconds=90))
    await _ping(db_pool, "bus", seeded - timedelta(seconds=30))
    await _ping(db_pool, "bus", seeded - timedelta(seconds=60))

    body = (await client.get("/api/live/trips/trip-1")).json()

    times = [datetime.fromisoformat(p["ts"]) for p in body["pings"]]
    assert times == [seeded - timedelta(seconds=60), seeded - timedelta(seconds=30)]
    assert [s["stop_id"] for s in body["stops"]] == ["stop-A", "stop-B"]
    assert len(body["shape"]) == 2


async def test_fresh_gps_predictions_are_used_and_stale_ones_ignored(
    client: httpx.AsyncClient, db_pool: asyncpg.Pool, seeded: datetime
) -> None:
    await _ping(db_pool, "bus", seeded - timedelta(seconds=30))
    later = seeded + timedelta(minutes=5)
    await _mts(db_pool, seeded, 1, later - timedelta(minutes=1), ago=120)
    await _mts(db_pool, seeded, 1, later, ago=30)
    await _gps(db_pool, seeded, 1, later + timedelta(seconds=40), age_seconds=10)
    await _gps(db_pool, seeded, 2, later, age_seconds=600)

    first, second = (await client.get("/api/live/trips/trip-1")).json()["stops"]

    assert datetime.fromisoformat(first["mts_arrival"]) == later  # the newest MTS row
    assert datetime.fromisoformat(first["our_arrival"]) == later + timedelta(seconds=40)
    assert first["our_basis"] == "gps"
    # Stale model row and no MTS or bias history: nothing to claim.
    assert second["our_arrival"] is None and second["our_basis"] is None


async def test_without_a_model_row_ours_is_mts_less_the_measured_bias(
    client: httpx.AsyncClient, db_pool: asyncpg.Pool, seeded: datetime
) -> None:
    await db_pool.execute(
        "insert into route_bias (horizon_minutes, max_ping_gap, route_id, n, bias) "
        "values (10, 180, 'route-9', 1000, 30)"
    )
    later = seeded + timedelta(minutes=5)
    await _mts(db_pool, seeded, 1, later, ago=30)

    stop = (await client.get("/api/live/trips/trip-1")).json()["stops"][0]

    assert stop["our_basis"] == "corrected"
    assert datetime.fromisoformat(stop["our_arrival"]) == later - timedelta(seconds=30)


async def test_a_bus_not_yet_on_the_road_has_stops_but_no_pings(
    client: httpx.AsyncClient, db_pool: asyncpg.Pool, seeded: datetime
) -> None:
    await _ping(db_pool, "bus", seeded - timedelta(hours=2))

    body = (await client.get("/api/live/trips/trip-1")).json()

    assert body["pings"] == []
    assert len(body["stops"]) == 2


async def test_an_unknown_trip_is_a_404(client: httpx.AsyncClient, seeded: datetime) -> None:
    assert (await client.get("/api/live/trips/nope")).status_code == 404
