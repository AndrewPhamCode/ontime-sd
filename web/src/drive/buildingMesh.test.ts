import { describe, expect, it } from 'vitest';
import {
  STYLE,
  addBuilding,
  boundingBox,
  emptyMesh,
  styleOf,
  type Point,
} from './buildingMesh';

const rect = (w: number, d: number): Point[] => [
  [0, 0],
  [w, 0],
  [w, d],
  [0, d],
];
const build = (rings: Point[][], height: number, base = 0) => {
  const out = emptyMesh();
  addBuilding(out, { rings, height, base }, 0.37);
  return out;
};
const heights = (m: { position: number[] }) => m.position.filter((_, i) => i % 3 === 2);

describe('buildings', () => {
  it('picks a style from size and height', () => {
    expect(styleOf(150, 5, 0)).toBe(STYLE.house);
    expect(styleOf(900, 8, 0)).toBe(STYLE.block);
    expect(styleOf(900, 120, 0)).toBe(STYLE.tower);
    expect(styleOf(10, 3, 0)).toBe(STYLE.plain);
  });

  it('finds the rectangle of a turned building', () => {
    const c = Math.SQRT1_2;
    const turned = rect(20, 10).map(([x, y]): Point => [x * c - y * c, x * c + y * c]);
    const box = boundingBox(turned);
    expect(box.long).toBeCloseTo(20);
    expect(box.short).toBeCloseTo(10);
  });

  it('peaks a house above its walls and keeps a block at its mapped height', () => {
    expect(Math.max(...heights(build([rect(14, 10)], 5)))).toBeGreaterThan(6);
    const block = build([rect(40, 30)], 12);
    const walls = heights(block).filter((_, i) => block.wall[i * 4 + 2]! > 0);
    expect(Math.max(...walls)).toBe(12);
  });

  it('faces every wall outward whichever way the footprint was drawn', () => {
    for (const ring of [rect(40, 30), rect(40, 30).reverse()]) {
      const m = build([ring], 12);
      for (let i = 0; i < m.position.length / 3; i += 1) {
        if (m.wall[i * 4 + 2] === 0) continue;
        const [x, y] = [m.position[i * 3]! - 20, m.position[i * 3 + 1]! - 15];
        expect(x * m.normal[i * 3]! + y * m.normal[i * 3 + 1]!).toBeGreaterThan(0);
      }
    }
  });

  it('starts an upper storey at its base', () => {
    expect(Math.min(...heights(build([rect(30, 30)], 90, 40)))).toBe(40);
  });

  it('keeps its arrays in step, courtyard and junk included', () => {
    const hole: Point[] = [
      [10, 10],
      [20, 10],
      [20, 20],
      [10, 20],
    ];
    for (const m of [
      build([rect(40, 30), hole], 15),
      build(
        [
          [
            [0, 0],
            [1, 1],
          ],
        ],
        9,
      ),
    ]) {
      const n = m.position.length / 3;
      expect(m.normal).toHaveLength(n * 3);
      expect(m.color).toHaveLength(n * 3);
      expect(m.wall).toHaveLength(n * 4);
      expect(m.look).toHaveLength(n * 2);
      expect(m.position.every(Number.isFinite)).toBe(true);
    }
  });
});
