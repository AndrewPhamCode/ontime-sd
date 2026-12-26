"""Phase 5: segment statistics, the predictors, and the leakage guards.

The guard tests are the important ones. A leaked feature produces a result that
looks like success, which is why the loose version of the anchor condition briefly
appeared to beat MTS at every horizon. These pin the conditions that stopped it.
"""

from __future__ import annotations

from dataclasses import replace
from datetime import UTC, date, datetime, timedelta

import asyncpg
import pytest

from ontime_sd.features import (
    FEATURE_NAMES,
    Context,
    load_evaluation_contexts,
    segment_sum,
)
from ontime_sd.model import (
    _clamp_to_cutoff,
    predict_persist_delay,
    predict_segment_mean,
    run_phase5,
)
from ontime_sd.segments import (
    LEVEL_EXACT,
    LEVEL_GLOBAL,
    LEVEL_SEGMENT,
    SegmentMeans,
    fit_segment_stats,
    load_segment_means,
)

VERSION = "c" * 64
TRIP = "trip-1"
TRAIN_DAY = date(2026, 10, 1)
TEST_DAY = date(2026, 10, 2)
# 12:00 local on the service day.
NOON = datetime(2026, 10, 1, 19, 0, tzinfo=UTC)


async def _schedule(conn: asyncpg.Connection) -> None:
    await conn.execute(
        "insert into feed_versions (feed_version, source_url, loaded_at) "
        "values ($1, 'https://example.test/f.zip', now())",
        VERSION,
    )
    await conn.execute(
        "insert into trips (feed_version, trip_id, route_id, service_id) "
        "values ($1, $2, 'route-1', 'svc')",
        VERSION,
        TRIP,
    )
    # Stops 1, 2, 3 scheduled at 12:00, 12:02, 12:05.
    for sequence, seconds in ((1, 43200), (2, 43320), (3, 43500)):
        await conn.execute(
            """
            insert into stop_times (feed_version, trip_id, stop_sequence, stop_id,
                                    arrival_seconds, departure_seconds)
            values ($1, $2, $3, $4, $5, $5)
            """,
            VERSION,
            TRIP,
            sequence,
            f"stop-{sequence}",
            seconds,
        )


async def _arrival(
    conn: asyncpg.Connection,
    stop_sequence: int,
    arrived_at: datetime,
    *,
    day: date = TRAIN_DAY,
    ping_gap_seconds: int = 30,
) -> None:
    await conn.execute(
        """
        insert into arrivals (start_date, trip_id, stop_sequence, feed_version,
                              stop_id, vehicle_id, arrived_at, method,
                              ping_gap_seconds)
        values ($1, $2, $3, $4, $5, 'bus-1', $6, 'interpolated', $7)
        """,
        day,
        TRIP,
        stop_sequence,
        VERSION,
        f"stop-{stop_sequence}",
        arrived_at,
        ping_gap_seconds,
    )


def _context(
    anchor_sequence: int = 1,
    target_sequence: int = 3,
    anchor_arrived_at: datetime = NOON,
    anchor_scheduled: int = 43200,
    target_scheduled: int = 43500,
) -> Context:
    return Context(
        start_date=TRAIN_DAY,
        trip_id=TRIP,
        target_sequence=target_sequence,
        target_stop_id=f"stop-{target_sequence}",
        anchor_sequence=anchor_sequence,
        anchor_stop_id=f"stop-{anchor_sequence}",
        anchor_arrived_at=anchor_arrived_at,
        anchor_scheduled_seconds=anchor_scheduled,
        target_scheduled_seconds=target_scheduled,
        hour_bin=12,
        is_weekend=False,
    )


# --- persist delay -----------------------------------------------------------


def test_an_on_time_vehicle_is_predicted_on_time() -> None:
    """Anchor exactly on schedule, so the target prediction is its schedule."""
    context = _context(anchor_arrived_at=NOON)
    predicted = predict_persist_delay(context)

    # Stop 3 is scheduled 5 minutes after midday.
    assert predicted == NOON + timedelta(seconds=300)


