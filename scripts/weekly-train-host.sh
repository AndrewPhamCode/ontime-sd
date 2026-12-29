#!/usr/bin/env bash
# One weekly run, on the training host (infra/trainer.tf). ADR-0060.
#
# Needs: HANDOFF_BUCKET, COLLECTOR_INSTANCE_ID, AWS credentials, docker, uv, jq,
# psql. Run by infra/trainer_user_data.sh on the training host, or by
# .github/workflows/weekly-train.yml on a GitHub runner. Either caller reports the
# outcome, so this script only has to exit non-zero on any failure.
#
# MODELS_BUCKET is where each trained model is kept (ADR-0067). Required for a
# real run, not for a dry run, which saves the model locally and uploads nothing.
#
# DRY_RUN=1 does everything except step 6: it reads from the collector, trains
# and builds the load, but never writes to the collector. Use it for the first
# run on a new host, to measure the export's cost and the job's peak memory.
#
# The collector is never reconfigured and never trains (ADR-0049). It is asked,
# through SSM Run Command, to do two cheap things: copy tables out to S3, and
# load finished results in. Everything heavy happens here, in a throwaway
# Postgres that dies with the instance.
#
# Steps:
#   1  ask the collector which days are scored and which weeks have a model run
#   2  pick the weeks (ontime-weekly --print-windows), stop cleanly if none
#   3  start a scratch Postgres and migrate it to the collector's schema version
#   4  export static GTFS, arrivals and the MTS scored rows from the collector
#   5  train every picked week, oldest first (ontime-model, expanding window:
#      all history from the first collected day, thinned by age, ADR-0061)
#   6  stream the results to the collector in one transaction per week, behind
#      the arrival-match check, then rebuild the headline summary for the week
#   7  export the GPS pings, train the GPS model (ADR-0069) on the same window,
#      score it on the same week here, upload it, and point the live job
#      (ontime_sd/live_gps.py) at it if it beats MTS at every horizon. Its
#      scored rows are never loaded on the collector: the score goes in the
#      model's manifest and in this log. Runs after step 6, so a GPS failure
#      never holds back the site's weekly scores; it still fails the run.
#
# A week is only ever loaded whole. If anything fails, nothing partial is left
# on the collector and the same week is picked again next run.
set -euo pipefail

: "${HANDOFF_BUCKET:?}" "${COLLECTOR_INSTANCE_ID:?}"
DRY_RUN="${DRY_RUN:-0}"
# Weeks trained per run, oldest first. One week of expanding-window training is
# roughly 2 to 3 hours on a 4 core runner, and the job has 4, so two weeks in one
# run would hit the timeout and score nothing. A backlog is caught up with extra
# manual runs, one week each.
MAX_WEEKS="${MAX_WEEKS:-1}"
[[ "$MAX_WEEKS" =~ ^[1-9][0-9]*$ ]] || { echo "error: MAX_WEEKS must be a positive whole number" >&2; exit 1; }
[[ "$DRY_RUN" == 0 || "$DRY_RUN" == 1 ]] || { echo "error: DRY_RUN must be 0 or 1" >&2; exit 1; }
[[ "$DRY_RUN" == 1 ]] && echo "==> dry run: nothing will be written to the collector or to S3 models"
if [[ "$DRY_RUN" == 0 ]]; then
  : "${MODELS_BUCKET:?a real run needs MODELS_BUCKET, so the model it trains is kept}"
fi
B="$HANDOFF_BUCKET"
C="$COLLECTOR_INSTANCE_ID"
RUN="$(date -u +%Y%m%dT%H%M%SZ)"
PFX="runs/$RUN"
WORK="$(mktemp -d)"
RUN_START=""   # the collector's clock when this run first touched it

