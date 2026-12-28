import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FileWorkerRepository } from "../../../../src/contexts/worker-lifecycle/infrastructure/file-worker-repository.ts"
import { createWorker } from "../../../../src/contexts/worker-lifecycle/domain/worker.ts"
import { createWorkerLifecycle } from "../../../../src/contexts/worker-lifecycle/application/create-worker-lifecycle.ts"

test("unchanged resume is blocked after repeated identical provider failure", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-resume-test-"))
  try {
    const workers = new FileWorkerRepository(directory, "/project")
    const worker = createWorker({
      id: "worker-1", targetId: "parent-1",
      reference: { runtime: "opencode", sessionHandle: "child-1" },
      agent: "coder", actualModel: "provider/model", now: 100,
    })
    await workers.create(worker)
    const runtime = { stop: async () => ({ stopped: true }) }
    const lifecycle = await createWorkerLifecycle({ workers, runtime, now: () => 200 })
    const failure = {
      workerId: worker.id, targetId: worker.targetId, actualModel: worker.actualModel,
      cause: "quota-exhausted", occurredAt: 110,
    }
    assert.equal((await lifecycle.recordFailure(failure)).kind, "allow")
    assert.equal((await lifecycle.recordFailure({ ...failure, occurredAt: 120 })).kind, "block")
    await assert.rejects(() => lifecycle.resumeReference(worker.id), /unchanged retry or resume is blocked/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("ambiguous same-session resume cannot send a duplicate prompt until runtime reconciliation", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-resume-ambiguous-"))
  try {
    const workers = new FileWorkerRepository(directory, "/project")
    const worker = createWorker({
      id: "worker-ambiguous", targetId: "parent",
      reference: { runtime: "opencode", sessionHandle: "child-ambiguous" },
      agent: "coder", actualModel: "provider/model", now: 100,
    })
    await workers.create(worker)
    const lifecycle = await createWorkerLifecycle({
      workers, runtime: { stop: async () => ({ stopped: true }) }, now: () => 200,
    })
    await lifecycle.transition(worker.id, "unknown", "Resume start is ambiguous: runtime response was lost")
    await assert.rejects(
      () => lifecycle.resumeReference(worker.id),
      /previous resume may already be running/,
    )
    const idle = await lifecycle.idle(worker.id)
    assert.equal(idle.status, "idle")
    assert.equal((await lifecycle.resumeReference(worker.id)).sessionHandle, "child-ambiguous")
    assert.equal((await lifecycle.markResumed(worker.id)).status, "running")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
