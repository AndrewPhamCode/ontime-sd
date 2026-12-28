"""Train and score `lgbm_gps`: LightGBM predicting from the newest GPS ping (ADR-0069).

An experiment next to the Phase 5 model, not a replacement. It writes its own
source into `prediction_errors`, so it is scored on exactly the rows MTS and
`lgbm` were scored on, and nothing it does changes what the weekly job trains.

    uv run ontime-model-gps --train-from 2026-11-23 --train-to 2026-11-29 \\
        --test-from 2026-11-30 --test-to 2026-12-06

Shape of a run:
  1. Fit segment means on training days only (the same guard as Phase 5).
  2. For each training day, build each trip's GPS track once, sample origins from
     the track WITHOUT looking at any arrival, and pair each origin with a few
     stops still ahead of it. Label: seconds from the origin's fix to the actual
     arrival.
  3. Choose the round count on a time-ordered validation split, refit, as Phase 5.
  4. For each evaluation row (the MTS rows `lgbm` uses), the origin is the newest
     track point at or before the cutoff. Predict, then apply the same clamp.
"""

from __future__ import annotations

import bisect
import json
import logging
import zlib
from collections import defaultdict
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import date, datetime, timedelta
from pathlib import Path

import asyncpg
import numpy as np

from ontime_sd.arrivals import Ping, ShapePoint, TrackPoint, build_track
from ontime_sd.features import (
    HASH_SCALE,
    Context,
    keep_thresholds,
    load_evaluation_contexts,
)
from ontime_sd.gps_features import (
    GPS_CATEGORICAL_FEATURES,
    GPS_FEATURE_NAMES,
    Origin,
    StopOnRoute,
    gps_features,
    latest_index_at,
    origin_from_track,
)
from ontime_sd.headline_summary import days_in, refresh_headline_summary
from ontime_sd.model import (
    CLAMP_TO_CUTOFF,
    LGBM_EARLY_STOPPING,
    LGBM_MAX_ROUNDS,
    LGBM_PARAMS,
    LGBM_ROUNDS,
    Prediction,
    store_predictions,
)
from ontime_sd.model_artifact import MODEL_FILE, save_artifact
from ontime_sd.segments import (
    SegmentMeans,
    fit_segment_stats,
    load_segment_means,
    load_segment_rows,
)

log = logging.getLogger(__name__)

SOURCE_GPS = "lgbm_gps"

# Training sample. Every track point is a possible origin, which is far more rows
# than are useful, so a deterministic hash keeps about one in ORIGIN_STRIDE (one
# every two minutes at a 15 s poll) and pairs each with up to TARGETS_PER_ORIGIN of
# the stops ahead. The hash sees only the trip and the point's position in the
# track, never an arrival, so the sample cannot lean toward easy labels.
ORIGIN_STRIDE = 8
TARGETS_PER_ORIGIN = 5
MAX_STOPS_AHEAD = 30
MAX_LABEL_SECONDS = 7200
# The label filter, the same one the scoring uses.
MAX_LABEL_PING_GAP_SECONDS = 180


@dataclass(slots=True)
class TripData:
    start_date: date
    trip_id: str
    route_id: str | None
    stops: tuple[StopOnRoute, ...]
    track: list[TrackPoint]
    # stop_sequence -> (arrived_at, ping_gap_seconds)
    arrivals: dict[int, tuple[datetime, int | None]]
    # For each track point, when the collector had it and every point before it:
    # the running max of ingested_at. A ping's ts is the vehicle's clock and reaches
    # us a median 43 s later (Dec 1), so choosing an origin by ts would use pings we
    # did not have yet. None means "use ts" (tests that do not model ingestion).
    available_at: list[datetime] | None = None

    def origin_index(self, cutoff: datetime) -> int | None:
        """The newest track point the collector had received by `cutoff`."""
        if self.available_at is None:
            return latest_index_at(self.track, cutoff)
        index = bisect.bisect_right(self.available_at, cutoff) - 1
        return index if index >= 0 else None

    def stop_index(self, sequence: int) -> int | None:
        sequences = [stop.sequence for stop in self.stops]
        index = bisect.bisect_left(sequences, sequence)
        return index if index < len(sequences) and sequences[index] == sequence else None


