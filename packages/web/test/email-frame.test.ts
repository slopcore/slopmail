// @vitest-environment jsdom
import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import EmailFrame from "../src/components/EmailFrame.vue";
import { imageAllowed } from "../src/mail/imageAllow";

const ep = vi.hoisted(() => ({ imageAllowList: vi.fn(), allowImages: vi.fn(), removeImageAllowed: vi.fn() }));
vi.mock("../src/api/endpoints", () => ep);

describe("EmailFrame", () => {
  it("sandboxes the iframe without scripts, with a locked-down CSP", () => {
    const w = mount(EmailFrame, { props: { html: "<p>hi</p>", remoteCount: 0 } });
    const f = w.get("iframe");
    expect(f.attributes("sandbox")).toBe("allow-same-origin allow-popups allow-popups-to-escape-sandbox");
    expect(f.attributes("title")).toBe("Email content");
    expect(f.attributes("srcdoc")).toContain("default-src 'none'");
    expect(w.find("button").exists()).toBe(false);
  });

  it("offers to load remote images and relaxes img-src only after the click", async () => {
    const w = mount(EmailFrame, {
      props: { html: '<img data-sm-src="https://x.test/a.png">', remoteCount: 2 },
    });
    expect(w.get("iframe").attributes("srcdoc")).not.toContain("img-src data: https:");
    const b = w.get("button");
    expect(b.text()).toBe("Load 2 images");
    await b.trigger("click");
    expect(w.get("iframe").attributes("srcdoc")).toContain("img-src data: https:");
    expect(w.find("button").exists()).toBe(false);
  });
});

describe("EmailFrame, links in the installed iOS app", () => {
  const html = '<a href="https://x.test/a?b=1&amp;c=2" target="_blank">web</a> <a href="mailto:a@b.test" target="_blank">mail</a>';
  const nav = (ua: string, standalone?: boolean) => vi.stubGlobal("navigator", { userAgent: ua, platform: "", maxTouchPoints: 5, standalone });
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";
  const show = () => mount(EmailFrame, { props: { html, remoteCount: 0 } }).get("iframe");
  afterEach(() => vi.unstubAllGlobals());

  it("hands web links to Safari and leaves mailto alone", () => {
    nav(IPHONE, true);
    const f = show();
    expect(f.attributes("srcdoc")).toContain('<a href="x-safari-https://x.test/a?b=1&amp;c=2" target="_top">');
    expect(f.attributes("srcdoc")).toContain('<a href="mailto:a@b.test" target="_blank">');
    expect(f.attributes("sandbox")!.split(" ")).toContain("allow-top-navigation-by-user-activation");
    expect(f.attributes("sandbox")).not.toContain("allow-scripts");
  });

  it.each([["Safari on iPhone", IPHONE, false], ["other browsers", "Mozilla/5.0 (X11; Linux x86_64)", undefined]])(
    "changes nothing in %s", (_name, ua, standalone) => {
      nav(ua, standalone);
      const f = show();
      expect(f.attributes("srcdoc")).toContain(html);
      expect(f.attributes("sandbox")).not.toContain("allow-top-navigation");
    });
});

describe("EmailFrame, always loading a sender's images", () => {
  const props = { html: '<img data-sm-src="https://x.test/a.png">', remoteCount: 1 };
  const loads = (w: ReturnType<typeof mount>) => w.get("iframe").attributes("srcdoc")!.includes("img-src data: https:");

  beforeEach(() => {
    vi.resetAllMocks();
    imageAllowed.value = [];
    ep.imageAllowList.mockResolvedValue({ addresses: [] });
    ep.allowImages.mockResolvedValue({ ok: true });
  });

  it("loads straight away for a listed sender", async () => {
    ep.imageAllowList.mockResolvedValue({ addresses: [{ address: "a@b.test", createdAt: 1 }] });
    const w = mount(EmailFrame, { props: { ...props, sender: "a@b.test" } });
    await flushPromises();
    expect(loads(w)).toBe(true);
    expect(w.find("button").exists()).toBe(false);
  });

  it("saves the sender and loads when asked to always", async () => {
    const w = mount(EmailFrame, { props: { ...props, sender: "a@b.test" } });
    await flushPromises();
    await w.findAll("button")[1]!.trigger("click");
    await flushPromises();
    expect(ep.allowImages).toHaveBeenCalledWith("a@b.test");
    expect(loads(w)).toBe(true);
  });

  it("offers to always load after loading by hand, then hides once saved", async () => {
    const w = mount(EmailFrame, { props: { ...props, sender: "a@b.test" } });
    await flushPromises();
    await w.findAll("button")[0]!.trigger("click");
    expect(loads(w)).toBe(true);
    const b = w.get("button");
    expect(b.text()).toBe("Always load");
    await b.trigger("click");
    await flushPromises();
    expect(ep.allowImages).toHaveBeenCalledWith("a@b.test");
    expect(w.find("button").exists()).toBe(false);
    expect(loads(w)).toBe(true);
  });

  it("doesn't offer always after loading by hand without a trusted sender", async () => {
    const w = mount(EmailFrame, { props: { ...props, sender: null } });
    await w.get("button").trigger("click");
    expect(loads(w)).toBe(true);
    expect(w.find("button").exists()).toBe(false);
  });

  it("neither offers nor honours it without a trusted sender", async () => {
    imageAllowed.value = ["a@b.test"];
    const w = mount(EmailFrame, { props: { ...props, sender: null } });
    await flushPromises();
    expect(loads(w)).toBe(false);
    expect(w.findAll("button")).toHaveLength(1);
  });

  it("stays blocked and says so if saving fails", async () => {
    ep.allowImages.mockRejectedValue(new Error("offline"));
    const w = mount(EmailFrame, { props: { ...props, sender: "a@b.test" } });
    await flushPromises();
    await w.findAll("button")[1]!.trigger("click");
    await flushPromises();
    expect(loads(w)).toBe(false);
    expect(w.get('[role="alert"]').text()).toBe("Couldn't save that.");
  });
});
