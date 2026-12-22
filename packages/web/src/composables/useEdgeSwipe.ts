import { onBeforeUnmount, onMounted, type Ref } from "vue";

/** How close to the start edge (px) a touch must begin to count as an edge swipe. */
export const EDGE = 32;
/** How far right (px) the finger must travel before the swipe fires. */
export const DISTANCE = 48;
/** Movement (px) under which an edge touch counts as a tap. */
const TAP = 10;

/** The nearest ancestor (or el itself) that scrolls up and down. */
export function scrollerOf(el: Element | null): Element {
  for (let n = el; n && n !== document.body; n = n.parentElement) {
    const oy = getComputedStyle(n).overflowY;
    if ((oy === "auto" || oy === "scroll") && n.scrollHeight > n.clientHeight) return n;
  }
  return document.scrollingElement ?? document.documentElement;
}

/**
 * What a tap at this point should click. An email body is an iframe, whose touches never reach this document, so
 * EmailFrame lays an empty [data-touch-layer] over it: a tap there belongs to the email underneath.
 */
function tapTarget(x: number, y: number): { click(): void; focus?: (o?: FocusOptions) => void } | null {
  let el = document.elementFromPoint(x, y);
  if (el?.matches("[data-touch-layer]")) {
    const frame = el.parentElement?.querySelector("iframe");
    const box = frame?.getBoundingClientRect();
    // A zoomed email is drawn larger than it is laid out.
    const zoom = (box && frame && box.width / frame.offsetWidth) || 1;
    el = (box && frame?.contentDocument?.elementFromPoint((x - box.left) / zoom, (y - box.top) / zoom)) ?? null;
  }
  // SVG elements (icons) have no click(): use the button or link around them. Not instanceof, which is false for
  // elements of the email's own document.
  while (el && typeof (el as HTMLElement).click !== "function") el = el.parentElement;
  return el as HTMLElement | null;
}

/** Does what a tap at this point would: focuses and clicks what is there, inside an email too. */
export function clickAt(x: number, y: number): void {
  const el = tapTarget(x, y);
  el?.focus?.({ preventScroll: true });
  el?.click();
}

/**
 * Calls onSwipe when a single finger starts at the left edge of the screen and moves right, more across
 * than down. Fires once per gesture, just after the finger lifts (not while it is down: a popover="auto"
 * opened mid-gesture is light-dismissed by that gesture's own pointerup, because the touch pointer is
 * captured by the element under where it started, outside the popover). `enabled` is read at touchstart.
 *
 * While enabled, an edge touchstart is cancelled (preventDefault): that is what stops iOS (in particular an
 * installed PWA) from treating the swipe as "back" through the router history. Cancelling it also cancels
 * the browser's own tap and scroll for that touch, so both are done here instead: a tap clicks (and
 * focuses) whatever is under the finger, and a vertical drag scrolls the nearest scrollable ancestor.
 */
export function useEdgeSwipe(enabled: Ref<boolean>, onSwipe: () => void): void {
  let start: { x: number; y: number; lastY: number; scroller: Element | null; moved: boolean; swiped: boolean } | null = null;

  function onStart(e: TouchEvent) {
    const t = e.touches[0];
    start = null;
    // An open dialog is in front of whatever the swipe would act on.
    if (!enabled.value || document.querySelector("dialog[open]")) return;
    // Zoomed in, dragging right from the edge is how you look around: the page, or one email.
    if ((window.visualViewport?.scale ?? 1) > 1.01) return;
    if (e.target instanceof Element && e.target.closest("[data-zoomed]")) return;
    if (e.touches.length !== 1 || !t || t.clientX > EDGE) return;
    e.preventDefault();
    start = { x: t.clientX, y: t.clientY, lastY: t.clientY, scroller: null, moved: false, swiped: false };
  }
  function onMove(e: TouchEvent) {
    const t = e.touches[0];
    if (!start || start.swiped || !t) return;
    const dx = t.clientX - start.x;
    const dy = t.clientY - start.y;
    if (Math.abs(dx) > TAP || Math.abs(dy) > TAP) start.moved = true;
    if (start.scroller) {
      start.scroller.scrollTop -= t.clientY - start.lastY;
    } else if (Math.abs(dy) > Math.max(dx, 16)) {
      // a scroll, not a swipe
      start.scroller = scrollerOf(document.elementFromPoint(start.x, start.y));
      start.scroller.scrollTop -= t.clientY - start.y;
    } else if (dx >= DISTANCE) {
      start.swiped = true;
      return;
    }
    start.lastY = t.clientY;
  }
  function onEnd(e: TouchEvent) {
    const s = start;
    start = null;
    if (!s || e.type !== "touchend") return;
    if (s.swiped) {
      // A task later, so the gesture's pointerup/touchend have all been handled first.
      setTimeout(onSwipe, 0);
      return;
    }
    if (s.moved) return;
    clickAt(s.x, s.y);
  }

  onMounted(() => {
    // Not passive: onStart must be able to cancel an edge touch (see above).
    document.addEventListener("touchstart", onStart, { passive: false });
    document.addEventListener("touchmove", onMove, { passive: true });
    document.addEventListener("touchend", onEnd, { passive: true });
    document.addEventListener("touchcancel", onEnd, { passive: true });
  });
  onBeforeUnmount(() => {
    document.removeEventListener("touchstart", onStart);
    document.removeEventListener("touchmove", onMove);
    document.removeEventListener("touchend", onEnd);
    document.removeEventListener("touchcancel", onEnd);
  });
}
