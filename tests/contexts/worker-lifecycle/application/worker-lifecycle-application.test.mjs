import test from "node:test"
import assert from "node:assert/strict"
import { ActionRecurrenceDetector } from "../../../../src/contexts/worker-lifecycle/domain/action-recurrence.ts"
import { createObserveAction } from "../../../../src/contexts/worker-lifecycle/application/observe-action.ts"

test("recurrence stops the same worker reference and does not create replacement work", async () => {
  const reference = { runtime: "opencode", sessionHandle: "session-1", taskHandle: "task-1" }
  const worker = { id: "worker-1", targetId: "parent-1", reference, actualModel: "provider/model", status: "running" }
  const stopped = []
  const records = []
  const workers = {
    find: async () => worker,
    recordAction: async (...args) => records.push(args),
    recordFailure: async () => {},
    recordRecurrenceStop: async (...args) => records.push(args),
  }
  const runtime = { stop: async (ref) => { stopped.push(ref); return { stopped: true } } }
  const detector = new ActionRecurrenceDetector({ identicalActionThreshold: 2, cycleRepeatThreshold: 3, maxHistory: 8, cyclePeriods: [2] })
  let releases = 0
  const observe = createObserveAction({ detector, workers, runtime, now: () => 100, persistSnapshot: async () => {}, releaseCapacity: async () => { releases++ } })
  const event = (callId) => ({ workerId: "worker-1", callId, tool: "bash", input: { command: "npm test" }, outputFingerprint: "unchanged", completed: true })
  assert.equal((await observe(event("1"))).kind, "continue")
  const result = await observe(event("2"))
  assert.equal(result.kind, "trip")
  assert.equal(result.stopped, true)
  assert.equal(stopped.length, 1)
  assert.equal(stopped[0], reference)
  assert.equal(records.length, 3)
  assert.equal(releases, 1)
})

test("delegated workers release capacity while waiting and restore the same claim on child handoff", async () => {
  const { createWorkerLifecycle } = await import("../../../../src/contexts/worker-lifecycle/application/create-worker-lifecycle.ts")
  const records = new Map()
  let releases = 0
  let reacquires = 0
  let restores = 0
  const workers = {
    find: async id => records.get(id),
    findBySession: async id => [...records.values()].find(worker => worker.reference.sessionHandle === id),
    save: async worker => { records.set(worker.id, worker) },
    create: async worker => { records.set(worker.id, worker) },
    savePolicySnapshots: async () => {},
    loadPolicySnapshots: async () => ({}),
    recordAction: async () => {},
    recordFailure: async () => {},
    recordRecurrenceStop: async () => {},
    list: async () => [...records.values()],
  }
  const lifecycle = await createWorkerLifecycle({
    workers,
    runtime: { stop: async () => ({ stopped: true }) },
    capacityRelease: async () => { releases++; return true },
    capacityReacquire: async () => { reacquires++; return true },
    capacityRestore: async () => { restores++; return true },
    now: () => 100,
  })
  const worker = await lifecycle.register({
    id: "worker", targetId: "parent",
    reference: { runtime: "opencode", sessionHandle: "child" },
    agent: "coder", actualModel: "provider/model", role: "delegated",
    capacityClaimId: "claim", capacitySlotIndex: 1,
    handoff: { attemptId: "attempt", description: "work", parentAgent: "build", notifyOnCompletion: true },
  })
  await lifecycle.progress(worker.id, true)
  await lifecycle.toolStarted(worker.id, "stale-child-tool")
  const waiting = await lifecycle.waitForChild(worker.id)
  assert.equal(waiting.status, "waiting")
  assert.deepEqual(waiting.activeToolCalls, [])
  assert.equal(releases, 1)
  const resumedForChild = await lifecycle.resumeForChildResult(worker.id)
  assert.equal(resumedForChild.status, "running")
  assert.equal(restores, 0)
  assert.equal(reacquires, 1)
  await lifecycle.toolStarted(worker.id, "stale-idle-tool")
  const idle = await lifecycle.idle(worker.id)
  assert.equal(idle.status, "idle")
  assert.deepEqual(idle.activeToolCalls, [])
  assert.equal(releases, 2)
  await lifecycle.resumeReference(worker.id)
  assert.equal(reacquires, 2)
  const resumed = await lifecycle.markResumed(worker.id)
  assert.equal(resumed.status, "running")

  const waitingParent = await lifecycle.register({
    id: "waiting-parent", targetId: "root",
    reference: { runtime: "opencode", sessionHandle: "waiting-parent-session" },
    agent: "build", actualModel: "provider/model", role: "delegated",
  })
  await lifecycle.progress(waitingParent.id, true)
  assert.equal((await lifecycle.waitForChild(waitingParent.id)).status, "waiting")
  assert.equal((await lifecycle.resumeReference(waitingParent.id)).sessionHandle, "waiting-parent-session")
  assert.equal((await lifecycle.markResumed(waitingParent.id)).status, "running")

  const hydratedParent = await lifecycle.register({
    id: "hydrated-parent", targetId: "root",
    reference: { runtime: "opencode", sessionHandle: "hydrated-parent-session" },
    agent: "build", actualModel: "provider/model", role: "delegated",
  })
  await lifecycle.progress(hydratedParent.id, true)
  await lifecycle.waitForChild(hydratedParent.id)
  assert.equal((await lifecycle.resumeForChildResult(hydratedParent.id, true)).status, "running")
  assert.equal(restores, 1)

  const reconciledParent = await lifecycle.register({
    id: "reconciled-parent", targetId: "root",
    reference: { runtime: "opencode", sessionHandle: "reconciled-parent-session" },
    agent: "build", actualModel: "provider/model", role: "delegated",
  })
  await lifecycle.progress(reconciledParent.id, true)
  await lifecycle.waitForChild(reconciledParent.id)
  assert.equal((await lifecycle.idle(reconciledParent.id)).status, "idle")
})

