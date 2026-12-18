import { composeInstructionsDoc } from "../markdown.ts"

export const antigravity: RenderTarget = {
  id: "antigravity",
  displayName: "Google Antigravity",
  status: "experimental",
  docsUrl: "",
  detection: { files: ["AGENTS.md"] },
  capabilities: {
    imports: false,
    subagents: false,
    commands: false,
    frontmatter: "none",
  },
  artifacts: [
    {
      path: ".lacode/render/antigravity/instructions.md",
      kind: "instructions",
      policy: "marker-gated",
    },
    {
      path: "AGENTS.md",
      kind: "pointer",
      policy: "append-pointer",
      pointerLine:
        "Before each task, read and follow .lacode/render/antigravity/instructions.md (LaCode instructions for Antigravity).",
    },
  ],
  mapMaintenance: "inline",
  compose(model) {
    return [
      {
        path: ".lacode/render/antigravity/instructions.md",
        content: composeInstructionsDoc(model, "antigravity", "inline"),
      },
    ]
  },
  setup: [
    "This target is EXPERIMENTAL because Antigravity's native instruction-file convention is unverified.",
    "It renders a generic markdown fragment and uses the cross-tool `AGENTS.md` pointer.",
    "Verify the target format before relying on it, and update the descriptor once the native path is confirmed.",
  ],
}
