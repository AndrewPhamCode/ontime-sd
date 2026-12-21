/** Lift OpenFreeMap's dark style toward Apple Maps' dark mode.
 *
 *  The stock style puts roads (#181818) on a near-black ground (#0c0c0c), which
 *  is unreadable on a laptop screen outside a dark room, and draws buildings flat.
 *  This raises the contrast of land, water, parks and roads, brightens the
 *  labels, and adds extruded buildings so the tilted view works in dark mode as
 *  it does in light. Colours are edits to the loaded style, not a fork of it, so
 *  upstream style fixes still arrive; a layer that has been renamed upstream is
 *  skipped rather than throwing. */

import type { Map as MapLibreMap } from 'maplibre-gl';

const PAINT: [string, string, string][] = [
  ['background', 'background-color', '#1f1f21'],
  ['landuse_residential', 'fill-color', '#242426'],
  ['landcover_wood', 'fill-color', '#25302a'],
  ['landuse_park', 'fill-color', '#25302a'],
  ['water', 'fill-color', '#16283a'],
  ['waterway', 'line-color', '#16283a'],
  ['building', 'fill-color', '#2c2c2f'],
  ['highway_path', 'line-color', '#3a3a3d'],
  ['highway_minor', 'line-color', '#3d3d41'],
  ['highway_major_inner', 'line-color', '#56565b'],
  ['highway_major_subtle', 'line-color', '#46464a'],
  ['highway_major_casing', 'line-color', 'rgba(0,0,0,0.35)'],
  ['highway_motorway_inner', 'line-color', '#6e6e74'],
  ['highway_motorway_subtle', 'line-color', '#46464a'],
  ['highway_motorway_casing', 'line-color', 'rgba(0,0,0,0.35)'],
  ['highway_name_other', 'text-color', '#a1a1a6'],
  ['highway_name_motorway', 'text-color', '#a1a1a6'],
  ['place_other', 'text-color', '#c7c7cc'],
  ['place_suburb', 'text-color', '#c7c7cc'],
  ['place_village', 'text-color', '#c7c7cc'],
  ['place_town', 'text-color', '#d1d1d6'],
  ['place_city', 'text-color', '#e5e5ea'],
  ['place_city_large', 'text-color', '#e5e5ea'],
  ['water_name', 'text-color', '#6f8fb0'],
];

export function tuneDark(map: MapLibreMap): void {
  for (const [layer, property, value] of PAINT) {
    if (map.getLayer(layer)) map.setPaintProperty(layer, property, value);
  }

  if (map.getLayer('building-3d')) return;
  // Under the first label, so extruded buildings never cover a street name.
  const firstLabel = map.getStyle().layers.find((layer) => layer.type === 'symbol')?.id;
  map.addLayer(
    {
      id: 'building-3d',
      type: 'fill-extrusion',
      source: 'openmaptiles',
      'source-layer': 'building',
      minzoom: 14,
      filter: ['!', ['has', 'hide_3d']],
      paint: {
        'fill-extrusion-base': ['get', 'render_min_height'],
        'fill-extrusion-color': '#3a3a3e',
        'fill-extrusion-height': ['get', 'render_height'],
        'fill-extrusion-opacity': 0.85,
      },
    },
    firstLabel,
  );
}
