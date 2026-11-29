/**
 * Request / source validation and identity checks for the deploy-control domain.
 *
 * These pure guards validate PlanRun/ApplyRun request shape, OpenTofu module
 * source identity, the planned-Capsule generation guard, and derive
 * normalized variables/providers. They throw `OpenTofuControllerError` on
 * invalid input; no controller or store state.
 */

import type { JsonValue } from "takosumi-contract";
import type {
  ApplyExpectedGuard,
  Capsule,
  CreateApplyRunRequest,
  OpenTofuOperation,
  PlanRun,
} from "@takosumi/internal/deploy-control-api";
import type { InstallContextVariableMapping } from "takosumi-contract/install-configs";
import { stableJsonDigest } from "../../adapters/source/digest.ts";
import {
  isRecord,
  OpenTofuControllerError,
  requireNonEmptyString,
} from "./errors.ts";
import {
  assertHostNotBlocked,
  BlockedHostError,
} from "takosumi-contract/reference/host-blocklist";

/**
 * Apply-time guard that the planned Capsule still matches the PlanRun: it
 * has not moved to another Workspace and its current StateVersion has not advanced
 * since the plan was created.
 *
 * The Workspace-owned Capsule no longer carries `runnerProfileId` or a
 * `source` identity (those are resolved through the InstallConfig / Source),
 * so only the lifecycle status, Workspace binding, and current-StateVersion
 * cursor are checked here. A destroyed Capsule is terminal: a PlanRun queued
 * before abandon must not reach the runner after the Capsule is destroyed.
 * `Capsule.currentStateVersionId` is optional (`string | undefined`) while
 * `PlanRun.capsuleCurrentStateVersionId` stays `string | null` internally;
 * both null and undefined mean "no current StateVersion", so they are normalized
 * before comparison.
 */
export function validatePlannedCapsuleCurrent(input: {
  readonly planRun: PlanRun;
  readonly capsule: Capsule;
}): void {
  if (input.capsule.status === "destroyed") {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `capsule ${input.capsule.id} is destroyed`,
    );
  }
  if (input.capsule.workspaceId !== input.planRun.workspaceId) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "capsule no longer belongs to the planned workspace",
    );
  }
  const actualCurrentStateVersionId =
    input.capsule.currentStateVersionId ?? null;
  const expectedCurrentStateVersionId =
    input.planRun.capsuleCurrentStateVersionId ?? null;
  if (actualCurrentStateVersionId !== expectedCurrentStateVersionId) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `capsule ${input.capsule.id} current StateVersion changed since PlanRun ${input.planRun.id}`,
      { reason: "state_version_mismatch" },
    );
  }
}

/**
 * State generation guard. A PlanRun records the target's `baseStateGeneration`
 * at creation; if the target Capsule's generation has advanced since (a
 * successful apply/destroy ran in between), this plan is stale and must not
 * apply over the newer state. `create` plans (no planned Capsule) are
 * exempt — they have no prior generation to race.
 */
export function assertStateGenerationMatches(
  planRun: PlanRun,
  plannedCapsule: Capsule | undefined,
): void {
  if (!plannedCapsule) return;
  const base = planRun.baseStateGeneration ?? 0;
  const current = plannedCapsule.currentStateGeneration;
  if (current !== base) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `state_generation_mismatch: plan run ${planRun.id} was created against ` +
        `state generation ${base} but Capsule ${plannedCapsule.id} ` +
        `is now at generation ${current}`,
      { reason: "state_generation_mismatch" },
    );
  }
}

export async function checkApplyExpected(
  expected: CreateApplyRunRequest["expected"],
  planRun: PlanRun,
): Promise<void> {
  if (!expected) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "apply requires expected guard from the reviewed PlanRun",
    );
  }
  const reviewed = applyExpectedGuardFromPlanRun(planRun);
  // Structural compare: the request guard must reproduce the reviewed guard
  // exactly. Both sides are projected onto the same fixed guard key set (absent
  // optional keys normalized to `undefined`) before digesting, so this is
  // equivalent to the prior per-field equality over every known guard field —
  // including the directions where one side omits an optional field.
  const [reviewedHash, expectedHash] = await Promise.all([
    stableJsonDigest(projectApplyExpectedGuard(reviewed)),
    stableJsonDigest(projectApplyExpectedGuard(expected)),
  ]);
  if (reviewedHash !== expectedHash) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "expected guard does not match the reviewed PlanRun",
    );
  }
}

