"""The GPS model, served live (ADR-0069, ADR-0079).

A long running job on the collector host. Every pass (30 s):

1. find the trips with a ping received in the last few minutes,
2. read each one's pings received so far today, and build its track with the
   same code training used (`assemble_trips`),
3. start from the newest received ping and predict every stop ahead, with the
   same feature code (`gps_features`) and the same clamp,
4. replace those trips' rows in `live_predictions`, in one transaction.

The API only reads `live_predictions`, so model work never runs in a request
(the ADR-0065 lesson). If this job stops, its rows go stale, the API ignores
rows over 90 s old, and the site shows MTS plus bias as it does today.

Why a loop and not a timer: a pass is under a second of compute, but loading
the model is about 150 MB and a few seconds. Starting a process every 30 s
would pay that every time.

The model comes from S3, `models/gps/latest.json` and the files it names, read
with the AWS CLI (already on the host) so this process does not carry boto3.
The model is checked hourly. A new model that fails to load or verify is
refused and the old one keeps serving. With no model at all the job writes
nothing.
"""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
import subprocess
import tempfile
import time
from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import asyncpg
import numpy as np

from ontime_sd.gps_features import GPS_FEATURE_NAMES, gps_features, origin_from_track
from ontime_sd.model_artifact import MODEL_FILE, ArtifactError, ModelArtifact, load_artifact
from ontime_sd.model_gps import MAX_LABEL_SECONDS, MAX_STOPS_AHEAD, TripData, assemble_trips

log = logging.getLogger(__name__)

PASS_SECONDS = 30
# A trip is live if the collector received a ping for it this recently. Longer
# than any normal ping gap, short enough that a trip that ended drops out soon.
ACTIVE_SECONDS = 300
# A bus whose newest ping is older than this is not predicted: the position is
# too old to say where it is now, and MTS plus bias is the better answer.
MAX_ORIGIN_AGE_SECONDS = 300
# Rows of trips that stopped being refreshed are deleted after this.
KEEP_STALE_SECONDS = 900
MODEL_CHECK_SECONDS = 3600
# A model older than this is not served (the weekly run has stopped). The weekly
# run trains through the Sunday before the week it scores, and lands the Tuesday
# after that week: 9 days old on arrival, 16 when the next one replaces it. 21
# leaves one missed week of slack before the job goes quiet.
MAX_MODEL_AGE_DAYS = 21
LATEST_KEY = "models/gps/latest.json"

_ACTIVE_SQL = """
with recent as (
    select distinct on (start_date, trip_id) start_date, trip_id, vehicle_id
    from vehicle_positions
    where ts > $1::timestamptz - interval '3 hours'
      and ingested_at <= $1 and ingested_at > $1::timestamptz - $2 * interval '1 second'
      and trip_id is not null and start_date is not null
      and lat is not null and lon is not null
    order by start_date, trip_id, ingested_at desc
)
select r.start_date, r.trip_id, r.vehicle_id, t.feed_version, t.route_id, t.shape_id
from recent r
join lateral (
    select t.feed_version, t.route_id, t.shape_id
    from trips t join feed_versions f on f.feed_version = t.feed_version
    where t.trip_id = r.trip_id and f.loaded_at is not null
    order by f.loaded_at desc
    limit 1
) t on true
"""

_LIVE_PINGS_SQL = """
select trip_id, vehicle_id, ts, lat, lon, ingested_at
from vehicle_positions
where start_date = $1 and trip_id = any($2::text[]) and ingested_at <= $3
  and lat is not null and lon is not null
order by trip_id, vehicle_id, ts
"""


@dataclass(frozen=True, slots=True)
class LivePrediction:
    start_date: date
    trip_id: str
    stop_sequence: int
    stop_id: str
    route_id: str | None
    predicted_arrival: datetime
    origin_ts: datetime
    origin_received_at: datetime


async def load_live_trips(
    conn: asyncpg.Connection, now: datetime
) -> dict[tuple[date, str], TripData]:
    """Every trip under way at `now`, built only from pings received by `now`."""
    active = await conn.fetch(_ACTIVE_SQL, now, ACTIVE_SECONDS)
    by_day: dict[date, list[asyncpg.Record]] = defaultdict(list)
    for row in active:
        by_day[row["start_date"]].append(row)
    out: dict[tuple[date, str], TripData] = {}
    for day, rows in by_day.items():
        pings = await conn.fetch(_LIVE_PINGS_SQL, day, [r["trip_id"] for r in rows], now)
        for trip_id, trip in (await assemble_trips(conn, day, rows, pings, {})).items():
            out[(day, trip_id)] = trip
    return out


