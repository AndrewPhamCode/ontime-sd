/** Replaying a recorded trip as smooth motion along the road.
 *
 *  Display only. Nothing here feeds a metric: the arrival times and errors on
 *  screen come from the API untouched. This module only decides where to draw
 *  the bus between two GPS pings that are ~30 seconds (sometimes minutes) apart.
 *
 *  The idea: do not interpolate in latitude and longitude. Straight-lining
 *  between two pings cuts corners and drives the bus through buildings. Instead
 *  turn every ping into a single number, its distance along the route shape,
 *  interpolate that number in time, and read the position back off the shape.
 *  The bus can then only ever be on the road.
 */

export type LonLat = readonly [number, number];

export interface Ping {
  /** Epoch milliseconds. */
  t: number;
  lon: number;
  lat: number;
}

/** A polyline with the running distance to each vertex, in metres. */
export interface Path {
  points: readonly LonLat[];
  cumulative: readonly number[];
  length: number;
}

const M_PER_DEG_LAT = 111_320;

/** Metres per degree of longitude at this latitude. Fine over one city. */
function metresPerDegLon(lat: number): number {
  return M_PER_DEG_LAT * Math.cos((lat * Math.PI) / 180);
}

export function metres(a: LonLat, b: LonLat): number {
  const lat = (a[1] + b[1]) / 2;
  return Math.hypot((b[0] - a[0]) * metresPerDegLon(lat), (b[1] - a[1]) * M_PER_DEG_LAT);
}

export function buildPath(points: readonly LonLat[]): Path {
  const cumulative = [0];
  for (let i = 1; i < points.length; i += 1) {
    cumulative.push(cumulative[i - 1]! + metres(points[i - 1]!, points[i]!));
  }
  return { points, cumulative, length: cumulative[cumulative.length - 1] ?? 0 };
}

/** Compass bearing in degrees, 0 = north, clockwise. Null for identical points. */
export function bearing(a: LonLat, b: LonLat): number | null {
  const dx = (b[0] - a[0]) * metresPerDegLon((a[1] + b[1]) / 2);
  const dy = (b[1] - a[1]) * M_PER_DEG_LAT;
  if (Math.abs(dx) < 1e-6 && Math.abs(dy) < 1e-6) return null;
  return ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360;
}

/** Project a point onto one segment. Returns metres along the segment, clamped. */
function alongSegment(a: LonLat, b: LonLat, p: LonLat): { along: number; off: number } {
  const lat = (a[1] + b[1]) / 2;
  const kx = metresPerDegLon(lat);
  const ax = 0;
  const ay = 0;
  const bx = (b[0] - a[0]) * kx;
  const by = (b[1] - a[1]) * M_PER_DEG_LAT;
  const px = (p[0] - a[0]) * kx;
  const py = (p[1] - a[1]) * M_PER_DEG_LAT;
  const len2 = bx * bx + by * by;
  const u = len2 === 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / len2));
  const cx = ax + u * bx;
  const cy = ay + u * by;
  return { along: u * Math.sqrt(len2), off: Math.hypot(px - cx, py - cy) };
}

/** Distance along the path of the point on it nearest to `p`.
 *
 *  `from` restricts the search to the path at or after that distance, minus a
 *  small allowance for GPS jitter. This is what stops a route that doubles back
 *  on the same street (an out-and-back or a loop) from snapping a later ping to
 *  the earlier pass. Without it the bus would teleport backwards.
 */
export function snap(path: Path, p: LonLat, from = 0, slackMetres = 60): number {
  const floor = Math.max(0, from - slackMetres);
  let best = Infinity;
  let bestAlong = floor;
  for (let i = 0; i < path.points.length - 1; i += 1) {
    if (path.cumulative[i + 1]! < floor) continue;
    const { along, off } = alongSegment(path.points[i]!, path.points[i + 1]!, p);
    if (off < best) {
      best = off;
      bestAlong = Math.max(floor, path.cumulative[i]! + along);
    }
  }
  return bestAlong;
}

/** A position and facing at some distance along the path. */
export function pointAt(
  path: Path,
  distance: number,
): { lon: number; lat: number; heading: number } {
  const d = Math.max(0, Math.min(path.length, distance));
  const last = path.points.length - 1;
  if (last < 1) {
    const only = path.points[0] ?? [0, 0];
    return { lon: only[0], lat: only[1], heading: 0 };
  }
  // Binary search for the segment holding d.
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (path.cumulative[mid]! <= d) lo = mid;
    else hi = mid;
  }
  const a = path.points[lo]!;
  const b = path.points[hi]!;
  const span = path.cumulative[hi]! - path.cumulative[lo]!;
  const u = span === 0 ? 0 : (d - path.cumulative[lo]!) / span;
  const lon = a[0] + (b[0] - a[0]) * u;
  const lat = a[1] + (b[1] - a[1]) * u;

  // Face where the road goes a little way ahead, not along this one segment, so
  // the heading does not flick at every vertex of a curve.
  const ahead = Math.min(path.length, d + 25);
  const behind = Math.max(0, d - 25);
  const heading =
    ahead > behind ? (bearing(coordAt(path, behind), coordAt(path, ahead)) ?? 0) : 0;
  return { lon, lat, heading };
}

