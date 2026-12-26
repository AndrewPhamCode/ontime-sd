/** The trolley as Drive shows it up close. No free model of one turned up, so it is built
 *  here, with more detail than the map's version in vehicleLayer.ts, which is drawn by the
 *  dozen a few pixels long. */
import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { TROLLEY_LENGTH } from './vehicleLayer';

const HALF = TROLLEY_LENGTH / 2;
const WIDTH = 2.65;
const RED = 0xb5121b;
const WHITE = 0xe9ebee;
const GLASS = 0x141b24;
const DARK = 0x1b1d21;
const GREY = 0x8d949c;

type Vec3 = [number, number, number];

function tinted(geometry: THREE.BufferGeometry, color: number): THREE.BufferGeometry {
  const flat = geometry.index ? geometry.toNonIndexed() : geometry;
  const c = new THREE.Color(color);
  const count = flat.getAttribute('position').count;
  const colors = new Float32Array(count * 3);
  for (let i = 0; i < count; i += 1) c.toArray(colors, i * 3);
  flat.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  flat.deleteAttribute('uv');
  return flat;
}

const box = (size: Vec3, at: Vec3, color: number) =>
  tinted(new THREE.BoxGeometry(...size).translate(...at), color);

/** A side outline, (forward, up), pushed out to `width` with rounded edges. */
function hull(
  outline: readonly [number, number][],
  width: number,
  round: number,
  color: number,
) {
  const g = new THREE.ExtrudeGeometry(
    new THREE.Shape(outline.map(([y, z]) => new THREE.Vector2(y, z))),
    {
      depth: width - round * 2,
      bevelEnabled: true,
      bevelThickness: round,
      bevelSize: round * 0.6,
      bevelOffset: -round * 0.6,
      bevelSegments: 4,
    },
  ).translate(0, 0, -(width / 2 - round));
  return tinted(
    g.applyMatrix4(new THREE.Matrix4().set(0, 0, 1, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1)),
    color,
  );
}

export function buildDetailedTrolley(): THREE.Group {
  const parts: THREE.BufferGeometry[] = [];
  for (const end of [-1, 1]) {
    const y = (v: number) => end * v;
    // Body with a raked nose, then a dark windscreen band wrapped round the front.
    parts.push(
      hull(
        [
          [y(0.7), 0.42],
          [y(HALF - 0.25), 0.42],
          [y(HALF), 0.95],
          [y(HALF - 0.15), 1.55],
          [y(HALF - 1.25), 3.3],
          [y(0.7), 3.3],
        ],
        WIDTH,
        0.24,
        RED,
      ),
      hull(
        [
          [y(HALF - 1.9), 1.62],
          [y(HALF - 0.1), 1.62],
          [y(HALF - 1.02), 3.02],
          [y(HALF - 1.9), 3.02],
        ],
        WIDTH + 0.03,
        0.2,
        GLASS,
      ),
    );
    for (const side of [-1, 1]) {
      const x = side * (WIDTH / 2);
      const length = HALF - 3.1;
      const middle = y(1.0 + length / 2);
      parts.push(
        box([0.04, length, 0.2], [x, middle, 1.28], WHITE),
        box([0.04, length, 1.1], [x, middle, 2.2], GLASS),
        box([0.05, HALF - 1.2, 0.1], [x, y(0.9 + (HALF - 1.2) / 2), 0.5], DARK),
        box(
          [0.42, 0.1, 0.16],
          [side * 0.9, y(HALF - 0.03), 1.08],
          end === 1 ? 0xf6f3df : 0xa3141a,
        ),
      );
      // Posts between windows, and two double doors a side.
      for (let k = 1; k < 7; k += 1)
        parts.push(box([0.05, 0.09, 1.1], [x, y(1.0 + (length * k) / 7), 2.2], RED));
      for (const door of [3.6, 8.6])
        for (const leaf of [-0.36, 0.36])
          parts.push(
            box([0.07, 0.68, 2.2], [x, y(door + leaf), 1.66], WHITE),
            box([0.09, 0.5, 1.5], [x, y(door + leaf), 1.9], GLASS),
          );
    }
    for (const at of [3.6, 8.4]) parts.push(box([1.7, 2.6, 0.3], [0, y(at), 3.42], GREY));
    parts.push(box([2.1, 2.6, 0.5], [0, y(9.6), 0.34], DARK));
  }
  // The joint: ribs of rubber between the two halves.
  for (let k = -3; k <= 3; k += 1)
    parts.push(
      box([WIDTH - (k % 2 === 0 ? 0.16 : 0.34), 0.24, 2.7], [0, k * 0.22, 1.85], DARK),
    );
  parts.push(box([2.1, 2.6, 0.5], [0, 0, 0.34], DARK));
  // Pantograph: two arms and the bar that touches the wire.
  const arm = (tilt: number, y: number, z: number) =>
    tinted(new THREE.BoxGeometry(0.07, 1.5, 0.07).rotateX(tilt).translate(0, y, z), DARK);
  parts.push(
    arm(0.6, -5.4, 3.75),
    arm(-0.6, -5.4, 4.55),
    box([1.7, 0.12, 0.06], [0, -6.0, 4.98], DARK),
  );

  const g = new THREE.Group();
  g.add(
    new THREE.Mesh(
      mergeGeometries(parts),
      new THREE.MeshStandardMaterial({
        vertexColors: true,
        roughness: 0.38,
        metalness: 0.15,
        side: THREE.DoubleSide,
      }),
    ),
  );
  return g;
}
