/** Geometry for roads that stand up: decks, embankments, barriers and pillars.
 *
 *  Flat roads stay in the map's own line layers, which are sharper and cost nothing.
 *  This builds only what a flat line cannot show. Plain arrays in, plain arrays out, so
 *  it can be tested without WebGL. Coordinates are metres in the route's frame. */
import type { LonLat } from '../lib/replay';
import type { Road } from '../lib/roads';
import { cumulativeLength, type RoadHeights } from './elevation';
import { toLocal, type Frame } from './lanes';
import { markingsFor, roadWidth } from './roadMarkings';

const STEP = 6;
const DECK_DEPTH = 1.1;
const BARRIER_HEIGHT = 0.85;
const BARRIER_WIDTH = 0.28;
const PILLAR_EVERY = 28;
const CELL = 40;
/** Kerb or shoulder either side of the lanes. */
export const SHOULDER = { freeway: 2.4, street: 1.6 } as const;

export const isFreeway = (road: Road) =>
  road.class.startsWith('motorway') ||
  road.class === 'trunk' ||
  road.class === 'trunk_link';

export interface Section {
  x: number;
  y: number;
  z: number;
  /** Unit vector to the right of the road, widened at a bend so edges stay parallel. */
  rx: number;
  ry: number;
  along: number;
}

/** A road's line in metres, resampled so a climb is drawn as a curve. */
export function sections(
  road: Road,
  heights: RoadHeights,
  frame: Frame,
  from: number,
  to: number,
): Section[] {
  const cum = cumulativeLength(road.line);
  const local = road.line.map((p) => toLocal(frame, p));
  const stops = new Set<number>([from, to]);
  const n = Math.max(1, Math.ceil((to - from) / STEP));
  for (let i = 1; i < n; i += 1) stops.add(from + ((to - from) * i) / n);
  for (const d of cum) if (d > from && d < to) stops.add(d);
  const at = [...stops].sort((a, b) => a - b);

  const pts: Section[] = [];
  let seg = 1;
  for (const d of at) {
    while (seg < cum.length - 1 && cum[seg]! < d) seg += 1;
    const span = cum[seg]! - cum[seg - 1]!;
    const u = span === 0 ? 0 : (d - cum[seg - 1]!) / span;
    const [a, b] = [local[seg - 1]!, local[seg]!];
    const x = a[0] + (b[0] - a[0]) * u;
    const y = a[1] + (b[1] - a[1]) * u;
    const last = pts.at(-1);
    if (last && Math.hypot(x - last.x, y - last.y) < 0.05) continue;
    pts.push({ x, y, z: heights.at(road, d), rx: 0, ry: 0, along: d });
  }
  for (let i = 0; i < pts.length; i += 1) {
    const dir = (a: Section, b: Section) => {
      const l = Math.hypot(b.x - a.x, b.y - a.y) || 1;
      return [(b.x - a.x) / l, (b.y - a.y) / l] as const;
    };
    const before = dir(pts[Math.max(0, i - 1)]!, pts[i === 0 ? 1 : i] ?? pts[i]!);
    const after = dir(
      pts[i === pts.length - 1 ? i - 1 : i] ?? pts[i]!,
      pts[Math.min(pts.length - 1, i + 1)]!,
    );
    let tx = before[0] + after[0];
    let ty = before[1] + after[1];
    const l = Math.hypot(tx, ty) || 1;
    tx /= l;
    ty /= l;
    const widen = 1 / Math.max(0.6, tx * before[0] + ty * before[1]);
    pts[i]!.rx = ty * widen;
    pts[i]!.ry = -tx * widen;
  }
  return pts;
}

/** Triangles with one colour per vertex. Normals only where the surface is lit. */
export class Triangles {
  position: number[] = [];
  color: number[] = [];
  normal: number[] = [];

  quad(a: Vec3, b: Vec3, c: Vec3, d: Vec3, color: Rgb, normal?: Vec3): void {
    for (const p of [a, b, c, a, c, d]) {
      this.position.push(p[0], p[1], p[2]);
      this.color.push(color[0], color[1], color[2]);
      if (normal) this.normal.push(normal[0], normal[1], normal[2]);
    }
  }
}

type Vec3 = readonly [number, number, number];
export type Rgb = readonly [number, number, number];

export interface RoadPalette {
  surface: Rgb;
  /** Freeways and ramps are pale concrete here, streets are asphalt. */
  freeway: Rgb;
  shoulder: Rgb;
  kerb: Rgb;
  marking: Rgb;
  centre: Rgb;
  concrete: Rgb;
  earth: Rgb;
}

