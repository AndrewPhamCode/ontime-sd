/** Which real road the bus is on, and what OpenStreetMap says about it.
 *
 *  Display only. The route shape says where the bus goes but nothing about the road:
 *  no limit, no lanes. This walks the shape and finds the OSM road under each step,
 *  from the static file `ontime-road-attributes` writes. */
import { bearing, metres, pointAt, type LonLat, type Path } from './replay';

export interface Road {
  id: number;
  class: string;
  /** Traffic runs only in the direction of `line`. */
  oneway: boolean;
  /** Posted limit along `line`, and against it. Absent when OSM has none. */
  mph?: number;
  mphBack?: number;
  lanes?: number;
  lanesForward?: number;
  lanesBack?: number;
  /** Set on a bridge: how many roads deep it is, 1 being over the ground. */
  level?: number;
  name?: string;
  /** Route number, such as "I 15". */
  ref?: string;
  /** What the sign for a ramp says. Several places are separated by semicolons. */
  destination?: string;
  destinationRef?: string;
  line: LonLat[];
}

export interface RoadMatch {
  road: Road;
  /** The bus travels in the direction the road's line is drawn. */
  forward: boolean;
  /** The nearest point on the road's line. */
  at: LonLat;
  /** How far along the road's line that is, metres. */
  along: number;
  /** Compass bearing of travel along the road here. */
  heading: number;
  /** The other carriageway, on a divided road. */
  opposite: { road: Road; at: LonLat; along: number } | null;
}

/** The matched road every `step` metres along a path. Null where nothing fits. */
export interface RoadProfile {
  step: number;
  matches: readonly (RoadMatch | null)[];
}

const STEP_METRES = 10;
const MAX_OFFSET_METRES = 22;
/** Roads pointing more than this far off the bus's heading are crossed, not driven. */
const MAX_TURN_DEGREES = 35;
/** Extra metres a different road must beat the current one by. Without it the match
 *  flips to a frontage road wherever the two run close together. */
const SWITCH_PENALTY = 5;
const SERVICE_PENALTY = 6;
/** A ramp runs beside its freeway for hundreds of metres. Prefer the freeway. */
const LINK_PENALTY = 6;
/** Matching drops out mid-corner, where the heading fits neither street. */
const MAX_GAP_METRES = 50;

const MAX_MEDIAN_METRES = 40;

const CELL = 0.0006; // degrees, roughly 60 m

interface Segment {
  road: Road;
  a: LonLat;
  b: LonLat;
  heading: number;
  /** Distance along the road to `a`. */
  from: number;
}

const cell = (lon: number, lat: number) =>
  `${Math.floor(lon / CELL)},${Math.floor(lat / CELL)}`;

/** Segments by grid cell, so a lookup reads nine cells and not the whole city. */
function indexSegments(roads: readonly Road[]): Map<string, Segment[]> {
  const grid = new Map<string, Segment[]>();
  for (const road of roads) {
    let along = 0;
    for (let i = 1; i < road.line.length; i += 1) {
      const a = road.line[i - 1]!;
      const b = road.line[i]!;
      const heading = bearing(a, b);
      const from = along;
      along += metres(a, b);
      if (heading === null) continue;
      const segment = { road, a, b, heading, from };
      // Sampled at under half a cell, so a long segment is in every cell it crosses.
      const pieces = Math.max(1, Math.ceil(metres(a, b) / 25));
      let last = '';
      for (let k = 0; k <= pieces; k += 1) {
        const u = k / pieces;
        const key = cell(a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u);
        if (key === last) continue;
        last = key;
        const bucket = grid.get(key);
        if (bucket) bucket.push(segment);
        else grid.set(key, [segment]);
      }
    }
  }
  return grid;
}

function nearestOn(a: LonLat, b: LonLat, p: LonLat): LonLat {
  const k = Math.cos((p[1] * Math.PI) / 180);
  const bx = (b[0] - a[0]) * k;
  const by = b[1] - a[1];
  const px = (p[0] - a[0]) * k;
  const py = p[1] - a[1];
  const len2 = bx * bx + by * by;
  const u = len2 === 0 ? 0 : Math.max(0, Math.min(1, (px * bx + py * by) / len2));
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
}

function angleBetween(a: number, b: number): number {
  return Math.abs(((((b - a) % 360) + 540) % 360) - 180);
}

/** The nearest road of the same class running the other way, on the left. */
function pickOpposite(
  match: RoadMatch,
  facing: readonly { road: Road; at: LonLat; along: number; off: number }[],
): RoadMatch['opposite'] {
  const r = (match.heading * Math.PI) / 180;
  const k = Math.cos((match.at[1] * Math.PI) / 180);
  const left = (at: LonLat) =>
    -(at[0] - match.at[0]) * k * Math.cos(r) + (at[1] - match.at[1]) * Math.sin(r) > 0;
  const nearest = facing
    .filter((f) => f.road.class === match.road.class && left(f.at))
    .sort((a, b) => a.off - b.off)[0];
  return nearest ? { road: nearest.road, at: nearest.at, along: nearest.along } : null;
}