_TRIPS_SQL = """
select distinct on (a.trip_id)
       a.trip_id, a.vehicle_id, a.feed_version, t.route_id, t.shape_id
from arrivals a
join trips t on t.feed_version = a.feed_version and t.trip_id = a.trip_id
where a.start_date = $1
order by a.trip_id, a.vehicle_id
"""

_STOPS_SQL = """
select st.trip_id, st.stop_sequence, st.stop_id, st.shape_dist_traveled_m, st.arrival_seconds
from stop_times st
where st.feed_version = $1 and st.trip_id = any($2::text[])
  and st.shape_dist_traveled_m is not null and st.arrival_seconds is not null
order by st.trip_id, st.stop_sequence
"""

_SHAPES_SQL = """
select shape_id, shape_pt_lat, shape_pt_lon, shape_dist_traveled_m
from shapes
where feed_version = $1 and shape_id = any($2::text[]) and shape_dist_traveled_m is not null
order by shape_id, shape_pt_sequence
"""

_PINGS_SQL = """
select trip_id, vehicle_id, ts, lat, lon, ingested_at
from vehicle_positions
where start_date = $1 and trip_id is not null and lat is not null and lon is not null
order by trip_id, vehicle_id, ts
"""

_ARRIVALS_SQL = """
select trip_id, stop_sequence, arrived_at, ping_gap_seconds
from arrivals
where start_date = $1
"""


async def load_day(conn: asyncpg.Connection, day: date) -> dict[str, TripData]:
    """Every trip with inferred arrivals on `day`, with its GPS track built once."""
    trips = await conn.fetch(_TRIPS_SQL, day)
    if not trips:
        return {}
    labels: dict[str, dict[int, tuple[datetime, int | None]]] = defaultdict(dict)
    for r in await conn.fetch(_ARRIVALS_SQL, day):
        labels[r["trip_id"]][r["stop_sequence"]] = (r["arrived_at"], r["ping_gap_seconds"])
    return await assemble_trips(conn, day, trips, await conn.fetch(_PINGS_SQL, day), labels)


async def assemble_trips(
    conn: asyncpg.Connection,
    day: date,
    trips: list[asyncpg.Record],
    ping_rows: list[asyncpg.Record],
    labels: dict[str, dict[int, tuple[datetime, int | None]]],
) -> dict[str, TripData]:
    """TripData for `trips` (trip_id, vehicle_id, feed_version, route_id, shape_id).

    Shared by training (`load_day`, every ping of the day) and the live job
    (ontime_sd/live_gps.py, only the pings received so far), so the stops, the
    shape and the track are built by the same code on both sides.
    """

    by_feed: dict[str, list[asyncpg.Record]] = defaultdict(list)
    for row in trips:
        by_feed[row["feed_version"]].append(row)

    stops: dict[str, list[StopOnRoute]] = defaultdict(list)
    shapes: dict[tuple[str, str], tuple[ShapePoint, ...]] = {}
    for feed_version, rows in by_feed.items():
        for r in await conn.fetch(_STOPS_SQL, feed_version, [row["trip_id"] for row in rows]):
            stops[r["trip_id"]].append(
                StopOnRoute(
                    r["stop_sequence"],
                    r["stop_id"],
                    r["shape_dist_traveled_m"],
                    r["arrival_seconds"],
                )
            )
        points: dict[str, list[ShapePoint]] = defaultdict(list)
        shape_ids = sorted({row["shape_id"] for row in rows if row["shape_id"]})
        for r in await conn.fetch(_SHAPES_SQL, feed_version, shape_ids):
            points[r["shape_id"]].append(
                ShapePoint(r["shape_pt_lat"], r["shape_pt_lon"], r["shape_dist_traveled_m"])
            )
        for shape_id, shape_points in points.items():
            shapes[(feed_version, shape_id)] = tuple(shape_points)

    pings: dict[tuple[str, str], list[Ping]] = defaultdict(list)
    ingested: dict[tuple[str, str], dict[datetime, datetime]] = defaultdict(dict)
    for r in ping_rows:
        key = (r["trip_id"], r["vehicle_id"])
        pings[key].append(Ping(r["ts"], r["lat"], r["lon"]))
        seen = ingested[key].get(r["ts"])
        if seen is None or r["ingested_at"] < seen:
            ingested[key][r["ts"]] = r["ingested_at"]

    out: dict[str, TripData] = {}
    for row in trips:
        trip_id = row["trip_id"]
        shape = shapes.get((row["feed_version"], row["shape_id"]))
        trip_stops = tuple(stops.get(trip_id, ()))
        trip_pings = pings.get((trip_id, row["vehicle_id"]))
        if not shape or len(trip_stops) < 2 or not trip_pings:
            continue
        # The same vehicle and the same geometry arrival inference used, so the
        # origin is placed on the route exactly as the labels were.
        track, _, _ = build_track(tuple(trip_pings), shape)
        if not track:
            continue
        out[trip_id] = TripData(
            start_date=day,
            trip_id=trip_id,
            route_id=row["route_id"],
            stops=trip_stops,
            track=track,
            arrivals=labels.get(trip_id, {}),
            available_at=available_times(track, ingested[(trip_id, row["vehicle_id"])]),
        )
    return out


