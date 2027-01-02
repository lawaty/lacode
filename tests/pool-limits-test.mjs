// Limit-awareness tests for the agent-pool plugin: strike recording, cooldown
// routing, stuck-claim recovery, catalog gating, and shared cross-process
// state. Run with: node tests/pool-limits-test.mjs
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { shippedConfig } from "./fixtures/config.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const PRESET = join(HERE, "..", "presets", "free-tier.json")
const PLUGIN = join(HERE, "..", "src", "plugins", "agent-pool.ts")
const cfg = shippedConfig()

// presets/free-tier.json owns the pool's models; the provider/modelID pairs every
// limit event needs are split from it, so swapping a model is not a test edit.
// Slots are also looked up by weight, since the tests care about "a heaviest slot"
// and "a lightest slot", not about which number either happens to be.
const pool = await import(join(HERE, "..", "src", "lib", "pool.ts"))
const { splitModel } = pool
const SLOTS = JSON.parse(readFileSync(join(HERE, "..", "presets", "free-tier.json"), "utf8")).slots.map((s, i) => {
  const { provider, id: modelID } = splitModel(s.model)
  return { model: s.model, provider, modelID, weight: s.weight, index: i + 1 }
})
const SLOT_MODELS = SLOTS.map((s) => s.model)
const variantOf = (slot) => `explore-${slot.index}`
const MAX_WEIGHT = Math.max(...SLOTS.map((s) => s.weight))
const MIN_WEIGHT = Math.min(...SLOTS.map((s) => s.weight))
const heaviest = () => SLOTS.find((s) => s.weight === MAX_WEIGHT)
const lightest = () => SLOTS.find((s) => s.weight === MIN_WEIGHT)
// model ids go into RegExp sources all over this file
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")
// A stated reset and a retry-after header are about the error shape, not about
// any particular model, so these use an id the pool never runs.
const FOREIGN = { provider: "fixture-provider", modelID: "fixture-model" }

const logs = []
let aborted = []
const realFetch = globalThis.fetch
globalThis.fetch = async (url) => {
  const m = /\/session\/([^/]+)\/abort/.exec(String(url))
  if (m) aborted.push(m[1])
  return new Response("true", { status: 200 })
}
const client = {
  app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
  session: {
    abort: async ({ path }) => {
      const res = await fetch(`http://localhost/session/${path.id}/abort`, { method: "POST" })
      const text = (await res.text()).trim()
      return { data: text === "true" ? true : text === "false" ? false : undefined, response: res, error: undefined, request: undefined }
    },
  },
}

const { agentPoolHooks: AgentPool } = await import(PLUGIN)

let failures = 0
const assert = (cond, msg) => {
  if (!cond) {
    console.error("FAIL:", msg)
    failures++
  }
}

const made = []
const scratch = () => {
  const dir = mkdtempSync(join(tmpdir(), "limits-"))
  made.push(dir)
  return dir
}

const mk = async (id, dir) => {
  const hooks = await AgentPool({ client, serverUrl: new URL("http://127.0.0.1:59999") }, { id, dir, modelsFile: PRESET })
  await hooks.config(cfg)
  return {
    hooks,
    spawn: async (callID, requested = "explore", sessionID = "s1") => {
      const out = { args: { subagent_type: requested, prompt: "x" } }
      await hooks["tool.execute.before"]({ tool: "task", sessionID, callID }, out)
      return out.args.subagent_type
    },
    finish: async (callID, sessionID = "s1") => {
      await hooks["tool.execute.after"]({ tool: "task", sessionID, callID, args: {} }, {})
    },
    status: async () => (await hooks.tool.pool_status.execute({}, {})).output,
    limitEvent: async (providerID, modelID, error) =>
      hooks.event({ event: { type: "message.updated", properties: { info: { role: "assistant", providerID, modelID, error } } } }),
  }
}

const rateError = (message, extra = {}) => ({ name: "APIError", data: { message, isRetryable: true, ...extra } })
const dirA = scratch()
const dirB = scratch()

// 1. a rate-limit error message cools the model and routing avoids it
{
  const a = await mk("p1", dirA)
  // Baseline first: an idle pool hands out a heaviest slot. Cool whichever model
  // that spawn actually claimed (read back from the pool, not guessed from the
  // file), so this holds whatever presets/free-tier.json names and in whatever order.
  const baseline = await a.spawn("a1")
  const slot = SLOTS[Number(/-(\d+)$/.exec(baseline)[1]) - 1]
  assert(slot?.weight === MAX_WEIGHT, `baseline must route to a heaviest slot, got ${baseline}`)
  await a.limitEvent(slot.provider, slot.modelID, rateError("Rate limit exceeded. Please try again later."))
  const after = []
  for (let i = 0; i < 6; i++) after.push(await a.spawn(`a${i + 2}`))
  assert(!after.includes(baseline), `cooled heaviest slot must be skipped, got ${after.join(",")}`)
  // a cooled slot leaves the candidate set entirely, so the very next spawn must land
  // on the heaviest slot that is left. Checking every pick would be wrong: once the
  // remaining ceilings fill, the overflow reaches the light slots by design.
  const remaining = SLOTS.filter((s) => s.model !== slot.model)
  const topRemaining = Math.max(...remaining.map((s) => s.weight))
  const first = SLOTS[Number(/-(\d+)$/.exec(after[0])[1]) - 1]
  assert(
    first.weight === topRemaining,
    `the first spawn after a cooldown must go to a heaviest remaining slot (weight ${topRemaining}), got ${after[0]} (weight ${first.weight})`,
  )
  assert(/COOLING/.test(await a.status()), "status must flag the cooling model")
  assert(new RegExp(`cooling: ${escape(slot.model)}\\b`).test(await a.status()), "status must name the cooling model")
}

// 2. unrelated errors must NOT cool anything
{
  const b = await mk("p2", dirB)
  await b.limitEvent(heaviest().provider, heaviest().modelID, rateError("connection reset by peer"))
  await b.limitEvent(heaviest().provider, heaviest().modelID, { name: "UnknownError", data: { message: "tool call malformed" } })
  assert(!/COOLING/.test(await b.status()), "non-limit errors must not trigger a cooldown")
}

// 3. a stated reset time wins over the exponential guess
{
  const c = await mk("p3", scratch())
  await c.limitEvent(FOREIGN.provider, FOREIGN.modelID, rateError("5-hour usage limit reached. Resets in 35min."))
  const status = await c.status()
  const seconds = Number(new RegExp(`${FOREIGN.modelID} for (\\d+)s`).exec(status)?.[1])
  assert(seconds > 2000 && seconds <= 2100, `stated 35min cooldown should be honoured, got ${seconds}s`)
}