def stops_to_predict(trip: TripData, origin_offset_m: float) -> range:
    """Stop indexes ahead of the origin, as far ahead as training paired targets."""
    offsets = [stop.offset_m for stop in trip.stops]
    first = next((i for i, o in enumerate(offsets) if o > origin_offset_m), len(offsets))
    return range(first, min(first + MAX_STOPS_AHEAD, len(offsets)))


def predict_trips(
    trips: dict[tuple[date, str], TripData], artifact: ModelArtifact, now: datetime
) -> list[LivePrediction]:
    """The model's prediction for every stop ahead of every live trip at `now`."""
    rows: list[np.ndarray] = []
    meta: list[tuple[TripData, int, datetime, datetime]] = []
    for trip in trips.values():
        index = trip.origin_index(now)
        if index is None:
            continue
        point = trip.track[index]
        if (now - point.ts).total_seconds() > MAX_ORIGIN_AGE_SECONDS:
            continue
        origin = origin_from_track(trip.track, index, trip.stops)
        received = trip.available_at[index] if trip.available_at else point.ts
        route_code = float(artifact.route_index.get(trip.route_id or "", -1))
        for target in stops_to_predict(trip, origin.offset_m):
            rows.append(
                gps_features(
                    origin,
                    trip.stops,
                    target,
                    start_date=trip.start_date,
                    means=artifact.means,
                    route_code=route_code,
                )
            )
            meta.append((trip, target, origin.ts, received))
    if not rows:
        return []
    seconds = artifact.booster.predict(np.vstack(rows), num_threads=1)
    out: list[LivePrediction] = []
    for (trip, target, origin_ts, received), remaining in zip(meta, seconds, strict=True):
        remaining = max(float(remaining), 0.0)
        # Training never saw a label past two hours, so nothing past it is served.
        if remaining > MAX_LABEL_SECONDS:
            continue
        # The same clamp as offline scoring: never before the moment of predicting.
        arrival = max(origin_ts + timedelta(seconds=remaining), now)
        stop = trip.stops[target]
        out.append(
            LivePrediction(
                trip.start_date,
                trip.trip_id,
                stop.sequence,
                stop.stop_id,
                trip.route_id,
                arrival,
                origin_ts,
                received,
            )
        )
    return out


async def write_pass(
    conn: asyncpg.Connection,
    trips: dict[tuple[date, str], TripData],
    predictions: list[LivePrediction],
    now: datetime,
    model_sha256: str,
) -> None:
    """Replace the rows of every trip seen this pass, and drop long stale rows.

    One transaction, so a reader sees the whole previous pass or the whole new one.
    A trip seen with nothing to predict (its last stop passed) loses its rows.
    """
    days = [d for d, _ in trips]
    trip_ids = [t for _, t in trips]
    async with conn.transaction():
        await conn.execute(
            """
            delete from live_predictions l
            using unnest($1::date[], $2::text[]) as seen(start_date, trip_id)
            where l.start_date = seen.start_date and l.trip_id = seen.trip_id
            """,
            days,
            trip_ids,
        )
        await conn.execute(
            "delete from live_predictions where predicted_at < $1",
            now - timedelta(seconds=KEEP_STALE_SECONDS),
        )
        if predictions:
            await conn.copy_records_to_table(
                "live_predictions",
                records=[
                    (
                        p.start_date,
                        p.trip_id,
                        p.stop_sequence,
                        p.stop_id,
                        p.route_id,
                        p.predicted_arrival,
                        p.origin_ts,
                        p.origin_received_at,
                        now,
                        model_sha256,
                    )
                    for p in predictions
                ],
                columns=[
                    "start_date",
                    "trip_id",
                    "stop_sequence",
                    "stop_id",
                    "route_id",
                    "predicted_arrival",
                    "origin_ts",
                    "origin_received_at",
                    "predicted_at",
                    "model_sha256",
                ],
            )


async def run_pass(
    conn: asyncpg.Connection, artifact: ModelArtifact, now: datetime
) -> dict[str, float]:
    started = time.perf_counter()
    trips = await load_live_trips(conn, now)
    loaded = time.perf_counter()
    predictions = predict_trips(trips, artifact, now)
    predicted = time.perf_counter()
    await write_pass(conn, trips, predictions, now, artifact.manifest["files"][MODEL_FILE])
    return {
        "trips": len(trips),
        "predictions": len(predictions),
        "load_s": round(loaded - started, 3),
        "predict_s": round(predicted - loaded, 3),
        "write_s": round(time.perf_counter() - predicted, 3),
    }


# --- the model -----------------------------------------------------------------

