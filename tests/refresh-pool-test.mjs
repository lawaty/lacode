// refresh-pool: the writer consumes the scorer's selection and schedules retries.
//
// Run with: node --test tests/refresh-pool-test.mjs

import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { fileURLToPath } from "node:url"
import { applyScanBench, buildPool, bumpCanaryAttempts, canaryBackoffSeconds, canaryRetryFile, compactRefreshSummary, computeScanBench, coolingPoolMembers, degradedRetryDelay, degradedRetryPlan, desktopNotifySuppressed, emitRefreshEvent, observedExclusions, poolSlotCount, readCanaryAttempts, renderTimerUnits, resetCanaryAttempts, scanBenchFile, scheduleRetry, scheduleRetrySoon, shouldKeepPool, updateCanaryAttempts, writeRefreshStatus } from "../scripts/refresh-pool.mjs"

const NOW = new Date("2026-11-06T12:00:00.000Z")
const GENERATED = "2026-11-06T03:41:14.089Z"

const CURRENT_POOL = `# LaCode pool — one model per line:  <provider>/<model-id>  [weight]
#
# weight is optional (default 1).

cerebras/gpt-oss-120b                            2
opencode/deepseek-v4.1-flash-free                3  b:opencode
`

const SELECTION = [
  { model: "opencode-go/beam-free", weight: 4, context: 1048576 },
  { model: "opencode-go/crouton-alpha-free", weight: 3, context: 1048576 },
  { model: "opencode-go/iceman-contributor-free", weight: 3, context: 262144 },
  { model: "openrouter/cohere/north-mini-code:free", weight: 2, context: 256000 },
  { model: "console-openrouter/cohere/north-mini-code:free", weight: 2, context: 256000 },
  { model: "groq/openai/gpt-oss-20b", weight: 2, context: 131072 },
  { model: "opencode/crouton-alpha-free", weight: 3, bucket: "opencode", context: 1048576 },
]

const makeScores = (overrides = {}) => ({
  generatedAt: GENERATED,
  providers: [],
  selection: SELECTION,
  warnings: ["only 7 scorable model(s) available, wanted 10"],
  ...overrides,
})

test("desktopNotifySuppressed suppresses real notifications only under node --test without an explicit helper", () => {
  assert.equal(desktopNotifySuppressed({ NODE_TEST_CONTEXT: "x" }), true)
  assert.equal(desktopNotifySuppressed({ NODE_TEST_CONTEXT: "x", OC_NOTIFY_HELPER: "/tmp/h" }), false)
  assert.equal(desktopNotifySuppressed({}), false)
})

test("buildPool writes ceil: when the selection raises a slot's ceiling", () => {
  const { slots } = buildPool({
    scores: makeScores({ selection: [{ model: "openrouter/x:free", weight: 2, ceiling: 5, context: null }] }),
    currentPoolText: CURRENT_POOL,
    now: NOW,
  })
  assert.deepEqual(slots, ["openrouter/x:free  2  ceil:5  b:openrouter"])
})

test("buildPool omits ceil: when the ceiling equals the weight", () => {
  const { slots } = buildPool({
    scores: makeScores({ selection: [{ model: "openrouter/x:free", weight: 2, ceiling: 2, context: null }] }),
    currentPoolText: CURRENT_POOL,
    now: NOW,
  })
  assert.deepEqual(slots, ["openrouter/x:free  2  b:openrouter"])
})


test("buildPool drops models with recent observed hard failures", () => {
  const { slots, warnings } = buildPool({
    scores: makeScores(),
    currentPoolText: CURRENT_POOL,
    now: NOW,
    excludedModels: new Set(["opencode-go/beam-free"]),
  })
  assert.ok(!slots.some((slot) => slot.startsWith("opencode-go/beam-free ")), "an excluded model must not be written")
  assert.ok(warnings.some((line) => line.includes("observed hard-failure")), "the exclusion must be reported")
})

test("buildPool never writes a fallback section", () => {
  const { text } = buildPool({
    scores: makeScores({ fallback: [{ model: "mistral/x", weight: 1, bucket: "mistral", context: null }] }),
    currentPoolText: CURRENT_POOL,
    now: NOW,
  })
  assert.ok(!text.includes("# --- fallback ---"), "the marker must not be written")
  assert.ok(!text.includes("mistral/x"), "a legacy score-file fallback must be ignored")
})


test("a legacy score file keeps the configured ceiling and ignores its fallback section", () => {
  const current = [
    "# header",
    "opencode-go/a  4  ceil:8  c:1048576",
    "# --- fallback ---",
    "mistral/x  1  c:131072",
    "",
  ].join("\n")
  const legacy = makeScores({
    selection: [{ model: "opencode-go/a", weight: 4, context: 1048576 }],
    fallback: undefined,
  })
  const kept = buildPool({ scores: legacy, currentPoolText: current, now: NOW })
  assert.deepEqual(kept.slots, ["opencode-go/a  4  ceil:8  c:1048576"])
  assert.ok(!kept.text.includes("# --- fallback ---"))
  assert.ok(!kept.text.includes("mistral/x"), "a legacy fallback section is not carried forward")

  const explicit = buildPool({
    scores: makeScores({ selection: [{ model: "opencode-go/a", weight: 4, context: 1048576 }], fallback: [] }),
    currentPoolText: current,
    now: NOW,
  })
  assert.ok(!explicit.text.includes("# --- fallback ---"))
})

const RESERVE_WINNER = {
  model: "opencode-go/paid",
  input: 0.1,
  output: 0.2,
  blended: 0.3,
  context: 1048576,
  computedAt: "2026-12-05T00:00:00.000Z",
}

test("buildPool always keeps the paid winners warm (two lines, after standbys)", () => {
  const scores = makeScores({
    paidReserve: { winners: [RESERVE_WINNER, { ...RESERVE_WINNER, model: "opencode-go/paid2" }] },
  })
  const built = buildPool({ scores, currentPoolText: CURRENT_POOL, now: NOW })
  assert.deepEqual(built.reserve, [
    "opencode-go/paid  2  c:1048576  in:0.1  out:0.2  lastresort",
    "opencode-go/paid2  2  c:1048576  in:0.1  out:0.2  lastresort",
  ])
  assert.ok(built.text.trimEnd().endsWith("lastresort"))
})

test("buildPool rewires the paid reserve when the winner changes", () => {
  const current = `${CURRENT_POOL}\nopencode-go/old  2  c:1048576  lastresort\n`
  const scores = makeScores({ paidReserve: { winner: RESERVE_WINNER } })
  const built = buildPool({ scores, currentPoolText: current, now: NOW })
  assert.deepEqual(built.reserve, ["opencode-go/paid  2  c:1048576  in:0.1  out:0.2  lastresort"])
  assert.ok(!built.text.includes("opencode-go/old"), "the stale reserve line is replaced")
})

test("poolSlotCount and shouldKeepPool ignore the paid reserve", () => {
  const withReserve = `${CURRENT_POOL}\nopencode-go/paid  2  lastresort\n`
  assert.equal(poolSlotCount(withReserve), poolSlotCount(CURRENT_POOL))
  assert.equal(
    shouldKeepPool({ currentPoolText: withReserve, newSlots: CURRENT_POOL.split("\n").filter(Boolean) }).keep,
    false,
    "the reserve must not change the keep verdict",
  )
})

test("carried-over standby drops models present in excludedModels (degraded scan)", () => {
  const current = [
    ...CURRENT_POOL.trimEnd().split("\n"),
    "",
    "# --- standby ---",
    "groq/old-ok  1  c:131072",
    "groq/dead-model  1  c:131072",
    "",
  ].join("\n")
  // No provider rows => selectStandbys returns nothing (computed block empty),
  // so the carry-over path would normally keep the existing standby block.
  // The dead model must be filtered out before the never-shrink comparison.
  const { text } = buildPool({
    scores: makeScores({ providers: [] }),
    currentPoolText: current,
    now: NOW,
    excludedModels: new Set(["groq/dead-model"]),
  })
  assert.ok(!text.includes("groq/dead-model"), `dead standby model must not survive carry-over:\n${text}`)
  assert.ok(text.includes("groq/old-ok"), `healthy standby model must be preserved:\n${text}`)
})

test("carried-over same-provider standbys survive a degraded scan under enforceDiversity", () => {
  const current = [
    ...CURRENT_POOL.trimEnd().split("\n"),
    "",
    "# --- standby ---",
    "openrouter/standby-same:free  1  c:256000  b:openrouter",
    "google/standby-other  1  c:131072",
    "",
  ].join("\n")
  const { text } = buildPool({
    scores: makeScores({ providers: [] }),
    currentPoolText: current,
    now: NOW,
    enforceDiversity: true,
  })
  assert.ok(text.includes("openrouter/standby-same:free"), `same-provider standby must be preserved:\n${text}`)
  assert.ok(text.includes("google/standby-other"), `disjoint standby must be preserved:\n${text}`)
})

