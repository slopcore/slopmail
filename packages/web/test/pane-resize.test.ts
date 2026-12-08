import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, ref } from "vue";
import { usePaneResize } from "../src/composables/usePaneResize";

const KEY = "slopmail.listWidth";

function mockRect(el: Element, rect: Partial<DOMRect>) {
  vi.spyOn(el, "getBoundingClientRect").mockReturnValue({
    x: 0,
    y: 0,
    left: 0,
    top: 0,
    right: 0,
    bottom: 0,
    width: 0,
    height: 0,
    toJSON: () => ({}),
    ...rect,
  });
}

function setup(containerWidth = 1000, dividerLeft = 400) {
  let api!: ReturnType<typeof usePaneResize>;
  const Comp = defineComponent({
    setup() {
      const container = ref<HTMLElement | null>(null);
      api = usePaneResize(container, { storageKey: KEY, minWidthRem: 18, minOtherRem: 20 });
      return () =>
        h("div", { ref: container, class: "container" }, [
          h("div", {
            class: "divider",
            onPointerdown: api.onPointerDown,
            onPointermove: api.onPointerMove,
            onPointerup: api.onPointerUp,
            onPointercancel: api.onPointerUp,
            onLostpointercapture: api.onPointerUp,
            onDblclick: api.onDoubleClick,
            onKeydown: api.onKeyDown,
          }),
        ]);
    },
  });
  const w = mount(Comp, { attachTo: document.body });
  const containerEl = w.element as HTMLElement;
  const dividerEl = w.get(".divider").element as HTMLElement;
  mockRect(containerEl, { left: 100, width: containerWidth });
  mockRect(dividerEl, { left: 100 + dividerLeft, width: 3 });
  dividerEl.setPointerCapture = vi.fn();
  dividerEl.releasePointerCapture = vi.fn();
  dividerEl.hasPointerCapture = vi.fn(() => true);
  return { w, api, containerEl, dividerEl };
}

function pointer(type: string, opts: { clientX: number; button?: number; buttons?: number; pointerId?: number; pointerType?: string }) {
  const e = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(e, "clientX", { value: opts.clientX });
  Object.defineProperty(e, "button", { value: opts.button ?? 0 });
  Object.defineProperty(e, "buttons", { value: opts.buttons ?? (type === "pointerup" ? 0 : 1) });
  Object.defineProperty(e, "pointerId", { value: opts.pointerId ?? 1 });
  Object.defineProperty(e, "pointerType", { value: opts.pointerType ?? "mouse" });
  return e;
}

