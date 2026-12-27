"""A trained model, saved so it can be used again after the run that made it.

Until ADR-0067 every model was trained, used once on its test week, and thrown
away. To predict live, the API needs the model back, and the LightGBM file alone
is not enough: its features are built from the segment means fitted for that run
and from the route codes assigned at training time. A booster loaded with the
wrong means or the wrong route codes still returns numbers, just wrong ones, and
nothing would say so. So a saved model is a directory that holds all of it:

    model.txt               the booster, in LightGBM's own text format
    segment_stats.csv.gz    the segment_stats rows the means were built from
    route_index.json        route_id -> the integer code the model was trained on
    manifest.json           what trained it, on which days, how it scored, and
                            the sha256 of each file above

`load_artifact` refuses a directory whose files do not match the manifest, whose
feature list is not this code's FEATURE_NAMES, or whose format version it does
not know. Refusing is the point: a model that loads with the wrong inputs fails
silently, and a model that does not load fails loudly.

The same layout holds the GPS model of ADR-0069. Which model a directory holds is
told by its feature list: the caller says which list it builds, and a directory
trained on the other list is refused, so a GPS model cannot be loaded as the
anchor model or the reverse.

Route conditions (`route_recent_delay_seconds`) are not saved: they are a reading
of the fleet at prediction time, not something fitted (ontime_sd/network_state.py).
"""

from __future__ import annotations

import csv
import gzip
import hashlib
import json
import subprocess
from dataclasses import dataclass
from datetime import UTC, date, datetime
from pathlib import Path
from typing import TYPE_CHECKING, Any

from ontime_sd.features import CATEGORICAL_FEATURES, FEATURE_NAMES
from ontime_sd.segments import SegmentMeans, SegmentRow, means_from_rows

if TYPE_CHECKING:
    import lightgbm as lgb

# Bumped when the layout or the meaning of a file changes, so an old reader
# refuses a new artifact instead of misreading it.
ARTIFACT_VERSION = 1

MODEL_FILE = "model.txt"
SEGMENTS_FILE = "segment_stats.csv.gz"
ROUTES_FILE = "route_index.json"
MANIFEST_FILE = "manifest.json"

SEGMENT_COLUMNS = ("from_stop_id", "to_stop_id", "hour_bin", "is_weekend", "n", "mean_seconds")


class ArtifactError(ValueError):
    """A saved model that cannot be trusted to predict correctly."""


