import test from "node:test"
import assert from "node:assert/strict"
import { captureClipboardImage } from "../../../../src/contexts/clipboard/application/capture-clipboard-image.ts"

test("captures a local image through the local reader", async () => {
  const result = await captureClipboardImage({
    local: { readImage: async () => Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  })
  assert.equal(result.ok, true)
  assert.equal(result.source, "local")
})

test("remote clipboard is opt-in and failures do not fall back to the wrong host", async () => {
  const result = await captureClipboardImage({
    local: { readImage: async () => { throw new Error("should not be called") } },
    isRemote: true,
    remoteEnabled: false,
  })
  assert.deepEqual(result, { ok: false, reason: "remote-unavailable" })
})
