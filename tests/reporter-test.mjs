// Tests for src/lib/reporter.ts, the global error-reporting core.
//
// Run with: node --test tests/reporter-test.mjs
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { test } from "node:test"
import assert from "node:assert/strict"

const HERE = dirname(fileURLToPath(import.meta.url))
const { configureReporter, report, reportDebug, reportError, getRecentReports, resetReporterForTests } = await import(
  join(HERE, "..", "src", "lib", "reporter.ts")
)

function tempDir() {
  return mkdtempSync(join(tmpdir(), "lacode-reporter-test-"))
}

function allPayloadText(payloads) {
  return payloads.map((p) => JSON.stringify(p)).join("\n")
}

test("a throwing sink is disabled and never retried", () => {
  resetReporterForTests()
  let calls = 0
  configureReporter(
    {
      appLog: () => {
        calls++
        throw new Error("sink boom")
      },
      file: false,
    },
    { level: "debug" },
  )
  report("test.one", "first")
  assert.equal(calls, 1)
  report("test.two", "second")
  assert.equal(calls, 1, "disabled sink must not be called again")
  const disabled = getRecentReports().filter((r) => r.event === "reporter.sink-disabled")
  assert.equal(disabled.length, 1)
  assert.equal(disabled[0].level, "debug")
  assert.ok(disabled[0].line.includes("reporter.sink-disabled"))
})

test("a promise-rejecting sink is disabled after rejection", async () => {
  resetReporterForTests()
  let calls = 0
  configureReporter(
    {
      appLog: () => {
        calls++
        return Promise.reject(new Error("boom"))
      },
      file: false,
    },
    { level: "debug" },
  )
  report("test.one", "first")
  assert.equal(calls, 1)
  await Promise.resolve()
  await Promise.resolve()
  await new Promise((resolve) => setTimeout(resolve, 0))
  report("test.two", "second")
  assert.equal(calls, 1, "rejected sink must be disabled")
  const disabled = getRecentReports().filter((r) => r.event === "reporter.sink-disabled")
  assert.equal(disabled.length, 1, "expected one sink-disabled record")
})

test("reporting never writes stdout; stderr sink writes its line", () => {
  resetReporterForTests()
  const temp = tempDir()
  const filePath = join(temp, "nested", "diagnostics.log")
  const originalStdoutWrite = process.stdout.write
  const originalStderrWrite = process.stderr.write
  let stdoutWrites = 0
  let stderrText = ""
  process.stdout.write = () => {
    stdoutWrites++
    return true
  }
  process.stderr.write = (chunk) => {
    stderrText += String(chunk)
    return true
  }
  try {
    const appLogCalls = []
    const toastCalls = []
    configureReporter({
      appLog: (body) => {
        appLogCalls.push(body)
      },
      showToast: (body) => {
        toastCalls.push(body)
      },
      stderr: true,
      file: filePath,
    })
    report("test.stdout", "hello stdout must stay clean")
    assert.equal(appLogCalls.length, 1)
    assert.equal(toastCalls.length, 1)
    assert.ok(stderrText.includes("[lacode] test.stdout: hello stdout must stay clean"))
    assert.ok(readFileSync(filePath, "utf8").includes("hello stdout must stay clean"))
  } finally {
    process.stdout.write = originalStdoutWrite
    process.stderr.write = originalStderrWrite
    rmSync(temp, { recursive: true, force: true })
  }
  assert.equal(stdoutWrites, 0)
})

test("dedupe suppresses repeats inside the window and annotates after it", () => {
  resetReporterForTests()
  let now = 1_000_000
  const calls = []
  configureReporter(
    {
      appLog: (body) => {
        calls.push(body)
      },
      file: false,
    },
    { now: () => now },
  )
  report("test.dedupe", "same warning")
  now += 1000
  report("test.dedupe", "same warning")
  now += 1000
  report("test.dedupe", "same warning")
  assert.equal(calls.length, 1)
  now += 61_000
  report("test.dedupe", "same warning")
  assert.equal(calls.length, 2)
  assert.ok(calls[1].message.includes("(x2)"), `expected (x2) in ${calls[1].message}`)
  const recent = getRecentReports().filter((r) => r.event === "test.dedupe")
  assert.equal(recent.length, 4)
  assert.equal(recent[3].repeats, 2)
  assert.ok(recent[3].line.includes("(x2)"))
})

