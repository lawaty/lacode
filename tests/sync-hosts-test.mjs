// Offline suite for scripts/sync-hosts.mjs.
//
// The script talks to remote hosts only through `ssh`, so the suite puts a fake
// `ssh` executable first on PATH. It records every argv, serves a config for
// the read calls, captures the rewritten config from the write call, and plays
// it back for the verification read. The real ssh and the real hosts are never
// reached.
//
// The properties worth pinning:
//
//   * the install call names the exact version in package.json;
//   * the old file:// LaCode entry and the appended @lawaty/lacode@0.0.0 entry
//     collapse into ONE entry carrying the omniroute options;
//   * the backup is issued before the write;
//   * dry-run and no-host runs invoke ssh zero times;
//   * a host without opencode is skipped, not failed.

import { test } from "node:test"
import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fileURLToPath } from "node:url"

import { timerInstallRemote } from "../scripts/sync-hosts.mjs"

const REPO = fileURLToPath(new URL("..", import.meta.url))
const SCRIPT = join(REPO, "scripts", "sync-hosts.mjs")
const PACKAGE = "@lawaty/lacode"
const VERSION = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version
const EXPECTED = `${PACKAGE}@${VERSION}`

const OMNIROUTE = {
  enabled: true,
  apiKey: "sk-test-do-not-log",
  combo: "free",
  models: ["provider/model"],
}

const FAKE_SSH = String.raw`#!/usr/bin/env node
const fs = require("fs")
const path = require("path")

const args = process.argv.slice(2)
const log = process.env.FAKE_SSH_LOG
if (log) fs.appendFileSync(log, JSON.stringify(args) + "\n")

const command = args[args.length - 1] || ""

if (command.includes(" plugin ") && command.includes("@lawaty/lacode@")) {
  const state = process.env.FAKE_SSH_STATE
  const counter = state ? path.join(state, "ssh-install-calls") : ""
  let calls = 0
  if (counter && fs.existsSync(counter)) calls = Number(fs.readFileSync(counter, "utf8")) || 0
  calls += 1
  if (counter) fs.writeFileSync(counter, String(calls))

  if (process.env.FAKE_SSH_INSTALL_EXIT) {
    if (process.env.FAKE_SSH_INSTALL_STDOUT) process.stdout.write(process.env.FAKE_SSH_INSTALL_STDOUT)
    if (process.env.FAKE_SSH_INSTALL_STDERR) process.stderr.write(process.env.FAKE_SSH_INSTALL_STDERR)
    process.exit(Number(process.env.FAKE_SSH_INSTALL_EXIT))
  }
  if (process.env.FAKE_SSH_INSTALL_FAIL_FIRST === "1" && calls === 1) {
    if (process.env.FAKE_SSH_INSTALL_STDOUT) process.stdout.write(process.env.FAKE_SSH_INSTALL_STDOUT)
    if (process.env.FAKE_SSH_INSTALL_STDERR) process.stderr.write(process.env.FAKE_SSH_INSTALL_STDERR)
    else process.stderr.write("\x1b[31mNo matching version found for @lawaty/lacode@" + (process.env.FAKE_VERSION || "") + "\x1b[0m\n")
    process.exit(1)
  }
  process.stdout.write(process.env.FAKE_SSH_NO_OPENCODE === "1" ? "NO_OPENCODE\\n" : "INSTALLED\\n")
  process.exit(0)
}

if (command.includes("--install-timer")) {
  if (process.env.FAKE_SSH_TIMER_EXIT) {
    if (process.env.FAKE_SSH_TIMER_STDOUT) process.stdout.write(process.env.FAKE_SSH_TIMER_STDOUT)
    if (process.env.FAKE_SSH_TIMER_STDERR) process.stderr.write(process.env.FAKE_SSH_TIMER_STDERR)
    process.exit(Number(process.env.FAKE_SSH_TIMER_EXIT))
  }
  process.stdout.write("TIMER_OK\n")
  process.exit(0)
}

if (command.includes("python3 -c")) {
  const body = fs.readFileSync(0, "utf8")
  if (process.env.FAKE_SSH_AUTH_LOG) fs.writeFileSync(process.env.FAKE_SSH_AUTH_LOG, body)
  process.stdout.write((process.env.FAKE_SSH_AUTH_OUTPUT || "IDENTICAL") + "\n")
  process.exit(0)
}

if (command.includes("HELPER_OK")) {
  process.stdout.write((process.env.FAKE_SSH_HELPER || "HELPER_OK") + "\n")
  process.exit(0)
}

if (command.includes("find") && command.includes("plugins")) {
  process.stdout.write(process.env.FAKE_SSH_PLUGINS_LISTING || "lacode.ts\nother-plugin.js\n")
  process.exit(0)
}

if (/^cat\s+>/.test(command)) {
  const body = fs.readFileSync(0, "utf8")
  const state = process.env.FAKE_SSH_STATE
  if (state) fs.writeFileSync(path.join(state, "written.jsonc"), body)
  process.exit(0)
}

if (/^cp\s+-a\s+/.test(command)) process.exit(0)

if (/^cat\s+/.test(command)) {
  const state = process.env.FAKE_SSH_STATE
  const written = state ? path.join(state, "written.jsonc") : ""
  if (written && fs.existsSync(written)) process.stdout.write(fs.readFileSync(written, "utf8"))
  else process.stdout.write(fs.readFileSync(process.env.FAKE_SSH_FIXTURE_FILE, "utf8"))
  process.exit(0)
}

process.exit(0)
`

