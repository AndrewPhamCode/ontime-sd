/** Top-down art for Drive mode: an MTS-style bus and a San Diego trolley.
 *
 *  Drawn to a canvas rather than shipped as images, like the main map's icons, so
 *  there is no asset to host and it stays sharp at 2x. The front of the vehicle is
 *  the top of the image, which is what lets the map rotate it to the heading.
 *
 *  The bus follows MTS's own livery from above: a white body with blue and green
 *  stripes down both sides, grey air conditioning pods on the roof, and a dark
 *  windscreen with an amber destination sign. The trolley is the red articulated
 *  two-section car, with a bellows joint in the middle and a pantograph on top.
 */

export const ICON_MTS_BUS = 'drive-mts-bus';
export const ICON_MTS_TROLLEY = 'drive-mts-trolley';

const SCALE = 2;
const WIDTH = 26;
export const BUS_LENGTH = 70;
export const TROLLEY_LENGTH = 100;

function canvas(height: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const element = document.createElement('canvas');
  element.width = WIDTH * SCALE;
  element.height = height * SCALE;
  const context = element.getContext('2d');
  if (!context) throw new Error('2d canvas context unavailable');
  context.scale(SCALE, SCALE);
  return [element, context];
}

function pill(
  context: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number,
  fill: string | CanvasGradient,
  stroke?: string,
) {
  context.beginPath();
  context.roundRect(x, y, w, h, r);
  context.fillStyle = fill;
  context.fill();
  if (stroke) {
    context.lineWidth = 0.8;
    context.strokeStyle = stroke;
    context.stroke();
  }
}

/** Tyres poke out from under the body, which is what makes the shape a vehicle
 *  rather than a capsule. Drawn first so the body covers their inner half. */
function drawTyres(context: CanvasRenderingContext2D, tyreRows: number[]) {
  context.fillStyle = '#0c0f14';
  for (const y of tyreRows) {
    context.beginPath();
    context.roundRect(1.4, y, 2.6, 7.5, 1);
    context.roundRect(WIDTH - 4, y, 2.6, 7.5, 1);
    context.fill();
  }
}

/** Windscreen, destination sign, mirrors and headlights. */
function drawFront(context: CanvasRenderingContext2D, sign: string) {
  // Windscreen, with a faint sky reflection across it.
  const glass = context.createLinearGradient(0, 3, 0, 12);
  glass.addColorStop(0, '#1b2e4a');
  glass.addColorStop(1, '#0b1626');
  pill(context, 5.2, 3, WIDTH - 10.4, 8.5, 2.6, glass);
  pill(context, 6.5, 4.2, WIDTH - 13, 1, 0.5, 'rgba(170, 210, 255, 0.35)');
  // Destination sign.
  pill(context, 8, 3.6, WIDTH - 16, 1.9, 0.8, sign);
  // Mirrors.
  pill(context, 0.6, 9.5, 3, 3.6, 1, '#1a1d23');
  pill(context, WIDTH - 3.6, 9.5, 3, 3.6, 1, '#1a1d23');
  // Headlights.
  for (const x of [6.4, WIDTH - 6.4]) {
    context.beginPath();
    context.arc(x, 2.4, 1.3, 0, Math.PI * 2);
    context.fillStyle = '#fff6c9';
    context.fill();
  }
}

function drawRear(context: CanvasRenderingContext2D, bottom: number) {
  pill(context, 6.5, bottom - 10, WIDTH - 13, 5.5, 1.6, '#c3ccd8', '#8c9bb0');
  for (const x of [4.6, WIDTH - 8.6])
    pill(context, x, bottom - 3.6, 4, 1.8, 0.8, '#ff3b3b');
}

