/** The simulated cars' bodies, built in code like the bus (ADR-0056).
 *
 *  Each model is a side profile drawn as a 2D outline and pushed out to the car's
 *  width with rounded edges, which is enough to read as a sedan or a pickup from a
 *  chase camera. Every car of a model is one instanced draw: two meshes per model
 *  (paint, then glass, tyres and lamps), whatever the number of cars. */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { CAR_LENGTHS } from './traffic';

/** Metres forward of the centre, and metres above the road. */
type Outline = readonly (readonly [number, number])[];

interface CarModel {
  width: number;
  body: Outline;
  cabin: Outline;
  /** The painted roof panel, as [rear, front, height]. */
  roof: readonly [number, number, number];
  wheels: readonly [number, number];
}

const MODELS: readonly CarModel[] = [
  // Sedan
  {
    width: 1.84,
    body: [
      [-2.32, 0.34],
      [-2.35, 0.8],
      [-2.2, 1.0],
      [-1.5, 1.04],
      [0.95, 0.98],
      [2.0, 0.84],
      [2.32, 0.66],
      [2.32, 0.34],
    ],
    cabin: [
      [-1.85, 0.98],
      [-0.95, 1.42],
      [0.2, 1.45],
      [1.25, 0.95],
    ],
    roof: [-0.95, 0.2, 1.44],
    wheels: [-1.42, 1.42],
  },
  // SUV
  {
    width: 1.94,
    body: [
      [-2.36, 0.42],
      [-2.4, 1.0],
      [-2.3, 1.14],
      [0.95, 1.12],
      [2.1, 1.0],
      [2.38, 0.8],
      [2.38, 0.42],
    ],
    cabin: [
      [-2.25, 1.08],
      [-1.95, 1.66],
      [0.15, 1.7],
      [1.15, 1.08],
    ],
    roof: [-1.92, 0.12, 1.69],
    wheels: [-1.45, 1.45],
  },
  // Pickup
  {
    width: 2.0,
    body: [
      [-2.88, 0.52],
      [-2.9, 1.16],
      [-0.7, 1.16],
      [1.35, 1.14],
      [2.65, 1.06],
      [2.88, 0.86],
      [2.88, 0.52],
    ],
    cabin: [
      [-0.75, 1.1],
      [-0.6, 1.82],
      [0.75, 1.84],
      [1.55, 1.1],
    ],
    roof: [-0.58, 0.72, 1.83],
    wheels: [-1.8, 1.85],
  },
  // Van
  {
    width: 2.0,
    body: [
      [-2.58, 0.4],
      [-2.6, 1.75],
      [-2.5, 1.95],
      [0.9, 1.95],
      [1.7, 1.2],
      [2.45, 1.02],
      [2.58, 0.8],
      [2.58, 0.4],
    ],
    cabin: [
      [0.2, 1.2],
      [0.2, 1.8],
      [1.02, 1.86],
      [1.78, 1.18],
    ],
    roof: [-2.4, 0.85, 1.95],
    wheels: [-1.65, 1.65],
  },
];

/** Roughly what a California car park looks like: mostly white, black and grey. */
const PAINTS = [
  0xf2f3f5, 0xf2f3f5, 0xe4e6e9, 0x17191d, 0x17191d, 0x2a2d33, 0x6f757d, 0x8e949c, 0xb9bdc3,
  0x8c1c1f, 0x1f3f73, 0x35566e,
];

const GLASS = 0x11161d;
const TYRE = 0x121316;
const HUB = 0x8b9098;
const HEADLAMP = 0xf4f7ff;
const TAIL = 0x8e1015;

function tinted(geometry: THREE.BufferGeometry, color: number): THREE.BufferGeometry {
  const flat = geometry.index ? geometry.toNonIndexed() : geometry;
  const c = new THREE.Color(color);
  const count = flat.getAttribute('position').count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) colors.set([c.r, c.g, c.b], i * 3);
  flat.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  flat.deleteAttribute('uv');
  return flat;
}

/** Push a side outline out to `width`, rounding the edges by `bevel`. */
function extrude(outline: Outline, width: number, bevel: number): THREE.BufferGeometry {
  const shape = new THREE.Shape(outline.map(([y, z]) => new THREE.Vector2(y, z)));
  const geometry = new THREE.ExtrudeGeometry(shape, {
    depth: width - bevel * 2,
    bevelEnabled: true,
    bevelThickness: bevel,
    bevelSize: bevel * 0.6,
    bevelOffset: -bevel * 0.6,
    bevelSegments: 3,
  });
  geometry.translate(0, 0, -(width / 2 - bevel));
  // The outline's (forward, up, across) become the scene's (y, z, x).
  geometry.applyMatrix4(
    new THREE.Matrix4().set(0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1),
  );
  return geometry;
}

const block = (size: [number, number, number], at: [number, number, number]) =>
  new THREE.BoxGeometry(...size).translate(...at);

