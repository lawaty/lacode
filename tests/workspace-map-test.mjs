import assert from "node:assert/strict"
import { test } from "node:test"
import {
  buildWorkspaceMap,
  decodeWorkspaceUri,
  displayFor,
  loadVsCodeWorkspaceUris,
  normalizeTitle,
  readWorkspaceMap,
  resolveWindow,
  titleMatches,
  workspaceMapPath,
  writeWorkspaceMap,
} from "../src/lib/workspace-map.ts"

const emptyMap = () => ({ version: 1, workspaces: {}, ambiguous: {} })

test("decodeWorkspaceUri decodes local paths and preserves case", () => {
  assert.deepEqual(decodeWorkspaceUri("file:///home/me/My%20Project"), {
    transport: "local",
    root: "/home/me/My Project",
    vocab: "/home/me/My Project/.lacode/context/vocab.md",
  })
  assert.equal(decodeWorkspaceUri("file:///").root, "/")
  assert.equal(decodeWorkspaceUri("file:///").vocab, "/.lacode/context/vocab.md")
})

test("decodeWorkspaceUri falls back to legacy vocab path for legacy-only local roots", async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = mkdtempSync(join(tmpdir(), "lacode-wsmap-"))
  try {
    mkdirSync(join(root, ".opencode", "context"), { recursive: true })
    const uri = "file://" + root.replace(/ /g, "%20")
    const decoded = decodeWorkspaceUri(uri)
    assert.equal(decoded.transport, "local")
    assert.equal(decoded.vocab, join(root, ".opencode/context/vocab.md"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("decodeWorkspaceUri prefers .lacode/context when both exist for local roots", async () => {
  const { mkdtempSync, mkdirSync, rmSync } = await import("node:fs")
  const { tmpdir } = await import("node:os")
  const { join } = await import("node:path")
  const root = mkdtempSync(join(tmpdir(), "lacode-wsmap-"))
  try {
    mkdirSync(join(root, ".opencode", "context"), { recursive: true })
    mkdirSync(join(root, ".lacode", "context"), { recursive: true })
    const uri = "file://" + root
    const decoded = decodeWorkspaceUri(uri)
    assert.equal(decoded.vocab, join(root, ".lacode/context/vocab.md"))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("decodeWorkspaceUri decodes plain and hex SSH authorities", () => {
  assert.deepEqual(decodeWorkspaceUri("vscode-remote://ssh-remote%2Bdrolez/home/drolez/public_html"), {
    transport: "ssh",
    host: "drolez",
    root: "/home/drolez/public_html",
    vocab: "/home/drolez/public_html/.lacode/context/vocab.md",
  })

  const token = Buffer.from(JSON.stringify({ hostName: "Cartyssey" }), "utf8").toString("hex")
  assert.deepEqual(decodeWorkspaceUri(`vscode-remote://ssh-remote%2B${token}/home/Cartyssey/Public%20HTML`), {
    transport: "ssh",
    host: "Cartyssey",
    root: "/home/Cartyssey/Public HTML",
    vocab: "/home/Cartyssey/Public HTML/.lacode/context/vocab.md",
  })
})

test("decodeWorkspaceUri rejects malformed, relative, control, and traversal paths", () => {
  for (const uri of [
    "not a uri",
    "file://host/tmp/project",
    "file://relative/project",
    "vscode-remote://ssh-remote%2B/tmp/project",
    "vscode-remote://ssh-remote%2Bhost",
    "file:///tmp/bad%00path",
    "file:///tmp/%2E%2E/secret",
    "file:///tmp/%ZZ",
    "https://example.com/tmp/project",
  ]) {
    assert.throws(() => decodeWorkspaceUri(uri), undefined, uri)
  }

  const invalidHexJson = Buffer.from("not json", "utf8").toString("hex")
  assert.throws(() => decodeWorkspaceUri(`vscode-remote://ssh-remote%2B${invalidHexJson}/tmp/project`))
})

test("displayFor renders local, SSH, and root workspaces", () => {
  assert.equal(displayFor({ transport: "local", root: "/work/lacode" }), "lacode")
  assert.equal(
    displayFor({ transport: "ssh", host: "Cartyssey", root: "/home/cartyssey/public_html" }),
    "public_html [SSH: Cartyssey]",
  )
  assert.equal(displayFor({ transport: "local", root: "/" }), "/")
  assert.equal(displayFor({ transport: "ssh", host: "host", root: "/" }), "/")
})

test("normalizeTitle strips only the trailing editor suffix", () => {
  assert.equal(normalizeTitle("lacode"), "lacode")
  assert.equal(normalizeTitle("lacode - Visual Studio Code"), "lacode")
  assert.equal(normalizeTitle("lacode - Visual Studio Code - Visual Studio Code"), "lacode - Visual Studio Code")
  assert.equal(normalizeTitle(" - Visual Studio Code"), null)
  assert.equal(normalizeTitle(""), null)
})

test("titleMatches accepts exact and dash-suffix matches only", () => {
  assert.equal(titleMatches("lacode", "lacode"), true)
  assert.equal(titleMatches("lacode - Visual Studio Code", "lacode"), true)
  assert.equal(titleMatches("work - lacode", "lacode"), true)
  assert.equal(titleMatches("work - lacode - Visual Studio Code", "lacode"), true)
  assert.equal(titleMatches("lacode-extra", "lacode"), false)
  assert.equal(titleMatches("work/lacode", "lacode"), false)
  assert.equal(titleMatches(" - Visual Studio Code", "lacode"), false)
})

test("buildWorkspaceMap gives open entries precedence over recent duplicates", () => {
  const map = buildWorkspaceMap({
    open: ["file:///work/app", "file:///work/Zeta"],
    recent: ["file:///work/app", "file:///old/recent"],
  })

  assert.equal(map.workspaces["local::app"].source, "open")
  assert.equal(map.workspaces["local::recent"].source, "recent")
  assert.deepEqual(Object.keys(map.workspaces), ["local::Zeta", "local::app", "local::recent"])
  assert.deepEqual(map.ambiguous, {})
})

test("buildWorkspaceMap records duplicate displays as ambiguous and omits them", () => {
  const map = buildWorkspaceMap({
    open: ["file:///one/app", "file:///two/app", "file:///one/app"],
    recent: ["file:///two/app"],
  })

  assert.deepEqual(map.ambiguous, { app: ["/one/app", "/two/app"] })
  assert.equal(Object.hasOwn(map.workspaces, "local::app"), false)
})

test("buildWorkspaceMap skips malformed URIs", () => {
  const map = buildWorkspaceMap({
    open: ["bad uri", "file:///work/good"],
    recent: ["vscode-remote://ssh-remote%2B/relative"],
  })
  assert.deepEqual(Object.keys(map.workspaces), ["local::good"])
})

test("buildWorkspaceMap applies manual entries last and clears ambiguity", () => {
  const manual = {
    transport: "local",
    root: "/chosen/app",
    vocab: "/chosen/app/.lacode/context/vocab.md",
    title: "app",
    source: "manual",
  }
  const map = buildWorkspaceMap({
    open: ["file:///one/app", "file:///two/app"],
    manual: [manual],
  })

  assert.deepEqual(map.ambiguous, {})
  assert.deepEqual(map.workspaces["local::app"], manual)
  assert.deepEqual(resolveWindow(map, "app - Visual Studio Code"), { entry: manual })
})

test("resolveWindow reports unknown, ambiguous, and unique titles", () => {
  const map = buildWorkspaceMap({
    open: ["file:///work/app", "file:///work/other"],
    manual: [
      {
        transport: "local",
        root: "/manual/work - app",
        vocab: "/manual/work - app/.lacode/context/vocab.md",
        title: "work - app",
        source: "manual",
      },
    ],
  })

  assert.deepEqual(resolveWindow(map, undefined), { reason: "unknown" })
  assert.deepEqual(resolveWindow(map, "missing - Visual Studio Code"), { reason: "unknown" })
  assert.deepEqual(resolveWindow(map, "work - app - Visual Studio Code"), { reason: "ambiguous" })
  assert.deepEqual(resolveWindow(map, "other - Visual Studio Code"), { entry: map.workspaces["local::other"] })
})

test("workspaceMapPath honors XDG_CONFIG_HOME and the home fallback", () => {
  const hadXdg = Object.hasOwn(process.env, "XDG_CONFIG_HOME")
  const previous = process.env.XDG_CONFIG_HOME
  try {
    delete process.env.XDG_CONFIG_HOME
    assert.equal(workspaceMapPath("/home/tester"), "/home/tester/.config/lacode/workspaces.json")
    process.env.XDG_CONFIG_HOME = "/tmp/xdg-config"
    assert.equal(workspaceMapPath("/home/ignored"), "/tmp/xdg-config/lacode/workspaces.json")
  } finally {
    if (hadXdg) process.env.XDG_CONFIG_HOME = previous
    else delete process.env.XDG_CONFIG_HOME
  }
})

test("readWorkspaceMap returns an empty map for missing, malformed, and invalid data", async () => {
  assert.deepEqual(await readWorkspaceMap("/missing", async () => null), emptyMap())
  assert.deepEqual(await readWorkspaceMap("/broken", async () => "{not json"), emptyMap())
  assert.deepEqual(await readWorkspaceMap("/wrong-version", async () => JSON.stringify({ version: 2 })), emptyMap())
  assert.deepEqual(await readWorkspaceMap("/throws", async () => { throw new Error("disk") }), emptyMap())
})

test("readWorkspaceMap loosely validates records", async () => {
  const entry = {
    transport: "local",
    root: "/work/app",
    vocab: "/work/app/.lacode/context/vocab.md",
    title: "app",
    source: "open",
  }
  const text = JSON.stringify({
    version: 1,
    workspaces: {
      local__app: entry,
      invalid: { transport: "local" },
    },
    ambiguous: {
      app: ["/one/app", 42, "/two/app"],
      invalid: "not an array",
    },
  })

  assert.deepEqual(await readWorkspaceMap("/map", async () => text), {
    version: 1,
    workspaces: { local__app: entry },
    ambiguous: { app: ["/one/app", "/two/app"] },
  })
})

test("writeWorkspaceMap creates the directory and atomically renames the temp file", async () => {
  const map = buildWorkspaceMap({ open: ["file:///work/app"] })
  const calls = []
  await writeWorkspaceMap(
    map,
    "/config/lacode/workspaces.json",
    async (path, data) => { calls.push(["write", path, data]) },
    async (from, to) => { calls.push(["rename", from, to]) },
    async (path) => { calls.push(["mkdir", path]) },
  )

  assert.deepEqual(calls, [
    ["mkdir", "/config/lacode"],
    ["write", "/config/lacode/workspaces.json.tmp", JSON.stringify(map)],
    ["rename", "/config/lacode/workspaces.json.tmp", "/config/lacode/workspaces.json"],
  ])
})

test("writeWorkspaceMap swallows persistence errors", async () => {
  const map = emptyMap()
  await assert.doesNotReject(() => writeWorkspaceMap(
    map,
    "/config/lacode/workspaces.json",
    async () => { throw new Error("write failed") },
    async () => { throw new Error("rename failed") },
    async () => { throw new Error("mkdir failed") },
  ))
})

test("loadVsCodeWorkspaceUris collects and deduplicates storage.json folder URIs", async () => {
  const storage = JSON.stringify({
    windowsState: {
      openedWindows: [
        { folderUri: "file:///work/one" },
        { folderUri: "file:///work/two" },
        { folderUri: "file:///work/one" },
        { folderUri: 42 },
      ],
      lastActiveWindow: { folderUri: "file:///work/two" },
    },
    backupWorkspaces: {
      folders: [
        { folderUri: "file:///work/three" },
        { folderUri: "vscode-remote://ssh-remote%2Bdrolez/home/drolez/app" },
        { folderUri: "file:///work/one" },
      ],
    },
  })

  assert.deepEqual(await loadVsCodeWorkspaceUris(async () => storage, "/storage.json"), {
    open: [
      "file:///work/one",
      "file:///work/two",
      "file:///work/three",
      "vscode-remote://ssh-remote%2Bdrolez/home/drolez/app",
    ],
    recent: [],
  })
})

test("loadVsCodeWorkspaceUris degrades on missing or malformed storage", async () => {
  assert.deepEqual(await loadVsCodeWorkspaceUris(async () => null, "/missing"), { open: [], recent: [] })
  assert.deepEqual(await loadVsCodeWorkspaceUris(async () => "not json", "/broken"), { open: [], recent: [] })
  assert.deepEqual(await loadVsCodeWorkspaceUris(async () => { throw new Error("disk") }, "/throws"), { open: [], recent: [] })
})
