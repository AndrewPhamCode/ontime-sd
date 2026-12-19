import { useCallback, useEffect, useRef, useState } from 'react';

export const SPEEDS = [1, 5, 15, 30] as const;

const HUD_REFRESH_MS = 100;

export function prefersReducedMotion(): boolean {
  return window.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false;
}

export interface Replay {
  /** Simulated time, epoch ms. Updates ~10 times a second, for the HUD. */
  t: number;
  playing: boolean;
  speed: number;
  setSpeed: (speed: number) => void;
  toggle: () => void;
  seek: (t: number) => void;
}

/** A simulated clock over [start, end].
 *
 *  The map is updated every animation frame through `onFrame`, imperatively, and
 *  React state only follows at 10 Hz. Re-rendering the HUD 60 times a second to
 *  show a speed that changes once a second would be wasted work, while the
 *  camera does need every frame to look smooth.
 */
export function useReplay(
  start: number,
  end: number,
  onFrame: (t: number, dtMs: number) => void,
): Replay {
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<number>(5);
  const [t, setT] = useState(start);
  const clock = useRef(start);
  const frame = useRef(onFrame);
  frame.current = onFrame;

  // A new trip rewinds, and starts paused for anyone who asked for less motion.
  useEffect(() => {
    clock.current = start;
    setT(start);
    setPlaying(!prefersReducedMotion());
    frame.current(start, 1e6);
  }, [start, end]);

  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    let lastHud = last;
    const step = (now: number) => {
      const dt = Math.min(now - last, 100);
      last = now;
      clock.current = Math.min(end, clock.current + dt * speed);
      frame.current(clock.current, dt);
      if (now - lastHud >= HUD_REFRESH_MS) {
        lastHud = now;
        setT(clock.current);
      }
      if (clock.current >= end) {
        setT(end);
        setPlaying(false);
        return;
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, speed, end]);

  const seek = useCallback((to: number) => {
    clock.current = to;
    setT(to);
    frame.current(to, 1e6);
  }, []);

  const toggle = useCallback(() => {
    // Replaying from the end starts over rather than doing nothing.
    if (clock.current >= end) {
      clock.current = start;
      setT(start);
      frame.current(start, 1e6);
    }
    setPlaying((p) => !p);
  }, [start, end]);

  return { t, playing, speed, setSpeed, toggle, seek };
}
