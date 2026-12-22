import { strict as assert } from "node:assert"
import { CLIPBOARD_REQUEST_VERB, encodeClipboardResponse } from "../src/tunnel/clipboard.ts"
import { requestRemoteClipboard } from "../src/tunnel/index.ts"

// Unit 3 of the remote-clipboard plan: the remote-side fetch. Every exec is
// the injected seam -- no real ssh, no network. The stub records (command,
// args, options) so the argv shape, the retry and the buffer size are all
// observable.

let failures = 0
const ok = (name) => {
  process.stdout.write(`  ok  ${name}\n`)
}
const check = async (name, fn) => {
  try {
    await fn()
    ok(name)
  } catch (error) {
    failures++
    process.stdout.write(`  FAIL ${name}: ${error?.message ?? error}\n`)
  }
}

const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02, 0x03])

const directTunnel = { user: "desktop-user", host: "desktop.example", port: 10022, key: "/keys/lacode_notify", connectTimeoutMs: 5000 }
const legacyTunnel = { user: "desktop-user", host: "", port: 10029, key: "/keys/lacode_notify", connectTimeoutMs: 5000 }

const okReply = (bytes = PNG_BYTES) => ({ ok: true, stdout: encodeClipboardResponse({ ok: true, size: bytes.length, data: bytes.toString("base64") }), stderr: "" })

// A recording exec seam. `plan` is a list of reply objects (or functions of
// the call), consumed in order; the last one repeats.
const stubExec = (plan) => {
  const calls = []
  let index = 0
  const exec = (command, args, options) => {
    calls.push({ command, args: [...args], options })
    const step = plan[Math.min(index, plan.length - 1)]
    index++
    return typeof step === "function" ? step(command, args, options) : step
  }
  return { exec, calls }
}

const assertTransport = (result) => {
  assert.equal(result.ok, false)
  assert.equal(result.code, "transport")
  assert.equal(typeof result.detail, "string")
  assert.ok(result.detail.length > 0, "transport failure carries a detail")
}

await check("direct path: argv carries -i <key>, user@host and the verb as the sole trailing arg", async () => {
  const { exec, calls } = stubExec([okReply()])
  const result = requestRemoteClipboard(directTunnel, { exec })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].command, "ssh")
  const args = calls[0].args
  const keyAt = args.indexOf("-i")
  assert.ok(keyAt >= 0, "argv must carry -i")
  assert.equal(args[keyAt + 1], directTunnel.key)
  assert.ok(args.includes("desktop-user@desktop.example"), `argv must carry user@host: ${JSON.stringify(args)}`)
  assert.equal(args[args.indexOf("--") + 1], CLIPBOARD_REQUEST_VERB, "the verb follows --")
  assert.equal(args.at(-1), CLIPBOARD_REQUEST_VERB, "the verb is the final arg")
  assert.equal(args.slice(args.indexOf("--") + 1).length, 1, "the verb is the sole trailing command arg")
  assert.equal(args.filter((a) => a === CLIPBOARD_REQUEST_VERB).length, 1, "the verb appears exactly once")
  assert.ok(args.includes("ControlMaster=auto"), "the direct attempt rides the mux master")
})

await check("legacy path: argv uses -p <port> and user@localhost, verb still sole trailing arg", async () => {
  const { exec, calls } = stubExec([okReply()])
  const result = requestRemoteClipboard(legacyTunnel, { exec })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 1)
  const args = calls[0].args
  const portAt = args.indexOf("-p")
  assert.ok(portAt >= 0, "argv must carry -p")
  assert.equal(args[portAt + 1], String(legacyTunnel.port))
  assert.ok(args.includes("desktop-user@localhost"), `argv must carry user@localhost: ${JSON.stringify(args)}`)
  assert.equal(args.at(-1), CLIPBOARD_REQUEST_VERB)
  assert.equal(args.slice(args.indexOf("--") + 1).length, 1, "the verb is the sole trailing command arg")
})

await check("success response parses into {ok:true, bytes}", async () => {
  const { exec } = stubExec([okReply()])
  const result = requestRemoteClipboard(directTunnel, { exec })
  assert.equal(result.ok, true)
  assert.deepEqual(result.bytes, PNG_BYTES)
})

await check("a well-formed refusal (no-image) maps through without a retry", async () => {
  const refusal = { ok: true, stdout: encodeClipboardResponse({ ok: false, error: "no-image" }), stderr: "" }
  const { exec, calls } = stubExec([refusal])
  const result = requestRemoteClipboard(directTunnel, { exec })
  assert.deepEqual(result, { ok: false, code: "no-image" })
  assert.equal(calls.length, 1, "a reached receiver is not re-asked")
})

await check("corrupt stdout is a transport failure, not retried", async () => {
  const { exec, calls } = stubExec([{ ok: true, stdout: "{not json", stderr: "" }])
  const result = requestRemoteClipboard(directTunnel, { exec })
  assertTransport(result)
  assert.equal(calls.length, 1, "garbled stdout came from a working hop; retrying would re-ask")
})

await check("empty stdout is a transport failure", async () => {
  const { exec, calls } = stubExec([{ ok: true, stdout: "", stderr: "" }])
  const result = requestRemoteClipboard(directTunnel, { exec })
  assertTransport(result)
  assert.equal(calls.length, 1)
})

