import { Hono } from "hono";
import type { AppEnv } from "../app";

/** Senders whose remote images load without asking. The client only honours this for authenticated mail. */
export const imageRoutes = new Hono<AppEnv>();

imageRoutes.get("/allow", async (c) => {
  const { results } = await c.env.DB.prepare("SELECT address, created_at FROM image_allow ORDER BY created_at DESC, address").all<{
    address: string;
    created_at: number;
  }>();
  return c.json({ addresses: results.map((r) => ({ address: r.address, createdAt: r.created_at })) });
});

imageRoutes.put("/allow/:address", async (c) => {
  const address = c.req.param("address").trim().toLowerCase();
  if (!address.includes("@") || address.length > 320) return c.json({ error: "bad_request" }, 400);
  await c.env.DB.prepare("INSERT OR IGNORE INTO image_allow (address, created_at) VALUES (?, ?)").bind(address, Date.now()).run();
  return c.json({ ok: true });
});

imageRoutes.delete("/allow/:address", async (c) => {
  await c.env.DB.prepare("DELETE FROM image_allow WHERE address = ?").bind(c.req.param("address").toLowerCase()).run();
  return c.json({ ok: true });
});
