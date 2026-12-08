import { describe, expect, it, vi } from "vitest";
import { handleSwMessage } from "../src/swNavigate";

describe("handleSwMessage", () => {
  it("pushes a same-origin path", () => {
    const router = { push: vi.fn() };
    handleSwMessage(router, { type: "navigate", url: "/thread/x" });
    expect(router.push).toHaveBeenCalledWith("/thread/x");
  });
  it("rejects other origins, protocol-relative urls and wrong shapes", () => {
    const router = { push: vi.fn() };
    for (const data of [
      { type: "navigate", url: "//evil" },
      { type: "navigate", url: "/\\evil" },
      { type: "navigate", url: "https://evil.example/x" },
      { type: "navigate", url: "thread/x" },
      { type: "navigate", url: 5 },
      { type: "other", url: "/thread/x" },
      null,
      "navigate",
    ]) handleSwMessage(router, data);
    expect(router.push).not.toHaveBeenCalled();
  });
});
