// Router recovery behavior:
//  - provider-wide failures never abort or block the parent session
//  - a resumed/unbound child's failure is attributed to the model the error
//    named, not the stale model in the session history
//  - a resumed task binds its claim to the task_id child session
//
// Run with: node --test tests/pool-router-recovery-test.mjs
import test, { after } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { shippedConfig } from "./fixtures/config.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, "..", "src", "plugins", "agent-pool.ts")
const pool = await import(join(HERE, "..", "src", "lib", "pool.ts"))
const { splitModel } = pool
const { agentPoolHooks: AgentPool } = await import(PLUGIN)

const PAUSE_TMP = mkdtempSync(join(tmpdir(), "router-pauses-"))
process.env.LACODE_PAUSE_DIR = PAUSE_TMP
after(() => rmSync(PAUSE_TMP, { recursive: true, force: true }))

const rateError = (message) => ({ name: "APIError", data: { message, isRetryable: true } })

const slotsFrom = (models) =>
  models.map((model, i) => {
    const { provider, id: modelID } = splitModel(model)
    return { model, provider, modelID, index: i + 1 }
  })

const setup = async ({ models, sessionGet, sessionMessages }) => {
  const dir = mkdtempSync(join(tmpdir(), "router-recovery-"))
  const modelsDir = mkdtempSync(join(tmpdir(), "router-models-"))
  const modelsFile = join(modelsDir, "models.json")
  writeFileSync(modelsFile, JSON.stringify({ slots: models.map((model) => ({ model, weight: 1 })) }))
  const logs = []
  const aborts = []
  const calls = []
  const realFetch = globalThis.fetch
  globalThis.fetch = async (url, init = {}) => {
    const method = init.method ?? "GET"
    calls.push({ url: String(url), method, body: typeof init.body === "string" ? init.body : undefined })
    if (method === "PATCH") return new Response("{}", { status: 200, headers: { "content-type": "application/json" } })
    return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { "content-type": "application/json" } })
  }
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    session: {
      abort: async (args) => {
        const id = args?.path?.id ?? "?"
        aborts.push(id)
        return { data: true, response: { ok: true, status: 200 }, error: undefined, request: undefined }
      },
      get: sessionGet ?? (async () => ({ data: undefined })),
      messages: sessionMessages ?? (async () => ({ data: [] })),
    },
    tui: { showToast: async () => {} },
  }
  const hooks = await AgentPool(
    { client, serverUrl: new URL("http://127.0.0.1:59999") },
    { id: "router-recovery", dir, modelsFile },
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
    rmSync(modelsDir, { recursive: true, force: true })
  }
  const spawn = async (callID, extraArgs = {}) => {
    const out = { args: { subagent_type: "explore", prompt: "x", ...extraArgs } }
    await hooks["tool.execute.before"]({ tool: "task", sessionID: "parent", callID, args: {} }, out)
    const slotIndex = Number(/-(\d+)$/.exec(out.args.subagent_type)?.[1])
    const slot = slotsFrom(models)[slotIndex - 1]
    return { slot, variant: out.args.subagent_type, out }
  }
  const bindChild = (childID) =>
    hooks.event({ event: { type: "session.created", properties: { info: { id: childID, parentID: "parent" } } } })
  const failOn = (childID, slot, message) =>
    hooks.event({
      event: {
        type: "message.updated",
        properties: {
          info: {
            role: "assistant",
            sessionID: childID,
            providerID: slot.provider,
            modelID: slot.modelID,
            error: rateError(message),
          },
        },
      },
    })
  const emitCancelledPart = (callID) =>
    hooks.event({
      event: {
        type: "message.part.updated",
        properties: {
          part: {
            id: "part-1",
            sessionID: "parent",
            messageID: "msg-1",
            type: "tool",
            callID,
            tool: "task",
            state: { status: "error", error: "Task cancelled", input: {}, time: { start: 1, end: 2 } },
          },
        },
      },
    })
  const patches = () => calls.filter((call) => call.method === "PATCH").map((call) => JSON.parse(call.body))
  return { hooks, logs, aborts, patches, spawn, bindChild, failOn, emitCancelledPart, dir, cleanup }
}

const limitModels = (dir) =>
  readdirSync(dir)
    .filter((entry) => entry.startsWith("limit.") && entry.endsWith(".json"))
    .map((entry) => JSON.parse(readFileSync(join(dir, entry), "utf8")).model)
    .sort()

const OVERLOADED = "The inference service is overloaded. Please try again later."
const QUOTA = "You exceeded your current quota, please check your plan and billing details."

