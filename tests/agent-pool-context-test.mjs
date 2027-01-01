// estimateContextTokens: the task hook's context need estimate and its
// hook-level routing, mirroring the pickSlot checks in pool-context-test.mjs.
// No framework and no network: the hook is called with a stub client and a
// scratch claim dir, the same shape as pool-timer-test.mjs.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import {
  estimateContextTokens,
  CONTEXT_HEADROOM_TOKENS,
  agentPoolHooks,
  formatRefreshStatusLine,
  readRefreshStatus,
  refreshToastForStatus,
} from "../src/plugins/agent-pool.ts"
import { shippedConfig } from "./fixtures/config.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))

const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL:", msg)
    process.exit(1)
  }
}

// The helper: 40 000 chars at ~4 chars per token plus headroom.
{
  const prompt = "x".repeat(40_000)
  const got = estimateContextTokens(prompt)
  const want = 10_000 + CONTEXT_HEADROOM_TOKENS
  assert(got === want, `estimate(40000 chars) must be ${want}, got ${got}`)
  console.log("estimateContextTokens 40000 ->", got)
}
{
  assert(estimateContextTokens("") === undefined, "empty string must be undefined")
  assert(estimateContextTokens(42) === undefined, "non-string must be undefined")
  assert(estimateContextTokens(null) === undefined, "null must be undefined")
  assert(estimateContextTokens(undefined) === undefined, "undefined must be undefined")
  assert(estimateContextTokens({ prompt: "x" }) === undefined, "object must be undefined")
  console.log("estimateContextTokens empty/non-string -> undefined ok")
}

// Hook-level: a short prompt fits the small-context slot, a prompt whose
// estimate is above 131072 must route to the large-context slot.
{
  const dir = mkdtempSync(join(tmpdir(), "agent-pool-context-"))
  const logs = []
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    session: {
      abort: async ({ path }) => ({ data: true, response: { ok: true }, error: undefined }),
    },
  }
  const hooks = await agentPoolHooks(
    { client, serverUrl: undefined, directory: HERE },
    {
      id: "agent-pool-context-test",
      dir,
      reapMs: 60000,
      probeMs: 0,
      watchMs: 0,
      expiryMs: 0,
      models: {
        slots: [
          { model: "unit/small", weight: 2, context: 131072 },
          { model: "unit/large", weight: 2, context: 1048576 },
        ],
      },
    },
  )
  const cfg = shippedConfig()
  cfg.provider.unit = { whitelist: [] }
  await hooks.config(cfg)

  const spawn = async (prompt, callID, sessionID) => {
    const out = { args: { subagent_type: "explore", prompt } }
    await hooks["tool.execute.before"]({ tool: "task", sessionID, callID }, out)
    return out.args.subagent_type
  }

  const short = await spawn("read src/index.ts", "ctx-short", "parent-short")
  assert(short === "explore-1", `short prompt must route to slot 1 (small), got ${short}; logs: ${logs.join(" | ")}`)
  console.log("hook short prompt ->", short)

  // 500k chars: ceil(500000/4)=125000 + 20000 = 145000 > 131072.
  const longPrompt = "x".repeat(500_000)
  const estimate = estimateContextTokens(longPrompt)
  assert(estimate !== undefined && estimate > 131072, `long prompt must estimate above 131072, got ${estimate}`)
  const long = await spawn(longPrompt, "ctx-long", "parent-long")
  assert(long === "explore-2", `long prompt must route to slot 2 (large), got ${long}; logs: ${logs.join(" | ")}`)
  console.log("hook long prompt ->", long, "(estimate", estimate, ")")

  await hooks.dispose?.()
  rmSync(dir, { recursive: true, force: true })
}

