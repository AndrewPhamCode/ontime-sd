/** Buildings with windows, built around the bus from the same tiles as the map.
 *
 *  The map can only extrude a footprint in one flat colour. This reads the footprints
 *  itself and hands them to Three.js, where a shader can draw windows on the walls. The
 *  browser already has the tile cached, so asking for it again costs no download. */
import { VectorTile } from '@mapbox/vector-tile';
import Pbf from 'pbf';
import * as THREE from 'three';
import type { LonLat } from '../lib/replay';
import {
  addBuilding,
  emptyMesh,
  signedArea,
  type Footprint,
  type Point,
} from './buildingMesh';
import { toLocal, toLonLat, type Frame } from './lanes';
import { noiseAt } from './scenery';

const TILE_ZOOM = 14;
const SQUARE = 300;
const BUILD_WITHIN = 1100;
const DROP_BEYOND = 1500;
/** A tile is about 2 km across, so this keeps the ones around the bus. */
const FETCH_WITHIN = 1300;

const VERTEX_HEAD = /* glsl */ `
attribute vec4 wall;
attribute vec2 look;
varying vec4 vWall;
varying vec2 vLook;
`;

const FRAGMENT_HEAD = /* glsl */ `
uniform float night;
varying vec4 vWall;
varying vec2 vLook;

float hash(vec2 p) { return fract(sin(dot(p, vec2(12.9898, 78.233))) * 43758.5453); }

// 1 inside [low, high] of a repeating cell, softened over one pixel.
float band(float v, float low, float high, float soft) {
  return smoothstep(low - soft, low + soft, v) * (1.0 - smoothstep(high - soft, high + soft, v));
}
`;

/** Decides, for a point on a wall, whether it is glass and whether a light is on. */
const FRAGMENT_COLOR = /* glsl */ `
float glass = 0.0;
float lit = 0.0;
if (vWall.z > 1.5 && vLook.x > 0.5) {
  bool house = vLook.x < 1.5;
  bool tower = vLook.x > 2.5;
  float top = vWall.w - (house ? 0.3 : tower ? 1.8 : 1.3);
  float street = house ? 0.0 : min(4.4, top);
  bool shop = vWall.y < street;
  float bay = house ? 3.4 : shop ? 5.2 : tower ? 2.6 + fract(vLook.y * 9.0) : 3.2;
  float bays = max(1.0, floor(vWall.z / bay));
  float floors = shop ? 1.0 : max(1.0, floor((top - street) / (house ? 2.9 : 3.5)));
  float floorHeight = shop ? street : (top - street) / floors;
  vec2 cell = vec2(vWall.x / vWall.z * bays, (vWall.y - (shop ? 0.0 : street)) / floorHeight);
  vec2 f = fract(cell);
  vec2 soft = clamp(fwidth(cell), 0.004, 0.5);
  vec4 pane = house ? vec4(0.3, 0.7, 0.36, 0.78)
    : shop ? vec4(0.07, 0.93, 0.1, 0.74)
    : tower ? (fract(vLook.y * 5.0) < 0.5 ? vec4(0.06, 0.94, 0.12, 0.9) : vec4(0.0, 1.0, 0.3, 0.86))
    : vec4(0.2, 0.8, 0.28, 0.76);
  glass = band(f.x, pane.x, pane.y, soft.x) * band(f.y, pane.z, pane.w, soft.y);
  // Far off, windows are smaller than a pixel. Fade to their average so they do not shimmer.
  float average = (pane.y - pane.x) * (pane.w - pane.z);
  glass = mix(glass, average, smoothstep(0.35, 0.8, max(soft.x, soft.y)));
  if (vWall.y > top || vWall.z < bay * 0.6) glass = 0.0;
  float id = hash(floor(cell) + vLook.y * 91.0 + (shop ? 7.0 : 0.0));
  lit = step(shop ? 0.35 : tower ? 0.55 : 0.68, id);
  vec3 view = normalize(vViewPosition);
  float grazing = pow(1.0 - abs(dot(view, normalize(vNormal))), 2.0);
  vec3 pale = tower ? vec3(0.30, 0.42, 0.52) : vec3(0.16, 0.21, 0.26);
  vec3 pane3 = mix(pale * (0.75 + 0.5 * id), vec3(0.62, 0.74, 0.84), 0.2 + 0.6 * grazing);
  diffuseColor.rgb = mix(diffuseColor.rgb, mix(pane3, vec3(0.03, 0.04, 0.06), night), glass);
  // An awning over a shop front and a sill line between floors: the shadows that make a
  // wall look built instead of printed.
  if (!house && shop) diffuseColor.rgb *= 1.0 - 0.45 * band(vWall.y / street, 0.78, 0.86, 0.02);
  if (!house && !shop) diffuseColor.rgb *= 1.0 - 0.18 * (1.0 - glass) * (1.0 - smoothstep(0.05, 0.05 + soft.y, f.y));
}
// Darker at the foot, where less sky reaches.
if (vWall.z > 0.0) diffuseColor.rgb *= 0.72 + 0.28 * smoothstep(0.0, 9.0, vWall.y);
`;

