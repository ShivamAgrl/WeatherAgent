---
name: add-weather-tool
description: Add a new Open-Meteo tool to the weather agent (and, through it, the MCP server). Use when asked to add, expose or support a new kind of weather/air/climate data.
---

# Add a weather tool

A tool touches six places. Missing one gives a tool the model never picks, an MCP/web mismatch, or an untested path.

1. **Schema** in `tools` (`server/tools.ts`): `strict: true`, `additionalProperties: false`, every property in `required`.
   Put numeric ranges in the property `description` (strict schemas don't enforce min/max).
2. **Fetch function** next to the others: `geocode(city)` first, then `getJson(...)` with `timezone: "auto"`
   and `...unitParams(units)` if it has units. Return the resolved `location` and values with units attached
   (e.g. `` `${v}${u.field}` ``). Compute any category/label in code, like `aqiCategory`.
3. **Validation**: reuse `requireCity` / `requireUnits` / `requireHours`, or add a `require*` that throws
   with the allowed range. Never trust the input because the schema is strict.
4. **Dispatch**: add a `case` in `runTool` that returns `JSON.stringify(...)`. Throw on failure; don't return error text.
5. **Routing**: add one line to `SYSTEM_PROMPT` in `server/agent.ts` saying when to use the tool,
   and whether it combines with another (like hourly forecast + air quality for exercise).
6. **Evals**: add at least a `tool-selection` case and a `faithfulness` case to `evals/cases.json`.
   Then update the Tools table in `README.md`.

`server/mcp.ts` needs no change: it maps `tools` automatically. If you find yourself editing it, stop.

## Verify
- `npx tsc --noEmit -p server/tsconfig.json`
- Call the tool directly: `npx tsx -e "import('./server/tools.ts').then(async m => console.log(await m.runTool('<name>', {...})))"`
- Ask the user before running `npm run eval -- --only tool-selection --runs 1` (live API calls cost money).
