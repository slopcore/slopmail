import { parseSpfSnapshot } from "./install.js";
import { CfError } from "../cf/client.js";
import { disableRouting, listRules, setCatchAllDrop } from "../cf/email.js";
import { deleteD1, deleteR2, emptyR2, r2List } from "../cf/storage.js";
import {
  deleteWorker,
  detachDomain,
  listDomainsFor,
  listInstalls,
  type Install,
} from "../cf/workers.js";
import { createDns, deleteDns, findZone, listDns } from "../cf/zones.js";
import { ResendClient } from "../resend.js";
import { schedulerConfig, type WranglerCtx } from "../wrangler.js";
import { defaultExportDir, exportInstall, formatBytes } from "./export.js";
import type { Deps } from "./install.js";
import { sanitizeError, withSpinner } from "./shared.js";
import { revokeUpdateTokens } from "./webUpdates.js";
import { revokeDnsTokens } from "./dnsFixes.js";

const SCHEDULER_WORKER = "slopmail-scheduler";

interface MxSnapshotEntry {
  content: string;
  priority: number;
}

function parseMxSnapshot(raw: string | undefined): MxSnapshotEntry[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (r): r is { content: string; priority?: number } =>
          Boolean(r) &&
          typeof r === "object" &&
          typeof (r as { content?: unknown }).content === "string" &&
          (r as { content: string }).content.length > 0,
      )
      .map((r) => ({
        content: r.content,
        priority: typeof r.priority === "number" ? r.priority : 10,
      }));
  } catch {
    return [];
  }
}

