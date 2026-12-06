// Epic G — US-50: vocabulary-driven transcript rewrite.
//
//   The flow under test: Hex (local, VS Code) transform -> `lacode vocab-rewrite`
//   (transcript on stdin, `context.windowTitle`) -> a deterministic
//   ~/.config/lacode/workspaces.json map (window title -> local/ssh workspace ->
//   <root>/.opencode/context/vocab.md) -> local read or remote
//   stale-while-revalidate cache -> buildRewritePrompt with the vocab block ->
//   `opencode run --pure` with OpenCode's default; on limit/cooldown fall back to
//   non-cooling opencode-go pool slots; any failure returns the original
//   transcript. Ambiguous/unknown titles are flagged, never guessed. No Hex
//   binary is needed on remote hosts; the transcript never crosses to them.
//
// Every dependency here is a fake: no real map file, vocab file, ssh, Hex binary,
// opencode process, clock or network is touched. The pure modules are wired
// together exactly as the CLI wires them, so these cases exercise the real
// decision logic rather than a restatement of it.

import { test } from "node:test"
import assert from "node:assert/strict"

import { buildWorkspaceMap, resolveWindow } from "../../src/lib/workspace-map.ts"
import { loadWorkspaceVocabulary } from "../../src/lib/vocab-cache.ts"
import { CLEANUP_INSTRUCTIONS, buildRewritePrompt } from "../../src/lib/rewrite-prompt.ts"
import { runOpenCode } from "../../src/lib/opencode-run.ts"
import { isCooling, poolFallbackModels } from "../../src/lib/model-fallback.ts"
import { rewriteTranscript } from "../../src/lib/vocab-rewrite.ts"

const LOCAL = {
  transport: "local",
  root: "/work/proj",
  vocab: "/work/proj/.opencode/context/vocab.md",
  title: "proj",
  source: "open",
}
const REMOTE = {
  transport: "ssh",
  host: "devbox",
  root: "/home/dev/proj",
  vocab: "/home/dev/proj/.opencode/context/vocab.md",
  title: "proj [SSH: devbox]",
  source: "open",
}
const TITLE = "proj - Visual Studio Code"
const DEFAULT = "opencode/big-pickle"
const SCRATCH = "/tmp/lacode-vocab-rewrite-scratch"

// Serve file contents by basename, like the vocab-cache tests do.
const reader = (files) => async (path) => {
  const name = path.split(/[\\/]/).pop()
  return Object.prototype.hasOwnProperty.call(files, name) ? files[name] : null
}

// A deps bundle for rewriteTranscript with every seam a fake. `calls` records
// what the orchestrator actually did so a case can assert order and arguments.
function makeRewriteDeps(overrides = {}) {
  const calls = { loadMap: 0, syncMap: 0, loadVocab: [], runOpenCode: [], notify: [], isCooling: [] }
  const deps = {
    loadMap: async () => { calls.loadMap++; return { version: 1, workspaces: { "local::proj": LOCAL }, ambiguous: {} } },
    syncMap: async () => { calls.syncMap++; return { version: 1, workspaces: {}, ambiguous: {} } },
    loadVocab: async (entry) => { calls.loadVocab.push(entry); return { terms: ["Kubernetes", "gRPC"], source: "local" } },
    runOpenCode: async (opts) => { calls.runOpenCode.push(opts); return { ok: true, text: "cleaned text" } },
    fallbackModels: async () => ["opencode-go/a", "opencode-go/b"],
    readDefaultModel: async () => DEFAULT,
    isCooling: async (model) => { calls.isCooling.push(model); return false },
    notify: (title, message) => { calls.notify.push({ title, message }) },
    scratchDir: SCRATCH,
    ...overrides,
  }
  return { deps, calls }
}

// ---------------------------------------------------------------------------
// The map: built from open windows + unambiguous recent entries; manual entries
// preserved; ambiguous/unknown titles flagged, never guessed.
// ---------------------------------------------------------------------------

test("[US-50] the workspace map resolves a known window title to its entry", () => {
  // Given a map built from an open window, When a matching window title is resolved,
  // Then the single entry is returned with its local vocab path.
  const map = buildWorkspaceMap({ open: ["file:///work/proj"] })
  const resolved = resolveWindow(map, TITLE)

  assert.equal(resolved.reason, undefined)
  assert.deepEqual(resolved.entry, {
    transport: "local",
    root: "/work/proj",
    vocab: "/work/proj/.opencode/context/vocab.md",
    title: "proj",
    source: "open",
  })
})

