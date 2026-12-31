import test from "node:test"
import assert from "node:assert/strict"
import { parseProviderQuotaManifest, providerQuotaDomain } from "../../../../src/contexts/model-capacity/domain/provider-quota-policy.ts"

test("unknown providers default to one shared provider quota domain", () => {
  assert.equal(providerQuotaDomain("unknown", "unknown/a"), "provider:unknown")
})

test("per-model policy creates independent quota domains", () => {
  assert.equal(providerQuotaDomain("opencode-go", "opencode-go/a", { quotaScope: "per-model" }), "model:opencode-go/a")
})

test("grouped policy shares models only within explicitly declared groups", () => {
  const policy = {
    quotaScope: "grouped",
    modelBuckets: {
      "provider/a": "provider:group-1",
      "provider/b": "provider:group-1",
      "provider/c": "provider:group-2",
    },
  }
  assert.equal(providerQuotaDomain("provider", "provider/a", policy), "bucket:provider:group-1")
  assert.equal(providerQuotaDomain("provider", "provider/b", policy), "bucket:provider:group-1")
  assert.equal(providerQuotaDomain("provider", "provider/c", policy), "bucket:provider:group-2")
  assert.equal(providerQuotaDomain("provider", "provider/unknown", policy), "provider:provider")
})

test("manifest parsing preserves built-in Go and OpenCode defaults and validates overrides", () => {
  const result = parseProviderQuotaManifest({
    version: 1,
    providers: {
      provider: {
        quotaScope: "grouped",
        modelBuckets: { "provider/a": "shared-a", "not-a-model": "ignored" },
        maxSlots: 3,
        weight: 2,
        maxWeight: 2,
      },
      broken: { quotaScope: "invalid" },
    },
  })
  assert.equal(result.manifest.providers["opencode-go"].quotaScope, "per-model")
  assert.equal(result.manifest.providers.opencode.quotaScope, "shared")
  assert.equal(result.manifest.providers.provider.quotaScope, "grouped")
  assert.equal(result.manifest.providers.provider.weight, 2)
  assert.equal(result.manifest.providers.provider.maxWeight, 2)
  assert.equal(result.manifest.providers.provider.modelBuckets["provider/a"], "shared-a")
  assert.equal(result.manifest.providers.broken, undefined)
  assert.equal(result.problems.length, 2)
})