test("carried-over standbys drop primary models, paid models, and paid-winner providers", () => {
  const current = [
    ...CURRENT_POOL.trimEnd().split("\n"),
    "",
    "# --- standby ---",
    "openrouter/cohere/north-mini-code:free  1  c:256000  b:openrouter",
    "google/paid-other  1  c:131072",
    "google/standby-paid-provider  1  c:131072",
    "mistral/healthy-standby  1  c:131072  b:mistral",
    "",
  ].join("\n")
  const scores = makeScores({
    providers: [],
    paidReserve: { winners: [{ ...RESERVE_WINNER, model: "google/paid-other" }] },
  })
  const { text } = buildPool({ scores, currentPoolText: current, now: NOW, enforceDiversity: true })
  assert.equal(
    (text.match(/^openrouter\/cohere\/north-mini-code:free\b/gm) || []).length,
    1,
    `a standby duplicating a primary model must be dropped:\n${text}`,
  )
  assert.ok(!text.includes("google/paid-other  1"), `a standby duplicating a paid model must be dropped:\n${text}`)
  assert.ok(!text.includes("google/standby-paid-provider"), `a standby on a paid-winner provider must be dropped:\n${text}`)
  assert.ok(text.includes("mistral/healthy-standby"), `a healthy disjoint standby must be preserved:\n${text}`)
})

test("healthy scan replaces the standby block wholesale", () => {
  const current = [
    ...CURRENT_POOL.trimEnd().split("\n"),
    "",
    "# --- standby ---",
    "groq/old-standby  1  c:131072",
    "",
  ].join("\n")
  // Provide a provider row that selectStandbys will pick as a standby (scorable,
  // not in selection, not paid). Use a large-context openrouter model so it is
  // eligible and the computed block is non-empty (>= existing length of 2 lines? marker+1).
  const scores = makeScores({
    providers: [
      {
        provider: "openrouter",
        rows: [
          { model: "openrouter/fresh-standby:free", ok: true, score: 80, context: 256000 },
        ],
      },
    ],
  })
  const { text } = buildPool({ scores, currentPoolText: current, now: NOW })
  assert.ok(text.includes("openrouter/fresh-standby:free"), `healthy scan should write computed standby:\n${text}`)
  assert.ok(!text.includes("groq/old-standby"), `healthy scan should replace old standby block wholesale:\n${text}`)
})

// `readPaidReserve` was removed: paidReserve is now a numeric runtime cap (0
// disables), and the writer always keeps the paid lines warm.

