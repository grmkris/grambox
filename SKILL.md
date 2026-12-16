---
name: grambox
description: Add Grambox to a project — a self-contained drop-in Cloudflare Telegram HQ archive, R2 media mirror, cross-app /api/notify hub, and OAuth 2.1 /mcp server powered by @yielded/auth on the project's own Cloudflare account. Use when asked to wire a project's Telegram group/bot, archive voice notes and media for agents, or expose a Telegram MCP server.
---

# Add Grambox to a project

Grambox is a folder a project copies into `apps/tg/` and owns. It deploys one Cloudflare Worker on one address (e.g. `tg.example.com`) with one D1 database (`<name>-db`) and one **required R2 bucket** (`<name>-blobs`):

- **Passive Telegram HQ archive (`POST /webhook/telegram`):** verifies `X-Telegram-Bot-Api-Secret-Token`, filters by allowlisted chat/users, tracks forum topics (`payments`, `stats`, `media`, `features`, `brainstorm`), indexes messages with SQLite FTS5 (`unicode61 remove_diacritics 2`), and mirrors photos, `.ogg` voice notes, videos, and documents to R2 in `ctx.waitUntil` (deduplicated by `file_unique_id`, never auto-replies in chat, no voice transcription pipeline).
- **Cross-app notification hub (`POST /api/notify`):** topic-scoped static Bearer tokens rotatable from Settings, idempotent `dedupeKey`, JSON text or multipart media, and invisible `meta_json` cross-app bookmarks (e.g. `{ source: "postbox", mailThreadId, url }`).
- **OAuth 2.1 MCP Server (`/mcp`):** RFC 9728 / RFC 8414 discovery, Dynamic Client Registration, CIMD, PKCE S256, custom consent screen with granular capabilities (`tg:read`, `tg:post`, `tg:admin`) **and** per-topic scoping (`*` vs selected topics), plus native multimodal `image` / `audio` content blocks from `tg_get_attachment`.
- **Lean Ops & Read-Only Archive UI (`@effect/ui` + `@effect/ui-kit` + Tailwind v4):** Passkey + 6-digit Email OTP login (`@yielded/auth`), topic feed, FTS5 search, inline `<audio>` / `<img>` / `<video>` Range players, `Mark addressed` triage, and Ops modal (Webhook sync, Notify Tokens, Passkeys, Connected Apps).

## Prerequisites

1. **Cloudflare account** with:
   - **R2 Object Storage** enabled in the Cloudflare Dashboard (10 GB/mo free tier).
   - **Email Sending** enabled on the domain used for `auth.emailFrom` (used to deliver 6-digit login codes).
2. **Telegram Bot** created via `@BotFather`:
   - Run `/newbot` and copy the bot token (`123456789:AA...`).
   - Run `/setprivacy` → choose your bot → **Disable** (so the bot receives all group messages, not just `/commands`), and ensure **Allow Groups** is ON.
   - Leave Inline Mode, Threaded Mode, Secretary Mode, and Bot-to-Bot Mode **OFF**.
3. **Telegram Forum Supergroup:**
   - Create a private Telegram group with your team.
   - Open Group Settings → **Edit** → enable **Topics**.
   - Add your bot to the group and promote it to **Admin** with **Manage Topics** enabled (so `bun run tg:setup` can create/sync forum topics automatically).
   - Send one message in the group so `bun run tg:setup` can auto-discover the supergroup `chat_id` (or pass `--chat-id -100...` explicitly).

## Before you start

Ask the owner four things:

1. **Bot token & allowed members:** `TELEGRAM_BOT_TOKEN` (stored outside Git) and optional allowlisted Telegram user IDs (`TELEGRAM_ALLOWED_USER_IDS`, empty = all group members).
2. **Host & topics:** custom subdomain in Cloudflare (e.g. `tg.example.com`) and the initial forum topic slugs/names (e.g. `payments`, `stats`, `media`, `features`, `brainstorm`).
3. **Team emails & login sender:** allowed team member email addresses (`auth.emails`) and verified Cloudflare Email Sending address (`auth.emailFrom`) for 6-digit login codes.
4. **Cloudflare account ID:** pinned in `grambox.config.ts` so deploy scripts refuse credentials for any other account.

## Steps

1. **Copy `template/` into `apps/tg/`** (tracked files only, no build artifacts or secrets) and copy the CIMD patch `patches/@yielded%2Fauth@0.1.0-beta.50.patch` into the host repo's `patches/` directory (and register it in root `package.json` `patchedDependencies`):

   ```sh
   mkdir -p apps/tg && git -C <path to grambox> archive HEAD:template | tar -x -C apps/tg
   ```

   In a Bun workspace, rename `apps/tg/package.json` to the project's scope (e.g. `@acme/tg`) and point shared dependencies to `catalog:` if the root `package.json` defines them.

2. **Fill in `apps/tg/grambox.config.ts`:**
   - `name`: names the stack, Worker, D1 `<name>-db`, R2 `<name>-blobs`, and default Alchemy state store `<name>-state`. Never change it after first deploy.
   - `account`: pins the Cloudflare account ID (`scripts/cloud.ts` refuses credentials for any other account).
   - `host`: `{ zone: 'example.com', host: 'tg.example.com' }` (or `undefined` for `workers.dev`).
   - `topics`: initial forum topic slugs & display names created/synced by `bun run tg:setup`.
   - `auth`: `{ emails: ['you@example.com'], sessionDays: 30, emailFrom: 'noreply@example.com' }`.
   - `stateWorker` (optional): override the Alchemy state Worker name if sharing an account-level state Worker.

