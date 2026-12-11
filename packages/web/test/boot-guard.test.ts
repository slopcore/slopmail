import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const src = readFileSync(resolve(__dirname, "../public/boot.js"), "utf8");

/** Runs boot.js against a fake window and returns its listeners and the reload spy. */
function boot() {
  const listeners: Record<string, (e: any) => void> = {};
  const reload = vi.fn();
  const win = { addEventListener: (t: string, fn: (e: any) => void) => (listeners[t] = fn) };
  const loc = { origin: "https://m.example", reload };
  new Function("window", "location", "sessionStorage", "setTimeout", src)(win, loc, sessionStorage, setTimeout);
  const fail = (tagName: string, url: string, rel = "") =>
    listeners.error!({ target: { tagName, src: tagName === "SCRIPT" ? url : "", href: tagName === "LINK" ? url : "", rel } });
  return { listeners, reload, fail };
}

beforeEach(() => {
  sessionStorage.clear();
  vi.useFakeTimers();
});
afterEach(() => vi.useRealTimers());

describe("boot guard", () => {
  it("reloads when the app's stylesheet or script fails to load, waiting longer each time, then gives up", () => {
    for (const [i, wait] of [1000, 3000, 10000].entries()) {
      const b = boot();
      b.fail("LINK", "https://m.example/assets/index-abc.css", "stylesheet");
      vi.advanceTimersByTime(wait - 1);
      expect(b.reload).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      expect(b.reload).toHaveBeenCalledOnce();
      expect(sessionStorage.getItem("slopmail.boot.retries")).toBe(String(i + 1));
    }
    const b = boot();
    b.fail("SCRIPT", "https://m.example/assets/index-abc.js");
    vi.runAllTimers();
    expect(b.reload).not.toHaveBeenCalled();
  });

  it("reloads once per page even when several files fail", () => {
    const b = boot();
    b.fail("SCRIPT", "https://m.example/assets/index-abc.js");
    b.fail("LINK", "https://m.example/assets/index-abc.css", "stylesheet");
    vi.runAllTimers();
    expect(b.reload).toHaveBeenCalledOnce();
    expect(sessionStorage.getItem("slopmail.boot.retries")).toBe("1");
  });

  it("reloads when a lazily loaded chunk is gone", () => {
    const b = boot();
    const preventDefault = vi.fn();
    b.listeners["vite:preloadError"]!({ preventDefault });
    vi.runAllTimers();
    expect(preventDefault).toHaveBeenCalled();
    expect(b.reload).toHaveBeenCalledOnce();
  });

  it("ignores other files and other errors", () => {
    const b = boot();
    b.fail("IMG", "https://m.example/assets/x.png");
    b.fail("LINK", "https://m.example/assets/x.png", "icon");
    b.fail("SCRIPT", "https://other.example/assets/x.js");
    b.fail("SCRIPT", "https://m.example/boot.js");
    b.listeners.error!({ target: window });
    vi.runAllTimers();
    expect(b.reload).not.toHaveBeenCalled();
  });

  it("starts counting again after a clean load", () => {
    sessionStorage.setItem("slopmail.boot.retries", "3");
    boot().listeners.load!({});
    expect(sessionStorage.getItem("slopmail.boot.retries")).toBeNull();
    // ...but not after a load that had a failure.
    const b = boot();
    b.fail("SCRIPT", "https://m.example/assets/index-abc.js");
    b.listeners.load!({});
    expect(sessionStorage.getItem("slopmail.boot.retries")).toBe("1");
  });
});
