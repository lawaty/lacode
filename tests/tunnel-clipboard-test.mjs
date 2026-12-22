import { strict as assert } from "node:assert"
import { mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { CLIPBOARD_REQUEST_VERB, encodeClipboardResponse, parseClipboardResponse, serveClipboardRequest } from "../src/tunnel/clipboard.ts"
import { requestRemoteClipboard } from "../src/tunnel/index.ts"
import { readEnvFile } from "../src/lib/env-file.ts"
import { configureReporter, resetReporterForTests } from "../src/lib/reporter.ts"

let failures = 0
const ok = (name) => {
  process.stdout.write(`  ok  ${name}\n`)
}
const check = async (name, fn) => {
  try {
    await fn()
    ok(name)
  } catch (error) {
    failures++
    process.stdout.write(`  FAIL ${name}: ${error?.message ?? error}\n`)
  }
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03])

const assertTransport = (result) => {
  assert.equal(result.ok, false)
  assert.equal(result.code, "transport")
  assert.equal(typeof result.detail, "string")
  assert.ok(result.detail.length > 0, "transport failure carries a detail")
}

await check("request verb is clipboard-image", async () => {
  assert.equal(CLIPBOARD_REQUEST_VERB, "clipboard-image")
})

await check("success round-trip preserves bytes", async () => {
  const wire = encodeClipboardResponse({ ok: true, size: PNG_BYTES.length, data: PNG_BYTES.toString("base64") })
  assert.equal(wire.includes("\n"), false, "encoded response must be single-line")
  assert.equal(wire.endsWith("\n"), false, "encoded response has no trailing newline")
  const out = parseClipboardResponse(wire)
  assert.equal(out.ok, true)
  assert.deepEqual(out.bytes, PNG_BYTES)
})

await check("success tolerates surrounding whitespace (e.g. a trailing newline from ssh)", async () => {
  const wire = encodeClipboardResponse({ ok: true, size: PNG_BYTES.length, data: PNG_BYTES.toString("base64") })
  const out = parseClipboardResponse(`  ${wire}\n`)
  assert.equal(out.ok, true)
  assert.deepEqual(out.bytes, PNG_BYTES)
})

for (const error of ["no-image", "denied"]) {
  await check(`error round-trip: ${error}`, async () => {
    const wire = encodeClipboardResponse({ ok: false, error })
    const out = parseClipboardResponse(wire)
    assert.deepEqual(out, { ok: false, code: error })
  })
}

await check("error round-trip: too-large keeps size/max on the wire", async () => {
  const wire = encodeClipboardResponse({ ok: false, error: "too-large", size: 20 * 1024 * 1024, max: 8 * 1024 * 1024 })
  const parsed = JSON.parse(wire)
  assert.equal(parsed.ok, false)
  assert.equal(parsed.error, "too-large")
  assert.equal(parsed.size, 20 * 1024 * 1024)
  assert.equal(parsed.max, 8 * 1024 * 1024)
  const out = parseClipboardResponse(wire)
  assert.deepEqual(out, { ok: false, code: "too-large" })
})

await check("empty string is a transport failure", async () => {
  assertTransport(parseClipboardResponse(""))
  assertTransport(parseClipboardResponse("   \n\t "))
})

await check("malformed JSON is a transport failure", async () => {
  assertTransport(parseClipboardResponse("{not json"))
  assertTransport(parseClipboardResponse('{"ok":true,'))
  assertTransport(parseClipboardResponse("null"))
  assertTransport(parseClipboardResponse("[1,2,3]"))
  assertTransport(parseClipboardResponse('"just a string"'))
})

await check("extra lines are a transport failure", async () => {
  const wire = encodeClipboardResponse({ ok: false, error: "no-image" })
  assertTransport(parseClipboardResponse(`${wire}\n${wire}`))
  assertTransport(parseClipboardResponse(`banner line\n${wire}`))
  const okWire = encodeClipboardResponse({ ok: true, size: PNG_BYTES.length, data: PNG_BYTES.toString("base64") })
  assertTransport(parseClipboardResponse(`${okWire}\nextra`))
})

await check("base64 with invalid characters is rejected", async () => {
  // Buffer.from(data, "base64") silently drops invalid characters, so this
  // would otherwise decode to the PNG bytes and pass.
  const good = PNG_BYTES.toString("base64")
  const corrupted = good.slice(0, 4) + "!!" + good.slice(6)
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: true, size: PNG_BYTES.length, data: corrupted })))
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: true, size: PNG_BYTES.length, data: "not*base64*at*all" })))
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: true, size: PNG_BYTES.length, data: `${good} ` })))
})

await check("size mismatch is a transport failure", async () => {
  const data = PNG_BYTES.toString("base64")
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: true, size: PNG_BYTES.length + 1, data })))
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: true, size: PNG_BYTES.length - 1, data })))
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: true, size: 0, data })))
})

