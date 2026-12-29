import test from "node:test"
import assert from "node:assert/strict"
import { classifyClipboardImage } from "../../../../src/contexts/clipboard/domain/clipboard-image.ts"

test("classifies supported clipboard image formats", () => {
  const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1])
  assert.equal(classifyClipboardImage(png, 100).mime, "image/png")
  assert.equal(classifyClipboardImage(Buffer.from([0xff, 0xd8, 0xff, 1]), 100).extension, "jpg")
  assert.equal(classifyClipboardImage(Buffer.from("GIF89a", "ascii"), 100).mime, "image/gif")
  assert.equal(classifyClipboardImage(Buffer.from("RIFF0000WEBP", "ascii"), 100).mime, "image/webp")
})

test("rejects empty, unsupported, and oversized clipboard data", () => {
  assert.equal(classifyClipboardImage(null, 10), "empty")
  assert.equal(classifyClipboardImage(Buffer.from("text"), 10), "unsupported")
  assert.equal(classifyClipboardImage(Buffer.alloc(11), 10), "too-large")
})
