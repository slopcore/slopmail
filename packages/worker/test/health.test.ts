import { env, exports } from "cloudflare:workers";
import { expect, it } from "vitest";

it("GET /api/health reports version without auth", async () => {
  const res = await exports.default.fetch("https://localhost/api/health");
  expect(res.status).toBe(200);
  expect(await res.json()).toEqual({ ok: true, version: "0.0.0-dev" });
});

it("migrations created the schema", async () => {
  const r = await env.DB.prepare("SELECT name FROM sqlite_master WHERE name='messages_fts'").first();
  expect(r).not.toBeNull();
});
