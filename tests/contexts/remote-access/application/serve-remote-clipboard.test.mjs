import test from "node:test"
import assert from "node:assert/strict"
import { serveRemoteClipboardRequest } from "../../../../src/contexts/remote-access/application/serve-remote-clipboard.ts"

test("remote clipboard is denied by default and does not read the clipboard", async () => {
  let reads = 0
  const result = await serveRemoteClipboardRequest({
    reader: { readImage: async () => { reads++; return Buffer.from("image") } },
    settings: {},
  })
  assert.deepEqual(result, { ok: false, error: "denied" })
  assert.equal(reads, 0)
})

test("serves an image only after explicit opt-in and enforces the size limit", async () => {
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const result = await serveRemoteClipboardRequest({
    reader: { readImage: async () => bytes },
    settings: { LACODE_RECEIVE_CLIPBOARD: "1", LACODE_IMAGE_MAX_BYTES: "100" },
  })
  assert.deepEqual(result, { ok: true, size: bytes.length, data: bytes.toString("base64") })
  const tooLarge = await serveRemoteClipboardRequest({
    reader: { readImage: async () => Buffer.alloc(20) },
    settings: { LACODE_RECEIVE_CLIPBOARD: "1", LACODE_IMAGE_MAX_BYTES: "10" },
  })
  assert.deepEqual(tooLarge, { ok: false, error: "too-large" })
})