// Hook-level: a context-overflow session.error must cool the model for the
// context-overflow window, attempt to abort the session, release the claim,
// and must NOT be recorded as a rate-limit/quota strike.
{
  const { readFileSync, readdirSync, existsSync } = await import("node:fs")
  const dir = mkdtempSync(join(tmpdir(), "agent-pool-overflow-"))
  const logs = []
  const aborted = []
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    session: {
      abort: async ({ path }) => {
        aborted.push(path.id)
        return { data: true, response: { ok: true }, error: undefined, request: undefined }
      },
    },
  }
  const hooks = await agentPoolHooks(
    { client, serverUrl: undefined, directory: HERE },
    {
      id: "agent-pool-overflow-test",
      dir,
      reapMs: 60000,
      probeMs: 0,
      watchMs: 0,
      expiryMs: 0,
      models: {
        slots: [
          { model: "unit/overflow-a", weight: 2, context: 131072 },
          { model: "unit/overflow-b", weight: 2, context: 131072 },
        ],
      },
    },
  )
  const cfg = shippedConfig()
  cfg.provider.unit = { whitelist: [] }
  await hooks.config(cfg)

  const out = { args: { subagent_type: "explore", prompt: "read something" } }
  await hooks["tool.execute.before"]({ tool: "task", sessionID: "parent-overflow", callID: "overflow-1" }, out)
  const variant = out.args.subagent_type
  assert(/^explore-\d$/.test(variant), `spawn must route to a variant, got ${variant}`)

  await hooks.event({ event: { type: "session.created", properties: { info: { id: "child-overflow", parentID: "parent-overflow" } } } })
  await hooks.event({
    event: {
      type: "session.error",
      properties: {
        sessionID: "child-overflow",
        error: { data: { message: "This model's maximum context length is 8192 tokens." } },
      },
    },
  })

  assert(aborted.includes("child-overflow"), `overflow must attempt abort, got ${JSON.stringify(aborted)}; logs: ${logs.join(" | ")}`)

  const claimFile = join(dir, "claims.agent-pool-overflow-test.json")
  const claims = existsSync(claimFile) ? readFileSync(claimFile, "utf8") : "{}"
  assert(claims === "{}", `overflow claim must be released, got ${claims}`)

  const limits = readdirSync(dir).filter((f) => f.startsWith("limit."))
  assert(limits.length > 0, `overflow must create a cooldown/limit file, got ${JSON.stringify(readdirSync(dir))}`)
  const limit = JSON.parse(readFileSync(join(dir, limits[0]), "utf8"))
  assert(limit.reason === "context overflow", `overflow reason must be "context overflow", got ${JSON.stringify(limit.reason)}`)
  assert(/overflow/.test(limit.model) && !/quota|rate|429|too-many|overloaded/i.test(limit.reason), "overflow must not be recorded as a rate-limit/quota reason")
  const untilMs = limit.until - Date.now()
  assert(untilMs > 8 * 60 * 1000 && untilMs < 12 * 60 * 1000, `overflow cooldown must be ~10m, got ${Math.round(untilMs / 1000)}s (${JSON.stringify(limit)})`)

  if (hooks.tool?.pool_status?.execute) {
    const status = (await hooks.tool.pool_status.execute({}, {})).output
    assert(/COOLING/i.test(status) || /overflow/i.test(status) || /context/i.test(status), `pool_status should reflect cooled model, got: ${status}`)
  }

  console.log("hook session.error context overflow -> aborted, claim released, cooled ~10m (reason context overflow)")

  await hooks.dispose?.()
  rmSync(dir, { recursive: true, force: true })
}

