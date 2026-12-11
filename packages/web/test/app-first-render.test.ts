import { flushPromises, mount } from "@vue/test-utils";
import { describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";

vi.mock("../src/components/AppShell.vue", () => ({
  default: defineComponent({ setup: (_, { slots }) => () => h("div", { class: "shell" }, slots.default?.()) }),
}));

import App from "../src/App.vue";

const Login = defineComponent({ render: () => h("main", { class: "auth" }, "login") });
const Inbox = defineComponent({ render: () => h("section", { class: "inbox" }) });

describe("App first render", () => {
  it("shows nothing, not the app shell, while a signed-out visitor's sign-in check is pending", async () => {
    let release!: () => void;
    const check = new Promise<void>((r) => (release = r));
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [
        { path: "/login", component: Login, meta: { public: true } },
        { path: "/", component: Inbox },
      ],
    });
    router.beforeEach(async (to) => {
      if (to.meta.public) return true;
      await check; // stands in for the me() call
      return { path: "/login" };
    });
    void router.push("/");
    const w = mount(App, { global: { plugins: [router] } });
    await flushPromises();
    expect(w.find(".shell").exists()).toBe(false);
    expect(w.html()).toBe("<!--v-if-->");

    release();
    await flushPromises();
    expect(w.find(".shell").exists()).toBe(false);
    expect(w.find("main.auth").exists()).toBe(true);
  });

  it("shows the app shell once a signed-in visitor's check passes", async () => {
    const router = createRouter({
      history: createMemoryHistory(),
      routes: [{ path: "/", component: Inbox }],
    });
    void router.push("/");
    const w = mount(App, { global: { plugins: [router] } });
    await flushPromises();
    expect(w.find(".shell .inbox").exists()).toBe(true);
  });
});
