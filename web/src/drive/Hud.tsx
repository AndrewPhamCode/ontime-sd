import type { ReplayTripSummary } from '../api/client';
import { formatSignedMinutes } from '../lib/format';
import { distanceAt, speedAt } from '../lib/replay';
import { describeRoad, limitAt, roadAt } from '../lib/roads';
import {
  nextStopIndex,
  stopAt,
  type DriveModel,
  type DriveRoad,
  type DriveStop,
} from './model';
import { SPEEDS, type Replay } from './useReplay';

const MPH_PER_MPS = 2.23694;
const FEET_PER_METRE = 3.28084;
const TURN_NOTICE_METRES = 400;

const clock = new Intl.DateTimeFormat('en-US', {
  timeZone: 'America/Los_Angeles',
  hour: 'numeric',
  minute: '2-digit',
  second: '2-digit',
});

export function formatDistance(metres: number): string {
  const feet = metres * FEET_PER_METRE;
  if (feet < 1000) return `${Math.max(0, Math.round(feet / 10) * 10)} ft`;
  return `${(feet / 5280).toFixed(1)} mi`;
}

export function tripLabel(trip: ReplayTripSummary): string {
  const route = trip.route_short_name ?? trip.route_id ?? '?';
  const when = new Date(trip.started_at).toLocaleString('en-US', {
    timeZone: 'America/Los_Angeles',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
  });
  return `${route} ${trip.headsign ? `to ${trip.headsign}` : ''} · ${when}`.replace(
    /\s+/g,
    ' ',
  );
}

interface Props {
  trips: readonly ReplayTripSummary[];
  current: ReplayTripSummary | null;
  onChoose: (trip: ReplayTripSummary) => void;
  model: DriveModel | null;
  replay: Replay;
  road: DriveRoad | null;
  /** Whether simulated cars are shown, or null where there are none to show. */
  traffic: boolean | null;
  onTraffic: (on: boolean) => void;
}

/** How long the card stays on a stop, in real time, however fast the replay runs. */
const HOLD_MS = 1500;

