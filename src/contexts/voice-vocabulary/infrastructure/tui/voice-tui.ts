import type { TuiPluginApi } from "@opencode-ai/plugin/tui"
import { createRecorder, type Recorder } from "../voice/recorder.ts"
import { cleanTranscript, parsePermissionReply, parseQuestionAnswers, type ParsedQuestion } from "../voice/parse.ts"
import { GroqVoiceTranscriber } from "../voice/groq-transcriber.ts"
import { FileProjectVocabularyReader } from "../file-project-vocabulary-reader.ts"
import { processVoiceInput } from "../../application/process-voice-input.ts"
import { resolveVoiceConfig } from "../voice/config.ts"
import { resolveGroqKey } from "../voice/groq.ts"

export type VoiceTuiOptions = {
  submit?: boolean
  maxSeconds?: number
  dictateKey?: string
  answerKey?: string
  answers?: boolean
  dictation?: boolean
}

type QuestionRequest = {
  id: string
  sessionID: string
  questions?: Array<{ options?: Array<{ label: string; description?: string }>; multiple?: boolean; custom?: boolean }>
}
type PermissionRequest = { id: string; sessionID: string; permission: string; patterns?: string[] }
type PendingRequest =
  | { kind: "question"; request: QuestionRequest }
  | { kind: "permission"; request: PermissionRequest }

function unwrapList<T>(result: unknown): T[] {
  const value = result as { error?: unknown; data?: unknown }
  if (value?.error) throw value.error
  return Array.isArray(value?.data) ? value.data as T[] : []
}

async function fetchPending(api: TuiPluginApi): Promise<PendingRequest[]> {
  const [questions, permissions] = await Promise.all([
    api.client.question.list(),
    api.client.permission.list(),
  ])
  return [
    ...unwrapList<QuestionRequest>(questions).map(request => ({ kind: "question" as const, request })),
    ...unwrapList<PermissionRequest>(permissions).map(request => ({ kind: "permission" as const, request })),
  ]
}

function toParsedQuestions(request: QuestionRequest): ParsedQuestion[] {
  return (request.questions ?? []).map(question => ({
    options: (question.options ?? []).map(option => ({ label: option.label })),
    multiple: question.multiple,
    custom: question.custom,
  }))
}

