/** Green exit signs beside the freeway, saying what OpenStreetMap says the real one does.
 *
 *  The wording is mapped (`destination` and `destination:ref` on the ramp). The position
 *  is a guess: a set distance before the ramp leaves. */
import type { LonLat } from '../lib/replay';
import { describeRoad, roadAt, type Road, type RoadProfile } from '../lib/roads';
import { lanePoint, toLocal, type Corridor } from './lanes';
import type { ScenePoint } from './scene';

const BEFORE_RAMP = 70;
/** How far from the bus's lane a ramp may start and still leave this carriageway. */
const REACH = 24;
const MIN_GAP = 160;

export interface ExitSign {
  distance: number;
  at: ScenePoint;
  lines: string[];
}

export function signText(road: Road): string[] {
  const places = (road.destination ?? '').split(';').map((p) => p.trim());
  const ref = road.destinationRef ? describeRoad(road).name.replace(/^to /, '') : '';
  return [ref, ...places].filter(Boolean).slice(0, 2);
}

export function exitSigns(
  corridor: Corridor,
  profile: RoadProfile | null,
  roads: readonly Road[],
): ExitSign[] {
  if (!profile) return [];
  const freeway: { d: number; x: number; y: number; heading: number }[] = [];
  for (let d = 0; d < corridor.length; d += 20) {
    if (roadAt(profile, d)?.road.class !== 'motorway') continue;
    const p = lanePoint(corridor, d);
    freeway.push({ d, x: p.x, y: p.y, heading: p.heading });
  }
  const found: ExitSign[] = [];
  for (const road of roads) {
    if (road.class !== 'motorway_link') continue;
    const lines = signText(road);
    if (lines.length === 0) continue;
    const [x, y] = toLocal(corridor.frame, road.line[0]!);
    const [ex, ey] = toLocal(corridor.frame, road.line[1] as LonLat);
    const near = freeway.find((p) => {
      if (Math.abs(p.x - x) > REACH || Math.abs(p.y - y) > REACH) return false;
      // Leaving in the bus's direction, not joining from it or on the far side.
      const a = (p.heading * Math.PI) / 180;
      const l = Math.hypot(ex - x, ey - y) || 1;
      return ((ex - x) * Math.sin(a) + (ey - y) * Math.cos(a)) / l > 0.8;
    });
    if (!near) continue;
    const distance = Math.max(0, near.d - BEFORE_RAMP);
    found.push({ distance, at: lanePoint(corridor, distance, -4.6), lines });
  }
  found.sort((a, b) => a.distance - b.distance);
  return found.filter((s, i) => i === 0 || s.distance - found[i - 1]!.distance > MIN_GAP);
}
