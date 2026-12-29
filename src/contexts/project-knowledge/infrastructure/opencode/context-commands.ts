export function createContextCommands() {
  const command = (mode: "initialize" | "update" | "review") => ({
    description: mode === "initialize"
      ? "Initialize the project's .lacode/context navigation maps."
      : mode === "update"
        ? "Update project context maps based on recent changes."
        : "Audit project context maps for drift, unsupported claims, and contract violations.",
    template: "Call lacode_context with mode=" + mode + " and focus=$ARGUMENTS. Report the task receipt and do not claim the maps changed until Cartographer confirms completion.",
  })
  return {
    "context-init": command("initialize"),
    "context-update": command("update"),
    "context-review": command("review"),
  }
}
