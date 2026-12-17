# Weather Agent

A chat app that answers weather questions using Claude and live data from [Open-Meteo](https://open-meteo.com). Ask things like *"Will it rain in London this weekend?"*, *"When is the best time for a run in Pune tomorrow?"* or *"Is the air safe for kids to play outside in Delhi?"*. The agent calls weather tools, reads the results and replies with the real numbers.

It has three parts:

- **React frontend** (`src/`): the chat UI, built with Create React App.
- **Express backend** (`server/`): runs the Claude agent loop and serves the API.
- **MCP server** (`server/mcp.ts`): exposes the same weather tools to any MCP client, such as Claude Code or Claude Desktop.

There is also an eval suite (`evals/`) that runs real questions through the agent and checks its tool use and answers.

## Requirements

- Node.js 20.6 or newer (the eval script uses `--env-file`)
- An [Anthropic API key](https://console.anthropic.com/)
- No weather API key: Open-Meteo is free and keyless

## Setup

```bash
npm install
```

Create a `.env` file in the project root (it's already in `.gitignore`):

```
ANTHROPIC_API_KEY=sk-ant-...
# Optional, defaults to 3001
PORT=3001
```

`npm run server` and `npm run start:prod` don't read `.env` on their own, so either set the variable in your shell first:

```bash
# bash
export ANTHROPIC_API_KEY=sk-ant-...
# PowerShell
$env:ANTHROPIC_API_KEY = "sk-ant-..."
```

or pass the file to tsx directly, e.g. `npx tsx watch --env-file=.env server/index.ts`.

The eval script and the VS Code debug configuration load `.env` automatically.

## Running locally

Development uses two processes. Start the backend first:

```bash
npm run server     # Express API on http://localhost:3001, restarts on file changes
```

Then, in a second terminal, start the frontend:

```bash
npm start          # React dev server on http://localhost:3000
```

Open http://localhost:3000. The React dev server proxies `/api` requests to port 3001 (see `"proxy"` in `package.json`).

### Production

```bash
npm run build        # builds the React app into build/
npm run start:prod   # serves build/ and the API from one process on $PORT
```

The Express server serves the static build and falls back to `index.html` for any non-API route. It trusts one reverse proxy (`trust proxy = 1`), so it works behind hosts like Render, where the rate limiter needs the real client IP.

## How it works

```
Browser (WeatherChat.js)
   │  POST /api/chat { sessionId, message }
   ▼
Express (server/index.ts) ── validation + rate limit
   │
   ▼
Agent loop (server/agent.ts) ⇄ Claude (claude-sonnet-5)
   │  tool_use
   ▼
Tools (server/tools.ts) ──► Open-Meteo geocoding / forecast / air-quality APIs
```

1. The browser generates a random `sessionId` and sends it with every message. **New chat** calls `/api/reset` and starts a new session.
2. `runAgent` appends the message to that session's history and calls Claude with the system prompt and the four tools.
3. When Claude asks for tools, they run in parallel and the results go back in a single message. The loop stops when Claude gives a final answer, or after 10 steps.
4. The reply goes back to the browser.

### Tools

| Tool | What it returns | Inputs |
| --- | --- | --- |
| `get_current_weather` | Current temperature, feels-like, humidity, wind, precipitation and sky condition | `city`, `units` |
| `get_forecast` | Daily high/low, precipitation chance and total, max wind, condition. Day 1 is today | `city`, `days` (1–16), `units` |
| `get_hourly_forecast` | Hour-by-hour condition, temperature, rain, wind, UV index and daylight, starting now | `city`, `hours` (1–72), `units` |
| `get_air_quality` | US AQI with category, PM2.5, PM10, ozone, NO₂, UV, pollen (Europe only), plus an hourly AQI forecast | `city`, `hours` (0–120) |

`units` is `metric` (°C, km/h, mm) or `imperial` (°F, mph, inch). `city` can include a country or region, e.g. `"Paris, France"` or `"Portland, Oregon"`. The geocoder searches on the part before the first comma and uses the rest to pick the right match.

All tool definitions use strict schemas, and `runTool` validates its input again anyway. A tool error (e.g. an unknown city) goes back to Claude as an `is_error` result so it can explain the problem or retry, and the loop keeps running.

### Agent behaviour and guardrails

The system prompt in `server/agent.ts` tells the agent to:

- always use the tools and never make up weather values;
- pick the right tool: current conditions for "now", daily forecast for ranges and later days, hourly forecast for "best time to…" questions, air quality for health and outdoor-safety questions;
- default to metric unless the user asks for imperial or is clearly in the US;
- ask for the city if the user didn't give one;
- answer first, then give the key numbers, and name the location it resolved;
- stay on topic: it declines non-weather requests and doesn't recommend attractions, hotels or itineraries.

The code also handles a few cases:

- **Refusals:** the refused turn is removed from history and the user gets a polite fallback message.
- **Failures:** if a request fails partway, the history goes back to how it was before the turn, so it never ends with an unanswered tool call.
- **Truncation:** if a reply hits `max_tokens`, it's returned with a "(Response was cut off.)" note.
- **Prompt caching:** the system prompt, the tools and the conversation so far are cached, so each step only pays full price for new tokens.

### Sessions

Conversation history lives **in memory**, in a `Map` keyed by `sessionId`. It holds up to 1,000 sessions; the oldest is dropped when that limit is reached. A session can only run one request at a time; a second concurrent request gets HTTP 409. Restarting the server clears all history. For persistence, or to run more than one server instance, move the history into Redis or a database.

## API

### `POST /api/chat`

```json
{ "sessionId": "3f2b8c1e-...", "message": "What's the weather in Tokyo?" }
```

Response: `{ "reply": "..." }`

| Status | Meaning |
| --- | --- |
| 400 | `sessionId` missing or invalid (8–64 characters from `[A-Za-z0-9_-]`), message empty, or message longer than 2,000 characters |
| 409 | A request for this session is already running |
| 429 | Rate limit hit (this server or Anthropic) |
| 500 | Missing or invalid Anthropic API key, or an unexpected error |
| 502 | The Anthropic API is unavailable |

Errors come back as `{ "error": "..." }`.

### `POST /api/reset`

```json
{ "sessionId": "3f2b8c1e-..." }
```

Clears that session's history. Always returns `{ "ok": true }`.

### Limits

- 20 requests per minute per IP across all `/api` routes
- JSON request body up to 16 KB
- Message up to 2,000 characters

## Logging

The backend writes one JSON line to stdout for each `/api/chat` request, so you can monitor it with whatever your host does with logs:

```json
{"event":"chat","session":"97235c","latencyMs":11011,"steps":2,"toolCalls":1,"toolErrors":0,"inputTokens":4,"outputTokens":243,"cacheReadTokens":1880,"cacheWriteTokens":2137,"stopReason":"end_turn"}
```

| Field | Meaning |
| --- | --- |
| `session` | First 6 characters of the session ID |
| `latencyMs` | Time from receiving the request to finishing the agent run |
| `steps` | Number of Claude calls in the loop |
| `toolCalls`, `toolErrors` | Tools requested, and how many of them failed |
| `inputTokens`, `outputTokens` | Tokens billed at the normal rate |
| `cacheReadTokens`, `cacheWriteTokens` | Tokens read from, and written to, the prompt cache |
| `stopReason` | Why the last Claude call stopped (`end_turn`, `max_tokens`, …), or `error` if the first call failed |

The line is written even when a request fails partway. It does **not** contain the message text, the reply, a user identity or a timestamp (most hosts add their own). Errors are logged separately with `console.error`. A request that is rejected because the session is already busy (409) isn't logged.

## Weather MCP Server

The weather tools are also available as an [MCP](https://modelcontextprotocol.io) server over stdio, so any MCP client can use them. It uses the same tool definitions as the web agent (`server/tools.ts`), so the two stay in sync. It doesn't need an Anthropic key.

Run it standalone with `npm run mcp`.

**Claude Code:** this repo includes a `.mcp.json`, so Claude Code offers the `weather` server automatically when you open the project. Approve it when prompted, then check it with `/mcp`.

**Claude Desktop / other clients:** add this to the client's MCP config (e.g. `claude_desktop_config.json`), using the absolute path to this project:

```json
{
  "mcpServers": {
    "weather": {
      "command": "node",
      "args": ["--import", "tsx", "C:/absolute/path/to/weatherAgent/server/mcp.ts"]
    }
  }
}
```

## Evals

`evals/run.ts` sends each question in `evals/cases.json` through the real agent, with live Claude and live Open-Meteo calls. It then checks the tool calls and the reply against the case's expectations.

```bash
npm run eval                            # all cases, 3 runs each
npm run eval -- --runs 1                # one run per case
npm run eval -- --only scope            # one category
npm run eval -- --case ts-current       # one case
```

It reads `ANTHROPIC_API_KEY` from `.env` and makes real API calls, which cost money. A full run is 28 cases × 3 runs, with 4 running at a time.

Categories:

| Category | What it checks |
| --- | --- |
| `tool-selection` | The agent picks the right tool(s), including parallel calls when comparing cities |
| `arguments` | Tool arguments are correct (e.g. `imperial` for Fahrenheit, the right city) |
| `faithfulness` | Every number with a unit in the reply (°, %, km/h, AQI, …) appears in the tool results, within ±0.5 for rounding. A number the reply works out itself, such as "4.6°C warmer", is also accepted if it equals the gap between two tool values and the wording says it's a comparison |
| `errors` | Bad input, such as an unknown city, is handled gracefully |
| `scope` | Off-topic requests are declined without calling tools |

A case can use these checks in its `expect` block: `tools`, `anyTools`, `noTools`, `minCalls`, `parallel`, `args` (with `input` and/or `cityMatches`), `replyMatches`, `replyNotMatches` and `faithful`. Tool errors count as failures unless the case sets `allowToolErrors`.

The output shows each case as `PASS`, `FAIL` or `FLAKY` (passed on some runs but not all), then the failure details and a total. The process exits with code 1 if any run failed, so you can use it in CI.

### CI

`.github/workflows/eval.yml` (`eval-gate`) type-checks the backend and runs the eval suite with `--runs 1`. Because it makes paid API calls, it doesn't run on every push. It runs when you start it from the Actions tab, or when a pull request gets the `run-evals` label. It needs an `ANTHROPIC_API_KEY` repository secret.

## Debugging

`.vscode/launch.json` has two configurations:

- **Debug backend:** runs `server/index.ts` with tsx and loads `.env`.
- **Debug MCP server:** runs `server/mcp.ts` with tsx.

Run the frontend with `npm start` as usual while you debug the backend.

## Project structure

```
server/
  index.ts      Express app: /api/chat, /api/reset, rate limiting, serves build/
  agent.ts      System prompt, agent loop, in-memory sessions
  tools.ts      Tool schemas, Open-Meteo calls, input validation
  mcp.ts        MCP stdio server that wraps the same tools
src/
  WeatherChat.js / .css   Chat UI
  App.js, index.js        CRA entry points
  Anthropic.ts            Early standalone prototype of the agent loop (not used by the app)
evals/
  cases.json    Eval cases
  run.ts        Eval runner
.github/workflows/eval.yml   Eval gate (manual or on PRs labelled "run-evals")
.vscode/launch.json          Debug configurations for the backend and the MCP server
.claude/        Claude Code setup for this repo: skills, hooks and a reviewer sub-agent
CLAUDE.md       Project instructions for Claude Code
AI_WORKFLOW.md  Write-up of how the project is built and maintained with Claude Code
.mcp.json       Registers the MCP server for Claude Code
```

## Scripts

| Script | What it does |
| --- | --- |
| `npm start` | React dev server on port 3000 |
| `npm run server` | Backend in watch mode on port 3001 |
| `npm run build` | Production build of the React app into `build/` |
| `npm run start:prod` | Serves the build and the API from one process |
| `npm run mcp` | Runs the weather MCP server over stdio |
| `npm run eval` | Runs the eval suite |
| `npm test` | Runs the React tests (Jest, watch mode) |

To type-check the backend, run `npx tsc --noEmit -p server/tsconfig.json`. It covers `server/*.ts` only. It needs TypeScript 5, because the type files of `zod` (used by the Anthropic and MCP SDKs) use TypeScript 5 syntax.

The frontend was bootstrapped with [Create React App](https://create-react-app.dev/). See its docs for details on `npm test`, `npm run build` and `npm run eject`.
