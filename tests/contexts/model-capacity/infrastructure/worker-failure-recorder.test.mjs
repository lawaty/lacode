import test from "node:test"
import assert from "node:assert/strict"
import { createWorkerFailureRecorder } from "../../../../../src/contexts/model-capacity/infrastructure/opencode/worker-failure-recorder.ts"

test("maps asynchronous worker failures to model-specific cooldown classes", async () => {
  const recorded = []
  const record = createWorkerFailureRecorder({
    recordFailure: async input => { recorded.push(input) },
  })
  await record("provider/model", "quota-exhausted", "HTTP 429: daily quota exhausted")
  await record("provider/model", "provider-error", "HTTP 401: unauthorized")
  await record("provider/model", "provider-error", "model not found")
  await record("provider/model", "provider-error", "context window exceeded")
  await record("provider/model", "tool-error", "tool failed")
  assert.deepEqual(recorded.map(item => item.kind), [
    "daily-quota", "auth", "model-missing", "context-overflow",
  ])
})
