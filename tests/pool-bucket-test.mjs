// Shared quota buckets.
//
// A bucket groups slots that spend the same provider quota. The default is one
// bucket per model, so an existing pool is unchanged; a `b:<name>` token on a
// pool line (or a `bucket` field in JSON) declares the group explicitly. A limit
// on any line in the group benches every line in it, because the next request on
// a sibling would spend the same exhausted window.
//
// Run with: node --test tests/pool-bucket-test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import {
  AUTH_FAILURE_REASON,
  EMPTY_RESPONSE_COOLDOWN_BASE_MS,
  INVALID_REQUEST_REASON,
  MODEL_MISSING_REASON,
  isBucketWideReason,
  parseTextSlots,
  recordStrike,
  slotBucket,
  state,
} from "../src/lib/pool.ts"
import { buildPool } from "../scripts/refresh-pool.mjs"

const scratchState = (slots) => {
  const dir = mkdtempSync(join(tmpdir(), "bucket-"))
  const s = state({ dir, models: { slots } })
  s.dirReady = true
  s.slots = slots
  return { s, dir }
}

test("a pool line may declare a bucket with b:<name>", () => {
  const parsed = parseTextSlots(
    "opencode/a 2 b:opencode\nopencode/b 4 b:opencode\nother/c 1\n",
    "test",
  )
  assert.equal(parsed.problems.length, 0)
  assert.deepEqual(parsed.slots.map((slot) => slotBucket(slot)), ["opencode", "opencode", "other/c"])
  assert.deepEqual(parsed.slots.map((slot) => slot.weight), [2, 4, 1])
})

test("a missing bucket defaults to the model id", () => {
  const parsed = parseTextSlots("other/c 1\n", "test")
  assert.equal(slotBucket(parsed.slots[0]), "other/c")
})

test("an empty bucket name warns and falls back to the model id", () => {
  const parsed = parseTextSlots("other/c 1 b:\n", "test")
  assert.equal(parsed.problems.length, 1)
  assert.match(parsed.problems[0], /bucket must be a non-empty name/)
  assert.equal(slotBucket(parsed.slots[0]), "other/c")
})

