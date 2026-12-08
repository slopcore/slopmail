import { WorkerEntrypoint } from "cloudflare:workers";
import { buildApp } from "./api/app";
import type { Env } from "./env";
import { runTick } from "./cron/tick";
import { handleEmail } from "./ingest/handler";

export { MailboxHub } from "./live/hub";

/** RPC entrypoint for the account's scheduler Worker (service binding); not reachable over HTTP. */
export class SlopmailEntrypoint extends WorkerEntrypoint<Env> {
  async tick() {
    return runTick(this.env, Date.now());
  }
}

export default {
  fetch: (req: Request, env: Env, ctx: ExecutionContext) => buildApp().fetch(req, env, ctx),
  email: handleEmail,
  // Optional per-install cron (e.g. paid plans); the scheduler Worker normally drives ticks.
  scheduled: (_controller: ScheduledController, env: Env, ctx: ExecutionContext) => {
    ctx.waitUntil(runTick(env, Date.now()));
  },
};
