import test from "node:test"
import assert from "node:assert/strict"
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createProviderQuotaManifestReader, createManifestBackedPoolPolicyReader } from "../../../../src/contexts/model-capacity/infrastructure/provider-quota-manifest-reader.ts"

test("reads user quota topology and combines it with base pool policy", async () => {
  const directory = await mkdtemp(join(tmpdir(), "lacode-provider-policy-"))
  try {
    await writeFile(join(directory, "providers.json"), JSON.stringify({
      version: 1,
      providers: {
        "provider-a": { quotaScope: "shared", bucket: "shared-account", maxSlots: 1, maxWeight: 2 },
        "provider-b": { quotaScope: "per-model", maxSlots: 2, maxWeight: 1 },
      },
    }))
    const manifest = createProviderQuotaManifestReader({ configDirectory: directory })
    const reader = createManifestBackedPoolPolicyReader({
      base: { poolSize: 6, goParallelTarget: 8, otherParallelTarget: 8 },
      manifest,
    })
    const policy = await reader.read()
    assert.equal(policy.poolSize, 6)
    assert.equal(policy.providerPolicies?.["provider-a"].quotaScope, "shared")
    assert.equal(policy.providerPolicies?.["provider-a"].bucket, "shared-account")
    assert.equal(policy.providerPolicies?.["provider-b"].quotaScope, "per-model")
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
