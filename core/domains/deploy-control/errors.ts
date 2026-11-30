/**
 * Shared error primitive for the deploy-control domain.
 *
 * `OpenTofuControllerError` is thrown by the controller, validation, policy,
 * and projection concerns alike, so it lives in its own module to avoid a
 * cyclic dependency between those sibling files and `mod.ts`.
 */

import type { DeployControlErrorCode } from "@takosumi/internal/deploy-control-api";
import { ConnectionVaultError } from "../../adapters/vault/errors.ts";

// Re-exported from the shared guard home so deploy-control consumers can keep
// importing `isRecord` from this module while there is a single canonical
// (non-array) definition for the whole service.
export { isRecord } from "../../shared/mod.ts";

export type OpenTofuControllerErrorCode = DeployControlErrorCode;

/**
 * Stable semantic reasons carried in `OpenTofuControllerError.details.reason`.
 *
 * The HTTP-shaped controller error code deliberately stays coarse. Run
 * diagnostics and clients use these provider-neutral reasons for behavior and
 * keep `Error.message` as redacted display prose only.
 */
export const PROVIDER_CONNECTION_NOT_READY_REASON =
  "provider_connection_not_ready";
export const PROVIDER_CONNECTION_SETUP_REQUIRED_REASON =
  "provider_connection_setup_required";
export const PROVIDER_CONNECTION_CHANGED_REASON = "provider_connection_changed";
export const CREDENTIAL_SERVICE_UNAVAILABLE_REASON =
  "credential_service_unavailable";
export const CREDENTIAL_MINT_FAILED_REASON = "credential_mint_failed";
export const CREDENTIAL_POLICY_FAILED_REASON = "credential_policy_failed";
export const RENEWABLE_PROVIDER_VERSION_UNPROVEN_REASON =
  "renewable_provider_version_unproven";

/**
 * Run-scoped sensitive provider input failures. Every one is fail-closed: the
 * Run stops rather than delivering, omitting, or guessing a value set.
 */
export const RUNTIME_INPUTS_AMBIGUOUS_PROVIDER_INSTANCE_REASON =
  "runtime_inputs_ambiguous_provider_instance";
export const RUNTIME_INPUTS_PROFILE_MISSING_REASON =
  "runtime_inputs_profile_missing";
export const RUNTIME_INPUTS_REQUIRE_GENERATED_ROOT_REASON =
  "runtime_inputs_require_generated_root";
export const RUNTIME_INPUT_MATERIALIZER_UNAVAILABLE_REASON =
  "runtime_input_materializer_unavailable";
export const RUNTIME_INPUTS_NONCE_CHANGED_REASON =
  "runtime_inputs_nonce_changed";
export const RUNTIME_INPUTS_NAME_SET_CHANGED_REASON =
  "runtime_inputs_name_set_changed";
export const RUNTIME_INPUTS_LIMIT_EXCEEDED_REASON =
  "runtime_inputs_limit_exceeded";
/**
 * The Capsule material behind the profile cannot be read or re-sealed. It is a
 * precondition on Capsule state, never an internal fault.
 */
export const RUNTIME_INPUTS_MATERIAL_UNUSABLE_REASON =
  "runtime_inputs_material_unusable";
/**
 * The Capsule's profile moved and its previous sealed generation cannot be
 * opened or parsed, so its generated-secret values cannot be carried forward.
 * Plan and Apply refuse rather than mint replacements, which would silently
 * rotate keys the workload already uses; destroy is unaffected. Recovery is an
 * operator decision: restore the key or row that sealed it, or retire the row
 * and accept fresh values.
 */
export const RUNTIME_INPUTS_PREVIOUS_GENERATION_UNREADABLE_REASON =
  "runtime_inputs_previous_generation_unreadable";
/**
 * The declaring provider instance is not pinned to a version that proves the
 * provider accepts the two arguments, so the wiring stays inert. This is a
 * plan warning, not a failure: a Capsule that needs no run-scoped sensitive
 * inputs must still plan.
 */