await check("wrong ok type is a transport failure", async () => {
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: "true", size: PNG_BYTES.length, data: PNG_BYTES.toString("base64") })))
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: 1, size: PNG_BYTES.length, data: PNG_BYTES.toString("base64") })))
  assertTransport(parseClipboardResponse(JSON.stringify({ size: PNG_BYTES.length, data: PNG_BYTES.toString("base64") })))
})

await check("unknown error code is a transport failure", async () => {
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: false, error: "exploded" })))
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: false, error: "NO-IMAGE" })))
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: false })))
})

await check("success with a missing or mistyped size/data is a transport failure", async () => {
  const data = PNG_BYTES.toString("base64")
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: true, data })))
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: true, size: PNG_BYTES.length })))
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: true, size: "16", data })))
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: true, size: 16.5, data })))
  assertTransport(parseClipboardResponse(JSON.stringify({ ok: true, size: -1, data })))
})

await check("readEnvFile parses export, plain, quoted, comments and blanks", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-env-"))
  const path = join(dir, "test.env")
  writeFileSync(
    path,
    [
      "# a comment",
      "",
      "export OC_LOCAL_USER=lawaty",
      "OC_TUNNEL_PORT=10029",
      'DOUBLE_QUOTED="hello world"',
      "SINGLE_QUOTED='single value'",
      "export SPACED = trimmed ",
      "EMPTY=",
      "NO_EQUALS_LINE",
      "   # indented comment",
      "",
    ].join("\n"),
  )
  assert.deepEqual(readEnvFile(path), {
    OC_LOCAL_USER: "lawaty",
    OC_TUNNEL_PORT: "10029",
    DOUBLE_QUOTED: "hello world",
    SINGLE_QUOTED: "single value",
    SPACED: "trimmed",
    EMPTY: "",
  })
})

await check("readEnvFile returns an empty object for a missing file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-env-"))
  assert.deepEqual(readEnvFile(join(dir, "does-not-exist.env")), {})
})

// --- serveClipboardRequest (desktop-side handler, stubbed deps) ---

const knobDeps = (knob, readClipboard) => ({
  readEnvFile: () => knob,
  readClipboard,
  env: { HOME: "/nonexistent-home-for-clipboard-tests" },
})

await check("serveClipboardRequest denies when the knob file is absent, without reading the clipboard", async () => {
  let called = false
  const result = await serveClipboardRequest(
    knobDeps({}, async () => {
      called = true
      return PNG_BYTES
    }),
  )
  assert.deepEqual(result, { ok: false, error: "denied" })
  assert.equal(called, false, "readClipboard must not be called when denied")
})

await check("serveClipboardRequest denies when LACODE_RECEIVE_CLIPBOARD=0, without reading the clipboard", async () => {
  let called = false
  const result = await serveClipboardRequest(
    knobDeps({ LACODE_RECEIVE_CLIPBOARD: "0" }, async () => {
      called = true
      return PNG_BYTES
    }),
  )
  assert.deepEqual(result, { ok: false, error: "denied" })
  assert.equal(called, false, "readClipboard must not be called when denied")
})

await check("serveClipboardRequest returns no-image when enabled but the clipboard is empty", async () => {
  const result = await serveClipboardRequest(knobDeps({ LACODE_RECEIVE_CLIPBOARD: "1" }, async () => null))
  assert.deepEqual(result, { ok: false, error: "no-image" })
})

await check("serveClipboardRequest enforces a custom LACODE_IMAGE_MAX_BYTES with size and max", async () => {
  const result = await serveClipboardRequest(
    knobDeps({ LACODE_RECEIVE_CLIPBOARD: "1", LACODE_IMAGE_MAX_BYTES: "4" }, async () => PNG_BYTES),
  )
  assert.deepEqual(result, { ok: false, error: "too-large", size: PNG_BYTES.length, max: 4 })
})

await check("serveClipboardRequest returns valid base64 and the correct size on success", async () => {
  const result = await serveClipboardRequest(knobDeps({ LACODE_RECEIVE_CLIPBOARD: "1" }, async () => PNG_BYTES))
  assert.equal(result.ok, true)
  assert.equal(result.size, PNG_BYTES.length)
  assert.equal(result.data, PNG_BYTES.toString("base64"))
  assert.deepEqual(Buffer.from(result.data, "base64"), PNG_BYTES)
})

await check("serveClipboardRequest resolves to no-image when readClipboard throws", async () => {
  const result = await serveClipboardRequest(
    knobDeps({ LACODE_RECEIVE_CLIPBOARD: "1" }, async () => {
      throw new Error("clipboard exploded")
    }),
  )
  assert.deepEqual(result, { ok: false, error: "no-image" })
})

// --- reporting (spy appLog sink; file sink always off) ---

const collectReports = (options) => {
  const bodies = []
  configureReporter(
    {
      appLog: (body) => {
        bodies.push(body)
      },
      file: false,
    },
    { dedupeMs: 0, ...(options ?? {}) },
  )
  return bodies
}

