import { CARTOGRAPHER_PROMPT } from "./cartographer-prompt.ts"

export const CARTOGRAPHER_AGENT_NAME = "lacode-context"

export function createCartographerAgentDefinition() {
  return {
    description: "LaCode Cartographer. Maintains the project's concise, validated .lacode/context navigation map.",
    mode: "subagent",
    temperature: 0.1,
    prompt: CARTOGRAPHER_PROMPT,
    permission: {
      read: {
        "*": "allow",
        ".env*": "deny", "*/.env*": "deny", "**/.env*": "deny",
        "**/*.pem": "deny", "**/*.key": "deny", "**/*.p12": "deny", "**/*.pfx": "deny",
        "**/id_rsa*": "deny", "**/id_ed25519*": "deny",
        "**/.ssh/**": "deny", "**/.aws/**": "deny", "**/.opencode/**": "deny", "**/.config/**": "deny",
        "**/credentials.json": "deny", "**/credentials.*": "deny",
        "**/secrets.json": "deny", "**/*secret*.json": "deny", "**/*token*.json": "deny",
      },
      glob: "allow",
      grep: {
        "*": "allow",
        ".env*": "deny", "*/.env*": "deny", "**/.env*": "deny",
        "**/*.pem": "deny", "**/*.key": "deny", "**/*.p12": "deny", "**/*.pfx": "deny",
        "**/id_rsa*": "deny", "**/id_ed25519*": "deny",
        "**/.ssh/**": "deny", "**/.aws/**": "deny", "**/.opencode/**": "deny", "**/.config/**": "deny",
        "**/credentials.json": "deny", "**/credentials.*": "deny",
        "**/secrets.json": "deny", "**/*secret*.json": "deny", "**/*token*.json": "deny",
      },
      list: "allow",
      edit: {
        "*": "deny",
        ".lacode/context/architecture.md": "allow", "*/.lacode/context/architecture.md": "allow",
        ".lacode/context/contexts.md": "allow", "*/.lacode/context/contexts.md": "allow",
        ".lacode/context/conventions.md": "allow", "*/.lacode/context/conventions.md": "allow",
        ".lacode/context/workflows.md": "allow", "*/.lacode/context/workflows.md": "allow",
        ".lacode/context/decisions.md": "allow", "*/.lacode/context/decisions.md": "allow",
        ".lacode/context/vocab.md": "allow", "*/.lacode/context/vocab.md": "allow",
      },
      write: {
        "*": "deny",
        ".lacode/context/architecture.md": "allow", "*/.lacode/context/architecture.md": "allow",
        ".lacode/context/contexts.md": "allow", "*/.lacode/context/contexts.md": "allow",
        ".lacode/context/conventions.md": "allow", "*/.lacode/context/conventions.md": "allow",
        ".lacode/context/workflows.md": "allow", "*/.lacode/context/workflows.md": "allow",
        ".lacode/context/decisions.md": "allow", "*/.lacode/context/decisions.md": "allow",
        ".lacode/context/vocab.md": "allow", "*/.lacode/context/vocab.md": "allow",
      },
      patch: "deny",
      apply_patch: "deny",
      bash: {
        "*": "deny",
        "pwd": "allow",
        "ls *": "allow",
        "wc *": "allow",
        "stat *": "allow",
        "git status*": "allow",
        "git log*": "allow",
        "git ls-files*": "allow",
      },
      task: { "*": "deny" },
      question: "deny",
      websearch: "deny",
      webfetch: "deny",
      codesearch: "deny",
      external_directory: { "*": "deny" },
    },
  }
}