// Canonical key order for the ApplyExpectedGuard structural compare. Listing the
// fixed field set (instead of an object's provider envs) keeps the digest comparison
// equivalent to the prior per-field equality: every known guard field is
// compared in both directions, and absent optional fields read as `undefined`.
const APPLY_EXPECTED_GUARD_KEYS = [
  "planRunId",
  "capsuleId",
  "currentStateVersionId",
  "capsuleExecutionAuthorityEpoch",
  "runnerProfileId",
  "sourceDigest",
  "variablesDigest",
  "policyDecisionDigest",
  "planDigest",
  "planArtifactDigest",
  "sourceCommit",
  "providerLockDigest",
  "resolvedProviderBindingsDigest",
] as const satisfies readonly (keyof ApplyExpectedGuard)[];

function projectApplyExpectedGuard(
  guard: ApplyExpectedGuard,
): Record<string, JsonValue | null | undefined> {
  const projection: Record<string, JsonValue | null | undefined> = {};
  for (const key of APPLY_EXPECTED_GUARD_KEYS) {
    projection[key] = guard[key];
  }
  return projection;
}

export function applyExpectedGuardFromPlanRun(
  planRun: PlanRun,
): ApplyExpectedGuard {
  if (!planRun.planDigest) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "PlanRun has no planDigest; apply requires a completed OpenTofu plan",
    );
  }
  if (!planRun.planArtifact) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "PlanRun has no planArtifact; apply requires an immutable plan artifact",
    );
  }
  // TOCTOU pin: the Capsule's current StateVersion at plan time (state
  // cursor). Present (string
  // or null), never undefined, whenever the plan targets an existing Capsule.
  const capsuleId = planRun.capsuleId ?? planRun.capsuleId;
  if (capsuleId && planRun.capsuleCurrentStateVersionId === undefined) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "PlanRun has no capsule current StateVersion guard",
    );
  }
  return {
    planRunId: planRun.id,
    ...(capsuleId ? { capsuleId } : {}),
    ...(capsuleId
      ? { currentStateVersionId: planRun.capsuleCurrentStateVersionId ?? null }
      : {}),
    ...(planRun.capsuleExecutionAuthorityEpoch !== undefined
      ? {
          capsuleExecutionAuthorityEpoch:
            planRun.capsuleExecutionAuthorityEpoch,
        }
      : {}),
    runnerProfileId: planRun.runnerProfileId,
    sourceDigest: planRun.sourceDigest,
    variablesDigest: planRun.variablesDigest,
    policyDecisionDigest: planRun.policyDecisionDigest,
    planDigest: planRun.planDigest,
    planArtifactDigest: planRun.planArtifact.digest,
    ...(planRun.sourceCommit ? { sourceCommit: planRun.sourceCommit } : {}),
    ...(planRun.providerLockDigest
      ? { providerLockDigest: planRun.providerLockDigest }
      : {}),
    ...(planRun.resolvedProviderBindingsDigest
      ? {
          resolvedProviderBindingsDigest:
            planRun.resolvedProviderBindingsDigest,
        }
      : {}),
  };
}

/**
 * Admission/pre-dispatch guard for the two-stage uninstall grace state: an
 * `uninstalled` Capsule accepts only its teardown. Never call this after
 * provider execution; a commit must still record whatever the provider did.
 */
export function assertCapsuleAcceptsOperation(
  capsule: Capsule,
  operation: PlanRun["operation"] | "restore",
): void {
  if (capsule.status === "uninstalled" && operation !== "destroy") {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `capsule ${capsule.id} is uninstalled; only its teardown can run until the uninstall is cancelled`,
      { reason: "capsule_uninstalled" },
    );
  }
}

export function normalizeProviders(
  providers: readonly string[],
): readonly string[] {
  return providers.map((provider) => {
    requireNonEmptyString(provider, "requiredProviders[]");
    return provider;
  });
}