def test_a_late_vehicle_stays_late() -> None:
    """Four minutes down at the anchor means four minutes down at the target."""
    context = _context(anchor_arrived_at=NOON + timedelta(minutes=4))
    predicted = predict_persist_delay(context)

    assert predicted == NOON + timedelta(seconds=300) + timedelta(minutes=4)


def test_an_early_vehicle_stays_early() -> None:
    context = _context(anchor_arrived_at=NOON - timedelta(minutes=2))
    assert predict_persist_delay(context) == NOON + timedelta(seconds=300) - timedelta(minutes=2)


def test_anchor_delay_is_computed_against_the_service_day() -> None:
    context = _context(anchor_arrived_at=NOON + timedelta(seconds=75))
    assert context.anchor_delay_seconds == pytest.approx(75.0)


# --- segment means -----------------------------------------------------------


def _means(**exact: float) -> SegmentMeans:
    means = SegmentMeans(fit_through=TRAIN_DAY, global_mean=100.0)
    for key, value in exact.items():
        from_stop, to_stop = key.split("__")
        means.exact[(from_stop, to_stop, 12, False)] = value
    means.by_segment = {
        tuple(key.split("__")): value
        for key, value in exact.items()  # type: ignore[misc]
    }
    return means


def test_segment_prediction_sums_the_means_ahead() -> None:
    """Two segments of 90 and 150 seconds puts the target 240 seconds out."""
    means = _means(**{"stop-1__stop-2": 90.0, "stop-2__stop-3": 150.0})
    trip_stops = [(1, "stop-1"), (2, "stop-2"), (3, "stop-3")]

    predicted = predict_segment_mean(_context(), trip_stops, means)
    assert predicted == NOON + timedelta(seconds=240)


def test_only_segments_between_anchor_and_target_are_summed() -> None:
    means = _means(**{"stop-1__stop-2": 90.0, "stop-2__stop-3": 150.0})
    trip_stops = [(1, "stop-1"), (2, "stop-2"), (3, "stop-3")]

    predicted = predict_segment_mean(
        _context(anchor_sequence=2, target_sequence=3), trip_stops, means
    )
    assert predicted == NOON + timedelta(seconds=150)


def test_the_fallback_chain_fires_in_order() -> None:
    means = SegmentMeans(fit_through=TRAIN_DAY, global_mean=100.0)
    means.exact[("a", "b", 12, False)] = 42.0
    means.by_segment[("a", "b")] = 55.0
    means.by_segment[("c", "d")] = 70.0

    assert means.lookup("a", "b", 12, False) == (42.0, LEVEL_EXACT)
    # Same segment, different hour, so it falls back to the segment average.
    assert means.lookup("a", "b", 3, False) == (55.0, LEVEL_SEGMENT)
    # Unknown segment entirely.
    assert means.lookup("x", "y", 12, False) == (100.0, LEVEL_GLOBAL)


def test_coarse_share_reports_how_much_rested_on_a_fallback() -> None:
    """So a prediction built mostly from the global mean is identifiable."""
    means = SegmentMeans(fit_through=TRAIN_DAY, global_mean=100.0)
    means.exact[("stop-1", "stop-2", 12, False)] = 90.0
    trip_stops = [(1, "stop-1"), (2, "stop-2"), (3, "stop-3")]

    total, coarse = segment_sum(_context(), trip_stops, means)
    assert total == pytest.approx(190.0)
    assert coarse == pytest.approx(0.5), "one of two segments fell back"


def test_a_single_stop_span_yields_nothing_to_sum() -> None:
    means = SegmentMeans(fit_through=TRAIN_DAY)
    total, coarse = segment_sum(
        _context(anchor_sequence=3, target_sequence=3), [(3, "stop-3")], means
    )
    assert total == 0.0
    assert coarse == 1.0


# --- fitting respects the training boundary ---------------------------------


