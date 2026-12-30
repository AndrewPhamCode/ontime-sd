# DESIGN

Architectural decisions for OnTime SD, with the alternatives that were rejected
and why. The goal of this file is that every choice in the codebase can be
defended, including the ones that are deliberately temporary.

The project metric is mean absolute error of arrival predictions against MTS's
official predictions, per horizon (1, 5, 10, 20 minutes). Decisions are judged
by whether they move toward being able to state that number honestly.

Each record uses the same shape: the decision, why, what was rejected, and what
breaks at scale. Status is one of Accepted, Provisional (works now, expected to
change), or Superseded.

---

## ADR-0001: Postgres comes from Docker Compose, on host port 5433

**Status:** Accepted

**Decision.** Development Postgres runs as `postgres:16` from `docker-compose.yml`,
published on host port 5433.

**Why.** CI runs a `postgres:16` service container and production will be RDS
Postgres. Using the same engine version in all three places means a migration
that works locally works everywhere. Port 5433 is deliberate: this machine
already runs Homebrew `postgresql@16` on 5432, and binding to 5432 would have
produced a confusing bind failure on the very first `compose up`.

**Rejected.** Using the Homebrew instance directly. It was already running and
would have been faster to start, but the local environment would then drift from
CI in version, extensions, and configuration, and there would be no reproducible
setup to hand to another machine. Also rejected: SQLite for early development,
which cannot express the `ON CONFLICT` and `COPY` behavior the ingest path
depends on, so the tests would not be testing the real thing.

**At scale.** Compose is a development convenience only. Production is managed
Postgres. TimescaleDB is optional per the project charter, so no decision here
may depend on a Timescale-only feature.

---

## ADR-0002: Plain SQL migrations with a small runner

**Status:** Accepted

**Decision.** Migrations are numbered `.sql` files in `migrations/`, applied in
order by a short runner that records applied versions in a `schema_migrations`
table.

**Why.** The schema is small, mostly DDL, and deliberately tuned at the SQL
level: composite primary keys, partial and composite indexes, `COPY` targets.
Writing that as SQL is direct and reviewable. The runner needs to do two things,
find pending files and apply each in a transaction, which is about forty lines.

**Rejected.** Alembic. It is the default answer for Python migrations but it is
built around SQLAlchemy model autogeneration, and there are no ORM models here
(see ADR-0003). It would add a dependency, a config file, and a migration
environment in exchange for features this project will not use. Also rejected:
applying schema at application startup, which makes the schema an implicit side
effect of running the collector and makes rollbacks untestable.

**At scale.** A linear version counter assumes a single author. With concurrent
contributors, numbered files collide and the fix is timestamped filenames plus a
merge check in CI.

---

## ADR-0003: asyncpg with raw SQL, no ORM

**Status:** Accepted

**Decision.** All database access goes through `asyncpg` with hand written SQL.

**Why.** Three reasons, in order of weight. First, the ingest path is bulk
insert with conflict handling, which is exactly where ORMs are slowest and least
expressive. Second, Phases 3 through 5 are analytical queries (interpolating
arrival times, joining predictions to actual arrivals within a time window) that
are clearer as SQL than as query builder chains. Third, asyncpg is already
required for its native async support and prepared statement handling, so adding
an ORM would mean carrying two abstractions.

**Rejected.** SQLAlchemy Core or ORM. It would give portability across engines,
but this project is Postgres specific on purpose and portability is not a goal.
The cost is losing direct control over the insert strategy documented in
ADR-0006.

**At scale.** Raw SQL means no compile time guarantee that a query matches the
schema. The mitigation is that every query runs in a test against a real
Postgres (ADR-0016), so a schema change that breaks a query fails CI rather
than production.

---

## ADR-0004: vehicle_positions is keyed on (vehicle_id, ts) with ON CONFLICT DO NOTHING

**Status:** Accepted

**Decision.** Primary key `(vehicle_id, ts)`, and inserts use
`ON CONFLICT DO NOTHING`.

**Why.** GTFS-Realtime feeds republish the same vehicle record across
consecutive polls, because the feed updates on the agency's cadence and not
ours. Polling every 30 seconds therefore sees each record more than once. Making
the natural key the primary key turns deduplication into a database guarantee
instead of application logic, and makes the whole ingest path idempotent: a
retry after a partial failure is safe, and replaying a poll cannot create
duplicates.

**Rejected.** A surrogate `bigserial` key with a unique index on
`(vehicle_id, ts)`. That costs an extra 8 bytes per row and an extra index for
no benefit, since nothing references a position row by id. Also rejected:
deduplicating in application memory before insert, which would work until the
process restarts and would not protect against two collectors running at once.

**At scale.** If a vehicle ever reports two genuinely different positions at the
same timestamp, the second is silently discarded. That is an accepted loss: the
timestamp is the vehicle's own report time, so two distinct positions sharing it
indicates upstream corruption rather than real movement. Also, a composite text
primary key means the index is larger than an integer index would be, which
matters once the table is in the hundreds of millions of rows, and is when
partitioning by day becomes the answer.

---

## ADR-0005: Predictions are stored change-only, against an in memory last written map

**Status:** Provisional

**Decision.** Keep the last written prediction per
`(start_date, trip_id, stop_sequence)` in a process local dictionary, and write
a new row only when the predicted time moves by at least
`PREDICTION_CHANGE_THRESHOLD_SECONDS` (default 30).

**Why.** This is the decision that makes the project storable. Trip updates
cover on the order of a thousand active trips with dozens of upcoming stops
each, republished every 30 seconds. Writing every prediction every poll is tens
of millions of rows per day, and almost all of them are byte for byte identical
to the row before. Storing only transitions keeps the table proportional to how
much MTS actually changes its mind, which is also the only part of the signal
Phase 4 cares about.

**Rejected.** Writing everything and deduplicating later in a batch job. It is
simpler to reason about and loses nothing, but it means provisioning for tens of
millions of writes per day from day one, and the dedupe job becomes a permanent
operational dependency. Also rejected: a database side trigger or a
`DISTINCT ON` materialized view, which moves the same work into Postgres and
makes the write path harder to reason about under load.

**Consequences.** The cache is process local, so a restart starts cold and the
first poll after startup writes one full burst of rows, roughly one per active
stop time. This is accepted for now because it is bounded and self correcting,
and because a restart is also exactly when a gap in `poll_log` needs explaining.
Warming the cache from the database on startup is the obvious follow up and is
deliberately not in Phase 1.

**At scale.** Memory is bounded by active trips times upcoming stops, on the
order of 100k small entries, which is tens of megabytes. Entries must be evicted
once a service day closes or the map grows without limit across days. Two
collectors running at once would each keep their own cache and write duplicate
transitions, which the primary key absorbs but which would distort any count of
how often predictions change.

---

## ADR-0006: Batch writes use a single INSERT over unnested arrays

**Status:** Accepted (revised during implementation)

**Decision.** Each batch is written with one `INSERT ... SELECT * FROM unnest($1::text[], $2::timestamptz[], ...)` carrying one array per column, with
`ON CONFLICT DO NOTHING`.

**Why.** This was planned as `executemany` and changed while building it, because
unnest turned out to be better on every axis that matters here. It is a single
round trip rather than one per row. More importantly, Postgres reports the
number of rows the statement actually affected, so the insert returns the count
genuinely inserted rather than the count offered. That number is what `poll_log`
records, which means the gap between rows offered and rows written is a direct
measurement of deduplication doing its job. `executemany` cannot report that,
which would have left `rows_written` as a count of attempts and made the
change-only compression claim unmeasurable from the data.

**Rejected.** `executemany` over a prepared statement, the original plan. At a
thousand rows per poll it is fast enough, but it reports nothing useful about
what it did. Also rejected: `copy_records_to_table`, which is faster still but
cannot express `ON CONFLICT DO NOTHING`, and conflicts are the normal case here
rather than an edge case. The real version of that optimization is `COPY` into an
unlogged staging table followed by `INSERT ... SELECT ... ON CONFLICT DO
NOTHING`, which is two statements plus a temporary table to manage, and is not
yet earned.

**Consequences.** Duplicate keys within a single batch are collapsed in Python
before the insert, so the reported count reflects distinct rows offered. A feed
repeating a vehicle inside one response is an anomaly rather than an expected
case, but it must not break the write.

**At scale.** The trigger to move to the staging table approach is insert latency
approaching a meaningful fraction of the poll interval, which
`poll_log.duration_ms` measures directly. Partitioning `vehicle_positions` by day
is the move after that. One array per column also means the parameter payload
grows with batch size, so a very large batch would need chunking.

## ADR-0007: A poll with an unchanged feed header timestamp is skipped before parsing

**Status:** Accepted

**Decision.** Compare the incoming `FeedHeader.timestamp` to the last one seen
for that feed. If unchanged, record the poll as `skipped_unchanged` and do no
parsing and no writing.

**Why.** MTS publishes on its own schedule. Polling every 30 seconds against a
feed that refreshes less often means a meaningful share of polls carry data
already processed. The header timestamp is the agency's own statement of feed
freshness, so it is the cheapest correct signal available, and checking it
avoids both the protobuf parse and the round trip to the database.

**Rejected.** Hashing the response body. It catches the case of a feed whose
header is stale but whose contents changed, which would be an upstream bug, at
the cost of hashing every payload. Also rejected: trusting HTTP `ETag` or
`Last-Modified`, which depends on OneBusAway's caching behavior rather than on
the feed's own semantics, and has not been verified against the real endpoint.

**At scale.** Recording skipped polls rather than staying silent is what makes
the distinction between "the feed is stale" and "the collector is down"
visible, which is the whole purpose of `poll_log` (ADR-0018).

---

## ADR-0008: One independent asyncio task per feed, under a restarting supervisor

**Status:** Accepted

**Decision.** Vehicle positions and trip updates each get their own poll loop
task with its own backoff state. A supervisor restarts a task that dies.

**Why.** The two feeds fail independently and matter independently. Vehicle
positions are the ground truth input for Phase 3 arrival inference; trip updates
are the baseline to beat in Phase 4. An outage on one must not stop collection
of the other, because the lost data is unrecoverable in both cases. Separate
backoff state means a failing feed does not throttle a healthy one.

**Rejected.** A single loop polling both feeds in sequence. Simpler, but one
slow or failing feed delays the other, and a shared backoff timer would pause
collection of a feed that is perfectly healthy. Also rejected: separate OS
processes per feed, which gives true isolation but duplicates the connection
pool and the health endpoint, and makes graceful shutdown a multi process
problem for no gain at this size.

**At scale.** Two tasks in one process share a failure domain: an unhandled
error in shared code, or the process being killed, stops both. That is accepted
because the supervisor plus launchd `KeepAlive` (ADR-0015) covers crash restart,
and true redundancy would require solving duplicate writes first.

---

## ADR-0009: Full jitter exponential backoff, 1 second base, capped at 300 seconds

**Status:** Accepted

**Decision.** On failure, wait a random duration between zero and
`min(base * 2^attempt, 300)` seconds. Reset to the base on the next success.

**Why.** Exponential growth stops a hammering loop during a sustained outage.
The 300 second cap comes from the charter and bounds worst case staleness: after
any outage, collection resumes within five minutes, which is the same threshold
the health endpoint uses. Full jitter rather than fixed delay matters because
both feed tasks fail together during a shared outage (network down, MTS down)
and would otherwise retry in lockstep forever, producing synchronized bursts.

**Rejected.** A fixed retry interval, which either hammers a down service or
recovers slowly, with no setting that is good at both. Also rejected: retrying
inside the HTTP client. Keeping retry policy in the poll loop means one place
decides, and every attempt gets a `poll_log` row, so retries are observable
rather than hidden inside a library.

**At scale.** Capped backoff means a long outage produces a steady low rate of
failing requests rather than silence, which is intentional: the recovery is
detected within five minutes without external orchestration.

---

## ADR-0010: Fixed cadence measured from poll start, with overlapping polls skipped

**Status:** Accepted

**Decision.** Each iteration targets a fixed 30 second grid measured from when
the poll started, not 30 seconds after it finished. If a poll is still running
when the next is due, the next is skipped rather than queued.

**Why.** Sleeping a fixed interval after each poll makes the real cadence
`interval + response time`, so the collector drifts, and it drifts most exactly
when the feed is slowest and the data matters most. Anchoring to the start keeps
the sampling interval stable, which matters because Phase 3 interpolates
positions between pings and Phase 4 looks up predictions at specific horizons.
Even sampling makes both less biased. Skipping rather than queueing prevents a
slow feed from building an unbounded backlog of pending polls that would all
fire at once on recovery.

**Rejected.** Sleep after work, which is one line simpler and drifts. Also
rejected: an external scheduler such as cron, which cannot hold the in memory
prediction cache (ADR-0005) across invocations and would reload it every run.

**At scale.** A skipped poll is a real gap in sampling, so it is recorded as
such rather than passed over quietly.

---

## ADR-0011: The health endpoint is a stdlib asyncio HTTP server, not FastAPI

**Status:** Accepted

**Decision.** `GET /healthz` is served by a roughly twenty line handler over
`asyncio.start_server`. It returns 200 when a successful poll happened within
`HEALTH_STALE_AFTER_SECONDS` (default 300) and 503 otherwise.

**Why.** The collector is the one component that must never stop, and its
dependency surface should stay as small as its job. FastAPI and uvicorn are
already planned for Phase 6, where a real API with routing, validation, and
serialization makes them worth their weight. Pulling them in now to serve one
endpoint with no parameters means the process that must not crash carries a web
framework it does not need.

**Rejected.** FastAPI plus uvicorn now, for consistency with Phase 6. Rejected
because consistency is not worth the dependency in the process with the
strictest reliability requirement. Also rejected: no HTTP endpoint at all, with
health inferred by querying `poll_log` externally. That works for a dashboard
but gives no readiness signal for a process manager or, later, an ECS or ALB
health check.

**At scale.** A hand written HTTP handler supports exactly one route and no TLS.
If the collector ever needs to expose more, this decision is superseded by the
Phase 6 API rather than extended.

---

## ADR-0012: The mock feed mirrors the real MTS URL shape, including the key parameter

**Status:** Accepted

**Decision.** The mock server serves valid GTFS-Realtime protobuf at
`/api/api/gtfs_realtime/vehicle-positions-for-agency/MTS.pb` and
`.../trip-updates-for-agency/MTS.pb`, accepts a `key` query parameter, and
supports `.pbtext` for human readable output. Mock and production differ only by
`MTS_FEED_BASE_URL`.

**Why.** The API key has been requested but has not arrived, and the charter is
explicit that the collector cannot wait for it. Matching the real URL structure
means the code path exercised in tests, including how the key is attached to the
request, is the same code path that will run against MTS. The alternative is
discovering the difference on the day the key arrives, which is the worst
possible time.

Failure injection is part of this decision, not an extra: random 500s, slow
responses, truncated protobuf, and a deliberately frozen header timestamp. Those
four cases are what make ADR-0007, ADR-0009, and the error branches of
`poll_log` testable at all. A feed that only ever behaves correctly cannot
validate a collector whose main job is surviving a feed that does not.

**Rejected.** Recorded fixture files replayed from disk. They give byte exact
real data, which the mock cannot, but they are static: they cannot produce
moving vehicles over time, so arrival inference in Phase 3 has nothing to work
with, and they cannot inject failures. The intent is to add real recorded
fixtures alongside the mock once the key exists, not instead of it.

**At scale.** Simulated vehicles move along a synthetic shape with none of the
GPS noise, dropped pings, or detours that make Phase 3 hard. The mock proves
the pipeline runs; it cannot validate inference quality. That work waits for
real data, and pretending otherwise would produce a Phase 3 that only works on
clean input.

---

## ADR-0013: All realtime timestamps are timestamptz; service day seconds are a Phase 2 concern

**Status:** Accepted

**Decision.** Every time column in the realtime schema is `timestamptz`. GTFS
static times stored as seconds past service day midnight are Phase 2 only.

**Why.** Realtime feed times are POSIX timestamps, which are absolute instants,
and `timestamptz` stores them without imposing a local interpretation. The
service day representation exists to solve a different problem: static GTFS
times legitimately exceed 24:00:00 for trips running past midnight, so they
cannot be times of day, and they are relative to a service day whose length
varies across daylight saving transitions. Mixing the two representations in one
table would invite exactly the bug where a trip near midnight is attributed to
the wrong service day.

**Rejected.** Storing epoch integers, which is what the feed provides and would
avoid a conversion. Rejected because every later query would need to convert for
comparison and for time of day bucketing in Phases 4 and 5, and Postgres already
does this correctly. Also rejected: naive `timestamp` without a zone, which
would silently be read as whatever the session timezone happened to be.

**At scale.** `start_date` is carried as a separate `date` column alongside
absolute timestamps, because trip identity in GTFS-Realtime is
`(start_date, trip_id)` and not `trip_id` alone. Service day boundaries are
America/Los_Angeles per the charter.

---

## ADR-0014: Config is a frozen dataclass read from the environment, with secrets only in .env

**Status:** Accepted

**Decision.** A frozen dataclass reads settings from environment variables once
at startup. `python-dotenv` loads `.env` for local development. `.env` is
gitignored from the first commit and `.env.example` is committed with the key
blank.

**Why.** Reading config once, into an immutable object, means every setting has
one documented name and no code path can mutate it mid run. A frozen dataclass
gives that with no dependency. Loading from the environment is what the eventual
deployment target expects.

**Rejected.** `pydantic-settings`, which adds validation and type coercion and
is genuinely good. It arrives with FastAPI in Phase 6, and at that point
migrating is reasonable. Rejected now for the same reason as ADR-0011: the
collector carries only what it needs. Also rejected: a committed YAML or TOML
config file, because the one setting that must never be committed is the API key,
and a config file next to the code is a standing invitation to paste it in.

**At scale.** Reading config only at startup means a change requires a restart,
which is correct for this process: a restart is cheap and cleanly logged, and
live reload would interact badly with the in memory prediction cache.

---

## ADR-0015: 24/7 operation via launchd on the development Mac, with gaps recorded rather than hidden

**Status:** Provisional

**Decision.** A launchd agent with `RunAtLoad` and `KeepAlive` runs the
collector on this machine. Sleep and offline gaps are accepted.

**Why.** Phase 5 needs weeks of history and that history can only be gathered in
real time, so every day of delay is training data that cannot be recovered
later. Waiting for the Phase 7 AWS deployment before collecting anything would
trade weeks of irreplaceable data for infrastructure polish. launchd gives
restart on crash and start at login with no new infrastructure.

**Rejected.** A cloud VM now, which is the correct long term answer and has no
sleep gaps, but adds deployment and cost work ahead of the collector being
proven correct. Also rejected: cron, which cannot hold the prediction cache
across runs (ADR-0005) and has no supervision. Also rejected: running only
during development sessions, which would produce history biased toward waking
hours, and time of day is a feature in Phase 5.

**Consequences.** The collector depends on Docker Desktop being up for the
database, so Docker Desktop must be set to start at login. If it is not, the
collector starts, fails to connect, backs off, and recovers once Docker is
running, which is the correct behavior but shows up as a startup gap.

**Measured, and worse than expected.** Over the first three days of real
collection, coverage was 64.4%, then 37.4%, then 35.3%, losing about 15 hours of
irreplaceable data per day. The `pmset` log showed the cause: the machine was on
battery and cycling through Maintenance Sleep. Recording coverage in `poll_log`
is what made this visible at all, and it only became visible after the gap query
was corrected to measure successful polls rather than attempts.

**Mitigation.** The launchd agent now wraps the collector in `caffeinate -si`, so
the process holds both `PreventUserIdleSystemSleep` and `PreventSystemSleep` for
its entire life rather than depending on someone running `caffeinate` by hand.
`-i` applies on battery; `-s` is honoured only on AC power. Display sleep is
deliberately left alone, since the screen is irrelevant to collection.

This is a mitigation and not a fix. Closing the lid still sleeps the machine and
no user space assertion can override that, so the laptop must stay open and
plugged in to achieve full coverage. An always on host remains the real answer,
and these numbers are the argument for doing it before Phase 5 rather than after.

**At scale.** Gaps bias any naive analysis of coverage, so a model trained on this
data must account for which hours are actually represented. Reinstalling the
agents is itself a risk: `launchctl bootout` returns before the job is unloaded,
and bootstrapping into that window fails and leaves the collector down. The
install script now waits for the old job to disappear, retries once, and verifies
registration before reporting success, because a silent failure there stops
collection entirely.

---

## ADR-0016: Tests run against a real Postgres, in a temporary database

**Status:** Accepted

**Decision.** A session scoped fixture creates a temporary database, runs all
migrations into it, and drops it afterward. No database mocks or fakes. The same
code path runs locally against compose and in CI against a service container.

**Why.** Required by the project charter, and the reason is specific rather than
general: the correctness of this system lives in behavior only a real Postgres
exhibits. `ON CONFLICT DO NOTHING` semantics, composite primary key
enforcement, `timestamptz` conversion, and index behavior are the actual
subjects of the tests. A mock would assert that the code called the functions
the test author expected, which is a test of the test.

**Rejected.** SQLite in memory for speed. It has different conflict syntax, no
real `timestamptz`, and different type affinity, so passing tests would carry no
information about production. Also rejected: a shared persistent test database,
which makes tests order dependent and leaves state behind on failure.

**At scale.** Test runtime grows with migration count, since every session
replays the full schema. The fix when that hurts is a template database created
once and cloned per test, which Postgres supports directly.

---

## ADR-0017: The 30 second threshold is accepted lossy compression, and raw protobuf is not archived

**Status:** Accepted

**Decision.** Prediction changes smaller than the threshold are discarded and
never recoverable. Raw `.pb` payloads are not written to disk.

**Why.** This is the honest statement of what ADR-0005 costs. At two feeds
polled every 30 seconds, archiving raw payloads is roughly 5,800 responses per
day at a few hundred kilobytes each, which is gigabytes per day and grows
without bound, for data that is mostly redundant with what the schema already
stores. Vehicle positions are already stored losslessly, so the irreversible
loss is limited to sub threshold prediction jitter, which is noise rather than
signal for horizons measured in minutes.

**Rejected.** Archiving gzipped raw payloads for a rolling window, which would
allow reprocessing if the ingest logic turns out to have a bug. This is the
strongest argument against this decision and it is a real risk: a parsing
mistake discovered in Phase 4 cannot be repaired retroactively. It is rejected
for Phase 1 on cost, and it is cheap to add later behind a config flag if the
ingest path proves to need it.

