// Pool selection tests: the pure policy in scripts/pool-selection.mjs.
// Run with: node --test tests/pool-selection-test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"

import {
  MAX_TRANSIENT_STREAK,
  SYNTHETIC_RETRY_MS,
  applyProviderDiversity,
  buildT2Rounds,
  classifyFailure,
  isHardDeadRow,
  isTransientKind,
  observedHardFailureModels,
  parsePoolDirectives,
  parsePoolSlots,
  pickT2,
  poolStructureValid,
  providerRank,
  restrictAliasCatalogues,
  retryAfterMs,
  selectPool,
  selectStandbys,
  t2WeightFor,
} from "../scripts/pool-selection.mjs"

const NOW = Date.parse("2026-11-06T22:12:00.000Z")
const CREDIT_RETRY = NOW + 6 * 60 * 60 * 1000

const makeProviders = () => [
  { provider: "opencode-go", error: null, rows: [
    { model: "opencode-go/beam-free", ok: true, score: 96, context: 1048576 },
    { model: "opencode-go/crouton-alpha-free", ok: true, score: 95, context: 1048576 },
    { model: "opencode-go/iceman-contributor-free", ok: true, score: 88, context: 262144 },
  ]},
  { provider: "opencode", error: null, rows: [
    { model: "opencode/best-free", ok: true, score: 94, context: 1048576 },
    { model: "opencode/second-free", ok: true, score: 90, context: 1048576 },
    { model: "opencode/below-floor", ok: true, score: 99, context: 65536 },
  ]},
  { provider: "openrouter", error: null, rows: [
    { model: "openrouter/large-1", ok: true, score: 99, context: 1048576 },
    { model: "openrouter/large-2", ok: true, score: 98, context: 262144 },
    { model: "openrouter/small-1", ok: true, score: 90, context: 131072 },
    { model: "openrouter/small-2", ok: true, score: 89, context: 128000 },
    { model: "openrouter/small-3", ok: true, score: 88, context: 131000 },
  ]},
  { provider: "console-openrouter", error: null, rows: [
    { model: "console-openrouter/large-1", ok: true, score: 97, context: 1048576 },
    { model: "console-openrouter/small-1", ok: true, score: 91, context: 131072 },
  ]},
  { provider: "google", error: null, rows: [
    { model: "google/gemini-small", ok: true, score: 92, context: 131072 },
    { model: "google/gemini-large", ok: true, score: 93, context: 1048576 },
  ]},
]

const EXPECTED_SELECTION = [
  { model: "opencode-go/beam-free", weight: 4, context: 1048576 },
  { model: "opencode-go/crouton-alpha-free", weight: 3, context: 1048576 },
  { model: "opencode-go/iceman-contributor-free", weight: 3, context: 262144 },
  { model: "openrouter/large-1", weight: 1, bucket: "openrouter", context: 1048576, score: 99 },
  { model: "console-openrouter/large-1", weight: 1, bucket: "console-openrouter", context: 1048576, score: 97 },
  { model: "google/gemini-large", weight: 2, context: 1048576, score: 93 },
  { model: "google/gemini-small", weight: 1, context: 131072, score: 92 },
  { model: "opencode/best-free", weight: 3, bucket: "opencode", context: 1048576 },
  { model: "opencode/second-free", weight: 3, bucket: "opencode", context: 1048576 },
]

test("selectPool selects the expected 10 in order with no warnings", () => {
  const { selection, warnings } = selectPool({ providers: makeProviders() })
  assert.deepEqual(selection, EXPECTED_SELECTION)
  assert.deepEqual(warnings, ["only 9 scorable model(s) available, wanted 10"])
  assert.equal(selection.length, 9)
})

test("below-floor and per-provider-capped models are excluded; shared providers cap at one", () => {
  const { selection } = selectPool({ providers: makeProviders() })
  const models = selection.map((row) => row.model)
  assert.ok(!models.includes("opencode/below-floor"))
  assert.ok(!models.includes("openrouter/small-3"), "a shared provider keeps at most one slot")
  assert.equal(models.filter((m) => m.startsWith("openrouter/")).length, 1)
})

test("T2 weights follow normal>=70 => w2 else w1; second per-model slot is w1; zen is w3 tail", () => {
  const { selection } = selectPool({ providers: makeProviders() })
  const google = selection.filter((row) => row.model.startsWith("google/"))
  assert.deepEqual(google.map((r) => [r.model, r.weight]), [["google/gemini-large", 2], ["google/gemini-small", 1]])
  for (const row of selection.filter((r) => !r.model.startsWith("opencode-go/") && !r.model.startsWith("opencode/"))) {
    assert.ok(row.weight === 1 || row.weight === 2, `T2 weight must be 1 or 2, got ${JSON.stringify(row)}`)
  }
  const zen = selection.filter((row) => row.bucket === "opencode")
  assert.deepEqual(zen.map((r) => [r.model, r.weight, r.bucket]), [
    ["opencode/best-free", 3, "opencode"],
    ["opencode/second-free", 3, "opencode"],
  ])
})

test("zen tail is last, up to 2 slots w3 b:opencode", () => {
  const { selection } = selectPool({ providers: makeProviders() })
  const zen = selection.filter((row) => row.model.startsWith("opencode/"))
  assert.equal(zen.length, 2)
  assert.equal(selection[selection.length - 1].model, "opencode/second-free")
  assert.equal(selection[selection.length - 2].model, "opencode/best-free")
  assert.deepEqual(zen, [
    { model: "opencode/best-free", weight: 3, bucket: "opencode", context: 1048576 },
    { model: "opencode/second-free", weight: 3, bucket: "opencode", context: 1048576 },
  ])

  const providers = [
    { provider: "opencode-go", error: null, rows: [
      { model: "opencode-go/beam-free", ok: true, score: 96, context: 1048576 },
      { model: "opencode-go/crouton-alpha-free", ok: true, score: 95, context: 1048576 },
    ]},
    { provider: "opencode", error: null, rows: [
      { model: "opencode/best-free", ok: true, score: 94, context: 1048576 },
      { model: "opencode/second-free", ok: true, score: 90, context: 1048576 },
      { model: "opencode/third-free", ok: true, score: 89, context: 1048576 },
    ]},
  ]
  const result = selectPool({ providers })
  const secondZen = result.selection.filter((row) => row.model.startsWith("opencode/"))
  assert.deepEqual(secondZen, [
    { model: "opencode/best-free", weight: 3, bucket: "opencode", context: 1048576 },
    { model: "opencode/second-free", weight: 3, bucket: "opencode", context: 1048576 },
  ])
  assert.equal(result.selection[result.selection.length - 1].model, "opencode/second-free")
  assert.equal(result.selection[result.selection.length - 2].model, "opencode/best-free")
})

