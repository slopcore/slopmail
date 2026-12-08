export function slug(domain: string): string {
  return domain
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function resourceNames(domain: string): {
  worker: string;
  d1: string;
  r2: string;
  binding: string;
} {
  const s = slug(domain);
  return {
    worker: `slopmail-${s}`,
    d1: `slopmail-${s}`,
    r2: `slopmail-${s}`,
    binding: `I_${s.toUpperCase().replace(/-/g, "_")}`,
  };
}

const LABEL_RE = /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/;
const TLD_RE = /^(?:[a-z]{2,}|xn--[a-z0-9-]+)$/;

export function normaliseDomain(input: string): string | null {
  let value = input.trim().toLowerCase();
  if (!value) return null;

  value = value.replace(/^[a-z][a-z0-9+.-]*:\/\//, "");
  value = value.replace(/[/?#].*$/, "");
  value = value.replace(/\.+$/, "");

  if (!value || value.length > 253) return null;

  const labels = value.split(".");
  if (labels.length < 2) return null;

  for (const label of labels) {
    if (label.length === 0 || label.length > 63 || !LABEL_RE.test(label)) {
      return null;
    }
  }

  const tld = labels[labels.length - 1];
  if (!TLD_RE.test(tld)) return null;

  return value;
}
