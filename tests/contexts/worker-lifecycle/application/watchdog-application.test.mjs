import test from "node:test"
import assert from "node:assert/strict"
import { createRunWorkerWatchdog } from "../../../../src/contexts/worker-lifecycle/application/run-watchdog.ts"

test("watchdog stops a stalled worker, records timeout cause, and never creates replacement work", async () => {
  const worker = {
    id: "worker-1", targetId: "parent-1",
    reference: { runtime: "opencode", sessionHandle: "child-1" },
    agent: "coder", actualModel: "provider/model", status: "running",
    createdAt: 0, updatedAt: 11 * 60_000, lastActivityAt: 11 * 60_000, lastProgressAt: 0,
  }
  const calls = []
  const workers = { list: async () => [worker] }
  const lifecycle = {
    stop: async (...args) => { calls.push(["stop", ...args]); return { worker, stopped: true } },
    recordFailure: async (...args) => calls.push(["failure", ...args]),
  }
  const run = createRunWorkerWatchdog({
    workers, lifecycle, now: () => 11 * 60_000,
    policy: { intervalMs: 1000, minimumAgeMs: 1000, silentIdleMs: 5000, noProgressMs: 10_000 },
  })
  await run()
  assert.equal(calls[0][0], "stop")
  assert.equal(calls[1][0], "failure")
  assert.equal(calls[1][1].cause, "timeout")
  assert.equal(calls.length, 2)
})

test("overlapping watchdog sweeps are coalesced", async () => {
  let release
  const gate = new Promise(resolve => { release = resolve })
  let calls = 0
  const run = createRunWorkerWatchdog({
    workers: { list: async () => { calls++; await gate; return [] } },
    lifecycle: { stop: async () => ({ stopped: true }), recordFailure: async () => {} },
    now: () => 0,
  })
  const first = run()
  await run()
  assert.equal(calls, 1)
  release()
  await first
})
