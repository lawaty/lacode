// One-shot transcript rewrite orchestration.
//
// Pure lib module: no plugin export, all I/O through injected seams. It resolves
// the active VS Code workspace from the map, loads that workspace's vocabulary,
// builds the rewrite prompt and calls OpenCode with the configured default model
// first, then non-cooling pool fallbacks, under one total deadline.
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
  fallbackModels: () => Promise<string[]>
  readDefaultModel: () => Promise<string | undefined>
  isCooling: (model: string) => Promise<boolean>
  notify: (title: string, message: string) => void
  scratchDir: string
  timeoutMs?: number
  now?: () => number
}

export type VocabRewriteAttempt = {
  model?: string
  ok: boolean
  limit: boolean
  error?: string
  ms: number
}

export type VocabRewriteVocab = {
  terms: number
  source?: string
  path?: string
  stale?: boolean
}

export type VocabRewriteResult = {
  text: string
  rewritten: boolean
  reason?: "unknown-workspace" | "ambiguous-workspace" | "no-model" | "timeout" | "error"
  workspace?: WorkspaceEntry
  attempts: VocabRewriteAttempt[]
  vocab?: VocabRewriteVocab
  durationMs: number
}

const DEFAULT_TOTAL_MS = 25000
const MIN_REMAINING_MS = 1000
const MAX_ATTEMPT_MS = 20000

function unchanged(
  text: string,
  reason: VocabRewriteResult["reason"],
  attempts: VocabRewriteAttempt[],
  durationMs: number,
  vocab?: VocabRewriteVocab,
): VocabRewriteResult {
  return { text, rewritten: false, reason, attempts, vocab, durationMs }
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
  const now = typeof deps.now === "function" ? deps.now : Date.now
  const started = now()
  const attempts: VocabRewriteAttempt[] = []
  let vocab: VocabRewriteVocab | undefined
  const elapsed = () => now() - started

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
    const unresolvedReason: VocabRewriteResult["reason"] | undefined = !resolved.entry
      ? (resolved.reason === "ambiguous" ? "ambiguous-workspace" : "unknown-workspace")
      : undefined
    const entry = resolved.entry

    // 2. Vocabulary is guidance only: a failed or empty load means no terms.
    // Unknown/ambiguous windows still get a generic rewrite with no vocabulary.
    let terms: string[] = []
    if (entry) {
      try {
        const loaded: (VocabLoadResult & { path?: string; stale?: boolean }) | undefined = await deps.loadVocab(entry)
        if (loaded && Array.isArray(loaded.terms)) terms = loaded.terms
        vocab = {
          terms: terms.length,
          source: loaded?.source,
          path: typeof loaded?.path === "string" ? loaded.path : entry.vocab,
          stale: typeof loaded?.stale === "boolean" ? loaded.stale : undefined,
        }
      } catch {
        terms = []
        vocab = { terms: 0, source: "none", path: entry.vocab, stale: undefined }
      }
    } else {
      vocab = { terms: 0 }
    }
    const prompt = buildRewritePrompt(transcript, terms)

    // 3. Build the ordered model attempts. The configured default is used
    // implicitly (no --model flag); fallbacks are non-cooling pool models.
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

    const plan: Array<{ model?: string; isDefault: boolean }> = []
    if (defaultModel && !(await cooling(defaultModel))) {
      plan.push({ model: undefined, isDefault: true })
    }
    let fallbacks: string[] = []
    try {
      const list = await deps.fallbackModels()
      fallbacks = Array.isArray(list) ? list : []
    } catch {
      fallbacks = []
    }
    for (const model of fallbacks) {
      if (typeof model !== "string" || model.length === 0) continue
      if (defaultModel && model === defaultModel) continue
      if (await cooling(model)) continue
      plan.push({ model, isDefault: false })
    }
    if (plan.length === 0) return unchanged(transcript, unresolvedReason ?? "no-model", attempts, elapsed(), vocab)

    // 4. Run the attempts under one total deadline.
    const total = typeof deps.timeoutMs === "number" && Number.isFinite(deps.timeoutMs)
      ? deps.timeoutMs
      : DEFAULT_TOTAL_MS
    const deadline = now() + total
    let failureReason: VocabRewriteResult["reason"] = unresolvedReason ?? "error"

    for (const attempt of plan) {
      const remaining = deadline - now()
      if (remaining <= MIN_REMAINING_MS) break
      const attemptStarted = now()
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
      const ms = now() - attemptStarted
      const ok = !!(result && result.ok === true && typeof result.text === "string" && result.text.trim().length > 0)
      const limit = !!(result && result.ok === false && result.limit === true)
      const error = result && result.ok === false && typeof result.error === "string" ? result.error : undefined
      attempts.push({ model: attempt.model, ok, limit, error, ms })

      if (ok) {
        return {
          text: (result as { ok: true; text: string }).text,
          rewritten: true,
          reason: unresolvedReason,
          workspace: entry,
          attempts,
          vocab,
          durationMs: elapsed(),
        }
      }
      if (result && result.ok === false) {
        if (limit) continue // try the next model
        // A non-limit failure of the default attempt continues to the fallback
        // attempts; a non-limit failure of a fallback attempt still stops.
        if (attempt.isDefault) {
          if (!unresolvedReason) failureReason = indicatesTimeout(result.error) ? "timeout" : "error"
          continue
        }
        return unchanged(transcript, unresolvedReason ?? (indicatesTimeout(result.error) ? "timeout" : "error"), attempts, elapsed(), vocab)
      }
      // An unexpected result shape is not a reason to keep looping.
      return unchanged(transcript, unresolvedReason ?? "error", attempts, elapsed(), vocab)
    }

    return unchanged(transcript, failureReason, attempts, elapsed(), vocab)
  } catch {
    // 5. Never throw out of the orchestrator.
    return unchanged(transcript, "error", attempts, elapsed(), vocab)
  }
}
