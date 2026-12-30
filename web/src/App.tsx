import { useEffect, useState } from 'react';
import { Dashboard } from './views/dashboard/Dashboard';
import { Drive } from './views/Drive';
import { LiveDrive, type Ride } from './views/LiveDrive';
import { MapApp } from './views/MapApp';
import { SettingsProvider, useSettings } from './settings/SettingsContext';
import { SettingsPanel } from './settings/SettingsPanel';
import { isModified } from './settings/settings';
import { hashFor, viewFromHash, type View } from './lib/view';

type Theme = 'light' | 'dark';

function useTheme(): [Theme, () => void] {
  const [theme, setTheme] = useState<Theme>(() =>
    window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light',
  );
  useEffect(() => {
    document.documentElement.dataset['theme'] = theme;
  }, [theme]);
  return [theme, () => setTheme((current) => (current === 'dark' ? 'light' : 'dark'))];
}

export function App() {
  return (
    <SettingsProvider>
      <Shell />
    </SettingsProvider>
  );
}

/** The current screen lives in the URL hash, so back and shared links work. */
function useView(): [View, (view: View) => void] {
  const [view, setView] = useState<View>(() => viewFromHash(window.location.hash));
  useEffect(() => {
    const onChange = () => setView(viewFromHash(window.location.hash));
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
  }, []);
  return [view, (next) => (window.location.hash = hashFor(next))];
}

function Shell() {
  const [tab, setTab] = useView();
  const [theme, toggleTheme] = useTheme();
  const [ride, setRide] = useState<Ride | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const { settings } = useSettings();
  // A screenshot of a configured app should not be mistakable for a screenshot
  // of the project's actual result, so a moved setting is visible in the bar.
  const modified = isModified(settings);

  return (
    <div className="app">
      {tab !== 'drive' ? null : (
        <nav className="appbar">
          <div className="brand">
            <span className="brand-mark" aria-hidden="true" />
            <strong>OnTime SD</strong>
            <span className="brand-sub">San Diego transit, with the optimism removed</span>
          </div>
          <div className="appbar-actions">
            <div className="tabs" role="tablist">
              <button
                role="tab"
                aria-selected={false}
                className="tab"
                onClick={() => setTab('map')}
              >
                Map
              </button>
              <button
                role="tab"
                aria-selected={tab === 'drive'}
                className={tab === 'drive' ? 'tab active' : 'tab'}
                onClick={() => {
                  setRide(null);
                  setTab('drive');
                }}
              >
                Drive
              </button>
              <button
                role="tab"
                aria-selected={false}
                className="tab"
                onClick={() => setTab('overview')}
              >
                Accuracy
              </button>
            </div>
            <button className="toggle" onClick={toggleTheme}>
              {theme === 'dark' ? 'Light' : 'Dark'}
            </button>
            <button
              className={modified ? 'toggle modified' : 'toggle'}
              onClick={() => setSettingsOpen(true)}
              aria-label="Settings"
            >
              <span aria-hidden="true">&#9881;</span> Settings
              {modified ? <span className="modified-dot" aria-hidden="true" /> : null}
            </button>
          </div>
        </nav>
      )}

      {modified && tab === 'drive' ? (
        <div className="modified-banner">
          Settings have been changed from the project defaults, so these are not the figures
          the write-up quotes.{' '}
          <button className="linklike" onClick={() => setSettingsOpen(true)}>
            Review or reset them
          </button>
          .
        </div>
      ) : null}

      {tab === 'map' ? (
        <MapApp
          theme={theme}
          onToggleTheme={toggleTheme}
          onShowEvidence={() => setTab('overview')}
          onShowDrive={() => {
            setRide(null);
            setTab('drive');
          }}
          onRide={(next) => {
            setRide(next);
            setTab('drive');
          }}
          onOpenSettings={() => setSettingsOpen(true)}
          modified={modified}
        />
      ) : tab === 'drive' ? (
        ride ? (
          <LiveDrive ride={ride} day={theme === 'light'} onExit={() => setTab('map')} />
        ) : (
          <Drive day={theme === 'light'} />
        )
      ) : (
        <Dashboard
          page={tab}
          theme={theme}
          onToggleTheme={toggleTheme}
          onOpenSettings={() => setSettingsOpen(true)}
        />
      )}

      {settingsOpen ? <SettingsPanel onClose={() => setSettingsOpen(false)} /> : null}
    </div>
  );
}
