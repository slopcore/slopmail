/* slopmail service worker: plain JS, no imports. */
const VERSION = "__SW_VERSION__"; // replaced at build time by the sw-assets Vite plugin
const CACHE = "slopmail-shell-" + VERSION;
// Where a notification tap leaves its destination for the page. Keep both names in step with src/swNavigate.ts.
const NAV_CACHE = "slopmail-nav";
const NAV_KEY = "/__pending-navigation";

function cacheable(res, allowHtml) {
  if (!res || res.status !== 200 || res.redirected) return false;
  if (res.headers.has("Set-Cookie")) return false;
  const ct = (res.headers.get && res.headers.get("content-type")) || "";
  return allowHtml || !/text\/html/i.test(ct);
}

async function precache(cache, url) {
  try {
    const res = await fetch(url, { cache: "reload" });
    if (cacheable(res, url === "/")) await cache.put(url, res.clone());
  } catch {
    // best effort
  }
}

self.addEventListener("install", (event) => {
  event.waitUntil(
    (async () => {
      try {
        const cache = await caches.open(CACHE);
        let urls = [];
        try {
          const res = await fetch("/sw-assets.json", { cache: "no-store" });
          if (res.ok) urls = (await res.json()).urls || [];
        } catch {
          // dev or offline: minimal shell only
        }
        await Promise.all([...new Set(["/", "/boot.js", "/manifest.webmanifest", "/logo.svg", ...urls])].map((u) => precache(cache, u)));
      } catch {
        // cache failures must never block installation (push depends on it)
      }
      if (self.skipWaiting) self.skipWaiting();
    })(),
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      try {
        await Promise.all(keys.filter((k) => k !== CACHE && k !== NAV_CACHE).map((k) => caches.delete(k)));
      } catch {
        // never block activation
      }
      if (self.clients && self.clients.claim) await self.clients.claim();
    })(),
  );
});

self.addEventListener("fetch", (event) => {
  const req = event.request;
  if (req.method !== "GET") return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/")) return; // never cached, passed through

  if (req.mode === "navigate") {
    event.respondWith(
      (async () => {
        try {
          return await fetch(req);
        } catch {
          const cached = await caches.match("/");
          return cached || Response.error();
        }
      })(),
    );
    return;
  }

  if (url.pathname.startsWith("/assets/")) {
    event.respondWith(
      (async () => {
        const hit = await caches.match(req);
        if (hit) return hit;
        const res = await fetch(req);
        if (cacheable(res, false)) {
          const cache = await caches.open(CACHE);
          await cache.put(req, res.clone());
        }
        return res;
      })(),
    );
    return;
  }

  // Everything else (logo, icons, manifest): the network, or the precached copy when offline.
  event.respondWith(
    (async () => {
      try {
        return await fetch(req);
      } catch {
        return (await caches.match(req)) || Response.error();
      }
    })(),
  );
});

/** { items, unread, threading }; unread is null when unknown (offline, signed out, older Worker). */
async function latest() {
  try {
    const res = await fetch("/api/notifications/latest", { credentials: "include" });
    if (!res.ok) return { items: [], unread: null, threading: true };
    const body = await res.json();
    return {
      items: Array.isArray(body.items) ? body.items : [],
      unread: typeof body.unread === "number" ? body.unread : null,
      threading: typeof body.threading === "boolean" ? body.threading : true,
    };
  } catch {
    return { items: [], unread: null, threading: true };
  }
}

/** App icon badge (Badging API: Chrome/Edge desktop, Safari web apps, iOS 16.4+ Home Screen apps). */
async function setBadge(n) {
  const nav = self.navigator;
  if (!nav || typeof nav.setAppBadge !== "function") return;
  try {
    if (n > 0) await nav.setAppBadge(n);
    else if (typeof nav.clearAppBadge === "function") await nav.clearAppBadge();
    else await nav.setAppBadge(0);
  } catch {
    // no permission or not installed
  }
}

// Monochrome status-bar icon for Android (otherwise Chrome shows its own).
const BADGE_ICON = "/icons/badge-96.png";

async function notify(title, options) {
  try {
    await self.registration.showNotification(title, options);
    return true;
  } catch {
    return false;
  }
}

async function showLatest() {
  const got = await latest();
  if (got.unread !== null) await setBadge(got.unread);
  const items = got.items.slice(0, 3);
  let shown = 0;
  for (const it of items) {
    const url = got.threading
      ? (it.threadId ? "/thread/" + encodeURIComponent(it.threadId) : "/")
      : (it.id ? "/message/" + encodeURIComponent(it.id) : "/");
    const tag = got.threading ? (it.threadId || it.id) : it.id;
    const ok = await notify(it.fromName || it.fromAddr || "New mail", {
      body: it.subject || "",
      tag,
      icon: "/icons/icon-192.png",
      badge: BADGE_ICON,
      data: { url },
    });
    if (ok) shown++;
  }
  if (shown === 0) await notify("New mail", { tag: "new-mail", icon: "/icons/icon-192.png", badge: BADGE_ICON, data: { url: "/" } });
}

self.addEventListener("push", (event) => {
  event.waitUntil(showLatest());
});

function safeUrl(u) {
  return typeof u === "string" && u.startsWith("/") && !u.startsWith("//") && !u.startsWith("/\\") ? u : "/";
}

