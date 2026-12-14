import { test } from "node:test"
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))

// Import from the TS source following the repo's pattern
const fs = await import("node:fs")

const { marker, composeInstructionsDoc } = await import(
  join(HERE, "..", "src", "lib", "render", "markdown.ts")
)
const { buildInstructionModel } = await import(
  join(HERE, "..", "src", "lib", "render", "model.ts")
)
const { TARGETS, listTargetIds } = await import(
  join(HERE, "..", "src", "lib", "render", "targets/index.ts")
)

// --- marker test helper ---

test("marker produces correct string for generic", () => {
  assert.strictEqual(marker("generic"), "<!-- lacode:render target=generic schema=v1 -->")
})

// --- target composition tests: one test per target ---

const targetIds = listTargetIds()

for (const targetId of targetIds) {
  test(`compose ${targetId} target returns non-empty files`, () => {
    const target = TARGETS[targetId]
    assert.ok(target, `TARGETS must have a "${targetId}" entry`)
    const model = buildInstructionModel()
    const files = target.compose(model)
    assert.ok(files.length >= 1, `${targetId} compose must return at least one file`)
  })

  test(`${targetId} compose file paths are valid`, () => {
    const target = TARGETS[targetId]
    assert.ok(target, `TARGETS must have a "${targetId}" entry`)
    const model = buildInstructionModel()
    const files = target.compose(model)
    for (const f of files) {
      assert.strictEqual(typeof f.path, "string", `${targetId} file path must be a string`)
      assert.ok(f.path.length > 0, `${targetId} file path must be non-empty`)
      assert.ok(!f.path.startsWith("/"), `${targetId} file path must not start with /`)
      assert.ok(!f.path.includes(".."), `${targetId} file path must not contain ..`)
    }
  })

  test(`${targetId} compose content includes marker`, () => {
    const target = TARGETS[targetId]
    assert.ok(target, `TARGETS must have a "${targetId}" entry`)
    const model = buildInstructionModel()
    const files = target.compose(model)
    for (const f of files) {
      assert.ok(
        f.content.includes(marker(targetId)),
        `${targetId} file content must include marker for ${targetId}`
      )
    }
  })

  test(`${targetId} golden comparison`, () => {
    const target = TARGETS[targetId]
    assert.ok(target, `TARGETS must have a "${targetId}" entry`)
    const model = buildInstructionModel()
    const files = target.compose(model)

    assert.ok(files.length >= 1, `${targetId} composed no files`)

    for (const file of files) {
      // path validity: non-empty, no leading "/", no ".."
      assert.strictEqual(typeof file.path, "string", `${targetId} file path must be a string`)
      assert.ok(file.path.length > 0, `${targetId} file path must be non-empty`)
      assert.ok(!file.path.startsWith("/"), `${targetId} file path must not start with /`)
      assert.ok(!file.path.includes(".."), `${targetId} file path must not contain ..`)

      // marker: file.content includes marker for target id
      assert.ok(
        file.content.includes(marker(targetId)),
        `${targetId} file content must include marker for ${targetId}`
      )

      const goldenPath = join(HERE, "fixtures", "render", targetId, file.path)
      const update = process.env.LACODE_UPDATE_RENDER_GOLDENS === "1"

      if (update) {
        fs.mkdirSync(dirname(goldenPath), { recursive: true })
        fs.writeFileSync(goldenPath, file.content, "utf8")
        continue // pass after writing golden
      }

      // Check if golden exists
      assert.ok(
        fs.existsSync(goldenPath),
        `missing golden ${goldenPath}; run LACODE_UPDATE_RENDER_GOLDENS=1 node --test tests/render-targets-test.mjs`
      )

      const goldenContent = fs.readFileSync(goldenPath, "utf8")
      assert.strictEqual(
        file.content,
        goldenContent,
        `golden mismatch: ${goldenPath}`
      )
    }
  })
}

// --- target descriptor validation ---

test("listTargetIds returns all six targets in correct order", () => {
  const ids = listTargetIds()
  assert.deepStrictEqual(
    ids.sort(),
    [
      "antigravity",
      "claude-code",
      "codex",
      "copilot",
      "generic",
      "opencode",
    ],
    `listTargetIds() must return all six targets sorted: [${ids.sort()}]`
  )
})

test("every target has non-empty artifacts", () => {
  const ids = listTargetIds()
  for (const id of ids) {
    const target = TARGETS[id]
    assert.ok(target, `TARGETS must have a "${id}" entry`)
    assert.ok(
      Array.isArray(target.artifacts) && target.artifacts.length > 0,
      `${id} must have non-empty artifacts array`
    )
    for (const art of target.artifacts) {
      assert.ok(
        art.path && art.path.length > 0,
        `${id} artifact must have non-empty path`
      )
    }
  }
})

test("every target has non-empty setup", () => {
  const ids = listTargetIds()
  for (const id of ids) {
    const target = TARGETS[id]
    assert.ok(target, `TARGETS must have a "${id}" entry`)
    assert.ok(
      Array.isArray(target.setup) && target.setup.length > 0,
      `${id} must have non-empty setup array`
    )
    for (const s of target.setup) {
      assert.ok(
        typeof s === "string" && s.length > 0,
        `${id} setup entry must be a non-empty string`
      )
    }
  }
})

test("every target status is supported or experimental", () => {
  const ids = listTargetIds()
  for (const id of ids) {
    const target = TARGETS[id]
    assert.ok(target, `TARGETS must have a "${id}" entry`)
    assert.ok(
      target.status === "supported" || target.status === "experimental",
      `${id} status must be "supported" or "experimental", got: ${target.status}`
    )
  }
})
