/** Road surfaces and lane lines as GeoJSON, from the OSM roads along the routes.
 *
 *  OSM gives a centreline and a lane count, not painted lines. Each line here is the
 *  centreline plus a sideways offset in metres, which the map applies when it draws,
 *  so the geometry is stored once per line and not recomputed. */
import { metres as between, type LonLat } from '../lib/replay';
import type { Road } from '../lib/roads';
import type { RoadHeights } from './elevation';
import { LANE_WIDTH, splitLanes } from './lanes';

export type MarkingKind = 'dash' | 'centre' | 'edge';

export interface Marking {
  /** Metres right of the road's line, looking along it. */
  offset: number;
  kind: MarkingKind;
}

/** Small streets rarely have painted lines. */
const UNPAINTED = new Set(['residential', 'living_street', 'unclassified', 'service']);

export function markingsFor(road: Road): Marking[] {
  if (UNPAINTED.has(road.class)) return [];
  const { along, back, total } = splitLanes(road);
  const left = (-total / 2) * LANE_WIDTH;
  const out: Marking[] = [];
  for (let i = 1; i < total; i += 1) {
    // Counting lanes from the left edge: oncoming, then any turn lane, then ours.
    const divides = back > 0 && (i === back || i === total - along);
    out.push({ offset: left + i * LANE_WIDTH, kind: divides ? 'centre' : 'dash' });
  }
  if (road.class.startsWith('motorway') || road.class.startsWith('trunk')) {
    out.push({ offset: left, kind: 'edge' }, { offset: -left, kind: 'edge' });
  }
  return out;
}

export const roadWidth = (road: Road): number => splitLanes(road).total * LANE_WIDTH;

const key = (p: LonLat) => `${p[0]},${p[1]}`;

/** Cut a line to the parts outside the given [from, to] distances. */
export function cutLine(
  line: readonly LonLat[],
  holes: readonly (readonly [number, number])[],
): LonLat[][] {
  const cumulative = [0];
  for (let i = 1; i < line.length; i += 1)
    cumulative.push(cumulative[i - 1]! + between(line[i - 1]!, line[i]!));
  const length = cumulative[cumulative.length - 1]!;

  const keep: [number, number][] = [];
  let from = 0;
  for (const [a, b] of [...holes].sort((x, y) => x[0] - y[0])) {
    if (a - from > 3) keep.push([from, a]);
    from = Math.max(from, b);
  }
  if (length - from > 3) keep.push([from, length]);

  const pointAt = (d: number): LonLat => {
    let i = 1;
    while (i < line.length - 1 && cumulative[i]! < d) i += 1;
    const span = cumulative[i]! - cumulative[i - 1]!;
    const u = span === 0 ? 0 : (d - cumulative[i - 1]!) / span;
    const [a, b] = [line[i - 1]!, line[i]!];
    return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u];
  };
  return keep.map(([a, b]) => [
    pointAt(a),
    ...line.filter((_, i) => cumulative[i]! > a && cumulative[i]! < b),
    pointAt(b),
  ]);
}

/** Every surface and lane line on the ground. Lines stop short of a junction, as painted
 *  ones do. Raised stretches are left out: roadMesh.ts builds those. */
export function roadFeatures(
  roads: readonly Road[],
  heights: RoadHeights | null = null,
): GeoJSON.FeatureCollection {
  // Three or more road ends meeting at a vertex is a junction. Two is one road
  // carrying on under another OSM id. Driveways and lanes do not break a street's paint.
  const meets = new Map<string, { ends: number; roads: Road[] }>();
  for (const road of roads) {
    if (road.class === 'service') continue;
    road.line.forEach((p, i) => {
      const k = key(p);
      const at = meets.get(k) ?? { ends: 0, roads: [] };
      at.ends += i === 0 || i === road.line.length - 1 ? 1 : 2;
      at.roads.push(road);
      meets.set(k, at);
    });
  }

  const features: GeoJSON.Feature[] = [];
  const add = (line: readonly LonLat[], properties: GeoJSON.GeoJsonProperties) =>
    features.push({
      type: 'Feature',
      properties,
      geometry: { type: 'LineString', coordinates: line.map((p) => [p[0], p[1]]) },
    });

  for (const road of roads) {
    const raised = heights?.raised(road) ?? [];
    const freeway = /^(motorway|trunk)/.test(road.class);
    for (const piece of raised.length > 0 ? cutLine(road.line, raised) : [road.line])
      add(piece, { kind: 'surface', width: roadWidth(road), freeway });
    const markings = markingsFor(road);
    if (markings.length === 0) continue;

    const holes: (readonly [number, number])[] = [...raised];
    let d = 0;
    road.line.forEach((p, i) => {
      if (i > 0) d += between(road.line[i - 1]!, p);
      const at = meets.get(key(p));
      if (!at || at.ends < 3) return;
      const others = at.roads.filter((r) => r !== road && !r.class.endsWith('_link'));
      if (others.length === 0) return;
      const reach = Math.max(...others.map(roadWidth)) / 2 + 3;
      holes.push([d - reach, d + reach]);
    });
    for (const piece of cutLine(road.line, holes))
      for (const m of markings) add(piece, { kind: m.kind, offset: m.offset });
  }
  return { type: 'FeatureCollection', features };
}
