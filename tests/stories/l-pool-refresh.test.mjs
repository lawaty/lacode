// Epic L -- pool refresh reliability.
//
//   US-39  the 12-hour refresh completes, retries what can recover, and never
//          lets a partial scan shrink the pool
//
// The story exists because a daily scan was killed by a reboot mid-run and
// `Persistent=true` did not retry it: systemd records the trigger when the
// service starts, not when it succeeds. These tests pin the replacement:
// a 12-hour calendar plus a missed-slot catch-up, a bounded scan that keeps the
// previous rows it did not reach, a transient retry, and a lock so a retry
// cannot race the scheduled run.

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { SYNTHETIC_RETRY_MS, parsePoolSlots, poolStructureValid, selectPool, selectStandbys } from "../../scripts/pool-selection.mjs"
import { SCORES_TTL_MS, buildPool, canaryFallbackPlan, clearAnsweredQuarantine, degradedRetryDelay, poolSlotCount, quarantineEntries, refreshPlan, renderTimerUnits, scoresFresh, shouldKeepPool } from "../../scripts/refresh-pool.mjs"
import { statusDegradedProviders } from "../../scripts/provider-status.mjs"

const runtimePool = await import("../../src/lib/pool.ts")

const NOW = Date.parse("2026-11-10T20:00:00.000Z")

const provider = (name, rows, extra = {}) => ({ provider: name, error: null, rows, ...extra })
const ok = (model, score, context) => ({ model, ok: true, score, context })
const fail = (model, reason, extra = {}) => ({ model, ok: false, score: null, context: 200000, reason, ...extra })

/** A full field: enough other providers that a pool without a reserve fills all 10. */
const makeProviders = () => [
  provider("opencode-go", [
    ok("opencode-go/a", 96, 1048576),
    ok("opencode-go/b", 95, 1048576),
    ok("opencode-go/c", 94, 262144),
  ]),
  provider("opencode", [ok("opencode/zen", 93, 1048576), ok("opencode/zen-2", 92, 1048576)]),
  provider("google", [ok("google/small", 92, 131072), ok("google/large", 91, 1048576)]),
  provider("groq", [ok("groq/a", 90, 131072), ok("groq/b", 89, 131072)]),
  provider("mistral", [ok("mistral/a", 88, 262144)]),
  provider("console-openrouter", [ok("console-openrouter/a", 87, 131072), ok("console-openrouter/b", 86, 1048576)]),
  provider("openrouter", [ok("openrouter/a", 85, 131072), ok("openrouter/b", 84, 1048576)]),
]

test("[US-39] the installed timer runs every 12 hours and catches a missed slot", () => {
  const units = renderTimerUnits({
    nodePath: "/usr/bin/node",
    scriptPath: "/repo/scripts/refresh-pool.mjs",
    home: "/home/tester",
  })
  assert.match(units.timer, /OnCalendar=\*-\*-\* 00\/12:00:00/, units.timer)
  assert.ok(!units.timer.includes("OnStartupSec"), "a boot scan on a cold network is not forced")
  assert.match(units.timer, /Persistent=true/, units.timer)
  assert.match(units.service, /TimeoutStartSec=infinity/, units.service)
})

test("[US-39] a partial scan keeps previous rows for unscanned and truncated providers", () => {
  const previous = makeProviders()

  // A targeted scan of only opencode-go: every other provider is unscanned.
  const onlyGo = [previous[0]]
  const unscanned = selectPool({ providers: onlyGo, previousProviders: previous, now: NOW })
  assert.ok(
    unscanned.selection.some((row) => row.model === "google/small"),
    `an unscanned provider must keep its previous rows, got ${unscanned.selection.map((r) => r.model).join(", ")}`,
  )

  // The budget stopped google mid-provider: it has no rows, but it is not gone.
  const truncated = makeProviders().map((entry) =>
    entry.provider === "google" ? { ...entry, truncated: true, rows: [] } : entry,
  )
  const kept = selectPool({ providers: truncated, previousProviders: previous, now: NOW })
  assert.ok(
    kept.selection.some((row) => row.model.startsWith("google/")),
    `a truncated provider must keep its previous rows, got ${kept.selection.map((r) => r.model).join(", ")}`,
  )
})

