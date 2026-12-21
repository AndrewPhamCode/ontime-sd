/** The pure sizing rules for the 3D fleet, kept apart from Three.js so the map
 *  can read them without pulling the 3D library into its first bundle. */

/** Below this zoom the flat sprites carry the map. A 3D model that is a handful
 *  of pixels across is just a smudge, and the sprites read better there. */
export const FLEET_MIN_ZOOM = 13;

/** On-screen length the bus is held to while zoomed out, in CSS pixels. */
const TARGET_PX = 36;
/** Floor for the size multiplier once zoomed in, so a bus is never drawn smaller
 *  than a modestly exaggerated real one. */
const MIN_MULTIPLIER = 1.5;
const EARTH_CIRCUMFERENCE_M = 40_075_016.686;

/** How many times larger than life to draw a vehicle so it spans TARGET_PX. */
export function multiplier(zoom: number, lat: number, lengthMetres: number): number {
  const metresPerPixel =
    (EARTH_CIRCUMFERENCE_M * Math.cos((lat * Math.PI) / 180)) / (512 * 2 ** zoom);
  return Math.max(MIN_MULTIPLIER, (TARGET_PX * metresPerPixel) / lengthMetres);
}
