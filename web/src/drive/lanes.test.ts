import { describe, expect, it } from 'vitest';
import { buildPath, type LonLat } from '../lib/replay';
import { matchRoads, type Road } from '../lib/roads';
import {
  BAY,
  LANE_WIDTH,
  bayAt,
  buildCorridor,
  busOffset,
  findTurns,
  frameAt,
  lanePoint,
  signalsAlong,
  splitLanes,
  toLonLat,
} from './lanes';

const frame = frameAt([-117.2, 32.8]);
const at = (east: number, north: number): LonLat => toLonLat(frame, east, north);
const road = (id: number, line: LonLat[], extra: Partial<Road> = {}): Road => ({
  id,
  class: 'primary',
  oneway: false,
  line,
  ...extra,
});
const corridor = (points: LonLat[], roads: Road[]) => {
  const path = buildPath(points);
  const profile = matchRoads(path, roads);
  return { path, profile, c: buildCorridor(path, profile) };
};

describe('splitLanes', () => {
  it('keeps an odd lane as a centre turn lane', () => {
    expect(splitLanes(road(1, [], { lanes: 5 }))).toEqual({ along: 2, back: 2, total: 5 });
  });
  it('gives a oneway road all its lanes', () => {
    const r = road(1, [], { lanes: 3, oneway: true });
    expect(splitLanes(r)).toEqual({ along: 3, back: 0, total: 3 });
  });
  it('prefers the per-direction tags', () => {
    const r = road(1, [], { lanes: 3, lanesForward: 2, lanesBack: 1 });
    expect(splitLanes(r)).toEqual({ along: 2, back: 1, total: 3 });
  });
});

describe('the lane line', () => {
  const street = [at(0, 0), at(0, 600)];

  it('puts a northbound bus in the right lane, east of the centre line', () => {
    const { c } = corridor(street, [road(1, street, { lanes: 4 })]);
    const p = lanePoint(c, 300);
    expect(p.x).toBeCloseTo(1.5 * LANE_WIDTH, 1);
    expect(p.y).toBeCloseTo(300, 0);
    expect(p.heading % 360).toBeCloseTo(0, 1);
  });

  it('puts a southbound bus on the other side of the same road', () => {
    const { c } = corridor([...street].reverse(), [road(1, street, { lanes: 4 })]);
    // The frame starts at the north end now, so x is still metres east.
    expect(lanePoint(c, 300).x).toBeCloseTo(-1.5 * LANE_WIDTH, 1);
  });

  it('places oncoming lanes to the left, beyond the lanes going our way', () => {
    const { c } = corridor(street, [road(1, street, { lanes: 4 })]);
    expect(c.oncoming[30]).toBe(2);
    expect(lanePoint(c, 300, c.oncomingOffset[30]!).x).toBeCloseTo(-0.5 * LANE_WIDTH, 1);
  });

  it('finds the other carriageway of a divided road', () => {
    const { c } = corridor(street, [
      road(1, street, { lanes: 2, oneway: true }),
      road(2, [at(-20, 600), at(-20, 0)], { lanes: 2, oneway: true }),
    ]);
    expect(c.oncoming[30]).toBe(2);
    expect(lanePoint(c, 300, c.oncomingOffset[30]!).x).toBeCloseTo(-20 + LANE_WIDTH / 2, 1);
  });

  it('follows the route shape, with no lanes, where there is no road', () => {
    const { c } = corridor(street, []);
    expect(c.lanes[30]).toBe(0);
    expect(lanePoint(c, 300).x).toBeCloseTo(0, 3);
  });

  it('never jumps through a corner', () => {
    const a = road(1, [at(0, 0), at(0, 300)], { lanes: 4 });
    const b = road(2, [at(0, 300), at(300, 300)], { lanes: 2 });
    const { c } = corridor([at(0, 0), at(0, 300), at(300, 300)], [a, b]);
    let previous = lanePoint(c, 100);
    for (let d = 101; d < 500; d += 1) {
      const p = lanePoint(c, d);
      expect(Math.hypot(p.x - previous.x, p.y - previous.y)).toBeLessThan(2);
      expect(Math.abs(((p.heading - previous.heading + 540) % 360) - 180)).toBeLessThan(12);
      previous = p;
    }
  });
});

