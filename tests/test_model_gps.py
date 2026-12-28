"""The GPS model's sampling and scoring rules, without a database (ADR-0069).

Training origins must be chosen without looking at arrivals, and an evaluation
origin must never come from after the cutoff. Either mistake would flatter the
model in a way nothing downstream would catch.
"""

from __future__ import annotations

from dataclasses import replace
from datetime import UTC, date, datetime, timedelta

from ontime_sd.arrivals import TrackPoint
from ontime_sd.features import Context
from ontime_sd.gps_features import StopOnRoute
from ontime_sd.model_gps import TripData, clamp, predict_context, training_rows
from ontime_sd.segments import SegmentMeans

DAY = date(2026, 11, 25)
T0 = datetime(2026, 11, 25, 16, 0, tzinfo=UTC)  # 08:00 Pacific
STOPS = tuple(StopOnRoute(i + 1, f"s{i + 1}", 1000.0 * i, 8 * 3600 + 180 * i) for i in range(6))
MEANS = SegmentMeans(fit_through=DAY - timedelta(days=1), global_mean=100.0)


def _trip(arrivals: dict[int, tuple[datetime, int | None]] | None = None) -> TripData:
    # 10 m/s, a point every 15 s, 0 to 5000 m.
    track = [
        TrackPoint(T0 + timedelta(seconds=15 * i), 150.0 * i, 150.0 * i, 0.0) for i in range(34)
    ]
    if arrivals is None:
        arrivals = {s.sequence: (T0 + timedelta(seconds=s.offset_m / 10), 15) for s in STOPS}
    return TripData(DAY, "trip-1", "route-1", STOPS, track, arrivals)


def _origins(trip: TripData) -> set[datetime]:
    return {ts for ts, _, _ in training_rows(trip, MEANS, {"route-1": 0})}


def test_training_origins_do_not_depend_on_the_arrivals() -> None:
    """Changing every arrival time must not change which origins are considered."""
    honest = _trip()
    shifted = _trip({s: (t + timedelta(seconds=40), g) for s, (t, g) in honest.arrivals.items()})

    assert _origins(honest) == _origins(shifted)
    assert _origins(honest)


def test_every_training_label_is_a_later_well_observed_arrival() -> None:
    trip = _trip()
    trip.arrivals[4] = (trip.arrivals[4][0], 600)  # badly observed: must be dropped

    for ts, _, label in training_rows(trip, MEANS, {"route-1": 0}):
        assert label > 0
        assert all(
            abs(label - (arrived - ts).total_seconds()) > 1e-6
            for seq, (arrived, gap) in trip.arrivals.items()
            if seq == 4
        )


def _context(cutoff: datetime, horizon: int = 1) -> Context:
    actual = cutoff + timedelta(minutes=horizon)
    return Context(
        start_date=DAY,
        trip_id="trip-1",
        target_sequence=5,
        target_stop_id="s5",
        anchor_sequence=1,
        anchor_stop_id="s1",
        anchor_arrived_at=T0,
        anchor_scheduled_seconds=8 * 3600,
        target_scheduled_seconds=8 * 3600 + 720,
        hour_bin=8,
        is_weekend=False,
        horizon_minutes=horizon,
        actual_arrived_at=actual,
    )


def test_the_evaluation_origin_is_never_after_the_cutoff() -> None:
    trip = _trip()
    cutoff = T0 + timedelta(seconds=100)  # between the points at 90 s and 105 s

    origin_ts, _ = predict_context(_context(cutoff), trip, MEANS, {"route-1": 0})

    assert origin_ts == T0 + timedelta(seconds=90)


def test_points_after_the_cutoff_do_not_change_the_prediction_inputs() -> None:
    trip = _trip()
    cut = replace(trip, track=trip.track[:7])  # only points up to 90 s
    cutoff = T0 + timedelta(seconds=100)

    full = predict_context(_context(cutoff), trip, MEANS, {"route-1": 0})
    prefix = predict_context(_context(cutoff), cut, MEANS, {"route-1": 0})

    assert full[0] == prefix[0]
    assert (full[1] == prefix[1]).all()


def test_no_origin_before_the_first_fix_means_no_prediction() -> None:
    assert predict_context(_context(T0 - timedelta(seconds=1)), _trip(), MEANS, {}) is None


def test_a_prediction_in_the_past_is_pulled_up_to_the_cutoff() -> None:
    cutoff = T0 + timedelta(seconds=100)

    assert clamp(T0, 30.0, cutoff) == cutoff
    assert clamp(T0, 300.0, cutoff) == T0 + timedelta(seconds=300)


def test_origin_is_the_newest_ping_received_by_the_cutoff_not_the_newest_stamped():
    """A ping stamped before the cutoff but received after it was not known yet."""
    from ontime_sd.model_gps import available_times

    trip = _trip()
    lag = timedelta(seconds=43)
    trip.available_at = available_times(trip.track, {p.ts: p.ts + lag for p in trip.track})
    cutoff = trip.track[5].ts + timedelta(seconds=1)

    origin_ts, _ = predict_context(_context(cutoff), trip, MEANS, {"route-1": 0})

    assert origin_ts + lag <= cutoff
    assert origin_ts < trip.track[5].ts


def test_availability_never_goes_backwards():
    """An early ping received late holds back every later point, whose look back needs it."""
    from ontime_sd.model_gps import available_times

    trip = _trip()
    late = {trip.track[2].ts: trip.track[2].ts + timedelta(seconds=300)}
    times = available_times(trip.track, late)

    assert times == sorted(times)
    assert times[3] >= trip.track[2].ts + timedelta(seconds=300)


# --- the expanding window ----------------------------------------------------


def test_thinning_keeps_everything_at_full_threshold_and_nothing_at_zero() -> None:
    from ontime_sd.features import HASH_SCALE
    from ontime_sd.model_gps import training_candidates

    trip = _trip()
    candidates = list(training_candidates(trip))
    assert candidates, "the fixture must produce training pairs"

    full = list(training_rows(trip, MEANS, {"route-1": 0}, keep_threshold=HASH_SCALE))
    none = list(training_rows(trip, MEANS, {"route-1": 0}, keep_threshold=0))
    unthinned = list(training_rows(trip, MEANS, {"route-1": 0}))

    assert len(full) == len(unthinned) == len(candidates)
    assert none == []


def test_which_rows_are_thinned_does_not_depend_on_the_label_values() -> None:
    """Shifting every arrival by a few seconds changes labels, not which pairs survive."""
    from ontime_sd.features import HASH_SCALE

    trip = _trip()
    shifted = _trip(
        {seq: (at + timedelta(seconds=7), gap) for seq, (at, gap) in trip.arrivals.items()}
    )
    keep = HASH_SCALE // 2

    def kept(t: TripData) -> list[datetime]:
        return [ts for ts, _, _ in training_rows(t, MEANS, {"route-1": 0}, keep_threshold=keep)]

    assert 0 < len(kept(trip)) < len(list(training_rows(trip, MEANS, {"route-1": 0})))
    assert kept(trip) == kept(shifted)


def test_a_ping_stamped_after_it_was_received_is_not_usable_before_its_stamp():
    """A clock fault puts some pings' ts minutes after receipt: never start from the future."""
    from ontime_sd.model_gps import available_times

    trip = _trip()
    early = {p.ts: p.ts - timedelta(seconds=600) for p in trip.track}
    times = available_times(trip.track, early)

    assert all(at >= point.ts for at, point in zip(times, trip.track, strict=True))
