import type {
  CloudflareWorkerEnv,
  R2Bucket,
  R2Object,
  R2ObjectBody,
  R2PutOptions,
} from "../bindings.ts";
import { isLegacySourceArchiveRestoreRef } from "../legacy_source_archive_restore.ts";
import { artifactStorageUsageBucket } from "../artifact-storage-usage.ts";
import { capsuleArtifactRoot } from "../../../core/adapters/storage/artifact-references.ts";
import { storedCapsuleScope } from "../stored-object-owner-resolver.ts";
import { storedServiceCompositionFromEnv, type StoredBucketRole } from "../stored-service-usage.ts";
import { assertStoredReleaseRunLease, assertStoredRetiredSourceArchiveDeletions, assertStoredRunLease, assertStoredSourceArchiveCleanup, readStoredRunLeaseHeader, runnerStoredServiceBucket, STORED_RUN_LEASE_HEADER, type SourceArchiveCleanupAllocation, type StoredReleaseParent, type StoredRunLease } from "../stored-service-owner-context.ts";
import {
  maxStateArtifactCiphertextBytes,
  StateArtifactCrypto,
  type SealedArtifact,
} from "../state_crypto.ts";
import {
  parseRunDeadlineAt,
  RUN_DEADLINE_AT_HEADER,
  RUNNER_MUTATION_INDETERMINATE_CODE,
  RUNNER_MUTATION_NOT_DISPATCHED_CODE,
  RUNNER_RUN_BUDGET_MS_HEADER,
  RUNNER_RUN_DEADLINE_EXCEEDED_CODE,
  type RunnerMutationAction,
  type RunnerMutationIndeterminatePayload,
  type RunnerMutationNotDispatchedPayload,
} from "../runner_protocol.ts";
import {
  isRunCredentialToken,
  runCredentialTokenSecret,
  verifyRunCredentialTokenAuthority,
} from "../../../core/shared/run_credential_tokens.ts";
import { runnerMutationIdentity } from "../../../core/shared/runner_mutation_semantics.ts";
import {
  MAX_PRIVATE_RUN_FILE_DESCRIPTOR_BYTES,
  MAX_PRIVATE_RUN_FILE_DISPATCHES,
  MAX_PRIVATE_RUN_FILE_ROTATIONS,
  PRIVATE_RUN_FILE_REFRESH_SEQUENCE_HEADER,
  privateRunFileManifestDigest,
  type PrivateRunFileRefreshFile,
  type PrivateRunFileRefreshOwner,
} from "../../../core/shared/private_run_file_refresh.ts";
import { stableJsonDigest } from "../../../core/adapters/source/digest.ts";
import { executionEvidenceAuthoritiesEqual } from "../../../core/domains/deploy-control/runner_profiles.ts";
import {
  recoveryPlanForStateVersion,
  stateVersionIdForRecoveryRun,
} from "../../../core/domains/deploy-control/operator_state_recovery.ts";
import type { Capsule } from "takosumi-contract/capsules";
import type { StateVersion } from "takosumi-contract/state-versions";
import type { Run } from "takosumi-contract/runs";
import type { ApplyRun, PlanRun } from "@takosumi/internal/deploy-control-api";
import type { SourceSnapshot } from "takosumi-contract/sources";
import {
  ABSENT_OPENTOFU_STATE_METADATA,
  assertSavedPlanMatchesState,
  parseOpenTofuStateMetadata,
  type OpenTofuStateMetadata,
} from "../../../core/shared/open-tofu-state-metadata.ts";
import { isOpenTofuBuiltinProviderSource } from "takosumi-contract/provider-env-rules";
import { redactString } from "takosumi-contract/redaction";
import {
  assertRunExecutionEvidence,
  RUN_EXECUTION_EVIDENCE_CONTRACT,
  type RunExecutionAuthority,
  type RunExecutionEvidence,
} from "takosumi-contract/runs";

const DEFAULT_PLAN_ARTIFACT_BUCKET = "takos-artifacts";
const PLAN_ARTIFACT_CONTENT_TYPE = "application/vnd.opentofu.plan";
const PROVIDER_LOCKFILE_CONTENT_TYPE = "application/vnd.opentofu.lock.hcl";
const STATE_ARTIFACT_CONTENT_TYPE = "application/json";
const EXECUTION_EVIDENCE_CONTENT_TYPE = "application/json";
const SOURCE_ARCHIVE_CONTENT_TYPE = "application/zstd";
const DEFAULT_PLAN_JSON_ARTIFACT_MAX_BYTES = 2 * 1024 * 1024;
const DEFAULT_PROVIDER_LOCKFILE_ARTIFACT_MAX_BYTES = 1 * 1024 * 1024;
// At-rest content type for AES-GCM ciphertext blobs (state/plan .enc objects).
const ENCRYPTED_ARTIFACT_CONTENT_TYPE = "application/octet-stream";
const RUNNER_REQUEST_HEADER_ALLOWLIST = new Set(["content-type"]);
const R2_PUT_RETRY_ATTEMPTS = 8;
const R2_PUT_RETRY_BASE_MS = 500;
const R2_PUT_RETRY_MAX_MS = 10_000;
const BOUNDED_STREAM_INITIAL_BYTES = 64 * 1024;
const RUNNER_ARTIFACT_RELAY_FAILED_CODE = "runner_artifact_relay_failed";
const RUNNER_REJECTED_CODE = "runner_rejected";
const RUNNER_RELEASE_COMMAND_FAILED_CODE = "release_command_failed";
const RUNNER_PROVIDER_EXECUTION_FAILED_CODE = "provider_execution_failed";
const RUNNER_SOURCE_REF_NOT_FOUND_CODE = "source_ref_not_found";
const RUNNER_PROVIDER_FAILURE_CODES = new Set([
  "apply_failed",
  RUNNER_PROVIDER_EXECUTION_FAILED_CODE,
]);
// Keep this finite allowlist aligned with RunnerPhaseTimer.measure calls in
// runner/lib/plan_apply.ts and runner/lib/source_sync.ts. Failure payloads must
// not echo an untrusted phase label into durable/public diagnostics.
const RUNNER_PHASE_TIMING_PHASES = new Set([
  "provider_scan_policy",
  "provider_lockfile_restore",
  "source_build",
  "runner_plan_prepare",
  "runner_plan_finalize",
  "tofu_init",
  "tofu_plan",
  "tofu_state_reconcile",
  "tofu_plan_json",
  "tofu_apply",
  "tofu_output",
  "source_host_policy",
  "source_git_credentials",
  "source_ref_resolve",
  "source_clone",
  "source_repository_metadata",
  "source_repository_manifest",
  "source_subtree",
  "source_repository_modules",
  "source_snapshot_reuse",
  "source_archive",
  "source_archive_read",
  "source_archive_digest",
]);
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
const MAX_NORMALIZED_RUNNER_FAILURE_DETAIL_CHARS = 4_096;
const UNSAFE_PROVIDER_FAILURE_DETAIL_LINE =
  /(?:\b(?:authorization|bearer|cookie|token|password|passwd|secret|credential|api[_-]?key|body)\b|\/work\/)/iu;
type RunnerFailurePhase =
  | "plan"
  | "apply"
  | "destroy"
  | "restore"
  | "source_sync"
  | "backup"
  | "release"
  | "stable_semver_tag"
  | "compatibility_check";
const RUNNER_R2_LOG_REASON = Object.freeze({
  putRetryable: "r2_put_retryable",
  currentStateCacheWriteFailed: "current_state_cache_write_failed",
});
const RUNNER_R2_LOG_ARTIFACT = Object.freeze({
  sourceArchive: "source_archive",
  stateObject: "state_object",
  rawOutputs: "raw_outputs",
  restoredStateObject: "restored_state_object",
  planArtifact: "plan_artifact",
  providerLockfileArtifact: "provider_lockfile_artifact",
  planJsonArtifact: "plan_json_artifact",
  stateArtifact: "state_artifact",
  statePointer: "state_pointer",
  other: "other",
});

export const RUNNER_ARTIFACT_LIMIT_DEFAULTS = Object.freeze({
  sourceArchive: 50 * 1024 * 1024,
  state: 16 * 1024 * 1024,
  plan: 24 * 1024 * 1024,
  providerLockfile: DEFAULT_PROVIDER_LOCKFILE_ARTIFACT_MAX_BYTES,
  output: 4 * 1024 * 1024,
  runnerResponse: 6 * 1024 * 1024,
  statePointer: 64 * 1024,
  failureDetail: 64 * 1024,
});

const RUNNER_ARTIFACT_LIMIT_ENV = Object.freeze({
  sourceArchive: "TAKOSUMI_RUNNER_SOURCE_ARCHIVE_MAX_BYTES",
  state: "TAKOSUMI_RUNNER_STATE_ARTIFACT_MAX_BYTES",
  plan: "TAKOSUMI_RUNNER_PLAN_ARTIFACT_MAX_BYTES",
  output: "TAKOSUMI_RUNNER_OUTPUT_ARTIFACT_MAX_BYTES",
  runnerResponse: "TAKOSUMI_RUNNER_RESPONSE_MAX_BYTES",
});

const RUNNER_ARTIFACT_KINDS = [
  "source_archive",
  "state",
  "plan",
  "provider_lockfile",
  "plan_json",
  "output",
  "runner_response",
  "state_pointer",
  "failure_detail",
] as const;

type RunnerArtifactKind = (typeof RUNNER_ARTIFACT_KINDS)[number];

/** Finite, value-free failure classes safe for logs and durable evidence. */
const RUNNER_FAILURE_REASONS = [
  "artifact_size_limit",
  "artifact_durability_ambiguous",
  "artifact_authority_conflict",
  "restore_fence_lost",
  "request_aborted",
  "container_unavailable",
  "relay_failure",
  "run_deadline_exceeded",
] as const;

type RunnerFailureReason = (typeof RUNNER_FAILURE_REASONS)[number];

interface RunnerArtifactLimits {
  readonly sourceArchive: number;
  readonly state: number;
  readonly plan: number;
  readonly providerLockfile: number;
  readonly output: number;
  readonly runnerResponse: number;
  readonly statePointer: number;
  readonly failureDetail: number;
}

interface PreparedRawOutputs {
  readonly key: string;
  readonly action: "apply";
  readonly sealed: SealedArtifact;
}

interface PersistedRawOutputs {
  readonly ref: string;
  readonly contentDigest: string;
  readonly ciphertextLength: number;
}

export class RunnerArtifactSizeLimitError extends Error {
  readonly code = "artifact_size_limit_exceeded";

  constructor(
    readonly artifact: RunnerArtifactKind,
    readonly maxBytes: number,
    readonly observedBytes: number,
  ) {
    super(
      `${artifact} artifact exceeds ${maxBytes} byte limit ` +
        `(observed at least ${observedBytes} bytes)`,
    );
    this.name = "RunnerArtifactSizeLimitError";
  }
}

/**
 * Optional dispatch payload field locating the R2_STATE object for this run.
 * Present when the controller carries Capsule context in the
 * job. When ABSENT the DO falls back to the legacy R2_ARTIFACTS
 * `opentofu-state/...` path so existing jobs/tests keep working (additive, no
 * flag-day). The `generation` is the 8-digit state generation the controller
 * owns; the DO only writes the object at the derived key and returns its digest.
 * Mirrors the contract `DispatchStateScope` ({ workspaceId, subject,
 * environment, generation, stateRef }); kept as a local interface so the DO
 * does not pull a contract import into the worker bundle. New Capsule keys use
 * the allocated apps root, while legacy Capsule and Resource keys retain their
 * Workspace roots. Historical adoption refs remain opaque read-only coordinates.
 */
interface StateScope {
  readonly workspaceId: string;
  readonly subjectKind: "capsule" | "resource";
  readonly subjectId: string;
  readonly environment: string;
  readonly generation: number;
  /** Opaque to Core; this R2 adapter interprets it as the physical object key. */
  readonly stateRef: string;
  /** Exact canonical state ledger row to restore before this operation. */
  readonly priorState?: StateVersionDescriptor;
}

interface StateVersionDescriptor {
  readonly generation: number;
  readonly stateRef: string;
  readonly digest?: string;
  readonly legacyDigestMissing?: true;
  readonly createdByRunId: string;
}

/**
 * One-shot state seed copied verbatim from an operator-confirmed migration
 * candidate. The DO never discovers a Capsule or StateVersion by itself.
 */
interface StateAdoption {
  readonly kind: "legacy_backing_capsule_state";
  readonly sourceWorkspaceId: string;
  readonly sourceCapsuleId: string;
  readonly sourceEnvironment: string;
  readonly sourceStateVersionId: string;
  readonly stateGeneration: number;
  readonly stateRef: string;
  readonly stateDigest: string;
  readonly confirmedBy: string;
  readonly confirmedAt: string;
}

/**
 * Optional dispatch payload field locating the source archive to restore into
 * the container workspace for build/plan phases. The DO fetches it from
 * R2_SOURCE, verifies the digest, and streams it to the container restore route.
 */
interface SourceArchiveRestore {
  readonly ref: string;
  readonly digest: string;
}

interface RestoreState {
  readonly stateVersionId: string;
  readonly workspaceId: string;
  readonly capsuleId: string;
  readonly environment: string;
  readonly generation: number;
  readonly stateRef: string;
  readonly digest: string;
  readonly createdByRunId: string;
}

export interface ContainerRequestFetcher {
  containerFetch(request: Request, port?: number): Promise<Response>;
}

interface ContainerStartWaiter {
  startAndWaitForPorts(
    ports?: number | number[],
    cancellationOptions?: {
      readonly abort?: AbortSignal;
      readonly instanceGetTimeoutMS?: number;
      readonly portReadyTimeoutMS?: number;
      readonly waitInterval?: number;
    },
    startOptions?: {
      readonly envVars?: Record<string, string>;
      readonly entrypoint?: string[];
    },
  ): Promise<void>;
}

interface ContainerStopper {
  stop(): Promise<void> | void;
}

interface ContainerDestroyer {
  destroy(): Promise<void> | void;
}

export interface ContainerHostContext {
  readonly storage: ContainerHostStorage;
}

interface ContainerHostStorageTransaction {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put<T = unknown>(key: string, value: T): Promise<void>;
  delete(key: string): Promise<boolean | void>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number | Date): Promise<void>;
}

interface ContainerHostStorage
  extends ContainerHostStorageTransaction {
    get<T = unknown>(key: string): Promise<T | undefined>;
    put<T = unknown>(key: string, value: T): Promise<void>;
    delete(key: string): Promise<boolean | void>;
    list<T = unknown>(options?: {
      readonly prefix?: string;
      readonly limit?: number;
      readonly startAfter?: string;
    }): Promise<Map<string, T>>;
    transaction<T>(
      callback: (transaction: ContainerHostStorageTransaction) => Promise<T>,
    ): Promise<T>;
    getAlarm(): Promise<number | null>;
    setAlarm(scheduledTime: number | Date): Promise<void>;
    /** Resolves once every write issued so far is durable. */
    sync(): Promise<void>;
}

class LocalContainerRuntime<Env = unknown> {
  defaultPort = 8080;
  sleepAfter = "10m";
  pingEndpoint = "healthz";
  envVars: Record<string, string> = {};

  readonly ctx: ContainerHostContext;
  readonly env: Env;

  constructor(ctx: ContainerHostContext, env: Env) {
    this.ctx = ctx;
    this.env = env;
  }

  alarm(_alarmProps?: unknown): Promise<void> {
    return Promise.resolve();
  }

  containerFetch(_request: Request, _port?: number): Promise<Response> {
    throw new Error(
      "Cloudflare Containers runtime is unavailable in this environment",
    );
  }
}

type ContainerRuntimeModule = {
  readonly Container?: typeof LocalContainerRuntime;
};

async function loadContainerRuntime(): Promise<typeof LocalContainerRuntime> {
  try {
    // The real `@cloudflare/containers` Container has a workerd-typed
    // constructor (`ctx: DurableObject`) that does not structurally overlap the
    // local stub's host-context shape, so route the cast through `unknown` (the
    // module is only consumed through the narrow `ContainerRuntimeModule` view).
    const runtime =
      (await import("@cloudflare/containers")) as unknown as ContainerRuntimeModule;
    return runtime.Container ?? LocalContainerRuntime;
  } catch {
    return LocalContainerRuntime;
  }
}

const OpenTofuRunnerContainerBase = await loadContainerRuntime();
const containerRuntimeAvailable =
  OpenTofuRunnerContainerBase !== LocalContainerRuntime;
const CONTAINER_START_TIMEOUT_MS = 30_000;
const CONTAINER_PORT_READY_TIMEOUT_MS = 30_000;
const CONTAINER_START_POLL_INTERVAL_MS = 250;
const CONTAINER_READY_ATTEMPTS = 3;
const CONTAINER_NOT_RUNNING_PATTERN =
  /container is not running|consider calling start/i;
const DEFAULT_RUNNER_KEEPALIVE_SECONDS = 0;
const RUNNER_MIN_ACTIVITY_GRACE_SECONDS = 30;
const MAX_RUNNER_KEEPALIVE_SECONDS = 900;
const RUNNER_STARTUP_SECONDS_HEADER = "x-takosumi-runner-startup-seconds";
const RUNNER_MUTATION_INDETERMINATE_HEADER =
  "x-takosumi-runner-mutation-indeterminate";
// This is a permanent authority slot, not a schema-versioned cache key. An
// unrecognized record at this key fails closed instead of letting a future
// record-format migration accidentally grant a second provider dispatch.
const RUNNER_MUTATION_AUTHORITY_STORAGE_KEY = "runner-mutation-authority";
const RUNNER_MUTATION_DISPATCH_STORAGE_PREFIX = "runner-mutation-dispatch@v2:";
const RUNNER_MUTATION_COMPLETION_KIND =
  "takosumi.runner-mutation-completion@v1" as const;
const RUNNER_RELEASE_AUTHORITY_STORAGE_KEY = "runner-release-authority";
const RUNNER_RELEASE_DISPATCH_STORAGE_PREFIX = "runner-release-dispatch@v1:";
const RUNNER_RESTORE_AUTHORITY_STORAGE_PREFIX =
  "runner-restore-authority@v2:";
const RUNNER_RESTORE_STAGE_STORAGE_PREFIX = "runner-restore-stage@v1:";
const RUNNER_RESTORE_STAGE_CURSOR_STORAGE_KEY =
  "runner-restore-stage-collector-cursor@v1";
const RUNNER_RESTORE_STAGE_COLLECT_AFTER_MS = 60 * 60 * 1_000;
const RUNNER_RESTORE_STAGE_COLLECT_LIMIT = 16;
const RUNNER_RESTORE_STAGE_COLLECT_RETRY_MS = 5 * 60 * 1_000;
const RUNNER_RESTORE_STAGE_COLLECT_CONTINUE_MS = 1_000;
/**
 * Least time a Plan/Apply/Destroy must still have before its caller's deadline
 * for this object to hand it to the container. It is measured before the
 * container's source build and init, so it leaves room for those and for a
 * meaningful plan/apply. Below it, nothing is dispatched: the request answers
 * a retryable 503 so the Run is redelivered under a fresh invocation deadline.
 */
const RUNNER_MIN_EXECUTION_DISPATCH_BUDGET_MS = 5 * 60_000;
/**
 * The same bound for `post_apply` / `pre_destroy` release commands. The
 * container stops them at the deadline (a terminal, definite command
 * failure), so this only refuses a dispatch with no realistic time left.
 */
const RUNNER_MIN_RELEASE_DISPATCH_BUDGET_MS = 60_000;

/**
 * Value-free durable completion receipt for one dispatched mutation.
 *
 * It carries only the exact run identity and the immutable artifact
 * coordinates the runner durably published, so it is safe to store, inspect,
 * and log: no provider values, no plaintext state, no credential material.
 * It also grants no authority of its own. A reader may use it only to *name*
 * the artifact that must still authenticate under this run's identity, and a
 * `completed` claim whose artifact does not authenticate fails closed exactly
 * like any other indeterminate outcome.
 */
export interface RunnerMutationCompletionReceipt {
  readonly kind: "takosumi.runner-mutation-completion@v1";
  readonly applyRunId: string;
  readonly action: RunnerMutationAction;
  /** Exact dispatch identity this receipt terminates. */
  readonly semanticDigest: string;
  readonly version: number;
  readonly fence: number;
  readonly stateGeneration: number;
  /** Host-allocated immutable state target for the committed generation. */
  readonly stateRef: string;
  readonly contentDigest: string;
  readonly ciphertextLength: number;
  readonly evidenceRef: string;
  readonly evidenceDigest: string;
  /** Core-allocated raw output coordinate, when the mutation declared one. */
  readonly rawOutputRef?: string;
  /** New writers pin raw bytes independently; older receipts omit both. */
  readonly rawOutputDigest?: string;
  readonly rawOutputCiphertextLength?: number;
  /** Determined provider failure: the state is persisted, values are not. */
  readonly providerExecutionFailed: boolean;
}

type AdmittedExecutionAuthority = Pick<
  RunExecutionAuthority,
  "controllerArtifact" | "runnerArtifact" | "executorArtifact"
>;

/**
 * Read-only view of one run's mutation authority.
 *
 * It exists so a controller or operator can tell "this dispatch identity has a
 * determined outcome whose artifact is durable" apart from "nobody knows",
 * without gaining the ability to adopt, replay, or terminate anything. The
 * receipt it exposes is value-free; adopting the artifact it names still
 * requires the artifact to authenticate under the same run identity.
 */
export type RunnerMutationAuthorityInspection = {
  readonly kind: "takosumi.runner-mutation-inspection@v1";
  readonly runId: string;
  readonly authority:
    | { readonly status: "absent" | "malformed" | "mismatch" }
    | {
        readonly status: "valid";
        readonly action: RunnerMutationAction;
        readonly phase: RunnerMutationDispatchRecord["phase"];
        readonly version: number;
        readonly fence: number;
        readonly redispatchBlocked: true;
        /** For a preparing or dispatched record, whether its original request is active here. */
        readonly requestInFlight?: boolean;
        readonly completion?: RunnerMutationCompletionReceipt;
        readonly admittedExecutionAuthority?: AdmittedExecutionAuthority;
      };
};

interface RunnerMutationDispatchRecord {
  readonly kind: "takosumi.runner-mutation-dispatch@v2";
  readonly action: RunnerMutationAction;
  /** SHA-256 over immutable inputs and stable credential authority claims. */
  readonly semanticDigest: string;
  /** Stable acknowledgement version/fence for replayed execution evidence. */
  readonly version: number;
  readonly fence: number;
  /**
   * `preparing` is provably before provider dispatch; `orphaned` means a
   * target existed before this request had durable dispatch authority;
   * `not_dispatched` means preparation failed before the container ever
   * received the request and these semantics may never be dispatched;
   * `completed` means the provider mutation finished and its state/output
   * artifacts are durable, so the exact dispatch identity has a determined
   * outcome even if the response never reached the caller.
   */
  readonly phase:
    | "preparing"
    | "dispatched"
    | "completed"
    | "indeterminate"
    | "orphaned"
    | "not_dispatched";
  /**
   * Present exactly when `phase` is `completed`. This is the durable proof
   * that lets a lost completion converge instead of ending indeterminate.
   */
  readonly completion?: RunnerMutationCompletionReceipt;
  /** Fixed with the dispatch fence, before the container can execute. */
  readonly admittedExecutionAuthority?: AdmittedExecutionAuthority;
  /**
   * Present exactly when `phase` is `not_dispatched`: the value-free failure
   * class every replay of these semantics answers with.
   */
  readonly notDispatched?: RunnerMutationNotDispatchedEvidence;
  /** Once dispatched, this durable claim permanently forbids redispatch. */
  readonly redispatchBlocked: true;
}

interface RunnerMutationNotDispatchedEvidence {
  readonly reason: RunnerFailureReason;
  readonly sizeLimit?: {
    readonly artifact: RunnerArtifactKind;
    readonly maxBytes: number;
    readonly observedBytes: number;
  };
}

interface ActiveCredentialRefreshClaim {
  readonly owner: { readonly kind: "plan" | "apply"; readonly id: string };
  readonly runnerRunId: string;
  /** Slot-bearing Apply keeps Core's Plan-origin credential route externally. */
  readonly containerRunId?: string;
  readonly action: "plan" | "apply" | "destroy";
  readonly semanticDigest?: string;
  readonly signal?: AbortSignal;
  readonly manifestDigest: string;
  readonly descriptors: readonly {
    readonly providerSource: string;
    readonly connectionId: string;
    readonly sourceEnvName: string;
    readonly fileEnvName: string;
  }[];
  sequence: number;
  busy: boolean;
  poisoned: boolean;
  containerStarted?: boolean;
  readonly staged?: Map<string, { readonly value: string; readonly expiresAt: string }>;
}

interface ActivePrivateRunFileRefreshClaim {
  readonly owner: PrivateRunFileRefreshOwner;
  readonly runnerRunId: string;
  readonly action: "plan" | "apply" | "destroy";
  readonly manifestDigest: string;
  readonly manifest: readonly { readonly slot: string; readonly endpoint: string }[];
  readonly semanticDigest?: string;
  readonly signal?: AbortSignal;
  sequence: number;
  busy: boolean;
  poisoned: boolean;
  containerStarted?: boolean;
  staged?: readonly PrivateRunFileRefreshFile[];
}

type RunnerMutationAuthorityClaim =
  | {
      readonly kind: "preparing";
      readonly record: RunnerMutationDispatchRecord;
    }
  | {
      readonly kind: "replay";
      readonly record: RunnerMutationDispatchRecord;
    }
  | { readonly kind: "blocked" };

interface RunnerReleaseCompletedOutcome {
  readonly status: "succeeded" | "failed";
  readonly exitCode: number;
  readonly commandCount: number;
  readonly failedCommandId?: string;
  /** Bounded, redacted stderr/stdout from a terminal failed release command. */
  readonly detail?: string;
}

interface RunnerReleaseDispatchRecord {
  readonly kind: "takosumi.runner-release-dispatch@v1";
  readonly releaseRunId: string;
  readonly applyRunId: string;
  /** Exact ordered lifecycle action set covered by this one-shot authority. */
  readonly actionIds: readonly string[];
  /** SHA-256 over immutable release inputs; request values are never stored. */
  readonly semanticDigest: string;
  readonly phase: "preparing" | "dispatched" | "completed" | "indeterminate";
  readonly redispatchBlocked: true;
  readonly outcome?: RunnerReleaseCompletedOutcome;
}

type RunnerReleaseAuthorityClaim =
  | {
      readonly kind: "preparing";
      readonly record: RunnerReleaseDispatchRecord;
    }
  | {
      readonly kind: "replay";
      readonly record: RunnerReleaseDispatchRecord;
    }
  | { readonly kind: "blocked" };

interface RunnerRestoreClaim {
  readonly fence: number;
  readonly operationId: string;
  readonly requestDigest: string;
  readonly runId: string;
  readonly scopeKey: string;
  readonly generation: number;
  readonly targetStateRef: string;
  readonly sourceStateRef: string;
  readonly sourceDigest: string;
  readonly stageStateRef: string;
  readonly phase: "claimed" | "committed" | "abandoned";
}

interface RunnerRestoreCommittedAck {
  readonly kind: "takosumi.runner-restore-ack@v1";
  readonly version: number;
  readonly fence: number;
  readonly operationId: string;
  readonly scopeKey: string;
  readonly runId: string;
  readonly generation: number;
  readonly stateRef: string;
  readonly logicalTargetStateRef: string;
  readonly digest: string;
  readonly ciphertextLength: number;
  readonly stateEtag: string;
}

interface RunnerRestoreAuthorityRecord {
  readonly kind: "takosumi.runner-restore-authority@v2";
  readonly nextFence: number;
  readonly claimant: RunnerRestoreClaim;
  /** Last DO acknowledgement only; Core remains current StateVersion authority. */
  readonly lastCommitted?: RunnerRestoreCommittedAck;
}

interface RunnerRestoreStageRecord {
  readonly kind: "takosumi.runner-restore-stage@v1";
  readonly storageKey: string;
  readonly scopeKey: string;
  readonly fence: number;
  readonly operationId: string;
  readonly runId: string;
  readonly stateRef: string;
  readonly collectAfter: number;
  readonly status: "pending" | "acknowledged";
  readonly authorityVersion?: number;
}

type RunnerRestoreClaimResult =
  | { readonly kind: "claimed"; readonly claim: RunnerRestoreClaim }
  | { readonly kind: "replay"; readonly ack: RunnerRestoreCommittedAck };

// The local proxy shares the relay implementation without constructing the
// Cloudflare SDK Container, whose constructor requires ctx.container.
const createOpenTofuRunnerObjectClass = (
  ContainerBase: typeof LocalContainerRuntime,
) => class OpenTofuRunnerObject extends ContainerBase<CloudflareWorkerEnv> {
  defaultPort = 8080;
  requiredPorts = [8080];
  sleepAfter = "30s";
  pingEndpoint = "localhost/healthz";
  entrypoint = ["/app/runner/start.sh"];

  #stateCryptoInstance: StateArtifactCrypto | undefined;
  #lastStartupSeconds: number | undefined;
  readonly #activeMutationPreparations = new Map<string, Request>();
  #activeMutationRelay?: { readonly request: Request; readonly semanticDigest: string };
  readonly #activeCredentialRefreshClaims = new Map<string, ActiveCredentialRefreshClaim>();
  readonly #activePrivateRunFileRefreshClaims = new Map<string, ActivePrivateRunFileRefreshClaim>();
  readonly #activeReleasePreparations = new Set<string>();
  readonly #restoreAuthorityLock = new AsyncSerialLock();
  readonly #localRunnerProxyUrl: URL | undefined;
  readonly #artifactLimits: RunnerArtifactLimits;

  constructor(ctx: ContainerHostContext, env: CloudflareWorkerEnv) {
    super(ctx, env);
    this.#localRunnerProxyUrl = localOpenTofuRunnerProxyUrl(env);
    this.#artifactLimits = runnerArtifactLimits(env);
    if (env.LOCAL_SUBSTRATE_TEST_BED === "1") {
      console.log("OpenTofu runner local proxy composition", {
        configured: Boolean(this.#localRunnerProxyUrl),
      });
    }
    const keepaliveSeconds = runnerKeepaliveSeconds(env);
    this.sleepAfter = `${runnerActivityGraceSeconds(keepaliveSeconds)}s`;
    this.envVars = {
      PORT: "8080",
      TAKOSUMI_OPENTOFU_RUNNER: "cloudflare-container",
      TAKOSUMI_RUNNER_START_SERVER: "1",
      TAKOSUMI_OPENTOFU_PLUGIN_CACHE_DIR:
        optionalStringEnv(env.TAKOSUMI_OPENTOFU_PLUGIN_CACHE_DIR) ??
        "/tmp/takosumi-provider-cache",
      ...optionalEnvVars({
        TAKOSUMI_SOURCE_ARCHIVE_ZSTD_LEVEL:
          env.TAKOSUMI_SOURCE_ARCHIVE_ZSTD_LEVEL,
      }),
    };
  }

  override async containerFetch(
    request: Request,
    port?: number,
  ): Promise<Response> {
    if (this.#localRunnerProxyUrl) {
      return await proxyLocalOpenTofuRunnerRequest(
        request,
        this.#localRunnerProxyUrl,
      );
    }
    return await super.containerFetch(request, port);
  }

  onError(error: unknown): unknown {
    // Container errors can include request/provider diagnostics. The mutation
    // owner records only a safe type and never emits the raw message or stack.
    console.error("OpenTofu runner container failed", {
      errorName: safeRunnerErrorName(error),
    });
    throw error;
  }

  onStart(): void {
    console.log("OpenTofu runner container started", {
      defaultPort: this.defaultPort,
      requiredPorts: this.requiredPorts,
      pingEndpoint: this.pingEndpoint,
    });
  }

  onStop(params: { readonly exitCode: number; readonly reason: string }): void {
    console.error("OpenTofu runner container stopped", {
      exitCode: params.exitCode,
    });
  }

  async onActivityExpired(): Promise<void> {
    console.log("OpenTofu runner container activity expired; shutting down");
    await this.#shutdownContainerIfSupported();
  }

  /**
   * Bounded collector for operation-unique Restore uploads. Core's
   * StateVersion row is the only durable reachability authority for an
   * acknowledged object; unacknowledged superseded stages need no DB proof.
   *
   * The Containers base alarm remains the lifecycle owner. Restore collection
   * runs only after it settles and uses earlier-only alarm updates, so it never
   * postpones a container activity alarm.
   */
  async alarm(alarmProps?: unknown): Promise<void> {
    let inheritedError: unknown;
    try {
      await super.alarm(alarmProps);
    } catch (error) {
      inheritedError = error;
    }
    try {
      await this.#collectRestoreStages();
    } catch (error) {
      console.error("OpenTofu runner Restore stage collection failed", {
        reason: "restore_stage_collection_failed",
        errorName: safeRunnerErrorName(error),
      });
      await scheduleEarlierAlarm(
        this.ctx.storage,
        Date.now() + RUNNER_RESTORE_STAGE_COLLECT_RETRY_MS,
      );
    }
    if (inheritedError !== undefined) throw inheritedError;
  }

  async #collectRestoreStages(): Promise<void> {
    const now = Date.now();
    const cursor = await this.ctx.storage.get<string>(
      RUNNER_RESTORE_STAGE_CURSOR_STORAGE_KEY,
    );
    const listed = await this.ctx.storage.list<unknown>({
      prefix: RUNNER_RESTORE_STAGE_STORAGE_PREFIX,
      limit: RUNNER_RESTORE_STAGE_COLLECT_LIMIT,
      ...(cursor ? { startAfter: cursor } : {}),
    });
    if (listed.size === 0) {
      if (cursor) {
        await this.ctx.storage.delete(
          RUNNER_RESTORE_STAGE_CURSOR_STORAGE_KEY,
        );
        await scheduleEarlierAlarm(
          this.ctx.storage,
          now + RUNNER_RESTORE_STAGE_COLLECT_CONTINUE_MS,
        );
      }
      return;
    }
    let nextAlarm: number | undefined;
    let lastKey: string | undefined;
    for (const [key, raw] of listed) {
      lastKey = key;
      const stage = parseRunnerRestoreStageRecord(raw);
      if (!stage || stage.storageKey !== key) {
        console.error("OpenTofu runner Restore stage record is malformed", {
          reason: "restore_stage_record_malformed",
        });
        nextAlarm = earlierTime(
          nextAlarm,
          now + RUNNER_RESTORE_STAGE_COLLECT_RETRY_MS,
        );
        continue;
      }
      if (stage.collectAfter > now) {
        nextAlarm = earlierTime(nextAlarm, stage.collectAfter);
        continue;
      }
      const outcome = await this.#collectRestoreStage(stage, now);
      if (outcome === "retained") {
        nextAlarm = earlierTime(
          nextAlarm,
          now + RUNNER_RESTORE_STAGE_COLLECT_RETRY_MS,
        );
      }
    }
    if (listed.size === RUNNER_RESTORE_STAGE_COLLECT_LIMIT && lastKey) {
      await this.ctx.storage.put(
        RUNNER_RESTORE_STAGE_CURSOR_STORAGE_KEY,
        lastKey,
      );
      nextAlarm = earlierTime(
        nextAlarm,
        now + RUNNER_RESTORE_STAGE_COLLECT_CONTINUE_MS,
      );
    } else if (cursor) {
      await this.ctx.storage.delete(RUNNER_RESTORE_STAGE_CURSOR_STORAGE_KEY);
      nextAlarm = earlierTime(
        nextAlarm,
        now + RUNNER_RESTORE_STAGE_COLLECT_CONTINUE_MS,
      );
    }
    if (nextAlarm !== undefined) {
      await scheduleEarlierAlarm(this.ctx.storage, nextAlarm);
    }
  }

  async #collectRestoreStage(
    stage: RunnerRestoreStageRecord,
    now: number,
  ): Promise<"removed" | "retained"> {
    if (stage.status === "pending") {
      const authority = parseRunnerRestoreAuthorityRecord(
        await this.ctx.storage.get<unknown>(
          restoreAuthorityStorageKeyFromScopeKey(stage.scopeKey),
        ),
      );
      if (
        authority?.claimant.phase === "abandoned" &&
        sameRestoreStageClaimant(stage, authority.claimant)
      ) {
        // An exact durable abandoned claimant proves that this operation never
        // published a DO acknowledgement. All other pending records — live,
        // crashed, missing/malformed authority, and superseded claimants — are
        // authority-uncertain and must consult Core's exact ledger disposition.
        return await this.#deleteUnreachableRestoreStage(stage, now);
      }
    }
    let disposition: "referenced" | "deletable" | "retain";
    try {
      disposition = await restoreStageLedgerDisposition(
        this.env.TAKOSUMI_CONTROL_DB,
        stage,
      );
    } catch (error) {
      console.warn("OpenTofu runner Restore stage ledger check deferred", {
        reason: "restore_stage_ledger_unavailable",
        errorName: safeRunnerErrorName(error),
      });
      await this.#rescheduleRestoreStage(stage, now);
      return "retained";
    }
    if (disposition === "referenced") {
      await this.#removeRestoreStageTracking(stage);
      return "removed";
    }
    if (disposition === "deletable") {
      return await this.#deleteUnreachableRestoreStage(stage, now);
    }
    await this.#rescheduleRestoreStage(stage, now);
    return "retained";
  }

  async #deleteUnreachableRestoreStage(
    stage: RunnerRestoreStageRecord,
    now: number,
  ): Promise<"removed" | "retained"> {
    const bucket = this.#r2State(undefined, undefined, undefined, {
      runId: stage.runId, scopeKey: stage.scopeKey, stateRef: stage.stateRef,
    });
    const object = await bucket.head(stage.stateRef);
    if (object && !isExactTrackedRestoreStageObject(object, stage)) {
      console.error("OpenTofu runner Restore stage deletion refused", {
        reason: "restore_stage_identity_conflict",
      });
      await this.#rescheduleRestoreStage(stage, now);
      return "retained";
    }
    if (object) await bucket.delete(stage.stateRef);
    if (await bucket.head(stage.stateRef)) {
      await this.#rescheduleRestoreStage(stage, now);
      return "retained";
    }
    await this.#removeRestoreStageTracking(stage);
    return "removed";
  }

  async #rescheduleRestoreStage(
    expected: RunnerRestoreStageRecord,
    now: number,
  ): Promise<void> {
    await this.#restoreAuthorityLock.run(async () => {
      await this.ctx.storage.transaction(async (transaction) => {
        const current = parseRunnerRestoreStageRecord(
          await transaction.get<unknown>(expected.storageKey),
        );
        if (!current || !sameRestoreStageRecord(current, expected)) return;
        await transaction.put(expected.storageKey, {
          ...current,
          collectAfter: now + RUNNER_RESTORE_STAGE_COLLECT_RETRY_MS,
        } satisfies RunnerRestoreStageRecord);
      });
    });
  }

  async #removeRestoreStageTracking(
    expected: RunnerRestoreStageRecord,
  ): Promise<void> {
    await this.#restoreAuthorityLock.run(async () => {
      await this.ctx.storage.transaction(async (transaction) => {
        const current = parseRunnerRestoreStageRecord(
          await transaction.get<unknown>(expected.storageKey),
        );
        if (!current || !sameRestoreStageRecord(current, expected)) return;
        await transaction.delete(expected.storageKey);
      });
    });
  }

  async fetch(request: Request): Promise<Response> {
    const retirementMatch = /^\/sources\/([^/]+)\/archive\/retire$/.exec(new URL(request.url).pathname);
    if (retirementMatch && request.method === "POST") {
      try {
        const sourceId = decodeURIComponent(retirementMatch[1]!);
        const bytes = await readBoundedResponseBytes(new Response(request.body), "runner_response", 65_536);
        const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
        if (!isRecord(payload) || payload.sourceId !== sourceId) throw new Error("invalid source archive retirement request");
        const workspaceId = requiredStringField(payload, "workspaceId");
        const archiveRefs = Array.isArray(payload.archiveRefs)
          ? payload.archiveRefs
          : [requiredStringField(payload, "archiveRef")];
        if (archiveRefs.length < 1 || archiveRefs.length > 32 ||
          !archiveRefs.every((ref): ref is string => typeof ref === "string") ||
          new Set(archiveRefs).size !== archiveRefs.length)
          throw new Error("invalid source archive retirement page");
        const bucket = this.env.R2_SOURCE;
        if (!bucket) throw new Error("R2_SOURCE binding is not configured");
        const batch = { workspaceId, sourceId, archiveRefs };
        const deletable = await assertStoredRetiredSourceArchiveDeletions(this.env.TAKOSUMI_CONTROL_DB, batch);
        if (!deletable) throw new Error("source archive is still referenced by another Source");
        const owned = runnerStoredServiceBucket(bucket, storedServiceCompositionFromEnv(this.env),
          this.env.TAKOSUMI_CONTROL_DB, { bucketRole: "source", sourceRetirementBatch: batch });
        for (const archiveRef of archiveRefs) {
          if (await bucket.head(archiveRef)) await owned.delete(archiveRef);
        }
        return new Response(null, { status: 204 });
      } catch (error) {
        console.error("OpenTofu runner source archive retirement failed", { errorName: safeRunnerErrorName(error) });
        return Response.json({ error: "source archive retirement failed" }, { status: 503 });
      }
    }
    const cleanupMatch = /^\/runs\/([^/]+)\/source-archive\/cleanup$/.exec(new URL(request.url).pathname);
    if (cleanupMatch && request.method === "POST") {
      try {
        const runId = decodeURIComponent(cleanupMatch[1]!);
        const bytes = await readBoundedResponseBytes(new Response(request.body), "runner_response", 4_096);
        const payload: unknown = JSON.parse(new TextDecoder().decode(bytes));
        if (!isRecord(payload)) throw new Error("invalid source archive cleanup request");
        const input: SourceArchiveCleanupAllocation = {
          runId,
          workspaceId: requiredStringField(payload, "workspaceId"),
          sourceId: requiredStringField(payload, "sourceId"),
          archiveRef: requiredStringField(payload, "archiveRef"),
          canonicalSnapshotId: requiredStringField(payload, "canonicalSnapshotId"),
        };
        if (payload.runId !== runId) throw new Error("source archive cleanup Run mismatch");
        const bucket = this.env.R2_SOURCE;
        if (!bucket) throw new Error("R2_SOURCE binding is not configured");
        // A duplicate settlement may have uploaded nothing or already removed
        // the allocation. Do not scan historical references in that case.
        const object = await bucket.head(input.archiveRef);
        if (!object) return new Response(null, { status: 204 });
        await assertStoredSourceArchiveCleanup(this.env.TAKOSUMI_CONTROL_DB, input);
        const owned = runnerStoredServiceBucket(bucket, storedServiceCompositionFromEnv(this.env),
          this.env.TAKOSUMI_CONTROL_DB, { bucketRole: "source", sourceCleanup: input });
        if (object.customMetadata?.["takosumi-run-id"] !== runId) {
          throw new Error("source archive cleanup object owner mismatch");
        }
        await owned.delete(input.archiveRef);
        return new Response(null, { status: 204 });
      } catch (error) {
        console.error("OpenTofu runner source archive cleanup failed", {
          errorName: safeRunnerErrorName(error),
        });
        return Response.json({ error: "source archive cleanup failed" }, { status: 503 });
      }
    }
    if (this.#containerRuntimeUnavailable()) {
      return Response.json(
        {
          error: "OpenTofu runner container runtime is unavailable",
          detail:
            "Cloudflare Containers runtime is unavailable in this environment",
        },
        { status: 501 },
      );
    }
    const runDispatch = isRunDispatchRequest(request);
    let mutationIndeterminate = false;
    try {
      this.#lastStartupSeconds = undefined;
      const response = await this.#fetchWithDurablePlanArtifacts(request);
      mutationIndeterminate =
        response.headers.get(RUNNER_MUTATION_INDETERMINATE_HEADER) === "1";
      const output = runDispatch
        ? await bufferedResponse(response, this.#artifactLimits.runnerResponse)
        : response;
      return withRunnerStartupHeader(output, this.#lastStartupSeconds);
    } catch (error) {
      console.error("OpenTofu runner artifact relay failed", {
        operation: runnerRelayOperation(request),
        reason: safeRunnerFailureReason(error),
        errorName: safeRunnerErrorName(error),
      });
      if (error instanceof RunnerArtifactSizeLimitError) {
        return Response.json(
          {
            error: "OpenTofu runner artifact exceeds configured byte limit",
            errorCode: error.code,
            status: "failed",
            phase: runnerRelayOperation(request),
            artifact: error.artifact,
            maxBytes: error.maxBytes,
            observedBytes: error.observedBytes,
          },
          { status: 413 },
        );
      }
      if (error instanceof RunnerRunDeadlineExceededError) {
        // Nothing reached the container. The shortage belongs to the caller's
        // invocation, not to the Run, so the exact Run may be redelivered.
        return Response.json(
          {
            error:
              "OpenTofu runner run deadline leaves too little time to dispatch",
            errorCode: RUNNER_RUN_DEADLINE_EXCEEDED_CODE,
            status: "failed",
            phase: runnerRelayOperation(request),
            retryable: true,
            detail:
              "nothing was dispatched: the caller's invocation deadline left too little time to start it",
          },
          { status: 503 },
        );
      }
      if (error instanceof RunnerArtifactRelayInfrastructureError) {
        return Response.json(
          {
            error:
              "OpenTofu runner artifact durability acknowledgement is ambiguous",
            errorCode: error.code,
            status: "failed",
            phase: runnerRelayOperation(request),
            retryable: true,
            detail:
              "redeliver the same ApplyRun; its immutable target will be adopted if the write committed",
          },
          { status: 503 },
        );
      }
      return Response.json(
        {
          error: "OpenTofu runner artifact relay failed",
          errorCode: RUNNER_ARTIFACT_RELAY_FAILED_CODE,
          status: "failed",
          phase: runnerRelayOperation(request),
          reason: safeRunnerFailureReason(error),
          detail: "runner artifact relay failed",
        },
        { status: 500 },
      );
    } finally {
      if (this.#activeMutationRelay?.request === request) this.#activeMutationRelay = undefined;
      for (const [digest, owner] of this.#activeMutationPreparations) {
        if (owner === request) this.#activeMutationPreparations.delete(digest);
      }
      if (runDispatch) {
        const dispatchRunId = new URL(request.url).pathname.match(/^\/runs\/([^/]+)$/)?.[1];
        if (dispatchRunId) {
          const id = decodeURIComponent(dispatchRunId);
          for (const [key, active] of this.#activeCredentialRefreshClaims) {
            if (active.signal === request.signal) {
              active.staged?.clear();
              this.#activeCredentialRefreshClaims.delete(key);
            }
          }
          const privateFiles = this.#activePrivateRunFileRefreshClaims.get(id);
          if (privateFiles?.signal === request.signal) {
            this.#activePrivateRunFileRefreshClaims.delete(id);
          }
        }
      }
      if (runDispatch && !mutationIndeterminate) {
        await this.#shutdownContainerIfSupported();
      }
      this.#lastStartupSeconds = undefined;
    }
  }

  /**
   * Read-only inspection of this run's mutation authority.
   *
   * It reports whether the exact dispatch identity has a determined outcome,
   * and, when it does, the value-free completion receipt that names the
   * immutable artifact which proves it. It dispatches nothing, adopts
   * nothing, and terminates nothing: it can never authorize a provider
   * execution or a Core ledger transition on its own.
   */
  async inspectMutationAuthority(
    applyRunId: string,
    expectedAction: RunnerMutationAction,
  ): Promise<RunnerMutationAuthorityInspection> {
    const kind = "takosumi.runner-mutation-inspection@v1";
    const rawAuthority = await this.ctx.storage.get<unknown>(
      RUNNER_MUTATION_AUTHORITY_STORAGE_KEY,
    );
    if (rawAuthority === undefined) {
      return { kind, runId: applyRunId, authority: { status: "absent" } };
    }
    const record = parseRunnerMutationDispatchRecord(rawAuthority);
    if (!record) {
      return { kind, runId: applyRunId, authority: { status: "malformed" } };
    }
    if (
      record.action !== expectedAction ||
      (record.completion !== undefined &&
        record.completion.applyRunId !== applyRunId)
    ) {
      return { kind, runId: applyRunId, authority: { status: "mismatch" } };
    }
    return {
      kind,
      runId: applyRunId,
      authority: {
        status: "valid",
        action: record.action,
        phase: record.phase,
        version: record.version,
        fence: record.fence,
        redispatchBlocked: true,
        ...(record.phase === "preparing" || record.phase === "dispatched"
          ? { requestInFlight: this.#activeMutationPreparations.has(record.semanticDigest) ||
              this.#activeMutationRelay?.semanticDigest === record.semanticDigest }
          : {}),
        ...(record.completion ? { completion: record.completion } : {}),
        ...(record.completion && record.admittedExecutionAuthority
          ? { admittedExecutionAuthority: record.admittedExecutionAuthority }
          : {}),
      },
    };
  }

  /**
   * Adopt the determined outcome of a mutation this object already dispatched.
   *
   * This is the convergence path for a caller that lost the mutating response:
   * it supplies only its own allocation — the state scope it allocated and the
   * raw-output coordinate it allocated — never the original request bytes, and
   * it can succeed only when the durable completion receipt names exactly that
   * allocation *and* the immutable artifact the receipt names still
   * authenticates under this run's identity.
   *
   * It never contacts the container, never re-dispatches a provider execution,
   * and answers every unprovable case with the ordinary indeterminate response,
   * so an indeterminate outcome stays fenced exactly as before.
   */
  async adoptDeterminedMutation(
    applyRunId: string,
    action: "apply" | "destroy",
    allocation: {
      readonly stateScope?: unknown;
      readonly rawOutputRef?: unknown;
    },
  ): Promise<Response> {
    const indeterminate = (): Response =>
      runnerMutationIndeterminateResponse(action);
    if (action !== "apply" && action !== "destroy") return indeterminate();
    if (typeof applyRunId !== "string" || applyRunId.length === 0) {
      return indeterminate();
    }
    let scope: StateScope;
    let rawOutputRef: string | undefined;
    try {
      const parsedScope = parseStateScope({
        stateScope: allocation?.stateScope,
      });
      if (!parsedScope) return indeterminate();
      // The caller's allocation is validated by recomputation, never trusted:
      // a scope whose stateRef does not derive from its own workspace, subject,
      // environment, and generation is not an allocation this object serves.
      assertStateRefForScope(parsedScope);
      rawOutputRef = parseRawOutputRef({
        rawOutputRef: allocation?.rawOutputRef,
      });
      if (rawOutputRef !== undefined) {
        assertRawOutputRefForScope(parsedScope, applyRunId, rawOutputRef);
      }
      scope = parsedScope;
    } catch {
      return indeterminate();
    }
    const inspection = await this.inspectMutationAuthority(applyRunId, action);
    if (inspection.authority.status !== "valid") return indeterminate();
    const receipt = inspection.authority.completion;
    if (
      inspection.authority.phase !== "completed" ||
      receipt === undefined ||
      !completionMatchesMutationReply(receipt, {
        applyRunId,
        action,
        stateGeneration: scope.generation,
        stateRef: scope.stateRef,
        rawOutputRef,
      })
    ) {
      return indeterminate();
    }
    try {
      const adopted = await this.#adoptCompletedStateMutationFromR2(
        applyRunId,
        scope,
        action,
        rawOutputRef,
        undefined,
        {
          receipt,
          admittedExecutionAuthority: inspection.authority.admittedExecutionAuthority,
          readOnly: true,
        },
      );
      const current = await this.inspectMutationAuthority(applyRunId, action);
      return JSON.stringify(current) === JSON.stringify(inspection) ? adopted ?? indeterminate() : indeterminate();
    } catch (error) {
      // The receipt named an artifact that no longer authenticates under this
      // run's identity. That is a conflict, not a completion: stay fenced.
      console.error("OpenTofu runner determined mutation adoption failed", {
        action,
        errorName: safeRunnerErrorName(error),
        redispatchBlocked: true,
      });
      return indeterminate();
    }
  }

  #containerRuntimeUnavailable(): boolean {
    const fetcher = (this as unknown as Partial<ContainerRequestFetcher>)
      .containerFetch;
    if (typeof fetcher !== "function") return true;
    if (containerRuntimeAvailable) return false;
    return fetcher === LocalContainerRuntime.prototype.containerFetch;
  }

  async #containerFetch(request: Request): Promise<Response> {
    return await (this as unknown as ContainerRequestFetcher).containerFetch(
      request,
      this.defaultPort,
    );
  }

  async #forwardCredentialRefresh(
    runnerRunId: string,
    request: Request,
  ): Promise<Response> {
    const active = this.#activeCredentialRefreshClaims.get(runnerRunId);
    if (
      !active || active.busy || active.poisoned || request.signal.aborted ||
      active.signal?.aborted
    ) {
      return Response.json({ error: "credential refresh is not active" }, { status: 409 });
    }
    let update: Record<string, unknown>;
    try {
      update = await readBoundedRequestJsonObject(request, 64 * 1024);
    } catch {
      return Response.json({ error: "credential refresh is not active" }, { status: 400 });
    }
    if (active.busy || active.poisoned ||
      !credentialRefreshUpdateMatches(update, active)) {
      return Response.json({ error: "credential refresh is not active" }, { status: 409 });
    }
    active.busy = true;
    try {
      const durable = parseRunnerMutationDispatchRecord(
        await this.ctx.storage.get<unknown>(RUNNER_MUTATION_AUTHORITY_STORAGE_KEY),
      );
      if (active.owner.kind === "apply") {
        if (
          !durable ||
          (active.containerStarted
            ? durable.phase !== "dispatched"
            : durable.phase !== "preparing" && durable.phase !== "dispatched") ||
          durable.semanticDigest !== active.semanticDigest ||
          (durable.action !== "apply" && durable.action !== "destroy") ||
          active.action !== durable.action
        ) {
          return Response.json({ error: "credential refresh is not active" }, { status: 409 });
        }
      } else if (
        active.owner.id !== active.runnerRunId || active.action !== "plan"
      ) {
        return Response.json({ error: "credential refresh is not active" }, { status: 409 });
      }
      if (active.signal?.aborted || request.signal.aborted ||
        this.#activeCredentialRefreshClaims.get(runnerRunId) !== active) {
        return Response.json({ error: "credential refresh is not active" }, { status: 409 });
      }
      if (!active.containerStarted) {
        // Preparation owns a bounded latest-value slot per pinned binding. No
        // credential is persisted or sent to source/build commands. At dispatch
        // the snapshot and accepted sequence move to the runner in one payload.
        const value = (update.credentials as Record<string, unknown>[])[0]!;
        active.staged!.set(value.sourceEnvName as string, {
          value: value.value as string,
          expiresAt: value.expiresAt as string,
        });
        active.sequence = update.sequence as number;
        return Response.json({ ok: true, status: "updated" });
      }
      await this.#awaitCredentialSessionReady(runnerRunId, active, request);
      if (active.signal?.aborted || request.signal.aborted ||
        this.#activeCredentialRefreshClaims.get(runnerRunId) !== active) {
        return Response.json({ error: "credential refresh is not active" }, { status: 409 });
      }
      const containerUrl = active.containerRunId
        ? new URL(`/runs/${encodeURIComponent(active.containerRunId)}/credentials`, request.url).toString()
        : request.url;
      const containerUpdate = active.containerRunId
        ? { ...update, runnerRunId: active.containerRunId }
        : update;
      const response = await this.#containerFetch(
        new Request(containerUrl, {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(containerUpdate),
          signal: AbortSignal.any([
            request.signal,
            ...(active.signal ? [active.signal] : []),
          ]),
        }),
      );
      if (!response.ok) {
        if (response.status >= 500) active.poisoned = true;
        return Response.json({ error: "credential refresh was rejected" }, {
          status: response.status === 409 ? 409 : 502,
        });
      }
      active.sequence = update.sequence as number;
      return Response.json({ ok: true, status: "updated" });
    } catch {
      // A lost acknowledgement may follow an atomic container write. Refuse
      // further updates rather than guessing whether this sequence committed.
      active.poisoned = true;
      return Response.json({ error: "credential refresh delivery is ambiguous" }, { status: 502 });
    } finally {
      active.busy = false;
    }
  }

  async #forwardPrivateRunFileRefresh(
    runnerRunId: string,
    request: Request,
  ): Promise<Response> {
    const active = this.#activePrivateRunFileRefreshClaims.get(runnerRunId);
    if (!active || active.busy || active.poisoned || request.signal.aborted ||
      active.signal?.aborted) {
      return Response.json({ error: "private Run file refresh is not active" }, { status: 409 });
    }
    let update: Record<string, unknown>;
    try {
      update = await readBoundedRequestJsonObject(request, MAX_PRIVATE_RUN_FILE_DESCRIPTOR_BYTES);
    } catch {
      return Response.json({ error: "private Run file refresh is invalid" }, { status: 400 });
    }
    const matches = await privateRunFileRefreshUpdateMatches(update, active);
    if (active.busy || active.poisoned || !matches || active.signal?.aborted ||
      this.#activePrivateRunFileRefreshClaims.get(runnerRunId) !== active) {
      return Response.json({ error: "private Run file refresh is not active" }, { status: 409 });
    }
    active.busy = true;
    try {
      const durable = parseRunnerMutationDispatchRecord(
        await this.ctx.storage.get<unknown>(RUNNER_MUTATION_AUTHORITY_STORAGE_KEY),
      );
      if (active.owner.kind === "apply") {
        if (!durable ||
          (active.containerStarted
            ? durable.phase !== "dispatched"
            : durable.phase !== "preparing" && durable.phase !== "dispatched") ||
          durable.semanticDigest !== active.semanticDigest ||
          durable.action !== active.action) {
          return Response.json({ error: "private Run file refresh is not active" }, { status: 409 });
        }
      } else if (active.owner.id !== runnerRunId || active.action !== "plan") {
        return Response.json({ error: "private Run file refresh is not active" }, { status: 409 });
      }
      if (active.signal?.aborted || request.signal.aborted ||
        this.#activePrivateRunFileRefreshClaims.get(runnerRunId) !== active) {
        return Response.json({ error: "private Run file refresh is not active" }, { status: 409 });
      }
      if (!active.containerStarted) {
        active.staged = update.files as PrivateRunFileRefreshFile[];
        active.sequence = update.sequence as number;
        return Response.json({ ok: true, status: "updated", sequence: active.sequence });
      }
      await this.#awaitPrivateRunFileSessionReady(runnerRunId, active, request);
      if (active.signal?.aborted || request.signal.aborted ||
        this.#activePrivateRunFileRefreshClaims.get(runnerRunId) !== active) {
        return Response.json({ error: "private Run file refresh is not active" }, { status: 409 });
      }
      const response = await this.#containerFetch(new Request(request.url, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(update),
        signal: AbortSignal.any([
          request.signal,
          ...(active.signal ? [active.signal] : []),
        ]),
      }));
      const ack = response.ok ? await readJsonObject(response, 4_096).catch(() => undefined) : undefined;
      if (!isRecord(ack) || ack.ok !== true || ack.status !== "updated" ||
        ack.sequence !== update.sequence) {
        // A malformed success response is a lost/indeterminate ACK too.
        active.poisoned = true;
        return Response.json({ error: "private Run file refresh was rejected" }, { status: 502 });
      }
      active.sequence = update.sequence as number;
      return Response.json({ ok: true, status: "updated", sequence: active.sequence });
    } catch {
      active.poisoned = true;
      return Response.json({ error: "private Run file refresh delivery is ambiguous" }, { status: 502 });
    } finally {
      active.busy = false;
    }
  }

  async #awaitPrivateRunFileSessionReady(
    runnerRunId: string,
    active: ActivePrivateRunFileRefreshClaim,
    request: Request,
  ): Promise<void> {
    const deadline = Date.now() + 10_000;
    const signal = AbortSignal.any([
      request.signal,
      ...(active.signal ? [active.signal] : []),
      AbortSignal.timeout(10_000),
    ]);
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (this.#activePrivateRunFileRefreshClaims.get(runnerRunId) !== active) {
        throw new Error("private Run file refresh is no longer active");
      }
      const response = await this.#containerFetch(new Request(request.url, { method: "GET", signal }));
      if (response.ok) {
        const ready = await readJsonObject(response, 4_096);
        const owner = recordField(ready, "owner");
        if (isRecord(owner) && owner.kind === active.owner.kind &&
          owner.id === active.owner.id && ready.runnerRunId === runnerRunId &&
          ready.manifestDigest === active.manifestDigest &&
          ready.sequence === active.sequence) return;
        throw new Error("private Run file readiness does not match active owner");
      }
      if (response.status !== 409) throw new Error("private Run file readiness failed");
      await sleep(10);
    }
    throw new Error("private Run file readiness timed out");
  }

  async #awaitCredentialSessionReady(
    runnerRunId: string,
    active: ActiveCredentialRefreshClaim,
    request: Request,
  ): Promise<void> {
    const deadline = Date.now() + 10_000;
    const signal = AbortSignal.any([
      request.signal,
      ...(active.signal ? [active.signal] : []),
      AbortSignal.timeout(10_000),
    ]);
    while (Date.now() < deadline) {
      signal.throwIfAborted();
      if (active.signal?.aborted || request.signal.aborted ||
        this.#activeCredentialRefreshClaims.get(runnerRunId) !== active) {
        throw new Error("credential refresh is no longer active");
      }
      const containerUrl = active.containerRunId
        ? new URL(`/runs/${encodeURIComponent(active.containerRunId)}/credentials`, request.url).toString()
        : request.url;
      const response = await this.#containerFetch(new Request(containerUrl, {
        method: "GET", signal,
      }));
      if (response.ok) {
        const ready = await readJsonObject(response, 4_096);
        const owner = recordField(ready, "owner");
        if (isRecord(owner) && owner.kind === active.owner.kind &&
          owner.id === active.owner.id &&
          ready.runnerRunId === (active.containerRunId ?? runnerRunId) &&
          ready.manifestDigest === active.manifestDigest &&
          ready.sequence === active.sequence) return;
        throw new Error("credential refresh readiness does not match active owner");
      }
      if (response.status !== 409) throw new Error("credential refresh readiness failed");
      await sleep(10);
    }
    throw new Error("credential refresh readiness timed out");
  }

  async #startContainerIfSupported(signal?: AbortSignal): Promise<void> {
    if (this.#localRunnerProxyUrl) return;
    const startAndWaitForPorts = (
      this as unknown as Partial<ContainerStartWaiter>
    ).startAndWaitForPorts;
    if (typeof startAndWaitForPorts !== "function") return;
    console.log("OpenTofu runner container start requested", {
      ports: [this.defaultPort],
      entrypoint: this.entrypoint,
      envNames: Object.keys(this.envVars).sort(),
    });
    await startAndWaitForPorts.call(
      this,
      [this.defaultPort],
      {
        instanceGetTimeoutMS: CONTAINER_START_TIMEOUT_MS,
        portReadyTimeoutMS: CONTAINER_PORT_READY_TIMEOUT_MS,
        waitInterval: CONTAINER_START_POLL_INTERVAL_MS,
        ...(signal ? { abort: signal } : {}),
      },
      {
        envVars: this.envVars,
        entrypoint: this.entrypoint,
      },
    );
  }

  async #shutdownContainerIfSupported(): Promise<void> {
    if (this.#localRunnerProxyUrl) return;
    const destroy = (this as unknown as Partial<ContainerDestroyer>).destroy;
    if (typeof destroy === "function") {
      try {
        await destroy.call(this);
        console.log("OpenTofu runner container destroy requested");
        return;
      } catch (error) {
        console.error("OpenTofu runner container destroy failed", {
          errorName: safeRunnerErrorName(error),
        });
      }
    }
    const stop = (this as unknown as Partial<ContainerStopper>).stop;
    if (typeof stop !== "function") return;
    try {
      await stop.call(this);
      console.log("OpenTofu runner container stop requested");
    } catch (error) {
      console.error("OpenTofu runner container stop failed", {
        errorName: safeRunnerErrorName(error),
      });
    }
  }

  async #ensureContainerReady(
    baseUrl: URL,
    signal?: AbortSignal,
  ): Promise<void> {
    const startedAt = monotonicNow();
    let lastError: unknown;
    for (let attempt = 1; attempt <= CONTAINER_READY_ATTEMPTS; attempt += 1) {
      try {
        signal?.throwIfAborted();
        await this.#startContainerIfSupported(signal);
        const response = await this.#containerFetch(
          new Request(containerHealthUrl(baseUrl), {
            method: "GET",
            ...(signal ? { signal } : {}),
          }),
        );
        if (!response.ok) {
          const failure = await readRunnerFailureDetail(
            response,
            this.#artifactLimits.failureDetail,
            signal,
          );
          throw new Error(
            `container health check failed: ${response.status}${failure ? ` (${failure})` : ""}`,
          );
        }
        this.#lastStartupSeconds ??=
          Math.max(0, monotonicNow() - startedAt) / 1000;
        return;
      } catch (error) {
        signal?.throwIfAborted();
        lastError = error;
        if (
          attempt >= CONTAINER_READY_ATTEMPTS ||
          !isContainerNotRunningError(error)
        ) {
          throw error;
        }
        console.warn(
          "OpenTofu runner container was not running after start; retrying",
          { attempt },
        );
        await abortableRunnerSleep(
          CONTAINER_START_POLL_INTERVAL_MS * attempt,
          signal,
        );
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error("container readiness failed");
  }

  async #containerFetchAfterReady(
    requestFactory: () => Request,
    baseUrl: URL,
  ): Promise<Response> {
    try {
      return await this.#containerFetch(requestFactory());
    } catch (error) {
      if (!isContainerNotRunningError(error)) throw error;
      console.warn(
        "OpenTofu runner container stopped before dispatch; restarting",
      );
      await this.#ensureContainerReady(baseUrl);
      return await this.#containerFetch(requestFactory());
    }
  }

  async #claimMutationPreparation(
    runId: string,
    action: RunnerMutationAction,
    requestPayload: unknown,
    request: Request,
  ): Promise<RunnerMutationAuthorityClaim> {
    let semanticDigest: string;
    try {
      semanticDigest = await runnerMutationSemanticDigest(
        runId,
        action,
        requestPayload,
        this.env,
      );
    } catch (error) {
      // Credential expiry/signature/context failures and malformed semantic
      // inputs are request rejection, not infrastructure retry authority. Do
      // not let their potentially secret-bearing detail reach the outer log.
      console.error("OpenTofu runner mutation authority rejected", {
        action,
        errorName: safeRunnerErrorName(error),
        redispatchBlocked: true,
      });
      return { kind: "blocked" };
    }
    // A Durable Object has one live isolate for this ID, so acquiring this
    // in-isolate owner before the first storage await closes concurrent claim
    // races. Durable storage below is the restart authority.
    if (this.#activeMutationPreparations.size > 0) {
      return { kind: "blocked" };
    }
    this.#activeMutationPreparations.set(semanticDigest, request);
    try {
      const existing = await this.ctx.storage.get<unknown>(
        RUNNER_MUTATION_AUTHORITY_STORAGE_KEY,
      );
      if (existing !== undefined) {
        const existingRecord = parseRunnerMutationDispatchRecord(existing);
        if (
          !existingRecord ||
          existingRecord.action !== action ||
          existingRecord.semanticDigest !== semanticDigest
        ) {
          this.#activeMutationPreparations.delete(semanticDigest);
          return { kind: "blocked" };
        }
        if (existingRecord.phase === "orphaned") {
          this.#activeMutationPreparations.delete(semanticDigest);
          return { kind: "blocked" };
        }
        if (existingRecord.phase !== "preparing") {
          this.#activeMutationPreparations.delete(semanticDigest);
          return { kind: "replay", record: existingRecord };
        }
        // A persisted `preparing` phase proves no provider dispatch authority
        // was granted. Resume it only after isolate recreation (the in-memory
        // owner is absent); the durable phase carries restart safety.
        return { kind: "preparing", record: existingRecord };
      }

      const record: RunnerMutationDispatchRecord = {
        kind: "takosumi.runner-mutation-dispatch@v2",
        action,
        semanticDigest,
        version: 1,
        fence: 1,
        phase: "preparing",
        redispatchBlocked: true,
      };
      await this.#writeMutationDispatchRecord(record);
      return { kind: "preparing", record };
    } catch (error) {
      this.#activeMutationPreparations.delete(semanticDigest);
      throw error;
    }
  }

  async #blockPreparedMutationWithExistingTarget(
    preparation: RunnerMutationDispatchRecord,
  ): Promise<Response> {
    try {
      // The target predates any recorded provider dispatch for these
      // semantics. Persist a distinct terminal phase so neither target removal
      // nor a later exact replay can turn it into provider/adoption authority.
      await this.#writeMutationDispatchRecord({
        ...preparation,
        phase: "orphaned",
      });
    } finally {
      this.#activeMutationPreparations.delete(preparation.semanticDigest);
    }
    return runnerMutationIndeterminateResponse(preparation.action);
  }

  /**
   * Classifies an object already occupying the mutation's allocated state
   * target before provider dispatch is authorized.
   *
   * The controller allocates `stateScope.stateRef` only for the ledger's next
   * generation. A protocol-written object at that slot may be a completed
   * external mutation whose Core ledger commit was interrupted. R2 metadata
   * alone cannot prove a different ApplyRun's target is disposable. Only this
   * exact ApplyRun may adopt the object after authenticating its existing
   * durable dispatch authority; every other claimant remains blocked without
   * deleting the state or its execution-evidence sidecar. A foreign object
   * without protocol metadata also remains blocked.
   */
  async #gateExistingStateTarget(
    scope: StateScope,
    action: RunnerMutationAction,
    applyRunId: string,
    rawOutputRef: string | undefined,
    preparation: RunnerMutationDispatchRecord,
    expectedLeaseToken?: string,
  ): Promise<Response | undefined> {
    const bucket = this.#r2State(applyRunId, scope, undefined, undefined, expectedLeaseToken);
    assertStateRefForScope(scope);
    const existing = await bucket.head(scope.stateRef);
    if (!existing) return undefined;
    const metadata = existing.customMetadata;
    const remnantRunId = metadata?.["takosumi-run-id"];
    const protocolRemnant =
      metadata?.["takosumi-logical-target-state-ref"] === scope.stateRef &&
      metadata?.["takosumi-generation"] === String(scope.generation) &&
      typeof remnantRunId === "string" &&
      remnantRunId.length > 0;
    if (!protocolRemnant) {
      return await this.#blockPreparedMutationWithExistingTarget(preparation);
    }
    if (remnantRunId === applyRunId) {
      try {
        const adopted = await this.#adoptCompletedStateMutationFromR2(
          applyRunId,
          scope,
          action,
          rawOutputRef,
        );
        if (adopted) return adopted;
      } catch {
        // An object that only claims this ApplyRun's identity fails the same
        // authentication a replay would; keep it fenced below.
      }
      return await this.#blockPreparedMutationWithExistingTarget(preparation);
    }
    return await this.#blockPreparedMutationWithExistingTarget(preparation);
  }

  async #markMutationDispatched(
    preparation: RunnerMutationDispatchRecord,
    admittedExecutionAuthority: AdmittedExecutionAuthority | undefined,
    request: Request,
  ): Promise<RunnerMutationDispatchRecord | undefined> {
    const current = parseRunnerMutationDispatchRecord(
      await this.ctx.storage.get<unknown>(
        RUNNER_MUTATION_AUTHORITY_STORAGE_KEY,
      ),
    );
    if (
      !current ||
      current.phase !== "preparing" ||
      current.action !== preparation.action ||
      current.semanticDigest !== preparation.semanticDigest
    ) {
      this.#activeMutationPreparations.delete(preparation.semanticDigest);
      return undefined;
    }
    const dispatched: RunnerMutationDispatchRecord = {
      ...current,
      ...(admittedExecutionAuthority ? { admittedExecutionAuthority } : {}),
      phase: "dispatched",
    };
    // Let observers defer takeover before the durable dispatch becomes visible.
    this.#activeMutationRelay = { request, semanticDigest: dispatched.semanticDigest };
    await this.#writeMutationDispatchRecord(dispatched);
    // The container may receive the mutation only after this redispatch
    // fence is durable, not merely buffered in the isolate.
    await this.ctx.storage.sync();
    this.#activeMutationPreparations.delete(preparation.semanticDigest);
    return dispatched;
  }

  /**
   * Removes a still-`preparing` mutation authority so the exact request may
   * claim it again. Only an ambiguous artifact acknowledgement (which Core
   * redelivers) or a caller that aborted its own request may use this; every
   * other pre-dispatch failure concludes `not_dispatched` instead.
   */
  async #releaseMutationPreparation(
    preparation: RunnerMutationDispatchRecord,
  ): Promise<void> {
    try {
      const current = parseRunnerMutationDispatchRecord(
        await this.ctx.storage.get<unknown>(
          RUNNER_MUTATION_AUTHORITY_STORAGE_KEY,
        ),
      );
      if (
        !current ||
        current.phase !== "preparing" ||
        current.action !== preparation.action ||
        current.semanticDigest !== preparation.semanticDigest
      ) {
        return;
      }
      // No provider dispatch was authorized, so both preparation records can
      // be removed and the exact request may safely retry. Issue both deletes
      // without an intervening await to keep the storage update atomic.
      const authorityDelete = this.ctx.storage.delete(
        RUNNER_MUTATION_AUTHORITY_STORAGE_KEY,
      );
      const evidenceDelete = this.ctx.storage.delete(
        `${RUNNER_MUTATION_DISPATCH_STORAGE_PREFIX}${preparation.semanticDigest}`,
      );
      await Promise.all([authorityDelete, evidenceDelete]);
    } finally {
      this.#activeMutationPreparations.delete(preparation.semanticDigest);
    }
  }

  /**
   * Durably concludes a still-`preparing` mutation whose request never
   * reached the container. The fixed authority moves to the terminal
   * `not_dispatched` phase instead of being deleted: Core records the Run as
   * never dispatched, so no later caller (for example a consumer that lost
   * its lease) may dispatch these semantics afterwards. Every replay answers
   * the same typed outcome. Resolves the concluded record only when this
   * call observed that exact `preparing` record and the terminal write is
   * durable; otherwise `undefined`, and the caller keeps the generic
   * possibly-dispatched failure (for example after a `dispatched` write whose
   * acknowledgement was lost).
   */
  async #concludeMutationNotDispatched(
    preparation: RunnerMutationDispatchRecord,
    error: unknown,
  ): Promise<RunnerMutationDispatchRecord | undefined> {
    try {
      const current = parseRunnerMutationDispatchRecord(
        await this.ctx.storage.get<unknown>(
          RUNNER_MUTATION_AUTHORITY_STORAGE_KEY,
        ),
      );
      if (
        !current ||
        current.phase !== "preparing" ||
        current.action !== preparation.action ||
        current.semanticDigest !== preparation.semanticDigest
      ) {
        return undefined;
      }
      const sizeLimit =
        error instanceof RunnerArtifactSizeLimitError ? error : undefined;
      const concluded: RunnerMutationDispatchRecord = {
        ...current,
        phase: "not_dispatched",
        notDispatched: {
          reason: safeRunnerFailureReason(error),
          ...(sizeLimit
            ? {
                sizeLimit: {
                  artifact: sizeLimit.artifact,
                  maxBytes: sizeLimit.maxBytes,
                  observedBytes: sizeLimit.observedBytes,
                },
              }
            : {}),
        },
      };
      await this.#writeMutationDispatchRecord(concluded);
      await this.ctx.storage.sync();
      return concluded;
    } catch {
      // The terminal phase may or may not be durable. Claim nothing; the
      // original failure keeps its possibly-dispatched envelope.
      return undefined;
    } finally {
      this.#activeMutationPreparations.delete(preparation.semanticDigest);
    }
  }

  async #writeMutationDispatchRecord(
    record: RunnerMutationDispatchRecord,
  ): Promise<void> {
    // Both puts are issued without an intervening await so Durable Object
    // storage coalesces them atomically. The fixed authority key fences request
    // digest drift; the digest-keyed entry is the exact durable evidence.
    const authorityWrite = this.ctx.storage.put(
      RUNNER_MUTATION_AUTHORITY_STORAGE_KEY,
      record,
    );
    const evidenceWrite = this.ctx.storage.put(
      `${RUNNER_MUTATION_DISPATCH_STORAGE_PREFIX}${record.semanticDigest}`,
      record,
    );
    await Promise.all([authorityWrite, evidenceWrite]);
  }

  async #dispatchMutationOnce(
    request: Request,
    record: RunnerMutationDispatchRecord,
  ): Promise<Response> {
    try {
      return await this.#containerFetch(request);
    } catch (error) {
      return await this.#recordMutationIndeterminate(record, error);
    }
  }

  async #recordMutationIndeterminate(
    record: RunnerMutationDispatchRecord,
    error: unknown,
  ): Promise<Response> {
    // Once containerFetch has been invoked, no transport exception proves that
    // provider execution did not happen. Never inspect or log its message: it
    // may contain materialized provider credentials.
    console.error("OpenTofu runner mutation outcome is indeterminate", {
      action: record.action,
      errorName: safeRunnerErrorName(error),
      redispatchBlocked: true,
    });
    try {
      await this.#writeMutationDispatchRecord({
        ...record,
        phase: "indeterminate",
      });
    } catch (storageError) {
      // The already-durable `dispatched` phase still blocks replay if this
      // evidence refinement is unavailable. Never log storage diagnostics.
      console.error(
        "OpenTofu runner mutation indeterminate evidence update failed",
        {
          action: record.action,
          errorName: safeRunnerErrorName(storageError),
          redispatchBlocked: true,
        },
      );
    }
    // The outcome is now durably terminal for this dispatch: redispatch stays
    // blocked forever and no later request consults the container for it. A
    // live container therefore holds no authority and only burns capacity, so
    // concluding the mutation owns shutting it down. A killed invocation can
    // still lose this cleanup; the replay branch above repeats it whenever the
    // same dispatch identity is touched again.
    await this.#shutdownContainerIfSupported();
    return runnerMutationIndeterminateResponse(record.action);
  }

  /**
   * Durably record the determined completion of one dispatched mutation.
   *
   * Called only after the state object, its execution-evidence sidecar, and
   * `current.json` are durable. The receipt is value-free and is written to the
   * same atomic pair of keys as the dispatch authority, so a reader either sees
   * the pre-dispatch phase or the completion — never a half-written claim.
   *
   * A storage failure here must not fail a mutation that already succeeded and
   * is already durable: the mutation response is still returned, the authority
   * simply keeps its `dispatched` phase, and convergence falls back to
   * authenticating the artifact directly (as it did before this receipt).
   */
  async #recordMutationCompletion(
    record: RunnerMutationDispatchRecord,
    receipt: RunnerMutationCompletionReceipt,
  ): Promise<void> {
    try {
      await this.#writeMutationDispatchRecord({
        ...record,
        phase: "completed",
        completion: receipt,
      });
    } catch (error) {
      console.error("OpenTofu runner mutation completion receipt failed", {
        action: record.action,
        errorName: safeRunnerErrorName(error),
        redispatchBlocked: true,
      });
    }
  }

  async #claimReleasePreparation(
    releaseRunId: string,
    requestPayload: unknown,
    originalLease?: StoredRunLease,
    parent?: StoredReleaseParent,
  ): Promise<RunnerReleaseAuthorityClaim> {
    let identity: {
      readonly applyRunId: string;
      readonly actionIds: readonly string[];
      readonly semanticDigest: string;
    };
    try {
      identity = await runnerReleaseSemanticIdentity(
        releaseRunId,
        requestPayload,
        this.env,
      );
    } catch (error) {
      console.error("OpenTofu runner release authority rejected", {
        action: "release",
        errorName: safeRunnerErrorName(error),
        redispatchBlocked: true,
      });
      return { kind: "blocked" };
    }
    if (this.#activeReleasePreparations.size > 0) {
      return { kind: "blocked" };
    }
    this.#activeReleasePreparations.add(identity.semanticDigest);
    try {
      const existing = await this.ctx.storage.get<unknown>(
        RUNNER_RELEASE_AUTHORITY_STORAGE_KEY,
      );
      if (existing !== undefined) {
        const record = parseRunnerReleaseDispatchRecord(existing);
        if (
          !record ||
          record.releaseRunId !== releaseRunId ||
          record.applyRunId !== identity.applyRunId ||
          !sameOrderedStrings(record.actionIds, identity.actionIds) ||
          record.semanticDigest !== identity.semanticDigest
        ) {
          this.#activeReleasePreparations.delete(identity.semanticDigest);
          return { kind: "blocked" };
        }
        if (record.phase !== "preparing") {
          this.#activeReleasePreparations.delete(identity.semanticDigest);
          return { kind: "replay", record };
        }
        if (storedServiceCompositionFromEnv(this.env)) {
          await assertStoredReleaseRunLease(this.env.TAKOSUMI_CONTROL_DB, originalLease, parent);
        }
        return { kind: "preparing", record };
      }

      if (storedServiceCompositionFromEnv(this.env)) {
        await assertStoredReleaseRunLease(this.env.TAKOSUMI_CONTROL_DB, originalLease, parent);
      }
      const record: RunnerReleaseDispatchRecord = {
        kind: "takosumi.runner-release-dispatch@v1",
        releaseRunId,
        applyRunId: identity.applyRunId,
        actionIds: identity.actionIds,
        semanticDigest: identity.semanticDigest,
        phase: "preparing",
        redispatchBlocked: true,
      };
      await this.#writeReleaseDispatchRecord(record);
      return { kind: "preparing", record };
    } catch (error) {
      this.#activeReleasePreparations.delete(identity.semanticDigest);
      throw error;
    }
  }

  async #markReleaseDispatched(
    preparation: RunnerReleaseDispatchRecord,
  ): Promise<RunnerReleaseDispatchRecord | undefined> {
    const current = parseRunnerReleaseDispatchRecord(
      await this.ctx.storage.get<unknown>(
        RUNNER_RELEASE_AUTHORITY_STORAGE_KEY,
      ),
    );
    if (
      !current ||
      current.phase !== "preparing" ||
      !sameReleaseDispatchIdentity(current, preparation)
    ) {
      this.#activeReleasePreparations.delete(preparation.semanticDigest);
      return undefined;
    }
    const dispatched: RunnerReleaseDispatchRecord = {
      ...current,
      phase: "dispatched",
    };
    await this.#writeReleaseDispatchRecord(dispatched);
    // Release commands may run only after this redispatch fence is durable.
    await this.ctx.storage.sync();
    this.#activeReleasePreparations.delete(preparation.semanticDigest);
    return dispatched;
  }

  async #releaseReleasePreparation(
    preparation: RunnerReleaseDispatchRecord,
  ): Promise<void> {
    try {
      const current = parseRunnerReleaseDispatchRecord(
        await this.ctx.storage.get<unknown>(
          RUNNER_RELEASE_AUTHORITY_STORAGE_KEY,
        ),
      );
      if (
        !current ||
        current.phase !== "preparing" ||
        !sameReleaseDispatchIdentity(current, preparation)
      ) {
        return;
      }
      const authorityDelete = this.ctx.storage.delete(
        RUNNER_RELEASE_AUTHORITY_STORAGE_KEY,
      );
      const evidenceDelete = this.ctx.storage.delete(
        `${RUNNER_RELEASE_DISPATCH_STORAGE_PREFIX}${preparation.semanticDigest}`,
      );
      await Promise.all([authorityDelete, evidenceDelete]);
    } finally {
      this.#activeReleasePreparations.delete(preparation.semanticDigest);
    }
  }

  async #writeReleaseDispatchRecord(
    record: RunnerReleaseDispatchRecord,
  ): Promise<void> {
    const authorityWrite = this.ctx.storage.put(
      RUNNER_RELEASE_AUTHORITY_STORAGE_KEY,
      record,
    );
    const evidenceWrite = this.ctx.storage.put(
      `${RUNNER_RELEASE_DISPATCH_STORAGE_PREFIX}${record.semanticDigest}`,
      record,
    );
    await Promise.all([authorityWrite, evidenceWrite]);
  }

  async #dispatchReleaseOnce(
    request: Request,
    record: RunnerReleaseDispatchRecord,
  ): Promise<Response> {
    try {
      return await this.#containerFetch(request);
    } catch (error) {
      return await this.#recordReleaseIndeterminate(record, error);
    }
  }

  async #completeReleaseDispatch(
    record: RunnerReleaseDispatchRecord,
    outcome: RunnerReleaseCompletedOutcome,
  ): Promise<Response | true | undefined> {
    try {
      const current = parseRunnerReleaseDispatchRecord(
        await this.ctx.storage.get<unknown>(
          RUNNER_RELEASE_AUTHORITY_STORAGE_KEY,
        ),
      );
      if (
        !current ||
        current.phase !== "dispatched" ||
        !sameReleaseDispatchIdentity(current, record)
      ) {
        return undefined;
      }
      await this.#writeReleaseDispatchRecord({
        ...current,
        phase: "completed",
        outcome,
      });
      return true;
    } catch (error) {
      return await this.#recordReleaseIndeterminate(record, error);
    }
  }

  async #recordReleaseIndeterminate(
    record: RunnerReleaseDispatchRecord,
    error: unknown,
  ): Promise<Response> {
    console.error("OpenTofu runner release outcome is indeterminate", {
      action: "release",
      errorName: safeRunnerErrorName(error),
      redispatchBlocked: true,
    });
    try {
      const current = parseRunnerReleaseDispatchRecord(
        await this.ctx.storage.get<unknown>(
          RUNNER_RELEASE_AUTHORITY_STORAGE_KEY,
        ),
      );
      if (current && sameReleaseDispatchIdentity(current, record)) {
        if (current.phase === "completed" && current.outcome) {
          return runnerCompletedReleaseResponse(current);
        }
        if (current.phase === "dispatched") {
          await this.#writeReleaseDispatchRecord({
            ...current,
            phase: "indeterminate",
          });
        }
      }
    } catch (storageError) {
      console.error(
        "OpenTofu runner release indeterminate evidence update failed",
        {
          action: "release",
          errorName: safeRunnerErrorName(storageError),
          redispatchBlocked: true,
        },
      );
    }
    return runnerReleaseIndeterminateResponse();
  }

  async #fetchWithDurablePlanArtifacts(request: Request): Promise<Response> {
    const originalLease = storedServiceCompositionFromEnv(this.env) ? readStoredRunLeaseHeader(request.headers.get(STORED_RUN_LEASE_HEADER)) : undefined;
    const url = new URL(request.url);
    if (url.pathname === "/runner-capabilities" && request.method === "GET") {
      // Owner-free probe of what this Runner image accepts (TASK-0118 P9.1-f):
      // a Worker allocates `apps/` Source archive keys only after its image
      // advertised that capability. Nothing is dispatched or written.
      await this.#ensureContainerReady(url);
      const health = await this.#containerFetch(new Request(containerHealthUrl(url), { method: "GET" }));
      if (!health.ok) return Response.json({ error: "runner capability probe failed" }, { status: 503 });
      const payload = await health.json().catch(() => undefined) as unknown;
      const capabilities = isRecord(payload) && Array.isArray(payload.capabilities)
        ? payload.capabilities.filter((value): value is string => typeof value === "string")
        : [];
      return Response.json({ capabilities });
    }
    if (url.pathname === "/capabilities" && request.method === "GET") {
      const ownerKind = url.searchParams.get("ownerKind");
      const ownerId = url.searchParams.get("ownerId")?.trim();
      const runnerRunId = url.searchParams.get("runnerRunId")?.trim();
      if (
        (ownerKind !== "plan" && ownerKind !== "apply") || !ownerId || !runnerRunId ||
        (ownerKind === "plan" && ownerId !== runnerRunId)
      ) return Response.json({ error: "credential refresh owner required" }, { status: 400 });
      await this.#ensureContainerReady(url);
      const health = await this.#containerFetch(
        new Request(containerHealthUrl(url), { method: "GET" }),
      );
      if (!health.ok) return Response.json({ error: "runner capability probe failed" }, { status: 503 });
      const payload = await health.json().catch(() => undefined) as unknown;
      const capabilities = isRecord(payload) && Array.isArray(payload.capabilities)
        ? payload.capabilities.filter((value): value is string => typeof value === "string")
        : [];
      return Response.json({ owner: { kind: ownerKind, id: ownerId }, runnerRunId, capabilities });
    }
    const refreshMatch = /^\/runs\/([^/]+)\/credentials$/.exec(url.pathname);
    if (refreshMatch && request.method === "GET") {
      const runnerRunId = decodeURIComponent(refreshMatch[1]!);
      const active = this.#activeCredentialRefreshClaims.get(runnerRunId);
      if (active?.containerRunId) {
        if (active.poisoned || active.signal?.aborted) {
          return Response.json({ error: "credential refresh is not active" }, { status: 409 });
        }
        const containerUrl = new URL(
          `/runs/${encodeURIComponent(active.containerRunId)}/credentials`, request.url,
        ).toString();
        const response = await this.#containerFetch(new Request(containerUrl, { method: "GET" }));
        if (!response.ok) return Response.json({ error: "credential refresh is not active" }, { status: 409 });
        const ready = await readJsonObject(response, 4_096).catch(() => undefined);
        const owner = isRecord(ready) ? recordField(ready, "owner") : undefined;
        if (!isRecord(ready) || !isRecord(owner) ||
          owner.kind !== active.owner.kind || owner.id !== active.owner.id ||
          ready.runnerRunId !== active.containerRunId ||
          ready.manifestDigest !== active.manifestDigest ||
          ready.sequence !== active.sequence) {
          return Response.json({ error: "credential refresh is not active" }, { status: 409 });
        }
        return Response.json({ owner: active.owner, runnerRunId,
          manifestDigest: active.manifestDigest, sequence: active.sequence });
      }
    }
    if (refreshMatch && request.method === "PUT") {
      return await this.#forwardCredentialRefresh(
        decodeURIComponent(refreshMatch[1]!),
        request,
      );
    }
    const privateFileRefreshMatch = /^\/runs\/([^/]+)\/private-run-files$/.exec(url.pathname);
    if (privateFileRefreshMatch && request.method === "GET") {
      const runnerRunId = decodeURIComponent(privateFileRefreshMatch[1]!);
      const active = this.#activePrivateRunFileRefreshClaims.get(runnerRunId);
      if (!active) {
        return Response.json({ error: "private Run file refresh is not active" }, { status: 409 });
      }
      if (active) {
        if (!active.containerStarted || active.poisoned || active.signal?.aborted) {
          return Response.json({ error: "private Run file refresh is not active" }, { status: 409 });
        }
        const response = await this.#containerFetch(request);
        if (!response.ok) return Response.json({ error: "private Run file refresh is not active" }, { status: 409 });
        const ready = await readJsonObject(response, 4_096).catch(() => undefined);
        const owner = isRecord(ready) ? recordField(ready, "owner") : undefined;
        if (!isRecord(ready) || !isRecord(owner) ||
          owner.kind !== active.owner.kind || owner.id !== active.owner.id ||
          ready.runnerRunId !== runnerRunId ||
          ready.manifestDigest !== active.manifestDigest ||
          ready.sequence !== active.sequence) {
          return Response.json({ error: "private Run file refresh is not active" }, { status: 409 });
        }
        return Response.json({ owner: active.owner, runnerRunId,
          manifestDigest: active.manifestDigest, sequence: active.sequence });
      }
    }
    if (privateFileRefreshMatch && request.method === "PUT") {
      return await this.#forwardPrivateRunFileRefresh(
        decodeURIComponent(privateFileRefreshMatch[1]!), request,
      );
    }
    const match = /^\/runs\/([^/]+)$/.exec(url.pathname);
    if (!match || request.method !== "POST") {
      return await this.#containerFetch(request);
    }
    const runId = decodeURIComponent(match[1]!);
    // The caller's invocation deadline, if its host has a wall-time limit.
    // Transport metadata only: never part of the run body or its identity.
    const runDeadlineAt = parseRunDeadlineAt(
      request.headers.get(RUN_DEADLINE_AT_HEADER),
    );
    const assertDispatchBudget = (minimumMs: number): void => {
      if (
        runDeadlineAt !== undefined &&
        runDeadlineAt - Date.now() < minimumMs
      ) {
        throw new RunnerRunDeadlineExceededError();
      }
    };
    const inputRestoreReadinessStartedAt = monotonicNow();
    const bodyText = await request.text();
    const envelope = parseRunEnvelope(bodyText);
    if ((envelope.action === "plan" || envelope.action === "apply" || envelope.action === "destroy") &&
      hasRetiredDependencyInputs(envelope.request)) {
      return Response.json({
        status: "failed", errorCode: "dependency_retired", retryable: false,
        phase: envelope.action,
      }, { status: 409 });
    }
    const releaseActivation = envelope.action === "release" ? recordField(envelope.request, "activation") : undefined;
    const releaseParent = releaseActivation ? Object.freeze({
      applyRunId: stringField(releaseActivation, "applyRunId") ?? "",
      workspaceId: stringField(releaseActivation, "workspaceId") ?? "",
      capsuleId: stringField(releaseActivation, "capsuleId") ?? "",
    }) : undefined;
    if (storedServiceCompositionFromEnv(this.env) && ["plan", "apply", "destroy", "source_sync", "restore"].includes(envelope.action ?? "")) {
      const canonicalRunId = isRunnerMutationAction(envelope.action) ? parseApplyRunId(envelope.request) : runId;
      if (!originalLease || originalLease.runId !== canonicalRunId) throw new Error("stored service dispatch lease is unavailable");
      await assertStoredRunLease(this.env.TAKOSUMI_CONTROL_DB, originalLease);
    }
    // Source-sync runs (LANE M1) never touch OpenTofu state; they run, leave the
    // archive on the container, and the DO pulls + persists it to R2_SOURCE.
    if (isSourceSyncEnvelope(envelope)) {
      await this.#ensureContainerReady(url);
      return await this.#fetchWithSourceArchive(runId, request, bodyText, originalLease?.leaseToken);
    }
    if (envelope.action === "restore") {
      const stateScope = parseStateScope(envelope.request);
      const restoreState = parseRestoreState(envelope.request);
      if (!stateScope || !restoreState) {
        throw new Error("restore requires stateScope and restoreState");
      }
      return await this.#restoreStateGeneration(
        runId,
        stateScope,
        restoreState,
        request.signal,
        originalLease?.leaseToken,
      );
    }
    // M2: when the dispatch carries an environment-scoped state location, route
    // state through R2_STATE (encrypted at rest, spec keys); otherwise fall back
    // to the legacy R2_ARTIFACTS state path so older jobs/tests keep working.
    const stateScope = parseStateScope(envelope.request);
    const rawOutputRef = parseRawOutputRef(envelope.request);
    const stateAdoption = parseStateAdoption(envelope.request);
    const applyRunId = parseApplyRunId(envelope.request);
    if (storedServiceCompositionFromEnv(this.env) && isRunnerMutationAction(envelope.action) && !stateScope) {
      throw new Error("stored service custody requires a canonical Run state allocation");
    }
    if (stateAdoption && !stateScope) {
      throw new Error("stateAdoption requires a Resource stateScope");
    }
    const sourceArchive = parseSourceArchiveRestore(envelope.request);
    const credentialRefreshOwner = envelope.action === "plan"
      ? { kind: "plan" as const, id: runId }
      : applyRunId
        ? { kind: "apply" as const, id: applyRunId }
        : undefined;
    const privateFileRefreshClaim = await privateRunFileRefreshClaim(
      envelope.action === "plan"
        ? { kind: "plan", id: runId }
        : applyRunId ? { kind: "apply", id: applyRunId } : undefined,
      runId,
      envelope.action,
      envelope.request,
    );
    const credentialRunnerRunId = privateFileRefreshClaim && isRunnerMutationAction(envelope.action)
      ? stringField(recordField(envelope.request, "planRun") ?? {}, "id") ?? runId
      : runId;
    const credentialRefreshClaim = await renewableCredentialRefreshClaim(
      credentialRefreshOwner,
      credentialRunnerRunId,
      envelope.action,
      envelope.request,
    );
    const stateKeys = stateScope
      ? []
      : await stateArtifactKeys(envelope.request);
    if (isRunnerMutationAction(envelope.action) && stateScope) {
      if (envelope.action === "apply" && !rawOutputRef) {
        throw new Error("apply with stateScope requires rawOutputRef");
      }
      if (!applyRunId) {
        throw new Error(
          `${envelope.action} with stateScope requires the canonical applyRun.id`,
        );
      }
      if (rawOutputRef) {
        assertRawOutputRefForScope(stateScope, applyRunId, rawOutputRef);
      }
    }
    let dispatchBody: string | undefined;
    const dispatchRequest = () => {
      if (dispatchBody === undefined) {
        const active = this.#activeCredentialRefreshClaims.get(credentialRunnerRunId);
        const privateFiles = this.#activePrivateRunFileRefreshClaims.get(runId);
        let updated = false;
        if (active && active.signal === request.signal) {
          const credentials = recordField(envelope.request, "credentials");
          if (!isRecord(credentials) || !isRecord(credentials.env) ||
            !Array.isArray(credentials.renewable)) {
            throw new Error("renewable dispatch projection is unavailable");
          }
          for (const descriptor of credentials.renewable) {
            if (!isRecord(descriptor)) throw new Error("renewable dispatch descriptor is invalid");
            const staged = active.staged?.get(descriptor.sourceEnvName as string);
            if (staged) {
              credentials.env[descriptor.sourceEnvName as string] = staged.value;
              descriptor.expiresAt = staged.expiresAt;
            }
          }
          credentials.refreshSequence = active.sequence;
          active.containerStarted = true;
          active.staged?.clear();
          updated = true;
        }
        if (privateFiles && privateFiles.signal === request.signal) {
          if (!isRecord(envelope.request) || !Array.isArray(envelope.request.privateRunFiles)) {
            throw new Error("private Run file dispatch projection is unavailable");
          }
          if (privateFiles.staged) envelope.request.privateRunFiles = privateFiles.staged;
          privateFiles.containerStarted = true;
          privateFiles.staged = undefined;
          updated = true;
        }
        dispatchBody = updated ? JSON.stringify(envelope) : bodyText;
      }
      const headers = runnerRequestHeaders(request);
      if (runDeadlineAt !== undefined) {
        // Relative, computed at the moment of forwarding: the container never
        // compares its clock with this one.
        headers.set(
          RUNNER_RUN_BUDGET_MS_HEADER,
          String(Math.max(0, Math.floor(runDeadlineAt - Date.now()))),
        );
      }
      const privateFiles = this.#activePrivateRunFileRefreshClaims.get(runId);
      if (privateFiles?.signal === request.signal) {
        headers.set(PRIVATE_RUN_FILE_REFRESH_SEQUENCE_HEADER, String(privateFiles.sequence));
      }
      return new Request(request.url, {
        method: request.method,
        headers,
        body: dispatchBody,
        signal: request.signal,
      });
    };
    let mutationPreparation: RunnerMutationDispatchRecord | undefined;
    let mutationDispatch: RunnerMutationDispatchRecord | undefined;
    let mutationRequest: Request | undefined;
    let releasePreparation: RunnerReleaseDispatchRecord | undefined;
    let releaseDispatch: RunnerReleaseDispatchRecord | undefined;
    let releaseRequest: Request | undefined;
    let admittedExecutionAuthority: AdmittedExecutionAuthority | undefined;
    if (isRunnerMutationAction(envelope.action)) {
      if (stateScope) {
        admittedExecutionAuthority = parseAdmittedExecutionAuthority(
          recordField(envelope.request, "executionEvidenceAuthority"),
        );
        if (!admittedExecutionAuthority) {
          return runnerMutationIndeterminateResponse(envelope.action);
        }
      }
      const claim = await this.#claimMutationPreparation(
        runId,
        envelope.action,
        envelope.request,
        request,
      );
      if (claim.kind === "blocked") {
        return runnerMutationIndeterminateResponse(envelope.action);
      }
      if (claim.kind === "replay") {
        // Preparation already failed before dispatch for these exact
        // semantics. Answer the same typed outcome; never dispatch them.
        if (claim.record.phase === "not_dispatched") {
          return runnerMutationNotDispatchedResponse(claim.record);
        }
        // A completed state/output target is only adoptable after the current
        // credential has been freshly verified and the exact stable semantic
        // digest matches the durable dispatch authority.
        //
        // When that authority carries a completion receipt, the receipt is the
        // adoption predicate: it must name this reply's exact run, action,
        // generation, state target, and raw-output coordinate. A `completed`
        // record can never reach this branch without a parsed receipt, and a
        // receipt that does not describe this reply fails closed exactly like an
        // unrecorded dispatch.
        const completion = claim.record.completion;
        const adopted =
          stateScope &&
          applyRunId &&
          completionMatchesMutationReply(completion, {
            applyRunId,
            action: envelope.action,
            stateGeneration: stateScope.generation,
            stateRef: stateScope.stateRef,
            rawOutputRef,
          })
            ? await this.#adoptCompletedStateMutationFromR2(
                applyRunId,
                stateScope,
                envelope.action,
                rawOutputRef,
                originalLease?.leaseToken,
                completion ? {
                  receipt: completion,
                  admittedExecutionAuthority: claim.record.admittedExecutionAuthority,
                } : undefined,
              ).catch((error: unknown) => {
                if (completion) return undefined;
                throw error;
              })
            : undefined;
        // A durably terminal mutation has no live container left to serve: the
        // dispatch is fenced forever and every later read is answered from R2.
        // Re-assert that here, because the invocation that concluded the
        // mutation may have been killed before its own cleanup ran (a lost
        // caller), which is how a runner container survives its run today.
        if (
          claim.record.phase === "completed" ||
          claim.record.phase === "indeterminate"
        ) {
          await this.#shutdownContainerIfSupported();
        }
        return adopted ?? runnerMutationIndeterminateResponse(envelope.action);
      }
      mutationPreparation = claim.record;
      if (credentialRefreshClaim) {
        this.#activeCredentialRefreshClaims.set(credentialRunnerRunId, {
          ...credentialRefreshClaim,
          ...(credentialRunnerRunId !== runId ? { containerRunId: runId } : {}),
          semanticDigest: mutationPreparation.semanticDigest,
          signal: request.signal,
          staged: new Map(),
        });
      }
      if (privateFileRefreshClaim) {
        this.#activePrivateRunFileRefreshClaims.set(runId, {
          ...privateFileRefreshClaim,
          semanticDigest: mutationPreparation.semanticDigest,
          signal: request.signal,
        });
      }
      if (stateScope) {
        const gated = await this.#gateExistingStateTarget(
          stateScope,
          envelope.action,
          applyRunId!,
          rawOutputRef,
          mutationPreparation,
          originalLease?.leaseToken,
        );
        if (gated) return gated;
      }
    }
    if (envelope.action === "release") {
      const claim = await this.#claimReleasePreparation(
        runId,
        envelope.request,
        originalLease,
        releaseParent,
      );
      if (claim.kind === "blocked") {
        return runnerReleaseIndeterminateResponse();
      }
      if (claim.kind === "replay") {
        return claim.record.phase === "completed" && claim.record.outcome
          ? runnerCompletedReleaseResponse(claim.record)
          : runnerReleaseIndeterminateResponse();
      }
      releasePreparation = claim.record;
    }
    if (credentialRefreshClaim && envelope.action === "plan") {
      if (this.#activeCredentialRefreshClaims.has(runId)) {
        throw new Error("renewable Plan owner is already active");
      }
      this.#activeCredentialRefreshClaims.set(runId, {
        ...credentialRefreshClaim,
        signal: request.signal,
        staged: new Map(),
      });
    }
    if (privateFileRefreshClaim && envelope.action === "plan") {
      if (this.#activePrivateRunFileRefreshClaims.has(runId)) {
        throw new Error("private Run file Plan owner is already active");
      }
      this.#activePrivateRunFileRefreshClaims.set(runId, {
        ...privateFileRefreshClaim,
        signal: request.signal,
      });
    }
    try {
      let restoredPlan: { readonly bytes: Uint8Array; readonly digest: string } | undefined;
      let canonicalStateMetadata = ABSENT_OPENTOFU_STATE_METADATA;
      // M2: restore the snapshotted source tree into the container before any
      // build/plan phase (mirrors the plan-artifact restore protocol).
      if (sourceArchive) {
        await this.#restoreSourceArchive(
          runId,
          sourceArchive,
          url,
          request.signal,
        );
      }
      if (envelope.action === "apply" || envelope.action === "destroy") {
        const savedPlanRunId = privateFileRefreshClaim
          ? stringField(recordField(envelope.request, "planRun") ?? {}, "id")
          : runId;
        if (!savedPlanRunId) throw new Error("saved Plan origin is missing");
        restoredPlan = await this.#restorePlanArtifact(
          runId, envelope.request, url,
          privateFileRefreshClaim ? savedPlanRunId : undefined,
        );
        await this.#verifyReviewedProviderLockfileWithoutRestore(
          savedPlanRunId,
          envelope.request,
        );
      }
      if (stateScope) {
        canonicalStateMetadata = await this.#restoreStateFromR2State(
          runId,
          stateScope,
          url,
          envelope.action,
          stateAdoption,
        );
      } else if (stateKeys.length > 0) {
        canonicalStateMetadata = await this.#restoreStateArtifact(
          runId, stateKeys, url,
        ) ?? ABSENT_OPENTOFU_STATE_METADATA;
      }
      await this.#ensureContainerReady(url);
      if (mutationPreparation) {
        if (!restoredPlan) {
          throw new Error("OpenTofu saved Plan metadata is unavailable");
        }
        const planStateMetadata = await this.#readSavedPlanMetadata(
          runId, url, restoredPlan,
        );
        assertSavedPlanMatchesState(planStateMetadata, canonicalStateMetadata);
        // Preflight cancellation before advancing the durable phase. Snapshot
        // renewable material after that await so preparation updates are not lost.
        // An already-aborted request is a provable pre-dispatch failure.
        if (request.signal.aborted) {
          throw request.signal.reason instanceof Error
            ? request.signal.reason
            : new DOMException(
                "OpenTofu runner mutation was aborted before dispatch",
                "AbortError",
              );
        }
        // A mutation that cannot finish before its caller's deadline is
        // refused here, while it provably never reached a provider, instead
        // of being dispatched and cut off with its caller.
        assertDispatchBudget(RUNNER_MIN_EXECUTION_DISPATCH_BUDGET_MS);
        mutationDispatch = await this.#markMutationDispatched(
          mutationPreparation,
          admittedExecutionAuthority,
          request,
        );
        if (!mutationDispatch) {
          return runnerMutationIndeterminateResponse(
            mutationPreparation.action,
          );
        }
        mutationRequest = dispatchRequest();
      }
      if (releasePreparation) {
        releaseRequest = dispatchRequest();
        if (releaseRequest.signal.aborted) {
          throw releaseRequest.signal.reason instanceof Error
            ? releaseRequest.signal.reason
            : new DOMException(
                "OpenTofu runner release was aborted before dispatch",
                "AbortError",
              );
        }
        assertDispatchBudget(RUNNER_MIN_RELEASE_DISPATCH_BUDGET_MS);
        releaseDispatch =
          await this.#markReleaseDispatched(releasePreparation);
        if (!releaseDispatch) {
          return runnerReleaseIndeterminateResponse();
        }
      }
    } catch (error) {
      let notDispatched: RunnerMutationDispatchRecord | undefined;
      if (mutationPreparation && !mutationDispatch) {
        if (
          error instanceof RunnerArtifactRelayInfrastructureError ||
          error instanceof RunnerRunDeadlineExceededError ||
          request.signal.aborted
        ) {
          // A retryable 503 makes Core redeliver this exact ApplyRun, and a
          // caller that aborted its own request (for example on lease loss)
          // records nothing from this answer while a takeover owner of the
          // same ApplyRun continues it. Both must be able to claim the same
          // semantics again. The decision follows the caller's signal, not
          // the error type: an internal AbortError while the caller is still
          // connected is an ordinary pre-dispatch failure.
          await this.#releaseMutationPreparation(mutationPreparation);
        } else {
          // The container never received the mutating request. Fence these
          // semantics terminally and answer a typed outcome instead of the
          // generic relay failure, which Core must treat as possibly
          // dispatched.
          notDispatched = await this.#concludeMutationNotDispatched(
            mutationPreparation,
            error,
          );
        }
      }
      if (releasePreparation && !releaseDispatch) {
        await this.#releaseReleasePreparation(releasePreparation);
      }
      if (notDispatched) {
        console.error("OpenTofu runner mutation failed before dispatch", {
          action: notDispatched.action,
          reason: notDispatched.notDispatched?.reason,
          errorName: safeRunnerErrorName(error),
        });
        return runnerMutationNotDispatchedResponse(notDispatched);
      }
      throw error;
    }

    const doInputRestoreReadinessMs = elapsedMilliseconds(
      inputRestoreReadinessStartedAt,
    );
    const containerExecutionResponseBufferStartedAt = monotonicNow();
    let unboundedRunnerResponse: Response;
    if (mutationDispatch && mutationRequest) {
      unboundedRunnerResponse = await this.#dispatchMutationOnce(
        mutationRequest,
        mutationDispatch,
      );
    } else if (releaseDispatch && releaseRequest) {
      // The dispatched fence's put/sync awaited above may race a takeover.
      // Refuse a stale original claim at the last read before command POST;
      // keep that durable fence even though no command was sent in this path.
      if (storedServiceCompositionFromEnv(this.env)) {
        try {
          await assertStoredReleaseRunLease(this.env.TAKOSUMI_CONTROL_DB, originalLease, releaseParent);
          // The new D1 await can consume the original deadline or outlive
          // cancellation. Refresh control and relative budget after it; the
          // already durable dispatched fence cannot be released on refusal.
          if (request.signal.aborted) {
            throw request.signal.reason instanceof Error
              ? request.signal.reason
              : new DOMException("OpenTofu runner release was aborted before dispatch", "AbortError");
          }
          assertDispatchBudget(RUNNER_MIN_RELEASE_DISPATCH_BUDGET_MS);
          releaseRequest = dispatchRequest();
        } catch (error) {
          return await this.#recordReleaseIndeterminate(releaseDispatch, error);
        }
      }
      unboundedRunnerResponse = await this.#dispatchReleaseOnce(
        releaseRequest,
        releaseDispatch,
      );
    } else {
      // Checked for every attempt, including the one after a container
      // restart, so a late re-dispatch is refused like a late first one.
      unboundedRunnerResponse = await this.#containerFetchAfterReady(
        () => {
          assertDispatchBudget(RUNNER_MIN_EXECUTION_DISPATCH_BUDGET_MS);
          return dispatchRequest();
        },
        url,
      );
    }
    // Bound every container result before any state/plan persistence. This also
    // covers legacy state paths that do not otherwise parse the JSON payload.
    let runnerResponse: Response;
    try {
      runnerResponse = await bufferedResponse(
        unboundedRunnerResponse,
        this.#artifactLimits.runnerResponse,
      );
    } catch (error) {
      if (releaseDispatch) {
        return await this.#recordReleaseIndeterminate(releaseDispatch, error);
      }
      if (
        mutationDispatch &&
        !(error instanceof RunnerArtifactSizeLimitError)
      ) {
        return await this.#recordMutationIndeterminate(mutationDispatch, error);
      }
      throw error;
    }
    const doContainerExecutionResponseBufferMs = elapsedMilliseconds(
      containerExecutionResponseBufferStartedAt,
    );
    if (
      releaseDispatch &&
      runnerResponse.headers.get(RUNNER_MUTATION_INDETERMINATE_HEADER) === "1"
    ) {
      return runnerResponse;
    }
    if (releaseDispatch) {
      let outcome: RunnerReleaseCompletedOutcome;
      try {
        outcome = releaseCompletedOutcome(
          await readJsonObject(
            runnerResponse.clone(),
            this.#artifactLimits.runnerResponse,
          ),
          releaseDispatch,
        );
      } catch (error) {
        return await this.#recordReleaseIndeterminate(releaseDispatch, error);
      }
      const completion = await this.#completeReleaseDispatch(
        releaseDispatch,
        outcome,
      );
      if (completion instanceof Response) return completion;
      if (completion !== true) {
        return await this.#recordReleaseIndeterminate(
          releaseDispatch,
          new Error("release completion authority changed before commit"),
        );
      }
    }
    const providerExecutionFailed =
      (envelope.action === "apply" || envelope.action === "destroy") &&
      !runnerResponse.ok &&
      runnerProviderExecutionFailed(
        await readJsonObject(
          runnerResponse.clone(),
          this.#artifactLimits.runnerResponse,
        ),
      );
    if (
      (envelope.action === "apply" || envelope.action === "destroy") &&
      (runnerResponse.ok || providerExecutionFailed)
    ) {
      if (stateScope) {
        return await this.#persistStateToR2State(
          runId,
          applyRunId!,
          envelope.request,
          stateScope,
          url,
          runnerResponse,
          envelope.action,
          rawOutputRef,
          providerExecutionFailed,
          mutationDispatch!,
          originalLease?.leaseToken,
        );
      }
      if (runnerResponse.ok && stateKeys.length > 0) {
        const indeterminate = await this.#persistStateArtifact(
          runId,
          stateKeys,
          url,
          envelope.request,
          envelope.action,
          await readJsonObject(
            runnerResponse.clone(),
            this.#artifactLimits.runnerResponse,
          ),
          mutationDispatch!,
        );
        if (indeterminate) return indeterminate;
      }
    }
    if (envelope.action !== "plan" || !runnerResponse.ok) {
      if (!runnerResponse.ok) {
        return await normalizeRunnerFailureResponse(
          runnerResponse,
          envelope.action,
          this.#artifactLimits.runnerResponse,
          releaseDispatch?.actionIds,
        );
      }
      return runnerResponse;
    }
    return await this.#persistPlanArtifact(
      runId,
      runnerResponse,
      url,
      stateScope,
      {
        doInputRestoreReadinessMs,
        doContainerExecutionResponseBufferMs,
      },
      originalLease?.leaseToken,
    );
  }

  #stateCrypto(): StateArtifactCrypto {
    this.#stateCryptoInstance ??= StateArtifactCrypto.fromEnv(
      this.env as unknown as Record<string, string | undefined>,
    );
    return this.#stateCryptoInstance;
  }

  #r2State(
    runId?: string,
    scope?: StateScope,
    restoreStageRef?: string,
    restoreCleanup?: { readonly runId: string; readonly scopeKey: string; readonly stateRef: string },
    expectedLeaseToken?: string,
  ): NonNullable<CloudflareWorkerEnv["R2_STATE"]> {
    const bucket = this.env.R2_STATE;
    if (!bucket) {
      throw new Error("R2_STATE binding is not configured for state objects");
    }
    const composition = storedServiceCompositionFromEnv(this.env);
    if (composition) return runnerStoredServiceBucket(bucket, composition, this.env.TAKOSUMI_CONTROL_DB, { bucketRole: "state", runId, scope, restoreStageRef, restoreCleanup, expectedLeaseToken });
    // An `apps/{cap}` state key is measured for its Capsule, read from the key
    // Core allocated from the persisted root (TASK-0118 P9.1-f). Until 9B the
    // host contract also needs a Workspace scope: the Capsule's frozen
    // scopeRef, never its live Workspace id.
    return artifactStorageUsageBucket(bucket, this.env.TAKOSUMI_ARTIFACT_STORAGE_USAGE, {
      maxCiphertextBytes: maxStateArtifactCiphertextBytes(this.#artifactLimits.state),
      resolveAppScope: async (capsuleId) => {
        const database = this.env.TAKOSUMI_CONTROL_DB;
        if (!database) return undefined;
        try {
          return await storedCapsuleScope(database, capsuleId);
        } catch {
          // Unknown scope is unknown custody: never meter under caller metadata.
          return undefined;
        }
      },
    });
  }

  #storedBucket(role: Exclude<StoredBucketRole, "state" | "backups">, runId?: string, scope?: StateScope, expectedLeaseToken?: string): R2Bucket {
    const bucket = role === "artifacts" ? this.env.R2_ARTIFACTS : this.env.R2_SOURCE;
    if (!bucket) throw new Error("R2 storage binding is not configured");
    return runnerStoredServiceBucket(bucket, storedServiceCompositionFromEnv(this.env), this.env.TAKOSUMI_CONTROL_DB, { bucketRole: role, runId, scope, expectedLeaseToken });
  }

  // Source-sync relay: dispatch the run to the container, then on success pull
  // the deterministic source archive and persist it to R2_SOURCE under the
  // host-allocated archiveRef the runner echoes back. Mirrors the tfplan pull-then-persist
  // protocol but writes to the dedicated source bucket and never touches state.
  async #fetchWithSourceArchive(
    runId: string,
    request: Request,
    bodyText: string,
    expectedLeaseToken?: string,
  ): Promise<Response> {
    const url = new URL(request.url);
    const envelope = parseRunEnvelope(bodyText);
    const requestedArchiveRef = sourceSyncArchiveRef(envelope.request);
    const reuseSnapshot = parseReusableSourceSnapshot(envelope.request);
    const runnerResponse = await this.#containerFetchAfterReady(
      () =>
        new Request(request.url, {
          method: request.method,
          headers: runnerRequestHeaders(request),
          body: bodyText,
          signal: request.signal,
        }),
      url,
    );
    if (!runnerResponse.ok) {
      return await normalizeRunnerFailureResponse(
        runnerResponse,
        envelope.action,
        this.#artifactLimits.runnerResponse,
      );
    }
    const payload = await readJsonObject(
      runnerResponse,
      this.#artifactLimits.runnerResponse,
    );
    const archive = recordField(payload, "sourceArchive");
    if (archive && stringField(archive, "kind") === "object-storage") {
      await this.#verifyReusedSourceArchive(payload, archive, reuseSnapshot);
      return jsonResponse(payload, runnerResponse.status);
    }
    if (!archive || stringField(archive, "kind") !== "runner-local") {
      return jsonResponse(payload, runnerResponse.status);
    }
    const archiveRef = requiredStringField(archive, "ref");
    assertSafeSourceArchiveKey(archiveRef);
    if (archiveRef !== requestedArchiveRef) {
      throw new Error("source archive ref does not match request");
    }
    const bucket = this.env.R2_SOURCE ? this.#storedBucket("source", runId, undefined, expectedLeaseToken) : undefined;
    if (!bucket) {
      throw new Error(
        "R2_SOURCE binding is not configured for source archives",
      );
    }
    const archiveResponse = await this.#containerFetch(
      new Request(sourceArchiveUrl(url, runId), { method: "GET" }),
    );
    if (!archiveResponse.ok) {
      throw new Error(
        `container source archive fetch failed: ${archiveResponse.status}`,
      );
    }
    const bytes = await readBoundedResponseBytes(
      archiveResponse,
      "source_archive",
      this.#artifactLimits.sourceArchive,
    );
    const digest = await digestBytes(bytes);
    const expectedDigest = stringField(archive, "digest");
    if (expectedDigest && expectedDigest !== digest) {
      throw new Error(`source archive digest mismatch: ${digest}`);
    }
    const stored = await putR2ObjectWithRetry(
      bucket,
      archiveRef,
      bytes,
      {
        httpMetadata: { contentType: SOURCE_ARCHIVE_CONTENT_TYPE },
        customMetadata: {
          "takosumi-run-id": runId,
          "takosumi-digest": digest,
        },
      },
      "source archive",
    );
    return jsonResponse(
      {
        ...payload,
        // The host adapter prefers these fields over sourceArchive. Bind both
        // representations to the object we validated and persisted.
        archiveRef,
        archiveDigest: digest,
        archiveSizeBytes: stored.size,
        sourceArchive: {
          kind: "object-storage",
          ref: archiveRef,
          digest,
          contentType: SOURCE_ARCHIVE_CONTENT_TYPE,
          sizeBytes: stored.size,
          createdAt: Date.now(),
        },
      },
      runnerResponse.status,
    );
  }

  async #verifyReusedSourceArchive(
    payload: Record<string, unknown>,
    archive: Record<string, unknown>,
    reuseSnapshot: ReusableSourceSnapshot | undefined,
  ): Promise<void> {
    if (!reuseSnapshot) {
      throw new Error("source archive reuse requires reuseSnapshot");
    }
    const archiveRef = requiredStringField(archive, "ref");
    assertSafeSourceArchiveKey(archiveRef);
    const digest = requiredStringField(archive, "digest");
    const sizeBytes = positiveIntegerField(archive, "sizeBytes");
    assertArtifactSize(
      "source_archive",
      this.#artifactLimits.sourceArchive,
      sizeBytes,
    );
    const reusedFromSnapshotId = requiredStringField(
      archive,
      "reusedFromSnapshotId",
    );
    if (
      reusedFromSnapshotId !== reuseSnapshot.id ||
      archiveRef !== reuseSnapshot.archiveRef ||
      digest !== reuseSnapshot.archiveDigest ||
      sizeBytes !== reuseSnapshot.archiveSizeBytes ||
      stringField(payload, "archiveDigest") !== reuseSnapshot.archiveDigest ||
      positiveIntegerField(payload, "archiveSizeBytes") !==
        reuseSnapshot.archiveSizeBytes
    ) {
      throw new Error("source archive reuse does not match reuseSnapshot");
    }
    const bucket = this.env.R2_SOURCE ? this.#storedBucket("source") : undefined;
    if (!bucket) {
      throw new Error(
        "R2_SOURCE binding is not configured for source archives",
      );
    }
    const object = await bucket.get(archiveRef);
    if (!object) {
      throw new Error(`source archive object not found: ${archiveRef}`);
    }
    if (object.size !== reuseSnapshot.archiveSizeBytes) {
      throw new Error("source archive reuse size mismatch");
    }
    const bytes = await readBoundedR2ObjectBytes(
      object,
      "source_archive",
      this.#artifactLimits.sourceArchive,
    );
    const actualDigest = await digestBytes(bytes);
    if (actualDigest !== reuseSnapshot.archiveDigest) {
      throw new Error(`source archive reuse digest mismatch: ${actualDigest}`);
    }
  }

  // M2: fetch the snapshotted source archive from R2_SOURCE, verify its digest,
  // and stream it to the container's source-archive restore route. The container
  // extracts it into /work/source as the source tree (the archive already holds
  // the snapshot subtree). Mirrors the plan-artifact restore PUT protocol.
  async #restoreSourceArchive(
    runId: string,
    sourceArchive: SourceArchiveRestore,
    baseUrl: URL,
    requestSignal: AbortSignal,
  ): Promise<void> {
    assertSafeSourceArchiveRestoreKey(sourceArchive.ref);
    const bucket = this.env.R2_SOURCE ? this.#storedBucket("source") : undefined;
    if (!bucket) {
      throw new Error(
        "R2_SOURCE binding is not configured for source archives",
      );
    }
    const object = await bucket.get(sourceArchive.ref);
    if (!object) {
      throw new Error(`source archive object not found: ${sourceArchive.ref}`);
    }
    assertR2ObjectDeclaredSize(
      object,
      "source_archive",
      this.#artifactLimits.sourceArchive,
    );

    // Runner startup and the bounded R2 read/digest occupy independent waits.
    // Start only after object existence and declared-size validation, and do
    // not hand any bytes to the runner until both preparation steps succeed.
    const preparation = new AbortController();
    const abortPreparation = (): void => {
      preparation.abort(requestSignal.reason);
    };
    if (requestSignal.aborted) abortPreparation();
    else requestSignal.addEventListener("abort", abortPreparation, { once: true });

    // Startup and the health request are bounded by the existing container
    // startup/readiness budgets. The same signal also reaches the container
    // platform's cancellable startAndWaitForPorts contract.
    const readinessSignal = AbortSignal.any([
      preparation.signal,
      AbortSignal.timeout(
        CONTAINER_START_TIMEOUT_MS + CONTAINER_PORT_READY_TIMEOUT_MS,
      ),
    ]);
    const archiveBytes = (async () => {
      const bytes = await readBoundedR2ObjectBytes(
        object,
        "source_archive",
        this.#artifactLimits.sourceArchive,
        preparation.signal,
      );
      const digest = await digestBytes(bytes);
      if (digest !== sourceArchive.digest) {
        throw new Error(`source archive digest mismatch on restore: ${digest}`);
      }
      return bytes;
    })();
    const containerReady = this.#ensureContainerReady(
      baseUrl,
      readinessSignal,
    );
    // Each failure cancels the sibling, and allSettled joins both operations
    // before the caller's finally block can destroy the container. This avoids
    // a detached startup racing shutdown while still settling a known-bad
    // archive promptly.
    const observedArchive = archiveBytes.catch((error: unknown) => {
      preparation.abort(error);
      throw error;
    });
    const observedReadiness = containerReady.catch((error: unknown) => {
      preparation.abort(error);
      throw error;
    });
    try {
      const [archiveResult, readinessResult] = await Promise.allSettled([
        observedArchive,
        observedReadiness,
      ]);
      if (requestSignal.aborted) assertRequestNotAborted(requestSignal);
      // Preserve archive-error precedence. A sibling-cancellation AbortError
      // is not a source error, so return the readiness failure in that case.
      if (
        archiveResult.status === "rejected" &&
        (readinessResult.status === "fulfilled" ||
          !(archiveResult.reason instanceof DOMException &&
            archiveResult.reason.name === "AbortError"))
      ) {
        throw archiveResult.reason;
      }
      if (readinessResult.status === "rejected") {
        throw readinessResult.reason;
      }
      if (archiveResult.status === "rejected") throw archiveResult.reason;
      const bytes = archiveResult.value;
      const response = await this.#containerFetch(
        new Request(sourceArchiveRestoreUrl(baseUrl, runId), {
          method: "PUT",
          headers: { "content-type": SOURCE_ARCHIVE_CONTENT_TYPE },
          body: toArrayBuffer(bytes),
          signal: requestSignal,
        }),
      );
      if (!response.ok) {
        const failure = await readRunnerFailureDetail(
          response,
          this.#artifactLimits.failureDetail,
        );
        throw new Error(
          `container source archive restore failed: ${response.status}${failure ? ` (${failure})` : ""}`,
        );
      }
    } finally {
      requestSignal.removeEventListener("abort", abortPreparation);
    }
  }

  // M2 state restore: fetch only the exact descriptor supplied by the control
  // ledger. It may identify the canonical generation object written by Apply,
  // or an immutable operation-specific object acknowledged by Restore. R2
  // object history and current.json are never discovery or downgrade
  // authority. First-create plans have no prior descriptor.
  async #restoreStateFromR2State(
    runId: string,
    scope: StateScope,
    baseUrl: URL,
    action: string | undefined,
    adoption: StateAdoption | undefined,
  ): Promise<OpenTofuStateMetadata> {
    const bucket = this.#r2State(runId, scope);
    assertStateRefForScope(scope);
    const expectedGeneration = priorStateGeneration(scope, action);
    if (scope.priorState && adoption) {
      throw new Error("state adoption cannot replace canonical priorState");
    }
    if (adoption) {
      const canonicalRef = stateRefForGeneration(scope, expectedGeneration);
      if (await bucket.head(canonicalRef)) {
        throw new Error(
          "state adoption refused: canonical Resource state already exists",
        );
      }
    }
    const adopted = adoption
      ? await readConfirmedStateAdoption(
          bucket,
          scope,
          adoption,
          expectedGeneration,
        )
      : undefined;
    const resolved =
      adopted ??
      (scope.priorState
        ? await readLedgerPriorState(
            bucket,
            scope,
            scope.priorState,
            expectedGeneration,
          )
        : undefined);
    if (!resolved && expectedGeneration > 0) {
      throw new Error(
        `canonical priorState is required for generation ${expectedGeneration}`,
      );
    }
    if (!resolved) return ABSENT_OPENTOFU_STATE_METADATA;
    const { pointer, object } = resolved;
    const ciphertext = await readBoundedR2ObjectBytes(
      object,
      "state",
      maxStateArtifactCiphertextBytes(this.#artifactLimits.state),
    );
    const plaintext = await this.#stateCrypto().open(
      ciphertext,
      pointer.digest,
    );
    assertArtifactSize(
      "state",
      this.#artifactLimits.state,
      plaintext.byteLength,
    );
    const metadata = parseOpenTofuStateMetadata(plaintext);
    await this.#ensureContainerReady(baseUrl);
    const response = await this.#containerFetch(
      new Request(stateArtifactUrl(baseUrl, runId), {
        method: "PUT",
        headers: { "content-type": STATE_ARTIFACT_CONTENT_TYPE },
        body: toArrayBuffer(plaintext),
      }),
    );
    if (!response.ok) {
      throw new Error(
        `container state artifact restore failed: ${response.status}`,
      );
    }
    return metadata;
  }

  // M2 state persist: pull the new plaintext tfstate from the container, encrypt
  // it at rest, write the state object at the generation key the controller owns
  // (8-digit), then best-effort project current.json AFTER the state object. The
  // DO returns the recorded digest in the run payload so the controller can
  // update its ledger; generation arithmetic stays with the controller.
  async #persistExecutionEvidenceObject(
    bucket: R2Bucket,
    ref: string,
    applyRunId: string,
    action: "apply" | "destroy",
    evidence: RunExecutionEvidence,
  ): Promise<{ readonly ref: string; readonly digest: string }> {
    assertSafeArtifactObjectKey(ref, "execution evidence");
    const body = new TextEncoder().encode(JSON.stringify(evidence));
    // Evidence is value-free but provider lists can be large; bound the body
    // independently of R2 custom-metadata's 8 KiB ceiling.
    assertArtifactSize(
      "runner_response",
      this.#artifactLimits.runnerResponse,
      body.byteLength,
    );
    const digest = await digestBytes(body);
    const options: R2PutOptions = {
      httpMetadata: { contentType: EXECUTION_EVIDENCE_CONTENT_TYPE },
      customMetadata: {
        "takosumi-evidence-format": RUN_EXECUTION_EVIDENCE_CONTRACT,
        "takosumi-evidence-run-id": applyRunId,
        "takosumi-evidence-action": action,
        "takosumi-evidence-digest": digest,
      },
      onlyIf: { etagDoesNotMatch: "*" },
    };
    try {
      await putR2ObjectWithRetry(
        bucket,
        ref,
        body,
        options,
        "execution evidence",
      );
    } catch (error) {
      if (
        !(error instanceof R2ConditionalPutConflictError) &&
        !(error instanceof RunnerArtifactRelayInfrastructureError)
      ) {
        throw error;
      }
      // A lost conditional-PUT acknowledgement is safe only after reading the
      // immutable body and matching both the fixed metadata and exact digest.
      await this.#readExecutionEvidenceObject(
        bucket,
        ref,
        applyRunId,
        action,
        digest,
      );
    }
    return { ref, digest };
  }

  async #readPersistedExecutionEvidence(
    stateObject: R2Object,
    bucket: R2Bucket,
    applyRunId: string,
    action: "apply" | "destroy",
  ): Promise<RunExecutionEvidence | undefined> {
    const metadata = stateObject.customMetadata;
    const ref = metadata?.["takosumi-execution-evidence-ref"];
    const digest = metadata?.["takosumi-execution-evidence-digest"];
    if (!ref || !digest) {
      // Rows written before the separate evidence object was introduced may
      // still carry the old JSON metadata. Read it for historical replay only;
      // all new writes use the immutable body/ref pair above.
      return parsePersistedExecutionEvidence(
        metadata?.["takosumi-execution-evidence"],
      );
    }
    if (!/^sha256:[0-9a-f]{64}$/u.test(digest)) {
      throw new Error("completed mutation target has an invalid evidence digest");
    }
    return await this.#readExecutionEvidenceObject(
      bucket,
      ref,
      applyRunId,
      action,
      digest,
    );
  }

  async #readExecutionEvidenceObject(
    bucket: R2Bucket,
    ref: string,
    applyRunId: string,
    action: "apply" | "destroy",
    expectedDigest: string,
  ): Promise<RunExecutionEvidence> {
    assertSafeArtifactObjectKey(ref, "execution evidence");
    const object = await bucket.get(ref);
    if (!object) throw new Error("completed mutation evidence object is missing");
    const metadata = object.customMetadata;
    if (
      metadata?.["takosumi-evidence-format"] !== RUN_EXECUTION_EVIDENCE_CONTRACT ||
      metadata?.["takosumi-evidence-run-id"] !== applyRunId ||
      metadata?.["takosumi-evidence-action"] !== action ||
      metadata?.["takosumi-evidence-digest"] !== expectedDigest
    ) {
      throw new Error("completed mutation evidence object authority mismatch");
    }
    const bytes = await readBoundedR2ObjectBytes(
      object,
      "runner_response",
      this.#artifactLimits.runnerResponse,
    );
    const actualDigest = await digestBytes(bytes);
    if (actualDigest !== expectedDigest) {
      throw new Error("completed mutation evidence object digest mismatch");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    } catch {
      throw new Error("completed mutation evidence object is not valid JSON");
    }
    const evidence = assertRunExecutionEvidence(parsed);
    if (evidence.runId !== applyRunId || evidence.action !== action) {
      throw new Error("completed mutation evidence object identity mismatch");
    }
    return evidence;
  }

  async #persistStateToR2State(
    containerRunId: string,
    applyRunId: string,
    requestPayload: unknown,
    scope: StateScope,
    baseUrl: URL,
    runnerResponse: Response,
    action: "apply" | "destroy",
    rawOutputRef: string | undefined,
    providerExecutionFailed: boolean,
    mutationDispatch: RunnerMutationDispatchRecord,
    expectedLeaseToken?: string,
  ): Promise<Response> {
    let stateResponse: Response;
    try {
      stateResponse = await this.#containerFetch(
        new Request(stateArtifactUrl(baseUrl, containerRunId), {
          method: "GET",
        }),
      );
    } catch (error) {
      return await this.#recordMutationIndeterminate(mutationDispatch, error);
    }
    if (stateResponse.status === 404) {
      if (providerExecutionFailed) {
        const payload = await readJsonObject(
          runnerResponse,
          this.#artifactLimits.runnerResponse,
        );
        return jsonResponse(
          failedProviderExecutionPayload(
            payload,
            action,
            "unavailable",
          ),
          runnerResponse.status,
        );
      }
      throw new Error(
        `container ${action} completed without a durable state artifact`,
      );
    }
    if (!stateResponse.ok) {
      throw new Error(
        `container state artifact fetch failed: ${stateResponse.status}`,
      );
    }
    let plaintext: Uint8Array;
    try {
      plaintext = await readBoundedResponseBytes(
        stateResponse,
        "state",
        this.#artifactLimits.state,
      );
    } catch (error) {
      if (error instanceof RunnerArtifactSizeLimitError) throw error;
      return await this.#recordMutationIndeterminate(mutationDispatch, error);
    }
    const sealed = await this.#stateCrypto().seal(plaintext);
    const payload = await readJsonObject(
      runnerResponse,
      this.#artifactLimits.runnerResponse,
    );
    // Build the immutable, value-free receipt before publishing the state
    // object. The request carries the host-pinned authority and Core-allocated
    // state/output coordinate; the container contributes only attested provider
    // package identities. Persisting the receipt beside the state makes a
    // replay after a lost response byte-identical and prevents a second
    // provider dispatch from manufacturing a fresh acknowledgement.
    const executionEvidence = mutationExecutionEvidenceFromRunnerPayload(
      requestPayload,
      payload,
      action,
      mutationDispatch,
      providerExecutionFailed
        ? "provider_failed_state_persisted"
        : "committed",
    );
    const bucket = this.#r2State(applyRunId, scope, undefined, undefined, expectedLeaseToken);
    assertStateRefForScope(scope);
    const objectKey = scope.stateRef;
    const evidenceArtifact = await this.#persistExecutionEvidenceObject(
      bucket,
      executionEvidenceObjectKey(objectKey),
      applyRunId,
      action,
      executionEvidence,
    );
    // Validate and encrypt outputs before the first durable write. A size-limit
    // failure must not leave a new state generation or current.json behind.
    const preparedRawOutputs =
      action === "apply" && !providerExecutionFailed
        ? await this.#prepareRawOutputs(rawOutputRef!, payload)
        : undefined;
    const persistedRawOutputs = preparedRawOutputs
      ? await this.#persistPreparedRawOutputs(applyRunId, preparedRawOutputs, expectedLeaseToken)
      : undefined;
    const persistedRawOutputRef = persistedRawOutputs?.ref;
    try {
      await putR2ObjectWithRetry(
        bucket,
        objectKey,
        sealed.ciphertext,
        {
          httpMetadata: { contentType: ENCRYPTED_ARTIFACT_CONTENT_TYPE },
          customMetadata: {
            "takosumi-run-id": applyRunId,
            "takosumi-action": action,
            "takosumi-content-digest": sealed.contentDigest,
            "takosumi-ciphertext-length": String(sealed.ciphertextLength),
            "takosumi-encryption-format": sealed.format,
            "takosumi-generation": String(scope.generation),
            "takosumi-workspace-id": scope.workspaceId,
            ...(scope.subjectKind === "capsule"
              ? {
                  "takosumi-capsule-id": scope.subjectId,
                  "takosumi-storage-root": stateSubjectRoot(scope),
                }
              : { "takosumi-resource-id": scope.subjectId }),
            "takosumi-environment": scope.environment,
            "takosumi-logical-target-state-ref": objectKey,
            ...(preparedRawOutputs
              ? { "takosumi-raw-output-ref": preparedRawOutputs.key }
              : { "takosumi-raw-output-status": "none" }),
            ...(providerExecutionFailed
              ? {
                  "takosumi-provider-execution": "failed",
                  ...(providerFailureErrorCode(payload)
                    ? {
                        "takosumi-provider-error-code":
                          providerFailureErrorCode(payload)!,
                      }
                    : {}),
                }
              : {}),
            "takosumi-execution-evidence-ref": evidenceArtifact.ref,
            "takosumi-execution-evidence-digest": evidenceArtifact.digest,
          },
          onlyIf: { etagDoesNotMatch: "*" },
        },
        "state object",
      );
    } catch (error) {
      if (!(error instanceof R2ConditionalPutConflictError)) throw error;
      const adopted = await this.#adoptCompletedStateMutationFromR2(
        applyRunId,
        scope,
        action,
        rawOutputRef,
        expectedLeaseToken,
      );
      if (!adopted) throw error;
      return adopted;
    }
    // current.json is a best-effort cache written AFTER the immutable target.
    // A retry adopts only this ApplyRun's exact target object; neither this
    // pointer nor an R2 prefix scan has ledger authority.
    const current = {
      generation: scope.generation,
      objectKey,
      digest: sealed.contentDigest,
      runId: applyRunId,
      ciphertextLength: sealed.ciphertextLength,
    };
    await writeCurrentStateCache(bucket, scope, current);
    // The provider mutation is now durably complete: the immutable state
    // object, its execution-evidence sidecar, and the current pointer are all
    // published under this exact ApplyRun. Record the value-free completion
    // receipt in the same durable authority the dispatch fence lives in, so a
    // caller that lost this response can converge on a determined outcome
    // instead of being fenced as indeterminate.
    await this.#recordMutationCompletion(mutationDispatch, {
      kind: RUNNER_MUTATION_COMPLETION_KIND,
      applyRunId,
      action,
      semanticDigest: mutationDispatch.semanticDigest,
      version: mutationDispatch.version,
      fence: mutationDispatch.fence,
      stateGeneration: scope.generation,
      stateRef: objectKey,
      contentDigest: sealed.contentDigest,
      ciphertextLength: sealed.ciphertextLength,
      evidenceRef: evidenceArtifact.ref,
      evidenceDigest: evidenceArtifact.digest,
      ...(persistedRawOutputs
        ? {
            rawOutputRef: persistedRawOutputs.ref,
            rawOutputDigest: persistedRawOutputs.contentDigest,
            rawOutputCiphertextLength: persistedRawOutputs.ciphertextLength,
          }
        : {}),
      providerExecutionFailed,
    });
    const persistedState = {
      generation: scope.generation,
      stateRef: objectKey,
      digest: sealed.contentDigest,
      ciphertextLength: sealed.ciphertextLength,
    };
    return jsonResponse(
      providerExecutionFailed
        ? {
            ...failedProviderExecutionPayload(
              payload,
              action,
              "persisted",
              persistedState,
            ),
            executionEvidence,
          }
        : {
            ...payload,
            ...(action === "apply" ? { outputs: payload.outputs ?? {} } : {}),
            state: persistedState,
            executionEvidence,
            ...(persistedRawOutputRef
              ? { rawOutputRef: persistedRawOutputRef }
              : {}),
          },
      runnerResponse.status,
    );
  }

  // M7: seal the raw `tofu output -json` envelope (the runner's `outputs` field,
  // which carries the per-output sensitive flags) and write it encrypted at rest
  // to R2_ARTIFACTS at the host-allocated ref. Even an apply with no declared
  // outputs persists `{}` so every successful apply returns a confirmed exact
  // raw-output coordinate to the controller.
  async #prepareRawOutputs(
    rawOutputRef: string,
    payload: Record<string, unknown>,
  ): Promise<PreparedRawOutputs> {
    const outputs = payload.outputs ?? {};
    if (!isRecord(outputs)) {
      throw new Error("runner outputs must be a JSON object");
    }
    assertSafeArtifactObjectKey(rawOutputRef, "raw output");
    const key = rawOutputRef;
    const plaintext = new TextEncoder().encode(JSON.stringify(outputs));
    assertArtifactSize(
      "output",
      this.#artifactLimits.output,
      plaintext.byteLength,
    );
    const sealed = await this.#stateCrypto().seal(plaintext);
    return { key, action: "apply", sealed };
  }

  async #persistPreparedRawOutputs(
    runId: string,
    prepared: PreparedRawOutputs,
    expectedLeaseToken?: string,
  ): Promise<PersistedRawOutputs> {
    let ciphertextLength = prepared.sealed.ciphertextLength;
    try {
      await putR2ObjectWithRetry(
        this.#storedBucket("artifacts", runId, undefined, expectedLeaseToken),
        prepared.key,
        prepared.sealed.ciphertext,
        {
          httpMetadata: { contentType: ENCRYPTED_ARTIFACT_CONTENT_TYPE },
          customMetadata: {
            "takosumi-run-id": runId,
            "takosumi-action": prepared.action,
            "takosumi-content-digest": prepared.sealed.contentDigest,
            "takosumi-ciphertext-length": String(
              prepared.sealed.ciphertextLength,
            ),
            "takosumi-encryption-format": prepared.sealed.format,
          },
          onlyIf: { etagDoesNotMatch: "*" },
        },
        "raw outputs",
      );
    } catch (error) {
      if (
        !(error instanceof R2ConditionalPutConflictError) &&
        !(error instanceof RunnerArtifactRelayInfrastructureError)
      ) {
        throw error;
      }
      const existing = await this.#storedBucket("artifacts", runId).head(prepared.key);
      if (
        existing?.customMetadata?.["takosumi-run-id"] !== runId ||
        existing.customMetadata?.["takosumi-action"] !== prepared.action ||
        existing.customMetadata?.["takosumi-content-digest"] !==
          prepared.sealed.contentDigest
      ) {
        throw new Error(
          "raw output target already belongs to different artifact authority",
        );
      }
      // A lost conditional-PUT response is safe to resolve only by reading the
      // same immutable key and matching this ApplyRun plus plaintext digest.
      // Doing so here lets the state object commit continue without replaying
      // provider work merely because raw-output acknowledgement was lost.
      // An older valid ciphertext can use another encoding for the same
      // plaintext. Bind the receipt to the object actually accepted, rather
      // than this call's newly sealed bytes or optional old length metadata.
      if (!Number.isSafeInteger(existing.size) || existing.size < 1) {
        throw new Error("raw output target has no valid ciphertext length");
      }
      ciphertextLength = existing.size;
    }
    return {
      ref: prepared.key,
      contentDigest: prepared.sealed.contentDigest,
      ciphertextLength,
    };
  }

  async #adoptCompletedStateMutationFromR2(
    applyRunId: string,
    scope: StateScope,
    action: "apply" | "destroy",
    rawOutputRef: string | undefined,
    expectedLeaseToken?: string,
    expected?: {
      readonly receipt: RunnerMutationCompletionReceipt;
      readonly admittedExecutionAuthority?: AdmittedExecutionAuthority;
      readonly readOnly?: boolean;
    },
  ): Promise<Response | undefined> {
    assertStateRefForScope(scope);
    const bucket = this.#r2State(applyRunId, scope, undefined, undefined, expectedLeaseToken);
    const object = await bucket.get(scope.stateRef);
    if (!object) return undefined;
    const persistedRunId = object.customMetadata?.["takosumi-run-id"];
    if (!persistedRunId || persistedRunId !== applyRunId) {
      throw new Error(
        `completed ${action} target belongs to a different ApplyRun`,
      );
    }
    const persistedAction = object.customMetadata?.["takosumi-action"];
    if (persistedAction !== action) {
      throw new Error(
        `completed ${action} target belongs to a different action`,
      );
    }
    const metadataDigest = object.customMetadata?.["takosumi-content-digest"];
    if (!metadataDigest) {
      throw new Error(`completed ${action} target has no canonical digest`);
    }
    const metadataGeneration = Number(
      object.customMetadata?.["takosumi-generation"],
    );
    if (metadataGeneration !== scope.generation) {
      throw new Error(
        `completed ${action} target generation does not match stateScope`,
      );
    }
    const ciphertext = await readBoundedR2ObjectBytes(
      object, "state", maxStateArtifactCiphertextBytes(this.#artifactLimits.state),
    );
    if (expected && (
      metadataDigest !== expected.receipt.contentDigest ||
      ciphertext.byteLength !== expected.receipt.ciphertextLength ||
      Number(object.customMetadata?.["takosumi-ciphertext-length"]) !== expected.receipt.ciphertextLength ||
      object.customMetadata?.["takosumi-execution-evidence-ref"] !== expected.receipt.evidenceRef ||
      object.customMetadata?.["takosumi-execution-evidence-digest"] !== expected.receipt.evidenceDigest ||
      object.customMetadata?.["takosumi-raw-output-ref"] !== expected.receipt.rawOutputRef ||
      (object.customMetadata?.["takosumi-provider-execution"] === "failed") !== expected.receipt.providerExecutionFailed
    )) throw new Error("completed mutation receipt artifact mismatch");
    const completedState = await this.#stateCrypto().open(ciphertext, metadataDigest);
    assertArtifactSize(
      "state",
      this.#artifactLimits.state,
      completedState.byteLength,
    );
    const recordedRawOutputRef =
      object.customMetadata?.["takosumi-raw-output-ref"];
    const providerExecutionFailed =
      object.customMetadata?.["takosumi-provider-execution"] === "failed";
    const executionEvidence = await this.#readPersistedExecutionEvidence(
      object,
      bucket,
      applyRunId,
      action,
    );
    if (expected && (!executionEvidence ||
      executionEvidence.runId !== applyRunId || executionEvidence.action !== action ||
      executionEvidence.receipt.operationId !== applyRunId ||
      executionEvidence.receipt.version !== expected.receipt.version ||
      executionEvidence.receipt.fence !== expected.receipt.fence ||
      (expected.admittedExecutionAuthority !== undefined &&
        !executionEvidenceAuthoritiesEqual(executionEvidence.authority, expected.admittedExecutionAuthority)) ||
      executionEvidence.outcome !== (providerExecutionFailed ? "provider_failed_state_persisted" : "committed")
    )) throw new Error("completed mutation receipt execution evidence mismatch");
    if (action === "destroy" && recordedRawOutputRef) {
      throw new Error(
        "completed destroy target unexpectedly records raw output authority",
      );
    }
    if (
      action === "apply" &&
      !providerExecutionFailed &&
      recordedRawOutputRef !== rawOutputRef
    ) {
      throw new Error(
        "completed apply target raw output authority does not match dispatch",
      );
    }
    const rawOutputs = recordedRawOutputRef
      ? await this.#readPersistedRawOutputs(
          applyRunId,
          action,
          recordedRawOutputRef,
          expected?.receipt,
        )
      : undefined;
    if (recordedRawOutputRef && !rawOutputs) {
      throw new Error("completed apply target raw output artifact is missing");
    }
    if (providerExecutionFailed && recordedRawOutputRef) {
      throw new Error(
        "completed failed provider state unexpectedly records raw output authority",
      );
    }
    const ciphertextLength = Number(
      object.customMetadata?.["takosumi-ciphertext-length"],
    );
    if (!expected?.readOnly) await writeCurrentStateCache(bucket, scope, {
      generation: scope.generation,
      objectKey: scope.stateRef,
      digest: metadataDigest,
      runId: applyRunId,
      ...(Number.isFinite(ciphertextLength) ? { ciphertextLength } : {}),
    });
    const state = {
      generation: scope.generation,
      stateRef: scope.stateRef,
      digest: metadataDigest,
      ...(Number.isFinite(ciphertextLength) ? { ciphertextLength } : {}),
    };
    // A replayed/adopted mutation must re-present the attested provider set or
    // the controller's reviewed-installation cross-check fails a byte-identical
    // replay with execution_evidence_provider_mismatch. The immutable receipt
    // is the only surviving observation, so the installation view is rebuilt
    // from it with an honest "unknown" method.
    const providerInstallation =
      providerInstallationFromExecutionEvidence(executionEvidence);
    if (providerExecutionFailed) {
      return jsonResponse(
        {
          ...failedProviderExecutionPayload(
            {
              status: "failed",
              exitCode: 1,
              ...(object.customMetadata?.["takosumi-provider-error-code"]
                ? {
                    errorCode:
                      object.customMetadata["takosumi-provider-error-code"],
                  }
                : {}),
            },
            action,
            "persisted",
            state,
          ),
          ...(executionEvidence ? { executionEvidence } : {}),
          ...(providerInstallation ? { providerInstallation } : {}),
        },
        500,
      );
    }
    return jsonResponse(
      {
        status: "succeeded",
        exitCode: 0,
        state,
        ...(executionEvidence ? { executionEvidence } : {}),
        ...(providerInstallation ? { providerInstallation } : {}),
        ...(rawOutputs
          ? { outputs: rawOutputs.outputs, rawOutputRef: rawOutputs.ref }
          : {}),
      },
      200,
    );
  }

  async #readPersistedRawOutputs(
    applyRunId: string,
    action: "apply" | "destroy",
    rawOutputRef: string,
    expected?: Pick<RunnerMutationCompletionReceipt, "rawOutputDigest" | "rawOutputCiphertextLength">,
  ): Promise<
    | { readonly ref: string; readonly outputs: Record<string, unknown> }
    | undefined
  > {
    assertSafeArtifactObjectKey(rawOutputRef, "raw output");
    const key = rawOutputRef;
    const object = await this.#storedBucket("artifacts", applyRunId).get(key);
    if (!object) return undefined;
    if (object.customMetadata?.["takosumi-run-id"] !== applyRunId) {
      throw new Error("raw output artifact belongs to a different ApplyRun");
    }
    if (object.customMetadata?.["takosumi-action"] !== action) {
      throw new Error("raw output artifact belongs to a different action");
    }
    const digest = object.customMetadata?.["takosumi-content-digest"];
    if (!digest) {
      throw new Error("raw output artifact has no canonical digest");
    }
    const expectedDigest = expected?.rawOutputDigest;
    const expectedLength = expected?.rawOutputCiphertextLength;
    if ((expectedDigest === undefined) !== (expectedLength === undefined) ||
      (expectedDigest !== undefined && digest !== expectedDigest)) {
      throw new Error("completed raw output receipt digest mismatch");
    }
    const ciphertext = await readBoundedR2ObjectBytes(
      object,
      "output",
      maxStateArtifactCiphertextBytes(this.#artifactLimits.output),
    );
    if (expectedLength !== undefined && ciphertext.byteLength !== expectedLength) {
      throw new Error("completed raw output receipt ciphertext length mismatch");
    }
    const plaintext = await this.#stateCrypto().open(
      ciphertext,
      expectedDigest ?? digest,
    );
    assertArtifactSize(
      "output",
      this.#artifactLimits.output,
      plaintext.byteLength,
    );
    const parsed = JSON.parse(new TextDecoder().decode(plaintext)) as unknown;
    if (!isRecord(parsed)) {
      throw new Error("raw output artifact must be a JSON object");
    }
    return { ref: key, outputs: parsed };
  }

  async #restoreStateGeneration(
    runId: string,
    scope: StateScope,
    restoreState: RestoreState,
    signal: AbortSignal,
    expectedLeaseToken?: string,
  ): Promise<Response> {
    assertRequestNotAborted(signal);
    assertStateRefForScope(scope);
    const sourceRefKind = await validateRestoreSourceDescriptor(
      this.env.TAKOSUMI_CONTROL_DB, scope, restoreState,
    );
    if (sourceRefKind.kind === "restore_stage") {
      await assertExactRestoreOriginStateVersion(
        this.env.TAKOSUMI_CONTROL_DB,
        restoreState,
      );
    }
    assertRequestNotAborted(signal);
    const claimed = await this.#claimRestoreAuthority(
      runId,
      scope,
      restoreState,
      signal,
    );
    if (claimed.kind === "replay") {
      return await this.#acknowledgeCommittedRestore(
        claimed.ack,
        signal,
        expectedLeaseToken,
      );
    }
    const claim = claimed.claim;
    const bucket = this.#r2State(runId, scope, claim.stageStateRef, undefined, expectedLeaseToken);
    try {
      const object = await this.#restoreFencedStep(
        claim,
        signal,
        async () => bucket.get(restoreState.stateRef),
      );
      if (!object) {
        throw new Error(
          `restore state object not found: ${restoreState.stateRef}`,
        );
      }
      await this.#restoreFencedStep(claim, signal, async () => {
        await assertExactRestoreSourceObject(
          object,
          restoreState,
          sourceRefKind,
        );
      });
      const ciphertext = await this.#restoreFencedStep(
        claim,
        signal,
        async () =>
          readBoundedR2ObjectBytes(
            object,
            "state",
            maxStateArtifactCiphertextBytes(this.#artifactLimits.state),
            signal,
          ),
      );
      if (sourceRefKind.kind === "recovery") {
        await this.#restoreFencedStep(claim, signal, async () =>
          assertExactRecoveryCiphertext(ciphertext, sourceRefKind.encryptedDigest));
      }
      const plaintext = await this.#restoreFencedStep(
        claim,
        signal,
        async () => this.#stateCrypto().open(ciphertext, restoreState.digest),
      );
      assertArtifactSize(
        "state",
        this.#artifactLimits.state,
        plaintext.byteLength,
      );
      const sealed = await this.#restoreFencedStep(
        claim,
        signal,
        async () => this.#stateCrypto().seal(plaintext),
      );
      const stageObject = await putR2ObjectWithRetry(
        bucket,
        claim.stageStateRef,
        sealed.ciphertext,
        {
          httpMetadata: { contentType: ENCRYPTED_ARTIFACT_CONTENT_TYPE },
          customMetadata: {
            "takosumi-run-id": runId,
            "takosumi-content-digest": sealed.contentDigest,
            "takosumi-ciphertext-length": String(sealed.ciphertextLength),
            "takosumi-encryption-format": sealed.format,
            "takosumi-generation": String(scope.generation),
            "takosumi-workspace-id": scope.workspaceId,
            "takosumi-capsule-id": scope.subjectId,
            "takosumi-storage-root": stateSubjectRoot(scope),
            "takosumi-environment": scope.environment,
            "takosumi-logical-target-state-ref": scope.stateRef,
            "takosumi-restored-from-object": restoreState.stateRef,
            "takosumi-restored-from-state-version-id":
              restoreState.stateVersionId,
            "takosumi-restore-fence": String(claim.fence),
            "takosumi-restore-operation-id": claim.operationId,
            "takosumi-restore-stage": "true",
          },
          onlyIf: { etagDoesNotMatch: "*" },
        },
        "restored state stage",
        {
          signal,
          assertAuthority: async () =>
            this.#assertRestoreClaimCurrent(claim, signal, "claimed"),
        },
      );
      const ack = await this.#commitRestoreAck(
        claim,
        sealed,
        stageObject,
        signal,
      );
      return await this.#acknowledgeCommittedRestore(ack, signal, expectedLeaseToken);
    } catch (error) {
      await this.#abandonRestoreClaim(claim);
      throw error;
    }
  }

  async #claimRestoreAuthority(
    runId: string,
    scope: StateScope,
    restoreState: RestoreState,
    signal: AbortSignal,
  ): Promise<RunnerRestoreClaimResult> {
    assertRequestNotAborted(signal);
    const requestDigest = await digestText(
      JSON.stringify({
        runId,
        scopeKey: logicalStateScopeKey(scope),
        generation: scope.generation,
        targetStateRef: scope.stateRef,
        sourceStateRef: restoreState.stateRef,
        sourceDigest: restoreState.digest,
        sourceStateVersionId: restoreState.stateVersionId,
        sourceWorkspaceId: restoreState.workspaceId,
        sourceCapsuleId: restoreState.capsuleId,
        sourceEnvironment: restoreState.environment,
        sourceGeneration: restoreState.generation,
        sourceCreatedByRunId: restoreState.createdByRunId,
      }),
    );
    assertRequestNotAborted(signal);
    return await this.#restoreAuthorityLock.run(async () => {
      assertRequestNotAborted(signal);
      return await this.ctx.storage.transaction(async (transaction) => {
        const key = restoreAuthorityStorageKey(scope);
        const raw = await transaction.get<unknown>(key);
        assertRequestNotAborted(signal);
        const current = parseRunnerRestoreAuthorityRecord(raw);
        if (raw !== undefined && !current) {
          throw new Error("runner Restore authority record is malformed");
        }
        if (
          current?.claimant.phase === "committed" &&
          current.claimant.requestDigest === requestDigest &&
          current.lastCommitted &&
          sameRestoreAckClaim(current.lastCommitted, current.claimant)
        ) {
          return { kind: "replay", ack: current.lastCommitted };
        }
        const nextFence = (current?.nextFence ?? 0) + 1;
        if (!Number.isSafeInteger(nextFence) || nextFence <= 0) {
          throw new Error("runner Restore fence is exhausted");
        }
        const operationId = `${formatGeneration(
          nextFence,
        )}-${requestDigest.slice("sha256:".length, "sha256:".length + 24)}`;
        const claim: RunnerRestoreClaim = {
          fence: nextFence,
          operationId,
          requestDigest,
          runId,
          scopeKey: logicalStateScopeKey(scope),
          generation: scope.generation,
          targetStateRef: scope.stateRef,
          sourceStateRef: restoreState.stateRef,
          sourceDigest: restoreState.digest,
          stageStateRef: restoreStageKey(scope, {
            operationId,
          }),
          phase: "claimed",
        };
        const collectAfter = Date.now() + RUNNER_RESTORE_STAGE_COLLECT_AFTER_MS;
        const stageRecord: RunnerRestoreStageRecord = {
          kind: "takosumi.runner-restore-stage@v1",
          storageKey: restoreStageStorageKey(claim),
          scopeKey: claim.scopeKey,
          fence: claim.fence,
          operationId: claim.operationId,
          runId: claim.runId,
          stateRef: claim.stageStateRef,
          collectAfter,
          status: "pending",
        };
        await transaction.put(key, {
          kind: "takosumi.runner-restore-authority@v2",
          nextFence,
          claimant: claim,
          ...(current?.lastCommitted
            ? { lastCommitted: current.lastCommitted }
            : {}),
        } satisfies RunnerRestoreAuthorityRecord);
        await transaction.put(stageRecord.storageKey, stageRecord);
        await scheduleEarlierAlarm(transaction, collectAfter);
        return { kind: "claimed", claim };
      });
    });
  }

  async #assertRestoreClaimCurrent(
    expected: RunnerRestoreClaim,
    signal: AbortSignal,
    phase?: RunnerRestoreClaim["phase"],
  ): Promise<void> {
    assertRequestNotAborted(signal);
    const current = parseRunnerRestoreAuthorityRecord(
      await this.ctx.storage.get<unknown>(
        restoreAuthorityStorageKeyFromScopeKey(expected.scopeKey),
      ),
    );
    assertRequestNotAborted(signal);
    if (
      !current ||
      !sameRestoreClaimIdentity(current.claimant, expected) ||
      (phase !== undefined && current.claimant.phase !== phase)
    ) {
      throw new RunnerRestoreFenceLostError();
    }
  }

  async #restoreFencedStep<T>(
    claim: RunnerRestoreClaim,
    signal: AbortSignal,
    step: () => Promise<T>,
  ): Promise<T> {
    await this.#assertRestoreClaimCurrent(claim, signal, "claimed");
    try {
      const result = await step();
      assertRequestNotAborted(signal);
      await this.#assertRestoreClaimCurrent(claim, signal, "claimed");
      return result;
    } catch (error) {
      assertRequestNotAborted(signal);
      await this.#assertRestoreClaimCurrent(claim, signal, "claimed");
      throw error;
    }
  }

  async #commitRestoreAck(
    claim: RunnerRestoreClaim,
    sealed: SealedArtifact,
    stageObject: R2Object,
    signal: AbortSignal,
  ): Promise<RunnerRestoreCommittedAck> {
    if (!isExactRestoreStageObject(stageObject, sealed, claim)) {
      throw new Error("Restore stage acknowledgement is malformed");
    }
    return await this.#restoreAuthorityLock.run(async () => {
      assertRequestNotAborted(signal);
      return await this.ctx.storage.transaction(async (transaction) => {
        const key = restoreAuthorityStorageKeyFromScopeKey(claim.scopeKey);
        const current = parseRunnerRestoreAuthorityRecord(
          await transaction.get<unknown>(key),
        );
        assertRequestNotAborted(signal);
        if (
          !current ||
          !sameRestoreClaimIdentity(current.claimant, claim) ||
          current.claimant.phase !== "claimed"
        ) {
          throw new RunnerRestoreFenceLostError();
        }
        const stageStorageKey = restoreStageStorageKey(claim);
        const stage = parseRunnerRestoreStageRecord(
          await transaction.get<unknown>(stageStorageKey),
        );
        assertRequestNotAborted(signal);
        if (!stage || !sameRestoreStageClaim(stage, claim)) {
          throw new RunnerRestoreFenceLostError();
        }
        const version = (current.lastCommitted?.version ?? 0) + 1;
        if (!Number.isSafeInteger(version) || version <= 0) {
          throw new Error("runner Restore authority version is exhausted");
        }
        const ack: RunnerRestoreCommittedAck = {
          kind: "takosumi.runner-restore-ack@v1",
          version,
          fence: claim.fence,
          operationId: claim.operationId,
          scopeKey: claim.scopeKey,
          runId: claim.runId,
          generation: claim.generation,
          stateRef: claim.stageStateRef,
          logicalTargetStateRef: claim.targetStateRef,
          digest: sealed.contentDigest,
          ciphertextLength: sealed.ciphertextLength,
          stateEtag: stageObject.etag,
        };
        assertRequestNotAborted(signal);
        await transaction.put(key, {
          ...current,
          claimant: { ...claim, phase: "committed" },
          lastCommitted: ack,
        } satisfies RunnerRestoreAuthorityRecord);
        await transaction.put(stageStorageKey, {
          ...stage,
          status: "acknowledged",
          authorityVersion: version,
        } satisfies RunnerRestoreStageRecord);
        assertRequestNotAborted(signal);
        return ack;
      });
    });
  }

  async #acknowledgeCommittedRestore(
    expected: RunnerRestoreCommittedAck,
    signal: AbortSignal,
    expectedLeaseToken?: string,
  ): Promise<Response> {
    assertRequestNotAborted(signal);
    const identity = restoreScopeIdentityFromKey(expected.scopeKey);
    if (!identity) throw new Error("Restore acknowledged scope is invalid");
    // A legacy root names its Workspace segment. An `apps/` root names none
    // and is never looked up back to one: only the stored-service profile,
    // whose runner scope still compares the Run's Workspace (until 9.5), reads
    // it to fill that scope. The object itself is bound below by its storage
    // root, or, if written before 9.1-f, by its Capsule and Workspace metadata.
    const workspaceId = identity.workspaceId ??
      (storedServiceCompositionFromEnv(this.env)
        ? await this.#restoreWorkspaceId(expected.runId, identity.capsuleId)
        : "");
    const object = await this.#r2State(expected.runId, {
      workspaceId,
      subjectKind: "capsule", subjectId: identity.capsuleId,
      environment: identity.environment,
      generation: expected.generation,
      stateRef: expected.logicalTargetStateRef,
    }, expected.stateRef, undefined, expectedLeaseToken).head(expected.stateRef);
    assertRequestNotAborted(signal);
    if (!object || !stateObjectOwnerMatches(object.customMetadata, {
      capsuleId: identity.capsuleId, root: identity.root, legacyWorkspaceId: identity.workspaceId,
    }) || !isExactRestoreAckObject(object, expected)) {
      throw new Error("Restore acknowledged state object is missing or changed");
    }
    const current = parseRunnerRestoreAuthorityRecord(
      await this.ctx.storage.get<unknown>(
        restoreAuthorityStorageKeyFromScopeKey(expected.scopeKey),
      ),
    );
    assertRequestNotAborted(signal);
    if (
      !current ||
      current.claimant.phase !== "committed" ||
      !sameRestoreAckClaim(expected, current.claimant) ||
      !current.lastCommitted ||
      !sameRestoreAck(current.lastCommitted, expected)
    ) {
      throw new RunnerRestoreFenceLostError();
    }
    return jsonResponse(
      {
        state: {
          generation: expected.generation,
          stateRef: expected.stateRef,
          logicalTargetStateRef: expected.logicalTargetStateRef,
          digest: expected.digest,
          runId: expected.runId,
          ciphertextLength: expected.ciphertextLength,
          restoreAuthority: {
            kind: expected.kind,
            version: expected.version,
            fence: expected.fence,
            operationId: expected.operationId,
            stateEtag: expected.stateEtag,
          },
        },
      },
      200,
    );
  }

  async #restoreWorkspaceId(runId: string, capsuleId: string): Promise<string> {
    const database = this.env.TAKOSUMI_CONTROL_DB;
    const primary = "withSession" in database && typeof database.withSession === "function"
      ? database.withSession("first-primary") : database;
    const result = await primary.prepare("select space_id, installation_id from runs where id = ? limit 2").bind(runId).all() as {
      success?: boolean;
      results: Array<{ space_id: string; installation_id: string }>;
    };
    if (result.success === false || result.results.length !== 1 || result.results[0]?.installation_id !== capsuleId || !result.results[0]?.space_id) {
      throw new Error("Restore acknowledged Run owner is invalid");
    }
    return result.results[0].space_id;
  }

  async #abandonRestoreClaim(claim: RunnerRestoreClaim): Promise<void> {
    try {
      await this.#restoreAuthorityLock.run(async () => {
        await this.ctx.storage.transaction(async (transaction) => {
          const key = restoreAuthorityStorageKeyFromScopeKey(claim.scopeKey);
          const current = parseRunnerRestoreAuthorityRecord(
            await transaction.get<unknown>(key),
          );
          if (
            !current ||
            !sameRestoreClaimIdentity(current.claimant, claim) ||
            current.claimant.phase !== "claimed"
          ) {
            return;
          }
          await transaction.put(key, {
            ...current,
            claimant: { ...claim, phase: "abandoned" },
          } satisfies RunnerRestoreAuthorityRecord);
        });
      });
    } catch (error) {
      console.error("OpenTofu runner Restore abandonment record failed", {
        reason: "restore_abandonment_record_failed",
        errorName: safeRunnerErrorName(error),
      });
    }
  }

  async #persistPlanArtifact(
    runId: string,
    runnerResponse: Response,
    baseUrl: URL,
    stateScope: StateScope | undefined,
    workerTimings: Readonly<{
      readonly doInputRestoreReadinessMs: number;
      readonly doContainerExecutionResponseBufferMs: number;
    }>,
    expectedLeaseToken?: string,
  ): Promise<Response> {
    const planArtifactPersistenceStartedAt = monotonicNow();
    const payload = await readJsonObject(
      runnerResponse,
      this.#artifactLimits.runnerResponse,
    );
    const artifact = recordField(payload, "planArtifact");
    if (!artifact || stringField(artifact, "kind") !== "runner-local") {
      return jsonResponse(
        {
          ...payload,
          workerTimings: {
            ...workerTimings,
            doPlanArtifactPersistenceMs: elapsedMilliseconds(
              planArtifactPersistenceStartedAt,
            ),
          },
        },
        runnerResponse.status,
      );
    }
    const artifactResponse = await this.#containerFetch(
      new Request(artifactUrl(baseUrl, runId), { method: "GET" }),
    );
    if (!artifactResponse.ok) {
      throw new Error(
        `container plan artifact fetch failed: ${artifactResponse.status}`,
      );
    }
    const bytes = await readBoundedResponseBytes(
      artifactResponse,
      "plan",
      this.#artifactLimits.plan,
    );
    const digest = await digestBytes(bytes);
    const expectedDigest = stringField(artifact, "digest");
    if (expectedDigest && expectedDigest !== digest) {
      throw new Error(`container plan artifact digest mismatch: ${digest}`);
    }
    const bucket = this.#planArtifactBucket();
    const key = planArtifactKey(runId, stateScope);
    // At-rest encryption (spec invariant #13): the plan binary is sealed with
    // the same AES-GCM primitive as state. The object key gains `.enc`; the
    // object-storage ref the consumer restores from still names the plaintext
    // key so #restorePlanArtifact maps it back to `<key>.enc` transparently.
    const sealed = await this.#stateCrypto().seal(bytes);
    await putR2ObjectWithRetry(
      this.#storedBucket("artifacts", runId, stateScope, expectedLeaseToken),
      encryptedKey(key),
      sealed.ciphertext,
      {
        httpMetadata: { contentType: ENCRYPTED_ARTIFACT_CONTENT_TYPE },
        customMetadata: {
          "takosumi-plan-run-id": runId,
          "takosumi-content-digest": digest,
          "takosumi-ciphertext-length": String(sealed.ciphertextLength),
          "takosumi-encryption-format": sealed.format,
        },
      },
      "plan artifact",
    );
    // Provider lockfile bytes are captured by the runner immediately after
    // init. Promote them before returning any successful plan response so the
    // PlanRun can never claim portable lockfile continuity without a durable
    // encrypted object.
    const providerLockArtifact =
      await this.#persistProviderLockfileArtifact(
        runId,
        payload,
        baseUrl,
        stateScope,
        expectedLeaseToken,
      );
    // Plan JSON sits beside the binary; encrypt it too when the runner produced
    // it (the runner exposes it on the /artifacts/tfplan-json route).
    await this.#persistPlanJsonArtifact(runId, baseUrl, stateScope, expectedLeaseToken);
    return jsonResponse(
      {
        ...payload,
        workerTimings: {
          ...workerTimings,
          doPlanArtifactPersistenceMs: elapsedMilliseconds(
            planArtifactPersistenceStartedAt,
          ),
        },
        planArtifact: {
          kind: "object-storage",
          ref: planArtifactRef(bucket, key),
          digest,
          contentType: PLAN_ARTIFACT_CONTENT_TYPE,
          // Plaintext length: the domain of `digest` and of the restore check.
          // The sealed R2 object is larger by the encryption envelope.
          sizeBytes: bytes.byteLength,
          createdAt: Date.now(),
        },
        ...(providerLockArtifact !== undefined
          ? { providerLockArtifact }
          : {}),
      },
      runnerResponse.status,
    );
  }

  async #persistProviderLockfileArtifact(
    runId: string,
    payload: Record<string, unknown>,
    baseUrl: URL,
    stateScope: StateScope | undefined,
    expectedLeaseToken?: string,
  ): Promise<Record<string, unknown> | null | undefined> {
    const raw = payload.providerLockArtifact;
    // Old runner images did not know this field. Preserve that unknown state;
    // the core treats it as historical digest-only and never fabricates a
    // portable lockfile reference.
    if (raw === undefined) return undefined;
    if (raw === null) {
      const providers = payload.requiredProviders;
      if (
        !Array.isArray(providers) ||
        providers.some(
          (provider) =>
            typeof provider !== "string" ||
            !isOpenTofuBuiltinProviderSource(provider),
        )
      ) {
        throw new Error(
          "provider lockfile artifact is explicitly absent without proof that the plan is provider-free",
        );
      }
      return null;
    }
    const artifact = recordField(payload, "providerLockArtifact");
    if (!artifact) {
      throw new Error("providerLockArtifact must be an object or null");
    }
    const kind = requiredStringField(artifact, "kind");
    const ref = requiredStringField(artifact, "ref");
    const expectedRef = `runner-local://${runId}/provider-lockfile`;
    if (kind !== "runner-local" || ref !== expectedRef) {
      throw new Error(
        "provider lockfile artifact ref must be the current run's runner-local artifact",
      );
    }
    const expectedDigest = requiredSha256DigestField(artifact, "digest");
    const providerLockDigest = requiredSha256DigestField(
      payload,
      "providerLockDigest",
    );
    if (providerLockDigest !== expectedDigest) {
      throw new Error(
        "provider lockfile artifact digest does not match providerLockDigest",
      );
    }
    const declaredSize = nonNegativeIntegerField(artifact, "sizeBytes");
    assertArtifactSize(
      "provider_lockfile",
      this.#artifactLimits.providerLockfile,
      declaredSize,
    );
    const contentType = stringField(artifact, "contentType");
    if (contentType && contentType !== PROVIDER_LOCKFILE_CONTENT_TYPE) {
      throw new Error("provider lockfile artifact content type is invalid");
    }
    const response = await this.#containerFetch(
      new Request(providerLockfileArtifactUrl(baseUrl, runId), {
        method: "GET",
      }),
    );
    if (!response.ok) {
      throw new Error(
        `container provider lockfile artifact fetch failed: ${response.status}`,
      );
    }
    const bytes = await readBoundedResponseBytes(
      response,
      "provider_lockfile",
      this.#artifactLimits.providerLockfile,
    );
    if (bytes.byteLength !== declaredSize) {
      throw new Error(
        `provider lockfile artifact size mismatch: expected ${declaredSize}, got ${bytes.byteLength}`,
      );
    }
    const digest = await digestBytes(bytes);
    if (digest !== expectedDigest) {
      throw new Error(`provider lockfile artifact digest mismatch: ${digest}`);
    }
    const key = providerLockfileArtifactKey(runId, stateScope);
    const sealed = await this.#stateCrypto().seal(bytes);
    const options: R2PutOptions = {
      httpMetadata: { contentType: ENCRYPTED_ARTIFACT_CONTENT_TYPE },
      customMetadata: {
        "takosumi-plan-run-id": runId,
        "takosumi-provider-lockfile": "true",
        "takosumi-content-digest": digest,
        "takosumi-size-bytes": String(bytes.byteLength),
        "takosumi-ciphertext-length": String(sealed.ciphertextLength),
        "takosumi-encryption-format": sealed.format,
      },
      onlyIf: { etagDoesNotMatch: "*" },
    };
    try {
      await putR2ObjectWithRetry(
        this.#storedBucket("artifacts", runId, stateScope, expectedLeaseToken),
        encryptedKey(key),
        sealed.ciphertext,
        options,
        "provider lockfile artifact",
      );
    } catch (error) {
      if (
        !(error instanceof R2ConditionalPutConflictError) &&
        !(error instanceof RunnerArtifactRelayInfrastructureError)
      ) {
        throw error;
      }
      await this.#assertExistingProviderLockfileArtifact(
        key,
        runId,
        expectedDigest,
        bytes.byteLength,
      );
    }
    return {
      kind: "object-storage",
      ref: planArtifactRef(this.#planArtifactBucket(), key),
      digest,
      contentType: PROVIDER_LOCKFILE_CONTENT_TYPE,
      sizeBytes: bytes.byteLength,
      createdAt: Date.now(),
    };
  }

  async #assertExistingProviderLockfileArtifact(
    key: string,
    runId: string,
    expectedDigest: string,
    expectedSize: number,
  ): Promise<void> {
    await this.#readProviderLockfilePlaintext(
      key,
      runId,
      expectedDigest,
      expectedSize,
    );
  }

  /**
   * Reopens one immutable encrypted provider-lockfile object through the same
   * private artifact-store boundary used by the promotion conflict/replay
   * path. The plaintext is returned for a future operator-private transfer
   * reader; no HTTP/public route exposes it here.
   */
  async #readProviderLockfilePlaintext(
    key: string,
    runId: string,
    expectedDigest: string,
    expectedSize: number,
  ): Promise<Uint8Array> {
    const object = await this.#storedBucket("artifacts").get(encryptedKey(key));
    if (!object) {
      throw new RunnerArtifactRelayInfrastructureError();
    }
    const metadata = object.customMetadata;
    if (
      object.httpMetadata?.contentType !== ENCRYPTED_ARTIFACT_CONTENT_TYPE ||
      metadata?.["takosumi-plan-run-id"] !== runId ||
      metadata?.["takosumi-provider-lockfile"] !== "true" ||
      metadata?.["takosumi-content-digest"] !== expectedDigest ||
      metadata?.["takosumi-size-bytes"] !== String(expectedSize) ||
      metadata?.["takosumi-encryption-format"] !== "aes-gcm-bytes-v2" ||
      metadata?.["takosumi-ciphertext-length"] !== String(object.size)
    ) {
      throw new Error("provider lockfile artifact immutable identity mismatch");
    }
    const ciphertext = await readBoundedR2ObjectBytes(
      object,
      "provider_lockfile",
      maxStateArtifactCiphertextBytes(this.#artifactLimits.providerLockfile),
    );
    const plaintext = await this.#stateCrypto().open(
      ciphertext,
      expectedDigest,
    );
    if (
      plaintext.byteLength !== expectedSize ||
      (await digestBytes(plaintext)) !== expectedDigest
    ) {
      throw new Error("provider lockfile artifact immutable bytes mismatch");
    }
    return plaintext;
  }

  // Pull the `tofu show -json tfplan` JSON from the container (when present) and
  // persist it encrypted alongside the plan binary under the run-scoped
  // `plan.json.zst.enc` key when stateScope is available.
  async #persistPlanJsonArtifact(
    runId: string,
    baseUrl: URL,
    stateScope: StateScope | undefined,
    expectedLeaseToken?: string,
  ): Promise<void> {
    const response = await this.#containerFetch(
      new Request(planJsonArtifactUrl(baseUrl, runId), { method: "GET" }),
    );
    if (response.status === 404) return;
    if (!response.ok) {
      throw new Error(
        `container plan-json artifact fetch failed: ${response.status}`,
      );
    }
    const maxBytes = planJsonArtifactMaxBytes(this.env);
    let bytes: Uint8Array;
    try {
      bytes = await readBoundedResponseBytes(response, "plan_json", maxBytes);
    } catch (error) {
      if (!(error instanceof RunnerArtifactSizeLimitError)) throw error;
      console.warn("skipping oversized OpenTofu plan JSON artifact", {
        artifact: "plan_json",
        reason: "artifact_size_limit",
        sizeBytes: error.observedBytes,
        maxBytes,
      });
      return;
    }
    const digest = await digestBytes(bytes);
    const sealed = await this.#stateCrypto().seal(zstdCompressRaw(bytes));
    await putR2ObjectWithRetry(
      this.#storedBucket("artifacts", runId, stateScope, expectedLeaseToken),
      encryptedKey(planJsonArtifactKey(runId, stateScope)),
      sealed.ciphertext,
      {
        httpMetadata: { contentType: ENCRYPTED_ARTIFACT_CONTENT_TYPE },
        customMetadata: {
          "takosumi-plan-run-id": runId,
          "takosumi-content-digest": digest,
          "takosumi-ciphertext-length": String(sealed.ciphertextLength),
          "takosumi-encryption-format": sealed.format,
        },
      },
      "plan json artifact",
    );
  }

  async #restorePlanArtifact(
    runId: string,
    requestPayload: unknown,
    baseUrl: URL,
    planOriginRunId?: string,
  ): Promise<{ readonly bytes: Uint8Array; readonly digest: string }> {
    const artifact = recordField(requestPayload, "planArtifact");
    if (!artifact || stringField(artifact, "kind") !== "object-storage") {
      throw new Error("OpenTofu saved Plan artifact is unavailable");
    }
    const key = planArtifactKeyFromRef(
      requiredStringField(artifact, "ref"),
      this.#planArtifactBucket(),
    );
    if (planOriginRunId && key !== planArtifactKey(planOriginRunId) &&
      key !== planArtifactKey(planOriginRunId, parseStateScope(requestPayload))) {
      throw new Error("saved Plan artifact does not belong to the declared Plan origin");
    }
    const expectedDigest = requiredSha256DigestField(artifact, "digest");
    const expectedSize = artifact.sizeBytes === undefined
      ? undefined
      : positiveIntegerField(artifact, "sizeBytes");
    // Reject an absurd recorded size before any read. The bound is the
    // plaintext limit, so a legacy row that recorded the sealed length of a
    // Plan whose envelope pushes it past that limit (within 33 bytes for the
    // v2 magic + IV + tag; wider for the older base64 format) fails closed
    // here. Re-plan it rather than widening this pre-read bound.
    if (expectedSize !== undefined) {
      assertArtifactSize("plan", this.#artifactLimits.plan, expectedSize);
    }
    // The plan binary is stored encrypted at `<key>.enc`; plaintext plan
    // objects are not a valid restore source.
    const { plaintext: bytes, ciphertextByteLength } =
      await this.#readPlanArtifact(key, expectedDigest);
    // `sizeBytes` is the plaintext length, the same domain as `digest`.
    // PlanRuns persisted before that was corrected recorded the sealed R2
    // object length instead. That value still names this exact authenticated
    // object (AES-GCM open + plaintext digest above), so accept it rather than
    // stranding every already-reviewed Plan.
    if (
      expectedSize !== undefined &&
      bytes.byteLength !== expectedSize &&
      ciphertextByteLength !== expectedSize
    ) {
      throw new Error("OpenTofu saved Plan artifact size mismatch");
    }
    const response = await this.#containerFetch(
      new Request(artifactUrl(baseUrl, runId), {
        method: "PUT",
        headers: { "content-type": PLAN_ARTIFACT_CONTENT_TYPE },
        body: toArrayBuffer(bytes),
      }),
    );
    if (!response.ok) {
      throw new Error(
        `container plan artifact restore failed: ${response.status}`,
      );
    }
    return { bytes, digest: expectedDigest };
  }

  async #readSavedPlanMetadata(
    runId: string,
    baseUrl: URL,
    plan: { readonly bytes: Uint8Array; readonly digest: string },
  ): Promise<OpenTofuStateMetadata> {
    const metadataResponse = await this.#containerFetch(
      new Request(new URL(`/runs/${encodeURIComponent(runId)}/plan-state-metadata`, baseUrl), {
        method: "POST",
        headers: { "content-type": PLAN_ARTIFACT_CONTENT_TYPE,
          "x-takosumi-plan-digest": plan.digest },
        body: toArrayBuffer(plan.bytes),
      }),
    );
    if (!metadataResponse.ok) {
      throw new Error("OpenTofu saved Plan metadata preflight rejected");
    }
    const metadataBytes = await readBoundedResponseBytes(
      metadataResponse, "runner_response", 1024,
    );
    return parseRunnerStateMetadata(metadataBytes);
  }

  // Compatibility image release: preserve the reviewed artifact authority
  // check before dispatch, but do not PUT to the old runner's missing route.
  // The image independently fences the post-init digest before provider work.
  async #verifyReviewedProviderLockfileWithoutRestore(
    runId: string,
    requestPayload: unknown,
  ): Promise<void> {
    const planRun = recordField(requestPayload, "planRun");
    if (!planRun) return;
    const rawArtifact = planRun.providerLockArtifact;
    if (rawArtifact === undefined || rawArtifact === null) {
      if (rawArtifact === null && stringField(planRun, "providerLockDigest")) {
        throw new Error("provider-free Plan has an unexpected lock digest");
      }
      return;
    }
    const artifact = recordField(planRun, "providerLockArtifact");
    const planArtifact = recordField(requestPayload, "planArtifact");
    if (
      !artifact ||
      stringField(planRun, "id") !== runId ||
      !planArtifact ||
      stringField(artifact, "kind") !== "object-storage"
    ) {
      throw new Error("reviewed Plan provider lock authority is invalid");
    }
    const expectedDigest = requiredSha256DigestField(
      planRun,
      "providerLockDigest",
    );
    if (requiredSha256DigestField(artifact, "digest") !== expectedDigest) {
      throw new Error("reviewed Plan provider lock digest mismatch");
    }
    const expectedSize = nonNegativeIntegerField(artifact, "sizeBytes");
    assertArtifactSize(
      "provider_lockfile",
      this.#artifactLimits.providerLockfile,
      expectedSize,
    );
    if (
      stringField(artifact, "contentType") !== undefined &&
      stringField(artifact, "contentType") !== PROVIDER_LOCKFILE_CONTENT_TYPE
    ) {
      throw new Error("reviewed Plan provider lock content type is invalid");
    }
    const bucket = this.#planArtifactBucket();
    const planKey = planArtifactKeyFromRef(
      requiredStringField(planArtifact, "ref"),
      bucket,
    );
    const ownLegacyPlanKey = planArtifactKey(runId);
    const ownScopedPlanSuffix = `/runs/${safeKeySegment(runId)}/plan.bin`;
    if (
      planKey !== ownLegacyPlanKey &&
      !planKey.endsWith(ownScopedPlanSuffix)
    ) {
      throw new Error("reviewed Plan artifact does not belong to this run");
    }
    const expectedKey = `${planKey.slice(0, planKey.lastIndexOf("/"))}/provider-lockfile.hcl`;
    if (requiredStringField(artifact, "ref") !== planArtifactRef(bucket, expectedKey)) {
      throw new Error(
        "reviewed Plan provider lock ref does not match Plan artifact",
      );
    }
    await this.#readProviderLockfilePlaintext(
      expectedKey,
      runId,
      expectedDigest,
      expectedSize,
    );
  }

  async #readPlanArtifact(
    key: string,
    expectedDigest: string,
  ): Promise<{
    readonly plaintext: Uint8Array;
    readonly ciphertextByteLength: number;
  }> {
    const encrypted = await this.#storedBucket("artifacts").get(encryptedKey(key));
    if (!encrypted) {
      throw new Error(`plan artifact object not found: ${key}`);
    }
    const ciphertext = await readBoundedR2ObjectBytes(
      encrypted,
      "plan",
      maxStateArtifactCiphertextBytes(this.#artifactLimits.plan),
    );
    const plaintext = await this.#stateCrypto().open(
      ciphertext,
      expectedDigest,
    );
    assertArtifactSize("plan", this.#artifactLimits.plan, plaintext.byteLength);
    return { plaintext, ciphertextByteLength: ciphertext.byteLength };
  }

  async #restoreStateArtifact(
    runId: string,
    keys: readonly string[],
    baseUrl: URL,
  ): Promise<OpenTofuStateMetadata | undefined> {
    for (const key of keys) {
      const object = await this.#storedBucket("artifacts").get(encryptedKey(key));
      if (!object) continue;
      const ciphertext = await readBoundedR2ObjectBytes(
        object,
        "state",
        maxStateArtifactCiphertextBytes(this.#artifactLimits.state),
      );
      const bytes = await this.#stateCrypto().open(
        ciphertext,
        object.customMetadata?.["takosumi-content-digest"],
      );
      assertArtifactSize("state", this.#artifactLimits.state, bytes.byteLength);
      const metadata = parseOpenTofuStateMetadata(bytes);
      await this.#ensureContainerReady(baseUrl);
      const response = await this.#containerFetch(
        new Request(stateArtifactUrl(baseUrl, runId), {
          method: "PUT",
          headers: { "content-type": STATE_ARTIFACT_CONTENT_TYPE },
          body: toArrayBuffer(bytes),
        }),
      );
      if (!response.ok) {
        throw new Error(
          `container state artifact restore failed: ${response.status}`,
        );
      }
      return metadata;
    }
  }

  async #persistStateArtifact(
    runId: string,
    keys: readonly string[],
    baseUrl: URL,
    requestPayload: unknown,
    action: "apply" | "destroy",
    runnerPayload: Record<string, unknown>,
    mutationDispatch: RunnerMutationDispatchRecord,
  ): Promise<Response | undefined> {
    let response: Response;
    try {
      response = await this.#containerFetch(
        new Request(stateArtifactUrl(baseUrl, runId), { method: "GET" }),
      );
    } catch (error) {
      return await this.#recordMutationIndeterminate(mutationDispatch, error);
    }
    if (response.status === 404) return undefined;
    if (!response.ok) {
      throw new Error(
        `container state artifact fetch failed: ${response.status}`,
      );
    }
    let bytes: Uint8Array;
    try {
      bytes = await readBoundedResponseBytes(
        response,
        "state",
        this.#artifactLimits.state,
      );
    } catch (error) {
      if (error instanceof RunnerArtifactSizeLimitError) throw error;
      return await this.#recordMutationIndeterminate(mutationDispatch, error);
    }
    const sealed = await this.#stateCrypto().seal(bytes);
    const executionEvidence = mutationExecutionEvidenceFromRunnerPayload(
      requestPayload,
      runnerPayload,
      action,
      mutationDispatch,
      "committed",
    );
    for (const key of keys) {
      const encryptedStateKey = encryptedKey(key);
      const evidenceArtifact = await this.#persistExecutionEvidenceObject(
        this.#storedBucket("artifacts"),
        executionEvidenceObjectKey(encryptedStateKey),
        runId,
        action,
        executionEvidence,
      );
      await putR2ObjectWithRetry(
        this.#storedBucket("artifacts"),
        encryptedStateKey,
        sealed.ciphertext,
        {
          httpMetadata: { contentType: ENCRYPTED_ARTIFACT_CONTENT_TYPE },
          customMetadata: {
            "takosumi-run-id": runId,
            "takosumi-content-digest": sealed.contentDigest,
            "takosumi-ciphertext-length": String(sealed.ciphertextLength),
            "takosumi-encryption-format": sealed.format,
            "takosumi-execution-evidence-ref": evidenceArtifact.ref,
            "takosumi-execution-evidence-digest": evidenceArtifact.digest,
          },
        },
        "state artifact",
      );
    }
    // Legacy R2_ARTIFACTS state paths are still supported for historical
    // requests, but new successful mutations must carry the same receipt as
    // the environment-scoped R2_STATE path. Return the enriched payload so the
    // controller can enforce the evidence before publishing a terminal Run.
    return jsonResponse(
      { ...runnerPayload, executionEvidence },
      200,
    );
  }

  #planArtifactBucket(): string {
    const configured = this.env.R2_ARTIFACTS_BUCKET_NAME;
    return typeof configured === "string" && configured.trim().length > 0
      ? configured.trim()
      : DEFAULT_PLAN_ARTIFACT_BUCKET;
  }
};

export const OpenTofuRunnerObject = createOpenTofuRunnerObjectClass(
  OpenTofuRunnerContainerBase,
);
export type OpenTofuRunnerObject = InstanceType<typeof OpenTofuRunnerObject>;
const LocalProxyRunnerObject = createOpenTofuRunnerObjectClass(LocalContainerRuntime);
const LocalRunnerDurableObject: new (ctx: ContainerHostContext, env: CloudflareWorkerEnv) => object =
  await import("cloudflare:workers").then(
    ({ DurableObject }) => DurableObject,
    () => LocalContainerRuntime,
  );

/**
 * Miniflare must not bind the Container-derived class directly: it interprets
 * that binding as a Cloudflare Container and rejects it before the local proxy
 * can run. Use the local relay implementation and workerd's DurableObject base
 * so RunOwner can inspect and adopt persisted mutation receipts by private RPC.
 */
export class LocalSubstrateOpenTofuRunnerProxyObject extends LocalRunnerDurableObject {
  readonly #delegate: OpenTofuRunnerObject;

  constructor(ctx: ContainerHostContext, env: CloudflareWorkerEnv) {
    if (
      env.LOCAL_SUBSTRATE_TEST_BED !== "1" ||
      !env.TAKOSUMI_LOCAL_OPENTOFU_RUNNER_URL?.trim()
    ) {
      throw new Error(
        "LocalSubstrateOpenTofuRunnerProxyObject is local-substrate-only",
      );
    }
    super(ctx, env);
    this.#delegate = new LocalProxyRunnerObject(ctx, env);
  }

  fetch(request: Request): Promise<Response> {
    return this.#delegate.fetch(request);
  }

  alarm(alarmProps?: unknown): Promise<void> {
    return this.#delegate.alarm(alarmProps);
  }

  inspectMutationAuthority(
    applyRunId: string,
    action: RunnerMutationAction,
  ): Promise<RunnerMutationAuthorityInspection> {
    return this.#delegate.inspectMutationAuthority(applyRunId, action);
  }

  adoptDeterminedMutation(
    applyRunId: string,
    action: RunnerMutationAction,
    allocation: Parameters<OpenTofuRunnerObject["adoptDeterminedMutation"]>[2],
  ): Promise<Response> {
    return this.#delegate.adoptDeterminedMutation(applyRunId, action, allocation);
  }
}

export function localOpenTofuRunnerProxyUrl(
  env: Pick<
    CloudflareWorkerEnv,
    "LOCAL_SUBSTRATE_TEST_BED" | "TAKOSUMI_LOCAL_OPENTOFU_RUNNER_URL"
  >,
): URL | undefined {
  const raw = env.TAKOSUMI_LOCAL_OPENTOFU_RUNNER_URL?.trim();
  if (!raw) return undefined;
  if (env.LOCAL_SUBSTRATE_TEST_BED !== "1") {
    throw new Error(
      "TAKOSUMI_LOCAL_OPENTOFU_RUNNER_URL requires LOCAL_SUBSTRATE_TEST_BED=1",
    );
  }
  const url = new URL(raw);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(
      "TAKOSUMI_LOCAL_OPENTOFU_RUNNER_URL must use http or https",
    );
  }
  if (!url.pathname.endsWith("/")) url.pathname = `${url.pathname}/`;
  return url;
}

export async function proxyLocalOpenTofuRunnerRequest(
  request: Request,
  baseUrl: URL,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const source = new URL(request.url);
  const target = new URL(`${source.pathname}${source.search}`, baseUrl);
  return await fetcher(new Request(target, request));
}

async function putR2ObjectWithRetry(
  bucket: R2Bucket,
  key: string,
  value: ReadableStream | ArrayBuffer | ArrayBufferView | string | null,
  options: R2PutOptions | undefined,
  context: string,
  control?: {
    readonly signal?: AbortSignal;
    readonly assertAuthority?: () => Promise<void>;
  },
): Promise<R2Object> {
  for (let attempt = 1; attempt <= R2_PUT_RETRY_ATTEMPTS; attempt += 1) {
    await assertR2PutAuthority(control);
    try {
      const object = await bucket.put(key, value, options);
      await assertR2PutAuthority(control);
      if (!object) {
        throw new R2ConditionalPutConflictError();
      }
      return object;
    } catch (error) {
      await assertR2PutAuthority(control);
      if (error instanceof R2ConditionalPutConflictError) throw error;
      if (options?.onlyIf?.etagDoesNotMatch === "*") {
        throw new RunnerArtifactRelayInfrastructureError();
      }
      if (attempt >= R2_PUT_RETRY_ATTEMPTS || !isRetryableR2PutError(error)) {
        throw new Error(
          `runner R2 ${runnerR2LogArtifact(context, key)} put failed after ${attempt} attempt${
            attempt === 1 ? "" : "s"
          }`,
        );
      }
      console.warn("OpenTofu runner R2 put failed; retrying", {
        artifact: runnerR2LogArtifact(context, key),
        attempt,
        maxAttempts: R2_PUT_RETRY_ATTEMPTS,
        reason: RUNNER_R2_LOG_REASON.putRetryable,
        errorName: safeRunnerErrorName(error),
      });
      await abortableRunnerSleep(
        Math.min(
          R2_PUT_RETRY_MAX_MS,
          R2_PUT_RETRY_BASE_MS * 2 ** (attempt - 1),
        ),
        control?.signal,
      );
      await assertR2PutAuthority(control);
    }
  }
  throw new Error("runner R2 put retry budget exhausted");
}

async function assertR2PutAuthority(control?: {
  readonly signal?: AbortSignal;
  readonly assertAuthority?: () => Promise<void>;
}): Promise<void> {
  if (!control) return;
  if (control.signal) assertRequestNotAborted(control.signal);
  await control.assertAuthority?.();
  if (control.signal) assertRequestNotAborted(control.signal);
}

class R2ConditionalPutConflictError extends Error {
  constructor() {
    super("runner R2 conditional put conflict");
    this.name = "R2ConditionalPutConflictError";
  }
}

class RunnerRestoreFenceLostError extends Error {
  constructor() {
    super("runner Restore fence is no longer current");
    this.name = "RunnerRestoreFenceLostError";
  }
}

/** The caller's deadline left too little time to dispatch a mutation. */
class RunnerRunDeadlineExceededError extends Error {
  constructor() {
    super("runner run deadline leaves no time for provider dispatch");
    this.name = "RunnerRunDeadlineExceededError";
  }
}

class AsyncSerialLock {
  #tail: Promise<void> = Promise.resolve();

  async run<T>(operation: () => Promise<T>): Promise<T> {
    const previous = this.#tail;
    let release!: () => void;
    this.#tail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await operation();
    } finally {
      release();
    }
  }
}

async function scheduleEarlierAlarm(
  storage: Pick<ContainerHostStorageTransaction, "getAlarm" | "setAlarm">,
  scheduledTime: number,
): Promise<void> {
  const current = await storage.getAlarm();
  if (current === null || current > scheduledTime) {
    await storage.setAlarm(scheduledTime);
  }
}

const RUNNER_ARTIFACT_RELAY_AMBIGUOUS_CODE = "runner_artifact_relay_ambiguous";

class RunnerArtifactRelayInfrastructureError extends Error {
  readonly code = RUNNER_ARTIFACT_RELAY_AMBIGUOUS_CODE;

  constructor() {
    super("runner R2 immutable put outcome is ambiguous");
    this.name = "RunnerArtifactRelayInfrastructureError";
  }
}

function isRetryableR2PutError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /(?:10043|cloudflarestatus\.com|internal error|timed?\s*out|timeout|fetch failed|ECONNRESET|ETIMEDOUT|EAI_AGAIN)/iu.test(
    message,
  );
}

function artifactUrl(baseUrl: URL, runId: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/runs/${encodeURIComponent(runId)}/artifacts/tfplan`;
  url.search = "";
  return url.toString();
}

function providerLockfileArtifactUrl(baseUrl: URL, runId: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/runs/${encodeURIComponent(runId)}/artifacts/tf-lockfile`;
  url.search = "";
  return url.toString();
}

function isRunDispatchRequest(request: Request): boolean {
  if (request.method !== "POST") return false;
  return /^\/runs\/[^/]+$/.test(new URL(request.url).pathname);
}

function runnerRelayOperation(request: Request): "run_dispatch" | "other" {
  return isRunDispatchRequest(request) ? "run_dispatch" : "other";
}

function runnerR2LogArtifact(context: string, key: string): string {
  switch (context) {
    case "source archive":
      return RUNNER_R2_LOG_ARTIFACT.sourceArchive;
    case "state object":
      return RUNNER_R2_LOG_ARTIFACT.stateObject;
    case "raw outputs":
      return RUNNER_R2_LOG_ARTIFACT.rawOutputs;
    case "restored state stage":
      return RUNNER_R2_LOG_ARTIFACT.restoredStateObject;
    case "plan artifact":
      return RUNNER_R2_LOG_ARTIFACT.planArtifact;
    case "provider lockfile artifact":
      return RUNNER_R2_LOG_ARTIFACT.providerLockfileArtifact;
    case "plan json artifact":
      return RUNNER_R2_LOG_ARTIFACT.planJsonArtifact;
    case "state artifact":
      return RUNNER_R2_LOG_ARTIFACT.stateArtifact;
    case "state pointer cache":
      return RUNNER_R2_LOG_ARTIFACT.statePointer;
    default:
      return key.endsWith("/current.json")
        ? RUNNER_R2_LOG_ARTIFACT.statePointer
        : RUNNER_R2_LOG_ARTIFACT.other;
  }
}

function runnerArtifactLimits(env: CloudflareWorkerEnv): RunnerArtifactLimits {
  return {
    sourceArchive: configuredArtifactLimit(
      env,
      RUNNER_ARTIFACT_LIMIT_ENV.sourceArchive,
      RUNNER_ARTIFACT_LIMIT_DEFAULTS.sourceArchive,
    ),
    state: configuredArtifactLimit(
      env,
      RUNNER_ARTIFACT_LIMIT_ENV.state,
      RUNNER_ARTIFACT_LIMIT_DEFAULTS.state,
    ),
    plan: configuredArtifactLimit(
      env,
      RUNNER_ARTIFACT_LIMIT_ENV.plan,
      RUNNER_ARTIFACT_LIMIT_DEFAULTS.plan,
    ),
    // The lockfile cap is intentionally fixed to the existing configuration
    // max-file limit; unlike the larger plan cap it must never be operator
    // widened for a private continuity artifact.
    providerLockfile: RUNNER_ARTIFACT_LIMIT_DEFAULTS.providerLockfile,
    output: configuredArtifactLimit(
      env,
      RUNNER_ARTIFACT_LIMIT_ENV.output,
      RUNNER_ARTIFACT_LIMIT_DEFAULTS.output,
    ),
    runnerResponse: configuredArtifactLimit(
      env,
      RUNNER_ARTIFACT_LIMIT_ENV.runnerResponse,
      RUNNER_ARTIFACT_LIMIT_DEFAULTS.runnerResponse,
    ),
    statePointer: RUNNER_ARTIFACT_LIMIT_DEFAULTS.statePointer,
    failureDetail: RUNNER_ARTIFACT_LIMIT_DEFAULTS.failureDetail,
  };
}

function configuredArtifactLimit(
  env: CloudflareWorkerEnv,
  name: string,
  hardMaximum: number,
): number {
  const raw = (env as unknown as Readonly<Record<string, unknown>>)[name];
  const parsed =
    typeof raw === "number" || typeof raw === "string" ? Number(raw) : NaN;
  return Number.isSafeInteger(parsed) && parsed > 0
    ? Math.min(parsed, hardMaximum)
    : hardMaximum;
}

function assertArtifactSize(
  artifact: RunnerArtifactKind,
  maxBytes: number,
  observedBytes: number,
): void {
  if (observedBytes > maxBytes) {
    throw new RunnerArtifactSizeLimitError(artifact, maxBytes, observedBytes);
  }
}

/**
 * Reads an HTTP body without ever invoking the runtime's unbounded
 * `arrayBuffer()`/`text()` helpers. A trustworthy Content-Length can reject
 * oversized bodies before the first allocation; absent, invalid, or forged
 * lengths still pass through the byte-counting stream guard.
 */
export async function readBoundedResponseBytes(
  response: Response,
  artifact: RunnerArtifactKind,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal) assertRequestNotAborted(signal);
  const declaredLength = parseContentLength(
    response.headers.get("content-length"),
  );
  if (declaredLength !== undefined && declaredLength > maxBytes) {
    await cancelResponseBody(response);
    throw new RunnerArtifactSizeLimitError(artifact, maxBytes, declaredLength);
  }
  if (!response.body) return new Uint8Array();

  const initialCapacity =
    declaredLength !== undefined
      ? declaredLength
      : Math.min(BOUNDED_STREAM_INITIAL_BYTES, maxBytes);
  let buffer = new Uint8Array(initialCapacity);
  let length = 0;
  const reader = response.body.getReader();
  const abortRead = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", abortRead, { once: true });
  try {
    while (true) {
      if (signal) assertRequestNotAborted(signal);
      const { done, value } = await reader.read();
      if (signal) assertRequestNotAborted(signal);
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      const nextLength = length + chunk.byteLength;
      if (!Number.isSafeInteger(nextLength) || nextLength > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The deterministic limit error is authoritative.
        }
        throw new RunnerArtifactSizeLimitError(
          artifact,
          maxBytes,
          Number.isSafeInteger(nextLength) ? nextLength : maxBytes + 1,
        );
      }
      if (nextLength > buffer.byteLength) {
        const doubled =
          buffer.byteLength === 0
            ? Math.min(BOUNDED_STREAM_INITIAL_BYTES, maxBytes)
            : Math.min(buffer.byteLength * 2, maxBytes);
        const nextCapacity = Math.max(nextLength, doubled);
        const replacement = new Uint8Array(nextCapacity);
        replacement.set(buffer.subarray(0, length));
        buffer = replacement;
      }
      buffer.set(chunk, length);
      length = nextLength;
    }
  } finally {
    signal?.removeEventListener("abort", abortRead);
    reader.releaseLock();
  }
  if (signal) assertRequestNotAborted(signal);
  return buffer.subarray(0, length);
}

async function readBoundedR2ObjectBytes(
  object: R2ObjectBody,
  artifact: RunnerArtifactKind,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal) assertRequestNotAborted(signal);
  assertR2ObjectDeclaredSize(object, artifact, maxBytes);
  // The current Cloudflare R2ObjectBody exposes `body`, while the repository's
  // narrow binding/test doubles still model only arrayBuffer(). Prefer the real
  // stream so a future adapter cannot forge `size` and force an unbounded read.
  const body = (
    object as unknown as {
      readonly body?: ReadableStream<Uint8Array>;
    }
  ).body;
  if (body) {
    return await readBoundedResponseBytes(
      new Response(body, {
        headers: { "content-length": String(object.size) },
      }),
      artifact,
      maxBytes,
      signal,
    );
  }
  if (signal) assertRequestNotAborted(signal);
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (signal) assertRequestNotAborted(signal);
  // R2's size is authoritative in production; checking the materialized bytes
  // as well keeps test doubles and future adapters fail-closed.
  assertArtifactSize(artifact, maxBytes, bytes.byteLength);
  return bytes;
}

function assertR2ObjectDeclaredSize(
  object: R2Object,
  artifact: RunnerArtifactKind,
  maxBytes: number,
): void {
  if (!Number.isSafeInteger(object.size) || object.size < 0) {
    throw new RunnerArtifactSizeLimitError(artifact, maxBytes, maxBytes + 1);
  }
  assertArtifactSize(artifact, maxBytes, object.size);
}

function parseContentLength(value: string | null): number | undefined {
  if (value === null || !/^(?:0|[1-9][0-9]*)$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

async function cancelResponseBody(response: Response): Promise<void> {
  if (!response.body) return;
  try {
    await response.body.cancel();
  } catch {
    // Best effort only; the caller still receives the deterministic limit error.
  }
}

async function bufferedResponse(
  response: Response,
  maxBytes: number,
): Promise<Response> {
  const body = await readBoundedResponseBytes(
    response,
    "runner_response",
    maxBytes,
  );
  return new Response(toArrayBuffer(body), {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}

function containerHealthUrl(baseUrl: URL): string {
  const url = new URL(baseUrl);
  url.pathname = "/healthz";
  url.search = "";
  return url.toString();
}

function isContainerNotRunningError(error: unknown): boolean {
  return (
    error instanceof Error && CONTAINER_NOT_RUNNING_PATTERN.test(error.message)
  );
}

function safeRunnerErrorName(error: unknown): string {
  if (error instanceof DOMException) return "DOMException";
  if (error instanceof TypeError) return "TypeError";
  if (error instanceof RangeError) return "RangeError";
  if (error instanceof SyntaxError) return "SyntaxError";
  if (error instanceof Error) return "Error";
  return "NonError";
}

function safeRunnerFailureReason(error: unknown): RunnerFailureReason {
  if (error instanceof RunnerArtifactSizeLimitError) {
    return "artifact_size_limit";
  }
  if (error instanceof RunnerArtifactRelayInfrastructureError) {
    return "artifact_durability_ambiguous";
  }
  if (error instanceof R2ConditionalPutConflictError) {
    return "artifact_authority_conflict";
  }
  if (error instanceof RunnerRestoreFenceLostError) {
    return "restore_fence_lost";
  }
  if (error instanceof RunnerRunDeadlineExceededError) {
    return "run_deadline_exceeded";
  }
  if (error instanceof DOMException && error.name === "AbortError") {
    return "request_aborted";
  }
  if (isContainerNotRunningError(error)) {
    return "container_unavailable";
  }
  return "relay_failure";
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

async function abortableRunnerSleep(
  ms: number,
  signal: AbortSignal | undefined,
): Promise<void> {
  if (!signal) {
    await sleep(ms);
    return;
  }
  assertRequestNotAborted(signal);
  await new Promise<void>((resolve, reject) => {
    const timeout = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timeout);
      reject(new DOMException("runner request aborted", "AbortError"));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  assertRequestNotAborted(signal);
}

function assertRequestNotAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new DOMException("runner request aborted", "AbortError");
  }
}

function stateArtifactUrl(baseUrl: URL, runId: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/runs/${encodeURIComponent(runId)}/artifacts/tfstate`;
  url.search = "";
  return url.toString();
}

function sourceArchiveUrl(baseUrl: URL, runId: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/runs/${encodeURIComponent(runId)}/artifacts/source-archive`;
  url.search = "";
  return url.toString();
}

// M2: restore route the DO PUTs the snapshotted source archive to. The runner
// server extracts it into /work/source as the source tree for build/plan.
function sourceArchiveRestoreUrl(baseUrl: URL, runId: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/runs/${encodeURIComponent(runId)}/source-archive/restore`;
  url.search = "";
  return url.toString();
}

function planJsonArtifactUrl(baseUrl: URL, runId: string): string {
  const url = new URL(baseUrl);
  url.pathname = `/runs/${encodeURIComponent(runId)}/artifacts/tfplan-json`;
  url.search = "";
  return url.toString();
}

function planJsonArtifactMaxBytes(env: CloudflareWorkerEnv): number {
  const parsed = Number(env.TAKOSUMI_PLAN_JSON_ARTIFACT_MAX_BYTES);
  return Number.isSafeInteger(parsed) && parsed > 0
    ? Math.min(parsed, DEFAULT_PLAN_JSON_ARTIFACT_MAX_BYTES)
    : DEFAULT_PLAN_JSON_ARTIFACT_MAX_BYTES;
}

// ===========================================================================
// R2_STATE keys (spec §20 / §26):
//   {persisted Capsule root}/environments/{environment}/state-versions/{NNNNNNNN}.tfstate.enc
//   {persisted Capsule root}/environments/{environment}/state-versions/current.json
// The generation is owned by the controller (other lane); the DO formats it as
// an 8-digit, zero-padded segment for the object key.
// ===========================================================================

function stateScopePrefix(scope: StateScope): string {
  return `${stateSubjectRoot(scope)}/environments/${safeKeySegment(scope.environment)}/state-versions`;
}

/**
 * The state root of a scope. An app's `apps/{cap}` root is read back from the
 * stateRef Core allocated from its persisted `storage_root`. A legacy root is
 * still the one the dispatch's Workspace id names: the stateRef must match it
 * exactly (`assertStateRefForScope`), which keeps the check that a legacy
 * stateRef is the Capsule's persisted root. Until stage 9.5 gives the dispatch
 * the frozen scope, a legacy Capsule whose Workspace id moved is refused here
 * rather than written under a root no ledger value confirms.
 */
function stateSubjectRoot(scope: StateScope): string {
  const legacy = `workspaces/${safeKeySegment(scope.workspaceId)}/${scope.subjectKind === "resource" ? "resources" : "capsules"}/${safeKeySegment(scope.subjectId)}`;
  if (scope.subjectKind !== "capsule") return legacy;
  const app = `apps/${safeKeySegment(scope.subjectId)}`;
  const suffix = `/environments/${safeKeySegment(scope.environment)}/state-versions/${formatGeneration(scope.generation)}.tfstate.enc`;
  if (scope.subjectId === safeKeySegment(scope.subjectId) && scope.stateRef === `${app}${suffix}`) return app;
  return legacy;
}

/** The canonical Capsule root of an immutable StateVersion key, or undefined. */
function stateRootOfRef(stateRef: string, capsuleId: string): string | undefined {
  const match = /^(.+)\/environments\/[A-Za-z0-9._-]+\/state-versions\/[0-9]{8,}\.tfstate\.enc$/u.exec(stateRef);
  if (!match) return undefined;
  try {
    return capsuleArtifactRoot("", capsuleId, match[1]!);
  } catch {
    return undefined;
  }
}

/**
 * The owner binding of an encrypted Capsule state object (TASK-0118 P9.1-f).
 * An object written since 9.1-f names its Capsule and persisted root, and must
 * match the root of the key it belongs to; no Workspace is read. An object
 * written before names only its Workspace, which must equal
 * `legacyWorkspaceId` when one is given (an `apps/` key has none to compare).
 */
function stateObjectOwnerMatches(
  metadata: Record<string, string> | undefined,
  input: { readonly capsuleId: string; readonly root: string | undefined; readonly legacyWorkspaceId: string | undefined },
): boolean {
  if (metadata?.["takosumi-capsule-id"] !== input.capsuleId) return false;
  const root = metadata["takosumi-storage-root"];
  if (root !== undefined) return input.root !== undefined && root === input.root;
  const workspaceId = metadata["takosumi-workspace-id"];
  return typeof workspaceId === "string" && workspaceId.length > 0 &&
    (input.legacyWorkspaceId === undefined || workspaceId === input.legacyWorkspaceId);
}

function currentStateKey(scope: StateScope): string {
  return `${stateScopePrefix(scope)}/current.json`;
}

/** Deterministic sibling object for the immutable value-free mutation receipt. */
function executionEvidenceObjectKey(stateRef: string): string {
  if (!stateRef.endsWith(".tfstate.enc")) {
    throw new Error("state ref must name an encrypted tfstate object");
  }
  const ref = `${stateRef}.execution-evidence.json`;
  assertSafeArtifactObjectKey(ref, "execution evidence");
  return ref;
}

function logicalStateScopeKey(scope: StateScope): string {
  return stateScopePrefix(scope);
}

function restoreScopeIdentityFromKey(scopeKey: string):
  | {
      /** The Workspace segment of a legacy root; an `apps/` root has none. */
      readonly workspaceId?: string;
      readonly capsuleId: string;
      readonly environment: string;
      readonly root: string;
    }
  | undefined {
  const match =
    /^workspaces\/([a-zA-Z0-9._-]+)\/capsules\/([a-zA-Z0-9._-]+)\/environments\/([a-zA-Z0-9._-]+)\/state-versions$/u.exec(
      scopeKey,
    );
  if (match) {
    return {
      workspaceId: match[1]!, capsuleId: match[2]!, environment: match[3]!,
      root: `workspaces/${match[1]!}/capsules/${match[2]!}`,
    };
  }
  const app = /^apps\/([a-zA-Z0-9._-]+)\/environments\/([a-zA-Z0-9._-]+)\/state-versions$/u.exec(scopeKey);
  return app ? { capsuleId: app[1]!, environment: app[2]!, root: `apps/${app[1]!}` } : undefined;
}

function hasExactRestoreScopeMetadata(
  metadata: Record<string, string> | undefined,
  scopeKey: string,
): boolean {
  const identity = restoreScopeIdentityFromKey(scopeKey);
  return Boolean(
    identity &&
      stateObjectOwnerMatches(metadata, {
        capsuleId: identity.capsuleId, root: identity.root, legacyWorkspaceId: identity.workspaceId,
      }) &&
      metadata?.["takosumi-environment"] === identity.environment,
  );
}

function restoreAuthorityStorageKey(scope: StateScope): string {
  return restoreAuthorityStorageKeyFromScopeKey(logicalStateScopeKey(scope));
}

function restoreAuthorityStorageKeyFromScopeKey(scopeKey: string): string {
  return `${RUNNER_RESTORE_AUTHORITY_STORAGE_PREFIX}${scopeKey}`;
}

function restoreStageKey(
  scope: StateScope,
  claim: Pick<RunnerRestoreClaim, "operationId">,
): string {
  return `${stateScopePrefix(scope)}/restore-operations/${safeKeySegment(
    claim.operationId,
  )}.tfstate.enc`;
}

function restoreStageStorageKey(
  claim: Pick<RunnerRestoreClaim, "scopeKey" | "operationId">,
): string {
  return `${RUNNER_RESTORE_STAGE_STORAGE_PREFIX}${claim.scopeKey}:${safeKeySegment(
    claim.operationId,
  )}`;
}

function assertStateRefForScope(scope: StateScope): void {
  const expected = `${stateScopePrefix(scope)}/${formatGeneration(
    scope.generation,
  )}.tfstate.enc`;
  if (scope.stateRef !== expected) {
    throw new Error("allocated stateRef does not match this R2 state adapter");
  }
}

function assertRawOutputRefForScope(
  scope: StateScope,
  runId: string,
  ref: string,
): void {
  const expected = `${stateSubjectRoot(scope)}/runs/${safeKeySegment(runId)}/outputs.raw.json.enc`;
  if (ref !== expected) {
    throw new Error(
      "allocated rawOutputRef does not match this R2 artifact storage binding",
    );
  }
}

function formatGeneration(generation: number): string {
  if (!Number.isInteger(generation) || generation < 0) {
    throw new Error(
      `state generation must be a non-negative integer: ${generation}`,
    );
  }
  return String(generation).padStart(8, "0");
}

interface CurrentStatePointer {
  readonly generation: number;
  readonly objectKey: string;
  readonly digest?: string;
  readonly runId?: string;
  readonly ciphertextLength?: number;
}

function isExactRestoreStageObject(
  object: R2Object,
  sealed: SealedArtifact,
  claim: RunnerRestoreClaim,
): boolean {
  const metadata = object.customMetadata;
  return (
    object.key === claim.stageStateRef &&
    metadata?.["takosumi-run-id"] === claim.runId &&
    metadata?.["takosumi-content-digest"] === sealed.contentDigest &&
    metadata?.["takosumi-ciphertext-length"] ===
      String(sealed.ciphertextLength) &&
    metadata?.["takosumi-generation"] === String(claim.generation) &&
    hasExactRestoreScopeMetadata(metadata, claim.scopeKey) &&
    metadata?.["takosumi-logical-target-state-ref"] ===
      claim.targetStateRef &&
    metadata?.["takosumi-restored-from-object"] === claim.sourceStateRef &&
    metadata?.["takosumi-restore-fence"] === String(claim.fence) &&
    metadata?.["takosumi-restore-operation-id"] === claim.operationId &&
    metadata?.["takosumi-restore-stage"] === "true"
  );
}

function isExactRestoreAckObject(
  object: R2Object,
  ack: RunnerRestoreCommittedAck,
): boolean {
  const metadata = object.customMetadata;
  return (
    object.key === ack.stateRef &&
    object.etag === ack.stateEtag &&
    metadata?.["takosumi-run-id"] === ack.runId &&
    metadata?.["takosumi-content-digest"] === ack.digest &&
    metadata?.["takosumi-ciphertext-length"] ===
      String(ack.ciphertextLength) &&
    metadata?.["takosumi-generation"] === String(ack.generation) &&
    hasExactRestoreScopeMetadata(metadata, ack.scopeKey) &&
    metadata?.["takosumi-logical-target-state-ref"] ===
      ack.logicalTargetStateRef &&
    metadata?.["takosumi-restore-fence"] === String(ack.fence) &&
    metadata?.["takosumi-restore-operation-id"] === ack.operationId &&
    metadata?.["takosumi-restore-stage"] === "true"
  );
}

function isExactTrackedRestoreStageObject(
  object: R2Object,
  stage: RunnerRestoreStageRecord,
): boolean {
  const metadata = object.customMetadata;
  return (
    object.key === stage.stateRef &&
    metadata?.["takosumi-run-id"] === stage.runId &&
    hasExactRestoreScopeMetadata(metadata, stage.scopeKey) &&
    metadata?.["takosumi-restore-fence"] === String(stage.fence) &&
    metadata?.["takosumi-restore-operation-id"] === stage.operationId &&
    metadata?.["takosumi-restore-stage"] === "true"
  );
}

async function restoreStageLedgerDisposition(
  database: CloudflareWorkerEnv["TAKOSUMI_CONTROL_DB"],
  stage: RunnerRestoreStageRecord,
): Promise<"referenced" | "deletable" | "retain"> {
  const row = await database
    .prepare(
      `select
         exists(
           select 1
           from state_versions
           where object_key = ? and created_by_run_id = ?
         ) as referenced,
         (
           select status
           from runs
           where id = ? and type = 'restore'
           limit 1
         ) as run_status`,
    )
    .bind(stage.stateRef, stage.runId, stage.runId)
    .first<{ readonly referenced: number | boolean; readonly run_status: unknown }>();
  if (!row) {
    throw new Error("Restore stage ledger query returned no result");
  }
  if (row.referenced === 1 || row.referenced === true) return "referenced";
  return row.run_status === "failed" ||
    row.run_status === "cancelled" ||
    row.run_status === "expired"
    ? "deletable"
    : "retain";
}

function earlierTime(current: number | undefined, candidate: number): number {
  return current === undefined ? candidate : Math.min(current, candidate);
}

async function writeCurrentStateCache(
  bucket: NonNullable<CloudflareWorkerEnv["R2_STATE"]>,
  scope: StateScope,
  pointer: CurrentStatePointer,
): Promise<void> {
  try {
    await putR2ObjectWithRetry(
      bucket,
      currentStateKey(scope),
      JSON.stringify(pointer),
      {
        httpMetadata: { contentType: "application/json" },
        customMetadata: {
          ...(pointer.runId ? { "takosumi-run-id": pointer.runId } : {}),
          "takosumi-cache-only": "true",
        },
      },
      "state pointer cache",
    );
  } catch (error) {
    // current.json is only an inventory/cache projection. The immutable exact
    // state target and the control-plane ledger remain authoritative, so cache
    // repair must never turn a successful mutation into a provider replay.
    console.warn("OpenTofu runner current-state cache write failed", {
      generation: pointer.generation,
      reason: RUNNER_R2_LOG_REASON.currentStateCacheWriteFailed,
      errorName: safeRunnerErrorName(error),
    });
  }
}

async function readConfirmedStateAdoption(
  bucket: NonNullable<CloudflareWorkerEnv["R2_STATE"]>,
  scope: StateScope,
  adoption: StateAdoption,
  expectedGeneration: number,
): Promise<{
  readonly pointer: CurrentStatePointer;
  readonly object: NonNullable<Awaited<ReturnType<typeof bucket.get>>>;
}> {
  if (scope.subjectKind !== "resource") {
    throw new Error("state adoption is valid only for a Resource state scope");
  }
  if (
    adoption.sourceWorkspaceId !== scope.workspaceId ||
    adoption.stateGeneration !== expectedGeneration
  ) {
    throw new Error(
      "state adoption ownership or generation does not match the Resource run",
    );
  }
  // The source ref was confirmed by the control plane and can point at an
  // immutable pre-v1 object. Treat it as an opaque read-only coordinate: the
  // current adapter must not reconstruct or extend a retired physical layout.
  assertSafeArtifactObjectKey(adoption.stateRef, "state adoption");
  if (!adoption.stateRef.endsWith(".tfstate.enc")) {
    throw new Error("state adoption ref must name an encrypted state object");
  }
  const object = await bucket.get(adoption.stateRef);
  if (!object) {
    throw new Error(`state adoption object is missing: ${adoption.stateRef}`);
  }
  const metadataDigest = object.customMetadata?.["takosumi-content-digest"];
  if (metadataDigest && metadataDigest !== adoption.stateDigest) {
    throw new Error("state adoption digest disagrees with object metadata");
  }
  return {
    pointer: {
      generation: adoption.stateGeneration,
      objectKey: adoption.stateRef,
      digest: adoption.stateDigest,
      ...(object.customMetadata?.["takosumi-run-id"]
        ? { runId: object.customMetadata["takosumi-run-id"] }
        : {}),
    },
    object,
  };
}

async function readLedgerPriorState(
  bucket: NonNullable<CloudflareWorkerEnv["R2_STATE"]>,
  scope: StateScope,
  descriptor: StateVersionDescriptor,
  expectedGeneration: number,
): Promise<{
  readonly pointer: CurrentStatePointer;
  readonly object: NonNullable<Awaited<ReturnType<typeof bucket.get>>>;
}> {
  if (descriptor.generation !== expectedGeneration) {
    throw new Error(
      `ledger priorState generation mismatch: expected ${expectedGeneration}`,
    );
  }
  const refKind = classifyLedgerPriorStateRef(
    scope,
    descriptor,
    expectedGeneration,
  );
  const object = await bucket.get(descriptor.stateRef);
  if (!object) {
    throw new Error(
      `ledger priorState object not found: ${descriptor.stateRef}`,
    );
  }
  if (object.key !== descriptor.stateRef) {
    throw new Error("ledger priorState R2 object key does not match descriptor");
  }
  if (
    descriptor.digest &&
    object.customMetadata?.["takosumi-content-digest"] !== descriptor.digest
  ) {
    throw new Error("ledger priorState digest does not match R2 metadata");
  }
  const metadataRunId = object.customMetadata?.["takosumi-run-id"];
  if (
    (descriptor.digest || metadataRunId) &&
    metadataRunId !== descriptor.createdByRunId
  ) {
    throw new Error("ledger priorState creator does not match R2 metadata");
  }
  const metadataGeneration = object.customMetadata?.["takosumi-generation"];
  if (
    (descriptor.digest || metadataGeneration !== undefined) &&
    Number(metadataGeneration) !== descriptor.generation
  ) {
    throw new Error(
      "ledger priorState generation does not match R2 metadata",
    );
  }
  if (refKind.kind === "restore_stage") {
    const metadata = object.customMetadata;
    const restoredFromObject = metadata?.["takosumi-restored-from-object"];
    if (
      metadata?.["takosumi-restore-stage"] !== "true" ||
      metadata?.["takosumi-restore-operation-id"] !== refKind.operationId ||
      metadata?.["takosumi-restore-fence"] !== String(refKind.fence) ||
      metadata?.["takosumi-logical-target-state-ref"] !==
        stateRefForGeneration(scope, expectedGeneration) ||
      !restoredFromObject
    ) {
      throw new Error(
        "ledger priorState Restore object authority metadata is invalid",
      );
    }
    assertRestoreStateRef(scope, restoredFromObject);
  }
  const ciphertextLength = Number(
    object.customMetadata?.["takosumi-ciphertext-length"],
  );
  const metadataDigest = object.customMetadata?.["takosumi-content-digest"];
  if (
    descriptor.legacyDigestMissing &&
    metadataDigest !== undefined &&
    !/^sha256:[0-9a-f]{64}$/u.test(metadataDigest)
  ) {
    throw new Error(
      "legacy canonical priorState has invalid R2 digest metadata",
    );
  }
  const digest = descriptor.digest ?? metadataDigest;
  return {
    pointer: {
      generation: descriptor.generation,
      objectKey: descriptor.stateRef,
      ...(digest ? { digest } : {}),
      runId: descriptor.createdByRunId,
      ...(Number.isFinite(ciphertextLength) ? { ciphertextLength } : {}),
    },
    object,
  };
}

type LedgerPriorStateRefKind =
  | { readonly kind: "canonical" }
  | {
      readonly kind: "restore_stage";
      readonly operationId: string;
      readonly fence: number;
    };

function classifyLedgerPriorStateRef(
  scope: StateScope,
  descriptor: StateVersionDescriptor,
  expectedGeneration: number,
): LedgerPriorStateRefKind {
  assertSafeArtifactObjectKey(descriptor.stateRef, "ledger priorState");
  const canonicalRef = stateRefForGeneration(scope, expectedGeneration);
  if (descriptor.stateRef === canonicalRef) return { kind: "canonical" };
  const prefix = `${stateScopePrefix(scope)}/restore-operations/`;
  if (!descriptor.stateRef.startsWith(prefix)) {
    throw new Error("ledger priorState ref escapes the stateScope key grammar");
  }
  const suffix = descriptor.stateRef.slice(prefix.length);
  const match = /^([0-9]{8,16})-([0-9a-f]{24})\.tfstate\.enc$/u.exec(
    suffix,
  );
  if (!match) {
    throw new Error("ledger priorState Restore ref has invalid key grammar");
  }
  if (!descriptor.digest || descriptor.legacyDigestMissing) {
    throw new Error("ledger priorState Restore ref requires an exact digest");
  }
  const fence = Number(match[1]);
  if (!Number.isSafeInteger(fence) || fence <= 0) {
    throw new Error("ledger priorState Restore fence is invalid");
  }
  return {
    kind: "restore_stage",
    operationId: suffix.slice(0, -".tfstate.enc".length),
    fence,
  };
}

type RestoreSourceRefKind =
  | { readonly kind: "canonical"; readonly logicalTargetStateRef: string }
  | { readonly kind: "recovery"; readonly logicalTargetStateRef: string; readonly encryptedDigest: string; readonly failedApplyRunId: string; readonly evidenceDigest: string }
  | {
      readonly kind: "restore_stage";
      readonly logicalTargetStateRef: string;
      readonly operationId: string;
      readonly fence: number;
    };

async function validateRestoreSourceDescriptor(
  database: CloudflareWorkerEnv["TAKOSUMI_CONTROL_DB"],
  target: StateScope,
  source: RestoreState,
): Promise<RestoreSourceRefKind> {
  if (target.subjectKind !== "capsule") {
    throw new Error("Restore source proof requires a Capsule state scope");
  }
  for (const [label, value] of [
    ["source StateVersion id", source.stateVersionId],
    ["source creator Run id", source.createdByRunId],
    ["source Workspace id", source.workspaceId],
    ["source Capsule id", source.capsuleId],
    ["source environment", source.environment],
  ] as const) {
    if (
      value.length > 512 ||
      value.trim() !== value ||
      safeKeySegment(value) !== value
    ) {
      throw new Error(`${label} is not an exact safe identity`);
    }
  }
  if (
    source.workspaceId !== target.workspaceId ||
    source.capsuleId !== target.subjectId ||
    source.environment !== target.environment
  ) {
    throw new Error("Restore source StateVersion escapes the target state scope");
  }
  if (
    !Number.isSafeInteger(source.generation) ||
    source.generation < 0 ||
    source.generation >= target.generation
  ) {
    throw new Error("Restore source StateVersion generation is not earlier than the target");
  }
  if (!/^sha256:[0-9a-f]{64}$/u.test(source.digest)) {
    throw new Error("Restore source StateVersion digest is invalid");
  }
  assertSafeArtifactObjectKey(source.stateRef, "Restore source StateVersion");
  const logicalTargetStateRef = stateRefForGeneration(
    target,
    source.generation,
  );
  if (source.stateRef === logicalTargetStateRef) {
    if (source.generation === 1 &&
      source.stateVersionId === await stateVersionIdForRecoveryRun(source.createdByRunId)) {
      return {
        kind: "recovery", logicalTargetStateRef,
        ...await assertExactRecoveredStateVersion(database, source),
      };
    }
    const expectedStateVersionId = await stateVersionIdForApplyRun(
      source.createdByRunId,
    );
    if (source.stateVersionId !== expectedStateVersionId) {
      throw new Error(
        "canonical Restore source StateVersion id does not match its creator ApplyRun",
      );
    }
    return { kind: "canonical", logicalTargetStateRef };
  }
  const prefix = `${stateScopePrefix(target)}/restore-operations/`;
  if (!source.stateRef.startsWith(prefix)) {
    throw new Error("Restore source StateVersion ref escapes its exact key grammar");
  }
  const suffix = source.stateRef.slice(prefix.length);
  const match = /^([0-9]{8,16})-([0-9a-f]{24})\.tfstate\.enc$/u.exec(
    suffix,
  );
  if (!match) {
    throw new Error("Restore-origin source StateVersion ref has invalid key grammar");
  }
  const fence = Number(match[1]);
  if (!Number.isSafeInteger(fence) || fence <= 0) {
    throw new Error("Restore-origin source StateVersion fence is invalid");
  }
  return {
    kind: "restore_stage",
    logicalTargetStateRef,
    operationId: suffix.slice(0, -".tfstate.enc".length),
    fence,
  };
}

interface RecoverySourceProof {
  readonly encryptedDigest: string;
  readonly failedApplyRunId: string;
  readonly evidenceDigest: string;
}

async function readExactLedgerRun<T extends { readonly id: string; readonly workspaceId: string; readonly capsuleId?: string; readonly environment?: string; readonly status: string; readonly type?: string }>(
  database: CloudflareWorkerEnv["TAKOSUMI_CONTROL_DB"],
  id: string,
  type: string,
  status: string,
  source: RestoreState,
): Promise<T | undefined> {
  // ApplyRun has no environment field in its contract; D1 indexes it as NULL.
  // Its exact Capsule/Plan environment is checked by the Core lineage helper.
  const environmentPredicate = type === "apply" ? "" : " and environment = ?";
  const row = await database.prepare(
    `select run_json from runs where id = ? and type = ? and status = ?
       and space_id = ? and installation_id = ?${environmentPredicate}`,
  ).bind(id, type, status, source.workspaceId, source.capsuleId,
    ...(type === "apply" ? [] : [source.environment]))
    .first<{ readonly run_json: unknown }>();
  if (typeof row?.run_json !== "string") return undefined;
  let run: T;
  try { run = JSON.parse(row.run_json) as T; } catch { return undefined; }
  return run && run.id === id && run.workspaceId === source.workspaceId &&
    run.capsuleId === source.capsuleId &&
    (type !== "state_recovery" || run.environment === source.environment) &&
    run.status === status &&
    (type === "state_recovery" ? run.type === type : run.type === undefined || run.type === type)
    ? run : undefined;
}

async function assertExactRecoveredStateVersion(
  database: CloudflareWorkerEnv["TAKOSUMI_CONTROL_DB"],
  source: RestoreState,
): Promise<RecoverySourceProof> {
  const exact = await database.prepare(
    `select count(*) as exact_state_version_count from state_versions
       where id = ? and space_id = ? and installation_id = ? and environment = ?
         and generation = ? and object_key = ? and digest = ? and created_by_run_id = ?`,
  ).bind(source.stateVersionId, source.workspaceId, source.capsuleId,
    source.environment, source.generation, source.stateRef, source.digest,
    source.createdByRunId).first<{ readonly exact_state_version_count: unknown }>();
  if (exact?.exact_state_version_count !== 1) {
    throw new Error("recovery source StateVersion is not exactly bound to the ledger");
  }
  const capsuleRow = await database.prepare(
    `select record_json from capsules where id = ? and space_id = ? and environment = ?`,
  ).bind(source.capsuleId, source.workspaceId, source.environment)
    .first<{ readonly record_json: unknown }>();
  let capsule: Capsule | undefined;
  try {
    capsule = typeof capsuleRow?.record_json === "string"
      ? JSON.parse(capsuleRow.record_json) as Capsule : undefined;
  } catch { /* malformed ledger rows fail closed below */ }
  if (capsule?.id !== source.capsuleId || capsule.workspaceId !== source.workspaceId ||
    capsule.environment !== source.environment) {
    throw new Error("recovery source Capsule ledger scope is invalid");
  }
  const run = await readExactLedgerRun<Run>(database, source.createdByRunId,
    "state_recovery", "succeeded", source);
  if (!run?.stateRecovery || run.stateRecovery.recoveredStateVersionId !== source.stateVersionId ||
    run.stateRecovery.plaintextSha256 !== source.digest ||
    !/^sha256:[0-9a-f]{64}$/u.test(run.stateRecovery.encryptedDigest) ||
    !/^sha256:[0-9a-f]{64}$/u.test(run.stateRecovery.artifactEvidenceDigest)) {
    throw new Error("recovery source Run ledger backlink is invalid");
  }
  const state: StateVersion = {
    id: source.stateVersionId, workspaceId: source.workspaceId,
    capsuleId: source.capsuleId, environment: source.environment,
    generation: source.generation, stateRef: source.stateRef,
    digest: source.digest, createdByRunId: source.createdByRunId,
    createdAt: run.finishedAt ?? "",
  };
  const reader = {
    getStateRecoveryRun: async (id: string) => id === run.id ? run : undefined,
    getApplyRun: async (id: string) => readExactLedgerRun<ApplyRun>(database, id,
      "apply", "failed", source),
    getPlanRun: async (id: string) => readExactLedgerRun<PlanRun>(database, id,
      "plan", "succeeded", source),
    getSourceSnapshot: async (id: string): Promise<SourceSnapshot | undefined> => {
      const row = await database.prepare(
        `select record_json from source_snapshots where id = ?`,
      ).bind(id).first<{ readonly record_json: unknown }>();
      if (typeof row?.record_json !== "string") return undefined;
      try {
        const snapshot = JSON.parse(row.record_json) as SourceSnapshot;
        return snapshot.id === id ? snapshot : undefined;
      } catch { return undefined; }
    },
  };
  if (!(await recoveryPlanForStateVersion(reader, capsule, state))) {
    throw new Error("recovery source failed Apply and pinned Plan lineage is invalid");
  }
  return {
    encryptedDigest: run.stateRecovery.encryptedDigest,
    failedApplyRunId: run.stateRecovery.failedApplyRunId,
    evidenceDigest: run.stateRecovery.artifactEvidenceDigest,
  };
}

async function assertExactRecoveryCiphertext(
  ciphertext: Uint8Array,
  encryptedDigest: string,
): Promise<void> {
  if (await digestBytes(ciphertext) !== encryptedDigest) {
    throw new Error("recovery source encrypted digest does not match the ledger");
  }
}

async function assertExactRecoverySourceObject(
  object: R2Object,
  source: RestoreState,
  proof: RecoverySourceProof,
): Promise<void> {
  const metadata = object.customMetadata;
  const custodyDigest = metadata?.["takosumi-recovery-custody-evidence-digest"];
  const handle = metadata?.["takosumi-recovery-handle"];
  if (metadata?.["takosumi-recovery-format"] !== "takosumi-state-recovery-artifact@v1" ||
    metadata?.["takosumi-action"] !== "state_recovery" ||
    metadata?.["takosumi-recovery-run-id"] !== source.createdByRunId ||
    metadata?.["takosumi-recovery-failed-apply-run-id"] !== proof.failedApplyRunId ||
    metadata?.["takosumi-recovery-encrypted-digest"] !== proof.encryptedDigest ||
    !custodyDigest || !/^sha256:[0-9a-f]{64}$/u.test(custodyDigest) || !handle) {
    throw new Error("recovery source immutable object authority metadata is invalid");
  }
  const evidenceDigest = await stableJsonDigest({
    kind: "takosumi.state-recovery-custody@v1",
    workspaceId: source.workspaceId, capsuleId: source.capsuleId,
    environment: source.environment, generation: 1,
    failedApplyRunId: proof.failedApplyRunId,
    recoveryRunId: source.createdByRunId, stateRef: source.stateRef,
    encryptedDigest: proof.encryptedDigest, plaintextSha256: source.digest,
    custodyEvidenceDigest: custodyDigest, handle,
  });
  if (evidenceDigest !== proof.evidenceDigest) {
    throw new Error("recovery source custody evidence does not match the ledger");
  }
}

async function assertExactRestoreOriginStateVersion(
  database: CloudflareWorkerEnv["TAKOSUMI_CONTROL_DB"],
  source: RestoreState,
): Promise<void> {
  // A Restore stage is uploaded before Core allocates the StateVersion id that
  // will reference it, so that id cannot truthfully be embedded in the
  // immutable object's upload metadata. Core's StateVersion ledger is the sole
  // authority for that later binding: require one exact row tying the supplied
  // id to every immutable object/scope/provenance field before using the stage.
  const row = await database
    .prepare(
      `select count(*) as exact_state_version_count
       from state_versions
       where id = ?
         and space_id = ?
         and installation_id = ?
         and environment = ?
         and generation = ?
         and object_key = ?
         and digest = ?
         and created_by_run_id = ?`,
    )
    .bind(
      source.stateVersionId,
      source.workspaceId,
      source.capsuleId,
      source.environment,
      source.generation,
      source.stateRef,
      source.digest,
      source.createdByRunId,
    )
    .first<{ readonly exact_state_version_count: unknown }>();
  if (!row || row.exact_state_version_count !== 1) {
    throw new Error(
      "Restore-origin source StateVersion is not exactly bound to its immutable object",
    );
  }
}

async function assertExactRestoreSourceObject(
  object: R2Object,
  source: RestoreState,
  refKind: RestoreSourceRefKind,
): Promise<void> {
  const metadata = object.customMetadata;
  const ciphertextLength = Number(
    metadata?.["takosumi-ciphertext-length"],
  );
  if (
    object.key !== source.stateRef ||
    object.httpMetadata?.contentType !== ENCRYPTED_ARTIFACT_CONTENT_TYPE ||
    metadata?.["takosumi-encryption-format"] !== "aes-gcm-bytes-v2" ||
    metadata?.["takosumi-content-digest"] !== source.digest ||
    metadata?.["takosumi-run-id"] !== source.createdByRunId ||
    metadata?.["takosumi-generation"] !== String(source.generation) ||
    !stateObjectOwnerMatches(metadata, {
      capsuleId: source.capsuleId,
      root: stateRootOfRef(refKind.logicalTargetStateRef, source.capsuleId),
      legacyWorkspaceId: source.workspaceId,
    }) ||
    metadata?.["takosumi-environment"] !== source.environment ||
    metadata?.["takosumi-logical-target-state-ref"] !==
      refKind.logicalTargetStateRef ||
    !Number.isSafeInteger(ciphertextLength) ||
    ciphertextLength !== object.size
  ) {
    throw new Error(
      "Restore source StateVersion does not match encrypted object authority metadata",
    );
  }
  if (
    refKind.kind === "canonical" &&
    metadata?.["takosumi-action"] !== "apply" &&
    metadata?.["takosumi-action"] !== "destroy"
  ) {
    throw new Error(
      "canonical Restore source StateVersion has no Apply authority metadata",
    );
  }
  if (refKind.kind === "recovery") {
    await assertExactRecoverySourceObject(object, source, refKind);
  }
  if (
    refKind.kind === "restore_stage" &&
    (metadata?.["takosumi-restore-stage"] !== "true" ||
      metadata?.["takosumi-restore-operation-id"] !== refKind.operationId ||
      metadata?.["takosumi-restore-fence"] !== String(refKind.fence) ||
      !metadata?.["takosumi-restored-from-object"] ||
      !metadata?.["takosumi-restored-from-state-version-id"])
  ) {
    throw new Error(
      "Restore-origin source StateVersion fence metadata is invalid",
    );
  }
  if (refKind.kind === "restore_stage") {
    const restoredFromObject = metadata?.["takosumi-restored-from-object"]!;
    const restoredFromStateVersionId =
      metadata?.["takosumi-restored-from-state-version-id"]!;
    if (
      restoredFromStateVersionId.length > 512 ||
      safeKeySegment(restoredFromStateVersionId) !==
        restoredFromStateVersionId
    ) {
      throw new Error(
        "Restore-origin source StateVersion lineage identity is invalid",
      );
    }
    assertRestoreStateRef(
      {
        workspaceId: source.workspaceId,
        subjectKind: "capsule",
        subjectId: source.capsuleId,
        environment: source.environment,
        generation: source.generation,
        stateRef: refKind.logicalTargetStateRef,
      },
      restoredFromObject,
    );
  }
}

async function stateVersionIdForApplyRun(applyRunId: string): Promise<string> {
  const digest = await stableJsonDigest({
    kind: "takosumi.state-version-id@v1",
    applyRunId,
  });
  return `state_${digest.slice("sha256:".length)}`;
}

function priorStateGeneration(
  scope: StateScope,
  action: string | undefined,
): number {
  if (action === "apply" || action === "destroy") {
    if (scope.generation < 1) {
      throw new Error(`${action} stateScope generation must be at least one`);
    }
    return scope.generation - 1;
  }
  return scope.generation;
}

function stateRefForGeneration(scope: StateScope, generation: number): string {
  return `${stateScopePrefix(scope)}/${formatGeneration(generation)}.tfstate.enc`;
}

// The R2 key for the encrypted form of an artifact key (spec keys gain `.enc`).
function encryptedKey(key: string): string {
  return `${key}.enc`;
}

function parseStateScope(requestPayload: unknown): StateScope | undefined {
  const scope = recordField(requestPayload, "stateScope");
  if (!scope) return undefined;
  const workspaceId = stringField(scope, "workspaceId");
  const subject = recordField(scope, "subject");
  const subjectKind = subject ? stringField(subject, "kind") : undefined;
  const subjectId = subject ? stringField(subject, "id") : undefined;
  const environment = stringField(scope, "environment");
  const stateRef = stringField(scope, "stateRef");
  const generation = scope.generation;
  const priorState = parseStateVersionDescriptor(scope.priorState);
  if (
    !workspaceId ||
    !(subjectKind === "resource" || subjectKind === "capsule") ||
    !subjectId ||
    !environment ||
    !stateRef ||
    typeof generation !== "number"
  ) {
    throw new Error(
      "stateScope requires workspaceId, a Capsule/Resource subject, environment, stateRef, and a numeric generation",
    );
  }
  return {
    workspaceId,
    subjectKind,
    subjectId,
    environment,
    generation,
    stateRef,
    ...(priorState ? { priorState } : {}),
  };
}

function parseStateVersionDescriptor(
  value: unknown,
): StateVersionDescriptor | undefined {
  if (value === undefined || value === null) return undefined;
  if (!isRecord(value)) {
    throw new Error("stateScope.priorState must be a JSON object");
  }
  const generation = value.generation;
  const stateRef = stringField(value, "stateRef");
  const digest = stringField(value, "digest");
  const legacyDigestMissing = value.legacyDigestMissing === true;
  const createdByRunId = stringField(value, "createdByRunId");
  if (
    !Number.isInteger(generation) ||
    (generation as number) < 0 ||
    !stateRef ||
    Boolean(digest) === legacyDigestMissing ||
    !createdByRunId
  ) {
    throw new Error(
      "stateScope.priorState requires generation, stateRef, createdByRunId, and exactly one of digest or legacyDigestMissing",
    );
  }
  return {
    generation: generation as number,
    stateRef,
    ...(digest ? { digest } : { legacyDigestMissing: true }),
    createdByRunId,
  };
}

function parseRawOutputRef(requestPayload: unknown): string | undefined {
  if (!isRecord(requestPayload)) return undefined;
  const ref = stringField(requestPayload, "rawOutputRef");
  if (!ref) return undefined;
  assertSafeArtifactObjectKey(ref, "raw output");
  return ref;
}

function parseApplyRunId(requestPayload: unknown): string | undefined {
  const applyRun = recordField(requestPayload, "applyRun");
  return applyRun ? stringField(applyRun, "id") : undefined;
}

function parseStateAdoption(
  requestPayload: unknown,
): StateAdoption | undefined {
  const adoption = recordField(requestPayload, "stateAdoption");
  if (!adoption) return undefined;
  const kind = stringField(adoption, "kind");
  const sourceWorkspaceId = stringField(adoption, "sourceWorkspaceId");
  const sourceCapsuleId = stringField(adoption, "sourceCapsuleId");
  const sourceEnvironment = stringField(adoption, "sourceEnvironment");
  const sourceStateVersionId = stringField(adoption, "sourceStateVersionId");
  const stateRef = stringField(adoption, "stateRef");
  const stateDigest = stringField(adoption, "stateDigest");
  const confirmedBy = stringField(adoption, "confirmedBy");
  const confirmedAt = stringField(adoption, "confirmedAt");
  const stateGeneration = adoption.stateGeneration;
  if (
    kind !== "legacy_backing_capsule_state" ||
    !sourceWorkspaceId ||
    !sourceCapsuleId ||
    !sourceEnvironment ||
    !sourceStateVersionId ||
    !stateRef ||
    !stateDigest ||
    !confirmedBy ||
    !confirmedAt ||
    !Number.isInteger(stateGeneration) ||
    (stateGeneration as number) < 0
  ) {
    throw new Error("stateAdoption is incomplete or invalid");
  }
  return {
    kind,
    sourceWorkspaceId,
    sourceCapsuleId,
    sourceEnvironment,
    sourceStateVersionId,
    stateGeneration: stateGeneration as number,
    stateRef,
    stateDigest,
    confirmedBy,
    confirmedAt,
  };
}

function parseSourceArchiveRestore(
  requestPayload: unknown,
): SourceArchiveRestore | undefined {
  const archive = recordField(requestPayload, "sourceArchive");
  if (!archive) return undefined;
  const ref = stringField(archive, "ref");
  const digest = stringField(archive, "digest");
  if (!ref || !digest) return undefined;
  return { ref, digest };
}

function parseRestoreState(requestPayload: unknown): RestoreState | undefined {
  const restoreState = recordField(requestPayload, "restoreState");
  if (!restoreState) return undefined;
  const stateVersionId = stringField(restoreState, "stateVersionId");
  const workspaceId = stringField(restoreState, "workspaceId");
  const capsuleId = stringField(restoreState, "capsuleId");
  const environment = stringField(restoreState, "environment");
  const generation = restoreState.generation;
  const stateRef = stringField(restoreState, "stateRef");
  const digest = stringField(restoreState, "digest");
  const createdByRunId = stringField(restoreState, "createdByRunId");
  if (
    !stateVersionId ||
    !workspaceId ||
    !capsuleId ||
    !environment ||
    !Number.isSafeInteger(generation) ||
    (generation as number) < 0 ||
    !stateRef ||
    !digest ||
    !createdByRunId
  ) {
    return undefined;
  }
  return {
    stateVersionId,
    workspaceId,
    capsuleId,
    environment,
    generation: generation as number,
    stateRef,
    digest,
    createdByRunId,
  };
}

function assertRestoreStateRef(scope: StateScope, key: string): void {
  if (
    key.length === 0 ||
    key.startsWith("/") ||
    key.includes("..") ||
    key.includes("\0") ||
    key.includes("\\") ||
    !(key.startsWith("workspaces/") || key.startsWith("apps/")) ||
    !key.endsWith(".tfstate.enc")
  ) {
    throw new Error(`unsafe restore state object key: ${key}`);
  }
  if (!key.startsWith(`${stateScopePrefix(scope)}/`)) {
    throw new Error(`restore state object key escapes target prefix: ${key}`);
  }
}

function isSourceSyncEnvelope(envelope: {
  readonly action: string | undefined;
  readonly request: unknown;
}): boolean {
  if (envelope.action === "source_sync") return true;
  const request = envelope.request;
  return isRecord(request) && stringField(request, "action") === "source_sync";
}

interface ReusableSourceSnapshot {
  readonly id: string;
  readonly archiveRef: string;
  readonly archiveDigest: string;
  readonly archiveSizeBytes: number;
}

function parseReusableSourceSnapshot(
  requestPayload: unknown,
): ReusableSourceSnapshot | undefined {
  const snapshot = recordField(requestPayload, "reuseSnapshot");
  if (!snapshot) return undefined;
  const archiveRef = requiredStringField(snapshot, "archiveRef");
  assertSafeSourceArchiveKey(archiveRef);
  return {
    id: requiredStringField(snapshot, "id"),
    archiveRef,
    archiveDigest: requiredSha256DigestField(snapshot, "archiveDigest"),
    archiveSizeBytes: positiveIntegerField(snapshot, "archiveSizeBytes"),
  };
}

function sourceSyncArchiveRef(requestPayload: unknown): string {
  if (!isRecord(requestPayload)) {
    throw new Error("source_sync request is required");
  }
  const archiveRef = stringField(requestPayload, "archiveRef");
  if (!archiveRef) {
    throw new Error("source_sync archiveRef is required");
  }
  assertSafeSourceArchiveKey(archiveRef);
  return archiveRef;
}

// Re-assert the R2_SOURCE archive key (agreed layouts
// workspaces/{workspaceId}/sources/{sourceId}/snapshots/{snapshotId}/source.tar.zst, and
// apps/{capsuleId}/sources/{sourceId}/snapshots/{snapshotId}/source.tar.zst for an
// app-owned Source of a Capsule with an `apps/` root) is a safe, traversal-free
// relative key before writing to the bucket.
function assertSafeSourceArchiveKey(key: string): void {
  if (
    key.length === 0 ||
    key.startsWith("/") ||
    key.includes("..") ||
    key.includes("\0") ||
    key.includes("\\") ||
    !(key.startsWith("workspaces/") || key.startsWith("apps/"))
  ) {
    throw new Error(`unsafe source archive object key: ${key}`);
  }
}

function assertSafeSourceArchiveRestoreKey(key: string): void {
  try {
    assertSafeSourceArchiveKey(key);
  } catch (error) {
    if (isLegacySourceArchiveRestoreRef(key)) return;
    throw error;
  }
}

function assertSafeArtifactObjectKey(key: string, label: string): void {
  if (
    key.length === 0 ||
    key.startsWith("/") ||
    key.includes("..") ||
    key.includes("\0") ||
    key.includes("\\") ||
    /\s/u.test(key)
  ) {
    throw new Error(`unsafe ${label} artifact ref`);
  }
}

function requiredSha256DigestField(
  value: Record<string, unknown>,
  key: string,
): `sha256:${string}` {
  const digest = requiredStringField(value, key).toLowerCase();
  if (!/^sha256:[0-9a-f]{64}$/u.test(digest)) {
    throw new Error(`${key} must be a sha256 digest`);
  }
  return digest as `sha256:${string}`;
}

function parseRunnerStateMetadata(bytes: Uint8Array): OpenTofuStateMetadata {
  let value: unknown;
  try {
    value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Error("OpenTofu saved Plan metadata response is invalid");
  }
  if (!isRecord(value) || typeof value.lineage !== "string" ||
      !Number.isSafeInteger(value.serial) || (value.serial as number) < 0) {
    throw new Error("OpenTofu saved Plan metadata response is invalid");
  }
  return { lineage: value.lineage, serial: value.serial as number };
}

function positiveIntegerField(
  value: Record<string, unknown>,
  key: string,
): number {
  const field = value[key];
  if (typeof field !== "number" || !Number.isSafeInteger(field) || field <= 0) {
    throw new Error(`${key} must be a positive integer`);
  }
  return field;
}

function nonNegativeIntegerField(
  value: Record<string, unknown>,
  key: string,
): number {
  const field = value[key];
  if (
    typeof field !== "number" ||
    !Number.isSafeInteger(field) ||
    field < 0
  ) {
    throw new Error(`${key} must be a non-negative integer`);
  }
  return field;
}

function planArtifactKey(runId: string, scope?: StateScope): string {
  if (scope) {
    return `${stateSubjectRoot(scope)}/runs/${safeKeySegment(runId)}/plan.bin`;
  }
  return `opentofu-plan-runs/${runId.replace(/[^a-zA-Z0-9._-]+/g, "_")}/tfplan`;
}

function providerLockfileArtifactKey(
  runId: string,
  scope?: StateScope,
): string {
  if (scope) {
    return `${stateSubjectRoot(scope)}/runs/${safeKeySegment(runId)}/provider-lockfile.hcl`;
  }
  return `opentofu-plan-runs/${runId.replace(
    /[^a-zA-Z0-9._-]+/g,
    "_",
  )}/provider-lockfile.hcl`;
}

function planJsonArtifactKey(runId: string, scope?: StateScope): string {
  if (scope) {
    return `${stateSubjectRoot(scope)}/runs/${safeKeySegment(runId)}/plan.json.zst`;
  }
  return `opentofu-plan-runs/${runId.replace(
    /[^a-zA-Z0-9._-]+/g,
    "_",
  )}/tfplan.json`;
}

function planArtifactRef(bucket: string, key: string): string {
  return `r2://${bucket}/${key}`;
}

function planArtifactKeyFromRef(ref: string, bucket: string): string {
  const prefix = `r2://${bucket}/`;
  if (!ref.startsWith(prefix)) {
    throw new Error(`unsupported plan artifact ref: ${ref}`);
  }
  const key = ref.slice(prefix.length);
  const canonical =
    /^(?:workspaces\/[^/]+\/(?:capsules|resources)\/[^/]+|apps\/[^/]+)\/runs\/[^/]+\/plan\.bin$/.test(
      key,
    );
  if (
    (!canonical && !key.startsWith("opentofu-plan-runs/")) ||
    key.includes("..")
  ) {
    throw new Error(`unsafe plan artifact key: ${key}`);
  }
  return key;
}

function zstdCompressRaw(input: Uint8Array): Uint8Array {
  if (input.byteLength > 0xffffffff) {
    throw new Error("plan JSON exceeds the portable zstd encoder limit");
  }
  const chunks: Uint8Array[] = [
    new Uint8Array([0x28, 0xb5, 0x2f, 0xfd]),
    new Uint8Array([0xa0]),
    uint32le(input.byteLength),
  ];
  const maxBlockSize = 128 * 1024;
  for (
    let offset = 0;
    offset < input.byteLength || offset === 0;
    offset += maxBlockSize
  ) {
    const end = Math.min(offset + maxBlockSize, input.byteLength);
    const block = input.slice(offset, end);
    const last = end >= input.byteLength ? 1 : 0;
    chunks.push(uint24le((block.byteLength << 3) | last));
    chunks.push(block);
    if (input.byteLength === 0) break;
  }
  return concatBytes(chunks);
}

function uint32le(value: number): Uint8Array {
  return new Uint8Array([
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
    (value >>> 24) & 0xff,
  ]);
}

function uint24le(value: number): Uint8Array {
  return new Uint8Array([
    value & 0xff,
    (value >>> 8) & 0xff,
    (value >>> 16) & 0xff,
  ]);
}

function concatBytes(chunks: readonly Uint8Array[]): Uint8Array {
  const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

async function stateArtifactKeys(
  requestPayload: unknown,
): Promise<readonly string[]> {
  const planRun = recordField(requestPayload, "planRun");
  if (!planRun) return [];
  const backendKey = await stateBackendKey(requestPayload);
  const keys: string[] = [];
  const capsuleId = stringField(planRun, "capsuleId");
  if (capsuleId) {
    keys.push(
      `${backendKey}/capsules/${safeKeySegment(capsuleId)}/terraform.tfstate`,
    );
  }
  const source = recordField(planRun, "source");
  const sourceKey = await sourceStateKey({
    backendKey,
    // `workspaceId` here is the frozen `sourceIdentity` digest field.
    workspaceId: stringField(planRun, "workspaceId"),
    runnerProfileId: stringField(planRun, "runnerProfileId"),
    source,
  });
  if (sourceKey) keys.push(sourceKey);
  return Array.from(new Set(keys));
}

async function sourceStateKey(input: {
  readonly backendKey: string;
  readonly workspaceId: string | undefined;
  readonly runnerProfileId: string | undefined;
  readonly source: Record<string, unknown> | undefined;
}): Promise<string | undefined> {
  if (!input.workspaceId || !input.runnerProfileId || !input.source)
    return undefined;
  const sourceIdentity = {
    workspaceId: input.workspaceId,
    runnerProfileId: input.runnerProfileId,
    kind: stringField(input.source, "kind"),
    url: stringField(input.source, "url"),
    path: stringField(input.source, "path"),
    modulePath: stringField(input.source, "modulePath") ?? "",
  };
  const digest = await digestText(JSON.stringify(sourceIdentity));
  return `${input.backendKey}/sources/${digest.slice("sha256:".length)}/terraform.tfstate`;
}

async function stateBackendKey(requestPayload: unknown): Promise<string> {
  const runnerProfile = recordField(requestPayload, "runnerProfile");
  const stateBackend = recordField(runnerProfile, "stateBackend");
  const ref = stateBackend
    ? (stringField(stateBackend, "ref") ?? stringField(stateBackend, "kind"))
    : undefined;
  if (!ref) {
    const planRun = recordField(requestPayload, "planRun");
    const runnerProfileId = planRun
      ? stringField(planRun, "runnerProfileId")
      : undefined;
    return `opentofu-state/backends/${safeKeySegment(runnerProfileId ?? "default")}`;
  }
  const digest = await digestText(ref);
  return `opentofu-state/backends/${digest.slice("sha256:".length)}`;
}

function safeKeySegment(value: string): string {
  return value.replace(/[^a-zA-Z0-9._-]+/g, "_");
}

function parseRunEnvelope(bodyText: string): {
  readonly action: string | undefined;
  readonly request: unknown;
} {
  const body = JSON.parse(bodyText) as unknown;
  if (!isRecord(body)) return { action: undefined, request: undefined };
  return {
    action: stringField(body, "action"),
    request: body.request,
  };
}

/** Reject retained dispatch fields even when empty, null, or malformed. */
function hasRetiredDependencyInputs(requestPayload: unknown): boolean {
  if (!isRecord(requestPayload)) return false;
  if (Object.prototype.hasOwnProperty.call(requestPayload, "depStates")) return true;
  const planRun = recordField(requestPayload, "planRun");
  return !!planRun && Object.prototype.hasOwnProperty.call(planRun, "dependencySnapshotId");
}

function isRunnerMutationAction(
  action: string | undefined,
): action is RunnerMutationAction {
  return action === "apply" || action === "destroy";
}

async function privateRunFileRefreshClaim(
  owner: PrivateRunFileRefreshOwner | undefined,
  runnerRunId: string,
  action: string | undefined,
  requestPayload: unknown,
): Promise<Omit<ActivePrivateRunFileRefreshClaim, "semanticDigest"> | undefined> {
  const request = isRecord(requestPayload) ? requestPayload.privateRunFiles : undefined;
  if (request === undefined) return undefined;
  if (!Array.isArray(request)) throw new Error("private Run file dispatch is malformed");
  if (request.length === 0) return undefined;
  if (!owner || owner.id !== runnerRunId ||
    (action === "plan"
      ? owner.kind !== "plan" || stringField(recordField(requestPayload, "planRun") ?? {}, "id") !== runnerRunId
      : !isRunnerMutationAction(action) || owner.kind !== "apply" ||
        !stringField(recordField(requestPayload, "planRun") ?? {}, "id"))) {
    throw new Error("private Run files require an exact active Run owner");
  }
  const files = validPrivateRunFileDescriptors(request);
  const manifestDigest = await privateRunFileManifestDigest({ owner, runnerRunId, files });
  return {
    owner, runnerRunId,
    action: action as "plan" | "apply" | "destroy",
    manifestDigest,
    manifest: files.map(({ slot, endpoint }) => ({ slot, endpoint })),
    sequence: 0,
    busy: false,
    poisoned: false,
  };
}

function validPrivateRunFileDescriptors(value: unknown): readonly PrivateRunFileRefreshFile[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_PRIVATE_RUN_FILE_DISPATCHES ||
    new TextEncoder().encode(JSON.stringify(value)).byteLength > MAX_PRIVATE_RUN_FILE_DESCRIPTOR_BYTES) {
    throw new Error("private Run file descriptor set is invalid");
  }
  const seen = new Set<string>();
  return value.map((entry) => {
    if (!isRecord(entry) || Object.keys(entry).sort().join(",") !== "endpoint,grant,slot") {
      throw new Error("private Run file descriptor is invalid");
    }
    const slot = stringField(entry, "slot");
    const endpoint = stringField(entry, "endpoint");
    const grant = stringField(entry, "grant");
    if (!slot || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(slot) || seen.has(slot) ||
      !endpoint || endpoint.length > 2_048 || !grant ||
      grant.length > 16_384 ||
      [...grant].some((character) => character.charCodeAt(0) < 33 || character.charCodeAt(0) > 126)) {
      throw new Error("private Run file descriptor is invalid");
    }
    let url: URL;
    try { url = new URL(endpoint); } catch { throw new Error("private Run file descriptor is invalid"); }
    if ((url.protocol !== "https:" && url.protocol !== "http:") ||
      url.username || url.password || url.search || url.hash) {
      throw new Error("private Run file descriptor is invalid");
    }
    seen.add(slot);
    return { slot, endpoint, grant };
  });
}

async function privateRunFileRefreshUpdateMatches(
  update: Record<string, unknown>,
  active: ActivePrivateRunFileRefreshClaim,
): Promise<boolean> {
  if (Object.keys(update).sort().join(",") !== "files,kind,manifestDigest,owner,runnerRunId,sequence" ||
    update.kind !== "takosumi.private-run-files.refresh@v1" ||
    !isRecord(update.owner) || Object.keys(update.owner).sort().join(",") !== "id,kind" ||
    update.owner.kind !== active.owner.kind || update.owner.id !== active.owner.id ||
    update.runnerRunId !== active.runnerRunId ||
    update.manifestDigest !== active.manifestDigest ||
    !Number.isSafeInteger(update.sequence) || update.sequence !== active.sequence + 1 ||
    (update.sequence as number) > MAX_PRIVATE_RUN_FILE_ROTATIONS) return false;
  let files: readonly PrivateRunFileRefreshFile[];
  try { files = validPrivateRunFileDescriptors(update.files); } catch { return false; }
  if (files.length !== active.manifest.length ||
    files.some((file, index) => file.slot !== active.manifest[index]?.slot ||
      file.endpoint !== active.manifest[index]?.endpoint)) return false;
  return await privateRunFileManifestDigest({
    owner: active.owner,
    runnerRunId: active.runnerRunId,
    files,
  }) === active.manifestDigest;
}

async function renewableCredentialRefreshClaim(
  owner: { readonly kind: "plan" | "apply"; readonly id: string } | undefined,
  runnerRunId: string,
  action: string | undefined,
  requestPayload: unknown,
): Promise<Omit<ActiveCredentialRefreshClaim, "semanticDigest"> | undefined> {
  const credentials = recordField(requestPayload, "credentials");
  if (!isRecord(credentials)) return undefined;
  // This handoff cursor is assigned only after this DO accepts preparation
  // updates. A controller dispatch cannot nominate an initial sequence.
  if (credentials.refreshSequence !== undefined) {
    throw new Error("credential refresh sequence is owned by runner handoff");
  }
  const manifest = recordField(credentials, "manifest");
  const declaredRenewableBindings = isRecord(manifest) && Array.isArray(manifest.bindings)
    ? manifest.bindings.filter((binding) =>
        isRecord(binding) && recordField(binding, "renewableEnv") !== undefined,
      )
    : [];
  const raw = credentials.renewable;
  if (raw === undefined) {
    if (declaredRenewableBindings.length > 0) {
      throw new Error("renewable credential projection is missing");
    }
    return undefined;
  }
  if (!Array.isArray(raw)) throw new Error("renewable credential dispatch is malformed");
  if (raw.length === 0) {
    if (declaredRenewableBindings.length > 0) {
      throw new Error("renewable credential projection is missing");
    }
    return undefined;
  }
  if (
    !owner ||
    (action === "plan"
      ? owner.kind !== "plan" || owner.id !== runnerRunId
      : !isRunnerMutationAction(action) || owner.kind !== "apply")
  ) {
    throw new Error("renewable credentials require an exact active run owner");
  }
  const env = recordField(credentials, "env");
  const manifestDigest = stringField(credentials, "manifestDigest");
  if (
    !isRecord(manifest) || !Array.isArray(manifest.bindings) || !isRecord(env) ||
    !manifestDigest || !/^sha256:[0-9a-f]{64}$/u.test(manifestDigest) ||
    await stableJsonDigest(manifest) !== manifestDigest
  ) {
    throw new Error("renewable credential dispatch manifest is invalid");
  }
  const bindings = manifest.bindings;
  const descriptors = raw.map((value) => {
    if (!isRecord(value)) throw new Error("renewable credential dispatch is malformed");
    if (
      Object.keys(value).sort().join(",") !==
      "connectionId,expiresAt,fileEnvName,providerSource,sourceEnvName"
    ) throw new Error("renewable credential dispatch descriptor is malformed");
    const providerSource = stringField(value, "providerSource");
    const connectionId = stringField(value, "connectionId");
    const sourceEnvName = stringField(value, "sourceEnvName");
    const fileEnvName = stringField(value, "fileEnvName");
    const expiresAt = stringField(value, "expiresAt");
    const binding = bindings.find((candidate) =>
      isRecord(candidate) &&
      stringField(candidate, "providerSource") === providerSource &&
      stringField(candidate, "connectionId") === connectionId,
    );
    const renewal = isRecord(binding) ? recordField(binding, "renewableEnv") : undefined;
    const envNames = isRecord(binding) ? binding.envNames : undefined;
    const fileEnvNames = isRecord(binding) ? binding.fileEnvNames : undefined;
    if (
      !providerSource || !connectionId || !sourceEnvName || !fileEnvName ||
      !expiresAt || !Number.isFinite(Date.parse(expiresAt)) ||
      typeof env[sourceEnvName] !== "string" ||
      !Array.isArray(envNames) || !envNames.includes(sourceEnvName) ||
      !Array.isArray(fileEnvNames) || !fileEnvNames.includes(fileEnvName) ||
      !isRecord(renewal) ||
      stringField(renewal, "sourceEnvName") !== sourceEnvName ||
      stringField(renewal, "fileEnvName") !== fileEnvName
    ) {
      throw new Error("renewable credential dispatch descriptor mismatches manifest");
    }
    return { providerSource, connectionId, sourceEnvName, fileEnvName };
  });
  if (
    new Set(descriptors.map((item) => item.sourceEnvName)).size !== descriptors.length ||
    new Set(descriptors.map((item) => item.fileEnvName)).size !== descriptors.length
  ) {
    throw new Error("renewable credential dispatch contains duplicate descriptors");
  }
  const runnerProfile = recordField(requestPayload, "runnerProfile");
  const resourceLimits = isRecord(runnerProfile)
    ? recordField(runnerProfile, "resourceLimits")
    : undefined;
  const maxRunSeconds = isRecord(resourceLimits)
    ? resourceLimits.maxRunSeconds
    : undefined;
  const estimatedCredentialValues =
    descriptors.length * (Math.ceil((typeof maxRunSeconds === "number" && Number.isFinite(maxRunSeconds) && maxRunSeconds > 0 ? maxRunSeconds : 900) / 30) + 1);
  // The runner retains every superseded bearer until terminal output is
  // redacted. Reject unusually long custom profiles before provider dispatch
  // rather than exhausting the bounded redaction history mid-run.
  if (estimatedCredentialValues > 1_792) {
    throw new Error("renewable credential run profile exceeds bounded refresh history");
  }
  return {
    owner,
    runnerRunId,
    action: action as "plan" | "apply" | "destroy",
    manifestDigest,
    descriptors,
    sequence: 0,
    busy: false,
    poisoned: false,
  };
}

function credentialRefreshUpdateMatches(
  update: Record<string, unknown>,
  active: ActiveCredentialRefreshClaim,
): boolean {
  if (
    !isRecord(update.owner) ||
    stringField(update.owner, "kind") !== active.owner.kind ||
    stringField(update.owner, "id") !== active.owner.id ||
    stringField(update, "runnerRunId") !== active.runnerRunId ||
    stringField(update, "manifestDigest") !== active.manifestDigest ||
    update.sequence !== active.sequence + 1 ||
    !Number.isSafeInteger(update.sequence) ||
    (update.sequence as number) > 2_048 ||
    !Array.isArray(update.credentials) || update.credentials.length !== 1
  ) return false;
  const seen = new Set<string>();
  for (const value of update.credentials) {
    if (!isRecord(value)) return false;
    const providerSource = stringField(value, "providerSource");
    const connectionId = stringField(value, "connectionId");
    const sourceEnvName = stringField(value, "sourceEnvName");
    const fileEnvName = stringField(value, "fileEnvName");
    const expiresAt = stringField(value, "expiresAt");
    const token = stringField(value, "value");
    const key = `${providerSource}\0${connectionId}\0${sourceEnvName}\0${fileEnvName}`;
    if (
      !active.descriptors.some((item) =>
        item.providerSource === providerSource && item.connectionId === connectionId &&
        item.sourceEnvName === sourceEnvName && item.fileEnvName === fileEnvName
      ) || seen.has(key) || !expiresAt || !Number.isFinite(Date.parse(expiresAt)) ||
      !token || new TextEncoder().encode(token).byteLength > 8192 || token.includes("\0")
    ) return false;
    seen.add(key);
  }
  return true;
}

async function readBoundedRequestJsonObject(
  request: Request,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const declaredLength = Number(request.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
    throw new Error("request too large");
  }
  if (!request.body) throw new Error("request body is missing");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) {
        await reader.cancel();
        throw new Error("request too large");
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const value = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
  if (!isRecord(value)) throw new Error("request body must be an object");
  return value;
}

function parseRunnerMutationDispatchRecord(
  value: unknown,
): RunnerMutationDispatchRecord | undefined {
  if (!isRecord(value)) return undefined;
  const action = stringField(value, "action");
  const semanticDigest = stringField(value, "semanticDigest");
  // Records written before execution-evidence v1 had no receipt counters;
  // their durable phase still fences redispatch, so read them with the first
  // stable counter rather than silently dropping authority.
  const version = value.version === undefined ? 1 : value.version;
  const fence = value.fence === undefined ? 1 : value.fence;
  const phase = stringField(value, "phase");
  if (
    value.kind !== "takosumi.runner-mutation-dispatch@v2" ||
    !isRunnerMutationAction(action) ||
    !semanticDigest ||
    !/^sha256:[0-9a-f]{64}$/u.test(semanticDigest) ||
    !Number.isSafeInteger(version) ||
    (version as number) < 1 ||
    !Number.isSafeInteger(fence) ||
    (fence as number) < 1 ||
    (phase !== "preparing" &&
      phase !== "dispatched" &&
      phase !== "completed" &&
      phase !== "indeterminate" &&
      phase !== "orphaned" &&
      phase !== "not_dispatched") ||
    value.redispatchBlocked !== true
  ) {
    return undefined;
  }
  const admittedExecutionAuthority = parseAdmittedExecutionAuthority(
    value.admittedExecutionAuthority,
  );
  if (
    Object.hasOwn(value, "admittedExecutionAuthority") &&
    (!admittedExecutionAuthority ||
      (phase !== "dispatched" &&
        phase !== "completed" &&
        phase !== "indeterminate"))
  ) {
    return undefined;
  }
  const notDispatched =
    value.notDispatched === undefined
      ? undefined
      : parseRunnerMutationNotDispatchedEvidence(value.notDispatched);
  if (
    phase === "not_dispatched"
      ? !notDispatched
      : value.notDispatched !== undefined
  ) {
    return undefined;
  }
  // A terminal completion claim is only authority-bearing together with its
  // value-free receipt. A `completed` record without one (or with a malformed
  // one) is a malformed record: it must fence exactly like an unknown record
  // rather than let a later replay adopt an unnamed artifact.
  const completion =
    value.completion === undefined
      ? undefined
      : parseRunnerMutationCompletionReceipt(value.completion, {
          action,
          semanticDigest,
          version: version as number,
          fence: fence as number,
        });
  if (phase === "completed" ? !completion : completion !== undefined) {
    return undefined;
  }
  return {
    kind: "takosumi.runner-mutation-dispatch@v2",
    action,
    semanticDigest,
    version: version as number,
    fence: fence as number,
    phase,
    ...(completion ? { completion } : {}),
    ...(notDispatched ? { notDispatched } : {}),
    ...(admittedExecutionAuthority ? { admittedExecutionAuthority } : {}),
    redispatchBlocked: true,
  };
}

function parseAdmittedExecutionAuthority(
  value: unknown,
): AdmittedExecutionAuthority | undefined {
  if (!isRecord(value) || Object.keys(value).length !== 3) return undefined;
  const controllerArtifact = parseAdmittedExecutionArtifact(value.controllerArtifact);
  const runnerArtifact = parseAdmittedExecutionArtifact(value.runnerArtifact);
  const executorArtifact = parseAdmittedExecutionArtifact(value.executorArtifact);
  if (controllerArtifact && runnerArtifact && executorArtifact) {
    return { controllerArtifact, runnerArtifact, executorArtifact };
  }
}

function parseAdmittedExecutionArtifact(
  value: unknown,
): RunExecutionAuthority["controllerArtifact"] | undefined {
  if (
    !isRecord(value) ||
    Object.keys(value).length !== 2 ||
    value.immutable !== true
  ) {
    return undefined;
  }
  const digest = stringField(value, "digest");
  if (isSha256Digest(digest)) return { digest, immutable: true };
}

function parseRunnerMutationNotDispatchedEvidence(
  value: unknown,
): RunnerMutationNotDispatchedEvidence | undefined {
  if (!isRecord(value)) return undefined;
  const keys = Object.keys(value).sort().join(",");
  const reason = stringField(value, "reason");
  if (
    (keys !== "reason" && keys !== "reason,sizeLimit") ||
    !reason ||
    !(RUNNER_FAILURE_REASONS as readonly string[]).includes(reason)
  ) {
    return undefined;
  }
  if (value.sizeLimit === undefined) {
    return { reason: reason as RunnerFailureReason };
  }
  const sizeLimit = value.sizeLimit;
  if (
    !isRecord(sizeLimit) ||
    Object.keys(sizeLimit).sort().join(",") !==
      "artifact,maxBytes,observedBytes" ||
    !(RUNNER_ARTIFACT_KINDS as readonly unknown[]).includes(
      sizeLimit.artifact,
    ) ||
    !Number.isSafeInteger(sizeLimit.maxBytes) ||
    (sizeLimit.maxBytes as number) < 0 ||
    !Number.isSafeInteger(sizeLimit.observedBytes) ||
    (sizeLimit.observedBytes as number) < 0
  ) {
    return undefined;
  }
  return {
    reason: reason as RunnerFailureReason,
    sizeLimit: {
      artifact: sizeLimit.artifact as RunnerArtifactKind,
      maxBytes: sizeLimit.maxBytes as number,
      observedBytes: sizeLimit.observedBytes as number,
    },
  };
}

/**
 * Parse a durable completion receipt against the dispatch record that claims
 * it. Every field is validated together with its identity binding, so a
 * receipt can never be re-attributed to another action, dispatch digest,
 * version, or fence.
 */
function parseRunnerMutationCompletionReceipt(
  value: unknown,
  binding: {
    readonly action: RunnerMutationAction;
    readonly semanticDigest: string;
    readonly version: number;
    readonly fence: number;
  },
): RunnerMutationCompletionReceipt | undefined {
  if (!isRecord(value)) return undefined;
  const applyRunId = stringField(value, "applyRunId");
  const action = stringField(value, "action");
  const semanticDigest = stringField(value, "semanticDigest");
  const stateRef = stringField(value, "stateRef");
  const contentDigest = stringField(value, "contentDigest");
  const evidenceRef = stringField(value, "evidenceRef");
  const evidenceDigest = stringField(value, "evidenceDigest");
  const rawOutputRef = stringField(value, "rawOutputRef");
  const hasRawDigest = Object.hasOwn(value, "rawOutputDigest");
  const hasRawLength = Object.hasOwn(value, "rawOutputCiphertextLength");
  const rawOutputDigest = stringField(value, "rawOutputDigest");
  const rawOutputCiphertextLength = value.rawOutputCiphertextLength;
  const stateGeneration = value.stateGeneration;
  const ciphertextLength = value.ciphertextLength;
  if (
    value.kind !== RUNNER_MUTATION_COMPLETION_KIND ||
    !applyRunId ||
    !isRunnerMutationAction(action) ||
    action !== binding.action ||
    semanticDigest !== binding.semanticDigest ||
    !stateRef ||
    !contentDigest ||
    !/^sha256:[0-9a-f]{64}$/u.test(contentDigest) ||
    !evidenceRef ||
    !evidenceDigest ||
    !/^sha256:[0-9a-f]{64}$/u.test(evidenceDigest) ||
    (rawOutputRef !== undefined && rawOutputRef.length === 0) ||
    hasRawDigest !== hasRawLength ||
    (hasRawDigest && (
      action !== "apply" || value.providerExecutionFailed !== false || !rawOutputRef ||
      !rawOutputDigest || !/^sha256:[0-9a-f]{64}$/u.test(rawOutputDigest) ||
      !Number.isSafeInteger(rawOutputCiphertextLength) || (rawOutputCiphertextLength as number) < 1
    )) ||
    typeof value.providerExecutionFailed !== "boolean" ||
    !Number.isSafeInteger(stateGeneration) ||
    (stateGeneration as number) < 1 ||
    !Number.isSafeInteger(ciphertextLength) ||
    (ciphertextLength as number) < 1 ||
    value.version !== binding.version ||
    value.fence !== binding.fence
  ) {
    return undefined;
  }
  return {
    kind: RUNNER_MUTATION_COMPLETION_KIND,
    applyRunId,
    action,
    semanticDigest,
    version: binding.version,
    fence: binding.fence,
    stateGeneration: stateGeneration as number,
    stateRef,
    contentDigest,
    ciphertextLength: ciphertextLength as number,
    evidenceRef,
    evidenceDigest,
    ...(rawOutputRef === undefined ? {} : { rawOutputRef }),
    ...(rawOutputDigest === undefined ? {} : {
      rawOutputDigest,
      rawOutputCiphertextLength: rawOutputCiphertextLength as number,
    }),
    providerExecutionFailed: value.providerExecutionFailed,
  };
}

/**
 * Does a durable completion receipt describe exactly this mutation reply?
 *
 * Returning true never grants authority by itself: it only permits the caller
 * to attempt to authenticate the immutable artifact the receipt names under
 * this exact run identity. A receipt that describes a different run, action,
 * generation, state target, or raw-output coordinate is a conflict, and the
 * reply stays indeterminate.
 *
 * An absent receipt means the authority predates completion recording (or the
 * recording write failed), which keeps the previous adopt-on-authentication
 * behaviour rather than inventing a completion.
 */
function completionMatchesMutationReply(
  completion: RunnerMutationCompletionReceipt | undefined,
  reply: {
    readonly applyRunId: string;
    readonly action: RunnerMutationAction;
    readonly stateGeneration: number;
    readonly stateRef: string;
    readonly rawOutputRef: string | undefined;
  },
): boolean {
  if (!completion) return true;
  if (
    completion.applyRunId !== reply.applyRunId ||
    completion.action !== reply.action ||
    completion.stateGeneration !== reply.stateGeneration ||
    completion.stateRef !== reply.stateRef
  ) {
    return false;
  }
  if (completion.providerExecutionFailed) return true;
  return completion.rawOutputRef === reply.rawOutputRef;
}

/**
 * Build the terminal mutation receipt at the runner boundary. The only
 * mutable input consulted here is the container's provider installation
 * observation; all controller/runner/executor and plan identities come from
 * the exact request that was admitted by Core. Missing authority is a hard
 * failure, never a synthesized label or digest.
 */
function mutationExecutionEvidenceFromRunnerPayload(
  requestPayload: unknown,
  payload: Record<string, unknown>,
  action: "apply" | "destroy",
  mutationDispatch: RunnerMutationDispatchRecord,
  outcome: "committed" | "provider_failed_state_persisted",
): RunExecutionEvidence {
  const applyRun = recordField(requestPayload, "applyRun");
  const planRun = recordField(requestPayload, "planRun");
  const planArtifact = recordField(requestPayload, "planArtifact");
  const runnerProfile = recordField(requestPayload, "runnerProfile");
  const { controllerArtifact, runnerArtifact, executorArtifact } =
    mutationDispatch.admittedExecutionAuthority ??
    recordField(requestPayload, "executionEvidenceAuthority") ?? {};
  const runId = applyRun && stringField(applyRun, "id");
  const planRunId = planRun && stringField(planRun, "id");
  const runnerProfileId = runnerProfile && stringField(runnerProfile, "id");
  const executorId = runnerProfile && stringField(runnerProfile, "executorId");
  const planDigest = planRun && stringField(planRun, "planDigest");
  const artifactDigest = planArtifact && stringField(planArtifact, "digest");
  if (
    !runId ||
    !planRunId ||
    !runnerProfileId ||
    !executorId ||
    !isSha256Digest(planDigest) ||
    !isSha256Digest(artifactDigest)
  ) {
    throw new Error(
      `runner ${action} response lacks immutable run/plan evidence inputs`,
    );
  }
  if (!controllerArtifact || !runnerArtifact || !executorArtifact) {
    throw new Error(
      `runner ${action} ${runId} lacks immutable execution evidence authority`,
    );
  }
  const providerArtifacts = providerArtifactsFromRunnerPayload(payload, planRun);
  const rawCommit = recordField(
    requestPayload,
    "executionEvidenceCommit",
  );
  const commit = executionEvidenceCommitForRunner(
    rawCommit,
    action,
    outcome,
    runId,
  );
  return assertRunExecutionEvidence({
    format: RUN_EXECUTION_EVIDENCE_CONTRACT,
    runId,
    planRunId,
    action,
    outcome,
    authority: {
      controllerArtifact,
      runnerArtifact,
      runnerProfileId,
      executorId,
      executorArtifact,
      providerArtifacts,
    },
    plan: { digest: planDigest, artifactDigest },
    commit,
    receipt: {
      operationId: runId,
      version: mutationDispatch.version,
      fence: mutationDispatch.fence,
    },
    committedAt: new Date().toISOString(),
  });
}

function providerArtifactsFromRunnerPayload(
  payload: Record<string, unknown>,
  planRun: Record<string, unknown>,
): readonly {
  readonly source: string;
  readonly digest: `sha256:${string}`;
  readonly attested: true;
}[] {
  const requiredProviders = Array.isArray(planRun.requiredProviders)
    ? planRun.requiredProviders.filter(
        (provider): provider is string =>
          typeof provider === "string" && provider.length > 0,
      )
    : [];
  const installations = payload.providerInstallation;
  if (!Array.isArray(installations)) {
    if (requiredProviders.length > 0) {
      throw new Error(
        "runner mutation response lacks provider installation evidence",
      );
    }
    return [];
  }
  const artifacts = installations.map((entry, index) => {
    if (!isRecord(entry)) {
      throw new Error(`runner provider installation ${index} is invalid`);
    }
    const source = stringField(entry, "provider");
    const digest = stringField(entry, "installedDigest");
    if (!source || entry.attested !== true || !isSha256Digest(digest)) {
      throw new Error(
        `runner provider installation ${index} lacks immutable attested digest`,
      );
    }
    return {
      source,
      digest,
      attested: true as const,
    };
  });
  for (const requiredProvider of requiredProviders) {
    if (!artifacts.some((artifact) => artifact.source === requiredProvider)) {
      throw new Error(
        `runner mutation response lacks provider artifact ${requiredProvider}`,
      );
    }
  }
  return artifacts.sort((left, right) =>
    left.source === right.source
      ? left.digest.localeCompare(right.digest)
      : left.source.localeCompare(right.source),
  );
}

function executionEvidenceCommitForRunner(
  rawCommit: Record<string, unknown> | undefined,
  action: "apply" | "destroy",
  outcome: "committed" | "provider_failed_state_persisted",
  runId: string,
): Record<string, unknown> {
  const stateVersionId = rawCommit && stringField(rawCommit, "stateVersionId");
  if (!stateVersionId) {
    throw new Error(
      `runner ${action} ${runId} lacks Core-allocated execution state coordinate`,
    );
  }
  if (outcome === "provider_failed_state_persisted") {
    return { stateVersionId };
  }
  if (action === "destroy") {
    return { destroyed: true, stateVersionId };
  }
  const outputId = rawCommit && stringField(rawCommit, "outputId");
  if (!outputId) {
    throw new Error(
      `runner apply ${runId} lacks Core-allocated execution output coordinate`,
    );
  }
  return { stateVersionId, outputId };
}

function parsePersistedExecutionEvidence(
  value: string | undefined,
): RunExecutionEvidence | undefined {
  if (!value) return undefined;
  try {
    return assertRunExecutionEvidence(JSON.parse(value) as unknown);
  } catch {
    throw new Error("persisted runner execution evidence is invalid");
  }
}

function isSha256Digest(value: string | undefined): value is `sha256:${string}` {
  return value !== undefined && /^sha256:[0-9a-f]{64}$/u.test(value);
}

function parseRunnerRestoreClaim(
  value: unknown,
): RunnerRestoreClaim | undefined {
  if (!isRecord(value)) return undefined;
  const fence = value.fence;
  const operationId = stringField(value, "operationId");
  const requestDigest = stringField(value, "requestDigest");
  const runId = stringField(value, "runId");
  const scopeKey = stringField(value, "scopeKey");
  const generation = value.generation;
  const targetStateRef = stringField(value, "targetStateRef");
  const sourceStateRef = stringField(value, "sourceStateRef");
  const sourceDigest = stringField(value, "sourceDigest");
  const stageStateRef = stringField(value, "stageStateRef");
  const phase = stringField(value, "phase");
  if (
    typeof fence !== "number" ||
    !Number.isSafeInteger(fence) ||
    fence <= 0 ||
    !operationId ||
    !requestDigest ||
    !/^sha256:[0-9a-f]{64}$/u.test(requestDigest) ||
    !runId ||
    !scopeKey ||
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    !targetStateRef ||
    !sourceStateRef ||
    !sourceDigest ||
    !stageStateRef ||
    (phase !== "claimed" &&
      phase !== "committed" &&
      phase !== "abandoned")
  ) {
    return undefined;
  }
  return {
    fence,
    operationId,
    requestDigest,
    runId,
    scopeKey,
    generation,
    targetStateRef,
    sourceStateRef,
    sourceDigest,
    stageStateRef,
    phase,
  };
}

function parseRunnerRestoreCommittedAck(
  value: unknown,
): RunnerRestoreCommittedAck | undefined {
  if (!isRecord(value)) return undefined;
  const version = value.version;
  const fence = value.fence;
  const generation = value.generation;
  const ciphertextLength = value.ciphertextLength;
  const operationId = stringField(value, "operationId");
  const scopeKey = stringField(value, "scopeKey");
  const runId = stringField(value, "runId");
  const stateRef = stringField(value, "stateRef");
  const logicalTargetStateRef = stringField(value, "logicalTargetStateRef");
  const digest = stringField(value, "digest");
  const stateEtag = stringField(value, "stateEtag");
  if (
    value.kind !== "takosumi.runner-restore-ack@v1" ||
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version <= 0 ||
    typeof fence !== "number" ||
    !Number.isSafeInteger(fence) ||
    fence <= 0 ||
    typeof generation !== "number" ||
    !Number.isSafeInteger(generation) ||
    generation < 0 ||
    typeof ciphertextLength !== "number" ||
    !Number.isSafeInteger(ciphertextLength) ||
    ciphertextLength < 0 ||
    !operationId ||
    !scopeKey ||
    !runId ||
    !stateRef ||
    !logicalTargetStateRef ||
    !digest ||
    !/^sha256:[0-9a-f]{64}$/u.test(digest) ||
    !stateEtag
  ) {
    return undefined;
  }
  return {
    kind: "takosumi.runner-restore-ack@v1",
    version,
    fence,
    operationId,
    scopeKey,
    runId,
    generation,
    stateRef,
    logicalTargetStateRef,
    digest,
    ciphertextLength,
    stateEtag,
  };
}

function parseRunnerRestoreAuthorityRecord(
  value: unknown,
): RunnerRestoreAuthorityRecord | undefined {
  if (!isRecord(value)) return undefined;
  const nextFence = value.nextFence;
  const claimant = parseRunnerRestoreClaim(value.claimant);
  const lastCommitted =
    value.lastCommitted === undefined
      ? undefined
      : parseRunnerRestoreCommittedAck(value.lastCommitted);
  if (
    value.kind !== "takosumi.runner-restore-authority@v2" ||
    typeof nextFence !== "number" ||
    !Number.isSafeInteger(nextFence) ||
    nextFence <= 0 ||
    !claimant ||
    nextFence < claimant.fence ||
    (value.lastCommitted !== undefined && !lastCommitted) ||
    (claimant.phase === "committed" &&
      (!lastCommitted || !sameRestoreAckClaim(lastCommitted, claimant)))
  ) {
    return undefined;
  }
  return {
    kind: "takosumi.runner-restore-authority@v2",
    nextFence,
    claimant,
    ...(lastCommitted ? { lastCommitted } : {}),
  };
}

function parseRunnerRestoreStageRecord(
  value: unknown,
): RunnerRestoreStageRecord | undefined {
  if (!isRecord(value)) return undefined;
  const storageKey = stringField(value, "storageKey");
  const scopeKey = stringField(value, "scopeKey");
  const fence = value.fence;
  const operationId = stringField(value, "operationId");
  const runId = stringField(value, "runId");
  const stateRef = stringField(value, "stateRef");
  const collectAfter = value.collectAfter;
  const status = stringField(value, "status");
  const authorityVersion = value.authorityVersion;
  if (
    value.kind !== "takosumi.runner-restore-stage@v1" ||
    !storageKey ||
    !storageKey.startsWith(RUNNER_RESTORE_STAGE_STORAGE_PREFIX) ||
    !scopeKey ||
    typeof fence !== "number" ||
    !Number.isSafeInteger(fence) ||
    fence <= 0 ||
    !operationId ||
    !runId ||
    !stateRef ||
    typeof collectAfter !== "number" ||
    !Number.isSafeInteger(collectAfter) ||
    collectAfter <= 0 ||
    (status !== "pending" && status !== "acknowledged") ||
    (status === "pending" && authorityVersion !== undefined) ||
    (status === "acknowledged" &&
      (typeof authorityVersion !== "number" ||
        !Number.isSafeInteger(authorityVersion) ||
        authorityVersion <= 0))
  ) {
    return undefined;
  }
  return {
    kind: "takosumi.runner-restore-stage@v1",
    storageKey,
    scopeKey,
    fence,
    operationId,
    runId,
    stateRef,
    collectAfter,
    status,
    ...(typeof authorityVersion === "number" ? { authorityVersion } : {}),
  };
}

function sameRestoreClaimIdentity(
  left: RunnerRestoreClaim,
  right: RunnerRestoreClaim,
): boolean {
  return (
    left.fence === right.fence &&
    left.operationId === right.operationId &&
    left.requestDigest === right.requestDigest &&
    left.runId === right.runId &&
    left.scopeKey === right.scopeKey &&
    left.generation === right.generation &&
    left.targetStateRef === right.targetStateRef &&
    left.sourceStateRef === right.sourceStateRef &&
    left.sourceDigest === right.sourceDigest &&
    left.stageStateRef === right.stageStateRef
  );
}

function sameRestoreAckClaim(
  ack: RunnerRestoreCommittedAck,
  claim: RunnerRestoreClaim,
): boolean {
  return (
    ack.fence === claim.fence &&
    ack.operationId === claim.operationId &&
    ack.scopeKey === claim.scopeKey &&
    ack.runId === claim.runId &&
    ack.generation === claim.generation &&
    ack.stateRef === claim.stageStateRef &&
    ack.logicalTargetStateRef === claim.targetStateRef
  );
}

function sameRestoreAck(
  left: RunnerRestoreCommittedAck,
  right: RunnerRestoreCommittedAck,
): boolean {
  return (
    left.kind === right.kind &&
    left.version === right.version &&
    left.fence === right.fence &&
    left.operationId === right.operationId &&
    left.scopeKey === right.scopeKey &&
    left.runId === right.runId &&
    left.generation === right.generation &&
    left.stateRef === right.stateRef &&
    left.logicalTargetStateRef === right.logicalTargetStateRef &&
    left.digest === right.digest &&
    left.ciphertextLength === right.ciphertextLength &&
    left.stateEtag === right.stateEtag
  );
}

function sameRestoreStageClaim(
  stage: RunnerRestoreStageRecord,
  claim: RunnerRestoreClaim,
): boolean {
  return (
    stage.storageKey === restoreStageStorageKey(claim) &&
    stage.scopeKey === claim.scopeKey &&
    stage.fence === claim.fence &&
    stage.operationId === claim.operationId &&
    stage.runId === claim.runId &&
    stage.stateRef === claim.stageStateRef &&
    stage.status === "pending"
  );
}

function sameRestoreStageClaimant(
  stage: RunnerRestoreStageRecord,
  claim: RunnerRestoreClaim,
): boolean {
  return (
    stage.scopeKey === claim.scopeKey &&
    stage.fence === claim.fence &&
    stage.operationId === claim.operationId &&
    stage.runId === claim.runId &&
    stage.stateRef === claim.stageStateRef
  );
}

function sameRestoreStageRecord(
  left: RunnerRestoreStageRecord,
  right: RunnerRestoreStageRecord,
): boolean {
  return (
    left.kind === right.kind &&
    left.storageKey === right.storageKey &&
    left.scopeKey === right.scopeKey &&
    left.fence === right.fence &&
    left.operationId === right.operationId &&
    left.runId === right.runId &&
    left.stateRef === right.stateRef &&
    left.collectAfter === right.collectAfter &&
    left.status === right.status &&
    left.authorityVersion === right.authorityVersion
  );
}

function parseRunnerReleaseDispatchRecord(
  value: unknown,
): RunnerReleaseDispatchRecord | undefined {
  if (!isRecord(value)) return undefined;
  const releaseRunId = stringField(value, "releaseRunId");
  const applyRunId = stringField(value, "applyRunId");
  const actionIds = value.actionIds;
  const semanticDigest = stringField(value, "semanticDigest");
  const phase = stringField(value, "phase");
  if (
    value.kind !== "takosumi.runner-release-dispatch@v1" ||
    !releaseRunId ||
    !applyRunId ||
    !Array.isArray(actionIds) ||
    actionIds.length === 0 ||
    actionIds.some((id) => typeof id !== "string" || id.length === 0) ||
    new Set(actionIds).size !== actionIds.length ||
    !semanticDigest ||
    !/^sha256:[0-9a-f]{64}$/u.test(semanticDigest) ||
    (phase !== "preparing" &&
      phase !== "dispatched" &&
      phase !== "completed" &&
      phase !== "indeterminate") ||
    value.redispatchBlocked !== true
  ) {
    return undefined;
  }
  const outcome = parseRunnerReleaseCompletedOutcome(value.outcome);
  if (
    (phase === "completed" && !outcome) ||
    (phase !== "completed" && value.outcome !== undefined) ||
    (outcome?.status === "failed" &&
      outcome.failedCommandId !== undefined &&
      !actionIds.includes(outcome.failedCommandId))
  ) {
    return undefined;
  }
  return {
    kind: "takosumi.runner-release-dispatch@v1",
    releaseRunId,
    applyRunId,
    actionIds: [...actionIds] as string[],
    semanticDigest,
    phase,
    redispatchBlocked: true,
    ...(outcome ? { outcome } : {}),
  };
}

function parseRunnerReleaseCompletedOutcome(
  value: unknown,
): RunnerReleaseCompletedOutcome | undefined {
  if (!isRecord(value)) return undefined;
  const status = stringField(value, "status");
  const exitCode = value.exitCode;
  const commandCount = value.commandCount;
  const failedCommandId = stringField(value, "failedCommandId");
  if (
    (status !== "succeeded" && status !== "failed") ||
    typeof exitCode !== "number" ||
    !Number.isSafeInteger(exitCode) ||
    typeof commandCount !== "number" ||
    !Number.isSafeInteger(commandCount) ||
    commandCount < 0 ||
    (status === "succeeded" && exitCode !== 0) ||
    (status === "failed" && exitCode === 0)
  ) {
    return undefined;
  }
  return {
    status,
    exitCode,
    commandCount,
    ...(failedCommandId ? { failedCommandId } : {}),
    ...(status === "failed"
      ? (() => {
          const detail = normalizedReleaseCommandFailureDetail(value);
          return detail ? { detail } : {};
        })()
      : {}),
  };
}

function sameReleaseDispatchIdentity(
  left: RunnerReleaseDispatchRecord,
  right: RunnerReleaseDispatchRecord,
): boolean {
  return (
    left.releaseRunId === right.releaseRunId &&
    left.applyRunId === right.applyRunId &&
    sameOrderedStrings(left.actionIds, right.actionIds) &&
    left.semanticDigest === right.semanticDigest
  );
}

async function runnerReleaseSemanticIdentity(
  releaseRunId: string,
  requestPayload: unknown,
  env: CloudflareWorkerEnv,
): Promise<{
  readonly applyRunId: string;
  readonly actionIds: readonly string[];
  readonly semanticDigest: string;
}> {
  if (!isRecord(requestPayload)) {
    throw new Error("runner release request must be an object");
  }
  const activation = recordField(requestPayload, "activation");
  const applyRunId = activation && stringField(activation, "applyRunId");
  const workspaceId = activation && stringField(activation, "workspaceId");
  const capsuleId = activation && stringField(activation, "capsuleId");
  const stateVersionId = activation && stringField(activation, "stateVersionId");
  const sourceSnapshotId =
    activation && stringField(activation, "sourceSnapshotId");
  const sourceCommit = activation && stringField(activation, "sourceCommit");
  if (
    !applyRunId ||
    !workspaceId ||
    !capsuleId ||
    !stateVersionId ||
    !sourceSnapshotId ||
    !sourceCommit
  ) {
    throw new Error(
      "runner release requires exact ApplyRun, Workspace, Capsule, StateVersion, and SourceSnapshot authority",
    );
  }
  if (`release_${safeKeySegment(applyRunId)}` !== releaseRunId) {
    throw new Error("runner release id does not match activation.applyRunId");
  }
  const release = recordField(requestPayload, "release");
  const commands = release?.commands;
  if (!Array.isArray(commands) || commands.length === 0) {
    throw new Error("runner release requires immutable command actions");
  }
  const actionIds = commands.map((command) => {
    if (!isRecord(command) || !stringField(command, "id")) {
      throw new Error("runner release command action requires an id");
    }
    return stringField(command, "id")!;
  });
  if (new Set(actionIds).size !== actionIds.length) {
    throw new Error("runner release command action ids must be unique");
  }
  const request: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(requestPayload)) {
    if (key === "runtimeSecrets") {
      request[key] = runnerReleaseRuntimeSecretSemantics(value);
      continue;
    }
    if (key === "credentials") {
      request[key] = await runnerReleaseCredentialSemantics(
        value,
        activation!,
        env,
      );
      continue;
    }
    request[key] = value;
  }
  return {
    applyRunId,
    actionIds,
    semanticDigest: await digestText(
      canonicalRunnerMutationJson({
        kind: "takosumi.runner-release-semantics@v1",
        releaseRunId,
        applyRunId,
        request,
      }),
    ),
  };
}

function runnerReleaseRuntimeSecretSemantics(value: unknown): unknown {
  if (value === undefined) return null;
  if (!isRecord(value)) {
    throw new Error("runner release runtime secret dispatch must be an object");
  }
  const contract = stringField(value, "contract");
  const profileDigest = stringField(value, "profileDigest");
  const files = value.files;
  if (
    contract !== "takosumi.runner-runtime-secret-files/v1" ||
    !profileDigest ||
    !/^sha256:[0-9a-f]{64}$/u.test(profileDigest) ||
    !Array.isArray(files) ||
    files.length !== 1
  ) {
    throw new Error("runner release runtime secret profile is invalid");
  }
  const file = files[0];
  if (!isRecord(file)) {
    throw new Error("runner release runtime secret file is invalid");
  }
  const path = stringField(file, "path");
  const envName = stringField(file, "envName");
  const secretNames = file.secretNames;
  if (
    !path ||
    !envName ||
    file.mode !== 0o600 ||
    typeof file.content !== "string" ||
    !Array.isArray(secretNames) ||
    secretNames.length === 0 ||
    secretNames.some((name) => typeof name !== "string" || name.length === 0)
  ) {
    throw new Error("runner release runtime secret file profile is invalid");
  }
  return {
    contract,
    profileDigest,
    files: [
      {
        path,
        mode: 0o600,
        envName,
        secretNames: [...secretNames],
      },
    ],
  };
}

async function runnerReleaseCredentialSemantics(
  value: unknown,
  activation: Readonly<Record<string, unknown>>,
  env: CloudflareWorkerEnv,
): Promise<unknown> {
  if (!isRecord(value)) {
    throw new Error("runner release credentials must be an object");
  }
  const rawEnv = recordField(value, "env") ?? {};
  if (Object.values(rawEnv).some((entry) => typeof entry !== "string")) {
    throw new Error("runner release credential env must contain strings");
  }
  const rawFiles = value.files;
  if (rawFiles !== undefined && !Array.isArray(rawFiles)) {
    throw new Error("runner release credential files must be an array");
  }
  const files = (Array.isArray(rawFiles) ? rawFiles : []).map((entry) => {
    if (!isRecord(entry)) {
      throw new Error("runner release credential file must be an object");
    }
    const path = stringField(entry, "path");
    const content = stringField(entry, "content");
    const mode = entry.mode;
    if (!path || content === undefined || typeof mode !== "number") {
      throw new Error(
        "runner release credential file requires path, mode, and content",
      );
    }
    return {
      path,
      mode,
      ...(stringField(entry, "envName")
        ? { envName: stringField(entry, "envName")! }
        : {}),
    };
  });
  const deliveries = [
    ...Object.entries(rawEnv).map(([name, entry]) => ({
      delivery: `env:${name}`,
      value: entry as string,
    })),
    ...(Array.isArray(rawFiles)
      ? rawFiles.flatMap((entry) =>
          isRecord(entry) &&
          typeof entry.path === "string" &&
          typeof entry.content === "string"
            ? [{ delivery: `file:${entry.path}`, value: entry.content }]
            : [],
        )
      : []),
  ];
  const signedTokenDeliveries = new Map<string, Set<string>>();
  for (const entry of deliveries) {
    if (!isRunCredentialToken(entry.value)) continue;
    const tokenDeliveries =
      signedTokenDeliveries.get(entry.value) ?? new Set<string>();
    tokenDeliveries.add(entry.delivery);
    signedTokenDeliveries.set(entry.value, tokenDeliveries);
  }
  const authorities: RunnerVerifiedCredentialAuthority[] = [];
  if (signedTokenDeliveries.size > 0) {
    const secret = runCredentialTokenSecret(env as Record<string, unknown>);
    if (!secret) {
      throw new Error("Run credential verification authority is unavailable");
    }
    const bindings = mutationCredentialManifestBindings(value);
    const signingAuthorityDigest = await digestText(secret);
    const workspaceId = stringField(activation, "workspaceId");
    const capsuleId = stringField(activation, "capsuleId");
    const applyRunId = stringField(activation, "applyRunId");
    if (!workspaceId || !capsuleId || !applyRunId) {
      throw new Error(
        "signed release credentials require exact ApplyRun Workspace and Capsule context",
      );
    }
    for (const [token, tokenDeliveries] of signedTokenDeliveries) {
      const verified = await verifyRunCredentialTokenAuthority(token, { secret });
      if (!verified.ok) {
        throw new Error(`Run credential verification failed: ${verified.reason}`);
      }
      const payload = verified.payload;
      if (
        (payload.phase !== "apply" && payload.phase !== "destroy") ||
        payload.workspaceId !== workspaceId ||
        payload.capsuleId !== capsuleId ||
        payload.runId !== applyRunId ||
        payload.sub !== payload.installingPrincipalId
      ) {
        throw new Error(
          "signed Run credential authority mismatches the release activation",
        );
      }
      if (
        !bindings.some(
          (binding) =>
            stringField(binding, "connectionId") === payload.connectionId &&
            stringField(binding, "providerSource") === payload.provider,
        )
      ) {
        throw new Error(
          "signed Run credential authority mismatches the credential manifest",
        );
      }
      authorities.push({
        kind: "takosumi.run-credential-authority@v1",
        tokenType: payload.typ,
        tokenVersion: payload.v,
        signingAuthorityDigest,
        audience: payload.aud,
        subject: payload.sub,
        workspaceId: payload.workspaceId,
        capsuleId: payload.capsuleId,
        runId: payload.runId,
        installingPrincipalId: payload.installingPrincipalId,
        connectionId: payload.connectionId,
        provider: payload.provider,
        phase: payload.phase,
        scopes: [...payload.scopes].sort(),
        deliveries: [...tokenDeliveries].sort(),
      });
    }
  }
  return {
    envNames: Object.keys(rawEnv).sort(),
    files: files.sort((left, right) =>
      canonicalRunnerMutationJson(left).localeCompare(
        canonicalRunnerMutationJson(right),
      ),
    ),
    manifest: value.manifest ?? null,
    authorities: authorities.sort((left, right) =>
      canonicalRunnerMutationJson(left).localeCompare(
        canonicalRunnerMutationJson(right),
      ),
    ),
    opaqueMaterialDigests: (
      await Promise.all(
        deliveries
          .filter((entry) => !isRunCredentialToken(entry.value))
          .map(async (entry) => ({
            delivery: entry.delivery,
            materialDigest: await digestText(
              canonicalRunnerMutationJson({
                kind: "takosumi.runner-release-opaque-credential@v1",
                delivery: entry.delivery,
                material: entry.value,
              }),
            ),
          })),
      )
    ).sort((left, right) => left.delivery.localeCompare(right.delivery)),
  };
}

function releaseCompletedOutcome(
  payload: Record<string, unknown>,
  record: RunnerReleaseDispatchRecord,
): RunnerReleaseCompletedOutcome {
  if (
    stringField(payload, "runId") !== record.releaseRunId ||
    stringField(payload, "action") !== "release"
  ) {
    throw new Error("runner release response identity does not match dispatch");
  }
  const outcome = parseRunnerReleaseCompletedOutcome({
    ...payload,
    commandCount:
      typeof payload.commandCount === "number"
        ? payload.commandCount
        : record.actionIds.length,
  });
  if (!outcome || outcome.commandCount !== record.actionIds.length) {
    throw new Error("runner release response has no terminal outcome");
  }
  if (
    outcome.status !== "failed" ||
    (stringField(payload, "phase") === "release" &&
      outcome.failedCommandId !== undefined &&
      record.actionIds.includes(outcome.failedCommandId))
  ) {
    return outcome;
  }
  // A failed setup/validation/runtime-secret path is still a completed,
  // one-shot release outcome, but it is not evidence that a release command
  // reached a terminal response. Strip command detail and the untrusted id so
  // the normalization boundary keeps the historical runner_rejected fallback.
  return {
    status: outcome.status,
    exitCode: outcome.exitCode,
    commandCount: outcome.commandCount,
  };
}

function sameOrderedStrings(
  left: readonly string[],
  right: readonly string[],
): boolean {
  return (
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

function runnerCompletedReleaseResponse(
  record: RunnerReleaseDispatchRecord,
): Response {
  const outcome = record.outcome;
  if (!outcome) return runnerReleaseIndeterminateResponse();
  return Response.json(
    {
      runId: record.releaseRunId,
      action: "release",
      status: outcome.status,
      exitCode: outcome.exitCode,
      commandCount: outcome.commandCount,
      ...(outcome.failedCommandId
        ? { failedCommandId: outcome.failedCommandId }
        : {}),
      ...(outcome.status === "failed"
        ? {
            phase: "release",
            ...(outcome.failedCommandId
              ? {
                  errorCode: RUNNER_RELEASE_COMMAND_FAILED_CODE,
                  ...(outcome.detail ? { detail: outcome.detail } : {}),
                }
              : {}),
            stderr:
              "release command previously completed with a failed outcome; automatic redispatch is blocked",
          }
        : {}),
    },
    { status: outcome.status === "succeeded" ? 200 : 500 },
  );
}

function runnerReleaseIndeterminateResponse(): Response {
  return Response.json(
    {
      error: "OpenTofu runner release outcome is indeterminate",
      errorCode: RUNNER_MUTATION_INDETERMINATE_CODE,
      status: "failed",
      phase: "release",
      retryable: false,
      outcome: "indeterminate",
      evidence: {
        kind: RUNNER_MUTATION_INDETERMINATE_CODE,
        action: "release",
        redispatchBlocked: true,
      },
      detail:
        "release mutation may have occurred; automatic redispatch is blocked until authoritative repair confirms the outcome",
    },
    {
      status: 409,
      headers: { [RUNNER_MUTATION_INDETERMINATE_HEADER]: "1" },
    },
  );
}

interface RunnerVerifiedCredentialAuthority {
  readonly kind: "takosumi.run-credential-authority@v1";
  readonly tokenType: string;
  readonly tokenVersion: number;
  /** Nested only in the semantic hash; the signer secret is never persisted. */
  readonly signingAuthorityDigest: string;
  readonly audience: string;
  readonly subject: string;
  readonly workspaceId: string;
  readonly capsuleId: string;
  readonly runId: string;
  readonly installingPrincipalId: string;
  readonly connectionId: string;
  readonly provider: string;
  readonly phase: "apply" | "destroy";
  readonly scopes: readonly string[];
  readonly deliveries: readonly string[];
}

async function runnerMutationSemanticDigest(
  runId: string,
  action: RunnerMutationAction,
  requestPayload: unknown,
  env: CloudflareWorkerEnv,
): Promise<string> {
  const applyRunId = parseApplyRunId(requestPayload);
  const renewableClaim = await renewableCredentialRefreshClaim(
    applyRunId ? { kind: "apply", id: applyRunId } : undefined,
    runId,
    action,
    requestPayload,
  );
  const identity = await runnerMutationIdentity(runId, action, requestPayload, {
    // Preserve the pre-existing DO renewable projection policy. No other caller
    // receives this opt-in by default.
    renewableProjection: renewableClaim ? {
      manifestDigest: renewableClaim.manifestDigest,
      descriptors: renewableClaim.descriptors,
    } : undefined,
    allowMalformedRunCredentialAsOpaque: true,
    verifyCredentialToken: async (token) => {
      const secret = runCredentialTokenSecret(env as Record<string, unknown>);
      if (!secret) throw new Error("Run credential verification authority is unavailable");
      const verified = await verifyRunCredentialTokenAuthority(token, { secret });
      if (!verified.ok) throw new Error(`Run credential verification failed: ${verified.reason}`);
      return { payload: verified.payload, signingAuthorityDigest: await digestText(secret) };
    },
  });
  return identity.semanticDigest;
}

function mutationCredentialManifestBindings(
  credentials: Readonly<Record<string, unknown>>,
): readonly Readonly<Record<string, unknown>>[] {
  const manifest = recordField(credentials, "manifest");
  const bindings = manifest?.bindings;
  if (!Array.isArray(bindings)) {
    throw new Error("signed Run credentials require a credential manifest");
  }
  return bindings.map((binding) => {
    if (!isRecord(binding)) {
      throw new Error("credential manifest binding must be an object");
    }
    return binding;
  });
}

function canonicalRunnerMutationJson(value: unknown): string {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean" ||
    typeof value === "number"
  ) {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalRunnerMutationJson).join(",")}]`;
  }
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map(
        (key) =>
          `${JSON.stringify(key)}:${canonicalRunnerMutationJson(value[key])}`,
      )
      .join(",")}}`;
  }
  throw new Error("runner mutation identity must be canonical JSON");
}

function runnerMutationNotDispatchedResponse(
  record: RunnerMutationDispatchRecord,
): Response {
  const evidence = record.notDispatched;
  if (record.phase !== "not_dispatched" || !evidence) {
    return runnerMutationIndeterminateResponse(record.action);
  }
  const sizeLimit = evidence.sizeLimit;
  const payload: RunnerMutationNotDispatchedPayload = {
    error: "OpenTofu runner mutation failed before provider dispatch",
    errorCode: RUNNER_MUTATION_NOT_DISPATCHED_CODE,
    status: "failed",
    phase: record.action,
    retryable: false,
    outcome: "not_dispatched",
    evidence: {
      kind: RUNNER_MUTATION_NOT_DISPATCHED_CODE,
      action: record.action,
      redispatchBlocked: true,
    },
    reason: evidence.reason,
    detail:
      "the runner failed before provider dispatch; the container never received the mutation request and these semantics will not be dispatched",
  };
  return Response.json(
    sizeLimit ? { ...payload, ...sizeLimit } : payload,
    { status: sizeLimit ? 413 : 500 },
  );
}

function runnerMutationIndeterminateResponse(
  action: RunnerMutationAction,
): Response {
  const payload: RunnerMutationIndeterminatePayload = {
    error: "OpenTofu runner mutation outcome is indeterminate",
    errorCode: RUNNER_MUTATION_INDETERMINATE_CODE,
    status: "failed",
    phase: action,
    retryable: false,
    outcome: "indeterminate",
    evidence: {
      kind: RUNNER_MUTATION_INDETERMINATE_CODE,
      action,
      redispatchBlocked: true,
    },
    detail:
      "provider mutation may have occurred; automatic redispatch is blocked until an authoritative reconcile or adopt path confirms the outcome",
  };
  return Response.json(payload, {
    status: 409,
    headers: { [RUNNER_MUTATION_INDETERMINATE_HEADER]: "1" },
  });
}

function runnerProviderExecutionFailed(
  payload: Record<string, unknown>,
): boolean {
  const failure = recordField(payload, "providerExecutionFailure");
  return (
    isRecord(failure) &&
    stringField(failure, "kind") === "provider_execution_failed"
  );
}

function providerFailureErrorCode(
  payload: Record<string, unknown>,
): "apply_failed" | typeof RUNNER_PROVIDER_EXECUTION_FAILED_CODE | undefined {
  const value = stringField(payload, "errorCode");
  return value && RUNNER_PROVIDER_FAILURE_CODES.has(value)
    ? (value as "apply_failed" | typeof RUNNER_PROVIDER_EXECUTION_FAILED_CODE)
    : undefined;
}

/**
 * Rebuilds the runner's provider-installation observation from the persisted
 * immutable receipt for an adopted/replayed mutation. The receipt's attested
 * artifact set is the same data the live container reported; the installation
 * method is honestly "unknown" because only the attested identities survive.
 */
function providerInstallationFromExecutionEvidence(
  evidence: RunExecutionEvidence | undefined,
): Record<string, unknown>[] | undefined {
  const artifacts = evidence?.authority.providerArtifacts;
  if (!artifacts || artifacts.length === 0) return undefined;
  return artifacts.map((artifact) => ({
    provider: artifact.source,
    mirrored: false,
    installationMethod: "unknown",
    attested: artifact.attested,
    installedDigest: artifact.digest,
  }));
}

function failedProviderExecutionPayload(
  payload: Record<string, unknown>,
  action: "apply" | "destroy",
  statePersistence: "persisted" | "unavailable",
  state?: Record<string, unknown>,
): Record<string, unknown> {
  const errorCode =
    providerFailureErrorCode(payload) ?? RUNNER_PROVIDER_EXECUTION_FAILED_CODE;
  const detail = normalizedRunnerExecutionFailureDetail(payload, errorCode);
  const phaseTimings = runnerPhaseTimingsFromPayload(payload);
  return {
    status: "failed",
    phase: action,
    errorCode,
    providerExecutionFailure: {
      kind: "provider_execution_failed",
      statePersistence,
    },
    ...(payload.runDeadlineExceeded === true
      ? { runDeadlineExceeded: true }
      : {}),
    ...(detail ? { detail } : {}),
    ...(state ? { state } : {}),
    ...(phaseTimings ? { phaseTimings } : {}),
    // Mirror the container's attested provider installation. A persisted
    // failure is still a terminal mutation: the controller cross-checks the
    // reviewed provider set against this observation before committing the
    // failed StateVersion, so dropping it turns a real provider error into a
    // misleading execution-evidence failure.
    ...(Array.isArray(payload.providerInstallation)
      ? { providerInstallation: payload.providerInstallation }
      : {}),
  };
}

function runnerPhaseTimingsFromPayload(
  payload: Record<string, unknown>,
):
  | Array<{
      phase: string;
      startedAt: string;
      finishedAt: string;
      durationMs: number;
    }>
  | undefined {
  const value = payload.phaseTimings;
  if (!Array.isArray(value)) return undefined;
  const timings = value.flatMap((entry) => {
    if (!isRecord(entry)) return [];
    const phase = stringField(entry, "phase");
    const startedAt = stringField(entry, "startedAt");
    const finishedAt = stringField(entry, "finishedAt");
    const durationMs = entry.durationMs;
    if (!phase || !RUNNER_PHASE_TIMING_PHASES.has(phase)) return [];
    if (!startedAt || !isCanonicalIsoTimestamp(startedAt)) return [];
    if (!finishedAt || !isCanonicalIsoTimestamp(finishedAt)) return [];
    if (
      typeof durationMs !== "number" ||
      !Number.isFinite(durationMs) ||
      durationMs < 0
    ) {
      return [];
    }
    return [{ phase, startedAt, finishedAt, durationMs }];
  });
  return timings.length > 0 ? timings : undefined;
}

function isCanonicalIsoTimestamp(value: string): boolean {
  const timestamp = Date.parse(value);
  return (
    Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
  );
}

async function readJsonObject(
  response: Response,
  maxBytes: number,
): Promise<Record<string, unknown>> {
  const text = new TextDecoder().decode(
    await readBoundedResponseBytes(response, "runner_response", maxBytes),
  );
  const value = text.length > 0 ? (JSON.parse(text) as unknown) : {};
  if (isRecord(value)) return value;
  throw new Error("OpenTofu runner response must be a JSON object");
}

async function normalizeRunnerFailureResponse(
  response: Response,
  phase: string | undefined,
  maxBytes: number,
  releaseActionIds?: readonly string[],
): Promise<Response> {
  let payload: Record<string, unknown> = {};
  try {
    payload = await readJsonObject(response.clone(), maxBytes);
  } catch {
    // The failure envelope below is intentionally finite even when the
    // provider returned malformed or non-JSON text.
  }
  const errorCode = finiteRunnerFailureCode(payload, phase, releaseActionIds);
  if (errorCode === RUNNER_MUTATION_INDETERMINATE_CODE) {
    return runnerMutationIndeterminateResponse(
      phase === "apply" || phase === "destroy" ? phase : "apply",
    );
  }
  const detail = normalizedRunnerExecutionFailureDetail(payload, errorCode);
  const terminalReleaseFailure =
    errorCode === RUNNER_RELEASE_COMMAND_FAILED_CODE;
  return jsonResponse(
    {
      status: "failed",
      errorCode,
      phase: runnerFailurePhase(phase),
      ...(terminalReleaseFailure &&
      typeof payload.exitCode === "number" &&
      Number.isSafeInteger(payload.exitCode)
        ? { exitCode: payload.exitCode }
        : {}),
      ...(terminalReleaseFailure && stringField(payload, "failedCommandId")
        ? { failedCommandId: stringField(payload, "failedCommandId")! }
        : {}),
      ...(detail ? { detail } : {}),
      ...(payload.runDeadlineExceeded === true
        ? { runDeadlineExceeded: true }
        : {}),
      ...(errorCode === "runner_artifact_relay_ambiguous"
        ? { retryable: true }
        : {}),
    },
    response.status,
  );
}

function normalizedRunnerExecutionFailureDetail(
  payload: Record<string, unknown>,
  errorCode: ReturnType<typeof finiteRunnerFailureCode>,
): string | undefined {
  if (errorCode === RUNNER_RELEASE_COMMAND_FAILED_CODE) {
    return normalizedReleaseCommandFailureDetail(payload);
  }
  if (
    !RUNNER_PLAN_EXECUTION_FAILURE_CODES.has(errorCode) &&
    !RUNNER_PROVIDER_FAILURE_CODES.has(errorCode)
  ) {
    return undefined;
  }
  const detail = [
    stringField(payload, "stderr"),
    stringField(payload, "stdout"),
  ]
    .filter((value): value is string => Boolean(value))
    .join("\n")
    .trim();
  if (!detail) return undefined;
  const boundedSource = RUNNER_PROVIDER_FAILURE_CODES.has(errorCode)
    ? detail
        .split(/\r?\n/u)
        .filter((line) => !UNSAFE_PROVIDER_FAILURE_DETAIL_LINE.test(line))
        .join("\n")
        .trim()
    : detail;
  if (!boundedSource) return undefined;
  const redacted = redactString(boundedSource, {
    redactedValue: "[redacted]",
  });
  return boundedRunnerFailureDetail(
    redacted,
    MAX_NORMALIZED_RUNNER_FAILURE_DETAIL_CHARS,
  );
}

function normalizedReleaseCommandFailureDetail(
  payload: Record<string, unknown>,
): string | undefined {
  const detail = [
    stringField(payload, "detail"),
    stringField(payload, "stderr"),
    stringField(payload, "stdout"),
  ]
    .filter((value): value is string => Boolean(value))
    .join("\n")
    .trim();
  if (!detail) return undefined;
  return boundedRunnerFailureDetail(
    redactString(detail, { redactedValue: "[redacted]" }),
    MAX_NORMALIZED_RUNNER_FAILURE_DETAIL_CHARS,
  );
}

function boundedRunnerFailureDetail(text: string, maxLength: number): string {
  if (text.length <= maxLength) return text;
  const omission = "\n... diagnostics omitted ...\n";
  if (maxLength <= omission.length) return text.slice(0, maxLength);
  const retainedLength = maxLength - omission.length;
  const headLength = Math.ceil(retainedLength / 2);
  const tailLength = retainedLength - headLength;
  return `${text.slice(0, headLength)}${omission}${text.slice(-tailLength)}`;
}

function finiteRunnerFailureCode(
  payload: Record<string, unknown>,
  phase?: string,
  releaseActionIds?: readonly string[],
):
  | typeof RUNNER_REJECTED_CODE
  | typeof RUNNER_MUTATION_INDETERMINATE_CODE
  | typeof RUNNER_RELEASE_COMMAND_FAILED_CODE
  | typeof RUNNER_PROVIDER_EXECUTION_FAILED_CODE
  | typeof RUNNER_SOURCE_REF_NOT_FOUND_CODE
  | "apply_failed"
  | "runner_artifact_relay_ambiguous"
  | "runner_artifact_relay_failed"
  | "artifact_size_limit_exceeded"
  | "provider_source_invalid"
  | "provider_package_unavailable"
  | "provider_platform_binary_unavailable"
  | "provider_protocol_mismatch"
  | "provider_policy_denied"
  | "runner_capability_missing"
  | "provider_checksum_mismatch"
  | "opentofu_init_failed"
  | "source_build_failed"
  | "opentofu_resource_precondition_failed"
  | "required_output_not_declared"
  | "opentofu_plan_failed" {
  if (isTerminalReleaseCommandFailure(payload, phase, releaseActionIds)) {
    return RUNNER_RELEASE_COMMAND_FAILED_CODE;
  }
  const value = stringField(payload, "errorCode");
  // Keep this code outside the detail allowlist and the mutation failure
  // classification. Module preconditions can include arbitrary messages.
  if (phase === "plan" && value === "opentofu_resource_precondition_failed") {
    return value;
  }
  if (phase === "plan" && value === "required_output_not_declared") {
    return value;
  }
  if (
    phase === "source_sync" &&
    value === RUNNER_SOURCE_REF_NOT_FOUND_CODE
  ) {
    return value;
  }
  const providerFailure = recordField(payload, "providerExecutionFailure");
  if (
    isRecord(providerFailure) &&
    stringField(providerFailure, "kind") === "provider_execution_failed"
  ) {
    return value && RUNNER_PROVIDER_FAILURE_CODES.has(value)
      ? (value as "apply_failed" | typeof RUNNER_PROVIDER_EXECUTION_FAILED_CODE)
      : RUNNER_PROVIDER_EXECUTION_FAILED_CODE;
  }
  switch (value) {
    case RUNNER_PROVIDER_EXECUTION_FAILED_CODE:
    case "apply_failed":
    case RUNNER_MUTATION_INDETERMINATE_CODE:
    case "runner_artifact_relay_ambiguous":
    case "runner_artifact_relay_failed":
    case "artifact_size_limit_exceeded":
      return value;
    default:
      return value && RUNNER_PLAN_EXECUTION_FAILURE_CODES.has(value)
        ? (value as
            | "provider_source_invalid"
            | "provider_package_unavailable"
            | "provider_platform_binary_unavailable"
            | "provider_protocol_mismatch"
            | "provider_policy_denied"
            | "runner_capability_missing"
            | "provider_checksum_mismatch"
            | "opentofu_init_failed"
            | "source_build_failed"
            | "opentofu_plan_failed")
        : RUNNER_REJECTED_CODE;
  }
}

function isTerminalReleaseCommandFailure(
  payload: Record<string, unknown>,
  phase: string | undefined,
  releaseActionIds?: readonly string[],
): boolean {
  const failedCommandId = stringField(payload, "failedCommandId");
  return (
    phase === "release" &&
    stringField(payload, "phase") === "release" &&
    stringField(payload, "status") === "failed" &&
    typeof payload.exitCode === "number" &&
    Number.isSafeInteger(payload.exitCode) &&
    payload.exitCode !== 0 &&
    failedCommandId !== undefined &&
    releaseActionIds !== undefined &&
    releaseActionIds.includes(failedCommandId)
  );
}

function runnerFailurePhase(phase: string | undefined): RunnerFailurePhase {
  switch (phase) {
    case "compatibility_check_mirror_only":
      return "compatibility_check";
    case "plan":
    case "apply":
    case "destroy":
    case "restore":
    case "source_sync":
    case "backup":
    case "release":
    case "stable_semver_tag":
    case "compatibility_check":
      return phase;
    default:
      return "plan";
  }
}

async function readRunnerFailureDetail(
  response: Response,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<string | undefined> {
  if (signal?.aborted) {
    try {
      void response.body?.cancel().catch(() => undefined);
    } catch {
      // Best-effort cancellation must not delay propagation of the abort.
    }
    signal.throwIfAborted();
  }
  const text = new TextDecoder().decode(
    await readBoundedResponseBytes(
      response,
      "failure_detail",
      maxBytes,
      signal,
    ),
  );
  if (text.length === 0) return undefined;
  const redactedText = redactString(text, { redactedValue: "[redacted]" });
  try {
    const value = JSON.parse(text) as unknown;
    if (isRecord(value)) {
      const detail =
        stringField(value, "detail") ?? stringField(value, "error");
      if (detail) return redactString(detail, { redactedValue: "[redacted]" });
    }
  } catch {
    // Fall back to the redacted raw body below.
  }
  const trimmed = redactedText.trim();
  return trimmed.length > 0 ? trimmed.slice(0, 500) : undefined;
}

function jsonResponse(payload: unknown, status: number): Response {
  return Response.json(payload, { status });
}

function runnerKeepaliveSeconds(env: CloudflareWorkerEnv): number {
  const raw = optionalStringEnv(env.TAKOSUMI_RUNNER_KEEPALIVE_SECONDS);
  if (!raw) return DEFAULT_RUNNER_KEEPALIVE_SECONDS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0) {
    return DEFAULT_RUNNER_KEEPALIVE_SECONDS;
  }
  return Math.min(Math.floor(parsed), MAX_RUNNER_KEEPALIVE_SECONDS);
}

function runnerActivityGraceSeconds(keepaliveSeconds: number): number {
  if (keepaliveSeconds > 0) {
    return Math.max(RUNNER_MIN_ACTIVITY_GRACE_SECONDS, keepaliveSeconds);
  }
  return RUNNER_MIN_ACTIVITY_GRACE_SECONDS;
}

function optionalEnvVars(
  input: Record<string, unknown>,
): Record<string, string> {
  const output: Record<string, string> = {};
  for (const [name, value] of Object.entries(input)) {
    const stringValue = optionalStringEnv(value);
    if (stringValue) output[name] = stringValue;
  }
  return output;
}

function optionalStringEnv(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function withRunnerStartupHeader(
  response: Response,
  seconds: number | undefined,
): Response {
  if (seconds === undefined) return response;
  const headers = new Headers(response.headers);
  headers.set(RUNNER_STARTUP_SECONDS_HEADER, String(seconds));
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function monotonicNow(): number {
  return typeof performance !== "undefined" ? performance.now() : Date.now();
}

function elapsedMilliseconds(startedAt: number): number {
  const elapsed = monotonicNow() - startedAt;
  return Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
}

function runnerRequestHeaders(request: Request): Headers {
  const headers = new Headers();
  for (const [name, value] of request.headers) {
    if (RUNNER_REQUEST_HEADER_ALLOWLIST.has(name.toLowerCase())) {
      headers.set(name, value);
    }
  }
  return headers;
}

function recordField(
  value: unknown,
  key: string,
): Record<string, unknown> | undefined {
  if (!isRecord(value)) return undefined;
  const field = value[key];
  return isRecord(field) ? field : undefined;
}

function stringField(
  value: Record<string, unknown>,
  key: string,
): string | undefined {
  const field = value[key];
  return typeof field === "string" && field.length > 0 ? field : undefined;
}

function requiredStringField(
  value: Record<string, unknown>,
  key: string,
): string {
  const field = stringField(value, key);
  if (!field) throw new Error(`${key} is required`);
  return field;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function digestBytes(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", toArrayBuffer(bytes));
  return `sha256:${Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;
}

// Copy a (possibly `SharedArrayBuffer`-backed) view into a fresh `ArrayBuffer`
// so it satisfies the DOM `BufferSource` / `BodyInit` typings under TS 5.7+
// typed-array generics. Mirrors `worker/src/state_crypto.ts#toArrayBuffer`.
function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  return bytes.buffer.slice(
    bytes.byteOffset,
    bytes.byteOffset + bytes.byteLength,
  ) as ArrayBuffer;
}

async function digestText(text: string): Promise<string> {
  return await digestBytes(new TextEncoder().encode(text));
}