test("a limit on one bucket member benches the whole bucket", () => {
  const parsed = parseTextSlots(
    "opencode/a 2 b:opencode\nopencode/b 2 b:opencode\nother/c 1\n",
    "test",
  )
  const { s, dir } = scratchState(parsed.slots)
  try {
    recordStrike(s, "opencode/a", "rate_limit", 60_000)
    assert.deepEqual([...s.cooling.keys()].sort(), ["opencode/a", "opencode/b"])
    assert.equal(s.cooling.has("other/c"), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a limit on an unbucketed model benches only that model", () => {
  const parsed = parseTextSlots("opencode/a 2\nopencode/b 2\n", "test")
  const { s, dir } = scratchState(parsed.slots)
  try {
    recordStrike(s, "opencode/a", "rate_limit", 60_000)
    assert.deepEqual([...s.cooling.keys()], ["opencode/a"])
    assert.equal(s.cooling.has("opencode/b"), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("timeout/hang/model-specific failures cool only the struck slot in a shared bucket", () => {
  for (const reason of [
    "hang",
    "no answer",
    "empty response",
    "context overflow",
    MODEL_MISSING_REASON,
    INVALID_REQUEST_REASON,
    "provider error",
  ]) {
    const parsed = parseTextSlots("mistral/a 1 b:mistral\nmistral/b 1 b:mistral\n", "test")
    const { s, dir } = scratchState(parsed.slots)
    try {
      recordStrike(s, "mistral/a", reason)
      assert.deepEqual([...s.cooling.keys()].sort(), ["mistral/a"], `${reason} must stay per-slot`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("quota, rate-limit and auth failures still bench shared bucket siblings", () => {
  for (const reason of ["rate-limit", "quota", "daily-quota", AUTH_FAILURE_REASON]) {
    const parsed = parseTextSlots("mistral/a 1 b:mistral\nmistral/b 1 b:mistral\n", "test")
    const { s, dir } = scratchState(parsed.slots)
    try {
      recordStrike(s, "mistral/a", reason)
      assert.deepEqual([...s.cooling.keys()].sort(), ["mistral/a", "mistral/b"], `${reason} must bench the shared bucket`)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  }
})

test("bucket-wide reason allowlist is quota/auth-only", () => {
  for (const reason of ["rate-limit", "quota", "daily-quota", AUTH_FAILURE_REASON]) {
    assert.equal(isBucketWideReason(reason), true, `${reason} must be bucket-wide`)
  }
  for (const reason of ["hang", "no answer", "empty response", "context overflow", MODEL_MISSING_REASON, INVALID_REQUEST_REASON]) {
    assert.equal(isBucketWideReason(reason), false, `${reason} must remain per-slot`)
  }
})

test("builder-emitted shared bucket benches sibling slots at runtime", () => {
  const built = buildPool({
    scores: {
      generatedAt: "2026-12-29T22:00:00.000Z",
      providers: [],
      selection: [
        { model: "mistral/a", weight: 1, context: null },
        { model: "mistral/b", weight: 1, context: null },
        { model: "google/a", weight: 2, context: null },
        { model: "google/b", weight: 1, context: null },
      ],
    },
    currentPoolText: "# pool\n",
    now: new Date("2026-12-29T22:00:00.000Z"),
  })
  assert.ok(built.slots.includes("mistral/a  1  b:mistral"))
  assert.ok(built.slots.includes("mistral/b  1  b:mistral"))
  assert.ok(built.slots.includes("google/a  2"))
  assert.ok(built.slots.includes("google/b  1"))
  const parsed = parseTextSlots(built.slots.join("\n") + "\n", "test")
  const { s, dir } = scratchState(parsed.slots)
  try {
    recordStrike(s, "mistral/a", "rate_limit", 60_000)
    assert.deepEqual([...s.cooling.keys()].sort(), ["mistral/a", "mistral/b"])
    recordStrike(s, "google/a", "rate_limit", 60_000)
    assert.equal(s.cooling.has("google/b"), false, "a per-model provider must not bench its sibling model")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("an empty response is benched longer than a generic blip and escalates", () => {
  const { s, dir } = scratchState([{ model: "empty/a", weight: 1 }])
  try {
    const first = recordStrike(s, "empty/a", "empty response")
    const firstUntil = s.cooling.get("empty/a").until
    assert.equal(first.reason, "empty response")
    assert.ok(firstUntil - Date.now() >= EMPTY_RESPONSE_COOLDOWN_BASE_MS - 2000)
    assert.ok(firstUntil - Date.now() > 60_000)

    const second = recordStrike(s, "empty/a", "empty response")
    const secondUntil = s.cooling.get("empty/a").until
    assert.equal(second.strikes, 2)
    assert.ok(secondUntil - Date.now() >= 18 * 60 * 1000 - 2000)
    assert.ok(secondUntil > firstUntil)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a shorter bucket-wide strike does not downgrade a sibling's longer daily cooldown", () => {
  const parsed = parseTextSlots("mistral/a 1 b:mistral\nmistral/b 1 b:mistral\n", "test")
  const { s, dir } = scratchState(parsed.slots)
  const limitPath = (model) => join(dir, `limit.${model.replace(/[^a-zA-Z0-9._-]/g, "__")}.json`)
  try {
    // Seed sibling B with a longer daily cooldown (direct fixture, like the live incident).
    const dailyUntil = Date.now() + 6 * 60 * 60 * 1000
    const bSeed = {
      model: "mistral/b",
      until: dailyUntil,
      strikes: 2,
      reason: "Rate limit exceeded: free-models-per-day. Add 10 credits to unlock 1000 free",
      last: Date.now() - 60_000,
      cause: "daily-quota",
      daily: true,
    }
    s.cooling.set("mistral/b", bSeed)
    s.strikes.set("mistral/b", bSeed)
    const bFileBefore = { ...bSeed }
    writeFileSync(limitPath("mistral/b"), JSON.stringify(bFileBefore))

    // A shorter quota/rate-limit strike on A must not shorten B's daily record.
    const strike = recordStrike(s, "mistral/a", "rate_limit", 60_000)

    const aAfter = s.cooling.get("mistral/a")
    const bAfter = s.cooling.get("mistral/b")
    const bFileAfter = JSON.parse(readFileSync(limitPath("mistral/b"), "utf8"))
    const aFileAfter = JSON.parse(readFileSync(limitPath("mistral/a"), "utf8"))

    // A got the new (shorter, rate-limit-min-floored) record.
    assert.equal(aAfter.daily, undefined)
    assert.equal(aAfter.reason, "rate_limit")
    assert.equal(strike.model, "mistral/a")
    assert.equal(strike.until, aAfter.until)
    assert.equal(strike.daily, undefined)
    assert.equal(aFileAfter.until, aAfter.until)
    assert.equal(aFileAfter.daily, undefined)

    // B keeps its original longer daily record and limit file untouched.
    assert.ok(bSeed.until > aAfter.until, "precondition: seeded daily must be longer than the new strike")
    assert.equal(bAfter.until, bSeed.until, "B's longer daily until must be preserved")
    assert.equal(bAfter.daily, true)
    assert.equal(bAfter.cause, "daily-quota")
    assert.equal(bAfter.reason, bSeed.reason)
    assert.equal(bAfter.strikes, bSeed.strikes)
    assert.equal(bFileAfter.until, bFileBefore.until)
    assert.equal(bFileAfter.daily, true)
    assert.equal(bFileAfter.reason, bFileBefore.reason)
    assert.equal(bFileAfter.cause, bFileBefore.cause)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a later bucket-wide strike still overwrites a shorter existing sibling cooldown", () => {
  const parsed = parseTextSlots("mistral/a 1 b:mistral\nmistral/b 1 b:mistral\n", "test")
  const { s, dir } = scratchState(parsed.slots)
  const limitPath = (model) => join(dir, `limit.${model.replace(/[^a-zA-Z0-9._-]/g, "__")}.json`)
  try {
    // Seed B with a short cooldown (direct fixture so it is deterministically shorter).
    const short = { model: "mistral/b", until: Date.now() + 30_000, strikes: 1, reason: "rate_limit", last: Date.now(), cause: "quota" }
    s.cooling.set("mistral/b", short)
    s.strikes.set("mistral/b", short)

    // A later/longer quota strike on A should overwrite B.
    recordStrike(s, "mistral/a", "quota", 10 * 60 * 1000)
    const aAfter = s.cooling.get("mistral/a")
    const bAfter = s.cooling.get("mistral/b")
    const bFileAfter = JSON.parse(readFileSync(limitPath("mistral/b"), "utf8"))

    assert.ok(aAfter.until > short.until)
    assert.equal(bAfter.until, aAfter.until, "shorter sibling cooldown should be overwritten by later strike")
    assert.equal(bAfter.reason, "quota")
    assert.equal(bFileAfter.until, aAfter.until)
    assert.equal(bFileAfter.reason, "quota")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("a generic/non-quota existing record can be overwritten/shortened by a new strike", () => {
  const { s, dir } = scratchState([{ model: "mistral/a", weight: 1 }])
  const limitPath = (model) => join(dir, `limit.${model.replace(/[^a-zA-Z0-9._-]/g, "__")}.json`)
  try {
    // Seed a longer generic/transient record (not quota-typed).
    const genericUntil = Date.now() + 60 * 60 * 1000
    const seed = {
      model: "mistral/a",
      until: genericUntil,
      strikes: 1,
      reason: "no answer",
      last: Date.now() - 10_000,
      cause: "other",
    }
    s.cooling.set("mistral/a", seed)
    s.strikes.set("mistral/a", seed)
    writeFileSync(limitPath("mistral/a"), JSON.stringify(seed))

    // A new generic strike computes a shorter backoff window; it must overwrite.
    recordStrike(s, "mistral/a", "no answer")
    const after = s.cooling.get("mistral/a")
    const fileAfter = JSON.parse(readFileSync(limitPath("mistral/a"), "utf8"))

    assert.ok(seed.until > after.until, "generic longer cooldown should be shortened/overwritten")
    assert.equal(after.cause, "other")
    assert.equal(after.reason, "no answer")
    assert.equal(fileAfter.until, after.until)
    assert.equal(fileAfter.reason, "no answer")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
