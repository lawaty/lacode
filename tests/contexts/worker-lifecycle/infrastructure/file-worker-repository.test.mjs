import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FileWorkerRepository } from "../../../../src/contexts/worker-lifecycle/infrastructure/file-worker-repository.ts"
import { createWorker } from "../../../../src/contexts/worker-lifecycle/domain/worker.ts"

test("file repository persists workers, bounded observations, and policy snapshots", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-worker-test-"))
  try {
    const repository = new FileWorkerRepository(directory, "/project/one")
    const worker = createWorker({
      id: "worker-1", targetId: "parent-1",
      reference: { runtime: "opencode", sessionHandle: "child-1" },
      agent: "coder", actualModel: "provider/model", now: 100,
    })
    await repository.create(worker)
    await repository.recordAction(worker.id, {
      workerId: worker.id, callId: "call-1", tool: "bash", input: { command: "secret" },
      completed: true,
    }, "safe-signature")
    await repository.savePolicySnapshots({
      actions: { version: 1, history: [] },
      failures: { version: 1, streaks: [] },
    })
    const reopened = new FileWorkerRepository(directory, "/project/one")
    assert.equal((await reopened.find(worker.id))?.reference.sessionHandle, "child-1")
    assert.equal((await reopened.findBySession("child-1"))?.id, worker.id)
    assert.equal((await reopened.loadPolicySnapshots()).actions?.version, 1)
    const isolated = new FileWorkerRepository(directory, "/project/two")
    assert.equal(await isolated.find(worker.id), undefined)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("recording a failure persists cause and a resumable stopped state", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-worker-failure-"))
  try {
    const repository = new FileWorkerRepository(directory, "/project")
    const worker = createWorker({
      id: "worker-1", targetId: "parent-1",
      reference: { runtime: "opencode", sessionHandle: "child-1" },
      agent: "coder", actualModel: "provider/model", now: 100,
    })
    await repository.create({ ...worker, activeToolCalls: ["call-1"] })
    await repository.recordFailure({
      workerId: worker.id, targetId: worker.targetId, actualModel: worker.actualModel,
      cause: "quota-exhausted", occurredAt: 110,
    }, { kind: "allow", fingerprint: "failure", consecutiveFailures: 1 })
    const saved = await repository.find(worker.id)
    assert.equal(saved?.status, "stopped")
    assert.equal(saved?.lastFailureCause, "quota-exhausted")
    assert.deepEqual(saved?.activeToolCalls, [])
    assert.equal(saved?.reference.sessionHandle, "child-1")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
