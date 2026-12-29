// End-to-end: score payload -> refresh-pool -> parsed pool.txt -> real plugin
// hooks. This is deliberately not a unit test of one function: it proves the
// ceiling and ORDER facts survive the whole chain and actually steer routing.
//
// The pool is ONE ordered list. A later slot is the implicit fallback for the
// ones before it and is used only when every earlier usable slot is at its
// weight; there is no separate fallback tier. A legacy `# --- fallback ---`
// marker is folded into the tail and ignored.
//
// No network, no server: the scorer's *input* (providers/rows) is synthetic and
// the selection policy is the real `selectPool`, the writer is the real
// `buildPool`, the parser is the real `parseSlotText`, and the router is the
// real plugin default export.

import { test } from "node:test"
import assert from "node:assert/strict"
import { writeFileSync } from "node:fs"
import { join } from "node:path"

import * as pool from "../src/lib/pool.ts"
import { selectPool, parsePoolSlots } from "../scripts/pool-selection.mjs"
import { buildPool, FALLBACK_MARKER } from "../scripts/refresh-pool.mjs"
import { bootLaCode, cleanupAll, configFor, emit, scratch, stubInput } from "./stories/_harness.mjs"

test.after(cleanupAll)

const row = (model, score, context = 1_048_576) => ({ model, ok: true, score, context })

const spawnExplore = async (hooks, callID) => {
  const out = { args: { subagent_type: "explore", prompt: "x" } }
  await hooks["tool.execute.before"]({ tool: "task", sessionID: `s${callID}`, callID }, out)
  return out.args.subagent_type
}

test("scorer payload -> pool.txt -> runtime keeps ceiling and order", () => {
  // Go fills the head (max 3), mistral is the provider-diverse middle, and one
  // zen model is the tail reserve. No secondary/fallback tier is emitted.
  const providers = [
    { provider: "opencode-go", rows: Array.from({ length: 8 }, (_, i) => row(`opencode-go/m${i}`, 95 - i)) },
    { provider: "opencode", rows: [row("opencode/zen", 80)] },
    { provider: "mistral", rows: [row("mistral/x", 70, 131_072)] },
  ]
  const currentSlots = [{ model: "opencode-go/m0", weight: 4, ceiling: 8 }]

  const result = selectPool({ providers, currentSlots })
  assert.equal("fallback" in result, false, "selectPool must not return a separate fallback tier")
  const { selection, warnings } = result
  assert.equal(selection.length, 5, "head + provider-diverse middle + zen tail are one ordered list")
  assert.ok(selection.some((entry) => entry.model === "mistral/x"), "the tail row is part of the same list")
  assert.equal(selection.find((entry) => entry.model === "opencode-go/m0").ceiling, 8)

  const built = buildPool({
    scores: { generatedAt: "2026-11-12T00:00:00.000Z", providers, selection, warnings },
    currentPoolText: "",
    now: "2026-11-12T00:00:00.000Z",
  })
  assert.ok(built.text.includes("ceil:8"), `the ceiling must be rendered:\n${built.text}`)
  assert.ok(!built.text.includes(FALLBACK_MARKER), `no fallback section must be rendered:\n${built.text}`)

  const parsed = pool.parseSlotText(built.text, "e2e")
  assert.deepEqual(parsed.problems, [], `the generated pool must parse cleanly: ${parsed.problems.join("; ")}`)
  const primary = parsed.slots.filter((slot) => !slot.standby && !slot.lastResort)
  assert.equal(primary.length, 5)
  assert.equal(parsed.slots.some((slot) => slot.fallback), false, "no slot carries a fallback flag")
  assert.equal(primary.find((slot) => slot.model === "opencode-go/m0").ceiling, 8)
  assert.equal(primary[primary.length - 1].model, "opencode/zen", "the zen tail stays last among primaries")
})