@dataclass(frozen=True, slots=True)
class ModelArtifact:
    booster: lgb.Booster
    means: SegmentMeans
    route_index: dict[str, int]
    manifest: dict[str, Any]


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for block in iter(lambda: handle.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def git_commit() -> str | None:
    """The commit this code is running from, if it can be found."""
    try:
        out = subprocess.run(
            ["git", "rev-parse", "HEAD"],
            capture_output=True,
            text=True,
            check=True,
            cwd=Path(__file__).resolve().parent,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    return out.stdout.strip() or None


def save_artifact(
    directory: Path,
    *,
    booster: lgb.Booster,
    segment_rows: list[SegmentRow],
    fit_through: date,
    route_index: dict[str, int],
    details: dict[str, Any],
    feature_names: tuple[str, ...] = FEATURE_NAMES,
    categorical_features: tuple[str, ...] = CATEGORICAL_FEATURES,
) -> dict[str, Any]:
    """Write one model to `directory` and return its manifest.

    `details` is what the caller knows about the run (source, windows, params,
    row counts, MAE). The directory must not already hold a model: a saved model
    is never overwritten in place, so a manifest always describes its own files.
    """
    import lightgbm

    directory.mkdir(parents=True, exist_ok=True)
    if (directory / MANIFEST_FILE).exists():
        raise ArtifactError(f"{directory} already holds a saved model")

    booster.save_model(str(directory / MODEL_FILE))

    # mtime=0 so the same rows always produce the same bytes and the same hash.
    with (
        (directory / SEGMENTS_FILE).open("wb") as raw,
        gzip.GzipFile(fileobj=raw, mode="wb", mtime=0) as packed,
    ):
        text = _TextSink(packed)
        writer = csv.writer(text, lineterminator="\n")
        writer.writerow(SEGMENT_COLUMNS)
        for from_stop, to_stop, hour_bin, is_weekend, n, mean_seconds in segment_rows:
            writer.writerow(
                [from_stop, to_stop, hour_bin, int(is_weekend), n, repr(float(mean_seconds))]
            )

    (directory / ROUTES_FILE).write_text(json.dumps(route_index, sort_keys=True, indent=0) + "\n")

    manifest = {
        **details,
        "artifact_version": ARTIFACT_VERSION,
        "feature_names": list(feature_names),
        "categorical_features": list(categorical_features),
        "fit_through": fit_through.isoformat(),
        "segment_rows": len(segment_rows),
        "routes": len(route_index),
        "lightgbm_version": lightgbm.__version__,
        "git_commit": git_commit(),
        "saved_at": datetime.now(UTC).isoformat(timespec="seconds"),
        "files": {
            name: _sha256(directory / name) for name in (MODEL_FILE, SEGMENTS_FILE, ROUTES_FILE)
        },
    }
    (directory / MANIFEST_FILE).write_text(json.dumps(manifest, indent=2, sort_keys=True) + "\n")
    return manifest


class _TextSink:
    """Lets csv.writer write text into a binary gzip stream."""

    def __init__(self, binary: Any) -> None:
        self._binary = binary

    def write(self, text: str) -> int:
        self._binary.write(text.encode("utf-8"))
        return len(text)


def load_artifact(directory: Path, feature_names: tuple[str, ...] = FEATURE_NAMES) -> ModelArtifact:
    """Load a saved model, or refuse with the reason it cannot be trusted.

    `feature_names` is the list the caller will build rows with: FEATURE_NAMES for
    the anchor model, GPS_FEATURE_NAMES for the GPS model.
    """
    import lightgbm as lgb

    manifest_path = directory / MANIFEST_FILE
    if not manifest_path.exists():
        raise ArtifactError(f"{directory} has no {MANIFEST_FILE}")
    manifest = json.loads(manifest_path.read_text())

    version = manifest.get("artifact_version")
    if version != ARTIFACT_VERSION:
        raise ArtifactError(
            f"artifact version {version!r}, this code reads version {ARTIFACT_VERSION}"
        )

    # The column order of the feature matrix is the model's whole interface. A
    # model trained on a different list would read every column as the wrong one.
    if manifest.get("feature_names") != list(feature_names):
        raise ArtifactError(
            "the model was trained on a different feature list than this code builds"
        )

    for name, expected in manifest.get("files", {}).items():
        path = directory / name
        if not path.exists():
            raise ArtifactError(f"{name} is missing")
        if _sha256(path) != expected:
            raise ArtifactError(f"{name} does not match its hash in the manifest")
    for name in (MODEL_FILE, SEGMENTS_FILE, ROUTES_FILE):
        if name not in manifest.get("files", {}):
            raise ArtifactError(f"the manifest does not list {name}")

    booster = lgb.Booster(model_file=str(directory / MODEL_FILE))
    if booster.feature_name() != list(feature_names):
        raise ArtifactError("the booster's own feature names do not match this code's")

    with gzip.open(directory / SEGMENTS_FILE, "rt", encoding="utf-8", newline="") as handle:
        reader = csv.reader(handle)
        header = tuple(next(reader))
        if header != SEGMENT_COLUMNS:
            raise ArtifactError(f"{SEGMENTS_FILE} has columns {header}")
        rows: list[SegmentRow] = [
            (from_stop, to_stop, int(hour_bin), is_weekend == "1", int(n), float(mean_seconds))
            for from_stop, to_stop, hour_bin, is_weekend, n, mean_seconds in reader
        ]

    fit_through = date.fromisoformat(manifest["fit_through"])
    route_index = {
        str(route): int(code)
        for route, code in json.loads((directory / ROUTES_FILE).read_text()).items()
    }
    return ModelArtifact(
        booster=booster,
        means=means_from_rows(fit_through, rows),
        route_index=route_index,
        manifest=manifest,
    )
