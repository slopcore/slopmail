// @vitest-environment jsdom
import { mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EmailFrame from "../src/components/EmailFrame.vue";

vi.mock("../src/api/endpoints", () => ({ imageAllowList: vi.fn(), allowImages: vi.fn(), removeImageAllowed: vi.fn() }));

const show = (coarse = true) => {
  vi.stubGlobal("matchMedia", () => ({ matches: coarse }));
  return mount(EmailFrame, { props: { html: "<p>hi</p>", remoteCount: 0 }, attachTo: document.body });
};
const at = (...xs: number[]) => ({ touches: xs.map((x) => ({ clientX: x, clientY: 100 })) });

describe("touch on an email", () => {
  let w: ReturnType<typeof show>;
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    w.unmount();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });
  const layer = () => w.get("[data-touch-layer]");
  const pinch = async (from: number, to: number) => {
    await layer().trigger("touchstart", at(200 - from, 200 + from));
    await layer().trigger("touchmove", at(200 - to, 200 + to));
    await layer().trigger("touchend", at());
  };

  it("has no layer with a mouse, which would block text selection", () => {
    w = show(false);
    expect(w.find("[data-touch-layer]").exists()).toBe(false);
  });

  it("zooms only the email, from 1x to 5x", async () => {
    w = show();
    await pinch(50, 100);
    expect(w.get("iframe").element.style.transform).toBe("scale(2)");
    expect(w.find("[data-zoomed]").exists()).toBe(true);
    await pinch(10, 200);
    expect(w.get("iframe").element.style.transform).toBe("scale(5)");
    await pinch(200, 10);
    expect(w.get("iframe").element.style.transform).toBe("");
    expect(w.find("[data-zoomed]").exists()).toBe(false);
  });

  it("starts again at normal size for another message", async () => {
    w = show();
    await pinch(50, 100);
    await w.setProps({ html: "<p>other</p>" });
    expect(w.find("[data-zoomed]").exists()).toBe(false);
  });

  it("moves aside on a hold, and comes back once nothing is selected", async () => {
    w = show();
    await layer().trigger("touchstart", at(200));
    await vi.advanceTimersByTimeAsync(600);
    expect(layer().classes()).toContain("aside");
    await vi.advanceTimersByTimeAsync(3000);
    expect(layer().classes()).not.toContain("aside");
  });

  it("doesn't take scrolling for a hold", async () => {
    w = show();
    await layer().trigger("touchstart", at(200));
    await layer().trigger("touchmove", at(230));
    await vi.advanceTimersByTimeAsync(600);
    expect(layer().classes()).not.toContain("aside");
  });
});
