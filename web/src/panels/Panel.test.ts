import { describe, expect, it } from 'vitest';
import { nearestSnap } from './Panel';

const heights = { peek: 132, half: 400, full: 720 };

describe('nearestSnap', () => {
  it('settles on the closest resting height', () => {
    expect(nearestSnap(150, heights)).toBe('peek');
    expect(nearestSnap(380, heights)).toBe('half');
    expect(nearestSnap(700, heights)).toBe('full');
  });

  it('breaks a halfway drag toward the nearer end', () => {
    expect(nearestSnap(270, heights)).toBe('half');
    expect(nearestSnap(550, heights)).toBe('half');
    expect(nearestSnap(570, heights)).toBe('full');
  });
});
