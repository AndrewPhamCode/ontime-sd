import type { ReactNode } from 'react';

export function Box({
  title,
  sub,
  children,
}: {
  title: string;
  sub?: string;
  children: ReactNode;
}) {
  return (
    <section className="dash-box">
      <header>
        <h2>{title}</h2>
        {sub ? <p>{sub}</p> : null}
      </header>
      {children}
    </section>
  );
}

export function Metric({
  label,
  value,
  badge,
  note,
  worse,
}: {
  label: string;
  value: ReactNode;
  badge?: string;
  worse?: boolean;
  note: string;
}) {
  return (
    <div className="dash-box dash-metric">
      <div className="dash-label">{label}</div>
      <div>
        <span className="dash-value">{value}</span>
        {badge ? (
          <span className={worse ? 'dash-badge worse' : 'dash-badge'}>{badge}</span>
        ) : null}
      </div>
      <div className="dash-note">{note}</div>
    </div>
  );
}

export function Choices<T extends string | number>({
  label,
  options,
  value,
  onChange,
}: {
  label: string;
  options: readonly { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="dash-choices" role="group" aria-label={label}>
      {options.map((option) => (
        <button
          key={option.value}
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

/** Loading, failure and emptiness, the same everywhere. */
export function Status({ loading, error }: { loading: boolean; error: string | null }) {
  if (loading) return <div className="dash-skeleton" role="status" aria-label="Loading" />;
  return (
    <p className="dash-empty">{error ? `Could not load: ${error}` : 'No data yet.'}</p>
  );
}
