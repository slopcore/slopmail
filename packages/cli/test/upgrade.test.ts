import { describe, expect, it, vi } from "vitest";
import type { CfClient } from "../src/cf/client.js";
import type { Install } from "../src/cf/workers.js";
import type { Deps } from "../src/flows/install.js";
import { upgradeAll, upgradeInstall } from "../src/flows/upgrade.js";
import type { Ui, UiSpinner } from "../src/ui.js";
import { CLI_VERSION } from "../src/version.js";

function createFakeUi() {
  const notes: { title?: string; msg: string }[] = [];
  const spinnerEvents: string[] = [];

  const ui: Ui = {
    note(msg: string, title?: string): void {
      notes.push({ title, msg });
    },
    async confirm(): Promise<boolean> {
      throw new Error("Unexpected confirm prompt");
    },
    async text(): Promise<string> {
      throw new Error("Unexpected text prompt");
    },
    async password(): Promise<string> {
      throw new Error("Unexpected password prompt");
    },
    async select<T>(): Promise<T> {
      throw new Error("Unexpected select prompt");
    },
    spinner(): UiSpinner {
      return {
        start(msg: string): void {
          spinnerEvents.push(`start:${msg}`);
        },
        stop(msg?: string): void {
          spinnerEvents.push(`stop:${msg ?? ""}`);
        },
      };
    },
    cancelled(): boolean {
      return false;
    },
  };

  return { ui, notes, spinnerEvents };
}

function makeInstall(overrides: Partial<Install> & { domain: string }): Install {
  const slug = overrides.domain.replace(/[^a-z0-9-]+/g, "-");
  const version = overrides.version ?? "0.0.1";
  const hostname = overrides.hostname ?? `mail.${overrides.domain}`;
  return {
    domain: overrides.domain,
    worker: overrides.worker ?? `slopmail-${slug}`,
    version,
    hostname,
    d1Id: overrides.d1Id ?? `d1-${slug}`,
    r2Bucket: overrides.r2Bucket ?? `slopmail-${slug}`,
    hasResendKey: overrides.hasResendKey ?? false,
    hasAi: overrides.hasAi ?? false,
    vars: overrides.vars ?? {
      DOMAIN: overrides.domain,
      HOSTNAME: hostname,
      SLOPMAIL_VERSION: version,
      INDEX_MAX_BYTES: "26214400",
      VAPID_PUBLIC_KEY: `vapid-pub-${slug}`,
      MX_SNAPSHOT: JSON.stringify([{ content: "mx.old.example", priority: 10 }]),
    },
  };
}

function makeFakeCf(installs: Install[]) {
  const request = vi.fn(async (method: string, path: string): Promise<unknown> => {
    if (path.endsWith("/tokens/permission_groups")) return [{ id: "pg-ws", name: "Workers Scripts Write" }];
    if (method === "POST" && path.endsWith("/tokens")) return { id: "tok-1", value: "minted-update-token" };
    if (path.endsWith("/workers/scripts")) {
      return installs.map((i) => ({ id: i.worker }));
    }
    const m = /\/workers\/scripts\/([^/]+)\/settings$/.exec(path);
    if (m) {
      const workerId = decodeURIComponent(m[1]);
      const found = installs.find((i) => i.worker === workerId);
      if (found) {
        return {
          bindings: [
            ...Object.entries(found.vars).map(([name, text]) => ({
              type: "plain_text",
              name,
              text,
            })),
            { type: "d1", name: "DB", database_id: found.d1Id },
            { type: "r2_bucket", name: "MAIL", bucket_name: found.r2Bucket },
          ],
        };
      }
    }
    return [];
  });

  const cf: CfClient = {
    accountId: "acc-1",
    request: request as CfClient["request"],
    async paginate<T>(): Promise<T[]> {
      return [];
    },
  };

  return { cf, request };
}

