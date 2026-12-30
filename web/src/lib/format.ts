/** Formatting and data shaping. Kept separate from components because this is
 *  where the bugs live, and it is testable without a DOM. */

export const SOURCES = ['lgbm', 'mts', 'segment_mean', 'persist_delay'] as const;
export type Source = (typeof SOURCES)[number];

/** Display names. `lgbm` is deliberately labelled as ours so a visitor can tell
 *  which series is the subject without reading the legend twice. */
export const SOURCE_LABELS: Record<Source, string> = {
  lgbm: 'Ours (LightGBM)',
  mts: 'MTS official',
  segment_mean: 'Baseline: segment mean',
  persist_delay: 'Baseline: persist delay',
};

export const HORIZONS = [1, 5, 10, 20] as const;

/** Seconds as minutes to two places. The metric is reported in minutes. */
function toMinutes(seconds: number): number {
  return Math.round((seconds / 60) * 100) / 100;
}

/** Signed, for bias and deltas, where direction is the point. */
export function formatSignedMinutes(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return '—';
  const minutes = toMinutes(seconds);
  return `${minutes > 0 ? '+' : ''}${minutes.toFixed(2)}`;
}

export function formatCount(n: number | null | undefined): string {
  if (n === null || n === undefined) return '—';
  return n.toLocaleString('en-US');
}
