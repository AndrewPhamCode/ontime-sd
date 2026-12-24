/** Lanes for Drive, worked out from the matched road.
 *
 *  The GTFS shape is one line, usually near the middle of the street. A bus drawn on
 *  it straddles the centre line. This builds a second line, the centre of the
 *  rightmost lane, and says how many lanes lie to its left. The bus, its path ribbon
 *  and the simulated cars are all placed relative to that one line, so they agree.
 *
 *  Coordinates are metres east (x) and north (y) of the start of the route. Display
 *  only: nothing here changes a distance, a time or an error. */
import { angleDelta, pointAt, type LonLat, type Path } from '../lib/replay';
import type { Road, RoadMatch, RoadProfile } from '../lib/roads';
import type { RoadHeights } from './elevation';

export const LANE_WIDTH = 3.4;

/** The same spherical metre the route distances and MapLibre's projection use, so the
 *  three agree. The true figure here is about 0.4% smaller. */
const M_PER_DEG_LAT = 111_320;

export interface Frame {
  lon0: number;
  lat0: number;
  kx: number;
}

export function frameAt(origin: LonLat): Frame {
  return {
    lon0: origin[0],
    lat0: origin[1],
    kx: 111_320 * Math.cos((origin[1] * Math.PI) / 180),
  };
}

export const toLocal = (f: Frame, p: LonLat): [number, number] => [
  (p[0] - f.lon0) * f.kx,
  (p[1] - f.lat0) * M_PER_DEG_LAT,
];

export const toLonLat = (f: Frame, x: number, y: number): [number, number] => [
  f.lon0 + x / f.kx,
  f.lat0 + y / M_PER_DEG_LAT,
];

/** Lanes to assume when OSM gives no count. Per direction. */
function assumedLanes(road: Road): number {
  if (road.class === 'motorway') return 4;
  if (road.class === 'trunk') return 3;
  if (road.class === 'primary' || road.class === 'secondary') return 2;
  return 1;
}

/** How a road divides: lanes going its way, lanes coming back, and the total, which
 *  can be one more than their sum when there is a centre turn lane. */
export function splitLanes(road: Road): { along: number; back: number; total: number } {
  if (road.oneway) {
    const n = road.lanes ?? assumedLanes(road);
    return { along: n, back: 0, total: n };
  }
  const { lanesForward, lanesBack, lanes } = road;
  if (lanesForward && lanesBack) {
    const total = Math.max(lanes ?? 0, lanesForward + lanesBack);
    return { along: lanesForward, back: lanesBack, total };
  }
  if (lanes) {
    const each = Math.max(1, Math.floor(lanes / 2));
    return { along: each, back: each, total: Math.max(lanes, 2) };
  }
  const each = assumedLanes(road);
  return { along: each, back: each, total: each * 2 };
}

export interface Corridor {
  frame: Frame;
  step: number;
  /** Centre of the rightmost lane, every `step` metres of the route. */
  x: Float64Array;
  y: Float64Array;
  /** Lanes going the bus's way, counting from the right. 0 where no road matched. */
  lanes: Uint8Array;
  /** Oncoming lanes, and how far left of the rightmost lane the nearest one is. */
  oncoming: Uint8Array;
  oncomingOffset: Float32Array;
  /** Height of the road, and of the oncoming one, which can be a separate bridge. */
  z: Float64Array;
  oncomingZ: Float64Array;
  /** Posted limit, mph. 0 where unknown. */
  mph: Uint8Array;
  length: number;
}

const headingVector = (deg: number): [number, number] => {
  const r = (deg * Math.PI) / 180;
  return [Math.sin(r), Math.cos(r)];
};

/** Fill the unmatched samples in place by drawing a line between their neighbours. */
function bridge(values: Float64Array, known: readonly boolean[]): void {
  let prev = -1;
  for (let i = 0; i < values.length; i += 1) {
    if (!known[i]) continue;
    if (prev >= 0 && i - prev > 1) {
      for (let k = prev + 1; k < i; k += 1) {
        const u = (k - prev) / (i - prev);
        values[k] = values[prev]! + (values[i]! - values[prev]!) * u;
      }
    }
    prev = i;
  }
}

function smooth(values: Float64Array, passes: number): void {
  for (let pass = 0; pass < passes; pass += 1) {
    let before = values[0]!;
    for (let i = 1; i < values.length - 1; i += 1) {
      const own = values[i]!;
      values[i] = (before + own + values[i + 1]!) / 3;
      before = own;
    }
  }
}

/** A gap longer than this has no road under it (a transit centre, a new street), so
 *  the line falls back to the route shape instead of cutting across. */
const MAX_BRIDGE_SAMPLES = 6;

