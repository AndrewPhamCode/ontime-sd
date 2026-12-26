/// <reference types="node" />
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { CAR_MODELS } from './cars';
import { CAR_LENGTHS } from './traffic';

interface Gltf {
  nodes: { name: string; mesh: number }[];
  meshes: { primitives: { attributes: { POSITION: number } }[] }[];
  accessors: { min: number[]; max: number[] }[];
}

/** The JSON half of the .glb: a 12 byte header, then a length, a tag and the text. */
function read(): Gltf {
  const file = readFileSync('public/models/vehicles.glb');
  return JSON.parse(file.toString('utf8', 20, 20 + file.readUInt32LE(12))) as Gltf;
}
const gltf = read();
const extent = (prefix: string, axis: number) => {
  const boxes = gltf.nodes
    .filter((n) => n.name.startsWith(prefix))
    .map((n) => gltf.accessors[gltf.meshes[n.mesh]!.primitives[0]!.attributes.POSITION]!);
  return [
    Math.min(...boxes.map((b) => b.min[axis]!)),
    Math.max(...boxes.map((b) => b.max[axis]!)),
  ] as const;
};

describe('vehicles.glb', () => {
  it('has every part the scene asks for', () => {
    const names = gltf.nodes.map((n) => n.name);
    for (const part of ['bus_shell', 'bus_interior', 'bus_wheels'])
      expect(names).toContain(part);
    for (const car of CAR_MODELS)
      for (const part of ['paint', 'trim', 'tail'])
        expect(names).toContain(`${car}_${part}`);
  });

  it('is as long as the traffic simulation thinks, and stands on the road', () => {
    CAR_MODELS.forEach((car, i) => {
      const [back, front] = extent(`${car}_`, 1);
      expect(Math.abs(front - back - CAR_LENGTHS[i]!)).toBeLessThan(0.1);
      expect(extent(`${car}_`, 2)[0]).toBeCloseTo(0, 2);
    });
    const [back, front] = extent('bus_', 1);
    expect(Math.abs(front - back - 12.2)).toBeLessThan(0.1);
  });
});
