import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FileDispatchRepository } from "../../../../src/contexts/dispatch/infrastructure/file-dispatch-repository.ts"

test("dispatch attempts survive repository reopen and remain project-isolated", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-dispatch-repo-"))
  try {
    const first = new FileDispatchRepository(directory, "/project/one")
    await first.saveAttempt({
      id: "request:1", requestId: "request", parentSessionId: "parent",
      slotIndex: 1, model: "provider/model", status: "starting", createdAt: 10, updatedAt: 10,
    })
    await first.saveAttempt({
      id: "request:1", requestId: "request", parentSessionId: "parent",
      slotIndex: 1, model: "provider/model", status: "ambiguous", createdAt: 10, updatedAt: 20,
      reason: "network dropped",
    })
    const reopened = new FileDispatchRepository(directory, "/project/one")
    assert.equal((await reopened.findAttempt("request:1")).status, "ambiguous")
    const other = new FileDispatchRepository(directory, "/project/two")
    assert.equal(await other.findAttempt("request:1"), undefined)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("terminal attempt status cannot regress and attempt identity cannot be reassigned", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-dispatch-terminal-"))
  try {
    const repository = new FileDispatchRepository(directory, "/project")
    const started = {
      id: "request:1", requestId: "request", parentSessionId: "parent",
      slotIndex: 1, model: "provider/model", status: "started", createdAt: 10, updatedAt: 20,
      sessionHandle: "child",
    }
    await repository.saveAttempt(started)
    await repository.saveAttempt({ ...started, status: "ambiguous", updatedAt: 30 })
    assert.equal((await repository.findAttempt(started.id)).status, "started")
    await assert.rejects(() => repository.saveAttempt({ ...started, model: "other/model" }), /identity cannot be reassigned/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
