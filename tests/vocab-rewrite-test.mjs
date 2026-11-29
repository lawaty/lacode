// One-shot rewrite orchestration. Every dependency is a fake: no real map,
// vocabulary file, opencode process, clock or notification is touched.
// Run with: node --test tests/vocab-rewrite-test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"

import { rewriteTranscript } from "../src/lib/vocab-rewrite.ts"

const ENTRY = {
  transport: "local",
  root: "/work/proj",
  vocab: "/work/proj/.opencode/context/vocab.md",
  title: "proj",
  source: "open",
}
const MAP = { version: 1, workspaces: { "local::proj": ENTRY }, ambiguous: {} }
const EMPTY = { version: 1, workspaces: {}, ambiguous: {} }
const TITLE = "proj - Visual Studio Code"
const DEFAULT = "opencode/big-pickle"
const FALLBACKS = ["opencode-go/a", "opencode-go/b"]

function makeDeps(overrides = {}) {
  const calls = { loadMap: 0, syncMap: 0, loadVocab: [], runOpenCode: [], notify: [], isCooling: [] }
  const deps = {
    loadMap: async () => { calls.loadMap++; return MAP },
    syncMap: async () => { calls.syncMap++; return MAP },
    loadVocab: async (entry) => {
      calls.loadVocab.push(entry)
      return { terms: ["Kubernetes", "gRPC"], source: "local" }
    },
    runOpenCode: async (opts) => {
      calls.runOpenCode.push(opts)
      return { ok: true, text: "cleaned text" }
    },
    openCodeGoModels: async () => [...FALLBACKS],
    readDefaultModel: async () => DEFAULT,
    isCooling: async (model) => { calls.isCooling.push(model); return false },
    notify: (title, message) => { calls.notify.push({ title, message }) },
    scratchDir: "/tmp/lacode-scratch",
    ...overrides,
  }
  return { deps, calls }
}

test("happy path: resolves, loads terms, uses the implicit default, returns rewritten text", async () => {
  const { deps, calls } = makeDeps()
  const result = await rewriteTranscript("raw text", TITLE, deps)
  assert.equal(result.rewritten, true)
  assert.equal(result.text, "cleaned text")
  assert.deepEqual(result.workspace, ENTRY)
  assert.equal(calls.loadMap, 1)
  assert.equal(calls.syncMap, 0)
  assert.deepEqual(calls.loadVocab, [ENTRY])
  assert.equal(calls.runOpenCode.length, 1)
  assert.equal(calls.runOpenCode[0].model, undefined)
  assert.equal(calls.runOpenCode[0].dir, "/tmp/lacode-scratch")
  assert.match(calls.runOpenCode[0].prompt, /Kubernetes/)
  assert.match(calls.runOpenCode[0].prompt, /raw text/)
})

test("unknown title: load and sync both miss, notify fires, original returned", async () => {
  const { deps, calls } = makeDeps({
    loadMap: async () => { calls.loadMap++; return EMPTY },
    syncMap: async () => { calls.syncMap++; return EMPTY },
  })
  const result = await rewriteTranscript("raw text", "Unknown - Visual Studio Code", deps)
  assert.equal(result.rewritten, false)
  assert.equal(result.text, "raw text")
  assert.equal(result.reason, "unknown-workspace")
  assert.equal(calls.loadMap, 1)
  assert.equal(calls.syncMap, 1)
  assert.equal(calls.runOpenCode.length, 0)
  assert.equal(calls.notify.length, 1)
  assert.equal(calls.notify[0].title, "LaCode")
  assert.match(calls.notify[0].message, /Unknown/)
  assert.match(calls.notify[0].message, /unknown-workspace/)
})

test("ambiguous title: two matches, reason is ambiguous-workspace", async () => {
  const ambiguous = {
    version: 1,
    workspaces: {
      a: { ...ENTRY, root: "/a" },
      b: { ...ENTRY, root: "/b" },
    },
    ambiguous: {},
  }
  const { deps, calls } = makeDeps({
    loadMap: async () => { calls.loadMap++; return ambiguous },
    syncMap: async () => { calls.syncMap++; return ambiguous },
  })
  const result = await rewriteTranscript("raw text", TITLE, deps)
  assert.equal(result.rewritten, false)
  assert.equal(result.reason, "ambiguous-workspace")
  assert.equal(calls.syncMap, 1)
  assert.equal(calls.notify.length, 1)
  assert.match(calls.notify[0].message, /ambiguous-workspace/)
  assert.equal(calls.runOpenCode.length, 0)
})

test("default cooling: the first fallback model is used", async () => {
  const { deps, calls } = makeDeps({
    isCooling: async (model) => { calls.isCooling.push(model); return model === DEFAULT },
  })
  const result = await rewriteTranscript("raw text", TITLE, deps)
  assert.equal(result.rewritten, true)
  assert.equal(calls.runOpenCode.length, 1)
  assert.equal(calls.runOpenCode[0].model, FALLBACKS[0])
  assert.ok(calls.isCooling.includes(DEFAULT))
})

