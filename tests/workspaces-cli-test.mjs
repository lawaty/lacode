import assert from "node:assert/strict"
import { test } from "node:test"
import { workspaceMapPath } from "../src/lib/workspace-map.ts"
import {
  addWorkspace,
  listWorkspaces,
  removeWorkspace,
  syncWorkspaces,
} from "../src/lib/workspaces-cli.ts"

const emptyMap = () => ({ version: 1, workspaces: {}, ambiguous: {} })
const HOME = "/home/tester"
const STORAGE_PATH = `${HOME}/storage.json`
const MAP_PATH = `${HOME}/.config/lacode/workspaces.json`

function fakeFs(initial = {}) {
  const files = new Map(Object.entries(initial))
  const calls = []
  const deps = {
    readFile: async (path) => {
      calls.push(["read", path])
      return files.has(path) ? files.get(path) : null
    },
    writeFile: async (path, data) => {
      calls.push(["write", path, data])
      files.set(path, data)
    },
    rename: async (from, to) => {
      calls.push(["rename", from, to])
      const data = files.get(from)
      files.delete(from)
      files.set(to, data)
    },
    mkdir: async (path) => { calls.push(["mkdir", path]) },
    home: HOME,
    storagePath: STORAGE_PATH,
    mapPath: MAP_PATH,
  }
  return { deps, files, calls }
}

test("syncWorkspaces builds a map from opened local and Remote-SSH folders", async () => {
  const storage = JSON.stringify({
    windowsState: {
      openedWindows: [
        { folderUri: "file:///work/lacode" },
        { folderUri: "vscode-remote://ssh-remote%2Bdrolez/home/drolez/app" },
      ],
    },
  })
  const fs = fakeFs({ [STORAGE_PATH]: storage })
  const map = await syncWorkspaces(fs.deps)

  assert.deepEqual(Object.keys(map.workspaces), ["local::lacode", "ssh:drolez:app [SSH: drolez]"])
  assert.equal(map.workspaces["local::lacode"].source, "open")
  assert.equal(map.workspaces["local::lacode"].root, "/work/lacode")
  assert.equal(map.workspaces["ssh:drolez:app [SSH: drolez]"].host, "drolez")
  assert.equal(map.workspaces["ssh:drolez:app [SSH: drolez]"].root, "/home/drolez/app")
  assert.deepEqual(map.ambiguous, {})
  assert.equal(fs.files.get(fs.deps.mapPath), JSON.stringify(map))
  assert.ok(fs.calls.some(([kind, path]) => kind === "write" && path === `${fs.deps.mapPath}.tmp`))
  assert.ok(fs.calls.some(([kind, from, to]) => kind === "rename" && from === `${fs.deps.mapPath}.tmp` && to === fs.deps.mapPath))
})

test("syncWorkspaces preserves manual entries from the existing map", async () => {
  const manual = {
    transport: "local",
    root: "/manual/keep",
    vocab: "/manual/keep/.lacode/context/vocab.md",
    title: "keep",
    source: "manual",
  }
  const existing = { version: 1, workspaces: { "local::keep": manual }, ambiguous: {} }
  const fs = fakeFs({
    [MAP_PATH]: JSON.stringify(existing),
    [STORAGE_PATH]: JSON.stringify({
      windowsState: { openedWindows: [{ folderUri: "file:///work/other" }] },
    }),
  })
  const map = await syncWorkspaces(fs.deps)

  assert.deepEqual(map.workspaces["local::keep"], manual)
  assert.equal(map.workspaces["local::other"].source, "open")
})

test("syncWorkspaces records ambiguous displays and omits them from workspaces", async () => {
  const storage = JSON.stringify({
    windowsState: {
      openedWindows: [
        { folderUri: "file:///one/app" },
        { folderUri: "file:///two/app" },
      ],
    },
  })
  const fs = fakeFs({ [STORAGE_PATH]: storage })
  const map = await syncWorkspaces(fs.deps)

  assert.deepEqual(map.ambiguous, { app: ["/one/app", "/two/app"] })
  assert.equal(Object.hasOwn(map.workspaces, "local::app"), false)
})

test("listWorkspaces reads the map without writing", async () => {
  const entry = {
    transport: "local",
    root: "/work/app",
    vocab: "/work/app/.lacode/context/vocab.md",
    title: "app",
    source: "open",
  }
  const existing = { version: 1, workspaces: { "local::app": entry }, ambiguous: {} }
  const fs = fakeFs({ [MAP_PATH]: JSON.stringify(existing) })

  assert.deepEqual(await listWorkspaces(fs.deps), existing)
  assert.equal(fs.calls.some(([kind]) => kind === "write" || kind === "rename"), false)
})