/** Best effort, and never holds up opening the app for long. */
async function rememberTap(tap) {
  const save = (async () => {
    try {
      const cache = await caches.open(NAV_CACHE);
      await cache.put(NAV_KEY, new Response(JSON.stringify(tap)));
    } catch {
      // storage unavailable: the message or openWindow still carries the url
    }
  })();
  await Promise.race([save, new Promise((resolve) => setTimeout(resolve, 500))]);
}

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = safeUrl(event.notification.data && event.notification.data.url);
  event.waitUntil(
    (async () => {
      // iOS can ignore the url given to openWindow (WebKit bug 263687) and can lose messages to an app it is still
      // waking or starting (252544), so the page also looks here when it starts or comes back into view.
      const at = Date.now();
      await rememberTap({ url, at });
      try {
        const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
        for (const c of all) {
          if ("focus" in c) {
            await c.focus();
            // Not client.navigate(): that reloads the page, bypassing the router's leave guard and losing a draft.
            c.postMessage({ type: "navigate", url, at });
            return;
          }
        }
      } catch {
        // fall through to openWindow
      }
      await self.clients.openWindow(url);
    })(),
  );
});

/* Outbox: mail sent while offline waits in IndexedDB (src/mail/outbox.ts) and goes out when the connection returns.
   A Background Sync event (Chromium) flushes it here, so it goes even with the app closed. Keep the names, the entry
   shape and the error handling in step with src/mail/outbox.ts. */
const OUTBOX_DB = "slopmail";
const OUTBOX_STORE = "outbox";
const OUTBOX_LOCK = "slopmail-outbox";
const OUTBOX_SYNC = "slopmail-outbox";

function idbReq(r) {
  return new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}

async function outboxDb() {
  const open = self.indexedDB.open(OUTBOX_DB, 1);
  open.onupgradeneeded = () => {
    if (!open.result.objectStoreNames.contains(OUTBOX_STORE)) open.result.createObjectStore(OUTBOX_STORE, { keyPath: "clientId" });
  };
  return idbReq(open);
}

function outboxOp(db, mode, fn) {
  return idbReq(fn(db.transaction(OUTBOX_STORE, mode).objectStore(OUTBOX_STORE)));
}

const outboxRefusal = {
  400: "Rejected as invalid. Check the addresses and attachments (an attachment uploaded over a day ago has expired).",
  404: "The message you're replying to no longer exists.",
  409: "Sending isn't set up for this domain.",
  413: "The message is too large to send.",
};

/** "sent", "stop" (offline or signed out: try later) or "next". */
async function outboxSendOne(db, e) {
  let status = 0;
  try {
    while (e.files.length) {
      const f = e.files[0];
      const res = await fetch("/api/uploads", {
        method: "PUT",
        credentials: "same-origin",
        headers: { "X-Slopmail": "1", "X-Filename": encodeURIComponent(f.name), "Content-Type": f.type || "application/octet-stream" },
        body: f.blob,
      });
      if (!res.ok) {
        status = res.status;
        throw new Error("upload");
      }
      const r = await res.json();
      e.draft.uploads.push({ id: r.id, filename: r.filename, size: r.size });
      e.files.shift();
      await outboxOp(db, "readwrite", (s) => s.put(e));
    }
    const d = e.draft;
    const body = {
      fromLocal: d.fromLocal,
      to: d.to,
      cc: d.cc,
      bcc: d.bcc,
      subject: d.subject,
      text: d.text,
      uploadIds: d.uploads.map((u) => u.id),
      clientId: e.clientId,
    };
    if (d.fromName) body.fromName = d.fromName;
    if (d.replyToMessageId) body.replyToMessageId = d.replyToMessageId;
    const res = await fetch("/api/send", {
      method: "POST",
      credentials: "same-origin",
      headers: { "X-Slopmail": "1", "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
    if (!res.ok) {
      status = res.status;
      throw new Error("send");
    }
    await outboxOp(db, "readwrite", (s) => s.delete(e.clientId));
    return "sent";
  } catch {
    if (status === 0 || status === 401) return "stop";
    if (status >= 500 || status === 429) {
      e.attempts++;
      e.nextAt = Date.now() + Math.min(3600000, 30000 * 2 ** Math.max(0, e.attempts - 1));
      e.error = "The server couldn't send it. It will try again.";
    } else {
      e.state = "failed";
      e.error = outboxRefusal[status] || "Sending failed (" + status + ").";
    }
    await outboxOp(db, "readwrite", (s) => s.put(e));
    return "next";
  }
}

/** Rejects when it stopped early (offline), so Background Sync tries again later. */
async function flushOutbox() {
  const db = await outboxDb();
  const now = Date.now();
  const all = await outboxOp(db, "readonly", (s) => s.getAll());
  const due = all.filter((e) => e.state === "queued" && e.nextAt <= now).sort((a, b) => a.createdAt - b.createdAt);
  let sent = 0;
  let stopped = false;
  for (const e of due) {
    const step = await outboxSendOne(db, e);
    if (step === "sent") sent++;
    if (step === "stop") {
      stopped = true;
      break;
    }
  }
  try {
    const all = await self.clients.matchAll({ type: "window" });
    for (const c of all) c.postMessage({ type: "outbox-changed" });
  } catch {
    // no open windows
  }
  if (sent > 0) await notify(sent === 1 ? "Message sent" : sent + " messages sent", { body: "From your Outbox", tag: "outbox", icon: "/icons/icon-192.png", badge: BADGE_ICON, data: { url: "/view/sent" } });
  if (stopped) throw new Error("outbox: offline");
}

async function syncOutbox() {
  const locks = self.navigator && self.navigator.locks;
  // ifAvailable: if an open tab is already flushing, leave it to the tab.
  if (locks) return locks.request(OUTBOX_LOCK, { ifAvailable: true }, (l) => (l ? flushOutbox() : undefined));
  return flushOutbox();
}

self.addEventListener("sync", (event) => {
  if (event.tag === OUTBOX_SYNC) event.waitUntil(syncOutbox());
});
