export type ActionObservation = { workerId: string; callId: string; tool: string; input: unknown; outputFingerprint?: string; completed: boolean }
export type ActionSignature = { tool: string; argumentsFingerprint: string; outputFingerprint?: string }

const REDACT = /token|secret|password|authorization|api.?key|credential/i
function canonical(value: unknown, depth = 0): unknown {
  if (depth > 6) return "[depth-limited]"
  if (value === null || typeof value === "boolean" || typeof value === "number") return value
  if (typeof value === "string") return value.slice(0, 512).replace(/(Bearer\s+)[A-Za-z0-9._~+\/-]+/gi, "$1[redacted]").replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,})\b/g, "[redacted]")
  if (Array.isArray(value)) return value.slice(0, 80).map(v => canonical(v, depth + 1))
  if (typeof value === "object") return Object.fromEntries(Object.entries(value as Record<string, unknown>).sort(([a],[b]) => a.localeCompare(b)).slice(0,80).map(([k,v]) => [k, REDACT.test(k) ? "[redacted]" : canonical(v,depth+1)]))
  return typeof value
}
export const fingerprint = (value: unknown) => JSON.stringify(canonical(value))
export function actionSignature(action: ActionObservation): ActionSignature {
  return { tool: action.tool, argumentsFingerprint: fingerprint(action.input), ...(action.outputFingerprint === undefined ? {} : { outputFingerprint: action.outputFingerprint }) }
}