export function Hud({
  trips,
  current,
  onChoose,
  model,
  replay,
  road,
  traffic,
  onTraffic,
}: Props) {
  const { t } = replay;
  const track = model?.track;
  const stops = model?.stops ?? [];
  const next = nextStopIndex(stops, t);
  const nextStop = next >= 0 ? stops[next] : null;
  const lastStop =
    (next < 0 ? stops.length : next) > 0
      ? stops[(next < 0 ? stops.length : next) - 1]
      : null;

  const mph = track ? Math.max(0, speedAt(track, t, 3000) * MPH_PER_MPS) : 0;
  const distance = track ? distanceAt(track, t) : 0;
  const limit = road?.profile ? limitAt(road.profile, distance) : null;
  const under = road?.profile ? roadAt(road.profile, distance) : null;
  const onRoad = under ? describeRoad(under.road) : null;
  const turn = road?.turns.find((x) => x.distance > distance) ?? null;
  const toTurn = turn ? turn.distance - distance : Infinity;
  const toNext = track && nextStop ? Math.max(0, nextStop.distance - distance) : 0;
  const at = stopAt(stops, t, HOLD_MS * replay.speed);
  const span = track ? Math.max(1, track.end - track.start) : 1;
  const route = current?.route_short_name ?? current?.route_id ?? '';

  return (
    <>
      <div className="drive-top">
        <div className="drive-route">
          <span className="drive-badge">{route}</span>
          <div>
            <strong>{current?.headsign ?? 'Choose a trip'}</strong>
            <small>{track ? clock.format(t) : ''}</small>
          </div>
        </div>
      </div>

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

      <div className="drive-next" data-at-stop={at ? '' : undefined}>
        {at ? (
          <>
            <small>{at.pause ? 'At stop' : 'Passing stop'}</small>
            <strong>{at.name}</strong>
            <small>Arrived {clock.format(at.arrivedAt)}</small>
            <Errors stop={at} />
            <small className="drive-foot">
              {!at.pause
                ? 'The position reports leave no time for a stop here.'
                : at.pause.recorded
                  ? 'Arrival and wait are both recorded.'
                  : 'Arrival time is recorded. The pause is estimated.'}
            </small>
            {nextStop ? <small>Next: {nextStop.name}</small> : null}
          </>
        ) : (
          <>
            {nextStop ? (
              <>
                <small>Next stop · {formatDistance(toNext)}</small>
                <strong>{nextStop.name}</strong>
                <div className="drive-eta">
                  <div>
                    <small>MTS said</small>
                    <b>
                      {nextStop.mts
                        ? clock.format(nextStop.mts.predictedAt)
                        : 'no prediction'}
                    </b>
                  </div>
                  <div>
                    <small>We said</small>
                    <b>
                      {nextStop.lgbm
                        ? clock.format(nextStop.lgbm.predictedAt)
                        : 'no prediction'}
                    </b>
                  </div>
                </div>
                <small className="drive-foot">
                  Predictions made 5 minutes before the bus arrived.
                </small>
              </>
            ) : !track ? (
              <small>Loading trip…</small>
            ) : (
              <>
                <small>Trip complete</small>
                <strong>{stops.length} stops</strong>
              </>
            )}
            {lastStop ? (
              <div className="drive-result">
                <small>Just served: {lastStop.name}</small>
                <Errors stop={lastStop} />
              </div>
            ) : null}
          </>
        )}
      </div>

      {traffic !== null ? (
        <label className="drive-sim">
          <input
            type="checkbox"
            checked={traffic}
            onChange={(e) => onTraffic(e.target.checked)}
          />
          <span>
            <b>Simulated traffic</b>
            <small>The bus is a real recorded trip. The cars are not.</small>
          </span>
        </label>
      ) : null}

      <div className="drive-controls">
        <button
          className="drive-play"
          onClick={replay.toggle}
          aria-label={replay.playing ? 'Pause' : 'Play'}
        >
          {replay.playing ? '❚❚' : '▶'}
        </button>
        <div className="drive-scrub">
          <input
            type="range"
            min={track?.start ?? 0}
            max={track?.end ?? 1}
            step={1000}
            value={t}
            onChange={(e) => replay.seek(Number(e.target.value))}
            aria-label="Position in trip"
          />
          <div className="drive-ticks" aria-hidden="true">
            {stops.map((s) => (
              <i
                key={s.seq}
                className={s.arrivedAt <= t ? 'done' : undefined}
                style={{ left: `${((s.arrivedAt - (track?.start ?? 0)) / span) * 100}%` }}
              />
            ))}
          </div>
        </div>
        <div className="drive-speeds" role="group" aria-label="Playback speed">
          {SPEEDS.map((s) => (
            <button
              key={s}
              className={replay.speed === s ? 'active' : undefined}
              onClick={() => replay.setSpeed(s)}
            >
              {s}x
            </button>
          ))}
        </div>
        <select
          className="drive-select"
          value={current ? `${current.start_date}/${current.trip_id}` : ''}
          onChange={(e) => {
            const picked = trips.find(
              (tr) => `${tr.start_date}/${tr.trip_id}` === e.target.value,
            );
            if (picked) onChoose(picked);
          }}
          aria-label="Trip"
        >
          {trips.map((tr) => (
            <option
              key={`${tr.start_date}/${tr.trip_id}`}
              value={`${tr.start_date}/${tr.trip_id}`}
            >
              {tripLabel(tr)}
            </option>
          ))}
        </select>
      </div>
    </>
  );
}

/** How far off each prediction was at a stop. */
function Errors({ stop }: { stop: DriveStop }) {
  return (
    <div className="drive-eta">
      <div>
        <small>MTS off by</small>
        <b>{stop.mts ? `${formatSignedMinutes(stop.mts.errorSeconds)} min` : 'n/a'}</b>
      </div>
      <div>
        <small>We were off by</small>
        <b className={winner(stop) === 'lgbm' ? 'win' : undefined}>
          {stop.lgbm ? `${formatSignedMinutes(stop.lgbm.errorSeconds)} min` : 'n/a'}
        </b>
      </div>
    </div>
  );
}

/** Who was closer on this stop. Null when either side made no prediction. */
function winner(stop: {
  mts: { errorSeconds: number } | null;
  lgbm: { errorSeconds: number } | null;
}) {
  if (!stop.mts || !stop.lgbm) return null;
  return Math.abs(stop.lgbm.errorSeconds) < Math.abs(stop.mts.errorSeconds)
    ? 'lgbm'
    : 'mts';
}
