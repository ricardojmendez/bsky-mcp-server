# Copilot Instructions

- Use **Bun** for this project.
- Prefer `bun install`, `bun run build`, `bun run test`, and `bun run <script>`.
- Do **not** introduce `npm`/`npx`/`pnpm` commands in docs, scripts, or recommendations unless explicitly requested.
- For MCP client configs, prefer launching the built server with Bun:
  - command: absolute Bun binary path (for macOS typically `/Users/<username>/.bun/bin/bun`)
  - args: `[/absolute/path/to/bsky-mcp-server/build/src/index.js]`
- Avoid running the server from `src/index.ts` in client configs; use `build/src/index.js` after `bun run build`.
