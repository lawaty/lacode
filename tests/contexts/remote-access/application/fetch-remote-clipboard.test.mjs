import test from "node:test"
import assert from "node:assert/strict"
import { fetchRemoteClipboard, parseRemoteClipboardResponse } from "../../../../src/contexts/remote-access/application/fetch-remote-clipboard.ts"

test("parses a canonical clipboard image response", () => {
  const bytes = Buffer.from("image")
  assert.deepEqual(parseRemoteClipboardResponse(JSON.stringify({ ok: true, size: bytes.length, data: bytes.toString("base64") })), {
    ok: true, bytes,
  })
})

test("rejects malformed and non-canonical remote clipboard responses", () => {
  assert.deepEqual(parseRemoteClipboardResponse("not-json"), { ok: false, reason: "transport" })
  assert.deepEqual(parseRemoteClipboardResponse(JSON.stringify({ ok: true, size: 1, data: "YQ===" })), { ok: false, reason: "transport" })
})

test("fetches through a fixed remote verb and enforces the byte limit", async () => {
  let command
  const result = await fetchRemoteClipboard({
    endpoint: { user: "desktop", host: "localhost", port: 10022, identityFile: "/key", connectTimeoutMs: 100 },
    transport: { execute: async (_endpoint, value) => {
      command = value
      const bytes = Buffer.from("image")
      return { ok: true, timedOut: false, stderr: "", stdout: Buffer.from(JSON.stringify({ ok: true, size: bytes.length, data: bytes.toString("base64") })) }
    } },
    maxBytes: 20,
  })
  assert.equal(command, "clipboard-image")
  assert.equal(result.ok, true)
})
