#!/usr/bin/env bash
# Ship a trained model's RESULTS from this laptop to the collection host.
#
# Training does not run on the collection host. It starved a t4g.small until the
# kernel could not schedule SSH, HTTP or the SSM agent, and took ten minutes of
# collection down with it, which is a permanent hole because realtime data cannot
# be backfilled. See DESIGN.md ADR-0049.
#
# So the laptop trains and this moves two things up:
#
#   model_runs          provenance: the split, the features, the parameters
#   prediction_errors   the scored rows for lgbm, segment_mean and persist_delay
#   headline_summary    rebuilt on the host for the test window, because the
#                       page reads that, not prediction_errors (ADR-0054)
#
# What it does NOT move is `mts`. The host scores MTS itself from its own
# arrivals, and it has more of them than the laptop does, because it holds both
# collectors' GPS merged. Overwriting that with the laptop's thinner set would
# throw away the better ground truth.
#
# That raises the obvious question: are the two hosts' arrival times even the
# same? They are, and this script checks rather than assumes, because the whole
# operation is unsound if they are not. A prediction made against one host's
# anchors and scored against another host's arrivals is comparing to a different
# truth.
set -euo pipefail

HOST="${1:-}"
if [[ -z "$HOST" ]]; then
  echo "usage: $0 <ssh-target> [test_from] [test_to]" >&2
  echo "   eg: $0 ec2-user@44.250.116.92" >&2
  exit 2
fi

TEST_FROM="${2:-}"
TEST_TO="${3:-}"

LOCAL_URL="postgresql://ontime:ontime@localhost:${PGPORT:-5433}/ontime_sd"
MODEL_SOURCES="lgbm segment_mean persist_delay"
STAGE="$(mktemp -d -t ontime-ship-model)"
trap 'rm -rf "$STAGE"' EXIT

C_REMOTE='sudo -n docker exec -i ontime-sd-postgres'

echo "==> checking both ends"
psql "$LOCAL_URL" -tAc 'select 1' >/dev/null
ssh "$HOST" "$C_REMOTE pg_isready -U ontime -d ontime_sd" >/dev/null
echo "    local and remote databases both reachable"

# The window comes from the model run itself, so this cannot be pointed at a
# window the model never tested on.
if [[ -z "$TEST_FROM" || -z "$TEST_TO" ]]; then
  read -r TEST_FROM TEST_TO <<<"$(psql "$LOCAL_URL" -tAc \
    "select test_from || ' ' || test_to from model_runs order by trained_at desc limit 1")"
fi
if [[ -z "${TEST_FROM:-}" || -z "${TEST_TO:-}" ]]; then
  echo "error: no model_runs row locally. Train first: make model" >&2
  exit 1
fi
echo "==> test window $TEST_FROM .. $TEST_TO"

# --- the precondition -------------------------------------------------------
#
# Compare the ground truth both hosts derived, over the keys they share. Not a
# formality: if arrival times differ, the scored rows below are meaningless.
echo "==> verifying both hosts inferred the same arrival times"
psql "$LOCAL_URL" -tAc "\copy (
    select start_date, trip_id, stop_sequence, horizon_minutes, arrived_at
    from prediction_errors
    where source = 'mts' and start_date between '$TEST_FROM' and '$TEST_TO'
    order by start_date, trip_id, stop_sequence, horizon_minutes
    limit 60000
  ) to stdout csv" > "$STAGE/truth.csv"

sample_rows=$(wc -l < "$STAGE/truth.csv" | tr -d ' ')
if [[ "$sample_rows" -eq 0 ]]; then
  echo "error: no local MTS rows in $TEST_FROM..$TEST_TO to verify against." >&2
  exit 1
fi

# Streamed into psql's stdin rather than copied to a path. psql runs INSIDE the
# container, so a \copy from /tmp/x.csv reads the CONTAINER's /tmp and silently
# finds nothing. The first version of this did exactly that, and the check then
# "passed" because counting mismatches in an empty table returns zero. A
# precondition that passes when it did not run is worse than no precondition, so
# the loaded row count is asserted below before the comparison is believed.
{
  printf 'create temp table t (start_date date, trip_id text, stop_sequence int, horizon_minutes int, arrived_at timestamptz);\n'
  printf '\\copy t from stdin csv\n'
  cat "$STAGE/truth.csv"
  printf '\\.\n'
  printf "select 'loaded=' || count(*) from t;\n"
  printf "select 'mismatch=' || count(*) from t join prediction_errors pe
            on pe.start_date = t.start_date and pe.trip_id = t.trip_id
           and pe.stop_sequence = t.stop_sequence
           and pe.horizon_minutes = t.horizon_minutes and pe.source = 'mts'
          where pe.arrived_at <> t.arrived_at;\n"
  printf "select 'matched=' || count(*) from t join prediction_errors pe
            on pe.start_date = t.start_date and pe.trip_id = t.trip_id
           and pe.stop_sequence = t.stop_sequence
           and pe.horizon_minutes = t.horizon_minutes and pe.source = 'mts';\n"
} | gzip -c > "$STAGE/verify.sql.gz"

