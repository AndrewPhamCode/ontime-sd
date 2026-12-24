/** Simulated cars around the replayed bus.
 *
 *  None of this is data. The bus is real, its position comes from recorded pings, and
 *  it does not react to anything here. The cars are scenery that reacts to the bus:
 *  they queue behind it, go round it, and get out of its way.
 *
 *  Following distance is the Intelligent Driver Model (Treiber, Hennecke and Helbing,
 *  2000): one formula for acceleration from a car's own speed, the gap ahead and the
 *  closing speed. Each car lives on a lane of the route as a distance along it, so the
 *  whole simulation is one-dimensional per lane and never has to steer. */
import { LANE_WIDTH, lanePoint, sampleIndex, type Corridor } from './lanes';

export interface Car {
  id: number;
  /** Distance along the route, metres. */
  s: number;
  v: number;
  /** 1 goes the bus's way, -1 is oncoming. */
  dir: 1 | -1;
  /** Lane index: from the right going our way, from the median when oncoming. */
  lane: number;
  /** Where it is drawn, in metres left of the rightmost lane. Follows `lane`. */
  left: number;
  length: number;
  /** Index into the car models, and a 0 to 1 pick for the paint. */
  model: number;
  paint: number;
  /** This driver's speed relative to the limit. */
  pace: number;
  braking: boolean;
  /** 0 to 1, eased in on arrival. */
  shown: number;
}

export interface BusState {
  s: number;
  v: number;
  left: number;
  /** Where it will be a few seconds from now, so cars clear the lane first. */
  leftSoon: number;
  length: number;
}

/** Repeated from vehicleLayer.ts, which would pull Three.js into this module. */
export const BUS_LENGTH_M = 12.2;
/** Hatchback, sedan, SUV, sports car: the models in cars.ts, in its order. */
export const CAR_LENGTHS = [4.4, 5.2, 4.9, 4.5] as const;

const AHEAD = 330;
const BEHIND = 130;
const MAX_ACCEL = 1.6;
const COMFORT_BRAKE = 2.2;
const HARD_BRAKE = 7;
const HEADWAY = 1.4;
const MIN_GAP = 2.4;
const LANE_CHANGE_MPS = 1.3;
const CORNER_ACCEL = 2.2;
const MPS_PER_MPH = 0.44704;
/** For roads with no posted limit. Only cars use it, and it is never displayed. */
const DEFAULT_MPS = 13;
const MAX_STEP = 0.2;
const CLEAR_OF_BUS = 2;
/** How far ahead a driver sees that their lane ends. Turn pockets shorter than this
 *  are never entered. */
const LANE_END_SIGHT = 140;

/** Small seeded generator: the same trip and moment always gives the same cars. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** IDM acceleration. `gap` is bumper to bumper; Infinity for an open road. */
export function idm(v: number, desired: number, gap: number, leaderV: number): number {
  const free = 1 - (v / Math.max(0.1, desired)) ** 4;
  const closing = (v * (v - leaderV)) / (2 * Math.sqrt(MAX_ACCEL * COMFORT_BRAKE));
  const wanted = MIN_GAP + Math.max(0, v * HEADWAY + closing);
  const crowd = gap === Infinity ? 0 : (wanted / Math.max(0.1, gap)) ** 2;
  return Math.max(-HARD_BRAKE, MAX_ACCEL * (free - crowd));
}

/** The speed the road allows at each sample: the limit, slower through a bend, with
 *  the slowing spread over the approach so cars brake before it and not in it. */
function speedCaps(c: Corridor): Float32Array {
  const n = c.lanes.length;
  const caps = new Float32Array(n);
  for (let i = 0; i < n; i += 1) {
    const d = i * c.step;
    const limit = c.mph[i] ? c.mph[i]! * MPS_PER_MPH : DEFAULT_MPS;
    const turn = lanePoint(c, d + 8).heading - lanePoint(c, d - 8).heading;
    const bend = Math.abs(((turn + 540) % 360) - 180) * (Math.PI / 180);
    caps[i] = Math.min(
      limit,
      Math.max(3, Math.sqrt(CORNER_ACCEL / Math.max(1e-6, bend / 16))),
    );
  }
  const reach = 2 * COMFORT_BRAKE * c.step;
  for (let i = 1; i < n; i += 1)
    caps[i] = Math.min(caps[i]!, Math.sqrt(caps[i - 1]! ** 2 + reach));
  for (let i = n - 2; i >= 0; i -= 1)
    caps[i] = Math.min(caps[i]!, Math.sqrt(caps[i + 1]! ** 2 + reach));
  return caps;
}

