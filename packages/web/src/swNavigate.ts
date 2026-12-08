/** Handles `{type:"navigate", url}` messages from the service worker (notification taps). */
export function handleSwMessage(router: { push(to: string): unknown }, data: unknown): void {
  if (!data || typeof data !== "object") return;
  const { type, url } = data as { type?: unknown; url?: unknown };
  if (type !== "navigate" || typeof url !== "string") return;
  if (!url.startsWith("/") || url.startsWith("//") || url.startsWith("/\\")) return;
  try {
    if (new URL(url, location.origin).origin !== location.origin) return;
  } catch {
    return;
  }
  void router.push(url);
}
