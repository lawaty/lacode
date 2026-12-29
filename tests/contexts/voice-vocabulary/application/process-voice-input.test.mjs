import test from "node:test"
import assert from "node:assert/strict"
import { processVoiceInput } from "../../../../src/contexts/voice-vocabulary/application/process-voice-input.ts"

test("transcribes with project vocabulary and preserves a valid transcript when rewrite fails", async () => {
  let prompt
  const result = await processVoiceInput({
    audio: new Uint8Array([1]),
    transcriber: { transcribe: async (_audio, options) => { prompt = options.prompt; return "Open code" } },
    vocabulary: { read: async () => ({ terms: ["OpenCode"] }) },
    rewriter: { rewrite: async () => { throw new Error("offline") } },
  })
  assert.equal(prompt, "Project vocabulary (preserve these spellings): OpenCode")
  assert.equal(result.ok, true)
  assert.equal(result.text, "Open code")
  assert.equal(result.rewritten, false)
})
