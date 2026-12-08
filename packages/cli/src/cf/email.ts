import type { CfClient } from "./client.js";

export interface RoutingAction {
  type: "drop" | "forward" | "worker" | string;
  value?: string[];
}

export interface RoutingMatcher {
  type: "all" | "literal" | string;
  field?: string;
  value?: string;
}

export interface RoutingRule {
  id: string;
  tag?: string;
  name?: string;
  enabled: boolean;
  priority?: number;
  matchers: RoutingMatcher[];
  actions: RoutingAction[];
}

interface EmailRoutingSettingsResponse {
  enabled?: boolean;
  status?: string;
}

export async function routingStatus(
  cf: CfClient,
  zoneId: string,
): Promise<{ enabled: boolean; status: string }> {
  const res = await cf.request<EmailRoutingSettingsResponse>(
    "GET",
    `/zones/${zoneId}/email/routing`,
  );
  return {
    enabled: Boolean(res.enabled),
    status: res.status ?? "",
  };
}

export async function enableRouting(
  cf: CfClient,
  zoneId: string,
  domain: string,
): Promise<void> {
  await cf.request<unknown>("POST", `/zones/${zoneId}/email/routing/dns`, {
    body: { name: domain },
  });
}

export async function disableRouting(cf: CfClient, zoneId: string): Promise<void> {
  await cf.request<unknown>("DELETE", `/zones/${zoneId}/email/routing/dns`);
}

export async function listRules(cf: CfClient, zoneId: string): Promise<RoutingRule[]> {
  const rules = await cf.paginate<RoutingRule>(`/zones/${zoneId}/email/routing/rules`);
  return rules.filter((rule) => !rule.matchers.some((m) => m.type === "all"));
}

export async function getCatchAll(cf: CfClient, zoneId: string): Promise<RoutingRule> {
  return cf.request<RoutingRule>("GET", `/zones/${zoneId}/email/routing/rules/catch_all`);
}

export async function setCatchAllWorker(
  cf: CfClient,
  zoneId: string,
  worker: string,
): Promise<void> {
  await cf.request<unknown>("PUT", `/zones/${zoneId}/email/routing/rules/catch_all`, {
    body: {
      actions: [{ type: "worker", value: [worker] }],
      matchers: [{ type: "all" }],
      enabled: true,
      name: "slopmail",
    },
  });
}

export async function setCatchAllDrop(cf: CfClient, zoneId: string): Promise<void> {
  await cf.request<unknown>("PUT", `/zones/${zoneId}/email/routing/rules/catch_all`, {
    body: {
      actions: [{ type: "drop" }],
      matchers: [{ type: "all" }],
      enabled: false,
    },
  });
}

export async function deleteRule(cf: CfClient, zoneId: string, id: string): Promise<void> {
  await cf.request<unknown>("DELETE", `/zones/${zoneId}/email/routing/rules/${id}`);
}
