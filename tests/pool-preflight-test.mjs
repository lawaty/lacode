// Route preflight: a slot that refuses a request is skipped BEFORE the spawn.
//
// The contract this pins is the one the caller sees: one `task` call in, one
// working slot out. A refusing candidate costs a one-word probe, not a spawned
// child session, an abort, and a primary-agent turn — and when every candidate
// refuses, the error leads with the nearest cooldown and its remaining seconds.
//
// Run with: node tests/pool-preflight-test.mjs
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { shippedConfig } from "./fixtures/config.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, "..", "src", "plugins", "agent-pool.ts")
const { agentPoolHooks: AgentPool } = await import(PLUGIN)
const pool = await import(join(HERE, "..", "src", "lib", "pool.ts"))
const probe = await import(join(HERE, "..", "src", "lib", "probe.ts"))

let failures = 0
const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL:", msg)
    failures++
  }
}

const made = []
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-preflight-"))
  made.push(dir)
  return dir
}

const refused = () => ({
  error: { name: "APIError", data: { message: "Rate limit exceeded", statusCode: 429, isRetryable: true } },
})
const answered = () => ({ data: { info: {} } })

/**
 * A hook harness with a session client that records every probe.
 *
 * `answers` maps a model id to a response: a function is called per request, a
 * plain object is returned as-is. A model missing from the map answers.
 */
const make = async ({ dir, models, answers, preflightMs, preflightBudgetMs, preflightGraceMs }) => {
  const modelsFile = join(dir, "models.txt")
  writeFileSync(modelsFile, `${models.map((model) => `${model} 1`).join("\n")}\n`)

  const calls = { created: [], prompts: [], aborted: [], deleted: [] }
  let n = 0
  const client = {
    app: { log: async () => {} },
    provider: {
      list: async () => ({
        data: {
          connected: ["opencode"],
          all: [{ id: "opencode", env: [], key: "test-key", options: {}, models: {} }],
        },
      }),
    },
    session: {
      create: async (options) => {
        calls.created.push(options?.body?.title ?? "")
        return { data: { id: `probe-${++n}` } }
      },
      prompt: async (options) => {
        const { providerID, modelID } = options?.body?.model ?? {}
        const model = `${providerID}/${modelID}`
        calls.prompts.push(model)
        const answer = answers[model]
        return typeof answer === "function" ? answer() : (answer ?? answered())
      },
      abort: async (options) => {
        calls.aborted.push(options?.path?.id ?? "")
        return {}
      },
      delete: async (options) => {
        calls.deleted.push(options?.path?.id ?? "")
        return {}
      },
    },
  }

  const opts = { id: `preflight-${process.pid}-${Math.random()}`, dir, modelsFile, probeMs: 0 }
  if (preflightMs !== undefined) opts.preflightMs = preflightMs
  if (preflightBudgetMs !== undefined) opts.preflightBudgetMs = preflightBudgetMs
  if (preflightGraceMs !== undefined) opts.preflightGraceMs = preflightGraceMs
  const hooks = await AgentPool({ client, serverUrl: new URL("http://127.0.0.1:59999") }, opts)
  await hooks.config(shippedConfig())
  return { hooks, calls, opts, state: pool.state(opts), client }
}

const spawn = async (hooks, callID, sessionID = "parent") => {
  const out = { args: { subagent_type: "explore", prompt: "x" } }
  await hooks["tool.execute.before"]({ tool: "task", sessionID, callID }, out)
  return out.args.subagent_type
}

// 1. The first slot refuses; the second answers; ONE task call routes to it.
{
  const { hooks, calls } = await make({
    dir: scratch(),
    models: ["opencode/alpha", "opencode/beta"],
    answers: { "opencode/alpha": refused(), "opencode/beta": answered() },
  })

  const routed = await spawn(hooks, "p1")
  assert(routed === "explore-2", `expected routing to the answering slot 2, got ${routed}`)
  assert(
    calls.prompts.join(",") === "opencode/alpha,opencode/beta",
    `expected one probe per candidate in order, got ${calls.prompts.join(",")}`,
  )
  assert(calls.deleted.length === 2, `both probe sessions must be deleted, got ${calls.deleted.length}`)
  assert(calls.created.length === 2, `preflight must create probe sessions only, got ${calls.created.length}`)

  // A model that answered is trusted for the TTL: the next spawn must not pay a
  // probe again, or the optimisation becomes a per-spawn slowdown.
  const promptsBefore = calls.prompts.length
  const second = await spawn(hooks, "p2")
  assert(second === "explore-2", `the verified slot must keep winning, got ${second}`)
  assert(
    calls.prompts.length === promptsBefore,
    `a verified slot must not be probed again inside the TTL (${promptsBefore} -> ${calls.prompts.length})`,
  )
}

