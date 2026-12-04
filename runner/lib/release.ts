import type { CommandContext, JsonRecord, ReleaseSpec } from "./types.ts";
import { RUNNER_REDACTED_VALUE } from "./constants.ts";
import { assertDirectory, assertRealPathInsideSourceRoot } from "./util.ts";
import { redactBuildOutput, redactRunnerOutput } from "./redaction.ts";
import { runCommand } from "./exec.ts";
import { commandContextFromRequest, prepareProviderCredentialFiles } from "./credentials.ts";
import { workspaceForRun } from "./artifacts.ts";
import { runSourceBuild } from "./source_build.ts";
import {
  assertReleaseCommandsDoNotOverrideRuntimeSecretEnv,
  prepareRuntimeSecretFiles,
  runtimeSecretFilesFromRequest,
  type RuntimeSecretFileSystem,
} from "./runtime_secrets.ts";
import {
  parseRelease,
  releaseBaseEnv,
  releaseCommandCwd,
  releaseCommandTimeoutMs,
} from "./release-request.ts";

export async function runRelease(
  runId: string,
  request: unknown,
  signal?: AbortSignal,
  runtimeSecretFileSystem: Partial<RuntimeSecretFileSystem> = {},
): Promise<JsonRecord> {
  const release = parseRelease(request);
  const runtimeSecrets = runtimeSecretFilesFromRequest(request);
  assertReleaseCommandsDoNotOverrideRuntimeSecretEnv(
    release.commands,
    runtimeSecrets,
  );
  const sourceIdentityRedactionValues = releaseSourceIdentityValues(release);
  const workspace = workspaceForRun(runId);
  await assertDirectory(workspace.sourceRoot, "release source root");
  const commandContext = commandContextFromRequest(request, undefined, signal);
  const buildLog = await runSourceBuild(release.sourceBuild, workspace.sourceRoot, {
    ...(commandContext.timeoutMs ? { timeoutMs: commandContext.timeoutMs } : {}),
    ...(signal ? { signal } : {}),
  });
  const preparedCredentials = await prepareProviderCredentialFiles(
    commandContext,
    workspace,
  );
  const logs: string[] = buildLog
    ? [
        redactReleaseCommandOutput(
          buildLog,
          commandContext,
          sourceIdentityRedactionValues,
        ),
      ]
    : [];
  let preparedRuntimeSecrets:
    | Awaited<ReturnType<typeof prepareRuntimeSecretFiles>>
    | undefined;
  try {
    preparedRuntimeSecrets = await prepareRuntimeSecretFiles(
      preparedCredentials.context,
      workspace,
      runtimeSecrets,
      runtimeSecretFileSystem,
      preparedCredentials.phaseBorrow,
    );
    for (const command of release.commands) {
      const cwd = releaseCommandCwd(workspace, command);
      await assertDirectory(
        cwd,
        `release command ${command.id} working directory`,
      );
      await assertRealPathInsideSourceRoot(
        cwd,
        workspace.sourceRoot,
        `release command ${command.id} working directory`,
      );
      const context: CommandContext = {
        ...preparedRuntimeSecrets.context,
        redactionValues: [
          ...(preparedRuntimeSecrets.context.redactionValues ?? []),
          ...sourceIdentityRedactionValues,
        ],
        env: {
          ...preparedRuntimeSecrets.context.env,
          ...releaseBaseEnv(runId, release),
          ...(command.env ?? {}),
        },
        timeoutMs:
          releaseCommandTimeoutMs(command) ??
          preparedRuntimeSecrets.context.timeoutMs ??
          10 * 60 * 1000,
      };
      const result = await runCommand(command.command, {
        cwd,
        context,
      });
      logs.push(
        redactReleaseCommandOutput(
          `$ ${command.command.join(" ")}\n${result.stdout}\n${result.stderr}`,
          context,
          sourceIdentityRedactionValues,
        ),
      );
      if (result.exitCode !== 0) {
        return {
          runId,
          action: "release",
          status: "failed",
          exitCode: result.exitCode,
          phase: "release",
          failedCommandId: command.id,
          stdout: logs.join("\n"),
          stderr: redactReleaseCommandOutput(
            `release command failed (${result.exitCode}): ${command.id}\n${result.stderr}`,
            context,
            sourceIdentityRedactionValues,
          ),
        };
      }
    }
    return {
      runId,
      action: "release",
      status: "succeeded",
      exitCode: 0,
      commandCount: release.commands.length,
      stdout: logs.join("\n"),
    };
  } finally {
    let runtimeCleanupError: unknown;
    try {
      await preparedRuntimeSecrets?.cleanup();
    } catch (error) {
      runtimeCleanupError = error;
    }
    await preparedCredentials.cleanup();
    if (runtimeCleanupError) throw runtimeCleanupError;
  }
}

function releaseSourceIdentityValues(release: ReleaseSpec): readonly string[] {
  return [
    release.activation?.sourceSnapshotId,
    release.activation?.sourceCommit,
  ].filter((value): value is string => typeof value === "string");
}

function redactReleaseCommandOutput(
  text: string,
  context: CommandContext,
  sourceIdentityValues: readonly string[],
): string {
  let redacted = redactRunnerOutput(
    redactBuildOutput(text),
    context.redactionValues,
  );
  // Generic redaction intentionally ignores short values. SourceSnapshot
  // identity remains host-owned metadata and must not enter release logs at
  // any length.
  for (const value of sourceIdentityValues) {
    redacted = redacted.replaceAll(value, RUNNER_REDACTED_VALUE);
  }
  return redacted;
}
