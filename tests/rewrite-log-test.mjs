import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import assert from "node:assert"

const TEST_ROOT = mkdtempSync(join(tmpdir(), "rewrite-log-test-"))
const TEST_STATE_HOME = join(TEST_ROOT, "state")
const TEST_CONFIG_HOME = join(TEST_ROOT, "config")
const TEST_LOG_DIR = join(TEST_STATE_HOME, "lacode", "rewrite-logs")
const TEST_CONFIG_DIR = join(TEST_CONFIG_HOME, "lacode")
const TEST_CONFIG = join(TEST_CONFIG_DIR, "workspaces.json")

// Isolate XDG dirs before any rewrite-log call (library reads process.env at call time).
process.env.XDG_STATE_HOME = TEST_STATE_HOME
process.env.XDG_CONFIG_HOME = TEST_CONFIG_HOME

const { appendRewriteLog, listRewriteLogs, tailRewriteLog, rewriteLogPath, workspaceLogKey } = await import("../src/lib/rewrite-log.ts")

// Test workspace map for title resolution
const testMap = {
  version: 1,
  workspaces: {
    "local::lacode": {
      transport: "local",
      host: undefined,
      root: "/home/user/lacode",
      vocab: "/home/user/lacode/.opencode/context/vocab.md",
      title: "lacode",
      source: "manual",
    },
    "ssh::remote.example.com:myproject": {
      transport: "ssh",
      host: "remote.example.com",
      root: "/home/user/myproject",
      vocab: "/home/user/myproject/.opencode/context/vocab.md",
      title: "myproject",
      source: "manual",
    },
  },
  ambiguous: {},
}

function cleanupTestFiles() {
  rmSync(TEST_LOG_DIR, { recursive: true, force: true })
  rmSync(TEST_CONFIG_DIR, { recursive: true, force: true })
  mkdirSync(TEST_LOG_DIR, { recursive: true })
  mkdirSync(TEST_CONFIG_DIR, { recursive: true })
  writeFileSync(TEST_CONFIG, JSON.stringify(testMap))
}

cleanupTestFiles()

// Test 1: workspaceLogKey sanitization
console.log("Test 1: workspaceLogKey sanitization")
const key1 = workspaceLogKey({ transport: "local", host: undefined, title: "lacode" })
assert.strictEqual(key1, "local__lacode", "Local workspace key should be sanitized")
const key2 = workspaceLogKey({ transport: "ssh", host: "remote.example.com", title: "myproject" })
assert.strictEqual(key2, "ssh__myproject__remote.example.com", "SSH workspace key should include host")
const key3 = workspaceLogKey({ transport: "local", host: undefined, title: "test\0file" })
assert.strictEqual(key3, "local__test_file", "Control characters should be replaced")
console.log("✓ Test 1 passed\n")

// Test 2: appendRewriteLog for local workspace
console.log("Test 2: appendRewriteLog for local workspace")
const entry1 = {
  ts: new Date().toISOString(),
  title: "lacode",
  workspace: {
    key: "local__lacode",
    transport: "local",
    host: undefined,
    root: "/home/user/lacode",
    vocab: "/home/user/lacode/.opencode/context/vocab.md",
    title: "lacode",
  },
  vocab: {
    terms: 42,
    source: "manual",
    path: "/home/user/lacode/.opencode/context/vocab.md",
    stale: false,
  },
  attempts: [
    { model: "gpt-4", ok: true, limit: false, ms: 1200 },
    { model: "claude-3", ok: false, limit: true, ms: 800, error: "rate limit" },
  ],
  outcome: "rewritten",
  error: undefined,
  durationMs: 2000,
  transcriptChars: 1000,
  outputChars: 500,
  rewritten: true,
  content: undefined,
}
appendRewriteLog(entry1)
console.log("Directory contents:", readdirSync(rewriteLogPath()))
assert.ok(existsSync(join(rewriteLogPath(), "local__lacode.jsonl")), "Local workspace log file should exist")
console.log("✓ Test 2 passed\n")