// Stand-in for `npm view ... version`. The first call can be made to fail so a
// test can watch the registry wait retry; later calls report the version.
const FAKE_NPM = String.raw`#!/usr/bin/env node
const fs = require("fs")
const path = require("path")

const args = process.argv.slice(2)
const log = process.env.FAKE_NPM_LOG
if (log) fs.appendFileSync(log, JSON.stringify(args) + "\n")

const state = process.env.FAKE_NPM_STATE
const counter = state ? path.join(state, "npm-calls") : ""
let calls = 0
if (counter && fs.existsSync(counter)) calls = Number(fs.readFileSync(counter, "utf8")) || 0
calls += 1
if (counter) fs.writeFileSync(counter, String(calls))

if (process.env.FAKE_NPM_FAIL_FIRST === "1" && calls === 1) process.exit(1)

process.stdout.write((process.env.FAKE_NPM_VERSION || "") + "\n")
process.exit(0)
`

function setup(t, options = {}) {
  const root = mkdtempSync(join(tmpdir(), "lacode-sync-hosts-"))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const bin = join(root, "bin")
  const home = join(root, "home")
  const state = join(root, "state")
  mkdirSync(bin, { recursive: true })
  mkdirSync(home, { recursive: true })
  mkdirSync(state, { recursive: true })

  const fixture = options.fixture ?? {
    $schema: "https://opencode.ai/config.json",
    theme: "lacode",
    plugin: [
      ["file:///home/lawaty/Projects/lacode/dist/index.js", { omniroute: OMNIROUTE }],
      "@lawaty/lacode@0.0.0",
    ],
  }
  const fixturePath = join(root, "fixture.jsonc")
  if (options.fixtureText !== undefined) writeFileSync(fixturePath, options.fixtureText)
  else writeFileSync(fixturePath, JSON.stringify(fixture, null, 2) + "\n")

  const ssh = join(bin, "ssh")
  writeFileSync(ssh, FAKE_SSH)
  chmodSync(ssh, 0o755)

  const npm = join(bin, "npm")
  writeFileSync(npm, FAKE_NPM)
  chmodSync(npm, 0o755)

  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    OC_SYNC_ENV_FILE: join(root, "missing.env"),
    OC_HOSTS_FILE: join(root, "missing.hosts"),
    FAKE_SSH_LOG: join(root, "ssh.log"),
    FAKE_SSH_STATE: state,
    FAKE_SSH_FIXTURE_FILE: fixturePath,
    FAKE_SSH_HELPER: options.helper ?? "HELPER_OK",
    FAKE_NPM_LOG: join(root, "npm.log"),
    FAKE_NPM_STATE: state,
    FAKE_NPM_VERSION: VERSION,
  }
  delete env.npm_package_version
  delete env.LACODE_SYNC
  delete env.LACODE_SYNC_DRY_RUN
  delete env.LACODE_SYNC_NO_WAIT
  delete env.LACODE_SYNC_WAIT_SECONDS
  delete env.LACODE_SYNC_STRICT
  delete env.OC_HOSTS
  delete env.OC_AUTH_FILE
  delete env.OC_AUTH_PROVIDERS
  delete env.FAKE_SSH_AUTH_LOG
  delete env.FAKE_SSH_AUTH_OUTPUT
  // Always point at a local auth file inside the scratch root (absent unless a
  // test supplies one), so a developer's real ~/.local auth store can never
  // leak a key into the suite.
  env.OC_AUTH_FILE = join(root, "missing-auth.json")
  if (options.auth) {
    const authPath = join(root, "auth.json")
    writeFileSync(authPath, JSON.stringify(options.auth, null, 2) + "\n")
    env.OC_AUTH_FILE = authPath
    env.FAKE_SSH_AUTH_LOG = join(root, "auth.log")
    if (options.authOutput) env.FAKE_SSH_AUTH_OUTPUT = options.authOutput
  }
  if (options.noOpencode) env.FAKE_SSH_NO_OPENCODE = "1"
  if (options.npmFailFirst) env.FAKE_NPM_FAIL_FIRST = "1"
  if (options.installFailFirst) env.FAKE_SSH_INSTALL_FAIL_FIRST = "1"
  if (options.installExit !== undefined) env.FAKE_SSH_INSTALL_EXIT = String(options.installExit)
  if (options.installStdout !== undefined) env.FAKE_SSH_INSTALL_STDOUT = options.installStdout
  if (options.installStderr !== undefined) env.FAKE_SSH_INSTALL_STDERR = options.installStderr
  if (options.timerExit !== undefined) env.FAKE_SSH_TIMER_EXIT = String(options.timerExit)
  if (options.timerStderr !== undefined) env.FAKE_SSH_TIMER_STDERR = options.timerStderr
  if (options.timerStdout !== undefined) env.FAKE_SSH_TIMER_STDOUT = options.timerStdout
  if (options.env) Object.assign(env, options.env)

  return { root, state, log: env.FAKE_SSH_LOG, npmLog: env.FAKE_NPM_LOG, env }
}