test("[US-39] a transient failure keeps the last measured score and schedules a 45-minute retry", () => {
  const previous = makeProviders()
  const current = makeProviders().map((entry) => ({
    ...entry,
    rows: entry.rows.map((row) => (row.model === "opencode-go/a" ? fail(row.model, "timeout after 45000ms") : row)),
  }))
  const { selection, retry } = selectPool({ providers: current, previousProviders: previous, now: NOW })
  assert.ok(
    selection.some((row) => row.model === "opencode-go/a"),
    "the last measured score must keep a model through a transient failure",
  )
  assert.ok(retry, "a transient failure must schedule a retry")
  assert.equal(retry.after, new Date(NOW + SYNTHETIC_RETRY_MS).toISOString())
})

test("[US-39] a permanent failure is not retried and does not fall back", () => {
  const previous = makeProviders()
  const current = makeProviders().map((entry) => ({
    ...entry,
    rows: entry.rows.map((row) => (row.model === "opencode-go/a" ? fail(row.model, "not served: 404") : row)),
  }))
  const { selection, retry } = selectPool({ providers: current, previousProviders: previous, now: NOW })
  assert.ok(!selection.some((row) => row.model === "opencode-go/a"), "a permanent 404 must not fall back")
  assert.equal(retry, undefined, "a permanent failure must not schedule a retry")
})

test("[US-39] a full field reserves up to two zen tail slots at the end", () => {
  const { selection } = selectPool({ providers: makeProviders(), now: NOW })
  const zen = selection.filter((row) => row.model.startsWith("opencode/"))
  assert.equal(zen.length, 2, `up to two zen tail slots, got ${JSON.stringify(zen)}`)
  assert.ok(zen.every((row) => row.bucket === "opencode" && row.weight === 3))
  assert.deepEqual(selection.slice(-2).map((row) => row.model), zen.map((row) => row.model), "zen must be the last slots")
})

test("[US-39] overlapping refreshes serialize, and a dead PID's lock is reclaimed", () => {
  const home = mkdtempSync(join(tmpdir(), "lacode-story-lock-"))
  const conf = join(home, ".config", "lacode")
  mkdirSync(conf, { recursive: true })
  const scores = join(conf, "model-scores.json")
  const pool = join(conf, "pool.txt")
  const lock = join(conf, "refresh.lock")
  writeFileSync(
    scores,
    JSON.stringify({
      generatedAt: new Date(NOW).toISOString(),
      providers: [],
      selection: [{ model: "unit/model", weight: 1 }],
      warnings: [],
    }),
  )
  writeFileSync(pool, "# pool\n")
  mkdirSync(lock)
  writeFileSync(join(lock, "pid"), String(process.pid)) // alive: this test runner

  const script = fileURLToPath(new URL("../../scripts/refresh-pool.mjs", import.meta.url))
  const run = () =>
    spawnSync(process.execPath, [script, "--from-scores", "--scores", scores, "--pool", pool], {
      env: { ...process.env, HOME: home },
      encoding: "utf8",
    })

  const blocked = run()
  assert.equal(blocked.status, 0, blocked.stderr)
  assert.match(blocked.stdout, /already running; skipping/)
  assert.equal(readFileSync(pool, "utf8"), "# pool\n", "a skipped run must not touch the pool")

  writeFileSync(join(lock, "pid"), "2147483647") // dead: no such process
  const reclaimed = run()
  assert.equal(reclaimed.status, 0, reclaimed.stderr)
  assert.match(readFileSync(pool, "utf8"), /unit\/model/, "the reclaimed run must write the pool")

  rmSync(home, { recursive: true, force: true })
})

test("[US-39] a provider-degraded breaker keeps previous rows and is named in warnings", () => {
  const previous = makeProviders()
  const degraded = makeProviders().map((entry) =>
    entry.provider === "google" ? { ...entry, degraded: true, truncated: true, rows: [] } : entry,
  )
  const { selection, warnings } = selectPool({ providers: degraded, previousProviders: previous, now: NOW })
  assert.ok(
    selection.some((row) => row.model.startsWith("google/")),
    `a degraded provider must keep its previous rows, got ${selection.map((r) => r.model).join(", ")}`,
  )
  assert.ok(
    warnings.some((w) => w.includes("google: degraded")),
    `the degraded provider must be named in the warnings, got ${JSON.stringify(warnings)}`,
  )
})

test("[US-40] a two-slot scan never replaces a ten-slot pool", () => {
  const healthy = makeProviders().flatMap((entry) => entry.rows.map((row) => `${row.model}  2`)).join("\n") + "\n"
  const kept = shouldKeepPool({ currentPoolText: `# pool\n${healthy}`, newSlots: ["google/g/a  1", "opencode/zen  2  b:opencode"] })
  assert.equal(kept.keep, true)
  assert.match(kept.reason, /breaks the pool structure|refusing to shrink the pool/)
})

