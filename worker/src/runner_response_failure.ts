import {
  OpenTofuRunnerExecutionError,
  OpenTofuRunnerInfrastructureError,
  SOURCE_REF_NOT_FOUND_REASON,
} from "../../core/domains/deploy-control/mod.ts";
import { redactString } from "takosumi-contract/redaction";
import type { OpenTofuRunAction } from "./bindings.ts";
import {
  RUN_DEADLINE_EXCEEDED_REASON,
  RUNNER_MUTATION_INDETERMINATE_CODE,
  RUNNER_MUTATION_NOT_DISPATCHED_CODE,
  RUNNER_RUN_DEADLINE_EXCEEDED_CODE,
} from "./runner_protocol.ts";

const RUNNER_CAPACITY_EXCEEDED_PATTERN =
  /maximum number of running container instances exceeded/i;
const RUNNER_SUBSTRATE_RESET_PATTERN =
  /durable object reset because its code was updated/i;
const RUNNER_ARTIFACT_RELAY_AMBIGUOUS_CODE = "runner_artifact_relay_ambiguous";
const RUNNER_REJECTED_CODE = "runner_rejected";
const RUNNER_RELEASE_COMMAND_FAILED_CODE = "release_command_failed";
const RUNNER_PLAN_EXECUTION_FAILURE_CODES = new Set([
  "provider_source_invalid",
  "provider_package_unavailable",
  "provider_platform_binary_unavailable",
  "provider_protocol_mismatch",
  "provider_policy_denied",
  "runner_capability_missing",
  "provider_checksum_mismatch",
  "opentofu_init_failed",
  "source_build_failed",
  "opentofu_plan_failed",
]);
const RUNNER_TRANSPORT_FAILED_CODE = "runner_transport_failed";
const MAX_RUNNER_EXECUTION_DETAIL_CHARS = 4_096;
const UNSAFE_PROVIDER_FAILURE_DETAIL_LINE =
  /(?:\b(?:authorization|bearer|cookie|token|password|passwd|secret|credential|api[_-]?key|body)\b|\/work\/)/iu;

export type ContainerRunnerAction = OpenTofuRunAction | "release" | "stable_semver_tag" | "compatibility_check_mirror_only";

type RunnerResponseFailure =
  | {
      readonly kind: "typed";
      readonly error: OpenTofuRunnerExecutionError | OpenTofuRunnerInfrastructureError;
    }
  | RunnerFailureEnvelope;

/** Classify a received failure before the adapter decides on transport retry. */
export function classifyRunnerResponseFailure(
  payload: Record<string, unknown>,
  redactedText: string,
  status: number,
  action: ContainerRunnerAction,
): RunnerResponseFailure {
  const fallback = runnerFailureEnvelope(payload, redactedText, status, action);
  const executionError = runnerExecutionErrorFromPayload(payload, action);
  if (executionError) return { kind: "typed", error: executionError };
  const infrastructureError = runnerInfrastructureErrorFromPayload(payload);
  return infrastructureError
    ? { kind: "typed", error: infrastructureError }
    : fallback;
}

export function isRunnerCapacityExceededError(error: unknown): boolean {
  return (
    (error instanceof OpenTofuRunnerInfrastructureError &&
      error.reason === "capacity_exhausted") ||
    (error instanceof Error && isRunnerCapacityExceededMessage(error.message))
  );
}

function isRunnerCapacityExceededMessage(message: string): boolean {
  return RUNNER_CAPACITY_EXCEEDED_PATTERN.test(message);
}

