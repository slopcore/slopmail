import { createApp } from "vue";
import App from "./App.vue";
import { onUnauthorized } from "./api/client";
import { createAppRouter } from "./router";
import { clearSession } from "./session";
import { handleSwMessage, watchPendingTaps } from "./swNavigate";
import { initTheme } from "./theme";
import "./styles/tokens.css";
import "./styles/base.css";

const router = createAppRouter();

// A 401 anywhere clears client state and routes to /login?next=<current path>.
onUnauthorized(() => {
  clearSession();
  const cur = router.currentRoute.value;
  if (cur.meta.public) return;
  void router.replace({ path: "/login", query: { next: cur.fullPath } });
});

// Before the first render, so a chosen light/dark theme doesn't flash the system one.
initTheme();
createApp(App).use(router).mount("#app");

// Live sync (counts, badge, title, WebSocket) is started/stopped by AppShell.vue so it only runs on authenticated routes.

// Notification taps arrive here so the router (and its leave guard) handles them, not a page reload.
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", (e) => handleSwMessage(router, e.data));
  watchPendingTaps(router);
}

if ("serviceWorker" in navigator && import.meta.env.PROD) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("/sw.js", { scope: "/" }).catch(() => {});
  });
}
