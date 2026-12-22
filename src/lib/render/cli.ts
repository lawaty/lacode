import { buildInstructionModel } from "./model.ts"
import { TARGETS, listTargetIds } from "./targets/index.ts"
import { composeInstructionsDoc } from "./markdown.ts"
import { marker } from "./markdown.ts"
import { planWrites, applyPlan, appendPointer, checkPlan, hasPointerLine } from "./write.ts"
import { join, resolve } from "node:path"
import { existsSync } from "node:fs"
import type { RenderTarget } from "./types.ts"

export function isTargetDetected(outDir: string, target: RenderTarget): boolean {
  if (!target.conditional) return true
  return target.detection.files.some((f) => existsSync(join(outDir, f)))
}

function skipLine(targetId: string, target: RenderTarget): string {
  return `skip ${targetId} (not detected: ${target.detection.files.join(", ")})`
}

export type RenderAction = {
  type: "list" | "render" | "check"
  targets: string[]
  outDir: string
  dryRun: boolean
  stdout: boolean
  force: boolean
  check: boolean
}

export function parseRenderArgs(argv: string[]): {
  ok: true; action: RenderAction
} | { ok: false; error: string } {
  const args: string[] = []
  let i = 0

  const targets: string[] = []
  let all = false
  let outDir: string | null = null
  let dryRun = false
  let stdout = false
  let force = false
  let check = false

  while (i < argv.length) {
    const arg = argv[i]

    if (arg === "--target") {
      i++
      if (i >= argv.length) {
        return { ok: false, error: "missing value for --target" }
      }
      targets.push(argv[i])
    } else if (arg === "--all") {
      all = true
    } else if (arg === "--out") {
      i++
      if (i >= argv.length) {
        return { ok: false, error: "missing value for --out" }
      }
      outDir = argv[i]
    } else if (arg === "--dry-run") {
      dryRun = true
    } else if (arg === "--stdout") {
      stdout = true
    } else if (arg === "--force") {
      force = true
    } else if (arg === "--check") {
      check = true
    } else if (arg.startsWith("--")) {
      return { ok: false, error: `unknown flag ${arg}` }
    } else {
      // bare positional argument (should not happen for render, but consume it)
      args.push(arg)
    }
    i++
  }

  // Validate: if --target used, ids must exist in TARGETS
  if (targets.length > 0) {
    const available = listTargetIds()
    for (const id of targets) {
      if (!TARGETS[id]) {
        return {
          ok: false,
          error: `unknown target ${id}; available: ${available.join(", ")}`,
        }
      }
    }
  }

  // Validate: --check cannot be combined with --stdout
  if (check && stdout) {
    return { ok: false, error: "--check cannot be combined with --stdout" }
  }

  // Determine action type
  let actionType: "list" | "render" | "check"
  if (check) {
    actionType = "check"
  } else if (all || targets.length > 0) {
    actionType = "render"
  } else {
    actionType = "list"
  }

  // Default outDir to process.cwd()
  const finalOutDir = outDir ?? process.cwd()

  const action: RenderAction = {
    type: actionType,
    targets,
    outDir: finalOutDir,
    dryRun,
    stdout,
    force,
    check,
  }

  return { ok: true, action }
}

