import { join } from "node:path";
import { isReservedProviderEnvName } from "../../contract/provider-env-rules.ts";
import {
  emptyProviderConfigurationsEnvelope,
  parseProviderConfigurationsEnvelope,
  providerConfigurationsJson,
} from "../../contract/provider-configurations.ts";
import type {
  JsonRecord,
  ReleaseActivationSpec,
  ReleaseCommandSpec,
  ReleaseSpec,
  RunWorkspace,
} from "./types.ts";
import {
  RUNNER_SECRET_ENV_NAME_PATTERN,
  RUNNER_SECRET_VALUE_PATTERN,
} from "./constants.ts";
import { isRecord, recordField, stringField, stringArray } from "./util.ts";
import { assertSafeRelativePath } from "./input_path_validation.ts";
import { parseSourceBuild } from "./parsing.ts";

export function parseRelease(request: unknown): ReleaseSpec {
  const release = recordField(request, "release");
  if (!isRecord(release)) {
    throw new Error("release request requires release object");
  }
  const rawCommands = release.commands;
  if (!Array.isArray(rawCommands) || rawCommands.length === 0) {
    throw new Error("release.commands must be a non-empty array");
  }
  const sourceBuild = parseSourceBuild(release);
  return {
    commands: rawCommands.map((entry, index): ReleaseCommandSpec => {
      if (!isRecord(entry)) {
        throw new Error(`release.commands[${index}] must be an object`);
      }
      const id = stringField(entry, "id")?.trim() || `post_apply_${index + 1}`;
      const command = stringArray(entry.command);
      if (command.length === 0) {
        throw new Error(`release.commands[${index}].command is required`);
      }
      const workingDirectory = stringField(entry, "workingDirectory")?.trim();
      if (workingDirectory) {
        assertSafeRelativePath(
          workingDirectory,
          `release.commands[${index}].workingDirectory`,
        );
      }
      const env = releaseCommandEnv(recordField(entry, "env"));
      const timeoutSeconds = releaseCommandTimeoutSeconds(
        entry.timeoutSeconds ?? entry.timeout_seconds,
        `release.commands[${index}].timeoutSeconds`,
      );
      return {
        id,
        command,
        ...(workingDirectory ? { workingDirectory } : {}),
        ...(env ? { env } : {}),
        ...(timeoutSeconds ? { timeoutSeconds } : {}),
      };
    }),
    ...(sourceBuild ? { sourceBuild } : {}),
    ...releaseOutputs(recordField(request, "outputs")),
    ...releaseActivation(recordField(request, "activation")),
    providerConfigurations: releaseProviderConfigurations(
      isRecord(request) ? request.providerConfigurations : undefined,
    ),
  };
}

function releaseProviderConfigurations(
  value: unknown,
): ReleaseSpec["providerConfigurations"] {
  return value === undefined
    ? emptyProviderConfigurationsEnvelope()
    : parseProviderConfigurationsEnvelope(value);
}

export function releaseOutputs(
  value: unknown,
): { readonly outputs: JsonRecord } | Record<string, never> {
  return isRecord(value) ? { outputs: value } : {};
}

export function releaseActivation(
  value: unknown,
): { readonly activation: ReleaseActivationSpec } | Record<string, never> {
  if (!isRecord(value)) return {};
  const hasLifecycleActivationField = [
    "applyRunId",
    "workspaceId",
    "capsuleId",
    "stateVersionId",
    "sourceSnapshotId",
    "sourceCommit",
  ].some((key) => Object.hasOwn(value, key));
  const sourceSnapshotId = releaseActivationNonEmptyString(
    recordField(value, "sourceSnapshotId"),
    "release.activation.sourceSnapshotId",
  );
  const sourceCommit = releaseActivationSourceCommit(
    recordField(value, "sourceCommit"),
  );
  if (
    hasLifecycleActivationField &&
    (sourceSnapshotId === undefined || sourceCommit === undefined)
  ) {
    throw new Error(
      "release.activation.sourceSnapshotId and sourceCommit are required for lifecycle releases",
    );
  }
  const activation: ReleaseActivationSpec = {
    ...(stringField(value, "applyRunId")
      ? { applyRunId: stringField(value, "applyRunId") }
      : {}),
    ...(stringField(value, "workspaceId")
      ? { workspaceId: stringField(value, "workspaceId") }
      : {}),
    ...(stringField(value, "capsuleId")
      ? { capsuleId: stringField(value, "capsuleId") }
      : {}),
    ...(stringField(value, "stateVersionId")
      ? { stateVersionId: stringField(value, "stateVersionId") }
      : {}),
    ...(sourceSnapshotId ? { sourceSnapshotId } : {}),
    ...(sourceCommit ? { sourceCommit } : {}),
  };
  return Object.keys(activation).length > 0 ? { activation } : {};
}

