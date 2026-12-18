// Slash commands as DATA, injected through the config hook.
//
// Like the agents, the templates are inline strings rather than pointers at
// `commands/*.md`: the injected form has to survive being resolved from a
// node_modules directory the package does not control, and `$ARGUMENTS` is
// substituted by opencode, not by us.
//
// The context commands delegate to `context`, a pooled agent: spawning it
// borrows a slot and the pool's own load balancing applies. `/lacode-doctor`
// deliberately does not — it diagnoses the pool and the gateway, so it runs in
// the caller's own agent instead of spending one of the slots under test.
//
// ---------------------------------------------------------------------------
// MERGE-WITHOUT-CLOBBER (US-16)
// ---------------------------------------------------------------------------
//
// A command name that already exists in the user's config is left untouched. A
// user who wrote their own `/context-update` keeps it; this set only fills the
// names nobody has taken.

import { AGENT_INSTRUCTIONS_COMMAND, AGENT_INSTRUCTIONS_WRITER } from "./lib/agent-instructions.ts"
import { USER_MODELS_TXT, MAX_WEIGHT } from "./lib/pool.ts"
import { CONTEXT_DIR, LEGACY_CONTEXT_DIR } from "./lib/context-dir.ts"
import { pauseLedgerPath } from "./lib/pause.ts"

export type CommandDef = {
  template: string
  description?: string
  agent?: string
  model?: string
  subtask?: boolean
}

