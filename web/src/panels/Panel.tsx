import { useRef, useState, type ReactNode } from 'react';

/** The floating card that holds search, stop arrivals and the trip planner.
 *
 *  On a wide screen it is a card in the top-left corner. On a phone it is a
 *  bottom sheet with three resting heights, like Apple Maps: peek (search only),
 *  half (a stop's arrivals with the map still visible) and full. The layout is
 *  CSS; this component only supplies the drag handle and remembers the height.
 *  No gesture library: pointer events with capture are enough for one drag axis,
 *  and they work the same for mouse, touch and pen. */
export type Snap = 'peek' | 'half' | 'full';

const PEEK_PX = 132;
const DRAG_THRESHOLD_PX = 6;

function snapHeights(): Record<Snap, number> {
  const vh = window.innerHeight;
  return { peek: PEEK_PX, half: Math.round(vh * 0.5), full: Math.round(vh * 0.9) };
}

/** The resting height nearest to where the drag ended. */
export function nearestSnap(height: number, heights: Record<Snap, number>): Snap {
  let best: Snap = 'peek';
  for (const key of ['peek', 'half', 'full'] as const) {
    if (Math.abs(heights[key] - height) < Math.abs(heights[best] - height)) best = key;
  }
  return best;
}

export function Panel({
  snap,
  onSnap,
  header,
  children,
}: {
  snap: Snap;
  onSnap: (snap: Snap) => void;
  header: ReactNode;
  children: ReactNode;
}) {
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const start = useRef<{ y: number; height: number; moved: boolean } | null>(null);
  const root = useRef<HTMLElement | null>(null);

  return (
    <section
      ref={root}
      className={dragHeight === null ? 'panel' : 'panel dragging'}
      data-snap={snap}
      style={dragHeight === null ? undefined : { height: dragHeight }}
    >
      <div
        className="panel-grip"
        role="button"
        tabIndex={0}
        aria-label="Resize panel"
        onKeyDown={(event) => {
          if (event.key === 'ArrowUp') onSnap(snap === 'peek' ? 'half' : 'full');
          if (event.key === 'ArrowDown') onSnap(snap === 'full' ? 'half' : 'peek');
        }}
        onPointerDown={(event) => {
          event.currentTarget.setPointerCapture(event.pointerId);
          start.current = {
            y: event.clientY,
            height: root.current?.offsetHeight ?? PEEK_PX,
            moved: false,
          };
        }}
        onPointerMove={(event) => {
          const origin = start.current;
          if (!origin) return;
          const delta = origin.y - event.clientY;
          if (!origin.moved && Math.abs(delta) < DRAG_THRESHOLD_PX) return;
          origin.moved = true;
          const heights = snapHeights();
          setDragHeight(
            Math.max(heights.peek, Math.min(heights.full, origin.height + delta)),
          );
        }}
        onPointerUp={() => {
          const origin = start.current;
          start.current = null;
          if (!origin) return;
          if (!origin.moved) {
            // A tap on the handle opens or closes it.
            onSnap(snap === 'peek' ? 'half' : 'peek');
          } else if (dragHeight !== null) {
            onSnap(nearestSnap(dragHeight, snapHeights()));
          }
          setDragHeight(null);
        }}
        onPointerCancel={() => {
          start.current = null;
          setDragHeight(null);
        }}
      >
        <span />
      </div>
      <div className="panel-head">{header}</div>
      <div className="panel-body">{children}</div>
    </section>
  );
}
