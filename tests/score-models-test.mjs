// score-models: quota-budget helpers and probe-budgeting decisions (E6).
//
// Run with: node --test tests/score-models-test.mjs

import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"

import {
  ACCOUNT_WINDOW_CAP,
  candidateCapFor,
  isPaidCreditKind,
  readDailyExhaustedModels,
} from "../scripts/score-models.mjs"

const makeLimitDir = () => mkdtempSync(join(tmpdir(), "score-limits-"))

const writeLimit = (dir, name, record) => {
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, name), JSON.stringify(record))
}

test("readDailyExhaustedModels: active daily-quota record is skipped", () => {
  const dir = makeLimitDir()
  try {
    const now = Date.parse("2026-11-06T12:00:00.000Z")
    writeLimit(dir, "limit.openrouter.model-a.json", {
      model: "openrouter/model-a",
      until: now + 60_000,
      cause: "daily-quota",
    })
    assert.deepEqual([...readDailyExhaustedModels(dir, now)], ["openrouter/model-a"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readDailyExhaustedModels: active daily:true record is skipped", () => {
  const dir = makeLimitDir()
  try {
    const now = Date.parse("2026-11-06T12:00:00.000Z")
    writeLimit(dir, "limit.groq.model-b.json", {
      model: "groq/model-b",
      until: now + 60_000,
      daily: true,
      cause: "rate-limited",
    })
    assert.deepEqual([...readDailyExhaustedModels(dir, now)], ["groq/model-b"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readDailyExhaustedModels: expired record is not skipped", () => {
  const dir = makeLimitDir()
  try {
    const now = Date.parse("2026-11-06T12:00:00.000Z")
    writeLimit(dir, "limit.openrouter.old.json", {
      model: "openrouter/old",
      until: now - 1,
      cause: "daily-quota",
      daily: true,
    })
    assert.deepEqual([...readDailyExhaustedModels(dir, now)], [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readDailyExhaustedModels: active quota cause (not daily) is not skipped", () => {
  const dir = makeLimitDir()
  try {
    const now = Date.parse("2026-11-06T12:00:00.000Z")
    writeLimit(dir, "limit.openrouter.quota.json", {
      model: "openrouter/quota",
      until: now + 60_000,
      cause: "quota",
      daily: false,
    })
    // cause:"quota" without daily:true is not the daily-exhausted signal this helper targets
    assert.deepEqual([...readDailyExhaustedModels(dir, now)], [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readDailyExhaustedModels: missing dir returns empty", () => {
  const missing = join(tmpdir(), `no-such-score-limits-${Date.now()}`)
  assert.deepEqual([...readDailyExhaustedModels(missing, Date.now())], [])
})

test("readDailyExhaustedModels: invalid JSON is ignored", () => {
  const dir = makeLimitDir()
  try {
    const now = Date.parse("2026-11-06T12:00:00.000Z")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "limit.bad.json"), "{not json")
    writeLimit(dir, "limit.good.json", {
      model: "openrouter/good",
      until: now + 60_000,
      cause: "daily-quota",
    })
    assert.deepEqual([...readDailyExhaustedModels(dir, now)], ["openrouter/good"])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("readDailyExhaustedModels: ignores non-limit files and malformed records", () => {
  const dir = makeLimitDir()
  try {
    const now = Date.parse("2026-11-06T12:00:00.000Z")
    writeFileSync(join(dir, "other.json"), JSON.stringify({ model: "x", until: now + 9999, cause: "daily-quota" }))
    writeLimit(dir, "limit.nomodel.json", { until: now + 9999, cause: "daily-quota" })
    writeLimit(dir, "limit.nountil.json", { model: "openrouter/no-until", cause: "daily-quota" })
    writeLimit(dir, "limit.expired-string.json", { model: "openrouter/iso-expired", until: "2020-01-01T00:00:00Z", daily: true })
    assert.deepEqual([...readDailyExhaustedModels(dir, now)], [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("candidateCapFor: caps account-window providers at 12", () => {
  assert.equal(ACCOUNT_WINDOW_CAP, 12)
  assert.equal(candidateCapFor("openrouter", null), 12)
  assert.equal(candidateCapFor("console-openrouter", null), 12)
  assert.equal(candidateCapFor("cloudflare-workers-ai", null), 12)
})

test("candidateCapFor: no cap for other providers", () => {
  assert.equal(candidateCapFor("groq", null), null)
  assert.equal(candidateCapFor("opencode-go", null), null)
  assert.equal(candidateCapFor("cerebras", null), null)
})

test("candidateCapFor: explicit --probe-models opts out of cap", () => {
  const targeted = new Set(["openrouter/some-model"])
  assert.equal(candidateCapFor("openrouter", targeted), null)
  assert.equal(candidateCapFor("console-openrouter", targeted), null)
  assert.equal(candidateCapFor("cloudflare-workers-ai", targeted), null)
  // empty set is not a real targeting request
  assert.equal(candidateCapFor("openrouter", new Set()), 12)
})

test("isPaidCreditKind: credit is true, others false", () => {
  assert.equal(isPaidCreditKind("credit"), true)
  for (const kind of ["rate-limited", "timeout", "network", "server", "not-served", "credential", "unknown", null, undefined, ""]) {
    assert.equal(isPaidCreditKind(kind), false)
  }
})

// Behavior-level coverage for main's E6 budgeting decisions. main() parses
// argv at module scope and paidReserveCandidate() calls execFileSync directly,
// so driving main() end-to-end would hit real binaries. Instead we exercise the
// same exported decision helpers in the same order main uses them, which pins
// the contract the source implements.

test("E6 budgeting decisions: paid credit failure skips remaining paid, free still eligible; cap applies", () => {
  const provider = "openrouter"
  const cap = candidateCapFor(provider, null)
  assert.equal(cap, 12)

  const models = Array.from({ length: 15 }, (_, i) => ({
    model: `openrouter/m${i}`,
    free: i >= 13, // last 2 are free
    context: 128000,
  }))
  const capped = cap != null ? models.slice(0, cap) : models
  assert.equal(capped.length, 12)
  assert.equal(models.length - capped.length, 3) // capped off

  // Simulate main's loop: first paid model returns credit failure.
  const paidCreditSkippedProviders = new Set()
  let paidCreditSkipped = 0
  const fetched = []
  const outcomes = new Map([
    ["openrouter/m0", { ok: false, kind: "credit" }], // paid credit failure
    ["openrouter/m1", { ok: true, kind: null }],
    ["openrouter/m2", { ok: true, kind: null }],
  ])

  for (const candidate of capped) {
    if (!candidate.free && paidCreditSkippedProviders.has(provider)) {
      paidCreditSkipped++
      continue
    }
    const outcome = outcomes.get(candidate.model) ?? { ok: true, kind: null }
    // mirror main: mark provider after a paid credit failure
    if (!outcome.ok && candidate.free === false && isPaidCreditKind(outcome.kind)) {
      paidCreditSkippedProviders.add(provider)
    }
    fetched.push(candidate.model)
  }

  // m0 was fetched (and failed), m1..m11 are paid so skipped after credit failure
  assert.deepEqual(fetched, ["openrouter/m0"])
  assert.equal(paidCreditSkipped, 11) // remaining 11 capped candidates were paid
  assert.ok(paidCreditSkippedProviders.has("openrouter"))

  // Free models must NOT be skipped by the paid-credit breaker.
  const paidCreditSkippedProviders2 = new Set(["openrouter"])
  const freeFetched = []
  let freeSkipped = 0
  for (const candidate of [
    { model: "openrouter/paid", free: false },
    { model: "openrouter/free", free: true },
  ]) {
    if (!candidate.free && paidCreditSkippedProviders2.has("openrouter")) {
      freeSkipped++
      continue
    }
    freeFetched.push(candidate.model)
  }
  assert.deepEqual(freeFetched, ["openrouter/free"])
  assert.equal(freeSkipped, 1)
})

test("E6 budgeting decisions: explicit probeModels opts out of cap (canary path)", () => {
  const probeModels = new Set(["openrouter/m0", "openrouter/m99"])
  assert.equal(candidateCapFor("openrouter", probeModels), null)
  // With no cap, main would not slice; the probeModels filter happens earlier in main.
  // This confirms the opt-out contract used by the canary branch.
  const models = Array.from({ length: 20 }, (_, i) => ({ model: `openrouter/m${i}` }))
  const cap = candidateCapFor("openrouter", probeModels)
  const capped = cap != null ? models.slice(0, cap) : models
  assert.equal(capped.length, 20)
})
