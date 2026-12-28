import test from "node:test"
import assert from "node:assert/strict"
import { loadOpenCodeModelAvailability } from "../../../../../src/contexts/model-capacity/infrastructure/opencode/open-code-model-availability.ts"
import { parseSlots } from "../../../../../src/contexts/model-capacity/domain/slot.ts"

test("uses OpenCode connected providers and exact model catalog entries", async () => {
  const slots = parseSlots({ slots: [
    { model: "provider/available" },
    { model: "provider/missing" },
  ] }).slots
  const client = {
    provider: {
      list: async () => ({ data: {
        connected: ["provider"],
        all: [{ id: "provider", env: [], models: { available: {} } }],
      } }),
    },
  }
  const availability = await loadOpenCodeModelAvailability(client, "/project", slots)
  assert.equal(availability.connectedProviders.has("provider"), true)
  assert.equal(availability.catalog.get("provider/available"), "active")
  assert.equal(availability.catalog.get("provider/missing"), "missing")
})

test("fails open when OpenCode cannot provide authoritative availability", async () => {
  const availability = await loadOpenCodeModelAvailability({
    provider: { list: async () => ({ error: new Error("not ready") }) },
  }, "/project")
  assert.deepEqual(availability, {})
})
