// Epic B — how the pool fills its slots.
//
//   US-5  ordered fill gives every slot its pass target in declaration order
//   US-6  live pool visibility (the pool_status tool)
//
// Slots fill in declaration order. A slot's weight is its per-pass budget and,
// unless a larger ceiling is configured, its hard cap. Routing walks the usable
// slots and fills each to its weight in one pass; when every usable slot is at
// its weight, later passes deepen a slot toward its ceiling (max parallel
// sessions). A slot with no ceiling therefore stops at its weight exactly as
// before. Preference is order, never weight, so a light slot declared before a
// heavy one is filled first.
//
// A released claim immediately reopens its slot, because live claims are the only
// state routing consults and there is no stored position. The serial release test
// is the core regression: a lower slot must not sit idle while a later slot is
// used.
//
// Every test drives the real plugin default export with a stub PluginInput and an
// isolated claim directory. No network, no server, no real sleeps.

import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { bootLaCode, cleanupAll, configFor, emit, fakeClock, ROOT, scratch, stubInput } from "./_harness.mjs"

// The runner is pure and exported, so the selection rule can be asserted without
// the disk.
const pool = await import(join(ROOT, "src", "lib", "pool.ts"))

test.after(cleanupAll)

/** Boot a pool whose slots are exactly the given { model, weight } list. */
const bootPool = async (slots, id, options = {}) => {
  const stub = stubInput()
  const dir = options.dir ?? scratch()
  const hooks = await bootLaCode(stub, { id, dir, models: { slots }, ...options })
  const cfg = configFor(slots.map((s) => s.model))
  await hooks.config(cfg)
  return { stub, dir, hooks, cfg, models: slots.map((s) => s.model) }
}

/** Boot a pool with a primary table plus trailing legacy fallback slots. */
const bootPoolWithFallback = async (slots, fallbackSlots, id) => {
  const stub = stubInput()
  const dir = scratch()
  const hooks = await bootLaCode(stub, { id, dir, models: { slots, fallbackSlots } })
  const cfg = configFor([...slots, ...fallbackSlots].map((s) => s.model))
  await hooks.config(cfg)
  return { hooks }
}

/** Route one spawn and report the variant sent to it. */
const spawnExplore = async (hooks, callID, sessionID = `s${callID}`) => {
  const out = { args: { subagent_type: "explore", prompt: "x" } }
  await hooks["tool.execute.before"]({ tool: "task", sessionID, callID }, out)
  return out.args.subagent_type
}

/** `n` spawns that all keep their claim: nothing is freed, so the pass targets bind. */
const burst = async (hooks, n, tag = "burst") => {
  const out = []
  for (let i = 0; i < n; i++) out.push(await spawnExplore(hooks, `${tag}-${i}`))
  return out
}

/**
 * One spawn whose claim is handed back before the next one starts -- a session
 * doing one thing at a time. The released claim reopens its slot at once, so the
 * next spawn starts again from the earliest under-target slot.
 */
const serial = async (hooks, callID) => {
  const routed = await spawnExplore(hooks, callID)
  await hooks["tool.execute.after"]({ tool: "task", sessionID: `s${callID}`, callID, args: {} }, {})
  return routed
}

/** Hand one held claim back by the call id its spawn used. */
const release = async (hooks, callID) => {
  await hooks["tool.execute.after"]({ tool: "task", sessionID: `s${callID}`, callID, args: {} }, {})
}

const weightedSlots = [
  { model: "slot/a", weight: 3 },
  { model: "slot/b", weight: 2 },
  { model: "slot/c", weight: 1 },
  { model: "slot/d", weight: 1 },
]

const FIRST_PASS = ["explore-1", "explore-1", "explore-1", "explore-2", "explore-2", "explore-3", "explore-4"]

// ---------------------------------------------------------------------------
// US-5 — ordered fill
// ---------------------------------------------------------------------------

