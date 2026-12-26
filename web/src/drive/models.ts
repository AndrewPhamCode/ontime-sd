/** The imported bus and cars. Made by scripts/convert_vehicles.mjs and paint_bus.py, which
 *  put everything in the scene's frame, so nothing here moves or scales them. */
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/examples/jsm/geometries/RoundedBoxGeometry.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';

/** Height of the bus's roof, metres. */
const ROOF = 3.0;

export interface VehicleModels {
  geometry: (name: string) => THREE.BufferGeometry;
  bus: THREE.Group;
}

export async function loadVehicleModels(): Promise<VehicleModels> {
  const base = `${import.meta.env.BASE_URL}models/`;
  const textures = new THREE.TextureLoader();
  const picture = async (name: string, colour: boolean) => {
    const t = await textures.loadAsync(`${base}${name}.webp`);
    if (colour) t.colorSpace = THREE.SRGBColorSpace;
    t.wrapS = THREE.RepeatWrapping;
    t.wrapT = THREE.RepeatWrapping;
    t.anisotropy = 8;
    return t;
  };
  const [file, body, rough, interior, tyre] = await Promise.all([
    new GLTFLoader().loadAsync(`${base}vehicles.glb`),
    picture('bus', true),
    picture('bus_rough', false),
    picture('bus_interior', true),
    picture('bus_wheel', true),
  ]);
  const geometry = (name: string) => {
    const mesh = file.scene.getObjectByName(name);
    if (!(mesh instanceof THREE.Mesh)) throw new Error(`No model part called ${name}`);
    return mesh.geometry as THREE.BufferGeometry;
  };

  const bus = new THREE.Group();
  const part = (name: string, material: THREE.Material) => {
    const mesh = new THREE.Mesh(geometry(name), material);
    bus.add(mesh);
    return mesh;
  };
  part(
    'bus_interior',
    new THREE.MeshStandardMaterial({
      map: interior,
      roughness: 0.9,
      side: THREE.DoubleSide,
    }),
  );
  part('bus_wheels', new THREE.MeshStandardMaterial({ map: tyre, roughness: 0.85 }));
  // One mesh for paint and glass: the texture is see-through where the glass is.
  part(
    'bus_shell',
    new THREE.MeshStandardMaterial({
      map: body,
      transparent: true,
      roughnessMap: rough,
      roughness: 1,
      metalness: 0.05,
    }),
  );
  // Cooling units, which San Diego's buses carry on the roof and this model does not. From
  // the chase camera the roof is most of what shows.
  const casing = new THREE.MeshStandardMaterial({ color: 0x9aa1a8, roughness: 0.6 });
  const grille = new THREE.MeshStandardMaterial({ color: 0x2c3036, roughness: 0.8 });
  for (const [y, length] of [
    [2.4, 2.3],
    [-3.6, 2.9],
  ] as const) {
    const unit = new THREE.Mesh(
      new RoundedBoxGeometry(1.75, length, 0.42, 3, 0.12),
      casing,
    );
    unit.position.set(0, y, ROOF);
    bus.add(unit);
    for (const side of [-0.42, 0.42]) {
      const fan = new THREE.Mesh(new THREE.CylinderGeometry(0.31, 0.31, 0.03, 24), grille);
      fan.rotation.x = Math.PI / 2;
      fan.position.set(side, y, ROOF + 0.22);
      bus.add(fan);
    }
  }
  return { geometry, bus };
}