**At scale.** If Phase 4 ever needs prediction resolution finer than 30 seconds,
this decision has to be revisited before that analysis, not after, because the
data to support it will not exist. The threshold is configurable precisely so
that lowering it does not require a code change.

---

## ADR-0018: Every poll attempt writes a poll_log row

**Status:** Accepted

**Decision.** Each poll of each feed inserts one row recording feed, start time,
duration, outcome status, HTTP code, feed header timestamp, entity count, rows
written, and error text. Statuses are `ok`, `skipped_unchanged`, `http_error`,
`parse_error`, and `db_error`.

**Why.** Without this, a feed outage and a collector outage look identical, and
so do a stale feed and a working one. Recording every attempt including the
skips and the failures means coverage and feed health are queryable facts rather
than inferences from missing rows. It is also what the health endpoint reads and
what the Phase 6 dashboard will show, so one write serves monitoring,
alerting, and debugging.

Separating the status values matters: `skipped_unchanged` is a healthy outcome
and must not be counted as a failure, while `http_error` and `parse_error`
distinguish "MTS is down" from "MTS changed its output", which need different
responses.

**Rejected.** Logging only failures. Half the size, but then there is no
denominator: with no record of successes, the failure rate and the collection
coverage that Phase 5 needs are both uncomputable. Also rejected: relying on the
JSON application logs alone, which are on local disk, rotate, and cannot be
joined to the collected data in SQL.

**At scale.** This table grows at a fixed, predictable rate of about 5,800 rows
per day, which is trivial, and it is the first thing to check when the data
looks wrong.

---

## ADR-0019: The mock emits both possible trip update shapes

**Status:** Accepted

**Decision.** The mock serves trip updates in either of two shapes, selected by
`MOCK_TRIP_UPDATE_STYLE`. `per_stop` emits a `stop_time_update` per upcoming
stop, each with an absolute arrival time. `single_delay` emits exactly one
`stop_time_update` carrying only a `delay`, with no arrival time.

**Why.** CLAUDE.md records an explicit unverified assumption: the OneBusAway feed
behind MTS may only include one `stop_time_update` with a `delay`, in which case
the official ETA for downstream stops is scheduled time plus delay. That
assumption cannot be checked until the key arrives, and the collector cannot wait
for it. Building for one shape and guessing means a 50 percent chance of
discovering the guess was wrong at the moment the key lands, with the schema
already committed.

Supporting both means the ingest path is exercised against either outcome now,
and the `predictions` table holds both: `arrival_time` is nullable and
`delay_seconds` is a separate column, so a `single_delay` feed produces a valid
row with a null arrival and a populated delay.

**Rejected.** Implementing only `per_stop`, which is the richer shape and the one
the schema is designed around. Rejected because the cost of supporting both is
one branch in the simulator and one test, while the cost of guessing wrong is
reworking the schema after collection has already started, which means either
discarding history or migrating it.

**Resolved.** The real feed was fetched and it sends **per stop arrival times**,
averaging 17.1 stop time updates per trip. The `single_delay` shape does not occur
and is dead code to be removed rather than maintained. The nullable columns stay,
because the real feed does legitimately omit an arrival time for some stops: 54 of
7,750 carried a departure only. See ADR-0033.

---

## ADR-0020: Simulated output is a pure function of the timestamp, seeded by sha256

**Status:** Accepted

**Decision.** Every value the simulator produces, including position, speed
variation, standing delay bias, and prediction drift, is derived from the
timestamp and a stable key, using sha256 rather than Python's builtin `hash` or
a stateful random generator.

**Why.** Two reasons. First, tests can assert on feed contents without
controlling a clock or injecting a fake random source: the same instant always
produces the same bytes. Second, `hash()` is salted per process in Python, so a
mock built on it would emit different feeds after every restart, which would make
a restart indistinguishable from a real change in the data and would break any
test that compared across processes.

The drift period is deliberately longer than one poll interval, and its amplitude
deliberately spans the collector's 30 second write threshold. A mock where every
poll changed every prediction would make change-only storage look useless; one
where nothing changed would make it look perfect. Both would be the mock lying
about the thing it exists to test, so there is a test asserting that revisions
land on both sides of the threshold.

**Rejected.** A seeded `random.Random` advanced per call. Simpler to write, but
output then depends on call order, so generating one feed changes the next, and a
test that fetches the same instant twice gets different answers.

**At scale.** Determinism is the reason this mock cannot substitute for real data
in Phase 3. Real GPS is noisy in ways that are not a pure function of anything,
and inference tuned against smooth synthetic movement will not survive contact
with the real feed. Recorded real fixtures are the intended complement, not a
replacement for the simulator.

---

## ADR-0021: Unusable entities are dropped and counted, never written under a guessed key

**Status:** Accepted

**Decision.** When a feed entity is missing something required to key it, the
entity is skipped, a counter is incremented, and the reason is recorded in the
JSON log line for that poll. Where a missing field has a safe substitute, the
substitute is used and the substitution is itself reported.

Specifically: a vehicle with no id falls back to the entity id, and is dropped if
that is empty too. A vehicle with no timestamp falls back to the feed header
timestamp, reported as `ts_from_header`. A prediction with no `stop_sequence` is
dropped, because GTFS-Realtime permits identifying a stop by `stop_id` alone and
resolving that to a sequence requires the static schedule, which is Phase 2.

**Why.** Every one of these fields is optional in the specification, so a
conforming feed may omit them, and the collector has to keep running when it
does. The alternative to dropping is inventing a key, and an invented
`stop_sequence` would corrupt the Phase 4 horizon lookup in a way that is
invisible: the query would return a prediction for the wrong stop rather than
returning nothing. Silent wrong answers are worse than a recorded gap.

Counting rather than merely skipping is the other half of the decision. A drop
that leaves no trace is indistinguishable from a feed that simply had less data,
which would make a parser regression impossible to notice.

**Rejected.** Failing the whole poll when any entity is unusable, which would let
one malformed record discard several hundred good ones. Also rejected: writing
partial rows with nulls in the key columns, which the primary key forbids anyway,
and which would have meant dropping the primary key.

**Update after the key arrived.** The `no_stop_sequence` case turned out to be
the norm rather than an edge case: the real feed never sends `stop_sequence`, so
this fallback was discarding 100% of predictions. It is now resolved at ingest by
ADR-0033. The `start_date` fallback also applies universally, since the real feed
omits `start_date` on every entity, so every service day is currently inferred from
the observation time. That remains wrong for a trip observed after midnight and is
Phase 3 work.

**At scale.** `ts_from_header` is the fallback that most deserves watching: it is
safe for deduplication but it collapses every vehicle in a poll onto a single
instant, which would bias the Phase 3 interpolation that assumes per vehicle
report times. If it ever appears against the real feed it needs investigating
rather than tolerating. The `no_stop_sequence` counter is the direct signal for
whether Phase 2 is a prerequisite for Phase 4 or merely useful to it.

---

## ADR-0022: The health endpoint reports unhealthy only when every feed is stale

**Status:** Accepted

**Decision.** `/healthz` returns 503 when no feed has succeeded within
`HEALTH_STALE_AFTER_SECONDS`, and 200 when at least one has. A single failing
feed does not make the process unhealthy.

**Why.** This endpoint answers one question: should a supervisor restart this
process. One feed succeeding proves the process is alive and that its event loop,
network, and database all work, so a restart would fix nothing and would throw
away the in memory prediction cache plus any poll in flight. A single feed
failing is a data quality problem, and `poll_log` already records it per feed
with a status and an HTTP code, which is the right place to notice it.

**Rejected.** Requiring every feed to be healthy. That conflates two different
questions, and under it a sustained outage on one MTS endpoint would cause a
restart loop that damages collection on the endpoint that is still working.

**At scale.** This means the endpoint cannot be the only alert. Per feed
staleness has to be alerted on separately from `poll_log`, which is what the
CloudWatch alarms in Phase 7 and the RUNBOOK entries are for. The endpoint is a
liveness probe, not a monitoring system.

---

## ADR-0023: The API key is kept out of logs, not just out of git

**Status:** Accepted

**Decision.** Three measures, together. `Settings.mts_api_key` is declared with
`repr=False` so it cannot appear in a dataclass repr or a traceback. Poll failure
logs use `redacted_feed_url`, which substitutes the key with `REDACTED`. The
`httpx` and `httpcore` loggers are pinned to WARNING regardless of the configured
log level.

**Why.** The charter says never commit secrets, and `.env` is gitignored from the
first commit, but git is only one of the ways a key escapes. The MTS feed passes
the key as a URL query parameter, and httpx logs every request URL at INFO. With
the collector running continuously under launchd and appending to
`~/Library/Logs/ontime-sd/collector.log`, that would have written the key in
plaintext to disk twice every 30 seconds, indefinitely, in a file no one thinks
of as sensitive.

This was found by running the collector end to end and reading its actual log
output, not by reading the code. The lines were visible in the mock run, where
there is no key, which is exactly why it would have been easy to ship: nothing
looks wrong until the real key is configured.

**Rejected.** Turning the log level up to WARNING globally, which would also
silence the poll lines that are the point of having logs. Also rejected: scrubbing
the key from log output in the formatter, which sounds thorough but is a blocklist
of one known secret applied after the fact, and would silently stop working if the
key were ever passed a different way.

**At scale.** A URL query parameter is a poor place for a credential and this is
mitigation, not a fix, since the key can still surface in anything else that sees
the URL, such as an HTTP proxy or a crash reporter. Any future library that logs
requests needs adding to the silenced list, so there is a test asserting a real
request does not put the key in captured log output.

---

## ADR-0024: Every static row is tagged with feed_version, and versions are retained

**Status:** Accepted

**Decision.** Every static GTFS table is keyed on `feed_version` first, where
`feed_version` is the sha256 of the downloaded zip. Old versions are never deleted
by the loader. A `feed_versions` registry holds the download metadata and
`loaded_at`.

**Why.** MTS republishes this feed periodically, and a trip's stops and times can
change between publications. Phase 4 compares what MTS predicted against what
happened, which only means something if the schedule used is the one that was in
effect at the time. With a single current schedule, an evaluation run today and
the same run next month would silently produce different numbers from the same
collected data, and there would be no way to tell which was right. The project
metric has to be reproducible or it is not a metric.

The sha256 is the key rather than MTS's own `feed_info.feed_version` string, which
is free text ("Generated on 20260521 @ 1307142 merged with...") and carries no
uniqueness guarantee. MTS's string is stored alongside it, because that is what
MTS support would ask about.

**Rejected.** Replacing the whole schedule on each load. Simpler queries, no
`feed_version` in any join, smaller database. Rejected because it makes historical
analysis irreproducible, which is the one thing Phase 4 cannot give up. Also
rejected: keeping versions but pruning old ones on a schedule, which adds a
retention job to build and reason about before there is any evidence growth is a
problem.

**At scale.** A full load is about 1.62M rows, measured. At MTS's roughly monthly
cadence that is around 20M rows a year, which is unremarkable for Postgres but
does mean every Phase 3 and 4 query must filter on `feed_version` or it will read
every version at once. Foreign keys cascade from `feed_versions`, so pruning a
version later is a single delete.

---

## ADR-0025: GTFS times are stored as integer seconds past service-day midnight

**Status:** Accepted

**Decision.** `stop_times.arrival_seconds` and `departure_seconds` are integers
counting from service-day midnight, and may exceed 86400.

**Why.** GTFS times are relative to the service day, not the calendar day, so a
trip that departs at 11:30pm and arrives after midnight has an arrival time of
24:30:00 or later. This is not a theoretical edge case: in the feed measured while
building this, **11,432 `stop_times` rows are at hour 24 or later** and the
largest value is 27:36:00. A `time` column cannot represent any of them, and a
`timestamp` would require inventing a date before the service day is known.

Integers also make the arithmetic Phase 3 and 4 need trivial. Travel time between
two stops is a subtraction, with no timezone or daylight saving handling in the
hot path.

**Rejected.** `time` columns, which cannot hold 27:36:00 at all. `interval`, which
can, but is heavier and invites accidental mixing with timestamps. Storing the
original `HH:MM:SS` text and parsing at query time, which pushes a parse into
every consumer and makes indexing useless.

**At scale.** Converting a service-day offset to an absolute instant still needs
the service date and the agency timezone, which is why `service_dates` exists and
why the conversion belongs in one place rather than in each caller. Daylight
saving means a service day is not always 86400 seconds long, and that correction
is Phase 3's problem to handle explicitly rather than something this
representation can hide.

---

## ADR-0026: shape_dist_traveled is converted from miles to metres at load time

**Status:** Accepted

**Decision.** `shape_dist_traveled` from both `shapes.txt` and `stop_times.txt` is
multiplied by 1609.344 and stored as `shape_dist_traveled_m`.

**Why.** The GTFS specification does not mandate a unit for this field, so it had
to be determined rather than assumed. Summing haversine distance along the six
longest shapes and comparing against the declared value matched to 0.0%: shape
`891_2_11` measures 142.00 km, or 88.23 miles, and declares 88.22. It is miles.

Converting at load means one unit exists in the database. Phase 3 computes
distances between GPS points, which is naturally metres, and then compares them to
stop positions along the shape. A unit mismatch there is a factor of 1609 and it
would not look like a unit error, it would look like vehicles teleporting or never
reaching their stops, discovered deep inside inference rather than at the boundary.

**Rejected.** Storing the source value unchanged and converting in each consumer,
which is the same decision made once per caller instead of once in total, with the
failure mode being silent. Also rejected: storing both, which doubles the chance
of a query picking the wrong column.

**At scale.** This assumes MTS keeps publishing miles. The `network` marked test
checks the real feed still has the column, but not the unit, because that needs the
geometric comparison. If MTS ever switched to metres the loader would silently
inflate every distance by 1609, so the geometry check belongs in the verification
step of any future feed format change.

---

## ADR-0027: service_dates is materialized at load rather than computed per query

**Status:** Accepted

**Decision.** At load time, expand `calendar.txt` weekday patterns across their
date ranges, apply `calendar_dates.txt` exceptions, and store the result as
explicit `(feed_version, service_date, service_id)` rows.

**Why.** "Which trips ran on this date" is the single most common question Phases 3
and 4 ask, and answering it from the raw GTFS tables means reimplementing weekday
bitmap expansion plus two kinds of exception in every query that asks. That logic
is easy to get subtly wrong in ways nothing notices: an exclusive range boundary,
or exceptions applied in the wrong order. Doing it once, in one tested function,
means every caller gets the same answer.

It is also cheap. The real feed expands to 3,582 rows, which is nothing, and the
work happens once per load instead of once per query.

Correctness was verified against the real feed rather than only against fixtures:
a Sunday-only service expanded to 13 dates, all Sundays, and independently MTS's
own `service_name` field for that service reads "13 Su". Every
`exception_type=2` date is absent from the result and every `exception_type=1`
date is present.

**Rejected.** A SQL view, which keeps the logic in one place but re-runs the
expansion on every query and cannot be indexed usefully. A helper function in
Python that callers must remember to use, which is a convention rather than a
guarantee.

**At scale.** These rows are derived, so they must be rebuilt whenever a feed
version is loaded and never edited by hand. A service defined purely through
`calendar_dates` with no `calendar.txt` row is handled, because a feed is allowed
to express service that way.

---

## ADR-0028: Bulk loading uses copy_records_to_table over a lazy generator, in chunks

**Status:** Accepted

**Decision.** Rows are transformed in Python generators and loaded with
`asyncpg.copy_records_to_table` in batches of 50,000.

**Why.** `stop_times.txt` is 74 MB and 1.37M rows, so nothing may hold the file in
memory. `zipfile` plus `csv.DictReader` streams it, the mapper is a generator
expression, and the chunker pulls only enough rows to fill one batch, so peak
memory is a function of the chunk size and not of the feed. The measured load is
1.62M rows in 16.6 seconds.

Chunking rather than handing the whole generator to one COPY call bounds memory
explicitly rather than depending on the driver's internal buffering, and gives a
natural place to report progress per table.

**Rejected.** `executemany`, which is one round trip per row and would take
minutes rather than seconds at this size. COPY of the raw CSV into a staging table
followed by a SQL transform, which is fast and keeps the work in the database, but
puts the time and unit conversions in SQL where they cannot be unit tested. Those
two conversions are the only real logic in the loader and they carry the
consequences described in ADR-0025 and ADR-0026, so they belong in tested Python
functions.

**At scale.** One array of records per chunk means the parameter payload is bounded
by chunk size, so a much larger feed needs no change. If load time ever matters,
the next move is dropping the secondary indexes before the load and rebuilding
them after, which is a bigger change than it sounds because it must stay inside the
one transaction.

---

## ADR-0029: A feed version loads in a single transaction

**Status:** Accepted

**Decision.** The `feed_versions` insert, every table's COPY, the `service_dates`
expansion, and the final `loaded_at` update all happen in one transaction.

**Why.** A partially loaded schedule is worse than no schedule, because it looks
like data rather than like a failure. Trips present without their stop times would
make Phase 3 silently skip trips, and the symptom would appear as missing arrivals
rather than as a loader error. All or nothing removes that state from existing.

It also makes retries free. A failed load leaves the previous version in place and
untouched, so the scheduled job can simply try again next week, and a malformed
feed from MTS costs nothing but a `gtfs_load_log` row.

**Consequences.** `loaded_at` is set inside the same transaction, so it is never
observably null: a crash leaves no row at all rather than a row marked unloaded.
That is stronger than the half loaded detection originally planned, and the
column's remaining value is recording when the load completed. This differs from
the Phase 2 plan, which expected to observe a null `loaded_at` after a kill, and
the plan was wrong rather than the implementation.

**At scale.** One transaction inserting 1.62M rows holds a snapshot and generates
WAL for its duration, measured at under 17 seconds. That is acceptable weekly. If
a feed ever grew large enough that the transaction duration interfered with
autovacuum or replication, loading into per version partitions and attaching them
would be the way out.

---

## ADR-0030: Only the GTFS files the metric needs are loaded

**Status:** Accepted

**Decision.** `agency`, `routes`, `stops`, `trips`, `stop_times`, `shapes`,
`calendar`, and `calendar_dates` are loaded. `fare_attributes`, `fare_rules`,
`fare_media`, `fare_products`, `fare_leg_rules`, `fare_transfer_rules`,
`fare_capping`, `rider_categories`, `transfers`, `networks`, and
`route_networks` are ignored.

**Why.** None of them affect when a bus arrives, which is the only question this
project answers. Loading them would add tables to migrate, map, and test for no
movement toward the metric.

**Rejected.** Loading the whole archive for completeness. There is a real argument
for it, that the data is already downloaded and a future feature might want fares,
but that is speculative and the cost is paid now.

**At scale.** Adding one later is a migration plus a `TableSpec` entry, because the
loader is driven by a table of specs rather than by hand written code per file.
`transfers.txt` is the most likely future addition, since transfer time matters for
trip planning, though not for arrival prediction.

---

## ADR-0031: The schedule refresh is a separate scheduled agent, not part of the collector

**Status:** Accepted

**Decision.** A second launchd agent runs the loader on a weekly schedule, with
its own `gtfs_load_log` table, separate from the collector process.

**Why.** The collector is the process that must never stop, because the realtime
data it captures cannot be recovered later. The loader runs once a week, handles an
8 MB download, and holds a long transaction. Putting that work inside the collector
would mean a loader bug, a malformed feed from MTS, or a long running transaction
could disturb collection, and there is no upside to the coupling: the two have
nothing in common except the database.

Separate logs for the same reason as ADR-0018. A loader that quietly stopped
running looks exactly like a feed that never changed, unless the skipped runs are
recorded as well as the successful ones.

**Rejected.** A periodic task inside the collector, which shares a failure domain
for no benefit. A manual command only, which is simplest and was the original
recommendation, but leaves the schedule silently stale as soon as anyone forgets.
Cron, which has no supervision and no logging story.

**At scale.** Two unattended agents on a development laptop is the real cost here,
and both inherit the sleep gap problem from ADR-0015. A missed weekly run matters
far less than a missed poll, since the schedule changes monthly at most, and
launchd fires a missed calendar interval once the machine wakes.

---

## ADR-0032: Phase 2 is a pure loader and changes nothing about realtime interpretation

**Status:** Accepted

**Decision.** Phase 2 downloads, parses, and loads. It does not change the
collector, and it does not reinterpret any already collected row.

**Why.** Loading the schedule makes two documented gaps fixable, both from
ADR-0021: a trip's service day can now be resolved properly instead of inferred
from the observation time, and a `stop_id` with no `stop_sequence` can now be
looked up in `stop_times`. Both are tempting to fix here and both are the wrong
thing to do in this phase.

They are not mechanical lookups, they are judgment calls about real feed behaviour
that cannot be made until the API key arrives and the actual trip update shape is
known. They also belong to arrival inference and evaluation, which are Phases 3 and
4, and which Andrew writes himself. Doing them here would mean guessing now and
constraining those phases to the guess.

**Rejected.** Wiring the lookups into the collector's parse path immediately, which
would reduce dropped rows from the moment the key arrives, at the cost of deciding
inference semantics inside a loader PR.

**Outcome.** The real feed always omits `stop_sequence`, so the second case is
what happened: Phase 2 is a hard prerequisite, and the repair became urgent rather
than deferred. It is implemented in ADR-0033. The service day repair is still
deferred to Phase 3 as originally intended.

---

## ADR-0033: stop_sequence is recovered by aligning the feed's stop order against the schedule

**Status:** Accepted

**Decision.** The real MTS trip update feed never sends `stop_sequence`. It is
recovered at ingest by walking the feed's ordered `stop_id` list against that
trip's scheduled `stop_times` in order, never going backwards, and taking the next
matching stop at or after the current position. Rows that cannot be aligned are
dropped and counted by reason.

**Why.** This was measured against the real feed the day the API key arrived, and
the measurement inverted an assumption the project had been carrying.

CLAUDE.md recorded an unverified assumption that the OneBusAway feed might send a
single `stop_time_update` with a `delay`. It does not: it sends per stop arrival
times, averaging 17.1 stop time updates per trip across 452 trips. That part was
good news and confirmed the `predictions` schema.

The bad news was that `stop_sequence` appears zero times in the entire feed, and it
is part of the `predictions` primary key. Running the existing parser against the
real feed extracted **0 rows and dropped 7,751**, every one for `no_stop_sequence`.
Every prediction MTS publishes was being discarded. This is the risk ADR-0021
flagged and ADR-0032 said would determine whether Phase 2 was merely useful or a
hard prerequisite. It is a hard prerequisite.

