import type { ReplayTrip } from '../api/client';
import {
  activeWindow,
  buildPath,
  buildTrack,
  snap,
  type LonLat,
  type Track,
} from '../lib/replay';
import { matchRoads, type Road, type RoadProfile } from '../lib/roads';
import { heightsFor } from './elevation';
import { buildCorridor, findTurns, type Corridor, type Turn } from './lanes';

export interface DriveStop {
  seq: number;
  name: string;
  lon: number;
  lat: number;
  /** Epoch ms of the inferred arrival. */
  arrivedAt: number;
  /** Distance along the road, metres. */
  distance: number;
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
      mts: eta(s.mts),
      lgbm: eta(s.lgbm),
    };
  });
  return { track, stops };
}

/** Index of the first stop the bus has not yet reached at time t, or -1 once it
 *  has called at every stop. */
export function nextStopIndex(stops: readonly DriveStop[], t: number): number {
  return stops.findIndex((s) => s.arrivedAt > t);
}

/** The road a trip runs on: what the sign, the ribbon and the camera read. */
export interface DriveRoad {
  profile: RoadProfile | null;
  corridor: Corridor;
  turns: Turn[];
}

/** `roads` is null for a trolley, which runs on its own track: no limit, no lanes. */
export function buildDriveRoad(
  model: DriveModel,
  roads: readonly Road[] | null,
): DriveRoad {
  const { path } = model.track;
  const profile = roads && roads.length > 0 ? matchRoads(path, roads) : null;
  return {
    profile,
    corridor: buildCorridor(path, profile, roads ? heightsFor(roads) : null),
    turns: roads ? findTurns(path, profile) : [],
  };
}
