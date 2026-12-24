/** The 3D part of Drive: the vehicle, its path ribbon and the turn chevrons, drawn by
 *  Three.js inside a MapLibre custom layer.
 *
 *  The scene is in metres, x east, y north, z up, with its origin at the bus. That
 *  keeps every number small: Mercator coordinates straight into a 32-bit GPU float
 *  would snap vertices to a grid of a metre or more. */
import * as THREE from 'three';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { createCarFleet, type CarFleet, type CarPose } from './cars';
import { placement, type Placement } from './placement';
import type { Palette } from './driveStyle';
import type { RoadHeights } from './elevation';
import type { Frame } from './lanes';
import { createRoadLayer } from './roadLayer';
import type { Road } from '../lib/roads';
import { createBuildingLayer } from './buildingLayer';
import { createHazards, createStopBays, type BayPlace } from './stopBay';
import { createSignBoards } from './signBoards';
import type { ExitSign } from './signs';
import { createScenery, type Scenery } from './scenery';
import { loadVehicleModels } from './models';
import { buildDetailedTrolley } from './trolley';
import { BUS_LENGTH, TROLLEY_LENGTH, buildBus } from './vehicleLayer';

export const SCENE_LAYER_ID = 'drive-scene';

const RIBBON_WIDTH = 2.3;
const RIBBON_COLOR = 0x2f86ff;
const CHEVRONS = 5;

/** Metres east and north of the bus, with a compass heading in degrees. */
export interface ScenePoint {
  x: number;
  y: number;
  heading: number;
  /** Height of the road, and metres climbed per metre travelled. */
  z: number;
  slope: number;
}

export interface TurnSign {
  at: ScenePoint;
  side: 'left' | 'right';
  /** 0 hidden, 1 fully shown. */
  opacity: number;
}

interface MapLike {
  getCanvas: () => HTMLCanvasElement;
  getBearing: () => number;
  getPitch: () => number;
  triggerRepaint: () => void;
  getZoom: () => number;
  transform: { cameraToCenterDistance: number };
}

export interface SceneFrame {
  lon: number;
  lat: number;
  /** The same place in the route's own metres, for the scenery. */
  x: number;
  y: number;
  heading: number;
  z: number;
  slope: number;
  /** The view jumped here, as after a seek, rather than driving. */
  jumped: boolean;
  trolley: boolean;
  /** The stop ahead or being served, as an index into `setStops`, or -1. */
  stop: number;
  atStop: boolean;
  /** The road ahead, nearest first. */
  ribbon: readonly ScenePoint[];
  turn: TurnSign | null;
  /** Simulated, unlike the vehicle. */
  cars: readonly CarPose[];
}

const radians = (deg: number) => (deg * Math.PI) / 180;

/** A flat strip along a list of points that fades out toward its far end. */
function createRibbon() {
  const MAX = 128;
  const geometry = new THREE.BufferGeometry();
  const position = new THREE.BufferAttribute(new Float32Array(MAX * 2 * 3), 3);
  const color = new THREE.BufferAttribute(new Float32Array(MAX * 2 * 4), 4);
  const index: number[] = [];
  for (let i = 0; i < MAX - 1; i += 1) {
    const a = i * 2;
    index.push(a, a + 1, a + 2, a + 1, a + 3, a + 2);
  }
  geometry.setAttribute('position', position);
  geometry.setAttribute('color', color);
  geometry.setIndex(index);
  const mesh = new THREE.Mesh(
    geometry,
    new THREE.MeshBasicMaterial({
      vertexColors: true,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      toneMapped: false,
    }),
  );
  mesh.frustumCulled = false;
  const tint = new THREE.Color(RIBBON_COLOR);

  const update = (points: readonly ScenePoint[]) => {
    const n = Math.min(MAX, points.length);
    for (let i = 0; i < n; i += 1) {
      const p = points[i]!;
      const h = radians(p.heading);
      const rx = Math.cos(h) * (RIBBON_WIDTH / 2);
      const ry = -Math.sin(h) * (RIBBON_WIDTH / 2);
      position.setXYZ(i * 2, p.x - rx, p.y - ry, p.z + 0.08);
      position.setXYZ(i * 2 + 1, p.x + rx, p.y + ry, p.z + 0.08);
      const u = i / Math.max(1, n - 1);
      const alpha = 0.92 * (1 - u * u);
      color.setXYZW(i * 2, tint.r, tint.g, tint.b, alpha);
      color.setXYZW(i * 2 + 1, tint.r, tint.g, tint.b, alpha);
    }
    position.needsUpdate = true;
    color.needsUpdate = true;
    geometry.setDrawRange(0, Math.max(0, n - 1) * 6);
  };
  return { mesh, update };
}

