#!/usr/bin/env bash
# One-off: re-score past weeks with the current model code and compare with the
# MAE recorded when each week was first scored. Runs on a throwaway cloud instance
# from the archive dump, so it never touches the collector. See ADR-0059.
#
# Env: HANDOFF_BUCKET, RUN_ID. Writes results to s3://$HANDOFF_BUCKET/revalidate/$RUN_ID/.
set -euo pipefail
: "${HANDOFF_BUCKET:?}" "${RUN_ID:?}"
OUT="s3://$HANDOFF_BUCKET/revalidate/$RUN_ID"
WORK=/var/tmp/reval; mkdir -p "$WORK"
export DATABASE_URL="postgresql://ontime:ontime@localhost:5433/ontime_hist"
SQL="psql $DATABASE_URL -X -q -v ON_ERROR_STOP=1"

docker run -d --name pg -p 5433:5432 --shm-size=1g -v /var/tmp/pgdata:/var/lib/postgresql/data \
  -e POSTGRES_USER=ontime -e POSTGRES_PASSWORD=ontime -e POSTGRES_DB=ontime_hist postgres:16 >/dev/null
for _ in $(seq 1 60); do pg_isready -h localhost -p 5433 -U ontime >/dev/null 2>&1 && break; sleep 1; done

aws s3 cp "s3://$HANDOFF_BUCKET/revalidate/ontime_sd-full-2026-12-16.dump" "$WORK/dump" --only-show-errors
args=(); for t in agencies arrivals calendar calendar_dates feed_versions model_runs prediction_errors routes schema_migrations segment_stats service_dates stop_times stops trips; do args+=(-t "$t"); done
pg_restore -d "$DATABASE_URL" --no-owner "${args[@]}" "$WORK/dump"
rm -f "$WORK/dump"

# Baseline: what each week scored when it was first run, before any of the new code.
$SQL -c "\\copy (select test_from, trained_at, mae_by_horizon from model_runs where test_from in ('2026-11-09','2026-11-16','2026-11-23') order by test_from, trained_at) to stdout csv" > "$WORK/before.csv"

uv sync --quiet
{
  while read -r tf tt sf st; do
    echo "=== train $tf..$tt test $sf..$st"
    uv run ontime-model --train-from "$tf" --train-to "$tt" --test-from "$sf" --test-to "$st" 2>&1 | grep -E 'train_rows|Phase 5|Traceback|Error' | cut -c1-200
  done <<WEEKS
2026-11-02 2026-11-08 2026-11-09 2026-11-15
2026-11-09 2026-11-15 2026-11-16 2026-11-22
2026-11-16 2026-11-22 2026-11-23 2026-11-29
WEEKS
} 2>&1 | tee "$WORK/runs.log"

$SQL <<'SQL' > "$WORK/after.txt"
\pset format aligned
select date_trunc('week', start_date)::date as week, source, horizon_minutes h, count(*) n,
       round(avg(abs_error_seconds),1) mae,
       round(100.0*avg((error_seconds = -horizon_minutes*60)::int),2) pinned_pct,
       round(100.0*avg((abs_error_seconds >= 300)::int),2) ge5m_pct
from prediction_errors
where source in ('lgbm','mts') and has_all_horizons and ping_gap_seconds <= 180
  and start_date between '2026-11-09' and '2026-11-29'
group by 1,2,3
order by 1,3,2;
SQL
aws s3 cp "$WORK/before.csv" "$OUT/before.csv" --only-show-errors
aws s3 cp "$WORK/after.txt" "$OUT/after.txt" --only-show-errors
aws s3 cp "$WORK/runs.log" "$OUT/runs.log" --only-show-errors
echo done
