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
import { roadFeatures } from './roadMarkings';

export const GROUND = '#0c0f13';

const WATER = '#0d2231';
const GRASS = '#10201a';
const WOOD = '#0e1b16';
const ROAD_FILL = '#2b3038';
const ROAD_EDGE = '#454c57';
const MARKING = 'rgba(214, 222, 234, 0.6)';
const CENTRE_LINE = '#d9a92e';
const RAIL = '#6a7380';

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
export function addRoads(map: maplibregl.Map, roads: readonly Road[], before: string) {
  if (roads.length === 0 || !map.getStyle() || map.getSource('drive-roads')) return;
  map.addSource('drive-roads', { type: 'geojson', data: roadFeatures(roads) });
  // The basemap's own markings are placed by class and would show through as extras.
  for (const id of ['drive-lane-centre', 'drive-lane-edge--1', 'drive-lane-edge-1'])
    if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', 'none');
  const kind = (k: string): maplibregl.ExpressionSpecification => [
    '==',
    ['get', 'kind'],
    k,
  ];
  for (const [id, extra, color] of [
    ['drive-surface-edge', 2.2, ROAD_EDGE],
    ['drive-surface', 1, ROAD_FILL],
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
    ['dash', MARKING, 0.16, [19, 38]],
    ['edge', MARKING, 0.16, null],
    ['centre', CENTRE_LINE, 0.3, null],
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

export function applyDriveStyle(map: maplibregl.Map): void {
  const style = map.getStyle();
  const vector = Object.entries(style.sources).find(([, s]) => s.type === 'vector');
  // The basemap is hidden, never removed: removing layers that other layers
  // refer to is an error, and hiding costs nothing.
  const before = style.layers.find((l) => l.type === 'symbol')?.id;
  for (const layer of style.layers) {
    if (layer.type === 'background') {
      map.setPaintProperty(layer.id, 'background-color', GROUND);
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
          WOOD,
          ['grass', 'farmland'],
          GRASS,
          GROUND,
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
      paint: { 'fill-color': GRASS, 'fill-opacity': 0.9 },
    },
    before,
  );
  map.addLayer(
    {
      id: 'drive-water',
      type: 'fill',
      source,
      'source-layer': 'water',
      paint: { 'fill-color': WATER },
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
      paint: { 'line-color': RAIL, 'line-width': metres(2.4), 'line-opacity': 0.85 },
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
        paint: { 'line-color': ROAD_EDGE, 'line-width': metres(road.width + EDGE_EXTRA) },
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
        paint: { 'line-color': ROAD_FILL, 'line-width': metres(road.width) },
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
        'line-color': MARKING,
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
          'line-color': MARKING,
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
          '#3b414b',
          40,
          '#525a67',
          150,
          '#7b8798',
        ],
        'fill-extrusion-height': ['coalesce', ['get', 'render_height'], 6],
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
        'fill-extrusion-opacity': 0.94,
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
        'line-color': 'rgba(190, 205, 225, 0.28)',
        'line-width': ['interpolate', ['linear'], ['zoom'], 15, 0.3, 18, 1],
      },
    },
    before,
  );

  // A light from the side, fixed to the screen rather than the map, so the same
  // faces stay bright as the camera turns with the bus.
  map.setLight({
    anchor: 'viewport',
    color: '#ffffff',
    intensity: 0.55,
    position: [1.4, 210, 45],
  });

  // Fog: distant geometry dissolves into the ground colour instead of ending at a
  // hard edge.
  map.setSky({
    'sky-color': GROUND,
    'horizon-color': GROUND,
    'fog-color': GROUND,
    'fog-ground-blend': 0.55,
    'horizon-fog-blend': 0.8,
    'sky-horizon-blend': 0.6,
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
): Promise<void> {
  let data: GeoJSON.FeatureCollection;
  try {
    const response = await fetch('/data/street-furniture.geojson');
    if (!response.ok) return;
    data = (await response.json()) as GeoJSON.FeatureCollection;
  } catch {
    return;
  }
  // The map may have been torn down while the file was loading.
  if (!map.getStyle() || map.getSource('street-furniture')) return;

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
}
