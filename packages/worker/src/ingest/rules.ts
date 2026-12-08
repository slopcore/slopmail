export type AddressAction = "inbox" | "tag" | "delete";
export interface AddressRule {
  localPart: string;
  action: AddressAction;
  tagId: string | null;
  skipInbox: boolean;
  reviewed: boolean;
}

export function normaliseLocal(envelopeTo: string): string {
  let s = envelopeTo.trim();
  if (s.startsWith("<") && s.endsWith(">")) s = s.slice(1, -1).trim();
  const at = s.lastIndexOf("@");
  return (at === -1 ? s : s.slice(0, at)).toLowerCase();
}

interface Row {
  local_part: string;
  action: AddressAction;
  tag_id: string | null;
  skip_inbox: number;
  reviewed: number;
}

export async function getOrCreateRule(
  db: D1Database,
  localPart: string,
  now: number,
): Promise<AddressRule & { created: boolean }> {
  const ins = await db
    .prepare("INSERT INTO addresses (local_part, first_seen) VALUES (?, ?) ON CONFLICT(local_part) DO NOTHING")
    .bind(localPart, now)
    .run();
  const row = await db
    .prepare("SELECT local_part, action, tag_id, skip_inbox, reviewed FROM addresses WHERE local_part = ?")
    .bind(localPart)
    .first<Row>();
  if (!row) throw new Error("address row missing after insert");
  return {
    localPart: row.local_part,
    action: row.action,
    tagId: row.tag_id,
    skipInbox: row.skip_inbox === 1,
    reviewed: row.reviewed === 1,
    created: ins.meta.changes === 1,
  };
}
