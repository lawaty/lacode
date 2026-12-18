import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import {
  DISABLE_ENV,
  installClipboardShim,
  isDisabled,
  shellQuote,
  sshArgs,
} from "../src/tui/clipboard-shim.ts"

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
const B64 = PNG.toString("base64")

const TUNNEL = {
  user: "deskuser",
  host: "desktop.example",
  port: 10022,
  key: "/home/remote/.ssh/lacode_notify",
  connectTimeoutMs: 5000,
}

let failures = 0
const ok = (name) => process.stdout.write(`  ok  ${name}\n`)
const check = async (name, fn) => {
  try {
    await fn()
    ok(name)
  } catch (error) {
    failures++
    process.stdout.write(`  FAIL ${name}: ${error?.message ?? error}\n`)
  }
}

function fresh() {
  const root = mkdtempSync(join(tmpdir(), "lacode-shim-"))
  const dataHome = join(root, "data")
  const bin = join(root, "bin")
  mkdirSync(dataHome, { recursive: true })
  mkdirSync(bin, { recursive: true })
  // Keep the system dirs so the wrapper can find base64/mktemp/sh; the temp
  // bin is first so the fake ssh and real tools are resolved from it.
  const env = { ...process.env, XDG_DATA_HOME: dataHome, PATH: `${bin}${delimiter}${process.env.PATH}` }
  delete env[DISABLE_ENV]
  return { root, dataHome, bin, env }
}

const depsFor = (env, overrides = {}) => ({
  env,
  isRemote: () => true,
  resolveTunnel: () => TUNNEL,
  ...overrides,
})

const wrapperDir = (dataHome) => join(dataHome, "opencode", "lacode", "clipboard-bin")

function writeScript(dir, name, body) {
  const p = join(dir, name)
  writeFileSync(p, body, { mode: 0o755 })
  return p
}

function run(script, args, env) {
  return spawnSync(script, args, { env, encoding: null, timeout: 10000 })
}

await check("non-remote: no wrapper dir or scripts, PATH unchanged", async () => {
  const { dataHome, env } = fresh()
  const before = env.PATH
  const result = installClipboardShim(depsFor(env, { isRemote: () => false }))
  assert.equal(result.installed, false)
  assert.equal(result.reason, "local")
  assert.equal(env.PATH, before)
  assert.equal(statSync(dataHome).isDirectory(), true)
  // Only the data home itself exists; no wrapper tree was created.
  assert.throws(() => statSync(wrapperDir(dataHome)))
})

await check("disabled env 0/false: not installed, PATH unchanged", async () => {
  for (const value of ["0", "false"]) {
    const { env } = fresh()
    env[DISABLE_ENV] = value
    assert.equal(isDisabled(env), true)
    const before = env.PATH
    const result = installClipboardShim(depsFor(env))
    assert.equal(result.installed, false)
    assert.equal(result.reason, "disabled")
    assert.equal(env.PATH, before)
  }
})

await check("missing tunnel user: not installed, PATH unchanged", async () => {
  const { env } = fresh()
  const before = env.PATH
  const result = installClipboardShim(depsFor(env, { resolveTunnel: () => ({ user: "" }) }))
  assert.equal(result.installed, false)
  assert.equal(result.reason, "no-tunnel")
  assert.equal(env.PATH, before)
})

await check("remote + tunnel: scripts created executable, PATH prepended once", async () => {
  const { dataHome, bin, env } = fresh()
  const dir = wrapperDir(dataHome)
  const result = installClipboardShim(depsFor(env))
  assert.equal(result.installed, true)
  assert.equal(result.dir, dir)
  for (const name of ["wl-paste", "xclip"]) {
    const p = join(dir, name)
    assert.equal(statSync(p).mode & 0o777, 0o755)
    assert.ok(readFileSync(p, "utf8").startsWith("#!/bin/sh"))
  }
  assert.equal(env.PATH, `${dir}${delimiter}${bin}${delimiter}${process.env.PATH}`)
  const first = env.PATH
  installClipboardShim(depsFor(env))
  assert.equal(env.PATH, first, "repeated call must not duplicate PATH entries")
})

await check("wl-paste end-to-end: served base64 becomes raw PNG bytes", async () => {
  const { dataHome, bin, env } = fresh()
  writeScript(bin, "ssh", `#!/bin/sh\nprintf '%s\\n' '{"ok":true,"size":${PNG.length},"data":"${B64}"}'\n`)
  installClipboardShim(depsFor(env))
  const result = run(join(wrapperDir(dataHome), "wl-paste"), ["-t", "image/png"], env)
  assert.equal(result.status, 0, `stderr: ${result.stderr}`)
  assert.deepEqual(result.stdout, PNG)
})