test("[US-5] seven concurrent spawns fill the first pass in declaration order", async () => {
  const { hooks } = await bootPool(weightedSlots, "slot-fill-first-pass")
  const routed = await burst(hooks, 7)
  assert.deepEqual(routed, FIRST_PASS, `the first pass must fill in declaration order, got ${routed}`)
  await hooks.dispose()
})

test("[US-5] past the summed capacity, overflow goes to the least-loaded slot", async () => {
  const { hooks } = await bootPool(weightedSlots, "slot-fill-both-passes")
  const routed = await burst(hooks, 14)
  assert.deepEqual(routed.slice(0, 7), FIRST_PASS, `capacity fills in declaration order, got ${routed}`)
  const loads = weightedSlots.map((_, j) => routed.filter((v) => v === `explore-${j + 1}`).length)
  assert.ok(Math.max(...loads) - Math.min(...loads) <= 1, `overflow must equalise the slots, got ${loads.join("/")}`)
  await hooks.dispose()
})

test("[US-5] a released claim reopens the earlier slot", async () => {
  const { hooks } = await bootPool(weightedSlots, "slot-fill-reopen")
  const routed = []
  for (let i = 0; i < 6; i++) routed.push(await serial(hooks, `reopen-${i}`))
  assert.deepEqual(routed, Array(6).fill("explore-1"), `a lower slot must not sit idle while a later one is used, got ${routed}`)
  await hooks.dispose()
})

test("[US-5] a second pool instance still prefers the earlier slot", async () => {
  const dir = scratch()
  const first = await bootPool(weightedSlots, "slot-fill-first", { dir })
  const routed = []
  for (let i = 0; i < 6; i++) routed.push(await serial(first.hooks, `first-${i}`))
  assert.deepEqual(routed, Array(6).fill("explore-1"), `the first instance must keep the earlier slot open, got ${routed}`)

  const second = await bootPool(weightedSlots, "slot-fill-second", { dir })
  assert.equal(await serial(second.hooks, "second-0"), "explore-1", "a fresh instance must prefer the earlier slot too")

  // Routing keeps no position file: only live claims decide the pick.
  assert.equal(existsSync(join(dir, "cursor.json")), false, "routing keeps no position file")

  await first.hooks.dispose()
  await second.hooks.dispose()
})

test("[US-5] releasing a lower slot reopens it before a higher slot", async () => {
  const { hooks } = await bootPool(weightedSlots, "slot-fill-release-pass2")
  const routed = await burst(hooks, 7)
  assert.deepEqual(routed, FIRST_PASS, `the pool must fill to its weights before the release, got ${routed}`)

  // The first burst claim sits on slot 1. Releasing it leaves slot 1 one claim
  // below its weight, so the next pick belongs to it ahead of every later slot.
  await release(hooks, "burst-0")
  assert.equal(await spawnExplore(hooks, "after-release"), "explore-1", "the released lower slot must reopen first")
  await hooks.dispose()
})

test("[US-5] past capacity, overflow goes to the least-loaded slot", async () => {
  const { hooks } = await bootPool(weightedSlots, "slot-fill-overflow")
  const routed = await burst(hooks, 7)
  assert.deepEqual(routed, FIRST_PASS, `the pool must fill to capacity first, got ${routed}`)

  // Loads are 3, 2, 1, 1. The least-loaded usable slots are 3 and 4, and the
  // first of those in declaration order takes the overflow spawn.
  assert.equal(await spawnExplore(hooks, "overflow"), "explore-3", "overflow must go to the least-loaded usable slot")
  await hooks.dispose()
})

