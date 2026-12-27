-- The GPS model, served live (ADR-0069, ADR-0079).
--
-- 1. prediction_errors may hold the GPS model's scores: `lgbm_gps` from the weekly
--    run, `lgbm_gps_live` from scoring what the live job said.
--
--    The check is replaced NOT VALID. Validating would scan every row of the
--    largest table while holding the lock the drop took, and every existing row
--    already passed the old, narrower check, so there is nothing to find. New rows
--    are still checked.
alter table prediction_errors drop constraint prediction_errors_source_check;
alter table prediction_errors add constraint prediction_errors_source_check
    check (source in ('mts', 'persist_delay', 'segment_mean', 'lgbm',
                      'lgbm_gps', 'lgbm_gps_live'))
    not valid;

-- 2. The live job's newest prediction for each remaining stop of each active trip.
--    The API reads it by stop; the job rewrites it every pass.
--
--    UNLOGGED: the table is rebuilt from pings within one pass, so it needs no
--    crash safety, and skipping the write-ahead log keeps a write every 30 s cheap
--    on the 2 GB host. After a crash Postgres empties it and the API falls back to
--    MTS plus bias until the next pass, which is the correct behaviour anyway.
--
--    Keyed like prediction_errors (start_date, trip_id, stop_sequence) so a live
--    prediction can be matched to the arrival it predicted.
create unlogged table live_predictions (
    start_date         date        not null,
    trip_id            text        not null,
    stop_sequence      integer     not null,
    stop_id            text        not null,
    route_id           text,
    predicted_arrival  timestamptz not null,
    -- The ping the prediction started from: its vehicle time and when the
    -- collector received it. received - ts is how stale the bus position was.
    origin_ts          timestamptz not null,
    origin_received_at timestamptz not null,
    -- The pass that wrote it. The API ignores rows older than 90 s.
    predicted_at       timestamptz not null,
    -- The model file (manifest sha256), so a prediction names its model.
    model_sha256       text        not null,
    primary key (start_date, trip_id, stop_sequence)
);

-- The API's read: upcoming arrivals at one stop.
create index live_predictions_stop_idx on live_predictions (stop_id, predicted_arrival);
