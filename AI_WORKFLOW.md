# AI-Assisted Engineering Workflow: WeatherAgent

How I built and maintain WeatherAgent with Claude Code (run through EPAM CodeMie). The write-up covers what Claude is told up front, which guardrails run without me, and where I checked and corrected its output.

**Sources and assumptions**
- Every file path, number and quote below comes from this repo, its git history (7 commits, 18 Nov – 7 Dec 2026) or Claude Code session transcripts for this project.
- `CLAUDE.md`, the two skills, the three hooks and the reviewer sub-agent were added on **10 Dec 2026**, after the work described in section 3. They encode lessons from that work; they did not exist while it happened. Each one was tested (results in section 2).
- The Nov fixes listed in 3.4 were caught by Claude itself, not by my review.
- There are no session transcripts for 19–25 Nov, so I make no claims about how that code was written beyond what the commits show.

---

## 1. Project context and AI configuration

### What the project does

A chat app that answers weather questions with live data. A question such as "Best 2-hour window for a run in Pune tomorrow?" goes to a Claude agent. The agent picks among four Open-Meteo tools, calls them, and answers using the real numbers.

| Layer | Files | Stack |
|---|---|---|
| Chat UI | `src/WeatherChat.js` | React 19 (Create React App) |
| API | `server/index.ts` | Express 5, `express-rate-limit` (20 req/min/IP), 16 KB body limit |
| Agent loop | `server/agent.ts` | `@anthropic-ai/sdk`, `claude-sonnet-5`, max 10 steps, parallel tool calls, prompt caching |
| Tools | `server/tools.ts` | 4 strict-schema tools over Open-Meteo geocoding, forecast and air-quality APIs |
| MCP server | `server/mcp.ts` | `@modelcontextprotocol/sdk`, stdio, reuses `tools` from `tools.ts` |
| Evals | `evals/run.ts`, `evals/cases.json` | 28 code-graded cases in 5 categories, live API calls |

### `CLAUDE.md` (repo root, 29 lines)

```markdown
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
```

### What goes in `CLAUDE.md` and what stays out

`CLAUDE.md` is loaded into every session, so it holds only what Claude can't work out from a single file and what has gone wrong before.

| Included | Why it's always on |
|---|---|
| `npm run server` doesn't read `.env` | Without it, Claude starts the server, gets a 500 "missing API key" and debugs the wrong thing. README documents it, but deep in the file. |
| Evals cost money, ask first | `npm run eval` looks like a free test command. A full run is 84 live agent runs. |
| One tool definition file for web and MCP | A cross-file invariant: editing `mcp.ts` alone looks correct but makes the two clients drift. |
| Rollback to `checkpoint` | A bad history (unanswered `tool_use`) breaks a session on every later request (see 3.3). |
| Cache markers on a copy, ≤4 breakpoints | The first caching attempt was wrong (3.1). Writing markers into `history` would exceed the API limit after a few turns. |
| AQI and similar values computed in code | A design rule from the Nov work (3.4). The prompt alone isn't reliable for this. |
| MCP stdout | One stray `console.log` corrupts the stdio protocol, and nothing in `mcp.ts` itself makes that obvious. |
| Measure, don't assume; no invented facts | Lessons from 3.1 and 3.2. |

| Left out | Where it lives instead |
|---|---|
| API status codes, limits, request formats | `README.md` (read on demand) |
| Tool parameter ranges, Open-Meteo field lists | `server/tools.ts`: the code is the truth, and a copy would go stale |
| The 6-step "add a tool" procedure | `.claude/skills/add-weather-tool/SKILL.md`, loaded only when adding a tool |
| How to read PASS/FAIL/FLAKY, eval `expect` keys | `.claude/skills/run-evals/SKILL.md` and README |
| The review checklist | `.claude/agents/agent-reviewer.md`, read in the sub-agent's own context |
| CRA, React and frontend conventions | Nothing project-specific to say. `src/` is a single component. |

**No `.claude/rules/`.** The backend is four files, and every invariant above concerns `server/`. Path-scoped rules would load the same text at almost the same moments, so they'd add files without saving any context.

---

## 2. Skills, hooks and sub-agents

All of this lives under `.claude/`. The tree:

```
CLAUDE.md
.mcp.json                              # weather MCP server, committed since 358e57b
.claude/
  settings.json                        # hooks (shared)
  settings.local.json                  # my permission allowlist (git-ignored)
  hooks/guard-paths.mjs
  hooks/typecheck.mjs
  hooks/leftovers.mjs
  skills/add-weather-tool/SKILL.md
  skills/run-evals/SKILL.md
  agents/agent-reviewer.md
```