function coordAt(path: Path, distance: number): LonLat {
  const last = path.points.length - 1;
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (path.cumulative[mid]! <= distance) lo = mid;
    else hi = mid;
  }
  const a = path.points[lo]!;
  const b = path.points[hi]!;
  const span = path.cumulative[hi]! - path.cumulative[lo]!;
  const u =
    span === 0 ? 0 : Math.max(0, Math.min(1, (distance - path.cumulative[lo]!) / span));
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
}

/** A trip ready to play: each ping reduced to (time, distance along the road). */
export interface Track {
  path: Path;
  times: readonly number[];
  distances: readonly number[];
  start: number;
  end: number;
}

/** Snap every ping onto the path. Distance never decreases: a bus does not
 *  reverse down its own route, so a ping that snaps behind the previous one is
 *  jitter and is held at the previous distance. */
export function buildTrack(path: Path, pings: readonly Ping[]): Track {
  const sorted = [...pings].sort((x, y) => x.t - y.t);
  const times: number[] = [];
  const distances: number[] = [];
  let previous = 0;
  for (const ping of sorted) {
    const d = Math.max(previous, snap(path, [ping.lon, ping.lat], previous));
    times.push(ping.t);
    distances.push(d);
    previous = d;
  }
  return {
    path,
    times,
    distances,
    start: times[0] ?? 0,
    end: times[times.length - 1] ?? 0,
  };
}

/** Distance along the road at time t, linear between the bracketing pings. */
export function distanceAt(track: Track, t: number): number {
  const { times, distances } = track;
  if (times.length === 0) return 0;
  if (t <= times[0]!) return distances[0]!;
  const last = times.length - 1;
  if (t >= times[last]!) return distances[last]!;
  let lo = 0;
  let hi = last;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (times[mid]! <= t) lo = mid;
    else hi = mid;
  }
  const span = times[hi]! - times[lo]!;
  const u = span === 0 ? 0 : (t - times[lo]!) / span;
  return distances[lo]! + (distances[hi]! - distances[lo]!) * u;
}

/** Speed in metres per second, averaged over a window so it does not flicker
 *  from one ping interval to the next. */
export function speedAt(track: Track, t: number, windowMs = 60_000): number {
  const a = distanceAt(track, t - windowMs / 2);
  const b = distanceAt(track, t + windowMs / 2);
  return (b - a) / (windowMs / 1000);
}

/** Smallest signed angle from a to b, in (-180, 180]. */
export function angleDelta(a: number, b: number): number {
  return ((((b - a) % 360) + 540) % 360) - 180;
}

/** Move `current` toward `target` by a fraction, taking the short way round, so
 *  the camera swings through a corner instead of snapping to it. */
export function smoothBearing(current: number, target: number, fraction: number): number {
  return (current + angleDelta(current, target) * fraction + 360) % 360;
}

/** The part of the path between two distances, with interpolated end points, so
 *  a route can be drawn as "already driven" and "still to come" without relying
 *  on the renderer's own idea of progress along a line. */
export function slicePath(path: Path, from: number, to: number): LonLat[] {
  const a = Math.max(0, Math.min(path.length, from));
  const b = Math.max(a, Math.min(path.length, to));
  const out: LonLat[] = [coordAt(path, a)];
  for (let i = 0; i < path.points.length; i += 1) {
    const d = path.cumulative[i]!;
    if (d > a && d < b) out.push(path.points[i]!);
  }
  out.push(coordAt(path, b));
  return out;
}

/** The stretch of a track where the bus is actually going somewhere: from a
 *  moment before it first moves to a moment after the last time it is seen
 *  still. Collectors record a bus sitting at the depot for minutes before a trip
 *  and after it ends, and replaying that is dead air. A pause in the middle of
 *  the trip is real and is kept. */
export function activeWindow(
  track: Track,
  minMoveMetres = 25,
  padMs = 20_000,
): { start: number; end: number } {
  const { times, distances } = track;
  if (times.length < 2) return { start: track.start, end: track.end };
  const first = distances[0]!;
  const last = distances[distances.length - 1]!;
  if (last - first < minMoveMetres) return { start: track.start, end: track.end };
  let startIndex = 0;
  while (
    startIndex < distances.length - 1 &&
    distances[startIndex + 1]! - first < minMoveMetres
  ) {
    startIndex += 1;
  }
  let endIndex = distances.length - 1;
  while (endIndex > 0 && last - distances[endIndex - 1]! < minMoveMetres) {
    endIndex -= 1;
  }
  return {
    start: Math.max(track.start, times[startIndex]! - padMs),
    end: Math.min(track.end, times[endIndex]! + padMs),
  };
}
