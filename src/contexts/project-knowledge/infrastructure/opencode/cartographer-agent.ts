import { CARTOGRAPHER_PROMPT } from "./cartographer-prompt.ts"

export const CARTOGRAPHER_AGENT_NAME = "lacode-context"

export function createCartographerAgentDefinition() {
  return {
    description: "LaCode Cartographer. Maintains the project's concise, validated .lacode/context navigation map.",
    mode: "subagent",
    temperature: 0.1,
    prompt: CARTOGRAPHER_PROMPT,
    permission: {
      read: { "*": "allow", ".env*": "deny", "*/.env*": "deny", "**/.env*": "deny", "**/*.pem": "deny", "**/*.key": "deny" },
      glob: "allow",
      grep: { "*": "allow", ".env*": "deny", "*/.env*": "deny", "**/.env*": "deny", "**/*.pem": "deny", "**/*.key": "deny" },
      list: "allow",
      edit: { "*": "deny", ".lacode/context/**": "allow", "*/.lacode/context/**": "allow" },
      write: { "*": "deny", ".lacode/context/**": "allow", "*/.lacode/context/**": "allow" },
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
