import { describe, expect, it } from 'vitest';
import type { LonLat } from '../lib/replay';
import type { Road } from '../lib/roads';
import { buildHeights } from './elevation';
import { frameAt, toLonLat } from './lanes';

const frame = frameAt([-117.2, 32.8]);
const at = (e: number, n: number): LonLat => toLonLat(frame, e, n);
const road = (id: number, line: LonLat[], extra: Partial<Road> = {}): Road => ({
  id,
  class: 'primary',
  oneway: false,
  line,
  ...extra,
});

/** A street going over a freeway: approach, bridge, approach, and the freeway below. */
const west = road(1, [at(-400, 0), at(-30, 0)]);
const bridge = road(2, [at(-30, 0), at(30, 0)], { level: 1 });
const east = road(3, [at(30, 0), at(400, 0)]);
const freeway = road(4, [at(0, -500), at(0, 500)], { class: 'motorway' });
const heights = buildHeights([west, bridge, east, freeway]);

describe('buildHeights', () => {
  it('lifts the bridge clear of the road below, which stays on the ground', () => {
    expect(heights.at(bridge, 30)).toBeGreaterThan(5);
    expect(heights.at(freeway, 500)).toBe(0);
    expect(heights.raised(freeway)).toEqual([]);
  });

  it('meets the bridge without a step and climbs at a drivable slope', () => {
    expect(heights.at(west, 370)).toBeCloseTo(heights.at(bridge, 0), 3);
    let previous = heights.at(west, 0);
    expect(previous).toBe(0);
    for (let d = 1; d <= 370; d += 1) {
      const h = heights.at(west, d);
      expect(h).toBeGreaterThanOrEqual(previous - 1e-9);
      expect(h - previous).toBeLessThan(0.1);
      previous = h;
    }
  });

  it('carries the climb across a join and up a second level', () => {
    const ramp1 = road(5, [at(0, 0), at(60, 0)]);
    const ramp2 = road(6, [at(60, 0), at(80, 0)]);
    const high = road(7, [at(80, 0), at(200, 0)], { level: 2 });
    const h = buildHeights([ramp1, ramp2, high]);
    expect(h.at(ramp1, 60)).toBeCloseTo(h.at(ramp2, 0), 6);
    expect(h.at(ramp1, 60)).toBeGreaterThan(8);
    expect(h.at(high, 50)).toBeGreaterThan(h.at(ramp1, 0));
  });

  it('reports only the stretch that is off the ground', () => {
    const [span] = heights.raised(west);
    expect(span![0]).toBeGreaterThan(200);
    expect(span![1]).toBeCloseTo(370, 0);
  });
});
