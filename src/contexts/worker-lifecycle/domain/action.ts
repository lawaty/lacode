export type ActionObservation = {
  workerId: string
  callId: string
  tool: string
  input: unknown
  outputFingerprint?: string
  completed: boolean
}
export type ActionSignature = { tool: string; argumentsFingerprint: string; outputFingerprint?: string }

const SENSITIVE_KEY = /token|secret|password|authorization|api.?key|credential|cookie/i
const SENSITIVE_VALUE = [
  /(Bearer\\s+)[A-Za-z0-9._~+\\/-]+/gi,
  /\\b(?:sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9]{20,}|xox[baprs]-[A-Za-z0-9-]{10,})\\b/g,
  /((?:api[_-]?key|access[_-]?token|client[_-]?secret)\\s*[:=]\\s*)[^\\s,;]+/gi,
]
function canonical(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[depth-limited]"
  if (value === null || typeof value === "boolean" || typeof value === "number") return value
  if (typeof value === "string") {
    let safe = value.slice(0, 2048)
    for (const pattern of SENSITIVE_VALUE) safe = safe.replace(pattern, "$1[redacted]")
    return safe
  }
  if (Array.isArray(value)) return value.slice(0, 100).map(item => canonical(item, depth + 1))
  if (typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .slice(0, 100)
        .map(([key, item]) => [key, SENSITIVE_KEY.test(key) ? "[redacted]" : canonical(item, depth + 1)]),
    )
  }
  return typeof value
}

/** Stable non-cryptographic digest for equality checks; raw tool arguments are never persisted. */
export function fingerprint(value: unknown): string {
  const input = JSON.stringify(canonical(value))
  let hash = 0xcbf29ce484222325n
  for (let i = 0; i < input.length; i++) {
    hash ^= BigInt(input.charCodeAt(i))
    hash = BigInt.asUintN(64, hash * 0x100000001b3n)
  }
  return hash.toString(16).padStart(16, "0")
}
export function actionSignature(action: ActionObservation): ActionSignature {
  return {
    tool: action.tool,
    argumentsFingerprint: fingerprint(action.input),
    ...(action.outputFingerprint === undefined ? {} : { outputFingerprint: fingerprint(action.outputFingerprint) }),
  }
}
