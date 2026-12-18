import { existsSync } from "node:fs"
import { join } from "node:path"
import { CONTEXT_DIR, LEGACY_CONTEXT_DIR } from "./context-dir.ts"

// Read-only resolution for consumers that must keep working on a project
// that still has only the pre-rename legacy context map.
// Prefer the current dir; fall back to legacy when only legacy exists;
// default to the current dir when neither exists (fresh project).
export function resolveContextDir(root: string): string {
  const next = join(root, CONTEXT_DIR)
  if (existsSync(next)) return CONTEXT_DIR
  const legacy = join(root, LEGACY_CONTEXT_DIR)
  if (existsSync(legacy)) return LEGACY_CONTEXT_DIR
  return CONTEXT_DIR
}

export function resolveVocabPath(root: string): string {
  return join(root, resolveContextDir(root), "vocab.md")
}
