# Grambox

Self-contained drop-in Cloudflare Telegram HQ archive, cross-app notification hub (`POST /api/notify`), and OAuth 2.1 `/mcp` server template — modeled on `postbox` and `crit`.

## Structure

- `template/` — the copyable folder a host project drops into `apps/tg/` and owns.
- `SKILL.md` — agent onboarding runbook (create bot in `@BotFather`, add to group, deploy, sync topics & webhook, register `/mcp`).
- `tools/` — strict Rust `tsrs` + `@effect/tsgo` + `oxlint` (`tsrs-lint` + `grambox` anti-slop plugin) + canary checks.

## Stack & Invariants

- Bun 1.4.5, Effect 4.2.1, `@effect/ui` + `@effect/ui-kit` + Tailwind v4, Alchemy v2, Cloudflare D1 + **required R2 bucket** (`<name>-blobs`), `@yielded/auth@0.1.0-beta.50` (Passkeys + 6-digit Email OTP + OAuth 2.1 `/mcp`).
- **Passive by default:** webhook ingest archives allowlisted Telegram chats/topics and mirrors media to R2 via `ctx.waitUntil`; it never auto-replies to Telegram messages.
- **No voice transcription pipeline:** multimodal agents fetch `.ogg` voice notes and images directly via `tg_get_attachment`.
- **Idempotent outbound delivery:** `POST /api/notify` (static scoped Bearer token) and `tg_post_message` (OAuth 2.1) both enforce idempotency and archive `meta_json` cross-app bookmarks (`mailThreadId`, `critSlug`, etc.).

## Commands

```bash
bun install
bun run check        # format, lint, typecheck (effect-tsgo/tsrs/tsc), canaries, knip, jscpd, build, unit tests
bun run test:native  # real local workerd + Alchemy dev end-to-end journey
```
