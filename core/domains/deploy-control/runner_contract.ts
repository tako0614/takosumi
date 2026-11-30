/**
 * In-process contract between Core orchestration and the host-composed
 * OpenTofu runner adapter. Job and result types here are internal to Core and
 * its adapters.
 */
import type {
  JsonValue,
  PlanScopeSelector,
  ProviderConfigurationsEnvelope,
} from "takosumi-contract";
import type {
  ApplyRun,
  DispatchGeneratedRoot,
  DispatchPriorState,
  DispatchRuntimeInputs,
  DispatchSourceArchive,
  DispatchStateAdoption,
  DispatchStateScope,
  InstallConfig,
  OpenTofuOutputEnvelope,
  OpenTofuPlanArtifact,
  PlanResourceChange,
  PlanRun,
  PlanRunSummary,
  RunnerProfile,
  RunnerStateLockEvidence,
  RunDiagnostic,
  RunExecutionAuthority,
  RunExecutionCommit,
  RunExecutionEvidence,
} from "@takosumi/internal/deploy-control-api";
import type { ServiceDataBackupPointer } from "takosumi-contract/backups";
import type { Capsule } from "takosumi-contract/capsules";
import type { RunServiceDataRestoreResult } from "takosumi-contract/runs";
import type {
  RepositoryInstallMetadataSnapshot,
  RepositoryManifestSnapshot,
  RepositoryModulesSnapshot,
  SourceSnapshot,
  SourceSyncPhaseTiming,
} from "takosumi-contract/sources";
import type { PrivateRunFileRefreshUpdate } from "../../shared/private_run_file_refresh.ts";
import type { ProviderInstallationEvidence } from "./audit_events.ts";
import type { RunCredentials } from "./run_credential_broker.ts";
import type { RunnerRuntimeSecretFilesDispatch } from "./runtime_secret_file_materializer.ts";
import type { ReleaseActivationCommand } from "./run-engine/release_activation.ts";

/**
 * Optional generated-root dispatch fields threaded onto a run job. Plain Git
 * modules execute as root by default; a child wrapper is used only for
 * explicit HCL wiring such as provider aliases/configuration.
 * OpenTofu Outputs remain ordinary return values. Optional lifecycle actions
 * come only from the service-side InstallConfig and are pinned in this dispatch
 * alongside the root reviewed by the Plan.
 */
export interface RunModuleDispatch {
  readonly generatedRoot?: DispatchGeneratedRoot;
  /** Internal pre-v1 source-less destroy module; never current Run input. */
  readonly operatorModule?: {
    readonly files: readonly OpenTofuCapsuleSourceFile[];
  };
  /** Runner-only proof that Core selected the inventory-backed destroy drain. */
  readonly legacySourcelessDestroyRecovery?: true;
  /**
   * Capsule-local, non-secret Output capture selected for the owning Capsule's
   * Interface resolution. This is deliberately broader than the public
   * projection for generic Capsules.
   */
  readonly workspaceOutputAllowlist?: InstallConfig["outputAllowlist"];
  /** Explicit InstallConfig projection used by UI/public Output reads. */
  readonly outputAllowlist?: InstallConfig["outputAllowlist"];
  readonly sourceBuild?: InstallConfig["sourceBuild"];
  readonly lifecycleActions?: InstallConfig["lifecycleActions"];
  /** Historical one-shot state adoption; no current route creates it. */
  readonly stateAdoption?: DispatchStateAdoption;
  /** Canonical execution descriptor, retained in internal run inputs. */
  readonly priorState?: DispatchPriorState;
  /**
   * Value-free run-scoped sensitive input wiring pinned by the Plan. Apply
   * re-derives the nonce and fails closed if it no longer matches this
   * descriptor, so a rotated material generation forces a re-plan instead of
   * applying a reviewed root against a different value set.
   */
  readonly runtimeInputs?: readonly DispatchRuntimeInputs[];
  /** Value-free declared slots pinned by the reviewed Plan. */
  readonly privateRunFileSlots?: InstallConfig["privateRunFiles"];
}

