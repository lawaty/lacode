import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { test } from "node:test"

const REPO = resolve(import.meta.dirname, "..")
const BIN = join(REPO, "bin", "lacode")

function run(args, opts = {}) {
  const res = spawnSync(process.execPath, [BIN, ...args], {
    encoding: "utf8",
    env: { ...process.env, ...opts.env },
    input: opts.input ?? "",
  })
  return res
}

function makeEnv() {
  const root = mkdtempSync(join(tmpdir(), "lacode-rewrite-log-cli-"))
  const stateHome = join(root, "state")
  const configHome = join(root, "config")
  const logDir = join(stateHome, "lacode", "rewrite-logs")
  const configDir = join(configHome, "lacode")
  mkdirSync(logDir, { recursive: true })
  mkdirSync(configDir, { recursive: true })
  const map = {
    version: 1,
    workspaces: {
      "local::lacode": {
        transport: "local",
        root: "/work/lacode",
        vocab: "/work/lacode/.opencode/context/vocab.md",
        title: "lacode",
        source: "manual",
      },
    },
    ambiguous: {},
  }
  writeFileSync(join(configDir, "workspaces.json"), JSON.stringify(map))
  const entry = {
    ts: "2026-12-06T10:00:00.000Z",
    title: "lacode",
    workspace: {
      key: "local::lacode",
      transport: "local",
      root: "/work/lacode",
      vocab: "/work/lacode/.opencode/context/vocab.md",
      title: "lacode",
    },
    vocab: { terms: 3, source: "manual", path: "/work/lacode/.opencode/context/vocab.md", stale: false },
    attempts: [{ model: "gpt-4", ok: true, limit: false, ms: 12 }],
    outcome: "rewritten",
    durationMs: 12,
    transcriptChars: 5,
    outputChars: 5,
    rewritten: true,
    content: { transcript: "hello", output: "hello" },
  }
  writeFileSync(join(logDir, "local__lacode.jsonl"), JSON.stringify(entry) + "\n")
  return { root, env: { XDG_STATE_HOME: stateHome, XDG_CONFIG_HOME: configHome } }
}