await check("wl-paste fetch failure falls back to real binary with original args", async () => {
  const { dataHome, bin, env } = fresh()
  // A failing ssh and a real wl-paste that records its argv.
  writeScript(bin, "ssh", "#!/bin/sh\nexit 1\n")
  const marker = join(env.XDG_DATA_HOME, "wl-args")
  writeScript(bin, "wl-paste", `#!/bin/sh\nprintf '%s\\n' "$@" > '${marker}'\nprintf 'REAL-OUT'\n`)
  installClipboardShim(depsFor(env))
  const result = run(join(wrapperDir(dataHome), "wl-paste"), ["-t", "image/png", "--extra"], env)
  assert.equal(result.status, 0)
  assert.equal(result.stdout.toString(), "REAL-OUT")
  assert.equal(readFileSync(marker, "utf8"), "-t\nimage/png\n--extra\n")
})

await check("wl-paste non-image args delegate without calling ssh", async () => {
  const { dataHome, bin, env } = fresh()
  const marker = join(env.XDG_DATA_HOME, "ssh-called")
  writeScript(bin, "ssh", `#!/bin/sh\ntouch '${marker}'\nexit 0\n`)
  writeScript(bin, "wl-paste", "#!/bin/sh\nprintf 'TEXT-SELECTION'\n")
  installClipboardShim(depsFor(env))
  const result = run(join(wrapperDir(dataHome), "wl-paste"), ["-selection", "primary"], env)
  assert.equal(result.status, 0)
  assert.equal(result.stdout.toString(), "TEXT-SELECTION")
  assert.throws(() => statSync(marker), "ssh must not be called for non-image requests")
})

await check("xclip delegates non-image args, fetches for image output args", async () => {
  const { dataHome, bin, env } = fresh()
  const marker = join(env.XDG_DATA_HOME, "ssh-called")
  writeScript(bin, "ssh", `#!/bin/sh\ntouch '${marker}'\nprintf '%s\\n' '{"ok":true,"size":${PNG.length},"data":"${B64}"}'\n`)
  const argsMarker = join(env.XDG_DATA_HOME, "xclip-args")
  writeScript(bin, "xclip", `#!/bin/sh\nprintf '%s\\n' "$@" > '${argsMarker}'\nprintf 'REAL-XCLIP'\n`)
  installClipboardShim(depsFor(env))
  const wrapper = join(wrapperDir(dataHome), "xclip")

  const copy = run(wrapper, ["-selection", "clipboard", "some text"], env)
  assert.equal(copy.status, 0)
  assert.equal(copy.stdout.toString(), "REAL-XCLIP")
  assert.equal(readFileSync(argsMarker, "utf8"), "-selection\nclipboard\nsome text\n")
  assert.throws(() => statSync(marker), "ssh must not be called for xclip writes")

  const paste = run(wrapper, ["-selection", "clipboard", "-t", "image/png", "-o"], env)
  assert.equal(paste.status, 0)
  assert.deepEqual(paste.stdout, PNG)
  assert.ok(statSync(marker).isFile(), "ssh must be called for image output")
})

await check("quoting safety: spaces and quotes in config do not break the script", async () => {
  const { dataHome, env } = fresh()
  const tricky = {
    user: "desk user'o'clock",
    host: "desk top.example",
    port: 2222,
    key: "/home/it's a path/.ssh/key with spaces",
    connectTimeoutMs: 5000,
  }
  installClipboardShim(depsFor(env, { resolveTunnel: () => tricky }))
  for (const name of ["wl-paste", "xclip"]) {
    const p = join(wrapperDir(dataHome), name)
    const syntax = spawnSync("sh", ["-n", p], { env, encoding: "utf8", timeout: 10000 })
    assert.equal(syntax.status, 0, `${name} syntax: ${syntax.stderr}`)
  }
  // The embedded values survive shell quoting verbatim in the ssh argument list.
  const args = sshArgs(tricky)
  assert.ok(args.includes(`${tricky.user}@${tricky.host}`))
  assert.ok(args.includes(tricky.key))
  assert.equal(shellQuote("it's"), `'it'\\''s'`)
})

if (failures > 0) {
  process.stdout.write(`\nFAIL: ${failures} check(s) failed\n`)
  process.exit(1)
}
process.stdout.write("\ntui-clipboard-shim: all checks passed\n")
