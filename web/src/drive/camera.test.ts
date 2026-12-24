import { describe, expect, it } from 'vitest';
import { aimAt } from './camera';
import { frameAt, toLocal } from './lanes';

const frame = frameAt([-117.2, 32.8]);
const view = { zoom: 20, pitch: 69, bearing: 40 };
const rad = Math.PI / 180;

/** The camera's own position, from where the map is aimed. */
function camera(z: number) {
  const aim = aimAt(frame, { x: 10, y: 20, z }, view, 800);
  const [x, y] = toLocal(frame, aim.center);
  const ppm = (512 * 2 ** aim.zoom) / (40075016.686 * Math.cos(32.8 * rad));
  const d = 1200 / ppm;
  return [
    x - Math.sin(40 * rad) * Math.sin(69 * rad) * d,
    y - Math.cos(40 * rad) * Math.sin(69 * rad) * d,
    Math.cos(69 * rad) * d,
  ] as const;
}

describe('aimAt', () => {
  it('leaves a bus on the ground alone', () => {
    expect(aimAt(frame, { x: 0, y: 0, z: 0 }, view, 800).zoom).toBe(20);
  });
  it('lifts the camera straight up by the height of the road', () => {
    const [low, high] = [camera(0), camera(13)];
    expect(high[0]).toBeCloseTo(low[0], 1);
    expect(high[1]).toBeCloseTo(low[1], 1);
    expect(high[2] - low[2]).toBeCloseTo(13, 1);
  });
});