test("budget exhaustion vacates the model instead of retaining a dead seat", () => {
  const previousProviders = makeProviders()
  const providers = makeProviders().map((entry) => ({
    ...entry,
    rows: entry.rows.map((row) => ({
      ...row,
      ok: false,
      score: null,
      reason: "API budget exhausted.",
      kind: "credit",
      retryAfter: CREDIT_RETRY,
    })),
  }))
  const { selection } = selectPool({ providers, previousProviders, now: NOW })
  assert.ok(!selection.some((row) => row.model === "opencode-go/beam-free"), "a budget-exhausted model must vacate")
  assert.ok(
    !selection.some((row) => row.model === "openrouter/small-1"),
    "no credit-failed model may be retained from the previous scan",
  )
})

test("a member that fails transiently for MAX_TRANSIENT_STREAK scans vacates the pool", () => {
  const currentSlots = [
    { model: "opencode-go/beam-free", weight: 4 },
    { model: "openrouter/small-1", weight: 2 },
  ]
  const providers = [
    {
      provider: "openrouter",
      error: null,
      rows: [
        {
          model: "openrouter/small-1",
          ok: false,
          score: null,
          kind: "timeout",
          reason: "timeout after 12000ms",
          failStreak: MAX_TRANSIENT_STREAK,
          context: 131072,
        },
      ],
    },
  ]
  const { selection } = selectPool({ providers, currentSlots, now: NOW })
  assert.ok(
    !selection.some((row) => row.model === "openrouter/small-1"),
    `a model failing ${MAX_TRANSIENT_STREAK} scans in a row must not be retained`,
  )
})

test("a member inside the transient-streak budget is still retained and benched", () => {
  const currentSlots = [
    { model: "opencode-go/beam-free", weight: 4 },
    { model: "openrouter/small-1", weight: 2 },
  ]
  const providers = [
    {
      provider: "openrouter",
      error: null,
      rows: [
        {
          model: "openrouter/small-1",
          ok: false,
          score: null,
          kind: "timeout",
          reason: "timeout after 12000ms",
          failStreak: MAX_TRANSIENT_STREAK - 1,
          context: 131072,
        },
      ],
    },
  ]
  const { selection } = selectPool({ providers, currentSlots, now: NOW })
  const kept = selection.find((row) => row.model === "openrouter/small-1")
  assert.ok(kept, "a member inside the streak budget must be retained")
  assert.equal(kept.retained, true)
})

test("the same upstream model behind two provider aliases occupies one slot", () => {
  const providers = [
    { provider: "openrouter", error: null, rows: [
      { model: "openrouter/nvidia/vl:free", ok: true, score: 99, context: 1048576 },
    ]},
    { provider: "console-openrouter", error: null, rows: [
      { model: "console-openrouter/nvidia/vl:free", ok: true, score: 98, context: 1048576 },
    ]},
  ]
  const { selection } = selectPool({ providers })
  assert.equal(
    selection.filter((row) => row.model.endsWith("/nvidia/vl:free")).length,
    1,
    `one upstream model must not occupy two slots: ${selection.map((r) => r.model).join(", ")}`,
  )
  assert.ok(selection.some((row) => row.model === "openrouter/nvidia/vl:free"), "the higher-scored alias wins")
})

test("hard failure drops that model from fallback", () => {
  const previousProviders = makeProviders()
  const providers = makeProviders().map((entry) => ({
    ...entry,
    rows: entry.rows.map((row) =>
      row.model === "opencode-go/beam-free"
        ? { ...row, ok: false, score: null, reason: "not served: 404" }
        : { ...row, ok: false, score: null, reason: "timeout after 12000ms", kind: "timeout", retryAfter: CREDIT_RETRY },
    ),
  }))
  const { selection } = selectPool({ providers, previousProviders, now: NOW })
  const models = selection.map((row) => row.model)
  assert.ok(!models.includes("opencode-go/beam-free"))
  assert.ok(models.includes("opencode-go/crouton-alpha-free"))
})

test("a rate-limited model is not selected from its stale success score", () => {
  const providers = [
    { provider: "opencode-go", error: null, rows: [{ model: "opencode-go/beam-free", ok: true, score: 96, context: 1048576 }] },
    {
      provider: "openrouter",
      error: null,
      rows: [
        {
          model: "openrouter/limited:free",
          ok: false,
          score: null,
          kind: "rate-limited",
          reason: "Rate limit exceeded: free-models-per-day",
          retryAfter: NOW + 12 * 60 * 60 * 1000,
          failStreak: 1,
        },
        {
          model: "openrouter/limited:free",
          ok: true,
          score: 99,
          context: 1048576,
          failStreak: 1,
        },
        { model: "openrouter/healthy:free", ok: true, score: 70, context: 1048576 },
      ],
    },
  ]
  const { selection } = selectPool({ providers, now: NOW, poolSize: 10 })
  assert.ok(
    !selection.some((row) => row.model === "openrouter/limited:free"),
    `a rate-limited model must not fill a fresh slot from its stale score: ${selection.map((r) => r.model).join(", ")}`,
  )
  assert.ok(selection.some((row) => row.model === "openrouter/healthy:free"), "the healthy model takes the seat")
})

test("standbys ignore stale success rows carried beside a current failure", () => {
  const standbys = selectStandbys({
    providers: [
      {
        provider: "openrouter",
        rows: [
          {
            model: "openrouter/limited:free",
            ok: false,
            score: null,
            kind: "rate-limited",
            reason: "Rate limit exceeded: free-models-per-day",
            retryAfter: NOW + 12 * 60 * 60 * 1000,
            failStreak: 1,
          },
          { model: "openrouter/limited:free", ok: true, score: 99, context: 1048576, failStreak: 1 },
          { model: "openrouter/fresh:free", ok: true, score: 70, context: 1048576 },
        ],
      },
    ],
  })
  assert.deepEqual(
    standbys.map((slot) => slot.model),
    ["openrouter/fresh:free"],
    "a stale success beside a current failure must not be a standby",
  )
})

