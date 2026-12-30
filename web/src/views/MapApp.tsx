import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  api,
  type Place,
  type Stop,
  type StopSearchResult,
  type TripOption,
} from '../api/client';
import { useApi } from '../lib/useApi';
import { useVehicles } from '../lib/useVehicles';
import type { Ride } from './LiveDrive';
import { GlassButton, Icons, MapMenu, type MenuItem } from '../map/MapControls';
import {
  MapView,
  PLACES,
  type MapHandle,
  type MapMarker,
  type MapPlace,
  type MapTheme,
} from '../map/MapView';
import { Panel, type Snap } from '../panels/Panel';
import { useSettings } from '../settings/SettingsContext';
import { PLACE_KEYS } from '../settings/settings';
import { StopArrivals } from '../panels/StopArrivals';
import { StopSearch } from '../panels/StopSearch';
import { TripPlanner, type PickTarget } from '../panels/TripPlanner';

type Tab = 'arrivals' | 'plan';

interface Props {
  theme: MapTheme;
  onToggleTheme: () => void;
  onShowEvidence: () => void;
  onShowDrive: () => void;
  onRide: (ride: Ride) => void;
  onOpenSettings: () => void;
  /** Any setting moved off the project default, so the map says so. */
  modified: boolean;
}

/** The app. A full-bleed map with Apple Maps style floating controls: a search
 *  card (a bottom sheet on a phone), round buttons, and a tilt toggle that turns
 *  on the 3D buses. */
