/** How high each road is, worked out from which one passes over which.
 *
 *  OSM gives a bridge a level (1 is over 0), which is an order and not a height. Each
 *  level is given one clearance here, and the roads that lead to a bridge climb to it
 *  over a set distance, found by walking the road network outward from the bridge. So a
 *  ramp climbs because it is joined to a bridge, and the street underneath, which shares
 *  no point with it, stays on the ground.
 *
 *  It is a drawing, not a survey: the ground is flat and heights are typical values. */
import { metres, type LonLat } from '../lib/replay';
import type { Road } from '../lib/roads';

/** Road surface height per level, metres. A deck needs about 5 m clear beneath it. */
const LEVEL_HEIGHT: readonly number[] = [0, 6.6, 13, 19];
/** Metres of approach per metre climbed. Eased, so the steepest part is 1.5 times this
 *  slope, about 9%. */
const APPROACH = 17;

const key = (p: LonLat) => `${p[0]},${p[1]}`;

export interface RoadHeights {
  /** Height of a road's surface, `along` metres from the start of its line. */
  at: (road: Road, along: number) => number;
  /** Stretches of a road that are off the ground, as [from, to] in metres. */
  raised: (road: Road) => readonly (readonly [number, number])[];
}

export function cumulativeLength(line: readonly LonLat[]): number[] {
  const out = [0];
  for (let i = 1; i < line.length; i += 1)
    out.push(out[i - 1]! + metres(line[i - 1]!, line[i]!));
  return out;
}

const clampLevel = (road: Road) => Math.min(road.level ?? 0, LEVEL_HEIGHT.length - 1);

/** Shortest distance by road from any bridge of a level, out to `limit` metres. */
function distancesFrom(
  sources: readonly string[],
  links: ReadonlyMap<string, readonly (readonly [string, number])[]>,
  limit: number,
): Map<string, number> {
  const found = new Map<string, number>();
  // Bucketed by metre instead of a heap: distances are short and roughness is fine.
  const buckets: string[][] = Array.from({ length: Math.ceil(limit) + 1 }, () => []);
  for (const s of sources) {
    found.set(s, 0);
    buckets[0]!.push(s);
  }
  for (const bucket of buckets) {
    for (let i = 0; i < bucket.length; i += 1) {
      const from = bucket[i]!;
      const d = found.get(from)!;
      for (const [to, length] of links.get(from) ?? []) {
        const next = d + length;
        if (next >= limit || next >= (found.get(to) ?? Infinity)) continue;
        found.set(to, next);
        buckets[Math.floor(next)]!.push(to);
      }
    }
  }
  return found;
}

export function buildHeights(roads: readonly Road[]): RoadHeights {
  const levels = LEVEL_HEIGHT.map((_, i) => i).slice(1);
  const links = new Map<string, [string, number][]>();
  const link = (a: string, b: string, d: number) => {
    const at = links.get(a);
    if (at) at.push([b, d]);
    else links.set(a, [[b, d]]);
  };
  const lengths = new Map<Road, number[]>();
  for (const road of roads) {
    const along = cumulativeLength(road.line);
    lengths.set(road, along);
    for (let i = 1; i < road.line.length; i += 1) {
      const [a, b] = [key(road.line[i - 1]!), key(road.line[i]!)];
      link(a, b, along[i]! - along[i - 1]!);
      link(b, a, along[i]! - along[i - 1]!);
    }
  }
  const reach = LEVEL_HEIGHT.map((h) => h * APPROACH);
  const near = levels.map((level) => {
    const sources = roads
      .filter((r) => clampLevel(r) === level)
      .flatMap((r) => r.line.map(key));
    return distancesFrom([...new Set(sources)], links, reach[level]!);
  });

  const at = (road: Road, along: number): number => {
    const own = clampLevel(road);
    const cum = lengths.get(road) ?? cumulativeLength(road.line);
    let i = 1;
    while (i < cum.length - 1 && cum[i]! < along) i += 1;
    const back = Math.max(0, along - cum[i - 1]!);
    const ahead = Math.max(0, cum[i]! - along);
    const [a, b] = [key(road.line[i - 1]!), key(road.line[i]!)];
    let height = LEVEL_HEIGHT[own]!;
    for (const level of levels) {
      if (level <= own) continue;
      const from = near[level - 1]!;
      const d = Math.min(
        (from.get(a) ?? Infinity) + back,
        (from.get(b) ?? Infinity) + ahead,
      );
      const u = 1 - d / reach[level]!;
      if (u > 0) height = Math.max(height, LEVEL_HEIGHT[level]! * u * u * (3 - 2 * u));
    }
    return height;
  };

  const spans = new Map<Road, (readonly [number, number])[]>();
  const raised = (road: Road) => {
    const known = spans.get(road);
    if (known) return known;
    const length = lengths.get(road)?.at(-1) ?? 0;
    const out: (readonly [number, number])[] = [];
    if (clampLevel(road) > 0) out.push([0, length]);
    else {
      const step = 5;
      let from: number | null = null;
      const n = Math.max(1, Math.ceil(length / step));
      for (let i = 0; i <= n; i += 1) {
        const d = (i / n) * length;
        const up = at(road, d) > 0.05;
        if (up && from === null) from = d;
        if (!up && from !== null) {
          out.push([from, d]);
          from = null;
        }
      }
      if (from !== null) out.push([from, length]);
    }
    spans.set(road, out);
    return out;
  };
  return { at, raised };
}

const built = new WeakMap<readonly Road[], RoadHeights>();

/** One set of heights per road file, however many trips are played on it. */
export function heightsFor(roads: readonly Road[]): RoadHeights {
  const known = built.get(roads);
  if (known) return known;
  const heights = buildHeights(roads);
  built.set(roads, heights);
  return heights;
}