def available_times(track: list[TrackPoint], ingested: dict[datetime, datetime]) -> list[datetime]:
    """When each track point, and every point before it, had been received.

    A running max, so it never decreases and the origin's whole history is known
    by the time the origin is: the dwell and speed look back over earlier points.

    A point counts as received no earlier than its own ts: a position cannot be
    known before the moment it describes. Some pings carry a ts minutes after the
    collector received them (12,840 of 729,012 on Dec 2, a clock fault in the
    feed); without this the live job, which has no later pings to hold such a
    point back, would start a prediction from a position in the future. It can
    only make an origin later, never earlier.
    """
    out: list[datetime] = []
    latest: datetime | None = None
    for point in track:
        at = max(ingested.get(point.ts, point.ts), point.ts)
        latest = at if latest is None or at > latest else latest
        out.append(latest)
    return out


def _hash(*parts: object) -> int:
    return zlib.crc32(":".join(str(p) for p in parts).encode())


def training_candidates(trip: TripData) -> Iterator[tuple[int, int, float]]:
    """(track index, target stop index, label seconds) for the sampled pairs on one trip.

    The selection alone, without features, so the expanding window can count a day's
    rows before deciding how many of them to keep.
    """
    offsets = [stop.offset_m for stop in trip.stops]
    for index, point in enumerate(trip.track):
        if _hash(trip.start_date, trip.trip_id, index) % ORIGIN_STRIDE:
            continue
        first_ahead = bisect.bisect_right(offsets, point.offset_m)
        ahead = list(range(first_ahead, min(first_ahead + MAX_STOPS_AHEAD, len(trip.stops))))
        # Which targets to pair is also chosen by hash, before looking at labels.
        ahead.sort(key=lambda t: _hash("target", trip.trip_id, index, t))
        taken = 0
        for target in ahead:
            if taken >= TARGETS_PER_ORIGIN:
                break
            label = trip.arrivals.get(trip.stops[target].sequence)
            if label is None:
                continue
            arrived_at, gap = label
            seconds = (arrived_at - point.ts).total_seconds()
            if gap is None or gap > MAX_LABEL_PING_GAP_SECONDS:
                continue
            if not 0 < seconds <= MAX_LABEL_SECONDS:
                continue
            taken += 1
            yield index, target, seconds


