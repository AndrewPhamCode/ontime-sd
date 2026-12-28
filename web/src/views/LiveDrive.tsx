import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { api, type LiveTrip } from '../api/client';
import { Dashboard, formatDistance } from '../drive/Dashboard';
import { DriveMap, type DriveMapHandle } from '../drive/DriveMap';
import { buildDriveRoad, type DriveModel, type DriveStop } from '../drive/model';
import { useLiveClock } from '../drive/useLiveClock';
import { formatArrivalClock, formatWait, isTrolley } from '../lib/eta';
import { hasReached, LIVE_DELAY_MS, liveTrack, reachedAt } from '../lib/live';
import { buildPath, distanceAt, snap, type LonLat } from '../lib/replay';
import { loadRoads } from '../lib/roads';
import { useApi } from '../lib/useApi';
import { useSettings } from '../settings/SettingsContext';

const POLL_MS = 5_000;
// Older than this and the bus on screen has run out of positions to move through.
const STALE_SECONDS = 120;

/** Which running trip to follow, and the stop the rider is waiting at. */
export interface Ride {
  tripId: string;
  stopSequence: number;
}

function useLiveTrip(tripId: string) {
  const [state, setState] = useState<{
    data: LiveTrip | null;
    offsetMs: number;
    error: string | null;
  }>({ data: null, offsetMs: 0, error: null });

  useEffect(() => {
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    setState({ data: null, offsetMs: 0, error: null });
    const tick = async () => {
      try {
        const data = await api.liveTrip(tripId);
        const offsetMs = Date.parse(data.as_of) - Date.now();
        if (active) setState({ data, offsetMs, error: null });
      } catch (cause) {
        const error = cause instanceof Error ? cause.message : 'request failed';
        if (active) setState((current) => ({ ...current, error }));
      }
      if (active) timer = setTimeout(tick, POLL_MS);
    };
    void tick();
    return () => {
      active = false;
      if (timer) clearTimeout(timer);
    };
  }, [tripId]);

  return state;
}

