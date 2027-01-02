// A pool-cancelled task part is rewritten with the abort reason.
//
// opencode persists a bare "Task cancelled" tool part for a task this plugin
// aborted. The event hook patches that part through the server so the expanded
// card explains why the task died, whether the report was stored before the
// part arrived or after it. Run with: node --test tests/pool-cancelled-part-test.mjs
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { shippedConfig } from "./fixtures/config.mjs"

// Keep the pause ledger out of the developer's real agent-pool state dir.
const PAUSE_TMP = mkdtempSync(join(tmpdir(), "cancelled-part-pauses-"))
process.env.LACODE_PAUSE_DIR = PAUSE_TMP
after(() => rmSync(PAUSE_TMP, { recursive: true, force: true }))

const HERE = dirname(fileURLToPath(import.meta.url))
const PRESET = join(HERE, "..", "presets", "free-tier.json")
const PLUGIN = join(HERE, "..", "src", "plugins", "agent-pool.ts")

const pool = await import(join(HERE, "..", "src", "lib", "pool.ts"))
const { splitModel } = pool
const SLOTS = JSON.parse(readFileSync(PRESET, "utf8")).slots.map((s, i) => {
  const { provider, id: modelID } = splitModel(s.model)
  return { model: s.model, provider, modelID, index: i + 1 }
})

const { agentPoolHooks: AgentPool } = await import(PLUGIN)

const rateError = (message, extra = {}) => ({ name: "APIError", data: { message, isRetryable: true, ...extra } })

const cancelledPart = () => ({
  id: "part-1",
  sessionID: "parent",
  messageID: "msg-1",
  type: "tool",
  callID: "call-1",
  tool: "task",
  state: {
    status: "error",
    error: "Task cancelled",
    input: { subagent_type: "explore", prompt: "x" },
    metadata: { sessionId: "child-1" },
    time: { start: 1, end: 2 },
  },
})

// Boot a pool with a fake client and a fetch that answers the plugin's own
// catalog/refresh traffic as an empty model list while recording the PATCH the
// cancelled-part rewrite issues.
const setup = async () => {
  const dir = mkdtempSync(join(tmpdir(), "cancelled-part-"))
  const calls = []
  const toasts = []
  const logs = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET"
    calls.push({ url: String(url), method, body: typeof init.body === "string" ? init.body : undefined })
    if (method === "PATCH") {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    session: {
      abort: async () => ({ data: true, response: { ok: true, status: 200 }, error: undefined, request: undefined }),
      messages: async () => ({
        data: [
          { info: { role: "user" }, parts: [{ type: "text", text: "Investigate the router bug." }] },
          { info: { role: "assistant" }, parts: [{ type: "text", text: "Checked pool routing." }] },
        ],
      }),
    },
    tui: { showToast: async (toast) => toasts.push(toast) },
  }
  const hooks = await AgentPool(
    { client, serverUrl: new URL("http://127.0.0.1:59999") },
    { id: "cancelled-part", dir, modelsFile: PRESET },
  )
  await hooks.config(shippedConfig())
  const cleanup = async () => {
    globalThis.fetch = realFetch
    try {
      await hooks.dispose()
    } catch {
      /* best-effort teardown */
    }
    rmSync(dir, { recursive: true, force: true })
  }
  return { hooks, calls, toasts, logs, dir, cleanup }
}

const spawn = async (hooks) => {
  const out = { args: { subagent_type: "explore", prompt: "x" } }
  await hooks["tool.execute.before"]({ tool: "task", sessionID: "parent", callID: "call-1", args: {} }, out)
  return SLOTS[Number(/-(\d+)$/.exec(out.args.subagent_type)[1]) - 1]
}

const bindChild = (hooks) =>
  hooks.event({ event: { type: "session.created", properties: { info: { id: "child-1", parentID: "parent" } } } })

const triggerFailover = (hooks, slot) =>
  hooks.event({
    event: {
      type: "message.updated",
      properties: {
        info: {
          role: "assistant",
          sessionID: "child-1",
          providerID: slot.provider,
          modelID: slot.modelID,
          error: rateError("Rate limit exceeded"),
        },
      },
    },
  })

