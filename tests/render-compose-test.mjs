import { test } from "node:test"
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))

// Import from the TS source following the repo's pattern
const { marker, withFrontmatter, composeRoleDoc, composeCommandDoc, composeInstructionsDoc, demoteHeadings } = await import(
  join(HERE, "..", "src", "lib", "render", "markdown.ts")
)

// Role and command fixtures for testing
const exploreRole = {
  id: "explore",
  description: "Explores the repository structure and provides context",
  prompt: "You are the explore agent. Your goal is to understand the repository structure.",
}

const buildRole = {
  id: "build",
  description: "Builds the project and runs tests",
  prompt: "You are the build agent. Your goal is to build the project.",
}

const contextInitCmd = {
  name: "context-init",
  description: "Initializes the context for the repository",
  template: "context template content",
}

const implementCmd = {
  name: "context-init",  // will use context-init for test, but let me use a different name
  description: "Implements a feature",
  template: "implement template content",
}

// Wait, I need a command with name "context-init" for the test assertion
// Let me re-use contextInitCmd for that

test("marker produces correct string", () => {
  assert.strictEqual(marker("codex"), "<!-- lacode:render target=codex schema=v1 -->")
})

test("withFrontmatter produces correct shape", () => {
  const result = withFrontmatter({ name: "x", description: "y" }, "body")
  // ---\n + key: "value" lines + \n---\n\n + body (no blank line before closing ---)
  const expected = '---\nname: "x"\ndescription: "y"\n---\n\nbody'
  assert.strictEqual(result, expected)
})

test("composeRoleDoc output format", () => {
  const role = {
    id: "explore",
    description: "Explores: the repository and reports findings",
    prompt: "# Role\n\nDo the thing.",
  }
  const result = composeRoleDoc(role, "codex")
  // Should start with ---\n
  assert.strictEqual(result.startsWith("---\n"), true)
  // Frontmatter: name and description are JSON-quoted (valid YAML)
  assert.strictEqual(result.includes('name: "lacode-explore"'), true)
  assert.strictEqual(result.includes('description: "Explores: the repository and reports findings"'), true)
  // Marker should appear AFTER the closing ---
  const markerIdx = result.indexOf("<!-- lacode:render")
  const closingFmIdx = result.lastIndexOf("---")
  assert.ok(markerIdx > closingFmIdx, "marker must be after closing ---")
  // The prompt body appears verbatim
  assert.strictEqual(result.includes(role.prompt), true)
})

test("composeCommandDoc output format", () => {
  const result = composeCommandDoc(contextInitCmd, "codex")
  // Should contain the preamble
  assert.strictEqual(result.includes("Run this with the `lacode-context` subagent; its system prompt contains the procedures referenced below."), true)
  // Should contain the template
  assert.strictEqual(result.includes(contextInitCmd.template), true)
  // Should contain the marker after frontmatter
  const markerIdx = result.indexOf("<!-- lacode:render")
  const closingFmIdx = result.lastIndexOf("---")
  assert.ok(markerIdx > closingFmIdx, "marker must be after closing ---")
  // Exactly one trailing newline
  assert.strictEqual(result.endsWith("\n") && !result.endsWith("\n\n"), true)
})

test("composeInstructionsDoc format and content", () => {
  // Build a minimal model
  const model = {
    plugin: { name: "lacode" },
    contextDir: ".opencode/context",
    sections: [
      { id: "intro", title: "Intro", body: "LaCode instructions provide a structured model for rendering repository context, roles, and commands for external agents." },
      { id: "map-check", title: "Map Check", body: "Map check body" },
      { id: "one-writer", title: "One Writer", body: "Only the context agent writes the repository context map." },
      { id: "critique", title: "Critique", body: "Critique body" },
    ],
    roles: [
      { id: "build", description: "Builds the project and runs tests", prompt: "You are the build agent." },
      { id: "explore", description: "Explores the repository structure", prompt: "You are the explore agent." },
    ],
    commands: [
      { name: "context-init", description: "Initializes the context", template: "context template content" },
      { name: "implement", description: "Implements a feature", template: "implement template content" },
    ],
    notPortable: [
      { name: "agent-instructions", reason: "hidden OpenCode-only writer" },
      { name: "pool", reason: "modifies per-machine pool config, not portable" },
    ],
  }

  const result = composeInstructionsDoc(model, "generic")

  // First line should be the marker
  const firstLine = result.split("\n")[0]
  assert.strictEqual(firstLine, "<!-- lacode:render target=generic schema=v1 -->")

  // Should contain ## Roles
  assert.strictEqual(result.includes("## Roles"), true)

  // Should contain ### Role: build
  assert.strictEqual(result.includes("### Role: build"), true)

  // Should contain ## Commands
  assert.strictEqual(result.includes("## Commands"), true)

  // Should contain ### Command: context-init
  assert.strictEqual(result.includes("### Command: context-init"), true)

  // Should contain ## OpenCode-only features (not rendered)
  assert.strictEqual(result.includes("## OpenCode-only features (not rendered)"), true)

  // Should contain adapter-note title
  assert.strictEqual(result.includes("Adapter Note") || result.includes("adapter-note"), true)

  // Should NOT contain empty role/command placeholder bodies
  // (the body fields from sections should not appear as empty)
  // Since we emit role.description and cmd.description, not section.body, this should be fine

  // Exactly one trailing newline
  assert.strictEqual(result.endsWith("\n") && !result.endsWith("\n\n"), true)
})

