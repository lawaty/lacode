import type { Worker } from "../../worker-lifecycle/domain/worker.ts"
import type { SessionExperiencePreferences } from "../domain/preferences.ts"

export interface NotificationWorkerPort {
  list(): Promise<Worker[]>
  findBySession(sessionId: string): Promise<Worker | undefined>
  markAttempt(workerId: string): Promise<void>
  markNotified(workerId: string): Promise<void>
  resumeForChildResult(workerId: string): Promise<void>
  waitForChild(workerId: string, reason: string): Promise<void>
}
export interface NotificationRuntime {
  isBusy(sessionId: string): Promise<boolean>
  parentText(sessionId: string): Promise<string>
  workerOutput(sessionId: string, maxCharacters: number): Promise<string>
  send(input: { sessionId: string; agent: string; variant?: string; text: string }): Promise<void>
}
export interface PreferenceRepository {
  read(): Promise<Partial<SessionExperiencePreferences> | undefined>
  write(value: SessionExperiencePreferences): Promise<void>
}

export interface DesktopNotificationPort {
  send(input: { title: string; message: string; urgency: "low" | "normal" | "critical" }): Promise<boolean>
}

export interface NotificationClaimStore {
  claimOnce(key: string, ttlMs?: number): Promise<boolean>
  releaseOnce(key: string): Promise<void>
  claimCompletion(sessionID: string): Promise<boolean>
  completeCompletion(sessionID: string): Promise<void>
  releaseCompletion(sessionID: string): Promise<void>
}
