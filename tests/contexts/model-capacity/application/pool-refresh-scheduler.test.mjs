import test from "node:test"
import assert from "node:assert/strict"
import { createPoolRefreshScheduler } from "../../../../src/contexts/model-capacity/application/create-pool-refresh-scheduler.ts"

test("starts immediately and prevents overlapping refreshes", async () => {
  let release
  let calls = 0
  const gate = new Promise(resolve => { release = resolve })
  const scheduler = createPoolRefreshScheduler({
    intervalMs: 60_000,
    refresh: async () => { calls++; await gate; return "ok" },
  })
  assert.equal(calls, 1)
  await scheduler.refresh()
  assert.equal(calls, 1)
  release()
  scheduler.close()
})

test("reports failures without throwing from the timer callback", async () => {
  let errors = 0
  const scheduler = createPoolRefreshScheduler({
    intervalMs: 60_000,
    refresh: async () => { throw new Error("offline") },
    onError: () => { errors++ },
  })
  await new Promise(resolve => setImmediate(resolve))
  scheduler.close()
  assert.equal(errors, 1)
})
