import { createHash } from "node:crypto"
import { mkdir, open, stat, unlink } from "node:fs/promises"
import { join } from "node:path"

export interface NotificationClaimStore {
  claimOnce(key: string, ttlMs?: number): Promise<boolean>
  releaseOnce(key: string): Promise<void>
  claimCompletion(sessionID: string): Promise<boolean>
  releaseCompletion(sessionID: string): Promise<void>
}

export class FileNotificationClaimStore implements NotificationClaimStore {
  private readonly directory: string

  constructor(stateDirectory: string) {
    this.directory = join(stateDirectory, "lacode-notification-claims")
  }

  private path(key: string): string {
    const digest = createHash("sha256").update(key).digest("hex")
    return join(this.directory, digest + ".claim")
  }

  private async claim(key: string, ttlMs: number): Promise<boolean> {
    await mkdir(this.directory, { recursive: true })
    const path = this.path(key)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await open(path, "wx", 0o600)
        await handle.writeFile(String(Date.now()))
        await handle.close()
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false
        if (!Number.isFinite(ttlMs)) return false
        try {
          const info = await stat(path)
          if (Date.now() - info.mtimeMs <= ttlMs) return false
          await unlink(path)
        } catch {
          // The competing process may have released it; retry once.
        }
      }
    }
    return false
  }

  async claimOnce(key: string, ttlMs = 5_000): Promise<boolean> {
    return this.claim("once:" + key, ttlMs)
  }

  async releaseOnce(key: string): Promise<void> {
    await unlink(this.path("once:" + key)).catch(() => undefined)
  }

  async claimCompletion(sessionID: string): Promise<boolean> {
    return this.claim("completion:" + sessionID, Number.POSITIVE_INFINITY)
  }

  async releaseCompletion(sessionID: string): Promise<void> {
    await unlink(this.path("completion:" + sessionID)).catch(() => undefined)
  }
}