test("[US-5] a cooling slot is skipped and a recovered earlier slot is preferred again", async () => {
  const clock = fakeClock()
  const slots = [
    { model: "slot/one", weight: 1 },
    { model: "slot/two", weight: 2 },
  ]
  const { hooks } = await bootPool(slots, "slot-fill-cooling")

  // "Endpoint is unavailable" takes the flat 60s path, so the clock can move past
  // it without aging the claim into the reaper's window.
  await emit(hooks, "message.updated", {
    info: {
      role: "assistant",
      providerID: "slot",
      modelID: "one",
      error: { message: "Endpoint is unavailable" },
    },
  })

  assert.equal(await spawnExplore(hooks, "cooling-0"), "explore-2", "a cooling slot must be skipped")

  clock.advance(61_000)
  assert.deepEqual(
    [
      await spawnExplore(hooks, "cooling-1"),
      await spawnExplore(hooks, "cooling-2"),
      await spawnExplore(hooks, "cooling-3"),
    ],
    ["explore-1", "explore-2", "explore-1"],
    "after recovery the earlier slot takes its pass-1 target, then its pass-2 target",
  )

  clock.restore()
  await hooks.dispose()
})

// ---------------------------------------------------------------------------
// US-5 (continued) — a ceiling above the weight deepens a slot on later passes
// ---------------------------------------------------------------------------

test("[US-5] a ceiling above the weight deepens a slot across passes", async () => {
  const slots = [
    { model: "slot/a", weight: 1, ceiling: 3 },
    { model: "slot/b", weight: 1 },
  ]
  const { hooks } = await bootPool(slots, "slot-fill-ceiling")

  const routed = await burst(hooks, 4)
  assert.deepEqual(
    routed,
    ["explore-1", "explore-2", "explore-1", "explore-1"],
    `pass 1 fills every slot to its weight, then later passes deepen an under-ceiling slot, got ${routed}`,
  )

  const status = (await hooks.tool.pool_status.execute({}, {})).output
  assert.match(status, /slot 1 w1 c3/, `the status must show the explicit ceiling:\n${status}`)
  assert.match(status, /load=3\/3/, `slot 1 must reach its ceiling:\n${status}`)
  await hooks.dispose()
})

test("[US-5] the flat slot format parses ceil: and rejects a ceiling below the weight", () => {
  const { slots } = pool.parseTextSlots("slot/a 2 ceil:6 c:200000\nslot/b 4 ceil:2", "test")
  assert.equal(slots[0].weight, 2)
  assert.equal(slots[0].ceiling, 6)
  assert.equal(pool.slotCeiling(slots[0]), 6)
  assert.equal(slots[1].ceiling, undefined, "a ceiling below the weight is ignored")
  assert.equal(pool.slotCeiling(slots[1]), 4, "an ignored ceiling falls back to the weight")
})

test("[US-5] a legacy fallback section is folded into the ordered tail", async () => {
  const primary = [{ model: "primary/a", weight: 1 }]
  const fallbackSlots = [{ model: "fallback/x", weight: 1 }]
  const { hooks } = await bootPoolWithFallback(primary, fallbackSlots, "slot-fill-fallback")

  // The whole list is ordered: the tail is used as soon as the earlier slot is
  // at its weight, which is the implicit fallback.
  assert.equal(await spawnExplore(hooks, "fb-0"), "explore-1")
  assert.equal(await spawnExplore(hooks, "fb-1"), "explore-2", "the trailing slot is the implicit fallback once the head is at its weight")

  // Cool the earlier slot: the trailing slot keeps routing.
  await emit(hooks, "message.updated", {
    info: { role: "assistant", providerID: "primary", modelID: "a", error: { message: "Endpoint is unavailable" } },
  })
  assert.equal(await spawnExplore(hooks, "fb-2"), "explore-2", "the trailing slot routes when the earlier slot is unusable")
  await hooks.dispose()
})

