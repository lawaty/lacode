import test from "node:test"
import assert from "node:assert/strict"
import { parseSlots } from "../../../../src/contexts/model-capacity/domain/slot.ts"
import { clearCooldownAfterAuthoritativeSuccess, emptyQuotaState, recordModelFailure } from "../../../../src/contexts/model-capacity/domain/quota.ts"

const slots = parseSlots({ slots: [
  { model: "provider/a", bucket: "shared" },
  { model: "provider/b", bucket: "shared" },
  { model: "other/c" },
] }).slots

test("quota failure cools every model sharing the same bucket", () => {
  const result = recordModelFailure(slots, emptyQuotaState(), {
    model: "provider/a", kind: "quota", reason: "account quota", now: 1000,
  })
  assert.deepEqual(result.decision.affectedModels, ["provider/a", "provider/b"])
  assert.equal(result.state.cooldowns["provider/a"].until, 1000 + 15 * 60_000)
  assert.ok(result.state.cooldowns["provider/b"])
  assert.equal(result.state.cooldowns["other/c"], undefined)
})

test("shared quota failures escalate and quarantine after repeated short-cycle failures", () => {
  let state = emptyQuotaState()
  for (let i = 0; i < 4; i++) {
    const result = recordModelFailure(slots, state, {
      model: i % 2 ? "provider/b" : "provider/a",
      kind: "quota", reason: "quota", now: 1000 + i * 1000,
    })
    state = result.state
    if (i === 3) {
      assert.equal(result.decision.strikes, 4)
      assert.equal(result.decision.quarantined, true)
    }
  }
  assert.ok(state.quarantined.includes("provider/a"))
  assert.ok(state.quarantined.includes("provider/b"))
})

test("unavailable endpoints cool briefly without increasing strike memory", () => {
  const first = recordModelFailure(slots, emptyQuotaState(), {
    model: "provider/a", kind: "unavailable", reason: "endpoint unavailable", now: 1000,
  })
  assert.equal(first.decision.strikes, 0)
  assert.equal(first.state.strikes["shared"], undefined)
  assert.equal(first.decision.until, 61000)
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

test("only authoritative success clears shared cooldown and strike state", () => {
  const failed = recordModelFailure(slots, emptyQuotaState(), {
    model: "provider/a", kind: "quota", reason: "quota", now: 1000,
  })
  const cleared = clearCooldownAfterAuthoritativeSuccess(slots, failed.state, "provider/b")
  assert.equal(cleared.cooldowns["provider/a"], undefined)
  assert.equal(cleared.cooldowns["provider/b"], undefined)
  assert.equal(cleared.strikes.shared, undefined)
})