// Shared harness for the request-too-large / input-too-long failover cases.
async function runOverflowCase({ id, message, minMs, maxMs, logNeedle, expectLearnedTpm }) {
  const { readFileSync, readdirSync, existsSync } = await import("node:fs")
  const dir = mkdtempSync(join(tmpdir(), `agent-pool-${id}-`))
  const logs = []
  const aborted = []
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    session: {
      abort: async ({ path }) => {
        aborted.push(path.id)
        return { data: true, response: { ok: true }, error: undefined, request: undefined }
      },
    },
  }
  const hooks = await agentPoolHooks(
    { client, serverUrl: undefined, directory: HERE },
    {
      id: `agent-pool-${id}`,
      dir,
      reapMs: 60000,
      probeMs: 0,
      watchMs: 0,
      expiryMs: 0,
      models: {
        slots: [
          { model: "unit/overflow-a", weight: 2, context: 131072 },
          { model: "unit/overflow-b", weight: 2, context: 131072 },
        ],
      },
    },
  )
  const cfg = shippedConfig()
  cfg.provider.unit = { whitelist: [] }
  await hooks.config(cfg)

  const out = { args: { subagent_type: "explore", prompt: "read something" } }
  await hooks["tool.execute.before"]({ tool: "task", sessionID: `parent-${id}`, callID: `${id}-1` }, out)
  const variant = out.args.subagent_type
  assert(/^explore-\d$/.test(variant), `${id}: spawn must route to a variant, got ${variant}`)

  await hooks.event({ event: { type: "session.created", properties: { info: { id: `child-${id}`, parentID: `parent-${id}` } } } })
  await hooks.event({
    event: { type: "session.error", properties: { sessionID: `child-${id}`, error: { data: { message } } } },
  })

  assert(aborted.includes(`child-${id}`), `${id}: must attempt abort, got ${JSON.stringify(aborted)}; logs: ${logs.join(" | ")}`)

  const claimFile = join(dir, `claims.agent-pool-${id}.json`)
  const claims = existsSync(claimFile) ? readFileSync(claimFile, "utf8") : "{}"
  assert(claims === "{}", `${id}: claim must be released, got ${claims}`)

  const limits = readdirSync(dir).filter((f) => f.startsWith("limit."))
  assert(limits.length > 0, `${id}: must create a limit file, got ${JSON.stringify(readdirSync(dir))}`)
  const limit = JSON.parse(readFileSync(join(dir, limits[0]), "utf8"))
  assert(limit.reason === "context overflow", `${id}: reason must be "context overflow", got ${JSON.stringify(limit.reason)}`)
  const untilMs = limit.until - Date.now()
  assert(untilMs > minMs && untilMs <= maxMs, `${id}: cooldown out of range, got ${Math.round(untilMs / 1000)}s (${JSON.stringify(limit)})`)
  assert(logs.some((l) => l.includes(logNeedle)), `${id}: log must mention ${JSON.stringify(logNeedle)}; logs: ${logs.join(" | ")}`)

  if (expectLearnedTpm !== undefined) {
    const learnedPath = join(dir, "learned-tpm.json")
    assert(existsSync(learnedPath), `${id}: learned-tpm.json must be written when TPM is observed`)
    const learned = JSON.parse(readFileSync(learnedPath, "utf8"))
    assert(learned["unit/overflow-a"] === expectLearnedTpm || learned["unit/overflow-b"] === expectLearnedTpm, `${id}: learned-tpm.json must map the routed overflow model to ${expectLearnedTpm}, got ${JSON.stringify(learned)}`)
  } else {
    // A context-window limit is not a TPM: it must not be persisted as one.
    assert(!existsSync(join(dir, "learned-tpm.json")), `${id}: a context limit must not write learned-tpm.json`)
  }

  await hooks.dispose?.()
  rmSync(dir, { recursive: true, force: true })
}

// Groq free tier: "Request too large ... (TPM): Limit 8000". The stated limit is
// below MIN_SLOT_CONTEXT, so the model is dropped for the long cooldown instead
// of the normal 10-minute overflow window.
await runOverflowCase({
  id: "request-too-large",
  message:
    "Request too large for model `openai/gpt-oss-120b` in organization `org_01m5tp9dvdegvv766grf16409v` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Requested 9584, please reduce your message size and try again.",
  minMs: 5 * 60 * 60 * 1000,
  maxMs: 6 * 60 * 60 * 1000,
  logNeedle: "8000",
  expectLearnedTpm: 8000,
})
console.log("hook request-too-large -> aborted, claim released, dropped ~6h, learned-tpm.json written (reason context overflow)")

// A real, large stated limit is still just a normal overflow cooldown.
await runOverflowCase({
  id: "input-too-long",
  message: "Input too long: 275934 input tokens, limit is 202752 for this model",
  minMs: 8 * 60 * 1000,
  maxMs: 12 * 60 * 1000,
  logNeedle: "cooling it",
})
console.log("hook input-too-long -> aborted, claim released, cooled ~10m (reason context overflow)")

