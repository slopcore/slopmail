import type { Env } from "../env";
import { purge } from "./purge";

const LOCK_MS = 5 * 60_000;
/** Free plan: 50 D1 queries per invocation. runTick overhead is 1 select + 2 updates per task; purge gets 36. */
const PURGE_D1_BUDGET = 36;

export type Task = (env: Env, now: number) => Promise<unknown>;

export const TASKS: Record<string, Task> = {
  purge: (env, now) => purge(env, now, 50, PURGE_D1_BUDGET),
};

export interface TickResult {
  ran: string[];
  skipped: string[];
  errors: Record<string, string>;
}

/** Runs every due task in the schedule table. Never throws: failures are recorded and retried at the next interval. */
export async function runTick(env: Env, now: number, tasks: Record<string, Task> = TASKS): Promise<TickResult> {
  const result: TickResult = { ran: [], skipped: [], errors: {} };
  const msg = (e: unknown) => (e instanceof Error ? e.message : String(e));
  let due: { task: string }[];
  try {
    due = (
      await env.DB.prepare(
        "SELECT task FROM schedule WHERE (last_run_at IS NULL OR last_run_at + interval_ms <= ?1) AND (locked_until IS NULL OR locked_until < ?1)",
      )
        .bind(now)
        .all<{ task: string }>()
    ).results;
  } catch (e) {
    result.errors["_tick"] = msg(e);
    return result;
  }

  for (const { task } of due) {
    const fn = Object.hasOwn(tasks, task) ? tasks[task] : undefined;
    if (!fn) continue;
    try {
      const claim = await env.DB.prepare(
        "UPDATE schedule SET locked_until = ? WHERE task = ? AND (locked_until IS NULL OR locked_until < ?)",
      )
        .bind(now + LOCK_MS, task, now)
        .run();
      if (claim.meta.changes !== 1) {
        result.skipped.push(task);
        continue;
      }
    } catch (e) {
      result.errors[task] = msg(e);
      continue;
    }
    let error: string | null = null;
    try {
      await fn(env, now);
    } catch (e) {
      error = msg(e);
      console.error(`tick task ${task} failed`, error);
    }
    if (error === null) result.ran.push(task);
    else result.errors[task] = error;
    // Retry the finish once. If it still fails, the lock self-expires after LOCK_MS and the task runs again then.
    let finished = false;
    let finishErr: unknown;
    for (let attempt = 0; attempt < 2 && !finished; attempt++) {
      try {
        await env.DB.prepare("UPDATE schedule SET last_run_at = ?, locked_until = NULL, last_error = ? WHERE task = ?")
          .bind(now, error, task)
          .run();
        finished = true;
      } catch (e) {
        finishErr = e;
      }
    }
    if (!finished) {
      const m = `finish failed: ${msg(finishErr)}`;
      result.errors[task] = result.errors[task] ? `${result.errors[task]}; ${m}` : m;
    }
  }
  return result;
}
