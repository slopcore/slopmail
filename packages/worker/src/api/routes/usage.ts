import { Hono } from "hono";
import type { AppEnv } from "../app";
import { usageReport, type UsageDeps } from "../../usage/usage";

export const usageRoutes = new Hono<AppEnv>();

// Resolved per call so tests can stub the global fetch.
const deps = (): UsageDeps => ({ fetch: (input, init) => fetch(input, init), now: Date.now() });

usageRoutes.get("/", async (c) => c.json(await usageReport(c.env, deps())));

usageRoutes.post("/refresh", async (c) => c.json(await usageReport(c.env, deps(), { force: true })));