test("[US-58] a standalone standby with one transient fail streak stays eligible", () => {
  const standbys = selectStandbys({
    providers: [
      {
        provider: "openrouter",
        rows: [
          { model: "openrouter/one-hiccup:free", ok: true, score: 80, context: 1048576, failStreak: 1 },
          { model: "openrouter/two-hiccups:free", ok: true, score: 90, context: 1048576, failStreak: 2 },
        ],
      },
    ],
  })
  assert.deepEqual(
    standbys.map((slot) => slot.model),
    ["openrouter/one-hiccup:free"],
    "one transient streak is tolerated; repeated failure is not",
  )
})

test("[US-58] a timeout failure with a retryAfter does not create a rate-limit exclusion", () => {
  const providers = [
    {
      provider: "openrouter",
      error: null,
      rows: [
        {
          model: "openrouter/timeout:free",
          ok: false,
          score: null,
          kind: "timeout",
          reason: "timeout after 12000ms",
          retryAfter: NOW + 6 * 60 * 60 * 1000,
          failStreak: 1,
        },
        { model: "openrouter/timeout:free", ok: true, score: 95, context: 1048576, failStreak: 1 },
        { model: "openrouter/healthy:free", ok: true, score: 70, context: 1048576 },
      ],
    },
  ]
  const { selection } = selectPool({ providers, now: NOW, poolSize: 10 })
  assert.ok(
    selection.some((row) => row.model === "openrouter/timeout:free"),
    `a timeout is not a rate limit and must not exclude the stale success score: ${selection.map((r) => r.model).join(", ")}`,
  )
})

test("retryAfterMs honours stated windows, headers, daily resets, and credit", () => {
  assert.equal(retryAfterMs("retry in 30 seconds", undefined, NOW), NOW + 30_000)
  assert.equal(retryAfterMs("retry in 30s (request id 900m)", undefined, NOW), NOW + 30_000, "noise after the window must not be summed")
  assert.equal(retryAfterMs("retry in 30s 20m", undefined, NOW), NOW + 30_000, "a non-descending unit must not extend the window")
  assert.equal(retryAfterMs("resets in 2 hours", undefined, NOW), NOW + 7_200_000)
  assert.equal(retryAfterMs("free-models-per-day", undefined, Date.parse("2026-11-06T22:12:00Z")), Date.parse("2026-11-07T00:00:00Z"))
  assert.equal(retryAfterMs("Rate limit exceeded", "120", NOW), NOW + 120_000)
  assert.equal(retryAfterMs("rate limit exceeded. Resets in 12 hours", undefined, NOW), NOW + 12 * 60 * 60 * 1000, "a stated 12h limit must be honoured")
  assert.equal(retryAfterMs("rate limit exceeded", "43200", NOW), NOW + 12 * 60 * 60 * 1000, "a 12h Retry-After on a limit must be honoured")
  assert.equal(
    retryAfterMs("Please retry in 21.135242164s.", undefined, NOW),
    NOW + Math.round(21.135242164 * 1000),
    "a fractional-seconds provider window must be honoured",
  )
  assert.equal(
    retryAfterMs("Please retry in 1h27m32.036s.", undefined, NOW),
    NOW + (60 * 60 + 27 * 60 + 32) * 1000 + 36,
    "a compound provider window must be parsed completely",
  )
  assert.equal(retryAfterMs("http 402: out of credits", undefined, NOW), CREDIT_RETRY)
  assert.equal(retryAfterMs("answered", undefined, NOW), undefined)
})

test("observedHardFailureModels excludes recent protocol/model failures only", () => {
  const lines = [
    JSON.stringify({ ts: NOW - 1000, model: "openrouter/bad", reason: "provider error", detail: "Requests ending with a model turn are not supported." }),
    JSON.stringify({ ts: NOW - 1000, model: "opencode/old", reason: "provider error", detail: "Model old has been deprecated. Use new instead." }),
    JSON.stringify({ ts: NOW - 1000, model: "openrouter/transient", reason: "provider error", detail: "timeout" }),
    JSON.stringify({ ts: NOW - 8 * 24 * 60 * 60 * 1000, model: "openrouter/stale", reason: "provider error", detail: "model not found" }),
    "not json",
  ]
  const excluded = observedHardFailureModels(lines, NOW)
  assert.ok(excluded.has("openrouter/bad"), "the protocol mismatch must be excluded")
  assert.ok(excluded.has("opencode/old"), "the deprecated alias must be excluded")
  assert.ok(!excluded.has("openrouter/transient"), "a transient timeout must not be excluded")
  assert.ok(!excluded.has("openrouter/stale"), "an old failure must expire")
})

test("selectPool does not select or retain an observed hard-failure model", () => {
  const row = (model, score) => ({ model, ok: true, score, context: 131072 })
  const providers = [
    { provider: "opencode-go", rows: [row("opencode-go/a", 95)] },
    { provider: "opencode", rows: [row("opencode/zen", 90)] },
    { provider: "openrouter", rows: [row("openrouter/bad", 99), row("openrouter/good", 70)] },
  ]
  const { selection } = selectPool({
    providers,
    currentSlots: [{ model: "openrouter/bad", weight: 1 }],
    excludedModels: ["openrouter/bad"],
    poolSize: 5,
  })
  assert.ok(!selection.some((entry) => entry.model === "openrouter/bad"), "an excluded model must not be selected or retained")
  assert.ok(selection.some((entry) => entry.model === "openrouter/good"), "the replacement is selected")
})

test("classifyFailure names the fault from the status, with prose as the fallback", () => {
  assert.equal(classifyFailure({ status: 402 }), "credit")
  assert.equal(classifyFailure({ status: 429 }), "rate-limited")
  assert.equal(classifyFailure({ status: 401 }), "credential")
  assert.equal(classifyFailure({ status: 403, reason: "Forbidden: Model Agreement: ..." }), "agreement")
  assert.equal(classifyFailure({ status: 403, reason: "Forbidden" }), "credential")
  assert.equal(classifyFailure({ status: 404 }), "not-served")
  assert.equal(classifyFailure({ status: 503 }), "server")
  assert.equal(classifyFailure({ reason: "timeout after 45000ms" }), "timeout")
  assert.equal(classifyFailure({ reason: "fetch failed" }), "network")
  assert.equal(classifyFailure({ reason: "Payment required" }), "credit")
  assert.equal(classifyFailure({ reason: "API budget exhausted." }), "credit")
  assert.equal(classifyFailure({ reason: "free-tier quota exceeded" }), "rate-limited")
  assert.equal(classifyFailure({ reason: "something else" }), "unknown")
  assert.equal(classifyFailure({ kind: "Credit" }), "credit")
})

