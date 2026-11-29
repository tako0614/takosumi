// Pure Runner input validation shared by request parsing and credential setup.
import { isAbsolute, normalize } from "node:path";

// Minted credential files are referenced only by basename inside the per-run
// credential dir; reject anything with a separator/traversal so a job can never
// write outside that dir.
export function assertSafeCredentialFileName(name: string): void {
  if (
    name.length === 0 ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    name === "." ||
    name === ".." ||
    isAbsolute(name)
  ) {
    throw new Error(`source_sync credential file path is unsafe: ${name}`);
  }
}

export function assertSafeCredentialFileMode(mode: number): void {
  if (!Number.isInteger(mode) || mode < 0o400 || mode > 0o700) {
    throw new Error(`source_sync credential file mode is unsafe: ${mode}`);
  }
  if ((mode & 0o077) !== 0) {
    throw new Error(
      `source_sync credential file mode is group/world-readable: ${mode}`,
    );
  }
}

export function assertGeneratedRootFileName(name: string): void {
  if (
    name.length === 0 ||
    name.includes("/") ||
    name.includes("\\") ||
    name.includes("\0") ||
    name === "." ||
    name === ".." ||
    isAbsolute(name)
  ) {
    throw new Error(`generatedRoot.files key is not a safe filename: ${name}`);
  }
}

export function assertSafeRelativePath(path: string, label: string): void {
  if (
    path.length === 0 ||
    isAbsolute(path) ||
    path.includes("\0") ||
    /^[A-Za-z]:[\\/]/.test(path)
  ) {
    throw new Error(`${label} must be a relative path inside the source root`);
  }
  const normalized = normalize(path).replaceAll("\\", "/");
  if (
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    throw new Error(`${label} must not escape the source root`);
  }
}
