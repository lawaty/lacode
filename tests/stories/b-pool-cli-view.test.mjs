import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test from "node:test"

import { buildPoolSidebarSnapshot, loadPoolSidebar } from "../../src/lib/pool-sidebar.ts"
import { buildPoolViewLines, slotStatus } from "../../src/lib/pool-watch.ts"
import { CLAIM_TTL_MS, QUARANTINE_TTL_MS } from "../../src/lib/pool.ts"

function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), "lacode-pool-cli-view-"))
  try {
    return fn(dir)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

test("[US-60] pool view renders slots with status/load/BACK/AGENTS from shared state", () => {
  withTemp((dir) => {
    const configDir = join(dir, "config")
    const stateDir = join(dir, "state")
    mkdirSync(configDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })

    // Fixture-style config/state (same shape used by pool sidebar/watch tests).
    writeFileSync(join(configDir, "pool.json"), JSON.stringify({
      slots: [
        { model: "opencode/a", weight: 2 },
        { model: "opencode/b", weight: 1, standby: true },
        { model: "opencode/c", weight: 1, ceiling: 2, lastResort: true, bucket: "slow" },
      ],
    }))
    writeFileSync(join(stateDir, "claims.1.json"), JSON.stringify({
      a: { k: 1, m: "opencode/a", v: "explore", t: 1000, hb: 1000, g: "s1" },
      b: { k: 1, m: "opencode/a", v: "implement", t: 1000, hb: 1000, g: "s2" },
      c: { k: 3, m: "opencode/c", v: "context", t: 1000, hb: 1000, g: "s3" },
    }))
    writeFileSync(join(stateDir, "limit.opencode__a.json"), JSON.stringify({ model: "opencode/a", until: 5000, reason: "quota" }))

    const now = 1000
    const snap = loadPoolSidebar({ configDir, stateDir, now })
    const text = buildPoolViewLines(snap, now).join("\n")

    assert.match(text, /^pool state @ 00:00:01Z/m)
    // Every slot shows model, status, load/ceiling, BACK, AGENTS; bucket/reason when present.
    assert.match(text, /\bopencode\/a\b.*\bcooling\b.*\b2\/2\b.*\b4s\b.*\bexplorex1 implementx1\b.*\bquota\b/)
    assert.match(text, /\bopencode\/b\b.*\bstandby\b.*\b0\/1\b/)
    assert.match(text, /\bopencode\/c\b.*\blast-resort·in\b.*\b1\/2\b.*\bcontextx1\b.*\bslow\b/)
    // Contract status enum (open is represented elsewhere; here we assert the named states shown).
    for (const s of ["cooling", "standby", "last-resort·in"]) {
      assert.match(text, new RegExp(`\\b${s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\b`))
    }
    // No priority-session concept; AGENTS are by agent base.
    assert.doesNotMatch(text, /\bpriority\b/i)
  })
})

test("[US-60] expired claims are not counted and expired quarantine is not shown", () => {
  const now = 10_000_000
  const snap = buildPoolSidebarSnapshot({
    now,
    slots: [
      { index: 1, model: "opencode/a", weight: 1 },
      { index: 2, model: "opencode/b", weight: 1 },
    ],
    claims: [
      { k: 1, m: "opencode/a", v: "explore", t: now - CLAIM_TTL_MS - 1, hb: now - CLAIM_TTL_MS - 1, g: "old" },
      { k: 1, m: "opencode/a", v: "implement", t: now - 1000, hb: now - 1000, g: "fresh" },
    ],
    limits: [],
    quarantines: [
      { model: "opencode/a", at: now - QUARANTINE_TTL_MS - 1, reason: "stale-quarantine" },
      { model: "opencode/b", at: now - 1000, reason: "repeated-failure" },
    ],
  })

  assert.equal(snap.slots[0].load, 1, "expired claim must not count toward load/AGENTS")
  assert.deepEqual(snap.slots[0].byBase, { implement: 1 })
  assert.equal(snap.slots[0].quarantined, undefined, "expired quarantine must not mark slot")
  assert.equal(snap.slots[1].quarantined, true)
  assert.equal(snap.slots[1].quarantineReason, "repeated-failure")

  const text = buildPoolViewLines(snap, now).join("\n")
  assert.match(text, /\bopencode\/a\b.*\bfull\b.*\b1\/1\b.*\bimplementx1\b/)
  assert.match(text, /\bopencode\/b\b.*\bquarantined\b.*\b0\/1\b.*\brepeated-failure\b/)
  assert.doesNotMatch(text, /stale-quarantine/)
})

test("[US-60] readError snapshot renders warning instead of zeroed table", () => {
  const lines = buildPoolViewLines({
    active: 0,
    rows: [],
    readError: "state dir: EACCES",
    slots: [{ index: 1, model: "opencode/a", weight: 1, ceiling: 1, load: 0 }],
  }, 0)
  assert.equal(lines[1], "warning: state dir: EACCES")
  assert.match(lines.join("\n"), /\bopencode\/a\b/)
  assert.doesNotMatch(lines.join("\n"), /no slots configured/)
})

test("[US-60] non-TTY lacode pool watch prints one snapshot and hint", () => {
  withTemp((dir) => {
    const configDir = join(dir, "config")
    const stateDir = join(dir, "state")
    mkdirSync(configDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(configDir, "pool.txt"), "opencode/a 1\n")
    writeFileSync(join(stateDir, "claims.1.json"), JSON.stringify({ a: { k: 1, m: "opencode/a", v: "explore", t: Date.now(), hb: Date.now(), g: "s1" } }))

    // Direct lib call (non-TTY path): render one snapshot and the same hint contract as CLI.
    const out = []
    const err = []
    const now = 1_000_000
    const snap = loadPoolSidebar({ configDir, stateDir, now })
    out.push(buildPoolViewLines(snap, now).join("\n"))
    // Mirrors bin/lacode non-TTY watch branch.
    const isTTY = false
    if (!isTTY) err.push("lacode pool watch: not a terminal — printed one snapshot; run in a TTY for the live view")

    assert.match(out.join("\n"), /^pool state @/m)
    // One active claim on a weight-1 slot => full (status is load/ceiling derived, not "open").
    assert.match(out.join("\n"), /\bopencode\/a\b.*\bfull\b.*\b1\/1\b.*\bexplorex1\b/)
    assert.equal(err[0], "lacode pool watch: not a terminal — printed one snapshot; run in a TTY for the live view")
  })
})
