# Security

## Reporting a problem

Please report a vulnerability privately through GitHub's "Report a vulnerability" button on this repository's Security tab rather than opening a public issue. Include reproduction steps and the expected vs. observed behavior.

Grambox is a drop-in template: each project copies `template/` and deploys its own Cloudflare Worker, D1 database, and R2 bucket.

## What Grambox protects, and how

- **Web UI and operator APIs (`/api/*`)** require a verified `@yielded/auth` stateful D1 session (`__Host-grambox-session` on HTTPS, `HttpOnly`, `SameSite=Lax`), issued only to allowlisted team emails via WebAuthn Passkeys or 6-digit email OTP (rate-limited per IP and email). Mutations require CSRF header + same-origin checks.
- **Telegram webhook (`POST /webhook/telegram`)** verifies `X-Telegram-Bot-Api-Secret-Token` with constant-time comparison and drops updates from non-allowlisted chats or users.
- **MCP server (`/mcp`)** requires `@yielded/auth` OAuth 2.1 Bearer tokens issued via PKCE S256 and interactive consent with both capability scopes (`tg:read`, `tg:post`, `tg:admin`) and per-topic restrictions.
- **Cross-app notify API (`POST /api/notify`)** accepts only topic-scoped Bearer tokens stored as SHA-256 hashes in D1 (`notify_tokens`), revocable immediately from the UI, with hourly rate limits and idempotent `dedupeKey` replay/conflict enforcement.
- **Attachments (`/api/attachments/:id`)** are served strictly to authenticated team sessions (or scoped MCP `tg_get_attachment` calls) with `x-content-type-options: nosniff` and `cross-origin-resource-policy: same-origin`; R2 buckets are never exposed publicly.
- **Secrets stay outside Git:** bot tokens, webhook secrets, session secrets, and Cloudflare credentials are read from mode-600 env files (`scripts/secrets.ts` refuses wider file permissions).

## Known limits

- Telegram's Cloud Bot API caps `getFile` downloads at **20 MB**. Larger inbound files are recorded as `too_large` metadata stubs rather than mirrored to R2.
- Anyone holding a `POST /api/notify` token can post to the topics allowed by that token; scope each integration token to the narrowest topic list needed (e.g. `["payments"]`).
