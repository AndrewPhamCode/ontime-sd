import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { Stop, Vehicle } from '../api/client';
import { headingBetween, isTrolley } from '../lib/eta';
import {
  ICON_BUS,
  ICON_PIN,
  ICON_PIN_SELECTED,
  ICON_TROLLEY,
  registerIcons,
} from './icons';
import type { FleetLayer } from './fleetLayer';
import { tuneDark } from './darkTune';
import { FLEET_MIN_ZOOM } from './fleetMath';

export interface MapPlace {
  center: [number, number];
  zoom: number;
  label: string;
}

/** Opens on UCSD and La Jolla Shores: the densest corner of the network that
 *  still fits one screen, with 183 observed stops and 13 routes. */
export const PLACES: Record<string, MapPlace> = {
  ucsd: { center: [-117.238, 32.872], zoom: 13.1, label: 'UCSD & La Jolla' },
  downtown: { center: [-117.1611, 32.7157], zoom: 13.4, label: 'Downtown' },
  all: { center: [-117.14, 32.78], zoom: 10.2, label: 'All San Diego' },
};

/** One basemap per theme. Liberty is the closest free style to Apple Maps: warm
 *  land, green parks, blue water, and extruded buildings when the map tilts.
 *  Swapping either is a one-line change. Positron and Fiord were the other
 *  candidates; Positron is too grey to read as a map and Fiord is too blue. */
export const BASEMAPS = {
  light: 'https://tiles.openfreemap.org/styles/liberty',
  dark: 'https://tiles.openfreemap.org/styles/dark',
} as const;
export type MapTheme = keyof typeof BASEMAPS;
const TILT_DEGREES = 58;
const GLIDE_MS = 2200;
const FRAME_MS = 60;

// Below this, a position change is GPS jitter rather than travel, and rotating
// the icon to match would make stationary buses spin.
const MIN_HEADING_METRES = 12;

/** A trip planner point drawn over the map: the rider's start and destination,
 *  and the stops the chosen ride boards and alights at. */
export interface MapMarker {
  kind: 'from' | 'to' | 'board' | 'alight';
  lon: number;
  lat: number;
  title: string;
}

interface Props {
  stops: readonly Stop[];
  vehicles: readonly Vehicle[];
  selected: string | null;
  onSelect: (stopId: string) => void;
  place: MapPlace;
  flyTo: { center: [number, number]; zoom: number } | null;
  showVehicles: boolean;
  showStopLabels: boolean;
  /** Set only while the trip planner is waiting for a tap. While set, a tap on
   *  the map is a place, including a tap on a stop pin, rather than a stop
   *  selection, so picking a destination never opens a different panel. */
  onMapClick?: ((lngLat: [number, number]) => void) | null;
  markers?: readonly MapMarker[];
  theme: MapTheme;
  /** Tilted 3D view, where buildings extrude and the buses read as buses. */
  pitched: boolean;
  /** The rider's own position, when they have asked for it. */
  userLocation?: [number, number] | null;
}

export interface MapHandle {
  zoomIn: () => void;
  zoomOut: () => void;
}

type Tween = {
  from: [number, number];
  to: [number, number];
  started: number;
  heading: number;
};

const NO_MARKERS: readonly MapMarker[] = [];
type FleetVehicleList = Parameters<FleetLayer['setVehicles']>[0];

/** Space the floating panel takes, so a stop or trip is framed in the part of the
 *  map the rider can actually see rather than centred behind the card. Matches
 *  the CSS: a 380 px card plus margin on a wide screen, a half-height sheet on a
 *  phone. */
function panelPadding(extra = 0): maplibregl.PaddingOptions {
  const narrow = window.matchMedia('(max-width: 720px)').matches;
  return narrow
    ? {
        top: extra,
        right: extra,
        left: extra,
        bottom: Math.round(window.innerHeight * 0.5) + extra,
      }
    : { top: extra, right: extra, bottom: extra, left: 392 + extra };
}

const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const easeOut = (t: number) => 1 - (1 - t) * (1 - t);

