# AGENTS.md — pi-feishu-link

Guidelines for AI agents and humans contributing to this repository.

## Repo layout

- `src/core.ts` — pure, dependency-free logic (config parsing, event filtering, prefix
  extraction, text helpers). No pi imports, no I/O — everything here is unit-testable.
- `src/extension.ts` — pi extension glue: spawns the lark-cli event consumer, injects
  messages into the session, sends replies, registers commands and tools.
- `test/core.test.ts` — vitest unit tests for `core.ts`.
- `config/feishu-link.example.jsonc` — documented config template.

## Conventions

- **Zero runtime dependencies.** Only `node:*` builtins are allowed in `src/`. Dev
  dependencies (typescript, vitest) are fine.
- Type-only imports from `@earendil-works/pi-coding-agent` are erased at runtime by jiti —
  never import runtime values from it.
- New pure logic goes into `core.ts` **with tests**. Extension glue stays thin.
- Extensions must degrade gracefully: never throw out of handlers, never break pi. Log via
  `console.error("[feishu-link] …")` and reflect problems in `/feishu-status`.
- No long-running processes started in the extension factory — spawn/cleanup in
  `session_start` / `session_shutdown`.
- When killing the lark-cli consumer, always SIGTERM (never SIGKILL) so it can unsubscribe
  server-side.

## Testing

```bash
npm test        # vitest run
npm run check   # tsc --noEmit
```

## Public API

- Commands: `/feishu-status`, `/feishu-send`
- Tools: `feishu_send` (text/markdown/file), `feishu_reply`
- Config: `feishu-link.jsonc` (see README)

## Release

Bump `version` in `package.json`, run `npm run check && npm test`, then `npm publish`.
Keep the `pi` field in `package.json` — it is what makes `pi install` work.
