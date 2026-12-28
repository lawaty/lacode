import test from "node:test"
import assert from "node:assert/strict"
import { evaluatePaidReserve, normalizePaidReserve } from "../../../../src/contexts/model-capacity/domain/paid-reserve.ts"

test("paidReserve defaults to five cents per paid slot and supports explicit disable", () => {
  assert.equal(normalizePaidReserve(undefined).centsPerSlotPerHour, 5)
  assert.equal(normalizePaidReserve(true).centsPerSlotPerHour, 5)
  assert.equal(normalizePaidReserve(false).centsPerSlotPerHour, 0)
  assert.equal(normalizePaidReserve(12).centsPerSlotPerHour, 12)
})

test("paid last-resort admission requires ordinary exhaustion and rolling-hour headroom", () => {
  const policy = normalizePaidReserve(5)
  assert.equal(evaluatePaidReserve({
    policy, paidSlotCount: 2, spentCents: 0, inFlightPaidClaims: 0, ordinaryCapacityAvailable: true,
  }).allowed, false)
  assert.equal(evaluatePaidReserve({
    policy, paidSlotCount: 2, spentCents: 5, inFlightPaidClaims: 0, ordinaryCapacityAvailable: false,
  }).allowed, true)
  assert.equal(evaluatePaidReserve({
    policy, paidSlotCount: 2, spentCents: 5, inFlightPaidClaims: 1, ordinaryCapacityAvailable: false,
  }).allowed, false)
})

test("paidReserve is rolling-hour admission control, not a lifetime cost ceiling", () => {
  const decision = evaluatePaidReserve({
    policy: normalizePaidReserve(5), paidSlotCount: 1, spentCents: 100, inFlightPaidClaims: 0,
    ordinaryCapacityAvailable: false,
  })
  assert.equal(decision.allowed, false)
  assert.equal(decision.budgetCents, 5)
})