export function runnerErrorFromUnknown(error: unknown): Error {
  if (error instanceof OpenTofuRunnerExecutionError) {
    const reason = finiteRunnerReason(error.reason, RUNNER_REJECTED_CODE);
    return new OpenTofuRunnerExecutionError(runnerFailureMessage(reason), {
      reason,
      ...(error.detail ? { detail: error.detail } : {}),
      originalError: error,
    });
  }
  if (error instanceof OpenTofuRunnerInfrastructureError) {
    const reason = finiteRunnerReason(
      error.reason,
      RUNNER_TRANSPORT_FAILED_CODE,
    );
    return new OpenTofuRunnerInfrastructureError(runnerFailureMessage(reason), {
      reason,
      originalError: error,
    });
  }
  if (error instanceof Error) {
    const reason = RUNNER_CAPACITY_EXCEEDED_PATTERN.test(error.message)
      ? "capacity_exhausted"
      : RUNNER_SUBSTRATE_RESET_PATTERN.test(error.message)
        ? "substrate_reset"
        : RUNNER_TRANSPORT_FAILED_CODE;
    return new OpenTofuRunnerInfrastructureError(runnerFailureMessage(reason), {
      reason,
      originalError: error,
    });
  }
  return new OpenTofuRunnerInfrastructureError(
    runnerFailureMessage(RUNNER_TRANSPORT_FAILED_CODE),
    { reason: RUNNER_TRANSPORT_FAILED_CODE },
  );
}

type RunnerFailureEnvelope = Readonly<{
  readonly kind: "fallback";
  readonly code:
    | typeof RUNNER_REJECTED_CODE
    | typeof RUNNER_TRANSPORT_FAILED_CODE
    | "capacity_exhausted"
    | "substrate_reset";
  readonly status: number;
  readonly phase: ContainerRunnerAction;
}>;

function runnerFailureEnvelope(
  payload: Record<string, unknown>,
  redactedText: string,
  status: number,
  phase: ContainerRunnerAction,
): RunnerFailureEnvelope {
  const errorCode = stringFromRecord(payload, "errorCode");
  const code =
    errorCode === "runner_artifact_relay_ambiguous"
      ? "runner_rejected"
      : RUNNER_CAPACITY_EXCEEDED_PATTERN.test(redactedText) ||
          RUNNER_CAPACITY_EXCEEDED_PATTERN.test(
            stringFromRecord(payload, "error") ?? "",
          )
        ? "capacity_exhausted"
        : RUNNER_SUBSTRATE_RESET_PATTERN.test(redactedText)
          ? "substrate_reset"
          : RUNNER_REJECTED_CODE;
  return { kind: "fallback", code, status, phase };
}

export function runnerErrorFromFailureEnvelope(
  failure: RunnerFailureEnvelope,
): OpenTofuRunnerInfrastructureError {
  return new OpenTofuRunnerInfrastructureError(
    runnerFailureMessage(failure.code),
    { reason: failure.code },
  );
}

function runnerFailureMessage(reason: string): string {
  return `runner request failed (${reason})`;
}

function finiteRunnerReason(
  reason: string | undefined,
  fallback: string,
): string {
  return reason && /^[a-z][a-z0-9_]{0,63}$/u.test(reason) ? reason : fallback;
}

function runnerInfrastructureErrorFromPayload(
  payload: Record<string, unknown>,
): OpenTofuRunnerInfrastructureError | undefined {
  const errorCode = stringFromRecord(payload, "errorCode");
  if (
    payload.retryable === true &&
    errorCode === RUNNER_ARTIFACT_RELAY_AMBIGUOUS_CODE
  ) {
    return new OpenTofuRunnerInfrastructureError(
      runnerFailureMessage(errorCode),
      {
        reason: errorCode,
      },
    );
  }
  // The runner object refused to dispatch because the caller's invocation
  // deadline left too little time. Nothing reached the container, so this is
  // a safe redelivery under a fresh deadline, never a Run failure.
  if (
    payload.retryable === true &&
    errorCode === RUNNER_RUN_DEADLINE_EXCEEDED_CODE
  ) {
    return new OpenTofuRunnerInfrastructureError(
      runnerFailureMessage(RUN_DEADLINE_EXCEEDED_REASON),
      { reason: RUN_DEADLINE_EXCEEDED_REASON },
    );
  }
  return undefined;
}