async def test_segment_stats_ignore_days_after_the_fit_boundary(
    conn: asyncpg.Connection,
) -> None:
    """The leak that is easiest to miss: a historical mean that saw the test days.

    The training day segment takes 120 seconds and the test day segment takes 600.
    A fit through the training day must not know about the 600.
    """
    await _schedule(conn)
    await _arrival(conn, 1, NOON, day=TRAIN_DAY)
    await _arrival(conn, 2, NOON + timedelta(seconds=120), day=TRAIN_DAY)
    await _arrival(conn, 1, NOON + timedelta(days=1), day=TEST_DAY)
    await _arrival(conn, 2, NOON + timedelta(days=1, seconds=600), day=TEST_DAY)

    await fit_segment_stats(conn, VERSION, TRAIN_DAY)
    means = await load_segment_means(conn, VERSION, TRAIN_DAY)

    seconds, level = means.lookup("stop-1", "stop-2", 12, False)
    assert level == LEVEL_EXACT
    assert seconds == pytest.approx(120.0), "the test day must not influence this"


async def test_fit_through_date_is_recorded_with_the_stats(
    conn: asyncpg.Connection,
) -> None:
    """Stored rather than implied, so a leak is visible in the data."""
    await _schedule(conn)
    await _arrival(conn, 1, NOON)
    await _arrival(conn, 2, NOON + timedelta(seconds=120))
    await fit_segment_stats(conn, VERSION, TRAIN_DAY)

    recorded = await conn.fetchval("select distinct fit_through_date from segment_stats")
    assert recorded == TRAIN_DAY


async def test_endpoints_with_poor_labels_are_excluded(
    conn: asyncpg.Connection,
) -> None:
    """A segment bounded by two interpolated guesses is not a measurement."""
    await _schedule(conn)
    await _arrival(conn, 1, NOON, ping_gap_seconds=900)
    await _arrival(conn, 2, NOON + timedelta(seconds=120), ping_gap_seconds=900)

    await fit_segment_stats(conn, VERSION, TRAIN_DAY)
    assert await conn.fetchval("select count(*) from segment_stats") == 0


# --- the anchor leakage guard ------------------------------------------------


async def _evaluation_row(conn: asyncpg.Connection, horizon: int, target_arrived: datetime) -> None:
    await conn.execute(
        """
        insert into prediction_errors (
            start_date, trip_id, stop_sequence, horizon_minutes, source,
            feed_version, stop_id, route_id, arrived_at, predicted_arrival,
            predicted_at, error_seconds, abs_error_seconds, service_minute,
            is_weekend, has_all_horizons, ping_gap_seconds)
        values ($1,$2,3,$3::int,'mts',$4,'stop-3','route-1',$5::timestamptz,$5::timestamptz,
                $5::timestamptz - ($3::int * interval '1 minute'),0,0,720,false,true,30)
        """,
        TRAIN_DAY,
        TRIP,
        horizon,
        VERSION,
        target_arrived,
    )


async def test_an_anchor_knowable_before_the_cutoff_is_used(
    conn: asyncpg.Connection,
) -> None:
    await _schedule(conn)
    target = NOON + timedelta(minutes=10)
    # Anchor at NOON with a 30 second gap, so knowable at NOON+30s, well before
    # the 5 minute cutoff at target-5min.
    await _arrival(conn, 1, NOON, ping_gap_seconds=30)
    await _arrival(conn, 3, target)
    await _evaluation_row(conn, 5, target)

    contexts = await load_evaluation_contexts(conn, TRAIN_DAY, TRAIN_DAY)
    assert len(contexts) == 1
    assert contexts[0].anchor_sequence == 1


async def test_an_anchor_whose_interpolation_window_crosses_the_cutoff_is_refused(
    conn: asyncpg.Connection,
) -> None:
    """The leak that made the model look like it beat MTS.

    The anchor arrival is before the cutoff, but it was interpolated across a gap
    that closes after the cutoff, so its timestamp was computed from GPS received
    after the moment the prediction is supposed to be made.
    """
    await _schedule(conn)
    target = NOON + timedelta(minutes=10)
    # Cutoff for the 5 minute horizon is target - 5min = NOON + 5min.
    # Anchor at NOON + 4min with a 600 second gap closes at NOON + 14min.
    await _arrival(conn, 1, NOON + timedelta(minutes=4), ping_gap_seconds=600)
    await _arrival(conn, 3, target)
    await _evaluation_row(conn, 5, target)

    contexts = await load_evaluation_contexts(conn, TRAIN_DAY, TRAIN_DAY)
    assert contexts == [], "an anchor that is not yet knowable must not be used"


