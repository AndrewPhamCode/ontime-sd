/** The Drive map's look: solid grey roads with lane markings, lit buildings,
 *  water and parks on a dark ground, in the manner of a car's instrument cluster.
 *
 *  The OpenFreeMap basemap is only a source of vector tiles here. Every one of its
 *  own layers is hidden and this module draws its own from the same tiles, so the
 *  look does not depend on how that style happens to be written.
 *
 *  Widths are in metres, not pixels. A pixel width would make a street the same
 *  thickness at every zoom; a metre width makes it a real 7 m street that grows as
 *  the camera comes down. */
import type maplibregl from 'maplibre-gl';
import type { Road } from '../lib/roads';
import { heightsFor } from './elevation';
import { roadFeatures } from './roadMarkings';

export interface Palette {
  ground: string;
  sky: string;
  horizon: string;
  fog: string;
  water: string;
  grass: string;
  wood: string;
  road: string;
  roadEdge: string;
  /** Freeway lanes, their shoulders, and the solid parts of a bridge or ramp. */
  freeway: string;
  shoulder: string;
  concrete: string;
  earth: string;
  marking: string;
  centreLine: string;
  rail: string;
  /** Low, middling and tall buildings. */
  buildings: [string, string, string];
  buildingEdge: string;
  route: string;
  label: string;
  labelHalo: string;
  light: { color: string; intensity: number };
}

/** The instrument cluster look, for the dark theme. */
const NIGHT: Palette = {
  ground: '#0c0f13',
  sky: '#0c0f13',
  horizon: '#0c0f13',
  fog: '#0c0f13',
  water: '#0d2231',
  grass: '#10201a',
  wood: '#0e1b16',
  road: '#2b3038',
  roadEdge: '#454c57',
  freeway: '#3a414b',
  shoulder: '#262b32',
  concrete: '#7b8491',
  earth: '#4a5059',
  marking: 'rgba(214, 222, 234, 0.6)',
  centreLine: '#d9a92e',
  rail: '#6a7380',
  buildings: ['#3b414b', '#525a67', '#7b8798'],
  buildingEdge: 'rgba(190, 205, 225, 0.28)',
  route: 'rgba(77, 163, 255, 0.3)',
  label: '#cfe6ff',
  labelHalo: '#0b1019',
  light: { color: '#ffffff', intensity: 0.55 },
};

/** Daylight: dry San Diego ground, pale kerbs, stucco buildings, a hazy horizon. */
const DAY: Palette = {
  ground: '#b5b3a2',
  sky: 'rgba(0, 0, 0, 0)',
  horizon: '#dbe7ee',
  fog: '#d5dfe3',
  water: '#5f97b8',
  grass: '#8da368',
  wood: '#71895a',
  road: '#54585e',
  roadEdge: '#cbc7bc',
  freeway: '#85868a',
  shoulder: '#66696d',
  concrete: '#c9c6bf',
  earth: '#b7ae9a',
  marking: 'rgba(255, 255, 255, 0.92)',
  centreLine: '#e8b22c',
  rail: '#857c70',
  buildings: ['#d9d5cd', '#cdcbc6', '#b4bfc9'],
  // The outlines lie on the ground and show through a pale wall as stray lines.
  buildingEdge: 'rgba(0, 0, 0, 0)',
  route: 'rgba(40, 116, 255, 0.35)',
  label: '#14202e',
  labelHalo: 'rgba(255, 255, 255, 0.9)',
  light: { color: '#ffffff', intensity: 0.38 },
};

export const paletteFor = (day: boolean): Palette => (day ? DAY : NIGHT);

/** Pixels per metre at zoom z at San Diego's latitude. At zoom 0 a 512 px world
 *  spans the circumference; a pixel is that, times cos(latitude), over 512. Each
 *  zoom level doubles it. */
const LAT_COS = Math.cos((32.8 * Math.PI) / 180);
const WORLD_METRES = 40_075_016.686 * LAT_COS;
function pxPerMetre(zoom: number): number {
  return (512 * 2 ** zoom) / WORLD_METRES;
}

/** A width in metres as a zoom expression. Exponential base 2 matches how the
 *  map scales, so the width tracks the road instead of drifting from it. */
export function metres(m: number): maplibregl.ExpressionSpecification {
  return [
    'interpolate',
    ['exponential', 2],
    ['zoom'],
    10,
    m * pxPerMetre(10),
    22,
    m * pxPerMetre(22),
  ];
}

