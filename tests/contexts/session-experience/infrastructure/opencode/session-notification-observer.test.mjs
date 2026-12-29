import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { FileNotificationClaimStore } from "../../../../../src/contexts/session-experience/infrastructure/file-notification-claim-store.ts"
import { createSessionNotificationService } from "../../../../../src/contexts/session-experience/application/create-session-notification-service.ts"
import { createOpenCodeSessionNotificationObserver } from "../../../../../src/contexts/session-experience/infrastructure/opencode/open-code-session-notification-observer.ts"

test("root completion notifies once per turn while child idle is suppressed", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-session-notify-"))
  try {
    const sessions = {
      root: { id: "root", title: "Build feature" },
      child: { id: "child", title: "Explore", parentID: "root" },
    }
    const sent = []
    const service = createSessionNotificationService({
      delivery: { send: async input => { sent.push(input); return true } },
    })
    const makeObserver = () => createOpenCodeSessionNotificationObserver({
      client: { session: { get: async ({ path }) => ({ data: sessions[path.id] }) } },
      directory: root,
      notifications: service,
      isYoloEnabled: () => false,
      isYoloPermission: permission => permission === "bash",
      claims: new FileNotificationClaimStore(root),
    })
    const observer = makeObserver()
    const secondProcess = makeObserver()
    await observer.onEvent({ type: "session.status", properties: { sessionID: "root", status: { type: "busy" } } })
    await secondProcess.onEvent({ type: "session.status", properties: { sessionID: "root", status: { type: "busy" } } })
    await observer.onEvent({ type: "session.idle", properties: { sessionID: "root" } })
    await secondProcess.onEvent({ type: "session.idle", properties: { sessionID: "root" } })
    await observer.onEvent({ type: "session.idle", properties: { sessionID: "root" } })
    await observer.onEvent({ type: "session.status", properties: { sessionID: "root", status: { type: "busy" } } })
    await secondProcess.onEvent({ type: "session.status", properties: { sessionID: "root", status: { type: "busy" } } })
    await observer.onEvent({ type: "session.idle", properties: { sessionID: "root" } })
    await secondProcess.onEvent({ type: "session.idle", properties: { sessionID: "root" } })
    await observer.onEvent({ type: "session.status", properties: { sessionID: "child", status: { type: "busy" } } })
    await observer.onEvent({ type: "session.idle", properties: { sessionID: "child" } })
    assert.equal(sent.filter(item => item.title === "Task finished").length, 2)
    observer.dispose()
    secondProcess.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("questions and batched permission prompts notify, but YOLO-safe permissions do not", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-session-notify-"))
  try {
    const sent = []
    const service = createSessionNotificationService({
      delivery: { send: async input => { sent.push(input); return true } },
    })
    const observer = createOpenCodeSessionNotificationObserver({
      client: { session: { get: async ({ path }) => ({ data: path.id === "child" ? { id: "child", title: "Child", parentID: "root" } : { id: path.id, title: "Root" } }) } },
      directory: root,
      notifications: service,
      isYoloEnabled: () => true,
      isYoloPermission: permission => permission === "bash",
      claims: new FileNotificationClaimStore(root),
    })
    await observer.onEvent({ type: "question.asked", properties: { sessionID: "child", id: "q1", questions: [{ question: "Choose a plan?" }] } })
    await observer.onEvent({ type: "permission.asked", properties: { sessionID: "child", id: "p1", permission: "bash", patterns: ["npm test"] } })
    await observer.onEvent({ type: "permission.asked", properties: { sessionID: "child", id: "p2", permission: "read", patterns: ["src/**"] } })
    await observer.onEvent({ type: "permission.asked", properties: { sessionID: "child", id: "p3", permission: "task", patterns: ["delegate"] } })
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.equal(sent.filter(item => item.title === "Agent needs an answer").length, 1)
    assert.equal(sent.filter(item => item.title === "Permission needed").length, 1)
    assert.match(sent.find(item => item.title === "Permission needed")?.message ?? "", /2 permission requests/)
    observer.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("recognized quota errors are suppressed while unexpected root errors notify", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-session-notify-"))
  try {
    const sent = []
    const service = createSessionNotificationService({
      delivery: { send: async input => { sent.push(input); return true } },
    })
    const observer = createOpenCodeSessionNotificationObserver({
      client: { session: { get: async ({ path }) => ({ data: { id: path.id, title: "Build feature" } }) } },
      directory: root,
      notifications: service,
      isYoloEnabled: () => false,
      isYoloPermission: () => false,
      claims: new FileNotificationClaimStore(root),
    })
    await observer.onEvent({ type: "session.error", properties: { sessionID: "root", error: "rate_limit_exceeded" } })
    await observer.onEvent({ type: "session.error", properties: { sessionID: "root2", error: "SyntaxError: unexpected token" } })
    assert.equal(sent.length, 1)
    assert.equal(sent[0].title, "Agent failed")
    observer.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("nested child questions are rejected so they cannot stall a delegated parent", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-session-notify-"))
  try {
    const sessions = {
      grandchild: { id: "grandchild", parentID: "child", title: "Nested worker" },
      child: { id: "child", parentID: "root", title: "Worker" },
    }
    const sent = []
    const rejected = []
    const observer = createOpenCodeSessionNotificationObserver({
      client: {
        session: { get: async ({ path }) => ({ data: sessions[path.id] }) },
        question: { reject: async ({ requestID }) => { rejected.push(requestID); return { data: true } } },
      },
      directory: root,
      notifications: createSessionNotificationService({
        delivery: { send: async input => { sent.push(input); return true } },
      }),
      isYoloEnabled: () => false,
      isYoloPermission: () => false,
      claims: new FileNotificationClaimStore(root),
    })
    await observer.onEvent({ type: "question.asked", properties: { sessionID: "grandchild", id: "q-nested", questions: [{ question: "Choose?" }] } })
    assert.deepEqual(rejected, ["q-nested"])
    assert.equal(sent[0]?.title, "Nested question auto-rejected")
    observer.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("root completion waits until delegated workers are terminal", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-session-notify-"))
  try {
    let workerActive = true
    const sent = []
    const observer = createOpenCodeSessionNotificationObserver({
      client: { session: { get: async ({ path }) => ({ data: { id: path.id, title: "Parent task" } }) } },
      directory: root,
      notifications: createSessionNotificationService({
        delivery: { send: async input => { sent.push(input); return true } },
      }),
      isYoloEnabled: () => false,
      isYoloPermission: () => false,
      hasActiveWorkers: async () => workerActive,
      claims: new FileNotificationClaimStore(root),
    })
    await observer.onEvent({ type: "session.status", properties: { sessionID: "root", status: { type: "busy" } } })
    await observer.onEvent({ type: "session.idle", properties: { sessionID: "root" } })
    assert.equal(sent.length, 0)
    workerActive = false
    await observer.onEvent({ type: "session.idle", properties: { sessionID: "root" } })
    assert.equal(sent.length, 1)
    observer.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test("actionable permission notification replies to every request in its batch", async () => {
  const root = await mkdtemp(join(tmpdir(), "lacode-session-notify-"))
  try {
    const sent = []
    const replies = []
    const observer = createOpenCodeSessionNotificationObserver({
      client: {
        session: { get: async ({ path }) => ({ data: { id: path.id, title: "Build feature" } }) },
        permission: { reply: async input => { replies.push(input); return { data: true } } },
      },
      directory: root,
      notifications: createSessionNotificationService({
        delivery: { send: async input => { sent.push(input); return { delivered: true, action: "always" } } },
      }),
      isYoloEnabled: () => false,
      isYoloPermission: () => false,
      claims: new FileNotificationClaimStore(root),
    })
    await observer.onEvent({ type: "permission.asked", properties: { sessionID: "root", id: "p1", permission: "bash", patterns: ["npm test"] } })
    await observer.onEvent({ type: "permission.asked", properties: { sessionID: "root", id: "p2", permission: "bash", patterns: ["npm run build"] } })
    await new Promise(resolve => setTimeout(resolve, 300))
    assert.deepEqual(sent[0]?.requestIDs, ["p1", "p2"])
    assert.equal(sent[0]?.sound, "permission")
    assert.deepEqual(replies, [
      { requestID: "p1", reply: "always" },
      { requestID: "p2", reply: "always" },
    ])
    observer.dispose()
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
