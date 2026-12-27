---
name: prompt-relay
description: Blocking file relay so an orchestrator agent and a worker agent in different harnesses can hand prompts and replies to each other through prompt/input.md and prompt/output.md. Use when the user says to act as the orchestrator or as the agent of a prompt relay, or mentions prompt-relay.
---

# prompt-relay

Two agents (possibly in different harnesses) talk through two untracked files:

- `prompt/input.md`: orchestrator -> agent
- `prompt/output.md`: agent -> orchestrator

Every command **blocks** until the other side saves, prints the new content, then exits. That exit is what wakes you up. Always start the **agent** side first (only saves made after a command starts are seen).

Script: `node .agents/skills/prompt-relay/scripts/relay.mjs` (below: `relay`).

## Pick your role

**You are the orchestrator** (you give the work):
- `relay --orchestrate "prompt"` writes `input.md`, then waits for the agent's `output.md` and prints it.
- Long or multiline prompts: write them to a file and use `relay --orchestrate --file p.md`, or pipe it in with `--stdin` (stdin is only read when `--stdin` is passed). Avoid long quoted strings in PowerShell (`$` and quotes get mangled).

**You are the agent** (you do the work):
1. First call: `relay --agent` (no text). It waits and prints the orchestrator's prompt.
2. Do the work. Then reply with `relay --agent "reply"` (or `--file reply.md`). It writes `output.md` and waits for the next prompt.
3. Repeat step 2 until told to stop.

## Options and exit codes

- `--timeout <sec>` default 600. On timeout it prints `TIMEOUT: no new content...` and exits with code 2. Just run the same command again to keep waiting.
- `--dir <path>` default `./prompt`.
- Exit codes: 0 ok, 1 usage error, 2 timeout.
- Humans can also edit `input.md` or `output.md` by hand; any save triggers the waiting side.
- Run the command in the foreground (or with a long wait) so it can block; don't background it.
