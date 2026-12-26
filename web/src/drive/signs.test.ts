import { describe, expect, it } from 'vitest';
import type { Road } from '../lib/roads';
import { signText } from './signs';

const ramp = (extra: Partial<Road>): Road => ({
  id: 1,
  class: 'motorway_link',
  oneway: true,
  line: [
    [0, 0],
    [0, 1],
  ],
  ...extra,
});

describe('signText', () => {
  it('leads with the route number, then the first place', () => {
    expect(
      signText(ramp({ destinationRef: 'I 8 West', destination: 'El Centro;Beaches' })),
    ).toEqual(['I-8 West', 'El Centro']);
  });
  it('is empty where the map says nothing', () => {
    expect(signText(ramp({}))).toEqual([]);
  });
});
