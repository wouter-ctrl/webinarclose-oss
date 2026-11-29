# Contributing

Thanks for helping. Keep changes small and focused.

1. Open an issue first for anything bigger than a bug fix, so we can agree on the shape.
2. Set up the dev stack from the README quickstart.
3. Before you open a pull request: `npx tsc --noEmit` and `env -u DATABASE_URL npx vitest run` pass, and new
   behaviour has a test.
4. API changes: update `openapi.yaml`. A new `/v1` route needs an MCP tool in `src/mcp/tools/` or an entry with a
   reason in `REST_ONLY` (`test/parity.test.ts` checks this).
5. Migrations are forward-only and additive: a new numbered file in `migrations/`, never an edit to an old one.

By contributing you agree that your contribution is licensed under the AGPL-3.0, like the rest of the project.
