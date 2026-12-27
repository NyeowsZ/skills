#!/usr/bin/env node
// prompt-relay: blocking file relay between an orchestrator and an agent.
// prompt/input.md  = orchestrator -> agent
// prompt/output.md = agent -> orchestrator
// Each call writes (optionally), then BLOCKS until the other side saves, prints it, exits.
import fs from "node:fs";
import path from "node:path";

const EXIT_TIMEOUT = 2;
const POLL_MS = 300;
const SETTLE_MS = 250;

const argv = process.argv.slice(2);
let role = null;
let text = null;
let file = null;
let useStdin = false;
let timeoutSec = 600;
let dir = path.resolve(process.cwd(), "prompt");

for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  const next = () => argv[++i];
  if (a === "--orchestrate") { role = "orchestrate"; if (argv[i + 1] && !argv[i + 1].startsWith("--")) text = next(); }
  else if (a === "--agent") { role = "agent"; if (argv[i + 1] && !argv[i + 1].startsWith("--")) text = next(); }
  else if (a === "--file") file = next();
  else if (a === "--stdin") useStdin = true;
  else if (a === "--timeout") timeoutSec = Number(next());
  else if (a === "--dir") dir = path.resolve(next());
  else if (a === "--help" || a === "-h") { usage(); process.exit(0); }
  else { console.error(`Unknown argument: ${a}`); usage(); process.exit(1); }
}

function usage() {
  console.error(`Usage:
  node relay.mjs --orchestrate "prompt" | --file p.md | --stdin   write input.md, wait for output.md
  node relay.mjs --agent                                          wait for input.md (first call)
  node relay.mjs --agent "reply" | --file r.md | --stdin          write output.md, wait for next input.md
Options: --timeout <sec> (default 600)  --dir <path> (default ./prompt)
Exit codes: 0 ok, 1 usage error, 2 timeout`);
}

if (!role) { usage(); process.exit(1); }

async function readStdin() {
  if (process.stdin.isTTY) return null;
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  const s = Buffer.concat(chunks).toString("utf8");
  return s.length ? s : null;
}

if (file) text = fs.readFileSync(file, "utf8");
else if (text === null && useStdin) text = await readStdin();

const inPath = path.join(dir, "input.md");
const outPath = path.join(dir, "output.md");
const writePath = role === "orchestrate" ? inPath : outPath;
const watchPath = role === "orchestrate" ? outPath : inPath;

fs.mkdirSync(dir, { recursive: true });

const sig = (p) => {
  try { const s = fs.statSync(p); return `${s.mtimeMs}:${s.size}`; } catch { return "none"; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Snapshot BEFORE writing so a fast reply is never missed.
const before = sig(watchPath);

if (text !== null) {
  fs.writeFileSync(writePath, text, "utf8");
  console.error(`[relay] wrote ${path.relative(process.cwd(), writePath)} (${text.length} chars)`);
} else if (role === "orchestrate") {
  console.error("[relay] --orchestrate needs text, --file, or stdin");
  process.exit(1);
}

console.error(`[relay] waiting for ${path.relative(process.cwd(), watchPath)} (timeout ${timeoutSec}s)...`);
const deadline = Date.now() + timeoutSec * 1000;
while (Date.now() < deadline) {
  await sleep(POLL_MS);
  if (sig(watchPath) !== before) {
    // wait until the writer finished saving
    let last = sig(watchPath);
    await sleep(SETTLE_MS);
    while (sig(watchPath) !== last) { last = sig(watchPath); await sleep(SETTLE_MS); }
    process.stdout.write(fs.readFileSync(watchPath, "utf8"));
    process.stdout.write("\n");
    process.exit(0);
  }
}
console.log("TIMEOUT: no new content. Run the same command again to keep waiting.");
process.exit(EXIT_TIMEOUT);