test("late activity events cannot reactivate idle or stopped workers without explicit activation", async () => {
  const { createWorkerLifecycle } = await import("../../../../src/contexts/worker-lifecycle/application/create-worker-lifecycle.ts")
  const records = new Map()
  const workers = {
    find: async id => records.get(id),
    findBySession: async id => [...records.values()].find(worker => worker.reference.sessionHandle === id),
    save: async worker => { records.set(worker.id, worker) },
    create: async worker => { records.set(worker.id, worker) },
    savePolicySnapshots: async () => {},
    loadPolicySnapshots: async () => ({}),
    recordAction: async () => {},
    recordFailure: async () => {},
    recordRecurrenceStop: async () => {},
    recordStop: async (id, stopped, at, reason) => {
      const worker = records.get(id)
      records.set(id, { ...worker, status: stopped ? "stopped" : "unknown", activeToolCalls: [], updatedAt: at, terminalReason: reason })
    },
    list: async () => [...records.values()],
  }
  const lifecycle = await createWorkerLifecycle({
    workers, runtime: { stop: async () => ({ stopped: true }) }, now: () => 100,
  })
  const worker = await lifecycle.register({
    id: "late-event-worker", targetId: "parent",
    reference: { runtime: "opencode", sessionHandle: "late-event-session" },
    agent: "build", actualModel: "provider/model", role: "delegated",
  })
  await lifecycle.progress(worker.id, true)
  await lifecycle.idle(worker.id)
  assert.equal((await lifecycle.progress(worker.id, true)).status, "idle")
  assert.deepEqual((await lifecycle.toolStarted(worker.id, "late-tool")).activeToolCalls, [])
  assert.equal((await lifecycle.activate(worker.id)).status, "running")
  await lifecycle.stop(worker.id, "paused")
  assert.equal((await lifecycle.progress(worker.id, true)).status, "stopped")
  assert.deepEqual((await lifecycle.toolStarted(worker.id, "late-tool-2")).activeToolCalls, [])
})

test("late dispatch registration cannot overwrite an actual model observed from runtime events", async () => {
  const { createWorkerLifecycle } = await import("../../../../src/contexts/worker-lifecycle/application/create-worker-lifecycle.ts")
  const records = new Map()
  const workers = {
    find: async id => records.get(id),
    findBySession: async id => [...records.values()].find(worker => worker.reference.sessionHandle === id),
    save: async worker => { records.set(worker.id, worker) },
    create: async worker => { records.set(worker.id, worker) },
    savePolicySnapshots: async () => {},
    loadPolicySnapshots: async () => ({}),
    recordAction: async () => {},
    recordFailure: async () => {},
    recordRecurrenceStop: async () => {},
    list: async () => [...records.values()],
  }
  const lifecycle = await createWorkerLifecycle({ workers, runtime: { stop: async () => ({ stopped: true }) }, now: () => 100 })
  await lifecycle.register({
    id: "race-worker", targetId: "parent",
    reference: { runtime: "opencode", sessionHandle: "race-session" },
    agent: "coder", actualModel: "provider/actual", role: "delegated",
  })
  const registered = await lifecycle.register({
    id: "race-worker", targetId: "parent",
    reference: { runtime: "opencode", sessionHandle: "race-session" },
    agent: "coder", actualModel: "provider/selected", role: "delegated",
  })
  assert.equal(registered.actualModel, "provider/actual")
})
