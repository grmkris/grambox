# Grambox

Self-contained, drop-in **Cloudflare Telegram HQ archive, R2 media mirror, cross-app `/api/notify` hub, and OAuth 2.1 `/mcp` server** template powered by **`@yielded/auth`**. Copy `template/` into your repository (e.g. `apps/tg/`), fill in `grambox.config.ts`, and deploy to your own Cloudflare account with **zero third-party relay SaaS**.

Sibling template to [postbox](https://github.com/grmkris/postbox) (mail) and [crit](https://github.com/grmkris/crit) (team review pages) — same Effect 4 + `@effect/ui` + `@yielded/auth` + Alchemy v2 stack.

## What you get

- **Passive Telegram HQ Archive (`POST /webhook/telegram`):**
  - Verifies `X-Telegram-Bot-Api-Secret-Token` with constant-time comparison and enforces allowlisted `chat_id` and optional `allowedUserIds`.
  - Tracks Telegram Forum Supergroup topics (`#payments`, `#stats`, `#media`, `#features`, `#brainstorm`, …), replies, edits, and topic rename/close/reopen events.
  - **Passive by design:** Telegram never triggers runaway bot replies — your team talks naturally in topics and agents pull messages/media only when asked.
- **Eager Cloudflare R2 Media Mirror (Zero Transcription Pipeline):**
  - Mirrors inbound photos, `.ogg` voice notes, audio, videos, stickers, and documents into Cloudflare R2 (`blobs/<sha256>`) inside `ctx.waitUntil`, deduplicated by Telegram's permanent `file_unique_id`.
  - Files exceeding Telegram's 20 MB Bot API download limit (or `limits.maxMirrorBytes`) are stored cleanly as `too_large` metadata stubs without failing ingest.
  - Native HTTP `Range` (`206 Partial Content`) playback for browser `<audio>` / `<video>` scrubbing, and native MCP `audio` / `image` content blocks in `tg_get_attachment` so multimodal agents listen to voice notes and inspect photos directly.
- **Cross-App Notification Hub (`POST /api/notify`):**
  - Topic-scoped static Bearer tokens (SHA-256 hashed in D1, created & revoked live in the UI) so `postbox`, `crit`, CI jobs, or product Workers can push alerts or media into Telegram.
  - Idempotent on `dedupeKey` (replays original message ID on retries, `409 operation_conflict` on payload mismatch), rate-limited (`limits.maxPostsPerHour`), and archives invisible `meta_json` bookmarks (`mailThreadId`, `critSlug`, `orderRef`, `url`) alongside the message.
- **`@yielded/auth@0.1.0-beta.50` Authentication & OAuth 2.1 MCP Server (`/mcp`):**
  - **Human sign-in:** stateful D1 sessions (`__Host-grambox-session`), **6-digit email sign-in codes** (via Cloudflare Email Sending), and **WebAuthn Passkeys** (`@yielded/auth-simplewebauthn`). Zero passwords, zero Cloudflare Zero Trust setup.
  - **OAuth 2.1 Authorization Server:** RFC 9728 Protected Resource Metadata, RFC 8414 Authorization Server Metadata, Dynamic Client Registration (`/oauth/mcp/register`), Client ID Metadata Documents (CIMD), PKCE S256, and 1-click revocation.
  - **Granular per-capability & per-topic consent:** choose scopes (`tg:read`, `tg:post`, `tg:admin` off by default) **and** restrict an agent to specific topics (`*` or e.g. `#media` only). Zero static secrets in `.mcp.json`.
- **SQLite FTS5 Search & Lean Ops Web UI (`@effect/ui` + `@effect/ui-kit` + Tailwind v4 + Vite 8):**
  - Diacritic-insensitive (`unicode61 remove_diacritics 2`) BM25 full-text search with operators (`topic:`, `from:`, `status:`, `has:media`, `before:`, `after:`).
  - Topic sidebar with open/unaddressed counters, inline `<audio>` / `<img>` / `<video>` players, `meta_json` deep-link pills, 1-click `Mark addressed` triage, and Ops modal (**Webhook & MCP**, **Notify Tokens**, **Passkeys**, **Connected Apps**).

## MCP Tools (7)

| Tool                | Required Scope | Purpose                                                                                                           |
| ------------------- | -------------- | ----------------------------------------------------------------------------------------------------------------- |
| `tg_list_topics`    | `tg:read`      | List allowed forum topics with message counts, unaddressed counts, and latest activity                            |
| `tg_read_messages`  | `tg:read`      | Read archived messages by topic, status, direction, sender, date range, or `hasMedia`                             |
| `tg_search`         | `tg:read`      | Diacritic-insensitive FTS5 search with operators (`topic:`, `from:`, `status:`, `has:media`, `before:`, `after:`) |
| `tg_get_attachment` | `tg:read`      | Fetch a mirrored attachment from R2 as a native MCP `image` / `audio` block (up to 4 MB inline) + URL             |
| `tg_post_message`   | `tg:post`      | Send text or media to an allowed topic with idempotent `operationId` and optional `meta` bookmark                 |
| `tg_mark_status`    | `tg:post`      | Mark archived message(s) `addressed` or `open` with an optional triage note (no Telegram noise)                   |
| `tg_setup_topic`    | `tg:admin`     | Create, rename, close, or reopen a Telegram forum topic and sync D1                                               |

## Cross-App Push Example (`POST /api/notify`)

```sh
curl -X POST https://tg.example.com/api/notify \
  -H "Authorization: Bearer gbx_..." \
  -H "Content-Type: application/json" \
  -d '{
    "dedupeKey": "order-1001",
    "topic": "payments",
    "text": "New order #ORD-1001 (139 EUR)",
    "meta": { "source": "store", "orderRef": "ORD-1001", "url": "https://app.example.com/admin" }
  }'
```

Multipart media uploads (`file`, `kind=photo|video|audio|document`, `topic`, `dedupeKey`, `text`, `meta`) are also supported and automatically mirrored to R2.

## Quickstart & Agent Onboarding

See **[SKILL.md](SKILL.md)** for the complete copy-and-own installation guide (creating the bot in `@BotFather`, enabling Cloudflare R2 + Email Sending, configuring `grambox.config.ts`, deploying with Alchemy v2, running `bun run tg:setup` to auto-discover the group & create topics, and connecting MCP clients).

## Stack & Quality Gates

- **Runtime:** Bun `1.4.5`, TypeScript `7.0.2` (`strict`, `exactOptionalPropertyTypes`, `noUncheckedIndexedAccess`)
- **Backend & Infra:** Effect `4.2.1`, `@yielded/auth@0.1.0-beta.50` (+ `drizzle-orm@1.0.0-rc.6` + `@effect/sql-d1@4.2.1` + `@yielded/auth-simplewebauthn`), Alchemy v2 (`2.0.0-beta.88`), Cloudflare Workers + D1 + **R2** + Email Sending
- **Frontend:** `@effect/ui` + `@effect/ui-kit` (`9a74c82`), Tailwind CSS `4.3.5`, Vite `8.4.1`
- **Rust-powered Quality Gates:** `oxfmt`, `oxlint` (`tsrs-lint` + `oxlint-plugin-complexity` + custom anti-slop/Effect plugin), `@effect/tsgo` (`tsrs`), `tsc --noEmit`, `canaries:check`, `knip`, `jscpd` (`0%` clones), `vitest`, and `@alchemy.run/test` native `workerd` journey.

## Development (this repo)

```sh
bun install
bun run check        # format:check + oxlint + effect-tsgo (tsrs) + tsrs + tsc + canaries + knip + jscpd + vite build + vitest
bun run test:native  # end-to-end Alchemy v2 + workerd integration test (D1 + R2 + OTP + OAuth 2.1 /mcp)
```
