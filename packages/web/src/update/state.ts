import { reactive } from "vue";
import { ApiError } from "../api/client";
import { applyUpdateStep, checkForUpdate, health, updateStatus } from "../api/endpoints";
import type { UpdateStatus, UpdateStep } from "../api/types";

/** The release this bundle was built from. */
export const APP_VERSION: string = __APP_VERSION__;

const RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/** Semver order; null when either side isn't a version (e.g. "0.0.0-dev" is, "dev" isn't). */
export function compareVersions(a: string, b: string): number | null {
  const pa = RE.exec(a);
  const pb = RE.exec(b);
  if (!pa || !pb) return null;
  for (let i = 1; i <= 3; i++) {
    const d = Number(pa[i]) - Number(pb[i]);
    if (d) return Math.sign(d);
  }
  if (pa[4] === pb[4]) return 0;
  if (pa[4] === undefined) return 1;
  if (pb[4] === undefined) return -1;
  return pa[4] < pb[4] ? -1 : 1;
}

export type UpdatePhase = UpdateStep | "finishing" | "reloading";

export const STEP_LABELS: Record<UpdateStep, string> = {
  download: "Downloading and verifying",
  migrate: "Updating the database",
  scheduler: "Updating the scheduler",
  deploy: "Installing",
};

export const PROGRESS_LABELS: Record<UpdatePhase, string> = {
  ...STEP_LABELS,
  finishing: "Starting the new version",
  reloading: "Reloading",
};

export const UPDATE_PHASES: readonly UpdatePhase[] = [
  "download",
  "migrate",
  "scheduler",
  "deploy",
  "finishing",
  "reloading",
];

export interface UpdateState {
  status: UpdateStatus | null;
  checking: boolean;
  /** Set while an update runs: the step in progress, "finishing" while waiting for the new version, then "reloading". */
  step: UpdatePhase | null;
  error: string;
  /** Installed, but the new version wasn't seen in time: a reload finishes it. */
  installed: boolean;
  /** Set while finishing an earlier update by redeploying the running version (see `repairInstall`). */
  repairing: boolean;
}

export const update = reactive<UpdateState>({ status: null, checking: false, step: null, error: "", installed: false, repairing: false });

const DISMISS_KEY = "slopmail.update.dismissed";

export function isDismissed(version: string): boolean {
  try {
    return localStorage.getItem(DISMISS_KEY) === version;
  } catch {
    return false;
  }
}

export function dismiss(version: string): void {
  try {
    localStorage.setItem(DISMISS_KEY, version);
  } catch {
    // private mode: the banner comes back next load
  }
}

/** Loads the update status (the server caches the npm check). `force` asks the server to re-check now. */
export async function refreshUpdate(force = false): Promise<void> {
  update.checking = true;
  try {
    update.status = force ? await checkForUpdate() : await updateStatus();
  } catch {
    // offline, signed out, or an older Worker without /api/update: no update UI
  } finally {
    update.checking = false;
  }
}

function errorText(e: unknown): string {
  if (e instanceof ApiError) {
    if (e.code === "needs_cli") return "This release needs the command line to install.";
    if (e.code === "not_configured") return "Updates from the web app aren't turned on for this install.";
    if (e.code === "not_newer") return "This version is already installed.";
    if (e.status === 0) return "Network error. Check your connection and try again.";
    if (e.detail || e.message) return e.detail || e.message;
  }
  return e instanceof Error && e.message ? e.message : "The update failed.";
}

export interface ApplyHooks {
  sleep?: (ms: number) => Promise<void>;
  reload?: () => Promise<void> | void;
  /** How long to wait for the new version to start serving. */
  waitMs?: number;
}

/** Updates the Worker and service worker caches, then reloads the page onto the new version. */
export async function reloadForNewVersion(): Promise<void> {
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    await reg?.update();
  } catch {
    // the next navigation picks up the new service worker anyway
  }
  location.reload();
}

/**
 * Runs every update step in order (one request each), then waits until the Worker reports the new
 * version and reloads. A failed step can be retried: steps are idempotent on the server.
 */
