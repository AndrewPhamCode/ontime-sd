import { describe, expect, it } from 'vitest';
import {
  activeWindow,
  angleDelta,
  buildPath,
  buildTrack,
  distanceAt,
  pointAt,
  slicePath,
  smoothBearing,
  snap,
  speedAt,
  type LonLat,
} from './replay';

// An L-shaped road: north for ~1.1 km, then east for ~0.9 km.
const L: LonLat[] = [
  [-117.24, 32.87],
  [-117.24, 32.88],
  [-117.23, 32.88],
];

describe('path geometry', () => {
  it('measures length along the vertices', () => {
    const path = buildPath(L);
    expect(path.length).toBeGreaterThan(1900);
    expect(path.length).toBeLessThan(2100);
  });

  it('faces north on the first leg and east on the second', () => {
    const path = buildPath(L);
    expect(pointAt(path, 300).heading).toBeCloseTo(0, 0);
    expect(pointAt(path, path.length - 300).heading).toBeCloseTo(90, 0);
  });

  it('rounds a corner gradually rather than flicking', () => {
    const path = buildPath(L);
    const corner = path.cumulative[1]!;
    const h = pointAt(path, corner).heading;
    expect(h).toBeGreaterThan(10);
    expect(h).toBeLessThan(80);
  });
});

describe('snapping', () => {
  it('puts an off-road ping back on the road', () => {
    const path = buildPath(L);
    // 30 m east of the first leg.
    const d = snap(path, [-117.2397, 32.875]);
    const on = pointAt(path, d);
    expect(on.lon).toBeCloseTo(-117.24, 5);
  });

  it('does not snap a later ping to an earlier pass of the same street', () => {
    // Out and back along one street.
    const outBack: LonLat[] = [
      [-117.24, 32.87],
      [-117.24, 32.88],
      [-117.24, 32.87],
    ];
    const path = buildPath(outBack);
    const midway = path.length * 0.75;
    // A point on the return leg is ambiguous by position alone; the search floor
    // forces it onto the later pass.
    const d = snap(path, [-117.24, 32.875], midway);
    expect(d).toBeGreaterThanOrEqual(midway - 60);
  });
});

describe('track', () => {
  const path = buildPath(L);
  const t0 = Date.UTC(2026, 9, 2, 19, 0, 0);
  const pings = [
    { t: t0, lon: -117.24, lat: 32.87 },
    { t: t0 + 30_000, lon: -117.24, lat: 32.875 },
    { t: t0 + 60_000, lon: -117.24, lat: 32.88 },
  ];

  it('interpolates distance in time between pings', () => {
    const track = buildTrack(path, pings);
    const mid = distanceAt(track, t0 + 15_000);
    expect(mid).toBeGreaterThan(track.distances[0]!);
    expect(mid).toBeLessThan(track.distances[1]!);
  });

  it('holds before the first and after the last ping', () => {
    const track = buildTrack(path, pings);
    expect(distanceAt(track, t0 - 1e6)).toBe(track.distances[0]);
    expect(distanceAt(track, t0 + 1e6)).toBe(track.distances[2]);
  });

  it('never moves backwards on GPS jitter', () => {
    const jittery = [
      pings[0]!,
      { t: t0 + 30_000, lon: -117.24, lat: 32.878 },
      { t: t0 + 60_000, lon: -117.24, lat: 32.8775 },
    ];
    const track = buildTrack(path, jittery);
    expect(track.distances[2]!).toBeGreaterThanOrEqual(track.distances[1]!);
  });

  it('reads zero speed while dwelling at a stop', () => {
    const dwell = [
      pings[0]!,
      { t: t0 + 30_000, lon: -117.24, lat: 32.875 },
      { t: t0 + 90_000, lon: -117.24, lat: 32.875 },
      { t: t0 + 120_000, lon: -117.24, lat: 32.88 },
    ];
    const track = buildTrack(path, dwell);
    expect(speedAt(track, t0 + 60_000, 20_000)).toBeCloseTo(0, 5);
  });
});

describe('bearing smoothing', () => {
  it('takes the short way across north', () => {
    expect(angleDelta(350, 10)).toBe(20);
    expect(angleDelta(10, 350)).toBe(-20);
  });

  it('moves a fraction of the way', () => {
    expect(smoothBearing(350, 10, 0.5)).toBeCloseTo(0, 5);
  });
});

describe('slicePath', () => {
  const path = buildPath(L);

  it('splits the road at a distance with no gap or overlap', () => {
    const split = path.cumulative[1]! + 200;
    const behind = slicePath(path, 0, split);
    const ahead = slicePath(path, split, path.length);
    expect(behind[behind.length - 1]).toEqual(ahead[0]);
    expect(behind[0]).toEqual(L[0]);
    expect(ahead[ahead.length - 1]).toEqual(L[2]);
  });

  it('keeps the corner vertex on the side it belongs to', () => {
    const behind = slicePath(path, 0, path.cumulative[1]! + 100);
    expect(behind).toContainEqual(L[1]);
  });
});

describe('activeWindow', () => {
  const path = buildPath(L);
  const t0 = Date.UTC(2026, 9, 2, 19, 0, 0);
  const at = (min: number, lat: number) => ({ t: t0 + min * 60_000, lon: -117.24, lat });

  it('drops the parked minutes at either end but keeps the drive', () => {
    const track = buildTrack(path, [
      at(0, 32.87),
      at(2, 32.87),
      at(4, 32.87),
      at(5, 32.872),
      at(8, 32.878),
      at(9, 32.88),
      at(12, 32.88),
      at(15, 32.88),
    ]);
    const w = activeWindow(track);
    // Starts a pad before the first ping that moved, not at minute 0.
    expect(w.start).toBeGreaterThan(t0 + 3 * 60_000);
    expect(w.start).toBeLessThan(t0 + 5 * 60_000);
    // Ends a pad after the last ping that moved.
    expect(w.end).toBeLessThan(t0 + 12 * 60_000);
    expect(w.end).toBeGreaterThan(t0 + 8 * 60_000);
  });

  it('returns the whole track when it never moves', () => {
    const track = buildTrack(path, [at(0, 32.87), at(5, 32.87)]);
    const w = activeWindow(track);
    expect(w.start).toBe(track.start);
  });
});
