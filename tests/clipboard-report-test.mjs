// Tests for the reporting behavior of src/lib/clipboard.ts.
//
// Run with: node --test tests/clipboard-report-test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { readClipboardImage } from "../src/lib/clipboard.ts"
import {
  configureReporter,
  getRecentReports,
  resetReporterForTests,
} from "../src/lib/reporter.ts"

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 1, 2, 3, 4, 5])

function spyReporter(level = "debug") {
  const payloads = []
  configureReporter(
    {
      appLog: (body) => {
        payloads.push(body)
      },
      file: false,
    },
    { level, dedupeMs: 0 },
  )
  return payloads
}

const events = () => getRecentReports().map((r) => r.event)
const findEvent = (name) => getRecentReports().find((r) => r.event === name)

test("run returns ok:false -> null + warn report event clipboard.reader", async () => {
  resetReporterForTests()
  const payloads = spyReporter()
  const out = await readClipboardImage({
    platform: "linux",
    env: { DISPLAY: ":0" },
    run: async () => ({ ok: false, stdout: PNG, stderr: "xclip: no image" }),
    have: (cmd) => cmd === "xclip",
  })
  assert.equal(out, null)
  assert.ok(events().includes("clipboard.reader"))
  const rec = findEvent("clipboard.reader")
  assert.equal(rec.level, "warn")
  assert.ok(payloads.some((p) => p.message.includes("clipboard.reader")))
})

test("tool missing -> null + debug report", async () => {
  resetReporterForTests()
  spyReporter()
  const out = await readClipboardImage({
    platform: "linux",
    env: { DISPLAY: ":0" },
    run: async () => ({ ok: true, stdout: PNG, stderr: "" }),
    have: () => false,
  })
  assert.equal(out, null)
  const rec = findEvent("clipboard.reader")
  assert.equal(rec.level, "debug")
  assert.ok(rec.message.includes("no clipboard tool found"))
})

test("empty stdout -> null + debug report", async () => {
  resetReporterForTests()
  spyReporter()
  const out = await readClipboardImage({
    platform: "linux",
    env: { DISPLAY: ":0" },
    run: async () => ({ ok: true, stdout: Buffer.alloc(0), stderr: "" }),
    have: (cmd) => cmd === "xclip",
  })
  assert.equal(out, null)
  const rec = findEvent("clipboard.reader")
  assert.equal(rec.level, "debug")
  assert.ok(rec.message.includes("clipboard is empty"))
})

test("non-image bytes (valid run, wrong signature) -> null + warn report", async () => {
  resetReporterForTests()
  spyReporter()
  const out = await readClipboardImage({
    platform: "linux",
    env: { DISPLAY: ":0" },
    run: async () => ({ ok: true, stdout: Buffer.from("definitely not an image"), stderr: "" }),
    have: (cmd) => cmd === "xclip",
  })
  assert.equal(out, null)
  const rec = findEvent("clipboard.reader")
  assert.equal(rec.level, "warn")
  assert.ok(rec.message.includes("recognized image signature"))
})

test("run throws -> null + error-level report; never throws, never writes stdout", async () => {
  resetReporterForTests()
  spyReporter()
  const originalStdoutWrite = process.stdout.write
  let stdoutWrites = 0
  process.stdout.write = () => {
    stdoutWrites++
    return true
  }
  let out
  try {
    out = await readClipboardImage({
      platform: "linux",
      env: { DISPLAY: ":0" },
      run: async () => {
        throw new Error("runner exploded")
      },
      have: (cmd) => cmd === "xclip",
    })
  } finally {
    process.stdout.write = originalStdoutWrite
  }
  assert.equal(out, null, "must resolve to null, never throw")
  assert.equal(stdoutWrites, 0, "must never write to stdout")
  const rec = findEvent("clipboard.reader")
  assert.equal(rec.level, "error")
  assert.ok(rec.message.includes("runner exploded"))
})

test("darwin pngpaste missing -> null + debug report", async () => {
  resetReporterForTests()
  spyReporter()
  const out = await readClipboardImage({ platform: "darwin", env: {}, run: async () => ({ ok: true, stdout: PNG, stderr: "" }), have: () => false })
  assert.equal(out, null)
  const rec = findEvent("clipboard.reader")
  assert.equal(rec.level, "debug")
  assert.ok(rec.message.includes("pngpaste not installed"))
})

test("windows powershell failure -> null + warn report", async () => {
  resetReporterForTests()
  spyReporter()
  const out = await readClipboardImage({
    platform: "win32",
    env: {},
    run: async () => ({ ok: false, stdout: Buffer.alloc(0), stderr: "no image" }),
    have: () => true,
  })
  assert.equal(out, null)
  const rec = findEvent("clipboard.reader")
  assert.equal(rec.level, "warn")
  assert.ok(rec.message.includes("powershell clipboard read failed"))
})