test("a parsed pool fills in declaration order and folds a legacy fallback section into the tail", async () => {
  const text = [
    "primary/a  1  ceil:2",
    "primary/b  1",
    FALLBACK_MARKER,
    "fallback/x  1",
    "",
  ].join("\n")
  const parsed = pool.parseSlotText(text, "e2e")
  assert.ok(
    parsed.problems.some((problem) => /fallback ---.*deprecated/i.test(problem)),
    `expected a deprecation warning: ${parsed.problems.join("; ")}`,
  )
  assert.deepEqual(parsed.slots.map((slot) => slot.model), ["primary/a", "primary/b", "fallback/x"])
  assert.equal(parsed.slots.some((slot) => slot.fallback), false)

  const stub = stubInput()
  const dir = scratch()
  const file = join(scratch(), "pool.txt")
  writeFileSync(file, text)
  const hooks = await bootLaCode(stub, { id: "e2e-route", dir, modelsFile: file })
  await hooks.config(configFor(parsed.slots.map((slot) => slot.model)))

  // The trailing slot is the implicit fallback: it is used only after every
  // earlier slot has reached its weight; then later passes deepen `a` toward
  // its ceiling.
  assert.deepEqual(
    [await spawnExplore(hooks, "r0"), await spawnExplore(hooks, "r1"), await spawnExplore(hooks, "r2")],
    ["explore-1", "explore-2", "explore-3"],
    "the trailing slot must not be used before the earlier ones are at their weight",
  )
  assert.equal(await spawnExplore(hooks, "r3"), "explore-1", "the ceiling deepens after the whole pool reaches its weight")

  const status = (await hooks.tool.pool_status.execute({}, {})).output
  assert.match(status, /slot 1 w1 c2/, `the status must show the explicit ceiling:\n${status}`)
  assert.match(status, /3 slot\(s\)/, `the status must count the whole ordered list:\n${status}`)
  assert.ok(!status.includes("[fallback]"), `no fallback tag:\n${status}`)
  await hooks.dispose()
})

test("a trailing slot routes once the earlier slots are cooled", async () => {
  const text = `primary/a  1\nprimary/b  1\n${FALLBACK_MARKER}\nfallback/x  1\n`
  const parsed = pool.parseSlotText(text, "e2e")
  const stub = stubInput()
  const dir = scratch()
  const file = join(scratch(), "pool.txt")
  writeFileSync(file, text)
  const hooks = await bootLaCode(stub, { id: "e2e-fallback", dir, modelsFile: file })
  await hooks.config(configFor(parsed.slots.map((slot) => slot.model)))

  assert.equal(await spawnExplore(hooks, "f0"), "explore-1")
  assert.equal(await spawnExplore(hooks, "f1"), "explore-2")

  for (const [providerID, modelID] of [
    ["primary", "a"],
    ["primary", "b"],
  ]) {
    await emit(hooks, "message.updated", {
      info: { role: "assistant", providerID, modelID, error: { message: "Endpoint is unavailable" } },
    })
  }

  assert.equal(await spawnExplore(hooks, "f2"), "explore-3", "the trailing slot routes when every earlier slot is unusable")
  const status = (await hooks.tool.pool_status.execute({}, {})).output
  assert.match(status, /slot 3 w1  fallback\/x/, `the trailing slot must be the next one:\n${status}`)
  assert.ok(!status.includes("[fallback]"), `no fallback tag:\n${status}`)
  await hooks.dispose()
})

test("JSON fallbackSlots fold into the ordered tail and a reload sees the change", () => {
  const dir = scratch()
  const file = join(dir, "pool.json")
  writeFileSync(
    file,
    JSON.stringify({
      slots: [{ model: "opencode/a", weight: 1, bucket: "opencode", ceiling: 3 }],
      fallbackSlots: [
        { model: "opencode/b", weight: 1, bucket: "opencode" },
        { model: "other/c", weight: 1 },
      ],
    }),
  )

  const s = pool.state({ id: "e2e-json", dir, modelsFile: file })
  const warnings = []
  pool.init(s, (message) => warnings.push(message))

  assert.deepEqual(s.slots.map((slot) => slot.model), ["opencode/a", "opencode/b", "other/c"])
  assert.equal(s.slots[0].ceiling, 3)
  assert.equal(s.slots.some((slot) => slot.fallback), false)
  assert.ok(
    warnings.some((warning) => /fallbackSlots.*deprecated/.test(warning)),
    `expected a deprecation warning: ${warnings}`,
  )

  // The table is hot-reloadable: a new trailing slot and a ceiling change are a
  // changed signature, not a silent no-op.
  writeFileSync(
    file,
    JSON.stringify({
      slots: [{ model: "opencode/a", weight: 1, bucket: "opencode", ceiling: 5 }],
      fallbackSlots: [{ model: "other/c", weight: 1, ceiling: 2 }],
    }),
  )
  const reload = pool.reloadSlots(s, () => {})
  assert.equal(reload.changed, true)
  assert.equal(s.slots[0].ceiling, 5)
  assert.equal(s.slots[1].ceiling, 2)
  assert.equal(s.slots.some((slot) => slot.fallback), false)
})