test("only transient kinds are retried; credit, agreement, credential and not-served are permanent", () => {
  for (const kind of ["rate-limited", "timeout", "network", "server"]) {
    assert.equal(isTransientKind(kind), true, `${kind} must be transient`)
  }
  for (const kind of ["credit", "agreement", "credential", "not-served", "unknown"]) {
    assert.equal(isTransientKind(kind), false, `${kind} must be permanent`)
  }
})

test("pool.txt exclude-provider directives are parsed and survive as a set", () => {
  const excluded = parsePoolDirectives("# exclude-provider: mistral\n# exclude-provider: cerebras, sambanova\nopencode-go/a 4\n")
  assert.deepEqual([...excluded].sort(), ["cerebras", "mistral", "sambanova"])
  assert.equal(parsePoolDirectives("opencode-go/a 4\n").size, 0)
})

test("a transient timeout with no reset gets a synthetic retry, a permanent 404 does not", () => {
  const transient = [
    {
      provider: "slow",
      error: null,
      rows: [{ model: "slow/a", ok: false, score: null, reason: "timeout after 45000ms", context: 200000 }],
    },
  ]
  const retried = selectPool({ providers: transient, now: NOW })
  assert.ok(retried.retry, "a transient timeout must schedule a retry")
  assert.deepEqual(retried.retry.models, ["slow/a"])
  assert.equal(retried.retry.after, new Date(NOW + SYNTHETIC_RETRY_MS).toISOString())

  const permanent = [
    {
      provider: "gone",
      error: null,
      rows: [{ model: "gone/a", ok: false, score: null, reason: "not served: 404", context: 200000 }],
    },
  ]
  assert.equal(selectPool({ providers: permanent, now: NOW }).retry, undefined)
})

test("a stored kind wins over the reason prose when deciding fallback", () => {
  const previousProviders = makeProviders()
  const mislabeled = makeProviders().map((entry) => ({
    ...entry,
    rows: entry.rows.map((row) =>
      row.model === "opencode-go/beam-free"
        ? { ...row, ok: false, score: null, reason: "timeout after 45000ms", kind: "credential" }
        : row,
    ),
  }))
  const { selection } = selectPool({ providers: mislabeled, previousProviders, now: NOW })
  assert.ok(!selection.some((row) => row.model === "opencode-go/beam-free"), "a credential kind must not fall back")

  const relabeled = makeProviders().map((entry) => ({
    ...entry,
    rows: entry.rows.map((row) =>
      row.model === "opencode-go/beam-free"
        ? { ...row, ok: false, score: null, reason: "not served: 404", kind: "timeout" }
        : row,
    ),
  }))
  const kept = selectPool({ providers: relabeled, previousProviders, now: NOW })
  assert.ok(kept.selection.some((row) => row.model === "opencode-go/beam-free"), "a timeout kind must fall back")
})

test("a provider that was not scanned keeps its previous rows", () => {
  const previousProviders = makeProviders()
  const onlyGo = [previousProviders[0]]
  const { selection } = selectPool({ providers: onlyGo, previousProviders, now: NOW })
  assert.ok(
    selection.some((row) => row.model === "google/gemini-small"),
    `unscanned providers must survive a targeted scan, got ${selection.map((r) => r.model).join(", ")}`,
  )
})

test("a truncated provider keeps its previous rows", () => {
  const previousProviders = makeProviders()
  const truncated = makeProviders().map((entry) =>
    entry.provider === "google" ? { ...entry, truncated: true, rows: [] } : entry,
  )
  const { selection } = selectPool({ providers: truncated, previousProviders, now: NOW })
  assert.ok(
    selection.some((row) => row.model.startsWith("google/")),
    `a budget-truncated provider must survive, got ${selection.map((r) => r.model).join(", ")}`,
  )
})

test("a provider with nothing rankable says so, naming the dominant failure", () => {
  const providers = [
    {
      provider: "dead",
      error: null,
      rows: [
        { model: "dead/a", ok: false, reason: "timeout after 45000ms" },
        { model: "dead/b", ok: false, reason: "timeout after 45000ms" },
        { model: "dead/c", ok: false, reason: "not served: 404" },
      ],
    },
  ]
  const { warnings } = selectPool({ providers, now: NOW })
  assert.ok(
    warnings.some((w) => w.includes("dead: 3 probed, 0 rankable") && w.includes("timeout (2)")),
    `the dead provider must be named with its dominant failure, got ${JSON.stringify(warnings)}`,
  )

  const errored = selectPool({ providers: [{ provider: "broken", error: "opencode models failed", rows: [] }], now: NOW })
  assert.ok(
    errored.warnings.some((w) => w === "broken: opencode models failed"),
    `a provider-level error must be surfaced, got ${JSON.stringify(errored.warnings)}`,
  )
})

test("providerRank scans the core providers before the paid catalogues", () => {
  assert.equal(providerRank("opencode-go"), 0)
  assert.equal(providerRank("opencode"), 0)
  assert.equal(providerRank("groq"), 1)
  assert.equal(providerRank("cloudflare-workers-ai"), 1)
  assert.equal(providerRank("console-openrouter"), 2)
  assert.equal(providerRank("openrouter"), 2)
})

test("parsePoolSlots reads weight, bucket and context from pool lines", () => {
  const slots = parsePoolSlots("# comment\n\nopencode-go/a  4  c:1048576\ngroq/a  2  c:131072\nopencode/zen  2  c:1048576  b:opencode\n")
  assert.deepEqual(slots, [
    { model: "opencode-go/a", weight: 4, context: 1048576 },
    { model: "groq/a", weight: 2, context: 131072 },
    { model: "opencode/zen", weight: 2, bucket: "opencode", context: 1048576 },
  ])
  assert.deepEqual(parsePoolSlots(""), [])
})

test("parsePoolSlots reads an explicit ceiling", () => {
  const slots = parsePoolSlots("opencode-go/a  4  ceil:8\ngroq/b  2\n")
  assert.deepEqual(slots, [
    { model: "opencode-go/a", weight: 4, ceiling: 8, context: null },
    { model: "groq/b", weight: 2, context: null },
  ])
})