test("[US-41] a failed scan never vacates head or tail: members are retained", () => {
  const current = [
    { model: "opencode-go/a", weight: 4, context: 1048576 },
    { model: "groq/a", weight: 2, context: 131072 },
    { model: "opencode/zen", weight: 2, bucket: "opencode", context: 1048576 },
  ]
  const outage = makeProviders().map((entry) => ({
    ...entry,
    rows: entry.rows.map((row) => (row.model === "opencode-go/a" ? fail(row.model, "timeout after 12000ms") : row)),
  }))
  const { selection } = selectPool({ providers: outage, previousProviders: [], currentSlots: current, now: NOW })
  const models = selection.map((row) => row.model)
  assert.ok(models.includes("opencode-go/a"), `the failed head member must be retained, got ${models.join(", ")}`)
  const head = selection.filter((row) => row.model.startsWith("opencode-go/"))
  assert.deepEqual(head.map((row) => [row.model, row.weight]), [
    ["opencode-go/b", 4],
    ["opencode-go/c", 3],
    ["opencode-go/a", 3],
  ], "fresh healthy head slots win; the failed member fills the remaining head seat")
  assert.ok(selection.find((row) => row.model === "opencode-go/a")?.retained, "retention must be marked")
  assert.ok(selection.slice(-2).every((row) => row.model.startsWith("opencode/")), "the tail must stay last")
})

test("[US-41] a catalogue removal on a clean scan vacates the slot", () => {
  const current = [
    { model: "opencode-go/gone", weight: 4, context: 1048576 },
    { model: "opencode/zen", weight: 2, bucket: "opencode", context: 1048576 },
  ]
  // opencode-go scanned cleanly (rankable rows, no sign of "gone"): the missing
  // model was removed from the catalogue, so it is dropped, not retained.
  const { selection } = selectPool({ providers: makeProviders(), previousProviders: [], currentSlots: current, now: NOW })
  assert.ok(!selection.some((row) => row.model === "opencode-go/gone"), "a removed model must not be retained")
  assert.ok(selection.some((row) => row.model.startsWith("opencode-go/")), "the head is refilled from rankable models")
})

test("[US-41] a hard-dead model is replaced, never retained", () => {
  const current = [
    { model: "opencode-go/a", weight: 4, context: 1048576 },
    { model: "opencode/zen", weight: 2, bucket: "opencode", context: 1048576 },
  ]
  const dead = makeProviders().map((entry) => ({
    ...entry,
    rows: entry.rows.map((row) => (row.model === "opencode-go/a" ? fail(row.model, "not served: 404") : row)),
  }))
  const { selection } = selectPool({ providers: dead, previousProviders: [], currentSlots: current, now: NOW })
  assert.ok(!selection.some((row) => row.model === "opencode-go/a"), "a 404 model must vacate its slot")
})

test("[US-41] the structural verdict names the violation", () => {
  const goodText = [
    "opencode-go/a  4  c:1048576",
    "opencode-go/b  3  c:1048576",
    "opencode-go/c  3  c:262144",
    "google/small  2  c:131072",
    "groq/a  2  c:131072",
    "groq/b  1  c:131072",
    "mistral/a  1  c:262144  b:mistral",
    "console-openrouter/a  1  c:131072  b:console-openrouter",
    "openrouter/a  1  c:131072  b:openrouter",
    "opencode/zen  3  c:1048576  b:opencode",
  ]
  const good = poolStructureValid(goodText)
  assert.equal(good.valid, true)
  const headless = poolStructureValid(["groq/a  2", "opencode/zen  3  b:opencode"])
  assert.equal(headless.valid, false)
  assert.ok(headless.problems.some((p) => p.includes("head")), `head violation must be named, got ${headless.problems.join("; ")}`)
  const tailless = poolStructureValid(["opencode-go/a  4", "groq/a  2"])
  assert.equal(tailless.valid, false)
  assert.ok(tailless.problems.some((p) => p.includes("tail")), `tail violation must be named, got ${tailless.problems.join("; ")}`)
})

