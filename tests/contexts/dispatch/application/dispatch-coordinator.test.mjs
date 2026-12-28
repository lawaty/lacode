import test from "node:test"
import assert from "node:assert/strict"
import { createDispatchCoordinator } from "../../../../src/contexts/dispatch/application/create-dispatch-coordinator.ts"

const slot = (index, model) => ({ index, model, weight: 1 })
const request = (overrides = {}) => ({
  id: "parent:call-1", parentSessionId: "parent", parentMessageId: "message",
  parentAgent: "build", description: "Implement feature", prompt: "Do the work",
  subagentType: "coder", background: true, ...overrides,
})
function harness({ candidates = [slot(1, "p/a"), slot(2, "q/b")], starts = [], reconciliations = [], existingAttempts = [], existingWorkers = [] } = {}) {
  const attempts = new Map(existingAttempts.map(item => [item.id, item]))
  const workersBySession = new Map(existingWorkers.map(worker => [worker.reference.sessionHandle, worker]))
  const calls = []
  const capacity = {
    candidates: async () => ({ candidates }),
    claim: async input => { calls.push(["claim", input.id, input.slotIndex]); return { acquired: true } },
    restoreClaim: async input => { calls.push(["restore", input.id]); return { acquired: true } },
    bindWorkerSession: async (...args) => { calls.push(["bind", ...args]); return true },
    release: async id => { calls.push(["release", id]); return true },
    recordFailure: async input => calls.push(["capacity-failure", input.model, input.kind]),
  }
  const workers = {
    register: async input => {
      const worker = { ...input, status: "starting", createdAt: 1, updatedAt: 1, activeToolCalls: [] }
      workersBySession.set(input.reference.sessionHandle, worker)
      calls.push(["register", input.reference.sessionHandle])
      return worker
    },
    findBySession: async id => workersBySession.get(id),
    resumeReference: async id => { calls.push(["resume-reference", id]); return workersBySession.get("child-1").reference },
    markResumed: async id => {
      const worker = workersBySession.get("child-1")
      const resumed = { ...worker, status: "running" }
      workersBySession.set("child-1", resumed)
      calls.push(["mark-resumed", id])
      return resumed
    },
    progress: async id => {
      const worker = [...workersBySession.values()].find(item => item.id === id)
      const updated = { ...worker, status: "running" }
      workersBySession.set(updated.reference.sessionHandle, updated)
      return updated
    },
    setActualModel: async (id, model) => {
      const worker = [...workersBySession.values()].find(item => item.id === id)
      const updated = { ...worker, actualModel: model }
      workersBySession.set(updated.reference.sessionHandle, updated)
      calls.push(["actual-model", model])
      return updated
    },
    transition: async (id, status, reason) => {
      const worker = [...workersBySession.values()].find(item => item.id === id)
      const updated = { ...worker, status, terminalReason: reason }
      workersBySession.set(updated.reference.sessionHandle, updated)
      calls.push(["transition", status])
      return updated
    },
    recordFailure: async input => calls.push(["worker-failure", input.cause]),
  }
  let startIndex = 0
  let reconcileIndex = 0
  const runtime = {
    start: async input => {
      calls.push(["start", input.slot.model])
      return starts[startIndex++] ?? {
        kind: "started",
        reference: { runtime: "opencode", sessionHandle: "child-1", taskHandle: "child-1" },
        actualModel: input.slot.model, meaningfulProgress: false,
      }
    },
    reconcile: async attempt => {
      calls.push(["reconcile", attempt.id])
      return reconciliations[reconcileIndex++] ?? { kind: "unknown", reason: "still ambiguous" }
    },
    resume: async input => {
      calls.push(["resume", input.worker.reference.sessionHandle])
      return {
        kind: "started",
        reference: input.worker.reference,
        actualModel: input.worker.actualModel,
        meaningfulProgress: false,
      }
    },
  }
  const repository = {
    findAttempt: async id => attempts.get(id),
    saveAttempt: async item => { attempts.set(item.id, item); calls.push(["save-attempt", item.status]) },
  }
  return {
    coordinator: createDispatchCoordinator({ repository, capacity, workers, runtime, now: () => 100 }),
    calls, attempts, workersBySession, runtime, workers,
  }
}

test("confirmed pre-start failure advances candidates; started worker is handed off once", async () => {
  const h = harness({ starts: [
    { kind: "rejected", reason: "quota exhausted", cause: "quota", retryable: true },
    { kind: "started", reference: { runtime: "opencode", sessionHandle: "child-2", taskHandle: "child-2" }, actualModel: "q/b", meaningfulProgress: false },
  ] })
  const result = await (await h.coordinator).dispatch(request())
  assert.equal(result.kind, "dispatched")
  assert.equal(result.receipt.taskId, "child-2")
  assert.equal(result.receipt.status, "pending")
  assert.deepEqual(h.calls.filter(item => item[0] === "start").map(item => item[1]), ["p/a", "q/b"])
  assert.equal(h.calls.filter(item => item[0] === "claim").length, 2)
  assert.ok(h.calls.some(item => item[0] === "capacity-failure" && item[1] === "p/a"))
})

