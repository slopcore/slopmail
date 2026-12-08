import { flushPromises, mount } from "@vue/test-utils";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

vi.mock("webauthn-polyfills", () => ({}));
const enrollPasskey = vi.fn();
const loginWithPasskey = vi.fn();
vi.mock("../src/auth/passkey", async (orig) => ({
  ...(await orig<typeof import("../src/auth/passkey")>()),
  enrollPasskey: (...a: unknown[]) => enrollPasskey(...a),
  loginWithPasskey: (...a: unknown[]) => loginWithPasskey(...a),
}));
const clearSession = vi.fn();
vi.mock("../src/session", () => ({ clearSession: () => clearSession(), getMe: vi.fn() }));

import EnrollView from "../src/views/EnrollView.vue";
import LoginView from "../src/views/LoginView.vue";

const blank = defineComponent({ render: () => h("div") });

async function mountAt(url: string, view: object) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: "/", component: blank },
      { path: "/login", component: view },
      { path: "/enroll", component: view },
      { path: "/thread/:id", component: blank },
    ],
  });
  await router.push(url);
  await router.isReady();
  const w = mount(view, { global: { plugins: [router] } });
  return { router, w };
}

beforeEach(() => {
  enrollPasskey.mockReset();
  loginWithPasskey.mockReset();
  clearSession.mockReset();
});

describe("LoginView", () => {
  async function loginTo(next: string) {
    loginWithPasskey.mockResolvedValue({ ok: true });
    const { router, w } = await mountAt(`/login?next=${encodeURIComponent(next)}`, LoginView);
    await w.get("button").trigger("click");
    await flushPromises();
    return router.currentRoute.value.fullPath;
  }

  it("goes to a same-origin next path and clears the session first", async () => {
    expect(await loginTo("/thread/abc")).toBe("/thread/abc");
    expect(clearSession).toHaveBeenCalled();
  });
  it("ignores an absolute URL next", async () => {
    expect(await loginTo("https://evil.example/")).toBe("/");
  });
  it("ignores a protocol-relative next", async () => {
    expect(await loginTo("//evil.example")).toBe("/");
  });
  it("ignores a backslash next", async () => {
    expect(await loginTo("/\\evil.example")).toBe("/");
  });
  it("goes to / without next", async () => {
    loginWithPasskey.mockResolvedValue({ ok: true });
    const { router, w } = await mountAt("/login", LoginView);
    await w.get("button").trigger("click");
    await flushPromises();
    expect(router.currentRoute.value.fullPath).toBe("/");
  });

  it("shows a friendly message and stays put on failure", async () => {
    loginWithPasskey.mockResolvedValue({ ok: false, reason: "cancelled" });
    const { router, w } = await mountAt("/login", LoginView);
    expect(w.get("button").text()).toBe("Sign in with passkey");
    await w.get("button").trigger("click");
    await flushPromises();
    expect(w.get("[role=alert]").text()).toBe("Cancelled — try again");
    expect(router.currentRoute.value.path).toBe("/login");
    expect(clearSession).not.toHaveBeenCalled();
  });
});

describe("EnrollView", () => {
  afterEach(() => history.replaceState(null, "", "/"));

  it("removes the token from location.hash after mount", async () => {
    history.replaceState(null, "", "/enroll#token=secret123");
    const { w } = await mountAt("/enroll", EnrollView);
    expect(location.hash).toBe("");
    enrollPasskey.mockResolvedValue({ ok: true });
    await w.get("input").setValue("Laptop");
    await w.get("button").trigger("click");
    await flushPromises();
    expect(enrollPasskey).toHaveBeenCalledWith("secret123", "Laptop");
  });

  it("accepts a bare hash token, navigates to / and clears the session on success", async () => {
    history.replaceState(null, "", "/enroll#secret456");
    const { router, w } = await mountAt("/enroll", EnrollView);
    expect(location.hash).toBe("");
    enrollPasskey.mockResolvedValue({ ok: true });
    await w.get("button").trigger("click");
    await flushPromises();
    expect(enrollPasskey).toHaveBeenCalledWith("secret456", undefined);
    expect(clearSession).toHaveBeenCalled();
    expect(router.currentRoute.value.fullPath).toBe("/");
  });

  it("shows the invalid token message", async () => {
    history.replaceState(null, "", "/enroll#bad");
    const { w } = await mountAt("/enroll", EnrollView);
    enrollPasskey.mockResolvedValue({ ok: false, reason: "invalid_token" });
    await w.get("button").trigger("click");
    await flushPromises();
    expect(w.get("[role=alert]").text()).toContain("This setup link is invalid or expired");
  });
});

describe("brand", () => {
  it("login and enrol screens show the logo above the heading", async () => {
    for (const [url, view] of [
      ["/login", LoginView],
      ["/enroll", EnrollView],
    ] as const) {
      const { w } = await mountAt(url, view);
      const img = w.find('img.logo[src="/logo.svg"]');
      expect(img.exists(), url).toBe(true);
      expect(img.attributes("alt")).toBe("");
      expect(w.find("h1").exists()).toBe(true);
    }
  });
});
