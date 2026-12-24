/** Upright things beside the road: trees, traffic signals and bus stop signs.
 *
 *  Their positions are real, from OpenStreetMap and the MTS schedule. Their shapes are
 *  generic. Signals are drawn unlit, because nothing we have records their state. */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { ScenePoint } from './scene';

export interface Scenery {
  /** Metres east and north in the route's frame. */
  trees: readonly (readonly [number, number])[];
  /** At the right kerb, facing the bus. `reach` is how far the arm goes over the road. */
  signals: readonly (ScenePoint & { reach: number })[];
  stops: readonly ScenePoint[];
}

const RANGE = 320;
/** Instances are re-picked after the bus has moved this far, not every frame. */
const REFRESH = 30;
const MAX_TREES = 700;
const MAX_POSTS = 48;

function colored(geometry: THREE.BufferGeometry, color: number): THREE.BufferGeometry {
  const flat = geometry.index ? geometry.toNonIndexed() : geometry;
  const c = new THREE.Color(color);
  const n = flat.getAttribute('position').count;
  const colors = new Float32Array(n * 3);
  for (let i = 0; i < n; i += 1) colors.set([c.r, c.g, c.b], i * 3);
  flat.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  flat.deleteAttribute('uv');
  return flat;
}

/** Repeatable noise from a position, so a tree looks the same each time it appears. */
export function noiseAt(x: number, y: number): number {
  const v = Math.sin(x * 12.9898 + y * 78.233) * 43758.5453;
  return v - Math.floor(v);
}

function treeGeometry(): THREE.BufferGeometry {
  const clump = (r: number, x: number, y: number, z: number, color: number) => {
    const g = new THREE.IcosahedronGeometry(r, 2);
    const p = g.getAttribute('position');
    for (let i = 0; i < p.count; i += 1) {
      const k =
        0.86 + 0.28 * noiseAt(Math.round(p.getX(i) * 50), Math.round(p.getZ(i) * 50));
      p.setXYZ(i, p.getX(i) * k, p.getY(i) * k, p.getZ(i) * k * 0.88);
    }
    g.computeVertexNormals();
    return colored(g.translate(x, y, z), color);
  };
  return mergeGeometries([
    colored(
      new THREE.CylinderGeometry(0.13, 0.2, 2.6, 7)
        .rotateX(Math.PI / 2)
        .translate(0, 0, 1.3),
      0x5d4a38,
    ),
    clump(1.75, 0, 0, 4.1, 0x5f8745),
    clump(1.25, 1.0, 0.5, 3.5, 0x55793d),
    clump(1.2, -0.9, -0.6, 3.6, 0x6a924c),
  ]);
}

/** A pole with the arm drawn one metre long, stretched to each signal's reach. */
function signalParts() {
  const metal = 0x5a6068;
  const pole = colored(
    new THREE.CylinderGeometry(0.11, 0.15, 6, 10).rotateX(Math.PI / 2).translate(0, 0, 3),
    metal,
  );
  const arm = colored(
    new THREE.CylinderGeometry(0.07, 0.09, 1, 8)
      .rotateZ(Math.PI / 2)
      .translate(-0.5, 0, 5.8),
    metal,
  );
  const head = [colored(new THREE.BoxGeometry(0.42, 0.26, 1.15), 0x17191c)];
  [0x4a1a18, 0x4d3a12, 0x163d25].forEach((color, i) => {
    head.push(
      colored(
        new THREE.CylinderGeometry(0.13, 0.13, 0.04, 16).translate(
          0,
          -0.15,
          0.35 - i * 0.35,
        ),
        color,
      ),
    );
  });
  return { pole, arm, head: mergeGeometries(head) };
}

function stopGeometry(): THREE.BufferGeometry {
  return mergeGeometries([
    colored(
      new THREE.CylinderGeometry(0.05, 0.05, 2.7, 8)
        .rotateX(Math.PI / 2)
        .translate(0, 0, 1.35),
      0x9aa1a9,
    ),
    colored(new THREE.BoxGeometry(0.62, 0.05, 0.8).translate(0, 0, 2.55), 0x0b4ea2),
    colored(new THREE.BoxGeometry(0.44, 0.07, 0.26).translate(0, 0, 2.6), 0xffffff),
  ]);
}

export function createScenery() {
  const group = new THREE.Group();
  const material = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.85 });
  const instanced = (geometry: THREE.BufferGeometry, n: number) => {
    const mesh = new THREE.InstancedMesh(geometry, material, n);
    mesh.count = 0;
    mesh.frustumCulled = false;
    group.add(mesh);
    return mesh;
  };
  const trees = instanced(treeGeometry(), MAX_TREES);
  const signal = signalParts();
  const poles = instanced(signal.pole, MAX_POSTS);
  const arms = instanced(signal.arm, MAX_POSTS);
  const heads = instanced(signal.head, MAX_POSTS * 2);
  const stops = instanced(stopGeometry(), MAX_POSTS);
  const all = [trees, poles, arms, heads, stops];

  let data: Scenery | null = null;
  let anchor: [number, number] | null = null;
  const m = new THREE.Matrix4();
  const local = new THREE.Matrix4();
  const turn = new THREE.Quaternion();
  const up = new THREE.Vector3(0, 0, 1);
  const at = new THREE.Vector3();
  const size = new THREE.Vector3();

  const refresh = (x: number, y: number) => {
    anchor = [x, y];
    const near = (px: number, py: number) => Math.hypot(px - x, py - y) < RANGE;
    const post = (p: ScenePoint) =>
      m.compose(
        at.set(p.x - x, p.y - y, p.z),
        turn.setFromAxisAngle(up, (-p.heading * Math.PI) / 180),
        size.setScalar(1),
      );
    for (const mesh of all) mesh.count = 0;
    for (const [tx, ty] of data?.trees ?? []) {
      if (!near(tx, ty) || trees.count >= MAX_TREES) continue;
      const n = noiseAt(tx, ty);
      const scale = 0.8 + n * 0.7;
      m.compose(
        at.set(tx - x, ty - y, 0),
        turn.setFromAxisAngle(up, n * 6.28),
        size.set(scale, scale, scale * (0.9 + noiseAt(ty, tx) * 0.35)),
      );
      trees.setMatrixAt(trees.count++, m);
    }
    for (const s of data?.signals ?? []) {
      if (!near(s.x, s.y) || poles.count >= MAX_POSTS) continue;
      post(s);
      poles.setMatrixAt(poles.count++, m);
      arms.setMatrixAt(arms.count++, local.makeScale(s.reach, 1, 1).premultiply(m));
      for (const along of [s.reach * 0.55, s.reach * 0.98])
        heads.setMatrixAt(
          heads.count++,
          local.makeTranslation(-along, -0.1, 5.35).premultiply(m),
        );
    }
    for (const s of data?.stops ?? []) {
      if (!near(s.x, s.y) || stops.count >= MAX_POSTS) continue;
      stops.setMatrixAt(stops.count++, post(s));
    }
    for (const mesh of all) mesh.instanceMatrix.needsUpdate = true;
  };

  return {
    group,
    set(next: Scenery) {
      data = next;
      anchor = null;
    },
    /** Place everything relative to a bus at (x, y) in the route's frame. */
    update(x: number, y: number) {
      if (!anchor || Math.hypot(x - anchor[0], y - anchor[1]) > REFRESH) refresh(x, y);
      group.position.set(anchor![0] - x, anchor![1] - y, 0);
    },
  };
}
