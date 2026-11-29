// One-shot transcript rewrite orchestration.
//
// Pure lib module: no plugin export, all I/O through injected seams. It resolves
// the active VS Code workspace from the map, loads that workspace's vocabulary,
// builds the rewrite prompt and calls OpenCode with the configured default model
// first, then non-cooling opencode-go fallbacks, under one total deadline.
// Every outcome is a result; nothing is thrown out and nothing is printed.

import { resolveWindow, type WorkspaceEntry, type WorkspaceMap } from "./workspace-map.ts"
import type { VocabLoadResult } from "./vocab-cache.ts"
import type { OpenCodeRunResult } from "./opencode-run.ts"
import { buildRewritePrompt } from "./rewrite-prompt.ts"

export type VocabRewriteDeps = {
  loadMap: () => Promise<WorkspaceMap>
  syncMap: () => Promise<WorkspaceMap>
  loadVocab: (entry: WorkspaceEntry) => Promise<VocabLoadResult>
  runOpenCode: (opts: { prompt: string; model?: string; dir: string; timeoutMs: number }) => Promise<OpenCodeRunResult>
  openCodeGoModels: () => Promise<string[]>
  readDefaultModel: () => Promise<string | undefined>
  isCooling: (model: string) => Promise<boolean>
  notify: (title: string, message: string) => void
  scratchDir: string
  timeoutMs?: number
  now?: () => number
}

export type VocabRewriteResult = {
  text: string
  rewritten: boolean
  reason?: "unknown-workspace" | "ambiguous-workspace" | "no-model" | "timeout" | "error"
  workspace?: WorkspaceEntry
}

const DEFAULT_TOTAL_MS = 25000
const MIN_REMAINING_MS = 1000
const MAX_ATTEMPT_MS = 20000

function unchanged(text: string, reason: VocabRewriteResult["reason"]): VocabRewriteResult {
  return { text, rewritten: false, reason }
}

function indicatesTimeout(error: unknown): boolean {
  return typeof error === "string" && /timeout|timed out/i.test(error)
}

/**
 * Resolve the active workspace, load its vocabulary, and run one bounded
 * rewrite. Never throws: a failure degrades to the original transcript with a
 * reason the caller can act on.
 */
export async function rewriteTranscript(
  transcript: string,
  windowTitle: string | undefined,
  deps: VocabRewriteDeps,
): Promise<VocabRewriteResult> {
  try {
    // 1. Resolve the window against the map; sync once on a miss.
    let map: WorkspaceMap | undefined
    try {
      map = await deps.loadMap()
    } catch {
      map = undefined
    }
    const empty: WorkspaceMap = { version: 1, workspaces: {}, ambiguous: {} }
    let resolved = resolveWindow(map ?? empty, windowTitle)
    if (!resolved.entry) {
      try {
        map = await deps.syncMap()
      } catch {
        map = undefined
      }
      resolved = resolveWindow(map ?? empty, windowTitle)
    }
    if (!resolved.entry) {
      const reason = resolved.reason === "ambiguous" ? "ambiguous-workspace" : "unknown-workspace"
      const label = typeof windowTitle === "string" && windowTitle.length > 0 ? windowTitle : "(no window title)"
      try {
        deps.notify("LaCode", `Rewrite skipped (${reason}) for window "${label}"`)
      } catch {
        // A broken notifier must not sink the rewrite.
      }
      return unchanged(transcript, reason)
    }
    const entry = resolved.entry

    // 2. Vocabulary is guidance only: a failed or empty load means no terms.
    let terms: string[] = []
    try {
      const loaded: VocabLoadResult | undefined = await deps.loadVocab(entry)
      if (loaded && Array.isArray(loaded.terms)) terms = loaded.terms
    } catch {
      terms = []
    }
    const prompt = buildRewritePrompt(transcript, terms)

    // 3. Build the ordered model attempts. The configured default is used
    // implicitly (no --model flag); fallbacks are explicit opencode-go ids.
    const cooling = async (model: string): Promise<boolean> => {
      try {
        return (await deps.isCooling(model)) === true
      } catch {
        return false
      }
    }
    let defaultModel: string | undefined
    try {
      const value = await deps.readDefaultModel()
      defaultModel = typeof value === "string" && value.length > 0 ? value : undefined
    } catch {
      defaultModel = undefined
    }

    const attempts: Array<{ model?: string }> = []
    if (defaultModel && !(await cooling(defaultModel))) {
      attempts.push({ model: undefined })
    }
    let fallbacks: string[] = []
    try {
      const list = await deps.openCodeGoModels()
      fallbacks = Array.isArray(list) ? list : []
    } catch {
      fallbacks = []
    }
    for (const model of fallbacks) {
      if (typeof model !== "string" || model.length === 0) continue
      if (defaultModel && model === defaultModel) continue
      if (await cooling(model)) continue
      attempts.push({ model })
    }
    if (attempts.length === 0) return unchanged(transcript, "no-model")

    // 4. Run the attempts under one total deadline.
    const now = typeof deps.now === "function" ? deps.now : Date.now
    const total = typeof deps.timeoutMs === "number" && Number.isFinite(deps.timeoutMs)
      ? deps.timeoutMs
      : DEFAULT_TOTAL_MS
    const deadline = now() + total
    let failureReason: VocabRewriteResult["reason"] = "error"

    for (const attempt of attempts) {
      const remaining = deadline - now()
      if (remaining <= MIN_REMAINING_MS) break
      let result: OpenCodeRunResult
      try {
        result = await deps.runOpenCode({
          prompt,
          model: attempt.model,
          dir: deps.scratchDir,
          timeoutMs: Math.min(remaining, MAX_ATTEMPT_MS),
        })
      } catch (error) {
        result = { ok: false, limit: false, error: String(error) }
      }
      if (result && result.ok === true && typeof result.text === "string" && result.text.trim().length > 0) {
        return { text: result.text, rewritten: true, workspace: entry }
      }
      if (result && result.ok === false) {
        if (result.limit === true) continue // try the next model
        return unchanged(transcript, indicatesTimeout(result.error) ? "timeout" : "error")
      }
      // An unexpected result shape is not a reason to keep looping.
      return unchanged(transcript, "error")
    }

    return unchanged(transcript, failureReason)
  } catch {
    // 5. Never throw out of the orchestrator.
    return unchanged(transcript, "error")
  }
}
