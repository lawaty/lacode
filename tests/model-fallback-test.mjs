// Model fallback selection: OpenCode's configured default first, then the first
// usable non-cooling pool slot. Every decision is driven by injected seams; the
// two file-reading tests use a throwaway directory via XDG overrides and never
// touch the user's real HOME or the network.
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  activeCooldowns,
  isCooling,
  poolFallbackModels,
  pickFallbackModel,
  readDefaultModel,
} from "../src/lib/model-fallback.ts"

const slot = (model, provider, index, fallback = false) => ({ model, provider, index, fallback })

const deps = (overrides = {}) => ({
  resolveModels: () => ({ slots: [], fallbackSlots: [] }),
  readCooldowns: async () => new Set(),
  ...overrides,
})

// Run a test with XDG_DATA_HOME pointed at a fresh directory holding the given
// limit files, restoring the environment and removing the directory afterwards.
async function withLimitFiles(files, fn) {
  const root = mkdtempSync(join(tmpdir(), "mf-limits-"))
  const dir = join(root, "opencode", "agent-pool")
  mkdirSync(dir, { recursive: true })
  for (const [name, body] of Object.entries(files)) writeFileSync(join(dir, name), body)
  const previous = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = root
  try {
    return await fn()
  } finally {
    if (previous === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
}

test("activeCooldowns and isCooling use the injected cooldown reader", async () => {
  const d = deps({ readCooldowns: async () => new Set(["opencode-go/a"]) })
  assert.deepEqual([...(await activeCooldowns(d))], ["opencode-go/a"])
  assert.equal(await isCooling("opencode-go/a", d), true)
  assert.equal(await isCooling("opencode-go/b", d), false)
})

test("poolFallbackModels skips cooling models", async () => {
  const d = deps({
    resolveModels: () => ({
      slots: [
        slot("opencode-go/a", "opencode-go", 1),
        slot("opencode-go/b", "opencode-go", 2),
      ],
    }),
    readCooldowns: async () => new Set(["opencode-go/a"]),
  })
  assert.deepEqual(await poolFallbackModels(d), ["opencode-go/b"])
})

test("poolFallbackModels keeps declaration order across all providers", async () => {
  const d = deps({
    resolveModels: () => ({
      slots: [
        slot("opencode-go/z", "opencode-go", 1),
        slot("other/x", "other", 2),
        slot("opencode-go/a", "opencode-go", 3),
      ],
    }),
  })
  assert.deepEqual(await poolFallbackModels(d), ["opencode-go/z", "other/x", "opencode-go/a"])
})

test("fallback slots are picked after primary slots in declaration order", async () => {
  const resolveModels = () => ({
    slots: [slot("opencode-go/primary", "opencode-go", 1)],
    fallbackSlots: [slot("opencode-go/fallback", "opencode-go", 2, true)],
  })
  // Both are candidates, but the primary comes first in declaration order.
  assert.deepEqual(await poolFallbackModels(deps({ resolveModels })), ["opencode-go/primary", "opencode-go/fallback"])
  assert.equal(await pickFallbackModel(deps({ resolveModels })), "opencode-go/primary")
  assert.equal(
    await pickFallbackModel(deps({ resolveModels, readCooldowns: async () => new Set(["opencode-go/primary"]) })),
    "opencode-go/fallback",
  )
})

test("poolFallbackModels dedupes repeated models", async () => {
  const d = deps({
    resolveModels: () => ({
      slots: [
        slot("opencode-go/a", "opencode-go", 1),
        slot("opencode-go/a", "opencode-go", 2),
        slot("opencode-go/b", "opencode-go", 3),
      ],
    }),
  })
  assert.deepEqual(await poolFallbackModels(d), ["opencode-go/a", "opencode-go/b"])
})

test("pickFallbackModel returns the first candidate or undefined", async () => {
  const withCandidates = deps({
    resolveModels: () => ({
      slots: [
        slot("opencode-go/a", "opencode-go", 1),
        slot("opencode-go/b", "opencode-go", 2),
      ],
    }),
  })
  assert.equal(await pickFallbackModel(withCandidates), "opencode-go/a")
  assert.equal(await pickFallbackModel(deps()), undefined)
  const allCooling = deps({
    resolveModels: () => ({ slots: [slot("opencode-go/a", "opencode-go", 1)] }),
    readCooldowns: async () => new Set(["opencode-go/a"]),
  })
  assert.equal(await pickFallbackModel(allCooling), undefined)
})

test("default cooldown reader ignores expired limit files", async () => {
  await withLimitFiles(
    {
      "limit.opencode-go__old.json": JSON.stringify({ model: "opencode-go/old", until: 1000 }),
      "limit.opencode-go__live.json": JSON.stringify({ model: "opencode-go/live", until: 3000 }),
    },
    async () => {
      assert.deepEqual([...(await activeCooldowns({ now: () => 2000 }))], ["opencode-go/live"])
    },
  )
})

test("default cooldown reader ignores malformed and unrelated files", async () => {
  await withLimitFiles(
    {
      "limit.broken.json": "{not json",
      "limit.missing.json": JSON.stringify({ model: "opencode-go/x" }),
      "limit.bad-until.json": JSON.stringify({ model: "opencode-go/y", until: "later" }),
      "limit.good.json": JSON.stringify({ model: "opencode-go/good", until: 3000 }),
      "notes.txt": "ignored",
    },
    async () => {
      assert.deepEqual([...(await activeCooldowns({ now: () => 2000 }))], ["opencode-go/good"])
    },
  )
})

test("readDefaultModel returns the injected model or undefined on failure", async () => {
  assert.equal(await readDefaultModel({ readDefaultModel: async () => "opencode/big-pickle" }), "opencode/big-pickle")
  assert.equal(await readDefaultModel({ readDefaultModel: async () => undefined }), undefined)
  assert.equal(
    await readDefaultModel({
      readDefaultModel: async () => {
        throw new Error("config unreadable")
      },
    }),
    undefined,
  )
})

test("default readDefaultModel reads the model field from opencode config", async () => {
  const root = mkdtempSync(join(tmpdir(), "mf-config-"))
  const dir = join(root, "opencode")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "opencode.jsonc"), '{\n  // a comment\n  "model": "opencode/foo"\n}\n')
  const previous = process.env.XDG_CONFIG_HOME
  process.env.XDG_CONFIG_HOME = root
  try {
    assert.equal(await readDefaultModel(), "opencode/foo")
  } finally {
    if (previous === undefined) delete process.env.XDG_CONFIG_HOME
    else process.env.XDG_CONFIG_HOME = previous
    rmSync(root, { recursive: true, force: true })
  }
})