export class Traffic {
  cars: Car[] = [];
  private readonly caps: Float32Array;
  private random: () => number;
  private nextId = 1;
  /** Space to leave before the next car, by "direction:lane". */
  private readonly spacing = new Map<string, number>();

  constructor(
    private readonly c: Corridor,
    private readonly seed: number,
  ) {
    this.caps = speedCaps(c);
    this.random = mulberry32(seed);
  }

  /** Start again around a bus that has just been put somewhere, as after a seek. */
  reset(bus: BusState): void {
    this.random = mulberry32(this.seed ^ Math.round(bus.s / 10));
    this.cars = [];
    this.spacing.clear();
    for (const dir of [1, -1] as const) {
      for (let lane = 0; lane < 8; lane += 1) {
        let s = bus.s - BEHIND + this.random() * 40;
        while (s < bus.s + AHEAD) {
          if (this.laneOpen(dir, lane, s) && this.laneEnd(dir, lane, s) === Infinity) {
            const car = this.make(dir, lane, s);
            car.shown = 1;
            if (dir === -1 || !this.touchesBus(car, bus, 6)) this.cars.push(car);
          }
          s += this.nextGap(s);
        }
      }
    }
  }

  /** Move everything on by `dt` seconds of replay time. The bus is given, not moved. */
  step(bus: BusState, dt: number): void {
    const n = Math.max(1, Math.ceil(dt / MAX_STEP));
    const h = dt / n;
    for (let i = 0; i < n; i += 1) {
      // The bus's own movement is spread over the sub-steps too, or at 30x it would
      // arrive all at once and shove the cars in front of it.
      this.advance({ ...bus, s: bus.s - bus.v * h * (n - 1 - i) }, h);
    }
  }

  private laneOpen(dir: 1 | -1, lane: number, s: number): boolean {
    if (s < 0 || s > this.c.length) return false;
    const i = sampleIndex(this.c, s);
    return lane < (dir === 1 ? this.c.lanes[i]! : this.c.oncoming[i]!);
  }

  /** Metres to where this lane stops while others carry on, or Infinity. A road that
   *  stops altogether is a gap in the map, not something to brake for. */
  private laneEnd(dir: 1 | -1, lane: number, s: number): number {
    const counts = dir === 1 ? this.c.lanes : this.c.oncoming;
    const from = sampleIndex(this.c, s);
    for (let k = 1; k * this.c.step <= LANE_END_SIGHT; k += 1) {
      const count = counts[from + k * dir];
      if (!count) return Infinity;
      // Samples cover half a step either side, so the lane is gone that much sooner.
      if (lane >= count)
        return Math.max(0, Math.abs((from + k * dir) * this.c.step - s) - this.c.step / 2);
    }
    return Infinity;
  }

  private laneLeft(dir: 1 | -1, lane: number, s: number): number {
    const base = dir === 1 ? 0 : this.c.oncomingOffset[sampleIndex(this.c, s)]!;
    return base + lane * LANE_WIDTH;
  }

  private cap(s: number): number {
    return this.caps[sampleIndex(this.c, s)]!;
  }

  private nextGap(s: number): number {
    return 14 + this.cap(s) * (1.2 + this.random() * 4.5);
  }

  private make(dir: 1 | -1, lane: number, s: number): Car {
    const roll = this.random();
    const model = roll < 0.36 ? 0 : roll < 0.68 ? 1 : roll < 0.97 ? 2 : 3;
    const pace = 0.88 + this.random() * 0.2;
    return {
      id: this.nextId++,
      s,
      v: this.cap(s) * pace,
      dir,
      lane,
      left: this.laneLeft(dir, lane, s),
      length: CAR_LENGTHS[model]!,
      model,
      paint: this.random(),
      pace,
      braking: false,
      shown: 0,
    };
  }

