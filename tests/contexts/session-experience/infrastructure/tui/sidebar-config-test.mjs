import { strict as assert } from "node:assert"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { after, test } from "node:test"

const DIR = mkdtempSync(join(tmpdir(), "lacode-sidebar-config-"))
after(() => rmSync(DIR, { recursive: true, force: true }))

const { SIDEBAR_SECTION_IDS, parseSidebarConfig, loadSidebarConfig } = await import("../../../../../src/contexts/session-experience/infrastructure/tui/sidebar-config.ts")

const defaultIds = [
  "context",
  "review-steps",
  "todo",
  "files",
  "review-files",
  "timeline",
  "mcp",
  "lsp",
  "pool-slots",
]

function ids(sections) {
  return sections.map((section) => section.id)
}

test("exports default section ids and metadata defaults", () => {
  assert.deepEqual([...SIDEBAR_SECTION_IDS], defaultIds)
  const result = parseSidebarConfig(undefined)
  assert.deepEqual(ids(result.sections), defaultIds)
  assert.deepEqual(result.warnings, [])
  assert.equal(result.source, "inline")
  assert.deepEqual(result.sections.map((s) => ({ id: s.id, enabled: s.enabled, open: s.open, order: s.order })), [
    { id: "context", enabled: true, open: true, order: 0 },
    { id: "review-steps", enabled: true, open: true, order: 1 },
    { id: "todo", enabled: true, open: true, order: 2 },
    { id: "files", enabled: true, open: true, order: 3 },
    { id: "review-files", enabled: true, open: true, order: 4 },
    { id: "timeline", enabled: true, open: true, order: 5 },
    { id: "mcp", enabled: true, open: false, order: 6 },
    { id: "lsp", enabled: true, open: false, order: 7 },
    { id: "pool-slots", enabled: true, open: false, order: 8 },
  ])
})

test("undefined/invalid raw falls back to defaults with warning for invalid type", () => {
  assert.deepEqual(parseSidebarConfig(undefined, "x").sections.map((s) => s.id), defaultIds)
  assert.deepEqual(parseSidebarConfig(null, "x").sections.map((s) => s.id), defaultIds)

  const invalid = parseSidebarConfig("oops", "inline-string")
  assert.deepEqual(ids(invalid.sections), defaultIds)
  assert.equal(invalid.warnings.length, 1)
  assert.match(invalid.warnings[0], /inline-string/)
  assert.match(invalid.warnings[0], /defaults/)
})

test("raw false hides sidebar content completely", () => {
  const result = parseSidebarConfig(false, "inline")
  assert.deepEqual(result.sections, [])
  assert.deepEqual(result.warnings, [])
})

test("sections array defines inclusion and order; unlisted sections are hidden", () => {
  const result = parseSidebarConfig({
    sections: [
      { id: "pool-slots", open: true },
      { id: "todo" },
      { id: "context", enabled: false },
    ],
  })
  assert.deepEqual(result.sections, [
    { id: "pool-slots", enabled: true, open: true, order: 0 },
    { id: "todo", enabled: true, open: true, order: 1 },
    { id: "context", enabled: false, open: true, order: 2 },
  ])
  assert.deepEqual(result.warnings, [])
})

test("empty sections array hides whole sidebar content", () => {
  const result = parseSidebarConfig({ sections: [] })
  assert.deepEqual(result.sections, [])
  assert.deepEqual(result.warnings, [])
})

test("aliases are accepted when parsing ids", () => {
  const result = parseSidebarConfig({
    sections: [
      { id: "modified-files" },
      { id: "reviewFiles" },
      { id: "reviewSteps" },
      { id: "pool" },
      { id: "review_files" },
      { id: "review_steps" },
      { id: "poolSlots" },
      { id: "pool_slots" },
    ],
  })
  // duplicates should warn and keep first wins
  assert.deepEqual(ids(result.sections), ["files", "review-files", "review-steps", "pool-slots"])
  assert.equal(result.warnings.length, 4)
  assert.match(result.warnings.join("\n"), /duplicate section id "review-files"/)
  assert.match(result.warnings.join("\n"), /duplicate section id "review-steps"/)
  assert.match(result.warnings.join("\n"), /duplicate section id "pool-slots"/)
})