test("[US-5] legacy fallbackSlots are kept in order, not deduplicated by bucket", () => {
  const { slots, problems } = pool.parseSlots(
    {
      slots: [{ model: "opencode/a", weight: 1, bucket: "opencode" }],
      fallbackSlots: [
        { model: "opencode/b", weight: 1, bucket: "opencode" },
        { model: "other/c", weight: 1 },
      ],
    },
    "test",
  )
  assert.deepEqual(slots.map((slot) => slot.model), ["opencode/a", "opencode/b", "other/c"])
  assert.equal(slots.some((slot) => slot.fallback), false)
  assert.ok(problems.some((problem) => /fallbackSlots.*deprecated/.test(problem)), `expected a deprecation warning, got ${problems}`)
})

test("[US-5] the flat pool file folds a legacy marker into one ordered list", () => {
  const { slots, problems } = pool.parseTextSlots("primary/a  1\n# --- fallback ---\nother/x  1  ceil:2\n", "test")
  assert.deepEqual(slots.map((slot) => slot.model), ["primary/a", "other/x"])
  assert.equal(slots[0].fallback, undefined)
  assert.equal(slots[1].fallback, undefined)
  assert.equal(slots[1].ceiling, 2)
  assert.ok(problems.some((problem) => /fallback ---.*deprecated/i.test(problem)), `expected a deprecation warning, got ${problems}`)
})

// ---------------------------------------------------------------------------
// US-5 — paid last resort (approval-gated)
// ---------------------------------------------------------------------------

const paidSlots = [
  { model: "free/a", weight: 1 },
  { model: "free/b", weight: 1 },
  { model: "paid/x", weight: 2, lastResort: true },
]

const coolAll = async (hooks, pairs) => {
  for (const [providerID, modelID] of pairs) {
    await emit(hooks, "message.updated", {
      info: { role: "assistant", providerID, modelID, error: { message: "Endpoint is unavailable" } },
    })
  }
}

test("[US-5] a paid last-resort slot is never used for normal routing or overflow", async () => {
  const { hooks } = await bootPool(paidSlots, "paid-partition", { paidReserve: true })
  assert.deepEqual(await burst(hooks, 2), ["explore-1", "explore-2"], "normal slots fill first")
  assert.notEqual(await spawnExplore(hooks, "overflow"), "explore-paid", "overflow must stay in the free pool")
  await hooks.dispose()
})

test("[US-5] a paid last-resort slot is used only when every free slot is unusable", async () => {
  const { hooks, cfg } = await bootPool(paidSlots, "paid-only-when-empty", { paidReserve: true })
  assert.equal(cfg.agent["explore-paid"].model, "paid/x", "the paid variant is bound to the reserve model")
  // Paid variants are auto-allowed; the gate is the hourly cap, not a dialog.
  const taskPerm = cfg.agent["build"].permission.task
  assert.equal(taskPerm["explore-paid"], "allow", "the paid variant is auto-allowed")
  const keys = Object.keys(taskPerm)
  const firstPaid = keys.findIndex((k) => /-paid\d*$/.test(k))
  assert.ok(firstPaid >= 0, "a paid permission entry must exist")
  assert.ok(keys.slice(firstPaid).every((k) => /-paid\d*$/.test(k)), "all paid permission entries must be the trailing block (last-match-wins)")
  assert.match(keys.at(-1) ?? "", /-paid\d*$/, "the last task permission key must be a paid entry (last-match-wins)")
  await coolAll(hooks, [["free", "a"], ["free", "b"]])
  assert.equal(await spawnExplore(hooks, "paid-now"), "explore-paid", "the reserve is the last resort")
  await hooks.dispose()
})

test("[US-5] a paid last-resort slot is inert when the cap is zero", async () => {
  const { hooks, cfg } = await bootPool(paidSlots, "paid-off", { paidReserve: 0 })
  assert.ok(cfg.agent["explore-paid"], "the paid variant stays warm even when disabled")
  await coolAll(hooks, [["free", "a"], ["free", "b"]])
  await assert.rejects(
    () => spawnExplore(hooks, "paid-off-now"),
    /paid reserve is disabled/i,
    "cap 0 must refuse the paid tier",
  )
  await hooks.dispose()
})