/** No road climbs faster than this. Real approaches here peak at about 9%. */
const MAX_SLOPE = 0.12;

/** Spread a sudden change of height over the distance a road would need for it.
 *
 *  Where roads are stacked, the match can hop from the lower to the upper one within one
 *  step, and the bus would jump 6 m. Each point becomes the average of the lowest climb
 *  that clears everything near it and the highest one that stays under it. Neither is
 *  steeper than the limit, so nor is the average, and an ordinary climb is untouched. */
function easeClimbs(z: Float64Array, step: number) {
  const over = Float64Array.from(z);
  const under = Float64Array.from(z);
  const limit = MAX_SLOPE * step;
  const relax = (i: number, from: number) => {
    over[i] = Math.max(over[i]!, over[from]! - limit);
    under[i] = Math.min(under[i]!, under[from]! + limit);
  };
  for (let i = 1; i < z.length; i += 1) relax(i, i - 1);
  for (let i = z.length - 2; i >= 0; i -= 1) relax(i, i + 1);
  for (let i = 0; i < z.length; i += 1) z[i] = (over[i]! + under[i]!) / 2;
}

export function buildCorridor(
  path: Path,
  profile: RoadProfile | null,
  heights: RoadHeights | null = null,
): Corridor {
  const step = profile?.step ?? 10;
  const n = Math.max(2, Math.floor(path.length / step) + 1);
  const frame = frameAt(path.points[0] ?? [0, 0]);
  const c: Corridor = {
    frame,
    step,
    x: new Float64Array(n),
    y: new Float64Array(n),
    lanes: new Uint8Array(n),
    oncoming: new Uint8Array(n),
    oncomingOffset: new Float32Array(n),
    z: new Float64Array(n),
    oncomingZ: new Float64Array(n),
    mph: new Uint8Array(n),
    length: path.length,
  };
  const match = (i: number): RoadMatch | null => profile?.matches[i] ?? null;

  const known: boolean[] = [];
  let gap = 0;
  for (let i = 0; i < n; i += 1) {
    const m = match(i);
    known.push(m !== null);
    if (!m) {
      const here = pointAt(path, i * step);
      [c.x[i], c.y[i]] = toLocal(frame, [here.lon, here.lat]);
      gap += 1;
      continue;
    }
    if (gap > MAX_BRIDGE_SAMPLES) for (let k = i - gap; k < i; k += 1) known[k] = true;
    gap = 0;

    const split = splitLanes(m.road);
    const along = m.forward ? split.along : split.back;
    const back = m.forward ? split.back : split.along;
    const [sin, cos] = headingVector(m.heading);
    // Right of the direction of travel is (cos, -sin).
    const right = ((split.total - 1) / 2) * LANE_WIDTH;
    const [cx, cy] = toLocal(frame, m.at);
    c.x[i] = cx + cos * right;
    c.y[i] = cy - sin * right;
    c.lanes[i] = along;
    c.z[i] = heights?.at(m.road, m.along) ?? 0;
    c.oncomingZ[i] =
      (m.opposite ? heights?.at(m.opposite.road, m.opposite.along) : c.z[i]) ?? 0;
    c.mph[i] = (m.forward ? m.road.mph : m.road.mphBack) ?? 0;
    if (back > 0) {
      c.oncoming[i] = back;
      c.oncomingOffset[i] = (split.total - back) * LANE_WIDTH;
    } else if (m.opposite) {
      const [ox, oy] = toLocal(frame, m.opposite.at);
      const left = -((ox - c.x[i]!) * cos - (oy - c.y[i]!) * sin);
      const count = splitLanes(m.opposite.road).along;
      const nearest = left - ((count - 1) / 2) * LANE_WIDTH;
      // Overlapping carriageways are bad data, not a road. Draw no traffic on them.
      if (nearest > along * LANE_WIDTH) {
        c.oncoming[i] = count;
        c.oncomingOffset[i] = nearest;
      }
    }
  }
  if (gap > 0) for (let k = n - gap; k < n; k += 1) known[k] = true;

  bridge(c.x, known);
  bridge(c.y, known);
  bridge(c.z, known);
  bridge(c.oncomingZ, known);
  easeClimbs(c.z, step);
  easeClimbs(c.oncomingZ, step);
  // OSM redraws a road's centreline wherever a turn lane or median starts, which
  // shifts the lane a few metres sideways at once. A bus does not swerve there, so
  // the sideways part is smoothed over about 100 m, apart from the route itself.
  const routeX = new Float64Array(n);
  const routeY = new Float64Array(n);
  for (let i = 0; i < n; i += 1) {
    const here = pointAt(path, i * step);
    [routeX[i], routeY[i]] = toLocal(frame, [here.lon, here.lat]);
    c.x[i]! -= routeX[i]!;
    c.y[i]! -= routeY[i]!;
  }
  smooth(c.x, 12);
  smooth(c.y, 12);
  for (let i = 0; i < n; i += 1) {
    c.x[i]! += routeX[i]!;
    c.y[i]! += routeY[i]!;
  }
  // Rounds the corners.
  smooth(c.x, 3);
  smooth(c.y, 3);
  closeGaps(c);
  return c;
}

