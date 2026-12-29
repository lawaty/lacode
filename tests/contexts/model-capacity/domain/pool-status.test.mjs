import test from "node:test"
import assert from "node:assert/strict"
import { projectModelPoolStatus } from "../../../../src/contexts/model-capacity/domain/pool-status.ts"
import { parseSlots } from "../../../../src/contexts/model-capacity/domain/slot.ts"
import { emptyModelCapacityState } from "../../../../src/contexts/model-capacity/domain/state.ts"

test("projects active sessions, parallel ceilings, and role from authoritative claims", () => {
  const state = emptyModelCapacityState()
  state.slots = parseSlots({ slots: [
    { model: "p/fast", weight: 2, ceiling: 3 },
    { model: "p/backup", weight: 1, standby: true },
    { model: "paid/last", weight: 1, lastResort: true },
  ] }).slots
  state.claims = [
    { id: "a", slotIndex: 1, model: "p/fast", quotaBucket: "p/fast", ownerSession: "root", acquiredAt: 1, heartbeatAt: 1, processId: "test", lastResort: false },
    { id: "b", slotIndex: 1, model: "p/fast", quotaBucket: "p/fast", ownerSession: "root", acquiredAt: 1, heartbeatAt: 1, processId: "test", lastResort: false },
  ]
  const result = projectModelPoolStatus({ state, now: 100, availability: { connectedProviders: new Set(["p", "paid"]) } })
  assert.equal(result.activeSessions, 2)
  assert.equal(result.maxParallelSessions, 5)
  assert.equal(result.configuredSlots, 3)
  assert.equal(result.slots[0].state, "busy")
  assert.equal(result.slots[0].remainingSessions, 1)
  assert.equal(result.slots[1].role, "standby")
  assert.equal(result.slots[2].role, "last-resort")
})

test("reports cooldown expiry and remaining time for shared quota state", () => {
  const state = emptyModelCapacityState()
  state.slots = parseSlots({ slots: [{ model: "p/a", bucket: "shared" }, { model: "p/b", bucket: "shared" }] }).slots
  state.quota.cooldowns["p/a"] = { model: "p/a", until: 9000, strikes: 2, reason: "rate limit", lastFailureAt: 1000 }
  state.quota.cooldowns["p/b"] = { model: "p/b", until: 9000, strikes: 2, reason: "rate limit", lastFailureAt: 1000 }
  const result = projectModelPoolStatus({ state, now: 4000 })
  assert.equal(result.slots[0].state, "cooling-down")
  assert.equal(result.slots[0].cooldownUntil, 9000)
  assert.equal(result.slots[0].cooldownRemainingMs, 5000)
  assert.equal(result.slots[0].reason, "rate limit")
})

test("does not label a provider unavailable when no authoritative provider snapshot exists", () => {
  const state = emptyModelCapacityState()
  state.slots = parseSlots({ slots: [{ model: "p/a" }] }).slots
  const result = projectModelPoolStatus({ state, now: 100 })
  assert.equal(result.slots[0].state, "available")
})

test("does not count paid last-resort slots as dispatchable while ordinary capacity is available", () => {
  const state = emptyModelCapacityState()
  state.slots = parseSlots({ slots: [
    { model: "free/ordinary", weight: 1 },
    { model: "paid/reserve", weight: 1, lastResort: true },
  ] }).slots
  const result = projectModelPoolStatus({
    state,
    now: 100,
    availability: { connectedProviders: new Set(["free", "paid"]) },
  })
  assert.equal(result.dispatchableSlots, 1)
})