function makeDeps(installs: Install[]) {
  const { ui, notes, spinnerEvents } = createFakeUi();
  const { cf, request } = makeFakeCf(installs);
  const callOrder: string[] = [];

  const applyMigrations = vi.fn(async () => {
    callOrder.push("applyMigrations");
  });
  const deployInstall = vi.fn(async () => {
    callOrder.push("deployInstall");
  });
  const deployScheduler = vi.fn(async () => {
    callOrder.push("deployScheduler");
  });

  const deps: Deps = {
    cf,
    ui,
    wrangler: {
      applyMigrations,
      deployInstall,
      deployScheduler,
    },
    payloadDir: "/tmp/payload",
    now: () => 1_700_000_000_000,
    token: "cf-super-secret-upgrade-token",
  };

  return {
    deps,
    notes,
    spinnerEvents,
    callOrder,
    cfRequest: request,
    applyMigrations,
    deployInstall,
    deployScheduler,
  };
}

describe("upgrade flow", () => {
  it("upgrades an older install: migrations before deploy, preserves existing vars except SLOPMAIL_VERSION, no secrets file, redeploys scheduler", async () => {
    const install = makeInstall({ domain: "example.com", version: "0.0.1" });
    const originalVars = { ...install.vars };
    const { deps, notes, callOrder, applyMigrations, deployInstall, deployScheduler } = makeDeps([
      install,
    ]);

    const result = await upgradeInstall(deps, install);

    expect(result).toBe("upgraded");
    expect(callOrder).toEqual(["applyMigrations", "deployInstall", "deployScheduler"]);

    expect(applyMigrations).toHaveBeenCalledTimes(1);
    expect(deployInstall).toHaveBeenCalledTimes(1);
    expect(deployScheduler).toHaveBeenCalledTimes(1);

    // Verify deployInstall receives exact old vars except SLOPMAIL_VERSION, and NO secrets arg
    const deployCall = deployInstall.mock.calls[0] as unknown[];
    const deployCfg = deployCall[1] as { vars: Record<string, string> };
    const deploySecrets = deployCall[2];

    expect(deployCfg.vars).toEqual({
      ...originalVars,
      SLOPMAIL_VERSION: CLI_VERSION,
    });
    expect(deploySecrets).toBeUndefined();

    // The AI binding is added by the config, and the user is told about spam checking
    expect((deployCfg as unknown as { ai: unknown }).ai).toEqual({ binding: "AI" });
    const allNotes = notes.map((n) => n.msg).join("\n");
    expect(allNotes).toContain("Spam checking is on");
    expect(allNotes).toContain("Settings → Spam");

    // Input install.vars should not be mutated
    expect(install.vars.SLOPMAIL_VERSION).toBe("0.0.1");

    // Scheduler config should include the install
    const schedCall = deployScheduler.mock.calls[0] as unknown[];
    const schedCfg = schedCall[1] as { services: { service: string }[] };
    expect(schedCfg.services.map((s) => s.service)).toEqual(["slopmail-example-com"]);
  });

  it("does not say spam checking is on when the install already had the AI binding", async () => {
    const install = makeInstall({ domain: "example.com", version: "0.0.1", hasAi: true });
    const { deps, notes, deployInstall } = makeDeps([install]);

    expect(await upgradeInstall(deps, install)).toBe("upgraded");

    expect(deployInstall).toHaveBeenCalledTimes(1);
    expect(notes.map((n) => n.msg).join("\n")).not.toContain("Spam checking is on");
  });

  it("turns on updates from the web app with a token it creates", async () => {
    const install = makeInstall({ domain: "example.com", version: "0.0.1" });
    const { deps, cfRequest } = makeDeps([install]);

    expect(await upgradeInstall(deps, install)).toBe("upgraded");

    const secrets = cfRequest.mock.calls.filter((c) => c[0] === "PUT" && String(c[1]).endsWith("/secrets"));
    expect(secrets.map((c) => ((c as unknown[])[2] as { body: unknown }).body)).toEqual([
      { name: "CF_ACCOUNT_ID", text: "acc-1", type: "secret_text" },
      { name: "CF_UPDATE_TOKEN", text: "minted-update-token", type: "secret_text" },
    ]);
    expect(install.webUpdates).toBe(true);
  });

  it("turns on updates from the web app for an install that is already current", async () => {
    const install = makeInstall({ domain: "example.com", version: CLI_VERSION });
    const { deps, cfRequest, deployInstall } = makeDeps([install]);

    expect(await upgradeInstall(deps, install)).toBe("current");
    expect(deployInstall).not.toHaveBeenCalled();
    expect(cfRequest.mock.calls.some((c) => c[0] === "POST" && String(c[1]).endsWith("/tokens"))).toBe(true);
  });

  it("returns 'current' and makes no calls when versions are equal", async () => {
    const install = { ...makeInstall({ domain: "example.com", version: CLI_VERSION }), webUpdates: true, dnsFixes: true };
    const { deps, cfRequest, applyMigrations, deployInstall, deployScheduler } = makeDeps([
      install,
    ]);

    const result = await upgradeInstall(deps, install);

    expect(result).toBe("current");
    expect(cfRequest).not.toHaveBeenCalled();
    expect(applyMigrations).not.toHaveBeenCalled();
    expect(deployInstall).not.toHaveBeenCalled();
    expect(deployScheduler).not.toHaveBeenCalled();
  });

  it("refuses downgrade with message and makes no calls when install is newer than CLI", async () => {
    const install = makeInstall({ domain: "example.com", version: "99.0.0" });
    const { deps, notes, cfRequest, applyMigrations, deployInstall, deployScheduler } = makeDeps([
      install,
    ]);

    const result = await upgradeInstall(deps, install);

    expect(result).toBe("refused-downgrade");
    expect(cfRequest).not.toHaveBeenCalled();
    expect(applyMigrations).not.toHaveBeenCalled();
    expect(deployInstall).not.toHaveBeenCalled();
    expect(deployScheduler).not.toHaveBeenCalled();

    const allNotes = notes.map((n) => n.msg).join("\n");
    expect(allNotes).toContain(
      `example.com runs 99.0.0; this CLI is ${CLI_VERSION} — run \`npx slopmail@latest\``,
    );
  });

  it("does not attempt deploy when migrations fail, notes old version is still running, and scrubs token", async () => {
    const install = makeInstall({ domain: "example.com", version: "0.0.1" });
    const { deps, notes, applyMigrations, deployInstall, deployScheduler } = makeDeps([install]);

    applyMigrations.mockRejectedValueOnce(
      new Error(`migration failed with token ${deps.token}`),
    );

    await expect(upgradeInstall(deps, install)).rejects.toThrow(/\[REDACTED\]/);

    expect(deployInstall).not.toHaveBeenCalled();
    expect(deployScheduler).not.toHaveBeenCalled();

    const allNotes = notes.map((n) => n.msg).join("\n");
    expect(allNotes).toContain("0.0.1");
    expect(allNotes.toLowerCase()).toContain("still running");
    expect(allNotes).not.toContain(deps.token);
  });

  it("prints compatibility and retry message when deploy fails after migrations, and scrubs token", async () => {
    const install = makeInstall({ domain: "example.com", version: "0.0.1" });
    const { deps, notes, applyMigrations, deployInstall, deployScheduler } = makeDeps([install]);

    deployInstall.mockRejectedValueOnce(new Error(`deploy failed with token ${deps.token}`));

    await expect(upgradeInstall(deps, install)).rejects.toThrow(/\[REDACTED\]/);

    expect(applyMigrations).toHaveBeenCalledTimes(1);
    expect(deployScheduler).not.toHaveBeenCalled();

    const allNotes = notes.map((n) => n.msg).join("\n");
    expect(allNotes.toLowerCase()).toContain("still serving");
    expect(allNotes.toLowerCase()).toContain("compatible");
    expect(allNotes.toLowerCase()).toContain("retry");
    expect(allNotes).not.toContain(deps.token);
  });

  it("respects redeployScheduler: false option", async () => {
    const install = makeInstall({ domain: "example.com", version: "0.0.1" });
    const { deps, applyMigrations, deployInstall, deployScheduler } = makeDeps([install]);

    const result = await upgradeInstall(deps, install, { redeployScheduler: false });

    expect(result).toBe("upgraded");
    expect(applyMigrations).toHaveBeenCalledTimes(1);
    expect(deployInstall).toHaveBeenCalledTimes(1);
    expect(deployScheduler).not.toHaveBeenCalled();
  });

  it("upgradeAll over 3 installs (2 out of date, 1 current) performs 2 upgrades and exactly 1 scheduler deploy", async () => {
    const a = makeInstall({ domain: "a.example", version: "0.0.1" });
    const b = makeInstall({ domain: "b.example", version: "0.0.2" });
    const c = makeInstall({ domain: "c.example", version: CLI_VERSION });
    const { deps, applyMigrations, deployInstall, deployScheduler } = makeDeps([a, b, c]);

    const results = await upgradeAll(deps);

    expect(results).toEqual({
      "a.example": "upgraded",
      "b.example": "upgraded",
      "c.example": "current",
    });

    expect(applyMigrations).toHaveBeenCalledTimes(2);
    expect(deployInstall).toHaveBeenCalledTimes(2);
    expect(deployScheduler).toHaveBeenCalledTimes(1);

    // Every deployInstall call must omit secrets
    for (const call of deployInstall.mock.calls as unknown[][]) {
      expect(call[2]).toBeUndefined();
    }

    // Scheduler deploy must include all 3 installs
    const schedCall = deployScheduler.mock.calls[0] as unknown[];
    const schedCfg = schedCall[1] as { services: { service: string }[] };
    expect(schedCfg.services.map((s) => s.service)).toEqual([
      "slopmail-a-example",
      "slopmail-b-example",
      "slopmail-c-example",
    ]);
  });

  it("upgradeAll does not redeploy scheduler when no installs were upgraded", async () => {
    const current = makeInstall({ domain: "cur.example", version: CLI_VERSION });
    const newer = makeInstall({ domain: "new.example", version: "99.0.0" });
    const { deps, applyMigrations, deployInstall, deployScheduler } = makeDeps([current, newer]);

    const results = await upgradeAll(deps);

    expect(results).toEqual({
      "cur.example": "current",
      "new.example": "refused-downgrade",
    });
    expect(applyMigrations).not.toHaveBeenCalled();
    expect(deployInstall).not.toHaveBeenCalled();
    expect(deployScheduler).not.toHaveBeenCalled();
  });

  it("upgradeAll with explicit subset upgrades only the subset and redeploys scheduler with all installs", async () => {
    const outdated = makeInstall({ domain: "old.example", version: "0.0.1" });
    const current = makeInstall({ domain: "cur.example", version: CLI_VERSION });
    const { deps, applyMigrations, deployInstall, deployScheduler } = makeDeps([
      outdated,
      current,
    ]);

    const results = await upgradeAll(deps, [outdated]);

    expect(results).toEqual({
      "old.example": "upgraded",
    });
    expect(applyMigrations).toHaveBeenCalledTimes(1);
    expect(deployInstall).toHaveBeenCalledTimes(1);
    expect(deployScheduler).toHaveBeenCalledTimes(1);

    const schedCall = deployScheduler.mock.calls[0] as unknown[];
    const schedCfg = schedCall[1] as { services: { service: string }[] };
    expect(schedCfg.services.map((s) => s.service)).toEqual([
      "slopmail-old-example",
      "slopmail-cur-example",
    ]);
  });
});
