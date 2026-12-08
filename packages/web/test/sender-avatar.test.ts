import { mount } from "@vue/test-utils";
import { afterEach, describe, expect, it, vi } from "vitest";
import SenderAvatar from "../src/components/SenderAvatar.vue";

const face = (props: { name?: string | null; address: string; logoDomain?: string | null }) => mount(SenderAvatar, { props });

afterEach(() => vi.useRealTimers());

describe("SenderAvatar", () => {
  it("shows the initial and no image without a logo domain", () => {
    const w = face({ name: "\"priya\" Shah", address: "p@gmail.com" });
    expect(w.text()).toBe("P");
    expect(w.find("img").exists()).toBe(false);
  });
  it("gives one address one colour", () => {
    const style = (address: string) => face({ address }).attributes("style");
    expect(style("A@x.test")).toBe(style("a@x.test"));
  });
  it("loads the logo from our own API", () => {
    expect(face({ address: "a@shop.example", logoDomain: "shop.example" }).get("img").attributes("src")).toBe("/api/avatars/shop.example");
  });
  it("retries a missing logo once", async () => {
    vi.useFakeTimers();
    const w = face({ address: "a@shop.example", logoDomain: "shop.example" });
    await w.get("img").trigger("error");
    expect(w.find("img").exists()).toBe(false);
    await vi.advanceTimersByTimeAsync(5000);
    await w.get("img").trigger("error");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.find("img").exists()).toBe(false);
  });
});