export async function applyUpdate(hooks: ApplyHooks = {}): Promise<boolean> {
  const target = update.status?.latest;
  if (!target || update.step) return false;
  return runUpdate(target, async () => (await health()).version === target, hooks);
}

/**
 * Finishes an update that landed without a binding its version expects (an older release did the
 * update and didn't know about it): redeploys the running version, which adds the binding, and reloads
 * once the Worker no longer reports a repair.
 */
export async function repairInstall(hooks: ApplyHooks = {}): Promise<boolean> {
  const s = update.status;
  if (!s?.repair || !s.canApply || update.step) return false;
  update.repairing = true;
  try {
    return await runUpdate(s.current, async () => !(await updateStatus()).repair, hooks);
  } finally {
    update.repairing = false;
  }
}

async function runUpdate(target: string, done: () => Promise<boolean>, hooks: ApplyHooks): Promise<boolean> {
  const sleep = hooks.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  update.error = "";
  update.installed = false;
  let step: UpdateStep | null = "download";
  try {
    while (step) {
      update.step = step;
      step = (await applyUpdateStep(target, step)).next;
    }
  } catch (e) {
    update.step = null;
    update.error = errorText(e);
    if (e instanceof ApiError && e.code === "needs_cli" && update.status) update.status = { ...update.status, needsCli: true };
    return false;
  }

  update.step = "finishing";
  const attempts = Math.max(1, Math.ceil((hooks.waitMs ?? 90_000) / 2000));
  for (let i = 0; i < attempts; i++) {
    try {
      if (await done()) {
        update.step = "reloading";
        await (hooks.reload ?? reloadForNewVersion)();
        return true;
      }
    } catch {
      // the Worker can blip while the new version rolls out
    }
    await sleep(2000);
  }
  update.step = null;
  update.installed = true;
  return true;
}

const REPAIR_KEY = "slopmail.update.repair";

/** Starts `repairInstall` when the status asks for it, at most once per version per tab session. */
export function maybeRepair(hooks: ApplyHooks = {}): Promise<boolean> {
  const s = update.status;
  if (!s?.repair || !s.canApply || update.step) return Promise.resolve(false);
  try {
    if (sessionStorage.getItem(REPAIR_KEY) === s.current) return Promise.resolve(false);
    sessionStorage.setItem(REPAIR_KEY, s.current);
  } catch {
    // no sessionStorage: try anyway
  }
  return repairInstall(hooks);
}

/** The Worker runs a newer release than this (cached) bundle: a reload loads it. */
export function bundleIsStale(serverVersion: string | undefined): boolean {
  if (!serverVersion) return false;
  const c = compareVersions(serverVersion, APP_VERSION);
  return c !== null && c > 0;
}

const RELOAD_KEY = "slopmail.update.reloads";
/** Waits before each automatic reload: Cloudflare can serve the old page for a while after an update. */
const RELOAD_DELAYS = [0, 4_000, 15_000];

/**
 * Reloads a stale page without asking. False when it shouldn't: a message is being written, or it has
 * already tried enough times for this version (so an old page that won't go away can't loop).
 */
export function autoReload(serverVersion: string, reload: () => unknown = reloadForNewVersion): boolean {
  const writing = () => location.pathname === "/compose";
  if (writing()) return false;
  let tries = 0;
  try {
    const [version, n] = (sessionStorage.getItem(RELOAD_KEY) ?? "").split(" ");
    if (version === serverVersion) tries = Number(n);
    if (!(tries < RELOAD_DELAYS.length)) return false;
    sessionStorage.setItem(RELOAD_KEY, `${serverVersion} ${tries + 1}`);
  } catch {
    return false; // can't count the tries, so don't risk a loop
  }
  setTimeout(() => {
    if (!writing()) void reload();
  }, RELOAD_DELAYS[tries]);
  return true;
}

let initial: Promise<void> | null = null;

/** The first status load of this page; later callers share it. */
export function ensureUpdateStatus(): Promise<void> {
  initial ??= refreshUpdate().then(() => {
    void maybeRepair();
  });
  return initial;
}

/** Tests only. */
export function resetUpdateState(): void {
  initial = null;
  Object.assign(update, { status: null, checking: false, step: null, error: "", installed: false, repairing: false });
}