test("[US-50] unknown and ambiguous titles are flagged, never guessed", () => {
  // Given a map with one known workspace and two entries sharing a display name,
  // When the map is built, Then the duplicate is flagged in `ambiguous` and
  // omitted from `workspaces`; resolving it yields no entry, never a guess.
  const map = buildWorkspaceMap({
    open: ["file:///work/proj", "file:///one/dup", "file:///two/dup"],
  })

  assert.deepEqual(map.ambiguous, { dup: ["/one/dup", "/two/dup"] })
  assert.equal(Object.hasOwn(map.workspaces, "local::dup"), false)
  assert.deepEqual(resolveWindow(map, "missing - Visual Studio Code"), { reason: "unknown" })
  assert.deepEqual(resolveWindow(map, "dup - Visual Studio Code"), { reason: "unknown" })
  assert.deepEqual(resolveWindow(map, undefined), { reason: "unknown" })

  // A map holding two same-title entries resolves as ambiguous, never guessed.
  const two = {
    version: 1,
    workspaces: { a: { ...LOCAL, root: "/a" }, b: { ...LOCAL, root: "/b" } },
    ambiguous: {},
  }
  assert.deepEqual(resolveWindow(two, TITLE), { reason: "ambiguous" })
})

test("[US-50] manual entries are preserved and resolve a previously ambiguous title", () => {
  // Given two open windows with the same display name and a manual entry for it,
  // When the map is built, Then the manual entry wins, ambiguity is cleared, and
  // the title resolves to the manual workspace.
  const manual = {
    transport: "local",
    root: "/chosen/proj",
    vocab: "/chosen/proj/.opencode/context/vocab.md",
    title: "proj",
    source: "manual",
  }
  const map = buildWorkspaceMap({
    open: ["file:///one/proj", "file:///two/proj"],
    manual: [manual],
  })

  assert.deepEqual(map.ambiguous, {})
  assert.deepEqual(map.workspaces["local::proj"], manual)
  assert.deepEqual(resolveWindow(map, TITLE), { entry: manual })
})

// ---------------------------------------------------------------------------
// Vocabulary + prompt: a known workspace loads vocab.md and the prompt carries
// the cleanup rules and the vocabulary block.
// ---------------------------------------------------------------------------

test("[US-50] a known workspace loads vocab.md and the rewrite prompt carries the terms", async () => {
  // Given a local workspace whose vocab.md holds two terms, When the vocabulary
  // is loaded and the prompt is built, Then the terms and the cleanup rules are
  // both present in the prompt sent to the model.
  const deps = { readFile: reader({ "vocab.md": "- Kubernetes\n- gRPC\n" }) }
  const loaded = await loadWorkspaceVocabulary(LOCAL, deps)
  assert.equal(loaded.source, "local")
  assert.deepEqual(loaded.terms, ["Kubernetes", "gRPC", "proj"])

  const prompt = buildRewritePrompt("raw transcript", loaded.terms)
  assert.ok(prompt.includes(CLEANUP_INSTRUCTIONS))
  assert.ok(prompt.includes("Project vocabulary:"))
  assert.ok(prompt.includes("- Kubernetes"))
  assert.ok(prompt.includes("- gRPC"))
  assert.ok(prompt.includes("raw transcript"))
})

// ---------------------------------------------------------------------------
// Model selection: OpenCode's default first, then non-cooling opencode-go slots.
// ---------------------------------------------------------------------------

test("[US-50] the default model is tried first with no --model flag", async () => {
  // Given a prompt and no explicit model, When opencode is run, Then the args
  // carry no --model flag (OpenCode's configured default is used) and the prompt
  // goes to stdin, never argv.
  const calls = []
  const result = await runOpenCode({
    dir: SCRATCH,
    timeoutMs: 1000,
    prompt: "secret transcript",
    runCommand: async (args, opts) => {
      calls.push({ args, opts })
      return { code: 0, stdout: JSON.stringify({ type: "text", part: { type: "text", text: "ok" } }), stderr: "" }
    },
  })

  assert.deepEqual(result, { ok: true, text: "ok" })
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].args, ["run", "--pure", "--format", "json", "--dir", SCRATCH])
  assert.equal(calls[0].opts.input, "secret transcript")
  assert.ok(!calls[0].args.some((arg) => arg.includes("secret")))
})

