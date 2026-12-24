/** Turns a building's footprint and height into something with a front.
 *
 *  The footprint and height are real, from the map tiles. Everything else is made up to
 *  suit them: a small low building gets a house's hipped roof, a mid-size one a shop
 *  front and a parapet, a tall one a glass grid. Windows are not geometry. Each wall
 *  only records where on it a point lies, and the shader in buildingLayer.ts draws the
 *  windows from that, so a tower costs the same few triangles as a shed.
 *
 *  Plain arrays in and out, so it can be tested without WebGL. */
import { ShapeUtils, Vector2 } from 'three';

export type Point = readonly [number, number];

export interface Footprint {
  /** Outer ring first, then holes. Metres east and north. Not closed. */
  rings: readonly (readonly Point[])[];
  height: number;
  /** Where it starts, for the upper part of a stepped tower. */
  base: number;
}

export const STYLE = { plain: 0, house: 1, block: 2, tower: 3 } as const;
export type Style = (typeof STYLE)[keyof typeof STYLE];

/** One entry per vertex in every array. */
export interface BuildingMesh {
  position: number[];
  normal: number[];
  /** Linear is left to the caller: these are sRGB, 0 to 1. */
  color: number[];
  /** Metres along the wall, height above ground, wall length, building height. */
  wall: number[];
  /** Style, and a random number fixed for the building. */
  look: number[];
}

export const emptyMesh = (): BuildingMesh => ({
  position: [],
  normal: [],
  color: [],
  wall: [],
  look: [],
});

type Rgb = readonly [number, number, number];
type Vec3 = readonly [number, number, number];

const hex = (v: number): Rgb => [(v >> 16) / 255, ((v >> 8) & 255) / 255, (v & 255) / 255];
const HOUSE = [0xe9dfcc, 0xd9c7a8, 0xf0ebe0, 0xc9b79c, 0xd8cfc4, 0xb9c0bd, 0xe3c9ae].map(
  hex,
);
const HOUSE_ROOF = [0x9c5f45, 0x7a6a5e, 0x6b6663, 0x8a5743, 0x857a70].map(hex);
const BLOCK = [0xe2d8c7, 0xcdbda5, 0xc58f6f, 0xb9b4ab, 0xd9d6cf, 0xa9785f, 0xe8e2d5].map(
  hex,
);
const TOWER = [0xb8c0c8, 0x9fabb6, 0xd5d2cb, 0x8896a5, 0xc7bfb2].map(hex);
const FLAT_ROOF = [0x8f8b84, 0xa09c94, 0x7f7c77].map(hex);
const UNIT: Rgb = hex(0x969a9c);

const pick = <T>(from: readonly T[], seed: number): T =>
  from[Math.floor(seed * 7919) % from.length]!;

export function signedArea(ring: readonly Point[]): number {
  let a = 0;
  for (let i = 0; i < ring.length; i += 1) {
    const [p, q] = [ring[i]!, ring[(i + 1) % ring.length]!];
    a += p[0] * q[1] - q[0] * p[1];
  }
  return a / 2;
}

export interface Box {
  cx: number;
  cy: number;
  /** Unit vector along the long side. */
  ux: number;
  uy: number;
  long: number;
  short: number;
}

