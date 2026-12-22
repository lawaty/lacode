import { strict as assert } from "node:assert"
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs"
import { createServer } from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { readClipboardImage, resolveClipboardEnv } from "../src/lib/clipboard.ts"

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

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 1, 2, 3, 4, 5])
const XCLIP_ARGS = ["-selection", "clipboard", "-t", "image/png", "-o"]
const WLPASTE_ARGS = ["--type", "image/png"]

// Every run/have is injected: the suite never spawns a real binary and
// never touches the network.
const fakeRun = (scripts) => {
  const calls = []
  const run = async (cmd, args) => {
    calls.push([cmd, args])
    return scripts[cmd]
  }
  return { run, calls }
}

await check("linux xclip returns png bytes untouched", async () => {
  const { run, calls } = fakeRun({ xclip: { ok: true, stdout: PNG, stderr: "" } })
  const out = await readClipboardImage({ platform: "linux", env: { DISPLAY: ":0" }, run, have: (cmd) => cmd === "xclip" })
  assert.ok(out !== null, "expected image bytes")
  assert.ok(out.equals(PNG), "bytes must come back untouched")
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], ["xclip", XCLIP_ARGS])
})

await check("empty clipboard output resolves to null", async () => {
  const { run } = fakeRun({ xclip: { ok: true, stdout: Buffer.alloc(0), stderr: "" } })
  const out = await readClipboardImage({ platform: "linux", env: { DISPLAY: ":0" }, run, have: (cmd) => cmd === "xclip" })
  assert.equal(out, null)
})

await check("non-image bytes resolve to null", async () => {
  const { run } = fakeRun({ xclip: { ok: true, stdout: Buffer.from("definitely not an image"), stderr: "" } })
  const out = await readClipboardImage({ platform: "linux", env: { DISPLAY: ":0" }, run, have: (cmd) => cmd === "xclip" })
  assert.equal(out, null)
})

await check("wayland session falls back to xclip when wl-paste is absent", async () => {
  const { run, calls } = fakeRun({ xclip: { ok: true, stdout: PNG, stderr: "" } })
  const out = await readClipboardImage({
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-0" },
    run,
    have: (cmd) => cmd === "xclip",
  })
  assert.ok(out !== null, "expected image bytes")
  assert.ok(out.equals(PNG))
  assert.equal(calls.length, 1, "wl-paste must be skipped, not run")
  assert.deepEqual(calls[0], ["xclip", XCLIP_ARGS])
})

await check("non-zero exit resolves to null", async () => {
  const { run, calls } = fakeRun({ xclip: { ok: false, stdout: PNG, stderr: "xclip: error: no image" } })
  const out = await readClipboardImage({ platform: "linux", env: { DISPLAY: ":0" }, run, have: (cmd) => cmd === "xclip" })
  assert.equal(out, null)
  assert.equal(calls.length, 1)
})

await check("wayland session prefers wl-paste when both exist", async () => {
  const { run, calls } = fakeRun({
    "wl-paste": { ok: true, stdout: PNG, stderr: "" },
    xclip: { ok: true, stdout: PNG, stderr: "" },
  })
  const out = await readClipboardImage({
    platform: "linux",
    env: { WAYLAND_DISPLAY: "wayland-0" },
    run,
    have: () => true,
  })
  assert.ok(out !== null, "expected image bytes")
  assert.equal(calls.length, 1, "xclip must not run once wl-paste succeeds")
  assert.deepEqual(calls[0], ["wl-paste", WLPASTE_ARGS])
})

await check("darwin without pngpaste resolves to null without spawning", async () => {
  const { run, calls } = fakeRun({ pngpaste: { ok: true, stdout: PNG, stderr: "" } })
  const out = await readClipboardImage({ platform: "darwin", env: {}, run, have: () => false })
  assert.equal(out, null)
  assert.equal(calls.length, 0)
})

// ---------------------------------------------------------------------------
// resolveClipboardEnv: derive the GUI env a forced command / sshd session lacks.
// Real unix sockets in temp dirs, so statSync().isSocket() is genuinely tested
// rather than faked. Servers stay open for the fixture's lifetime: node removes
// the socket file when a listening server closes.
// ---------------------------------------------------------------------------

const makeSocket = (dir, name) => {
  const server = createServer()
  const socketPath = join(dir, name)
  return new Promise((resolve, reject) => {
    server.once("error", reject)
    server.listen(socketPath, () => resolve({ server, socketPath }))
  })
}

