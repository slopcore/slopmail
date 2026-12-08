export interface TickTarget {
  tick(): Promise<unknown>;
}

function isTickTarget(value: unknown): value is TickTarget {
  return (
    value !== null &&
    (typeof value === "object" || typeof value === "function") &&
    typeof (value as Record<string, unknown>).tick === "function"
  );
}

export async function tickAll(
  env: Record<string, unknown>,
): Promise<{ ok: string[]; failed: Record<string, string> }> {
  const entries = Object.entries(env).filter((entry): entry is [string, TickTarget] =>
    isTickTarget(entry[1]),
  );

  const results = await Promise.allSettled(
    entries.map(([, target]) => Promise.resolve().then(() => target.tick())),
  );

  const ok: string[] = [];
  const failed: Record<string, string> = {};

  for (let i = 0; i < results.length; i++) {
    const [name] = entries[i];
    const outcome = results[i];
    if (outcome.status === "fulfilled") {
      ok.push(name);
    } else {
      failed[name] =
        outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
    }
  }

  return { ok, failed };
}

export default {
  scheduled(
    _controller: ScheduledController,
    env: Record<string, unknown>,
    ctx: ExecutionContext,
  ): void {
    ctx.waitUntil(tickAll(env));
  },
};
