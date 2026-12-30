import { useMemo, useState } from 'react';
import { api, type DistributionBucket, type Headline } from '../../api/client';
import { MISS_BANDS, leadTimes, missShares, type LeadTime } from '../../lib/accuracy';
import { formatCount } from '../../lib/format';
import { useApi } from '../../lib/useApi';
import { useParams } from '../../settings/useParams';
import { Box, Choices, Metric, Status } from './ui';

const W = 900;
const H = 260;
const x = (minutes: number) => 40 + ((minutes - 1) / 19) * (W - 80);

function LeadTimeChart({ rows, at }: { rows: LeadTime[]; at: LeadTime }) {
  // Four equal steps, rounded up to a multiple of 35 s, starting at zero.
  const top = 140 * Math.max(1, Math.ceil(Math.max(...rows.map((r) => r.mts)) / 140));
  const y = (seconds: number) => H - 30 - (seconds / top) * (H - 50);
  const points = (key: 'mts' | 'ours') =>
    rows.map((row) => `${x(row.horizon)},${y(row[key])}`).join(' ');

  return (
    <svg
      className="dash-chart"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label="Average miss by lead time, OnTime SD against MTS."
    >
      {[0, 1, 2, 3, 4].map((step) => (
        <g key={step}>
          <line
            className="grid"
            x1={40}
            x2={W - 40}
            y1={y((step * top) / 4)}
            y2={y((step * top) / 4)}
          />
          <text x={0} y={y((step * top) / 4) + 4}>
            {(step * top) / 4}s
          </text>
        </g>
      ))}
      <polygon
        className="area"
        points={`${points('ours')} ${x(20)},${y(0)} ${x(1)},${y(0)}`}
      />
      <line
        className="cursor"
        x1={x(at.horizon)}
        x2={x(at.horizon)}
        y1={y(top)}
        y2={y(0)}
      />
      <polyline className="line mts" points={points('mts')} />
      <polyline className="line ours" points={points('ours')} />
      <circle className="dot mts" cx={x(at.horizon)} cy={y(at.mts)} r={5} />
      <circle className="dot ours" cx={x(at.horizon)} cy={y(at.ours)} r={5} />
      {rows.map((row) => (
        <text key={row.horizon} x={x(row.horizon)} y={H - 8} textAnchor="middle">
          {row.horizon} min
        </text>
      ))}
    </svg>
  );
}

/** Live data from the latest weekly run, unlike the rest of the page. */
function Misses({ horizon }: { horizon: number }) {
  const base = useParams();
  const params = useMemo(() => ({ ...base, horizon }), [base, horizon]);
  const { data, error, loading } = useApi<DistributionBucket[]>(
    () => api.distribution(params),
    [params],
  );
  const ours = missShares(data ?? [], 'lgbm');
  const mts = missShares(data ?? [], 'mts');
  const tallest = Math.max(...ours, ...mts, 1);

  return (
    <Box
      title="How big are the misses?"
      sub={`${horizon} min out. Share of the same arrivals, scored both ways.`}
    >
      {data && data.length > 0 ? (
        <div className="dash-histogram">
          {MISS_BANDS.map((band, i) => (
            <div key={band}>
              <div className="bars">
                <span
                  className="ours"
                  style={{ height: `${(100 * ours[i]!) / tallest}%` }}
                />
                <span className="mts" style={{ height: `${(100 * mts[i]!) / tallest}%` }} />
              </div>
              <div className="band">{band} min</div>
              <b>{ours[i]!.toFixed(1)}%</b>
              <div className="dash-note">{mts[i]!.toFixed(1)}%</div>
            </div>
          ))}
        </div>
      ) : (
        <Status loading={loading} error={error} />
      )}
    </Box>
  );
}

/** "14% lower", or "3% higher" on a week we lose. */
function lower(mts: number, ours: number): string {
  const pct = Math.round(100 * (1 - ours / mts));
  return `${Math.abs(pct)}% ${pct >= 0 ? 'lower' : 'higher'}`;
}

export function Overview() {
  const [horizon, setHorizon] = useState(20);
  const params = useParams();
  const { data, error, loading } = useApi<Headline>(() => api.headline(params), [params]);
  const rows = leadTimes(data?.rows ?? []);
  const at = rows.find((row) => row.horizon === horizon);
  if (!data || !at) return <Status loading={loading} error={error} />;
  const period = `${data.window.test_from} to ${data.window.test_to}`;

  return (
    <>
      <header className="dash-head">
        <h1>Prediction accuracy</h1>
        <span>{period} · latest weekly test</span>
      </header>
      <Choices
        label="Lead time"
        options={rows.map((row) => ({
          value: row.horizon,
          label: `${row.horizon} min`,
        }))}
        value={horizon}
        onChange={setHorizon}
      />
      <p className="dash-note">
        Miss = how far the predicted arrival was from the real one.
      </p>
      <div className="dash-row">
        <Metric
          label="Average miss"
          value={`${at.ours.toFixed(1)}s`}
          badge={lower(at.mts, at.ours)}
          worse={at.ours > at.mts}
          note={`MTS: ${at.mts.toFixed(1)}s`}
        />
        <Metric
          label="Worst 10% miss"
          value={`${Math.round(at.oursP90)}s`}
          badge={lower(at.mtsP90, at.oursP90)}
          worse={at.oursP90 > at.mtsP90}
          note={`MTS: ${Math.round(at.mtsP90)}s`}
        />
        <Metric
          label={at.mts >= at.ours ? 'Closer than MTS by' : 'Further off than MTS by'}
          value={`${Math.abs(at.mts - at.ours).toFixed(1)}s`}
          note="on average, per arrival"
        />
        <Metric
          label="Arrivals scored"
          value={formatCount(at.arrivals)}
          note="same rows for both sides"
        />
      </div>
      <Box
        title="Average miss by lead time"
        sub="How far ahead of the arrival the prediction was made. Lower is better."
      >
        <div className="dash-pad">
          <div className="dash-legend">
            <span className="ours">OnTime SD {at.ours.toFixed(1)}s</span>
            <span className="mts">MTS {at.mts.toFixed(1)}s</span>
          </div>
          <LeadTimeChart rows={rows} at={at} />
        </div>
      </Box>
      <div className="dash-row">
        <Misses horizon={horizon} />
        <Box
          title="Every lead time"
          sub="Neither side may predict an arrival before the moment it predicted."
        >
          <table className="dash-table">
            <thead>
              <tr>
                <th>Lead time</th>
                <th>MTS</th>
                <th>Ours</th>
                <th>Ours is</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.horizon}>
                  <td>{row.horizon} min</td>
                  <td>{row.mts.toFixed(1)}s</td>
                  <td>
                    <b>{row.ours.toFixed(1)}s</b>
                  </td>
                  <td>
                    <span
                      className={row.ours <= row.mts ? 'dash-badge' : 'dash-badge worse'}
                    >
                      {lower(row.mts, row.ours)}
                    </span>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Box>
      </div>
    </>
  );
}