def training_rows(
    trip: TripData,
    means: SegmentMeans,
    route_index: dict[str, int],
    *,
    keep_threshold: int | None = None,
) -> Iterator[tuple[datetime, np.ndarray, float]]:
    """(origin time, features, label) for the sampled origins on one trip.

    `keep_threshold` (out of HASH_SCALE) thins the day for the expanding window,
    by a hash of the pair and never of its label, as ADR-0061 does for Phase 5.
    """
    route_code = float(route_index.get(trip.route_id or "", -1))
    origins: dict[int, Origin] = {}
    for index, target, seconds in training_candidates(trip):
        if (
            keep_threshold is not None
            and _hash("age", trip.trip_id, index, target) % HASH_SCALE >= keep_threshold
        ):
            continue
        origin = origins.get(index)
        if origin is None:
            origin = origins[index] = origin_from_track(trip.track, index, trip.stops)
        features = gps_features(
            origin,
            trip.stops,
            target,
            start_date=trip.start_date,
            means=means,
            route_code=route_code,
        )
        yield trip.track[index].ts, features, seconds


def predict_context(
    context: Context,
    trip: TripData | None,
    means: SegmentMeans,
    route_index: dict[str, int],
) -> tuple[datetime, np.ndarray] | None:
    """(origin time, features) for one evaluation row, or None if there is no origin.

    The origin is the newest track point the collector had RECEIVED by the row's
    cutoff (ingested_at, not the vehicle's ts). Nothing after the cutoff is read:
    the track is causal, and the cutoff only selects which point to start from.
    """
    if trip is None:
        return None
    target = trip.stop_index(context.target_sequence)
    if target is None:
        return None
    index = trip.origin_index(context.prediction_instant)
    if index is None:
        return None
    origin = origin_from_track(trip.track, index, trip.stops)
    features = gps_features(
        origin,
        trip.stops,
        target,
        start_date=trip.start_date,
        means=means,
        route_code=float(route_index.get(trip.route_id or "", -1)),
    )
    return origin.ts, features


def clamp(origin_ts: datetime, remaining: float, cutoff: datetime) -> datetime:
    """Origin plus predicted travel, never before the cutoff (ADR-0044, as Phase 5)."""
    arrival = origin_ts + timedelta(seconds=max(remaining, 0.0))
    return max(arrival, cutoff) if CLAMP_TO_CUTOFF else arrival


