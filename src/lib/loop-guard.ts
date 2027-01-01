export const LOOP_WINDOW = 20
export const LOOP_NOVELTY_MAX = 3
export const LOOP_STEP_CEILING = 250

export type LoopTrip =
  | { kind: "loop"; sessionID: string; reason: string; distinct: number; window: number }
  | { kind: "step-ceiling"; sessionID: string; reason: string; steps: number }

type Session = {
  recent: string[]
  stepsSinceEdit: number
  totalSteps: number
}

export type LoopGuardState = {
  sessions: Map<string, Session>
  tripped: Set<string>
}

export function createLoopGuard(): LoopGuardState {
  return {
    sessions: new Map(),
    tripped: new Set(),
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
  return trip
}

export function noteCall(
  state: LoopGuardState,
  sessionID: string,
  tool: string,
  input: Record<string, unknown> | undefined,
): LoopTrip | null {
  if (!input || typeof input !== "object" || Object.keys(input).length === 0) return null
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
        reason: `repeating action pattern: ${distinct} distinct tool call(s) in last ${s.recent.length}`,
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
}

export function resetSession(state: LoopGuardState, sessionID: string): void {
  state.sessions.delete(sessionID)
  for (const key of Array.from(state.tripped)) {
    if (key.includes(`:${sessionID}:`)) state.tripped.delete(key)
  }
}
