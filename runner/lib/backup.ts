// runner/lib/backup.ts
//
// Backup execution, adapter selection and request parsing.
//
// Pure code-motion out of runner/entrypoint.ts (P3 god-file split). No
// behavior change; see runner/entrypoint.ts for the re-exported public surface.
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type {
  JsonRecord,
  BackupSpec,
  CommandContext,
} from "./types.ts";
import { BACKUP_ADAPTERS_ENV } from "./constants.ts";
import {
  isRecord,
  recordField,
  stringField,
  requiredStringField,
  stringArray,
  digestBytes,
  assertDirectory,
} from "./util.ts";
import { redactBuildOutput } from "./redaction.ts";
import { runCommand } from "./exec.ts";
import {
  baseCommandEnv,
  buildPhaseEnv,
  assertCommandEnvHasNoProviderCredentials,
} from "./credentials.ts";
import { workspaceForRun } from "./artifacts.ts";
import { enterCommandPhaseHome } from "./phase_home.ts";

// Preserve established imports of the pure release request helpers.
export {
  parseRelease,
  releaseActivation,
  releaseBaseEnv,
  releaseCommandCwd,
  releaseCommandEnv,
  releaseOutputs,
} from "./release-request.ts";

export async function runBackup(
  runId: string,
  request: unknown,
  signal?: AbortSignal,
): Promise<JsonRecord> {
  const backup = parseBackup(request);
  if (backup.mode === "provider_snapshot") {
    return await runProviderSnapshotBackup(runId, backup, signal);
  }

  const phase = await enterCommandPhaseHome(signal);
  try {
    return await runCommandBackupInPhase(runId, backup, signal, phase.home.env);
  } finally {
    await phase.cleanup();
  }
}

async function runCommandBackupInPhase(
  runId: string,
  backup: BackupSpec,
  signal: AbortSignal | undefined,
  phaseEnv: { readonly HOME: string; readonly XDG_CONFIG_HOME: string },
): Promise<JsonRecord> {

  const workspace = workspaceForRun(runId);
  await assertDirectory(workspace.sourceRoot, "backup source root");
  const context: CommandContext = {
    env: { ...buildPhaseEnv(), ...phaseEnv },
    timeoutMs: 10 * 60 * 1000,
    ...(signal ? { signal } : {}),
  };
  assertCommandEnvHasNoProviderCredentials(context.env, ["HOME", "XDG_CONFIG_HOME"]);
  const logs: string[] = [];
  let stdout = "";
  let stderr = "";
  for (const command of backup.command ?? []) {
    const result = await runCommand(["bash", "-lc", command], {
      cwd: workspace.sourceRoot,
      context,
    });
    stdout = result.stdout;
    stderr = result.stderr;
    logs.push(redactBuildOutput(`$ ${command}\n${stdout}\n${stderr}`));
    if (result.exitCode !== 0) {
      return {
        runId,
        action: "backup",
        status: "failed",
        exitCode: result.exitCode,
        phase: "backup",
        stdout: logs.join("\n"),
        stderr: redactBuildOutput(
          `backup command failed (${result.exitCode}): ${command}\n${stderr}`,
        ),
      };
    }
  }
  const artifact = parseBackupArtifactPointer(stdout);
  if (!artifact) {
    return {
      runId,
      action: "backup",
      status: "missing",
      exitCode: 0,
      stdout: logs.join("\n"),
      reason:
        "backup command did not print a service-data artifact pointer JSON object",
    };
  }
  return {
    runId,
    action: "backup",
    status: "succeeded",
    exitCode: 0,
    stdout: logs.join("\n"),
    outputPath: backup.outputPath,
    artifact,
  };
}

