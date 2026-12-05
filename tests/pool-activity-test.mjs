// Pool activity gate: the pure decisions that keep an idle host from probing.
//
// Run with: node --test tests/pool-activity-test.mjs
//
// A cooling window self-expires at its `until`, so an idle host has nothing to
// re-check. The probe runs only while a real session was active recently, and
// exactly one pass fires on the first activity after that window.

import { test } from "node:test"
import assert from "node:assert/strict"

import { lastUserActivity, probeGateAllows, shouldWakeProbe } from "../src/lib/pool.ts"

const GATE = 15 * 60 * 1000
const NOW = 1_000_000_000

test("lastUserActivity ignores probe sessions", () => {
  assert.equal(lastUserActivity(new Map(), () => false), 0)
  assert.equal(
    lastUserActivity(new Map([["user", NOW - 10], ["probe", NOW]]), (id) => id === "probe"),
    NOW - 10,
    "a probe's own session must not keep the gate open",
  )
  assert.equal(lastUserActivity(new Map([["probe", NOW]]), () => true), 0)
})

test("probeGateAllows runs only while a session was active recently", () => {
  assert.equal(probeGateAllows(GATE, NOW - 1000, NOW), true)
  assert.equal(probeGateAllows(GATE, NOW - GATE, NOW), true, "the boundary is inclusive")
  assert.equal(probeGateAllows(GATE, NOW - GATE - 1, NOW), false)
  assert.equal(probeGateAllows(GATE, 0, NOW), false, "no activity ever is idle")
  assert.equal(probeGateAllows(0, 0, NOW), true, "0 disables the gate")
})

test("shouldWakeProbe fires once after the idle window", () => {
  assert.equal(shouldWakeProbe(GATE, 0, NOW), true, "first activity after a cold start")
  assert.equal(shouldWakeProbe(GATE, NOW - GATE - 1, NOW), true, "activity after the gate ran out")
  assert.equal(shouldWakeProbe(GATE, NOW - GATE, NOW), false, "still inside the window")
  assert.equal(shouldWakeProbe(GATE, NOW - 1, NOW), false)
  assert.equal(shouldWakeProbe(0, 0, NOW), false, "0 disables the gate")
})

test("shouldWakeProbe respects probeMs", () => {
  assert.equal(shouldWakeProbe(GATE, 0, NOW, 0), false, "probeMs 0 disables even after cold start")
  assert.equal(shouldWakeProbe(GATE, NOW - GATE - 1, NOW, 0), false, "probeMs 0 disables even after idle window")
  assert.equal(shouldWakeProbe(GATE, NOW - GATE - 1, NOW, 1), true, "positive probeMs still fires once after idle window")
  assert.equal(shouldWakeProbe(GATE, NOW - GATE, NOW, 1), false, "positive probeMs still respects idle window")
})
