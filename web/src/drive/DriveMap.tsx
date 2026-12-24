import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { ICON_MTS_BUS, ICON_MTS_TROLLEY, registerVehicleArt } from './vehicleArt';
import { distanceAt, smoothBearing, speedAt } from '../lib/replay';
import type { Road } from '../lib/roads';
import {
  addRoads,
  addStreetFurniture,
  applyDriveStyle,
  metres,
  paletteFor,
} from './driveStyle';
import { MODEL_CREDIT } from './credits';
import { aimAt } from './camera';
import { heightsFor } from './elevation';
import { BAY_DEPTH, LANE_WIDTH, lanePoint, signalsAlong, toLocal, toLonLat } from './lanes';
import type { CarPose } from './cars';
import { busLeft, nextStopIndex, type DriveModel, type DriveRoad } from './model';
import { exitSigns } from './signs';
import { BUS_LENGTH_M, Traffic, type BusState } from './traffic';
import type { DriveScene, ScenePoint, TurnSign } from './scene';

const BASEMAP = 'https://tiles.openfreemap.org/styles/dark';

const PITCH = 69;
// Close enough at rest that a true-size bus fills its lane on screen, pulling back
// with speed to show more road. Zoom is a log scale, so this is about 2x in distance.
const ZOOM_STOPPED = 20.3;
const ZOOM_FAST = 19.2;
/** Added while the bus stands at a stop. */
const ZOOM_AT_STOP = 0.35;
/** Long enough that the camera does not pump in and out with every change of speed. */
const PACE_WINDOW_MS = 14_000;
const STOP_GLOW_METRES = 220;
const FAST_MPS = 29; // 65 mph
const ZOOM_TAU_MS = 1200;
// How quickly the camera swings to the bus's heading. A time constant, so the
// feel is the same at 60 and 144 Hz.
const BEARING_TAU_MS = 450;
// Where the bus sits on screen: the fraction of the height reserved above the
// centre. Pushes the bus into the lower third so the road ahead fills the view.
const LOOK_AHEAD = 0.38;
// On a phone the next stop card covers the lower third, so the bus sits higher.
const LOOK_AHEAD_NARROW = 0;
const NARROW_PX = 760;

const RIBBON_METRES = 150;
const RIBBON_STEP = 2;
const TURN_SIGN_METRES = 140;
// A frame is capped at 100 ms and playback at 30x, so a longer jump is a seek.
const MAX_CATCH_UP_SECONDS = 4;

export interface DriveMapHandle {
  update: (t: number, dtMs: number) => void;
}

interface Props {
  model: DriveModel | null;
  road: DriveRoad | null;
  /** Every road along the replayable routes, or null while loading. */
  roads: readonly Road[] | null;
  trolley: boolean;
  /** Draw simulated cars around the bus. */
  traffic: boolean;
  /** Daylight or night. Fixed for the life of the map: change `key` to switch. */
  day: boolean;
  /** The current replay time, for a map made part way through a trip. */
  now: () => number;
}

/** The cinematic map: dark basemap, extruded buildings, a glowing route, and a
 *  camera that chases the bus. It owns no playback state. The clock calls
 *  `update(t)` every frame and everything here follows from that one number. */