export function matchRoads(path: Path, roads: readonly Road[]): RoadProfile {
  const grid = indexSegments(roads);
  const matches: (RoadMatch | null)[] = [];
  let current: Road | null = null;

  for (let d = 0; d <= path.length; d += STEP_METRES) {
    const here = pointAt(path, d);
    const p: LonLat = [here.lon, here.lat];
    let best: RoadMatch | null = null;
    let bestCost = Infinity;
    const facing: { road: Road; at: LonLat; along: number; off: number }[] = [];
    for (let dx = -1; dx <= 1; dx += 1) {
      for (let dy = -1; dy <= 1; dy += 1) {
        const bucket = grid.get(cell(p[0] + dx * CELL, p[1] + dy * CELL));
        for (const s of bucket ?? []) {
          const forward = angleBetween(s.heading, here.heading) <= MAX_TURN_DEGREES;
          const backward =
            !s.road.oneway &&
            angleBetween(s.heading + 180, here.heading) <= MAX_TURN_DEGREES;
          const against =
            s.road.oneway &&
            angleBetween(s.heading + 180, here.heading) <= MAX_TURN_DEGREES;
          if (!forward && !backward && !against) continue;
          const at = nearestOn(s.a, s.b, p);
          const off = metres(at, p);
          if (against) {
            if (off <= MAX_MEDIAN_METRES)
              facing.push({ road: s.road, at, along: s.from + metres(s.a, at), off });
            continue;
          }
          if (off > MAX_OFFSET_METRES) continue;
          const cost =
            off +
            (current && s.road !== current ? SWITCH_PENALTY : 0) +
            (s.road.class === 'service' ? SERVICE_PENALTY : 0) +
            (s.road.class.endsWith('_link') ? LINK_PENALTY : 0);
          if (cost < bestCost) {
            bestCost = cost;
            best = {
              road: s.road,
              forward,
              at,
              along: s.from + metres(s.a, at),
              heading: forward ? s.heading : (s.heading + 180) % 360,
              opposite: null,
            };
          }
        }
      }
    }
    if (best) {
      current = best.road;
      if (best.road.oneway) best.opposite = pickOpposite(best, facing);
    }
    matches.push(best);
  }
  return { step: STEP_METRES, matches };
}

/** The match at a distance, reaching back over a short gap such as a corner. */
export function roadAt(profile: RoadProfile, distance: number): RoadMatch | null {
  const last = profile.matches.length - 1;
  const i = Math.max(0, Math.min(last, Math.round(distance / profile.step)));
  for (let back = 0; back * profile.step <= MAX_GAP_METRES && i - back >= 0; back += 1) {
    const match = profile.matches[i - back];
    if (match) return match;
  }
  return null;
}

/** The posted limit where the bus is, or null when OSM does not record one. An
 *  untagged road is never filled in from its neighbours: that would be a guess
 *  drawn as a sign. */
export function limitAt(profile: RoadProfile, distance: number): number | null {
  const match = roadAt(profile, distance);
  if (!match) return null;
  return (match.forward ? match.road.mph : match.road.mphBack) ?? null;
}

/** What to call the road the bus is on, and what kind of road it is. */
export function describeRoad(road: Road): {
  kind: 'Freeway' | 'Ramp' | 'Street';
  name: string;
} {
  // "I 15" and "CA 163" in OSM; a San Diego driver writes I-15 and SR-163.
  const number = (ref: string) =>
    ref.split(';')[0]!.replace(/^CA /, 'SR ').replace(' ', '-');
  if (road.class.endsWith('_link')) {
    const to = road.destinationRef
      ? number(road.destinationRef)
      : (road.destination?.split(';')[0] ?? '');
    return { kind: 'Ramp', name: to ? `to ${to}` : '' };
  }
  const freeway = road.class === 'motorway';
  const name = freeway && road.ref ? number(road.ref) : (road.name ?? '');
  return { kind: freeway ? 'Freeway' : 'Street', name };
}

let cached: Promise<Road[]> | null = null;

/** The road file, fetched once. An empty list if it is missing: Drive still works,
 *  without the sign. */
export function loadRoads(): Promise<Road[]> {
  cached ??= fetch('/data/roads.json')
    .then(async (r) => (r.ok ? ((await r.json()) as { roads: Road[] }).roads : []))
    .catch(() => {
      cached = null;
      return [];
    });
  return cached;
}