describe("usePaneResize", () => {
  let wrapper: { unmount(): void } | undefined;

  beforeEach(() => {
    localStorage.clear();
  });

  afterEach(() => {
    wrapper?.unmount();
    vi.restoreAllMocks();
  });

  it("starts with null when nothing is stored and loads a saved width", () => {
    const first = setup();
    wrapper = first.w;
    expect(first.api.width.value).toBeNull();
    first.w.unmount();

    localStorage.setItem(KEY, "460");
    const second = setup();
    wrapper = second.w;
    expect(second.api.width.value).toBe(460);
  });

  it("ignores invalid stored values", () => {
    localStorage.setItem(KEY, "not-a-number");
    const { w, api } = setup();
    wrapper = w;
    expect(api.width.value).toBeNull();
  });

  it("resizes by pointer delta, captures the pointer, and persists on release", () => {
    const { w, api, dividerEl } = setup(1000, 400);
    wrapper = w;

    dividerEl.dispatchEvent(pointer("pointerdown", { clientX: 502, pointerId: 7 }));
    expect(api.dragging.value).toBe(true);
    expect(dividerEl.setPointerCapture).toHaveBeenCalledWith(7);

    dividerEl.dispatchEvent(pointer("pointermove", { clientX: 552, pointerId: 7 }));
    expect(api.width.value).toBe(450);

    dividerEl.dispatchEvent(pointer("pointerup", { clientX: 552, pointerId: 7 }));
    expect(api.dragging.value).toBe(false);
    expect(dividerEl.releasePointerCapture).toHaveBeenCalledWith(7);
    expect(localStorage.getItem(KEY)).toBe("450");
  });

  it("ignores non-primary button presses", () => {
    const { w, api, dividerEl } = setup(1000, 400);
    wrapper = w;

    dividerEl.dispatchEvent(pointer("pointerdown", { clientX: 500, button: 2 }));
    expect(api.dragging.value).toBe(false);
    dividerEl.dispatchEvent(pointer("pointermove", { clientX: 600 }));
    expect(api.width.value).toBeNull();
  });

  it("clamps width between minWidth (18rem) and container - minOther (20rem)", () => {
    // 18rem = 288px, 20rem = 320px; container = 1000px, divider = 3px -> max = 677px
    const { w, api, dividerEl } = setup(1000, 400);
    wrapper = w;

    dividerEl.dispatchEvent(pointer("pointerdown", { clientX: 500 }));
    dividerEl.dispatchEvent(pointer("pointermove", { clientX: 100 }));
    expect(api.width.value).toBe(288);

    dividerEl.dispatchEvent(pointer("pointermove", { clientX: 1200 }));
    expect(api.width.value).toBe(677);

    dividerEl.dispatchEvent(pointer("pointerup", { clientX: 1200 }));
    expect(localStorage.getItem(KEY)).toBe("677");
  });

  it("resets width to default on double click and clears storage", () => {
    localStorage.setItem(KEY, "500");
    const { w, api, dividerEl } = setup(1000, 500);
    wrapper = w;
    expect(api.width.value).toBe(500);

    dividerEl.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(api.width.value).toBeNull();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("supports keyboard resizing with ArrowLeft, ArrowRight, Shift+Arrow, and Home to reset", () => {
    const { w, api, dividerEl } = setup(1000, 400);
    wrapper = w;

    dividerEl.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true, cancelable: true }));
    expect(api.width.value).toBe(424);
    expect(localStorage.getItem(KEY)).toBe("424");

    dividerEl.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowLeft", shiftKey: true, bubbles: true, cancelable: true }));
    expect(api.width.value).toBe(328);

    dividerEl.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true, cancelable: true }));
    expect(api.width.value).toBeNull();
    expect(localStorage.getItem(KEY)).toBeNull();
  });

  it("ends drag cleanly on pointercancel", () => {
    const { w, api, dividerEl } = setup(1000, 400);
    wrapper = w;

    dividerEl.dispatchEvent(pointer("pointerdown", { clientX: 500 }));
    dividerEl.dispatchEvent(pointer("pointermove", { clientX: 540 }));
    dividerEl.dispatchEvent(pointer("pointercancel", { clientX: 540 }));
    expect(api.dragging.value).toBe(false);
  });

  it("ends drag if pointerup fires on window, window blurs, or mouse buttons are released", () => {
    const { w, api, dividerEl } = setup(1000, 400);
    wrapper = w;

    dividerEl.dispatchEvent(pointer("pointerdown", { clientX: 500 }));
    expect(api.dragging.value).toBe(true);
    window.dispatchEvent(pointer("pointerup", { clientX: 540 }));
    expect(api.dragging.value).toBe(false);

    dividerEl.dispatchEvent(pointer("pointerdown", { clientX: 500 }));
    expect(api.dragging.value).toBe(true);
    window.dispatchEvent(new Event("blur"));
    expect(api.dragging.value).toBe(false);

    dividerEl.dispatchEvent(pointer("pointerdown", { clientX: 500 }));
    expect(api.dragging.value).toBe(true);
    dividerEl.dispatchEvent(pointer("pointermove", { clientX: 540, buttons: 0, pointerType: "mouse" }));
    expect(api.dragging.value).toBe(false);
  });

  it("works even if localStorage throws", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "removeItem").mockImplementation(() => {
      throw new Error("denied");
    });

    const { w, api, dividerEl } = setup(1000, 400);
    wrapper = w;
    dividerEl.dispatchEvent(pointer("pointerdown", { clientX: 500 }));
    dividerEl.dispatchEvent(pointer("pointermove", { clientX: 540 }));
    dividerEl.dispatchEvent(pointer("pointerup", { clientX: 540 }));
    expect(api.width.value).toBe(440);
    dividerEl.dispatchEvent(new MouseEvent("dblclick", { bubbles: true }));
    expect(api.width.value).toBeNull();
  });
});