test("meaningful progress produces a running receipt without trying another candidate", async () => {
  const h = harness({ starts: [{
    kind: "started", reference: { runtime: "opencode", sessionHandle: "child-1" },
    actualModel: "p/a", meaningfulProgress: true,
  }] })
  const result = await (await h.coordinator).dispatch(request())
  assert.equal(result.kind, "dispatched")
  assert.equal(result.receipt.status, "running")
  assert.equal(h.calls.filter(item => item[0] === "start").length, 1)
})

test("ambiguous start never advances to another candidate until reconciled", async () => {
  const h = harness({
    starts: [{ kind: "ambiguous", reason: "network timeout after session create" }],
    reconciliations: [{ kind: "unknown", reason: "session list is not authoritative yet" }],
  })
  const result = await (await h.coordinator).dispatch(request())
  assert.equal(result.kind, "unresolved")
  assert.equal(h.calls.filter(item => item[0] === "start").length, 1)
  assert.equal(h.calls.filter(item => item[0] === "release").length, 0)
})

test("ambiguous start confirmed not-started releases claim and advances", async () => {
  const h = harness({
    starts: [{ kind: "ambiguous", reason: "connection dropped" }, {
      kind: "started", reference: { runtime: "opencode", sessionHandle: "child-2" },
      actualModel: "q/b", meaningfulProgress: false,
    }],
    reconciliations: [{ kind: "not-started", reason: "no child session found" }],
  })
  const result = await (await h.coordinator).dispatch(request())
  assert.equal(result.kind, "dispatched")
  assert.equal(h.calls.filter(item => item[0] === "start").length, 2)
  assert.equal(h.calls.filter(item => item[0] === "release").length, 1)
})

test("request-level rejection stops without trying another model", async () => {
  const h = harness({ starts: [{
    kind: "rejected", reason: "unknown subagent", cause: "provider-error", retryable: false,
  }] })
  const result = await (await h.coordinator).dispatch(request())
  assert.equal(result.kind, "failed")
  assert.equal(h.calls.filter(item => item[0] === "start").length, 1)
  assert.equal(h.calls.filter(item => item[0] === "capacity-failure").length, 0)
})

test("existing started attempt is returned without duplicate worker creation", async () => {
  const existingWorker = {
    id: "opencode:child-1", targetId: "parent", agent: "coder", actualModel: "p/a",
    reference: { runtime: "opencode", sessionHandle: "child-1" }, status: "running",
    capacityClaimId: "lacode:parent:call-1:1", capacitySlotIndex: 1,
  }
  const h = harness({
    candidates: [slot(1, "p/a")],
    existingAttempts: [{
      id: "parent:call-1:1", requestId: "parent:call-1", parentSessionId: "parent",
      slotIndex: 1, model: "p/a", status: "started", createdAt: 1, updatedAt: 2,
      sessionHandle: "child-1", workerId: "opencode:child-1",
    }],
    existingWorkers: [existingWorker],
  })
  const result = await (await h.coordinator).dispatch(request())
  assert.equal(result.kind, "dispatched")
  assert.equal(h.calls.filter(item => item[0] === "start").length, 0)
  assert.equal(h.calls.filter(item => item[0] === "restore").length, 1)
})

test("task_id resumes the same worker and never chooses a replacement model", async () => {
  const worker = {
    id: "opencode:child-1", targetId: "parent", agent: "coder", actualModel: "p/a",
    reference: { runtime: "opencode", sessionHandle: "child-1" }, status: "stopped",
    capacityClaimId: "claim-1", capacitySlotIndex: 1,
  }
  const h = harness({ candidates: [], existingWorkers: [worker] })
  const result = await (await h.coordinator).dispatch(request({ taskId: "child-1" }))
  assert.equal(result.kind, "resumed")
  assert.equal(result.receipt.taskId, "child-1")
  assert.equal(h.calls.some(item => item[0] === "start"), false)
  assert.equal(h.calls.some(item => item[0] === "resume"), true)
})

test("task_id cannot be used to resume another parent's worker", async () => {
  const worker = {
    id: "opencode:child-1", targetId: "other-parent", agent: "coder", actualModel: "p/a",
    reference: { runtime: "opencode", sessionHandle: "child-1" }, status: "stopped",
  }
  const h = harness({ existingWorkers: [worker] })
  const result = await (await h.coordinator).dispatch(request({ taskId: "child-1" }))
  assert.equal(result.kind, "failed")
  assert.equal(h.calls.some(item => item[0] === "resume"), false)
})