test("buildPool writes the scorer selection in order", () => {
  const { text, slots, chosen, warnings } = buildPool({
    scores: makeScores(),
    currentPoolText: CURRENT_POOL,
    now: NOW,
  })

  assert.deepEqual(chosen.selected, SELECTION.map((entry) => entry.model))
  assert.deepEqual(warnings, ["only 7 scorable model(s) available, wanted 10"])
  assert.deepEqual(slots, [
    "opencode-go/beam-free  4  c:1048576",
    "opencode-go/crouton-alpha-free  3  c:1048576",
    "opencode-go/iceman-contributor-free  3  c:262144",
    "openrouter/cohere/north-mini-code:free  2  c:256000  b:openrouter",
    "console-openrouter/cohere/north-mini-code:free  2  c:256000  b:console-openrouter",
    "groq/openai/gpt-oss-20b  2  c:131072",
    "opencode/crouton-alpha-free  3  c:1048576  b:opencode",
  ])

  assert.ok(text.includes("# LaCode pool — one model per line"))
  assert.ok(!text.includes("cerebras/gpt-oss-120b"))
  assert.ok(!text.includes("opencode/deepseek-v4.1-flash-free"))

  const refreshLines = text.split("\n").filter((line) => /^#\s*Refreshed\b/.test(line))
  assert.equal(refreshLines.length, 1)
  assert.match(refreshLines[0], /Refreshed 2026-11-06T12:00:00\.000Z/)
  assert.match(refreshLines[0], /scores generated 2026-11-06T03:41:14\.089Z/)
})

test("buildPool emits shared-provider buckets and leaves per-model providers unbucketed", () => {
  const { slots } = buildPool({
    scores: makeScores({
      selection: [
        { model: "opencode-go/a", weight: 4, context: null },
        { model: "mistral/a", weight: 1, context: null },
        { model: "google/a", weight: 2, context: null },
        { model: "groq/a", weight: 2, context: null },
        { model: "omniroute/a", weight: 1, context: null },
        { model: "opencode/zen", weight: 3, bucket: "opencode", context: null },
      ],
    }),
    currentPoolText: CURRENT_POOL,
    now: NOW,
  })
  assert.deepEqual(slots, [
    "opencode-go/a  4",
    "mistral/a  1  b:mistral",
    "google/a  2",
    "groq/a  2",
    "omniroute/a  1  b:omniroute",
    "opencode/zen  3  b:opencode",
  ])
})

test("buildPool clamps out-of-range weights to tier caps and warns", () => {
  const { slots, warnings } = buildPool({
    scores: makeScores({
      selection: [
        { model: "opencode-go/a", weight: 5, context: null },
        { model: "mistral/a", weight: 5, context: null },
        { model: "opencode/zen", weight: 5, bucket: "opencode", context: null },
      ],
    }),
    currentPoolText: CURRENT_POOL,
    now: NOW,
  })
  assert.deepEqual(slots, [
    "opencode-go/a  4",
    "mistral/a  2  b:mistral",
    "opencode/zen  4  b:opencode",
  ])
  assert.ok(warnings.some((line) => line.includes("clamped slot weight for opencode-go/a from 5 to 4")))
  assert.ok(warnings.some((line) => line.includes("clamped slot weight for mistral/a from 5 to 2")))
  assert.ok(warnings.some((line) => line.includes("clamped slot weight for opencode/zen from 5 to 4")))
})

test("buildPool never writes more than POOL_SIZE primary slots", () => {
  const selection = [
    { model: "opencode-go/a", weight: 4, context: null },
    { model: "opencode-go/b", weight: 3, context: null },
    ...Array.from({ length: 8 }, (_, i) => ({ model: `p${i + 1}/m`, weight: 1, context: null })),
    { model: "opencode/zen1", weight: 3, bucket: "opencode", context: null },
    { model: "opencode/zen2", weight: 3, bucket: "opencode", context: null },
  ]
  const { slots, warnings } = buildPool({
    scores: makeScores({ selection }),
    currentPoolText: CURRENT_POOL,
    now: NOW,
  })
  assert.equal(slots.length, 10)
  assert.ok(slots.some((line) => line.startsWith("opencode-go/")))
  assert.ok(slots.some((line) => line.startsWith("opencode/zen1")))
  assert.ok(slots.some((line) => line.startsWith("opencode/zen2")))
  assert.ok(warnings.some((line) => line.includes(`to fit ${10}`)))
})

test("consecutive runs do not duplicate the refresh comment", () => {
  const first = buildPool({ scores: makeScores(), currentPoolText: CURRENT_POOL, now: NOW })
  const second = buildPool({
    scores: makeScores(),
    currentPoolText: first.text,
    now: new Date("2026-11-07T12:00:00.000Z"),
  })

  assert.deepEqual(second.slots, first.slots)
  const refreshLines = second.text.split("\n").filter((line) => /^#\s*Refreshed\b/.test(line))
  assert.equal(refreshLines.length, 1)
  assert.match(refreshLines[0], /2026-11-07T12:00:00\.000Z/)

  // A chained run must not grow the blank-line run: the header keeps the
  // previous blank separator, so without trimming every run adds one more.
  const blankLines = (text) => text.replace(/\n$/, "").split("\n").filter((line) => line.trim() === "").length
  assert.equal(blankLines(first.text), 1)
  assert.equal(blankLines(second.text), 1)
})

test("fail-closed on missing or invalid scores shape", () => {
  for (const scores of [null, { nope: true }, "bad", { providers: [] }]) {
    assert.throws(
      () => buildPool({ scores, currentPoolText: CURRENT_POOL, now: NOW }),
      /missing or invalid/,
    )
  }
})

test("fail-closed when the selection is empty or entirely invalid", () => {
  for (const selection of [[], [{ model: "no-provider", weight: 0 }]]) {
    assert.throws(
      () => buildPool({ scores: makeScores({ selection }), currentPoolText: CURRENT_POOL, now: NOW }),
      /no selected models/,
    )
  }
})

test("empty current pool keeps header semantics", () => {
  const { text, slots } = buildPool({
    scores: makeScores(),
    currentPoolText: "# header only\n\n",
    now: NOW,
  })
  assert.ok(text.includes("# header only"))
  assert.equal(slots.length, 7)
  assert.equal(slots[0], "opencode-go/beam-free  4  c:1048576")
})

test("a selection entry with context null produces no c: token", () => {
  const { slots } = buildPool({
    scores: makeScores({ selection: [{ model: "openrouter/no-context:free", weight: 2, context: null }] }),
    currentPoolText: CURRENT_POOL,
    now: NOW,
  })
  assert.equal(slots[0], "openrouter/no-context:free  2  b:openrouter")
})

test("header is go-specific for go-bearing selections and provider-neutral otherwise", () => {
  const go = buildPool({ scores: makeScores(), currentPoolText: CURRENT_POOL, now: NOW })
  const goLine = go.text.split("\n").find((line) => /^#\s*Refreshed\b/.test(line))
  assert.match(goLine, /opencode-go head first \(w4\/w3\/w3\)/)

  const generic = buildPool({
    scores: makeScores({ selection: [{ model: "anthropic/claude", weight: 1, context: null }, { model: "openai/gpt", weight: 1, context: null }] }),
    currentPoolText: "anthropic/claude  1\nopenai/gpt  1\n",
    now: NOW,
  })
  const genericLine = generic.text.split("\n").find((line) => /^#\s*Refreshed\b/.test(line))
  assert.match(genericLine, /score-ranked provider-diverse models/)
  assert.ok(!genericLine.includes("opencode-go head"), "provider-neutral header must not claim an opencode-go-first layout")
})

test("scheduleRetry runs systemd-run at the reset", () => {
  const calls = []
  const exec = (file, args) => calls.push([file, ...args])
  const result = scheduleRetry(
    { after: "2026-11-06T13:00:00.000Z", models: ["openrouter/limited:free"] },
    {
      now: () => Date.parse("2026-11-06T12:00:00.000Z"),
      exec,
      scriptPath: "/repo/scripts/refresh-pool.mjs",
      nodePath: "/usr/bin/node",
      home: "/home/tester",
    },
  )

  assert.deepEqual(result, { scheduled: true, seconds: 3600, after: "2026-11-06T13:00:00.000Z" })
  assert.equal(calls.length, 1)
  assert.equal(calls[0][0], "systemd-run")
  assert.ok(calls[0].some((arg) => arg.startsWith("--unit=lacode-refresh-pool-retry-")))
  assert.ok(calls[0].includes("--on-active=3600"))
  assert.ok(calls[0].includes("--setenv=HOME=/home/tester"))
  assert.ok(calls[0].includes("--setenv=PATH=/home/tester/.opencode/bin:/usr/local/bin:/usr/bin:/bin"))
  assert.ok(calls[0].includes("/usr/bin/node"))
  assert.ok(calls[0].includes("/repo/scripts/refresh-pool.mjs"))
})

test("scheduleRetry skips a past reset, a too-far reset, or no reset", () => {
  const exec = () => {
    throw new Error("must not run")
  }
  const now = () => Date.parse("2026-11-06T12:00:00.000Z")
  assert.deepEqual(
    scheduleRetry({ after: "2026-11-06T11:00:00.000Z", models: [] }, { now, exec }),
    { scheduled: false, reason: "reset is not in the future" },
  )
  assert.deepEqual(
    scheduleRetry({ after: "2026-11-07T14:00:00.000Z", models: [] }, { now, exec }),
    { scheduled: false, reason: "reset is more than a day away" },
  )
  assert.deepEqual(scheduleRetry(undefined, { now, exec }), {
    scheduled: false,
    reason: "no reset time",
  })
})

test("scheduleRetry reports an exec failure", () => {
  const result = scheduleRetry(
    { after: "2026-11-06T13:00:00.000Z", models: [] },
    {
      now: () => Date.parse("2026-11-06T12:00:00.000Z"),
      exec: () => {
        throw new Error("unit already exists")
      },
    },
  )
  assert.deepEqual(result, { scheduled: false, reason: "unit already exists" })
})

test("renderTimerUnits returns user systemd service and a 12-hourly timer", () => {
  const units = renderTimerUnits({
    nodePath: "/usr/bin/node",
    scriptPath: "/repo/scripts/refresh-pool.mjs",
    home: "/home/tester",
  })

  assert.equal(units.servicePath, "/home/tester/.config/systemd/user/lacode-refresh-pool.service")
  assert.equal(units.timerPath, "/home/tester/.config/systemd/user/lacode-refresh-pool.timer")

  assert.match(units.service, /Description=Refresh the LaCode model pool from free-model scores/)
  assert.match(units.service, /After=network-online\.target/)
  assert.match(units.service, /Wants=network-online\.target/)
  assert.match(units.service, /Type=oneshot/)
  assert.match(units.service, /TimeoutStartSec=infinity/)
  assert.match(units.service, /ExecStart=\/usr\/bin\/node \/repo\/scripts\/refresh-pool\.mjs/)
  assert.match(units.service, /Environment=PATH=\/home\/tester\/\.opencode\/bin:\/usr\/local\/bin:\/usr\/bin:\/bin/)
  assert.match(units.service, /Nice=10/)

  assert.match(units.timer, /Description=LaCode model pool refresh every 12 hours/)
  assert.match(units.timer, /OnCalendar=\*-\*-\* 00\/12:00:00/)
  assert.ok(!units.timer.includes("OnStartupSec"), "no boot scan: a cold network timed out into benches")
  assert.ok(!units.timer.includes("RandomizedDelaySec"))
  assert.match(units.timer, /Persistent=true/)
  assert.match(units.timer, /Unit=lacode-refresh-pool\.service/)
  assert.match(units.timer, /WantedBy=timers\.target/)
})

test("--install-timer --stable copies every module and points ExecStart at the stable script", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-install-"))
  const stubDir = join(home, "stub-bin")
  mkdirSync(stubDir, { recursive: true })
  for (const name of ["systemctl", "loginctl"]) {
    writeFileSync(join(stubDir, name), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  }
  const script = fileURLToPath(new URL("../scripts/refresh-pool.mjs", import.meta.url))
  const result = spawnSync(process.execPath, [script, "--install-timer", "--stable"], {
    env: { ...process.env, HOME: home, PATH: `${stubDir}:${process.env.PATH}` },
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)

  const stableLib = join(home, ".local", "lib", "lacode")
  const stable = join(stableLib, "refresh-pool.mjs")
  const copied = [
    "refresh-pool.mjs",
    "score-models.mjs",
    "pool-selection.mjs",
    "provider-status.mjs",
    "cli-display.mjs",
    "probe-result.mjs",
  ]
  for (const name of copied) {
    assert.ok(existsSync(join(stableLib, name)), `stable copy must exist: ${name}`)
  }
  assert.ok(existsSync(join(stableLib, "node_modules", "jsonc-parser", "package.json")), "stable copy must include jsonc-parser package.json")

  const service = readFileSync(join(home, ".config", "systemd", "user", "lacode-refresh-pool.service"), "utf8")
  assert.ok(service.includes(`ExecStart=${process.execPath} ${stable}`), service)
  const timer = readFileSync(join(home, ".config", "systemd", "user", "lacode-refresh-pool.timer"), "utf8")
  assert.match(timer, /OnCalendar=\*-\*-\* 00\/12:00:00/)

  // Regression guard: the copied scorer must resolve its own imports when run
  // from the stable directory (score-models.mjs imports ./probe-result.mjs).
  const help = spawnSync(process.execPath, [join(stableLib, "score-models.mjs"), "--help"], {
    env: { ...process.env, HOME: home },
    encoding: "utf8",
  })
  assert.equal(help.status, 0, `stable scorer --help failed:\n${help.stderr}\n${help.stdout}`)
  assert.match(help.stdout + help.stderr, /--probe-models|Usage:/)

  // Regression guard: the stable refresh-pool entry must resolve its bare
  // package imports when run from outside the repo (no repo node_modules).
  const stableHelp = spawnSync(process.execPath, [stable, "--help"], {
    cwd: tmpdir(),
    env: { ...process.env, HOME: home },
    encoding: "utf8",
  })
  assert.equal(stableHelp.status, 0, `stable refresh-pool --help failed outside repo:\n${stableHelp.stderr}\n${stableHelp.stdout}`)
  assert.match(stableHelp.stdout + stableHelp.stderr, /--from-scores|Usage:/)

  rmSync(home, { recursive: true, force: true })
})

test("observedExclusions reads recent protocol failures from the data dir", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-exclude-"))
  const oldDataHome = process.env.XDG_DATA_HOME
  process.env.XDG_DATA_HOME = join(home, ".local", "share")
  try {
    const dir = join(process.env.XDG_DATA_HOME, "opencode", "agent-pool")
    mkdirSync(dir, { recursive: true })
    writeFileSync(
      join(dir, "failures.jsonl"),
      JSON.stringify({ ts: Date.now(), model: "openrouter/bad", reason: "provider error", detail: "Requests ending with a model turn are not supported." }) + "\n",
    )
    const excluded = observedExclusions(home)
    assert.ok(excluded.has("openrouter/bad"), "a recent protocol failure must be excluded")
  } finally {
    if (oldDataHome === undefined) delete process.env.XDG_DATA_HOME
    else process.env.XDG_DATA_HOME = oldDataHome
    rmSync(home, { recursive: true, force: true })
  }
})

test("a second refresh skips while one holds the lock, and a dead PID's lock is reclaimed", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-lock-"))
  const conf = join(home, ".config", "lacode")
  mkdirSync(conf, { recursive: true })
  const scores = join(conf, "model-scores.json")
  const pool = join(conf, "pool.txt")
  const lock = join(conf, "refresh.lock")
  writeFileSync(scores, JSON.stringify(makeScores()))
  writeFileSync(pool, CURRENT_POOL)
  mkdirSync(lock)
  writeFileSync(join(lock, "pid"), String(process.pid)) // alive: the test runner

  const script = fileURLToPath(new URL("../scripts/refresh-pool.mjs", import.meta.url))
  const run = () =>
    spawnSync(process.execPath, [script, "--from-scores", "--scores", scores, "--pool", pool], {
      env: { ...process.env, HOME: home },
      encoding: "utf8",
    })

  const blocked = run()
  assert.equal(blocked.status, 0, blocked.stderr)
  assert.match(blocked.stdout, /already running; skipping/)
  assert.equal(readFileSync(pool, "utf8"), CURRENT_POOL, "a skipped run must not touch the pool")

  // A lock left by a killed run must not block forever: the PID is dead.
  writeFileSync(join(lock, "pid"), "2147483647")
  const reclaimed = run()
  assert.equal(reclaimed.status, 0, reclaimed.stderr)
  assert.ok(readFileSync(pool, "utf8").includes("opencode-go/beam-free"), "the reclaimed run must write the pool")
  assert.equal(existsSync(lock), false, "a completed run must release the lock")

  rmSync(home, { recursive: true, force: true })
})

test("a first refresh in a fresh HOME creates the config dir instead of claiming another run", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-fresh-"))
  const conf = join(home, ".config", "lacode")
  // Deliberately do NOT create conf: a first-ever run must not mistake the
  // missing parent for a live lock.
  const scores = join(home, "model-scores.json")
  const pool = join(conf, "pool.txt")
  writeFileSync(scores, JSON.stringify(makeScores()))

  const script = fileURLToPath(new URL("../scripts/refresh-pool.mjs", import.meta.url))
  const result = spawnSync(process.execPath, [script, "--from-scores", "--scores", scores, "--pool", pool], {
    env: { ...process.env, HOME: home },
    encoding: "utf8",
  })

  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /already running/)
  assert.ok(existsSync(pool), "the first run must write the pool")
  assert.ok(readFileSync(pool, "utf8").includes("opencode-go/beam-free"))
  assert.equal(existsSync(join(conf, "refresh.lock")), false, "a completed run must release the lock")

  rmSync(home, { recursive: true, force: true })
})

const TEN_SLOT_POOL = `# LaCode pool
opencode-go/a  4  c:1048576
opencode-go/b  3  c:1048576
opencode-go/c  3  c:262144
google/small  2  c:131072
groq/a  2  c:131072
groq/b  1  c:131072
mistral/a  1  c:262144  b:mistral
console-openrouter/a  1  c:131072  b:console-openrouter
openrouter/a  1  c:131072  b:openrouter
opencode/zen  3  b:opencode  c:1048576
`

const TWO_SLOT_SELECTION = [
  { model: "google/gemini-3-flash-preview", weight: 1, context: 1048576 },
  { model: "opencode/inkling-2-small-free", weight: 3, bucket: "opencode", context: 1048576 },
]

test("poolSlotCount ignores comments and blanks", () => {
  assert.equal(poolSlotCount(TEN_SLOT_POOL), 10)
  assert.equal(poolSlotCount("# only comments\n\n"), 0)
  assert.equal(poolSlotCount(""), 0)
})

test("shouldKeepPool refuses a degenerate selection against a healthy pool", () => {
  const kept = shouldKeepPool({
    currentPoolText: TEN_SLOT_POOL,
    newSlots: ["google/gemini-3-flash-preview  1  c:1048576", "opencode/inkling-2-small-free  3  b:opencode  c:1048576"],
  })
  assert.equal(kept.keep, true)
  assert.equal(kept.prev, 10)
  assert.equal(kept.threshold, 5)
  assert.match(kept.reason, /breaks the pool structure|refusing to shrink the pool/)
})

test("shouldKeepPool refuses a beheaded or docked pool even at full count", () => {
  const headless = TEN_SLOT_POOL.split("\n").filter((line) => !line.startsWith("opencode-go/"))
  assert.equal(
    shouldKeepPool({ currentPoolText: TEN_SLOT_POOL, newSlots: [...headless.slice(0, 7), "opencode/zen  3  b:opencode"] }).keep,
    true,
  )
  const tailless = TEN_SLOT_POOL.split("\n").filter((line) => !line.includes("b:opencode"))
  assert.equal(
    shouldKeepPool({ currentPoolText: TEN_SLOT_POOL, newSlots: [...tailless.slice(0, 7), "groq/a  2"] }).keep,
    true,
    "dropping the zen tail must keep the previous pool",
  )
})

test("shouldKeepPool passes a healthy selection and a first-ever run", () => {
  const full = TEN_SLOT_POOL.split("\n").filter((line) => line && !line.startsWith("#"))
  assert.equal(shouldKeepPool({ currentPoolText: TEN_SLOT_POOL, newSlots: full }).keep, false)
  const minimal = [full[0], full[1], full[3], full[4], full[9]]
  assert.equal(minimal.length, 5)
  assert.equal(shouldKeepPool({ currentPoolText: TEN_SLOT_POOL, newSlots: minimal }).keep, false)
  assert.equal(shouldKeepPool({ currentPoolText: "", newSlots: full.slice(0, 2) }).keep, false)
  assert.equal(shouldKeepPool({ currentPoolText: "# header only\n", newSlots: full.slice(0, 1) }).keep, false)
})

const GENERIC_POOL = "anthropic/claude  1\nopenai/gpt  1\n"

test("shouldKeepPool allows a small provider-neutral selection", () => {
  const kept = shouldKeepPool({ currentPoolText: GENERIC_POOL, newSlots: ["anthropic/claude  1", "openai/gpt  1"] })
  assert.equal(kept.keep, false)
  assert.equal(kept.threshold, 1)
})

test("shouldKeepPool refuses an empty provider-neutral selection", () => {
  const kept = shouldKeepPool({ currentPoolText: GENERIC_POOL, newSlots: [] })
  assert.equal(kept.keep, true)
  assert.equal(kept.threshold, 1)
})

test("shouldKeepPool applies go rules when go is removed or introduced", () => {
  const removed = shouldKeepPool({ currentPoolText: TEN_SLOT_POOL, newSlots: ["anthropic/claude  1", "openai/gpt  1"] })
  assert.equal(removed.keep, true)
  assert.match(removed.reason, /breaks the pool structure/)

  const introduced = shouldKeepPool({ currentPoolText: GENERIC_POOL, newSlots: ["groq/a  2", "opencode-go/a  4"] })
  assert.equal(introduced.keep, true)
  // Introducing opencode-go activates the go contract: refused for broken
  // go structure or for failing the go keep threshold (below half pool).
  assert.match(introduced.reason, /breaks the pool structure|keep threshold|refusing to shrink/)
})

test("computeScanBench benches only a scan-confirmed quota limit", () => {
  const now = 1_000_000
  const providers = [
    {
      provider: "opencode-go",
      rows: [
        { model: "opencode-go/a", ok: false, reason: "timeout after 12000ms", kind: "timeout", retryAfter: now + 300_000 },
        { model: "opencode-go/limited", ok: false, reason: "rate limit", kind: "rate-limited", retryAfter: now + 900_000 },
        { model: "opencode-go/b", ok: true, score: 90 },
      ],
    },
    { provider: "groq", rows: [{ model: "groq/a", ok: false, reason: "not served: 404", kind: "not-served" }] },
  ]
  const { bench, clear } = computeScanBench({ selectionModels: ["opencode-go/a", "opencode-go/limited", "opencode-go/b", "groq/a", "unscanned/x"], providers, now })
  assert.deepEqual(
    bench,
    [{ model: "opencode-go/limited", until: now + 900_000, kind: "rate-limited" }],
    "a scan timeout is left routable; only the quota limit is benched, at its stated reset",
  )
  assert.deepEqual(clear, ["opencode-go/b"], "an answered member has its stale bench cleared")
})

test("computeScanBench falls back to a short window for a rate limit without a stated reset", () => {
  const now = 1_000_000
  const providers = [{ provider: "mistral", rows: [{ model: "mistral/a", ok: false, reason: "rate limit", kind: "rate-limited" }] }]
  const { bench } = computeScanBench({ selectionModels: ["mistral/a"], providers, now })
  assert.equal(bench[0].until, now + 15 * 60 * 1000)
})

test("a retained member on a degraded provider is left routable", () => {
  const now = 1_000_000
  const { bench, clear } = computeScanBench({
    selectionModels: ["empty/a"],
    providers: [{ provider: "empty", degraded: true, rows: [] }],
    retainedModels: new Set(["empty/a"]),
    degradedProviders: new Set(["empty"]),
    now,
  })
  assert.deepEqual(bench, [], "an unscanned/degraded provider must not bench a member")
  assert.deepEqual(clear, [])
})

test("a newly selected member on a degraded provider is not benched", () => {
  const now = 1_000_000
  const { bench, clear } = computeScanBench({
    selectionModels: ["empty/a"],
    providers: [{ provider: "empty", degraded: true, rows: [] }],
    retainedModels: new Set(),
    degradedProviders: new Set(["empty"]),
    now,
  })
  assert.deepEqual(bench, [])
  assert.deepEqual(clear, [])
})

test("a retained member on an unscanned provider keeps the old behaviour", () => {
  const now = 1_000_000
  const { bench, clear } = computeScanBench({
    selectionModels: ["empty/a"],
    providers: [],
    retainedModels: new Set(["empty/a"]),
    degradedProviders: new Set(),
    now,
  })
  assert.deepEqual(bench, [])
  assert.deepEqual(clear, [])
})

test("applyScanBench writes atomic limit files and clears only its own scan bench", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-bench-"))
  const dir = join(home, ".local", "share", "opencode", "agent-pool")
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, "limit.opencode-go__b.json"), JSON.stringify({ model: "opencode-go/b", until: 1, reason: "scan-kept", strikes: 1, last: 0 }))
  writeFileSync(join(dir, "limit.opencode-go__c.json"), JSON.stringify({ model: "opencode-go/c", until: 9_000_000, reason: "rate-limited", strikes: 4, last: 0 }))
  const applied = applyScanBench({
    dir,
    bench: [{ model: "opencode-go/a", until: 2_000_000, kind: "timeout" }],
    clear: ["opencode-go/b", "opencode-go/c", "never/existed"],
  })
  assert.deepEqual(applied.benched, ["opencode-go/a"])
  const record = JSON.parse(readFileSync(join(dir, "limit.opencode-go__a.json"), "utf8"))
  assert.equal(record.reason, "scan-kept")
  assert.equal(record.until, 2_000_000)
  assert.ok(!existsSync(join(dir, "limit.opencode-go__b.json")), "an answered member's scan bench must be removed")
  assert.ok(existsSync(join(dir, "limit.opencode-go__c.json")), "a runtime strike must survive a successful probe")
  assert.deepEqual(applied.cleared, ["opencode-go/b"], "only the scan bench is reported cleared")
  rmSync(home, { recursive: true, force: true })
})

