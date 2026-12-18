import { composeInstructionsDoc } from "../markdown.ts"
import { marker } from "../markdown.ts"
import { withFrontmatter } from "../markdown.ts"

function oneTrailingNewline(content: string): string {
  return content.replace(/\n*$/, "\n")
}

export const copilot: RenderTarget = {
  id: "copilot",
  displayName: "GitHub Copilot",
  status: "supported",
  docsUrl: "",
  detection: { files: [".github/copilot-instructions.md", ".github/instructions"] },
  capabilities: {
    imports: false,
    subagents: false,
    commands: false,
    frontmatter: "yaml",
  },
  artifacts: [
    {
      path: ".github/instructions/lacode.instructions.md",
      kind: "instructions",
      policy: "marker-gated",
    },
    {
      path: ".github/copilot-instructions.md",
      kind: "instructions",
      policy: "marker-gated",
    },
  ],
  mapMaintenance: "inline",
  compose(model) {
    const full = composeInstructionsDoc(model, "copilot", "inline")
    const rest = full.split("\n").slice(1).join("\n")
    const scoped = withFrontmatter({ applyTo: "**" }, marker("copilot") + "\n" + rest)
    return [
      {
        path: ".github/instructions/lacode.instructions.md",
        content: oneTrailingNewline(scoped),
      },
      {
        path: ".github/copilot-instructions.md",
        content: oneTrailingNewline(full),
      },
    ]
  },
  setup: [
    "`.github/instructions/lacode.instructions.md` is the lacode-owned file (applies to all paths via `applyTo: \"**\"`; unverified — the Copilot instruction format is unverified)",
    "`.github/copilot-instructions.md` is the broad repo-wide file — if the repo already has one, the renderer refuses to overwrite it (exit 2); merge or remove the pointer manually",
    "Roles and commands degrade to sections in the instructions documents (Copilot has no repo-level subagents/slash commands)",
  ],
}
