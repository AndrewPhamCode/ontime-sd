import { useEffect, useState } from 'react';
import { api, type StopUpcoming } from '../api/client';
import {
  correctionIsMeaningful,
  explainCorrection,
  formatArrivalClock,
  formatWait,
  isTrolley,
} from '../lib/eta';
import { useSettings } from '../settings/SettingsContext';
import { useParams } from '../settings/useParams';
import { weakenedBy } from '../settings/settings';
import type { Ride } from '../views/LiveDrive';

/** Live arrivals at a stop: what MTS says, and what we think it really means.
 *
 *  The corrected figure is MTS's prediction adjusted by the bias measured for this
 *  stop and route. It is a statistical correction, not live model inference, and
 *  the panel says so rather than implying a model is running.
 */
export function StopArrivals({
  stopId,
  onShowEvidence,
  onClose,
  onRide,
}: {
  stopId: string | null;
  onShowEvidence: () => void;
  onClose?: () => void;
  onRide: (ride: Ride) => void;
}) {
  const [data, setData] = useState<StopUpcoming | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const params = useParams();
  const { settings } = useSettings();
  const thin = weakenedBy(settings);

  // Re-render every 15s so the countdowns stay honest between fetches.
  useEffect(() => {
    const timer = setInterval(() => setTick((value) => value + 1), 15_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    if (!stopId) {
      setData(null);
      return;
    }
    let active = true;
    setLoading(true);
    const load = () =>
      api
        .upcoming(stopId, params)
        .then((result) => {
          if (active) {
            setData(result);
            setError(null);
            setLoading(false);
          }
        })
        .catch((cause: unknown) => {
          if (active) {
            setError(cause instanceof Error ? cause.message : 'request failed');
            setLoading(false);
          }
        });
    void load();
    const timer = setInterval(load, 20_000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [stopId, params]);

  if (!stopId) {
    return (
      <div className="sheet-empty">
        <h2>Pick a stop</h2>
        <p>
          Tap a pin to see what is coming. We show the official MTS estimate and our own,
          corrected using how wrong MTS has actually been at that stop.
        </p>
      </div>
    );
  }

  if (loading && !data) return <div className="sheet-empty">Loading arrivals…</div>;
  if (error) return <div className="sheet-empty">Could not load arrivals: {error}</div>;
  if (!data) return null;

  const now = new Date();
  void tick;

  return (
    <div className="sheet-body">
      <header className="sheet-head">
        <div>
          <h2>{data.stop_name ?? data.stop_id}</h2>
          <p className="sheet-sub">Stop {data.stop_id}</p>
        </div>
        {onClose ? (
          <button className="sheet-close" onClick={onClose} aria-label="Close stop">
            &times;
          </button>
        ) : null}
      </header>

      {thin.length > 0 ? (
        <p className="settings-warn" role="status">
          Corrections below are weaker than the default: {thin.join('; ')}.
        </p>
      ) : null}

      {data.arrivals.length === 0 ? (
        <p className="sheet-empty">
          Nothing due here right now. Late evening and early morning stops can be quiet for
          a while.
        </p>
      ) : (
        <ul className="arrivals">
          {data.arrivals.map((arrival) => {
            const corrected =
              arrival.corrected_arrival &&
              correctionIsMeaningful(arrival.correction_seconds)
                ? arrival.corrected_arrival
                : null;
            const why = explainCorrection(
              arrival.correction_seconds,
              arrival.correction_basis,
              arrival.correction_sample,
            );
            return (
              <li key={`${arrival.trip_id}-${arrival.stop_sequence}`}>
                <div className="arrival-top">
                  <span
                    className={`route-badge${isTrolley(arrival.route_type) ? ' trolley' : ''}`}
                  >
                    {arrival.route_short_name ?? arrival.route_id ?? '?'}
                  </span>
                  <span className="headsign">
                    {arrival.headsign ?? 'Destination unknown'}
                  </span>
                  <span className="eta-main">
                    {formatWait(corrected ?? arrival.mts_arrival, now)}
                  </span>
                </div>
                <div className="arrival-detail">
                  <span>
                    MTS says {formatWait(arrival.mts_arrival, now)}
                    <span className="clock">
                      {' '}
                      ({formatArrivalClock(arrival.mts_arrival, !settings.clock24)})
                    </span>
                  </span>
                  {corrected ? (
                    <span className="ours">
                      ours {formatWait(corrected, now)}
                      <span className="clock">
                        {' '}
                        ({formatArrivalClock(corrected, !settings.clock24)})
                      </span>
                    </span>
                  ) : (
                    <span className="ours muted">no correction, not enough history</span>
                  )}
                </div>
                <button
                  className="ride"
                  onClick={() =>
                    onRide({
                      tripId: arrival.trip_id,
                      stopSequence: arrival.stop_sequence,
                    })
                  }
                >
                  Ride along
                </button>
                {why ? (
                  <button className="why" onClick={onShowEvidence}>
                    {why} · see how we measured that
                  </button>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}

      <p className="sheet-foot">
        Our estimate adjusts the live MTS prediction by the error we have measured at this
        stop. It is a statistical correction from recorded history, not a live model.
      </p>
    </div>
  );
}