export const COMMANDS: Record<string, CommandDef> = {
  "context-init": {
    description:
      `Bootstrap the repository context map (${CONTEXT_DIR}/) via the context agent.`,
    agent: "context",
    subtask: true,
    template: `Bootstrap the repository context map.

If \`${CONTEXT_DIR}/\` already exists, do NOT start over — verify and refresh
it in place (correct stale entries, fill gaps) using the review procedure in
your system prompt.

If \`${CONTEXT_DIR}/\` does not exist but \`${LEGACY_CONTEXT_DIR}/\` does, move the legacy map there first (the map was renamed, not lost) and treat this as an incremental update of the moved map — preserve and re-verify its entries rather than starting over.

Otherwise follow the bootstrap procedure in your system prompt: progressive
exploration (README → existing docs → manifests → top-level structure → build
and framework config → entry points → selective source), then write the five
navigation files inside their line budgets, using the entry schema (provenance
marker, rule of at most three lines, \`— See <path>[ §Section] (verified
YYYY-MM-DD)\`), plus vocab.md as a bounded dictation vocabulary — a single
\`# Vocabulary\` heading with at most 40 \`- term\` lines and no explanations,
links, or nested bullets.

Remember: write conclusions, not inventories. Point at the project's existing
documentation instead of restating it. Run the drift pass and report a
contradiction rather than silently choosing a side.

Report what you created or updated, what you deliberately left out, and
anything that contradicts the code or existing docs.`,
  },

  "context-update": {
    description:
      `Incrementally update ${CONTEXT_DIR}/ after recent work via the context agent.`,
    agent: "context",
    subtask: true,
    template: `Incremental context update.

Focus: $ARGUMENTS

If no focus was given, establish the recent work yourself (git status, git
diff, git log) and start from those changed files plus their immediate
architectural neighborhood.

If \`${CONTEXT_DIR}/\` does not exist but \`${LEGACY_CONTEXT_DIR}/\` does, move the legacy map there first (the map was renamed, not lost) and treat this as an incremental update of the moved map.

Follow the incremental-update procedure in your system prompt: update a
navigation context file only if this work introduced or revealed information that will
materially help future agents — a new boundary or module, a new or moved
canonical entry point, a changed workflow, a new convention, an architectural
decision, a new dependency between subsystems, a renamed or moved subsystem,
or an invariant not yet recorded.

Also ensure \`${CONTEXT_DIR}/vocab.md\` exists; create it if missing, and refresh it only when project terminology or names changed (keep it within the 40-term \`- term\` cap) — do not touch it for unrelated code edits. Do not edit documentation just because source files changed. No
timestamp-only edits. If nothing material changed and vocab is already current, make no edits and report
"no update needed".

Every new or changed entry uses the schema in your system prompt and stays
under the file's line budget. If a file is already over budget, consolidate
before adding.`,
  },

  "context-review": {
    description:
      `Audit ${CONTEXT_DIR}/ for staleness, contradictions, excess size, duplication, and missing entry points.`,
    agent: "context",
    subtask: true,
    template: `Context review.

Follow the review procedure and entry schema in your system prompt. Everything
outside \`${CONTEXT_DIR}/\` is read-only for this run. Do not modify source
code under any circumstances.
If \`${CONTEXT_DIR}/\` does not exist but \`${LEGACY_CONTEXT_DIR}/\` does, read the legacy map as fallback (it is the pre-rename home; move it to \`${CONTEXT_DIR}/\` first if you need to fix entries).

Audit the context files for:

- schema — every entry has one provenance marker, at most three lines, a
  pointer, and a \`(verified YYYY-MM-DD)\` date
- budget — every file is within its non-blank-line cap; consolidate rather
  than exceed it
- stale information — verify claims against the actual code and the cited page
- contradictions between context files, or between the map and a page — mark
  \`[disputed]\` and report both sides; never silently prefer one
- dangling pointers — every cited path and §section must exist
- unarchived content — an entry with no source in the tree; report it and keep
  it, because it may be the only copy
- restatement — a table, a fenced block, or a long verbatim span copied from a
  page
- duplicated information — one canonical place per fact; link to the
  project's own docs rather than restating them
- missing canonical entry points for significant subsystems
- unsupported assumptions — anything that is not \`[binding]\` or \`[disputed]\`
  should be \`[provisional]\`
- vocab.md — a single \`# Vocabulary\` heading, at most 40 terms, one \`- term\`
  per line, with no explanations, links, dates, or nested bullets

Fix what you find in \`${CONTEXT_DIR}/\` only, then report: findings, fixes,
and anything you could not verify.`,
  },

  [AGENT_INSTRUCTIONS_COMMAND]: {
    description:
      "Apply a client instruction to the project's AGENTS.md. Client-only — runs the instructions agent, the only writer of that file.",
    agent: AGENT_INSTRUCTIONS_WRITER,
    subtask: true,
    template: `Apply this instruction to the project's \`AGENTS.md\`, and edit only that file:

$ARGUMENTS

Follow the rules for the file in your system prompt, then report what you changed.`,
  },

  "lacode-doctor": {
    description:
      "Check the LaCode setup — pool slots, model resolution, and the OmniRoute gateway. Report only; changes nothing.",
    template: `Diagnose this machine's LaCode setup. Report only; change nothing.

Print one PASS/FAIL line per check below, with the exact fix for any FAIL.

1. Pool status — call the \`pool_status\` tool. Report the slot list, each
   slot's load against its ceiling, and which models
   are cooling.

2. OmniRoute configured — inspect the \`@lawaty/lacode\` plugin options in the
   user's opencode config for an \`omniroute\` block with \`enabled: true\`. If it
   is absent or disabled, print the two OmniRoute checks below as "not
   configured" and stop after the pool section.

3. Gateway reachable — when omniroute is configured, request its model list
   (\`GET <baseURL>/v1/models\`, default baseURL \`http://localhost:20128/v1\`)
   and report reachable or not. On failure, say plainly: start OmniRoute BEFORE
   opencode, then restart opencode — provider registration is per-run. To make
   that durable, run \`omniroute autostart enable\` (OmniRoute's own autostart;
   LaCode never starts the gateway itself).

4. Slots resolve — for every pool slot whose provider is \`omniroute\`, confirm
   the model id is one the gateway advertises AND is registered. The known
   trap: an id that is a valid gateway route but is NOT in the plugin's
   \`omniroute.models\` allowlist fails with
   \`ProviderModelNotFoundError: Model not found\`; the fix is to add that id to
   the \`models\` array, or set it as \`combo\` — the combo id is registered
   whether or not the gateway advertises it, so it needs no allowlist entry.

Change nothing. Print a final one-line summary of failures.`,
  },

  "pool": {
    description:
      "Modify this machine's LaCode pool from a short instruction — the shared free-model slot table in ~/.config/lacode/pool.txt. Picked up live; no restart.",
    template: `Apply this change to the LaCode pool on this machine:

$ARGUMENTS

The pool is ONE global slot table shared by every pooled base (explore, implement, context) — there are no per-base model lists, so "put X on explore" means "give X a slot", not a per-base override.

1. Establish the baseline. Read \`${USER_MODELS_TXT}\`. If it is absent, the pool is resolving from the bundled preset \`presets/free-tier.json\`; read that file to learn what is in effect. Call the \`pool_status\` tool only if you need live load or cooldown state.

2. Resolve the instruction above into a target slot table. These are the rules the loader enforces — never write a file that breaks one:
   - one slot per line: \`<provider>/<model-id>  [weight]  [ceil:<max-parallel>]  [c:<context>]  [b:<bucket>]\`
   - any number of slots; a model may appear on more than one line, and each line is its own slot with its own budget
   - weight is optional (default 1) and must be a number in (0, ${MAX_WEIGHT}]. It is the slot's per-pass budget — how many concurrent sessions one pass may add. The pool's total capacity is the sum of the ceilings (which equals the sum of the weights when no ceiling is set). NOT a priority; pick order follows line order.
   - \`ceil:<max-parallel>\` is optional and is the slot's hard concurrency cap (its max parallel sessions). It must be at least the weight; later passes deepen a slot toward it after every slot has had its weight. Absent means the ceiling equals the weight (one pass).
   - the file is ONE ordered list: a later slot is the implicit fallback for the ones before it and is used only when every earlier usable slot is at its weight. Do not add a separate fallback section; a legacy \`# --- fallback ---\` marker is ignored and its entries are ordered with the rest.
   - \`#\` starts a comment (whole-line or trailing); blank lines are ignored.
   If the instruction names a model ambiguously, stop and ask rather than guessing.

3. Write the WHOLE file, not a patch. This file is an override, not an edit target: any slot you drop disappears, and slot numbers are line positions, so a partial write silently renumbers slots. Keep the existing comment header. If the write fails on a missing directory, create \`~/.config/lacode\` first and retry.

4. Report the before → after slot table and the resolved path. The running process watches the pool files: it reloads the table, re-binds the variant agents and validates every slot, so no restart is needed. If a slot names a model the provider does not serve, it will be benched and named in the log and toast — report that instead of claiming the swap succeeded.

Two traps that fail silently, so check and state them explicitly:
- A slot's provider must already exist in the user's opencode config, or that slot cannot resolve at all. If the instruction adds a model on a provider that is not configured, say so.
- If a slot model is \`omniroute/<id>\`, that id must also appear in the plugin's \`omniroute.models\` allowlist (or be the \`combo\` id, which needs no entry) — otherwise the pool resolves and every spawn fails with \`ProviderModelNotFoundError\`.
- A provider \`whitelist\` is an allowlist, and the plugin appends your model to it at config time. Nothing for you to do there.

If the instruction is to RESET or REVERT rather than to change models, delete \`${USER_MODELS_TXT}\` instead, and report that the pool falls back to the bundled preset — the running process picks that up automatically too.

Change nothing else. In particular do not touch \`presets/free-tier.json\`, \`~/.config/lacode/pool.json\`, \`FALLBACK_SLOTS\` in \`src/lib/pool.ts\`, or \`tests/models-snapshot.json\`: this command owns the per-machine override and nothing else.`,
  },
  "pool-recheck": {
    description:
      "Probe the pool now — re-admit benched models that answer, keep the ones still limited, and bench a model the provider no longer serves.",
    template: `Probe the LaCode pool now and report the result. Run inline; do not spawn a subagent and do not edit the pool.

$ARGUMENTS

- If the text above names one or more models, call the \`pool_recheck\` tool with those ids in \`models\` (provider/model-id).
- Otherwise call \`pool_recheck\` with no arguments; it probes every model that is currently cooling.

Report the tool's output as it came back, then add one short line naming what changed: re-admitted, still limited, or benched because the provider does not serve the model. If a model was benched as \`model-missing\`, say so and name the replacement in \`~/.config/lacode/pool.txt\` — but change nothing yourself.`,
  },

  // `agent: "implement"` is a subagent, so without `subtask: false` this command
  // would run in a child session and `timeline_reprocess` would rebuild the
  // child's timeline instead of the caller's.
  "reprocess-timeline": {
    description: "Rebuild this session's timeline from its full transcript",
    agent: "implement",
    subtask: false,
    template: "Call the `timeline_reprocess` tool exactly once with no arguments. Then reply with only its output.",
  },

  "paused": {
    description: "List paused sub-agent tasks from the pause ledger.",
    template: `List paused sub-agent tasks from the LaCode pause ledger at \`${pauseLedgerPath()}\`.

Read that file (JSON Lines). Each line is a JSON object with fields: taskID, childSessionID, parentSessionID, callID, agent, prompt, cause, interruptedAt, resumedAt, handoffPath. Report every record that has no \`resumedAt\`, newest first by \`interruptedAt\`, showing taskID, childSessionID, agent, cause, a human-readable interruptedAt time, and \`handoffPath\` if present (where the activity snapshot is, so a fresh sub-agent can start from it), plus how to resume (\`/resume <taskID>\` to continue it, or \`/resume <taskID> <new instructions>\` to redirect a paused sub-agent with new instructions). Do not spawn a subagent and do not edit the pool or the ledger. If the file is missing or no records are unresumed, say there are no paused subagents.

$ARGUMENTS`,
  },

  "resume": {
    description:
      "Resume a paused sub-agent task by task_id, keeping its context; accepts optional new instructions after the task_id to redirect it.",
    template: `Resume a paused sub-agent task. Read the pause ledger at \`${pauseLedgerPath()}\` (JSON Lines).

The arguments are \`<task_id> [new instructions...]\`: the first token is the task_id, and any remaining text after it is the user's new instructions for that sub-agent.

$ARGUMENTS

If a task_id is given above, use the first token as \`task_id\` and the record's agent (if present) as \`subagent_type\`. First check the ledger record for that task_id:
- If a record exists and it already has \`resumedAt\` set, tell the user it was already resumed (show the resumedAt time) and ask before re-spawning; do not spawn unless the user explicitly confirms.
- If a record exists with no \`resumedAt\` (or no record exists for that task_id but the user still gave a task_id), proceed to resume by calling the \`task\` tool with that \`task_id\` (same session, full context). If the user supplied new instructions after the task_id, use those as the prompt to the sub-agent: "The user has new instructions for you: <instructions>. Continue from where you were interrupted with your existing context." If none were supplied, prompt it: "Continue from where you were interrupted. The previous run was stopped by the user; preserve your existing context and finish the task." Do not spawn a fresh task when a task_id is given.
- If the given task_id has no ledger record, say so and do not spawn.

If no task_id is given above, do not guess: read the pause ledger, list the unresumed records briefly and ask the user which task_id to resume.`,
  },
}

/** Add every command the user's config does not already define (US-16). */
export function applyCommands(
  cfg: Record<string, unknown>,
  commands: Record<string, CommandDef> = COMMANDS,
): { added: string[]; kept: string[] } {
  const target = (cfg.command ??= {}) as Record<string, CommandDef>
  const added: string[] = []
  const kept: string[] = []
  for (const [name, def] of Object.entries(commands)) {
    if (target[name] !== undefined) {
      kept.push(name)
      continue
    }
    target[name] = JSON.parse(JSON.stringify(def)) as CommandDef
    added.push(name)
  }
  return { added, kept }
}