test("[US-40] an opencode outage rechecks on the bounded cadence; a sooner reset is honoured", () => {
  const { providers } = statusDegradedProviders({
    status: "degraded",
    components: [
      { service: "inference", status: "operational", reason: "none" },
      { service: "go", status: "operational", reason: "none" },
      { service: "free", status: "degraded", reason: "elevated errors" },
    ],
  })
  assert.deepEqual(providers, ["opencode"])
  assert.equal(degradedRetryDelay(undefined, NOW), 900, "an outage rechecks on the 15-minute cadence")
  assert.equal(
    degradedRetryDelay({ after: new Date(NOW + 6 * 60 * 60 * 1000).toISOString(), models: [] }, NOW),
    900,
    "a reset hours out rechecks on the cadence, not a hard wait",
  )
  assert.equal(
    degradedRetryDelay({ after: new Date(NOW - 60 * 1000).toISOString(), models: [] }, NOW),
    900,
    "a passed reset still rechecks so early recovery is caught",
  )
})

test("[US-40] recovery is always allowed: a fuller scan replaces a thin pool", () => {
  const thin = "# pool\nopencode-go/a  4\nopencode/zen  3  b:opencode\n"
  const fuller = ["opencode-go/a  4", "opencode-go/b  3", "groq/a  2", "groq/b  1", "google/a  1", "opencode/zen  3  b:opencode"]
  assert.equal(shouldKeepPool({ currentPoolText: thin, newSlots: fuller }).keep, false)
  assert.equal(shouldKeepPool({ currentPoolText: "", newSlots: fuller.slice(0, 2) }).keep, false)
})

test("[US-53] a reactive refresh reuses recent scores instead of re-scanning", () => {
  const fresh = {
    generatedAt: new Date(NOW - 2 * 60 * 60 * 1000).toISOString(),
    selection: new Array(10).fill({ model: "x/y" }),
  }
  assert.equal(scoresFresh(fresh, NOW, SCORES_TTL_MS), true, "scores inside the TTL are fresh")
  assert.equal(refreshPlan({ scores: fresh, now: NOW, ttlMs: SCORES_TTL_MS, reason: "capacity" }).scan, false)
  assert.equal(refreshPlan({ scores: fresh, now: NOW, ttlMs: SCORES_TTL_MS, reason: "degraded" }).scan, false)

  const stale = {
    generatedAt: new Date(NOW - (SCORES_TTL_MS + 60_000)).toISOString(),
    selection: fresh.selection,
  }
  assert.equal(scoresFresh(stale, NOW, SCORES_TTL_MS), false, "scores past the TTL are stale")
  assert.equal(refreshPlan({ scores: stale, now: NOW, ttlMs: SCORES_TTL_MS, reason: "capacity" }).scan, true)

  // Membership-correctness and explicit runs always scan, even when fresh.
  for (const reason of ["scheduled", "manual", "model-missing"]) {
    assert.equal(
      refreshPlan({ scores: fresh, now: NOW, ttlMs: SCORES_TTL_MS, reason }).scan,
      true,
      `${reason} must always scan`,
    )
  }
  assert.equal(scoresFresh(fresh, NOW, 0), false, "ttl 0 disables the cache")
})

test("[US-53] a canary miss reuses fresh scores but rescans once they are stale", () => {
  const fresh = {
    generatedAt: new Date(NOW - 30 * 60 * 1000).toISOString(),
    selection: new Array(10).fill({ model: "x/y" }),
  }
  assert.deepEqual(
    canaryFallbackPlan({ canary: true, canaryStands: true, scores: fresh, now: NOW }),
    { scan: false, reuse: false },
    "a healthy canary neither rescans nor needs the score cache",
  )
  assert.deepEqual(
    canaryFallbackPlan({ canary: true, canaryStands: false, scores: fresh, now: NOW }),
    { scan: false, reuse: true },
    "a canary miss with fresh scores reuses them instead of probing the whole catalogue",
  )
  const stale = { ...fresh, generatedAt: new Date(NOW - (SCORES_TTL_MS + 60_000)).toISOString() }
  assert.deepEqual(
    canaryFallbackPlan({ canary: true, canaryStands: false, scores: stale, now: NOW }),
    { scan: true, reuse: false },
    "a canary miss with stale scores must run the full scan",
  )
  assert.deepEqual(
    canaryFallbackPlan({ canary: true, canaryStands: false, scores: undefined, now: NOW }),
    { scan: true, reuse: false },
    "missing scores must scan",
  )
})

