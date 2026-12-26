import test from "node:test"
import assert from "node:assert/strict"

import {
  createLoopGuard,
  noteCall,
  noteToolResult,
  noteFailure,
  noteProviderSuccess,
  isParentBlocked,
  toolSignature,
  taskSignature,
} from "../src/lib/loop-guard.ts"

test("task signature excludes free-text prompt/description", () => {
  const a = taskSignature({ subagent_type: "explore", prompt: "find foo", description: "x", task_id: "t1" })
  const b = taskSignature({ subagent_type: "explore", prompt: "FIND BAR", description: "y", task_id: "t1" })
  const c = taskSignature({ subagent_type: "explore", prompt: "find foo", task_id: "t2" })
  assert.equal(a, b)
  assert.notEqual(a, c)
})

test("novelty rule trips on repeating low-variety calls with no edit", () => {
  const g = createLoopGuard()
  let trip = null
  for (let i = 0; i < 20; i++) {
    trip = noteCall(g, "s1", "bash", { command: "npm test" }) ?? trip
  }
  assert.ok(trip)
  assert.equal(trip.kind, "loop")
  assert.match(trip.reason, /repeating action pattern/)
})

test("successful edit resets novelty window", () => {
  const g = createLoopGuard()
  for (let i = 0; i < 19; i++) noteCall(g, "s1", "bash", { command: "npm test" })
  noteToolResult(g, "s1", "edit", true)
  for (let i = 0; i < 19; i++) {
    const trip = noteCall(g, "s1", "bash", { command: "npm test" })
    assert.equal(trip, null)
  }
})

test("failure streak trips only on back-to-back identical (parent,provider,cause)", () => {
  const g = createLoopGuard()
  assert.equal(noteFailure(g, "p1", "opencode-go", "rate limited"), null) // first allowed
  const trip = noteFailure(g, "p1", "opencode-go", "rate limited")
  assert.ok(trip)
  assert.equal(trip.kind, "failure-streak")
  assert.ok(isParentBlocked(g, "p1"))
})

test("different failure cause resets streak", () => {
  const g = createLoopGuard()
  assert.equal(noteFailure(g, "p1", "opencode-go", "rate limited"), null)
  assert.equal(noteFailure(g, "p1", "opencode-go", "timeout"), null) // different cause
  assert.equal(noteFailure(g, "p1", "opencode-go", "rate limited"), null) // count restarted
  const trip = noteFailure(g, "p1", "opencode-go", "rate limited")
  assert.ok(trip)
})

test("provider success resets failure streak for that provider", () => {
  const g = createLoopGuard()
  assert.equal(noteFailure(g, "p1", "opencode-go", "rate limited"), null)
  noteProviderSuccess(g, "p1", "opencode-go")
  assert.equal(noteFailure(g, "p1", "opencode-go", "rate limited"), null)
  const trip = noteFailure(g, "p1", "opencode-go", "rate limited")
  assert.ok(trip)
})

test("tool signature is deterministic", () => {
  assert.equal(toolSignature("bash", { command: "echo hi", workdir: "/x" }), toolSignature("bash", { workdir: "/x", command: "echo hi" }))
})