// 3b. a stated window is BOUNDED -- an absurd one is discarded, not obeyed.
//
// The failure this pins is real: an `account_rate_limit` carrying "retry in
// 329917s" (~3.8 days) was honoured verbatim and benched a slot for 91.6 hours,
// long past the window it was waiting for. A stated reset is text parsed out of
// an upstream error, so it is trusted up to a ceiling and no further.
{
  assert(pool.statedCooldown("retry in 329917s") === undefined, "an absurd stated window must be discarded, not honoured")
  assert(pool.statedCooldown("Resets in 35min.") === 35 * 60 * 1000, "an ordinary stated window must still be honoured")
  assert(pool.statedCooldown("Resets in 2hr 17min") === (2 * 60 + 17) * 60 * 1000, "an hours+minutes stated window must still be honoured")
  assert(pool.statedCooldown("retry in 90s") === 90 * 1000, "a seconds stated window must still be honoured")
  assert(
    pool.statedCooldown("Rate limit exceeded. Please retry in 21.135242164s.") === Math.round(21.135242164 * 1000),
    "a fractional-seconds retry window must be honoured",
  )
  assert(
    pool.statedCooldown("Please retry in 1h27m32.036s.") === (60 * 60 + 27 * 60 + 32) * 1000 + 36,
    "a compound hours+minutes+seconds retry window must be parsed completely",
  )
  assert(pool.statedCooldown("no window here") === undefined, "text with no stated window must stay undefined")
  assert(pool.statedCooldown("retry in 30s then 500m later") === 30 * 1000, "numbers after unrelated text must not be summed")
  assert(pool.statedCooldown("retry in 30s 20m") === 30 * 1000, "only a descending h->m->s run is one window")
  assert(pool.statedCooldown("retry in 30m 1h") === 30 * 60 * 1000, "an ascending unit stops the run")
  assert(pool.statedCooldown("retry in 1h 30s") === (60 * 60 + 30) * 1000, "descending units may skip minutes")
  assert(pool.statedCooldown("retry in 1h 5m (request 999s)") === (60 + 5) * 60 * 1000, "contiguous run stops before trailing noise")

  // 3c. quota-exhausted windows are honoured up to the 24h quota cap, while a
  // generic rate-limit window still hits the 6h generic cap.
  assert(pool.statedCooldown("5-hour usage limit reached. Resets in 12h.", pool.MAX_QUOTA_COOLDOWN_MS) === 12 * 60 * 60 * 1000, "a 12h quota window must be honoured with an explicit quota cap")
  assert(pool.statedCooldown("5-hour usage limit reached. Resets in 12h.") === 12 * 60 * 60 * 1000, "a 12h quota/usage-limit text must be honoured even without an explicit cap")
  assert(pool.statedCooldown("5-hour usage limit reached. Resets in 5h.") === 5 * 60 * 60 * 1000, "a 5h quota window must still be honoured")
  assert(pool.statedCooldown("rate limit exceeded. Resets in 12h.") === 12 * 60 * 60 * 1000, "a stated 12h rate-limit window must be honoured within the 24h limit")
  assert(pool.statedCooldown("rate limit exceeded. Resets in 12h.", 6 * 60 * 60 * 1000) === undefined, "a generic 12h rate-limit with an explicit 6h cap must be discarded")

  const c = await mk("p3b", scratch())
  await c.limitEvent(FOREIGN.provider, FOREIGN.modelID, rateError("account_rate_limit: retry in 329917s"))
  const seconds = Number(new RegExp(`${FOREIGN.modelID} for (\\d+)s`).exec(await c.status())?.[1])
  assert(
    seconds > 0 && seconds <= 6 * 3600,
    `an absurd stated reset must not bench the model for days, got ${seconds}s`,
  )
}

// 4. retry-after response header is honoured
{
  const d = await mk("p4", scratch())
  await d.limitEvent(FOREIGN.provider, FOREIGN.modelID, rateError("too many requests", { responseHeaders: { "retry-after": "120" } }))
  const seconds = Number(new RegExp(`${FOREIGN.modelID} for (\\d+)s`).exec(await d.status())?.[1])
  assert(seconds > 110 && seconds <= 120, `retry-after should set a 120s cooldown, got ${seconds}s`)
}

// 5. repeated strikes back off exponentially, and decay after STRIKE_DECAY_MS
{
  const e = await mk("p5", scratch())
  const err = rateError("Rate limit exceeded")
  const slot = heaviest()
  await e.limitEvent(slot.provider, slot.modelID, err)
  const first = Number(new RegExp(`${slot.modelID} for (\\d+)s`).exec(await e.status())?.[1])
  await e.limitEvent(slot.provider, slot.modelID, err)
  const second = Number(new RegExp(`${slot.modelID} for (\\d+)s`).exec(await e.status())?.[1])
  assert(second === first * 2, `second strike should double the cooldown (${first}s -> ${second}s)`)
  assert(/strike 2/.test(await e.status()), "status should show the strike count")
}

// 6. a hung claim is released and its model cooled, so the slot comes back
{
  const dir = scratch()
  const f = await mk("p6", dir)
  const hung = await f.spawn("f1") // the slot that will hang
  await f.hooks.event({ event: { type: "session.created", properties: { info: { id: "child-x", parentID: "s1" } } } })
  const realNow = Date.now
  Date.now = () => realNow() + 9 * 60 * 1000
  const next = await f.spawn("f2")
  Date.now = realNow
  assert(next !== hung, `a hung claim must free its slot and cool the model, got ${next}`)
  assert(/hang/.test(await f.status()), "status should attribute the recovery to a hang")
}

// 7. cooldowns are shared across processes through the claim dir
{
  const g = await mk("writer", dirA)
  const h = await mk("reader", dirA)
  const slot = heaviest()
  await g.limitEvent(slot.provider, slot.modelID, rateError("Rate limit exceeded"))
  assert(/COOLING/.test(await h.status()), "a peer process must observe a cooldown written by another")
  const picks = []
  for (let i = 0; i < 4; i++) picks.push(await h.spawn(`h${i}`))
  assert(!picks.includes(variantOf(slot)), `peer must avoid the cooled model, got ${picks.join(",")}`)
}

// 8. a lapsed cooldown stops cooling the model, but its STRIKE MEMORY survives
//    the decay window so the NEXT failure escalates instead of restarting at
//    strike 1. A fully decayed record is pruned.
{
  const dir = scratch()
  const i = await mk("p8", dir)
  await i.limitEvent(heaviest().provider, heaviest().modelID, rateError("Rate limit exceeded"))
  assert(readdirSync(dir).some((f) => f.startsWith("limit.")), "a cooldown file should be written")
  const hasLimit = () => readdirSync(dir).some((f) => f.startsWith("limit."))
  const advance = (ms) => {
    const real = Date.now
    Date.now = () => real() + ms
    return () => { Date.now = real }
  }

  // Lapsed but inside the 30-minute decay window: no longer cooling, record kept.
  let restore = advance(16 * 60 * 1000)
  const afterLapse = await i.status()
  restore()
  assert(!/COOLING/.test(afterLapse), "a lapsed cooldown must stop cooling its model")
  assert(hasLimit(), "a lapsed-but-recent cooldown must be KEPT as strike memory")

  // Fully decayed: now it is pruned.
  restore = advance(31 * 60 * 1000)
  await i.status()
  restore()
  assert(!hasLimit(), "a fully decayed strike record should be pruned on read")
}

