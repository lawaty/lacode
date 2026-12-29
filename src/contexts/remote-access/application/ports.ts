import type { RemoteEndpoint } from "../domain/remote-endpoint.ts"

export type RemoteCommandResult = { ok: boolean; stdout: Buffer; stderr: string; timedOut: boolean }
export interface RemoteCommandTransport {
  execute(endpoint: RemoteEndpoint, command: string, options?: { timeoutMs?: number; maxOutputBytes?: number }): Promise<RemoteCommandResult>
}
