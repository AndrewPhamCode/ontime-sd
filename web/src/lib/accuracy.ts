import type { DistributionBucket, RouteComparison, SourceHorizon } from '../api/client';

export const MISS_BANDS = ['<1', '1-2', '2-3', '3-4', '4-5', '5+'] as const;

/** One source's predictions as a percentage per miss band.
 *
 *  Summed rather than keyed by upper bound: the API sends the last finite bucket
 *  and the overflow with the same bound, so keying would drop one of them.
 *  As a share of the source's total. */
export function missShares(
  buckets: readonly DistributionBucket[],
  source: string,
): number[] {
  const counts = MISS_BANDS.map(() => 0);
  for (const b of buckets) {
    if (b.source !== source) continue;
    const band = Math.min(Math.ceil(b.upper_bound_seconds / 60) - 1, MISS_BANDS.length - 1);
    counts[band] = (counts[band] ?? 0) + b.n;
  }
  const total = counts.reduce((a, b) => a + b, 0);
  return counts.map((n) => (total === 0 ? 0 : (100 * n) / total));
}

export type RouteSort = 'busiest' | 'wins' | 'losses';

/** Routes we have a model score for, filtered by number or name, then ordered. */
export function selectRoutes(
  routes: readonly RouteComparison[],
  query: string,
  sort: RouteSort,
): RouteComparison[] {
  const q = query.trim().toLowerCase();
  const gain = (r: RouteComparison) => r.improvement_seconds ?? 0;
  return routes
    .filter((r) => r.model_mae_seconds != null)
    .filter((r) => `${r.route_id} ${r.route_name ?? ''}`.toLowerCase().includes(q))
    .sort((a, b) =>
      sort === 'busiest'
        ? b.n - a.n
        : sort === 'wins'
          ? gain(b) - gain(a)
          : gain(a) - gain(b),
    );
}

export interface LeadTime {
  horizon: number;
  mts: number;
  ours: number;
  mtsP90: number;
  oursP90: number;
  arrivals: number;
}

/** One row per horizon that both MTS and the model were scored at, nearest first. */
export function leadTimes(rows: readonly SourceHorizon[]): LeadTime[] {
  return rows
    .filter((row) => row.source === 'mts')
    .flatMap((mts) => {
      const ours = rows.find(
        (r) => r.source === 'lgbm' && r.horizon_minutes === mts.horizon_minutes,
      );
      if (!ours) return [];
      return [
        {
          horizon: mts.horizon_minutes,
          mts: mts.mae_seconds,
          ours: ours.mae_seconds,
          mtsP90: mts.p90_seconds,
          oursP90: ours.p90_seconds,
          arrivals: ours.n,
        },
      ];
    })
    .sort((a, b) => a.horizon - b.horizon);
}
