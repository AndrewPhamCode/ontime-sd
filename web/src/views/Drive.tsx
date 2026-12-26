import { useCallback, useMemo, useRef, useState } from 'react';
import { api, type ReplayTripSummary } from '../api/client';
import { DriveMap, type DriveMapHandle } from '../drive/DriveMap';
import { Hud } from '../drive/Hud';
import { buildDriveModel, buildDriveRoad } from '../drive/model';
import { useReplay } from '../drive/useReplay';
import { isTrolley } from '../lib/eta';
import { loadRoads } from '../lib/roads';
import { useApi } from '../lib/useApi';

/** Drive mode: a recorded trip replayed from a chase camera, with what MTS and
 *  our model predicted for each stop shown against what actually happened. */
export function Drive({ day }: { day: boolean }) {
  const trips = useApi(() => api.replayTrips());
  const [chosen, setChosen] = useState<ReplayTripSummary | null>(null);
  const current = chosen ?? trips.data?.[0] ?? null;

  const trip = useApi(
    () =>
      current ? api.replayTrip(current.start_date, current.trip_id) : Promise.resolve(null),
    [current?.start_date, current?.trip_id],
  );
  const model = useMemo(() => (trip.data ? buildDriveModel(trip.data) : null), [trip.data]);

  const roads = useApi(loadRoads);
  const trolley = isTrolley(current?.route_type ?? null);
  const road = useMemo(
    () =>
      model && !roads.loading ? buildDriveRoad(model, trolley ? null : roads.data) : null,
    [model, roads.loading, roads.data, trolley],
  );

  const [traffic, setTraffic] = useState(true);

  const mapRef = useRef<DriveMapHandle | null>(null);
  const onFrame = useCallback((t: number, dt: number) => mapRef.current?.update(t, dt), []);
  const replay = useReplay(model?.track.start ?? 0, model?.track.end ?? 0, onFrame);

  const time = useRef(0);
  time.current = replay.t;
  const now = useCallback(() => time.current, []);

  const empty = !trips.loading && (trips.data?.length ?? 0) === 0;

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
        traffic={traffic}
      />
      <div className="drive-haze" aria-hidden="true" />
      <Hud
        trips={trips.data ?? []}
        current={current}
        onChoose={setChosen}
        model={model}
        replay={replay}
        road={road}
        traffic={trolley ? null : traffic}
        onTraffic={setTraffic}
      />
      {trips.loading || trip.loading ? (
        <div className="drive-note">Loading trip…</div>
      ) : null}
      {trips.error || trip.error ? (
        <div className="drive-note">Could not load a trip: {trips.error ?? trip.error}</div>
      ) : null}
      {empty ? (
        <div className="drive-note">
          No replayable trips yet. A trip qualifies once every stop has a well observed
          arrival.
        </div>
      ) : null}
    </div>
  );
}
