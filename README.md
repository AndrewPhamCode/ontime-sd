# OnTime SD

**[Live site](https://d2ns6eg1tprflb.cloudfront.net)** · [Design decisions](DESIGN.md) · [Runbook](RUNBOOK.md)

[![CI](https://github.com/AndrewPhamCode/ontime-sd/actions/workflows/ci.yml/badge.svg)](https://github.com/AndrewPhamCode/ontime-sd/actions/workflows/ci.yml)
[![Deploy](https://github.com/AndrewPhamCode/ontime-sd/actions/workflows/deploy.yml/badge.svg)](https://github.com/AndrewPhamCode/ontime-sd/actions/workflows/deploy.yml)

Real-time arrival predictions for San Diego MTS buses and trolleys, built to beat
the agency's own ETAs.

The live site runs on an EC2 instance that collects the GTFS-Realtime feed around
the clock, with the React front end served by CloudFront from S3 and the API
proxied through the same distribution, so there is one origin and no CORS. All of
it is described in [infra/](infra/) as Terraform.

## The metric

One number decides whether this project worked: **mean absolute error of arrival
predictions, ours against MTS's official predictions**, broken down by how far
ahead the prediction was made (1, 5, 10, and 20 minutes out).

**The baseline now exists.** Measured over five service days, on 198,878 arrivals
reconstructed from GPS, MTS's own predictions have a mean absolute error of:

| Horizon | MAE | p90 |
| --- | --- | --- |
| 1 minute | **0.90 min** | 1.65 min |
| 5 minutes | **1.36 min** | 2.80 min |
| 10 minutes | **1.70 min** | 3.60 min |
| 20 minutes | **2.23 min** | 4.85 min |

That is the number to beat.

**It is now beaten at three of the four horizons.** Scored on identical rows over
a time based split, training on 2026-09-28 to 09-30 and testing on 10-01 to 10-02:

| Horizon | MTS | MTS, same post-processing | **Ours** | p90, MTS vs ours | n |
| --- | --- | --- | --- | --- | --- |
| 1 minute | 0.92 | 0.77 | **0.66** | 1.67 vs **1.10** | 49,537 |
| 5 minutes | 1.37 | 1.34 | **1.25** | 2.85 vs **2.73** | 47,753 |
| 10 minutes | 1.68 | 1.68 | **1.66** | 3.78 vs **3.50** | 45,274 |
| 20 minutes | **2.16** | **2.16** | 2.22 | 5.08 vs **4.73** | 39,115 |

Three things about that table are deliberate, because each one is a way the
comparison could have been quietly rigged:

- **Identical rows.** The model only produces a prediction where it has an anchor,
  which is 77% of rows at the twenty minute horizon, and the rows it declines are
  the hard ones near the start of a trip. Averaging MTS over all rows while
  averaging the model over its own subset made the model look ahead at 10 and 20
  minutes when on equal rows it was behind. See ADR-0043.
- **The same post-processing on both sides.** Most of the model's gain comes from
  refusing to predict an arrival in the past, which is knowably wrong when the
  prediction is made. MTS's published predictions land in the past 15.5% of the
  time at one minute out, so the third column applies the identical correction to
  them. Against their raw output the claim would be 28%; against like-for-like it
  is 14%. Both are stated. See ADR-0044.
- **Twenty minutes is a loss, and is reported as one.** Closing it needs the live
  vehicle position the agency has and this model is denied.

The features that were *expected* to win contributed nothing, and ADR-0045 records
that too: route level recent delay carries 0.12% of the model's gain and the
training-range fix about 0.05 minutes. One feature, the sum of per-segment
historical means, carries 90.5%.

Read these as a preliminary sample rather than a published statistic. They come
from five days at 35 to 70% collection coverage, there is no weekend data, and
error at short horizons is partly this project's own GPS gaps rather than MTS's.
All of that is quantified in [DESIGN.md](DESIGN.md) ADR-0037 rather than hidden.

Being specific about what is unproven matters more here than a good demo. A
prediction system that cannot state its error honestly is not a prediction system.

### A bug found from a replay, and what fixing it did

A replay of route 235 showed us off by exactly 5.00 minutes while MTS was off by
1.43. The bus had reached its first stop 39 minutes early and waited out its
layover, and the model read that as a bus running far ahead of schedule. The fix
holds a bus at its first stop until its scheduled time, using only the published
schedule (ADR-0059). One run per week, no tuning, MAE in seconds, same rows:

| Test week | Horizon | Before | After | MTS |
| --- | --- | --- | --- | --- |
| Nov 9 to 15 | 20 min | 119 | **109.4** | 131.9 |
| Nov 16 to 22 | 20 min | 119 | **109.2** | 130.5 |
| Nov 30 to Dec 6 | 20 min | 123.6 | **116.5** | not recomputed |

It is a 7 to 10 second gain at 20 minutes, 2 to 3 seconds at 10, about 1 at 5, and
nothing at 1 minute. The "before" column is kept as the baseline. The fix did not
touch the rows where the model predicts "arriving now": about 10% of predictions at
one minute are still pinned there, and that is the next thing to investigate.

### More history helps, a little

The weekly model now trains on everything collected, with older days counting for
less (half-life 28 days, capped at 10 million training rows), instead of only the
7 days before the test week (ADR-0061). The rule was written down before the test.
MAE in seconds, 7 day baseline then expanding, same rows:

| Test week | 5 min | 10 min | 20 min |
| --- | --- | --- | --- |
| Nov 9 to 15 | 59.5, **58.6** | 80.4, **79.0** | 109.4, **107.4** |
| Nov 16 to 22 | 61.0, **60.4** | 81.6, **80.3** | 109.2, **107.4** |
| Nov 23 to 29 | 58.8, **57.7** | 78.3, **76.4** | 104.9, **101.4** |

Lower in all 12 cells, but small, and it grows with the history behind the week
(3.5 seconds at 20 minutes in the last week). Three weeks cannot say what months of
history do. The 7 day numbers are kept as the baseline.

## Status

| Phase | State | Needs the API key |
| --- | --- | --- |
| 1. Realtime collector | **Done**, running | No, built against a mock feed |
| 2. Static GTFS loader | **Done**, real feed loaded | No, the schedule is a public download |
| 3. Arrival inference | **Done**, 613k arrivals | Needs real GPS, mock is too clean |
| 4. Baseline evaluation | **Done**, number measured | This is where the metric comes from |
| 5. Model | **Pipeline done**, at parity | Needs weeks of real history to improve |
| 6. API and map | Not started | Yes |
| 7. Production deploy | Not started | Yes |

The collector runs continuously because the model needs weeks of history and
history cannot be backfilled. Realtime data not captured is gone.

## How it works

```
  MTS GTFS-Realtime                      MTS static GTFS
  (vehicle positions,                    (schedule, stops,
   trip updates)                          shapes, calendar)
         |                                       |
         | every 30s, two independent            | weekly, one transaction
         | async tasks, jittered backoff         | 1.62M rows via COPY
         v                                       v
  +--------------------------------------------------------+
  |                      Postgres 16                       |
  |                                                        |
  |  vehicle_positions   lossless GPS pings                |
  |  predictions         MTS ETAs, change-only storage     |
  |  poll_log            every poll attempt, incl. skips   |
  |  stop_times/shapes   schedule, keyed by feed_version   |
  |  service_dates       which services run on which day   |
  +--------------------------------------------------------+
         |
         v
  Phase 3: snap GPS to route shape, interpolate stop crossings
  Phase 4: compare MTS predictions to what actually happened  <- the metric
  Phase 5: model that beats it
```

Two things in that diagram are load bearing and worth explaining.

**Change-only prediction storage.** MTS republishes its predictions for every
upcoming stop of every active trip every 30 seconds. Storing all of them would be
tens of millions of near identical rows per day. Instead the collector keeps the
last written prediction per `(start_date, trip_id, stop_sequence)` in memory and
writes only when it moves by 30 seconds or more. Observed in practice: consecutive
polls writing 244, then 167, then 15, then 3 rows as the cache warms.

**`poll_log` records every attempt, including the skips and failures.** Without
the successes there is no denominator, so collection coverage and feed failure rate
would both be uncomputable. This is how a feed outage is told apart from a
collector outage.

## Quickstart

Requires Docker Desktop, [uv](https://docs.astral.sh/uv/), and Python 3.11+.

```bash
cp .env.example .env      # the API key stays here, never committed
make install              # sync the virtualenv
make up                   # Postgres 16 in Docker, on host port 5433
make migrate              # apply the schema
make test                 # 287 tests against a real Postgres

make load-gtfs            # load the real MTS schedule, ~17s for 1.6M rows

make mock                 # terminal 2: fake moving buses in GTFS-RT format
make run                  # terminal 3: the collector
make health               # is it healthy
make coverage             # what the data says actually happened
```

`make help` lists everything. Port 5433 rather than 5432 because the development
machine already runs a Homebrew Postgres.

No API key is needed for any of the above. The mock feed server generates
plausible moving vehicles in real GTFS-Realtime protobuf, mirrors the MTS URL
shape so that switching to production is a single environment variable, and can
inject failures (HTTP 500s, slow responses, truncated protobuf, frozen feed
timestamps) to exercise the error paths.

## What has actually been verified

Measured, not assumed:

- **1,623,412 rows loaded in 16.6 seconds** from the real MTS feed, with every
  table's count matching the raw files exactly.
- **11,432 `stop_times` rows are at hour 24 or later**, maximum 27:36:00. This is
  why schedule times are stored as integer seconds past service-day midnight
  rather than as times of day.
- **`shape_dist_traveled` is in miles**, determined by summing haversine distance
  along the longest shapes and matching the declared value to 0.0%. It is
  converted to metres on load, because Phase 3 compares it against GPS distances
  and the error would otherwise be a silent factor of 1609.
- **All 682 route shapes are strictly monotonic** in distance along the shape,
  asserted at load time because arrival interpolation depends on it.
- **Backoff behaves as designed** during a real feed outage: gaps of 0.05, 0.81,
  2.40, 5.87, 7.04, 24.60 and 9.49 seconds, each inside its doubling ceiling, with
  the two feeds recovering independently 36 seconds apart.
- **287 tests**, run against a real Postgres service container in CI rather than
  against mocks, because the behavior under test is `ON CONFLICT` semantics,
  composite key enforcement, and `timestamptz` handling.

## Known limitations

Stated plainly because they affect how far the results can be trusted:

- **Collection coverage is currently 32%.** The collector runs on a laptop that
  sleeps, producing 64 gaps in a recent 24 hour window. Gaps are recorded in
  `poll_log` rather than hidden, so coverage stays measurable, but moving to an
  always on host is a prerequisite for trusting any model trained on this data.
- **All data collected before the key arrived is synthetic.** It proves the
  pipeline works and is worthless as training data, so it is deleted before real
  collection starts rather than mixed in.
- **Service day inference is approximate** when the feed omits `start_date`, which
  is wrong for a trip observed after midnight. Phase 2 provides what is needed to
  fix this; the fix is deferred to Phase 3.

## Stack

Python 3.11+, `httpx`, `asyncpg` with raw SQL and no ORM, `gtfs-realtime-bindings`,
`pytest`. Postgres 16, working on plain Postgres with no required extensions.
Docker Compose for local development, GitHub Actions for CI. FastAPI, React with
MapLibre, and LightGBM are in use.

## Documentation

- **[DESIGN.md](DESIGN.md)** records the architectural decisions, each with its
  reasoning, the alternatives that were rejected, and what breaks at scale. Start
  here to understand why anything is the way it is.
- **[RUNBOOK.md](RUNBOOK.md)** covers what to do when something breaks, what is
  deliberately not an alert, and how to deploy to AWS.
- **[CLAUDE.md](CLAUDE.md)** is the project charter and working rules.

Data from [San Diego MTS](https://www.sdmts.com/business-center/app-developers/terms-and-conditions).