test("context-aware routing also deepens a slot toward its ceiling", () => {
  const dir = scratch()
  const s = pool.state({
    id: "e2e-context",
    dir,
    models: {
      slots: [
        { model: "ctx/a", weight: 1, ceiling: 2, context: 200_000 },
        { model: "ctx/b", weight: 1, context: 200_000 },
      ],
    },
  })
  pool.init(s, () => {})
  const [a, b] = s.slots

  pool.acquire(s, "explore", a, "ctx-1", "ctx-k1")
  let snap = pool.snapshot(s)
  assert.equal(pool.pickSlot(s, snap, 150_000)?.index, 2, "pass 1 prefers the empty slot")

  pool.acquire(s, "explore", b, "ctx-2", "ctx-k2")
  snap = pool.snapshot(s)
  assert.equal(pool.pickSlot(s, snap, 150_000)?.index, 1, "pass 2 deepens the under-ceiling slot")
  assert.equal(pool.poolPass(s, snap, 150_000), 2, "the status pass is the deepening pass")
})

test("a legacy fallbackSlots duplicate is kept in order, not deduplicated", () => {
  const parsed = pool.parseSlots(
    {
      slots: [{ model: "other/c", weight: 1 }],
      fallbackSlots: [{ model: "other/c", weight: 1 }],
    },
    "test",
  )
  assert.deepEqual(parsed.slots.map((slot) => slot.model), ["other/c", "other/c"])
  assert.equal(parsed.slots.some((slot) => slot.fallback), false)
  assert.ok(parsed.problems.some((problem) => /fallbackSlots.*deprecated/.test(problem)))
})

test("pool_status judges structure across the whole ordered list", async () => {
  const text = [
    "opencode-go/a  4  c:1048576",
    "mistral/x  1  c:131072",
    "opencode/zen  2  b:opencode  c:1048576",
  ].join("\n")
  const parsed = pool.parseSlotText(text, "e2e")
  const stub = stubInput()
  const dir = scratch()
  const file = join(scratch(), "pool.txt")
  writeFileSync(file, text)
  const hooks = await bootLaCode(stub, { id: "e2e-status", dir, modelsFile: file })
  await hooks.config(configFor(parsed.slots.map((slot) => slot.model)))

  const status = (await hooks.tool.pool_status.execute({}, {})).output
  assert.match(status, /pool structure: intact/, `the whole ordered list must keep the head/tail verdict:\n${status}`)
  assert.match(status, /3\/10 slots/, `the structure line must use the contract size:\n${status}`)
  assert.ok(!status.includes("[fallback]"), `no fallback tag:\n${status}`)
  await hooks.dispose()
})

