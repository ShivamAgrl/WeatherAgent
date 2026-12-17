# WeatherAgent

Claude weather chat: React 19 (CRA, `src/`) → Express 5 (`server/index.ts`) → agent loop
(`server/agent.ts`, claude-sonnet-5) → Open-Meteo tools (`server/tools.ts`).
`server/mcp.ts` exposes the same tools over MCP stdio. README.md documents the API, limits and tools.

## Commands
- Type-check backend: `npx tsc --noEmit -p server/tsconfig.json` (covers `server/*.ts` only)
- Backend: `npx tsx watch --env-file=.env server/index.ts` (`npm run server` does not read .env)
- Frontend: `npm start` (proxies /api to :3001)
- Evals: `npm run eval -- --runs 1 [--only <category> | --case <id>]`. Live Claude + Open-Meteo calls
  cost money: ask before running. Use the `/run-evals` skill.

## Invariants
- `server/tools.ts` is the only place tools are defined, for both the web agent and MCP. Never redefine schemas in `mcp.ts`.
- New tool: use the `/add-weather-tool` skill (schema, validation, runTool, prompt routing, evals, README).
- Tools throw on failure; callers convert to `is_error` results. Never return an error string as a success.
- `runAgent` rolls history back to `checkpoint` on throw or refusal. History must never end with an unanswered `tool_use`.
- Prompt caching: system block marker + `withCacheMarker()` on a *copy* of the last message. Never write
  `cache_control` into `history` (API limit: 4 breakpoints).
- Values the model could get wrong (e.g. AQI category) are computed in code, not left to the prompt.
- `server/mcp.ts`: stdout carries the protocol. Use `console.error` only.

## Verification
- Claims about API behaviour (caching, tokens, latency) need a real run (`res.usage`, timings), not docs alone.
- Temporary logging and scratch scripts must be removed before finishing (Stop hook checks).

## Docs and decks
- Don't invent facts, baselines or business context. Leave [placeholders] and ask.
