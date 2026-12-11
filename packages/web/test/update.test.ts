import { flushPromises, mount } from "@vue/test-utils";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { defineComponent, h } from "vue";
import { createMemoryHistory, createRouter } from "vue-router";
import type { UpdateStatus } from "../src/api/types";

const ep = vi.hoisted(() => ({ updateStatus: vi.fn(), checkForUpdate: vi.fn(), applyUpdateStep: vi.fn(), health: vi.fn() }));
vi.mock("../src/api/endpoints", () => ep);
const sess = vi.hoisted(() => ({ getMe: vi.fn() }));
vi.mock("../src/session", () => sess);

import { ApiError } from "../src/api/client";
import UpdateBanner from "../src/components/UpdateBanner.vue";
import UpdateModal from "../src/components/UpdateModal.vue";
import UpdatePanel from "../src/components/UpdatePanel.vue";
import {
  APP_VERSION,
  applyUpdate,
  autoReload,
  bundleIsStale,
  compareVersions,
  maybeRepair,
  reloadForNewVersion,
  resetUpdateState,
  shellAssets,
  shellReady,
  UPDATE_PHASES,
  update,
} from "../src/update/state";

const status = (o: Partial<UpdateStatus> = {}): UpdateStatus => ({
  current: "0.1.0",
  latest: "0.2.0",
  checkedAt: 1,
  updateAvailable: true,
  canApply: true,
  needsCli: false,
  cliCommand: "npx slopmail@latest example.test",
  checkError: null,
  ...o,
});

async function mountC(comp: object) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: "/", component: defineComponent({ render: () => h("div") }) }, { path: "/settings", component: defineComponent({ render: () => h("div") }) }] });
  await router.push("/");
  await router.isReady();
  const w = mount(comp, { global: { plugins: [router] } });
  await flushPromises();
  return w;
}

beforeEach(() => {
  vi.clearAllMocks();
  resetUpdateState();
  localStorage.clear();
  sessionStorage.clear();
  sess.getMe.mockResolvedValue({ version: APP_VERSION });
  ep.updateStatus.mockResolvedValue(status());
  ep.checkForUpdate.mockResolvedValue(status());
});

describe("versions", () => {
  it("compares and detects a stale bundle", () => {
    expect(APP_VERSION).toBe("0.1.0");
    expect(compareVersions("0.2.0", "0.1.9")).toBe(1);
    expect(compareVersions("1.0.0-rc.1", "1.0.0")).toBe(-1);
    expect(compareVersions("dev", "1.0.0")).toBeNull();
    expect(bundleIsStale("0.2.0")).toBe(true);
    expect(bundleIsStale("0.1.0")).toBe(false);
    expect(bundleIsStale("0.0.0-dev")).toBe(false);
    expect(bundleIsStale(undefined)).toBe(false);
  });
});