function metresBetween(a: readonly [number, number], b: readonly [number, number]): number {
  const dx = (b[0] - a[0]) * 93_675;
  const dy = (b[1] - a[1]) * 111_320;
  return Math.hypot(dx, dy);
}

export const MapView = forwardRef<MapHandle, Props>(function MapView(
  {
    stops,
    vehicles,
    selected,
    onSelect,
    place,
    flyTo,
    showVehicles,
    showStopLabels,
    onMapClick = null,
    markers = NO_MARKERS,
    theme,
    pitched,
    userLocation = null,
  },
  handle,
) {
  const container = useRef<HTMLDivElement | null>(null);
  const map = useRef<maplibregl.Map | null>(null);
  // Counts style loads. Zero means not ready; each theme change loads a new style,
  // which wipes the sources, layers and icons, so every effect that feeds data in
  // depends on this and runs again once the layers are back.
  const [epoch, setEpoch] = useState(0);
  const ready = epoch > 0;
  const fleet = useRef<FleetLayer | null>(null);
  const fleetPending = useRef<FleetVehicleList>([]);
  const themeRef = useRef(theme);
  const me = useRef<maplibregl.Marker | null>(null);

  useImperativeHandle(handle, () => ({
    zoomIn: () => map.current?.zoomIn({ duration: 250 }),
    zoomOut: () => map.current?.zoomOut({ duration: 250 }),
  }));
  const tweens = useRef(new Map<string, Tween>());
  // A ref rather than a dependency of the map effect, so entering pick mode does
  // not tear down and rebuild the map.
  const mapClick = useRef(onMapClick);
  const drawn = useRef<maplibregl.Marker[]>([]);
  const framed = useRef('');

  useEffect(() => {
    mapClick.current = onMapClick;
    const canvas = map.current?.getCanvas();
    if (canvas) canvas.style.cursor = onMapClick ? 'crosshair' : '';
  }, [onMapClick]);

  // Visibility is toggled on the live layers rather than by rebuilding the map,
  // so flipping a switch does not drop the viewport or the icon atlas.
  useEffect(() => {
    const instance = map.current;
    if (!instance || !ready) return;
    instance.setLayoutProperty('vehicles', 'visibility', showVehicles ? 'visible' : 'none');
    instance.setLayoutProperty(
      'stops',
      'text-field',
      showStopLabels ? ['step', ['zoom'], '', 13.5, ['get', 'stop_name']] : '',
    );
  }, [epoch, showVehicles, showStopLabels]);

  useEffect(() => {
    if (!container.current || map.current) return;
    const instance = new maplibregl.Map({
      container: container.current,
      style: BASEMAPS[themeRef.current],
      center: PLACES['ucsd']!.center,
      zoom: PLACES['ucsd']!.zoom,
      attributionControl: false,
    });
    instance.addControl(
      new maplibregl.AttributionControl({ compact: true }),
      'bottom-right',
    );

    let wired = false;

    // Runs for the first style and again for every theme change. A new style
    // replaces the sources, layers and images, so all of them are rebuilt here.
    const install = () => {
      if (themeRef.current === 'dark') tuneDark(instance);
      const styles = getComputedStyle(document.documentElement);
      const token = (name: string, fallback: string) =>
        styles.getPropertyValue(name).trim() || fallback;

      // MapLibre paint properties are WebGL, so they need real colours rather
      // than CSS custom properties. Resolved from the same tokens each time.
      const labelInk = token('--map-label', '#3a3a3c');
      const labelHalo = token('--map-label-halo', '#ffffff');

      registerIcons(instance, {
        stop: token('--map-stop', '#007aff'),
        stopSelected: token('--map-stop-selected', '#ff9500'),
        bus: token('--status-good', '#0ca30c'),
        trolley: token('--series-violet', '#4a3aa7'),
        ring: token('--map-stop-ring', '#ffffff'),
      });

      instance.addSource('stops', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      instance.addLayer({
        id: 'stops',
        type: 'symbol',
        source: 'stops',
        layout: {
          'icon-image': ICON_PIN,
          // The point of a pin sits on the place it marks.
          'icon-anchor': 'center',
          'icon-size': ['interpolate', ['linear'], ['zoom'], 10, 0.55, 14, 0.85, 17, 1],
          'icon-allow-overlap': true,
          // Names appear once the map is at neighbourhood scale. Below that the
          // labels would collide into noise, so pins alone carry the map.
          'text-field': ['step', ['zoom'], '', 13.5, ['get', 'stop_name']],
          'text-font': ['Noto Sans Regular'],
          'text-size': ['interpolate', ['linear'], ['zoom'], 13.5, 10, 17, 12.5],
          'text-offset': [0, 0.9],
          'text-anchor': 'top',
          'text-optional': true,
          'text-max-width': 9,
          // Busier stops win when two labels cannot both fit.
          'symbol-sort-key': ['-', 0, ['get', 'arrivals']],
        },
        paint: {
          'text-color': labelInk,
          'text-halo-color': labelHalo,
          'text-halo-width': 1.6,
        },
      });
      instance.addLayer({
        id: 'stop-selected',
        type: 'symbol',
        source: 'stops',
        filter: ['==', ['get', 'stop_id'], ''],
        layout: {
          'icon-image': ICON_PIN_SELECTED,
          'icon-anchor': 'center',
          'icon-size': ['interpolate', ['linear'], ['zoom'], 10, 0.6, 17, 1.05],
          'icon-allow-overlap': true,
        },
      });

      instance.addSource('vehicles', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      instance.addLayer({
        id: 'vehicles',
        type: 'symbol',
        source: 'vehicles',
        layout: {
          'icon-image': ['case', ['get', 'trolley'], ICON_TROLLEY, ICON_BUS],
          'icon-size': ['interpolate', ['linear'], ['zoom'], 10, 0.5, 14, 0.8, 17, 1],
          'icon-allow-overlap': true,
          'icon-rotate': ['get', 'heading'],
          // The vehicle turns with the road; its route number stays readable.
          'icon-rotation-alignment': 'map',
          'text-rotation-alignment': 'viewport',
          'text-field': ['step', ['zoom'], '', 12, ['get', 'route']],
          'text-font': ['Noto Sans Bold'],
          'text-size': 11,
          // Clear of the 3D model, which is about 36 px long at this size.
          'text-offset': [0, 1.9],
          'text-anchor': 'top',
          'text-allow-overlap': false,
          'text-optional': true,
        },
        paint: {
          // The flat sprite is replaced by the 3D model from FLEET_MIN_ZOOM. It
          // stays in the layer at zero opacity so hover still finds the vehicle
          // and the route label keeps drawing.
          'icon-opacity': ['step', ['zoom'], 1, FLEET_MIN_ZOOM, 0],
          'text-color': labelInk,
          'text-halo-color': labelHalo,
          'text-halo-width': 1.8,
        },
      });

      // The 3D fleet goes in after the sprites and the extruded buildings, so
      // buses draw over them. Dynamic import keeps Three.js out of the first
      // paint; the sprites cover the map until it arrives.
      void import('./fleetLayer')
        .then(({ createFleetLayer }) => {
          if (instance.getLayer('fleet-3d')) return;
          const layer = createFleetLayer();
          fleet.current = layer;
          layer.setVehicles(fleetPending.current);
          instance.addLayer(layer.layer);
        })
        .catch(() => {
          // No WebGL for the custom layer: the sprites already cover this.
        });

      if (!wired) {
        wired = true;
        const popup = new maplibregl.Popup({
          closeButton: false,
          closeOnClick: false,
          offset: 14,
        });

        instance.on('click', 'stops', (event) => {
          if (mapClick.current) return;
          const stopId = event.features?.[0]?.properties?.['stop_id'];
          if (typeof stopId === 'string') onSelect(stopId);
        });
        instance.on('click', (event) => {
          mapClick.current?.([event.lngLat.lng, event.lngLat.lat]);
        });
        const idleCursor = () => (mapClick.current ? 'crosshair' : '');
        // mousemove, not mouseenter: vehicles draw with icon-allow-overlap, so
        // moving from one bus to the one beside it never leaves the layer and
        // mouseenter does not fire again. The popup would keep the first bus's
        // route and position while the cursor sat on a different bus.
        for (const layer of ['stops', 'vehicles']) {
          instance.on('mousemove', layer, (event) => {
            instance.getCanvas().style.cursor =
              layer === 'stops' && !mapClick.current ? 'pointer' : idleCursor();
            const props = event.features?.[0]?.properties;
            if (!props) return;
            const html =
              layer === 'stops'
                ? `<strong>${String(props['stop_name'] ?? '')}</strong>`
                : `<strong>Route ${String(props['route'] ?? '?')}</strong><br/>vehicle ${String(props['vehicle_id'] ?? '')}`;
            popup.setLngLat(event.lngLat).setHTML(html).addTo(instance);
          });
          instance.on('mouseleave', layer, () => {
            instance.getCanvas().style.cursor = idleCursor();
            popup.remove();
          });
        }
      }

      setEpoch((value) => value + 1);
    };

    instance.on('style.load', install);

    map.current = instance;
    const observer = new ResizeObserver(() => instance.resize());
    observer.observe(container.current);
    return () => {
      observer.disconnect();
      instance.remove();
      map.current = null;
      fleet.current = null;
      setEpoch(0);
    };
  }, [onSelect]);

  // A theme change swaps the basemap. The custom 3D layer holds GL resources
  // tied to the old style, so it is dropped here and made again by install().
  useEffect(() => {
    const instance = map.current;
    if (!instance || themeRef.current === theme) return;
    themeRef.current = theme;
    fleet.current = null;
    // diff: false matters. By default MapLibre patches the old style into the new
    // one in place, which deletes the stop and vehicle layers added on top and
    // never fires style.load, so nothing would put them back.
    instance.setStyle(BASEMAPS[theme], { diff: false });
  }, [theme]);

  useEffect(() => {
    const instance = map.current;
    if (!instance || !ready) return;
    instance.easeTo({
      pitch: pitched ? TILT_DEGREES : 0,
      bearing: pitched ? instance.getBearing() : 0,
      duration: 700,
    });
  }, [pitched, ready]);

  // The rider's own position, as the blue dot every map app uses.
  useEffect(() => {
    const instance = map.current;
    if (!instance) return;
    me.current?.remove();
    me.current = null;
    if (!userLocation) return;
    const element = document.createElement('div');
    element.className = 'me-dot';
    element.setAttribute('aria-label', 'Your location');
    me.current = new maplibregl.Marker({ element }).setLngLat(userLocation).addTo(instance);
  }, [userLocation, ready]);

  useEffect(() => {
    const instance = map.current;
    if (!instance || !ready) return;
    instance.easeTo({ center: place.center, zoom: place.zoom, duration: 800 });
  }, [place, ready]);

  useEffect(() => {
    const instance = map.current;
    if (!instance || !ready || !flyTo) return;
    instance.flyTo({
      center: flyTo.center,
      zoom: flyTo.zoom,
      padding: panelPadding(),
      duration: 900,
    });
  }, [flyTo, ready]);

  useEffect(() => {
    const instance = map.current;
    if (!instance || !ready) return;
    const source = instance.getSource('stops') as maplibregl.GeoJSONSource | undefined;
    source?.setData({
      type: 'FeatureCollection',
      features: stops.map((stop) => ({
        type: 'Feature' as const,
        geometry: { type: 'Point' as const, coordinates: [stop.lon, stop.lat] },
        properties: {
          stop_id: stop.stop_id,
          stop_name: stop.stop_name ?? stop.stop_id,
          arrivals: stop.arrivals,
        },
      })),
    });
  }, [stops, epoch]);

  useEffect(() => {
    const instance = map.current;
    if (!instance || !ready) return;

    const now = performance.now();
    const next = new Map<string, Tween>();
    for (const vehicle of vehicles) {
      const previous = tweens.current.get(vehicle.vehicle_id);
      const target: [number, number] = [vehicle.lon, vehicle.lat];
      const elapsed = previous ? Math.min((now - previous.started) / GLIDE_MS, 1) : 1;
      const current: [number, number] = previous
        ? [
            lerp(previous.from[0], previous.to[0], easeOut(elapsed)),
            lerp(previous.from[1], previous.to[1], easeOut(elapsed)),
          ]
        : target;

      // Keep the previous heading when the vehicle has barely moved, so a bus
      // waiting at a stop does not spin on GPS noise.
      const moved = metresBetween(current, target);
      const heading =
        moved >= MIN_HEADING_METRES
          ? (headingBetween(current, target) ?? previous?.heading ?? 0)
          : (previous?.heading ?? 0);

      next.set(vehicle.vehicle_id, { from: current, to: target, started: now, heading });
    }
    tweens.current = next;

    const source = instance.getSource('vehicles') as maplibregl.GeoJSONSource | undefined;
    if (!source) return;

    const paint = (): boolean => {
      const elapsed = Math.min((performance.now() - now) / GLIDE_MS, 1);
      const eased = easeOut(elapsed);
      const posed: FleetVehicleList = [];
      const collection = {
        type: 'FeatureCollection' as const,
        features: vehicles.map((vehicle) => {
          const tween = tweens.current.get(vehicle.vehicle_id);
          const coordinates: [number, number] = tween
            ? [
                lerp(tween.from[0], tween.to[0], eased),
                lerp(tween.from[1], tween.to[1], eased),
              ]
            : [vehicle.lon, vehicle.lat];
          (posed as FleetVehicleList[number][]).push({
            lon: coordinates[0],
            lat: coordinates[1],
            heading: tween?.heading ?? 0,
            trolley: isTrolley(vehicle.route_type),
          });
          return {
            type: 'Feature' as const,
            geometry: { type: 'Point' as const, coordinates },
            properties: {
              vehicle_id: vehicle.vehicle_id,
              route: vehicle.route_short_name ?? vehicle.route_id ?? '',
              trolley: isTrolley(vehicle.route_type),
              heading: tween?.heading ?? 0,
            },
          };
        }),
      };
      source.setData(collection);
      // The 3D layer gets the same glided positions as the sprites, so the two
      // never disagree about where a bus is while one hands over to the other.
      fleetPending.current = posed;
      fleet.current?.setVehicles(posed);
      return elapsed >= 1;
    };

    paint();
    const timer = setInterval(() => {
      if (paint()) clearInterval(timer);
    }, FRAME_MS);
    return () => clearInterval(timer);
  }, [vehicles, epoch]);

  useEffect(() => {
    const instance = map.current;
    if (!instance || !ready) return;
    if (instance.getLayer('stop-selected')) {
      instance.setFilter('stop-selected', ['==', ['get', 'stop_id'], selected ?? '']);
    }
  }, [selected, epoch]);

  // DOM markers rather than a layer: there are at most four, and the stops a ride
  // uses may not be among the observed stops the pin layer draws.
  useEffect(() => {
    const instance = map.current;
    if (!instance || !ready) return;
    for (const marker of drawn.current) marker.remove();
    drawn.current = markers.map((m) => {
      const element = document.createElement('div');
      element.className = `trip-marker trip-marker-${m.kind}`;
      element.title = m.title;
      element.setAttribute('aria-label', m.title);
      return new maplibregl.Marker({ element }).setLngLat([m.lon, m.lat]).addTo(instance);
    });

    // Frame the trip when its points change, not on every refresh of the same
    // answer, or the map would jump back while the rider is panning it.
    const signature = markers.map((m) => `${m.kind}:${m.lon},${m.lat}`).join('|');
    if (markers.length >= 2 && signature !== framed.current) {
      const bounds = new maplibregl.LngLatBounds();
      for (const m of markers) bounds.extend([m.lon, m.lat]);
      instance.fitBounds(bounds, {
        padding: panelPadding(70),
        maxZoom: 15.5,
        duration: 900,
      });
    }
    framed.current = signature;
  }, [markers, epoch]);

  return <div ref={container} style={{ position: 'absolute', inset: 0 }} />;
});