test("[US-53] bad or thin score metadata is treated as stale", () => {
  const good = { generatedAt: new Date(NOW).toISOString(), selection: new Array(10).fill({ model: "x/y" }) }
  assert.equal(scoresFresh({ selection: good.selection }, NOW), false, "missing generatedAt must scan")
  assert.equal(scoresFresh({ generatedAt: "not-a-date", selection: good.selection }, NOW), false, "invalid generatedAt must scan")
  assert.equal(
    scoresFresh({ generatedAt: new Date(NOW + 60 * 60 * 1000).toISOString(), selection: good.selection }, NOW),
    false,
    "a future generatedAt must scan",
  )
  assert.equal(
    scoresFresh({ generatedAt: good.generatedAt, selection: good.selection.slice(0, 3) }, NOW),
    false,
    "a selection below the pool floor must scan",
  )
})

const standbyFixture = () => {
  const primaries = Array.from({ length: 10 }, (_, i) => `unit/p${i + 1}  1`)
  return {
    text: [
      "# pool",
      ...primaries,
      "",
      "# --- standby ---",
      "google/s1  1",
      "google/s2  1",
      "",
    ].join("\n"),
    primaries,
  }
}

test("[US-52] the refresh counts primaries only and preserves the standby block", () => {
  const { text } = standbyFixture()
  assert.equal(poolSlotCount(text), 10, "standby lines must not count as primary slots")
  assert.equal(poolStructureValid(text, { go: false }).count, 10, "structure must see primaries only")

  const scores = {
    generatedAt: new Date(NOW).toISOString(),
    providers: [],
    selection: Array.from({ length: 10 }, (_, i) => ({ model: `unit/p${i + 1}`, weight: 1 })),
  }
  const built = buildPool({ scores, currentPoolText: text, paidReserve: false })
  assert.ok(built.text.includes("# --- standby ---"), "the standby marker must survive a rewrite")
  assert.ok(built.text.includes("google/s1  1") && built.text.includes("google/s2  1"), "standby lines must survive a rewrite")
  assert.equal(built.text.indexOf("# --- standby ---") > built.text.indexOf("unit/p10"), true, "standbys stay after the primaries")
})

test("[US-52] the runtime and the refresh script agree on the standby marker", () => {
  const marker = "# --- standby ---"
  assert.equal(runtimePool.isStandbyMarker(marker), true)
  const parsed = parsePoolSlots(`${marker}\nunit/s  1\n`)
  assert.equal(parsed.find((slot) => slot.model === "unit/s")?.standby, true)
})

test("[US-52] the refresh clears quarantine only for models that answer", () => {
  const dir = mkdtempSync(join(tmpdir(), "quarantine-clear-"))
  try {
    writeFileSync(join(dir, "quarantine.a__b.json"), JSON.stringify({ model: "a/b", at: NOW, strikes: 4, reason: "x" }))
    writeFileSync(join(dir, "quarantine.c__d.json"), JSON.stringify({ model: "c/d", at: NOW, strikes: 4, reason: "x" }))
    const entries = quarantineEntries(dir)
    assert.equal(entries.length, 2, "both quarantine files must be found")
    const cleared = clearAnsweredQuarantine(entries, new Set(["a/b"]))
    assert.deepEqual(cleared, ["a/b"], "only the answering model is cleared")
    assert.equal(existsSync(join(dir, "quarantine.a__b.json")), false, "the answered model's file is deleted")
    assert.equal(existsSync(join(dir, "quarantine.c__d.json")), true, "a non-answering model stays quarantined")
    assert.deepEqual(clearAnsweredQuarantine(entries, new Set(["a/b"]), true), ["a/b"], "print-only reports but does not delete")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("[US-52] standby population respects provider caps and excludes primaries", () => {
  const scores = {
    providers: [
      { provider: "a", rows: ["a/1", "a/2", "a/3", "a/4"].map((model, i) => ({ model, ok: true, score: 90 - i, context: 200000 })) },
      { provider: "b", rows: ["b/1", "b/2"].map((model, i) => ({ model, ok: true, score: 80 - i, context: 200000 })) },
      { provider: "opencode", rows: [{ model: "opencode/z", ok: true, score: 70, context: 200000 }] },
    ],
  }
  const picked = selectStandbys(scores)
  assert.equal(picked.filter((entry) => entry.model.startsWith("a/")).length, 2, "two per provider")
  assert.equal(picked.filter((entry) => entry.model.startsWith("b/")).length, 2)
  assert.equal(picked.filter((entry) => entry.model === "opencode/z").length, 1, "one zen standby")
  assert.equal(picked.every((entry) => entry.weight === 1), true, "standbys are weight 1")
  assert.equal(selectStandbys(scores, { exclude: new Set(["a/1"]) }).some((entry) => entry.model === "a/1"), false)
  assert.equal(selectStandbys(scores, { limit: 2 }).length, 2, "the limit is respected")
})
