import { onBeforeUnmount, ref, type Ref } from "vue";

export interface PaneResizeOptions {
  /** localStorage key for persisting the width (in px) per device. */
  storageKey: string;
  /** Minimum width of the resized pane (rem). */
  minWidthRem: number;
  /** Minimum width to keep available for the sibling pane (rem). */
  minOtherRem: number;
  /** Keyboard step in px (Shift multiplies by 4). Defaults to 24. */
  step?: number;
}

function readStored(key: string): number | null {
  try {
    const raw = localStorage.getItem(key);
    if (raw === null) return null;
    const n = Number(raw);
    if (Number.isFinite(n) && n > 0) return Math.round(n);
  } catch {
    // private mode
  }
  return null;
}

function writeStored(key: string, value: number | null): void {
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, String(Math.round(value)));
  } catch {
    // private mode: lasts until reload
  }
}

function remPx(): number {
  return parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
}

/**
 * Pointer- and keyboard-driven horizontal pane resizer. Returns the current width in px (or null for the
 * CSS default), a dragging flag, and event handlers to attach to the separator element.
 */
export function usePaneResize(container: Ref<HTMLElement | null>, opts: PaneResizeOptions) {
  const step = opts.step ?? 24;
  const width = ref<number | null>(readStored(opts.storageKey));
  const dragging = ref(false);

  let startX = 0;
  let startWidth = 0;
  let dividerWidth = 3;
  let activeTarget: HTMLElement | null = null;
  let activePointerId: number | null = null;

  function onWindowEnd(): void {
    stopDrag();
  }

  function detachWindow(): void {
    window.removeEventListener("pointerup", onWindowEnd);
    window.removeEventListener("pointercancel", onWindowEnd);
    window.removeEventListener("blur", onWindowEnd);
  }

  function stopDrag(): void {
    if (!dragging.value) return;
    dragging.value = false;
    detachWindow();
    const target = activeTarget;
    const pointerId = activePointerId;
    activeTarget = null;
    activePointerId = null;
    if (target && pointerId !== null) {
      try {
        if (target.hasPointerCapture(pointerId)) target.releasePointerCapture(pointerId);
      } catch {
        // unsupported or already released
      }
    }
    if (width.value !== null) writeStored(opts.storageKey, width.value);
  }

  onBeforeUnmount(detachWindow);

  function clamp(px: number, handleWidth: number): number {
    const rem = remPx();
    const min = opts.minWidthRem * rem;
    const total = container.value?.getBoundingClientRect().width ?? 0;
    const max = total > 0 ? Math.max(min, total - opts.minOtherRem * rem - handleWidth) : Infinity;
    return Math.round(Math.min(max, Math.max(min, px)));
  }

  function measureCurrent(divider: HTMLElement): number {
    const box = container.value;
    if (box) {
      const measured = divider.getBoundingClientRect().left - box.getBoundingClientRect().left;
      if (measured > 0) return measured;
    }
    return width.value ?? opts.minWidthRem * remPx();
  }

  function onPointerDown(e: PointerEvent): void {
    if (e.button !== 0) return;
    const target = e.currentTarget as HTMLElement | null;
    if (!target || !container.value) return;
    e.preventDefault();
    startX = e.clientX;
    dividerWidth = target.getBoundingClientRect().width || 3;
    startWidth = measureCurrent(target);
    activeTarget = target;
    activePointerId = e.pointerId;
    dragging.value = true;
    window.addEventListener("pointerup", onWindowEnd);
    window.addEventListener("pointercancel", onWindowEnd);
    window.addEventListener("blur", onWindowEnd);
    try {
      target.setPointerCapture(e.pointerId);
    } catch {
      // unsupported or synthetic event
    }
  }

  function onPointerMove(e: PointerEvent): void {
    if (!dragging.value) return;
    if (e.pointerType === "mouse" && e.buttons === 0) {
      stopDrag();
      return;
    }
    width.value = clamp(startWidth + (e.clientX - startX), dividerWidth);
  }

  function onPointerUp(): void {
    stopDrag();
  }

  function onDoubleClick(): void {
    width.value = null;
    writeStored(opts.storageKey, null);
  }

  function onKeyDown(e: KeyboardEvent): void {
    if (e.key === "Home") {
      e.preventDefault();
      width.value = null;
      writeStored(opts.storageKey, null);
      return;
    }
    if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
    e.preventDefault();
    const target = e.currentTarget as HTMLElement | null;
    const dw = target?.getBoundingClientRect().width || 3;
    const current = width.value ?? (target ? measureCurrent(target) : opts.minWidthRem * remPx());
    const delta = (e.key === "ArrowRight" ? 1 : -1) * step * (e.shiftKey ? 4 : 1);
    const next = clamp(current + delta, dw);
    width.value = next;
    writeStored(opts.storageKey, next);
  }

  return { width, dragging, onPointerDown, onPointerMove, onPointerUp, onDoubleClick, onKeyDown };
}
