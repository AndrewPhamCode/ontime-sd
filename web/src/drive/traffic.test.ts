import { describe, expect, it } from 'vitest';
import { buildPath, type LonLat } from '../lib/replay';
import { matchRoads, type Road } from '../lib/roads';
import { LANE_WIDTH, buildCorridor, frameAt, sampleIndex, toLonLat } from './lanes';
import { Traffic, idm, type BusState } from './traffic';

const frame = frameAt([-117.2, 32.8]);
const at = (e: number, n: number): LonLat => toLonLat(frame, e, n);

/** 4 km north: four lanes, then two, then four again. 35 mph throughout. */
const line = [at(0, 0), at(0, 4000)];
const piece = (id: number, from: number, to: number, lanes: number): Road => ({
  id,
  class: 'primary',
  oneway: false,
  mph: 35,
  mphBack: 35,
  lanes,
  line: [at(0, from), at(0, to)],
});
const path = buildPath(line);
const corridor = buildCorridor(
  path,
  matchRoads(path, [
    piece(1, 0, 1500, 4),
    piece(2, 1500, 2500, 2),
    piece(3, 2500, 4000, 4),
  ]),
);

const bus = (s: number, v: number, left = 0, leftSoon = left): BusState => ({
  s,
  v,
  left,
  leftSoon,
  length: 12.2,
});

/** Drive the bus and check the cars after every step. */
function run(
  speed: (t: number) => number,
  seconds: number,
  dt: number,
  check: (t: Traffic, b: BusState) => void,
) {
  const traffic = new Traffic(corridor, 7);
  let b = bus(300, speed(0));
  traffic.reset(b);
  for (let t = 0; t < seconds; t += dt) {
    const v = speed(t);
    b = bus(b.s + v * dt, v);
    traffic.step(b, dt);
    check(traffic, b);
  }
  return traffic;
}

/** The tightest bumper to bumper gap in any lane, the bus included. Asserted once per
 *  step: an `expect` per pair made this the slowest test in the suite. */
const noOverlap = (traffic: Traffic, b: BusState) => {
  let tightest = Infinity;
  for (const [i, a] of traffic.cars.entries()) {
    for (const o of traffic.cars.slice(i + 1)) {
      if (a.dir !== o.dir || a.lane !== o.lane) continue;
      tightest = Math.min(tightest, Math.abs(a.s - o.s) - (a.length + o.length) / 2);
    }
    if (a.dir === 1 && a.lane === 0)
      tightest = Math.min(tightest, Math.abs(a.s - b.s) - (a.length + b.length) / 2);
  }
  expect(tightest).toBeGreaterThanOrEqual(-0.01);
};

describe('idm', () => {
  it('speeds up on an open road and holds the desired speed', () => {
    expect(idm(5, 15, Infinity, 0)).toBeGreaterThan(1);
    expect(idm(15, 15, Infinity, 0)).toBeCloseTo(0);
  });
  it('brakes for a stopped car ahead', () => {
    expect(idm(15, 15, 25, 0)).toBeLessThan(-2);
  });
});

describe('Traffic', () => {
  it('puts cars on the road in both directions', () => {
    const traffic = new Traffic(corridor, 7);
    traffic.reset(bus(300, 10));
    expect(traffic.cars.filter((c) => c.dir === 1).length).toBeGreaterThan(5);
    expect(traffic.cars.filter((c) => c.dir === -1).length).toBeGreaterThan(5);
  });

  it('never drives cars through each other or the bus, at any playback speed', () => {
    const stopAndGo = (t: number) => (t % 60 < 25 ? 0 : 14);
    for (const dt of [0.016, 0.08, 0.25, 0.5]) run(stopAndGo, 240, dt, noOverlap);
  });

  it('gives way to a bus faster than the traffic', () => {
    run(() => 24, 130, 0.08, noOverlap);
  });

  it('keeps cars in lanes that exist', () => {
    run(
      () => 14,
      240,
      0.1,
      (traffic) => {
        for (const car of traffic.cars) {
          const i = sampleIndex(corridor, car.s);
          const lanes = car.dir === 1 ? corridor.lanes[i]! : corridor.oncoming[i]!;
          expect(car.lane).toBeLessThan(lanes);
        }
      },
    );
  });

  it('queues behind a stopped bus where there is one lane', () => {
    const traffic = new Traffic(corridor, 3);
    const b = bus(2000, 0);
    traffic.reset(b);
    for (let t = 0; t < 60; t += 0.1) traffic.step(b, 0.1);
    const behind = traffic.cars.filter((c) => c.dir === 1 && c.s < b.s);
    expect(behind.length).toBeGreaterThan(1);
    const first = Math.max(...behind.map((c) => c.s));
    expect(b.s - first).toBeLessThan(20);
    expect(behind.every((c) => c.v < 1 || c.s < b.s - 60)).toBe(true);
  });

  it('clears the next lane before the bus moves into it', () => {
    const traffic = new Traffic(corridor, 5);
    let s = 300;
    traffic.reset(bus(s, 10));
    for (let t = 0; t < 20; t += 0.1) {
      s += 1;
      const left = Math.max(0, Math.min(1, (t - 10) / 4)) * LANE_WIDTH;
      const soon = Math.max(0, Math.min(1, (t - 6) / 4)) * LANE_WIDTH;
      const b = bus(s, 10, left, soon);
      traffic.step(b, 0.1);
      if (left > LANE_WIDTH * 0.5)
        for (const c of traffic.cars)
          if (c.dir === 1 && c.lane === 1)
            expect(Math.abs(c.s - s)).toBeGreaterThan((c.length + 12.2) / 2);
    }
  });

  it('gives the same cars for the same trip and place', () => {
    const [a, b] = [new Traffic(corridor, 9), new Traffic(corridor, 9)];
    a.reset(bus(800, 10));
    b.reset(bus(100, 10));
    b.reset(bus(800, 10));
    const strip = (t: Traffic) => t.cars.map(({ id: _id, ...rest }) => rest);
    expect(strip(a)).toEqual(strip(b));
  });
});