  /** Whether a lane position is inside the strip the bus occupies or is moving to. */
  private inBusStrip(left: number, bus: BusState): boolean {
    const lo = Math.min(bus.left, bus.leftSoon) - LANE_WIDTH * 0.8;
    const hi = Math.max(bus.left, bus.leftSoon) + LANE_WIDTH * 0.8;
    return left > lo && left < hi;
  }

  private touchesBus(car: Car, bus: BusState, margin: number): boolean {
    if (car.dir !== 1) return false;
    if (!this.inBusStrip(car.lane * LANE_WIDTH, bus) && !this.inBusStrip(car.left, bus))
      return false;
    return Math.abs(car.s - bus.s) < (car.length + bus.length) / 2 + margin;
  }

  /** The nearest thing ahead in a lane, as a gap and a speed. */
  private leader(car: Car, lane: number, bus: BusState): { gap: number; v: number } {
    let gap = Infinity;
    let v = 0;
    for (const other of this.cars) {
      if (other === car || other.dir !== car.dir || other.lane !== lane) continue;
      const ahead = (other.s - car.s) * car.dir;
      if (ahead <= 0) continue;
      const g = ahead - (other.length + car.length) / 2;
      if (g < gap) {
        gap = g;
        v = other.v;
      }
    }
    if (car.dir === 1 && bus.s > car.s && this.inBusStrip(lane * LANE_WIDTH, bus)) {
      const g = bus.s - car.s - (bus.length + car.length) / 2;
      if (g < gap) {
        gap = g;
        v = bus.v;
      }
    }
    // The end of the lane is a wall, so a car that cannot merge waits for a gap.
    const end = this.laneEnd(car.dir, lane, car.s) - car.length / 2 - 1;
    if (end < gap) {
      gap = end;
      v = 0;
    }
    return { gap, v };
  }

  /** Room to move into a lane without making anyone there brake hard. */
  private canEnter(car: Car, lane: number, bus: BusState): boolean {
    if (lane < 0 || !this.laneOpen(car.dir, lane, car.s)) return false;
    // Moving right to leave a lane that ends is fine even if the next one ends too.
    if (lane > car.lane && this.laneEnd(car.dir, lane, car.s) < Infinity) return false;
    const merging = this.laneEnd(car.dir, car.lane, car.s) < Infinity;
    for (const other of this.cars) {
      if (other === car || other.dir !== car.dir || other.lane !== lane) continue;
      const ahead = (other.s - car.s) * car.dir;
      const gap = Math.abs(ahead) - (other.length + car.length) / 2;
      const closing = ahead > 0 ? car.v - other.v : other.v - car.v;
      if (gap < (merging ? 2 + Math.max(0, closing) : 5 + Math.max(0, closing) * 2))
        return false;
    }
    if (car.dir === 1 && this.inBusStrip(lane * LANE_WIDTH, bus)) {
      const gap = Math.abs(bus.s - car.s) - (bus.length + car.length) / 2;
      const closing = bus.s > car.s ? car.v - bus.v : bus.v - car.v;
      if (gap < 8 + Math.max(0, closing) * 3) return false;
    }
    return true;
  }

  private changeLane(car: Car, gap: number, leaderV: number, bus: BusState): void {
    const ends = this.laneEnd(car.dir, car.lane, car.s) < Infinity;
    if (ends && this.canEnter(car, car.lane - 1, bus)) {
      car.lane -= 1;
      return;
    }
    // Still moving over from the last change.
    if (Math.abs(car.left - this.laneLeft(car.dir, car.lane, car.s)) > 0.4) return;
    const wants = this.cap(car.s) * car.pace;
    const heldUp = gap < 12 + car.v * 1.8 && leaderV < wants * 0.75;
    const busComing =
      car.dir === 1 &&
      car.s > bus.s &&
      car.s - bus.s < 20 + bus.v * 3 &&
      bus.v > car.v + 1 &&
      this.inBusStrip(car.lane * LANE_WIDTH, bus);
    if (!heldUp && !busComing) return;
    for (const lane of [car.lane + 1, car.lane - 1]) {
      if (!this.canEnter(car, lane, bus)) continue;
      if (!busComing && this.leader(car, lane, bus).gap < gap + 12) continue;
      car.lane = lane;
      return;
    }
  }

