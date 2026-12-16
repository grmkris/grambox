# Grambox Instance (`apps/tg`)

Self-contained Telegram HQ archive, `/api/notify` push endpoint, and OAuth 2.1 `/mcp` server deployed on its own Cloudflare Alchemy v2 stack (`<name>-state`), separate from your product Worker.

- Configure in `grambox.config.ts` (never put secrets in Git).
- Deploy: `bun run deploy --plan` then `bun run deploy`.
- Provision Telegram topics & register webhook: `bun run tg:setup`.
- Backfill local JSONL history + media: `bun run tg:backfill <history.jsonl> [--media-dir <dir>]`.
- After editing `apps/tg`, syncing upstream `grambox`, or upgrading shared workspace dependencies, run `bun run deploy` directly and verify live HTTP 200.
