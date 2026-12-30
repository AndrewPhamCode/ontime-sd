"""Phase 6: a read-only API over the results.

Every endpoint is shaped for exactly one panel, so the frontend renders what it is
given and does no aggregation of its own. That keeps the numbers on screen
identical to the numbers `make compare` prints, which is the property that matters:
if the page and the SQL disagree, the page is wrong.

One deliberate constraint runs through this file. The comparison is only valid over
the window the model was tested on, because MTS has predictions for every day while
our predictors only have the test days. Comparing MTS over five days against the
model over two would flatter or damn either one at random, so the default window is
read from the most recent `model_runs` row rather than being "all data".
"""

from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import AsyncIterator, Callable
from contextlib import asynccontextmanager
from datetime import UTC, date, datetime, timedelta
from typing import Annotated, Any

import asyncpg
import httpx
from fastapi import FastAPI, HTTPException, Query
from pydantic import BaseModel, Field

from ontime_sd import trip_plan as tp
from ontime_sd.config import SERVICE_TZ, Settings
from ontime_sd.db import create_pool
from ontime_sd.evaluate import TIGHT_LABEL_SECONDS
from ontime_sd.headline_summary import (
    summarised_distribution,
    summarised_headline,
    summarised_routes,
)
from ontime_sd.heavy_cache import Codec, HeavyCache
from ontime_sd.trip_stops import CURRENT_FEED_SQL

log = logging.getLogger(__name__)

# Aggregates run over millions of rows and only change when the pipeline runs, so
# a short cache turns a 500 ms page load into an instant one without any risk of
# showing meaningfully stale numbers.
CACHE_TTL_SECONDS = 60.0

# What the background warmer keeps fresh: the page's default views, at every horizon
# the settings panel offers. Mirrors HORIZON_CHOICES in web/src/settings/settings.ts.
WARM_HORIZONS: tuple[int, ...] = (1, 5, 10, 20)
WARM_TIMEOUT_SECONDS = 5.0

# How long a slow aggregate is served before a background refresh. They change when the
# nightly pipeline runs, so half an hour is far inside how often they can differ.
HEAVY_TTL_SECONDS = 1800.0
# How often the warmer looks at them. Cheap: a refresh starts only for a stale one.
HEAVY_CHECK_SECONDS = 300.0

# What the page opens with: the stop list at the size the map asks for. Mirrors the UI
# call in web/src/api/client.ts.
STOPS_DEFAULT_LIMIT = 1500


def _model_list_codec(model: type[BaseModel]) -> Codec:
    return Codec(
        encode=lambda items: [m.model_dump(mode="json") for m in items],
        decode=lambda raw: [model(**d) for d in raw],
    )


def _model_codec(model: type[BaseModel]) -> Codec:
    return Codec(encode=lambda m: m.model_dump(mode="json"), decode=lambda raw: model(**raw))


def _qs(params: dict[str, Any]) -> str:
    return "&".join(f"{k}={v}" for k, v in params.items())


SOURCES = ("mts", "persist_delay", "segment_mean", "lgbm")

# Time of day bands, in minutes past the service day's midnight.
#
# The charter asks for error broken down by time of day, because a prediction
# problem at 17:30 is a different problem from one at 11:00 and an all-day average
# hides both. `prediction_errors.service_minute` already stores the key, so this is
# a filter rather than new data.
#
# Bands are **exhaustive and non-overlapping**, which is not decoration: it means
# the per-band row counts sum to the all-day count, and a test asserts it. A
# visitor who sees four bands that do not add up has no reason to trust any of the
# numbers on the page. `late` is the awkward one and the reason the property needs
# checking: GTFS times run past 24:00:00 for trips that cross midnight, so service
# minute 1500 is 01:00 on the following calendar day and belongs with the small
# hours, not after the evening.
TIME_BANDS: dict[str, tuple[int, int] | None] = {
    "all": None,
    "am_rush": (360, 540),
    "midday": (540, 900),
    "pm_rush": (900, 1140),
    "evening": (1140, 1440),
    "late": (1440, 360),
}


def validate_time_band(band: str) -> str:
    """Reject an unknown band instead of silently returning every row.

    Falling back to "all" would be worse than a 422: the page would show the
    unfiltered number under a band's label, which is a wrong answer presented
    confidently. Same reasoning as validate_source.
    """
    if band not in TIME_BANDS:
        raise HTTPException(
            status_code=422,
            detail=f"unknown time band {band!r}, expected one of {', '.join(TIME_BANDS)}",
        )
    return band


def time_band_clause(band: str, param_index: int) -> tuple[str, list[int]]:
    """SQL fragment and parameters restricting rows to a band.

    Returns an empty fragment for "all" so the common case adds nothing to the
    query. `late` wraps around midnight, so it is the one band expressed as a
    disjunction rather than a range.
    """
    bounds = TIME_BANDS[band]
    if bounds is None:
        return "", []
    low, high = bounds
    if low < high:
        return f" and service_minute >= ${param_index} and service_minute < ${param_index + 1}", [
            low,
            high,
        ]
    # Wraps: on or after `low`, or before `high`.
    return f" and (service_minute >= ${param_index} or service_minute < ${param_index + 1})", [
        low,
        high,
    ]


class _TtlCache:
    """Tiny in-process cache. Not shared between workers, which is fine for one."""

    def __init__(self, ttl: float = CACHE_TTL_SECONDS) -> None:
        self.ttl = ttl
        self._entries: dict[str, tuple[float, Any]] = {}
        self._locks: dict[str, asyncio.Lock] = {}

    def _fresh(self, key: str) -> tuple[bool, Any]:
        hit = self._entries.get(key)
        if hit is not None and time.monotonic() - hit[0] < self.ttl:
            return True, hit[1]
        return False, None

    async def get(self, key: str, produce: Callable[[], Any]) -> Any:
        fresh, value = self._fresh(key)
        if fresh:
            return value
        # One producer per key. Without the lock, every request that arrives while
        # a slow query runs starts its own copy of it, and on a small host the copies
        # slow each other down until all of them time out.
        lock = self._locks.setdefault(key, asyncio.Lock())
        async with lock:
            fresh, value = self._fresh(key)
            if fresh:
                return value
            started = time.monotonic()
            value = await produce()
            self._entries[key] = (started, value)
            return value

    def clear(self) -> None:
        self._entries.clear()


# --- response models ---------------------------------------------------------


class Window(BaseModel):
    """The evaluation window every comparison is computed over."""

    test_from: date
    test_to: date
    train_from: date | None = None
    train_to: date | None = None
    source_of_window: str = Field(
        description="Where the window came from: the model run, or a fallback."
    )


class SourceHorizon(BaseModel):
    source: str
    horizon_minutes: int
    n: int
    mae_seconds: float
    median_seconds: float
    p90_seconds: float
    bias_seconds: float


class Headline(BaseModel):
    window: Window
    rows: list[SourceHorizon]
    label_filter_seconds: int = Field(
        description="Arrivals with a wider ping gap than this are excluded."
    )
    time_band: str = Field(
        default="all",
        description="Time of day band these figures cover. Echoed back so the page "
        "can state which slice it is showing rather than implying all day.",
    )


class RouteComparison(BaseModel):
    route_id: str
    route_name: str | None
    n: int
    mts_mae_seconds: float
    model_mae_seconds: float | None
    improvement_seconds: float | None


class DistributionBucket(BaseModel):
    source: str
    upper_bound_seconds: int
    n: int


class CoverageDay(BaseModel):
    day: date
    successful_polls: int
    hours_lost: float
    # Null when the day holds a single poll, because coverage is measured against
    # the span from the first poll to the last and that span is then zero. The
    # query's nullif guards the division; this makes the resulting null a value
    # the model accepts rather than a 500.
    #
    # Deliberately not coalesced to 100. One poll in a day is not full coverage,
    # and saying so would be a lie on the one panel whose whole job is to admit
    # what the data does not support.
    coverage_pct: float | None = None


class LabelBand(BaseModel):
    band: str
    n: int
    pct: float


class DataQuality(BaseModel):
    coverage: list[CoverageDay]
    label_bands: list[LabelBand]
    arrivals_total: int
    caveats: list[str]


class ModelRun(BaseModel):
    trained_at: datetime
    train_from: date
    train_to: date
    test_from: date
    test_to: date
    train_rows: int | None
    test_rows: int | None
    features: list[str] | None
    notes: str | None


class Stop(BaseModel):
    stop_id: str
    stop_name: str | None
    lat: float
    lon: float
    arrivals: int


class StopArrival(BaseModel):
    trip_id: str
    route_id: str | None
    stop_sequence: int
    arrived_at: datetime
    scheduled_at: datetime | None
    horizon_minutes: int
    mts_predicted: datetime | None
    model_predicted: datetime | None
    mts_error_seconds: int | None
    model_error_seconds: int | None


class StopDetail(BaseModel):
    stop_id: str
    stop_name: str | None
    recent: list[StopArrival]


class Vehicle(BaseModel):
    vehicle_id: str
    route_id: str | None
    route_short_name: str | None
    # GTFS route_type: 0 is a trolley, 3 is a bus. Drawn differently.
    route_type: int | None
    trip_id: str | None
    lat: float
    lon: float
    ts: datetime


