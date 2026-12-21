"""Drive mode replay endpoints.

A replay must only offer trips whose every arrival meets the label standard, and
it must serve the same prediction_errors numbers the headline scores.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import UTC, date, datetime, timedelta

import asyncpg
import httpx
import pytest_asyncio

from ontime_sd.api import create_app
from ontime_sd.serving_tables import refresh_serving_tables
from tests.conftest import make_settings

DAY = date(2026, 10, 2)
T0 = datetime(2026, 10, 2, 19, 0, tzinfo=UTC)
VERSION = "b" * 64
STOPS = 3


@pytest_asyncio.fixture(loop_scope="session")
async def clean(db_pool: asyncpg.Pool) -> AsyncIterator[None]:
    tables = (
        "prediction_errors",
        "arrivals",
        "shapes",
        "trips",
        "routes",
        "stops",
        "vehicle_positions",
        "stop_route_bias",
        "route_bias",
        "route_early_tail",
        "replay_candidates",
        "feed_versions",
    )

    async def wipe() -> None:
        for table in tables:
            await db_pool.execute(f"truncate {table} cascade")

    await wipe()
    yield
    await wipe()


@pytest_asyncio.fixture(loop_scope="session")
async def client(db_pool: asyncpg.Pool) -> AsyncIterator[httpx.AsyncClient]:
    app = create_app(make_settings(), pool=db_pool)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as c:
        yield c


async def _seed(
    pool: asyncpg.Pool,
    trip_id: str,
    gap: int,
    predictions: bool = True,
    origin: datetime = T0,
    day: date = DAY,
) -> None:
    await pool.execute(
        "insert into trips (feed_version, trip_id, route_id, service_id, shape_id) "
        "values ($1, $2, 'route-9', 'svc', 'shape-1')",
        VERSION,
        trip_id,
    )
    for seq in range(1, STOPS + 1):
        arrived = origin + timedelta(minutes=5 * seq)
        await pool.execute(
            """
            insert into arrivals (start_date, trip_id, stop_sequence, feed_version,
                                  stop_id, vehicle_id, arrived_at, method,
                                  ping_gap_seconds)
            values ($1, $2, $3, $4, $5, 'bus-1', $6, 'interpolated', $7)
            """,
            day,
            trip_id,
            seq,
            VERSION,
            f"stop-{seq}",
            arrived,
            gap,
        )
        if predictions:
            for source in ("mts", "lgbm"):
                await pool.execute(
                    """
                    insert into prediction_errors (
                        start_date, trip_id, stop_sequence, horizon_minutes, source,
                        feed_version, stop_id, route_id, arrived_at, predicted_arrival,
                        predicted_at, error_seconds, abs_error_seconds,
                        ping_gap_seconds, service_minute, is_weekend, has_all_horizons)
                    values ($1, $2, $3, 5, $4, $5, $6, 'route-9', $7::timestamptz,
                            $7::timestamptz + interval '60 seconds',
                            $7::timestamptz - interval '5 minutes',
                            60, 60, 30, 720, false, true)
                    """,
                    day,
                    trip_id,
                    seq,
                    source,
                    VERSION,
                    f"stop-{seq}",
                    arrived,
                )
        await pool.execute(
            """
            insert into vehicle_positions (vehicle_id, ts, trip_id, start_date, lat, lon)
            values ($5, $1, $2, $3, $4, -117.24)
            """,
            arrived,
            trip_id,
            day,
            32.87 + seq * 0.001,
            f"bus-{trip_id}",
        )


async def _seed_static(pool: asyncpg.Pool) -> None:
    await pool.execute(
        "insert into feed_versions (feed_version, source_url, loaded_at) "
        "values ($1, 'https://example.test/f.zip', now())",
        VERSION,
    )
    for seq in range(1, STOPS + 1):
        await pool.execute(
            "insert into stops (feed_version, stop_id, stop_name, stop_lat, stop_lon) "
            "values ($1, $2, $3, $4, -117.24)",
            VERSION,
            f"stop-{seq}",
            f"Stop {seq}",
            32.87 + seq * 0.001,
        )
        await pool.execute(
            "insert into shapes (feed_version, shape_id, shape_pt_sequence, "
            "shape_pt_lat, shape_pt_lon) values ($1, 'shape-1', $2, $3, -117.24)",
            VERSION,
            seq,
            32.87 + seq * 0.001,
        )


async def test_lists_only_trips_meeting_the_label_standard(
    client: httpx.AsyncClient, db_pool: asyncpg.Pool, clean: None
) -> None:
    await _seed_static(db_pool)
    await _seed(db_pool, "good-trip", gap=30)
    await _seed(db_pool, "guessed-trip", gap=900)

    await refresh_serving_tables(db_pool)
    response = await client.get("/api/replay/trips", params={"min_stops": 2})

    assert response.status_code == 200
    assert [t["trip_id"] for t in response.json()] == ["good-trip"]


async def test_skips_trips_without_predictions_and_overnight_trips(
    client: httpx.AsyncClient, db_pool: asyncpg.Pool, clean: None
) -> None:
    await _seed_static(db_pool)
    await _seed(db_pool, "good-trip", gap=30)
    # Nothing for the HUD to compare against.
    await _seed(db_pool, "no-predictions", gap=30, predictions=False)
    # 09:00 UTC is 02:00 in San Diego: a parked-bus run, a poor demo.
    await _seed(
        db_pool,
        "overnight",
        gap=30,
        origin=datetime(2026, 10, 2, 9, 0, tzinfo=UTC),
    )

    await refresh_serving_tables(db_pool)
    response = await client.get("/api/replay/trips", params={"min_stops": 2})

    assert [t["trip_id"] for t in response.json()] == ["good-trip"]


async def test_list_spreads_across_days_instead_of_taking_only_the_newest(
    client: httpx.AsyncClient, db_pool: asyncpg.Pool, clean: None
) -> None:
    await _seed_static(db_pool)
    # Three trips on the newest day and one on an earlier day. Newest first would
    # fill a limit of 2 from the newest day alone.
    newest = date(2026, 10, 3)
    older = date(2026, 10, 1)
    for i, offset in enumerate((0, 20, 40)):
        await _seed(
            db_pool,
            f"new-{i}",
            gap=30,
            origin=datetime(2026, 10, 3, 19, offset, tzinfo=UTC),
            day=newest,
        )
    await _seed(
        db_pool,
        "old-0",
        gap=30,
        origin=datetime(2026, 10, 1, 19, 0, tzinfo=UTC),
        day=older,
    )

    await refresh_serving_tables(db_pool)
    response = await client.get("/api/replay/trips", params={"min_stops": 2, "limit": 2})

    trips = response.json()
    assert {t["start_date"] for t in trips} == {"2026-10-03", "2026-10-01"}
    # Within the day the newest trip comes first, and the list itself is newest first.
    assert [t["trip_id"] for t in trips] == ["new-2", "old-0"]


async def test_trip_payload_carries_shape_stops_pings_and_scored_etas(
    client: httpx.AsyncClient, db_pool: asyncpg.Pool, clean: None
) -> None:
    await _seed_static(db_pool)
    await _seed(db_pool, "good-trip", gap=30, predictions=False)
    arrived = T0 + timedelta(minutes=5)
    await db_pool.execute(
        """
        insert into prediction_errors (
            start_date, trip_id, stop_sequence, horizon_minutes, source, feed_version,
            stop_id, route_id, arrived_at, predicted_arrival, predicted_at,
            error_seconds, abs_error_seconds, ping_gap_seconds, service_minute,
            is_weekend, has_all_horizons)
        values ($1, 'good-trip', 1, 5, 'mts', $2, 'stop-1', 'route-9', $3::timestamptz,
                $3::timestamptz + interval '120 seconds',
                $3::timestamptz - interval '5 minutes',
                120, 120, 30, 720, false, true)
        """,
        DAY,
        VERSION,
        arrived,
    )

    response = await client.get(f"/api/replay/trips/{DAY}/good-trip")

    assert response.status_code == 200
    body = response.json()
    assert len(body["shape"]) == STOPS
    assert len(body["pings"]) == STOPS
    assert [s["stop_sequence"] for s in body["stops"]] == [1, 2, 3]
    assert body["stops"][0]["mts"]["error_seconds"] == 120
    assert body["stops"][0]["lgbm"] is None
    assert body["stops"][1]["mts"] is None


async def test_unknown_trip_is_404(client: httpx.AsyncClient, clean: None) -> None:
    response = await client.get(f"/api/replay/trips/{DAY}/nope")
    assert response.status_code == 404
