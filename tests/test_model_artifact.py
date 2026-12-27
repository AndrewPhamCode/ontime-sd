"""A saved model must predict exactly as it did when it was trained, or refuse to load.

The failure these guard against is silent: a booster loaded next to the wrong
segment means, the wrong route codes or a different feature list still returns
numbers. So the round trip is checked to the last bit, and every way the files
can disagree with each other is checked to raise. ADR-0067.
"""

from __future__ import annotations

import json
from datetime import date
from pathlib import Path

import numpy as np
import pytest

from ontime_sd.features import CATEGORICAL_FEATURES, FEATURE_NAMES
from ontime_sd.model_artifact import (
    MANIFEST_FILE,
    MODEL_FILE,
    SEGMENTS_FILE,
    ArtifactError,
    load_artifact,
    save_artifact,
)
from ontime_sd.segments import means_from_rows

FIT_THROUGH = date(2026, 11, 22)
ROWS = [
    ("stop-a", "stop-b", 8, False, 40, 61.25),
    ("stop-a", "stop-b", 17, False, 12, 95.5),
    ("stop-a", "stop-b", 10, True, 3, 48.0),
    ("stop-b", "stop-c", 8, False, 7, 120.125),
]
ROUTES = {"route-1": 0, "route-235": 1}


def _booster():
    import lightgbm as lgb

    rng = np.random.default_rng(7)
    x = rng.normal(size=(400, len(FEATURE_NAMES)))
    route = FEATURE_NAMES.index("route_index")
    x[:, route] = rng.integers(0, len(ROUTES), size=400)
    y = x[:, FEATURE_NAMES.index("segment_sum_seconds")] * 30 + rng.normal(size=400)
    dataset = lgb.Dataset(
        x,
        label=y,
        feature_name=list(FEATURE_NAMES),
        categorical_feature=[FEATURE_NAMES.index(n) for n in CATEGORICAL_FEATURES],
    )
    booster = lgb.train(
        {"objective": "l1", "num_leaves": 7, "verbose": -1, "min_data_in_leaf": 5},
        dataset,
        num_boost_round=20,
    )
    return booster, x


def _save(directory: Path, booster=None) -> dict:
    if booster is None:
        booster, _ = _booster()
    return save_artifact(
        directory,
        booster=booster,
        segment_rows=ROWS,
        fit_through=FIT_THROUGH,
        route_index=ROUTES,
        details={"source": "lgbm", "test_from": "2026-11-23"},
    )


def test_a_loaded_model_predicts_exactly_what_it_did_before_saving(tmp_path: Path) -> None:
    booster, x = _booster()
    _save(tmp_path, booster)

    loaded = load_artifact(tmp_path)

    np.testing.assert_array_equal(loaded.booster.predict(x), booster.predict(x))


def test_the_segment_means_and_fallbacks_come_back_unchanged(tmp_path: Path) -> None:
    _save(tmp_path)

    loaded = load_artifact(tmp_path).means
    expected = means_from_rows(FIT_THROUGH, ROWS)

    assert loaded.fit_through == FIT_THROUGH
    assert loaded.exact == expected.exact
    assert loaded.by_segment == expected.by_segment
    assert loaded.global_mean == expected.global_mean


def test_the_route_codes_come_back_unchanged(tmp_path: Path) -> None:
    _save(tmp_path)

    assert load_artifact(tmp_path).route_index == ROUTES


def test_the_manifest_says_what_made_the_model(tmp_path: Path) -> None:
    manifest = _save(tmp_path)

    assert manifest["source"] == "lgbm"
    assert manifest["test_from"] == "2026-11-23"
    assert manifest["feature_names"] == list(FEATURE_NAMES)
    assert manifest["fit_through"] == FIT_THROUGH.isoformat()
    assert set(manifest["files"]) == {MODEL_FILE, SEGMENTS_FILE, "route_index.json"}
    assert json.loads((tmp_path / MANIFEST_FILE).read_text()) == manifest


def test_the_same_rows_give_the_same_segment_file(tmp_path: Path) -> None:
    """Stable bytes, so the hash identifies the content and not the moment it was written."""
    first = _save(tmp_path / "one")
    second = _save(tmp_path / "two")

    assert first["files"][SEGMENTS_FILE] == second["files"][SEGMENTS_FILE]


def test_a_saved_model_is_never_overwritten(tmp_path: Path) -> None:
    _save(tmp_path)

    with pytest.raises(ArtifactError, match="already holds"):
        _save(tmp_path)