class UpcomingArrival(BaseModel):
    """One service due at a stop, with MTS's estimate and ours."""

    trip_id: str
    route_id: str | None
    route_short_name: str | None
    route_type: int | None
    headsign: str | None
    stop_sequence: int

    mts_arrival: datetime
    predicted_at: datetime

    corrected_arrival: datetime | None
    correction_seconds: float | None
    # Which level of the fallback chain produced the correction, and how many
    # observations back it. Shown to the rider so a thin estimate is identifiable.
    correction_basis: str
    correction_sample: int | None

    # The estimate to show as ours, and what it is: gps (the live model, from the
    # bus's newest ping, under LIVE_PREDICTION_SECONDS old), corrected (MTS less
    # the measured bias above), or null (neither: show MTS's alone). The client
    # labels it from our_basis and never calls a corrected time a model.
    our_arrival: datetime | None
    our_basis: str | None


class StopUpcoming(BaseModel):
    stop_id: str
    stop_name: str | None
    lat: float | None
    lon: float | None
    arrivals: list[UpcomingArrival]
    as_of: datetime


class TripStop(BaseModel):
    stop_id: str
    stop_name: str | None
    lat: float
    lon: float


class TripOption(BaseModel):
    """One direct ride, with the times a rider acts on."""

    trip_id: str
    route_id: str | None
    route_short_name: str | None
    route_type: int | None
    headsign: str | None

    board: TripStop
    alight: TripStop
    stops_ridden: int
    walk_to_stop_seconds: int
    walk_from_stop_seconds: int

    leave_by: datetime
    be_at_stop_by: datetime
    departs_at: datetime
    # corrected, mts or scheduled: which estimate departs_at is.
    departure_basis: str
    scheduled_departure: datetime
    # How far ahead of departs_at be_at_stop_by is, and whether that came from the
    # route's measured early tail or is the fixed default.
    margin_seconds: int
    margin_basis: str
    arrives_at: datetime
    arrive_at_destination: datetime


class TripPlan(BaseModel):
    mode: str
    arrive_by: datetime | None
    origin_stops: int
    destination_stops: int
    options: list[TripOption]
    # Set when there is nothing to show, saying why, so an empty answer is not
    # mistaken for a broken one.
    message: str | None
    as_of: datetime


class StopSearchResult(BaseModel):
    stop_id: str
    stop_name: str | None
    lat: float
    lon: float
    arrivals: int


class ShapePoint(BaseModel):
    lat: float
    lon: float


class RouteShape(BaseModel):
    route_id: str
    points: list[ShapePoint]


# --- live ride ---------------------------------------------------------------
#
# One trip that is still running. It reads what the collector and the live GPS
# job already stored, so no model runs inside a request (ADR-0065).

# How old a ping may be and still count as following the bus.
LIVE_POSITION_MINUTES = 15
# The live job rewrites its rows every 30 s; older than this it has stopped.
LIVE_PREDICTION_SECONDS = 90


class LiveStop(BaseModel):
    stop_sequence: int
    stop_id: str
    stop_name: str | None
    lat: float
    lon: float
    mts_arrival: datetime | None
    our_arrival: datetime | None
    # gps (the live model), corrected (MTS less the measured bias), or null.
    our_basis: str | None


class LivePing(BaseModel):
    ts: datetime
    lat: float
    lon: float


class LiveTrip(BaseModel):
    trip_id: str
    start_date: date | None
    route_id: str | None
    route_short_name: str | None
    route_type: int | None
    headsign: str | None
    shape: list[ShapePoint]
    stops: list[LiveStop]
    # Empty when the collector has no recent position for this trip.
    pings: list[LivePing]
    as_of: datetime


# --- drive mode replay -------------------------------------------------------
#
# A replay is one finished trip, read back from what the collector stored. It
# reads `arrivals` and `prediction_errors` and computes neither, so the numbers on
# screen are the same ones the evaluation scored.


class ReplayTripSummary(BaseModel):
    start_date: date
    trip_id: str
    route_id: str | None
    route_short_name: str | None
    route_type: int | None
    headsign: str | None
    started_at: datetime
    ended_at: datetime
    stops: int
    pings: int


class ReplayPing(BaseModel):
    ts: datetime
    lat: float
    lon: float
    bearing: float | None
    speed: float | None


class ReplayEta(BaseModel):
    """What was predicted for one stop at one horizon, and how wrong it was."""

    predicted_arrival: datetime
    error_seconds: int


class ReplayStop(BaseModel):
    stop_sequence: int
    stop_id: str
    stop_name: str | None
    lat: float
    lon: float
    arrived_at: datetime
    # Predictions made 5 minutes before the bus really arrived, from the same
    # prediction_errors rows the headline scores. Null where one was not made.
    mts: ReplayEta | None
    lgbm: ReplayEta | None


class ReplayTrip(BaseModel):
    summary: ReplayTripSummary
    shape: list[ShapePoint]
    stops: list[ReplayStop]
    pings: list[ReplayPing]
    eta_horizon_minutes: int


# --- the ETA correction ------------------------------------------------------
#
# MTS's live prediction is adjusted by the bias we measured for that stop and
# route in Phase 4: corrected = predicted - mean(predicted - actual). MTS runs
# optimistic, so the bias is usually negative and subtracting it pushes the
# estimate later, which is the direction a rider needs.
#
# This is a bias correction derived from batch statistics, NOT live model
# inference. Where a live model row is fresh it is served instead (ADR-0079), and
# the app labels which of the two each estimate is.

# The horizon the bias is measured at. Ten minutes is the middle of the range and
# the lead time a rider actually plans around.
BIAS_HORIZON_MINUTES = 10

# A correction needs enough observations to be worth more than nothing. Below
# these, fall back a level rather than correcting on noise.
MIN_STOP_ROUTE_SAMPLE = 10
MIN_ROUTE_SAMPLE = 30

BASIS_STOP_ROUTE = "stop_and_route"
BASIS_ROUTE = "route"
BASIS_NONE = "none"


def choose_bias(
    stop_route_n: int | None,
    stop_route_bias: float | None,
    route_n: int | None,
    route_bias: float | None,
    min_stop_route: int = MIN_STOP_ROUTE_SAMPLE,
    min_route: int = MIN_ROUTE_SAMPLE,
) -> tuple[float | None, str, int | None]:
    """Pick the most specific bias with enough evidence behind it.

    Returns the bias in seconds, which level produced it, and the sample size.
    When nothing qualifies the answer is None, and the caller shows MTS unchanged
    rather than inventing a correction.
    """
    if stop_route_bias is not None and stop_route_n is not None and stop_route_n >= min_stop_route:
        return stop_route_bias, BASIS_STOP_ROUTE, stop_route_n
    if route_bias is not None and route_n is not None and route_n >= min_route:
        return route_bias, BASIS_ROUTE, route_n
    return None, BASIS_NONE, None


def validate_source(source: str) -> str:
    """Reject an unknown predictor loudly.

    Returning an empty column instead would read on screen as "the model has no
    data" rather than "you asked for something that does not exist".
    """
    if source not in SOURCES:
        raise HTTPException(
            422, f"unknown predictor {source!r}, expected one of {', '.join(SOURCES)}"
        )
    return source


# --- trip planning -----------------------------------------------------------
#
# Direct rides only, see ADR-0053. The pure decisions live in trip_plan.py; what
# is here is the database work.

# Stops in a lat/lon box, for the nearest stop search. Stations (location_type 1)
# are excluded because nobody boards at a station record, only at its platforms.
NEARBY_STOPS_SQL = """
select stop_id, stop_name, stop_lat::float8 as lat, stop_lon::float8 as lon
from stops
where feed_version = $1
  and stop_lat between $2 and $3
  and stop_lon between $4 and $5
  and coalesce(location_type, 0) = 0
"""