test("resume updates actual model attribution returned by the runtime", async () => {
  const worker = {
    id: "opencode:child-1", targetId: "parent", agent: "coder", actualModel: "provider/pinned",
    reference: { runtime: "opencode", sessionHandle: "child-1" }, status: "stopped",
  }
  const h = harness({ existingWorkers: [worker] })
  h.runtime.resume = async input => ({
    kind: "started", reference: input.worker.reference,
    actualModel: "provider/actual", meaningfulProgress: false,
  })
  const result = await (await h.coordinator).dispatch(request({ taskId: "child-1" }))
  assert.equal(result.kind, "resumed")
  assert.ok(h.calls.some(item => item[0] === "actual-model" && item[1] === "provider/actual"))
})

test("ambiguous same-session resume is reconciled before returning a receipt", async () => {
  const worker = {
    id: "opencode:child-1", targetId: "parent", agent: "coder", actualModel: "provider/pinned",
    reference: { runtime: "opencode", sessionHandle: "child-1", taskHandle: "child-1" },
    status: "stopped", capacityClaimId: "claim-1", capacitySlotIndex: 1,
  }
  const h = harness({ existingWorkers: [worker], reconciliations: [{
    kind: "started", reference: worker.reference, actualModel: "provider/actual",
    meaningfulProgress: true, output: "resumed output",
  }] })
  h.runtime.resume = async () => ({ kind: "ambiguous", reason: "prompt request timed out" })
  const result = await (await h.coordinator).dispatch(request({ taskId: "child-1" }))
  assert.equal(result.kind, "resumed")
  assert.equal(result.receipt.model, "provider/actual")
  assert.equal(result.receipt.output, "resumed output")
  assert.ok(h.calls.some(item => item[0] === "reconcile" && item[1].includes(":resume:")))
})

test("unresolved same-session resume preserves the worker reference and marks it unknown", async () => {
  const worker = {
    id: "opencode:child-1", targetId: "parent", agent: "coder", actualModel: "provider/pinned",
    reference: { runtime: "opencode", sessionHandle: "child-1", taskHandle: "child-1" },
    status: "stopped", capacityClaimId: "claim-1", capacitySlotIndex: 1,
  }
  const h = harness({ existingWorkers: [worker] })
  h.runtime.resume = async () => ({ kind: "ambiguous", reason: "prompt request timed out" })
  const result = await (await h.coordinator).dispatch(request({ taskId: "child-1" }))
  assert.equal(result.kind, "unresolved")
  assert.ok(h.calls.some(item => item[0] === "transition" && item[1] === "unknown"))
  assert.equal(h.calls.some(item => item[0] === "release"), false)
})

test("ambiguous resume is returned as pending reconciliation, not a terminal failure", async () => {
  const worker = {
    id: "opencode:child-1", targetId: "parent", agent: "coder", actualModel: "provider/pinned",
    reference: { runtime: "opencode", sessionHandle: "child-1" }, status: "unknown",
    terminalReason: "Resume start is ambiguous: response was lost",
  }
  const h = harness({ existingWorkers: [worker] })
  h.workers.resumeReference = async () => { throw new Error("The previous resume may already be running.") }
  const result = await (await h.coordinator).dispatch(request({ taskId: "child-1" }))
  assert.equal(result.kind, "unresolved")
  assert.equal(result.attemptId, "resume:opencode:child-1")
  assert.match(result.reason, /previous resume may already be running/)
  assert.equal(h.calls.some(item => item[0] === "resume"), false)
})

test("retries another model when an accepted background start fails before any meaningful progress", async () => {
  const h = harness({ starts: [
    { kind: "started", reference: { runtime: "opencode", sessionHandle: "child-1" }, actualModel: "p/a", meaningfulProgress: false },
    { kind: "started", reference: { runtime: "opencode", sessionHandle: "child-2" }, actualModel: "q/b", meaningfulProgress: false },
  ] })
  const originalRegister = h.workers.register
  h.workers.register = async input => {
    if (input.reference.sessionHandle === "child-1") {
      const existing = h.workersBySession.get("child-1")
      if (!existing) {
        const created = await originalRegister(input)
        const failed = {
          ...created,
          status: "stopped",
          runStartedAt: 1,
          lastFailureCause: "quota-exhausted",
          terminalReason: "HTTP 429: quota exhausted",
        }
        h.workersBySession.set("child-1", failed)
        return failed
      }
      const updated = { ...existing, handoff: input.handoff }
      h.workersBySession.set("child-1", updated)
      return updated
    }
    return originalRegister(input)
  }
  const result = await (await h.coordinator).dispatch(request())
  assert.equal(result.kind, "dispatched")
  assert.equal(result.receipt.taskId, "child-2")
  assert.deepEqual(h.calls.filter(item => item[0] === "start").map(item => item[1]), ["p/a", "q/b"])
  assert.ok(h.calls.some(item => item[0] === "release" && item[1] === "parent:call-1:1"))
  const rejected = [...h.attempts.values()].find(item => item.slotIndex === 1)
  assert.equal(rejected.status, "rejected")
  assert.equal(h.workersBySession.get("child-1").handoff.notifyOnCompletion, false)
})