### 2.1 Skills

| Skill | Who triggers it | What it encodes |
|---|---|---|
| `add-weather-tool` | Claude, when a task means adding a data source | The six places a tool touches, taken from commit `78d07ce`, which added `get_hourly_forecast` and `get_air_quality`: schema with `strict: true` → fetch function using `geocode` + `unitParams` → `require*` validator → `runTool` case → `SYSTEM_PROMPT` routing line → eval cases + README table. Also: "if you find yourself editing `mcp.ts`, stop." |
| `run-evals` | Me only (`disable-model-invocation: true`) | Confirm scope and cost first, default `--runs 1`, treat `FLAKY` as a failure. For faithfulness failures, check whether the checker is wrong before changing the prompt, because the checker is a heuristic (see the regex fix in 3.4). |

`run-evals` is user-invoked because each run spends API credit. Claude should never decide that on its own.

Skills I used from Claude Code itself:
- **`claude-api`** (1 Dec): pulled the prompt-caching reference before writing caching code.
- **`/run`** (1 Dec): started the real server and sent real `/api/chat` requests. This is what exposed the caching bug in 3.1.

Verified: after creating the files, `add-weather-tool` appeared in Claude's skill list in the same session. `run-evals` correctly did not appear there.

### 2.2 Hooks (`.claude/settings.json`)

```json
{
  "hooks": {
    "PreToolUse":  [{ "matcher": "Edit|Write",
                      "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/.claude/hooks/guard-paths.mjs\"" }] }],
    "PostToolUse": [{ "matcher": "Edit|Write",
                      "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/.claude/hooks/typecheck.mjs\"" }] }],
    "Stop":        [{ "hooks": [{ "type": "command", "command": "node \"$CLAUDE_PROJECT_DIR/.claude/hooks/leftovers.mjs\"" }] }]
  }
}
```

The scripts are written in Node because the dev machine (Windows, Git Bash) has no `jq`. `$CLAUDE_PROJECT_DIR` is quoted because the project path contains spaces (`My own repo`).

| Hook | Rule | Origin |
|---|---|---|
| `guard-paths.mjs` (PreToolUse) | Exit 2 (blocks the edit) for `.env*`, `build/`, `node_modules/`, `package-lock.json` | `.env` holds the Anthropic key; the others are generated |
| `typecheck.mjs` (PostToolUse) | After a `server/*.ts` edit, runs `tsc --noEmit -p server/tsconfig.json` (~2 s). On errors, exits 2 so Claude sees them and fixes them in the same turn | Claude ran this check by hand on 1 Dec. Now it can't be skipped. |
| `leftovers.mjs` (Stop) | Refuses to finish while `server/*.ts` contains `TMP-` logs or `debugger;`, or the repo root has `_*.ts/js/mjs` scratch files. Skips when `stop_hook_active` is set, so it can't loop. | 1 Dec: Claude added a `[TMP-CACHE]` log and `_cachecheck.ts`/`_cachecheck2.ts` and removed them by hand. A `debugger;` statement was committed in `78d07ce` and sat in `runAgent` until `810cd9b`, 12 days later. |

Test results (10 Dec):

| Test | Result |
|---|---|
| Write to `build/zz-hook-test.txt` from a live Claude session | Blocked: `Blocked edit to build/zz-hook-test.txt: build/ is generated by npm run build.` |
| Guard with Windows absolute paths to `.env`, `.env.local` | exit 2; `server/tools.ts` → exit 0 |
| Live edit `const MAX_STEPS: number = "10";` in `server/agent.ts` | Hook returned `server/agent.ts(8,7): error TS2322` to Claude; the revert passed silently |
| `leftovers.mjs` with an injected `console.log("[TMP-CACHE]...")` + `_cachecheck.ts` | exit 2, both listed with file:line |
| `leftovers.mjs` with an injected `debugger;` | exit 2: `server/agent.ts:84: debugger statement` |
| `leftovers.mjs` on the clean tree / with `stop_hook_active: true` | exit 0 / exit 0 |

**Not automated, on purpose:** there's no eval gate in `Stop`. Each eval run costs money and takes minutes, so evals stay a manual step through `/run-evals`. `npm run eval` exits 1 on any failure, so it can gate CI later.

**Known gap:** `server/tsconfig.json` includes `*.ts` in `server/` only. `evals/run.ts` isn't type-checked by the hook or by the documented command.