/** A row of upright arrows standing at the corner, pointing the way the bus turns. */
function createChevrons() {
  const shape = new THREE.Shape();
  const [w, h, t] = [0.95, 1.25, 1.0];
  shape.moveTo(-w, h);
  shape.lineTo(-w + t, h);
  shape.lineTo(w, 0);
  shape.lineTo(-w + t, -h);
  shape.lineTo(-w, -h);
  shape.lineTo(w - t, 0);
  shape.closePath();
  const geometry = new THREE.ShapeGeometry(shape);
  // Stand it up: the shape's y becomes height.
  geometry.rotateX(Math.PI / 2);
  const group = new THREE.Group();
  const materials: THREE.MeshBasicMaterial[] = [];
  for (let i = 0; i < CHEVRONS; i += 1) {
    const material = new THREE.MeshBasicMaterial({
      color: 0xffffff,
      transparent: true,
      side: THREE.DoubleSide,
      depthWrite: false,
      toneMapped: false,
    });
    const back = new THREE.Mesh(
      geometry,
      new THREE.MeshBasicMaterial({
        color: RIBBON_COLOR,
        transparent: true,
        side: THREE.DoubleSide,
        depthWrite: false,
        toneMapped: false,
      }),
    );
    const front = new THREE.Mesh(geometry, material);
    back.scale.setScalar(1.22);
    back.position.set((i - (CHEVRONS - 1) / 2) * 1.9, 0.05, 0);
    front.position.set((i - (CHEVRONS - 1) / 2) * 1.9, 0, 0);
    back.renderOrder = 2;
    front.renderOrder = 3;
    group.add(back, front);
    materials.push(back.material as THREE.MeshBasicMaterial, material);
  }
  group.visible = false;

  const update = (turn: TurnSign | null) => {
    group.visible = turn !== null && turn.opacity > 0.01;
    if (!turn || !group.visible) return;
    group.position.set(turn.at.x, turn.at.y, turn.at.z + 3.4);
    group.rotation.z = -radians(turn.at.heading);
    // Mirrored, not turned round, so it still faces the bus.
    group.scale.x = turn.side === 'right' ? 1 : -1;
    for (const m of materials) m.opacity = turn.opacity * 0.95;
  };
  return { group, update };
}

/** A soft dark patch on the road, which is what makes a vehicle look like it is
 *  standing on it. Cheaper than a shadow map in a context MapLibre also draws to. */
export function contactShadow(length: number, width: number): THREE.Mesh {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const u = Math.abs((x + 0.5) / size - 0.5) * 2;
      const v = Math.abs((y + 0.5) / size - 0.5) * 2;
      const edge = Math.max(0, 1 - Math.max(0, (Math.max(u, v) - 0.55) / 0.45));
      data[(y * size + x) * 4 + 3] = Math.round(150 * edge * edge);
    }
  }
  const texture = new THREE.DataTexture(data, size, size);
  texture.needsUpdate = true;
  const mesh = new THREE.Mesh(
    new THREE.PlaneGeometry(width * 1.5, length * 1.18),
    new THREE.MeshBasicMaterial({ map: texture, transparent: true, depthWrite: false }),
  );
  mesh.position.z = 0.04;
  mesh.renderOrder = -1;
  return mesh;
}

export interface DriveScene {
  layer: {
    id: string;
    type: 'custom';
    renderingMode: '3d';
    onAdd: (map: MapLike, gl: WebGLRenderingContext | WebGL2RenderingContext) => void;
    render: (
      gl: WebGLRenderingContext | WebGL2RenderingContext,
      matrix: ArrayLike<number>,
    ) => void;
    onRemove: () => void;
  };
  update: (frame: SceneFrame) => void;
  setScenery: (scenery: Scenery) => void;
  /** Which tiles to read buildings from. Drawn until the next call. */
  setBuildings: (frame: Frame, tileUrl: string) => void;
  /** Call after `setRoads`: a kerb is not laid across a road. */
  setStops: (stops: readonly BayPlace[]) => void;
  setSigns: (signs: readonly ExitSign[]) => void;
  setRoads: (roads: readonly Road[], heights: RoadHeights, frame: Frame) => void;
}

