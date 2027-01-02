# Testing the web app locally

Runs the whole app on your machine. No Cloudflare account is needed, and nothing touches a real install.

```sh
npm ci
npm run dev
```

When it's ready it prints a link like `http://localhost:5173/enroll#<token>`. Open it and choose
**Create passkey**. After that, `http://localhost:5173` signs you in with that passkey. Ctrl+C stops everything.

- **Web changes** (`packages/web/src`) reload instantly.
- **Worker changes** (`packages/worker/src`) are picked up by `wrangler dev`. Restart after adding a migration.
- **Start over** with `npm run dev -- --reset` (empty database, fresh sample mail).

## What's running

| URL | What |
|---|---|
| `http://localhost:5173` | Vite dev server. Use this one. It proxies `/api` (and the live-update WebSocket) to the Worker. |
| `http://localhost:8787` | `wrangler dev`: the Worker with local D1, R2 and Durable Objects. |

Data lives in `packages/worker/.wrangler/state` and survives restarts. The e2e tests use their own database.

Use `localhost`, not `127.0.0.1`: passkeys are tied to the name `localhost`. Chrome is the safest choice.
To avoid saving a test passkey in your keychain, open DevTools → More tools → WebAuthn, enable the virtual
authenticator environment and add an authenticator (ctap2, internal, resident key and user verification on)
before clicking **Create passkey**. It only lasts while DevTools is open, so run `npm run dev` again for a new
enroll link when you need one.

## Sending yourself mail

A new database starts with two messages: a plain one and a deliberately hostile HTML one. Deliver more to
any address at `example.test` while `npm run dev` is running:

```sh
curl 'http://localhost:8787/cdn-cgi/local/email?from=sam%40example.com&to=me%40example.test' \
  --data-binary @- <<MAIL
From: Sam <sam@example.com>
To: me@example.test
Subject: Test $(date +%T)
Message-ID: <$(date +%s)-$RANDOM@example.com>

Hello from your terminal.
MAIL
```

Change the `to=` address (and `To:`) to try the new-address banner. To replay a real message, save it as a
`.eml` file and use `--data-binary @message.eml`.

## What doesn't work locally

- **Sending** is off (no Resend key), so compose says it isn't set up.
- **Push notifications:** the dev VAPID keys are placeholders.
- **Spam checking** is off (no Workers AI binding).
- **Service worker, offline and CSP headers:** the Vite server has none of these. To check them, run
  `npm run build -w packages/web` and use `http://localhost:8787` (it serves that build, and picks up
  rebuilds while running). You stay signed in across both ports. Afterwards, unregister the service worker for
  `localhost:8787` (DevTools → Application → Service workers) so it doesn't serve stale files.

## Automated tests

```sh
npm test -w packages/web          # unit tests
npm run typecheck -w packages/web
npm run test:layout -w packages/web # layout in a real browser, e.g. the mail buttons staying in view (mocked API)
npm run e2e -w packages/web       # Playwright against its own wrangler dev; stop `npm run dev` first
```

The e2e tests need Chromium once: `npx playwright install chromium`.
