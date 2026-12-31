import test from "node:test"
import assert from "node:assert/strict"
import { parseSlots } from "../../../../src/contexts/model-capacity/domain/slot.ts"
import { clearCooldownAfterAuthoritativeSuccess, emptyQuotaState, recordModelFailure } from "../../../../src/contexts/model-capacity/domain/quota.ts"

const slots = parseSlots({ slots: [
  { model: "provider/a", bucket: "shared" },
  { model: "provider/b", bucket: "shared" },
  { model: "other/c" },
] }).slots

test("a quota failure cools only the actual slot, not siblings in its shared bucket", () => {
  const result = recordModelFailure(slots, emptyQuotaState(), {
    model: "provider/a", slotIndex: 1, kind: "quota", reason: "account quota", now: 1000,
  })
  assert.deepEqual(result.decision.affectedModels, ["provider/a"])
  assert.deepEqual(result.decision.affectedSlotIndices, [1])
  assert.equal(result.state.cooldowns["slot:1:provider/a"].until, 1000 + 15 * 60_000)
  assert.equal(result.state.cooldowns["slot:2:provider/a"], undefined)
  assert.equal(result.state.cooldowns["slot:3:other/c"], undefined)
})

test("strike escalation and quarantine are isolated to the affected slot", () => {
  let state = emptyQuotaState()
  for (let i = 0; i < 4; i++) {
    const result = recordModelFailure(slots, state, {
      model: "provider/a", slotIndex: 1, kind: "quota", reason: "quota", now: 1000 + i * 1000,
    })
    state = result.state
    if (i === 3) {
      assert.equal(result.decision.strikes, 4)
      assert.equal(result.decision.quarantined, true)
    }
  }
  assert.ok(state.quarantinedSlots?.includes("slot:1:provider/a"))
  assert.ok(!state.quarantinedSlots?.includes("slot:2:provider/a"))
  assert.deepEqual(state.quarantined, [])
})

test("unavailable endpoints cool briefly without increasing slot strike memory", () => {
  const first = recordModelFailure(slots, emptyQuotaState(), {
    model: "provider/a", slotIndex: 1, kind: "unavailable", reason: "endpoint unavailable", now: 1000,
  })
  assert.equal(first.decision.strikes, 0)
  assert.equal(first.state.strikes["slot:1:provider/a"], undefined)
  assert.equal(first.decision.until, 61000)
  assert.equal(first.state.cooldowns["slot:2:provider/a"], undefined)
})

test("daily quota honors a stated reset and otherwise expires at UTC midnight", () => {
  const now = Date.UTC(2026, 0, 1, 23, 0)
  const stated = recordModelFailure(slots, emptyQuotaState(), {
    model: "provider/a", slotIndex: 1, kind: "daily-quota", reason: "daily", now, retryAfterMs: 2 * 60 * 60_000,
  })
  assert.equal(stated.decision.until, now + 2 * 60 * 60_000)
  const inferred = recordModelFailure(slots, emptyQuotaState(), {
    model: "provider/a", slotIndex: 1, kind: "daily-quota", reason: "daily", now,
  })
  assert.equal(inferred.decision.until, Date.UTC(2026, 0, 2))
})

test("authoritative success clears only the exact slot's cooldown and strike state", () => {
  const duplicateSlots = parseSlots({ slots: [
    { model: "provider/a", bucket: "shared" },
    { model: "provider/a", bucket: "shared" },
  ] }).slots
  let state = emptyQuotaState()
  state = recordModelFailure(duplicateSlots, state, {
    model: "provider/a", slotIndex: 1, kind: "quota", reason: "quota A", now: 1000,
  }).state
  state = recordModelFailure(duplicateSlots, state, {
    model: "provider/a", slotIndex: 2, kind: "quota", reason: "quota B", now: 1000,
  }).state
  const cleared = clearCooldownAfterAuthoritativeSuccess(duplicateSlots, state, "provider/a", 2)
  assert.ok(cleared.cooldowns["slot:1:provider/a"])
  assert.equal(cleared.cooldowns["slot:2:provider/a"], undefined)
  assert.ok(cleared.strikes["slot:1:provider/a"])
  assert.equal(cleared.strikes["slot:2:provider/a"], undefined)
  assert.deepEqual(cleared.quarantinedSlots, [])
})

test("model-scoped failure without a LaCode slot does not touch configured slot cooldowns", () => {
  const result = recordModelFailure(slots, emptyQuotaState(), {
    model: "provider/a", kind: "quota", reason: "root session quota", now: 1000,
  })
  assert.ok(result.state.cooldowns["model:provider/a"])
  assert.equal(result.state.cooldowns["slot:1:provider/a"], undefined)
  assert.deepEqual(result.decision.affectedModels, ["provider/a"])
})