/** Carry lane counts over the short unmatched stretch in a corner, and even out the
 *  distance to the oncoming lanes, so cars do not vanish or jump there. */
function closeGaps(c: Corridor): void {
  for (const counts of [c.lanes, c.oncoming]) {
    let last = -1;
    for (let i = 0; i < counts.length; i += 1) {
      if (counts[i] === 0) continue;
      if (last >= 0 && i - last > 1 && i - last <= MAX_BRIDGE_SAMPLES) {
        for (let k = last + 1; k < i; k += 1) {
          counts[k] = Math.min(counts[last]!, counts[i]!);
          if (counts === c.oncoming) c.oncomingOffset[k] = c.oncomingOffset[last]!;
        }
      }
      last = i;
    }
  }
  const raw = c.oncomingOffset.slice();
  for (let i = 0; i < raw.length; i += 1) {
    if (c.oncoming[i] === 0) continue;
    let sum = 0;
    let count = 0;
    for (let k = Math.max(0, i - 4); k <= Math.min(raw.length - 1, i + 4); k += 1) {
      if (c.oncoming[k] === 0) continue;
      sum += raw[k]!;
      count += 1;
    }
    c.oncomingOffset[i] = sum / count;
  }
}

export interface LanePoint {
  x: number;
  y: number;
  /** Compass heading, degrees. */
  heading: number;
  z: number;
  /** Metres climbed per metre travelled. */
  slope: number;
}

/** A point `distance` along the route and `left` metres left of the rightmost lane. */
export function lanePoint(
  c: Corridor,
  distance: number,
  left = 0,
  oncoming = false,
): LanePoint {
  const last = c.x.length - 1;
  const f = Math.max(0, Math.min(last - 1e-6, distance / c.step));
  const i = Math.floor(f);
  const u = f - i;
  // Catmull-Rom, so position and heading are both continuous through a bend.
  const i0 = Math.max(0, i - 1);
  const i3 = Math.min(last, i + 2);
  const curve = (v: Float64Array): [number, number] => {
    const [a, b, d, e] = [v[i0]!, v[i]!, v[i + 1]!, v[i3]!];
    const c1 = (d - a) / 2;
    const c2 = a - 2.5 * b + 2 * d - e / 2;
    const c3 = (e - a) / 2 + 1.5 * (b - d);
    return [b + u * (c1 + u * (c2 + u * c3)), c1 + u * (2 * c2 + 3 * u * c3)];
  };
  const [x, dx] = curve(c.x);
  const [y, dy] = curve(c.y);
  const [z, dz] = curve(oncoming ? c.oncomingZ : c.z);
  const len = Math.hypot(dx, dy) || 1;
  return {
    z: Math.max(0, z),
    slope: dz / Math.max(1, len),
    x: x - (dy / len) * left,
    y: y + (dx / len) * left,
    heading: ((Math.atan2(dx, dy) * 180) / Math.PI + 360) % 360,
  };
}

export const sampleIndex = (c: Corridor, distance: number): number =>
  Math.max(0, Math.min(c.lanes.length - 1, Math.round(distance / c.step)));

export interface Turn {
  /** Distance along the route at the middle of the corner. */
  distance: number;
  side: 'left' | 'right';
}

const TURN_DEGREES = 50;

/** Corners sharp enough to announce. Ramps and bends are curves, not turns. */
export function findTurns(path: Path, profile: RoadProfile | null): Turn[] {
  const turns: Turn[] = [];
  const step = 5;
  let peak = 0;
  let peakAt = 0;
  const flush = () => {
    if (peak !== 0) turns.push({ distance: peakAt, side: peak > 0 ? 'right' : 'left' });
    peak = 0;
  };
  for (let d = 30; d <= path.length - 30; d += step) {
    const change = angleDelta(pointAt(path, d - 30).heading, pointAt(path, d + 30).heading);
    const road = profile?.matches[Math.round((d - 30) / profile.step)]?.road.class ?? '';
    const ramp = road.startsWith('motorway') || road.startsWith('trunk');
    if (Math.abs(change) < TURN_DEGREES || ramp) {
      flush();
      continue;
    }
    if (peak !== 0 && Math.sign(change) !== Math.sign(peak)) flush();
    if (Math.abs(change) > Math.abs(peak)) {
      peak = change;
      peakAt = d;
    }
  }
  flush();
  return turns;
}

