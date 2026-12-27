"""Features for a model that predicts from the bus's newest GPS ping (ADR-0069).

The Phase 5 model predicts from an anchor: the last stop this trip was confirmed
to have reached. Measured on 2026-11-25, that anchor is a median of 73 to 87
seconds old at the moment of prediction, while the newest ping is 15 seconds old.
At one minute out, the anchor is older than the time left, which is why about 10%
of one minute predictions land in the past and get pinned to the cutoff.

This module predicts from the newest ping instead: where along the route the bus
was at its last fix, how late it was there, and whether it was sitting at a stop.

Leakage, which is what would make this look better than it is:

  1. Only pings at or before the prediction instant are used. `build_track` is
     causal (each point depends only on the points before it), so cutting the
     track at an index equals building it from that prefix. A test checks this.
  2. No feature contains the prediction instant. In the evaluation the instant is
     defined as `arrival - horizon`, so anything measured from it (the age of the
     ping, say) is the label minus a constant. ADR-0044 bans the same quantity for
     the anchor model. The origin's own timestamp is fine: it is a fact about the
     ping, not about the scoring grid.
  3. Training origins are sampled from the track without looking at any arrival,
     so the model cannot learn the evaluation's fixed 1, 5, 10, 20 minute spacing.

Noise from a bus standing at a stop. GPS wobbles while a bus waits, and a waiting
bus has no speed, so a naive origin there would read as "slow bus, far behind".
Three things handle it:

  - The track's offsets are monotonic (`build_track` clamps backwards wobble), so
    a dwelling bus stays at one distance rather than jittering back and forth.
  - `at_stop` and `dwell_seconds` say the bus is standing at a stop and for how
    long, from the run of consecutive points within the dwell radius of that stop.
    Once a bus has waited, it is about to leave; the model can learn that.
  - `speed_mps` is measured only over points where the bus was moving: points in
    a dwell run are left out, so waiting at a stop does not drag the bus's speed
    toward zero. A bus that has only been dwelling inside the window has no speed
    (NaN), which LightGBM treats as missing rather than as "stopped forever".

Nothing here changes how arrivals are inferred. It calls Phase 3's geometry as is.
"""

from __future__ import annotations

import bisect
import itertools
import math
from dataclasses import dataclass
from datetime import date, datetime, timedelta

import numpy as np

from ontime_sd.arrivals import DWELL_RADIUS_M, TrackPoint
from ontime_sd.config import SERVICE_TZ
from ontime_sd.segments import SegmentMeans

GPS_FEATURE_NAMES = (
    "remaining_m",
    "stops_ahead",
    "scheduled_remaining_seconds",
    "delay_seconds",
    "hold_seconds",
    "at_stop",
    "dwell_seconds",
    "speed_mps",
    "segment_sum_seconds",
    "coarse_segment_share",
    "hour_bin",
    "is_weekend",
    "trip_progress",
    "minute_of_day",
    "route_index",
)
GPS_CATEGORICAL_FEATURES = ("route_index",)

# Speed is read over the last two minutes of movement. Long enough to average over
# a traffic light, short enough to describe now rather than the whole trip.
SPEED_WINDOW_SECONDS = 120.0
# Below this much moving time inside the window there is no speed to speak of.
MIN_MOVING_SECONDS = 30.0


@dataclass(frozen=True, slots=True)
class StopOnRoute:
    sequence: int
    stop_id: str
    offset_m: float
    scheduled_seconds: int  # seconds past service-day midnight, may exceed 86,400


@dataclass(frozen=True, slots=True)
class Origin:
    """The bus at its newest usable fix, as known at that fix."""

    ts: datetime
    offset_m: float
    at_stop: bool
    dwell_seconds: float
    speed_mps: float  # NaN when there was too little movement to measure


def latest_index_at(track: list[TrackPoint], at: datetime) -> int | None:
    """Index of the newest track point at or before `at`, or None if there is none."""
    timestamps = [point.ts for point in track]
    index = bisect.bisect_right(timestamps, at) - 1
    return index if index >= 0 else None


def _nearest_stop_within(offset_m: float, stops: tuple[StopOnRoute, ...]) -> int | None:
    best: int | None = None
    best_distance = DWELL_RADIUS_M
    for index, stop in enumerate(stops):
        distance = abs(stop.offset_m - offset_m)
        if distance <= best_distance:
            best, best_distance = index, distance
    return best


