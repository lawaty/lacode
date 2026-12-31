import test from "node:test"
import assert from "node:assert/strict"
import {
  emptyOperationalAggregate, emptyOperationalStatistics, estimateOperationalSuitability, operationalRates, recordExecution, recordRateLimit,
} from "../../../../src/contexts/model-capacity/domain/operational-statistics.ts"

test("aggregates execution outcomes and token usage at model, provider, and bucket levels", () => {
  let statistics = emptyOperationalStatistics()
  statistics = recordExecution(statistics, {
    executionId: "exec-1", model: "opencode-go/model-a", provider: "opencode-go",
    quotaBucket: "go-account", outcome: "completed", inputTokens: 100, outputTokens: 50,
    durationMs: 2000, occurredAt: 10,
  }).statistics
  statistics = recordExecution(statistics, {
    executionId: "exec-2", model: "opencode-go/model-a", provider: "opencode-go",
    quotaBucket: "go-account", outcome: "failed", inputTokens: 20, outputTokens: 0,
    durationMs: 500, userIntervened: true, occurredAt: 20,
  }).statistics

  const model = statistics.models["opencode-go/model-a"]
  assert.equal(model.attempted, 2)
  assert.equal(model.completed, 1)
  assert.equal(model.failed, 1)
  assert.equal(model.inputTokens, 120)
  assert.equal(model.outputTokens, 50)
  assert.equal(model.userInterventions, 1)
  assert.equal(operationalRates(model).completionRate, 0.5)
  assert.equal(statistics.providers["opencode-go"].attempted, 2)
  assert.equal(statistics.buckets["go-account"].attempted, 2)
})

test("deduplicates execution events and rejects invalid usage", () => {
  const first = recordExecution(undefined, {
    executionId: "exec-1", model: "p/m", provider: "p", quotaBucket: "p-account",
    outcome: "completed", occurredAt: 1,
  })
  const duplicate = recordExecution(first.statistics, {
    executionId: "exec-1", model: "p/m", provider: "p", quotaBucket: "p-account",
    outcome: "failed", occurredAt: 2,
  })
  assert.equal(duplicate.recorded, false)
  assert.equal(duplicate.statistics.models["p/m"].completed, 1)
  assert.throws(() => recordExecution(undefined, {
    executionId: "bad", model: "p/m", provider: "p", quotaBucket: "p-account",
    outcome: "completed", inputTokens: -1, occurredAt: 1,
  }), /non-negative/)
})

test("rate-limit samples capture bucket and per-model work since the previous limit", () => {
  let statistics = emptyOperationalStatistics()
  for (const observation of [
    { executionId: "1", model: "p/a", provider: "p", quotaBucket: "account", outcome: "completed", inputTokens: 100, outputTokens: 50, occurredAt: 1 },
    { executionId: "2", model: "p/b", provider: "p", quotaBucket: "account", outcome: "failed", inputTokens: 40, outputTokens: 10, occurredAt: 2 },
  ]) statistics = recordExecution(statistics, observation).statistics
  statistics = recordRateLimit(statistics, {
    eventId: "limit-1", model: "p/a", provider: "p", quotaBucket: "account", occurredAt: 3,
  }).statistics

  assert.equal(statistics.buckets.account.tokensBeforeRateLimitTotal, 200)
  assert.equal(statistics.buckets.account.tasksBeforeRateLimitTotal, 2)
  assert.equal(statistics.models["p/a"].tokensBeforeRateLimitTotal, 150)
  assert.equal(statistics.models["p/b"].tokensBeforeRateLimitTotal, 50)
  assert.equal(statistics.providers.p.tokensBeforeRateLimitTotal, 200)
  assert.equal(statistics.pendingByBucket.account.tokens, 0)

  statistics = recordExecution(statistics, {
    executionId: "3", model: "p/a", provider: "p", quotaBucket: "account",
    outcome: "completed", inputTokens: 10, outputTokens: 10, occurredAt: 4,
  }).statistics
  statistics = recordRateLimit(statistics, {
    eventId: "limit-2", model: "p/a", provider: "p", quotaBucket: "account", occurredAt: 5,
  }).statistics
  assert.equal(statistics.buckets.account.tokensBeforeRateLimitTotal, 220)
  assert.equal(statistics.buckets.account.rateLimitSamples, 2)
})

test("rate-limit events are idempotent", () => {
  const first = recordRateLimit(undefined, {
    eventId: "limit-1", model: "p/a", provider: "p", quotaBucket: "p-account", occurredAt: 1,
  })
  const duplicate = recordRateLimit(first.statistics, {
    eventId: "limit-1", model: "p/a", provider: "p", quotaBucket: "p-account", occurredAt: 2,
  })
  assert.equal(duplicate.recorded, false)
  assert.equal(duplicate.statistics.buckets["p-account"].rateLimitEvents, 1)
})


test("provider rate-limit samples do not absorb another provider alias sharing the same quota bucket", () => {
  let statistics = emptyOperationalStatistics()
  statistics = recordExecution(statistics, {
    executionId: "a1", model: "alias-a/model", provider: "alias-a", quotaBucket: "shared-upstream",
    outcome: "completed", inputTokens: 100, outputTokens: 0, occurredAt: 1,
  }).statistics
  statistics = recordExecution(statistics, {
    executionId: "b1", model: "alias-b/model", provider: "alias-b", quotaBucket: "shared-upstream",
    outcome: "completed", inputTokens: 300, outputTokens: 0, occurredAt: 2,
  }).statistics
  statistics = recordRateLimit(statistics, {
    eventId: "limit-a", model: "alias-a/model", provider: "alias-a",
    quotaBucket: "shared-upstream", occurredAt: 3,
  }).statistics
  assert.equal(statistics.buckets["shared-upstream"].tokensBeforeRateLimitTotal, 400)
  assert.equal(statistics.providers["alias-a"].tokensBeforeRateLimitTotal, 100)
  assert.equal(statistics.providers["alias-b"].tokensBeforeRateLimitTotal, 0)
  assert.equal(statistics.models["alias-a/model"].tokensBeforeRateLimitTotal, 100)
  assert.equal(statistics.models["alias-b/model"].tokensBeforeRateLimitTotal, 300)
})


test("rate-limit events without observed work do not fabricate capacity samples", () => {
  const result = recordRateLimit(undefined, {
    eventId: "limit-empty", model: "p/m", provider: "p", quotaBucket: "p-account", occurredAt: 1,
  })
  assert.equal(result.statistics.models["p/m"].rateLimitEvents, 1)
  assert.equal(result.statistics.models["p/m"].rateLimitSamples, 0)
  assert.equal(result.statistics.providers.p.rateLimitSamples, 0)
  assert.equal(result.statistics.buckets["p-account"].rateLimitSamples, 0)
})
