export type SessionExperiencePreferences = {
  notifications: boolean
  includeWorkerOutput: boolean
  maxOutputCharacters: number
}
export const DEFAULT_SESSION_EXPERIENCE_PREFERENCES: Readonly<SessionExperiencePreferences> = {
  notifications: true,
  includeWorkerOutput: true,
  maxOutputCharacters: 16_000,
}
export function normalizePreferences(input: Partial<SessionExperiencePreferences> = {}): SessionExperiencePreferences {
  return {
    notifications: input.notifications ?? DEFAULT_SESSION_EXPERIENCE_PREFERENCES.notifications,
    includeWorkerOutput: input.includeWorkerOutput ?? DEFAULT_SESSION_EXPERIENCE_PREFERENCES.includeWorkerOutput,
    maxOutputCharacters: Number.isInteger(input.maxOutputCharacters) && input.maxOutputCharacters! >= 0
      ? Math.min(input.maxOutputCharacters!, 64_000)
      : DEFAULT_SESSION_EXPERIENCE_PREFERENCES.maxOutputCharacters,
  }
}