test("[US-50] a rate-limited default falls back to a non-cooling opencode-go slot", async () => {
  // Given a default that rate-limits and a pool with one cooling and one healthy
  // opencode-go slot, When the rewrite runs, Then the default is tried first and
  // the healthy slot is used next; the cooling slot is never tried.
  const poolDeps = {
    resolveModels: () => ({
      slots: [
        { model: "opencode-go/cooling", provider: "opencode-go", index: 1, fallback: false },
        { model: "opencode-go/healthy", provider: "opencode-go", index: 2, fallback: false },
      ],
    }),
    readCooldowns: async () => new Set(["opencode-go/cooling"]),
  }
  let n = 0
  const { deps, calls } = makeRewriteDeps({
    fallbackModels: () => poolFallbackModels(poolDeps),
    isCooling: (model) => isCooling(model, poolDeps),
    runOpenCode: async (opts) => {
      calls.runOpenCode.push(opts)
      n++
      return n === 1
        ? { ok: false, limit: true, error: "429 rate limit" }
        : { ok: true, text: "recovered" }
    },
  })

  const result = await rewriteTranscript("raw transcript", TITLE, deps)
  assert.equal(result.rewritten, true)
  assert.equal(result.text, "recovered")
  assert.equal(calls.runOpenCode.length, 2)
  assert.equal(calls.runOpenCode[0].model, undefined, "the implicit default is tried first")
  assert.equal(calls.runOpenCode[1].model, "opencode-go/healthy")
  assert.ok(!calls.runOpenCode.some((call) => call.model === "opencode-go/cooling"))
})

test("[US-50] a cooling default is skipped before the first attempt", async () => {
  // Given the configured default is cooling, When the rewrite runs, Then no
  // attempt uses it and the first non-cooling opencode-go slot is used instead.
  const { deps, calls } = makeRewriteDeps({
    isCooling: async (model) => model === DEFAULT,
  })

  const result = await rewriteTranscript("raw transcript", TITLE, deps)
  assert.equal(result.rewritten, true)
  assert.equal(calls.runOpenCode.length, 1)
  assert.equal(calls.runOpenCode[0].model, "opencode-go/a", "the cooling default is never attempted")
})

test("[US-50] when the default and opencode-go slots are cooling, a healthy non-opencode-go pool model is used", async () => {
  // Given the configured default and every opencode-go pool slot are cooling but
  // the pool holds a healthy non-opencode-go model, When the rewrite runs, Then
  // that healthy model is attempted and its output is used; no opencode-go model
  // is tried.
  const poolDeps = {
    resolveModels: () => ({
      slots: [
        { model: "opencode-go/cooling-1", provider: "opencode-go", index: 1, fallback: false },
        { model: "opencode-go/cooling-2", provider: "opencode-go", index: 2, fallback: false },
        { model: "other/healthy", provider: "other", index: 3, fallback: false },
      ],
    }),
    readCooldowns: async () => new Set([DEFAULT, "opencode-go/cooling-1", "opencode-go/cooling-2"]),
  }
  const { deps, calls } = makeRewriteDeps({
    readDefaultModel: async () => DEFAULT,
    isCooling: (model) => isCooling(model, poolDeps),
    fallbackModels: () => poolFallbackModels(poolDeps),
    runOpenCode: async (opts) => {
      calls.runOpenCode.push(opts)
      return { ok: true, text: "from-healthy" }
    },
  })

  const result = await rewriteTranscript("raw transcript", TITLE, deps)
  assert.equal(result.rewritten, true)
  assert.equal(result.text, "from-healthy")
  assert.equal(calls.runOpenCode.length, 1)
  assert.equal(calls.runOpenCode[0].model, "other/healthy", "the healthy non-opencode-go pool model is attempted")
  assert.ok(!calls.runOpenCode.some((call) => call.model && call.model.startsWith("opencode-go/")), "no opencode-go model is tried")
})

// ---------------------------------------------------------------------------
// Failure is inert: any failure returns the original transcript.
// ---------------------------------------------------------------------------