Fetch = Callable[[str, Path], None]


def aws_cli_fetch(bucket: str) -> Fetch:
    """Copy s3://bucket/key to a local path with the AWS CLI."""

    def fetch(key: str, dest: Path) -> None:
        subprocess.run(
            ["aws", "s3", "cp", f"s3://{bucket}/{key}", str(dest), "--only-show-errors"],
            check=True,
            capture_output=True,
            timeout=300,
        )

    return fetch


class ModelHolder:
    """The model being served, swapped only for a newer one that loads cleanly."""

    def __init__(self, fetch: Fetch, cache_dir: Path) -> None:
        self._fetch = fetch
        self._cache = cache_dir
        self.artifact: ModelArtifact | None = None
        self.prefix: str | None = None

    def refresh(self) -> bool:
        """Look for a newer model. True if the served model changed."""
        with tempfile.TemporaryDirectory(dir=self._cache) as tmp:
            pointer = Path(tmp) / "latest.json"
            try:
                self._fetch(LATEST_KEY, pointer)
                latest = json.loads(pointer.read_text())
                prefix = str(latest["prefix"]).rstrip("/")
            except (subprocess.SubprocessError, OSError, ValueError, KeyError) as exc:
                log.warning("no model pointer", extra={"key": LATEST_KEY, "error": str(exc)})
                return False
        if prefix == self.prefix:
            return False
        directory = self._cache / prefix.replace("/", "_")
        try:
            if not (directory / "manifest.json").exists():
                staging = Path(tempfile.mkdtemp(dir=self._cache))
                for name in (
                    "manifest.json",
                    MODEL_FILE,
                    "segment_stats.csv.gz",
                    "route_index.json",
                ):
                    self._fetch(f"{prefix}/{name}", staging / name)
                os.replace(staging, directory)
            artifact = load_artifact(directory, feature_names=GPS_FEATURE_NAMES)
            if artifact.manifest["files"][MODEL_FILE] != latest.get("model_sha256"):
                raise ArtifactError("the model does not match the pointer's sha256")
        except (subprocess.SubprocessError, OSError, ArtifactError, KeyError) as exc:
            shutil.rmtree(directory, ignore_errors=True)
            log.error("refused new model", extra={"prefix": prefix, "error": str(exc)})
            return False
        self.artifact, self.prefix = artifact, prefix
        log.info(
            "serving model",
            extra={"prefix": prefix, "fit_through": artifact.manifest.get("fit_through")},
        )
        return True

    def servable(self, today: date) -> ModelArtifact | None:
        """The model, unless it is missing or too old to trust."""
        if self.artifact is None:
            return None
        fit_through = date.fromisoformat(self.artifact.manifest["fit_through"])
        if (today - fit_through).days > MAX_MODEL_AGE_DAYS:
            return None
        return self.artifact


async def serve(pool: asyncpg.Pool, holder: ModelHolder) -> None:
    """Pass every PASS_SECONDS forever. A failed pass is logged and the next one runs."""
    checked = 0.0
    warned = False
    while True:
        started = time.monotonic()
        if started - checked > MODEL_CHECK_SECONDS:
            await asyncio.to_thread(holder.refresh)
            checked = started
        now = datetime.now(UTC)
        artifact = holder.servable(now.date())
        if artifact is None:
            # Once per stretch without a model, not every 30 s.
            if not warned:
                log.warning("no servable model, writing nothing")
            warned = True
        else:
            warned = False
            try:
                async with pool.acquire() as conn:
                    stats = await run_pass(conn, artifact, now)
                log.info("pass", extra=stats)
            except (TimeoutError, asyncpg.PostgresError, OSError) as exc:
                log.error("pass failed", extra={"error": str(exc)})
        await asyncio.sleep(max(1.0, PASS_SECONDS - (time.monotonic() - started)))


def main() -> None:
    """Entry point for `ontime-live-gps`."""
    from ontime_sd.config import Settings
    from ontime_sd.db import create_pool
    from ontime_sd.logging_setup import configure_logging

    settings = Settings.from_env()
    configure_logging(settings.log_level)
    bucket = os.environ.get("MODELS_BUCKET", "").strip()
    if not bucket:
        raise SystemExit("MODELS_BUCKET is not set")
    cache = Path(os.environ.get("LIVE_MODEL_CACHE", "/var/lib/ontime-live/models"))
    cache.mkdir(parents=True, exist_ok=True)

    async def run() -> None:
        pool = await create_pool(settings, max_size=2)
        try:
            await serve(pool, ModelHolder(aws_cli_fetch(bucket), cache))
        finally:
            await pool.close()

    asyncio.run(run())