scp -q "$STAGE/verify.sql.gz" "$HOST:/tmp/ontime_verify.sql.gz"
verdict=$(ssh "$HOST" "gunzip -c /tmp/ontime_verify.sql.gz | $C_REMOTE psql -U ontime -d ontime_sd -tAq; rm -f /tmp/ontime_verify.sql.gz")

loaded=$(echo "$verdict" | sed -n 's/^loaded=//p' | tr -d '[:space:]')
mismatch=$(echo "$verdict" | sed -n 's/^mismatch=//p' | tr -d '[:space:]')
matched=$(echo "$verdict" | sed -n 's/^matched=//p' | tr -d '[:space:]')

if [[ "$loaded" != "$sample_rows" ]]; then
  echo "error: shipped $sample_rows sample rows but the host loaded '${loaded:-nothing}'." >&2
  echo "       Refusing to trust a comparison that did not run." >&2
  exit 1
fi
if [[ -z "$matched" || "$matched" -eq 0 ]]; then
  echo "error: none of the $sample_rows sampled arrivals exist on the host." >&2
  echo "       Run ontime-evaluate there first." >&2
  exit 1
fi
if [[ "$mismatch" != "0" ]]; then
  echo "error: $mismatch of $matched shared arrivals have different times." >&2
  echo "       Shipping predictions would score them against a different truth." >&2
  exit 1
fi
echo "    $matched of $loaded sampled arrivals shared, all identical"

# --- the payload ------------------------------------------------------------
echo "==> exporting model results"
psql "$LOCAL_URL" -tAc "\copy (
    select source, train_from, train_to, test_from, test_to, train_rows, test_rows,
           features, params, mae_by_horizon, notes
    from model_runs order by trained_at desc limit 1
  ) to stdout csv" > "$STAGE/model_runs.csv"

src_list=$(printf "'%s'," $MODEL_SOURCES); src_list="${src_list%,}"
psql "$LOCAL_URL" -tAc "\copy (
    select start_date, trip_id, stop_sequence, horizon_minutes, source,
           feed_version, stop_id, route_id, arrived_at, predicted_arrival,
           predicted_at, error_seconds, abs_error_seconds, ping_gap_seconds,
           service_minute, is_weekend, has_all_horizons
    from prediction_errors
    where source in ($src_list) and start_date between '$TEST_FROM' and '$TEST_TO'
  ) to stdout csv" > "$STAGE/scored.csv"
echo "    $(wc -l < "$STAGE/scored.csv" | tr -d ' ') scored rows, $(du -h "$STAGE/scored.csv" | cut -f1)"

