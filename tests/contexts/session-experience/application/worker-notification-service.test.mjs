import test from "node:test"
import assert from "node:assert/strict"
import { createWorkerNotificationService } from "../../../../src/contexts/session-experience/application/create-worker-notification-service.ts"

function makeWorker(id, status = "completed") {
  return {
    id, targetId: "parent", role: "delegated",
    reference: { runtime: "opencode", sessionHandle: "session-" + id },
    agent: "build", actualModel: "provider/model", status,
    createdAt: 0, runStartedAt: 0, updatedAt: 10, lastActivityAt: 10,
    activeToolCalls: [], handoff: { attemptId: id, description: "Implement feature", parentAgent: "build", notifyOnCompletion: true },
  }
}

test("delivers completion once and uses a durable transcript marker for reconciliation", async () => {
  const child = makeWorker("child")
  const records = [child]
  const parentTexts = new Map()
  const sent = []
  const service = createWorkerNotificationService({
    workers: {
      list: async () => records,
      findBySession: async id => id === "parent" ? { id: "parent-worker", role: "root", status: "idle" } : records.find(item => item.reference.sessionHandle === id),
      markAttempt: async id => { records.find(item => item.id === id).parentNotificationAttemptedAt = 10 },
      markNotified: async id => { records.find(item => item.id === id).parentNotifiedAt = 11 },
      resumeForChildResult: async () => {},
      waitForChild: async () => {},
    },
    runtime: {
      isBusy: async () => false,
      parentText: async id => parentTexts.get(id) ?? "",
      workerOutput: async () => "finished",
      send: async input => { sent.push(input); parentTexts.set(input.sessionId, input.text) },
    },
    now: () => 10,
  })
  await service.notifyPending("parent")
  await service.notifyPending("parent")
  assert.equal(sent.length, 1)
  assert.equal(records[0].parentNotifiedAt, 11)
  assert.match(sent[0].text, /task_id: session-child/)
})

test("waits while the parent is busy and respects disabled notifications", async () => {
  const records = [makeWorker("child")]
  let sends = 0
  const service = createWorkerNotificationService({
    workers: {
      list: async () => records, findBySession: async () => undefined,
      markAttempt: async () => {}, markNotified: async () => {},
      resumeForChildResult: async () => {}, waitForChild: async () => {},
    },
    runtime: {
      isBusy: async () => true, parentText: async () => "", workerOutput: async () => "",
      send: async () => { sends++ },
    },
    preferences: { read: async () => ({ notifications: false }), write: async () => {} },
  })
  await service.notifyPending("parent")
  assert.equal(sends, 0)
})
