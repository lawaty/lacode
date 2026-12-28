import test from "node:test"
import assert from "node:assert/strict"
import { projectWorkerTimeline } from "../../../../src/contexts/session-experience/domain/timeline.ts"
import { normalizePreferences } from "../../../../src/contexts/session-experience/domain/preferences.ts"

const worker = (status, updatedAt) => ({
  id: "w-" + status, targetId: "root", role: "delegated",
  reference: { runtime: "opencode", sessionHandle: "ses-" + status },
  agent: "build", actualModel: "provider/model", status,
  createdAt: 0, runStartedAt: 0, updatedAt, lastActivityAt: updatedAt,
  activeToolCalls: [],
})

test("timeline is a sorted projection and does not mutate worker records", () => {
  const workers = [worker("completed", 40), worker("running", 10), worker("waiting", 20), worker("idle", 30)]
  const events = projectWorkerTimeline(workers)
  assert.deepEqual(events.map(event => event.kind), ["progress", "waiting", "idle", "completed"])
  assert.equal(workers[0].status, "completed")
})

test("session experience preferences are bounded and default-safe", () => {
  assert.deepEqual(normalizePreferences(), {
    notifications: true, includeWorkerOutput: true, maxOutputCharacters: 16_000,
  })
  assert.equal(normalizePreferences({ maxOutputCharacters: 1_000_000 }).maxOutputCharacters, 64_000)
  assert.equal(normalizePreferences({ maxOutputCharacters: -1 }).maxOutputCharacters, 16_000)
})