test("parallel provider failures on the same provider do not abort the parent session", async () => {
  const t = await setup({
    models: ["opencode-go/beam-contributor", "opencode-go/iceman-contributor-free", "opencode/big-pickle"],
  })
  try {
    const a = await t.spawn("call-1")
    const b = await t.spawn("call-2")
    assert.equal(a.slot.provider, "opencode-go")
    assert.equal(b.slot.provider, "opencode-go")
    await t.bindChild("child-1")
    await t.bindChild("child-2")
    await t.failOn("child-1", a.slot, OVERLOADED)
    await t.failOn("child-2", b.slot, OVERLOADED)
    assert.deepEqual(t.aborts, ["child-1", "child-2"], "only the failed children may be aborted")
    assert.ok(!t.aborts.includes("parent"), `the parent session must never be aborted, got ${JSON.stringify(t.aborts)}`)
    const next = await t.spawn("call-3")
    assert.equal(next.slot.model, "opencode/big-pickle", "a later spawn must still be allowed")
  } finally {
    await t.cleanup()
  }
})

test("sequential failures on the same provider never abort or block the parent session", async () => {
  const t = await setup({
    models: ["opencode-go/beam-contributor", "opencode-go/iceman-contributor-free", "opencode/big-pickle"],
  })
  try {
    const a = await t.spawn("call-1")
    await t.bindChild("child-1")
    await t.failOn("child-1", a.slot, QUOTA)
    const b = await t.spawn("call-2")
    await t.bindChild("child-2")
    await t.failOn("child-2", b.slot, QUOTA)
    assert.deepEqual(t.aborts, ["child-1", "child-2"], "only the failed children may be aborted")
    assert.ok(!t.aborts.includes("parent"), `the parent session must never be aborted, got ${JSON.stringify(t.aborts)}`)
    const next = await t.spawn("call-3")
    assert.equal(next.slot.model, "opencode/big-pickle", "the parent must remain allowed to spawn")
  } finally {
    await t.cleanup()
  }
})

test("an unbound child's failure cools the model named by the error, not the stale session model", async () => {
  const models = ["opencode-go/beam-contributor", "opencode/big-pickle"]
  const t = await setup({
    models,
    sessionGet: async () => ({ data: { id: "ses_resumed", parentID: "parent" } }),
    sessionMessages: async (args) => {
      const id = args?.path?.id
      if (id === "parent") return { data: [] }
      // Stale history: the session's first routing was to slot 2.
      return {
        data: [
          {
            info: {
              role: "user",
              agent: "explore-2",
              model: { providerID: "opencode", modelID: "big-pickle" },
            },
          },
        ],
      }
    },
  })
  try {
    const a = await t.spawn("call-1")
    assert.equal(a.slot.model, "opencode-go/beam-contributor")
    // No session.created: the resumed child has no bound claim.
    await t.failOn("ses_resumed", a.slot, QUOTA)
    assert.deepEqual(t.aborts, ["ses_resumed"])
    assert.deepEqual(
      limitModels(t.dir),
      ["opencode-go/beam-contributor"],
      `the error's model must be cooled, not the stale history model; applied: ${JSON.stringify(limitModels(t.dir))}`,
    )
    assert.ok(
      t.logs.some((line) => line.includes("limit (quota) on opencode-go/beam-contributor")),
      `log must name the error model, got: ${t.logs.filter((l) => l.includes("limit (")).join(" | ")}`,
    )
    assert.ok(!t.logs.some((line) => line.includes("limit (quota) on opencode/big-pickle")))
    await t.emitCancelledPart("call-1")
    const patch = t.patches().at(-1)
    assert.ok(patch?.state?.error?.includes("rate limited"), `cancelled part must carry the real cause, got ${patch?.state?.error}`)
    assert.doesNotMatch(patch.state.error, /no cause was recorded/)
  } finally {
    await t.cleanup()
  }
})

test("[US-58] a daily-quota retry status on a claimed child keeps daily classification", async () => {
  const models = ["opencode-go/beam-contributor", "opencode/big-pickle"]
  const t = await setup({ models })
  try {
    await t.spawn("call-1")
    await t.bindChild("child-1")
    await t.hooks.event({
      event: {
        type: "session.status",
        properties: {
          sessionID: "child-1",
          status: {
            type: "retry",
            message: "You have exceeded your daily limit. Try again tomorrow.",
            action: { reason: "free_tier_limit" },
          },
        },
      },
    })
    const file = readdirSync(t.dir).find((f) => f.startsWith("limit."))
    assert.ok(file, "the retry status must record a limit")
    const rec = JSON.parse(readFileSync(join(t.dir, file), "utf8"))
    assert.equal(rec.daily, true, "genuine daily text on the claimed retry path must stay daily")
    assert.equal(rec.cause, "daily-quota")
    assert.ok(rec.until - Date.now() > 60 * 60 * 1000, `daily reset must not collapse to the 120s floor, got ${rec.until - Date.now()}ms`)
  } finally {
    await t.cleanup()
  }
})