// Test 3: appendRewriteLog for SSH workspace
console.log("Test 3: appendRewriteLog for SSH workspace")
const entry2 = {
  ts: new Date().toISOString(),
  title: "myproject",
  workspace: {
    key: "ssh__myproject__remote.example.com",
    transport: "ssh",
    host: "remote.example.com",
    root: "/home/user/myproject",
    vocab: "/home/user/myproject/.opencode/context/vocab.md",
    title: "myproject",
  },
  vocab: {
    terms: 15,
    source: "open",
    path: "/home/user/myproject/.opencode/context/vocab.md",
    stale: false,
  },
  attempts: [
    { model: "gpt-4", ok: true, limit: false, ms: 1500 },
  ],
  outcome: "error",
  error: "timeout",
  durationMs: 3000,
  transcriptChars: 800,
  outputChars: 200,
  rewritten: false,
  context: {
    application: "Code",
    browserHost: "github.com",
    browserUrl: "https://github.com/example/repo",
    source: "hex",
  },
  reason: "timeout",
  content: {
    transcript: "Test transcript",
    output: "Test output",
  },
}
appendRewriteLog(entry2)
console.log("Directory contents:", readdirSync(rewriteLogPath()))
assert.ok(existsSync(join(rewriteLogPath(), "ssh__myproject__remote.example.com.jsonl")), "SSH workspace log file should exist")
console.log("✓ Test 3 passed\n")

// Test 4: appendRewriteLog for unresolved title
console.log("Test 4: appendRewriteLog for unresolved title")
const entry3 = {
  ts: new Date().toISOString(),
  title: "unknown-workspace",
  workspace: undefined,
  attempts: [
    { model: "gpt-4", ok: false, limit: false, ms: 500, error: "no model available" },
  ],
  outcome: "unknown-workspace",
  error: undefined,
  durationMs: 500,
  transcriptChars: 100,
  outputChars: 0,
  rewritten: false,
  reason: "unknown-workspace",
  context: { application: "Code", source: "hex" },
  content: undefined,
}
appendRewriteLog(entry3)
console.log("Directory contents:", readdirSync(rewriteLogPath()))
assert.ok(existsSync(join(rewriteLogPath(), "_unresolved.jsonl")), "Unresolved log file should exist")
console.log("✓ Test 4 passed\n")

// Test 5: appendRewriteLog never throws on bad entry
console.log("Test 5: appendRewriteLog never throws on bad entry")
try {
  appendRewriteLog({})
  console.log("✓ Test 5 passed - no throw on empty entry\n")
} catch (e) {
  console.error("✗ Test 5 failed - threw on empty entry:", e)
  process.exit(1)
}

// Test 6: listRewriteLogs returns correct counts
console.log("Test 6: listRewriteLogs returns correct counts")
const summaries = listRewriteLogs()
console.log("Summaries:", summaries)
assert.ok(Array.isArray(summaries), "listRewriteLogs should return an array")
assert.ok(summaries.length >= 2, "Should have at least 2 workspace summaries")
const localSummary = summaries.find((s) => s.key === "local__lacode")
assert.ok(localSummary, "Should have local workspace summary")
assert.strictEqual(localSummary.runs, 1, "Local workspace should have 1 run")
assert.strictEqual(localSummary.rewritten, 1, "Local workspace should have 1 rewritten")
assert.strictEqual(localSummary.errors, 0, "Local workspace should have 0 errors")
assert.strictEqual(localSummary.vocabTerms, 42, "Local workspace should have 42 vocab terms")
const sshSummary = summaries.find((s) => s.key === "ssh__myproject__remote.example.com")
assert.ok(sshSummary, "Should have SSH workspace summary")
assert.strictEqual(sshSummary.runs, 1, "SSH workspace should have 1 run")
assert.strictEqual(sshSummary.rewritten, 0, "SSH workspace should have 0 rewritten")
assert.strictEqual(sshSummary.errors, 1, "SSH workspace should have 1 error")
assert.strictEqual(sshSummary.vocabTerms, 15, "SSH workspace should have 15 vocab terms")
assert.strictEqual(sshSummary.lastReason, "timeout", "SSH workspace should surface last reason")
assert.deepEqual(sshSummary.reasonCounts, { timeout: 1 }, "SSH workspace should count reasons")
console.log("✓ Test 6 passed\n")