function run(env) {
  return spawnSync(process.execPath, [SCRIPT], {
    cwd: REPO,
    env,
    encoding: "utf8",
    timeout: 30000,
  })
}

function calls(log) {
  if (!existsSync(log)) return []
  return readFileSync(log, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line))
}

test("sync-hosts normalizes the LaCode entries and preserves omniroute options", (t) => {
  const { state, log, env } = setup(t)
  const result = run({ ...env, OC_HOSTS: "host-a" })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /host-a: ok/)
  assert.match(result.stdout, /summary: 1 ok, 0 warn, 0 skipped, 0 failed/)

  const sshCalls = calls(log)
  const install = sshCalls.find((args) => args[args.length - 1].includes(" plugin "))
  assert.ok(install, "the install ssh call was made")
  const installCommand = install[install.length - 1]
  assert.match(installCommand, new RegExp(`"${EXPECTED}"`), installCommand)
  assert.equal(
    (installCommand.match(new RegExp(`@lawaty/lacode@[^"\\s]+`, "g")) || []).length,
    1,
    "the install command names exactly one LaCode version",
  )

  const backup = sshCalls.find((args) => args[args.length - 1].startsWith("cp -a "))
  assert.ok(backup, "the backup cp was issued")
  assert.match(backup[backup.length - 1], /\.bak-lacode-sync/)

  const writtenPath = join(state, "written.jsonc")
  assert.ok(existsSync(writtenPath), "the normalized config was written")
  const text = readFileSync(writtenPath, "utf8")
  assert.ok(text.endsWith("\n"), "the written config ends with a newline")

  const written = JSON.parse(text)
  assert.equal(written.plugin.length, 1, "exactly one plugin entry remains")
  const entry = written.plugin[0]
  assert.ok(Array.isArray(entry), "the entry keeps its options")
  assert.equal(entry[0], EXPECTED)
  assert.deepEqual(entry[1], { omniroute: OMNIROUTE }, "the omniroute options survive")
  assert.equal(written.$schema, "https://opencode.ai/config.json")
  assert.equal(written.theme, "lacode")

  const cpIndex = sshCalls.findIndex((args) => args[args.length - 1].startsWith("cp -a "))
  const writeIndex = sshCalls.findIndex((args) => /^cat\s+>/.test(args[args.length - 1]))
  assert.ok(cpIndex >= 0 && writeIndex > cpIndex, "the backup is issued before the write")

  assert.doesNotMatch(result.stdout + result.stderr, /sk-test-do-not-log/, "logs do not leak the api key")
})