PG_PORT=5433
export DATABASE_URL="postgresql://ontime:ontime@localhost:${PG_PORT}/ontime_sd"
LOCAL="psql $DATABASE_URL -X -q -v ON_ERROR_STOP=1"
# Every session this job opens on the collector runs with three limits, so it
# cannot crowd out the poller that shares the box (ADR-0049, ADR-0066):
#   - no parallel workers, so a big scan uses one of the two cores, not both
#   - lock_timeout: give up after 10 s waiting for a lock instead of queueing
#     behind (and in front of) the poller's writes
#   - statement_timeout: the batch ceiling (BATCH_COMMAND_TIMEOUT in db.py)
# A failed load rolls back whole and the week is picked again next run.
REMOTE_PGOPTIONS='-c max_parallel_workers_per_gather=0 -c lock_timeout=10s -c statement_timeout=1800s'
REMOTE_PSQL="docker exec -i -e PGOPTIONS='$REMOTE_PGOPTIONS' ontime-sd-postgres psql -U ontime -d ontime_sd -X -q -v ON_ERROR_STOP=1"
# Compression and upload on the collector run at the lowest CPU priority.
LOW='nice -n 19'

# Run a shell command on the collector and print its stdout. Fails the script if
# the command fails, times out or is cancelled. Output over about 24 KB is
# truncated by SSM, so bulk data goes through S3 instead, never through here.
ssm_run() {
  local params id status
  params="$(jq -n --arg c "$1" '{commands: [$c], executionTimeout: ["3000"]}')"
  # `|| return 1` here and in export_to_s3: the GPS step calls these inside an
  # `if`, where set -e is off, and an empty id would wait forever.
  id="$(aws ssm send-command --instance-ids "$C" --document-name AWS-RunShellScript \
        --parameters "$params" --timeout-seconds 600 \
        --query Command.CommandId --output text)" || return 1
  while :; do
    sleep 5
    status="$(aws ssm get-command-invocation --command-id "$id" --instance-id "$C" \
              --query Status --output text 2>/dev/null || echo Pending)"
    case "$status" in
      Success) break ;;
      Pending|InProgress|Delayed) ;;
      *)
        echo "error: collector command $id ended as $status" >&2
        aws ssm get-command-invocation --command-id "$id" --instance-id "$C" \
          --query '[StandardOutputContent,StandardErrorContent]' --output text >&2 || true
        return 1 ;;
    esac
  done
  aws ssm get-command-invocation --command-id "$id" --instance-id "$C" \
    --query StandardOutputContent --output text
}

# Run a SQL snippet on the collector. The SQL travels base64 encoded so no
# quoting layer between here, SSM and the remote shell can change it.
remote_sql() {
  ssm_run "echo $(printf '%s' "$1" | base64 | tr -d '\n') | base64 -d | $REMOTE_PSQL -t -A"
}

# Copy one query's result from the collector to S3 as gzipped CSV.
export_to_s3() { # name, select
  local sql
  sql="\\copy ($2) to stdout csv"
  ssm_run "set -euo pipefail; echo $(printf '%s\n' "$sql" | base64 | tr -d '\n') | base64 -d | $REMOTE_PSQL | $LOW gzip -1 | $LOW aws s3 cp - s3://$B/$PFX/$1.csv.gz" >/dev/null || return 1
  echo "    exported $1"
}

# Did this run cost the collector any polls? Runs scripts/poll_check.sql on
# poll_log from RUN_START to now, on every exit once the collector has been
# touched, so a run that dies halfway is checked too. It fails the job only for
# what the job can cause: a db_error, or the poller not trying (over 60 s after
# a healthy poll, or past its 300 s backoff after a failed one). MTS being down,
# with the poller still trying, is printed as a warning and does not fail the
# run: on 2026-12-28 a run whose week loaded was failed by five minutes of
# "All connection attempts failed" from MTS.
check_polls() {
  local out sql
  sql="$(sed "s/RUN_START/$RUN_START/g" "$(dirname "$0")/poll_check.sql")"
  out="$(remote_sql "$sql")" || { echo "error: could not read poll_log after the run" >&2; return 1; }
  local healthy_gap error_gap success_gap polls failed db_errors since_last last_healthy
  IFS='|' read -r healthy_gap error_gap success_gap polls failed db_errors since_last last_healthy <<<"$out"
  echo "==> collector during this run: $polls polls, $failed not ok ($db_errors db_error), longest gap without a good poll ${success_gap}s, last attempt ${since_last}s ago"
  local stalled=0 limit=60
  [[ "$last_healthy" == t ]] || limit=360
  if (( healthy_gap > 60 || error_gap > 360 || since_last > limit || db_errors > 0 )); then
    stalled=1
  fi
  if (( stalled )); then
    echo "error: the collector missed polls while this job ran (longest wait after a good poll ${healthy_gap}s, after a failed one ${error_gap}s). Check poll_log from $RUN_START." >&2
    return 1
  fi
  if (( success_gap > 60 )); then
    echo "warning: MTS's feed failed for up to ${success_gap}s during this run ($failed failed polls, none ours); the poller kept trying, so the run is not failed."
  fi
}