// Road classes, widest first. Width is the paved width in metres.
const ROADS: { name: string; classes: string[]; width: number }[] = [
  { name: 'major', classes: ['motorway', 'trunk'], width: 18 },
  { name: 'primary', classes: ['primary'], width: 13 },
  { name: 'secondary', classes: ['secondary'], width: 11 },
  { name: 'tertiary', classes: ['tertiary'], width: 9 },
  { name: 'minor', classes: ['minor'], width: 7 },
  { name: 'service', classes: ['service'], width: 4 },
];
const EDGE_EXTRA = 1.2;

const notTunnel: maplibregl.ExpressionSpecification = ['!=', ['get', 'brunnel'], 'tunnel'];
const inClasses = (classes: string[]): maplibregl.ExpressionSpecification => [
  'all',
  notTunnel,
  ['in', ['get', 'class'], ['literal', classes]],
];

/** The tiles file a ramp under the class of the road it serves, so without this a one lane
 *  ramp is drawn as wide as the freeway beside it. */
function rampAware(width: number, extra: number): maplibregl.ExpressionSpecification {
  const at = (zoom: number): maplibregl.ExpressionSpecification => [
    '*',
    ['+', ['case', ['==', ['get', 'ramp'], 1], Math.min(width, 5.5), width], extra],
    pxPerMetre(zoom),
  ];
  return ['interpolate', ['exponential', 2], ['zoom'], 10, at(10), 22, at(22)];
}

/** Like `metres`, for a width or offset held on each feature. */
function metresOf(property: string, extra = 0): maplibregl.ExpressionSpecification {
  const at = (zoom: number): maplibregl.ExpressionSpecification => [
    '*',
    ['+', ['get', property], extra],
    pxPerMetre(zoom),
  ];
  return ['interpolate', ['exponential', 2], ['zoom'], 10, at(10), 22, at(22)];
}

/** Roads along the routes at their real width, with a line between every lane. Drawn
 *  over the basemap's roads, which know a road's class but not its lanes. */
export function addRoads(
  map: maplibregl.Map,
  roads: readonly Road[],
  before: string,
  palette: Palette,
  raised: boolean,
) {
  if (roads.length === 0 || !map.getStyle()) return;
  const data = roadFeatures(roads, raised ? heightsFor(roads) : null);
  if (raised)
    // The 3D scene draws the bridges, so the basemap must not paint them flat across
    // the road underneath.
    for (const layer of map.getStyle().layers)
      if (layer.type === 'line' && layer['source-layer'] === 'transportation')
        if (layer.id !== 'drive-rail')
          map.setFilter(layer.id, [
            'all',
            (layer.filter ?? true) as maplibregl.ExpressionSpecification,
            ['!=', ['get', 'brunnel'], 'bridge'],
          ]);
  const existing = map.getSource('drive-roads') as maplibregl.GeoJSONSource | undefined;
  if (existing) {
    existing.setData(data);
    return;
  }
  map.addSource('drive-roads', { type: 'geojson', data });
  // The basemap's own markings are placed by class and would show through as extras.
  for (const id of ['drive-lane-centre', 'drive-lane-edge--1', 'drive-lane-edge-1'])
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'none');
  const kind = (k: string): maplibregl.ExpressionSpecification => [
    '==',
    ['get', 'kind'],
    k,
  ];
  const byKind = (freeway: string, street: string): maplibregl.ExpressionSpecification => [
    'case',
    ['get', 'freeway'],
    freeway,
    street,
  ];
  for (const [id, extra, color] of [
    ['drive-surface-edge', 3.4, byKind(palette.shoulder, palette.roadEdge)],
    ['drive-surface', 1, byKind(palette.freeway, palette.road)],
  ] as const) {
    map.addLayer(
      {
        id,
        type: 'line',
        source: 'drive-roads',
        filter: kind('surface'),
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': color, 'line-width': metresOf('width', extra) },
      },
      before,
    );
  }
  for (const [name, color, width, dash] of [
    ['dash', palette.marking, 0.16, [19, 38]],
    ['edge', palette.marking, 0.16, null],
    ['centre', palette.centreLine, 0.3, null],
  ] as const) {
    map.addLayer(
      {
        id: `drive-real-${name}`,
        type: 'line',
        source: 'drive-roads',
        minzoom: 15,
        filter: kind(name),
        layout: { 'line-join': 'round' },
        paint: {
          'line-color': color,
          'line-width': metres(width),
          'line-offset': metresOf('offset'),
          ...(dash ? { 'line-dasharray': [...dash] } : {}),
        },
      },
      before,
    );
  }
}