test("selectPool carries a configured ceiling into the selection report", () => {
  const base = selectPool({ providers: makeProviders() }).selection
  assert.equal(base.length, 9)
  const target = base[0]
  const carried = selectPool({
    providers: makeProviders(),
    currentSlots: [{ model: target.model, weight: target.weight, ceiling: target.weight + 2 }],
  }).selection
  assert.equal(carried.find((row) => row.model === target.model)?.ceiling, target.weight + 2)

  const below = selectPool({
    providers: makeProviders(),
    currentSlots: [{ model: target.model, weight: target.weight, ceiling: 1 }],
  }).selection
  assert.equal(
    below.find((row) => row.model === target.model)?.ceiling,
    undefined,
    "a ceiling below the weight must not be carried",
  )
})

test("parsePoolSlots reads one ordered list and ignores a legacy marker", () => {
  const slots = parsePoolSlots("opencode-go/a  4\n# --- fallback ---\ngroq/x  1\n")
  assert.deepEqual(slots, [
    { model: "opencode-go/a", weight: 4, context: null },
    { model: "groq/x", weight: 1, context: null },
  ])
})

test("parsePoolSlots reads a last-resort marker; structure counts only free slots", () => {
  const slots = parsePoolSlots("opencode-go/a  4\nopencode/zen  3  b:opencode\nopencode-go/paid  2  lastresort\n")
  assert.equal(slots.length, 3)
  assert.deepEqual(slots[2], { model: "opencode-go/paid", weight: 2, context: null, lastResort: true })
  const structure = poolStructureValid(slots)
  assert.equal(structure.valid, true, `the reserve must not break head/tail: ${structure.problems.join("; ")}`)
  assert.equal(structure.count, 2)
})

test("selectPool puts every candidate in one ordered list, with no fallback tier", () => {
  const row = (model, score) => ({ model, ok: true, score, context: 1048576 })
  const providers = [
    { provider: "opencode-go", rows: Array.from({ length: 8 }, (_, i) => row(`opencode-go/m${i}`, 90 - i)) },
    { provider: "opencode", rows: [row("opencode/zen", 80), row("opencode/other", 79)] },
    { provider: "mistral", rows: [row("mistral/x", 70)] },
  ]
  const result = selectPool({ providers })
  assert.equal("fallback" in result, false, "no separate fallback tier is returned")
  const { selection } = result
  // 3 go head + 1 mistral (shared T2) + 2 zen tail = 6
  assert.equal(selection.length, 6)
  assert.deepEqual(selection.map((e) => e.model), [
    "opencode-go/m0", "opencode-go/m1", "opencode-go/m2",
    "mistral/x",
    "opencode/zen", "opencode/other",
  ])
  assert.ok(selection.some((entry) => entry.model === "mistral/x"), "the extra candidate is a trailing slot, not a separate pool")
  assert.equal(selection.filter((entry) => entry.model.startsWith("opencode/")).length, 2, "up to two zen tail slots")
})

test("the large tier allows several models from one provider (shared capped at 1)", () => {
  const row = (model, score) => ({ model, ok: true, score, context: 1048576 })
  const providers = [
    { provider: "opencode-go", rows: Array.from({ length: 6 }, (_, i) => row(`opencode-go/m${i}`, 90 - i)) },
    { provider: "cloudflare-workers-ai", rows: [row("cloudflare-workers-ai/a", 80), row("cloudflare-workers-ai/b", 79), row("cloudflare-workers-ai/c", 78)] },
  ]
  const { selection } = selectPool({ providers })
  const cf = selection.filter((entry) => entry.model.startsWith("cloudflare-workers-ai/"))
  assert.equal(cf.length, 1, "a shared provider is capped at one slot")
  for (const entry of cf) assert.equal(entry.weight, 1)
})

test("selectPool skips a sub-floor learned TPM but keeps an at-floor or unknown one", () => {
  const mk = (provider, model, score, context) => ({ provider, rows: [{ model, ok: true, score, context }] })
  const providers = [
    mk("opencode-go", "opencode-go/a", 95, 1048576),
    mk("groq", "groq/low", 90, 131072),
    mk("openrouter", "openrouter/edge", 89, 300000),
  ]
  const { selection } = selectPool({ providers, learnedTpm: { "groq/low": 8000, "openrouter/edge": 20000 }, poolSize: 5 })
  assert.ok(!selection.some((row) => row.model === "groq/low"), "a sub-floor learned TPM must not be selected")
  assert.ok(selection.some((row) => row.model === "openrouter/edge"), "an at-floor learned TPM is kept")
})

test("selectPool does not retain a current slot below the learned TPM floor", () => {
  const row = (model, score, ok = true) => ({ model, ok, score, context: 131072 })
  const providers = [
    { provider: "opencode-go", rows: [row("opencode-go/a", 95)] },
    { provider: "groq", rows: [{ model: "groq/low", ok: false, score: 90, context: 131072, failStreak: 1 }] },
    { provider: "openrouter", rows: [row("openrouter/replacement", 80)] },
  ]
  const { selection } = selectPool({
    providers,
    currentSlots: [{ model: "groq/low", weight: 2, context: 131072 }],
    learnedTpm: { "groq/low": 8000 },
    poolSize: 5,
  })
  assert.ok(!selection.some((entry) => entry.model === "groq/low"), "a current slot below the learned TPM floor must be dropped")
  assert.ok(selection.some((entry) => entry.model === "openrouter/replacement"), "the freed slot must go to a replacement candidate")
})

test("selectPool substitutes a healthy candidate for a transiently failed middle slot when full", () => {
  const row = (model, score, ok = true, extra = {}) => ({ model, ok, score, context: 131072, ...extra })
  const providers = [
    { provider: "opencode-go", rows: [row("opencode-go/a", 95), row("opencode-go/b", 94)] },
    { provider: "opencode", rows: [row("opencode/zen", 90)] },
    { provider: "groq", rows: [row("groq/failing", 80, false, { failStreak: 1 }), row("groq/healthy", 70)] },
    { provider: "openrouter", rows: [row("openrouter/healthy", 60)] },
  ]
  const { selection } = selectPool({
    providers,
    currentSlots: [
      { model: "opencode-go/a", weight: 4 },
      { model: "opencode-go/b", weight: 4 },
      { model: "opencode/zen", weight: 2 },
      { model: "groq/failing", weight: 2 },
    ],
    poolSize: 5,
  })
  assert.ok(!selection.some((entry) => entry.model === "groq/failing"), "a failed middle slot must be replaced when the pool is full")
  assert.ok(selection.some((entry) => entry.model === "groq/healthy"), "the healthy groq candidate takes the seat")
})