const emitCancelledPart = (hooks) =>
  hooks.event({ event: { type: "message.part.updated", properties: { part: cancelledPart() } } })

const triggerObservedError = (hooks) =>
  hooks.event({
    event: {
      type: "session.error",
      properties: {
        sessionID: "child-1",
        error: { name: "UnknownError", data: { message: "tool call malformed" } },
      },
    },
  })

const assertPatched = (calls, toasts) => {
  const patches = calls.filter((call) => call.method === "PATCH")
  assert.equal(patches.length, 1, `expected exactly one PATCH, got ${patches.length}`)
  const patch = patches[0]
  assert.ok(
    new URL(patch.url).pathname.endsWith("/session/parent/message/msg-1/part/part-1"),
    `PATCH must target the cancelled part, got ${patch.url}`,
  )
  const body = JSON.parse(patch.body)
  assert.equal(body.state.status, "error")
  assert.ok(
    body.state.error.startsWith("Task Cancelled by LaCode: "),
    `the rewritten error must name the cause, got ${body.state.error}`,
  )
  assert.match(body.state.error, /rate limited|provider error|no answer|overran/)
  assert.match(body.state.error, /Interrupted \(rate-limit\)/, `receipt must name the rate-limit cause, got ${body.state.error}`)
  assert.match(body.state.error, /\(a\) start a FRESH sub-agent from the handoff at /, `receipt must prefer a fresh spawn, got ${body.state.error}`)
  assert.match(body.state.error, /Prefer the fresh spawn/, `receipt must recommend the fresh spawn, got ${body.state.error}`)
  assert.doesNotMatch(body.state.error, /\(b\) resume this child/, `receipt must suppress resume while the slot is cooling, got ${body.state.error}`)
  const handoffPath = /start a FRESH sub-agent from the handoff at (.+?)(?: so |\n|$)/.exec(body.state.error)?.[1]
  assert.ok(handoffPath, `receipt must include the handoff path, got ${body.state.error}`)
  const handoff = readFileSync(handoffPath, "utf8")
  assert.ok(handoff.includes("## Objective\n\nx"), `handoff must carry the objective, got ${handoff}`)
  assert.ok(handoff.includes("## Where it stopped"), `handoff must carry the stop point, got ${handoff}`)
  assert.ok(handoff.includes("## Recent sub-agent activity"), `handoff must carry recent activity, got ${handoff}`)
  assert.equal(body.callID, "call-1")
  assert.equal(body.tool, "task")
  assert.equal(toasts.length, 1, `a resumable rewrite must raise one yellow toast, got ${JSON.stringify(toasts)}`)
  assert.equal(toasts[0].body.variant, "warning", `resumable cancellation must be yellow/warning, got ${JSON.stringify(toasts[0])}`)
}

test("rewrites a cancelled task part with the abort reason (report first)", async () => {
  const { hooks, calls, toasts, cleanup } = await setup()
  try {
    const slot = await spawn(hooks)
    await bindChild(hooks)
    await triggerFailover(hooks, slot)
    await emitCancelledPart(hooks)
    assertPatched(calls, toasts)
  } finally {
    await cleanup()
  }
})

test("rewrites a cancelled task part when it arrives before the abort report", async () => {
  const { hooks, calls, toasts, cleanup } = await setup()
  try {
    const slot = await spawn(hooks)
    await bindChild(hooks)
    await emitCancelledPart(hooks)
    await triggerFailover(hooks, slot)
    assertPatched(calls, toasts)
  } finally {
    await cleanup()
  }
})