// 2. Every candidate refuses: refuse the spawn with the nearest cooldown, not a
//    dead slot. The caller gets one actionable retry instead of a loop.
{
  const { hooks, calls } = await make({
    dir: scratch(),
    models: ["opencode/alpha", "opencode/beta"],
    answers: { "opencode/alpha": refused(), "opencode/beta": refused() },
  })

  let error
  try {
    await spawn(hooks, "p3")
  } catch (caught) {
    error = caught
  }
  assert(error instanceof Error, "an all-refusing pool must fail the spawn, not route")
  assert(/no slots to route to/i.test(String(error?.message)), `error must name the refusal, got ${error?.message}`)
  assert(/cooling/i.test(String(error?.message)), `error must say the slots are cooling, got ${error?.message}`)
  assert(/nearest is/i.test(String(error?.message)), `error must name the nearest cooldown, got ${error?.message}`)
  assert(/in \d+s/i.test(String(error?.message)), `error must state the remaining seconds, got ${error?.message}`)
  assert(calls.prompts.length === 2, `preflight must have asked both candidates once, got ${calls.prompts.length}`)
}

// 3. preflightMs: 0 restores blind routing and costs no request.
{
  const { hooks, calls } = await make({
    dir: scratch(),
    models: ["opencode/alpha", "opencode/beta"],
    answers: { "opencode/alpha": refused(), "opencode/beta": answered() },
    preflightMs: 0,
  })

  const routed = await spawn(hooks, "p4")
  assert(routed === "explore-1", `disabled preflight must take the first slot, got ${routed}`)
  assert(calls.prompts.length === 0, `disabled preflight must send no probe, got ${calls.prompts.length}`)
}

// 4. A preflight timeout is not a strike: a slow or rate-limited provider that
//    hangs past the short deadline gets one flat window and never escalates.
{
  const dir = scratch()
  const { hooks } = await make({
    dir,
    models: ["opencode/alpha"],
    answers: { "opencode/alpha": () => new Promise(() => {}) },
    preflightMs: 600,
  })

  let error
  try {
    await spawn(hooks, "p5")
  } catch (caught) {
    error = caught
  }
  assert(error instanceof Error, "an all-timing-out pool must fail the spawn")
  const record = JSON.parse(readFileSync(join(dir, "limit.opencode__alpha.json"), "utf8"))
  assert(
    record.reason === "preflight-timeout",
    `a preflight timeout must be a flat preflight-timeout window, got ${record.reason}`,
  )
  assert(record.strikes === 1, `a preflight timeout must not escalate a strike, got ${record.strikes}`)
}

// 5. Budget exhausted with no verified candidate: fail closed instead of
//    handing back an unprobed slot that dies a second later.
{
  const { hooks, calls } = await make({
    dir: scratch(),
    models: ["opencode/alpha", "opencode/beta", "opencode/gamma"],
    answers: {
      "opencode/alpha": () => new Promise(() => {}),
      "opencode/beta": () => new Promise(() => {}),
      "opencode/gamma": answered(),
    },
    preflightMs: 60,
    preflightBudgetMs: 90,
    preflightGraceMs: 0,
  })

  let error
  try {
    await spawn(hooks, "p6")
  } catch (caught) {
    error = caught
  }
  assert(error instanceof Error, "budget-exhausted preflight must fail the spawn closed")
  assert(/no slots to route to/i.test(String(error?.message)), `error must name the refusal, got ${error?.message}`)
  assert(
    calls.prompts.join(",") === "opencode/alpha,opencode/beta",
    `only the probed candidates may be asked, got ${calls.prompts.join(",")}`,
  )
}

