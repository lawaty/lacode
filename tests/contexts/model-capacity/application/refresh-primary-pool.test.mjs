import test from "node:test"
import assert from "node:assert/strict"
import { createPrimaryPoolRefresher } from "../../../../src/contexts/model-capacity/application/refresh-primary-pool.ts"
import { emptyOperationalAggregate, emptyOperationalStatistics } from "../../../../src/contexts/model-capacity/domain/operational-statistics.ts"

const free = (model, provider) => ({
  model, provider, status: "active", context: 200_000, output: 8_000, costInput: 0, costOutput: 0,
})
const emptySlots = () => ({ slots: [], quota: { cooldowns: {}, quarantinedSlots: [] } })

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
    slots: { snapshot: async () => emptySlots(), replaceSlots: async slots => { written = slots } },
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
    slots: { snapshot: async () => emptySlots(), replaceSlots: async () => { writes++ } },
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
  ], quota: { cooldowns: {}, quarantinedSlots: [] } }
  let written
  const refresher = createPrimaryPoolRefresher({
    catalogue: { discover: async () => ({ authoritative: true, models: [
      free("opencode-go/a", "opencode-go"), free("opencode-go/b", "opencode-go"),
    ] }) },
    statistics: { snapshot: async () => emptyOperationalStatistics() },
    policy: { read: async () => ({ poolSize: 8 }) },
    slots: { snapshot: async () => current, replaceSlots: async slots => { written = slots } },
  })
  const result = await refresher.refresh()
  assert.equal(result.applied, true)
  assert.equal(written.find(slot => slot.model === "opencode-go/a").index, 1)
  assert.ok(written.some(slot => slot.model === "provider/standby" && slot.standby))
  assert.ok(written.some(slot => slot.model === "provider/paid" && slot.lastResort))
  assert.equal(result.preservedStandby, 1)
  assert.equal(result.preservedLastResort, 1)
})

test("preserves a cooling or quarantined ordinary slot until its slot evidence recovers", async () => {
  const current = {
    slots: [
      { index: 1, model: "opencode-go/limited", weight: 4 },
      { index: 2, model: "opencode-go/healthy", weight: 4 },
    ],
    quota: {
      cooldowns: { "slot:1:opencode-go/limited": { until: 5000 } },
      quarantinedSlots: ["slot:2:opencode-go/healthy"],
    },
  }
  let written
  const refresher = createPrimaryPoolRefresher({
    catalogue: { discover: async () => ({ authoritative: true, models: [
      free("opencode-go/limited", "opencode-go"),
      free("opencode-go/healthy", "opencode-go"),
      free("opencode-go/new", "opencode-go"),
      free("openrouter/new", "openrouter"),
      free("anthropic/new", "anthropic"),
      free("google/new", "google"),
    ] }) },
    statistics: { snapshot: async () => emptyOperationalStatistics() },
    policy: { read: async () => ({ poolSize: 4 }) },
    slots: { snapshot: async () => current, replaceSlots: async slots => { written = slots } },
    now: () => 1000,
  })
  const result = await refresher.refresh()
  assert.equal(result.applied, true)
  assert.equal(result.selected, 4)
  assert.equal(written.length, 6)
  assert.ok(written.some(slot => slot.model === "opencode-go/limited" && slot.index === 1))
  assert.ok(written.some(slot => slot.model === "opencode-go/healthy" && slot.index === 2))
  assert.equal(result.preservedCoolingOrQuarantined, 2)
})

test("honors explicit model exclusions while generating the automatic pool", async () => {
  let written
  const refresher = createPrimaryPoolRefresher({
    catalogue: { discover: async () => ({ authoritative: true, models: [
      free("opencode-go/excluded", "opencode-go"),
      free("opencode-go/allowed", "opencode-go"),
      free("opencode/free", "opencode"),
    ] }) },
    statistics: { snapshot: async () => emptyOperationalStatistics() },
    policy: { read: async () => ({ poolSize: 8, excludedModels: new Set(["opencode-go/excluded"]) }) },
    slots: { snapshot: async () => emptySlots(), replaceSlots: async slots => { written = slots } },
  })
  await refresher.refresh()
  assert.ok(written.some(slot => slot.model === "opencode-go/allowed"))
  assert.ok(!written.some(slot => slot.model === "opencode-go/excluded"))
})

test("does not replace a healthy pool if atomic slot replacement is blocked by active claims", async () => {
  const refresher = createPrimaryPoolRefresher({
    catalogue: { discover: async () => ({ authoritative: true, models: [free("opencode-go/a", "opencode-go")] }) },
    statistics: { snapshot: async () => emptyOperationalStatistics() },
    policy: { read: async () => ({ poolSize: 8 }) },
    slots: { snapshot: async () => emptySlots(), replaceSlots: async () => { throw new Error("Cannot change a model slot while a capacity claim is active") } },
  })
  await assert.rejects(() => refresher.refresh(), /capacity claim is active/)
})


test("applies explicit exclusions even when they leave no eligible candidates", async () => {
  let written
  const current = {
    slots: [{ index: 1, model: "opencode-go/old", weight: 4 }],
    quota: { cooldowns: {}, quarantinedSlots: [] },
  }
  const refresher = createPrimaryPoolRefresher({
    catalogue: { discover: async () => ({ authoritative: true, models: [
      free("opencode-go/old", "opencode-go"),
    ] }) },
    statistics: { snapshot: async () => emptyOperationalStatistics() },
    policy: { read: async () => ({ poolSize: 8, excludedModels: new Set(["opencode-go/old"]) }) },
    slots: { snapshot: async () => current, replaceSlots: async slots => { written = slots } },
  })
  const result = await refresher.refresh()
  assert.equal(result.applied, true)
  assert.equal(result.removedExcluded, 1)
  assert.deepEqual(written, [])
})


test("a quarantined shared-bucket slot does not cool its sibling, while allocation still selects only one active sibling", async () => {
  let written
  const current = {
    slots: [{ index: 1, model: "provider/limited", bucket: "bucket:shared", weight: 1 }],
    quota: {
      cooldowns: {},
      quarantinedSlots: ["slot:1:provider/limited"],
    },
  }
  const refresher = createPrimaryPoolRefresher({
    catalogue: { discover: async () => ({ authoritative: true, models: [
      free("provider/limited", "provider"),
      free("provider/healthy-a", "provider"),
      free("provider/healthy-b", "provider"),
    ] }) },
    statistics: { snapshot: async () => emptyOperationalStatistics() },
    policy: { read: async () => ({
      poolSize: 1,
      providerPolicies: { provider: { quotaScope: "shared", bucket: "shared", maxSlots: 1 } },
    }) },
    slots: { snapshot: async () => current, replaceSlots: async slots => { written = slots } },
  })
  const result = await refresher.refresh()
  assert.equal(result.selected, 1)
  assert.equal(written.length, 2)
  assert.ok(written.some(slot => slot.model === "provider/limited" && slot.index === 1))
  assert.ok(written.some(slot => slot.model !== "provider/limited"))
})