export const DriveMap = forwardRef<DriveMapHandle, Props>(function DriveMap(
  { model, road, roads, trolley, traffic, day, now },
  handle,
) {
  const container = useRef<HTMLDivElement | null>(null);
  const map = useRef<maplibregl.Map | null>(null);
  const [ready, setReady] = useState(false);

  const [has3d, setHas3d] = useState(false);
  const [furniture, setFurniture] = useState<GeoJSON.FeatureCollection | null>(null);
  const palette = paletteFor(day);

  const modelRef = useRef(model);
  modelRef.current = model;
  const roadRef = useRef(road);
  roadRef.current = road;
  const trafficOn = useRef(traffic);
  trafficOn.current = traffic;
  const cars = useRef<{ road: DriveRoad; traffic: Traffic; t: number } | null>(null);
  const camZoom = useRef(ZOOM_STOPPED);
  const camBearing = useRef<number | null>(null);
  const lastArgs = useRef<[number, number] | null>(null);
  const shownNext = useRef(-2);
  // Null until the 3D layer has loaded, or for good if it cannot (no WebGL,
  // reduced motion). The 2D sprites stay as the fallback.
  const scene = useRef<DriveScene | null>(null);

  useEffect(() => {
    if (!container.current || map.current) return;
    const instance = new maplibregl.Map({
      container: container.current,
      style: BASEMAP,
      center: [-117.2, 32.8],
      zoom: ZOOM_STOPPED,
      pitch: PITCH,
      // The camera is driven by the replay, so a drag or scroll would fight it.
      interactive: false,
      attributionControl: { compact: true, customAttribution: MODEL_CREDIT },
      maxPitch: 75,
    });

    const applyPadding = () => {
      instance.setPadding({
        top:
          instance.getContainer().clientHeight *
          (instance.getContainer().clientWidth <= NARROW_PX
            ? LOOK_AHEAD_NARROW
            : LOOK_AHEAD),
        right: 0,
        bottom: 0,
        left: 0,
      });
    };

    instance.on('load', () => {
      instance.resize();
      applyPadding();
      // Open, the credits would cover a phone's playback controls. The (i) opens them.
      if (instance.getContainer().clientWidth <= NARROW_PX)
        instance
          .getContainer()
          .querySelector('.maplibregl-ctrl-attrib')
          ?.classList.remove('maplibregl-compact-show');

      // The look lives in driveStyle.ts: the basemap is hidden and the roads,
      // buildings and ground are redrawn from its tiles.
      applyDriveStyle(instance, palette);
      void addStreetFurniture(instance, 'buildings-3d').then((data) => {
        if (map.current === instance) setFurniture(data);
      });

      registerVehicleArt(instance);

      // The whole route, faint. The bright part just ahead of the bus is the ribbon
      // in scene.ts, which can move every frame without re-tiling anything.
      instance.addSource('route', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      instance.addLayer(
        {
          id: 'route-line',
          type: 'line',
          source: 'route',
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-width': metres(2.3), 'line-color': palette.route },
        },
        'buildings-3d',
      );

      instance.addSource('stops', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      instance.addLayer({
        id: 'stops-ring',
        type: 'circle',
        source: 'stops',
        paint: {
          'circle-radius': metres(1.1),
          'circle-color': '#0e1420',
          'circle-stroke-color': '#7fd1ff',
          'circle-stroke-width': 2,
          'circle-pitch-alignment': 'map',
        },
      });
      instance.addLayer({
        id: 'stops-next',
        type: 'circle',
        source: 'stops',
        filter: ['==', ['get', 'seq'], -1],
        paint: {
          'circle-radius': metres(1.9),
          'circle-color': 'rgba(255, 255, 255, 0.12)',
          'circle-stroke-color': '#ffffff',
          'circle-stroke-width': 2.5,
          'circle-pitch-alignment': 'map',
        },
      });
      instance.addLayer({
        id: 'stop-labels',
        type: 'symbol',
        source: 'stops',
        minzoom: 14,
        layout: {
          'text-field': ['get', 'name'],
          'text-font': ['Noto Sans Regular'],
          'text-size': 12,
          'text-offset': [0, 1.2],
          'text-anchor': 'top',
          'text-max-width': 9,
          'text-optional': true,
        },
        paint: {
          'text-color': palette.label,
          'text-halo-color': palette.labelHalo,
          'text-halo-width': 1.6,
        },
      });

      instance.addSource('bus', {
        type: 'geojson',
        data: { type: 'FeatureCollection', features: [] },
      });
      // One layer per vehicle type: MapLibre cannot nest a per-feature choice
      // inside a zoom curve, and the trolley is longer so it is drawn smaller.
      for (const [id, isTrolley, image, near, far] of [
        ['bus', false, ICON_MTS_BUS, 0.8, 1.9],
        ['trolley', true, ICON_MTS_TROLLEY, 0.6, 1.4],
      ] as const) {
        instance.addLayer({
          id,
          type: 'symbol',
          source: 'bus',
          filter: ['==', ['get', 'trolley'], isTrolley],
          layout: {
            'icon-image': image,
            'icon-size': ['interpolate', ['linear'], ['zoom'], 12, near, 17, far],
            'icon-allow-overlap': true,
            'icon-ignore-placement': true,
            'icon-rotate': ['get', 'heading'],
            // Lies flat on the road and turns with the map, rather than standing
            // up facing the camera.
            'icon-rotation-alignment': 'map',
            'icon-pitch-alignment': 'map',
          },
        });
      }

      // Three.js is loaded on demand so it stays out of the main map's bundle.
      const reduced = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
      if (!reduced) {
        import('./scene')
          .then(({ createDriveScene }) => {
            if (map.current !== instance) return;
            const created = createDriveScene(day, palette);
            instance.addLayer(created.layer as unknown as maplibregl.CustomLayerInterface);
            scene.current = created;
            setHas3d(true);
            for (const id of ['bus', 'trolley'])
              instance.setLayoutProperty(id, 'visibility', 'none');
            const [t, dt] = lastArgs.current ?? [now(), 1e6];
            updateRef.current(t, dt);
          })
          .catch((cause: unknown) => {
            console.warn('Drive: 3D scene unavailable, using the flat sprite', cause);
            scene.current = null;
          });
      }

      setReady(true);
    });

    const observer = new ResizeObserver(() => {
      instance.resize();
      // Not gated on loaded(): during playback tiles are always arriving, so it is
      // rarely true, and the camera would keep the old window's framing.
      applyPadding();
    });
    observer.observe(container.current);
    map.current = instance;
    return () => {
      observer.disconnect();
      instance.remove();
      map.current = null;
      scene.current = null;
      setReady(false);
    };
  }, []);

  /** Bring the simulated cars up to replay time `t` and say where to draw them. */
  const drawCars = (
    t: number,
    r: DriveRoad,
    m: DriveModel,
    distance: number,
    place: (d: number, left: number, oncoming: boolean) => ScenePoint,
  ): CarPose[] => {
    const left = (d: number) => busLeft(r, m, d);
    const v = distanceAt(m.track, t + 500) - distanceAt(m.track, t - 500);
    const bus: BusState = {
      s: distance,
      v,
      left: left(distance),
      leftSoon: left(distance + v * 4),
      length: BUS_LENGTH_M,
    };
    let sim = cars.current;
    const elapsed = sim ? (t - sim.t) / 1000 : 0;
    if (!sim || sim.road !== r || elapsed < 0 || elapsed > MAX_CATCH_UP_SECONDS) {
      // A new trip or a seek. Seeded by the trip's start, so it looks the same twice.
      sim = { road: r, traffic: new Traffic(r.corridor, m.track.start / 1000), t };
      sim.traffic.reset(bus);
      cars.current = sim;
    } else if (elapsed > 0) {
      sim.traffic.step(bus, elapsed);
      sim.t = t;
    }
    return sim.traffic.cars.map((car) => {
      const p = place(car.s, car.left, car.dir === -1);
      return {
        x: p.x,
        y: p.y,
        z: p.z,
        slope: p.slope * car.dir,
        heading: car.dir === 1 ? p.heading : p.heading + 180,
        model: car.model,
        paint: car.paint,
        shown: car.shown,
        braking: car.braking,
      };
    });
  };

  const update = (t: number, dtMs: number) => {
    lastArgs.current = [t, dtMs];
    const instance = map.current;
    const m = modelRef.current;
    const r = roadRef.current;
    if (!instance || !ready || !m || !r) return;

    const { corridor, turns } = r;
    const distance = distanceAt(m.track, t);
    const placeAt = (d: number) => lanePoint(corridor, d, busLeft(r, m, d));
    const here = placeAt(distance);
    // Its own direction, which differs from the road's while it moves sideways.
    const [tail, nose] = [placeAt(distance - 4), placeAt(distance + 4)];
    const facing =
      Math.hypot(nose.x - tail.x, nose.y - tail.y) > 1
        ? (Math.atan2(nose.x - tail.x, nose.y - tail.y) * 180) / Math.PI
        : here.heading;
    const [lon, lat] = toLonLat(corridor.frame, here.x, here.y);

    const fresh = camBearing.current === null || dtMs >= 1e5;
    camBearing.current = fresh
      ? here.heading
      : smoothBearing(
          camBearing.current!,
          here.heading,
          1 - Math.exp(-dtMs / BEARING_TAU_MS),
        );
    const next = nextStopIndex(m.stops, t);
    const last = next === -1 ? m.stops.length - 1 : next - 1;
    const atStop = t < (m.stops[last]?.pause?.to ?? 0);
    const ahead = next >= 0 && m.stops[next]!.distance - distance < STOP_GLOW_METRES;
    const stop = atStop ? last : ahead ? next : -1;

    const pace = Math.max(0, Math.min(1, speedAt(m.track, t, PACE_WINDOW_MS) / FAST_MPS));
    const zoom =
      ZOOM_STOPPED + (ZOOM_FAST - ZOOM_STOPPED) * pace + (atStop ? ZOOM_AT_STOP : 0);
    camZoom.current +=
      (zoom - camZoom.current) * (fresh ? 1 : 1 - Math.exp(-dtMs / ZOOM_TAU_MS));

    if (scene.current) {
      const relativeTo = (d: number, left: number, oncoming = false): ScenePoint => {
        const p = lanePoint(corridor, d, left, oncoming);
        return { ...p, x: p.x - here.x, y: p.y - here.y };
      };
      const relative = (d: number) => relativeTo(d, busLeft(r, m, d));
      const ribbon: ScenePoint[] = [];
      const end = Math.min(corridor.length, distance + RIBBON_METRES);
      for (let d = distance + 4; d <= end; d += RIBBON_STEP) ribbon.push(relative(d));

      let turn: TurnSign | null = null;
      const coming = turns.find((x) => x.distance > distance);
      if (coming && coming.distance - distance < TURN_SIGN_METRES) {
        const away = coming.distance - distance;
        turn = {
          at: {
            ...relative(coming.distance + 6),
            heading: relative(coming.distance - 35).heading,
          },
          side: coming.side,
          opacity: Math.min(
            1,
            (TURN_SIGN_METRES - away) / 25,
            Math.max(0, (away - 8) / 15),
          ),
        };
      }
      const poses =
        trafficOn.current && !trolley ? drawCars(t, r, m, distance, relativeTo) : [];
      scene.current.update({
        lon,
        lat,
        x: here.x,
        y: here.y,
        z: here.z,
        slope: here.slope,
        jumped: fresh,
        heading: facing,
        trolley,
        stop,
        atStop,
        ribbon,
        turn,
        cars: poses,
      });
    } else {
      (instance.getSource('bus') as maplibregl.GeoJSONSource | undefined)?.setData({
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [lon, lat] },
        properties: { heading: here.heading, trolley },
      });
    }

    const view = { bearing: camBearing.current, pitch: PITCH, zoom: camZoom.current };
    const aim = aimAt(
      corridor.frame,
      // Without the 3D scene nothing is raised, so neither is the camera.
      { x: here.x, y: here.y, z: scene.current ? here.z : 0 },
      view,
      instance.getContainer().clientHeight,
    );
    instance.jumpTo({ ...view, zoom: aim.zoom, center: [aim.center[0], aim.center[1]] });

    const nextSeq = next >= 0 ? m.stops[next]!.seq : -1;
    if (nextSeq !== shownNext.current) {
      shownNext.current = nextSeq;
      instance.setFilter('stops-next', ['==', ['get', 'seq'], nextSeq]);
      instance.setFilter('stop-labels', ['>=', ['get', 'seq'], nextSeq]);
    }
  };

  const updateRef = useRef(update);
  updateRef.current = update;
  useImperativeHandle(handle, () => ({ update: (t, dt) => updateRef.current(t, dt) }), []);

  // Show or hide the cars at once, even while paused.
  useEffect(() => {
    cars.current = null;
    if (lastArgs.current) updateRef.current(lastArgs.current[0], 0);
  }, [traffic]);

  useEffect(() => {
    if (!has3d || !scene.current || !road || !roads) return;
    scene.current.setRoads(roads, heightsFor(roads), road.corridor.frame);
    scene.current.setSigns(exitSigns(road.corridor, road.profile, roads));
    if (lastArgs.current) updateRef.current(lastArgs.current[0], 1e6);
  }, [has3d, road, roads]);

  useEffect(() => {
    const instance = map.current;
    if (!has3d || !scene.current || !instance || !road) return;
    const tiles = (instance.getSource('openmaptiles') as { tiles?: string[] } | undefined)
      ?.tiles;
    if (!tiles?.[0]) return; // The plain blocks stay.
    scene.current.setBuildings(road.corridor.frame, tiles[0]);
    instance.setLayoutProperty('buildings-3d', 'visibility', 'none');
    if (lastArgs.current) updateRef.current(lastArgs.current[0], 0);
  }, [has3d, road]);

  // Stand the trees, signals and stop signs up once the scene, the trip and the file
  // have all arrived, in whichever order.
  useEffect(() => {
    if (!has3d || !scene.current || !road || !model) return;
    const { corridor } = road;
    const points = (kind: string) =>
      (furniture?.features ?? [])
        .filter((f) => f.properties?.['kind'] === kind)
        .map((f) =>
          toLocal(
            corridor.frame,
            (f.geometry as GeoJSON.Point).coordinates as [number, number],
          ),
        );
    scene.current.setScenery({
      trees: points('tree'),
      signals: signalsAlong(corridor, points('signal')),
      stops: model.stops.map((s) => {
        const [x, y] = toLocal(corridor.frame, [s.lon, s.lat]);
        // Beside its bay if it has one, by the front door. Otherwise where it really is.
        return road.bays.includes(s.distance)
          ? lanePoint(corridor, s.distance + 6, -(LANE_WIDTH / 2 + BAY_DEPTH + 1.3))
          : { ...lanePoint(corridor, s.distance), x, y };
      }),
    });
    scene.current.setStops(
      model.stops.map((s) => ({
        at: (along, left) => lanePoint(corridor, s.distance + along, left),
        paved: road.bays.includes(s.distance),
      })),
    );
    // The flat dots these replace.
    for (const id of ['drive-tree', 'drive-signal', 'stops-ring', 'stops-next'])
      if (map.current?.getLayer(id))
        map.current.setLayoutProperty(id, 'visibility', 'none');
    if (lastArgs.current) updateRef.current(lastArgs.current[0], 0);
  }, [has3d, furniture, model, road]);

  // New trip: load its road and stops, then put the camera at the start.
  useEffect(() => {
    const instance = map.current;
    if (!instance || !ready) return;
    const stops = instance.getSource('stops') as maplibregl.GeoJSONSource | undefined;

    stops?.setData({
      type: 'FeatureCollection',
      features: (model?.stops ?? []).map((s) => ({
        type: 'Feature' as const,
        geometry: { type: 'Point' as const, coordinates: [s.lon, s.lat] },
        properties: { seq: s.seq, name: s.name },
      })),
    });

    const corridor = road?.corridor;
    // Broken where the road is off the ground: a flat line would cross the road beneath.
    const lines: [number, number][][] = [[]];
    if (corridor && model)
      for (let d = 0; d < corridor.length; d += 5) {
        const p = lanePoint(corridor, d, busLeft(road, model, d));
        if (!has3d || p.z < 0.3) lines.at(-1)!.push(toLonLat(corridor.frame, p.x, p.y));
        else if (lines.at(-1)!.length > 0) lines.push([]);
      }
    (instance.getSource('route') as maplibregl.GeoJSONSource | undefined)?.setData({
      type: 'Feature',
      geometry: {
        type: 'MultiLineString',
        coordinates: lines.filter((part) => part.length > 1),
      },
      properties: {},
    });

    camBearing.current = null;
    shownNext.current = -2;
    const [t, dt] = lastArgs.current ?? [now(), 1e6];
    updateRef.current(t, dt);
  }, [model, road, ready, has3d]);

  useEffect(() => {
    if (map.current && ready && roads)
      addRoads(map.current, roads, 'route-line', palette, has3d);
  }, [roads, ready, has3d]);

  return (
    <div ref={container} className="drive-map" style={{ position: 'absolute', inset: 0 }} />
  );
});
