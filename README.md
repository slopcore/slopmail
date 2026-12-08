# slopmail

Self-hosted personal email on your own Cloudflare account.

```bash
npx slopmail example.com
```

See [packages/cli/README.md](packages/cli/README.md) for full documentation, requirements, costs, privacy notes, and removal instructions.

## Development

To run the web app locally, see [docs/local-dev.md](docs/local-dev.md).

## Packages

- [`packages/cli`](packages/cli) — `slopmail` CLI installer, upgrader, exporter, and uninstaller
- [`packages/worker`](packages/worker) — per-domain Cloudflare Worker (inbound Email Routing, HTTP API, WebAuthn, D1, R2)
- [`packages/web`](packages/web) — installable Vue PWA webmail client
- [`packages/scheduler`](packages/scheduler) — shared cron Worker for periodic housekeeping (such as 30-day trash purge)