on_exit() {
  local status=$?
  docker rm -f ontime-train-pg >/dev/null 2>&1 || true
  rm -rf "$WORK"
  if [[ -n "$RUN_START" ]]; then
    check_polls || status=1
  fi
  exit "$status"
}
trap on_exit EXIT

# --------------------------------------------------------------------- 1, 2
echo "==> asking the collector what is scored"
facts="$(remote_sql "
select 'D ' || d::date from generate_series('2026-09-01'::date, current_date, interval '1 day') d
 where exists (select 1 from prediction_errors where source = 'mts' and start_date = d::date);
select 'M ' || test_from from (select distinct test_from from model_runs) s;
select 'V ' || max(version) from schema_migrations;
select 'F ' || min(start_date) from arrivals;
select 'H ' || (to_regproc('refresh_headline_summary') is not null);
select 'T ' || now();
")"
RUN_START="$(sed -n 's/^T //p' <<<"$facts")"
sed -n 's/^D //p' <<<"$facts" > "$WORK/days.txt"
sed -n 's/^M //p' <<<"$facts" > "$WORK/mondays.txt"
REMOTE_VERSION="$(sed -n 's/^V //p' <<<"$facts" | tr -d '[:space:]')"
# First collected day: the expanding window trains from here (ADR-0061).
FIRST_COLLECTED="$(sed -n 's/^F //p' <<<"$facts" | tr -d '[:space:]')"
[[ -n "$FIRST_COLLECTED" ]] || { echo "error: no arrivals on the collector" >&2; exit 1; }
TRAIN_ARGS="$(uv run ontime-weekly --print-training-args)"
if ! grep -q '^H t' <<<"$facts"; then
  echo "error: the collector has no refresh_headline_summary(); deploy migration 007 first" >&2
  exit 1
fi
echo "    $(wc -l < "$WORK/days.txt" | tr -d ' ') scored days, $(wc -l < "$WORK/mondays.txt" | tr -d ' ') model runs, schema $REMOTE_VERSION"

uv sync --quiet
uv run ontime-weekly --print-windows --max-weeks "$MAX_WEEKS" \
  --scored-days-file "$WORK/days.txt" --scored-mondays-file "$WORK/mondays.txt" > "$WORK/windows.txt"
if [[ ! -s "$WORK/windows.txt" ]]; then
  echo "==> nothing to do: every complete week is already scored"
  exit 0
fi
echo "==> weeks to score"
sed 's/^/    /' "$WORK/windows.txt"

FIRST_DAY="$(awk 'NR==1{print $1}' "$WORK/windows.txt")"   # first train_from
LAST_DAY="$(awk 'END{print $4}' "$WORK/windows.txt")"      # last test_to

# ------------------------------------------------------------------------- 3
echo "==> starting a scratch Postgres"
docker run -d --name ontime-train-pg -p "${PG_PORT}:5432" --shm-size=512m \
  -e POSTGRES_USER=ontime -e POSTGRES_PASSWORD=ontime -e POSTGRES_DB=ontime_sd \
  postgres:16 >/dev/null
for _ in $(seq 1 60); do
  pg_isready -h localhost -p "$PG_PORT" -U ontime -d ontime_sd >/dev/null 2>&1 && break
  sleep 1
done
pg_isready -h localhost -p "$PG_PORT" -U ontime -d ontime_sd >/dev/null
uv run ontime-migrate >/dev/null
LOCAL_VERSION="$($LOCAL -t -A -c 'select max(version) from schema_migrations' | tr -d '[:space:]')"
if [[ "$LOCAL_VERSION" != "$REMOTE_VERSION" ]]; then
  # The exports below are `select *`, so the two schemas must match exactly. A
  # mismatch means the repo ref ran ahead of (or behind) the deployed collector.
  echo "error: schema $LOCAL_VERSION here, $REMOTE_VERSION on the collector. Deploy first." >&2
  exit 1
