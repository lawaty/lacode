import { test } from "node:test"
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))

// Import AGENTS from the TS source, following the repo's pattern
const { AGENTS } = await import(join(HERE, "..", "src", "agents.ts"))
const { buildInstructionModel, extractSection } = await import(join(HERE, "..", "src", "lib", "render", "model.ts"))

test("buildInstructionModel sections ids", () => {
  const model = buildInstructionModel()
  const expectedIds = [
    "intro",
    "map-check",
    "map-maintenance",
    "critique",
    "roles",
    "commands",
    "adapter-note",
  ]
  assert.deepEqual(model.sections.map(s => s.id), expectedIds)
})

test("map-check body equals extractSection result", () => {
  const model = buildInstructionModel()
  const expectedBody = extractSection(AGENTS.explore.prompt, "# Repository context map")
  assert.strictEqual(model.sections.find(s => s.id === "map-check")?.body, expectedBody)
  // must not leak into maintenance section
  assert.ok(!expectedBody.includes("# Map maintenance"), "map-check must end before Map maintenance heading")
  assert.ok(!expectedBody.includes("Never edit `.lacode/context/` files — the cartographer updates the map"), "map-check must not contain the moved maintenance rule")
})

test("critique body does not contain marker but contains critique text", () => {
  const model = buildInstructionModel()
  const critiqueSection = model.sections.find(s => s.id === "critique")
  assert.ok(critiqueSection, "critique section must exist")
  assert.ok(!critiqueSection?.body.includes("<!-- lacode:prompt-critique:v1 -->"), "must not contain marker line")
  assert.ok(critiqueSection?.body.length > 0, "must contain critique text")
})

test("map maintenance bodies: auto/delegate/inline", () => {
  const model = buildInstructionModel()
  const autoFromExplore = extractSection(AGENTS.explore.prompt, "# Map maintenance")
  assert.strictEqual(model.mapMaintenanceAuto, autoFromExplore)
  assert.strictEqual(model.sections.find(s => s.id === "map-maintenance")?.body, model.mapMaintenanceAuto)
  assert.ok(model.mapMaintenanceAuto.includes("Never edit `.lacode/context/`"), "auto keeps the moved rule")

  assert.ok(model.mapMaintenanceDelegate.includes("Only the `lacode-context` subagent writes the repository context map (`.lacode/context/`)"))
  assert.ok(model.mapMaintenanceDelegate.includes("delegate the update before you finish"))
  assert.ok(!model.mapMaintenanceDelegate.includes("cartographer updates the map automatically"))

  assert.ok(model.mapMaintenanceInline.includes("You are the cartographer here"))
  assert.ok(model.mapMaintenanceInline.includes("no LaCode hook and no"))
  assert.ok(model.mapMaintenanceInline.includes("`context` subagent"))
  assert.ok(model.mapMaintenanceInline.includes("`.lacode/context/`"))
  assert.ok(model.mapMaintenanceInline.includes("`.opencode/context/`"))
  assert.ok(model.mapMaintenanceInline.includes("Move its files to"))
  assert.ok(model.mapMaintenanceInline.includes("mandatory pointer `— See <path>[ §Section]`, `(verified YYYY-MM-DD)`, each"), "inline pointer example must match canonical form (no stray backslashes)")
  assert.ok(!model.mapMaintenanceInline.includes("\\`path\\`"), "inline pointer must not contain literal backslashes before inner backticks")
  assert.ok(!model.mapMaintenanceInline.includes("cartographer updates the map automatically"))
})

test("roles ids and prompts", () => {
  const model = buildInstructionModel()
  const expectedIds = ["build", "plan", "review", "ykb", "explore", "implement", "context"]
  assert.deepEqual(model.roles.map(r => r.id), expectedIds)
  for (let i = 0; i < expectedIds.length; i++) {
    const role = model.roles.find(r => r.id === expectedIds[i])
    assert.ok(role, `role ${expectedIds[i]} must exist`)
    assert.ok(role?.prompt.length > 0, `role ${expectedIds[i]} prompt must be non-empty`)
    assert.strictEqual(role?.prompt, AGENTS[expectedIds[i]].prompt, `role ${expectedIds[i]} prompt must match AGENTS[${expectedIds[i]}].prompt`)
  }
})

test("commands names", () => {
  const model = buildInstructionModel()
  const expectedNames = ["context-init", "context-update", "context-review"]
  assert.deepEqual(model.commands.map(c => c.name), expectedNames)
})

test("notPortable has exactly 5 names", () => {
  const model = buildInstructionModel()
  const expected = ["agent-instructions", "lacode-doctor", "pool", "pool-recheck", "reprocess-timeline"]
  assert.deepEqual(model.notPortable.map(n => n.name), expected)
  assert.strictEqual(model.notPortable.length, 5)
})

test("default contextDir and option override", () => {
  const model = buildInstructionModel()
  assert.strictEqual(model.contextDir, ".lacode/context")

  const withCustom = buildInstructionModel({ contextDir: "/custom/path" })
  assert.strictEqual(withCustom.contextDir, "/custom/path")
})