// session.error with response header only (no stated limit in text) must learn TPM from x-ratelimit-limit-tokens.
{
  const { readFileSync, readdirSync, existsSync } = await import("node:fs")
  const dir = mkdtempSync(join(tmpdir(), "agent-pool-header-tpm-"))
  const logs = []
  const aborted = []
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    session: {
      abort: async ({ path }) => {
        aborted.push(path.id)
        return { data: true, response: { ok: true }, error: undefined, request: undefined }
      },
    },
  }
  const hooks = await agentPoolHooks(
    { client, serverUrl: undefined, directory: HERE },
    {
      id: "agent-pool-header-tpm",
      dir,
      reapMs: 60000,
      probeMs: 0,
      watchMs: 0,
      expiryMs: 0,
      models: {
        slots: [
          { model: "unit/overflow-a", weight: 2, context: 131072 },
          { model: "unit/overflow-b", weight: 2, context: 131072 },
        ],
      },
    },
  )
  const cfg = shippedConfig()
  cfg.provider.unit = { whitelist: [] }
  await hooks.config(cfg)

  const out = { args: { subagent_type: "explore", prompt: "read something" } }
  await hooks["tool.execute.before"]({ tool: "task", sessionID: "parent-header-tpm", callID: "header-tpm-1" }, out)
  assert(/^explore-\d$/.test(out.args.subagent_type), `spawn must route to a variant, got ${out.args.subagent_type}`)

  await hooks.event({ event: { type: "session.created", properties: { info: { id: "child-header-tpm", parentID: "parent-header-tpm" } } } })
  await hooks.event({
    event: {
      type: "session.error",
      properties: {
        sessionID: "child-header-tpm",
        error: {
          data: {
            message: "Request too large for this model",
            responseHeaders: { "x-ratelimit-limit-tokens": "8000" },
          },
        },
      },
    },
  })

  assert(aborted.includes("child-header-tpm"), `header TPM overflow must attempt abort, got ${JSON.stringify(aborted)}; logs: ${logs.join(" | ")}`)
  const claimFile = join(dir, "claims.agent-pool-header-tpm.json")
  const claims = existsSync(claimFile) ? readFileSync(claimFile, "utf8") : "{}"
  assert(claims === "{}", `header TPM overflow claim must be released, got ${claims}`)

  const learnedPath = join(dir, "learned-tpm.json")
  assert(existsSync(learnedPath), "header TPM overflow must write learned-tpm.json")
  const learned = JSON.parse(readFileSync(learnedPath, "utf8"))
  assert(learned["unit/overflow-a"] === 8000 || learned["unit/overflow-b"] === 8000, `learned-tpm.json must map the routed model to 8000, got ${JSON.stringify(learned)}`)

  const limits = readdirSync(dir).filter((f) => f.startsWith("limit."))
  assert(limits.length > 0, "header TPM overflow must create a limit file")
  const limit = JSON.parse(readFileSync(join(dir, limits[0]), "utf8"))
  assert(limit.reason === "context overflow", `header TPM overflow reason must be "context overflow", got ${JSON.stringify(limit.reason)}`)

  console.log("hook session.error header x-ratelimit-limit-tokens:8000 -> aborted, claim released, learned-tpm.json written")

  await hooks.dispose?.()
  rmSync(dir, { recursive: true, force: true })
}