await check("ssh error (non-zero exit) is a transport failure and never throws", async () => {
  const { exec, calls } = stubExec([
    { ok: false, stdout: "", stderr: "Permission denied (publickey)", detail: undefined },
    { ok: false, stdout: "", stderr: "Permission denied (publickey)", detail: undefined },
  ])
  let result
  assert.doesNotThrow(() => {
    result = requestRemoteClipboard(directTunnel, { exec })
  })
  assertTransport(result)
  assert.equal(result.detail, "Permission denied (publickey) (first attempt: Permission denied (publickey))")
  assert.equal(calls.length, 2, "a failed hop retries once, both attempts failing")
})

await check("ssh timeout (ETIMEDOUT) is a transport failure, never throws, and is not retried", async () => {
  const { exec, calls } = stubExec([{ ok: false, stdout: "", stderr: "banner before hanging", detail: "ETIMEDOUT" }])
  let result
  assert.doesNotThrow(() => {
    result = requestRemoteClipboard(directTunnel, { exec })
  })
  assertTransport(result)
  assert.equal(calls.length, 1, "a timeout is not retried (exec-level ETIMEDOUT, mirroring sendRemote)")
})

await check("a throwing exec seam resolves to a transport failure, never throws", async () => {
  const exec = () => {
    throw new Error("spawn exploded")
  }
  let result
  assert.doesNotThrow(() => {
    result = requestRemoteClipboard(directTunnel, { exec })
  })
  assertTransport(result)
})

await check("missing tunnel.user is a transport failure without calling exec", async () => {
  const { exec, calls } = stubExec([okReply()])
  const result = requestRemoteClipboard({ ...directTunnel, user: "" }, { exec })
  assertTransport(result)
  assert.equal(result.detail, "OC_LOCAL_USER is unset; the desktop user for the tunnel is unknown")
  assert.equal(calls.length, 0, "exec must not be invoked without a user")
})

await check("a failed mux attempt retries once without the mux options", async () => {
  const { exec, calls } = stubExec([
    { ok: false, stdout: "", stderr: "mux dead", detail: undefined },
    okReply(),
  ])
  const result = requestRemoteClipboard(directTunnel, { exec })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 2, "exactly one retry")
  assert.ok(calls[0].args.includes("ControlMaster=auto"), "first attempt rides the mux master")
  assert.ok(calls[1].args.includes("ControlMaster=no"), "retry disables the mux")
  assert.ok(calls[1].args.includes("ControlPath=none"), "retry clears the control path")
  assert.ok(!calls[1].args.some((a) => a.startsWith("ControlPersist=300")), "retry drops ControlPersist=300")
  assert.equal(calls[1].args.at(-1), CLIPBOARD_REQUEST_VERB, "the retry still asks for the same verb")
  assert.equal(calls[0].args.at(-1), calls[1].args.at(-1), "the trailing arg is byte-identical between attempts")
})

await check("at most one retry: two failed hops stop there", async () => {
  const failed = { ok: false, stdout: "", stderr: "still dead", detail: undefined }
  const { exec, calls } = stubExec([failed, failed, okReply()])
  const result = requestRemoteClipboard(directTunnel, { exec })
  assertTransport(result)
  assert.equal(calls.length, 2, `exactly 2 attempts, got ${calls.length}`)
})

await check("the legacy path also retries once without the mux options", async () => {
  const { exec, calls } = stubExec([
    { ok: false, stdout: "", stderr: "dead", detail: undefined },
    okReply(),
  ])
  const result = requestRemoteClipboard(legacyTunnel, { exec })
  assert.equal(result.ok, true)
  assert.equal(calls.length, 2)
  assert.ok(calls[1].args.includes("ControlMaster=no"))
  assert.equal(calls[1].args.at(-1), CLIPBOARD_REQUEST_VERB)
})

await check("maxBuffer passed to exec is large enough for a >1 MiB payload", async () => {
  const big = Buffer.alloc(2 * 1024 * 1024, 0x61)
  const { exec, calls } = stubExec([okReply(big)])
  const result = requestRemoteClipboard(directTunnel, { exec })
  assert.equal(result.ok, true, "a 2 MiB image must come back")
  assert.deepEqual(result.bytes, big)
  const expected = Math.ceil((4 * 1024 * 1024 * 4) / 3) + 65536
  assert.equal(calls[0].options.maxBuffer, expected, `maxBuffer must be sized for the 4 MiB cap: ${calls[0].options.maxBuffer}`)
  assert.ok(calls[0].options.maxBuffer > 1024 * 1024, "well above the 1 MiB spawnSync default")
  assert.ok(calls[0].options.maxBuffer >= Math.ceil((big.length * 4) / 3), "covers the encoded 2 MiB payload")
})

await check("a custom maxBytes sizes the per-call buffer", async () => {
  const { exec, calls } = stubExec([okReply()])
  requestRemoteClipboard(directTunnel, { exec, maxBytes: 1024 * 1024 })
  assert.equal(calls[0].options.maxBuffer, Math.ceil((1024 * 1024 * 4) / 3) + 65536)
})

await check("the exec timeout is connectTimeoutMs + CLIPBOARD_WAIT_MS (8000)", async () => {
  const { exec, calls } = stubExec([okReply()])
  requestRemoteClipboard(directTunnel, { exec })
  assert.equal(calls[0].options.timeout, directTunnel.connectTimeoutMs + 8000)
})

if (failures > 0) {
  process.stdout.write(`\nFAIL: ${failures} check(s) failed\n`)
  process.exit(1)
}
process.stdout.write("\ntunnel-clipboard-fetch: all checks passed\n")
