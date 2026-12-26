import { describe, expect, it } from 'vitest';
import { metres, type LonLat } from '../lib/replay';
import type { Road } from '../lib/roads';
import { LANE_WIDTH, frameAt, toLonLat } from './lanes';
import { cutLine, markingsFor, roadFeatures } from './roadMarkings';

const frame = frameAt([-117.2, 32.8]);
const at = (e: number, n: number): LonLat => toLonLat(frame, e, n);
const road = (id: number, line: LonLat[], extra: Partial<Road> = {}): Road => ({
  id,
  class: 'primary',
  oneway: false,
  line,
  ...extra,
});

describe('markingsFor', () => {
  it('puts one centre line down the middle of a four lane road', () => {
    const m = markingsFor(road(1, [], { lanes: 4 }));
    expect(m.map((x) => x.kind)).toEqual(['dash', 'centre', 'dash']);
    expect(m[1]!.offset).toBeCloseTo(0);
  });
  it('outlines a centre turn lane on both sides', () => {
    const m = markingsFor(road(1, [], { lanes: 5 }));
    expect(m.map((x) => x.kind)).toEqual(['dash', 'centre', 'centre', 'dash']);
    expect(m[2]!.offset - m[1]!.offset).toBeCloseTo(LANE_WIDTH);
  });
  it('has no centre line on a oneway road, and none at all on a small street', () => {
    const m = markingsFor(road(1, [], { lanes: 3, oneway: true }));
    expect(m.map((x) => x.kind)).toEqual(['dash', 'dash']);
    expect(markingsFor(road(1, [], { class: 'residential' }))).toEqual([]);
  });
});

describe('cutLine', () => {
  it('leaves gaps where asked and keeps the rest', () => {
    const pieces = cutLine([at(0, 0), at(0, 100)], [[40, 60]]);
    expect(pieces).toHaveLength(2);
    expect(metres(pieces[0]![0]!, pieces[0]!.at(-1)!)).toBeCloseTo(40, 0);
    expect(metres(pieces[1]![0]!, pieces[1]!.at(-1)!)).toBeCloseTo(40, 0);
  });
});

describe('roadFeatures', () => {
  const dashes = (roads: Road[]) =>
    roadFeatures(roads).features.filter((f) => f.properties!.kind === 'centre').length;

  it('breaks the paint at a crossroads', () => {
    const main = road(1, [at(0, 0), at(0, 100), at(0, 200)]);
    const cross = road(2, [at(-100, 100), at(0, 100), at(100, 100)], {
      class: 'residential',
    });
    expect(dashes([main])).toBe(1);
    expect(dashes([main, cross])).toBe(2);
  });

  it('does not break it where one road is split into two ways', () => {
    const roads = [road(1, [at(0, 0), at(0, 100)]), road(2, [at(0, 100), at(0, 200)])];
    const pieces = roadFeatures(roads).features.filter(
      (f) => f.properties!.kind === 'centre',
    );
    const total = pieces.reduce((sum, f) => {
      const c = (f.geometry as GeoJSON.LineString).coordinates as unknown as LonLat[];
      return sum + metres(c[0]!, c.at(-1)!);
    }, 0);
    expect(total).toBeCloseTo(200, 0);
  });
});