// Test 7: tailRewriteLog by key returns last N entries
console.log("Test 7: tailRewriteLog by key returns last N entries")
const tailLocal = tailRewriteLog("local__lacode", { lines: 10 })
assert.ok(Array.isArray(tailLocal), "tailRewriteLog should return an array")
assert.strictEqual(tailLocal.length, 1, "Should return 1 entry")
assert.strictEqual(tailLocal[0].outcome, "rewritten", "Entry outcome should be rewritten")
assert.strictEqual(tailLocal[0].vocab?.terms, 42, "Entry vocab terms should match")
const tailSSH = tailRewriteLog("ssh__myproject__remote.example.com", { lines: 10, includeContent: true })
assert.ok(Array.isArray(tailSSH), "tailRewriteLog should return an array")
assert.strictEqual(tailSSH.length, 1, "Should return 1 entry")
assert.strictEqual(tailSSH[0].outcome, "error", "Entry outcome should be error")
assert.strictEqual(tailSSH[0].error, "timeout", "Entry error should be timeout")
assert.strictEqual(tailSSH[0].reason, "timeout", "Entry reason should be preserved")
assert.deepEqual(tailSSH[0].context, {
  application: "Code",
  browserHost: "github.com",
  browserUrl: "https://github.com/example/repo",
  source: "hex",
}, "Entry context should be preserved")
assert.ok(tailSSH[0].content, "Entry should have content")
assert.strictEqual(tailSSH[0].content?.transcript, "Test transcript", "Content transcript should match")
assert.strictEqual(tailSSH[0].content?.output, "Test output", "Content output should match")
console.log("✓ Test 7 passed\n")

// Test 8: tailRewriteLog by title resolves via workspace map
console.log("Test 8: tailRewriteLog by title resolves via workspace map")
const tailByTitle = tailRewriteLog("myproject", { lines: 10 })
assert.ok(Array.isArray(tailByTitle), "tailRewriteLog should return an array")
assert.strictEqual(tailByTitle.length, 1, "Should return 1 entry")
assert.strictEqual(tailByTitle[0].outcome, "error", "Entry outcome should be error")
console.log("✓ Test 8 passed\n")

// Test 9: tailRewriteLog by unresolved title
console.log("Test 9: tailRewriteLog by unresolved title")
const tailUnresolved = tailRewriteLog("_unresolved", { lines: 10 })
assert.ok(Array.isArray(tailUnresolved), "tailRewriteLog should return an array")
assert.ok(tailUnresolved.length >= 1, "Should return at least 1 entry")
const unresolved = tailUnresolved.find((e) => e.outcome === "unknown-workspace")
assert.ok(unresolved, "Should include the unknown-workspace entry")
assert.strictEqual(unresolved.reason, "unknown-workspace", "Unresolved entry should carry reason")
assert.deepEqual(unresolved.context, { application: "Code", source: "hex" }, "Unresolved entry should carry context")
console.log("✓ Test 9 passed\n")

// Test 10: tailRewriteLog with includeContent=false by default
console.log("Test 10: tailRewriteLog with includeContent=false by default")
const tailNoContent = tailRewriteLog("ssh__myproject__remote.example.com", { lines: 10 })
assert.ok(Array.isArray(tailNoContent), "tailRewriteLog should return an array")
assert.strictEqual(tailNoContent.length, 1, "Should return 1 entry")
assert.ok(tailNoContent[0].content === undefined, "Content should be omitted when not requested")
console.log("✓ Test 10 passed\n")

// Test 11: tailRewriteLog with includeContent=true
console.log("Test 11: tailRewriteLog with includeContent=true")
const tailWithContent = tailRewriteLog("ssh__myproject__remote.example.com", { lines: 10, includeContent: true })
assert.ok(Array.isArray(tailWithContent), "tailRewriteLog should return an array")
assert.strictEqual(tailWithContent.length, 1, "Should return 1 entry")
assert.ok(tailWithContent[0].content !== undefined, "Content should be present when requested")
assert.strictEqual(tailWithContent[0].content?.transcript, "Test transcript", "Content transcript should match")
assert.strictEqual(tailWithContent[0].content?.output, "Test output", "Content output should match")
console.log("✓ Test 11 passed\n")

// Test 12: tailRewriteLog with lines=0 returns empty array
console.log("Test 12: tailRewriteLog with lines=0 returns empty array")
const tailEmpty = tailRewriteLog("local__lacode", { lines: 0 })
assert.ok(Array.isArray(tailEmpty), "tailRewriteLog should return an array")
assert.strictEqual(tailEmpty.length, 0, "Should return empty array for lines=0")
console.log("✓ Test 12 passed\n")

// Test 13: malformed lines are ignored
console.log("Test 13: malformed lines are ignored")
const malformedPath = join(TEST_LOG_DIR, "malformed.jsonl")
writeFileSync(malformedPath, "invalid json\n{ \"ok\": true }\n{ \"ts\": \n")
const tailMalformed = tailRewriteLog("malformed", { lines: 10 })
assert.ok(Array.isArray(tailMalformed), "tailRewriteLog should return an array")
assert.strictEqual(tailMalformed.length, 1, "Should skip malformed lines and return only valid ones")
assert.strictEqual(tailMalformed[0].ok, true, "Should parse the second line")
console.log("✓ Test 13 passed\n")