# Every scheduled direct ride from an origin stop to a destination stop.
#
# The two stop_times rows are the same trip, and the destination's sequence must
# be greater: that one condition is what rules out a bus going the other way.
# `o` is found through stop_times_stop_idx and `d` through the primary key, so
# this touches a few thousand rows however big the timetable is.
#
# Times are service day midnight plus seconds, which handles 25:30:00 on a trip
# from yesterday's service day. DISTINCT ON keeps one boarding and alighting pair
# per trip, the shortest door to door, because a bus passing three nearby stops is
# one option rather than three.
#
# Filtering here is on the schedule, which is a superset of what the live
# estimate allows; the final check against the live estimate is done afterwards.
DIRECT_RIDES_SQL = """
with origin as (
    select * from unnest($2::text[], $3::int[]) as o(stop_id, walk_s)
),
dest as (
    select * from unnest($4::text[], $5::int[]) as d(stop_id, walk_s)
),
days as (
    select day as service_date,
           (day::timestamp at time zone 'America/Los_Angeles') as midnight
    from unnest($6::date[]) as day
),
rides as (
    select sd.service_date, o.trip_id, t.route_id, t.trip_headsign,
           o.stop_id as board_stop, o.stop_sequence as board_seq,
           d.stop_id as alight_stop, d.stop_sequence as alight_seq,
           ow.walk_s as walk_to, dw.walk_s as walk_from,
           days.midnight + coalesce(o.departure_seconds, o.arrival_seconds)
                           * interval '1 second' as departs,
           days.midnight + coalesce(d.arrival_seconds, d.departure_seconds)
                           * interval '1 second' as arrives
    from stop_times o
    join origin ow on ow.stop_id = o.stop_id
    join stop_times d
      on d.feed_version = o.feed_version
     and d.trip_id = o.trip_id
     and d.stop_sequence > o.stop_sequence
    join dest dw on dw.stop_id = d.stop_id
    join trips t on t.feed_version = o.feed_version and t.trip_id = o.trip_id
    join service_dates sd
      on sd.feed_version = o.feed_version and sd.service_id = t.service_id
    join days on days.service_date = sd.service_date
    where o.feed_version = $1
      -- pickup_type and drop_off_type 1 mean no boarding or no alighting here.
      and o.pickup_type is distinct from 1
      and d.drop_off_type is distinct from 1
      and coalesce(o.departure_seconds, o.arrival_seconds) is not null
      and coalesce(d.arrival_seconds, d.departure_seconds) is not null
),
best as (
    select distinct on (service_date, trip_id) *
    from rides
    where departs >= $7::timestamptz + walk_to * interval '1 second'
      and departs <= $8::timestamptz
      and ($9::timestamptz is null
           or arrives + walk_from * interval '1 second' <= $9::timestamptz)
    order by service_date, trip_id,
             walk_to + extract(epoch from arrives - departs) + walk_from,
             board_stop, alight_stop
)
select best.*, r.route_short_name, r.route_type
from best
left join routes r on r.feed_version = $1 and r.route_id = best.route_id
order by case when $9::timestamptz is null then arrives end asc,
         case when $9::timestamptz is not null then departs end desc
limit $10
"""

# The newest MTS prediction for each (trip, stop) that a ride boards or alights
# at. A primary key lookup per key.
LATEST_PREDICTIONS_SQL = """
select distinct on (p.start_date, p.trip_id, p.stop_sequence)
       p.start_date, p.trip_id, p.stop_sequence, p.arrival_time, p.observed_at
from predictions p
join unnest($1::date[], $2::text[], $3::int[]) as k(start_date, trip_id, stop_sequence)
  on p.start_date = k.start_date
 and p.trip_id = k.trip_id
 and p.stop_sequence = k.stop_sequence
where p.arrival_time is not null
order by p.start_date, p.trip_id, p.stop_sequence, p.observed_at desc
"""

# Candidates fetched before the live check, more than are returned, because some
# will turn out unreachable once a bus is known to be running early.
TRIP_CANDIDATES = 40


# --- app ---------------------------------------------------------------------


