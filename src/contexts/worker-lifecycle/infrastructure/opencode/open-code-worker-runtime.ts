import type { PluginInput } from "@opencode-ai/plugin"
import type { RuntimeWorkerControl } from "../../application/ports.ts"
import type { WorkerReference } from "../../domain/worker.ts"

type Client = PluginInput["client"]

export class OpenCodeWorkerRuntime implements RuntimeWorkerControl {
  constructor(private client: Client, private directory: string) {}
  async stop(reference: WorkerReference): Promise<{ stopped: boolean; detail?: string }> {
    if (reference.runtime !== "opencode") throw new Error(`Unsupported worker runtime: ${reference.runtime}`)
    const result = await this.client.session.abort({
      path: { id: reference.sessionHandle },
      query: { directory: this.directory },
    })
    if (result.error) throw result.error
    return result.data
      ? { stopped: true }
      : { stopped: false, detail: "OpenCode did not confirm that the session was aborted." }
  }
}