export const RUNTIME_INPUTS_PROVIDER_VERSION_UNPROVEN_REASON =
  "runtime_inputs_provider_version_unproven";
/**
 * An Apply whose reviewed plan pinned a run-scoped sensitive input descriptor
 * that the live resolution no longer produces.
 */
/**
 * An Apply whose reviewed plan pinned a run-scoped sensitive input descriptor
 * that the live provider resolution no longer produces. The reviewed root
 * declares a defaultless ephemeral variable, so delivering nothing would fail
 * unattributably inside OpenTofu instead.
 */
export const RUNTIME_INPUTS_WIRING_MISSING_REASON =
  "runtime_inputs_wiring_missing";
/**
 * The reviewed generated-root variable and the live provider instance's
 * variable disagree. Distinct from a rotated nonce: the material may be
 * untouched while the wiring moved.
 */
export const RUNTIME_INPUTS_VARIABLE_CHANGED_REASON =
  "runtime_inputs_variable_changed";

const STRUCTURED_ERROR_REASON_RE = /^[A-Za-z][A-Za-z0-9._:-]{0,127}$/u;

export class OpenTofuControllerError extends Error {
  readonly code: OpenTofuControllerErrorCode;
  readonly details: unknown;

  constructor(
    code: OpenTofuControllerErrorCode,
    message: string,
    details?: unknown,
  ) {
    super(message);
    this.name = "OpenTofuControllerError";
    this.code = code;
    this.details = details;
  }
}

const WORKSPACE_MANAGEMENT_ADMISSION_CONFLICT_REASON =
  "workspace_management_admission_conflict";
const WORKSPACE_MANAGEMENT_ADMISSION_CONFLICT_MESSAGE =
  "Workspace is not accepting this management operation.";

/** Controller-level refusal shared by Run and Project admission. */
export function workspaceManagementAdmissionConflictError(): OpenTofuControllerError {
  return new OpenTofuControllerError(
    "failed_precondition",
    WORKSPACE_MANAGEMENT_ADMISSION_CONFLICT_MESSAGE,
    { reason: WORKSPACE_MANAGEMENT_ADMISSION_CONFLICT_REASON },
  );
}

/** Only the exact controller refusal permits a read-only retry or empty list. */
export function isWorkspaceManagementAdmissionConflict(error: unknown): boolean {
  if (!(error instanceof OpenTofuControllerError)) return false;
  const details = error.details;
  return (
    error.code === "failed_precondition" &&
    typeof details === "object" &&
    details !== null &&
    !Array.isArray(details) &&
    (details as { readonly reason?: unknown }).reason ===
      WORKSPACE_MANAGEMENT_ADMISSION_CONFLICT_REASON
  );
}

/**
 * A non-retryable runner failure with an adapter-supplied machine reason.
 * Runner transports translate their own response protocol into this boundary;
 * Core never recovers a reason by parsing stderr or an exception message.
 */
export class OpenTofuRunnerExecutionError extends Error {
  readonly reason?: string;
  readonly detail?: string;
  readonly originalError?: unknown;
  /**
   * The dispatching host's run deadline stopped the runner command that
   * failed. Supplemental only: `reason` keeps the runner's own failure class
   * (for example a pre-provider `opentofu_init_failed`), because a deadline
   * can stop a command before or after provider execution.
   */
  readonly runDeadlineExceeded?: boolean;

  constructor(
    message: string,
    options: {
      readonly reason?: string;
      readonly detail?: string;
      readonly originalError?: unknown;
      readonly runDeadlineExceeded?: boolean;
    } = {},
  ) {
    super(message);
    this.name = "OpenTofuRunnerExecutionError";
    this.reason = options.reason;
    this.detail = options.detail;
    this.originalError = options.originalError;
    if (options.runDeadlineExceeded === true) this.runDeadlineExceeded = true;
  }
}

