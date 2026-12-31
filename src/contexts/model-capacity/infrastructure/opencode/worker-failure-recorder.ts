import type { createModelCapacity } from "../../application/create-model-capacity.ts"
import type { ModelFailureKind } from "../../domain/quota.ts"
import type { FailureCause } from "../../../worker-lifecycle/domain/failure-recurrence.ts"

type Capacity = Awaited<ReturnType<typeof createModelCapacity>>

export function createWorkerFailureRecorder(capacity: Capacity) {
  return async (model: string, cause: FailureCause, reason: string, slotIndex?: number): Promise<void> => {
    const detail = reason.toLowerCase()
    const kind: ModelFailureKind | undefined = cause === "rate-limit" ? "rate-limit"
      : cause === "quota-exhausted" ? (/daily|per.?day|day limit/.test(detail) ? "daily-quota" : "quota")
      : cause === "provider-error" ? (/http 401|http 403|unauthorized|authentication|invalid api key|forbidden/.test(detail) ? "auth"
        : /model.*not found|unknown model/.test(detail) ? "model-missing"
        : /context length|context window|too many tokens/.test(detail) ? "context-overflow" : "provider-error")
      : cause === "no-capacity" ? "unavailable"
      : cause === "timeout" ? "timeout"
      : cause === "empty-response" ? "empty-response"
      : cause === "unknown" ? "unknown" : undefined
    if (kind) await capacity.recordFailure({ model, slotIndex, kind, reason })
  }
}