const FRAGMENT_LIGHT = /* glsl */ `
totalEmissiveRadiance += night * glass * lit * mix(vec3(0.95, 0.68, 0.34), vec3(0.7, 0.8, 0.9), step(0.8, vLook.y)) * 0.8;
`;

function facadeMaterial(day: boolean): THREE.Material {
  const material = new THREE.MeshLambertMaterial({ vertexColors: true });
  material.color.setScalar(day ? 1 : 0.34);
  // Light and dark panes come from the shader above, not the sky map on the vehicles.
  material.envMapIntensity = 0;
  material.onBeforeCompile = (shader) => {
    shader.uniforms['night'] = { value: day ? 0 : 1 };
    shader.vertexShader =
      VERTEX_HEAD +
      shader.vertexShader.replace(
        '#include <begin_vertex>',
        '#include <begin_vertex>\nvWall = wall;\nvLook = look;',
      );
    shader.fragmentShader =
      FRAGMENT_HEAD +
      shader.fragmentShader
        .replace(
          '#include <color_fragment>',
          `#include <color_fragment>\n${FRAGMENT_COLOR}`,
        )
        .replace(
          '#include <emissivemap_fragment>',
          `#include <emissivemap_fragment>\n${FRAGMENT_LIGHT}`,
        );
  };
  return material;
}

function tileOf([lon, lat]: LonLat): [number, number] {
  const n = 2 ** TILE_ZOOM;
  const a = (lat * Math.PI) / 180;
  return [
    ((lon + 180) / 360) * n,
    ((1 - Math.log(Math.tan(a) + 1 / Math.cos(a)) / Math.PI) / 2) * n,
  ];
}

/** Every footprint a tile owns, in the route's metres. Tiles overlap a little, so one
 *  that straddles an edge belongs to the tile its middle is in. */
export function readFootprints(
  data: ArrayBuffer,
  x: number,
  y: number,
  frame: Frame,
): Footprint[] {
  const layer = new VectorTile(new Pbf(data)).layers['building'];
  const out: Footprint[] = [];
  if (!layer) return out;
  const n = 2 ** TILE_ZOOM;
  const local = (px: number, py: number): Point => {
    const lon = ((x + px / layer.extent) / n) * 360 - 180;
    const m = Math.PI * (1 - (2 * (y + py / layer.extent)) / n);
    return toLocal(frame, [lon, (Math.atan(Math.sinh(m)) * 180) / Math.PI]);
  };
  for (let i = 0; i < layer.length; i += 1) {
    const feature = layer.feature(i);
    if (feature.properties['hide_3d']) continue;
    const height = Number(feature.properties['render_height'] ?? 5);
    const base = Number(feature.properties['render_min_height'] ?? 0);
    let current: { rings: Point[][]; owned: boolean } | null = null;
    const close = () => {
      if (current?.owned) out.push({ rings: current.rings, height, base });
    };
    for (const ring of feature.loadGeometry()) {
      // Repeats its first point at the end.
      const raw = ring.slice(0, -1).map((p): Point => [p.x, p.y]);
      if (raw.length < 3) continue;
      const points = raw.map(([px, py]) => local(px, py));
      // Tiles count y downwards, so an outer ring has positive area there.
      if (signedArea(raw) > 0) {
        close();
        const [cx, cy] = [0, 1].map((k) => raw.reduce((s, p) => s + p[k]!, 0) / raw.length);
        const inside = (v: number) => v >= 0 && v < layer.extent;
        current = { rings: [points], owned: inside(cx!) && inside(cy!) };
      } else current?.rings.push(points);
    }
    close();
  }
  return out;
}