fi

# ------------------------------------------------------------------------- 4
echo "==> exporting from the collector ($FIRST_DAY .. $LAST_DAY)"
# Static GTFS in dependency order, whole tables: they are the schedule, the same
# for every week, and small next to the capture.
# shapes is only for the GPS model, which measures progress along the route.
STATIC="feed_versions agencies routes stops shapes calendar calendar_dates service_dates trips stop_times"
for t in $STATIC; do export_to_s3 "$t" "select * from $t"; done
# All arrivals up to the end of the last test week, not just the two weeks. The
# segment means are fitted on every arrival up to the train end (segments.py has
# no lower bound), so cutting history here would quietly change the model and
# break comparability with every earlier row in the table.
export_to_s3 arrivals "select * from arrivals where start_date <= '$LAST_DAY'"
export_to_s3 prediction_errors \
  "select * from prediction_errors where source = 'mts' and start_date between '$FIRST_DAY' and '$LAST_DAY'"

echo "==> restoring"
for t in $STATIC arrivals prediction_errors; do
  aws s3 cp "s3://$B/$PFX/$t.csv.gz" - | gunzip | $LOCAL -c "\\copy $t from stdin csv"
  echo "    $t: $($LOCAL -t -A -c "select count(*) from $t") rows"
done

# ------------------------------------------------------------------------- 7
# Train, score and (on a real run) upload the GPS model for the week in
# TRAIN_TO, TEST_FROM, TEST_TO and STAGE. Called in an `if`, where bash ignores
# set -e, so every step returns on failure explicitly.
GPS_FAILED=0
PINGS_LOADED=0

# GPS pings, from the first collected day to the end of the last test week:
# training reads every day, scoring reads the test week. Only the columns the
# model reads, and only pings it can use. Done here, after the anchor week has
# loaded, so a ping export or a full disk can only cost the GPS model. One file
# per week, so each collector command stays short (SSM) and is one index range
# scan. Pings are most of the data, so the scratch copy (read only) is loaded
# with no indexes, then gets the one index the model's per-day read uses.
load_pings() {
  local cols="vehicle_id, ts, trip_id, start_date, lat, lon, ingested_at" wk wk_end
  local files=()
  echo "==> exporting GPS pings ($FIRST_COLLECTED .. $LAST_DAY)"
  wk="$FIRST_COLLECTED"
  while [[ ! "$wk" > "$LAST_DAY" ]]; do
    wk_end="$(date -u -d "$wk + 6 days" +%F)" || return 1
    if [[ "$wk_end" > "$LAST_DAY" ]]; then wk_end="$LAST_DAY"; fi
    # One line: psql's \copy does not take a query over several lines.
    export_to_s3 "pings-$wk" "select $cols from vehicle_positions where start_date between '$wk' and '$wk_end' and trip_id is not null and lat is not null and lon is not null" || return 1
    files+=("pings-$wk")
    wk="$(date -u -d "$wk + 7 days" +%F)" || return 1
  done
  $LOCAL -c "alter table vehicle_positions drop constraint vehicle_positions_pkey;
             drop index vehicle_positions_trip_idx, vehicle_positions_ts_idx;" || return 1
  for f in "${files[@]}"; do
    aws s3 cp "s3://$B/$PFX/$f.csv.gz" - | gunzip \
      | $LOCAL -c "\\copy vehicle_positions ($cols) from stdin csv" || return 1
  done
  $LOCAL -c "create index vehicle_positions_trip_idx on vehicle_positions (start_date, trip_id, ts);
             analyze vehicle_positions;" || return 1
  echo "    vehicle_positions: $($LOCAL -t -A -c "select count(*) from vehicle_positions") rows"
  echo "    runner disk used, free: $(df -h --output=used,avail / | tail -1)"
  PINGS_LOADED=1
}