// 6. Probe cap: the fourth candidate is never asked and never routed unverified.
{
  const { hooks, calls } = await make({
    dir: scratch(),
    models: ["opencode/alpha", "opencode/beta", "opencode/gamma", "opencode/delta"],
    answers: {
      "opencode/alpha": refused(),
      "opencode/beta": refused(),
      "opencode/gamma": refused(),
      "opencode/delta": answered(),
    },
  })

  let error
  try {
    await spawn(hooks, "p7")
  } catch (caught) {
    error = caught
  }
  assert(error instanceof Error, "probe-cap exhaustion must fail the spawn closed")
  assert(/no slots to route to/i.test(String(error?.message)), `error must name the refusal, got ${error?.message}`)
  assert(
    calls.prompts.join(",") === "opencode/alpha,opencode/beta,opencode/gamma",
    `preflight must stop at the probe cap, got ${calls.prompts.join(",")}`,
  )
}

// 7. A refusal that lands just past the preflight deadline is classified from
//    its error text (daily quota), not misread as a timeout and silently flat.
{
  const dir = scratch()
  const { hooks, calls } = await make({
    dir,
    models: ["opencode/alpha", "opencode/beta"],
    answers: {
      "opencode/alpha": () =>
        new Promise((resolve) =>
          setTimeout(
            () =>
              resolve({
                error: {
                  name: "APIError",
                  data: { message: "Rate limit exceeded: free-models-per-day. Add credits", statusCode: 429 },
                },
              }),
            30,
          ),
        ),
      "opencode/beta": answered(),
    },
    preflightMs: 10,
    preflightGraceMs: 500,
  })

  const routed = await spawn(hooks, "p8")
  assert(routed === "explore-2", `late refusal must bench alpha and route beta, got ${routed}`)
  const record = JSON.parse(readFileSync(join(dir, "limit.opencode__alpha.json"), "utf8"))
  assert(record.reason !== "preflight-timeout", `late refusal must be classified, not a timeout, got ${record.reason}`)
  assert(/quota|limit/i.test(record.reason), `late refusal must record the quota/limit reason, got ${record.reason}`)
}

// 8. A strike clears TTL trust, and re-admission does not grant it back: the
//    next spawn must probe the model again.
{
  const dir = scratch()
  const { hooks, calls, state } = await make({
    dir,
    models: ["opencode/alpha"],
    answers: { "opencode/alpha": answered() },
  })

  const first = await spawn(hooks, "p9")
  assert(first === "explore-1", `first spawn must route to slot 1, got ${first}`)
  assert(calls.prompts.length === 1, `first spawn must probe once, got ${calls.prompts.length}`)

  pool.recordStrike(state, "opencode/alpha", "rate-limited")
  assert(!state.verifiedAt.has("opencode/alpha"), "a recorded strike must clear TTL trust")
  pool.clearCooldowns(state, ["opencode/alpha"])
  assert(!state.verifiedAt.has("opencode/alpha"), "a cooldown re-admission must not grant TTL trust")

  const second = await spawn(hooks, "p10")
  assert(second === "explore-1", `second spawn must route to slot 1, got ${second}`)
  assert(calls.prompts.length === 2, `re-admitted model must be probed again, got ${calls.prompts.length}`)
}

// 9. A background cooldown probe re-admits a model but must not grant route TTL.
{
  const dir = scratch()
  const { hooks, calls, state, client } = await make({
    dir,
    models: ["opencode/alpha"],
    answers: { "opencode/alpha": answered() },
  })

  pool.recordStrike(state, "opencode/alpha", "rate-limited")
  const report = await probe.probeCooling(client, {
    state,
    directory: dir,
    models: ["opencode/alpha"],
    timeoutMs: 100,
  })
  assert(report.cleared.includes("opencode/alpha"), `cooldown probe must re-admit alpha, got ${JSON.stringify(report.cleared)}`)
  assert(!state.verifiedAt.has("opencode/alpha"), "a background re-admission must not grant TTL trust")
  const promptsBefore = calls.prompts.length
  const routed = await spawn(hooks, "p11")
  assert(routed === "explore-1", `spawn after re-admission must route to slot 1, got ${routed}`)
  assert(
    calls.prompts.length === promptsBefore + 1,
    `spawn after a background re-admission must still preflight (${promptsBefore} -> ${calls.prompts.length})`,
  )
}