export function createDriveScene(day: boolean, palette: Palette): DriveScene {
  const scene = new THREE.Scene();
  const camera = new THREE.PerspectiveCamera();
  let renderer: THREE.WebGLRenderer | null = null;
  let map: MapLike | null = null;
  let origin: Placement | null = null;
  let height = 0;
  let here: readonly [number, number] = [0, 0];

  scene.add(
    new THREE.HemisphereLight(
      day ? 0xdcebff : 0xffffff,
      day ? 0x9a917c : 0x555b63,
      day ? 1.7 : 1.5,
    ),
  );
  const sun = new THREE.DirectionalLight(day ? 0xfff1d8 : 0xffffff, day ? 2.8 : 2.2);
  sun.position.set(-0.5, -0.45, 1);
  scene.add(sun);

  // The plain bus stands in until the imported one arrives, or for good if it cannot.
  const bus = new THREE.Group();
  const standIn = buildBus();
  bus.add(standIn, contactShadow(BUS_LENGTH, 2.6));
  const trolley = buildDetailedTrolley();
  trolley.add(contactShadow(TROLLEY_LENGTH, 2.7));
  const vehicle = new THREE.Group();
  vehicle.add(bus, trolley);
  const ribbon = createRibbon();
  const chevrons = createChevrons();
  const world = new THREE.Group();
  const scenery = createScenery();
  const roads = createRoadLayer(palette);
  const signs = createSignBoards();
  const bays = createStopBays(palette);
  const busHazards = createHazards(2.5, BUS_LENGTH);
  bus.add(busHazards.group);
  const buildings = createBuildingLayer(day, () => map?.triggerRepaint());
  // Turned to the road's slope first and its heading second.
  vehicle.rotation.order = 'ZXY';
  world.add(
    buildings.group,
    roads.group,
    signs.group,
    bays.group,
    scenery.group,
    ribbon.mesh,
    vehicle,
    chevrons.group,
  );
  let fleet: CarFleet | null = null;
  let cars: readonly CarPose[] = [];
  loadVehicleModels()
    .then((models) => {
      bus.remove(standIn);
      bus.add(models.bus);
      fleet = createCarFleet(models, contactShadow(4.8, 1.9));
      fleet.update(cars);
      world.add(fleet.group);
      map?.triggerRepaint();
    })
    .catch((cause: unknown) => {
      console.warn('Drive: vehicle models unavailable, so no cars are drawn', cause);
    });
  world.visible = false;
  scene.add(world);

  const toMercator = new THREE.Matrix4();
  const up = new THREE.Vector3(0, 0, 1);

  return {
    layer: {
      id: SCENE_LAYER_ID,
      type: 'custom',
      renderingMode: '3d',
      onAdd(m, gl) {
        map = m;
        renderer = new THREE.WebGLRenderer({
          canvas: m.getCanvas(),
          context: gl,
          antialias: true,
        });
        // MapLibre owns the framebuffer and clears it; Three must not.
        renderer.autoClear = false;
      },
      render(_gl, matrix) {
        if (!renderer || !map || !origin) return;
        renderer.resetState();
        // Here and not in update(), so the city keeps filling in while paused.
        if (buildings.update(here[0], here[1])) map.triggerRepaint();
        if (!scene.environment) {
          // Something for paint and glass to reflect. Made once, on the first frame,
          // because it needs the GL context in a known state.
          const pmrem = new THREE.PMREMGenerator(renderer);
          scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
          scene.environmentIntensity = day ? 0.6 : 0.45;
          pmrem.dispose();
          renderer.resetState();
        }
        // MapLibre hands over one matrix, projection and view together. Reflections
        // need to know where the camera is, so the view is rebuilt from the map's own
        // pitch and bearing and divided back out of it.
        const pixelsPerMetre = origin.scale * 512 * 2 ** map.getZoom();
        const distance = map.transform.cameraToCenterDistance / pixelsPerMetre;
        const pitch = radians(map.getPitch());
        const facing = radians(map.getBearing());
        // With the bus on a bridge the map is aimed at the ground beyond it: camera.ts.
        const ahead = height * Math.tan(pitch);
        const [aimX, aimY] = [Math.sin(facing) * ahead, Math.cos(facing) * ahead];
        camera.up.copy(up);
        camera.position.set(
          aimX - Math.sin(facing) * Math.sin(pitch) * distance,
          aimY - Math.cos(facing) * Math.sin(pitch) * distance,
          Math.cos(pitch) * distance,
        );
        camera.lookAt(aimX, aimY, 0);
        camera.updateMatrixWorld();
        const k = origin.scale;
        toMercator.makeScale(k, -k, k).setPosition(origin.x, origin.y, 0);
        camera.projectionMatrix
          .fromArray(matrix as number[])
          .multiply(toMercator)
          .multiply(camera.matrixWorld);
        camera.projectionMatrixInverse.copy(camera.projectionMatrix).invert();
        renderer.render(scene, camera);
      },
      onRemove() {
        renderer?.dispose();
        renderer = null;
        map = null;
      },
    },
    update(frame) {
      origin = placement(frame.lon, frame.lat, frame.heading);
      vehicle.rotation.z = -origin.heading;
      vehicle.rotation.x = Math.atan(frame.slope);
      vehicle.position.z = frame.z;
      height = frame.z;
      roads.update(frame.x, frame.y, frame.jumped);
      bus.visible = !frame.trolley;
      trolley.visible = frame.trolley;
      ribbon.update(frame.ribbon);
      chevrons.update(frame.turn);
      cars = frame.cars;
      fleet?.update(cars);
      scenery.update(frame.x, frame.y);
      signs.update(frame.x, frame.y);
      bays.update(frame.x, frame.y, frame.stop, frame.atStop);
      busHazards.update(frame.atStop);
      here = [frame.x, frame.y];
      world.visible = true;
      map?.triggerRepaint();
    },
    setRoads(next, heights, frame) {
      roads.set(next, heights, frame);
      map?.triggerRepaint();
    },
    setBuildings(frame, tileUrl) {
      buildings.set(frame, tileUrl);
      map?.triggerRepaint();
    },
    setStops(next) {
      bays.set(next, roads.covers);
      map?.triggerRepaint();
    },
    setSigns(next) {
      signs.set(next);
    },
    setScenery(next) {
      scenery.set(next);
      map?.triggerRepaint();
    },
  };
}
