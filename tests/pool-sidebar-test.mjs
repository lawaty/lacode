import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { buildPoolSidebarSnapshot, loadPoolSidebar } from "../src/lib/pool-sidebar.ts"
import { CLAIM_TTL_MS, LONG_COOLDOWN_MS, QUARANTINE_TTL_MS, UNBOUND_CLAIM_MS } from "../src/lib/pool.ts"

function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), "lacode-pool-sidebar-"))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("buildPoolSidebarSnapshot counts load per slot and formats rows", () => {
  const snap = buildPoolSidebarSnapshot({
    now: 1000,
    slots: [
      { index: 1, model: "opencode/a", weight: 2 },
      { index: 2, model: "opencode/b", weight: 1, ceiling: 3, standby: true },
      { index: 3, model: "opencode/c", weight: 1, lastResort: true },
    ],
    claims: [
      { k: 1, m: "opencode/a" },
      { k: 1, m: "opencode/a" },
      { k: 2, m: "opencode/b" },
      { k: 99, m: "nope" }, // unknown slot index ignored for load display
      { nope: true },
      null,
    ],
    limits: [],
    quarantines: [],
  })

  assert.equal(snap.active, 2)
  assert.deepEqual(snap.slots.map((s) => ({ index: s.index, load: s.load, ceiling: s.ceiling })), [
    { index: 1, load: 2, ceiling: 2 },
    { index: 2, load: 1, ceiling: 3 },
    { index: 3, load: 0, ceiling: 1 },
  ])
  assert.deepEqual(snap.rows, [
    "1 opencode/a 2/2",
    "2 opencode/b 1/3 [standby]",
    "3 opencode/c 0/1 [last-resort]",
  ])
})

test("buildPoolSidebarSnapshot marks active cooling and ignores expired/malformed limits", () => {
  const snap = buildPoolSidebarSnapshot({
    now: 1000,
    slots: [{ index: 1, model: "opencode/a", weight: 1 }, { index: 2, model: "opencode/b", weight: 1 }],
    claims: [],
    limits: [
      { model: "opencode/a", until: 5000, reason: "rate-limit" },
      { model: "opencode/b", until: 500, reason: "old" },
      { model: "opencode/missing", until: 5000, reason: "x" },
      { until: 5000, reason: "no-model" },
      "garbage",
    ],
    quarantines: [],
  })

  assert.deepEqual(snap.slots[0], {
    index: 1,
    model: "opencode/a",
    weight: 1,
    ceiling: 1,
    load: 0,
    coolingUntil: 5000,
    coolingReason: "rate-limit",
  })
  assert.equal(snap.slots[1].coolingUntil, undefined)
  assert.match(snap.rows[0], /1 opencode\/a 0\/1 cooling$/)
  assert.doesNotMatch(snap.rows[1], /cooling/)
})


test("buildPoolSidebarSnapshot arms standby when primary is long-cooling or blocked, not when healthy", () => {
  const now = 1000
  const longCooling = buildPoolSidebarSnapshot({
    now,
    slots: [
      { index: 1, model: "opencode/p", weight: 1 },
      { index: 2, model: "opencode/s", weight: 1, standby: true },
    ],
    claims: [],
    limits: [{ model: "opencode/p", until: now + LONG_COOLDOWN_MS, reason: "quota" }],
    quarantines: [],
  })
  assert.equal(longCooling.slots[1].standbyArmed, true)

  const healthy = buildPoolSidebarSnapshot({
    now,
    slots: [
      { index: 1, model: "opencode/p", weight: 2 },
      { index: 2, model: "opencode/s", weight: 1, standby: true },
    ],
    claims: [],
    limits: [],
    quarantines: [],
  })
  assert.equal(healthy.slots[1].standbyArmed, undefined)
  assert.equal("standbyArmed" in healthy.slots[1], false)

  const saturatedPrimary = buildPoolSidebarSnapshot({
    now,
    slots: [
      { index: 1, model: "opencode/p", weight: 1, ceiling: 1 },
      { index: 2, model: "opencode/s", weight: 1, standby: true },
    ],
    claims: [{ k: 1, m: "opencode/p", t: now, hb: now, g: "s1" }],
    limits: [],
    quarantines: [],
  })
  assert.equal(saturatedPrimary.slots[1].standbyArmed, true)
})
test("buildPoolSidebarSnapshot marks quarantined models and keeps malformed entries out", () => {
  const snap = buildPoolSidebarSnapshot({
    now: 1000,
    slots: [
      { index: 2, model: "opencode/b", weight: 1 },
      { index: 1, model: "opencode/a", weight: 1 },
      { index: "x", model: "opencode/bad", weight: 1 },
      { index: 3, model: "badmodel", weight: 1 },
    ],
    claims: [{ k: 1 }, { k: "1" }, {}],
    limits: [],
    quarantines: [{ model: "opencode/b" }, { nope: true }, 1],
  })

  assert.deepEqual(snap.slots.map((s) => s.index), [1, 2])
  assert.equal(snap.slots[0].load, 1)
  assert.equal(snap.slots[1].quarantined, true)
  assert.equal(snap.rows[1], "2 opencode/b 0/1 quarantined")
})