function releaseActivationNonEmptyString(
  value: unknown,
  label: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value.trim();
}

function releaseActivationSourceCommit(value: unknown): string | undefined {
  const commit = releaseActivationNonEmptyString(
    value,
    "release.activation.sourceCommit",
  );
  if (commit === undefined) return undefined;
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u.test(commit)) {
    throw new Error(
      "release.activation.sourceCommit must be a lowercase 40- or 64-character hexadecimal commit",
    );
  }
  return commit;
}

export function releaseCommandEnv(
  envRecord: unknown,
): Readonly<Record<string, string>> | undefined {
  if (!isRecord(envRecord)) return undefined;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(envRecord)) {
    if (isReservedProviderEnvName(key)) {
      throw new Error(`release command env must not override reserved ${key}`);
    }
    if (RUNNER_SECRET_ENV_NAME_PATTERN.test(key)) {
      throw new Error(
        `release command env must not include secret-like ${key}`,
      );
    }
    if (typeof value === "string") {
      if (RUNNER_SECRET_VALUE_PATTERN.test(value)) {
        throw new Error(
          `release command env value for ${key} looks secret-like`,
        );
      }
      env[key] = value;
    }
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

function releaseCommandTimeoutSeconds(
  value: unknown,
  label: string,
): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed =
    typeof value === "number"
      ? value
      : typeof value === "string" && /^[1-9]\d*$/u.test(value.trim())
        ? Number(value.trim())
        : undefined;
  if (
    parsed === undefined ||
    !Number.isInteger(parsed) ||
    parsed < 1 ||
    parsed > 6 * 60 * 60
  ) {
    throw new Error(`${label} must be an integer between 1 and 21600`);
  }
  return parsed;
}

export function releaseCommandTimeoutMs(
  command: ReleaseCommandSpec,
): number | undefined {
  return command.timeoutSeconds ? command.timeoutSeconds * 1000 : undefined;
}

export function releaseCommandCwd(
  workspace: RunWorkspace,
  command: ReleaseCommandSpec,
): string {
  if (!command.workingDirectory) return workspace.sourceRoot;
  return join(workspace.sourceRoot, command.workingDirectory);
}

export function releaseBaseEnv(
  runId: string,
  release: ReleaseSpec,
): Record<string, string> {
  const outputs = release.outputs ?? {};
  const workspaceId = release.activation?.workspaceId;
  return {
    TAKOSUMI_RELEASE_RUN_ID: runId,
    ...(release.activation?.applyRunId
      ? { TAKOSUMI_APPLY_RUN_ID: release.activation.applyRunId }
      : {}),
    ...(workspaceId
      ? {
          TAKOSUMI_WORKSPACE_ID: workspaceId,
        }
      : {}),
    ...(release.activation?.capsuleId
      ? {
          TAKOSUMI_CAPSULE_ID: release.activation.capsuleId,
        }
      : {}),
    ...(release.activation?.stateVersionId
      ? {
          TAKOSUMI_STATE_VERSION_ID: release.activation.stateVersionId,
        }
      : {}),
    ...(release.activation?.sourceSnapshotId
      ? {
          TAKOSUMI_SOURCE_SNAPSHOT_ID: release.activation.sourceSnapshotId,
        }
      : {}),
    ...(release.activation?.sourceCommit
      ? { TAKOSUMI_SOURCE_COMMIT: release.activation.sourceCommit }
      : {}),
    TAKOSUMI_OUTPUTS_JSON: JSON.stringify(outputs),
    TAKOSUMI_PROVIDER_CONFIGS_JSON: providerConfigurationsJson(
      release.providerConfigurations,
    ),
    TAKOSUMI_RELEASE_CONTEXT_JSON: JSON.stringify({
      kind: "takosumi.release-context@v1",
      releaseRunId: runId,
      ...(release.activation?.applyRunId
        ? { applyRunId: release.activation.applyRunId }
        : {}),
      ...(workspaceId ? { workspaceId } : {}),
      ...(release.activation?.capsuleId
        ? {
            capsuleId: release.activation.capsuleId,
          }
        : {}),
      ...(release.activation?.stateVersionId
        ? { stateVersionId: release.activation.stateVersionId }
        : {}),
      outputs,
    }),
  };
}
