import { describe, expect, it } from 'vitest';
import { buildPath, type LonLat } from './replay';
import { limitAt, matchRoads, type Road } from './roads';

const LAT = 1 / 110_574;
const LON = 1 / (111_320 * Math.cos((32.8 * Math.PI) / 180));
/** Metres east and north of a point in San Diego. */
const at = (east: number, north: number): LonLat => [
  -117.2 + east * LON,
  32.8 + north * LAT,
];

const road = (id: number, line: LonLat[], extra: Partial<Road> = {}): Road => ({
  id,
  class: 'primary',
  oneway: false,
  line,
  ...extra,
});

const north = buildPath([at(0, 0), at(0, 1000)]);

describe('limitAt', () => {
  it('reads the limit of the road under the bus, and follows a change', () => {
    const p = matchRoads(north, [
      road(1, [at(0, 0), at(0, 500)], { mph: 35 }),
      road(2, [at(0, 500), at(0, 1000)], { mph: 45 }),
    ]);
    expect(limitAt(p, 200)).toBe(35);
    expect(limitAt(p, 800)).toBe(45);
  });

  it('shows nothing on an untagged road, even between two tagged ones', () => {
    const p = matchRoads(north, [
      road(1, [at(0, 0), at(0, 300)], { mph: 35 }),
      road(2, [at(0, 300), at(0, 700)]),
      road(3, [at(0, 700), at(0, 1000)], { mph: 35 }),
    ]);
    expect(limitAt(p, 500)).toBeNull();
  });

  it('uses the limit for the direction of travel', () => {
    // Drawn southward, so a northbound bus runs against it.
    const p = matchRoads(north, [
      road(1, [at(0, 1000), at(0, 0)], { mph: 45, mphBack: 30 }),
    ]);
    expect(limitAt(p, 500)).toBe(30);
  });

  it('ignores a cross street and the opposite carriageway', () => {
    const p = matchRoads(north, [
      road(1, [at(-200, 500), at(200, 500)], { mph: 25 }),
      road(2, [at(-3, 1000), at(-3, 0)], { mph: 65, oneway: true }),
      road(3, [at(12, 0), at(12, 1000)], { mph: 50, oneway: true }),
    ]);
    expect(limitAt(p, 500)).toBe(50);
  });

  it('does not flip to a frontage road that runs slightly closer', () => {
    const p = matchRoads(north, [
      road(1, [at(6, 0), at(6, 1000)], { mph: 40 }),
      road(2, [at(-3, 400), at(-3, 600)], { mph: 25 }),
    ]);
    expect(limitAt(p, 500)).toBe(40);
  });

  it('is null with no roads at all', () => {
    expect(limitAt(matchRoads(north, []), 500)).toBeNull();
  });
});
