// Verifies concurrent task spawns are serialized through the routing critical
// section so each spawn sees the previous spawn's claim.
//
// Run with: node --test tests/pool-parallel-spawn-test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const PLUGIN = join(HERE, "..", "src", "plugins", "agent-pool.ts")
const { agentPoolHooks: AgentPool } = await import(PLUGIN)
const pool = await import(join(HERE, "..", "src", "lib", "pool.ts"))
const { shippedConfig } = await import(join(HERE, "fixtures", "config.mjs"))

const scratch = () => mkdtempSync(join(tmpdir(), "pool-par-spawn-"))

const make = async ({ dir, models, id = `par-${Math.random()}` }) => {
  const client = {
    app: { log: async () => {} },
    provider: {
      list: async () => ({
        data: {
          connected: ["opencode", "opencode-go", "google"],
          all: [
            { id: "opencode", env: [], key: "k", options: {}, models: {} },
            { id: "opencode-go", env: [], key: "k", options: {}, models: {} },
            { id: "google", env: [], key: "k", options: {}, models: {} },
          ],
        },
      }),
    },
  }
  const opts = { id, dir, models: { slots: models }, preflightMs: 0 }
  const hooks = await AgentPool({ client, serverUrl: new URL("http://127.0.0.1:59999"), directory: dir }, opts)
  await hooks.config(shippedConfig())
  const state = pool.state(opts)
  return { hooks, state }
}

const spawn = (hooks, callID, sessionID = "parent") => {
  const out = { args: { subagent_type: "explore", prompt: "x" } }
  return hooks["tool.execute.before"]({ tool: "task", sessionID, callID }, out).then(() => out.args.subagent_type)
}

test("4 concurrent spawns spread across a ceiling-2 primary and standbys without exceeding ceilings", async () => {
  const dir = scratch()
  try {
    const { hooks, state } = await make({
      dir,
      models: [
        { model: "opencode/a", weight: 2, ceiling: 2 },
        { model: "opencode/b", weight: 1 },
        { model: "opencode/c", weight: 1 },
        { model: "opencode/d", weight: 1 },
      ],
    })

    const routed = await Promise.all([spawn(hooks, "c1"), spawn(hooks, "c2"), spawn(hooks, "c3"), spawn(hooks, "c4")])
    assert.equal(routed.length, 4)
    assert.ok(routed.every((v) => typeof v === "string" && v.startsWith("explore")), `all routed to explore variants: ${routed}`)

    const snap = pool.snapshot(state)
    const counts = [1, 2, 3, 4].map((i) => snap.counts.get(i) ?? 0)
    assert.deepEqual(counts, [2, 1, 1, 0], `claims must spread by ceiling/order, got ${counts}`)
    for (const [i, count] of counts.entries()) {
      const slot = state.slots[i]
      const ceiling = pool.slotCeiling(slot)
      assert.ok(count <= ceiling, `slot ${slot.index} exceeded ceiling ${ceiling}: ${count}`)
    }
    await hooks.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a limit/cooldown recorded between spawns steers the next spawn to another slot", async () => {
  const dir = scratch()
  try {
    const { hooks, state } = await make({
      dir,
      models: [
        { model: "opencode/a", weight: 2 },
        { model: "opencode/b", weight: 2 },
      ],
    })

    const first = await spawn(hooks, "l1")
    assert.ok(first?.startsWith("explore"))

    // Record a cooldown on slot 1's model (same effect as a 429/limit).
    pool.coolUnavailable(state, "opencode/a", 60_000, "rate-limited")

    const second = await spawn(hooks, "l2")
    assert.ok(second?.startsWith("explore"), "second spawn should route")

    const snap = pool.snapshot(state)
    // slot 1 got first claim but is now cooling; second should land on slot 2.
    assert.equal(snap.counts.get(1) ?? 0, 1, "slot 1 keeps its original claim")
    assert.equal(snap.counts.get(2) ?? 0, 1, "slot 2 must receive the post-limit spawn")
    await hooks.dispose()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("LACODE_POOL_ROUTE_MUTEX=0 does not break a normal single spawn", async () => {
  const dir = scratch()
  const prev = process.env.LACODE_POOL_ROUTE_MUTEX
  process.env.LACODE_POOL_ROUTE_MUTEX = "0"
  try {
    const { hooks, state } = await make({
      dir,
      models: [
        { model: "opencode/a", weight: 1 },
        { model: "opencode/b", weight: 1 },
      ],
    })
    const routed = await spawn(hooks, "m1")
    assert.ok(routed?.startsWith("explore"))
    const snap = pool.snapshot(state)
    assert.equal((snap.counts.get(1) ?? 0) + (snap.counts.get(2) ?? 0), 1, "exactly one claim acquired")
    await hooks.dispose()
  } finally {
    if (prev === undefined) delete process.env.LACODE_POOL_ROUTE_MUTEX
    else process.env.LACODE_POOL_ROUTE_MUTEX = prev
    rmSync(dir, { recursive: true, force: true })
  }
})
