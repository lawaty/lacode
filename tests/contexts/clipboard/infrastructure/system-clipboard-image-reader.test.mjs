import test from "node:test"
import assert from "node:assert/strict"
import { SystemClipboardImageReader } from "../../../../src/contexts/clipboard/infrastructure/system-clipboard-image-reader.ts"

test("tries the platform clipboard adapter and falls back when the first tool is unavailable", async () => {
  const calls = []
  const reader = new SystemClipboardImageReader("linux", {}, async (command, args) => {
    calls.push([command, args])
    return command === "xclip"
      ? { ok: true, stdout: Buffer.from("png") }
      : { ok: false, stdout: Buffer.alloc(0) }
  })
  assert.equal((await reader.readImage()).toString(), "png")
  assert.deepEqual(calls.map(call => call[0]), ["wl-paste", "xclip"])
})

test("uses the native macOS clipboard adapter", async () => {
  let called
  const reader = new SystemClipboardImageReader("darwin", {}, async (command, args) => {
    called = [command, args]
    return { ok: true, stdout: Buffer.from("png") }
  })
  await reader.readImage()
  assert.deepEqual(called, ["pngpaste", ["-"]])
})