test("rewrite-log path prints the log directory", () => {
  const { root, env } = makeEnv()
  try {
    const res = run(["rewrite-log", "path"], { env })
    assert.equal(res.status, 0)
    assert.match(res.stdout.trim(), /rewrite-logs$/)
    assert.ok(res.stdout.includes(env.XDG_STATE_HOME))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("rewrite-log list --json summarizes workspace logs", () => {
  const { root, env } = makeEnv()
  try {
    const res = run(["rewrite-log", "list", "--json"], { env })
    assert.equal(res.status, 0)
    const data = JSON.parse(res.stdout)
    assert.ok(data && Array.isArray(data.workspaces))
    assert.equal(data.workspaces.length, 1)
    assert.equal(data.workspaces[0].key, "local__lacode")
    assert.equal(data.workspaces[0].transport, "local")
    assert.equal(data.workspaces[0].lastOutcome, "rewritten")
    assert.equal(data.workspaces[0].runs, 1)
    assert.equal(data.workspaces[0].rewritten, 1)
    assert.equal(data.workspaces[0].errors, 0)
    assert.equal(data.workspaces[0].vocabTerms, 3)
    assert.equal(data.unresolved, null)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("rewrite-log tail resolves title and omits content by default", () => {
  const { root, env } = makeEnv()
  try {
    const res = run(["rewrite-log", "tail", "lacode", "--json"], { env })
    assert.equal(res.status, 0)
    const data = JSON.parse(res.stdout)
    assert.equal(data.length, 1)
    assert.equal(data[0].outcome, "rewritten")
    assert.equal(data[0].content, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("rewrite-log tail --content includes stored content", () => {
  const { root, env } = makeEnv()
  try {
    const res = run(["rewrite-log", "tail", "lacode", "--json", "--content"], { env })
    assert.equal(res.status, 0)
    const data = JSON.parse(res.stdout)
    assert.equal(data.length, 1)
    assert.deepEqual(data[0].content, { transcript: "hello", output: "hello" })
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("rewrite-log tail supports --lines and raw key", () => {
  const { root, env } = makeEnv()
  try {
    const res = run(["rewrite-log", "tail", "local__lacode", "--json", "--lines", "1"], { env })
    assert.equal(res.status, 0)
    const data = JSON.parse(res.stdout)
    assert.equal(data.length, 1)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("vocab-rewrite appends a rewrite log entry without changing stdout", () => {
  const { root, env } = makeEnv()
  try {
    // Unknown title resolves to no workspace; rewrite may still run generically.
    // Logging must happen and stdout must remain transcript-only.
    const res = run(["vocab-rewrite", "--title", "unknown-title"], {
      env: { ...env, LACODE_REWRITE_LOG: "content" },
      input: "hello",
    })
    assert.equal(res.status, 0)
    // stdout carries only the transcript (original or rewritten); no JSON/log noise.
    assert.ok(typeof res.stdout === "string" && res.stdout.length > 0)
    assert.equal(res.stdout.includes("\n{"), false)

    const list = run(["rewrite-log", "list", "--json"], { env })
    assert.equal(list.status, 0)
    const data = JSON.parse(list.stdout)
    const summaries = Array.isArray(data) ? data : data.workspaces
    const local = summaries.find((x) => x.key === "local__lacode")
    assert.ok(local)
    assert.equal(local.runs, 1) // unchanged fixture

    const tail = run(["rewrite-log", "tail", "_unresolved", "--json", "--content", "--lines", "1"], { env })
    assert.equal(tail.status, 0)
    const entries = JSON.parse(tail.stdout)
    assert.equal(entries.length, 1)
    assert.equal(entries[0].transcriptChars, 5)
    // Unknown title means unresolved workspace; generic rewrite may still succeed.
    assert.equal(["rewritten", "unknown-workspace", "no-model", "timeout", "error"].includes(entries[0].outcome), true)
    if (entries[0].outcome !== "rewritten") assert.equal(entries[0].rewritten, false)
    assert.ok(entries[0].content)
    assert.equal(entries[0].content.transcript, "hello")
    assert.equal(typeof entries[0].content.output, "string")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("vocab-rewrite log entry carries reason and context and lands in _unresolved", () => {
  const { root, env } = makeEnv()
  try {
    const context = {
      application: "Code",
      browserHost: "github.com",
      browserUrl: "https://github.com/example/repo",
      source: "hex",
    }
    const res = run(["vocab-rewrite", "--title", "missing-workspace", "--context", JSON.stringify(context)], {
      env,
      input: "hello",
    })
    assert.equal(res.status, 0)
    // Output/exit must not change: stdout is transcript-only (may be rewritten generically).
    assert.ok(typeof res.stdout === "string" && res.stdout.length > 0)
    assert.equal(res.stdout.includes("\n{"), false)

    const tail = run(["rewrite-log", "tail", "_unresolved", "--json", "--lines", "5"], { env })
    assert.equal(tail.status, 0)
    const entries = JSON.parse(tail.stdout)
    assert.ok(entries.length >= 1)
    const entry = entries.find((e) => e.title === "missing-workspace")
    assert.ok(entry, "expected unresolved entry for missing-workspace")
    // Unresolved title lands in _unresolved (no workspace); reason is preserved even if rewritten.
    assert.equal(entry.workspace, undefined)
    assert.equal(entry.reason, "unknown-workspace")
    assert.deepEqual(entry.context, context)
    // Generic rewrite may succeed for unknown workspace; outcome may be rewritten but reason stays.
    assert.equal(["rewritten", "unknown-workspace", "no-model", "timeout", "error"].includes(entry.outcome), true)
    if (entry.outcome === "rewritten") {
      assert.equal(entry.rewritten, true)
    } else {
      assert.equal(entry.rewritten, false)
    }

    const list = run(["rewrite-log", "list", "--json"], { env })
    assert.equal(list.status, 0)
    const data = JSON.parse(list.stdout)
    assert.ok(data.unresolved)
    assert.equal(data.unresolved.lastReason, "unknown-workspace")
    assert.equal(data.unresolved.reasonCounts["unknown-workspace"] >= 1, true)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
