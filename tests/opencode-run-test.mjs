// Bounded one-shot `opencode run --pure` for text rewriting.
//
// Every test injects a fake runCommand: no real opencode process, no socket, no
// filesystem state. Run with: node --test tests/opencode-run-test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"

import { parseOpenCodeJson, runOpenCode } from "../src/lib/opencode-run.ts"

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
