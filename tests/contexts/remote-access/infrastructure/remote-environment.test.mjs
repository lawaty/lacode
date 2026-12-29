import test from "node:test"
import assert from "node:assert/strict"
import { loadRemoteEnvironment, parseRemoteEnvironment } from "../../../../src/contexts/remote-access/infrastructure/remote-environment.ts"
import { isRemoteExecution, resolveRemoteEndpoint } from "../../../../src/contexts/remote-access/domain/remote-endpoint.ts"

test("parses remote marker values as data without evaluating shell syntax", () => {
  const marker = parseRemoteEnvironment('OC_LOCAL_USER="desktop"\nOC_LOCAL_HOST=workstation\nOC_TUNNEL_PORT=10022 # port\nBAD LINE')
  assert.deepEqual(marker, { OC_LOCAL_USER: "desktop", OC_LOCAL_HOST: "workstation", OC_TUNNEL_PORT: "10022" })
  assert.equal(isRemoteExecution({}, marker), true)
  assert.equal(resolveRemoteEndpoint({}, marker).host, "workstation")
})

test("environment values override marker values", () => {
  const endpoint = resolveRemoteEndpoint({ OC_LOCAL_USER: "new-user" }, { OC_LOCAL_USER: "old-user", OC_TUNNEL_PORT: "10023" })
  assert.equal(endpoint.user, "new-user")
  assert.equal(endpoint.port, 10023)
})

test("missing or unreadable marker files degrade to an empty configuration", async () => {
  assert.deepEqual(await loadRemoteEnvironment({ home: "/home/test", read: async () => { throw new Error("missing") } }), {})
})
