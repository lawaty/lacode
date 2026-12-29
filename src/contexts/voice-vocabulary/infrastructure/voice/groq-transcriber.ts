import { resolveGroqKey, transcribe } from "./groq.ts"
import type { VoiceTranscriber } from "../../application/ports.ts"

export class GroqVoiceTranscriber implements VoiceTranscriber {
  constructor(private readonly key = resolveGroqKey()?.key, private readonly model = "whisper-large-v3-turbo") {}
  async transcribe(audio: Uint8Array, options: { language?: string; prompt?: string } = {}): Promise<string> {
    if (!this.key) throw new Error("GROQ_KEY is not configured")
    return transcribe({ audio, key: this.key, model: this.model, language: options.language ?? "en", prompt: options.prompt })
  }
}