async def test_an_anchor_stamped_before_the_cutoff_but_received_after_is_refused(
    conn: asyncpg.Connection,
) -> None:
    """The vehicle stamps its later bracketing ping before the cutoff, but the
    collector only has it RECEIVE_LAG_SECONDS later, which is after the cutoff."""
    from ontime_sd.network_state import RECEIVE_LAG_SECONDS

    await _schedule(conn)
    target = NOON + timedelta(minutes=10)
    cutoff = target - timedelta(minutes=5)
    # Arrival plus gap lands 10 s before the cutoff: knowable by the vehicle's clock,
    # not by the collector's.
    gap = 30
    anchor_at = cutoff - timedelta(seconds=gap + 10)
    assert RECEIVE_LAG_SECONDS > 10
    await _arrival(conn, 1, anchor_at, ping_gap_seconds=gap)
    await _arrival(conn, 3, target)
    await _evaluation_row(conn, 5, target)

    assert await load_evaluation_contexts(conn, TRAIN_DAY, TRAIN_DAY) == []


async def test_an_anchor_received_just_before_the_cutoff_is_used(
    conn: asyncpg.Connection,
) -> None:
    from ontime_sd.network_state import RECEIVE_LAG_SECONDS

    await _schedule(conn)
    target = NOON + timedelta(minutes=10)
    cutoff = target - timedelta(minutes=5)
    gap = 30
    anchor_at = cutoff - timedelta(seconds=gap + RECEIVE_LAG_SECONDS + 1)
    await _arrival(conn, 1, anchor_at, ping_gap_seconds=gap)
    await _arrival(conn, 3, target)
    await _evaluation_row(conn, 5, target)

    contexts = await load_evaluation_contexts(conn, TRAIN_DAY, TRAIN_DAY)
    assert [c.anchor_sequence for c in contexts] == [1]
    assert contexts[0].anchor_known_at == anchor_at + timedelta(seconds=gap + RECEIVE_LAG_SECONDS)


async def test_an_arrival_after_the_cutoff_is_never_an_anchor(
    conn: asyncpg.Connection,
) -> None:
    await _schedule(conn)
    target = NOON + timedelta(minutes=10)
    # Only arrival before the target is itself after the 5 minute cutoff.
    await _arrival(conn, 1, NOON + timedelta(minutes=7), ping_gap_seconds=10)
    await _arrival(conn, 3, target)
    await _evaluation_row(conn, 5, target)

    assert await load_evaluation_contexts(conn, TRAIN_DAY, TRAIN_DAY) == []


async def test_the_target_stop_is_never_its_own_anchor(
    conn: asyncpg.Connection,
) -> None:
    """Using the label as a feature would be total leakage."""
    await _schedule(conn)
    target = NOON + timedelta(minutes=10)
    await _arrival(conn, 3, target)
    await _evaluation_row(conn, 5, target)

    assert await load_evaluation_contexts(conn, TRAIN_DAY, TRAIN_DAY) == []


# --- window validation -------------------------------------------------------


async def test_overlapping_train_and_test_windows_are_refused(
    db_pool: asyncpg.Pool,
) -> None:
    """A time-based split is the whole point; overlap would invalidate the result."""
    with pytest.raises(ValueError, match="must end before"):
        await run_phase5(
            db_pool,
            train_from=date(2026, 10, 1),
            train_to=date(2026, 10, 3),
            test_from=date(2026, 10, 2),
            test_to=date(2026, 10, 4),
        )


# --- clamping to the cutoff (ADR-0044) ---------------------------------------


def test_a_prediction_landing_before_the_cutoff_is_pulled_up_to_it() -> None:
    """A bus that has not arrived cannot already have arrived.

    The model forecasts travel time from the anchor, and the anchor is in the past
    when the prediction is made, so an underestimate can place the arrival before
    the moment of prediction. 13.9% of one minute predictions did.
    """
    arrival = NOON + timedelta(minutes=10)
    context = _context(anchor_arrived_at=NOON)
    context = replace(context, horizon_minutes=1, actual_arrived_at=arrival, anchor_known_at=NOON)
    cutoff = arrival - timedelta(minutes=1)

    # 60 seconds from the anchor is well before the cutoff at arrival minus one.
    assert _clamp_to_cutoff(context, 60.0) == cutoff


