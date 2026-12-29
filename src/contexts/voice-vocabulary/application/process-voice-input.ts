import { vocabularyPrompt } from "../domain/vocabulary.ts"
import type { ProjectVocabularyReader, TranscriptRewriter, VoiceTranscriber } from "./ports.ts"

export type VoiceInputResult =
  | { ok: true; text: string; vocabularyTerms: number; rewritten: boolean }
  | { ok: false; reason: "empty-audio" | "empty-transcript" | "transcription-failed" }

export async function processVoiceInput(input: {
  audio: Uint8Array
  transcriber: VoiceTranscriber
  vocabulary: ProjectVocabularyReader
  rewriter?: TranscriptRewriter
  language?: string
}): Promise<VoiceInputResult> {
  if (!input.audio.length) return { ok: false, reason: "empty-audio" }
  let vocabulary: { terms: string[] } = { terms: [] }
  try {
    vocabulary = await input.vocabulary.read()
  } catch {
    // Vocabulary is helpful but never a prerequisite for dictation.
  }
  let transcript: string
  try {
    transcript = (await input.transcriber.transcribe(input.audio, {
      language: input.language,
      prompt: vocabularyPrompt(vocabulary.terms),
    })).trim()
  } catch {
    return { ok: false, reason: "transcription-failed" }
  }
  if (!transcript) return { ok: false, reason: "empty-transcript" }
  let text = transcript
  let rewritten = false
  if (input.rewriter && vocabulary.terms.length) {
    try {
      const result = (await input.rewriter.rewrite(transcript, vocabulary.terms)).trim()
      if (result) {
        text = result
        rewritten = result !== transcript
      }
    } catch {
      // Failed vocabulary refinement must not discard a valid transcript.
    }
  }
  return { ok: true, text, vocabularyTerms: vocabulary.terms.length, rewritten }
}