await check("serve crash: still no-image, and an error-level report is fired", async () => {
  resetReporterForTests()
  const bodies = collectReports()
  const result = await serveClipboardRequest(
    knobDeps({ LACODE_RECEIVE_CLIPBOARD: "1" }, async () => {
      throw new Error("clipboard exploded")
    }),
  )
  assert.deepEqual(result, { ok: false, error: "no-image" })
  const report = bodies.find((b) => b.message.startsWith("tunnel.clipboard.serve:"))
  assert.ok(report, "a tunnel.clipboard.serve report must be fired")
  assert.equal(report.level, "error")
  assert.equal(report.extra?.error?.message, "clipboard exploded")
  assert.deepEqual(report.extra?.detail, { verb: CLIPBOARD_REQUEST_VERB })
})

await check("serve denied: a debug-level report is fired", async () => {
  resetReporterForTests()
  const bodies = collectReports({ level: "debug" })
  const result = await serveClipboardRequest(knobDeps({}, async () => PNG_BYTES))
  assert.deepEqual(result, { ok: false, error: "denied" })
  const report = bodies.find((b) => b.message.startsWith("tunnel.clipboard.serve:"))
  assert.ok(report, "a tunnel.clipboard.serve report must be fired")
  assert.equal(report.level, "debug")
})

await check("serve no-image: a debug-level report is fired", async () => {
  resetReporterForTests()
  const bodies = collectReports({ level: "debug" })
  const result = await serveClipboardRequest(knobDeps({ LACODE_RECEIVE_CLIPBOARD: "1" }, async () => null))
  assert.deepEqual(result, { ok: false, error: "no-image" })
  const report = bodies.find((b) => b.message.startsWith("tunnel.clipboard.serve:"))
  assert.ok(report, "a tunnel.clipboard.serve report must be fired")
  assert.equal(report.level, "debug")
})

await check("serve too-large: a warn-level report carries size and max", async () => {
  resetReporterForTests()
  const bodies = collectReports()
  const result = await serveClipboardRequest(
    knobDeps({ LACODE_RECEIVE_CLIPBOARD: "1", LACODE_IMAGE_MAX_BYTES: "4" }, async () => PNG_BYTES),
  )
  assert.deepEqual(result, { ok: false, error: "too-large", size: PNG_BYTES.length, max: 4 })
  const report = bodies.find((b) => b.message.startsWith("tunnel.clipboard.serve:"))
  assert.ok(report, "a tunnel.clipboard.serve report must be fired")
  assert.equal(report.level, "warn")
  assert.deepEqual(report.extra?.detail, { size: PNG_BYTES.length, max: 4 })
})

// --- requestRemoteClipboard retry reporting (execFn seam) ---

const fetchTunnel = { user: "desktop-user", host: "desktop.example", port: 10022, key: "/keys/lacode_notify", connectTimeoutMs: 5000 }
const fetchExec = (plan) => {
  const calls = []
  let index = 0
  const exec = (command, args, options) => {
    calls.push({ command, args: [...args], options })
    const step = plan[Math.min(index, plan.length - 1)]
    index++
    return step
  }
  return { exec, calls }
}

await check("fetch double failure: merged detail has both stderrs and a warn report fires", async () => {
  resetReporterForTests()
  const bodies = collectReports()
  const { exec, calls } = fetchExec([
    { ok: false, stdout: "", stderr: "mux socket dead", detail: undefined },
    { ok: false, stdout: "", stderr: "connection refused", detail: undefined },
  ])
  const result = requestRemoteClipboard(fetchTunnel, { exec })
  assert.equal(result.ok, false)
  assert.equal(calls.length, 2)
  assert.ok(result.detail.includes("connection refused"), "retry stderr must be present")
  assert.ok(result.detail.includes("mux socket dead"), "first-hop stderr must be preserved")
  const report = bodies.find((b) => b.message.startsWith("tunnel.clipboard.fetch:"))
  assert.ok(report, "a tunnel.clipboard.fetch report must be fired")
  assert.equal(report.level, "warn")
  assert.equal(report.extra?.detail?.first, "mux socket dead")
  assert.equal(report.extra?.detail?.retry, "connection refused")
})

await check("fetch retry success: result ok and a debug report fires", async () => {
  resetReporterForTests()
  const bodies = collectReports({ level: "debug" })
  const data = PNG_BYTES.toString("base64")
  const { exec, calls } = fetchExec([
    { ok: false, stdout: "", stderr: "mux socket dead", detail: undefined },
    { ok: true, stdout: JSON.stringify({ ok: true, size: PNG_BYTES.length, data }), stderr: "" },
  ])
  const result = requestRemoteClipboard(fetchTunnel, { exec })
  assert.equal(result.ok, true)
  assert.deepEqual(result.bytes, PNG_BYTES)
  assert.equal(calls.length, 2)
  const report = bodies.find((b) => b.message.startsWith("tunnel.clipboard.fetch:"))
  assert.ok(report, "a tunnel.clipboard.fetch report must be fired")
  assert.equal(report.level, "debug")
})

resetReporterForTests()

if (failures > 0) {
  process.stdout.write(`\nFAIL: ${failures} check(s) failed\n`)
  process.exit(1)
}
process.stdout.write("\ntunnel-clipboard: all checks passed\n")
