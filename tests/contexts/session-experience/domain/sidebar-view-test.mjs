import { test } from "node:test"
import assert from "node:assert/strict"

import {
  accordionTitle,
  capSidebarRows,
  contextUsage,
  diffRows,
  formatContextRows,
  formatMcpHeader,
  isPrimaryReviewSession,
  lspRows,
  mcpRows,
  mcpSummary,
  reviewStepRows,
  todoHasOpen,
  todoRows,
  todoStatusMark,
} from "../../../../src/contexts/session-experience/domain/sidebar-view.ts"

test("contextUsage picks last qualifying assistant message and computes totals", () => {
  const messages = [
    { role: "user", tokens: { output: 50 } },
    {
      role: "assistant",
      providerID: "p1",
      modelID: "m1",
      tokens: { input: 100, output: 20, reasoning: 5, cache: { read: 10, write: 2 } },
    },
    { role: "assistant", providerID: "p1", modelID: "m1", tokens: { input: 1, output: 0 } },
    {
      role: "assistant",
      providerID: "p2",
      modelID: "m2",
      tokens: { input: 200, output: 50, reasoning: 0, cache: { read: 0, write: 0 } },
    },
  ]
  const providers = [
    { id: "p2", models: { m2: { limit: { context: 1000 } } } },
    { id: "p1", models: { m1: { limit: { context: 200 } } } },
  ]
  const usage = contextUsage(messages, { cost: 1.2345 }, providers)
  assert.deepEqual(usage, { tokens: 250, percent: 25, cost: 1.2345 })
})

test("contextUsage tolerates missing numbers and missing cache/model limit", () => {
  const messages = [
    { role: "assistant", providerID: "p1", modelID: "m1", tokens: { output: 1, input: undefined } },
  ]
  assert.deepEqual(contextUsage(messages, {}, [{ id: "p1", models: { m1: {} } }]), {
    tokens: 1,
    percent: null,
    cost: 0,
  })
  assert.deepEqual(contextUsage(messages, { cost: "nope" }, null), { tokens: 1, percent: null, cost: 0 })
  assert.deepEqual(contextUsage(messages, { cost: Infinity }, []), { tokens: 1, percent: null, cost: 0 })
})

test("contextUsage returns zero state when no qualifying assistant message", () => {
  assert.deepEqual(contextUsage([], { cost: 9 }, []), { tokens: 0, percent: null, cost: 9 })
  assert.deepEqual(contextUsage([{ role: "assistant", tokens: { output: 0 } }], {}, []), {
    tokens: 0,
    percent: null,
    cost: 0,
  })
  assert.deepEqual(contextUsage(null, undefined, undefined), { tokens: 0, percent: null, cost: 0 })
  assert.deepEqual(contextUsage("bad", "bad", "bad"), { tokens: 0, percent: null, cost: 0 })
})

test("contextUsage ignores non-positive/invalid context limits and malformed providers", () => {
  const msg = { role: "assistant", providerID: "p", modelID: "m", tokens: { input: 10, output: 1 } }
  assert.equal(contextUsage([msg], {}, [{ id: "p", models: { m: { limit: { context: 0 } } } }]).percent, null)
  assert.equal(contextUsage([msg], {}, [{ id: "p", models: { m: { limit: { context: -5 } } } }]).percent, null)
  assert.equal(contextUsage([msg], {}, [{ id: "p", models: { m: { limit: { context: "100" } } } }]).percent, null)
  assert.equal(contextUsage([msg], {}, [{ id: "other", models: { m: { limit: { context: 100 } } } }]).percent, null)
  assert.equal(contextUsage([msg], {}, [null, "x", { id: "p", models: null }]).percent, null)
})

test("formatContextRows formats tokens, percent default, and USD cost", () => {
  assert.deepEqual(formatContextRows({ tokens: 12345, percent: 67, cost: 1.2 }), [
    "12,345 tokens",
    "67% used",
    "$1.20 spent",
  ])
  assert.deepEqual(formatContextRows({ tokens: 0, percent: null, cost: 0 }), [
    "0 tokens",
    "0% used",
    "$0.00 spent",
  ])
})