await check("resolveClipboardEnv fills missing XDG_RUNTIME_DIR/WAYLAND_DISPLAY/DISPLAY from fixture sockets", async () => {
  const root = mkdtempSync(join(tmpdir(), "clipenv-"))
  const x11 = join(root, "x11")
  mkdirSync(x11)
  const sockets = []
  try {
    sockets.push(await makeSocket(x11, "X7"))
    const runtimeRoot = join(root, "runtime-root")
    // No runtime dir for the uid yet: XDG/WAYLAND stay unset, X11 is independent.
    const before = resolveClipboardEnv({}, { uid: 1000, runtimeRoot, x11Dir: x11 })
    assert.equal(before.XDG_RUNTIME_DIR, undefined, "no runtime dir for the uid -> XDG stays unset")
    assert.equal(before.WAYLAND_DISPLAY, undefined, "no runtime dir -> no wayland display")
    assert.equal(before.DISPLAY, ":7", "X11 socket is found independently")

    // Now create the uid runtime dir with a wayland socket inside it.
    const uidDir = join(runtimeRoot, "1000")
    mkdirSync(uidDir, { recursive: true })
    sockets.push(await makeSocket(uidDir, "wayland-9"))
    const input = {}
    const out = resolveClipboardEnv(input, { uid: 1000, runtimeRoot, x11Dir: x11 })
    assert.equal(out.XDG_RUNTIME_DIR, uidDir)
    assert.equal(out.WAYLAND_DISPLAY, "wayland-9")
    assert.equal(out.DISPLAY, ":7")
    assert.deepEqual(input, {}, "input must not be mutated")
  } finally {
    for (const s of sockets) s.server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

await check("resolveClipboardEnv keeps pre-set values untouched", async () => {
  const root = mkdtempSync(join(tmpdir(), "clipenv-"))
  const x11 = join(root, "x11")
  mkdirSync(x11)
  const sockets = []
  try {
    sockets.push(await makeSocket(x11, "X3"))
    const input = {
      XDG_RUNTIME_DIR: "/custom/runtime",
      WAYLAND_DISPLAY: "wayland-custom",
      DISPLAY: ":99",
    }
    const out = resolveClipboardEnv(input, { uid: 1000, runtimeRoot: join(root, "none"), x11Dir: x11 })
    assert.equal(out.XDG_RUNTIME_DIR, "/custom/runtime")
    assert.equal(out.WAYLAND_DISPLAY, "wayland-custom")
    assert.equal(out.DISPLAY, ":99")
    assert.notEqual(out, input, "must return a copy, not the input object")
  } finally {
    for (const s of sockets) s.server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

await check("resolveClipboardEnv ignores .lock files and non-sockets, picks sorted first", async () => {
  const root = mkdtempSync(join(tmpdir(), "clipenv-"))
  const runtime = join(root, "runtime")
  const x11 = join(root, "x11")
  mkdirSync(runtime)
  mkdirSync(x11)
  const sockets = []
  try {
    // A .lock file and a regular file named like a socket must be ignored.
    writeFileSync(join(runtime, "wayland-0.lock"), "")
    writeFileSync(join(runtime, "wayland-1"), "not a socket")
    // Two real sockets: sorted order picks wayland-2 before wayland-3.
    sockets.push(await makeSocket(runtime, "wayland-3"))
    sockets.push(await makeSocket(runtime, "wayland-2"))
    // X11: a regular file X1 must be ignored; real socket X2 wins.
    writeFileSync(join(x11, "X1"), "not a socket")
    sockets.push(await makeSocket(x11, "X2"))
    const out = resolveClipboardEnv({}, {
      uid: 1000,
      runtimeRoot: root, // <root>/1000 does not exist -> XDG unset
      x11Dir: x11,
    })
    assert.equal(out.DISPLAY, ":2")
    // Put the wayland sockets under the uid dir to test wayland selection.
    const uidDir = join(root, "1000")
    mkdirSync(uidDir)
    writeFileSync(join(uidDir, "wayland-0.lock"), "")
    writeFileSync(join(uidDir, "wayland-1"), "not a socket")
    sockets.push(await makeSocket(uidDir, "wayland-3"))
    sockets.push(await makeSocket(uidDir, "wayland-2"))
    const out2 = resolveClipboardEnv({}, { uid: 1000, runtimeRoot: root, x11Dir: x11 })
    assert.equal(out2.WAYLAND_DISPLAY, "wayland-2", "sorted first real socket, not .lock/file/wayland-3")
  } finally {
    for (const s of sockets) s.server.close()
    rmSync(root, { recursive: true, force: true })
  }
})

await check("resolveClipboardEnv leaves non-Linux env untouched (same object)", async () => {
  const input = { PATH: "/bin", HOME: "/home/someone" }
  const out = resolveClipboardEnv(input, { platform: "darwin" })
  assert.equal(out, input, "non-Linux returns the exact input object")
  assert.deepEqual(out, { PATH: "/bin", HOME: "/home/someone" }, "PATH must not gain ~/.local/bin on non-Linux")
})

await check("resolveClipboardEnv never throws on missing/unreadable dirs", async () => {
  const out = resolveClipboardEnv({}, {
    uid: 1000,
    runtimeRoot: "/no/such/runtime/root",
    x11Dir: "/no/such/x11/dir",
  })
  assert.deepEqual(out, {}, "no HOME -> no PATH change, no GUI vars derived")
})

// ---------------------------------------------------------------------------
// PATH: sshd's forced-command PATH omits ~/.local/bin, where wl-paste lives.
// The probe and spawn both receive this env, so the directory must be present
// exactly once, at the front, with every existing entry preserved in order.
// ---------------------------------------------------------------------------

await check("resolveClipboardEnv prepends ~/.local/bin when HOME is set and PATH lacks it", async () => {
  const home = "/home/tester"
  const input = { HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin" }
  const out = resolveClipboardEnv(input, {
    uid: 1000,
    runtimeRoot: "/no/such/runtime/root",
    x11Dir: "/no/such/x11/dir",
  })
  assert.equal(out.PATH, `${home}/.local/bin:/usr/local/bin:/usr/bin:/bin`)
  assert.deepEqual(input, { HOME: home, PATH: "/usr/local/bin:/usr/bin:/bin" }, "input must not be mutated")
})

await check("resolveClipboardEnv does not duplicate an already-present ~/.local/bin entry", async () => {
  const home = "/home/tester"
  const path = `/opt/bin:${home}/.local/bin:/usr/bin`
  const out = resolveClipboardEnv({ HOME: home, PATH: path }, {
    uid: 1000,
    runtimeRoot: "/no/such/runtime/root",
    x11Dir: "/no/such/x11/dir",
  })
  assert.equal(out.PATH, path, "an exact existing segment is left completely alone")
})

await check("resolveClipboardEnv matches PATH segments exactly, not substrings", async () => {
  const home = "/home/tester"
  // A segment that merely CONTAINS the local bin path is not the same entry.
  const path = `/opt${home}/.local/bin-extra:/usr/bin`
  const out = resolveClipboardEnv({ HOME: home, PATH: path }, {
    uid: 1000,
    runtimeRoot: "/no/such/runtime/root",
    x11Dir: "/no/such/x11/dir",
  })
  assert.equal(out.PATH, `${home}/.local/bin:${path}`)
})

await check("resolveClipboardEnv handles unset PATH with a sane default", async () => {
  const home = "/home/tester"
  const out = resolveClipboardEnv({ HOME: home }, {
    uid: 1000,
    runtimeRoot: "/no/such/runtime/root",
    x11Dir: "/no/such/x11/dir",
  })
  assert.equal(out.PATH, `${home}/.local/bin:/usr/local/bin:/usr/bin:/bin`)
})

await check("resolveClipboardEnv handles empty PATH with a sane default", async () => {
  const home = "/home/tester"
  const out = resolveClipboardEnv({ HOME: home, PATH: "" }, {
    uid: 1000,
    runtimeRoot: "/no/such/runtime/root",
    x11Dir: "/no/such/x11/dir",
  })
  assert.equal(out.PATH, `${home}/.local/bin:/usr/local/bin:/usr/bin:/bin`)
})

await check("resolveClipboardEnv does not throw when HOME is unset", async () => {
  const out = resolveClipboardEnv({ PATH: "/usr/bin:/bin" }, {
    uid: 1000,
    runtimeRoot: "/no/such/runtime/root",
    x11Dir: "/no/such/x11/dir",
  })
  assert.equal(out.PATH, "/usr/bin:/bin", "no HOME -> PATH untouched")
})

await check("readClipboardImage hands the enriched PATH to both have and run", async () => {
  const home = "/home/tester"
  const seen = []
  const run = async (cmd, args, env) => {
    seen.push(["run", cmd, env.PATH])
    return { ok: true, stdout: PNG, stderr: "" }
  }
  const have = (cmd, env) => {
    seen.push(["have", cmd, env.PATH])
    return cmd === "wl-paste"
  }
  const out = await readClipboardImage({
    platform: "linux",
    env: { HOME: home, PATH: "/usr/bin:/bin", WAYLAND_DISPLAY: "wayland-0" },
    run,
    have,
  })
  assert.ok(out !== null)
  const expected = `${home}/.local/bin:/usr/bin:/bin`
  assert.equal(seen.length, 2)
  assert.deepEqual(seen[0], ["have", "wl-paste", expected])
  assert.deepEqual(seen[1], ["run", "wl-paste", expected])
})

if (failures > 0) {
  process.stdout.write(`\nFAIL: ${failures} check(s) failed\n`)
  process.exit(1)
}
process.stdout.write("\nclipboard: all checks passed\n")
