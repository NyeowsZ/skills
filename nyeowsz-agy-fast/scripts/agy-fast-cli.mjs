#!/usr/bin/env node
// Self-contained zero-dependency CLI wrapper for NyeowsZ/agy-fast tools
// (no MCP plugin registration or npm install required).
//
// Usage:
//   node scripts/agy-fast-cli.mjs <tool> '<json-args>'
//   node scripts/agy-fast-cli.mjs snapshot [cwd]
//   node scripts/agy-fast-cli.mjs list

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const mcpServerPath = path.join(__dirname, "dist", "mcp-server.mjs");
const sessionStartPath = path.join(__dirname, "dist", "session-start.mjs");

const [, , cmd, rawArgs] = process.argv;

if (!cmd || cmd === "--help" || cmd === "-h") {
  console.log(
    [
      "Usage: node scripts/agy-fast-cli.mjs <command> [json-args]",
      "",
      "Commands:",
      "  batch_search   '<json>'   Run symbol/def/refs/text/regex/glob/fuzzy/git queries",
      "  quick_outline  '<json>'   Extract multi-language symbol outlines across files",
      "  read_slices    '<json>'   Batch-extract outlines + tiny line slices",
      "  apply_edits    '<json>'   Atomic multi-file hunks, create, moveTo, delete + verify",
      "  run_checks     '<json>'   Run build/test/lint commands with capped output",
      "  snapshot       [cwd]      Print a fast workspace snapshot",
      "  list                      List available tool definitions",
    ].join("\n"),
  );
  process.exit(0);
}

if (cmd === "snapshot") {
  const cwd = rawArgs ? path.resolve(rawArgs) : process.cwd();
  const child = spawn(process.execPath, [sessionStartPath], {
    cwd,
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => (out += d));
  child.stderr.on("data", (d) => (err += d));
  child.on("close", (code) => {
    if (out) process.stdout.write(out);
    if (err) process.stderr.write(err);
    process.exit(code ?? 0);
  });
} else {
  if (!fs.existsSync(mcpServerPath)) {
    console.error(`Missing ${mcpServerPath}`);
    process.exit(1);
  }

  let parsedArgs = {};
  if (cmd !== "list" && rawArgs) {
    try {
      parsedArgs = JSON.parse(rawArgs);
    } catch (e) {
      console.error(`Invalid JSON arguments: ${e.message}`);
      process.exit(1);
    }
  }

  const child = spawn(process.execPath, [mcpServerPath], {
    cwd: process.cwd(),
    stdio: ["pipe", "pipe", "pipe"],
  });

  let stdoutBuf = "";
  let stderrBuf = "";
  child.stderr.on("data", (d) => (stderrBuf += d));

  const send = (msg) => child.stdin.write(JSON.stringify(msg) + "\n");

  const finish = (code) => {
    child.stdin.end();
    child.kill();
    if (code !== 0 && stderrBuf) process.stderr.write(stderrBuf);
    process.exit(code);
  };

  child.stdout.on("data", (chunk) => {
    stdoutBuf += chunk.toString("utf8");
    const lines = stdoutBuf.split("\n");
    stdoutBuf = lines.pop() ?? "";
    for (const line of lines) {
      if (!line.trim()) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (msg.id === 1) {
        send({ jsonrpc: "2.0", method: "notifications/initialized" });
        if (cmd === "list") {
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        } else {
          send({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: { name: cmd, arguments: parsedArgs },
          });
        }
      } else if (msg.id === 2) {
        if (msg.error) {
          console.error(JSON.stringify(msg.error, null, 2));
          finish(1);
          return;
        }
        if (cmd === "list") {
          const names = (msg.result?.tools ?? []).map(
            (t) => `- ${t.name}: ${(t.description ?? "").split("\n")[0]}`,
          );
          console.log(names.join("\n"));
        } else {
          const content = msg.result?.content ?? [];
          for (const item of content) {
            if (item.type === "text") console.log(item.text);
            else console.log(JSON.stringify(item));
          }
          if (msg.result?.isError) {
            finish(1);
            return;
          }
        }
        finish(0);
      }
    }
  });

  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "nyeowsz-agy-fast-cli", version: "0.5.0" },
    },
  });
}
