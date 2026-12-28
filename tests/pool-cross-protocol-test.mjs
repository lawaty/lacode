// Cross-protocol routing tests.
//
// A subagent session replays its caller session's assistant history, including
// the reasoning blocks its model produced. opencode refuses to carry those onto
// a model served by a different protocol, so a spawn must prefer a slot on the
// caller's own provider, and a cross-protocol rejection must never be treated
// as evidence about the target model (which would bench the whole pool on retry).
//
// Run with: node --test tests/pool-cross-protocol-test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

import { shippedConfig } from "./fixtures/config.mjs"

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, "..", "src", "plugins", "agent-pool.ts")
const cfg = shippedConfig()

const pool = await import(join(HERE, "..", "src", "lib", "pool.ts"))
const { agentPoolHooks: AgentPool } = await import(PLUGIN)

const REAL =
  "messages[2].reasoning_details: cannot preserve this message field across protocols; stateful assistant history requires matching provider_metadata"

test("[US-51] a cross-protocol reasoning error is its own reason, distinct from provider limits", () => {
  assert.equal(pool.isCrossProtocolText(REAL), true, "the real cross-protocol error must be recognized")
  assert.equal(pool.isCrossProtocolText("internal server error"), false, "a transient 5xx is not a cross-protocol error")
  assert.equal(
    pool.isCrossProtocolText("requests ending with a model turn are not supported"),
    false,
    "the narrow protocol error must stay distinct",
  )
  assert.equal(pool.CROSS_PROTOCOL_REASON, "cross-protocol", "the reason string must be stable for logs/tests")
})

const slots = [
  { index: 1, model: "opencode/a", weight: 1 },
  { index: 2, model: "opencode-go/b", weight: 1 },
  { index: 3, model: "google/c", weight: 1 },
]
const state = { slots, catalog: new Map() }
const snap = (counts = {}, cooling = {}) => ({
  counts: new Map(
    Object.entries(counts).map(([model, n]) => [slots.find((s) => s.model === model)?.index ?? model, n]),
  ),
  cooling: new Map(Object.entries(cooling)),
  siblings: [],
  own: new Map(),
  dirReady: true,
})

test("[US-51] a spawn prefers a slot on the caller's provider, even when it is declared later", () => {
  // Without a preference, declaration order is unchanged.
  assert.equal(pool.pickSlot(state, snap()).index, 1, "without a preference the first declared slot wins")
  assert.equal(
    pool.pickSlot(state, snap(), undefined, undefined).index,
    1,
    "an undefined preference must equal no preference",
  )
  // A preference pins to that provider even when it is not first.
  assert.equal(pool.pickSlot(state, snap(), undefined, "opencode").index, 1, "the caller's provider must win")
  assert.equal(pool.pickSlot(state, snap(), undefined, "opencode-go").index, 2, "a later matching provider must win")
  assert.equal(pool.pickSlot(state, snap(), undefined, "google").index, 3, "any matching provider must win")
})

test("[US-51] routing falls back when the caller's provider is unusable, and an unknown provider is a no-op", () => {
  const cooling = {
    "opencode/a": { model: "opencode/a", until: Infinity, strikes: 1, reason: "test", last: 0 },
  }
  const picked = pool.pickSlot(state, snap({}, cooling), undefined, "opencode")
  assert.equal(picked?.index, 2, "a cooling preferred provider must fall back to the normal order, not refuse")

  const unmatched = pool.pickSlot(state, snap(), undefined, "nope")
  assert.equal(unmatched?.index, 1, "a preference that matches nothing must fall back to the normal order")
})

test("[US-51] same-provider preference yields when its slot is at ceiling and another provider has room", () => {
  const picked = pool.pickSlot(state, snap({ "opencode/a": 1 }), undefined, "opencode")
  assert.equal(
    picked?.index,
    2,
    `a saturated preferred provider must not absorb the spawn while slot 2 has room, got ${picked?.index}`,
  )
})

test("[US-51] same-provider preference yields when its slot lacks the needed context", () => {
  const ctxSlots = [
    { index: 1, model: "opencode/small", weight: 1, context: 100_000 },
    { index: 2, model: "google/large", weight: 1, context: 1_000_000 },
  ]
  const ctxState = { slots: ctxSlots, catalog: new Map() }
  const ctxSnap = { counts: new Map(), cooling: new Map(), siblings: [], own: new Map(), dirReady: true }
  const picked = pool.pickSlot(ctxState, ctxSnap, 500_000, "opencode")
  assert.equal(
    picked?.index,
    2,
    `a preferred slot that cannot hold the prompt must not beat an adequate other-provider slot, got ${picked?.index}`,
  )
})

