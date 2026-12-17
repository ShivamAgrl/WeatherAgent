import fs from "fs";
import path from "path";
import { getSessionHistory, resetSession, runAgent } from "../server/agent";

// Code-only evals: runs each question through the real agent (live Claude + live Open-Meteo) and checks
// which tools were called, with what arguments, and whether the reply stays faithful to the tool data.
// Usage: npm run eval -- [--runs N] [--only <category>] [--case <id>]

interface Expect {
    tools?: string[];                 // every tool listed must be called
    anyTools?: string[];              // at least one must be called
    noTools?: boolean;                // no tool may be called
    minCalls?: number;                // minimum total tool calls
    parallel?: boolean;               // some step must request 2+ tools at once
    args?: { tool: string; input?: Record<string, unknown>; cityMatches?: string }[];
    replyMatches?: string[];          // reply must match at least one (case-insensitive regex)
    replyNotMatches?: string[];       // reply must match none
    faithful?: boolean;               // numbers with units in the reply must appear in the tool results
}

interface Case {
    id: string;
    category: string;
    question: string;
    allowToolErrors?: boolean;
    expect: Expect;
}

interface Call {
    name: string;
    input: any;
    isError: boolean;
    result: string;
}

interface Trace {
    calls: Call[];
    maxParallel: number;
}

function argValue(flag: string): string | undefined {
    const i = process.argv.indexOf(flag);
    return i >= 0 ? process.argv[i + 1] : undefined;
}

const RUNS = Math.max(1, Number(argValue("--runs") ?? 3));
const ONLY = argValue("--only");
const ONLY_CASE = argValue("--case");
const CONCURRENCY = 4;

// Reads the tool_use / tool_result blocks the agent left in the session history.
function extractTrace(history: any[] | undefined): Trace {
    const calls: Call[] = [];
    const byId = new Map<string, Call>();
    let maxParallel = 0;
    for (const m of history ?? []) {
        if (!Array.isArray(m.content)) continue;
        if (m.role === "assistant") {
            const uses = m.content.filter((b: any) => b.type === "tool_use");
            maxParallel = Math.max(maxParallel, uses.length);
            for (const u of uses) {
                const call: Call = { name: u.name, input: u.input, isError: false, result: "" };
                calls.push(call);
                byId.set(u.id, call);
            }
        } else {
            for (const b of m.content) {
                if (b.type !== "tool_result") continue;
                const call = byId.get(b.tool_use_id);
                if (!call) continue;
                call.isError = !!b.is_error;
                call.result = typeof b.content === "string" ? b.content : JSON.stringify(b.content);
            }
        }
    }
    return { calls, maxParallel };
}

// A "-" only counts as a minus sign when it doesn't follow a digit, so ranges like "10-13" don't yield -13.
const NUMBER = "(?<![\\w.])-?\\d+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?";
// Timestamps in tool results (e.g. 2026-11-25T13:00) are stripped so their digits don't count as known values.
const numbersIn = (text: string): number[] =>
    (text.replace(/\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2})?/g, "").match(new RegExp(NUMBER, "g")) ?? []).map(Number);

// Numbers the reply states with a unit (°, %, km/h, ...) or after "AQI". Heuristic: plain numbers, dates and times are ignored.
function claimedNumbers(reply: string): { value: number; context: string; around: string }[] {
    const out: { value: number; context: string; around: string }[] = [];
    const ctx = (m: RegExpMatchArray) => reply.slice(Math.max(0, m.index! - 15), m.index! + m[0].length + 5).replace(/\s+/g, " ");
    // 40 characters either side of the number, used to tell whether it is described as a difference.
    const around = (m: RegExpMatchArray) => reply.slice(Math.max(0, m.index! - 40), m.index! + m[0].length + 40);
    for (const m of reply.matchAll(/((?<![\w.])-?\d+(?:\.\d+)?|\d+(?:\.\d+)?)\s*(?:°|%|km\/h|mph|mm\b|inch|μg|µg)/gi)) out.push({ value: Number(m[1]), context: ctx(m), around: around(m) });
    for (const m of reply.matchAll(/AQI[^\d\n]{0,15}(\d{1,3})/gi)) out.push({ value: Number(m[1]), context: ctx(m), around: around(m) });
    return out;
}

// Words that signal the reply is stating a comparison (e.g. "a difference of about 4.6°C").
const DIFFERENCE_WORDS = /differ|warmer|cooler|hotter|colder|higher|lower|more|less|than|gap|apart|drop|rise|fall|change/i;

// True if `value` equals the gap between two known numbers (within rounding).
function isDifferenceOfKnown(value: number, known: number[]): boolean {
    const unique = [...new Set(known)];
    for (let i = 0; i < unique.length; i++) {
        for (let j = i + 1; j < unique.length; j++) {
            if (Math.abs(Math.abs(unique[i] - unique[j]) - Math.abs(value)) <= 0.5) return true;
        }
    }
    return false;
}

