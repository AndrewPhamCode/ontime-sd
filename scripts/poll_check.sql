-- Did the weekly run (scripts/weekly-train-host.sh) cost the collector polls?
-- RUN_START is replaced with the collector's clock when the run began. One row:
--   healthy_gap  longest wait after an ok or skipped poll before the next try.
--                The interval is 15 s (ADR-0052), so over 60 s means the poller
--                itself stalled, which is the job's fault. Fails the run.
--   error_gap    longest wait after an http_error or parse_error. The poller
--                backs off up to BACKOFF_MAX_SECONDS (300 s, config.py) when MTS
--                fails, so a longer wait here is a stall too. Fails over 360 s.
--   success_gap  longest stretch without a good poll, for any reason. Over 60 s
--                with the two above fine means MTS was down: a warning, not a
--                failure, since nothing this job does can fix it.
--   polls, failed, db_errors  counts over both feeds; any db_error fails.
--   since_last   seconds since the last attempt, and whether it was healthy,
--                so a poller that stopped at the end is caught too.
-- Only vehicle_positions is timed: the model and arrivals are built from it.
with vp as (
  select started_at, status,
         lead(started_at) over (order by started_at) - started_at as gap_after
    from poll_log
   where feed = 'vehicle_positions' and started_at >= 'RUN_START'
), good as (
  select started_at - lag(started_at) over (order by started_at) as gap
    from poll_log
   where feed = 'vehicle_positions' and started_at >= 'RUN_START'
     and status in ('ok', 'skipped_unchanged')
)
select
  coalesce(extract(epoch from (select max(gap_after) from vp
            where status in ('ok', 'skipped_unchanged')))::int, -1) as healthy_gap,
  coalesce(extract(epoch from (select max(gap_after) from vp
            where status in ('http_error', 'parse_error')))::int, -1) as error_gap,
  coalesce(extract(epoch from (select max(gap) from good))::int, -1) as success_gap,
  (select count(*) from poll_log where started_at >= 'RUN_START') as polls,
  (select count(*) from poll_log where started_at >= 'RUN_START'
     and status not in ('ok', 'skipped_unchanged')) as failed,
  (select count(*) from poll_log where started_at >= 'RUN_START'
     and status = 'db_error') as db_errors,
  extract(epoch from now() - coalesce((select max(started_at) from vp),
                                      'RUN_START'::timestamptz))::int as since_last,
  coalesce((select status in ('ok', 'skipped_unchanged') from vp
             order by started_at desc limit 1), true) as last_healthy;
