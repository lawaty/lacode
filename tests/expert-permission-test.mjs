import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { agentPoolHooks } from "../src/plugins/agent-pool.ts"
import { shippedConfig } from "./fixtures/config.mjs"
import assert from "node:assert/strict"

const HERE = dirname(fileURLToPath(import.meta.url))

const dir = mkdtempSync(join(tmpdir(), "expert-permission-test-"))
const hooks = await agentPoolHooks(
  { client: { app: { log: async () => {} }, session: { abort: async () => {} } }, serverUrl: undefined, directory: HERE },
  {
    id: "expert-permission-test",
    dir,
    reapMs: 60000,
    probeMs: 0,
    watchMs: 0,
    expiryMs: 0,
    models: {
      slots: [
        { model: "unit/paid", weight: 1, lastResort: true },
      ],
    },
  },
)
const cfg = shippedConfig()
cfg.agent = {
  expert: {
      permission: {
          task: {"*":"deny","explore*":"allow","implement*":"allow"}
      }
  },
  other: {
      permission: {
          task: {"*":"allow"}
      }
  }
}
await hooks.config(cfg)

// Verify expert
const expert = cfg.agent.expert
console.log("Expert task:", expert.permission.task)
assert.equal(expert.permission.task["implement*"], "deny", "expert must have implement* denied")
assert.equal(expert.permission.edit, "deny", "expert must have edit denied")
assert.equal(expert.permission.bash, "deny", "expert must have bash denied")
assert.equal(expert.permission.task["implement-paid"], undefined, "expert must not have implement-paid allowed")

// Verify other
const other = cfg.agent.other
assert.equal(other.permission.task["implement-paid"], "allow", "other agent must have implement-paid allowed")

console.log("Expert permission test passed")

await hooks.dispose?.()
rmSync(dir, { recursive: true, force: true })
