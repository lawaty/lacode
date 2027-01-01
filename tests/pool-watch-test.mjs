import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import test, { describe } from "node:test"

import {
  buildPoolViewData,
  buildPoolViewLines,
  formatRemaining,
  isQuitKey,
  parsePoolCliArgs,
  renderPoolStatus,
  renderPoolStatusJson,
  slotStatus,
  startPoolWatch,
} from "../src/lib/pool-watch.ts"

function withTemp(fn) {
  const dir = mkdtempSync(join(tmpdir(), "lacode-pool-watch-"))
  const cleanup = () => rmSync(dir, { recursive: true, force: true })
  try {
    const result = fn(dir)
    if (result && typeof result.then === "function") {
      return result.finally(cleanup)
    }
    cleanup()
    return result
  } catch (err) {
    cleanup()
    throw err
  }
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

describe("parsePoolCliArgs", () => {
  test("parses status/default/watch forms", () => {
    assert.deepEqual(parsePoolCliArgs([]), { kind: "status" })
    assert.deepEqual(parsePoolCliArgs(["status"]), { kind: "status" })
    assert.deepEqual(parsePoolCliArgs(["status", "--json"]), { kind: "status", json: true })
    assert.deepEqual(parsePoolCliArgs(["watch"]), { kind: "watch", intervalMs: 1000 })
    assert.deepEqual(parsePoolCliArgs(["watch", "--interval", "250"]), { kind: "watch", intervalMs: 250 })
    assert.deepEqual(parsePoolCliArgs(["watch", "--interval=250"]), { kind: "watch", intervalMs: 250 })
  })

  test("rejects invalid inputs with non-empty error message", () => {
    const cases = [
      ["status", "--bogus"],
      ["status", "--json", "extra"],
      ["status", "extra"],
      ["watch", "--interval"],
      ["watch", "--interval", "0"],
      ["watch", "--interval", "-5"],
      ["watch", "--interval", "abc"],
      ["watch", "--interval", "1.5"],
      ["watch", "--interval=abc"],
      ["watch", "--bogus"],
      ["bogus"],
    ]
    for (const argv of cases) {
      const result = parsePoolCliArgs(argv)
      assert.equal(result.kind, "error", `expected error for ${JSON.stringify(argv)}`)
      assert.equal(typeof result.message, "string")
      assert.ok(result.message.length > 0, `non-empty message for ${JSON.stringify(argv)}`)
    }
  })
})

test("formatRemaining clamps and formats compact durations", () => {
  assert.equal(formatRemaining(0), "0s")
  assert.equal(formatRemaining(-1), "0s")
  assert.equal(formatRemaining(-999999), "0s")

  assert.equal(formatRemaining(1), "1s")
  assert.equal(formatRemaining(1000), "1s")
  assert.equal(formatRemaining(59000), "59s")
  assert.equal(formatRemaining(60000), "1m00s")
  assert.equal(formatRemaining(61000), "1m01s")
  assert.equal(formatRemaining(90000), "1m30s")
  assert.equal(formatRemaining(3599000), "59m59s")
  assert.equal(formatRemaining(3600000), "1h00m")
  assert.equal(formatRemaining(3661000), "1h01m")
})

test("slotStatus precedence and cooling expiry", () => {
  const now = 1000
  const base = { index: 1, model: "opencode/a", weight: 1, ceiling: 2, load: 0 }

  assert.equal(slotStatus({ ...base, quarantined: true, coolingUntil: now + 5000, load: 99 }, now), "quarantined")
  assert.equal(slotStatus({ ...base, coolingUntil: now + 1, load: 99, standby: true, lastResort: true }, now), "cooling")
  assert.equal(slotStatus({ ...base, coolingUntil: now }, now), "open")
  assert.equal(slotStatus({ ...base, coolingUntil: now - 1 }, now), "open")
  assert.equal(slotStatus({ ...base, load: 2 }, now), "full")
  assert.equal(slotStatus({ ...base, standby: true }, now), "standby")
  assert.equal(slotStatus({ ...base, standby: true, standbyArmed: true, load: 0 }, now), "standby·armed")
  assert.equal(slotStatus({ ...base, standby: true, standbyArmed: true, load: 1 }, now), "standby·in")
  assert.equal(slotStatus({ ...base, standby: true, standbyArmed: false, load: 0 }, now), "standby")
  assert.equal(slotStatus({ ...base, lastResort: true }, now), "last-resort")
  assert.equal(slotStatus({ ...base, standby: true, lastResort: true }, now), "standby")
  assert.equal(slotStatus({ ...base, standby: true, load: 1 }, now), "standby·in")
  assert.equal(slotStatus({ ...base, lastResort: true, load: 1 }, now), "last-resort·in")
  assert.equal(slotStatus({ ...base, standby: true, load: 0 }, now), "standby")
  assert.equal(slotStatus({ ...base, lastResort: true, load: 0 }, now), "last-resort")
  assert.equal(slotStatus(base, now), "open")
})

test("buildPoolViewLines renders empty snapshot", () => {
  assert.deepEqual(buildPoolViewLines({ slots: [], rows: [], active: 0 }, 0), [
    "agent-pool: no slots configured",
  ])
})

test("buildPoolViewLines sorts by index, does not mutate input, and formats columns", () => {
  const now = Date.UTC(2026, 0, 1, 12, 34, 56)
  const snapshot = {
    active: 2,
    rows: [],
    slots: [
      { index: 2, model: "opencode/b", weight: 1, ceiling: 1, load: 1, bucket: "fast", byBase: { reviewer: 1 } },
      { index: 1, model: "opencode/a", weight: 1, ceiling: 3, load: 2, coolingUntil: now + 90_000, coolingReason: "quota", byBase: { explore: 1, implement: 2 } },
    ],
  }
  const originalOrder = snapshot.slots.map((s) => s.index)

  const lines = buildPoolViewLines(snapshot, now)

  assert.deepEqual(snapshot.slots.map((s) => s.index), originalOrder, "input slot order must not be mutated")

  assert.match(lines[0], /^pool state @ 12:34:56Z  slots=2 active=2 cooling=1 quarantined=0$/)
  assert.equal(lines.at(-1), "live from shared state dir · provider credentials/catalog not checked · standby/last-resort admit only under trigger/fallback conditions")

  const header = lines[1]
  const row1 = lines[2]
  const row2 = lines[3]
  assert.match(header, /^#\s+MODEL\s+STATUS\s+LOAD\s+BACK\s+AGENTS\s+BUCKET\s+REASON$/)
  assert.match(row1, /^1\s+opencode\/a\s+cooling\s+2\/3\s+1m30s\s+implementx2 explorex1\s+-\s+quota$/)
  assert.match(row2, /^2\s+opencode\/b\s+full\s+1\/1\s+-\s+reviewerx1\s+fast\s+-$/)

  // Alignment / formatting sanity: no trailing whitespace and stable column starts.
  for (const line of lines) {
    assert.equal(line, line.trimEnd(), `trailing whitespace: ${JSON.stringify(line)}`)
  }
  // Column alignment: stable starts for columns across rows.
  assert.equal(row1.indexOf("2/3"), row2.indexOf("1/1"), "LOAD column aligns")
  assert.equal(row1.indexOf("1m30s"), row2.indexOf("-"), "BACK column aligns")
  assert.equal(row1.indexOf("implementx2"), row2.indexOf("reviewerx1"), "AGENTS column aligns")
  assert.equal(row1.indexOf("opencode/a"), row2.indexOf("opencode/b"))
  // REASON column is present in header and rows end with the reason cell.
  assert.ok(header.endsWith("REASON"))
  assert.ok(row1.endsWith("quota"))
  assert.ok(row2.endsWith("-"))
})

test("buildPoolViewLines omits optional BUCKET/REASON columns when unused", () => {
  const now = 10_000
  const lines = buildPoolViewLines({
    active: 0,
    rows: [],
    slots: [
      { index: 1, model: "opencode/a", weight: 1, ceiling: 1, load: 0, coolingUntil: now + 5000 },
      { index: 2, model: "opencode/b", weight: 1, ceiling: 1, load: 0 },
    ],
  }, now)

  const header = lines[1]
  assert.match(header, /^#\s+MODEL\s+STATUS\s+LOAD\s+BACK\s+AGENTS$/)
  assert.doesNotMatch(header, /\bBUCKET\b/)
  assert.doesNotMatch(header, /\bREASON\b/)
  assert.match(lines[2], /\b5s\b/)
  assert.doesNotMatch(lines[2], /\s+-\s+-$/) // no empty reason column
  assert.match(lines[2], /\bcooling\s+0\/1\s+5s\s+-$/)
})

test("buildPoolViewLines renders quarantineReason in REASON column and shows header", () => {
  const now = 10_000
  const lines = buildPoolViewLines({
    active: 1,
    rows: [],
    slots: [
      { index: 1, model: "opencode/a", weight: 1, ceiling: 1, load: 1, quarantined: true, quarantineReason: "repeated-failure" },
      { index: 2, model: "opencode/b", weight: 1, ceiling: 1, load: 0 },
    ],
  }, now)

  const header = lines[1]
  assert.match(header, /REASON/)
  assert.match(lines[2], /\bquarantined\s+1\/1\s+-\s+-\s+repeated-failure$/)
  assert.match(lines[3], /\bopen\s+0\/1\s+-\s+-\s+-$/)
})


test("buildPoolViewLines renders standby·armed when trigger is met", () => {
  const now = 10_000
  const lines = buildPoolViewLines({
    active: 0,
    rows: [],
    slots: [
      { index: 1, model: "opencode/a", weight: 1, ceiling: 1, load: 0, standby: true, standbyArmed: true },
      { index: 2, model: "opencode/b", weight: 1, ceiling: 1, load: 0, standby: true, standbyArmed: false },
    ],
  }, now)
  assert.match(lines[2], /\bstandby·armed\s+0\/1\b/)
  assert.match(lines[3], /\bstandby\s+0\/1\b/)
})
test("buildPoolViewLines renders standby·in / last-resort·in when carrying load", () => {
  const now = 10_000
  const lines = buildPoolViewLines({
    active: 2,
    rows: [],
    slots: [
      { index: 1, model: "opencode/a", weight: 1, ceiling: 4, load: 1, standby: true },
      { index: 2, model: "opencode/b", weight: 1, ceiling: 4, load: 1, lastResort: true },
      { index: 3, model: "opencode/c", weight: 1, ceiling: 4, load: 0, standby: true },
      { index: 4, model: "opencode/d", weight: 1, ceiling: 4, load: 0, lastResort: true },
    ],
  }, now)

  assert.match(lines[2], /\bstandby·in\s+1\/4\b/)
  assert.match(lines[3], /\blast-resort·in\s+1\/4\b/)
  assert.match(lines[4], /\bstandby\s+0\/4\b/)
  assert.match(lines[5], /\blast-resort\s+0\/4\b/)
})

test("buildPoolViewLines formats agents by count desc then base asc and hides empty", () => {
  const lines = buildPoolViewLines({
    active: 1,
    rows: [],
    slots: [
      { index: 1, model: "opencode/a", weight: 1, ceiling: 4, load: 4, byBase: { zed: 1, alpha: 2, beta: 1 } },
      { index: 2, model: "opencode/b", weight: 1, ceiling: 1, load: 0, byBase: {} },
      { index: 3, model: "opencode/c", weight: 1, ceiling: 1, load: 0 },
    ],
  }, 0)

  assert.match(lines[2], /\balphax2 betax1 zedx1\b/)
  assert.match(lines[3], /\b0\/1\s+-\s+-\s*$/)
  assert.match(lines[4], /\b0\/1\s+-\s+-\s*$/)
})

test("renderPoolStatus reads temp state/config and renders cooling slot details", () => {
  withTemp((dir) => {
    const configDir = join(dir, "config")
    const stateDir = join(dir, "state")
    mkdirSync(configDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })

    writeFileSync(join(configDir, "pool.txt"), "opencode/a 1\n")
    writeFileSync(
      join(stateDir, "claims.1.json"),
      JSON.stringify({ a: { k: 1, m: "opencode/a", v: "explore" } }),
    )
    writeFileSync(
      join(stateDir, "limit.opencode__a.json"),
      JSON.stringify({ model: "opencode/a", until: 5000, reason: "quota" }),
    )

    const text = renderPoolStatus({ configDir, stateDir, now: 1000 })
    assert.match(text, /opencode\/a/)
    assert.match(text, /\bcooling\b/)
    assert.match(text, /\bexplorex1\b/)
    assert.match(text, /\b4s\b/)
    assert.match(text, /^pool state @ 00:00:01Z/m)
  })
})

test("renderPoolStatus returns no-slots message when no slots resolve", () => {
  withTemp((dir) => {
    const configDir = join(dir, "empty-config")
    mkdirSync(configDir, { recursive: true })
    const text = renderPoolStatus({ configDir, stateDir: join(dir, "missing-state"), now: 0 })
    assert.equal(text, "agent-pool: no slots configured")
  })
})

describe("buildPoolViewData / renderPoolStatusJson", () => {
  test("includes standbyArmed only when true", () => {
    const now = 10_000
    const data = buildPoolViewData({
      active: 0,
      rows: [],
      slots: [
        { index: 1, model: "opencode/a", weight: 1, ceiling: 1, load: 0, standby: true, standbyArmed: true },
        { index: 2, model: "opencode/b", weight: 1, ceiling: 1, load: 0, standby: true, standbyArmed: false },
        { index: 3, model: "opencode/c", weight: 1, ceiling: 1, load: 0, standby: true },
      ],
    }, now)
    assert.equal(data.slots[0].standbyArmed, true)
    assert.equal(data.slots[0].status, "standby·armed")
    assert.equal(Object.hasOwn(data.slots[1], "standbyArmed"), false)
    assert.equal(data.slots[1].status, "standby")
    assert.equal(Object.hasOwn(data.slots[2], "standbyArmed"), false)
  })

  test("builds JSON-safe structured data with sorted slots and status rules", () => {
    const now = 10_000
    const snapshot = {
      active: 2,
      readError: "  boom  ",
      rows: [],
      slots: [
        {
          index: 2,
          model: "opencode/b",
          weight: 2,
          ceiling: 2,
          load: 2,
          quarantined: true,
          quarantineReason: "bad",
          bucket: "fast",
          byBase: { reviewer: 1 },
        },
        {
          index: 1,
          model: "opencode/a",
          weight: 1,
          ceiling: 3,
          load: 1,
          coolingUntil: now + 5000,
          coolingReason: "quota",
          byBase: { explore: 1 },
          standby: true,
        },
      ],
    }
    const originalOrder = snapshot.slots.map((s) => s.index)

    const data = buildPoolViewData(snapshot, now)

    assert.deepEqual(snapshot.slots.map((s) => s.index), originalOrder)
    assert.deepEqual(data, JSON.parse(JSON.stringify(data)))
    assert.equal(data.generatedAt, now)
    assert.equal(data.active, 2)
    assert.equal(data.cooling, 1)
    assert.equal(data.quarantined, 1)
    assert.equal(data.readError, "  boom  ")
    assert.deepEqual(data.slots.map((s) => s.index), [1, 2])

    const a = data.slots[0]
    assert.equal(a.status, "cooling")
    assert.equal(a.coolingRemainingMs, 5000)
    assert.equal(a.coolingUntil, 15000)
    assert.equal(a.coolingReason, "quota")
    assert.equal(a.standby, true)
    assert.deepEqual(a.byBase, { explore: 1 })
    assert.equal(Object.hasOwn(a, "quarantineReason"), false)
    assert.equal(Object.hasOwn(a, "bucket"), false)

    const b = data.slots[1]
    assert.equal(b.status, "quarantined")
    assert.equal(b.quarantineReason, "bad")
    assert.equal(b.bucket, "fast")
    assert.deepEqual(b.byBase, { reviewer: 1 })
    assert.equal(Object.hasOwn(b, "coolingRemainingMs"), false)
    assert.equal(Object.hasOwn(b, "coolingUntil"), false)
    assert.equal(Object.hasOwn(b, "coolingReason"), false)

    // no undefined keys anywhere
    for (const slot of data.slots) {
      for (const [k, v] of Object.entries(slot)) {
        assert.notEqual(v, undefined, `undefined value for ${k}`)
      }
    }
  })

  test("renderPoolStatusJson returns parseable JSON with readError propagation", () => {
    withTemp((dir) => {
      const configDir = join(dir, "config")
      const stateDir = join(dir, "state")
      mkdirSync(configDir, { recursive: true })
      mkdirSync(stateDir, { recursive: true })
      writeFileSync(join(configDir, "pool.txt"), "opencode/a 1\n")
      writeFileSync(join(stateDir, "claims.1.json"), JSON.stringify({ a: { k: 1, m: "opencode/a", v: "explore" } }))
      writeFileSync(join(stateDir, "limit.opencode__a.json"), JSON.stringify({ model: "opencode/a", until: 5000, reason: "quota" }))

      const text = renderPoolStatusJson({ configDir, stateDir, now: 1000 })
      const data = JSON.parse(text)
      assert.equal(data.generatedAt, 1000)
      assert.equal(data.cooling, 1)
      assert.equal(data.active, 1)
      assert.equal(Array.isArray(data.slots), true)
      assert.equal(data.slots.length, 1)
      assert.equal(data.slots[0].model, "opencode/a")
      assert.equal(data.slots[0].status, "cooling")
      assert.equal(data.slots[0].coolingRemainingMs, 4000)
      assert.deepEqual(data.slots[0].byBase, { explore: 1 })
      assert.equal(Object.hasOwn(data, "readError"), false)
    })
  })
})

test("lacode pool status --json prints parseable JSON (spawned CLI)", () => {
  const r = spawnSync(process.execPath, ["bin/lacode", "pool", "status", "--json"], {
    cwd: process.cwd(),
    encoding: "utf8",
    env: { ...process.env, LACODE_POOL_DIR: join(process.cwd(), "tests/fixtures/does-not-exist-pool") },
  })
  assert.equal(r.status, 0, r.stderr || r.stdout)
  const data = JSON.parse(r.stdout)
  assert.equal(Array.isArray(data.slots), true)
  assert.equal(typeof data.generatedAt, "number")
  assert.equal(typeof data.active, "number")
})

test("buildPoolViewLines renders warning line when readError is set", () => {
  const now = Date.UTC(2026, 0, 1, 0, 0, 0)
  const lines = buildPoolViewLines({
    active: 0,
    rows: [],
    readError: "state dir: ENOTDIR",
    slots: [{ index: 1, model: "opencode/a", weight: 1, ceiling: 1, load: 0 }],
  }, now)

  assert.equal(lines[0], "pool state @ 00:00:00Z  slots=1 active=0 cooling=0 quarantined=0")
  assert.equal(lines[1], "warning: state dir: ENOTDIR")
  assert.match(lines[2], /^#\s+MODEL/)
  assert.ok(!lines.some((l) => l === "warning: undefined"))
})

test("buildPoolViewLines keeps normal snapshots warning-free and shows warning on empty slots", () => {
  const normal = buildPoolViewLines({ active: 0, rows: [], slots: [{ index: 1, model: "opencode/a", weight: 1, ceiling: 1, load: 0 }] }, 0)
  assert.ok(normal.every((l) => !l.startsWith("warning:")))

  const empty = buildPoolViewLines({ active: 0, rows: [], slots: [], readError: "boom" }, 0)
  assert.deepEqual(empty, ["agent-pool: no slots configured", "warning: boom"])
})

test("renderPoolStatus shows warning when state dir is unreadable but slots exist (end-to-end)", () => {
  withTemp((dir) => {
    const configDir = join(dir, "config")
    const stateDir = join(dir, "state-as-file")
    mkdirSync(configDir, { recursive: true })
    writeFileSync(join(configDir, "pool.txt"), "opencode/a 1\n")
    writeFileSync(stateDir, "not a directory")

    const text = renderPoolStatus({ configDir, stateDir, now: 1000 })
    assert.match(text, /^pool state @/)
    assert.match(text, /^warning: .*state-as-file/m)
    assert.match(text, /opencode\/a/)
  })
})

test("startPoolWatch paints immediately, ticks, and stop is idempotent", async () => {
  await withTemp(async (dir) => {
    const configDir = join(dir, "config")
    const stateDir = join(dir, "state")
    mkdirSync(configDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(configDir, "pool.txt"), "opencode/a 1\n")

    const writes = []
    let t = 1000
    const stop = startPoolWatch({
      stateDir,
      configDir,
      intervalMs: 100,
      isTTY: false,
      useAltScreen: false,
      write: (s) => writes.push(String(s)),
      now: () => {
        t += 100
        return t
      },
    })

    await sleep(260)
    assert.ok(writes.length >= 2, `expected >=2 frames, got ${writes.length}`)
    assert.match(writes[0], /pool state @/)
    assert.match(writes[0], /opencode\/a/)

    stop()
    stop() // idempotent
    const countAfterStop = writes.length
    await sleep(180)
    assert.equal(writes.length, countAfterStop, "no writes after stop")
  })
})

test("startPoolWatch uses alt-screen sequences on TTY and restores on stop", async () => {
  await withTemp(async (dir) => {
    const configDir = join(dir, "config")
    const stateDir = join(dir, "state")
    mkdirSync(configDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(configDir, "pool.txt"), "opencode/a 1\n")

    const writes = []
    const stop = startPoolWatch({
      stateDir,
      configDir,
      intervalMs: 100,
      isTTY: true,
      useAltScreen: true,
      write: (s) => writes.push(String(s)),
      now: () => 1000,
    })

    await sleep(20)
    assert.ok(writes[0].includes("\x1b[?1049h\x1b[?25l"), "enters alt screen and hides cursor")
    assert.ok(writes.some((s) => s.includes("\x1b[H\x1b[2J")), "paints with cursor-home/clear")

    stop()
    const last = writes[writes.length - 1]
    assert.ok(last.includes("\x1b[?25h\x1b[?1049l"), "restores cursor and leaves alt screen")
  })
})

test("startPoolWatch (custom writer, non-TTY) has no quit hint and stop is idempotent", async () => {
  await withTemp(async (dir) => {
    const configDir = join(dir, "config")
    const stateDir = join(dir, "state")
    mkdirSync(configDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(configDir, "pool.txt"), "opencode/a 1\n")

    const writes = []
    const stop = startPoolWatch({
      stateDir,
      configDir,
      intervalMs: 100,
      isTTY: false,
      useAltScreen: false,
      write: (s) => writes.push(String(s)),
      now: () => 1000,
    })

    await sleep(20)
    assert.ok(writes.length >= 1)
    assert.ok(writes[0].includes("pool state @"))
    assert.ok(!writes[0].includes("q or Ctrl-C to quit"), "non-TTY frames must not include quit hint")

    stop()
    stop()
    const count = writes.length
    await sleep(150)
    assert.equal(writes.length, count)
  })
})

test("startPoolWatch (custom writer, TTY) includes quit hint without touching real stdin", async () => {
  await withTemp(async (dir) => {
    const configDir = join(dir, "config")
    const stateDir = join(dir, "state")
    mkdirSync(configDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(configDir, "pool.txt"), "opencode/a 1\n")

    const writes = []
    const stop = startPoolWatch({
      stateDir,
      configDir,
      intervalMs: 100,
      isTTY: true,
      useAltScreen: false,
      write: (s) => writes.push(String(s)),
      now: () => 1000,
    })

    await sleep(20)
    assert.ok(writes[0].includes("q or Ctrl-C to quit"), "TTY frames include quit hint")
    stop()
  })
})

test("isQuitKey detects q, Esc, and Ctrl-C", () => {
  assert.equal(isQuitKey("q"), true)
  assert.equal(isQuitKey("qq"), true)
  assert.equal(isQuitKey("\u001b"), true)
  assert.equal(isQuitKey("\u0003"), true)
  assert.equal(isQuitKey("x"), false)
  assert.equal(isQuitKey("Q"), false)
  assert.equal(isQuitKey(Buffer.from("q")), true)
  assert.equal(isQuitKey(Buffer.from([0x1b])), true)
})

test("startPoolWatch injectable stdin quit calls stop/onQuit and restores state", async () => {
  await withTemp(async (dir) => {
    const configDir = join(dir, "config")
    const stateDir = join(dir, "state")
    mkdirSync(configDir, { recursive: true })
    mkdirSync(stateDir, { recursive: true })
    writeFileSync(join(configDir, "pool.txt"), "opencode/a 1\n")

    const writes = []
    let onQuitCalls = 0
    let dataListener
    const stdin = {
      isTTY: true,
      setRawMode(mode) {
        stdin.modes.push(mode)
      },
      modes: [],
      resume() {
        stdin.resumed++
      },
      pause() {
        stdin.paused++
      },
      resumed: 0,
      paused: 0,
      on(event, listener) {
        if (event === "data") dataListener = listener
      },
      removeListener(event, listener) {
        if (event === "data" && dataListener === listener) {
          stdin.removed++
          dataListener = undefined
        }
      },
      removed: 0,
    }

    const stop = startPoolWatch({
      stateDir,
      configDir,
      intervalMs: 100,
      isTTY: true,
      useAltScreen: true,
      write: (s) => writes.push(String(s)),
      now: () => 1000,
      stdin,
      onQuit() {
        onQuitCalls++
      },
    })

    await sleep(20)
    assert.equal(typeof dataListener, "function")
    assert.deepEqual(stdin.modes, [true])
    assert.equal(stdin.resumed, 1)
    assert.ok(writes.some((s) => s.includes("\x1b[?1049h\x1b[?25l")), "alt screen + hide cursor on start")

    // Simulate 'q' keypress; should not throw ReferenceError and should stop/cleanup once.
    assert.doesNotThrow(() => dataListener("q"))
    await sleep(20)

    assert.equal(onQuitCalls, 1)
    assert.deepEqual(stdin.modes, [true, false])
    assert.equal(stdin.paused, 1)
    assert.equal(stdin.removed, 1)
    assert.ok(writes.some((s) => s.includes("\x1b[?25h\x1b[?1049l")), "restore alt screen + show cursor")

    const writeCount = writes.length
    await sleep(150)
    assert.equal(writes.length, writeCount, "no frames after quit")

    // idempotent stop and no duplicate quit callback
    stop()
    assert.equal(onQuitCalls, 1)
  })
})

test("CLI: pool status exits 0 and prints a frame", () => {
  const r = spawnSync(process.execPath, ["bin/lacode", "pool", "status"], {
    cwd: process.cwd(),
    encoding: "utf8",
  })
  assert.equal(r.status, 0)
  assert.match(r.stdout, /pool state @|agent-pool:/)
})

test("CLI: pool bogus exits 2 and stderr contains lacode pool:", () => {
  const r = spawnSync(process.execPath, ["bin/lacode", "pool", "bogus"], {
    cwd: process.cwd(),
    encoding: "utf8",
  })
  assert.equal(r.status, 2)
  assert.match(r.stderr, /lacode pool:/)
})

test("CLI: pool watch non-TTY exits 0, prints one snapshot to stdout and hint to stderr", () => {
  const r = spawnSync(process.execPath, ["bin/lacode", "pool", "watch"], {
    cwd: process.cwd(),
    encoding: "utf8",
  })
  assert.equal(r.status, 0)
  const frames = (r.stdout.match(/pool state @|agent-pool:/g) || []).length
  assert.equal(frames, 1, `expected one frame on stdout, got ${frames}\nstdout=${r.stdout}\nstderr=${r.stderr}`)
  assert.match(r.stderr, /not a terminal/)
  assert.match(r.stderr, /one snapshot/)
})

test("buildPoolViewLines with columns truncates long model names and keeps lines within width", () => {
  const now = Date.UTC(2026, 0, 1, 12, 0, 0)
  const snapshot = {
    active: 1,
    rows: [],
    slots: [
      { index: 1, model: "very-long-provider-name/extremely-long-model-identifier-v2", weight: 1, ceiling: 3, load: 1, bucket: "default-bucket-name", byBase: { implement: 1 } },
      { index: 2, model: "another-very-long-provider/another-long-model-name", weight: 1, ceiling: 2, load: 0, bucket: "backup", byBase: {} },
    ],
  }

  const lines = buildPoolViewLines(snapshot, now, { columns: 60 })

  for (const line of lines) {
    assert.ok(line.length <= 60, `line too wide (${line.length}): ${JSON.stringify(line)}`)
    assert.equal(line, line.trimEnd(), `trailing whitespace: ${JSON.stringify(line)}`)
  }
  assert.ok(lines.some((l) => l.includes("…")), "expected ellipsis when truncated")
  // header columns still parseable / present
  const header = lines[1]
  assert.match(header, /^#\s+/)
  assert.ok(header.includes("MODEL"))
  assert.ok(header.includes("STATUS"))
})

test("buildPoolViewLines with maxSlotRows caps slot rows and adds summary line", () => {
  const now = Date.UTC(2026, 0, 1, 0, 0, 0)
  const snapshot = {
    active: 0,
    rows: [],
    slots: [
      { index: 1, model: "opencode/a", weight: 1, ceiling: 1, load: 0 },
      { index: 2, model: "opencode/b", weight: 1, ceiling: 1, load: 0 },
      { index: 3, model: "opencode/c", weight: 1, ceiling: 1, load: 0 },
      { index: 4, model: "opencode/d", weight: 1, ceiling: 1, load: 0 },
      { index: 5, model: "opencode/e", weight: 1, ceiling: 1, load: 0 },
    ],
  }

  const lines = buildPoolViewLines(snapshot, now, { maxSlotRows: 3 })
  const slotRows = lines.filter((l) => /^(\d+)\s+opencode\//.test(l))
  assert.equal(slotRows.length, 2, `expected 2 visible slot rows, got ${slotRows.length}\n${lines.join("\n")}`)
  assert.ok(lines.includes("+3 more slots"), `missing truncation line:\n${lines.join("\n")}`)
  assert.match(lines[0], /^pool state @/)
  assert.equal(lines.at(-1), "live from shared state dir · provider credentials/catalog not checked · standby/last-resort admit only under trigger/fallback conditions")
  // kept by sorted index (first ones)
  assert.match(slotRows[0], /^1\s+opencode\/a\b/)
  assert.match(slotRows[1], /^2\s+opencode\/b\b/)
})

test("buildPoolViewLines with no layout arg is identical to legacy output", () => {
  const now = Date.UTC(2026, 0, 1, 12, 34, 56)
  const snapshot = {
    active: 2,
    rows: [],
    slots: [
      { index: 2, model: "opencode/b", weight: 1, ceiling: 1, load: 1, bucket: "fast", byBase: { reviewer: 1 } },
      { index: 1, model: "opencode/a", weight: 1, ceiling: 3, load: 2, coolingUntil: now + 90_000, coolingReason: "quota", byBase: { explore: 1, implement: 2 } },
    ],
  }

  const legacy = buildPoolViewLines(snapshot, now)
  const explicitUndefined = buildPoolViewLines(snapshot, now, undefined)
  assert.deepEqual(explicitUndefined, legacy)
})

test("buildPoolViewLines narrow columns drops optional columns and still respects width", () => {
  const now = Date.UTC(2026, 0, 1, 0, 0, 0)
  const snapshot = {
    active: 1,
    rows: [],
    slots: [
      { index: 1, model: "very-long-provider-name/extremely-long-model-identifier-v2", weight: 1, ceiling: 3, load: 1, bucket: "default-bucket-name", coolingUntil: now + 5000, coolingReason: "rate-limit-exceeded", byBase: { implement: 1, explore: 2 } },
    ],
  }

  const lines = buildPoolViewLines(snapshot, now, { columns: 40 })
  for (const line of lines) {
    assert.ok(line.length <= 40, `line too wide (${line.length}): ${JSON.stringify(line)}`)
    assert.equal(line, line.trimEnd(), `trailing whitespace: ${JSON.stringify(line)}`)
  }
  // with very narrow width, optional columns may be dropped; must still render a table header
  assert.match(lines[1], /^#\s+/)
})