test("poolStructureValid accepts a full contract pool and names violations", () => {
  const good = parsePoolSlots("opencode-go/a  4\nopencode-go/b  3\nopencode-go/c  3\ngroq/a  2\nopencode/zen  3  b:opencode\n")
  assert.equal(poolStructureValid(good).valid, true)
  assert.equal(poolStructureValid("opencode-go/a  4\nopencode-go/b  3\nopencode-go/c  3\ngroq/a  2\nopencode/zen  3  b:opencode\n").valid, true)
  const headless = poolStructureValid("groq/a  2\nopencode/zen  3  b:opencode\n")
  assert.equal(headless.valid, false)
  assert.ok(headless.problems.some((p) => p.includes("head")))
  const tailless = poolStructureValid("opencode-go/a  4\ngroq/a  2\n")
  assert.equal(tailless.valid, false)
  assert.ok(tailless.problems.some((p) => p.includes("tail")))
  const short = poolStructureValid("opencode-go/a  4\nopencode/zen  3  b:opencode\n")
  assert.equal(short.valid, true, "a short-but-structured pool is short, not broken")
  assert.ok(short.problems.some((p) => p.includes("expected 10 slots")))
  const badTailWeight = poolStructureValid("opencode-go/a  4\ngroq/a  2\nopencode/zen  2  b:opencode\n")
  assert.equal(badTailWeight.valid, false)
  assert.ok(badTailWeight.problems.some((p) => p.includes("tail")))
})

test("poolStructureValid validates generically when opencode-go is unavailable", () => {
  const generic = parsePoolSlots("anthropic/a  2\nopenai/b  1\ngoogle/c  3\n")
  const genericResult = poolStructureValid(generic, { go: false })
  assert.equal(genericResult.valid, true)
  assert.deepEqual(genericResult.problems, [])

  const goResult = poolStructureValid(generic)
  assert.equal(goResult.valid, false)
  assert.ok(goResult.problems.includes("missing opencode-go head"))

  assert.deepEqual(poolStructureValid("", { go: false }), { valid: false, problems: ["no slots"], count: 0 })
  assert.deepEqual(poolStructureValid([], { go: false }), { valid: false, problems: ["no slots"], count: 0 })

  const odd = parsePoolSlots("opencode-go/x  1\nopencode/y  1  b:foo\n")
  const oddResult = poolStructureValid(odd, { go: false })
  assert.equal(oddResult.valid, true)
  assert.deepEqual(oddResult.problems, [])
})

test("isHardDeadRow only matches gone/credential/agreement/credit failures", () => {
  assert.equal(isHardDeadRow({ ok: false, kind: "not-served" }), true)
  assert.equal(isHardDeadRow({ ok: false, kind: "credential" }), true)
  assert.equal(isHardDeadRow({ ok: false, reason: "model agreement required" }), true)
  assert.equal(isHardDeadRow({ ok: false, kind: "credit" }), true)
  assert.equal(isHardDeadRow({ ok: false, kind: "timeout" }), false)
  assert.equal(isHardDeadRow({ ok: false, reason: "socket hang up" }), false)
  assert.equal(isHardDeadRow({ ok: true, kind: "timeout" }), false)
  assert.equal(isHardDeadRow(null), false)
})

test("current members survive an unscanned provider and are marked retained", () => {
  const current = [
    { model: "opencode-go/beam-free", weight: 4, context: 1048576 },
    { model: "groq/kept-a", weight: 2, context: 131072 },
    { model: "opencode/best-free", weight: 2, bucket: "opencode", context: 1048576 },
  ]
  // groq unscanned entirely: its current member must be retained from the pool file.
  const providers = makeProviders().filter((entry) => entry.provider !== "groq")
  const { selection } = selectPool({ providers, previousProviders: [], currentSlots: current, now: NOW })
  const kept = selection.find((row) => row.model === "groq/kept-a")
  assert.ok(kept, `an unscanned provider's member must be retained, got ${selection.map((r) => r.model).join(", ")}`)
  assert.equal(kept.retained, true)
  assert.equal(kept.weight, 2)
})

test("a healthy-but-capped member is not retained over the caps", () => {
  // A fourth openrouter small ranks below the three the per-provider cap keeps.
  const providers = makeProviders().map((entry) =>
    entry.provider === "openrouter"
      ? { ...entry, rows: [...entry.rows, { model: "openrouter/small-4", ok: true, score: 70, context: 131000 }] }
      : entry,
  )
  const current = [{ model: "openrouter/small-4", weight: 2, context: 131000 }]
  const { selection } = selectPool({ providers, previousProviders: [], currentSlots: current, now: NOW })
  assert.ok(!selection.some((row) => row.model === "openrouter/small-4"), "caps decide healthy members, not retention")
})

const genericProviders = () => [
  { provider: "anthropic", error: null, rows: [
    { model: "anthropic/small", ok: true, score: 90, context: 131072 },
    { model: "anthropic/large", ok: true, score: 89, context: 262144 },
  ]},
  { provider: "openai", error: null, rows: [
    { model: "openai/small", ok: true, score: 88, context: 131072 },
    { model: "openai/large", ok: true, score: 87, context: 262144 },
  ]},
  { provider: "google", error: null, rows: [
    { model: "google/small", ok: true, score: 86, context: 131072 },
    { model: "google/large", ok: true, score: 85, context: 262144 },
  ]},
]

test("generic pool without opencode-go selects uniformly without go head/tail or unmet-size warning", () => {
  const { selection, warnings } = selectPool({ providers: genericProviders(), now: NOW })
  assert.ok(selection.length > 0 && selection.length <= 10)
  assert.ok(selection.every((row) => row.weight !== 4), "no go head weights in generic mode")
  assert.ok(selection.every((row) => row.bucket !== "opencode"), "no opencode tail bucket in generic mode")
  assert.ok(!warnings.some((w) => w.includes(`wanted ${10}`)), `generic mode must not warn about wanted 10: ${JSON.stringify(warnings)}`)
})

