# OnTime SD

**[Live site](https://d2ns6eg1tprflb.cloudfront.net)** · [Design decisions](DESIGN.md) · [Runbook](RUNBOOK.md)

[![CI](https://github.com/AndrewPhamCode/ontime-sd/actions/workflows/ci.yml/badge.svg)](https://github.com/AndrewPhamCode/ontime-sd/actions/workflows/ci.yml)
[![Deploy](https://github.com/AndrewPhamCode/ontime-sd/actions/workflows/deploy.yml/badge.svg)](https://github.com/AndrewPhamCode/ontime-sd/actions/workflows/deploy.yml)

Arrival predictions for San Diego MTS buses and trolleys, built to beat the
agency's own ETAs and to say honestly by how much.

A collector on AWS records MTS's GTFS-Realtime feed every 15 seconds. Arrivals are
reconstructed from the GPS, MTS's predictions are scored against them, and a
LightGBM model is trained weekly and scored on the same arrivals. A React and
MapLibre site shows the live map, the accuracy numbers and replays of real trips.

## The result

**The model's error is 9 to 16% lower than MTS's, at every horizon, on the same
arrivals.** Two test weeks, Nov 9 to 22, 2026. Mean absolute error in seconds:

| Prediction made | MTS | **Ours** | Lower by | p90, MTS vs ours | Arrivals |
| --- | --- | --- | --- | --- | --- |
| 1 minute out | 42.5 | **38.9** | 9% | 65 vs **64** | 944,858 |
| 5 minutes out | 76.6 | **64.6** | 16% | 159 vs **138** | 928,610 |
| 10 minutes out | 97.0 | **83.5** | 14% | 206 vs **177** | 898,314 |
| 20 minutes out | 127.5 | **110.2** | 14% | 276 vs **235** | 782,551 |

It holds in each week on its own: at 20 minutes, 127.7 vs 110.4 in the first and
127.1 vs 109.9 in the second. Reproduce with
[`scripts/site_vs_model_lag.sql`](scripts/site_vs_model_lag.sql).

**These numbers were corrected on 2026-12-25, downward.** The model had been treating
a stop arrival as known when the bus's GPS stamped the confirming ping, but the
collector receives that ping a median 33 to 36 seconds later. The backtest now waits
80 seconds (about the 95th percentile), and the model's lead over MTS shrank from 16
to 25% to these figures ([ADR-0078](DESIGN.md)).

### How it was scored, and why each rule is there

Each of these closes a way the comparison could flatter the model without anyone
meaning it to.

- **Identical rows.** Both sides are averaged over exactly the arrivals where both
  made a prediction at that horizon. The model declines some rows, mostly hard ones
  near the start of a trip, and averaging MTS over all rows against the model over
  its own easier subset once made the model look ahead when it was behind
  ([ADR-0043](DESIGN.md)).
- **The same post-processing on both sides.** A prediction that places the arrival
  before the moment it was made is knowably wrong, so the model never does that.
  The MTS column gets the identical correction. Against MTS's raw output (49.8 s at
  one minute) the gap would look bigger; the table uses the fair one
  ([ADR-0044](DESIGN.md)).
- **Only what had been received.** A stop arrival counts as known only once the
  collector would have had the ping that confirms it, not when the bus stamped that
  ping ([ADR-0078](DESIGN.md)). Skipping this made the model look up to 7 seconds
  better than a live system could be. The GPS model goes further: a ping counts
  from when the collector received it, or from its own timestamp if that is later,
  because 2% of pings are stamped after they arrive.
- **Trained only on the past.** Each test week's model is trained on days before it,
  and the segment travel-time statistics it uses carry a `fit_through_date` that is
  checked against the test window in code, not by convention
  ([ADR-0038](DESIGN.md)). The round count is chosen on a time-ordered validation
  split, never on the test week.
- **No MTS-derived features.** MTS's own prediction would be a strong feature. It is
  banned, because a model that leans on it cannot claim to beat it.
- **The truth is filtered for quality, and the filter is fixed.** Arrivals are only
  scored when GPS pings on both sides are close enough to place the crossing
  (`ping_gap_seconds <= 180`). The threshold was set before any of these results and
  is not loosened to improve a number.
- **Two weeks, chosen for cleanliness, not for score.** Later weeks were trained
  on GPS merged from two collectors (ADR-0053), which changes which arrivals exist,
  so they are not comparable with earlier weeks and are left out rather than mixed
  in. Earlier October weeks are in an S3 archive and have not been rescored this
  way yet. All eight weekly runs since October beat MTS on their own metrics, but
  those runs averaged each side over its own rows, so they are not quoted here.

### What the live site shows

**Today, a correction; from the first weekly GPS model, the model.** A stop's
arrivals have shown MTS's live prediction shifted by the bias measured for that
stop and route. The rule, set before anything was measured, was to serve a model
live only if it beats that at every horizon. The model above does not (it loses at
10 minutes by 1.3 s). A second model, predicting from the bus's newest GPS ping
instead of the last stop it confirmed, does, on the same rows
([ADR-0069](DESIGN.md)):

| Prediction made | MTS raw | What the site shows | Model above | **GPS model** | Arrivals |
| --- | --- | --- | --- | --- | --- |
| 1 minute out | 49.8 | 62.0 | 38.9 | **30.0** | 944,858 |
| 5 minutes out | 78.1 | 72.2 | 64.7 | **54.7** | 928,610 |
| 10 minutes out | 97.5 | 82.3 | 83.7 | **74.6** | 898,314 |
| 20 minutes out | 127.5 | 116.9 | 110.5 | **102.9** | 782,550 |

It wins in each of the two weeks on its own. This is the serving test, not a new
headline: the MTS column here has not had the headline's post-processing.

The site's bias is built only from weeks before each test week, as the live site
would have had it. It is worse at one minute because it applies the bias measured
at ten minutes to every arrival.

**How it is served** ([ADR-0079](DESIGN.md)). The weekly run trains the GPS model
and publishes it only if it beats MTS on the week it has never seen. A capped job
on the collector predicts every stop ahead of every running bus every 30 seconds,
and the API reads those rows; it never runs the model in a request. Each arrival is
labelled **live model** or **MTS, corrected**, and falls back to the correction
when the model's row is over 90 seconds old. **Live accuracy is not measured yet**:
the numbers above are from recorded data.

## How it got here

The first comparison, five days in early October at 35 to 70% collection coverage,
**lost at 20 minutes** (2.22 against MTS's 2.16 minutes) and won narrowly
elsewhere. Three things changed that, each measured before it was adopted:

**More, and always-on, collection.** The collector moved from a laptop that slept
(32% coverage) to an EC2 instance polling every 15 seconds ([ADR-0041](DESIGN.md),
[ADR-0052](DESIGN.md)). The model needs weeks of history, and realtime data not
captured is gone.

**A bug found by watching a replay.** Route 235 showed us off by exactly 5.00
minutes while MTS was off by 1.43. The bus had reached its first stop 39 minutes
early and waited out its layover, and the model read that as a bus far ahead of
schedule. The fix holds a bus at its first stop until its scheduled departure, using
only the published schedule ([ADR-0059](DESIGN.md)). One run per week, no tuning:

| Test week | Horizon | Before | After | MTS |
| --- | --- | --- | --- | --- |
| Nov 9 to 15 | 20 min | 119 | **109.4** | 131.9 |
| Nov 16 to 22 | 20 min | 119 | **109.2** | 130.5 |

**More history, older days counting less.** The model now trains on everything
collected, with a 28 day half-life and a 10 million row cap, instead of only the 7
days before the test week ([ADR-0061](DESIGN.md)). The rule was written down before
the test, and it was lower in all 12 week-and-horizon cells it was tried on, by 0.3 to
3.5 seconds, with the gain growing as history grows.

**What did not work, recorded so it is not tried again** ([ADR-0045](DESIGN.md)):
the fleet's recent delay on the route, the route as a categorical feature, and a
wider stops-ahead training range all moved the error by nothing measurable. One
feature, the sum of historical travel times for the segments still ahead, carries
90% of the model's gain. The model is that baseline plus a learned correction, and
it says so.

## How it works

```
 MTS GTFS-Realtime (every 15 s)          MTS static GTFS (weekly)
            |                                      |
            v                                      v
 +------------------------- EC2 (t4g.small) ---------------------------+
 |  collector --> Postgres 16 <-- nightly: GPS -> arrivals -> scoring  |
 |                    ^   |                                            |
 |                    |   +--> FastAPI (read only)                    |
 +--------------------|---------------|-------------------------------+
                      |               v
   weekly, over SSM   |        CloudFront: React + MapLibre from S3,
   export and load    |        /api proxied to the instance (one origin,
                      |        no CORS)
                      v
 GitHub Actions runner (16 GB, free): restore, train LightGBM, score the
 week, save the model to a versioned S3 bucket, send the scores back;
 then train the GPS model, and publish it if it beats MTS on that week

 On the collector, every 30 s: the live GPS job reads the newest pings,
 predicts every stop ahead of each bus, and rewrites live_predictions
```

- **Arrivals are inferred, not reported.** The feed has GPS pings, not "arrived at
  stop" events. Each ping is snapped to the route shape and the crossing of each
  stop is interpolated between pings. That reconstructed arrival is the truth every
  prediction is scored against.
- **Predictions are stored only when they change.** MTS republishes every upcoming
  stop of every trip on every poll. The collector keeps the last written prediction
  per stop in memory and writes only when it moves by 30 seconds or more.
- **`poll_log` records every poll, including skips and failures.** Without the
  successes there is no denominator, so coverage could not be measured, and a feed
  outage could not be told apart from a collector outage.
- **Training never runs on the collection host.** Training once used all of the
  collector's 2 GB of memory, starved the box until it had to be rebooted, and cost
  about ten minutes of data that cannot be recollected ([ADR-0049](DESIGN.md)). The weekly job runs on a GitHub runner, and the
  collector only exports and loads, with no parallel workers, a 10 second lock
  timeout and a check afterwards that it missed no polls ([ADR-0066](DESIGN.md)).

## Design decisions worth asking about

Each links to its record in [DESIGN.md](DESIGN.md), which states the decision, the
alternatives rejected, and what breaks at scale.

- **One box for collection, database and API** (ADR-0041). Cheapest thing that is
  always on, about $25 a month. The cost is a single point of failure, which the
  runbook and alarms cover.
- **No AWS keys anywhere.** GitHub Actions gets short-lived credentials through
  OIDC. The trainer's role is trusted only from one GitHub environment, so it and
  the deploy role cannot assume each other ([ADR-0048](DESIGN.md),
  [ADR-0066](DESIGN.md)).
- **Mean absolute error as the training objective**, matching the reported metric.
  Squared error would chase the long tail of badly observed arrivals.
- **Slow numbers are built by the pipeline, not per request.** A per-stop bias query
  scanned 8 GB and was cancelled at the 30 second timeout every time. It now
  lives in small tables rebuilt nightly ([ADR-0054](DESIGN.md),
  [ADR-0065](DESIGN.md)).
- **Serve next to the data, capped so it can only hurt itself.** The live job runs
  on the collector under 400 MB, low CPU and IO priority, one thread, and is the
  first thing the kernel kills if memory runs out. Its features come from the same
  code as training, and a parity test showed them identical
  ([ADR-0079](DESIGN.md)).
- **"Model" means the model.** The site labels each estimate by where it came
  from, and a bias correction is never called a model.
- **A saved model is more than its weights.** It is saved with the segment
  statistics and route codes its features were built from, and refuses to load if
  any file disagrees with its manifest, because loading it with different ones would
  fail silently ([ADR-0067](DESIGN.md)).

## Status

| Part | State |
| --- | --- |
| Realtime collector | Running on EC2, every 15 s |
| Static GTFS loader | Running, weekly |
| Arrival inference and MTS scoring | Running, nightly |
| Model | Trained and scored per week on GitHub Actions, scores loaded through Dec 20 |
| API and map | Live, with accuracy pages, Drive replays of real trips, and Ride along on a running bus |
| GPS model served live | Built and deployed; serving starts with the first weekly GPS model |
| Live accuracy of the served model | Not measured yet |

## Known limitations

- **Two clean weeks.** The headline rests on Nov 9 to 22. The direction matches
  every weekly run since October, but the exact percentages are an estimate.
- **The truth has error too.** Arrivals are interpolated between GPS pings 15 to 30
  seconds apart, so no predictor can reach zero, and some of the remaining error at
  one minute is the label, not the prediction.
- **The headline model sees the last stop the bus reached, not where it is now.**
  That "anchor" is a median of 150 seconds old when a prediction is made. The GPS
  model fixes this and is the one served, but its numbers have not replaced the
  headline, which has stricter post-processing on the MTS side.
- **Live accuracy is unmeasured.** The live job keeps only the newest prediction
  per stop, so it cannot yet be scored the way the backtest is. That needs a
  sampled history of live predictions, next on the list.
- **One box.** If the instance dies, collection stops until it is rebuilt. The data
  lives on a separate volume with daily snapshots.
- **The weekly schedule depends on repository activity.** GitHub pauses scheduled
  workflows after 60 days without commits, and the alarm fires on a failed run, not
  a missing one.

## Quickstart

Requires Docker (OrbStack or Docker Desktop), [uv](https://docs.astral.sh/uv/) and
Python 3.11+.

```bash
cp .env.example .env      # the API key stays here, never committed
make install              # sync the virtualenv
make up                   # Postgres 16 in Docker, on host port 5433
make migrate              # apply the schema
make test                 # the suite, against a real Postgres

make load-gtfs            # the real MTS schedule, about 1.6M rows
make mock                 # terminal 2: fake moving buses in GTFS-Realtime format
make run                  # terminal 3: the collector
make api                  # terminal 4: the API on :8000
make ui                   # terminal 5: the site on :5174
```

`make help` lists everything. No API key is needed for any of the above: the mock
feed generates moving vehicles in real GTFS-Realtime protobuf, mirrors the MTS URL
shape so switching to production is one environment variable, and can inject
failures (HTTP 500s, slow responses, truncated protobuf, frozen timestamps).

## What has been verified

- **634 Python and 158 web tests**, the Python ones run against a real Postgres in CI rather than mocks, because what
  matters is `ON CONFLICT` behaviour, composite keys and `timestamptz` handling.
- **The schedule loads exactly**: 1,623,412 rows in 16.6 seconds, every table
  matching the raw files.
- **11,432 `stop_times` are at hour 24 or later** (up to 27:36:00), which is why
  schedule times are integer seconds past service-day midnight, not times of day.
- **`shape_dist_traveled` is in miles**, found by summing haversine distance along
  the longest shapes. It is converted on load; otherwise every GPS comparison would
  be off by a silent factor of 1609.
- **A saved model predicts bit for bit what it did before saving**, and refuses to
  load with a changed file or a different feature list (tests in
  `tests/test_model_artifact.py`).
- **Live features equal training features.** Replaying Dec 2 through the live job
  and the training code, 334,584 predictions matched exactly wherever both started
  from the same ping. The test first found pings stamped after they were received,
  which would have let training see the future; both paths now use the later time.
- **The live job fits beside the poller**: the busiest weekday pass loads in about
  1.6 s and predicts in 0.35 s on one core, in under 200 MB.

## Stack

Python 3.11+, `httpx`, `asyncpg` with raw SQL and no ORM, LightGBM, FastAPI,
Postgres 16. React, Vite and MapLibre. Terraform for AWS (EC2, S3, CloudFront, IAM,
CloudWatch), GitHub Actions for CI, deploys and weekly training.

## Documentation

- **[DESIGN.md](DESIGN.md)**: every architectural decision, with its reasoning,
  what was rejected, and what breaks at scale.
- **[RUNBOOK.md](RUNBOOK.md)**: what to do when something breaks, what is
  deliberately not an alert, and how to deploy.

Data from [San Diego MTS](https://www.sdmts.com/business-center/app-developers/terms-and-conditions).