/** Runner-only delivery; the signed grant never enters persisted Run inputs. */
export interface PrivateRunFileDispatch {
  readonly slot: string;
  readonly endpoint: string;
  readonly grant: string;
}

/**
 * Subject-scoped execution fields threaded onto a Run job. Capsule subjects
 * carry an encrypted `stateScope`; a Git-backed Capsule may also
 * carry its resolved `sourceArchive`. These map 1:1 onto the runner request.
 * Raw internal runs without a durable subject omit them.
 */
export interface RunExecutionDispatch {
  readonly stateScope?: DispatchStateScope;
  /**
   * Host-allocated opaque reference where the runner persists the sealed raw
   * output envelope for this apply. Core never derives a storage layout from
   * the run or subject identifiers.
   */
  readonly rawOutputRef?: string;
  readonly stateAdoption?: DispatchStateAdoption;
  readonly sourceArchive?: DispatchSourceArchive;
}

/**
 * Cooperative cancellation for one externally dispatched Run operation.
 *
 * The control plane aborts this signal as soon as either the durable Run fence
 * or the held Capsule lease can no longer be renewed. Adapters must thread it
 * into their transport/process boundary so a fenced-out executor cannot keep
 * performing provider or lifecycle side effects.
 */
export interface RunExecutionControl {
  readonly signal?: AbortSignal;
  /** Private in-process propagation of the lease already held by Core. Hosts
   * may bind private executor effects to this exact claim. Never a public Run
   * field, a new claim, or a credential delivered to the untrusted Container. */
  readonly runLease?: { readonly runId: string; readonly leaseToken: string };
  /**
   * Absolute epoch-millisecond instant by which the host invocation that is
   * waiting for this operation needs the adapter's reply, when that host has a
   * hard wall-time limit. Core never interprets it; it only forwards what the
   * dispatcher supplied. An adapter that honours it must make its executor
   * stop on its own definite timeout path (persisting what it can) before this
   * instant, instead of being cut off together with the host. Absent means
   * the host invocation is unbounded.
   */
  readonly deadlineAt?: number;
}

export interface OpenTofuPlanJob
  extends RunModuleDispatch, RunExecutionDispatch {
  readonly planRun: PlanRun;
  readonly runnerProfile: RunnerProfile;
  readonly variables: Readonly<Record<string, JsonValue>>;
  readonly providerInstallationPolicy?: {
    readonly requireMirror: boolean;
  };
  /** Policy-derived, selector-only non-secret scope projection request. */
  readonly scopeSelectors?: readonly PlanScopeSelector[];
  /** Public projection sources that must be declared by the actual direct root. */
  readonly requiredOutputNames?: readonly string[];
  readonly credentials?: RunCredentials;
  readonly privateRunFiles?: readonly PrivateRunFileDispatch[];
}

export interface OpenTofuApplyJob
  extends RunModuleDispatch, RunExecutionDispatch {
  readonly applyRun: ApplyRun;
  readonly planRun: PlanRun;
  readonly planArtifact: OpenTofuPlanArtifact;
  readonly runnerProfile: RunnerProfile;
  /** Immutable controller/runner/executor authority supplied by composition. */
  readonly executionEvidenceAuthority?: Pick<
    RunExecutionAuthority,
    "controllerArtifact" | "runnerArtifact" | "executorArtifact"
  >;
  /** Core-allocated immutable state/output coordinate for the runner receipt. */
  readonly executionEvidenceCommit?: RunExecutionCommit;
  readonly providerInstallationPolicy?: {
    readonly requireMirror: boolean;
  };
  readonly credentials?: RunCredentials;
  readonly privateRunFiles?: readonly PrivateRunFileDispatch[];
}