function check(c: Case, reply: string, trace: Trace): string[] {
    const fails: string[] = [];
    const e = c.expect;
    const names = trace.calls.map((x) => x.name);
    const got = `[${names.join(", ") || "none"}]`;

    if (e.noTools && names.length > 0) fails.push(`expected no tool calls, got ${got}`);
    for (const t of e.tools ?? []) if (!names.includes(t)) fails.push(`expected tool ${t}, got ${got}`);
    if (e.anyTools && !e.anyTools.some((t) => names.includes(t))) fails.push(`expected one of [${e.anyTools.join(", ")}], got ${got}`);
    if (e.minCalls && names.length < e.minCalls) fails.push(`expected at least ${e.minCalls} tool calls, got ${names.length}`);
    if (e.parallel && trace.maxParallel < 2) fails.push("expected parallel tool calls in one step, got none");

    for (const a of e.args ?? []) {
        const ok = trace.calls.some(
            (call) =>
                call.name === a.tool &&
                Object.entries(a.input ?? {}).every(([k, v]) => call.input?.[k] === v) &&
                (!a.cityMatches || new RegExp(a.cityMatches, "i").test(String(call.input?.city ?? ""))),
        );
        if (!ok) fails.push(`no ${a.tool} call with ${JSON.stringify({ ...a.input, ...(a.cityMatches && { city: `/${a.cityMatches}/` }) })}`);
    }

    if (e.replyMatches && !e.replyMatches.some((p) => new RegExp(p, "i").test(reply))) {
        fails.push(`reply matched none of: ${e.replyMatches.join(" | ")}`);
    }
    for (const p of e.replyNotMatches ?? []) if (new RegExp(p, "i").test(reply)) fails.push(`reply must not match /${p}/`);

    if (!c.allowToolErrors) {
        for (const call of trace.calls) if (call.isError) fails.push(`${call.name} returned an error: ${call.result.slice(0, 100)}`);
    }

    if (e.faithful) {
        const known = [...trace.calls.flatMap((call) => numbersIn(call.result)), ...numbersIn(c.question)];
        for (const { value, context, around } of claimedNumbers(reply)) {
            // Tolerance of 0.5 allows for rounding (22.5 -> "22" or "23").
            if (known.some((k) => Math.abs(k - value) <= 0.5)) continue;
            // A number the reply derives itself (e.g. "4.6°C warmer") is fine if it is the gap between two tool values.
            // Only checked when the wording says it is a comparison, so invented numbers can't pass as "differences".
            if (DIFFERENCE_WORDS.test(around) && isDifferenceOfKnown(value, known)) continue;
            fails.push(`reply states ${value} ("...${context}..."), which is not in the tool results`);
        }
    }
    return fails;
}

interface RunResult {
    caseId: string;
    run: number;
    failures: string[];
    reply: string;
}

async function runOnce(c: Case, run: number): Promise<RunResult> {
    const sessionId = `eval-${c.id}-${run}-${Math.random().toString(36).slice(2, 8)}`.slice(0, 64);
    try {
        const reply = await runAgent(sessionId, c.question);
        const failures = check(c, reply, extractTrace(getSessionHistory(sessionId)));
        return { caseId: c.id, run, failures, reply };
    } catch (err) {
        return { caseId: c.id, run, failures: [`runAgent threw: ${err instanceof Error ? err.message : String(err)}`], reply: "" };
    } finally {
        resetSession(sessionId);
    }
}

async function pool<T>(items: T[], size: number, fn: (item: T) => Promise<void>) {
    let next = 0;
    await Promise.all(
        Array.from({ length: size }, async () => {
            while (next < items.length) await fn(items[next++]);
        }),
    );
}

async function main() {
    let cases: Case[] = JSON.parse(fs.readFileSync(path.join(__dirname, "cases.json"), "utf8"));
    if (ONLY) cases = cases.filter((c) => c.category === ONLY);
    if (ONLY_CASE) cases = cases.filter((c) => c.id === ONLY_CASE);
    if (cases.length === 0) {
        console.error("No cases matched the given filters.");
        process.exit(2);
    }

    const jobs = cases.flatMap((c) => Array.from({ length: RUNS }, (_, i) => ({ c, run: i + 1 })));
    console.log(`Running ${cases.length} cases x ${RUNS} runs = ${jobs.length} agent runs (concurrency ${CONCURRENCY})...`);

    const results: RunResult[] = [];
    await pool(jobs, CONCURRENCY, async ({ c, run }) => {
        const r = await runOnce(c, run);
        results.push(r);
        process.stdout.write(r.failures.length === 0 ? "." : "F");
    });
    console.log("\n");

    // Per-case results, grouped by category.
    const categories = [...new Set(cases.map((c) => c.category))];
    let totalPass = 0;
    for (const cat of categories) {
        const inCat = cases.filter((c) => c.category === cat);
        const catRuns = results.filter((r) => inCat.some((c) => c.id === r.caseId));
        const catPass = catRuns.filter((r) => r.failures.length === 0).length;
        totalPass += catPass;
        console.log(`${cat}: ${catPass}/${catRuns.length} runs passed`);
        for (const c of inCat) {
            const rs = results.filter((r) => r.caseId === c.id).sort((a, b) => a.run - b.run);
            const pass = rs.filter((r) => r.failures.length === 0).length;
            console.log(`  ${pass === rs.length ? "PASS" : pass === 0 ? "FAIL" : "FLAKY"} ${c.id} (${pass}/${rs.length})`);
        }
    }

    const failed = results.filter((r) => r.failures.length > 0);
    if (failed.length > 0) {
        console.log("\n--- Failures ---");
        for (const c of cases) {
            const fs_ = failed.filter((r) => r.caseId === c.id);
            if (fs_.length === 0) continue;
            console.log(`\n[${c.id}] "${c.question}"`);
            for (const msg of new Set(fs_.flatMap((r) => r.failures))) console.log(`  - ${msg}`);
            console.log(`  reply (run ${fs_[0].run}): ${fs_[0].reply.replace(/\s+/g, " ").slice(0, 240)}`);
        }
    }

    console.log(`\nTotal: ${totalPass}/${results.length} runs passed (${Math.round((100 * totalPass) / results.length)}%)`);
    process.exit(failed.length > 0 ? 1 : 0);
}

main().catch((err) => {
    console.error(err);
    process.exit(2);
});
