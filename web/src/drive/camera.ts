import type { LonLat } from '../lib/replay';
import { toLonLat, type Frame } from './lanes';

const radians = (d: number) => (d * Math.PI) / 180;
// MapLibre's fixed field of view puts its camera 1.5 screen heights from the centre.
const DISTANCE_PER_HEIGHT = 0.5 / Math.tan(0.6435011087932844 / 2);

/** Where to aim the map so the camera follows something `z` metres above the ground.
 *
 *  MapLibre 4 can only aim at a point on the ground. Looking at a raised bus is the same
 *  view as looking along the same line to the ground behind it, from further out. So the
 *  centre moves ahead and the zoom drops, and the camera itself ends up exactly `z`
 *  metres higher than it would be over a flat road. */
export function aimAt(
  frame: Frame,
  at: { x: number; y: number; z: number },
  view: { zoom: number; pitch: number; bearing: number },
  screenHeight: number,
): { center: LonLat; zoom: number } {
  const pitch = radians(view.pitch);
  const bearing = radians(view.bearing);
  const ahead = at.z * Math.tan(pitch);
  const [lon, lat] = toLonLat(frame, at.x, at.y);
  const pixelsPerMetre = (512 * 2 ** view.zoom) / (40075016.686 * Math.cos(radians(lat)));
  const distance = (screenHeight * DISTANCE_PER_HEIGHT) / pixelsPerMetre;
  return {
    center:
      at.z === 0
        ? [lon, lat]
        : toLonLat(
            frame,
            at.x + Math.sin(bearing) * ahead,
            at.y + Math.cos(bearing) * ahead,
          ),
    zoom: view.zoom - Math.log2(1 + at.z / Math.cos(pitch) / distance),
  };
}