export function createVoiceTuiContribution(api: TuiPluginApi, options: VoiceTuiOptions = {}) {
  const config = resolveVoiceConfig()
  const recorder: Recorder = createRecorder({ maxSeconds: options.maxSeconds ?? 120 })
  let recording = false
  let busy = false
  let activeMode: "dictate" | "answer" = "dictate"
  let activeRequest: PendingRequest | undefined
  api.lifecycle.onDispose(() => recorder.abort())

  const toast = (message: string, variant: "info" | "success" | "warning" | "error" = "info") => {
    api.ui.toast({ title: "LaCode voice", message, variant, duration: 4000 })
  }

  const transcribe = async (audio: Uint8Array): Promise<string | undefined> => {
    const result = await processVoiceInput({
      audio,
      transcriber: new GroqVoiceTranscriber(config.groqKey),
      vocabulary: new FileProjectVocabularyReader(process.cwd()),
      language: config.language,
    })
    if (!result.ok) {
      toast(result.reason.replaceAll("-", " "), "warning")
      return undefined
    }
    const text = cleanTranscript(result.text)
    if (!text) {
      toast("Nothing transcribed", "warning")
      return undefined
    }
    return text
  }

  const answerWithText = async (text: string, request: PendingRequest) => {
    if (request.kind === "permission") {
      const reply = parsePermissionReply(text)
      if (!reply) {
        toast("Couldn't match yes / always / no", "warning")
        return
      }
      const pending = await fetchPending(api)
      if (!pending.some(entry => entry.request.id === request.request.id)) {
        toast("Request is no longer pending", "warning")
        return
      }
      const result = await api.client.permission.reply({ requestID: request.request.id, reply })
      if (result.error) throw result.error
      toast("Permission: " + reply, "success")
      return
    }

    const questions = toParsedQuestions(request.request)
    const answers = parseQuestionAnswers(text, questions)
    if (!answers.some(answer => answer.length > 0)) {
      toast("Couldn't match an option", "warning")
      return
    }
    const pending = await fetchPending(api)
    if (!pending.some(entry => entry.request.id === request.request.id)) {
      toast("Request is no longer pending", "warning")
      return
    }
    const result = await api.client.question.reply({ requestID: request.request.id, answers })
    if (result.error) throw result.error
    const labels = answers.map(answer => answer.join(", ")).filter(Boolean).join("; ")
    toast(labels || "Answer submitted", "success")
  }

  const finishRecording = async () => {
    if (!recording || busy) return
    const mode = activeMode
    const request = activeRequest
    recording = false
    busy = true
    try {
      toast("Transcribing…")
      const audio = await recorder.stop()
      if (!audio?.length) {
        toast("No audio captured", "warning")
        return
      }
      const text = await transcribe(audio)
      if (!text) return
      if (mode === "answer" && request) {
        await answerWithText(text, request)
      } else {
        await api.client.tui.appendPrompt({ text })
        if (options.submit === true) await api.client.tui.submitPrompt()
        toast(text.slice(0, 72), "success")
      }
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error")
    } finally {
      busy = false
      activeRequest = undefined
      activeMode = "dictate"
    }
  }

  const startRecording = (mode: "dictate" | "answer", request?: PendingRequest) => {
    try {
      recorder.start()
      recording = true
      activeMode = mode
      activeRequest = request
      toast(mode === "answer" ? "Recording answer… press the shortcut again to finish" : "Recording… press the shortcut again to finish")
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error")
    }
  }

  const dictate = async () => {
    if (busy) return
    if (recording) return finishRecording()
    startRecording("dictate")
  }

  const answer = async () => {
    if (options.answers === false) {
      toast("Voice answers are disabled", "warning")
      return
    }
    if (busy) return
    if (recording) return finishRecording()
    try {
      const pending = await fetchPending(api)
      if (pending.length === 0) {
        toast("No pending question or permission", "warning")
        return
      }
      if (pending.length > 1) {
        toast("Several requests are pending — answer with the keyboard", "warning")
        return
      }
      startRecording("answer", pending[0])
    } catch (error) {
      toast(error instanceof Error ? error.message : String(error), "error")
    }
  }

  const checkSetup = async () => {
    const key = resolveGroqKey()
    if (key) toast("Groq key found (" + key.source + ")")
    else toast("Set GROQ_KEY or configure ~/.config/lacode/voice.json", "warning")
  }

  const commands = [
    {
      name: "lacode.voice.check",
      title: "LaCode: check voice setup",
      category: "LaCode",
      namespace: "palette",
      slashName: "voice-check",
      run: checkSetup,
    },
    ...(options.dictation === false ? [] : [{
      name: "lacode.voice.dictate",
      title: "LaCode: voice dictate",
      category: "LaCode",
      namespace: "palette",
      slashName: "dictate",
      run: dictate,
    }]),
    ...(options.answers === false ? [] : [{
      name: "lacode.voice.answer",
      title: "LaCode: answer pending request by voice",
      category: "LaCode",
      namespace: "palette",
      slashName: "answer",
      run: answer,
    }]),
  ]
  const bindings = [
    ...(options.dictation === false ? [] : [{
      key: options.dictateKey ?? "<leader>v",
      cmd: "lacode.voice.dictate",
      desc: "LaCode voice dictation",
    }]),
    ...(options.answers === false ? [] : [{
      key: options.answerKey ?? "<leader>a",
      cmd: "lacode.voice.answer",
      desc: "LaCode voice answer",
    }]),
  ]
  return { commands, bindings }
}
