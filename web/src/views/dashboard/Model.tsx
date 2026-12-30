import { useState } from 'react';
import { api, type DataQuality, type ModelRun } from '../../api/client';
import { CHANGELOG, GPS_MODEL, PERIOD, PIPELINE } from '../../content/backtest';
import { formatCount } from '../../lib/format';
import { useApi } from '../../lib/useApi';
import { useParams } from '../../settings/useParams';
import { Box, Choices, Status } from './ui';

function Coverage() {
  const params = useParams();
  const { data, error, loading } = useApi<DataQuality>(
    () => api.dataQuality(params),
    [params],
  );

  return (
    <Box
      title="Collection coverage"
      sub="Share of each day recorded, oldest first. Red is under 85%. Hover for the day."
    >
      {data ? (
        <div className="dash-pad">
          <div className="dash-coverage">
            {data.coverage.map((day) => {
              const pct = day.coverage_pct ?? null;
              return (
                <span
                  key={day.day}
                  className={pct !== null && pct >= 85 ? undefined : 'low'}
                  style={{ height: `${Math.max(pct ?? 0, 4)}%` }}
                  title={`${day.day}: ${pct === null ? 'not measurable' : `${pct.toFixed(0)}%`}`}
                />
              );
            })}
          </div>
          <ul className="dash-caveats">
            {data.caveats.map((caveat) => (
              <li key={caveat}>{caveat}</li>
            ))}
          </ul>
        </div>
      ) : (
        <Status loading={loading} error={error} />
      )}
    </Box>
  );
}

export function Model() {
  const [stage, setStage] = useState<string>(PIPELINE[0].stage);
  const step = PIPELINE.find((s) => s.stage === stage)!;
  const { data: run } = useApi<ModelRun | null>(() => api.modelRun());

  return (
    <>
      <header className="dash-head">
        <h1>Model</h1>
        <span>LightGBM · retrained weekly</span>
      </header>
      <Box title="Pipeline" sub="From a GPS ping to an arrival time. Select a stage.">
        <div className="dash-pad">
          <Choices
            label="Pipeline stage"
            options={PIPELINE.map((s) => ({ value: s.stage as string, label: s.stage }))}
            value={stage}
            onChange={setStage}
          />
          <div className="dash-detail">
            <b>{step.title}</b>
            <div>{step.body}</div>
          </div>
        </div>
      </Box>
      <div className="dash-row">
        <Box title="What drives the headline model" sub="Share of model gain">
          <div className="dash-pad">
            {[
              ['Travel time of the segments ahead', 90],
              ['All other inputs combined', 10],
            ].map(([label, pct]) => (
              <div className="dash-bar" key={label}>
                <span>{label}</span>
                <div>
                  <i style={{ width: `${pct}%` }} />
                </div>
                <b>{pct}%</b>
              </div>
            ))}
            {run ? (
              <p className="dash-note">
                Latest run trained on {formatCount(run.train_rows)} rows from{' '}
                {run.train_from} to {run.train_to}, tested {run.test_from} to {run.test_to}.
              </p>
            ) : null}
          </div>
        </Box>
        <Box
          title="GPS model, serving live"
          sub={`Backtest ${PERIOD}. Live accuracy is not measured yet.`}
        >
          <table className="dash-table">
            <thead>
              <tr>
                <th>Lead time</th>
                <th>Headline model</th>
                <th>GPS model</th>
              </tr>
            </thead>
            <tbody>
              {GPS_MODEL.map((row) => (
                <tr key={row.horizon}>
                  <td>{row.horizon} min</td>
                  <td>{row.headline.toFixed(1)}s</td>
                  <td>
                    <b>{row.gps.toFixed(1)}s</b>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Box>
      </div>
      <Box title="Changelog" sub="Including the mistakes">
        <table className="dash-table dash-log">
          <thead>
            <tr>
              <th>When</th>
              <th>Change</th>
              <th>Effect</th>
            </tr>
          </thead>
          <tbody>
            {CHANGELOG.map((entry) => (
              <tr key={entry.when}>
                <td>{entry.when}</td>
                <td>{entry.change}</td>
                <td className={entry.good ? 'good' : 'bad'}>{entry.effect}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Box>
      <Coverage />
    </>
  );
}