export interface OpenTofuDestroyJob
  extends RunModuleDispatch, RunExecutionDispatch {
  readonly applyRun: ApplyRun;
  readonly planRun: PlanRun;
  readonly planArtifact: OpenTofuPlanArtifact;
  /** Present only for Capsule subjects; Resource runs have no backing Capsule. */
  readonly capsule?: Capsule;
  readonly runnerProfile: RunnerProfile;
  /** Immutable controller/runner/executor authority supplied by composition. */
  readonly executionEvidenceAuthority?: Pick<
    RunExecutionAuthority,
    "controllerArtifact" | "runnerArtifact" | "executorArtifact"
  >;
  /** Core-allocated immutable state/destroy coordinate for the runner receipt. */
  readonly executionEvidenceCommit?: RunExecutionCommit;
  readonly providerInstallationPolicy?: {
    readonly requireMirror: boolean;
  };
  readonly credentials?: RunCredentials;
  readonly privateRunFiles?: readonly PrivateRunFileDispatch[];
}

export interface OpenTofuPlanResult {
  readonly planDigest: string;
  readonly planArtifact: OpenTofuPlanArtifact;
  readonly requiredProviders?: readonly string[];
  readonly sourceCommit?: string;
  readonly providerLockDigest?: string;
  /** Private immutable lockfile artifact; never exposed by public projections. */
  readonly providerLockArtifact?: OpenTofuPlanArtifact | null;
  readonly providerInstallation?: readonly ProviderInstallationEvidence[];
  readonly summary?: PlanRunSummary;
  readonly diagnostics?: readonly RunDiagnostic[];
  /**
   * Resource-change projection from `tofu show -json tfplan`, used by DB-owned
   * resource/scope/action/quota policy.
   */
  readonly planResourceChanges?: readonly PlanResourceChange[];
  /** Fully-known, non-sensitive values selected by the explicit output allowlist. */
  readonly plannedOutputs?: OpenTofuOutputEnvelope;
}

export interface OpenTofuApplyResult {
  readonly outputs?: OpenTofuOutputEnvelope;
  readonly stateLock?: RunnerStateLockEvidence;
  readonly diagnostics?: readonly RunDiagnostic[];
  readonly providerInstallation?: readonly ProviderInstallationEvidence[];
  /**
   * The provider command was dispatched and returned a terminal failure. This
   * is a durable result rather than a transport exception: `persisted` means
   * the adapter retained the post-failure state at the job's exact stateRef;
   * `unavailable` means no readable state existed and Core must not invent one.
   */
  readonly providerExecutionFailure?: OpenTofuProviderExecutionFailure;
  /**
   * Plaintext digest of the persisted OpenTofu state, echoed by the runner
   * storage adapter after durable persistence.
   */
  readonly stateDigest?: string;
  /**
   * Opaque reference of the encrypted raw `tofu output -json` envelope,
   * echoed by the runner storage adapter after durable persistence. The field
   * stays optional at the transport boundary so Core can classify malformed
   * adapters, but every successful apply must return the exact ref allocated in
   * its job or the run fails before ledger pointers are published.
   */
  readonly rawOutputRef?: string;
  /** Runner-persisted, value-free mutation receipt; replay is byte-identical. */
  readonly executionEvidence?: RunExecutionEvidence;
}

export interface OpenTofuProviderExecutionFailure {
  readonly kind: "provider_execution_failed";
  readonly statePersistence: "persisted" | "unavailable";
  readonly errorCode?: string;
}

export interface ReleaseCommandRunJob {
  readonly runId: string;
  readonly commands: readonly ReleaseActivationCommand[];
  /** Optional InstallConfig source preparation, executed before credentials. */
  readonly sourceBuild?: InstallConfig["sourceBuild"];
  readonly sourceSnapshot: SourceSnapshot;
  readonly nonSensitiveOutputs: Readonly<Record<string, JsonValue>>;
  readonly providerConfigurations: ProviderConfigurationsEnvelope;
  readonly credentials?: RunCredentials;
  /** Runner-only plaintext dispatch opened immediately before release. */
  readonly runtimeSecrets?: RunnerRuntimeSecretFilesDispatch;
  readonly applyRunId: string;
  /**
   * Exposed to release commands as `TAKOSUMI_WORKSPACE_ID` and
   * `TAKOSUMI_RELEASE_CONTEXT_JSON.workspaceId`. Holds the Capsule's frozen
   * `scopeRef` (`capsuleScopeRef`), never the live Workspace id: apps may key
   * durable data on it.
   */
  readonly workspaceId?: string;
  readonly capsuleId: string;
  readonly stateVersionId: string;
}

