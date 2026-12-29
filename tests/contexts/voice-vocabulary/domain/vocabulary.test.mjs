import test from "node:test"
import assert from "node:assert/strict"
import { parseProjectVocabulary, vocabularyPrompt } from "../../../../src/contexts/voice-vocabulary/domain/vocabulary.ts"

test("parses bounded unique vocabulary bullets", () => {
  assert.deepEqual(parseProjectVocabulary("# Vocabulary\n- OpenCode\n- LaCode\n- opencode\n- build").terms, ["OpenCode", "LaCode"])
  assert.equal(vocabularyPrompt(["OpenCode"]), "Project vocabulary (preserve these spellings): OpenCode")
  assert.deepEqual(parseProjectVocabulary("- OpenCode", 0).terms, [])
})