export function applyDriveStyle(map: maplibregl.Map, palette: Palette): void {
  const style = map.getStyle();
  const vector = Object.entries(style.sources).find(([, s]) => s.type === 'vector');
  // The basemap is hidden, never removed: removing layers that other layers
  // refer to is an error, and hiding costs nothing.
  const before = style.layers.find((l) => l.type === 'symbol')?.id;
  for (const layer of style.layers) {
    if (layer.type === 'background') {
      map.setPaintProperty(layer.id, 'background-color', palette.ground);
    } else {
      map.setLayoutProperty(layer.id, 'visibility', 'none');
    }
  }
  if (!vector) return;
  const source = vector[0];

  // Ground cover first, so everything else sits on it.
  map.addLayer(
    {
      id: 'drive-landcover',
      type: 'fill',
      source,
      'source-layer': 'landcover',
      paint: {
        'fill-color': [
          'match',
          ['get', 'class'],
          ['wood', 'forest'],
          palette.wood,
          ['grass', 'farmland'],
          palette.grass,
          palette.ground,
        ],
        'fill-opacity': 0.9,
      },
    },
    before,
  );
  map.addLayer(
    {
      id: 'drive-park',
      type: 'fill',
      source,
      'source-layer': 'park',
      paint: { 'fill-color': palette.grass, 'fill-opacity': 0.9 },
    },
    before,
  );
  map.addLayer(
    {
      id: 'drive-water',
      type: 'fill',
      source,
      'source-layer': 'water',
      paint: { 'fill-color': palette.water },
    },
    before,
  );

  // Rail first, under the roads, so a trolley line reads as track rather than
  // as a road. The Blue Line is drawn here.
  map.addLayer(
    {
      id: 'drive-rail',
      type: 'line',
      source,
      'source-layer': 'transportation',
      filter: inClasses(['rail', 'transit']),
      layout: { 'line-cap': 'butt', 'line-join': 'round' },
      paint: {
        'line-color': palette.rail,
        'line-width': metres(2.4),
        'line-opacity': 0.85,
      },
    },
    before,
  );

  // All the edges, then all the fills. Drawing each class edge-then-fill would let
  // a narrow street's edge cut across the wide road it joins; this way every
  // junction is one clean surface.
  for (const road of [...ROADS].reverse()) {
    map.addLayer(
      {
        id: `drive-road-edge-${road.name}`,
        type: 'line',
        source,
        'source-layer': 'transportation',
        filter: inClasses(road.classes),
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: {
          'line-color': palette.roadEdge,
          'line-width': rampAware(road.width, EDGE_EXTRA),
        },
      },
      before,
    );
  }
  for (const road of [...ROADS].reverse()) {
    map.addLayer(
      {
        id: `drive-road-${road.name}`,
        type: 'line',
        source,
        'source-layer': 'transportation',
        filter: inClasses(road.classes),
        layout: { 'line-cap': 'round', 'line-join': 'round' },
        paint: { 'line-color': palette.road, 'line-width': rampAware(road.width, 0) },
      },
      before,
    );
  }

  // Lane markings: a dashed centre line on every road wide enough to have one,
  // and solid edge lines on the big ones.
  map.addLayer(
    {
      id: 'drive-lane-centre',
      type: 'line',
      source,
      'source-layer': 'transportation',
      minzoom: 15,
      filter: inClasses(['motorway', 'trunk', 'primary', 'secondary', 'tertiary']),
      paint: {
        'line-color': palette.marking,
        'line-width': metres(0.35),
        'line-dasharray': [5, 7],
      },
    },
    before,
  );
  for (const side of [-1, 1]) {
    map.addLayer(
      {
        id: `drive-lane-edge-${side}`,
        type: 'line',
        source,
        'source-layer': 'transportation',
        minzoom: 15,
        filter: inClasses(['motorway', 'trunk', 'primary']),
        layout: { 'line-join': 'round' },
        paint: {
          'line-color': palette.marking,
          'line-width': metres(0.3),
          'line-offset': metres(side * (ROADS[0]!.width / 2 - 0.9)),
          'line-opacity': 0.8,
        },
      },
      before,
    );
  }

  // Buildings: opaque and lit from one side, so each block has a bright face and
  // a dark one. Taller blocks are lighter, which gives the skyline depth.
  map.addLayer(
    {
      id: 'buildings-3d',
      type: 'fill-extrusion',
      source,
      'source-layer': 'building',
      minzoom: 14,
      paint: {
        'fill-extrusion-color': [
          'interpolate',
          ['linear'],
          ['coalesce', ['get', 'render_height'], 6],
          0,
          palette.buildings[0],
          40,
          palette.buildings[1],
          150,
          palette.buildings[2],
        ],
        'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 6],
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
        'fill-extrusion-opacity': 1,
        'fill-extrusion-vertical-gradient': true,
      },
    },
    before,
  );
  map.addLayer(
    {
      id: 'buildings-outline',
      type: 'line',
      source,
      'source-layer': 'building',
      minzoom: 15,
      paint: {
        'line-color': palette.buildingEdge,
        'line-width': ['interpolate', ['linear'], ['zoom'], 15, 0.3, 18, 1],
      },
    },
    before,
  );

  // A light from the side, fixed to the screen rather than the map, so the same
  // faces stay bright as the camera turns with the bus.
  map.setLight({
    anchor: 'viewport',
    ...palette.light,
    position: [1.4, 210, 45],
  });

  // Fog: distant geometry dissolves into the ground colour instead of ending at a
  // hard edge.
  // The sky itself is left clear and painted in CSS behind the map: MapLibre places its
  // horizon without the camera padding, so its sky came out as a strip along the top.
  map.setSky({
    'sky-color': palette.sky,
    'horizon-color': palette.horizon,
    'fog-color': palette.fog,
    'fog-ground-blend': 0.55,
    'horizon-fog-blend': 0.8,
    'sky-horizon-blend': 0,
  });
}

