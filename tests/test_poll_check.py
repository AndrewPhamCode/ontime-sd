"""scripts/poll_check.sql: the weekly run's "did we cost the collector polls" check.

It must fail the run for what the run can cause (the poller not trying, or a
db_error) and only warn when MTS's feed is down while the poller keeps trying.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from datetime import UTC, datetime, timedelta
from pathlib import Path

import asyncpg
import pytest_asyncio

SQL = (Path(__file__).parent.parent / "scripts" / "poll_check.sql").read_text()


@pytest_asyncio.fixture(loop_scope="session")
async def clean(db_pool: asyncpg.Pool) -> AsyncIterator[datetime]:
    await db_pool.execute("truncate poll_log")
    yield datetime.now(UTC)
    await db_pool.execute("truncate poll_log")


async def _polls(
    pool: asyncpg.Pool,
    start: datetime,
    rows: list[tuple[float, str]],
    feed: str = "vehicle_positions",
) -> None:
    await pool.executemany(
        "insert into poll_log (feed, started_at, status) values ($1, $2, $3)",
        [(feed, start + timedelta(seconds=at), status) for at, status in rows],
    )


async def _check(pool: asyncpg.Pool, run_start: datetime) -> asyncpg.Record:
    return await pool.fetchrow(SQL.replace("RUN_START", run_start.isoformat()))


def _steady(seconds_from: float, seconds_to: float) -> list[tuple[float, str]]:
    out, at = [], seconds_from
    while at <= seconds_to:
        out.append((at, "ok"))
        at += 15
    return out


async def test_a_quiet_run_passes(db_pool: asyncpg.Pool, clean: datetime) -> None:
    start = clean - timedelta(minutes=10)
    await _polls(db_pool, start, _steady(0, 595))

    r = await _check(db_pool, start)

    assert r["healthy_gap"] == 15 and r["error_gap"] == -1 and r["success_gap"] == 15
    assert r["db_errors"] == 0 and r["since_last"] <= 15 and r["last_healthy"]


async def test_mts_down_with_the_poller_backing_off_is_not_ours(
    db_pool: asyncpg.Pool, clean: datetime
) -> None:
    # The shape of 2026-12-28 04:33: connection failures, backoff waits of up to
    # 110 s, then healthy again. Five minutes without a good poll.
    start = clean - timedelta(minutes=10)
    outage = [
        (15, "http_error"),
        (20, "http_error"),
        (35, "http_error"),
        (72, "http_error"),
        (182, "http_error"),
    ]
    await _polls(db_pool, start, [(0, "ok"), *outage, *_steady(287, 595)])

    r = await _check(db_pool, start)

    assert r["healthy_gap"] <= 60, "the wait after the last good poll was the normal 15 s"
    assert 60 < r["error_gap"] <= 360
    assert r["success_gap"] == 287
    assert r["db_errors"] == 0


async def test_a_stalled_poller_is_caught(db_pool: asyncpg.Pool, clean: datetime) -> None:
    start = clean - timedelta(minutes=10)
    await _polls(db_pool, start, [*_steady(0, 120), *_steady(240, 595)])

    r = await _check(db_pool, start)

    assert r["healthy_gap"] == 120


async def test_a_poller_stuck_past_its_backoff_is_caught(
    db_pool: asyncpg.Pool, clean: datetime
) -> None:
    start = clean - timedelta(minutes=15)
    await _polls(db_pool, start, [(0, "ok"), (15, "http_error"), *_steady(415, 895)])

    r = await _check(db_pool, start)

    assert r["error_gap"] == 400


async def test_db_errors_count_from_either_feed(db_pool: asyncpg.Pool, clean: datetime) -> None:
    start = clean - timedelta(minutes=2)
    await _polls(db_pool, start, _steady(0, 115))
    await _polls(db_pool, start, [(30, "db_error")], feed="trip_updates")

    r = await _check(db_pool, start)

    assert r["db_errors"] == 1 and r["failed"] == 1


async def test_a_poller_that_stopped_at_the_end_is_caught(
    db_pool: asyncpg.Pool, clean: datetime
) -> None:
    start = clean - timedelta(minutes=10)
    await _polls(db_pool, start, _steady(0, 300))

    r = await _check(db_pool, start)

    assert r["since_last"] >= 290 and r["last_healthy"]
