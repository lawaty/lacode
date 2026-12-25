import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { buildPoolSidebarSnapshot, loadPoolSidebar } from "../src/lib/pool-sidebar.ts"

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
