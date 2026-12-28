/** Following a running trip.
 *
 *  Display only, like replay.ts. The bus is drawn a fixed delay behind the real
 *  time so it always moves between two positions it actually reported, instead
 *  of being guessed forward and then pulled back.
 */
import { buildTrack, distanceAt, type Path, type Ping, type Track } from './replay';

/** How far behind real time the bus is drawn. A ping reaches the collector a
 *  median 44 s after the bus stamps it (p90 57 s) and the next is 30 s later, so
 *  the newest one held is up to about 94 s old nine times in ten. */
export const LIVE_DELAY_MS = 100_000;

/** The track so far. Its window is every ping: unlike a replay there is no
 *  finished trip to trim. */
export function liveTrack(path: Path, pings: readonly Ping[]): Track {
  return buildTrack(path, pings);
}

/** When the drawn bus reaches `distance`, or Infinity if no ping has got there. */
export function reachedAt(track: Track, distance: number): number {
  const { times, distances } = track;
  const i = distances.findIndex((d) => d >= distance);
  if (i < 0) return Infinity;
  if (i === 0) return times[0]!;
  const u = (distance - distances[i - 1]!) / (distances[i]! - distances[i - 1]!);
  return times[i - 1]! + u * (times[i]! - times[i - 1]!);
}

/** Whether the bus on screen has got as far as `distance` at time `t`. */
export function hasReached(track: Track, t: number, distance: number): boolean {
  return track.times.length > 0 && distanceAt(track, t) >= distance - 1;
}