export interface ReleaseCommandRunResult {
  readonly status: "succeeded";
  readonly runId: string;
  readonly commandCount: number;
  readonly stdout?: string;
}

export interface OpenTofuDestroyResult {
  readonly diagnostics?: readonly RunDiagnostic[];
  readonly providerInstallation?: readonly ProviderInstallationEvidence[];
  /**
   * The provider command was dispatched and returned a terminal failure. A
   * persisted post-failure state is safe to advance in the ledger, but the
   * Capsule remains in error until a fresh reviewed destroy succeeds.
   */
  readonly providerExecutionFailure?: OpenTofuProviderExecutionFailure;
  /** Digest of the persisted post-destroy state, echoed by the runner. */
  readonly stateDigest?: string;
  /** Runner-persisted, value-free mutation receipt; replay is byte-identical. */
  readonly executionEvidence?: RunExecutionEvidence;
}

export interface OpenTofuRestoreJob {
  readonly runId: string;
  readonly stateScope: DispatchStateScope;
  /**
   * Exact immutable source StateVersion selected by Core.  The runner must
   * verify every identity field against the artifact it reads; a ref/digest
   * pair alone is not sufficient provenance because an artifact can be
   * replaced or copied across Capsule scopes.
   */
  readonly sourceState: OpenTofuRestoreSourceState;
}

/** Closed source proof carried by Restore (and service-data Restore) jobs. */
export interface OpenTofuRestoreSourceState {
  readonly stateVersionId: string;
  readonly workspaceId: string;
  readonly capsuleId: string;
  readonly environment: string;
  readonly generation: number;
  readonly stateRef: string;
  readonly digest: string;
  readonly createdByRunId: string;
}

/** Read-only Core authority for re-reading the exact Restore source. */
export interface OpenTofuRestoreSourceAuthority {
  readonly readExact: () => Promise<OpenTofuRestoreSourceState | undefined>;
}

/**
 * Restore-only execution control. The source authority is required at this
 * seam and remains outside the serializable Restore job.
 */
export interface OpenTofuRestoreExecutionControl extends RunExecutionControl {
  readonly sourceAuthority: OpenTofuRestoreSourceAuthority;
}

export interface OpenTofuServiceDataRestoreJob {
  readonly runId: string;
  readonly stateScope: DispatchStateScope;
  readonly sourceState: OpenTofuRestoreSourceState;
  readonly serviceData: ServiceDataBackupPointer;
}

/**
 * Durable acknowledgement emitted by a Restore runner.
 *
 * `stateRef` is the immutable operation-specific artifact that was written by
 * the runner. `logicalTargetStateRef` is the host-allocated StateVersion
 * coordinate and is kept separate so the control ledger can remain the sole
 * current-pointer authority. The nested authority record is deliberately
 * carried as one unit: callers must not accept an ETag (or fence) without the
 * corresponding version and operation identity.
 */
export interface OpenTofuRestoreAuthority {
  readonly kind: "takosumi.runner-restore-ack@v1";
  /** Monotonic committed acknowledgement version for the Restore scope. */
  readonly version: number;
  /** Monotonic claimant fence for the Restore scope. */
  readonly fence: number;
  readonly operationId: string;
  /** ETag of the immutable operation artifact, not a mutable pointer. */
  readonly stateEtag: string;
}

export interface OpenTofuRestoreResult {
  readonly state: {
    readonly generation: number;
    /** Immutable operation-specific state artifact reference. */
    readonly stateRef: string;
    /** Exact host-allocated logical StateVersion reference. */
    readonly logicalTargetStateRef: string;
    readonly digest: string;
    readonly runId: string;
    readonly ciphertextLength: number;
    readonly restoreAuthority: OpenTofuRestoreAuthority;
  };
  readonly diagnostics?: readonly RunDiagnostic[];
}