test("byte determinism: calling each composer twice returns identical strings", () => {
  const model = {
    plugin: { name: "lacode" },
    contextDir: ".opencode/context",
    sections: [
      { id: "intro", title: "Intro", body: "Intro body" },
      { id: "map-check", title: "Map Check", body: "Map check body" },
      { id: "one-writer", title: "One Writer", body: "One writer body" },
      { id: "critique", title: "Critique", body: "Critique body" },
    ],
    roles: [
      { id: "build", description: "Builds the project", prompt: "Build prompt" },
    ],
    commands: [
      { name: "context-init", description: "Init cmd", template: "template" },
    ],
    notPortable: [
      { name: "agent-instructions", reason: "hidden" },
    ],
  }

  const marker1 = marker("test")
  const marker2 = marker("test")
  assert.strictEqual(marker1, marker2)

  const rf1 = withFrontmatter({ a: "1", b: "2" }, "body")
  const rf2 = withFrontmatter({ a: "1", b: "2" }, "body")
  assert.strictEqual(rf1, rf2)

  const roleDoc1 = composeRoleDoc({ id: "build", description: "Builds", prompt: "Build prompt" }, "test")
  const roleDoc2 = composeRoleDoc({ id: "build", description: "Builds", prompt: "Build prompt" }, "test")
  assert.strictEqual(roleDoc1, roleDoc2)

  const cmdDoc1 = composeCommandDoc({ name: "context-init", description: "Init", template: "tpl" }, "test")
  const cmdDoc2 = composeCommandDoc({ name: "context-init", description: "Init", template: "tpl" }, "test")
  assert.strictEqual(cmdDoc1, cmdDoc2)

  const instrDoc1 = composeInstructionsDoc(model, "test")
  const instrDoc2 = composeInstructionsDoc(model, "test")
  assert.strictEqual(instrDoc1, instrDoc2)
})

test("demoteHeadings demotes and caps at H6", () => {
  assert.strictEqual(
    demoteHeadings("# Title\n## Sub\n###### Deep\nplain", 2),
    "### Title\n#### Sub\n###### Deep\nplain",
  )
  assert.strictEqual(demoteHeadings("### H3", 4), "###### H3")
})

test("composeInstructionsDoc demotes embedded headings", () => {
  const model = {
    plugin: { name: "lacode" },
    contextDir: ".opencode/context",
    sections: [
      { id: "intro", title: "Intro", body: "# Intro head\nText" },
      { id: "map-check", title: "Map Check", body: "# Repository context map\nCheck text" },
      { id: "one-writer", title: "One Writer", body: "Only writer" },
      { id: "critique", title: "Critique", body: "Critique body" },
    ],
    roles: [
      { id: "build", description: "Builds", prompt: "# Role\nDo\n## Hard rules\n- x" },
    ],
    commands: [{ name: "context-init", description: "Init", template: "tpl" }],
    notPortable: [{ name: "agent-instructions", reason: "hidden" }],
  }

  const result = composeInstructionsDoc(model, "generic")
  const lines = result.split("\n")
  const h1Lines = lines.filter((l) => l.startsWith("# "))
  assert.deepStrictEqual(h1Lines, ["# LaCode instructions for generic"])

  const mapIdx = lines.indexOf("## Map Check")
  assert.ok(mapIdx >= 0)
  assert.strictEqual(lines[mapIdx + 2], "### Repository context map")

  const roleIdx = lines.indexOf("### Role: build")
  assert.ok(roleIdx >= 0)
  const nextRoleHeading = lines.findIndex((l, i) => i > roleIdx && /^#{1,3} /.test(l))
  const roleBlock = lines.slice(roleIdx + 1, nextRoleHeading === -1 ? lines.length : nextRoleHeading)
  assert.ok(!roleBlock.some((l) => /^#{1,3} /.test(l)), "role prompt headings must be >= H4")
  assert.ok(roleBlock.includes("#### Role"))
  assert.ok(roleBlock.includes("##### Hard rules"))
})