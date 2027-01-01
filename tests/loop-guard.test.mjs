import test from "node:test"
import assert from "node:assert/strict"

import {
  createLoopGuard,
  noteCall,
  noteToolResult,
  resetSession,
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

test("successful edit does not reset novelty window; interleaved edits do not prevent novelty trip", () => {
  const g = createLoopGuard()
  let trip = null
  for (let i = 0; i < 20; i++) {
    // Interleave successful edit results between repeated identical tool calls.
    if (i === 10) noteToolResult(g, "s1", "edit", true)
    trip = noteCall(g, "s1", "bash", { command: "npm test" }) ?? trip
  }
  assert.ok(trip)
  assert.equal(trip.kind, "loop")
  assert.match(trip.reason, /repeating action pattern/)
  assert.doesNotMatch(trip.reason, /no successful edit/)
})

test("step-ceiling trips after 250 non-edit calls", () => {
  const g = createLoopGuard()
  let trip = null
  // Use 5 distinct signatures cycling so novelty rule (<=3 distinct in 20) never fires.
  for (let i = 0; i < 250; i++) {
    trip = noteCall(g, "s1", "read", { filePath: `/tmp/file-${i % 5}` }) ?? trip
  }
  assert.ok(trip)
  assert.equal(trip.kind, "step-ceiling")
  assert.equal(trip.steps, 250)
  assert.match(trip.reason, /step ceiling reached/)
})

test("successful edit resets step counter (249 calls after reset do not trip step-ceiling)", () => {
  const g = createLoopGuard()
  // Advance close to ceiling with varied inputs to avoid novelty trip.
  for (let i = 0; i < 249; i++) {
    const trip = noteCall(g, "s1", "read", { filePath: `/tmp/file-${i % 5}` })
    assert.equal(trip, null)
  }
  // Successful edit resets step counter (but not novelty window; our inputs are varied anyway).
  noteToolResult(g, "s1", "edit", true)
  for (let i = 0; i < 249; i++) {
    const trip = noteCall(g, "s1", "read", { filePath: `/tmp/file-${i % 5}` })
    assert.equal(trip, null)
  }
})

test("tripOnce dedup: same trip condition returns null on second attempt", () => {
  const g = createLoopGuard()
  let first = null
  for (let i = 0; i < 20; i++) {
    first = noteCall(g, "s1", "bash", { command: "npm test" }) ?? first
  }
  assert.ok(first)
  assert.equal(first.kind, "loop")
  // Same session/kind/reason condition again should be deduped.
  const second = noteCall(g, "s1", "bash", { command: "npm test" })
  assert.equal(second, null)
})

test("resetSession clears session state", () => {
  const g = createLoopGuard()
  for (let i = 0; i < 19; i++) noteCall(g, "s1", "bash", { command: "npm test" })
  resetSession(g, "s1")
  // After reset, the window is gone so 19 more calls should not trip.
  for (let i = 0; i < 19; i++) {
    const trip = noteCall(g, "s1", "bash", { command: "npm test" })
    assert.equal(trip, null)
  }
})

test("resetSession clears tripped state for that session so guard can trip again", () => {
  const g = createLoopGuard()
  let trip = null
  for (let i = 0; i < 20; i++) {
    trip = noteCall(g, "s1", "bash", { command: "npm test" }) ?? trip
  }
  assert.ok(trip)
  assert.equal(trip.kind, "loop")

  // Same condition is deduped while tripped state remains.
  assert.equal(noteCall(g, "s1", "bash", { command: "npm test" }), null)

  resetSession(g, "s1")

  let trip2 = null
  for (let i = 0; i < 20; i++) {
    trip2 = noteCall(g, "s1", "bash", { command: "npm test" }) ?? trip2
  }
  assert.ok(trip2)
  assert.equal(trip2.kind, "loop")
  assert.equal(trip2.sessionID, "s1")
})

test("tool signature is deterministic", () => {
  assert.equal(toolSignature("bash", { command: "echo hi", workdir: "/x" }), toolSignature("bash", { workdir: "/x", command: "echo hi" }))
})

test("noteCall ignores missing/empty input and makes no state change", () => {
  const g = createLoopGuard()
  for (let i = 0; i < 25; i++) {
    assert.equal(noteCall(g, "s1", "bash", undefined), null)
    assert.equal(noteCall(g, "s1", "bash", {}), null)
  }
  // No accumulated window/steps: a real call after ignored inputs is the first counted call.
  assert.equal(noteCall(g, "s1", "bash", { command: "echo unique-1" }), null)
  const s = g.sessions.get("s1")
  assert.ok(s)
  assert.deepEqual(s.recent, [toolSignature("bash", { command: "echo unique-1" })])
  assert.equal(s.totalSteps, 1)
  assert.equal(s.stepsSinceEdit, 1)
})