export async function removeInstall(
  deps: Deps,
  install: Install,
): Promise<"removed" | "cancelled"> {
  const sensitive: string[] = [deps.token];

  try {
    // 1. Inspect R2 and show what will be deleted.
    let r2Objects = 0;
    let r2Bytes = 0;
    try {
      for await (const obj of r2List(deps.cf, install.r2Bucket)) {
        r2Objects += 1;
        r2Bytes += obj.size;
      }
    } catch (err) {
      if (!(err instanceof CfError && err.status === 404)) {
        throw err;
      }
    }

    const summaryLines = [
      `Worker: ${install.worker}`,
      `D1 database: ${install.d1Id || "(none)"}`,
      `R2 bucket: ${install.r2Bucket} (${r2Objects} objects, ~${formatBytes(r2Bytes)})`,
      `Custom domain: ${install.hostname || "(none)"}`,
      `Catch-all Email Routing rule for ${install.domain}`,
    ];
    deps.ui.note(summaryLines.join("\n"), `Resources to delete for ${install.domain}`);

    // 2. Offer to export first (default yes).
    const wantExport = await deps.ui.confirm("Export your mail before removing?", true);
    if (deps.ui.cancelled(wantExport)) {
      return "cancelled";
    }
    if (wantExport) {
      const fallbackDir = defaultExportDir(install.domain, deps.now());
      const chosenDir = await deps.ui.text("Export directory:", { initial: fallbackDir });
      if (deps.ui.cancelled(chosenDir)) {
        return "cancelled";
      }
      await exportInstall(deps, install, chosenDir.trim() || fallbackDir);
    }

    // 3. Require typing the domain exactly.
    const typed = await deps.ui.text(
      `Type "${install.domain}" to confirm permanent deletion:`,
    );
    if (deps.ui.cancelled(typed) || typed !== install.domain) {
      deps.ui.note("Removal cancelled — nothing was changed.", "Cancelled");
      return "cancelled";
    }

    // 4. Detach routing.
    const zone = await findZone(deps.cf, install.domain);
    const restoredIds = new Set<string>();

    if (zone) {
      await setCatchAllDrop(deps.cf, zone.id);
      const otherRules = await listRules(deps.cf, zone.id);

      if (otherRules.length === 0) {
        await disableRouting(deps.cf, zone.id);

        const mxSnapshot = parseMxSnapshot(install.vars.MX_SNAPSHOT);
        const spfSnapshot = parseSpfSnapshot(install.vars.SPF_SNAPSHOT);
        if (mxSnapshot.length > 0 || spfSnapshot.length > 0) {
          const saved: string[] = mxSnapshot.map((r) => `- MX ${r.content} (priority ${r.priority})`);
          for (const spf of spfSnapshot) saved.push(`- SPF ${spf}`);
          deps.ui.note(
            `Slopmail saved your previous mail DNS records before install:\n${saved.join("\n")}\n\nOnly restore them if that mail provider is still configured to accept mail for ${install.domain}.`,
            "Previous mail records",
          );
          const restoreMx = await deps.ui.confirm(
            `Restore the ${mxSnapshot.length + spfSnapshot.length} previous mail record(s) for ${install.domain}?`,
            false,
          );
          if (!deps.ui.cancelled(restoreMx) && restoreMx) {
            for (const rec of mxSnapshot) {
              const created = await createDns(deps.cf, zone.id, {
                type: "MX",
                name: install.domain,
                content: rec.content,
                priority: rec.priority,
                comment: "slopmail",
              });
              restoredIds.add(created.id);
            }
            for (const spf of spfSnapshot) {
              const created = await createDns(deps.cf, zone.id, {
                type: "TXT",
                name: install.domain,
                content: spf,
                comment: "slopmail",
              });
              restoredIds.add(created.id);
            }
          }
        }
      } else {
        deps.ui.note(
          `Email Routing was kept enabled on ${install.domain} because ${otherRules.length} other routing rule(s) still exist. Only the catch-all rule was disabled.`,
          "Email Routing kept enabled",
        );
      }
    }

    // 5. Delete resources: detachDomain, deleteWorker, emptyR2 -> deleteR2, deleteD1.
    await withSpinner(
      deps.ui,
      `Deleting Cloudflare resources for ${install.domain}…`,
      `Deleted Cloudflare resources for ${install.domain}`,
      async () => {
        const domains = await listDomainsFor(deps.cf, install.worker);
        for (const d of domains) {
          await detachDomain(deps.cf, d.id);
        }

        await deleteWorker(deps.cf, install.worker);
        await revokeUpdateTokens(deps.cf, install.domain);
        await revokeDnsTokens(deps.cf, install.domain);
        await emptyR2(deps.cf, install.r2Bucket);
        await deleteR2(deps.cf, install.r2Bucket);

        if (install.d1Id) {
          await deleteD1(deps.cf, install.d1Id);
        }
      },
    );

    // 6. Optional Resend cleanup (default no).
    if (install.hasResendKey) {
      const cleanupResend = await deps.ui.confirm(
        `Delete ${install.domain} from Resend and remove Slopmail DNS records?`,
        false,
      );
      if (!deps.ui.cancelled(cleanupResend) && cleanupResend) {
        const resendKey = await deps.ui.password(
          "Resend full-access API key (leave blank to skip Resend API deletion):",
        );
        if (!deps.ui.cancelled(resendKey)) {
          const trimmedKey = resendKey.trim();
          if (trimmedKey.length > 0) {
            sensitive.push(trimmedKey);
            const resend = (deps.resend ?? ((k: string) => new ResendClient(k)))(trimmedKey);
            const resendDomains = await resend.listDomains();
            const match = resendDomains.find(
              (d) => d.name.toLowerCase() === install.domain.toLowerCase(),
            );
            if (match) {
              await resend.deleteDomain(match.id);
            }
          }

          if (zone) {
            const dnsRecords = await listDns(deps.cf, zone.id);
            for (const rec of dnsRecords) {
              if (rec.comment === "slopmail" && !restoredIds.has(rec.id)) {
                await deleteDns(deps.cf, zone.id, rec.id);
              }
            }
          }
        }
      }
    }

    // 7. Scheduler: redeploy with remaining installs, or delete slopmail-scheduler if none remain.
    const remaining = (await listInstalls(deps.cf)).filter((i) => i.worker !== install.worker);
    if (remaining.length === 0) {
      await withSpinner(
        deps.ui,
        "Removing scheduler…",
        "Scheduler removed",
        async () => {
          try {
            await deleteWorker(deps.cf, SCHEDULER_WORKER);
          } catch (err) {
            if (!(err instanceof CfError && err.status === 404)) {
              throw err;
            }
          }
        },
      );
    } else {
      const wranglerCtx: WranglerCtx = {
        token: deps.token,
        accountId: deps.cf.accountId,
      };
      await withSpinner(
        deps.ui,
        "Updating scheduler…",
        "Scheduler updated",
        () =>
          deps.wrangler.deployScheduler(
            wranglerCtx,
            schedulerConfig(remaining, deps.payloadDir),
          ),
      );
    }

    deps.ui.note(`Removed ${install.domain}.`, "Removed");
    return "removed";
  } catch (err) {
    throw sanitizeError(err, sensitive);
  }
}
