"""The GPS origin must see nothing after its own fix, and a bus at a stop must not read as slow.

Both failures would be quiet. A feature that sees a later ping makes the model look
better than it can be; a dwelling bus read as "speed zero" makes it look worse at
exactly the moments a rider is waiting. ADR-0069.
"""

from __future__ import annotations

import itertools
import math
from datetime import UTC, date, datetime, timedelta

import numpy as np
import pytest

from ontime_sd.arrivals import Ping, ShapePoint, TrackPoint, build_track
from ontime_sd.gps_features import (
    GPS_FEATURE_NAMES,
    StopOnRoute,
    gps_features,
    latest_index_at,
    origin_from_track,
    scheduled_at_offset,
)
from ontime_sd.segments import SegmentMeans

DAY = date(2026, 11, 25)  # a Wednesday
# 08:00 Pacific on DAY.
T0 = datetime(2026, 11, 25, 16, 0, tzinfo=UTC)
METRES_PER_DEGREE = 111_195.0

# A straight route north along a meridian, 3 km long, stops every 1 km.
SHAPE = tuple(
    ShapePoint(lat=32.7 + (m / METRES_PER_DEGREE), lon=-117.16, offset_m=float(m))
    for m in range(0, 3001, 100)
)
STOPS = (
    StopOnRoute(1, "s1", 0.0, 8 * 3600),
    StopOnRoute(2, "s2", 1000.0, 8 * 3600 + 180),
    StopOnRoute(3, "s3", 2000.0, 8 * 3600 + 360),
    StopOnRoute(4, "s4", 3000.0, 8 * 3600 + 540),
)


def _ping(seconds: float, metres: float, wobble_m: float = 0.0) -> Ping:
    return Ping(
        ts=T0 + timedelta(seconds=seconds),
        lat=32.7 + (metres + wobble_m) / METRES_PER_DEGREE,
        lon=-117.16,
    )


def _point(seconds: float, metres: float) -> TrackPoint:
    return TrackPoint(
        ts=T0 + timedelta(seconds=seconds),
        offset_m=metres,
        raw_offset_m=metres,
        perpendicular_m=0.0,
    )


def _means(seconds: float = 100.0) -> SegmentMeans:
    means = SegmentMeans(fit_through=DAY - timedelta(days=1), global_mean=seconds)
    for a, b in itertools.pairwise(STOPS):
        means.exact[(a.stop_id, b.stop_id, 8, False)] = seconds
        means.by_segment[(a.stop_id, b.stop_id)] = seconds
    return means


# --- causality -----------------------------------------------------------------


def test_the_track_up_to_a_ping_does_not_depend_on_later_pings() -> None:
    """Cutting the full track at k must equal building it from the first k pings.

    This is what lets one track per trip serve every prediction instant on it.
    """
    rng = np.random.default_rng(3)
    pings = tuple(
        _ping(15 * i, min(3000.0, 9.0 * 15 * i), wobble_m=float(rng.normal(0, 12)))
        for i in range(40)
    )
    full, _, _ = build_track(pings, SHAPE)

    for k in range(1, len(pings) + 1):
        prefix, _, _ = build_track(pings[:k], SHAPE)
        assert prefix == full[: len(prefix)]


def test_an_origin_ignores_points_added_after_it() -> None:
    track = [_point(15 * i, 10.0 * 15 * i) for i in range(10)]
    before = origin_from_track(track, 5, STOPS)
    after = origin_from_track([*track, _point(200, 2900.0), _point(215, 2990.0)], 5, STOPS)

    assert before == after


def test_the_origin_is_the_newest_point_at_or_before_the_instant() -> None:
    track = [_point(0, 0.0), _point(15, 150.0), _point(30, 300.0)]

    assert latest_index_at(track, T0 + timedelta(seconds=15)) == 1
    assert latest_index_at(track, T0 + timedelta(seconds=29.9)) == 1
    assert latest_index_at(track, T0 - timedelta(seconds=1)) is None


def test_no_feature_can_see_the_prediction_instant() -> None:
    """Structural: the feature function is not given the instant at all.

    In the evaluation the instant is arrival minus horizon, so any feature built
    from it would carry the label (ADR-0044).
    """
    import inspect

    parameters = set(inspect.signature(gps_features).parameters)
    assert not parameters & {"cutoff", "at", "instant", "prediction_instant", "now"}


# --- a bus standing at a stop --------------------------------------------------


def test_a_bus_waiting_at_a_stop_is_at_stop_with_its_dwell_so_far() -> None:
    # Drives to stop 2 at 10 m/s, then waits 45 s.
    track = [_point(15 * i, 150.0 * i) for i in range(7)]  # 0..900 m
    track += [_point(100, 1000.0), _point(115, 1000.0), _point(130, 1000.0), _point(145, 1000.0)]

    origin = origin_from_track(track, len(track) - 1, STOPS)

    assert origin.at_stop
    assert origin.dwell_seconds == pytest.approx(45.0)


