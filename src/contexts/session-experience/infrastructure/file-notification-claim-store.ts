import { createHash } from "node:crypto"
import { mkdir, open, readFile, readdir, stat, unlink } from "node:fs/promises"
import { join } from "node:path"
import type { NotificationClaimStore } from "../application/ports.ts"

export class FileNotificationClaimStore implements NotificationClaimStore {
  private readonly onceDirectory: string
  private readonly completionDirectory: string
  private claimCount = 0

  constructor(stateDirectory: string) {
    this.onceDirectory = join(stateDirectory, "lacode-notification-claims", "once")
    this.completionDirectory = join(stateDirectory, "lacode-notification-claims", "completion")
  }

  private path(directory: string, key: string): string {
    const digest = createHash("sha256").update(key).digest("hex")
    return join(directory, digest + ".claim")
  }

  private async sweepExpiredOnceClaims(): Promise<void> {
    try {
      const entries = await readdir(this.onceDirectory)
      const now = Date.now()
      for (const entry of entries) {
        const path = join(this.onceDirectory, entry)
        try {
          const info = await stat(path)
          if (now - info.mtimeMs > 60_000) await unlink(path)
        } catch {
          // A concurrent process may have removed the claim.
        }
      }
    } catch {
      // The directory may not exist yet.
    }
  }

  private async claim(directory: string, key: string, ttlMs: number): Promise<boolean> {
    await mkdir(directory, { recursive: true })
    const path = this.path(directory, key)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await open(path, "wx", 0o600)
        try {
          await handle.writeFile(String(Date.now()))
        } finally {
          await handle.close()
        }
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
    const claimed = await this.claim(this.onceDirectory, key, ttlMs)
    this.claimCount++
    if (this.claimCount % 64 === 0) await this.sweepExpiredOnceClaims()
    return claimed
  }

  async releaseOnce(key: string): Promise<void> {
    await unlink(this.path(this.onceDirectory, key)).catch(() => undefined)
  }

  async claimCompletion(sessionID: string): Promise<boolean> {
    await mkdir(this.completionDirectory, { recursive: true })
    const path = this.path(this.completionDirectory, sessionID)
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const handle = await open(path, "wx", 0o600)
        try { await handle.writeFile("pending") } finally { await handle.close() }
        return true
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") return false
        try {
          if ((await readFile(path, "utf8")) === "done") return false
          const info = await stat(path)
          if (Date.now() - info.mtimeMs <= 30_000) return false
          await unlink(path)
        } catch {
          // Another process may have finalized or released the claim.
        }
      }
    }
    return false
  }

  async completeCompletion(sessionID: string): Promise<void> {
    const path = this.path(this.completionDirectory, sessionID)
    try {
      const handle = await open(path, "r+")
      try {
        await handle.truncate(0)
        await handle.writeFile("done")
      } finally {
        await handle.close()
      }
    } catch {
      // A concurrent new turn may already have released the pending claim.
    }
  }

  async releaseCompletion(sessionID: string): Promise<void> {
    await unlink(this.path(this.completionDirectory, sessionID)).catch(() => undefined)
  }
}
