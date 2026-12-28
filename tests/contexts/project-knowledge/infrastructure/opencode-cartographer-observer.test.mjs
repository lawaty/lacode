import test from "node:test"
import assert from "node:assert/strict"
import { OpenCodeCartographerObserver } from "../../../../../src/contexts/project-knowledge/infrastructure/opencode/open-code-cartographer-observer.ts"

test("Cartographer observer schedules root idle work and completes terminal child sessions", async () => {
  const records = new Map([
    ["root", { role: "root", status: "idle" }],
    ["cartographer-idle", { role: "delegated", agent: "lacode-context", status: "idle" }],
    ["cartographer-error", { role: "delegated", agent: "lacode-context", status: "stopped" }],
    ["cartographer-deleted", { role: "delegated", agent: "lacode-context", status: "failed" }],
  ])
  const scheduled = []
  const completed = []
  const observer = new OpenCodeCartographerObserver(
    { findBySession: async id => records.get(id) },
    {
      schedule: async id => { scheduled.push(id); return { kind: "skipped" } },
      complete: async (id, status) => {
        completed.push([id, status])
        return { lifecycle: { removed: [] }, audit: { ok: true, issues: [] } }
      },
      manual: async () => ({ kind: "skipped" }),
    },
    "lacode-context",
    () => true,
    async () => {},
  )
  await observer.onEvent({ type: "session.idle", properties: { sessionID: "root" } })
  await observer.onEvent({ type: "session.idle", properties: { sessionID: "cartographer-idle" } })
  await observer.onEvent({ type: "session.error", properties: { sessionID: "cartographer-error", error: {} } })
  await observer.onEvent({ type: "session.deleted", properties: { info: { id: "cartographer-deleted" } } })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(scheduled, ["root"])
  assert.deepEqual(completed, [
    ["cartographer-idle", "idle"],
    ["cartographer-error", "stopped"],
    ["cartographer-deleted", "failed"],
  ])
})
