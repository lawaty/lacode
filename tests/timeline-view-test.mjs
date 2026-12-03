import { test } from "node:test"
import assert from "node:assert/strict"
import * as view from "../src/lib/timeline-view.ts"

test("buildTree([]) -> []", () => {
  assert.deepEqual(view.buildTree([]), [])
})

test("three id-less legacy entries -> three childless primaries, newest-first", () => {
  const entries = [
    { ts: 1, text: "a" },
    { ts: 2, text: "b" },
    { ts: 3, text: "c" },
  ]
  const tree = view.buildTree(entries)
  assert.equal(tree.length, 3)
  assert.deepEqual(tree.map((n) => n.text), ["c", "b", "a"])
  for (const n of tree) assert.deepEqual(n.children, [])
})

test("primary p1 + two details -> children newest-first under parent", () => {
  const entries = [
    { ts: 1, text: "money", id: "p1" },
    { ts: 2, text: "child1", parent: "p1" },
    { ts: 3, text: "child2", parent: "p1" },
  ]
  const tree = view.buildTree(entries)
  assert.equal(tree.length, 1)
  assert.equal(tree[0].text, "money")
  assert.deepEqual(tree[0].children.map((c) => c.text), ["child2", "child1"])
})

test("orphan detail promoted to top-level childless primary", () => {
  const entries = [{ ts: 1, text: "orphan", parent: "p404" }]
  const tree = view.buildTree(entries)
  assert.equal(tree.length, 1)
  assert.equal(tree[0].text, "orphan")
  assert.deepEqual(tree[0].children, [])
})

test("visibleRows collapsed -> one row per primary, each with node", () => {
  const entries = [
    { ts: 1, text: "a", id: "p1" },
    { ts: 2, text: "b", id: "p2" },
  ]
  const tree = view.buildTree(entries)
  const visible = view.visibleRows(tree, new Set())
  assert.equal(visible.length, 2)
  for (const row of visible) assert.ok(row.node)
})

test("visibleRows with one expanded primary -> children after; later shifted", () => {
  const entries = [
    { ts: 1, text: "solo", id: "p2" },
    { ts: 2, text: "c1", parent: "p1" },
    { ts: 3, text: "c2", parent: "p1" },
    { ts: 4, text: "money", id: "p1" },
  ]
  const tree = view.buildTree(entries)
  const visible = view.visibleRows(tree, new Set(["p1"]))
  assert.equal(visible.length, 4)
  assert.equal(visible[0].node?.text, "money")
  assert.equal(visible[1].node, undefined)
  assert.equal(visible[1].text, "c2")
  assert.equal(visible[2].text, "c1")
  assert.equal(visible[3].node?.text, "solo")
})

test("cursorRowIndex: primary 0 expanded with 2 children, cursor 1 -> 3", () => {
  const entries = [
    { ts: 1, text: "solo", id: "p1" },
    { ts: 2, text: "c1", parent: "p0" },
    { ts: 3, text: "c2", parent: "p0" },
    { ts: 4, text: "money", id: "p0" },
  ]
  const tree = view.buildTree(entries)
  const visible = view.visibleRows(tree, new Set(["p0"]))
  assert.equal(view.cursorRowIndex(visible, 1), 3)
})

test("primaryIndexAt maps header and child rows to owning primary", () => {
  const p0 = { text: "p0", children: [] }
  const p1 = { text: "p1", children: [] }
  const visible = [
    { node: p0, text: "p0" },
    { text: "child1" },
    { text: "child2" },
    { node: p1, text: "p1" },
  ]
  assert.equal(view.primaryIndexAt(visible, 0), 0)
  assert.equal(view.primaryIndexAt(visible, 1), 0)
  assert.equal(view.primaryIndexAt(visible, 2), 0)
  assert.equal(view.primaryIndexAt(visible, 3), 1)
  assert.equal(view.primaryIndexAt(visible, -1), undefined)
  assert.equal(view.primaryIndexAt(visible, 4), undefined)
})

test("primaryIndexAt empty -> undefined", () => {
  assert.equal(view.primaryIndexAt([], 0), undefined)
})

