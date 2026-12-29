import { strict as assert } from "node:assert"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { delimiter, join } from "node:path"
import {
  DISABLE_ENV,
  installClipboardShim,
  isDisabled,
  parseShimLogLine,
  readShimLogEntries,
  shimHopMessage,
  shimLogPath,
  shellQuote,
  sshArgs,
  wlPasteScript,
  xclipScript,
} from "../../../../../src/contexts/clipboard/infrastructure/tui/clipboard-shim.ts"

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52])
const B64 = PNG.toString("base64")

const TUNNEL = {
  user: "deskuser",
  host: "desktop.example",
  port: 10022,
  identityFile: "/home/remote/.ssh/lacode_notify",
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
    identityFile: "/home/it's a path/.ssh/key with spaces",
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

// --- diagnostics: generated script content ---------------------------------

await check("generated scripts bake log paths, log_diag and hop strings", async () => {
  const { dataHome, env } = fresh()
  const log = shimLogPath(env)
  const logDir = join(dataHome, "opencode", "lacode")
  for (const script of [wlPasteScript(TUNNEL, undefined, env), xclipScript(TUNNEL, undefined, env)]) {
    assert.ok(script.includes("log_diag()"), "must define log_diag")
    assert.ok(script.includes(`log_dir=${shellQuote(logDir)}`), "must bake log_dir literal")
    assert.ok(script.includes(`log_file=${shellQuote(log)}`), "must bake log_file literal")
    for (const hop of ["ssh-failed", "ssh-empty", "remote-denied", "decode-failed", "mktemp-failed"]) {
      assert.ok(script.includes(hop), `must log hop ${hop}`)
    }
    const syntax = spawnSync("sh", ["-n"], { input: script, encoding: "utf8", timeout: 10000 })
    assert.equal(syntax.status, 0, `sh -n: ${syntax.stderr}`)
  }
})

// --- diagnostics: execution (stdout purity + status 0 on every failure) ----

const shimLog = (dataHome) => join(dataHome, "opencode", "lacode", "clipboard-shim.log")
const readLog = (dataHome) => {
  try {
    return readFileSync(shimLog(dataHome), "utf8")
  } catch {
    return ""
  }
}

await check("ssh exit 255: empty stdout, status 0, ssh-failed/exit=255 logged", async () => {
  const { dataHome, bin, env } = fresh()
  writeScript(bin, "ssh", "#!/bin/sh\nexit 255\n")
  // Shadow the real tool so the fallback path emits nothing on stdout.
  writeScript(bin, "wl-paste", "#!/bin/sh\nexit 0\n")
  installClipboardShim(depsFor(env))
  const result = run(join(wrapperDir(dataHome), "wl-paste"), ["-t", "image/png"], env)
  assert.equal(result.status, 0)
  assert.equal(result.stdout.length, 0, "stdout must stay pure on failure")
  const log = readLog(dataHome)
  assert.ok(log.includes("ssh-failed"), log)
  assert.ok(log.includes("exit=255"), log)
})

await check("remote denied: empty stdout, status 0, remote-denied logged", async () => {
  const { dataHome, bin, env } = fresh()
  writeScript(bin, "ssh", `#!/bin/sh\nprintf '%s\\n' '{"ok":false,"error":"denied"}'\n`)
  writeScript(bin, "wl-paste", "#!/bin/sh\nexit 0\n")
  installClipboardShim(depsFor(env))
  const result = run(join(wrapperDir(dataHome), "wl-paste"), ["-t", "image/png"], env)
  assert.equal(result.status, 0)
  assert.equal(result.stdout.length, 0)
  assert.ok(readLog(dataHome).includes("remote-denied"))
})

await check("invalid base64: empty stdout, status 0, decode-failed logged", async () => {
  const { dataHome, bin, env } = fresh()
  writeScript(bin, "ssh", `#!/bin/sh\nprintf '%s\\n' '{"ok":true,"size":3,"data":"!!!"}'\n`)
  writeScript(bin, "wl-paste", "#!/bin/sh\nexit 0\n")
  installClipboardShim(depsFor(env))
  const result = run(join(wrapperDir(dataHome), "wl-paste"), ["-t", "image/png"], env)
  assert.equal(result.status, 0)
  assert.equal(result.stdout.length, 0)
  assert.ok(readLog(dataHome).includes("decode-failed"))
})

await check("valid base64: raw bytes on stdout, status 0, no diagnostics written", async () => {
  const { dataHome, bin, env } = fresh()
  writeScript(bin, "ssh", `#!/bin/sh\nprintf '%s\\n' '{"ok":true,"size":${PNG.length},"data":"${B64}"}'\n`)
  installClipboardShim(depsFor(env))
  const result = run(join(wrapperDir(dataHome), "wl-paste"), ["-t", "image/png"], env)
  assert.equal(result.status, 0)
  assert.deepEqual(result.stdout, PNG)
  assert.equal(readLog(dataHome), "", "a clean fetch must not write diagnostics")
})

// --- diagnostics: pure reader/mapper helpers -------------------------------

const NOW_ISO = new Date().toISOString().replace(/\.\d{3}Z$/, "Z")
const OLD_ISO = new Date(Date.now() - 60 * 60 * 1000).toISOString().replace(/\.\d{3}Z$/, "Z")

await check("parseShimLogLine: tab-split, timestamp validation, malformed lines", async () => {
  assert.deepEqual(parseShimLogLine(`${NOW_ISO}\tssh-failed\texit=255\t`), {
    at: NOW_ISO,
    hop: "ssh-failed",
    code: "exit=255",
    detail: "",
  })
  assert.deepEqual(parseShimLogLine(`${NOW_ISO}\tremote-denied\tresponse\t{"error":"denied"}`), {
    at: NOW_ISO,
    hop: "remote-denied",
    code: "response",
    detail: '{"error":"denied"}',
  })
  assert.equal(parseShimLogLine("not-a-timestamp\thop\tcode\tdetail"), null)
  assert.equal(parseShimLogLine(`${NOW_ISO}\tonly\tthree`), null)
})

await check("readShimLogEntries: age filter, limit, last-in-file-order, missing file", async () => {
  const { dataHome } = fresh()
  const log = shimLogPath({ XDG_DATA_HOME: dataHome })
  mkdirSync(join(dataHome, "opencode", "lacode"), { recursive: true })
  const lines = [
    `${OLD_ISO}\tssh-failed\texit=1\told`,
    `${NOW_ISO}\tssh-empty\tno-output\t`,
    `${NOW_ISO}\tdecode-failed\tbase64\tlen=3`,
    "garbage line",
  ]
  writeFileSync(log, lines.join("\n") + "\n")
  const all = readShimLogEntries(log)
  assert.equal(all.length, 3, "malformed line dropped; old + 2 fresh kept without age filter")
  assert.deepEqual(all.map((e) => e.hop), ["ssh-failed", "ssh-empty", "decode-failed"])
  const limited = readShimLogEntries(log, { limit: 1 })
  assert.deepEqual(limited.map((e) => e.hop), ["decode-failed"], "limit returns the LAST entries")
  const freshOnly = readShimLogEntries(log, { maxAgeMs: 60_000 })
  assert.equal(freshOnly.length, 2, "age filter drops the old entry")
  assert.deepEqual(freshOnly.map((e) => e.hop), ["ssh-empty", "decode-failed"])
  assert.deepEqual(readShimLogEntries(join(dataHome, "missing.log")), [], "missing file -> []")
})

await check("shimHopMessage: exact messages for every hop case", async () => {
  const cases = [
    [{ hop: "ssh-failed", code: "exit=255", detail: "" }, "error", "Image paste failed: ssh to the desktop could not connect (exit 255) — check the tunnel (lacode tunnel preflight, docs/TUNNEL.md)"],
    [{ hop: "ssh-failed", code: "exit=1", detail: "" }, "error", "Image paste failed: ssh to the desktop exited exit=1"],
    [{ hop: "ssh-empty", code: "no-output", detail: "" }, "error", "Image paste failed: the desktop returned no clipboard response"],
    [{ hop: "remote-denied", code: "response", detail: '{"error":"denied"}' }, "warn", "Desktop refused the clipboard request — set LACODE_RECEIVE_CLIPBOARD=1 in ~/.config/opencode/receive.env on the desktop"],
    [{ hop: "remote-denied", code: "response", detail: '{"error":"no-image"}' }, "warn", "No image on the desktop clipboard"],
    [{ hop: "remote-denied", code: "response", detail: '{"error":"too-large"}' }, "warn", "Image too large for the desktop clipboard cap (LACODE_IMAGE_MAX_BYTES)"],
    [{ hop: "remote-denied", code: "response", detail: '{"error":"other"}' }, "warn", 'Desktop refused the clipboard request: {"error":"other"}'],
    [{ hop: "decode-failed", code: "base64", detail: "len=3" }, "error", "Clipboard image corrupted in transit (base64 decode failed)"],
    [{ hop: "mktemp-failed", code: "no-temp-file", detail: "" }, "error", "Could not create a temp file for the clipboard image"],
    [{ hop: "mystery", code: "x", detail: "a  b" }, "warn", "Clipboard shim failed: mystery x a b"],
  ]
  for (const [entry, level, message] of cases) {
    assert.deepEqual(shimHopMessage(entry), { level, message })
  }
})

await check("install failure: throwing resolveBinary yields reason=error with detail", async () => {
  const { env } = fresh()
  const result = installClipboardShim(
    depsFor(env, {
      resolveBinary: () => {
        throw new Error("probe exploded")
      },
    }),
  )
  assert.equal(result.installed, false)
  assert.equal(result.reason, "error")
  assert.equal(typeof result.detail, "string")
  assert.ok(result.detail.length > 0)
  assert.ok(result.detail.includes("probe exploded"))
})

if (failures > 0) {
  process.stdout.write(`\nFAIL: ${failures} check(s) failed\n`)
  process.exit(1)
}
process.stdout.write("\ntui-clipboard-shim: all checks passed\n")