test("loadPoolSidebar reads config/state dirs and ignores missing or invalid files", () => {
  withTemp((dir) => {
    const configDir = join(dir, "config")
    const stateDir = join(dir, "state")
    mkdirSync(configDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })

    writeFileSync(join(configDir, "pool.txt"), [
      "# comment",
      "opencode/a 2",
      "opencode/b 1",
      "",
    ].join("\n"))

    // Two claim files across processes; malformed claim file ignored.
    writeFileSync(join(stateDir, "claims.1.json"), JSON.stringify({ a: { k: 1, m: "opencode/a" }, b: { k: 2, m: "opencode/b" } }))
    writeFileSync(join(stateDir, "claims.2.json"), JSON.stringify({ c: { k: 1, m: "opencode/a" } }))
    writeFileSync(join(stateDir, "claims.bad.json"), "{not json")

    writeFileSync(join(stateDir, "limit.opencode__a.json"), JSON.stringify({ model: "opencode/a", until: 9999999999999, reason: "quota" }))
    writeFileSync(join(stateDir, "limit.bad.json"), "{not json")
    writeFileSync(join(stateDir, "quarantine.opencode__b.json"), JSON.stringify({ model: "opencode/b", at: 1, strikes: 4, reason: "repeated" }))
    writeFileSync(join(stateDir, "quarantine.bad.json"), "null")

    // Non-matching files should be ignored.
    writeFileSync(join(stateDir, "note.txt"), "hello")
    writeFileSync(join(stateDir, "limit.something.json.tmp"), "{}")

    const snap = loadPoolSidebar({ configDir, stateDir, now: 1000 })

    assert.deepEqual(snap.slots.map((s) => [s.index, s.model, s.load, s.coolingReason, s.quarantined]), [
      [1, "opencode/a", 2, "quota", undefined],
      [2, "opencode/b", 1, undefined, true],
    ])
    assert.deepEqual(snap.rows, [
      "1 opencode/a 2/2 cooling",
      "2 opencode/b 1/1 quarantined",
    ])
    assert.equal(snap.active, 2)
  })
})

test("loadPoolSidebar returns empty snapshot when no slots resolve or dirs are missing", () => {
  withTemp((dir) => {
    const configDir = join(dir, "empty-config")
    mkdirSync(configDir, { recursive: true })
    // no pool.txt / pool.json
    const snap = loadPoolSidebar({ configDir, stateDir: join(dir, "missing-state"), now: 1000 })
    assert.deepEqual(snap, { slots: [], rows: [], active: 0 })
  })
})

test("loadPoolSidebar never throws on malformed state dir contents", () => {
  withTemp((dir) => {
    const configDir = join(dir, "config")
    const stateDir = join(dir, "state")
    mkdirSync(configDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(configDir, "pool.json"), JSON.stringify({ slots: [{ model: "opencode/a", weight: 1 }] }))
    // Make claims dir entry a directory-like edge case by writing a file with valid prefix but weird JSON.
    writeFileSync(join(stateDir, "claims.1.json"), JSON.stringify([1, 2, 3]))
    writeFileSync(join(stateDir, "limit.x.json"), JSON.stringify({ model: "opencode/a", until: 2000 }))
    writeFileSync(join(stateDir, "quarantine.x.json"), JSON.stringify({ model: "opencode/a" }))

    const snap = loadPoolSidebar({ configDir, stateDir, now: 1000 })
    assert.equal(snap.slots.length, 1)
    assert.equal(snap.slots[0].load, 0) // array-shaped claims file ignored safely
    assert.equal(snap.slots[0].coolingUntil, 2000)
    assert.equal(snap.slots[0].quarantined, true)
  })
})

test("buildPoolSidebarSnapshot preserves bucket and computes byBase per slot; rows unchanged", () => {
  const snapshot = {
    now: 1000,
    slots: [
      { index: 1, model: "opencode/a", weight: 2, bucket: "fast" },
      { index: 2, model: "opencode/b", weight: 1 },
    ],
    claims: [
      { k: 1, m: "opencode/a", v: "implement" },
      { k: 1, m: "opencode/a", v: "explore" },
      { k: 1, m: "opencode/a", v: "implement" },
      { k: 1, m: "opencode/a" }, // contributes to load, not byBase
      { k: 2, m: "opencode/b" }, // no v -> no byBase for slot 2
      { k: 2, m: "opencode/b", v: "" }, // empty v ignored
    ],
    limits: [],
    quarantines: [],
  }

  const snap = buildPoolSidebarSnapshot(snapshot)

  assert.deepEqual(snapshot.slots.map((s) => s.index), [1, 2], "input not mutated")
  assert.equal(snap.slots[0].bucket, "fast")
  assert.equal(snap.slots[1].bucket, undefined)
  assert.deepEqual(snap.slots[0].byBase, { implement: 2, explore: 1 })
  assert.equal("byBase" in snap.slots[1], false, "byBase omitted when no claim has v")
  assert.equal(snap.slots[0].load, 4)
  assert.equal(snap.slots[1].load, 2)

  // rows format unchanged (no bucket/byBase leak)
  assert.deepEqual(snap.rows, [
    "1 opencode/a 4/2",
    "2 opencode/b 2/1",
  ])
})

