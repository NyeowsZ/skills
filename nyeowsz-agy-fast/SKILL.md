---
name: nyeowsz-agy-fast
description: Self-contained CLI wrapper for NyeowsZ/agy-fast (0.5.0). Batch code searches with (NL) line counts and enclosing scopes, multi-language symbol outlines, targeted slice reads, atomic multi-file edits (hunks, create, moveTo+hunks, delete, inline verify), and capped build/test checks on Linux/macOS/Windows without MCP plugin registration.
---

# nyeowsz-agy-fast

Zero-dependency skill bundle wrapping [NyeowsZ/agy-fast](https://github.com/NyeowsZ/agy-fast) (`v0.5.0`). Works anywhere **Node.js >= 20** is installed (no `npm install`, no MCP host plugin registration, optional `rg` fallback).

## When to use

| Situation | Command |
| :--- | :--- |
| Trace a known symbol (full `Lstart-Lend` span + signature + caller scopes) | `batch_search` (`type: "symbol"`) |
| Run `>=2` text/regex/glob/fuzzy/read-only `git` queries | `batch_search` (pack all queries in 1 call) |
| Inspect any `>300L` file or `>=2` unfamiliar multi-symbol files | `quick_outline` (then parallel ranged reads) |
| Combine outlines with 1–2 tiny (`<=120L`) slices | `read_slices` |
| Edit `>=2` files/hunks, `create`, `moveTo` (+ `hunks`), `delete`, or attach `verify` | `apply_edits` (all-or-nothing atomic) |
| Run `>=2` independent non-interactive shell commands | `run_checks` (`compact` or `full`) |

## Commands

Run via `node scripts/agy-fast-cli.mjs <command> '<json-args>'`:

- **`batch_search`**
  ```bash
  node scripts/agy-fast-cli.mjs batch_search '{"cwd":".","queries":[{"type":"glob","pattern":"src/**/*.ts"},{"type":"symbol","pattern":"runBatchSearch"}]}'
  ```
- **`quick_outline`**
  ```bash
  node scripts/agy-fast-cli.mjs quick_outline '{"cwd":".","paths":["src/mcp-server.ts","src/session-start.ts"]}'
  ```
- **`read_slices`**
  ```bash
  node scripts/agy-fast-cli.mjs read_slices '{"cwd":".","paths":["src/mcp-server.ts"],"lineRanges":[{"path":"package.json","start":1,"end":20}]}'
  ```
- **`apply_edits`** (supports `hunks`, `create`, `moveTo` combined with `hunks`, `delete: true`, and inline `verify`)
  ```bash
  node scripts/agy-fast-cli.mjs apply_edits '{"cwd":".","edits":[{"path":"src/a.ts","hunks":[{"target":"old","replacement":"new"}]},{"path":"src/old.ts","moveTo":"src/new.ts"},{"path":"src/drop.ts","delete":true}],"verify":"npm test"}'
  ```
- **`run_checks`**
  ```bash
  node scripts/agy-fast-cli.mjs run_checks '{"cwd":".","commands":["npm run typecheck","npm test"],"outputMode":"compact"}'
  ```
- **`snapshot`**
  ```bash
  node scripts/agy-fast-cli.mjs snapshot .
  ```
- **`list`**
  ```bash
  node scripts/agy-fast-cli.mjs list
  ```

## Optional `AGENTS.md` snippet

To ensure agents always reach for this skill in a repo, add this short block to `AGENTS.md`:

```md
## Tool Routing (`nyeowsz-agy-fast`)
- Use the `nyeowsz-agy-fast` skill (`scripts/agy-fast-cli.mjs`) when available:
  - `batch_search` (`type: "symbol"` for known identifiers; pack `>=2` searches/globs/git queries into 1 call)
  - `quick_outline` on `>300L` files or `>=2` unfamiliar files before reading line ranges
  - `apply_edits` for multi-file edits, `create`, `moveTo`, `delete`, or edit + `verify`
  - `run_checks` for `>=2` independent build/test/lint commands
```
