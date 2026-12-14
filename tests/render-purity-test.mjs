/**
 * Render Purity Test
 * 
 * Enforces that the new pure renderer has no host coupling:
 * 1. No specifier equals "@opencode-ai/plugin" unless the line begins with "import type"
 * 2. No specifier matches a path containing a "plugins/" segment
 * 
 * Uses node:test + node:assert + node:fs + node:path
 * Resolves repo root relative to the test file location, not process.cwd()
 */

import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { strict } from "node:assert";

const TEST_FILE_URL = new URL(import.meta.url);
const TEST_DIR = resolve(TEST_FILE_URL.pathname, "..");
const RENDER_SRC_DIR = resolve(TEST_DIR, "..", "src", "lib", "render");

// -- Helpers ---

/**
 * Read a file and return import/export/require specifiers.
 * Returns an array of { line, specifier, isTypeOnly }.
 */
function findSpecifiers(filePath) {
  const content = readFileSync(filePath, "utf8");
  const specifiers = [];
  const lines = content.split("\n");

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();

    // Match: import ... from "spec" or import "spec" or export ... from "spec"
    const importFromMatch = trimmed.match(
      /^(?:import\s+[\w\s{*,}default,\n]*from\s+["']([^"']+)["']|export\s+[\w\s{*,}default,\n]*from\s+["']([^"']+)["'])$/
    );
    // Also match: require("spec")
    const requireMatch = trimmed.match(/^require\(["']([^"']+)["']\)$/);

    if (importFromMatch) {
      const specifier = importFromMatch[1] || importFromMatch[2];
      const isTypeOnly = trimmed.startsWith("import type");
      specifiers.push({ line: i + 1, specifier, isTypeOnly });
    }

    if (requireMatch) {
      specifiers.push({ line: i + 1, specifier: requireMatch[1], isTypeOnly: false });
    }
  }

  return specifiers;
}

/**
 * Recursively find all .ts files under a directory.
 */
function findAllTsFiles(dir) {
  const files = [];
  const entries = readdirSync(dir, { withFileTypes: true });

  for (const entry of entries) {
    const fullPath = resolve(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...findAllTsFiles(fullPath));
    } else if (entry.name.endsWith(".ts")) {
      files.push(fullPath);
    }
  }

  return files;
}

// -- Test ---

const tsFiles = findAllTsFiles(RENDER_SRC_DIR);

const failures = [];

for (const filePath of tsFiles) {
  const specifiers = findSpecifiers(filePath);

  for (const { line, specifier, isTypeOnly } of specifiers) {
    // Rule 1: No specifier equals "@opencode-ai/plugin" unless import type
    if (specifier === "@opencode-ai/plugin" && !isTypeOnly) {
      failures.push({
        file: filePath,
        line,
        specifier,
        message: `Forbidden specifier "@opencode-ai/plugin" on line ${line} (not a type-only import)`,
      });
    }

    // Rule 2: No specifier matches a path containing "plugins/"
    if (specifier.includes("plugins/")) {
      failures.push({
        file: filePath,
        line,
        specifier,
        message: `Forbidden specifier containing "plugins/": "${specifier}" on line ${line}`,
      });
    }
  }
}

// Report
if (failures.length === 0) {
  console.log("PASS: render-purity-test - no violations found");
  strict(true);
  process.exit(0);
} else {
  console.log("FAIL: render-purity-test - violations found:");
  for (const f of failures) {
    console.log(`  - ${f.message} (file: ${f.file}, line: ${f.line})`);
  }
  strict(false);
  process.exit(1);
}