describe('turns', () => {
  it('finds a corner once, on the correct side', () => {
    const right = corridor([at(0, 0), at(0, 300), at(300, 300)], []);
    const left = corridor([at(0, 0), at(0, 300), at(-300, 300)], []);
    expect(findTurns(right.path, null)).toHaveLength(1);
    expect(findTurns(right.path, null)[0]!.side).toBe('right');
    expect(Math.abs(findTurns(right.path, null)[0]!.distance - 300)).toBeLessThan(15);
    expect(findTurns(left.path, null)[0]!.side).toBe('left');
  });

  it('does not announce a gentle bend', () => {
    const bend = Array.from({ length: 40 }, (_, i) => {
      const a = (i / 39) * (Math.PI / 2);
      return at(400 * (1 - Math.cos(a)), 400 * Math.sin(a));
    });
    expect(findTurns(buildPath(bend), null)).toEqual([]);
  });

  it('moves the bus over for a left turn, but only after its last stop', () => {
    const line = [at(0, 0), at(0, 300), at(-300, 300)];
    const { c, path } = corridor(line, [
      road(1, [at(0, 0), at(0, 300)], { lanes: 4 }),
      road(2, [at(0, 300), at(-300, 300)], { lanes: 4 }),
    ]);
    const turns = findTurns(path, null);
    expect(busOffset(c, turns, [], 100)).toBe(0);
    expect(busOffset(c, turns, [], 280)).toBeCloseTo(LANE_WIDTH, 2);
    expect(busOffset(c, turns, [{ distance: 240 }], 240)).toBe(0);
    expect(busOffset(c, turns, [], 450)).toBe(0);
  });
});

describe('busOffset where a turn pocket opens', () => {
  it('stays out of the oncoming lanes until the pocket is there', () => {
    const { c, path } = corridor(
      [at(0, 0), at(0, 300), at(-300, 300)],
      [
        road(1, [at(0, 0), at(0, 240)], { lanes: 2 }),
        road(2, [at(0, 240), at(0, 300)], { lanes: 4 }),
        road(3, [at(0, 300), at(-300, 300)], { lanes: 4 }),
      ],
    );
    const turns = findTurns(path, null);
    for (let d = 0; d < 230; d += 5) expect(busOffset(c, turns, [], d)).toBe(0);
    expect(busOffset(c, turns, [], 285)).toBeGreaterThan(LANE_WIDTH * 0.8);
  });
});

describe('signalsAlong', () => {
  it('stands one pole per junction at the right kerb, and skips other streets', () => {
    const street = [at(0, 0), at(0, 600)];
    const { c } = corridor(street, [road(1, street, { lanes: 4 })]);
    // Two points for one junction, and one on a parallel street.
    const found = signalsAlong(c, [
      [0, 300],
      [0, 312],
      [80, 300],
    ]);
    expect(found).toHaveLength(1);
    expect(found[0]!.x).toBeGreaterThan(2 * LANE_WIDTH);
    expect(Math.abs(found[0]!.y - 300)).toBeLessThan(15);
  });
});

describe('bayAt', () => {
  it('is all the way over at the stop and back in the lane well clear of it', () => {
    expect(bayAt([500], 500)).toBe(1);
    expect(bayAt([500], 500 - BAY.before - BAY.taperIn)).toBe(0);
    expect(bayAt([500], 500 + BAY.after + BAY.taperOut)).toBe(0);
    expect(bayAt([], 500)).toBe(0);
  });
  it('moves over smoothly', () => {
    for (let d = 440; d < 560; d += 1)
      expect(Math.abs(bayAt([500], d + 1) - bayAt([500], d))).toBeLessThan(0.07);
  });
});