def test_a_prediction_after_the_cutoff_is_left_alone() -> None:
    arrival = NOON + timedelta(minutes=10)
    context = replace(
        _context(anchor_arrived_at=NOON),
        horizon_minutes=1,
        actual_arrived_at=arrival,
        anchor_known_at=NOON,
    )

    # 11 minutes from the anchor is after the cutoff, so the clamp must not move it.
    assert _clamp_to_cutoff(context, 660.0) == NOON + timedelta(minutes=11)


def test_a_negative_travel_time_cannot_predict_before_the_anchor() -> None:
    context = _context(anchor_arrived_at=NOON)

    assert _clamp_to_cutoff(context, -500.0) >= NOON


def test_elapsed_time_since_the_anchor_is_not_a_feature() -> None:
    """The banned feature, pinned so it cannot be added back by accident.

    `cutoff - anchor_arrived_at` is available at prediction time and would help in
    production. In this evaluation the cutoff is `arrival - horizon`, so it equals
    `label - horizon` identically and a model given it learns to restate the
    answer. See ADR-0044 for why clamping on the same quantity is still fine: a
    bound on the answer is not a measurement of it.
    """
    assert "seconds_since_anchor" not in FEATURE_NAMES
    assert not any("elapsed" in name for name in FEATURE_NAMES)


# --- terminal hold (ADR-0059) ------------------------------------------------


def _first_stop_context(arrived: datetime, first: bool = True) -> Context:
    ctx = _context(anchor_sequence=1, anchor_arrived_at=arrived)
    return replace(ctx, anchor_is_first_stop=first)


def test_early_arrival_at_the_first_stop_is_held_to_its_scheduled_time() -> None:
    """Route 235: 39 minutes early at the terminal is layover, not a fast bus."""
    ctx = _first_stop_context(NOON - timedelta(minutes=39))
    assert ctx.anchor_hold_seconds == pytest.approx(39 * 60)
    assert ctx.effective_anchor_at == NOON


def test_a_late_arrival_at_the_first_stop_is_not_held() -> None:
    ctx = _first_stop_context(NOON + timedelta(minutes=3))
    assert ctx.anchor_hold_seconds == 0.0
    assert ctx.effective_anchor_at == ctx.anchor_arrived_at


def test_an_early_arrival_mid_trip_is_not_held() -> None:
    """Only a first stop forces a wait. Elsewhere a bus may genuinely run early."""
    ctx = _first_stop_context(NOON - timedelta(minutes=2), first=False)
    assert ctx.anchor_hold_seconds == 0.0


def test_the_label_excludes_the_layover() -> None:
    ctx = replace(
        _first_stop_context(NOON - timedelta(minutes=39)),
        actual_arrived_at=NOON + timedelta(minutes=9),
    )
    assert ctx.label_seconds == pytest.approx(9 * 60)


def test_the_prediction_is_not_pinned_to_the_cutoff_by_a_layover() -> None:
    ctx = _first_stop_context(NOON - timedelta(minutes=39))
    assert _clamp_to_cutoff(ctx, 9 * 60) == NOON + timedelta(minutes=9)


def test_persist_delay_baseline_is_unchanged_by_the_hold() -> None:
    """The baselines keep their published definition, so before/after stays honest."""
    ctx = _first_stop_context(NOON - timedelta(minutes=39))
    assert ctx.anchor_delay_seconds == pytest.approx(-39 * 60)
    assert predict_persist_delay(ctx) == NOON + timedelta(seconds=300) - timedelta(minutes=39)


# --- expanding window sampling (ADR-0061) ------------------------------------

from ontime_sd.features import HASH_SCALE, keep_thresholds  # noqa: E402


def _days(n: int, rows: int = 1_000_000) -> dict[date, int]:
    return {date(2026, 11, 1) + timedelta(days=i): rows for i in range(n)}


