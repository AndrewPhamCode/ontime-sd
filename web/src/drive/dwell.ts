/** Makes the bus stop at its stops.
 *
 *  Pings come every 20 to 30 seconds, and drawing a straight line between two of them
 *  carries the bus past a short stop without slowing. The arrival time at each stop is
 *  recorded, so the bus is held there from that moment for a few seconds, and the drive
 *  between is redrawn as a smooth curve that still goes through the pings.
 *
 *  Where several pings in a row show it standing there, the wait is as long as they say.
 *  Usually there are none, the wait is an estimate, and the screen says so. Where the
 *  pings leave no time to have stopped, it is not made to. Display only: arrivals and
 *  errors are read from the trip, never from this. */
import { distanceAt, type Track } from '../lib/replay';

export interface Pause {
  /** Epoch ms. `from` is the recorded arrival. */
  from: number;
  to: number;
  /** The pings show the bus standing here, so `to` is not a guess. */
  recorded: boolean;
}

/** What a stop with a few people waiting takes. An assumption, not a measurement. */
export const PAUSE_MS = 8000;
/** A shorter one than this looks like a glitch, so it is tried for harder. */
const SHORTEST_MS = 3000;
/** Catching up may not need an average speed above this, unless the pings already do. */
const CATCH_UP_MPS = 13;
/** A ping this close to a stop is taken as the bus standing at it. The same radius that
 *  arrival inference uses for a dwell (DWELL_RADIUS_M in arrivals.py). */
const PING_SLACK_M = 40;
const SAMPLE_MS = 500;
const BRAKE_MS = 8000;

interface Knot {
  t: number;
  d: number;
  /** Set where the bus stands still. */
  rest?: boolean;
}

/** Longest pause from `from` that still leaves time to reach the next knot. */
function room(from: number, d: number, next: Knot | undefined, direct: number): number {
  if (!next) return Infinity;
  const fastest = Math.max(CATCH_UP_MPS, direct * 1.35);
  return next.t - from - Math.max(1000, ((next.d - d) / fastest) * 1000);
}

/** The track with a pause at every stop, and when each pause is. Null where none fits. */
export function addPauses(
  track: Track,
  stops: readonly { arrivedAt: number; distance: number }[],
): { track: Track; pauses: (Pause | null)[] } {
  let knots: Knot[] = track.times.map((t, i) => ({ t, d: track.distances[i]! }));
  const pauses = stops.map((stop, i): Pause | null => {
    const from = stop.arrivedAt;
    const { distance } = stop;
    if (from < track.start - 1000 || from > track.end + 1000) return null;
    if (Math.abs(distanceAt(track, from) - distance) > PING_SLACK_M) return null;
    const direct =
      (distanceAt(track, from + 15_000) - distanceAt(track, from - 15_000)) / 30;
    const near = (k: Knot) => !k.rest && Math.abs(k.d - distance) <= PING_SLACK_M;
    // The bus cannot be past the stop before it arrives, or short of it afterwards. A
    // ping that says so by a little is noise. By a lot, the arrival and the pings
    // disagree, and a pause here would drag the bus away from where it was.
    const clash = (k: Knot) => (k.t <= from ? k.d > distance : k.d < distance);
    if (knots.some((k) => clash(k) && !near(k))) return null;
    const kept = knots.filter((k) => !clash(k) && k.t !== from);
    // One just before the stop leaves no distance to brake in, and adds nothing.
    const before = kept.filter((k) => k.t < from && !(near(k) && from - k.t < BRAKE_MS));
    // Every ping in a row that still has it at the stop, a little short of it included.
    let stay = from;
    for (const k of knots.filter((x) => x.t > from)) {
      if (!near(k)) break;
      stay = k.t;
    }
    const after = kept.filter((k) => k.t > stay);
    const nextStop = stops[i + 1];
    const free = Math.min(
      room(from, distance, after[0], direct),
      nextStop && nextStop.arrivedAt > from
        ? room(from, distance, { t: nextStop.arrivedAt, d: nextStop.distance }, direct)
        : Infinity,
    );
    const recorded = stay - from >= PAUSE_MS;
    const length = Math.min(free, recorded ? stay - from : PAUSE_MS);
    if (length < SHORTEST_MS) return null;
    knots = [
      ...before,
      { t: from, d: distance, rest: true },
      { t: from + length, d: distance, rest: true },
      ...after,
    ];
    return { from, to: from + length, recorded };
  });
  return { track: smooth(track, knots), pauses };
}

/** A curve through every knot that never runs backwards (Fritsch and Carlson's monotone
 *  cubic), sampled finely enough that the rest of Drive can go on reading straight lines. */
function smooth(track: Track, knots: readonly Knot[]): Track {
  const n = knots.length;
  if (n < 2) return track;
  const slope = (i: number) => {
    const [a, b] = [knots[i]!, knots[i + 1]!];
    return b.t > a.t ? (b.d - a.d) / (b.t - a.t) : 0;
  };
  const speed = knots.map((k, i) => {
    if (k.rest || i === 0 || i === n - 1) return 0;
    const [s, u] = [slope(i - 1), slope(i)];
    // The harmonic mean: near the slower side, so a crawl is not overshot.
    return s <= 0 || u <= 0 ? 0 : (2 * s * u) / (s + u);
  });
  const times: number[] = [];
  const distances: number[] = [];
  for (let i = 0; i < n - 1; i += 1) {
    const [a, b] = [knots[i]!, knots[i + 1]!];
    const h = b.t - a.t;
    if (h <= 0) continue;
    const steps = a.d === b.d ? 1 : Math.max(1, Math.ceil(h / SAMPLE_MS));
    for (let k = 0; k < steps; k += 1) {
      const u = k / steps;
      times.push(a.t + u * h);
      distances.push(
        a.d +
          (b.d - a.d) * u * u * (3 - 2 * u) +
          h * (speed[i]! * u * (1 - u) ** 2 - speed[i + 1]! * u * u * (1 - u)),
      );
    }
  }
  times.push(knots[n - 1]!.t);
  distances.push(knots[n - 1]!.d);
  return { ...track, times, distances };
}