def test_a_changed_file_is_refused(tmp_path: Path) -> None:
    _save(tmp_path)
    with (tmp_path / MODEL_FILE).open("a") as handle:
        handle.write("\n")

    with pytest.raises(ArtifactError, match="does not match its hash"):
        load_artifact(tmp_path)


def test_a_missing_file_is_refused(tmp_path: Path) -> None:
    _save(tmp_path)
    (tmp_path / SEGMENTS_FILE).unlink()

    with pytest.raises(ArtifactError, match="missing"):
        load_artifact(tmp_path)


def test_a_model_trained_on_other_features_is_refused(tmp_path: Path) -> None:
    """Reordered columns would feed every feature into the wrong slot."""
    _save(tmp_path)
    manifest = json.loads((tmp_path / MANIFEST_FILE).read_text())
    manifest["feature_names"] = list(reversed(FEATURE_NAMES))
    (tmp_path / MANIFEST_FILE).write_text(json.dumps(manifest))

    with pytest.raises(ArtifactError, match="different feature list"):
        load_artifact(tmp_path)


def test_an_unknown_format_version_is_refused(tmp_path: Path) -> None:
    _save(tmp_path)
    manifest = json.loads((tmp_path / MANIFEST_FILE).read_text())
    manifest["artifact_version"] = 99
    (tmp_path / MANIFEST_FILE).write_text(json.dumps(manifest))

    with pytest.raises(ArtifactError, match="version"):
        load_artifact(tmp_path)


def test_a_directory_with_no_manifest_is_refused(tmp_path: Path) -> None:
    with pytest.raises(ArtifactError, match="no manifest"):
        load_artifact(tmp_path)


def _gps_booster():
    import lightgbm as lgb

    from ontime_sd.gps_features import GPS_CATEGORICAL_FEATURES, GPS_FEATURE_NAMES

    rng = np.random.default_rng(11)
    x = rng.normal(size=(400, len(GPS_FEATURE_NAMES)))
    x[:, GPS_FEATURE_NAMES.index("route_index")] = rng.integers(0, len(ROUTES), size=400)
    y = x[:, GPS_FEATURE_NAMES.index("segment_sum_seconds")] * 30 + rng.normal(size=400)
    dataset = lgb.Dataset(
        x,
        label=y,
        feature_name=list(GPS_FEATURE_NAMES),
        categorical_feature=[GPS_FEATURE_NAMES.index(n) for n in GPS_CATEGORICAL_FEATURES],
    )
    booster = lgb.train(
        {"objective": "l1", "num_leaves": 7, "verbose": -1, "min_data_in_leaf": 5},
        dataset,
        num_boost_round=20,
    )
    return booster, x


def _save_gps(directory: Path) -> tuple[object, np.ndarray]:
    from ontime_sd.gps_features import GPS_CATEGORICAL_FEATURES, GPS_FEATURE_NAMES

    booster, x = _gps_booster()
    save_artifact(
        directory,
        booster=booster,
        segment_rows=ROWS,
        fit_through=FIT_THROUGH,
        route_index=ROUTES,
        details={"source": "lgbm_gps", "test_from": "2026-11-23"},
        feature_names=GPS_FEATURE_NAMES,
        categorical_features=GPS_CATEGORICAL_FEATURES,
    )
    return booster, x


def test_a_gps_model_round_trips_when_loaded_with_the_gps_feature_list(tmp_path: Path) -> None:
    from ontime_sd.gps_features import GPS_FEATURE_NAMES

    booster, x = _save_gps(tmp_path)
    loaded = load_artifact(tmp_path, feature_names=GPS_FEATURE_NAMES)
    assert np.array_equal(loaded.booster.predict(x), booster.predict(x))
    assert loaded.manifest["feature_names"] == list(GPS_FEATURE_NAMES)
    assert loaded.route_index == ROUTES


def test_a_gps_model_is_refused_by_the_anchor_model_loader(tmp_path: Path) -> None:
    _save_gps(tmp_path)
    with pytest.raises(ArtifactError, match="different feature list"):
        load_artifact(tmp_path)


def test_an_anchor_model_is_refused_by_the_gps_model_loader(tmp_path: Path) -> None:
    from ontime_sd.gps_features import GPS_FEATURE_NAMES

    _save(tmp_path)
    with pytest.raises(ArtifactError, match="different feature list"):
        load_artifact(tmp_path, feature_names=GPS_FEATURE_NAMES)