`stop_id` alone cannot substitute for the sequence. Measured against the loaded
schedule, **3,350 trips (7.2%) call at the same stop twice**: trip 19261672 calls
at stop 94031 at both sequence 1 and sequence 4. Keying on `stop_id` would merge
two genuinely different arrivals into one row, and Phase 4 would then compare a
prediction against the wrong arrival, silently.

Ordered alignment resolves that, because the feed lists a trip's remaining stops in
order. Verified on live data: trip 19585343 resolved stop 91039 to sequences 1 and
53, and trip 19591500 resolved stop 98088 to 47 and 51. Every one of 8,243 stored
predictions matched the schedule exactly on `(trip_id, stop_sequence, stop_id)`,
with zero mismatches.

**Rejected.** A plain `stop_id` to `stop_sequence` lookup, which is simpler but
ambiguous for those 7.2% of trips. Re-keying `predictions` on `stop_id`, which
needs no schedule at ingest but collapses repeated visits and corrupts the Phase 4
comparison for the affected trips. Inferring the sequence from the position within
the feed's list, which is wrong the moment a trip is under way, because the feed
only carries remaining stops.

**Consequences.** Prediction ingest now depends on a loaded schedule, so Phase 2 is
a prerequisite for collecting anything from the trip updates feed. When no schedule
covers the service day, rows are dropped as `no_schedule_loaded` rather than
silently, because that is an operator problem.

A per trip lookup is cached in memory. The real feed repeats the same 450 or so
trips every 30 seconds, so without the cache this would be 450 queries per poll for
data that does not change within a service day. Measured at one lookup per trip per
poll cycle, served from cache thereafter.

The active `feed_version` is resolved once per process. A schedule loaded by the
weekly agent is therefore not picked up until the collector restarts. That is
accepted: schedules change monthly at most, and re-querying every poll to catch a
monthly event is the wrong trade.

**At scale.** 93.8% of live predictions resolve. Of the 6.2% that do not, 487 of
500 are stops the realtime feed reports which the static schedule does not list for
that trip at all, and only 13 are ordering failures. That residue is a disagreement
between MTS's own realtime and static data, not something this alignment can fix,
and those stops will simply have no baseline in Phase 4. It is worth re-measuring
after each schedule reload, since a fresher schedule may agree more closely.

The alignment also assumes the feed's stop list is a subsequence of the scheduled
list. A genuinely re-routed trip breaks that assumption, and the 13 out of order
cases are most likely exactly that.

---

## ADR-0034: The mock defaults to the shape the real feed actually sends

**Status:** Accepted

**Decision.** `MOCK_FEED_SHAPE` selects the mock's output. The default, `mts`,
emits only what the real MTS feed was measured to send. `rich` populates every
optional field, keeping the parser's fallback paths under test. The `single_delay`
style is deleted.

**Why.** The mock was more generous than reality, and that cost real damage twice.

It emitted `stop_sequence` on every `stop_time_update`. The real feed never sends
it. So the collector passed every test while dropping 100% of real predictions,
and `poll_log` showed healthy `ok` polls throughout. The failure was invisible
until the parser was run against the real feed by hand.

It also modelled prediction drift on a 120 second cycle, which made change-only
storage look about 99% effective. Measured against the real feed it is about 78%,
which is the difference between the "thousands of rows per day" claimed in
ADR-0005 and the roughly 3.3 million per day actually observed.

Both mistakes share one cause: a mock written from the specification rather than
from the feed, used as evidence about the feed. The default now mirrors
measurement. Specifically absent in `mts` shape, because the real feed omits them:
`stop_sequence`, `start_date`, `schedule_relationship`, `bearing`, `speed`,
`current_stop_sequence`, `current_status`, and `occupancy_status`. `delay` appears
on about 0.4% of stop time updates, matching the 30 of 7,750 observed.

**Rejected.** Replacing the output with the real shape only, deleting the richer
variant. Simpler and more honest about MTS, but it drops coverage of the parser's
optional field handling, which a conforming feed may exercise and which already
contains real fallback logic. Keeping both, with the realistic one as the default,
costs one branch.

Also rejected: leaving the mock alone now that the real feed is available. The mock
is what runs in CI, where no API key exists, so it remains the thing most tests
actually exercise.

**Consequences.** Predictions from the default shape now require a loaded schedule
to resolve, exactly as in production. Three collector tests that assert predictions
land therefore use `rich`, because the simulator's synthetic trip ids do not appear
in any GTFS fixture. The resolution path itself is tested against a real loaded
schedule in `tests/test_trip_stops.py`.

**Known gap.** The mock describes a world the GTFS fixture does not: its route,
trips, and stops share no identifiers with the static fixture, so the full
realtime-plus-schedule pipeline cannot be exercised end to end offline. The fix is
for the simulator to emit a matching static GTFS archive from its own route. That
is worth doing before Phase 4, since Phase 4 joins the two together and would
otherwise be testable only against live data.

---

## ADR-0035: The service day is derived from the schedule, not the observation clock

**Status:** Accepted

**Decision.** For each observation, candidate service days are the local date and
the day before. The instant is expressed as seconds past each candidate's midnight
and the candidate whose scheduled window contains it wins, with grace margins of
15 minutes early and 60 minutes late. The local date is preferred when both fit and
is the fallback when the trip has no schedule.

**Why.** The real MTS feed omits `start_date` on every entity, so it has to be
derived, and trip identity in GTFS-Realtime is `(start_date, trip_id)`. The
original fallback used the observation date, which is correct for the great
majority of pings and silently wrong for every trip that crosses midnight.

Measured: trip 19627988 is scheduled 23:35 to 24:01. Its pings after midnight were
filed under the following service day, together with the next night's run of the
same trip id, producing a single trip record spanning 23.8 hours. 199 trip records
were affected, covering 18,918 pings. Arrival inference cannot do anything sensible
with a track that appears to jump a day, so this had to be fixed before Phase 3
rather than worked around inside it.

The margins are asymmetric because buses run late far more readily than early.

**Rejected.** Having inference skip trips whose observed window far exceeds their
scheduled duration. Cheap, and it would have hidden fewer than 1% of trips, but it
leaves wrong data in the database for every later phase to rediscover. Also
rejected: using the vehicle's own report time without reference to the schedule,
which is what was already wrong.

**Consequences.** Prediction ingest must resolve the service day before grouping by
trip, since `start_date` is part of both the grouping key and the primary key:
grouping first would split one run across two days.

`vehicle_positions` was backfilled, moving 11,352 rows and reducing implausible
trip records from 210 to 67. That column is not part of its primary key so the
update cannot collide. `predictions.start_date` **is** part of its primary key, so
a backfill there risks conflicts and was deliberately not done.

**At scale.** The 67 remaining implausible records are buses running more than an
hour behind, or still reporting a finished trip while sitting at a layover: median
61 minutes past the scheduled end. Those correctly belong to the day they started.
Daylight saving means a service day can be 23 or 25 hours long, which this handles
because the comparison is against the candidate's own midnight; both transitions
are covered by tests.

---

## ADR-0036: Arrivals are reconstructed by projecting GPS onto the route shape

**Status:** Accepted

**Decision.** Arrival inference runs in four stages, each a pure function: project
each ping onto the route shape to get a distance along the route, build a
monotonic distance versus time track, find the ping pair bracketing each stop and
interpolate the crossing time, and detect dwell where a vehicle was seen stationary
at a stop.

**Why this approach.** It is the only one the data supports. The real feed sends a
vehicle id, a trip id, a coordinate and a timestamp. There is no speed, no bearing,
and no `current_stop_sequence` or `current_status`, so there is no shortcut such as
"the feed says it is approaching stop 7". Geometry is all that is left.

What makes it tractable is that MTS populates `shape_dist_traveled` on both shapes
and stop times, so every stop already has a known distance along its route. The
hard geometric problem reduces to projecting a point onto a polyline and comparing
one number against another.

**Key choices, and why.**

*Forward bounded search rather than global nearest point.* A loop route passes the
same coordinate twice, so a global search would snap a late fix back to the earlier
pass. The search window runs from slightly behind the previous fix to as far ahead
as the elapsed time allows at 35 m/s. This also bounds the cost: a global search
would be 40 pings times 2,000 shape points per trip.

*Distance is clamped non-decreasing.* GPS noise makes the raw projection wobble
backwards, and a wobble would otherwise produce an arrival earlier than the one
before it. Clamping is counted rather than silent, so noise stays measurable:
18,980 clamps over one day of real data.

*Fixes more than 150 m off route are dropped.* A detour, a deadheading vehicle, or
a bad fix. Snapping it would invent a position on a route the vehicle was not on.
12,397 pings dropped over one day.

*Stops with no bracketing pair produce no arrival.* Nothing is extrapolated. With
ping gaps reaching 843 seconds at p99, extrapolation would manufacture
plausible-looking times that are badly wrong, and Phase 5 would train on them. A
missing label costs one row; a wrong label corrupts the model. 40,884 stops were
skipped over one day, against 176,781 arrivals produced.

*Dwell takes precedence over interpolation.* A vehicle waiting at a stop reports
several fixes in one place, and interpolating across that cluster would place the
arrival in the middle of the wait rather than at its start. The start is what a
rider experiences as the arrival. 16,776 of 176,781 arrivals were dwell detected.

**Validated on real data,** one service day, 7,142 trips in 25 seconds:

- **0 monotonicity violations** across 176,781 arrivals, so no projection ran
  backwards.
- Implied segment speeds: median 5.8 m/s, p95 12.6 m/s, which is right for urban
  buses including stops. 91 of 169,879 segments implausible.
- Delay against schedule: p10 -1.3 min, median +1.3 min, p90 +5.9 min. A credible
  transit lateness distribution rather than something symmetric or wild.
- **Cross-checked against MTS.** For 170,961 arrivals, comparing against MTS's own
  final prediction for the same stop gives a **median absolute difference of 35
  seconds**, p90 137 seconds. Two independent estimates of the same event agreeing
  that closely is the strongest evidence available that the inference is sound.

**Important caveat on that last figure.** 35 seconds is a measure of *this
inference's* credibility, not of MTS's accuracy. It compares against MTS's final
prediction, made moments before the arrival, which is trivially easy to get right.
The project metric is error at 1, 5, 10 and 20 minutes out, which is Phase 4 and
will be far larger.

**At scale.** 1% of cross-checked arrivals disagree with MTS by more than 10
minutes, and the mean signed difference of 302 seconds is driven by that tail
rather than by any central bias. Those cases are worth examining before Phase 5
trains on them, and `ping_gap_seconds` is the first thing to filter on.

A trip served by two vehicles is a mid route swap, and mixing two buses' GPS would
produce a track that teleports. The vehicle with more fixes is taken as the one
that ran it and the other is skipped: 32 over one day.

---

## ADR-0037: How MTS prediction error is defined and measured

**Status:** Accepted

**Decision.** For an arrival that actually happened at `A` and a horizon `h`, the
prediction scored is the most recent `predictions` row for
`(start_date, trip_id, stop_sequence)` whose `observed_at` falls in
`[A - h - 2 hours, A - h]`. Error is `predicted arrival minus A`, signed, with the
absolute value stored alongside. The headline figure uses only arrivals that have a
prediction at every horizon, and only arrivals whose Phase 3 ping gap was 3 minutes
or less.

**The horizon is measured back from the actual arrival, not the predicted one.**
"Twenty minutes before the bus really came, what was MTS saying" is what a rider
experiences. Measuring back from the predicted arrival is self-referential: the
worse a prediction, the further the evaluation point drifts from the real event, so
bad predictions would be graded at a more forgiving moment.

**The most recent prediction at or before the cutoff is the one in force.** Because
predictions are stored change-only (ADR-0005), that row may have been written much
earlier, and no row in between means MTS did not change its mind. This is the
lookup the Phase 2 tests already proved runs as a backward scan of the
`predictions` primary key.

**A prediction more than two hours stale is rejected.** Legitimate pairs have a
median prediction age of 4.1 minutes and p95 of 23.4 minutes, so this excludes
nothing real. It exists because a prediction MTS has not revised in hours is a
leftover rather than a live estimate, and because of the bug below.

**Horizons are compared on a common subset.** Availability falls from 94.7% at one
minute to 58.4% at twenty, so scoring each horizon over whatever it has would
compare different populations and make the horizon trend meaningless. A second
table reports all available pairs, which answers "how wrong is MTS overall" rather
than "how does error grow with lead time".

**The headline filters to well observed arrivals.** 24.6% of Phase 3 arrivals were
interpolated across ping gaps over 10 minutes and carry real uncertainty of their
own. Including them measures this project's GPS coverage as if it were MTS's error.

### The result

Comparable subset, well observed arrivals, N = 198,878 per horizon, five service
days:

| Horizon | MAE | Median | p90 | Bias |
| --- | --- | --- | --- | --- |
| 1 min | **0.90 min** | 0.62 | 1.65 | -0.12 |
| 5 min | **1.36 min** | 1.02 | 2.80 | -0.24 |
| 10 min | **1.70 min** | 1.27 | 3.60 | -0.45 |
| 20 min | **2.23 min** | 1.62 | 4.85 | -0.94 |

This is the baseline Phase 5 has to beat.

### A bug worth recording, because of how it presented

The first run produced an MAE of 6.45 minutes at the one minute horizon, with a p90
of 1.70 minutes. **A mean above the 90th percentile is structurally impossible for a
well behaved distribution**, and that inconsistency is what exposed the fault
rather than any individual number looking wrong. Had the mean been merely high it
would have been easy to accept.

The cause was a residual service-day misalignment. Phase 3 backfilled
`vehicle_positions.start_date` but deliberately skipped `predictions.start_date`,
on the grounds that it is part of that table's primary key and a moved row might
collide. So for the 88 trips scheduled entirely past midnight, arrivals sat on the
corrected service day while predictions still sat on the wrong one, and the join
matched the previous night's run of the same trip id. 808 pairs picked up errors of
roughly 24 hours, which destroyed the mean while leaving the median untouched.

The deferred caution turned out to be unfounded: 44,870 rows needed moving and
**zero would have collided**, because `observed_at` is also in the key and the two
runs are 24 hours apart. Had the backfill been done when the rest was, this would
never have arisen. The lesson is that deferring a fix on an unmeasured risk is
itself a risk, and measuring it took one query.

### What the data says beyond the headline

- **Error grows with lead time**, roughly 0.9 to 2.2 minutes from one to twenty
  minutes out. That is the shape the project predicted and is the room a model has
  to work in.
- **MTS runs slightly optimistic, increasingly so with horizon**: bias moves from
  -0.12 to -0.94 minutes, meaning it predicts arrivals a little earlier than they
  happen. A consistent bias is the cheapest thing for a model to correct.
- **Rail is predicted far better than road.** The best routes are 530 (Green Line,
  0.90 min) and 510 (Blue Line, 1.02 min), both trolley lines. The worst is 894
  (Morena/Campo to El Cajon, 4.48 min), a long rural bus route. Trolleys do not sit
  in traffic.
- **The afternoon peak is the hardest window**, 1.89 minutes MAE for 15:00 to
  18:00, against 1.30 minutes after midnight.
- **Label noise is material at short horizons and not at long ones.** At one minute,
  MAE is 0.90 on tight labels and 1.95 on poor ones; at twenty minutes it is 2.23
  against 2.73. Close in, this project's own GPS gaps dominate the measurement;
  further out, MTS's error does. That is an argument for improving collection
  coverage before trusting any short horizon result.

**At scale, and what this number is not.** Five service days at 35 to 70%
collection coverage. The method is sound and the figures are real, but they are a
preliminary sample, not a published statistic. Routes with few observed trips are
noisy, which is why the per route tables require at least 200 pairs. There is **no
weekend data at all**, because collection began on a Monday, so the weekday versus
weekend split the charter asks for cannot yet be computed. Re-running over several
weeks of good coverage is the first thing to do before quoting these numbers
anywhere.

---

## ADR-0038: Three predictors, one table, and the leak that nearly produced a false result

**Status:** Accepted

**Decision.** Three predictors are scored against MTS by writing into
`prediction_errors` with a `source` column, so the head-to-head is one `GROUP BY`
over one population scored by one definition:

- `persist_delay`: scheduled arrival plus however late the vehicle already is
- `segment_mean`: anchor arrival plus the historical mean travel time of each
  segment ahead, the charter's specified baseline
- `lgbm`: gradient boosting on features known at the cutoff, L1 objective to match
  the metric being reported

All three forecast from the same **anchor**, the last stop whose arrival was
knowable at the cutoff. The split is time-based: train on 2026-09-28 to 09-30, test
on 10-01 to 10-02.

`persist_delay` exists because it is the honest obvious thing. A gradient boosted
model that beats MTS but loses to "assume it stays as late as it is now" has
demonstrated nothing, and a single headline number would hide that.

### The leak, which is the most important thing in this record

The first honest-looking run said the model beat MTS at every horizon: **0.63
against 0.93 minutes at one minute out, a 32% reduction.** That is a suspicious
result, because at one minute out MTS can see the vehicle in real time while this
model sees only the previous stop. So it was tested rather than published.

The anchor was being selected on `arrived_at <= cutoff`. But an arrival time is
**inferred**, by interpolating between the two pings that bracket the stop (Phase
3, ADR-0036), so it only becomes knowable once the *later* ping has been received.
Selecting on `arrived_at` alone let a prediction use a timestamp that was itself
computed from GPS received after the cutoff.

Restricting to anchors whose interpolation window had closed before the cutoff
changed the picture completely:

| Horizon | MTS | lgbm, loose anchor | MTS | lgbm, strict anchor |
| --- | --- | --- | --- | --- |
| 1 min | 0.93 | **0.63** | 0.84 | 0.79 |
| 5 min | 1.39 | **1.18** | 1.32 | 1.34 |
| 10 min | 1.71 | **1.58** | 1.63 | 1.74 |
| 20 min | 2.19 | **2.20** | 2.16 | 2.43 |

The apparent win was the leak. The anchor condition is now
`arrived_at + ping_gap_seconds <= cutoff`, enforced in the one query that selects
anchors, with a test that builds an anchor whose window crosses the cutoff and
asserts it is refused.

**The general lesson.** The leak was not a careless mistake like feeding the model
its own label. It came from the labels being *derived* rather than observed, which
made "available at time T" a subtler question than it looks. Any pipeline that
infers its own ground truth has this hazard. The only reason it was caught is that
the result was too good for the information the model had, and that was treated as
evidence rather than success.

### The honest result

Test window only, comparable subset, well observed arrivals, N = 50,591 per
horizon. MAE in minutes:

| Horizon | MTS | persist_delay | segment_mean | **lgbm** |
| --- | --- | --- | --- | --- |
| 1 min | 0.93 | 1.23 | 0.96 | **0.89** |
| 5 min | 1.40 | 2.00 | 1.58 | **1.38** |
| 10 min | 1.77 | 2.77 | 2.10 | **1.73** |
| 20 min | 2.31 | 4.35 | 2.98 | **2.31** |

p90, where the model does rather better:

| Horizon | MTS | **lgbm** |
| --- | --- | --- |
| 5 min | 2.85 | **2.75** |
| 10 min | 3.78 | **3.55** |
| 20 min | 5.08 | **4.84** |

**This is parity, not a win.** The MAE improvements of 2 to 4% on five days of data
are inside the noise, and the project should not claim to beat MTS on this
evidence. The p90 improvement at longer horizons is the more interesting signal,
since it suggests the model handles the bad cases somewhat better.

### What the baselines show

- **`persist_delay` degrades fast with horizon**, 1.23 to 4.35 minutes. Current
  lateness is strong information for the next stop and decays quickly, which is
  exactly the behaviour expected and a useful sanity check on the anchor logic.
- **`segment_mean` is worse than MTS at every horizon.** It throws away the
  vehicle's current lateness entirely, which the comparison with `persist_delay` at
  one minute makes obvious. The charter specified it as the baseline; the data says
  it is the weaker of the two simple approaches except at long horizons.
- **`lgbm` beats both baselines at every horizon**, which is the minimum bar for the
  model being worth having at all.
- Bias: MTS -0.46, lgbm -0.34 minutes. Both predict slightly early; the model
  slightly less so.

**At scale.** Five service days at 35 to 70% collection coverage, and 1.8M training
rows drawn from only three of those days. The pipeline reruns with
`make model && make compare`, so the number improves as the collector keeps going,
which is the real deliverable here rather than today's figure. `model_runs` records
the window, features and parameters behind every run so a quoted number is
traceable. There is still no weekend data, so the weekday split remains uncomputable.

## ADR-0039: Viewer settings, and the cache key invariant they exposed

**Status:** Accepted

**Decision.** The constants that governed every figure are exposed to the viewer
in two groups. The prediction group carries the decisions this project argues
about: which horizon's measured bias drives the live correction, how many
observed arrivals are required before correcting at all, which arrivals count as
well observed, and which predictor sits beside MTS. The map group is
presentation only and changes no number.

Settings live in the viewer's browser, not on the server. They are a property of
who is looking, not of the deployment, and a server-side store would mean one
visitor's experiment changed what the next visitor saw.

Defaults are exactly the constants the API applies when no parameter is sent, so
a fresh viewer, a reset viewer, and the figures quoted in the README and in
ADR-0038 all agree.

### The bug this uncovered, which is the real content of this record

Three endpoints cached their aggregates under keys containing none of their
parameters:

```
cache.get("headline", ...)    cache.get("bias", ...)    cache.get("quality", ...)
```

With no parameters, that was correct. The moment any of them took a setting it
became a silent lie: changing the setting returned the *previous* setting's
numbers for up to the sixty second TTL, with nothing on screen to indicate it.
The failure is invisible by construction, because a plausible number appears and
the page looks like it responded.

This was confirmed rather than assumed. With the bare key restored, a request at
a 15 minute label filter returns the 3 minute filter's body verbatim, including
its `label_filter_seconds: 180` field, which is the tell.

**The invariant:** every cache key contains every parameter that changes the
result. A test asserts two different parameter values never share an entry, and
it fails if a key is ever shortened again.

**At scale.** The cache is per process and not shared between workers, so a
second API process would simply hold its own copy. The keys are low cardinality
because every parameter is drawn from a fixed choice list, which is also why the
choice lists are validated rather than free numeric input: an unbounded
`max_ping_gap` would let a visitor mint unbounded cache entries.

### An unknown predictor is rejected, not silently empty

