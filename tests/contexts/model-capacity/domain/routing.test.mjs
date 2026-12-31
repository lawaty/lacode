import test from "node:test"
import assert from "node:assert/strict"
import { parseSlots } from "../../../../src/contexts/model-capacity/domain/slot.ts"
import { orderedCandidates, pickSlot, providerReady, routingSlots } from "../../../../src/contexts/model-capacity/domain/routing.ts"

const slots = parseSlots({ slots: [
  { model: "p/first", weight: 2, ceiling: 4, context: 128000 },
  { model: "p/second", weight: 1, context: 256000 },
  { model: "q/third", weight: 1, context: 512000 },
] }).slots
const snapshot = (claims = [], cooldowns = new Map()) => ({ claims, cooldowns })

test("weighted passes fill each slot to weight before the next pass", () => {
  assert.equal(pickSlot(slots, snapshot()).index, 1)
  assert.equal(pickSlot(slots, snapshot([{ slotIndex: 1 }])).index, 1)
  assert.equal(pickSlot(slots, snapshot([{ slotIndex: 1 }, { slotIndex: 1 }])).index, 2)
})

test("context-aware routing selects the smallest known adequate model", () => {
  assert.equal(pickSlot(slots, snapshot(), {}, { neededContext: 200000 }).model, "p/second")
})

test("ordered candidates put the selected slot first and keep alternates", () => {
  const result = orderedCandidates(slots, snapshot(), {}, { neededContext: 200000 })
  assert.equal(result[0].model, "p/second")
  assert.equal(result.length, 3)
  assert.equal(result[1].model, "q/third")
})

test("standby capacity only replaces long-cooled or quarantined primary capacity", () => {
  const configured = parseSlots({
    slots: [{ model: "p/a", weight: 1 }, { model: "p/b", weight: 1 }],
    standbySlots: [{ model: "s/backup", weight: 1 }],
  }).slots
  const short = routingSlots(configured, snapshot([], new Map([["slot:1:p/a", { model: "p/a", slotIndex: 1, until: 20 * 60_000, strikes: 1, reason: "quota", lastFailureAt: 0 }]])), {}, 0)
  assert.equal(short.primary.some(slot => slot.standby), false)
  const long = routingSlots(configured, snapshot([], new Map([["slot:1:p/a", { model: "p/a", slotIndex: 1, until: 2 * 60 * 60_000, strikes: 1, reason: "quota", lastFailureAt: 0 }]])), {}, 0)
  assert.equal(long.primary.some(slot => slot.standby), true)
})

test("paid last-resort models are not mixed into ordinary routing", () => {
  const configured = parseSlots({ slots: [
    { model: "p/free", weight: 1 },
    { model: "paid/model", weight: 1, lastResort: true },
  ] }).slots
  const result = routingSlots(configured, snapshot())
  assert.equal(result.primary.length, 1)
  assert.equal(result.lastResort.length, 0)
  const exhausted = routingSlots(configured, snapshot([], new Map([["slot:1:p/free", {
    model: "p/free", slotIndex: 1, until: 100000, strikes: 1, reason: "quota", lastFailureAt: 0,
  }]])), {}, 0)
  assert.equal(exhausted.primary.length, 0)
  assert.equal(exhausted.lastResort[0].model, "paid/model")
  assert.equal(pickSlot(configured, snapshot(), {}, { includeLastResort: true, now: 0 }).model, "p/free")
  assert.equal(pickSlot(configured, snapshot([], new Map([["slot:1:p/free", {
    model: "p/free", slotIndex: 1, until: 100000, strikes: 1, reason: "quota", lastFailureAt: 0,
  }]])), {}, { includeLastResort: true, now: 0 }).model, "paid/model")
})

test("uses OpenCode connected providers as the credential authority but keeps its internal provider available", () => {
  assert.equal(providerReady("provider/model", { connectedProviders: new Set(["provider"]) }), true)
  assert.equal(providerReady("other/model", { connectedProviders: new Set(["provider"]) }), false)
  assert.equal(providerReady("opencode/model", { connectedProviders: new Set() }), true)
  assert.equal(providerReady("provider/model", {}), true)
})

test("rejects models marked deprecated by the OpenCode catalog", () => {
  const configured = parseSlots({ slots: [{ model: "p/deprecated" }] }).slots
  const result = routingSlots(configured, snapshot(), {
    connectedProviders: new Set(["p"]),
    catalog: new Map([["p/deprecated", "deprecated"]]),
  })
  assert.equal(result.primary.length, 0)
})

test("cooldown and quarantine are isolated to the affected slot when models are duplicated", () => {
  const configured = parseSlots({ slots: [
    { model: "p/model", bucket: "shared" },
    { model: "p/model", bucket: "shared" },
  ] }).slots
  const result = routingSlots(
    configured,
    snapshot([], new Map([["slot:1:p/model", { model: "p/model", slotIndex: 1, until: 100000, strikes: 1, reason: "quota", lastFailureAt: 0 }]])),
    { quarantinedSlots: new Set(["slot:1:p/model"]) },
    0,
  )
  assert.deepEqual(result.primary.map(slot => slot.index), [2])
})

test("a replacement model does not inherit the previous model's slot cooldown", () => {
  const oldSlot = parseSlots({ slots: [{ model: "p/old" }] }).slots[0]
  const replacement = parseSlots({ slots: [{ model: "p/new" }] }).slots[0]
  const cooldowns = new Map([["slot:1:p/old", {
    model: "p/old", slotIndex: 1, until: 100000, strikes: 1, reason: "quota", lastFailureAt: 0,
  }]])
  const result = routingSlots([replacement], snapshot([], cooldowns), {}, 0)
  assert.deepEqual(result.primary.map(slot => slot.model), ["p/new"])
})

test("keeps OpenCode alpha and beta preview models routable", () => {
  const configured = parseSlots({ slots: [
    { model: "p/alpha" }, { model: "p/beta" },
  ] }).slots
  const result = routingSlots(configured, snapshot(), {
    connectedProviders: new Set(["p"]),
    catalog: new Map([["p/alpha", "alpha"], ["p/beta", "beta"]]),
  })
  assert.equal(result.primary.length, 2)
})


test("root or pinned model-scoped failure evidence never cools every configured slot", () => {
  const configured = parseSlots({ slots: [
    { model: "p/model", bucket: "shared" },
    { model: "p/model", bucket: "shared" },
  ] }).slots
  const modelCooldown = new Map([["model:p/model", {
    model: "p/model", until: 100000, strikes: 1, reason: "root session quota", lastFailureAt: 0,
  }]])
  const result = routingSlots(configured, snapshot([], modelCooldown), {}, 0)
  assert.deepEqual(result.primary.map(slot => slot.index), [1, 2])
})
