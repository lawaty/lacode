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
