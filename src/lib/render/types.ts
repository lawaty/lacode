export type TargetStatus = "supported" | "experimental";
export interface TargetCapabilities { imports: boolean; subagents: boolean; commands: boolean; frontmatter: "yaml" | "none"; }
export interface ArtifactSpec { path: string; kind: "instructions" | "role" | "command" | "pointer" | "export"; policy: "marker-gated" | "append-pointer"; pointerLine?: string; }
export interface RenderFile { path: string; content: string }
export type SectionId = "intro" | "map-check" | "one-writer" | "critique" | "roles" | "commands" | "adapter-note";
export interface Section { id: SectionId; title: string; body: string }
export interface RoleDef { id: string; description: string; prompt: string }
export interface PortableCommand { name: string; description: string; template: string; agent?: string }
export interface InstructionModel {
  plugin: { name: string };
  contextDir: string;
  sections: Section[];
  roles: RoleDef[];
  commands: PortableCommand[];
  notPortable: { name: string; reason: string }[];
}
export interface RenderTarget {
  id: string;
  displayName: string;
  status: TargetStatus;
  docsUrl: string;
  detection: { files: string[] };
  capabilities: TargetCapabilities;
  artifacts: ArtifactSpec[];
  compose: (model: InstructionModel) => RenderFile[];
  setup: string[];
}