interface Square {
  cx: number;
  cy: number;
  buildings: Footprint[];
  mesh: THREE.Mesh | null;
}

export function createBuildingLayer(day: boolean, changed: () => void) {
  const group = new THREE.Group();
  const material = facadeMaterial(day);
  let frame: Frame | null = null;
  let tileUrl: string | null = null;
  /** Tiles asked for, so each is read once per trip. */
  const asked = new Set<string>();
  const squares = new Map<string, Square>();

  const drop = (s: Square) => {
    if (!s.mesh) return;
    group.remove(s.mesh);
    s.mesh.geometry.dispose();
    s.mesh = null;
  };

  const build = (s: Square) => {
    const m = emptyMesh();
    for (const b of s.buildings) {
      const [x, y] = b.rings[0]![0]!;
      addBuilding(m, b, noiseAt(Math.round(x), Math.round(y)));
    }
    const position = Float32Array.from(m.position, (v, i) =>
      i % 3 === 0 ? v - s.cx : i % 3 === 1 ? v - s.cy : v,
    );
    const c = new THREE.Color();
    const color = new Float32Array(m.color.length);
    for (let i = 0; i < color.length; i += 3) {
      c.setRGB(m.color[i]!, m.color[i + 1]!, m.color[i + 2]!, THREE.SRGBColorSpace);
      c.toArray(color, i);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(position, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(m.normal, 3));
    g.setAttribute('color', new THREE.BufferAttribute(color, 3));
    g.setAttribute('wall', new THREE.Float32BufferAttribute(m.wall, 4));
    g.setAttribute('look', new THREE.Float32BufferAttribute(m.look, 2));
    s.mesh = new THREE.Mesh(g, material);
    group.add(s.mesh);
  };

  const fetchTile = async (x: number, y: number) => {
    const key = `${x},${y}`;
    if (asked.has(key) || !tileUrl || !frame) return;
    asked.add(key);
    const wanted = frame;
    const url = tileUrl
      .replace('{z}', String(TILE_ZOOM))
      .replace('{x}', String(x))
      .replace('{y}', String(y));
    try {
      const response = await fetch(url);
      if (!response.ok) throw new Error(String(response.status));
      const data = await response.arrayBuffer();
      if (frame !== wanted) return; // A different trip was picked meanwhile.
      for (const b of readFootprints(data, x, y, wanted)) {
        const [px, py] = b.rings[0]![0]!;
        const [i, j] = [Math.floor(px / SQUARE), Math.floor(py / SQUARE)];
        const id = `${i},${j}`;
        let s = squares.get(id);
        if (!s) {
          s = {
            cx: (i + 0.5) * SQUARE,
            cy: (j + 0.5) * SQUARE,
            buildings: [],
            mesh: null,
          };
          squares.set(id, s);
        }
        s.buildings.push(b);
        // A square on a tile edge gets some from each. Rebuild it with both.
        drop(s);
      }
      changed();
    } catch (cause) {
      console.warn('Drive: buildings unavailable for a tile', cause);
      if (frame === wanted) asked.delete(key);
    }
  };

  return {
    group,
    set(next: Frame, url: string) {
      squares.forEach(drop);
      squares.clear();
      asked.clear();
      frame = next;
      tileUrl = url;
    },
    /** Place everything relative to a bus at (x, y). True while squares remain to build. */
    update(x: number, y: number): boolean {
      if (!frame) return false;
      const west = tileOf(toLonLat(frame, x - FETCH_WITHIN, y + FETCH_WITHIN));
      const east = tileOf(toLonLat(frame, x + FETCH_WITHIN, y - FETCH_WITHIN));
      for (let i = Math.floor(west[0]); i <= Math.floor(east[0]); i += 1)
        for (let j = Math.floor(west[1]); j <= Math.floor(east[1]); j += 1)
          void fetchTile(i, j);

      let nearest: Square | null = null;
      let best = BUILD_WITHIN;
      let waiting = 0;
      for (const s of squares.values()) {
        const d = Math.hypot(s.cx - x, s.cy - y);
        if (s.mesh) {
          if (d > DROP_BEYOND) drop(s);
        } else if (d < BUILD_WITHIN) {
          waiting += 1;
          if (d < best) {
            best = d;
            nearest = s;
          }
        }
      }
      if (nearest) build(nearest);
      for (const s of squares.values()) s.mesh?.position.set(s.cx - x, s.cy - y, 0);
      return waiting > 1;
    },
  };
}
