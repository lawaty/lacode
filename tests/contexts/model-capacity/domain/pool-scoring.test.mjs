import test from "node:test"
import assert from "node:assert/strict"
import { emptyOperationalAggregate } from "../../../../src/contexts/model-capacity/domain/operational-statistics.ts"
import { scoreDiscoveredModel, scoreDiscoveredModels } from "../../../../src/contexts/model-capacity/domain/pool-scoring.ts"

const model = (overrides = {}) => ({
  model: "provider/model-a", provider: "provider", status: "active",
  context: 200_000, output: 8_000, inputText: true, outputText: true, toolCall: true,
  ...overrides,
})

test("scores supported chat models using metadata and conservative priors", () => {
  const scored = scoreDiscoveredModel(model(), emptyOperationalAggregate())
  assert.ok(scored)
  assert.ok(scored.score > 0 && scored.score <= 100)
  assert.equal(scored.reliabilityConfidence, 0)
  assert.equal(scored.reliability, 0.75)
  assert.ok(scored.score > 55)
  assert.equal(scored.explorationConfidence, 0)
  assert.equal(scored.capacityConfidence, 0)
})

test("rejects inactive, non-text, media-output, undersized and non-tool models", () => {
  assert.equal(scoreDiscoveredModel(model({ status: "disabled" })), undefined)
  assert.equal(scoreDiscoveredModel(model({ outputText: false })), undefined)
  assert.equal(scoreDiscoveredModel(model({ outputImage: true })), undefined)
  assert.equal(scoreDiscoveredModel(model({ context: 64_000 })), undefined)
  assert.equal(scoreDiscoveredModel(model({ toolCall: false })), undefined)
})

test("keeps alpha and beta preview models eligible when their other capabilities fit", () => {
  assert.ok(scoreDiscoveredModel(model({ status: "alpha" })))
  assert.ok(scoreDiscoveredModel(model({ status: "beta" })))
})

test("successful operational history improves conservative reliability with confidence", () => {
  const stats = { ...emptyOperationalAggregate(), attempted: 80, completed: 76, failed: 4 }
  const scored = scoreDiscoveredModel(model(), stats)
  assert.ok(scored)
  assert.ok(scored.reliabilityConfidence > 0.9)
  assert.ok(scored.explorationConfidence > 0.9)
  assert.ok(scored.scoreBreakdown.reliability > 0.7)
})

test("sustainable capacity uses both tokens and tasks observed before rate limits", () => {
  const unseen = scoreDiscoveredModel(model(), emptyOperationalAggregate())!
  const observed = scoreDiscoveredModel(model(), {
    ...emptyOperationalAggregate(),
    attempted: 12, completed: 10, rateLimitSamples: 5,
    tokensBeforeRateLimitTotal: 2_000_000, tasksBeforeRateLimitTotal: 30,
  })!
  assert.ok(observed.capacityConfidence > 0.6)
  assert.ok(observed.scoreBreakdown.sustainableCapacity > unseen.scoreBreakdown.sustainableCapacity)
})

test("candidate ranking is deterministic", () => {
  const ranked = scoreDiscoveredModels([model({ model: "provider/z" }), model({ model: "provider/a" })], { models: {} })
  assert.deepEqual(ranked.map(item => item.model), ["provider/a", "provider/z"])
})

test("provider history informs an unseen model without double-counting its own runs", () => {
  const unseen = scoreDiscoveredModel(model(), emptyOperationalAggregate())!
  const providerHistory = {
    ...emptyOperationalAggregate(),
    attempted: 100, completed: 95, failed: 5,
    rateLimitSamples: 10, tokensBeforeRateLimitTotal: 5_000_000,
    tasksBeforeRateLimitTotal: 50,
  }
  const learned = scoreDiscoveredModel(model(), emptyOperationalAggregate(), providerHistory)!
  assert.ok(learned.reliability > unseen.reliability)
  assert.ok(learned.reliabilityConfidence > 0.9)
  assert.equal(learned.explorationConfidence, 0)
  assert.equal(learned.capacityConfidence, 0)
  assert.equal(learned.scoreBreakdown.sustainableCapacity, unseen.scoreBreakdown.sustainableCapacity)
})

test("model-specific history is not counted again as provider-only evidence", () => {
  const history = { ...emptyOperationalAggregate(), attempted: 20, completed: 18, failed: 2 }
  const modelOnly = scoreDiscoveredModel(model(), history)!
  const sameProviderHistory = scoreDiscoveredModel(model(), history, history)!
  assert.equal(sameProviderHistory.reliabilityConfidence, modelOnly.reliabilityConfidence)
  assert.equal(sameProviderHistory.reliability, modelOnly.reliability)
})

test("rate-limit capacity evidence follows quota domains rather than provider identity", () => {
  const candidates = [
    model({ model: "provider/model-a", provider: "provider" }),
    model({ model: "provider/model-b", provider: "provider" }),
  ]
  const bucketA = {
    ...emptyOperationalAggregate(),
    rateLimitSamples: 5,
    tokensBeforeRateLimitTotal: 2_000_000,
    tasksBeforeRateLimitTotal: 30,
  }
  const bucketB = {
    ...emptyOperationalAggregate(),
    rateLimitSamples: 5,
    tokensBeforeRateLimitTotal: 100_000,
    tasksBeforeRateLimitTotal: 5,
  }
  const perModel = scoreDiscoveredModels(candidates, {
    models: {},
    buckets: { "model:provider/model-a": bucketA, "model:provider/model-b": bucketB },
  }, { provider: { quotaScope: "per-model" } })
  assert.ok(perModel[0].scoreBreakdown.sustainableCapacity > perModel[1].scoreBreakdown.sustainableCapacity)

  const shared = scoreDiscoveredModels(candidates, {
    models: {},
    buckets: { "provider:provider": bucketA },
  }, { provider: { quotaScope: "shared" } })
  assert.equal(shared[0].capacityConfidence, shared[1].capacityConfidence)
  assert.equal(shared[0].scoreBreakdown.sustainableCapacity, shared[1].scoreBreakdown.sustainableCapacity)
})