export async function runProviderSnapshotBackup(
  runId: string,
  backup: BackupSpec,
  signal?: AbortSignal,
): Promise<JsonRecord> {
  const adapterId = backup.adapterId;
  if (!adapterId) {
    throw new Error("provider_snapshot requires backup.adapterId");
  }
  const adapter = backupAdapter(adapterId);
  if (!adapter) {
    return {
      runId,
      action: "backup",
      status: "unsupported",
      exitCode: 0,
      reason: `backup adapter ${adapterId} is not installed`,
    };
  }
  if (adapter.kind === "pointer") {
    return await runProviderSnapshotPointerBackup(
      runId,
      backup,
      adapter.directory,
    );
  }

  const phase = await enterCommandPhaseHome(signal);
  try {
    return await runProviderSnapshotCommandInPhase(
      runId, backup, adapterId, adapter.command, signal, phase.home.env,
    );
  } finally {
    await phase.cleanup();
  }
}

async function runProviderSnapshotCommandInPhase(
  runId: string,
  backup: BackupSpec,
  adapterId: string,
  command: string,
  signal: AbortSignal | undefined,
  phaseEnv: { readonly HOME: string; readonly XDG_CONFIG_HOME: string },
): Promise<JsonRecord> {
  const workspace = workspaceForRun(runId);
  await mkdir(workspace.root, { recursive: true });
  const context: CommandContext = {
    env: {
      ...baseCommandEnv(),
      ...phaseEnv,
      TAKOSUMI_BACKUP_MODE: "provider_snapshot",
      TAKOSUMI_BACKUP_ADAPTER_ID: adapterId,
      TAKOSUMI_BACKUP_OUTPUT_PATH: backup.outputPath,
      TAKOSUMI_RUN_ID: runId,
    },
    timeoutMs: 10 * 60 * 1000,
    ...(signal ? { signal } : {}),
  };
  const result = await runCommand(["bash", "-lc", command], {
    cwd: workspace.root,
    context,
  });
  const stdout = result.stdout;
  const stderr = result.stderr;
  if (result.exitCode !== 0) {
    return {
      runId,
      action: "backup",
      status: "failed",
      exitCode: result.exitCode,
      phase: "backup",
      stdout: redactBuildOutput(stdout),
      stderr: redactBuildOutput(
        `provider snapshot adapter failed (${result.exitCode})\n${stderr}`,
      ),
    };
  }
  const artifact = parseBackupArtifactPointer(stdout);
  if (!artifact) {
    return {
      runId,
      action: "backup",
      status: "missing",
      exitCode: 0,
      stdout: redactBuildOutput(stdout),
      reason:
        "provider snapshot adapter did not print a service-data artifact pointer JSON object",
    };
  }
  return {
    runId,
    action: "backup",
    status: "succeeded",
    exitCode: 0,
    stdout: redactBuildOutput(stdout),
    outputPath: backup.outputPath,
    artifact,
  };
}

export type BackupAdapter =
  | { readonly kind: "command"; readonly command: string }
  | { readonly kind: "pointer"; readonly directory: string };

/** Resolve only an exact operator-installed adapter id from one explicit map. */
export function backupAdapter(
  adapterId: string,
  serializedRegistry = Bun.env[BACKUP_ADAPTERS_ENV],
): BackupAdapter | undefined {
  if (!isBackupAdapterId(adapterId)) {
    throw new Error("backup adapter id must be a non-empty opaque token");
  }
  if (!serializedRegistry?.trim()) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(serializedRegistry);
  } catch {
    throw new Error(`${BACKUP_ADAPTERS_ENV} must be a JSON object`);
  }
  if (!isRecord(parsed)) {
    throw new Error(`${BACKUP_ADAPTERS_ENV} must be a JSON object`);
  }
  if (!Object.hasOwn(parsed, adapterId)) return undefined;
  const candidate = parsed[adapterId];
  if (!isRecord(candidate)) {
    throw new Error(`backup adapter ${adapterId} must be an object`);
  }
  if (candidate.kind === "command") {
    const command = stringField(candidate, "command")?.trim();
    if (!command) {
      throw new Error(`backup adapter ${adapterId} requires command`);
    }
    return { kind: "command", command };
  }
  if (candidate.kind === "pointer") {
    const directory = stringField(candidate, "directory")?.trim();
    if (!directory) {
      throw new Error(`backup adapter ${adapterId} requires directory`);
    }
    return { kind: "pointer", directory };
  }
  throw new Error(
    `backup adapter ${adapterId} kind must be command or pointer`,
  );
}