/** A running trip from the chase camera, a little behind real time. */
export function LiveDrive({
  ride,
  day,
  onExit,
}: {
  ride: Ride;
  day: boolean;
  onExit: () => void;
}) {
  const { data, offsetMs, error } = useLiveTrip(ride.tripId);
  const { settings } = useSettings();

  // The route and the stops do not change while riding, so they are placed once.
  // The road and the 3D scenery are built from these and must not be rebuilt on
  // every poll.
  const hasShape = (data?.shape.length ?? 0) >= 2;
  const layout = useMemo(() => {
    if (!data || data.trip_id !== ride.tripId || data.shape.length < 2) return null;
    const path = buildPath(data.shape.map((p) => [p.lon, p.lat] as LonLat));
    let previous = 0;
    const distances = data.stops.map((s) => {
      previous = snap(path, [s.lon, s.lat], previous);
      return previous;
    });
    return { path, distances, stops: data.stops };
  }, [ride.tripId, hasShape, data?.trip_id]);

  const model = useMemo<DriveModel | null>(() => {
    if (!layout || !data || data.pings.length === 0) return null;
    const track = liveTrack(
      layout.path,
      data.pings.map((p) => ({ t: Date.parse(p.ts), lon: p.lon, lat: p.lat })),
    );
    const stops: DriveStop[] = layout.stops.map((s, i) => ({
      seq: s.stop_sequence,
      name: s.stop_name ?? s.stop_id,
      lon: s.lon,
      lat: s.lat,
      distance: layout.distances[i]!,
      arrivedAt: reachedAt(track, layout.distances[i]!),
      mts: null,
      lgbm: null,
    }));
    return { track, stops };
  }, [layout, data?.pings]);

  const trolley = isTrolley(data?.route_type ?? null);
  const roads = useApi(loadRoads);
  const ready = model !== null && !roads.loading;
  const road = useMemo(
    () => (ready ? buildDriveRoad(model, trolley ? null : roads.data) : null),
    [layout, ready, trolley, roads.data],
  );

  const mapRef = useRef<DriveMapHandle | null>(null);
  const onFrame = useCallback((t: number, dt: number) => mapRef.current?.update(t, dt), []);
  const t = useLiveClock(offsetMs, LIVE_DELAY_MS, onFrame);
  const time = useRef(t);
  time.current = t;
  const now = useCallback(() => time.current, []);

  const realNow = new Date(t + LIVE_DELAY_MS);
  const clock = (iso: string) => formatArrivalClock(iso, !settings.clock24);

  const mine = data?.stops.find((s) => s.stop_sequence === ride.stopSequence) ?? null;
  const mineIndex = model?.stops.findIndex((s) => s.seq === ride.stopSequence) ?? -1;
  const mineStop = mineIndex >= 0 ? model!.stops[mineIndex]! : null;
  const passed =
    model !== null && mineStop !== null && hasReached(model.track, t, mineStop.distance);
  const next = model?.stops.findIndex((s) => !hasReached(model.track, t, s.distance)) ?? -1;
  const away = model && mineStop ? mineStop.distance - distanceAt(model.track, t) : 0;
  const best = mine?.our_arrival ?? mine?.mts_arrival ?? null;
  const newest = data?.pings.at(-1);
  const age = newest ? Math.round((realNow.getTime() - Date.parse(newest.ts)) / 1000) : 0;

  return (
    <div className={day ? 'drive drive-day' : 'drive'}>
      <DriveMap
        key={day ? 'day' : 'night'}
        day={day}
        now={now}
        ref={mapRef}
        model={model}
        road={road}
        roads={roads.data}
        trolley={trolley}
        traffic={false}
      />
      <div className="drive-haze" aria-hidden="true" />

      {data ? (
        <>
          <div className="drive-top">
            <div className="drive-route">
              <button className="drive-exit" onClick={onExit} aria-label="Back to the map">
                &larr;
              </button>
              <span className="drive-badge">{data.route_short_name ?? data.route_id}</span>
              <div>
                <strong>{data.headsign ?? 'Destination unknown'}</strong>
                <small>
                  {!newest
                    ? 'No position yet'
                    : age > STALE_SECONDS
                      ? `No position for ${Math.round(age / 60)} min`
                      : `Live · ${LIVE_DELAY_MS / 1000} s behind`}
                </small>
              </div>
            </div>
          </div>

          {model ? <Dashboard track={model.track} road={road} t={t} /> : null}

          {mine ? (
            <div className="drive-next">
              <small>
                Your stop
                {passed || !model
                  ? ''
                  : ` · ${formatDistance(away)} · ${mineIndex - next + 1} stops away`}
              </small>
              <strong>{mine.stop_name ?? mine.stop_id}</strong>
              <b className="drive-wait">
                {passed
                  ? 'Arrived'
                  : best
                    ? formatWait(best, realNow)
                    : 'no prediction yet'}
              </b>
              <div className="drive-eta">
                <div>
                  <small>MTS says</small>
                  <b>{mine.mts_arrival ? clock(mine.mts_arrival) : 'no prediction'}</b>
                </div>
                <div>
                  <small>We say</small>
                  <b>{mine.our_arrival ? clock(mine.our_arrival) : 'no prediction'}</b>
                </div>
              </div>
              <small className="drive-foot">
                {mine.our_basis === 'gps'
                  ? 'Ours is the live GPS model.'
                  : mine.our_basis === 'corrected'
                    ? 'Ours is MTS less its measured error here, not a live model.'
                    : 'Not enough history for our own estimate.'}
              </small>
            </div>
          ) : null}
        </>
      ) : null}

      {!data && !error ? <div className="drive-note">Finding the bus…</div> : null}
      {error && !data ? (
        <div className="drive-note">Could not load this trip: {error}</div>
      ) : null}
      {data && !model ? (
        <div className="drive-note">
          {data.shape.length < 2
            ? 'This trip has no route shape to draw.'
            : 'No position for this bus yet. It may still be finishing its last trip.'}
        </div>
      ) : null}
    </div>
  );
}
