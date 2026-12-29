import { useEffect, useState } from 'react';
import { api, type StopUpcoming } from '../api/client';
import {
  BASIS_LABEL,
  explainCorrection,
  formatArrivalClock,
  formatWait,
  isTrolley,
  ourEstimate,
} from '../lib/eta';
import { useSettings } from '../settings/SettingsContext';
import { useParams } from '../settings/useParams';
import { weakenedBy } from '../settings/settings';
import type { Ride } from '../views/LiveDrive';

/** Live arrivals at a stop: what MTS says, and what we think it really means.
 *
 *  Ours is one of two things, and each arrival is labelled with which:
 *  - the live model, predicting from the bus's newest GPS position (ADR-0069);
 *  - MTS's prediction adjusted by the bias measured for this stop and route, a
 *    statistical correction that the panel never calls a model.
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
          Tap a pin to see what is coming. We show the official MTS estimate and our own:
          from our model where it is running on the bus, otherwise MTS's corrected by how
          wrong it has actually been at that stop.
        </p>
      </div>
    );
  }

  if (loading && !data) return <div className="sheet-empty">Loading arrivals…</div>;
  if (error) return <div className="sheet-empty">Could not load arrivals: {error}</div>;
  if (!data) return null;

  const now = new Date();
  void tick;
  const anyModel = data.arrivals.some((arrival) => ourEstimate(arrival)?.basis === 'gps');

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
            const ours = ourEstimate(arrival);
            const why =
              ours?.basis === 'gps'
                ? "From this bus's latest GPS position, updated every 30 s"
                : explainCorrection(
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
                    {formatWait(ours?.time ?? arrival.mts_arrival, now)}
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
                  {ours ? (
                    <span className={`ours ${ours.basis}`}>
                      ours {formatWait(ours.time, now)}
                      <span className="clock">
                        {' '}
                        ({formatArrivalClock(ours.time, !settings.clock24)})
                      </span>
                      <span className="basis-tag">{BASIS_LABEL[ours.basis]}</span>
                    </span>
                  ) : arrival.our_basis === 'corrected' ? (
                    <span className="ours muted">ours matches MTS here</span>
                  ) : (
                    <span className="ours muted">
                      no estimate of ours, not enough history
                    </span>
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
        {anyModel
          ? "Times marked live model come from our model, run on each bus's latest GPS position. Times marked MTS, corrected are MTS's prediction moved by the error we have measured at this stop: a correction from recorded history, not a model."
          : 'Our estimate adjusts the live MTS prediction by the error we have measured at this stop. It is a statistical correction from recorded history, not a live model.'}
      </p>
    </div>
  );
}
