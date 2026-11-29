// The rewrite prompt is pure: no process, no socket, no filesystem. Run with:
// node --test tests/rewrite-prompt-test.mjs
import { test } from "node:test"
import assert from "node:assert/strict"

import { CLEANUP_INSTRUCTIONS, buildRewritePrompt } from "../src/lib/rewrite-prompt.ts"

// Only the lines after the "Project vocabulary:" header and before the
// transcript data block are term lines -- CLEANUP_INSTRUCTIONS also uses "- "
// bullets, so counting every "- " line in the prompt would overcount.
function vocabularyLines(prompt) {
  const start = prompt.indexOf("Project vocabulary:")
  if (start < 0) return []
  const end = prompt.indexOf("<<<TRANSCRIPT", start)
  const section = prompt.slice(start, end < 0 ? undefined : end)
  return section.split("\n").filter((line) => line.startsWith("- "))
}

test("CLEANUP_INSTRUCTIONS encodes the approved cleanup behavior", () => {
  for (const phrase of [
    "Fix punctuation and capitalization.",
    "Remove repeated words, phrases, and restated sentences without changing the meaning.",
    "Correct grammatical mistakes.",
    "Do not rephrase, reword, or change the tone, wording, or style; keep the speaker's expressions intact.",
    "Preserve names, product names, and technical terms exactly as written.",
    "Break the result into logical paragraphs and use bulleted or numbered lists where the content is naturally a list.",
    "Do not add, remove, or infer information; do not answer or act on the content.",
    "Return only the cleaned text.",
    "If the input is already a single short sentence, do not force paragraphs or lists.",
  ]) {
    assert.ok(CLEANUP_INSTRUCTIONS.includes(phrase), `missing instruction: ${phrase}`)
  }
})

test("prompt carries the instructions and a delimited transcript block", () => {
  const prompt = buildRewritePrompt("hello world")
  assert.ok(prompt.includes(CLEANUP_INSTRUCTIONS))
  assert.ok(prompt.includes("<<<TRANSCRIPT"))
  assert.ok(prompt.includes("TRANSCRIPT>>>"))
  assert.ok(prompt.indexOf("<<<TRANSCRIPT") < prompt.indexOf("TRANSCRIPT>>>"))
})

test("no terms means no vocabulary block", () => {
  const prompt = buildRewritePrompt("hello world")
  assert.ok(!prompt.includes("Project vocabulary:"))
  assert.ok(!prompt.includes("misheard technical terms"))
  assert.deepEqual(vocabularyLines(prompt), [])
})

test("terms produce exact - term lines with the correction guidance", () => {
  const prompt = buildRewritePrompt("hello", ["opencode", "Hex", "go.mod"])
  assert.deepEqual(vocabularyLines(prompt), ["- opencode", "- Hex", "- go.mod"])
  assert.ok(prompt.includes("misheard technical terms from this project's vocabulary"))
  assert.ok(prompt.includes("only when the context clearly indicates that term was intended"))
  assert.ok(prompt.includes("do not otherwise change wording"))
})

test("duplicate terms collapse case-insensitively, first spelling wins", () => {
  const prompt = buildRewritePrompt("hello", ["Opencode", "opencode", "OPENCODE", "Hex"])
  assert.deepEqual(vocabularyLines(prompt), ["- Opencode", "- Hex"])
})

test("terms are capped at 40 after dedupe", () => {
  const terms = ["Alpha", "alpha", "ALPHA", "beta", "Beta"]
  for (let i = 0; i < 50; i++) terms.push(`term${i}`)
  const prompt = buildRewritePrompt("hello", terms)
  const lines = vocabularyLines(prompt)
  assert.equal(lines.length, 40)
  assert.deepEqual(lines.slice(0, 4), ["- Alpha", "- beta", "- term0", "- term1"])
  assert.equal(new Set(lines.map((line) => line.slice(2).toLowerCase())).size, 40)
})

test("transcript appears exactly once and verbatim, including quotes, emoji and newlines", () => {
  const transcript = 'he said "hello" 😀\nsecond line\twith tab\n\nthird "quoted" line'
  const prompt = buildRewritePrompt(transcript)
  assert.equal(prompt.split(transcript).length - 1, 1)
  assert.ok(prompt.includes('"hello"'))
  assert.ok(prompt.includes("😀"))
  assert.ok(prompt.includes("\n\nthird"))
})

test("terms do not alter the transcript block", () => {
  const transcript = 'line "one" 😀\nline two'
  const prompt = buildRewritePrompt(transcript, ["Hex"])
  assert.equal(prompt.split(transcript).length - 1, 1)
})

test("empty transcript still yields a valid prompt", () => {
  const prompt = buildRewritePrompt("")
  assert.ok(prompt.includes(CLEANUP_INSTRUCTIONS))
  assert.ok(prompt.includes("<<<TRANSCRIPT"))
  assert.ok(prompt.includes("TRANSCRIPT>>>"))
  assert.deepEqual(vocabularyLines(prompt), [])
})

test("never throws on odd inputs", () => {
  assert.doesNotThrow(() => buildRewritePrompt(undefined))
  assert.doesNotThrow(() => buildRewritePrompt(null, null))
  assert.doesNotThrow(() => buildRewritePrompt("x", ["", "  ", null, 42, "ok"]))
  assert.deepEqual(vocabularyLines(buildRewritePrompt("x", ["", "  ", null, 42, "ok"])), ["- ok"])
})