test("scheduleRetrySoon runs a canary recheck", () => {
  const calls = []
  const exec = (file, args) => calls.push([file, ...args])
  const result = scheduleRetrySoon(300, {
    now: () => 1_000_000,
    exec,
    scriptPath: "/repo/scripts/refresh-pool.mjs",
    nodePath: "/usr/bin/node",
    home: "/home/tester",
  })
  assert.deepEqual(result, { scheduled: true, seconds: 300 })
  assert.ok(calls[0].includes("--canary"), "degraded retries must run the cheap canary first")
  assert.ok(calls[0].includes("/repo/scripts/refresh-pool.mjs"))
})

test("shouldKeepPool allows recovery from a previously clobbered pool", () => {
  const thin = "opencode-go/a  4  c:1048576\nopencode/b  3  b:opencode  c:1048576\n"
  const full = TEN_SLOT_POOL.split("\n").filter((line) => line && !line.startsWith("#"))
  assert.equal(shouldKeepPool({ currentPoolText: thin, newSlots: [...full.slice(0, 7), full[9]] }).keep, false)
})

test("degradedRetryDelay keeps a bounded cadence and honours a sooner reset", () => {
  const now = Date.parse("2026-11-10T12:00:00.000Z")
  assert.equal(
    degradedRetryDelay({ after: "2026-11-10T18:00:00.000Z", models: [] }, now),
    15 * 60,
    "a reset hours out rechecks on the cadence, not a hard wait",
  )
  assert.equal(
    degradedRetryDelay({ after: "2026-11-10T12:02:00.000Z", models: [] }, now),
    120,
    "a sooner provider reset is honoured",
  )
  assert.equal(
    degradedRetryDelay({ after: "2026-11-10T11:00:00.000Z", models: [] }, now),
    15 * 60,
    "a passed reset still rechecks so early recovery is caught",
  )
  assert.equal(degradedRetryDelay(undefined, now), 15 * 60, "no reset time falls back to the cadence")
  assert.equal(degradedRetryDelay(undefined, now, 1800), 1800, "the cadence is configurable")
})

