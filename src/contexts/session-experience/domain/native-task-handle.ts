/** Extract native Task identity from a completed/running tool part without relying on one SDK version. */
 *  1. part.state.metadata.sessionId (non-empty string) -> childSessionID
 *  2. else if part.state.output is a string: parse `task id="..."` (taskID) and
 *     the first `ses_...` (childSessionID); also check part.state.input for
 *     task_id / sessionId.
 *  3. else if fallbackChildSessionID is non-empty -> childSessionID
 *  4. also detect taskID from part.state.input.task_id or part.state.metadata.taskId
 *
 * Returns an empty object when nothing is found.
 */
export function extractTaskHandle(
  part: unknown,
  fallbackChildSessionID?: string,
): { taskID?: string; childSessionID?: string } {
  const result: { taskID?: string; childSessionID?: string } = {}
  const state = (part as { state?: unknown } | undefined)?.state
  if (!state || typeof state !== "object") {
    if (fallbackChildSessionID) result.childSessionID = fallbackChildSessionID
    return result
  }
  const metadata = (state as Record<string, unknown>).metadata
  const input = (state as Record<string, unknown>).input
  const output = (state as Record<string, unknown>).output

  // ① metadata.sessionId -> childSessionID
  const metaSessionId = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>).sessionId : undefined
  if (typeof metaSessionId === "string" && metaSessionId.length > 0) {
    result.childSessionID = metaSessionId
  } else if (typeof output === "string") {
    // ② output parsing
    const taskMatch = output.match(/task id="([A-Za-z0-9_.-]+)"/)
    if (taskMatch) result.taskID = taskMatch[1]
    const sesMatch = output.match(/ses_[A-Za-z0-9]+/)
    if (sesMatch) result.childSessionID = sesMatch[0]
    if (input && typeof input === "object") {
      const inputSessionId = (input as Record<string, unknown>).sessionId
      if (typeof inputSessionId === "string" && inputSessionId.length > 0 && !result.childSessionID) {
        result.childSessionID = inputSessionId
      }
    }
  } else if (fallbackChildSessionID) {
    // ③ fallback child session id
    result.childSessionID = fallbackChildSessionID
  }

  // ④ also detect taskID from input.task_id or metadata.taskId when present
  if (!result.taskID) {
    const inputTaskId = input && typeof input === "object" ? (input as Record<string, unknown>).task_id : undefined
    if (typeof inputTaskId === "string" && inputTaskId.length > 0) result.taskID = inputTaskId
  }
  if (!result.taskID) {
    const metaTaskId = metadata && typeof metadata === "object" ? (metadata as Record<string, unknown>).taskId : undefined
    if (typeof metaTaskId === "string" && metaTaskId.length > 0) result.taskID = metaTaskId
  }

  return result
}

/** Truncate text to a max length, appending a suffix when cut. */
function truncateText(s: string, max: number, suffix: string): string {