  private advance(bus: BusState, dt: number): void {
    for (const car of this.cars) {
      const { gap, v } = this.leader(car, car.lane, bus);
      const accel = idm(car.v, this.cap(car.s) * car.pace, gap, v);
      car.braking = accel < -0.7 || (car.v < 0.4 && gap < 12);
      car.v = Math.max(0, car.v + accel * dt);
      this.changeLane(car, gap, v, bus);
    }
    for (const car of this.cars) {
      car.s += car.v * car.dir * dt;
      const target = this.laneLeft(car.dir, car.lane, car.s);
      const most = LANE_CHANGE_MPS * dt;
      car.left += Math.max(-most, Math.min(most, target - car.left));
      // Fade out before the mapped road runs out, and in on arrival.
      const roadEnds = !this.laneOpen(car.dir, 0, car.s + car.dir * (6 + car.v * 1.2));
      car.shown = Math.max(0, Math.min(1, car.shown + (roadEnds ? -dt : dt) / 0.8));
    }
    this.yieldToBus(bus);
    this.cars = this.cars.filter(
      (car, i) =>
        car.s > bus.s - BEHIND - 20 &&
        car.s < bus.s + AHEAD + 20 &&
        this.laneOpen(car.dir, car.lane, car.s) &&
        !this.overlapsEarlier(car, i),
    );
    this.spawn(bus);
  }

  /** The bus follows recorded pings, so it may drive at a car that has nowhere to go.
   *  The car gives way: it is carried along in front, and so is whatever it meets. */
  private yieldToBus(bus: BusState): void {
    const strip = this.cars
      .filter((car) => car.dir === 1 && this.touchesBus(car, bus, 400))
      .sort((a, b) => a.s - b.s);
    let front = bus.s + bus.length / 2 + CLEAR_OF_BUS;
    for (const car of strip) {
      if (car.s < bus.s) continue;
      const least = front + car.length / 2;
      if (car.s >= least) break;
      car.s = least;
      car.v = Math.max(car.v, bus.v);
      front = car.s + car.length / 2 + CLEAR_OF_BUS;
    }
    let rear = bus.s - bus.length / 2 - CLEAR_OF_BUS;
    for (const car of strip.reverse()) {
      if (car.s >= bus.s) continue;
      const most = rear - car.length / 2;
      if (car.s <= most) break;
      car.s = most;
      car.v = Math.min(car.v, bus.v);
      rear = car.s - car.length / 2 - CLEAR_OF_BUS;
    }
  }

  /** Two cars in one place, after a lane ended or a shove. Drop the later one. */
  private overlapsEarlier(car: Car, index: number): boolean {
    for (let k = 0; k < index; k += 1) {
      const other = this.cars[k]!;
      if (other.dir !== car.dir || other.lane !== car.lane) continue;
      if (Math.abs(other.s - car.s) < (other.length + car.length) / 2) return true;
    }
    return false;
  }

  /** Bring cars in at the edges of the area around the bus, out of sight. */
  private spawn(bus: BusState): void {
    for (const dir of [1, -1] as const) {
      for (let lane = 0; lane < 8; lane += 1) {
        const at = bus.s + AHEAD;
        this.spawnAt(dir, lane, at);
        // Only cars going our way can come up from behind, and only on a clear lane.
        if (dir === 1 && this.cap(bus.s - BEHIND) > bus.v + 1)
          this.spawnAt(dir, lane, bus.s - BEHIND);
      }
    }
  }

  private spawnAt(dir: 1 | -1, lane: number, s: number): void {
    if (!this.laneOpen(dir, lane, s) || this.laneEnd(dir, lane, s) < Infinity) return;
    const key = `${dir}:${lane}`;
    const needed = this.spacing.get(key) ?? this.nextGap(s);
    this.spacing.set(key, needed);
    for (const car of this.cars)
      if (car.dir === dir && car.lane === lane && Math.abs(car.s - s) < needed) return;
    this.cars.push(this.make(dir, lane, s));
    this.spacing.delete(key);
  }
}
