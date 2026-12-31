import test from "node:test"
import assert from "node:assert/strict"
import { createPrimaryPoolRefresher } from "../../../../src/contexts/model-capacity/application/refresh-primary-pool.ts"
import { emptyOperationalStatistics } from "../../../../src/contexts/model-capacity/domain/operational-statistics.ts"

const free = (model, provider) => ({
  model, provider, status: "active", context: 200_000, output: 8_000, costInput: 0, costOutput: 0,
})

test("refreshes the pool from authoritative free connected-provider catalogue and telemetry", async () => {
  let written
  const refresher = createPrimaryPoolRefresher({
    catalogue: { discover: async () => ({ authoritative: true, models: [
      free("opencode-go/a", "opencode-go"),
      free("openrouter/a", "openrouter"),
      free("opencode/free", "opencode"),
      { ...free("paid-provider/model", "paid-provider"), costInput: 1, costOutput: 2 },
    ] }) },
    statistics: { snapshot: async () => emptyOperationalStatistics() },
    policy: { read: async () => ({ poolSize: 8 }) },
    slots: { snapshot: async () => ({ slots: [] }), replaceSlots: async slots => { written = slots } },
  })
  const result = await refresher.refresh()
  assert.equal(result.applied, true)
  assert.deepEqual(written.map(slot => slot.model), ["opencode-go/a", "openrouter/a", "opencode/free"])
})

test("retains the previous pool when discovery is not authoritative or candidates are empty", async () => {
  let writes = 0
  const make = catalogue => createPrimaryPoolRefresher({
    catalogue: { discover: async () => catalogue },
    statistics: { snapshot: async () => emptyOperationalStatistics() },
    policy: { read: async () => ({ poolSize: 8 }) },
    slots: { snapshot: async () => ({ slots: [] }), replaceSlots: async () => { writes++ } },
  })
  const failed = await make({ authoritative: false, models: [] }).refresh()
  const empty = await make({ authoritative: true, models: [] }).refresh()
  assert.equal(failed.applied, false)
  assert.equal(empty.applied, false)
  assert.equal(writes, 0)
})

test("preserves standby and paid last-resort slots and stable indices across refreshes", async () => {
  const current = { slots: [
    { index: 1, model: "opencode-go/a", weight: 4 },
    { index: 7, model: "provider/standby", weight: 1, standby: true },
    { index: 9, model: "provider/paid", weight: 1, lastResort: true },
  ] }
  let written
  const refresher = createPrimaryPoolRefresher({
    catalogue: { discover: async () => ({ authoritative: true, models: [
      free("opencode-go/a", "opencode-go"), free("opencode-go/b", "opencode-go"),
    ] }) },
    statistics: { snapshot: async () => emptyOperationalStatistics() },
    policy: { read: async () => ({ poolSize: 8 }) },
    slots: {
      snapshot: async () => current,
      replaceSlots: async slots => { written = slots },
    },
  })
  const result = await refresher.refresh()
  assert.equal(result.applied, true)
  assert.equal(written.find(slot => slot.model === "opencode-go/a").index, 1)
  assert.ok(written.some(slot => slot.model === "provider/standby" && slot.standby))
  assert.ok(written.some(slot => slot.model === "provider/paid" && slot.lastResort))
  assert.equal(result.preservedStandby, 1)
  assert.equal(result.preservedLastResort, 1)
})

test("does not replace a healthy pool if atomic slot replacement is blocked by active claims", async () => {
  const refresher = createPrimaryPoolRefresher({
    catalogue: { discover: async () => ({ authoritative: true, models: [free("opencode-go/a", "opencode-go")] }) },
    statistics: { snapshot: async () => emptyOperationalStatistics() },
    policy: { read: async () => ({ poolSize: 8 }) },
    slots: { snapshot: async () => ({ slots: [] }), replaceSlots: async () => { throw new Error("Cannot change a model slot while a capacity claim is active") } },
  })
  await assert.rejects(() => refresher.refresh(), /capacity claim is active/)
})
