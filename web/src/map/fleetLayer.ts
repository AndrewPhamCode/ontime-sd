/** Every live vehicle as a 3D bus or trolley on the main map.
 *
 *  Reuses the Drive models (drive/vehicleLayer.ts) but draws many of them from
 *  one Three.js scene inside a single MapLibre custom layer. Each vehicle is a
 *  clone of a prototype: Object3D.clone() shares geometry and materials, so a
 *  hundred buses cost a hundred transforms, not a hundred copies of the mesh.
 *
 *  Drive draws one bus at true-ish size from a chase camera. On the main map the
 *  camera is far higher, where a true-size bus is a few pixels, so the model is
 *  scaled to keep a roughly constant on-screen length (see `multiplier`). That is
 *  a presentation choice, not data: positions and headings are untouched.
 *
 *  Loaded with import(), so Three.js stays out of the main map's first bundle. */
import * as THREE from 'three';
import { BUS_LENGTH, TROLLEY_LENGTH, buildBus, buildTrolley } from '../drive/vehicleLayer';
import { placement } from '../drive/placement';

import { FLEET_MIN_ZOOM, multiplier } from './fleetMath';

export const FLEET_LAYER_ID = 'fleet-3d';

/** Width and height are drawn this much larger than length. A real bus seen from
 *  high above is a thin stick; a chunkier one reads as a bus at the sizes this
 *  map uses. Length, position and heading stay true. */
const GIRTH = 1.5;

/** A cap so a pathological feed cannot ask the GPU for thousands of draws. */
const MAX_DRAWN = 160;

export interface FleetVehicle {
  lon: number;
  lat: number;
  /** Degrees clockwise from north. */
  heading: number;
  trolley: boolean;
}

interface MapLike {
  getCanvas: () => HTMLCanvasElement;
  getZoom: () => number;
  getBounds: () => {
    getWest: () => number;
    getEast: () => number;
    getSouth: () => number;
    getNorth: () => number;
  };
  triggerRepaint: () => void;
}

export function createFleetLayer() {
  const scene = new THREE.Scene();
  const camera = new THREE.Camera();
  let renderer: THREE.WebGLRenderer | null = null;
  let mapRef: MapLike | null = null;
  let vehicles: readonly FleetVehicle[] = [];

  scene.add(new THREE.AmbientLight(0xffffff, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.4);
  sun.position.set(-0.4, -0.6, 1).normalize();
  scene.add(sun);

  const busProto = buildBus();
  const trolleyProto = buildTrolley();
  const pools = { bus: [] as THREE.Group[], trolley: [] as THREE.Group[] };

  const translation = new THREE.Matrix4();
  const scaling = new THREE.Matrix4();
  const rotation = new THREE.Matrix4();
  const model = new THREE.Matrix4();

  const take = (kind: 'bus' | 'trolley', index: number): THREE.Group => {
    const pool = pools[kind];
    let object = pool[index];
    if (!object) {
      object = (kind === 'bus' ? busProto : trolleyProto).clone();
      object.matrixAutoUpdate = false;
      pool[index] = object;
      scene.add(object);
    }
    return object;
  };

  return {
    layer: {
      id: FLEET_LAYER_ID,
      type: 'custom' as const,
      renderingMode: '3d' as const,
      onAdd(map: MapLike, gl: WebGLRenderingContext | WebGL2RenderingContext) {
        mapRef = map;
        renderer = new THREE.WebGLRenderer({
          canvas: map.getCanvas(),
          context: gl,
          antialias: true,
        });
        // MapLibre owns the framebuffer and clears it; Three must not.
        renderer.autoClear = false;
      },
      render(_gl: unknown, matrix: ArrayLike<number>) {
        if (!renderer || !mapRef) return;
        const zoom = mapRef.getZoom();
        for (const pool of [pools.bus, pools.trolley])
          for (const o of pool) o.visible = false;
        if (zoom < FLEET_MIN_ZOOM) return;

        // Only what is on screen, with a margin so a bus at the edge is not clipped.
        const bounds = mapRef.getBounds();
        const padLon = (bounds.getEast() - bounds.getWest()) * 0.1;
        const padLat = (bounds.getNorth() - bounds.getSouth()) * 0.1;

        let busCount = 0;
        let trolleyCount = 0;
        let drawn = 0;
        for (const v of vehicles) {
          if (drawn >= MAX_DRAWN) break;
          if (
            v.lon < bounds.getWest() - padLon ||
            v.lon > bounds.getEast() + padLon ||
            v.lat < bounds.getSouth() - padLat ||
            v.lat > bounds.getNorth() + padLat
          )
            continue;

          const object = v.trolley
            ? take('trolley', trolleyCount++)
            : take('bus', busCount++);
          const pose = placement(v.lon, v.lat, v.heading);
          // Same order as the Drive layer: translate to the vehicle, scale metres
          // into Mercator units (y negated, Mercator y points south), then turn.
          const k =
            pose.scale * multiplier(zoom, v.lat, v.trolley ? TROLLEY_LENGTH : BUS_LENGTH);
          translation.makeTranslation(pose.x, pose.y, 0);
          scaling.makeScale(k * GIRTH, -k, k * GIRTH);
          rotation.makeRotationZ(-pose.heading);
          model.multiplyMatrices(translation, scaling).multiply(rotation);
          object.matrix.copy(model);
          object.matrixWorldNeedsUpdate = true;
          object.visible = true;
          drawn += 1;
        }

        camera.projectionMatrix.fromArray(matrix as number[]);
        renderer.resetState();
        renderer.render(scene, camera);
      },
      onRemove() {
        renderer?.dispose();
        renderer = null;
        mapRef = null;
      },
    },
    setVehicles(next: readonly FleetVehicle[]) {
      vehicles = next;
      mapRef?.triggerRepaint();
    },
  };
}

export type FleetLayer = ReturnType<typeof createFleetLayer>;
