import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h, ref } from "vue";
import { useEdgeSwipe } from "../src/composables/useEdgeSwipe";

function touch(type: string, x: number, y: number, fingers = 1) {
  const touches = Array.from({ length: type === "touchend" || type === "touchcancel" ? 0 : fingers }, () => ({ clientX: x, clientY: y }));
  const e = new Event(type, { cancelable: true });
  Object.defineProperty(e, "touches", { value: touches });
  document.dispatchEvent(e);
  return e;
}

function setup(on = true) {
  const enabled = ref(on);
  const onSwipe = vi.fn();
  const w = mount(defineComponent({ setup: () => (useEdgeSwipe(enabled, onSwipe), () => h("div")) }), { attachTo: document.body });
  return { enabled, onSwipe, w };
}

describe("useEdgeSwipe", () => {
  let wrapper: { unmount(): void } | undefined;
  afterEach(() => wrapper?.unmount());

  it("fires once for a rightward swipe from the left edge, after the finger lifts", () => {
    vi.useFakeTimers();
    const { onSwipe, w } = setup();
    wrapper = w;
    touch("touchstart", 5, 300);
    touch("touchmove", 30, 305);
    touch("touchmove", 60, 310);
    touch("touchmove", 120, 310);
    // Not while the finger is down: the lift would light-dismiss a popover opened mid-gesture.
    expect(onSwipe).not.toHaveBeenCalled();
    touch("touchend", 120, 310);
    expect(onSwipe).not.toHaveBeenCalled();
    vi.runAllTimers();
    expect(onSwipe).toHaveBeenCalledTimes(1);
    vi.useRealTimers();
  });

  it("does not fire when the swipe is cancelled", () => {
    vi.useFakeTimers();
    const { onSwipe, w } = setup();
    wrapper = w;
    touch("touchstart", 5, 300);
    touch("touchmove", 120, 310);
    touch("touchcancel", 120, 310);
    vi.runAllTimers();
    expect(onSwipe).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it("ignores swipes that start away from the edge", () => {
    const { onSwipe, w } = setup();
    wrapper = w;
    touch("touchstart", 100, 300);
    touch("touchmove", 200, 300);
    expect(onSwipe).not.toHaveBeenCalled();
  });

  it("ignores mostly-vertical moves (scrolling)", () => {
    const { onSwipe, w } = setup();
    wrapper = w;
    touch("touchstart", 5, 300);
    touch("touchmove", 20, 400);
    touch("touchmove", 80, 420);
    expect(onSwipe).not.toHaveBeenCalled();
  });

  it("leaves the touch to the browser while zoomed in", () => {
    vi.stubGlobal("visualViewport", { scale: 2 });
    try {
      vi.useFakeTimers();
      const { onSwipe, w } = setup();
      wrapper = w;
      expect(touch("touchstart", 5, 300).defaultPrevented).toBe(false);
      touch("touchmove", 120, 300);
      touch("touchend", 120, 300);
      vi.runAllTimers();
      expect(onSwipe).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("ignores multi-finger touches and does nothing when disabled", () => {
    const { onSwipe, enabled, w } = setup();
    wrapper = w;
    touch("touchstart", 5, 300, 2);
    touch("touchmove", 100, 300, 2);
    enabled.value = false;
    touch("touchstart", 5, 300);
    touch("touchmove", 100, 300);
    expect(onSwipe).not.toHaveBeenCalled();
  });

  it("cancels an edge touchstart so iOS can't take it as a back-swipe", () => {
    const { w } = setup();
    wrapper = w;
    expect(touch("touchstart", 5, 300).defaultPrevented).toBe(true);
    expect(touch("touchstart", 100, 300).defaultPrevented).toBe(false);
  });

  it("leaves edge touches alone when disabled", () => {
    const { w } = setup(false);
    wrapper = w;
    expect(touch("touchstart", 5, 300).defaultPrevented).toBe(false);
  });

  it("turns an edge tap into a click on what is under the finger", () => {
    const { w } = setup();
    wrapper = w;
    const btn = document.createElement("button");
    const clicked = vi.fn();
    btn.addEventListener("click", clicked);
    document.body.append(btn);
    const spy = vi.spyOn(document, "elementFromPoint").mockReturnValue(btn);
    touch("touchstart", 5, 300);
    touch("touchend", 5, 300);
    expect(clicked).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    btn.remove();
  });

  it("clicks the button around an icon, which has no click() of its own", () => {
    const { w } = setup();
    wrapper = w;
    const btn = document.createElement("button");
    const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    Object.defineProperty(icon, "click", { value: undefined });
    btn.append(icon);
    const clicked = vi.fn();
    btn.addEventListener("click", clicked);
    document.body.append(btn);
    const spy = vi.spyOn(document, "elementFromPoint").mockReturnValue(icon);
    touch("touchstart", 5, 300);
    touch("touchend", 5, 300);
    expect(clicked).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    btn.remove();
  });

  it("passes a tap on an email's edge strip to the email underneath", () => {
    const { w } = setup();
    wrapper = w;
    const body = document.createElement("div");
    const frame = document.createElement("iframe");
    const strip = document.createElement("div");
    strip.setAttribute("data-touch-layer", "");
    body.append(frame, strip);
    document.body.append(body);
    const link = { click: vi.fn() };
    const inner = vi.fn(() => link);
    Object.defineProperty(frame, "contentDocument", { value: { elementFromPoint: inner } });
    frame.getBoundingClientRect = () => ({ left: 0, top: 200 }) as DOMRect;
    const spy = vi.spyOn(document, "elementFromPoint").mockReturnValue(strip);
    touch("touchstart", 5, 300);
    touch("touchend", 5, 300);
    expect(inner).toHaveBeenCalledWith(5, 100);
    expect(link.click).toHaveBeenCalledTimes(1);
    spy.mockRestore();
    body.remove();
  });

  it("leaves touches alone while a dialog is open", () => {
    const { w } = setup();
    wrapper = w;
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.append(dialog);
    expect(touch("touchstart", 5, 300).defaultPrevented).toBe(false);
    dialog.remove();
  });

  it("scrolls the list on a vertical drag from the edge", () => {
    const { w } = setup();
    wrapper = w;
    const list = document.createElement("div");
    list.style.overflowY = "auto";
    Object.defineProperty(list, "scrollHeight", { value: 2000 });
    Object.defineProperty(list, "clientHeight", { value: 500 });
    document.body.append(list);
    const spy = vi.spyOn(document, "elementFromPoint").mockReturnValue(list);
    touch("touchstart", 5, 300);
    touch("touchmove", 6, 250);
    touch("touchmove", 6, 200);
    expect(list.scrollTop).toBe(100);
    spy.mockRestore();
    list.remove();
  });

  it("stops listening when unmounted", () => {
    const { onSwipe, w } = setup();
    w.unmount();
    touch("touchstart", 5, 300);
    touch("touchmove", 100, 300);
    expect(onSwipe).not.toHaveBeenCalled();
  });
});