def create_app(
    settings: Settings | None = None,
    pool: asyncpg.Pool | None = None,
    persist_cache: bool | None = None,
) -> FastAPI:
    """Build the app. An existing pool can be injected, which tests use.

    `persist_cache` stores the slow views in `api_cache` so a restart starts warm. It
    defaults to on when the app owns its pool (production) and off when a pool is
    injected, so one test's stored answers cannot reach the next.
    """
    resolved = settings or Settings.from_env()
    state: dict[str, Any] = {"pool": pool, "cache": _TtlCache()}
    persist = (pool is None) if persist_cache is None else persist_cache
    heavy = HeavyCache(lambda: state["pool"], ttl=HEAVY_TTL_SECONDS, persist=persist)

    @asynccontextmanager
    async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
        owns_pool = state["pool"] is None
        if owns_pool:
            state["pool"] = await create_pool(resolved)
        warmers = [
            asyncio.create_task(_keep_warm()),
            asyncio.create_task(_keep_heavy_warm()),
        ]
        try:
            yield
        finally:
            for warmer in warmers:
                warmer.cancel()
            await asyncio.gather(*warmers, return_exceptions=True)
            if owns_pool and state["pool"] is not None:
                await state["pool"].close()

    async def warm_once() -> int:
        """Request the page's default views through the app, so the cache holds them.

        Goes through the real endpoints, not a copy of their queries, so the cache
        keys are the ones a visitor produces and cannot drift from them. Each call
        has a time limit: these views are answered from the summary in milliseconds,
        and one that would fall back to the live scan is not worth running in the
        background. Returns how many views were warmed.
        """
        defaults = {"max_ping_gap": TIGHT_LABEL_SECONDS, "time_band": "all"}
        urls = [
            "/api/window",
            "/api/model-run",
            "/api/replay/trips",
            f"/api/headline?{_qs(defaults)}",
        ]
        for horizon in WARM_HORIZONS:
            params = _qs({**defaults, "horizon": horizon, "compare": "lgbm"})
            urls.append(f"/api/routes?{params}")
            urls.append(f"/api/error-distribution?{_qs({**defaults, 'horizon': horizon})}")
        warmed = 0
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://warm"
        ) as client:
            for url in urls:
                try:
                    response = await asyncio.wait_for(client.get(url), WARM_TIMEOUT_SECONDS)
                    warmed += response.status_code == 200
                except Exception:
                    log.warning("cache warm failed", extra={"url": url})
        return warmed

    async def warm_heavy() -> int:
        """Touch every slow view the page opens with, so each is held and fresh.

        A view with a value is returned at once, and a stale one starts its background
        refresh, so this is cheap when nothing is due. A view with no value anywhere
        is computed here, one at a time, which is the only time the scan runs inline.
        In the order a page open needs them: the map first.
        """
        views = [
            (f"stops:{STOPS_DEFAULT_LIMIT}", _load_stops_default, _model_list_codec(Stop)),
            ("quality", _load_quality, _model_codec(DataQuality)),
        ]
        warmed = 0
        for key, produce, codec in views:
            try:
                await heavy.get(key, produce, codec)
                warmed += 1
            except Exception:
                log.exception("heavy warm failed", extra={"key": key})
        return warmed

    async def _keep_heavy_warm() -> None:
        while True:
            try:
                await warm_heavy()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("heavy warm loop error")
            await asyncio.sleep(HEAVY_CHECK_SECONDS)

    async def _keep_warm() -> None:
        # Refresh a little before the entries expire, so a visitor never lands on a
        # cold one. Cheap by construction: see warm_once.
        while True:
            try:
                await warm_once()
            except asyncio.CancelledError:
                raise
            except Exception:
                log.exception("cache warm loop error")
            await asyncio.sleep(cache.ttl * 0.75)

    app = FastAPI(
        title="OnTime SD",
        description=(
            "Read-only API over the San Diego MTS arrival prediction results. "
            "Every comparison is computed over the window the model was tested on."
        ),
        version="0.1.0",
        lifespan=lifespan,
    )

    def db() -> asyncpg.Pool:
        if state["pool"] is None:
            raise HTTPException(503, "database pool not ready")
        return state["pool"]

    cache: _TtlCache = state["cache"]
    app.state.warm_once = warm_once
    app.state.warm_heavy = warm_heavy
    app.state.heavy = heavy

    async def _load_bias(horizon: int, max_ping_gap: int) -> dict[str, dict]:
        """Measured bias per stop-and-route and per route, in seconds.

        Read from tables the nightly pipeline builds (ADR-0065). Computing it here
        scanned all of prediction_errors, about five minutes on the host, so it was
        cancelled by the serving timeout every time. Empty tables mean no correction,
        and the arrivals still show MTS's own time.
        """
        pair_rows = await db().fetch(
            "select stop_id, route_id, n, bias from stop_route_bias "
            "where horizon_minutes = $1 and max_ping_gap = $2",
            horizon,
            max_ping_gap,
        )
        route_rows = await db().fetch(
            "select route_id, n, bias from route_bias "
            "where horizon_minutes = $1 and max_ping_gap = $2",
            horizon,
            max_ping_gap,
        )
        return {
            "stop_route": {
                (row["stop_id"], row["route_id"]): (row["n"], row["bias"]) for row in pair_rows
            },
            "route": {row["route_id"]: (row["n"], row["bias"]) for row in route_rows},
        }

    async def _load_early_tail(horizon: int, max_ping_gap: int) -> dict[str, tuple]:
        """Per route: (n, mean, p90) of MTS's signed error, in seconds.

        Positive error means the bus came before MTS said, so the 90th percentile
        is how early the early buses were. Route level rather than stop level,
        because a percentile needs far more observations than a mean to settle.
        Read from route_early_tail, built nightly (ADR-0065).
        """
        rows = await db().fetch(
            "select route_id, n, mean, p90 from route_early_tail "
            "where horizon_minutes = $1 and max_ping_gap = $2",
            horizon,
            max_ping_gap,
        )
        return {row["route_id"]: (row["n"], row["mean"], row["p90"]) for row in rows}

    async def _load_stops(limit: int) -> list[Stop]:
        rows = await db().fetch(
            """
            select a.stop_id,
                   max(s.stop_name)      as stop_name,
                   max(s.stop_lat)::float8 as lat,
                   max(s.stop_lon)::float8 as lon,
                   count(*)              as arrivals
            from arrivals a
            join stops s
              on s.feed_version = a.feed_version and s.stop_id = a.stop_id
            where s.stop_lat is not null and s.stop_lon is not null
            group by a.stop_id
            order by count(*) desc
            limit $1
            """,
            limit,
        )
        return [Stop(**dict(row)) for row in rows]

    async def _load_quality() -> DataQuality:
        coverage = await db().fetch(
            """
            with p as (
              select started_at as at,
                     lag(started_at) over (order by started_at) as prev
              from poll_log
              where status in ('ok', 'skipped_unchanged')
                and feed = 'vehicle_positions'),
            days as (
              -- Every day from the first poll to the last, so a day with no polls
              -- at all shows as lost instead of disappearing.
              select d::date as day,
                     greatest(d::date::timestamptz, lo) as opens,
                     least((d::date + 1)::timestamptz, hi) as closes
              from (select min(at) as lo, max(at) as hi from p) span,
                   generate_series(lo::date, hi::date, interval '1 day') d),
            lost as (
              -- A gap that crosses midnight is split between the days it covers.
              -- Charging all of it to the day it ended gave negative coverage.
              select day,
                     sum(extract(epoch from least(at, closes) - greatest(prev, opens)))
                       as seconds
              from days join p on p.prev < closes and p.at > opens
              where p.at - p.prev > interval '120 seconds'
              group by day),
            polls as (select at::date as day, count(*) as n from p group by 1)
            select day,
                   coalesce(n, 0)                                     as successful_polls,
                   (coalesce(seconds, 0) / 3600.0)::float8            as hours_lost,
                   (100.0 * (1 - coalesce(seconds, 0)
                    / nullif(extract(epoch from closes - opens), 0)))::float8
                                                                      as coverage_pct
            from days left join lost using (day) left join polls using (day)
            order by day
            """
        )
        bands = await db().fetch(
            """
            select case
                     when ping_gap_seconds is null then 'unknown'
                     when ping_gap_seconds <= 60 then 'tight (<=60s)'
                     when ping_gap_seconds <= 180 then 'ok (<=3min)'
                     when ping_gap_seconds <= 600 then 'loose (<=10min)'
                     else 'poor (>10min)'
                   end as band,
                   count(*) as n,
                   (100.0 * count(*) / sum(count(*)) over ())::float8 as pct
            from arrivals group by 1 order by 2 desc
            """
        )
        total = sum(row["n"] for row in bands)
        return DataQuality(
            coverage=[CoverageDay(**dict(row)) for row in coverage],
            label_bands=[LabelBand(**dict(row)) for row in bands],
            arrivals_total=total or 0,
            caveats=[],
        )

    async def _load_replay(limit: int, min_stops: int) -> list[ReplayTripSummary]:
        # replay_candidates holds every trip that meets the label and daylight
        # standard, built nightly (ADR-0065). The ranking stays here, in the order
        # the live query did it: rank each day's trips newest first, keep a bounded
        # pool per day so one busy day cannot crowd out the rest, and only then
        # drop the trips without enough MTS and LGBM coverage or without a trip row.
        rows = await db().fetch(
            """
            select start_date, trip_id, route_id, route_short_name, route_type,
                   headsign, started_at, ended_at, stops, pings
            from (
                select *, row_number() over (
                    partition by start_date order by ended_at desc
                ) as day_rank
                from replay_candidates
                where stops >= $2
            ) ranked
            where day_rank <= $1 * 3
              and covered >= 0.7 * stops
              and has_trip
            order by ended_at desc
            """,
            limit,
            min_stops,
        )
        # Dense pings make a smooth replay; sparse ones would teleport.
        dense = [row for row in rows if row["pings"] >= row["stops"]]
        # Round robin over days: everyone's newest trip, then everyone's second.
        # `rows` is newest first, so counting as we go gives each trip its rank
        # within its own day, among the trips that qualified.
        seen: dict[date, int] = {}
        ranked: list[tuple[int, Any]] = []
        for row in dense:
            seen[row["start_date"]] = seen.get(row["start_date"], 0) + 1
            ranked.append((seen[row["start_date"]], row))
        ranked.sort(key=lambda pair: (pair[0], -pair[1]["ended_at"].timestamp()))
        chosen = sorted(
            (row for _, row in ranked[:limit]), key=lambda r: r["ended_at"], reverse=True
        )
        return [ReplayTripSummary(**dict(row)) for row in chosen]

    async def _load_stops_default() -> list[Stop]:
        return await _load_stops(STOPS_DEFAULT_LIMIT)

    async def resolve_window() -> Window:
        """The window every comparison uses.

        Taken from the newest model run, because that is the only period where all
        four sources have predictions. Falling back to the full range of scored
        data would compare MTS over five days against the model over two.
        """
        row = await db().fetchrow(
            "select train_from, train_to, test_from, test_to from model_runs "
            "order by trained_at desc limit 1"
        )
        if row is not None:
            return Window(
                test_from=row["test_from"],
                test_to=row["test_to"],
                train_from=row["train_from"],
                train_to=row["train_to"],
                source_of_window="latest model run",
            )

        span = await db().fetchrow(
            "select min(start_date) as lo, max(start_date) as hi from prediction_errors"
        )
        if span is None or span["lo"] is None:
            today = date.today()
            return Window(test_from=today, test_to=today, source_of_window="no data")
        return Window(
            test_from=span["lo"],
            test_to=span["hi"],
            source_of_window="all scored data, no model run found",
        )

    @app.get("/healthz")
    async def healthz() -> dict[str, str]:
        try:
            await db().fetchval("select 1")
        except (asyncpg.PostgresError, OSError, HTTPException) as exc:
            raise HTTPException(503, f"database unavailable: {exc}") from exc
        return {"status": "ok"}

    @app.get("/api/window", response_model=Window)
    async def window() -> Window:
        return await cache.get("window", resolve_window)

    @app.get("/api/headline", response_model=Headline)
    async def headline(
        max_ping_gap: int = Query(
            TIGHT_LABEL_SECONDS,
            ge=30,
            le=3600,
            description="Widest GPS gap behind an arrival that still counts",
        ),
        time_band: str = Query("all", description="Time of day band, see TIME_BANDS"),
    ) -> Headline:
        validate_time_band(time_band)

        async def produce() -> Headline:
            win = await resolve_window()
            band_sql, band_args = time_band_clause(time_band, 4)

            # The precomputed path. It answers the common settings in milliseconds
            # where the query below sorts the whole window, and returns None for
            # anything it cannot answer exactly, so the fallback is always correct.
            # See ADR-0054.
            cells = await summarised_headline(
                db(), win.test_from, win.test_to, max_ping_gap, time_band
            )
            if cells is not None:
                return Headline(
                    window=win,
                    rows=[
                        SourceHorizon(
                            source=c.source,
                            horizon_minutes=c.horizon_minutes,
                            n=c.n,
                            mae_seconds=c.mae_seconds,
                            median_seconds=c.median_seconds,
                            p90_seconds=c.p90_seconds,
                            bias_seconds=c.bias_seconds,
                        )
                        for c in cells
                    ],
                    label_filter_seconds=max_ping_gap,
                    time_band=time_band,
                )

            # Matched population, for the reason ADR-0043 records: averaging each
            # source over its own rows is not a comparison. Our predictors only
            # score where an anchor existed, and the rows they decline are the
            # hard ones, so MTS gets charged for cases they never attempted.
            #
            # `present` makes this degrade correctly rather than needing a
            # special case. With only MTS loaded, one source is present, every
            # key has one source, and the restriction is a no-op. With all four
            # loaded it becomes the full intersection. Hardcoding 4 would have
            # emptied the page whenever a model had not been run yet, which is
            # exactly the state a fresh deployment is in.
            rows = await db().fetch(
                f"""
                with win as (
                    select * from scored_errors
                    where has_all_horizons
                      and ping_gap_seconds <= $3
                      and start_date between $1 and $2
                ),
                present as (select count(distinct source) as sources from win),
                matched as (
                    select start_date, trip_id, stop_sequence, horizon_minutes
                    from win
                    group by 1, 2, 3, 4
                    having count(distinct source) = (select sources from present)
                ),
                scoped as (
                    select * from win
                    join matched using (start_date, trip_id, stop_sequence, horizon_minutes)
                    where true {band_sql}
                )
                select source, horizon_minutes,
                       count(*)                                        as n,
                       avg(abs_error_seconds)::float8                  as mae_seconds,
                       (percentile_cont(0.5) within group
                        (order by abs_error_seconds))::float8           as median_seconds,
                       (percentile_cont(0.9) within group
                        (order by abs_error_seconds))::float8           as p90_seconds,
                       avg(error_seconds)::float8                      as bias_seconds
                from scoped
                group by source, horizon_minutes
                order by source, horizon_minutes
                """,
                win.test_from,
                win.test_to,
                max_ping_gap,
                *band_args,
            )
            return Headline(
                window=win,
                rows=[SourceHorizon(**dict(row)) for row in rows],
                label_filter_seconds=max_ping_gap,
                time_band=time_band,
            )

        # The key carries every parameter that changes the result. Without that,
        # moving a setting would return the previous setting's numbers for up to
        # a minute with nothing on screen saying so.
        return await cache.get(f"headline:{max_ping_gap}:{time_band}", produce)

    @app.get("/api/routes", response_model=list[RouteComparison])
    async def routes(
        horizon: int = Query(10, description="Horizon in minutes"),
        min_n: int = Query(100, description="Minimum pairs for a route to appear"),
        max_ping_gap: int = Query(TIGHT_LABEL_SECONDS, ge=30, le=3600),
        compare: str = Query("lgbm", description="Predictor to compare MTS against"),
        time_band: str = Query("all", description="Time of day band, see TIME_BANDS"),
    ) -> list[RouteComparison]:
        validate_source(compare)
        validate_time_band(time_band)

        async def produce() -> list[RouteComparison]:
            win = await resolve_window()

            # The precomputed path, as for the headline (ADR-0062). None means it
            # cannot answer exactly, and the live query below always can.
            cells = await summarised_routes(
                db(),
                win.test_from,
                win.test_to,
                horizon,
                max_ping_gap,
                min_n,
                compare,
                time_band,
            )
            if cells is not None:
                return [
                    RouteComparison(
                        route_id=c.route_id,
                        route_name=c.route_name,
                        n=c.n,
                        mts_mae_seconds=c.mts_mae_seconds,
                        model_mae_seconds=c.model_mae_seconds,
                        improvement_seconds=(
                            c.mts_mae_seconds - c.model_mae_seconds
                            if c.model_mae_seconds is not None
                            else None
                        ),
                    )
                    for c in cells
                ]

            band_sql, band_args = time_band_clause(time_band, 7)
            # Matched population, same reasoning as the headline and ADR-0043.
            # Per route this matters more, not less: a route where the model has
            # an anchor for only half the arrivals would otherwise be compared
            # against MTS scored on all of them, and the per route table is
            # exactly where someone looks to find where the model wins.
            rows = await db().fetch(
                f"""
                with win as (
                    select * from scored_errors
                    where horizon_minutes = $3
                      and has_all_horizons
                      and ping_gap_seconds <= $4
                      and start_date between $1 and $2
                      and route_id is not null
                ),
                present as (select count(distinct source) as sources from win),
                matched as (
                    select start_date, trip_id, stop_sequence, horizon_minutes
                    from win
                    group by 1, 2, 3, 4
                    having count(distinct source) = (select sources from present)
                ),
                scoped as (
                    select * from win
                    join matched using (start_date, trip_id, stop_sequence, horizon_minutes)
                    where true {band_sql}
                )
                select pe.route_id,
                       max(r.route_long_name)                             as route_name,
                       count(*) filter (where pe.source = 'mts')          as n,
                       (avg(pe.abs_error_seconds)
                        filter (where pe.source = 'mts'))::float8         as mts_mae_seconds,
                       (avg(pe.abs_error_seconds)
                        filter (where pe.source = $6))::float8            as model_mae_seconds
                from scoped pe
                left join routes r
                       on r.feed_version = pe.feed_version and r.route_id = pe.route_id
                group by pe.route_id
                having count(*) filter (where pe.source = 'mts') >= $5
                order by (avg(pe.abs_error_seconds) filter (where pe.source = 'mts')) desc
                """,
                win.test_from,
                win.test_to,
                horizon,
                max_ping_gap,
                min_n,
                compare,
                *band_args,
            )
            out = []
            for row in rows:
                mts = row["mts_mae_seconds"]
                model = row["model_mae_seconds"]
                out.append(
                    RouteComparison(
                        route_id=row["route_id"],
                        route_name=row["route_name"],
                        n=row["n"],
                        mts_mae_seconds=mts,
                        model_mae_seconds=model,
                        improvement_seconds=(mts - model) if model is not None else None,
                    )
                )
            return out

        return await cache.get(
            f"routes:{horizon}:{min_n}:{max_ping_gap}:{compare}:{time_band}", produce
        )

    @app.get("/api/error-distribution", response_model=list[DistributionBucket])
    async def error_distribution(
        horizon: int = Query(10, description="Horizon in minutes"),
        max_ping_gap: int = Query(TIGHT_LABEL_SECONDS, ge=30, le=3600),
        time_band: str = Query("all", description="Time of day band, see TIME_BANDS"),
    ) -> list[DistributionBucket]:
        validate_time_band(time_band)

        async def produce() -> list[DistributionBucket]:
            win = await resolve_window()

            summary = await summarised_distribution(
                db(), win.test_from, win.test_to, horizon, max_ping_gap, time_band
            )
            if summary is not None:
                return [
                    DistributionBucket(source=source, upper_bound_seconds=min(bucket, 10) * 60, n=n)
                    for source, bucket, n in summary
                ]

            band_sql, band_args = time_band_clause(time_band, 5)
            # Matched population, as for the headline (ADR-0043): a histogram of
            # MTS over more arrivals than the model is not a comparison.
            rows = await db().fetch(
                f"""
                with win as (
                    select * from scored_errors
                    where horizon_minutes = $3
                      and has_all_horizons
                      and ping_gap_seconds <= $4
                      and start_date between $1 and $2
                ),
                present as (select count(distinct source) as sources from win),
                matched as (
                    select start_date, trip_id, stop_sequence
                    from win
                    group by 1, 2, 3
                    having count(distinct source) = (select sources from present)
                )
                select source,
                       width_bucket(abs_error_seconds, 0, 600, 10) as bucket,
                       count(*) as n
                from win
                join matched using (start_date, trip_id, stop_sequence)
                where true {band_sql}
                group by source, bucket
                order by source, bucket
                """,
                win.test_from,
                win.test_to,
                horizon,
                max_ping_gap,
                *band_args,
            )
            return [
                DistributionBucket(
                    source=row["source"],
                    upper_bound_seconds=min(row["bucket"], 10) * 60,
                    n=row["n"],
                )
                for row in rows
            ]

        return await cache.get(f"dist:{horizon}:{max_ping_gap}:{time_band}", produce)

    @app.get("/api/data-quality", response_model=DataQuality)
    async def data_quality(
        max_ping_gap: int = Query(
            TIGHT_LABEL_SECONDS,
            ge=30,
            le=3600,
            description="The label quality filter the caller is applying elsewhere",
        ),
    ) -> DataQuality:
        # The scans are the same for every filter, so only the wording depends on it.
        data = await heavy.get("quality", _load_quality, _model_codec(DataQuality))
        return data.model_copy(
            update={
                "caveats": [
                    "A collector on AWS polls every 15 seconds. It ran on a laptop "
                    "at first, so the earliest days have gaps.",
                    "Arrival times are inferred from GPS by interpolation, so a wide "
                    "ping gap means a weaker label. The headline currently excludes "
                    f"arrivals with gaps over {max_ping_gap // 60} min "
                    f"{max_ping_gap % 60}s.",
                ]
            }
        )

    @app.get("/api/model-run", response_model=ModelRun | None)
    async def model_run() -> ModelRun | None:
        async def produce() -> ModelRun | None:
            row = await db().fetchrow(
                "select trained_at, train_from, train_to, test_from, test_to, "
                "train_rows, test_rows, features, notes "
                "from model_runs order by trained_at desc limit 1"
            )
            if row is None:
                return None

            features = row["features"]
            return ModelRun(
                trained_at=row["trained_at"],
                train_from=row["train_from"],
                train_to=row["train_to"],
                test_from=row["test_from"],
                test_to=row["test_to"],
                train_rows=row["train_rows"],
                test_rows=row["test_rows"],
                features=json.loads(features) if isinstance(features, str) else features,
                notes=row["notes"],
            )

        return await cache.get("model_run", produce)

    @app.get("/api/stops", response_model=list[Stop])
    async def stops(
        limit: int = Query(2000, le=5000, description="Maximum stops returned"),
    ) -> list[Stop]:
        return await heavy.get(
            f"stops:{limit}", lambda: _load_stops(limit), _model_list_codec(Stop)
        )

    # Declared before /api/stops/{stop_id}: FastAPI matches routes in order, so a
    # literal segment placed after the parameterised one is never reached and
    # "search" would be treated as a stop id.
    @app.get("/api/stops/search", response_model=list[StopSearchResult])
    async def stop_search(
        q: str = Query(..., min_length=2, description="Part of a stop name"),
        limit: int = Query(12, le=50),
    ) -> list[StopSearchResult]:
        """Find a stop by name. Busiest matches first, since those are the ones
        someone is most likely looking for."""
        rows = await db().fetch(
            """
            select a.stop_id,
                   max(s.stop_name)        as stop_name,
                   max(s.stop_lat)::float8 as lat,
                   max(s.stop_lon)::float8 as lon,
                   count(*)                as arrivals
            from arrivals a
            join stops s
              on s.feed_version = a.feed_version and s.stop_id = a.stop_id
            where s.stop_name ilike '%' || $1 || '%'
              and s.stop_lat is not null and s.stop_lon is not null
            group by a.stop_id
            order by count(*) desc
            limit $2
            """,
            q,
            limit,
        )
        return [StopSearchResult(**dict(row)) for row in rows]

    @app.get("/api/stops/{stop_id}", response_model=StopDetail)
    async def stop_detail(
        stop_id: str,
        horizon: int = Query(10, description="Horizon in minutes"),
        limit: int = Query(25, le=200),
        compare: str = Query("lgbm", description="Predictor to compare MTS against"),
    ) -> StopDetail:
        validate_source(compare)
        name = await db().fetchval("select max(stop_name) from stops where stop_id = $1", stop_id)
        rows = await db().fetch(
            """
            select pe.trip_id, pe.route_id, pe.stop_sequence, pe.arrived_at,
                   pe.horizon_minutes,
                   max(pe.predicted_arrival) filter (where pe.source = 'mts')
                                                          as mts_predicted,
                   max(pe.predicted_arrival) filter (where pe.source = $4)
                                                          as model_predicted,
                   max(pe.error_seconds) filter (where pe.source = 'mts')
                                                          as mts_error_seconds,
                   max(pe.error_seconds) filter (where pe.source = $4)
                                                          as model_error_seconds,
                   max(st.arrival_seconds)                as scheduled_seconds,
                   max(pe.start_date)                     as start_date
            from prediction_errors pe
            left join stop_times st
                   on st.feed_version = pe.feed_version
                  and st.trip_id = pe.trip_id
                  and st.stop_sequence = pe.stop_sequence
            where pe.stop_id = $1 and pe.horizon_minutes = $2
            group by pe.trip_id, pe.route_id, pe.stop_sequence, pe.arrived_at,
                     pe.horizon_minutes
            order by pe.arrived_at desc
            limit $3
            """,
            stop_id,
            horizon,
            limit,
            compare,
        )

        recent = []
        for row in rows:
            scheduled = None
            if row["scheduled_seconds"] is not None and row["start_date"] is not None:
                midnight = datetime.combine(
                    row["start_date"], datetime.min.time(), tzinfo=SERVICE_TZ
                )
                scheduled = midnight + timedelta(seconds=row["scheduled_seconds"])
            recent.append(
                StopArrival(
                    trip_id=row["trip_id"],
                    route_id=row["route_id"],
                    stop_sequence=row["stop_sequence"],
                    arrived_at=row["arrived_at"],
                    scheduled_at=scheduled,
                    horizon_minutes=row["horizon_minutes"],
                    mts_predicted=row["mts_predicted"],
                    model_predicted=row["model_predicted"],
                    mts_error_seconds=row["mts_error_seconds"],
                    model_error_seconds=row["model_error_seconds"],
                )
            )
        return StopDetail(stop_id=stop_id, stop_name=name, recent=recent)

    @app.get("/api/stops/{stop_id}/upcoming", response_model=StopUpcoming)
    async def stop_upcoming(
        stop_id: str,
        limit: int = Query(8, le=30, description="How many services to return"),
        horizon: int = Query(
            BIAS_HORIZON_MINUTES,
            description="Which horizon's measured bias drives the correction",
        ),
        min_sample: int = Query(
            MIN_STOP_ROUTE_SAMPLE,
            ge=1,
            le=5000,
            description="Arrivals required before a stop-and-route bias is used",
        ),
    ) -> StopUpcoming:
        """Live arrivals at a stop, with MTS's estimate and ours.

        Ours is the live GPS model's prediction (ADR-0069) when the live job has
        written one in the last LIVE_PREDICTION_SECONDS. Otherwise it is MTS's
        prediction less the bias measured for this stop and route in Phase 4, a
        statistical correction, not a model. `our_basis` says which, and the
        correction fields are filled either way so the evidence can be shown.
        No model runs in a request: the live job's rows are read as they are.
        """
        bias = await cache.get(
            f"bias:{horizon}:{TIGHT_LABEL_SECONDS}",
            lambda: _load_bias(horizon, TIGHT_LABEL_SECONDS),
        )
        stop_bias: dict[tuple[str, str], tuple[int, float]] = bias["stop_route"]
        route_bias: dict[str, tuple[int, float]] = bias["route"]

        info = await db().fetchrow(
            "select max(stop_name) as stop_name, max(stop_lat)::float8 as lat, "
            "max(stop_lon)::float8 as lon from stops where stop_id = $1",
            stop_id,
        )

        rows = await db().fetch(
            """
            select distinct on (p.trip_id, p.stop_sequence)
                   p.trip_id, p.stop_sequence, p.route_id,
                   p.arrival_time, p.observed_at,
                   r.route_short_name, r.route_type, t.trip_headsign,
                   l.predicted_arrival as gps_arrival
            from predictions p
            left join (
                select distinct on (trip_id) trip_id, trip_headsign, route_id
                from trips order by trip_id, feed_version
            ) t on t.trip_id = p.trip_id
            left join (
                select distinct on (route_id) route_id, route_short_name, route_type
                from routes order by route_id, feed_version
            ) r on r.route_id = coalesce(p.route_id, t.route_id)
            left join live_predictions l
                   on l.start_date = p.start_date and l.trip_id = p.trip_id
                  and l.stop_sequence = p.stop_sequence and l.predicted_at > $2
            where p.stop_id = $1
              and p.arrival_time is not null
              and p.arrival_time > now()
            order by p.trip_id, p.stop_sequence, p.observed_at desc
            """,
            stop_id,
            datetime.now(tz=UTC) - timedelta(seconds=LIVE_PREDICTION_SECONDS),
        )

        arrivals: list[UpcomingArrival] = []
        for row in rows:
            route_id = row["route_id"]
            pair = stop_bias.get((stop_id, route_id)) if route_id else None
            single = route_bias.get(route_id) if route_id else None

            chosen, basis, sample = choose_bias(
                pair[0] if pair else None,
                pair[1] if pair else None,
                single[0] if single else None,
                single[1] if single else None,
                min_stop_route=min_sample,
                # The route level threshold scales with the stop level one, so a
                # viewer loosening the evidence requirement loosens both.
                min_route=max(min_sample * 3, 1),
            )

            corrected = (
                row["arrival_time"] - timedelta(seconds=chosen) if chosen is not None else None
            )
            if row["gps_arrival"] is not None:
                our_arrival, our_basis = row["gps_arrival"], "gps"
            elif corrected is not None:
                our_arrival, our_basis = corrected, "corrected"
            else:
                our_arrival, our_basis = None, None
            arrivals.append(
                UpcomingArrival(
                    trip_id=row["trip_id"],
                    route_id=route_id,
                    route_short_name=row["route_short_name"],
                    route_type=row["route_type"],
                    headsign=row["trip_headsign"],
                    stop_sequence=row["stop_sequence"],
                    mts_arrival=row["arrival_time"],
                    predicted_at=row["observed_at"],
                    corrected_arrival=corrected,
                    correction_seconds=-chosen if chosen is not None else None,
                    correction_basis=basis,
                    correction_sample=sample,
                    our_arrival=our_arrival,
                    our_basis=our_basis,
                )
            )

        arrivals.sort(key=lambda a: a.mts_arrival)
        return StopUpcoming(
            stop_id=stop_id,
            stop_name=info["stop_name"] if info else None,
            lat=info["lat"] if info else None,
            lon=info["lon"] if info else None,
            arrivals=arrivals[:limit],
            as_of=datetime.now(tz=UTC),
        )

    @app.get("/api/trip-plan", response_model=TripPlan)
    async def plan_trip(
        from_lat: float = Query(..., ge=-90, le=90),
        from_lon: float = Query(..., ge=-180, le=180),
        to_lat: float = Query(..., ge=-90, le=90),
        to_lon: float = Query(..., ge=-180, le=180),
        # Annotated rather than a Query default: a datetime default is not one ruff
        # can prove immutable, and this form is FastAPI's recommended one anyway.
        arrive_by: Annotated[
            datetime | None,
            Query(description="Arrive at the destination by this time. Omit to leave now."),
        ] = None,
        max_walk_m: int = Query(tp.DEFAULT_MAX_WALK_M, ge=100, le=tp.MAX_WALK_M_LIMIT),
        limit: int = Query(3, ge=1, le=10),
    ) -> TripPlan:
        """Which stop to walk to, which bus to take, and when to be at the stop.

        Direct rides only. "Be at the stop by" is the departure estimate minus a
        margin from the route's measured early tail, see ADR-0053.
        """
        now = datetime.now(tz=UTC)
        if arrive_by is not None:
            if arrive_by.tzinfo is None:
                arrive_by = arrive_by.replace(tzinfo=SERVICE_TZ)
            if arrive_by <= now:
                raise HTTPException(422, "arrive_by is in the past")
            if arrive_by > now + timedelta(hours=24):
                raise HTTPException(422, "arrive_by must be within the next 24 hours")

        def empty(message: str, origin_n: int = 0, dest_n: int = 0) -> TripPlan:
            return TripPlan(
                mode="arrive_by" if arrive_by else "leave_now",
                arrive_by=arrive_by,
                origin_stops=origin_n,
                destination_stops=dest_n,
                options=[],
                message=message,
                as_of=now,
            )

        local_today = now.astimezone(SERVICE_TZ).date()
        feed_version = await db().fetchval(CURRENT_FEED_SQL, local_today)
        if feed_version is None:
            return empty("No schedule is loaded for today.")

        async def near(lat: float, lon: float) -> list[tp.NearbyStop]:
            lat_lo, lat_hi, lon_lo, lon_hi = tp.bounding_box(lat, lon, max_walk_m)
            rows = await db().fetch(NEARBY_STOPS_SQL, feed_version, lat_lo, lat_hi, lon_lo, lon_hi)
            candidates = [(r["stop_id"], r["stop_name"], r["lat"], r["lon"]) for r in rows]
            return tp.nearest_stops(lat, lon, candidates, max_walk_m)

        origin = await near(from_lat, from_lon)
        dest = await near(to_lat, to_lon)
        if not origin:
            return empty(f"No stop within {max_walk_m} m of your start.", 0, len(dest))
        if not dest:
            return empty(f"No stop within {max_walk_m} m of your destination.", len(origin), 0)

        # Yesterday is included because a trip on yesterday's service day can still
        # be running after midnight, with times past 24:00:00.
        if arrive_by is None:
            earliest, latest_departure = now, now + tp.LEAVE_NOW_WINDOW
        else:
            earliest = max(now, arrive_by - tp.ARRIVE_BY_WINDOW)
            latest_departure = arrive_by
        last_day = latest_departure.astimezone(SERVICE_TZ).date()
        days = sorted({local_today - timedelta(days=1), local_today, last_day})

        rides = await db().fetch(
            DIRECT_RIDES_SQL,
            feed_version,
            [s.stop_id for s in origin],
            [s.walk_seconds for s in origin],
            [s.stop_id for s in dest],
            [s.walk_seconds for s in dest],
            days,
            earliest,
            latest_departure,
            arrive_by,
            TRIP_CANDIDATES,
        )
        if not rides:
            return empty(
                f"No direct ride between stops within {max_walk_m} m of each end "
                + ("in the next 90 minutes." if arrive_by is None else "that arrives in time."),
                len(origin),
                len(dest),
            )

        keys = [(r["service_date"], r["trip_id"], r["board_seq"]) for r in rides] + [
            (r["service_date"], r["trip_id"], r["alight_seq"]) for r in rides
        ]
        live_rows = await db().fetch(
            LATEST_PREDICTIONS_SQL,
            [k[0] for k in keys],
            [k[1] for k in keys],
            [k[2] for k in keys],
        )
        live = {
            (r["start_date"], r["trip_id"], r["stop_sequence"]): r["arrival_time"]
            for r in live_rows
            if r["observed_at"] >= now - tp.LIVE_PREDICTION_MAX_AGE
        }

        bias = await cache.get(
            f"bias:{BIAS_HORIZON_MINUTES}:{TIGHT_LABEL_SECONDS}",
            lambda: _load_bias(BIAS_HORIZON_MINUTES, TIGHT_LABEL_SECONDS),
        )
        tails = await cache.get(
            f"early_tail:{BIAS_HORIZON_MINUTES}:{TIGHT_LABEL_SECONDS}",
            lambda: _load_early_tail(BIAS_HORIZON_MINUTES, TIGHT_LABEL_SECONDS),
        )

        def estimate(route_id: str | None, stop_id: str, mts: datetime | None, scheduled):
            """Our corrected time if there is evidence for one, else MTS, else schedule."""
            if mts is None:
                return scheduled, tp.BASIS_SCHEDULED
            pair = bias["stop_route"].get((stop_id, route_id)) if route_id else None
            single = bias["route"].get(route_id) if route_id else None
            chosen, _basis, _n = choose_bias(
                pair[0] if pair else None,
                pair[1] if pair else None,
                single[0] if single else None,
                single[1] if single else None,
            )
            if chosen is None:
                return mts, tp.BASIS_MTS
            return mts - timedelta(seconds=chosen), tp.BASIS_CORRECTED

        stops_by_id = {s.stop_id: s for s in origin + dest}
        candidates: list[tuple[tuple, TripOption]] = []
        for r in rides:
            route_id = r["route_id"]
            departs, basis = estimate(
                route_id,
                r["board_stop"],
                live.get((r["service_date"], r["trip_id"], r["board_seq"])),
                r["departs"],
            )
            arrives, arrive_basis = estimate(
                route_id,
                r["alight_stop"],
                live.get((r["service_date"], r["trip_id"], r["alight_seq"])),
                r["arrives"],
            )
            if arrive_basis == tp.BASIS_SCHEDULED and basis != tp.BASIS_SCHEDULED:
                # A bus running late where you board is late where you get off.
                # Without this, arrive by would trust a timetable the bus has
                # already fallen behind.
                arrives = r["arrives"] + (departs - r["departs"])
            margin, margin_basis = tp.choose_margin(
                basis, tails.get(route_id) if route_id else None, MIN_ROUTE_SAMPLE
            )
            t = tp.timing(departs, arrives, margin, r["walk_to"], r["walk_from"])
            if not tp.is_feasible(t, now, arrive_by):
                continue
            board, alight = stops_by_id[r["board_stop"]], stops_by_id[r["alight_stop"]]
            option = TripOption(
                trip_id=r["trip_id"],
                route_id=route_id,
                route_short_name=r["route_short_name"],
                route_type=r["route_type"],
                headsign=r["trip_headsign"],
                board=TripStop(
                    stop_id=board.stop_id, stop_name=board.stop_name, lat=board.lat, lon=board.lon
                ),
                alight=TripStop(
                    stop_id=alight.stop_id,
                    stop_name=alight.stop_name,
                    lat=alight.lat,
                    lon=alight.lon,
                ),
                stops_ridden=r["alight_seq"] - r["board_seq"],
                walk_to_stop_seconds=r["walk_to"],
                walk_from_stop_seconds=r["walk_from"],
                leave_by=t.leave_by,
                be_at_stop_by=t.be_at_stop_by,
                departs_at=t.departs_at,
                departure_basis=basis,
                scheduled_departure=r["departs"],
                margin_seconds=margin,
                margin_basis=margin_basis,
                arrives_at=t.arrives_at,
                arrive_at_destination=t.arrive_at_destination,
            )
            candidates.append((tp.rank_key(t, arrive_by), option))

        if not candidates:
            return empty(
                "Every direct ride found is already out of reach once live times "
                "and the safety margin are counted.",
                len(origin),
                len(dest),
            )
        candidates.sort(key=lambda c: c[0])
        return TripPlan(
            mode="arrive_by" if arrive_by else "leave_now",
            arrive_by=arrive_by,
            origin_stops=len(origin),
            destination_stops=len(dest),
            options=[option for _, option in candidates[:limit]],
            message=None,
            as_of=now,
        )

    @app.get("/api/vehicles", response_model=list[Vehicle])
    async def vehicles(
        max_age_minutes: int = Query(15, description="Ignore stale positions"),
    ) -> list[Vehicle]:
        rows = await db().fetch(
            """
            select v.vehicle_id, v.route_id, v.trip_id,
                   v.lat::float8 as lat, v.lon::float8 as lon, v.ts,
                   r.route_short_name,
                   r.route_type
            from (
                select distinct on (vehicle_id)
                       vehicle_id, route_id, trip_id, feed_version_hint, lat, lon, ts
                from (
                    select vehicle_id, route_id, trip_id, null::text as feed_version_hint,
                           lat, lon, ts
                    from vehicle_positions
                    where ts > now() - ($1 * interval '1 minute')
                      and lat is not null and lon is not null
                ) recent
                order by vehicle_id, ts desc
            ) v
            left join (
                select distinct on (route_id) route_id, route_short_name, route_type
                from routes order by route_id, feed_version
            ) r on r.route_id = v.route_id
            """,
            max_age_minutes,
        )
        return [Vehicle(**dict(row)) for row in rows]

    @app.get("/api/live/trips/{trip_id}", response_model=LiveTrip)
    async def live_trip(trip_id: str) -> LiveTrip:
        """A running trip: where its bus has been, and when each stop is expected."""
        now = datetime.now(tz=UTC)
        today = now.astimezone(SERVICE_TZ).date()
        # A trip that runs past midnight still belongs to yesterday's service day.
        days = [today - timedelta(days=1), today]

        head = await db().fetchrow(
            """
            select t.feed_version, t.route_id, t.shape_id, t.trip_headsign as headsign,
                   r.route_short_name, r.route_type
            from trips t
            join feed_versions f on f.feed_version = t.feed_version
            left join routes r on r.feed_version = t.feed_version
                              and r.route_id = t.route_id
            where t.trip_id = $1 and f.loaded_at is not null
            order by f.loaded_at desc
            limit 1
            """,
            trip_id,
        )
        if head is None:
            raise HTTPException(404, f"unknown trip {trip_id}")

        newest = await db().fetchrow(
            """
            select start_date, vehicle_id from vehicle_positions
            where start_date = any($1::date[]) and trip_id = $2
              and ts > $3 and lat is not null and lon is not null
            order by ts desc
            limit 1
            """,
            days,
            trip_id,
            now - timedelta(minutes=LIVE_POSITION_MINUTES),
        )
        ping_rows: list[asyncpg.Record] = []
        if newest is not None:
            start_date = newest["start_date"]
            # One vehicle only: a swapped bus would draw a jump across town.
            ping_rows = await db().fetch(
                """
                select ts, lat::float8 as lat, lon::float8 as lon
                from vehicle_positions
                where start_date = $1 and trip_id = $2 and vehicle_id = $3
                  and lat is not null and lon is not null
                order by ts
                """,
                start_date,
                trip_id,
                newest["vehicle_id"],
            )
        else:
            # Not on the road yet. MTS may still have predicted it.
            start_date = await db().fetchval(
                """
                select start_date from predictions
                where start_date = any($1::date[]) and trip_id = $2
                order by observed_at desc
                limit 1
                """,
                days,
                trip_id,
            )

        stop_rows = await db().fetch(
            """
            select st.stop_sequence, st.stop_id, s.stop_name,
                   s.stop_lat::float8 as lat, s.stop_lon::float8 as lon,
                   m.arrival_time as mts_arrival, l.predicted_arrival as gps_arrival
            from stop_times st
            join stops s on s.feed_version = st.feed_version and s.stop_id = st.stop_id
            left join lateral (
                select p.arrival_time from predictions p
                where p.start_date = $3 and p.trip_id = st.trip_id
                  and p.stop_sequence = st.stop_sequence and p.arrival_time is not null
                order by p.observed_at desc
                limit 1
            ) m on true
            left join live_predictions l
                   on l.start_date = $3 and l.trip_id = st.trip_id
                  and l.stop_sequence = st.stop_sequence and l.predicted_at > $4
            where st.feed_version = $1 and st.trip_id = $2
            order by st.stop_sequence
            """,
            head["feed_version"],
            trip_id,
            start_date,
            now - timedelta(seconds=LIVE_PREDICTION_SECONDS),
        )
        shape_rows = await db().fetch(
            """
            select shape_pt_lat::float8 as lat, shape_pt_lon::float8 as lon
            from shapes
            where feed_version = $1 and shape_id = $2
            order by shape_pt_sequence
            """,
            head["feed_version"],
            head["shape_id"],
        )

        bias = await cache.get(
            f"bias:{BIAS_HORIZON_MINUTES}:{TIGHT_LABEL_SECONDS}",
            lambda: _load_bias(BIAS_HORIZON_MINUTES, TIGHT_LABEL_SECONDS),
        )
        route_id = head["route_id"]
        single = bias["route"].get(route_id)

        def ours(row: asyncpg.Record) -> tuple[datetime | None, str | None]:
            if row["gps_arrival"] is not None:
                return row["gps_arrival"], "gps"
            if row["mts_arrival"] is None:
                return None, None
            pair = bias["stop_route"].get((row["stop_id"], route_id))
            chosen, _, _ = choose_bias(
                pair[0] if pair else None,
                pair[1] if pair else None,
                single[0] if single else None,
                single[1] if single else None,
                min_stop_route=MIN_STOP_ROUTE_SAMPLE,
                min_route=MIN_STOP_ROUTE_SAMPLE * 3,
            )
            if chosen is None:
                return None, None
            return row["mts_arrival"] - timedelta(seconds=chosen), "corrected"

        stops = []
        for row in stop_rows:
            our_arrival, basis = ours(row)
            stops.append(
                LiveStop(
                    stop_sequence=row["stop_sequence"],
                    stop_id=row["stop_id"],
                    stop_name=row["stop_name"],
                    lat=row["lat"],
                    lon=row["lon"],
                    mts_arrival=row["mts_arrival"],
                    our_arrival=our_arrival,
                    our_basis=basis,
                )
            )

        return LiveTrip(
            trip_id=trip_id,
            start_date=start_date,
            route_id=route_id,
            route_short_name=head["route_short_name"],
            route_type=head["route_type"],
            headsign=head["headsign"],
            shape=[ShapePoint(**dict(row)) for row in shape_rows],
            stops=stops,
            pings=[LivePing(**dict(row)) for row in ping_rows],
            as_of=now,
        )

    @app.get("/api/routes/{route_id}/shape", response_model=RouteShape)
    async def route_shape(route_id: str) -> RouteShape:
        """One route's geometry only. All shapes together is 192k points."""
        rows = await db().fetch(
            """
            with chosen as (
                select t.shape_id
                from trips t
                where t.route_id = $1 and t.shape_id is not null
                group by t.shape_id
                order by count(*) desc
                limit 1
            )
            select s.shape_pt_lat::float8 as lat, s.shape_pt_lon::float8 as lon
            from shapes s
            join chosen on chosen.shape_id = s.shape_id
            order by s.shape_pt_sequence
            """,
            route_id,
        )
        if not rows:
            raise HTTPException(404, f"no shape for route {route_id}")
        return RouteShape(route_id=route_id, points=[ShapePoint(**dict(row)) for row in rows])

    @app.get("/api/replay/trips", response_model=list[ReplayTripSummary])
    async def replay_trips(
        limit: int = Query(30, ge=1, le=100),
        min_stops: int = Query(10, ge=2),
    ) -> list[ReplayTripSummary]:
        """Trips worth replaying: every stop observed within the label standard.

        A trip qualifies only if all of its inferred arrivals have a ping gap at or
        under TIGHT_LABEL_SECONDS, the same filter the headline uses. A replay of a
        trip with interpolated guesses would show the viewer an arrival time we do
        not trust.

        It also has to be a good demo of the metric: it ran in daylight service
        hours, and at least 70% of its stops have both an MTS and an LGBM prediction
        made 5 minutes out, so the replay can show the two against what happened.

        The list is spread across days. Taking simply the newest trips fills it
        from the latest day alone, which hides that the model was scored over a
        week, so each day contributes in turn (its newest trip, then its second
        newest) until the limit, and the result is shown newest first.
        """
        return await cache.get(
            f"replay:{limit}:{min_stops}", lambda: _load_replay(limit, min_stops)
        )

    @app.get("/api/replay/trips/{start_date}/{trip_id}", response_model=ReplayTrip)
    async def replay_trip(start_date: date, trip_id: str) -> ReplayTrip:
        horizon = 5
        head = await db().fetchrow(
            """
            select a.feed_version, t.route_id, t.shape_id, t.trip_headsign as headsign,
                   r.route_short_name, r.route_type
            from arrivals a
            join trips t on t.feed_version = a.feed_version and t.trip_id = a.trip_id
            left join routes r on r.feed_version = a.feed_version
                              and r.route_id = t.route_id
            where a.start_date = $1 and a.trip_id = $2
            limit 1
            """,
            start_date,
            trip_id,
        )
        if head is None:
            raise HTTPException(404, f"no arrivals for trip {trip_id} on {start_date}")

        stop_rows = await db().fetch(
            """
            select a.stop_sequence, a.stop_id, s.stop_name,
                   s.stop_lat::float8 as lat, s.stop_lon::float8 as lon,
                   a.arrived_at,
                   m.predicted_arrival as mts_at, m.error_seconds as mts_error,
                   l.predicted_arrival as lgbm_at, l.error_seconds as lgbm_error
            from arrivals a
            join stops s on s.feed_version = a.feed_version and s.stop_id = a.stop_id
            left join prediction_errors m
                   on m.start_date = a.start_date and m.trip_id = a.trip_id
                  and m.stop_sequence = a.stop_sequence
                  and m.horizon_minutes = $3 and m.source = 'mts'
            left join prediction_errors l
                   on l.start_date = a.start_date and l.trip_id = a.trip_id
                  and l.stop_sequence = a.stop_sequence
                  and l.horizon_minutes = $3 and l.source = 'lgbm'
            where a.start_date = $1 and a.trip_id = $2
            order by a.stop_sequence
            """,
            start_date,
            trip_id,
            horizon,
        )
        ping_rows = await db().fetch(
            """
            select ts, lat::float8 as lat, lon::float8 as lon,
                   bearing::float8 as bearing, speed::float8 as speed
            from vehicle_positions
            where start_date = $1 and trip_id = $2
              and lat is not null and lon is not null
            order by ts
            """,
            start_date,
            trip_id,
        )
        shape_rows = (
            await db().fetch(
                """
                select shape_pt_lat::float8 as lat, shape_pt_lon::float8 as lon
                from shapes
                where feed_version = $1 and shape_id = $2
                order by shape_pt_sequence
                """,
                head["feed_version"],
                head["shape_id"],
            )
            if head["shape_id"]
            else []
        )

        stops = [
            ReplayStop(
                stop_sequence=row["stop_sequence"],
                stop_id=row["stop_id"],
                stop_name=row["stop_name"],
                lat=row["lat"],
                lon=row["lon"],
                arrived_at=row["arrived_at"],
                mts=(
                    ReplayEta(predicted_arrival=row["mts_at"], error_seconds=row["mts_error"])
                    if row["mts_at"] is not None
                    else None
                ),
                lgbm=(
                    ReplayEta(predicted_arrival=row["lgbm_at"], error_seconds=row["lgbm_error"])
                    if row["lgbm_at"] is not None
                    else None
                ),
            )
            for row in stop_rows
        ]
        summary = ReplayTripSummary(
            start_date=start_date,
            trip_id=trip_id,
            route_id=head["route_id"],
            route_short_name=head["route_short_name"],
            route_type=head["route_type"],
            headsign=head["headsign"],
            started_at=stops[0].arrived_at,
            ended_at=stops[-1].arrived_at,
            stops=len(stops),
            pings=len(ping_rows),
        )
        return ReplayTrip(
            summary=summary,
            shape=[ShapePoint(**dict(row)) for row in shape_rows],
            stops=stops,
            pings=[ReplayPing(**dict(row)) for row in ping_rows],
            eta_horizon_minutes=horizon,
        )

    return app


def main() -> None:
    """Entry point for `make api`."""
    import uvicorn

    from ontime_sd.logging_setup import configure_logging

    settings = Settings.from_env()
    configure_logging(settings.log_level)
    uvicorn.run(create_app(settings), host="127.0.0.1", port=8000, log_config=None)
