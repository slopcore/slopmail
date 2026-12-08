import { Hono } from "hono";
import type { AppEnv } from "../app";
import { runStep, STEPS, type Step, updateStatus, UpdateError, type Deps } from "../../update/ota";

export const updateRoutes = new Hono<AppEnv>();

// Resolved per call so tests can stub the global fetch.
const deps = (): Deps => ({ fetch: (input, init) => fetch(input, init), now: Date.now() });

updateRoutes.get("/", async (c) => c.json(await updateStatus(c.env, deps())));

updateRoutes.post("/check", async (c) => c.json(await updateStatus(c.env, deps(), { force: true })));

updateRoutes.post("/apply", async (c) => {
  const body = (await c.req.json().catch(() => null)) as { version?: unknown; step?: unknown } | null;
  const version = typeof body?.version === "string" ? body.version : "";
  const step = typeof body?.step === "string" && (STEPS as readonly string[]).includes(body.step) ? (body.step as Step) : null;
  if (!version || !step) return c.json({ error: "bad_request" }, 400);
  try {
    const r = await runStep(c.env, deps(), version, step);
    return c.json({ ok: true, step, ...r });
  } catch (e) {
    if (e instanceof UpdateError) {
      console.error("update step failed", step, version, e.code, e.message);
      return c.json({ error: e.code, message: e.message }, e.status);
    }
    throw e;
  }
});
