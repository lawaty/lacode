import test from "node:test"
import assert from "node:assert/strict"
import { createOperationalTelemetry } from "../../../../src/contexts/model-capacity/application/record-operational-telemetry.ts"
import { emptyModelCapacityState } from "../../../../src/contexts/model-capacity/domain/state.ts"

test("operational telemetry persists and can be read across service instances", async () => {
  let state = emptyModelCapacityState()
  const repository = {
    load: async () => structuredClone(state),
    transact: async operation => operation(state),
  }
  const telemetry = createOperationalTelemetry({ repository, now: () => 100 })
  assert.equal(await telemetry.recordExecution({
    executionId: "worker-1", model: "opencode-go/model-a", provider: "opencode-go",
    quotaBucket: "go-account", outcome: "completed", inputTokens: 100, outputTokens: 80,
  }), true)
  assert.equal(await telemetry.recordRateLimit({
    eventId: "rate-1", model: "opencode-go/model-a", provider: "opencode-go", quotaBucket: "go-account",
  }), true)

  const reopened = createOperationalTelemetry({ repository })
  const snapshot = await reopened.snapshot()
  assert.equal(snapshot.models["opencode-go/model-a"].completed, 1)
  assert.equal(snapshot.models["opencode-go/model-a"].tokensBeforeRateLimitTotal, 180)
  assert.equal(snapshot.buckets["go-account"].rateLimitEvents, 1)
})