export interface RoadChunk {
  /** Kerbs and shoulders, then the surface, then the paint: drawn in that order. */
  under: Triangles;
  surface: Triangles;
  paint: Triangles;
  /** Lit solids: deck sides, embankments, barriers, pillars. */
  solid: Triangles;
  /** Shade on the ground beneath a deck. */
  shade: Triangles;
}

interface Piece {
  road: Road;
  ax: number;
  ay: number;
  bx: number;
  by: number;
  from: number;
  length: number;
  half: number;
}

/** Finds which other roads cover a point, so a barrier is not built across a merge. */
export class RoadIndex {
  private readonly cells = new Map<string, Piece[]>();

  constructor(
    roads: readonly Road[],
    private readonly heights: RoadHeights,
    frame: Frame,
  ) {
    for (const road of roads) {
      const cum = cumulativeLength(road.line);
      const local = road.line.map((p: LonLat) => toLocal(frame, p));
      for (let i = 1; i < local.length; i += 1) {
        const [a, b] = [local[i - 1]!, local[i]!];
        const piece: Piece = {
          road,
          ax: a[0],
          ay: a[1],
          bx: b[0],
          by: b[1],
          from: cum[i - 1]!,
          length: cum[i]! - cum[i - 1]!,
          half: roadWidth(road) / 2,
        };
        const seen = new Set<string>();
        const n = Math.max(1, Math.ceil(piece.length / (CELL / 2)));
        for (let k = 0; k <= n; k += 1) {
          const cx = Math.floor((a[0] + ((b[0] - a[0]) * k) / n) / CELL);
          const cy = Math.floor((a[1] + ((b[1] - a[1]) * k) / n) / CELL);
          const id = `${cx},${cy}`;
          if (seen.has(id)) continue;
          seen.add(id);
          const at = this.cells.get(id);
          if (at) at.push(piece);
          else this.cells.set(id, [piece]);
        }
      }
    }
  }

  /** Whether some other road's surface covers (x, y) with a height in the range. */
  covered(
    x: number,
    y: number,
    own: Road | null,
    low: number,
    high: number,
    grow = 0,
  ): boolean {
    const [cx, cy] = [Math.floor(x / CELL), Math.floor(y / CELL)];
    for (let i = cx - 1; i <= cx + 1; i += 1) {
      for (let j = cy - 1; j <= cy + 1; j += 1) {
        for (const p of this.cells.get(`${i},${j}`) ?? []) {
          if (p.road === own) continue;
          const dx = p.bx - p.ax;
          const dy = p.by - p.ay;
          const u = ((x - p.ax) * dx + (y - p.ay) * dy) / (dx * dx + dy * dy || 1);
          const k = Math.max(0, Math.min(1, u));
          if (Math.hypot(x - p.ax - dx * k, y - p.ay - dy * k) > p.half + grow) continue;
          const z = this.heights.at(p.road, p.from + p.length * k);
          if (z >= low && z <= high) return true;
        }
      }
    }
    return false;
  }
}

export function emptyChunk(): RoadChunk {
  return {
    under: new Triangles(),
    surface: new Triangles(),
    paint: new Triangles(),
    solid: new Triangles(),
    shade: new Triangles(),
  };
}

export function addRoad(
  out: RoadChunk,
  road: Road,
  heights: RoadHeights,
  index: RoadIndex,
  frame: Frame,
  colors: RoadPalette,
): void {
  const half = roadWidth(road) / 2 + 0.5;
  const freeway = isFreeway(road);
  const edge = half + (freeway ? SHOULDER.freeway : SHOULDER.street) / 2;
  const bridge = (road.level ?? 0) > 0;

  for (const [from, to] of heights.raised(road)) {
    const s = sections(road, heights, frame, from, to);
    for (let i = 1; i < s.length; i += 1) {
      const [a, b] = [s[i - 1]!, s[i]!];
      strip(out.under, a, b, -edge, edge, -0.05, freeway ? colors.shoulder : colors.kerb);
      strip(out.surface, a, b, -half, half, 0, freeway ? colors.freeway : colors.surface);
      for (const side of [-1, 1]) {
        const off = side * edge;
        const ground = (p: Section) => (bridge ? Math.max(0, p.z - DECK_DEPTH) : 0);
        wall(
          out.solid,
          a,
          b,
          off,
          ground(a),
          a.z - 0.05,
          ground(b),
          b.z - 0.05,
          side,
          bridge ? colors.concrete : colors.earth,
        );
      }
      if (bridge) {
        strip(out.solid, b, a, -edge, edge, -DECK_DEPTH, colors.concrete, [0, 0, -1]);
        strip(
          out.shade,
          { ...a, z: 0 },
          { ...b, z: 0 },
          -edge - 1,
          edge + 1,
          0.05,
          [0, 0, 0],
        );
      }
    }
    paintLines(out.paint, road, s, colors);
    if (bridge) pillars(out.solid, road, s, edge, index, colors);
  }

  // Barriers: along every raised road, and along freeways on the ground too, which is
  // much of what makes a freeway look like one.
  const length = cumulativeLength(road.line).at(-1)!;
  const spans = freeway ? [[0, length] as const] : heights.raised(road);
  for (const [from, to] of spans) {
    const s = sections(road, heights, frame, from, to);
    for (const side of [-1, 1]) {
      const off = side * (edge - BARRIER_WIDTH / 2);
      const open = s.map(
        (p) =>
          // Also open where a street has barely left the ground and still has frontage.
          (!freeway && p.z < 1.2) ||
          index.covered(
            p.x + p.rx * off,
            p.y + p.ry * off,
            road,
            p.z - 1.6,
            p.z + 1.6,
            0.6,
          ),
      );
      for (let i = 1; i < s.length; i += 1) {
        if (open[i - 1] || open[i]) continue;
        barrier(out.solid, s[i - 1]!, s[i]!, off, colors.concrete);
      }
    }
  }
}

