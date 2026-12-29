import { test } from "node:test"
import assert from "node:assert/strict"
import * as view from "../../../../src/contexts/session-experience/domain/review-files-view.ts"

test("REVIEW_FILES_MAX_ROWS is 10", () => {
  assert.equal(view.REVIEW_FILES_MAX_ROWS, 10)
})

test("reviewFilesRows([]) -> []", () => {
  assert.deepEqual(view.reviewFilesRows([]), [])
})

test("formatReviewFileRow with both counts", () => {
  assert.equal(view.formatReviewFileRow({ file: "file.ts", additions: 3, deletions: 2 }), "file.ts +3 -2")
})

test("formatReviewFileRow with only additions", () => {
  assert.equal(view.formatReviewFileRow({ file: "file.ts", additions: 3, deletions: 0 }), "file.ts +3")
})

test("formatReviewFileRow with only deletions", () => {
  assert.equal(view.formatReviewFileRow({ file: "file.ts", additions: 0, deletions: 2 }), "file.ts -2")
})

test("formatReviewFileRow with neither count", () => {
  assert.equal(view.formatReviewFileRow({ file: "file.ts", additions: 0, deletions: 0 }), "file.ts")
})

test("formatReviewFileRow without maxWidth does not truncate a long path", () => {
  const file = "src/deep/nested/directory/structure/file.ts"
  assert.equal(view.formatReviewFileRow({ file, additions: 1, deletions: 0 }), `${file} +1`)
})

test("formatReviewFileRow with maxWidth that fits does not truncate", () => {
  assert.equal(view.formatReviewFileRow({ file: "file.ts", additions: 3, deletions: 2 }, 20), "file.ts +3 -2")
})

test("truncation fits within maxWidth and keeps the filename", () => {
  const item = { file: "src/lib/deep/nested/file.ts", additions: 3, deletions: 2 }
  const row = view.formatReviewFileRow(item, 20)
  assert.ok(row.length <= 20, `expected length <= 20, got ${row.length}: ${row}`)
  assert.ok(row.startsWith("…"), `expected ellipsis prefix: ${row}`)
  assert.ok(row.endsWith("file.ts +3 -2"), `expected filename and counts preserved: ${row}`)
})

test("truncation keeps trailing directory segments that fit", () => {
  const item = { file: "a/b/c/file.ts", additions: 0, deletions: 0 }
  const row = view.formatReviewFileRow(item, 10)
  assert.ok(row.length <= 10, `expected length <= 10, got ${row.length}: ${row}`)
  assert.equal(row, "…c/file.ts")
})

test("truncation of a bare filename keeps its tail", () => {
  const row = view.formatReviewFileRow({ file: "verylongfilename.ts", additions: 0, deletions: 0 }, 10)
  assert.equal(row, "…lename.ts")
  assert.ok(row.length <= 10)
})

test("reviewFilesRows caps at REVIEW_FILES_MAX_ROWS and appends overflow row", () => {
  const items = Array.from({ length: 13 }, (_, i) => ({
    file: `file${i}.ts`,
    additions: 1,
    deletions: 0,
  }))
  const rows = view.reviewFilesRows(items)
  assert.equal(rows.length, view.REVIEW_FILES_MAX_ROWS + 1)
  assert.equal(rows[0], "file0.ts +1")
  assert.equal(rows[9], "file9.ts +1")
  assert.equal(rows[10], "+3 more files")
})

test("reviewFilesRows with exactly the cap has no overflow row", () => {
  const items = Array.from({ length: 10 }, (_, i) => ({
    file: `file${i}.ts`,
    additions: 0,
    deletions: 0,
  }))
  const rows = view.reviewFilesRows(items)
  assert.equal(rows.length, 10)
  assert.ok(!rows.some((r) => r.includes("more files")))
})

test("reviewFilesRows with one item over the cap reports +1 more files", () => {
  const items = Array.from({ length: 11 }, (_, i) => ({
    file: `file${i}.ts`,
    additions: 0,
    deletions: 0,
  }))
  const rows = view.reviewFilesRows(items)
  assert.equal(rows.length, 11)
  assert.equal(rows[10], "+1 more files")
})

test("rowsSignature is stable for equal inputs", () => {
  const a = [{ file: "a.ts", additions: 1, deletions: 2 }]
  const b = [{ file: "a.ts", additions: 1, deletions: 2 }]
  assert.equal(view.rowsSignature(a), view.rowsSignature(b))
  assert.equal(view.rowsSignature([]), "")
})

test("rowsSignature changes when a count changes", () => {
  const a = [{ file: "a.ts", additions: 1, deletions: 2 }]
  const b = [{ file: "a.ts", additions: 2, deletions: 2 }]
  assert.notEqual(view.rowsSignature(a), view.rowsSignature(b))
})

test("rowsSignature changes when a file changes", () => {
  const a = [{ file: "a.ts", additions: 1, deletions: 2 }]
  const b = [{ file: "b.ts", additions: 1, deletions: 2 }]
  assert.notEqual(view.rowsSignature(a), view.rowsSignature(b))
})

test("rowsSignature changes when order or length changes", () => {
  const a = [
    { file: "a.ts", additions: 1, deletions: 0 },
    { file: "b.ts", additions: 0, deletions: 1 },
  ]
  assert.notEqual(view.rowsSignature(a), view.rowsSignature([a[1], a[0]]))
  assert.notEqual(view.rowsSignature(a), view.rowsSignature(a.slice(0, 1)))
})

test("formatReviewFileRow with budget <= 0 returns trimmed suffix", () => {
  assert.equal(view.formatReviewFileRow({ file: "x.ts", additions: 100, deletions: 5 }, 8), "+100 -5")
})

test("formatReviewFileRow with negative counts drops them", () => {
  assert.equal(view.formatReviewFileRow({ file: "x.ts", additions: -2, deletions: 0 }), "x.ts")
})
