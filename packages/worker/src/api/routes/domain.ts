import { Hono } from "hono";
import type { AppEnv } from "../app";
import { domainReport } from "../../domain/checks";

export const domainRoutes = new Hono<AppEnv>();

// Looked up fresh each time (over DNS-over-HTTPS): the point is to see a DNS change take effect. Resolved per call so
// tests can stub the global fetch.
domainRoutes.get("/", async (c) => c.json(await domainReport(c.env, { fetch: (input, init) => fetch(input, init), now: Date.now() })));