3. **Create two mode-600 secret files outside Git** (paths configured in `grambox.config.ts`, default `.local/cloud.env` and `.local/grambox.env`, which `.gitignore` excludes):

   ```sh
   mkdir -p apps/tg/.local
   chmod 700 apps/tg/.local
   ```

   `apps/tg/.local/cloud.env` (`chmod 600`):

   ```sh
   CLOUDFLARE_ACCOUNT_ID=...
   CLOUDFLARE_API_TOKEN=...
   ```

   Required Cloudflare token permissions:
   - Account: Workers Scripts Write, D1 Write, **Workers R2 Storage Write**, Secrets Store Write.
   - Zone (on `host.zone`): Workers Routes Write, DNS Write, Zone Read.

   `apps/tg/.local/grambox.env` (`chmod 600`):

   ```sh
   GRAMBOX_SESSION_SECRET=$(openssl rand -base64 32)
   TELEGRAM_WEBHOOK_SECRET=$(openssl rand -hex 24)
   TELEGRAM_BOT_TOKEN=123456789:AA...
   # Optional (auto-discovered by tg:setup if omitted):
   # TELEGRAM_CHAT_ID=-100...
   # Optional (comma-separated numeric Telegram user IDs; omit to allow all members in the group):
   # TELEGRAM_ALLOWED_USER_IDS=111111,222222
   # Optional (extra team emails outside Git, format: a@x.com=Alice,b@x.com=Bob):
   # GRAMBOX_TEAM=a@x.com=Alice
   ```

4. **Deploy (decoupled sidecar workflow):**

   ```sh
   bun run --cwd apps/tg deploy --plan
   bun run --cwd apps/tg deploy
   ```

   Keep `apps/tg` decoupled from product CI/CD — `scripts/deploy.ts` scrubs inherited `CLOUDFLARE_*` / `GRAMBOX_*` / `TELEGRAM_*` / `ALCHEMY_STAGE` env vars, validates `account`, builds `web/dist` with Vite 8, and deploys via Alchemy v2. Whenever an agent edits `apps/tg`, syncs upstream `grambox`, or upgrades shared workspace deps, run `bun run --cwd apps/tg deploy` directly and verify HTTP 200.

5. **Provision topics & register the Telegram webhook:**
   Stop any legacy `getUpdates` poller first (Telegram rejects `getUpdates` with HTTP 409 once a webhook is active), then run:

   ```sh
   bun run --cwd apps/tg tg:setup
   ```

   If your group already has topics you want to map instead of creating new ones, pass `--topics-json '{"payments":3,"stats":4,"media":5}'`.
   If migrating an existing local JSONL archive + downloaded media:

   ```sh
   bun run --cwd apps/tg tg:backfill ~/.local/share/my-tg/history.jsonl
   ```

6. **Register `/mcp` in `.mcp.json` (zero secrets — standard OAuth 2.1):**

   ```json
   {
     "mcpServers": {
       "grambox": {
         "type": "http",
         "url": "https://tg.example.com/mcp"
       }
     }
   }
   ```

   When Claude Code, Codex, Cursor, or Antigravity connects, it automatically discovers `/.well-known/oauth-protected-resource/mcp`, opens your browser to sign in with Passkey or 6-digit email code, and lets you pick the exact scopes (`tg:read`, `tg:post`, `tg:admin`) and allowed topics (`*` or selected topics). Revoke anytime in **Ops, Tokens & MCP → Connected Apps**.

7. **Wire cross-app notifications (`POST /api/notify`, optional):**
   Open `https://tg.example.com/` → sign in → **Ops, Tokens & MCP → Notify Tokens**, create a topic-scoped Bearer token (e.g. `payments,stats`), and POST JSON or multipart media with a unique `dedupeKey` and optional `meta` object.

8. **Verify end-to-end:**
   - `GET https://<host>/` → `200 OK`
   - `GET https://<host>/.well-known/oauth-protected-resource/mcp` → `200 OK`
   - `POST https://<host>/mcp` without auth → `401` with RFC 9728 `WWW-Authenticate` header
   - Send a text + voice note in a Telegram topic → verify it appears in `https://<host>/` with inline audio playback
   - Connect an MCP client, grant `tg:read` on one topic, verify `tg_list_topics` hides other topics and `tg_get_attachment` returns the audio block

## Rules Grambox relies on

- **Own stack, retained storage:** `Database` (`<name>-db`) and `Blobs` (`<name>-blobs` R2 bucket) are marked `retain()`, so state loss never wipes archived messages or media.
- **Passive ingest only:** the webhook handler archives messages and mirrors media via `ctx.waitUntil`; it never sends automatic replies into Telegram.
- **Idempotent outbound delivery:** every `tg_post_message` (`operationId`) and `POST /api/notify` (`dedupeKey`) is recorded in `send_ledger` with a payload hash — safe retries replay the original message ID, and conflicting payloads fail with `409 operation_conflict`.