const SHIFT_START = 130;
const SHIFT_LENGTH = 60;

/** How far left of the rightmost lane the bus is. Zero, except before a left turn,
 *  when it moves over to the lane it would have to turn from. The pings are too
 *  coarse to show which lane the bus was really in, so this is staging, not data. */
export function busOffset(
  c: Corridor,
  turns: readonly Turn[],
  stops: readonly { distance: number }[],
  distance: number,
): number {
  const turn = turns.find((t) => t.distance + SHIFT_LENGTH > distance);
  if (!turn || turn.side !== 'left') return 0;
  const lanes = c.lanes[sampleIndex(c, turn.distance - 40)]!;
  if (lanes < 2) return 0;
  // A bus serves its stop from the right lane, so it moves over only afterwards.
  const stop = stops.reduce(
    (at, s) => (s.distance < turn.distance ? Math.max(at, s.distance) : at),
    0,
  );
  const start = Math.max(turn.distance - SHIFT_START, stop + 10);
  const ease = (u: number) => {
    const k = Math.max(0, Math.min(1, u));
    return k * k * (3 - 2 * k);
  };
  const length = Math.min(SHIFT_LENGTH, Math.max(10, turn.distance - 15 - start));
  const over = ease((distance - start) / length);
  const backOver = 1 - ease((distance - turn.distance) / SHIFT_LENGTH);
  // Never further left than the lanes that exist here: a turn pocket often opens only
  // near the junction, and before it that far left is oncoming traffic.
  let room = 0;
  let samples = 0;
  for (let d = distance - 30; d <= distance + 30; d += c.step) {
    room += Math.max(0, c.lanes[sampleIndex(c, d)]! - 1);
    samples += 1;
  }
  const most = Math.min(lanes - 1, room / samples, c.lanes[sampleIndex(c, distance)]! - 1);
  return Math.max(0, most) * LANE_WIDTH * Math.min(over, backOver);
}

/** Signals on the bus's own road, moved from the junction point OSM records to the
 *  right kerb, where a driver would see the pole. `reach` spans the lanes going our way. */
export function signalsAlong(
  c: Corridor,
  points: readonly (readonly [number, number])[],
): (LanePoint & { reach: number })[] {
  const NEAR = 14;
  const SAME_JUNCTION = 45;
  // Points by coarse cell: thousands of signals against thousands of samples.
  const cells = new Map<string, (readonly [number, number])[]>();
  const id = (x: number, y: number) => `${Math.floor(x / 25)},${Math.floor(y / 25)}`;
  for (const p of points) {
    const k = id(p[0], p[1]);
    cells.set(k, [...(cells.get(k) ?? []), p]);
  }
  const out: (LanePoint & { reach: number })[] = [];
  let last = -Infinity;
  for (let i = 0; i < c.x.length; i += 1) {
    const d = i * c.step;
    if (c.lanes[i] === 0 || d - last < SAME_JUNCTION) continue;
    const [x, y] = [c.x[i]!, c.y[i]!];
    let hit = false;
    for (let dx = -25; dx <= 25 && !hit; dx += 25)
      for (let dy = -25; dy <= 25 && !hit; dy += 25)
        hit = (cells.get(id(x + dx, y + dy)) ?? []).some(
          (p) => Math.hypot(p[0] - x, p[1] - y) < NEAR,
        );
    if (!hit) continue;
    last = d;
    const kerb = LANE_WIDTH / 2 + 1.6;
    out.push({ ...lanePoint(c, d, -kerb), reach: kerb + (c.lanes[i]! - 0.5) * LANE_WIDTH });
  }
  return out;
}

/** How far right of its lane a stopped bus stands: enough for a car to pass it. */
export const BAY_DEPTH = 2.9;
/** Metres before and after the stop where the bay is at full depth, then its tapers. */
export const BAY = { before: 10, after: 9, taperIn: 34, taperOut: 26 } as const;

/** 0 in the lane, 1 fully in a bay. `bays` are the distances of the stops that have one. */
export function bayAt(bays: readonly number[], distance: number): number {
  let most = 0;
  for (const at of bays) {
    const d = distance - at;
    const outside =
      d < 0 ? (-d - BAY.before) / BAY.taperIn : (d - BAY.after) / BAY.taperOut;
    const u = 1 - Math.max(0, Math.min(1, outside));
    most = Math.max(most, u * u * (3 - 2 * u));
  }
  return most;
}
