import test from "node:test"
import assert from "node:assert/strict"
import { OpenCodeDispatchRuntime } from "../../../../src/contexts/dispatch/infrastructure/opencode/open-code-dispatch-runtime.ts"

const parentPermission = [
  { permission: "bash", pattern: "*", action: "deny" },
  { permission: "external_directory", pattern: "/private/**", action: "ask" },
]
const request = (overrides = {}) => ({
  id: "parent:call", parentSessionId: "parent", parentMessageId: "parent-message",
  parentAgent: "build", parentPermission, parentVariant: "fast",
  description: "Implement feature", prompt: "Do the work",
  subagentType: "coder", background: true, ...overrides,
})
function fakeClient(overrides = {}) {
  const calls = []
  const client = {
    session: {
      get: async () => ({ data: { id: "parent" } }),
      create: async input => { calls.push(["create", input]); return { data: { id: "child", parentID: "parent" } } },
      promptAsync: async input => { calls.push(["promptAsync", input]); return { data: undefined } },
      prompt: async input => { calls.push(["prompt", input]); return { data: { info: { role: "assistant", providerID: "p", modelID: "a", tokens: { output: 10 } }, parts: [{ type: "text", text: "done" }] } } },
      list: async () => ({ data: [] }),
      messages: async ({ path }) => ({ data: path.id === "parent" ? [{ info: { id: "parent-message", role: "assistant", variant: "fast" }, parts: [] }] : [] }),
      status: async () => ({ data: { child: { type: "busy" } } }),
      abort: async () => ({ data: true }),
    },
    app: { agents: async () => ({ data: [{
      name: "coder", mode: "subagent",
      permission: { task: "allow", todowrite: "allow", bash: { "*": "allow" } },
    }] }) },
    config: { get: async () => ({ data: { subagent_depth: 1, experimental: { primary_tools: ["tui"] } } }) },
  }
  return { client: Object.assign(client, overrides), calls }
}

test("creates a child session with pooled model and native-equivalent inherited restrictions", async () => {
  const { client, calls } = fakeClient()
  const runtime = new OpenCodeDispatchRuntime(client, "/project")
  const result = await runtime.start({ request: request(), slot: { index: 1, model: "p/a", weight: 1 }, attemptId: "parent:call:1" })
  assert.equal(result.kind, "started")
  assert.equal(result.reference.sessionHandle, "child")
  const create = calls.find(item => item[0] === "create")[1]
  assert.equal(create.body.parentID, "parent")
  assert.equal(create.body.agent, "coder")
  assert.deepEqual(create.body.model, { providerID: "p", modelID: "a" })
  assert.ok(create.body.permission.some(rule => rule.permission === "bash" && rule.action === "deny"))
  assert.ok(create.body.permission.some(rule => rule.permission === "external_directory" && rule.pattern === "/private/**"))
  assert.ok(create.body.permission.some(rule => rule.permission === "tui" && rule.action === "deny"))
  assert.equal(create.body.metadata.lacodeAttemptId, "parent:call:1")
  const prompt = calls.find(item => item[0] === "promptAsync")[1]
  assert.equal(prompt.path.id, "child")
  assert.equal(prompt.body.variant, "fast")
})

test("fails closed when the parent permission rules are unavailable", async () => {
  const { client, calls } = fakeClient()
  const runtime = new OpenCodeDispatchRuntime(client, "/project")
  const result = await runtime.start({
    request: request({ parentPermission: undefined }),
    slot: { index: 1, model: "p/a", weight: 1 },
    attemptId: "attempt",
  })
  assert.equal(result.kind, "rejected")
  assert.equal(result.retryable, false)
  assert.equal(calls.some(item => item[0] === "create"), false)
})

test("a confirmed prompt abort is retryable; an unconfirmed abort remains ambiguous", async () => {
  const confirmed = fakeClient()
  confirmed.client.session.promptAsync = async () => ({ error: Object.assign(new Error("quota exhausted"), { status: 429 }) })
  const first = await new OpenCodeDispatchRuntime(confirmed.client, "/project").start({
    request: request(), slot: { index: 1, model: "p/a", weight: 1 }, attemptId: "attempt-1",
  })
  assert.equal(first.kind, "rejected")
  assert.equal(first.cause, "quota")
  assert.equal(first.retryable, true)

  const uncertain = fakeClient()
  uncertain.client.session.promptAsync = async () => ({ error: new Error("network timeout") })
  uncertain.client.session.abort = async () => ({ data: false })
  const second = await new OpenCodeDispatchRuntime(uncertain.client, "/project").start({
    request: request(), slot: { index: 1, model: "p/a", weight: 1 }, attemptId: "attempt-2",
  })
  assert.equal(second.kind, "ambiguous")
})

test("reconciles a persisted child session without starting duplicate work", async () => {
  const { client } = fakeClient()
  client.session.list = async () => ({ data: [{
    id: "child", parentID: "parent", title: "[lacode:attempt-1] work",
    metadata: { lacodeAttemptId: "attempt-1" },
  }] })
  client.session.messages = async ({ path }) => path.id === "child"
    ? ({ data: [
      { info: { id: "u", role: "user" }, parts: [] },
      { info: { id: "a", role: "assistant", providerID: "p", modelID: "a", tokens: { output: 10 } }, parts: [{ type: "text", text: "working" }] },
    ] })
    : ({ data: [] })
  const runtime = new OpenCodeDispatchRuntime(client, "/project")
  const result = await runtime.reconcile({
    id: "attempt-1", requestId: "request", parentSessionId: "parent",
    slotIndex: 1, model: "p/a", status: "ambiguous", createdAt: 1, updatedAt: 2,
  })
  assert.equal(result.kind, "started")
  assert.equal(result.meaningfulProgress, true)
  assert.equal(result.reference.sessionHandle, "child")
})

test("foreground dispatch returns the completed result instead of a pending receipt", async () => {
  const { client, calls } = fakeClient()
  const runtime = new OpenCodeDispatchRuntime(client, "/project")
  const result = await runtime.start({
    request: request({ background: false }),
    slot: { index: 1, model: "p/a", weight: 1 },
    attemptId: "attempt-foreground",
  })
  assert.equal(result.kind, "started")
  assert.equal(result.meaningfulProgress, true)
  assert.equal(result.output, "done")
  assert.equal(calls.some(item => item[0] === "prompt"), true)
})

test("does not fail over after a background prompt error if the child already made meaningful progress", async () => {
  const fake = fakeClient()
  let aborts = 0
  fake.client.session.promptAsync = async () => ({ error: Object.assign(new Error("quota exhausted"), { status: 429 }) })
  fake.client.session.messages = async ({ path }) => path.id === "child"
    ? ({ data: [{
      info: {
        id: "assistant-partial", role: "assistant", providerID: "p", modelID: "a",
        time: { created: Date.now() + 1 }, tokens: { output: 4 },
      },
      parts: [{ type: "text", text: "partial implementation" }],
    }] })
    : ({ data: [] })
  fake.client.session.abort = async () => { aborts++; return { data: true } }
  const result = await new OpenCodeDispatchRuntime(fake.client, "/project").start({
    request: request(), slot: { index: 1, model: "p/a", weight: 1 }, attemptId: "attempt-progressed",
  })
  assert.equal(result.kind, "started")
  assert.equal(result.meaningfulProgress, true)
  assert.equal(result.output, "partial implementation")
  assert.equal(aborts, 0)
})