test("mcpSummary counts active and error statuses", () => {
  assert.deepEqual(mcpSummary([
    { name: "a", status: "connected" },
    { name: "b", status: "failed" },
    { name: "c", status: "needs_auth" },
    { name: "d", status: "needs_client_registration" },
    { name: "e", status: "disabled" },
    { name: "f", status: "whatever" },
    null,
    "bad",
  ]), { active: 1, errors: 3 })
  assert.deepEqual(mcpSummary(null), { active: 0, errors: 0 })
  assert.deepEqual(mcpSummary({}), { active: 0, errors: 0 })
})

test("formatMcpHeader formats active/error counts", () => {
  assert.equal(formatMcpHeader({ active: 0, errors: 0 }), "MCP")
  assert.equal(formatMcpHeader({ active: 2, errors: 0 }), "MCP (2 active)")
  assert.equal(formatMcpHeader({ active: 1, errors: 1 }), "MCP (1 active, 1 error)")
  assert.equal(formatMcpHeader({ active: 3, errors: 2 }), "MCP (3 active, 2 errors)")
  assert.equal(formatMcpHeader({ active: 0, errors: 2 }), "MCP (0 active, 2 errors)")
})

test("mcpRows formats statuses and tolerates malformed entries", () => {
  const rows = mcpRows([
    { name: "alpha", status: "connected" },
    { name: "beta", status: "failed", error: "boom" },
    { name: "gamma", status: "failed", error: "" },
    { name: "delta", status: "disabled" },
    { name: "eps", status: "needs_auth" },
    { name: "zeta", status: "needs_client_registration" },
    { name: "eta", status: "mystery" },
    { name: "theta" },
    { status: "connected" },
    null,
    42,
  ])
  assert.deepEqual(rows, [
    "• alpha Connected",
    "• beta error: boom",
    "• gamma error",
    "• delta Disabled",
    "• eps Needs auth",
    "• zeta Needs client ID",
    "• eta mystery",
    "• theta unknown",
  ])
  assert.deepEqual(mcpRows(undefined), [])
})

test("lspRows shows disabled/empty messages and formats items", () => {
  assert.deepEqual(lspRows([], false), ["LSPs are disabled"])
  assert.deepEqual(lspRows([], true), ["LSPs will activate as files are read"])
  assert.deepEqual(lspRows(null, false), ["LSPs are disabled"])
  assert.deepEqual(lspRows("nope", true), ["LSPs will activate as files are read"])
  assert.deepEqual(lspRows([{ nope: true }, null], true), ["LSPs will activate as files are read"])
  assert.deepEqual(lspRows([
    { id: "ts", root: "/repo", status: "connected" },
    { id: "rust", root: "", status: "error" },
    { id: "go", status: "starting" },
    { id: "py", root: "/p", status: "connected", extra: true },
    { id: 123, root: "/bad" },
  ], true), [
    "● ts /repo",
    "○ rust",
    "○ go",
    "● py /p",
  ])
})

test("todoStatusMark maps known and unknown statuses", () => {
  assert.equal(todoStatusMark("completed"), "[x]")
  assert.equal(todoStatusMark("in_progress"), "[~]")
  assert.equal(todoStatusMark("cancelled"), "[-]")
  assert.equal(todoStatusMark("canceled"), "[-]")
  assert.equal(todoStatusMark("pending"), "[ ]")
  assert.equal(todoStatusMark("weird"), "[?]")
  assert.equal(todoStatusMark(undefined), "[?]")
  assert.equal(todoStatusMark(null), "[?]")
})

test("todoRows formats valid items and skips malformed ones", () => {
  assert.deepEqual(todoRows([
    { content: "Do thing", status: "pending" },
    { content: "Doing", status: "in_progress" },
    { content: "Done", status: "completed" },
    { content: "Nope", status: "cancelled" },
    { content: 123, status: "pending" },
    { status: "pending" },
    null,
    "x",
  ]), [
    "[ ] Do thing",
    "[~] Doing",
    "[x] Done",
    "[-] Nope",
  ])
  assert.deepEqual(todoRows(undefined), [])
})

