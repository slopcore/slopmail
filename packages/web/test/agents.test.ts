import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createMemoryHistory, createRouter } from "vue-router";

const ep = vi.hoisted(() => ({ agents: vi.fn(), removeAgent: vi.fn(), agentRequest: vi.fn(), approveAgent: vi.fn() }));
vi.mock("../src/api/endpoints", () => ep);
const pk = vi.hoisted(() => ({ assertPasskey: vi.fn() }));
vi.mock("../src/auth/passkey", () => pk);

import { ApiError } from "../src/api/client";
import AgentsPanel from "../src/components/AgentsPanel.vue";
import AuthorizeView from "../src/views/AuthorizeView.vue";

const QUERY = "client_id=https%3A%2F%2Fclaude.ai%2Fc&state=a%2Bb";
const request = { name: "Claude", verifiedHost: "claude.ai", host: "claude.ai", scopes: ["mail.read", "mail.organize", "mail.send"], sendingEnabled: true, declineUrl: "https://claude.ai/cb?error=access_denied" };
const proof = { challengeId: "ch", response: {} };

async function open(over: object = {}) {
  ep.agentRequest.mockResolvedValue({ ...request, ...over });
  const go = vi.fn();
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/authorize", component: AuthorizeView }, { path: "/", component: AuthorizeView }] });
  await router.push(`/authorize?${QUERY}`);
  const w = mount(AuthorizeView, { props: { go }, global: { plugins: [router] } });
  await flushPromises();
  const button = (text: string) => w.findAll("button").find((b) => b.text() === text)!;
  return { w, go, button };
}

beforeEach(() => {
  vi.resetAllMocks();
  pk.assertPasskey.mockResolvedValue({ ok: true, proof });
  ep.approveAgent.mockResolvedValue({ redirect: "https://claude.ai/cb?code=1" });
});

describe("AuthorizeView", () => {
  it("passes the agent's query on untouched, and goes back with the picked permissions", async () => {
    const { w, go, button } = await open();
    expect(ep.agentRequest).toHaveBeenCalledWith(QUERY);
    expect(w.text()).toContain("Connect Claude?");
    expect(w.find(".warn").exists()).toBe(true);
    await w.findAll("input[type=checkbox]")[2]!.setValue(false);
    expect(w.find(".warn").exists()).toBe(false);
    await button("Approve with passkey").trigger("click");
    await flushPromises();
    expect(ep.approveAgent).toHaveBeenCalledWith(QUERY, ["mail.read", "mail.organize"], proof);
    expect(go).toHaveBeenCalledWith("https://claude.ai/cb?code=1");
  });
  it("needs at least one permission, and a passkey", async () => {
    const { w, go, button } = await open({ scopes: ["mail.read"] });
    await w.get("input[type=checkbox]").setValue(false);
    expect(button("Approve with passkey").attributes("disabled")).toBeDefined();
    await w.get("input[type=checkbox]").setValue(true);
    pk.assertPasskey.mockResolvedValue({ ok: false, reason: "cancelled" });
    await button("Approve with passkey").trigger("click");
    await flushPromises();
    expect(w.get("[role=alert]").text()).toContain("needs a passkey");
    expect(ep.approveAgent).not.toHaveBeenCalled();
    expect(go).not.toHaveBeenCalled();
  });
  it("cancelling tells the agent", async () => {
    const { go, button } = await open();
    await button("Cancel").trigger("click");
    expect(go).toHaveBeenCalledWith(request.declineUrl);
  });
  it("warns when the name is only the agent's own claim", async () => {
    expect((await open({ verifiedHost: null, host: "evil.example" })).w.text()).toContain("chose the name");
    expect((await open({ verifiedHost: null, host: "this computer" })).w.text()).toContain("an app on the computer");
  });
  it("shows why a request was refused, with nothing to approve", async () => {
    ep.agentRequest.mockRejectedValue(new ApiError(400, "bad_agent_request", "This request is for a different server."));
    const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/:p(.*)", component: AuthorizeView }] });
    await router.push("/authorize?x=1");
    const w = mount(AuthorizeView, { global: { plugins: [router] } });
    await flushPromises();
    expect(w.get("[role=alert]").text()).toBe("This request is for a different server.");
    expect(w.find("button").exists()).toBe(false);
  });
});

describe("AgentsPanel", () => {
  const agent = { id: "a1", name: "Claude", host: "claude.ai", scopes: ["mail.read", "mail.organize", "mail.send"], createdAt: 1, lastUsedAt: null };
  it("shows the address and agents, and disconnects one", async () => {
    ep.agents.mockResolvedValue({ url: "https://mail.example.test/mcp", agents: [agent] });
    ep.removeAgent.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ ok: true });
    const w = mount(AgentsPanel);
    await flushPromises();
    expect((w.get("input").element as HTMLInputElement).value).toBe("https://mail.example.test/mcp");
    expect(w.text()).toContain("Can read, organize and send mail");
    await w.get("[aria-label='Disconnect Claude']").trigger("click");
    await flushPromises();
    expect(w.get("[role=alert]").text()).toContain("Could not disconnect");
    await w.get("[aria-label='Disconnect Claude']").trigger("click");
    await flushPromises();
    expect(ep.removeAgent).toHaveBeenCalledWith("a1");
    expect(w.text()).toContain("No agents connected.");
  });
});