export function normalizeVariables(
  variables: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, JsonValue>> {
  if (variables === undefined) return {};
  if (!isRecord(variables) || Array.isArray(variables)) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "variables must be a JSON object",
    );
  }
  return normalizeVariablePathRecord(variables, "variables");
}

/** Materialize non-secret Workspace/Capsule identity into declared var paths. */
export function materializeInstallContextVariables(
  mapping: InstallContextVariableMapping | undefined,
  context: { readonly workspaceId: string; readonly capsuleId: string },
): Readonly<Record<string, JsonValue>> {
  if (mapping === undefined) return {};
  const flat: Record<string, JsonValue> = {};
  for (const [path, source] of Object.entries(mapping)) {
    if (source !== "workspace_id" && source !== "capsule_id") {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `installContextVariableMapping.${path} has unsupported source ${String(source)}`,
      );
    }
    flat[path] =
      source === "workspace_id" ? context.workspaceId : context.capsuleId;
  }
  return normalizeVariablePathRecord(flat, "installContextVariableMapping");
}

/**
 * Merge authenticated ledger identity into ordinary module variables.
 *
 * Context values are authoritative for their explicitly mapped leaves, while
 * every unrelated operator/user variable remains intact. This is deliberately
 * separate from `mergeJsonVariableDefaults`, whose projection semantics return
 * only keys requested by its second argument.
 */
export function mergeInstallContextVariables(
  variables: Readonly<Record<string, unknown>> | undefined,
  mapping: InstallContextVariableMapping | undefined,
  context: { readonly workspaceId: string; readonly capsuleId: string },
): Readonly<Record<string, JsonValue>> {
  const normalized = normalizeVariables(variables);
  const authoritative = materializeInstallContextVariables(mapping, context);
  return overrideJsonRecord(normalized, authoritative);
}

function overrideJsonRecord(
  base: Readonly<Record<string, JsonValue>>,
  authoritative: Readonly<Record<string, JsonValue>>,
): Readonly<Record<string, JsonValue>> {
  const out: Record<string, JsonValue> = {};
  for (const [key, value] of Object.entries(base)) {
    out[key] = cloneJsonValue(value);
  }
  for (const [key, value] of Object.entries(authoritative)) {
    const existing = out[key];
    out[key] =
      isJsonObject(existing) && isJsonObject(value)
        ? overrideJsonRecord(existing, value)
        : cloneJsonValue(value);
  }
  return out;
}

const VARIABLE_PATH_SEGMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const RESERVED_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function normalizeVariablePathRecord(
  variables: Readonly<Record<string, unknown>>,
  fieldName = "variables",
): Readonly<Record<string, JsonValue>> {
  const out: Record<string, JsonValue> = {};
  for (const [rawKey, value] of Object.entries(variables)) {
    if (!isJsonValue(value)) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `${fieldName}.${rawKey} must be a JSON value`,
      );
    }
    const path = normalizedVariablePath(rawKey, fieldName);
    writeVariablePath(out, path, value, fieldName);
  }
  return out;
}