// 9. when every model is cooling, routing refuses explicitly instead of handing
//    out a dead slot and pretending it routed.
{
  const j = await mk("p9", scratch())
  for (const { provider, modelID } of SLOTS)
    await j.limitEvent(provider, modelID, rateError("Rate limit exceeded"))
  let error
  try {
    await j.spawn("j1")
  } catch (caught) {
    error = caught
  }
  assert(error instanceof Error, "an all-cooling pool must fail the spawn, not route")
  assert(/no slots to route to/i.test(String(error?.message)), `error must name the refusal, got ${String(error?.message)}`)
  assert(/cooling/i.test(String(error?.message)), `error must name a cooling reason, got ${String(error?.message)}`)
}

// 10. catalog status gates retired models: a non-active/non-unknown status removes a
//     slot from routing, and pool_status surfaces the gate. The plugin's state is the
//     process-wide singleton keyed by id + dir + modelsFile, so seeding its catalog is
//     exactly what an /api/model answer would have done.
{
  const dir = scratch()
  const k = await mk("p10", dir)
  // the lightest slots are still listed whatever their status
  for (const slot of SLOTS.filter((s) => s.weight === MIN_WEIGHT)) {
    assert(new RegExp(`slot ${slot.index}\\b`).test(await k.status()), `lightest slot ${slot.index} must be listed in status`)
  }
  assert(existsSync(PLUGIN), "plugin file must exist")

  const target = heaviest()
  const state = pool.state({ id: "p10", dir, modelsFile: PRESET })
  state.catalog.set(target.model, "deprecated")
  const status = await k.status()
  assert(/catalog:deprecated/.test(status), `status must surface a retired model, got:\n${status}`)
  assert(new RegExp(`slot ${target.index}\\b`).test(status), `the retired slot must still be listed, got:\n${status}`)
  // routing skips the retired heaviest slot and lands on the heaviest remaining one
  const pick = await k.spawn("c1")
  const picked = SLOTS[Number(/-(\d+)$/.exec(pick)[1]) - 1]
  assert(picked.model !== target.model, `routing must skip a retired slot, got ${pick}`)
  const remaining = SLOTS.filter((s) => s.model !== target.model)
  const topRemaining = Math.max(...remaining.map((s) => s.weight))
  assert(picked.weight === topRemaining, `the next spawn must take the heaviest remaining slot (weight ${topRemaining}), got ${pick}`)
}

// 11. a transient upstream outage ("Endpoint is unavailable") starts short but
//     ESCALATES on repeated hits inside the decay window, and counts toward
//     quarantine like any other failure (it keeps a 60s first window).
{
  const l = await mk("p11", scratch())
  const slot = heaviest()
  const err = rateError("Upstream request failed: Endpoint is unavailable.")
  const cooldown = async () => Number(new RegExp(`${escape(slot.modelID)} for (\\d+)s`).exec(await l.status())?.[1])
  await l.limitEvent(slot.provider, slot.modelID, err)
  const first = await cooldown()
  await l.limitEvent(slot.provider, slot.modelID, err)
  const second = await cooldown()
  assert(/COOLING/.test(await l.status()), "an unavailable upstream must cool its model")
  assert(new RegExp(`cooling: ${escape(slot.model)}\\b`).test(await l.status()), "status must name the cooled model")
  assert(/endpoint-unavailable/i.test(await l.status()), `the reason must name the outage, got: ${await l.status()}`)
  assert(first <= 90, `the outage cooldown must stay short, got ${first}s`)
  assert(second > first, `a repeated outage must escalate (got ${first}s then ${second}s)`)
  assert(second <= 240, `the second outage window must follow the doubling curve, got ${second}s`)
}

// 12. a quota/limit failure is cooled on a LONG window (not the 60s rate-limit
//     guess), and a repeat failure ESCALATES instead of restarting at strike 1
//     because the strike survives the first cooldown lapsing.
{
  const m = await mk("p12", scratch())
  const slot = heaviest()
  const line = async () => {
    const text = await m.status()
    return {
      secs: Number(new RegExp(`${escape(slot.modelID)} for (\\d+)s`).exec(text)?.[1]),
      strike: Number(/strike (\d+)/.exec(text)?.[1]),
    }
  }
  await m.limitEvent(slot.provider, slot.modelID, rateError("You exceeded your current quota for this model"))
  const first = await line()
  assert(first.secs >= 15 * 60, `a quota strike must cool for at least 15m, got ${first.secs}s`)
  assert(first.strike === 1, `the first quota failure is strike 1, got ${first.strike}`)

  const restore = (() => {
    const real = Date.now
    Date.now = () => real() + (first.secs + 5) * 1000
    return () => { Date.now = real }
  })()
  await m.limitEvent(slot.provider, slot.modelID, rateError("You exceeded your current quota for this model"))
  restore()
  const second = await line()
  assert(second.strike === 2, `a repeat quota failure must escalate to strike 2, got ${second.strike}`)
  assert(second.secs > first.secs, `the escalated cooldown must be longer (got ${first.secs}s then ${second.secs}s)`)
}

// 13. dispose() releases this process's claims from the shared file, so a dead
//     process never keeps a slot looking busy for its peers.
{
  const dir = scratch()
  const n = await mk("p13", dir)
  await n.spawn("n1")
  const file = join(dir, "claims.p13.json")
  assert(readFileSync(file, "utf8") !== "{}", "a spawn must publish a claim")
  await n.hooks.dispose()
  assert(readFileSync(file, "utf8") === "{}", `dispose must release the claims, got ${readFileSync(file, "utf8")}`)
}

// 14. a claim file left behind by a DEAD process is reclaimed at once, rather
//     than counting as load until the age-based window lapses.
{
  const dir = scratch()
  const ghost = join(dir, "claims.2147483646.json")
  writeFileSync(ghost, JSON.stringify({
    "ghost:call": { v: "explore", k: 1, m: SLOT_MODELS[0], t: Date.now(), s: "ghost", g: "ghost" },
  }))
  const o = await mk("p14", dir)
  const status = await o.status()
  assert(!/2147483646/.test(status), `a dead process's claims must not be listed, got:\n${status}`)
  assert(!existsSync(ghost), "a dead process's claim file must be reclaimed")
}