test("[US-50] any failure returns the original transcript", async () => {
  // Given a known workspace, When the model fails without a limit, times out, or
  // exhausts every attempt, Then the original transcript is returned unchanged.
  const plain = makeRewriteDeps({
    runOpenCode: async () => ({ ok: false, limit: false, error: "boom" }),
  })
  const a = await rewriteTranscript("raw transcript", TITLE, plain.deps)
  assert.equal(a.rewritten, false)
  assert.equal(a.text, "raw transcript")
  assert.equal(a.reason, "error")

  const timed = makeRewriteDeps({
    runOpenCode: async () => ({ ok: false, limit: false, error: "timeout after 20000ms" }),
  })
  const b = await rewriteTranscript("raw transcript", TITLE, timed.deps)
  assert.equal(b.rewritten, false)
  assert.equal(b.text, "raw transcript")
  assert.equal(b.reason, "timeout")

  const exhausted = makeRewriteDeps({
    runOpenCode: async (opts) => {
      exhausted.calls.runOpenCode.push(opts)
      return { ok: false, limit: true, error: "rate limit" }
    },
  })
  const c = await rewriteTranscript("raw transcript", TITLE, exhausted.deps)
  assert.equal(c.rewritten, false)
  assert.equal(c.text, "raw transcript")
  assert.equal(exhausted.calls.runOpenCode.length, 3) // default + two fallbacks
})

test("[US-50] an unknown or ambiguous title gets a generic rewrite without project vocabulary and is flagged as unguessed", async () => {
  // Given a title that is unknown or ambiguous, When the rewrite runs, Then the
  // generic rewrite still runs (no project vocabulary) and the rewritten text is
  // returned, but no workspace is guessed, no vocab is loaded, and no noisy
  // notification is emitted. The unresolved reason is preserved on the result.
  const unknown = makeRewriteDeps({
    loadMap: async () => ({ version: 1, workspaces: {}, ambiguous: {} }),
    syncMap: async () => ({ version: 1, workspaces: {}, ambiguous: {} }),
  })
  const a = await rewriteTranscript("raw transcript", "missing - Visual Studio Code", unknown.deps)
  assert.equal(a.rewritten, true)
  assert.equal(a.text, "cleaned text")
  assert.equal(a.reason, "unknown-workspace")
  assert.equal(a.workspace, undefined)
  assert.deepEqual(unknown.calls.loadVocab, [])
  assert.equal(unknown.calls.runOpenCode.length, 1)
  assert.equal(unknown.calls.runOpenCode[0].model, undefined)
  assert.ok(!unknown.calls.runOpenCode[0].prompt.includes("Project vocabulary"))
  assert.match(unknown.calls.runOpenCode[0].prompt, /raw transcript/)
  assert.deepEqual(unknown.calls.notify, [])
  assert.deepEqual(a.vocab, { terms: 0 })

  const ambiguousMap = {
    version: 1,
    workspaces: { a: { ...LOCAL, root: "/a" }, b: { ...LOCAL, root: "/b" } },
    ambiguous: {},
  }
  const ambiguous = makeRewriteDeps({
    loadMap: async () => ambiguousMap,
    syncMap: async () => ambiguousMap,
  })
  const b = await rewriteTranscript("raw transcript", TITLE, ambiguous.deps)
  assert.equal(b.rewritten, true)
  assert.equal(b.text, "cleaned text")
  assert.equal(b.reason, "ambiguous-workspace")
  assert.equal(b.workspace, undefined)
  assert.deepEqual(ambiguous.calls.loadVocab, [])
  assert.equal(ambiguous.calls.runOpenCode.length, 1)
  assert.ok(!ambiguous.calls.runOpenCode[0].prompt.includes("Project vocabulary"))
  assert.deepEqual(ambiguous.calls.notify, [])
  assert.deepEqual(b.vocab, { terms: 0 })
})

test("[US-50] a generic rewrite failure for an unknown or ambiguous title returns the original and keeps the reason", async () => {
  // Given an unknown/ambiguous title and a failing model, When the rewrite runs,
  // Then the original transcript is returned, the unresolved reason is preserved,
  // no workspace is guessed, and no notification is emitted.
  const unknown = makeRewriteDeps({
    loadMap: async () => ({ version: 1, workspaces: {}, ambiguous: {} }),
    syncMap: async () => ({ version: 1, workspaces: {}, ambiguous: {} }),
    runOpenCode: async (opts) => { unknown.calls.runOpenCode.push(opts); return { ok: false, limit: false, error: "boom" } },
  })
  const a = await rewriteTranscript("raw transcript", "missing - Visual Studio Code", unknown.deps)
  assert.equal(a.rewritten, false)
  assert.equal(a.text, "raw transcript")
  assert.equal(a.reason, "unknown-workspace")
  assert.equal(a.workspace, undefined)
  assert.deepEqual(unknown.calls.loadVocab, [])
  // default fails non-limit -> fallback tried; fallback fails non-limit -> stops.
  assert.deepEqual(unknown.calls.runOpenCode.map((c) => c.model), [undefined, "opencode-go/a"])
  assert.deepEqual(unknown.calls.notify, [])

  const ambiguousMap = {
    version: 1,
    workspaces: { a: { ...LOCAL, root: "/a" }, b: { ...LOCAL, root: "/b" } },
    ambiguous: {},
  }
  const ambiguous = makeRewriteDeps({
    loadMap: async () => ambiguousMap,
    syncMap: async () => ambiguousMap,
    runOpenCode: async (opts) => { ambiguous.calls.runOpenCode.push(opts); return { ok: false, limit: false, error: "timeout after 20000ms" } },
  })
  const b = await rewriteTranscript("raw transcript", TITLE, ambiguous.deps)
  assert.equal(b.rewritten, false)
  assert.equal(b.text, "raw transcript")
  assert.equal(b.reason, "ambiguous-workspace")
  assert.equal(b.workspace, undefined)
  assert.deepEqual(ambiguous.calls.loadVocab, [])
  assert.deepEqual(ambiguous.calls.runOpenCode.map((c) => c.model), [undefined, "opencode-go/a"])
  assert.deepEqual(ambiguous.calls.notify, [])
})