function normalizedVariablePath(
  rawKey: string,
  fieldName: string,
): readonly string[] {
  const path = rawKey.split(".");
  if (
    path.length === 0 ||
    path.some((segment) => !isSafeVariablePathSegment(segment))
  ) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${fieldName}.${rawKey} must use dot-separated OpenTofu variable identifier segments`,
    );
  }
  return path;
}

function isSafeVariablePathSegment(segment: string): boolean {
  return (
    VARIABLE_PATH_SEGMENT_RE.test(segment) && !RESERVED_OBJECT_KEYS.has(segment)
  );
}

function writeVariablePath(
  target: Record<string, JsonValue>,
  path: readonly string[],
  value: JsonValue,
  fieldName: string,
): void {
  let cursor = target;
  for (let index = 0; index < path.length; index += 1) {
    const segment = path[index]!;
    const fieldPath = `${fieldName}.${path.slice(0, index + 1).join(".")}`;
    if (index === path.length - 1) {
      cursor[segment] = mergeVariableValue(cursor[segment], value, fieldPath);
      return;
    }
    const existing = cursor[segment];
    if (existing === undefined) {
      const next: Record<string, JsonValue> = {};
      cursor[segment] = next;
      cursor = next;
      continue;
    }
    if (!isJsonObject(existing)) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `${fieldPath} conflicts with another variable path`,
      );
    }
    cursor = existing as Record<string, JsonValue>;
  }
}

function mergeVariableValue(
  existing: JsonValue | undefined,
  incoming: JsonValue,
  fieldPath: string,
): JsonValue {
  if (existing === undefined) return cloneJsonValue(incoming);
  if (isJsonObject(existing) && isJsonObject(incoming)) {
    const merged: Record<string, JsonValue> = { ...existing };
    for (const [key, value] of Object.entries(incoming)) {
      merged[key] = mergeVariableValue(
        merged[key],
        value,
        `${fieldPath}.${key}`,
      );
    }
    return merged;
  }
  if (JSON.stringify(existing) === JSON.stringify(incoming)) {
    return cloneJsonValue(existing);
  }
  throw new OpenTofuControllerError(
    "invalid_argument",
    `${fieldPath} conflicts with another variable path`,
  );
}

function cloneJsonValue(value: JsonValue): JsonValue {
  if (Array.isArray(value)) return value.map(cloneJsonValue);
  if (isJsonObject(value)) {
    const out: Record<string, JsonValue> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = cloneJsonValue(item);
    }
    return out;
  }
  return value;
}

function isJsonValue(value: unknown): value is JsonValue {
  if (value === null) return true;
  const type = typeof value;
  if (type === "string" || type === "boolean") return true;
  if (type === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (type !== "object") return false;
  return Object.entries(value as Record<string, unknown>).every(
    ([key, nested]) => !RESERVED_OBJECT_KEYS.has(key) && isJsonValue(nested),
  );
}

function isJsonObject(
  value: JsonValue | undefined,
): value is Readonly<Record<string, JsonValue>> {
  return (
    value !== undefined &&
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value)
  );
}

export function validateOperation(operation: OpenTofuOperation): void {
  if (
    operation === "create" ||
    operation === "update" ||
    operation === "destroy"
  ) {
    return;
  }
  throw new OpenTofuControllerError(
    "invalid_argument",
    "operation must be create, update, or destroy",
  );
}

export function validateSource(source: unknown): void {
  if (!isRecord(source)) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "source must be a JSON object",
    );
  }
  if (source.kind !== "git") {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "source.kind must be git",
    );
  }
  requireNonEmptyString(source.url, "source.url");
  validateHttpsSourceUrl(source.url, "git source url");
  if (source.ref !== undefined) requireNonEmptyString(source.ref, "source.ref");
  if (source.commit !== undefined) {
    requireNonEmptyString(source.commit, "source.commit");
    if (!/^[0-9a-f]{40}$|^[0-9a-f]{64}$/i.test(source.commit)) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "source.commit must be a full git object id",
      );
    }
  }
  if (source.ref !== undefined)
    validateSafeGitSelector(source.ref, "source.ref");
  if (source.modulePath !== undefined) {
    requireNonEmptyString(source.modulePath, "source.modulePath");
    validateSafeModulePath(source.modulePath);
  }
}

function validateHttpsSourceUrl(url: string, label: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${label} must be a valid URL`,
    );
  }
  if (parsed.protocol !== "https:") {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${label} must use https://`,
    );
  }
  if (!parsed.hostname) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${label} must include a host`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${label} must not embed credentials`,
    );
  }
  try {
    assertHostNotBlocked(parsed.hostname, `${label} host`);
  } catch (error) {
    if (error instanceof BlockedHostError) {
      throw new OpenTofuControllerError("invalid_argument", error.message);
    }
    throw error;
  }
}

function validateSafeGitSelector(value: string, label: string): void {
  if (value.startsWith("-") || /[\r\n\0]/.test(value)) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${label} must not start with '-' or contain control characters`,
    );
  }
}

function validateSafeModulePath(modulePath: string): void {
  if (
    modulePath.startsWith("/") ||
    /^[A-Za-z]:[\\/]/.test(modulePath) ||
    modulePath.split(/[\\/]+/).some((part) => part === "..")
  ) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "source.modulePath must stay inside the source root",
    );
  }
}
