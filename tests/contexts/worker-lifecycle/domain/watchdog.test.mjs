import test from "node:test"
import assert from "node:assert/strict"
import { evaluateWorker, DEFAULT_WATCHDOG_POLICY, normalizeWatchdogPolicy } from "../../../../src/contexts/worker-lifecycle/domain/watchdog.ts"

const worker = (overrides = {}) => ({
  id: "worker-1", targetId: "parent-1",
  reference: { runtime: "opencode", sessionHandle: "child-1" },
  agent: "coder", actualModel: "provider/model", status: "running",
  createdAt: 0, updatedAt: 0, lastActivityAt: 0,
  ...overrides,
})

test("does not stop a young worker", () => {
  assert.equal(evaluateWorker(worker(), 4 * 60_000).kind, "healthy")
})

test("detects a silent worker after minimum age and idle thresholds", () => {
  const result = evaluateWorker(worker({ createdAt: 0, updatedAt: 8 * 60_000, lastActivityAt: 4 * 60_000 }), 8 * 60_000)
  assert.equal(result.kind, "stop")
  assert.equal(result.reason, "silent")
})

test("detects active but unproductive workers independently of silence", () => {
  const result = evaluateWorker(worker({ createdAt: 0, updatedAt: 12 * 60_000, lastActivityAt: 12 * 60_000, lastProgressAt: 0 }), 12 * 60_000)
  assert.equal(result.kind, "stop")
  assert.equal(result.reason, "stalled")
})

test("streaming progress resets the no-progress clock", () => {
  const result = evaluateWorker(worker({ createdAt: 0, updatedAt: 11 * 60_000, lastActivityAt: 11 * 60_000, lastProgressAt: 10 * 60_000 }), 11 * 60_000)
  assert.equal(result.kind, "healthy")
})

test("unconfirmed watchdog abort is retried after one interval", () => {
  const pending = worker({
    status: "unknown",
    updatedAt: 6 * 60_000,
    lastActivityAt: 6 * 60_000,
    terminalReason: "watchdog abort pending: network failure",
    stopRequestedAt: 6 * 60_000,
    stopAttempts: 1,
  })
  assert.equal(evaluateWorker(pending, 6 * 60_000 + DEFAULT_WATCHDOG_POLICY.intervalMs - 1).kind, "healthy")
  const retry = evaluateWorker(pending, 6 * 60_000 + DEFAULT_WATCHDOG_POLICY.intervalMs)
  assert.equal(retry.kind, "retry-stop")
  assert.equal(retry.attempts, 1)
})

test("completed and user-stopped workers are never reaped", () => {
  assert.equal(evaluateWorker(worker({ status: "completed" }), 60 * 60_000).kind, "healthy")
  assert.equal(evaluateWorker(worker({ status: "stopped" }), 60 * 60_000).kind, "healthy")
})

test("an in-flight tool call suppresses silence alarms but not the absolute runtime ceiling", () => {
  const activeTool = worker({
    createdAt: 0, updatedAt: 20 * 60_000, lastActivityAt: 1 * 60_000,
    lastProgressAt: 1 * 60_000, activeToolCalls: ["call-1"],
  })
  assert.equal(evaluateWorker(activeTool, 3 * 60 * 60_000).kind, "healthy")
  const overrun = evaluateWorker({ ...activeTool, activeToolCalls: [] }, DEFAULT_WATCHDOG_POLICY.maxRunMs)
  assert.equal(overrun.kind, "stop")
  assert.equal(overrun.reason, "overran")
  const stuckToolOverrun = evaluateWorker(activeTool, DEFAULT_WATCHDOG_POLICY.maxRunMs)
  assert.equal(stuckToolOverrun.kind, "stop")
  assert.equal(stuckToolOverrun.reason, "overran")
}

test("idle and waiting delegated workers are not watched as active work", () => {
  assert.equal(evaluateWorker(worker({ status: "idle" }), 3 * 60 * 60_000).kind, "healthy")
  assert.equal(evaluateWorker(worker({ status: "waiting" }), 3 * 60 * 60_000).kind, "healthy")
})

test("normalizes valid watchdog overrides and rejects non-positive values", () => {
  assert.deepEqual(normalizeWatchdogPolicy({ intervalMs: 15_000 }), {
    ...DEFAULT_WATCHDOG_POLICY, intervalMs: 15_000,
  })
  assert.throws(() => normalizeWatchdogPolicy({ intervalMs: 0 }), /positive finite number/)
  assert.throws(() => normalizeWatchdogPolicy({ maxRunMs: Number.NaN }), /positive finite number/)
})
