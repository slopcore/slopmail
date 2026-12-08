import { CfError, type CfClient } from "./client.js";

interface D1DatabaseRecord {
  uuid?: string;
  id?: string;
  name: string;
}

interface D1QueryResultItem<T> {
  results?: T[];
  success?: boolean;
}

interface R2ObjectItem {
  key: string;
  size: number;
}

const R2_DELETE_BATCH_SIZE = 1000;

export async function ensureD1(
  cf: CfClient,
  name: string,
): Promise<{ id: string; created: boolean }> {
  const existingList = await cf.paginate<D1DatabaseRecord>(
    `/accounts/${cf.accountId}/d1/database`,
    { name },
  );
  const existing = existingList.find((db) => db.name === name);
  if (existing) {
    return { id: existing.uuid ?? existing.id ?? "", created: false };
  }

  const created = await cf.request<D1DatabaseRecord>(
    "POST",
    `/accounts/${cf.accountId}/d1/database`,
    { body: { name } },
  );
  return { id: created.uuid ?? created.id ?? "", created: true };
}

export async function ensureR2(
  cf: CfClient,
  name: string,
): Promise<{ created: boolean }> {
  try {
    await cf.request<unknown>(
      "GET",
      `/accounts/${cf.accountId}/r2/buckets/${encodeURIComponent(name)}`,
    );
    return { created: false };
  } catch (err) {
    if (!(err instanceof CfError) || err.status !== 404) {
      throw err;
    }
  }

  await cf.request<unknown>("POST", `/accounts/${cf.accountId}/r2/buckets`, {
    body: { name },
  });
  return { created: true };
}

export async function d1Query<T>(
  cf: CfClient,
  dbId: string,
  sql: string,
  params?: (string | number | null)[],
): Promise<T[]> {
  const body = params !== undefined ? { sql, params } : { sql };
  const result = await cf.request<D1QueryResultItem<T>[]>(
    "POST",
    `/accounts/${cf.accountId}/d1/database/${encodeURIComponent(dbId)}/query`,
    { body },
  );
  return result[0]?.results ?? [];
}

export async function* r2List(
  cf: CfClient,
  bucket: string,
  prefix?: string,
): AsyncIterable<{ key: string; size: number }> {
  const query: Record<string, string | number> = { per_page: 1000 };
  if (prefix !== undefined) {
    query.prefix = prefix;
  }
  const objects = await cf.paginate<R2ObjectItem>(
    `/accounts/${cf.accountId}/r2/buckets/${encodeURIComponent(bucket)}/objects`,
    query,
    { cursorOnly: true },
  );
  for (const obj of objects) {
    yield { key: obj.key, size: obj.size };
  }
}

export async function r2Get(
  cf: CfClient,
  bucket: string,
  key: string,
): Promise<Uint8Array> {
  const encodedKey = key.split("/").map(encodeURIComponent).join("/");
  const res = await cf.request<Response>(
    "GET",
    `/accounts/${cf.accountId}/r2/buckets/${encodeURIComponent(bucket)}/objects/${encodedKey}`,
    { raw: true },
  );
  return new Uint8Array(await res.arrayBuffer());
}

export async function emptyR2(cf: CfClient, bucket: string): Promise<number> {
  const deletePath = `/accounts/${cf.accountId}/r2/buckets/${encodeURIComponent(bucket)}/objects`;
  let batch: string[] = [];
  let deleted = 0;

  for await (const obj of r2List(cf, bucket)) {
    batch.push(obj.key);
    if (batch.length === R2_DELETE_BATCH_SIZE) {
      await cf.request<unknown>("DELETE", deletePath, { body: batch });
      deleted += batch.length;
      batch = [];
    }
  }

  if (batch.length > 0) {
    await cf.request<unknown>("DELETE", deletePath, { body: batch });
    deleted += batch.length;
  }

  return deleted;
}

export async function deleteR2(cf: CfClient, bucket: string): Promise<void> {
  await cf.request<unknown>(
    "DELETE",
    `/accounts/${cf.accountId}/r2/buckets/${encodeURIComponent(bucket)}`,
  );
}

export async function deleteD1(cf: CfClient, id: string): Promise<void> {
  await cf.request<unknown>(
    "DELETE",
    `/accounts/${cf.accountId}/d1/database/${encodeURIComponent(id)}`,
  );
}