test("pool_status uses provider-neutral structure line when opencode-go is unavailable", async () => {
  const text = [
    "primary/a  1  c:1048576",
    "other/b  1  c:1048576",
  ].join("\n")
  const parsed = pool.parseSlotText(text, "e2e")
  const stub = stubInput()
  const dir = scratch()
  const file = join(scratch(), "pool.txt")
  writeFileSync(file, text)
  const hooks = await bootLaCode(stub, { id: "e2e-neutral-status", dir, modelsFile: file })
  await hooks.config(configFor(parsed.slots.map((slot) => slot.model)))

  const status = (await hooks.tool.pool_status.execute({}, {})).output
  const lines = status.split("\n")
  const structure = lines.find((line) => line.startsWith("pool structure:"))
  assert.ok(structure, `expected a pool structure line:\n${status}`)
  assert.ok(structure.startsWith("pool structure:"), `structure line must start with prefix:\n${status}`)
  assert.match(
    structure,
    /\d+ slot\(s\) across \d+ provider\(s\); head=.*, tail=/,
    `expected provider-neutral structure shape:\n${status}`,
  )
  assert.ok(!structure.includes("BROKEN"), `neutral structure line must not include BROKEN:\n${status}`)
  assert.ok(!structure.includes("intact"), `neutral structure line must not include intact:\n${status}`)
  await hooks.dispose()
})

test("pool_status ignores standby and lastresort in structure health", async () => {
  const text = [
    "opencode-go/a  4  c:1048576",
    "opencode-go/b  4  c:1048576",
    "opencode-go/c  4  c:1048576",
    "opencode-go/d  4  c:1048576",
    "openrouter/a  2  c:131072",
    "openrouter/b  2  c:131072",
    "openrouter/c  2  c:131072",
    "openrouter/d  2  c:131072",
    "openrouter/e  2  c:131072",
    "opencode/zen  2  b:opencode  c:1048576",
    "# --- standby ---",
    "groq/s1  1  c:131072",
    "groq/s2  1  c:131072",
    "groq/s3  1  c:131072",
    "groq/s4  1  c:131072",
    "groq/s5  1  c:131072",
    "opencode-go/paid1  2  c:1048576  lastresort",
    "opencode-go/paid2  2  c:1048576  lastresort",
  ].join("\n")
  const parsed = pool.parseSlotText(text, "e2e")
  const stub = stubInput()
  const dir = scratch()
  const file = join(scratch(), "pool.txt")
  writeFileSync(file, text)
  const hooks = await bootLaCode(stub, { id: "e2e-standby-health", dir, modelsFile: file })
  await hooks.config(configFor(parsed.slots.map((slot) => slot.model)))

  const status = (await hooks.tool.pool_status.execute({}, {})).output
  assert.match(status, /pool structure: intact \(10\/10 slots, head=4 opencode-go, tail=opencode\/zen\)/, status)
  assert.doesNotMatch(status, /BROKEN/, status)

  // A real head/tail violation on primaries must still be reported broken.
  const brokenText = [
    "opencode-go/a  4  c:1048576",
    "openrouter/a  2  c:131072",
    "openrouter/b  2  c:131072",
    "openrouter/c  2  c:131072",
    "openrouter/d  2  c:131072",
    "openrouter/e  2  c:131072",
    "openrouter/f  2  c:131072",
    "openrouter/g  2  c:131072",
    "openrouter/h  2  c:131072",
    "openrouter/i  2  c:131072",
    "# --- standby ---",
    "groq/s1  1  c:131072",
  ].join("\n")
  const brokenParsed = pool.parseSlotText(brokenText, "e2e-broken")
  const brokenFile = join(scratch(), "pool-broken.txt")
  writeFileSync(brokenFile, brokenText)
  const brokenHooks = await bootLaCode(stub, { id: "e2e-standby-broken", dir: scratch(), modelsFile: brokenFile })
  await brokenHooks.config(configFor(brokenParsed.slots.map((slot) => slot.model)))
  const brokenStatus = (await brokenHooks.tool.pool_status.execute({}, {})).output
  assert.match(brokenStatus, /pool structure: BROKEN/, brokenStatus)
  assert.match(brokenStatus, /tail=missing/, brokenStatus)
  await brokenHooks.dispose()

  await hooks.dispose()
})

test("parsePoolSlots reads the whole ordered list", () => {
  const text = [
    "opencode-go/a  4",
    "groq/a  2",
    "mistral/x  1",
    "opencode/zen  2  b:opencode",
  ].join("\n")
  const slots = parsePoolSlots(text)
  assert.equal(slots.length, 4)
  assert.equal(slots.some((slot) => slot.fallback), false)
})
