// Standby-slot routing tests (US-52).
//
// Standby slots are declared after the primary slots and are only used to
// replace primary capacity that a trigger took offline: a long cooldown
// (trigger 1) or a quarantine (trigger 2). They are never ordinary extra
// capacity, and the primary wins again the moment it is usable.
//
// Run with: node --test tests/pool-standby-test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { existsSync, mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const HERE = dirname(fileURLToPath(import.meta.url))
const pool = await import(join(HERE, "..", "src", "lib", "pool.ts"))
const { buildPool } = await import(join(HERE, "..", "scripts", "refresh-pool.mjs"))

const slots = [
  { index: 1, model: "opencode/p1", weight: 1 },
  { index: 2, model: "opencode-go/p2", weight: 1 },
  { index: 3, model: "google/s1", weight: 1, standby: true },
  { index: 4, model: "google/s2", weight: 1, standby: true },
]
const state = (quarantine = new Map()) => ({ slots, catalog: new Map(), quarantine })
const snap = ({ counts = [], cooling = {} } = {}) => ({
  counts: new Map(counts),
  cooling: new Map(Object.entries(cooling)),
  siblings: [],
  own: new Map(),
  dirReady: true,
})
const HOUR = 60 * 60 * 1000

test("[US-52] the flat format reads a standby section, and JSON reads standbySlots", () => {
  const text = [
    "# pool",
    "opencode/p1  1",
    "opencode-go/p2  1",
    "# --- standby ---",
    "google/s1  1",
    "google/s2  1",
    "",
  ].join("\n")
  const parsed = pool.parseTextSlots(text, "test")
  assert.deepEqual(parsed.slots.map((s) => Boolean(s.standby)), [false, false, true, true])

  const json = pool.parseSlots(
    { slots: [{ model: "opencode/p1", weight: 1 }], standbySlots: [{ model: "google/s1", weight: 1 }] },
    "test",
  )
  assert.equal(Boolean(json.slots[0].standby), false)
  assert.equal(Boolean(json.slots[1].standby), true)
})

test("[US-52] a standby never becomes ordinary extra capacity while primaries have room", () => {
  // Both primaries are healthy and below their ceilings: the next spawn fills
  // them and must never reach for a standby.
  const picked = pool.pickSlot(state(), snap({ counts: [[1, 0], [2, 0]] }))
  assert.ok(picked && picked.index <= 2, `healthy primaries with room must never route to a standby, got ${picked && picked.index}`)
})

test("[US-52] a saturated primary admits a standby for the overflow", () => {
  // Both primaries are at their ceilings (unmet demand): the overflow must be
  // absorbed by a standby instead of piling onto a full primary.
  const picked = pool.pickSlot(state(), snap({ counts: [[1, 1], [2, 1]] }))
  assert.equal(picked?.index, 3, "a saturated primary must admit a standby for overflow")
})

test("[US-52] a long cooldown lets a standby replace the lost capacity", () => {
  const picked = pool.pickSlot(
    state(),
    snap({ counts: [[1, 1]], cooling: { "opencode-go/p2": { until: Date.now() + 2 * HOUR, reason: "quota" } } }),
  )
  assert.equal(picked?.index, 3, "the first standby must stand in for the long-cooling primary")
})

test("[US-52] a short cooldown does not activate a standby without demand pressure", () => {
  const picked = pool.pickSlot(
    state(),
    snap({ counts: [[1, 0]], cooling: { "opencode-go/p2": { until: Date.now() + 5 * 60 * 1000, reason: "rate-limited" } } }),
  )
  assert.ok(picked && picked.index <= 2, `a short cooldown without saturation must not spend a standby, got ${picked && picked.index}`)
})

test("[US-52] a quarantined primary lets a standby replace the lost capacity", () => {
  const quarantine = new Map([["opencode-go/p2", { model: "opencode-go/p2", at: Date.now(), strikes: 4, reason: "4 strikes in 30m" }]])
  const picked = pool.pickSlot(state(quarantine), snap({ counts: [[1, 1]] }))
  assert.equal(picked?.index, 3, "a quarantined primary must be replaced by a standby")
})

test("[US-52] the primary is preferred again once it recovers", () => {
  const picked = pool.pickSlot(state(), snap({ counts: [[1, 0]] }))
  assert.equal(picked?.index, 1, "a healthy primary must win over a standby")
})

test("[US-52] when no primary is usable at all, standbys carry the work (Unit K)", () => {
  const cooling = {
    "opencode/p1": { until: Date.now() + 5 * 60 * 1000, reason: "rate-limited" },
    "opencode-go/p2": { until: Date.now() + 5 * 60 * 1000, reason: "rate-limited" },
  }
  const picked = pool.pickSlot(state(), snap({ cooling }))
  assert.ok(picked && picked.index >= 3, `standbys must carry a zero-primary collapse, got ${picked && picked.index}`)
})