test("primaryIndexAt leading child with no preceding header -> undefined", () => {
  const visible = [{ text: "orphan child" }, { node: { text: "p0", children: [] }, text: "p0" }]
  assert.equal(view.primaryIndexAt(visible, 0), undefined)
})

test("clampCursor", () => {
  assert.equal(view.clampCursor(-5, 3), 0)
  assert.equal(view.clampCursor(7, 3), 2)
  assert.equal(view.clampCursor(0, 0), 0)
})

test("adjustWindowStart cases", () => {
  assert.equal(view.adjustWindowStart(5, 2, 30, 14), 2)
  assert.equal(view.adjustWindowStart(0, 20, 30, 14), 7)
  assert.equal(view.adjustWindowStart(99, 0, 30, 14), 0)
  assert.equal(view.adjustWindowStart(99, 0, 10, 14), 0)
})

test("renderRows byte-exact", () => {
  const money = { id: "p1", text: "money", children: [{ text: "a" }, { text: "b" }] }
  const solo = { text: "solo", children: [] }
  const visibleExpand = [{ node: money, text: "money" }]
  const expanded = new Set(["p1"])
  assert.equal(view.renderRows(visibleExpand, expanded, 0, 0, 1, "No timeline yet")[0], "> ▾ money (2)")
  assert.equal(view.renderRows(visibleExpand, new Set(), 0, 99, 1, "No timeline yet")[0], "  ▸ money (2)")
  const visibleSolo = [{ node: solo, text: "solo" }]
  assert.equal(view.renderRows(visibleSolo, new Set(), 0, 0, 1, "No timeline yet")[0], "> • solo")
  assert.equal(view.renderRows(visibleSolo, new Set(), 0, 99, 1, "No timeline yet")[0], "  • solo")
  const visibleChild = [{ text: "child text" }]
  assert.equal(view.renderRows(visibleChild, new Set(), 0, 0, 1, "No timeline yet")[0], "    • child text")

  const empty = view.renderRows([], new Set(), 0, 0, 14, "No timeline yet")
  assert.equal(empty.length, 14)
  assert.equal(empty[0], "No timeline yet")
  for (let i = 1; i < 14; i++) assert.equal(empty[i], "")

  const short = view.renderRows(visibleSolo, new Set(), 0, 0, 3, "No timeline yet")
  assert.equal(short.length, 3)
  assert.equal(short[1], "")
  assert.equal(short[2], "")
})

test("window follows cursor", () => {
  const entries = Array.from({ length: 20 }, (_, i) => ({ ts: i + 1, text: `p${i}` }))
  const tree = view.buildTree(entries)
  const visible = view.visibleRows(tree, new Set())
  let windowStart = 0
  const cursorRow15 = view.cursorRowIndex(visible, 15)
  windowStart = view.adjustWindowStart(windowStart, cursorRow15, visible.length, 14)
  assert.equal(windowStart, 2)
  const cursorRow1 = view.cursorRowIndex(visible, 1)
  windowStart = view.adjustWindowStart(windowStart, cursorRow1, visible.length, 14)
  assert.equal(windowStart, 1)
})

test("shrink clamp", () => {
  const entries = Array.from({ length: 3 }, (_, i) => ({ ts: i + 1, text: `p${i}` }))
  const tree = view.buildTree(entries)
  const cursor = view.clampCursor(10, tree.length)
  assert.equal(cursor, 2)
  const visible = view.visibleRows(tree, new Set())
  const cursorRow = view.cursorRowIndex(visible, cursor)
  const ws = view.adjustWindowStart(0, cursorRow, visible.length, 14)
  assert.equal(ws, 0)
})

test("paintedSlotsFrom: empty visible -> all-padding array of requested length", () => {
  const slots = view.paintedSlotsFrom([], 0, 3)
  assert.equal(slots.length, 3)
  for (const slot of slots) {
    assert.deepEqual(slot, { real: false, primaryIndex: -1, expandable: false })
  }
})

