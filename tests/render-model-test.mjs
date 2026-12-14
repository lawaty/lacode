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
    "one-writer",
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
})

test("critique body does not contain marker but contains critique text", () => {
  const model = buildInstructionModel()
  const critiqueSection = model.sections.find(s => s.id === "critique")
  assert.ok(critiqueSection, "critique section must exist")
  assert.ok(!critiqueSection?.body.includes("<!-- lacode:prompt-critique:v1 -->"), "must not contain marker line")
  assert.ok(critiqueSection?.body.length > 0, "must contain critique text")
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

test("notPortable has exactly 7 names", () => {
  const model = buildInstructionModel()
  const expected = ["agent-instructions", "lacode-doctor", "pool", "pool-recheck", "reprocess-timeline", "image", "image-in-cb"]
  assert.deepEqual(model.notPortable.map(n => n.name), expected)
  assert.strictEqual(model.notPortable.length, 7)
})

test("default contextDir and option override", () => {
  const model = buildInstructionModel()
  assert.strictEqual(model.contextDir, ".opencode/context")

  const withCustom = buildInstructionModel({ contextDir: "/custom/path" })
  assert.strictEqual(withCustom.contextDir, "/custom/path")
})