function drawBus(): ImageData {
  const [element, context] = canvas(BUS_LENGTH);
  drawTyres(context, [14, 50]);

  const body = context.createLinearGradient(3.5, 0, WIDTH - 3.5, 0);
  body.addColorStop(0, '#dfe5ec');
  body.addColorStop(0.5, '#ffffff');
  body.addColorStop(1, '#dfe5ec');
  pill(context, 3.5, 1.5, WIDTH - 7, BUS_LENGTH - 3, 5.5, body, '#8c9bb0');

  // MTS livery: blue and green running down both sides of the roof.
  for (const mirror of [false, true]) {
    const blue = mirror ? WIDTH - 5.4 - 2.6 : 5.4;
    const green = mirror ? WIDTH - 8.4 - 1.6 : 8.4;
    pill(context, blue, 14, 2.6, BUS_LENGTH - 26, 1.3, '#0a5fb4');
    pill(context, green, 14, 1.6, BUS_LENGTH - 26, 0.8, '#2faa4f');
  }

  // Air conditioning pods and a vent on the roof.
  pill(context, 9.3, 21, 7.4, 10, 1.6, '#cfd6df', '#9aa7b8');
  pill(context, 9.3, 35, 7.4, 10, 1.6, '#cfd6df', '#9aa7b8');
  pill(context, 10, 49, 6, 5, 1.2, '#dde3ea', '#9aa7b8');

  drawFront(context, '#ffb020');
  drawRear(context, BUS_LENGTH);
  return context.getImageData(0, 0, element.width, element.height);
}

function drawTrolley(): ImageData {
  const [element, context] = canvas(TROLLEY_LENGTH);
  drawTyres(context, [12, 34, 62, 84]);

  const joint = 47;
  const jointEnd = 54;
  const red = context.createLinearGradient(3.5, 0, WIDTH - 3.5, 0);
  red.addColorStop(0, '#a4191a');
  red.addColorStop(0.5, '#d92b2b');
  red.addColorStop(1, '#a4191a');

  pill(context, 3.5, 1.5, WIDTH - 7, joint - 1.5, 5, red, '#6e1011');
  pill(
    context,
    3.5,
    jointEnd,
    WIDTH - 7,
    TROLLEY_LENGTH - jointEnd - 1.5,
    5,
    red,
    '#6e1011',
  );

  // Bellows joining the two cars.
  pill(context, 5, joint - 1, WIDTH - 10, jointEnd - joint + 2, 1.5, '#1f2126');
  context.strokeStyle = '#4a4e57';
  context.lineWidth = 0.7;
  for (let y = joint + 1; y < jointEnd; y += 2) {
    context.beginPath();
    context.moveTo(5.5, y);
    context.lineTo(WIDTH - 5.5, y);
    context.stroke();
  }

  // White roof band down each car.
  pill(context, 8.5, 14, WIDTH - 17, joint - 18, 2, '#f1f3f6');
  pill(
    context,
    8.5,
    jointEnd + 4,
    WIDTH - 17,
    TROLLEY_LENGTH - jointEnd - 20,
    2,
    '#f1f3f6',
  );

  // Pantograph: a framed X on the front car.
  context.strokeStyle = '#23262c';
  context.lineWidth = 1.1;
  context.strokeRect(8, 22, WIDTH - 16, 14);
  context.beginPath();
  context.moveTo(8, 22);
  context.lineTo(WIDTH - 8, 36);
  context.moveTo(WIDTH - 8, 22);
  context.lineTo(8, 36);
  context.stroke();

  drawFront(context, '#ffb020');
  drawRear(context, TROLLEY_LENGTH);
  return context.getImageData(0, 0, element.width, element.height);
}

/** Register both vehicles on a map. Replaces them if already present. */
export function registerVehicleArt(map: {
  addImage: (id: string, image: ImageData, options?: { pixelRatio?: number }) => void;
  hasImage: (id: string) => boolean;
  removeImage: (id: string) => void;
}): void {
  const images: [string, ImageData][] = [
    [ICON_MTS_BUS, drawBus()],
    [ICON_MTS_TROLLEY, drawTrolley()],
  ];
  for (const [id, image] of images) {
    if (map.hasImage(id)) map.removeImage(id);
    map.addImage(id, image, { pixelRatio: SCALE });
  }
}
