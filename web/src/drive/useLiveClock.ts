import { useEffect, useRef, useState } from 'react';

/** The replay clock's live counterpart: real time, less a fixed delay, at 1x.
 *
 *  `offsetMs` is server time minus this device's time, so a phone with a wrong
 *  clock still follows the bus. The map is driven every frame; React follows at
 *  10 Hz, for the same reason as useReplay.
 */
export function useLiveClock(
  offsetMs: number,
  delayMs: number,
  onFrame: (t: number, dtMs: number) => void,
): number {
  const [t, setT] = useState(() => Date.now() + offsetMs - delayMs);
  const frame = useRef(onFrame);
  frame.current = onFrame;
  const offset = useRef(offsetMs);
  offset.current = offsetMs;

  useEffect(() => {
    let raf = 0;
    let last = performance.now();
    let lastHud = 0;
    const step = (now: number) => {
      const dt = Math.min(now - last, 100);
      last = now;
      const time = Date.now() + offset.current - delayMs;
      frame.current(time, dt);
      if (now - lastHud >= 100) {
        lastHud = now;
        setT(time);
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [delayMs]);

  return t;
}