export function MapApp({
  theme,
  onToggleTheme,
  onShowEvidence,
  onShowDrive,
  onRide,
  onOpenSettings,
  modified,
}: Props) {
  const { settings, set } = useSettings();
  // The place buttons and the settings default are the same control, so the map
  // opens where the setting says and the buttons move the setting.
  const place: MapPlace = PLACES[settings.place] ?? PLACES['ucsd']!;
  const [flyTo, setFlyTo] = useState<{ center: [number, number]; zoom: number } | null>(
    null,
  );
  const [selected, setSelected] = useState<string | null>(null);
  const [tab, setTab] = useState<Tab>('arrivals');
  const [snap, setSnap] = useState<Snap>('peek');
  const [pitched, setPitched] = useState(false);
  const [here, setHere] = useState<[number, number] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const mapHandle = useRef<MapHandle | null>(null);

  // Trip state lives here rather than in the planner because the map sets it too:
  // a tap in pick mode is a start or a destination.
  const [from, setFrom] = useState<Place | null>(null);
  const [to, setTo] = useState<Place | null>(null);
  const [pick, setPick] = useState<PickTarget | null>(null);
  const [chosen, setChosen] = useState<TripOption | null>(null);

  const stops = useApi<Stop[]>(() => api.stops());
  const vehicles = useVehicles(settings.showVehicles ? settings.refreshMs : 0);

  // A stop tapped while planning is still a request to see that stop's arrivals.
  const onSelect = useCallback((stopId: string) => {
    setSelected(stopId);
    setTab('arrivals');
    setSnap('half');
  }, []);
  const onPick = useCallback((stop: StopSearchResult) => {
    setSelected(stop.stop_id);
    setTab('arrivals');
    setSnap('half');
    setFlyTo({ center: [stop.lon, stop.lat], zoom: 15.5 });
  }, []);

  const locate = useCallback(() => {
    if (!navigator.geolocation) {
      setNotice('Location is not available in this browser.');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      (position) => {
        const point: [number, number] = [
          position.coords.longitude,
          position.coords.latitude,
        ];
        setHere(point);
        setFlyTo({ center: point, zoom: 15.5 });
      },
      () => setNotice('Could not get your location. Check the browser permission.'),
      { timeout: 8000 },
    );
  }, []);
  // A notice is a passing message, not state to manage: it clears itself.
  useAutoClear(notice, () => setNotice(null));

  const planning = tab === 'plan';
  const onMapClick = useMemo(() => {
    if (!planning || !pick) return null;
    return ([lon, lat]: [number, number]) => {
      const place = { lat, lon, label: 'Point on the map' };
      if (pick === 'from') setFrom(place);
      else setTo(place);
      setPick(null);
    };
  }, [planning, pick]);

  const markers = useMemo<MapMarker[]>(() => {
    if (!planning) return [];
    const out: MapMarker[] = [];
    if (from)
      out.push({
        kind: 'from',
        lon: from.lon,
        lat: from.lat,
        title: `Start: ${from.label}`,
      });
    if (to)
      out.push({ kind: 'to', lon: to.lon, lat: to.lat, title: `Destination: ${to.label}` });
    if (chosen) {
      out.push({
        kind: 'board',
        lon: chosen.board.lon,
        lat: chosen.board.lat,
        title: `Board at ${chosen.board.stop_name ?? chosen.board.stop_id}`,
      });
      out.push({
        kind: 'alight',
        lon: chosen.alight.lon,
        lat: chosen.alight.lat,
        title: `Get off at ${chosen.alight.stop_name ?? chosen.alight.stop_id}`,
      });
    }
    return out;
  }, [planning, from, to, chosen]);

  const menu: MenuItem[] = [
    {
      key: 'map',
      label: 'Map',
      icon: Icons.locate,
      onSelect: () => undefined,
      current: true,
    },
    { key: 'drive', label: 'Drive a trip', icon: Icons.steering, onSelect: onShowDrive },
    {
      key: 'accuracy',
      label: 'How accurate is this?',
      icon: Icons.chart,
      onSelect: onShowEvidence,
    },
    {
      key: 'theme',
      label: theme === 'dark' ? 'Light appearance' : 'Dark appearance',
      icon: theme === 'dark' ? Icons.sun : Icons.moon,
      onSelect: onToggleTheme,
    },
    {
      key: 'settings',
      label: 'Settings',
      icon: Icons.gear,
      onSelect: onOpenSettings,
      badge: modified,
    },
  ];

  return (
    <div className="map-stage">
      <MapView
        ref={mapHandle}
        stops={stops.data ?? []}
        vehicles={vehicles.vehicles}
        selected={selected}
        onSelect={onSelect}
        place={place}
        flyTo={flyTo}
        showVehicles={settings.showVehicles}
        showStopLabels={settings.showStopLabels}
        onMapClick={onMapClick}
        markers={markers}
        theme={theme}
        pitched={pitched}
        userLocation={here}
      />

      <Panel
        snap={snap}
        onSnap={setSnap}
        header={
          // Focusing the search on a phone opens the sheet fully, so the results
          // list has room instead of hanging off the bottom of the screen.
          <div onFocusCapture={() => setSnap('full')}>
            <StopSearch onPick={onPick} placeholder="Search stops" />
            <div className="chips" role="group" aria-label="Jump to">
              {PLACE_KEYS.map((key) => (
                <button
                  key={key}
                  className={place.label === PLACES[key]!.label ? 'chip on' : 'chip'}
                  onClick={() => set('place', key)}
                >
                  {PLACES[key]!.label}
                </button>
              ))}
            </div>
          </div>
        }
      >
        <div className="segmented" role="tablist">
          {(
            [
              ['arrivals', 'Stop arrivals'],
              ['plan', 'Plan a trip'],
            ] as const
          ).map(([key, label]) => (
            <button
              key={key}
              role="tab"
              aria-selected={tab === key}
              className={tab === key ? 'active' : undefined}
              onClick={() => {
                setTab(key);
                setPick(null);
                if (snap === 'peek') setSnap('half');
              }}
            >
              {label}
            </button>
          ))}
        </div>
        {planning ? (
          <TripPlanner
            from={from}
            to={to}
            pick={pick}
            onPick={setPick}
            onFrom={setFrom}
            onTo={setTo}
            chosen={chosen}
            onChosen={setChosen}
          />
        ) : (
          <StopArrivals
            stopId={selected}
            onShowEvidence={onShowEvidence}
            onRide={onRide}
            onClose={() => {
              setSelected(null);
              setSnap('peek');
            }}
          />
        )}
      </Panel>

      <div className="map-controls">
        <button className="drive-cta" onClick={onShowDrive}>
          {Icons.steering}
          Drive a trip
        </button>
        <button className="drive-cta accuracy-cta" onClick={onShowEvidence}>
          {Icons.chart}
          Accuracy
        </button>
        <MapMenu items={menu} modified={modified} />
        <div className="glass-group">
          <GlassButton
            label={pitched ? 'Flat map' : '3D view'}
            pressed={pitched}
            onClick={() => setPitched((value) => !value)}
          >
            {Icons.cube}
          </GlassButton>
          <GlassButton label="Show my location" onClick={locate}>
            {Icons.locate}
          </GlassButton>
        </div>
      </div>

      <div className="zoom-controls glass-group">
        <GlassButton label="Zoom in" onClick={() => mapHandle.current?.zoomIn()}>
          {Icons.plus}
        </GlassButton>
        <GlassButton label="Zoom out" onClick={() => mapHandle.current?.zoomOut()}>
          {Icons.minus}
        </GlassButton>
      </div>

      <div className="map-status">
        {modified ? (
          <button className="status-pill warn" onClick={onOpenSettings}>
            Settings changed from the project defaults
          </button>
        ) : null}
        <span className="status-pill" role="status">
          {settings.showVehicles
            ? `${vehicles.vehicles.length} vehicles live`
            : 'Vehicles hidden'}
          {settings.refreshMs === 0 && settings.showVehicles ? ' · not refreshing' : ''}
          {vehicles.error ? ' · feed unavailable' : ''}
        </span>
        {notice ? (
          <span className="status-pill" role="alert">
            {notice}
          </span>
        ) : null}
      </div>
    </div>
  );
}

/** Run `clear` a few seconds after `value` becomes non-null. */
function useAutoClear(value: string | null, clear: () => void) {
  useEffect(() => {
    if (value === null) return;
    const timer = setTimeout(clear, 4000);
    return () => clearTimeout(timer);
  }, [value, clear]);
}