test("unknown ids warn and are skipped; duplicates keep first", () => {
  const result = parseSidebarConfig({
    sections: [
      { id: "todo", open: false },
      { id: "nope" },
      42,
      { id: "todo", open: true },
      { id: "files" },
    ],
  }, "my-source")

  assert.deepEqual(result.sections, [
    { id: "todo", enabled: true, open: false, order: 0 },
    { id: "files", enabled: true, open: true, order: 1 },
  ])
  assert.equal(result.warnings.length, 3)
  assert.match(result.warnings[0], /my-source/)
  assert.match(result.warnings[0], /unknown section id "nope"/)
  assert.match(result.warnings[1], /non-object section entry/)
  assert.match(result.warnings[2], /duplicate section id "todo"/)
})

test("enabled only explicit false disables; open defaults when absent/invalid", () => {
  const result = parseSidebarConfig({
    sections: [
      { id: "mcp", enabled: false, open: "yes" },
      { id: "timeline", enabled: true, open: false },
      { id: "lsp", enabled: "false" },
      { id: "context" },
    ],
  })
  assert.deepEqual(result.sections, [
    { id: "mcp", enabled: false, open: false, order: 0 },
    { id: "timeline", enabled: true, open: false, order: 1 },
    { id: "lsp", enabled: true, open: false, order: 2 },
    { id: "context", enabled: true, open: true, order: 3 },
  ])
})

test("sections present but not array falls back to defaults with warning", () => {
  const result = parseSidebarConfig({ sections: { id: "todo" } }, "bad")
  assert.deepEqual(ids(result.sections), defaultIds)
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /"sections" must be an array/)
})

test("object without sections uses defaults with no warning", () => {
  const result = parseSidebarConfig({ somethingElse: true }, "obj")
  assert.deepEqual(ids(result.sections), defaultIds)
  assert.deepEqual(result.warnings, [])
})

test("loadSidebarConfig reads inline object and applies source", () => {
  const result = loadSidebarConfig({ sidebar: { sections: [{ id: "todo" }] } })
  assert.deepEqual(result.sections, [{ id: "todo", enabled: true, open: true, order: 0 }])
  assert.equal(result.source, "inline")
})

test("loadSidebarConfig inline false hides all", () => {
  const result = loadSidebarConfig({ sidebar: false })
  assert.deepEqual(result.sections, [])
  assert.equal(result.source, "inline")
})

test("loadSidebarConfig precedence: options.sidebar path over sidebarConfig/env/default", () => {
  const configPath = join(DIR, "direct.json")
  const otherPath = join(DIR, "other.json")
  const envPath = join(DIR, "env.json")
  const home = join(DIR, "home")
  const defaultPath = join(home, ".config", "lacode", "sidebar.json")

  writeFileSync(configPath, JSON.stringify({ sections: [{ id: "context" }] }))
  writeFileSync(otherPath, JSON.stringify({ sections: [{ id: "todo" }] }))
  writeFileSync(envPath, JSON.stringify({ sections: [{ id: "files" }] }))
  mkdirSync(join(home, ".config", "lacode"), { recursive: true })
  writeFileSync(defaultPath, JSON.stringify({ sections: [{ id: "timeline" }] }))

  const result = loadSidebarConfig(
    { sidebar: configPath, sidebarConfig: otherPath },
    { LACODE_SIDEBAR_CONFIG: envPath, XDG_CONFIG_HOME: join(home, ".config") },
    home,
  )
  assert.deepEqual(ids(result.sections), ["context"])
  assert.equal(result.source, configPath)
})

test("loadSidebarConfig uses sidebarConfig when sidebar not provided", () => {
  const path = join(DIR, "sidebarConfig.json")
  writeFileSync(path, JSON.stringify({ sections: [{ id: "mcp", open: true }] }))
  const result = loadSidebarConfig({ sidebarConfig: path }, {}, DIR)
  assert.deepEqual(result.sections, [{ id: "mcp", enabled: true, open: true, order: 0 }])
  assert.equal(result.source, path)
})

