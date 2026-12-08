---
name: run-web
description: Use when asked to run, open, log in to or screenshot the slopmail web app locally. Opens exactly one browser window, already signed in.
---

# Run the web app locally

**Open one browser only.** Don't open the app with Claude in Chrome, chrome-devtools or `open`: those
can't complete the passkey step without the user, so logging in later means a second browser.
`login.mjs` (next to this file) opens one Chrome window with a virtual passkey and signs in. Nothing
is saved to the keychain. This applies to "open the app" as well as "log in".

1. If `pgrep -f run-web/login.mjs` finds a process, the signed-in window is already open. Use it and stop here.
2. Run `npm run dev` from the repo root in the background. If it's already running, reuse the latest
   enroll link from its output, or restart it if that link has been used.
3. Wait for the `http://localhost:5173/enroll#<token>` line, then from the repo root:

   ```sh
   nohup node .claude/skills/run-web/login.mjs "<enroll link>" <scratchpad>/inbox.png > <scratchpad>/login.log 2>&1 &
   ```

4. Wait for `SIGNED IN` (or an error) in the log, then look at the screenshot.

The passkey lasts only as long as that window. Once it's closed, restart `npm run dev` for a new enroll link.
See `docs/local-dev.md` for sample mail and what doesn't work locally.