test("sync-hosts waits for the published version before touching a host", (t) => {
  const { log, npmLog, env } = setup(t, { npmFailFirst: true })
  const result = run({ ...env, OC_HOSTS: "host-a" })

  assert.equal(result.status, 0, result.stderr)
  assert.ok(
    result.stdout.includes(`waiting for ${EXPECTED} in the registry (up to 600s)`),
    result.stdout,
  )

  const npmCalls = calls(npmLog)
  assert.equal(npmCalls.length, 2, "npm view failed once and then succeeded")
  assert.deepEqual(npmCalls[1], ["view", EXPECTED, "version"])

  assert.match(result.stdout, /host-a: ok/)
  assert.match(result.stdout, /summary: 1 ok, 0 warn, 0 skipped, 0 failed/)
  const sshCalls = calls(log)
  assert.ok(
    sshCalls.some((args) => args[args.length - 1].includes(" plugin ")),
    "the install call ran after the version became available",
  )
})

test("sync-hosts skips the registry wait when LACODE_SYNC_NO_WAIT=1", (t) => {
  const { log, npmLog, env } = setup(t, { npmFailFirst: true })
  const result = run({ ...env, OC_HOSTS: "host-a", LACODE_SYNC_NO_WAIT: "1" })

  assert.equal(result.status, 0, result.stderr)
  assert.doesNotMatch(result.stdout, /waiting for/)
  assert.doesNotMatch(result.stdout, /not in the registry after/)
  assert.equal(existsSync(npmLog), false, "npm was never polled")
  assert.match(result.stdout, /host-a: ok/)
  assert.ok(
    calls(log).some((args) => args[args.length - 1].includes(" plugin ")),
    "the install call was still attempted",
  )
})

test("sync-hosts reports the last install error line when a host install fails", (t) => {
  const { env } = setup(t, {
    env: {
      FAKE_SSH_INSTALL_EXIT: "1",
      FAKE_SSH_INSTALL_STDERR:
        "npm warn using --force\n404 Not Found - GET https://registry.npmjs.org/@lawaty%2flacode\n",
    },
  })
  const result = run({ ...env, OC_HOSTS: "host-a" })

  assert.equal(result.status, 0, result.stderr)
  assert.ok(
    result.stdout.includes(
      "host-a: failed (install exit 1: 404 Not Found - GET https://registry.npmjs.org/@lawaty%2flacode)",
    ),
    result.stdout,
  )
  assert.match(result.stdout, /summary: 0 ok, 0 warn, 0 skipped, 1 failed/)
})