test("loadSidebarConfig uses env path over default and expands tilde", () => {
  const home = join(DIR, "home2")
  const envPath = join(home, "cfg.json")
  mkdirSync(home, { recursive: true })
  writeFileSync(envPath, JSON.stringify({ sections: [{ id: "lsp", open: true }] }))

  const result = loadSidebarConfig({}, { LACODE_SIDEBAR_CONFIG: "~/cfg.json" }, home)
  assert.deepEqual(ids(result.sections), ["lsp"])
  assert.equal(result.source, envPath)
})

test("loadSidebarConfig uses default XDG path when no options/env path", () => {
  const home = join(DIR, "home3")
  const xdg = join(home, "xdg")
  const path = join(xdg, "lacode", "sidebar.json")
  mkdirSync(join(xdg, "lacode"), { recursive: true })
  writeFileSync(path, JSON.stringify({ sections: [{ id: "timeline" }] }))

  const result = loadSidebarConfig({}, { XDG_CONFIG_HOME: xdg }, home)
  assert.deepEqual(ids(result.sections), ["timeline"])
  assert.equal(result.source, path)
})

test("loadSidebarConfig falls back to ~/.config when XDG_CONFIG_HOME missing", () => {
  const home = join(DIR, "home4")
  const path = join(home, ".config", "lacode", "sidebar.json")
  mkdirSync(join(home, ".config", "lacode"), { recursive: true })
  writeFileSync(path, JSON.stringify({ sections: [{ id: "files" }] }))

  const result = loadSidebarConfig({}, {}, home)
  assert.deepEqual(ids(result.sections), ["files"])
  assert.equal(result.source, path)
})

test("missing file returns defaults with no warning and path as source", () => {
  const path = join(DIR, "missing.json")
  const result = loadSidebarConfig({ sidebarConfig: path }, {}, DIR)
  assert.deepEqual(ids(result.sections), defaultIds)
  assert.deepEqual(result.warnings, [])
  assert.equal(result.source, path)
})

test("invalid JSON returns defaults with warning and never throws", () => {
  const path = join(DIR, "broken.json")
  writeFileSync(path, "{ nope")
  const result = loadSidebarConfig({ sidebarConfig: path }, {}, DIR)
  assert.deepEqual(ids(result.sections), defaultIds)
  assert.equal(result.warnings.length, 1)
  assert.match(result.warnings[0], /could not read config/)
  assert.match(result.warnings[0], /broken\.json/)
  assert.equal(result.source, path)
})

test("legacy options disable timeline/review-files without adding unlisted sections", () => {
  const result = loadSidebarConfig({
    sidebar: { sections: [{ id: "context" }, { id: "timeline" }] },
    timeline: false,
    reviewFiles: { enabled: false },
  })
  assert.deepEqual(result.sections, [
    { id: "context", enabled: true, open: true, order: 0 },
    { id: "timeline", enabled: false, open: true, order: 1 },
  ])
})

test("legacy options can disable sections in default config", () => {
  const result = loadSidebarConfig({ timeline: { enabled: false }, reviewFiles: false }, {}, DIR)
  const byId = new Map(result.sections.map((s) => [s.id, s]))
  assert.equal(byId.get("timeline")?.enabled, false)
  assert.equal(byId.get("review-files")?.enabled, false)
  assert.equal(byId.get("context")?.enabled, true)
  assert.deepEqual(ids(result.sections), defaultIds)
})

test("malformed entries are robust and preserve valid ones", () => {
  const result = parseSidebarConfig({
    sections: [
      null,
      "todo",
      { id: 123 },
      { nope: true },
      { id: "context", enabled: false },
    ],
  }, "robust")
  assert.deepEqual(result.sections, [{ id: "context", enabled: false, open: true, order: 0 }])
  assert.equal(result.warnings.length, 4)
})
