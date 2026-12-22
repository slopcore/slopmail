import { nextTick, onBeforeUnmount, ref, type Ref } from "vue";
import { clickAt, scrollerOf } from "./useEdgeSwipe";

/** The most an email can be enlarged. Wide mail is shrunk to a quarter at most (fitWidth), so this always gets past full size. */
export const MAX_ZOOM = 5;
/** Below this, letting go returns to normal size: nobody means to leave it at 1.03. */
const SNAP = 1.05;
/** How long (ms) a still finger is a hold, and how far (px) it may wander. */
const HOLD = 500;
const WANDER = 10;

type Point = { x: number; y: number };

/** Selects the word at a point (in the message's own coordinates). */
function selectWord(doc: Document, x: number, y: number): void {
  const range = doc.caretRangeFromPoint?.(x, y);
  const selection = doc.getSelection();
  if (!range || !selection) return;
  selection.removeAllRanges();
  selection.addRange(range);
  selection.modify("move", "backward", "word");
  selection.modify("extend", "forward", "word");
}

/**
 * Touch on an email's body: pinch to zoom the message alone, taps, and hold to select text.
 *
 * The browser's own pinch can only zoom the whole app, and touches on the message's iframe can't be seen from here:
 * WebKit runs no listeners in a sandbox without allow-scripts (bugs.webkit.org/show_bug.cgi?id=218086), which must
 * stay off. So a see-through layer over the iframe takes the touches. Scrolling stays the browser's, a tap is passed
 * to what is underneath, and a hold moves the layer aside so the message's text can be selected.
 *
 * `box` scrolls the enlarged message sideways; its first child is the message at its enlarged size.
 */
export function useEmailTouch(box: Ref<HTMLElement | null>, frame: Ref<HTMLIFrameElement | null>) {
  const zoom = ref(1);
  /** The layer is out of the way for selecting text. */
  const selecting = ref(false);
  let pinch: { apart: number; zoom: number; at: Point } | null = null;
  let held: { x: number; y: number; timer: ReturnType<typeof setTimeout> } | null = null;
  let watching: ReturnType<typeof setInterval> | undefined;

  function drop() {
    if (held) clearTimeout(held.timer);
    held = null;
  }

  function stopSelecting() {
    clearInterval(watching);
    document.removeEventListener("touchstart", stopSelecting);
    frame.value?.contentDocument?.getSelection()?.removeAllRanges();
    selecting.value = false;
  }

  function startSelecting(x: number, y: number) {
    held = null;
    const el = frame.value;
    const doc = el?.contentDocument;
    if (!el || !doc) return;
    selecting.value = true;
    const r = el.getBoundingClientRect();
    selectWord(doc, (x - r.left) / zoom.value, (y - r.top) / zoom.value);
    // Back to normal once nothing is selected, or on a touch anywhere else in the app. Checked on a timer because
    // selectionchange is another event WebKit won't deliver. Slow enough to hold again if the first one missed.
    watching = setInterval(() => {
      if (doc.getSelection()?.isCollapsed ?? true) stopSelecting();
    }, 3000);
    document.addEventListener("touchstart", stopSelecting, { passive: true });
  }

  const middle = (t: TouchList): Point => ({ x: (t[0]!.clientX + t[1]!.clientX) / 2, y: (t[0]!.clientY + t[1]!.clientY) / 2 });
  const apart = (t: TouchList) => Math.max(1, Math.hypot(t[0]!.clientX - t[1]!.clientX, t[0]!.clientY - t[1]!.clientY));

  function onTouchstart(e: TouchEvent) {
    drop();
    const t = e.touches;
    const content = box.value?.firstElementChild;
    if (t.length === 2 && content) {
      if (e.cancelable) e.preventDefault();
      const r = content.getBoundingClientRect();
      const m = middle(t);
      pinch = { apart: apart(t), zoom: zoom.value, at: { x: (m.x - r.left) / zoom.value, y: (m.y - r.top) / zoom.value } };
      return;
    }
    pinch = null;
    if (t.length !== 1) return;
    const { clientX: x, clientY: y } = t[0]!;
    held = { x, y, timer: setTimeout(() => startSelecting(x, y), HOLD) };
  }

  async function onTouchmove(e: TouchEvent) {
    const t = e.touches;
    if (held && t[0] && Math.hypot(t[0].clientX - held.x, t[0].clientY - held.y) > WANDER) drop();
    if (!pinch || t.length !== 2) return;
    if (e.cancelable) e.preventDefault();
    const { at } = pinch;
    const m = middle(t);
    zoom.value = Math.min(MAX_ZOOM, Math.max(1, (pinch.zoom * apart(t)) / pinch.apart));
    await nextTick();
    // Keep what was between the fingers between them.
    const el = box.value;
    const r = el?.firstElementChild?.getBoundingClientRect();
    if (!el || !r) return;
    el.scrollLeft += r.left + at.x * zoom.value - m.x;
    scrollerOf(el.parentElement).scrollTop += r.top + at.y * zoom.value - m.y;
  }

  function onTouchend() {
    drop();
    if (pinch && zoom.value < SNAP) zoom.value = 1;
    pinch = null;
  }

  function onClick(e: MouseEvent) {
    if (!selecting.value) clickAt(e.clientX, e.clientY);
  }

  function reset() {
    drop();
    stopSelecting();
    pinch = null;
    zoom.value = 1;
  }
  onBeforeUnmount(reset);

  return { zoom, selecting, reset, on: { touchstart: onTouchstart, touchmove: onTouchmove, touchend: onTouchend, touchcancel: onTouchend, click: onClick } };
}