/** The smallest rectangle around a ring that lines up with one of its walls. */
export function boundingBox(ring: readonly Point[]): Box {
  let best: Box | null = null;
  for (let i = 0; i < ring.length; i += 1) {
    const [p, q] = [ring[i]!, ring[(i + 1) % ring.length]!];
    const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
    if (l < 0.5) continue;
    const [ux, uy] = [(q[0] - p[0]) / l, (q[1] - p[1]) / l];
    let [a0, a1, b0, b1] = [Infinity, -Infinity, Infinity, -Infinity];
    for (const [x, y] of ring) {
      const a = x * ux + y * uy;
      const b = -x * uy + y * ux;
      a0 = Math.min(a0, a);
      a1 = Math.max(a1, a);
      b0 = Math.min(b0, b);
      b1 = Math.max(b1, b);
    }
    const [w, h] = [a1 - a0, b1 - b0];
    if (best && w * h >= best.long * best.short) continue;
    const [ca, cb] = [(a0 + a1) / 2, (b0 + b1) / 2];
    best = {
      cx: ca * ux - cb * uy,
      cy: ca * uy + cb * ux,
      ux: w >= h ? ux : -uy,
      uy: w >= h ? uy : ux,
      long: Math.max(w, h),
      short: Math.min(w, h),
    };
  }
  return best ?? { cx: 0, cy: 0, ux: 1, uy: 0, long: 0, short: 0 };
}

export function styleOf(area: number, height: number, base: number): Style {
  if (area < 25 || height - base < 2.5) return STYLE.plain;
  if (height > 32) return STYLE.tower;
  if (area < 380 && height <= 9 && base === 0) return STYLE.house;
  return STYLE.block;
}