function runnerExecutionErrorFromPayload(
  payload: Record<string, unknown>,
  action: ContainerRunnerAction,
): OpenTofuRunnerExecutionError | undefined {
  const errorCode = stringFromRecord(payload, "errorCode");
  if (action === "plan" && errorCode === "opentofu_resource_precondition_failed") {
    const reason = payload.runDeadlineExceeded === true
      ? RUN_DEADLINE_EXCEEDED_REASON
      : errorCode;
    return new OpenTofuRunnerExecutionError(runnerFailureMessage(reason), { reason });
  }
  if (action === "plan" && errorCode === "required_output_not_declared") {
    return new OpenTofuRunnerExecutionError(runnerFailureMessage(errorCode), {
      reason: errorCode,
      detail: "A required output is not declared. Update the output mapping or select a compatible revision.",
    });
  }
  if (
    action === "source_sync" &&
    errorCode === SOURCE_REF_NOT_FOUND_REASON
  ) {
    // Source ref diagnostics are runner-owned and may contain command output
    // or credential material. Preserve only the fixed machine reason across
    // the adapter boundary; Core's structuredErrorReason reads this reason and
    // the public SourceSyncRun stores the code without the raw detail.
    return new OpenTofuRunnerExecutionError(
      runnerFailureMessage(SOURCE_REF_NOT_FOUND_REASON),
      { reason: SOURCE_REF_NOT_FOUND_REASON },
    );
  }
  if (
    action === "release" &&
    errorCode === RUNNER_RELEASE_COMMAND_FAILED_CODE &&
    isTerminalReleaseCommandFailurePayload(payload)
  ) {
    const detail = runnerExecutionDetailFromPayload(payload);
    return new OpenTofuRunnerExecutionError(runnerFailureMessage(errorCode), {
      reason: errorCode,
      ...(detail ? { detail } : {}),
    });
  }
  if (errorCode && RUNNER_PLAN_EXECUTION_FAILURE_CODES.has(errorCode)) {
    const detail = runnerExecutionDetailFromPayload(payload);
    const runDeadlineExceeded = payload.runDeadlineExceeded === true;
    // A Plan stopped by the run deadline reports one fixed reason. An Apply or
    // Destroy keeps the runner's own class, because Core decides from it
    // whether provider execution could have begun (an init or build stopped
    // by the deadline is still pre-provider); the deadline rides alongside.
    const reason =
      runDeadlineExceeded && action === "plan"
        ? RUN_DEADLINE_EXCEEDED_REASON
        : errorCode;
    return new OpenTofuRunnerExecutionError(runnerFailureMessage(reason), {
      reason,
      ...(detail ? { detail } : {}),
      ...(runDeadlineExceeded && action !== "plan"
        ? { runDeadlineExceeded: true }
        : {}),
    });
  }
  if (
    payload.retryable === false &&
    errorCode === RUNNER_MUTATION_INDETERMINATE_CODE
  ) {
    return new OpenTofuRunnerExecutionError(
      runnerFailureMessage(RUNNER_MUTATION_INDETERMINATE_CODE),
      {
        reason: RUNNER_MUTATION_INDETERMINATE_CODE,
      },
    );
  }
  // The runner Durable Object emits this only after durably fencing a
  // `preparing` mutation authority as `not_dispatched`, before the container
  // saw the request. Preserve it as the fixed reason so Core can prove no
  // provider mutation started; anything weaker stays on the
  // possibly-dispatched fallback.
  if (
    (action === "apply" || action === "destroy") &&
    payload.retryable === false &&
    payload.outcome === "not_dispatched" &&
    errorCode === RUNNER_MUTATION_NOT_DISPATCHED_CODE
  ) {
    const detail = notDispatchedFailureDetail(payload);
    return new OpenTofuRunnerExecutionError(
      runnerFailureMessage(RUNNER_MUTATION_NOT_DISPATCHED_CODE),
      { reason: RUNNER_MUTATION_NOT_DISPATCHED_CODE, ...(detail ? { detail } : {}) },
    );
  }
  return undefined;
}

