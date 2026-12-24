import { describe, expect, it } from 'vitest';
import { buildPath, distanceAt, speedAt, type Track } from '../lib/replay';
import { PAUSE_MS, addPauses } from './dwell';

/** Pings given as [seconds, metres]. */
const track = (pings: [number, number][]): Track => ({
  path: buildPath([
    [-117.2, 32.8],
    [-117.2, 32.9],
  ]),
  times: pings.map(([t]) => t * 1000),
  distances: pings.map(([, d]) => d),
  start: pings[0]![0] * 1000,
  end: pings.at(-1)![0] * 1000,
});
const stop = (t: number, distance: number) => ({ arrivedAt: t * 1000, distance });
const steady = track([
  [0, 0],
  [30, 180],
  [60, 360],
  [90, 540],
]);

describe('addPauses', () => {
  it('stands still at the stop from the recorded arrival', () => {
    const { track: t, pauses } = addPauses(steady, [stop(40, 240)]);
    expect(pauses[0]).toEqual({ from: 40_000, to: 40_000 + PAUSE_MS, recorded: false });
    for (const s of [40, 44, 48]) expect(distanceAt(t, s * 1000)).toBeCloseTo(240, 3);
    expect(speedAt(t, 44_000, 3000)).toBe(0);
  });

  it('still goes through the pings either side, and never backwards', () => {
    const { track: t } = addPauses(steady, [stop(40, 240)]);
    for (const [s, d] of [
      [30, 180],
      [60, 360],
      [90, 540],
    ] as const)
      expect(distanceAt(t, s * 1000)).toBeCloseTo(d, 3);
    for (let i = 1; i < t.distances.length; i += 1)
      expect(t.distances[i]!).toBeGreaterThanOrEqual(t.distances[i - 1]! - 1e-6);
  });

  it('waits as long as the pings show it waiting', () => {
    const waiting = track([
      [0, 0],
      [30, 300],
      [60, 305],
      [90, 298],
      [120, 600],
    ]);
    const { pauses } = addPauses(waiting, [stop(30, 302)]);
    expect(pauses[0]).toEqual({ from: 30_000, to: 90_000, recorded: true });
  });

  it('does not invent a stop where the pings leave no time for one', () => {
    const fast = track([
      [0, 0],
      [15, 420],
      [30, 840],
      [45, 1260],
    ]);
    expect(addPauses(fast, [stop(20, 560)]).pauses).toEqual([null]);
  });

  it('leaves the trip alone where the arrival and the pings disagree', () => {
    expect(addPauses(steady, [stop(40, 600)]).pauses).toEqual([null]);
  });
});
