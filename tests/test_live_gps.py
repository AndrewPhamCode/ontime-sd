"""The live job (ADR-0079): what it predicts, what it writes, which model it serves.

The parity with training is checked on real data by comparing feature rows; these
pin the rules around it: never from a stale or future position, never past what
training covered, a pass replaces its trips whole, and a bad model never
replaces a good one.
"""

from __future__ import annotations

import json
import shutil
from dataclasses import replace
from datetime import UTC, date, datetime, timedelta
from pathlib import Path

import asyncpg
import pytest

from ontime_sd.gps_features import GPS_FEATURE_NAMES
from ontime_sd.live_gps import (
    LATEST_KEY,
    MAX_ORIGIN_AGE_SECONDS,
    LivePrediction,
    ModelHolder,
    predict_trips,
    stops_to_predict,
    write_pass,
)
from ontime_sd.model_artifact import MODEL_FILE, load_artifact
from ontime_sd.model_gps import available_times
from tests.test_model_artifact import _save_gps
from tests.test_model_gps import DAY, _trip


@pytest.fixture(scope="module")
def model_dir(tmp_path_factory: pytest.TempPathFactory) -> Path:
    directory = tmp_path_factory.mktemp("gps-model")
    _save_gps(directory)
    return directory


def _live(trip, lag: float = 40.0):
    trip = replace(trip)
    trip.available_at = available_times(
        trip.track, {p.ts: p.ts + timedelta(seconds=lag) for p in trip.track}
    )
    return {(trip.start_date, trip.trip_id): trip}


def test_predictions_start_from_a_received_ping_and_cover_only_stops_ahead(model_dir: Path):
    artifact = load_artifact(model_dir, feature_names=GPS_FEATURE_NAMES)
    trips = _live(_trip())
    trip = next(iter(trips.values()))
    now = trip.track[10].ts + timedelta(seconds=45)  # point 10 received 40 s after its ts

    made = predict_trips(trips, artifact, now)

    origin = trip.track[10]
    ahead = {trip.stops[i].sequence for i in stops_to_predict(trip, origin.offset_m)}
    assert made and {p.stop_sequence for p in made} == ahead
    assert all(p.origin_ts == origin.ts for p in made)
    assert all(p.origin_received_at <= now for p in made)
    assert all(p.predicted_arrival >= now for p in made)


def test_a_bus_whose_newest_ping_is_too_old_is_not_predicted(model_dir: Path):
    artifact = load_artifact(model_dir, feature_names=GPS_FEATURE_NAMES)
    trips = _live(_trip())
    trip = next(iter(trips.values()))
    now = trip.track[-1].ts + timedelta(seconds=MAX_ORIGIN_AGE_SECONDS + 60)

    assert predict_trips(trips, artifact, now) == []


def test_stops_ahead_stop_where_training_stopped_pairing_targets():
    from ontime_sd.gps_features import StopOnRoute
    from ontime_sd.model_gps import MAX_STOPS_AHEAD

    stops = tuple(StopOnRoute(i, f"s{i}", 100.0 * i, 0) for i in range(MAX_STOPS_AHEAD + 20))
    trip = replace(_trip(), stops=stops)

    ahead = stops_to_predict(trip, 250.0)

    assert ahead.start == 3 and len(ahead) == MAX_STOPS_AHEAD


# --- writing a pass --------------------------------------------------------------

NOW = datetime(2026, 11, 25, 17, 0, tzinfo=UTC)


def _row(trip_id: str, seq: int, at: datetime) -> LivePrediction:
    return LivePrediction(DAY, trip_id, seq, f"s{seq}", "route-1", at, at, at)


async def _rows(conn: asyncpg.Connection) -> set[tuple[str, int]]:
    return {
        (r["trip_id"], r["stop_sequence"])
        for r in await conn.fetch("select * from live_predictions")
    }