// 10. While a background probe is in flight, route preflight is skipped but a
//     TTL-verified slot is preferred over an unverified one.
{
  const { hooks, calls, state } = await make({
    dir: scratch(),
    models: ["opencode/alpha", "opencode/beta"],
    answers: { "opencode/beta": answered() },
  })

  state.probing = true
  state.verifiedAt.set("opencode/beta", Date.now())
  let routed
  try {
    routed = await spawn(hooks, "p12")
  } finally {
    state.probing = false
  }
  assert(routed === "explore-2", `verified slot must be preferred while probing, got ${routed}`)
  assert(calls.prompts.length === 0, `no route probe may run while a background probe is in flight, got ${calls.prompts.length}`)
}

// 11. The borrow helper (context autoupdate / timeline) uses the same preflight.
{
  const dir = scratch()
  const { calls, state, client } = await make({
    dir,
    models: ["opencode/alpha", "opencode/beta"],
    answers: { "opencode/alpha": refused(), "opencode/beta": answered() },
  })

  const slot = await probe.pickWorkingSlot(client, {
    state,
    directory: dir,
    snapshot: pool.snapshot(state),
    timeoutMs: 100,
    graceMs: 0,
  })
  assert(slot?.index === 2, `borrow helper must skip the refusing slot and return slot 2, got ${slot?.index}`)
  assert(
    calls.prompts.join(",") === "opencode/alpha,opencode/beta",
    `borrow helper must probe in order, got ${calls.prompts.join(",")}`,
  )
}

// 12. Repeated preflight timeouts stay flat: never a strike escalation.
{
  const dir = scratch()
  const { state, client } = await make({
    dir,
    models: ["opencode/alpha"],
    answers: { "opencode/alpha": () => new Promise(() => {}) },
    preflightMs: 30,
    preflightGraceMs: 0,
  })

  for (let i = 1; i <= 2; i++) {
    await probe.probeFirst(client, {
      state,
      directory: dir,
      models: ["opencode/alpha"],
      timeoutMs: 30,
      graceMs: 0,
      benchFailures: true,
    })
    const record = JSON.parse(readFileSync(join(dir, "limit.opencode__alpha.json"), "utf8"))
    assert(
      record.reason === "preflight-timeout" && record.strikes === 1,
      `timeout #${i} must stay flat preflight-timeout strike 1, got ${record.reason}/${record.strikes}`,
    )
  }
}

// 13. A provider refusal observed on the probe session settles the probe at once
//     with the real classification, instead of burning the deadline as timeout.
{
  const dir = scratch()
  const s = pool.state({ id: `early-feedback-${process.pid}`, dir })
  pool.init(s, () => {})
  const client = {
    session: {
      create: async () => ({ data: { id: "probe-early" } }),
      prompt: async (options) => {
        probe.noteProbeError(options.path.id, "Rate limit exceeded: free-models-per-day")
        return new Promise(() => {})
      },
      abort: async () => ({}),
      delete: async () => ({}),
    },
  }
  const started = Date.now()
  const outcomes = await probe.probeFirst(client, {
    state: s,
    directory: dir,
    models: ["test/limited"],
    timeoutMs: 2000,
    graceMs: 0,
    benchFailures: true,
  })
  const elapsed = Date.now() - started
  assert(elapsed < 1000, `early provider feedback must settle before the deadline, took ${elapsed}ms`)
  assert(outcomes.length === 1 && outcomes[0].ok === false, `expected one failed outcome, got ${JSON.stringify(outcomes)}`)
  assert(outcomes[0].reason === "daily-quota", `the real reason must be classified, got ${outcomes[0].reason}`)
  const record = JSON.parse(readFileSync(join(dir, "limit.test__limited.json"), "utf8"))
  assert(record.reason === "daily-quota", `the cooldown must record the real reason, got ${record.reason}`)
}

for (const dir of made) rmSync(dir, { recursive: true, force: true })

if (failures > 0) {
  console.error(`\n${failures} FAILURE(S)`)
  process.exitCode = 1
} else {
  console.log("\nALL PREFLIGHT CHECKS PASSED")
}
