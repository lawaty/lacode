// Bounded one-shot `opencode run --pure` for text rewriting.
//
// Every test injects a fake runCommand: no real opencode process, no socket, no
// filesystem state. Run with: node --test tests/opencode-run-test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, readdirSync, readFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { extractSessionID, parseOpenCodeJson, runOpenCode } from "../src/lib/opencode-run.ts"

const BASE = { dir: "/tmp/lacode-opencode-run", timeoutMs: 1000, prompt: "rewrite this" }

function fake(result, calls) {
  return async (args, opts) => {
    if (calls) calls.push({ args, opts })
    return result
  }
}

const textEvent = (text) => JSON.stringify({ type: "text", part: { type: "text", text } })
const errorEvent = (error) => JSON.stringify({ type: "error", error })

test("success: single text event is trimmed and returned", async () => {
  const result = await runOpenCode({
    ...BASE,
    runCommand: fake({ code: 0, stdout: textEvent("  hello world  "), stderr: "" }),
  })
  assert.deepEqual(result, { ok: true, text: "hello world" })
})

test("success: last of several text events wins", async () => {
  const stdout = [textEvent("first draft"), textEvent("second draft"), textEvent("final answer")].join("\n")
  const result = await runOpenCode({ ...BASE, runCommand: fake({ code: 0, stdout, stderr: "" }) })
  assert.deepEqual(result, { ok: true, text: "final answer" })
})

test("error event fails the run even on exit 0 with text", async () => {
  const stdout = [textEvent("draft"), errorEvent("model exploded")].join("\n")
  const result = await runOpenCode({ ...BASE, runCommand: fake({ code: 0, stdout, stderr: "" }) })
  assert.equal(result.ok, false)
  assert.equal(result.limit, false)
  assert.match(result.error, /model exploded/)
})

test("error nested in part.type is captured", async () => {
  const stdout = JSON.stringify({
    type: "message.part.updated",
    part: { type: "error", error: { message: "bad part" } },
  })
  const result = await runOpenCode({ ...BASE, runCommand: fake({ code: 0, stdout, stderr: "" }) })
  assert.equal(result.ok, false)
  assert.match(result.error, /bad part/)
})

