import { AGENTS } from "../../agents.ts"
import { COMMANDS } from "../../commands.ts"
import { PROMPT_CRITIQUE_INSTRUCTION, PROMPT_CRITIQUE_MARKER } from "../../lib/prompt-critique.ts"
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

// Extract map-check section from explore prompt
const mapCheckBody = extractSection(AGENTS.explore.prompt, "# Repository context map")

// Critique body: PROMPT_CRITIQUE_INSTRUCTION with marker stripped
const critiqueBody = PROMPT_CRITIQUE_INSTRUCTION.replace(PROMPT_CRITIQUE_MARKER, "").trim()

// one-writer section prose
const oneWriterBody = `Only the \`context\` agent writes the repository context map (.opencode/context/).
Only the \`instructions\` agent writes AGENTS.md.
Other agents must not edit either file.`

// intro section
const introBody = "LaCode instructions provide a structured model for rendering repository context, roles, and commands for external agents."

// adapter-note section
const adapterNoteBody = "Canonical prompts name OpenCode tools (Read, Grep, Glob, task, todowrite, etc.); use their equivalent tool when working in this environment. Delegation/subagent spawning and any pool-like mechanics are host-specific; use the host's equivalent or do the work directly."

// Construct the InstructionModel
export { extractSection }
export function buildInstructionModel(opts?: { contextDir?: string }): InstructionModel {
  const contextDir = opts?.contextDir ?? ".opencode/context"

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
      id: "one-writer",
      title: "One Writer",
      body: oneWriterBody,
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
      { name: "image", reason: "image attachment, not portable across agents" },
      { name: "image-in-cb", reason: "clipboard image in comment body, not portable" },
    ],
  }
}