async def test_a_pass_replaces_its_trips_whole_and_leaves_other_trips(conn: asyncpg.Connection):
    seen = {(DAY, "a"): None, (DAY, "b"): None}
    await write_pass(
        conn,
        {(DAY, "a"): None, (DAY, "c"): None},
        [_row("a", 1, NOW), _row("a", 2, NOW), _row("c", 5, NOW)],
        NOW,
        "sha",
    )
    later = NOW + timedelta(seconds=30)

    # Trip a moved past stop 1; trip b is new; trip c was not seen this pass.
    await write_pass(conn, seen, [_row("a", 2, later), _row("b", 1, later)], later, "sha")

    assert await _rows(conn) == {("a", 2), ("b", 1), ("c", 5)}


async def test_rows_of_trips_no_longer_seen_are_dropped_once_stale(conn: asyncpg.Connection):
    await write_pass(conn, {(DAY, "c"): None}, [_row("c", 5, NOW)], NOW, "sha")

    await write_pass(conn, {}, [], NOW + timedelta(minutes=16), "sha")

    assert await _rows(conn) == set()


# --- which model is served --------------------------------------------------------


def _bucket(tmp_path: Path, model_dir: Path, prefix: str, sha: str | None = None) -> Path:
    """A fake models bucket on disk holding one model and a pointer to it."""
    root = tmp_path / "bucket"
    shutil.copytree(model_dir, root / prefix, dirs_exist_ok=True)
    manifest = json.loads((model_dir / "manifest.json").read_text())
    pointer = {"prefix": prefix, "model_sha256": sha or manifest["files"][MODEL_FILE]}
    (root / LATEST_KEY).parent.mkdir(parents=True, exist_ok=True)
    (root / LATEST_KEY).write_text(json.dumps(pointer))
    return root


def _fetch_from(root: Path):
    def fetch(key: str, dest: Path) -> None:
        source = root / key
        if not source.exists():
            raise OSError(f"no such key {key}")
        shutil.copyfile(source, dest)

    return fetch


def _holder(tmp_path: Path, root: Path) -> ModelHolder:
    cache = tmp_path / "cache"
    cache.mkdir(exist_ok=True)
    return ModelHolder(_fetch_from(root), cache)


def test_the_model_the_pointer_names_is_served(tmp_path: Path, model_dir: Path):
    holder = _holder(tmp_path, _bucket(tmp_path, model_dir, "models/gps/2026-11-23/run1"))

    assert holder.refresh() is True
    assert holder.prefix == "models/gps/2026-11-23/run1"
    assert holder.refresh() is False  # unchanged pointer, nothing reloaded


def test_no_pointer_means_no_model(tmp_path: Path):
    (tmp_path / "empty").mkdir()
    holder = _holder(tmp_path, tmp_path / "empty")

    assert holder.refresh() is False
    assert holder.servable(DAY) is None


def test_a_model_that_does_not_match_its_pointer_is_refused_and_the_old_one_kept(
    tmp_path: Path, model_dir: Path
):
    root = _bucket(tmp_path, model_dir, "models/gps/a/run1")
    holder = _holder(tmp_path, root)
    holder.refresh()

    _bucket(tmp_path, model_dir, "models/gps/b/run2", sha="0" * 64)

    assert holder.refresh() is False
    assert holder.prefix == "models/gps/a/run1"
    assert holder.artifact is not None


def test_an_anchor_model_is_never_served_as_the_gps_model(tmp_path: Path):
    from tests.test_model_artifact import _save

    anchor = tmp_path / "anchor"
    _save(anchor)
    holder = _holder(tmp_path, _bucket(tmp_path, anchor, "models/gps/x/run1"))

    assert holder.refresh() is False
    assert holder.artifact is None


def test_a_model_past_its_age_limit_is_not_served(tmp_path: Path, model_dir: Path):
    from ontime_sd.live_gps import MAX_MODEL_AGE_DAYS

    holder = _holder(tmp_path, _bucket(tmp_path, model_dir, "models/gps/a/run1"))
    holder.refresh()
    fit_through = date.fromisoformat(holder.artifact.manifest["fit_through"])

    assert holder.servable(fit_through + timedelta(days=MAX_MODEL_AGE_DAYS)) is not None
    assert holder.servable(fit_through + timedelta(days=MAX_MODEL_AGE_DAYS + 1)) is None