train_gps() {
  local dir="$STAGE/gps" sha cmp pfx
  if [[ "$PINGS_LOADED" == 0 ]]; then load_pings || return 1; fi
  echo "==> GPS model: train $FIRST_COLLECTED..$TRAIN_TO  test $TEST_FROM..$TEST_TO"
  # shellcheck disable=SC2086
  uv run ontime-model-gps --train-from "$FIRST_COLLECTED" --train-to "$TRAIN_TO" \
    --test-from "$TEST_FROM" --test-to "$TEST_TO" $TRAIN_ARGS --save-model "$dir" || return 1
  sha="$(jq -r '.files["model.txt"]' "$dir/manifest.json")" || return 1
  echo "    saved GPS model: $(du -sh "$dir" | cut -f1), sha256 ${sha:0:12}"

  # MAE in seconds on the identical rows, under the headline's filter. Counts
  # and averages only: these logs are public.
  cmp="$($LOCAL -t -A -F ' ' -c "
    select g.horizon_minutes, round(avg(m.abs_error_seconds), 1),
           round(avg(a.abs_error_seconds), 1), round(avg(g.abs_error_seconds), 1), count(*)
      from prediction_errors g
      join prediction_errors m on m.source = 'mts' and m.start_date = g.start_date
       and m.trip_id = g.trip_id and m.stop_sequence = g.stop_sequence
       and m.horizon_minutes = g.horizon_minutes
      join prediction_errors a on a.source = 'lgbm' and a.start_date = g.start_date
       and a.trip_id = g.trip_id and a.stop_sequence = g.stop_sequence
       and a.horizon_minutes = g.horizon_minutes
     where g.source = 'lgbm_gps' and g.start_date between '$TEST_FROM' and '$TEST_TO'
       and m.has_all_horizons and m.ping_gap_seconds <= 180
     group by 1 order by 1")" || return 1
  echo "    MAE on identical rows (seconds): horizon, MTS, anchor model, GPS model, rows"
  sed 's/^/      /' <<<"$cmp"
  # The live job serves this model in place of MTS plus bias, so it has to beat
  # MTS at every horizon on the week it has never seen. A model that does not
  # is kept in S3 for a look, but latest.json is left where it was.
  local beats
  beats="$(awk 'BEGIN{ok=1; n=0} {n++; if ($4 >= $2 || $5 == 0) ok=0} END{print (ok && n == 4) ? 1 : 0}' <<<"$cmp")"

  if [[ "$DRY_RUN" == 1 ]]; then
    echo "==> dry run: GPS model not uploaded (would be served: $([[ $beats == 1 ]] && echo yes || echo no))"
    return 0
  fi
  pfx="models/gps/$TEST_FROM/$RUN"
  aws s3 cp "$dir" "s3://$MODELS_BUCKET/$pfx/" --recursive --only-show-errors || return 1
  echo "    GPS model uploaded to s3://$MODELS_BUCKET/$pfx/"
  if [[ "$beats" != 1 ]]; then
    echo "error: the GPS model does not beat MTS at every horizon; models/gps/latest.json not moved" >&2
    return 1
  fi
  # Written last, so the live job only ever sees a model whose files are all up.
  jq -n --arg test_from "$TEST_FROM" --arg prefix "$pfx" --arg run "$RUN" --arg sha256 "$sha" \
     --arg fit_through "$(jq -r .fit_through "$dir/manifest.json")" \
     '{test_from: $test_from, prefix: $prefix, run: $run, model_sha256: $sha256, fit_through: $fit_through}' \
    | aws s3 cp - "s3://$MODELS_BUCKET/models/gps/latest.json" --only-show-errors || return 1
  echo "    models/gps/latest.json now points at $pfx"
}

