// US-59: pool routing and refresh stay diverse and recover from parallel pressure.
// Run with: node --test tests/stories/m-pool-resilience.test.mjs
import test from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const pool = await import(join(HERE, "..", "..", "src", "lib", "pool.ts"))
const selection = await import(join(HERE, "..", "..", "scripts", "pool-selection.mjs"))
const { buildAgentSet } = await import(join(HERE, "..", "..", "src", "agents.ts"))

const snap = (counts = []) => ({
  counts: new Map(counts),
  cooling: new Map(),
  siblings: [],
  own: new Map(),
  dirReady: true,
})

test("[US-59] a saturated primary admits a standby and overflow prefers a diverse provider", () => {
  const slots = [
    { index: 1, model: "p/a", weight: 1 },
    { index: 2, model: "p/b", weight: 1 },
    { index: 3, model: "q/c", weight: 1 },
    { index: 4, model: "r/s", weight: 1, standby: true },
  ]
  const s = { slots, catalog: new Map(), quarantine: new Map() }
  const picked = pool.pickSlot(s, snap([[1, 1], [2, 1], [3, 1]]))
  assert.equal(picked?.index, 4, "a saturated primary pool must admit a standby for overflow")
})

test("[US-59] refresh diversity trims concentration, expires exclusions, and allows same-provider standbys", () => {
  const trimmed = selection.applyProviderDiversity([
    { model: "p/a", weight: 4 },
    { model: "p/b", weight: 4 },
    { model: "q/c", weight: 2 },
    { model: "r/d", weight: 2 },
    { model: "s/e", weight: 2 },
    { model: "t/f", weight: 2 },
    { model: "u/g", weight: 2 },
    { model: "v/h", weight: 2 },
  ])
  assert.ok(trimmed.removed.length > 0, "concentrated provider must be trimmed")
  const share = (provider) => {
    const total = trimmed.selection.reduce((sum, entry) => sum + entry.weight, 0)
    const own = trimmed.selection.filter((entry) => entry.model.startsWith(`${provider}/`)).reduce((sum, entry) => sum + entry.weight, 0)
    return own / total
  }
  assert.ok(share("p") <= 0.3 + 1e-9, `provider p share ${share("p")} must stay under 30%`)

  const expired = selection.parsePoolDirectives("# exclude-provider: mistral until 2026-12-01\n", Date.parse("2026-12-02T00:00:00Z"))
  assert.equal(expired.has("mistral"), false, "an expired exclusion must lift automatically")
  const scoreRows = { providers: [
    { provider: "google", rows: [{ model: "google/x", ok: true, score: 90, context: 131072 }] },
    { provider: "groq", rows: [{ model: "groq/y", ok: true, score: 80, context: 131072 }] },
  ] }
  const shared = selection.selectStandbys(scoreRows)
  assert.deepEqual(shared.map((slot) => slot.model), ["google/x", "groq/y"], "standbys may use any provider by default")
  const standbys = selection.selectStandbys(scoreRows, { excludeProviders: new Set(["google"]) })
  assert.deepEqual(standbys.map((slot) => slot.model), ["groq/y"])
})

test("[US-59] every paid slot gets its own paid variant", () => {
  const set = buildAgentSet(3, { paidReserve: true, paidSlotCount: 3 })
  for (const base of ["explore", "implement", "context"]) {
    for (const suffix of ["paid", "paid2", "paid3"]) {
      assert.ok(set[`${base}-${suffix}`], `${base}-${suffix} variant must be created`)
    }
  }
})

test("[US-59] survival mode shortens the quarantine TTL", () => {
  const dir = mkdtempSync(join(tmpdir(), "pool-resilience-"))
  try {
    const s = pool.state({ id: "pool-resilience", dir })
    s.dirReady = true
    pool.writeQuarantine(s, "opencode/two-hours", { at: Date.now() - 2 * 3600 * 1000, strikes: 4, reason: "rate-limited" })
    assert.equal(pool.readQuarantine(s).has("opencode/two-hours"), true, "6h TTL keeps a 2h-old quarantine")
    s.survival = true
    assert.equal(pool.readQuarantine(s).has("opencode/two-hours"), false, "1h survival TTL expires it")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