def origin_from_track(
    track: list[TrackPoint], index: int, stops: tuple[StopOnRoute, ...]
) -> Origin:
    """Describe the bus at `track[index]` using only that point and the ones before it."""
    point = track[index]

    # Standing at a stop: the run of consecutive points, ending here, all within
    # the dwell radius of the same stop.
    stop = _nearest_stop_within(point.offset_m, stops)
    dwell_start = index
    in_dwell = [False] * (index + 1)
    if stop is not None:
        while (
            dwell_start - 1 >= 0
            and abs(track[dwell_start - 1].offset_m - stops[stop].offset_m) <= DWELL_RADIUS_M
        ):
            dwell_start -= 1
        for k in range(dwell_start, index + 1):
            in_dwell[k] = True
    at_stop = stop is not None
    dwell_seconds = (point.ts - track[dwell_start].ts).total_seconds() if at_stop else 0.0

    # Speed over the recent window, counting only the stretches where the bus was
    # moving: a step whose both ends are in the current dwell run is waiting time.
    window_start = point.ts - timedelta(seconds=SPEED_WINDOW_SECONDS)
    moved_m = 0.0
    moving_s = 0.0
    k = index
    while k - 1 >= 0 and track[k - 1].ts >= window_start:
        before, after = track[k - 1], track[k]
        if not (in_dwell[k - 1] and in_dwell[k]):
            moved_m += after.offset_m - before.offset_m
            moving_s += (after.ts - before.ts).total_seconds()
        k -= 1
    speed = moved_m / moving_s if moving_s >= MIN_MOVING_SECONDS else math.nan

    return Origin(
        ts=point.ts,
        offset_m=point.offset_m,
        at_stop=at_stop,
        dwell_seconds=dwell_seconds,
        speed_mps=speed,
    )


def service_seconds(start_date: date, ts: datetime) -> float:
    """Seconds past service-day midnight, local time, matching GTFS arrival_seconds."""
    local = ts.astimezone(SERVICE_TZ).replace(tzinfo=None)
    return (local - datetime.combine(start_date, datetime.min.time())).total_seconds()


def scheduled_at_offset(offset_m: float, stops: tuple[StopOnRoute, ...]) -> float:
    """The schedule's time at a distance along the route, linear between stops."""
    offsets = [stop.offset_m for stop in stops]
    after = bisect.bisect_right(offsets, offset_m)
    if after == 0:
        return float(stops[0].scheduled_seconds)
    if after >= len(stops):
        return float(stops[-1].scheduled_seconds)
    a, b = stops[after - 1], stops[after]
    span = b.offset_m - a.offset_m
    fraction = (offset_m - a.offset_m) / span if span > 0 else 0.0
    return a.scheduled_seconds + fraction * (b.scheduled_seconds - a.scheduled_seconds)


def gps_features(
    origin: Origin,
    stops: tuple[StopOnRoute, ...],
    target_index: int,
    *,
    start_date: date,
    means: SegmentMeans,
    route_code: float,
) -> np.ndarray:
    """One feature row for predicting the arrival at `stops[target_index]` from `origin`."""
    target = stops[target_index]
    offsets = [stop.offset_m for stop in stops]
    # The last stop at or behind the bus; -1 when it has not reached the first stop.
    behind = bisect.bisect_right(offsets, origin.offset_m) - 1

    local = origin.ts.astimezone(SERVICE_TZ)
    now_seconds = service_seconds(start_date, origin.ts)
    # Matches segment_stats, which bins with Postgres `::int`: that ROUNDS, half
    # away from zero, so bin 9 is 08:30 to 09:29. Truncating here would look up the
    # neighbouring hour's means for half of every hour.
    hour_bin = math.floor(now_seconds / 3600 + 0.5)
    is_weekend = start_date.isoweekday() in (6, 7)

    scheduled_here = scheduled_at_offset(origin.offset_m, stops)
    delay = now_seconds - scheduled_here

    # Before or at the first stop, a bus may not leave before its scheduled time,
    # so an early bus there is waiting out a layover, not running ahead (ADR-0059).
    hold = 0.0
    at_first_stop = behind <= 0 and abs(origin.offset_m - stops[0].offset_m) <= DWELL_RADIUS_M
    if behind < 0 or at_first_stop:
        hold = max(0.0, stops[0].scheduled_seconds - now_seconds)

    # Historical travel time for the rest of the current segment plus every full
    # segment after it, up to the target.
    total = 0.0
    coarse = 0
    pairs = 0
    first_full = max(behind, 0)
    if 0 <= behind < target_index:
        a, b = stops[behind], stops[behind + 1]
        seconds, level = means.lookup(a.stop_id, b.stop_id, hour_bin, is_weekend)
        span = b.offset_m - a.offset_m
        left = (b.offset_m - origin.offset_m) / span if span > 0 else 0.0
        total += seconds * min(max(left, 0.0), 1.0)
        pairs += 1
        coarse += level != "exact"
        first_full = behind + 1
    for a, b in itertools.pairwise(stops[first_full : target_index + 1]):
        seconds, level = means.lookup(a.stop_id, b.stop_id, hour_bin, is_weekend)
        total += seconds
        pairs += 1
        coarse += level != "exact"

    return np.array(
        (
            max(target.offset_m - origin.offset_m, 0.0),
            max(target_index - behind, 0),
            target.scheduled_seconds - scheduled_here,
            delay,
            hold,
            1.0 if origin.at_stop else 0.0,
            origin.dwell_seconds,
            origin.speed_mps,
            total,
            coarse / pairs if pairs else 1.0,
            hour_bin,
            1.0 if is_weekend else 0.0,
            origin.offset_m / stops[-1].offset_m if stops[-1].offset_m > 0 else 0.0,
            local.hour * 60 + local.minute,
            route_code,
        ),
        dtype=np.float64,
    )
