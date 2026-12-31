import test from "node:test"
import assert from "node:assert/strict"
import { createOpenCodePoolCatalogueReader } from "../../../../src/contexts/model-capacity/infrastructure/opencode/open-code-pool-catalogue.ts"

test("discovers only connected providers and keeps catalogue metadata", async () => {
  const client = { provider: { list: async () => ({ data: {
    connected: ["opencode-go", "opencode", "other"],
    all: [
      { id: "opencode-go", models: {
        free: { status: "active", limit: { context: 200_000, output: 8_000 }, cost: { input: 0, output: 0 }, capabilities: { input: { text: true }, output: { text: true }, toolcall: true } },
        paid: { status: "active", limit: { context: 200_000 }, cost: { input: 1, output: 1 } },
      } },
      { id: "opencode", models: {
        free: { status: "active", limit: { context: 200_000, output: 8_000 }, cost: { input: 0, output: 0 } },
      } },
      { id: "other", models: {
        model: { status: "active", limit: { context: 200_000, output: 8_000 }, cost: { input: 0.1, output: 0.2 } },
      } },
      { id: "not-connected", models: { model: { status: "active" } } },
    ],
  } }) } } }
  const result = await createOpenCodePoolCatalogueReader(client, "/project").discover()
  assert.equal(result.authoritative, true)
  assert.deepEqual(result.models.map(model => model.model), ["opencode-go/free", "opencode/free", "other/model"])
})

test("does not treat provider API errors as an empty authoritative catalogue", async () => {
  const reader = createOpenCodePoolCatalogueReader({ provider: { list: async () => ({ error: new Error("offline") }) } }, "/project")
  const result = await reader.discover()
  assert.equal(result.authoritative, false)
})
