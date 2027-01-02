import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import type { Env } from "../env";
import { requireCsrf, requireSession } from "./middleware";
import { authRoutes } from "./routes/auth";
import { avatarRoutes } from "./routes/avatars";
import { addressRoutes } from "./routes/addresses";
import { mailboxRoutes } from "./routes/mailbox";
import { searchRoutes } from "./routes/search";
import { spamRoutes } from "./routes/spam";
import { imageRoutes } from "./routes/images";
import { senderRoutes } from "./routes/senders";
import { settingsRoutes } from "./routes/settings";
import { sendRoutes } from "./routes/send";
import { pushRoutes } from "./routes/push";
import { updateRoutes } from "./routes/update";
import { usageRoutes } from "./routes/usage";
import { domainRoutes } from "./routes/domain";
import { readThreading } from "./badge";
import { liveTopics } from "../live/topics";
import { agentRoutes } from "./routes/agents";
import { mcpRoutes } from "../agents/mcp";
import { oauthRoutes } from "../agents/oauth";

export type AppEnv = { Bindings: Env; Variables: { sessionId?: string } };

/**
 * The mail API as agents reach it: the same routes and live updates as the web app's, without the session check.
 * Only the agent connector calls it, in-process, after checking the agent's token and what it may do.
 */
function agentApi(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use("/api/*", liveTopics);
  app.route("/api/addresses", addressRoutes);
  app.route("/api/spam", spamRoutes);
  app.route("/api/senders", senderRoutes);
  app.route("/api", mailboxRoutes);
  app.route("/api", searchRoutes);
  app.route("/api", sendRoutes);
  app.route("/api", pushRoutes);
  app.notFound((c) => c.json({ error: "not_found" }, 404));
  return app;
}

export function buildApp(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  // Order matters: CSRF first, then session. Both cover every /api/* path.
  app.use("/api/*", requireCsrf);
  app.use("/api/*", requireSession);
  // Runs after the route: bumps the revision of whatever a write changed and tells other open clients.
  app.use("/api/*", liveTopics);

  app.get("/api/health", (c) => c.json({ ok: true, version: c.env.SLOPMAIL_VERSION }));
  app.get("/api/me", async (c) =>
    c.json({
      domain: c.env.DOMAIN,
      hostname: c.env.HOSTNAME,
      version: c.env.SLOPMAIL_VERSION,
      sendingEnabled: Boolean(c.env.RESEND_API_KEY),
      vapidPublicKey: c.env.VAPID_PUBLIC_KEY,
      threading: await readThreading(c.env.DB),
    }),
  );
  app.get("/api/live", async (c) => {
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      return c.json({ error: "upgrade_required" }, 426);
    }
    const origin = c.req.header("Origin");
    if (!origin || origin !== new URL(c.req.url).origin) {
      return c.json({ error: "forbidden" }, 403);
    }
    if (!c.env.MAILBOX_HUB) {
      return c.json({ error: "live_unavailable" }, 503);
    }
    const stub = c.env.MAILBOX_HUB.get(c.env.MAILBOX_HUB.idFromName("mailbox"));
    return stub.fetch(c.req.raw);
  });
  app.route("/api/auth", authRoutes);
  app.route("/api/settings", settingsRoutes);
  app.route("/api/addresses", addressRoutes);
  app.route("/api/avatars", avatarRoutes);
  app.route("/api/update", updateRoutes);
  app.route("/api/usage", usageRoutes);
  app.route("/api/domain", domainRoutes);
  app.route("/api/spam", spamRoutes);
  app.route("/api/images", imageRoutes);
  app.route("/api/senders", senderRoutes);
  app.route("/api/agents", agentRoutes);
  app.route("/api", mailboxRoutes);
  app.route("/api", searchRoutes);
  app.route("/api", sendRoutes);
  app.route("/api", pushRoutes);
  // The agent connector. These paths are outside /api, so neither the session nor the CSRF check covers them.
  app.route("/", oauthRoutes);
  app.route("/", mcpRoutes(agentApi()));
  app.notFound((c) => (c.req.path.startsWith("/api/") ? c.json({ error: "not_found" }, 404) : c.text("Not Found", 404)));
  app.onError((err, c) => {
    if (err instanceof HTTPException) return err.getResponse();
    console.error("unhandled error", c.req.method, c.req.path, err instanceof Error ? err.message : String(err));
    return c.req.path.startsWith("/api/") ? c.json({ error: "internal" }, 500) : c.text("Internal Server Error", 500);
  });
  return app;
}
