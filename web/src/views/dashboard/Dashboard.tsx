import { hashFor, type View } from '../../lib/view';
import { useSettings } from '../../settings/SettingsContext';
import { isModified, weakenedBy } from '../../settings/settings';
import { Model } from './Model';
import { Overview } from './Overview';
import { Routes } from './Routes';
import './dashboard.css';

export type Page = 'overview' | 'routes' | 'model';

const PAGES: readonly [Page, string][] = [
  ['overview', 'Overview'],
  ['routes', 'Routes'],
  ['model', 'Model'],
];
const RIDE: readonly [View, string][] = [
  ['map', 'Live map'],
  ['drive', 'Drive'],
];

/** The evidence behind the estimates on the map, laid out as a dashboard. */
export function Dashboard({
  page,
  theme,
  onToggleTheme,
  onOpenSettings,
}: {
  page: Page;
  theme: 'light' | 'dark';
  onToggleTheme: () => void;
  onOpenSettings: () => void;
}) {
  const { settings } = useSettings();
  const weakened = weakenedBy(settings);
  const link = ([view, label]: readonly [View, string]) => (
    <a key={view} href={hashFor(view)} aria-current={view === page ? 'page' : undefined}>
      {label}
    </a>
  );

  return (
    <div className="dash">
      <nav className="dash-nav" aria-label="Main">
        <div className="dash-brand">
          <span aria-hidden="true" />
          OnTime SD
        </div>
        {PAGES.map(link)}
        <div className="dash-section">Ride</div>
        {RIDE.map(link)}
        <div className="dash-section">View</div>
        <button onClick={onToggleTheme}>{theme === 'dark' ? 'Light' : 'Dark'} theme</button>
        <button onClick={onOpenSettings}>Settings</button>
      </nav>
      {/* Keyed so each page starts at the top. */}
      <main className="dash-main" key={page}>
        <div className="dash-content">
          {isModified(settings) ? (
            <p className="dash-warn" role="status">
              Settings differ from the project defaults
              {weakened.length > 0 ? `: ${weakened.join('; ')}` : ''}. Live figures follow
              them; the backtest does not.
            </p>
          ) : null}
          {page === 'overview' ? <Overview /> : page === 'routes' ? <Routes /> : <Model />}
        </div>
      </main>
    </div>
  );
}
