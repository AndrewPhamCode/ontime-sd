import { describe, expect, it } from 'vitest';
import { multiplier } from './fleetMath';

describe('multiplier', () => {
  it('grows as the map zooms out, holding the bus to a steady pixel length', () => {
    const far = multiplier(13, 32.8, 12.2);
    const near = multiplier(15, 32.8, 12.2);
    expect(far).toBeGreaterThan(near);
    // Two zoom levels is four times the metres per pixel.
    expect(far / near).toBeCloseTo(4, 0);
  });

  it('never shrinks below the floor when zoomed right in', () => {
    expect(multiplier(20, 32.8, 12.2)).toBe(1.5);
  });

  it('draws a longer vehicle at a smaller multiplier for the same pixel length', () => {
    expect(multiplier(14, 32.8, 28)).toBeLessThan(multiplier(14, 32.8, 12.2));
  });
});