/** Crosswalks, stop lines, signals and trees, from `ontime-street-furniture`.
 *
 *  A static file rather than a tile source: it only covers the routes Drive can
 *  replay, and it is loaded here with a plain fetch so that a missing file (the
 *  loader has not been run) leaves the map as it was, instead of an error. Drawn
 *  above the road surface and below the buildings. */
export async function addStreetFurniture(
  map: maplibregl.Map,
  before: string,
): Promise<GeoJSON.FeatureCollection | null> {
  let data: GeoJSON.FeatureCollection;
  try {
    const response = await fetch('/data/street-furniture.geojson');
    if (!response.ok) return null;
    data = (await response.json()) as GeoJSON.FeatureCollection;
  } catch {
    return null;
  }
  // The map may have been torn down while the file was loading.
  if (!map.getStyle() || map.getSource('street-furniture')) return data;

  map.addSource('street-furniture', { type: 'geojson', data });
  const kind = (k: string): maplibregl.ExpressionSpecification => [
    '==',
    ['get', 'kind'],
    k,
  ];

  // A crosswalk is a bar across the road, dashed along its length: the dashes
  // become the zebra stripes, which run with the traffic.
  map.addLayer(
    {
      id: 'drive-crosswalk',
      type: 'line',
      source: 'street-furniture',
      minzoom: 15.5,
      filter: kind('crosswalk'),
      layout: { 'line-cap': 'butt' },
      paint: {
        'line-color': '#e9eef6',
        'line-width': metres(3),
        'line-dasharray': [0.18, 0.18],
        'line-opacity': 0.8,
      },
    },
    before,
  );
  map.addLayer(
    {
      id: 'drive-stop-line',
      type: 'line',
      source: 'street-furniture',
      minzoom: 15.5,
      filter: kind('stop_line'),
      layout: { 'line-cap': 'butt' },
      paint: { 'line-color': '#f4f7fb', 'line-width': metres(0.5), 'line-opacity': 0.85 },
    },
    before,
  );
  map.addLayer(
    {
      id: 'drive-tree',
      type: 'circle',
      source: 'street-furniture',
      minzoom: 15.5,
      filter: kind('tree'),
      paint: {
        'circle-color': '#2d6a45',
        'circle-opacity': 0.85,
        'circle-stroke-color': '#1b452d',
        'circle-stroke-width': 1,
        'circle-radius': ['interpolate', ['exponential', 2], ['zoom'], 15, 1.2, 19, 12],
        'circle-pitch-alignment': 'map',
      },
    },
    before,
  );
  map.addLayer(
    {
      id: 'drive-signal',
      type: 'circle',
      source: 'street-furniture',
      minzoom: 15.5,
      filter: kind('signal'),
      paint: {
        'circle-color': '#ffb020',
        'circle-stroke-color': 'rgba(255, 176, 32, 0.35)',
        'circle-stroke-width': 4,
        'circle-radius': ['interpolate', ['linear'], ['zoom'], 15, 1.5, 19, 5],
      },
    },
    before,
  );
  return data;
}
