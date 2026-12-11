/* slopmail boot guard: plain JS, loaded before the app bundle (the CSP allows no inline scripts).
   Right after an update, a request can still reach the old release, which answers a file it doesn't have
   with index.html; the browser refuses that as a script or stylesheet, leaving a blank page or one without
   CSS. When one of the app's own files fails to load, reload after a short wait, a few times at most. */
(function () {
  var KEY = "slopmail.boot.retries";
  var DELAYS = [1000, 3000, 10000];
  var failed = false;

  function retry() {
    if (failed) return;
    failed = true;
    var n = 0;
    try {
      n = Number(sessionStorage.getItem(KEY)) || 0;
      if (n >= DELAYS.length) return; // give up: a reload by hand still works, and it can't loop
      sessionStorage.setItem(KEY, String(n + 1));
    } catch (e) {
      return; // can't count the tries, so don't risk a loop
    }
    setTimeout(function () {
      location.reload();
    }, DELAYS[n]);
  }

  // Capture phase: load errors on <script> and <link> don't bubble.
  window.addEventListener(
    "error",
    function (e) {
      var t = e.target;
      if (!t || (t.tagName !== "SCRIPT" && t.tagName !== "LINK")) return;
      if (t.tagName === "LINK" && !/(^|\s)(stylesheet|modulepreload)(\s|$)/i.test(t.rel || "")) return;
      var url = t.src || t.href || "";
      if (url.indexOf(location.origin + "/assets/") === 0) retry();
    },
    true,
  );

  // A lazily loaded page (route chunk) that no longer exists on the server.
  window.addEventListener("vite:preloadError", function (e) {
    if (e.preventDefault) e.preventDefault();
    retry();
  });

  // Loaded cleanly: the next failure starts counting again.
  window.addEventListener("load", function () {
    if (failed) return;
    try {
      sessionStorage.removeItem(KEY);
    } catch (e) {
      // nothing to clear
    }
  });
})();