async def run_gps_model(
    pool: asyncpg.Pool,
    train_from: date,
    train_to: date,
    test_from: date,
    test_to: date,
    *,
    source: str = SOURCE_GPS,
    half_life_days: float | None = None,
    budget_rows: int | None = None,
    save_model_dir: Path | None = None,
) -> dict[str, int]:
    """Train on train_from..train_to and score test_from..test_to.

    `save_model_dir` keeps the trained model in ADR-0067's layout, with the
    GPS feature list in its manifest, so the live job can load it (ADR-0069).

    With `half_life_days` and `budget_rows`, training is the expanding window of
    ADR-0061 with the identical keep rule (`keep_thresholds`): each day's rows are
    kept with a probability that halves every half life, scaled to the budget.
    """
    import lightgbm as lgb

    if train_to >= test_from:
        raise ValueError(f"training must end before the test window: {train_to} >= {test_from}")

    async with pool.acquire() as conn:
        feed_version = await conn.fetchval(
            "select feed_version from feed_versions where loaded_at is not null "
            "order by loaded_at desc limit 1"
        )
        if feed_version is None:
            raise RuntimeError("no loaded GTFS schedule")
        await fit_segment_stats(conn, feed_version, train_to)
        means = await load_segment_means(conn, feed_version, train_to)
        if means.fit_through >= test_from:
            raise ValueError(
                f"segment stats fit through {means.fit_through}, not before {test_from}"
            )

        # Route codes from the training days only, as Phase 5.
        route_ids = await conn.fetch(
            "select distinct t.route_id from arrivals a join trips t "
            "on t.feed_version = a.feed_version and t.trip_id = a.trip_id "
            "where a.start_date between $1 and $2 and t.route_id is not null",
            train_from,
            train_to,
        )
        route_index = {r: i for i, r in enumerate(sorted(row["route_id"] for row in route_ids))}

        thresholds: dict[date, int] | None = None
        if budget_rows is not None:
            if half_life_days is None:
                raise ValueError("budget_rows needs half_life_days")
            # First pass: how many candidate rows each day has, labels unread.
            counts: dict[date, int] = {}
            for day in days_in(train_from, train_to):
                trips = await load_day(conn, day)
                counts[day] = sum(
                    sum(1 for _ in training_candidates(trip)) for trip in trips.values()
                )
                log.info("counted day", extra={"day": day.isoformat(), "rows": counts[day]})
            thresholds = keep_thresholds(
                counts, train_to, half_life_days=half_life_days, budget_rows=budget_rows
            )

        # Per day arrays, so the Python overhead of one row lives only for one day.
        day_times: list[np.ndarray] = []
        day_x: list[np.ndarray] = []
        day_y: list[np.ndarray] = []
        for day in days_in(train_from, train_to):
            keep = None if thresholds is None else thresholds.get(day, 0)
            if keep == 0:
                continue
            trips = await load_day(conn, day)
            times: list[float] = []
            rows: list[np.ndarray] = []
            labels: list[float] = []
            for trip in trips.values():
                for ts, features, label in training_rows(
                    trip, means, route_index, keep_threshold=keep
                ):
                    times.append(ts.timestamp())
                    rows.append(features)
                    labels.append(label)
            if rows:
                day_times.append(np.array(times))
                day_x.append(np.vstack(rows).astype(np.float32))
                day_y.append(np.array(labels, dtype=np.float32))
            log.info(
                "training day",
                extra={"day": day.isoformat(), "trips": len(trips), "rows": len(rows)},
            )

    if not day_x:
        raise RuntimeError("no training rows")

    order = np.argsort(np.concatenate(day_times), kind="stable")
    x_all = np.concatenate(day_x)[order]
    y_all = np.concatenate(day_y)[order]
    boundary = int(len(y_all) * 0.8)

    categorical = [GPS_FEATURE_NAMES.index(name) for name in GPS_CATEGORICAL_FEATURES]
    dataset_args = {"feature_name": list(GPS_FEATURE_NAMES), "categorical_feature": categorical}
    probe = lgb.train(
        LGBM_PARAMS,
        lgb.Dataset(x_all[:boundary], label=y_all[:boundary], **dataset_args),
        num_boost_round=LGBM_MAX_ROUNDS,
        valid_sets=[lgb.Dataset(x_all[boundary:], label=y_all[boundary:], **dataset_args)],
        callbacks=[lgb.early_stopping(LGBM_EARLY_STOPPING, verbose=False)],
    )
    best_rounds = probe.best_iteration or LGBM_ROUNDS
    booster = lgb.train(
        LGBM_PARAMS, lgb.Dataset(x_all, label=y_all, **dataset_args), num_boost_round=best_rounds
    )
    importance = {
        name: round(float(value), 1)
        for name, value in sorted(
            zip(GPS_FEATURE_NAMES, booster.feature_importance("gain"), strict=True),
            key=lambda pair: -pair[1],
        )
    }
    log.info(
        "trained", extra={"rows": len(y_all), "best_rounds": best_rounds, "importance": importance}
    )

    written = 0
    no_origin = 0
    async with pool.acquire() as conn:
        for day in days_in(test_from, test_to):
            trips = await load_day(conn, day)
            contexts = await load_evaluation_contexts(conn, day, day)
            ready: list[tuple[Context, datetime, np.ndarray]] = []
            for context in contexts:
                made = predict_context(context, trips.get(context.trip_id), means, route_index)
                if made is None:
                    no_origin += 1
                    continue
                ready.append((context, made[0], made[1]))
            if not ready:
                continue
            remaining = booster.predict(np.vstack([r[2] for r in ready]))
            predictions = [
                Prediction(context, clamp(origin_ts, float(seconds), context.prediction_instant))
                for (context, origin_ts, _), seconds in zip(ready, remaining, strict=True)
            ]
            written += await store_predictions(conn, source, predictions)
            log.info("scored day", extra={"day": day.isoformat(), "rows": len(predictions)})

        mae = await conn.fetch(
            """
            select horizon_minutes, round(avg(abs_error_seconds))::int as mae_seconds
            from prediction_errors
            where source = $1 and start_date between $2 and $3
              and has_all_horizons and ping_gap_seconds <= 180
            group by 1 order by 1
            """,
            source,
            test_from,
            test_to,
        )
        params: dict[str, object] = {
            **LGBM_PARAMS,
            "num_boost_round": best_rounds,
            "origin_stride": ORIGIN_STRIDE,
            "targets_per_origin": TARGETS_PER_ORIGIN,
            "half_life_days": half_life_days,
            "budget_rows": budget_rows,
            "importance": importance,
        }
        mae_by_horizon = {str(r["horizon_minutes"]): r["mae_seconds"] for r in mae}
        if save_model_dir is not None:
            # Saved before model_runs is written, so the row names the exact file.
            manifest = save_artifact(
                save_model_dir,
                booster=booster,
                segment_rows=await load_segment_rows(conn, feed_version, train_to),
                fit_through=means.fit_through,
                route_index=route_index,
                details={
                    "source": source,
                    "train_from": train_from.isoformat(),
                    "train_to": train_to.isoformat(),
                    "test_from": test_from.isoformat(),
                    "test_to": test_to.isoformat(),
                    "feed_version": feed_version,
                    "best_rounds": best_rounds,
                    "params": params,
                    "train_rows": len(y_all),
                    "test_rows": written,
                    "mae_by_horizon": mae_by_horizon,
                },
                feature_names=GPS_FEATURE_NAMES,
                categorical_features=GPS_CATEGORICAL_FEATURES,
            )
            params["model_sha256"] = manifest["files"][MODEL_FILE]
            log.info(
                "saved model",
                extra={"directory": str(save_model_dir), "sha256": params["model_sha256"]},
            )

        await conn.execute(
            """
            insert into model_runs (source, train_from, train_to, test_from, test_to,
                                    train_rows, test_rows, features, params,
                                    mae_by_horizon, notes)
            values ($1,$2,$3,$4,$5,$6,$7,$8::jsonb,$9::jsonb,$10::jsonb,$11)
            """,
            source,
            train_from,
            train_to,
            test_from,
            test_to,
            len(y_all),
            written,
            json.dumps(list(GPS_FEATURE_NAMES)),
            json.dumps(params),
            json.dumps({source: mae_by_horizon}),
            f"ADR-0069 experiment; segment stats fit through {means.fit_through}",
        )

    await refresh_headline_summary(pool, days_in(test_from, test_to))
    return {"train_rows": len(y_all), "scored": written, "no_origin": no_origin}