test("nonzero exit fails even when text was produced", async () => {
  const result = await runOpenCode({
    ...BASE,
    runCommand: fake({ code: 1, stdout: textEvent("draft"), stderr: "boom" }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.limit, false)
  assert.match(result.error, /boom/)
})

test("timeout fails with a timeout error", async () => {
  const result = await runOpenCode({
    ...BASE,
    timeoutMs: 50,
    runCommand: async (_args, opts) => ({ code: -1, stdout: "", stderr: `timeout after ${opts.timeoutMs}ms` }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.limit, false)
  assert.match(result.error, /timeout/)
})

test("empty output fails", async () => {
  const result = await runOpenCode({ ...BASE, runCommand: fake({ code: 0, stdout: "", stderr: "" }) })
  assert.equal(result.ok, false)
  assert.equal(result.limit, false)
  assert.match(result.error, /no output/)
})

test("malformed NDJSON with no text event fails", async () => {
  const stdout = ["not json", "{broken", "null", "[]"].join("\n")
  const result = await runOpenCode({ ...BASE, runCommand: fake({ code: 0, stdout, stderr: "" }) })
  assert.equal(result.ok, false)
})

test("whitespace-only text fails", async () => {
  const result = await runOpenCode({ ...BASE, runCommand: fake({ code: 0, stdout: textEvent("   "), stderr: "" }) })
  assert.equal(result.ok, false)
})

test("limit is true on a rate-limit signal", async () => {
  const result = await runOpenCode({
    ...BASE,
    runCommand: fake({ code: 1, stdout: "", stderr: "429 rate limit exceeded" }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.limit, true)
  assert.match(result.error, /rate-limit/)
})

test("limit is true when the error event itself carries the limit", async () => {
  const result = await runOpenCode({
    ...BASE,
    runCommand: fake({ code: 0, stdout: errorEvent("rate limit reached"), stderr: "" }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.limit, true)
})

test("limit is false on an ordinary error", async () => {
  const result = await runOpenCode({
    ...BASE,
    runCommand: fake({ code: 1, stdout: "", stderr: "something broke" }),
  })
  assert.equal(result.ok, false)
  assert.equal(result.limit, false)
})

test("prompt goes to stdin, never argv; model flag absent by default", async () => {
  const calls = []
  await runOpenCode({
    ...BASE,
    prompt: "--secret prompt value",
    runCommand: fake({ code: 0, stdout: textEvent("x"), stderr: "" }, calls),
  })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, ["run", "--pure", "--format", "json", "--dir", BASE.dir])
  assert.equal(calls[0].opts.input, "--secret prompt value")
  assert.equal(calls[0].opts.timeoutMs, BASE.timeoutMs)
  assert.equal(calls[0].opts.cwd, BASE.dir)
  assert.ok(!calls[0].args.some((arg) => arg.includes("--secret")))
})

test("model flag is present when a model is provided", async () => {
  const calls = []
  await runOpenCode({
    ...BASE,
    model: "opencode-go/hy4-flash-free",
    runCommand: fake({ code: 0, stdout: textEvent("x"), stderr: "" }, calls),
  })
  assert.deepEqual(calls[0].args, [
    "run",
    "--pure",
    "--format",
    "json",
    "--dir",
    BASE.dir,
    "--model",
    "opencode-go/hy4-flash-free",
  ])
})

test("never throws when the injected command rejects", async () => {
  const result = await runOpenCode({
    ...BASE,
    runCommand: async () => {
      throw new Error("kaboom")
    },
  })
  assert.equal(result.ok, false)
  assert.equal(result.limit, false)
  assert.match(result.error, /kaboom/)
})

test("parseOpenCodeJson ignores malformed lines and trims text", () => {
  const parsed = parseOpenCodeJson(["garbage", textEvent("  trimmed  "), "{bad"].join("\n"))
  assert.deepEqual(parsed, { text: "trimmed" })
})

test("parseOpenCodeJson returns an empty object for empty input", () => {
  assert.deepEqual(parseOpenCodeJson(""), {})
})

test("extractSessionID reads top-level sessionID", () => {
  const stdout = [JSON.stringify({ type: "step_start", sessionID: "ses_top" }), JSON.stringify({ type: "text", part: { text: "hi" } })].join("\n")
  assert.equal(extractSessionID(stdout), "ses_top")
})

test("extractSessionID reads nested part.sessionID", () => {
  const stdout = JSON.stringify({ type: "text", part: { sessionID: "ses_nested", text: "hi" } })
  assert.equal(extractSessionID(stdout), "ses_nested")
})

test("extractSessionID returns undefined on malformed/empty input", () => {
  assert.equal(extractSessionID(""), undefined)
  assert.equal(extractSessionID("not json\n{broken\n[]\nnull"), undefined)
  assert.equal(extractSessionID(JSON.stringify({ type: "text", part: { text: "hi" } })), undefined)
})

test("retires session on success: deletes and persists transcript", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-tr-"))
  try {
    const sid = "ses_success"
    const stdout = [JSON.stringify({ type: "step_start", sessionID: sid }), textEvent("hello")].join("\n")
    const calls = []
    const del = async (id) => {
      calls.push(id)
      return 0
    }
    const result = await runOpenCode({
      ...BASE,
      runCommand: fake({ code: 0, stdout, stderr: "" }),
      transcriptDir: dir,
      deleteSession: del,
    })
    assert.deepEqual(result, { ok: true, text: "hello" })
    assert.deepEqual(calls, [sid])
    const files = readdirSync(dir).filter((f) => f.endsWith(".ndjson"))
    assert.equal(files.length, 1)
    const content = readFileSync(join(dir, files[0]), "utf8")
    assert.ok(content.includes(stdout))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("no sessionID: deleteSession is not called", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-tr-"))
  try {
    const stdout = textEvent("hello")
    const calls = []
    const del = async (id) => {
      calls.push(id)
      return 0
    }
    const result = await runOpenCode({
      ...BASE,
      runCommand: fake({ code: 0, stdout, stderr: "" }),
      transcriptDir: dir,
      deleteSession: del,
    })
    assert.deepEqual(result, { ok: true, text: "hello" })
    assert.deepEqual(calls, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("failure path (error event) with sessionID: deleteSession is called", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-tr-"))
  try {
    const sid = "ses_fail_err"
    const stdout = [JSON.stringify({ type: "step_start", sessionID: sid }), textEvent("draft"), errorEvent("model exploded")].join("\n")
    const calls = []
    const del = async (id) => {
      calls.push(id)
      return 0
    }
    const result = await runOpenCode({
      ...BASE,
      runCommand: fake({ code: 0, stdout, stderr: "" }),
      transcriptDir: dir,
      deleteSession: del,
    })
    assert.equal(result.ok, false)
    assert.match(result.error, /model exploded/)
    assert.deepEqual(calls, [sid])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("failure path (nonzero exit) with sessionID: deleteSession is called", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-tr-"))
  try {
    const sid = "ses_fail_exit"
    const stdout = JSON.stringify({ type: "step_start", sessionID: sid })
    const calls = []
    const del = async (id) => {
      calls.push(id)
      return 0
    }
    const result = await runOpenCode({
      ...BASE,
      runCommand: fake({ code: 1, stdout, stderr: "boom" }),
      transcriptDir: dir,
      deleteSession: del,
    })
    assert.equal(result.ok, false)
    assert.match(result.error, /boom/)
    assert.deepEqual(calls, [sid])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("deleteSession throwing does not change run result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-tr-"))
  try {
    const sid = "ses_throw"
    const stdout = [JSON.stringify({ type: "step_start", sessionID: sid }), textEvent("hello")].join("\n")
    const del = async () => {
      throw new Error("kaboom delete")
    }
    const result = await runOpenCode({
      ...BASE,
      runCommand: fake({ code: 0, stdout, stderr: "" }),
      transcriptDir: dir,
      deleteSession: del,
    })
    assert.deepEqual(result, { ok: true, text: "hello" })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test("deleteSession returning nonzero does not change run result", async () => {
  const dir = mkdtempSync(join(tmpdir(), "lacode-tr-"))
  try {
    const sid = "ses_nonzero"
    const stdout = [JSON.stringify({ type: "step_start", sessionID: sid }), textEvent("hello")].join("\n")
    const del = async () => 7
    const result = await runOpenCode({
      ...BASE,
      runCommand: fake({ code: 0, stdout, stderr: "" }),
      transcriptDir: dir,
      deleteSession: del,
    })
    assert.deepEqual(result, { ok: true, text: "hello" })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