export interface OpenTofuRunner {
  /**
   * Whether the configured Runner image advertises that it accepts Source
   * archive keys under an app's `apps/` root (TASK-0118 P9.1-f). False when it
   * does not or cannot be asked; never throws.
   */
  acceptsAppSourceArchiveRoots?(): Promise<boolean>;
  /** A slot-bearing Run must prove file-backed rotation before it is claimed. */
  assertPrivateRunFileRefreshCapability?(input: {
    readonly owner: { readonly kind: "plan" | "apply"; readonly id: string };
    readonly runnerRunId: string;
  }): Promise<void>;
  /** Ordered, value-free-ACK delivery of a replacement descriptor set. */
  refreshPrivateRunFiles?(
    update: PrivateRunFileRefreshUpdate,
    control?: RunExecutionControl,
  ): Promise<void>;
  /** Confirms the pinned image supports rotation before a mutation is sent. */
  assertCredentialRefreshCapability?(input: {
    readonly owner: { readonly kind: "plan" | "apply"; readonly id: string };
    readonly runnerRunId: string;
  }): Promise<void>;
  plan(
    job: OpenTofuPlanJob,
    control?: RunExecutionControl,
  ): Promise<OpenTofuPlanResult>;
  apply(
    job: OpenTofuApplyJob,
    control?: RunExecutionControl,
  ): Promise<OpenTofuApplyResult>;
  /** Optional capability; a renewable Run must fail before dispatch without it. */
  refreshCredentials?(
    update: {
      readonly owner: { readonly kind: "plan" | "apply"; readonly id: string };
      readonly runnerRunId: string;
      readonly manifestDigest: string;
      readonly sequence: number;
      readonly credentials: readonly {
        readonly providerSource: string;
        readonly connectionId: string;
        readonly sourceEnvName: string;
        readonly fileEnvName: string;
        readonly expiresAt: string;
        readonly value: string;
      }[];
    },
    control?: RunExecutionControl,
  ): Promise<void>;
  destroy?(
    job: OpenTofuDestroyJob,
    control?: RunExecutionControl,
  ): Promise<OpenTofuDestroyResult>;
  release?(
    job: ReleaseCommandRunJob,
    control?: RunExecutionControl,
  ): Promise<ReleaseCommandRunResult>;
  restore?(
    job: OpenTofuRestoreJob,
    control: OpenTofuRestoreExecutionControl,
  ): Promise<OpenTofuRestoreResult>;
  restoreServiceData?(
    job: OpenTofuServiceDataRestoreJob,
    control: OpenTofuRestoreExecutionControl,
  ): Promise<RunServiceDataRestoreResult>;
  /**
   * Resolves a Source to an immutable archive snapshot (Core Specification §6).
   * The runner runs `git ls-remote` + a shallow fetch in the untrusted container
   * and publishes the archive bytes through the host storage adapter at
   * {@link OpenTofuSourceSyncJob.archiveRef}; it returns only the resolved
   * commit and archive metadata. A composed runner that does not implement this
   * capability must fail the SourceSync Run explicitly; it must never leave the
   * ledger queued indefinitely.
   */
  sourceSync?(job: OpenTofuSourceSyncJob, control?: RunExecutionControl): Promise<OpenTofuSourceSyncResult>;
  /** Remove only this SourceSync Run's unused host-allocated archive after canonical settlement. */
  cleanupUnusedSourceArchive?(input: {
    readonly runId: string;
    readonly workspaceId: string;
    readonly sourceId: string;
    /** The persisted Source's owner Capsule; its `apps/` prefix is in custody too. */
    readonly ownerCapsuleId?: string;
    readonly archiveRef: string;
    readonly canonicalSnapshotId: string;
  }): Promise<void>;
  /** Delete an app-owned Source's retained archives before its ledger rows retire. */
  deleteRetiredSourceArchives?(input: {
    readonly workspaceId: string;
    readonly sourceId: string;
    /** The persisted Source's owner Capsule; its `apps/` prefix is in custody too. */
    readonly ownerCapsuleId?: string;
    readonly archiveRefs: readonly string[];
  }): Promise<void>;
  /**
   * Expands an immutable SourceSnapshot archive in the Runner Container and
   * returns the OpenTofu source files needed by the Capsule Compatibility
   * analyzer. This keeps archive extraction and path validation on the same
   * untrusted execution boundary used for plan/apply.
   */
  readCapsuleSourceFiles?(
    job: OpenTofuCapsuleSourceFilesJob,
  ): Promise<readonly OpenTofuCapsuleSourceFile[]>;
  /** Resolves only the highest stable SemVer tag + immutable commit. */
  resolveStableSourceTag?(
    job: OpenTofuStableSourceTagResolutionJob,
  ): Promise<OpenTofuStableSourceTagResolutionResult>;
}

