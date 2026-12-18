// Single source of truth for the repository context-map directory and the
// permission globs derived from it. The map is agent-agnostic: OpenCode's
// hook, Claude Code's lacode-context subagent, and instruction-driven
// portable agents all read and write the same files here.
// The literal ".opencode/context" must not appear anywhere else in src/ —
// tests/context-dir-test.mjs enforces it.
export const CONTEXT_DIR = ".lacode/context"
export const LEGACY_CONTEXT_DIR = ".opencode/context"
export const CONTEXT_DIR_GLOB = `${CONTEXT_DIR}/**`
export const CONTEXT_DIR_GLOB_ANY = `*/${CONTEXT_DIR}/**`
export const LEGACY_CONTEXT_DIR_GLOB = `${LEGACY_CONTEXT_DIR}/**`
export const LEGACY_CONTEXT_DIR_GLOB_ANY = `*/${LEGACY_CONTEXT_DIR}/**`
