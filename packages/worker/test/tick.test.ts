import { env } from "cloudflare:workers";
import { beforeEach, describe, expect, it } from "vitest";
import { runTick, TASKS } from "../src/cron/tick";
import { counting } from "./helpers";
import { resetAll } from "./seed";

const MIN = 60_000;
const NOW = 1_800_000_000_000;

const row = () => env.DB.prepare("SELECT * FROM schedule WHERE task = 'purge'").first<{ last_run_at: number | null; locked_until: number | null; last_error: string | null }>();

beforeEach(async () => {
  await resetAll();
  await env.DB.exec("DELETE FROM uploads");
  await env.DB.exec("DELETE FROM schedule");
  await env.DB.exec("INSERT INTO schedule (task, interval_ms) VALUES ('purge', 3600000)");
});

describe("runTick", () => {
  it("runs purge on first tick and records last_run_at", async () => {
    const r = await runTick(env, NOW);
    expect(r).toEqual({ ran: ["purge"], skipped: [], errors: {} });
    expect(await row()).toMatchObject({ last_run_at: NOW, locked_until: null, last_error: null });
  });

  it("skips until the interval elapses", async () => {
    await runTick(env, NOW);
    expect((await runTick(env, NOW + 30 * MIN)).ran).toEqual([]);
    expect((await runTick(env, NOW + 61 * MIN)).ran).toEqual(["purge"]);
  });

  it("skips a task whose lock is in the future", async () => {
    await env.DB.prepare("UPDATE schedule SET locked_until = ?").bind(NOW + MIN).run();
    expect(await runTick(env, NOW)).toEqual({ ran: [], skipped: [], errors: {} });
    expect((await row())!.last_run_at).toBeNull();
    // an expired lock is taken over
    expect((await runTick(env, NOW + 2 * MIN)).ran).toEqual(["purge"]);
  });

  it("records a failure, releases the lock, and never throws", async () => {
    const tasks = { purge: async () => { throw new Error("boom"); } };
    const r = await runTick(env, NOW, tasks);
    expect(r).toEqual({ ran: [], skipped: [], errors: { purge: "boom" } });
    expect(await row()).toMatchObject({ last_run_at: NOW, locked_until: null, last_error: "boom" });
    // retried at the next interval, not every minute
    expect((await runTick(env, NOW + MIN, tasks)).errors).toEqual({});
    expect((await runTick(env, NOW + 61 * MIN, { purge: async () => {} })).ran).toEqual(["purge"]);
    expect((await row())!.last_error).toBeNull();
  });

  it("reports a task lost to another tick as skipped", async () => {
    const racing = counting(env.DB);
    // Another tick claims the row between our select and our claim.
    const db = new Proxy(racing.db, {
      get: (t, k) =>
        k === "prepare"
          ? (sql: string) => {
              const st = t.prepare(sql);
              if (!sql.startsWith("UPDATE schedule SET locked_until")) return st;
              return new Proxy(st, {
                get: (s, m) =>
                  m === "bind"
                    ? (...a: unknown[]) => {
                        const b = (s.bind as any)(...a);
                        return new Proxy(b, {
                          get: (x, n) =>
                            n === "run"
                              ? async () => {
                                  await env.DB.prepare("UPDATE schedule SET locked_until = ?").bind(NOW + 5 * MIN).run();
                                  return (x as any).run();
                                }
                              : typeof (x as any)[n] === "function" ? (x as any)[n].bind(x) : (x as any)[n],
                        });
                      }
                    : typeof (s as any)[m] === "function" ? (s as any)[m].bind(s) : (s as any)[m],
              });
            }
          : typeof (t as any)[k] === "function" ? (t as any)[k].bind(t) : (t as any)[k],
    });
    const wrapped = Object.assign(Object.create(Object.getPrototypeOf(env)), env, { DB: db }) as typeof env;
    expect(await runTick(wrapped, NOW)).toEqual({ ran: [], skipped: ["purge"], errors: {} });
  });

  it("stays within 45 D1 calls over a large trash", async () => {
    for (let i = 0; i < 700; i += 50) {
      await env.DB.batch(
        Array.from({ length: 50 }, (_, j) =>
          env.DB.prepare(
            "INSERT INTO messages (id, fts_rowid, r2_key, direction, received_at, size, from_addr, to_addrs, message_id, thread_id, trashed_at) VALUES (?, (SELECT COALESCE(MAX(fts_rowid), 0) + 1 FROM messages), 'k', 'in', 1, 1, 'a@b', '[]', ?, ?, ?)",
          ).bind(`b${i + j}`, `b${i + j}@x`, `b${i + j}`, NOW - 40 * 86_400_000),
        ),
      );
    }
    const c = counting(env.DB);
    const wrapped = Object.assign(Object.create(Object.getPrototypeOf(env)), env, { DB: c.db }) as typeof env;
    const r = await runTick(wrapped, NOW);
    expect(r.ran).toEqual(["purge"]);
    expect(c.calls()).toBeLessThanOrEqual(45);
  });

  it("ignores schedule rows with no registered task", async () => {
    await env.DB.exec("INSERT INTO schedule (task, interval_ms) VALUES ('mystery', 1)");
    expect(Object.keys(TASKS)).toEqual(["purge"]);
    const r = await runTick(env, NOW);
    expect(r).toEqual({ ran: ["purge"], skipped: [], errors: {} });
    expect(await env.DB.prepare("SELECT last_run_at FROM schedule WHERE task = 'mystery'").first()).toMatchObject({ last_run_at: null });
  });
});

