import type { RemoteEndpoint } from "../domain/remote-endpoint.ts"
import type { RemoteNotificationCommand } from "../domain/remote-notification.ts"

export type RemoteCommand = "clipboard-image" | RemoteNotificationCommand\nexport type RemoteCommandResult = { ok: boolean; stdout: Buffer; stderr: string; timedOut: boolean }
export interface RemoteCommandTransport {
  execute(endpoint: RemoteEndpoint, command: RemoteCommand, options?: { timeoutMs?: number; maxOutputBytes?: number }): Promise<RemoteCommandResult>
}