`compare` is validated against the four known sources and refused with a 422.
Returning an empty column instead would read on screen as "the model has no data
here", which is a very different claim from "you asked for a predictor that does
not exist".

### Honesty markers

Exposing these knobs is only defensible if the page says when one has been moved
somewhere flattering. Two settings can improve the numbers while meaning less:

- **loosening the label filter** admits arrivals whose true time is barely known,
  which charges this project's own GPS interpolation error to every predictor,
  including MTS
- **lowering the minimum sample** fits a correction to a handful of observations

Either one raises a caution in the settings panel, on the evidence page and in
the stop arrivals panel, naming the specific reason. Any change at all shows a
banner and marks the settings control, so a screenshot of a configured app
cannot be mistaken for a screenshot of the project's actual result.

The point of exposing these is to let someone interrogate the result, not to let
the result be configured into looking good.

### Rejected alternatives

- **Leaving the constants hardcoded.** Simplest, and the honest figures were
  already published. Rejected because the interesting question about this project
  is how sensitive the result is to those choices, and the only convincing answer
  is to let someone move them and watch.
- **Server-side settings.** Rejected above: per viewer, not per deployment.
- **A shorter cache TTL instead of keyed entries.** Rejected because it narrows
  the window in which the page lies rather than closing it, and the lie is silent.
- **Free numeric inputs instead of choice lists.** Rejected for cache cardinality
  and because the offered values are the ones that mean something.
- **Two horizon controls**, one in settings and the evidence page's own selector.
  Rejected as two controls for one concept, which would diverge; the page now
  reads its horizon from settings and links to the panel.

### Verified

Against the live database rather than by inspection. Tightening the label filter
from 15 to 3 minutes moves MTS from 1.87 to 1.77 minutes MAE as the sample falls
from 79,188 to 50,591, because it stops scoring arrivals this project only knows
roughly. Raising the minimum sample to 2000 takes every correction to `none`.
At a one minute horizon the corrections shrink to a few seconds, which is the
expected shape: short horizons are easy, so there is little bias to correct.

## ADR-0040: A watchdog, because the outage that happened was silent

**Status:** Accepted

**Context.** Collection stopped for nine hours and nothing reported it. Docker
Desktop was not running, so Postgres was unreachable, so the collector exited at
startup and launchd restarted it every thirty seconds into the same failure,
writing 2.5 MB of identical tracebacks to stderr. The supervision worked exactly
as designed. The problem was that the design had no way to say "I have been
failing since 21:50".

This matters more here than in most systems, because the input is a live feed.
A web service that is down for nine hours serves errors and then recovers; a
collector that is down for nine hours loses nine hours of data that no retry can
ever recover.

**Decision.** Three changes, in increasing order of how much they actually fix.

1. **Docker Desktop `AutoStart` set to `true`.** It was `false`, and Docker was
   not a login item, so the database never returned after a reboot. With the
   container's existing `restart: unless-stopped`, the whole chain now recovers
   unattended: Docker starts at login, Postgres starts with it, and the
   collector's `KeepAlive` reconnects. This is the direct fix for the outage that
   occurred.

2. **A watchdog agent**, `sd.ontime.watchdog`, running every five minutes. It
   probes `/healthz` and posts a macOS notification when collection stops and
   again when it recovers.

   It deliberately does **not** restart anything. launchd already restarts the
   collector, and a second thing restarting it would race with the first. Its
   only job is to convert a silent failure into a visible one.

   It alerts only after two consecutive failed probes. A single failure is not an
   outage: the collector is restarted on reinstall and on crash, and `/healthz`
   is briefly unanswered each time. This was not theoretical, the first version
   fired a false alarm against its own installation. Two probes at a five minute
   interval means roughly ten minutes down before anyone is told, which is well
   inside the tolerance for a feed that publishes every thirty seconds.

3. **System sleep on AC.** The machine slept after one minute idle on AC as well
   as battery. The collector holds a `caffeinate` assertion for its lifetime
   (ADR-0015), but only for its lifetime, so a database outage drops the
   assertion, the machine sleeps a minute later, and nothing retries until
   someone opens the lid. A failure that puts the machine to sleep is a failure
   that cannot self heal. This requires `sudo pmset -c sleep 0` and is left to
   the operator rather than changed by the project.

**Rejected alternatives.**

- **Making the watchdog restart things.** Rejected above: it would race launchd,
  and auto remediation that papers over a fault makes the fault harder to see.
  The one exception considered was starting Docker when the engine is down, which
  `AutoStart` now covers more reliably and at the right moment.
- **Email or push alerts.** Rejected for now as infrastructure the project does
  not otherwise need. A local notification is enough on the machine the collector
  runs on, and Phase 7 replaces this with CloudWatch alarms once collection moves
  off the laptop.
- **Having the collector retry instead of exiting when the database is
  unreachable.** Tempting, and it would have kept the process alive and the
  `caffeinate` assertion with it. Rejected because launchd's restart is the
  simpler supervisor and the exit is honest; the real problem was not the exit
  but that nobody was told. Worth revisiting if the spool-to-disk idea below is
  ever built.

**What this does not fix.** Closing the lid still sleeps the machine, and no
user space assertion can override it. A laptop that travels cannot be a 24/7
collector, so these changes raise the ceiling rather than reach it. The real fix
is Phase 7: move collection to an always on host. A complementary idea, not
built, is to have the collector spool to local disk when Postgres is unreachable
and replay on reconnect, which would have saved the nine hours outright.

**At scale.** The watchdog is a five minute shell probe with no dependencies
beyond curl and osascript, and costs nothing. Its state file holds three fields
so that notifications fire on transitions rather than on every run, which is the
difference between an alert and a nuisance that gets muted.

## ADR-0041: The collector moves to AWS, with Postgres on the same box

**Status:** Accepted

**Context.** ADR-0040 raised the laptop's collection ceiling but could not reach
it. Closing the lid sleeps the machine and no user space assertion overrides
that, so coverage stays bounded by how often the laptop is open and docked.
Measured coverage over the first five service days was 35 to 67%. The model needs
weeks of continuous history, and the headline metric is computed over whatever
was collected, so coverage is the binding constraint on the whole project rather
than an operational inconvenience.

**Decision.** One `t4g.small` EC2 instance in `us-west-2`, running the collector
under systemd and Postgres in Docker on the same host, provisioned by Terraform
in `infra/`.

### Postgres on the instance rather than RDS

RDS is the production shape and gives automated backups and point in time
recovery for free. It was rejected for this project at this size:

- It is roughly 50% more per month, about $29 against $23, for a database with
  one writer and no availability requirement beyond "do not lose the data".
- The collector writes continuously and would pay a network hop per write
  instead of talking to localhost.
- The backup story is replaceable: a DLM policy takes daily snapshots of the
  data volume and keeps seven, which is the recovery objective this project
  actually has.

This is a defensible trade rather than the obviously correct one, and the thing
to be able to say about it is what would change the answer: a second writer, a
real availability requirement, or anyone else depending on the data.

### The data volume is separate from the instance

The database lives on its own encrypted EBS volume with `prevent_destroy`, not on
the root volume. The instance is disposable, and `user_data_replace_on_change`
means editing the bootstrap rebuilds it. The data is not disposable, because it
cannot be recollected. Keeping those two on separate volumes is what makes
"rebuild the box" a safe operation.

### The API key never enters Terraform state

The SSM parameter is created by hand and read through a data source rather than
managed as a resource. A `aws_ssm_parameter` resource would put the secret in
plaintext into `terraform.tfstate`, which is a file on the laptop and would then
have to be treated as a secret itself. The instance reads it at boot through its
IAM role, and the bootstrap script turns off shell tracing around the only line
that holds it.

### Alerting moves off the host

The local watchdog from ADR-0040 is not copied across. A watchdog running on the
host it watches cannot report that the host is gone. Instead a systemd timer
publishes seconds since the last successful poll to CloudWatch every minute, and
the alarm lives in CloudWatch where it survives the instance. Missing data is
treated as breaching rather than unknown, because a metric that stops arriving is
exactly what a dead collector looks like.

### Both collectors run during the cutover

The migration script merges rather than restores. Stopping the laptop first would
leave a gap, and a gap is permanent, so the cloud collector starts on an empty
database and the laptop's history is merged in underneath it afterwards. Every
table moved has a natural primary key, so the merge is `on conflict do nothing`
and is safe to run more than once.

Only the irreplaceable tables move: `feed_versions`, `poll_log`,
`vehicle_positions` and `predictions`. `prediction_errors`, `arrivals` and
`segment_stats` are recomputed on the far side, and the static GTFS tables are
re-downloaded, which avoids shipping 1.6 GB that can be regenerated.

**Rejected alternatives.**

- **A cheap VPS**, Hetzner or DigitalOcean, at a third of the price. Rejected
  because the charter specifies AWS with infrastructure as code, and for a
  portfolio project the deployment target is part of the artifact.
- **ECS or Fargate.** Rejected as the wrong shape: this is one long lived process
  with a local database, not a scalable service, and the container orchestration
  would be ceremony around a single task.
- **Keeping the laptop as a second collector after cutover.** Rejected because
  two writers to two databases produce two partial histories, and the merge only
  makes sense as a one time operation.
- **A NAT gateway and a private subnet.** Rejected on cost: a NAT gateway alone
  costs more per month than the entire rest of this stack, to protect one host
  whose only inbound rule is SSH from a single address.

**What this does not solve.** The API and the map are still local. Nothing here
deploys them, and the map is the thing a visitor actually sees, so Phase 7 is not
finished by this record. Retention is also unaddressed: 100 GB is four to five
months of runway at full coverage, and the alarm on the volume is a warning
rather than a plan.

**At scale.** Full coverage roughly triples the daily write volume relative to
the laptop's measured 35 to 67%, which is the point. Growth is about 0.55 GB a
day of raw capture. The first thing to break is disk, and the first mitigation is
a rollup of `vehicle_positions` older than the training window, since the model
reads segment aggregates rather than individual pings.

## ADR-0042: One distribution, two origins, and no CORS anywhere

**Status:** Accepted

**Context.** The application ran only on localhost, with Vite proxying `/api` to
a local FastAPI process. A portfolio project nobody can open is not finished, and
the thing that makes it credible to a stranger is a working link, not a
particular framework.

**Decision.** A single CloudFront distribution with two origins: the built React
app from a private S3 bucket, and the API from the EC2 instance that already runs
the collector and Postgres.

The frontend already fetched `/api/...` with relative paths, and the Vite config
had said for weeks that production would be same origin. Honouring that is what
makes everything else simple: no CORS configuration, no preflight requests, no
environment variable telling the client where the API lives, and no second
certificate. The frontend needed no code changes at all.

### Why the API shares the instance

A separate service for a read-only API would be a second thing to pay for and
operate. The API's only job is querying the database, the database is on this
box, and the query goes over localhost instead of the network. The honest limit
is that a traffic spike would make the API and the collector compete for the same
two cores, and the collector is the one that must never lose. That is acceptable
at portfolio traffic and would not be at real traffic, where the answer is a read
replica rather than a bigger box.

### The origin is not reachable directly

The instance accepts port 80 only from AWS's `cloudfront.origin-facing` managed
prefix list, not from `0.0.0.0/0`. A request therefore has to arrive through the
distribution, which is where HTTPS and the caching rules are. nginx on the box
proxies to uvicorn on localhost and returns a flat 404 for anything that is not
`/api/` or `/healthz`, so the origin serves nothing it does not have to.

The hop from CloudFront to the instance is plain HTTP. That is the trade for not
running a certificate on a host with no domain name of its own; the traffic is
inside AWS and the data is public transit predictions. A custom domain would make
end to end TLS straightforward and is the natural next step.

### The edge never caches the API

`/api/*` uses `Managed-CachingDisabled`. The API already caches for sixty seconds
keyed on every parameter that changes the result, and ADR-0039 exists because a
cache that ignores a parameter answers a changed setting with the previous
setting's numbers. Putting a second cache in front of it would reintroduce
exactly that bug one layer up, where it would be harder to see.

### Deploys carry no AWS credentials

GitHub Actions assumes a role through OIDC rather than holding access keys. The
trust policy names one repository and one branch, so a fork or another repo
cannot assume it, and there is nothing in the repository secrets worth stealing.
The role can write the bucket, invalidate the distribution, and send one pinned
SSM document to one instance. It cannot open a shell or touch anything else.

Tests gate the deploy. The suite runs against a real Postgres service container,
and the collector is deliberately **not** restarted by a deploy: it is the
process that must never stop, and a frontend change is no reason to interrupt it.

**Rejected alternatives.**

- **S3 website hosting with a separate API domain.** Rejected because it requires
  CORS, a second certificate, and a client that knows two addresses.
- **An Application Load Balancer in front of the API.** The clean answer for TLS
  to the origin, rejected on cost: an ALB is roughly $16 a month, comparable to
  the entire rest of the stack, to serve a read-only API.
- **Serving the React build from nginx on the instance.** Simplest possible, and
  rejected because it puts static asset traffic on the box that must keep
  collecting, and gives up the CDN and free HTTPS for nothing.
- **Rebuilding the frontend in Next.js.** Considered because the name is more
  recognisable. Rejected because a map application needs no server rendering, and
  the thing that convinces a reader is a link that works over real data.

**What this does not solve.** The instance is now a single point of failure for
the site as well as collection. There is no custom domain, so the URL is a
CloudFront hash. And nothing here deploys a staging environment: main goes
straight to production, which is the right trade for one developer and the wrong
one for a team.

## ADR-0043: The head-to-head was averaging two different populations

**Status:** Accepted

`scripts/compare.sql` printed `count(*) filter (where source='mts')` as the row
count while averaging each source over its own rows. Those are not the same rows.
The model only predicts where an anchor exists, which is 97.9% of scored arrivals
at the one minute horizon but **77.3% at twenty minutes**, and the rows it declines
are the hard ones near the start of a trip where no stop has been observed yet.

So MTS was being charged for cases the model never attempted. Corrected to a
matched population, the model's apparent lead at 10 and 20 minutes disappeared:

| Horizon | MTS | lgbm, own rows | MTS | lgbm, matched rows |
| --- | --- | --- | --- | --- |
| 5 min | 1.40 | **1.38** | 1.37 | 1.38 |
| 10 min | 1.77 | **1.73** | 1.68 | 1.73 |
| 20 min | 2.31 | **2.31** | 2.16 | 2.31 |

The script now computes the matched set with a `having count(distinct source) = 4`
and reports coverage separately, so the population and the accuracy are two
numbers rather than one blended one.

**The lesson, which is the same one as ADR-0038 in a new disguise.** The arithmetic
was right both times. What was wrong was which rows it ran over. A model that can
decline the hard cases and be scored only on the easy ones will always look good,
and nothing in the average reveals it. Coverage belongs beside every accuracy
number it is derived from.

## ADR-0044: Clamping to the cutoff, and the elapsed-time feature that is banned

**Status:** Accepted

**Two things that look equally reasonable, one of which is a leak.**

**Clamping, which is kept.** The model forecasts travel time from the anchor, and
the anchor is already in the past when the prediction is made, so an underestimate
can place the arrival *before the moment of prediction*. That is knowably wrong
when it is made: a bus that has not arrived cannot have already arrived. 13.9% of
one minute predictions landed in the past. Clamping the output to the cutoff uses
only the cutoff, which is known at prediction time.

It is also, by a wide margin, the largest single improvement in this phase:

| Horizon | lgbm raw | lgbm clamped |
| --- | --- | --- |
| 1 min | 0.88 | **0.66** |
| 5 min | 1.36 | **1.25** |
| 10 min | 1.73 | **1.66** |
| 20 min | 2.26 | **2.22** |

**MTS gets the same clamp when comparing.** MTS's published predictions land in the
past 15.5% of the time at one minute out, and clamping them improves MTS from 0.92
to **0.77**. Reporting our clamped model against their unclamped output would have
claimed 28% when the honest figure against like-for-like post-processing is 14%.
Both numbers are worth stating, because they answer different questions: 0.92 is
what a rider actually experiences, 0.77 is what their model is worth.

**Elapsed time since the anchor, which is banned.** `cutoff - anchor_arrived_at` is
genuinely available at prediction time and would genuinely help in production, where
a bus that left the anchor 400 seconds ago and still has not arrived is running
slow. It is still forbidden here, because this evaluation defines the cutoff as
`arrived_at - horizon`, which makes elapsed time equal to `label - horizon`
identically. A model given it learns "answer = elapsed + constant", scores
beautifully, and is worthless. MTS gets no such hint, so neither does the model.

**The distinction.** Clamping uses the cutoff as a *bound* on the answer, which is
information a deployed system has. Elapsed time uses the cutoff as a *measurement
of* the answer, which only this evaluation's construction makes possible. Same
input, opposite verdicts.

## ADR-0045: Features that did not work, recorded so they are not tried again

**Status:** Accepted

Four changes were made on the theory that the model was information-starved
relative to MTS. Measured independently of the clamp, together they moved the ten
minute MAE from 1.73 to 1.73.

| Change | Gain share | Effect on MAE |
| --- | --- | --- |
| Route-level recent delay from other vehicles | 0.12% | none measurable |
| Observation count behind that delay | 0.12% | none measurable |
| `MAX_STOPS_AHEAD` 12 to 30, far pairs sampled | n/a | ~0.05 min at 20 min |
| `route_index` as a categorical | 1.59% | none measurable |
| Early stopping instead of 300 fixed rounds | n/a | chose 175, no MAE change |

**Why the network-state feature failed.** The theory was that the fleet's recent
delay on a route is the only fresh signal available without GPS, since the model's
own anchor is a median of 150 seconds stale against GPS's 55. It carries 0.12% of
the gain. `anchor_delay_seconds` already says how late *this* bus is, and a
route-wide average adds little beyond it: buses on the same route are not late
together nearly as much as the theory assumed.

**Why raising the training cap barely helped, contrary to the diagnosis.** The
reasoning was that 78.7% of twenty minute rows asked about distances outside the
training range, and trees cannot extrapolate. True, but `stops_ahead` carries
**0.05%** of the gain. The model never leaned on it. `segment_sum_seconds` carries
**90.5%**, and a sum of per-segment means grows with distance on its own, so the
quantity that mattered was never out of range. The cap was raised anyway, since
sampling costs nothing and the mismatch was real, but it was not the bottleneck
and the original diagnosis was wrong.

**`is_weekend` is dead:** exactly 0.00% of gain, because the train and test windows
are Mon-Wed and Thu-Fri. It is kept rather than deleted, since the collector is now
accumulating weekends and it becomes real the moment a weekend enters the window.

**What this says about the model.** 90.5% of the gain sits in one feature that is
the segment-mean baseline restated. The model is that baseline with a small
learned correction, and it beats the baseline (2.10 against 1.66 at ten minutes)
because the correction is worth having, not because it found structure of its own.
Closing the remaining gap at twenty minutes needs the live position the agency has
and this model is denied, not more features derived from stop arrivals.

## ADR-0046: Time of day bands that partition the service day

**Status:** Accepted

**Decision.** Six bands, filtered on `prediction_errors.service_minute`, reaching
`/api/headline`, `/api/routes` and `/api/error-distribution` as a `time_band`
parameter. The charter asks for error broken down by time of day and the column
already exists, so this is a filter rather than new data.

The bands are **exhaustive and non-overlapping**, and a test asserts it across
every service minute from 0 to 1739. Measured at the 10 minute horizon:

| Band | n | MTS | Ours |
| --- | --- | --- | --- |
| All day | 50,591 | 1.77 | 1.66 |
| AM rush, 6 to 9 | 20,340 | 1.55 | 1.46 |
| Midday, 9 to 15 | 12,744 | 1.96 | 1.78 |
| PM rush, 15 to 19 | 6,844 | 2.19 | 2.15 |
| Evening, 19 to 24 | 5,357 | 1.63 | 1.61 |
| Late, 24 to 6 | 5,306 | 1.74 | 1.54 |

The five bands sum to exactly 50,591. That property is the reason the band list is
not simply "morning, afternoon, evening": a visitor who sees bands that do not add
up to the total has a concrete reason to distrust every other figure on the page,
and partitioning is cheap to guarantee and cheap to test.

`late` is the awkward band and the reason the property needs checking rather than
assuming. GTFS times run past 24:00:00 for trips that cross midnight, so service
minute 1500 is 01:00 the next calendar day and belongs with the small hours. It is
the one band expressed as a wraparound rather than a range.

**An unknown band is a 422**, not a fall back to all day, for the same reason
`validate_source` rejects an unknown predictor: showing the unfiltered number
under a band's label is a wrong answer presented confidently, which is worse than
an error.

**Every cache key carries the band**, per the ADR-0039 invariant, with a test that
two bands do not share an entry.

**Not treated as a weakening.** `weakenedBy` flags settings that admit worse data,
such as a looser label filter. A band admits no worse data, it selects a subset, so
it produces no caution. It does count as *modified*, so the app bar marks a
filtered view and a screenshot of PM rush cannot be mistaken for the headline
result.

**What it revealed.** PM rush is the hardest slice for both predictors, 2.19 and
2.15 against an all-day 1.77 and 1.66, and it is where the model's edge nearly
vanishes. The edge is widest at midday and late night. An all-day average hid
both facts.

## ADR-0047: The migration reported success while moving nothing

**Status:** Accepted

`scripts/migrate-to-aws.sh` sent its remote half over stdin:

```
ssh "$HOST" bash -se <<REMOTE
C() { sudo -n docker exec -i ontime-sd-postgres "$@"; }
C psql -U ontime -d postgres -c "drop database if exists ..."
```

`docker exec -i` inherits stdin, and stdin was the script itself. The first psql
call consumed the remainder, bash ran out of input and exited 0, and the script
printed its own completion banner having copied nothing.

Nothing in the exit code, the output or the banner showed it. It was caught by
querying the cloud database afterwards and finding two days of history where five
had just been reported as shipped. In hindsight the tell was an absence: `staging
restored` never printed, and no staging database existed, while a 110 MB dump sat
untouched on the host.

**Fix.** The remote half is written to a file, copied with `scp` and executed, so
no command that reads stdin can consume it, and the `ssh` call takes `</dev/null`
as well.

**The lesson, which generalises past this script.** A pipeline whose only success
signal is its own final `echo` cannot distinguish finishing from stopping early.
Every step that claims to have moved data now prints its own before and after row
counts, so the claim is checkable from the output rather than inferred from an
exit code:

