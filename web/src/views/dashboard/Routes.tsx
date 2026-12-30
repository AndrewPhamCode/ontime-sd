import { useMemo, useState } from 'react';
import { api, type RouteComparison } from '../../api/client';
import { HORIZONS, formatCount } from '../../lib/format';
import { selectRoutes, type RouteSort } from '../../lib/accuracy';
import { useApi } from '../../lib/useApi';
import { useParams } from '../../settings/useParams';
import { Box, Choices, Metric, Status } from './ui';

const SORTS = [
  { value: 'busiest', label: 'Busiest' },
  { value: 'wins', label: 'Biggest wins' },
  { value: 'losses', label: 'Biggest losses' },
] as const;

export function Routes() {
  const base = useParams();
  const [horizon, setHorizon] = useState(base.horizon);
  const [sort, setSort] = useState<RouteSort>('busiest');
  const [query, setQuery] = useState('');
  const params = useMemo(() => ({ ...base, horizon }), [base, horizon]);
  const { data, error, loading } = useApi<RouteComparison[]>(
    () => api.routes(params),
    [params],
  );

  const all = selectRoutes(data ?? [], '', sort);
  const rows = selectRoutes(data ?? [], query, sort);
  const ahead = all.filter((r) => (r.improvement_seconds ?? 0) > 0).length;

  return (
    <>
      <header className="dash-head">
        <h1>Routes</h1>
        <span>Latest scored week · MTS as published</span>
      </header>
      <div className="dash-filters">
        <input
          type="search"
          aria-label="Search routes"
          placeholder="Search routes"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
        <Choices label="Sort" options={SORTS} value={sort} onChange={setSort} />
        <Choices
          label="Lead time"
          options={HORIZONS.map((h) => ({ value: h as number, label: `${h} min` }))}
          value={horizon}
          onChange={setHorizon}
        />
      </div>
      {data && data.length > 0 ? (
        <>
          <div className="dash-row">
            <Metric
              label="Routes compared"
              value={all.length}
              note={`${horizon} min out`}
            />
            <Metric label="We are ahead on" value={ahead} note={`${horizon} min out`} />
            <Metric
              label="We are not ahead on"
              value={all.length - ahead}
              note={`${horizon} min out`}
            />
          </div>
          <Box title="By route" sub="Average miss in seconds. Green means we are closer.">
            <div className="dash-scroll">
              <table className="dash-table">
                <thead>
                  <tr>
                    <th>Route</th>
                    <th>Arrivals</th>
                    <th>MTS</th>
                    <th>Ours</th>
                    <th>Closer by</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((route) => {
                    const gain = Math.round(route.improvement_seconds ?? 0);
                    return (
                      <tr key={route.route_id}>
                        <td>
                          <b>{route.route_id}</b> <span>{route.route_name}</span>
                        </td>
                        <td>{formatCount(route.n)}</td>
                        <td>{Math.round(route.mts_mae_seconds)}s</td>
                        <td>
                          <b>{Math.round(route.model_mae_seconds!)}s</b>
                        </td>
                        <td className={gain > 0 ? 'good' : 'bad'}>
                          {gain > 0 ? '+' : ''}
                          {gain}s
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              {rows.length === 0 ? <p className="dash-empty">No route matches.</p> : null}
            </div>
          </Box>
        </>
      ) : (
        <Status loading={loading} error={error} />
      )}
    </>
  );
}