### 2.3 Sub-agents

`.claude/agents/agent-reviewer.md` is a reviewer with only `Read, Grep, Glob`. It can't edit or run anything. It reads `CLAUDE.md` and the changed files, then checks 8 items: history integrity, `is_error` handling, input re-validation, cache-marker count, single tool source, MCP stdout, prompt routing for new tools, and API input checks. It reports `file:line: problem → failure scenario`.

It's a sub-agent rather than part of `CLAUDE.md` for two reasons. A review reads every backend file in full, and doing that in a separate context keeps the main session small. A reviewer with no edit tools also can't quietly "fix" what it finds.

**Dry run (10 Dec).** Sub-agent definitions load when a session starts, so the first run used the same instructions through Claude Code's built-in read-only `Explore` agent, against commit `810cd9b`. It took 53 s and 9 tool calls. Results:
- The caching change passed. 2 breakpoints; `withCacheMarker` never changes `history`.
- **It found a real bug that predates that commit** (see 3.3). I checked the bug against the code myself before accepting it.

### 2.4 MCP and permissions

- **`.mcp.json`** registers the project's own `weather` MCP server, so Claude Code can call the same four tools the web agent uses. On 26 Nov I asked how the MCP tools are exposed to Claude, then asked "what is the weather in delhi?" inside Claude Code. It uses the same code path as the app, without the agent loop.
- **`.claude/settings.local.json`** (git-ignored, mine only) allows `Skill(claude-api)`, `npm start`, `npx tsx *` and `BROWSER=none npm start`. Everything else still prompts for approval, including `git commit`, `npm install` and eval runs.

---

## 3. Human-in-the-loop audit

### 3.1 Prompt caching that didn't cache the conversation (1 Dec, logic + cost bug)

**What Claude produced.** I asked "Add cache control". Claude added a `cache_control` marker on the system block plus the top-level `cache_control` option. It said the top-level option would also cache the growing conversation. Its own check was a type-check plus two identical small API calls. Those showed 1,175 tokens read from cache on the second call, which looked like success.

**How it was caught.** I then ran `/run` to exercise the real server. Claude added a temporary `[TMP-CACHE]` usage log and sent three real chat turns. The log showed that only the tools and system prompt (1,795 tokens) were ever read from cache. The conversation was paid at full price, and that cost grew each turn:

| Step | Uncached input, before the fix | Uncached input, after the fix | Read from cache, after the fix |
|---|---|---|---|
| Turn 1, step 2 | 299 | 2 | 1,880 |
| Turn 2, step 2 | 736 | 2 | 2,224 |
| Turn 3, step 2 | not tested | 2 | 2,668 |

**Fix.** The top-level option was removed. `withCacheMarker()` (`server/agent.ts:73`) now puts the marker on a copy of the last message, so `history` never piles up breakpoints past the API limit of 4.

**My follow-ups.**
- I asked why `ephemeral` was used. Answer: it's the only cache type; the real choice is the TTL, 5 min or 1 h.
- I said "I don't see any changes". Claude showed `git diff` and the file's timestamp: the change was on disk; the most likely cause was a stale editor tab. The change was committed later, in `810cd9b` on 7 Dec.

**Fed back into:**
- `CLAUDE.md`: the caching invariant, and "claims about API behaviour need a real run".
- `typecheck.mjs`: the type-check is now automatic.
- `leftovers.mjs`: the `TMP-` and `_*.ts` checks, because the cleanup in this session was done by hand.

### 3.2 "Faster" that wasn't (7 Dec, performance claim)

My commit message for `810cd9b` says "added cache for faster implementation". When I prepared the assessment deck, I told Claude "do not assume anything and ask for approval wherever needed". So it measured instead of repeating the commit message:
- `npm run eval -- --runs 1` on the current code: **28/28 passed**.
- A/B against the pre-caching commit `0bb6736`, in a temporary git worktree. Same 4-turn conversation, run twice per side, 16 Claude calls per side.

| | Before caching | After caching |
|---|---|---|
| Input cost, 8 turns | $0.1145 | $0.0307 (−73%) |
| Wall time | 71.7 s | 72.0 s (no change) |

**Outcome.** I confirmed the correction. The deck says cost fell 73% and latency didn't change. The commit message is still wrong; I didn't rewrite history.

**Gaps Claude flagged.** These are small samples: 1 eval run per case and 16 calls per side, on live data. Claude also left every business-context and "before" value as a `[placeholder]` instead of guessing. It listed two small edits it made without explicit approval, and I chose to keep both.

