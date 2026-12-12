// Strip non-portable reasoning provenance before a chat request is sent.
//
// A subagent (or any session resumed on a different model) replays assistant
// history that was produced by another model. opencode/AI-SDK then refuses to
// carry that reasoning across protocols:
//
//   messages[2].reasoning_details: cannot preserve this message field across
//   protocols; stateful assistant history requires matching provider_metadata
//
// Provider-level matching is not enough: two models on the same provider still
// have different metadata. This transform removes reasoning parts (and any
// reasoning/provider-metadata fields) from assistant messages whose model does
// not match the model that is about to answer -- inferred from the last user
// message's `model`, which opencode sets to the target model. The current
// model's own reasoning is left untouched, so normal continuity is preserved.
//
// Pooled targets strip ALL reasoning (including same-model), because
// opencode's `interleaved` emission adds `reasoning_details` even when the
// reasoning is empty, and the gateway rejects that too.

type ModelRef = { providerID?: string; modelID?: string }

type ReasoningPart = {
  type?: string
  metadata?: Record<string, unknown>
  [key: string]: unknown
}

type ReasoningMessage = {
  info?: {
    role?: string
    providerID?: string
    modelID?: string
    model?: ModelRef
    metadata?: Record<string, unknown>
    [key: string]: unknown
  }
  parts?: ReasoningPart[]
}

const NON_PORTABLE_KEYS = ["reasoning_details", "reasoningDetails", "provider_metadata", "providerMetadata"]

function stripProvenance(target: Record<string, unknown> | undefined): number {
  if (!target || typeof target !== "object") return 0
  let removed = 0
  for (const key of NON_PORTABLE_KEYS) {
    if (key in target) {
      try {
        delete target[key]
        removed++
      } catch {
        /* frozen object: leave it */
      }
    }
  }
  return removed
}

/**
 * Remove reasoning provenance from assistant messages produced by a model other
 * than the target one. Returns the number of fields/parts removed (for tests).
 */
export function stripForeignReasoning(
  messages: ReasoningMessage[],
  isPooledTarget?: (providerID: string, modelID: string) => boolean,
): number {
  if (!Array.isArray(messages)) return 0
  // The last user message names the model that will answer this request.
  let target: ModelRef | undefined
  for (const message of messages) {
    const model = message?.info?.model
    if (message?.info?.role === "user" && model?.providerID && model?.modelID) target = model
  }
  const stripAll = !!(target?.providerID && target?.modelID && isPooledTarget?.(target.providerID, target.modelID))
  let removed = 0
  for (const message of messages) {
    if (message?.info?.role !== "assistant") continue
    const sameModel =
      !!target?.providerID &&
      !!target?.modelID &&
      message.info.providerID === target.providerID &&
      message.info.modelID === target.modelID
    if (sameModel && !stripAll) continue
    removed += stripProvenance(message.info as Record<string, unknown> | undefined)
    removed += stripProvenance(message.info?.metadata)
    const parts = Array.isArray(message.parts) ? message.parts : []
    const kept: ReasoningPart[] = []
    for (const part of parts) {
      removed += stripProvenance(part as unknown as Record<string, unknown>)
      removed += stripProvenance(part?.metadata)
      removed += stripProvenance((part as any)?.state?.metadata)
      if (part?.type === "reasoning") {
        removed++
        continue
      }
      kept.push(part)
    }
    message.parts = kept
  }
  return removed
}

export function interleavedFieldOf(model: unknown): string | undefined {
  const caps = (model as any)?.capabilities
  const interleaved = caps?.interleaved
  if (typeof interleaved === "string") return interleaved
  if (interleaved && typeof interleaved === "object" && typeof (interleaved as any).field === "string") return (interleaved as any).field
  return undefined
}

export function neutralizeInterleaved(model: unknown): string | undefined {
  const field = interleavedFieldOf(model)
  if (!field || field === "reasoning_content") return undefined
  const caps = (model as any)?.capabilities
  if (!caps || typeof caps !== "object") return undefined
  try {
    caps.interleaved = false
  } catch {
    return undefined
  }
  return field
}