def test_everything_is_kept_when_it_fits_the_budget() -> None:
    counts = _days(5)
    out = keep_thresholds(counts, max(counts), 28.0, budget_rows=10_000_000)
    assert set(out.values()) == {HASH_SCALE}


def test_expected_rows_match_the_budget() -> None:
    counts = _days(60)
    out = keep_thresholds(counts, max(counts), 28.0, budget_rows=10_000_000)
    expected = sum(counts[d] * out[d] / HASH_SCALE for d in counts)
    assert expected == pytest.approx(10_000_000, rel=0.01)


def test_older_days_are_kept_less_and_by_the_half_life() -> None:
    counts = _days(60)
    last = max(counts)
    out = keep_thresholds(counts, last, 28.0, budget_rows=10_000_000)
    assert out[last] >= out[last - timedelta(days=28)] >= out[last - timedelta(days=56)]
    # Below the cap, a day 28 days back is kept at half the rate of the last day.
    ratio = out[last - timedelta(days=28)] / out[last]
    assert ratio == pytest.approx(0.5, rel=0.02)


def test_thresholds_depend_only_on_counts_and_dates() -> None:
    counts = _days(60)
    a = keep_thresholds(counts, max(counts), 28.0, 10_000_000)
    b = keep_thresholds(dict(counts), max(counts), 28.0, 10_000_000)
    assert a == b


# --- storing predictions -----------------------------------------------------


async def _mts_rows(conn: asyncpg.Connection, sequences: range) -> None:
    for sequence in sequences:
        await conn.execute(
            """
            insert into prediction_errors (
                start_date, trip_id, stop_sequence, horizon_minutes, source,
                feed_version, stop_id, route_id, arrived_at, predicted_arrival,
                predicted_at, error_seconds, abs_error_seconds, ping_gap_seconds,
                service_minute, is_weekend, has_all_horizons)
            values ($1, $2, $3, 1, 'mts', $4, 'stop-x', 'route-1', $5::timestamptz, $5::timestamptz,
                    $5::timestamptz - interval '1 minute', 0, 0, 30, 720, false, true)
            """,
            TEST_DAY,
            TRIP,
            sequence,
            VERSION,
            NOON + timedelta(days=1, minutes=sequence),
        )


def _stored(sequence: int, seconds_late: int) -> object:
    from ontime_sd.model import Prediction

    arrived = NOON + timedelta(days=1, minutes=sequence)
    context = replace(
        _context(anchor_arrived_at=arrived - timedelta(minutes=5)),
        start_date=TEST_DAY,
        target_sequence=sequence,
        horizon_minutes=1,
        actual_arrived_at=arrived,
    )
    return Prediction(context, arrived + timedelta(seconds=seconds_late))


async def test_predictions_are_stored_in_chunks_and_all_arrive(
    conn: asyncpg.Connection, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Chunked so no single insert grows with the week, without losing a row."""
    import ontime_sd.model as model

    await _schedule(conn)
    await _mts_rows(conn, range(1, 6))
    monkeypatch.setattr(model, "STORE_CHUNK_ROWS", 2)

    written = await model.store_predictions(
        conn, "lgbm", [_stored(sequence, 30) for sequence in range(1, 6)]
    )

    assert written == 5
    errors = await conn.fetch(
        "select error_seconds from prediction_errors where source = 'lgbm' order by stop_sequence"
    )
    assert [row["error_seconds"] for row in errors] == [30] * 5


async def test_a_failed_chunk_leaves_none_of_the_week_behind(
    conn: asyncpg.Connection, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Still all or nothing: a half-stored week would be scored as if it were whole."""
    import ontime_sd.model as model

    await _schedule(conn)
    await _mts_rows(conn, range(1, 6))
    monkeypatch.setattr(model, "STORE_CHUNK_ROWS", 2)

    with pytest.raises(asyncpg.CheckViolationError):
        await model.store_predictions(
            conn, "not-a-source", [_stored(sequence, 30) for sequence in range(1, 6)]
        )

    remaining = await conn.fetchval("select count(*) from prediction_errors where source <> 'mts'")
    assert remaining == 0
