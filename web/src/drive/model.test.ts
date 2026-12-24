import { describe, expect, it } from 'vitest';
import { stopAt, type DriveStop } from './model';

const stop = (seq: number, arrivedAt: number, wait: number | null): DriveStop => ({
  seq,
  name: `Stop ${seq}`,
  lon: 0,
  lat: 0,
  arrivedAt,
  distance: seq * 100,
  pause: wait === null ? null : { from: arrivedAt, to: arrivedAt + wait, recorded: false },
  mts: null,
  lgbm: null,
});
const stops = [stop(1, 10_000, 8000), stop(2, 60_000, null), stop(3, 80_000, 8000)];

describe('stopAt', () => {
  it('shows a stop for its pause', () => {
    expect(stopAt(stops, 9000, 0)).toBeNull();
    expect(stopAt(stops, 17_000, 0)?.seq).toBe(1);
    expect(stopAt(stops, 18_000, 0)).toBeNull();
  });
  it('holds it longer when playback is fast, until the next one', () => {
    expect(stopAt(stops, 50_000, 45_000)?.seq).toBe(1);
    expect(stopAt(stops, 61_000, 45_000)?.seq).toBe(2);
  });
});