test("degradedRetryPlan stops on a healthy canary but keeps the bounded cadence", () => {
  const now = Date.parse("2026-11-10T12:00:00.000Z")
  const future = { after: "2026-11-10T18:00:00.000Z", models: ["openrouter/x:free"] }
  assert.deepEqual(
    degradedRetryPlan({ canary: true, canaryStands: true, retry: future, now }),
    { schedule: false, reason: "canary healthy; back to the 12-hour cadence" },
  )
  assert.deepEqual(
    degradedRetryPlan({ canary: true, canaryStands: false, retry: future, now }),
    { schedule: true, seconds: 15 * 60 },
  )
  assert.deepEqual(
    degradedRetryPlan({ retry: { after: "2026-11-10T11:00:00.000Z", models: [] }, now }),
    { schedule: true, seconds: 15 * 60 },
    "a passed reset still rechecks on the cadence",
  )
  assert.deepEqual(degradedRetryPlan({ retry: undefined, now }), { schedule: false, reason: "no retry" })
  assert.equal(degradedRetryPlan({ retry: future, now, noRetry: true }).schedule, false)
  assert.equal(degradedRetryPlan({ retry: future, now, printOnly: true }).schedule, false)
})

test("canaryBackoffSeconds backs off 15 -> 30 -> 60 -> 120 minutes and never exceeds the cap", () => {
  assert.equal(canaryBackoffSeconds(1), 15 * 60, "first failure: 15 minutes")
  assert.equal(canaryBackoffSeconds(2), 30 * 60, "second failure: 30 minutes")
  assert.equal(canaryBackoffSeconds(3), 60 * 60, "third failure: 60 minutes")
  assert.equal(canaryBackoffSeconds(4), 120 * 60, "fourth failure: 120 minutes")
  assert.equal(canaryBackoffSeconds(5), 120 * 60, "attempts beyond 4 stay at the cap")
  assert.equal(canaryBackoffSeconds(100), 120 * 60, "the cap is never exceeded")
  assert.equal(canaryBackoffSeconds(0), 15 * 60, "non-positive attempts are treated as 1")
  assert.equal(canaryBackoffSeconds(1, 900, 1800), 900, "a lower cap is honoured")
})

test("degradedRetryPlan applies the canary backoff for attempts 1..4 with jitter 0", () => {
  const now = Date.parse("2026-11-10T12:00:00.000Z")
  // A reset far in the future falls back to the cadence (900s), so the backoff
  // dominates for every attempt >= 1.
  const retry = { after: "2026-11-10T18:00:00.000Z", models: ["openrouter/x:free"] }
  assert.deepEqual(
    degradedRetryPlan({ canary: true, canaryStands: false, retry, now, jitter: 0, attempts: 1 }),
    { schedule: true, seconds: 15 * 60 },
  )
  assert.deepEqual(
    degradedRetryPlan({ canary: true, canaryStands: false, retry, now, jitter: 0, attempts: 2 }),
    { schedule: true, seconds: 30 * 60 },
  )
  assert.deepEqual(
    degradedRetryPlan({ canary: true, canaryStands: false, retry, now, jitter: 0, attempts: 3 }),
    { schedule: true, seconds: 60 * 60 },
  )
  assert.deepEqual(
    degradedRetryPlan({ canary: true, canaryStands: false, retry, now, jitter: 0, attempts: 4 }),
    { schedule: true, seconds: 120 * 60 },
  )
  assert.deepEqual(
    degradedRetryPlan({ canary: true, canaryStands: false, retry, now, jitter: 0, attempts: 5 }),
    { schedule: true, seconds: 120 * 60 },
    "attempts beyond 4 stay at the cap",
  )
  // A non-canary run honours the reset / cadence directly (no backoff).
  assert.deepEqual(
    degradedRetryPlan({ canary: false, canaryStands: false, retry, now, jitter: 0, attempts: 4 }),
    { schedule: true, seconds: 15 * 60 },
  )
})

