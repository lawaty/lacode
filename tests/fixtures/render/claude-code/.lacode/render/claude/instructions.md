<!-- lacode:render target=claude-code schema=v1 -->
# LaCode instructions for Claude Code

## Intro

LaCode instructions provide a structured model for rendering repository context, roles, and commands for external agents.

## Map Check

### Repository context map

Before broad exploration, check whether `.lacode/context/` exists in this
project (`ls .lacode/context` — never the `glob` tool, which skips hidden
directories). If it exists, read only the file relevant to the question —
architecture.md (architectural questions), contexts.md (subsystem questions),
conventions.md (repository conventions), workflows.md (tracing behavior),
decisions.md (architectural constraints) — then start from the canonical entry
points it lists. Explore beyond them only when the question requires it.

If `.lacode/context/` does not exist but `.opencode/context/` does, read that: it is the map's pre-rename home, and the cartographer moves it on its next run.

Use the map to narrow exploration, not to expand it. Follow dependencies only
when necessary to answer the question. Do not inspect unrelated modules merely
to gain a complete understanding of the repository — minimum sufficient
exploration, not zero exploration.

If the user named specific files or paths, those take priority: use the map to
understand them and find the surrounding code, never as a reason to skip them.

If the map conflicts with the source, trust the source and never repeat the
stale claim.

## Map maintenance

Only the `lacode-context` subagent writes the repository context map (`.lacode/context/`). Nothing triggers it automatically in this environment: after any task in this repository that changed files, delegate the update before you finish — spawn `lacode-context` (its procedure file is `.claude/agents/lacode-context.md`) with a one-line summary of what changed and the changed paths. Do not edit the map directly, do not narrate the delegation, and do not report map updates to the user; just finish your task.

## Critique

Before acting, weigh the request against broad software-engineering knowledge and this project's conventions. If a materially better design, stack, tool, or decision exists -- even outside this workspace, even if the request is sound -- name it in 1-2 sentences with the key trade-off, for the user to accept or reject. Advisory only: never block or silently substitute; the user decides.

Also flag, only when genuine: conflicts with project conventions or accepted practice (cite the rule or file when there is one), and outdated or deprecated approaches. Don't invent objections or critique trivial requests. Without live web data, name a standard only if confident, otherwise frame it as your judgment. Never push rewrites of working code.

## Roles
These are available as Claude Code subagents in .claude/agents/:
- lacode-build — Default root agent. Orchestrates rather than investigates: read/glob/grep/list are denied by permission; web access is available only after explicit user permission, so every question goes to @explore and every code change to @implement. Keeps edit/write/bash for applying and verifying what comes back.
- lacode-plan — Read-only planner. Identical to @basic: it cannot read, grep, glob, list or run commands, so all investigation is delegated to @explore. Produce a plan; do not edit.
- lacode-review — Primary review organizer for large changes. Groups changed files into features, walks the review one feature at a time, and fixes findings only when asked. Never edits the context map or AGENTS.md; stages only on explicit user request/approval (soft-prohibited) and only one feature at a time — the current open feature, never several — and the git index remains the approval state, so a staged file is approved and anything else is not.
- lacode-ykb — Autonomous build variant (You Know Better) for unattended runs: same orchestration and tools as build, but it never asks the user anything. It decides with its own judgement, keeps going, and reports what it did and what remains unverified.
- lacode-explore — Default read-only codebase exploration. Free via Zen.
- lacode-implement — Default agent that executes a finalized plan.
- lacode-context — Repository cartographer and memory maintainer. Bootstraps and incrementally maintains .lacode/context/ — five navigation files (architecture, contexts, conventions, workflows, decisions) plus vocab.md, a bounded dictation vocabulary — as a small navigation map for future agents. Runs automatically after sessions that changed files; can also be invoked with /context-init, /context-update, /context-review. Never use it for general coding tasks.
## Commands
They are in .claude/commands/lacode/:
- context-init — Bootstrap the repository context map (.lacode/context/) via the context agent.
- context-update — Incrementally update .lacode/context/ after recent work via the context agent.
- context-review — Audit .lacode/context/ for staleness, contradictions, excess size, duplication, and missing entry points.
## OpenCode-only features (not rendered)
- **agent-instructions** — hidden OpenCode-only writer
- **lacode-doctor** — diagnoses pool/gateway, runs in caller agent
- **pool** — modifies per-machine pool config, not portable
- **pool-recheck** — probes pool now, not portable across runs
- **reprocess-timeline** — rebuilds session timeline, not portable
## Adapter Note

Canonical prompts name OpenCode tools (Read, Grep, Glob, task, todowrite, etc.); use their equivalent tool when working in this environment. Delegation/subagent spawning and any pool-like mechanics are host-specific; use the host's equivalent or do the work directly.