/** Env whose DB.prepare(sql).run/all throws for statements matching `match`, `times` times. */
function failing(match: RegExp, times: number): typeof env {
  let left = times;
  const db = new Proxy(env.DB, {
    get: (t, k) =>
      k === "prepare"
        ? (sql: string) => {
            const st = t.prepare(sql);
            if (!match.test(sql)) return st;
            const wrap = (s: D1PreparedStatement): D1PreparedStatement =>
              new Proxy(s, {
                get: (x, m) =>
                  m === "bind"
                    ? (...a: unknown[]) => wrap((x.bind as any)(...a))
                    : m === "run" || m === "all"
                      ? async (...a: unknown[]) => {
                          if (left-- > 0) throw new Error("d1 down");
                          return (x as any)[m](...a);
                        }
                      : typeof (x as any)[m] === "function" ? (x as any)[m].bind(x) : (x as any)[m],
              });
            return wrap(st);
          }
        : typeof (t as any)[k] === "function" ? (t as any)[k].bind(t) : (t as any)[k],
  });
  return Object.assign(Object.create(Object.getPrototypeOf(env)), env, { DB: db }) as typeof env;
}

describe("runTick D1 failures", () => {
  it("a failing due-select resolves with _tick error", async () => {
    expect(await runTick(failing(/^SELECT task FROM schedule/, 1), NOW)).toEqual({ ran: [], skipped: [], errors: { _tick: "d1 down" } });
  });

  it("a failing claim records the error and moves on to the next task", async () => {
    await env.DB.exec("INSERT INTO schedule (task, interval_ms) VALUES ('other', 1)");
    const ran: string[] = [];
    const tasks = { purge: async () => { ran.push("purge"); }, other: async () => { ran.push("other"); } };
    const r = await runTick(failing(/SET locked_until = \?/, 1), NOW, tasks);
    expect(Object.keys(r.errors)).toHaveLength(1);
    expect(Object.values(r.errors)[0]).toBe("d1 down");
    expect(ran).toHaveLength(1);
    expect(r.ran).toEqual(ran);
  });

  it("retries the finish update once", async () => {
    const r = await runTick(failing(/SET last_run_at/, 1), NOW);
    expect(r).toEqual({ ran: ["purge"], skipped: [], errors: {} });
    expect(await row()).toMatchObject({ last_run_at: NOW, locked_until: null });
  });

  it("records a finish failure after two attempts without throwing", async () => {
    const r = await runTick(failing(/SET last_run_at/, 2), NOW);
    expect(r.errors.purge).toBe("finish failed: d1 down");
    expect((await row())!.last_run_at).toBeNull();
    expect((await row())!.locked_until).toBe(NOW + 5 * MIN);
  });
});

describe("SlopmailEntrypoint", () => {
  it("is exported as a class", async () => {
    const mod = await import("../src/index");
    expect(typeof mod.SlopmailEntrypoint).toBe("function");
  });
});