// ---------------------------------------------------------------------------
// US-6 — observing the pool leaves it unchanged
// ---------------------------------------------------------------------------

test("[US-6] pool_status reports the routing state and marks the next slot without changing the pool", async () => {
  const clock = fakeClock()
  const { hooks } = await bootPool(weightedSlots, "slot-fill-status")

  const status = async () => (await hooks.tool.pool_status.execute({}, {})).output
  const markedSlot = (output) => {
    const marked = output.split("\n").filter((line) => line.includes("<- next"))
    assert.equal(marked.length, 1, `exactly one slot must be marked next:\n${output}`)
    return Number(/slot (\d)/.exec(marked[0])[1])
  }

  // Fill state: slot 1 is at its weight, so the next spawn belongs to slot 2.
  assert.deepEqual((await burst(hooks, 3)), FIRST_PASS.slice(0, 3), "slot 1 must fill first")
  const filling = await status()
  assert.equal(await status(), filling, `reading twice must not change the pool:\n${filling}`)
  assert.match(filling, /state 1/, `the status must name the current state:\n${filling}`)
  assert.match(filling, /usable: \d+\/\d+/, `the status must report the usable-slot gauge:\n${filling}`)
  assert.match(filling, /spawns attempted \d+/, `the status must report spawn metrics:\n${filling}`)
  assert.equal(markedSlot(filling), 2, `the fill state must mark the next under-weight slot:\n${filling}`)
  assert.equal(await spawnExplore(hooks, "status-1"), "explore-2", "the marked slot must be the next spawn")

  // At capacity: every slot is at its weight, so overflow marks the least-loaded.
  await burst(hooks, 3, "fill")
  const full = await status()
  assert.equal(await status(), full, `reading twice must not change the pool:\n${full}`)
  assert.match(full, /overflow/, `the status must name the overflow state:\n${full}`)
  assert.equal(markedSlot(full), 3, `overflow must mark the least-loaded slot:\n${full}`)
  assert.equal(await spawnExplore(hooks, "status-2"), "explore-3", "the marked slot must be the next spawn")

  // Past capacity the mark follows the least-loaded slot, not declaration order.
  const overflow = await status()
  assert.equal(await status(), overflow, `reading twice must not change the pool:\n${overflow}`)
  assert.match(overflow, /overflow/, `the status must name the overflow state:\n${overflow}`)
  assert.equal(markedSlot(overflow), 4, `overflow must mark the least-loaded slot:\n${overflow}`)
  assert.equal(await spawnExplore(hooks, "status-3"), "explore-4", "the marked slot must be the next spawn")

  clock.restore()
  await hooks.dispose()
})


// ---------------------------------------------------------------------------
// US-5 — the selection rule without the disk
// ---------------------------------------------------------------------------

const unitSlots = [
  { index: 1, model: "unit/a", weight: 3 },
  { index: 2, model: "unit/b", weight: 2 },
  { index: 3, model: "unit/c", weight: 1 },
  { index: 4, model: "unit/d", weight: 1 },
]
const unitState = { slots: unitSlots, catalog: new Map() }
const unitSlotOf = Object.fromEntries(unitSlots.map((s) => [s.model, s.index]))
const unitSnapshot = (counts = {}, cooling = {}) => ({
  counts: new Map(Object.entries(counts).map(([model, n]) => [unitSlotOf[model] ?? model, n])),
  cooling: new Map(Object.entries(cooling)),
  siblings: [],
  own: new Map(),
  dirReady: true,
})
const atWeight = { "unit/a": 3, "unit/b": 2, "unit/c": 1, "unit/d": 1 }
const atCap = { "unit/a": 6, "unit/b": 4, "unit/c": 2, "unit/d": 2 }
const allCooling = Object.fromEntries(
  unitSlots.map((slot) => [slot.model, { model: slot.model, until: Infinity, strikes: 1, reason: "test", last: 0 }]),
)

