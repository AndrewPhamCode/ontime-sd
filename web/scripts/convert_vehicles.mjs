/** Turns the two downloaded vehicle models into the one file Drive loads.
 *
 *    node scripts/convert_vehicles.mjs <RoAZ_5236.fbx> <UltimatePack.fbx> <out.glb>
 *
 *  Run by hand when a model changes, not by the build. The downloads are not in the
 *  repo: public/models/CREDITS.md says where they come from. Everything comes out in the
 *  scene's frame: metres, x right, y forward, z up, wheels on z = 0, centred. */
import { readFileSync, writeFileSync } from 'node:fs';
import * as THREE from 'three';
import { GLTFExporter } from 'three/examples/jsm/exporters/GLTFExporter.js';
import { FBXLoader } from 'three/examples/jsm/loaders/FBXLoader.js';
import {
  mergeGeometries,
  mergeVertices,
} from 'three/examples/jsm/utils/BufferGeometryUtils.js';

// The loader and exporter expect a browser. This is as much of one as they use.
const image = { addEventListener() {}, removeEventListener() {} };
globalThis.window = globalThis;
globalThis.document = { createElementNS: () => image };
globalThis.FileReader = class {
  readAsArrayBuffer(blob) {
    void blob.arrayBuffer().then((b) => {
      this.result = b;
      this.onloadend();
    });
  }
};

const [busFile, carFile, outFile] = process.argv.slice(2);
const load = (file) => {
  const b = readFileSync(file);
  const root = new FBXLoader().parse(
    b.buffer.slice(b.byteOffset, b.byteOffset + b.length),
    '',
  );
  root.updateMatrixWorld(true);
  return root;
};

/** A mesh's triangles where they are really drawn: posed by its bones, then placed. */
function baked(mesh) {
  const g = mesh.geometry.index ? mesh.geometry.toNonIndexed() : mesh.geometry.clone();
  const p = g.getAttribute('position');
  const v = new THREE.Vector3();
  const position = new Float32Array(p.count * 3);
  for (let i = 0; i < p.count; i += 1) {
    if (mesh.isSkinnedMesh) mesh.getVertexPosition(i, v);
    else v.fromBufferAttribute(p, i);
    v.applyMatrix4(mesh.matrixWorld).toArray(position, i * 3);
  }
  const normal = new Float32Array(p.count * 3);
  const n = g.getAttribute('normal');
  // Both files only move and evenly scale, so directions survive the same matrix.
  const turn = new THREE.Matrix3().getNormalMatrix(mesh.matrixWorld);
  for (let i = 0; i < p.count; i += 1)
    v.fromBufferAttribute(n, i)
      .applyMatrix3(turn)
      .normalize()
      .toArray(normal, i * 3);
  const out = new THREE.BufferGeometry();
  out.setAttribute('position', new THREE.BufferAttribute(position, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(normal, 3));
  out.setAttribute(
    'uv',
    new THREE.Float32BufferAttribute([...g.getAttribute('uv').array], 2),
  );
  out.groups = g.groups;
  return out;
}

/** The files face -z with y up. The scene faces +y with z up. */
const toScene = new THREE.Matrix4().set(1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1);

/** Put a set of parts on the ground, centred, `scale` metres to the unit. */
function settle(parts, scale) {
  const box = new THREE.Box3();
  for (const g of Object.values(parts)) {
    g.applyMatrix4(toScene).scale(scale, scale, scale);
    g.computeBoundingBox();
    box.union(g.boundingBox);
  }
  const c = box.getCenter(new THREE.Vector3());
  for (const g of Object.values(parts)) g.translate(-c.x, -c.y, -box.min.z);
  return box.getSize(new THREE.Vector3());
}

/** Give every triangle its material's colour, since the cars have no textures. */
function painted(mesh) {
  const g = baked(mesh);
  g.deleteAttribute('uv');
  const materials = [mesh.material].flat();
  const count = g.getAttribute('position').count;
  const color = new Float32Array(count * 3);
  const groups = g.groups.length ? g.groups : [{ start: 0, count, materialIndex: 0 }];
  const part = mesh.name.replace(/\d+$/, '');
  for (const { start, count: n, materialIndex } of groups)
    for (let i = start; i < start + n; i += 1) {
      const c = materials[materialIndex].color.clone();
      // Pure black swallows all shading. Real tyres, trim and glass are not that dark.
      if (part === 'Tires') c.setHex(0x17181a);
      else if (part === 'Window') c.setHex(0x1a222b);
      else if (part === 'Rims') c.multiplyScalar(2.2);
      else if (c.r + c.g + c.b < 0.02) c.setHex(0x101113);
      c.toArray(color, i * 3);
    }
  g.setAttribute('color', new THREE.BufferAttribute(color, 3));
  g.clearGroups();
  return g;
}

const scene = new THREE.Scene();
const add = (name, geometry) => {
  geometry.clearGroups();
  const mesh = new THREE.Mesh(
    mergeVertices(geometry, 1e-4),
    new THREE.MeshStandardMaterial(),
  );
  mesh.name = name;
  scene.add(mesh);
};

const bus = load(busFile);
const wheels = [];
const parts = {};
bus.traverse((o) => {
  if (!o.isMesh) return;
  if (o.name.startsWith('Wheel')) wheels.push(baked(o));
  if (o.name === 'RoAZ_Low') parts.shell = baked(o);
  if (o.name === 'RoAZ_Interior') parts.interior = baked(o);
});
parts.wheels = mergeGeometries(wheels);
console.log('bus', settle(parts, 1));
for (const [name, g] of Object.entries(parts)) add(`bus_${name}`, g);

// The everyday ones. The rest of the pack is supercars, which San Diego has few of.
const cars = load(carFile);
const WANTED = { hatch: 'Ford', sedan: 'Mercedes', suv: 'Land_Rover', sports: 'Artura' };
for (const [name, source] of Object.entries(WANTED)) {
  const car = { paint: [], trim: [], tail: [] };
  for (const mesh of cars.getObjectByName(source).children) {
    const part = mesh.name.replace(/\d+$/, '');
    const g = painted(mesh);
    car[part === 'Paint' ? 'paint' : part === 'Rear' ? 'tail' : 'trim'].push(g);
  }
  const merged = Object.fromEntries(
    Object.entries(car).map(([k, g]) => [k, mergeGeometries(g)]),
  );
  console.log(name, settle(merged, 0.01));
  merged.paint.deleteAttribute('color');
  merged.tail.deleteAttribute('color');
  for (const [k, g] of Object.entries(merged)) add(`${name}_${k}`, g);
}

const glb = await new GLTFExporter().parseAsync(scene, { binary: true });
writeFileSync(outFile, Buffer.from(glb));
console.log('wrote', outFile, glb.byteLength);
