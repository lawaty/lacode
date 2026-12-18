import { createOpencodeClient } from "@opencode-ai/sdk/v2/client"

export const AUTO_REJECTED_QUESTIONS: Set<string> = new Set()

const MAX_TRACKED = 500

function remember(requestID: string) {
  if (!requestID) return
  if (AUTO_REJECTED_QUESTIONS.has(requestID)) AUTO_REJECTED_QUESTIONS.delete(requestID)
  AUTO_REJECTED_QUESTIONS.add(requestID)
  while (AUTO_REJECTED_QUESTIONS.size > MAX_TRACKED) {
    const oldest = AUTO_REJECTED_QUESTIONS.values().next().value
    if (oldest === undefined) break
    AUTO_REJECTED_QUESTIONS.delete(oldest)
  }
}

export function isAutoRejectedQuestion(requestID: string): boolean {
  return typeof requestID === "string" && requestID.length > 0 && AUTO_REJECTED_QUESTIONS.has(requestID)
}

export type SessionLookupClient = {
  session: {
    get: (args: any) => Promise<any>
  }
}

type SessionInfoLike = {
  id?: string
  parentID?: string
}

function sessionInfo(result: any): SessionInfoLike | undefined {
  const data = result?.data ?? result
  if (!data || typeof data !== "object") return undefined
  // session.get may return the session directly or wrapped; accept both
  if (typeof data.id === "string" || typeof data.parentID === "string") return data as SessionInfoLike
  const nested = data.session
  if (nested && typeof nested === "object" && (typeof nested.id === "string" || typeof nested.parentID === "string")) {
    return nested as SessionInfoLike
  }
  return undefined
}

export async function isNestedSession(client: SessionLookupClient, sessionID: string): Promise<boolean> {
  if (!client || typeof sessionID !== "string" || !sessionID) return false
  try {
    let current = sessionID
    let depth = 0
    // Cap at 3 hops total.
    for (let hop = 0; hop < 3; hop++) {
      const res = await client.session.get({ path: { id: current } })
      const info = sessionInfo(res)
      if (!info) return false
      const parentID = typeof info.parentID === "string" && info.parentID ? info.parentID : undefined
      if (depth === 0) {
        // Asking session
        if (!parentID) return false
        depth = 1
        current = parentID
        continue
      }
      // depth === 1 means we fetched the parent of the asking session.
      // If this parent has a parent, asking session is at depth >= 2.
      return !!parentID
    }
    return false
  } catch {
    return false
  }
}

export type QuestionRejector = (requestID: string) => Promise<boolean>

type RejectResult = {
  data?: unknown
  error?: unknown
  response?: { status?: number; ok?: boolean }
}

type RejectClient = {
  question?: {
    reject?: (args: { requestID: string }) => Promise<RejectResult>
  }
}

export function createQuestionRejector(
  serverUrl: string | undefined,
  log?: (message: string, extra?: unknown) => void | Promise<void>,
  factory?: (config: { baseUrl: string }) => any,
): QuestionRejector {
  let cached: RejectClient | undefined

  const getClient = (): RejectClient | undefined => {
    if (cached) return cached
    if (!serverUrl) return undefined
    const make = factory ?? ((config: { baseUrl: string }) => createOpencodeClient(config))
    cached = make({ baseUrl: serverUrl }) as RejectClient
    return cached
  }

  const writeLog = async (message: string, extra?: unknown) => {
    if (!log) return
    try {
      await log(message, extra)
    } catch {
      // Logging must never block rejection.
    }
  }

  return async (requestID: string): Promise<boolean> => {
    if (!serverUrl || typeof requestID !== "string" || !requestID) return false
    try {
      const client = getClient()
      const reject = client?.question?.reject
      if (typeof reject !== "function") {
        await writeLog("question.reject unavailable on client", { requestID })
        return false
      }
      const result = await reject({ requestID })
      const status = result?.response?.status
      if (status === 404) {
        await writeLog("question.reject: request already answered (404)", { requestID })
        return false
      }
      if (result?.error) {
        const errStatus = (result.error as any)?.status ?? status
        if (errStatus === 404) {
          await writeLog("question.reject: request already answered (404)", { requestID })
          return false
        }
        await writeLog("question.reject failed", { requestID, status, error: result.error })
        return false
      }
      if (status !== undefined && status >= 400) {
        await writeLog("question.reject failed", { requestID, status })
        return false
      }
      remember(requestID)
      return true
    } catch (error) {
      const status = (error as any)?.status ?? (error as any)?.response?.status
      if (status === 404) {
        await writeLog("question.reject: request already answered (404)", { requestID })
        return false
      }
      await writeLog("question.reject failed", {
        requestID,
        error: error instanceof Error ? error.message : String(error),
        status,
      })
      return false
    }
  }
}
