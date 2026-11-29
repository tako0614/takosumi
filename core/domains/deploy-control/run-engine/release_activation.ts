import type { JsonValue } from "takosumi-contract";
import type { OpenTofuOutputEnvelope } from "@takosumi/internal/deploy-control-api";
import type { InstallConfigLifecycleAction } from "takosumi-contract/install-configs";
import { containsSecretLikeString, isSecretKey } from "takosumi-contract/redaction";

export interface ReleaseActivationCommand {
  readonly kind?: "command";
  readonly id: string;
  readonly phase: "post_apply" | "pre_destroy";
  readonly command: readonly string[];
  readonly workingDirectory?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly executor?: "runner" | "operator";
  readonly timeoutSeconds?: number;
  readonly useProviderCredentials?: boolean;
}

export interface ReleaseActivationResourceMigration {
  readonly kind: "resource_migration";
  readonly id: string;
  readonly phase: "post_apply";
  readonly executor: "operator";
  readonly target: {
    readonly resourceAddress: string;
  };
  readonly bundle: {
    readonly format: "takosumi.resource-migrations/v1";
    readonly manifestPath: string;
    readonly digest: `sha256:${string}`;
  };
  readonly timeoutSeconds?: number;
}

export type ReleaseActivationAction =
  | ReleaseActivationCommand
  | ReleaseActivationResourceMigration;

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) return true;
  const type = typeof value;
  if (type === "string" || type === "boolean") return true;
  if (type === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (type !== "object") return false;
  return Object.values(value as Record<string, unknown>).every(isJsonValue);
}

export function releaseActivationOutputs(
  outputs: OpenTofuOutputEnvelope | undefined,
): Readonly<Record<string, JsonValue>> {
  if (!outputs) return {};
  const safeOutputs: Record<string, JsonValue> = {};
  for (const [name, output] of Object.entries(outputs)) {
    if (output.sensitive === true) continue;
    if (isReleaseActivationOutputSafe(name, output.value)) {
      safeOutputs[name] = output.value;
    }
  }
  return safeOutputs;
}

export function jsonRecordFromPublicOutputs(
  outputs: Readonly<Record<string, unknown>>,
): Readonly<Record<string, JsonValue>> {
  const out: Record<string, JsonValue> = {};
  for (const [name, value] of Object.entries(outputs)) {
    if (isJsonValue(value) && isReleaseActivationOutputSafe(name, value)) {
      out[name] = value;
    }
  }
  return out;
}

export function releaseActivationCommands(
  actions: readonly InstallConfigLifecycleAction[] | undefined,
  phase: ReleaseActivationCommand["phase"],
): readonly ReleaseActivationAction[] {
  return (actions ?? [])
    .filter((action) => action.phase === phase)
    .slice(0, 20)
    .map((action): ReleaseActivationAction => {
      if (action.kind === "resource_migration") {
        return {
          kind: "resource_migration",
          id: action.id,
          phase: action.phase,
          executor: action.executor,
          target: {
            resourceAddress: action.target.resourceAddress,
          },
          bundle: { ...action.bundle },
          ...(action.timeoutSeconds
            ? { timeoutSeconds: action.timeoutSeconds }
            : {}),
        };
      }
      return {
        kind: "command",
        id: action.id,
        phase: action.phase,
        command: [...action.command],
        executor: action.executor,
        ...(action.workingDirectory
          ? { workingDirectory: action.workingDirectory }
          : {}),
        ...(action.env ? { env: { ...action.env } } : {}),
        ...(action.timeoutSeconds
          ? { timeoutSeconds: action.timeoutSeconds }
          : {}),
        ...(action.useProviderCredentials === true
          ? { useProviderCredentials: true }
          : {}),
      };
    });
}

function isReleaseActivationOutputSafe(
  name: string,
  value: JsonValue,
): boolean {
  if (isSecretKey(name) || containsSecretLikeString(name)) return false;
  return !releaseActivationValueLooksSecret(value);
}

function releaseActivationValueLooksSecret(value: JsonValue): boolean {
  const stack: JsonValue[] = [value];
  let inspected = 0;
  while (stack.length > 0) {
    const current = stack.pop()!;
    inspected += 1;
    if (inspected > 1_000) return true;
    if (typeof current === "string") {
      if (containsSecretLikeString(current)) return true;
      continue;
    }
    if (current === null || typeof current !== "object") continue;
    if (Array.isArray(current)) {
      for (const item of current) stack.push(item);
      continue;
    }
    for (const [key, nested] of Object.entries(current)) {
      if (isSecretKey(key) || containsSecretLikeString(key)) {
        return true;
      }
      stack.push(nested);
    }
  }
  return false;
}