/** Stable reason used when a Run must wait for an immutable SourceSnapshot. */
export const SOURCE_SYNC_REQUIRED_REASON = "source_sync_required";

/** Stable reason used when Source Sync cannot resolve the requested Git ref. */
export const SOURCE_REF_NOT_FOUND_REASON = "source_ref_not_found";

export function sourceSyncRequiredError(
  message: string,
): OpenTofuControllerError {
  return new OpenTofuControllerError("failed_precondition", message, {
    reason: SOURCE_SYNC_REQUIRED_REASON,
  });
}

/**
 * A runner adapter can use this error to tell the control plane that a dispatch
 * failed because the execution substrate was temporarily unavailable. Core
 * deliberately does not inspect provider/runtime error messages: translating a
 * substrate-specific failure into this open error contract belongs to the
 * adapter that owns that substrate.
 */
export class OpenTofuRunnerInfrastructureError extends Error {
  readonly retryable = true;
  readonly reason?: string;
  readonly originalError?: unknown;

  constructor(
    message: string,
    options: {
      readonly reason?: string;
      readonly originalError?: unknown;
    } = {},
  ) {
    super(message);
    this.name = "OpenTofuRunnerInfrastructureError";
    this.reason = options.reason;
    this.originalError = options.originalError;
  }
}

export const RUNNER_INFRASTRUCTURE_REQUEUED_REASON =
  "runner_infrastructure_requeued";

/**
 * Reads the open machine-reason contract shared by controller and runner
 * errors. Human-readable messages are intentionally never inspected here.
 */
export function structuredErrorReason(error: unknown): string | undefined {
  const details =
    error instanceof OpenTofuControllerError
      ? error.details
      : isErrorRecord(error)
        ? error.details
        : undefined;
  const detailReason = isErrorRecord(details) ? details.reason : undefined;
  if (isStructuredErrorReason(detailReason)) return detailReason;

  if (
    error instanceof OpenTofuRunnerExecutionError ||
    error instanceof OpenTofuRunnerInfrastructureError
  ) {
    return isStructuredErrorReason(error.reason) ? error.reason : undefined;
  }
  return undefined;
}

/** Stable Run error code with an explicit phase-specific fallback. */
export function runErrorCode(error: unknown, fallback: string): string {
  return structuredErrorReason(error) ?? fallback;
}

function isStructuredErrorReason(value: unknown): value is string {
  return typeof value === "string" && STRUCTURED_ERROR_REASON_RE.test(value);
}

function isErrorRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** True only for the controller's structured requeue signal. */
export function isRunnerInfrastructureRequeueError(
  error: unknown,
): error is OpenTofuControllerError {
  if (!(error instanceof OpenTofuControllerError)) return false;
  const details = error.details;
  return (
    typeof details === "object" &&
    details !== null &&
    !Array.isArray(details) &&
    (details as { readonly reason?: unknown }).reason ===
      RUNNER_INFRASTRUCTURE_REQUEUED_REASON
  );
}

export function requireNonEmptyString(
  value: unknown,
  field: string,
): asserts value is string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field} must be a non-empty string`,
    );
  }
}

// Translate a Vault error into the controller error vocabulary. Missing env
// groups (no values) are appended to the message so callers can fix their
// registration without the Vault ever exposing secret material.
export function mapVaultError(error: unknown): unknown {
  if (!(error instanceof ConnectionVaultError)) return error;
  const groups = error.missingEnvGroups;
  const suffix =
    groups && groups.length > 0
      ? `: provide one of [${groups.map((group) => group.join("+")).join(", ")}]`
      : "";
  const details = {
    ...(error.reason ? { reason: error.reason } : {}),
    ...(groups && groups.length > 0 ? { missingEnvGroups: groups } : {}),
  };
  return new OpenTofuControllerError(
    error.code,
    `${error.message}${suffix}`,
    Object.keys(details).length > 0 ? details : undefined,
  );
}