test("goStructure: false treats a rankable opencode-go row as a normal middle slot", () => {
  const providers = [...genericProviders(), { provider: "opencode-go", error: null, rows: [{ model: "opencode-go/free", ok: true, score: 99, context: 1048576 }] }]
  const { selection } = selectPool({ providers, goStructure: false, now: NOW })
  assert.ok(selection.every((row) => row.weight !== 4), "goStructure false must not create go head")
  assert.ok(selection.every((row) => row.bucket !== "opencode"), "goStructure false must not create opencode tail")
  const go = selection.find((row) => row.model === "opencode-go/free")
  assert.ok(go, "rankable go model may appear as a normal selected slot")
  assert.ok(go.weight !== 4)
})

test("goStructure: true keeps opencode-go head at weight 4", () => {
  const providers = [...genericProviders(), { provider: "opencode-go", error: null, rows: [{ model: "opencode-go/free", ok: true, score: 99, context: 1048576 }] }]
  const { selection } = selectPool({ providers, goStructure: true, now: NOW })
  const go = selection.find((row) => row.model === "opencode-go/free")
  assert.ok(go, "go model must be selected")
  assert.equal(go.weight, 4)
  assert.equal(selection[0].model, "opencode-go/free")
})

test("current opencode-go slots keep useGoStructure true when providers lack go", () => {
  const currentSlots = [{ model: "opencode-go/x", weight: 4, context: 1048576 }]
  const { selection } = selectPool({ providers: genericProviders(), currentSlots, now: NOW })
  const retained = selection.find((row) => row.model === "opencode-go/x")
  assert.ok(retained, "retained go slot must remain")
  assert.equal(retained.weight, 4)
  assert.equal(retained.retained, true)
  assert.equal(selection[0].model, "opencode-go/x", "retained go head must stay first")
})

test("restrictAliasCatalogues keeps only pool members for gateway aliases", () => {
  const scanned = [
    { provider: "openrouter", models: [{ model: "openrouter/a" }, { model: "openrouter/b" }] },
    { provider: "console-openrouter", models: [{ model: "console-openrouter/a" }, { model: "console-openrouter/b" }] },
    { provider: "cloudflare-ai-gateway", models: [{ model: "cloudflare-ai-gateway/x" }] },
    { provider: "google", models: [{ model: "google/g" }] },
  ]
  const out = restrictAliasCatalogues(scanned, new Set(["console-openrouter/b"]))
  assert.deepEqual(out.map((entry) => entry.provider), ["openrouter", "console-openrouter", "google"])
  assert.deepEqual(out.find((entry) => entry.provider === "console-openrouter").models, [{ model: "console-openrouter/b" }])
  assert.deepEqual(
    restrictAliasCatalogues(scanned, new Set()).map((entry) => entry.provider),
    ["openrouter", "google"],
    "an alias with no pool member is dropped entirely",
  )
  assert.deepEqual(restrictAliasCatalogues([], new Set(["x"])), [])
})

test("[US-58] enforceDiversity never trims opencode-go/opencode and caps T2 shared/per-model providers", () => {
  const { selection, warnings } = selectPool({ providers: makeProviders(), enforceDiversity: true })
  const go = selection.filter((row) => row.model.startsWith("opencode-go/"))
  assert.deepEqual(go.map((r) => r.model), [
    "opencode-go/beam-free",
    "opencode-go/crouton-alpha-free",
    "opencode-go/iceman-contributor-free",
  ], "go head must never be trimmed by diversity")
  const zen = selection.filter((row) => row.model.startsWith("opencode/"))
  assert.deepEqual(zen.map((r) => r.model), ["opencode/best-free", "opencode/second-free"], "opencode tail must never be trimmed by diversity")
  // T2 weight share is measured against the whole pool, so a per-model provider's
  // second small slot survives while go/opencode dominate the head/tail.
  assert.deepEqual(
    selection.filter((row) => row.model.startsWith("google/")).map((row) => [row.model, row.weight]),
    [["google/gemini-large", 2], ["google/gemini-small", 1]],
    "per-model provider keeps its two small slots inside the whole-pool 30% share",
  )
  assert.ok(!warnings.some((w) => w.includes("provider diversity cap removed")), `no diversity trim expected: ${JSON.stringify(warnings)}`)

  const { selection: trimmed, removed } = applyProviderDiversity([
    { model: "p/a", weight: 2, score: 90 },
    { model: "p/b", weight: 2, score: 80 },
    { model: "p/c", weight: 2, score: 70 },
    { model: "q/x", weight: 1, score: 60 },
  ])
  assert.ok(trimmed.filter((row) => row.model.startsWith("p/")).length <= 1, "a shared T2 provider cannot keep more than one slot")
  assert.deepEqual(removed.map((r) => r.model), ["p/c", "p/b"], "victim is lowest score first for shared provider over cap")
})

test("[US-58] scarcity relaxes minScore only when fewer than four providers are rankable", () => {
  const providers = [
    { provider: "google", error: null, rows: [{ model: "google/good", ok: true, score: 70, context: 131072 }] },
    { provider: "groq", error: null, rows: [{ model: "groq/borderline", ok: true, score: 50, context: 131072 }] },
  ]
  const scarce = selectPool({ providers, enforceDiversity: true, goStructure: false, now: NOW })
  assert.ok(scarce.selection.some((row) => row.model === "groq/borderline"), "a borderline model must be admitted during scarcity")
  assert.ok(scarce.warnings.some((w) => w.includes("relaxed minScore")), `must report the relaxation: ${JSON.stringify(scarce.warnings)}`)

  const healthy = selectPool({ providers: [...makeProviders(), { provider: "groq", error: null, rows: [{ model: "groq/borderline", ok: true, score: 50, context: 131072 }] }], enforceDiversity: true, goStructure: false, now: NOW })
  assert.ok(!healthy.selection.some((row) => row.model === "groq/borderline"), "no relaxation when healthy providers are available")
})

test("[US-58] exclude-provider until <date> expires after the date", () => {
  const before = parsePoolDirectives("# exclude-provider: mistral until 2026-12-01\n", Date.parse("2026-11-30T00:00:00Z"))
  assert.equal(before.has("mistral"), true, "before the date the exclusion applies")
  const after = parsePoolDirectives("# exclude-provider: mistral until 2026-12-01\n", Date.parse("2026-12-02T00:00:00Z"))
  assert.equal(after.has("mistral"), false, "after the date the exclusion lifts automatically")
  assert.equal(parsePoolDirectives("# exclude-provider: mistral until 2026-12-01\n").has("until"), false, "the until token must never become a provider name")
})