test("[US-52] the standby budget is measured in concurrency (ceiling), not weight", () => {
  const wide = [
    { index: 1, model: "opencode-go/wide", weight: 1, ceiling: 3 },
    { index: 2, model: "google/sa", weight: 1, standby: true },
    { index: 3, model: "google/sb", weight: 1, standby: true },
    { index: 4, model: "google/sc", weight: 1, standby: true },
  ]
  const wideState = { slots: wide, catalog: new Map(), quarantine: new Map() }
  const cooling = { "opencode-go/wide": { until: Date.now() + 2 * HOUR, reason: "quota" } }
  const list = pool.pickSlots(wideState, snap({ cooling }))
  assert.equal(list.length, 3, `a ceiling-3 primary must fund three standbys, got ${list.length}`)
})

test("[US-52] poolPass agrees with pickSlot when a standby is active", () => {
  const cooling = { "opencode-go/p2": { until: Date.now() + 2 * HOUR, reason: "quota" } }
  assert.notEqual(pool.poolPass(state(), snap({ counts: [[1, 1]], cooling })), "none")
})

test("[US-54] two paid winners produce two lastresort lines after the standbys", () => {
  const scores = {
    generatedAt: new Date().toISOString(),
    providers: [],
    selection: Array.from({ length: 10 }, (_, i) => ({ model: `opencode-go/p${i + 1}`, weight: 4 })),
    paidReserve: {
      winners: [
        { model: "opencode-go/cheap1", weight: 2, context: 200000 },
        { model: "opencode-go/cheap2", weight: 2, context: 200000 },
      ],
    },
  }
  const built = buildPool({ scores, currentPoolText: "# pool\n", paidReserve: true })
  const paid = built.text.split("\n").filter((line) => /lastresort/.test(line))
  assert.equal(paid.length, 2, "two paid winners must produce two lastresort lines")
  assert.ok(paid[0].includes("opencode-go/cheap1") && paid[0].includes("  2"), `first paid line must be weight 2, got ${paid[0]}`)
  assert.ok(paid[1].includes("opencode-go/cheap2"), `second paid line must be the runner-up, got ${paid[1]}`)
})

