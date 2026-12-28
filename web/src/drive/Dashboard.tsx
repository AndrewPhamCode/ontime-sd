/** What the bus is doing now: turn ahead, speed, limit and road. */
import { distanceAt, speedAt, type Track } from '../lib/replay';
import { describeRoad, limitAt, roadAt } from '../lib/roads';
import type { DriveRoad } from './model';

const MPH_PER_MPS = 2.23694;
const FEET_PER_METRE = 3.28084;
const TURN_NOTICE_METRES = 400;

export function formatDistance(metres: number): string {
  const feet = metres * FEET_PER_METRE;
  if (feet < 1000) return `${Math.max(0, Math.round(feet / 10) * 10)} ft`;
  return `${(feet / 5280).toFixed(1)} mi`;
}

export function Dashboard({
  track,
  road,
  t,
}: {
  track: Track | undefined;
  road: DriveRoad | null;
  t: number;
}) {
  const mph = track ? Math.max(0, speedAt(track, t) * MPH_PER_MPS) : 0;
  const distance = track ? distanceAt(track, t) : 0;
  const limit = road?.profile ? limitAt(road.profile, distance) : null;
  const under = road?.profile ? roadAt(road.profile, distance) : null;
  const onRoad = under ? describeRoad(under.road) : null;
  const turn = road?.turns.find((x) => x.distance > distance) ?? null;
  const toTurn = turn ? turn.distance - distance : Infinity;

  return (
    <>
      {turn && toTurn < TURN_NOTICE_METRES ? (
        <div className="drive-turn">
          <svg viewBox="0 0 24 24" aria-hidden="true" data-side={turn.side}>
            <path d="M6 21v-9a4 4 0 0 1 4-4h9M14 3l5 5-5 5" />
          </svg>
          <div>
            <strong>Turn {turn.side}</strong>
            <small>{formatDistance(toTurn)}</small>
          </div>
        </div>
      ) : null}

      <div className="drive-speed" aria-label="Speed">
        <span className="drive-speed-n">{Math.round(mph)}</span>
        <span className="drive-speed-u">mph</span>
        {limit !== null ? (
          <div className="drive-limit" aria-label={`Speed limit ${limit} miles per hour`}>
            <small>Speed limit</small>
            <b>{limit}</b>
          </div>
        ) : null}
      </div>

      {onRoad ? (
        <div className="drive-road" data-kind={onRoad.kind}>
          <b>{onRoad.kind}</b>
          {onRoad.name ? <span>{onRoad.name}</span> : null}
        </div>
      ) : null}
    </>
  );
}
