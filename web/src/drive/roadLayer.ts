/** Raised roads and freeway barriers, built around the bus as it goes.
 *
 *  A 60 km route has far too many decks to build at once, so roads are grouped into
 *  squares and a square is built when the bus comes near and dropped once it is far
 *  behind. One square is built per frame at most, so a new one never causes a stall. */
import * as THREE from 'three';
import type { Road } from '../lib/roads';
import type { RoadHeights } from './elevation';
import { toLocal, type Frame } from './lanes';
import {
  RoadIndex,
  addRoad,
  emptyChunk,
  isFreeway,
  type Rgb,
  type RoadPalette,
  type Triangles,
} from './roadMesh';

const SQUARE = 400;
const BUILD_WITHIN = 1300;
const DROP_BEYOND = 1900;

export interface RoadColors {
  road: string;
  freeway: string;
  shoulder: string;
  roadEdge: string;
  marking: string;
  centreLine: string;
  concrete: string;
  earth: string;
}

/** Colours as the plain sRGB the map's own layers use, so a deck matches the road it
 *  joins. Three.js works in linear light, hence the conversion. */
function rgb(css: string): Rgb {
  const c = new THREE.Color().setStyle(
    css.replace(/rgba\(([^,]+,[^,]+,[^,]+),[^)]+\)/, 'rgb($1)'),
  );
  return [c.r, c.g, c.b];
}

interface Square {
  cx: number;
  cy: number;
  roads: Road[];
  group: THREE.Group | null;
}

export function createRoadLayer(colors: RoadColors) {
  const group = new THREE.Group();
  const palette: RoadPalette = {
    surface: rgb(colors.road),
    freeway: rgb(colors.freeway),
    shoulder: rgb(colors.shoulder),
    kerb: rgb(colors.roadEdge),
    marking: rgb(colors.marking),
    centre: rgb(colors.centreLine),
    concrete: rgb(colors.concrete),
    earth: rgb(colors.earth),
  };
  // Pushed apart in depth, so the paint never flickers against the road it lies on.
  const flat = (offset: number) =>
    new THREE.MeshBasicMaterial({
      vertexColors: true,
      side: THREE.DoubleSide,
      toneMapped: false,
      polygonOffset: true,
      polygonOffsetFactor: offset,
      polygonOffsetUnits: offset * 2,
    });
  const materials = {
    under: flat(2),
    surface: flat(1),
    paint: flat(-1),
    solid: new THREE.MeshLambertMaterial({ vertexColors: true, side: THREE.DoubleSide }),
    shade: new THREE.MeshBasicMaterial({
      color: 0x000000,
      transparent: true,
      opacity: 0.3,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
  };

  let squares: Square[] = [];
  let context: { heights: RoadHeights; index: RoadIndex; frame: Frame } | null = null;

  const drop = (s: Square) => {
    if (!s.group) return;
    group.remove(s.group);
    s.group.traverse((o) => {
      if (o instanceof THREE.Mesh) (o.geometry as THREE.BufferGeometry).dispose();
    });
    s.group = null;
  };

  const build = (s: Square) => {
    const chunk = emptyChunk();
    for (const road of s.roads)
      addRoad(chunk, road, context!.heights, context!.index, context!.frame, palette);
    s.group = new THREE.Group();
    for (const [name, t] of Object.entries(chunk) as [
      keyof typeof materials,
      Triangles,
    ][]) {
      if (t.position.length === 0) continue;
      // Held relative to the square's own corner, which keeps the floats small.
      const position = new Float32Array(t.position.length);
      for (let i = 0; i < position.length; i += 3) {
        position[i] = t.position[i]! - s.cx;
        position[i + 1] = t.position[i + 1]! - s.cy;
        position[i + 2] = t.position[i + 2]!;
      }
      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.BufferAttribute(position, 3));
      geometry.setAttribute('color', new THREE.Float32BufferAttribute(t.color, 3));
      if (t.normal.length > 0)
        geometry.setAttribute('normal', new THREE.Float32BufferAttribute(t.normal, 3));
      const mesh = new THREE.Mesh(geometry, materials[name]);
      if (name === 'shade') mesh.renderOrder = -2;
      s.group.add(mesh);
    }
    group.add(s.group);
  };

  return {
    group,
    set(roads: readonly Road[], heights: RoadHeights, frame: Frame) {
      squares.forEach(drop);
      context = { heights, index: new RoadIndex(roads, heights, frame), frame };
      const byId = new Map<string, Square>();
      for (const road of roads) {
        if (!isFreeway(road) && heights.raised(road).length === 0) continue;
        const [x, y] = toLocal(frame, road.line[Math.floor(road.line.length / 2)]!);
        const [i, j] = [Math.floor(x / SQUARE), Math.floor(y / SQUARE)];
        const id = `${i},${j}`;
        const at = byId.get(id);
        if (at) at.roads.push(road);
        else
          byId.set(id, {
            cx: (i + 0.5) * SQUARE,
            cy: (j + 0.5) * SQUARE,
            roads: [road],
            group: null,
          });
      }
      squares = [...byId.values()];
    },
    /** Whether any road's surface is at ground level at a point. */
    covers(x: number, y: number): boolean {
      return context?.index.covered(x, y, null, -1, 1) ?? false;
    },
    /** Place everything relative to a bus at (x, y). `all` builds every near square now,
     *  for a seek, where the choice is a short wait or a road that is not there. */
    update(x: number, y: number, all: boolean) {
      let nearest: Square | null = null;
      let best = BUILD_WITHIN;
      for (const s of squares) {
        const d = Math.hypot(s.cx - x, s.cy - y);
        if (s.group) {
          if (d > DROP_BEYOND) drop(s);
          else s.group.position.set(s.cx - x, s.cy - y, 0);
        } else if (d < BUILD_WITHIN && all) {
          build(s);
          s.group!.position.set(s.cx - x, s.cy - y, 0);
        } else if (d < best) {
          best = d;
          nearest = s;
        }
      }
      if (nearest) {
        build(nearest);
        nearest.group!.position.set(nearest.cx - x, nearest.cy - y, 0);
      }
    },
  };
}