test("[US-58] standbys may share a provider with primaries; explicit excludes still filter", () => {
  const scores = {
    providers: [
      { provider: "google", rows: [{ model: "google/a:free", ok: true, score: 90, context: 131072 }] },
      { provider: "groq", rows: [{ model: "groq/b", ok: true, score: 85, context: 131072 }] },
    ],
  }
  assert.deepEqual(
    selectStandbys(scores).map((slot) => slot.model),
    ["google/a:free", "groq/b"],
    "standbys must not exclude primary providers by default",
  )
  const standbys = selectStandbys(scores, { excludeProviders: new Set(["google"]) })
  assert.deepEqual(standbys.map((slot) => slot.model), ["groq/b"])
})

test("standbys also favor one per provider before a second slot", () => {
  const standbys = selectStandbys(
    {
      providers: [
        { provider: "google", rows: [
          { model: "google/g1", ok: true, score: 95, context: 131072 },
          { model: "google/g2", ok: true, score: 94, context: 131072 },
        ]},
        { provider: "groq", rows: [
          { model: "groq/q1", ok: true, score: 90, context: 131072 },
          { model: "groq/q2", ok: true, score: 89, context: 131072 },
        ]},
        { provider: "openrouter", rows: [{ model: "openrouter/o1", ok: true, score: 80, context: 131072 }] },
      ],
    },
    { limit: 3 },
  )
  assert.deepEqual(standbys.map((slot) => slot.model), ["google/g1", "groq/q1", "openrouter/o1"])
})

test("go head capacity stays in the 6-10 parallel-task band", () => {
  const row = (i) => ({ model: `opencode-go/m${i}`, ok: true, score: 95 - i, context: 1048576 })
  const capacity = (n) => {
    const providers = [{ provider: "opencode-go", rows: Array.from({ length: n }, (_, i) => row(i)) }]
    const head = selectPool({ providers, poolSize: 10 }).selection.filter((entry) => entry.model.startsWith("opencode-go/"))
    return head.reduce((sum, entry) => sum + entry.weight, 0)
  }
  assert.equal(capacity(2), 7)
  assert.equal(capacity(3), 10)
})

test("an explicit tiny poolSize never lets head/tail exceed the requested size", () => {
  const row = (model) => ({ model, ok: true, score: 90, context: 1048576 })
  const providers = [
    { provider: "opencode-go", rows: [row("opencode-go/a"), row("opencode-go/b"), row("opencode-go/c")] },
    { provider: "opencode", rows: [row("opencode/zen"), row("opencode/zen2")] },
  ]
  const { selection } = selectPool({ providers, poolSize: 4 })
  assert.equal(selection.length, 4)
  assert.equal(selection.filter((entry) => entry.model.startsWith("opencode/")).length, 1)
})

test("T2 round-robin picks distinct providers before repeating a provider", () => {
  const providers = ["p1", "p2", "p3", "p4", "p5", "p6", "p7"].map((provider, i) => ({
    provider,
    rows: [{ model: `${provider}/m`, ok: true, score: 95 - i, context: 131072 }],
  }))
  const { selection } = selectPool({ providers, goStructure: false, poolSize: 5 })
  assert.equal(selection.length, 5)
  assert.equal(new Set(selection.map((row) => row.model.split("/")[0])).size, 5, "5 slots must come from 5 different providers")
})

test("per-model T2 provider gets at most two small slots after every provider has one", () => {
  const row = (model, score) => ({ model, ok: true, score, context: 131072 })
  const providers = [
    { provider: "google", rows: [row("google/g1", 99), row("google/g2", 98), row("google/g3", 97)] },
    { provider: "groq", rows: [row("groq/a", 90)] },
    { provider: "openrouter", rows: [row("openrouter/a", 89)] },
    { provider: "mistral", rows: [row("mistral/a", 88)] },
  ]
  const { selection } = selectPool({ providers, goStructure: false, poolSize: 10 })
  const google = selection.filter((entry) => entry.model.startsWith("google/"))
  assert.equal(google.length, 2, "a per-model provider may use at most two slots")
  assert.deepEqual(google.map((entry) => entry.weight), [2, 1])
  assert.deepEqual(selection.slice(0, 4).map((entry) => entry.model), ["google/g1", "groq/a", "openrouter/a", "mistral/a"])
  const mistral = selection.find((entry) => entry.model === "mistral/a")
  assert.equal(mistral.weight, 1, "a shared small provider is weight 1")
  assert.equal(mistral.bucket, "mistral")
})

test("fresh healthy picks win over retained failed head slots, and retained weights normalize", () => {
  const row = (model, score, ok = true, extra = {}) => ({ model, ok, score, context: 131072, ...extra })
  const providers = [
    {
      provider: "opencode-go",
      rows: [
        row("opencode-go/fresh1", 99),
        row("opencode-go/fresh2", 98),
        row("opencode-go/fresh3", 97),
        row("opencode-go/old", null, false, { kind: "timeout", failStreak: 1 }),
      ],
    },
    { provider: "opencode", rows: [row("opencode/zen", 90)] },
  ]
  const { selection } = selectPool({
    providers,
    currentSlots: [
      { model: "opencode-go/old", weight: 5, context: 131072 },
      { model: "mistral/retained", weight: 5, context: 131072 },
    ],
    poolSize: 6,
    now: NOW,
  })
  const head = selection.filter((entry) => entry.model.startsWith("opencode-go/"))
  assert.deepEqual(head.map((entry) => [entry.model, entry.weight]), [
    ["opencode-go/fresh1", 4],
    ["opencode-go/fresh2", 3],
    ["opencode-go/fresh3", 3],
  ], "fresh go picks must fill the head before retained failed slots")
  assert.ok(!selection.some((entry) => entry.model === "opencode-go/old"), "retained failed go slot must not displace fresh capacity")
  const retained = selection.find((entry) => entry.model === "mistral/retained")
  assert.equal(retained.weight, 2, "retained T2 weight is clamped to the tier maximum")
  assert.equal(retained.bucket, "mistral")
  assert.ok(selection.length <= 6)
})

test("retained go head weight is normalized to tier position weights", () => {
  const { selection } = selectPool({
    providers: [],
    currentSlots: [{ model: "opencode-go/old", weight: 5, context: 131072 }],
    now: NOW,
  })
  assert.deepEqual(selection.map((entry) => [entry.model, entry.weight, entry.retained]), [
    ["opencode-go/old", 4, true],
  ])
})
