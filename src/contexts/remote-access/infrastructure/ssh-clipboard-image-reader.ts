import type { RemoteClipboardImageReader } from "../../clipboard/application/ports.ts"
import { fetchRemoteClipboard } from "../application/fetch-remote-clipboard.ts"
import type { RemoteEndpoint } from "../domain/remote-endpoint.ts"
import type { RemoteCommandTransport } from "../application/ports.ts"

export class SshClipboardImageReader implements RemoteClipboardImageReader {
  constructor(
    private readonly endpoint: RemoteEndpoint,
    private readonly transport: RemoteCommandTransport,
    private readonly maxBytes = 4 * 1024 * 1024,
  ) {}
  async readImage(): Promise<Buffer | null> {
    const result = await fetchRemoteClipboard({ endpoint: this.endpoint, transport: this.transport, maxBytes: this.maxBytes })
    return result.ok ? result.bytes : null
  }
}
