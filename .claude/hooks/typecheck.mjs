// PostToolUse (Edit|Write): type-checks the backend after a server/*.ts edit and feeds errors back to Claude.
import { spawnSync } from "child_process";
import path from "path";

const input = JSON.parse(await new Response(process.stdin).text());
const root = process.env.CLAUDE_PROJECT_DIR || input.cwd || process.cwd();
const file = input.tool_input?.file_path;
if (!file) process.exit(0);

const rel = path.relative(root, path.resolve(root, file)).split(path.sep).join("/");
if (!/^server\/[^/]+\.ts$/.test(rel)) process.exit(0);

const tsc = path.join(root, "node_modules", "typescript", "bin", "tsc");
const res = spawnSync(process.execPath, [tsc, "--noEmit", "-p", "server/tsconfig.json"], { cwd: root, encoding: "utf8" });
if (res.status !== 0) {
    console.error(`Type-check failed after editing ${rel}:\n${(res.stdout + res.stderr).trim()}`);
    process.exit(2);
}
