import { describe, expect, it } from 'vitest';
import { hasReached, liveTrack, reachedAt } from './live';
import { buildPath, distanceAt } from './replay';

const path = buildPath([
  [-117.24, 32.87],
  [-117.22, 32.87],
]);
const pings = [
  { t: 0, lon: -117.24, lat: 32.87 },
  { t: 30_000, lon: -117.23, lat: 32.87 },
];
const track = liveTrack(path, pings);
const half = distanceAt(track, 30_000);

describe('reachedAt', () => {
  it('interpolates between the two pings either side', () => {
    expect(reachedAt(track, half / 2)).toBeCloseTo(15_000, -1);
  });

  it('does not claim a stop no ping has reached', () => {
    expect(reachedAt(track, half + 100)).toBe(Infinity);
  });
});

describe('hasReached', () => {
  it('follows the drawn bus, not the newest ping', () => {
    expect(hasReached(track, 15_000, half)).toBe(false);
    expect(hasReached(track, 30_000, half)).toBe(true);
  });

  it('is false with no position at all', () => {
    expect(hasReached(liveTrack(path, []), 0, 0)).toBe(false);
  });
});