test("sync-hosts dry run prints the planned commands and runs nothing", (t) => {
  const { log, env } = setup(t)
  const result = run({ ...env, OC_HOSTS: "host-a", LACODE_SYNC_DRY_RUN: "1" })

  assert.equal(result.status, 0, result.stderr)
  assert.equal(existsSync(log), false, "ssh was never invoked")
  assert.match(result.stdout, /host-a: would run/)
  assert.ok(result.stdout.includes(EXPECTED), result.stdout)
  assert.match(result.stdout, /ssh -o BatchMode=yes -o ConnectTimeout=8 host-a/)
  assert.match(result.stdout, /nothing was run/)
  // timer install is part of the per-host plan (package-cache candidate first,
  // then the two older candidates).
  const planned = timerInstallRemote(VERSION)
  assert.match(result.stdout, /--install-timer --stable/)
  assert.ok(planned.includes(`$HOME/.cache/opencode/packages/${PACKAGE}@${VERSION}/node_modules/${PACKAGE}/scripts/refresh-pool.mjs`), planned)
  assert.ok(planned.indexOf(`$HOME/.cache/opencode/packages/${PACKAGE}@${VERSION}/node_modules/${PACKAGE}/scripts/refresh-pool.mjs`) < planned.indexOf("$HOME/.cache/opencode/node_modules/@lawaty/lacode/scripts/refresh-pool.mjs"), "package-cache candidate is probed first: " + planned)
  assert.ok(planned.includes("$HOME/.cache/opencode/node_modules/@lawaty/lacode/scripts/refresh-pool.mjs"), planned)
  assert.ok(planned.includes("$HOME/.config/opencode/node_modules/@lawaty/lacode/scripts/refresh-pool.mjs"), planned)
  // dry-run prints the exact planned timer command line.
  assert.ok(result.stdout.includes(planned), result.stdout)
})

test("sync-hosts includes the timer install command in the real per-host ssh plan", (t) => {
  const { log, env } = setup(t)
  const result = run({ ...env, OC_HOSTS: "host-a", LACODE_SYNC_NO_WAIT: "1" })

  assert.equal(result.status, 0, result.stderr)
  const sshCalls = calls(log)
  const timer = sshCalls.find((args) => String(args[args.length - 1]).includes("--install-timer --stable"))
  assert.ok(timer, "a timer install ssh call was made")
  const command = timer[timer.length - 1]
  assert.ok(command.includes(`$HOME/.cache/opencode/packages/${PACKAGE}@${VERSION}/node_modules/${PACKAGE}/scripts/refresh-pool.mjs`), command)
  assert.ok(command.indexOf(`$HOME/.cache/opencode/packages/${PACKAGE}@${VERSION}/node_modules/${PACKAGE}/scripts/refresh-pool.mjs`) < command.indexOf("$HOME/.cache/opencode/node_modules/@lawaty/lacode/scripts/refresh-pool.mjs"), "package-cache candidate is probed first: " + command)
  assert.ok(command.includes("$HOME/.cache/opencode/node_modules/@lawaty/lacode/scripts/refresh-pool.mjs"), command)
  assert.ok(command.includes("$HOME/.config/opencode/node_modules/@lawaty/lacode/scripts/refresh-pool.mjs"), command)
})

test("sync-hosts warns but continues when the remote timer install fails", (t) => {
  const { state, log, env } = setup(t, { timerExit: 2, timerStderr: "NO_REFRESH_SCRIPT\n" })
  const result = run({ ...env, OC_HOSTS: "host-a", LACODE_SYNC_NO_WAIT: "1" })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /host-a: ok/, "config normalization still succeeds")
  assert.match(result.stdout, /summary: 1 ok, 0 warn, 0 skipped, 0 failed/)
  // warning names the host and the timer failure
  assert.match(result.stderr + result.stdout, /host-a: timer install failed/)
  assert.match(result.stderr + result.stdout, /NO_REFRESH_SCRIPT/)

  // config normalization still ran (written file exists) despite timer failure.
  assert.ok(existsSync(join(state, "written.jsonc")), "the normalized config was written")
  const sshCalls = calls(log)
  assert.ok(sshCalls.some((args) => String(args[args.length - 1]).includes(" plugin ")), "install ran")
  assert.ok(sshCalls.some((args) => String(args[args.length - 1]).includes("HELPER_OK")), "capability check still ran after timer failure")
})

test("sync-hosts with no hosts exits 0 and says so", (t) => {
  const { log, env } = setup(t)
  const result = run({ ...env, OC_HOSTS: "" })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /no hosts configured/)
  assert.equal(existsSync(log), false, "ssh was never invoked")
})

test("sync-hosts records a host without opencode as skipped", (t) => {
  const { state, log, env } = setup(t, { noOpencode: true })
  const result = run({ ...env, OC_HOSTS: "host-a" })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /host-a: skipped \(no opencode\)/)
  assert.match(result.stdout, /summary: 0 ok, 0 warn, 1 skipped, 0 failed/)
  assert.equal(existsSync(join(state, "written.jsonc")), false, "the config was not read or written")
  assert.equal(calls(log).length, 1, "only the install call ran")
})