echo "==> building the load script"
# One gzipped script streamed into psql, for the same reason as the check above:
# psql runs inside the container and cannot see the host's filesystem, so the
# data travels in stdin rather than as a path. gzip because the scored rows are
# a few hundred megabytes of CSV and compress by roughly ten to one.
{
  printf '\\set ON_ERROR_STOP on\n'
  printf 'begin;\n'

  printf 'create temp table mr_in (source text, train_from date, train_to date,'
  printf ' test_from date, test_to date, train_rows int, test_rows int,'
  printf ' features jsonb, params jsonb, mae_by_horizon jsonb, notes text);\n'
  printf '\\copy mr_in from stdin csv\n'
  cat "$STAGE/model_runs.csv"
  printf '\\.\n'
  printf "insert into model_runs (source, train_from, train_to, test_from, test_to,
                                  train_rows, test_rows, features, params,
                                  mae_by_horizon, notes)
          select source, train_from, train_to, test_from, test_to,
                 train_rows, test_rows, features, params, mae_by_horizon,
                 coalesce(notes, '') || ' [trained off-host, shipped by ship-model.sh]'
          from mr_in;\n"

  printf 'create temp table pe_in (like prediction_errors including defaults);\n'
  printf '\\copy pe_in (start_date, trip_id, stop_sequence, horizon_minutes, source,'
  printf ' feed_version, stop_id, route_id, arrived_at, predicted_arrival, predicted_at,'
  printf ' error_seconds, abs_error_seconds, ping_gap_seconds, service_minute,'
  printf ' is_weekend, has_all_horizons) from stdin csv\n'
  cat "$STAGE/scored.csv"
  printf '\\.\n'
  printf "select 'staged=' || count(*) from pe_in;\n"

  # Only rows whose arrival the host already scored for MTS. A prediction with
  # no MTS counterpart cannot be compared against anything, and would only widen
  # the population the matched headline then intersects away.
  printf "delete from pe_in p where not exists (
            select 1 from prediction_errors pe
            where pe.source = 'mts' and pe.start_date = p.start_date
              and pe.trip_id = p.trip_id and pe.stop_sequence = p.stop_sequence
              and pe.horizon_minutes = p.horizon_minutes);\n"
  printf "select 'comparable=' || count(*) from pe_in;\n"

  printf "insert into prediction_errors
            (start_date, trip_id, stop_sequence, horizon_minutes, source,
             feed_version, stop_id, route_id, arrived_at, predicted_arrival,
             predicted_at, error_seconds, abs_error_seconds, ping_gap_seconds,
             service_minute, is_weekend, has_all_horizons)
          select start_date, trip_id, stop_sequence, horizon_minutes, source,
                 feed_version, stop_id, route_id, arrived_at, predicted_arrival,
                 predicted_at, error_seconds, abs_error_seconds, ping_gap_seconds,
                 service_minute, is_weekend, has_all_horizons
          from pe_in
          on conflict (start_date, trip_id, stop_sequence, horizon_minutes, source)
          do update set
              predicted_arrival = excluded.predicted_arrival,
              predicted_at      = excluded.predicted_at,
              error_seconds     = excluded.error_seconds,
              abs_error_seconds = excluded.abs_error_seconds,
              computed_at       = now();\n"
  printf 'commit;\n'
  printf "select 'final=' || source || ':' || count(*) from prediction_errors group by source;\n"
  printf "select 'model_runs=' || count(*) from model_runs;\n"
} | gzip -c > "$STAGE/load.sql.gz"
echo "    $(du -h "$STAGE/load.sql.gz" | cut -f1) compressed"

echo "==> loading on the remote host"
scp -q "$STAGE/load.sql.gz" "$HOST:/tmp/ontime_load.sql.gz"
result=$(ssh "$HOST" "gunzip -c /tmp/ontime_load.sql.gz | $C_REMOTE psql -U ontime -d ontime_sd -tAq")
echo "$result" | sed 's/^/    /'

staged=$(echo "$result" | sed -n 's/^staged=//p' | tr -d '[:space:]')
comparable=$(echo "$result" | sed -n 's/^comparable=//p' | tr -d '[:space:]')
if [[ -z "$staged" || "$staged" -eq 0 ]]; then
  echo "error: nothing was staged on the host, so nothing was inserted." >&2
  exit 1
fi
if [[ -z "$comparable" || "$comparable" -eq 0 ]]; then
  echo "error: staged $staged rows but none had an MTS counterpart to compare with." >&2
  exit 1
fi

ssh "$HOST" 'rm -f /tmp/ontime_load.sql.gz'

# The page reads a precomputed summary of prediction_errors, not the table itself
# (ADR-0054), so the rows just loaded are invisible to it until the summary is
# rebuilt for these days. One day per call, so the host never holds more than a
# day's rows in memory and a failure part way leaves earlier days done.
echo "==> rebuilding the headline summary for $TEST_FROM .. $TEST_TO"
if ! ssh "$HOST" "$C_REMOTE psql -U ontime -d ontime_sd -tAc \"select to_regproc('refresh_headline_summary') is not null\"" | grep -q t; then
  echo "error: the host has no refresh_headline_summary(). Deploy migration 007 first," >&2
  echo "       then run: make headline-summary FROM=$TEST_FROM TO=$TEST_TO on the host." >&2
  exit 1
fi
for day in $(psql "$LOCAL_URL" -tAc "select d::date from generate_series('$TEST_FROM'::date, '$TEST_TO'::date, interval '1 day') d"); do
  rows=$(ssh "$HOST" "$C_REMOTE psql -U ontime -d ontime_sd -tAc \"select refresh_headline_summary('$day')\"" | tr -d '[:space:]')
  echo "    $day: $rows summary rows"
done

# The replay list depends on which trips have LGBM rows, and the API reads it from a
# table rather than scanning (ADR-0065). One call, a few minutes on the host.
echo "==> rebuilding the serving tables (bias, early tail, replay)"
ssh "$HOST" "$C_REMOTE psql -U ontime -d ontime_sd -tAc \"select refresh_serving_tables()\"" >/dev/null

cat <<NOTES

==> shipped. The host now has a model run, so /api/window stops saying
    "no model run found" and the headline compares a matched population.

    curl -s https://d2ns6eg1tprflb.cloudfront.net/api/model-run
NOTES