export async function runProviderSnapshotPointerBackup(
  runId: string,
  backup: BackupSpec,
  pointerDirectory: string,
): Promise<JsonRecord> {
  const pointerPath = providerSnapshotPointerPath(
    pointerDirectory,
    backup.outputPath,
  );
  let pointerText: string;
  try {
    pointerText = await readFile(pointerPath, "utf8");
  } catch {
    return {
      runId,
      action: "backup",
      status: "missing",
      exitCode: 0,
      outputPath: backup.outputPath,
      reason: `provider snapshot artifact pointer ${pointerPath} does not exist`,
    };
  }
  const artifact = parseBackupArtifactPointer(pointerText);
  if (!artifact) {
    return {
      runId,
      action: "backup",
      status: "missing",
      exitCode: 0,
      outputPath: backup.outputPath,
      reason: `provider snapshot artifact pointer ${pointerPath} is not a service-data artifact pointer JSON object`,
    };
  }
  return {
    runId,
    action: "backup",
    status: "succeeded",
    exitCode: 0,
    outputPath: backup.outputPath,
    artifact,
  };
}

export function providerSnapshotPointerPath(
  pointerDir: string,
  outputPath: string,
): string {
  const safeName = outputPath.replace(/[^A-Za-z0-9_.-]+/g, "_");
  return join(pointerDir, `${safeName}.json`);
}

export function parseBackup(request: unknown): BackupSpec {
  const backup = recordField(request, "backup");
  if (!isRecord(backup)) {
    throw new Error("backup request requires backup object");
  }
  const mode = stringField(backup, "mode");
  if (mode !== "provider_snapshot" && mode !== "custom_command") {
    throw new Error("backup.mode must be provider_snapshot or custom_command");
  }
  const outputPath = requiredStringField(backup, "outputPath");
  const adapterId = stringField(backup, "adapterId")?.trim();
  const commands = stringArray(recordField(backup, "command"));
  if (mode === "provider_snapshot" && !adapterId) {
    throw new Error("provider_snapshot backup requires BackupConfig.adapterId");
  }
  if (adapterId && !isBackupAdapterId(adapterId)) {
    throw new Error("backup.adapterId must be a non-empty opaque token");
  }
  if (mode === "custom_command" && commands.length === 0) {
    throw new Error("custom_command backup requires BackupConfig.command");
  }
  return {
    mode,
    outputPath,
    ...(adapterId ? { adapterId } : {}),
    ...(commands.length > 0 ? { command: commands } : {}),
  };
}

function isBackupAdapterId(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,127}$/u.test(value);
}

export function parseBackupArtifactPointer(
  stdout: string,
): JsonRecord | undefined {
  for (const line of stdout.trim().split(/\r?\n/u).reverse()) {
    const candidate = line.trim();
    if (!candidate.startsWith("{")) continue;
    try {
      const parsed = JSON.parse(candidate) as unknown;
      if (!isRecord(parsed)) continue;
      const ref = stringField(parsed, "ref");
      if (!ref || !isSafeBackupArtifactRef(ref)) continue;
      const pointer: JsonRecord = { ref };
      const digest = stringField(parsed, "digest");
      if (digest) pointer.digest = digest;
      const sizeBytes = recordField(parsed, "sizeBytes");
      if (
        typeof sizeBytes === "number" &&
        Number.isInteger(sizeBytes) &&
        sizeBytes >= 0
      ) {
        pointer.sizeBytes = sizeBytes;
      }
      const contentType = stringField(parsed, "contentType");
      if (contentType) pointer.contentType = contentType;
      const metadata = recordField(parsed, "metadata");
      if (isRecord(metadata)) pointer.metadata = metadata;
      return pointer;
    } catch {
      continue;
    }
  }
  return undefined;
}

export function isSafeBackupArtifactRef(ref: string): boolean {
  return (
    ref.length > 0 &&
    !ref.includes("\0") &&
    !ref.includes("..") &&
    /^[A-Za-z0-9][A-Za-z0-9._/@:+-]*$/u.test(ref)
  );
}
