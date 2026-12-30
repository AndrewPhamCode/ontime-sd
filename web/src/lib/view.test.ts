import { describe, expect, it } from 'vitest';
import { VIEWS, hashFor, viewFromHash } from './view';

describe('viewFromHash', () => {
  it('reads back every view it writes', () => {
    for (const view of VIEWS) expect(viewFromHash(hashFor(view))).toBe(view);
  });

  it('falls back to the map', () => {
    expect(viewFromHash('')).toBe('map');
    expect(viewFromHash('#/nothing')).toBe('map');
  });
});