// session.error with nested data.responseBody carrying a per-minute quota:
// only the claimed model in a shared b: bucket gets struck (not the bucket
// sibling), cause is "per-minute-quota" (not daily), and the cooldown honours
// the per-minute floor (~120s) rather than the 900s quota base or the stated
// 14.05s.
{
  const { readFileSync, readdirSync, existsSync } = await import("node:fs")
  const dir = mkdtempSync(join(tmpdir(), "agent-pool-per-minute-"))
  const logs = []
  const aborted = []
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    session: {
      abort: async ({ path }) => {
        aborted.push(path.id)
        return { data: true, response: { ok: true }, error: undefined, request: undefined }
      },
    },
  }
  const hooks = await agentPoolHooks(
    { client, serverUrl: undefined, directory: HERE },
    {
      id: "agent-pool-per-minute",
      dir,
      reapMs: 60000,
      probeMs: 0,
      watchMs: 0,
      expiryMs: 0,
      models: {
        slots: [
          { model: "unit/quota-a", weight: 2, bucket: "b:shared" },
          { model: "unit/quota-b", weight: 2, bucket: "b:shared" },
        ],
      },
    },
  )
  const cfg = shippedConfig()
  cfg.provider.unit = { whitelist: [] }
  await hooks.config(cfg)

  const out = { args: { subagent_type: "explore", prompt: "read something" } }
  await hooks["tool.execute.before"]({ tool: "task", sessionID: "parent-per-minute", callID: "per-minute-1" }, out)
  const variant = out.args.subagent_type
  assert(/^explore-\d$/.test(variant), `spawn must route to a variant, got ${variant}`)

  await hooks.event({ event: { type: "session.created", properties: { info: { id: "child-per-minute", parentID: "parent-per-minute" } } } })
  await hooks.event({
    event: {
      type: "session.error",
      properties: {
        sessionID: "child-per-minute",
        error: {
          data: {
            responseBody: "Quota exceeded for metric: generativelanguage.googleapis.com/generate_content_free_tier_input_token_count, limit: 250000, model: gemini-3.1-flash-lite ... Generate content input tokens per minute limit exceeded on Free Tier ... Please retry in 14.05s.",
          },
        },
      },
    },
  })

  assert(aborted.includes("child-per-minute"), `per-minute quota must attempt abort, got ${JSON.stringify(aborted)}; logs: ${logs.join(" | ")}`)

  const claimFile = join(dir, "claims.agent-pool-per-minute.json")
  const claims = existsSync(claimFile) ? readFileSync(claimFile, "utf8") : "{}"
  assert(claims === "{}", `per-minute quota claim must be released, got ${claims}`)

  const limits = readdirSync(dir).filter((f) => f.startsWith("limit."))
  const struck = limits.map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")))
  const struckA = struck.find((r) => r.model === "unit/quota-a")
  const struckB = struck.find((r) => r.model === "unit/quota-b")
  assert(struckA, `claimed model unit/quota-a must be struck, got ${JSON.stringify(struck)}`)
  assert(!struckB, `bucket sibling unit/quota-b must NOT be struck, got ${JSON.stringify(struck)}`)
  assert(struckA.cause === "per-minute-quota", `cause must be per-minute-quota, got ${JSON.stringify(struckA.cause)}`)
  assert(struckA.cause !== "daily-quota", `cause must not be daily-quota`)
  const untilMs = struckA.until - Date.now()
  assert(untilMs > 100000 && untilMs < 140000, `per-minute cooldown must be ~120s (floor), got ${Math.round(untilMs / 1000)}s (${JSON.stringify(struckA)})`)

  console.log("hook session.error nested responseBody per-minute quota -> only claimed model struck, cause per-minute-quota, ~120s cooldown")

  await hooks.dispose?.()
  rmSync(dir, { recursive: true, force: true })
}

