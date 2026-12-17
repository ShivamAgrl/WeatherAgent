// Stop: refuses to finish while temporary debug logging, debugger statements or scratch scripts are left in the repo.
import fs from "fs";
import path from "path";

const input = JSON.parse(await new Response(process.stdin).text());
// Already blocked once this turn: let Claude stop rather than loop.
if (input.stop_hook_active) process.exit(0);
const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();

const problems = [];
for (const name of fs.readdirSync(path.join(root, "server"))) {
    if (!name.endsWith(".ts")) continue;
    fs.readFileSync(path.join(root, "server", name), "utf8").split("\n").forEach((line, i) => {
        if (line.includes("TMP-")) problems.push(`server/${name}:${i + 1}: temporary log "${line.trim().slice(0, 80)}"`);
        if (/^\s*debugger;?\s*$/.test(line)) problems.push(`server/${name}:${i + 1}: debugger statement`);
    });
}
for (const name of fs.readdirSync(root)) {
    if (/^_.*\.(ts|js|mjs)$/.test(name)) problems.push(`${name}: scratch script in repo root`);
}

if (problems.length > 0) {
    console.error(`Remove temporary debugging before finishing:\n${problems.join("\n")}`);
    process.exit(2);
}