def main() -> None:
    """Entry point for `ontime-model-gps`."""
    import argparse
    import asyncio

    from ontime_sd.config import Settings
    from ontime_sd.db import BATCH_COMMAND_TIMEOUT, create_pool
    from ontime_sd.logging_setup import configure_logging

    parser = argparse.ArgumentParser(description="Train and score the GPS-origin model (ADR-0069)")
    for name in ("--train-from", "--train-to", "--test-from", "--test-to"):
        parser.add_argument(name, required=True, type=date.fromisoformat)
    parser.add_argument("--source", default=SOURCE_GPS)
    parser.add_argument("--half-life-days", type=float, default=None)
    parser.add_argument("--budget-rows", type=int, default=None)
    parser.add_argument("--save-model", type=Path, default=None, metavar="DIR")
    args = parser.parse_args()

    settings = Settings.from_env()
    configure_logging(settings.log_level)

    async def run() -> dict[str, int]:
        pool = await create_pool(settings, command_timeout=BATCH_COMMAND_TIMEOUT)
        try:
            return await run_gps_model(
                pool,
                args.train_from,
                args.train_to,
                args.test_from,
                args.test_to,
                source=args.source,
                half_life_days=args.half_life_days,
                budget_rows=args.budget_rows,
                save_model_dir=args.save_model,
            )
        finally:
            await pool.close()

    for key, value in asyncio.run(run()).items():
        print(f"  {key:<12} {value:>12,}")