const point = (p: Section, off: number, lift: number): Vec3 => [
  p.x + p.rx * off,
  p.y + p.ry * off,
  p.z + lift,
];

function strip(
  out: Triangles,
  a: Section,
  b: Section,
  left: number,
  right: number,
  lift: number,
  color: Rgb,
  normal?: Vec3,
) {
  out.quad(
    point(a, left, lift),
    point(a, right, lift),
    point(b, right, lift),
    point(b, left, lift),
    color,
    normal,
  );
}

/** A vertical face at one side of the road, facing outward. */
function wall(
  out: Triangles,
  a: Section,
  b: Section,
  off: number,
  aLow: number,
  aHigh: number,
  bLow: number,
  bHigh: number,
  side: number,
  color: Rgb,
) {
  const pa = point(a, off, 0);
  const pb = point(b, off, 0);
  out.quad(
    [pa[0], pa[1], aLow],
    [pb[0], pb[1], bLow],
    [pb[0], pb[1], bHigh],
    [pa[0], pa[1], aHigh],
    color,
    [a.rx * side, a.ry * side, 0],
  );
}

function barrier(out: Triangles, a: Section, b: Section, off: number, color: Rgb) {
  const w = BARRIER_WIDTH / 2;
  for (const side of [-1, 1])
    wall(
      out,
      a,
      b,
      off + side * w,
      a.z - 0.05,
      a.z + BARRIER_HEIGHT,
      b.z - 0.05,
      b.z + BARRIER_HEIGHT,
      side,
      color,
    );
  strip(out, a, b, off - w, off + w, BARRIER_HEIGHT, color, [0, 0, 1]);
}

function paintLines(
  out: Triangles,
  road: Road,
  s: readonly Section[],
  colors: RoadPalette,
) {
  for (const m of markingsFor(road)) {
    const half = m.kind === 'centre' ? 0.15 : 0.08;
    for (let i = 1; i < s.length; i += 1) {
      // Sections are about 6 m, so every other one makes a US dash and gap.
      if (m.kind === 'dash' && Math.floor(s[i]!.along / STEP) % 2 === 0) continue;
      strip(
        out,
        s[i - 1]!,
        s[i]!,
        m.offset - half,
        m.offset + half,
        0.03,
        m.kind === 'centre' ? colors.centre : colors.marking,
      );
    }
  }
}

/** Columns under a deck, left out wherever they would stand in a road below. */
function pillars(
  out: Triangles,
  road: Road,
  s: readonly Section[],
  edge: number,
  index: RoadIndex,
  colors: RoadPalette,
) {
  let next = PILLAR_EVERY / 2;
  for (const p of s) {
    if (p.along < next || p.z < 3.5) continue;
    next = p.along + PILLAR_EVERY;
    const columns = edge > 6 ? [-edge * 0.55, edge * 0.55] : [0];
    for (const off of columns) {
      const [x, y] = point(p, off, 0);
      if (index.covered(x, y, road, -1, p.z - 3, 1.2)) continue;
      const top = p.z - DECK_DEPTH;
      const sides = 10;
      for (let k = 0; k < sides; k += 1) {
        const [a, b] = [(k / sides) * 2 * Math.PI, ((k + 1) / sides) * 2 * Math.PI];
        const mid = (a + b) / 2;
        const r = 0.75;
        out.quad(
          [x + Math.cos(a) * r, y + Math.sin(a) * r, 0],
          [x + Math.cos(b) * r, y + Math.sin(b) * r, 0],
          [x + Math.cos(b) * r, y + Math.sin(b) * r, top],
          [x + Math.cos(a) * r, y + Math.sin(a) * r, top],
          colors.concrete,
          [Math.cos(mid), Math.sin(mid), 0],
        );
      }
    }
  }
}