// Binding-drift regression: claim on model A (bucket b:a), message.updated reports
// actual model B (bucket b:b), then limit error strikes B and leaves A untouched,
// and warning log includes binding drift with both models.
{
  const { readFileSync, readdirSync, existsSync } = await import("node:fs")
  const dir = mkdtempSync(join(tmpdir(), "agent-pool-binding-drift-"))
  const logs = []
  const aborted = []
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    session: {
      abort: async ({ path }) => {
        aborted.push(path.id)
        return { data: true, response: { ok: true }, error: undefined, request: undefined }
      },
    },
  }
  const hooks = await agentPoolHooks(
    { client, serverUrl: undefined, directory: HERE },
    {
      id: "agent-pool-binding-drift-test",
      dir,
      reapMs: 60000,
      probeMs: 0,
      watchMs: 0,
      expiryMs: 0,
      models: {
        slots: [
          { model: "unit/drift-a", weight: 2, bucket: "b:a" },
          { model: "unit/drift-b", weight: 2, bucket: "b:b" },
        ],
      },
    },
  )
  const cfg = shippedConfig()
  cfg.provider.unit = { whitelist: [] }
  await hooks.config(cfg)

  const out = { args: { subagent_type: "explore", prompt: "read something" } }
  await hooks["tool.execute.before"]({ tool: "task", sessionID: "parent-drift", callID: "drift-1" }, out)
  const variant = out.args.subagent_type
  assert(/^explore-\d$/.test(variant), `spawn must route to a variant, got ${variant}`)

  await hooks.event({ event: { type: "session.created", properties: { info: { id: "child-drift", parentID: "parent-drift" } } } })
  // Emit message.updated reporting actual model B (unit/drift-b)
  await hooks.event({
    event: {
      type: "message.updated",
      properties: {
        info: {
          sessionID: "child-drift",
          role: "assistant",
          providerID: "unit",
          modelID: "drift-b",
        },
      },
    },
  })

  // Trigger limit error
  await hooks.event({
    event: {
      type: "session.error",
      properties: {
        sessionID: "child-drift",
        error: {
          data: {
            message: "Rate limit exceeded: 429 Too Many Requests",
          },
        },
      },
    },
  })

  assert(aborted.includes("child-drift"), `binding drift limit must attempt abort, got ${JSON.stringify(aborted)}; logs: ${logs.join(" | ")}`)

  const limits = readdirSync(dir).filter((f) => f.startsWith("limit."))
  const struck = limits.map((f) => JSON.parse(readFileSync(join(dir, f), "utf8")))
  const struckA = struck.find((r) => r.model === "unit/drift-a")
  const struckB = struck.find((r) => r.model === "unit/drift-b")
  assert(!struckA, `model A (unit/drift-a) must be untouched, got struck: ${JSON.stringify(struckA)}`)
  assert(struckB, `model B (unit/drift-b) must be struck due to binding drift, got ${JSON.stringify(struck)}`)

  const driftLog = logs.find((l) => l.includes("binding drift"))
  assert(driftLog, `must log warning containing "binding drift", logs: ${logs.join(" | ")}`)
  assert(driftLog.includes("unit/drift-a") && driftLog.includes("unit/drift-b"), `binding drift log must mention both A and B, got: ${driftLog}`)

  console.log("hook binding-drift regression -> warning logged, claim updated, model B struck and model A untouched")

  await hooks.dispose?.()
  rmSync(dir, { recursive: true, force: true })
}

console.log("\nALL CHECKS PASSED")