describe("applyUpdate", () => {
  it("runs the steps in order, waits for the new version, then reloads", async () => {
    update.status = status();
    ep.applyUpdateStep.mockImplementation(async (_v: string, step: string) => ({
      ok: true,
      step,
      next: ({ download: "migrate", migrate: "scheduler", scheduler: "deploy", deploy: null } as Record<string, string | null>)[step],
    }));
    ep.health.mockResolvedValueOnce({ ok: true, version: "0.1.0" }).mockRejectedValueOnce(new Error("blip")).mockResolvedValue({ ok: true, version: "0.2.0" });
    const reload = vi.fn(() => {
      expect(update.step).toBe("reloading");
    });
    expect(await applyUpdate({ sleep: async () => {}, reload })).toBe(true);
    expect(ep.applyUpdateStep.mock.calls).toEqual([
      ["0.2.0", "download"],
      ["0.2.0", "migrate"],
      ["0.2.0", "scheduler"],
      ["0.2.0", "deploy"],
    ]);
    expect(ep.health).toHaveBeenCalledTimes(3);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("stops at a failed step with a readable error", async () => {
    update.status = status();
    ep.applyUpdateStep.mockResolvedValueOnce({ ok: true, step: "download", next: "migrate" }).mockRejectedValueOnce(new ApiError(502, "the token expired"));
    expect(await applyUpdate({ sleep: async () => {} })).toBe(false);
    expect(update.step).toBeNull();
    expect(update.error).toBe("the token expired");
  });

  it("marks needs_cli on the status", async () => {
    update.status = status();
    ep.applyUpdateStep.mockRejectedValueOnce(new ApiError(409, "needs_cli"));
    await applyUpdate({ sleep: async () => {} });
    expect(update.status!.needsCli).toBe(true);
  });

  it("offers a reload when the new version doesn't show up in time", async () => {
    update.status = status();
    ep.applyUpdateStep.mockResolvedValue({ ok: true, step: "deploy", next: null });
    ep.health.mockResolvedValue({ ok: true, version: "0.1.0" });
    const reload = vi.fn();
    await applyUpdate({ sleep: async () => {}, reload, waitMs: 4000 });
    expect(reload).not.toHaveBeenCalled();
    expect(update.installed).toBe(true);
  });
});

describe("repair", () => {
  const steps = async (_v: string, step: string) => ({
    ok: true,
    step,
    next: ({ download: "migrate", migrate: "scheduler", scheduler: "deploy", deploy: null } as Record<string, string | null>)[step],
  });

  it("redeploys the running version once per session, then reloads when the Worker is whole", async () => {
    update.status = status({ current: "0.5.1", latest: "0.5.1", updateAvailable: false, repair: true });
    ep.applyUpdateStep.mockImplementation(steps);
    ep.updateStatus.mockResolvedValueOnce(status({ repair: true })).mockResolvedValue(status({ repair: false }));
    const reload = vi.fn();
    expect(await maybeRepair({ sleep: async () => {}, reload })).toBe(true);
    expect(ep.applyUpdateStep.mock.calls.map((c) => c[0])).toEqual(["0.5.1", "0.5.1", "0.5.1", "0.5.1"]);
    expect(reload).toHaveBeenCalledOnce();
    expect(await maybeRepair({ sleep: async () => {}, reload })).toBe(false);
    expect(ep.applyUpdateStep).toHaveBeenCalledTimes(4);
  });

  it("does nothing when no repair is needed or the web app can't update", async () => {
    update.status = status({ repair: false });
    expect(await maybeRepair()).toBe(false);
    update.status = status({ repair: true, canApply: false });
    expect(await maybeRepair()).toBe(false);
    expect(ep.applyUpdateStep).not.toHaveBeenCalled();
  });

  it("starts by itself when the banner loads the status", async () => {
    ep.updateStatus.mockResolvedValue(status({ current: "0.5.1", latest: "0.5.1", updateAvailable: false, repair: true }));
    ep.applyUpdateStep.mockReturnValue(new Promise(() => {}));
    const w = await mountC(UpdateBanner);
    expect(ep.applyUpdateStep).toHaveBeenCalledWith("0.5.1", "download");
    expect(w.text()).toContain("Finishing the update: Downloading and verifying…");
  });
});

describe("UpdateBanner", () => {
  it("announces an available update and installs it", async () => {
    ep.applyUpdateStep.mockReturnValue(new Promise(() => {}));
    const w = await mountC(UpdateBanner);
    expect(w.text()).toContain("slopmail 0.2.0 is available (you have 0.1.0)");
    await w.findAll("button").find((b) => b.text() === "Update now")!.trigger("click");
    await flushPromises();
    expect(w.text()).toContain("Updating to 0.2.0: Downloading and verifying…");
  });

  it("links to instructions when the web app can't update, and remembers Later per version", async () => {
    ep.updateStatus.mockResolvedValue(status({ canApply: false }));
    const w = await mountC(UpdateBanner);
    expect(w.find('a[href="/settings#updates"]').exists()).toBe(true);
    expect(w.text()).not.toContain("Update now");
    await w.get('button[aria-label="Dismiss until the next version"]').trigger("click");
    expect(w.text()).toBe("");
    resetUpdateState();
    const again = await mountC(UpdateBanner);
    expect(again.text()).toBe("");
  });

  it("reloads a stale bundle by itself", async () => {
    // Second try, which waits a few seconds, so nothing actually reloads during the test.
    sessionStorage.setItem("slopmail.update.reloads", "0.3.0 1");
    sess.getMe.mockResolvedValue({ version: "0.3.0" });
    const w = await mountC(UpdateBanner);
    expect(w.text()).toBe("Finishing the update…");
  });

  it("shows nothing when up to date, and asks for a reload if reloading itself didn't help", async () => {
    sessionStorage.setItem("slopmail.update.reloads", "0.3.0 3");
    ep.updateStatus.mockResolvedValue(status({ latest: "0.1.0", updateAvailable: false }));
    expect((await mountC(UpdateBanner)).text()).toBe("");
    resetUpdateState();
    sess.getMe.mockResolvedValue({ version: "0.3.0" });
    expect((await mountC(UpdateBanner)).text()).toContain("A new version of slopmail is installed.");
  });

  it("stays quiet when the status can't be loaded", async () => {
    ep.updateStatus.mockRejectedValue(new ApiError(404, "not_found"));
    expect((await mountC(UpdateBanner)).text()).toBe("");
  });
});

describe("UpdatePanel", () => {
  it("shows the version and an update button", async () => {
    const w = await mountC(UpdatePanel);
    expect(w.text()).toContain("Version 0.1.0");
    expect(w.text()).toContain("Version 0.2.0 is available.");
    expect(w.findAll("button").some((b) => b.text() === "Update to 0.2.0")).toBe(true);
  });

  it("explains the CLI command when the web app can't update", async () => {
    ep.updateStatus.mockResolvedValue(status({ canApply: false }));
    const w = await mountC(UpdatePanel);
    expect(w.find("code").text()).toBe("npx slopmail@latest example.test");
    expect(w.text()).toContain("You only need to do this once");
  });

  it("explains releases that need the CLI", async () => {
    ep.updateStatus.mockResolvedValue(status({ needsCli: true }));
    const w = await mountC(UpdatePanel);
    expect(w.text()).toContain("has to be installed from the command line");
    expect(w.findAll("button").some((b) => b.text().startsWith("Update to"))).toBe(false);
  });

  it("checks again on request", async () => {
    ep.updateStatus.mockResolvedValue(status({ latest: "0.1.0", updateAvailable: false }));
    const w = await mountC(UpdatePanel);
    expect(w.text()).toContain("You're up to date.");
    await w.findAll("button").find((b) => b.text() === "Check for updates")!.trigger("click");
    await flushPromises();
    expect(ep.checkForUpdate).toHaveBeenCalledOnce();
    expect(w.text()).toContain("Version 0.2.0 is available.");
  });
});

describe("UpdateModal", () => {
  it("stays hidden when idle, opens as a non-dismissable modal with progress during an update, and closes on error", async () => {
    const showModal = vi.fn(function (this: HTMLDialogElement) {
      this.setAttribute("open", "");
    });
    HTMLDialogElement.prototype.showModal = showModal;

    update.status = status();
    const w = await mountC(UpdateModal);
    expect(w.find("dialog").exists()).toBe(false);

    update.step = "download";
    await flushPromises();
    const dlg = w.get("dialog.update-modal");
    expect(showModal).toHaveBeenCalledOnce();
    expect(dlg.attributes("open")).toBeDefined();
    expect(dlg.text()).toContain("Updating to 0.2.0");
    expect(dlg.text()).toContain("Downloading and verifying…");
    expect((dlg.get("progress").element as HTMLProgressElement).value).toBe(1);
    expect((dlg.get("progress").element as HTMLProgressElement).max).toBe(UPDATE_PHASES.length);
    expect(dlg.findAll(".steps li.active").map((li) => li.text())).toEqual(["▸Downloading and verifying"]);

    const cancel = new Event("cancel", { cancelable: true });
    dlg.element.dispatchEvent(cancel);
    expect(cancel.defaultPrevented).toBe(true);

    update.step = "deploy";
    await flushPromises();
    expect((dlg.get("progress").element as HTMLProgressElement).value).toBe(4);
    expect(dlg.findAll(".steps li.done")).toHaveLength(3);
    expect(dlg.findAll(".steps li.active").map((li) => li.text())).toEqual(["▸Installing"]);

    update.step = "reloading";
    await flushPromises();
    expect((dlg.get("progress").element as HTMLProgressElement).value).toBe(UPDATE_PHASES.length);
    expect(dlg.text()).toContain("Reloading…");
    expect(dlg.findAll(".steps li.done")).toHaveLength(5);

    update.step = null;
    update.error = "the token expired";
    await flushPromises();
    expect(w.find("dialog").exists()).toBe(false);
  });

  it("shows the repair heading while repairing and a Reload button when installed after timeout", async () => {
    HTMLDialogElement.prototype.showModal = function () {
      this.setAttribute("open", "");
    };
    update.status = status({ current: "0.5.1", latest: "0.5.1", updateAvailable: false, repair: true });
    update.repairing = true;
    update.step = "migrate";
    const w = await mountC(UpdateModal);
    expect(w.get("dialog").text()).toContain("Finishing the update");
    expect(w.get("dialog").text()).toContain("Updating the database…");

    update.repairing = false;
    update.step = null;
    update.installed = true;
    await flushPromises();
    expect(w.get("dialog").text()).toContain("Update installed");
    expect((w.get("progress").element as HTMLProgressElement).value).toBe(UPDATE_PHASES.length);
    expect(w.find("dialog button.reload").text()).toBe("Reload");
  });
});

describe("autoReload", () => {
  beforeEach(() => {
    sessionStorage.clear();
    history.replaceState(null, "", "/");
  });

  it("reloads a few times, waiting longer each time, then gives up", () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    for (const [i, wait] of [0, 4_000, 15_000].entries()) {
      expect(autoReload("0.2.0", reload)).toBe(true);
      vi.advanceTimersByTime(wait);
      expect(reload).toHaveBeenCalledTimes(i + 1);
    }
    expect(autoReload("0.2.0", reload)).toBe(false);
    // A later release starts again.
    expect(autoReload("0.3.0", reload)).toBe(true);
    vi.useRealTimers();
  });

  it("never reloads over a message being written", () => {
    vi.useFakeTimers();
    const reload = vi.fn();
    history.replaceState(null, "", "/compose");
    expect(autoReload("0.2.0", reload)).toBe(false);
    history.replaceState(null, "", "/");
    expect(autoReload("0.2.0", reload)).toBe(true);
    history.replaceState(null, "", "/compose");
    vi.runAllTimers();
    expect(reload).not.toHaveBeenCalled();
    vi.useRealTimers();
  });
});

describe("reloading onto a new release", () => {
  const INDEX = `<script src="/boot.js"></script>
<script type="module" crossorigin src="/assets/index-NEW.js"></script>
<link rel="stylesheet" crossorigin href="/assets/index-NEW.css">`;
  const html = (body = INDEX) => new Response(body, { status: 200, headers: { "content-type": "text/html" } });
  const file = (type: string) => new Response("x", { status: 200, headers: { "content-type": type } });

  it("finds the bundle files an index.html loads", () => {
    expect(shellAssets(INDEX)).toEqual(["/assets/index-NEW.js", "/assets/index-NEW.css"]);
  });

  it("is ready only when the page's own files come back as files", async () => {
    const serve = (assets: "new" | "fallback") =>
      vi.fn(async (u: RequestInfo | URL) => (u === "/" ? html() : assets === "new" ? file(String(u).endsWith(".css") ? "text/css" : "text/javascript") : html()));
    // The old release answers a file it doesn't have with index.html (the single-page-app fallback).
    expect(await shellReady(serve("fallback") as typeof fetch)).toBe(false);
    const ok = serve("new");
    expect(await shellReady(ok as typeof fetch)).toBe(true);
    expect(ok.mock.calls.map((c) => c[0])).toEqual(["/", "/assets/index-NEW.js", "/assets/index-NEW.css"]);
    expect(await shellReady((async () => new Response("", { status: 503 })) as typeof fetch)).toBe(false);
    expect(await shellReady((async () => { throw new TypeError("offline"); }) as typeof fetch)).toBe(false);
    expect(await shellReady((async () => html("<p>dev</p>")) as typeof fetch)).toBe(true);
  });

  it("waits until the new release is whole before reloading, and reloads anyway after a while", async () => {
    const ready = vi.fn().mockResolvedValueOnce(false).mockResolvedValueOnce(false).mockResolvedValue(true);
    const sleep = vi.fn(async () => {});
    const reload = vi.fn();
    await reloadForNewVersion({ ready, sleep, reload });
    expect(ready).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(reload).toHaveBeenCalledOnce();

    const never = vi.fn(async () => false);
    const reload2 = vi.fn();
    await reloadForNewVersion({ ready: never, sleep, reload: reload2, waitMs: 5000 });
    expect(never).toHaveBeenCalledTimes(5);
    expect(reload2).toHaveBeenCalledOnce();
  });

  it("lets a new service worker take over before reloading", async () => {
    const sw = Object.assign(new EventTarget(), { state: "installing" as ServiceWorkerState });
    const reg = { installing: sw, waiting: null, update: vi.fn(async () => {}) };
    Object.defineProperty(navigator, "serviceWorker", { configurable: true, value: { getRegistration: async () => reg } });
    const reload = vi.fn();
    const p = reloadForNewVersion({ ready: async () => true, reload });
    await flushPromises();
    expect(reg.update).toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
    sw.state = "activated";
    sw.dispatchEvent(new Event("statechange"));
    await p;
    expect(reload).toHaveBeenCalledOnce();
    delete (navigator as { serviceWorker?: unknown }).serviceWorker;
  });
});