test("[US-5] pickSlot fills in declaration order, skips cooling, and overflows to the least-loaded slot", () => {
  // The lowest-index slot still below its weight.
  assert.equal(pool.pickSlot(unitState, unitSnapshot()).index, 1)
  assert.equal(pool.pickSlot(unitState, unitSnapshot({ "unit/a": 3 })).index, 2)
  assert.equal(
    pool.pickSlot(unitState, unitSnapshot({ "unit/a": 1, "unit/b": 2 })).index,
    1,
    "a lower slot under its weight comes before a higher slot that is already there",
  )

  // A lower slot under its weight always wins over a higher one.
  assert.equal(
    pool.pickSlot(unitState, unitSnapshot({ "unit/a": 2, "unit/b": 0 })).index,
    1,
    "the ordered fill must prefer the lower slot before the higher one",
  )

  // Every slot at its weight is capacity; the pick is the least-loaded slot.
  assert.equal(pool.pickSlot(unitState, unitSnapshot(atWeight)).index, 3)

  // A cooling slot is not usable, so the next ordered slot takes the pick.
  const cooling = { "unit/a": { model: "unit/a", until: Infinity, strikes: 1, reason: "test", last: 0 } }
  assert.equal(pool.pickSlot(unitState, unitSnapshot({}, cooling)).index, 2)

  // Past capacity the overflow spreads to the least-loaded usable slot rather
  // than piling onto the first one.
  const overflow = { "unit/a": 6, "unit/b": 4, "unit/c": 3, "unit/d": 2 }
  assert.equal(pool.pickSlot(unitState, unitSnapshot(overflow)).index, 4)

  // No usable slot at all is an explicit refusal, not a dead-slot pick.
  assert.equal(pool.pickSlot(unitState, unitSnapshot({}, allCooling)), undefined, "an all-cooling pool must not hand out a slot")
})

test("[US-5] poolPass reports fill, then overflow", () => {
  assert.equal(pool.poolPass(unitState, unitSnapshot()), 1)
  assert.equal(
    pool.poolPass(unitState, unitSnapshot({ "unit/a": 0, "unit/b": 4, "unit/c": 2, "unit/d": 2 })),
    1,
    "one usable slot below its weight keeps routing in the fill state",
  )
  assert.equal(pool.poolPass(unitState, unitSnapshot(atWeight)), "overflow")
  assert.equal(pool.poolPass(unitState, unitSnapshot(atCap)), "overflow")
  assert.equal(pool.poolPass(unitState, unitSnapshot({}, allCooling)), "none", "an all-cooling pool reports no routable slot")
})

test("[US-5] every pick leaves all earlier usable slots at or above their weight", () => {
  // Deterministic pseudo-random count maps: no fuzzer, no wall clock, and the
  // same cases on every run. The fill target is the slot's weight.
  let seed = 123_456_789
  const nextRandom = () => {
    seed = (seed * 1_664_525 + 1_013_904_223) % 4_294_967_296
    return seed
  }

  for (let sample = 0; sample < 25; sample++) {
    const counts = new Map()
    for (const slot of unitSlots) counts.set(slot.model, nextRandom() % 9)
    const snap = unitSnapshot(Object.fromEntries(counts))
    const pass = pool.poolPass(unitState, snap)
    const picked = pool.pickSlot(unitState, snap)
    const target = (slot) => slot.weight

    for (const lower of unitSlots.filter((slot) => slot.index < picked.index)) {
      const load = counts.get(lower.model) ?? 0
      assert.ok(
        load >= target(lower),
        `pass ${pass} picked slot ${picked.index} while lower slot ${lower.index} (load ${load}) is below its target ${target(lower)}; counts ${JSON.stringify(Object.fromEntries(counts))}`,
      )
    }
  }
})