// Resumed/no-claim: the child session already existed so session.created never
// bound it (claim.g is empty) and the failover no-claim path must still record a
// real cause instead of falling back to "cancelled without recorded cause".
test("records a real cause when a resumed pooled child has no bound claim (report first)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cancelled-part-noclaim-"))
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET"
    calls.push({ url: String(url), method, body: typeof init.body === "string" ? init.body : undefined })
    if (method === "PATCH") return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  let slot
  let variant
  const client = {
    app: { log: async () => {} },
    session: {
      abort: async () => ({ data: true, response: { ok: true, status: 200 }, error: undefined, request: undefined }),
      get: async () => ({ data: { id: "child-1", parentID: "parent" } }),
      messages: async () => ({
        data: [{ info: { role: "user", agent: variant, model: { providerID: slot.provider, modelID: slot.modelID } } }],
      }),
    },
    tui: { showToast: async () => {} },
  }
  const hooks = await AgentPool(
    { client, serverUrl: new URL("http://127.0.0.1:59999") },
    { id: "cancelled-part", dir, modelsFile: PRESET },
  )
  await hooks.config(shippedConfig())
  try {
    const out = { args: { subagent_type: "explore", prompt: "x" } }
    await hooks["tool.execute.before"]({ tool: "task", sessionID: "parent", callID: "call-1", args: {} }, out)
    variant = out.args.subagent_type
    slot = SLOTS[Number(/-(\d+)$/.exec(variant)[1]) - 1] // claim+spawn but NO bindChild -> no claim.g
    await triggerFailover(hooks, slot)
    await emitCancelledPart(hooks)
    const patches = calls.filter((call) => call.method === "PATCH")
    assert.equal(patches.length, 1, `expected one PATCH, got ${patches.length}`)
    const body = JSON.parse(patches[0].body)
    assert.equal(body.state.status, "error")
    assert.match(body.state.error, /rate limited/)
    assert.doesNotMatch(body.state.error, /no cause was recorded/)
    assert.doesNotMatch(body.state.error, /unexpected failure — no cause was recorded/)
  } finally {
    globalThis.fetch = realFetch
    try { await hooks.dispose() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test("records a real cause when a resumed pooled child has no bound claim (part first)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cancelled-part-noclaim-"))
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET"
    calls.push({ url: String(url), method, body: typeof init.body === "string" ? init.body : undefined })
    if (method === "PATCH") return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  let slot
  let variant
  const client = {
    app: { log: async () => {} },
    session: {
      abort: async () => ({ data: true, response: { ok: true, status: 200 }, error: undefined, request: undefined }),
      get: async () => ({ data: { id: "child-1", parentID: "parent" } }),
      messages: async () => ({
        data: [{ info: { role: "user", agent: variant, model: { providerID: slot.provider, modelID: slot.modelID } } }],
      }),
    },
    tui: { showToast: async () => {} },
  }
  const hooks = await AgentPool(
    { client, serverUrl: new URL("http://127.0.0.1:59999") },
    { id: "cancelled-part", dir, modelsFile: PRESET },
  )
  await hooks.config(shippedConfig())
  try {
    const out = { args: { subagent_type: "explore", prompt: "x" } }
    await hooks["tool.execute.before"]({ tool: "task", sessionID: "parent", callID: "call-1", args: {} }, out)
    variant = out.args.subagent_type
    slot = SLOTS[Number(/-(\d+)$/.exec(variant)[1]) - 1] // no bindChild
    await emitCancelledPart(hooks)
    await triggerFailover(hooks, slot)
    const patches = calls.filter((call) => call.method === "PATCH")
    assert.equal(patches.length, 1, `expected one PATCH, got ${patches.length}`)
    const body = JSON.parse(patches[0].body)
    assert.match(body.state.error, /rate limited/)
    assert.doesNotMatch(body.state.error, /no cause was recorded/)
  } finally {
    globalThis.fetch = realFetch
    try { await hooks.dispose() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test("uses SDK part.update when available (primary path) and avoids fetch PATCH", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cancelled-part-sdk-"))
  const calls = []
  const toasts = []
  const logs = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET"
    calls.push({ url: String(url), method, body: typeof init.body === "string" ? init.body : undefined })
    if (method === "PATCH") {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const updateCalls = []
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    session: {
      abort: async () => ({ data: true, response: { ok: true, status: 200 }, error: undefined, request: undefined }),
    },
    tui: { showToast: async (toast) => toasts.push(toast) },
    part: {
      update: async (args) => {
        updateCalls.push(args)
        return { response: { ok: true, status: 200 } }
      },
    },
  }
  const hooks = await AgentPool(
    { client, serverUrl: new URL("http://127.0.0.1:59999") },
    { id: "cancelled-part", dir, modelsFile: PRESET },
  )
  await hooks.config(shippedConfig())
  try {
    const slot = await spawn(hooks)
    await bindChild(hooks)
    await triggerFailover(hooks, slot)
    await emitCancelledPart(hooks)
    assert.equal(updateCalls.length, 1, `expected client.part.update called once`)
    const args = updateCalls[0]
    assert.equal(args.sessionID, "parent")
    assert.equal(args.messageID, "msg-1")
    assert.equal(args.partID, "part-1")
    assert.ok(args.part)
    assert.equal(args.part.callID, "call-1")
    assert.equal(args.part.tool, "task")
    assert.ok(args.part.state.error.startsWith("Task Cancelled by LaCode: "))
    assert.match(args.part.state.error, /Interrupted \(rate-limit\)/, `receipt must name the rate-limit cause, got ${args.part.state.error}`)
    const patches = calls.filter((call) => call.method === "PATCH")
    assert.equal(patches.length, 0, `no fetch PATCH should be issued, got ${patches.length}`)
    assert.equal(toasts.length, 1, `a resumable rewrite must raise one warning toast, got ${JSON.stringify(toasts)}`)
  } finally {
    globalThis.fetch = realFetch
    try {
      await hooks.dispose()
    } catch {
      /* best-effort teardown */
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test("patches an explicit unexpected failure when no cause is ever recorded", async () => {
  const { hooks, calls, toasts, cleanup } = await setup()
  try {
    await spawn(hooks)
    await bindChild(hooks)
    await emitCancelledPart(hooks)
    await new Promise((r) => setTimeout(r, 2000))
    const patches = calls.filter((call) => call.method === "PATCH")
    assert.equal(patches.length, 1, `expected exactly one PATCH, got ${patches.length}`)
    const body = JSON.parse(patches[0].body)
    assert.equal(body.state.status, "error")
    assert.ok(
      body.state.error.startsWith("Task Cancelled by LaCode: "),
      `rewritten error must name the cause, got ${body.state.error}`,
    )
    assert.match(body.state.error, /unexpected failure/)
    assert.match(body.state.error, /failures\.jsonl/)
    assert.ok(body.state.error.includes("call-1"), `error must contain the call id, got ${body.state.error}`)
    assert.equal(toasts.length, 1, `a resumable fallback rewrite must raise one warning toast, got ${JSON.stringify(toasts)}`)
  } finally {
    await cleanup()
  }
})

test("after-hook replaces a bare cancelled result when no cause was recorded", async () => {
  const { hooks, cleanup } = await setup()
  try {
    await spawn(hooks)
    const out = { output: "Task cancelled" }
    await hooks["tool.execute.after"]({ tool: "task", sessionID: "parent", callID: "call-1", args: {} }, out)
    assert.ok(out.output.startsWith("Task Cancelled by LaCode: "), `got ${out.output}`)
    assert.match(out.output, /unexpected failure/)
    assert.match(out.output, /failures\.jsonl/)
    assert.ok(!out.output.split("\n").includes("Task cancelled"), `must not contain a bare Task cancelled line, got ${out.output}`)
  } finally {
    await cleanup()
  }
})

test("after-hook leaves a completed result that mentions a cancellation untouched", async () => {
  const { hooks, cleanup } = await setup()
  try {
    await spawn(hooks)
    const text =
      '<task id="child-1" state="completed">\n<task_result>\n# Report\nThe pool logged Task cancelled events.\n</task_result>\n</task>'
    const out = { output: text }
    await hooks["tool.execute.after"]({ tool: "task", sessionID: "parent", callID: "call-1", args: {} }, out)
    assert.equal(out.output, text, "a completed result that mentions a cancellation must be returned untouched")
  } finally {
    await cleanup()
  }
})

test("a clean real task lifts a quarantine for its slot model", async () => {
  const { hooks, dir, cleanup } = await setup()
  try {
    const slot = await spawn(hooks)
    const qFile = join(dir, `quarantine.${slot.model.replace(/[^a-zA-Z0-9._-]/g, "__")}.json`)
    writeFileSync(qFile, JSON.stringify({ model: slot.model, at: Date.now(), strikes: 4, reason: "rate-limited" }))
    assert.ok(existsSync(qFile), "seed quarantine file must exist")
    const out = { output: "Task completed cleanly." }
    await hooks["tool.execute.after"]({ tool: "task", sessionID: "parent", callID: "call-1", args: {} }, out)
    assert.equal(existsSync(qFile), false, "a clean real task must clear the quarantine file")
  } finally {
    await cleanup()
  }
})

// --- restored _client.patch path ---

test("uses authenticated low-level _client.patch when part.update is absent", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cancelled-part-low-"))
  const calls = []
  const toasts = []
  const logs = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET"
    calls.push({ url: String(url), method, body: typeof init.body === "string" ? init.body : undefined })
    if (method === "PATCH") {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const patchCalls = []
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    session: {
      abort: async () => ({ data: true, response: { ok: true, status: 200 }, error: undefined, request: undefined }),
    },
    tui: { showToast: async (toast) => toasts.push(toast) },
    _client: {
      patch: async (options) => {
        patchCalls.push(options)
        return { response: { ok: true } }
      },
    },
  }
  const hooks = await AgentPool(
    { client, serverUrl: new URL("http://127.0.0.1:59999") },
    { id: "cancelled-part", dir, modelsFile: PRESET },
  )
  await hooks.config(shippedConfig())
  try {
    const slot = await spawn(hooks)
    await bindChild(hooks)
    await triggerFailover(hooks, slot)
    await emitCancelledPart(hooks)
    assert.equal(patchCalls.length, 1, `expected one _client.patch call, got ${patchCalls.length}`)
    const captured = patchCalls[0]
    assert.equal(captured.url, "/session/{sessionID}/message/{messageID}/part/{partID}")
    assert.deepEqual(captured.path, { sessionID: "parent", messageID: "msg-1", partID: "part-1" })
    assert.ok(captured.body && captured.body.state && typeof captured.body.state.error === "string")
    assert.ok(
      captured.body.state.error.includes("Task Cancelled by LaCode:"),
      `body.state.error must contain the prefix, got ${captured.body.state.error}`,
    )
    assert.ok(!captured.body.state.error.includes("Task cancelled"), `must not be bare Task cancelled, got ${captured.body.state.error}`)
    assert.equal(toasts.length, 1, `a resumable success must raise one warning toast, got ${JSON.stringify(toasts)}`)
  } finally {
    globalThis.fetch = realFetch
    try {
      await hooks.dispose()
    } catch {
      /* best-effort teardown */
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test("falls back to toast when _client.patch returns ok false and raw fetch fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cancelled-part-low-fail-"))
  const calls = []
  const toasts = []
  const logs = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET"
    calls.push({ url: String(url), method, body: typeof init.body === "string" ? init.body : undefined })
    if (method === "PATCH") {
      return new Response("boom", { status: 500, headers: { "content-type": "text/plain" } })
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const patchCalls = []
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    session: {
      abort: async () => ({ data: true, response: { ok: true, status: 200 }, error: undefined, request: undefined }),
    },
    tui: { showToast: async (toast) => toasts.push(toast) },
    _client: {
      patch: async (options) => {
        patchCalls.push(options)
        return { response: { ok: false }, error: "boom" }
      },
    },
  }
  const hooks = await AgentPool(
    { client, serverUrl: new URL("http://127.0.0.1:59999") },
    { id: "cancelled-part", dir, modelsFile: PRESET },
  )
  await hooks.config(shippedConfig())
  try {
    const slot = await spawn(hooks)
    await bindChild(hooks)
    await triggerFailover(hooks, slot)
    await emitCancelledPart(hooks)
    assert.ok(toasts.length > 0, `expected a toast, got ${toasts.length}`)
  } finally {
    globalThis.fetch = realFetch
    try {
      await hooks.dispose()
    } catch {
      /* best-effort teardown */
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test("falls back to toast when _client.patch throws and raw fetch fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cancelled-part-low-throw-"))
  const calls = []
  const toasts = []
  const logs = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET"
    calls.push({ url: String(url), method, body: typeof init.body === "string" ? init.body : undefined })
    if (method === "PATCH") {
      return new Response("boom", { status: 500, headers: { "content-type": "text/plain" } })
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const patchCalls = []
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    session: {
      abort: async () => ({ data: true, response: { ok: true, status: 200 }, error: undefined, request: undefined }),
    },
    tui: { showToast: async (toast) => toasts.push(toast) },
    _client: {
      patch: async (options) => {
        patchCalls.push(options)
        throw new Error("boom")
      },
    },
  }
  const hooks = await AgentPool(
    { client, serverUrl: new URL("http://127.0.0.1:59999") },
    { id: "cancelled-part", dir, modelsFile: PRESET },
  )
  await hooks.config(shippedConfig())
  try {
    const slot = await spawn(hooks)
    await bindChild(hooks)
    await triggerFailover(hooks, slot)
    await emitCancelledPart(hooks)
    assert.ok(toasts.length > 0, `expected a toast, got ${toasts.length}`)
  } finally {
    globalThis.fetch = realFetch
    try {
      await hooks.dispose()
    } catch {
      /* best-effort teardown */
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a successful _client.patch marks the card patched and does not toast again", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cancelled-part-low-ok-"))
  const calls = []
  const toasts = []
  const logs = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET"
    calls.push({ url: String(url), method, body: typeof init.body === "string" ? init.body : undefined })
    if (method === "PATCH") {
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    }
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const patchCalls = []
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    session: {
      abort: async () => ({ data: true, response: { ok: true, status: 200 }, error: undefined, request: undefined }),
    },
    tui: { showToast: async (toast) => toasts.push(toast) },
    _client: {
      patch: async (options) => {
        patchCalls.push(options)
        return { response: { ok: true } }
      },
    },
  }
  const hooks = await AgentPool(
    { client, serverUrl: new URL("http://127.0.0.1:59999") },
    { id: "cancelled-part", dir, modelsFile: PRESET },
  )
  await hooks.config(shippedConfig())
  try {
    const slot = await spawn(hooks)
    await bindChild(hooks)
    await triggerFailover(hooks, slot)
    await emitCancelledPart(hooks)
    assert.equal(patchCalls.length, 1, `expected one _client.patch call, got ${patchCalls.length}`)
    assert.equal(toasts.length, 1, `a resumable success must raise one warning toast, got ${JSON.stringify(toasts)}`)
    // Re-emit the cancelled part: the card is already patched, so no second patch
    // and no second toast should follow (fallback timer must be a no-op).
    await emitCancelledPart(hooks)
    await new Promise((r) => setTimeout(r, 2000))
    assert.equal(patchCalls.length, 1, `expected still one _client.patch call, got ${patchCalls.length}`)
    assert.equal(toasts.length, 1, `no duplicate toast, got ${JSON.stringify(toasts)}`)
  } finally {
    globalThis.fetch = realFetch
    try {
      await hooks.dispose()
    } catch {
      /* best-effort teardown */
    }
    rmSync(dir, { recursive: true, force: true })
  }
})

test("prefers a late observed error over the no-cause fallback", async () => {
  const { hooks, calls, cleanup } = await setup()
  try {
    await spawn(hooks)
    await bindChild(hooks)
    await emitCancelledPart(hooks)
    await triggerObservedError(hooks)
    await new Promise((r) => setTimeout(r, 2000))
    const patches = calls.filter((call) => call.method === "PATCH")
    assert.equal(patches.length, 1, `expected exactly one PATCH, got ${patches.length}`)
    const body = JSON.parse(patches[0].body)
    assert.ok(body.state.error.startsWith("Task Cancelled by LaCode: "), `got ${body.state.error}`)
    assert.match(body.state.error, /provider error/)
    assert.match(body.state.error, /Interrupted \(provider-error\)/, `receipt must name the observed cause, got ${body.state.error}`)
    assert.doesNotMatch(body.state.error, /unexpected failure|no cause was recorded/)
  } finally {
    await cleanup()
  }
})

test("after-hook uses a recorded observed error instead of the no-cause fallback", async () => {
  const { hooks, cleanup } = await setup()
  try {
    await spawn(hooks)
    await bindChild(hooks)
    await triggerObservedError(hooks)
    const out = { output: "Task cancelled" }
    await hooks["tool.execute.after"]({ tool: "task", sessionID: "parent", callID: "call-1", args: {} }, out)
    assert.ok(out.output.startsWith("Task Cancelled by LaCode: "), `got ${out.output}`)
    assert.match(out.output, /provider error/)
    assert.doesNotMatch(out.output, /unexpected failure|no cause was recorded/)
  } finally {
    await cleanup()
  }
})

test("a real cause arriving after the 1.5s fallback window upgrades the cancelled part", async () => {
  const { hooks, calls, toasts, cleanup } = await setup()
  try {
    const slot = await spawn(hooks)
    await bindChild(hooks)
    await emitCancelledPart(hooks)
    await new Promise((r) => setTimeout(r, 1700))
    const patches1 = calls.filter((call) => call.method === "PATCH")
    assert.equal(patches1.length, 1, `expected one fallback PATCH, got ${patches1.length}`)
    const body1 = JSON.parse(patches1[0].body)
    assert.match(body1.state.error, /unexpected failure — no cause was recorded/)
    // Real cause arrives late (after fallback window) - should upgrade.
    await triggerFailover(hooks, slot)
    await new Promise((r) => setTimeout(r, 50))
    const patches2 = calls.filter((call) => call.method === "PATCH")
    assert.equal(patches2.length, 2, `expected upgrade PATCH after late real cause, got ${patches2.length}`)
    const body2 = JSON.parse(patches2[patches2.length - 1].body)
    assert.match(body2.state.error, /rate limited/)
    assert.doesNotMatch(body2.state.error, /no cause was recorded/)
    assert.equal(toasts.length, 1, `late-cause upgrade must keep one warning toast, got ${JSON.stringify(toasts)}`)
  } finally {
    await cleanup()
  }
})

test("failOver no-claim cause stored by child session is matched when cancelled part arrives without derivable key", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cancelled-part-sessionkey-"))
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET"
    calls.push({ url: String(url), method, body: typeof init.body === "string" ? init.body : undefined })
    if (method === "PATCH") return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const slot = SLOTS[0]
  const client = {
    app: { log: async () => {} },
    session: {
      abort: async () => ({ data: true, response: { ok: true, status: 200 }, error: undefined, request: undefined }),
      // identifyPooledSession returns pooled info but no matching spawn/own key will exist.
      get: async () => ({ data: { id: "child-orphan", parentID: "parent-other" } }),
      messages: async () => ({
        data: [{ info: { role: "user", agent: "explore-1", model: { providerID: slot.provider, modelID: slot.modelID } } }],
      }),
    },
    tui: { showToast: async () => {} },
  }
  const hooks = await AgentPool(
    { client, serverUrl: new URL("http://127.0.0.1:59999") },
    { id: "cancelled-part", dir, modelsFile: PRESET },
  )
  await hooks.config(shippedConfig())
  try {
    // Trigger failover for a session with no claim and no matching key; cause should be stored by session.
    await hooks.event({
      event: {
        type: "message.updated",
        properties: {
          info: {
            role: "assistant",
            sessionID: "child-orphan",
            providerID: slot.provider,
            modelID: slot.modelID,
            error: rateError("Rate limit exceeded"),
          },
        },
      },
    })
    // Emit cancelled part for that child session (no derivable key/spawn) - should resolve by session.
    await hooks.event({ event: { type: "message.part.updated", properties: { part: {
      id: "part-orphan",
      sessionID: "parent-other",
      messageID: "msg-orphan",
      type: "tool",
      callID: "call-orphan",
      tool: "task",
      state: {
        status: "error",
        error: "Task cancelled",
        input: { subagent_type: "explore", prompt: "x" },
        metadata: { sessionId: "child-orphan" },
        time: { start: 1, end: 2 },
      },
    } } } })
    await new Promise((r) => setTimeout(r, 1700))
    const patches = calls.filter((call) => call.method === "PATCH")
    assert.equal(patches.length, 1, `expected one PATCH, got ${patches.length}`)
    const body = JSON.parse(patches[0].body)
    assert.match(body.state.error, /rate limited/)
    assert.doesNotMatch(body.state.error, /no cause was recorded/)
  } finally {
    globalThis.fetch = realFetch
    try { await hooks.dispose() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})
