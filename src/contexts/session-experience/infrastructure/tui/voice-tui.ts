import type { TuiPlugin, TuiPluginModule } from "@opencode-ai/plugin/tui"
import { createRecorder, type Recorder } from "../../../voice-vocabulary/infrastructure/voice/recorder.ts"
import { cleanTranscript } from "../../../voice-vocabulary/infrastructure/voice/parse.ts"
import { GroqVoiceTranscriber } from "../../../voice-vocabulary/infrastructure/voice/groq-transcriber.ts"
import { FileProjectVocabularyReader } from "../../../voice-vocabulary/infrastructure/file-project-vocabulary-reader.ts"
import { processVoiceInput } from "../../../voice-vocabulary/application/process-voice-input.ts"
import { resolveVoiceConfig } from "../../../voice-vocabulary/infrastructure/voice/config.ts"
import { readModes, toggleMode } from "../../../permission-policy/infrastructure/opencode/modes.ts"
import { installClipboardShim, readShimLogEntries, shimHopMessage, shimLogPath } from "../../../clipboard/infrastructure/tui/clipboard-shim.ts"
import { runPauseSubagent } from "./pause.ts"

type VoiceTuiOptions = {
  enabled?: boolean
  dictation?: boolean
  submit?: boolean
  maxSeconds?: number
  dictateKey?: string
  pauseKey?: string
}

const tui: TuiPlugin = async (api, options) => {
  const settings = (options ?? {}) as VoiceTuiOptions
  const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") => {
    api.ui.toast({ title: "LaCode voice", message, variant, duration: 4000 })
  }

  const shim = installClipboardShim()
  if (shim.installed) {
    const logPath = shimLogPath()
    const seen = new Set(readShimLogEntries(logPath, { limit: 20 }).map(entry => entry.at + entry.hop + entry.code + entry.detail))
    const timer = setInterval(() => {
      for (const entry of readShimLogEntries(logPath, { maxAgeMs: 10 * 60_000, limit: 20 })) {
        const key = entry.at + entry.hop + entry.code + entry.detail
        if (seen.has(key)) continue
        seen.add(key)
        const message = shimHopMessage(entry)
        toast(message.message, message.level === "error" ? "error" : "warning")
      }
    }, 2000)
    timer.unref?.()
    api.lifecycle.onDispose(() => clearInterval(timer))
  } else if (shim.reason === "no-tunnel") {
    api.ui.toast({ title: "LaCode clipboard", message: "Remote clipboard is unavailable: configure the SSH tunnel.", variant: "warning" })
  }
  if (settings.enabled === false) return
  const config = resolveVoiceConfig()
  const recorder: Recorder = createRecorder({ maxSeconds: settings.maxSeconds ?? 120 })
  let recording = false
  let busy = false

  api.lifecycle.onDispose(() => recorder.abort())

  const dictate = async () => {
    if (settings.dictation === false) { toast("Voice dictation is disabled", "warning"); return }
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
      if (settings.submit === true) await api.client.tui.submitPrompt()
      toast(text.slice(0, 72), "success")
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error")
    } finally {
      busy = false
    }
  }

  const commands = [
    {
      name: "lacode.voice.dictate",
      title: "LaCode: voice dictate",
      category: "LaCode",
      namespace: "palette",
      run: dictate,
    },
    {
      name: "lacode.pause",
      title: "LaCode: pause active sub-agent",
      category: "LaCode",
      namespace: "palette",
      slashName: "pause",
      run: () => runPauseSubagent(api, "Alt+P"),
    },
    {
      name: "lacode.mode.yolo",
      title: "LaCode: toggle YOLO permission mode",
      category: "LaCode",
      namespace: "palette",
      slashName: "yolo",
      run: async () => {
        try {
          const next = toggleMode("yolo")
          toast("YOLO " + (next.yolo ? "on" : "off"))
        } catch (error) {
          toast(error instanceof Error ? error.message : String(error), "error")
        }
      },
    },
    {
      name: "lacode.mode.status",
      title: "LaCode: show permission mode",
      category: "LaCode",
      namespace: "palette",
      slashName: "modes",
      run: async () => toast("YOLO " + (readModes().yolo ? "on" : "off")),
    },
  ]
  const bindings = [
    ...(settings.dictation === false ? [] : [{
      key: settings.dictateKey ?? "<leader>v",
      cmd: "lacode.voice.dictate",
      desc: "LaCode voice dictation",
    }]),
    {
      key: settings.pauseKey ?? "alt+p",
      cmd: "lacode.pause",
      desc: "Pause active LaCode/native sub-agent",
    },
  ]
  api.keymap.registerLayer({ mode: "base", commands, bindings } as never)
}

const module: TuiPluginModule = { id: "lacode.voice", tui }
export default module
