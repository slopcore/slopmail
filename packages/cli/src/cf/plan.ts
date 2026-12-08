import { CfError, type CfClient } from "./client.js";

interface SubscriptionRatePlan {
  id?: string;
  public_name?: string;
}

interface AccountSubscription {
  id?: string;
  state?: string;
  rate_plan?: SubscriptionRatePlan;
}

const WORKERS_PAID_ID_RE = /workers.*(?:paid|bundled|unbound|standard)/i;
const WORKERS_PAID_NAME_RE = /workers\s*(?:paid|bundled|unbound)/i;
const INACTIVE_STATES = new Set(["cancelled", "canceled", "expired"]);

export async function detectWorkersPaid(cf: CfClient): Promise<boolean | "unknown"> {
  let subs: AccountSubscription[];
  try {
    subs = await cf.request<AccountSubscription[]>(
      "GET",
      `/accounts/${cf.accountId}/subscriptions`,
    );
  } catch (err) {
    if (err instanceof CfError && err.status === 403) {
      return "unknown";
    }
    throw err;
  }

  return subs.some((sub) => {
    if (sub.state && INACTIVE_STATES.has(sub.state.toLowerCase())) {
      return false;
    }
    const id = sub.rate_plan?.id ?? "";
    const name = sub.rate_plan?.public_name ?? "";
    return WORKERS_PAID_ID_RE.test(id) || WORKERS_PAID_NAME_RE.test(name);
  });
}
