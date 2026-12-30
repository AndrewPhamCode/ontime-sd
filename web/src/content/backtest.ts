/** Figures the API does not serve, copied from README.md and the ADRs. */

export const PERIOD = 'Nov 9 to 22, 2026';

/** The served GPS model against the headline model, on the same rows (ADR-0069).
 *  Its post-processing differs from the Overview's, so never put MTS from there beside it. */
export const GPS_MODEL = [
  { horizon: 1, headline: 38.9, gps: 30.0 },
  { horizon: 5, headline: 64.7, gps: 54.7 },
  { horizon: 10, headline: 83.7, gps: 74.6 },
  { horizon: 20, headline: 110.5, gps: 102.9 },
] as const;

export const CHANGELOG = [
  {
    when: 'First run',
    change: 'A 32% win turned out to be a data leak',
    effect: 'removed',
    good: false,
  },
  {
    when: 'Early October',
    change: 'Behind MTS at 20 minutes',
    effect: '2.22 vs 2.16 min',
    good: false,
  },
  {
    when: 'Layover fix',
    change: 'Buses waiting at the first stop looked early',
    effect: '119s to 109s',
    good: true,
  },
  {
    when: 'More history',
    change: 'All days used, older ones counting less',
    effect: 'lower in 12 of 12',
    good: true,
  },
  {
    when: 'Dec 25',
    change: 'Counted the delay before a GPS ping arrives',
    effect: 'lead 16-25% to 9-16%',
    good: false,
  },
] as const;

export const PIPELINE = [
  {
    stage: 'Collect',
    title: 'Every 15 seconds',
    body: 'A collector on AWS records the GPS of every MTS vehicle. Data not captured at the time is gone for good.',
  },
  {
    stage: 'Reconstruct',
    title: 'Real arrivals',
    body: 'Each ping is snapped to the route line, and the moment the bus passed a stop is interpolated between pings. The feed never says a bus arrived, so this is the ground truth.',
  },
  {
    stage: 'Features',
    title: 'What the model sees',
    body: 'Segment travel times, current delay, stops ahead and time of day. Nothing from MTS predictions, or beating them would mean nothing.',
  },
  {
    stage: 'Train',
    title: 'Weekly',
    body: 'LightGBM retrains on all history, newest days weighted most, then is scored on a week it never saw.',
  },
  {
    stage: 'Serve',
    title: 'Every 30 seconds',
    body: 'A capped job predicts every stop ahead of each running bus. The model never runs inside a web request.',
  },
] as const;
