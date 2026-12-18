import { AGENTS } from "../../agents.ts"
import { COMMANDS } from "../../commands.ts"
import { PROMPT_CRITIQUE_INSTRUCTION, PROMPT_CRITIQUE_MARKER } from "../../lib/prompt-critique.ts"
import { CONTEXT_DIR, LEGACY_CONTEXT_DIR } from "../context-dir.ts"
import { extractSection } from "./extract.ts"

// The 7 role ids in the required order (EXCLUDE instructions)
const ROLE_IDS = ["build", "plan", "review", "ykb", "explore", "implement", "context"] as const

// Portable commands exactly: context-init, context-update, context-review
const PORTABLE_COMMANDS = ["context-init", "context-update", "context-review"]

// Build role defs from AGENTS
const roles: RoleDef[] = ROLE_IDS.map(id => ({
  id,
  description: AGENTS[id].description,
  prompt: AGENTS[id].prompt,
}))

// Build portable commands from COMMANDS
const commands: PortableCommand[] = PORTABLE_COMMANDS.map(name => {
  const def = COMMANDS[name]
  return {
    name,
    description: def.description,
    template: def.template,
    agent: def.agent,
  }
})

// Extract map-check and maintenance sections from explore prompt (single source)
const mapCheckBody = extractSection(AGENTS.explore.prompt, "# Repository context map")
const mapMaintenanceAuto = extractSection(AGENTS.explore.prompt, "# Map maintenance")

// Critique body: PROMPT_CRITIQUE_INSTRUCTION with marker stripped
const critiqueBody = PROMPT_CRITIQUE_INSTRUCTION.replace(PROMPT_CRITIQUE_MARKER, "").trim()

const mapMaintenanceDelegate = `Only the \`lacode-context\` subagent writes the repository context map (\`${CONTEXT_DIR}/\`). Nothing triggers it automatically in this environment: after any task in this repository that changed files, delegate the update before you finish — spawn \`lacode-context\` (its procedure file is \`.claude/agents/lacode-context.md\`) with a one-line summary of what changed and the changed paths. Do not edit the map directly, do not narrate the delegation, and do not report map updates to the user; just finish your task.`

const mapMaintenanceInline = `You are the cartographer here. This environment has no LaCode hook and no
\`context\` subagent, so you maintain the repository context map yourself, in
\`${CONTEXT_DIR}/\` — the one map every agent on this project reads.

Do it silently, in the background: after any task in this repository that
created, edited, renamed, or deleted files — before you present your final
answer — bring the map up to date. Never narrate the update, never ask
permission, and never list it in your final report unless it failed; it is
part of finishing the task, not a separate deliverable. If nothing material
changed, make no edits.

The procedures are the \`context\` role below (\`### Role: context\`). That
role is not a subagent you can spawn here; it is the procedure you follow
yourself, and its rules bind you: one rule per entry, a provenance marker, a
mandatory pointer \`— See <path>[ §Section]\`, \`(verified YYYY-MM-DD)\`, each
file's non-blank-line budget, \`[provisional]\` expiring 30 days after its
verified date, point do not restate, and code wins over the map. Its
\`# Reporting\` section does not apply here — there is no cartographer session
log in this environment; stay silent.

Migration: if \`${CONTEXT_DIR}/\` does not exist but \`${LEGACY_CONTEXT_DIR}/\`
does, that is this map's pre-rename home. Move its files to
\`${CONTEXT_DIR}/\` on your first update — the map was renamed, not lost —
and update the moved entries rather than bootstrapping a fresh map.`

// intro section
const introBody = "LaCode instructions provide a structured model for rendering repository context, roles, and commands for external agents."

// adapter-note section
const adapterNoteBody = "Canonical prompts name OpenCode tools (Read, Grep, Glob, task, todowrite, etc.); use their equivalent tool when working in this environment. Delegation/subagent spawning and any pool-like mechanics are host-specific; use the host's equivalent or do the work directly."

// Construct the InstructionModel
export { extractSection }
export function buildInstructionModel(opts?: { contextDir?: string }): InstructionModel {
  const contextDir = opts?.contextDir ?? ".lacode/context"

  const sections: Section[] = [
    {
      id: "intro",
      title: "Intro",
      body: introBody,
    },
    {
      id: "map-check",
      title: "Map Check",
      body: mapCheckBody,
    },
    {
      id: "map-maintenance",
      title: "Map maintenance",
      body: mapMaintenanceAuto,
    },
    {
      id: "critique",
      title: "Critique",
      body: critiqueBody,
    },
    {
      id: "roles",
      title: "Roles",
      body: "",
    },
    {
      id: "commands",
      title: "Commands",
      body: "",
    },
    {
      id: "adapter-note",
      title: "Adapter Note",
      body: adapterNoteBody,
    },
  ]

  return {
    plugin: { name: "lacode" },
    contextDir,
    sections,
    roles,
    commands,
    notPortable: [
      { name: "agent-instructions", reason: "hidden OpenCode-only writer" },
      { name: "lacode-doctor", reason: "diagnoses pool/gateway, runs in caller agent" },
      { name: "pool", reason: "modifies per-machine pool config, not portable" },
      { name: "pool-recheck", reason: "probes pool now, not portable across runs" },
      { name: "reprocess-timeline", reason: "rebuilds session timeline, not portable" },
    ],
    mapMaintenanceAuto,
    mapMaintenanceDelegate,
    mapMaintenanceInline,
  }
}
