import { describe, expect, it } from 'vitest';
import { missShares, selectRoutes } from './accuracy';

describe('missShares', () => {
  it('adds the overflow bucket to the last band instead of replacing it', () => {
    const at = (upper_bound_seconds: number, n: number) => ({
      source: 'mts',
      upper_bound_seconds,
      n,
    });
    const shares = missShares([at(60, 50), at(360, 20), at(600, 10), at(600, 20)], 'mts');
    expect(shares).toEqual([50, 0, 0, 0, 0, 50]);
  });

  it('is all zero for a source with no rows', () => {
    expect(missShares([], 'lgbm')).toEqual([0, 0, 0, 0, 0, 0]);
  });
});

describe('selectRoutes', () => {
  const route = (route_id: string, n: number, gain: number | null) => ({
    route_id,
    route_name: `Name ${route_id}`,
    n,
    mts_mae_seconds: 100,
    model_mae_seconds: gain === null ? null : 100 - gain,
    improvement_seconds: gain,
  });
  const routes = [route('1', 10, 5), route('30', 30, -5), route('7', 20, null)];
  const ids = (q: string, sort: 'busiest' | 'wins' | 'losses') =>
    selectRoutes(routes, q, sort).map((r) => r.route_id);

  it('orders and leaves out routes the model did not score', () => {
    expect(ids('', 'busiest')).toEqual(['30', '1']);
    expect(ids('', 'wins')).toEqual(['1', '30']);
    expect(ids('', 'losses')).toEqual(['30', '1']);
  });

  it('searches number and name', () => {
    expect(ids('name 3', 'busiest')).toEqual(['30']);
  });
});