test("default limit: the next fallback succeeds", async () => {
  let n = 0
  const { deps, calls } = makeDeps({
    runOpenCode: async (opts) => {
      calls.runOpenCode.push(opts)
      n++
      return n === 1 ? { ok: false, limit: true, error: "rate limit" } : { ok: true, text: "recovered" }
    },
  })
  const result = await rewriteTranscript("raw text", TITLE, deps)
  assert.equal(result.rewritten, true)
  assert.equal(result.text, "recovered")
  assert.equal(calls.runOpenCode.length, 2)
  assert.equal(calls.runOpenCode[0].model, undefined)
  assert.equal(calls.runOpenCode[1].model, FALLBACKS[0])
})

test("non-limit failure: stops immediately and returns the original", async () => {
  const { deps, calls } = makeDeps({
    runOpenCode: async (opts) => {
      calls.runOpenCode.push(opts)
      return { ok: false, limit: false, error: "boom" }
    },
  })
  const result = await rewriteTranscript("raw text", TITLE, deps)
  assert.equal(result.rewritten, false)
  assert.equal(result.text, "raw text")
  assert.equal(result.reason, "error")
  assert.equal(calls.runOpenCode.length, 1)
})

test("timeout failure: reason is timeout", async () => {
  const { deps } = makeDeps({
    runOpenCode: async () => ({ ok: false, limit: false, error: "timeout after 20000ms" }),
  })
  const result = await rewriteTranscript("raw text", TITLE, deps)
  assert.equal(result.rewritten, false)
  assert.equal(result.reason, "timeout")
})

test("all attempts fail: original returned after every model was tried", async () => {
  const { deps, calls } = makeDeps({
    runOpenCode: async (opts) => {
      calls.runOpenCode.push(opts)
      return { ok: false, limit: true, error: "rate limit" }
    },
  })
  const result = await rewriteTranscript("raw text", TITLE, deps)
  assert.equal(result.rewritten, false)
  assert.equal(result.text, "raw text")
  assert.equal(calls.runOpenCode.length, 1 + FALLBACKS.length)
})

test("no default and no fallbacks: reason is no-model, runner never called", async () => {
  const { deps, calls } = makeDeps({
    readDefaultModel: async () => undefined,
    openCodeGoModels: async () => [],
  })
  const result = await rewriteTranscript("raw text", TITLE, deps)
  assert.equal(result.rewritten, false)
  assert.equal(result.text, "raw text")
  assert.equal(result.reason, "no-model")
  assert.equal(calls.runOpenCode.length, 0)
})

test("empty vocabulary still rewrites without a vocabulary block", async () => {
  const { deps, calls } = makeDeps({
    loadVocab: async () => ({ terms: [], source: "none" }),
  })
  const result = await rewriteTranscript("raw text", TITLE, deps)
  assert.equal(result.rewritten, true)
  assert.equal(calls.runOpenCode.length, 1)
  assert.ok(!calls.runOpenCode[0].prompt.includes("Project vocabulary"))
})

test("budget: no second attempt once the deadline is reached", async () => {
  let t = 1000
  const { deps, calls } = makeDeps({
    now: () => t,
    timeoutMs: 5000, // deadline = 6000
    runOpenCode: async (opts) => {
      calls.runOpenCode.push(opts)
      t = 6000 // consume the whole budget inside the first attempt
      return { ok: false, limit: true, error: "rate limit" }
    },
  })
  const result = await rewriteTranscript("raw text", TITLE, deps)
  assert.equal(result.rewritten, false)
  assert.equal(result.text, "raw text")
  assert.equal(calls.runOpenCode.length, 1)
  assert.equal(calls.runOpenCode[0].timeoutMs, 5000)
})

test("per-attempt timeout is capped at 20s", async () => {
  const { deps, calls } = makeDeps({ timeoutMs: 25000 })
  await rewriteTranscript("raw text", TITLE, deps)
  assert.equal(calls.runOpenCode[0].timeoutMs, 20000)
})

test("deps that throw never throw out of the orchestrator", async () => {
  const broken = makeDeps({
    loadMap: async () => { throw new Error("map") },
    syncMap: async () => { throw new Error("sync") },
    notify: () => { throw new Error("notify") },
  })
  const a = await rewriteTranscript("raw text", TITLE, broken.deps)
  assert.equal(a.rewritten, false)
  assert.equal(a.text, "raw text")

  const runner = makeDeps({
    runOpenCode: async () => { throw new Error("runner") },
  })
  const b = await rewriteTranscript("raw text", TITLE, runner.deps)
  assert.equal(b.rewritten, false)
  assert.equal(b.reason, "error")

  const vocab = makeDeps({
    loadVocab: async () => { throw new Error("vocab") },
  })
  const c = await rewriteTranscript("raw text", TITLE, vocab.deps)
  assert.equal(c.rewritten, true)
})