**Fed back into:**
- `CLAUDE.md`: the "Docs and decks" rule and the measurement rule.
- Claude's project memory (`approval-before-assuming.md`): ask before inventing, get cost approval before live API runs.

### 3.3 Unanswered `tool_use` after `max_tokens` (10 Dec, found by the reviewer, open)

In `runAgent`, `history.push({ role: "assistant", content: res.content })` (`server/agent.ts:102`) runs before the `stop_reason` switch. The `max_tokens` branch (`:117`) returns without rolling back. If a reply is cut off while writing a tool call, history ends with an unanswered `tool_use`. On the next user message the API returns 400. The `catch` only rolls back to that turn's new `checkpoint` (`:127`), so the session fails on every request until `/api/reset`. This breaks the invariant `CLAUDE.md` now states.

The reviewer also flagged, with lower confidence, that an empty `end_turn` reply (`content: []`) would be stored and rejected on the next turn.

**Status:** I checked it against the code; it's not fixed yet. A fix would roll back to `checkpoint` in the `max_tokens` branch whenever `res.content` contains a `tool_use`, then add an eval case.

### 3.4 Issues Claude caught itself (18–30 Nov, not human-caught)

These came out of Claude's own testing and eval runs. I list them because they became invariants, not as examples of my review:

| Issue | Fix in code | Encoded as |
|---|---|---|
| "Paris, Texas" resolved to Paris, France | `geocode()` searches on the name before the comma and uses the rest as a country/region hint (`server/tools.ts:104`) | eval case `arg-city-country` |
| A failed request could leave an unanswered tool call | rollback to `checkpoint` (`server/agent.ts:88`, `:127`) | `CLAUDE.md` invariant |
| The model could mislabel AQI categories | `aqiCategory()` computes the EPA bands in code (`server/tools.ts:207`) | `CLAUDE.md` invariant |
| The faithfulness check read "10-13" as −13 and counted timestamp digits as known values | `NUMBER` regex lookbehind + timestamp stripping (`evals/run.ts:80-83`) | `run-evals` skill: "check the checker first" |

---

## 4. Architecture and workflow

```mermaid
flowchart TD
    Dev["Developer prompt"] --> CC["Claude Code via CodeMie"]
    CM["CLAUDE.md always loaded"] --> CC
    CC -->|on demand| SK["Skills: add-weather-tool, run-evals"]
    CC -->|Edit or Write| PRE{"PreToolUse guard-paths"}
    PRE -->|.env, build, lockfile| BLK["Blocked, exit 2"]
    PRE -->|allowed| ED["File edited"]
    ED --> POST{"PostToolUse tsc"}
    POST -->|type errors| CC
    POST -->|ok| REV["agent-reviewer sub-agent, read-only"]
    REV -->|findings| CC
    CC --> STOP{"Stop: TMP logs, debugger, scratch files"}
    STOP -->|leftovers| CC
    STOP -->|clean| HV["Human gate: /run on real server, evals, git diff"]
    HV -->|reject or correct| CC
    HV -->|approve| GIT["git commit to master"]
    GIT -. lessons .-> CM

    subgraph App["WeatherAgent runtime"]
        UI["React chat UI"] -->|POST /api/chat| API["Express: validation, rate limit"]
        API --> AG["Agent loop, claude-sonnet-5"]
        AG <-->|tool_use, tool_result| TL["tools.ts"]
        TL --> OM["Open-Meteo APIs"]
        MCP["MCP stdio server"] --> TL
    end

    HV -.->|exercises| UI
    CC -.->|.mcp.json| MCP
```

### Prompt to commit, step by step

1. I prompt Claude Code. `CLAUDE.md` is already in context; a skill loads only if the task matches it.
2. Every `Edit`/`Write` passes `guard-paths.mjs`. Every backend edit is type-checked by `typecheck.mjs`, and errors go straight back to Claude.
3. For changes to the agent loop, tools or caching, `agent-reviewer` reviews in its own read-only context.
4. Claude can't end its turn while debug leftovers exist (`leftovers.mjs`).
5. **Human gate (manual):**
   - `/run` against the real server for behaviour changes;
   - `/run-evals` (which I approve, since it costs money) for prompt or tool changes;
   - reading `git diff` before I commit.
   Claude doesn't commit unless I ask.
6. When I correct something, it goes back into `CLAUDE.md`, a hook or a skill (the dashed "lessons" edge).