/**
 * Rebuilds the value-free pre-dispatch evidence (finite reason and, for an
 * artifact limit, its kind and byte counts) from fixed fields only, so an
 * operator can see why without any runner-provided prose crossing over.
 */
function notDispatchedFailureDetail(
  payload: Record<string, unknown>,
): string | undefined {
  const reason = stringFromRecord(payload, "reason");
  const finiteReason =
    reason && /^[a-z][a-z0-9_]{0,63}$/u.test(reason) ? reason : undefined;
  const artifact = stringFromRecord(payload, "artifact");
  const { maxBytes, observedBytes } = payload;
  const sizeLimit =
    artifact &&
    /^[a-z][a-z0-9_]{0,63}$/u.test(artifact) &&
    Number.isSafeInteger(maxBytes) &&
    (maxBytes as number) >= 0 &&
    Number.isSafeInteger(observedBytes) &&
    (observedBytes as number) >= 0
      ? `${artifact} artifact exceeds ${maxBytes as number} byte limit (observed at least ${observedBytes as number} bytes)`
      : undefined;
  const parts = [
    ...(finiteReason ? [`pre-dispatch failure: ${finiteReason}`] : []),
    ...(sizeLimit ? [sizeLimit] : []),
  ];
  return parts.length > 0 ? parts.join("; ") : undefined;
}

function isTerminalReleaseCommandFailurePayload(
  payload: Record<string, unknown>,
): boolean {
  const failedCommandId = stringFromRecord(payload, "failedCommandId");
  return (
    stringFromRecord(payload, "status") === "failed" &&
    stringFromRecord(payload, "phase") === "release" &&
    typeof payload.exitCode === "number" &&
    Number.isSafeInteger(payload.exitCode) &&
    payload.exitCode !== 0 &&
    failedCommandId !== undefined
  );
}

function runnerExecutionDetailFromPayload(
  payload: Record<string, unknown>,
): string | undefined {
  const detail = runnerExecutionRawDetailFromPayload(payload);
  if (!detail) return undefined;
  return boundedDiagnosticText(
    redactRunnerDiagnosticText(detail),
    MAX_RUNNER_EXECUTION_DETAIL_CHARS,
  );
}

function runnerExecutionRawDetailFromPayload(
  payload: Record<string, unknown>,
): string | undefined {
  const detail = [
    stringFromRecord(payload, "detail"),
    stringFromRecord(payload, "stderr"),
    stringFromRecord(payload, "stdout"),
  ]
    .filter((value): value is string => Boolean(value))
    .join("\n")
    .trim();
  return detail || undefined;
}

export function providerExecutionDetailFromPayload(
  payload: Record<string, unknown>,
): string | undefined {
  const detail = runnerExecutionRawDetailFromPayload(payload);
  if (!detail) return undefined;
  const safeLines = detail
    .split(/\r?\n/u)
    .filter((line) => !UNSAFE_PROVIDER_FAILURE_DETAIL_LINE.test(line))
    .join("\n")
    .trim();
  if (!safeLines) return undefined;
  return boundedDiagnosticText(
    redactRunnerDiagnosticText(safeLines),
    MAX_RUNNER_EXECUTION_DETAIL_CHARS,
  );
}

function boundedDiagnosticText(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const omission = "\n... diagnostics omitted ...\n";
  if (maxLength <= omission.length) return text.slice(0, maxLength);
  const retainedLength = maxLength - omission.length;
  const headLength = Math.ceil(retainedLength / 2);
  const tailLength = retainedLength - headLength;
  return `${text.slice(0, headLength)}${omission}${text.slice(-tailLength)}`;
}

export function redactRunnerDiagnosticText(text: string): string {
  return redactString(text, { redactedValue: "[redacted]" });
}

export function stringFromRecord(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