// Refresh status: helper behavior + plugin poll/toast (no desktop notifications).
{
  const cfgDir = mkdtempSync(join(tmpdir(), "agent-pool-refresh-status-"))
  const statusPath = join(cfgDir, "refresh.status.json")

  assert(readRefreshStatus(cfgDir) === undefined, "missing refresh.status.json must be ignored")

  writeFileSync(statusPath, "{not json", "utf8")
  assert(readRefreshStatus(cfgDir) === undefined, "invalid refresh.status.json must be ignored")

  writeFileSync(statusPath, JSON.stringify({ phase: "bogus", at: "2026-01-01T00:00:00Z" }), "utf8")
  assert(readRefreshStatus(cfgDir) === undefined, "unknown phase must be ignored")

  const started = { phase: "started", at: "2026-01-01T00:00:00Z", pid: 123, summary: "starting" }
  writeFileSync(statusPath, JSON.stringify(started), "utf8")
  const readStarted = readRefreshStatus(cfgDir)
  assert(readStarted?.phase === "started", "started status must be read")
  const startedToast = refreshToastForStatus(readStarted)
  assert(startedToast?.title === "LaCode: pool refresh started", `started title wrong: ${startedToast?.title}`)
  assert(
    startedToast?.message === "A background process is refreshing the model pool; it may finish within ~10 minutes.",
    `started body wrong: ${startedToast?.message}`,
  )
  assert(startedToast?.variant === "info", `started variant wrong: ${startedToast?.variant}`)

  const done = { phase: "done", at: "2026-01-01T00:10:00Z", summary: "Pool refreshed (8 slots)." }
  const doneToast = refreshToastForStatus(done)
  assert(doneToast?.title === "LaCode: pool refreshed", `done title wrong: ${doneToast?.title}`)
  assert(doneToast?.message === "Pool refreshed (8 slots).", `done body wrong: ${doneToast?.message}`)
  assert(doneToast?.variant === "success", `done variant wrong: ${doneToast?.variant}`)

  const failed = { phase: "failed", at: "2026-01-01T00:10:00Z", summary: "refresh failed: scorer failed (boom). The previous pool is kept." }
  const failedToast = refreshToastForStatus(failed)
  assert(failedToast?.title === "LaCode: pool refresh failed", `failed title wrong: ${failedToast?.title}`)
  assert((failedToast?.message || "").includes("previous pool is kept"), `failed body wrong: ${failedToast?.message}`)
  assert(failedToast?.variant === "error", `failed variant wrong: ${failedToast?.variant}`)

  const unchanged = { phase: "unchanged", at: "2026-01-01T00:10:00Z", summary: "same" }
  assert(refreshToastForStatus(unchanged) === undefined, "unchanged must suppress toast")

  const line = formatRefreshStatusLine(done, Date.parse("2026-01-01T00:11:00Z"))
  assert(line?.includes("refresh status: done"), `status line missing phase: ${line}`)
  assert(line?.includes("Pool refreshed (8 slots)."), `status line missing summary: ${line}`)

  // Hook-level poll: sees new status, toasts started, suppresses unchanged, dedupes same at.
  const dir = mkdtempSync(join(tmpdir(), "agent-pool-refresh-hooks-"))
  const toasts = []
  const logs = []
  const client = {
    app: { log: async ({ body }) => logs.push(body) },
    tui: {
      showToast: async (args) => {
        toasts.push(args)
        return { data: true }
      },
    },
  }
  const hooks = await agentPoolHooks(
    { client, serverUrl: undefined, directory: HERE },
    {
      id: "agent-pool-refresh-toast-test",
      dir,
      configDir: cfgDir,
      reapMs: 60000,
      probeMs: 0,
      watchMs: 0,
      expiryMs: 0,
      refreshStatusMs: 20,
      models: { slots: [{ model: "unit/a", weight: 1 }] },
    },
  )
  await hooks.config(shippedConfig())

  // initial poll should record existing "started" status but not toast it (startup baseline)
  await new Promise((r) => setTimeout(r, 40))
  assert(toasts.length === 0, `startup should not toast existing status, got ${JSON.stringify(toasts)}`)

  // same at/phase again -> no toast
  writeFileSync(statusPath, JSON.stringify(started), "utf8")
  await new Promise((r) => setTimeout(r, 60))
  assert(toasts.length === 0, `same at/phase must not re-toast, got ${JSON.stringify(toasts)}`)

  // new started status -> toast with exact copy
  writeFileSync(statusPath, JSON.stringify({ phase: "started", at: "2026-01-01T01:00:00Z", summary: "starting" }), "utf8")
  await new Promise((r) => setTimeout(r, 80))
  assert(toasts.length === 1, `expected one started toast, got ${JSON.stringify(toasts)}`)
  assert(toasts[0].body.title === "LaCode: pool refresh started", `bad title: ${toasts[0].body.title}`)
  assert(toasts[0].body.message === "A background process is refreshing the model pool; it may finish within ~10 minutes.", `bad body: ${toasts[0].body.message}`)

  // unchanged -> no toast, but status recorded
  writeFileSync(statusPath, JSON.stringify({ phase: "unchanged", at: "2026-01-01T01:10:00Z", summary: "same" }), "utf8")
  await new Promise((r) => setTimeout(r, 80))
  assert(toasts.length === 1, `unchanged must suppress toast, got ${JSON.stringify(toasts)}`)

  // done -> toast
  writeFileSync(statusPath, JSON.stringify({ phase: "done", at: "2026-01-01T01:20:00Z", summary: "Pool refreshed (8 slots)." }), "utf8")
  await new Promise((r) => setTimeout(r, 80))
  assert(toasts.length === 2, `expected done toast, got ${JSON.stringify(toasts)}`)
  assert(toasts[1].body.title === "LaCode: pool refreshed", `bad done title: ${toasts[1].body.title}`)

  // failed -> toast
  writeFileSync(statusPath, JSON.stringify({ phase: "failed", at: "2026-01-01T01:30:00Z", summary: "refresh failed: boom. The previous pool is kept." }), "utf8")
  await new Promise((r) => setTimeout(r, 80))
  assert(toasts.length === 3, `expected failed toast, got ${JSON.stringify(toasts)}`)
  assert(toasts[2].body.variant === "error", `failed toast must be error variant: ${JSON.stringify(toasts[2])}`)

  const statusOut = await hooks.tool.pool_status.execute({}, {})
  assert(statusOut.output.includes("refresh status: failed"), `pool_status missing refresh status line: ${statusOut.output}`)

  await hooks.dispose?.()

  // Missing TUI must not throw; should log error.
  const noTuiLogs = []
  const noTuiClient = { app: { log: async ({ body }) => noTuiLogs.push(body) } }
  const hooksNoTui = await agentPoolHooks(
    { client: noTuiClient, serverUrl: undefined, directory: HERE },
    {
      id: "agent-pool-refresh-notui",
      dir: mkdtempSync(join(tmpdir(), "agent-pool-refresh-notui-")),
      configDir: cfgDir,
      reapMs: 60000,
      probeMs: 0,
      watchMs: 0,
      expiryMs: 0,
      refreshStatusMs: 20,
      models: { slots: [{ model: "unit/a", weight: 1 }] },
    },
  )
  writeFileSync(statusPath, JSON.stringify({ phase: "started", at: "2026-01-01T02:00:00Z", summary: "starting" }), "utf8")
  await new Promise((r) => setTimeout(r, 80))
  assert(noTuiLogs.some((l) => l.level === "error" && String(l.message).includes("refresh status toast unavailable")), `missing TUI must log error: ${JSON.stringify(noTuiLogs)}`)
  await hooksNoTui.dispose?.()

  rmSync(cfgDir, { recursive: true, force: true })
  rmSync(dir, { recursive: true, force: true })
  console.log("refresh status helpers/poll/toast ok")
}


