import test from "node:test"
import assert from "node:assert/strict"
import { createModelCapacity } from "../../../../src/contexts/model-capacity/application/create-model-capacity.ts"
import { emptyModelCapacityState } from "../../../../src/contexts/model-capacity/domain/state.ts"
import { parseSlots } from "../../../../src/contexts/model-capacity/domain/slot.ts"

function memoryRepository(initial) {
  let state = structuredClone(initial)
  return {
    load: async () => structuredClone(state),
    transact: async operation => operation(state),
  }
}

test("capacity claims are durable, idempotent, and released exactly once", async () => {
  const state = emptyModelCapacityState()
  state.slots = parseSlots({ slots: [{ model: "provider/a", weight: 1 }] }).slots
  const repository = memoryRepository(state)
  const capacity = await createModelCapacity({ repository, now: () => 100 })
  const selected = await capacity.candidates()
  const slot = selected.candidates[0]
  const first = await capacity.claim({ id: "claim-1", slotIndex: slot.index, ownerSession: "parent" })
  const duplicate = await capacity.claim({ id: "claim-1", slotIndex: slot.index, ownerSession: "parent" })
  assert.equal(first.acquired, true)
  assert.equal(duplicate.acquired, true)
  assert.equal((await capacity.snapshot()).claims.length, 1)
  assert.equal(await capacity.release("claim-1"), true)
  assert.equal(await capacity.release("claim-1"), false)
})

test("claim revalidates cooldown after candidate selection", async () => {
  const state = emptyModelCapacityState()
  state.slots = parseSlots({ slots: [{ model: "provider/a" }] }).slots
  const repository = memoryRepository(state)
  const capacity = await createModelCapacity({ repository, now: () => 100 })
  const candidate = (await capacity.candidates()).candidates[0]
  await capacity.recordFailure({ model: "provider/a", kind: "quota", reason: "quota", retryAfterMs: 60_000 })
  const result = await capacity.claim({ id: "claim-1", slotIndex: candidate.index, ownerSession: "parent" })
  assert.equal(result.acquired, false)
  assert.match(result.reason, /no longer routable/)
})

test("paid reserve is admitted only after ordinary capacity is exhausted", async () => {
  const state = emptyModelCapacityState()
  state.slots = parseSlots({ slots: [
    { model: "provider/free" },
    { model: "paid/model", lastResort: true },
  ] }).slots
  const repository = memoryRepository(state)
  const capacity = await createModelCapacity({ repository, paidReserve: 5, now: () => 100 })
  assert.equal((await capacity.candidates()).candidates[0].model, "provider/free")
  await capacity.recordFailure({ model: "provider/free", kind: "quota", reason: "quota", retryAfterMs: 60_000 })
  const reserve = await capacity.candidates()
  assert.equal(reserve.candidates[0].model, "paid/model")
  assert.equal(reserve.paidReserve.allowed, true)
  const claim = await capacity.claim({ id: "paid-claim", slotIndex: reserve.candidates[0].index, ownerSession: "parent" })
  assert.equal(claim.acquired, true)
  assert.equal((await capacity.candidates()).candidates.length, 0)
})

test("rolling-hour paid usage expires without a lifetime spend cap", async () => {
  const state = emptyModelCapacityState()
  const repository = memoryRepository(state)
  let timestamp = 1000
  const capacity = await createModelCapacity({ repository, now: () => timestamp })
  await capacity.recordPaidUsage(100)
  assert.equal((await capacity.snapshot()).paidSpend.cents, 100)
  timestamp += 60 * 60_000 + 1
  assert.equal((await capacity.snapshot()).paidSpend.cents, 100)
  const candidates = await capacity.candidates()
  assert.equal(candidates.paidReserve, undefined)
})

test("restores an already-running worker claim even after its model enters cooldown", async () => {
  const state = emptyModelCapacityState()
  state.slots = parseSlots({ slots: [{ model: "provider/a" }] }).slots
  const repository = memoryRepository(state)
  const capacity = await createModelCapacity({ repository, now: () => 100 })
  await capacity.recordFailure({ model: "provider/a", kind: "quota", reason: "quota", retryAfterMs: 60_000 })
  const restored = await capacity.restoreClaim({
    id: "existing-worker-claim", slotIndex: 1, ownerSession: "parent", workerSession: "child",
  })
  assert.equal(restored.acquired, true)
  assert.equal(restored.claim.model, "provider/a")
})
