import { describe, expect, it } from 'vitest';
import type { LonLat } from '../lib/replay';
import type { Road } from '../lib/roads';
import { buildHeights } from './elevation';
import { frameAt, toLonLat } from './lanes';
import {
  RoadIndex,
  addRoad,
  emptyChunk,
  type RoadPalette,
  type Triangles,
} from './roadMesh';

const frame = frameAt([-117.2, 32.8]);
const at = (e: number, n: number): LonLat => toLonLat(frame, e, n);
const road = (id: number, line: LonLat[], extra: Partial<Road> = {}): Road => ({
  id,
  class: 'primary',
  oneway: false,
  lanes: 2,
  line,
  ...extra,
});
const c = [0.5, 0.5, 0.5] as const;
const colors: RoadPalette = {
  surface: c,
  freeway: c,
  shoulder: c,
  kerb: c,
  marking: c,
  centre: c,
  concrete: c,
  earth: c,
};
const build = (roads: Road[], only: Road) => {
  const heights = buildHeights(roads);
  const out = emptyChunk();
  addRoad(out, only, heights, new RoadIndex(roads, heights, frame), frame, colors);
  return out;
};
const vertices = (t: Triangles) =>
  Array.from({ length: t.position.length / 3 }, (_, i) =>
    t.position.slice(i * 3, i * 3 + 3),
  );

const bridge = road(1, [at(-100, 0), at(100, 0)], { level: 1 });
const under = road(2, [at(0, -300), at(0, 300)], {
  class: 'motorway',
  lanes: 6,
  oneway: true,
});

describe('addRoad', () => {
  it('builds nothing for a street on the ground', () => {
    const flat = road(3, [at(0, 0), at(0, 200)]);
    const out = build([flat], flat);
    expect(out.surface.position).toHaveLength(0);
    expect(out.solid.position).toHaveLength(0);
  });

  it('gives a freeway on the ground barriers but no second surface', () => {
    const out = build([under], under);
    expect(out.surface.position).toHaveLength(0);
    expect(out.solid.position.length).toBeGreaterThan(0);
  });

  it('keeps pillars out of the road below', () => {
    const out = build([bridge, under], bridge);
    const feet = vertices(out.solid).filter((v) => v[2] === 0);
    expect(feet.length).toBeGreaterThan(0);
    for (const [x] of feet) expect(Math.abs(x!)).toBeGreaterThan(3 * 3.4);
  });

  it('opens the barrier where another road joins at the same height', () => {
    const main = road(4, [at(0, 0), at(0, 400)], {
      class: 'motorway',
      oneway: true,
      lanes: 3,
    });
    const joining = road(5, [at(60, 0), at(0, 200)], {
      class: 'motorway_link',
      oneway: true,
      lanes: 1,
    });
    const right = (t: Triangles) =>
      vertices(t).filter((v) => v[0]! > 4 && v[1]! > 170 && v[1]! < 190);
    expect(right(build([main], main).solid).length).toBeGreaterThan(0);
    expect(right(build([main, joining], main).solid)).toHaveLength(0);
  });

  it('never writes a broken number', () => {
    const doubled = road(6, [at(0, 0), at(0, 0), at(50, 0), at(50, 0)], { level: 1 });
    const out = build([doubled], doubled);
    for (const t of Object.values(out) as Triangles[])
      expect([...t.position, ...t.normal].every(Number.isFinite)).toBe(true);
  });
});
