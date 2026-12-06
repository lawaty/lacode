// Real dependency bundle for the one-shot transcript rewrite.
//
// `vocab-rewrite.ts` is a pure orchestrator: every I/O seam is injected. This
// module is the production wiring -- it binds each seam to its real
// implementation so the CLI can call `rewriteTranscript` without fakes. It is a
// plain lib module (no plugin export) and is bundled into `dist/lacode.js` by
// `scripts/build.mjs` through the CLI's static import.
//
// Construction never throws: a missing scratch dir, a broken notifier or an
// unreadable config all degrade to a usable deps object. The async seams may
// still reject at call time, but the orchestrator already treats every one of
// those as a result rather than an exception.

import { spawn } from "node:child_process"
import { mkdirSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import type { VocabRewriteDeps } from "./vocab-rewrite.ts"
import { readWorkspaceMap, workspaceMapPath } from "./workspace-map.ts"
import { syncWorkspaces } from "./workspaces-cli.ts"
import { loadWorkspaceVocabulary } from "./vocab-cache.ts"
import { runOpenCode } from "./opencode-run.ts"
import { isCooling, poolFallbackModels } from "./model-fallback.ts"

const TIMEOUT_MS = 25000

function scratchRoot(): string {
  try {
    const base = process.env.XDG_STATE_HOME ?? join(homedir(), ".local", "state")
    return join(base, "lacode", "rewrite-scratch")
  } catch {
    // homedir() can fail in a stripped environment; a cwd-relative scratch is
    // still a usable directory and, crucially, construction does not throw.
    return join(process.cwd(), ".lacode-rewrite-scratch")
  }
}

/**
 * A notifier that never touches stdout and never throws. A clear line goes to
 * stderr; the desktop delivery is a detached, unref'd `lacode notify` with all
 * stdio ignored, so a sleeping or absent desktop cannot block the rewrite.
 */
function makeNotify(): (title: string, message: string) => void {
  return (title: string, message: string): void => {
    try {
      console.error(`lacode: ${title}: ${message}`)
    } catch {
      // stderr is best effort too; never let a notifier sink the caller.
    }
    try {
      const child = spawn(
        "lacode",
        ["notify", title, message, "normal", "dialog-warning", "error"],
        { detached: true, stdio: "ignore" },
      )
      child.on("error", () => {})
      child.unref()
    } catch {
      // spawn refused (no binary, bad args): fire-and-forget stays silent.
    }
  }
}

export function defaultVocabRewriteDeps(opts?: { model?: string }): VocabRewriteDeps {
  const scratchDir = scratchRoot()
  try {
    mkdirSync(scratchDir, { recursive: true })
  } catch {
    // A missing scratch dir is reported by the runner as a failed attempt; it
    // is not a reason to fail construction.
  }

  return {
    loadMap: () => readWorkspaceMap(workspaceMapPath()),
    syncMap: () => syncWorkspaces(),
    loadVocab: (entry) => loadWorkspaceVocabulary(entry),
    runOpenCode,
    fallbackModels: poolFallbackModels,
    isCooling,
    // An explicit --model wins; otherwise the orchestration uses OpenCode's
    // implicit default (no --model flag) and falls back to opencode-go on a limit.
    readDefaultModel: async () => opts?.model,
    notify: makeNotify(),
    scratchDir,
    timeoutMs: TIMEOUT_MS,
  }
}
