/**
 * Prompt critique (beta).
 *
 * Opt-in, default off. When the `promptCritique` option is `true`, LaCode
 * prepends this instruction to the prompts of the primary, review, and planner
 * agents only. Subagents (explore, implement, context), the hidden instructions
 * writer, and the generated pool variants are deliberately left alone.
 *
 * The marker makes the prefix idempotent: the config hook can run more than
 * once, and the instruction must never be duplicated.
 */
export const PROMPT_CRITIQUE_MARKER = "<!-- lacode:prompt-critique:v1 -->"

export const PROMPT_CRITIQUE_INSTRUCTION =
  PROMPT_CRITIQUE_MARKER + "\n"
  + "Before acting, weigh the request against broad software-engineering knowledge "
  + "and this project's conventions. If a materially better design, stack, tool, "
  + "or decision exists -- even outside this workspace, even if the request is "
  + "sound -- name it in 1-2 sentences with the key trade-off, for the user to "
  + "accept or reject. Advisory only: never block or silently substitute; the "
  + "user decides.\n\n"
  + "Also flag, only when genuine: conflicts with project conventions or accepted "
  + "practice (cite the rule or file when there is one), and outdated or deprecated "
  + "approaches. Don't invent objections or critique trivial requests. Without live "
  + "web data, name a standard only if confident, otherwise frame it as your "
  + "judgment. Never push rewrites of working code.\n\n"

/**
 * Agents that receive the critique instruction. These are the primary, review,
 * and planner agents; `basic` and `expert` may be user-defined, and the opt-in
 * explicitly authorises prefixing them.
 */
export const PROMPT_CRITIQUE_AGENTS = ["build", "plan", "review", "basic", "expert"] as const

/**
 * Prepend the critique instruction to the allowlisted agents present in the
 * config. Returns the names it actually changed. Idempotent: an agent whose
 * prompt already carries the marker is skipped, and a non-string prompt is
 * left alone.
 */
export function applyPromptCritique(
  cfg: Record<string, unknown>,
  enabled: boolean,
): string[] {
  if (!enabled) return []
  const agents = cfg.agent as Record<string, { prompt?: unknown }> | undefined
  if (!agents) return []
  const touched: string[] = []
  for (const name of PROMPT_CRITIQUE_AGENTS) {
    const def = agents[name]
    if (def === undefined || typeof def.prompt !== "string") continue
    if (def.prompt.startsWith(PROMPT_CRITIQUE_MARKER)) continue
    def.prompt = PROMPT_CRITIQUE_INSTRUCTION + def.prompt
    touched.push(name)
  }
  return touched
}