test("paintedSlotsFrom: windowStart offset child row maps to owning header", () => {
  const visible = [
    { node: { id: "p0", text: "p0", children: [{ text: "child" }] }, text: "p0" },
    { text: "child" },
  ]
  const slots = view.paintedSlotsFrom(visible, 1, 1)
  assert.deepEqual(slots[0], { real: true, primaryIndex: 0, id: undefined, expandable: false })
})

test("paintedSlotsFrom: slot beyond visible.length -> padding", () => {
  const visible = [{ node: { text: "p0", children: [] }, text: "p0" }]
  const slots = view.paintedSlotsFrom(visible, 0, 2)
  assert.equal(slots[0].real, true)
  assert.deepEqual(slots[1], { real: false, primaryIndex: -1, expandable: false })
})

test("paintedSlotsFrom: leading orphan/child with no preceding header -> primaryIndex -1", () => {
  const visible = [
    { text: "orphan child" },
    { node: { id: "p0", text: "p0", children: [] }, text: "p0" },
  ]
  const slots = view.paintedSlotsFrom(visible, 0, 1)
  assert.deepEqual(slots[0], { real: true, primaryIndex: -1, id: undefined, expandable: false })
})

test("paintedSlotsFrom: primary with id and children -> expandable true, id set", () => {
  const visible = [{ node: { id: "p1", text: "money", children: [{ text: "c" }] }, text: "money" }]
  const slots = view.paintedSlotsFrom(visible, 0, 1)
  assert.deepEqual(slots[0], { real: true, primaryIndex: 0, id: "p1", expandable: true })
})

test("paintedSlotsFrom: primary without id -> expandable false, id undefined", () => {
  const visible = [{ node: { text: "solo", children: [{ text: "c" }] }, text: "solo" }]
  const slots = view.paintedSlotsFrom(visible, 0, 1)
  assert.deepEqual(slots[0], { real: true, primaryIndex: 0, id: undefined, expandable: false })
})

test("paintedSlotsFrom: primary with id but no children -> expandable false", () => {
  const visible = [{ node: { id: "p1", text: "solo", children: [] }, text: "solo" }]
  const slots = view.paintedSlotsFrom(visible, 0, 1)
  assert.deepEqual(slots[0], { real: true, primaryIndex: 0, id: "p1", expandable: false })
})

test("clickActionFromSlot: -1 and >= length -> ignore", () => {
  const slots = [{ real: true, primaryIndex: 0, expandable: false }]
  assert.deepEqual(view.clickActionFromSlot(slots, -1), { type: "ignore" })
  assert.deepEqual(view.clickActionFromSlot(slots, 1), { type: "ignore" })
})

test("clickActionFromSlot: padding slot -> ignore", () => {
  const slots = [{ real: false, primaryIndex: -1, expandable: false }]
  assert.deepEqual(view.clickActionFromSlot(slots, 0), { type: "ignore" })
})

test("clickActionFromSlot: primaryIndex -1 -> ignore", () => {
  const slots = [{ real: true, primaryIndex: -1, id: undefined, expandable: false }]
  assert.deepEqual(view.clickActionFromSlot(slots, 0), { type: "ignore" })
})

test("clickActionFromSlot: child (expandable false) -> move with parent primaryIndex", () => {
  const slots = [{ real: true, primaryIndex: 2, id: undefined, expandable: false }]
  assert.deepEqual(view.clickActionFromSlot(slots, 0), { type: "move", primaryIndex: 2 })
})

test("clickActionFromSlot: childless header -> move", () => {
  const slots = [{ real: true, primaryIndex: 1, id: "p1", expandable: false }]
  assert.deepEqual(view.clickActionFromSlot(slots, 0), { type: "move", primaryIndex: 1 })
})

test("clickActionFromSlot: header with children + id -> toggle with that id", () => {
  const slots = [{ real: true, primaryIndex: 0, id: "p0", expandable: true }]
  assert.deepEqual(view.clickActionFromSlot(slots, 0), { type: "toggle", primaryIndex: 0, id: "p0" })
})

test("clickActionFromSlot: header with children but no id -> move", () => {
  const slots = [{ real: true, primaryIndex: 0, id: undefined, expandable: true }]
  assert.deepEqual(view.clickActionFromSlot(slots, 0), { type: "move", primaryIndex: 0 })
})