def test_waiting_at_a_stop_does_not_drag_the_speed_to_zero() -> None:
    track = [_point(15 * i, 150.0 * i) for i in range(7)]  # 10 m/s up to 900 m at 90 s
    track += [_point(100, 1000.0), _point(115, 1000.0), _point(130, 1000.0), _point(145, 1000.0)]

    origin = origin_from_track(track, len(track) - 1, STOPS)

    # The window holds 55 s of driving at 10 m/s and 45 s of waiting. Counting the
    # wait would give about 5.5 m/s; leaving it out gives the driving speed.
    assert origin.speed_mps == pytest.approx(10.0, rel=0.05)


def test_a_bus_that_has_only_been_waiting_has_no_speed() -> None:
    track = [_point(15 * i, 1000.0) for i in range(10)]

    origin = origin_from_track(track, len(track) - 1, STOPS)

    assert origin.at_stop
    assert math.isnan(origin.speed_mps)


def test_gps_wobble_at_a_stop_stays_one_continuous_dwell() -> None:
    """Raw fixes jump back and forth by tens of metres; the clamped track does not."""
    rng = np.random.default_rng(11)
    pings = tuple(_ping(15 * i, 150.0 * i) for i in range(7))
    pings += tuple(_ping(100 + 15 * i, 1000.0, wobble_m=float(rng.normal(0, 15))) for i in range(6))
    track, _, _ = build_track(pings, SHAPE)

    origin = origin_from_track(track, len(track) - 1, STOPS)

    offsets = [point.offset_m for point in track]
    assert offsets == sorted(offsets)
    assert origin.at_stop
    assert origin.dwell_seconds >= 60.0


def test_a_moving_bus_between_stops_is_not_at_stop() -> None:
    track = [_point(15 * i, 100.0 * i) for i in range(6)]  # ends at 500 m

    origin = origin_from_track(track, len(track) - 1, STOPS)

    assert not origin.at_stop
    assert origin.dwell_seconds == 0.0


# --- the feature row ---------------------------------------------------------------


def _row(origin_seconds: float, metres: float, target: int) -> dict:
    track = [_point(origin_seconds - 30, max(metres - 300, 0.0)), _point(origin_seconds, metres)]
    origin = origin_from_track(track, 1, STOPS)
    values = gps_features(origin, STOPS, target, start_date=DAY, means=_means(), route_code=0.0)
    return dict(zip(GPS_FEATURE_NAMES, values, strict=True))


def test_the_row_has_one_value_per_feature_name() -> None:
    row = _row(60, 500.0, 2)

    assert len(row) == len(GPS_FEATURE_NAMES)


def test_the_rest_of_the_current_segment_counts_pro_rata() -> None:
    # Halfway between stops 1 and 2, target stop 3: half of segment 1-2 plus all of 2-3.
    row = _row(60, 500.0, 2)

    assert row["segment_sum_seconds"] == pytest.approx(50.0 + 100.0)
    assert row["remaining_m"] == pytest.approx(1500.0)
    assert row["stops_ahead"] == 2


def test_delay_is_measured_against_the_schedule_at_the_bus_position() -> None:
    # At 500 m the schedule says 08:01:30. The bus is there at 08:02:00.
    row = _row(120, 500.0, 2)

    assert scheduled_at_offset(500.0, STOPS) == pytest.approx(8 * 3600 + 90)
    assert row["delay_seconds"] == pytest.approx(30.0)


def test_an_early_bus_at_the_first_stop_is_holding_not_ahead() -> None:
    # At the first stop five minutes before its 08:00 departure.
    track = [_point(-330, 0.0), _point(-300, 0.0)]
    origin = origin_from_track(track, 1, STOPS)

    row = dict(
        zip(
            GPS_FEATURE_NAMES,
            gps_features(origin, STOPS, 2, start_date=DAY, means=_means(), route_code=0.0),
            strict=True,
        )
    )

    assert row["hold_seconds"] == pytest.approx(300.0)
    assert row["at_stop"] == 1.0


def test_a_bus_past_its_first_stop_has_no_hold() -> None:
    row = _row(60, 500.0, 2)

    assert row["hold_seconds"] == 0.0


def test_the_hour_matches_segment_stats_rounding() -> None:
    # 08:40 rounds to bin 9 in segment_stats (Postgres ::int rounds half away from zero).
    track = [_point(2370, 500.0), _point(2400, 500.0)]
    origin = origin_from_track(track, 1, STOPS)
    values = gps_features(origin, STOPS, 2, start_date=DAY, means=_means(), route_code=0.0)

    assert dict(zip(GPS_FEATURE_NAMES, values, strict=True))["hour_bin"] == 9