test("[US-51] pickTrustedSlot does not overflow a saturated verified slot while another routable slot has room", async () => {
  const probe = await import(join(HERE, "..", "src", "lib", "probe.ts"))
  const trustedState = {
    slots: [
      { index: 1, model: "opencode/a", weight: 1 },
      { index: 2, model: "google/c", weight: 1 },
    ],
    catalog: new Map(),
    verifiedAt: new Map([["opencode/a", Date.now()]]),
  }
  const trustedSnap = {
    counts: new Map([[1, 1]]),
    cooling: new Map(),
    siblings: [],
    own: new Map(),
    dirReady: true,
  }
  assert.equal(
    probe.pickTrustedSlot(trustedState, trustedSnap),
    undefined,
    "a saturated verified slot must not be returned while an unverified slot has room",
  )
  trustedState.verifiedAt.set("google/c", Date.now())
  assert.equal(
    probe.pickTrustedSlot(trustedState, trustedSnap)?.index,
    2,
    "the open verified slot takes the spawn",
  )
})

test("[US-51] an all-cooling pool hands out no slot, preference or not", () => {
  const allCooling = Object.fromEntries(
    slots.map((s) => [s.model, { model: s.model, until: Infinity, strikes: 1, reason: "test", last: 0 }]),
  )
  assert.equal(
    pool.pickSlot(state, snap({}, allCooling), undefined, "opencode"),
    undefined,
    "an all-cooling pool must never hand out a slot",
  )
})

test("[US-51] a failed parent/slot pair is excluded from the next pick", () => {
  const pairSlots = [
    { index: 1, model: "opencode/a", weight: 1 },
    { index: 2, model: "opencode/b", weight: 1 },
  ]
  const pairState = { slots: pairSlots, catalog: new Map(), quarantine: new Map() }
  const pairSnap = { counts: new Map(), cooling: new Map(), siblings: [], own: new Map(), dirReady: true }
  assert.equal(pool.pickSlot(pairState, pairSnap).index, 1)
  assert.equal(
    pool.pickSlot(pairState, pairSnap, undefined, undefined, new Set(["opencode/a"])).index,
    2,
    "an excluded pair must be skipped",
  )
  assert.ok(
    pool.pickSlot(pairState, pairSnap, undefined, undefined, new Set(["opencode/a", "opencode/b"])),
    "excluding everything must still return a slot rather than refuse",
  )
})

test("[US-51] a cross-protocol session error releases the claim without benching the model", async () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-cross-"))
  const modelsFile = join(dir, "models.txt")
  writeFileSync(modelsFile, "opencode/big-pickle 1\n")

  const logs = []
  const client = {
    app: { log: async ({ body }) => logs.push(`${body.level} ${body.message}`) },
    provider: {
      list: async () => ({
        data: {
          connected: ["opencode"],
          all: [{ id: "opencode", env: [], key: "test-key", options: {}, models: {} }],
        },
      }),
    },
  }

  const hooks = await AgentPool({ client, serverUrl: new URL("http://127.0.0.1:59999") }, { id: "cross-1", dir, modelsFile })
  await hooks.config(cfg)

  const spawn = async (callID, sessionID = "parent") => {
    const out = { args: { subagent_type: "explore", prompt: "x" } }
    await hooks["tool.execute.before"]({ tool: "task", sessionID, callID }, out)
    return out.args.subagent_type
  }
  const status = async () => (await hooks.tool.pool_status.execute({}, {})).output
  const childCreated = (parentID, childID) =>
    hooks.event({ event: { type: "session.created", properties: { info: { id: childID, parentID } } } })
  const sessionError = (sessionID, error) =>
    hooks.event({ event: { type: "session.error", properties: { sessionID, error } } })

  await spawn("c1", "parent")
  await childCreated("parent", "child-c1")
  await sessionError("child-c1", { name: "UnknownError", data: { message: REAL } })

  const st = await status()
  assert.ok(st.includes("load=0/1"), `the claim must be released, status:\n${st}`)
  assert.ok(!st.includes("COOLING"), `a cross-protocol error must not bench the model, status:\n${st}`)
  assert.ok(
    logs.some((line) => /cross-protocol/i.test(line) && /not benched/i.test(line)),
    `the log must name the non-benching cross-protocol release, got:\n${logs.join("\n")}`,
  )

  // Still routable after the release: a fresh spawn routes again.
  const again = await spawn("c2", "parent")
  assert.equal(again, "explore-1", `the model must stay routable, got ${again}`)

  await hooks.dispose?.()
  rmSync(dir, { recursive: true, force: true })
})
