/**
 * The unread inbox count drawn onto the tab icon. Installed apps use the Badging API instead (push/badge.ts);
 * this is for ordinary tabs. Where a browser ignores favicon changes, the count in the tab title still shows.
 */

const SIZE = 64;
// Icon artwork, not UI: a favicon doesn't follow the page theme, so these are fixed.
const BADGE = "#b5179e";
const BADGE_TEXT = "#ffffff";

const links = () => Array.from(document.querySelectorAll<HTMLLinkElement>('link[rel="icon"]'));

let base: Promise<HTMLImageElement> | null = null;
function baseIcon(): Promise<HTMLImageElement> {
  base ??= new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => {
      base = null; // try again next time
      reject(new Error("favicon failed to load"));
    };
    img.src = "/favicon.svg";
  });
  return base;
}

function show(href: string | null): void {
  for (const link of links()) {
    link.dataset.href ??= link.getAttribute("href") ?? "";
    link.dataset.type ??= link.type;
    link.type = href ? "image/png" : link.dataset.type;
    link.setAttribute("href", href ?? link.dataset.href);
  }
}

let latest = 0;

export async function setFaviconCount(unread: number): Promise<void> {
  if (typeof document === "undefined") return;
  const mine = ++latest;
  if (unread <= 0) return show(null);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = SIZE;
  const ctx = canvas.getContext("2d");
  if (!ctx) return;
  try {
    const img = await baseIcon();
    if (mine !== latest) return; // a newer count arrived while loading
    ctx.drawImage(img, 0, 0, SIZE, SIZE);
    const text = unread > 99 ? "99+" : String(unread);
    // Big enough to read at 16px: the badge takes the lower part of the icon.
    ctx.font = `bold ${text.length > 2 ? 28 : 36}px sans-serif`;
    const width = Math.min(SIZE, Math.max(40, ctx.measureText(text).width + 10));
    ctx.fillStyle = BADGE;
    ctx.fillRect(SIZE - width, SIZE - 40, width, 40);
    ctx.fillStyle = BADGE_TEXT;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(text, SIZE - width / 2, SIZE - 18);
    show(canvas.toDataURL("image/png"));
  } catch {
    // keep the plain icon
  }
}