/**
 * Host-composed executor adapters keyed by the exact open token declared on a
 * RunnerProfile. Registry membership is execution authority; labels and
 * provider names are not.
 */
export type OpenTofuRunnerExecutorRegistry = ReadonlyMap<
  string,
  OpenTofuRunner
>;

export interface OpenTofuCapsuleSourceFile {
  readonly path: string;
  readonly text: string;
}

export interface OpenTofuCapsuleSourceFilesJob {
  readonly runId: string;
  readonly sourceSnapshot: SourceSnapshot;
  readonly modulePath?: string;
  readonly requireProviderMirror?: true;
}

export interface OpenTofuStableSourceTagResolutionJob {
  readonly runId: string;
  readonly url: string;
}

export interface OpenTofuStableSourceTagResolutionResult {
  readonly tag: string;
  readonly commit: string;
}

/**
 * Source-sync dispatch job. `credentials` carries the source-phase mint result
 * (git env + files); absent for a public repo. Never logged; threaded onto the
 * runner dispatch only.
 */
export interface OpenTofuSourceSyncJob {
  readonly runId: string;
  readonly workspaceId: string;
  readonly sourceId: string;
  readonly source: {
    readonly url: string;
    readonly ref: string;
    readonly path: string;
  };
  readonly archiveRef: string;
  /**
   * Previous immutable SourceSnapshot for the same Source/ref/path. The runner
   * still clones the exact commit and recomputes repository observations; when
   * the commit matches, only these immutable archive bytes may be reused.
   */
  readonly reuseSnapshot?: {
    readonly id: string;
    readonly resolvedCommit: string;
   readonly archiveRef: string;
   readonly archiveDigest: string;
   readonly archiveSizeBytes: number;
  };
  readonly credentials?: {
    readonly env: Readonly<Record<string, string>>;
    readonly files?: readonly {
      readonly path: string;
      readonly mode: number;
      readonly content: string;
    }[];
  };
}

export interface OpenTofuSourceSyncResult {
  readonly resolvedCommit: string;
  /**
   * Full name of the Git ref the runner resolved (`refs/heads/main` for
   * `HEAD` through its symref, `refs/pull/1/head` when a bare name matched a
   * pull request ref). Absent for raw commits and runners that predate it.
   */
  readonly resolvedRef?: string;
  readonly archiveDigest: string;
  readonly archiveSizeBytes: number;
  /** Repository-root presentation metadata captured from the same Git commit. */
  readonly repositoryInstallMetadata?: RepositoryInstallMetadataSnapshot;
  /** Optional repository manifest captured from the same immutable Git commit. */
  readonly repositoryManifest?: RepositoryManifestSnapshot;
  /** Bounded OpenTofu module index captured from the same immutable Git commit. */
  readonly repositoryModules: RepositoryModulesSnapshot;
  /** Existing archive reference when an unchanged ref reused a SourceSnapshot. */
  readonly archiveRef?: string;
  readonly phaseTimings?: readonly SourceSyncPhaseTiming[];
}