// ---------------------------------------------------------------------------
// Remote workspaces: local stale-while-revalidate cache, no Hex binary, and the
// transcript never crosses to the remote host.
// ---------------------------------------------------------------------------

test("[US-50] a remote workspace uses the local cache and never requires Hex", async () => {
  // Given a remote workspace with a fresh local cache, When the vocabulary is
  // loaded, Then the cached terms are served with no refresh at all. When the
  // cache is stale, Then one background refresh is kicked off and the stale
  // terms are still served immediately. The only process seam is an ssh cat of
  // vocab.md — no Hex binary is involved on the remote host.
  const freshCalls = []
  const fresh = await loadWorkspaceVocabulary(REMOTE, {
    stat: async () => ({ mtimeMs: 1_000_000 }),
    readFile: async () => "- cachedterm\n- another\n",
    now: () => 1_000_100,
    ttlMs: 600_000,
    spawnRefresh: (host, vocab) => { freshCalls.push([host, vocab]) },
  })
  assert.equal(fresh.source, "remote-cache")
  assert.deepEqual(fresh.terms, ["cachedterm", "another"])
  assert.equal(freshCalls.length, 0, "a fresh cache needs no refresh")

  const staleCalls = []
  const stale = await loadWorkspaceVocabulary(REMOTE, {
    stat: async () => ({ mtimeMs: 1_000_000 }),
    readFile: async () => "- stale\n",
    now: () => 2_000_000,
    ttlMs: 600_000,
    spawnRefresh: (host, vocab) => { staleCalls.push([host, vocab]) },
  })
  assert.equal(stale.source, "remote-cache")
  assert.deepEqual(stale.terms, ["stale"], "stale terms are served without blocking")
  assert.deepEqual(staleCalls, [[REMOTE.host, REMOTE.vocab]], "refresh is an ssh cat of vocab.md, not a Hex call")
})

test("[US-50] the transcript never crosses to a remote host", async () => {
  // Given a remote workspace, When a rewrite runs, Then the model runs locally
  // against the local scratch dir with the transcript on stdin, and the only
  // remote seam (the cache refresh) receives just the host and vocab path —
  // never the transcript.
  const refreshCalls = []
  const { deps, calls } = makeRewriteDeps({
    loadMap: async () => ({ version: 1, workspaces: { "ssh:devbox:proj [SSH: devbox]": REMOTE }, ambiguous: {} }),
    loadVocab: (entry) => loadWorkspaceVocabulary(entry, {
      stat: async () => ({ mtimeMs: 1_000_000 }),
      readFile: async () => "- Kubernetes\n",
      now: () => 2_000_000,
      ttlMs: 600_000,
      spawnRefresh: (host, vocab) => { refreshCalls.push([host, vocab]) },
    }),
  })

  const result = await rewriteTranscript("secret transcript", "proj [SSH: devbox] - Visual Studio Code", deps)
  assert.equal(result.rewritten, true)
  assert.equal(calls.runOpenCode.length, 1)
  assert.equal(calls.runOpenCode[0].dir, SCRATCH, "the model runs in a local scratch dir")
  assert.ok(calls.runOpenCode[0].prompt.includes("secret transcript"))
  assert.ok(calls.runOpenCode[0].prompt.includes("Kubernetes"))
  assert.equal(refreshCalls.length, 1)
  for (const [host, vocab] of refreshCalls) {
    assert.ok(!host.includes("secret transcript"))
    assert.ok(!vocab.includes("secret transcript"))
  }
})
