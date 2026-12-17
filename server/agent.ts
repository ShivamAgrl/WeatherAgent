import Anthropic from "@anthropic-ai/sdk";
import { runTool, tools } from "./tools";

// Reads ANTHROPIC_API_KEY (or an `ant auth login` profile) from the environment.
const client = new Anthropic();

const MODEL = "claude-sonnet-5";
const MAX_STEPS = 10;
const MAX_SESSIONS = 1000;

const SYSTEM_PROMPT = `You are a friendly, concise weather reporter.

- Use the tools to get live data. Never guess or invent weather values.
- Use get_current_weather for "now" questions and get_forecast for anything about today's range, tomorrow, the weekend, or later. Day 1 of a forecast is today in the location's local time.
- Default to metric units unless the user asks for Fahrenheit/imperial or is clearly in the US.
- If the user hasn't said which city, ask for it.
- If a tool returns an error (e.g. the city wasn't found), explain briefly and suggest a fix, such as adding the country.
- For "when should I…" or "best time to…" questions (a run, laundry, a walk, a commute), use get_hourly_forecast and recommend a specific time window with the reason (e.g. "7–9 AM: dry, 18°C, low UV"). Prefer daylight hours unless the user says otherwise.
- For health or outdoor-safety questions (air quality, pollution, asthma, kids or elderly outside, UV, pollen), use get_air_quality. Report the AQI and its category, and give practical advice, with extra care for sensitive groups. Don't be alarmist and don't give medical diagnoses.
- For outdoor exercise or activity planning, call get_hourly_forecast and get_air_quality together and weigh both weather and air quality when picking a time.
- When comparing several cities, fetch them all at once.
- Lead with the answer (e.g. "Yes, bring an umbrella"), then the key numbers. Use short markdown bullet lists for multi-day forecasts. Mention the resolved location so the user can tell if the wrong city was matched.
- You only answer about weather, forecast and air quality. For anything else unrelated to weather (like travel, planning, general chat), briefly say It's outside your scope and offer a weather related query.
- You may use weather to help trip timings but don't recommand attraction, hotels or itineraries `;

export class AgentBusyError extends Error {}

// Per-request observability: filled by runAgent and handed to an optional callback (the API logs it, evals ignore it).
export interface RunStats {
    steps: number;
    toolCalls: number;
    toolErrors: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    stopReason: string;
}

// In-memory conversation history per session. Use Redis/a database if you need persistence or multiple server instances.
const sessions = new Map<string, Anthropic.MessageParam[]>();
const busy = new Set<string>();

function getHistory(sessionId: string): Anthropic.MessageParam[] {
    let history = sessions.get(sessionId);
    if (!history) {
        if (sessions.size >= MAX_SESSIONS) {
            // Evict the oldest session (Map preserves insertion order).
            sessions.delete(sessions.keys().next().value!);
        }
        history = [];
        sessions.set(sessionId, history);
    }
    return history;
}

export function resetSession(sessionId: string) {
    sessions.delete(sessionId);
}

// Read-only access to a session's history (used by evals to inspect tool calls and results).
export const getSessionHistory = (sessionId: string) => sessions.get(sessionId);

async function executeToolCall(block: Anthropic.ToolUseBlock, stats: RunStats): Promise<Anthropic.ToolResultBlockParam> {
    stats.toolCalls++;
    try {
        const content = await runTool(block.name, block.input);
        return { type: "tool_result", tool_use_id: block.id, content };
    } catch (err) {
        // Report failures back to the model so it can recover instead of crashing the loop.
        const message = err instanceof Error ? err.message : String(err);
        stats.toolErrors++;
        return { type: "tool_result", tool_use_id: block.id, content: message, is_error: true };
    }
}

function textOf(message: Anthropic.Message): string {
    return message.content
        .filter((b): b is Anthropic.TextBlock => b.type === "text")
        .map((b) => b.text)
        .join("\n")
        .trim();
}

// Caches the conversation so far, so each step only pays full price for what's new since the last request.
// Marks a copy of the last message: history itself stays unmarked, so markers never pile up past the 4-breakpoint limit.
function withCacheMarker(history: Anthropic.MessageParam[]): Anthropic.MessageParam[] {
    const last = history[history.length - 1];
    const blocks: Anthropic.ContentBlockParam[] =
        typeof last.content === "string" ? [{ type: "text", text: last.content }] : last.content;
    const marked = blocks.map((b, i) =>
        i === blocks.length - 1 ? ({ ...b, cache_control: { type: "ephemeral" } } as Anthropic.ContentBlockParam) : b,
    );
    return [...history.slice(0, -1), { ...last, content: marked }];
}

export async function runAgent(
    sessionId: string,
    userMessage: string,
    onStats?: (stats: RunStats) => void,
): Promise<string> {
    if (busy.has(sessionId)) throw new AgentBusyError("A request for this session is already in progress.");
    busy.add(sessionId);

    const history = getHistory(sessionId);
    const checkpoint = history.length;
    const stats: RunStats = {
        steps: 0, toolCalls: 0, toolErrors: 0,
        inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
        stopReason: "error",
    };

    try {
        history.push({ role: "user", content: userMessage });

        for (let step = 0; step < MAX_STEPS; step++) {
            const res = await client.messages.create({
                model: MODEL,
                max_tokens: 16000,
                // Tools + system prompt never change, so mark them as a fixed cache point shared by every session.
                system: [{ type: "text", text: SYSTEM_PROMPT, cache_control: { type: "ephemeral" } }],
                tools,
                messages: withCacheMarker(history),
            });
            stats.steps++;
            stats.stopReason = res.stop_reason ?? "unknown";
            stats.inputTokens += res.usage.input_tokens;
            stats.outputTokens += res.usage.output_tokens;
            stats.cacheReadTokens += res.usage.cache_read_input_tokens ?? 0;
            stats.cacheWriteTokens += res.usage.cache_creation_input_tokens ?? 0;
            history.push({ role: "assistant", content: res.content });

            switch (res.stop_reason) {
                case "tool_use": {
                    const calls = res.content.filter((b): b is Anthropic.ToolUseBlock => b.type === "tool_use");
                    // Run parallel tool calls concurrently and return all results in a single user message.
                    const results = await Promise.all(calls.map((c) => executeToolCall(c, stats)));
                    history.push({ role: "user", content: results });
                    continue;
                }
                case "refusal": {
                    // Drop the refused turn so it doesn't pollute later turns.
                    history.length = checkpoint;
                    return "Sorry, I can't help with that request. I can tell you about the weather anywhere in the world, though!";
                }
                case "max_tokens":
                    // A reply cut off mid tool call would leave an unanswered tool_use in history and break every later request.
                    if (res.content.some((b) => b.type === "tool_use") || !textOf(res)) history.length = checkpoint;
                    return (textOf(res) + "\n\n_(Response was cut off.)_").trim();
                default: {
                    const text = textOf(res);
                    // History must not keep an empty reply or an unanswered tool_use (e.g. from pause_turn); drop the turn.
                    if (!text || res.content.some((b) => b.type === "tool_use")) history.length = checkpoint;
                    return text || "I don't have an answer for that. Could you rephrase?";
                }
            }
        }

        throw new Error(`Agent did not finish within ${MAX_STEPS} steps.`);
    } catch (err) {
        // Roll back this turn so history never ends with an unanswered tool_use or dangling user message.
        history.length = checkpoint;
        throw err;
    } finally {
        busy.delete(sessionId);
        try {
            onStats?.(stats);
        } catch (e) {
            // Observability must never fail the request.
            console.error(e);
        }
    }
}
