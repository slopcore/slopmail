import type { Fetch } from "./cloudflare";
import { isVersion } from "./semver";

export const PACKAGE = "slopmail";
export const DEFAULT_REGISTRY = "https://registry.npmjs.org";

export class RegistryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RegistryError";
  }
}

export interface PublishedVersion {
  version: string;
  tarball: string;
  integrity: string;
}

function registryBase(registry: string | undefined): string {
  const r = (registry || DEFAULT_REGISTRY).replace(/\/+$/, "");
  if (!/^https?:\/\//.test(r)) throw new RegistryError("bad registry URL");
  return r;
}

/** `tag` is a dist-tag ("latest") or an exact version. */
export async function publishedVersion(fetchFn: Fetch, registry: string | undefined, tag: string): Promise<PublishedVersion> {
  const url = `${registryBase(registry)}/${PACKAGE}/${encodeURIComponent(tag)}`;
  let res: Response;
  try {
    res = await fetchFn(url, { headers: { Accept: "application/json" } });
  } catch (e) {
    throw new RegistryError(`npm registry unreachable: ${e instanceof Error ? e.message : String(e)}`);
  }
  if (!res.ok) throw new RegistryError(`npm registry returned ${res.status} for ${PACKAGE}@${tag}`);
  const body = (await res.json().catch(() => null)) as { version?: unknown; dist?: { tarball?: unknown; integrity?: unknown } } | null;
  const version = body?.version;
  const tarball = body?.dist?.tarball;
  const integrity = body?.dist?.integrity;
  if (!isVersion(version) || typeof tarball !== "string" || typeof integrity !== "string") {
    throw new RegistryError(`npm registry returned unexpected metadata for ${PACKAGE}@${tag}`);
  }
  return { version, tarball, integrity };
}

const MAX_TARBALL_BYTES = 25 * 1024 * 1024;

/** Downloads a tarball and checks it against the registry's sha512 integrity string (as npm does). */
export async function downloadVerified(fetchFn: Fetch, pv: PublishedVersion): Promise<Uint8Array<ArrayBuffer>> {
  if (!/^https:\/\//.test(pv.tarball) && !/^http:\/\/(localhost|127\.0\.0\.1)[:/]/.test(pv.tarball)) {
    throw new RegistryError("tarball URL is not https");
  }
  const sri = pv.integrity.split(/\s+/).find((s) => s.startsWith("sha512-"));
  if (!sri) throw new RegistryError("no sha512 integrity for the tarball");
  let res: Response;
  try {
    res = await fetchFn(pv.tarball);
  } catch (e) {
    throw new RegistryError(`tarball download failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  // npm lists a new version a few minutes before its tarball can be downloaded.
  if (res.status === 404) throw new RegistryError("npm is still publishing this release. Try again in a few minutes.");
  if (!res.ok) throw new RegistryError(`tarball download returned ${res.status}`);
  const declared = Number(res.headers.get("content-length") ?? 0);
  if (declared > MAX_TARBALL_BYTES) throw new RegistryError("tarball is too large");
  const bytes = new Uint8Array(await res.arrayBuffer());
  if (bytes.length > MAX_TARBALL_BYTES) throw new RegistryError("tarball is too large");
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-512", bytes));
  let bin = "";
  for (const b of digest) bin += String.fromCharCode(b);
  if (`sha512-${btoa(bin)}` !== sri) throw new RegistryError("tarball integrity check failed");
  return bytes;
}