test("buildPoolSidebarSnapshot drops stale claims but keeps fresh and tr-bound claims", () => {
  const now = 1_000_000
  const snap = buildPoolSidebarSnapshot({
    now,
    slots: [{ index: 1, model: "opencode/a", weight: 2 }, { index: 2, model: "opencode/b", weight: 1 }],
    claims: [
      { k: 1, m: "opencode/a", v: "implement", t: now - CLAIM_TTL_MS - 1, hb: now - CLAIM_TTL_MS - 1, g: "s1" }, // stale
      { k: 1, m: "opencode/a", v: "explore", t: now - 1000, hb: now - 1000, g: "s2" }, // fresh
      { k: 1, m: "opencode/a", v: "implement", t: now - CLAIM_TTL_MS - 5000, hb: now - CLAIM_TTL_MS - 5000, g: "s3", tr: now - 5000 }, // old but tool-running
      { k: 2, m: "opencode/b", v: "context", t: now - UNBOUND_CLAIM_MS - 1 }, // unbound (no g) and old
    ],
    limits: [],
    quarantines: [],
  })

  assert.equal(snap.slots[0].load, 2)
  assert.deepEqual(snap.slots[0].byBase, { explore: 1, implement: 1 })
  assert.equal(snap.slots[1].load, 0)
  assert.equal("byBase" in snap.slots[1], false)
  assert.equal(snap.active, 1)
})

test("buildPoolSidebarSnapshot keeps claims lacking t (no fabricated expiry)", () => {
  const snap = buildPoolSidebarSnapshot({
    now: 1_000_000,
    slots: [{ index: 1, model: "opencode/a", weight: 1 }],
    claims: [{ k: 1, m: "opencode/a", v: "implement" }],
    limits: [],
    quarantines: [],
  })

  assert.equal(snap.slots[0].load, 1)
  assert.deepEqual(snap.slots[0].byBase, { implement: 1 })
})

test("buildPoolSidebarSnapshot filters expired quarantine and exposes reason for fresh one", () => {
  const now = 10_000_000
  const snap = buildPoolSidebarSnapshot({
    now,
    slots: [
      { index: 1, model: "opencode/a", weight: 1 },
      { index: 2, model: "opencode/b", weight: 1 },
    ],
    claims: [],
    limits: [],
    quarantines: [
      { model: "opencode/a", at: now - QUARANTINE_TTL_MS - 1, reason: "repeated" }, // expired
      { model: "opencode/b", at: now - 1000, reason: "repeated-failure" }, // fresh
    ],
  })

  assert.equal(snap.slots[0].quarantined, undefined)
  assert.equal(snap.slots[0].quarantineReason, undefined)
  assert.equal(snap.slots[1].quarantined, true)
  assert.equal(snap.slots[1].quarantineReason, "repeated-failure")
  assert.deepEqual(snap.rows, [
    "1 opencode/a 0/1",
    "2 opencode/b 0/1 quarantined",
  ])
})

test("loadPoolSidebar surfaces non-ENOENT state-dir read errors but still returns slots", () => {
  withTemp((dir) => {
    const configDir = join(dir, "config")
    const stateDir = join(dir, "state-as-file")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, "pool.txt"), "opencode/a 1\n")
    // Make stateDir a regular file so readdirSync fails with ENOTDIR (not ENOENT).
    writeFileSync(stateDir, "not a directory")

    const snap = loadPoolSidebar({ configDir, stateDir, now: 1000 })

    assert.equal(snap.slots.length, 1)
    assert.equal(snap.slots[0].model, "opencode/a")
    assert.equal(snap.slots[0].load, 0)
    assert.equal(typeof snap.readError, "string")
    assert.match(snap.readError, /state-as-file/)
    assert.match(snap.readError, /ENOTDIR|EACCES|EPERM|not a directory|directory/i)
  })
})

test("loadPoolSidebar keeps ENOENT state dir readError-free", () => {
  withTemp((dir) => {
    const configDir = join(dir, "config")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, "pool.txt"), "opencode/a 1\n")

    const snap = loadPoolSidebar({ configDir, stateDir: join(dir, "missing-state"), now: 1000 })

    assert.equal(snap.slots.length, 1)
    assert.equal(snap.readError, undefined)
  })
})

test("loadPoolSidebar surfaces unreadable config file as readError", () => {
  withTemp((dir) => {
    const configDir = join(dir, "config")
    const stateDir = join(dir, "state")
    mkdirSync(configDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    // pool.txt exists but is a directory => readFileSync throws (EISDIR), not ENOENT.
    mkdirSync(join(configDir, "pool.txt"), { recursive: true })

    const snap = loadPoolSidebar({ configDir, stateDir, now: 1000 })

    assert.deepEqual(snap.slots, [])
    assert.equal(snap.rows.length, 0)
    assert.equal(typeof snap.readError, "string")
    assert.match(snap.readError, /pool\.txt/)
  })
})
