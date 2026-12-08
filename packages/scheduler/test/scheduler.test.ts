import { describe, expect, it, vi } from "vitest";
import scheduler, { tickAll } from "../src/index.js";

describe("tickAll", () => {
  it("calls tick on all targets, isolates rejections, and ignores non-targets", async () => {
    const tickA = vi.fn().mockResolvedValue({ processed: 1 });
    const tickB = vi.fn().mockRejectedValue(new Error("boom"));

    const result = await tickAll({
      I_A: { tick: tickA },
      I_B: { tick: tickB },
      ENVIRONMENT: "production",
      COUNT: 42,
      EMPTY: null,
      PLAIN: { other: true },
    });

    expect(tickA).toHaveBeenCalledTimes(1);
    expect(tickB).toHaveBeenCalledTimes(1);
    expect(result).toEqual({
      ok: ["I_A"],
      failed: { I_B: "boom" },
    });
  });

  it("never throws even when a target throws synchronously", async () => {
    const result = await tickAll({
      I_SYNC: {
        tick() {
          throw new Error("sync boom");
        },
      },
    });

    expect(result).toEqual({
      ok: [],
      failed: { I_SYNC: "sync boom" },
    });
  });
});

describe("scheduler default export", () => {
  it("passes tickAll promise to ctx.waitUntil", async () => {
    const tick = vi.fn().mockResolvedValue(undefined);
    const waitUntil = vi.fn();

    scheduler.scheduled(
      {} as ScheduledController,
      { I_TEST: { tick } },
      { waitUntil } as unknown as ExecutionContext,
    );

    expect(waitUntil).toHaveBeenCalledTimes(1);
    const result = await waitUntil.mock.calls[0][0];
    expect(result).toEqual({ ok: ["I_TEST"], failed: {} });
  });
});
