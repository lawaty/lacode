import type { Plugin } from "@opencode-ai/plugin"
import { createWorkerLifecycle } from "./contexts/worker-lifecycle/application/create-worker-lifecycle.ts"

const LaCode: Plugin = async ({ client }) => {
  const lifecycle = createWorkerLifecycle()
  await client.app.log({ body: { service: "lacode", level: "info", message: "LaCode greenfield core initialized" } }).catch(() => undefined)
  return { event: async () => { void lifecycle } }
}
export default LaCode
