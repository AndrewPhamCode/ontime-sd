import { useMemo, useState } from 'react';
import { api, type DistributionBucket } from '../../api/client';
import { HEADLINE, PERIOD } from '../../content/backtest';
import { MISS_BANDS, missShares } from '../../lib/accuracy';
import { formatCount } from '../../lib/format';
import { useApi } from '../../lib/useApi';
import { useParams } from '../../settings/useParams';
import { Box, Choices, Metric, Status } from './ui';

const W = 900;
const H = 260;
const x = (minutes: number) => 40 + ((minutes - 1) / 19) * (W - 80);
const y = (seconds: number) => H - 30 - (seconds / 140) * (H - 50);
const points = (key: 'mts' | 'ours') =>
  HEADLINE.map((row) => `${x(row.horizon)},${y(row[key])}`).join(' ');

function LeadTimeChart({ horizon }: { horizon: number }) {
  const at = HEADLINE.find((row) => row.horizon === horizon)!;
  return (
    <svg
      className="dash-chart"
      viewBox={`0 0 ${W} ${H}`}
      role="img"
      aria-label="Average miss by lead time. OnTime SD is below MTS at every point."
    >
      {[0, 35, 70, 105, 140].map((tick) => (
        <g key={tick}>
          <line className="grid" x1={40} x2={W - 40} y1={y(tick)} y2={y(tick)} />
          <text x={0} y={y(tick) + 4}>
            {tick}s
          </text>
        </g>
      ))}
      <polygon
        className="area"
        points={`${points('ours')} ${x(20)},${y(0)} ${x(1)},${y(0)}`}
      />
      <line className="cursor" x1={x(horizon)} x2={x(horizon)} y1={y(140)} y2={y(0)} />
      <polyline className="line mts" points={points('mts')} />
      <polyline className="line ours" points={points('ours')} />
      <circle className="dot mts" cx={x(horizon)} cy={y(at.mts)} r={5} />
      <circle className="dot ours" cx={x(horizon)} cy={y(at.ours)} r={5} />
      {HEADLINE.map((row) => (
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
      sub={`${horizon} min out, latest scored week. MTS as published, each side as a share of its own predictions.`}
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

export function Overview() {
  const [horizon, setHorizon] = useState(20);
  const at = HEADLINE.find((row) => row.horizon === horizon)!;

  return (
    <>
      <header className="dash-head">
        <h1>Prediction accuracy</h1>
        <span>{PERIOD} · backtest</span>
      </header>
      <Choices
        label="Lead time"
        options={HEADLINE.map((row) => ({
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
          badge={`${at.lowerPct}% lower`}
          note={`MTS: ${at.mts.toFixed(1)}s`}
        />
        <Metric
          label="Worst 10% miss"
          value={`${at.oursP90}s`}
          badge={`${Math.round(100 * (1 - at.oursP90 / at.mtsP90))}% lower`}
          note={`MTS: ${at.mtsP90}s`}
        />
        <Metric
          label="Closer than MTS by"
          value={`${(at.mts - at.ours).toFixed(1)}s`}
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
          <LeadTimeChart horizon={horizon} />
        </div>
      </Box>
      <div className="dash-row">
        <Misses horizon={horizon} />
        <Box title="Every lead time" sub={`${PERIOD}, both sides corrected the same way.`}>
          <table className="dash-table">
            <thead>
              <tr>
                <th>Lead time</th>
                <th>MTS</th>
                <th>Ours</th>
                <th>Lower by</th>
              </tr>
            </thead>
            <tbody>
              {HEADLINE.map((row) => (
                <tr key={row.horizon}>
                  <td>{row.horizon} min</td>
                  <td>{row.mts.toFixed(1)}s</td>
                  <td>
                    <b>{row.ours.toFixed(1)}s</b>
                  </td>
                  <td>
                    <span className="dash-badge">{row.lowerPct}%</span>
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
