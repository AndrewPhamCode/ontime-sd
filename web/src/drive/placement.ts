/** Where a vehicle sits in MapLibre's world, as plain numbers.
 *
 *  MapLibre's custom-layer space is Web Mercator scaled to [0, 1]: x grows east,
 *  y grows SOUTH, z is up. The whole world is one unit wide, so a metre is a tiny
 *  number that gets bigger toward the poles. Kept free of Three.js and MapLibre
 *  so it can be unit-tested without WebGL. */

const EARTH_CIRCUMFERENCE_M = 40_075_016.686;

export interface Placement {
  /** Mercator x, y of the vehicle (0..1). */
  x: number;
  y: number;
  /** Mercator units per metre at this latitude. */
  scale: number;
  /** Heading in radians, clockwise from north. */
  heading: number;
}

export function placement(lon: number, lat: number, headingDeg: number): Placement {
  const clamped = Math.max(-85.0511, Math.min(85.0511, lat));
  const rad = (clamped * Math.PI) / 180;
  return {
    x: (lon + 180) / 360,
    y: (1 - Math.log(Math.tan(Math.PI / 4 + rad / 2)) / Math.PI) / 2,
    scale: 1 / (EARTH_CIRCUMFERENCE_M * Math.cos(rad)),
    heading: (headingDeg * Math.PI) / 180,
  };
}
