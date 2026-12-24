/** The bus and trolley models, shared by Drive and the main map.
 *
 *  Built from boxes and cylinders in metres (x right, y forward, z up), so there is
 *  no asset to host and the proportions are those of a real vehicle. Both callers
 *  load this with `import()`, which keeps Three.js out of the main bundle. */
import * as THREE from 'three';

export const BUS_LENGTH = 12.2;
const BUS_WIDTH = 2.55;
const BODY_HEIGHT = 3.0;
const TROLLEY_SECTION = 13.5;
/** Two cars and the joint between them. */
export const TROLLEY_LENGTH = TROLLEY_SECTION * 2 + 1.0;

const WHITE = 0xf4f6f9;
const BLUE = 0x0b4ea2;
const GREEN = 0x3fa535;
const GLASS = 0x10161f;
const POD = 0x8a94a3;
const AMBER = 0xffb000;
const TROLLEY_RED = 0xc8102e;

type Vec3 = [number, number, number];

function mat(color: number, emissive = 0): THREE.MeshLambertMaterial {
  return new THREE.MeshLambertMaterial({
    color,
    emissive,
    // The y axis is negated on the way to Mercator, which flips triangle
    // winding, so both faces are drawn rather than risking inside-out boxes.
    side: THREE.DoubleSide,
  });
}

function box(group: THREE.Group, size: Vec3, at: Vec3, material: THREE.Material) {
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(...size), material);
  mesh.position.set(...at);
  group.add(mesh);
}

function wheel(group: THREE.Group, x: number, y: number, tyre: THREE.Material) {
  const mesh = new THREE.Mesh(new THREE.CylinderGeometry(0.5, 0.5, 0.3, 14), tyre);
  mesh.rotation.z = Math.PI / 2;
  mesh.position.set(x, y, 0.5);
  group.add(mesh);
}

/** One passenger car along y, centred at `offsetY`: shell, window band, stripes. */
function carBody(
  group: THREE.Group,
  length: number,
  width: number,
  height: number,
  paint: { body: number; stripeA: number | null; stripeB: number | null },
  offsetY: number,
) {
  const lift = 0.45;
  box(
    group,
    [width, length, height - lift],
    [0, offsetY, lift + (height - lift) / 2],
    mat(paint.body),
  );

  const bandZ = lift + (height - lift) * 0.68;
  for (const side of [-1, 1]) {
    const x = side * (width / 2 + 0.01);
    box(group, [0.05, length * 0.88, 0.8], [x, offsetY, bandZ], mat(GLASS));
    if (paint.stripeA !== null)
      box(group, [0.05, length * 0.94, 0.16], [x, offsetY, 1.0], mat(paint.stripeA));
    if (paint.stripeB !== null)
      box(group, [0.05, length * 0.94, 0.12], [x, offsetY, 0.78], mat(paint.stripeB));
  }
}

function frontFace(
  group: THREE.Group,
  frontY: number,
  width: number,
  glassZ: number,
  signZ: number,
) {
  box(group, [width * 0.9, 0.05, 1.1], [0, frontY, glassZ], mat(GLASS));
  box(group, [width * 0.55, 0.06, 0.28], [0, frontY + 0.01, signZ], mat(AMBER, 0x6a4800));
  for (const side of [-1, 1])
    box(group, [0.35, 0.06, 0.2], [side * 0.9, frontY, 0.85], mat(0xfff6c9, 0x887f50));
}

export function buildBus(): THREE.Group {
  const g = new THREE.Group();
  const tyre = mat(0x15181d);
  carBody(
    g,
    BUS_LENGTH,
    BUS_WIDTH,
    BODY_HEIGHT,
    { body: WHITE, stripeA: BLUE, stripeB: GREEN },
    0,
  );
  frontFace(g, BUS_LENGTH / 2 + 0.01, BUS_WIDTH, 2.15, 2.85);

  for (const side of [-1, 1])
    box(
      g,
      [0.3, 0.06, 0.2],
      [side * 1.0, -BUS_LENGTH / 2 - 0.01, 0.95],
      mat(0xff2d2d, 0x700000),
    );

  // Roof air-conditioning pods.
  box(g, [1.7, 2.6, 0.35], [0, 1.6, BODY_HEIGHT + 0.17], mat(POD));
  box(g, [1.7, 2.6, 0.35], [0, -2.0, BODY_HEIGHT + 0.17], mat(POD));

  for (const side of [-1, 1])
    box(
      g,
      [0.12, 0.2, 0.5],
      [side * (BUS_WIDTH / 2 + 0.2), BUS_LENGTH / 2 - 0.3, 2.2],
      mat(0x20242b),
    );

  for (const y of [3.7, -3.2]) for (const x of [-1.15, 1.15]) wheel(g, x, y, tyre);
  return g;
}

export function buildTrolley(): THREE.Group {
  const g = new THREE.Group();
  const tyre = mat(0x15181d);
  const width = 2.65;
  const height = 3.3;
  const gap = 1.0;
  const total = TROLLEY_SECTION * 2 + gap;
  const centres = [total / 2 - TROLLEY_SECTION / 2, -(total / 2 - TROLLEY_SECTION / 2)];
  for (const cy of centres)
    carBody(
      g,
      TROLLEY_SECTION,
      width,
      height,
      { body: TROLLEY_RED, stripeA: 0xf2f2f2, stripeB: null },
      cy,
    );

  // Bellows joint: a darker block joining the two cars.
  box(
    g,
    [width * 0.92, gap + 0.2, height - 0.5],
    [0, 0, 0.45 + (height - 0.5) / 2],
    mat(0x1b1d22),
  );
  frontFace(g, total / 2 + 0.01, width, 2.35, 3.05);

  // Pantograph on the rear car's roof.
  const py = centres[1]!;
  box(g, [1.6, 0.1, 0.1], [0, py, height + 0.55], mat(0x2b2f36));
  box(g, [0.08, 1.4, 0.08], [0, py + 0.3, height + 0.25], mat(0x2b2f36));

  for (const cy of centres)
    for (const dy of [3.6, -3.6]) for (const x of [-1.2, 1.2]) wheel(g, x, cy + dy, tyre);
  return g;
}
