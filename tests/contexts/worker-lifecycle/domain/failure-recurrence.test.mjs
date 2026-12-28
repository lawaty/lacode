import test from "node:test"
import assert from "node:assert/strict"
import { FailureRecurrencePolicy } from "../../../../src/contexts/worker-lifecycle/domain/failure-recurrence.ts"

const failure = (overrides = {}) => ({
  workerId: "worker-1",
  targetId: "parent-1",
  actualModel: "provider/model",
  cause: "quota-exhausted",
  occurredAt: 100,
  ...overrides,
})

test("failure breaker blocks the second consecutive identical failure", () => {
  const policy = new FailureRecurrencePolicy(2)
  assert.equal(policy.record(failure()).kind, "allow")
  assert.equal(policy.record(failure({ occurredAt: 200 })).kind, "block")
  assert.equal(policy.decisionFor("parent-1", "provider/model", "quota-exhausted").kind, "block")
})

test("failure fingerprint uses tuple identity, not delimiter concatenation", () => {
  const policy = new FailureRecurrencePolicy(2)
  policy.record(failure({ targetId: "parent|provider", actualModel: "model" }))
  const result = policy.record(failure({ targetId: "parent", actualModel: "provider|model", occurredAt: 200 }))
  assert.equal(result.kind, "allow")
})

test("successful progress on the same model clears its failure streak", () => {
  const policy = new FailureRecurrencePolicy(2)
  policy.record(failure())
  policy.recordSuccessfulProgress("parent-1", "provider/model")
  assert.equal(policy.record(failure({ occurredAt: 200 })).kind, "allow")
})

test("failure state survives snapshot restoration", () => {
  const original = new FailureRecurrencePolicy(2)
  original.record(failure())
  const restored = new FailureRecurrencePolicy(2)
  restored.restore(original.snapshot())
  assert.equal(restored.record(failure({ occurredAt: 200 })).kind, "block")
})

test("out-of-order failures are rejected", () => {
  const policy = new FailureRecurrencePolicy(2)
  policy.record(failure())
  assert.throws(() => policy.record(failure({ occurredAt: 99 })), /chronological/)
})
