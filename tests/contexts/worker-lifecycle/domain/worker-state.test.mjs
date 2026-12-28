import test from "node:test"
import assert from "node:assert/strict"
import { createWorker, transitionWorker, recordWorkerActivity, assertResumable } from "../../../../src/contexts/worker-lifecycle/domain/worker.ts"

const worker = () => createWorker({
  id: "worker-1",
  targetId: "parent-1",
  reference: { runtime: "opencode", sessionHandle: "child-1" },
  agent: "coder",
  actualModel: "provider/model",
  now: 100,
})

test("worker transitions preserve stable runtime identity", () => {
  const initial = worker()
  const running = transitionWorker(initial, "running", 110).worker
  const stopped = transitionWorker(running, "stopped", 120, "recurrence").worker
  assert.equal(stopped.reference.sessionHandle, "child-1")
  assert.equal(stopped.terminalReason, "recurrence")
  assert.deepEqual(assertResumable(stopped), initial.reference)
})

test("terminal completion cannot be resumed", () => {
  const completed = transitionWorker(worker(), "completed", 110).worker
  assert.throws(() => assertResumable(completed), /Terminal worker/)
  assert.throws(() => transitionWorker(completed, "running", 120), /Invalid worker transition/)
})

test("worker timestamps are monotonic", () => {
  const initial = worker()
  assert.throws(() => transitionWorker(initial, "running", 99), /monotonic/)
  assert.throws(() => recordWorkerActivity(initial, 99), /monotonic/)
})

test("meaningful activity updates progress independently from activity", () => {
  const initial = worker()
  const activity = recordWorkerActivity(initial, 110, false)
  assert.equal(activity.lastActivityAt, 110)
  assert.equal(activity.lastProgressAt, undefined)
  const progress = recordWorkerActivity(activity, 120, true)
  assert.equal(progress.lastProgressAt, 120)
})

test("root sessions persist as idle between user turns", () => {
  const root = createWorker({
    id: "root-1", targetId: "root-1",
    reference: { runtime: "opencode", sessionHandle: "root-1" },
    agent: "primary", actualModel: "provider/model", role: "root", now: 100,
  })
  assert.equal(root.role, "root")
  assert.equal(root.status, "idle")
  const running = transitionWorker(root, "running", 110).worker
  const idle = transitionWorker(running, "idle", 120).worker
  assert.equal(idle.status, "idle")
})

test("root execution age restarts for each new user turn", () => {
  const root = createWorker({
    id: "root-1", targetId: "root-1",
    reference: { runtime: "opencode", sessionHandle: "root-1" },
    agent: "primary", actualModel: "provider/model", role: "root", now: 100,
  })
  const active = transitionWorker(root, "running", 10_000).worker
  assert.equal(active.createdAt, 100)
  assert.equal(active.runStartedAt, 10_000)
})
