import test from "node:test"
import assert from "node:assert/strict"
import { parseMapEntries, validateMap, validateVocabulary, expireProvisionalEntries } from "../../../../src/contexts/project-knowledge/domain/map-contract.ts"

const valid = "- [binding] Dispatch owns candidate retries before worker handoff. — See `docs/architecture/overview.md` §Dispatch (verified 2026-12-20)"

test("parses a provenance entry with source and verification date", () => {
  const [entry] = parseMapEntries("# Architecture\n\n" + valid)
  assert.equal(entry.marker, "binding")
  assert.equal(entry.pointer, "docs/architecture/overview.md")
  assert.equal(entry.section, "Dispatch")
  assert.equal(entry.verified, "2026-12-20")
})

test("validates line budgets, provenance, and source pointers", () => {
  const issues = validateMap({
    file: "architecture.md",
    text: "# Architecture\n\n" + valid + "\n\n- Unmarked statement",
    now: Date.parse("2026-12-21T00:00:00Z"),
    resolve: () => ({ exists: true, sectionFound: true, modifiedAt: Date.parse("2026-12-19T00:00:00Z"), text: "Dispatch" }),
  })
  assert.ok(issues.some(issue => issue.kind === "schema" && issue.message.includes("provenance")))
  assert.ok(issues.some(issue => issue.kind === "charter"))
})

test("reports dangling pointers without deleting their text", () => {
  const issues = validateMap({
    file: "decisions.md",
    text: "# Decisions\n\n" + valid,
    now: Date.parse("2026-12-21T00:00:00Z"),
    resolve: () => ({ exists: false }),
  })
  assert.ok(issues.some(issue => issue.kind === "dangling"))
})

test("expires only old provisional entries whose source still resolves", () => {
  const text = "# Workflows\n\n- [provisional] A temporary flow. — See `src/index.ts` (verified 2026-10-01)\n- [binding] A binding flow. — See `src/index.ts` (verified 2026-10-01)\n"
  const result = expireProvisionalEntries("workflows.md", text, Date.parse("2026-12-01T00:00:00Z"), () => true)
  assert.equal(result.removed, 1)
  assert.match(result.text, /\[binding\]/)
  assert.doesNotMatch(result.text, /temporary flow/)
})

test("keeps expired provisional entries when their source is gone", () => {
  const text = "# Workflows\n\n- [provisional] Unarchived knowledge. — See `missing.ts` (verified 2026-10-01)\n"
  const result = expireProvisionalEntries("workflows.md", text, Date.parse("2026-12-01T00:00:00Z"), () => false)
  assert.equal(result.removed, 0)
  assert.match(result.text, /Unarchived knowledge/)
})

test("validates a flat bounded vocabulary", () => {
  assert.deepEqual(validateVocabulary("# Vocabulary\n- LaCode\n- Cartographer\n"), [])
  assert.ok(validateVocabulary("# Vocabulary\n nested\n").some(issue => issue.kind === "schema"))
  const tooMany = "# Vocabulary\n" + Array.from({ length: 41 }, (_, i) => "- term" + i).join("\n")
  assert.ok(validateVocabulary(tooMany).some(issue => issue.kind === "budget"))
})

test("does not expire provisional entries with malformed verification dates", () => {
  const text = "# Workflows\n\n- [provisional] Keep for manual review. — See `src/index.ts` (verified 2026-99-99)\n"
  const result = expireProvisionalEntries("workflows.md", text, Date.parse("2026-12-01T00:00:00Z"), () => true)
  assert.equal(result.removed, 0)
  assert.match(result.text, /Keep for manual review/)
})

test("reports archive claims and verbatim source restatements", () => {
  const archive = validateMap({
    file: "decisions.md",
    text: "# Decisions\n\nThis map is the only copy of the system.\n" + valid,
    now: Date.parse("2026-12-21T00:00:00Z"),
    resolve: () => ({ exists: true, sectionFound: true, text: "Dispatch" }),
  })
  assert.ok(archive.some(issue => issue.kind === "archive"))
  const repeated = validateMap({
    file: "decisions.md",
    text: "# Decisions\n\n- [binding] The application layer coordinates runtime adapter execution with policy decisions. — See `src/index.ts` (verified 2026-12-20)",
    now: Date.parse("2026-12-21T00:00:00Z"),
    resolve: () => ({ exists: true, text: "The application layer coordinates runtime adapter execution with policy decisions and records results." }),
  })
  assert.ok(repeated.some(issue => issue.kind === "restatement"))
})