test("read/bump/resetCanaryAttempts round-trip in a temp directory", () => {
  const dir = mkdtempSync(join(tmpdir(), "refresh-pool-canary-attempts-"))
  try {
    // Missing file -> 0.
    assert.equal(readCanaryAttempts(dir), 0)
    assert.equal(!existsSync(canaryRetryFile(dir)), true)

    // Invalid JSON -> 0.
    writeFileSync(canaryRetryFile(dir), "not json")
    assert.equal(readCanaryAttempts(dir), 0)

    // Invalid shape (attempts not a number) -> 0.
    writeFileSync(canaryRetryFile(dir), JSON.stringify({ attempts: "nope" }))
    assert.equal(readCanaryAttempts(dir), 0)

    // Negative attempts -> 0.
    writeFileSync(canaryRetryFile(dir), JSON.stringify({ attempts: -3 }))
    assert.equal(readCanaryAttempts(dir), 0)

    // Bump from missing -> 1, then 2, then 3.
    assert.equal(bumpCanaryAttempts(dir), 1)
    assert.equal(bumpCanaryAttempts(dir), 2)
    assert.equal(bumpCanaryAttempts(dir), 3)
    const record = JSON.parse(readFileSync(canaryRetryFile(dir), "utf8"))
    assert.deepEqual(record.attempts, 3)
    assert.equal(Number.isFinite(record.updatedAt), true, "updatedAt is a timestamp")

    // Reading back reports the current count.
    assert.equal(readCanaryAttempts(dir), 3)

    // Reset removes the file and subsequent reads return 0.
    resetCanaryAttempts(dir)
    assert.equal(!existsSync(canaryRetryFile(dir)), true, "reset removes the file")
    assert.equal(readCanaryAttempts(dir), 0, "after reset reads as 0")

    // Bump after reset starts again at 1.
    assert.equal(bumpCanaryAttempts(dir), 1)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("updateCanaryAttempts resets stale healthy state and bumps only real failed canaries", () => {
  const dir = mkdtempSync(join(tmpdir(), "refresh-pool-canary-state-"))
  try {
    // Healthy canary resets stale over-backoff even when scores.retry is absent.
    writeFileSync(canaryRetryFile(dir), JSON.stringify({ attempts: 4, updatedAt: 1 }))
    assert.equal(updateCanaryAttempts({ canary: true, canaryStands: true, hasRetry: false }, dir), 0)
    assert.equal(readCanaryAttempts(dir), 0, "healthy canary clears stale attempts")

    // Failed canary with a real retry bumps 1 -> 2.
    assert.equal(updateCanaryAttempts({ canary: true, canaryStands: false, hasRetry: true }, dir), 1)
    assert.equal(updateCanaryAttempts({ canary: true, canaryStands: false, hasRetry: true }, dir), 2)

    // --no-retry failed canary does not bump.
    assert.equal(updateCanaryAttempts({ canary: true, canaryStands: false, hasRetry: true, noRetry: true }, dir), 2)

    // Healthy full scan (canary=false, hasRetry=false) resets stale state.
    writeFileSync(canaryRetryFile(dir), JSON.stringify({ attempts: 4, updatedAt: 1 }))
    assert.equal(updateCanaryAttempts({ canary: false, hasRetry: false }, dir), 0)
    assert.equal(readCanaryAttempts(dir), 0, "healthy full scan clears stale attempts")

    // --print-only never changes state.
    writeFileSync(canaryRetryFile(dir), JSON.stringify({ attempts: 3, updatedAt: 1 }))
    assert.equal(updateCanaryAttempts({ canary: true, canaryStands: true, hasRetry: false, printOnly: true }, dir), 3)
    assert.equal(readCanaryAttempts(dir), 3, "print-only leaves attempts unchanged")
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("coolingPoolMembers returns only pool members with a cooling record ready to recheck", () => {
  const dir = mkdtempSync(join(tmpdir(), "refresh-pool-cooling-"))
  const pool = "opencode-go/a  4\nopencode-go/b  4\nopencode/zen  2  b:opencode\n"
  const now = Date.parse("2026-11-06T12:00:00.000Z")
  writeFileSync(
    join(dir, scanBenchFile("opencode-go/b")),
    JSON.stringify({ model: "opencode-go/b", until: "2026-11-06T11:00:00.000Z", reason: "rate-limited" }),
  )
  assert.deepEqual(coolingPoolMembers(pool, dir, now), ["opencode-go/b"])
  rmSync(dir, { recursive: true, force: true })
})

test("coolingPoolMembers skips future, keeps past/missing/invalid until, and ignores missing files", () => {
  const dir = mkdtempSync(join(tmpdir(), "refresh-pool-cooling-until-"))
  const pool = [
    "opencode-go/future  4",
    "opencode-go/past  4",
    "opencode-go/missing  4",
    "opencode-go/invalid  4",
    "opencode-go/nofile  4",
  ].join("\n")
  const now = Date.parse("2026-11-06T12:00:00.000Z")
  writeFileSync(join(dir, scanBenchFile("opencode-go/future")), JSON.stringify({ model: "opencode-go/future", until: "2026-11-06T12:00:01.000Z" }))
  writeFileSync(join(dir, scanBenchFile("opencode-go/past")), JSON.stringify({ model: "opencode-go/past", until: "2026-11-06T11:59:59.000Z" }))
  writeFileSync(join(dir, scanBenchFile("opencode-go/missing")), JSON.stringify({ model: "opencode-go/missing", reason: "rate-limited" }))
  writeFileSync(join(dir, scanBenchFile("opencode-go/invalid")), JSON.stringify({ model: "opencode-go/invalid", until: "not-a-date" }))
  assert.deepEqual(coolingPoolMembers(pool, dir, now), ["opencode-go/past", "opencode-go/missing", "opencode-go/invalid"])
  rmSync(dir, { recursive: true, force: true })
})

test("scheduleRetrySoon schedules a recheck on the degraded cadence", () => {
  const calls = []
  const exec = (file, args) => calls.push([file, ...args])
  const result = scheduleRetrySoon(300, {
    now: () => 1_000_000,
    exec,
    scriptPath: "/repo/scripts/refresh-pool.mjs",
    nodePath: "/usr/bin/node",
    home: "/home/tester",
  })
  assert.deepEqual(result, { scheduled: true, seconds: 300 })
  assert.ok(calls[0].includes("--on-active=300"))
})

test("--retry-interval 1800 sets the bounded recheck cadence", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-retry-interval-"))
  const conf = join(home, ".config", "lacode")
  mkdirSync(conf, { recursive: true })
  const scoresPath = join(conf, "model-scores.json")
  const poolPath = join(conf, "pool.txt")
  const until = new Date(Date.now() + 7200_000).toISOString()
  writeFileSync(scoresPath, JSON.stringify({ generatedAt: GENERATED, providers: [], selection: SELECTION, warnings: [], retry: { after: until, models: ["openrouter/limited:free"] } }))
  writeFileSync(poolPath, CURRENT_POOL)
  const stubDir = join(home, "stub-bin")
  mkdirSync(stubDir, { recursive: true })
  writeFileSync(join(stubDir, "systemd-run"), "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"" + join(home, "args.txt") + "\"\nexit 0\n", { mode: 0o755 })
  const script = fileURLToPath(new URL("../scripts/refresh-pool.mjs", import.meta.url))
  const result = spawnSync(process.execPath, [script, "--from-scores", "--scores", scoresPath, "--pool", poolPath, "--retry-interval", "1800"], {
    env: { ...process.env, HOME: home, PATH: `${stubDir}:${process.env.PATH}` },
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)
  const args = readFileSync(join(home, "args.txt"), "utf8")
  const match = /--on-active=(\d+)/.exec(args)
  assert.ok(match, `expected a scheduled retry in args:\n${args}`)
  const seconds = Number(match[1])
  assert.ok(seconds >= 1700 && seconds <= 1800, `expected the 1800s cadence, got ${seconds}`)
  assert.ok(args.includes("--canary"), "the retry is still a canary")
  rmSync(home, { recursive: true, force: true })
})

test("--retry-jitter 0 schedules the reset delta exactly (deterministic default)", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-retry-jitter0-"))
  const conf = join(home, ".config", "lacode")
  mkdirSync(conf, { recursive: true })
  const scoresPath = join(conf, "model-scores.json")
  const poolPath = join(conf, "pool.txt")
  const until = new Date(Date.now() + 300_000).toISOString()
  writeFileSync(scoresPath, JSON.stringify({ generatedAt: GENERATED, providers: [], selection: SELECTION, warnings: [], retry: { after: until, models: ["openrouter/limited:free"] } }))
  writeFileSync(poolPath, CURRENT_POOL)
  const stubDir = join(home, "stub-bin")
  mkdirSync(stubDir, { recursive: true })
  writeFileSync(join(stubDir, "systemd-run"), "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"" + join(home, "args.txt") + "\"\nexit 0\n", { mode: 0o755 })
  const script = fileURLToPath(new URL("../scripts/refresh-pool.mjs", import.meta.url))
  const result = spawnSync(process.execPath, [script, "--from-scores", "--scores", scoresPath, "--pool", poolPath, "--retry-jitter", "0"], {
    env: { ...process.env, HOME: home, PATH: `${stubDir}:${process.env.PATH}` },
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)
  const args = readFileSync(join(home, "args.txt"), "utf8")
  const match = /--on-active=(\d+)/.exec(args)
  assert.ok(match, `expected a scheduled retry in args:\n${args}`)
  const seconds = Number(match[1])
  assert.ok(seconds >= 280 && seconds <= 300, `expected the ~300s reset delta, got ${seconds}`)
  rmSync(home, { recursive: true, force: true })
})

test("a passed reset still rechecks on the bounded cadence (early recovery)", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-past-reset-"))
  const conf = join(home, ".config", "lacode")
  mkdirSync(conf, { recursive: true })
  const scoresPath = join(conf, "model-scores.json")
  const poolPath = join(conf, "pool.txt")
  const past = new Date(Date.now() - 60_000).toISOString()
  writeFileSync(scoresPath, JSON.stringify({ generatedAt: GENERATED, providers: [], selection: SELECTION, warnings: [], retry: { after: past, models: ["openrouter/limited:free"] } }))
  writeFileSync(poolPath, CURRENT_POOL)
  const stubDir = join(home, "stub-bin")
  mkdirSync(stubDir, { recursive: true })
  writeFileSync(join(stubDir, "systemd-run"), "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"" + join(home, "args.txt") + "\"\nexit 0\n", { mode: 0o755 })
  const script = fileURLToPath(new URL("../scripts/refresh-pool.mjs", import.meta.url))
  const result = spawnSync(process.execPath, [script, "--from-scores", "--scores", scoresPath, "--pool", poolPath], {
    env: { ...process.env, HOME: home, PATH: `${stubDir}:${process.env.PATH}` },
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)
  const args = readFileSync(join(home, "args.txt"), "utf8")
  assert.ok(args.includes("--on-active=900"), `expected the 15-minute cadence, got:\n${args}`)
  assert.ok(args.includes("--canary"), "a passed reset still schedules a canary")
  rmSync(home, { recursive: true, force: true })
})

test("--no-retry still schedules nothing", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-noretry-"))
  const conf = join(home, ".config", "lacode")
  mkdirSync(conf, { recursive: true })
  const scoresPath = join(conf, "model-scores.json")
  const poolPath = join(conf, "pool.txt")
  writeFileSync(scoresPath, JSON.stringify({ generatedAt: GENERATED, providers: [], selection: SELECTION, warnings: [], retry: { after: "2026-11-06T13:00:00.000Z", models: ["openrouter/limited:free"] } }))
  writeFileSync(poolPath, CURRENT_POOL)
  const stubDir = join(home, "stub-bin")
  mkdirSync(stubDir, { recursive: true })
  writeFileSync(join(stubDir, "systemd-run"), "#!/bin/sh\nprintf '%s\\n' \"$@\" > \"" + join(home, "args.txt") + "\"\nexit 0\n", { mode: 0o755 })
  const script = fileURLToPath(new URL("../scripts/refresh-pool.mjs", import.meta.url))
  const result = spawnSync(process.execPath, [script, "--from-scores", "--scores", scoresPath, "--pool", poolPath, "--no-retry"], {
    env: { ...process.env, HOME: home, PATH: `${stubDir}:${process.env.PATH}` },
    encoding: "utf8",
  })
  assert.equal(result.status, 0, result.stderr)
  assert.ok(!existsSync(join(home, "args.txt")), "systemd-run should not be called when --no-retry is set")
  rmSync(home, { recursive: true, force: true })
})

test("[US-58] enforceDiversity trims concentration, allows same-provider standbys, disjoints paid providers", () => {
  const scores = makeScores({
    paidReserve: {
      winners: [
        { ...RESERVE_WINNER, model: "opencode-go/paid-same" },
        { ...RESERVE_WINNER, model: "google/paid-other" },
      ],
    },
    providers: [
      { provider: "mistral", rows: [{ model: "mistral/standby-other", ok: true, score: 90, context: 131072 }] },
      { provider: "openrouter", rows: [{ model: "openrouter/standby-same", ok: true, score: 95, context: 131072 }] },
      { provider: "google", rows: [{ model: "google/standby-paid", ok: true, score: 99, context: 131072 }] },
    ],
  })
  const built = buildPool({ scores, currentPoolText: CURRENT_POOL, now: NOW, enforceDiversity: true })
  const go = built.slots.filter((line) => line.startsWith("opencode-go/"))
  assert.equal(go.length, 3, `diversity must never trim the opencode-go head, got ${JSON.stringify(go)}`)
  assert.ok(!built.text.includes("opencode-go/paid-same"), "paid provider must not overlap a primary provider")
  assert.ok(built.text.includes("google/paid-other"), "a paid winner on a disjoint provider stays")
  assert.ok(built.text.includes("mistral/standby-other"), "a standby on a disjoint provider is included")
  assert.ok(built.text.includes("openrouter/standby-same"), "a standby may share a provider with a primary slot")
  assert.ok(built.text.includes("openrouter/standby-same  1  c:131072  b:openrouter"), "a computed standby carries its shared bucket")
  assert.ok(!built.text.includes("google/standby-paid"), "a computed standby on a paid-winner provider must be excluded")
})

test("a degenerate scan never replaces a healthy pool file", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-guard-"))
  const conf = join(home, ".config", "lacode")
  mkdirSync(conf, { recursive: true })
  writeFileSync(
    join(conf, "model-scores.json"),
    JSON.stringify({ generatedAt: GENERATED, providers: [], selection: TWO_SLOT_SELECTION, warnings: [] }),
  )
  writeFileSync(join(conf, "pool.txt"), TEN_SLOT_POOL)

  const notifyLog = join(home, "notify.log")
  const helper = makeFakeNotifyHelper(home, notifyLog)
  const script = fileURLToPath(new URL("../scripts/refresh-pool.mjs", import.meta.url))
  const run = () =>
    spawnSync(process.execPath, [script, "--from-scores", "--no-retry", "--scores", join(conf, "model-scores.json"), "--pool", join(conf, "pool.txt")], {
      env: { ...process.env, HOME: home, OC_NOTIFY_HELPER: helper },
      encoding: "utf8",
    })

  const result = run()
  assert.equal(readFileSync(join(conf, "pool.txt"), "utf8"), TEN_SLOT_POOL, "the healthy pool must survive a degenerate scan")
  assert.ok(
    (result.status === 1 && /fail closed|breaks the pool structure|refusing to shrink/.test(result.stderr)) ||
      (result.status === 0 && /status degraded/.test(result.stdout)),
    `either the write guard or the status early-out must keep the pool (status=${result.status} out=${result.stdout} err=${result.stderr})`,
  )

  // Explicit covered behavior: refusal emits a failed notification to the configured fake helper.
  const log = readNotifyLog(notifyLog)
  assert.ok(log.includes("LaCode: pool refresh failed"), `expected a failed desktop notification in fake helper log:\n${log}`)
  assert.ok(log.includes("Pool refresh failed"), `expected compact failure body in fake helper log:\n${log}`)

  rmSync(home, { recursive: true, force: true })
})

// ---- refresh status + desktop notify emit points ----

const makeFakeNotifyHelper = (home, logFile) => {
  const dir = join(home, "bin")
  mkdirSync(dir, { recursive: true })
  const helper = join(dir, "lacode")
  writeFileSync(
    helper,
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "${logFile}"\nexit 0\n`,
    { mode: 0o755 },
  )
  return helper
}

const readStatus = (home) => {
  const path = join(home, ".config", "lacode", "refresh.status.json")
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined
}

const readNotifyLog = (logFile) => (existsSync(logFile) ? readFileSync(logFile, "utf8").trim() : "")

const runRefresh = (script, home, scoresPath, poolPath, extraArgs = [], envOverrides = {}) => {
  const stubDir = join(home, "stub-bin")
  mkdirSync(stubDir, { recursive: true })
  writeFileSync(join(stubDir, "systemd-run"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
  return spawnSync(process.execPath, [script, "--from-scores", "--no-retry", "--scores", scoresPath, "--pool", poolPath, ...extraArgs], {
    env: { ...process.env, HOME: home, PATH: `${stubDir}:${process.env.PATH}`, ...envOverrides },
    encoding: "utf8",
  })
}

test("START: no desktop notify; status phase started is still reached", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-start-"))
  const conf = join(home, ".config", "lacode")
  mkdirSync(conf, { recursive: true })
  const scoresPath = join(conf, "model-scores.json")
  const poolPath = join(conf, "pool.txt")
  writeFileSync(scoresPath, JSON.stringify(makeScores()))
  writeFileSync(poolPath, CURRENT_POOL)

  const notifyLog = join(home, "notify.log")
  const helper = makeFakeNotifyHelper(home, notifyLog)
  const script = fileURLToPath(new URL("../scripts/refresh-pool.mjs", import.meta.url))

  // Capture the started status file by racing: the real run overwrites it with
  // terminal state, so assert "started reached" via the exported emitter.
  const statusPath = join(conf, "refresh.status.json")
  emitRefreshEvent("started", { notify: false, summary: "Refreshing model pool…", home })
  const started = JSON.parse(readFileSync(statusPath, "utf8"))
  assert.equal(started.phase, "started")
  assert.equal(started.summary, "Refreshing model pool…")

  const result = runRefresh(script, home, scoresPath, poolPath, [], { OC_NOTIFY_HELPER: helper })
  assert.equal(result.status, 0, result.stderr)

  const log = readNotifyLog(notifyLog)
  assert.ok(!log.includes("LaCode: pool refresh started"), `START must not emit a desktop notify:\n${log}`)

  // The run still ends with a terminal status file (done) and valid shape.
  const status = readStatus(home)
  assert.ok(status, "a status file must be written")
  assert.equal(status.phase, "done")
  assert.equal(status.pid, result.pid, "status pid must match the spawned process")
  assert.match(status.at, /\d{4}-\d{2}-\d{2}T/, "status at must be an ISO timestamp")
  assert.equal(typeof status.summary, "string", "summary must be a string")

  rmSync(home, { recursive: true, force: true })
})

test("DONE: one done status + one compact toast on a successful write", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-done-"))
  const conf = join(home, ".config", "lacode")
  mkdirSync(conf, { recursive: true })
  const scoresPath = join(conf, "model-scores.json")
  const poolPath = join(conf, "pool.txt")
  // include limited models (retry.models) + warnings to exercise compact suffixes.
  // --no-retry is used by runRefresh, so no retry is scheduled; the compact summary
  // must still mention limited/warnings and must not dump raw details.
  writeFileSync(
    scoresPath,
    JSON.stringify(
      makeScores({
        retry: { after: "2026-11-06T12:30:00.000Z", models: Array.from({ length: 23 }, (_, i) => `m/${i}`) },
        warnings: ["w1", "w2", "w3", "w4", "w5", "w6"],
      }),
    ),
  )
  writeFileSync(poolPath, CURRENT_POOL)

  const notifyLog = join(home, "notify.log")
  const helper = makeFakeNotifyHelper(home, notifyLog)
  const script = fileURLToPath(new URL("../scripts/refresh-pool.mjs", import.meta.url))

  const result = runRefresh(script, home, scoresPath, poolPath, [], { OC_NOTIFY_HELPER: helper })
  assert.equal(result.status, 0, result.stderr)

  const status = readStatus(home)
  assert.ok(status, "a done status file must be written")
  assert.equal(status.phase, "done", `expected phase done, got ${JSON.stringify(status)}`)
  assert.match(status.summary, /^Pool updated: \d+ → \d+ slots/)
  assert.ok(status.summary.includes("23 model(s) limited"), `limited count must be present: ${status.summary}`)
  assert.ok(!status.summary.includes("retry in"), `no retry scheduled with --no-retry: ${status.summary}`)
  assert.ok(status.summary.includes("6 warning(s)"), `warning count must be present: ${status.summary}`)
  assert.ok(!status.summary.includes("warnings ["), `must not dump raw warnings: ${status.summary}`)
  assert.ok(!status.summary.includes("selected ["), `must not dump full selection: ${status.summary}`)

  const log = readNotifyLog(notifyLog)
  const lines = log ? log.split("\n").filter(Boolean) : []
  const refreshed = lines.filter((l) => l.includes("LaCode: pool refreshed"))
  assert.equal(refreshed.length, 1, `exactly one desktop notify expected:\n${log}`)
  assert.ok(log.includes("Pool updated:"), `body must be compact:\n${log}`)
  assert.ok(!log.includes("warnings ["), `must not include raw warnings:\n${log}`)
  assert.ok(!log.includes("selected ["), `must not include full selection:\n${log}`)

  rmSync(home, { recursive: true, force: true })
})

test("UNCHANGED: writes unchanged status but no toast; summary compact", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-unchanged-"))
  const conf = join(home, ".config", "lacode")
  mkdirSync(conf, { recursive: true })

  // emitRefreshEvent is exported so UNCHANGED can be asserted directly: the
  // CLI path cannot reach the unchanged branch deterministically because
  // buildPool stamps `# Refreshed <now>` with the current time, so two real
  // runs never produce byte-identical pool text.
  const statusPath = join(conf, "refresh.status.json")
  const compact = "Pool unchanged: 7 slots; 2 model(s) limited; 1 warning(s)."
  emitRefreshEvent("unchanged", { notify: false, summary: compact, home })
  emitRefreshEvent("done", { notify: false, summary: compact, home })

  const status = JSON.parse(readFileSync(statusPath, "utf8"))
  assert.equal(status.phase, "done", "the terminal event overwrites unchanged: final phase is done")
  assert.equal(status.summary, compact)
  assert.ok(!status.summary.includes("selected ["))

  // UNCHANGED must not spawn a notify helper: the real call site passes
  // notify: false. Point OC_NOTIFY_HELPER at a fake helper and confirm nothing
  // is written to its log.
  const notifyLog = join(home, "notify.log")
  const helper = makeFakeNotifyHelper(home, notifyLog)
  const oldHelper = process.env.OC_NOTIFY_HELPER
  process.env.OC_NOTIFY_HELPER = helper
  try {
    emitRefreshEvent("unchanged", { notify: false, title: "x", body: "y", summary: "s", home })
  } finally {
    if (oldHelper === undefined) delete process.env.OC_NOTIFY_HELPER
    else process.env.OC_NOTIFY_HELPER = oldHelper
  }
  assert.equal(readNotifyLog(notifyLog), "", "unchanged must not emit a toast (notify=false)")

  rmSync(home, { recursive: true, force: true })
})

test("FAILED: one concise failed toast on a degenerate refusal", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-failed-"))
  const conf = join(home, ".config", "lacode")
  mkdirSync(conf, { recursive: true })
  const scoresPath = join(conf, "model-scores.json")
  const poolPath = join(conf, "pool.txt")
  writeFileSync(
    scoresPath,
    JSON.stringify({ generatedAt: GENERATED, providers: [], selection: TWO_SLOT_SELECTION, warnings: [] }),
  )
  writeFileSync(poolPath, TEN_SLOT_POOL)

  const notifyLog = join(home, "notify.log")
  const helper = makeFakeNotifyHelper(home, notifyLog)
  const script = fileURLToPath(new URL("../scripts/refresh-pool.mjs", import.meta.url))

  const result = runRefresh(script, home, scoresPath, poolPath, [], { OC_NOTIFY_HELPER: helper })
  assert.equal(result.status, 1, `expected a failure exit, got ${result.status}`)

  const status = readStatus(home)
  assert.equal(status.phase, "failed", `expected phase failed, got ${JSON.stringify(status)}`)
  assert.match(status.summary, /^Pool refresh failed: refresh refused \(/)
  assert.ok(status.summary.includes("Previous pool kept"), `must say pool kept: ${status.summary}`)
  assert.ok(!status.summary.includes("selected ["), `must not include full summary: ${status.summary}`)
  assert.ok(!status.summary.includes("warnings ["), `must not include raw warnings: ${status.summary}`)
  assert.ok(status.summary.length < 260, `failed summary should be concise: ${status.summary}`)

  const log = readNotifyLog(notifyLog)
  const lines = log ? log.split("\n").filter(Boolean) : []
  const failed = lines.filter((l) => l.includes("LaCode: pool refresh failed"))
  assert.equal(failed.length, 1, `exactly one failed notify expected:\n${log}`)
  assert.ok(!log.includes("selected ["), `failed notify must not dump full summary:\n${log}`)

  rmSync(home, { recursive: true, force: true })
})

test("lock-held: no started status and no notify", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-lockheld-"))
  const conf = join(home, ".config", "lacode")
  mkdirSync(conf, { recursive: true })
  const scoresPath = join(conf, "model-scores.json")
  const poolPath = join(conf, "pool.txt")
  const lock = join(conf, "refresh.lock")
  writeFileSync(scoresPath, JSON.stringify(makeScores()))
  writeFileSync(poolPath, CURRENT_POOL)
  mkdirSync(lock, { recursive: true })
  writeFileSync(join(lock, "pid"), String(process.pid)) // alive: blocks the run

  const notifyLog = join(home, "notify.log")
  const helper = makeFakeNotifyHelper(home, notifyLog)
  const script = fileURLToPath(new URL("../scripts/refresh-pool.mjs", import.meta.url))

  const result = runRefresh(script, home, scoresPath, poolPath, [], { OC_NOTIFY_HELPER: helper })
  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /already running; skipping/)

  assert.equal(existsSync(join(home, ".config", "lacode", "refresh.status.json")), false, "no status file while lock-held")
  assert.equal(readNotifyLog(notifyLog), "", "no notify while lock-held")

  rmSync(home, { recursive: true, force: true })
})

test("status JSON shape: phase, at, pid, summary", () => {
  const home = mkdtempSync(join(tmpdir(), "refresh-pool-shape-"))
  const conf = join(home, ".config", "lacode")
  mkdirSync(conf, { recursive: true })
  const scoresPath = join(conf, "model-scores.json")
  const poolPath = join(conf, "pool.txt")
  writeFileSync(scoresPath, JSON.stringify(makeScores()))
  writeFileSync(poolPath, CURRENT_POOL)

  const notifyLog = join(home, "notify.log")
  const helper = makeFakeNotifyHelper(home, notifyLog)
  const script = fileURLToPath(new URL("../scripts/refresh-pool.mjs", import.meta.url))

  const result = runRefresh(script, home, scoresPath, poolPath, [], { OC_NOTIFY_HELPER: helper })
  assert.equal(result.status, 0, result.stderr)

  const raw = readFileSync(join(home, ".config", "lacode", "refresh.status.json"), "utf8")
  const parsed = JSON.parse(raw)
  assert.equal(typeof parsed.phase, "string", "phase must be a string")
  assert.equal(typeof parsed.at, "string", "at must be a string")
  assert.equal(typeof parsed.pid, "number", "pid must be a number")
  assert.equal(typeof parsed.summary, "string", "summary must be a string")
  assert.equal(parsed.pid, result.pid, "pid must match the spawned process")
  assert.equal(parsed.phase, "done", "a successful run ends in done")

  rmSync(home, { recursive: true, force: true })
})

test("compactRefreshSummary: done/unchanged/failed edge cases", () => {
  assert.equal(
    compactRefreshSummary({ kind: "done", oldSlots: 9, newSlots: 8, limitedCount: 23, retrySeconds: 15 * 60, warningCount: 6 }),
    "Pool updated: 9 → 8 slots; 23 model(s) limited; retry in 15 min; 6 warning(s).",
  )
  assert.equal(
    compactRefreshSummary({ kind: "unchanged", newSlots: 8, limitedCount: 0, retrySeconds: undefined, warningCount: 0 }),
    "Pool unchanged: 8 slots.",
  )
  assert.equal(
    compactRefreshSummary({ kind: "done", oldSlots: 8, newSlots: 8, limitedCount: 0, retrySeconds: 0, warningCount: 2 }),
    "Pool updated: 8 → 8 slots; 2 warning(s).",
  )
  const failed = compactRefreshSummary({ kind: "failed", failKind: "scorer", reason: "boom", retrySeconds: 900 })
  assert.equal(failed, "Pool refresh failed: scorer failed (boom). Previous pool kept; retry scheduled.")
  const refused = compactRefreshSummary({ kind: "failed", failKind: "refused", reason: "x".repeat(200) })
  assert.match(refused, /^Pool refresh failed: refresh refused \(x+/)
  assert.ok(refused.includes("Previous pool kept."))
  assert.ok(!refused.includes("retry scheduled"))
  assert.ok(refused.length <= 220)
})
