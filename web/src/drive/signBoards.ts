/** Draws the exit signs of signs.ts: a green board on a post over the shoulder. */
import * as THREE from 'three';
import type { ExitSign } from './signs';

const RANGE = 520;
const WIDTH = 5.6;
const HEIGHT = 3;

function face(lines: readonly string[]): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = 512;
  canvas.height = 274;
  const g = canvas.getContext('2d')!;
  g.fillStyle = '#0b6b3a';
  g.fillRect(0, 0, 512, 274);
  g.strokeStyle = '#ffffff';
  g.lineWidth = 7;
  g.strokeRect(12, 12, 488, 250);
  g.fillStyle = '#ffffff';
  g.textAlign = 'center';
  g.textBaseline = 'middle';
  const rows = [...lines, 'EXIT ↗'];
  rows.forEach((text, i) => {
    g.font = `600 ${i === rows.length - 1 ? 44 : 62}px Helvetica, Arial, sans-serif`;
    g.fillText(text, 256, 274 * ((i + 0.5) / rows.length) * 0.88 + 16, 450);
  });
  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 4;
  return texture;
}

export function createSignBoards() {
  const group = new THREE.Group();
  const metal = new THREE.MeshStandardMaterial({ color: 0x9aa0a6, roughness: 0.6 });
  const post = new THREE.CylinderGeometry(0.16, 0.2, 7.4, 10)
    .rotateX(Math.PI / 2)
    .translate(0, 0, 3.7);
  const back = new THREE.BoxGeometry(WIDTH, 0.12, HEIGHT).translate(0, 0.08, 6.4);
  // Stood upright and facing back down the road at the bus.
  const front = new THREE.PlaneGeometry(WIDTH, HEIGHT)
    .rotateX(Math.PI / 2)
    .translate(0, 0, 6.4);
  let signs: readonly ExitSign[] = [];
  const shown = new Map<ExitSign, THREE.Group>();

  const drop = (sign: ExitSign) => {
    const g = shown.get(sign)!;
    group.remove(g);
    const material = (g.children[2] as THREE.Mesh).material as THREE.MeshBasicMaterial;
    material.map?.dispose();
    material.dispose();
    shown.delete(sign);
  };

  return {
    group,
    set(next: readonly ExitSign[]) {
      for (const sign of [...shown.keys()]) drop(sign);
      signs = next;
    },
    update(x: number, y: number) {
      for (const sign of signs) {
        const near = Math.hypot(sign.at.x - x, sign.at.y - y) < RANGE;
        let g = shown.get(sign);
        if (!near) {
          if (g) drop(sign);
          continue;
        }
        if (!g) {
          g = new THREE.Group();
          g.add(
            new THREE.Mesh(post, metal),
            new THREE.Mesh(back, metal),
            new THREE.Mesh(
              front,
              new THREE.MeshBasicMaterial({ map: face(sign.lines), toneMapped: false }),
            ),
          );
          g.rotation.z = (-sign.at.heading * Math.PI) / 180;
          group.add(g);
          shown.set(sign, g);
        }
        g.position.set(sign.at.x - x, sign.at.y - y, sign.at.z);
      }
    },
  };
}
