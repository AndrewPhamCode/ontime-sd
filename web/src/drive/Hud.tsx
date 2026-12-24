import type { ReplayTripSummary } from '../api/client';
import { formatSignedMinutes } from '../lib/format';
import { distanceAt, speedAt } from '../lib/replay';
import { nextStopIndex, type DriveModel } from './model';
import { SPEEDS, type Replay } from './useReplay';

const MPH_PER_MPS = 2.23694;
const FEET_PER_METRE = 3.28084;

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
  /** Posted limit in mph, or null when OpenStreetMap has none here. */
  limit: number | null;
}

export function Hud({ trips, current, onChoose, model, replay, limit }: Props) {
  const { t } = replay;
  const track = model?.track;
  const stops = model?.stops ?? [];
  const next = nextStopIndex(stops, t);
  const nextStop = next >= 0 ? stops[next] : null;
  const lastStop =
    (next < 0 ? stops.length : next) > 0
      ? stops[(next < 0 ? stops.length : next) - 1]
      : null;

  const mph = track ? Math.max(0, speedAt(track, t) * MPH_PER_MPS) : 0;
  const toNext =
    track && nextStop ? Math.max(0, nextStop.distance - distanceAt(track, t)) : 0;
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

      <div className="drive-next">
        {nextStop ? (
          <>
            <small>Next stop · {formatDistance(toNext)}</small>
            <strong>{nextStop.name}</strong>
            <div className="drive-eta">
              <div>
                <small>MTS said</small>
                <b>
                  {nextStop.mts ? clock.format(nextStop.mts.predictedAt) : 'no prediction'}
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
            <div className="drive-eta">
              <div>
                <small>MTS off by</small>
                <b>
                  {lastStop.mts
                    ? `${formatSignedMinutes(lastStop.mts.errorSeconds)} min`
                    : 'n/a'}
                </b>
              </div>
              <div>
                <small>We were off by</small>
                <b className={winner(lastStop) === 'lgbm' ? 'win' : undefined}>
                  {lastStop.lgbm
                    ? `${formatSignedMinutes(lastStop.lgbm.errorSeconds)} min`
                    : 'n/a'}
                </b>
              </div>
            </div>
          </div>
        ) : null}
      </div>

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