test("addWorkspace adds local and ssh manual entries and persists them", async () => {
  const fs = fakeFs()
  let map = await addWorkspace({ title: "lacode", root: "/work/lacode" }, fs.deps)
  assert.deepEqual(map.workspaces["local::lacode"], {
    transport: "local",
    root: "/work/lacode",
    vocab: "/work/lacode/.lacode/context/vocab.md",
    title: "lacode",
    source: "manual",
  })

  map = await addWorkspace({ title: "app [SSH: drolez]", root: "/home/drolez/app", host: "drolez" }, fs.deps)
  assert.deepEqual(map.workspaces["ssh:drolez:app [SSH: drolez]"], {
    transport: "ssh",
    host: "drolez",
    root: "/home/drolez/app",
    vocab: "/home/drolez/app/.lacode/context/vocab.md",
    title: "app [SSH: drolez]",
    source: "manual",
  })

  assert.deepEqual((await listWorkspaces(fs.deps)).workspaces, map.workspaces)
})

test("addWorkspace uses legacy vocab path for legacy-only local roots", async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = mkdtempSync(join(tmpdir(), "lacode-wscli-"))
  try {
    mkdirSync(join(root, ".opencode", "context"), { recursive: true })
    const fs = fakeFs()
    const map = await addWorkspace({ title: "legacyproj", root }, fs.deps)
    assert.equal(map.workspaces["local::legacyproj"].vocab, join(root, ".opencode/context/vocab.md"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("addWorkspace prefers current vocab path when both dirs exist for local roots", async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = mkdtempSync(join(tmpdir(), "lacode-wscli-"))
  try {
    mkdirSync(join(root, ".opencode", "context"), { recursive: true })
    mkdirSync(join(root, ".lacode", "context"), { recursive: true })
    const fs = fakeFs()
    const map = await addWorkspace({ title: "bothproj", root }, fs.deps)
    assert.equal(map.workspaces["local::bothproj"].vocab, join(root, ".lacode/context/vocab.md"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("addWorkspace overrides an existing entry under the same key", async () => {
  const fs = fakeFs()
  await addWorkspace({ title: "app", root: "/old/app" }, fs.deps)
  const map = await addWorkspace({ title: "app", root: "/new/app" }, fs.deps)

  assert.equal(Object.keys(map.workspaces).length, 1)
  assert.equal(map.workspaces["local::app"].root, "/new/app")
})

test("removeWorkspace removes entries by title", async () => {
  const fs = fakeFs()
  await addWorkspace({ title: "keep", root: "/work/keep" }, fs.deps)
  await addWorkspace({ title: "drop", root: "/work/drop" }, fs.deps)

  const map = await removeWorkspace("drop", fs.deps)
  assert.equal(Object.hasOwn(map.workspaces, "local::drop"), false)
  assert.equal(Object.hasOwn(map.workspaces, "local::keep"), true)
  assert.deepEqual((await listWorkspaces(fs.deps)).workspaces, map.workspaces)
})

test("missing map yields an empty map for list, add, and remove", async () => {
  const fs = fakeFs()
  assert.deepEqual(await listWorkspaces(fs.deps), emptyMap())
  assert.deepEqual(await removeWorkspace("anything", fs.deps), emptyMap())
  const map = await addWorkspace({ title: "app", root: "/work/app" }, fs.deps)
  assert.equal(map.workspaces["local::app"].title, "app")
})

test("malformed storage degrades to an empty map", async () => {
  const fs = fakeFs({ [STORAGE_PATH]: "not json" })
  assert.deepEqual(await syncWorkspaces(fs.deps), emptyMap())
})

test("write failures do not throw and return the in-memory map", async () => {
  const fs = fakeFs()
  fs.deps.writeFile = async () => { throw new Error("disk full") }

  const added = await addWorkspace({ title: "app", root: "/work/app" }, fs.deps)
  assert.equal(added.workspaces["local::app"].title, "app")

  const removed = await removeWorkspace("app", fs.deps)
  assert.deepEqual(removed, emptyMap())

  const synced = await syncWorkspaces(fs.deps)
  assert.deepEqual(synced, emptyMap())
})

test("read failures do not throw and return the best available map", async () => {
  const fs = fakeFs()
  fs.deps.readFile = async () => { throw new Error("disk") }

  await assert.doesNotReject(() => listWorkspaces(fs.deps))
  await assert.doesNotReject(() => syncWorkspaces(fs.deps))
  await assert.doesNotReject(() => addWorkspace({ title: "app", root: "/work/app" }, fs.deps))
  await assert.doesNotReject(() => removeWorkspace("app", fs.deps))
  assert.deepEqual(await listWorkspaces(fs.deps), emptyMap())
})

test("defaults derive storagePath and mapPath from home", async () => {
  const paths = []
  const deps = {
    readFile: async (path) => { paths.push(path); return null },
    writeFile: async () => {},
    rename: async () => {},
    mkdir: async () => {},
    home: "/home/tester",
  }

  await syncWorkspaces(deps)
  assert.ok(paths.includes("/home/tester/.config/Code/User/globalStorage/storage.json"))
  assert.ok(paths.includes(workspaceMapPath("/home/tester")))
})
