import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { createRecorder, type Recorder } from "../voice/recorder.ts"
import { cleanTranscript } from "../voice/parse.ts"
import { GroqVoiceTranscriber } from "../voice/groq-transcriber.ts"
import { FileProjectVocabularyReader } from "../file-project-vocabulary-reader.ts"
import { processVoiceInput } from "../../application/process-voice-input.ts"
import { resolveVoiceConfig } from "../voice/config.ts"

export type VoiceTuiOptions = {
  submit?: boolean
  maxSeconds?: number
  dictateKey?: string
}

export function createVoiceTuiContribution(api: TuiPluginApi, options: VoiceTuiOptions = {}) {
  const config = resolveVoiceConfig()
  const recorder: Recorder = createRecorder({ maxSeconds: options.maxSeconds ?? 120 })
  let recording = false
  let busy = false
  api.lifecycle.onDispose(() => recorder.abort())

  const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") => {
    api.ui.toast({ title: "LaCode voice", message, variant, duration: 4000 })
  }
  const dictate = async () => {
    if (busy) return
    if (!recording) {
      try {
        recorder.start()
        recording = true
        toast("Recording… press the shortcut again to finish")
      } catch (error) {
        toast(error instanceof Error ? error.message : String(error), "error")
      }
      return
    }
    recording = false
    busy = true
    try {
      const audio = await recorder.stop()
      if (!audio?.length) {
        toast("No audio captured", "warning")
        return
      }
      toast("Transcribing…")
      const result = await processVoiceInput({
        audio,
        transcriber: new GroqVoiceTranscriber(config.groqKey),
        vocabulary: new FileProjectVocabularyReader(process.cwd()),
        language: config.language,
      })
      if (!result.ok) {
        toast(result.reason.replaceAll("-", " "), "warning")
        return
      }
      const text = cleanTranscript(result.text)
      if (!text) {
        toast("Nothing transcribed", "warning")
        return
      }
      await api.client.tui.appendPrompt({ text })
      if (options.submit === true) await api.client.tui.submitPrompt()
      toast(text.slice(0, 72), "success")
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error")
    } finally {
      busy = false
    }
  }
  return {
    commands: [{
      name: "lacode.voice.dictate",
      title: "LaCode: voice dictate",
      category: "LaCode",
      namespace: "palette",
      run: dictate,
    }],
    bindings: [{
      key: options.dictateKey ?? "<leader>v",
      cmd: "lacode.voice.dictate",
      desc: "LaCode voice dictation",
    }],
  }
}