```
feed_versions        1 -> 1
poll_log             2114 -> 14675
vehicle_positions    147657 -> 1499293
predictions          626821 -> 7473752
```

This is the third time in this project that a thing which looked like success was
not: the leaked anchor in ADR-0038, the unmatched population in ADR-0043, and this.
All three were found by checking the result against an independent source rather
than by reading the code.

## ADR-0048: The OIDC subject claim is not "repo:owner/name"

**Status:** Accepted

Every run of the deploy workflow failed at the same step, from the first one
onwards, so the web application had never once been deployed by CI:

```
##[error]Could not assume role with OIDC:
Not authorized to perform sts:AssumeRoleWithWebIdentity
```

Everything that usually causes this was correct and checked one at a time: the
provider existed at the right URL, its `ClientIDList` held `sts.amazonaws.com`,
the workflow granted `id-token: write`, the job declared no `environment:` (which
would change the claim), and the role's trust policy read exactly

```
"token.actions.githubusercontent.com:sub": "repo:AndrewPhamCode/ontime-sd:ref:refs/heads/main"
```

The repository has GitHub's **immutable subject claims** enabled:

```
gh api /repos/AndrewPhamCode/ontime-sd/actions/oidc/customization/sub
{"use_default":true,"use_immutable_subject":true,
 "sub_claim_prefix":"repo:AndrewPhamCode@151807689/ontime-sd@1393841749"}
```

So the token's actual subject is

```
repo:AndrewPhamCode@151807689/ontime-sd@1393841749:ref:refs/heads/main
```

with the numeric owner id and repository id embedded. The condition matched on the
human readable name and therefore never fired.

**Decision.** Pin the immutable prefix, read from that endpoint, in
`var.github_sub_prefix`. This is **stricter** than matching the name, which is why
GitHub offers it: a repository deleted and recreated under the same name receives a
new id and cannot assume the role. Matching `repo:owner/name` would have let a
recreated repository inherit deploy access.

`var.github_repo` was deleted rather than left in place. It no longer affected
anything, and a variable that appears to control the trust policy while having no
effect is how the next person loses an hour.

**Why it took two failures to find.** The AWS side was entirely correct, so every
console check passed and the error pointed at authorization rather than at a claim
mismatch. The decisive evidence was not in AWS at all, it was one GitHub API call
describing what the token would contain. The general lesson for a federated trust
problem: read the claim the identity provider actually sends before auditing the
policy that consumes it, because a policy can only be judged against a real token.

## ADR-0049: Training does not run on the collection host

**Status:** Accepted

`ontime-model` was run on the t4g.small that collects the feed. It consumed the
instance's 1,840 MB until the kernel could not schedule anything: SSH timed out,
`/healthz` timed out through CloudFront, and the SSM agent never picked up a
command, leaving it `Pending`. EC2 still reported `running / ok / ok` and CPU at
54%, because the hypervisor could see nothing wrong.

It did not get OOM killed cleanly. It starved the box, and the box took roughly
ten minutes of collection down with it. Realtime data cannot be backfilled, so
that is a permanent hole. Recovery was `aws ec2 reboot-instances`; the data volume
is separate and Postgres is crash safe, so all 2.45M scored rows survived.

**Decision.** The collection host never trains. It collects, serves the API, and
runs the two cheap derived steps. Training happens where the data already is, and
only the results are shipped up.

**Why not simply give it more memory.** A `t4g.medium` would let this particular
run finish, which is the trap: the collector would still be sharing a box with a
job whose appetite grows with the dataset, and the dataset grows every day. The
failure would return later, larger, and probably at 3am during an unattended
retrain, with the watchdog unable to reach anything to report it. Sampling the
training rows down has the same shape, and additionally degrades the model to fit
the hardware.

**What makes shipping results sound.** Arrival inference is deterministic given
the same GPS. A 60,000 row sample of `(trip_id, stop_sequence, horizon, arrived_at)`
for 2026-10-01 was compared across both hosts: 60,000 matched keys, 60,000
identical arrival times, mean absolute difference 0.00s. So predictions made
against the laptop's anchors are scored against the same ground truth on the
cloud. That check is the precondition, not a formality: without it, the two sides
would be comparing predictions to different truths.

The cloud legitimately holds **more** arrivals for the same window, 761,379 scored
rows against the laptop's 622,569, because it has both collectors' GPS merged and
the overlap fills gaps. So the model's coverage there is a subset, which is
precisely why ADR-0050 had to be done first.

## ADR-0050: The matched population belongs in the API, not only in compare.sql

**Status:** Accepted

ADR-0043 fixed `compare.sql` to score every source over identical rows. The API
was never fixed, so `/api/headline` and `/api/routes` still averaged each source
over its own rows. Nobody noticed because the cloud had no model, so there was
only one source and nothing to mismatch.

Shipping the model's rows up would have made the live site state the flattering
comparison the README explicitly promises it avoids: MTS over 761,379 rows against
the model over 492,541, with the model declining the hard ones.

**Decision.** Both endpoints restrict to arrivals every present source predicted.
`present` counts the distinct sources in the window rather than hardcoding 4, so
the restriction is a no op when only MTS is loaded. Hardcoding 4 would have
blanked the page on any deployment without a model run, which is the state a fresh
deployment is in.

**The subtlety, found by a test rather than by reading.** The first version
computed the matched population *inside* the time of day filter. A band holding
rows from only one source then matched a different population from all day, and
the per band counts stopped summing to the total: 2 against 1 in the fixture. The
matched population is a property of the data, so it is now computed over the
window and the band is applied afterwards, to a subset of one fixed population.
The partition test from ADR-0046 is what caught it, which is the argument for
asserting an invariant rather than a value.

`compare.sql`'s per route section had the same gap and was also still unmatched:
it reported route 992 at n=389, MTS 3.30, ours 2.39 where the matched figures are
n=363, 3.20 and 2.40. The per route table is where someone looks to find where the
model wins, so it is the last place that should be scored on a population the
model never had to attempt.

## ADR-0051: Stop lookups get their own indexes, built concurrently

**Status:** Accepted

Clicking a stop on the live map returned a 504. `/api/stops/{id}/upcoming`
filters `predictions` on `stop_id`, and the only index on that table is the
primary key, which leads with `start_date`. So every click read the whole
table: 22.6M rows and 2.5 GB in 8.4s on the laptop, and longer than the gateway
waits on the t4g.small, whose 2 GB of RAM cannot hold the table in cache. The
popup's other query, recent history from `prediction_errors`, had the same
shape at a smaller size (270 ms).

This was a missing index, not an undersized host. The scan grows with every day
collected, about 1M prediction rows a day, so a bigger instance would only have
moved the date it broke.

**Decision.** Two indexes, matching each query's filter and order:

- `predictions (stop_id, arrival_time)`: one stop, arrivals after now. 8.4s to
  8.6 ms on the laptop.
- `prediction_errors (stop_id, horizon_minutes, arrived_at desc)`: the `limit
  25` reads 25 index entries and stops. 270 ms to 3.9 ms.

Both are built with `CREATE INDEX CONCURRENTLY`. A plain `CREATE INDEX` takes a
lock that blocks inserts for the whole build, and on the cloud host that is
minutes of the collector unable to write: a hole in realtime data that can never
be backfilled.

**The runner change.** Postgres refuses `CONCURRENTLY` inside a transaction, and
ADR-0002's runner wraps every file in one. A file whose first line is
`-- migrate: no-transaction` now runs outside a transaction, one statement at a
time. It has to be split, because Postgres runs a multi statement query string
as one implicit transaction, which `CONCURRENTLY` also refuses. The split is
naive (drop comment lines, cut on semicolons), which is enough for index DDL and
is documented as the limit.

Giving up the transaction gives up atomicity, so the file must be safe to re-run.
The trap is that a failed concurrent build leaves an `INVALID` index behind, and
`create index if not exists` would then skip it forever, leaving an index that
exists, costs writes, and is never used. Each index is therefore dropped
concurrently before it is created, so a retry rebuilds instead of trusting what a
failed run left. A test asserts both indexes are valid.

**Cost.** One more index to maintain per prediction write, about 1M a day. On the
laptop the indexes are 448 MB and 89 MB, against a 100 GB data volume on the
host. The laptop built both in 37s while the collector kept writing.

**The deploy was also lying.** The deploy workflow waited 5 minutes for the
remote command and, when it ran out of attempts, fell through and passed. A slow
migration would have shown as a green deploy while still running. It now waits
up to 30 minutes and fails if the command has not succeeded.

**Rejected.**

- *Filter on recent `start_date` so the primary key narrows the scan.* Still
  reads every prediction for the day, about 1M rows. Faster, not fixed.
- *A latest prediction table maintained by the collector.* The fastest read, but
  it adds a second write path to the one process that must never fail, to solve
  what an index solves.
- *A bigger instance.* Treats the symptom. See above.

## ADR-0052: The cloud collector polls every 15 seconds

**Status:** Accepted

**Context.** For a while the laptop and the cloud host both collected, each
polling every 30 seconds. Merging their GPS for Nov 30 to Dec 6 showed that 446k
of the laptop's 1.95M positions (23%) were not on the cloud host. They were
spread over 159 of 165 hours, so they were not outages. Of a 2,000 row sample,
only 10 had a cloud ping for the same vehicle within 5 seconds, so they were not
near-duplicates either. The two collectors polled at different moments and each
caught vehicle reports the other missed. Separately, the cloud host's
`poll_log` recorded no `skipped_unchanged` polls in a 24 hour window: the feed
header changed on every 30 second poll. Together that says the feed refreshes
faster than we were sampling it.

**Decision.** `POLL_INTERVAL_SECONDS=15` on the cloud host. The laptop collector
is retired, so the extra density comes from one writer polling more often rather
than from two writers whose histories have to be merged.

**Why it matters for the metric.** Phase 3 interpolates the moment a vehicle
crossed each stop from the pings either side of it. Denser pings shrink that gap
(`ping_gap_seconds`), which tightens the ground truth that every MAE number is
measured against.

**Costs.**

- Twice the requests: 8 a minute across both feeds, about 11.5k a day. The MTS
  developer terms set no numeric limit, only that MTS "reserves the right to
  limit the rate". If `poll_log` shows `http_error` rising above its 30 second
  baseline (about 3.7% of polls), back off to 20.
- Up to twice the `vehicle_positions` rows. `predictions` is change-only with a
  30 second threshold (ADR-0017), so it does not double.
- The HTTP read timeout is derived from the interval (`interval * 0.8`), so it
  drops from 20s to 12s. Slower responses will now count as failures and go
  through backoff.

**How it was applied.** Live, by editing `/opt/ontime-sd/.env` on the host and
restarting the collector, on 2026-12-11. The change to `infra/user_data.sh` only
keeps a rebuilt host consistent. `user_data_replace_on_change = true` means a
`terraform apply` of this change replaces the instance. The data volume survives
that, but collection stops for the minutes the new instance takes to boot, and
that hole can never be backfilled. So this is not applied by itself; it rides
along with the next change that needs a rebuild anyway.

**Rejected.**

- *Keep the laptop as a second collector and merge periodically.* The merge only
  runs while the laptop is awake, and two writers produce two partial histories
  (see the cutover ADR). One collector polling faster gets the same density.
- *Poll every 5 or 10 seconds.* There is no evidence yet that the feed refreshes
  that fast, and it multiplies requests against a limit MTS has not published.
  Measure the share of unchanged polls at 15 seconds first.

## ADR-0053: A direct ride trip planner, with the margin taken from the early tail

**Status:** Accepted

The map answered "when is the next bus at this stop". A rider's actual question
is "I am here and need to be there: which stop do I walk to, and by when".
`GET /api/trip-plan` answers it for a start point, a destination, and optionally
a time to arrive by.

**Scope: direct rides only.** One bus or trolley from a stop within walking
distance of the start to one within walking distance of the destination. It is
one SQL statement: two `stop_times` rows on the same trip, the destination's
`stop_sequence` greater than the origin's. That one inequality is what rules out
a bus going the other way. When no single ride connects the two ends the response
says so in words, rather than returning an empty list that looks like a fault.

**"Be at the stop by" is the departure estimate minus a margin.** The failure
that strands a rider is the bus that comes early, so the margin comes from the
early tail of the measured error, not its mean:

- Against MTS's raw estimate, the route's p90 of signed error at the 10 minute
  horizon. One bus in ten came at least that much before MTS said.
- Against our corrected estimate, p90 minus mean. The correction already removed
  the mean, so the spread above it is what remains.
- Against the schedule, a fixed 2 minutes, reported as `margin_basis: default`
  so it is never mistaken for a measurement. Also used when the route has fewer
  than 30 scored arrivals.
- Never below 60 s, because the walk estimate alone is less precise than that.

The percentile is per route, not per stop and route like the bias. A mean settles
in tens of observations and a 90th percentile needs far more, which most stop and
route pairs do not have.

**The departure estimate** is, in order: our corrected time (the same
`choose_bias` fallback as `/upcoming`), then MTS's latest prediction, then the
schedule. A prediction last observed over 30 minutes ago is ignored. Change only
storage (ADR-0005) means a few minutes of silence is normal, but half an hour
usually means the trip dropped out of the feed. In practice a trip that has not
started yet has no prediction at all, because MTS only predicts running trips, so
options further out are honestly labelled `scheduled`.

**Walking** is straight line distance times 1.3, at 1.3 m/s. Up to 12 nearest stops
at each end within `max_walk_m` (800 m default). Nearby stops are a bounding box
in SQL with the exact distance in Python, so the circle cuts the box's corners.

**Times past midnight.** Yesterday's service day is always searched as well,
because a 12:30am bus may be yesterday's trip at 24:30:00. Times are service day
midnight plus seconds, the same convention as the rest of the API.

**Cost.** On the real feed, Gilman Drive to Old Town: the boarding side reads 469
rows per stop through `stop_times_stop_idx`, the alighting side goes through the
primary key, and the statement runs in 24 ms. The route bias and early tail
aggregates over `prediction_errors` take about 0.6 s together and sit behind the
existing 60 s cache; the bias one is shared with `/upcoming`.

**Rejected:**

- *Transfers (RAPTOR or similar).* Covers far more trips, but timing a connection
  is a different problem, and a planner that is wrong about transfers strands
  people. Direct rides first, measured, then transfers as their own change.
- *An external geocoder for addresses.* Rate limits, usage terms, and one more
  thing that can go down. The stop search and a tap on the map cover the need.
- *An external walking router.* Same reasons, and the margin already absorbs the
  error of a straight line estimate.
- *PostGIS for the nearby stop search.* 4,269 stops do not justify an extension,
  and the schema has to run on plain Postgres.
- *A margin from the mean error.* The mean is the number that ignores exactly the
  early buses that leave without you.

## ADR-0054: The headline reads a precomputed summary, not prediction_errors

**Problem.** `/api/headline` timed out in production. After the walk-forward runs,
the scored window held 10.2M rows (MTS plus three predictors, about 14M including
rows without all horizons). The matched population (ADR-0043) needs a per key
source count, which the query did with two sorts of the whole window plus a third
for the final grouping. Measured on the laptop: 34 s, spilling about 900 MB to
temp files, reading about 3 GB. The API's serving timeout is 30 s and the 1.8 GB
host is slower, so the page's main number could not load. A 60 s cache does not
help a cold request.

**Decision.** Store a histogram of `abs_error_seconds` per day, and answer the
headline from that. `headline_summary` has one row per (day, source, horizon, time
band, ping gap tier, key source count, error value) with the count and the sums of
absolute and signed error. `refresh_headline_summary(day)` rebuilds one day.

- *Histogram, not a mean and a p90.* Means combine across cells, medians and
  percentiles do not. A histogram of an integer quantity combines by addition and
  gives the exact percentile, using Postgres's own interpolation rule. A test
  compares every filter and band against the live query on the same rows, and on
  the real week the largest difference was 3e-13.
- *The key's source count is stored, not the matched decision.* Whether a key is
  matched depends on how many sources are present in the window, which is only
  known at query time. Storing `key_sources` per key lets the query decide with
  `key_sources = present`. This relies on `ping_gap_seconds` and `service_minute`
  being identical across the sources of one key, which holds because every scored
  row copies them from the same arrival.
- *Gap tiers.* The label filter is stored as the smallest tier that admits the row
  (60, 180, 600, 900, matching the web settings), and a query at filter F sums the
  tiers up to F.
- *Exactness is checked, not assumed.* The API uses the summary only if every day
  in the window is listed in `headline_summary_days` with the same tiers and cap,
  the filter is one of the tiers, and no percentile falls in the overflow bin (errors
  above 1800 s). Otherwise it runs the live query, which is slow and correct.

**Cost.** The real week is 540k summary rows (about 82k per day), 47 s to build for
seven days, and a headline read of 0.3 s against 36 s. On the real data the summary
and the live query agree to rounding for all 16 cells.

**The invariant to keep.** Every writer of `prediction_errors` must refresh the days
it touched. `evaluate_days`, `run_phase5` and `scripts/ship-model.sh` do. A new
writer that does not will leave the page on stale numbers, because the summary does
not notice. `make headline-summary FROM= TO=` rebuilds a range, and is needed once
after migration 007 on any database that already holds scored rows.

**Rejected:**

- *Rewriting the query only.* Keeps the scan of about 3 GB per cold request, which
  an EC2 host that cannot cache the table cannot do inside the timeout.
- *Warming the cache in the background.* Moves the cost off the request but not off
  the host, and the last heavy job on that host starved the collector (ADR-0049).
- *A materialized view.* Refreshing one rebuilds the whole window, instead of a day
  at a time next to the collector.
- *Per hour histograms instead of per band.* Six times the rows to avoid repeating
  five band boundaries in SQL. A test pins them to `TIME_BANDS` instead.
- *A trigger on prediction_errors.* Adds cost to every insert, including the
  millions the model writes, to save one call at the end of each job.

**Addendum: staleness guard and the nightly schedule.** The summary is only served
if it was built after the latest `model_runs` row, so shipping a model without
rebuilding the summary degrades to the slow query instead of showing numbers that
lack the new rows. The host runs `ontime-derive.timer` nightly at 11:45 UTC, which
runs `ontime-infer-arrivals --days 2` then `ontime-evaluate --days 2` as one
throttled unit (600 MB, no swap, lowest CPU and IO weight, nice 19; see ADR-0049).
Evaluation refreshes the summary for the days it scores. The units live in
`infra/systemd/` and the deploy workflow installs them over SSM, not
`user_data.sh`, because changing that file and running `terraform apply` replaces
the instance. A new instance therefore gets the timer on its first deploy. Training
and shipping a model stay on the laptop.

## ADR-0055: Drive replays real recorded trips, and only ones worth showing

**Status:** Accepted. Amended by ADR-0072: the bus is still a replay, but simulated cars
can now be drawn around it.

Drive mode is a chase-camera replay of one finished bus trip, with the HUD showing
what MTS said, what our model said, and when the bus actually arrived. It exists to
make the one metric (MAE against MTS) something a person can watch instead of read.

**Decision.** Drive plays back the GPS pings the collector stored, snapped onto the
trip's GTFS shape. Nothing is simulated. A trip is offered only if every stop's
arrival was inferred from pings at most TIGHT_LABEL_SECONDS apart (the headline's
label standard, ADR-0038), it ran between 07:00 and 18:59 San Diego time, and at
least 70% of its stops have both an MTS and an LGBM prediction made 5 minutes out.

**Why.** A replay of a trip whose arrival times were interpolated guesses would show
the viewer a "what actually happened" we do not trust, which is exactly the number
the whole project is built to be careful about. The 70% rule is about the demo
rather than correctness: below it the HUD is mostly "no prediction".

**The spread, found by looking at the picker.** The first version took the newest 30
trips, so every entry was Dec 6, although the model was scored over seven days
(Nov 30 to Dec 6) and all of them qualified. A viewer would reasonably conclude the
model had one day of data. The list now takes a bounded pool per day (3x the limit,
so one busy day cannot crowd out the rest), ranks trips within each day, and deals
them round robin: every day's newest trip, then every day's second newest, until the
limit. The result is shown newest first. The test seeds three trips on one day and
one on another with a limit of 2, and asserts both days appear; the old query fails
it.

**Rejected.** A simulated bus on a made-up route (a game, not evidence). A live
vehicle view (the Map tab already does that, and it cannot show a prediction against
its outcome, because the outcome has not happened yet). Loosening the filter to
fill the list (the "never buy a win" rule applies to demos as much as to MAE).

**What breaks at scale.** The query groups every row of `arrivals` to find
qualifying trips, which took about 15 seconds cold against a 30 second command
timeout and about 1 second warm. It is fine for 14 days; at months it should read a
precomputed per-trip summary, as the headline does (ADR-0054).

**In an interview.** "Drive is not an animation, it is the evaluation made visible.
It only shows trips where we trust the ground truth, and I noticed the first version
quietly showed one day, which would have misrepresented how much the model had been
tested, so I changed the selection to deal across days."


## ADR-0056: The bus is a real 3D model in a MapLibre custom layer, built in code

**Status:** Accepted The code-built bus is replaced in Drive by ADR-0076; the main map still uses it.

Drive started with the vehicle drawn as a flat top-down sprite on the map. It looked
like an icon sliding along a line, not a vehicle on a road, which is the whole
effect the view is for.

**Decision.** A Three.js scene rendered inside a MapLibre `custom` layer
(`renderingMode: '3d'`). It shares the map's WebGL context and projection matrix,
so the mesh sits correctly under the map's pitch, bearing and extruded buildings
without a second canvas to keep in sync. The bus and the Blue Line trolley are built
from boxes and cylinders in metres (a 12.2 m bus, two 13.5 m trolley cars with a
bellows joint and a pantograph), in MTS's livery colours.

**How it is placed.** Longitude and latitude go to Web Mercator in 0 to 1 units, a
metre becomes `1 / (circumference * cos(lat))` of those, y is negated because
Mercator y points south, and the model is turned by minus the heading (heading is
clockwise from north). That arithmetic lives in `placement.ts`, free of Three.js and
MapLibre, so it has unit tests; the mesh itself cannot, because jsdom has no WebGL,
so it is checked by eye. Negating y flips triangle winding, so materials are
double-sided instead of risking inside-out boxes.

**An honest fudge.** The vehicle is drawn 2.4x larger than life (`VISUAL_SCALE`),
because at the chase camera's zoom a true-size bus is about 30 px long. It is a
camera choice and is named and commented as one, so nobody mistakes it for data.