test("sync-hosts warns when the host helper cannot run, without failing the run", (t) => {
  const { state, log, env } = setup(t, { helper: "HELPER_UNUSABLE node=v12.22.9" })
  const result = run({ ...env, OC_HOSTS: "host-a" })

  assert.equal(result.status, 0, result.stderr)
  assert.ok(
    result.stdout.includes(
      "host-a: warn (helper cannot run: node=v12.22.9; install node>=22 or a ~/bin/lacode wrapper)",
    ),
    result.stdout,
  )
  assert.match(result.stdout, /summary: 0 ok, 1 warn, 0 skipped, 0 failed/)
  assert.ok(existsSync(join(state, "written.jsonc")), "config normalization still happened")

  const sshCalls = calls(log)
  assert.ok(
    sshCalls.some((args) => args[args.length - 1].includes("HELPER_OK")),
    "the capability check ran",
  )
})

test("sync-hosts keeps a host with a runnable helper as ok", (t) => {
  const { env } = setup(t, { helper: "HELPER_OK" })
  const result = run({ ...env, OC_HOSTS: "host-a" })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /host-a: ok/)
  assert.match(result.stdout, /summary: 1 ok, 0 warn, 0 skipped, 0 failed/)
})

test("sync-hosts disables stale lacode shims in plugins/", (t) => {
  const { log, env } = setup(t, { env: { FAKE_SSH_PLUGINS_LISTING: "lacode.ts\nother-plugin.js\n" } })
  const result = run({ ...env, OC_HOSTS: "host-a" })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /shim disabled: lacode\.ts/)

  const sshCalls = calls(log)
  const move = sshCalls.find((args) => /^mv\s+/.test(args[args.length - 1]) && args[args.length - 1].includes("lacode.ts"))
  assert.ok(move, "a move is issued for lacode.ts")
  assert.match(move[move.length - 1], /lacode-plugin-shim\.disabled-/, "the move targets the disabled backup path")

  const otherMove = sshCalls.find((args) => /^mv\s+/.test(args[args.length - 1]) && args[args.length - 1].includes("other-plugin.js"))
  assert.equal(otherMove, undefined, "the other plugin file is not moved")
})

test("sync-hosts retries after clearing the installer cache when the first install fails", (t) => {
  const { log, env } = setup(t, {
    installFailFirst: true,
    installStderr: "\x1b[31mNo matching version found for @lawaty/lacode@" + VERSION + "\x1b[0m\n",
  })
  const result = run({ ...env, OC_HOSTS: "host-a" })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /host-a: retried after clearing the installer cache/)
  assert.match(result.stdout, /summary: 1 ok, 0 warn, 0 skipped, 0 failed/)

  const sshCalls = calls(log)
  const cleanupCalls = sshCalls.filter((args) => /rm -rf/.test(args[args.length - 1]))
  assert.equal(cleanupCalls.length, 1, "the cleanup command was issued exactly once")
  assert.equal(
    cleanupCalls[0][cleanupCalls[0].length - 1],
    `rm -rf "$HOME/.cache/opencode/packages/@lawaty/lacode@${VERSION}" "$HOME"/.bun/install/cache/@lawaty* 2>/dev/null || true`,
  )
})

test("sync-hosts reports the real error when the install retry also fails", (t) => {
  const { env } = setup(t, {
    installExit: 1,
    installStderr: "\x1b[0m\n\x1b[31mNo matching version found for @lawaty/lacode@" + VERSION + "\x1b[0m\n",
  })
  const result = run({ ...env, OC_HOSTS: "host-a" })

  assert.equal(result.status, 0, result.stderr)
  assert.ok(
    result.stdout.includes(
      "host-a: failed (install exit 1: No matching version found for @lawaty/lacode@" + VERSION + ")",
    ),
    result.stdout,
  )
  assert.match(result.stdout, /summary: 0 ok, 0 warn, 0 skipped, 1 failed/)
})

