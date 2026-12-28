import test from "node:test"
import assert from "node:assert/strict"
import { parseSlots, parseTextSlots } from "../../../../src/contexts/model-capacity/domain/slot.ts"

test("parses ordered slots, shared quota buckets, standbys, and paid reserve metadata", () => {
  const parsed = parseSlots({
    slots: [
      { model: "provider/fast", weight: 2, ceiling: 4, bucket: "account" },
      { model: "provider/strong", weight: 1, context: 200000 },
    ],
    standbySlots: [{ model: "backup/model", weight: 2 }],
  })
  assert.deepEqual(parsed.slots.map(slot => slot.index), [1, 2, 3])
  assert.equal(parsed.slots[0].bucket, "account")
  assert.equal(parsed.slots[0].ceiling, 4)
  assert.equal(parsed.slots[2].standby, true)
})

test("drops malformed models and models below minimum usable context", () => {
  const parsed = parseSlots({ slots: [
    { model: "bad-model" },
    { model: "provider/tiny", context: 50000 },
    { model: "provider/good" },
  ] })
  assert.deepEqual(parsed.slots.map(slot => slot.model), ["provider/good"])
  assert.equal(parsed.problems.length, 2)
})

test("parses pool.txt syntax including standby and shared bucket markers", () => {
  const parsed = parseTextSlots([
    "provider/a 2 ceil:4 b:shared c:200000 in:0.1 out:0.2",
    "[standby]",
    "provider/b 1 notify:off",
  ].join("\n"))
  assert.equal(parsed.slots[0].weight, 2)
  assert.equal(parsed.slots[0].bucket, "shared")
  assert.equal(parsed.slots[0].paidOutput, 0.2)
  assert.equal(parsed.slots[1].standby, true)
  assert.equal(parsed.slots[1].notify, false)
})
