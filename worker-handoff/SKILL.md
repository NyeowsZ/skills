---
name: worker-handoff
description: >-
  Opt-in orchestration workflow for reusing a single persistent execution worker
  (with MCP tools enabled for agy-fast batching) and performing manual context
  compaction via structured handoff briefs. ONLY activate when the user
  explicitly requests /worker-handoff or asks to follow the single-worker
  handoff workflow. NEVER activate automatically by default, since the user may
  mix models freely on other sessions.
compatibility: Antigravity (define_subagent, invoke_subagent, send_message, manage_subagents); optional agy-fast MCP tools
metadata:
  version: "1.0.0"
  standard: "agentskills.io"
---

# Single-Worker Handoff Workflow (Opt-In)

Reuse one persistent execution worker across tasks and compact its context
manually via a structured handoff brief.

## Activation & Model Policy

- **Strict opt-in only.** Never auto-activate this skill unless the user
  explicitly invokes `/worker-handoff` or asks for the single-worker handoff
  workflow.
- **Model selection.** Always use whichever model the user specifies (for
  example, `Gemini Helium (High)`, `Gemini Helium (Medium)`, etc.). If the user
  does not specify a model, ask or pass `inherit`. Never hardcode a single
  model permanently.

## Single Persistent Worker Mode

1. Check `manage_subagents(Action: "list")` first.
   - If an active `persistent-worker` already exists, reuse it.
   - Otherwise, define one via `define_subagent`:
     - `Name`: `persistent-worker`
     - `EnableMCPTools`: `true` (required so `agy-fast` tools—`batch_search`,
       `quick_outline`, `apply_edits`, `run_checks`—remain available)
     - `EnableWriteTools`: `true`
     - `EnableSubagentTools`: `false`
   - Invoke it once with `invoke_subagent` using the user's chosen model (or
     `inherit`).
2. Route all subsequent execution tasks to that single worker via
   `send_message`. Never spawn additional parallel workers unless the user
   explicitly asks.

## No Hardcoded Token Cutoff

- Never auto-rollover based on a fixed token count (no hardcoded 100k limit).
- Run compaction/handoff **only** when the user explicitly requests it (e.g.,
  "handoff worker", "compact worker", or `/worker-handoff`).
- If the user asks how large the worker's context is, check the worker's
  `transcript.jsonl` byte size (`~bytes / 4` tokens, excluding fixed front
  overhead) and report the estimate without forcing a rollover.

## Cache Warmth & Task Relevance Decision Matrix

Before delegating a new task to an existing worker, check
`<appDataDir>/brain/<worker-id>/.system_generated/logs/transcript.jsonl`:
compare `LastWriteTime` (or last entry timestamp) to now, plus byte size
(`~bytes / 4` rough tokens, excluding front overhead). Exact provider TTL varies,
so treat **~5 min** as the practical heuristic: **warm** `< ~4–5 min`, **cold**
`>= ~5 min`.

| Worker State | Task Relevance | Recommended Action |
| :--- | :--- | :--- |
| **Warm** (`< ~4–5 min`) | **Related** | **Reuse** via `send_message` (warm cache + full context). |
| **Cold** (`>= ~5 min`) | **Unrelated** | **Spawn fresh** (kill stale worker first; avoid cold re-ingest of irrelevant history). |
| **Cold** (`>= ~5 min`) | **Related** | **Handoff / Compact** if bulky (or reuse if still very small); flag cold state and ask/recommend when ambiguous, never force an auto-cutoff. |
| **Warm** (`< ~4–5 min`) | **Unrelated** | **Spawn fresh** if history is noisy/bulky; reuse only if still tiny. |

## Manual Handoff ("Compact") Sequence

1. **Extract Handoff Brief**
   - Message the active worker via `send_message` to write a dense, structured
     handoff brief (strictly `<= 60` lines) to
     `<artifactDir>/scratch/worker_handoff.md` containing:
     - Active workspace/repo paths and git branch/status
     - Exact files created/modified
     - Architecture invariants, rules, and conventions
     - Exact build/test/verify commands and latest pass/fail result
     - Open TODOs, gotchas, or pending decisions
2. **Retire Old Worker**
   - Once the worker confirms the brief is saved, terminate it via
     `manage_subagents(Action: "kill", ConversationIds: ["<old-id>"])` (logs
     and scratch files are preserved).
3. **Lazy vs. Immediate Replacement**
   - **With a next task:** Immediately invoke one fresh `persistent-worker` (on
     the user's chosen model) seeded with
     `<artifactDir>/scratch/worker_handoff.md` plus the next task.
   - **Standalone handoff (no next task yet):** Stop after retiring the old
     worker and report the handoff summary. Lazily spawn the fresh worker seeded
     with `worker_handoff.md` on the user's next delegated task so no cold-start
     turn is wasted while idle.

## Quick Verification

- Confirm `<artifactDir>/scratch/worker_handoff.md` exists and is `<= 60` lines.
- Confirm `manage_subagents(Action: "list")` shows at most 1 active worker.
