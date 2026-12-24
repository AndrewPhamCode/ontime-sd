import type { ReplayTrip } from '../api/client';
import {
  activeWindow,
  buildPath,
  buildTrack,
  snap,
  type LonLat,
  type Track,
} from '../lib/replay';
import { matchRoads, roadAt, type Road, type RoadProfile } from '../lib/roads';
import { addPauses, type Pause } from './dwell';
import { heightsFor } from './elevation';
import {
  BAY,
  BAY_DEPTH,
  bayAt,
  buildCorridor,
  busOffset,
  findTurns,
  lanePoint,
  type Corridor,
  type Turn,
} from './lanes';

export interface DriveStop {
  seq: number;
  name: string;
  lon: number;
  lat: number;
  /** Epoch ms of the inferred arrival. */
  arrivedAt: number;
  /** Distance along the road, metres. */
  distance: number;
  /** When the bus is drawn standing here. Null where the pings leave no time for it. */
  pause: Pause | null;
  mts: { predictedAt: number; errorSeconds: number } | null;
  lgbm: { predictedAt: number; errorSeconds: number } | null;
}

export interface DriveModel {
  track: Track;
  stops: DriveStop[];
}

/** Turn the API payload into something playable: the road as a path, every ping
 *  snapped onto it, and every stop placed at its distance along it. */
export function buildDriveModel(trip: ReplayTrip): DriveModel {
  const pings = trip.pings.map((p) => ({ t: Date.parse(p.ts), lon: p.lon, lat: p.lat }));
  // A trip with no stored shape falls back to the line its own pings draw, which
  // is rougher but still plays.
  const shape: LonLat[] =
    trip.shape.length >= 2
      ? trip.shape.map((p) => [p.lon, p.lat] as const)
      : pings.map((p) => [p.lon, p.lat] as const);
  const path = buildPath(shape);
  const full = buildTrack(path, pings);
  const window = activeWindow(full);
  const track = { ...full, start: window.start, end: window.end };

  let previous = 0;
  const stops = trip.stops.map((s) => {
    const distance = snap(path, [s.lon, s.lat], previous);
    previous = distance;
    const eta = (e: typeof s.mts) =>
      e
        ? { predictedAt: Date.parse(e.predicted_arrival), errorSeconds: e.error_seconds }
        : null;
    return {
      seq: s.stop_sequence,
      name: s.stop_name ?? s.stop_id,
      lon: s.lon,
      lat: s.lat,
      arrivedAt: Date.parse(s.arrived_at),
      distance,
      pause: null as Pause | null,
      mts: eta(s.mts),
      lgbm: eta(s.lgbm),
    };
  });
  const paused = addPauses(track, stops);
  stops.forEach((s, i) => (s.pause = paused.pauses[i]!));
  return { track: paused.track, stops };
}

/** Index of the first stop the bus has not yet reached at time t, or -1 once it
 *  has called at every stop. */
export function nextStopIndex(stops: readonly DriveStop[], t: number): number {
  return stops.findIndex((s) => s.arrivedAt > t);
}

/** The stop the bus is at, for the card. A pause is over in a blink at 30x, so it counts
 *  for at least `hold` of replay time from the arrival, and the latest stop wins. */
export function stopAt(
  stops: readonly DriveStop[],
  t: number,
  hold: number,
): DriveStop | null {
  for (let i = stops.length - 1; i >= 0; i -= 1) {
    const s = stops[i]!;
    if (s.arrivedAt > t) continue;
    return t < Math.max(s.pause?.to ?? 0, s.arrivedAt + hold) ? s : null;
  }
  return null;
}

/** The road a trip runs on: what the sign, the ribbon and the camera read. */
export interface DriveRoad {
  profile: RoadProfile | null;
  corridor: Corridor;
  turns: Turn[];
  /** Distances of the stops where the bus pulls over. */
  bays: number[];
}

/** `roads` is null for a trolley, which runs on its own track: no limit, no lanes. */
export function buildDriveRoad(
  model: DriveModel,
  roads: readonly Road[] | null,
): DriveRoad {
  const { path } = model.track;
  const profile = roads && roads.length > 0 ? matchRoads(path, roads) : null;
  const corridor = buildCorridor(path, profile, roads ? heightsFor(roads) : null);
  const turns = roads ? findTurns(path, profile) : [];
  const bays = model.stops
    .filter((s) => {
      const road = profile && roadAt(profile, s.distance)?.road;
      // Not on a freeway or a bridge, and not where the bay would run into a corner.
      return (
        s.pause !== null &&
        road &&
        !/^(motorway|trunk)/.test(road.class) &&
        lanePoint(corridor, s.distance).z < 0.3 &&
        !turns.some(
          (t) =>
            t.distance > s.distance - BAY.before - 8 &&
            t.distance < s.distance + BAY.after + 14,
        )
      );
    })
    .map((s) => s.distance);
  return { profile, corridor, turns, bays };
}

/** Metres left of the rightmost lane that the bus is drawn: over for a left turn, and
 *  negative, to the right, in a bay. */
export function busLeft(road: DriveRoad, model: DriveModel, distance: number): number {
  return (
    busOffset(road.corridor, road.turns, model.stops, distance) -
    BAY_DEPTH * bayAt(road.bays, distance)
  );
}