test("sync-hosts reports no stale shim when the listing has no lacode file", (t) => {
  const { log, env } = setup(t, { env: { FAKE_SSH_PLUGINS_LISTING: "other-plugin.js\n" } })
  const result = run({ ...env, OC_HOSTS: "host-a" })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /no stale shim/)

  const sshCalls = calls(log)
  const move = sshCalls.find((args) => /^mv\s+/.test(args[args.length - 1]))
  assert.equal(move, undefined, "no move command is issued")
})

test("sync-hosts dry run with a local auth store contacts no host", (t) => {
  const { log, env } = setup(t, { auth: { opencode: { key: "sk-test-do-not-log" } } })
  const result = run({
    ...env,
    OC_HOSTS: "host-a host-b",
    LACODE_SYNC_DRY_RUN: "1",
    LACODE_SYNC_NO_WAIT: "1",
  })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /dry run: 2 hosts, nothing was run/)
  assert.match(result.stdout, /auth: OC_AUTH_PROVIDERS is empty; skipping credential sync/)
  assert.equal(calls(log).length, 0, "dry run must not invoke ssh, even with a local auth store")
  assert.equal(existsSync(join(env.FAKE_SSH_STATE, "auth.log")), false, "no auth envelope is sent")
})

test("sync-hosts has no default opencode-go/opencode sync when OC_AUTH_PROVIDERS is unset or empty", (t) => {
  const { log, env } = setup(t, {
    auth: {
      opencode: { key: "sk-test-do-not-log" },
      "opencode-go": { key: "sk-other-do-not-log" },
    },
    authOutput: "UPDATED:opencode",
  })

  for (const providers of [undefined, ""]) {
    const runEnv = { ...env, OC_HOSTS: "host-a", LACODE_SYNC_NO_WAIT: "1" }
    if (providers === undefined) delete runEnv.OC_AUTH_PROVIDERS
    else runEnv.OC_AUTH_PROVIDERS = providers
    const result = run(runEnv)

    assert.equal(result.status, 0, result.stderr)
    assert.match(result.stdout, /host-a: ok/)
    assert.match(result.stdout, /host-a: auth: OC_AUTH_PROVIDERS is empty; skipping credential sync/)

    const authCalls = calls(log).filter((args) => String(args[args.length - 1]).includes("python3 -c"))
    assert.equal(authCalls.length, 0, "auth helper must not be invoked when OC_AUTH_PROVIDERS is empty")
    assert.equal(existsSync(env.FAKE_SSH_AUTH_LOG), false, "no auth envelope is sent")
  }
})

test("sync-hosts syncs an allowlisted provider and skips non-allowlisted ones", (t) => {
  const { log, env } = setup(t, {
    auth: {
      opencode: { key: "sk-test-do-not-log" },
      openrouter: { key: "sk-other-do-not-log" },
    },
    authOutput: "ADDED:opencode",
    env: { OC_AUTH_PROVIDERS: "opencode" },
  })
  const result = run({ ...env, OC_HOSTS: "host-a", LACODE_SYNC_NO_WAIT: "1" })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /host-a: ok/)
  assert.match(result.stdout, /host-a: auth: added opencode/)

  const authCalls = calls(log).filter((args) => String(args[args.length - 1]).includes("python3 -c"))
  assert.equal(authCalls.length, 1, "the auth helper is invoked once for the host")
  const envelope = JSON.parse(readFileSync(env.FAKE_SSH_AUTH_LOG, "utf8"))
  assert.deepEqual(Object.keys(envelope.providers).sort(), ["opencode", "openrouter"])
  assert.deepEqual(envelope.replace, ["opencode"])
  assert.equal(envelope.dryRun, false)

  // A non-allowlisted local provider missing on the remote is NOT added,
  // and a non-allowlisted differing provider is NOT overwritten.
  const localAuth = JSON.parse(readFileSync(env.OC_AUTH_FILE, "utf8"))
  const remoteAuth = {
    openrouter: { key: "sk-remote-different" },
    other: { key: "sk-remote-only" },
  }
  const helperHome = join(env.FAKE_SSH_STATE, "helper-home")
  mkdirSync(join(helperHome, ".local", "share", "opencode"), { recursive: true })
  writeFileSync(
    join(helperHome, ".local", "share", "opencode", "auth.json"),
    JSON.stringify(remoteAuth, null, 2) + "\n",
  )
  const helperScript = readFileSync(SCRIPT, "utf8").match(/const AUTH_HELPER = `([\s\S]*?)`\n\n\/\*\* Read the local auth store/)[1]
  const helperRun = spawnSync("python3", ["-c", helperScript], {
    env: { ...process.env, HOME: helperHome },
    input: JSON.stringify({ replace: ["opencode"], providers: localAuth, dryRun: false }),
    encoding: "utf8",
  })
  assert.equal(helperRun.status, 0, helperRun.stderr)
  assert.match(helperRun.stdout, /ADDED:opencode/)
  const merged = JSON.parse(
    readFileSync(join(helperHome, ".local", "share", "opencode", "auth.json"), "utf8"),
  )
  assert.deepEqual(merged.opencode, localAuth.opencode, "allowlisted missing provider is added")
  assert.deepEqual(merged.openrouter, remoteAuth.openrouter, "non-allowlisted differing provider is not overwritten")
  assert.deepEqual(merged.other, remoteAuth.other, "non-allowlisted remote-only provider is preserved")
})

