import { describe, expect, it } from 'vitest';
import { placement } from './placement';

describe('placement', () => {
  it('puts the prime meridian and equator at the centre of the world', () => {
    const p = placement(0, 0, 0);
    expect(p.x).toBeCloseTo(0.5, 10);
    expect(p.y).toBeCloseTo(0.5, 10);
  });

  it('grows x eastward and y southward', () => {
    const a = placement(-117.2, 32.8, 0);
    expect(placement(-117.1, 32.8, 0).x).toBeGreaterThan(a.x);
    expect(placement(-117.2, 32.7, 0).y).toBeGreaterThan(a.y);
  });

  it('matches the Mercator position of downtown San Diego', () => {
    const p = placement(-117.1611, 32.7157, 0);
    expect(p.x).toBeCloseTo((-117.1611 + 180) / 360, 8);
    expect(p.y).toBeCloseTo(0.4, 1);
  });

  it('makes a metre bigger in world units near the poles than at the equator', () => {
    expect(placement(0, 60, 0).scale).toBeGreaterThan(placement(0, 0, 0).scale);
    expect(placement(0, 0, 0).scale).toBeCloseTo(1 / 40_075_016.686, 15);
  });

  it('converts heading to radians', () => {
    expect(placement(0, 0, 90).heading).toBeCloseTo(Math.PI / 2, 10);
  });

  it('survives a latitude outside the Mercator range', () => {
    const p = placement(0, 90, 0);
    expect(Number.isFinite(p.y)).toBe(true);
    expect(Number.isFinite(p.scale)).toBe(true);
  });
});