export function addBuilding(out: BuildingMesh, building: Footprint, seed: number): void {
  const rings = building.rings
    .map((ring, i) => {
      // Outer ring anticlockwise and holes clockwise, so "right of travel" is outside.
      const wanted = i === 0 ? 1 : -1;
      return Math.sign(signedArea(ring)) === wanted ? [...ring] : [...ring].reverse();
    })
    .filter((ring) => ring.length >= 3 && Math.abs(signedArea(ring)) > 1);
  const outer = rings[0];
  if (!outer || building.height <= building.base) return;

  const area = Math.abs(signedArea(outer));
  const style = styleOf(area, building.height, building.base);
  const { height, base } = building;
  const box = boundingBox(outer);
  // A hipped roof only fits a footprint that is nearly a rectangle.
  const hipped =
    style === STYLE.house && rings.length === 1 && area / (box.long * box.short) > 0.8;

  const push = (p: Vec3, n: Vec3, c: Rgb, wall: readonly [number, number, number]) => {
    out.position.push(p[0], p[1], p[2]);
    out.normal.push(n[0], n[1], n[2]);
    out.color.push(c[0], c[1], c[2]);
    out.wall.push(wall[0], wall[1], wall[2], height);
    out.look.push(style, seed);
  };
  // Length 0 tells the shader there are no windows here.
  const blank = [0, 0, 0] as const;
  const triangle = (a: Vec3, b: Vec3, c: Vec3, color: Rgb) => {
    const u = [b[0] - a[0], b[1] - a[1], b[2] - a[2]] as const;
    const v = [c[0] - a[0], c[1] - a[1], c[2] - a[2]] as const;
    const n = [
      u[1] * v[2] - u[2] * v[1],
      u[2] * v[0] - u[0] * v[2],
      u[0] * v[1] - u[1] * v[0],
    ] as const;
    const l = Math.hypot(...n) || 1;
    const unit = [n[0] / l, n[1] / l, n[2] / l] as const;
    for (const p of [a, b, c]) push(p, unit, color, blank);
  };

  const paint = pick(
    style === STYLE.tower ? TOWER : style === STYLE.house ? HOUSE : BLOCK,
    seed,
  );
  // A flat roof sits behind a low wall, which is what gives the top edge some depth.
  const parapet = style === STYLE.block ? 0.9 : style === STYLE.tower ? 1.4 : 0;
  const deck = height - parapet;

  for (const ring of rings) {
    for (let i = 0; i < ring.length; i += 1) {
      const [p, q] = [ring[i]!, ring[(i + 1) % ring.length]!];
      const l = Math.hypot(q[0] - p[0], q[1] - p[1]);
      if (l < 0.05) continue;
      const n = [(q[1] - p[1]) / l, -(q[0] - p[0]) / l, 0] as const;
      const corner = (at: Point, along: number, z: number) =>
        push([at[0], at[1], z], n, paint, [along, z, l]);
      corner(p, 0, base);
      corner(q, l, base);
      corner(q, l, height);
      corner(p, 0, base);
      corner(q, l, height);
      corner(p, 0, height);
      if (parapet > 0) {
        // The back of the parapet, seen over the far side of the roof.
        const back = [-n[0], -n[1], 0] as const;
        const inner = (at: Point, z: number) => push([at[0], at[1], z], back, paint, blank);
        inner(q, deck);
        inner(p, deck);
        inner(p, height);
        inner(q, deck);
        inner(p, height);
        inner(q, height);
      }
    }
  }

  if (hipped) {
    const over = 0.5;
    const [hl, hs] = [box.long / 2 + over, box.short / 2 + over];
    const rise = Math.min(3, hs * 0.45);
    const ridge = Math.max(0, hl - hs);
    const at = (a: number, b: number, z: number): Vec3 => [
      box.cx + box.ux * a - box.uy * b,
      box.cy + box.uy * a + box.ux * b,
      z,
    ];
    const color = pick(HOUSE_ROOF, (seed * 3.7) % 1);
    const eave = height - 0.15;
    const [a, b, c, d] = [
      at(-hl, -hs, eave),
      at(hl, -hs, eave),
      at(hl, hs, eave),
      at(-hl, hs, eave),
    ];
    const [r, s] = [at(-ridge, 0, height + rise), at(ridge, 0, height + rise)];
    triangle(a, b, s, color);
    triangle(a, s, r, color);
    triangle(c, d, r, color);
    triangle(c, r, s, color);
    triangle(b, c, s, color);
    triangle(d, a, r, color);
    return;
  }

  const color = pick(FLAT_ROOF, (seed * 5.3) % 1);
  const contour = rings[0]!.map(([x, y]) => new Vector2(x, y));
  const holes = rings.slice(1).map((ring) => ring.map(([x, y]) => new Vector2(x, y)));
  const all = rings.flat();
  for (const [a, b, c] of ShapeUtils.triangulateShape(contour, holes) as number[][]) {
    const corner = (i: number): Vec3 => [all[i]![0], all[i]![1], deck];
    triangle(corner(a!), corner(b!), corner(c!), color);
  }

  // Air conditioning and stair heads, on roofs with room for them.
  if (style === STYLE.plain || area < 150 || area / (box.long * box.short) < 0.7) return;
  const units = Math.min(4, 1 + Math.floor(area / 400));
  for (let k = 0; k < units; k += 1) {
    const r = (n: number) => (seed * (31.7 + n * 17.3 + k * 47.1)) % 1;
    const a = (r(1) - 0.5) * box.long * 0.5;
    const b = (r(2) - 0.5) * box.short * 0.4;
    const w = Math.min(box.short * 0.15, 1.2 + r(3) * 2);
    const top = deck + 1.2 + r(4) * (style === STYLE.tower ? 3 : 1);
    const at = (da: number, db: number, z: number): Vec3 => [
      box.cx + box.ux * (a + da) - box.uy * (b + db),
      box.cy + box.uy * (a + da) + box.ux * (b + db),
      z,
    ];
    const ring = [
      [-w, -w],
      [w, -w],
      [w, w],
      [-w, w],
    ] as const;
    for (let i = 0; i < 4; i += 1) {
      const [p, q] = [ring[i]!, ring[(i + 1) % 4]!];
      triangle(at(p[0], p[1], deck), at(q[0], q[1], deck), at(q[0], q[1], top), UNIT);
      triangle(at(p[0], p[1], deck), at(q[0], q[1], top), at(p[0], p[1], top), UNIT);
    }
    triangle(at(-w, -w, top), at(w, -w, top), at(w, w, top), UNIT);
    triangle(at(-w, -w, top), at(w, w, top), at(-w, w, top), UNIT);
  }
}
