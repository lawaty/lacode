import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FileWorkerRepository } from "../../../../src/contexts/worker-lifecycle/infrastructure/file-worker-repository.ts"
import { OpenCodeWorkerRuntime } from "../../../../src/contexts/worker-lifecycle/infrastructure/opencode/open-code-worker-runtime.ts"
import { OpenCodeWorkerObserver } from "../../../../src/contexts/worker-lifecycle/infrastructure/opencode/open-code-worker-observer.ts"
import { createWorkerLifecycle } from "../../../../src/contexts/worker-lifecycle/application/create-worker-lifecycle.ts"

test("OpenCode adapter tracks root and child sessions and stops only the recurring worker", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-opencode-observer-"))
  try {
    const sessions = [
      { id: "root-1", title: "Root session", agent: "build", model: { providerID: "provider", modelID: "root-model" } },
      { id: "child-1", parentID: "root-1", title: "Child worker", agent: "coder", model: { providerID: "provider", modelID: "child-model" } },
    ]
    const aborted = []
    const client = {
      session: {
        list: async () => ({ data: sessions }),
        status: async () => ({ data: { "root-1": { type: "idle" }, "child-1": { type: "busy" } } }),
        messages: async () => ({ data: [] }),
        abort: async ({ path }) => { aborted.push(path.id); return { data: true } },
      },
    }
    const repository = new FileWorkerRepository(directory, "/project")
    const runtime = new OpenCodeWorkerRuntime(client, "/project")
    const lifecycle = await createWorkerLifecycle({
      workers: repository,
      runtime,
      actionPolicy: { identicalActionThreshold: 2, cycleRepeatThreshold: 3, maxHistory: 8, cyclePeriods: [2] },
    })
    const observer = new OpenCodeWorkerObserver(client, "/project", repository, lifecycle, async () => {})
    await observer.hydrate()

    const root = await repository.findBySession("root-1")
    const child = await repository.findBySession("child-1")
    assert.equal(root.role, "root")
    assert.equal(root.status, "idle")
    assert.equal(root.agent, "build")
    assert.equal(root.actualModel, "provider/root-model")
    assert.equal(child.role, "delegated")
    assert.equal(child.status, "running")
    assert.equal(child.agent, "coder")
    assert.equal(child.actualModel, "provider/child-model")

    await observer.onEvent({ type: "session.status", properties: { sessionID: "root-1", status: { type: "busy" } } })
    assert.equal((await repository.findBySession("root-1")).status, "running")

    const nativeTask = {
      id: "task-part", sessionID: "root-1", messageID: "root-message",
      type: "tool", callID: "task-call", tool: "task",
      state: {
        status: "completed", input: { prompt: "do work" }, output: '<task id="child-1"><task_result>done</task_result></task>',
        title: "delegated", metadata: { sessionId: "child-1", jobId: "child-1" },
        time: { start: 1, end: 2 },
      },
    }
    await observer.onEvent({ type: "message.part.updated", properties: { part: nativeTask } })
    assert.equal((await repository.findBySession("child-1")).reference.taskHandle, "child-1")

    const part = (callID) => ({
      id: "part-" + callID, sessionID: "child-1", messageID: "message-1",
      type: "tool", callID, tool: "bash",
      state: { status: "completed", input: { command: "npm test" }, output: "same", title: "test", metadata: {}, time: { start: 1, end: 2 } },
    })
    await observer.onEvent({ type: "message.part.updated", properties: { part: part("call-1") } })
    await observer.onEvent({ type: "message.part.updated", properties: { part: part("call-2") } })
    assert.deepEqual(aborted, ["child-1"])
    assert.equal((await repository.findBySession("child-1")).status, "stopped")

    await observer.onEvent({ type: "session.idle", properties: { sessionID: "root-1" } })
    assert.equal((await repository.findBySession("root-1")).status, "idle")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("records asynchronous provider failures once and exposes them for shared quota cooldowns", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-opencode-failure-"))
  try {
    const repository = new FileWorkerRepository(directory, "/project")
    const lifecycle = await createWorkerLifecycle({
      workers: repository,
      runtime: { stop: async () => ({ stopped: true }) },
    })
    await lifecycle.register({
      id: "worker-failure", targetId: "parent",
      reference: { runtime: "opencode", sessionHandle: "child-failure" },
      agent: "build", actualModel: "provider/model", role: "delegated",
    })
    const failures = []
    const observer = new OpenCodeWorkerObserver(
      { session: {} }, "/project", repository, lifecycle, async () => {},
      async () => {}, async (model, cause, reason) => failures.push({ model, cause, reason }),
    )
    const event = {
      type: "session.error",
      properties: {
        sessionID: "child-failure",
        error: { name: "APIError", data: { statusCode: 429, message: "rate limit exceeded" } },
      },
    }
    await observer.onEvent(event)
    await observer.onEvent(event)
    assert.equal((await repository.findBySession("child-failure")).status, "stopped")
    assert.equal(failures.length, 1)
    assert.deepEqual(failures[0], {
      model: "provider/model", cause: "rate-limit", reason: "HTTP 429: rate limit exceeded",
    })
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})

test("post-abort session.error does not overwrite an existing recurrence stop reason", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-opencode-abort-"))
  try {
    const repository = new FileWorkerRepository(directory, "/project")
    const worker = {
      id: "recurrence-stopped", targetId: "parent", role: "delegated",
      reference: { runtime: "opencode", sessionHandle: "child-aborted" },
      agent: "build", actualModel: "provider/model", status: "stopped",
      createdAt: 1, runStartedAt: 1, updatedAt: 2, lastActivityAt: 2,
      activeToolCalls: [], terminalReason: "Action recurrence detected: identical-action",
    }
    await repository.create(worker)
    const lifecycle = await createWorkerLifecycle({
      workers: repository, runtime: { stop: async () => ({ stopped: true }) },
    })
    const failures = []
    const observer = new OpenCodeWorkerObserver(
      { session: {} }, "/project", repository, lifecycle, async () => {},
      async () => {}, async (...args) => failures.push(args),
    )
    await observer.onEvent({
      type: "session.error",
      properties: { sessionID: "child-aborted", error: { name: "MessageAbortedError", message: "aborted" } },
    })
    const saved = await repository.find(worker.id)
    assert.equal(saved.status, "stopped")
    assert.equal(saved.terminalReason, "Action recurrence detected: identical-action")
    assert.equal(saved.lastFailureCause, undefined)
    assert.equal(failures.length, 0)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})


test("reports worker-run outcomes and rate-limit events to operational telemetry", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-opencode-telemetry-"))
  try {
    const repository = new FileWorkerRepository(directory, "/project")
    const lifecycle = await createWorkerLifecycle({
      workers: repository,
      runtime: { stop: async () => ({ stopped: true }) },
      now: () => 100,
    })
    await lifecycle.register({
      id: "telemetry-worker", targetId: "parent",
      reference: { runtime: "opencode", sessionHandle: "telemetry-child" },
      agent: "build", actualModel: "provider/model", role: "delegated",
    })
    const executions = []
    const limits = []
    const observer = new OpenCodeWorkerObserver(
      { session: {} }, "/project", repository, lifecycle, async () => {},
      async () => {}, async () => {}, undefined,
      async (worker, outcome) => executions.push({ workerId: worker.id, outcome }),
      async (worker, cause) => limits.push({ workerId: worker.id, cause }),
    )
    await observer.onEvent({
      type: "session.error",
      properties: {
        sessionID: "telemetry-child",
        error: { name: "APIError", data: { statusCode: 429, message: "rate limit exceeded" } },
      },
    })
    assert.deepEqual(executions, [{ workerId: "telemetry-worker", outcome: "failed" }])
    assert.deepEqual(limits, [{ workerId: "telemetry-worker", cause: "rate-limit" }])
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