test("dedupe disabled emits every report", () => {
  resetReporterForTests()
  const calls = []
  configureReporter(
    {
      appLog: (body) => {
        calls.push(body)
      },
      file: false,
    },
    { dedupeMs: 0, now: () => 5_000 },
  )
  report("test.no-dedupe", "again")
  report("test.no-dedupe", "again")
  report("test.no-dedupe", "again")
  assert.equal(calls.length, 3)
})

test("a sink that reports re-entrantly is buffered, not re-dispatched", () => {
  resetReporterForTests()
  const seen = []
  configureReporter(
    {
      appLog: (body) => {
        seen.push(body.message)
        if (body.message.includes("outer")) report("test.inner", "inner message")
      },
      file: false,
    },
    { level: "debug", dedupeMs: 0 },
  )
  report("test.outer", "outer message")
  assert.equal(seen.length, 1, "sink must not be re-entered for the inner report")
  assert.ok(seen[0].includes("outer"))
  const inner = getRecentReports().filter((r) => r.event === "test.inner")
  assert.equal(inner.length, 1)
  assert.equal(inner[0].message, "inner message")
  report("test.after", "after message")
  assert.equal(seen.length, 2, "the re-entrant-calling sink must not be disabled")
})

test("secrets are redacted from messages, detail, errors, and the buffer", () => {
  resetReporterForTests()
  const appLogCalls = []
  const toastCalls = []
  configureReporter({
    appLog: (body) => {
      appLogCalls.push(body)
    },
    showToast: (body) => {
      toastCalls.push(body)
    },
    file: false,
  })
  const err = new Error("failed with sk-abc123def456789 here")
  err.stack = "Error: failed\n    at sk-abc123def456789 (file.ts:1:1)"
  report("test.redact", "api_key=abcdEFGH12345678 failed", {
    error: err,
    detail: {
      Authorization: "Bearer abcdef123456789",
      nested: { token: "xyzXYZ987654321" },
      note: "token=supersecretvalue123 done",
    },
  })
  const payloadText = allPayloadText([...appLogCalls, ...toastCalls, getRecentReports()])
  assert.ok(payloadText.includes("[redacted]"))
  for (const raw of ["abcdEFGH12345678", "abcdef123456789", "xyzXYZ987654321", "sk-abc123def456789", "supersecretvalue123"]) {
    assert.ok(!payloadText.includes(raw), `payload leaked secret: ${raw}`)
  }
})

test("debug reports are filtered at the default threshold and delivered at debug", () => {
  resetReporterForTests()
  const calls = []
  configureReporter({
    appLog: (body) => {
      calls.push(body)
    },
    file: false,
  })
  reportDebug("test.debug", "quiet detail")
  assert.equal(calls.length, 0)
  assert.equal(getRecentReports().filter((r) => r.event === "test.debug").length, 1, "buffered even when filtered")
  configureReporter({}, { level: "debug" })
  reportDebug("test.debug2", "loud detail")
  assert.equal(calls.length, 1)
  assert.equal(calls[0].level, "debug")
})

test("toast cooldown suppresses only the toast sink inside its window", () => {
  resetReporterForTests()
  let now = 2_000_000
  const appLogCalls = []
  const toastCalls = []
  configureReporter(
    {
      appLog: (body) => {
        appLogCalls.push(body)
      },
      showToast: (body) => {
        toastCalls.push(body)
      },
      file: false,
    },
    { dedupeMs: 0, toastCooldownMs: 100, now: () => now },
  )
  report("test.toast", "same warn", { level: "warn" })
  now += 50
  report("test.toast", "same warn", { level: "warn" })
  assert.equal(appLogCalls.length, 2)
  assert.equal(toastCalls.length, 1)
  now += 100
  report("test.toast", "same warn", { level: "warn" })
  assert.equal(toastCalls.length, 2)
  assert.equal(appLogCalls.length, 3)
})