**Rejected.** A glTF model (an asset to host and license, and no better at this
size). Raw WebGL (the same result with far more code). A separate Three.js canvas
over the map (two cameras to keep in lockstep, and buildings could not occlude the
bus). Keeping the sprite (it is still the fallback).

**Costs.** `three` adds about 131 KB gzipped. It is loaded with a dynamic
`import()`, so it is its own chunk and the main map does not pay for it. If the
import fails, or the user prefers reduced motion, the 2D sprite stays.

**What breaks at scale.** A custom layer repaints every frame. One vehicle is
trivial; hundreds would need instancing.

**In an interview.** "I put Three.js inside MapLibre's render loop instead of
layering a second canvas on top. The trade is that I had to do the Mercator maths
myself, so I isolated it into a pure function and tested it."


## ADR-0057: Drive redraws the basemap from its tiles, with widths in metres

**Status:** Accepted

The first Drive map hid the basemap's layers and drew roads as rows of white dots.
It read as a wireframe, where the reference (a car's instrument cluster) shows solid
surfaces.

**Decision.** `driveStyle.ts` hides every basemap layer and draws its own from the
same vector tiles: dark ground, water and parks, rail, solid grey roads with lighter
edges, dashed centre lines and solid edge lines on the big roads, and opaque
buildings that are lighter when taller, lit from one side. Fog comes from
`setSky`, and a CSS haze covers the far edge.

**Widths are metres.** A pixel width makes a street the same thickness at every
zoom. A metre width makes a 7 m street that grows as the camera drops, which is what
makes the road look like a road. MapLibre scales by 2 per zoom level, so the width
is an exponential base 2 interpolation of `metres * 512 * 2^zoom / (40075016 *
cos(lat))`.

**Why redraw rather than restyle.** The earlier approach edited the basemap's layers
by matching their ids with a regex. That ties the look to how someone else named
their layers; a style update could silently break it. Drawing from the tiles depends
only on the tile schema (`transportation`, `building`, `water`, `park`).

**Details that mattered.** All road edges are drawn first and all fills second.
Drawing edge then fill per class lets a narrow street's edge cut across the wide
road it joins; this way each junction is one clean surface. Rail is its own layer
under the roads, so the trolley rides on track.

**Known limits.** The metre conversion fixes the latitude at San Diego's, so widths
would be off by cos(latitude) elsewhere. The tiles carry road class but not lane
count, so lane lines are decided by class, not by how many lanes the road has.

**In an interview.** "I stopped restyling someone else's layers and treated the tiles
as data. Sizing in metres is the same idea: the road is 7 metres wide in the world,
so it should be 7 metres wide on screen at every zoom."


## ADR-0058: Crosswalks, stop lines and trees come from OpenStreetMap, as a static file

**Status:** Accepted

The basemap tiles have no crossing, stop line, signal or tree data. Without them the
roads are bare asphalt. This is decoration for Drive; it does not touch prediction
or evaluation.

**Decision.** `ontime-street-furniture` asks the Overpass API once, along the shape
of every route Drive can replay (26 routes, 70 m either side), and writes
`web/public/data/street-furniture.geojson` (about 2.3 MB: roughly 4,300 crosswalks,
4,900 stop lines, 2,000 signals and 3,500 trees). Drive loads it with a plain fetch.
If the file is missing the map is unchanged, with no error.

**Why a file, not a live call.** Overpass is a shared free service with rate limits
and no guarantee. One browser or API call per replay would be rude and fragile. A
fixed file makes serving independent of it. The data is ODbL and the map footer
already credits OpenStreetMap.

**Turning points into something drawable.** OSM stores a crossing or a stop sign as
a point on a road with no direction. The loader asks for the road each point sits
on and derives the geometry: a crossing becomes a bar across the road, sized by road
class; a stop line becomes a bar across the right-hand lane, 9 m back from the
junction along each approach (one approach only on a one-way road). A crosswalk is a
line dashed along its length, so the dashes are the zebra stripes. The geometry
functions are pure and tested without the network.

**What went wrong, and the fix.** The first run lost its output: Python buffered
stdout when piped, and a timeout killed it with nothing written. Overpass also
returned a 502 mid-run, and one route (9 of 26) failed all its retries. The loader
now retries on 5xx, prints and skips a route it cannot fetch instead of failing
silently, and `--only N` fetches specific routes and merges them into the file, so a
gap costs one request rather than twenty-six.

**Not a model feature.** Signals and stop signs plausibly explain delay, and the
file contains them, but this ADR makes no claim that they improve predictions. If
they were ever used as features, they would need an ablation under ADR-0038: fit on
the training window, judged on a held-out week, MAE by horizon reported against MTS
whatever the result.

**Limits.** OSM is only as complete as its mappers: tree coverage in particular is
sparse. A route added after the file was built looks plain until the loader is
rerun, which needs the API up to list the routes.

**In an interview.** "The tiles did not have the data, so I fetched it once from
OpenStreetMap and shipped it as a file, rather than depending on a public API at
runtime. I was careful to say it is scenery. If I wanted it in the model, I would
have to prove it with a held-out test, not assert it."


## ADR-0059: A bus held at its first stop is not running early

**Status:** Accepted

**The failure.** A rider's replay of route 235 showed us off by exactly 5.00
minutes at Del Lago while MTS was off by 1.43. The trip's first stop was reached at
6:55 PM, 39 minutes before its scheduled 7:34 PM departure, and the bus waited. The
model read that as a vehicle 39 minutes ahead of schedule, predicted the next stop a
few minutes after the 6:55 anchor, which was already in the past, and the clamp
(ADR-0044) pinned the prediction to the moment it was made at every horizon. MTS
predicted 7:43 to 7:44 PM because it knows the schedule holds a bus at a terminal.
The actual arrival was 7:42:34 PM. The two baselines were worse, off by 38 and 22
minutes.

**Decision.** When the anchor is the first stop of its trip and the bus arrived
before its scheduled time, the anchor instant becomes the scheduled time. Three
places change, all for the LightGBM model only:

- the training label is measured from that effective anchor, so a 47 minute layover
  is not learned as the travel time of a 9 minute segment;
- the prediction is the effective anchor plus predicted travel time;
- two features are added, `anchor_hold_seconds` and `anchor_is_first_stop`, and
  `minute_of_day` uses the effective anchor.

"First stop" comes from the schedule (no earlier stop_sequence on the trip), not
from `stop_sequence == 1`: 7,958 of 123,552 trips start at 2.

**Why this is legal under ADR-0038.** It uses the anchor's observed arrival and the
published schedule, both known at the cutoff. It uses nothing from MTS's
predictions, and it is not derived from the target.

**What was left alone.** `persist_delay` and `segment_mean` keep their published
definitions, so every earlier baseline row stays comparable. The 7 day training
rule and every hyperparameter are unchanged.

**Result.** One run per week, no tuning, MAE in seconds, same rows before and
after (Nov 30 to Dec 6 measured on the row level; the other two against the MAE
recorded when each week was first scored, rounded to whole seconds):

| Test week | 1 min | 5 min | 10 min | 20 min |
| --- | --- | --- | --- | --- |
| Nov 9 to 15 | 32 to 32.1 | 61 to 59.5 | 83 to 80.4 | 119 to 109.4 |
| Nov 16 to 22 | 33 to 32.7 | 62 to 61.0 | 85 to 81.6 | 119 to 109.2 |
| Nov 30 to Dec 6 | 30.3 to 30.2 | 58.9 to 58.2 | 83.6 to 81.6 | 123.6 to 116.5 |

Predictions off by 5 minutes or more at 20 minutes fell from 7.6% to 6.7% in the
Nov 30 week and are 4.9% and 5.2% in the other two. The Route 235 arrival is now
predicted at 7:43:45 PM, off by 72 seconds at every horizon.

**What it did not fix.** Rows pinned at the clamp floor barely moved: 10.3% to
10.3% at one minute and 0.88% to 0.80% at five. Most of them are not first-stop
layovers. The stale anchor (a median of 11 stops back at the 10 minute horizon,
ADR-0044) is the likelier cause and is the next thing to measure.

**Not comparable.** The Nov 23 to 29 week was left out of the table. Its MTS MAE is
68.7 s at one minute now against 49 s when first scored, because its arrival set was
rebuilt from merged GPS (ADR-0053), so old and new numbers measure different rows.

**Rejected.** Clamping the anchor delay to zero for every stop: a bus mid-route
really can run early, and only a first stop forces a wait. Fixing it in the
clamp alone: the training labels would still teach the layover as driving time.

**What breaks at scale.** Only the first stop is held. A layover at a mid-route
timepoint looks the same to the model and is not handled. The schedule has no
explicit timepoint flag in the feed we use, so extending this needs one inferred
from the data.

**In an interview.** "A user's replay showed a 5 minute miss. I traced it to a
terminal layover the model read as a fast bus, fixed it using only the schedule,
and checked it across three weeks with one pre-set change. It is a 7 to 10 second
gain at 20 minutes and almost nothing at one minute, and I report the part it did
not fix."


## ADR-0060: Weekly scoring runs on a second, short-lived EC2 instance

**Status:** Accepted, schedule disabled until a first run is watched

**Decision.** A weekly job scores each complete, unscored Monday to Sunday week and
loads the result into the collector's tables. It runs on a separate instance
launched by EventBridge Scheduler on Tuesdays at 05:00 Pacific, so nothing depends
on a personal machine being awake. It supersedes the "the laptop trains" half of
ADR-0049 and keeps the rule that the collector never trains.

**How.** The instance asks the collector over SSM to copy the tables the model
reads to S3, restores them into a throwaway Postgres, runs the same `ontime-model`
code as `make model`, and sends the scored rows back for the collector to load in
one transaction behind the arrival-match check from `ship-model.sh`. The
`model_runs` row is written last, so a failed week is picked again next run. The
instance terminates itself, and an alarm fires on a failed run. Window selection is
a pure function (`ontime_sd/weekly.py`) with fixed rules: a week is eligible once
the 7 days before it are scored, and training uses all history thinned by age
(ADR-0061). The schedule therefore cannot be used to tune against a test week.

**Why not the collector.** ADR-0049: training starved a t4g.small and cost ten
minutes of unrecoverable data. **Why not the laptop.** It has to be awake and on
the network. **Why not a permanent second box.** It would bill all week for a job
that runs under an hour.

**Rejected.** Exposing Postgres to the trainer, which means reconfiguring or
replacing the collector. Changing the collector's `user_data` replaces the
instance, so every change here is additive and `ami` is now in `ignore_changes`.

**Known limits.**
- The account is on the AWS Free plan, which only allows small instance types
  (largest 8 GB). The r7g.large template will be rejected until the account is
  upgraded, so the schedule stays disabled.
- The alarm catches failed runs, not runs that never start.
- A rebuild of the headline summary that fails after a week loads is not retried.
  That week is no longer picked, and needs `refresh_headline_summary` by hand.
- The job script has been checked for syntax only. It has not run on AWS.

**In an interview.** "Training moved off the laptop but not onto the box that
collects. A throwaway instance does the work and then deletes itself, and the
collector only ever does a cheap export and a transactional load."


## ADR-0061: Train on all collected history, thinned by age, and test it before adopting it

**Status:** Accepted. The protocol below was written before any result existed, and the adoption rule it states was met.

**Decision under test.** Today the LightGBM model trains on the 7 days before the
test week. The proposal is to train on everything collected up to the day before the
test week, with older days counting for less, so the model has more to learn from as
the collection grows. The segment means already use all history (segments.py has no
lower bound), so this changes only the LightGBM training set.

**How.** Each training day `a` days before the train end is kept with probability
`s * 0.5 ** (a / 28)`, capped at 1, with the single scale `s` solved so the
expected number of rows is 10,000,000. Keeping a row with probability equal to its
weight is, in expectation, training on every row with that weight, and it is the
only version that fits in 16 GB. The sample is hash based, so a rerun reproduces
it. If the history fits the budget nothing is thinned.

**Fixed in advance, and not to be tuned on these weeks:** half-life 28 days, row
budget 10,000,000, everything else (features, hyperparameters, the early stopping
rule) unchanged. The budget is about the size of the 7 day runs (6.2M to 9.9M
rows), so this compares the same amount of training data spread over a longer
history, not simply more data.

**Test.** Three weeks, the same as the layover check: Nov 9 to 15, Nov 16 to 22 and
Nov 23 to 29, each trained on Sep 28 up to the day before the week. Both rules are
scored on the same arrivals in the same database, as `lgbm` (7 day, layover fix
included) and `lgbm_expanding`, so the comparison does not depend on any earlier
published number. Metric: MAE by horizon.

**Adoption rule.** Adopt the expanding window only if, over the three weeks, it has
lower MAE at 3 or more of the 4 horizons in at least 2 of the 3 weeks, and is not
worse than the 7 day rule by more than 1 second at any horizon in any week. If it
fails, the 7 day rule stays, and the result is reported anyway. The 7 day result
stays in the README as the baseline either way.

**Rejected.** Training on all rows with no budget: does not fit in memory, and
silently sampling to fit would hide the very thing being tested. Tuning the
half-life on the test weeks: that is tuning against the test window.

**Limits.** Three weeks is a small sample. The window of history available (about
6 to 8 weeks before each test week) is short, so this says little about months of
history. Schedules change, and old data can mislead as well as help, which is what
the decay is for.

**Results.** Three weeks, both rules scored on the same arrivals and the same
rows (n between 320,500 and 574,688 per cell). Expanding trained on 10.0M rows per
week, the 7 day runs on 6.2M to 9.9M. MAE in seconds:

| Test week | Rule | 1 min | 5 min | 10 min | 20 min |
| --- | --- | --- | --- | --- | --- |
| Nov 9 to 15 | 7 day | 32.1 | 59.5 | 80.4 | 109.4 |
| | expanding | 31.5 | 58.6 | 79.0 | 107.4 |
| Nov 16 to 22 | 7 day | 32.7 | 61.0 | 81.6 | 109.2 |
| | expanding | 32.3 | 60.4 | 80.3 | 107.4 |
| Nov 23 to 29 | 7 day | 31.9 | 58.8 | 78.3 | 104.9 |
| | expanding | 31.4 | 57.7 | 76.4 | 101.4 |

Expanding was lower in all 12 week and horizon cells and never worse, so the
adoption rule is met. The gain grows with the horizon (0.3 to 0.6 s at one minute,
1.8 to 3.5 s at twenty) and with the amount of history behind the week: the largest
gain at every horizon is the last week, which had the longest history. Predictions
off by 5 minutes or more at 20 minutes fell from 4.24% to 3.89% in that week.

**Read it for what it is.** The gains are small, a few tenths of a second at short
horizons, and there is no significance test: the claim is that the sign was the
same in 12 of 12 cells. Both rules had about the same number of training rows, so
the gain comes from older days and not from more rows. Three weeks with 6 to 8
weeks of history says little about months of it. The 7 day result is the baseline
and stays in the README.

**What changed in the code.** The weekly job trains from the first collected day
with half-life 28 and a 10,000,000 row budget (constants in `ontime_sd/weekly.py`),
and the eligibility rule still needs the 7 days before a week to be scored.
`load_trip_stops` loads only the trips the sampled rows came from, because the row
count is capped but the history is not. The first version of this experiment lost
its predictions: `prediction_errors.source` is limited to four names by a check
constraint, so the experiment was run in a scratch copy with it relaxed. Adopting
the rule needed no migration because the adopted model is stored as `lgbm`.

**What breaks at scale.** The sample is bounded but the fit of segment stats and the
per day count pass scan all history, so they grow with it. The decay assumes the
network changes slowly. A service change (a route restructure) invalidates older
days faster than a 28 day half-life forgets them, and there is no detector for that.

## ADR-0062: Routes and the error distribution read the summary too, and the cache runs one query per key

**Status.** Accepted.

**Problem.** After ADR-0054 the headline was fast but the page still timed out or
took many seconds. Measured against production: `/api/routes` and
`/api/error-distribution` did not answer within 30 s, `/api/data-quality` took 12 s,
`/api/replay/trips` 17 s. The host was idle and healthy. `prediction_errors` is 8 GB
and the 1.8 GB host runs Postgres with `shared_buffers` at 128 MB, so every cold
request reads the table from disk. The cache has no single flight, so several visitors
arriving during one slow query each start their own copy, and the copies slow each
other down until all of them time out.

**Decision.**

- *Error distribution reads `headline_summary`.* It already holds a histogram of
  `abs_error_seconds` per source and horizon, which is the distribution, and every
  error up to the cap is exact while the overflow bin sits above the last bucket. No
  new table and no change to what is stored. Unlike the headline, it is not restricted
  to the matched population, because the live query is not.
- *Routes read a new `route_summary` (migration 008).* One row per (day, feed version,
  route, source, horizon, band, gap tier, key source count) with a count and a sum of
  absolute error. A mean needs no histogram, which keeps it small, and a route table
  has no percentile. `refresh_headline_summary(day)` fills both tables in one pass
  over the day, so they cannot disagree and no caller changes.
- *The same trust rule as ADR-0054.* The summary answers only when every day in the
  window is listed with today's tiers and cap, the filter is a tier, and the summary
  is newer than the last model run. Days summarised before migration 008 have no route
  rows, so `headline_summary_days.routes_refreshed_at` is null for them and routes use
  the live query until they are rebuilt. Falling back is slow, never wrong.
- *One query per cache key.* A per key lock, and a second look at the cache once it is
  held, so ten requests for a cold key run the query once.
- *A background warmer for the default views.* Every 45 s it requests the window, the
  model run, the headline, and routes and distribution at each of the four horizons,
  through the real endpoints so the cache keys are the visitor's. Each request has a 5
  s limit, so a view that would fall back to the live scan is abandoned, not run.

**Why the warmer is acceptable now.** ADR-0054 rejected warming because it only moves
the cost off the request, and the last heavy job on this host starved the collector
(ADR-0049). That holds for a 30 s query. It does not hold for a read of a few
thousand summary rows that takes milliseconds, and the time limit keeps it that way.

**Rejected.**

- *Raising `shared_buffers` first.* Helps every query a little and none enough: the
  working set is 8 GB on a 1.8 GB host. A change to the production database host, to
  do after the cheap fixes if the page is still slow.
- *Adding `route_id` to `headline_summary`.* Multiplies its rows by roughly the route
  count to give a mean that needs two numbers.
- *A longer cache TTL.* Makes every setting change look stale. The warmer gives the
  same cold start protection without it.

**Not fixed here.** `/api/data-quality` (12 s), `/api/replay/trips` (17 s) and
`/api/stops` (5.6 s, 223 KB) still scan or build large results. They are next.

**What breaks at scale.** `route_summary` grows with routes times sources times
horizons times bands times tiers per day, about a few hundred thousand rows a week,
which is small next to the 26M row table it replaces. The warmer is per process, so a
second API worker would warm separately. The lock is per process too.

## ADR-0063: The main map is full-bleed under Apple Maps style glass, with the Drive buses on it

**Status:** Accepted

The map was a 380 px sidebar beside a map, under an app bar, with the search box
and legend floating loose over the tiles. The map is the product, and the chrome
took a quarter of the screen. This is presentation only; it does not touch
prediction or evaluation, and the corrected-versus-MTS comparison stays on screen
in the arrivals rows.

**Decision.**
- The map fills the viewport. Search, place chips, arrivals and the trip planner
  share one translucent card (`backdrop-filter` blur) in the top left. On a phone
  the same card is a bottom sheet that rests at three heights (peek, half, full),
  dragged with pointer events and no gesture library. Round controls (menu, tilt,
  locate, zoom) float on the right. Drive and the accuracy page move into the
  menu, and the app bar only appears on those two screens.
- Light and dark each have their own basemap: OpenFreeMap Liberty and Dark.
  Changing theme calls `setStyle(url, { diff: false })` and rebuilds every layer
  on `style.load`. Dark is tuned in `map/darkTune.ts`, because the stock style
  draws roads at #181818 on #0c0c0c, and it gains extruded buildings.
- Stops are round markers rather than pins. Live vehicles are the Drive 3D buses
  and trolleys (ADR-0056), drawn from one Three.js scene in one custom layer
  (`map/fleetLayer.ts`). Each vehicle is a clone sharing the prototype's geometry
  and materials. Below zoom 13 the flat sprites remain, because a 3D model a few
  pixels across is a smudge. The tilt button pitches to 58 degrees, where
  buildings extrude and the models read as buses.

**Why these.**
- Liberty over Positron: Positron is grey enough that land, parks and water do not
  separate, so it does not read as Apple Maps. Fiord was too blue. Liberty has the
  warm land, green parks and blue water, and extruded buildings at tilt.
- `diff: false`: by default MapLibre patches the old style into the new one in
  place, which silently deletes every layer added on top and never fires
  `style.load`. The first dark mode build lost all stops and labels that way.
- One scene for the fleet, not one custom layer per bus: a layer is a GL state
  setup per frame, a clone is a matrix.

**Presentation choices that are not data.** Buses are drawn at about 36 px long
while zoomed out and 1.5 times real size when zoomed in, and 1.5 times wider and
taller than real throughout, because a true-size bus is a thin stick from above.
Position, heading and route are untouched, and the sprite and the model are fed
the same glided positions so they never disagree.

**Rejected.** Mapbox or Google tiles for a closer match (paid, and a licence we
would have to defend). A drag library for the sheet (one axis of drag does not
justify a dependency). Keeping the sidebar on desktop (it is what made the map
feel like a form).

**What breaks at scale.** Draws are capped at 160 vehicles on screen and culled to
the viewport, but each bus is about 40 meshes, so a full fleet at once is a few
thousand draw calls. Merging each prototype into one geometry would cut that to
one per vehicle if it ever matters. The glass blur costs GPU on weak phones; a
solid fill is used where `backdrop-filter` is unsupported. The dark overrides name
upstream layer ids, so a renamed layer is skipped and that layer falls back to the
stock colour.

## ADR-0064: Slow views are served from a held value, refreshed in the background, and stored across restarts

**Status.** Accepted, narrowed by ADR-0065. It now covers the stop list and data
quality only. The bias, early tail and replay list moved to tables the pipeline builds.

**Correction.** The problem statement below says three copies of the bias query ran
at once. That was wrong: it was one query, shown three times by `pg_stat_activity`
because Postgres ran it with two parallel workers. The cache in this record could not
fix the bias either: the query takes about five minutes, the serving timeout cancels it
at 30 s, so it never produced a value to hold. ADR-0065 records the actual fix.

**Problem.** After ADR-0062 the summary views were fast, yet the page still failed to
load its map data. The host was never idle: load sat near 4 and `select count(*) from
arrivals` took 24 s. Three copies of the per stop bias query (`prediction_errors`,
8 GB) were running at once, 8 s or more each. That query has a 60 s TTL, so while
anyone used the page it re-scanned the table about every minute. On a 1.8 GB host
that saturates the disk, and every other scan (the stop list, data quality, recorded
trips) queued behind it. Those three were slow because of the bias scan, not because
of their own queries. Separately, `/api/replay/trips` was not cached at all and scanned
all 4.2M arrivals per call.

**Decision.** A second cache, `HeavyCache`, for views that scan a large table and
change only when the nightly pipeline runs: the stop list, data quality, recorded trips,
and the per stop bias and early tail.

- *Stale while revalidate.* A value older than 30 minutes is returned at once and
  refreshed in the background. Once any value exists, no visitor waits for a scan.
- *One heavy query at a time.* A single slot across every key, so the scans cannot
  overlap each other or starve the live endpoints. This is the fix for the saturation;
  the longer lifetime alone would only make it happen less often.
- *Stored in `api_cache` (migration 009).* Memory is lost at every deploy, and a cold
  start meant minutes of scans with a visitor waiting. A restart now reads the last
  values from the table. Keys carry a version prefix, so a change to what is stored
  makes old rows unreachable instead of misread.
- *A warmer.* Every five minutes it touches each of these views in the order a page open
  needs them. It starts a refresh only for a stale one, so it is cheap when nothing is
  due, and it is the only thing that computes a never seen view inline.
- *Data quality does the scan once.* The arrival total is the sum of the band counts it
  already computes, which drops the third pass over `arrivals`. The caveat wording
  depends on the filter, so it is built per request and only the numbers are held.
- Persistence is on when the API owns its pool, and off when a test injects one, so one
  test's stored answers cannot reach the next.

**Rejected.**

- *A longer TTL on the existing cache.* The first visitor after each expiry still waits
  for the scan, and several at once start several scans.
- *Precomputing the bias into a summary table, as for the headline.* Right for the mean
  but the early tail needs a per route histogram of signed error, which is large. A
  candidate for later, and it would remove the scan rather than hide it.
- *Warming before the API accepts requests.* Delays every deploy by the length of the
  scans and returns 502 meanwhile.

**Cost.** Data up to 30 minutes old for these views, in a system where they change
nightly. After a deploy that adds a key, the first compute is inline and slow, once.

**What breaks at scale.** The single slot serialises refreshes, so with many keys a
refresh can wait behind others. The in memory copy and the lock are per process, so a
second API worker would hold its own copy and refresh it separately, though both read
the same table on start. The scans themselves still grow with history, and the bias scan
is the one to replace with a summary table first.

## ADR-0065: The bias, early tail and replay list are built by the pipeline, not the API

**Status.** Accepted.

**Problem.** Arrival times at a stop never loaded. `/api/stops/{id}/upcoming` needs
MTS's measured bias per stop and route, which the API computed from every MTS row in
`prediction_errors` (8 GB). Run alone on the host with no limit, one of its two queries
took 311 s. The serving timeout is 30 s, so it was cancelled every time: Postgres logged
61 cancelled statements in 30 minutes, nothing was ever cached, and every click started
it again. The trip planner had the same dependency, and the replay list (a full pass
over `arrivals` plus a probe of `prediction_errors` per trip) also never finished.
ADR-0064's cache could not help: there was never a value to hold.

The design error was putting batch outputs in the request path. These numbers change
when the nightly pipeline scores new arrivals and at no other time.

**Decision.** Migration 010 adds `stop_route_bias`, `route_bias`, `route_early_tail`
and `replay_candidates`, and `refresh_serving_tables()` rebuilds all four in one
transaction, so a reader sees the old rows until the new ones commit.

- *Who builds them.* `evaluate_days` (the nightly scoring job), `run_phase5`,
  `ship-model.sh` and the weekly job, each after it writes `prediction_errors`, with the
  batch timeout. `make serving-tables` rebuilds them by hand.
- *Bias and early tail.* One scan of the MTS rows into a temp table, then three
  group-bys, at every horizon. The same population as the live queries: a test compares
  the tables with the old queries at every horizon.
- *Replay.* The table holds every trip that meets the label and daylight standard on
  its own, with its coverage count and, for covered trips, its ping count. The API still
  ranks each day's trips, takes the per day pool, then cuts on coverage, in the order the
  live query did, so any `limit` and `min_stops` give the same list as before.
- *Reads.* The API reads the bias for a horizon (a few thousand rows) and replay
  candidates from small tables behind the ordinary 60 s cache. Empty tables mean no
  correction: arrivals show MTS's own time, which is the honest answer when no history
  has been measured.

**Rejected.**

- *A longer timeout for these queries.* A visitor would wait five minutes, and the scan
  would still saturate the disk for every other request.
- *Per day partial sums, refreshed per day like the headline summary.* Right for the
  means, but the early tail is a percentile, which needs a per route histogram per day.
  A full rebuild once a night is a few minutes and simpler.
- *Upgrading the instance or raising `shared_buffers` first.* Worth doing, but a five
  minute scan in the request path is wrong on any host.

**What breaks at scale.** The rebuild scans all MTS rows and all arrivals, so it grows
with history: minutes now, longer as months accumulate. Moving it to per day partial
sums is the next step once it costs more than the nightly window allows. The bias is
over all history with no decay, so a route change is diluted by older data; that is the
existing definition, kept unchanged here.


## ADR-0066: The weekly trainer runs on a GitHub runner, not a second EC2 instance

**Status.** Provisional, until a dry run and one real run have been watched.

**Problem.** ADR-0060 put the weekly run on an r7g.large launched by EventBridge.
The account is on the AWS Free plan, which rejects instance types over 8 GB, so the
schedule has never been enabled and the live model has not been retrained since it
was shipped by hand.

**Decision.** `.github/workflows/weekly-train.yml` runs the same
`scripts/weekly-train-host.sh` on `ubuntu-latest`. A public repository's runner has
16 GB and 4 vCPUs at no cost, the same memory the r7g.large was chosen for. The
script is unchanged except for `DRY_RUN=1`, which trains and builds the load but
never writes to the collector. Everything ADR-0060 promised still holds: the
collector only exports and loads (ADR-0049), a week loads whole or not at all, the
`model_runs` row is written last, and the same failure metric feeds the same alarm.

- *Access.* A new role, `ontime-sd-github-trainer`, with the EC2 trainer's policy
  document, unchanged. Its trust is pinned to the OIDC subject of the GitHub
  environment `weekly-train`, which only allows `main`. A job with an environment
  gets a different subject from one without, so the deploy workflow cannot assume
  this role and this workflow cannot assume the deploy role.
- *Off by default.* The job stops at its first step until the environment's three
  variables exist, the schedule fires only when the repository variable
  `TRAINER_ENABLED` is `true`, and a manual run is a dry run unless unticked.
- *One at a time.* A concurrency group queues a second run instead of cancelling
  the first, because cancelling mid-load is the thing to avoid.
- *Credentials.* Four hours, matching `timeout-minutes`. The default hour could
  expire between the export and the load.
- *Memory.* Every run prints the runner's peak memory in use, since the 16 GB is
  shared with the scratch Postgres.
- *The collector comes first.* Every session the job opens on the collector has
  no parallel workers (one of the two cores stays free), a 10 s lock timeout and
  the 30 minute batch statement timeout, and compression and upload run under
  `nice -n 19`. On every exit the job reads `poll_log` for its own run and fails
  if vehicle positions went more than 60 s without a good poll, so a run that
  cost data says so.
- *The role finds the collector by its tag.* The running collector's `user_data`
  predates ADR-0052, so Terraform plans to replace it, and anything that refers to
  `aws_instance.collector` is pulled into that plan, even under `-target`. The
  trainer policy looks the instance up instead. The drift is left for a planned
  window and is a warning in the RUNBOOK.

**Rejected.**

- *Upgrading the AWS plan.* The cheapest change in money (cents a week), and the EC2
  path stays in place for it. Not chosen now so that nothing in the account changes
  beyond one IAM role.
- *Training on the laptop under launchd.* Free and simple, but it puts a personal
  machine back in the loop that ADR-0060 took it out of.
- *Fitting the job in 8 GB.* Means lowering ADR-0061's 10 million row cap, which was
  fixed before its test. The expanding window result would need rerunning first.
- *Pinning the trust to `ref:refs/heads/main`.* The deploy role already trusts that
  subject, so any workflow on main could assume either role.

**What breaks at scale.** The export crosses the internet to GitHub instead of
staying in the region, and grows with all history (ADR-0061 trains from the first
collected day). S3 egress is free to 100 GB a month, far above one export a week
today. GitHub's 6 hour job limit and the 16 GB runner are hard ceilings. When the
run nears either, the move is the EC2 trainer after a plan upgrade, or a smaller
export once older weeks are archived to S3. GitHub also pauses scheduled workflows
in a repository with no commits for 60 days. The alarm fires on a failed run, not a
missing one, so a quiet repository could stop training silently.

**In an interview.** "The job did not need AWS compute, only AWS access. It runs on
a free 16 GB runner with a role that can export, load and nothing else, and it is a
dry run until I have watched it."


## ADR-0067: Each weekly model is saved to S3 with everything it needs to predict again

**Status.** Provisional, until a real weekly run has uploaded one.

**Problem.** Every model was trained, used once to score its test week, and thrown
away. Only its predictions and a `model_runs` row survived. Scored against the same
arrivals, the expanding-window model beats what the site shows at every horizon
(Nov 9 to 22, MAE seconds, site vs model: 62.2 vs 31.8 at 1 minute, 72.2 vs 59.3 at
5, 82.2 vs 79.5 at 10, 116.9 vs 107.4 at 20; the site's bias was built only from
weeks before each test week). Serving it live needs the model back first.

**Decision.** `ontime-model --save-model DIR` writes the model as a directory, and
the weekly job uploads it to a new bucket, `ontime-sd-models-*`, under
`models/<test week>/<run>/`.

- *What is saved.* The booster (`model.txt`, LightGBM's text format), the
  `segment_stats` rows its means were built from, the route codes it was trained
  with, and a manifest: windows, params, round count, MAE by horizon, feed version,
  LightGBM version, git commit and the sha256 of each file. The booster alone is not
  enough: a model given different segment means or route codes still returns
  numbers, just wrong ones.
- *Loading refuses rather than guesses.* `load_artifact` rejects a file that does
  not match its hash, a feature list that is not this code's, a booster whose own
  feature names differ, and an unknown format version. The segment means are rebuilt
  by the same `means_from_rows` the training path uses, so the fallbacks cannot
  drift.
- *Order.* The model uploads before the load and `models/latest.json` is written
  only after the load commits. Once a week loads it is never trained again, so a
  model uploaded after the load could be lost for good. A model whose load failed
  stays in its own prefix, unreferenced.
- *Access.* The trainer may only `PutObject` under `models/`. No list, no delete;
  versioning keeps anything overwritten. `model_runs.params.model_sha256` names the
  exact file a row describes.
- *Dry runs* save the model locally and print its size, so the save path is tested
  without uploading.

**Rejected.**

- *The handoff bucket.* Everything there expires in 7 days by design.
- *Pickling the Python objects.* Ties the file to the Python and library versions
  and can run code on load. LightGBM's text format and CSV can be read by anything.
- *Saving only the booster and refitting the segment means at serving time.* The
  means would differ from the ones the model was trained against.
- *A `model_artifacts` table in Postgres.* The collector's disk is the scarce
  resource, and a model is a file, not rows to query.

**What breaks at scale.** Nothing soon: one model is a few MB, one a week. The
manifest's feature list ties a model to the code that built it, so any change to
`FEATURE_NAMES` makes every older model unloadable. That is intended, but serving
then needs a model trained by the new code before it can switch.

**In an interview.** "A model is not just the weights. It is the weights plus the
statistics its features were computed from, and loading it with different ones fails
silently, so the file refuses to load instead."


## ADR-0070: Drive shows the posted speed limit, and nothing where it is unknown

**Status:** Accepted

**Decision.** `ontime-road-attributes` asks Overpass once for the roads along every
replayable route and writes `web/public/data/roads.json` (speed limit, lane counts,
one-way flag, centreline; about 2.9 MB, 0.6 MB gzipped). In the browser, `roads.ts`
walks the route shape in 10 m steps and finds the road under each step. The HUD draws
a US speed limit sign beside the bus's speed.

**Coverage is partial, and the sign says so by not being there.** Measured on the 13
bus route and direction pairs Drive offered on 2026-12-23, a road was found under at
least 99% of each route, but the share with a posted limit ran from 18% (815) to 95%
(944). Where OSM has no `maxspeed`, no sign is drawn. It is not filled from the next
road along, nor from California's default limits, because both are guesses that would
look like a sign. A bare number ("50") is dropped too: OSM reads it as km/h.

**Matching.** A road must point within 35 degrees of the bus's heading, which rules
out cross streets and, for one-way roads, the opposite carriageway. Changing road
costs an extra 5 m, and ramps and service roads cost 6 m, or the match would flip
between a freeway and the ramp beside it.

**No speeding warning.** The speed shown is distance over a 60 second window between
GPS pings. That is good enough to display and not good enough to accuse a driver.

**Rejected.** SanGIS `ROADS_ALL` has a speed field with full coverage, but its own
metadata says it is an average driving speed by road class, not the posted limit. A
per-shape profile computed in Python: it would go stale whenever MTS changes a shape,
while matching in the browser works on whatever shape the API returns (30 to 80 ms).

**Limits.** School zone and other conditional limits are ignored. A route added after
the file was built shows no sign until the loader is rerun. Trolleys get no sign: they
do not run on the road.

**In an interview.** "The city's own dataset had a speed column with 100% coverage and
I did not use it, because it was not the posted limit. I took the source with gaps and
left the gaps visible."


## ADR-0071: Drive puts a true-size bus in a real lane, and shows its path

**Status:** Accepted. Replaces the 2.4x vehicle scale in ADR-0056.

**Decision.** `lanes.ts` turns the matched road (ADR-0070) into one line, the centre of
the rightmost lane, with the number of lanes to its left. The bus, its path ribbon and
the lane lines are all placed from it. The bus is drawn at true size and the camera
comes closer instead (zoom 20.3 at rest, 19.2 at 65 mph). A bright ribbon covers the
150 m ahead, and chevrons stand at a corner the bus is about to take.

**Why.** The GTFS shape is one line near the middle of the street, so a bus drawn on it
straddles the centre line. That did not show while the road was a plain grey band. It
shows as soon as there are lanes. An oversized bus would cover two of them.

**What is real and what is staging.** Distance along the route, time and speed still
come from the pings, untouched. The sideways position does not: pings are not precise
enough to say which lane a bus was in, so it is assumed to be in the right lane, moving
over only before a left turn and after its last stop.

**Precision.** The Three.js scene is in metres with the bus at the origin. Mercator
coordinates in a 32-bit float would round vertices to a grid of a metre or more.

**Rejected.** Updating the ribbon as a map source: it re-tiles in a worker, so it lags
the bus by a frame or more. Lane positions from OSM `turn:lanes`: too rarely tagged.

**Limits.** Where OSM has no lane count (14% of the distance on an 8 route sample) the
count is assumed from the road class. Lane lines are generated, not surveyed.

**In an interview.** "The data says how far along the route the bus is, not which lane
it is in. I kept those separate in the code, so the display can be polished without
touching anything the accuracy numbers depend on."


## ADR-0072: Simulated cars around a real bus, labelled as simulated

**Status:** Accepted. Amends "nothing is simulated" in ADR-0055. The code-built cars are replaced by ADR-0076.

**Decision.** Drive draws simulated cars around the replayed bus, on by default, with a
label on screen for as long as they are: "Simulated traffic. The bus is a real recorded
trip. The cars are not." The same control turns them off. The bus still plays back its
pings exactly. The cars react to it, and it never reacts to them, so no arrival time or
error on screen can be affected.

**Why.** We have no data on other vehicles, and an empty city looks broken. The risk is a
viewer taking the cars for data, so the label is not optional or tucked in a menu.

**The model.** Each car is a distance along the route plus a lane number. Following
distance is the Intelligent Driver Model, one acceleration formula from own speed, gap
and closing speed. A car changes lane when held up, or when its lane ends, if the gap is
safe. Because lanes are one-dimensional, nobody steers and no collision geometry is
needed. The end of a lane is treated as a stopped car: the first version let cars reach
it and dropped them there, which made 2 to 8 cars a minute vanish within 100 m of the
bus. After the change it was zero on 11 of 12 real trips and 0.6 a minute on the other.

**When the bus drives at a car.** The pings win. A car in the way changes lane if it can
and is otherwise carried along in front of the bus.

**Repeatable.** The generator is seeded by the trip and the place, so the same seek shows
the same cars, and the tests are deterministic.

**Rejected.** Real nearby MTS buses only: honest, but usually none are in view. SUMO or a
similar engine: a server process for scenery. Cross traffic at junctions: the cars would
need signal states we do not have, and the real bus would appear to run red lights.

**Cost.** About 30 cars and 0.01 ms per step. Drawing is two instanced calls per car
model however many cars there are.

**In an interview.** "The bus is evidence and the cars are scenery, and the screen says
which is which. The dependency only goes one way, so the simulation cannot touch a
number."


## ADR-0073: Drive has a daylight look, with trees, signals and stops standing up

**Status:** Accepted

**Decision.** Drive follows the app's theme: daylight for light, the instrument cluster
look (ADR-0057) for dark. Trees, traffic signals and bus stop signs are 3D instances in
the Three.js scene. One `Palette` object holds every colour for a look.

**What is real.** Tree, signal and stop positions come from OpenStreetMap and the MTS
schedule; the shapes are generic. OSM puts a signal at the middle of the junction, so
the pole is moved to the bus's right kerb, one per junction. **The lamps are drawn
unlit**, because nothing we collect says what colour a signal was.

**The light is a theme, not the time of day.** Many replays run after sunset and will
still show in daylight in the light theme. The HUD clock is the true time.

**A MapLibre limit.** Its sky is placed without allowing for the camera padding that
puts the bus in the lower third, and came out as a strip along the top. The sky is a CSS
gradient behind the transparent canvas instead.

**Rejected.** Google Photorealistic 3D Tiles: 1,000 free sessions a month and then
$6 per 1,000 on a public page, and our lanes and cars would sit on top of parked cars
baked into the imagery. Generated video, as in Tesla's Reality View: it is made from the
car's cameras, and we have no footage. Shadow maps: vehicles get a soft contact patch,
which is most of the effect for almost none of the cost.

**Limits.** Tree cover is only what OSM mappers have added, so some streets look bare.
Buildings were plain blocks until ADR-0075, and overpasses flat until ADR-0074.

**Measured.** 165 frames a second on the development laptop at 1400 by 850, at both 5x
and 30x playback. Not measured on a phone.

**In an interview.** "I asked how close to Tesla's view I could get honestly. Positions I
have are real, things I do not have are either labelled as simulated or left blank."

---

## ADR-0074: Drive roads have height, worked out from which road crosses which

**Status:** Accepted

**Decision.** Bridges stand up, the roads that lead to them climb, and freeways get
barriers, shoulders and pale lanes. The bus, cars and path follow the road's height. The
HUD names the road and says whether it is a freeway, a ramp or a street, and green exit
signs carry the wording OpenStreetMap has for the real ones.

**Why.** Flat roads all looked alike: a ramp, a freeway and a street were the same grey
strip, and a crossing looked like a junction.

**How height is found.** OSM gives a bridge a `layer`, which is an order and not a
height. Each level is given one clearance (6.6 m, 13 m, 19 m). Then a shortest-path search
walks the road network outward from every bridge, and a road's height falls smoothly from
the bridge's to zero over 17 m of road per metre climbed. A ramp climbs because it shares
a point with the bridge. The street underneath shares none, so it stays down. That is why
a search over the network was used instead of "raise everything near a bridge", which
would lift the road below as well.

**Real, and not.** Which road crosses which, names, numbers and sign wording are mapped.
Heights, slopes, pillars and the exact spot of a sign are not. The ground is flat, so a
freeway that really stays level while a street dips under it is drawn as a hump.

**Rejected.** Real terrain (AWS elevation tiles): every road, building and tree would have
to sit on it, and it still would not say how high a bridge deck is. A steeper default
slope: shorter ramps, but buses visibly pitched. Raising every road as a mesh: flat ones
stay in the map's line layers, which are sharper and free.

**What broke.** Where roads are stacked, the route line can hop between them from one step
to the next, and the bus jumped up to 6.5 m. Heights along a trip are now limited to a 12%
slope, so at those few places the bus is briefly a little above or below the road.
MapLibre 4 can only aim its camera at the ground, so on a bridge it is aimed further along
the same line of sight, which puts the camera higher by exactly the road's height.

**What breaks at scale.** Meshes are built per 400 m square near the bus and dropped
behind it, so trip length does not matter. The road file is loaded whole (0.67 MB
gzipped for 13,672 roads); a whole city would need it split into tiles.

**In an interview.** "The map knows what crosses what but not how high. I turned that order
into heights with a graph search from the bridges."

---

## ADR-0075: Drive buildings keep their real footprint and get generated fronts

**Status:** Accepted

**Decision.** Drive reads building footprints and heights from the same OpenFreeMap tiles
as the map and builds them in Three.js. Size and height pick a style: a hipped tile roof
for a house, a shop front and parapet for a mid-size block, a glass grid for a tower. At
night some windows are lit.

**Real, and not.** Footprints and heights are the map's. Windows, colours, roofs and which
lights are on are invented, seeded by position so a building looks the same every time.

**Windows are drawn by a shader, not built.** Each wall stores only how far along and how
high a point is, and the shader works out from that whether it is glass. A 40 storey tower
costs the same few triangles as a shed. Far away, where a window is smaller than a pixel,
the pattern fades to its average so it does not shimmer.

**Rejected.** MapLibre's own extrusions: one flat colour per building, which is what looked
flat. Google Photorealistic 3D Tiles: see ADR-0073. A free official 3D model of San Diego:
we searched and found only paid ones. OSM's roof and colour tags: too rare here to matter
(26 roof shapes on 1,331 downtown buildings, 1 colour on 3,634 along University Avenue).

**Cost.** `pbf` and `@mapbox/vector-tile` became direct dependencies. MapLibre already
shipped both. The tile is asked for a second time, but the browser has it cached.

**What breaks at scale.** Buildings are made per 300 m square, at most one per frame, and
dropped 1.5 km behind the bus. Past 1.1 km there are none, so the skyline is cut off there.
Denser cities would need the work moved to a web worker.

**Measured.** 165 frames a second downtown and in dense housing on the development laptop,
longest frame 10 ms. Not measured on a phone.

**In an interview.** "The shape is data and the front is decoration, and I say which is
which."

---

## ADR-0076: Drive uses imported models for the bus and cars

**Status:** Accepted. Changes ADR-0056 and ADR-0072.

**Decision.** Drive's bus and cars come from two Sketchfab models, converted once into
`web/public/models/vehicles.glb`. The trolley stays built in code, with more detail,
because no free model of one turned up. The main map keeps the simple code-built vehicles:
it draws them by the dozen, a few pixels long.

**Why change.** ADR-0056 refused models because of hosting and licences. That held while
vehicles were small. Drive puts a bus in the middle of the screen, and boxes looked like
boxes. The cost turned out to be about 0.5 MB, fetched only when Drive opens.

**Licence.** Both are Creative Commons Attribution, so the authors are credited in the map's
attribution and in `web/public/models/CREDITS.md`, with what was changed.

**What was changed.** The bus is a Russian city bus. Its fleet number, plates, badges and
door signs were painted over and the white, blue and green livery already used on our map
added, along with roof cooling units. It is a stand-in, not a model of an MTS bus. Four of
the pack's cars are used, three everyday ones and an occasional sports car. There are no
pickups or vans, because the pack has none.

**How it is loaded.** The conversion runs by hand (`web/scripts/`), not in the build, so the
build needs no 3D tools. It puts every part in the scene's own metres and axes, so the app
never scales or turns a model. A test checks the file's car lengths against the ones the
traffic simulation uses to keep gaps. Until the file arrives the code-built bus stands in,
and if it never does, the trip still plays without cars.

**What breaks at scale.** Each car model is three instanced draws however many cars there
are. More models cost draws and download, so a richer mix would need texture and mesh
compression.

**In an interview.** "I reversed my own decision when the facts it rested on changed, and
wrote down which ones."

## ADR-0069: Predict from the newest GPS ping instead of the last confirmed stop

**Status.** Accepted (2026-12-25): passed the second test, the rule fixed before training.

**Problem.** The Phase 5 model predicts from an anchor, the last stop the trip was
confirmed to have reached. On 2026-11-25, sampled across about 12,000 scored rows,
the anchor was a median of 73 to 87 seconds old at the moment of prediction (p90
200 s at one minute out, 483 s at twenty), while the newest GPS ping was a median
of 15 seconds old (p90 about 41 s) and existed for every row. At one minute out the
anchor is older than the time left, which is why about 10% of one minute predictions
land in the past and are pinned to the cutoff. That day uses GPS merged from two
collectors, so it is denser than usual and these ages are on the fresh side.

**Decision under test.** `lgbm_gps` (`ontime_sd/model_gps.py`): the same LightGBM
setup, predicting the time from the newest track point at or before the cutoff to
the target stop. Features (`ontime_sd/gps_features.py`): distance still to go, stops
ahead, scheduled time remaining from the bus's position, delay at that position, the
terminal hold (ADR-0059), whether the bus is standing at a stop and for how long,
speed over the last two minutes of movement, the historical time for the rest of the
current segment plus the segments after it, and the existing time, route and progress
features.

**Leakage, each rule with a test.**
- Only track points at or before the cutoff. `build_track` is causal, so a track cut
  at a point equals one built from the pings up to it.
- No feature is given the prediction instant; in the evaluation it equals arrival
  minus horizon (ADR-0044). The function's signature does not take it.
- Training origins are a hash of the trip and the point's index, and targets a hash
  of the origin and stop. Neither sees an arrival, so the sample cannot lean toward
  easy labels or learn the 1, 5, 10, 20 minute grid.
- Segment means fit through the last training day, checked against the test window.

**Noise from a bus standing at a stop.** Offsets are monotonic, so GPS wobble at a
stop does not move the bus backwards. A run of points within the dwell radius of one
stop marks the bus as at that stop, with the time it has waited so far. Steps inside
that run are left out of the speed, so waiting does not read as a slow bus; a bus
that has only waited has no speed (missing, not zero).

**Protocol, fixed before running.**
- Data: the local database, where GPS pings exist (Nov 22 on).
- Train Nov 23 to 29, test Nov 30 to Dec 6, both models on the same days with the
  same code otherwise: `lgbm_ref` (the current model, 7 day window) and `lgbm_gps`.
- Scored on rows where MTS, `lgbm_ref` and `lgbm_gps` all have a prediction, label
  filter `ping_gap_seconds <= 180`, `has_all_horizons`.
- **Adopt for a second test** if `lgbm_gps` has lower MAE at 3 or more of the 4
  horizons and is no more than 1 second worse at any. Otherwise it is recorded here
  as not working.
- Reported either way: MAE and p90 per horizon, the share of one minute rows pinned
  to the cutoff for each model, and the importance of the at-stop features.
- Nothing is tuned on the test week. If it passes, the second test is a later week
  with the expanding window before the weekly job changes.

**Known limits of this test.** One week, merged GPS (denser than the clean weeks
in the README headline), and a 7 day training window. It compares model with model on
the same rows; it is not a new headline against MTS.

**Result, 2026-12-24. Passed the first test.** Rows: 649,068 / 641,305 / 625,848 /
567,221 at 1 / 5 / 10 / 20 minutes, `scripts/gps_vs_anchor.sql`. MAE in seconds:

| horizon | MTS clamped | lgbm_ref | lgbm_gps | gps - ref | p90 ref / gps | pinned ref / gps |
|---|---|---|---|---|---|---|
| 1 | 69.3 | 30.2 | 28.8 | -1.5 | 60 / 60 | 10.2% / 3.8% |
| 5 | 91.3 | 58.2 | 53.5 | -4.7 | 123 / 113 | 0.8% / 0.2% |
| 10 | 108.3 | 81.6 | 74.2 | -7.4 | 171 / 158 | 0.5% / 0.1% |
| 20 | 135.2 | 116.9 | 107.4 | -9.5 | 254 / 233 | 0.2% / 0.0% |

Lower at 4 of 4 horizons, so the rule's "3 or more, no more than 1 s worse" holds.

**A leak found in the first run, and fixed before this result.** The first run chose
the origin by the ping's `ts`, the vehicle's clock. The collector receives a ping a
median 43 s later (p90 56 s, p99 66 s, measured on Dec 1), so origins used pings not
yet received at the cutoff. That run beat `lgbm_ref` by 7.5 / 8.1 / 10.0 / 11.3 s and
is discarded. The origin is now the newest point received by the cutoff, using the
running max of `ingested_at` so the dwell and speed look back is also received
(tests: `test_origin_is_the_newest_ping_received_by_the_cutoff_not_the_newest_stamped`,
`test_availability_never_goes_backwards`). 4,439 rows had no received ping and were
dropped, along with their stale rows from the first run.

**The same flaw is in the anchor model, so this comparison is conservative.**
`anchor_known_at` is the arrival plus its ping gap, also on the vehicle clock, so
`lgbm_ref`, the production `lgbm` and the README headline assume the confirming ping
about 43 s before it was received. `lgbm_ref` keeps that head start here. Correcting it
is a separate change and will lower the headline gain over MTS by an amount not yet
measured.

**Where the gain comes from.** It grows with the horizon (1.5 s at 1 minute, 9.5 s at
20), and pinned one minute rows fall from 10.2% to 3.8%. Of the at-stop features,
`dwell_seconds` (gain 0.12M), `hold_seconds` (0.12M) and `at_stop` (0.05M) rank low
against `segment_sum_seconds` (31.4M), `scheduled_remaining_seconds` (5.6M) and
`delay_seconds` (2.4M): the win is mostly the fresher position and delay, not the
stop handling. Speed, which excludes dwell, ranks 7th (0.32M).

**Next.** The second test: a later week, expanding window on both, after the
`anchor_known_at` fix, so neither model is given pings early.

**Second test, protocol fixed 2026-12-25 before any training.** This decides whether
`lgbm_gps` is served live.
- Data: `ontime_dec16`, the archived database dump of 2026-12-16 restored locally.
  Pings and arrivals from Sep 28; arrivals end Dec 6, so the "later week" planned
  above is not available anywhere locally. Instead: **Nov 9-15 and Nov 16-22**, the
  README's headline weeks, on which no GPS model has been trained, tuned or scored.
  Receive lag there checked first (median 43 s, p95 60 s on every sampled day, none
  over 10 minutes), so the received-time origin rule behaves as on the first test.
- Models, both with the expanding window of ADR-0061 (half life 28 days, budget 10M,
  the same `keep_thresholds`), trained from Sep 28 through the day before each week:
  `lgbm_exp_lag`, the anchor model with ADR-0078's receive lag; and `lgbm_gps_exp`,
  this model, unchanged since the first test except for the expanding window.
- Site: MTS minus the stop-and-route bias at the 10 minute horizon, built only from
  MTS rows before each week (`scripts/site_vs_model.sql`'s definition).
- Rows: MTS, `lgbm_exp_lag` and `lgbm_gps_exp` all present, `has_all_horizons`,
  `ping_gap_seconds <= 180`. Query: `scripts/gps_vs_site.sql`, committed with this.
- **Serve `lgbm_gps` live** only if, over both weeks, its MAE is lower than the
  site's at all four horizons, AND lower than `lgbm_exp_lag`'s at 3 or more horizons
  and no more than 1 s worse at any. Otherwise it is not served, and the reason is
  recorded here.
- Reported either way: MAE and p90 per horizon and per week, the share of one minute
  rows pinned to the cutoff, and feature importance.

**Second test result (2026-12-25): passed.** MAE in seconds over both weeks, the same
rows for every column (`scripts/gps_vs_site.sql`):

| Horizon | MTS clamped | Site | `lgbm_exp_lag` | `lgbm_gps_exp` | GPS vs site | GPS vs anchor | n |
|---|---|---|---|---|---|---|---|
| 1 min | 49.8 | 62.0 | 38.9 | 30.0 | -31.9 | -8.9 | 944,858 |
| 5 min | 78.1 | 72.2 | 64.7 | 54.7 | -17.4 | -10.0 | 928,610 |
| 10 min | 97.5 | 82.3 | 83.7 | 74.6 | -7.6 | -9.1 | 898,314 |
| 20 min | 127.5 | 116.9 | 110.5 | 102.9 | -13.9 | -7.5 | 782,550 |

- Beats the site at all four horizons in each week separately too (week of Nov 9:
  -31.1/-16.5/-6.9/-14.1; week of Nov 16: -33.2/-18.8/-8.8/-13.7). Beats the anchor
  model at all four. Both conditions of the rule hold.
- p90 (site / anchor / GPS): 122/64/60, 145/138/115, 170/177/156, 251/235/215.
- One minute rows pinned to the cutoff: 15.0% anchor, 3.2% GPS.
- Importance (gain share, both weeks alike): `segment_sum_seconds` 78%,
  `scheduled_remaining_seconds` 12%, `delay_seconds` 4%, `route_index` 2%.
- Both trainings stopped at the 2000 round cap (`LGBM_MAX_ROUNDS`), so validation
  loss was still falling. Left as is: raising it is tuning, and it would be done on a
  validation split, never on these weeks.
- The anchor model's numbers match ADR-0078's re-score to 0.2 s, a check that the
  restored database and the laptop database agree.

**Next.** Serve `lgbm_gps` live: the plan for the window model, adapted to this
model's per-ping inputs, goes to Andrew for approval before any code.

## ADR-0078: An anchor is known only once the collector has received its ping

**Status.** Accepted (2026-12-25).

**Context.** `anchor_known_at` was the anchor's arrival plus its ping gap: the
moment the vehicle STAMPED the later of the two pings that bracket the stop. The
collector receives a ping later than that: feed latency plus the wait for the next
15 second poll. Found while building ADR-0069, where choosing GPS origins by `ts`
made `lgbm_gps` look 7.5 to 11.3 s better than it was. Measured on Nov 24, Dec 1 and
Dec 5 (5% samples, about 25K arrivals): the confirming ping's `ingested_at` ran past
`arrived_at + ping_gap` by a median 33 to 36 s, p90 about 70, p95 about 77, p99
about 89, and was late for 88 to 91% of arrivals. So every backtest since ADR-0038
let the model use an anchor about half a minute before a live system could have.

**Decision.** `RECEIVE_LAG_SECONDS = 80` (`network_state.py`) is added to the
anchor's known time everywhere it is used: the evaluation cutoff, the training
prediction instant, and the route conditions. 80 s is about the p95, chosen to err
against the model. It is a constant because the older weeks' scratch database has
no pings to look the real receive time up in; a live model uses the real one.
Tests: an anchor stamped before the cutoff but received after it is refused, and one
received just before it is used; both fail without the change.

**Result.** Re-scored Nov 9 to 22 with the same training rule (ADR-0061), source
`lgbm_exp_lag`, on rows where MTS, the old and the fixed model all predicted
(`scripts/site_vs_model_lag.sql`, written before the run). MAE in seconds:

| horizon | MTS clamped | site | old model | fixed model | fixed vs site |
|---|---|---|---|---|---|
| 1 | 42.5 | 62.0 | 31.8 | 38.9 | 23.1 better |
| 5 | 76.6 | 72.2 | 59.3 | 64.6 | 7.6 better |
| 10 | 97.0 | 82.3 | 79.6 | 83.5 | 1.3 worse |
| 20 | 127.5 | 116.9 | 107.8 | 110.2 | 6.7 better |

The fix costs 7.1 / 5.3 / 3.9 / 2.4 s, most at short horizons where a stale anchor
matters most. Against MTS the model is still lower at every horizon, by 8.6 / 15.6 /
13.9 / 13.5% instead of the 25 / 23 / 18 / 16% previously reported. Against the site
it loses at 10 minutes in both weeks (by 1.8 and 0.5 s), the horizon the site's bias
is measured at.

**Consequence.** By the rule set before this was run (serve the model live only if
it beats the site at all four horizons), the anchor model is not served live. The
README headline is corrected to these numbers. `lgbm_gps` (ADR-0069), which does not
wait for an arrival, is the candidate instead.

**Rejected.**
- The median lag (about 35 s) instead of the p95. It would flatter the model on the
  half of anchors that arrived later, and choosing it after seeing that 80 s loses at
  10 minutes would be tuning against the test weeks. 80 s is not revisited on these
  weeks.
- Leaving the backtest as it was and correcting only the live path. The headline
  would then describe a system that cannot exist.

**Known limits.** The lag was measured on the merged-GPS weeks; Nov 9 to 22 were
collected at a 30 s poll by one collector, where the wait for a poll is longer, so
80 s may be closer to the median there than the p95. MTS's own predictions are
selected by their feed time (Phase 4) and are not given the same lag, which if
anything favours MTS in this table.

**What breaks at scale.** Nothing new: a constant in two SQL expressions. A live
model must use the real receive time, which needs `ingested_at` on the anchor's
ping, not this constant.

## ADR-0079: Serve the GPS model live from a capped job on the collector

**Status:** Provisional (2026-12-28). Accepted once the first weekly GPS model is
served and live scoring (below) has a week of numbers.

The GPS model (ADR-0069) beat MTS and the anchor model at every horizon on two
held-out fortnights, but only on recorded data. This is how it reaches the site.

**Decision.**
- **Training stays off the collector** (ADR-0049). The weekly run on a GitHub
  runner trains the GPS model after the anchor week has loaded, scores it on the
  week it has never seen, and uploads it to `models/gps/<week>/<run>/`. It moves
  `models/gps/latest.json` only if the model beats MTS at every horizon on
  identical rows, and writes the pointer last, so the job never sees a half
  uploaded model. Its scored rows and its `model_runs` row stay on the runner,
  because the site reads the newest `model_runs` row for its window.
- **Inference runs in one job on the collector**, `ontime-live-gps`, every 30 s.
  Each pass takes every trip with a ping received in the last 5 minutes, builds
  features with the same code as training (`assemble_trips`, `gps_features`) from
  only the pings received so far, predicts every stop ahead, and replaces those
  trips' rows in `live_predictions` in one transaction.
- **The job cannot crowd the poller.** systemd caps it at 400 MB with no swap,
  `Nice=10`, CPU and IO weight 20, one LightGBM thread, and a high OOM score, so
  if memory runs out the kernel kills it, not Postgres or the poller.
- **Model changes are checked, not trusted.** The job reads the pointer hourly,
  downloads to a staging folder, refuses a model whose hash differs from the
  pointer or whose feature list is not the GPS one, and keeps the old model on any
  failure. It serves nothing if the model was fit more than 21 days ago: a weekly
  model is 9 days old when it lands and 16 when replaced.
- **The API reads, it never predicts.** `/api/stops/{id}/upcoming` and
  `/api/live/trips/{id}` use a live row under 90 s old (three passes), else MTS
  less the measured bias. Each answer carries `our_basis`, `gps` or `corrected`,
  and the site says "live model" only for `gps`.
- `live_predictions` is an **unlogged** table: it is rewritten every 30 s, so a
  crash that empties it costs one pass, and it adds no WAL.

**Measured before deploying.**
- **Load on the laptop:** the busiest weekday pass (475 trips, about 6,200
  predictions) took a median 1.6 s to load and 0.35 s to predict, with the
  process at 160 to 190 MB. On the collector it idles at 44 MB with 930 MB of the
  box available.
- **Parity:** over 23,673 trip-moments of Dec 2, live features matched the
  training path's exactly wherever both chose the same origin ping (334,584
  rows). The test found one bug first: 2% of pings are stamped after the
  collector received them (a clock fault in the feed). Fixed by treating a ping
  as available at the later of the two times, in training too. The remaining
  1.5% differ because a late, out of order ping or a vehicle handover makes live
  pick a newer origin, which is the live side being right.

**Rejected.**
- **Predicting inside the API request:** model load and feature building on the
  request path of a 2 GB box, and the cost grows with riders, not buses.
- **A managed endpoint (SageMaker, Lambda):** money the project does not spend,
  and a network hop for a model that takes 0.35 s per pass on one core.
- **A logged table, or keeping every live prediction:** about 6,000 rows every
  30 s is roughly 18M row writes a day of WAL for data that is stale in 90 s.
- **Serving the anchor model:** the GPS model beats it at every horizon (ADR-0069).
- **No gate, or gating on the training score:** the gate is the held-out week,
  the same standard as the headline, and a failed gate leaves the last good model.

**Not done yet.** Live scoring. Offline MAE is not live MAE: pings arrive in
bursts, feeds change and the bus lag is real. The plan is for the nightly job to
score a sample of live rows against inferred arrivals, as source `lgbm_gps_live`,
on the same rows as MTS. That needs a storage decision first, because the table
above keeps only the newest row.

**What breaks at scale.** One single-threaded pass over every running bus. At
MTS's size it uses a few seconds of a 30 s budget; a system ten times larger
would need passes split by route or the job moved to its own small instance. A
t4g.small also runs on CPU credits: they stayed full through the weekly runs, and
that is the number to watch.

**In an interview.** "The model trains where compute is free and serves next to
the data. I capped the serving job so it can only ever hurt itself, proved the
live features equal the training ones, and the site only says 'model' where the
model actually ran."

## ADR-0080: Drive can follow a running trip, a fixed delay behind real time

**Status:** Accepted. Adds to ADR-0055, which stays as it is for replays.

A "Ride along" button on each arrival at a stop opens Drive on that trip's bus, with
the time MTS expects it at your stop and the time we do.

**Decision.** The bus is drawn 100 seconds behind real time, always between two
positions it really reported. The countdown to your stop uses the current time.
`GET /api/live/trips/{trip_id}` reads stored pings, MTS's newest prediction per
stop and the live GPS job's rows; no model runs in a request. Where there is no
fresh GPS row, "ours" is MTS less the measured bias, and the screen says which of
the two it is. Simulated traffic is off.

**Why 100 seconds.** Measured on the last day of pings in the local database: a ping
reaches the collector a median 44 s after the bus stamps it (p90 57 s), and the
next follows about 30 s later. So the newest ping held is up to 76 s old at the
median and 94 s at p90. My first proposal of 45 to 60 s would have left the bus
standing still waiting for data much of the time.

**Rejected.** Guessing forward from the last position: it looks current, but the bus
overshoots stops and red lights and then jumps back, and it would show something
that did not happen. A delay that adapts to each bus's lag: smoother on a good
feed, but the replay clock would speed up and slow down, which reads as the bus
doing so.

**Known limits.** About one gap in ten is longer than the delay covers: the bus
waits, then moves on. A bus still finishing its previous trip has no position yet,
so the screen says so instead of drawing one.

**What breaks at scale.** Each rider polls every 5 s, and each poll reads the whole
trip's pings, stops and shape. Fine for a few riders. With many, cache the response
for a few seconds per trip and send the shape and stops only once.

**In an interview.** "I could make it look live by guessing where the bus is. I
measured how late positions arrive and drew it that far behind, so everything on
screen happened, and only the arrival time is a prediction."

## ADR-0081: The accuracy page is a dashboard

**Status:** Accepted

**Decision.** "How accurate is this?" is three dashboard pages (Overview, Routes,
Model). The current screen is named by the URL hash. Figures come from the API,
except the GPS model comparison and the changelog, which live in
`web/src/content/backtest.ts`. The charts are hand-written SVG and CSS, and Recharts
is removed.

**Why.** A hash needs no rewrite rule on CloudFront. Two small charts did not
justify a chart library. The API does not serve the GPS model's scores.

**Rejected.** A router dependency: five screens do not need one.

**What breaks.** The checked-in GPS figures go stale until the API serves them.

## ADR-0082: The site scores every source with the model's clamp

**Status:** Accepted

**Decision.** The headline, route table and histogram read a view, `scored_errors`,
that floors each signed error at minus the horizon (ADR-0044). The histogram is
also restricted to arrivals every source scored (ADR-0043). Stored rows are
unchanged, so replays, arrivals and the stop bias still use MTS as published.

**Why.** The site compared a clamped model with unclamped MTS, which overstated the
lead, most at one minute.

**Rejected.** Clamping when rows are written: it would change the bias correction
riders see, and lose what MTS actually said.

**What breaks.** Migration 012 rebuilds only the week being shown; other days use
the slower live query until summarised again. The GPS model's serving gate
(ADR-0069) still compares with MTS as published.
