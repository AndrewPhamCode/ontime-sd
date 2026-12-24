/** The road beside each stop: a paved bay, its kerb, and a glow that says "here".
 *
 *  The bays are drawn for clarity. OpenStreetMap does not say which of these stops have
 *  one, and many real ones are a sign beside an ordinary lane. */
import * as THREE from 'three';
import { BAY, BAY_DEPTH, LANE_WIDTH, bayAt } from './lanes';
import type { ScenePoint } from './scene';

const RANGE = 420;
const STEP = 2;
const KERB = 1.5;
const GLOW = 0x38a3ff;

export interface BayPlace {
  /** A point `left` metres left of the lane, `along` metres past the stop. */
  at: (along: number, left: number) => ScenePoint;
  /** False where the bus stops in its lane: a freeway station, a trolley platform. */
  paved: boolean;
}

interface Colors {
  road: string;
  roadEdge: string;
}

export function createStopBays(colors: Colors) {
  const group = new THREE.Group();
  const flat = (color: string | number, order: number, opacity = 1) =>
    new THREE.MeshBasicMaterial({
      color,
      toneMapped: false,
      side: THREE.DoubleSide,
      transparent: opacity < 1,
      opacity,
      depthWrite: opacity === 1,
      polygonOffset: true,
      polygonOffsetFactor: order,
      polygonOffsetUnits: order * 2,
    });
  const road = flat(colors.road, -1);
  const kerb = flat(colors.roadEdge, -1);
  const paint = flat(0xffffff, -2, 0.9);
  const glow = flat(GLOW, -3, 0.5);

  /** A strip between two sideways offsets, each a function of distance past the stop. */
  const strip = (
    place: BayPlace,
    origin: ScenePoint,
    from: number,
    to: number,
    a: (d: number) => number,
    b: (d: number) => number,
    lift: number,
    skip: (p: ScenePoint) => boolean = () => false,
  ) => {
    const position: number[] = [];
    const point = (d: number, left: number) => {
      const p = place.at(d, left);
      return [p.x - origin.x, p.y - origin.y, p.z + lift] as const;
    };
    for (let d = from; d < to; d += STEP) {
      const e = Math.min(to, d + STEP);
      if (skip(place.at((d + e) / 2, (a(d) + b(d)) / 2))) continue;
      const [p, q, r, s] = [point(d, a(d)), point(d, b(d)), point(e, b(e)), point(e, a(e))];
      position.push(...p, ...q, ...r, ...p, ...r, ...s);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(position, 3));
    return g;
  };

  let bays: { origin: ScenePoint; mesh: THREE.Group; glow: THREE.Mesh }[] = [];

  return {
    group,
    /** `covered` says whether another road crosses a point, so no kerb is laid over it. */
    set(places: readonly BayPlace[], covered: (x: number, y: number) => boolean) {
      group.traverse((o) => {
        if (o instanceof THREE.Mesh) (o.geometry as THREE.BufferGeometry).dispose();
      });
      group.clear();
      bays = places.map((place) => {
        const origin = place.at(0, 0);
        const mesh = new THREE.Group();
        const add = (g: THREE.BufferGeometry, m: THREE.Material, order: number) => {
          const part = new THREE.Mesh(g, m);
          part.renderOrder = order;
          mesh.add(part);
          return part;
        };
        const lane = -LANE_WIDTH / 2;
        if (place.paved) {
          const [from, to] = [-BAY.before - BAY.taperIn, BAY.after + BAY.taperOut];
          const edge = (d: number) => lane - 0.5 - BAY_DEPTH * bayAt([0], d);
          const over = (p: ScenePoint) => covered(p.x, p.y);
          add(
            strip(place, origin, from, to, (d) => edge(d) - KERB, edge, 0.015, over),
            kerb,
            -4,
          );
          add(
            strip(place, origin, from, to, edge, () => lane + 0.3, 0.02),
            road,
            -4,
          );
          // The dashed line a bus crosses to pull in.
          for (let d = from + 6; d < to - 4; d += 4)
            add(
              strip(
                place,
                origin,
                d,
                d + 1.6,
                () => lane - 0.1,
                () => lane + 0.08,
                0.03,
              ),
              paint,
              -3,
            );
        }
        const middle = place.paved ? -BAY_DEPTH : 0;
        const pad = add(
          strip(
            place,
            origin,
            -BAY.before,
            BAY.after,
            () => middle - 1.75,
            () => middle + 1.75,
            0.035,
          ),
          glow,
          -2,
        );
        group.add(mesh);
        return { origin, mesh, glow: pad };
      });
    },
    /** `active` is the stop being approached or served, or -1. */
    update(x: number, y: number, active: number, atStop: boolean) {
      // A slow swell on the way in, steady and brighter while the bus stands there.
      const swell = 0.5 + 0.5 * Math.sin(performance.now() / 260);
      glow.opacity = atStop ? 0.75 : 0.28 + 0.3 * swell;
      bays.forEach((bay, i) => {
        const [dx, dy] = [bay.origin.x - x, bay.origin.y - y];
        bay.mesh.visible = Math.hypot(dx, dy) < RANGE;
        bay.mesh.position.set(dx, dy, 0);
        bay.glow.visible = i === active;
      });
    },
  };
}

/** Four amber lamps that flash together, with a soft halo so they read from a distance. */
export function createHazards(width: number, length: number) {
  const group = new THREE.Group();
  const lamp = new THREE.MeshBasicMaterial({ color: 0xffa21a, toneMapped: false });
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i += 1) {
    const r = Math.hypot((i % size) / size - 0.5, Math.floor(i / size) / size - 0.5) * 2;
    data.set([255, 168, 40, Math.round(230 * Math.max(0, 1 - r) ** 2)], i * 4);
  }
  const map = new THREE.DataTexture(data, size, size);
  map.colorSpace = THREE.SRGBColorSpace;
  map.needsUpdate = true;
  const halo = new THREE.SpriteMaterial({
    map,
    transparent: true,
    depthWrite: false,
    toneMapped: false,
  });
  for (const x of [-1, 1])
    for (const y of [-1, 1]) {
      const at = [x * (width / 2 - 0.12), y * (length / 2 + 0.03), 1.25] as const;
      const mesh = new THREE.Mesh(new THREE.BoxGeometry(0.26, 0.08, 0.2), lamp);
      mesh.position.set(...at);
      const sprite = new THREE.Sprite(halo);
      sprite.position.set(at[0] * 1.08, at[1] * 1.02, at[2]);
      sprite.scale.setScalar(2.4);
      group.add(mesh, sprite);
    }
  group.visible = false;
  return {
    group,
    update(on: boolean) {
      // About 80 flashes a minute, inside the 60 to 120 the US standard allows.
      group.visible = on && performance.now() % 750 < 400;
    },
  };
}
