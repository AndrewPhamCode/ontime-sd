"""Slow, slowly changing answers: serve the last one, refresh in the background.

Some views scan tables of millions of rows (the stop list, data quality, recorded
trips, per stop bias) and change only when the nightly pipeline runs. A short TTL
cache re-runs them every minute while anyone is using the page, and on a small host
those scans saturate the disk and slow every other request. See DESIGN.md ADR-0064.

This cache differs from the TTL cache in four ways:

- An expired value is returned at once and refreshed in the background, so a visitor
  never waits for a scan once one value exists.
- One heavy query runs at a time, across all keys, so they cannot pile onto each
  other or onto the live endpoints.
- Values are written to `api_cache`, so a restart starts warm instead of cold.
- A failed refresh keeps the old value and logs, instead of failing the request.
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any

import asyncpg

log = logging.getLogger(__name__)

# Bump when a stored shape changes, so old rows are ignored rather than misread.
CACHE_VERSION = "v1"


@dataclass(frozen=True)
class Codec:
    """How a value becomes JSON and back. Needed because a bias table has tuple keys."""

    encode: Callable[[Any], Any]
    decode: Callable[[Any], Any]


class HeavyCache:
    def __init__(
        self,
        pool_getter: Callable[[], asyncpg.Pool | None],
        *,
        ttl: float,
        persist: bool,
    ) -> None:
        self._pool = pool_getter
        self.ttl = ttl
        self.persist = persist
        # key -> (value, age in seconds when stored, monotonic time when stored)
        self._memory: dict[str, tuple[Any, float, float]] = {}
        self._slot = asyncio.Semaphore(1)
        self._locks: dict[str, asyncio.Lock] = {}
        self._refreshing: set[str] = set()
        self._tasks: set[asyncio.Task] = set()

    def _age(self, key: str) -> float | None:
        hit = self._memory.get(key)
        if hit is None:
            return None
        _value, age_at_store, stored = hit
        return age_at_store + (_now() - stored)

    async def get(
        self, key: str, produce: Callable[[], Awaitable[Any]], codec: Codec | None = None
    ) -> Any:
        key = f"{CACHE_VERSION}:{key}"
        age = self._age(key)
        if age is None:
            await self._load_from_table(key, codec)
            age = self._age(key)
        if age is not None:
            if age >= self.ttl:
                self._refresh_in_background(key, produce, codec)
            return self._memory[key][0]
        # Nothing anywhere: the one case where a visitor waits.
        await self._compute(key, produce, codec)
        return self._memory[key][0]

    def _refresh_in_background(self, key: str, produce, codec: Codec | None) -> None:
        if key in self._refreshing:
            return
        self._refreshing.add(key)

        async def run() -> None:
            try:
                await self._compute(key, produce, codec)
            except Exception:
                log.exception("heavy refresh failed, keeping the old value", extra={"key": key})
            finally:
                self._refreshing.discard(key)

        task = asyncio.get_running_loop().create_task(run())
        self._tasks.add(task)
        task.add_done_callback(self._tasks.discard)

    async def _compute(self, key: str, produce, codec: Codec | None) -> None:
        lock = self._locks.setdefault(key, asyncio.Lock())
        async with lock:
            # Another caller may have finished while this one waited for the lock.
            age = self._age(key)
            if age is not None and age < self.ttl:
                return
            async with self._slot:
                value = await produce()
            self._memory[key] = (value, 0.0, _now())
            await self._save(key, value, codec)

    async def _load_from_table(self, key: str, codec: Codec | None) -> None:
        pool = self._pool()
        if not self.persist or pool is None:
            return
        try:
            row = await pool.fetchrow(
                "select value, extract(epoch from now() - computed_at)::float8 as age "
                "from api_cache where key = $1",
                key,
            )
            if row is not None:
                raw = json.loads(row["value"])
                value = codec.decode(raw) if codec else raw
                self._memory[key] = (value, float(row["age"]), _now())
        except Exception:
            log.exception("could not read the persisted cache", extra={"key": key})

    async def _save(self, key: str, value: Any, codec: Codec | None) -> None:
        pool = self._pool()
        if not self.persist or pool is None:
            return
        try:
            raw = codec.encode(value) if codec else value
            await pool.execute(
                "insert into api_cache (key, value, computed_at) values ($1, $2::jsonb, now()) "
                "on conflict (key) do update set value = excluded.value, computed_at = now()",
                key,
                json.dumps(raw),
            )
        except Exception:
            log.exception("could not persist the cache", extra={"key": key})

    async def settle(self) -> None:
        """Wait for background refreshes. For tests and shutdown."""
        while self._tasks:
            await asyncio.gather(*list(self._tasks), return_exceptions=True)


def _now() -> float:
    return time.monotonic()
