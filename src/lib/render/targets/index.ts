import { generic } from "./generic.ts"
import { claudeCode } from "./claude-code.ts"
import { codex } from "./codex.ts"
import { copilot } from "./copilot.ts"
import { antigravity } from "./antigravity.ts"
import { openCode } from "./opencode.ts"

export const TARGETS: Record<string, RenderTarget> = {
  generic,
  "claude-code": claudeCode,
  codex,
  copilot,
  antigravity,
  opencode: openCode,
}

export function listTargetIds(): string[] {
  return Object.keys(TARGETS)
}