function buildModel(m: CarModel): {
  paint: THREE.BufferGeometry;
  trim: THREE.BufferGeometry;
} {
  const white = 0xffffff;
  const [rear, front, height] = m.roof;
  const paint = mergeGeometries([
    tinted(extrude(m.body, m.width, 0.16), white),
    tinted(
      block([m.width - 0.52, front - rear, 0.05], [0, (rear + front) / 2, height]),
      white,
    ),
  ]);

  const nose = Math.max(...m.body.map(([y]) => y));
  const tail = Math.min(...m.body.map(([y]) => y));
  const lampZ = m.body[m.body.length - 2]![1] - 0.06;
  const parts = [tinted(extrude(m.cabin, m.width - 0.24, 0.14), GLASS)];
  for (const side of [-1, 1]) {
    const x = side * (m.width / 2 - 0.3);
    parts.push(
      tinted(block([0.4, 0.08, 0.13], [x, nose - 0.03, lampZ]), HEADLAMP),
      tinted(block([0.42, 0.08, 0.15], [x, tail + 0.02, lampZ + 0.12]), TAIL),
    );
    for (const y of m.wheels) {
      const wheel = (radius: number, wide: number, out: number, color: number) =>
        tinted(
          new THREE.CylinderGeometry(radius, radius, wide, 18)
            .rotateZ(Math.PI / 2)
            .translate(side * (m.width / 2 - 0.12 + out), y, 0.34),
          color,
        );
      parts.push(wheel(0.34, 0.24, 0, TYRE), wheel(0.2, 0.02, 0.125, HUB));
    }
  }
  return { paint, trim: mergeGeometries(parts) };
}

export interface CarPose {
  x: number;
  y: number;
  /** Compass heading, degrees. */
  heading: number;
  z: number;
  /** Climb in the direction the car faces. */
  slope: number;
  model: number;
  paint: number;
  shown: number;
  braking: boolean;
}

const MAX_PER_MODEL = 64;

export interface CarFleet {
  group: THREE.Group;
  update: (cars: readonly CarPose[]) => void;
}

/** `shadow` is the same contact shadow the bus uses, one instance per car. */
export function createCarFleet(shadow: THREE.Mesh): CarFleet {
  const group = new THREE.Group();
  const paintMaterial = new THREE.MeshStandardMaterial({
    roughness: 0.32,
    metalness: 0.35,
  });
  const trimMaterial = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.25,
    metalness: 0.1,
  });
  const instanced = (
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    n: number,
  ) => {
    const mesh = new THREE.InstancedMesh(geometry, material, n);
    mesh.count = 0;
    // The cars are all round the camera, and the bounds would need redoing per frame.
    mesh.frustumCulled = false;
    group.add(mesh);
    return mesh;
  };
  const meshes = MODELS.map((m) => {
    const { paint, trim } = buildModel(m);
    return {
      paint: instanced(paint, paintMaterial, MAX_PER_MODEL),
      trim: instanced(trim, trimMaterial, MAX_PER_MODEL),
    };
  });
  const total = MAX_PER_MODEL * MODELS.length;
  const shadows = instanced(shadow.geometry, shadow.material as THREE.Material, total);
  shadows.renderOrder = -1;
  const brakes = instanced(
    new THREE.BoxGeometry(1, 0.05, 0.16),
    new THREE.MeshBasicMaterial({ color: 0xff2a22, toneMapped: false }),
    total,
  );

  const color = new THREE.Color();
  const body = new THREE.Matrix4();
  const local = new THREE.Matrix4();
  const turn = new THREE.Quaternion();
  const axis = new THREE.Vector3(0, 0, 1);
  const tilt = new THREE.Quaternion();
  const across = new THREE.Vector3(1, 0, 0);
  const at = new THREE.Vector3();
  const size = new THREE.Vector3();

  return {
    group,
    update(cars) {
      const used = MODELS.map(() => 0);
      let shadowCount = 0;
      let brakeCount = 0;
      for (const car of cars) {
        const slot = used[car.model]!;
        if (slot >= MAX_PER_MODEL || car.shown <= 0.01) continue;
        used[car.model] = slot + 1;
        turn
          .setFromAxisAngle(axis, (-car.heading * Math.PI) / 180)
          .multiply(tilt.setFromAxisAngle(across, Math.atan(car.slope)));
        body.compose(at.set(car.x, car.y, car.z), turn, size.setScalar(car.shown));
        const mesh = meshes[car.model]!;
        mesh.paint.setMatrixAt(slot, body);
        mesh.paint.setColorAt(
          slot,
          color.setHex(PAINTS[Math.floor(car.paint * PAINTS.length) % PAINTS.length]!),
        );
        mesh.trim.setMatrixAt(slot, body);
        shadows.setMatrixAt(
          shadowCount,
          local.makeTranslation(0, 0, 0.04).premultiply(body),
        );
        shadowCount += 1;
        if (car.braking) {
          const model = MODELS[car.model]!;
          const y = -CAR_LENGTHS[car.model]! / 2 - 0.03;
          const z = model.body[model.body.length - 2]![1] + 0.06;
          for (const side of [-1, 1]) {
            local.makeScale(0.44, 1, 1).setPosition(side * (model.width / 2 - 0.3), y, z);
            brakes.setMatrixAt(brakeCount, local.premultiply(body));
            brakeCount += 1;
            if (brakeCount >= total) break;
          }
        }
      }
      meshes.forEach((mesh, i) => {
        for (const m of [mesh.paint, mesh.trim]) {
          m.count = used[i]!;
          m.instanceMatrix.needsUpdate = true;
        }
        if (mesh.paint.instanceColor) mesh.paint.instanceColor.needsUpdate = true;
      });
      shadows.count = shadowCount;
      shadows.instanceMatrix.needsUpdate = true;
      brakes.count = Math.min(brakeCount, total);
      brakes.instanceMatrix.needsUpdate = true;
    },
  };
}