// 15. reaping a stuck claim must NOT re-strike a model that is already cooling.
//     A usage limit HANGS, so the model that wedged the task is usually the one
//     already benched; re-striking it relabelled the reason as "hang" and
//     inflated the strike count.
{
  const r = await mk("p15", scratch())
  const slot = heaviest()
  await r.spawn("r1")
  await r.limitEvent(slot.provider, slot.modelID, rateError("You exceeded your current quota"))
  const before = Number(/strike (\d+)/.exec(await r.status())?.[1])

  const real = Date.now
  Date.now = () => real() + 6 * 60 * 1000
  await r.spawn("r2") // triggers a reaper sweep on the now-aged claim
  const after = await r.status()
  Date.now = real
  assert(new RegExp(`${escape(slot.modelID)} for (\\d+)s`).test(after), "the model must stay cooled across the reap")
  assert(!/\(hang/.test(after), `an already-cooling model must not be relabelled as a hang, got: ${after}`)
  assert(Number(/strike (\d+)/.exec(after)?.[1]) === before, "reaping must not inflate the strike count")
}

// 16. a usage-limit error on a claim's OWN session aborts that session at once,
//     so the pool fails over in seconds instead of leaving the task to hang until
//     the ~5-minute reaper. The claim is freed, so the slot is reusable immediately.
{
  const dir = scratch()
  const q = await mk("p16", dir)
  const baseline = await q.spawn("q1")
  const slot = SLOTS[Number(/-(\d+)$/.exec(baseline)[1]) - 1]
  // Bind the subagent session opencode creates for the task to the claim.
  await q.hooks.event({ event: { type: "session.created", properties: { info: { id: "child-q", parentID: "s1" } } } })
  const before = aborted.length
  await q.hooks.event({
    event: {
      type: "message.updated",
      properties: {
        info: { role: "assistant", sessionID: "child-q", providerID: slot.provider, modelID: slot.modelID, error: rateError("Rate limit exceeded") },
      },
    },
  })
  assert(
    aborted.length === before + 1 && aborted.at(-1) === "child-q",
    `a limit on a claimed session must abort it at once, got ${JSON.stringify(aborted.slice(before))}`,
  )
  assert(readFileSync(join(dir, "claims.p16.json"), "utf8") === "{}", "the claim must be released so its slot is free again")
  assert(logs.some((l) => l.includes("fail over now")), `the failover must be logged, got ${logs.slice(-3).join(" | ")}`)
}

// 17. the abort is scoped to the claim that owns the erroring session: a limit on
//     an unrelated session must not kill an in-flight task.
{
  const dir = scratch()
  const z = await mk("p17", dir)
  const baseline = await z.spawn("z1")
  const slot = SLOTS[Number(/-(\d+)$/.exec(baseline)[1]) - 1]
  await z.hooks.event({ event: { type: "session.created", properties: { info: { id: "child-z", parentID: "s1" } } } })
  const before = aborted.length
  await z.hooks.event({
    event: {
      type: "message.updated",
      properties: {
        info: { role: "assistant", sessionID: "some-other-session", providerID: slot.provider, modelID: slot.modelID, error: rateError("Rate limit exceeded") },
      },
    },
  })
  assert(aborted.length === before, `an unrelated session's limit must not abort a claim, got ${JSON.stringify(aborted.slice(before))}`)
  assert(readFileSync(join(dir, "claims.p17.json"), "utf8") !== "{}", "the unrelated error must leave the claim in flight")
}

// 18b. when abort returns HTTP 401, the claim must be held for retry (not released),
//     the abort must be attempted, the model must still cool, and logs must say "held for retry"
{
  const dir = scratch()
  const q2 = await mk("p18b", dir)
  const baseline = await q2.spawn("q1")
  const slot = SLOTS[Number(/-(\d+)$/.exec(baseline)[1]) - 1]
  await q2.hooks.event({ event: { type: "session.created", properties: { info: { id: "child-q2", parentID: "s1" } } } })
  const before = aborted.length
  const realFetch401 = globalThis.fetch
  globalThis.fetch = async (url) => {
    const m = /\/session\/([^/]+)\/abort/.exec(String(url))
    if (m) aborted.push(m[1])
    return new Response("unauthorized", { status: 401 })
  }
  await q2.hooks.event({
    event: {
      type: "message.updated",
      properties: {
        info: { role: "assistant", sessionID: "child-q2", providerID: slot.provider, modelID: slot.modelID, error: rateError("Rate limit exceeded") },
      },
    },
  })
  globalThis.fetch = realFetch401
  assert(
    aborted.length === before + 1 && aborted.at(-1) === "child-q2",
    `a limit on a claimed session must attempt the abort even if it fails, got ${JSON.stringify(aborted.slice(before))}`,
  )
  assert(readFileSync(join(dir, "claims.p18b.json"), "utf8") !== "{}", "the claim must be held for retry when abort fails")
  assert(logs.some((l) => l.includes("held for retry")), `must log held for retry, got ${logs.slice(-5).join(" | ")}`)
  assert(/COOLING/.test(await q2.status()), "the model must still cool on limit")
}

// 18. the limit MATCHER and the limit NAMES must agree. isLimitText() decides
//     what counts as a limit, and limitReason() names it; a text the matcher
//     excludes on purpose must get no reason at all, or a cooldown file and a
//     log line would call a limit something the pool has decided is not one.
//     "context limit reached" is a prompt that is too long, not a provider
//     that has run out of allowance.
{
  const cases = [
    ["limit reached", true],
    ["daily limit reached", true],
    ["usage limit exceeded", true],
    ["context limit reached", false],
  ]
  for (const [text, isLimit] of cases) {
    assert(pool.isLimitText(text) === isLimit, `"${text}" must ${isLimit ? "" : "not "}be a limit`)
    assert(
      (pool.limitReason(text) !== undefined) === isLimit,
      `"${text}" must ${isLimit ? "" : "not "}be given a limit reason, got ${pool.limitReason(text)}`,
    )
  }
  // And the names themselves are stable: a cooldown file spells the fault
  // the way it always has. A daily quota is named as such (calendar reset),
  // not as a generic limit-reached.
  assert(pool.limitReason("limit reached") === "limit-reached", `got ${pool.limitReason("limit reached")}`)
  assert(pool.limitReason("daily limit reached") === "daily-quota", `got ${pool.limitReason("daily limit reached")}`)
  assert(pool.limitReason("usage limit exceeded") === "usage-limit", `got ${pool.limitReason("usage limit exceeded")}`)
  assert(pool.limitReason("context limit reached") === undefined, `got ${pool.limitReason("context limit reached")}`)
}

// 19. auth failures observed via event hooks bench the model with AUTH_FAILURE_REASON
//     and the long AUTH_FAILURE_COOLDOWN_MS window (real runtime path).
{
  const dir = scratch()
  const p = await mk("p19", dir)
  const baseline = await p.spawn("p19a")
  const slot = SLOTS[Number(/-(\d+)$/.exec(baseline)[1]) - 1]
  // Bind a child session so the event hooks can resolve the claimed model if needed.
  await p.hooks.event({ event: { type: "session.created", properties: { info: { id: "child-p19", parentID: "s1" } } } })
  await p.hooks.event({
    event: {
      type: "message.updated",
      properties: {
        info: {
          role: "assistant",
          providerID: slot.provider,
          modelID: slot.modelID,
          sessionID: "child-p19",
          error: { name: "ProviderError", data: { statusCode: 401, message: "Invalid API Token" } },
        },
      },
    },
  })
  const state = pool.state({ id: "p19", dir, modelsFile: PRESET })
  const limits = pool.readLimits(state)
  const entry = limits.get(slot.model)
  assert(entry !== undefined, "auth failure must create a limit entry")
  assert(entry.reason === pool.AUTH_FAILURE_REASON, `auth failure must use AUTH_FAILURE_REASON, got ${entry.reason}`)
  assert(
    entry.until > Date.now() + 5 * 60 * 60 * 1000,
    `auth failure must bench for the long window (~6h), got until=${entry.until}, now=${Date.now()}`,
  )
  // Also assert via session.error for a second model
  const dir2 = scratch()
  const p2 = await mk("p19b", dir2)
  const baseline2 = await p2.spawn("p19b1")
  const slot2 = SLOTS[Number(/-(\d+)$/.exec(baseline2)[1]) - 1]
  await p2.hooks.event({ event: { type: "session.created", properties: { info: { id: "child-p19b", parentID: "s1" } } } })
  await p2.hooks.event({
    event: {
      type: "session.error",
      properties: {
        sessionID: "child-p19b",
        error: { data: { statusCode: 403, message: "Forbidden" } },
      },
    },
  })
  const state2 = pool.state({ id: "p19b", dir: dir2, modelsFile: PRESET })
  const limits2 = pool.readLimits(state2)
  const entry2 = limits2.get(slot2.model)
  assert(entry2 !== undefined, "auth failure via session.error must create a limit entry")
  assert(entry2.reason === pool.AUTH_FAILURE_REASON, `auth failure via session.error must use AUTH_FAILURE_REASON, got ${entry2.reason}`)
  assert(
    entry2.until > Date.now() + 5 * 60 * 60 * 1000,
    `auth failure via session.error must bench for the long window (~6h), got until=${entry2.until}, now=${Date.now()}`,
  )
}

// 20. context overflow is classified separately from quota/rate limits.
//     isContextOverflowText() matches prompt/context-too-large errors so the retry
//     can land on a larger slot with a short, non-strike cooldown; isLimitText()
//     must stay false for these so they are never treated as quota/rate-limit strikes.
{
  const overflows = [
    "Input too long: 275934 input tokens, limit is 202752 for this model",
    "Your request resulted in more tokens than this model's maximum context length allows. Please reduce the length of the messages or run compaction.",
    '{"type":"invalid_request_error","message":"context_length_exceeded"}',
    "prompt is too long: 210000 tokens > 128000 maximum",
    "This model's maximum context length is 8192 tokens.",
  ]
  const notOverflows = [
    "Tokens per minute limit exceeded - too many tokens processed.",
    "rate limit reached",
    "usage limit exceeded",
    "429 Too Many Requests",
    "Insufficient credits. This account never purchased credits.",
  ]
  for (const text of overflows) {
    assert(pool.isContextOverflowText(text) === true, `must detect context overflow: ${text}`)
  }
  for (const text of notOverflows) {
    assert(pool.isContextOverflowText(text) === false, `must NOT detect context overflow: ${text}`)
  }
  assert(
    pool.isLimitText("Your request resulted in more tokens than this model's maximum context length allows.") === false,
    "context overflow must not be classified as a quota/rate limit",
  )
}

// 21. request-too-large / per-request budget rejections are classified separately:
//     they are neither context overflow nor quota/rate limits, and carry a stated
//     token limit the router can compare to MIN_SLOT_CONTEXT.
{
  const groq =
    "Request too large for model `openai/gpt-oss-120b` in organization `org_...` service tier `on_demand` on tokens per minute (TPM): Limit 8000, Requested 9584, please reduce your message size and try again."
  assert(pool.isRequestTooLargeText(groq) === true, "must detect the exact Groq request-too-large error")
  assert(
    pool.isRequestTooLargeText("Request too large for model x on tokens per minute (TPM): Limit 8000, Requested 9584") === true,
    "must detect a short TPM request-too-large error",
  )
  assert(
    pool.isRequestTooLargeText("Tokens per minute limit exceeded - too many tokens processed.") === false,
    "TPM rate-limit exceeded must stay a rate limit, not request-too-large",
  )
  assert(pool.isRequestTooLargeText("rate limit reached") === false, "rate limit reached is not request-too-large")
  assert(pool.isRequestTooLargeText("429 Too Many Requests") === false, "429 is not request-too-large")
  assert(pool.parseStatedTokenLimit(groq) === 8000, `Groq stated limit must parse to 8000, got ${pool.parseStatedTokenLimit(groq)}`)
  assert(
    pool.parseStatedTokenLimit("Input too long: 275934 input tokens, limit is 202752 for this model") === 202752,
    `context-limit form must parse to 202752, got ${pool.parseStatedTokenLimit("Input too long: 275934 input tokens, limit is 202752 for this model")}`,
  )
  assert(pool.parseStatedTokenLimit("something with no numbers") === undefined, "text with no limit must parse as undefined")
  assert(pool.isLimitText(groq) === false, "Groq request-too-large must not be classified as a quota/rate limit")
}

// 22. a non-retryable unsupported-parameter 400 is its own class, so the plugin
//     can bench the model instead of filing a generic error the pool re-routes
//     to. The matcher must stay narrow: a bare "invalid request" may be our own
//     payload and would fail on every model, so it must not match.
{
  const unsupported = [
    "unsupported field `foo`",
    "invalid value for `temperature`",
    "response_format is not supported by this model",
  ]
  const generic = [
    "invalid request",
    "400 Bad Request",
    "invalid_request_error",
    "context_length_exceeded",
    "rate limit reached",
    "model not found",
  ]
  for (const text of unsupported) {
    assert(pool.isUnsupportedParameterText(text) === true, `must detect unsupported parameter: ${text}`)
  }
  for (const text of generic) {
    assert(pool.isUnsupportedParameterText(text) === false, `must NOT detect unsupported parameter: ${text}`)
  }
  assert(pool.INVALID_REQUEST_REASON === "invalid-request", "invalid-request reason must be stable")
  assert(
    pool.INVALID_REQUEST_COOLDOWN_MS === pool.MODEL_MISSING_COOLDOWN_MS,
    "an invalid-request bench must use the same long re-probe window as model-missing",
  )
}

// 22b. model-missing detection must recognize plan-gated provider errors,
//      while still not misclassifying plain transient unavailability.
{
  const cloudflare = `Forbidden: {"errors":[{"message":"AiError: Model @cf/deepseek-ai/deepseek-v4.1-flash-1017 is not available on the Workers Free plan: ..."}],...}`
  assert(pool.isModelMissingText(cloudflare) === true, "must detect exact Cloudflare plan-gated model error")
  assert(
    pool.isModelMissingText("Model foo is not available on the Workers Free plan ... code 5035") === true,
    "must detect plan-gated model error with code 5035",
  )
  assert(pool.isModelMissingText("service unavailable") === false, "plain service unavailable must not be model-missing")
  assert(pool.isModelMissingText("model temporarily overloaded") === false, "temporarily overloaded must not be model-missing")
}

// 23. the `reasoning_display` 400 is an UPSTREAM FLAKE, not a capability
//     mismatch: measured against the live gateway the same request succeeds on
//     retry and no client field changes the rate. It must take the short flat
//     cooling path, so it never benches the model for six hours.
{
  const flaky = [
    "Upstream request failed: [invalid_request_error] `summary` is not a supported value for `reasoning_display`.",
    "unsupported parameter: reasoning_display",
  ]
  for (const text of flaky) {
    assert(pool.isTransientUpstreamText(text) === true, `must classify as transient upstream: ${text}`)
    // The generic matcher still matches it; the plugin excludes it explicitly
    // via isTransientUpstreamText, which is why both predicates are asserted.
    assert(pool.isUnsupportedParameterText(text) === true, `still matches the unsupported matcher: ${text}`)
  }
  // Infrastructure/transient faults (5xx, DNS, socket, streaming failures) are
  // also transient upstream issues, unlike deterministic capability faults such
  // as "Type validation failed", which must remain benched.
  assert(pool.isTransientUpstreamText("Streaming response failed: [internal_server_error] Internal server error") === true, "streaming/internal server error must be treated as transient upstream")
  assert(pool.isTransientUpstreamText("getaddrinfo EAI_AGAIN api.example.com") === true, "DNS resolution failure must be treated as transient upstream")
  assert(pool.isTransientUpstreamText("ECONNRESET") === true, "socket reset must be treated as transient upstream")
  assert(pool.isTransientUpstreamText("Type validation failed") === false, "a deterministic capability fault must stay benched, not treated as transient upstream")
  assert(pool.isTransientUpstreamText("invalid value for `temperature`") === false, "a real capability mismatch is not transient")
  assert(pool.isTransientUpstreamText("rate limit reached") === false, "a limit is not the flaky upstream fault")
  assert(pool.TRANSIENT_UPSTREAM_REASON === "upstream-transient", "transient reason must be stable")
  assert(
    pool.TRANSIENT_UPSTREAM_COOLDOWN_MS === 60_000,
    "the flaky upstream must cool for one short minute, never the six-hour capability cap",
  )
}

// 24. daily provider quotas are recognized and cooled until the next UTC reset,
//     not on the 15m/6h backoff curve. Regression: generic limits unchanged.
{
  const daily = "used the 10,000 neurons daily limit"
  assert(pool.isLimitText(daily) === true, "daily neurons limit must be recognized as limit")
  assert(pool.isDailyQuotaText(daily) === true, "daily neurons limit must be recognized as daily")
  assert(pool.isDailyQuotaReason(daily) === true, "daily neurons limit reason text must be daily")
  assert(pool.limitReason(daily) === "daily-quota", "daily limit reason name must be stable")
  assert(pool.isQuotaReason(daily) === true, "daily quota must count as quota for broad backoff heuristic")
  assert(pool.strikeCause(daily) === "daily-quota", "daily quota cause must be daily-quota")

  // conservative: generic limit wording is NOT daily
  assert(pool.isDailyQuotaText("rate limit exceeded") === false, "generic rate limit is not daily")
  assert(pool.isDailyQuotaText("too many requests") === false, "generic 429 text is not daily")
  assert(pool.isDailyQuotaText("usage limit reached") === false, "generic usage limit reached is not daily without daily marker")
  assert(pool.limitReason("rate limit exceeded") === "rate-limit", "generic rate limit reason unchanged")

  const now = Date.UTC(2026, 5, 8, 12, 30, 0) // 2026-06-08T12:30:00Z
  const expected = Date.UTC(2026, 5, 9, 0, 5, 0) // next UTC midnight + 5m skew
  assert(pool.nextDailyReset("", now) === expected, `nextDailyReset must return next UTC midnight+5m, got ${new Date(pool.nextDailyReset("", now)).toISOString()}`)
  assert(pool.nextDailyReset("reset at 00:00 UTC", now) === expected, "explicit UTC midnight reset must be honored")
  const at1530 = Date.UTC(2026, 5, 8, 15, 30, 0) + 5 * 60 * 1000
  assert(pool.nextDailyReset("quota resets at 15:30 UTC", now) === at1530, "explicit UTC clock reset must be honored")
  const at1330Offset = Date.UTC(2026, 5, 8, 13, 30, 0) + 5 * 60 * 1000
  assert(pool.nextDailyReset("quota resets at 15:30 +02:00", now) === at1330Offset, "a numeric-offset clock reset must be converted to UTC")

  // recordStrike writes a daily record ending near next UTC midnight, not 15m/6h.
  const dir = scratch()
  const model = SLOTS[0].model
  const s = pool.state({ id: "daily-1", dir, modelsFile: PRESET })
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const realNow = Date.now
  Date.now = () => now
  try {
    const rec = pool.recordStrike(s, model, daily)
    assert(rec?.cause === "daily-quota", `daily strike cause must be daily-quota, got ${rec?.cause}`)
    assert(rec?.daily === true, "daily strike must carry daily:true")
    assert(rec?.until === expected, `daily strike until must be next UTC midnight+5m, got ${rec ? new Date(rec.until).toISOString() : rec}`)
    assert(rec?.strikes === 1, `daily strike count should be 1, got ${rec?.strikes}`)

    // persisted record is readable and backward-compatible fields present
    const files = readdirSync(dir).filter((f) => f.startsWith("limit.") && f.endsWith(".json"))
    assert(files.length === 1, `one cooldown file expected, got ${files.length}`)
    const stored = JSON.parse(readFileSync(join(dir, files[0]), "utf8"))
    assert(stored.daily === true, "stored daily record must have daily:true")
    assert(stored.cause === "daily-quota", "stored daily record must have cause daily-quota")
    assert(stored.until === expected, "stored daily record until must be next UTC midnight+5m")

    // readLimits preserves it
    const cooling = pool.readLimits(s)
    const got = cooling.get(model)
    assert(got?.daily === true, "readLimits must preserve daily flag")
    assert(got?.cause === "daily-quota", "readLimits must preserve daily-quota cause")

    // Old cooldown files without new fields still load.
    const oldPath = join(dir, "limit.old-provider__old-model.json")
    writeFileSync(oldPath, JSON.stringify({ model: "old-provider/old-model", until: now + 60_000, strikes: 2, reason: "rate-limit", last: now }))
    const cooling2 = pool.readLimits(s)
    const old = cooling2.get("old-provider/old-model")
    assert(old?.model === "old-provider/old-model", "old cooldown record must load")
    assert(old?.cause === "quota", `old cooldown record cause should default via strikeCause, got ${old?.cause}`)
    assert(old?.daily === false, `old non-daily record should default daily:false, got ${old?.daily}`)

    // Regression: generic rate limit still uses existing backoff (not daily reset).
    const dir2 = scratch()
    const s2 = pool.state({ id: "daily-2", dir: dir2, modelsFile: PRESET })
    pool.ensureSlots(s2, () => {})
    s2.dirReady = true
    const rec2 = pool.recordStrike(s2, model, "rate limit exceeded")
    assert(rec2?.cause === "quota", `generic rate limit cause stays quota, got ${rec2?.cause}`)
    assert(rec2?.daily !== true, "generic rate limit must not be marked daily")
    assert(rec2?.until === now + 15 * 60 * 1000, `generic rate limit first strike should use 15m quota backoff, got delta ${(rec2.until - now) / 1000}s`)

    // A stated 12h quota window must survive recordStrike, not be discarded by
    // the 6h generic cap.
    const dir3 = scratch()
    const s3 = pool.state({ id: "quota-12h", dir: dir3, modelsFile: PRESET })
    pool.ensureSlots(s3, () => {})
    s3.dirReady = true
    const twelve = 12 * 60 * 60 * 1000
    const statedQuota = pool.statedCooldown("5-hour usage limit reached. Resets in 12h.")
    assert(statedQuota === twelve, `statedCooldown must return 12h for a quota, got ${statedQuota}`)
    const rec3 = pool.recordStrike(s3, model, "5-hour usage limit reached. Resets in 12h.", statedQuota)
    assert(rec3?.cause === "quota", `12h quota cause must be quota, got ${rec3?.cause}`)
    assert(rec3?.until === now + twelve, `12h quota must be honoured, got delta ${(rec3.until - now) / 1000}s`)

    // A stated relative reset on a daily quota must win over next UTC midnight.
    const recStatedDaily = pool.recordStrike(s, model, daily, 5 * 60 * 60 * 1000)
    assert(recStatedDaily?.until === now + 5 * 60 * 60 * 1000, `daily stated 5h must be honoured, got delta ${(recStatedDaily.until - now) / 1000}s`)
  } finally {
    Date.now = realNow
  }
}

// Regression: daily classification requires real provider raw text evidence.
{
  const now = Date.UTC(2026, 5, 8, 12, 30, 0)
  const expected = Date.UTC(2026, 5, 9, 0, 5, 0)
  const realNow = Date.now
  Date.now = () => now
  try {
    const dir = scratch()
    const model = SLOTS[0].model
    const s = pool.state({ id: "daily-raw", dir, modelsFile: PRESET })
    pool.ensureSlots(s, () => {})
    s.dirReady = true

    // Genuine raw daily text -> daily record + midnight/reset behavior preserved.
    const dailyText = "You have exceeded your daily quota. Resets at 00:00 UTC."
    const recDaily = pool.recordStrike(s, model, "rate-limited", undefined, "quota", undefined, dailyText)
    assert(recDaily?.daily === true, `raw daily text must produce daily record, got ${JSON.stringify(recDaily)}`)
    assert(recDaily?.cause === "daily-quota", `raw daily text cause must be daily-quota, got ${recDaily?.cause}`)
    assert(recDaily?.until === expected, `raw daily text must use next daily reset, got delta ${(recDaily.until - now) / 1000}s`)

    // A provider-stated retry window that is genuinely daily (raw text matches) still uses daily handling.
    const recDailyStated = pool.recordStrike(s, model, "rate-limited", 2 * 60 * 60 * 1000, "quota", undefined, "daily limit reached, try again tomorrow")
    assert(recDailyStated?.daily === true, "stated window + daily raw text must stay daily")
    assert(recDailyStated?.until === now + 2 * 60 * 60 * 1000, `stated daily window must be honoured, got delta ${(recDailyStated.until - now) / 1000}s`)

    // Plain 429 quota without daily text uses normal quota backoff, not midnight.
    const dir2 = scratch()
    const s2 = pool.state({ id: "daily-raw-2", dir: dir2, modelsFile: PRESET })
    pool.ensureSlots(s2, () => {})
    s2.dirReady = true
    const recQuota = pool.recordStrike(s2, model, "quota", undefined, "quota", undefined, "429 Too Many Requests: quota exceeded")
    assert(recQuota?.daily !== true, "plain quota without daily text must not be daily")
    assert(recQuota?.cause === "quota", `plain quota cause stays quota, got ${recQuota?.cause}`)
    assert(recQuota?.until === now + 15 * 60 * 1000, `plain quota should use normal quota backoff, got delta ${(recQuota.until - now) / 1000}s`)

    // Transient/generic failures must never become daily, no midnight cooldown.
    const transients = [
      "EAI_AGAIN temporary DNS failure",
      "connect ECONNRESET 1.2.3.4:443",
      "request timeout after 30000ms",
      "insufficient credit balance",
      "empty response",
      "quota exceeded",
      "rate-limited",
      "429 Too Many Requests",
      "service overloaded",
      "scan-kept failure",
    ]
    for (const [i, msg] of transients.entries()) {
      const d = scratch()
      const st = pool.state({ id: `daily-raw-t-${i}`, dir: d, modelsFile: PRESET })
      pool.ensureSlots(st, () => {})
      st.dirReady = true
      const rec = pool.recordStrike(st, model, "rate-limited", undefined, "quota", undefined, msg)
      assert(rec?.daily !== true, `transient/generic must not be daily: ${msg}`)
      assert(rec?.cause !== "daily-quota", `transient/generic must not get daily-quota cause: ${msg}`)
      assert(rec?.until !== expected, `transient/generic must not use midnight reset: ${msg}`)
    }

    // No raw text supplied: synthetic reason tokens must NOT classify as daily.
    const dir3 = scratch()
    const s3 = pool.state({ id: "daily-raw-3", dir: dir3, modelsFile: PRESET })
    pool.ensureSlots(s3, () => {})
    s3.dirReady = true
    for (const token of ["daily-quota", "quota", "rate-limited", "overloaded", "credit", "timeout", "EAI_AGAIN", "ECONNRESET", "empty response"]) {
      const rec = pool.recordStrike(s3, model, token)
      assert(rec?.daily !== true, `synthetic reason token must not classify as daily: ${token}`)
      assert(rec?.cause !== "daily-quota", `synthetic reason token must not yield daily-quota cause: ${token}`)
    }

    // No raw text but reason contains genuine daily text -> still counts (backward compat for real text reasons).
    const dir4 = scratch()
    const s4 = pool.state({ id: "daily-raw-4", dir: dir4, modelsFile: PRESET })
    pool.ensureSlots(s4, () => {})
    s4.dirReady = true
    const recReasonDaily = pool.recordStrike(s4, model, "daily limit reached, try again tomorrow")
    assert(recReasonDaily?.daily === true, "genuine daily text in reason (no rawText) should still count")
    assert(recReasonDaily?.until === expected, "genuine daily text in reason should use daily reset")
    assert(recReasonDaily?.until === expected, "genuine daily text in reason should use daily reset")
  } finally {
    Date.now = realNow
  }
}

// 25. quota strikes enforce a 120s cooldown floor, and a repeat strike without a
// stated window escalates to the exponential backoff
{
  const dir = scratch()
  const m = await mk("p25", dir)
  const slot = heaviest()
  const err = rateError("Rate limit exceeded", { responseHeaders: { "retry-after": "1" } }) // 1s stated

  // 1st strike: short stated window is floored to 120s.
  await m.limitEvent(slot.provider, slot.modelID, err)
  const status1 = await m.status()
  const secs1 = Number(new RegExp(`${escape(slot.modelID)} for (\\d+)s`).exec(status1)?.[1])
  assert(secs1 >= 120, `first quota strike must enforce 120s floor, got ${secs1}s`)

  // 2nd strike with no stated window: backoff escalates to 30m (1800s).
  await m.limitEvent(slot.provider, slot.modelID, rateError("Rate limit exceeded. Please try again later."))
  const status2 = await m.status()
  const secs2 = Number(new RegExp(`${escape(slot.modelID)} for (\\d+)s`).exec(status2)?.[1])
  assert(secs2 >= 1800, `second quota strike must escalate to backoff, got ${secs2}s`)

  // Routing check
  const pick = await m.spawn("p25-spawn")
  assert(pick !== variantOf(slot), `routing must skip cooled model, got ${pick}`)
}

// 26. non-quota causes are not subject to the 120s floor
{
  const dir = scratch()
  const model = SLOT_MODELS[0]
  const s = pool.state({ id: "p26-state", dir, modelsFile: PRESET })
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const before = Date.now()
  const strike = pool.recordStrike(s, model, "hang")
  const ms = strike ? strike.until - before : NaN
  // "hang" uses COOLDOWN_BASE_MS = 60s, not the 120s quota floor.
  assert(ms >= 55_000 && ms <= 65_000, `non-quota cause must keep the 60s base cooldown, got ${ms}ms`)
}

// 27. legacy on-disk daily-quota records remain honoured until their reset
{
  const dir = scratch()
  const model = SLOT_MODELS[0]
  const s = pool.state({ id: "legacy-daily", dir, modelsFile: PRESET })
  pool.init(s, () => {})
  pool.ensureSlots(s, () => {})
  const until = Date.now() + 6 * 60 * 60 * 1000
  const file = `limit.${model.replace(/[^a-zA-Z0-9._-]/g, "__")}.json`
  writeFileSync(
    join(dir, file),
    JSON.stringify({ model, until, strikes: 1, reason: "daily-quota", last: Date.now(), cause: "daily-quota", daily: true }),
  )
  const cooling = pool.readLimits(s)
  const rec = cooling.get(model)
  assert(rec?.daily === true && rec?.until === until, `a legacy daily record must stay cooling until its reset, got ${JSON.stringify(rec)}`)
}

// 28. per-minute/TPM quota is per-slot (not bucket-wide), uses short floor, not 900s quota base
{
  const dir = scratch()
  const s = pool.state({
    id: "tpm",
    dir,
    models: {
      slots: [
        { model: "google/gemma-3-27b-it", weight: 1, bucket: "google" },
        { model: "google/gemini-2.5-flash", weight: 1, bucket: "google" },
      ],
    },
  })
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const raw = "generate_content_free_tier_input_token_count, limit: 250000, model: gemma-3-27b-it. FreeTier input tokens per minute limit exceeded on Free Tier. Please retry in 14.05s."
  const realNow = Date.now
  const now = 1_700_000_000_000
  Date.now = () => now
  try {
    const rec = pool.recordStrike(s, "google/gemma-3-27b-it", "rate_limit", pool.statedCooldown(raw), undefined, undefined, raw)
    assert(rec?.cause === "per-minute-quota", `per-minute TPM must classify as per-minute-quota, got ${rec?.cause}`)
    assert(rec?.daily !== true, "per-minute TPM must not be daily")
    // floor is 120s (RATE_LIMIT_MIN_COOLDOWN_MS); stated 14.05s is below floor => 120s
    assert(rec?.until === now + 120_000, `per-minute TPM with 14.05s retry should floor to 120s, got delta ${(rec.until - now) / 1000}s`)
    assert(rec?.until - now < 900_000, "per-minute TPM must NOT use 900s quota base")
    assert(s.cooling.has("google/gemma-3-27b-it"), "struck model must be cooling")
    assert(!s.cooling.has("google/gemini-2.5-flash"), "per-minute TPM must not cool sibling bucket model")
  } finally {
    Date.now = realNow
  }
}

// 29. per-minute/TPM honours stated window when > floor
{
  const dir = scratch()
  const s = pool.state({ id: "tpm2", dir, models: { slots: [{ model: "google/gemma-3-27b-it", weight: 1, bucket: "google" }] } })
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const raw = "FreeTier input tokens per minute limit exceeded. Please retry in 150s."
  const realNow = Date.now
  const now = 1_700_000_100_000
  Date.now = () => now
  try {
    const rec = pool.recordStrike(s, "google/gemma-3-27b-it", "rate_limit", pool.statedCooldown(raw), undefined, undefined, raw)
    assert(rec?.cause === "per-minute-quota", `per-minute cause expected, got ${rec?.cause}`)
    assert(rec?.until === now + 150_000, `stated 150s (>120s floor) should be used, got delta ${(rec.until - now) / 1000}s`)
  } finally {
    Date.now = realNow
  }
}

// 30. overload is classified as overload but uses generic cooldown curve (not 900s quota)
{
  const dir = scratch()
  const s = pool.state({ id: "overload", dir, modelsFile: PRESET })
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const realNow = Date.now
  const now = 1_700_000_200_000
  Date.now = () => now
  try {
    const raw = "The inference service is overloaded. Please try again later."
    const rec = pool.recordStrike(s, SLOT_MODELS[0], "overloaded", undefined, undefined, undefined, raw)
    assert(rec?.cause === "overload", `overload cause must remain overload, got ${rec?.cause}`)
    assert(s.cooling.has(SLOT_MODELS[0]), "overload must still create a cooldown record")
    const delta = rec.until - now
    assert(delta === 60_000, `overload should use generic 60s base cooldown, got ${delta / 1000}s`)
    assert(delta < 900_000, "overload must NOT use 900s quota cooldown")
  } finally {
    Date.now = realNow
  }
}

// 31. regression: daily text still daily-quota and bucket-wide; generic 429 not daily
{
  const dir = scratch()
  const s = pool.state({
    id: "regress-daily",
    dir,
    models: {
      slots: [
        { model: "google/a", weight: 1, bucket: "google" },
        { model: "google/b", weight: 1, bucket: "google" },
      ],
    },
  })
  pool.ensureSlots(s, () => {})
  s.dirReady = true
  const realNow = Date.now
  const now = 1_700_000_300_000
  Date.now = () => now
  try {
    const dailyRaw = "Rate limit exceeded: free-models-per-day. Try again tomorrow."
    const rec = pool.recordStrike(s, "google/a", "rate_limit", undefined, undefined, undefined, dailyRaw)
    assert(rec?.cause === "daily-quota", `daily text must remain daily-quota, got ${rec?.cause}`)
    assert(rec?.daily === true, "daily text must set daily=true")
    assert(s.cooling.has("google/a") && s.cooling.has("google/b"), "daily quota must remain bucket-wide")

    const dir2 = scratch()
    const s2 = pool.state({ id: "regress-429", dir: dir2, modelsFile: PRESET })
    pool.ensureSlots(s2, () => {})
    s2.dirReady = true
    const rec2 = pool.recordStrike(s2, SLOT_MODELS[0], "rate_limit", undefined, undefined, undefined, "429 Too Many Requests")
    assert(rec2?.cause === "quota", `generic 429 should classify as quota, got ${rec2?.cause}`)
    assert(rec2?.daily !== true, "generic 429 Too Many Requests must not be daily")
  } finally {
    Date.now = realNow
  }
}

globalThis.fetch = realFetch
for (const dir of made) rmSync(dir, { recursive: true, force: true })
if (failures === 0) console.log("\nALL LIMIT CHECKS PASSED")
else {
  console.error(`\n${failures} FAILURE(S)`)
  process.exit(1)
}