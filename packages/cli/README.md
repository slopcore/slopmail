# slopmail

Self-hosted personal email on your own Cloudflare account, installed and managed with a single command.

slopmail deploys a Cloudflare Worker, D1 database, R2 bucket, and installable PWA webmail client for any domain you host on Cloudflare DNS. Sign-in uses WebAuthn passkeys, inbound mail arrives via Cloudflare Email Routing, and optional outbound mail sends through Resend. Mail from unknown senders is checked for spam with Cloudflare Workers AI (Clef); you can turn this off in Settings → Spam.

## Requirements

- **Node.js 20 or later** (`node >= 20`)
- **A Cloudflare account** with at least one domain (zone) managed on Cloudflare DNS
- **A Cloudflare API token** (the CLI prints a pre-filled token creation link with the exact required permissions if `CLOUDFLARE_API_TOKEN` is not set)
- **Optional: a [Resend](https://resend.com) API key** if you want to send outbound email (you can run receive-only without Resend)

## Usage

Install or manage slopmail for a domain:

```bash
npx slopmail example.com
```

Or open the interactive menu to view all installed domains, install a new one, upgrade, export, enrol a passkey, or remove an install:

```bash
npx slopmail
```

You can pass your Cloudflare API token via the environment to skip the token prompt:

```bash
CLOUDFLARE_API_TOKEN=... npx slopmail example.com
```

Options:

- `-v, --version` — Show CLI version
- `-h, --help` — Show help

## What gets created

For each domain (with slug `<slug>`, e.g. `example-com` for `example.com`), slopmail creates the following resources inside your Cloudflare account:

- **Worker:** `slopmail-<slug>` — handles inbound email, API requests, WebAuthn auth, push notifications, and serves the webmail PWA
- **D1 database:** `slopmail-<slug>` — stores message metadata, threads, labels, and passkey credentials
- **R2 bucket:** `slopmail-<slug>` — stores raw MIME messages and attachments
- **Custom domain:** `mail.<domain>` (configurable during setup) attached to the Worker
- **Cloudflare Email Routing:** enables Email Routing on the zone and configures the catch-all rule to deliver to `slopmail-<slug>` (see "Existing mail setup" below)
- **Shared scheduler Worker:** `slopmail-scheduler` — a single cron Worker shared across your slopmail installs for periodic housekeeping (such as 30-day trash purge)
- **Optional Resend domain & DNS records:** if you enable outbound email, adds the domain in Resend and creates the required SPF/MX (on the bounce subdomain) and DKIM DNS records on your zone

### Existing mail setup

Before changing anything, install looks (read-only) for third-party MX records on the apex, specific Email Routing rules, a catch-all that delivers somewhere, and a conflicting apex SPF record. Records on subdomains (such as `send.<domain>` from Resend) are ignored. If any are found, they are listed and you choose one of:

- **Quit** (default): nothing is changed.
- **Replace with slopmail**: the third-party MX records, the conflicting SPF record and all specific rules are deleted, and the catch-all is pointed at slopmail. There is no option to keep only some of it.

The deleted MX and SPF records are saved with the install and can be restored on removal; forwarding rules cannot.

After deployment, the CLI prints a one-time passkey enrolment link to sign in to your new mailbox.

## Costs and free tiers

slopmail is designed to run comfortably on free tiers for personal use:

- **Cloudflare Email Routing:** free
- **Cloudflare Workers:** free tier includes 100,000 requests/day (Workers Paid is $5/month if you need higher limits)
- **Cloudflare D1:** free tier includes 5 GB storage, 5 million row reads/day, and 100,000 row writes/day
- **Cloudflare R2:** free tier includes 10 GB storage/month, 1 million Class A operations/month, and 10 million Class B operations/month (R2 requires a payment method on file with Cloudflare)
- **Resend (optional, for sending):** free tier includes 3,000 emails/month (100/day) and up to 3 domains

## Privacy notes

- **Your data stays in your Cloudflare account.** Messages, attachments, metadata, and passkey credentials live only in your own D1 database and R2 bucket.
- **No telemetry or hosted control plane.** The CLI talks directly to the Cloudflare API (and the Resend API if you opt in to outbound email).
- **Credentials are not stored on disk.** Your Cloudflare and Resend API tokens are kept in memory for the duration of the CLI session and scrubbed from error messages. If you turn on updates from the web app (below), a separate token limited to Workers Scripts · Edit is stored as a secret in your Worker.
- **Passkey authentication.** Mailbox access uses WebAuthn passkeys with no passwords to leak.

## AI agents

Claude and other agents that support remote MCP servers can read, organize and send your mail. In the web app, open **Settings → Agents**, copy the address (`https://<your mail host>/mcp`) and add it in the agent as a custom connector. The agent sends you to slopmail, where you tick what it may do and approve it with your passkey. Disconnect it on the same page at any time; an agent unused for 90 days is disconnected by itself.

- **What it can do:** read and search mail, mark it read, tag, archive, mark as spam, move to trash, and send plain-text mail. It can't empty the trash, see attachments' contents, or reach your passkeys, sessions or other settings.
- **Where your mail goes:** whatever an agent reads is sent to the company that runs it, under its own privacy terms.
- **Be careful with sending:** an email can contain text written to trick an agent. slopmail tells agents to ignore it, but can't guarantee they will. Leave **Send** unticked, or have the agent ask you before every send.

## App icon badge

Once the web app is installed, its icon shows how many unread messages are in your inbox: in Chrome and Edge on Windows, macOS, ChromeOS and Linux, in Safari web apps on macOS, and on iPhone and iPad Home Screen apps (iOS 16.4 or later, with notifications turned on). On Android the launcher's dot follows slopmail's notifications, which are cleared as you read the mail.

## Versions and updates

Every install runs one slopmail release; its version is shown in the web app under **Settings → Updates** and in the CLI menu. The web app checks npm for a newer release (at most every 6 hours) and shows a notice when one is available.

To update from the command line:

```bash
npx slopmail@latest example.com
```

### Updates from the web app

Every install updates itself: **Update now** in the web app installs the latest release. For that the Worker holds its own Cloudflare API token, limited to **Account · Workers Scripts · Edit** on your account. The CLI creates it during install or upgrade if your CLI token has **Account · Account API Tokens · Edit**; otherwise it asks you once to paste a token with only Workers Scripts · Edit (it prints a pre-filled link). Removing the domain deletes the token the CLI created.

1. The Worker downloads the release from npm and checks it against the registry's sha512 integrity hash, as npm does.
2. It applies new D1 migrations with its own database binding.
3. It redeploys the shared scheduler and itself, keeping every binding and secret and adding any new binding the release needs.
4. The page reloads onto the new version.

Only official releases from npm can be installed this way, and only versions newer than the one running. A release that needs something the update token can't create (such as a new database) says so and has to be installed with the CLI.

## How to remove

Run the CLI for the domain and choose **Remove**:

```bash
npx slopmail example.com
```

The removal flow:

1. Lists every resource that will be deleted and shows the current R2 object count and size.
2. Offers to export your mailbox locally (raw `.eml` files and metadata) before deleting anything.
3. Disables the Email Routing catch-all rule and offers to restore your previous MX and SPF records (default No) if they were snapshotted during install. Deleted forwarding rules are not restored.
4. Detaches the custom domain, empties and deletes the R2 bucket, deletes the D1 database and Worker, updates or removes `slopmail-scheduler` if no installs remain, and optionally removes the Resend domain and DNS records.

## License

MIT