test("todoHasOpen matches built-in visibility rule", () => {
  assert.equal(todoHasOpen([]), false)
  assert.equal(todoHasOpen(null), false)
  assert.equal(todoHasOpen([{ status: "completed", content: "x" }]), false)
  assert.equal(todoHasOpen([{ status: "completed", content: "x" }, { status: "pending", content: "y" }]), true)
  assert.equal(todoHasOpen([{ status: "in_progress", content: "x" }]), true)
  assert.equal(todoHasOpen([{ status: "cancelled", content: "x" }]), true)
  assert.equal(todoHasOpen([{ status: "pending" }]), false) // no valid content
  assert.equal(todoHasOpen([null, "bad", { content: 1 }]), false)
})

test("reviewStepRows includes all valid todos including completed", () => {
  assert.deepEqual(reviewStepRows([
    { content: "A", status: "completed" },
    { content: "B", status: "pending" },
    { content: "C", status: "in_progress" },
  ]), ["[x] A", "[ ] B", "[~] C"])
  assert.deepEqual(reviewStepRows({}), [])
})

test("diffRows formats file/additions/deletions and tolerates malformed entries", () => {
  assert.deepEqual(diffRows([
    { file: "src/a.ts", additions: 2, deletions: 1 },
    { file: "src/b.ts", additions: 0, deletions: 3 },
    { file: "src/c.ts", additions: 4, deletions: 0 },
    { file: "src/d.ts", additions: 0, deletions: 0 },
    { file: "src/e.ts" },
    { file: "src/f.ts", additions: -1, deletions: -2 },
    { file: "src/g.ts", additions: 1.5, deletions: "x" },
    { additions: 1, deletions: 1 },
    null,
  ]), [
    "src/a.ts +2 -1",
    "src/b.ts -3",
    "src/c.ts +4",
    "src/d.ts",
    "src/e.ts",
    "src/f.ts",
    "src/g.ts +1.5",
  ])
  assert.deepEqual(diffRows(undefined), [])
})

test("isPrimaryReviewSession rejects subagents and detects review agent", () => {
  assert.equal(isPrimaryReviewSession({ parentID: "p1", agent: "review" }, []), false)
  assert.equal(isPrimaryReviewSession({ parentID: "p1" }, [{ agent: "review" }]), false)
  assert.equal(isPrimaryReviewSession({ agent: "review" }, []), true)
  assert.equal(isPrimaryReviewSession({ agent: "build" }, []), false)
})

test("isPrimaryReviewSession scans messages newest-to-oldest for agent/mode markers", () => {
  const messages = [
    { agent: "review" },
    { agent: "build" },
  ]
  assert.equal(isPrimaryReviewSession({ agent: "build" }, messages), false) // newest is build

  const messages2 = [
    { mode: "build" },
    { info: { agent: "review" } },
  ]
  assert.equal(isPrimaryReviewSession({ agent: "build" }, messages2), true)

  const messages3 = [
    { info: { mode: "review" } },
    { info: { mode: "" } }, // empty string ignored
  ]
  assert.equal(isPrimaryReviewSession({}, messages3), true)
})

test("isPrimaryReviewSession returns false when no marker found or malformed", () => {
  assert.equal(isPrimaryReviewSession({}, [{}, { info: {} }, null]), false)
  assert.equal(isPrimaryReviewSession({}, null), false)
  assert.equal(isPrimaryReviewSession(null, [{ agent: "review" }]), false)
  assert.equal(isPrimaryReviewSession("bad", "bad"), false)
  assert.equal(isPrimaryReviewSession({ agent: "build" }, [1, "x", { agent: 1 }]), false)
})

test("capSidebarRows caps and appends remainder", () => {
  assert.deepEqual(capSidebarRows(["a", "b", "c"], 2), ["a", "b", "+1 more"])
  assert.deepEqual(capSidebarRows(["a", "b"], 2), ["a", "b"])
  assert.deepEqual(capSidebarRows(["a", "b"], 10), ["a", "b"])
  assert.deepEqual(capSidebarRows(["a", "b"], 0), [])
  assert.deepEqual(capSidebarRows(["a", "b"], -1), [])
  const original = ["a", "b"]
  const capped = capSidebarRows(original, 10)
  assert.deepEqual(capped, ["a", "b"])
  assert.notEqual(capped, original)
})

test("accordionTitle uses consistent arrows", () => {
  assert.equal(accordionTitle("Context", true), "▾ Context")
  assert.equal(accordionTitle("Context", false), "▸ Context")
  assert.equal(accordionTitle("", false), "▸ ")
})