test("[US-54] paid budget is cents/slot/hour, default OFF, per-slot and rolling", () => {
  assert.equal(pool.normalizePaidCents(undefined), 0, "absent is disabled (opt-in)")
  assert.equal(pool.normalizePaidCents(false), 0, "false disables")
  assert.equal(pool.normalizePaidCents(true), 5, "legacy true enables at 5c/slot")
  assert.equal(pool.normalizePaidCents(0), 0, "0 disables")
  assert.equal(pool.normalizePaidCents(7.5), 7.5)
  assert.equal(pool.normalizePaidCents(-3), 0, "negative clamps to disabled")
  assert.equal(pool.normalizePaidCents("5"), 0, "a non-numeric value is disabled")
  assert.equal(pool.paidBudgetCents(5, 2), 10, "two slots at 5c = 10c/hour")
  assert.equal(pool.paidBudgetCents(5, 0), 0)
  // Hand-computed: 1.5M input @ $3/1M = $4.50, 0.5M output @ $15/1M = $7.50 → $12 = 1200c.
  assert.equal(
    pool.paidCostCents({ inputTokens: 1_500_000, outputTokens: 500_000, inputPrice: 3, outputPrice: 15 }),
    1200,
    "price units are dollars per 1M, result in cents",
  )
  assert.equal(
    pool.paidCostCents({ inputTokens: 1, outputTokens: 1, inputPrice: Number.NaN, outputPrice: 1 }),
    undefined,
    "a missing price is not a cost",
  )
  // Reasoning tokens are billed as output and included in the charge.
  const usage = pool.assistantUsage([
    { info: { role: "assistant", providerID: "opencode-go", modelID: "paid", tokens: { input: 100, output: 10, reasoning: 5 } } },
    { info: { role: "assistant", providerID: "opencode-go", modelID: "paid", tokens: { input: 50, output: 20 } } },
    { info: { role: "user", tokens: { input: 999 } } },
  ])
  assert.equal(usage.input, 150, "assistant input tokens are summed once")
  assert.equal(usage.output, 35, "output + reasoning are summed")
  assert.equal(usage.models.has("opencode-go/paid"), true, "the charged models are reported for verification")

  const one = buildPool({
    scores: {
      generatedAt: new Date().toISOString(),
      providers: [],
      selection: Array.from({ length: 10 }, (_, i) => ({ model: `opencode-go/p${i + 1}`, weight: 4 })),
      paidReserve: { winners: [{ model: "opencode-go/cheap1", weight: 2, context: 200000 }] },
    },
    currentPoolText: "# pool\n",
  })
  assert.equal(one.text.split("\n").filter((line) => /lastresort/.test(line)).length, 1, "one winner gives one line")

  const dir = mkdtempSync(join(tmpdir(), "paid-spend-"))
  try {
    const a = pool.state({ id: "paid-spend-a", dir })
    const b = pool.state({ id: "paid-spend-b", dir })
    a.dirReady = true
    b.dirReady = true
    const now = Date.now()
    assert.equal(pool.readPaidSpend(a, now).cents, 0)
    pool.recordPaidSpend(a, 3, now)
    pool.recordPaidSpend(b, 2, now)
    assert.equal(pool.readPaidSpend(a, now).cents, 5, "two processes' spend both count (per-pid ledgers)")
    assert.equal(pool.readPaidSpend(a, now + 60 * 60 * 1000).cents, 0, "the rolling hour resets")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("[US-52] trigger 2 quarantines a repeatedly failing model and persists it", () => {
  const now = Date.now()
  assert.equal(pool.shouldQuarantine({ strikes: 4, last: now }), true, "4 strikes within 30m must quarantine")
  assert.equal(pool.shouldQuarantine({ strikes: 3, last: now }), false, "3 strikes must not quarantine")
  assert.equal(
    pool.shouldQuarantine({ strikes: 4, last: now - pool.STRIKE_DECAY_MS - 1 }),
    false,
    "a failure streak older than the decay window must not quarantine",
  )

  const dir = mkdtempSync(join(tmpdir(), "quarantine-"))
  try {
    const s = pool.state({ id: "quarantine-test", dir })
    s.dirReady = true
    pool.writeQuarantine(s, "opencode/p1", { at: now, strikes: 4, reason: "rate-limited" })
    const rebuilt = pool.readQuarantine(s)
    assert.equal(rebuilt.has("opencode/p1"), true, "a written quarantine must be readable")
    assert.equal(pool.isAvailable(s, "opencode/p1", new Map()), false, "a quarantined model must be unavailable")
    rmSync(join(dir, pool.quarantineFile("opencode/p1")), { force: true })
    assert.equal(pool.readQuarantine(s).has("opencode/p1"), false, "deleting the file must lift the quarantine")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("[US-52] a durable failure streak survives probe re-admission", () => {
  const dir = mkdtempSync(join(tmpdir(), "failure-streak-"))
  try {
    const s = pool.state({ id: "streak-test", dir })
    s.dirReady = true
    s.slots = [{ index: 1, model: "opencode/p1", weight: 1 }]
    for (let i = 0; i < 4; i++) {
      pool.recordStrike(s, "opencode/p1", "rate-limit")
      // A probe/preflight answer clears limit.<model>.json (and its strikes);
      // the durable streak must survive so repeated failures still quarantine.
      pool.clearCooldowns(s, ["opencode/p1"])
      assert.equal(pool.readLimits(s).size, 0, "the cooldown window is cleared")
    }
    const streak = pool.readFailureStreaks(s).get("opencode/p1")
    assert.equal(streak?.count, 4, `the streak must survive four cooldown clears, got ${JSON.stringify(streak)}`)
    assert.equal(pool.shouldQuarantine({ strikes: streak.count, last: streak.last }), true, "4 failures within 30m must quarantine")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("[US-52] probe lift keeps strikes so the next failure escalates and reaches quarantine", () => {
  const dir = mkdtempSync(join(tmpdir(), "lift-cooling-"))
  try {
    const s = pool.state({ id: "lift-test", dir })
    s.dirReady = true
    s.slots = [{ index: 1, model: "opencode/p1", weight: 1 }]
    const now = Date.now()
    const first = pool.recordStrike(s, "opencode/p1", "rate-limit")
    assert.equal(first.strikes, 1, "the first failure is strike 1")
    const firstSecs = Math.round((first.until - now) / 1000)
    pool.liftCooling(s, "opencode/p1")
    assert.equal(pool.readLimits(s).size, 0, "liftCooling ends the cooling window")
    assert.equal(s.strikes.get("opencode/p1")?.strikes, 1, "liftCooling keeps the strike record")
    const second = pool.recordStrike(s, "opencode/p1", "rate-limit")
    assert.equal(second.strikes, 2, `the next failure must escalate to strike 2, got ${second.strikes}`)
    const secondSecs = Math.round((second.until - now) / 1000)
    assert.ok(secondSecs >= firstSecs + 899, `strike 2 must double the quota window (~30m): ${firstSecs}s -> ${secondSecs}s`)
    // Four strikes inside 30m are reachable even when each cooldown is lifted.
    for (let i = 0; i < 2; i++) {
      pool.liftCooling(s, "opencode/p1")
      pool.recordStrike(s, "opencode/p1", "rate-limit")
    }
    const four = s.strikes.get("opencode/p1")
    assert.equal(four?.strikes, 4, `four failures must reach strike 4, got ${four?.strikes}`)
    assert.equal(pool.shouldQuarantine(four), true, "4 strikes inside 30m must quarantine")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("[US-52] coolUnavailable escalates and counts toward quarantine", () => {
  const dir = mkdtempSync(join(tmpdir(), "unavailable-escalate-"))
  try {
    const s = pool.state({ id: "unavailable-test", dir })
    s.dirReady = true
    s.slots = [{ index: 1, model: "opencode/p1", weight: 1 }]
    const windows = []
    for (let i = 1; i <= 4; i++) {
      const rec = pool.coolUnavailable(s, "opencode/p1")
      windows.push(Math.round((rec.until - rec.last) / 1000))
      assert.equal(rec.strikes, i, `outage #${i} must be strike ${i}, got ${rec.strikes}`)
    }
    assert.deepEqual(windows, [60, 120, 240, 480], `unavailable must double 60s->2m->4m->8m, got ${windows.join(", ")}`)
    assert(pool.shouldQuarantine(s.strikes.get("opencode/p1")), "4 outages inside 30m must count toward quarantine")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("[US-52] a quarantine expires after its TTL and clearQuarantine deletes it", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarantine-ttl-"))
  try {
    const s = pool.state({ id: "quarantine-ttl", dir })
    s.dirReady = true
    const now = Date.now()
    pool.writeQuarantine(s, "opencode/stale", { at: now - pool.QUARANTINE_TTL_MS - 1, strikes: 4, reason: "rate-limited" })
    const staleFile = join(dir, pool.quarantineFile("opencode/stale"))
    assert.equal(pool.readQuarantine(s).has("opencode/stale"), false, "a quarantine older than the TTL must not be read")
    assert.equal(existsSync(staleFile), false, "the stale quarantine file must be cleaned up")
    assert.equal(pool.isAvailable(s, "opencode/stale", new Map()), true, "a stale quarantine must not block routing")

    pool.writeQuarantine(s, "opencode/one", { at: now, strikes: 4, reason: "rate-limited" })
    pool.writeQuarantine(s, "opencode/two", { at: now, strikes: 4, reason: "rate-limited" })
    const cleared = pool.clearQuarantine(s, ["opencode/one"])
    assert.deepEqual(cleared, ["opencode/one"], "clearQuarantine reports what it cleared")
    assert.equal(existsSync(join(dir, pool.quarantineFile("opencode/one"))), false, "the named quarantine file must be deleted")
    assert.equal(existsSync(join(dir, pool.quarantineFile("opencode/two"))), true, "other quarantines must remain")
    assert.equal(pool.isAvailable(s, "opencode/one", new Map()), true, "the cleared model is routable again")
    assert.equal(pool.isAvailable(s, "opencode/two", new Map()), false, "the remaining model is still quarantined")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("[US-58] survival mode shortens the quarantine TTL", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarantine-survival-"))
  try {
    const s = pool.state({ id: "quarantine-survival", dir })
    s.dirReady = true
    const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000
    pool.writeQuarantine(s, "opencode/two-hours", { at: twoHoursAgo, strikes: 4, reason: "rate-limited" })
    assert.equal(pool.readQuarantine(s).has("opencode/two-hours"), true, "inside the normal 6h TTL the quarantine remains")
    s.survival = true
    assert.equal(pool.readQuarantine(s).has("opencode/two-hours"), false, "survival mode expires it once it is older than 1h")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("[US-54] paid reservation grows with the estimated context cost", () => {
  assert.equal(pool.paidReservationCents(5, {}), 5, "no prices/context keeps the nominal per-slot allowance")
  const small = pool.paidReservationCents(5, { paidInput: 0.07, paidOutput: 0.281 }, 10_000)
  assert.equal(small, 5, "a small prompt stays at the nominal allowance")
  const large = pool.paidReservationCents(5, { paidInput: 0.07, paidOutput: 0.281 }, 1_000_000)
  assert.ok(large > 5, `a large-context paid spawn must reserve more than 5¢, got ${large}`)
})

test("[US-58] overflow prefers a different provider when loads tie", () => {
  const custom = [
    { index: 1, model: "p/a", weight: 1 },
    { index: 2, model: "p/b", weight: 1 },
    { index: 3, model: "q/c", weight: 1 },
  ]
  const customState = { slots: custom, catalog: new Map(), quarantine: new Map() }
  const picked = pool.pickSlot(customState, snap({ counts: [[1, 1], [2, 1], [3, 1]] }))
  assert.equal(picked?.index, 3, `all loads are equal, so overflow must pick the less-loaded provider q, got ${picked?.index}`)
})
