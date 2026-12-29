import test from "node:test"
import assert from "node:assert/strict"
import { isRemoteExecution, resolveRemoteEndpoint } from "../../../../src/contexts/remote-access/domain/remote-endpoint.ts"

test("detects remote execution from SSH or the local desktop marker", () => {
  assert.equal(isRemoteExecution({ SSH_CLIENT: "1" }), true)
  assert.equal(isRemoteExecution({}, { OC_LOCAL_USER: "desktop" }), true)
  assert.equal(isRemoteExecution({}), false)
})

test("resolves a bounded endpoint and an absolute default identity path", () => {
  const endpoint = resolveRemoteEndpoint({ HOME: "/home/remote" }, {
    OC_LOCAL_USER: "desktop",
    OC_LOCAL_HOST: "workstation",
  })
  assert.deepEqual(endpoint, {
    user: "desktop",
    host: "workstation",
    port: 10022,
    identityFile: "/home/remote/.ssh/lacode_notify",
    connectTimeoutMs: 5000,
  })
})

test("rejects an empty local user and honors explicit tunnel settings", () => {
  assert.equal(resolveRemoteEndpoint({ HOME: "/home/remote" }, {}), undefined)
  const endpoint = resolveRemoteEndpoint({}, {
    OC_LOCAL_USER: "desktop",
    OC_TUNNEL_PORT: "10023",
    OC_CONNECT_TIMEOUT_MS: "9000",
    OC_NOTIFY_KEY: "/keys/desktop",
  })
  assert.equal(endpoint?.port, 10023)
  assert.equal(endpoint?.connectTimeoutMs, 9000)
  assert.equal(endpoint?.identityFile, "/keys/desktop")
})
