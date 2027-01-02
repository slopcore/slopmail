import { type RouteRecordRaw, createRouter, createWebHistory, type Router } from "vue-router";
import { ApiError } from "./api/client";
import { getMe } from "./session";
import MailboxView from "./views/MailboxView.vue";
import OutboxView from "./views/OutboxView.vue";
import AuthorizeView from "./views/AuthorizeView.vue";
import ComposeView from "./views/ComposeView.vue";
import EnrollView from "./views/EnrollView.vue";
import LoginView from "./views/LoginView.vue";
import SearchView from "./views/SearchView.vue";
import SettingsView from "./views/SettingsView.vue";
import ThreadView from "./views/ThreadView.vue";

export const routes: RouteRecordRaw[] = [
  { path: "/login", component: LoginView, meta: { public: true } },
  { path: "/enroll", component: EnrollView, meta: { public: true } },
  // An agent asking for access: needs a session, but not the app around it.
  { path: "/authorize", component: AuthorizeView, meta: { bare: true } },
  { path: "/", redirect: "/view/inbox" },
  {
    path: "/view/:view",
    component: MailboxView,
    // Nested so the list stays visible beside the reader on desktop.
    children: [
      { path: "thread/:id", components: { reader: ThreadView } },
      { path: "message/:id", components: { reader: ThreadView } },
    ],
  },
  // Deep link (push notifications): full-width reader with a back link.
  { path: "/thread/:id", component: ThreadView },
  { path: "/message/:id", component: ThreadView },
  { path: "/search", component: SearchView },
  { path: "/compose", component: ComposeView },
  { path: "/outbox", component: OutboxView },
  // Addresses and Tags used to be their own pages: old links and bookmarks land on their settings tabs.
  { path: "/addresses", redirect: { path: "/settings", hash: "#addresses" } },
  { path: "/tags", redirect: { path: "/settings", hash: "#tags" } },
  { path: "/settings", component: SettingsView },
];

/** Calls me() once per app load (cached in session.ts); a 401 sends the user to /login?next=. */
export function installGuard(router: Router): void {
  router.beforeEach(async (to) => {
    if (to.meta.public) return true;
    try {
      await getMe();
      return true;
    } catch (e) {
      if (e instanceof ApiError && e.status === 401) return { path: "/login", query: { next: to.fullPath } };
      return true; // offline or server error: let the view show its own error state
    }
  });
}

export function createAppRouter(history = createWebHistory()): Router {
  const router = createRouter({ history, routes });
  installGuard(router);
  // The installed iOS app (only iOS sets `standalone`) slides the whole screen when swiped from either edge
  // if there is history to move through. Replacing instead of pushing leaves none.
  if ((navigator as { standalone?: boolean }).standalone === true) router.push = (to) => router.replace(to);
  return router;
}