test("[US-58] a daily-quota retry status on an unbound pooled child (failOver no-claim) keeps daily classification", async () => {
  const models = ["opencode-go/beam-contributor", "opencode/big-pickle"]
  const t = await setup({
    models,
    sessionGet: async () => ({ data: { id: "ses_resumed", parentID: "parent" } }),
    sessionMessages: async (args) => {
      if (args?.path?.id === "parent") return { data: [] }
      return {
        data: [
          {
            info: {
              role: "user",
              agent: "explore-1",
              model: { providerID: "opencode-go", modelID: "beam-contributor" },
            },
          },
        ],
      }
    },
  })
  try {
    await t.spawn("call-1")
    await t.hooks.event({
      event: {
        type: "session.status",
        properties: {
          sessionID: "ses_resumed",
          status: {
            type: "retry",
            message: "You have exceeded your daily limit. Try again tomorrow.",
            action: { reason: "free_tier_limit" },
          },
        },
      },
    })
    const file = readdirSync(t.dir).find((f) => f.startsWith("limit."))
    assert.ok(file, "the no-claim failover must record a limit")
    const rec = JSON.parse(readFileSync(join(t.dir, file), "utf8"))
    assert.equal(rec.daily, true, "genuine daily text through failOver no-claim must stay daily")
    assert.equal(rec.cause, "daily-quota")
    assert.ok(rec.until - Date.now() > 60 * 60 * 1000, `daily reset must not collapse to the 120s floor, got ${rec.until - Date.now()}ms`)
  } finally {
    await t.cleanup()
  }
})

test("[US-58] after a mid-work rate-limit, a fresh spawn routes to the next healthy slot", async () => {
  const models = ["opencode-go/beam-contributor", "opencode/big-pickle"]
  const t = await setup({ models })
  try {
    const first = await t.spawn("call-1")
    assert.equal(first.slot.model, "opencode-go/beam-contributor")
    await t.bindChild("child-1")
    // 1s stated reset must still be floored to the 120s rate-limit cooldown.
    await t.failOn("child-1", first.slot, "Rate limit exceeded. Resets in 1s.")
    assert.deepEqual(t.aborts, ["child-1"])
    const next = await t.spawn("call-2")
    assert.equal(
      next.slot.model,
      "opencode/big-pickle",
      `a fresh spawn must not land back on the just rate-limited slot, got ${next.slot.model}`,
    )
    const limit = JSON.parse(readFileSync(join(t.dir, readdirSync(t.dir).find((f) => f.startsWith("limit."))), "utf8"))
    assert.ok(
      limit.until - Date.now() >= 110_000,
      `a mid-work rate-limit must be floored to the 120s cooldown, got ${Math.round((limit.until - Date.now()) / 1000)}s`,
    )
  } finally {
    await t.cleanup()
  }
})

test("[US-58] a resumed child after a mid-work rate-limit re-routes to a healthy slot instead of pinning the failed one", async () => {
  const models = ["opencode-go/beam-contributor", "opencode/big-pickle"]
  const t = await setup({ models, sessionMessages: async () => ({ data: [] }) })
  try {
    const first = await t.spawn("call-1", { task_id: "ses_resumed" })
    assert.equal(first.slot.model, "opencode-go/beam-contributor")
    await t.failOn("ses_resumed", first.slot, "Rate limit exceeded. Resets in 1s.")
    const resumed = await t.spawn("call-2", { task_id: "ses_resumed" })
    assert.equal(
      resumed.slot.model,
      "opencode/big-pickle",
      `a resumed child must be routed to a healthy slot, not pinned to the failed one, got ${resumed.slot.model}`,
    )
  } finally {
    await t.cleanup()
  }
})

test("a resumed task binds its claim to the task_id child session (owned-claim failover)", async () => {
  const models = ["opencode-go/beam-contributor", "opencode/big-pickle"]
  const t = await setup({
    models,
    sessionGet: async () => {
      throw new Error("identifyPooledSession must not be consulted for a bound resumed child")
    },
    sessionMessages: async (args) => ({ data: [] }),
  })
  try {
    const a = await t.spawn("call-1", { task_id: "ses_resumed" })
    assert.equal(a.slot.model, "opencode-go/beam-contributor")
    // No session.created for a resumed child; the claim must be bound via task_id.
    await t.failOn("ses_resumed", a.slot, QUOTA)
    assert.deepEqual(t.aborts, ["ses_resumed"])
    assert.ok(
      t.logs.some((line) => line.includes("aborted in-flight explore session ses_resumed")),
      `expected the owned-claim failover path, got: ${t.logs.filter((l) => l.includes("limit (")).join(" | ")}`,
    )
    assert.ok(!t.logs.some((line) => line.includes("no claim; resumed child")), "must not take the no-claim path")
    await t.emitCancelledPart("call-1")
    const patch = t.patches().at(-1)
    assert.ok(patch?.state?.error?.includes("rate limited"), `cancelled part must carry the real cause, got ${patch?.state?.error}`)
    assert.doesNotMatch(patch.state.error, /no cause was recorded/)
  } finally {
    await t.cleanup()
  }
})
