// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { setFaviconCount } from "../src/mail/favicon";

describe("favicon count", () => {
  afterEach(() => vi.restoreAllMocks());

  it("draws the count (capped at 99+) over every icon link and restores them at zero", async () => {
    document.head.innerHTML =
      '<link rel="icon" href="/favicon.svg" type="image/svg+xml"><link rel="icon" href="/icons/favicon-32.png" type="image/png">';
    const ctx = { drawImage: vi.fn(), fillRect: vi.fn(), fillText: vi.fn(), measureText: () => ({ width: 20 }) };
    vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(ctx as never);
    vi.spyOn(HTMLCanvasElement.prototype, "toDataURL").mockReturnValue("data:image/png;base64,x");
    vi.stubGlobal(
      "Image",
      class {
        onload = () => {};
        set src(_: string) {
          queueMicrotask(() => this.onload());
        }
      },
    );
    const hrefs = () => Array.from(document.querySelectorAll("link"), (l) => [l.getAttribute("href"), l.type]);

    await setFaviconCount(3);
    expect(ctx.fillText.mock.lastCall?.[0]).toBe("3");
    expect(hrefs()).toEqual(Array(2).fill(["data:image/png;base64,x", "image/png"]));
    await setFaviconCount(250);
    expect(ctx.fillText.mock.lastCall?.[0]).toBe("99+");
    await setFaviconCount(0);
    expect(hrefs()).toEqual([["/favicon.svg", "image/svg+xml"], ["/icons/favicon-32.png", "image/png"]]);
    vi.unstubAllGlobals();
  });
});