// E7: chat.message hot-reload of slot model.
{
  const dir = mkdtempSync(join(tmpdir(), "agent-pool-chatmsg-"))
  const logs = []
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    session: { abort: async () => ({}) },
  }
  const hooks = await agentPoolHooks(
    { client, serverUrl: undefined, directory: HERE },
    {
      id: "agent-pool-chatmsg-test",
      dir,
      reapMs: 60000,
      probeMs: 0,
      watchMs: 0,
      expiryMs: 0,
      models: { slots: [{ model: "openrouter/nvidia/example:free", weight: 2 }] },
    },
  )
  const cfg = shippedConfig()
  cfg.provider.openrouter = { whitelist: [] }
  await hooks.config(cfg)

  const input = { sessionID: "s1", agent: "explore-1", model: { providerID: "old", modelID: "old-model" } }
  const output = { message: { model: { providerID: "old", modelID: "old-model" } }, parts: [] }
  await hooks["chat.message"](input, output)
  assert(input.model.providerID === "openrouter", `input provider wrong: ${input.model.providerID}`)
  assert(input.model.modelID === "nvidia/example:free", `input modelID wrong: ${input.model.modelID}`)
  assert(output.message.model.providerID === "openrouter", `output provider wrong: ${output.message.model.providerID}`)
  assert(output.message.model.modelID === "nvidia/example:free", `output modelID wrong: ${output.message.model.modelID}`)
  console.log("chat.message variant hot-reload ok")

  // bare agent untouched
  const input2 = { sessionID: "s2", agent: "explore", model: { providerID: "old", modelID: "old-model" } }
  const output2 = { message: { model: { providerID: "old", modelID: "old-model" } }, parts: [] }
  await hooks["chat.message"](input2, output2)
  assert(input2.model.providerID === "old", "bare agent input must be untouched")
  assert(output2.message.model.providerID === "old", "bare agent output must be untouched")
  console.log("chat.message bare agent untouched ok")

  // malformed/absent model doesn't throw
  const input3 = { sessionID: "s3", agent: "explore-1" }
  const output3 = { message: {}, parts: [] }
  await hooks["chat.message"](input3, output3)
  console.log("chat.message malformed ok")

  // missing output.message
  const input4 = { sessionID: "s4", agent: "explore-1", model: { providerID: "old", modelID: "old-model" } }
  const output4 = { parts: [] }
  await hooks["chat.message"](input4, output4)
  assert(input4.model.providerID === "openrouter", "missing output input must still update")
  console.log("chat.message missing output ok")

  await hooks.dispose?.()
  rmSync(dir, { recursive: true, force: true })
}