// Test 14: listRewriteLogs handles missing directory
console.log("Test 14: listRewriteLogs handles missing directory")
rmSync(TEST_LOG_DIR, { recursive: true, force: true })
const emptySummaries = listRewriteLogs()
assert.ok(Array.isArray(emptySummaries), "listRewriteLogs should return an array")
assert.strictEqual(emptySummaries.length, 0, "Should return empty array when directory doesn't exist")
console.log("✓ Test 14 passed\n")

// Restore state for remaining tests (Test 16 expects 1 existing local entry).
cleanupTestFiles()
appendRewriteLog(entry1)
appendRewriteLog(entry2)

// Test 15: rewriteLogPath returns correct directory
console.log("Test 15: rewriteLogPath returns correct directory")
const path = rewriteLogPath()
assert.ok(path.includes("rewrite-logs"), "Path should contain rewrite-logs")
assert.ok(path.includes("lacode"), "Path should contain lacode")
console.log("✓ Test 15 passed\n")

// Test 16: multiple entries per workspace
console.log("Test 16: multiple entries per workspace")
const entry4 = {
  ts: new Date().toISOString(),
  title: "lacode",
  workspace: {
    key: "local__lacode",
    transport: "local",
    host: undefined,
    root: "/home/user/lacode",
    vocab: "/home/user/lacode/.opencode/context/vocab.md",
    title: "lacode",
  },
  vocab: {
    terms: 50,
    source: "manual",
    path: "/home/user/lacode/.opencode/context/vocab.md",
    stale: false,
  },
  attempts: [
    { model: "gpt-4", ok: true, limit: false, ms: 1000 },
  ],
  outcome: "rewritten",
  error: undefined,
  durationMs: 1500,
  transcriptChars: 600,
  outputChars: 300,
  rewritten: true,
  content: undefined,
}
appendRewriteLog(entry4)
const tailMultiple = tailRewriteLog("local__lacode", { lines: 10 })
assert.ok(Array.isArray(tailMultiple), "tailRewriteLog should return an array")
assert.strictEqual(tailMultiple.length, 2, "Should return 2 entries")
assert.strictEqual(tailMultiple[0].vocab?.terms, 50, "Second entry should have 50 vocab terms")
assert.strictEqual(tailMultiple[1].vocab?.terms, 42, "First entry should have 42 vocab terms")
const summariesMultiple = listRewriteLogs()
const localSummaryMultiple = summariesMultiple.find((s) => s.key === "local__lacode")
assert.ok(localSummaryMultiple, "Should have local workspace summary")
assert.strictEqual(localSummaryMultiple.runs, 2, "Local workspace should have 2 runs")
assert.strictEqual(localSummaryMultiple.rewritten, 2, "Local workspace should have 2 rewritten")
console.log("✓ Test 16 passed\n")

// Test 17: tailRewriteLog with includeContent=true for entries without content
console.log("Test 17: tailRewriteLog with includeContent=true for entries without content")
const tailNoContentEntry = tailRewriteLog("local__lacode", { lines: 10, includeContent: true })
assert.ok(Array.isArray(tailNoContentEntry), "tailRewriteLog should return an array")
assert.strictEqual(tailNoContentEntry.length, 2, "Should return 2 entries")
assert.ok(tailNoContentEntry[0].content === undefined, "Entry without content should have undefined content")
assert.ok(tailNoContentEntry[1].content === undefined, "Entry without content should have undefined content")
console.log("✓ Test 17 passed\n")

// Test 18: tailRewriteLog with includeContent=true for entries with content
console.log("Test 18: tailRewriteLog with includeContent=true for entries with content")
const tailWithContentEntry = tailRewriteLog("ssh__myproject__remote.example.com", { lines: 10, includeContent: true })
assert.ok(Array.isArray(tailWithContentEntry), "tailRewriteLog should return an array")
assert.strictEqual(tailWithContentEntry.length, 1, "Should return 1 entry")
assert.ok(tailWithContentEntry[0].content !== undefined, "Entry with content should have content")
console.log("✓ Test 18 passed\n")

// Cleanup after tests
rmSync(TEST_ROOT, { recursive: true, force: true })

console.log("\n✓ All tests passed!")
