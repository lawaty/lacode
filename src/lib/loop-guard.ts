export const LOOP_WINDOW = 20
export const LOOP_NOVELTY_MAX = 3
export const LOOP_STEP_CEILING = 250
export const FAILURE_STREAK_TRIP = 2

export type LoopTrip =
  | { kind: "loop"; sessionID: string; reason: string; distinct: number; window: number }
  | { kind: "step-ceiling"; sessionID: string; reason: string; steps: number }
  | {
      kind: "failure-streak"
      sessionID: string
      reason: string
      provider: string
      cause: string
      count: number
      key: string
    }

type Session = {
  recent: string[]
  stepsSinceEdit: number
  totalSteps: number
}

type FailureState = {
  count: number
  lastCause: string
  lastProvider: string
  parentID: string
}

export type LoopGuardState = {
  sessions: Map<string, Session>
  failures: Map<string, FailureState> // key = parent\0provider\0cause
  lastFailureByParentProvider: Map<string, string> // key parent\0provider -> failure key
  tripped: Set<string>
  blockedParents: Set<string>
}

export function createLoopGuard(): LoopGuardState {
  return {
    sessions: new Map(),
    failures: new Map(),
    lastFailureByParentProvider: new Map(),
    tripped: new Set(),
    blockedParents: new Set(),
  }
}

function session(state: LoopGuardState, id: string): Session {
  let s = state.sessions.get(id)
  if (!s) {
    s = { recent: [], stepsSinceEdit: 0, totalSteps: 0 }
    state.sessions.set(id, s)
  }
  return s
}

function stable(value: unknown): string {
  if (value === null || value === undefined) return ""
  if (typeof value === "string") return value
  if (typeof value === "number" || typeof value === "boolean") return String(value)
  if (Array.isArray(value)) return `[${value.map(stable).join(",")}]`
  if (typeof value === "object") {
    const obj = value as Record<string, unknown>
    const keys = Object.keys(obj).sort()
    return `{${keys.map((k) => `${k}:${stable(obj[k])}`).join(",")}}`
  }
  return String(value)
}

export function taskSignature(input: Record<string, unknown> | undefined): string {
  const i = input ?? {}
  // Exclude free-text prompt/description; keep routing/identity fields only.
  const pick: Record<string, unknown> = {}
  if (i.subagent_type !== undefined) pick.subagent_type = i.subagent_type
  if (i.task_id !== undefined) pick.task_id = i.task_id
  if (i.command !== undefined) pick.command = i.command
  return `task:${stable(pick)}`
}

export function toolSignature(tool: string, input: Record<string, unknown> | undefined): string {
  const name = (tool || "").trim().toLowerCase()
  if (name === "task") return taskSignature(input)
  const i = input ?? {}
  if (name === "bash") return `bash:${stable(i.command)}\0${stable(i.workdir)}`
  if (name === "edit") return `edit:${stable(i.filePath)}\0${stable(i.oldString)}\0${stable(i.newString)}`
  if (name === "write") return `write:${stable(i.filePath)}\0${stable(i.content)}`
  return `${name}:${stable(i)}`
}

export function isEditTool(tool: string): boolean {
  const name = (tool || "").trim().toLowerCase()
  return name === "edit" || name === "write" || name === "apply_patch" || name === "patch" || name === "multiedit"
}

function tripOnce(state: LoopGuardState, trip: LoopTrip): LoopTrip | null {
  const key = `${trip.kind}:${trip.sessionID}:${trip.reason}`
  if (state.tripped.has(key)) return null
  state.tripped.add(key)
  if (trip.kind === "failure-streak") state.blockedParents.add(trip.sessionID)
  return trip
}

export function noteCall(
  state: LoopGuardState,
  sessionID: string,
  tool: string,
  input: Record<string, unknown> | undefined,
): LoopTrip | null {
  const s = session(state, sessionID)
  const sig = toolSignature(tool, input)
  s.recent.push(sig)
  if (s.recent.length > LOOP_WINDOW) s.recent.shift()
  s.totalSteps += 1
  s.stepsSinceEdit += 1

  if (s.recent.length >= LOOP_WINDOW) {
    const distinct = new Set(s.recent).size
    if (distinct <= LOOP_NOVELTY_MAX) {
      return tripOnce(state, {
        kind: "loop",
        sessionID,
        reason: `repeating action pattern: ${distinct} distinct tool call(s) in last ${s.recent.length} with no successful edit`,
        distinct,
        window: s.recent.length,
      })
    }
  }

  if (s.stepsSinceEdit >= LOOP_STEP_CEILING) {
    return tripOnce(state, {
      kind: "step-ceiling",
      sessionID,
      reason: `step ceiling reached: ${s.stepsSinceEdit} tool calls without a successful edit`,
      steps: s.stepsSinceEdit,
    })
  }

  return null
}

export function noteToolResult(state: LoopGuardState, sessionID: string, tool: string, ok: boolean): void {
  if (!ok) return
  if (!isEditTool(tool)) return
  const s = session(state, sessionID)
  s.stepsSinceEdit = 0
  s.recent = [] // successful edit means progress; reset novelty window
}

function failureKey(parentID: string, provider: string, cause: string): string {
  return `${parentID}\0${provider}\0${cause}`
}

function parentProviderKey(parentID: string, provider: string): string {
  return `${parentID}\0${provider}`
}

export function noteFailure(
  state: LoopGuardState,
  parentID: string,
  provider: string,
  cause: string,
): LoopTrip | null {
  if (!parentID || !provider || !cause) return null
  const key = failureKey(parentID, provider, cause)
  const pp = parentProviderKey(parentID, provider)
  const last = state.lastFailureByParentProvider.get(pp)
  // Back-to-back rule: a different failure for same parent+provider resets this provider streak.
  if (last && last !== key) {
    state.failures.delete(last)
  }
  state.lastFailureByParentProvider.set(pp, key)

  const prev = state.failures.get(key)
  const count = (prev?.count ?? 0) + 1
  state.failures.set(key, { count, lastCause: cause, lastProvider: provider, parentID })
  if (count >= FAILURE_STREAK_TRIP) {
    return tripOnce(state, {
      kind: "failure-streak",
      sessionID: parentID,
      reason: `recurring failure: ${cause} (${provider}) repeated ${count} times back-to-back`,
      provider,
      cause,
      count,
      key,
    })
  }
  return null
}

export function noteProviderSuccess(state: LoopGuardState, parentID: string, provider: string): void {
  if (!parentID || !provider) return
  const pp = parentProviderKey(parentID, provider)
  const last = state.lastFailureByParentProvider.get(pp)
  if (last) {
    state.failures.delete(last)
    state.lastFailureByParentProvider.delete(pp)
  }
  // Also clear any failure records for this parent+provider (defensive).
  for (const [key, value] of state.failures.entries()) {
    if (value.parentID === parentID && value.lastProvider === provider) state.failures.delete(key)
  }
}

export function isParentBlocked(state: LoopGuardState, parentID: string): string | undefined {
  if (!state.blockedParents.has(parentID)) return undefined
  for (const t of state.tripped) {
    if (t.startsWith("failure-streak:" + parentID + ":")) return t.slice(("failure-streak:" + parentID + ":").length)
  }
  return "recurring failure"
}

export function resetSession(state: LoopGuardState, sessionID: string): void {
  state.sessions.delete(sessionID)
}