# ------------------------------------------------------------------------- 5, 6
while read -r TRAIN_FROM TRAIN_TO TEST_FROM TEST_TO; do
  echo "==> train $TRAIN_FROM..$TRAIN_TO  test $TEST_FROM..$TEST_TO"
  # Train from the first collected day, thinned by age to a fixed row budget. The
  # window TRAIN_FROM (7 days) from ontime-weekly is the eligibility rule and the
  # README baseline, not the training set. ADR-0061.
  # shellcheck disable=SC2086
  STAGE="$WORK/load-$TEST_FROM"
  mkdir -p "$STAGE"
  uv run ontime-model --train-from "$FIRST_COLLECTED" --train-to "$TRAIN_TO" \
    --test-from "$TEST_FROM" --test-to "$TEST_TO" $TRAIN_ARGS --save-model "$STAGE/model"
  echo "    saved model: $(du -sh "$STAGE/model" | cut -f1), sha256 $(jq -r '.files["model.txt"]' "$STAGE/model/manifest.json" | cut -c1-12)"

  echo "==> building the load for $TEST_FROM..$TEST_TO"
  $LOCAL -c "\\copy (
      select source, train_from, train_to, test_from, test_to, train_rows, test_rows,
             features, params, mae_by_horizon, notes
      from model_runs where test_from = '$TEST_FROM' order by trained_at desc limit 1
    ) to stdout csv" > "$STAGE/model_runs.csv"
  $LOCAL -c "\\copy (
      select start_date, trip_id, stop_sequence, horizon_minutes, source,
             feed_version, stop_id, route_id, arrived_at, predicted_arrival,
             predicted_at, error_seconds, abs_error_seconds, ping_gap_seconds,
             service_minute, is_weekend, has_all_horizons
      from prediction_errors
      where source in ('lgbm','segment_mean','persist_delay')
        and start_date between '$TEST_FROM' and '$TEST_TO'
    ) to stdout csv" > "$STAGE/scored.csv"
  [[ -s "$STAGE/model_runs.csv" && -s "$STAGE/scored.csv" ]] || { echo "error: the model produced no rows" >&2; exit 1; }

  {
    printf '\\set ON_ERROR_STOP on\nbegin;\n'
    printf 'create temp table mr_in (source text, train_from date, train_to date, test_from date, test_to date, train_rows int, test_rows int, features jsonb, params jsonb, mae_by_horizon jsonb, notes text);\n'
    printf '\\copy mr_in from stdin csv\n'; cat "$STAGE/model_runs.csv"; printf '\\.\n'
    printf 'create temp table pe_in (like prediction_errors including defaults);\n'
    printf '\\copy pe_in (start_date, trip_id, stop_sequence, horizon_minutes, source, feed_version, stop_id, route_id, arrived_at, predicted_arrival, predicted_at, error_seconds, abs_error_seconds, ping_gap_seconds, service_minute, is_weekend, has_all_horizons) from stdin csv\n'
    cat "$STAGE/scored.csv"; printf '\\.\n'

    # The precondition ship-model.sh checks from the outside, here done inside the
    # transaction so a failure rolls everything back. Both sides used the SAME
    # exported arrivals, so a mismatch means the collector inferred different
    # times since the export, and scoring against them would compare to a
    # different truth. Also refuses to pass when nothing was compared, because a
    # check that matched zero rows has not run.
    cat <<'SQL'
do $$
declare staged int; matched int; mismatched int;
begin
  select count(*) into staged from pe_in;
  select count(*), count(*) filter (where pe.arrived_at <> p.arrived_at)
    into matched, mismatched
    from pe_in p join prediction_errors pe
      on pe.source = 'mts' and pe.start_date = p.start_date and pe.trip_id = p.trip_id
     and pe.stop_sequence = p.stop_sequence and pe.horizon_minutes = p.horizon_minutes;
  if staged = 0 then raise exception 'nothing staged'; end if;
  if matched = 0 then raise exception 'none of % staged rows have an MTS counterpart', staged; end if;
  if mismatched > 0 then
    raise exception '% of % shared arrivals differ in time; refusing to score against a different truth', mismatched, matched;
  end if;
  raise notice 'check ok: % staged, % shared, all identical', staged, matched;
end $$;

delete from pe_in p where not exists (
  select 1 from prediction_errors pe
  where pe.source = 'mts' and pe.start_date = p.start_date and pe.trip_id = p.trip_id
    and pe.stop_sequence = p.stop_sequence and pe.horizon_minutes = p.horizon_minutes);

SQL
    # One insert per day, still inside the one transaction, so the load stays all or
    # nothing. A single insert of the whole week (11.4M rows for Dec 7 to 13) ran
    # past the collector's 30 minute statement_timeout on 2026-12-25 and was
    # cancelled; a day is about a seventh of that. The timeout is a guard for the
    # collector and is kept as it is.
    for day in $(seq 0 6); do
      cat <<SQL
insert into prediction_errors
  (start_date, trip_id, stop_sequence, horizon_minutes, source, feed_version, stop_id,
   route_id, arrived_at, predicted_arrival, predicted_at, error_seconds, abs_error_seconds,
   ping_gap_seconds, service_minute, is_weekend, has_all_horizons)
select start_date, trip_id, stop_sequence, horizon_minutes, source, feed_version, stop_id,
       route_id, arrived_at, predicted_arrival, predicted_at, error_seconds, abs_error_seconds,
       ping_gap_seconds, service_minute, is_weekend, has_all_horizons
from pe_in
where start_date = '$TEST_FROM'::date + $day
on conflict (start_date, trip_id, stop_sequence, horizon_minutes, source) do update set
  predicted_arrival = excluded.predicted_arrival, predicted_at = excluded.predicted_at,
  error_seconds = excluded.error_seconds, abs_error_seconds = excluded.abs_error_seconds,
  computed_at = now();
SQL
    done
    # A row outside the week would be silently skipped by the per-day inserts.
    cat <<SQL
do \$\$ begin
  if exists (select 1 from pe_in where start_date not between '$TEST_FROM' and '$TEST_TO') then
    raise exception 'staged rows outside $TEST_FROM..$TEST_TO';
  end if;
end \$\$;
SQL
    cat <<'SQL'
-- Last, so a failure above leaves no model_runs row and the week is picked again.
insert into model_runs (source, train_from, train_to, test_from, test_to, train_rows,
                        test_rows, features, params, mae_by_horizon, notes)
select source, train_from, train_to, test_from, test_to, train_rows, test_rows, features,
       params, mae_by_horizon,
       coalesce(notes, '') || ' [trained on the training host, loaded by weekly-train-host.sh]'
from mr_in;
commit;
SQL
    for day in $(seq 0 6); do
      printf "select refresh_headline_summary('%s'::date + %s);\n" "$TEST_FROM" "$day"
    done
    # The API's bias, early tail and replay tables (ADR-0065).
    printf "select refresh_serving_tables();\n"
  } | gzip -c > "$STAGE/load.sql.gz"

  if [[ "$DRY_RUN" == 1 ]]; then
    echo "==> dry run: built the load for $TEST_FROM..$TEST_TO ($(wc -l < "$STAGE/scored.csv" | tr -d ' ') rows), not loading it"
    train_gps || GPS_FAILED=1
    continue
  fi
  # The model goes up BEFORE the load. Once the load commits, model_runs has the
  # week and it is never trained again, so a model uploaded after a load that
  # then failed to upload would be lost for good. Each run gets its own prefix,
  # so a retried week never overwrites an earlier model.
  MODEL_PFX="models/$TEST_FROM/$RUN"
  aws s3 cp "$STAGE/model" "s3://$MODELS_BUCKET/$MODEL_PFX/" --recursive --only-show-errors
  echo "    model uploaded to s3://$MODELS_BUCKET/$MODEL_PFX/"

  aws s3 cp "$STAGE/load.sql.gz" "s3://$B/$PFX/load-$TEST_FROM.sql.gz" --only-show-errors
  echo "==> loading $TEST_FROM..$TEST_TO on the collector"
  ssm_run "set -euo pipefail; aws s3 cp s3://$B/$PFX/load-$TEST_FROM.sql.gz - | gunzip | $REMOTE_PSQL -t -A" | sed 's/^/    /'

  # Only a model whose week loaded becomes "latest". A model uploaded for a load
  # that failed stays in its own prefix, unreferenced, for debugging.
  jq -n --arg test_from "$TEST_FROM" --arg prefix "$MODEL_PFX" --arg run "$RUN" \
     --arg sha256 "$(jq -r '.files["model.txt"]' "$STAGE/model/manifest.json")" \
     '{test_from: $test_from, prefix: $prefix, run: $run, model_sha256: $sha256}' \
    | aws s3 cp - "s3://$MODELS_BUCKET/models/latest.json" --only-show-errors
  echo "    models/latest.json now points at $MODEL_PFX"

  # After the load: the site's week is in whatever happens to the GPS model.
  train_gps || GPS_FAILED=1
done < "$WORK/windows.txt"

if [[ "$GPS_FAILED" == 1 ]]; then
  echo "error: the GPS model step failed (the anchor week above is loaded)" >&2
  exit 1
fi
echo "==> done"
