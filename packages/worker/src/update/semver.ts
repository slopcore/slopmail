const RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;

export function isVersion(v: unknown): v is string {
  return typeof v === "string" && RE.test(v.trim());
}

/** Semver order; prerelease tags compare as plain strings, which is enough for our own tags. Throws on junk. */
export function compareVersions(a: string, b: string): -1 | 0 | 1 {
  const pa = RE.exec(a.trim());
  const pb = RE.exec(b.trim());
  if (!pa || !pb) throw new Error(`invalid version: ${!pa ? a : b}`);
  for (let i = 1; i <= 3; i++) {
    const x = Number(pa[i]);
    const y = Number(pb[i]);
    if (x !== y) return x < y ? -1 : 1;
  }
  const ra = pa[4] ?? null;
  const rb = pb[4] ?? null;
  if (ra === rb) return 0;
  if (ra === null) return 1;
  if (rb === null) return -1;
  return ra < rb ? -1 : 1;
}

/** True when `candidate` is a valid version strictly newer than `current` (junk on either side: false). */
export function isNewer(candidate: string | null | undefined, current: string): boolean {
  if (!isVersion(candidate) || !isVersion(current)) return false;
  return compareVersions(candidate, current) > 0;
}
