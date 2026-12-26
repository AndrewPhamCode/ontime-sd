/** The simulated cars, drawn from imported models (ADR-0076).
 *
 *  Every car of a model is one instanced draw per part, whatever the number of cars. The
 *  paint is its own part because it is the only one whose colour differs between cars,
 *  and the tail lamps are their own so they can be lit when braking. */
import * as THREE from 'three';
import type { VehicleModels } from './models';

/** In the order of `CAR_LENGTHS` in traffic.ts. */
export const CAR_MODELS = ['hatch', 'sedan', 'suv', 'sports'] as const;

/** Roughly what a California car park looks like: mostly white, black and grey. */
const PAINTS = [
  0xf2f3f5, 0xf2f3f5, 0xe4e6e9, 0x17191d, 0x17191d, 0x2a2d33, 0x6f757d, 0x8e949c, 0xb9bdc3,
  0x8c1c1f, 0x1f3f73, 0x35566e,
];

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
export function createCarFleet(models: VehicleModels, shadow: THREE.Mesh): CarFleet {
  const group = new THREE.Group();
  const paintMaterial = new THREE.MeshPhysicalMaterial({
    roughness: 0.42,
    metalness: 0.25,
    clearcoat: 0.8,
    clearcoatRoughness: 0.12,
  });
  const trimMaterial = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.3,
    metalness: 0.1,
  });
  const tailMaterial = new THREE.MeshStandardMaterial({ color: 0x7a0d12, roughness: 0.3 });
  const brakeMaterial = new THREE.MeshBasicMaterial({ color: 0xff2a22, toneMapped: false });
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
  const meshes = CAR_MODELS.map((name) => {
    const part = (p: string) => models.geometry(`${name}_${p}`);
    return {
      paint: instanced(part('paint'), paintMaterial, MAX_PER_MODEL),
      trim: instanced(part('trim'), trimMaterial, MAX_PER_MODEL),
      tail: instanced(part('tail'), tailMaterial, MAX_PER_MODEL),
      brake: instanced(part('tail'), brakeMaterial, MAX_PER_MODEL),
    };
  });
  const total = MAX_PER_MODEL * CAR_MODELS.length;
  const shadows = instanced(shadow.geometry, shadow.material as THREE.Material, total);
  shadows.renderOrder = -1;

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
      for (const mesh of meshes) for (const m of Object.values(mesh)) m.count = 0;
      shadows.count = 0;
      for (const car of cars) {
        const mesh = meshes[car.model]!;
        const slot = mesh.paint.count;
        if (slot >= MAX_PER_MODEL || car.shown <= 0.01) continue;
        turn
          .setFromAxisAngle(axis, (-car.heading * Math.PI) / 180)
          .multiply(tilt.setFromAxisAngle(across, Math.atan(car.slope)));
        body.compose(at.set(car.x, car.y, car.z), turn, size.setScalar(car.shown));
        mesh.paint.setMatrixAt(mesh.paint.count++, body);
        mesh.paint.setColorAt(
          slot,
          color.setHex(PAINTS[Math.floor(car.paint * PAINTS.length) % PAINTS.length]!),
        );
        mesh.trim.setMatrixAt(mesh.trim.count++, body);
        const lamps = car.braking ? mesh.brake : mesh.tail;
        lamps.setMatrixAt(lamps.count++, body);
        shadows.setMatrixAt(
          shadows.count++,
          local.makeTranslation(0, 0, 0.04).premultiply(body),
        );
      }
      for (const mesh of meshes) {
        for (const m of Object.values(mesh)) m.instanceMatrix.needsUpdate = true;
        if (mesh.paint.instanceColor) mesh.paint.instanceColor.needsUpdate = true;
      }
      shadows.instanceMatrix.needsUpdate = true;
    },
  };
}
