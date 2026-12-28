import test from "node:test"
import assert from "node:assert/strict"
import { createOpenCodeModelAvailabilityLoader, loadOpenCodeModelAvailability } from "../../../../../src/contexts/model-capacity/infrastructure/opencode/open-code-model-availability.ts"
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

test("a transient provider API failure does not erase the last authoritative availability", async () => {
  let fail = false
  const client = {
    provider: {
      list: async () => fail
        ? ({ error: new Error("temporarily unavailable") })
        : ({ data: { connected: ["provider"], all: [{ id: "provider", models: { model: {} } }] } }),
    },
  }
  const loader = createOpenCodeModelAvailabilityLoader(client, "/project")
  const first = await loader()
  assert.equal(first.connectedProviders.has("provider"), true)
  fail = true
  const second = await loader()
  assert.equal(second.connectedProviders.has("provider"), true)
})

test("cached catalog marks a newly configured but unknown model as missing", async () => {
  const client = { provider: { list: async () => ({
    data: { connected: ["provider"], all: [{ id: "provider", models: { known: {} } }] },
  }) } }
  const loader = createOpenCodeModelAvailabilityLoader(client, "/project")
  await loader()
  client.provider.list = async () => ({ error: new Error("offline") })
  const next = await loader(parseSlots({ slots: [{ model: "provider/new-model" }] }).slots)
  assert.equal(next.catalog.get("provider/new-model"), "missing")
})