test("sink payload shapes and the file sink line", () => {
  resetReporterForTests()
  const temp = tempDir()
  const filePath = join(temp, "deep", "nested", "diagnostics.log")
  const appLogCalls = []
  const toastCalls = []
  configureReporter({
    appLog: (body) => {
      appLogCalls.push(body)
    },
    showToast: (body) => {
      toastCalls.push(body)
    },
    file: filePath,
  })
  report("test.shape", "shaped message", { detail: { answer: 42 } })
  assert.equal(appLogCalls.length, 1)
  assert.equal(appLogCalls[0].service, "lacode")
  assert.equal(appLogCalls[0].level, "warn")
  assert.ok(appLogCalls[0].message.includes("test.shape"))
  assert.ok(appLogCalls[0].message.includes("shaped message"))
  assert.deepEqual(appLogCalls[0].extra.detail, { answer: 42 })
  assert.equal(toastCalls.length, 1)
  assert.equal(toastCalls[0].title, "lacode")
  assert.equal(toastCalls[0].variant, "warning")
  assert.equal(toastCalls[0].message, "shaped message")
  assert.equal(toastCalls[0].duration, 10000)
  const content = readFileSync(filePath, "utf8")
  const fields = content.trim().split("\t")
  assert.equal(fields.length, 5)
  assert.ok(/^\d{4}-\d{2}-\d{2}T.*Z$/.test(fields[0]), `bad timestamp: ${fields[0]}`)
  assert.equal(fields[1], "warn")
  assert.equal(fields[2], "test.shape")
  assert.equal(fields[3], "shaped message")
  assert.ok(fields[4].includes('"answer":42'))
  rmSync(temp, { recursive: true, force: true })
})

test("reportError preserves error name and cause chain", () => {
  resetReporterForTests()
  const calls = []
  configureReporter({
    appLog: (body) => {
      calls.push(body)
    },
    file: false,
  })
  const outer = new Error("outer", { cause: new Error("inner") })
  reportError("test.error", outer)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].level, "error")
  assert.ok(calls[0].message.includes("outer"))
  assert.equal(calls[0].extra.error.name, "Error")
  assert.equal(calls[0].extra.error.cause.message, "inner")
  const record = getRecentReports().find((r) => r.event === "test.error")
  assert.equal(record.error.cause.message, "inner")
})

test("configureReporter merges sinks across calls", () => {
  resetReporterForTests()
  const appLogCalls = []
  const toastCalls = []
  configureReporter({
    appLog: (body) => {
      appLogCalls.push(body)
    },
    file: false,
  })
  configureReporter({
    showToast: (body) => {
      toastCalls.push(body)
    },
  })
  report("test.merge", "both sinks")
  assert.equal(appLogCalls.length, 1)
  assert.equal(toastCalls.length, 1)
})

test("resetReporterForTests clears sinks, buffer, and the file sink", () => {
  resetReporterForTests()
  const calls = []
  configureReporter({
    appLog: (body) => {
      calls.push(body)
    },
    file: false,
  })
  report("test.before-reset", "before reset")
  assert.equal(calls.length, 1)
  assert.ok(getRecentReports().length > 0)
  resetReporterForTests()
  assert.deepEqual(getRecentReports(), [])
  report("test.after-reset", "after reset")
  assert.equal(calls.length, 1, "no sink may be called after reset")
})

test("unconfigured reports write nothing; first configureReporter enables the file sink", () => {
  resetReporterForTests()
  const temp = tempDir()
  const filePath = join(temp, "diag", "diagnostics.log")
  const originalEnv = process.env.LACODE_REPORT_FILE
  const originalStderrWrite = process.stderr.write
  let stderrText = ""
  process.stderr.write = (chunk) => {
    stderrText += String(chunk)
    return true
  }
  try {
    process.env.LACODE_REPORT_FILE = filePath
    // (a) Before any configureReporter: no file, no stderr, buffer only.
    report("test.unconfigured", "nothing is written")
    assert.equal(existsSync(filePath), false, "unconfigured report must not create the file")
    assert.equal(stderrText, "", "unconfigured report must not write stderr")
    assert.equal(
      getRecentReports().filter((r) => r.event === "test.unconfigured").length,
      1,
      "unconfigured report still lands in the in-memory buffer",
    )
    // (b) First configureReporter without a `file` key: the default file
    // sink comes alive at the env-overridden path, and the spy fires.
    const appLogCalls = []
    configureReporter({
      appLog: (body) => {
        appLogCalls.push(body)
      },
    })
    report("test.configured", "configured report")
    assert.equal(appLogCalls.length, 1)
    assert.ok(appLogCalls[0].message.includes("configured report"))
    assert.equal(existsSync(filePath), true, "first configureReporter must enable the file sink")
    const fields = readFileSync(filePath, "utf8").trim().split("\t")
    assert.equal(fields.length, 5)
    assert.equal(fields[1], "warn")
    assert.equal(fields[2], "test.configured")
    assert.equal(fields[3], "configured report")
    assert.equal(fields[4], "-")
  } finally {
    if (originalEnv === undefined) delete process.env.LACODE_REPORT_FILE
    else process.env.LACODE_REPORT_FILE = originalEnv
    process.stderr.write = originalStderrWrite
    rmSync(temp, { recursive: true, force: true })
    resetReporterForTests()
  }
})