test("sync-hosts accepts a real opencode.jsonc with comments and trailing commas", (t) => {
  const fixtureText = `{
  // opencode writes JSONC, not JSON
  "$schema": "https://opencode.ai/config.json",
  "plugin": [
    ["file:///home/lawaty/Projects/lacode/dist/index.js", { "omniroute": { "enabled": true } }],
    "@lawaty/lacode@0.0.0", // appended by the installer
  ],
}
`
  const { env } = setup(t, { fixtureText })
  const result = run({ ...env, OC_HOSTS: "host-a", LACODE_SYNC_NO_WAIT: "1" })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /host-a: ok/, result.stdout)
  const written = JSON.parse(readFileSync(join(env.FAKE_SSH_STATE, "written.jsonc"), "utf8"))
  const entries = written.plugin.filter((entry) => JSON.stringify(entry).includes("@lawaty/lacode"))
  assert.equal(entries.length, 1)
  assert.equal(entries[0][0], EXPECTED)
  assert.deepEqual(entries[0][1], { omniroute: { enabled: true } })
})

test("sync-hosts exits 1 under LACODE_SYNC_STRICT when a host fails", (t) => {
  const { env } = setup(t, { installExit: 1, installStderr: "boom\n" })
  const result = run({
    ...env,
    OC_HOSTS: "host-a",
    LACODE_SYNC_NO_WAIT: "1",
    LACODE_SYNC_STRICT: "1",
  })

  assert.equal(result.status, 1, result.stdout)
  assert.match(result.stdout, /summary: 0 ok, 0 warn, 0 skipped, 1 failed/)
})

test("sync-hosts honours the LACODE_SYNC kill switch without touching a host", (t) => {
  const { log, env } = setup(t, { auth: { opencode: { key: "sk-test-do-not-log" } } })
  const result = run({ ...env, OC_HOSTS: "host-a", LACODE_SYNC: "0" })

  assert.equal(result.status, 0, result.stderr)
  assert.match(result.stdout, /lacode sync: disabled/)
  assert.equal(calls(log).length, 0)
})


test("sync-hosts reads OC_AUTH_PROVIDERS from the env file", (t) => {
  const { log, env, root } = setup(t, { auth: { opencode: { key: "sk-test-do-not-log" } } })
  const envFile = join(root, "sync.env")
  writeFileSync(envFile, "OC_HOSTS=host-a\nOC_AUTH_PROVIDERS=foo bar\n")

  const runEnv = { ...env, OC_SYNC_ENV_FILE: envFile, LACODE_SYNC_NO_WAIT: "1" }
  delete runEnv.OC_HOSTS
  delete runEnv.OC_AUTH_PROVIDERS

  const result = run(runEnv)
  assert.equal(result.status, 0, result.stderr)

  const envelope = JSON.parse(readFileSync(env.FAKE_SSH_AUTH_LOG, "utf8"))
  assert.deepEqual(envelope.replace, ["foo", "bar"])
})