export async function runRender(action: RenderAction): Promise<number> {
  const { type, targets, outDir, dryRun, stdout, force, check } = action

  if (type === "list") {
    const ids = listTargetIds()
    for (const id of ids) {
      // Format: id\tDisplay name
      const target = TARGETS[id]
      process.stdout.write(`${id}\t${target?.displayName ?? id}\n`)
    }
    return 0
  }

  // check type: verify state without FS mutation
  if (type === "check") {
    // Build model once
    const model = buildInstructionModel()

    // Determine target IDs
    const targetIds = targets.length > 0 ? targets : listTargetIds()

    // Collect all statuses and pointer check results across all targets
    const allStatuses: { status: string; path: string }[] = []
    const pointerResults: { status: string; path: string }[] = []

    for (const targetId of targetIds) {
      const target = TARGETS[targetId]
      if (!target) continue
      if (!isTargetDetected(outDir, target)) continue

      const files = target.compose(model)
      const plan = planWrites(files, outDir)
      const statuses = checkPlan(plan)

      for (const { path: filePath, status } of statuses) {
        allStatuses.push({ status, path: resolve(outDir, filePath) })
      }

      // Check pointer artifacts
      for (const artifact of target.artifacts) {
        if (artifact.kind === "pointer") {
          const pointerPath = resolve(outDir, artifact.path)
          if (hasPointerLine(pointerPath, artifact.pointerLine!)) {
            pointerResults.push({ status: "current", path: resolve(outDir, artifact.path) })
          } else {
            pointerResults.push({ status: "pointer-missing", path: resolve(outDir, artifact.path) })
          }
        }
      }
    }

    // Print all statuses (checkPlan statuses first, then pointer results)
    for (const { status, path } of allStatuses) {
      process.stdout.write(`${status} ${path}\n`)
    }
    for (const { status, path } of pointerResults) {
      process.stdout.write(`${status} ${path}\n`)
    }

    // Compute exit code precedence
    // 1. If any status is unmarked-conflict → return 2
    // 2. Else if any status is drift, missing → return 1
    // 3. Else if any pointer result is pointer-missing → return 1
    // 4. Else return 0
    let exitCode = 0
    for (const { status } of allStatuses) {
      if (status === "unmarked-conflict") {
        exitCode = 2
        break
      }
    }
    if (exitCode === 0) {
      for (const { status } of allStatuses) {
        if (status === "drift" || status === "missing") {
          exitCode = 1
          break
        }
      }
    }
    if (exitCode === 0) {
      for (const { status } of pointerResults) {
        if (status === "pointer-missing") {
          exitCode = 1
          break
        }
      }
    }

    return exitCode
  }

  // render type: selected targets
  // Build model once
  const model = buildInstructionModel()

  // If --stdout, handle stdout mode (no FS mutation)
  if (stdout) {
    const targetIds = targets.length > 0 ? targets : listTargetIds()
    for (const targetId of targetIds) {
      const target = TARGETS[targetId]
      if (!target) continue
      if (!isTargetDetected(outDir, target)) {
        process.stdout.write(`${skipLine(targetId, target)}\n`)
        continue
      }

      const files = target.compose(model)

      for (const file of files) {
        process.stdout.write(`=== ${file.path} ===${"\n"}${file.content}\n`)
      }

      // Handle pointer artifacts
      for (const artifact of target.artifacts) {
        if (artifact.kind === "pointer") {
          const pointerLine = artifact.pointerLine ?? ""
          process.stdout.write(`=== ${artifact.path} (pointer) ===${"\n"}${pointerLine}\n`)
        }
      }
    }
    return 0
  }

  // Normal mode: selected targets with possible FS mutation
  const targetIds = targets.length > 0 ? targets : listTargetIds()

  // Collect all files and pointer artifacts across all targets
  const allFiles: any[] = []
  const allPointers: any[] = []

  const skippedTargets: { targetId: string; target: RenderTarget }[] = []
  for (const targetId of targetIds) {
    const target = TARGETS[targetId]
    if (!target) continue
    if (!isTargetDetected(outDir, target)) {
      skippedTargets.push({ targetId, target })
      continue
    }

    const files = target.compose(model)
    const plan = planWrites(files, outDir)
    allFiles.push(...plan.files)

    // Collect pointer artifacts
    for (const artifact of target.artifacts) {
      if (artifact.kind === "pointer") {
        allPointers.push({ artifact, targetId, target })
      }
    }
  }

  if (dryRun) {
    for (const { targetId, target } of skippedTargets) {
      process.stdout.write(`${skipLine(targetId, target)}\n`)
    }
    // Print planned actions without writing
    for (const file of allFiles) {
      const byteLen = Buffer.byteLength(file.content, "utf8")
      // Determine action label
      let label: string
      if (file.action === "write") {
        label = "write"
      } else if (file.action === "skip-current") {
        label = "skip"
      } else if (file.action === "refuse-unmarked") {
        label = "refuse"
      } else {
        label = file.action
      }
      process.stdout.write(`${label} ${file.path} (${byteLen} bytes)\n`)
    }

    // Handle pointer artifacts in dry-run mode
    for (const { artifact } of allPointers) {
      const pointerPath = resolve(outDir, artifact.path)
      if (hasPointerLine(pointerPath, artifact.pointerLine!)) {
        process.stdout.write(`pointer-current ${artifact.path}\n`)
      } else {
        process.stdout.write(`pointer ${artifact.path}\n`)
      }
    }
    return 0
  }

  // Write mode: apply plan
  for (const { targetId, target } of skippedTargets) {
    process.stdout.write(`${skipLine(targetId, target)}\n`)
  }
  const res = applyPlan({ files: allFiles as any }, { force })

  // Print write results
  for (const path of res.written) {
    process.stdout.write(`written ${path}\n`)
  }
  for (const path of res.skipped) {
    process.stdout.write(`skipped ${path}\n`)
  }
  for (const path of res.refused) {
    process.stdout.write(`refused ${path}\n`)
  }

  // Handle pointer artifacts - append pointer lines
  for (const { artifact } of allPointers) {
    const pointerPath = resolve(outDir, artifact.path)
    const result = appendPointer(pointerPath, artifact.pointerLine!)
    if (result.changed) {
      process.stdout.write(`pointer ${artifact.path}\n`)
    } else {
      process.stdout.write(`pointer-current ${artifact.path}\n`)
    }
  }

  return res.refused.length === 0 ? 0 : 2
}
