import test from "node:test"
import assert from "node:assert/strict"
import { parseSlots } from "../../../../src/contexts/model-capacity/domain/slot.ts"
import { clearCooldownAfterAuthoritativeSuccess, emptyQuotaState, recordModelFailure } from "../../../../src/contexts/model-capacity/domain/quota.ts"

const slots = parseSlots({ slots: [
  { model: "provider/a", bucket: "shared" },
  { model: "provider/b", bucket: "shared" },
  { model: "other/c" },
] }).slots

test("a quota failure cools only the model that actually failed, even in a shared bucket", () => {
  const result = recordModelFailure(slots, emptyQuotaState(), {
    model: "provider/a", kind: "quota", reason: "account quota", now: 1000,
  })
  assert.deepEqual(result.decision.affectedModels, ["provider/a"])
  assert.equal(result.state.cooldowns["provider/a"].until, 1000 + 15 * 60_000)
  assert.equal(result.state.cooldowns["provider/b"], undefined)
  assert.equal(result.state.cooldowns["other/c"], undefined)
})

test("failure strikes and quarantine are independent for models sharing a quota bucket", () => {
  let state = emptyQuotaState()
  for (let i = 0; i < 4; i++) {
    const result = recordModelFailure(slots, state, {
      model: "provider/a", kind: "quota", reason: "quota", now: 1000 + i * 1000,
    })
    state = result.state
    if (i === 3) {
      assert.equal(result.decision.strikes, 4)
      assert.equal(result.decision.quarantined, true)
    }
  }
  assert.ok(state.quarantined.includes("provider/a"))
  assert.ok(!state.quarantined.includes("provider/b"))
  assert.equal(state.strikes["provider/b"], undefined)
})

test("unavailable endpoints cool briefly without increasing model strike memory", () => {
  const first = recordModelFailure(slots, emptyQuotaState(), {
    model: "provider/a", kind: "unavailable", reason: "endpoint unavailable", now: 1000,
  })
  assert.equal(first.decision.strikes, 0)
  assert.equal(first.state.strikes["provider/a"], undefined)
  assert.equal(first.decision.until, 61000)
  assert.equal(first.state.cooldowns["provider/b"], undefined)
})

test("daily quota honors a stated reset and otherwise expires at UTC midnight", () => {
  const now = Date.UTC(2026, 0, 1, 23, 0)
  const stated = recordModelFailure(slots, emptyQuotaState(), {
    model: "provider/a", kind: "daily-quota", reason: "daily", now, retryAfterMs: 2 * 60 * 60_000,
  })
  assert.equal(stated.decision.until, now + 2 * 60 * 60_000)
  const inferred = recordModelFailure(slots, emptyQuotaState(), {
    model: "provider/a", kind: "daily-quota", reason: "daily", now,
  })
  assert.equal(inferred.decision.until, Date.UTC(2026, 0, 2))
})

test("authoritative success clears only that model's cooldown and strike state", () => {
  let state = emptyQuotaState()
  state = recordModelFailure(slots, state, {
    model: "provider/a", kind: "quota", reason: "quota A", now: 1000,
  }).state
  state = recordModelFailure(slots, state, {
    model: "provider/b", kind: "quota", reason: "quota B", now: 1000,
  }).state
  const cleared = clearCooldownAfterAuthoritativeSuccess(slots, state, "provider/b")
  assert.ok(cleared.cooldowns["provider/a"])
  assert.equal(cleared.cooldowns["provider/b"], undefined)
  assert.ok(cleared.strikes["provider/a"])
  assert.equal(cleared.strikes["provider/b"], undefined)
  assert.ok(cleared.quarantined.every(item => item !== "provider/b"))
})
