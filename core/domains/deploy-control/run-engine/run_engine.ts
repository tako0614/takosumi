import { convergeOwnedSourceLane } from "../owned_source_lane.ts";
import { readCommittedApplyReceiptCommand, readCommittedApplyReceiptProbeCommand } from "../committed_apply_receipt.ts";
/**
 * Run / Capsule-lifecycle orchestration engine (P3 god-file split).
 *
 * Extracted verbatim from `../mod.ts`'s `OpenTofuController`. The
 * controller constructs exactly ONE `RunEngine`, passing the shared stores,
 * sibling collaborators, clock / id generators, and — critically — the SINGLE
 * `#runSerialized` mutex owner as a `runSerialized` port (there is still only
 * one serialization queue, owned by the controller). All Run + Capsule
 * plan + apply + restore orchestration lives here; the controller delegates its
 * public run methods to this engine and keeps the query / billing / connection /
 * source surfaces. Method bodies are moved byte-for-byte.
 */
import { scheduledUninstallAuthorizationFailure, UNINSTALL_AUTHORIZATION_REASONS } from "../../capsules/uninstall_authorization.ts";
import { hasValidDerivedTargetSeal, pendingRepositoryReAdoptionReceipt } from "../../capsules/repository_re_adoption.ts";
import { redactedInstallConfigVariableMapping } from "../../capsules/public_install_config.ts";
import {
  planScopeSelectors,
  type JsonValue,
} from "takosumi-contract";
import type {
  ApplyRun,
  ApplyExpectedGuard,
  ApplyRunResponse,
  CreateApplyRunRequest,
  CreatePlanRunRequest,
  DispatchGeneratedRoot,
  DispatchPriorState,
  DispatchRuntimeInputs,
  DispatchStateAdoption,
  InstallConfig,
  Capsule,
  OpenTofuExecutionSource,
  OpenTofuModuleSource,
  OpenTofuPlanArtifact,
  PlanRun,
  PlanRunCapsuleContext,
  PlanRunResponse,
  PolicyConfig,
  PolicyDecision,
  ProviderConnection,
  RunDiagnostic,
  RunExecutionAuthority,
  RunExecutionCommit,
  RunExecutionEvidence,
  RunStatus,
  RunnerProfile,
  RunnerSecretExposurePolicy,
} from "@takosumi/internal/deploy-control-api";
import type { CreateRestoreRequest } from "takosumi-contract/backups";
import type { AppAccess } from "takosumi-contract/app-access";
import type {
  PrivateRunFileDispatch,
  PrivateRunFileGrantMinter,
} from "../mod.ts";
import type {
  PrivateRunFileAuthority,
  PrivateRunFileOperation,
  PrivateRunFileScope,
} from "../../private-run-files/mod.ts";
import { PRIVATE_RUN_FILE_GRANT_MAX_TTL_MS } from "../../private-run-files/grant.ts";
import {
  MAX_PRIVATE_RUN_FILE_DISPATCHES,
  MAX_PRIVATE_RUN_FILE_ROTATIONS,
  privateRunFileManifestDigest,
  type PrivateRunFileRefreshOwner,
} from "../../../shared/private_run_file_refresh.ts";
import type {
  CapsuleCompatibilityReport,
  CapsuleProviderRequirement,
  CapsuleRootProviderRequirement,
} from "takosumi-contract/capsules";
import {
  capsuleScopeRef,
  normalizeCompatibilityReportModulePath,
} from "takosumi-contract/capsules";
import {
  parseDestroyProviderConnectionReplacements,
  type ProviderBindings,
  usesDeclaredEnvCredentialRecipe,
} from "takosumi-contract/connections";
import { providerVersionMeetsRuntimeInputFloor } from "takosumi-contract/credential-recipes";
import {
  isOpenTofuBuiltinProviderSource,
  sameProviderSource,
} from "takosumi-contract/provider-env-rules";
import {
  CAPSULE_LIFECYCLE_ACTION_FAILED_ERROR_CODE,
  normalizeInstallConfigPrivateRunFiles,
  type InstallConfigLifecycleAction,
  type InstallConfigLifecycleCommandAction,
  type InstallConfigLifecyclePhase,
  type OutputAllowlistEntry,
} from "takosumi-contract/install-configs";
import type { Output } from "takosumi-contract/outputs";
import type { StateVersion } from "takosumi-contract/state-versions";
import type { ProviderConnectionResolutionEvidence } from "takosumi-contract/provider-resolution";
import { assertRunExecutionEvidence, type Run, type RunPlanOrigin } from "takosumi-contract/runs";
import type {
  Source,
  SourceSnapshot,
  SourceSyncRun,
} from "takosumi-contract/sources";
import {
  containsSecretLikeString,
  isSecretKey,
  redactString,
} from "takosumi-contract/redaction";
import {
  evaluateActionPolicy,
  evaluateQuotaPolicy,
  evaluateResourceAllowlist,
  evaluateScopeBoundary,
} from "takosumi-policy";
import {
  generateOpenTofuChildModuleRoot,
  type RootProviderBinding,
  type RootProviderRequirement,
} from "takosumi-rootgen";
import {
  stableJsonDigest,
  stableStringify,
} from "../../../adapters/source/digest.ts";
import { credentialIssuanceAttemptRef } from "../credential_issuance_attempt.ts";
import { log } from "../../../shared/log.ts";
import {
  ConnectionsService,
  destroyConnectionCredentialDelivery,
  resolvedProviderBindingsDigest,
  type DestroyReceiptBindingProof,
  type ResolvedCapsuleProviderBinding,
  validateRequiredProviderBindingIdentities,
} from "../../connections/mod.ts";
import type {
  PreserveDestroyCredentialDelivery,
  RecoverRevokedDestroyCredentialShape,
} from "takosumi-contract/credential-recipe-host";
import type { ActivityRecorder } from "../../activity/mod.ts";
import type { RecordActivityInput } from "../../activity/mod.ts";
import type { SourcesService } from "../../sources/mod.ts";
import {
  collectRootModuleOutputDeclarations,
  collectRootModuleVariableNames,
} from "../../sources/capsule_compatibility.ts";
import type { ObservabilitySink } from "../../observability/mod.ts";
import { CapsuleQuery, requireCapsule } from "../capsule_query.ts";
import {
  capsuleRunRuntimeSafetyMatches,
  committedOutputProjectionStateMatches,
  readPersistedProviderPartialDestroyPlan,
} from "../run_credential_context.ts";
import { getCapsuleAdoptedSourceSnapshot } from "../capsule_source_revision.ts";
import { recoveryPlanForStateVersion, stateVersionIdForRecoveryRun } from "../operator_state_recovery.ts";
import {
  accountsOidcModuleVariableProfile,
  type AccountsOidcModuleVariableProfile,
} from "../accounts_oidc_module_variable_profile.ts";
import {
  isRunnerInfrastructureRequeueError,
  OpenTofuControllerError,
  isRecord,
  OpenTofuRunnerExecutionError,
  OpenTofuRunnerInfrastructureError,
  CREDENTIAL_SERVICE_UNAVAILABLE_REASON,
  PROVIDER_CONNECTION_SETUP_REQUIRED_REASON,
  RENEWABLE_PROVIDER_VERSION_UNPROVEN_REASON,
  RUNNER_INFRASTRUCTURE_REQUEUED_REASON,
  RUNTIME_INPUT_MATERIALIZER_UNAVAILABLE_REASON,
  RUNTIME_INPUTS_MATERIAL_UNUSABLE_REASON,
  RUNTIME_INPUTS_PREVIOUS_GENERATION_UNREADABLE_REASON,
  RUNTIME_INPUTS_PROFILE_MISSING_REASON,
  RUNTIME_INPUTS_PROVIDER_VERSION_UNPROVEN_REASON,
  RUNTIME_INPUTS_REQUIRE_GENERATED_ROOT_REASON,
  requireNonEmptyString,
  runErrorCode,
  sourceSyncRequiredError,
} from "../errors.ts";
import { rootgenErrorForController } from "../rootgen_error.ts";
import {
  DEFAULT_CAPSULE_LEASE_TTL_MS,
  CapsuleLeaseBusyError,
  type CapsuleCoordination,
  type LeaseHandle,
  withCapsuleLease,
  withPlanLease,
} from "../capsule_lease.ts";
import {
  type CapsulePlanContext,
  type PlanResolutionService,
  type ResolvedRootRuntimeInputs,
  providerBindingsFromResolved,
} from "../plan_resolution.ts";
import { evaluatePolicy } from "../policy.ts";
import {
  APPLY_OUTPUT_PROJECTION_FAILED_REASON,
  ApplyOutputProjectionError,
  errorDiagnostic,
  errorMessage,
  normalizePlanArtifact,
  normalizePlanSummary,
  projectOutputAllowlistPublicOutputs,
  projectOutputAllowlistSpaceOutputs,
  projectAllWorkspaceOutputs,
  redactRunDiagnostics,
  stateLockEvidence,
} from "../projection.ts";
import { planRunAwaitsApproval, projectApplyRun, projectPlanRun, projectSourceSyncRun } from "../projection_run.ts";
import {
  canonicalProviderAddress,
  compactLayeredPolicy,
  effectiveProviderPolicy,
  evaluateCompatibilityReportAgainstPolicy,
  evaluateConfiguredProviderAllowlist,
  evaluateProviderInstallationPolicy,
  evaluateProviderLockfilePolicy,
  requiredProvidersFromCompatibilityReport,
  withDefaultProviderSupplyChainPolicy,
} from "../provider_policy.ts";
import {
  APPLY_BILLING_CAPTURE_COMPLETED_EVENT,
  APPLY_BILLING_CAPTURE_PENDING_EVENT,
  APPLY_RUNNER_USAGE_COMPLETED_EVENT,
  APPLY_RUNNER_USAGE_PENDING_EVENT,
  APPLY_RUNTIME_SECRET_RETIREMENT_COMPLETED_EVENT,
  APPLY_RUNTIME_SECRET_RETIREMENT_DEFERRED_EVENT,
  APPLY_RUNTIME_SECRET_RETIREMENT_PENDING_EVENT,
  applyRunBillingCapturePending,
  applyRunRunnerUsagePending,
  applyRunMutationDispatched,
  applyRunProviderMutationDispatched,
  applyRunRuntimeSecretRetirementPending,
  capsuleApplyRunAdmissionFence,
  capsuleLifecycleExpected,
  assertCapsulePlanCreationFence,
  CapsuleApplyRunAdmissionConflictError,
  CapsuleStateVersionGuardConflict,
  CapsulePlanCreationFenceConflictError,
  WorkspaceManagementAdmissionConflictError,
  PlanRunPreparationConflictError,
  planRunPreparationExactlyMatches,
  type CapsulePlanCreationFence,
  type SourceSyncPlanAdmission,
  sourceSyncPlanAdmissionMatches,
  assertWorkspaceFreezeExpectation,
  assertWorkspaceManagementAuthorityInput,
  runCanCancelDuringDrain,
  restoreRunForDrainCancellation,
  type FreezeWorkspaceManagementExpectation,
  type WorkspaceManagementAuthority,
  type BeginApplyRunResult,
  type OpenTofuControlStore,
  withoutPendingAutoApply,
  type PlanRunInputs,
  type PreparePlanRunInput,
  type PreparePlanRunResult,
  planRunExecutionInputsDigestMaterial,
} from "../store.ts";
import {
  applyExpectedGuardFromPlanRun,
  assertCapsuleAcceptsOperation,
  assertStateGenerationMatches,
  checkApplyExpected,
  mergeInstallContextVariables,
  mergeJsonVariableDefaults,
  normalizeProviders,
  normalizeVariables,
  snapshotModuleSource,
  validateOperation,
  validatePlannedCapsuleCurrent,
  validateSource,
} from "../validation.ts";
import type { RunQueryService } from "../run_query.ts";
import type { BillingService } from "../billing_service.ts";
import type { DriftService } from "../drift_service.ts";
import {
  type ResolvedRunEnvironment,
  type RunEnvResolver,
  runEnvironmentFailedRun,
  withRunEnvironmentEvidence,
} from "../run_env_resolver.ts";
import type { RunVerificationService } from "../run_verification.ts";
import type { SourceLifecycleService } from "../source_lifecycle.ts";
import type {
  CapsuleModuleVariableMaterialization,
  CapsuleModuleVariableMaterializer,
} from "../module_variable_materializer.ts";
import {
  capsuleInterfaceMaterializationIntentId,
  createCapsuleInterfaceMaterializationIntent,
  createRestoredCapsuleInterfaceMaterializationIntent,
  pinCapsuleInterfaceBlueprints,
  restoredCapsuleInterfaceMaterializationIntentId,
  type CapsuleInterfaceMaterializationIntent,
} from "../interface_materialization_intent.ts";
import {
  runtimeSecretFileRetirementProfileDigest,
  type RuntimeSecretFileBundle,
  type RuntimeSecretFileMaterializer,
} from "../runtime_secret_file_materializer.ts";
import {
  RuntimeInputPreviousGenerationError,
  runtimeInputProviderInstanceForStorage,
  type RuntimeInputAuthority,
  type RuntimeInputMaterializer,
} from "../runtime_input_materializer.ts";
import { runtimeInputWiringFromResolved } from "../runtime_input_wiring.ts";
import {
  jsonRecordFromPublicOutputs,
  releaseActivationCommands,
  releaseActivationOutputs,
} from "./release_activation.ts";
import type {
  ReleaseActivationAction,
  ReleaseActivationCommand,
} from "./release_activation.ts";
import {
  auditEvent,
  providerInstallationAuditEvents,
} from "../audit_events.ts";
import {
  publicCapsule,
  publicPlanRun,
  redactRunApproval,
} from "../projection.ts";
import {
  isTerminalStatus,
  NON_TERMINAL_RUN_STATUSES,
  RUN_HEARTBEAT_STALE_MS,
  RUN_RENEWAL_INTERVAL_MS,
} from "../run_lifecycle.ts";
import {
  defaultProviderMirrorRequiredForProfile,
  executionEvidenceAuthoritiesEqual,
} from "../runner_profiles.ts";

/**
 * Reads module dispatch fields off the persisted plan-run-inputs sidecar.
 * Defensive copies are not needed because the store hands back its own records
 * and the runner job only reads.
 */
export function moduleDispatchFromInputs(
  inputs:
    | {
        readonly generatedRoot?: DispatchGeneratedRoot;
        readonly operatorModule?: RunModuleDispatch["operatorModule"];
        readonly workspaceOutputAllowlist?: InstallConfig["outputAllowlist"];
        readonly outputAllowlist?: InstallConfig["outputAllowlist"];
        readonly sourceBuild?: InstallConfig["sourceBuild"];
        readonly lifecycleActions?: InstallConfig["lifecycleActions"];
        readonly stateAdoption?: DispatchStateAdoption;
        readonly priorState?: DispatchPriorState;
        readonly runtimeInputs?: readonly DispatchRuntimeInputs[];
        readonly privateRunFileSlots?: InstallConfig["privateRunFiles"];
      }
    | undefined,
): RunModuleDispatch {
  if (!inputs) return {};
  return {
    ...(inputs.generatedRoot ? { generatedRoot: inputs.generatedRoot } : {}),
    ...(inputs.operatorModule
      ? {
          operatorModule: inputs.operatorModule,
          legacySourcelessDestroyRecovery: true as const,
        }
      : {}),
    ...(inputs.workspaceOutputAllowlist
      ? { workspaceOutputAllowlist: inputs.workspaceOutputAllowlist }
      : {}),
    ...(inputs.outputAllowlist
      ? { outputAllowlist: inputs.outputAllowlist }
      : {}),
    ...(inputs.sourceBuild ? { sourceBuild: inputs.sourceBuild } : {}),
    ...(inputs.lifecycleActions
      ? { lifecycleActions: inputs.lifecycleActions }
      : {}),
    ...(inputs.stateAdoption ? { stateAdoption: inputs.stateAdoption } : {}),
    ...(inputs.priorState ? { priorState: inputs.priorState } : {}),
    ...(inputs.runtimeInputs && inputs.runtimeInputs.length > 0
      ? { runtimeInputs: inputs.runtimeInputs }
      : {}),
    ...(inputs.privateRunFileSlots && inputs.privateRunFileSlots.length > 0
      ? { privateRunFileSlots: inputs.privateRunFileSlots }
      : {}),
  };
}

interface RuntimeSecretRetirementIntent {
  readonly workspaceId: string;
  readonly capsuleId: string;
  readonly installConfigId: string;
  readonly profileDigest: string;
}

function runtimeSecretRetirementIntentFromRun(
  run: ApplyRun,
): RuntimeSecretRetirementIntent | undefined {
  const event = [...run.auditEvents]
    .reverse()
    .find(
      (entry) => entry.type === APPLY_RUNTIME_SECRET_RETIREMENT_PENDING_EVENT,
    );
  const data = event?.data;
  if (
    !data ||
    typeof data.workspaceId !== "string" ||
    typeof data.capsuleId !== "string" ||
    typeof data.installConfigId !== "string" ||
    typeof data.profileDigest !== "string" ||
    !/^sha256:[0-9a-f]{64}$/u.test(data.profileDigest)
  ) {
    return undefined;
  }
  return {
    workspaceId: data.workspaceId,
    capsuleId: data.capsuleId,
    installConfigId: data.installConfigId,
    profileDigest: data.profileDigest,
  };
}
import type { ArtifactReferenceAllocator } from "../../../adapters/storage/artifact-references.ts";
import type {
  CreateCapsulePlanInternal,
  ApplyRunInternalContext,
  DeployControlActorContext,
  EnqueueRun,
  GenericRootDispatchContext,
  GenericRootPlanContext,
  OpenTofuApplyResult,
  OpenTofuCapsuleSourceFile,
  OpenTofuDestroyResult,
  OpenTofuPlanResult,
  OpenTofuRestoreResult,
  OpenTofuRestoreSourceState,
  OpenTofuRunDispatch,
  OpenTofuRunner,
  OpenTofuRunnerExecutorRegistry,
  PlanCompletionVerdict,
  PlanPolicyLayers,
  ReleaseActivationResult,
  ReleaseActivationStatus,
  ReleaseActivator,
  RunClaimResult,
  RunCredentials,
  RunDispatchControl,
  RunExecutionControl,
  RunExecutionDispatch,
  RunModuleDispatch,
  TerminalRunPersistResult,
} from "../mod.ts";

/** Internal-only widening used by the inventory-backed pre-v1 destroy drain. */
type InternalCreatePlanRunRequest = Omit<CreatePlanRunRequest, "source"> & {
  readonly source: OpenTofuExecutionSource;
};

interface CapsulePlanExecutionAuthority {
  readonly workspaceId: string;
  readonly capsuleId: string;
  readonly installConfigId: string;
  readonly installConfigDigest: string;
  readonly capsuleExecutionAuthorityEpoch: number;
  /** Stateful destroy provenance cursor captured before request construction. */
  readonly currentStateVersionId?: string | null;
  readonly currentStateGeneration?: number;
}

interface DestroyRuntimeInputNonceAuthority {
  readonly currentStateVersionId: string | null;
  readonly currentStateGeneration: number;
}

/**
 * Run-scoped sensitive input authority and the Capsule's frozen derivation
 * scope (`capsuleScopeRef`) travel together: the destroy nonce hashes the
 * scopeRef and must never fall back to the authority's Workspace id, so a
 * context that carries one without the other does not type-check.
 */
type RunEngineRuntimeInputPlanContext =
  | {
      readonly runtimeInputWiring?: undefined;
      readonly runtimeInputAuthority?: undefined;
      readonly runtimeInputScopeRef?: undefined;
      readonly destroyRuntimeInputNonceAuthority?: undefined;
    }
  | {
      readonly runtimeInputWiring: NonNullable<
        GenericRootPlanContext["runtimeInputWiring"]
      >;
      readonly runtimeInputAuthority: RuntimeInputAuthority;
      readonly runtimeInputScopeRef: string;
      /** Immutable Capsule cursor captured before the destroy root is compiled. */
      readonly destroyRuntimeInputNonceAuthority?: DestroyRuntimeInputNonceAuthority;
    };

type RunEngineGenericRootPlanContext =
  & Omit<
    GenericRootPlanContext,
    "runtimeInputAuthority" | "runtimeInputWiring"
  >
  & RunEngineRuntimeInputPlanContext;

/**
 * The one constructor of {@link RunEngineRuntimeInputPlanContext}. The scope
 * is read from the Capsule here, never from the authority's Workspace id.
 */
function runtimeInputPlanContext(input: {
  readonly wiring: GenericRootPlanContext["runtimeInputWiring"];
  readonly capsule: Pick<Capsule, "id" | "workspaceId" | "scopeRef">;
  readonly installConfigId: string;
  readonly destroyAuthority: DestroyRuntimeInputNonceAuthority | undefined;
}): RunEngineRuntimeInputPlanContext {
  if (!input.wiring) return {};
  return {
    runtimeInputWiring: input.wiring,
    runtimeInputAuthority: {
      workspaceId: input.capsule.workspaceId,
      capsuleId: input.capsule.id,
      installConfigId: input.installConfigId,
    },
    runtimeInputScopeRef: capsuleScopeRef(input.capsule),
    ...(input.destroyAuthority
      ? { destroyRuntimeInputNonceAuthority: input.destroyAuthority }
      : {}),
  };
}

const DESTROY_RUNTIME_INPUT_NONCE_DOMAIN =
  "takosumi.runtime-inputs.destroy-nonce/v1";

/**
 * Destroy-only runtime-input nonce. The scope slot holds the Capsule's frozen
 * `scopeRef`, hashed under the historical `workspaceId` key.
 */
export async function destroyRuntimeInputNonce(input: {
  readonly scopeRef: string;
  readonly capsuleId: string;
  readonly providerInstance: string;
  readonly currentStateVersionId: string | null;
  readonly currentStateGeneration: number;
}): Promise<string> {
  const preimage = stableStringify({
    domain: DESTROY_RUNTIME_INPUT_NONCE_DOMAIN,
    workspaceId: input.scopeRef,
    capsuleId: input.capsuleId,
    providerInstance: input.providerInstance,
    currentStateVersionId: input.currentStateVersionId,
    currentStateGeneration: input.currentStateGeneration,
  });
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(preimage)),
  );
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

/**
 * Plan creation options accepted by RunEngine callers. Capsule flows supply
 * the context internally. The raw `/internal/v1/plan-runs` route leaves it empty.
 */
export interface PlanRunInternalContext {
  readonly sourceSyncPlan?: SourceSyncPlanAdmission;
  readonly rollbackInstallConfig?: PlanRun["rollbackInstallConfig"];
  readonly destroyConnectionRecovery?: PlanRun["destroyConnectionRecovery"];
  readonly capsuleContext?: PlanRunCapsuleContext;
  readonly sourceSnapshotId?: string;
  /**
   * Server-reserved exact Plan Run identity for a durable coordinator. Public
   * request bodies never control this value; it lets a retry probe the same
   * canonical row after a lost acknowledgement instead of minting another Run.
   */
  readonly planRunId?: string;
  readonly compatibilityReportId?: string;
  readonly lifecycleActions?: InstallConfig["lifecycleActions"];
  /** The Capsule's current state generation (its latest StateVersion, or 0). */
  readonly baseStateGeneration?: number;
  /**
   * Exact Capsule authority fence required before this configuration Plan is
   * inserted. Ordinary plan callers omit it; the configuration coordinator
   * supplies it so the store can reject a late successor/state race in the
   * same transaction as Run persistence.
   */
  readonly expectedCapsulePlanAuthority?: CapsulePlanCreationFence;
  /** Provider/root wiring for a Capsule plan when a wrapper is required. */
  readonly capsulePlan?: CapsulePlanContext;
  /** Optional generated-root dispatch for a plain Git OpenTofu Capsule. */
  readonly genericRootDispatch?: GenericRootDispatchContext;
  /**
   * Marks this plan as a §19 `drift_check` (Phase 8). Stamped onto the PlanRun
   * so it projects `type: "drift_check"`, never parks `waiting_approval`, and is
   * rejected by `createApplyRun`.
   */
  readonly driftCheck?: true;
  /** The change flow creating this plan; stamped onto the PlanRun. */
  readonly origin?: RunPlanOrigin;
  /**
   * Executes the ordinary plan/apply pair with OpenTofu refresh-only
   * semantics. This is execution evidence, not a new public Run type.
   */
  readonly refreshOnly?: true;
  /**
   * Server-side auto-continue (auto-update pipeline): stamped onto the PlanRun
   * so the RunOwner creates the apply run itself when the completed plan
   * is CLEAN (`succeeded`). See {@link PlanRun.autoApplyRequested}.
   */
  readonly autoApplyRequested?: true;
}

/** Preparation context assembled by RunEngine for its own lifecycle flows. */
type RunEnginePlanRunInternalContext = PlanRunInternalContext & {
  readonly legacySourcelessDestroyRecovery?: true;
  readonly appliedDestroyProviderScope?: true;
  readonly destroyReceiptBindingProof?: DestroyReceiptBindingProof;
  /** Authority used to derive the private Capsule Plan request/root. */
  readonly capsulePlanExecutionAuthority?: CapsulePlanExecutionAuthority;
  /**
   * Private Workspace management fence captured before Plan input assembly.
   * This is threaded from the Capsule outer flow into the atomic store write;
   * it is never part of the public PlanRun or request contract.
   */
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
};

/** Destroy-only provider evidence selected before Source and Plan preparation. */
interface DestroyProviderPlanSelection {
  readonly destroyConnectionRecovery?: PlanRun["destroyConnectionRecovery"];
  readonly destroyProviderRequirements?: {
    readonly requiredProviders: readonly string[];
    readonly requiredProviderRequirements: readonly CapsuleProviderRequirement[];
  };
  readonly destroyReceiptBindingProof?: DestroyReceiptBindingProof;
}

interface DestroySourceLineage {
  readonly appliedModulePath?: string;
  readonly destroySnapshotId?: string;
}

interface CapsulePlanSourceSelection {
  readonly source: Source;
  readonly snapshot: SourceSnapshot;
  readonly appliedDestroyModulePath?: string;
}

/** Only the reviewed plans and configuration needed after state provenance checks. */
interface CapsulePlanStateProvenance {
  readonly appliedPlan: PlanRun | undefined;
  readonly rollbackPlan: PlanRun | undefined;
  readonly variableConfig: InstallConfig | undefined;
  readonly rollbackInstallConfig: PlanRun["rollbackInstallConfig"];
}

interface PreparedPlanRun {
  readonly planRun: PlanRun;
  readonly profile: RunnerProfile;
}

function assertCapsulePlanStateAuthority(
  capsule: Capsule,
  authority: CapsulePlanExecutionAuthority | undefined,
): void {
  const expectedStateVersionId = authority?.currentStateVersionId;
  const expectedGeneration = authority?.currentStateGeneration;
  if (expectedStateVersionId === undefined && expectedGeneration === undefined) {
    return;
  }
  const actualStateVersionId = capsule.currentStateVersionId ?? null;
  if (
    expectedStateVersionId === undefined ||
    expectedGeneration === undefined ||
    actualStateVersionId !== expectedStateVersionId ||
    capsule.currentStateGeneration !== expectedGeneration
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `capsule ${capsule.id} current StateVersion changed before Plan creation`,
      { reason: "destroy_provenance_changed" },
    );
  }
}

function releaseCommandRunId(applyRunId: string): string {
  return `release_${applyRunId.replace(/[^A-Za-z0-9._-]+/g, "_")}`;
}

function isRetryableRunnerInfrastructureError(error: unknown): boolean {
  return error instanceof OpenTofuRunnerInfrastructureError;
}

/**
 * A mutating Run is safe to redeliver only when the runner proved either that
 * capacity was refused before provider execution, that an exact immutable
 * artifact target can adopt a lost acknowledgement, or that it refused to
 * dispatch because the dispatching host's deadline left too little time
 * (`run_deadline_exceeded`; nothing reached the container). A substrate reset
 * is ambiguous: the provider may already have changed external state without
 * returning a durable state artifact, so replaying the immutable Plan can
 * duplicate creates or destroys.
 */
function isSafeMutatingRunnerInfrastructureRetryError(
  error: unknown,
): boolean {
  return (
    error instanceof OpenTofuRunnerInfrastructureError &&
    (error.reason === "capacity_exhausted" ||
      error.reason === "runner_artifact_relay_ambiguous" ||
      error.reason === "run_deadline_exceeded")
  );
}

/** These refusals prove no provider work reached a runner container. */
function isPreProviderRunnerRefusal(error: unknown): boolean {
  return (
    error instanceof OpenTofuRunnerInfrastructureError &&
    (error.reason === "capacity_exhausted" ||
      error.reason === "run_deadline_exceeded")
  );
}

/**
 * Count only a prior attempt whose runner release finished before a proven
 * pre-provider destroy refusal requeued it. Audit order, not event ID, pairs
 * the claim, release and retry; two events can share a millisecond/event ID.
 */
function runnerPreDestroyReleaseIntervals(run: ApplyRun): {
  readonly priorMs: number;
  readonly currentStart?: number;
  readonly currentReleaseMs: number;
} {
  let priorMs = 0;
  let start: number | undefined;
  let releaseAt: number | undefined;
  let duplicateRelease = false;
  const validAt = (at: number) => Number.isFinite(at) && at >= 0;
  const releasedMs = () =>
    start !== undefined && releaseAt !== undefined && !duplicateRelease &&
      releaseAt >= start
      ? releaseAt - start
      : 0;
  for (const event of run.auditEvents) {
    if (event.type === "apply.started") {
      start = validAt(event.at) ? event.at : undefined;
      releaseAt = undefined;
      duplicateRelease = false;
    } else if (event.type === "lifecycle_action.pre_destroy.succeeded") {
      if (
        event.data?.actionDispatched !== true ||
        event.data?.status !== "succeeded" ||
        !validAt(event.at) ||
        start === undefined ||
        event.at < start
      ) continue;
      if (releaseAt === undefined) releaseAt = event.at;
      else duplicateRelease = true;
    } else if (event.type === "destroy.retry_scheduled") {
      if (
        event.data?.errorCode === "capacity_exhausted" ||
        event.data?.errorCode === "run_deadline_exceeded"
      ) {
        if (
          releaseAt !== undefined &&
          validAt(event.at) &&
          event.at >= releaseAt
        ) {
          const elapsed = releasedMs();
          if (Number.isSafeInteger(priorMs + elapsed)) priorMs += elapsed;
        }
      }
      start = undefined;
      releaseAt = undefined;
      duplicateRelease = false;
    }
  }
  return {
    priorMs,
    ...(start !== undefined ? { currentStart: start } : {}),
    currentReleaseMs: releasedMs(),
  };
}

const RUNNER_INFRASTRUCTURE_RETRY_LIMIT = 1;
const PLAN_CREATION_STAGE_TIMEOUT_MS = 25_000;
const RUN_EXECUTION_LEASE_LOST_REASON = "run_execution_lease_lost";
const APPLY_EXECUTION_LEASE_LOST = Symbol("apply_execution_lease_lost");
const APPLY_MATERIALIZATION_SOURCE_RUN_ID = Symbol(
  "apply_materialization_source_run_id",
);
const RUN_EXECUTION_RENEWAL_UNAVAILABLE_REASON =
  "run_execution_renewal_unavailable";
const RUN_RENEWAL_TRANSPORT_RETRY_LIMIT = 1;
const RUN_RENEWAL_TRANSPORT_RETRY_MAX_DELAY_MS = 250;
const PRIVATE_RUN_FILE_GRANT_DISPATCH_MARGIN_MS = 60_000;
type MintedPrivateRunFiles = {
  readonly files: readonly PrivateRunFileDispatch[];
  readonly expiresAt: number;
};
const WORKSPACE_MANAGEMENT_ADMISSION_CONFLICT_REASON =
  "workspace_management_admission_conflict";
const WORKSPACE_MANAGEMENT_ADMISSION_CONFLICT_MESSAGE =
  "Workspace is not accepting this management operation.";

function workspaceManagementAdmissionConflictError(): OpenTofuControllerError {
  return new OpenTofuControllerError(
    "failed_precondition",
    WORKSPACE_MANAGEMENT_ADMISSION_CONFLICT_MESSAGE,
    { reason: WORKSPACE_MANAGEMENT_ADMISSION_CONFLICT_REASON },
  );
}

function isWorkspaceManagementAdmissionConflict(error: unknown): boolean {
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

type RunRenewalTarget = "run_heartbeat" | "capsule_lease";
type RunRenewalFailure = "lost" | "unavailable";
type ApplyRunExecutionResponse = ApplyRunResponse & {
  readonly [APPLY_EXECUTION_LEASE_LOST]?: true;
  /** Internal-only provenance for the post-lease Interface intent drain. */
  readonly [APPLY_MATERIALIZATION_SOURCE_RUN_ID]?: string;
};

async function planCreationStage<T>(
  stage: string,
  promise: Promise<T>,
  readReservedPlanRunId?: () => string | undefined,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      const reservedPlanRunId = readReservedPlanRunId?.();
      reject(
        new OpenTofuControllerError(
          "failed_precondition",
          `capsule_plan_creation_timeout: stage ${stage} did not return within ${PLAN_CREATION_STAGE_TIMEOUT_MS}ms`,
          {
            reason: "capsule_plan_creation_timeout",
            stage,
            timeoutMs: PLAN_CREATION_STAGE_TIMEOUT_MS,
            ...(reservedPlanRunId === undefined ? {} : { reservedPlanRunId }),
          },
        ),
      );
    }, PLAN_CREATION_STAGE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}

function runnerInfrastructureRetryCount(
  run: PlanRun | ApplyRun,
  retryEventTypes: readonly string[],
): number {
  return run.auditEvents.filter((event) => retryEventTypes.includes(event.type))
    .length;
}

function runnerInfrastructureRetryExhaustedError(phase: string): Error {
  return new OpenTofuControllerError(
    "failed_precondition",
    `runner_infrastructure_retry_exhausted: ${phase} runner infrastructure retry limit exhausted`,
    { reason: "runner_infrastructure_retry_exhausted", phase },
  );
}

class PlanAlreadyAppliedReplay extends Error {
  readonly existingApplyRunId: string;

  constructor(planRunId: string, existingApplyRunId: string) {
    super(
      `plan run ${planRunId} has already been applied by apply run ${existingApplyRunId}`,
    );
    this.name = "PlanAlreadyAppliedReplay";
    this.existingApplyRunId = existingApplyRunId;
  }
}

/**
 * The runner has durably persisted the target artifact, but the authoritative
 * D1/Postgres ledger tail did not return a commit result. The only safe retry
 * is the same ApplyRun: the runner can adopt its exact target generation.
 */
class ArtifactLedgerTailAmbiguousError extends Error {
  readonly cause: unknown;

  constructor(runId: string, cause: unknown) {
    super(
      `artifact_ledger_tail_ambiguous: apply run ${runId} persisted its target artifact before the ledger commit failed`,
    );
    this.name = "ArtifactLedgerTailAmbiguousError";
    this.cause = cause;
  }
}

class RunExecutionRenewalError extends OpenTofuControllerError {
  readonly target: RunRenewalTarget;
  readonly failure: RunRenewalFailure;
  readonly diagnosticCode: `${RunRenewalTarget}_${RunRenewalFailure}`;
  readonly originalError?: unknown;
  secondaryError?: unknown;
  /**
   * Present when the guarded work itself finished before the fence failed.
   * Its result may be the only proof of an external effect that already
   * happened (for example a `pre_destroy` lifecycle action), so callers can
   * still record it instead of losing it to the renewal failure.
   */
  completedWork?: { readonly result: unknown };

  constructor(input: {
    readonly kind: "plan" | "apply" | "restore";
    readonly runId: string;
    readonly target: RunRenewalTarget;
    readonly failure: RunRenewalFailure;
    readonly attempts: number;
    readonly originalError?: unknown;
  }) {
    const reason =
      input.failure === "lost"
        ? RUN_EXECUTION_LEASE_LOST_REASON
        : RUN_EXECUTION_RENEWAL_UNAVAILABLE_REASON;
    const diagnosticCode = `${input.target}_${input.failure}` as const;
    super(
      "failed_precondition",
      `${diagnosticCode}: ${input.kind} run ${input.runId} ${
        input.failure === "lost"
          ? "lost its execution fence"
          : "could not confirm its execution fence"
      }`,
      {
        reason,
        kind: input.kind,
        runId: input.runId,
        renewalTarget: input.target,
        failure: input.failure,
        attempts: input.attempts,
      },
    );
    this.name = "RunExecutionRenewalError";
    this.target = input.target;
    this.failure = input.failure;
    this.diagnosticCode = diagnosticCode;
    this.originalError = input.originalError;
  }

  preserveSecondaryError(error: unknown): void {
    if (
      error === undefined ||
      error === this ||
      this.secondaryError !== undefined
    ) {
      return;
    }
    this.secondaryError = error;
  }

  preserveCompletedWork(result: unknown): void {
    if (this.completedWork !== undefined || this.secondaryError !== undefined) {
      return;
    }
    this.completedWork = { result };
  }
}

/**
 * A `pre_destroy` action that succeeded can end up behind a renewal failure
 * raised after the action returned. The action ran, so its outcome must reach
 * the failed Run exactly like a lifecycle failure would.
 */
function completedPreDestroyOutcome(
  error: unknown,
): LifecycleActionOutcome | undefined {
  if (!(error instanceof RunExecutionRenewalError)) return undefined;
  const outcome = error.completedWork?.result as
    | LifecycleActionOutcome
    | undefined;
  return outcome?.phase === "pre_destroy" && outcome.actionDispatched === true
    ? outcome
    : undefined;
}

type LifecycleActionActivityStatus = Exclude<
  ReleaseActivationStatus,
  "skipped"
>;

interface LifecycleActionOutcome {
  readonly phase: InstallConfigLifecyclePhase;
  readonly reportedStatus:
    | ReleaseActivationStatus
    | "unavailable"
    | "error"
    | "not_applicable";
  readonly activityStatus: LifecycleActionActivityStatus;
  readonly actionDispatched: boolean;
  /** True when a first-apply cleanup was proven unnecessary and skipped. */
  readonly notApplicable?: boolean;
  /** True when the durable not-applicable marker already existed on retry. */
  readonly alreadyPersisted?: boolean;
  readonly pairedActionIds?: readonly string[];
  readonly stateVersionId?: string;
  readonly creatorRunId?: string;
  readonly failedApplyRunId?: string;
  readonly reason?: string;
  readonly kind?: string;
  readonly message?: string;
  /** Already-redacted bounded detail from a terminal runner command failure. */
  readonly detail?: string;
  readonly hasHealthUrl?: boolean;
  readonly metadataKeys?: readonly string[];
  readonly commandCount: number;
  readonly outputCount: number;
}

class CapsuleLifecycleActionError extends OpenTofuControllerError {
  readonly phase: InstallConfigLifecyclePhase;
  readonly actionDispatched: boolean;
  readonly reportedStatus: LifecycleActionOutcome["reportedStatus"];
  readonly outcome: LifecycleActionOutcome;

  constructor(outcome: LifecycleActionOutcome) {
    const phaseLabel =
      outcome.phase === "post_apply" ? "post-apply" : "pre-destroy";
    super(
      "failed_precondition",
      outcome.message ??
        `${phaseLabel} lifecycle actions did not reach terminal success (${outcome.reportedStatus})`,
      {
        reason: CAPSULE_LIFECYCLE_ACTION_FAILED_ERROR_CODE,
        phase: outcome.phase,
        status: outcome.reportedStatus,
      },
    );
    this.name = "CapsuleLifecycleActionError";
    this.phase = outcome.phase;
    this.actionDispatched = outcome.actionDispatched;
    this.reportedStatus = outcome.reportedStatus;
    this.outcome = outcome;
  }
}

function runFailureDiagnostics(error: unknown) {
  const primary = lifecycleActionDiagnostic(error);
  if (!(error instanceof RunExecutionRenewalError)) {
    return [primary, ...runDeadlineDiagnostics(error)];
  }
  return [
    { ...primary, code: error.diagnosticCode },
    ...(error.secondaryError === undefined
      ? []
      : [lifecycleActionDiagnostic(error.secondaryError)]),
  ];
}

/**
 * A separate, non-authoritative note that the host's run deadline stopped the
 * failing command. It never replaces the primary diagnostic, whose code still
 * says whether the failure happened before provider execution.
 */
function runDeadlineDiagnostics(error: unknown) {
  return error instanceof OpenTofuRunnerExecutionError &&
      error.runDeadlineExceeded === true
    ? [
        {
          severity: "warning" as const,
          code: "run_deadline_exceeded",
          message: "runner stopped at the dispatching host's run deadline",
        },
      ]
    : [];
}

/** The runner object refused to dispatch for lack of deadline headroom. */
function isRunDeadlineDispatchRefusal(error: unknown): boolean {
  return (
    error instanceof OpenTofuRunnerInfrastructureError &&
    error.reason === "run_deadline_exceeded"
  );
}

const MAX_LIFECYCLE_ACTION_DIAGNOSTIC_DETAIL_CHARS = 4_096;

function lifecycleActionDiagnostic(error: unknown) {
  const primary = errorDiagnostic(error);
  const lifecycleError = lifecycleActionErrorEvidence(error);
  const detail = lifecycleError?.outcome.detail;
  if (!detail) return primary;
  return {
    ...primary,
    detail: boundedLifecycleActionDiagnosticDetail(
      redactString(detail, { redactedValue: "[redacted]" }),
    ),
  };
}

function boundedLifecycleActionDiagnosticDetail(detail: string): string {
  if (detail.length <= MAX_LIFECYCLE_ACTION_DIAGNOSTIC_DETAIL_CHARS) {
    return detail;
  }
  const omission = "\n... diagnostics omitted ...\n";
  if (MAX_LIFECYCLE_ACTION_DIAGNOSTIC_DETAIL_CHARS <= omission.length) {
    return detail.slice(0, MAX_LIFECYCLE_ACTION_DIAGNOSTIC_DETAIL_CHARS);
  }
  const retainedLength =
    MAX_LIFECYCLE_ACTION_DIAGNOSTIC_DETAIL_CHARS - omission.length;
  const headLength = Math.ceil(retainedLength / 2);
  const tailLength = retainedLength - headLength;
  return `${detail.slice(0, headLength)}${omission}${detail.slice(-tailLength)}`;
}

function lifecycleActionErrorEvidence(
  error: unknown,
): CapsuleLifecycleActionError | undefined {
  if (error instanceof CapsuleLifecycleActionError) return error;
  return error instanceof RunExecutionRenewalError &&
      error.secondaryError instanceof CapsuleLifecycleActionError
    ? error.secondaryError
    : undefined;
}

function isRetryableCapsuleRenewalTransportError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly retryable?: unknown }).retryable === true
  );
}

/**
 * The single-owner run-serialization port. The controller owns the only
 * `#mutationChains` map + `#runSerialized` implementation and passes this
 * callback in; the engine never creates a second serialization queue.
 */
type RunSerialized = <T>(key: string, work: () => Promise<T>) => Promise<T>;

export interface RestoreRunLifecycleEvent {
  readonly phase: "started" | "succeeded" | "failed";
  /** The persisted Run projection for this lifecycle transition. */
  readonly run: Run;
}

type RecordActivityArgs = RecordActivityInput;

interface DeclaredGenericCapsuleInputs {
  readonly names: ReadonlySet<string>;
  readonly known: boolean;
}

function declaredGenericCapsuleInputs(
  sourceFiles: readonly OpenTofuCapsuleSourceFile[] | undefined,
  rootModuleVariables: readonly string[] | undefined,
): DeclaredGenericCapsuleInputs {
  if (rootModuleVariables !== undefined) {
    return { known: true, names: new Set(rootModuleVariables) };
  }
  if (sourceFiles !== undefined) {
    return {
      known: true,
      names: new Set(collectRootModuleVariableNames(sourceFiles)),
    };
  }
  return { known: false, names: new Set() };
}

function requestedGenericCapsuleVariables(
  explicit: Readonly<Record<string, unknown>>,
  providerInputDefaults: Readonly<Record<string, JsonValue>>,
  declaredInputs: DeclaredGenericCapsuleInputs,
): Readonly<Record<string, unknown>> {
  if (!declaredInputs.known) return explicit;
  const requested: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(explicit)) {
    if (!declaredInputs.names.has(key)) continue;
    requested[key] = value;
  }
  for (const key of Object.keys(providerInputDefaults)) {
    if (!declaredInputs.names.has(key)) continue;
    if (Object.prototype.hasOwnProperty.call(requested, key)) continue;
    requested[key] = null;
  }
  return requested;
}

function providerBindingResolutionRequirements(
  requirements: readonly CapsuleProviderRequirement[],
  runnerProfile?: Pick<RunnerProfile, "requireProviderBindings">,
): readonly CapsuleProviderRequirement[] {
  return runnerProfile?.requireProviderBindings === true
    ? requirements.map((requirement) => ({
        ...requirement,
        credentialRequired: true,
      }))
    : requirements;
}

/**
 * Historical destroy Plans may include OpenTofu's built-in runtime capability
 * (`terraform.io/builtin/terraform`) in the provider inventory. It is not an
 * installable package or a bindable credential, so remove it before deriving
 * the exact requirement set used for provider resolution and root generation.
 * Every non-built-in source and its exact identity/version are retained.
 */
function normalizeDestroyProviderInventory(
  requiredProviders: readonly string[],
  exactRequirements: readonly CapsuleProviderRequirement[] | undefined,
): {
  readonly requiredProviders: readonly string[];
  readonly exactRequirements: readonly CapsuleProviderRequirement[];
} {
  const installableProviders = normalizeProviders(requiredProviders).filter(
    (provider) => !isOpenTofuBuiltinProviderSource(provider),
  );
  const storedRequirements =
    exactRequirements ??
    legacyProviderRequirementsForStoredPlan(installableProviders);
  return {
    requiredProviders: installableProviders,
    exactRequirements: storedRequirements.filter(
      (requirement) =>
        !isOpenTofuBuiltinProviderSource(requirement.source),
    ),
  };
}

function hasAppliedDestroyProviderEvidence(
  plan: PlanRun | undefined,
): plan is PlanRun & {
  readonly sourceSnapshotId: string;
  readonly requiredProviderRequirements: readonly CapsuleProviderRequirement[];
} {
  return Boolean(
    plan?.source.kind === "git" &&
    plan.sourceSnapshotId &&
    plan.requiredProviderRequirements !== undefined &&
    /^sha256:[a-f0-9]{64}$/u.test(plan.resolvedProviderBindingsDigest ?? ""),
  );
}

function requiredProviderRequirementsForNewPlan(
  requiredProviders: readonly string[],
  exact: readonly CapsuleProviderRequirement[],
  defaultCredentialRequired = false,
): readonly CapsuleProviderRequirement[] {
  const requirements = exact.map((requirement) =>
    defaultCredentialRequired
      ? { ...requirement, credentialRequired: true }
      : requirement,
  );
  const validated = validateRequiredProviderBindingIdentities(requirements);
  if (requirements.some((requirement) => requirement.allowed !== true)) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "required provider requirements must contain only allowed providers",
    );
  }
  const sourceSet = new Set(
    requirements.map((requirement) => requirement.source),
  );
  const requiredSourceSet = new Set(
    requiredProviders.map(canonicalProviderAddress),
  );
  if ([...sourceSet].some((source) => !requiredSourceSet.has(source))) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "root provider requirements contain a source outside requiredProviders",
    );
  }
  return validated;
}

/**
 * Decode only a genuinely pre-field stored PlanRun. The legacy source mirror
 * cannot recover aliases or module-local names, so its conservative identity
 * is usable only for the historical default-name path and never for a new
 * request that omitted exact rows.
 */
function legacyProviderRequirementsForStoredPlan(
  requiredProviders: readonly string[],
): readonly CapsuleProviderRequirement[] {
  return requiredProviders.map((source) => ({
    source: canonicalProviderAddress(source),
    moduleLocalName: providerTypeLocalName(source),
    allowed: true,
  }));
}

function providerRequirementsFromCompatibilityReport(
  report: CapsuleCompatibilityReport | undefined,
  requiredProviders: readonly string[],
): readonly CapsuleProviderRequirement[] {
  if (!report) return [];
  const required = new Set(requiredProviders.map(canonicalProviderAddress));
  const allowedPackages = new Set(
    report.providerPackages
      .filter((providerPackage) => providerPackage.allowed)
      .map((providerPackage) =>
        canonicalProviderAddress(providerPackage.source)
      ),
  );
  const requirements = report.rootProviderRequirements
    .filter((requirement) => {
      const source = canonicalProviderAddress(requirement.source);
      return required.has(source) && allowedPackages.has(source);
    })
    .map((requirement) => ({ ...requirement, allowed: true }));
  return validateRequiredProviderBindingIdentities(requirements);
}

function providerRequirementsFromResolvedBindings(
  resolved: readonly ResolvedCapsuleProviderBinding[],
): readonly CapsuleProviderRequirement[] {
  const ambiguous = resolved.find(
    (entry) => entry.alias !== undefined || entry.moduleLocalName === undefined,
  );
  if (ambiguous) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      ambiguous.alias !== undefined
        ? `deprecated ambiguous ProviderBinding alias cannot compile an exact provider identity: ${ambiguous.alias}`
        : `ProviderBinding ${ambiguous.provider} must declare moduleLocalName before it can compile an exact provider identity`,
      { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
    );
  }
  const requirements = resolved.map((entry) => ({
    source: canonicalProviderAddress(entry.provider),
    moduleLocalName: entry.moduleLocalName!,
    ...(entry.childAlias ? { childAlias: entry.childAlias } : {}),
    allowed: true,
    credentialRequired: true,
  }));
  return validateRequiredProviderBindingIdentities(requirements);
}

function providerTypeLocalName(source: string): string {
  const canonical = canonicalProviderAddress(source);
  return canonical.split("/").at(-1) ?? canonical;
}

/**
 * A pre-v1 source-less binding may omit moduleLocalName for the provider's
 * default configuration. Recover only that one conservative identity from the
 * already-pinned legacy requirement; aliases and child configurations remain
 * fail-closed because their identity cannot be inferred safely.
 */
function legacyDefaultProviderBindingsForSourcelessDestroy(
  bindings: readonly ResolvedCapsuleProviderBinding[],
  requirements: readonly CapsuleProviderRequirement[],
): readonly ResolvedCapsuleProviderBinding[] {
  return bindings.map((binding) => {
    if (
      binding.alias !== undefined ||
      binding.moduleLocalName !== undefined ||
      binding.childAlias !== undefined
    ) {
      return binding;
    }
    const requirement = requirements.find(
      (candidate) =>
        canonicalProviderAddress(candidate.source) ===
          canonicalProviderAddress(binding.provider) &&
        candidate.childAlias === undefined &&
        candidate.moduleLocalName === providerTypeLocalName(binding.provider),
    );
    return requirement
      ? { ...binding, moduleLocalName: requirement.moduleLocalName }
      : binding;
  });
}

function rootProviderRequirementsForGeneratedRoot(
  requirements: readonly Pick<
    CapsuleRootProviderRequirement,
    "source" | "moduleLocalName" | "childAlias" | "version"
  >[],
): readonly RootProviderRequirement[] {
  return requirements.map((requirement) => ({
    source: requirement.source,
    moduleLocalName: requirement.moduleLocalName,
    ...(requirement.childAlias
      ? { childAlias: requirement.childAlias }
      : {}),
    ...(requirement.version ? { version: requirement.version } : {}),
  }));
}

const MAX_AUTO_CAPTURED_ROOT_OUTPUTS = 128;

function genericCapsuleWorkspaceOutputAllowlist(
  configured: InstallConfig["outputAllowlist"],
  sourceFiles: readonly OpenTofuCapsuleSourceFile[] | undefined,
  rootModuleOutputs:
    CapsuleCompatibilityReport["rootModuleOutputs"] | undefined,
  interfaceSources: readonly string[] = [],
): InstallConfig["outputAllowlist"] {
  const sourceOutputDeclarations = sourceFiles
    ? collectRootModuleOutputDeclarations(sourceFiles)
    : [];
  const reportOutputDeclarations = rootModuleOutputs ?? [];
  if (
    reportOutputDeclarations.some(
      (output) =>
        !output ||
        typeof output !== "object" ||
        typeof output.name !== "string" ||
        typeof output.sensitive !== "boolean" ||
        typeof output.ephemeral !== "boolean",
    )
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "Compatibility report lacks current OpenTofu Output metadata; run compatibility_check again",
      { reason: "compatibility_report_output_metadata_missing" },
    );
  }
  const outputDeclarations =
    reportOutputDeclarations.length > 0
      ? reportOutputDeclarations
      : sourceOutputDeclarations;
  const outputDeclarationByName = new Map(
    outputDeclarations.map((output) => [output.name, output]),
  );
  const configuredSourceEntries = Object.values(configured);
  const configuredSources = [
    ...new Set(configuredSourceEntries.map((entry) => entry.from)),
  ].sort((left, right) => left.localeCompare(right));
  const configuredSourceSet = new Set(configuredSources);
  const interfaceSourceNames = [...new Set(interfaceSources)].sort(
    (left, right) => left.localeCompare(right),
  );
  const priorityNames = [
    ...new Set([...interfaceSourceNames, ...configuredSources]),
  ];
  if (priorityNames.length > MAX_AUTO_CAPTURED_ROOT_OUTPUTS) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `Interface/public Output mappings require ${priorityNames.length} root ` +
        `Outputs, exceeding the ${MAX_AUTO_CAPTURED_ROOT_OUTPUTS} capture limit`,
    );
  }
  const ephemeralPriorityNames = priorityNames.filter(
    (name) => outputDeclarationByName.get(name)?.ephemeral === true,
  );
  if (ephemeralPriorityNames.length > 0) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `Ephemeral root Outputs cannot be projected or re-exported: ${ephemeralPriorityNames.join(", ")}`,
      { reason: "ephemeral_output_projection_unsupported" },
    );
  }
  const configuredSensitiveSources = new Set(
    configuredSourceEntries
      .filter((entry) => entry.sensitive === true)
      .map((entry) => entry.from),
  );
  const discoveredSources = [
    ...new Set(outputDeclarations.map((output) => output.name)),
  ]
    .filter(
      (name) =>
        outputDeclarationByName.get(name)?.ephemeral !== true &&
        !configuredSourceSet.has(name) &&
        !interfaceSourceNames.includes(name),
    )
    .sort((left, right) => left.localeCompare(right));
  const outputNames = [...priorityNames, ...discoveredSources].slice(
    0,
    MAX_AUTO_CAPTURED_ROOT_OUTPUTS,
  );
  const allowlist: Record<string, OutputAllowlistEntry> = {};
  for (const name of outputNames) {
    const sensitive =
      outputDeclarationByName.get(name)?.sensitive === true ||
      configuredSensitiveSources.has(name);
    allowlist[name] = {
      from: name,
      type: "json",
      ...(sensitive ? { sensitive: true } : {}),
    };
  }
  return allowlist;
}

function lifecycleActionsForPlan(
  installConfig: InstallConfig,
  runnerProfile: RunnerProfile,
): InstallConfig["lifecycleActions"] {
  const actions = installConfig.lifecycleActions ?? [];
  if (actions.length === 0) return undefined;
  if (actions.length > 20) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "lifecycleActions must contain at most 20 actions",
    );
  }
  const policy = installConfig.policy.lifecycleActions;
  if (!policy) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "lifecycleActions require policy.lifecycleActions",
    );
  }
  const profileCapabilities = new Set(runnerProfile.capabilities ?? []);
  const actionsById = new Map(actions.map((action) => [action.id, action]));
  for (const action of actions) {
    if (
      action.apiVersion !== "takosumi.dev/v1alpha1" ||
      (action.kind !== "command" && action.kind !== "resource_migration")
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `lifecycle action ${action.id} uses an unsupported version or kind`,
      );
    }
    if (!policy.allowedExecutors.includes(action.executor)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `lifecycle action ${action.id} executor is not allowed by InstallConfig policy`,
      );
    }
    if (!policy.allowedRunnerCapabilities.includes(action.runnerCapability)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `lifecycle action ${action.id} capability is not allowed by InstallConfig policy`,
      );
    }
    if (
      action.executor === "runner" &&
      !profileCapabilities.has(action.runnerCapability)
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `lifecycle action ${action.id} requires unavailable runner capability ${action.runnerCapability}`,
      );
    }
    if (
      action.kind === "command" &&
      action.useProviderCredentials === true &&
      (action.executor !== "runner" || policy.allowProviderCredentials !== true)
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `lifecycle action ${action.id} is not allowed to use provider credentials`,
      );
    }
    if (action.kind === "command" && action.cleanupFor !== undefined) {
      if (action.phase !== "pre_destroy") {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `lifecycle action ${action.id} cleanupFor is supported only on pre_destroy actions`,
        );
      }
      const paired = actionsById.get(action.cleanupFor);
      if (!paired || paired.phase !== "post_apply") {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `lifecycle action ${action.id} cleanupFor must reference a post_apply action`,
        );
      }
    }
  }
  assertRunnerLifecycleCredentialModes(actions);
  return actions;
}

function latestOutputAtGeneration(
  outputs: readonly Output[],
  stateGeneration: number,
): Output | undefined {
  return outputs
    .filter((snapshot) => snapshot.stateGeneration === stateGeneration)
    .sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) ||
        right.id.localeCompare(left.id),
    )[0];
}

function assertRestoreRunnerResult(
  result: OpenTofuRestoreResult | undefined,
  runId: string,
  logicalTargetStateRef: string,
  generation: number,
): asserts result is OpenTofuRestoreResult {
  const state = result?.state;
  const authority = state?.restoreAuthority;
  const validAuthority =
    authority !== undefined &&
    authority.kind === "takosumi.runner-restore-ack@v1" &&
    Number.isSafeInteger(authority.version) &&
    authority.version > 0 &&
    Number.isSafeInteger(authority.fence) &&
    authority.fence > 0 &&
    typeof authority.operationId === "string" &&
    authority.operationId.trim().length > 0 &&
    typeof authority.stateEtag === "string" &&
    authority.stateEtag.trim().length > 0;
  if (
    !state ||
    state.generation !== generation ||
    typeof state.stateRef !== "string" ||
    state.stateRef.trim().length === 0 ||
    typeof state.logicalTargetStateRef !== "string" ||
    state.logicalTargetStateRef !== logicalTargetStateRef ||
    typeof state.digest !== "string" ||
    state.digest.trim().length === 0 ||
    state.runId !== runId ||
    !Number.isSafeInteger(state.ciphertextLength) ||
    state.ciphertextLength < 0 ||
    !validAuthority
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `runner restore returned an incomplete or non-authoritative acknowledgement for run ${runId}`,
      { reason: "restore_acknowledgement_invalid" },
    );
  }
}

function restoreSourceStateFromStateVersion(
  state: StateVersion,
): OpenTofuRestoreSourceState {
  return {
    stateVersionId: state.id,
    workspaceId: state.workspaceId,
    capsuleId: state.capsuleId,
    environment: state.environment,
    generation: state.generation,
    stateRef: state.stateRef,
    digest: state.digest,
    createdByRunId: state.createdByRunId,
  };
}

async function stateVersionIdForApplyRun(applyRunId: string): Promise<string> {
  // One ApplyRun owns at most one StateVersion. Derive its ledger identity from
  // a domain-separated digest so a non-landed commit tail reconstructs the
  // exact id without persisting a premature StateVersion pointer on the Run.
  const digest = await stableJsonDigest({
    kind: "takosumi.state-version-id@v1",
    applyRunId,
  });
  return `state_${digest.slice("sha256:".length)}`;
}

async function outputIdForApplyRun(applyRunId: string): Promise<string> {
  // One ApplyRun owns at most one Output. Keep this coordinate deterministic
  // across a lost acknowledgement so a retry cannot manufacture a new output
  // id that disagrees with the runner's durable execution evidence.
  const digest = await stableJsonDigest({
    kind: "takosumi.output-id@v1",
    applyRunId,
  });
  return `out_${digest.slice("sha256:".length)}`;
}

function sameRunExecutionCommit(
  left: RunExecutionCommit,
  right: RunExecutionCommit,
): boolean {
  if ("destroyed" in left || "destroyed" in right) {
    return (
      "destroyed" in left &&
      "destroyed" in right &&
      left.destroyed === true &&
      right.destroyed === true &&
      left.stateVersionId === right.stateVersionId
    );
  }
  if ("outputId" in left || "outputId" in right) {
    return (
      "outputId" in left &&
      "outputId" in right &&
      left.stateVersionId === right.stateVersionId &&
      left.outputId === right.outputId
    );
  }
  return left.stateVersionId === right.stateVersionId;
}

/**
 * The runner's installation report and the value-free evidence must describe
 * the exact same provider package set.  Source addresses are canonicalized so
 * a bare `namespace/type` and its fully-qualified registry spelling compare
 * identically; duplicate rows are retained so aliased instances cannot be
 * collapsed into one attestation.  The installed digest is the immutable
 * package identity (and therefore carries the exact resolved version).
 */
function executionProviderArtifactsMatch(
  requiredProviders: readonly string[],
  installation:
    | readonly {
        readonly provider: string;
        readonly attested?: boolean;
        readonly installedDigest?: string;
      }[]
    | undefined,
  evidence: RunExecutionEvidence["authority"]["providerArtifacts"],
): boolean {
  const required = requiredProviders
    .filter((provider) => !isOpenTofuBuiltinProviderSource(provider))
    .map(canonicalProviderAddress)
    .sort();
  const installed = (installation ?? [])
    .filter((entry) => !isOpenTofuBuiltinProviderSource(entry.provider))
    .map((entry) => ({
      source: canonicalProviderAddress(entry.provider),
      digest: entry.installedDigest,
      attested: entry.attested === true,
    }))
    .sort((left, right) =>
      left.source === right.source
        ? (left.digest ?? "").localeCompare(right.digest ?? "")
        : left.source.localeCompare(right.source),
    );
  const attested = evidence
    .map((entry) => ({
      source: canonicalProviderAddress(entry.source),
      digest: entry.digest,
    }))
    .sort((left, right) =>
      left.source === right.source
        ? left.digest.localeCompare(right.digest)
        : left.source.localeCompare(right.source),
    );
  if (
    required.length !== installed.length ||
    required.length !== attested.length
  ) {
    return false;
  }
  if (required.some((source, index) => source !== installed[index]?.source)) {
    return false;
  }
  return attested.every(
    (entry, index) =>
      entry.source === installed[index]?.source &&
      entry.digest === installed[index]?.digest &&
      installed[index]?.attested === true &&
      /^sha256:[0-9a-f]{64}$/u.test(entry.digest),
  );
}

function assertPinnedLifecycleRunnerCapabilities(
  actions: InstallConfig["lifecycleActions"],
  runnerProfile: RunnerProfile,
): void {
  const profileCapabilities = new Set(runnerProfile.capabilities ?? []);
  for (const action of actions ?? []) {
    if (
      action.executor === "runner" &&
      !profileCapabilities.has(action.runnerCapability)
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `lifecycle action ${action.id} requires unavailable runner capability ${action.runnerCapability}`,
      );
    }
  }
  assertRunnerLifecycleCredentialModes(actions ?? []);
}

function assertRunnerLifecycleCredentialModes(
  actions: readonly InstallConfigLifecycleAction[],
): void {
  for (const phase of ["post_apply", "pre_destroy"] as const) {
    const runnerActions = actions.filter(
      (action): action is InstallConfigLifecycleCommandAction =>
        action.kind === "command" &&
        action.phase === phase &&
        action.executor === "runner",
    );
    const credentialActions = runnerActions.filter(
      (action) => action.useProviderCredentials === true,
    );
    if (
      credentialActions.length > 0 &&
      credentialActions.length !== runnerActions.length
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `${phase} runner lifecycle actions must all opt in to provider credentials or all run without them`,
      );
    }
  }
}

interface CorePlanElapsedTimings {
  readonly preClaimPreparationMs: number;
  readonly claimMs: number;
  readonly resolveRunEnvironmentMs: number;
  readonly providerBindingResolutionMs: number;
  readonly credentialMintMs: number;
  readonly brokerBindingResolutionMs: number;
  readonly brokerPrePolicyMs: number;
  readonly brokerRuntimeInputsMs: number;
  readonly vaultMintMs: number;
  readonly credentialValidationMs: number;
  readonly postMintPolicyAuditMs: number;
  readonly dispatchPreparationMs: number;
  readonly renewalOutsideRunnerMs: number;
  readonly runnerPlanMs: number;
}

function finiteElapsedMs(startedAt: number, finishedAt: number): number {
  const elapsed = finishedAt - startedAt;
  return Number.isFinite(elapsed) ? Math.max(0, elapsed) : 0;
}

function corePlanElapsedDiagnostic(timings: CorePlanElapsedTimings): RunDiagnostic {
  return {
    severity: "info",
    code: "core_plan_elapsed_timings",
    message: "core Plan elapsed timings (ms)",
    detail: JSON.stringify(timings),
  };
}

/** Shared dependencies the controller injects into its single RunEngine. */
export interface RunEngineDependencies {
  readonly validateUninstallRequester?: import("../../capsules/uninstall_authorization.ts").UninstallRequesterValidator;
  readonly store: OpenTofuControlStore;
  readonly appOwnership?: Pick<import("../../app-ownership/store.ts").AppOwnershipStore, "getOwnership">;
  /** Exact executor-id to runner adapter bindings supplied by the host. */
  readonly runnerExecutors: OpenTofuRunnerExecutorRegistry;
  readonly sourcesService?: SourcesService;
  readonly artifactReferenceAllocator?: ArtifactReferenceAllocator;
  readonly defaultRunnerProfileId: string;
  readonly newId: (prefix: string) => string;
  readonly now: () => number;
  readonly enqueueRun: EnqueueRun;
  /** Whether ledger-tail retries can be handed to an external queue owner. */
  readonly enqueueArtifactLedgerRetry: boolean;
  readonly capsuleCoordination?: CapsuleCoordination;
  readonly runRenewalIntervalMs: number;
  readonly activity: ActivityRecorder;
  readonly releaseActivator?: ReleaseActivator;
  readonly observability?: Pick<ObservabilitySink, "recordMetric">;
  readonly metricTags: Record<string, string>;
  readonly allowOperatorScopedProviderConnections: boolean;
  readonly operatorProviderConnections: readonly ProviderConnection[];
  readonly runnerProfiles: readonly RunnerProfile[];
  /** Host-pinned immutable execution artifacts for new mutations. */
  readonly executionEvidenceAuthority?: Pick<
    RunExecutionAuthority,
    "controllerArtifact" | "runnerArtifact" | "executorArtifact"
  >;
  readonly seededProfiles: Promise<void>;
  readonly runQuery: RunQueryService;
  readonly billing: BillingService;
  readonly drift: DriftService;
  readonly runEnv: RunEnvResolver;
  readonly verification: RunVerificationService;
  readonly planResolution: PlanResolutionService;
  readonly hasVerifiedAccountScope: (connection: ProviderConnection, observedAt?: number) => boolean;
  readonly preserveDestroyCredentialDelivery: PreserveDestroyCredentialDelivery;
  readonly recoverRevokedDestroyCredentialShape: RecoverRevokedDestroyCredentialShape;
  readonly privateRunFileGrantMinter?: PrivateRunFileGrantMinter;
  readonly privateRunFileGrantNow?: () => number;
  readonly privateRunFileRefreshIntervalMs?: number;
  readonly moduleVariableMaterializer?: CapsuleModuleVariableMaterializer;
  readonly runtimeSecretFileMaterializer?: RuntimeSecretFileMaterializer;
  readonly runtimeInputMaterializer?: RuntimeInputMaterializer;
  readonly sourceLifecycle: SourceLifecycleService;
  readonly capsules: CapsuleQuery;
  readonly runSerialized: RunSerialized;
}

interface PreparedApplyReceiptDispatch {
  readonly envDispatch: RunExecutionDispatch;
  readonly persistGeneration: number;
  readonly providerInstallationPolicy: { readonly requireMirror: boolean } | undefined;
  readonly executionEvidenceCommit: RunExecutionCommit;
  readonly executionEvidenceAuthority: Pick<RunExecutionAuthority, "controllerArtifact" | "runnerArtifact" | "executorArtifact">;
}
interface RecoveredApplyReceipt extends PreparedApplyReceiptDispatch {
  readonly result: OpenTofuApplyResult;
  readonly confirm: (rawOutputRef: string) => Promise<OpenTofuApplyResult>;
}

export class RunEngine {
  readonly #validateUninstallRequester?: import("../../capsules/uninstall_authorization.ts").UninstallRequesterValidator;
  readonly #store: OpenTofuControlStore;
  readonly #appOwnership?: Pick<import("../../app-ownership/store.ts").AppOwnershipStore, "getOwnership">;
  readonly #runnerExecutors: OpenTofuRunnerExecutorRegistry;
  readonly #sourcesService?: SourcesService;
  readonly #artifactReferenceAllocator?: ArtifactReferenceAllocator;
  readonly #defaultRunnerProfileId: string;
  readonly #newId: (prefix: string) => string;
  readonly #now: () => number;
  readonly #enqueueRun: EnqueueRun;
  readonly #enqueueArtifactLedgerRetry: boolean;
  readonly #capsuleCoordination?: CapsuleCoordination;
  readonly #runRenewalIntervalMs: number;
  readonly #activity: ActivityRecorder;
  readonly #releaseActivator?: ReleaseActivator;
  readonly #observability?: Pick<ObservabilitySink, "recordMetric">;
  readonly #metricTags: Record<string, string>;
  readonly #allowOperatorScopedProviderConnections: boolean;
  readonly #operatorProviderConnections: readonly ProviderConnection[];
  readonly #runnerProfilesById: ReadonlyMap<string, RunnerProfile>;
  readonly #executionEvidenceAuthority?: Pick<
    RunExecutionAuthority,
    "controllerArtifact" | "runnerArtifact" | "executorArtifact"
  >;
  readonly #seededProfiles: Promise<void>;
  readonly #runQuery: RunQueryService;
  readonly #billing: BillingService;
  readonly #drift: DriftService;
  readonly #runEnv: RunEnvResolver;
  readonly #verification: RunVerificationService;
  readonly #planResolution: PlanResolutionService;
  readonly #hasVerifiedAccountScope: (connection: ProviderConnection, observedAt?: number) => boolean;
  readonly #preserveDestroyCredentialDelivery: PreserveDestroyCredentialDelivery;
  readonly #recoverRevokedDestroyCredentialShape: RecoverRevokedDestroyCredentialShape;
  readonly #privateRunFileGrantMinter?: PrivateRunFileGrantMinter;
  readonly #privateRunFileGrantNow: () => number;
  readonly #privateRunFileRefreshIntervalMs: number;
  readonly #moduleVariableMaterializer?: CapsuleModuleVariableMaterializer;
  readonly #runtimeSecretFileMaterializer?: RuntimeSecretFileMaterializer;
  readonly #runtimeInputMaterializer?: RuntimeInputMaterializer;
  readonly #sourceLifecycle: SourceLifecycleService;
  readonly #capsules: CapsuleQuery;
  readonly #runSerialized: RunSerialized;
  #connectionsService?: ConnectionsService;
  #terminalObserver?: (run: PlanRun | ApplyRun) => Promise<void>;
  #postApplyLeaseReleasedObserver?: (
    run: ApplyRun,
    materializationSourceApplyRunId?: string,
  ) => Promise<void>;
  #planQueuedObserver?: (run: PlanRun) => Promise<void>;
  #applyQueuedObserver?: (run: ApplyRun) => Promise<void>;
  #restoreObserver?: (event: RestoreRunLifecycleEvent) => Promise<void>;
  #interfaceOutputSources?: (input: {
    readonly workspaceId: string;
    readonly capsuleId: string;
  }) => Promise<readonly string[]>;

  constructor(deps: RunEngineDependencies) {
    this.#validateUninstallRequester = deps.validateUninstallRequester;
    this.#store = deps.store;
    this.#appOwnership = deps.appOwnership;
    this.#runnerExecutors = deps.runnerExecutors;
    this.#sourcesService = deps.sourcesService;
    this.#artifactReferenceAllocator = deps.artifactReferenceAllocator;
    this.#defaultRunnerProfileId = deps.defaultRunnerProfileId;
    this.#newId = deps.newId;
    this.#now = deps.now;
    this.#enqueueRun = deps.enqueueRun;
    this.#enqueueArtifactLedgerRetry = deps.enqueueArtifactLedgerRetry;
    this.#capsuleCoordination = deps.capsuleCoordination;
    this.#runRenewalIntervalMs = deps.runRenewalIntervalMs;
    this.#activity = deps.activity;
    this.#releaseActivator = deps.releaseActivator;
    this.#observability = deps.observability;
    this.#metricTags = deps.metricTags;
    this.#allowOperatorScopedProviderConnections =
      deps.allowOperatorScopedProviderConnections;
    this.#operatorProviderConnections = deps.operatorProviderConnections;
    this.#runnerProfilesById = new Map(
      deps.runnerProfiles.map((profile) => [profile.id, profile]),
    );
    this.#executionEvidenceAuthority = deps.executionEvidenceAuthority;
    this.#seededProfiles = deps.seededProfiles;
    this.#runQuery = deps.runQuery;
    this.#billing = deps.billing;
    this.#drift = deps.drift;
    this.#runEnv = deps.runEnv;
    this.#verification = deps.verification;
    this.#planResolution = deps.planResolution;
    this.#hasVerifiedAccountScope = deps.hasVerifiedAccountScope;
    this.#preserveDestroyCredentialDelivery = deps.preserveDestroyCredentialDelivery;
    this.#recoverRevokedDestroyCredentialShape = deps.recoverRevokedDestroyCredentialShape;
    this.#privateRunFileGrantMinter = deps.privateRunFileGrantMinter;
    this.#privateRunFileGrantNow = deps.privateRunFileGrantNow ?? Date.now;
    const privateRefreshIntervalMs = deps.privateRunFileRefreshIntervalMs ?? 10_000;
    if (!Number.isSafeInteger(privateRefreshIntervalMs) ||
      privateRefreshIntervalMs < 1 || privateRefreshIntervalMs > 60_000) {
      throw new TypeError("private Run file refresh interval is invalid");
    }
    this.#privateRunFileRefreshIntervalMs = privateRefreshIntervalMs;
    this.#moduleVariableMaterializer = deps.moduleVariableMaterializer;
    this.#runtimeSecretFileMaterializer = deps.runtimeSecretFileMaterializer;
    this.#runtimeInputMaterializer = deps.runtimeInputMaterializer;
    this.#sourceLifecycle = deps.sourceLifecycle;
    this.#capsules = deps.capsules;
    this.#runSerialized = deps.runSerialized;
  }

  setTerminalObserver(
    observer: ((run: PlanRun | ApplyRun) => Promise<void>) | undefined,
  ): void {
    this.#terminalObserver = observer;
  }

  /**
   * Installs the fast-path hook for a successful Apply after its outer
   * Capsule/plan lease has fully released. This remains separate from the
   * terminal observer, whose existing lifecycle notifications run inside the
   * lease and must retain their current semantics.
   */
  setPostApplyLeaseReleasedObserver(
    observer:
      | ((
          run: ApplyRun,
          materializationSourceApplyRunId?: string,
        ) => Promise<void>)
      | undefined,
  ): void {
    this.#postApplyLeaseReleasedObserver = observer;
  }

  setPlanQueuedObserver(
    observer: ((run: PlanRun) => Promise<void>) | undefined,
  ): void {
    this.#planQueuedObserver = observer;
  }

  setApplyQueuedObserver(
    observer: ((run: ApplyRun) => Promise<void>) | undefined,
  ): void {
    this.#applyQueuedObserver = observer;
  }

  setRestoreObserver(
    observer: ((event: RestoreRunLifecycleEvent) => Promise<void>) | undefined,
  ): void {
    this.#restoreObserver = observer;
  }

  setInterfaceOutputSourcesResolver(
    resolver:
      | ((input: {
          readonly workspaceId: string;
          readonly capsuleId: string;
        }) => Promise<readonly string[]>)
      | undefined,
  ): void {
    this.#interfaceOutputSources = resolver;
  }

  async #notifyApplyQueued(run: ApplyRun): Promise<void> {
    if (!this.#applyQueuedObserver) return;
    try {
      await this.#applyQueuedObserver(run);
    } catch (error) {
      log.warn("service.deploy_control.apply_queued_observer_failed", {
        runId: run.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #notifyTerminal(run: PlanRun | ApplyRun): Promise<void> {
    if (!this.#terminalObserver) return;
    try {
      await this.#terminalObserver(run);
    } catch (error) {
      log.warn("service.deploy_control.terminal_observer_failed", {
        runId: run.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #notifyPostApplyLeaseReleased(
    response: ApplyRunExecutionResponse,
  ): Promise<void> {
    const run = response.applyRun;
    const materializationSourceApplyRunId =
      response[APPLY_MATERIALIZATION_SOURCE_RUN_ID] ?? run.id;
    if (
      response[APPLY_EXECUTION_LEASE_LOST] === true ||
      run.status !== "succeeded" ||
      run.operation === "destroy" ||
      !this.#postApplyLeaseReleasedObserver
    ) {
      return;
    }
    try {
      await this.#postApplyLeaseReleasedObserver(
        run,
        materializationSourceApplyRunId,
      );
    } catch (error) {
      // The Apply commit is already authoritative. A transient fast-path
      // failure must leave the durable intent for the scheduled recovery
      // drainer rather than rewriting or failing the committed run.
      log.warn("service.deploy_control.post_apply_lease_released_failed", {
        runId: run.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #notifyPlanQueued(run: PlanRun): Promise<void> {
    if (!this.#planQueuedObserver) return;
    try {
      await this.#planQueuedObserver(run);
    } catch (error) {
      log.warn("service.deploy_control.plan_queued_observer_failed", {
        runId: run.id,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  async #notifyRestore(event: RestoreRunLifecycleEvent): Promise<void> {
    if (!this.#restoreObserver) return;
    try {
      await this.#restoreObserver(event);
    } catch (error) {
      log.warn("service.deploy_control.restore_observer_failed", {
        runId: event.run.id,
        phase: event.phase,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }

  // ---- public bridges: invoked by controller-side collaborator callbacks ----
  // (the controller's BillingService / DriftService / RunCredentialBroker /
  // RunEnvResolver / RunVerificationService / PlanResolutionService / source
  // lifecycle wire their callbacks to these so the shared run-lifecycle helpers
  // keep a single owner here, while the private bodies stay byte-identical.)

  getApplyRun(id: string): Promise<ApplyRunResponse> {
    return this.#capsules.getApplyRun(id);
  }

  shouldProcessRun(
    status: RunStatus,
    heartbeatAt: number | undefined,
  ): boolean {
    return this.#shouldProcessRun(status, heartbeatAt);
  }

  recordActivity(event: RecordActivityArgs): Promise<void> {
    return this.#recordActivity(event);
  }

  createCapsulePlanRun(
    capsuleId: string,
    destroy: boolean,
    context: DeployControlActorContext,
    internal: CreateCapsulePlanInternal = {},
  ): Promise<PlanRunResponse> {
    return this.#createCapsulePlanRun(capsuleId, destroy, context, internal);
  }

  resolveRunProviderBindings(
    planRun: PlanRun,
  ): Promise<readonly ResolvedCapsuleProviderBinding[] | undefined> {
    return this.#resolveRunProviderBindings(planRun);
  }

  /**
   * Value-free run-scoped sensitive input wiring the Plan pinned into the
   * private run-inputs sidecar. The credential broker fences the Apply-time
   * derivation against it; nothing here is or contains a value.
   */
  async runtimeInputsForPlanRun(
    planRun: PlanRun,
  ): Promise<readonly DispatchRuntimeInputs[] | undefined> {
    const inputs = await this.#requirePreparedPlanRunInputs(planRun);
    return inputs.runtimeInputs;
  }

  async #mintPrivateRunFileDispatch(
    planRun: PlanRun,
    slots: InstallConfig["privateRunFiles"],
    runId: string,
    leaseToken: string,
    profile: RunnerProfile,
  ): Promise<MintedPrivateRunFiles | undefined> {
    if (!slots?.length) return undefined;
    const capsuleId = planRun.capsuleId;
    const epoch = planRun.capsuleExecutionAuthorityEpoch;
    const minter = this.#privateRunFileGrantMinter;
    if (
      !capsuleId || !epoch || !Number.isSafeInteger(epoch) ||
      !leaseToken || !minter
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "private Run file grant service is unavailable for this Capsule Run",
        { reason: "private_run_file_grant_unavailable" },
      );
    }
    const capsule = await this.#store.getCapsule(capsuleId);
    const currentEpoch = await this.#store.getCapsuleExecutionAuthorityEpoch(
      capsuleId,
    );
    if (
      !capsule || capsule.workspaceId !== planRun.workspaceId ||
      currentEpoch !== epoch
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Capsule execution authority changed before private Run file grant minting",
        { reason: "private_run_file_authority_changed" },
      );
    }
    const scopeBase = {
      workspaceId: capsule.workspaceId,
      capsuleId,
      environment: capsule.environment,
    };
    const authority: PrivateRunFileAuthority = {
      runId,
      executionAuthorityEpoch: epoch,
      leaseToken,
    };
    const operations: readonly PrivateRunFileOperation[] = [
      "read",
      "commit",
      "resolve",
    ];
    const maxRunSeconds = profile.resourceLimits?.maxRunSeconds ?? 900;
    // The grant codec's default clock is Date.now(); use a separate wall clock
    // instead of the Run lifecycle clock. Tests inject both codec and Core clocks.
    const grantNow = this.#privateRunFileGrantNow();
    if (!Number.isSafeInteger(grantNow) || grantNow < 0) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "private Run file grant clock is unavailable",
        { reason: "private_run_file_grant_unavailable" },
      );
    }
    const expiresAt = grantNow + maxRunSeconds * 1_000 +
      PRIVATE_RUN_FILE_GRANT_DISPATCH_MARGIN_MS;
    if (!Number.isSafeInteger(expiresAt)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "private Run file grant clock is unavailable",
        { reason: "private_run_file_grant_unavailable" },
      );
    }
    const dispatch: PrivateRunFileDispatch[] = [];
    try {
      for (const { slot } of slots) {
        const scope: PrivateRunFileScope = { ...scopeBase, slot };
        const minted = await minter.mint({
          scope,
          authority,
          operations,
          expiresAt,
        });
        if (
          typeof minted.endpoint !== "string" || !minted.endpoint.trim() ||
          typeof minted.grant !== "string" || !minted.grant.trim()
        ) {
          throw new Error("invalid private run file grant result");
        }
        const parsedEndpoint = new URL(minted.endpoint);
        if (
          (parsedEndpoint.protocol !== "http:" && parsedEndpoint.protocol !== "https:") ||
          parsedEndpoint.username || parsedEndpoint.password || parsedEndpoint.search ||
          parsedEndpoint.hash || parsedEndpoint.pathname !== "/internal/private-run-files/v1"
        ) throw new Error("invalid private run file endpoint");
        dispatch.push({
          slot,
          endpoint: parsedEndpoint.toString().replace(/\/$/u, ""),
          grant: minted.grant,
        });
      }
    } catch {
      // A mint failure may contain an opaque bearer token or host-private detail.
      throw new OpenTofuControllerError(
        "failed_precondition",
        "private Run file grant could not be issued",
        { reason: "private_run_file_grant_unavailable" },
      );
    }
    return { files: dispatch, expiresAt };
  }

  #assertPrivateRunFileGrantLifetime(
    profile: RunnerProfile,
    slots: InstallConfig["privateRunFiles"],
  ): void {
    if (!slots?.length) return;
    const maxRunSeconds = profile.resourceLimits?.maxRunSeconds ?? 900;
    if (
      !Number.isSafeInteger(maxRunSeconds) || maxRunSeconds <= 0 ||
      maxRunSeconds * 1_000 + PRIVATE_RUN_FILE_GRANT_DISPATCH_MARGIN_MS >
        PRIVATE_RUN_FILE_GRANT_MAX_TTL_MS
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Runner profile exceeds the private Run file grant lifetime",
        { reason: "private_run_file_grant_lifetime_unsupported" },
      );
    }
  }

  async #assertPrivateRunFileRefreshCapability(
    profile: RunnerProfile,
    slots: InstallConfig["privateRunFiles"],
    owner: PrivateRunFileRefreshOwner,
  ): Promise<void> {
    if (!slots?.length) return;
    if (slots.length > MAX_PRIVATE_RUN_FILE_DISPATCHES) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "private Run file slot count exceeds the Runner descriptor bound",
        { reason: "private_run_file_refresh_unavailable" },
      );
    }
    const runner = this.#runnerForProfile(profile);
    if (!runner.assertPrivateRunFileRefreshCapability ||
      !runner.refreshPrivateRunFiles) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Runner cannot refresh private Run file grants",
        { reason: "private_run_file_refresh_unavailable" },
      );
    }
    await runner.assertPrivateRunFileRefreshCapability({
      owner,
      runnerRunId: owner.id,
    });
  }

  /** Secret exposure policy of the profile a run dispatches to (credential gate). */
  async runnerSecretExposurePolicy(
    planRun: PlanRun,
  ): Promise<RunnerSecretExposurePolicy | undefined> {
    const profile = await this.#requireRunnerProfile(planRun.runnerProfileId);
    return profile.secretExposurePolicy;
  }

  policyForPlanRun(planRun: PlanRun): Promise<PolicyConfig | undefined> {
    return this.#policyForPlanRun(planRun);
  }

  assertCompatibilityReportRunnable(
    report: CapsuleCompatibilityReport,
    policy?: PolicyConfig,
  ): void {
    this.#assertCompatibilityReportRunnable(report, policy);
  }

  resolveCapsuleProviderBindingsForRun(
    capsule: Capsule,
    requiredProviders: readonly CapsuleProviderRequirement[],
  ): Promise<readonly ResolvedCapsuleProviderBinding[]> {
    return this.#resolveCapsuleProviderBindingsForRun(
      capsule,
      requiredProviders,
    );
  }

  createPlanRun(
    request: CreatePlanRunRequest,
    context: DeployControlActorContext = {},
    internal: PlanRunInternalContext = {},
  ): Promise<PlanRunResponse> {
    return this.#createPlanRun(request, context, internal);
  }

  async #createPlanRun(
    request: InternalCreatePlanRunRequest,
    context: DeployControlActorContext,
    internal: RunEnginePlanRunInternalContext,
  ): Promise<PlanRunResponse> {
    return await this.#dispatchPreparedPlanRun(
      await this.#preparePlanRun(request, context, internal),
    );
  }

  /**
   * Durably creates or adopts one complete Plan and publishes its queued
   * notification. Runner delivery is deliberately a separate awaited step:
   * local dispatch executes OpenTofu inline and is not Plan creation latency.
   */
  async #preparePlanRun(
    request: InternalCreatePlanRunRequest,
    context: DeployControlActorContext,
    internal: RunEnginePlanRunInternalContext,
    onPlanSaveStarted?: (planRunId: string) => void,
  ): Promise<PreparedPlanRun> {
    const workspaceId = request.workspaceId;
    requireNonEmptyString(workspaceId, "workspaceId");
    let expectedWorkspaceManagementAuthority =
      internal.expectedWorkspaceManagementAuthority;
    if (expectedWorkspaceManagementAuthority === undefined) {
      try {
        expectedWorkspaceManagementAuthority =
          await this.#captureWorkspaceManagementAuthority(workspaceId);
      } catch (error) {
        // A retry carrying an exact, already durable PlanRun id is a read-only
        // idempotency probe. It may continue through preparation while the
        // Workspace is draining; the store's existing-row branch will verify
        // the request without admitting any new Run or sidecar.
        if (
          !isWorkspaceManagementAdmissionConflict(error) ||
          internal.planRunId === undefined ||
          !(await this.#existingPlanReadAllowedDuringQuiescence(
            workspaceId,
            internal.planRunId,
          ))
        ) {
          throw error;
        }
      }
    }
    const requestCapsuleId = request.capsuleId;
    const operation =
      request.operation ?? (requestCapsuleId ? "update" : "create");
    const compatibilityReportId =
      operation === "destroy" ? undefined : internal.compatibilityReportId;
    const legacySourcelessDestroyRecovery =
      internal.legacySourcelessDestroyRecovery === true;
    if (legacySourcelessDestroyRecovery) {
      if (
        !requestCapsuleId ||
        operation !== "destroy" ||
        request.source.kind !== "operator_module" ||
        !internal.genericRootDispatch?.generatedRoot ||
        !internal.genericRootDispatch.operatorModule ||
        internal.sourceSnapshotId !== undefined
      ) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "legacy source-less recovery requires an exact Capsule destroy with an operator module",
        );
      }
    } else {
      validateSource(request.source);
    }
    const profile = await this.#requireRunnerProfile(
      request.runnerProfileId ?? this.#defaultRunnerProfileId,
    );
    validateOperation(operation);
    if (
      internal.refreshOnly === true &&
      (operation === "destroy" || internal.driftCheck === true)
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "refreshOnly cannot be combined with destroy or driftCheck",
      );
    }
    let capsule =
      requestCapsuleId !== undefined
        ? await this.#requireCapsule(requestCapsuleId)
        : undefined;
    if (!capsule) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "plan requires an existing capsuleId (create the Capsule first)",
      );
    }
    if (capsule && capsule.workspaceId !== workspaceId) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "capsule is not available to this workspace",
      );
    }
    // Retained dependency rows are historical execution authority. A new
    // plan, including a destroy plan, must never silently drop those inputs.
    await this.#assertCapsuleHasNoRetiredDependencies(capsule.id);
    if (
      legacySourcelessDestroyRecovery &&
      (!capsule || capsule.sourceId || capsule.currentStateGeneration <= 0)
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "legacy source-less recovery is limited to stateful pre-v1 Capsules without a Source",
      );
    }
    // SECURITY (operation label must match the target): the route derives the
    // required scope from the caller-supplied operation, so an explicit
    // `create` against a Capsule that already has a StateVersion would let a
    // principal scoped to `create` alone plan and apply over a deployed
    // Capsule. The label must match what the Capsule's state cursor implies.
    if (
      capsule &&
      operation === "create" &&
      capsule.currentStateVersionId !== undefined
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `capsule ${capsule.id} already has a current StateVersion; use operation "update"`,
      );
    }
    // Capture the epoch, then re-read the Capsule. A re-adoption may otherwise
    // land after #requireCapsule and let inputs derived from the old immutable
    // InstallConfig be stamped with the new execution-authority epoch.
    const capsuleExecutionAuthorityEpoch =
      await this.#store.getCapsuleExecutionAuthorityEpoch(capsule.id);
    if (
      typeof capsuleExecutionAuthorityEpoch !== "number" ||
      !Number.isSafeInteger(capsuleExecutionAuthorityEpoch) ||
      capsuleExecutionAuthorityEpoch < 1
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Capsule execution authority is unavailable",
      );
    }
    const currentCapsule = await this.#requireCapsule(capsule.id);
    const outerAuthority = internal.capsulePlanExecutionAuthority;
    if (
      currentCapsule.id !== capsule.id ||
      currentCapsule.workspaceId !== capsule.workspaceId ||
      currentCapsule.installConfigId !== capsule.installConfigId ||
      (outerAuthority !== undefined &&
        (outerAuthority.workspaceId !== currentCapsule.workspaceId ||
          outerAuthority.capsuleId !== currentCapsule.id ||
          outerAuthority.installConfigId !== currentCapsule.installConfigId ||
          outerAuthority.capsuleExecutionAuthorityEpoch !==
            capsuleExecutionAuthorityEpoch))
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Capsule execution authority changed before Plan creation",
        { reason: "capsule_execution_authority_changed" },
      );
    }
    assertCapsulePlanStateAuthority(currentCapsule, outerAuthority);
    capsule = currentCapsule;
    const capsuleContext: PlanRunCapsuleContext =
      internal.capsuleContext ?? {
        workspaceId: capsule.workspaceId,
        capsuleId: capsule.id,
        environment: capsule.environment,
      };
    const now = this.#now();
    const variables = normalizeVariables(request.variables);
    if (!Array.isArray(request.requiredProviderRequirements)) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "requiredProviderRequirements must be present for every new Plan, including an explicit empty array",
      );
    }
    if (!Array.isArray(request.requiredProviders)) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "requiredProviders must be present for every new Plan, including an explicit empty array",
      );
    }
    const declaredProviders = normalizeProviders(request.requiredProviders);
    const requiredProviderRequirements = requiredProviderRequirementsForNewPlan(
      declaredProviders,
      request.requiredProviderRequirements,
      profile.requireProviderBindings === true,
    );
    const currentInstallConfig = await this.#store.getInstallConfig(
      capsule.installConfigId,
    );
    if (!currentInstallConfig) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `install_config_not_found: ${capsule.installConfigId}`,
        { reason: "install_config_not_found" },
      );
    }
    if (
      outerAuthority !== undefined &&
      (currentInstallConfig.id !== outerAuthority.installConfigId ||
        (await stableJsonDigest(currentInstallConfig)) !==
          outerAuthority.installConfigDigest)
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Capsule execution authority changed before Plan creation",
        { reason: "capsule_execution_authority_changed" },
      );
    }
    const materializationDigest =
      internal.genericRootDispatch?.moduleVariableMaterializationDigest;
    const currentMaterialization =
      hasModuleVariableMaterialization(currentInstallConfig);
    if (Boolean(materializationDigest) !== currentMaterialization) {
      throw moduleVariableMaterializationError(
        "declaration changed before the Plan variable digest",
      );
    }
    if (currentMaterialization) {
      if (
        !materializationDigest ||
        !MODULE_VARIABLE_MATERIALIZATION_DIGEST.test(materializationDigest) ||
        !this.#moduleVariableMaterializer
      ) {
        throw moduleVariableMaterializationError(
          "Capsule Plan did not carry its private materialization digest",
        );
      }
      const materializerVariables = moduleVariableMaterializerInputVariables(
        currentInstallConfig,
        variables,
      );
      const resolvedProviderBindings = internal.destroyConnectionRecovery
        ? await this.#resolveDestroyConnectionRecovery(capsule, providerBindingResolutionRequirements(requiredProviderRequirements, profile), internal.destroyConnectionRecovery)
        : await this.#resolveCapsuleProviderBindingsForRun(
          capsule,
          providerBindingResolutionRequirements(requiredProviderRequirements, profile),
          internal.appliedDestroyProviderScope,
        );
      let rematerialized: CapsuleModuleVariableMaterialization | undefined;
      try {
        rematerialized = await this.#moduleVariableMaterializer.materialize({
          phase: "plan",
          expectedDigest: materializationDigest,
          capsuleExecutionAuthorityEpoch,
          capsule,
          installConfig: currentInstallConfig,
          resolvedProviderBindings,
          variables: materializerVariables,
        });
      } catch (error) {
        throw moduleVariableMaterializationError(errorMessage(error));
      }
      const current = requireValidModuleVariableMaterialization(
        currentInstallConfig,
        rematerialized,
      );
      if (current.digest !== materializationDigest) {
        throw moduleVariableMaterializationError(
          "digest changed before the Plan variable digest",
        );
      }
      assertPinnedModuleVariableValues(variables, current);
    }
    // Provider identity never selects an execution profile; callers may
    // explicitly select an operator-defined capability profile when
    // private-network or host access is required.
    const capsulePlan = capsule ? internal.capsulePlan : undefined;
    const allowNoProviders =
      (declaredProviders.length === 0 && requestCapsuleId !== undefined) ||
      (declaredProviders.length === 0 &&
        profile.allowedProviders.includes("*"));
    const basePolicy = evaluatePolicy({
      profile,
      requiredProviders: declaredProviders,
      checkedAt: now,
      ...(allowNoProviders ? { allowNoProviders: true } : {}),
    });
    const declaredEnvProviderPolicy =
      await this.#evaluateDeclaredEnvProviderExecutionPolicy({
        profile,
        capsule,
        requiredProviders: declaredProviders,
        requiredProviderRequirements,
        appliedDestroyProviderScope: internal.appliedDestroyProviderScope,
        ...(internal.destroyConnectionRecovery ? { destroyConnectionRecovery: internal.destroyConnectionRecovery } : {}),
      });
    const policyReasons = [
      ...basePolicy.reasons,
      ...declaredEnvProviderPolicy.reasons,
    ];
    const policy: PolicyDecision =
      policyReasons.length === basePolicy.reasons.length
        ? basePolicy
        : {
            ...basePolicy,
            status: policyReasons.length === 0 ? "passed" : "blocked",
            reasons: policyReasons,
          };
    const sourceDigest = await stableJsonDigest(request.source);
    const variablesDigest = await stableJsonDigest(variables);
    const policyDecisionDigest = await stableJsonDigest(policy);
    if (internal.planRunId !== undefined) {
      requireNonEmptyString(internal.planRunId, "planRunId");
    }
    const planRunId = internal.planRunId ?? this.#newId("plan");
    const sourceSnapshotId =
      legacySourcelessDestroyRecovery
        ? undefined
        : (internal.sourceSnapshotId ??
          (await this.#resolvePlanSourceSnapshotId(capsule!)));
    const baseStateGeneration =
      internal.baseStateGeneration ?? capsule?.currentStateGeneration ?? 0;
    const genericRootDispatch =
      internal.genericRootDispatch ??
      (capsule && request.source.kind === "git"
        ? await this.#defaultGenericRootDispatchForPlanRun(
            { ...request, source: request.source },
            capsule,
            compatibilityReportId,
            requiredProviderRequirements,
          )
        : undefined);
    const generatedRoot = genericRootDispatch?.generatedRoot;
    const operatorModule = genericRootDispatch?.operatorModule;
    const workspaceOutputAllowlist =
      genericRootDispatch?.workspaceOutputAllowlist;
    const outputAllowlist = genericRootDispatch?.outputAllowlist;
    const sourceBuild = genericRootDispatch?.sourceBuild;
    const stateAdoption = genericRootDispatch?.stateAdoption;
    const priorState = genericRootDispatch?.priorState;
    const moduleVariableMaterializationDigest =
      genericRootDispatch?.moduleVariableMaterializationDigest;
    const interfaceMaterialization =
      genericRootDispatch?.interfaceMaterialization;
    const runtimeInputs = genericRootDispatch?.runtimeInputs;
    const privateRunFileSlots = genericRootDispatch?.privateRunFileSlots;
    const lifecycleActions =
      internal.lifecycleActions ?? genericRootDispatch?.lifecycleActions;
    const planRunInputs: PlanRunInputs = {
      planRunId,
      variables,
      ...(internal.rollbackInstallConfig ? { rollbackInstallConfig: internal.rollbackInstallConfig } : {}),
      ...(generatedRoot ? { generatedRoot } : {}),
      ...(operatorModule ? { operatorModule } : {}),
      ...(workspaceOutputAllowlist ? { workspaceOutputAllowlist } : {}),
      ...(outputAllowlist ? { outputAllowlist } : {}),
      ...(sourceBuild ? { sourceBuild } : {}),
      ...(stateAdoption ? { stateAdoption } : {}),
      ...(priorState ? { priorState } : {}),
      ...(moduleVariableMaterializationDigest
        ? { moduleVariableMaterializationDigest }
        : {}),
      ...(interfaceMaterialization ? { interfaceMaterialization } : {}),
      ...(runtimeInputs ? { runtimeInputs } : {}),
      ...(privateRunFileSlots ? { privateRunFileSlots } : {}),
      ...(lifecycleActions ? { lifecycleActions } : {}),
      ...(internal.destroyReceiptBindingProof ? { destroyReceiptBindingProof: internal.destroyReceiptBindingProof } : {}),
    };
    // Keep the original no-dependency digest frame so unapplied independent
    // Plans created before retirement remain executable.
    const executionInputsDigest = await stableJsonDigest(
      planRunExecutionInputsDigestMaterial(planRunInputs),
    );
    const storedPlanRunInputs = planRunInputs;
    const dispatchDiagnostics = genericRootDispatch?.diagnostics ?? [];
    // Automatic app policy delegates authorization to its current owner;
    // audit keeps the system trigger distinct from that account principal.
    const eventActor = internal.autoApplyRequested ? "system:auto-update" : context.actor;
    const appOwnership = capsule ? await this.#appOwnership?.getOwnership(capsule.id) : undefined;
    // `createdBy` and the stamped ownership epoch come from the same owner.
    if (context.actorOwnershipEpoch !== undefined) {
      assertActorIsAppOwner(context, appOwnership);
    }
    const automaticProvenance = internal.autoApplyRequested
      ? { automatic: true, ...(appOwnership !== undefined && context.actor
        ? { authorizationAccountId: context.actor } : {}) }
      : {};
    const candidate: PlanRun = {
      id: planRunId,
      workspaceId,
      createdBy: context.actor ?? "system",
      ...(requestCapsuleId ? { capsuleId: requestCapsuleId } : {}),
      ...(appOwnership !== undefined
        ? { ownershipEpoch: appOwnership.ownershipEpoch, appManagementEpoch: appOwnership.managementEpoch }
        : {}),
      ...(capsule
        ? {
            capsuleCurrentStateVersionId: capsule.currentStateVersionId ?? null,
            capsuleExecutionAuthorityEpoch,
          }
        : {}),
      source: request.source,
      sourceDigest,
      operation,
      runnerProfileId: profile.id,
      variablesDigest,
      executionInputsDigest,
      requiredProviders: declaredProviders,
      requiredProviderRequirements,
      baseStateGeneration,
      ...(sourceSnapshotId ? { sourceSnapshotId } : {}),
      ...(compatibilityReportId ? { compatibilityReportId } : {}),
      ...(capsuleContext ? { capsuleContext } : {}),
      ...(internal.destroyConnectionRecovery ? { destroyConnectionRecovery: internal.destroyConnectionRecovery } : {}),
      ...(internal.driftCheck ? { driftCheck: true as const } : {}),
      ...(internal.origin ? { origin: internal.origin } : {}),
      ...(internal.rollbackInstallConfig ? { rollbackInstallConfig: internal.rollbackInstallConfig } : {}),
      ...(internal.refreshOnly ? { refreshOnly: true as const } : {}),
      ...(internal.autoApplyRequested
        ? { autoApplyRequested: true as const }
        : {}),
      ...(dispatchDiagnostics.length > 0
        ? { diagnostics: dispatchDiagnostics }
        : {}),
      // A create-time policy denial is a terminal `failed` run carrying the
      // policy reason (the retired `blocked` status is gone); a passed plan is
      // `queued` for the consumer to execute.
      status: policy.status === "passed" ? "queued" : "failed",
      policy,
      policyDecisionDigest,
      auditEvents: [
        auditEvent(
          "plan",
          "plan.requested",
          now,
          {
            sourceDigest,
            variablesDigest,
            runnerProfileId: profile.id,
            ...(internal.refreshOnly ? { refreshOnly: true } : {}),
            ...automaticProvenance,
          },
          eventActor,
        ),
        auditEvent(
          "plan",
          "plan.policy_evaluated",
          now,
          {
            policyDecisionDigest,
            status: policy.status,
            ...automaticProvenance,
          },
          eventActor,
        ),
      ],
      createdAt: now,
      updatedAt: now,
      // A create-time policy denial finishes immediately (terminal `failed`).
      ...(policy.status === "blocked" ? { finishedAt: now } : {}),
    };
    if (
      outerAuthority?.currentStateVersionId !== undefined ||
      outerAuthority?.currentStateGeneration !== undefined
    ) {
      // A concurrent Apply can advance the Capsule while the immutable Plan
      // inputs are being assembled. Re-read immediately before persisting so
      // a destroy Plan can never combine old StateVersion provenance with a
      // newer current state.
      const latestCapsule = await this.#requireCapsule(capsule.id);
      assertCapsulePlanStateAuthority(latestCapsule, outerAuthority);
    }
    const prepared = await this.#persistOrAdoptPlanRun({
      run: candidate,
      inputs: storedPlanRunInputs,
      ...(internal.sourceSyncPlan ? { sourceSyncPlan: internal.sourceSyncPlan } : {}),
      ...(expectedWorkspaceManagementAuthority
        ? { expectedWorkspaceManagementAuthority }
        : {}),
      ...(internal.expectedCapsulePlanAuthority
        ? { expectedCapsulePlanAuthority: internal.expectedCapsulePlanAuthority }
        : {}),
    }, onPlanSaveStarted);
    const planRun = prepared.run;
    if (prepared.status === "created") {
      await this.#recordActivity({
        workspaceId: planRun.workspaceId,
        ...(eventActor ? { actorId: eventActor } : {}),
        action: "run.plan_created",
        targetType: "run",
        targetId: planRun.id,
        runId: planRun.id,
        metadata: {
          operation: planRun.operation,
          capsuleId: planRun.capsuleId,
          policyStatus: planRun.policy.status,
          ...(planRun.refreshOnly ? { refreshOnly: true } : {}),
          ...automaticProvenance,
        },
      });
      if (planRun.status === "failed") {
        await this.#recordDeployOperationMetric({
          run: planRun,
          operationKind: "plan",
          status: "failed",
        });
      }
    }
    if (prepared.status === "created" && planRun.status === "queued") {
      // A queued plan observes desired/provider state but has not changed the
      // pinned runtime revision. Notify the Interface lifecycle before an
      // inline queue can complete the plan, so terminal observation can always
      // clear the matching pending condition deterministically.
      await this.#notifyPlanQueued(planRun);
    }
    return { planRun, profile };
  }

  /** Persist once, and reconcile an ambiguous automatic save by exact readback. */
  async #persistOrAdoptPlanRun(
    preparation: PreparePlanRunInput,
    onPlanSaveStarted: ((planRunId: string) => void) | undefined,
  ): Promise<PreparePlanRunResult> {
    const {
      run: planRun,
      sourceSyncPlan,
      expectedWorkspaceManagementAuthority,
    } = preparation;
    try {
      onPlanSaveStarted?.(planRun.id);
      return await this.#store.preparePlanRun(preparation);
    } catch (error) {
      if (error instanceof CapsulePlanCreationFenceConflictError) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "The Capsule configuration changed before its Plan could be persisted.",
          { reason: "capsule_configuration_identity_conflict" },
        );
      }
      if (error instanceof WorkspaceManagementAdmissionConflictError) {
        throw workspaceManagementAdmissionConflictError();
      }
      if (error instanceof PlanRunPreparationConflictError ||
          !planRun.autoApplyRequested || planRun.status !== "queued" ||
          expectedWorkspaceManagementAuthority === undefined) throw error;
      // An automatic Plan can already be durable when its save reply is lost.
      // Read only the original id and preparation, then use the existing
      // queued redispatch path. Never retry the write or infer success from
      // an absent, changed, or differently authorized record.
      const observed = await Promise.all([
        this.#store.getPlanRun(planRun.id),
        this.#store.getPlanRunInputs(planRun.id),
        this.#store.getRunManagementAuthority({
          id: planRun.id, workspaceId: planRun.workspaceId, kind: "plan",
        }),
      ]).catch(() => undefined);
      if (!observed) throw error;
      const [storedRun, storedInputs, storedAuthority] = observed;
      if (!planRunPreparationExactlyMatches(storedRun, storedInputs, preparation) ||
          stableStringify(storedRun) !== stableStringify(planRun) ||
          stableStringify(storedAuthority) !== stableStringify(expectedWorkspaceManagementAuthority)) throw error;
      if (sourceSyncPlan) {
        const witness = await this.#store.getSourceSyncPlanPreparation(planRun.id);
        if (witness?.executionInputsDigest !== planRun.executionInputsDigest ||
            stableStringify(witness?.admission) !== stableStringify(sourceSyncPlan)) throw error;
      }
      return { status: "existing", run: storedRun };
    }
  }

  /**
   * Delivers an already-durable Plan and awaits the host dispatcher. This keeps
   * both the historical inline completion semantics and external enqueue
   * acknowledgement, while preventing either from being reported as a
   * pre-dispatch Plan-creation timeout.
   */
  async #dispatchPreparedPlanRun(
    prepared: PreparedPlanRun,
  ): Promise<PlanRunResponse> {
    const { planRun, profile } = prepared;
    // Re-enqueue an existing queued row to recover a lost enqueue
    // acknowledgement, but never enqueue a Plan that a consumer has already
    // completed (or parked for approval). The queue consumer's own CAS remains
    // the execution fence for the duplicate queued message.
    if (planRun.status === "queued" && this.#hasRunnerForProfile(profile)) {
      // A replay of an already durable queued Plan is still a read-only
      // observation while Workspace management is draining or its original
      // authority is stale. If the fence flips after this read,
      // transitionRun's durable NEW-lease guard remains the final authority
      // and refuses the claim.
      if (
        !(await this.#queuedRunHasCurrentManagementAuthority({
          id: planRun.id,
          workspaceId: planRun.workspaceId,
          kind: "plan",
        }))
      ) {
        return { planRun: publicPlanRun(planRun) };
      }
      await this.#enqueueRun({
        action: "plan",
        runId: planRun.id,
        workspaceId: planRun.workspaceId,
      });
      const dispatched = await this.#store.getPlanRun(planRun.id);
      return { planRun: publicPlanRun(dispatched ?? planRun) };
    }
    return { planRun: publicPlanRun(planRun) };
  }

  /** Redispatch only a queued Plan sealed by this SourceSync's original preparation. */
  async resumePreparedSourceSyncPlan(input: {
    readonly sourceSyncPlan: SourceSyncPlanAdmission;
    readonly planRunId: string;
    readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
  }): Promise<boolean> {
    const { planRunId, sourceSyncPlan, expectedWorkspaceManagementAuthority } = input;
    const planRun = await this.#store.getPlanRun(planRunId);
    if (!planRun) return false;
    if (planRun.status !== "queued") return true;
    const { snapshot, target } = sourceSyncPlan;
    const owner = target.appAuthority;
    const stored = await this.#store.getSourceSyncPlanPreparation(planRunId);
    const storedAuthority = await this.#store.getRunManagementAuthority({
      id: planRunId, workspaceId: snapshot.workspaceId, kind: "plan",
    });
    if (!stored || stored.executionInputsDigest !== planRun.executionInputsDigest ||
        stableStringify(stored.admission) !== stableStringify(sourceSyncPlan) ||
        planRun.workspaceId !== snapshot.workspaceId ||
        planRun.capsuleId !== target.capsuleId || planRun.sourceSnapshotId !== snapshot.id ||
        planRun.operation !== "update" || planRun.autoApplyRequested !== true ||
        planRun.origin?.kind !== "revision" || planRun.origin.ref !== snapshot.ref ||
        planRun.capsuleExecutionAuthorityEpoch !== target.executionAuthorityEpoch ||
        planRun.capsuleCurrentStateVersionId !== target.currentStateVersionId ||
        planRun.baseStateGeneration !== target.currentStateGeneration ||
        planRun.createdBy !== (owner.kind === "owned" ? owner.ownerAccountId : "system:auto-update") ||
        planRun.ownershipEpoch !== (owner.kind === "owned" ? owner.ownershipEpoch : undefined) ||
        planRun.appManagementEpoch !== (owner.kind === "owned" ? owner.managementEpoch : undefined) ||
        storedAuthority?.workspaceId !== expectedWorkspaceManagementAuthority.workspaceId ||
        storedAuthority.managementEpoch !== expectedWorkspaceManagementAuthority.managementEpoch) {
      throw new PlanRunPreparationConflictError(planRunId);
    }
    await this.#requirePreparedPlanRunInputs(planRun);
    const profile = await this.#requireRunnerProfile(planRun.runnerProfileId);
    const stale = await this.#staleQueuedSourceSyncPlan(planRun);
    if (stale) {
      await this.#failUnclaimedPlanRun(planRun, stale);
    } else {
      await this.#dispatchPreparedPlanRun({ planRun, profile });
    }
    return true;
  }

  async #staleQueuedSourceSyncPlan(planRun: PlanRun): Promise<Error | undefined> {
    if (planRun.status !== "queued" || planRun.startedAt !== undefined || !planRun.autoApplyRequested) return undefined;
    const stored = await this.#store.getSourceSyncPlanPreparation(planRun.id);
    if (!stored) return undefined;
    const { admission } = stored;
    const [capsule, latest, epoch] = await Promise.all([
      this.#store.getCapsule(admission.target.capsuleId),
      this.#store.getLatestSourceSnapshotForLane(admission.snapshot),
      this.#store.getCapsuleExecutionAuthorityEpoch(admission.target.capsuleId),
    ]);
    if (stored.executionInputsDigest === planRun.executionInputsDigest &&
        epoch === admission.target.executionAuthorityEpoch &&
        sourceSyncPlanAdmissionMatches(capsule, admission, latest?.id, planRun.id)) return undefined;
    return new OpenTofuControllerError(
      "failed_precondition",
      "The app or source changed before its automatic Plan started.",
      { reason: "automatic_source_plan_superseded" },
    );
  }

  async createCapsulePlan(
    capsuleId: string,
    context: DeployControlActorContext = {},
    internal: CreateCapsulePlanInternal = {},
  ): Promise<PlanRunResponse> {
    return await this.#createCapsulePlanRun(
      capsuleId,
      false,
      context,
      internal,
    );
  }

  /**
   * Read-only preflight for Configuration Plan successors. It intentionally
   * derives the same runner-adjusted exact provider requirements as
   * `#genericCapsulePlanRequest`, but resolves the proposed complete binding
   * set instead of the Capsule's still-current persisted row.
   */
  async validateCapsuleConfigurationProviderBindings(input: {
    readonly capsule: Capsule;
    readonly installConfig: InstallConfig;
    readonly compatibilityReport: CapsuleCompatibilityReport;
    readonly providerBindings: ProviderBindings;
  }): Promise<void> {
    const profile = await this.#requireRunnerProfile(
      input.installConfig.runnerId ?? this.#defaultRunnerProfileId,
    );
    const workspace = await this.#store.getWorkspace(input.capsule.workspaceId);
    const policy = effectiveProviderPolicy(
      workspace?.policy,
      input.installConfig.policy,
    );
    const compatibilityPolicy = evaluateCompatibilityReportAgainstPolicy(
      input.compatibilityReport,
      policy,
    );
    if (!compatibilityPolicy.runnable) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "The compatibility report is not runnable under the Workspace/InstallConfig provider policy.",
        { reason: "compatibility_report_not_runnable" },
      );
    }
    const requiredProviders = requiredProvidersFromCompatibilityReport(
      input.compatibilityReport,
      profile.allowedProviders,
    );
    const requirements = providerRequirementsFromCompatibilityReport(
      input.compatibilityReport,
      requiredProviders,
    );
    this.#connectionsService ??= new ConnectionsService({
      store: this.#store,
      appOwnership: this.#appOwnership,
      operatorProviderConnections: this.#operatorProviderConnections,
      allowOperatorScopedProviderConnections:
        this.#allowOperatorScopedProviderConnections,
    });
    await this.#connectionsService.validateProposedProviderBindingsForRun({
      capsule: input.capsule,
      bindings: input.providerBindings,
      requiredProviders: providerBindingResolutionRequirements(
        requirements,
        profile,
      ),
      installConfigPolicy: input.installConfig.policy,
    });
  }

  /**
   * Capsule-driven destroy-plan (spec §23 Destroy). Same resolution as
   * {@link createCapsulePlan} with a destroy operation; the plan ALWAYS
   * lands the persisted `waiting_approval` status after completion (a destroy
   * plan is always two-stage).
   */
  async createCapsuleDestroyPlan(
    capsuleId: string,
    context: DeployControlActorContext = {},
    internal: Pick<
      CreateCapsulePlanInternal,
      | "runnerProfileId"
      | "sourceSnapshotId"
      | "planRunId"
      | "expectedWorkspaceManagementAuthority"
      | "origin"
      | "destroyProviderConnectionReplacements"
    > = {},
  ): Promise<PlanRunResponse> {
    return await this.#createCapsulePlanRun(capsuleId, true, context, internal);
  }

  /**
   * Capsule-driven drift check (spec §19 `drift_check` run type; Phase 8
   * advanced). Creates a plan-kind internal run flagged
   * {@link PlanRun.driftCheck} that:
   *   - resolves the Capsule config -> Source -> latest snapshot
   *     exactly like {@link createCapsulePlan} (an `update`-kind plan), so
   *     the runner produces a real `tofu plan` against the live state;
   *   - NEVER parks `waiting_approval` (`RunQueryService.planAwaitsApproval`
   *     short-circuits a drift check) — it is a read-only signal, not an applyable plan;
   *   - can NEVER be applied (`createApplyRun` rejects a drift-check plan with
   *     `failed_precondition`);
   *   - on completion with a non-empty change summary emits a subject-specific
   *     drift Activity event with public-safe aggregate metadata only (no
   *     values and no subject status mutation).
   * The §19 Run projection maps it to `type: "drift_check"`.
   *
   * The public API exposes drift-check creation as a canonical read-only run
   * route; it records ledger/activity evidence without creating an applyable
   * plan artifact.
   */
  async createCapsuleDriftCheck(
    capsuleId: string,
    context: DeployControlActorContext = {},
  ): Promise<PlanRunResponse> {
    return await this.#drift.createCapsuleDriftCheck(capsuleId, context);
  }

  async #createCapsulePlanRun(
    capsuleId: string,
    destroy: boolean,
    context: DeployControlActorContext,
    internal: CreateCapsulePlanInternal = {},
  ): Promise<PlanRunResponse> {
    requireNonEmptyString(capsuleId, "capsuleId");
    if (!destroy && internal.destroyProviderConnectionReplacements !== undefined) {
      throw new OpenTofuControllerError("invalid_argument", "Connection recovery is available only for a new destroy Plan.");
    }
    // Refuse before compatibility checks, source/configuration preparation, or
    // Run creation, including destroy/uninstall and drift-check plans.
    await this.#assertCapsuleHasNoRetiredDependencies(capsuleId);
    // Capture before the first Capsule read so source or teardown input
    // evidence is never paired with an epoch obtained after a rebind.
    const compatibilityExecutionAuthorityEpoch = await planCreationStage(
      "compatibility_authority_load",
      this.#store.getCapsuleExecutionAuthorityEpoch(capsuleId),
    );
    const capsule = await planCreationStage(
      "capsule_load",
      this.#requireCapsule(capsuleId),
    );
    assertCapsuleAcceptsOperation(capsule, destroy ? "destroy" : "update");
    if (internal.autoApplyRequested && internal.expectedCapsulePlanAuthority) {
      // Compatibility preparation can update the Capsule's current report.
      // Refuse stale automatic work before preparation as well as at Plan save.
      assertCapsulePlanCreationFence(
        capsule,
        compatibilityExecutionAuthorityEpoch,
        internal.expectedCapsulePlanAuthority,
      );
    }
    // Refuse early (before any preparation) when a system flow's owner read
    // is already stale; #preparePlanRun checks again where it stamps the epoch.
    if (context.actorOwnershipEpoch !== undefined) {
      assertActorIsAppOwner(
        context,
        await this.#appOwnership?.getOwnership(capsuleId),
      );
    }
    // Capture the Workspace fence before any InstallConfig/Source/compatibility
    // preparation. The same immutable authority is passed to the inner Plan
    // preparation and its atomic store admission; it must not be refreshed late.
    // A retry carrying an exact existing PlanRun id may still perform a
    // read-only idempotency probe while the Workspace is draining.
    let workspaceManagementAuthority: WorkspaceManagementAuthority | undefined;
    try {
      workspaceManagementAuthority = await planCreationStage(
        "workspace_management_load",
        this.#captureWorkspaceManagementAuthority(
          capsule.workspaceId,
          internal.expectedWorkspaceManagementAuthority,
        ),
      );
    } catch (error) {
      if (
        !isWorkspaceManagementAdmissionConflict(error) ||
        internal.planRunId === undefined ||
        !(await this.#existingPlanReadAllowedDuringQuiescence(
          capsule.workspaceId,
          internal.planRunId,
        ))
      ) {
        throw error;
      }
    }
    const installConfig = await planCreationStage(
      "install_config_load",
      this.#store.getInstallConfig(capsule.installConfigId),
    );
    if (!installConfig) {
      throw new OpenTofuControllerError(
        "not_found",
        `install config ${capsule.installConfigId} not found for ` +
          `Capsule ${capsuleId}`,
      );
    }
    const pendingReAdoption = !destroy && internal.origin?.kind !== "rollback"
      ? await this.readPendingRepositoryReAdoptionReceipt(capsule, installConfig) : undefined;
    if (pendingReAdoption && (
      internal.autoApplyRequested ||
      pendingReAdoption.previousExecutionAuthorityEpoch + 1 !== compatibilityExecutionAuthorityEpoch ||
      installConfig.workspaceId !== capsule.workspaceId ||
      pendingReAdoption.sourceSnapshotId !== installConfig.internal?.sourceSnapshotId ||
      (internal.sourceSnapshotId && internal.sourceSnapshotId !== pendingReAdoption.sourceSnapshotId)
    )) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Review the saved repository settings against their exact SourceSnapshot before applying.",
        { reason: "re_adoption_target_changed" },
      );
    }
    const runnerProfileId = internal.runnerProfileId ?? installConfig.runnerId;
    const runnerProfile = await this.#requireRunnerProfile(
      runnerProfileId ?? this.#defaultRunnerProfileId,
    );
    const lifecycleActions = lifecycleActionsForPlan(
      installConfig,
      runnerProfile,
    );
    if (destroy && !capsule.sourceId) {
      if (internal.destroyProviderConnectionReplacements !== undefined) {
        throw new OpenTofuControllerError("failed_precondition", "Source-less legacy teardown cannot recover a connection.", { reason: "destroy_connection_recovery_unproven" });
      }
      return await this.#createLegacySourcelessDestroyPlan({
        capsule,
        runnerProfile,
        context,
        ...(internal.origin === undefined && internal.planRunId !== undefined ? { planRunId: internal.planRunId } : {}),
        ...(workspaceManagementAuthority
          ? { expectedWorkspaceManagementAuthority: workspaceManagementAuthority }
          : {}),
        ...(lifecycleActions ? { lifecycleActions } : {}),
      });
    }
    const { appliedPlan, rollbackPlan, variableConfig, rollbackInstallConfig } =
      await this.#prepareCapsulePlanStateProvenance({
        capsule,
        installConfig,
        destroy,
        internal,
        compatibilityExecutionAuthorityEpoch,
      });
    const destroyProviderSelection = destroy
      ? await this.#selectDestroyProviderPlan({
          capsule,
          appliedPlan,
          runnerProfile,
          context,
          internal,
        })
      : undefined;
    const { source, snapshot, appliedDestroyModulePath } =
      await this.#selectCapsulePlanSource({
        capsuleId,
        sourceId: capsule.sourceId,
        capsule,
        installConfig,
        appliedPlan,
        destroy,
        explicitSnapshotId: internal.sourceSnapshotId,
        readoptedSnapshotId: pendingReAdoption?.sourceSnapshotId,
      });
    // The Capsule's current state generation drives the dispatch
    // restore/persist arithmetic. No prior StateVersion -> generation 0.
    const latestState = await planCreationStage(
      "latest_state_load",
      this.#store.getLatestStateVersion(capsule.id, capsule.environment),
    );
    const baseStateGeneration =
      destroy && appliedPlan
        ? capsule.currentStateGeneration
        : latestState?.generation ?? 0;
    const operation = destroy
      ? "destroy"
      : capsule.currentStateVersionId
        ? "update"
        : "create";
    const modulePath = rollbackPlan
      ? this.#assertAppliedPlanSource({ operation: "rollback", capsule, source, snapshot, planRun: rollbackPlan })
      : destroy && appliedPlan ? appliedDestroyModulePath : installConfig.modulePath;
    const compatibilityReportFromHint =
      !destroy && Boolean(internal.compatibilityReportId);
    const compatibilityReport = destroy
      ? undefined
      : internal.compatibilityReportId
        ? await planCreationStage(
            "compatibility_report_hint",
            this.#useCapsuleCompatibilityReportHint(
              capsule,
              source,
              snapshot,
              internal.compatibilityReportId,
              modulePath,
              compatibilityExecutionAuthorityEpoch,
              workspaceManagementAuthority ?? null,
            ),
          )
        : await planCreationStage(
            "compatibility_report_ensure",
            this.#ensureCapsuleCompatibilityReport(
              capsule,
              source,
              snapshot,
              modulePath,
              workspaceManagementAuthority ?? null,
              compatibilityExecutionAuthorityEpoch,
            ),
          );
    const appliedDestroyProviderScope = hasAppliedDestroyProviderEvidence(appliedPlan) &&
      snapshot.id === appliedPlan.sourceSnapshotId
      ? { appliedDestroyProviderScope: true as const }
      : {};
    const {
      request: planRequest,
      capsulePlan,
      genericRootPlan,
      capsulePlanExecutionAuthority,
    } = await planCreationStage(
      "capsule_plan_request",
      this.#capsulePlanRequest({
        capsule,
        installConfig,
        variableConfig,
        source,
        snapshot,
        operation,
        ...appliedDestroyProviderScope,
        ...(destroyProviderSelection?.destroyConnectionRecovery
          ? { destroyConnectionRecovery: destroyProviderSelection.destroyConnectionRecovery }
          : {}),
        modulePath,
        ...(runnerProfileId ? { runnerProfileId } : {}),
        ...(destroyProviderSelection?.destroyProviderRequirements
          ? destroyProviderSelection.destroyProviderRequirements
          : {}),
        ...(compatibilityReport ? { compatibilityReport } : {}),
        skipReadySourceFileDiscovery: compatibilityReportFromHint,
      }),
    );
    const capsuleContext: PlanRunCapsuleContext = {
      workspaceId: capsule.workspaceId,
      capsuleId: capsule.id,
      environment: capsule.environment,
    };
    const selectedPlanRequest = runnerProfileId
      ? { ...planRequest, runnerProfileId }
      : planRequest;
    const injectedRequest = selectedPlanRequest;
    const finalizedGenericRoot = genericRootPlan
      ? await planCreationStage(
          "generic_root_dispatch",
          this.#genericRootDispatchForRequest(
            injectedRequest,
            genericRootPlan,
            compatibilityReport,
          ),
        )
      : undefined;
    // Record only a new manual recovery attempt's own ID at the save boundary.
    const trackRecoverySave = destroy &&
      internal.destroyProviderConnectionReplacements !== undefined &&
      internal.planRunId === undefined && internal.origin === undefined;
    let reservedPlanRunId: string | undefined;
    const prepared = await planCreationStage(
      "plan_run_create",
      this.#preparePlanRun(injectedRequest, context, {
        capsuleContext,
        ...(workspaceManagementAuthority
          ? { expectedWorkspaceManagementAuthority: workspaceManagementAuthority }
          : {}),
        sourceSnapshotId: snapshot.id,
        ...appliedDestroyProviderScope,
        ...(destroyProviderSelection?.destroyConnectionRecovery
          ? { destroyConnectionRecovery: destroyProviderSelection.destroyConnectionRecovery }
          : {}),
        ...(destroyProviderSelection?.destroyReceiptBindingProof
          ? { destroyReceiptBindingProof: destroyProviderSelection.destroyReceiptBindingProof }
          : {}),
        ...(internal.planRunId ? { planRunId: internal.planRunId } : {}),
        ...(internal.sourceSyncPlan ? { sourceSyncPlan: internal.sourceSyncPlan } : {}),
        baseStateGeneration,
        ...(compatibilityReport
          ? { compatibilityReportId: compatibilityReport.id }
          : {}),
        ...(internal.expectedCapsulePlanAuthority
          ? {
              expectedCapsulePlanAuthority:
                internal.expectedCapsulePlanAuthority,
            }
          : {}),
        ...(capsulePlan ? { capsulePlan } : {}),
        capsulePlanExecutionAuthority,
        ...(lifecycleActions ? { lifecycleActions } : {}),
        ...(finalizedGenericRoot
          ? { genericRootDispatch: finalizedGenericRoot }
          : {}),
        ...(internal.driftCheck ? { driftCheck: true as const } : {}),
        ...(internal.origin ? { origin: internal.origin } : {}),
        ...(rollbackInstallConfig ? { rollbackInstallConfig } : {}),
        ...(internal.autoApplyRequested
          ? { autoApplyRequested: true as const }
          : {}),
      }, trackRecoverySave ? (id) => { reservedPlanRunId = id; } : undefined),
      trackRecoverySave ? () => reservedPlanRunId : undefined,
    );
    return await this.#dispatchPreparedPlanRun(prepared);
  }

  /** Keep StateVersion producers local while preparing the exact Plan lineage. */
  async #prepareCapsulePlanStateProvenance(input: {
    readonly capsule: Capsule;
    readonly installConfig: InstallConfig;
    readonly destroy: boolean;
    readonly internal: Pick<CreateCapsulePlanInternal, "origin" | "sourceSnapshotId">;
    readonly compatibilityExecutionAuthorityEpoch: number | undefined;
  }): Promise<CapsulePlanStateProvenance> {
    const { capsule, installConfig, destroy, internal, compatibilityExecutionAuthorityEpoch } = input;
    const appliedState = destroy
      ? await this.#loadDestroyAppliedState(capsule)
      : undefined;
    const appliedPlan = appliedState?.plan;
    const rollbackTarget = internal.origin?.kind === "rollback" ? internal.origin : undefined;
    const rollbackState = rollbackTarget
      ? await this.#rollbackStatePlan(capsule, rollbackTarget.stateVersionId, internal.sourceSnapshotId)
      : undefined;
    const reviewedState = rollbackState ?? appliedState;
    const variableConfig = reviewedState
      ? await this.#stateVariableConfiguration(
          capsule,
          installConfig,
          reviewedState,
          compatibilityExecutionAuthorityEpoch,
          rollbackState ? "rollback" : "destroy",
        )
      : undefined;
    const rollbackInstallConfig = rollbackState && variableConfig && variableConfig.id !== installConfig.id
      ? { id: variableConfig.id, digest: await stableJsonDigest(variableConfig) }
      : undefined;
    if (rollbackInstallConfig && variableConfig) {
      if (!sameRollbackRuntimeDeclarations(installConfig, variableConfig)) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "The earlier version uses different runtime declarations. Review and adopt its settings before applying.",
          { reason: "rollback_runtime_declarations_changed" },
        );
      }
      if (variableConfig.workspaceId !== capsule.workspaceId ||
        !rollbackChangedInputsAreNonSecret(installConfig, variableConfig)) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "The earlier version changes inputs that cannot be safely recovered. Review and adopt its settings before applying.",
          { reason: "rollback_applied_variables_unproven" },
        );
      }
    }
    return { appliedPlan, rollbackPlan: rollbackState?.plan, variableConfig, rollbackInstallConfig };
  }

  /** Select the Source, destroy lineage, and snapshot in their admission order. */
  async #selectCapsulePlanSource(input: {
    readonly capsuleId: string;
    readonly sourceId: string;
    readonly capsule: Capsule;
    readonly installConfig: InstallConfig;
    readonly appliedPlan: PlanRun | undefined;
    readonly destroy: boolean;
    readonly explicitSnapshotId: string | undefined;
    readonly readoptedSnapshotId: string | undefined;
  }): Promise<CapsulePlanSourceSelection> {
    const stored = await planCreationStage(
      "source_load",
      this.#store.getSource(input.sourceId),
    );
    if (!stored) {
      throw new OpenTofuControllerError(
        "not_found",
        `source ${input.sourceId} not found for Capsule ${input.capsuleId}`,
      );
    }
    const source: Source = stored;
    const destroySourceLineage = input.destroy
      ? await this.#selectDestroySourceLineage({
          capsule: input.capsule,
          appliedPlan: input.appliedPlan,
          source,
          recoverySnapshotId: input.explicitSnapshotId,
        })
      : undefined;
    const snapshot = await this.#resolveCapsulePlanSourceSnapshot({
      capsuleId: input.capsuleId,
      capsule: input.capsule,
      source,
      installConfig: input.installConfig,
      destroy: input.destroy,
      explicitSnapshotId: input.explicitSnapshotId,
      destroySnapshotId: destroySourceLineage?.destroySnapshotId,
      readoptedSnapshotId: input.readoptedSnapshotId,
    });
    return {
      source,
      snapshot,
      appliedDestroyModulePath: destroySourceLineage?.appliedModulePath,
    };
  }

  /** Resolve the Plan snapshot using the Capsule's pin and tracking rules. */
  async #resolveCapsulePlanSourceSnapshot({
    capsuleId,
    capsule,
    source,
    installConfig,
    destroy,
    explicitSnapshotId,
    destroySnapshotId,
    readoptedSnapshotId,
  }: {
    readonly capsuleId: string;
    readonly capsule: Capsule;
    readonly source: Source;
    readonly installConfig: InstallConfig;
    readonly destroy: boolean;
    readonly explicitSnapshotId: string | undefined;
    readonly destroySnapshotId: string | undefined;
    readonly readoptedSnapshotId: string | undefined;
  }): Promise<SourceSnapshot> {
    const acceptedRepositoryInstallUx =
      installConfig.installExperience?.repositoryInstallUx?.status ===
        "accepted" &&
      !capsule.currentStateVersionId &&
      !destroy;
    const repositoryInstallUxSnapshotId = readoptedSnapshotId ??
      (acceptedRepositoryInstallUx ? installConfig.internal?.sourceSnapshotId : undefined);
    if (acceptedRepositoryInstallUx && !repositoryInstallUxSnapshotId) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "repository_install_ux_snapshot_missing: the initial Plan has no reviewed SourceSnapshot pin",
      );
    }
    if (
      repositoryInstallUxSnapshotId &&
      explicitSnapshotId &&
      explicitSnapshotId !== repositoryInstallUxSnapshotId
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "repository_install_ux_snapshot_mismatch: an initial Plan cannot replace the reviewed SourceSnapshot pin",
        { reason: "repository_install_ux_snapshot_mismatch" },
      );
    }
    const adoptedSnapshot =
      !destroy &&
      !explicitSnapshotId &&
      !repositoryInstallUxSnapshotId &&
      capsule.currentStateVersionId
        ? await planCreationStage(
            "source_snapshot_adopted",
            getCapsuleAdoptedSourceSnapshot(this.#store, capsule),
          )
        : undefined;
    const pin = explicitSnapshotId
      ? { id: explicitSnapshotId, stage: "source_snapshot_pin" }
      : destroySnapshotId
        ? { id: destroySnapshotId, stage: "source_snapshot_destroy_pin" }
        : repositoryInstallUxSnapshotId
          ? { id: repositoryInstallUxSnapshotId, stage: "source_snapshot_install_ux_pin" }
          : undefined;
    const resolved = pin
      ? await planCreationStage(pin.stage, this.#requireSourceSnapshotForSource(source.id, pin.id))
      : await planCreationStage(
        adoptedSnapshot ? "source_snapshot_tracked_latest" : "source_snapshot_latest",
        this.#resolveLatestSnapshot(
          source.id,
          adoptedSnapshot ? adoptedSnapshot.ref : source.defaultRef,
          adoptedSnapshot ? adoptedSnapshot.path : source.defaultPath,
        ),
      );
    if (!resolved) {
      const ref = adoptedSnapshot?.ref ?? source.defaultRef;
      const path = adoptedSnapshot?.path ?? source.defaultPath;
      throw sourceSyncRequiredError(
        `source_sync_required: Capsule ${capsuleId} has no ` +
          `SourceSnapshot for source ${source.id} ref ${ref} ` +
          `path ${path}; run a source sync first`,
      );
    }
    const snapshot: SourceSnapshot = resolved;
    if (
      repositoryInstallUxSnapshotId &&
      (snapshot.repositoryManifest?.status !== "present" ||
        !installConfig.internal?.repositoryInstallUxDigest ||
        snapshot.repositoryManifest.digest !==
          installConfig.internal.repositoryInstallUxDigest ||
        (installConfig.installExperience?.repositoryInstallUx?.apiVersion !== undefined &&
          installConfig.installExperience.repositoryInstallUx.apiVersion !==
            snapshot.repositoryManifest.document.apiVersion))
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "repository_install_ux_snapshot_mismatch: the initial Plan snapshot does not match the reviewed install configuration",
        { reason: "repository_install_ux_snapshot_mismatch" },
      );
    }
    return snapshot;
  }

  async #loadDestroyAppliedState(
    capsule: Capsule,
  ): Promise<{ readonly plan: PlanRun; readonly producer: StateVersion } | undefined> {
    // A stateful destroy must be reconstructed from the exact PlanRun that
    // produced the current StateVersion. CompatibilityReport rows are
    // admission evidence for create/update only; they are not teardown
    // authority and may be unreadable legacy storage.
    const appliedState = capsule.currentStateGeneration > 0
      ? await planCreationStage(
          "current_state_plan_load",
          this.#currentStatePlanProvenance(capsule),
        )
      : undefined;
    const appliedPlan = appliedState?.plan;
    if (capsule.currentStateGeneration > 0 && !appliedPlan) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `capsule ${capsule.id} current StateVersion has no applied PlanRun provenance`,
        { reason: "destroy_provenance_missing" },
      );
    }
    if (appliedPlan && !appliedPlan.sourceSnapshotId) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `capsule ${capsule.id} current StateVersion applied PlanRun has no SourceSnapshot provenance`,
        { reason: "destroy_source_snapshot_missing" },
      );
    }
    return appliedState;
  }

  /** Validate the applied snapshot and any explicit destroy recovery pin. */
  async #selectDestroySourceLineage(input: {
    readonly capsule: Capsule;
    readonly appliedPlan: PlanRun | undefined;
    readonly source: Source;
    readonly recoverySnapshotId?: string;
  }): Promise<DestroySourceLineage> {
    const { capsule, appliedPlan, source, recoverySnapshotId } = input;
    const appliedSourceSnapshot = appliedPlan?.sourceSnapshotId
      ? await planCreationStage(
          "current_state_source_snapshot_load",
          this.#requireSourceSnapshotForSource(
            source.id,
            appliedPlan.sourceSnapshotId,
          ),
        )
      : undefined;
    const appliedModulePath = appliedPlan && appliedSourceSnapshot
      ? this.#assertAppliedPlanSource({
          operation: "destroy",
          capsule,
          source,
          snapshot: appliedSourceSnapshot,
          planRun: appliedPlan,
        })
      : undefined;
    if (recoverySnapshotId) {
      if (!capsule.currentStateVersionId) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "destroy recovery requires an applied Capsule StateVersion",
        );
      }
      if (source.status !== "active") {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "destroy recovery requires an active Source",
        );
      }
      const recoverySnapshot = await planCreationStage(
        "source_snapshot_recovery_pin",
        this.#requireSourceSnapshotForSource(
          source.id,
          recoverySnapshotId,
        ),
      );
      const latest = await planCreationStage(
        "source_snapshot_recovery_latest",
        this.#resolveLatestSnapshot(
          source.id,
          source.defaultRef,
          source.defaultPath,
        ),
      );
      if (
        recoverySnapshot.ref !== source.defaultRef ||
        recoverySnapshot.path !== source.defaultPath ||
        latest?.id !== recoverySnapshot.id
      ) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "destroy recovery SourceSnapshot must be the latest snapshot for the Source current ref and path",
        );
      }
    }
    return {
      appliedModulePath,
      destroySnapshotId: appliedPlan?.sourceSnapshotId,
    };
  }

  /** Select exact applied provider evidence and optional manual Destroy recovery. */
  async #selectDestroyProviderPlan(input: {
    readonly capsule: Capsule;
    readonly appliedPlan: PlanRun | undefined;
    readonly runnerProfile: RunnerProfile;
    readonly context: DeployControlActorContext;
    readonly internal: Pick<
      CreateCapsulePlanInternal,
      "origin" | "sourceSnapshotId" | "destroyProviderConnectionReplacements"
    >;
  }): Promise<DestroyProviderPlanSelection> {
    const { capsule, appliedPlan, runnerProfile, context, internal } = input;
    let destroyConnectionRecovery: PlanRun["destroyConnectionRecovery"];
    const canRetryWithOriginalConnections =
      appliedPlan?.operation === "destroy" && appliedPlan.destroyConnectionRecovery !== undefined &&
      capsule.status === "error" && capsule.currentOutputId === undefined &&
      internal.origin === undefined && internal.sourceSnapshotId === undefined &&
      context.actorOwnershipEpoch !== undefined && context.actor !== "system:scheduled-uninstall";
    const retryWithOriginalConnections = canRetryWithOriginalConnections &&
      internal.destroyProviderConnectionReplacements === undefined;
    if (internal.destroyProviderConnectionReplacements !== undefined || retryWithOriginalConnections) {
      const refuse = () =>
        new OpenTofuControllerError(
          "failed_precondition",
          "Applied provider account evidence is unavailable.",
          { reason: "destroy_connection_recovery_unproven" },
        );
      if (
        !appliedPlan?.resolvedProviderBindingsDigest ||
        appliedPlan.requiredProviderRequirements === undefined
      ) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "Applied provider account evidence is unavailable.",
          {
            reason: "destroy_connection_recovery_unproven",
            connectionRecoveryFailure: "applied_evidence_unavailable",
          },
        );
      }
      try {
        const prior = appliedPlan.destroyConnectionRecovery
          ? parseDestroyProviderConnectionReplacements(
              appliedPlan.destroyConnectionRecovery.replacements,
              { allowOriginalConnection: true },
            )
          : [];
        // An ordinary manual Destroy uses the original bindings. Record that
        // choice against the exact partial state, without inheriting a key the
        // person previously chose for a different Plan.
        const selected = retryWithOriginalConnections
          ? prior.map(({ connectionId }) => ({ connectionId, replacementConnectionId: connectionId }))
          : parseDestroyProviderConnectionReplacements(
              internal.destroyProviderConnectionReplacements, { allowOriginalConnection: true },
            );
        const originalSelections = selected.filter(({ connectionId, replacementConnectionId }) =>
          connectionId === replacementConnectionId);
        if (originalSelections.length > 0) {
          if (!canRetryWithOriginalConnections ||
            (!retryWithOriginalConnections && originalSelections.some(({ connectionId }) =>
              !prior.some(row => row.connectionId === connectionId && row.replacementConnectionId !== connectionId))) ||
            !(await this.#hasPersistedPartialDestroy(capsule, appliedPlan))) throw refuse();
        }
        // Persist the effective selection once so subsequent Apply and
        // recovery resolve exactly the connections reviewed in this Plan.
        const effective = new Map(prior.map((row) => [row.connectionId, row]));
        for (const row of selected) effective.set(row.connectionId, row);
        destroyConnectionRecovery = {
          appliedPlanRunId: appliedPlan.id,
          appliedProviderBindingsDigest: appliedPlan.resolvedProviderBindingsDigest,
          replacements: parseDestroyProviderConnectionReplacements(
            [...effective.values()],
            { allowOriginalConnection: true },
          ),
        };
      } catch {
        throw refuse();
      }
    }
    const destroyProviderRequirements = appliedPlan
      ? (() => {
          const inventory = normalizeDestroyProviderInventory(
            appliedPlan.requiredProviders,
            appliedPlan.requiredProviderRequirements,
          );
          const requiredProviderRequirements =
            requiredProviderRequirementsForNewPlan(
              inventory.requiredProviders,
              inventory.exactRequirements,
              runnerProfile.requireProviderBindings === true,
            );
          return {
            requiredProviders: inventory.requiredProviders,
            requiredProviderRequirements,
          };
        })()
      : undefined;
    let destroyReceiptBindingProof: DestroyReceiptBindingProof | undefined;
    if (destroyConnectionRecovery && destroyProviderRequirements) {
      const bindings = await this.#resolveDestroyConnectionRecovery(
        capsule,
        providerBindingResolutionRequirements(
          destroyProviderRequirements.requiredProviderRequirements,
          runnerProfile,
        ),
        destroyConnectionRecovery,
        {
          captureCredentialDelivery: true,
          recordReceiptBindingProof: proof => { destroyReceiptBindingProof = proof; },
        },
      );
      const credentialDelivery = destroyConnectionCredentialDelivery(bindings);
      if (credentialDelivery.length) {
        destroyConnectionRecovery = { ...destroyConnectionRecovery, credentialDelivery };
      }
    }
    return {
      destroyConnectionRecovery,
      destroyProviderRequirements,
      destroyReceiptBindingProof,
    };
  }

  /**
   * Picks the latest SourceSnapshot for a Source's current Git ref/path.
   * Source sync archives the selected subtree, so a same-ref snapshot from a
   * previous defaultPath is not interchangeable with the current Capsule path.
   */
  async #resolveLatestSnapshot(
    sourceId: string,
    ref: string,
    path: string,
  ): Promise<SourceSnapshot | undefined> {
    const snapshots = await this.#store.listSourceSnapshots(sourceId);
    if (snapshots.length === 0) return undefined;
    // listSourceSnapshots is ordered oldest-first (fetchedAt asc); the last
    // ref/path-matching snapshot is the newest archive for that Capsule path.
    const matches = snapshots.filter(
      (snap) => snap.ref === ref && snap.path === path,
    );
    return matches[matches.length - 1];
  }

  async #resolvePlanSourceSnapshotId(capsule: Capsule): Promise<string> {
    if (!capsule.sourceId) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `capsule ${capsule.id} has no Git Source`,
      );
    }
    const source = await this.#store.getSource(capsule.sourceId);
    if (!source) {
      throw new OpenTofuControllerError(
        "not_found",
        `source ${capsule.sourceId} not found for capsule ${capsule.id}`,
      );
    }
    if (!capsule.currentStateVersionId) {
      const installConfig = await this.#store.getInstallConfig(
        capsule.installConfigId,
      );
      if (!installConfig) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `install_config_not_found: ${capsule.installConfigId}`,
        );
      }
      const acceptedRepositoryInstallUx =
        installConfig.installExperience?.repositoryInstallUx?.status ===
        "accepted";
      const pinnedSnapshotId = installConfig.internal?.sourceSnapshotId;
      if (acceptedRepositoryInstallUx && !pinnedSnapshotId) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "repository_install_ux_snapshot_missing: the initial Plan has no reviewed SourceSnapshot pin",
        );
      }
      if (pinnedSnapshotId) {
        const snapshot = await this.#requireSourceSnapshotForSource(
          source.id,
          pinnedSnapshotId,
        );
        const expectedDigest =
          installConfig.internal?.repositoryInstallUxDigest;
        if (
          !expectedDigest ||
          snapshot.repositoryManifest?.status !== "present" ||
          snapshot.repositoryManifest.digest !== expectedDigest ||
          (installConfig.installExperience?.repositoryInstallUx?.apiVersion !== undefined &&
            installConfig.installExperience.repositoryInstallUx.apiVersion !==
              snapshot.repositoryManifest.document.apiVersion)
        ) {
          throw new OpenTofuControllerError(
            "failed_precondition",
            "repository_install_ux_snapshot_mismatch: the initial Plan snapshot does not match the reviewed install configuration",
          );
        }
        return snapshot.id;
      }
    }
    const snapshot = await this.#resolveLatestSnapshot(
      source.id,
      source.defaultRef,
      source.defaultPath,
    );
    if (!snapshot) {
      throw sourceSyncRequiredError(
        `source_sync_required: capsule ${capsule.id} has no SourceSnapshot for source ${source.id} ref ${source.defaultRef} path ${source.defaultPath}; run a source sync first`,
      );
    }
    return snapshot.id;
  }

  /**
   * Resolves a SourceSnapshot by id and asserts it belongs to the given Source.
   * Used by the rollback-plan path to pin a prior StateVersion's source; a
   * snapshot from another Source (or a missing id) is a typed 404.
   */
  async #requireSourceSnapshotForSource(
    sourceId: string,
    snapshotId: string,
  ): Promise<SourceSnapshot> {
    const snapshots = await this.#store.listSourceSnapshots(sourceId);
    const snapshot = snapshots.find((snap) => snap.id === snapshotId);
    if (!snapshot) {
      throw new OpenTofuControllerError(
        "not_found",
        `source snapshot ${snapshotId} not found for source ${sourceId}`,
      );
    }
    return snapshot;
  }

  /**
   * Validates and returns the module coordinate that the applied PlanRun used.
   * A mutable InstallConfig may be edited after Apply. Uninstall and rollback
   * restore the exact child module selected by the relevant StateVersion.
   */
  #assertAppliedPlanSource(input: {
    readonly operation: "destroy" | "rollback";
    readonly capsule: Capsule;
    readonly source: Source;
    readonly snapshot: SourceSnapshot;
    readonly planRun: PlanRun;
  }): string | undefined {
    const plannedSourceValue = input.planRun.source as unknown;
    const plannedSource = isPlainRecord(plannedSourceValue)
      ? plannedSourceValue
      : undefined;
    const modulePath =
      typeof plannedSource?.modulePath === "string"
        ? plannedSource.modulePath
        : undefined;
    if (
      !plannedSource ||
      plannedSource.kind !== "git" ||
      typeof plannedSource.url !== "string" ||
      plannedSource.url.trim() === "" ||
      typeof plannedSource.commit !== "string" ||
      plannedSource.commit.trim() === "" ||
      (plannedSource.modulePath !== undefined &&
        typeof plannedSource.modulePath !== "string") ||
      !isPlainRecord(input.source) ||
      !isPlainRecord(input.snapshot) ||
      typeof input.source.id !== "string" ||
      input.source.id.trim() === "" ||
      typeof input.source.workspaceId !== "string" ||
      input.source.workspaceId.trim() === "" ||
      typeof input.source.url !== "string" ||
      input.source.url.trim() === "" ||
      typeof input.snapshot.id !== "string" ||
      input.snapshot.id.trim() === "" ||
      typeof input.snapshot.workspaceId !== "string" ||
      input.snapshot.workspaceId.trim() === "" ||
      typeof input.snapshot.sourceId !== "string" ||
      input.snapshot.sourceId.trim() === "" ||
      typeof input.snapshot.url !== "string" ||
      input.snapshot.url.trim() === "" ||
      typeof input.snapshot.ref !== "string" ||
      input.snapshot.ref.trim() === "" ||
      typeof input.snapshot.path !== "string" ||
      input.snapshot.path.trim() === ""
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `capsule ${input.capsule.id} applied PlanRun has invalid Git source provenance`,
        { reason: `${input.operation}_source_provenance_invalid` },
      );
    }
    if (
      input.source.id !== input.capsule.sourceId ||
      input.source.workspaceId !== input.capsule.workspaceId ||
      input.snapshot.origin !== "git" ||
      input.snapshot.workspaceId !== input.capsule.workspaceId ||
      input.snapshot.sourceId !== input.source.id ||
      input.snapshot.url !== input.source.url ||
      typeof input.snapshot.resolvedCommit !== "string" ||
      input.snapshot.resolvedCommit.trim() === "" ||
      input.snapshot.id !== input.planRun.sourceSnapshotId
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `capsule ${input.capsule.id} applied PlanRun SourceSnapshot provenance is invalid`,
        { reason: `${input.operation}_source_provenance_invalid` },
      );
    }
    const expectedSource = snapshotModuleSource(
      input.source,
      input.snapshot,
      modulePath,
    );
    if (
      plannedSource.url !== expectedSource.url ||
      plannedSource.commit.toLowerCase() !== expectedSource.commit ||
      normalizeAppliedModulePath(modulePath) !==
        expectedSource.modulePath
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `capsule ${input.capsule.id} applied PlanRun source does not match its SourceSnapshot`,
        { reason: `${input.operation}_source_provenance_invalid` },
      );
    }
    return expectedSource.modulePath;
  }

  async #ensureCapsuleCompatibilityReport(
    capsule: Capsule,
    source: Source,
    snapshot: SourceSnapshot,
    modulePath: string | undefined,
    managementAuthority: WorkspaceManagementAuthority | null,
    executionAuthorityEpoch: number | undefined,
  ): Promise<CapsuleCompatibilityReport | undefined> {
    const existing = capsule.compatibilityReportId
      ? await this.#store.getCapsuleCompatibilityReport(
          capsule.compatibilityReportId,
        )
      : undefined;
    const policy = await this.#policyForCapsule(capsule);
    if (
      existing &&
      this.#isCompatibilityReportScopedToCapsulePlan(
        existing,
        capsule,
        source,
        snapshot,
        modulePath,
      )
    ) {
      this.#assertCompatibilityReportRunnable(existing, policy);
      return existing;
    }
    const preflight =
      await this.#store.getLatestCapsuleCompatibilityReportForSourceSnapshot(
        snapshot.id,
        {
          sourceId: source.id,
          capsuleId: capsule.id,
        },
      );
    // A preflight report that analyzed a different module path is not evidence
    // about this plan's module. That is an ordinary miss, not tampering, so
    // fall through to a fresh Capsule Gate run at the planned path rather than
    // reusing it.
    if (
      preflight &&
      this.#isCompatibilityReportScopedToCapsulePlan(
        preflight,
        capsule,
        source,
        snapshot,
        modulePath,
      )
    ) {
      this.#assertCompatibilityReportRunnable(preflight, policy);
      await this.#recordCapsuleCompatibility(
        capsule, preflight, executionAuthorityEpoch, managementAuthority,
      );
      return preflight;
    }
    if (!this.#sourcesService) {
      if (existing) {
        this.#assertCompatibilityReportScopedToCapsulePlan(
          existing,
          capsule,
          source,
          snapshot,
          modulePath,
        );
      }
      return undefined;
    }
    const { report } = await this.#sourcesService.createCompatibilityCheck(
      source.id,
      {
        sourceSnapshotId: snapshot.id,
        capsuleId: capsule.id,
        ...(modulePath ? { modulePath } : {}),
      },
      { kind: "captured", authority: managementAuthority },
    );
    this.#assertCompatibilityReportRunnable(report, policy);
    await this.#recordCapsuleCompatibility(
      capsule, report, executionAuthorityEpoch, managementAuthority,
    );
    return report;
  }

  async #useCapsuleCompatibilityReportHint(
    capsule: Capsule,
    source: Source,
    snapshot: SourceSnapshot,
    reportId: string,
    modulePath: string | undefined,
    executionAuthorityEpoch: number | undefined,
    managementAuthority: WorkspaceManagementAuthority | null,
  ): Promise<CapsuleCompatibilityReport> {
    const report = await this.#store.getCapsuleCompatibilityReport(reportId);
    if (!report) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `compatibility_report_missing: ${reportId}`,
        { reason: "compatibility_report_missing" },
      );
    }
    this.#assertCompatibilityReportScopedToCapsulePlan(
      report,
      capsule,
      source,
      snapshot,
      modulePath,
    );
    const policy = await this.#policyForCapsule(capsule);
    this.#assertCompatibilityReportRunnable(report, policy);
    if (capsule.compatibilityReportId !== report.id) {
      await this.#recordCapsuleCompatibility(
        capsule, report, executionAuthorityEpoch, managementAuthority,
      );
    }
    return report;
  }

  async #recordCapsuleCompatibility(
    capsule: Capsule,
    report: CapsuleCompatibilityReport,
    epoch: number | undefined,
    managementAuthority: WorkspaceManagementAuthority | null,
  ): Promise<void> {
    // An immutable report can finish during drain; changing the Capsule's
    // current pointer is a new admission under the original Plan authority.
    if (managementAuthority === null) {
      throw workspaceManagementAdmissionConflictError();
    }
    if (epoch === undefined) {
      throw new OpenTofuControllerError(
        "not_found",
        `capsule ${capsule.id} not found`,
      );
    }
    const result = await this.#store.updateCapsuleLifecycle({
      capsuleId: capsule.id,
      expected: capsuleLifecycleExpected(capsule, epoch),
      mutation: {
        kind: "compatibility",
        reportId: report.id,
        status: report.level,
        expectedWorkspaceManagementAuthority: managementAuthority,
      },
      updatedAt: new Date(this.#now()).toISOString(),
    });
    if (result.kind === "updated") return;
    throw new OpenTofuControllerError(
      "failed_precondition",
      `capsule ${capsule.id} lifecycle changed while recording compatibility`,
      { reason: "capsule_lifecycle_changed" },
    );
  }

  #isCompatibilityReportScopedToCapsulePlan(
    report: CapsuleCompatibilityReport,
    capsule: Capsule,
    source: Source,
    snapshot: SourceSnapshot,
    modulePath: string | undefined,
  ): boolean {
    return (
      report.sourceSnapshotId === snapshot.id &&
      (!report.sourceId || report.sourceId === source.id) &&
      (!report.capsuleId || report.capsuleId === capsule.id) &&
      this.#isCompatibilityReportForPlannedModule(report, modulePath)
    );
  }

  /**
   * A report only reviewed the module it was analyzed for. The plan executes
   * `InstallConfig.modulePath`, so a report produced for a benign sibling
   * module in the same snapshot must never gate it. A report written before the
   * analyzed path was recorded is unknown, not root, and is never reusable.
   */
  #isCompatibilityReportForPlannedModule(
    report: CapsuleCompatibilityReport,
    modulePath: string | undefined,
  ): boolean {
    if (!report.modulePath) return false;
    return (
      normalizeCompatibilityReportModulePath(report.modulePath) ===
      normalizeCompatibilityReportModulePath(modulePath)
    );
  }

  #assertCompatibilityReportScopedToCapsulePlan(
    report: CapsuleCompatibilityReport,
    capsule: Capsule,
    source: Source,
    snapshot: SourceSnapshot,
    modulePath: string | undefined,
  ): void {
    if (report.sourceSnapshotId !== snapshot.id) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `compatibility_report_snapshot_mismatch: plan uses SourceSnapshot ` +
          `${snapshot.id} but report ${report.id} was created for ` +
          `${report.sourceSnapshotId}`,
        { reason: "compatibility_report_snapshot_mismatch" },
      );
    }
    if (report.sourceId && report.sourceId !== source.id) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `compatibility_report_source_mismatch: plan uses Source ${source.id} ` +
          `but report ${report.id} was created for ${report.sourceId}`,
        { reason: "compatibility_report_source_mismatch" },
      );
    }
    if (report.capsuleId && report.capsuleId !== capsule.id) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `compatibility_report_capsule_mismatch: plan uses Capsule ` +
          `${capsule.id} but report ${report.id} was created for ` +
          `${report.capsuleId}`,
        { reason: "compatibility_report_capsule_mismatch" },
      );
    }
    if (!this.#isCompatibilityReportForPlannedModule(report, modulePath)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `compatibility_report_module_path_mismatch: plan executes module path ` +
          `${normalizeCompatibilityReportModulePath(modulePath)} but report ` +
          `${report.id} analyzed ` +
          `${report.modulePath ? normalizeCompatibilityReportModulePath(report.modulePath) : "an unrecorded path"}`,
        { reason: "compatibility_report_module_path_mismatch" },
      );
    }
  }

  #assertCompatibilityReportRunnable(
    report: CapsuleCompatibilityReport,
    policy?: PolicyConfig,
  ): void {
    const evaluation = evaluateCompatibilityReportAgainstPolicy(report, policy);
    if (evaluation.runnable) {
      return;
    }
    throw new OpenTofuControllerError(
      "failed_precondition",
      evaluation.reasons[0] ??
        `compatibility_report_not_runnable: report ${report.id} is ${report.level}`,
      { reason: "compatibility_report_not_runnable" },
    );
  }

  async #evaluateDeclaredEnvProviderExecutionPolicy(input: {
    readonly profile: RunnerProfile;
    readonly capsule?: Capsule;
    readonly requiredProviders: readonly string[];
    readonly requiredProviderRequirements: readonly CapsuleProviderRequirement[];
    readonly appliedDestroyProviderScope?: boolean;
    readonly destroyConnectionRecovery?: PlanRun["destroyConnectionRecovery"];
  }): Promise<{ readonly reasons: readonly string[] }> {
    if (!input.capsule) return { reasons: [] };
    this.#connectionsService ??= new ConnectionsService({
      store: this.#store,
      appOwnership: this.#appOwnership,
      operatorProviderConnections: this.#operatorProviderConnections,
      allowOperatorScopedProviderConnections:
        this.#allowOperatorScopedProviderConnections,
    });
    const requirements = providerBindingResolutionRequirements(input.requiredProviderRequirements, input.profile);
    const resolved = input.destroyConnectionRecovery
      ? await this.#resolveDestroyConnectionRecovery(input.capsule, requirements, input.destroyConnectionRecovery)
      : input.appliedDestroyProviderScope
        ? await this.#connectionsService.resolveAppliedDestroyProviderBindings(input.capsule, requirements)
        : await this.#connectionsService.resolveProviderBindings(input.capsule);
    const declaredEnvConnections = resolved
      .map((entry) => entry.connection)
      .filter(
        (connection): connection is NonNullable<typeof connection> =>
          connection !== undefined &&
          usesDeclaredEnvCredentialRecipe(connection),
      );
    if (declaredEnvConnections.length === 0) return { reasons: [] };

    const reasons: string[] = [];
    if (input.requiredProviders.length === 0) {
      reasons.push(
        `declared-env provider bindings on runner profile ${input.profile.id} require requiredProviders before OpenTofu init`,
      );
    }
    for (const connection of declaredEnvConnections) {
      if (connection.scope !== "workspace") {
        reasons.push(
          `declared-env provider connection ${connection.id} for ${connection.provider} must be Workspace-scoped`,
        );
      }
    }
    return { reasons };
  }

  #hasRunnerForProfile(profile: RunnerProfile): boolean {
    return (
      typeof profile.executorId === "string" &&
      profile.executorId.trim().length > 0 &&
      this.#runnerExecutors.has(profile.executorId)
    );
  }

  #runnerForProfile(profile: RunnerProfile): OpenTofuRunner {
    if (!profile.executorId?.trim()) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `runner profile ${profile.id} has no executorId`,
      );
    }
    const runner = this.#runnerExecutors.get(profile.executorId);
    if (!runner) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `runner profile ${profile.id} references unregistered executor ${profile.executorId}`,
      );
    }
    return runner;
  }

  /**
   * Threads Capsule Gate results into the plan PolicyDecision (core-spec §25)
   * without replacing the hard pre-mint guard (§26). Runnable reports keep the
   * policy passed but are still summarized in `plan.policy_evaluated` audit
   * metadata; stale/missing/non-runnable reports become policy block reasons.
   */
  async #evaluateCapsuleCompatibilityPolicy(input: {
    readonly planRunId: string;
    readonly operation: PlanRun["operation"];
    readonly compatibilityReportId?: string;
    readonly sourceSnapshotId?: string;
    readonly policy?: PolicyConfig;
  }): Promise<{
    readonly reasons: readonly string[];
    readonly audit?: Readonly<Record<string, JsonValue>>;
  }> {
    // Compatibility reports are create/update admission evidence, never a
    // teardown lock. Destroy must not even read a legacy report row while
    // completing its plan.
    if (input.operation === "destroy" || !input.compatibilityReportId) {
      return { reasons: [] };
    }
    const report = await this.#store.getCapsuleCompatibilityReport(
      input.compatibilityReportId,
    );
    if (!report) {
      return {
        reasons: [
          `compatibility_report_missing: plan run ${input.planRunId} references CompatibilityReport ${input.compatibilityReportId} which no longer exists`,
        ],
        audit: {
          reportId: input.compatibilityReportId,
          status: "missing",
        },
      };
    }
    const findingCounts = report.findings.reduce(
      (counts, finding) => {
        counts[finding.severity] += 1;
        return counts;
      },
      { info: 0, warning: 0, error: 0 },
    );
    const audit = {
      reportId: report.id,
      level: report.level,
      findingCount: report.findings.length,
      infoCount: findingCounts.info,
      warningCount: findingCounts.warning,
      errorCount: findingCounts.error,
    } satisfies Readonly<Record<string, JsonValue>>;
    const reasons: string[] = [];
    if (
      input.sourceSnapshotId &&
      report.sourceSnapshotId !== input.sourceSnapshotId
    ) {
      reasons.push(
        `compatibility_report_snapshot_mismatch: plan run ${input.planRunId} uses SourceSnapshot ${input.sourceSnapshotId} but report ${report.id} was created for ${report.sourceSnapshotId}`,
      );
    }
    reasons.push(
      ...evaluateCompatibilityReportAgainstPolicy(report, input.policy).reasons,
    );
    return { reasons, audit };
  }

  /** Builds a plan request for the Capsule's selected Git module. */
  async #capsulePlanRequest(input: {
    readonly capsule: Capsule;
    readonly installConfig: InstallConfig;
    readonly variableConfig?: InstallConfig;
    readonly source: Source;
    readonly snapshot: SourceSnapshot;
    readonly operation: "create" | "update" | "destroy";
    readonly appliedDestroyProviderScope?: true;
    readonly destroyConnectionRecovery?: PlanRun["destroyConnectionRecovery"];
    readonly modulePath: string | undefined;
    readonly runnerProfileId?: string;
    readonly requiredProviders?: readonly string[];
    readonly requiredProviderRequirements?: readonly CapsuleProviderRequirement[];
    readonly compatibilityReport?: CapsuleCompatibilityReport;
    readonly skipReadySourceFileDiscovery?: boolean;
  }): Promise<{
    readonly request: CreatePlanRunRequest;
    readonly capsulePlan: CapsulePlanContext;
    readonly requiredProviderRequirements: readonly CapsuleProviderRequirement[];
    readonly genericRootPlan?: RunEngineGenericRootPlanContext;
    readonly capsulePlanExecutionAuthority: CapsulePlanExecutionAuthority;
  }> {
    const moduleSource = snapshotModuleSource(
      input.source,
      input.snapshot,
      input.modulePath,
    );
    const generic = await this.#genericCapsulePlanRequest(input, moduleSource);
    return {
      request: generic.request,
      capsulePlan: generic.capsulePlan,
      requiredProviderRequirements: generic.requiredProviderRequirements,
      genericRootPlan: generic.genericRootPlan,
      capsulePlanExecutionAuthority: generic.capsulePlanExecutionAuthority,
    };
  }

  readPendingRepositoryReAdoptionReceipt(capsule: Capsule, config: InstallConfig) {
    return pendingRepositoryReAdoptionReceipt(capsule, config, async () => {
      const applied = await this.#currentStatePlanProvenance(capsule);
      return applied?.plan.origin?.kind === "rollback" ? applied.plan.rollbackInstallConfig?.id : undefined;
    });
  }

  async #rollbackStatePlan(capsule: Capsule, stateVersionId: string, snapshotId: string | undefined) {
    const target = await this.#store.getStateVersion(stateVersionId);
    const provenance = target && target.id === stateVersionId &&
        target.generation <= capsule.currentStateGeneration
      ? await this.#validatedPlanRunForStateVersion(capsule, target, new Set())
      : undefined;
    if (!provenance || !snapshotId || provenance.plan.sourceSnapshotId !== snapshotId) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "The selected StateVersion has no verified applied Plan and SourceSnapshot.",
        { reason: "rollback_source_provenance_invalid" },
      );
    }
    return provenance;
  }

  async #verifiedRollbackInstallConfig(plan: PlanRun): Promise<InstallConfig | undefined> {
    const reference = plan.rollbackInstallConfig;
    if (!reference || plan.origin?.kind !== "rollback") return undefined;
    // Workspace-owned settings are insert-only. Shared templates can be
    // patched after detachment and cannot serve as durable rollback evidence.
    const config = await this.#store.getInstallConfig(reference.id);
    return config?.id === reference.id && config.workspaceId === plan.workspaceId &&
      await stableJsonDigest(config) === reference.digest ? config : undefined;
  }

  /** Resolve the saved mapping used to produce the selected state. */
  async #stateVariableConfiguration(
    capsule: Capsule,
    currentConfig: InstallConfig,
    appliedState: {
      readonly plan: PlanRun;
      readonly producer: StateVersion;
    },
    executionEpoch: number | undefined,
    operation: "destroy" | "rollback",
  ): Promise<InstallConfig | undefined> {
    const receipt = currentConfig.internal?.reAdoption;
    if (!appliedState.plan.rollbackInstallConfig && !currentConfig.internal?.workspacePolicyBake &&
      !receipt?.previousStateVersionId) return;

    const unavailable = () => new OpenTofuControllerError(
      "failed_precondition",
      "The applied input mapping for this app cannot be verified.",
      { reason: `${operation}_applied_variables_unproven` },
    );
    let state = appliedState;
    // A partial destroy advances state without adopting any saved settings.
    // Follow its verified predecessor after resolving any Restore edges.
    while (state.plan.operation === "destroy") {
      const { plan, producer } = state;
      if (!plan.capsuleCurrentStateVersionId || !plan.baseStateGeneration ||
        plan.baseStateGeneration + 1 !== producer.generation) throw unavailable();
      const previous = await this.#currentStatePlanProvenance({
        ...capsule,
        currentStateVersionId: plan.capsuleCurrentStateVersionId,
        currentStateGeneration: plan.baseStateGeneration,
      });
      if (!previous) throw unavailable();
      state = previous;
    }

    if (state.plan.rollbackInstallConfig) {
      const historical = await this.#verifiedRollbackInstallConfig(state.plan);
      if (!historical) throw unavailable();
      return historical;
    }

    // Restore can return to a different generation than the one named by a
    // later settings receipt. The producing Plan's epoch identifies which
    // configuration was installed even across that jump.
    const appliedEpoch = state.plan.capsuleExecutionAuthorityEpoch ?? 1;
    if (typeof executionEpoch !== "number" || !Number.isSafeInteger(appliedEpoch) ||
      appliedEpoch < 1 || appliedEpoch > executionEpoch) throw unavailable();
    let config = currentConfig;
    const seen = new Set<string>();
    while (true) {
      const reAdoption = config.internal?.reAdoption;
      const policyBake = reAdoption ? undefined : config.internal?.workspacePolicyBake;
      const predecessor = reAdoption ?? policyBake;
      if (!predecessor) break;
      if (seen.has(config.id) || config.workspaceId !== capsule.workspaceId) throw unavailable();
      seen.add(config.id);
      if (reAdoption) {
        const previousEpoch = reAdoption.previousExecutionAuthorityEpoch;
        if (reAdoption.capsuleId !== capsule.id || !Number.isSafeInteger(previousEpoch) ||
          previousEpoch < 1 || previousEpoch >= executionEpoch ||
          !await hasValidDerivedTargetSeal(config)) throw unavailable();
        if (previousEpoch < appliedEpoch) break;
        executionEpoch = previousEpoch;
      }
      const previous = await this.#store.getInstallConfig(predecessor.previousInstallConfigId);
      if (!previous || previous.id !== predecessor.previousInstallConfigId ||
        (previous.workspaceId !== undefined && previous.workspaceId !== capsule.workspaceId) ||
        await stableJsonDigest(previous) !== predecessor.previousInstallConfigDigest) throw unavailable();
      // A policy-only successor has no re-adoption epoch. Its predecessor is
      // safe to follow for this read only if the two input mappings agree.
      if (policyBake && (policyBake.workspaceId !== capsule.workspaceId ||
        stableStringify([config.variableMapping, config.installContextVariableMapping]) !==
          stableStringify([previous.variableMapping, previous.installContextVariableMapping]))) throw unavailable();
      config = previous;
    }
    return config;
  }

  /**
   * Generic Capsule plan request: the snapshot source stays as the child module
   * to be copied under the Takosumi generated root. The generated root itself is
   * created from the selected source and install configuration.
   */
  async #genericCapsulePlanRequest(
    input: {
      readonly capsule: Capsule;
      readonly installConfig: InstallConfig;
      readonly variableConfig?: InstallConfig;
      readonly operation: "create" | "update" | "destroy";
      readonly appliedDestroyProviderScope?: true;
      readonly destroyConnectionRecovery?: PlanRun["destroyConnectionRecovery"];
      readonly modulePath: string | undefined;
      readonly runnerProfileId?: string;
      readonly requiredProviders?: readonly string[];
      readonly requiredProviderRequirements?: readonly CapsuleProviderRequirement[];
      readonly compatibilityReport?: CapsuleCompatibilityReport;
      readonly snapshot: SourceSnapshot;
      readonly skipReadySourceFileDiscovery?: boolean;
    },
    moduleSource: OpenTofuModuleSource,
  ): Promise<{
    readonly request: CreatePlanRunRequest;
    readonly capsulePlan: CapsulePlanContext;
    readonly requiredProviderRequirements: readonly CapsuleProviderRequirement[];
    readonly genericRootPlan: RunEngineGenericRootPlanContext;
    readonly capsulePlanExecutionAuthority: CapsulePlanExecutionAuthority;
  }> {
    let privateRunFileSlots: InstallConfig["privateRunFiles"];
    try {
      privateRunFileSlots = normalizeInstallConfigPrivateRunFiles(
        input.installConfig.privateRunFiles,
      );
    } catch {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Capsule private Run file declaration is invalid",
        { reason: "private_run_file_declaration_invalid" },
      );
    }
    const profile = await this.#requireRunnerProfile(
      input.runnerProfileId ?? this.#defaultRunnerProfileId,
    );
    const compatibilityProviders = requiredProvidersFromCompatibilityReport(
      input.compatibilityReport,
      profile.allowedProviders,
    );
    let requiredProviders = input.requiredProviders
      ? normalizeProviders(input.requiredProviders)
      : compatibilityProviders;
    let requiredProviderRequirements = input.requiredProviderRequirements ??
      providerRequirementsFromCompatibilityReport(
        input.compatibilityReport,
        requiredProviders,
      );
    if (
      input.requiredProviders === undefined &&
      input.requiredProviderRequirements === undefined &&
      input.compatibilityReport === undefined &&
      requiredProviderRequirements.length === 0
    ) {
      const resolvedBindings = await this.#resolveCapsuleProviderBindings(
        input.capsule,
      );
      if (resolvedBindings.length > 0) {
        requiredProviderRequirements = providerRequirementsFromResolvedBindings(
          resolvedBindings,
        );
        requiredProviders = normalizeProviders(
          requiredProviderRequirements.map((requirement) => requirement.source),
        );
      }
    }
    const bindingRequirements = providerBindingResolutionRequirements(requiredProviderRequirements, profile);
    const capsulePlan = await this.#planResolution.resolveCapsulePlan(
      input.capsule,
      bindingRequirements,
      input.destroyConnectionRecovery
        ? await this.#resolveDestroyConnectionRecovery(input.capsule, bindingRequirements, input.destroyConnectionRecovery)
        : input.appliedDestroyProviderScope
          ? await this.#resolveCapsuleProviderBindingsForRun(input.capsule, bindingRequirements, true)
          : undefined,
    );
    const sourceFiles = await this.#sourceModuleFilesForGenericCapsule(
      input.compatibilityReport,
      input.snapshot,
      input.modulePath,
      {
        capsule: input.capsule,
        profile,
        skipReady: input.skipReadySourceFileDiscovery === true,
        readWithoutReport: input.operation === "destroy",
      },
    );
    const declaredInputs = declaredGenericCapsuleInputs(
      sourceFiles,
      input.compatibilityReport?.rootModuleVariables,
    );
    // The module's `workspace_id` context input is the Capsule's frozen
    // derivation scope: apps build storage paths, cookie contexts and resource
    // names from it, so it must never move when Workspace goes away.
    const variableConfig = input.variableConfig ?? input.installConfig;
    const explicitVariables = mergeInstallContextVariables(
      variableConfig.variableMapping,
      variableConfig.installContextVariableMapping,
      {
        workspaceId: capsuleScopeRef(input.capsule),
        capsuleId: input.capsule.id,
      },
    );
    const baseVariables = normalizeVariables(
      mergeJsonVariableDefaults(
        capsulePlan.providerInputDefaults,
        requestedGenericCapsuleVariables(
          explicitVariables,
          capsulePlan.providerInputDefaults,
          declaredInputs,
        ),
      ),
    );
    const capsuleExecutionAuthorityEpoch =
      await this.#store.getCapsuleExecutionAuthorityEpoch(input.capsule.id);
    if (
      typeof capsuleExecutionAuthorityEpoch !== "number" ||
      !Number.isSafeInteger(capsuleExecutionAuthorityEpoch) ||
      capsuleExecutionAuthorityEpoch < 1
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Capsule execution authority is unavailable for module-variable materialization",
      );
    }
    const moduleVariableMaterialization =
      await this.#materializeModuleVariablesForPlan({
        capsule: input.capsule,
        installConfig: input.installConfig,
        capsuleExecutionAuthorityEpoch,
        resolvedProviderBindings: capsulePlan.resolvedProviderBindings,
        variables: baseVariables,
      });
    const variables = normalizeVariables({
      ...baseVariables,
      ...(moduleVariableMaterialization?.variables ?? {}),
    });
    const interfaceMaterialization = input.operation === "destroy"
      ? undefined
      : await pinCapsuleInterfaceBlueprints({
          installConfigId: input.installConfig.id,
          blueprints: input.installConfig.interfaceBlueprints,
        });
    const runtimeInputWiring = runtimeInputWiringFromResolved(
      capsulePlan.resolvedProviderBindings,
    );
    const destroyRuntimeInputNonceAuthority = input.operation === "destroy"
      ? {
          currentStateVersionId: input.capsule.currentStateVersionId ?? null,
          currentStateGeneration: input.capsule.currentStateGeneration,
        }
      : undefined;
    return {
      capsulePlan,
      requiredProviderRequirements,
      capsulePlanExecutionAuthority: {
        workspaceId: input.capsule.workspaceId,
        capsuleId: input.capsule.id,
        installConfigId: input.installConfig.id,
        installConfigDigest: await stableJsonDigest(input.installConfig),
        capsuleExecutionAuthorityEpoch,
        ...(input.operation === "destroy"
          ? {
              // Preserve the exact no-state cursor too. `undefined` would
              // disable the final re-read fence and let a generation-0 → 1
              // Apply race mint a destroy Plan from an obsolete Capsule.
              ...destroyRuntimeInputNonceAuthority,
            }
          : {}),
      },
      request: {
        workspaceId: input.capsule.workspaceId,
        capsuleId: input.capsule.id,
        source: moduleSource,
        operation: input.operation,
        runnerProfileId: profile.id,
        requiredProviderRequirements,
        requiredProviders,
        ...(Object.keys(variables).length > 0 ? { variables } : {}),
      },
      genericRootPlan: {
        providerBindings: capsulePlan.providerBindings,
        resolvedProviderBindings: capsulePlan.resolvedProviderBindings,
        outputAllowlist: input.installConfig.outputAllowlist,
        ...runtimeInputPlanContext({
          wiring: runtimeInputWiring,
          capsule: input.capsule,
          installConfigId: input.installConfig.id,
          destroyAuthority: destroyRuntimeInputNonceAuthority,
        }),
        ...(input.installConfig.sourceBuild
          ? { sourceBuild: input.installConfig.sourceBuild }
          : {}),
        ...(privateRunFileSlots ? { privateRunFileSlots } : {}),
        ...(moduleVariableMaterialization
          ? { moduleVariableMaterialization }
          : {}),
        ...(interfaceMaterialization ? { interfaceMaterialization } : {}),
      },
    };
  }

  async #materializeModuleVariablesForPlan(input: {
    readonly capsule: Capsule;
    readonly installConfig: InstallConfig;
    readonly capsuleExecutionAuthorityEpoch: number;
    readonly resolvedProviderBindings: readonly ResolvedCapsuleProviderBinding[];
    readonly variables: Readonly<Record<string, JsonValue>>;
  }): Promise<CapsuleModuleVariableMaterialization | undefined> {
    if (!hasModuleVariableMaterialization(input.installConfig)) {
      return undefined;
    }
    if (!this.#moduleVariableMaterializer) {
      throw moduleVariableMaterializationError(
        "host materializer is unavailable",
      );
    }
    const materializerVariables = moduleVariableMaterializerInputVariables(
      input.installConfig,
      input.variables,
    );
    let result: CapsuleModuleVariableMaterialization | undefined;
    try {
      result = await this.#moduleVariableMaterializer.materialize({
        phase: "plan",
        capsuleExecutionAuthorityEpoch:
          input.capsuleExecutionAuthorityEpoch,
        capsule: input.capsule,
        installConfig: input.installConfig,
        resolvedProviderBindings: input.resolvedProviderBindings,
        variables: materializerVariables,
      });
    } catch (error) {
      throw moduleVariableMaterializationError(errorMessage(error));
    }
    return requireValidModuleVariableMaterialization(
      input.installConfig,
      result,
    );
  }

  async #revalidateModuleVariableMaterialization(
    planRun: PlanRun,
    inputs: PlanRunInputs | undefined,
    phase: "apply_check" | "apply",
  ): Promise<void> {
    const expectedDigest = inputs?.moduleVariableMaterializationDigest;
    if (!planRun.capsuleContext || !planRun.capsuleId) {
      if (expectedDigest) {
        throw moduleVariableMaterializationError(
          "a non-Capsule Plan cannot carry a materialization digest",
        );
      }
      return;
    }
    const capsule = await this.#requireCapsule(planRun.capsuleId);
    const installConfig = await this.#store.getInstallConfig(
      capsule.installConfigId,
    );
    if (!installConfig) {
      throw moduleVariableMaterializationError(
        `InstallConfig ${capsule.installConfigId} is missing`,
      );
    }
    const declared = hasModuleVariableMaterialization(installConfig);
    if (!expectedDigest && !declared) return;
    if (!expectedDigest) {
      throw moduleVariableMaterializationError(
        "the declaration appeared after Plan and has no pinned digest",
      );
    }
    if (!inputs) {
      throw moduleVariableMaterializationError(
        "the Plan input sidecar is missing",
      );
    }
    if (!this.#moduleVariableMaterializer) {
      throw moduleVariableMaterializationError(
        "host materializer is unavailable",
      );
    }
    const resolvedProviderBindings =
      (await this.#resolveRunProviderBindings(planRun)) ?? [];
    const materializerVariables = moduleVariableMaterializerInputVariables(
      installConfig,
      inputs.variables,
    );
    const plannedVariables = moduleVariableMaterializerPlannedVariables(
      installConfig,
      inputs.variables,
    );
    let result: CapsuleModuleVariableMaterialization | undefined;
    try {
      result = await this.#moduleVariableMaterializer.materialize({
        phase,
        expectedDigest,
        plannedVariables,
        capsuleExecutionAuthorityEpoch:
          planRun.capsuleExecutionAuthorityEpoch ?? 1,
        capsule,
        installConfig,
        resolvedProviderBindings,
        variables: materializerVariables,
      });
    } catch (error) {
      throw moduleVariableMaterializationError(errorMessage(error));
    }
    const current = requireValidModuleVariableMaterialization(
      installConfig,
      result,
    );
    if (current.digest !== expectedDigest) {
      throw moduleVariableMaterializationError(
        "digest changed since Plan",
      );
    }
    assertPinnedModuleVariableValues(inputs.variables, current);
  }

  /**
   * Resolves the Plan-time wiring for run-scoped sensitive provider inputs.
   *
   * Value-free throughout: it derives the plan-stable nonce and pins the exact
   * deliverable name set, and no value leaves the materializer. The nonce
   * digests the sealed generation, so this is where the materializer first
   * seals a Capsule's generated values and where it re-seals them (opening the
   * previous generation to carry its values forward) after a profile change.
   * The values are delivered only at Apply, by the credential broker.
   *
   * Destroy uses separate nonce-only wiring derived from the already-captured
   * StateVersion cursor. It never asks the materializer for a profile, nonce,
   * or values and never pins a dispatch descriptor.
   *
   * One situation leaves the path inert rather than failing the Run:
   *   - a Capsule whose pinned provider version does not PROVE the provider
   *     accepts the arguments, which is reported as a value-free warning so a
   *     Capsule that does not need run-scoped inputs still plans.
   */
  async #runtimeInputsForPlan(
    context: RunEngineGenericRootPlanContext,
    input: {
      readonly destroy: boolean;
      readonly rootProviderRequirements: readonly RootProviderRequirement[];
    },
  ): Promise<
    | {
        readonly descriptor?: DispatchRuntimeInputs;
        readonly rootWiring?: ResolvedRootRuntimeInputs;
        readonly diagnostic?: RunDiagnostic;
      }
    | undefined
  > {
    const wiring = context.runtimeInputWiring;
    if (!wiring || context.runtimeInputAuthority === undefined) return undefined;
    const authority = context.runtimeInputAuthority;
    const scopeRef = context.runtimeInputScopeRef;
    const pinnedVersion = input.rootProviderRequirements.find(
      (requirement) =>
        requirement.moduleLocalName === wiring.moduleLocalName &&
        requirement.childAlias === undefined,
    )?.version;
    if (
      !providerVersionMeetsRuntimeInputFloor(
        pinnedVersion,
        wiring.minimumProviderVersion,
      )
    ) {
      return {
        diagnostic: {
          severity: "warning",
          code: RUNTIME_INPUTS_PROVIDER_VERSION_UNPROVEN_REASON,
          message:
            `run-scoped sensitive provider inputs stay inert: provider ` +
            `${wiring.moduleLocalName} needs an exact supported release for ` +
            `${wiring.minimumProviderVersion}: the same stable major at or ` +
            `above that floor, or the exact declared unstable release`,
          ...(pinnedVersion ? { detail: `pinned version ${pinnedVersion}` } : {}),
        },
      };
    }
    if (input.destroy) {
      const stateAuthority = context.destroyRuntimeInputNonceAuthority;
      if (!stateAuthority) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "destroy runtime input nonce requires an immutable Capsule state cursor",
          { reason: "destroy_runtime_input_authority_missing" },
        );
      }
      const nonce = await destroyRuntimeInputNonce({
        scopeRef,
        capsuleId: authority.capsuleId,
        providerInstance: runtimeInputProviderInstanceForStorage(wiring),
        ...stateAuthority,
      });
      return {
        rootWiring: {
          moduleLocalName: wiring.moduleLocalName,
          ...(wiring.rootAlias ? { rootAlias: wiring.rootAlias } : {}),
          nonce,
          nonceArgument: wiring.nonceArgument,
        },
      };
    }
    const materializer = this.#runtimeInputMaterializer;
    if (!materializer) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "run-scoped sensitive provider inputs are declared but no runtime input materializer is configured",
        { reason: RUNTIME_INPUT_MATERIALIZER_UNAVAILABLE_REASON },
      );
    }
    let profile;
    try {
      profile = await materializer.profile(authority);
    } catch (error) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `run-scoped sensitive provider inputs have no manifest-gated runtime binding profile: ${errorMessage(error)}`,
        { reason: RUNTIME_INPUTS_PROFILE_MISSING_REASON },
      );
    }
    // Every materializer failure is a precondition on Capsule material, not an
    // internal fault: a raw throw here would surface as an opaque 500.
    let nonce: string;
    try {
      nonce = await materializer.nonce({
        ...authority,
        providerInstance: wiring.providerInstance,
      });
    } catch (error) {
      // A previous generation that cannot be carried forward keeps its own
      // reason: the recovery is an operator decision, not a re-plan.
      throw new OpenTofuControllerError(
        "failed_precondition",
        `run-scoped sensitive provider input material is not usable: ${errorMessage(error)}`,
        {
          reason: error instanceof RuntimeInputPreviousGenerationError
            ? RUNTIME_INPUTS_PREVIOUS_GENERATION_UNREADABLE_REASON
            : RUNTIME_INPUTS_MATERIAL_UNUSABLE_REASON,
        },
      );
    }
    return {
      descriptor: {
        contract: "takosumi.dispatch-runtime-inputs/v1",
        variableName: wiring.variableName,
        providerInstance: runtimeInputProviderInstanceForStorage(wiring),
        nonce,
        names: [...profile.names].sort(),
        profileDigest: profile.profileDigest,
      },
      rootWiring: {
        moduleLocalName: wiring.moduleLocalName,
        ...(wiring.rootAlias ? { rootAlias: wiring.rootAlias } : {}),
        nonce,
        nonceArgument: wiring.nonceArgument,
        mapArgument: wiring.mapArgument,
      },
    };
  }

  async #genericRootDispatchForRequest(
    request: CreatePlanRunRequest,
    context: RunEngineGenericRootPlanContext,
    compatibilityReport: CapsuleCompatibilityReport | undefined,
  ): Promise<GenericRootDispatchContext> {
    if (context.moduleVariableMaterialization) {
      assertPinnedModuleVariableValues(
        request.variables,
        context.moduleVariableMaterialization,
      );
    }
    const interfaceWorkspaceId = request.workspaceId;
    const interfaceCapsuleId = request.capsuleId;
    const interfaceSources =
      interfaceWorkspaceId && interfaceCapsuleId && this.#interfaceOutputSources
        ? await this.#interfaceOutputSources({
            workspaceId: interfaceWorkspaceId,
            capsuleId: interfaceCapsuleId,
          })
        : [];
    // A destroy plan consumes the existing state and does not publish new
    // Outputs. Re-emitting historical output projections can make teardown
    // impossible when a newer source no longer declares one of those outputs.
    // Keep the generated destroy root output-free; pre-destroy lifecycle hooks
    // read the last committed Output ledger row instead.
    const destroy = request.operation === "destroy";
    const workspaceOutputAllowlist = destroy
      ? {}
      : genericCapsuleWorkspaceOutputAllowlist(
          context.outputAllowlist,
          undefined,
          compatibilityReport?.rootModuleOutputs,
          interfaceSources,
        );
    const outputAllowlist = destroy ? {} : context.outputAllowlist;
    const rootProviderRequirements =
      rootProviderRequirementsForGeneratedRoot(
        request.requiredProviderRequirements ?? [],
      );
    const runtimeInputs = await this.#runtimeInputsForPlan(context, {
      destroy,
      rootProviderRequirements,
    });
    const wrapperProviderBindings = runtimeInputs?.rootWiring
      ? providerBindingsFromResolved(
          context.resolvedProviderBindings ?? [],
          runtimeInputs.rootWiring,
        )
      : context.providerBindings;
    let generatedRoot: DispatchGeneratedRoot | undefined;
    if (wrapperProviderBindings.length > 0) {
      try {
        generatedRoot = generateOpenTofuChildModuleRoot({
          rootProviderRequirements,
          inputs: normalizeVariables(request.variables),
          outputAllowlist: workspaceOutputAllowlist,
          providerBindings: wrapperProviderBindings,
        });
      } catch (error) {
        throw rootgenErrorForController(error);
      }
    }
    if (runtimeInputs?.descriptor && !generatedRoot) {
      // Without a generated root Takosumi does not own any provider block, so
      // there is structurally nowhere to declare the ephemeral variable or the
      // two provider arguments. Fail closed instead of silently dropping them.
      throw new OpenTofuControllerError(
        "failed_precondition",
        "run-scoped sensitive provider inputs require a Takosumi-generated root",
        { reason: RUNTIME_INPUTS_REQUIRE_GENERATED_ROOT_REASON },
      );
    }
    return {
      ...(generatedRoot ? { generatedRoot } : {}),
      ...(runtimeInputs?.descriptor
        ? { runtimeInputs: [runtimeInputs.descriptor] }
        : {}),
      ...(runtimeInputs?.diagnostic
        ? { diagnostics: [runtimeInputs.diagnostic] }
        : {}),
      workspaceOutputAllowlist,
      outputAllowlist,
      ...(context.sourceBuild ? { sourceBuild: context.sourceBuild } : {}),
      ...(context.privateRunFileSlots
        ? { privateRunFileSlots: context.privateRunFileSlots }
        : {}),
      ...(context.lifecycleActions
        ? { lifecycleActions: context.lifecycleActions }
        : {}),
      ...(context.moduleVariableMaterialization
        ? {
            moduleVariableMaterializationDigest:
              context.moduleVariableMaterialization.digest,
          }
        : {}),
      ...(context.interfaceMaterialization
        ? { interfaceMaterialization: context.interfaceMaterialization }
        : {}),
    };
  }

  async #defaultGenericRootDispatchForPlanRun(
    request: CreatePlanRunRequest,
    capsule: Capsule,
    compatibilityReportId: string | undefined,
    requiredProviderRequirements: readonly CapsuleProviderRequirement[],
  ): Promise<GenericRootDispatchContext> {
    const installConfig = await this.#store.getInstallConfig(
      capsule.installConfigId,
    );
    if (!installConfig) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `install_config_not_found: ${capsule.installConfigId}`,
        { reason: "install_config_not_found" },
      );
    }
    const compatibilityReport = compatibilityReportId
      ? await this.#store.getCapsuleCompatibilityReport(compatibilityReportId)
      : undefined;
    const requiredProviders = normalizeProviders(
      request.requiredProviders ??
        (compatibilityReport?.providerPackages ?? [])
          .filter((providerPackage) => providerPackage.allowed)
          .map((providerPackage) => providerPackage.source),
    );
    const profile = await this.#requireRunnerProfile(
      request.runnerProfileId ?? this.#defaultRunnerProfileId,
    );
    const lifecycleActions = lifecycleActionsForPlan(installConfig, profile);
    let privateRunFileSlots: InstallConfig["privateRunFiles"];
    try {
      privateRunFileSlots = normalizeInstallConfigPrivateRunFiles(
        installConfig.privateRunFiles,
      );
    } catch {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Capsule private Run file declaration is invalid",
        { reason: "private_run_file_declaration_invalid" },
      );
    }
    const interfaceMaterialization = request.operation === "destroy"
      ? undefined
      : await pinCapsuleInterfaceBlueprints({
          installConfigId: installConfig.id,
          blueprints: installConfig.interfaceBlueprints,
        });
    const resolved = await this.#resolveCapsuleProviderBindingsForRun(
      capsule,
      providerBindingResolutionRequirements(
        requiredProviderRequirements,
        profile,
      ),
    );
    const runtimeInputWiring = runtimeInputWiringFromResolved(resolved);
    return await this.#genericRootDispatchForRequest(
      { ...request, requiredProviders, requiredProviderRequirements },
      {
        providerBindings: providerBindingsFromResolved(resolved),
        resolvedProviderBindings: resolved,
        outputAllowlist: installConfig.outputAllowlist,
        ...runtimeInputPlanContext({
          wiring: runtimeInputWiring,
          capsule,
          installConfigId: installConfig.id,
          destroyAuthority: request.operation === "destroy"
            ? {
                currentStateVersionId: capsule.currentStateVersionId ?? null,
                currentStateGeneration: capsule.currentStateGeneration,
              }
            : undefined,
        }),
        ...(installConfig.sourceBuild
          ? { sourceBuild: installConfig.sourceBuild }
          : {}),
        ...(privateRunFileSlots ? { privateRunFileSlots } : {}),
        ...(lifecycleActions ? { lifecycleActions } : {}),
        ...(interfaceMaterialization ? { interfaceMaterialization } : {}),
      },
      compatibilityReport,
    );
  }

  async #sourceModuleFilesForGenericCapsule(
    report: CapsuleCompatibilityReport | undefined,
    sourceSnapshot: SourceSnapshot,
    modulePath: string | undefined,
    options: {
      readonly capsule: Capsule;
      readonly profile: RunnerProfile;
      readonly skipReady?: boolean;
      readonly readWithoutReport?: boolean;
    },
  ): Promise<readonly OpenTofuCapsuleSourceFile[] | undefined> {
    // Destroy has no compatibility admission, but its already-pinned applied
    // module still declares which current provider defaults are legal inputs.
    if (!report && !options.readWithoutReport) return undefined;
    if (report && report.level !== "ready") return undefined;
    if (options.skipReady) return undefined;
    if (!this.#sourcesService) return undefined;
    try {
      const policy = await this.#policyForCapsule(options.capsule, options.profile);
      return await this.#sourcesService.readCapsuleSourceFiles(
        sourceSnapshot,
        {
          ...(modulePath ? { modulePath } : {}),
          ...(policy?.providerInstallation?.requireMirror === true
            ? { requireProviderMirror: true }
            : {}),
        },
      );
    } catch {
      return undefined;
    }
  }

  /**
   * Run-scoped provider env binding resolution. Required providers must be
   * covered by ProviderBindings. A public operator-managed connection is still
   * matched by its explicit provider source; Core never widens by family.
   * Lazily constructs the shared {@link ConnectionsService} so the SAME instance
   * resolves provider env bindings for rootgen (via {@link PlanResolutionService}) and for the
   * mint path (`#resolveRunProviderBindings`).
   */
  #resolveCapsuleProviderBindingsForRun(
    capsule: Capsule,
    requiredProviders: readonly CapsuleProviderRequirement[],
    appliedDestroyProviderScope = false,
  ): Promise<readonly ResolvedCapsuleProviderBinding[]> {
    this.#connectionsService ??= new ConnectionsService({
      store: this.#store,
      appOwnership: this.#appOwnership,
      operatorProviderConnections: this.#operatorProviderConnections,
      allowOperatorScopedProviderConnections:
        this.#allowOperatorScopedProviderConnections,
    });
    return appliedDestroyProviderScope
      ? this.#connectionsService.resolveAppliedDestroyProviderBindings(capsule, requiredProviders)
      : this.#connectionsService.resolveProviderBindingsForRun(capsule, requiredProviders);
  }

  #resolveCapsuleProviderBindings(
    capsule: Capsule,
  ): Promise<readonly ResolvedCapsuleProviderBinding[]> {
    this.#connectionsService ??= new ConnectionsService({
      store: this.#store,
      appOwnership: this.#appOwnership,
      operatorProviderConnections: this.#operatorProviderConnections,
      allowOperatorScopedProviderConnections:
        this.#allowOperatorScopedProviderConnections,
    });
    return this.#connectionsService.resolveProviderBindings(capsule);
  }

  #resolveCapsuleProviderBindingsForLegacyStoredRun(
    capsule: Capsule,
    requiredProviders: readonly CapsuleProviderRequirement[],
  ): Promise<readonly ResolvedCapsuleProviderBinding[]> {
    this.#connectionsService ??= new ConnectionsService({
      store: this.#store,
      appOwnership: this.#appOwnership,
      operatorProviderConnections: this.#operatorProviderConnections,
      allowOperatorScopedProviderConnections:
        this.#allowOperatorScopedProviderConnections,
    });
    return this.#connectionsService.resolveProviderBindingsForLegacyStoredRun(
      capsule,
      requiredProviders,
    );
  }

  async #createLegacySourcelessDestroyPlan(input: {
    readonly capsule: Capsule;
    readonly runnerProfile: RunnerProfile;
    readonly context: DeployControlActorContext;
    readonly planRunId?: string;
    readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
    readonly lifecycleActions?: InstallConfig["lifecycleActions"];
  }): Promise<PlanRunResponse> {
    const { capsule, runnerProfile } = input;
    const appliedPlan = await this.#currentStatePlanRunForCapsule(capsule);
    if (!appliedPlan || !isEligibleLegacySourcelessPlan(appliedPlan)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `capsule ${capsule.id} has no Git Source and is not an eligible pre-v1 source-less Capsule`,
        { reason: "legacy_sourceless_destroy_ineligible" },
      );
    }
    // Keep the legacy eligibility guard for a genuinely source-less PlanRun
    // with no provider identity at all. A historical builtin-only inventory is
    // explicit runtime-capability evidence, though, and must remain eligible
    // for provider-free teardown (for example a terraform_data-only state).
    const historicalProviders = normalizeProviders(
      appliedPlan.requiredProviders,
    );
    if (historicalProviders.length === 0) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `capsule ${capsule.id} legacy source-less plan has no provider identity`,
        { reason: "legacy_sourceless_destroy_ineligible" },
      );
    }
    const inventory = normalizeDestroyProviderInventory(
      historicalProviders,
      appliedPlan.requiredProviderRequirements,
    );
    const requiredProviders = inventory.requiredProviders;
    const requiredProviderRequirements = requiredProviderRequirementsForNewPlan(
      requiredProviders,
      inventory.exactRequirements,
      runnerProfile.requireProviderBindings === true,
    );
    const bindingRequirements = providerBindingResolutionRequirements(
      requiredProviderRequirements,
      runnerProfile,
    );
    const resolvedBindings =
      appliedPlan.requiredProviderRequirements === undefined
        ? await this.#resolveCapsuleProviderBindingsForLegacyStoredRun(
            capsule,
            bindingRequirements,
          )
        : await this.#resolveCapsuleProviderBindingsForRun(
            capsule,
            bindingRequirements,
          );
    const rootBindings = legacyDefaultProviderBindingsForSourcelessDestroy(
      resolvedBindings,
      requiredProviderRequirements,
    );
    const generatedRoot = generateOpenTofuChildModuleRoot({
      rootProviderRequirements: rootProviderRequirementsForGeneratedRoot(
        requiredProviderRequirements,
      ),
      inputs: {},
      outputAllowlist: {},
      providerBindings: providerBindingsFromResolved(rootBindings),
    });
    const childVersions =
      generatedRoot.files["versions.tf"] ?? "terraform {}\n";
    const sourceDigest = await stableJsonDigest({
      kind: "legacy_generated_root_destroy_recovery",
      capsuleId: capsule.id,
      appliedPlanRunId: appliedPlan.id,
      sourceSnapshotId: appliedPlan.sourceSnapshotId,
      requiredProviders,
      requiredProviderRequirements,
    });
    return await this.#createPlanRun(
      {
        workspaceId: capsule.workspaceId,
        capsuleId: capsule.id,
        source: {
          kind: "operator_module",
          digest: sourceDigest,
        },
        operation: "destroy",
        requiredProviderRequirements,
        requiredProviders,
        runnerProfileId: runnerProfile.id,
      },
      input.context,
      {
        capsuleContext: {
          workspaceId: capsule.workspaceId,
          capsuleId: capsule.id,
          environment: capsule.environment,
        },
        ...(input.expectedWorkspaceManagementAuthority
          ? {
              expectedWorkspaceManagementAuthority:
                input.expectedWorkspaceManagementAuthority,
            }
          : {}),
        ...(input.planRunId === undefined ? {} : { planRunId: input.planRunId }),
        baseStateGeneration: capsule.currentStateGeneration,
        legacySourcelessDestroyRecovery: true,
        genericRootDispatch: {
          generatedRoot,
          operatorModule: {
            files: [
              {
                path: "versions.tf",
                text: [
                  "# Delete-only bridge for state created by a retired pre-v1 source-less flow.",
                  childVersions,
                ].join("\n"),
              },
            ],
          },
          workspaceOutputAllowlist: {},
          outputAllowlist: {},
          ...(input.lifecycleActions
            ? { lifecycleActions: input.lifecycleActions }
            : {}),
        },
        ...(input.lifecycleActions
          ? { lifecycleActions: input.lifecycleActions }
          : {}),
      },
    );
  }

  async #currentStateVersionForCapsule(
    capsule: Capsule,
  ): Promise<StateVersion | undefined> {
    if (
      !Number.isSafeInteger(capsule.currentStateGeneration) ||
      capsule.currentStateGeneration <= 0 ||
      typeof capsule.currentStateVersionId !== "string" ||
      capsule.currentStateVersionId.trim() === ""
    ) {
      return undefined;
    }
    const current = await this.#store.getStateVersion(
      capsule.currentStateVersionId,
    );
    return current && stateVersionMatchesCapsuleCurrent(capsule, current)
      ? current
      : undefined;
  }

  async #currentStatePlanRunForCapsule(capsule: Capsule): Promise<PlanRun | undefined> {
    return (await this.#currentStatePlanProvenance(capsule))?.plan;
  }

  async #currentStatePlanProvenance(capsule: Capsule) {
    const current = await this.#currentStateVersionForCapsule(capsule);
    if (!current) return;
    return this.#validatedPlanRunForStateVersion(capsule, current, new Set());
  }

  async #validatedPlanRunForStateVersion(
    capsule: Capsule,
    stateVersion: StateVersion,
    seenStateVersionIds: Set<string>,
  ): Promise<{ readonly plan: PlanRun; readonly producer: StateVersion } | undefined> {
    if (
      seenStateVersionIds.has(stateVersion.id) ||
      seenStateVersionIds.size >= 64 ||
      !stateVersionMatchesCapsuleScope(capsule, stateVersion)
    ) {
      return undefined;
    }
    seenStateVersionIds.add(stateVersion.id);

    const applyRun = await this.#store.getApplyRun(stateVersion.createdByRunId);
    if (applyRun) {
      if (!applyRunMatchesStateVersion(capsule, stateVersion, applyRun)) {
        return undefined;
      }
      const planRun = await this.#store.getPlanRun(applyRun.planRunId);
      return planRun &&
        planRunMatchesAppliedState(capsule, stateVersion, applyRun, planRun)
        ? { plan: planRun, producer: stateVersion }
        : undefined;
    }

    const recoveredPlan = await recoveryPlanForStateVersion(this.#store, capsule, stateVersion);
    if (recoveredPlan) return { plan: recoveredPlan, producer: stateVersion };

    const restoreRun = await this.#store.getBackupRun(
      stateVersion.createdByRunId,
    );
    if (!restoreRunMatchesStateVersion(capsule, stateVersion, restoreRun)) {
      return undefined;
    }
    const restoredState = await this.#store.getStateVersion(
      restoreRun.restoredFromStateVersionId!,
    );
    if (
      !restoredState ||
      !stateVersionMatchesCapsuleScope(capsule, restoredState) ||
      restoredState.generation >= stateVersion.generation
    ) {
      return undefined;
    }
    return await this.#validatedPlanRunForStateVersion(
      capsule,
      restoredState,
      seenStateVersionIds,
    );
  }

  async #sourceSnapshotIdForStateVersion(
    snapshot: StateVersion,
    seenStateVersionIds: Set<string>,
  ): Promise<string | undefined> {
    return (await this.#planRunForStateVersion(snapshot, seenStateVersionIds))
      ?.sourceSnapshotId;
  }

  async #planRunForStateVersion(
    snapshot: StateVersion,
    seenStateVersionIds: Set<string>,
  ): Promise<PlanRun | undefined> {
    if (seenStateVersionIds.has(snapshot.id)) return undefined;
    seenStateVersionIds.add(snapshot.id);

    const applyRun = await this.#store.getApplyRun(snapshot.createdByRunId);
    if (applyRun) {
      return await this.#store.getPlanRun(applyRun.planRunId);
    }

    const capsule = await this.#store.getCapsule(snapshot.capsuleId);
    if (capsule) {
      const recoveredPlan = await recoveryPlanForStateVersion(this.#store, capsule, snapshot);
      if (recoveredPlan) return recoveredPlan;
    }

    const restoreRun = await this.#store.getBackupRun(snapshot.createdByRunId);
    if (
      restoreRun?.type !== "restore" ||
      !restoreRun.restoredFromStateVersionId
    ) {
      return undefined;
    }
    const restoredSource = (
      await this.#store.listStateVersions(
        snapshot.capsuleId,
        snapshot.environment,
      )
    ).find(
      (candidate) => candidate.id === restoreRun.restoredFromStateVersionId,
    );
    return restoredSource
      ? await this.#planRunForStateVersion(restoredSource, seenStateVersionIds)
      : undefined;
  }

  async createApplyRun(
    request: CreateApplyRunRequest,
    context: DeployControlActorContext = {},
    internal: ApplyRunInternalContext = {},
  ): Promise<ApplyRunResponse> {
    requireNonEmptyString(request.planRunId, "planRunId");
    const planRun = await this.#requirePlanRun(request.planRunId);
    await this.#assertPlanHasNoRetiredDependencies(planRun);
    // A §19 drift_check is a read-only signal: it can NEVER be applied (Phase 8).
    // Rejected up front, independent of status, so a succeeded drift check cannot
    // be promoted into a write run.
    if (planRun.driftCheck === true) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan run ${planRun.id} is a drift_check and cannot be applied`,
      );
    }
    if (planRun.status !== "succeeded") {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan run ${planRun.id} is ${planRun.status}; apply requires a succeeded plan`,
      );
    }
    if (planRun.policy.status !== "passed") {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan run ${planRun.id} did not pass policy`,
      );
    }
    if (!planRun.planArtifact) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan run ${planRun.id} has no immutable plan artifact`,
      );
    }
    const exactApplyRunId = internal.applyRunId;
    if (exactApplyRunId !== undefined) {
      requireNonEmptyString(exactApplyRunId, "applyRunId");
      const exact = await this.#store.getApplyRun(exactApplyRunId);
      if (planRun.appliedApplyRunId) {
        if (planRun.appliedApplyRunId !== exactApplyRunId) {
          throw new OpenTofuControllerError(
            "failed_precondition",
            `plan run ${planRun.id} was already applied by a different ApplyRun ${planRun.appliedApplyRunId}; exact recovery requires ${exactApplyRunId}`,
          );
        }
        if (!exact) {
          throw new OpenTofuControllerError(
            "failed_precondition",
            `plan run ${planRun.id} points to missing exact ApplyRun ${exactApplyRunId}`,
          );
        }
      }
      if (exact) {
        await checkApplyExpected(request.expected, planRun);
        const exactProfile = await this.#requireRunnerProfile(
          planRun.runnerProfileId,
        );
        await assertApplyRunCreationAuthority(
          exact,
          planRun,
          exactProfile,
          request.expected,
        );
        await internal.onPrepared?.(exact);
        await this.#repairQueuedApplyRunDispatch(
          exact,
          planRun,
          exactProfile,
          request.expected,
        );
        const response = await this.getApplyRun(exactApplyRunId);
        assertExactApplyRunResponse(response, exactApplyRunId);
        return response;
      }
    }
    // SECURITY (apply-once / idempotency): a `create` plan never carries an
    // capsuleId, so without this guard each apply allocates a brand-new
    // Capsule + StateVersion (and real cloud resources). Replays of a
    // successfully-applied PlanRun are idempotent: return the existing apply
    // response instead of creating a visible failed run. (update/destroy were
    // already replay-protected by the capsule currentStateVersionId guard.)
    //
    // This is an OPTIMISTIC pre-check before the per-(Capsule,environment)
    // lease serializes the apply. Two concurrent createApplyRun calls can both
    // pass it and each insert an ApplyRun row + enqueue — wasteful, but NOT a
    // double-apply: the authoritative apply-once re-check runs INSIDE the
    // serialized section against the persisted PlanRun (see
    // `appliedApplyRunId` re-read in the commit path), so the second worker's
    // dispatch is folded into an idempotent replay before it commits any state
    // generation. The pre-check stays as a cheap early-out for the common
    // (non-concurrent) case.
    if (planRun.appliedApplyRunId) {
      await checkApplyExpected(request.expected, planRun);
      return await this.getApplyRun(planRun.appliedApplyRunId);
    }
    // Approval gate (spec §10.6 always-two-stage destroy / §25 action policy /
    // invariant 22). A destroy plan is "always two-stage", and an action-policy
    // delete/replace plan records `requiresApproval`: both must carry a RECORDED
    // approval (POST /runs/:id/approve, which sets planRun.approval) before they
    // can apply. The gate is enforced against exactly the set
    // `RunQueryService.planAwaitsApproval` reports — otherwise the §19 Run
    // projection would show `waiting_approval` (and the auto-apply hook would
    // refuse) while this route accepted the apply, making the review of the most
    // destructive changes display-only.
    if (
      !planRun.approval &&
      (planRun.operation === "destroy" || planRun.requiresApproval === true)
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan run ${planRun.id} is awaiting approval; approve it (POST /runs/${planRun.id}/approve) before apply`,
      );
    }
    // This is a genuinely new Apply admission. Capture the active Workspace
    // fence before any asynchronous guard/preflight or lifecycle checkpoint;
    // beginApplyRun rechecks this exact authority atomically before inserting
    // the ApplyRun row.
    const expectedWorkspaceManagementAuthority =
      await this.#captureWorkspaceManagementAuthority(
        planRun.workspaceId,
        internal.expectedWorkspaceManagementAuthority,
      );
    await checkApplyExpected(request.expected, planRun);
    const plannedCapsule = planRun.capsuleId
      ? await this.#requireCurrentPlannedCapsule(planRun)
      : undefined;
    if (internal.requireAutoUpdate && plannedCapsule?.autoUpdate !== true) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "automatic Apply requires auto-update to remain enabled",
        { reason: "auto_update_disabled" },
      );
    }
    if (plannedCapsule) {
      assertCapsuleAcceptsOperation(plannedCapsule, planRun.operation);
    }
    const scheduledUninstall = plannedCapsule
      ? await this.#scheduledUninstallPlanIdentity(planRun, plannedCapsule)
      : undefined;
    if (scheduledUninstall && plannedCapsule) {
      await this.#requireScheduledUninstallAuthorization(plannedCapsule);
    }
    assertStateGenerationMatches(planRun, plannedCapsule);
    // Plans saved before repository re-adoption was pinned also need this
    // check. An explicit Apply can only use the source of the saved settings.
    if (plannedCapsule && planRun.operation === "update" && planRun.origin?.kind !== "rollback") {
      const config = await this.#store.getInstallConfig(plannedCapsule.installConfigId);
      const pending = config && await this.readPendingRepositoryReAdoptionReceipt(plannedCapsule, config);
      if (pending && (internal.requireAutoUpdate ||
        pending.sourceSnapshotId !== planRun.sourceSnapshotId ||
        pending.previousExecutionAuthorityEpoch + 1 !== planRun.capsuleExecutionAuthorityEpoch)) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "Review the saved repository settings against their exact SourceSnapshot before applying.",
          { reason: "re_adoption_target_changed" },
        );
      }
    }
    // Preserve the authority validated against this Plan through all later
    // asynchronous preparation. Recapturing the Capsule at insertion would
    // authorize a stale Plan against its replacement or newer state.
    const expectedCapsule = plannedCapsule
      ? {
        ...capsuleApplyRunAdmissionFence(
          plannedCapsule,
          planRun.capsuleExecutionAuthorityEpoch ?? 1,
          scheduledUninstall,
        ),
        ...(internal.requireAutoUpdate
          ? { requireAutoUpdate: true as const, requireReservedAutoApply: true as const }
          : {}),
      }
      : undefined;
    // Source snapshot revalidation (spec invariant 10): an env-driven plan is
    // pinned to a SourceSnapshot; the apply must run against the SAME snapshot
    // the plan was reviewed against. Re-read the persisted plan and confirm its
    // sourceSnapshotId is unchanged + still resolvable, mirroring the
    // digest/generation guards. Runs without a recorded snapshot are unaffected.
    await this.#verification.revalidateSourceSnapshot(planRun);
    const planInputs = await this.#requirePreparedPlanRunInputs(planRun);
    await this.#revalidateModuleVariableMaterialization(
      planRun,
      planInputs,
      "apply_check",
    );
    const profile = await this.#requireRunnerProfile(planRun.runnerProfileId);
    const now = this.#now();
    const approval = redactRunApproval(request.approval);
    const applyCapsuleId = planRun.capsuleId;
    const applyRun: ApplyRun = {
      id: exactApplyRunId ?? this.#newId("apply"),
      planRunId: planRun.id,
      createdBy: context.actor ?? planRun.approval?.approvedBy ?? planRun.createdBy,
      workspaceId: planRun.workspaceId,
      ...(applyCapsuleId ? { capsuleId: applyCapsuleId } : {}),
      operation: planRun.operation,
      runnerProfileId: profile.id,
      status: "queued",
      ...(approval ? { approval } : {}),
      expected: request.expected,
      stateBackend: profile.stateBackend,
      stateLock: stateLockEvidence(profile.stateBackend, now, now, "pending"),
      auditEvents: [
        auditEvent(
          "apply",
          "apply.queued",
          now,
          {
            planRunId: planRun.id,
            runnerProfileId: profile.id,
          },
          context.actor,
        ),
      ],
      createdAt: now,
      updatedAt: now,
    };
    await internal.onPrepared?.(applyRun);
    let begun: BeginApplyRunResult;
    try {
      begun = await this.#store.beginApplyRun(
        applyRun,
        expectedWorkspaceManagementAuthority,
        expectedCapsule,
      );
    } catch (error) {
      if (error instanceof WorkspaceManagementAdmissionConflictError) {
        throw workspaceManagementAdmissionConflictError();
      }
      if (error instanceof CapsuleApplyRunAdmissionConflictError) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `capsule ${planRun.capsuleId} changed during Apply preparation for PlanRun ${planRun.id}`,
          { reason: "capsule_execution_authority_changed" },
        );
      }
      throw error;
    }
    if (begun.status === "conflict") {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `ApplyRun id ${applyRun.id} is already bound to a different Run kind`,
      );
    }
    await assertApplyRunCreationAuthority(
      begun.run,
      planRun,
      profile,
      request.expected,
    );
    if (begun.status === "existing") {
      await this.#repairQueuedApplyRunDispatch(
        begun.run,
        planRun,
        profile,
        request.expected,
      );
      const response = await this.getApplyRun(applyRun.id);
      assertExactApplyRunResponse(response, applyRun.id);
      return response;
    }
    await this.#notifyApplyQueued(applyRun);
    if (!this.#hasRunnerForProfile(profile)) return { applyRun };
    // Hand off to the dispatch seam. The default inline dispatcher runs the
    // apply consumer synchronously and returns the terminal ApplyRunResponse;
    // the Workers producer enqueues and returns the queued ApplyRun immediately.
    await this.#enqueueRun({
      action: "apply",
      runId: applyRun.id,
      workspaceId: applyRun.workspaceId,
    });
    const dispatched = await this.getApplyRun(applyRun.id);
    return dispatched;
  }

  async #repairQueuedApplyRunDispatch(
    adopted: ApplyRun,
    planRun: PlanRun,
    profile: RunnerProfile,
    expected: ApplyExpectedGuard,
  ): Promise<void> {
    const current = await this.#store.getApplyRun(adopted.id);
    if (!current || current.status !== "queued") return;
    await assertApplyRunCreationAuthority(
      current,
      planRun,
      profile,
      expected,
    );
    // Exact idempotent reads remain available during draining and after resume
    // when the queued row's original authority is stale. This early-out avoids
    // known-stopped repair work; it cannot atomically fence the later observer
    // write or external queue delivery. transitionRun prevents a late delivery
    // from executing. The observer's durable admission must join the Workspace
    // fence before complete management quiescence is exposed.
    if (
      !(await this.#queuedRunHasCurrentManagementAuthority({
        id: current.id,
        workspaceId: current.workspaceId,
        kind: "apply",
      }))
    ) return;
    await this.#notifyApplyQueued(current);
    if (!this.#hasRunnerForProfile(profile)) return;
    // Insert acknowledgement or process loss can leave the exact row queued
    // before its first enqueue. Redelivering a queued message is safe: the
    // queue consumer's queued -> running lease CAS admits at most one provider
    // execution, while a running or terminal row never reaches this branch.
    await this.#enqueueRun({
      action: "apply",
      runId: current.id,
      workspaceId: current.workspaceId,
    });
  }

  /**
   * Queue-consumer entry point. Routes a dispatched run to the plan or apply
   * consumer. Both the default inline dispatcher and the Workers `queue()`
   * consumer call this. Errors propagate so the queue can retry (the apply/plan
   * consumers themselves convert runner failures into recorded `failed` runs and
   * only rethrow infrastructure/transport errors).
   */
  async dispatchQueuedRun(
    dispatch: OpenTofuRunDispatch,
    control: RunDispatchControl = {},
  ): Promise<void> {
    if (control.committedApplyReceipt !== undefined || control.committedApplyReceiptProbe !== undefined) {
      if (dispatch.action !== "apply") throw new Error("committed Apply receipt cannot authorize another action");
      const run = await this.#store.getApplyRun(dispatch.runId);
      if (!run || run.workspaceId !== dispatch.workspaceId) throw new Error("committed Apply receipt dispatch scope mismatch");
    }
    if (dispatch.action === "plan") {
      await this.runQueuedPlan(dispatch.runId, control);
      return;
    }
    if (dispatch.action === "source_sync") {
      await this.runQueuedSourceSync(dispatch.runId);
      return;
    }
    if (dispatch.action === "restore") {
      await this.runQueuedRestore(dispatch.runId);
      return;
    }
    await this.runQueuedApply(dispatch.runId, control);
  }

  async runQueuedRestore(runId: string): Promise<Run | undefined> {
    const run = await this.#store.getBackupRun(runId);
    if (!run || run.type !== "restore") return undefined;
    if (!this.#shouldProcessRun(run.status, run.heartbeatAt)) return run;
    let leaseTarget: {
      readonly capsuleId: string;
      readonly environment: string;
    };
    try {
      leaseTarget = await this.#restoreLeaseTarget(run);
    } catch (error) {
      await this.#failUnclaimedRestoreRun(run, runErrorCode(error, "restore_failed"));
      throw error;
    }
    const runWork = (handle?: LeaseHandle) =>
      this.#runSerialized(
        `restore:${leaseTarget.capsuleId}:${leaseTarget.environment}`,
        () => this.#executeRestore(run, handle),
      );
    if (this.#capsuleCoordination) {
      return await withCapsuleLease(
        this.#capsuleCoordination,
        {
          capsuleId: leaseTarget.capsuleId,
          environment: leaseTarget.environment,
          holderId: run.id,
        },
        runWork,
      );
    }
    return await runWork();
  }

  async #restoreLeaseTarget(run: Run): Promise<{
    readonly capsuleId: string;
    readonly environment: string;
  }> {
    if (!run.backupId || run.restoreStateGeneration === undefined) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "restore run is missing backupId or restoreStateGeneration",
      );
    }
    const backup = await this.#store.getBackupRecord(run.backupId);
    if (!backup || backup.workspaceId !== run.workspaceId) {
      throw new OpenTofuControllerError(
        "not_found",
        `backup ${run.backupId} not found`,
      );
    }
    if (run.planDigest && backup.digest !== run.planDigest) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "backup digest changed before restore dispatch",
      );
    }
    const capsuleId = run.capsuleId ?? backup.capsuleId;
    if (!capsuleId) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "restore run has no target Capsule",
      );
    }
    const capsule = await this.#store.getCapsule(capsuleId);
    if (!capsule || capsule.workspaceId !== run.workspaceId) {
      throw new OpenTofuControllerError(
        "not_found",
        `Capsule ${capsuleId} not found`,
      );
    }
    const environment =
      run.environment ?? backup.environment ?? capsule.environment;
    return { capsuleId: capsule.id, environment };
  }

  async #executeRestore(run: Run, lease?: LeaseHandle): Promise<Run> {
    const current = await this.#store.getBackupRun(run.id);
    if (!current || current.type !== "restore") return run;
    if (!this.#shouldProcessRun(current.status, current.heartbeatAt)) {
      return current;
    }
    const startedAtMs = this.#now();
    const startedAt = new Date(startedAtMs).toISOString();
    const running: Run = {
      ...current,
      status: "running",
      startedAt: current.startedAt ?? startedAt,
      heartbeatAt: startedAtMs,
    };
    const claim = await this.#claimRestoreRunning(
      current.status,
      running,
      startedAtMs,
      current.heartbeatAt ?? null,
    );
    if (!claim.won) return claim.run;
    await this.#notifyRestore({ phase: "started", run: claim.run });
    try {
      return await this.#withRunRenewal(
        "restore",
        claim.run,
        claim.leaseToken,
        lease,
        (signal) =>
          this.#completeRestoreRun(claim.run, claim.leaseToken, signal),
      );
    } catch (error) {
      await this.#failRestoreRun(claim.run, claim.leaseToken, error);
      throw error;
    }
  }

  async #assertRecoveryRestoreSource(capsule: Capsule, state: StateVersion): Promise<void> {
    const recoveryStateId = await stateVersionIdForRecoveryRun(state.createdByRunId);
    const recoveryRun = await this.#store.getStateRecoveryRun(state.createdByRunId);
    // The canonical recovery id also identifies a deleted creator. Do not
    // silently reclassify an orphaned recovery as a legacy Apply state.
    if (!recoveryRun && state.id !== recoveryStateId) return;
    if (state.id !== recoveryStateId ||
      !await recoveryPlanForStateVersion(this.#store, capsule, state)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "restore source recovery lineage is missing or changed",
      );
    }
  }

  async #completeRestoreRun(
    run: Run,
    leaseToken: string,
    signal: AbortSignal,
  ): Promise<Run> {
    signal.throwIfAborted();
    if (!run.backupId || run.restoreStateGeneration === undefined) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "restore run is missing backupId or restoreStateGeneration",
      );
    }
    const backup = await this.#store.getBackupRecord(run.backupId);
    if (!backup || backup.workspaceId !== run.workspaceId) {
      throw new OpenTofuControllerError(
        "not_found",
        `backup ${run.backupId} not found`,
      );
    }
    if (run.planDigest && backup.digest !== run.planDigest) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "backup digest changed before restore dispatch",
      );
    }
    const capsuleId = run.capsuleId ?? backup.capsuleId;
    if (!capsuleId) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "restore run has no target Capsule",
      );
    }
    const capsule = await this.#store.getCapsule(capsuleId);
    if (!capsule || capsule.workspaceId !== run.workspaceId) {
      throw new OpenTofuControllerError(
        "not_found",
        `Capsule ${capsuleId} not found`,
      );
    }
    // A restore approved before the Capsule was uninstalled must not rewrite
    // its state during the grace period; this runs before restore dispatch.
    assertCapsuleAcceptsOperation(capsule, "restore");
    const environment =
      run.environment ?? backup.environment ?? capsule.environment;
    // Restore provenance is an exact StateVersion identity, never a
    // generation-only lookup.  Generation numbers are scoped cursors and a
    // stale/replayed run must not be allowed to select another row that merely
    // happens to have the same generation.
    if (
      typeof run.restoredFromStateVersionId !== "string" ||
      run.restoredFromStateVersionId.trim() === ""
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "restore run is missing its exact source StateVersion identity",
      );
    }
    const source = await this.#store.getStateVersion(
      run.restoredFromStateVersionId,
    );
    if (
      !source ||
      source.id !== run.restoredFromStateVersionId ||
      source.workspaceId !== capsule.workspaceId ||
      source.capsuleId !== capsule.id ||
      source.environment !== environment ||
      source.generation !== run.restoreStateGeneration ||
      typeof source.stateRef !== "string" ||
      source.stateRef.trim() === "" ||
      typeof source.digest !== "string" ||
      source.digest.trim() === "" ||
      typeof source.createdByRunId !== "string" ||
      source.createdByRunId.trim() === ""
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `exact restore source StateVersion ${run.restoredFromStateVersionId} is missing or changed before dispatch`,
      );
    }
    await this.#assertRecoveryRestoreSource(capsule, source);
    const sourceState = restoreSourceStateFromStateVersion(source);
    // Bind the read-only authority to the selected StateVersion id, rather
    // than closing over its first read. Restore adapters must re-read this
    // exact row immediately before writing a target artifact so a source
    // update, deletion, or store outage fails closed.
    const sourceAuthority = {
      readExact: async () => {
        const exact = await this.#store.getStateVersion(source.id);
        if (exact) await this.#assertRecoveryRestoreSource(capsule, exact);
        return exact ? restoreSourceStateFromStateVersion(exact) : undefined;
      },
    };
    const sourceInterfaceMaterializationIntent =
      await this.#interfaceMaterializationIntentForState(source);
    if (!sourceInterfaceMaterializationIntent && capsule.currentStateVersionId) {
      const currentState = await this.#store.getStateVersion(
        capsule.currentStateVersionId,
      );
      const currentIntent = currentState
        ? await this.#interfaceMaterializationIntentForState(currentState)
        : undefined;
      if (currentIntent) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "restore_interface_snapshot_missing: the selected StateVersion has no exact durable Interface declaration; run a fresh Apply before restoring it",
        );
      }
    }
    const sourceOutput = sourceInterfaceMaterializationIntent
      ? await this.#store.getOutput(
          sourceInterfaceMaterializationIntent.outputId,
        )
      : latestOutputAtGeneration(
          await this.#store.listOutputs(capsule.id),
          source.generation,
        );
    if (sourceInterfaceMaterializationIntent) {
      if (!sourceOutput) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "restore_interface_output_missing: the selected Interface declaration has no exact Output snapshot; run a fresh Apply",
        );
      }
      if (
        sourceOutput.id !== sourceInterfaceMaterializationIntent.outputId ||
        sourceOutput.workspaceId !== sourceInterfaceMaterializationIntent.workspaceId ||
        sourceOutput.capsuleId !== sourceInterfaceMaterializationIntent.capsuleId ||
        sourceOutput.stateGeneration !==
          sourceInterfaceMaterializationIntent.stateGeneration ||
        sourceOutput.stateGeneration !== source.generation
      ) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "restore_interface_output_mismatch: the exact Output snapshot does not match its durable Interface declaration",
        );
      }
    }
    const restoreServiceData = run.restoreServiceData === true;
    const restoreProfile = await this.#requireRunnerProfile(
      this.#defaultRunnerProfileId,
    );
    const restoreRunner = this.#runnerExecutors.get(restoreProfile.executorId);
    // Restore is a destructive state transition. A composed runner that does
    // not implement the exact capability must fail before allocating or
    // committing a target StateVersion; an absent method is never a successful
    // no-op and must not be replaced with a synthetic source digest.
    if (!restoreRunner || typeof restoreRunner.restore !== "function") {
      throw new OpenTofuControllerError(
        "not_implemented",
        "restore requires a restore-capable runner",
      );
    }
    if (restoreServiceData && typeof restoreRunner.restoreServiceData !== "function") {
      throw new OpenTofuControllerError(
        "not_implemented",
        "service-data restore requires a service-data restore-capable runner",
      );
    }
    const latest = await this.#store.getLatestStateVersion(
      capsule.id,
      environment,
    );
    const nextGeneration =
      Math.max(capsule.currentStateGeneration, latest?.generation ?? 0) + 1;
    const nowMs = this.#now();
    const now = new Date(nowMs).toISOString();
    const allocator = this.#artifactReferenceAllocator;
    if (!allocator) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "restore requires an artifact-reference allocator",
      );
    }
    const stateRef = await allocator.allocate({
      kind: "state",
      workspaceId: capsule.workspaceId,
      subject: { kind: "capsule", id: capsule.id },
      environment,
      generation: nextGeneration,
      storageRoot: await this.#store.getCapsuleStorageRoot(capsule.id),
    });
    if (!stateRef.trim()) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "artifact-reference allocator returned an empty stateRef for restore",
      );
    }
    const stateScope = {
      workspaceId: capsule.workspaceId,
      subject: { kind: "capsule" as const, id: capsule.id },
      environment,
      generation: nextGeneration,
      stateRef,
    };
    if (restoreServiceData && !backup.serviceData) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "backup service-data artifact disappeared before restore dispatch",
      );
    }
    const restoreResult = await restoreRunner.restore(
      {
        runId: run.id,
        stateScope,
        sourceState,
      },
      { signal, sourceAuthority, runLease: { runId: run.id, leaseToken } },
    );
    signal.throwIfAborted();
    assertRestoreRunnerResult(
      restoreResult,
      run.id,
      stateRef,
      nextGeneration,
    );
    const restoredServiceData = restoreServiceData
      ? await restoreRunner.restoreServiceData!(
          {
            runId: run.id,
            stateScope,
            sourceState,
            serviceData: backup.serviceData!,
          },
          { signal, sourceAuthority, runLease: { runId: run.id, leaseToken } },
        )
      : undefined;
    signal.throwIfAborted();
    if (restoreServiceData && restoredServiceData?.status !== "restored") {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "runner did not confirm service-data restore",
      );
    }
    const restoredState: StateVersion = {
      id: this.#newId("state"),
      workspaceId: capsule.workspaceId,
      capsuleId: capsule.id,
      environment,
      generation: nextGeneration,
      // The DB row points at the immutable operation artifact attested by the
      // runner. `stateRef` above is only the host-allocated logical target
      // coordinate and is intentionally not used as the physical artifact ref.
      stateRef: restoreResult.state.stateRef,
      digest: restoreResult.state.digest,
      createdByRunId: run.id,
      createdAt: now,
    };
    const restoredOutput: Output | undefined = sourceOutput
      ? {
          ...sourceOutput,
          id: this.#newId("out"),
          stateGeneration: nextGeneration,
          createdAt: now,
        }
      : undefined;
    const previousOutput = capsule.currentOutputId
      ? await this.#store.getOutput(capsule.currentOutputId)
      : undefined;
    const completed: Run = {
      ...run,
      status: "succeeded",
      heartbeatAt: nowMs,
      restoredStateVersionId: restoredState.id,
      ...(restoredServiceData ? { restoredServiceData } : {}),
      finishedAt: now,
    };
    signal.throwIfAborted();
    const committed = await this.#store.commitRestoredState({
      stateVersion: restoredState,
      ...(restoredOutput ? { output: restoredOutput } : {}),
      capsulePatch: {
        id: capsule.id,
        patch: {
          currentStateVersionId: restoredState.id,
          currentStateGeneration: nextGeneration,
          currentOutputId: restoredOutput?.id,
          status: "stale",
          updatedAt: now,
        },
        guard: {
          currentStateVersionId: capsule.currentStateVersionId,
          currentStateGeneration: capsule.currentStateGeneration,
          status: capsule.status,
        },
      },
      restoreRunTerminal: completed,
      restoreRunLeaseToken: leaseToken,
      ...(sourceInterfaceMaterializationIntent && restoredOutput
        ? {
            interfaceMaterializationReplacement: {
              sourceIntentId: sourceInterfaceMaterializationIntent.id,
              intent: createRestoredCapsuleInterfaceMaterializationIntent({
                restoreRunId: run.id,
                sourceIntent: sourceInterfaceMaterializationIntent,
                stateVersionId: restoredState.id,
                outputId: restoredOutput.id,
                stateGeneration: nextGeneration,
                createdAt: now,
              }),
            },
          }
        : {}),
    });
    if (committed.restoreRunLeaseLost) {
      return (await this.#store.getBackupRun(run.id)) ?? run;
    }
    if (!committed.capsule) {
      throw new OpenTofuControllerError(
        "not_found",
        `Capsule ${capsule.id} disappeared before Restore commit`,
      );
    }
    await this.#convergeSourceLaneAfterCommit(committed.capsule);
    await this.#notifyRestore({ phase: "succeeded", run: completed });
    await this.#recordActivity({
      workspaceId: run.workspaceId,
      action: "restore.succeeded",
      targetType: "run",
      targetId: run.id,
      runId: run.id,
      metadata: {
        backupId: backup.id,
        capsuleId: capsule.id,
        environment,
        restoredStateVersionId: restoredState.id,
        restoredFromStateVersionId: source.id,
        restoredFromGeneration: source.generation,
        currentStateGeneration: nextGeneration,
        // Restore copies selected state and optional service data only. The
        // control export is never replayed, including legacy dependency/share
        // sections retained in older backup artifacts.
        warningReason: "retired_backup_sections_ignored",
        warning: "Control export is not replayed; legacy Dependency/OutputShare sections are ignored",
        ...(restoredServiceData
          ? {
              restoredServiceDataRef: restoredServiceData.ref,
              restoredServiceDataDigest: restoredServiceData.digest,
              restoredServiceDataCount: restoredServiceData.restoredCount ?? 0,
            }
          : {}),
      },
    });
    return completed;
  }

  async #interfaceMaterializationIntentForState(
    state: StateVersion,
  ): Promise<CapsuleInterfaceMaterializationIntent | undefined> {
    const candidateIds = [
      capsuleInterfaceMaterializationIntentId(state.createdByRunId),
      restoredCapsuleInterfaceMaterializationIntentId(state.createdByRunId),
    ];
    for (const id of candidateIds) {
      const intent =
        await this.#store.getCapsuleInterfaceMaterializationIntent(id);
      if (!intent) continue;
      if (
        intent.workspaceId !== state.workspaceId ||
        intent.capsuleId !== state.capsuleId ||
        intent.stateVersionId !== state.id ||
        intent.stateGeneration !== state.generation
      ) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "restore_interface_snapshot_mismatch: the durable Interface declaration does not match its StateVersion",
        );
      }
      return intent;
    }
    return undefined;
  }

  /**
   * Source-sync consumer (Core Specification §6). Idempotency guard, transition
   * to `running`, mint source-phase credentials NOW (git-only; never provider),
   * dispatch to the runner, and on success record the SourceSnapshot + update the
   * Source's `lastSeenCommit`. Never logs credential material. Delegates to
   * {@link SourceLifecycleService}; kept on the controller surface so the queue
   * consumer and the inline dispatcher keep calling it unchanged.
   */
  async runQueuedSourceSync(runId: string): Promise<SourceSyncRun | undefined> {
    return await this.#sourceLifecycle.runQueuedSourceSync(runId);
  }

  /**
   * Dead-letter backstop. Fails only an unchanged, non-running, unsettled Run
   * still admitted by its original Workspace authority. It owns no execution
   * lease and cannot terminate a running consumer or settle management drain.
   * Used by the DLQ consumer for runs whose consumer crashed before it could
   * record failure.
   * A terminal destroy may still replay its durable runner-usage intent;
   * this repairs accounting without another Run transition or notification.
   * Returns true when it transitioned the run.
   */
  async markRunFailed(
    action: "plan" | "apply" | "restore" | "source_sync",
    runId: string,
    reason: string,
  ): Promise<boolean> {
    if (action === "source_sync") {
      const run = await this.#store.getSourceSyncRun(runId);
      if (!run || run.status !== "queued") {
        return false;
      }
      const now = this.#now();
      const finishedAt = new Date(now).toISOString();
      const failed: SourceSyncRun = {
        ...run,
        status: "failed",
        heartbeatAt: now,
        finishedAt,
        updatedAt: finishedAt,
        error: reason,
      };
      const result = await this.#persistUnclaimedFailure("source_sync", run, failed);
      return result.won;
    }
    if (action === "plan") {
      const planRun = await this.#store.getPlanRun(runId);
      if (!planRun || isTerminalStatus(planRun.status)) return false;
      if (planRun.status === "running") return false;
      const result = await this.#failUnclaimedPlanRun(planRun, new Error(reason));
      return result.won;
    }
    if (action === "restore") {
      const run = await this.#store.getBackupRun(runId);
      if (!run || run.type !== "restore" || isTerminalStatus(run.status)) {
        return false;
      }
      if (run.status === "running") return false;
      const result = await this.#failUnclaimedRestoreRun(run, reason);
      return result.won;
    }
    const applyRun = await this.#store.getApplyRun(runId);
    if (!applyRun) return false;
    if (isTerminalStatus(applyRun.status)) {
      await this.#finalizeRunnerUsage(applyRun);
      return false;
    }
    if (applyRun.status === "running") return false;
    const result = await this.#failUnclaimedApplyRun(applyRun, new Error(reason));
    return result.won;
  }

  /**
   * Plan consumer. Idempotency guard (only `queued`, or `running` with a stale
   * heartbeat, proceeds), transition to `running` with startedAt + heartbeatAt,
   * mint credentials NOW, attach them to the runner dispatch ONLY, and record
   * the terminal status. Returns the resulting PlanRun (used by the inline
   * dispatcher); the Workers consumer ignores the return value and polls the
   * store.
   */
  async runQueuedPlan(
    runId: string,
    control: RunDispatchControl = {},
  ): Promise<PlanRun | undefined> {
    const preClaimStartedAt = performance.now();
    let planRun = await this.#store.getPlanRun(runId);
    if (!planRun) {
      throw new OpenTofuControllerError(
        "not_found",
        `plan run ${runId} not found`,
      );
    }
    if (!this.#shouldProcessRun(planRun.status, planRun.heartbeatAt)) {
      return await this.#continuePendingAutoApply(planRun);
    }
    const stale = await this.#staleQueuedSourceSyncPlan(planRun);
    if (stale) return (await this.#failUnclaimedPlanRun(planRun, stale)).run;
    let inputs: PlanRunInputs;
    try {
      inputs = await this.#requirePreparedPlanRunInputs(planRun);
    } catch (error) {
      return (await this.#failUnclaimedPlanRun(planRun, error)).run;
    }
    const profile = await this.#requireRunnerProfile(planRun.runnerProfileId);
    // An asynchronous dispatcher is execution authority: a missing explicit executor
    // binding is a hard configuration failure, never a silent fallback.
    this.#runnerForProfile(profile);
    try {
      planRun = await this.#ensureQueuedPlanCompatibilityReport(planRun);
    } catch (error) {
      return (await this.#failUnclaimedPlanRun(planRun, error)).run;
    }
    // Preparation verification checks the exact inputs committed with the Run.
    const variables = inputs.variables;
    const dispatch = moduleDispatchFromInputs(inputs);
    try {
      this.#assertPrivateRunFileGrantLifetime(profile, dispatch.privateRunFileSlots);
      await this.#assertPrivateRunFileRefreshCapability(
        profile,
        dispatch.privateRunFileSlots,
        { kind: "plan", id: planRun.id },
      );
    } catch (error) {
      return (await this.#failUnclaimedPlanRun(planRun, error)).run;
    }
    try {
      await this.#verification.assertCapsuleCompatibilityAllowsRun(planRun);
    } catch (error) {
      return (await this.#failUnclaimedPlanRun(planRun, error)).run;
    }
    const claimStartedAt = performance.now();
    const preClaimPreparationMs = finiteElapsedMs(
      preClaimStartedAt,
      claimStartedAt,
    );
    const claim = await this.#markPlanRunning(planRun);
    const claimMs = finiteElapsedMs(claimStartedAt, performance.now());
    if (!claim.won) {
      const stale = await this.#staleQueuedSourceSyncPlan(claim.run);
      if (stale) return (await this.#failUnclaimedPlanRun(claim.run, stale)).run;
      // A sibling consumer already claimed this run (or a cancel won the row).
      // Never replay the Plan; the winner may have left a pending Apply.
      return await this.#continuePendingAutoApply(claim.run);
    }
    const running = claim.run;
    let completed: PlanRun;
    try {
      const environmentStartedAt = performance.now();
      const runEnvironment = await this.#runEnv.resolveRunEnvironment({
        planRun,
        phase: "plan",
        auditRunId: planRun.id,
        issuanceGenerationRef: await credentialIssuanceAttemptRef(
          running.id,
          claim.leaseToken,
          0,
        ),
      });
      const resolveRunEnvironmentMs = finiteElapsedMs(
        environmentStartedAt,
        performance.now(),
      );
      const runningWithEnv = withRunEnvironmentEvidence(
        running,
        runEnvironment,
      );
      completed = await this.#executePlan(
        runningWithEnv,
        claim.leaseToken,
        profile,
        variables,
        runEnvironment,
        dispatch,
        {
          preClaimPreparationMs,
          claimMs,
          resolveRunEnvironmentMs,
          providerBindingResolutionMs:
            runEnvironment.planTimings?.providerBindingResolutionMs ?? 0,
          credentialMintMs: runEnvironment.planTimings?.credentialMintMs ?? 0,
          brokerBindingResolutionMs:
            runEnvironment.planTimings?.brokerBindingResolutionMs ?? 0,
          brokerPrePolicyMs:
            runEnvironment.planTimings?.brokerPrePolicyMs ?? 0,
          brokerRuntimeInputsMs:
            runEnvironment.planTimings?.brokerRuntimeInputsMs ?? 0,
          vaultMintMs: runEnvironment.planTimings?.vaultMintMs ?? 0,
          credentialValidationMs:
            runEnvironment.planTimings?.credentialValidationMs ?? 0,
          postMintPolicyAuditMs:
            runEnvironment.planTimings?.postMintPolicyAuditMs ?? 0,
        },
        control.deadlineAt,
      );
    } catch (error) {
      if (isRunnerInfrastructureRequeueError(error)) throw error;
      const failedRun = runEnvironmentFailedRun(running, error);
      completed = await this.#failPlanRun(failedRun, claim.leaseToken, error);
    }
    return await this.#continuePendingAutoApply(completed);
  }

  /**
   * Apply consumer. Idempotency + stale-heartbeat takeover, generation
   * pre-flight, credential mint, and serialized execution on the capsule
   * key. Returns the ApplyRunResponse for the inline dispatcher.
   */
  async runQueuedApply(
    runId: string,
    control: RunDispatchControl = {},
  ): Promise<ApplyRunResponse> {
    const receiptCommand = control.committedApplyReceipt;
    const probeCommand = control.committedApplyReceiptProbe;
    const probe = probeCommand === undefined ? undefined : readCommittedApplyReceiptProbeCommand(probeCommand, runId);
    if (probeCommand !== undefined && !probe) throw new Error("committed Apply receipt probe mismatch");
    if (receiptCommand !== undefined && probeCommand !== undefined) throw new Error("only one committed receipt authority may be supplied");
    let receiptOnly = receiptCommand !== undefined || probe?.settlementOnly === true;
    let observedCompletion = false;
    let observedUncertainDispatch = false;
    let applyRun = await this.#store.getApplyRun(runId);
    if (!applyRun) {
      throw new OpenTofuControllerError(
        "not_found",
        `apply run ${runId} not found`,
      );
    }
    // A receipt observation never performs terminal accounting tails or normal
    // queued execution. Missing/retired admission stays read-only.
    if (receiptOnly && (applyRun.status !== "running" || !this.#shouldProcessRun(applyRun.status, applyRun.heartbeatAt))) {
      return await this.getApplyRun(runId);
    }
    if (!receiptOnly && applyRunRunnerUsagePending(applyRun)) {
      applyRun = await this.#finalizeRunnerUsage(applyRun);
    }
    if (
      (applyRun.status === "succeeded" || applyRun.status === "failed") &&
      (applyRunBillingCapturePending(applyRun) ||
        applyRunRuntimeSecretRetirementPending(applyRun))
    ) {
      const planRun = await this.#requirePlanRun(applyRun.planRunId);
      let finalized = await this.#tryFinalizeApplyBilling(planRun, applyRun);
      finalized = await this.#tryFinalizeRuntimeSecretRetirement(
        planRun,
        finalized,
      );
      const capsule = finalized.capsuleId
        ? await this.#store.getCapsule(finalized.capsuleId)
        : undefined;
      return {
        applyRun: finalized,
        ...(capsule ? { capsule } : {}),
      };
    }
    if (!this.#shouldProcessRun(applyRun.status, applyRun.heartbeatAt)) {
      return await this.getApplyRun(runId);
    }
    const planRun = await this.#requirePlanRun(applyRun.planRunId);
    const profile = await this.#requireRunnerProfile(applyRun.runnerProfileId);
    const runner = this.#runnerForProfile(profile);
    const receipt = receiptCommand === undefined
      ? undefined
      : readCommittedApplyReceiptCommand(receiptCommand, runner, applyRun.id);
    if (receiptCommand !== undefined && !receipt) throw new Error("committed Apply receipt command mismatch");
    const receiptAction = applyRun.operation === "destroy" ? "destroy" : "apply";
    const supportsDestroyReceipt = planRun.operation === "destroy" &&
      planRun.source.kind === "git" && Boolean(planRun.sourceSnapshotId) &&
      (planRun.createdBy !== "system:scheduled-uninstall" ||
        planRun.origin?.kind === "scheduled_uninstall");
    const observesReceipt = !receipt && probe?.runner === runner && applyRun.status === "running" &&
      (receiptAction === "apply" || supportsDestroyReceipt);
    if (probe?.settlementOnly && !observesReceipt) return await this.getApplyRun(runId);
    const inspectReceipt = async () => {
      if (control.deadlineAt !== undefined && Date.now() >= control.deadlineAt) return "hold";
      const determination = await probe!.inspect(receiptAction).catch(() => "hold" as const);
      return control.deadlineAt !== undefined && Date.now() >= control.deadlineAt ? "hold" : determination;
    };
    // Generated-root dispatch for apply: re-read and authenticate the retained
    // preparation bundle so apply runs tofu in the SAME generated root and
    // policy/runtime context that the plan reviewed.
    let inputs: PlanRunInputs | undefined;
    if (!planRun.appliedApplyRunId) {
      try {
        inputs = await this.#requirePreparedPlanRunInputs(planRun);
      } catch (error) {
        if (observesReceipt && await inspectReceipt() !== "ordinary") return await this.getApplyRun(runId);
        if (receiptOnly) throw error;
        // These are Plan-owned inputs, shared with other admitted Apply Runs.
        // Neither a failed read nor winning this Apply's CAS owns their deletion.
        const result = await this.#failUnclaimedApplyRun(applyRun, error);
        if (!result.run) return await this.getApplyRun(runId);
        const failed = result.run;
        const capsule = failed.capsuleId
          ? await this.#store.getCapsule(failed.capsuleId)
          : undefined;
        return { applyRun: failed, ...(capsule ? { capsule } : {}) };
      }
    }
    const dispatch = moduleDispatchFromInputs(inputs);
    // Unsupported configurations use their existing preflight and runner
    // mutation fence. Only the configured host can select receipt settlement.
    if (observesReceipt && inputs && !dispatch.lifecycleActions?.length && !dispatch.privateRunFileSlots?.length &&
      (receiptAction === "apply" || !dispatch.operatorModule)) {
      const determination = await inspectReceipt();
      if (determination === "hold") return await this.getApplyRun(runId);
      observedCompletion = determination === "completed";
      observedUncertainDispatch = determination === "dispatch_uncertain";
      receiptOnly ||= observedCompletion;
    }
    if (probe?.settlementOnly && !observedCompletion) return await this.getApplyRun(runId);
    if (receipt && (!inputs || dispatch.lifecycleActions?.length || dispatch.privateRunFileSlots?.length)) {
      throw new Error("committed Apply receipt cannot authorize lifecycle or private-file effects");
    }
    try {
      this.#assertPrivateRunFileGrantLifetime(profile, dispatch.privateRunFileSlots);
      await this.#assertPrivateRunFileRefreshCapability(
        profile,
        dispatch.privateRunFileSlots,
        { kind: "apply", id: applyRun.id },
      );
    } catch (error) {
      if (observedCompletion || observedUncertainDispatch) return await this.getApplyRun(runId);
      if (receiptOnly) throw error;
      const result = await this.#failUnclaimedApplyRun(applyRun, error);
      if (!result.run) return await this.getApplyRun(runId);
      const failed = result.run;
      const capsule = failed.capsuleId
        ? await this.#store.getCapsule(failed.capsuleId)
        : undefined;
      return { applyRun: failed, ...(capsule ? { capsule } : {}) };
    }
    const key = planRun.capsuleId ?? planRun.id;
    // Capsule lease (spec §22 / §23): when a durable coordination seam is
    // wired, acquire the cross-isolate
    // `capsule:{capsuleId}:{environment}` lease so only one write Run per
    // (Capsule, environment) executes at a time. A busy lease throws so
    // the queue redelivers. The in-process serialization stays as the inner
    // guard (single-isolate correctness). The held-lease handle is threaded into
    // #executeApply so a long apply can renew the lease + re-stamp its heartbeat
    // while a single blocking runner fetch is in flight.
    const runWork = (handle?: LeaseHandle) =>
      this.#runSerialized(key, async () => {
        if (observedCompletion && probe) {
          try {
            const context = await this.#prepareApplyReceiptObservation(applyRun, planRun, profile, dispatch, inputs, control.deadlineAt);
            const stateScope = context.envDispatch.stateScope;
            const rawOutputRef = context.envDispatch.rawOutputRef;
            if (!stateScope || (receiptAction === "apply" && !rawOutputRef)) return await this.getApplyRun(runId);
            const observation = await probe.read({ stateScope, ...(rawOutputRef ? { rawOutputRef } : {}) });
            if (!observation || (control.deadlineAt !== undefined && Date.now() >= control.deadlineAt)) return await this.getApplyRun(runId);
            const { result, admittedExecutionAuthority } = observation;
            const recovered = await this.#validateCommittedApplyReceipt({ runner, runId, stateScope, result,
              confirm: async (ref) => {
                if (ref !== rawOutputRef) throw new Error("committed Apply receipt raw output mismatch");
                return structuredClone(result);
              },
            }, {
              ...context,
              executionEvidenceAuthority: admittedExecutionAuthority ?? context.executionEvidenceAuthority,
            }, applyRun, planRun, profile, control.deadlineAt);
            return await this.#executeApply(applyRun, planRun, profile, dispatch, inputs, handle, control.deadlineAt, recovered);
          } catch {
            // An observation can neither fail the Run nor grant dispatch on a
            // missing/changed receipt, current admission, or deadline.
            return await this.getApplyRun(runId);
          }
        }
        const recovered = receipt ? await this.#prepareCommittedApplyReceipt(
          receipt, applyRun, planRun, profile, dispatch, inputs, control.deadlineAt,
        ) : undefined;
        return this.#executeApply(
          applyRun,
          planRun,
          profile,
          dispatch,
          inputs,
          handle,
          control.deadlineAt,
          recovered ?? (observedUncertainDispatch ? "dispatch_uncertain" : undefined),
        );
      });
    let response: ApplyRunExecutionResponse;
    if (this.#capsuleCoordination && planRun.capsuleId) {
      const environment =
        planRun.capsuleContext?.environment ??
        (await this.#requireCapsule(planRun.capsuleId)).environment;
      response = await withCapsuleLease(
        this.#capsuleCoordination,
        {
          capsuleId: planRun.capsuleId,
          environment,
          holderId: applyRun.id,
        },
        runWork,
      );
    } else {
      // SECURITY (apply-once / S5): a `create` plan has no capsuleId yet, so
      // the capsule lease above cannot cover it. Without a cross-isolate
      // guard two concurrent create-applies of the SAME plan both observe
      // `appliedApplyRunId` undefined and each allocate a brand-new Capsule +
      // apply (real duplicate cloud resources). Take the `plan:{planRunId}`
      // lease so create-applies serialize; the inner #executeApply re-reads the
      // persisted PlanRun and rejects a sibling that already marked it applied.
      if (this.#capsuleCoordination) {
        response = await withPlanLease(
          this.#capsuleCoordination,
          { planRunId: planRun.id, holderId: applyRun.id },
          runWork,
        );
      } else {
        response = await runWork();
      }
    }
    await this.#notifyPostApplyLeaseReleased(response);
    return response;
  }

  /**
   * Idempotency predicate for the RunOwner. Proceed when the run is still
   * `queued`, or when it is `running` but its heartbeat is stale (a prior
   * consumer crashed mid-run). A fresh `running` heartbeat means a sibling
   * consumer owns the run; terminal states are never reprocessed.
   */
  #shouldProcessRun(
    status: RunStatus,
    heartbeatAt: number | undefined,
  ): boolean {
    if (status === "queued") return true;
    if (status !== "running") return false;
    const last = heartbeatAt ?? 0;
    return this.#now() - last > RUN_HEARTBEAT_STALE_MS;
  }

  async #ensureQueuedPlanCompatibilityReport(
    planRun: PlanRun,
  ): Promise<PlanRun> {
    if (
      planRun.operation === "destroy" ||
      planRun.compatibilityReportId ||
      !planRun.capsuleId ||
      !planRun.sourceSnapshotId ||
      !this.#sourcesService
    ) {
      return planRun;
    }
    // This continuation is anchored to the persisted Plan, not whichever
    // Capsule epoch happens to be current when a consumer starts.
    const capsule = await this.#requireCurrentPlannedCapsule(planRun);
    const snapshot = await this.#store.getSourceSnapshot(
      planRun.sourceSnapshotId,
    );
    if (!snapshot) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `source_snapshot_missing: plan run ${planRun.id} references ` +
          `SourceSnapshot ${planRun.sourceSnapshotId} which is no longer present`,
        { reason: "source_snapshot_missing" },
      );
    }
    const source = await this.#requireSourceForCapsule(capsule);
    const managementAuthority = await this.#store.getRunManagementAuthority({
      id: planRun.id,
      workspaceId: planRun.workspaceId,
      kind: "plan",
    });
    const report = await this.#ensureCapsuleCompatibilityReport(
      capsule,
      source,
      snapshot,
      planRun.source.kind === "operator_module"
        ? undefined
        : planRun.source.modulePath,
      managementAuthority ?? null,
      planRun.capsuleExecutionAuthorityEpoch ?? 1,
    );
    if (!report) return planRun;
    // Keep this candidate in memory until the running claim. A separate put
    // here could resurrect a cancellation or overwrite a sibling's heartbeat
    // before the Workspace/status/lease fence gets a chance to reject it.
    return {
      ...planRun,
      compatibilityReportId: report.id,
    };
  }

  async #requireSourceForCapsule(capsule: Capsule): Promise<Source> {
    if (!capsule.sourceId) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `capsule ${capsule.id} has no Source`,
      );
    }
    const source = await this.#store.getSource(capsule.sourceId);
    if (!source) {
      throw new OpenTofuControllerError(
        "not_found",
        `source ${capsule.sourceId} not found for capsule ${capsule.id}`,
      );
    }
    return source;
  }

  async #assertCapsuleHasNoRetiredDependencies(capsuleId: string): Promise<void> {
    if (!(await this.#store.hasRetiredDependenciesForConsumer(capsuleId))) return;
    throw new OpenTofuControllerError(
      "dependency_retired",
      `dependency_retired: Capsule ${capsuleId} has retired dependencies; operator data maintenance is required before planning (including destroy/uninstall); see docs/operations/retired-dependency-maintenance.md`,
      { reason: "dependency_retired" },
    );
  }

  /** Refuses historical pins and retained dependency rows before execution. */
  async #assertPlanHasNoRetiredDependencies(planRun: PlanRun): Promise<void> {
    const capsuleId = planRun.capsuleId ?? planRun.capsuleContext?.capsuleId;
    if (
      planRun.dependencySnapshotId === undefined &&
      (!capsuleId || !(await this.#store.hasRetiredDependenciesForConsumer(capsuleId)))
    ) return;
    throw new OpenTofuControllerError(
      "dependency_retired",
      `dependency_retired: plan run ${planRun.id} has retired dependency inputs; create a new plan`,
      { reason: "dependency_retired" },
    );
  }

  /**
   * Loads and authenticates the exact plaintext preparation bundle committed
   * atomically with a PlanRun. Historical/torn rows deliberately fail closed:
   * neither restart repair nor Apply may synthesize `{}` or a different root.
   */
  async #requirePreparedPlanRunInputs(planRun: PlanRun): Promise<PlanRunInputs> {
    await this.#assertPlanHasNoRetiredDependencies(planRun);
    const executionInputsDigest = planRun.executionInputsDigest?.trim();
    if (!executionInputsDigest) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan_run_inputs_unprepared: plan run ${planRun.id} has no exact preparation digest`,
        { reason: "plan_run_inputs_unprepared" },
      );
    }
    const inputs = await this.#store.getPlanRunInputs(planRun.id);
    if (!inputs) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan_run_inputs_missing: plan run ${planRun.id} has no exact prepared inputs`,
        { reason: "plan_run_inputs_missing" },
      );
    }
    if (
      inputs.planRunId !== planRun.id ||
      !Object.prototype.hasOwnProperty.call(inputs, "variables")
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan_run_inputs_corrupt: plan run ${planRun.id} inputs do not match their owner`,
        { reason: "plan_run_inputs_corrupt" },
      );
    }
    let variables: Readonly<Record<string, JsonValue>>;
    try {
      variables = normalizeVariables(inputs.variables);
    } catch {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan_run_inputs_corrupt: plan run ${planRun.id} variables are not valid JSON input`,
        { reason: "plan_run_inputs_corrupt" },
      );
    }
    const normalizedInputs: PlanRunInputs = { ...inputs, variables };
    if ((await stableJsonDigest(variables)) !== planRun.variablesDigest) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan_run_inputs_corrupt: plan run ${planRun.id} variables changed after preparation`,
        { reason: "plan_run_inputs_corrupt" },
      );
    }
    const actualDigest = await stableJsonDigest(
      planRunExecutionInputsDigestMaterial(normalizedInputs),
    );
    if (actualDigest !== executionInputsDigest) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan_run_inputs_corrupt: plan run ${planRun.id} exact preparation digest changed`,
        { reason: "plan_run_inputs_corrupt" },
      );
    }
    if (stableStringify(planRun.rollbackInstallConfig ?? null) !==
      stableStringify(inputs.rollbackInstallConfig ?? null) ||
      (planRun.rollbackInstallConfig && !await this.#verifiedRollbackInstallConfig(planRun))) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "The earlier version's verified input mapping is no longer available.",
        { reason: "rollback_applied_variables_unproven" },
      );
    }
    return normalizedInputs;
  }

  /** Allocates the opaque raw-output destination before runner dispatch. */
  async #allocateRawOutputRef(
    applyRun: ApplyRun,
    dispatch: RunExecutionDispatch,
  ): Promise<string> {
    const allocator = this.#artifactReferenceAllocator;
    const scope = dispatch.stateScope;
    if (!allocator || !scope?.subject) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `apply run ${applyRun.id} has no artifact-reference allocator or durable subject`,
      );
    }
    const capsule = scope.subject.kind === "capsule"
      ? await this.#store.getCapsule(scope.subject.id)
      : undefined;
    if (scope.subject.kind === "capsule" &&
      (!capsule || capsule.workspaceId !== scope.workspaceId || capsule.environment !== scope.environment)) {
      throw new OpenTofuControllerError("failed_precondition", "Capsule raw output allocation owner changed");
    }
    const ref = await allocator.allocate({
      kind: "raw_output",
      workspaceId: scope.workspaceId,
      subject: scope.subject,
      runId: applyRun.id,
      ...(capsule ? { storageRoot: await this.#store.getCapsuleStorageRoot(capsule.id) } : {}),
    });
    if (!ref.trim()) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `artifact-reference allocator returned an empty rawOutputRef for apply run ${applyRun.id}`,
      );
    }
    return ref;
  }

  /**
   * Builds the §6.9 StateVersion metadata for a successful env-driven apply /
   * destroy state persist. The opaque reference is allocated by the host before
   * dispatch, so the ledger pointer matches the encrypted object written at the
   * same generation. Returns `undefined` for a Run without environment context.
   * The digest is the plaintext digest the runner echoed back, when present. The
   * Its id is stable for the ApplyRun across ledger-tail redelivery. The record
   * is PERSISTED atomically with the StateVersion / Output / Capsule advance by
   * {@link OpenTofuControlStore.commitRunState}.
   */
  async #buildStateVersion(input: {
    readonly envDispatch: RunExecutionDispatch;
    readonly generation: number;
    readonly stateDigest: string | undefined;
    readonly runId: string;
    readonly now: number;
  }): Promise<StateVersion | undefined> {
    const scope = input.envDispatch.stateScope;
    if (!scope) return undefined;
    if (!input.stateDigest?.trim()) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `apply run ${input.runId} completed without a durable state digest`,
      );
    }
    const workspaceId = scope.workspaceId;
    const capsuleId = scope.subject?.kind === "capsule" ? scope.subject.id : "";
    return {
      id: await stateVersionIdForApplyRun(input.runId),
      workspaceId,
      capsuleId,
      environment: scope.environment,
      generation: input.generation,
      stateRef: scope.stateRef,
      digest: input.stateDigest,
      createdByRunId: input.runId,
      createdAt: new Date(input.now).toISOString(),
    };
  }

  /**
   * Builds the §16 Output for a successful (non-destroy) apply.
   *
   *   - `workspaceOutputs` = the Workspace-local capture projection after sensitive filtering,
   *     bounded-size checks, and type validation.
   *   - `publicOutputs` = only the explicit InstallConfig projection surfaced
   *     on Output.
   *   - Sensitive-flagged outputs appear in NEITHER (invariants 11/12), and a
   *     required sensitive/missing/wrong-type output fails closed.
   *   - `outputDigest` = stableJsonDigest over `{ workspaceOutputs, publicOutputs }`.
   *   - `rawArtifactRef` = the opaque host-allocated reference the runner used
   *     for the sealed raw envelope.
   *
   * The raw envelope itself never enters the ledger — only the projection. The
   * record is PERSISTED atomically with the StateVersion /
   * Capsule advance by {@link OpenTofuControlStore.commitRunState}.
   */
  async #buildOutput(input: {
    readonly capsule: Capsule;
    readonly applyRun: ApplyRun;
    readonly result: OpenTofuApplyResult;
    readonly envDispatch: RunExecutionDispatch;
    readonly publicOutputs: Readonly<Record<string, JsonValue>>;
    readonly workspaceOutputAllowlist?: RunModuleDispatch["workspaceOutputAllowlist"];
    readonly outputAllowlist?: RunModuleDispatch["outputAllowlist"];
    readonly stateGeneration: number;
    readonly now: number;
    readonly outputId?: string;
  }): Promise<Output> {
    const rawArtifactRef = input.result.rawOutputRef;
    if (
      !rawArtifactRef ||
      rawArtifactRef !== input.envDispatch.rawOutputRef
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `apply run ${input.applyRun.id} completed without its exact confirmed raw output artifact reference`,
      );
    }
    const projectedWorkspaceOutputs =
      input.workspaceOutputAllowlist &&
      Object.keys(input.workspaceOutputAllowlist).length > 0
        ? projectOutputAllowlistSpaceOutputs(
            input.workspaceOutputAllowlist,
            input.result.outputs,
          )
        : projectAllWorkspaceOutputs(input.result.outputs);
    const workspaceOutputs = projectedWorkspaceOutputs;
    const publicOutputs = input.publicOutputs;
    const outputDigest = await stableJsonDigest({
      workspaceOutputs,
      publicOutputs,
    });
    const snapshot: Output = {
      id: input.outputId ?? this.#newId("out"),
      workspaceId: input.capsule.workspaceId,
      capsuleId: input.capsule.id,
      stateGeneration: input.stateGeneration,
      rawArtifactRef,
      publicOutputs,
      workspaceOutputs,
      outputDigest,
      createdAt: new Date(input.now).toISOString(),
    };
    return snapshot;
  }

  /** Resume only the Apply identity reserved by the succeeded Plan's writer. */
  async #continuePendingAutoApply(plan: PlanRun): Promise<PlanRun> {
    if (!plan.pendingAutoApplyRunId) return plan;
    const current = await this.#requirePlanRun(plan.id);
    const applyRunId = current.pendingAutoApplyRunId;
    if (!applyRunId || !isEligibleAutomaticPlan(current)) return current;

    let failure: OpenTofuControllerError | undefined;
    const alreadyApplied = current.appliedApplyRunId !== undefined;
    if (!alreadyApplied) {
      try {
        // Preserve the Plan's original Workspace authority and reuse the
        // existing Apply admission with all current Capsule and Plan checks.
        const authority = await this.#store.getRunManagementAuthority({
          id: current.id,
          workspaceId: current.workspaceId,
          kind: "plan",
        });
        if (authority === undefined) throw workspaceManagementAdmissionConflictError();
        await this.createApplyRun(
          { planRunId: current.id, expected: applyExpectedGuardFromPlanRun(current) },
          { actor: current.createdBy },
          { applyRunId, expectedWorkspaceManagementAuthority: authority, requireAutoUpdate: true },
        );
      } catch (error) {
        // A lost database or dispatch acknowledgment is indeterminate. Keep
        // the reserved id for normal retry, including an existing Apply.
        if (!(error instanceof OpenTofuControllerError) || error.code === "internal_error" ||
            isRunnerInfrastructureRequeueError(error)) throw error;
        failure = error;
      }
    }

    const observed = await this.#requirePlanRun(current.id);
    if (observed.pendingAutoApplyRunId !== applyRunId) return observed;
    const consumedByAnotherApply = observed.appliedApplyRunId !== undefined &&
      observed.appliedApplyRunId !== applyRunId;
    if (consumedByAnotherApply) await this.#cancelSupersededAutoApply(observed, applyRunId);
    const settled = withoutPendingAutoApply(observed);
    const result = await this.#store.transitionRun({
      id: observed.id,
      kind: "plan",
      expectFrom: ["succeeded"],
      expectExactRun: observed,
      run: settled,
    });
    if (!result.won) {
      const latest = await this.#requirePlanRun(observed.id);
      if (latest.pendingAutoApplyRunId === applyRunId) {
        throw new Error("Automatic Apply settlement conflicted with a Plan update");
      }
      return latest;
    }

    const targetId = observed.capsuleId ?? observed.id;
    if ((!consumedByAnotherApply && !alreadyApplied && !failure) ||
        observed.appliedApplyRunId === applyRunId) {
      await this.#recordActivity({ workspaceId: observed.workspaceId,
        actorId: "system:auto-update", action: "capsule.auto_update_apply_started",
        targetType: "capsule", targetId, metadata: { planRunId: observed.id } });
    } else if (failure && observed.appliedApplyRunId === undefined) {
      const reason = isRecord(failure.details) ? failure.details.reason : undefined;
      // Only a confirmed opt-out makes a storage admission conflict an
      // expected stop. A manual Apply remains available for this Plan.
      if (reason !== "auto_update_disabled" &&
          !(reason === "capsule_execution_authority_changed" && observed.capsuleId &&
            (await this.#store.getCapsule(observed.capsuleId).catch(() => undefined))?.autoUpdate === false)) {
        await this.#recordActivity({ workspaceId: observed.workspaceId,
          action: "capsule.auto_update_apply_failed", targetType: "capsule", targetId,
          metadata: { planRunId: observed.id, message: failure.message } });
      }
    }
    return settled;
  }

  async #cancelSupersededAutoApply(plan: PlanRun, applyRunId: string): Promise<void> {
    const apply = await this.#store.getApplyRun(applyRunId);
    if (!apply || apply.status !== "queued" || !runCanCancelDuringDrain(apply) ||
        apply.id !== applyRunId || apply.planRunId !== plan.id ||
        apply.workspaceId !== plan.workspaceId || apply.capsuleId !== plan.capsuleId ||
        apply.operation !== plan.operation || apply.runnerProfileId !== plan.runnerProfileId ||
        await stableJsonDigest(apply.expected) !== await stableJsonDigest(applyExpectedGuardFromPlanRun(plan))) return;
    try {
      // Reuse the same cancellation CAS as ordinary Apply. It refuses a
      // claim won after our read, even if the claimant subsequently requeues.
      await this.#cancelRun(apply.id);
    } catch (error) {
      if (!(error instanceof OpenTofuControllerError) || error.code !== "failed_precondition") throw error;
      const current = await this.#store.getApplyRun(apply.id);
      if (current?.status === "queued" && runCanCancelDuringDrain(current)) throw error;
    }
  }

  /**
   * Fire-and-forget Activity emission (spec §27 / §34). Wraps the recorder so a
   * failed audit write (or a recorder that throws) never propagates into the run
   * path. The {@link ActivityService} already swallows store errors; this is the
   * controller-side belt-and-suspenders.
   */
  async #recordActivity(event: RecordActivityArgs): Promise<void> {
    try {
      await this.#activity.record(event);
    } catch (error) {
      log.warn("service.deploy_control.activity_record_failed", {
        action: event.action,
        error,
      });
    }
  }

  /**
   * Resolves a Capsule-bound Run's Provider Bindings at mint time. Raw Runs
   * return `undefined`; missing, cross-Workspace, mismatched, or unverified
   * Connections fail closed.
   */
  async #resolveRunProviderBindings(
    planRun: PlanRun,
  ): Promise<readonly ResolvedCapsuleProviderBinding[] | undefined> {
    const ctx = planRun.capsuleContext;
    if (!ctx) return undefined;
    const capsule = await this.#store.getCapsule(ctx.capsuleId);
    if (!capsule) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `capsule_not_found: ${ctx.capsuleId}`,
        { reason: "capsule_not_found" },
      );
    }
    this.#connectionsService ??= new ConnectionsService({
      store: this.#store,
      appOwnership: this.#appOwnership,
      operatorProviderConnections: this.#operatorProviderConnections,
      allowOperatorScopedProviderConnections:
        this.#allowOperatorScopedProviderConnections,
    });
    const profile = await this.#requireRunnerProfile(planRun.runnerProfileId);
    const installConfig = await this.#store.getInstallConfig(
      capsule.installConfigId,
    );
    if (!installConfig) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `install_config_not_found: ${capsule.installConfigId}`,
        { reason: "install_config_not_found" },
      );
    }
    // Destroy provider identities come from the current StateVersion's
    // applied PlanRun, not CompatibilityReport admission evidence. In
    // particular, do not parse a legacy flat providers_json row while minting
    // destroy credentials.
    const compatibilityReport =
      planRun.operation === "destroy"
        ? undefined
        : planRun.compatibilityReportId
          ? await this.#store.getCapsuleCompatibilityReport(
              planRun.compatibilityReportId,
            )
          : undefined;
    const requiredProviderRequirements =
      planRun.requiredProviderRequirements !== undefined
        ? requiredProviderRequirementsForNewPlan(
            planRun.requiredProviders,
            planRun.requiredProviderRequirements,
          )
        : requiredProviderRequirementsForNewPlan(
            planRun.requiredProviders,
            legacyProviderRequirementsForStoredPlan(
              planRun.requiredProviders,
            ).map((requirement) => ({
              ...requirement,
              ...(compatibilityReport?.rootProviderRequirements.some(
                (candidate) =>
                  canonicalProviderAddress(candidate.source) ===
                    requirement.source &&
                  candidate.credentialRequired === true,
              )
                ? { credentialRequired: true }
                : {}),
            })),
          );
    // Run-scoped: exact ProviderBindings required by this plan. Create/update
    // plans may also carry CompatibilityReport evidence, but destroy never
    // uses that report as provider or teardown authority.
    const bindingRequirements = providerBindingResolutionRequirements(
      requiredProviderRequirements,
      profile,
    );
    if (planRun.destroyConnectionRecovery) {
      if (planRun.operation !== "destroy") throw new OpenTofuControllerError("failed_precondition", "Connection recovery requires a destroy Plan.");
      return await this.#resolveDestroyConnectionRecovery(capsule, bindingRequirements, planRun.destroyConnectionRecovery);
    }
    if (await this.#usesAppliedDestroyProviderScope(capsule, planRun, bindingRequirements, profile)) {
      return await this.#connectionsService.resolveAppliedDestroyProviderBindings(capsule, bindingRequirements);
    }
    const resolved =
      planRun.requiredProviderRequirements === undefined ||
      planRun.source.kind === "operator_module"
        ? await this.#connectionsService.resolveProviderBindingsForLegacyStoredRun(
            capsule,
            bindingRequirements,
          )
        : await this.#connectionsService.resolveProviderBindingsForRun(
            capsule,
            bindingRequirements,
          );
    return planRun.source.kind === "operator_module"
      ? legacyDefaultProviderBindingsForSourcelessDestroy(
          resolved,
          requiredProviderRequirements,
        )
      : resolved;
  }

  async #usesAppliedDestroyProviderScope(
    capsule: Capsule,
    plan: PlanRun,
    requirements: readonly CapsuleProviderRequirement[],
    profile: RunnerProfile,
  ): Promise<boolean> {
    if (
      plan.operation !== "destroy" || plan.source.kind !== "git" ||
      !capsule.sourceId || !plan.sourceSnapshotId ||
      !plan.capsuleCurrentStateVersionId || !plan.baseStateGeneration ||
      plan.requiredProviderRequirements === undefined
    ) return false;
    // Post-commit module retirement still reads the applied pre-destroy
    // state named by the Plan. Every live execution uses its current cursor.
    const appliedCursor = capsule.status === "destroyed"
      ? { ...capsule, currentStateVersionId: plan.capsuleCurrentStateVersionId, currentStateGeneration: plan.baseStateGeneration }
      : capsule;
    if (
      appliedCursor.currentStateVersionId !== plan.capsuleCurrentStateVersionId ||
      appliedCursor.currentStateGeneration !== plan.baseStateGeneration
    ) return false;
    const applied = await this.#currentStatePlanRunForCapsule(appliedCursor);
    if (!hasAppliedDestroyProviderEvidence(applied) || applied.sourceSnapshotId !== plan.sourceSnapshotId) return false;
    const inventory = normalizeDestroyProviderInventory(applied.requiredProviders, applied.requiredProviderRequirements);
    return stableStringify(normalizeProviders(plan.requiredProviders)) === stableStringify(inventory.requiredProviders) &&
      stableStringify(requirements) === stableStringify(requiredProviderRequirementsForNewPlan(
        inventory.requiredProviders,
        inventory.exactRequirements,
        profile.requireProviderBindings === true,
      ));
  }

  async #hasPersistedPartialDestroy(capsule: Capsule, appliedPlan: PlanRun): Promise<boolean> {
    if (capsule.currentStateVersionId === undefined) return false;
    const safety = await this.#store.getCapsuleRuntimeSafety(capsule.id);
    return safety?.phase === "unknown" && safety.runType === "destroy_apply" &&
      (await readPersistedProviderPartialDestroyPlan(
        this.#store, safety.runId, capsule, capsule.currentStateVersionId,
      ))?.id === appliedPlan.id;
  }

  /** Read the exact teardown scope without opening or minting keys. */
  async listCapsuleAppliedDestroyConnectionIds(
    capsule: Capsule,
    owner?: AppAccess,
  ): Promise<{
    readonly requiredConnectionIds: readonly string[];
    readonly recoveryConnectionIds: readonly string[];
    readonly unavailableRecoveryConnectionIds?: readonly string[];
    readonly restorableOriginalConnectionIds?: readonly string[];
  } | undefined> {
    if (!capsule.sourceId || capsule.status === "destroyed") return undefined;
    const appliedPlan = await this.#currentStatePlanRunForCapsule(capsule);
    if (!hasAppliedDestroyProviderEvidence(appliedPlan)) return undefined;
    const inventory = normalizeDestroyProviderInventory(
      appliedPlan.requiredProviders,
      appliedPlan.requiredProviderRequirements,
    );
    const requirements = requiredProviderRequirementsForNewPlan(
      inventory.requiredProviders,
      inventory.exactRequirements,
    );
    this.#connectionsService ??= new ConnectionsService({
      store: this.#store, appOwnership: this.#appOwnership,
      operatorProviderConnections: this.#operatorProviderConnections,
      allowOperatorScopedProviderConnections: this.#allowOperatorScopedProviderConnections,
    });
    const includeAvailability = owner?.role === "owner" && owner.capsuleId === capsule.id;
    const scope = await this.#connectionsService.listAppliedDestroyConnectionIds(
      capsule,
      requirements,
      includeAvailability ? {
        appliedReplacements: appliedPlan.destroyConnectionRecovery?.replacements,
        now: this.#now(),
      } : undefined,
    );
    const restorableOriginalConnectionIds = includeAvailability &&
        scope.unavailableRecoveryConnectionIds !== undefined && appliedPlan.destroyConnectionRecovery &&
        await this.#hasPersistedPartialDestroy(capsule, appliedPlan).catch(() => false)
      ? appliedPlan.destroyConnectionRecovery.replacements
        .filter(({ connectionId, replacementConnectionId }) => connectionId !== replacementConnectionId &&
          scope.recoveryConnectionIds.includes(connectionId))
        .map(({ connectionId }) => connectionId)
      : [];
    const [current, ownership] = await Promise.all([
      this.#store.getCapsule(capsule.id),
      includeAvailability ? this.#appOwnership?.getOwnership(capsule.id).catch(() => undefined) : undefined,
    ]);
    if (!(current?.status === capsule.status &&
      current.workspaceId === capsule.workspaceId &&
      current.environment === capsule.environment &&
      current.sourceId === capsule.sourceId &&
      current.installConfigId === capsule.installConfigId &&
      current.currentStateVersionId === capsule.currentStateVersionId &&
      current.currentStateGeneration === capsule.currentStateGeneration)) return;
    if (owner && ownership?.capsuleId === capsule.id &&
      ownership.ownerAccountId === owner.ownerAccountId && ownership.ownershipEpoch === owner.ownershipEpoch) {
      return {
        ...scope,
        ...(restorableOriginalConnectionIds.length > 0 ? { restorableOriginalConnectionIds } : {}),
      };
    }
    return { requiredConnectionIds: scope.requiredConnectionIds, recoveryConnectionIds: scope.recoveryConnectionIds };
  }

  async #resolveDestroyConnectionRecovery(
    capsule: Capsule,
    requiredProviders: readonly CapsuleProviderRequirement[],
    recovery: NonNullable<PlanRun["destroyConnectionRecovery"]>,
    options: {
      readonly captureCredentialDelivery?: boolean;
      readonly evidencePurpose?: "retirement";
      readonly recordReceiptBindingProof?: (proof: DestroyReceiptBindingProof) => void;
    } = {},
  ): Promise<readonly ResolvedCapsuleProviderBinding[]> {
    const appliedPlan = await this.#currentStatePlanRunForCapsule(capsule);
    if (!appliedPlan || appliedPlan.id !== recovery.appliedPlanRunId ||
      appliedPlan.resolvedProviderBindingsDigest !== recovery.appliedProviderBindingsDigest ||
      appliedPlan.requiredProviderRequirements === undefined) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Applied provider account evidence changed or is unavailable.",
        {
          reason: "destroy_connection_recovery_unproven",
          connectionRecoveryFailure: "applied_evidence_unavailable",
        },
      );
    }
    this.#connectionsService ??= new ConnectionsService({
      store: this.#store, appOwnership: this.#appOwnership,
      operatorProviderConnections: this.#operatorProviderConnections,
      allowOperatorScopedProviderConnections: this.#allowOperatorScopedProviderConnections,
    });
    return await this.#connectionsService.resolveProviderBindingsForDestroyRecovery({
      capsule, requiredProviders, appliedDigest: recovery.appliedProviderBindingsDigest,
      replacements: recovery.replacements, hasVerifiedAccountScope: this.#hasVerifiedAccountScope,
      preserveCredentialDelivery: this.#preserveDestroyCredentialDelivery,
      resolveRevokedCredentialEvidence: (connectionId) =>
        this.#revokedDestroyCredentialEvidence(capsule, appliedPlan, connectionId, options.evidencePurpose),
      recoverRevokedCredentialShape: this.#recoverRevokedDestroyCredentialShape,
      credentialDelivery: recovery.credentialDelivery,
      captureCredentialDelivery: options.captureCredentialDelivery,
      recordReceiptBindingProof: options.recordReceiptBindingProof,
      ...(appliedPlan.destroyConnectionRecovery !== undefined
        ? { appliedPlanRecovery: appliedPlan.destroyConnectionRecovery }
        : {}),
    });
  }

  async #revokedDestroyCredentialEvidence(
    capsule: Capsule,
    appliedPlan: PlanRun,
    connectionId: string,
    purpose?: "retirement",
  ): Promise<ProviderConnectionResolutionEvidence | undefined> {
    const partialDestroy = appliedPlan.operation === "destroy";
    if (!partialDestroy && appliedPlan.destroyConnectionRecovery !== undefined) return;
    const [state, ownership] = await Promise.all([
      this.#currentStateVersionForCapsule(capsule),
      this.#appOwnership?.getOwnership(capsule.id),
    ]);
    if (!state || ownership?.capsuleId !== capsule.id ||
      appliedPlan.ownershipEpoch !== ownership.ownershipEpoch) return;
    const apply = await this.#store.getApplyRun(state.createdByRunId);
    if (!apply || appliedPlan.appliedApplyRunId !== apply.id ||
      !applyRunMatchesStateVersion(capsule, state, apply) ||
      !planRunMatchesAppliedState(capsule, state, apply, appliedPlan) ||
      apply.expected.resolvedProviderBindingsDigest !== appliedPlan.resolvedProviderBindingsDigest) return;
    if (partialDestroy && apply.status !== "failed") return;
    if (!partialDestroy && apply.status !== "succeeded") {
      const retiringCommittedDestroy = purpose === "retirement" && capsule.status === "destroyed";
      if ((capsule.status !== "error" && !retiringCommittedDestroy) ||
        !committedOutputProjectionStateMatches(capsule, state, apply, appliedPlan)) return;
    }
    const approvedBy = partialDestroy
      ? appliedPlan.approval?.approvedBy
      : apply.approval?.approvedBy ?? appliedPlan.createdBy;
    if (partialDestroy) {
      // Only a manually approved Destroy with an exact persisted partial
      // result can supply the prior shape. An unknown result supplies none.
      if (appliedPlan.origin?.kind === "scheduled_uninstall" || appliedPlan.createdBy === "system:scheduled-uninstall" ||
        approvedBy !== ownership.ownerAccountId ||
        (apply.approval !== undefined && apply.approval.approvedBy !== approvedBy)) return;
      const witnessedPlan = await readPersistedProviderPartialDestroyPlan(
        this.#store, apply.id, capsule, state.id, purpose,
      );
      if (witnessedPlan?.id !== appliedPlan.id ||
        witnessedPlan.resolvedProviderBindingsDigest !== appliedPlan.resolvedProviderBindingsDigest) return;
    }
    const phase = partialDestroy ? "destroy" : "apply";
    const mints = (await this.#store.listCredentialMintEventsForRun(apply.id))
      .filter((event) => event.phase === phase && event.connectionId === connectionId);
    const [mint] = mints;
    if (mints.length !== 1 || !mint || !approvedBy || mint.actorAccountId !== approvedBy ||
      mint.runId !== apply.id || mint.capsuleId !== capsule.id || mint.workspaceId !== capsule.workspaceId ||
      mint.connectionOwnerAccountId !== ownership.ownerAccountId || mint.ownershipEpoch !== ownership.ownershipEpoch) return;

    const rows = (apply.providerResolutions ?? []).filter((row) => row.connectionId === connectionId);
    const evidence = rows[0]?.evidence;
    if (evidence?.kind !== "provider_connection" || evidence.connectionId !== connectionId) return;
    const canonicalEvidence = stableStringify(evidence);
    if (rows.every((row) => row.status === "resolved_provider_connection" &&
      row.materialization === evidence.materialization &&
      stableStringify(row.evidence) === canonicalEvidence)) return evidence;
  }

  /**
   * Pins the resolved provider-connection digest (plan→apply TOCTOU) onto a completed plan.
   * Resolves the plan's live provider env bindings ONCE and hashes the
   * provider→{connectionId,mode,alias} set onto `resolvedProviderBindingsDigest`. Only
   * pinned for a subject-bound Run (a raw `/plan-runs` Run resolves no Provider
   * Bindings, so there is nothing to fence); the apply mint re-resolves and
   * asserts this digest is unchanged. A failed/denied plan is never applied.
   */
  async #pinResolvedBindingsDigest(planRun: PlanRun): Promise<PlanRun> {
    if (!planRun.capsuleContext) return planRun;
    const resolved = await this.#resolveRunProviderBindings(planRun);
    if (resolved === undefined) return planRun;
    const digest = await resolvedProviderBindingsDigest(resolved);
    return { ...planRun, resolvedProviderBindingsDigest: digest };
  }

  async createRestoreRun(
    workspaceId: string,
    backupId: string,
    request: CreateRestoreRequest,
    context: DeployControlActorContext = {},
  ): Promise<Run> {
    requireNonEmptyString(workspaceId, "workspaceId");
    requireNonEmptyString(backupId, "backupId");
    if (
      !Number.isInteger(request.stateGeneration) ||
      request.stateGeneration < 0
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "stateGeneration must be a non-negative integer",
      );
    }
    // Capture the Workspace management fence before any backup, Capsule, or
    // StateVersion lookup. The immutable Restore row is admitted only with
    // this original tuple; preparation that crosses a drain cannot mint a new
    // Restore under a resumed epoch.
    const expectedWorkspaceManagementAuthority =
      await this.#captureWorkspaceManagementAuthority(workspaceId);
    const backup = await this.#store.getBackupRecord(backupId);
    if (!backup || backup.workspaceId !== workspaceId) {
      throw new OpenTofuControllerError(
        "not_found",
        "backup not found in this workspace",
      );
    }
    const restoreServiceData = request.restoreServiceData === true;
    if (restoreServiceData && !backup.serviceData) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "backup has no service-data artifact to restore",
      );
    }
    if (restoreServiceData) {
      const profile = await this.#requireRunnerProfile(
        this.#defaultRunnerProfileId,
      );
      if (!this.#runnerForProfile(profile).restoreServiceData) {
        throw new OpenTofuControllerError(
          "not_implemented",
          "service-data restore requires a service-data restore-capable runner",
        );
      }
    }
    if (
      request.expectedBackupDigest &&
      request.expectedBackupDigest !== backup.digest
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "backup digest guard did not match",
      );
    }
    const capsuleId = request.capsuleId ?? backup.capsuleId;
    if (!capsuleId) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "capsuleId is required for control/state restore",
      );
    }
    const capsule = await this.#store.getCapsule(capsuleId);
    if (!capsule || capsule.workspaceId !== workspaceId) {
      throw new OpenTofuControllerError(
        "not_found",
        "capsule not found in this workspace",
      );
    }
    assertCapsuleAcceptsOperation(capsule, "restore");
    const environment =
      request.environment ?? backup.environment ?? capsule.environment;
    const source = (
      await this.#store.listStateVersions(capsule.id, environment)
    ).find((snapshot) => snapshot.generation === request.stateGeneration);
    if (!source) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `state generation ${request.stateGeneration} is not available for restore`,
      );
    }
    const now = new Date(this.#now()).toISOString();
    const run: Run = {
      id: this.#newId("restore"),
      workspaceId: capsule.workspaceId,
      capsuleId: capsule.id,
      environment,
      type: "restore",
      status: "waiting_approval",
      backupId: backup.id,
      restoreStateGeneration: source.generation,
      ...(restoreServiceData ? { restoreServiceData: true } : {}),
      restoredFromStateVersionId: source.id,
      planDigest: backup.digest,
      createdBy: context.actor ?? "system",
      createdAt: now,
    };
    let begun;
    try {
      begun = await this.#store.beginRestoreRun(
        run,
        expectedWorkspaceManagementAuthority,
      );
    } catch (error) {
      if (error instanceof WorkspaceManagementAdmissionConflictError) {
        throw workspaceManagementAdmissionConflictError();
      }
      throw error;
    }
    if (begun.status === "conflict") {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `RestoreRun id ${run.id} is already bound to a different Run`,
      );
    }
    if (begun.status === "existing") return begun.run;
    await this.#recordActivity({
      workspaceId,
      ...(context.actor ? { actorId: context.actor } : {}),
      action: "restore.created",
      targetType: "run",
      targetId: run.id,
      runId: run.id,
      metadata: {
        backupId: backup.id,
        capsuleId: capsule.id,
        environment,
        stateGeneration: source.generation,
        ...(restoreServiceData
          ? {
              restoreServiceData: true,
              serviceDataRef: backup.serviceData!.ref,
              serviceDataDigest: backup.serviceData!.digest,
            }
        : {}),
      },
    });
    return begun.run;
  }

  /**
   * Cancels a run that has not started executing. Only `queued` plan/apply runs
   * (or a plan parked in the persisted `waiting_approval` status) may be
   * cancelled; a `running` or terminal run is rejected. Returns the resulting
   * unified Run.
   */
  cancelRun(id: string): Promise<Run> {
    return this.#cancelRun(id);
  }

  /** Internal convergence only; the public cancellation route has no drain mode. */
  async settleRunDuringDrain(
    id: string,
    management: FreezeWorkspaceManagementExpectation,
  ): Promise<Run> {
    assertWorkspaceFreezeExpectation(management);
    management = structuredClone(management);
    requireNonEmptyString(id, "runId");
    if (await this.#store.getSourceSyncRun(id)) {
      return projectSourceSyncRun(await this.#sourceLifecycle.settleDuringDrain(id, management));
    }
    const restore = await this.#store.getBackupRun(id);
    if (restore?.type === "restore") {
      const cancelled = restoreRunForDrainCancellation(restore, new Date(this.#now()).toISOString());
      if (!cancelled) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `restore run ${id} cannot be settled by management drain`,
        );
      }
      const result = await this.#store.transitionRun({
        id,
        kind: "restore",
        expectFrom: [restore.status],
        expectStartedAt: null,
        clearLeaseToken: true,
        expectDrainSettlement: { management, expectedRun: restore },
        run: cancelled,
      });
      if (!result.won) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `restore run ${id} or its management drain changed before settlement`,
        );
      }
      // No restore started: neither failure nor success occurred, and the
      // Restore observer must not invalidate or reconcile Capsule Interfaces.
      return cancelled;
    }
    return this.#cancelRun(id, management);
  }

  async #cancelRun(
    id: string,
    management?: FreezeWorkspaceManagementExpectation,
  ): Promise<Run> {
    requireNonEmptyString(id, "runId");
    const planRun = await this.#store.getPlanRun(id);
    if (planRun) {
      if (management !== undefined && !runCanCancelDuringDrain(planRun)) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `plan run ${id} cannot be settled by management drain`,
        );
      }
      if (
        planRun.status !== "queued" &&
        !(await this.#runQuery.planAwaitsApproval(planRun))
      ) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `plan run ${id} is ${planRun.status}; only queued or waiting-approval runs can be cancelled`,
        );
      }
      // A retryable runner-infrastructure failure deliberately requeues the
      // SAME PlanRun after it has started. Its queued status is not evidence
      // that no execution happened: the retained startedAt/audit evidence is
      // needed to keep the retry fail-closed. Waiting-approval plans retain
      // their historical cancellation semantics, so this guard is scoped to
      // the queued retry state only.
      if (planRun.status === "queued" && planRun.startedAt !== undefined) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `plan run ${id} is queued and has already started; only queued or waiting-approval runs can be cancelled, and only before they start`,
        );
      }
      const now = this.#now();
      const cancelled: PlanRun = {
        ...planRun,
        status: "cancelled",
        auditEvents: [
          ...planRun.auditEvents,
          auditEvent(planRun.id, "plan.cancelled", now),
        ],
        updatedAt: now,
        finishedAt: now,
      };
      // Fenced cancel: the CAS fires ONLY when the row is still in the status we
      // read (`queued` or the parked `waiting_approval`). If a consumer claim
      // raced us to `running` first, the CAS loses and the cancel is rejected —
      // it must not clobber a run a sibling already owns. Conversely, when the
      // cancel wins, a later claim CAS (expectFrom `queued`) loses, so a
      // cancelled run is never resurrected into `running`.
      const result = await this.#store.transitionRun({
        id,
        kind: "plan",
        expectFrom: [planRun.status],
        // Status alone is insufficient: a runner can claim this never-started
        // row and requeue it after execution between our read and CAS. Require
        // a queued Plan to still be genuinely never-started. The
        // waiting-approval path intentionally keeps its existing semantics.
        ...(planRun.status === "queued" ? { expectStartedAt: null } : {}),
        ...(management !== undefined
          ? { expectDrainSettlement: { management, expectedRun: planRun } }
          : {}),
        run: cancelled,
        clearLeaseToken: true,
      });
      if (!result.won) {
        const current = (result.run as PlanRun | undefined) ?? planRun;
        const alreadyStartedQueued =
          current.status === "queued" && current.startedAt !== undefined;
        throw new OpenTofuControllerError(
          "failed_precondition",
          `plan run ${id} is ${current.status}${alreadyStartedQueued ? " and has already started" : ""}; only queued or waiting-approval runs can be cancelled${alreadyStartedQueued ? ", and only before they start" : ""}`,
        );
      }
      await this.#store.deletePlanRunInputs(id);
      await this.#notifyTerminal(cancelled);
      return projectPlanRun(cancelled, {
        awaitingApproval: false,
        ...this.#runQuery.capsuleProjection(cancelled),
      });
    }
    const applyRun = await this.#store.getApplyRun(id);
    if (applyRun) {
      if (management !== undefined && !runCanCancelDuringDrain(applyRun)) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `apply run ${id} cannot be settled by management drain`,
        );
      }
      // A retryable runner-infrastructure failure deliberately requeues the
      // SAME ApplyRun after it has started. Such a row may already carry
      // provider/lifecycle mutation evidence (notably a succeeded pre_destroy
      // action), so treating it like a never-started queue item would let
      // cancellation erase the only fail-closed runtime-safety candidate.
      if (applyRun.status !== "queued" || applyRun.startedAt !== undefined) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `apply run ${id} is ${applyRun.status}${applyRun.startedAt !== undefined ? " and has already started" : ""}; only queued runs can be cancelled, and only before they start`,
        );
      }
      const now = this.#now();
      const cancelled: ApplyRun = {
        ...applyRun,
        status: "cancelled",
        auditEvents: [
          ...applyRun.auditEvents,
          auditEvent(applyRun.id, "apply.cancelled", now),
        ],
        updatedAt: now,
        finishedAt: now,
      };
      // Fenced cancel: fire ONLY while the apply is still `queued`. A consumer
      // claim (expectFrom `queued`) and this cancel race the same row; exactly
      // one wins. If the claim won (now `running`), the cancel CAS loses and is
      // rejected — never clobbering the in-flight apply; if the cancel won, the
      // later claim loses and the cancelled apply is never resurrected.
      const result = await this.#store.transitionRun({
        id,
        kind: "apply",
        expectFrom: ["queued"],
        // Status alone is insufficient: a runner can claim this never-started
        // row and requeue it after provider/lifecycle execution between our read
        // and CAS. Require the row to still be genuinely never-started.
        expectStartedAt: null,
        ...(management !== undefined
          ? { expectDrainSettlement: { management, expectedRun: applyRun } }
          : {}),
        run: cancelled,
        clearLeaseToken: true,
      });
      if (!result.won) {
        const current = (result.run as ApplyRun | undefined) ?? applyRun;
        throw new OpenTofuControllerError(
          "failed_precondition",
          `apply run ${id} is ${current.status}${current.startedAt !== undefined ? " and has already started" : ""}; only queued runs can be cancelled, and only before they start`,
        );
      }
      await this.#notifyTerminal(cancelled);
      return projectApplyRun(cancelled);
    }
    if (
      (await this.#store.getSourceSyncRun(id)) ||
      (await this.#store.getCompatibilityCheckRun(id)) ||
      (await this.#store.getBackupRun(id))
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `run ${id} is not a cancellable plan or apply run`,
      );
    }
    throw new OpenTofuControllerError("not_found", `run ${id} not found`);
  }

  /**
   * Records an explicit approval against a `waiting_approval` plan run, clearing
   * the approval gate so its apply may proceed (spec §10.6 destroy approval and
   * destructive changes). Idempotent: re-approving an
   * already-approved plan returns it unchanged. Rejects a run that is not a plan
   * or is not parked awaiting approval.
   */
  async approveRun(
    id: string,
    input: { readonly approvedBy?: string; readonly reason?: string } = {},
  ): Promise<Run> {
    requireNonEmptyString(id, "runId");
    const planRun = await this.#store.getPlanRun(id);
    if (!planRun) {
      const genericRun = await this.#store.getBackupRun(id);
      if (genericRun?.type === "restore") {
        return await this.#approveRestoreRun(genericRun, input);
      }
      // Only plan runs carry an approval gate; an apply/source-sync id is a
      // client error here.
      if (
        (await this.#store.getApplyRun(id)) ||
        (await this.#store.getSourceSyncRun(id)) ||
        (await this.#store.getCompatibilityCheckRun(id)) ||
        (await this.#store.getBackupRun(id))
      ) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `run ${id} is not an approvable plan run`,
        );
      }
      throw new OpenTofuControllerError("not_found", `run ${id} not found`);
    }
    if (planRun.origin?.kind === "scheduled_uninstall" || planRun.createdBy === "system:scheduled-uninstall") {
      const capsule = await this.#requireCapsule(planRun.capsuleId ?? "");
      await this.#scheduledUninstallPlanIdentity(planRun, capsule);
      await this.#requireScheduledUninstallAuthorization(capsule);
    }
    if (planRun.approval) {
      return projectPlanRun(planRun, {
        awaitingApproval: false,
        ...this.#runQuery.capsuleProjection(planRun),
      });
    }
    if (!(await this.#runQuery.planAwaitsApproval(planRun))) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan run ${id} is not awaiting approval`,
      );
    }
    const now = this.#now();
    const approval = redactRunApproval({
      ...(input.approvedBy ? { approvedBy: input.approvedBy } : {}),
      approvedAt: now,
      ...(input.reason ? { reason: input.reason } : {}),
    });
    const approved: PlanRun = {
      ...planRun,
      // Approving the gate advances the persisted status to `succeeded` so the
      // plan becomes applyable (the apply precondition requires `succeeded`). A
      // legacy row already persisted `succeeded` stays `succeeded`.
      status: "succeeded",
      ...(approval ? { approval } : {}),
      auditEvents: [
        ...planRun.auditEvents,
        auditEvent(
          planRun.id,
          "plan.approved",
          now,
          {
            ...(input.approvedBy ? { approvedBy: input.approvedBy } : {}),
          },
          input.approvedBy,
        ),
      ],
      updatedAt: now,
    };
    // Fenced approve. expectFrom is scoped to the READ status so a concurrent
    // double-approve cannot win: the normal path parks in `waiting_approval`,
    // so `expectFrom: ["waiting_approval"]` — the FIRST approve advances the row
    // to `succeeded` and a second concurrent approve (which also read
    // `waiting_approval`) loses the CAS because `succeeded` is no longer in
    // expectFrom (it would otherwise have re-won against the just-written
    // `succeeded` and clobbered the approval with a duplicate). A legacy row
    // already persisted `succeeded` WITHOUT an approval takes the narrow
    // `["succeeded"]` path (its `if (planRun.approval) return` early-out above
    // already handles the already-approved legacy row). The lease column is
    // left untouched (a parked/terminal plan carries no lease fence). A lost
    // CAS means the row moved between read and write, so the approval is
    // dropped rather than clobbering the new state.
    const requireCurrentPlanBase = planRun.operation !== "destroy" && planRun.driftCheck !== true &&
      planRun.capsuleId !== undefined;
    const approveResult = await this.#store.transitionRun({
      id,
      kind: "plan",
      expectFrom:
        planRun.status === "succeeded" ? ["succeeded"] : ["waiting_approval"],
      run: approved,
      requireStoredManagementAuthority: true,
      ...(requireCurrentPlanBase ? { requireCurrentPlanBase: true } : {}),
    });
    if (!approveResult.won) {
      const current = (approveResult.run as PlanRun | undefined) ?? approved;
      if (requireCurrentPlanBase && current.status === planRun.status && !current.approval &&
        current.capsuleId && current.capsuleId === planRun.capsuleId) {
        const capsule = await this.#store.getCapsule(current.capsuleId);
        if (capsule) {
          validatePlannedCapsuleCurrent({ planRun: current, capsule });
          assertStateGenerationMatches(current, capsule);
        }
      }
      if (current.status === "waiting_approval") {
        throw workspaceManagementAdmissionConflictError();
      }
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan run ${id} is ${current.status}; only a plan awaiting approval can be approved`,
      );
    }
    // Activity (§27 / §34): the plan Run was approved.
    await this.#recordActivity({
      workspaceId: approved.workspaceId,
      ...(input.approvedBy ? { actorId: input.approvedBy } : {}),
      action: "run.approved",
      targetType: "run",
      targetId: approved.id,
      runId: approved.id,
      metadata: {
        operation: approved.operation,
        capsuleId: approved.capsuleId,
        approvedAt: new Date(now).toISOString(),
        ...(approval?.reason ? { reason: approval.reason } : {}),
      },
    });
    return projectPlanRun(approved, {
      awaitingApproval: false,
      ...this.#runQuery.capsuleProjection(approved),
    });
  }

  async #approveRestoreRun(
    restoreRun: Run,
    input: { readonly approvedBy?: string; readonly reason?: string } = {},
  ): Promise<Run> {
    if (restoreRun.status !== "waiting_approval") {
      if (
        restoreRun.status === "queued" ||
        restoreRun.status === "running" ||
        restoreRun.status === "succeeded"
      ) {
        return restoreRun;
      }
      throw new OpenTofuControllerError(
        "failed_precondition",
        `restore run ${restoreRun.id} is ${restoreRun.status}; only a restore awaiting approval can be approved`,
      );
    }
    const now = new Date(this.#now()).toISOString();
    const approved: Run = {
      ...restoreRun,
      status: "queued",
    };
    const approveResult = await this.#store.transitionRun({
      id: restoreRun.id,
      kind: "restore",
      expectFrom: ["waiting_approval"],
      run: approved,
      requireStoredManagementAuthority: true,
    });
    if (!approveResult.won) {
      const current = (approveResult.run as Run | undefined) ?? restoreRun;
      if (current.status === "waiting_approval") {
        throw workspaceManagementAdmissionConflictError();
      }
      return current;
    }
    await this.#recordActivity({
      workspaceId: approved.workspaceId,
      ...(input.approvedBy ? { actorId: input.approvedBy } : {}),
      action: "run.approved",
      targetType: "run",
      targetId: approved.id,
      runId: approved.id,
      metadata: {
        operation: "restore",
        backupId: approved.backupId ?? null,
        capsuleId: approved.capsuleId ?? null,
        approvedAt: now,
        ...(input.reason ? { reason: redactString(input.reason) } : {}),
      },
    });
    await this.#enqueueRun({
      action: "restore",
      runId: approved.id,
      workspaceId: approved.workspaceId,
    });
    return (await this.#store.getBackupRun(approved.id)) ?? approved;
  }

  // Status-transition ceremony shared by the three execute paths: clone the run
  // into `running`, append the phase `started` audit event, and CLAIM it with a
  // fenced compare-and-set so exactly one consumer can move a `queued` (or a
  // stale-`running`) run into `running`. A lost CAS (`won:false`) means a
  // sibling already owns the run — or a cancel won the row — and the caller must
  // NOT dispatch the runner. The claim stamps the run id as the lease fence
  // token + the heartbeat, so a concurrent claim/cancel cannot both win.
  async #markPlanRunning(planRun: PlanRun): Promise<RunClaimResult<PlanRun>> {
    const startedAt = this.#now();
    const expectedHeartbeatAt = planRun.heartbeatAt ?? null;
    const running: PlanRun = {
      ...planRun,
      status: "running",
      startedAt,
      heartbeatAt: startedAt,
      auditEvents: [
        ...planRun.auditEvents,
        auditEvent(planRun.id, "plan.started", startedAt),
      ],
      updatedAt: startedAt,
    };
    return await this.#claimRunRunning(
      "plan",
      planRun.status,
      running,
      startedAt,
      expectedHeartbeatAt,
    );
  }

  async #markApplyRunning(
    applyRun: ApplyRun,
    profile: RunnerProfile,
    startedAt: number,
    mode: "execute" | "adopt_receipt" | "dispatch_uncertain",
  ): Promise<RunClaimResult<ApplyRun>> {
    const expectedHeartbeatAt = applyRun.heartbeatAt ?? null;
    const running: ApplyRun = {
      ...applyRun,
      status: "running",
      heartbeatAt: startedAt,
      updatedAt: startedAt,
      // A takeover of an unsettled dispatch refreshes ownership while keeping
      // the original attempt's timestamps and audit trail for a later receipt.
      ...(mode === "dispatch_uncertain" ? {} : {
        startedAt: mode === "adopt_receipt" ? applyRun.startedAt ?? startedAt : startedAt,
        stateLock: stateLockEvidence(profile.stateBackend, startedAt, startedAt, "pending"),
        auditEvents: [
          ...applyRun.auditEvents,
          auditEvent(applyRun.id, mode === "adopt_receipt" ? "apply.receipt_recovery_started" : "apply.started", startedAt),
        ],
      }),
    };
    return await this.#claimRunRunning(
      "apply",
      applyRun.status,
      running,
      startedAt,
      expectedHeartbeatAt,
    );
  }

  /**
   * Fenced `→ running` claim shared by the plan / apply consumers. The CAS fires
   * only when the row is still in the expected pre-state: `queued` (the normal
   * claim) or a stale `running` (crash takeover — the pre-read in
   * {@link #shouldProcessRun} already established staleness). On a win it stamps
   * the run id as the lease fence token + the heartbeat. On a loss the row was
   * cancelled or already claimed by a sibling, so the caller skips dispatch and
   * returns the re-read current row.
   */
  async #claimRunRunning<R extends PlanRun | ApplyRun>(
    kind: "plan" | "apply",
    fromStatus: RunStatus,
    running: R,
    heartbeatAt: number,
    expectedHeartbeatAt: number | null,
  ): Promise<RunClaimResult<R>> {
    const expectFrom: RunStatus[] =
      fromStatus === "running" ? ["running"] : ["queued"];
    const leaseToken = this.#newId("runlease");
    const result = await this.#store.transitionRun({
      id: running.id,
      kind,
      expectFrom,
      run: running,
      setLeaseToken: leaseToken,
      ...(fromStatus === "running"
        ? { expectHeartbeatAt: expectedHeartbeatAt }
        : {}),
      heartbeatAt,
    });
    // First-admission latency is one sample per Run. Requeues retain createdAt;
    // measuring them again would include previous execution/retry time.
    if (
      result.won && fromStatus !== "running" &&
      running.auditEvents.filter((event) => event.type === `${kind}.started`).length === 1
    ) {
      const createdAt = running.createdAt;
      if (Number.isFinite(createdAt) && createdAt > 0) {
        await this.#recordMetric({
          name: "takosumi_run_queue_latency_seconds",
          kind: "histogram",
          value: Math.max(0, heartbeatAt - createdAt) / 1000,
          tags: {
            ...this.#metricTags,
            operation_kind:
              kind === "apply"
                ? running.operation === "destroy"
                  ? "destroy_apply"
                  : "apply"
                : "plan",
          },
          observedAtMs: heartbeatAt,
        });
      }
    }
    const run = (result.run ?? running) as R;
    return result.won ? { won: true, run, leaseToken } : { won: false, run };
  }

  async #claimRestoreRunning(
    fromStatus: RunStatus,
    running: Run,
    heartbeatAt: number,
    expectedHeartbeatAt: number | null,
  ): Promise<
    | { readonly won: true; readonly run: Run; readonly leaseToken: string }
    | { readonly won: false; readonly run: Run }
  > {
    const expectFrom: RunStatus[] =
      fromStatus === "running" ? ["running"] : ["queued"];
    const leaseToken = this.#newId("runlease");
    const result = await this.#store.transitionRun({
      id: running.id,
      kind: "restore",
      expectFrom,
      run: running,
      setLeaseToken: leaseToken,
      ...(fromStatus === "running"
        ? { expectHeartbeatAt: expectedHeartbeatAt }
        : {}),
      heartbeatAt,
    });
    const run = (result.run ?? running) as Run;
    return result.won ? { won: true, run, leaseToken } : { won: false, run };
  }

  /**
   * Re-stamps a `running` run's heartbeat (the renewal harness, around a long
   * blocking runner fetch). Lease-fenced on the run id so a stale takeover that
   * already re-claimed the row with a fresh token does NOT get its heartbeat
   * bumped by the crashed prior owner. A lost CAS is a no-op (the run moved on).
   */
  async #heartbeatRunningRun(
    kind: "plan" | "apply" | "restore",
    run: PlanRun | ApplyRun | Run,
    leaseToken: string,
  ): Promise<{ readonly won: boolean; readonly heartbeatAt: number }> {
    const now = this.#now();
    const result = await this.#store.transitionRun({
      id: run.id,
      kind,
      expectFrom: ["running"],
      expectLeaseToken: leaseToken,
      run: { ...run, heartbeatAt: now, updatedAt: now },
      heartbeatAt: now,
    });
    return { won: result.won, heartbeatAt: now };
  }

  /**
   * Runs `work` (a single long blocking external dispatch) under a renewal
   * guard:
   * every {@link RUN_RENEWAL_INTERVAL_MS} it re-stamps the run's heartbeat AND
   * renews the held lease so a sibling consumer never treats the run as crashed
   * mid-apply. A lost heartbeat CAS or non-acquired lease renewal aborts
   * immediately. A transport-unavailable probe gets one short retry only while
   * both fences retain deadline headroom; exhaustion aborts the signal passed to
   * `work`. Continuing after an ambiguous renewal failure would let a fenced-out
   * executor perform external adapter or release side effects beside its successor.
   */
  async #withRunRenewal<T>(
    kind: "plan" | "apply" | "restore",
    run: PlanRun | ApplyRun | Run,
    leaseToken: string,
    lease: LeaseHandle | undefined,
    work: (
      signal: AbortSignal,
      assertHeldLease: () => Promise<void>,
    ) => Promise<T>,
  ): Promise<T> {
    const abortController = new AbortController();
    const initialFenceAt = run.heartbeatAt ?? this.#now();
    let lastHeartbeatAt = initialFenceAt;
    let runHeartbeatDeadline = initialFenceAt + RUN_HEARTBEAT_STALE_MS;
    let capsuleLeaseDeadline = lease
      ? initialFenceAt + DEFAULT_CAPSULE_LEASE_TTL_MS
      : Number.POSITIVE_INFINITY;
    const retryDelayMs = Math.min(
      RUN_RENEWAL_TRANSPORT_RETRY_MAX_DELAY_MS,
      Math.max(1, Math.floor(Math.max(this.#runRenewalIntervalMs, 1) / 20)),
    );
    const hasRetryHeadroom = (): boolean =>
      Math.min(runHeartbeatDeadline, capsuleLeaseDeadline) - this.#now() >
      retryDelayMs;
    const failClosed = (
      target: RunRenewalTarget,
      failure: RunRenewalFailure,
      attempts: number,
      originalError?: unknown,
    ): void => {
      if (abortController.signal.aborted) return;
      const error = new RunExecutionRenewalError({
        kind,
        runId: run.id,
        target,
        failure,
        attempts,
        ...(originalError === undefined ? {} : { originalError }),
      });
      abortController.abort(error);
    };
    let activeTick: Promise<void> | undefined;
    const renewRunHeartbeat = async (): Promise<boolean> => {
      let attempts = 0;
      while (!abortController.signal.aborted) {
        attempts += 1;
        let heartbeat: { readonly won: boolean; readonly heartbeatAt: number };
        try {
          heartbeat = await this.#heartbeatRunningRun(
            kind,
            run,
            leaseToken,
          );
        } catch (error) {
          if (
            attempts <= RUN_RENEWAL_TRANSPORT_RETRY_LIMIT &&
            hasRetryHeadroom()
          ) {
            await new Promise<void>((resolve) =>
              setTimeout(resolve, retryDelayMs),
            );
            continue;
          }
          failClosed(
            "run_heartbeat",
            "unavailable",
            attempts,
            error,
          );
          return false;
        }
        if (!heartbeat.won) {
          failClosed("run_heartbeat", "lost", attempts);
          return false;
        }
        lastHeartbeatAt = heartbeat.heartbeatAt;
        runHeartbeatDeadline = lastHeartbeatAt + RUN_HEARTBEAT_STALE_MS;
        return true;
      }
      return false;
    };
    const renewCapsuleLease = async (): Promise<boolean> => {
      if (!lease) return true;
      let attempts = 0;
      while (!abortController.signal.aborted) {
        attempts += 1;
        let renewed: Awaited<ReturnType<LeaseHandle["renew"]>>;
        try {
          renewed = await lease.renew(DEFAULT_CAPSULE_LEASE_TTL_MS);
        } catch (error) {
          if (
            isRetryableCapsuleRenewalTransportError(error) &&
            attempts <= RUN_RENEWAL_TRANSPORT_RETRY_LIMIT &&
            hasRetryHeadroom()
          ) {
            await new Promise<void>((resolve) =>
              setTimeout(resolve, retryDelayMs),
            );
            continue;
          }
          failClosed("capsule_lease", "unavailable", attempts, error);
          return false;
        }
        if (!renewed.acquired) {
          failClosed("capsule_lease", "lost", attempts);
          return false;
        }
        const renewedExpiresAt = Date.parse(renewed.expiresAt);
        capsuleLeaseDeadline = Number.isFinite(renewedExpiresAt)
          ? renewedExpiresAt
          : lastHeartbeatAt + DEFAULT_CAPSULE_LEASE_TTL_MS;
        return true;
      }
      return false;
    };
    const tick = async (): Promise<void> => {
      if (abortController.signal.aborted) return;
      if (!(await renewRunHeartbeat())) return;
      await renewCapsuleLease();
    };
    const runTick = (): Promise<void> => {
      if (activeTick) return activeTick;
      const pending = tick().finally(() => {
        if (activeTick === pending) activeTick = undefined;
      });
      activeTick = pending;
      return pending;
    };
    const assertHeldLease = async (): Promise<void> => {
      await runTick();
      if (abortController.signal.aborted) throw abortController.signal.reason;
    };
    // Validate both fences immediately before the external dispatch. This closes
    // the claim-to-dispatch window instead of waiting one interval to discover a
    // takeover that already happened.
    await assertHeldLease();
    const intervalMs = this.#runRenewalIntervalMs;
    const timer =
      intervalMs > 0
        ? setInterval(() => void runTick(), intervalMs)
        : undefined;
    if (timer) {
      // Some runtimes keep the event loop alive for a pending interval; unref
      // when available so the renewal timer never blocks process exit on its own.
      (timer as { unref?: () => void }).unref?.();
    }
    let result: T | undefined;
    let workError: unknown;
    let workFailed = false;
    try {
      result = await work(abortController.signal, assertHeldLease);
    } catch (error) {
      workFailed = true;
      workError = error;
    } finally {
      if (timer) clearInterval(timer);
      if (activeTick) await activeTick;
    }
    // Revalidate after the adapter has acknowledged cancellation/completion, but
    // before callers perform any terminal ledger or follow-up side effects.
    // Restore currently commits its terminal ledger inside `work`; a post-work
    // heartbeat would correctly lose against that terminal row and falsely turn
    // a successful restore into a fence-loss failure. Plan/apply keep their
    // terminal commit outside `work`, so they receive the final guard check.
    if (kind !== "restore" && !abortController.signal.aborted) await runTick();
    if (abortController.signal.aborted) {
      const renewalError = abortController.signal.reason;
      if (renewalError instanceof RunExecutionRenewalError) {
        if (workFailed) renewalError.preserveSecondaryError(workError);
        else renewalError.preserveCompletedWork(result);
      }
      throw renewalError;
    }
    if (workFailed) throw workError;
    return result as T;
  }

  /**
   * Replaces only transient Runner grant delivery while the exact Run remains
   * claimed. The Runner ACKs after it has staged or atomically published the
   * descriptor file; an uncertain ACK aborts this attempt, never resends an
   * OpenTofu mutation. The repository still fences every private-file access.
   */
  async #withPrivateRunFileRenewal<T>(
    input: {
      readonly planRun: PlanRun;
      readonly runId: string;
      readonly ownerKind: "plan" | "apply";
      readonly leaseToken: string;
      readonly profile: RunnerProfile;
      readonly slots: InstallConfig["privateRunFiles"];
    },
    signal: AbortSignal,
    assertHeldLease: () => Promise<void>,
    work: (
      signal: AbortSignal,
      files: readonly PrivateRunFileDispatch[] | undefined,
    ) => Promise<T>,
    retainsTypedFailureReceipt?: (result: T) => boolean,
  ): Promise<T> {
    if (!input.slots?.length) return await work(signal, undefined);
    const runner = this.#runnerForProfile(input.profile);
    if (!runner.refreshPrivateRunFiles) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Runner cannot refresh private Run file grants",
        { reason: "private_run_file_refresh_unavailable" },
      );
    }
    const refreshFailure = () => new OpenTofuControllerError(
      "failed_precondition",
      "private Run file grant refresh is unavailable",
      { reason: "private_run_file_refresh_unavailable" },
    );
    await assertHeldLease();
    const initial = await this.#mintPrivateRunFileDispatch(
      input.planRun,
      input.slots,
      input.runId,
      input.leaseToken,
      input.profile,
    );
    if (!initial) throw refreshFailure();
    await assertHeldLease();
    const owner = { kind: input.ownerKind, id: input.runId } as const;
    const manifestDigest = await privateRunFileManifestDigest({
      owner,
      runnerRunId: input.runId,
      files: initial.files,
    });
    let expiresAt = initial.expiresAt;
    let sequence = 0;
    let stopped = false;
    let deliveryPending = false;
    let activeTick: Promise<void> | undefined;
    let refreshError: OpenTofuControllerError | undefined;
    const child = new AbortController();
    const abortChild = () => child.abort(signal.reason);
    signal.addEventListener("abort", abortChild, { once: true });
    if (signal.aborted) abortChild();
    const tick = async (): Promise<void> => {
      if (stopped || child.signal.aborted) return;
      try {
        const now = this.#privateRunFileGrantNow();
        if (!Number.isSafeInteger(now) || now < 0) throw refreshFailure();
        if (now >= expiresAt) throw refreshFailure();
        const lifetime = input.profile.resourceLimits?.maxRunSeconds ?? 900;
        const leadMs = Math.min(
          90_000,
          Math.floor((lifetime * 1_000 + PRIVATE_RUN_FILE_GRANT_DISPATCH_MARGIN_MS) / 2),
        );
        if (now < expiresAt - leadMs) return;
        if (sequence >= MAX_PRIVATE_RUN_FILE_ROTATIONS) throw refreshFailure();
        await assertHeldLease();
        if (stopped || child.signal.aborted) return;
        const minted = await this.#mintPrivateRunFileDispatch(
          input.planRun,
          input.slots,
          input.runId,
          input.leaseToken,
          input.profile,
        );
        if (!minted || minted.expiresAt <= expiresAt ||
          await privateRunFileManifestDigest({
            owner,
            runnerRunId: input.runId,
            files: minted.files,
          }) !== manifestDigest) throw refreshFailure();
        await assertHeldLease();
        if (stopped || child.signal.aborted) return;
        deliveryPending = true;
        try {
          await runner.refreshPrivateRunFiles!({
            kind: "takosumi.private-run-files.refresh@v1",
            owner,
            runnerRunId: input.runId,
            manifestDigest,
            sequence: sequence + 1,
            files: minted.files,
          }, { signal: child.signal });
        } finally {
          deliveryPending = false;
        }
        await assertHeldLease();
        if (stopped || child.signal.aborted) return;
        sequence += 1;
        expiresAt = minted.expiresAt;
      } catch {
        if (!stopped && !child.signal.aborted) {
          refreshError = refreshFailure();
          child.abort(refreshError);
        }
      }
    };
    const runTick = () => {
      if (activeTick) return;
      const pending = tick().finally(() => {
        if (activeTick === pending) activeTick = undefined;
      });
      activeTick = pending;
    };
    const interval = setInterval(runTick, this.#privateRunFileRefreshIntervalMs);
    (interval as { unref?: () => void }).unref?.();
    let result: T | undefined;
    let workError: unknown;
    try {
      result = await work(child.signal, initial.files);
    } catch (error) {
      workError = error;
    } finally {
      stopped = true;
      clearInterval(interval);
      if (activeTick) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            activeTick,
            new Promise<void>((resolve) => { timer = setTimeout(resolve, 100); }),
          ]);
        } finally {
          if (timer) clearTimeout(timer);
        }
      }
      if (deliveryPending || this.#privateRunFileGrantNow() >= expiresAt) {
        refreshError ??= refreshFailure();
      }
      if (!child.signal.aborted) child.abort(refreshFailure());
      signal.removeEventListener("abort", abortChild);
    }
    if (workError !== undefined) {
      if (refreshError && workError instanceof DOMException && workError.name === "AbortError") {
        throw refreshError;
      }
      throw workError;
    }
    if (refreshError && (result === undefined || !retainsTypedFailureReceipt?.(result))) {
      throw refreshError;
    }
    return result as T;
  }

  /**
   * A provider process cannot inherit a renewed environment variable. Keep the
   * short-lived credential alive only while this exact PlanRun or ApplyRun is executing;
   * the runner projects each value to a private file that the provider rereads.
   * This loop is subordinate to the heartbeat/lease guard and never redispatches
   * an OpenTofu mutation after a renewal failure.
   */
  async #withCredentialRenewal<T>(
    input: {
      readonly running: PlanRun | ApplyRun;
      readonly planRun: PlanRun;
      readonly profile: RunnerProfile;
      readonly credentials: RunCredentials | undefined;
      readonly phase: "plan" | "apply" | "destroy";
      readonly leaseToken: string;
    },
    signal: AbortSignal,
    assertHeldLease: () => Promise<void>,
    work: (signal: AbortSignal) => Promise<T>,
    retainsTypedFailureReceipt?: (result: T) => boolean,
  ): Promise<T> {
    const descriptors = input.credentials?.renewable ?? [];
    if (descriptors.length === 0) return await work(signal);
    const runner = this.#runnerForProfile(input.profile);
    if (
      !runner.refreshCredentials ||
      !runner.assertCredentialRefreshCapability ||
      !input.credentials?.manifestDigest
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "runner does not support renewable run credentials",
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    const manifestDigest = input.credentials.manifestDigest;
    const owner = {
      kind: input.phase === "plan" ? "plan" as const : "apply" as const,
      id: input.running.id,
    };
    const uniqueConnections = new Set(descriptors.map((item) => item.connectionId));
    if (uniqueConnections.size !== descriptors.length) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "renewable credential bindings are ambiguous",
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    const expires = new Map<string, number>();
    for (const descriptor of descriptors) {
      const pinnedMode = input.credentials.manifest.bindings.find((binding) =>
        binding.connectionId === descriptor.connectionId &&
        sameProviderSource(binding.providerSource, descriptor.providerSource)
      )?.renewableEnv;
      const selectedVersion = input.planRun.requiredProviderRequirements?.find(
        (requirement) => sameProviderSource(
          requirement.source,
          descriptor.providerSource,
        ),
      )?.version;
      if (
        !pinnedMode ||
        pinnedMode.sourceEnvName !== descriptor.sourceEnvName ||
        pinnedMode.fileEnvName !== descriptor.fileEnvName ||
        !providerVersionMeetsRuntimeInputFloor(
          selectedVersion,
          pinnedMode.minimumProviderVersion,
        )
      ) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `renewable credential provider version is not proven for ${descriptor.providerSource}; re-plan against an exact supported provider release`,
          { reason: RENEWABLE_PROVIDER_VERSION_UNPROVEN_REASON },
        );
      }
      const expiry = Date.parse(descriptor.expiresAt);
      if (!Number.isFinite(expiry) || expiry - this.#now() < 120_000) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "renewable run credential has insufficient dispatch lifetime",
          { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
        );
      }
      expires.set(descriptor.connectionId, expiry);
    }
    await runner.assertCredentialRefreshCapability({
      owner,
      runnerRunId: input.planRun.id,
    });
    // A cold runner capability probe can outlive the credential that passed
    // the first admission check. Revalidate the exact Run/lease and expiry at
    // the final pre-dispatch boundary; never start a child with an expired or
    // nearly expired bearer and hope the timer wins the race.
    await assertHeldLease();
    if (signal.aborted) throw signal.reason;
    if ([...expires.values()].some((expiry) => expiry - this.#now() < 120_000)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "renewable run credential has insufficient dispatch lifetime after runner capability probe",
        { reason: CREDENTIAL_SERVICE_UNAVAILABLE_REASON },
      );
    }

    const child = new AbortController();
    const abortChild = () => child.abort(signal.reason);
    signal.addEventListener("abort", abortChild, { once: true });
    if (signal.aborted) abortChild();
    let stopped = false;
    let sequence = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let expiryWatchdog: ReturnType<typeof setTimeout> | undefined;
    let activeTick: Promise<void> | undefined;
    let activeAuditWrite: Promise<boolean> | undefined;
    let refreshDeliveryPending = false;
    let refreshError: unknown;
    const schedule = () => {
      if (stopped || child.signal.aborted) return;
      if (timer) clearTimeout(timer);
      if (expiryWatchdog) clearTimeout(expiryWatchdog);
      const nextExpiry = Math.min(...expires.values());
      const delay = Math.max(1, nextExpiry - this.#now() - 90_000);
      timer = setTimeout(() => { activeTick = tick(); }, delay);
      (timer as { unref?: () => void }).unref?.();
      expiryWatchdog = setTimeout(() => {
        if (stopped || child.signal.aborted) return;
        refreshError = new OpenTofuControllerError(
          "failed_precondition",
          "run credential expired before renewal completed",
          { reason: CREDENTIAL_SERVICE_UNAVAILABLE_REASON },
        );
        child.abort(refreshError);
      }, Math.max(1, nextExpiry - this.#now()));
      (expiryWatchdog as { unref?: () => void }).unref?.();
    };
    const tick = async (): Promise<void> => {
      try {
        for (const descriptor of descriptors) {
          if (stopped || child.signal.aborted) return;
          if ((expires.get(descriptor.connectionId) ?? 0) - this.#now() > 90_000) {
            continue;
          }
          // The interval guard can be delayed while issuance is pending.
          // Revalidate this exact Run and Capsule lease on both sides of mint,
          // never delivering a late value after a known fence loss.
          await assertHeldLease();
          if (stopped || child.signal.aborted) return;
          const renewed = await this.#runEnv.renewRunCredential(
            input.planRun,
            input.phase,
            input.running.id,
            descriptor.connectionId,
            await credentialIssuanceAttemptRef(
              input.running.id,
              input.leaseToken,
              sequence + 1,
            ),
          );
          const newDescriptor = renewed.renewable?.[0];
          const value = renewed.env[descriptor.sourceEnvName];
          const newExpiry = Date.parse(newDescriptor?.expiresAt ?? "");
          if (
            !newDescriptor ||
            newDescriptor.providerSource !== descriptor.providerSource ||
            newDescriptor.connectionId !== descriptor.connectionId ||
            newDescriptor.sourceEnvName !== descriptor.sourceEnvName ||
            newDescriptor.fileEnvName !== descriptor.fileEnvName ||
            typeof value !== "string" ||
            !Number.isFinite(newExpiry) ||
            newExpiry - this.#now() < 120_000
          ) {
            throw new Error("renewed credential does not match the pinned binding");
          }
          await assertHeldLease();
          if (stopped || child.signal.aborted) return;
          const previousExpiresAt = new Date(expires.get(descriptor.connectionId)!).toISOString();
          const refreshSequence = ++sequence;
          refreshDeliveryPending = true;
          try {
            await runner.refreshCredentials!({
              owner,
              runnerRunId: input.planRun.id,
              manifestDigest,
              sequence: refreshSequence,
              credentials: [{ ...newDescriptor, value }],
            }, { signal: child.signal });
          } catch (error) {
            // Teardown may already have stopped the tick after the child
            // completed. A failed dispatched refresh still cannot be treated
            // as a successful Run merely because the outer catch suppresses
            // post-stop background errors.
            refreshError ??= error;
            throw error;
          } finally {
            refreshDeliveryPending = false;
          }
          const acknowledgedAt = this.#now();
          activeAuditWrite = this.#store.appendRunningRunAuditEvent({
            id: input.running.id,
            kind: owner.kind,
            workspaceId: input.running.workspaceId,
            leaseToken: input.leaseToken,
            event: {
              id: this.#newId("credential_refresh_ack"),
              type: "credential.refresh.accepted",
              at: acknowledgedAt,
              data: {
                sequence: refreshSequence,
                connectionId: descriptor.connectionId,
                provider: descriptor.providerSource,
                previousExpiresAt,
                expiresAt: newDescriptor.expiresAt,
                acknowledgedAt: new Date(acknowledgedAt).toISOString(),
              },
            },
          });
          const recorded = await activeAuditWrite;
          if (!recorded) {
            throw new OpenTofuControllerError(
              "failed_precondition",
              "run owner lost before credential refresh acknowledgement was recorded",
            );
          }
          activeAuditWrite = undefined;
          expires.set(descriptor.connectionId, newExpiry);
        }
        schedule();
      } catch (error) {
        if (!stopped && !child.signal.aborted) {
          refreshError = error;
          child.abort(error);
        }
      }
    };
    schedule();
    let result: T | undefined;
    let workError: unknown;
    try {
      result = await work(child.signal);
    } catch (error) {
      workError = error;
    } finally {
      stopped = true;
      if (timer) clearTimeout(timer);
      if (expiryWatchdog) clearTimeout(expiryWatchdog);
      // A remote issuer may finish after cancellation. Its result is fenced
      // by `stopped` above and can never be delivered to the runner. Do not
      // make teardown wait forever on an issuer that ignores cancellation.
      if (!child.signal.aborted) child.abort(new Error("run credential renewal scope closed"));
      // Pre-ACK issuer/transport work may ignore cancellation, so teardown
      // waits only briefly for it. An ACK that arrives during this window can
      // begin a durable audit write; inspect that write AFTER the wait.
      if (activeTick) {
        let boundedWait: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            activeTick,
            new Promise<void>((resolve) => {
              boundedWait = setTimeout(resolve, 100);
            }),
          ]);
        } finally {
          if (boundedWait) clearTimeout(boundedWait);
        }
      }
      if (refreshDeliveryPending) {
        // The runner may ACK after its child has already completed. A pending
        // delivery cannot be published as a successful Run with no evidence.
        refreshError ??= new OpenTofuControllerError(
          "failed_precondition",
          "credential refresh acknowledgement is unresolved after run completion",
          { reason: CREDENTIAL_SERVICE_UNAVAILABLE_REASON },
        );
      }
      if (activeAuditWrite) {
        try {
          const recorded = await activeAuditWrite;
          if (!recorded) {
            throw new OpenTofuControllerError(
              "failed_precondition",
              "run owner lost before credential refresh acknowledgement was recorded",
            );
          }
        } catch (error) {
          refreshError ??= error;
        }
      }
      signal.removeEventListener("abort", abortChild);
    }
    // The runner may throw an authoritative indeterminate/partial-state error
    // after cancellation. A background refresh failure must not erase its
    // recovery classification. Only a plain abort caused by this refresh loop
    // is reported as the refresh failure itself.
    if (workError !== undefined) {
      if (
        refreshError !== undefined &&
        workError instanceof DOMException &&
        workError.name === "AbortError"
      ) {
        throw refreshError;
      }
      throw workError;
    }
    // A runner transport can acknowledge success after the refresh loop has
    // already aborted its child. The external mutation may have happened, but
    // the credential failure means Core must keep the Run unknown rather than
    // publish a successful Plan or commit a stale Apply/Destroy projection.
    // A typed provider-failed receipt is different: its persisted partial
    // state must still reach the owning failed-mutation commit path.
    if (
      refreshError !== undefined &&
      (result === undefined || !retainsTypedFailureReceipt?.(result))
    ) throw refreshError;
    return result as T;
  }

  /**
   * Persists a run that has reached a TERMINAL status (succeeded / failed /
   * cancelled). Routed through {@link OpenTofuControlStore.transitionRun}
   * instead of a raw `put*` so the lease fence column is CLEARED on the same
   * write (a `put*` would leave a stale `lease_token` behind). Claimed Plan
   * callers supply their execution lease; unclaimed failures use the separate
   * observed-row/management CAS below. A lost CAS can return a sibling that is
   * still running, so only the winning writer may retire inputs or notify.
   */
  async #persistTerminalRun<R extends PlanRun | ApplyRun>(
    kind: "plan" | "apply",
    terminal: R,
    leaseToken: string,
  ): Promise<TerminalRunPersistResult<R>> {
    const result = await this.#store.transitionRun({
      id: terminal.id,
      kind,
      expectFrom: NON_TERMINAL_RUN_STATUSES,
      expectLeaseToken: leaseToken,
      run: terminal,
      clearLeaseToken: true,
    });
    if (result.won) await this.#afterTerminalRunWon(kind, terminal);
    return {
      won: result.won,
      run: (result.won ? terminal : (result.run ?? terminal)) as R,
    };
  }

  async #persistUnclaimedFailure<R extends PlanRun | ApplyRun | SourceSyncRun | Run>(
    kind: "plan" | "apply" | "source_sync" | "restore",
    observed: R,
    failed: R,
  ): Promise<{ readonly won: boolean; readonly run: R | undefined }> {
    const result = await this.#store.transitionRun({
      id: observed.id,
      kind,
      expectFrom: [observed.status],
      expectHeartbeatAt: observed.heartbeatAt ?? null,
      expectStartedAt: observed.startedAt ?? null,
      requireStoredManagementAuthority: true,
      run: failed,
      clearLeaseToken: true,
    });
    return { won: result.won, run: result.run as R | undefined };
  }

  async #afterTerminalRunWon(
    kind: "plan" | "apply",
    terminal: PlanRun | ApplyRun,
  ): Promise<void> {
    // Apply must reuse the exact reviewed inputs, including through approval.
    // For other Plan outcomes, cleanup belongs to the won terminal write, never
    // to a consumer's catch or its returned (possibly sibling-owned) Run.
    if (kind === "plan" && terminal.status !== "succeeded" &&
      terminal.status !== "waiting_approval") {
      try {
        await this.#store.deletePlanRunInputs(terminal.id);
      } catch {
        // Persistence has already committed. Retained inputs are cleanup debt,
        // not grounds to undo the outcome or suppress lifecycle notification.
        // Storage errors may contain sensitive material; log only the Run ID.
        log.warn("deploy_control.plan_post_commit_cleanup_failed", {
          planRunId: terminal.id,
        });
      }
    }
    await this.#notifyTerminal(terminal);
  }

  #failedRestoreRunCandidate(observed: Run, errorCode: string): Run {
    const finishedAtMs = this.#now();
    return {
      ...observed,
      status: "failed",
      heartbeatAt: finishedAtMs,
      errorCode,
      finishedAt: new Date(finishedAtMs).toISOString(),
    };
  }

  async #failUnclaimedRestoreRun(
    observed: Run,
    errorCode: string,
  ): Promise<{ readonly won: boolean; readonly run: Run | undefined }> {
    const failed = this.#failedRestoreRunCandidate(observed, errorCode);
    const result = await this.#persistUnclaimedFailure("restore", observed, failed);
    if (result.won) await this.#notifyRestore({ phase: "failed", run: failed });
    return result;
  }

  async #failRestoreRun(
    running: Run,
    leaseToken: string,
    error: unknown,
  ): Promise<Run> {
    const failed = this.#failedRestoreRunCandidate(running, runErrorCode(error, "restore_failed"));
    const result = await this.#store.transitionRun({
      id: failed.id,
      kind: "restore",
      expectFrom: NON_TERMINAL_RUN_STATUSES,
      expectLeaseToken: leaseToken,
      run: failed,
      clearLeaseToken: true,
      heartbeatAt: failed.heartbeatAt,
    });
    if (result.won) {
      await this.#notifyRestore({ phase: "failed", run: failed });
    }
    return (result.won ? failed : (result.run ?? failed)) as Run;
  }

  #failedPlanRunCandidate(
    observed: PlanRun,
    error: unknown,
  ): PlanRun {
    const now = this.#now();
    return {
      ...observed,
      status: "failed",
      diagnostics: runFailureDiagnostics(error),
      auditEvents: [
        ...observed.auditEvents,
        auditEvent(observed.id, "plan.failed", now, {
          message: errorMessage(error),
        }),
      ],
      updatedAt: now,
      finishedAt: now,
    };
  }

  async #failUnclaimedPlanRun(
    observed: PlanRun,
    error: unknown,
  ): Promise<{ readonly won: boolean; readonly run: PlanRun | undefined }> {
    const failed = this.#failedPlanRunCandidate(observed, error);
    const result = await this.#persistUnclaimedFailure("plan", observed, failed);
    if (!result.won) {
      return { won: false, run: result.run as PlanRun | undefined };
    }
    await this.#afterTerminalRunWon("plan", failed);
    await this.#recordPlanFailure(failed, error);
    return { won: true, run: failed };
  }

  async #failPlanRun(
    running: PlanRun,
    leaseToken: string,
    error: unknown,
  ): Promise<PlanRun> {
    const failed = this.#failedPlanRunCandidate(running, error);
    const persisted = await this.#persistTerminalRun(
      "plan",
      failed,
      leaseToken,
    );
    if (!persisted.won) return persisted.run;
    await this.#recordPlanFailure(failed, error);
    return failed;
  }

  async #recordPlanFailure(failed: PlanRun, error: unknown): Promise<void> {
    await this.#recordDeployOperationMetric({
      run: failed,
      operationKind: "plan",
      status: "failed",
    });
    // Activity (§27 / §34): a plan / destroy_plan reached a failed terminal
    // state. Public-safe metadata only — a compact error CODE (never the raw
    // diagnostic message), the run phase, and the targeted Capsule id.
    await this.#recordActivity({
      workspaceId: failed.workspaceId,
      action: "run.failed",
      targetType: "run",
      targetId: failed.id,
      runId: failed.id,
      metadata: {
        phase: failed.driftCheck === true ? "drift_check" : "plan",
        operation: failed.operation,
        errorCode: runErrorCode(error, "plan_failed"),
        ...(failed.capsuleId ? { capsuleId: failed.capsuleId } : {}),
      },
    });
  }

  async #requeuePlanRunAfterRunnerInfrastructureError(
    running: PlanRun,
    leaseToken: string | undefined,
    error: unknown,
  ): Promise<PlanRun | undefined> {
    const now = this.#now();
    const retryEvent =
      running.operation === "destroy"
        ? "destroy_plan.retry_scheduled"
        : "plan.retry_scheduled";
    const queued: PlanRun = {
      ...running,
      status: "queued",
      heartbeatAt: undefined,
      diagnostics: undefined,
      auditEvents: [
        ...running.auditEvents,
        auditEvent(running.id, retryEvent, now, {
          reason: "runner_infrastructure_error",
          errorCode: runErrorCode(error, "runner_infrastructure_error"),
        }),
      ],
      updatedAt: now,
      finishedAt: undefined,
    };
    const result = await this.#store.transitionRun({
      id: running.id,
      kind: "plan",
      expectFrom: ["running"],
      ...(leaseToken ? { expectLeaseToken: leaseToken } : {}),
      run: queued,
      clearLeaseToken: true,
      clearHeartbeat: true,
    });
    if (!result.won) return undefined;
    await this.#recordDeployOperationMetric({
      run: queued,
      operationKind: "plan",
      status: "queued",
    });
    await this.#recordActivity({
      workspaceId: queued.workspaceId,
      action: "run.retry_scheduled",
      targetType: "run",
      targetId: queued.id,
      runId: queued.id,
      metadata: {
        phase:
          queued.driftCheck === true
            ? "drift_check"
            : queued.operation === "destroy"
              ? "destroy_plan"
              : "plan",
        operation: queued.operation,
        errorCode: runErrorCode(error, "runner_infrastructure_error"),
        ...(queued.capsuleId ? { capsuleId: queued.capsuleId } : {}),
      },
    });
    await this.#enqueueRequeuedRun("plan", queued);
    return result.run as PlanRun;
  }

  #failedApplyRunCandidate(
    running: ApplyRun,
    stateBackend: ApplyRun["stateBackend"],
    startedAt: number,
    eventType: "apply.failed" | "destroy.failed",
    error: unknown,
    providerDispatched = false,
    lifecycleActionDispatched = false,
    lifecycleOutcome?: LifecycleActionOutcome,
  ): ApplyRun {
    const now = this.#now();
    const refusal = scheduledUninstallRefusal(error);
    return {
      ...running,
      status: "failed",
      stateLock: stateLockEvidence(
        stateBackend,
        startedAt,
        now,
        "recorded",
      ),
      diagnostics: runFailureDiagnostics(error),
      auditEvents: [
        ...running.auditEvents,
        ...(refusal ? [auditEvent(running.id, "uninstall.authorization_refused", refusal.rejectedAt, {
          reason: refusal.reason,
          actor: "system:scheduled-uninstall",
          ...(refusal.requesterSubject ? { requesterSubject: refusal.requesterSubject } : {}),
        }, "system:scheduled-uninstall")] : []),
        ...(lifecycleOutcome
          ? [
              auditEvent(
                running.id,
                `lifecycle_action.${lifecycleOutcome.phase}.${lifecycleOutcome.activityStatus}`,
                now,
                {
                  phase: lifecycleOutcome.phase,
                  status: lifecycleOutcome.reportedStatus,
                  commandCount: lifecycleOutcome.commandCount,
                  actionDispatched: lifecycleOutcome.actionDispatched,
                },
              ),
            ]
          : []),
        auditEvent(running.id, eventType, now, {
          message: errorMessage(error),
          providerDispatched,
          ...(lifecycleActionDispatched
            ? { lifecycleActionDispatched: true }
            : {}),
          ...(lifecycleOutcome
            ? {
                lifecycleActionPhase: lifecycleOutcome.phase,
                lifecycleActionStatus: lifecycleOutcome.reportedStatus,
                lifecycleActionCommandCount: lifecycleOutcome.commandCount,
              }
            : {}),
        }),
      ],
      updatedAt: now,
      finishedAt: now,
    };
  }

  async #failUnclaimedApplyRun(
    observed: ApplyRun,
    error: unknown,
  ): Promise<{ readonly won: boolean; readonly run: ApplyRun | undefined }> {
    const startedAt = observed.startedAt ?? observed.createdAt;
    const eventType = observed.operation === "destroy" ? "destroy.failed" : "apply.failed";
    let failed = this.#failedApplyRunCandidate(
      observed, observed.stateBackend, startedAt, eventType, error,
    );
    if (failed.operation === "destroy" && failed.finishedAt !== undefined) {
      // Freeze authenticated, confirmed work before the terminal CAS. The
      // intent is committed only by its winner; a stale DLQ must never occupy
      // the usage key while another attempt is still executing.
      const durationMs = await this.#destroyRunnerMinuteDuration({
        run: failed,
        finishedAt: failed.finishedAt,
        current: "none",
        requirePriorInputs: true,
      });
      if (durationMs !== undefined && durationMs > 0) {
        failed = {
          ...failed,
          auditEvents: [
            ...failed.auditEvents,
            auditEvent(failed.id, APPLY_RUNNER_USAGE_PENDING_EVENT, failed.finishedAt, { durationMs }),
          ],
        };
      }
    }
    const result = await this.#persistUnclaimedFailure("apply", observed, failed);
    if (!result.won) return result;
    await this.#afterTerminalRunWon("apply", failed);
    await this.#recordApplyFailure(failed, startedAt, eventType, error);
    return { won: true, run: await this.#finalizeRunnerUsage(failed) };
  }

  async #failApplyRun(
    running: ApplyRun,
    leaseToken: string,
    profile: RunnerProfile,
    startedAt: number,
    eventType: "apply.failed" | "destroy.failed",
    error: unknown,
    providerDispatched = false,
    lifecycleActionDispatched = false,
    lifecycleOutcome?: LifecycleActionOutcome,
    initialCreate?: { readonly planRun: PlanRun; readonly plannedCapsule: Capsule | undefined },
  ): Promise<ApplyRun> {
    const failed = this.#failedApplyRunCandidate(
      running, profile.stateBackend, startedAt, eventType, error,
      providerDispatched, lifecycleActionDispatched, lifecycleOutcome,
    );
    const initialFailure = await this.#persistIndeterminateInitialCreateFailure({
      failed, leaseToken, error, providerDispatched, initialCreate,
    });
    const persisted = initialFailure ?? await this.#persistTerminalRun(
      "apply", failed, leaseToken,
    );
    if (initialFailure?.won) await this.#afterTerminalRunWon("apply", failed);
    if (!persisted.won) return persisted.run;
    await this.#recordApplyFailure(failed, startedAt, eventType, error);
    return failed;
  }

  /** Keep an initial unknown mutation recoverable without asserting an outcome. */
  async #persistIndeterminateInitialCreateFailure(input: {
    readonly failed: ApplyRun;
    readonly leaseToken: string;
    readonly error: unknown;
    readonly providerDispatched: boolean;
    readonly initialCreate: { readonly planRun: PlanRun; readonly plannedCapsule: Capsule | undefined } | undefined;
  }): Promise<TerminalRunPersistResult<ApplyRun> | undefined> {
    const { failed, error, initialCreate } = input;
    const plan = initialCreate?.planRun;
    const planned = initialCreate?.plannedCapsule;
    if (!input.providerDispatched || !(error instanceof OpenTofuRunnerExecutionError) ||
      error.reason !== "runner_mutation_indeterminate" ||
      !plan || !planned || plan.operation !== "create" || failed.operation !== "create" ||
      plan.baseStateGeneration !== 0 || plan.capsuleCurrentStateVersionId != null ||
      planned.status !== "pending" || planned.currentStateGeneration !== 0 ||
      planned.currentStateVersionId !== undefined || planned.currentOutputId !== undefined ||
      failed.capsuleId !== planned.id || failed.workspaceId !== planned.workspaceId) return undefined;
    let current: Capsule;
    try {
      current = await this.#requireCurrentPlannedCapsule(plan);
      if (current.status !== "pending" || current.currentStateGeneration !== 0 ||
        current.currentStateVersionId !== undefined || current.currentOutputId !== undefined ||
        !await this.#queuedRunHasCurrentManagementAuthority({ id: failed.id, workspaceId: failed.workspaceId, kind: "apply" })) return undefined;
    } catch {
      // Optional projection reads must not replace or prevent the original
      // failure's existing same-lease terminal CAS.
      return undefined;
    }
    let committed: Awaited<ReturnType<OpenTofuControlStore["commitRunState"]>>;
    try {
      // This existing unit fences the Run lease and unchanged Capsule cursor /
      // status. No state, Output, execution receipt or provider-failure result
      // is invented. The Plan marker consumes this attempt, not its success.
      committed = await this.#store.commitRunState({
        capsulePatch: { id: planned.id, patch: { status: "error", updatedAt: new Date(failed.finishedAt!).toISOString() },
          guard: { currentStateVersionId: undefined, status: "pending" } },
        applyRunTerminal: failed,
        applyRunLeaseToken: input.leaseToken,
        planRunApplied: { ...plan, appliedApplyRunId: failed.id, updatedAt: failed.updatedAt },
      });
    } catch {
      // The atomic write may have committed before its response was lost.
      // The original terminal CAS below uses the same Run/lease and therefore
      // adopts a terminal winner without changing its outcome or Capsule.
      return undefined;
    }
    return !committed.applyRunLeaseLost && committed.capsule
      ? { won: true, run: failed } : undefined;
  }

  async #recordApplyFailure(
    failed: ApplyRun,
    startedAt: number,
    eventType: "apply.failed" | "destroy.failed",
    error: unknown,
  ): Promise<void> {
    await this.#recordDeployOperationMetric({
      run: failed,
      operationKind: eventType === "destroy.failed" ? "destroy_apply" : "apply",
      status: "failed",
      startedAt,
      finishedAt: failed.finishedAt,
      recordApplyDuration: true,
    });
    // Activity (§27 / §34): an apply / destroy_apply reached a failed terminal
    // state. Public-safe metadata only — a compact error CODE (never the raw
    // diagnostic message), the run phase, and the targeted Capsule id.
    await this.#recordActivity({
      workspaceId: failed.workspaceId,
      action: "run.failed",
      targetType: "run",
      targetId: failed.id,
      runId: failed.id,
      metadata: {
        phase: eventType === "destroy.failed" ? "destroy_apply" : "apply",
        operation: failed.operation,
        errorCode: runErrorCode(
          error,
          eventType === "destroy.failed" ? "destroy_failed" : "apply_failed",
        ),
        ...(failed.capsuleId ? { capsuleId: failed.capsuleId } : {}),
      },
    });
  }

  async #completeApplyRunAsIdempotentReplay(input: {
    readonly running: ApplyRun;
    readonly planRun: PlanRun;
    readonly profile: RunnerProfile;
    readonly startedAt: number;
    readonly leaseToken: string;
    readonly existingApplyRunId: string;
  }): Promise<ApplyRunExecutionResponse> {
    const existing = await this.#store.getApplyRun(input.existingApplyRunId);
    if (!existing || existing.status !== "succeeded") {
      const failed = await this.#failApplyRun(
        input.running,
        input.leaseToken,
        input.profile,
        input.startedAt,
        "apply.failed",
        new OpenTofuControllerError(
          "failed_precondition",
          `plan run ${input.planRun.id} was marked applied, but apply run ${input.existingApplyRunId} is not available as a succeeded run`,
        ),
      );
      return { applyRun: failed };
    }
    const now = this.#now();
    const replayed: ApplyRun = {
      ...input.running,
      ...(existing.capsuleId
        ? {
            capsuleId: existing.capsuleId,
          }
        : {}),
      ...(existing.stateVersionId
        ? { stateVersionId: existing.stateVersionId }
        : {}),
      ...(existing.outputId ? { outputId: existing.outputId } : {}),
      status: "succeeded",
      stateLock:
        existing.stateLock ??
        stateLockEvidence(
          input.profile.stateBackend,
          input.startedAt,
          now,
          "recorded",
        ),
      ...(existing.providerResolutions
        ? { providerResolutions: existing.providerResolutions }
        : {}),
      auditEvents: [
        ...input.running.auditEvents,
        auditEvent(input.running.id, "apply.idempotent_replay", now, {
          planRunId: input.planRun.id,
          existingApplyRunId: input.existingApplyRunId,
          ...(existing.stateVersionId
            ? { stateVersionId: existing.stateVersionId }
            : {}),
        }),
      ],
      updatedAt: now,
      finishedAt: now,
      heartbeatAt: now,
    };
    const persisted = await this.#persistTerminalRun(
      "apply",
      replayed,
      input.leaseToken,
    );
    const applyRun = persisted.run;
    if (persisted.won) {
      await this.#recordActivity({
        workspaceId: applyRun.workspaceId,
        action: "run.idempotent_replay",
        targetType: "run",
        targetId: applyRun.id,
        runId: applyRun.id,
        metadata: {
          phase: applyRun.operation === "destroy" ? "destroy_apply" : "apply",
          operation: applyRun.operation,
          existingApplyRunId: input.existingApplyRunId,
          ...(applyRun.capsuleId ? { capsuleId: applyRun.capsuleId } : {}),
        },
      });
    }
    const response = await this.getApplyRun(applyRun.id);
    return {
      ...response,
      [APPLY_MATERIALIZATION_SOURCE_RUN_ID]: input.existingApplyRunId,
    };
  }

  async #requeueApplyRunAfterRunnerInfrastructureError(
    running: ApplyRun,
    leaseToken: string | undefined,
    profile: RunnerProfile,
    startedAt: number,
    error: unknown,
    operationKind: "apply" | "destroy_apply" = "apply",
  ): Promise<ApplyRun | undefined> {
    const now = this.#now();
    const phase = operationKind === "destroy_apply" ? "destroy_apply" : "apply";
    const queued: ApplyRun = {
      ...running,
      status: "queued",
      stateLock: stateLockEvidence(
        profile.stateBackend,
        startedAt,
        now,
        "recorded",
      ),
      heartbeatAt: undefined,
      diagnostics: undefined,
      auditEvents: [
        ...running.auditEvents,
        auditEvent(
          running.id,
          operationKind === "destroy_apply"
            ? "destroy.retry_scheduled"
            : "apply.retry_scheduled",
          now,
          {
            reason: "runner_infrastructure_error",
            errorCode: runErrorCode(error, "runner_infrastructure_error"),
          },
        ),
      ],
      updatedAt: now,
      finishedAt: undefined,
    };
    const result = await this.#store.transitionRun({
      id: running.id,
      kind: "apply",
      expectFrom: ["running"],
      ...(leaseToken ? { expectLeaseToken: leaseToken } : {}),
      run: queued,
      clearLeaseToken: true,
      clearHeartbeat: true,
    });
    if (!result.won) return undefined;
    await this.#recordDeployOperationMetric({
      run: queued,
      operationKind,
      status: "queued",
      startedAt,
      finishedAt: now,
      recordApplyDuration: true,
    });
    await this.#recordActivity({
      workspaceId: queued.workspaceId,
      action: "run.retry_scheduled",
      targetType: "run",
      targetId: queued.id,
      runId: queued.id,
      metadata: {
        phase,
        operation: queued.operation,
        errorCode: runErrorCode(error, "runner_infrastructure_error"),
        ...(queued.capsuleId ? { capsuleId: queued.capsuleId } : {}),
      },
    });
    await this.#enqueueRequeuedRun("apply", queued);
    return result.run as ApplyRun;
  }

  async #requeueApplyRunAfterArtifactLedgerTailError(
    running: ApplyRun,
    leaseToken: string | undefined,
    profile: RunnerProfile,
    startedAt: number,
    operationKind: "apply" | "destroy_apply",
  ): Promise<ApplyRun | undefined> {
    const now = this.#now();
    const queued: ApplyRun = {
      ...running,
      status: "queued",
      stateLock: stateLockEvidence(
        profile.stateBackend,
        startedAt,
        now,
        "recorded",
      ),
      heartbeatAt: undefined,
      diagnostics: undefined,
      auditEvents: [
        ...running.auditEvents,
        auditEvent(
          running.id,
          operationKind === "destroy_apply"
            ? "destroy.artifact_ledger_retry_scheduled"
            : "apply.artifact_ledger_retry_scheduled",
          now,
          { reason: "artifact_ledger_tail_ambiguous" },
        ),
      ],
      updatedAt: now,
      finishedAt: undefined,
    };
    const result = await this.#store.transitionRun({
      id: running.id,
      kind: "apply",
      expectFrom: ["running"],
      ...(leaseToken ? { expectLeaseToken: leaseToken } : {}),
      run: queued,
      clearLeaseToken: true,
      clearHeartbeat: true,
    });
    if (!result.won) {
      return (result.run as ApplyRun | undefined) ??
        (await this.#store.getApplyRun(running.id));
    }
    const requeued = result.run as ApplyRun;
    await this.#recordDeployOperationMetric({
      run: requeued,
      operationKind,
      status: "queued",
      startedAt,
      finishedAt: now,
      recordApplyDuration: true,
    });
    await this.#recordActivity({
      workspaceId: requeued.workspaceId,
      action: "run.artifact_ledger_retry_scheduled",
      targetType: "run",
      targetId: requeued.id,
      runId: requeued.id,
      metadata: {
        phase: operationKind,
        operation: requeued.operation,
        reason: "artifact_ledger_tail_ambiguous",
        ...(requeued.capsuleId ? { capsuleId: requeued.capsuleId } : {}),
      },
    });
    // An inline dispatcher would recursively wait on the execution lease still
    // held by this attempt. External queue owners can accept the retry now;
    // inline callers observe `queued` and explicitly drive it after return.
    if (this.#enqueueArtifactLedgerRetry) {
      await this.#enqueueRequeuedRun("apply", requeued);
    }
    return requeued;
  }

  async #enqueueRequeuedRun(
    action: "plan" | "apply",
    run: PlanRun | ApplyRun,
  ): Promise<void> {
    try {
      await this.#enqueueRun({
        action,
        runId: run.id,
        workspaceId: run.workspaceId ?? run.workspaceId,
        cause: "controller_retry",
      });
    } catch (error) {
      log.warn("deploy_control.retry_enqueue_failed", {
        action,
        runId: run.id,
        error: errorMessage(error),
      });
    }
  }

  async #executePlan(
    running: PlanRun,
    leaseToken: string,
    profile: RunnerProfile,
    variables: Readonly<Record<string, JsonValue>>,
    runEnvironment: ResolvedRunEnvironment,
    dispatch: RunModuleDispatch,
    preDispatchTimings: {
      readonly preClaimPreparationMs: number;
      readonly claimMs: number;
      readonly resolveRunEnvironmentMs: number;
      readonly providerBindingResolutionMs: number;
      readonly credentialMintMs: number;
      readonly brokerBindingResolutionMs: number;
      readonly brokerPrePolicyMs: number;
      readonly brokerRuntimeInputsMs: number;
      readonly vaultMintMs: number;
      readonly credentialValidationMs: number;
      readonly postMintPolicyAuditMs: number;
    },
    deadlineAt?: number,
  ): Promise<PlanRun> {
    try {
      const dispatchPreparationStartedAt = performance.now();
      const effectiveRunning = running;
      const effectiveRunEnvironment = runEnvironment;
      // A plan restores against the CURRENT generation
      // (`baseStateGeneration`). Empty for runs without capsule context.
      const envDispatch = await this.#verification.executionDispatch(
        running,
        running.baseStateGeneration ?? 0,
        dispatch.stateAdoption,
        dispatch.priorState,
      );
      const planPolicy = await this.#policyForPlanRun(running);
      const providerInstallationPolicy =
        planPolicy?.providerInstallation?.requireMirror === true
          ? { requireMirror: true }
          : undefined;
      const scopeSelectors = planScopeSelectors(planPolicy?.scopeBoundary);
      const requiredOutputNames = effectiveRunning.operation !== "destroy" &&
          !effectiveRunning.refreshOnly && !effectiveRunning.driftCheck &&
          !dispatch.generatedRoot
        ? [...new Set(Object.values(dispatch.outputAllowlist ?? {}).flatMap(
            (entry) => entry.required && !entry.sensitive ? [entry.from] : [],
          ))].sort()
        : [];
      const runner = this.#runnerForProfile(profile);
      let runnerPlanMs = 0;
      const dispatchPlan = async (
        environment: ResolvedRunEnvironment,
        signal: AbortSignal,
        privateRunFiles: readonly PrivateRunFileDispatch[] | undefined,
      ) => {
        const job = {
          planRun: effectiveRunning,
          runnerProfile: profile,
          variables,
          ...(providerInstallationPolicy
            ? { providerInstallationPolicy }
            : {}),
          ...(scopeSelectors.length > 0 ? { scopeSelectors } : {}),
          ...(requiredOutputNames.length > 0 ? { requiredOutputNames } : {}),
          // Capsules use a generated root only when explicit provider configuration
          // requires a child-module wrapper.
          ...(dispatch.generatedRoot
            ? { generatedRoot: dispatch.generatedRoot }
            : {}),
          ...(dispatch.operatorModule
            ? {
                operatorModule: dispatch.operatorModule,
                legacySourcelessDestroyRecovery: true as const,
              }
            : {}),
          ...(dispatch.sourceBuild
            ? { sourceBuild: dispatch.sourceBuild }
            : {}),
          ...((dispatch.workspaceOutputAllowlist ?? dispatch.outputAllowlist)
            ? {
                outputAllowlist:
                  dispatch.workspaceOutputAllowlist ??
                  dispatch.outputAllowlist,
              }
            : {}),
          // M2 env dispatch (state scope + source archive). Absent without env ctx.
          ...(envDispatch.stateScope
            ? { stateScope: envDispatch.stateScope }
            : {}),
          ...(envDispatch.stateAdoption
            ? { stateAdoption: envDispatch.stateAdoption }
            : {}),
          ...(envDispatch.sourceArchive
            ? { sourceArchive: envDispatch.sourceArchive }
            : {}),
          // Dispatch-only: the minted env never lands on the persisted run.
          ...(environment.credentials
            ? { credentials: environment.credentials }
            : {}),
          ...(privateRunFiles ? { privateRunFiles } : {}),
        };
        const runnerPlanStartedAt = performance.now();
        try {
          return await runner.plan(job, runnerExecutionControl(signal, deadlineAt, { runId: effectiveRunning.id, leaseToken }));
        } finally {
          runnerPlanMs = finiteElapsedMs(runnerPlanStartedAt, performance.now());
        }
      };
      const dispatchPreparationMs = finiteElapsedMs(
        dispatchPreparationStartedAt,
        performance.now(),
      );
      const renewalStartedAt = performance.now();
      const result = await this.#withRunRenewal(
        "plan",
        effectiveRunning,
        leaseToken,
        undefined,
        (signal, assertHeldLease) =>
          this.#withPrivateRunFileRenewal(
            {
              planRun: effectiveRunning,
              runId: effectiveRunning.id,
              ownerKind: "plan",
              leaseToken,
              profile,
              slots: dispatch.privateRunFileSlots,
            },
            signal,
            assertHeldLease,
            (privateFileSignal, privateRunFiles) =>
              this.#withCredentialRenewal(
                {
                  running: effectiveRunning,
                  planRun: effectiveRunning,
                  profile,
                  credentials: effectiveRunEnvironment.credentials,
                  phase: "plan",
                  leaseToken,
                },
                privateFileSignal,
                assertHeldLease,
                (credentialSignal) =>
                  dispatchPlan(effectiveRunEnvironment, credentialSignal, privateRunFiles),
              ),
          ),
      );
      const withRunRenewalMs = finiteElapsedMs(
        renewalStartedAt,
        performance.now(),
      );
      const coreTimings = {
        preClaimPreparationMs: preDispatchTimings.preClaimPreparationMs,
        claimMs: preDispatchTimings.claimMs,
        resolveRunEnvironmentMs: preDispatchTimings.resolveRunEnvironmentMs,
        providerBindingResolutionMs:
          preDispatchTimings.providerBindingResolutionMs,
        credentialMintMs: preDispatchTimings.credentialMintMs,
        brokerBindingResolutionMs:
          preDispatchTimings.brokerBindingResolutionMs,
        brokerPrePolicyMs: preDispatchTimings.brokerPrePolicyMs,
        brokerRuntimeInputsMs: preDispatchTimings.brokerRuntimeInputsMs,
        vaultMintMs: preDispatchTimings.vaultMintMs,
        credentialValidationMs: preDispatchTimings.credentialValidationMs,
        postMintPolicyAuditMs: preDispatchTimings.postMintPolicyAuditMs,
        dispatchPreparationMs,
        renewalOutsideRunnerMs: Math.max(0, withRunRenewalMs - runnerPlanMs),
        runnerPlanMs,
      };
      const now = this.#now();
      const verdict = await this.#evaluatePlanCompletion({
        running: effectiveRunning,
        profile,
        result,
        now,
      });
      const completed = this.#buildCompletedPlanRun({
        running: effectiveRunning,
        result,
        verdict,
        now,
        coreTimings,
      });
      // plan→apply TOCTOU pin (S2): hash the resolved provider env bindings this
      // plan was reviewed against onto the plan (capsule-context runs only),
      // so the apply mint can assert nothing was swapped between plan and apply.
      const verified = await this.#pinResolvedBindingsDigest(completed);
      const updated = isEligibleAutomaticPlan(verified) && verified.appliedApplyRunId === undefined
        ? { ...verified, pendingAutoApplyRunId: this.#newId("apply") }
        : verified;
      // Terminal write of the running plan (succeeded / waiting_approval /
      // failed): route through the fenced transition so the lease fence column is
      // cleared on the same write (a raw put* would leave a stale lease_token on
      // the terminal row).
      const persisted = await this.#persistTerminalRun(
        "plan",
        updated,
        leaseToken,
      );
      if (!persisted.won) return persisted.run;
      // The Plan now waits for an explicit approval (a destroy parks in
      // waiting_approval; a delete/replace Plan is succeeded with
      // requiresApproval). Recorded once, by the writer that won.
      if (planRunAwaitsApproval(updated)) {
        await this.#recordActivity({
          workspaceId: updated.workspaceId,
          action: "run.approval_required",
          targetType: "run",
          targetId: updated.id,
          runId: updated.id,
          metadata: {
            capsuleId: updated.capsuleId,
            operation: updated.operation,
          },
        });
      }
      await this.#recordRunnerMinuteUsage({
        workspaceId: updated.workspaceId ?? updated.workspaceId,
        runId: updated.id,
        capsuleId: updated.capsuleId,
        startedAt: effectiveRunning.startedAt,
        finishedAt: now,
      });
      await this.#recordDeployOperationMetric({
        run: updated,
        operationKind: "plan",
        status: updated.status,
      });
      // Drift check (§19 drift_check; Phase 8): resource changes are available
      // only in the runner result and are intentionally not persisted on the
      // PlanRun. Emit the sanitized aggregate Activity here while the plan JSON
      // projection is still in scope.
      if (updated.driftCheck === true && updated.status === "succeeded") {
        await this.#drift.recordDriftDetected(
          updated,
          result.planResourceChanges ?? [],
        );
      }
      return updated;
    } catch (error) {
      if (isRetryableRunnerInfrastructureError(error)) {
        const retryEvent =
          running.operation === "destroy"
            ? "destroy_plan.retry_scheduled"
            : "plan.retry_scheduled";
        if (
          runnerInfrastructureRetryCount(running, [retryEvent]) >=
          RUNNER_INFRASTRUCTURE_RETRY_LIMIT
        ) {
          return await this.#failPlanRun(
            running,
            leaseToken,
            runnerInfrastructureRetryExhaustedError(
              running.operation === "destroy" ? "destroy_plan" : "plan",
            ),
          );
        }
        const queued = await this.#requeuePlanRunAfterRunnerInfrastructureError(
          running,
          leaseToken,
          error,
        );
        if (queued) {
          throw new OpenTofuControllerError(
            "failed_precondition",
            `retryable_runner_infrastructure_error: plan run ${queued.id} requeued after runner infrastructure failure`,
            { reason: RUNNER_INFRASTRUCTURE_REQUEUED_REASON },
          );
        }
      }
      return await this.#failPlanRun(running, leaseToken, error);
    }
  }

  /**
   * Composes every plan policy layer (profile gate + §25 layered + Capsule
   * compatibility + billing reservation) into the completed policy verdict for a
   * plan run. Returns the observed providers, each layer's result, the merged
   * pass/blocked policy, its digest, and the §25 approval flag.
   */
  async #evaluatePlanCompletion(input: {
    readonly running: PlanRun;
    readonly profile: RunnerProfile;
    readonly result: OpenTofuPlanResult;
    readonly now: number;
  }): Promise<PlanCompletionVerdict> {
    const { running, profile, result, now } = input;
    const requiredProviders = normalizeProviders(
      result.requiredProviders ?? running.requiredProviders,
    );
    if (
      result.requiredProviders !== undefined &&
      JSON.stringify(requiredProviders) !==
        JSON.stringify(normalizeProviders(running.requiredProviders))
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "runner requiredProviders do not match the compatibility-reviewed provider packages",
      );
    }
    if (running.requiredProviderRequirements !== undefined) {
      requiredProviderRequirementsForNewPlan(
        requiredProviders,
        running.requiredProviderRequirements,
      );
    }
    assertProviderLockArtifactContinuity(
      running.id,
      requiredProviders,
      result.providerLockDigest,
      result.providerLockArtifact,
    );
    // Re-evaluate against the SAME provider-free allowance as the create gate:
    // a provider-free Capsule that observes zero providers at
    // plan time stays passed instead of tripping the "providers before init"
    // gate. This is derived from the recorded Capsule run.
    const policy = evaluatePolicy({
      profile,
      requiredProviders,
      checkedAt: now,
      ...(this.#planAllowsNoProviders(running)
        ? { allowNoProviders: true }
        : {}),
    });
    // Layered plan-JSON policy (§25). When the runner returned resource
    // changes, evaluate the resource-type allowlist (layer 5) and the action
    // policy (layer 7) over them for all runs. Capsule runs use the DB-owned
    // Workspace/InstallConfig policy resolved through installConfigId;
    //   - raw `/internal/v1/plan-runs` runs without capsule context keep today's
    //     behavior (no allowlist source -> no resource enforcement).
    // A disallowed resource type DENIES the plan; a delete/replace marks it
    // requiresApproval (parked waiting_approval until approved).
    const layered = await this.#evaluatePlanPolicy(running, result);
    const blockedByLayeredPolicy = [
      ...(layered.provider?.reasons ?? []),
      ...(layered.resource?.reasons ?? []),
      ...(layered.scope?.reasons ?? []),
      ...(layered.quota?.reasons ?? []),
      ...(layered.providerLockfile?.reasons ?? []),
      ...(layered.providerInstallation?.reasons ?? []),
    ];
    const runPolicy = await this.#policyForPlanRun(running);
    const compatibilityPolicy = await this.#evaluateCapsuleCompatibilityPolicy({
      planRunId: running.id,
      operation: running.operation,
      ...(running.compatibilityReportId
        ? { compatibilityReportId: running.compatibilityReportId }
        : {}),
      ...(running.sourceSnapshotId
        ? { sourceSnapshotId: running.sourceSnapshotId }
        : {}),
      ...(runPolicy ? { policy: runPolicy } : {}),
    });
    const billingPolicy = await this.#billing.evaluatePlanBilling({
      planRun: running,
      result,
      now,
      policyPassedBeforeBilling:
        policy.status === "passed" &&
        blockedByLayeredPolicy.length === 0 &&
        compatibilityPolicy.reasons.length === 0,
    });
    const passedPolicy =
      policy.status === "passed" &&
      blockedByLayeredPolicy.length === 0 &&
      compatibilityPolicy.reasons.length === 0 &&
      billingPolicy.reasons.length === 0;
    const completedPolicy = passedPolicy
      ? policy
      : {
          status: "blocked" as const,
          reasons: [
            ...policy.reasons,
            ...blockedByLayeredPolicy,
            ...compatibilityPolicy.reasons,
            ...billingPolicy.reasons,
          ],
          checkedAt: now,
        };
    const policyDecisionDigest = await stableJsonDigest(completedPolicy);
    // §25 action policy: any delete/replace requires approval before apply.
    // Recorded so the §19 Run projection parks the succeeded plan
    // `waiting_approval`. Destroy plans are always-approval independently
    // (RunQueryService.planAwaitsApproval), so they need no field. A drift_check is read-only
    // and can never be applied (Phase 8), so it never carries requiresApproval.
    const requiresApproval =
      running.driftCheck !== true &&
      running.refreshOnly !== true &&
      layered.action?.requiresApproval === true;
    return {
      requiredProviders,
      layered,
      compatibilityPolicy,
      billingPolicy,
      passedPolicy,
      completedPolicy,
      policyDecisionDigest,
      requiresApproval,
    };
  }

  /**
   * Assembles the completed PlanRun from the runner result and the policy
   * verdict: the succeeded/blocked status, the normalized plan artifact /
   * summary, and the `plan.policy_evaluated` +
   * `plan.completed` audit events.
   */
  #buildCompletedPlanRun(input: {
    readonly running: PlanRun;
    readonly result: OpenTofuPlanResult;
    readonly verdict: PlanCompletionVerdict;
    readonly now: number;
    readonly coreTimings: CorePlanElapsedTimings;
  }): PlanRun {
    const { running, result, verdict, now } = input;
    const {
      requiredProviders,
      layered,
      compatibilityPolicy,
      billingPolicy,
      passedPolicy,
      completedPolicy,
      policyDecisionDigest,
      requiresApproval,
    } = verdict;
    // Dispatch can record value-free diagnostics before the runner starts.
    // Keep those on the terminal Run and avoid duplicating one if the runner
    // echoes it back alongside its own diagnostics.
    const diagnostics = [...(redactRunDiagnostics(running.diagnostics) ?? [])];
    for (const diagnostic of redactRunDiagnostics(result.diagnostics) ?? []) {
      if (
        !diagnostics.some(
          (existing) =>
            existing.severity === diagnostic.severity &&
            existing.code === diagnostic.code &&
            existing.message === diagnostic.message &&
            existing.detail === diagnostic.detail,
        )
      ) {
        diagnostics.push(diagnostic);
      }
    }
    const planArtifact = normalizePlanArtifact({
      artifact: result.planArtifact,
      planDigest: result.planDigest,
      now,
    });
    const summary = normalizePlanSummary(result.summary);
    // §25 approval gate as a PERSISTED status (S2): a destroy plan is always
    // two-stage — it MUST carry a recorded approval (`approveRun`) before apply —
    // so a passed destroy plan parks in the persisted `waiting_approval` status
    // instead of `succeeded` (it was previously `succeeded` + a read-time
    // derivation). An action-policy delete/replace plan keeps the persisted
    // `succeeded` status and carries its gate in `requiresApproval`, which
    // `planAwaitsApproval` (read model) and `createApplyRun` (apply gate) both
    // honour. A read-only drift_check never parks; a policy-denied plan is
    // `failed`.
    const parksForApproval =
      passedPolicy &&
      running.driftCheck !== true &&
      running.operation === "destroy";
    const completedStatus: RunStatus = passedPolicy
      ? parksForApproval
        ? "waiting_approval"
        : "succeeded"
      : "failed";
    const completedDiagnostics =
      completedStatus === "succeeded" && running.operation !== "destroy"
        ? [...diagnostics, corePlanElapsedDiagnostic(input.coreTimings)]
        : diagnostics;
    return {
      ...running,
      status: completedStatus,
      requiredProviders,
      policy: completedPolicy,
      policyDecisionDigest,
      planDigest: result.planDigest,
      planArtifact,
      ...(result.sourceCommit ? { sourceCommit: result.sourceCommit } : {}),
      ...(result.providerLockDigest
        ? { providerLockDigest: result.providerLockDigest }
        : {}),
      ...(result.providerLockArtifact !== undefined
        ? { providerLockArtifact: result.providerLockArtifact }
        : {}),
      ...(summary ? { summary } : {}),
      ...(result.planResourceChanges
        ? { planResourceChanges: result.planResourceChanges }
        : {}),
      ...(completedDiagnostics.length > 0
        ? { diagnostics: completedDiagnostics }
        : {}),
      ...(requiresApproval ? { requiresApproval: true } : {}),
      auditEvents: [
        ...running.auditEvents,
        auditEvent(running.id, "plan.policy_evaluated", now, {
          policyDecisionDigest,
          status: passedPolicy ? "passed" : "blocked",
          observedProviderCount: requiredProviders.length,
          requiresApproval,
          ...(layered.provider
            ? {
                installConfigProvidersAllowed:
                  layered.provider.denied.length === 0 &&
                  layered.provider.notAllowed.length === 0 &&
                  !layered.provider.missingProviders,
              }
            : {}),
          ...(layered.resource
            ? {
                resourceTypesAllowed: layered.resource.reasons.length === 0,
                ...(result.planResourceChanges === undefined
                  ? { planResourceChangesKnown: false }
                  : {}),
              }
            : {}),
          ...(compatibilityPolicy.audit
            ? { capsuleCompatibility: compatibilityPolicy.audit }
            : {}),
          ...(layered.providerLockfile
            ? {
                providerLockfileDigestPresent:
                  layered.providerLockfile.digestPresent,
              }
            : {}),
          ...(layered.providerInstallation
            ? {
                providerMirrorRequired:
                  layered.providerInstallation.requireMirror,
                providerMirrorPassed:
                  layered.providerInstallation.reasons.length === 0,
                providerMirrorEvidenceCount:
                  layered.providerInstallation.evidenceCount,
              }
            : {}),
          ...(layered.scope
            ? { scopeBoundaryPassed: layered.scope.outOfScope.length === 0 }
            : {}),
          ...(layered.quota
            ? { quotaPassed: layered.quota.exceeded.length === 0 }
            : {}),
          ...(billingPolicy.audit ? { billing: billingPolicy.audit } : {}),
        }),
        auditEvent(running.id, "plan.completed", now, {
          planDigest: result.planDigest,
          planArtifactDigest: planArtifact.digest,
          providerLockDigest: result.providerLockDigest ?? "",
        }),
      ],
      updatedAt: now,
      finishedAt: now,
    };
  }

  /**
   * Evaluates the layered plan-JSON policy (§25 layers 5 + 7) over the runner's
   * resource changes for ANY run that returned them:
   *   - `resource`: the resource-type allowlist verdict. The allowlist source is
   *     the recorded Workspace/InstallConfig policy. A
   *     raw `/internal/v1/plan-runs` run without capsule context has no allowlist
   *     source -> no resource enforcement.
   *   - `scope`: the §25 scope boundary using sanitized provider metadata when
   *     configured.
   *   - `action`: the §25 action policy (delete/replace requires approval).
   *   - `quota`: the §25 simple mutating-resource count quota when configured.
   * Returns empty (`undefined` fields) when the runner reported no resource
   * changes.
   */
  async #evaluatePlanPolicy(
    planRun: PlanRun,
    result: OpenTofuPlanResult,
  ): Promise<PlanPolicyLayers> {
    const changes = result.planResourceChanges;
    const policy = await this.#policyForPlanRun(planRun);
    const observedProviders = normalizeProviders(
      result.requiredProviders ?? planRun.requiredProviders,
    );
    const provider = evaluateConfiguredProviderAllowlist(
      observedProviders,
      policy,
      this.#planAllowsNoProviders(planRun),
    );
    const providerLockfile = evaluateProviderLockfilePolicy(
      result.providerLockDigest,
      policy,
      observedProviders,
    );
    const providerInstallation = evaluateProviderInstallationPolicy(
      result.providerInstallation,
      policy,
      observedProviders,
    );
    if (changes === undefined) {
      const layers = compactLayeredPolicy({
        provider,
        providerLockfile,
        providerInstallation,
      });
      // A runner that reports no resource changes at all (not an empty list)
      // leaves the resource-level layers unevaluable. Where a Capsule's policy
      // configures any of them, fail closed instead of passing the Plan as if
      // it were unconstrained.
      const capsuleRun = Boolean(
        planRun.capsuleContext?.capsuleId ?? planRun.capsuleId,
      );
      const resourcePolicyConfigured =
        policy?.allowedResourceTypes !== undefined ||
        policy?.scopeBoundary !== undefined ||
        policy?.quota !== undefined;
      if (!capsuleRun || !resourcePolicyConfigured) return layers;
      return {
        ...layers,
        resource: {
          disallowedResourceTypes: [],
          reasons: [
            "plan resource changes are unavailable, so the resource policy cannot be evaluated",
          ],
        },
      };
    }
    const action = evaluateActionPolicy(changes);
    // Enforce the composed Workspace/InstallConfig policy. An undefined
    // allowlist (or a run without
    // capsule context) means "not configured" -> no resource enforcement.
    const resource = evaluateResourceAllowlist(
      changes,
      policy?.allowedResourceTypes,
    );
    const scope = evaluateScopeBoundary(changes, policy?.scopeBoundary);
    const quota = evaluateQuotaPolicy(changes, policy?.quota);
    return {
      provider,
      providerLockfile,
      providerInstallation,
      resource,
      scope,
      action,
      quota,
    };
  }

  /**
   * Resolves the Workspace + InstallConfig policy for an capsule-context plan.
   * Workspace policy is a ceiling; InstallConfig policy can narrow it but not widen
  * it. Returns `undefined` for runs without capsule context or when the
   * Capsule / config is absent.
  */
  async #policyForPlanRun(planRun: PlanRun): Promise<PolicyConfig | undefined> {
    const capsuleId = planRun.capsuleContext?.capsuleId ?? planRun.capsuleId;
    if (!capsuleId) return undefined;
    const capsule = await this.#store.getCapsule(capsuleId);
    if (!capsule) return undefined;
    const profile = await this.#store.getRunnerProfile(planRun.runnerProfileId);
    return await this.#policyForCapsule(capsule, profile);
  }

  async #policyForCapsule(
    capsule: Capsule,
    runnerProfile?: RunnerProfile,
  ): Promise<PolicyConfig | undefined> {
    const [workspace, installConfig] = await Promise.all([
      this.#store.getWorkspace(capsule.workspaceId),
      this.#store.getInstallConfig(capsule.installConfigId),
    ]);
    return withDefaultProviderSupplyChainPolicy(
      effectiveProviderPolicy(workspace?.policy, installConfig?.policy),
      {
        providerInstallationRequireMirror:
          defaultProviderMirrorRequiredForProfile(runnerProfile),
      },
    );
  }

  async #recordRunnerMinuteUsage(input: {
    readonly workspaceId: string;
    readonly runId: string;
    readonly capsuleId?: string;
    readonly startedAt?: number;
    readonly finishedAt: number;
    readonly durationMs?: number;
  }): Promise<void> {
    if (input.startedAt === undefined && input.durationMs === undefined) return;
    const durationMs = input.durationMs ??
      Math.max(0, input.finishedAt - input.startedAt!);
    if (
      !Number.isFinite(durationMs) ||
      (input.durationMs !== undefined && durationMs <= 0)
    ) return;
    const quantity = durationMs / 60_000;
    const createdAt = new Date(input.finishedAt).toISOString();
    const rating = await this.#billing.rateUsageMeasurement({
      workspaceId: input.workspaceId,
      ...(input.capsuleId ? { capsuleId: input.capsuleId } : {}),
      runId: input.runId,
      meterId: "opentofu.runner",
      kind: "runner_minute",
      quantity,
      source: "runner",
      createdAt,
    });
    if (!rating) return;
    await this.#store.putUsageEvent({
      id: this.#newId("usage"),
      workspaceId: input.workspaceId,
      ...(input.capsuleId ? { capsuleId: input.capsuleId } : {}),
      runId: input.runId,
      kind: "runner_minute",
      quantity,
      usdMicros: rating.usdMicros,
      ratingStatus: rating.ratingStatus,
      ...(rating.payerAccountId ? { payerAccountId: rating.payerAccountId } : {}),
      source: "runner",
      idempotencyKey: `${input.runId}:runner_minute`,
      createdAt,
    });
  }

  /** Compute disjoint confirmed attempts, without queue wait. */
  async #destroyRunnerMinuteDuration(input: {
    readonly run: ApplyRun;
    readonly startedAt?: number;
    readonly finishedAt: number;
    readonly current: "execution" | "refusal" | "none";
    readonly requirePriorInputs?: boolean;
  }): Promise<number | undefined> {
    let inputs: PlanRunInputs | undefined;
    try {
      const planRun = await this.#store.getPlanRun(input.run.planRunId);
      if (
        planRun?.id === input.run.planRunId &&
        planRun.workspaceId === input.run.workspaceId
      ) inputs = await this.#requirePreparedPlanRunInputs(planRun);
    } catch (error) {
      const invalidProof = error instanceof OpenTofuControllerError &&
        isRecord(error.details) &&
        ["plan_run_inputs_missing", "plan_run_inputs_corrupt", "plan_run_inputs_unprepared"].includes(
          String(error.details.reason),
        );
      if (input.requirePriorInputs && !invalidProof) throw error;
      // This read is only needed to trust older release audit. A post-commit
      // read failure must not prevent settlement of this attempt's execution.
      log.warn("deploy_control.destroy_usage_inputs_read_failed", {
        planRunId: input.run.planRunId,
        applyRunId: input.run.id,
      });
    }
    const hasRunnerRelease = releaseActivationCommands(
      inputs?.lifecycleActions,
      "pre_destroy",
    ).some((action) => action.kind === "command" && action.executor === "runner");
    const intervals = hasRunnerRelease
      ? runnerPreDestroyReleaseIntervals(input.run)
      : { priorMs: 0, currentStart: undefined, currentReleaseMs: 0 };
    const currentMatches = input.startedAt !== undefined &&
      intervals.currentStart === input.startedAt;
    const validExecution = input.current === "execution" &&
      input.startedAt !== undefined &&
      Number.isFinite(input.startedAt) &&
      Number.isFinite(input.finishedAt) &&
      input.finishedAt >= input.startedAt;
    const currentMs = validExecution
      ? input.finishedAt - input.startedAt
      : input.current === "refusal" && currentMatches
        ? intervals.currentReleaseMs
        : 0;
    const durationMs = intervals.priorMs + currentMs;
    if (!Number.isSafeInteger(durationMs) || durationMs < 0) return undefined;
    if (durationMs === 0 && !validExecution) return undefined;
    return durationMs;
  }

  /** Settle one Run-level row from disjoint attempts, without queue wait. */
  async #recordDestroyRunnerMinuteUsage(input: {
    readonly run: ApplyRun;
    readonly startedAt?: number;
    readonly finishedAt: number;
    readonly current: "execution" | "refusal" | "none";
  }): Promise<void> {
    const durationMs = await this.#destroyRunnerMinuteDuration(input);
    if (durationMs === undefined) return;
    await this.#recordRunnerMinuteUsage({
      workspaceId: input.run.workspaceId,
      runId: input.run.id,
      capsuleId: input.run.capsuleId,
      ...(durationMs === 0 ? { startedAt: input.startedAt } : {}),
      finishedAt: input.finishedAt,
      ...(durationMs > 0 ? { durationMs } : {}),
    });
  }

  /** Replay only the measurement atomically committed by the queued failure. */
  async #finalizeRunnerUsage(run: ApplyRun): Promise<ApplyRun> {
    if (!applyRunRunnerUsagePending(run)) return run;
    const intent = run.auditEvents.findLast((event) => event.type === APPLY_RUNNER_USAGE_PENDING_EVENT);
    const durationMs = intent?.data?.durationMs;
    if (
      !intent || typeof durationMs !== "number" || !Number.isSafeInteger(durationMs) || durationMs <= 0 ||
      !Number.isSafeInteger(intent.at) || intent.at !== run.finishedAt
    ) {
      // Count failed repair observations, including repeated deliveries. Never
      // attach the malformed intent, measurement, or tenant/Run identity.
      log.warn("deploy_control.runner_usage_settlement_stuck", {
        count: 1,
        reason: "invalid_pending_intent",
      });
      await this.#recordMetric({
        name: "takosumi_runner_usage_settlement_stuck_count",
        kind: "counter",
        value: 1,
        tags: { reason: "invalid_pending_intent" },
      });
      throw new OpenTofuControllerError(
        "failed_precondition",
        "runner usage intent does not match the terminal Run",
      );
    }
    await this.#recordRunnerMinuteUsage({
      workspaceId: run.workspaceId,
      runId: run.id,
      capsuleId: run.capsuleId,
      finishedAt: intent.at,
      durationMs,
    });
    const result = await this.#store.transitionRun({
      id: run.id,
      kind: "apply",
      expectFrom: [run.status],
      expectExactRun: run,
      run: {
        ...run,
        auditEvents: [
          ...run.auditEvents,
          auditEvent(run.id, APPLY_RUNNER_USAGE_COMPLETED_EVENT, this.#now()),
        ],
      },
    });
    return (result.run as ApplyRun | undefined) ?? run;
  }

  async #recordDeployOperationMetric(input: {
    readonly run: PlanRun | ApplyRun;
    readonly operationKind: "plan" | "apply" | "destroy_apply";
    readonly status: RunStatus;
    readonly startedAt?: number;
    readonly finishedAt?: number;
    readonly recordApplyDuration?: boolean;
  }): Promise<void> {
    const tags = this.#deployMetricTags(input);
    await this.#recordMetric({
      name: "takosumi_deploy_operation_count",
      kind: "counter",
      value: 1,
      tags,
      observedAtMs: input.finishedAt,
    });
    if (
      input.recordApplyDuration === true &&
      input.startedAt !== undefined &&
      input.finishedAt !== undefined
    ) {
      await this.#recordMetric({
        name: "takosumi_apply_duration_seconds",
        kind: "histogram",
        value: Math.max(0, input.finishedAt - input.startedAt) / 1000,
        tags,
        observedAtMs: input.finishedAt,
      });
    }
  }

  #deployMetricTags(input: {
    readonly run: PlanRun | ApplyRun;
    readonly operationKind: "plan" | "apply" | "destroy_apply";
    readonly status: RunStatus;
  }): Record<string, string> {
    return {
      ...this.#metricTags,
      operation_kind: input.operationKind,
      status: input.status,
    };
  }

  async #recordMetric(input: {
    readonly name: string;
    readonly kind: "counter" | "gauge" | "histogram";
    readonly value: number;
    readonly tags: Record<string, string>;
    readonly observedAtMs?: number;
  }): Promise<void> {
    if (!this.#observability) return;
    try {
      await this.#observability.recordMetric({
        id: `metric_${crypto.randomUUID()}`,
        name: input.name,
        kind: input.kind,
        value: input.value,
        tags: input.tags,
        observedAt: new Date(input.observedAtMs ?? this.#now()).toISOString(),
      });
    } catch (error) {
      log.warn("deploy_control.metric_record_failed", {
        metric: input.name,
        message: errorMessage(error),
      });
    }
  }

  /** Whether a Capsule plan legitimately discovered no provider usage. */
  #planAllowsNoProviders(planRun: PlanRun): boolean {
    return (
      planRun.capsuleId !== undefined &&
      planRun.sourceSnapshotId !== undefined &&
      planRun.requiredProviders.length === 0
    );
  }

  async #executeApply(
    applyRun: ApplyRun,
    planRun: PlanRun,
    profile: RunnerProfile,
    dispatch: RunModuleDispatch,
    inputs: PlanRunInputs | undefined,
    lease?: LeaseHandle,
    deadlineAt?: number,
    recovery?: RecoveredApplyReceipt | "dispatch_uncertain",
  ): Promise<ApplyRunExecutionResponse> {
    const uncertainDispatch = recovery === "dispatch_uncertain" ? { destroyRunnerInvoked: false } : undefined;
    const recovered = recovery === "dispatch_uncertain" ? undefined : recovery;
    const claimAt = this.#now();
    // Keep this consumer's existing accounting clock; the claimed Run retains
    // its original startedAt below, without counting restart wait as execution.
    const startedAt = claimAt;
    const claim = await this.#markApplyRunning(
      applyRun, profile, claimAt, uncertainDispatch ? "dispatch_uncertain" : recovered ? "adopt_receipt" : "execute",
    );
    if (!claim.won) {
      // A sibling consumer already claimed this apply (or a cancel won the row).
      // Do NOT dispatch the runner; return the row the winner persisted.
      return { applyRun: claim.run };
    }
    const running = claim.run;
    const leaseToken = claim.leaseToken;
    let runningForFailure = running;
    let runnerDispatched = false;
    let ledgerCommitted = false;
    let plannedCapsule: Capsule | undefined;

    try {
      plannedCapsule = await this.#assertApplyPreconditions(
        planRun,
        dispatch,
        running,
        recovered !== undefined,
      );
      await this.#revalidateModuleVariableMaterialization(
        planRun,
        inputs,
        planRun.operation === "destroy" ? "apply_check" : "apply",
      );
      // The Plan pins lifecycle action content, but runner execution authority
      // is revocable operator state. Re-check it immediately before any
      // provider or lifecycle dispatch so an old Plan cannot retain a removed
      // capability. This also rejects legacy mixed credential modes before a
      // shared release-command credential context could expose secrets to a
      // sibling command that did not opt in.
      assertPinnedLifecycleRunnerCapabilities(
        dispatch.lifecycleActions,
        profile,
      );
      // Mint provider credentials NOW (just before dispatch). Apply runs resolve
      // requiredProviders from the reviewed PlanRun. The bundle is attached to the
      // runner dispatch ONLY — never stored, never logged.
      let runEnvironment: ResolvedRunEnvironment | undefined;
      if (recovered) {
        await this.#revalidateReceiptProviderBindings(running, planRun, profile, inputs);
      } else {
        runEnvironment = await this.#runEnv.resolveRunEnvironment({
          planRun,
          phase: planRun.operation === "destroy" ? "destroy" : "apply",
          auditRunId: running.id,
          issuanceGenerationRef: await credentialIssuanceAttemptRef(
            running.id,
            leaseToken,
            0,
          ),
        });
      }
      const runningWithEnv = runEnvironment ? withRunEnvironmentEvidence(running, runEnvironment) : running;
      runningForFailure = runningWithEnv;
      if (planRun.operation === "destroy") {
        return await this.#executeDestroyApply(
          runningWithEnv,
          planRun,
          profile,
          startedAt,
          plannedCapsule,
          runEnvironment?.credentials,
          dispatch,
          inputs,
          leaseToken,
          lease,
          deadlineAt,
          recovered,
          uncertainDispatch,
        );
      }
      // Renewal harness: #dispatchApply's runner.apply() is ONE awaited blocking
      // fetch for the whole tofu run, which can outlive the lease TTL + the
      // heartbeat-stale window. Around it, periodically re-stamp the run
      // heartbeat AND renew the capsule/plan lease so a sibling does not
      // treat the run as crashed and take it over mid-apply.
      const {
        result,
        envDispatch,
        persistGeneration,
        providerInstallationPolicy,
        executionEvidenceCommit,
      } = recovered ? await this.#withRunRenewal(
        "apply", runningWithEnv, leaseToken, lease,
        async () => ({ ...recovered, result: await recovered.confirm(recovered.envDispatch.rawOutputRef!) }),
      ) : await this.#withRunRenewal(
        "apply",
        runningWithEnv,
        leaseToken,
        lease,
        (signal, assertHeldLease) =>
          this.#withPrivateRunFileRenewal(
            {
              planRun,
              runId: runningWithEnv.id,
              ownerKind: "apply",
              leaseToken,
              profile,
              slots: dispatch.privateRunFileSlots,
            },
            signal,
            assertHeldLease,
            (privateFileSignal, privateRunFiles) =>
              this.#withCredentialRenewal(
                {
                  running: runningWithEnv,
                  planRun,
                  profile,
                  credentials: runEnvironment?.credentials,
                  phase: "apply",
                  leaseToken,
                },
                privateFileSignal,
                assertHeldLease,
                (credentialSignal) =>
                  this.#dispatchApply({
                    running: runningWithEnv,
                    planRun,
                    profile,
                    dispatch,
                    credentials: runEnvironment?.credentials,
                    privateRunFiles,
                    leaseToken,
                    onDispatch: () => {
                      runnerDispatched = true;
                    },
                    signal: credentialSignal,
                    deadlineAt,
                  }),
                (outcome) => Boolean(outcome.result.providerExecutionFailure),
              ),
            (outcome) => Boolean(outcome.result.providerExecutionFailure),
          ),
      );
      if (recovered) {
        const withoutRawRef = (value: OpenTofuApplyResult) => {
          const { rawOutputRef: _raw, ...rest } = value;
          return stableStringify(rest);
        };
        if ((deadlineAt !== undefined && Date.now() >= deadlineAt) || withoutRawRef(result) !== withoutRawRef(recovered.result)) {
          throw new Error("committed Apply receipt confirmation changed");
        }
        this.#assertApplyReceiptResult(result, running.id, recovered.envDispatch.rawOutputRef);
      }
      const now = this.#now();
      if (result.providerExecutionFailure) {
        const committedFailure =
          await this.#commitFailedProviderMutationWithState({
            action: "apply",
            running: runningWithEnv,
            applyRun,
            planRun,
            profile,
            plannedCapsule,
            result,
            envDispatch,
            persistGeneration,
            admittedExecutionAuthority: recovered?.executionEvidenceAuthority,
            providerInstallationPolicy,
            leaseToken,
            startedAt,
            now,
          });
        if (committedFailure === "lease_lost") {
          return {
            applyRun: (await this.getApplyRun(applyRun.id)).applyRun,
            [APPLY_EXECUTION_LEASE_LOST]: true,
          };
        }
        ledgerCommitted = true;
        return await this.#completeFailedProviderMutation({
          action: "apply",
          ...committedFailure,
          planRun,
          startedAt,
          now,
        });
      }
      const executionEvidence = this.#requireExecutionEvidence({
        result,
        applyRun: runningWithEnv,
        planRun,
        profile,
        action: "apply",
        outcome: "committed",
        commit: executionEvidenceCommit,
        admittedExecutionAuthority: recovered?.executionEvidenceAuthority,
      });
      const stateVersion = await this.#buildStateVersion({
        envDispatch,
        generation: persistGeneration,
        stateDigest: result.stateDigest,
        runId: applyRun.id,
        now,
      });
      if (!stateVersion) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "apply completed without a durable Capsule state scope",
        );
      }
      const projection = await this.#projectAndRecordApplyOutputs({
        planRun,
        applyRun,
        plannedCapsule,
        result,
        envDispatch,
        dispatch,
        now,
        executionEvidenceCommit,
      }).catch((error: unknown) => {
        if (error instanceof ApplyOutputProjectionError) return error;
        throw error;
      });
      const projected = projection instanceof ApplyOutputProjectionError ? undefined : projection;
      const capsule = projected?.capsule ??
        plannedCapsule ?? await this.#requireCurrentPlannedCapsule(planRun);
      const nextStateGeneration = projected?.nextStateGeneration ?? stateVersion.generation;
      const output = projected?.output;
      const outputCount = output ? Object.keys(output.publicOutputs).length : 0;
      let completed: ApplyRun;
      if (projection instanceof ApplyOutputProjectionError) {
        // The exact provider receipt is committed. Retain its original state
        // coordinate without publishing an Output or starting post_apply.
        const failed = this.#failedApplyRunCandidate(
          runningWithEnv,
          profile.stateBackend,
          startedAt,
          "apply.failed",
          projection,
          true,
        );
        completed = this.#withPendingApplyBillingCapture({
          ...failed,
          stateVersionId: stateVersion.id,
          executionEvidence,
          auditEvents: [
            ...failed.auditEvents,
            auditEvent(applyRun.id, "apply.output_projection_failed", now, {
              stateVersionId: stateVersion.id,
              stateDigest: stateVersion.digest,
            }),
          ],
        }, now);
      } else {
        const providerApplied = this.#buildCompletedApplyRun({
          running: runningWithEnv,
          applyRun,
          profile,
          capsule,
          stateVersionId: stateVersion.id,
          outputId: projection.output.id,
          outputCount,
          result,
          executionEvidence,
          providerInstallationPolicy,
          startedAt,
          now,
        });
        // Required post-apply actions precede the atomic visibility commit.
        const lifecycleOutcome = await this.#withRunRenewal(
          "apply",
          runningWithEnv,
          leaseToken,
          lease,
          (signal) =>
            this.#activateReleaseAfterApply({
              planRun,
              applyRun: providerApplied,
              runLease: Object.freeze({ runId: runningWithEnv.id, leaseToken }),
              capsule,
              stateVersion,
              output: projection.output,
              result,
              lifecycleActions: dispatch.lifecycleActions,
              sourceBuild: dispatch.sourceBuild,
              signal,
              deadlineAt,
            }),
        );
        completed = this.#applyPostApplyLifecycleOutcome({
          providerApplied,
          lifecycleOutcome,
          now,
        });
        if (lifecycleOutcome) {
          await this.#recordLifecycleActionOutcome({
            applyRun: completed,
            capsule,
            stateVersion,
            outcome: lifecycleOutcome,
          });
        }
      }
      const appliedPlan: PlanRun = {
        ...planRun,
        appliedApplyRunId: applyRun.id,
        updatedAt: now,
      };
      const patched = await this.#commitApplyLedger({
        planRun,
        plannedCapsule,
        capsule,
        stateVersion,
        output,
        previousOutput: projected?.previousOutput,
        nextStateGeneration,
        applyRunTerminal: completed,
        planRunApplied: appliedPlan,
        applyRunLeaseToken: leaseToken,
        capsuleStatus: completed.status === "succeeded" ? "active" : "error",
        inputs,
        now,
      });
      if (patched === "lease_lost") {
        return {
          applyRun: (await this.getApplyRun(applyRun.id)).applyRun,
          [APPLY_EXECUTION_LEASE_LOST]: true,
        };
      }
      ledgerCommitted = true;
      const receiptFinishedAt = Date.parse(executionEvidence.committedAt);
      return await this.#completeApplyRun({
        completed,
        planRun,
        capsule,
        patched,
        outputCount,
        nextStateGeneration,
        startedAt,
        now,
        ...(projection instanceof ApplyOutputProjectionError ? {
          runnerTiming: running.startedAt !== undefined &&
              receiptFinishedAt > running.startedAt && receiptFinishedAt <= now
            ? { startedAt: running.startedAt, finishedAt: receiptFinishedAt }
            : { finishedAt: now },
        } : {}),
      });
    } catch (error) {
      // A busy Capsule lease is a queue contention signal, not an Apply
      // failure. Leave the claimed Run retryable so the queue owner redelivers
      // after the lease holder releases the shared scope.
      if (error instanceof CapsuleLeaseBusyError) throw error;
      if (ledgerCommitted) {
        // The atomic provider ledger is already authoritative. Never route a
        // downstream cleanup/observer failure through reservation release or
        // terminal failure rewriting; leave/retry the durable billing marker.
        const persisted = (await this.#store.getApplyRun(applyRun.id))!;
        const finalized = await this.#tryFinalizeApplyBilling(
          planRun,
          persisted,
        );
        log.warn("deploy_control.apply_post_commit_finalization_failed", {
          planRunId: planRun.id,
          applyRunId: applyRun.id,
          message: errorMessage(error),
        });
        const currentCapsule = planRun.capsuleId
          ? await this.#store.getCapsule(planRun.capsuleId)
          : undefined;
        return {
          applyRun: finalized,
          ...(currentCapsule ? { capsule: currentCapsule } : {}),
        };
      }
      if (recovered) {
        // No observation failure is a new provider outcome. An ACK-lost commit
        // returns its durable winner; otherwise retain the current claimed Run.
        return await this.getApplyRun(applyRun.id);
      }
      if (uncertainDispatch && !runnerDispatched && !uncertainDispatch.destroyRunnerInvoked) {
        // This attempt failed before reaching the Runner. The earlier
        // dispatch can still produce a receipt for the original Run.
        return await this.getApplyRun(applyRun.id);
      }
      if (error instanceof ArtifactLedgerTailAmbiguousError) {
        const operationKind =
          planRun.operation === "destroy" ? "destroy_apply" : "apply";
        const recovered =
          await this.#requeueApplyRunAfterArtifactLedgerTailError(
            runningForFailure,
            leaseToken,
            profile,
            startedAt,
            operationKind,
          );
        if (recovered) {
          const finalized = isTerminalStatus(recovered.status)
            ? await this.#tryFinalizeApplyBilling(planRun, recovered)
            : recovered;
          const currentCapsule = recovered.capsuleId
            ? await this.#store.getCapsule(recovered.capsuleId)
            : undefined;
          return {
            applyRun: finalized,
            ...(currentCapsule ? { capsule: currentCapsule } : {}),
          };
        }
        throw error;
      }
      if (isRunnerInfrastructureRequeueError(error)) {
        // Destroy owns its retry transition inside #executeDestroyApply. Do not
        // let that structured signal fall through this outer apply catch and
        // release the still-needed reservation after the row was requeued.
        const requeued = await this.#store.getApplyRun(applyRun.id);
        if (requeued?.status === "queued") {
          const currentCapsule = requeued.capsuleId
            ? await this.#store.getCapsule(requeued.capsuleId)
            : undefined;
          return {
            applyRun: requeued,
            ...(currentCapsule ? { capsule: currentCapsule } : {}),
          };
        }
        throw error;
      }
      if (error instanceof PlanAlreadyAppliedReplay) {
        return await this.#completeApplyRunAsIdempotentReplay({
          running,
          planRun,
          profile,
          startedAt,
          leaseToken,
          existingApplyRunId: error.existingApplyRunId,
        });
      }
      if (
        runnerDispatched &&
        isSafeMutatingRunnerInfrastructureRetryError(error)
      ) {
        const runningWithEnvironmentFailure = runEnvironmentFailedRun(
          runningForFailure,
          error,
        );
        if (
          runnerInfrastructureRetryCount(runningWithEnvironmentFailure, [
            "apply.retry_scheduled",
          ]) >= RUNNER_INFRASTRUCTURE_RETRY_LIMIT
        ) {
          await this.#billing.releaseApplyBilling(planRun);
          const failed = await this.#failApplyRun(
            runningWithEnvironmentFailure,
            leaseToken,
            profile,
            startedAt,
            "apply.failed",
            runnerInfrastructureRetryExhaustedError("apply"),
            true,
          );
          if (
            !isPreProviderRunnerRefusal(error) &&
            failed.finishedAt !== undefined
          ) {
            await this.#recordRunnerMinuteUsage({
              workspaceId: failed.workspaceId,
              runId: failed.id,
              capsuleId: failed.capsuleId,
              startedAt,
              finishedAt: failed.finishedAt,
            });
          }
          return { applyRun: failed };
        }
        const queued =
          await this.#requeueApplyRunAfterRunnerInfrastructureError(
            runningWithEnvironmentFailure,
            leaseToken,
            profile,
            startedAt,
            error,
          );
        if (queued) {
          const retryError = new OpenTofuControllerError(
            "failed_precondition",
            `retryable_runner_infrastructure_error: apply run ${queued.id} requeued after runner infrastructure failure`,
            { reason: RUNNER_INFRASTRUCTURE_REQUEUED_REASON },
          );
          if (
            !isPreProviderRunnerRefusal(error) &&
            queued.updatedAt !== undefined
          ) {
            await this.#recordRunnerMinuteUsage({
              workspaceId: queued.workspaceId,
              runId: queued.id,
              capsuleId: queued.capsuleId,
              startedAt,
              finishedAt: queued.updatedAt,
            });
          }
          throw retryError;
        }
      }
      await this.#billing.releaseApplyBilling(planRun);
      const failed = await this.#failApplyRun(
        runEnvironmentFailedRun(runningForFailure, error),
        leaseToken,
        profile,
        startedAt,
        "apply.failed",
        error,
        runnerDispatched,
        false,
        undefined,
        { planRun, plannedCapsule },
      );
      if (
        runnerDispatched &&
        !isPreProviderRunnerRefusal(error) &&
        failed.finishedAt !== undefined
      ) {
        await this.#recordRunnerMinuteUsage({
          workspaceId: failed.workspaceId,
          runId: failed.id,
          capsuleId: failed.capsuleId,
          startedAt,
          finishedAt: failed.finishedAt,
        });
      }
      return { applyRun: failed };
    }
  }

  /** Projects only the DB-owned public allowlist after redaction. */
  #projectApplyOutputs(
    _planRun: PlanRun,
    result: OpenTofuApplyResult,
    dispatch: RunModuleDispatch,
  ): Readonly<Record<string, JsonValue>> {
    if (dispatch.outputAllowlist) {
      return projectOutputAllowlistPublicOutputs(
        dispatch.outputAllowlist,
        result.outputs,
      );
    }
    return {};
  }

  /**
   * Re-asserts every apply pre-flight invariant inside the serialized section
   * (immutable plan artifact, apply-once, state generation, source snapshot,
   * Capsule compatibility, generated-root dispatch, and
   * billing reservation) just before dispatch. Returns the currently-planned
   * Capsule (undefined for runs without Capsule context).
   */
  async #assertApplyPreconditions(
    planRun: PlanRun,
    dispatch: RunModuleDispatch,
    applyRun: ApplyRun,
    recoveringReceipt = false,
  ): Promise<Capsule | undefined> {
    if (!planRun.planArtifact) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan run ${planRun.id} has no immutable plan artifact`,
      );
    }
    // Apply-once re-check inside the serialized section: a concurrent apply of the
    // same PlanRun is serialized on its id, so re-read the persisted PlanRun here
    // to observe a sibling apply that already completed and marked it applied.
    // This is an idempotent replay of the same reviewed plan, not a user-visible
    // failed run.
    const persistedPlan = await this.#store.getPlanRun(planRun.id);
    if (persistedPlan?.appliedApplyRunId) {
      throw new PlanAlreadyAppliedReplay(
        planRun.id,
        persistedPlan.appliedApplyRunId,
      );
    }
    const plannedCapsule = planRun.capsuleId
      ? await this.#requireCurrentPlannedCapsule(planRun)
      : undefined;
    const recoveringScheduledDestroy =
      recoveringReceipt && planRun.origin?.kind === "scheduled_uninstall";
    if (recoveringScheduledDestroy &&
      (plannedCapsule?.uninstall?.phase !== "destroying" ||
        planRun.approval?.approvedBy !== planRun.createdBy)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Scheduled uninstall receipt does not match an approved teardown.",
        { reason: "capsule_uninstall_changed" },
      );
    }
    // An Apply queued before the Capsule was uninstalled must not provision
    // into the grace state. A scheduled receipt must still match the live
    // reservation and requester, even if dispatch was already recorded.
    if (plannedCapsule && (!applyRunMutationDispatched(applyRun) || recoveringScheduledDestroy)) {
      assertCapsuleAcceptsOperation(plannedCapsule, planRun.operation);
      await this.#scheduledUninstallPlanIdentity(planRun, plannedCapsule);
      if (planRun.origin?.kind === "scheduled_uninstall" || planRun.createdBy === "system:scheduled-uninstall") {
        await this.#requireScheduledUninstallAuthorization(plannedCapsule);
      }
    }
    // State generation guard: reject when the target's state advanced past the
    // generation this plan was created against (a stale plan over newer state).
    assertStateGenerationMatches(planRun, plannedCapsule);
    if (plannedCapsule && !(await capsuleRunRuntimeSafetyMatches(this.#store, {
      capsule: plannedCapsule,
      runId: applyRun.id,
      phase: planRun.operation === "destroy" ? "destroy" : "apply",
      planOperation: planRun.operation,
      plannedCapsuleStateVersionId: planRun.capsuleCurrentStateVersionId,
    }))) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `Capsule ${plannedCapsule.id} runtime safety does not permit ApplyRun ${applyRun.id}`,
        { reason: "runtime_safety_mismatch" },
      );
    }
    // Env-driven runs guard against the Environment's latest StateVersion
    // generation instead of an Capsule generation (M2).
    await this.#verification.assertCapsuleStateGeneration(planRun);
    // Consumer pre-flight: re-assert the plan still references its SourceSnapshot
    // (spec invariant 10) just before dispatch, mirroring the digest/generation
    // pre-flight checks.
    await this.#verification.revalidateSourceSnapshot(planRun);
    await this.#assertPlanHasNoRetiredDependencies(planRun);
    await this.#verification.assertCapsuleCompatibilityAllowsRun(planRun);
    await this.#billing.assertApplyBillingAllowed(planRun);
    return plannedCapsule;
  }

  /**
   * Dispatches the non-destroy apply to the runner. Resolves the M2 env dispatch
   * (state scope at `base + 1` + source archive) and the
   * provider-capsule mirror policy, then runs `runner.apply` with the minted
   * credentials (dispatch-only — never persisted).
   */
  #executionEvidenceAuthorityFor(
    profile: RunnerProfile,
  ): Pick<
    RunExecutionAuthority,
    "controllerArtifact" | "runnerArtifact" | "executorArtifact"
  > {
    const globalAuthority = this.#executionEvidenceAuthority;
    const profileAuthority = profile.executionEvidenceAuthority;
    if (
      globalAuthority &&
      profileAuthority &&
      !executionEvidenceAuthoritiesEqual(globalAuthority, profileAuthority)
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `runner profile ${profile.id} execution evidence authority conflicts with the global authority`,
        { reason: "execution_evidence_authority_conflict" },
      );
    }
    const authority = globalAuthority ?? profileAuthority;
    if (!authority) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `runner profile ${profile.id} has no immutable execution evidence authority`,
        { reason: "execution_evidence_authority_unavailable" },
      );
    }
    return authority;
  }

  #requireExecutionEvidence(input: {
    readonly result: OpenTofuApplyResult | OpenTofuDestroyResult;
    readonly applyRun: ApplyRun;
    readonly planRun: PlanRun;
    readonly profile: RunnerProfile;
    readonly action: "apply" | "destroy";
    readonly outcome: "committed" | "provider_failed_state_persisted";
    readonly commit: RunExecutionCommit;
    readonly admittedExecutionAuthority?: PreparedApplyReceiptDispatch["executionEvidenceAuthority"] | undefined;
  }): RunExecutionEvidence {
    // Reject OpenTofu's builtin runtime capability before comparing the
    // provider set.  The audit helper is the single source of this
    // fail-closed rule; invoking it without a policy only performs validation
    // (the returned audit event is persisted by the caller after evidence is
    // accepted).
    providerInstallationAuditEvents(
      input.applyRun.id,
      input.action,
      0,
      input.result.providerInstallation,
      undefined,
    );
    const evidence = input.result.executionEvidence;
    if (!evidence) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `runner did not return execution evidence for ${input.action} run ${input.applyRun.id}`,
        { reason: "execution_evidence_missing" },
      );
    }
    const parsed = assertRunExecutionEvidence(evidence);
    const authority = input.admittedExecutionAuthority ?? this.#executionEvidenceAuthorityFor(input.profile);
    if (
      parsed.runId !== input.applyRun.id ||
      parsed.planRunId !== input.planRun.id ||
      parsed.action !== input.action ||
      parsed.outcome !== input.outcome ||
      parsed.receipt.operationId !== input.applyRun.id ||
      parsed.authority.runnerProfileId !== input.profile.id ||
      parsed.authority.executorId !== input.profile.executorId ||
      parsed.plan.digest !== input.planRun.planDigest ||
      parsed.plan.artifactDigest !== input.planRun.planArtifact?.digest ||
      parsed.authority.controllerArtifact.digest !==
        authority.controllerArtifact.digest ||
      parsed.authority.runnerArtifact.digest !== authority.runnerArtifact.digest ||
      parsed.authority.executorArtifact.digest !==
        authority.executorArtifact.digest ||
      parsed.authority.controllerArtifact.immutable !== true ||
      parsed.authority.runnerArtifact.immutable !== true ||
      parsed.authority.executorArtifact.immutable !== true
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `runner returned execution evidence that does not match ${input.action} run ${input.applyRun.id}`,
        { reason: "execution_evidence_mismatch" },
      );
    }
    if (
      !executionProviderArtifactsMatch(
        input.planRun.requiredProviders,
        input.result.providerInstallation,
        parsed.authority.providerArtifacts,
      )
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `runner returned provider artifacts that do not match the reviewed installation for ${input.action} run ${input.applyRun.id}`,
        { reason: "execution_evidence_provider_mismatch" },
      );
    }
    if (!sameRunExecutionCommit(parsed.commit, input.commit)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `runner returned execution evidence with the wrong commit coordinate for ${input.applyRun.id}`,
        { reason: "execution_evidence_commit_mismatch" },
      );
    }
    return parsed;
  }

  async #prepareApplyReceiptDispatch(
    running: ApplyRun, planRun: PlanRun, profile: RunnerProfile, dispatch: RunModuleDispatch,
  ): Promise<PreparedApplyReceiptDispatch> {
    // M2 env dispatch: an apply persists state at `base + 1` (the DO writes the
    // new state object + current.json at this generation). Empty without env ctx.
    const persistGeneration = (planRun.baseStateGeneration ?? 0) + 1;
    const verifiedDispatch = await this.#verification.executionDispatch(
      planRun,
      persistGeneration,
      dispatch.stateAdoption,
      dispatch.priorState,
    );
    const destroy = planRun.operation === "destroy";
    const rawOutputRef = destroy ? undefined : await this.#allocateRawOutputRef(running, verifiedDispatch);
    const executionEvidenceAuthority =
      this.#executionEvidenceAuthorityFor(profile);
    const executionEvidenceStateVersionId = await stateVersionIdForApplyRun(
      running.id,
    );
    const executionEvidenceCommit: RunExecutionCommit = {
      stateVersionId: executionEvidenceStateVersionId,
      ...(destroy ? { destroyed: true as const } : { outputId: await outputIdForApplyRun(running.id) }),
    };
    const envDispatch: RunExecutionDispatch = {
      ...verifiedDispatch,
      ...(rawOutputRef ? { rawOutputRef } : {}),
    };
    const planPolicy = await this.#policyForPlanRun(planRun);
    const providerInstallationPolicy =
      planPolicy?.providerInstallation?.requireMirror === true
        ? { requireMirror: true }
        : undefined;
    return { envDispatch, persistGeneration, providerInstallationPolicy, executionEvidenceCommit, executionEvidenceAuthority };
  }

  #assertApplyReceiptResult(result: OpenTofuApplyResult, runId: string, rawOutputRef?: string): void {
    if (result.providerExecutionFailure) {
      const persisted = result.providerExecutionFailure.statePersistence === "persisted";
      if (persisted !== Boolean(result.stateDigest?.trim())) {
        throw new OpenTofuControllerError("failed_precondition", `runner returned inconsistent failed-state persistence evidence for apply run ${runId}`);
      }
      return;
    }
    if (rawOutputRef !== undefined && result.rawOutputRef !== rawOutputRef) {
      throw new OpenTofuControllerError("failed_precondition", `runner did not confirm the exact allocated raw output reference for apply run ${runId}`);
    }
  }

  async #prepareCommittedApplyReceipt(
    receipt: NonNullable<ReturnType<typeof readCommittedApplyReceiptCommand>>,
    run: ApplyRun, plan: PlanRun, profile: RunnerProfile, dispatch: RunModuleDispatch,
    inputs: PlanRunInputs | undefined, deadlineAt?: number,
  ): Promise<RecoveredApplyReceipt> {
    if (run.operation === "destroy") throw new Error("Apply receipt command cannot settle Destroy");
    const context = await this.#prepareApplyReceiptObservation(run, plan, profile, dispatch, inputs, deadlineAt);
    return await this.#validateCommittedApplyReceipt(receipt, context, run, plan, profile, deadlineAt);
  }

  async #prepareApplyReceiptObservation(
    run: ApplyRun, plan: PlanRun, profile: RunnerProfile, dispatch: RunModuleDispatch,
    inputs: PlanRunInputs | undefined, deadlineAt?: number,
  ) {
    const inBudget = () => deadlineAt === undefined || Date.now() < deadlineAt;
    const destroy = run.operation === "destroy";
    if (!inBudget() || run.status !== "running" || run.operation !== plan.operation ||
      run.workspaceId !== plan.workspaceId || run.capsuleId !== plan.capsuleId ||
      run.planRunId !== plan.id || run.runnerProfileId !== profile.id || plan.runnerProfileId !== profile.id ||
      !inputs || dispatch.lifecycleActions?.length || dispatch.privateRunFileSlots?.length ||
      !(await this.#queuedRunHasCurrentManagementAuthority({ id: run.id, workspaceId: run.workspaceId, kind: "apply" }))) {
      throw new Error("committed Apply receipt admission unavailable");
    }
    await this.#assertApplyPreconditions(plan, dispatch, run, true);
    await this.#revalidateModuleVariableMaterialization(plan, inputs, destroy ? "apply_check" : "apply");
    // Preserve the normal pinned ProviderBinding/current policy checks without
    // minting, refreshing or materializing a new credential bundle.
    await this.#revalidateReceiptProviderBindings(run, plan, profile, inputs);
    const context = await this.#prepareApplyReceiptDispatch(run, plan, profile, dispatch);
    return context;
  }

  async #revalidateReceiptProviderBindings(
    run: ApplyRun, plan: PlanRun, profile: RunnerProfile, inputs: PlanRunInputs | undefined,
  ): Promise<void> {
    try {
      await this.#runEnv.resolveRunEnvironment({
        planRun: plan, phase: plan.operation === "destroy" ? "destroy" : "apply",
        auditRunId: run.id, mintCredentials: false,
      });
    } catch (error) {
      if (!(await this.#hasUnavailableDestroyReceiptBindingProof(run, plan, profile, inputs))) throw error;
    }
  }

  async #hasUnavailableDestroyReceiptBindingProof(
    run: ApplyRun, plan: PlanRun, profile: RunnerProfile, inputs: PlanRunInputs | undefined,
  ): Promise<boolean> {
    const proof = inputs?.destroyReceiptBindingProof;
    const recovery = plan.destroyConnectionRecovery;
    if (!proof || !recovery || run.startedAt === undefined || plan.operation !== "destroy" || plan.source.kind !== "git" ||
      plan.status !== "succeeded" || !plan.approval || plan.origin?.kind === "scheduled_uninstall" ||
      plan.createdBy === "system:scheduled-uninstall" || !plan.requiredProviderRequirements ||
      proof.resolvedBindingsDigest !== plan.resolvedProviderBindingsDigest ||
      proof.resolvedBindingsDigest !== run.expected.resolvedProviderBindingsDigest ||
      plan.planDigest !== run.expected.planDigest ||
      plan.planArtifact?.digest !== run.expected.planArtifactDigest) return false;

    const capsule = await this.#requireCurrentPlannedCapsule(plan);
    const applied = await this.#currentStatePlanRunForCapsule(capsule);
    const currentPlan = await this.#store.getPlanRun(plan.id);
    if (applied?.id !== recovery.appliedPlanRunId ||
      applied.resolvedProviderBindingsDigest !== recovery.appliedProviderBindingsDigest ||
      stableStringify(currentPlan) !== stableStringify(plan)) return false;

    this.#connectionsService ??= new ConnectionsService({
      store: this.#store,
      appOwnership: this.#appOwnership,
      operatorProviderConnections: this.#operatorProviderConnections,
      allowOperatorScopedProviderConnections: this.#allowOperatorScopedProviderConnections,
    });
    return await this.#connectionsService.matchesUnavailableDestroyReceiptBindings({
      capsule,
      requiredProviders: providerBindingResolutionRequirements(plan.requiredProviderRequirements, profile),
      replacements: recovery.replacements,
      hasVerifiedAccountScope: this.#hasVerifiedAccountScope,
      startedAt: run.startedAt,
      observedAt: this.#now(),
      proof,
    });
  }

  async #validateCommittedApplyReceipt(
    receipt: NonNullable<ReturnType<typeof readCommittedApplyReceiptCommand>>,
    context: Omit<RecoveredApplyReceipt, "result" | "confirm">,
    run: ApplyRun, plan: PlanRun, profile: RunnerProfile, deadlineAt?: number,
  ): Promise<RecoveredApplyReceipt> {
    const inBudget = () => deadlineAt === undefined || Date.now() < deadlineAt;
    const scope = context.envDispatch.stateScope;
    if (!scope || scope.workspaceId !== receipt.stateScope.workspaceId ||
      scope.subject?.kind !== receipt.stateScope.subject?.kind || scope.subject?.id !== receipt.stateScope.subject?.id ||
      scope.environment !== receipt.stateScope.environment || scope.generation !== receipt.stateScope.generation ||
      scope.stateRef !== receipt.stateScope.stateRef) {
      throw new Error("committed Apply receipt state scope mismatch");
    }
    const result = receipt.result;
    const failure = result.providerExecutionFailure;
    if (failure && (failure.kind !== "provider_execution_failed" || failure.statePersistence !== "persisted")) {
      throw new Error("committed Apply receipt has no persisted provider outcome");
    }
    const destroy = run.operation === "destroy";
    if (destroy && (!/^sha256:[a-f0-9]{64}$/u.test(result.stateDigest ?? "") || result.rawOutputRef !== undefined || result.outputs !== undefined)) {
      throw new Error("committed Destroy receipt state evidence is invalid");
    }
    this.#assertApplyReceiptResult(result, run.id);
    const evidence = this.#requireExecutionEvidence({ result, applyRun: run, planRun: plan, profile, action: destroy ? "destroy" : "apply",
      outcome: failure ? "provider_failed_state_persisted" : "committed",
      commit: failure ? { stateVersionId: await stateVersionIdForApplyRun(run.id) } : context.executionEvidenceCommit,
      admittedExecutionAuthority: context.executionEvidenceAuthority,
    });
    if (destroy && (run.startedAt === undefined || Date.parse(evidence.committedAt) < run.startedAt ||
      Date.parse(evidence.committedAt) > this.#now())) {
      throw new Error("committed Destroy receipt timing is outside the original Run window");
    }
    if (!inBudget()) throw new Error("committed Apply receipt deadline elapsed");
    return { ...context, result, confirm: receipt.confirm };
  }

  async #dispatchApply(input: {
    readonly running: ApplyRun;
    readonly planRun: PlanRun;
    readonly profile: RunnerProfile;
    readonly dispatch: RunModuleDispatch;
    readonly credentials: RunCredentials | undefined;
    readonly privateRunFiles: readonly PrivateRunFileDispatch[] | undefined;
    readonly leaseToken: string;
    readonly signal: AbortSignal;
    /** Host invocation deadline forwarded to the runner adapter, if any. */
    readonly deadlineAt?: number;
    /** Fired immediately before the runner is invoked (runner-dispatched flag). */
    readonly onDispatch: () => void;
  }): Promise<{
    result: OpenTofuApplyResult;
    envDispatch: RunExecutionDispatch;
    persistGeneration: number;
    providerInstallationPolicy: { requireMirror: boolean } | undefined;
    executionEvidenceCommit: RunExecutionCommit;
  }> {
    const { running, planRun, profile, dispatch, credentials, leaseToken } = input;
    // Narrowed by #assertApplyPreconditions; re-checked here for the type guard.
    const planArtifact = planRun.planArtifact;
    if (!planArtifact) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan run ${planRun.id} has no immutable plan artifact`,
      );
    }
    const context = await this.#prepareApplyReceiptDispatch(running, planRun, profile, dispatch);
    const { envDispatch, persistGeneration, providerInstallationPolicy, executionEvidenceCommit, executionEvidenceAuthority } = context;
    const rawOutputRef = envDispatch.rawOutputRef!;
    const privateRunFiles = input.privateRunFiles;
    input.onDispatch();
    const runner = this.#runnerForProfile(profile);
    const result = await runner.apply(
      {
        applyRun: running,
        planRun,
        planArtifact,
        runnerProfile: profile,
        ...(providerInstallationPolicy ? { providerInstallationPolicy } : {}),
        // Generated-root dispatch: apply tofu in the reviewed root.
        ...(dispatch.generatedRoot
          ? { generatedRoot: dispatch.generatedRoot }
          : {}),
        ...(dispatch.operatorModule
          ? {
              operatorModule: dispatch.operatorModule,
              legacySourcelessDestroyRecovery: true as const,
            }
          : {}),
        ...(dispatch.sourceBuild ? { sourceBuild: dispatch.sourceBuild } : {}),
        // M2 env dispatch (state scope at base+1 + source archive).
        ...(envDispatch.stateScope
          ? { stateScope: envDispatch.stateScope }
          : {}),
        rawOutputRef,
        executionEvidenceAuthority,
        executionEvidenceCommit,
        ...(envDispatch.stateAdoption
          ? { stateAdoption: envDispatch.stateAdoption }
          : {}),
        ...(envDispatch.sourceArchive
          ? { sourceArchive: envDispatch.sourceArchive }
          : {}),
        ...(credentials ? { credentials } : {}),
        ...(privateRunFiles ? { privateRunFiles } : {}),
      },
      runnerExecutionControl(input.signal, input.deadlineAt, { runId: running.id, leaseToken }),
    );
    this.#assertApplyReceiptResult(result, running.id, rawOutputRef);
    return { result, ...context };
  }

  /**
   * Projects the apply outputs and BUILDS the §16 Output (persisted
   * later, atomically, by `commitRunState`). Returns the resolved
   * Capsule, the bumped state generation, the new Output, and the Capsule's
   * previous Output for the atomic commit predicate.
   */
  async #projectAndRecordApplyOutputs(input: {
    readonly planRun: PlanRun;
    readonly applyRun: ApplyRun;
    readonly plannedCapsule: Capsule | undefined;
    readonly result: OpenTofuApplyResult;
    readonly envDispatch: RunExecutionDispatch;
    readonly dispatch: RunModuleDispatch;
    readonly now: number;
    readonly executionEvidenceCommit: RunExecutionCommit;
  }): Promise<{
    capsule: Capsule;
    nextStateGeneration: number;
    previousOutput: Output | undefined;
    output: Output;
  }> {
    const {
      planRun,
      applyRun,
      result,
      envDispatch,
      dispatch,
      now,
      executionEvidenceCommit,
    } = input;
    // A Capsule keeps its broader non-secret Workspace capture separate from the
    // explicitly allowlisted public Output projection.
    const publicOutputs = this.#projectApplyOutputs(planRun, result, dispatch);
    const capsule =
      input.plannedCapsule ??
      (await this.#requireCurrentPlannedCapsule(planRun));
    // Bump the state generation atomically with the state persist (the
    // current StateVersion pointer move). A create starts at base 0 -> 1; an
    // update advances the capsule's generation by one.
    const nextStateGeneration = capsule.currentStateGeneration + 1;
    // §16 Output: capture the allowlisted projected outputs after a
    // successful apply. Sensitive-flagged outputs appear in NEITHER
    // projection; the raw envelope stays an encrypted artifact referenced by
    // rawArtifactRef. Retain the prior Output for the atomic commit predicate.
    const previousOutput = capsule.currentOutputId
      ? await this.#store.getOutput(capsule.currentOutputId)
      : undefined;
    const output = await this.#buildOutput({
      capsule,
      applyRun,
      result,
      envDispatch,
      publicOutputs,
      ...(dispatch.workspaceOutputAllowlist
        ? { workspaceOutputAllowlist: dispatch.workspaceOutputAllowlist }
        : {}),
      ...(dispatch.outputAllowlist
        ? { outputAllowlist: dispatch.outputAllowlist }
        : {}),
      stateGeneration: nextStateGeneration,
      now,
      outputId:
        "outputId" in executionEvidenceCommit
          ? executionEvidenceCommit.outputId
          : undefined,
    });
    return {
      capsule,
      nextStateGeneration,
      previousOutput,
      output,
    };
  }

  /**
   * Atomically commits the provider-applied StateVersion/Output, applied Plan
   * marker, terminal Run, and runtime-readiness Capsule status. A lifecycle
   * failure deliberately commits `error` + failed Run without discarding the
   * successfully materialized provider state.
   */
  async #commitApplyLedger(input: {
    readonly planRun: PlanRun;
    readonly plannedCapsule: Capsule | undefined;
    readonly capsule: Capsule;
    readonly stateVersion: StateVersion;
    readonly output: Output | undefined;
    readonly previousOutput: Output | undefined;
    readonly nextStateGeneration: number;
    readonly applyRunTerminal: ApplyRun;
    readonly planRunApplied: PlanRun;
    readonly applyRunLeaseToken: string;
    readonly capsuleStatus: "active" | "error";
    readonly inputs: PlanRunInputs | undefined;
    readonly now: number;
  }): Promise<Capsule | "lease_lost" | undefined> {
    const { planRun, capsule, stateVersion, output, now } = input;
    let committed: Awaited<
      ReturnType<OpenTofuControlStore["commitRunState"]>
    >;
    try {
      committed = await this.#store.commitRunState({
        stateVersion,
        ...(output ? { output } : {}),
        capsulePatch: {
          id: capsule.id,
          patch: {
            currentStateVersionId: stateVersion.id,
            status: input.capsuleStatus,
            updatedAt: new Date(now).toISOString(),
            currentStateGeneration: input.nextStateGeneration,
            currentOutputId: output?.id,
          },
          guard: {
            currentStateVersionId:
              planRun.capsuleCurrentStateVersionId ?? undefined,
            status: input.plannedCapsule?.status,
          },
        },
        // Commit-tail fold (S2): terminal ApplyRun + applied PlanRun in the unit.
        applyRunTerminal: input.applyRunTerminal,
        planRunApplied: input.planRunApplied,
        applyRunLeaseToken: input.applyRunLeaseToken,
        ...(output && input.applyRunTerminal.status === "succeeded" &&
        input.inputs?.interfaceMaterialization
          ? {
              interfaceMaterializationIntent:
                createCapsuleInterfaceMaterializationIntent({
                  applyRunId: input.applyRunTerminal.id,
                  workspaceId: capsule.workspaceId,
                  capsuleId: capsule.id,
                  stateVersionId: stateVersion.id,
                  outputId: output.id,
                  stateGeneration: input.nextStateGeneration,
                  pinned: input.inputs.interfaceMaterialization,
                  createdAt: new Date(now).toISOString(),
                }),
            }
          : {}),
      });
    } catch (error) {
      if (error instanceof CapsuleStateVersionGuardConflict) throw error;
      throw new ArtifactLedgerTailAmbiguousError(
        input.applyRunTerminal.id,
        error,
      );
    }
    if (committed.applyRunLeaseLost) return "lease_lost";
    if (committed.capsule) await this.#convergeSourceLaneAfterCommit(committed.capsule);
    // The atomic commit above is the terminal-state authority. Notify before
    // billing/activity side effects so Interface safety observes the durable
    // ApplyRun + Output/State generation immediately.
    await this.#notifyTerminal(input.applyRunTerminal);
    return committed.capsule;
  }

  async #commitFailedProviderMutationWithState(input: {
    readonly action: "apply" | "destroy";
    readonly running: ApplyRun;
    readonly applyRun: ApplyRun;
    readonly planRun: PlanRun;
    readonly profile: RunnerProfile;
    readonly plannedCapsule: Capsule | undefined;
    readonly result: OpenTofuApplyResult | OpenTofuDestroyResult;
    readonly envDispatch: RunExecutionDispatch;
    readonly persistGeneration: number;
    readonly admittedExecutionAuthority?: PreparedApplyReceiptDispatch["executionEvidenceAuthority"] | undefined;
    readonly providerInstallationPolicy:
      | { readonly requireMirror: boolean }
      | undefined;
    readonly leaseToken: string;
    readonly startedAt: number;
    readonly now: number;
  }): Promise<
    | {
        readonly failed: ApplyRun;
        readonly capsule: Capsule;
        readonly stateVersion: StateVersion | undefined;
        readonly nextStateGeneration: number;
      }
    | "lease_lost"
  > {
    const action = input.action;
    const failure = input.result.providerExecutionFailure;
    if (!failure) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "provider failure commit requires a typed provider execution failure",
      );
    }
    const capsule =
      input.plannedCapsule ??
      (await this.#requireCurrentPlannedCapsule(input.planRun));
    const stateVersion =
      failure.statePersistence === "persisted"
        ? await this.#buildStateVersion({
            envDispatch: input.envDispatch,
            generation: input.persistGeneration,
            stateDigest: input.result.stateDigest,
            runId: input.applyRun.id,
            now: input.now,
          })
        : undefined;
    if (failure.statePersistence === "persisted" && !stateVersion) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `failed provider ${action} returned state without a durable Capsule state scope`,
      );
    }
    // A retained provider-failure state is still a terminal mutation. Require
    // the same immutable receipt/authority proof as a successful mutation
    // before advancing any Core ledger pointer; without it the external state
    // could not be tied to this exact failed ApplyRun and PlanRun.
    const executionEvidence = stateVersion
      ? this.#requireExecutionEvidence({
          result: input.result,
          applyRun: input.running,
          planRun: input.planRun,
          profile: input.profile,
          action,
          outcome: "provider_failed_state_persisted",
          commit: { stateVersionId: stateVersion.id },
          admittedExecutionAuthority: input.admittedExecutionAuthority,
        })
      : undefined;
    const nextStateGeneration = stateVersion
      ? input.persistGeneration
      : capsule.currentStateGeneration;
    const errorCode = failure.errorCode ?? "apply_failed";
    const diagnostics = redactRunDiagnostics(input.result.diagnostics) ?? [];
    const stateLock =
      "stateLock" in input.result ? input.result.stateLock : undefined;
    const failed: ApplyRun = {
      ...input.running,
      capsuleId: capsule.id,
      ...(stateVersion ? { stateVersionId: stateVersion.id } : {}),
      outputId: undefined,
      ...(executionEvidence ? { executionEvidence } : {}),
      status: "failed",
      stateLock:
        stateLock ??
        stateLockEvidence(
          input.profile.stateBackend,
          input.startedAt,
          input.now,
          "recorded",
        ),
      diagnostics: [
        ...diagnostics,
        {
          severity: "error",
          code: errorCode,
          message: "OpenTofu provider execution failed after dispatch",
        },
      ],
      auditEvents: [
        ...input.running.auditEvents,
        ...providerInstallationAuditEvents(
          input.applyRun.id,
          action,
          input.now,
          input.result.providerInstallation,
          input.providerInstallationPolicy,
        ),
        auditEvent(input.applyRun.id, `${action}.failed`, input.now, {
          message: "OpenTofu provider execution failed after dispatch",
          providerDispatched: true,
          ...(action === "destroy"
            ? { providerDestroySucceeded: false }
            : { providerApplySucceeded: false }),
          statePersistence: failure.statePersistence,
          ...(stateVersion ? { stateVersionId: stateVersion.id } : {}),
        }),
      ],
      updatedAt: input.now,
      finishedAt: input.now,
    };
    const appliedPlan: PlanRun = {
      ...input.planRun,
      appliedApplyRunId: input.applyRun.id,
      updatedAt: input.now,
    };
    let committed: Awaited<
      ReturnType<OpenTofuControlStore["commitRunState"]>
    >;
    try {
      committed = await this.#store.commitRunState({
        ...(stateVersion ? { stateVersion } : {}),
        capsulePatch: {
          id: capsule.id,
          patch: {
            ...(stateVersion
              ? {
                  currentStateVersionId: stateVersion.id,
                  currentStateGeneration: nextStateGeneration,
                }
              : {}),
            currentOutputId: undefined,
            status: "error",
            updatedAt: new Date(input.now).toISOString(),
          },
          guard: {
            currentStateVersionId:
              input.planRun.capsuleCurrentStateVersionId ?? undefined,
            status: input.plannedCapsule?.status,
          },
        },
        applyRunTerminal: failed,
        planRunApplied: appliedPlan,
        applyRunLeaseToken: input.leaseToken,
      });
    } catch (error) {
      if (error instanceof CapsuleStateVersionGuardConflict) throw error;
      throw new ArtifactLedgerTailAmbiguousError(input.applyRun.id, error);
    }
    if (committed.applyRunLeaseLost) return "lease_lost";
    if (committed.capsule && stateVersion) await this.#convergeSourceLaneAfterCommit(committed.capsule);
    await this.#notifyTerminal(failed);
    return {
      failed,
      capsule: committed.capsule ?? capsule,
      stateVersion,
      nextStateGeneration,
    };
  }

  async #completeFailedProviderMutation(input: {
    readonly action: "apply" | "destroy";
    readonly failed: ApplyRun;
    readonly capsule: Capsule;
    readonly stateVersion: StateVersion | undefined;
    readonly nextStateGeneration: number;
    readonly planRun: PlanRun;
    readonly startedAt: number;
    readonly now: number;
    readonly receiptTiming?: { readonly startedAt: number; readonly finishedAt: number };
  }): Promise<ApplyRunResponse> {
    try {
      await this.#billing.releaseApplyBilling(input.planRun);
      if (input.action === "destroy") {
        await this.#recordDestroyRunnerMinuteUsage({
          run: input.failed,
          startedAt: input.receiptTiming?.startedAt ?? input.startedAt,
          finishedAt: input.receiptTiming?.finishedAt ?? input.now,
          current: "execution",
        });
      } else {
        await this.#recordRunnerMinuteUsage({
          workspaceId: input.failed.workspaceId,
          runId: input.failed.id,
          capsuleId: input.failed.capsuleId,
          startedAt: input.startedAt,
          finishedAt: input.now,
        });
      }
      await this.#recordDeployOperationMetric({
        run: input.failed,
        operationKind: input.action === "destroy" ? "destroy_apply" : "apply",
        status: "failed",
        startedAt: input.startedAt,
        finishedAt: input.now,
        recordApplyDuration: true,
      });
      await this.#store.deletePlanRunInputs(input.planRun.id);
    } catch (error) {
      log.warn(
        input.action === "destroy"
          ? "deploy_control.destroy_post_commit_cleanup_failed"
          : "deploy_control.failed_apply_post_commit_cleanup_failed",
        {
          planRunId: input.planRun.id,
          applyRunId: input.failed.id,
          message: errorMessage(error),
        },
      );
    }
    const errorCode =
      input.failed.diagnostics?.find(
        (diagnostic) => diagnostic.severity === "error" && diagnostic.code,
      )?.code ?? (input.action === "destroy" ? "destroy_failed" : "apply_failed");
    await this.#recordActivity({
      workspaceId: input.failed.workspaceId,
      action: "run.failed",
      targetType: "run",
      targetId: input.failed.id,
      runId: input.failed.id,
      metadata: {
        phase: input.action === "destroy" ? "destroy_apply" : "apply",
        operation: input.failed.operation,
        errorCode,
        capsuleId: input.capsule.id,
        statePersistence: input.stateVersion ? "persisted" : "unavailable",
        ...(input.stateVersion
          ? {
              stateVersionId: input.stateVersion.id,
              stateGeneration: input.nextStateGeneration,
            }
          : {}),
      },
    });
    return { applyRun: input.failed, capsule: input.capsule };
  }

  async #activateReleaseAfterApply(input: {
    readonly planRun: PlanRun;
    readonly applyRun: ApplyRun;
    readonly runLease: NonNullable<RunExecutionControl["runLease"]>;
    readonly capsule: Capsule;
    readonly stateVersion: StateVersion;
    readonly output: Output;
    readonly result: OpenTofuApplyResult;
    readonly lifecycleActions: InstallConfig["lifecycleActions"];
    readonly sourceBuild: InstallConfig["sourceBuild"];
    readonly signal: AbortSignal;
    /** Host invocation deadline forwarded to the release adapter, if any. */
    readonly deadlineAt?: number;
  }): Promise<LifecycleActionOutcome | undefined> {
    const commands = releaseActivationCommands(
      input.lifecycleActions,
      "post_apply",
    );
    if (commands.length === 0) return undefined;
    const nonSensitiveOutputs = releaseActivationOutputs(input.result.outputs);
    const base = {
      phase: "post_apply" as const,
      commandCount: commands.length,
      outputCount: Object.keys(nonSensitiveOutputs).length,
    };
    const sourceSnapshot = input.planRun.sourceSnapshotId
      ? await this.#store.getSourceSnapshot(input.planRun.sourceSnapshotId)
      : undefined;
    if (!this.#releaseActivator) {
      return {
        ...base,
        reportedStatus: "unavailable",
        activityStatus: "failed",
        actionDispatched: false,
        kind: "takosumi.install-config-actions@v1",
        message:
          "post-apply lifecycle actions declared but no release activator is configured",
      };
    }
    await this.#recordReleaseActivationActivity({
      ...input,
      status: "pending",
      kind: "takosumi.install-config-actions@v1",
      message: "post-apply lifecycle actions are running",
      commandCount: commands.length,
      outputCount: Object.keys(nonSensitiveOutputs).length,
    });
    let actionDispatched = false;
    try {
      const releaseEnvironment = await this.#releaseEnvironmentForCommands({
        planRun: input.planRun,
        applyRun: input.applyRun,
        commands,
        phase: "apply",
      });
      const runtimeSecretFileBundle =
        await this.#materializeRuntimeSecretFileAfterApply({
          capsule: input.capsule,
          commands,
        });
      let result: ReleaseActivationResult;
      actionDispatched = true;
      result = await this.#releaseActivator.activate(
        {
          planRun: input.planRun,
          applyRun: input.applyRun,
          capsule: input.capsule,
          stateVersion: input.stateVersion,
          output: input.output,
          nonSensitiveOutputs,
          providerConfigurations: releaseEnvironment.providerConfigurations,
          ...(releaseEnvironment.credentials
            ? { credentials: releaseEnvironment.credentials }
            : {}),
          ...(runtimeSecretFileBundle ? { runtimeSecretFileBundle } : {}),
          commands,
          ...(input.sourceBuild ? { sourceBuild: input.sourceBuild } : {}),
          ...(sourceSnapshot ? { sourceSnapshot } : {}),
        },
        runnerExecutionControl(input.signal, input.deadlineAt, input.runLease),
      );
      if (result.status === "skipped" && commands.length > 0) {
        return {
          ...base,
          reportedStatus: "skipped",
          activityStatus: "failed",
          actionDispatched,
          ...(result.kind ? { kind: result.kind } : {}),
          message:
            result.message ??
            "release activator skipped declared post-apply commands",
        };
      }
      return {
        ...base,
        reportedStatus: result.status,
        // A declared phase has exactly one accepted terminal result. Preserve
        // the adapter's non-terminal/failed status in Run audit evidence, but
        // close the Activity event as failed so no durable "pending" record can
        // be mistaken for work that Takosumi will resume in the background.
        activityStatus: result.status === "succeeded" ? "succeeded" : "failed",
        actionDispatched,
        ...(result.kind ? { kind: result.kind } : {}),
        ...(result.message ? { message: result.message } : {}),
        hasHealthUrl: Boolean(result.healthUrl),
        metadataKeys: Object.keys(result.metadata ?? {}).sort(),
      };
    } catch (error) {
      return {
        ...base,
        reportedStatus: "error",
        activityStatus: "failed",
        // A runner object that refused for lack of deadline headroom ran
        // nothing.
        actionDispatched: actionDispatched && !isRunDeadlineDispatchRefusal(error),
        message: errorMessage(error),
        ...(error instanceof OpenTofuRunnerExecutionError && error.detail
          ? { detail: error.detail }
          : {}),
      };
    }
  }

  #applyPostApplyLifecycleOutcome(input: {
    readonly providerApplied: ApplyRun;
    readonly lifecycleOutcome: LifecycleActionOutcome | undefined;
    readonly now: number;
  }): ApplyRun {
    const outcome = input.lifecycleOutcome;
    if (!outcome || outcome.reportedStatus === "succeeded") {
      return input.providerApplied;
    }
    const error = new CapsuleLifecycleActionError(outcome);
    return {
      ...input.providerApplied,
      status: "failed",
      diagnostics: [
        ...(input.providerApplied.diagnostics ?? []),
        lifecycleActionDiagnostic(error),
      ],
      auditEvents: [
        ...input.providerApplied.auditEvents,
        auditEvent(
          input.providerApplied.id,
          `lifecycle_action.${outcome.phase}.${outcome.activityStatus}`,
          input.now,
          {
            phase: outcome.phase,
            status: outcome.reportedStatus,
            commandCount: outcome.commandCount,
            actionDispatched: outcome.actionDispatched,
          },
        ),
        auditEvent(input.providerApplied.id, "apply.failed", input.now, {
          message: error.message,
          providerDispatched: true,
          providerApplySucceeded: true,
          lifecycleActionDispatched: outcome.actionDispatched,
          lifecycleActionPhase: outcome.phase,
          lifecycleActionStatus: outcome.reportedStatus,
        }),
      ],
      updatedAt: input.now,
      finishedAt: input.now,
    };
  }

  async #recordLifecycleActionOutcome(input: {
    readonly applyRun: ApplyRun;
    readonly capsule: Capsule;
    readonly stateVersion: StateVersion;
    readonly outcome: LifecycleActionOutcome;
  }): Promise<void> {
    await this.#recordReleaseActivationActivity({
      applyRun: input.applyRun,
      capsule: input.capsule,
      stateVersion: input.stateVersion,
      status: input.outcome.activityStatus,
      ...(input.outcome.kind ? { kind: input.outcome.kind } : {}),
      ...(input.outcome.message ? { message: input.outcome.message } : {}),
      ...(input.outcome.hasHealthUrl === undefined
        ? {}
        : { hasHealthUrl: input.outcome.hasHealthUrl }),
      ...(input.outcome.metadataKeys
        ? { metadataKeys: input.outcome.metadataKeys }
        : {}),
      commandCount: input.outcome.commandCount,
      outputCount: input.outcome.outputCount,
    });
  }

  /**
   * Proves that a pre-destroy action is compensating for a failed first apply
   * rather than tearing down a live Capsule. This is intentionally narrow:
   * only generation 1 with no Output and either a persisted provider failure
   * or exact state-only recovery may use the cleanup pairing. Recovery proves
   * state custody and absent paired post_apply, not the provider outcome.
   * Any missing or contradictory
   * evidence returns `undefined`, leaving the normal missing-Output guard in
   * force.
   */
  async #failedFirstApplyCleanupEvidence(input: {
    readonly applyRun: ApplyRun;
    readonly capsule: Capsule;
    readonly stateVersion: StateVersion;
    readonly lifecycleActions: InstallConfig["lifecycleActions"];
  }): Promise<{
    readonly creatorRunId: string;
    readonly failedApplyRunId?: string;
    readonly pairedActionIds: readonly string[];
    readonly reason: string;
    readonly alreadyPersisted: boolean;
  } | undefined> {
    const preDestroyActions = (input.lifecycleActions ?? []).filter(
      (action) => action.phase === "pre_destroy",
    );
    if (
      preDestroyActions.length === 0 ||
      preDestroyActions.some(
        (action) => action.kind !== "command" || action.cleanupFor === undefined,
      )
    ) {
      return undefined;
    }
    const actionsById = new Map(
      (input.lifecycleActions ?? []).map((action) => [action.id, action]),
    );
    const pairedActionIds = preDestroyActions.map(
      (action) => (action.kind === "command" ? action.cleanupFor : undefined)!,
    );
    if (
      pairedActionIds.length === 0 ||
      pairedActionIds.some((id) => {
        const paired = actionsById.get(id);
        return !paired || paired.phase !== "post_apply";
      })
    ) {
      return undefined;
    }

    if (
      input.capsule.currentStateVersionId !== input.stateVersion.id ||
      input.capsule.currentStateGeneration !== input.stateVersion.generation ||
      input.stateVersion.capsuleId !== input.capsule.id ||
      input.stateVersion.workspaceId !== input.capsule.workspaceId ||
      input.stateVersion.environment !== input.capsule.environment ||
      input.stateVersion.generation !== 1 ||
      input.capsule.currentOutputId !== undefined
    ) {
      return undefined;
    }

    const creatorRunId = input.stateVersion.createdByRunId;
    const recoveryRun = await this.#store.getStateRecoveryRun(creatorRunId);
    if (recoveryRun &&
      (input.stateVersion.id !== await stateVersionIdForRecoveryRun(creatorRunId) ||
        !await recoveryPlanForStateVersion(this.#store, input.capsule, input.stateVersion))) {
      return undefined;
    }
    const failedApplyRunId = recoveryRun?.stateRecovery?.failedApplyRunId;
    const creatorRun = await this.#store.getApplyRun(failedApplyRunId ?? creatorRunId);
    if (
      !creatorRun ||
      creatorRun.id !== (failedApplyRunId ?? creatorRunId) ||
      creatorRun.workspaceId !== input.capsule.workspaceId ||
      creatorRun.capsuleId !== input.capsule.id ||
      creatorRun.operation !== "create" ||
      creatorRun.status !== "failed" ||
      (recoveryRun ? creatorRun.stateVersionId !== undefined : creatorRun.stateVersionId !== input.stateVersion.id) ||
      creatorRun.outputId !== undefined
    ) {
      return undefined;
    }

    // A failed first apply must not have left an Output row behind even if a
    // stale Capsule pointer was later cleared. The generation-scoped check is
    // deliberately stronger than the two pointer checks above.
    const generationOutputs = await this.#store.listOutputs(input.capsule.id);
    if (
      generationOutputs.some(
        (output) => output.stateGeneration === input.stateVersion.generation,
      )
    ) {
      return undefined;
    }

    const cleanupProvenanceMatches = recoveryRun ? !creatorRun.auditEvents.some(
      (event) => event.data?.providerApplySucceeded === true,
    ) : creatorRun.auditEvents.some((event) => {
      if (event.type !== "apply.failed") return false;
      const data = event.data;
      return (
        data?.providerDispatched === true &&
        data.providerApplySucceeded === false &&
        data.statePersistence === "persisted" &&
        data.stateVersionId === input.stateVersion.id
      );
    });
    if (!cleanupProvenanceMatches) return undefined;

    // Any lifecycle dispatch on the creator run invalidates the compensation
    // proof. In particular, a post_apply action may have mutated an external
    // system even though no Output was persisted.
    const lifecycleDispatched = [
      ...creatorRun.auditEvents,
      ...input.applyRun.auditEvents,
    ].some((event) => {
      const data = event.data;
      return (
        data?.lifecycleActionDispatched === true ||
        (event.type.startsWith("lifecycle_action.") &&
          data?.actionDispatched === true) ||
        (recoveryRun !== undefined &&
          (event.type.startsWith("lifecycle_action.post_apply.") ||
            data?.phase === "post_apply" || data?.lifecycleActionPhase === "post_apply"))
      );
    });
    if (lifecycleDispatched) return undefined;

    // State recovery proves custody, not the provider outcome. The exemption
    // concerns only the paired post_apply action that could not have run.
    const reason = recoveryRun ? "recovered_failed_create_before_post_apply" : "provider_failed_before_post_apply";
    const marker = input.applyRun.auditEvents.find((event) => {
      if (event.type !== "lifecycle_action.pre_destroy.not_applicable") {
        return false;
      }
      const data = event.data;
      if (
        data?.stateVersionId !== input.stateVersion.id ||
        data.creatorRunId !== creatorRunId ||
        data.failedApplyRunId !== failedApplyRunId ||
        data.reason !== reason ||
        data.actionDispatched !== false
      ) {
        return false;
      }
      const markerIds = Array.isArray(data.pairedActionIds)
        ? data.pairedActionIds.filter(
            (id): id is string => typeof id === "string",
          )
        : data.pairedActionId !== undefined
          ? typeof data.pairedActionId === "string"
            ? [data.pairedActionId]
            : []
          : [];
      return (
        markerIds.length === pairedActionIds.length &&
        markerIds.every((id) => pairedActionIds.includes(id))
      );
    });

    return {
      creatorRunId,
      ...(failedApplyRunId ? { failedApplyRunId } : {}),
      pairedActionIds,
      reason,
      alreadyPersisted: marker !== undefined,
    };
  }

  async #recordFailedFirstApplyCleanupActivity(input: {
    readonly applyRun: ApplyRun;
    readonly capsule: Capsule;
    readonly stateVersion: StateVersion;
    readonly creatorRunId: string;
    readonly failedApplyRunId?: string;
    readonly pairedActionIds: readonly string[];
    readonly reason: string;
  }): Promise<void> {
    await this.#recordActivity({
      workspaceId: input.applyRun.workspaceId,
      action: "release_activation.not_applicable",
      targetType: "state_version",
      targetId: input.stateVersion.id,
      runId: input.applyRun.id,
      metadata: {
        capsuleId: input.capsule.id,
        stateVersionId: input.stateVersion.id,
        creatorRunId: input.creatorRunId,
        ...(input.failedApplyRunId ? { failedApplyRunId: input.failedApplyRunId } : {}),
        pairedActionIds: [...input.pairedActionIds],
        reason: input.reason,
      },
    });
  }

  async #activateReleaseBeforeDestroy(input: {
    readonly planRun: PlanRun;
    readonly applyRun: ApplyRun;
    readonly runLease: NonNullable<RunExecutionControl["runLease"]>;
    readonly capsule: Capsule;
    readonly lifecycleActions: InstallConfig["lifecycleActions"];
    readonly sourceBuild: InstallConfig["sourceBuild"];
    readonly signal: AbortSignal;
    /** Host invocation deadline forwarded to the release adapter, if any. */
    readonly deadlineAt?: number;
  }): Promise<LifecycleActionOutcome | undefined> {
    const commands = releaseActivationCommands(
      input.lifecycleActions,
      "pre_destroy",
    );
    if (commands.length === 0) return undefined;
    const stateVersionId = input.capsule.currentStateVersionId;
    if (!stateVersionId) {
      throw new CapsuleLifecycleActionError({
        phase: "pre_destroy",
        reportedStatus: "unavailable",
        activityStatus: "failed",
        actionDispatched: false,
        message: "pre-destroy lifecycle actions require a current StateVersion",
        commandCount: commands.length,
        outputCount: 0,
      });
    }
    const stateVersion = await this.#store.getStateVersion(stateVersionId);
    if (!stateVersion) {
      throw new CapsuleLifecycleActionError({
        phase: "pre_destroy",
        reportedStatus: "unavailable",
        activityStatus: "failed",
        actionDispatched: false,
        message:
          "pre-destroy lifecycle actions require the current StateVersion ledger row",
        commandCount: commands.length,
        outputCount: 0,
      });
    }
    const cleanupEvidence = await this.#failedFirstApplyCleanupEvidence({
      applyRun: input.applyRun,
      capsule: input.capsule,
      stateVersion,
      lifecycleActions: input.lifecycleActions,
    });
    if (cleanupEvidence) {
      if (!cleanupEvidence.alreadyPersisted) {
        await this.#recordFailedFirstApplyCleanupActivity({
          applyRun: input.applyRun,
          capsule: input.capsule,
          stateVersion,
          creatorRunId: cleanupEvidence.creatorRunId,
          ...(cleanupEvidence.failedApplyRunId ? { failedApplyRunId: cleanupEvidence.failedApplyRunId } : {}),
          pairedActionIds: cleanupEvidence.pairedActionIds,
          reason: cleanupEvidence.reason,
        });
      }
      return {
        phase: "pre_destroy",
        reportedStatus: "not_applicable",
        activityStatus: "succeeded",
        actionDispatched: false,
        notApplicable: true,
        alreadyPersisted: cleanupEvidence.alreadyPersisted,
        pairedActionIds: cleanupEvidence.pairedActionIds,
        stateVersionId: stateVersion.id,
        creatorRunId: cleanupEvidence.creatorRunId,
        ...(cleanupEvidence.failedApplyRunId ? { failedApplyRunId: cleanupEvidence.failedApplyRunId } : {}),
        reason: cleanupEvidence.reason,
        commandCount: commands.length,
        outputCount: 0,
      };
    }
    const output = input.capsule.currentOutputId
      ? await this.#store.getOutput(input.capsule.currentOutputId)
      : undefined;
    if (!output) {
      throw new CapsuleLifecycleActionError({
        phase: "pre_destroy",
        reportedStatus: "unavailable",
        activityStatus: "failed",
        actionDispatched: false,
        message: "pre-destroy lifecycle actions require the current Output",
        commandCount: commands.length,
        outputCount: 0,
      });
    }
    const nonSensitiveOutputs = {
      ...jsonRecordFromPublicOutputs(output.publicOutputs),
      ...jsonRecordFromPublicOutputs(
        output.workspaceOutputs as Readonly<Record<string, unknown>>,
      ),
    };
    // A normal destroy Plan is already pinned to the applied StateVersion's
    // SourceSnapshot. An operator recovery Plan is the one deliberate
    // exception: it pins a newer, validated snapshot so a broken historical
    // cleanup command can be forward-repaired. Execute the reviewed Plan's
    // source in both cases; fall back to the StateVersion only for legacy
    // source-less Plans.
    const sourceSnapshotId =
      input.planRun.sourceSnapshotId ??
      (await this.#sourceSnapshotIdForStateVersion(stateVersion, new Set()));
    const sourceSnapshot = sourceSnapshotId
      ? await this.#store.getSourceSnapshot(sourceSnapshotId)
      : undefined;
    if (!this.#releaseActivator) {
      await this.#recordReleaseActivationActivity({
        applyRun: input.applyRun,
        capsule: input.capsule,
        stateVersion,
        status: "failed",
        kind: "takosumi.install-config-actions@v1",
        message:
          "pre-destroy lifecycle actions declared but no release activator is configured",
        commandCount: commands.length,
        outputCount: Object.keys(nonSensitiveOutputs).length,
      });
      throw new CapsuleLifecycleActionError({
        phase: "pre_destroy",
        reportedStatus: "unavailable",
        activityStatus: "failed",
        actionDispatched: false,
        kind: "takosumi.install-config-actions@v1",
        message:
          "pre-destroy lifecycle actions declared but no release activator is configured",
        commandCount: commands.length,
        outputCount: Object.keys(nonSensitiveOutputs).length,
      });
    }
    await this.#recordReleaseActivationActivity({
      applyRun: input.applyRun,
      capsule: input.capsule,
      stateVersion,
      status: "pending",
      kind: "takosumi.install-config-actions@v1",
      message: "pre-destroy lifecycle actions are running",
      commandCount: commands.length,
      outputCount: Object.keys(nonSensitiveOutputs).length,
    });
    let result: ReleaseActivationResult;
    let actionDispatched = false;
    try {
      const releaseEnvironment = await this.#releaseEnvironmentForCommands({
        planRun: input.planRun,
        applyRun: input.applyRun,
        commands,
        phase: "destroy",
      });
      await this.#requireLiveScheduledUninstallAuthorization(input.planRun, input.applyRun);
      actionDispatched = true;
      result = await this.#releaseActivator.activate(
        {
          planRun: input.planRun,
          applyRun: input.applyRun,
          capsule: input.capsule,
          stateVersion,
          output,
          nonSensitiveOutputs,
          providerConfigurations: releaseEnvironment.providerConfigurations,
          ...(releaseEnvironment.credentials
            ? { credentials: releaseEnvironment.credentials }
            : {}),
          commands,
          ...(input.sourceBuild ? { sourceBuild: input.sourceBuild } : {}),
          ...(sourceSnapshot ? { sourceSnapshot } : {}),
        },
        runnerExecutionControl(input.signal, input.deadlineAt, input.runLease),
      );
    } catch (error) {
      // Refused before anything ran: no lifecycle action happened, so the
      // destroy is a safe redelivery rather than a decisive failure.
      if (isRunDeadlineDispatchRefusal(error)) throw error;
      if (!actionDispatched && scheduledUninstallRefusal(error)) throw error;
      const outcome: LifecycleActionOutcome = {
        phase: "pre_destroy",
        reportedStatus: "error",
        activityStatus: "failed",
        actionDispatched,
        message: errorMessage(error),
        ...(error instanceof OpenTofuRunnerExecutionError && error.detail
          ? { detail: error.detail }
          : {}),
        commandCount: commands.length,
        outputCount: Object.keys(nonSensitiveOutputs).length,
      };
      await this.#recordReleaseActivationActivity({
        applyRun: input.applyRun,
        capsule: input.capsule,
        stateVersion,
        status: outcome.activityStatus,
        message: outcome.message,
        commandCount: commands.length,
        outputCount: Object.keys(nonSensitiveOutputs).length,
      });
      throw new CapsuleLifecycleActionError(outcome);
    }
    const skipped = result.status === "skipped";
    const outcome: LifecycleActionOutcome = {
      phase: "pre_destroy",
      reportedStatus: result.status,
      activityStatus: result.status === "succeeded" ? "succeeded" : "failed",
      actionDispatched,
      ...(result.kind ? { kind: result.kind } : {}),
      ...(result.message || skipped
        ? {
            message:
              result.message ??
              "release activator skipped declared pre-destroy commands",
          }
        : {}),
      hasHealthUrl: Boolean(result.healthUrl),
      metadataKeys: Object.keys(result.metadata ?? {}).sort(),
      commandCount: commands.length,
      outputCount: Object.keys(nonSensitiveOutputs).length,
    };
    await this.#recordLifecycleActionOutcome({
      applyRun: input.applyRun,
      capsule: input.capsule,
      stateVersion,
      outcome,
    });
    if (result.status !== "succeeded") {
      throw new CapsuleLifecycleActionError(outcome);
    }
    return outcome;
  }

  async #releaseEnvironmentForCommands(input: {
    readonly planRun: PlanRun;
    readonly applyRun: ApplyRun;
    readonly commands: readonly ReleaseActivationAction[];
    readonly phase: "apply" | "destroy";
  }): Promise<ResolvedRunEnvironment> {
    return await this.#runEnv.resolveRunEnvironment({
      planRun: input.planRun,
      phase: input.phase,
      auditRunId: releaseCommandRunId(input.applyRun.id),
      credentialRunId: input.applyRun.id,
      credentialContext: "release_command",
      mintCredentials: input.commands.some(
        (command) =>
          command.kind !== "resource_migration" &&
          command.useProviderCredentials === true,
      ),
    });
  }

  async #recordReleaseActivationActivity(input: {
    readonly applyRun: ApplyRun;
    readonly capsule: Capsule;
    readonly stateVersion: StateVersion;
    readonly status: Exclude<ReleaseActivationStatus, "skipped">;
    readonly kind?: string;
    readonly message?: string;
    readonly hasHealthUrl?: boolean;
    readonly metadataKeys?: readonly string[];
    readonly commandCount?: number;
    readonly outputCount: number;
  }): Promise<void> {
    await this.#recordActivity({
      workspaceId: input.applyRun.workspaceId,
      action: `release_activation.${input.status}`,
      targetType: "state_version",
      targetId: input.stateVersion.id,
      runId: input.applyRun.id,
      metadata: {
        capsuleId: input.capsule.id,
        stateVersionId: input.stateVersion.id,
        applyRunId: input.applyRun.id,
        outputCount: input.outputCount,
        ...(input.kind ? { activationKind: input.kind } : {}),
        ...(input.message ? { message: input.message } : {}),
        ...(input.hasHealthUrl === undefined
          ? {}
          : { hasHealthUrl: input.hasHealthUrl }),
        ...(input.metadataKeys && input.metadataKeys.length > 0
          ? { metadataKeys: [...input.metadataKeys] }
          : {}),
        ...(input.commandCount === undefined
          ? {}
          : { commandCount: input.commandCount }),
      },
    });
  }

  /** Builds the terminal ApplyRun committed with StateVersion and Output. */
  #buildCompletedApplyRun(input: {
    readonly running: ApplyRun;
    readonly applyRun: ApplyRun;
    readonly profile: RunnerProfile;
    readonly capsule: Capsule;
    readonly stateVersionId: string;
    readonly outputId: string;
    readonly outputCount: number;
    readonly result: OpenTofuApplyResult;
    readonly executionEvidence: RunExecutionEvidence;
    readonly providerInstallationPolicy: { requireMirror: boolean } | undefined;
    readonly startedAt: number;
    readonly now: number;
  }): ApplyRun {
    const { running, applyRun, profile, capsule, stateVersionId, outputId } =
      input;
    const { result, startedAt, now } = input;
    const diagnostics = redactRunDiagnostics(result.diagnostics);
    const completed: ApplyRun = {
      ...running,
      capsuleId: capsule.id,
      stateVersionId,
      outputId,
      executionEvidence: input.executionEvidence,
      status: "succeeded",
      stateLock:
        result.stateLock ??
        stateLockEvidence(profile.stateBackend, startedAt, now, "recorded"),
      ...(diagnostics ? { diagnostics } : {}),
      auditEvents: [
        ...running.auditEvents,
        ...providerInstallationAuditEvents(
          applyRun.id,
          "apply",
          now,
          result.providerInstallation,
          input.providerInstallationPolicy,
        ),
        auditEvent(applyRun.id, "apply.completed", now, {
          stateVersionId,
          outputId,
          outputCount: input.outputCount,
        }),
      ],
      updatedAt: now,
      finishedAt: now,
    };
    return this.#withPendingApplyBillingCapture(completed, now);
  }

  /**
   * The pending marker lands in the same atomic write as the terminal ApplyRun
   * and provider state. It is deliberately present even in OSS-disabled mode:
   * the no-op finalizer immediately closes it, while a process crash still
   * leaves an unambiguous durable repair target on every substrate.
   */
  #withPendingApplyBillingCapture(run: ApplyRun, now: number): ApplyRun {
    if (applyRunBillingCapturePending(run)) return run;
    return {
      ...run,
      auditEvents: [
        ...run.auditEvents,
        auditEvent(run.id, APPLY_BILLING_CAPTURE_PENDING_EVENT, now, {
          planRunId: run.planRunId,
          providerMutationCommitted: true,
        }),
      ],
    };
  }

  /**
   * Retries the idempotent UsageEvent + host capture and only then closes the
   * durable marker. Concurrent repair workers may both call the host port; the
   * BillingEnforcement contract keys capture by applyRunId, and the OSS usage
   * write is already idempotent by `${applyRun.id}:opentofu.apply`.
   */
  async #finalizeApplyBilling(
    planRun: PlanRun,
    applyRun: ApplyRun,
  ): Promise<ApplyRun> {
    if (!applyRunBillingCapturePending(applyRun)) return applyRun;
    const capturedAt = applyRun.finishedAt ?? applyRun.updatedAt ?? this.#now();
    await this.#billing.captureApplyBillingUsage({
      planRun,
      applyRun,
      now: capturedAt,
    });
    const completedMarker = auditEvent(
      applyRun.id,
      APPLY_BILLING_CAPTURE_COMPLETED_EVENT,
      this.#now(),
      {
        planRunId: planRun.id,
        applyRunId: applyRun.id,
      },
    );
    const result = await this.#store.transitionRun({
      id: applyRun.id,
      kind: "apply",
      expectFrom: [applyRun.status],
      expectExactRun: applyRun,
      run: {
        ...applyRun,
        auditEvents: [...applyRun.auditEvents, completedMarker],
      },
    });
    return (result.run as ApplyRun | undefined) ?? applyRun;
  }

  async #tryFinalizeApplyBilling(
    planRun: PlanRun,
    applyRun: ApplyRun,
  ): Promise<ApplyRun> {
    try {
      return await this.#finalizeApplyBilling(planRun, applyRun);
    } catch (error) {
      log.warn("deploy_control.billing_capture_finalization_deferred", {
        planRunId: planRun.id,
        applyRunId: applyRun.id,
        message: errorMessage(error),
      });
      return applyRun;
    }
  }

  async #runtimeSecretRetirementIntent(
    capsule: Capsule,
  ): Promise<RuntimeSecretRetirementIntent | undefined> {
    const profileDigest = await runtimeSecretFileRetirementProfileDigest({
      store: this.#store,
      workspaceId: capsule.workspaceId,
      capsuleId: capsule.id,
      installConfigId: capsule.installConfigId,
    });
    if (profileDigest === undefined) return undefined;
    return {
      workspaceId: capsule.workspaceId,
      capsuleId: capsule.id,
      installConfigId: capsule.installConfigId,
      profileDigest,
    };
  }

  #withPendingRuntimeSecretRetirement(
    run: ApplyRun,
    now: number,
    intent: RuntimeSecretRetirementIntent | undefined,
  ): ApplyRun {
    if (!intent || applyRunRuntimeSecretRetirementPending(run)) return run;
    return {
      ...run,
      auditEvents: [
        ...run.auditEvents,
        auditEvent(run.id, APPLY_RUNTIME_SECRET_RETIREMENT_PENDING_EVENT, now, {
          ...intent,
          providerDestroyCommitted: true,
        }),
      ],
    };
  }

  async #finalizeRuntimeSecretRetirement(
    planRun: PlanRun,
    applyRun: ApplyRun,
  ): Promise<ApplyRun> {
    if (!applyRunRuntimeSecretRetirementPending(applyRun)) return applyRun;
    const intent = runtimeSecretRetirementIntentFromRun(applyRun);
    if (!intent || !planRun.capsuleId || intent.capsuleId !== planRun.capsuleId) {
      throw new TypeError("runtime secret retirement intent is malformed");
    }
    if (!this.#runtimeSecretFileMaterializer) {
      throw new TypeError("runtime secret retirement port is unavailable");
    }
    await this.#runtimeSecretFileMaterializer.retire(intent);
    const completedMarker = auditEvent(
      applyRun.id,
      APPLY_RUNTIME_SECRET_RETIREMENT_COMPLETED_EVENT,
      this.#now(),
      {
        capsuleId: intent.capsuleId,
        installConfigId: intent.installConfigId,
        profileDigest: intent.profileDigest,
      },
    );
    const result = await this.#store.transitionRun({
      id: applyRun.id,
      kind: "apply",
      expectFrom: [applyRun.status],
      expectExactRun: applyRun,
      run: {
        ...applyRun,
        auditEvents: [...applyRun.auditEvents, completedMarker],
      },
    });
    return (result.run as ApplyRun | undefined) ?? applyRun;
  }

  async #tryFinalizeRuntimeSecretRetirement(
    planRun: PlanRun,
    applyRun: ApplyRun,
  ): Promise<ApplyRun> {
    try {
      return await this.#finalizeRuntimeSecretRetirement(planRun, applyRun);
    } catch {
      log.warn("deploy_control.runtime_secret_file_retirement_deferred", {
        planRunId: planRun.id,
        applyRunId: applyRun.id,
        capsuleId: planRun.capsuleId,
        reason: "durable_retirement_pending",
      });
      // Persist a value-free retry timestamp on the terminal outbox row. The
      // scheduler scans oldest attempt first, so one persistently failing
      // retirement cannot starve later Capsules forever.
      const now = this.#now();
      const result = await this.#store.transitionRun({
        id: applyRun.id,
        kind: "apply",
        expectFrom: [applyRun.status],
        expectExactRun: applyRun,
        run: {
          ...applyRun,
          updatedAt: now,
          auditEvents: [
            ...applyRun.auditEvents,
            auditEvent(
              applyRun.id,
              APPLY_RUNTIME_SECRET_RETIREMENT_DEFERRED_EVENT,
              now,
              { reason: "durable_retirement_pending" },
            ),
          ],
        },
      });
      return (result.run as ApplyRun | undefined) ?? applyRun;
    }
  }

  /**
   * Finalizes a provider-applied Run AFTER the atomic commit-tail fold. Billing
   * and runner usage are captured even when a required post-apply action made
   * the terminal Run failed: the provider mutation and retained state already
   * happened, so releasing that usage would be incorrect.
   */
  async #completeApplyRun(input: {
    readonly completed: ApplyRun;
    readonly planRun: PlanRun;
    readonly capsule: Capsule;
    readonly patched: Capsule | undefined;
    readonly outputCount: number;
    readonly nextStateGeneration: number;
    readonly startedAt: number;
    readonly now: number;
    readonly runnerTiming?: { readonly startedAt?: number; readonly finishedAt: number };
  }): Promise<ApplyRunResponse> {
    const { completed, planRun, capsule, outputCount, startedAt, now } = input;
    const finalized = await this.#tryFinalizeApplyBilling(planRun, completed);
    // Everything below is post-commit observability/cleanup. A failure must not
    // escape to the pre-commit catch path, which would incorrectly release a
    // reservation after provider state and the terminal Run are already durable.
    try {
      await this.#recordRunnerMinuteUsage({
        workspaceId: completed.workspaceId,
        runId: completed.id,
        capsuleId: completed.capsuleId,
        ...(input.runnerTiming ?? { startedAt, finishedAt: now }),
      });
      await this.#recordDeployOperationMetric({
        run: completed,
        operationKind: "apply",
        status: completed.status,
        startedAt,
        finishedAt: now,
        recordApplyDuration: true,
      });
      await this.#store.deletePlanRunInputs(planRun.id);
    } catch (error) {
      log.warn("deploy_control.apply_post_commit_cleanup_failed", {
        planRunId: planRun.id,
        applyRunId: completed.id,
        message: errorMessage(error),
      });
    }
    const failed = completed.status === "failed";
    const errorCode = completed.diagnostics?.some(({ code }) => code === APPLY_OUTPUT_PROJECTION_FAILED_REASON)
      ? APPLY_OUTPUT_PROJECTION_FAILED_REASON
      : CAPSULE_LIFECYCLE_ACTION_FAILED_ERROR_CODE;
    // A failed lifecycle action is still explicit that the provider-applied
    // StateVersion/Output were retained; callers must not retry the same Plan.
    await this.#recordActivity({
      workspaceId: completed.workspaceId,
      action: failed ? "run.failed" : "run.applied",
      targetType: "run",
      targetId: completed.id,
      runId: completed.id,
      metadata: {
        capsuleId: capsule.id,
        // `create` marks the first Apply of an install (no prior state).
        operation: completed.operation,
        stateVersionId: completed.stateVersionId,
        stateGeneration: input.nextStateGeneration,
        outputId: completed.outputId,
        outputCount,
        ...(failed
          ? {
              errorCode,
              providerApplySucceeded: true,
              appliedStateRetained: true,
            }
          : {}),
      },
    });
    return {
      applyRun: finalized,
      capsule: input.patched ?? capsule,
    };
  }

  async #executeDestroyApply(
    running: ApplyRun,
    planRun: PlanRun,
    profile: RunnerProfile,
    startedAt: number,
    plannedCapsule: Capsule | undefined,
    credentials: RunCredentials | undefined,
    dispatch: RunModuleDispatch,
    inputs: PlanRunInputs | undefined,
    leaseToken: string,
    lease?: LeaseHandle,
    deadlineAt?: number,
    recovered?: RecoveredApplyReceipt,
    uncertainDispatch?: { destroyRunnerInvoked: boolean },
  ): Promise<ApplyRunResponse> {
    if (!planRun.planArtifact) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `plan run ${planRun.id} has no immutable destroy plan artifact`,
      );
    }
    if (!planRun.capsuleId) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "destroy apply requires a PlanRun with capsuleId",
      );
    }
    const capsule =
      plannedCapsule ?? (await this.#requireCurrentPlannedCapsule(planRun));
    // Resolve the value-free retirement fence before any external teardown.
    // A missing/corrupt pinned InstallConfig must fail while provider state is
    // still untouched; only the marker append waits for successful destroy.
    const runtimeSecretRetirementIntent =
      await this.#runtimeSecretRetirementIntent(capsule);
    // A destroy_apply persists the post-teardown state at `base + 1`. Empty for
    // runs without capsule context.
    const { persistGeneration, envDispatch, providerInstallationPolicy,
      executionEvidenceAuthority, executionEvidenceCommit } = recovered ??
      await this.#prepareApplyReceiptDispatch(running, planRun, profile, dispatch);
    const receiptTiming = recovered ? {
      startedAt: running.startedAt!,
      finishedAt: Date.parse(recovered.result.executionEvidence!.committedAt),
    } : undefined;
    let runnerDispatched = false;
    let effectiveRunning = running;
    let ledgerCommitted = false;
    try {
      const runner = this.#runnerForProfile(profile);
      if (typeof runner.destroy !== "function") {
        // Without a real teardown the Capsule must NOT be marked
        // destroyed: doing so would record a successful destroy in the ledger
        // while the underlying cloud resources keep running (silent leak).
        throw new OpenTofuControllerError(
          "failed_precondition",
          "runner does not implement destroy; refusing to mark capsule destroyed without teardown",
        );
      }
      const lifecycleOutcome = recovered ? undefined : await this.#withRunRenewal(
        "apply",
        running,
        leaseToken,
        lease,
        async (signal) => {
          await this.#requireLiveScheduledUninstallAuthorization(planRun, running);
          return await this.#activateReleaseBeforeDestroy({
            planRun,
            applyRun: running,
            runLease: Object.freeze({ runId: running.id, leaseToken }),
            capsule: capsule,
            lifecycleActions: dispatch.lifecycleActions,
            sourceBuild: dispatch.sourceBuild,
            signal,
            deadlineAt,
          });
        },
      );
      if (lifecycleOutcome) {
        if (lifecycleOutcome.alreadyPersisted) {
          // The durable not_applicable marker was written by an earlier owner
          // before a destroy retry. Do not append a second marker or redispatch
          // the paired cleanup action.
          effectiveRunning = running;
        } else {
          const lifecycleCompletedAt = this.#now();
          const lifecycleAuditStatus = lifecycleOutcome.notApplicable
            ? "not_applicable"
            : lifecycleOutcome.activityStatus;
          const pairedActionIds = lifecycleOutcome.pairedActionIds ?? [];
          const lifecycleAudited: ApplyRun = {
            ...running,
            auditEvents: [
              ...running.auditEvents,
              auditEvent(
                running.id,
                `lifecycle_action.${lifecycleOutcome.phase}.${lifecycleAuditStatus}`,
                lifecycleCompletedAt,
                {
                  phase: lifecycleOutcome.phase,
                  status: lifecycleOutcome.reportedStatus,
                  commandCount: lifecycleOutcome.commandCount,
                  actionDispatched: lifecycleOutcome.actionDispatched,
                  ...(lifecycleOutcome.notApplicable
                    ? {
                        ...(pairedActionIds.length === 1
                          ? { pairedActionId: pairedActionIds[0] }
                          : {}),
                        pairedActionIds: [...pairedActionIds],
                        stateVersionId: lifecycleOutcome.stateVersionId,
                        stateVersionGeneration: 1,
                        creatorRunId: lifecycleOutcome.creatorRunId,
                        ...(lifecycleOutcome.failedApplyRunId ? { failedApplyRunId: lifecycleOutcome.failedApplyRunId } : {}),
                        reason: lifecycleOutcome.reason,
                      }
                    : {}),
                },
              ),
            ],
            updatedAt: lifecycleCompletedAt,
          };
          // Persist the successful pre_destroy evidence BEFORE provider
          // destroy. Otherwise a process crash after the lifecycle action but
          // before the terminal/requeue write would erase the only structured
          // proof that the external action ran and a takeover could dispatch it
          // again blindly.
          const persistedLifecycle = await this.#store.transitionRun({
            id: running.id,
            kind: "apply",
            expectFrom: ["running"],
            expectLeaseToken: leaseToken,
            run: lifecycleAudited,
            heartbeatAt: lifecycleCompletedAt,
          });
          if (!persistedLifecycle.won) {
            // The lifecycle action already happened, but this owner lost its
            // execution fence. Never continue into provider destroy under a
            // stale lease; the current owner/terminal row is authoritative.
            return {
              applyRun:
                (persistedLifecycle.run as ApplyRun | undefined) ?? running,
              capsule: publicCapsule(capsule),
            };
          }
          effectiveRunning = persistedLifecycle.run as ApplyRun;
        }
      }
      const destroyFn = runner.destroy;
      // Renewal harness: destroy is ONE awaited blocking fetch for the whole
      // tofu teardown; re-stamp the heartbeat + renew the lease around it so a
      // long destroy is not taken over by a sibling. clearInterval on every exit.
      const result = recovered ? await this.#withRunRenewal(
        "apply",
        effectiveRunning,
        leaseToken,
        lease,
        async () => recovered.result,
      ) : await this.#withRunRenewal(
        "apply",
        effectiveRunning,
        leaseToken,
        lease,
        (signal, assertHeldLease) =>
          this.#withPrivateRunFileRenewal(
            {
              planRun,
              runId: effectiveRunning.id,
              ownerKind: "apply",
              leaseToken,
              profile,
              slots: dispatch.privateRunFileSlots,
            },
            signal,
            assertHeldLease,
            (privateFileSignal, privateRunFiles) => this.#withCredentialRenewal(
            {
              running: effectiveRunning,
              planRun,
              profile,
              credentials,
              phase: "destroy",
              leaseToken,
            },
            privateFileSignal,
            assertHeldLease,
            async (credentialSignal) => {
              await this.#requireLiveScheduledUninstallAuthorization(planRun, effectiveRunning);
              runnerDispatched = true;
              if (uncertainDispatch) uncertainDispatch.destroyRunnerInvoked = true;
              return destroyFn.call(
            runner,
            {
              applyRun: effectiveRunning,
              planRun,
              planArtifact: planRun.planArtifact!,
              capsule,
              runnerProfile: profile,
              executionEvidenceAuthority,
              executionEvidenceCommit,
              ...(providerInstallationPolicy
                ? { providerInstallationPolicy }
                : {}),
              // Generated-root dispatch: destroy tofu in the reviewed root.
              ...(dispatch.generatedRoot
                ? { generatedRoot: dispatch.generatedRoot }
                : {}),
              ...(dispatch.operatorModule
                ? {
                    operatorModule: dispatch.operatorModule,
                    legacySourcelessDestroyRecovery: true as const,
                  }
                : {}),
              ...(dispatch.sourceBuild
                ? { sourceBuild: dispatch.sourceBuild }
                : {}),
              // M2 env dispatch (state scope at base+1 + source archive).
              ...(envDispatch.stateScope
                ? { stateScope: envDispatch.stateScope }
                : {}),
              ...(envDispatch.stateAdoption
                ? { stateAdoption: envDispatch.stateAdoption }
                : {}),
              ...(envDispatch.sourceArchive
                ? { sourceArchive: envDispatch.sourceArchive }
                : {}),
              ...(credentials ? { credentials } : {}),
              ...(privateRunFiles ? { privateRunFiles } : {}),
            },
            runnerExecutionControl(credentialSignal, deadlineAt, { runId: effectiveRunning.id, leaseToken }),
              );
            },
            (outcome) => Boolean(outcome.providerExecutionFailure),
            ),
            (outcome) => Boolean(outcome.providerExecutionFailure),
          ),
      );
      if (recovered && deadlineAt !== undefined && Date.now() >= deadlineAt) {
        return { applyRun: (await this.getApplyRun(running.id)).applyRun };
      }
      const now = this.#now();
      if (result.providerExecutionFailure) {
        const stateWasPersisted =
          result.providerExecutionFailure.statePersistence === "persisted";
        if (stateWasPersisted !== Boolean(result.stateDigest?.trim())) {
          throw new OpenTofuControllerError(
            "failed_precondition",
            `runner returned inconsistent failed-state persistence evidence for destroy apply run ${running.id}`,
          );
        }
        const committedFailure =
          await this.#commitFailedProviderMutationWithState({
            action: "destroy",
            running: effectiveRunning,
            applyRun: running,
            planRun,
            profile,
            plannedCapsule: capsule,
            result,
            envDispatch,
            persistGeneration,
            admittedExecutionAuthority: recovered?.executionEvidenceAuthority,
            providerInstallationPolicy,
            leaseToken,
            startedAt,
            now,
          });
        if (committedFailure === "lease_lost") {
          return { applyRun: (await this.getApplyRun(running.id)).applyRun };
        }
        ledgerCommitted = true;
        return await this.#completeFailedProviderMutation({
          action: "destroy",
          ...committedFailure,
          planRun,
          startedAt,
          now,
          receiptTiming,
        });
      }
      // Build the post-teardown StateVersion at the generation persisted by the
      // runner, then atomically advance the Capsule and terminal Run.
      const stateVersion = await this.#buildStateVersion({
        envDispatch,
        generation: persistGeneration,
        stateDigest: result?.stateDigest,
        runId: running.id,
        now,
      });
      if (!stateVersion) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "destroy completed without a durable Capsule state scope",
        );
      }
      const nextStateGeneration = capsule.currentStateGeneration + 1;
      const destroyPatch = {
        id: capsule.id,
        patch: {
          currentStateVersionId: stateVersion.id,
          status: "destroyed" as const,
          updatedAt: new Date(now).toISOString(),
          currentStateGeneration: nextStateGeneration,
          currentOutputId: undefined,
        },
        guard: {
          currentStateVersionId:
            planRun.capsuleCurrentStateVersionId ?? undefined,
          status: capsule.status,
        },
      };
      // Build the terminal (`succeeded`) destroy-apply ApplyRun + the apply-once
      // PlanRun marker NOW so they commit atomically with the destroy ledger
      // writes (commit-tail fold, S2): a torn tail can no longer leave a stuck
      // `running` destroy run over a finished teardown.
      const diagnostics = redactRunDiagnostics(result?.diagnostics);
      const completed = this.#withPendingRuntimeSecretRetirement(
        this.#withPendingApplyBillingCapture({
          ...effectiveRunning,
          stateVersionId: stateVersion.id,
          executionEvidence: this.#requireExecutionEvidence({
            result,
            applyRun: effectiveRunning,
            planRun,
            profile,
            action: "destroy",
            outcome: "committed",
            commit: executionEvidenceCommit,
            admittedExecutionAuthority: recovered?.executionEvidenceAuthority,
          }),
          status: "succeeded",
          stateLock: stateLockEvidence(
            profile.stateBackend,
            startedAt,
            now,
            "recorded",
          ),
          ...(diagnostics ? { diagnostics } : {}),
          auditEvents: [
            ...effectiveRunning.auditEvents,
            ...providerInstallationAuditEvents(
              running.id,
              "destroy",
              now,
              result?.providerInstallation,
              providerInstallationPolicy,
            ),
            auditEvent(running.id, "destroy.completed", now, {
              capsuleId: capsule.id,
            }),
            auditEvent(running.id, "apply.completed", now, {
              operation: "destroy",
              capsuleId: capsule.id,
            }),
          ],
          updatedAt: now,
          finishedAt: now,
        }, now),
        now,
        runtimeSecretRetirementIntent,
      );
      const appliedPlan: PlanRun = {
        ...planRun,
        appliedApplyRunId: running.id,
        updatedAt: now,
      };
      let committed: Awaited<
        ReturnType<OpenTofuControlStore["commitRunState"]>
      >;
      try {
        committed = await this.#store.commitRunState({
          stateVersion,
          capsulePatch: destroyPatch,
          applyRunTerminal: completed,
          planRunApplied: appliedPlan,
          applyRunLeaseToken: leaseToken,
        });
      } catch (error) {
        if (error instanceof CapsuleStateVersionGuardConflict) throw error;
        throw new ArtifactLedgerTailAmbiguousError(running.id, error);
      }
      if (committed.applyRunLeaseLost) {
        return { applyRun: (await this.getApplyRun(running.id)).applyRun };
      }
      ledgerCommitted = true;
      // Archive cleanup is bounded recovery work owned by the Source sweeper.
      // The terminal destroy response must not wait for archive custody.
      await this.#retireModuleVariableMaterializationAfterDestroy({
        planRun,
        applyRun: completed,
        inputs,
      });
      await this.#retireRuntimeInputsAfterDestroy({
        planRun,
        applyRun: completed,
        inputs,
      });
      await this.#notifyTerminal(completed);
      const patched = committed.capsule;
      let finalized = await this.#tryFinalizeApplyBilling(planRun, completed);
      finalized = await this.#tryFinalizeRuntimeSecretRetirement(
        planRun,
        finalized,
      );
      try {
        await this.#recordDestroyRunnerMinuteUsage({
          run: completed,
          startedAt: receiptTiming?.startedAt ?? startedAt,
          finishedAt: receiptTiming?.finishedAt ?? now,
          current: "execution",
        });
        await this.#recordDeployOperationMetric({
          run: completed,
          operationKind: "destroy_apply",
          status: "succeeded",
          startedAt,
          finishedAt: now,
          recordApplyDuration: true,
        });
        await this.#store.deletePlanRunInputs(planRun.id);
      } catch (error) {
        log.warn("deploy_control.destroy_post_commit_cleanup_failed", {
          planRunId: planRun.id,
          applyRunId: completed.id,
          message: errorMessage(error),
        });
      }
      // Activity (§27 / §34): a successful destroy tore the Capsule down.
      await this.#recordActivity({
        workspaceId: completed.workspaceId,
        action: "run.destroyed",
        targetType: "run",
        targetId: completed.id,
        runId: completed.id,
        metadata: {
          capsuleId: capsule.id,
          stateGeneration: nextStateGeneration,
        },
      });
      return {
        applyRun: finalized,
        capsule: publicCapsule(patched ?? capsule),
      };
    } catch (error) {
      if (ledgerCommitted) {
        const persisted = (await this.#store.getApplyRun(running.id))!;
        const finalized = await this.#tryFinalizeApplyBilling(
          planRun,
          persisted,
        );
        log.warn("deploy_control.destroy_post_commit_finalization_failed", {
          planRunId: planRun.id,
          applyRunId: running.id,
          message: errorMessage(error),
        });
        const currentCapsule = await this.#store.getCapsule(capsule.id);
        return {
          applyRun: finalized,
          capsule: publicCapsule(currentCapsule ?? capsule),
        };
      }
      if (recovered || (uncertainDispatch && !runnerDispatched)) {
        // Lost commit acknowledgements converge on the durable winner. An
        // observation failure cannot trigger provider retries or fail a Run.
        return { applyRun: (await this.getApplyRun(running.id)).applyRun };
      }
      if (error instanceof ArtifactLedgerTailAmbiguousError) {
        const recovered =
          await this.#requeueApplyRunAfterArtifactLedgerTailError(
            effectiveRunning,
            leaseToken,
            profile,
            startedAt,
            "destroy_apply",
          );
        if (recovered) {
          const finalized = isTerminalStatus(recovered.status)
            ? await this.#tryFinalizeApplyBilling(planRun, recovered)
            : recovered;
          const currentCapsule = await this.#store.getCapsule(capsule.id);
          return {
            applyRun: finalized,
            capsule: publicCapsule(currentCapsule ?? capsule),
          };
        }
        throw error;
      }
      if (error instanceof CapsuleStateVersionGuardConflict) {
        await this.#billing.releaseApplyBilling(planRun);
        throw new OpenTofuControllerError("failed_precondition", error.message);
      }
      if (
        (runnerDispatched || isRunDeadlineDispatchRefusal(error)) &&
        isSafeMutatingRunnerInfrastructureRetryError(error)
      ) {
        const runningWithEnvironmentFailure = runEnvironmentFailedRun(
          effectiveRunning,
          error,
        );
        if (
          runnerInfrastructureRetryCount(runningWithEnvironmentFailure, [
            "destroy.retry_scheduled",
          ]) >= RUNNER_INFRASTRUCTURE_RETRY_LIMIT
        ) {
          await this.#billing.releaseApplyBilling(planRun);
          const failed = await this.#failApplyRun(
            runningWithEnvironmentFailure,
            leaseToken,
            profile,
            startedAt,
            "destroy.failed",
            runnerInfrastructureRetryExhaustedError("destroy_apply"),
            true,
          );
          if (failed.finishedAt !== undefined) {
            await this.#recordDestroyRunnerMinuteUsage({
              run: failed,
              startedAt,
              finishedAt: failed.finishedAt,
              current: isPreProviderRunnerRefusal(error)
                ? "refusal"
                : "execution",
            });
          }
          return {
            applyRun: failed,
            capsule: publicCapsule(capsule),
          };
        }
        const queued =
          await this.#requeueApplyRunAfterRunnerInfrastructureError(
            runningWithEnvironmentFailure,
            leaseToken,
            profile,
            startedAt,
            error,
            "destroy_apply",
          );
        if (queued) {
          const retryError = new OpenTofuControllerError(
            "failed_precondition",
            `retryable_runner_infrastructure_error: destroy apply run ${queued.id} requeued after runner infrastructure failure`,
            { reason: RUNNER_INFRASTRUCTURE_REQUEUED_REASON },
          );
          if (
            !isPreProviderRunnerRefusal(error) &&
            queued.updatedAt !== undefined
          ) {
            await this.#recordRunnerMinuteUsage({
              workspaceId: queued.workspaceId,
              runId: queued.id,
              capsuleId: queued.capsuleId,
              startedAt,
              finishedAt: queued.updatedAt,
            });
          }
          throw retryError;
        }
      }
      await this.#billing.releaseApplyBilling(planRun);
      const lifecycleError = lifecycleActionErrorEvidence(error);
      // A pre_destroy action that succeeded right before a renewal failure
      // is still a Capsule mutation; never drop it with the renewal error.
      const completedLifecycle = lifecycleError
        ? undefined
        : completedPreDestroyOutcome(error);
      const lifecycleActionDispatched =
        lifecycleError?.actionDispatched === true ||
        completedLifecycle !== undefined;
      const lifecycleOutcome = lifecycleError?.outcome ?? completedLifecycle;
      const failed = await this.#failApplyRun(
        effectiveRunning,
        leaseToken,
        profile,
        startedAt,
        "destroy.failed",
        error,
        runnerDispatched,
        lifecycleActionDispatched,
        lifecycleOutcome,
      );
      if (failed.finishedAt !== undefined) {
        await this.#recordDestroyRunnerMinuteUsage({
          run: failed,
          startedAt,
          finishedAt: failed.finishedAt,
          current: runnerDispatched && !isPreProviderRunnerRefusal(error)
            ? "execution"
            : "refusal",
        });
      }
      return {
        applyRun: failed,
        capsule: publicCapsule(capsule),
      };
    }
  }

  /**
   * Best-effort retirement of a destroyed Capsule's run-scoped sensitive input
   * material. A failure only leaves a sealed orphan blob that a later destroy
   * can still remove, so it never fails the terminal destroy.
   *
   * It deliberately does NOT require the destroy plan to have pinned a
   * descriptor: a destroy plan wires no run-scoped inputs at all, and the
   * Capsule whose profile drifted into an unreadable shape is exactly the one
   * whose material most needs clearing. The owner fence inside `retire` is what
   * proves whose material this is, and a Capsule that never had any is a
   * no-op.
   */
  async #retireRuntimeInputsAfterDestroy(input: {
    readonly planRun: PlanRun;
    readonly applyRun: ApplyRun;
    readonly inputs: PlanRunInputs | undefined;
  }): Promise<void> {
    const materializer = this.#runtimeInputMaterializer;
    // No materializer means no lane could ever have minted material for this
    // Capsule, so there is nothing to retire and nothing to report.
    if (!materializer) return;
    try {
      if (!input.planRun.capsuleId) {
        throw new TypeError("retirement authority is invalid");
      }
      const capsule = await this.#requireCapsule(input.planRun.capsuleId);
      if (capsule.status !== "destroyed") {
        throw new TypeError("Capsule is not terminal");
      }
      await materializer.retire({
        workspaceId: capsule.workspaceId,
        capsuleId: capsule.id,
        installConfigId: capsule.installConfigId,
      });
    } catch (error) {
      log.warn("deploy_control.runtime_input_retirement_deferred", {
        planRunId: input.planRun.id,
        applyRunId: input.applyRun.id,
        capsuleId: input.planRun.capsuleId,
        message: errorMessage(error),
      });
    }
  }

  async #retireModuleVariableMaterializationAfterDestroy(input: {
    readonly planRun: PlanRun;
    readonly applyRun: ApplyRun;
    readonly inputs: PlanRunInputs | undefined;
  }): Promise<void> {
    const expectedDigest =
      input.inputs?.moduleVariableMaterializationDigest;
    if (!expectedDigest) return;
    const retire = this.#moduleVariableMaterializer?.retire;
    if (!retire) {
      log.warn("deploy_control.module_variable_retirement_deferred", {
        planRunId: input.planRun.id,
        applyRunId: input.applyRun.id,
        capsuleId: input.planRun.capsuleId,
        reason: "retirement_port_unavailable",
      });
      return;
    }
    try {
      if (
        !input.planRun.capsuleId ||
        !MODULE_VARIABLE_MATERIALIZATION_DIGEST.test(expectedDigest) ||
        !input.inputs
      ) {
        throw new TypeError("retirement authority is invalid");
      }
      const capsule = await this.#requireCapsule(input.planRun.capsuleId);
      if (capsule.status !== "destroyed") {
        throw new TypeError("Capsule is not terminal");
      }
      const installConfig = await this.#store.getInstallConfig(
        capsule.installConfigId,
      );
      if (!installConfig) {
        throw new TypeError("InstallConfig is missing");
      }
      let resolvedProviderBindings: readonly ResolvedCapsuleProviderBinding[];
      if (input.planRun.destroyConnectionRecovery) {
        // Retirement runs after the atomic destroy commit. Verify that exact
        // commit, then read the immutable pre-destroy cursor for its account
        // proof; never use this historical projection for mint or dispatch.
        const committed = await this.#currentStatePlanRunForCapsule(capsule);
        const priorId = input.planRun.capsuleCurrentStateVersionId;
        const prior = priorId ? await this.#store.getStateVersion(priorId) : undefined;
        if (!committed || committed.id !== input.planRun.id || committed.appliedApplyRunId !== input.applyRun.id ||
          input.applyRun.status !== "succeeded" || !prior || !stateVersionMatchesCapsuleScope(capsule, prior) ||
          prior.generation !== input.planRun.baseStateGeneration || input.planRun.requiredProviderRequirements === undefined) {
          throw new TypeError("destroy retirement provenance is unavailable");
        }
        const profile = await this.#requireRunnerProfile(input.planRun.runnerProfileId);
        resolvedProviderBindings = await this.#resolveDestroyConnectionRecovery(
          { ...capsule, currentStateVersionId: prior.id, currentStateGeneration: prior.generation },
          providerBindingResolutionRequirements(input.planRun.requiredProviderRequirements, profile),
          input.planRun.destroyConnectionRecovery,
          { evidencePurpose: "retirement" },
        );
      } else {
        resolvedProviderBindings = (await this.#resolveRunProviderBindings(input.planRun)) ?? [];
      }
      await retire.call(this.#moduleVariableMaterializer, {
        expectedDigest,
        plannedVariables: moduleVariableMaterializerPlannedVariables(
          installConfig,
          input.inputs.variables,
        ),
        capsuleExecutionAuthorityEpoch:
          input.planRun.capsuleExecutionAuthorityEpoch ?? 1,
        capsule,
        installConfig,
        resolvedProviderBindings,
        variables: moduleVariableMaterializerInputVariables(
          installConfig,
          input.inputs.variables,
        ),
      });
    } catch {
      // Accounts live-grant checks already deny a destroyed Capsule and retry
      // physical deletion best-effort. The provider teardown + atomic Capsule
      // terminal commit are authoritative, so a cleanup outage must never
      // rewrite that success as a retryable destroy or recreate the client.
      log.warn("deploy_control.module_variable_retirement_deferred", {
        planRunId: input.planRun.id,
        applyRunId: input.applyRun.id,
        capsuleId: input.planRun.capsuleId,
        reason: "best_effort_cleanup_failed",
      });
    }
  }

  async #materializeRuntimeSecretFileAfterApply(input: {
    readonly capsule: Capsule;
    readonly commands: readonly ReleaseActivationAction[];
  }): Promise<RuntimeSecretFileBundle | undefined> {
    const hasRunnerCommand = input.commands.some(
      (action) =>
        action.kind !== "resource_migration" &&
        action.executor !== "operator",
    );
    if (!hasRunnerCommand) return undefined;
    const installConfig = await this.#store.getInstallConfig(
      input.capsule.installConfigId,
    );
    if (!installConfig) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "runtime secret file InstallConfig is unavailable",
      );
    }
    if (
      installConfig.runtimeBindingMaterialization?.runtimeSecretFile ===
      undefined
    ) {
      return undefined;
    }
    if (!this.#runtimeSecretFileMaterializer) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "runtime secret file materializer is unavailable",
      );
    }
    return await this.#runtimeSecretFileMaterializer.materialize({
      workspaceId: input.capsule.workspaceId,
      capsuleId: input.capsule.id,
      installConfigId: installConfig.id,
      phase: "post_apply",
    });
  }

  async #convergeSourceLaneAfterCommit(capsule: Capsule): Promise<void> {
    try {
      await convergeOwnedSourceLane(this.#store, capsule.sourceId, () => new Date(this.#now()));
    } catch (error) {
      // Applied state is already committed. Polling and revision creation also
      // converge this lane and recover a failed post-commit write.
      log.warn("deploy_control.source_lane_convergence_failed", { capsuleId: capsule.id, error: errorMessage(error) });
    }
  }

  async #requireRunnerProfile(id: string): Promise<RunnerProfile> {
    requireNonEmptyString(id, "runnerProfileId");
    const configuredProfile = this.#runnerProfilesById.get(id);
    if (configuredProfile) return configuredProfile;
    const profile = await this.#store.getRunnerProfile(id);
    if (!profile) {
      throw new OpenTofuControllerError(
        "not_found",
        `runner profile ${id} not found`,
      );
    }
    return profile;
  }

  async #requirePlanRun(id: string): Promise<PlanRun> {
    const planRun = await this.#store.getPlanRun(id);
    if (!planRun) {
      throw new OpenTofuControllerError(
        "not_found",
        `plan run ${id} not found`,
      );
    }
    return planRun;
  }

  async #requireCapsule(id: string): Promise<Capsule> {
    return await requireCapsule(this.#store, id);
  }

  /**
   * Captures the active Workspace management fence before any asynchronous
   * Plan/Apply preparation. The atomic store admission remains authoritative;
   * this early read only prevents known draining/released Workspaces from
   * spending time assembling inputs and gives callers a stable precondition.
   */
  async #captureWorkspaceManagementAuthority(
    workspaceId: string,
    expected?: WorkspaceManagementAuthority,
  ): Promise<WorkspaceManagementAuthority> {
    if (expected !== undefined) {
      assertWorkspaceManagementAuthorityInput(expected, workspaceId);
    }
    const management = await this.#store.getWorkspaceManagement(workspaceId);
    if (
      !management ||
      management.workspaceId !== workspaceId ||
      management.managementState !== "active" ||
      (expected !== undefined && management.managementEpoch !== expected.managementEpoch)
    ) {
      throw workspaceManagementAdmissionConflictError();
    }
    return {
      workspaceId: management.workspaceId,
      managementState: "active",
      managementEpoch: management.managementEpoch,
    };
  }

  /**
   * Read-only gate used when repairing an already durable queued Apply/Plan.
   * The row's original persisted authority must still match the current active
   * Workspace epoch; missing authority fails closed and is never backfilled.
   */
  async #queuedRunHasCurrentManagementAuthority(input: {
    readonly id: string;
    readonly workspaceId: string;
    readonly kind: "plan" | "apply";
  }): Promise<boolean> {
    const [authority, management] = await Promise.all([
      this.#store.getRunManagementAuthority({
        id: input.id,
        workspaceId: input.workspaceId,
        kind: input.kind,
      }),
      this.#store.getWorkspaceManagement(input.workspaceId),
    ]);
    return (
      authority?.workspaceId === input.workspaceId &&
      authority.managementState === "active" &&
      management?.workspaceId === input.workspaceId &&
      management.managementState === "active" &&
      authority.managementEpoch === management.managementEpoch
    );
  }

  /**
   * Confirms that a PlanRun idempotency probe targets a durable existing row
   * under a real Workspace. This is intentionally separate from management
   * state: missing Workspace authority must never become a drain bypass.
   */
  async #existingPlanReadAllowedDuringQuiescence(
    workspaceId: string,
    planRunId: string,
  ): Promise<boolean> {
    const existing = await this.#store.getPlanRun(planRunId);
    if (!existing || existing.workspaceId !== workspaceId) return false;
    return (await this.#store.getWorkspace(workspaceId)) !== undefined;
  }

  async #requireCurrentPlannedCapsule(planRun: PlanRun): Promise<Capsule> {
    if (!planRun.capsuleId) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "PlanRun does not target an existing Capsule",
      );
    }
    const capsule = await this.#requireCapsule(planRun.capsuleId);
    validatePlannedCapsuleCurrent({ planRun, capsule: capsule });
    const currentEpoch =
      await this.#store.getCapsuleExecutionAuthorityEpoch(capsule.id);
    // Legacy Plan rows predate the explicit field and therefore belong only to
    // epoch 1. Once an immutable authority replacement advances the Capsule,
    // absence must fail closed rather than granting the legacy row the new
    // epoch by implication.
    const plannedEpoch = planRun.capsuleExecutionAuthorityEpoch ?? 1;
    if (currentEpoch !== plannedEpoch) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `capsule ${capsule.id} execution authority changed since PlanRun ${planRun.id}`,
        { reason: "capsule_execution_authority_changed" },
      );
    }
    return capsule;
  }

  async #scheduledUninstallPlanIdentity(planRun: PlanRun, capsule: Capsule): Promise<{
    readonly id: string;
    readonly destroyPlanRunId: string;
  } | undefined> {
    const ownership = await this.#appOwnership?.getOwnership(capsule.id);
    return scheduledUninstallPlanIdentity(planRun, capsule, ownership?.ownerAccountId);
  }

  async #requireScheduledUninstallAuthorization(capsule: Capsule): Promise<void> {
    const reason = await scheduledUninstallAuthorizationFailure(
      this.#store, capsule, this.#validateUninstallRequester, this.#appOwnership,
    );
    if (reason !== undefined) {
      throw new OpenTofuControllerError(
        "failed_precondition", "Scheduled uninstall requester is no longer authorized.", {
          reason, requesterSubject: capsule.uninstall?.requester?.subject,
          rejectedAt: this.#now(),
        },
      );
    }
  }

  async #requireLiveScheduledUninstallAuthorization(plan: PlanRun, apply: ApplyRun): Promise<void> {
    if ((plan.origin?.kind !== "scheduled_uninstall" && plan.createdBy !== "system:scheduled-uninstall") ||
      applyRunProviderMutationDispatched(apply)) return;
    const current = await this.#requireCapsule(plan.capsuleId ?? "");
    await this.#scheduledUninstallPlanIdentity(plan, current);
    await this.#requireScheduledUninstallAuthorization(current);
  }
}

/** Keep the exact refusal in the Run ledger even before the next finalizer tick. */
function scheduledUninstallRefusal(error: unknown): {
  readonly reason: string; readonly rejectedAt: number; readonly requesterSubject?: string;
} | undefined {
  if (!(error instanceof OpenTofuControllerError) || !error.details || typeof error.details !== "object") return undefined;
  const details = error.details as { reason?: unknown; rejectedAt?: unknown; requesterSubject?: unknown };
  if (typeof details.reason !== "string" ||
    !Object.values(UNINSTALL_AUTHORIZATION_REASONS).some((reason) => reason === details.reason) ||
    typeof details.rejectedAt !== "number" || !Number.isFinite(details.rejectedAt)) return undefined;
  return { reason: details.reason, rejectedAt: details.rejectedAt,
    ...(typeof details.requesterSubject === "string" ? { requesterSubject: details.requesterSubject } : {}),
  };
}

/** A finalizer Plan is authorized only by the request that named this Plan. */
function scheduledUninstallPlanIdentity(
  planRun: PlanRun,
  capsule: Capsule,
  ownerAccountId: string | undefined,
): { readonly id: string; readonly destroyPlanRunId: string } | undefined {
  const origin = planRun.origin;
  const legacy = planRun.createdBy === "system:scheduled-uninstall";
  if (origin?.kind !== "scheduled_uninstall" && !legacy) return undefined;
  const uninstall = capsule.uninstall;
  if (
    planRun.operation !== "destroy" || capsule.status !== "uninstalled" ||
    uninstall === undefined || uninstall.phase === "cancelled" || uninstall.blockedReason !== undefined ||
    uninstall.destroyPlanRunId !== planRun.id ||
    (origin?.kind === "scheduled_uninstall" && (
      origin.uninstallId !== uninstall.id ||
      planRun.createdBy !== (ownerAccountId ?? "system:scheduled-uninstall") ||
      planRun.id !== `plan_${uninstall.id.replace(/[^0-9a-zA-Z]/gu, "")}a${uninstall.destroyAttempts ?? 1}`
    ))
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `scheduled uninstall changed before PlanRun ${planRun.id} could apply`,
      { reason: "capsule_uninstall_changed" },
    );
  }
  return { id: uninstall.id, destroyPlanRunId: planRun.id };
}

const MODULE_VARIABLE_MATERIALIZATION_DIGEST = /^sha256:[0-9a-f]{64}$/u;
const OPENTOFU_MODULE_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;

function hasModuleVariableMaterialization(
  installConfig: InstallConfig,
): boolean {
  try {
    return accountsOidcModuleVariableProfile(installConfig) !== undefined;
  } catch (error) {
    throw moduleVariableMaterializationError(errorMessage(error));
  }
}

function moduleVariableMaterializerInputVariables(
  installConfig: InstallConfig,
  variables: Readonly<Record<string, JsonValue>>,
): Readonly<Record<string, JsonValue>> {
  const { sourceNames, additionalInputNames } =
    requireValidModuleVariableProfile(installConfig);
  const selected: Record<string, JsonValue> = {};
  const allowedNames = new Set([...sourceNames, ...additionalInputNames]);
  for (const name of allowedNames) {
    const value = variables[name];
    if (value === undefined) continue;
    if (
      value !== null &&
      !isPublicModuleVariableScalar(value)
    ) {
      throw moduleVariableMaterializationError(
        `materializer input ${name} is not safe public scalar metadata`,
      );
    }
    selected[name] = value;
  }
  return selected;
}

function moduleVariableMaterializerPlannedVariables(
  installConfig: InstallConfig,
  variables: Readonly<Record<string, JsonValue>>,
): Readonly<Record<string, JsonValue>> {
  const { targetNames } = requireValidModuleVariableProfile(installConfig);
  const selected: Record<string, JsonValue> = {};
  for (const name of targetNames) {
    const value = variables[name];
    if (value === undefined) {
      throw moduleVariableMaterializationError(
        `reviewed Plan is missing materialized variable ${name}`,
      );
    }
    selected[name] = value;
  }
  return selected;
}

function requireValidModuleVariableProfile(installConfig: InstallConfig): {
  readonly profile: AccountsOidcModuleVariableProfile;
  readonly sourceNames: readonly string[];
  readonly targetNames: readonly string[];
  readonly additionalInputNames: readonly string[];
} {
  let profile: AccountsOidcModuleVariableProfile | undefined;
  try {
    profile = accountsOidcModuleVariableProfile(installConfig);
  } catch (error) {
    throw moduleVariableMaterializationError(errorMessage(error));
  }
  if (!profile) {
    throw moduleVariableMaterializationError("declaration is missing");
  }
  const sourceNames = [profile.publicUrlVariable];
  const targetNames = [
    profile.accountsUrlVariable,
    profile.issuerUrlVariable,
    profile.clientIdVariable,
    profile.redirectUriVariable,
    ...(profile.ownerSubjectVariable !== undefined ? [profile.ownerSubjectVariable] : []),
  ];
  const additionalInputNames: readonly string[] = [];
  const publicNames = [...sourceNames, ...targetNames, ...additionalInputNames];
  if (
    publicNames.some(
      (name) =>
        typeof name !== "string" || !OPENTOFU_MODULE_VARIABLE_NAME.test(name),
    ) ||
    publicNames.some(
      (name) =>
        typeof name !== "string" ||
        isSecretKey(name) ||
        name.toUpperCase() === "ENCRYPTION_KEY",
    ) ||
    new Set(publicNames).size !== publicNames.length
  ) {
    throw moduleVariableMaterializationError(
      "declaration contains an invalid, duplicate, or secret-shaped variable name",
    );
  }
  return {
    profile,
    sourceNames,
    targetNames,
    additionalInputNames,
  };
}

function isPublicModuleVariableScalar(value: JsonValue): boolean {
  if (typeof value === "string") return !containsSecretLikeString(value);
  if (typeof value === "number") return Number.isFinite(value);
  return typeof value === "boolean";
}

function requireValidModuleVariableMaterialization(
  installConfig: InstallConfig,
  result: CapsuleModuleVariableMaterialization | undefined,
): CapsuleModuleVariableMaterialization {
  const { profile, targetNames } =
    requireValidModuleVariableProfile(installConfig);
  if (!result) {
    throw moduleVariableMaterializationError(
      "declared materialization did not return values",
    );
  }
  if (!MODULE_VARIABLE_MATERIALIZATION_DIGEST.test(result.digest)) {
    throw moduleVariableMaterializationError("digest is invalid");
  }
  const actualNames = Object.keys(result.variables).sort();
  const expectedNames = [...targetNames].sort();
  if (
    actualNames.length !== expectedNames.length ||
    actualNames.some((name, index) => name !== expectedNames[index])
  ) {
    throw moduleVariableMaterializationError(
      "host returned variables outside the exact declared target set",
    );
  }
  const valid =
    isBoundedNonSecretString(
      result.variables[profile.issuerUrlVariable],
    ) &&
    isBoundedNonSecretString(
      result.variables[profile.clientIdVariable],
    ) &&
    isBoundedNonSecretString(
      result.variables[profile.accountsUrlVariable],
    ) &&
    isBoundedNonSecretString(
      result.variables[profile.redirectUriVariable],
    ) &&
    (profile.ownerSubjectVariable === undefined ||
      isBoundedNonSecretString(result.variables[profile.ownerSubjectVariable]));
  if (!valid) {
    throw moduleVariableMaterializationError(
      "host returned an invalid or secret-shaped public OIDC value",
    );
  }
  return result;
}

function isBoundedNonSecretString(value: JsonValue | undefined): boolean {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    new TextEncoder().encode(value).byteLength <= 4_096 &&
    !containsSecretLikeString(value)
  );
}

function assertPinnedModuleVariableValues(
  variables: Readonly<Record<string, JsonValue>> | undefined,
  materialization: CapsuleModuleVariableMaterialization,
): void {
  const actual = variables ?? {};
  for (const [name, value] of Object.entries(materialization.variables)) {
    if (actual[name] !== value) {
      throw moduleVariableMaterializationError(
        `materialized variable ${name} changed after preparation`,
      );
    }
  }
}

function moduleVariableMaterializationError(
  detail: string,
): OpenTofuControllerError {
  return new OpenTofuControllerError(
    "failed_precondition",
    `module_variable_materialization_failed: ${redactString(detail)}`,
    { reason: "module_variable_materialization_failed" },
  );
}

function isEligibleAutomaticPlan(plan: PlanRun): boolean {
  // A known empty change list may still publish changed outputs. An unknown
  // list cannot establish that approval for a destructive change is unnecessary.
  return plan.autoApplyRequested === true && plan.status === "succeeded" &&
    plan.policy.status === "passed" && plan.operation === "update" && plan.driftCheck !== true && plan.requiresApproval !== true &&
    Array.isArray(plan.planResourceChanges);
}

async function assertApplyRunCreationAuthority(
  run: ApplyRun,
  planRun: PlanRun,
  profile: RunnerProfile,
  expected: ApplyExpectedGuard,
): Promise<void> {
  if (
    run.planRunId !== planRun.id ||
    run.workspaceId !== planRun.workspaceId ||
    run.capsuleId !== planRun.capsuleId ||
    run.operation !== planRun.operation ||
    run.runnerProfileId !== profile.id ||
    (await stableJsonDigest(run.expected)) !==
      (await stableJsonDigest(expected)) ||
    (await stableJsonDigest(run.stateBackend)) !==
      (await stableJsonDigest(profile.stateBackend))
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `ApplyRun id ${run.id} is already bound to different run authority`,
    );
  }
}

function assertExactApplyRunResponse(
  response: ApplyRunResponse,
  expectedApplyRunId: string,
): void {
  if (response.applyRun.id !== expectedApplyRunId) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `ApplyRun recovery did not return exact ApplyRun ${expectedApplyRunId}`,
    );
  }
}

function isEligibleLegacySourcelessPlan(planRun: PlanRun): boolean {
  const source = planRun.source as unknown;
  if (!source || typeof source !== "object" || Array.isArray(source)) {
    return false;
  }
  const record = source as Readonly<Record<string, unknown>>;
  const retiredGeneratedRoot =
    record.kind === "local" &&
    typeof record.path === "string" &&
    record.path.startsWith("/resource-shape/");
  const retiredUploadProjection =
    record.kind === "git" &&
    typeof record.url === "string" &&
    record.url.startsWith("https://uploads.takosumi.com/") &&
    typeof record.commit === "string" &&
    /^[0-9a-f]{64}$/i.test(record.commit);
  return (
    (retiredGeneratedRoot || retiredUploadProjection) &&
    typeof planRun.sourceSnapshotId === "string" &&
    planRun.sourceSnapshotId.length > 0 &&
    (planRun.appliedApplyRunId === undefined ||
      (typeof planRun.appliedApplyRunId === "string" &&
        planRun.appliedApplyRunId.length > 0))
  );
}

function rollbackChangedInputsAreNonSecret(current: InstallConfig, historical: InstallConfig): boolean {
  const keys = new Set([...Object.keys(current.variableMapping), ...Object.keys(historical.variableMapping)]);
  const currentPublic = redactedInstallConfigVariableMapping(current);
  const historicalPublic = redactedInstallConfigVariableMapping(historical);
  const isReviewed = (config: InstallConfig, name: string) =>
    Boolean(config.internal?.repositoryInstallUxDigest &&
      config.variablePresentation?.some(input => input.name === name && input.secret !== true));
  for (const key of keys) {
    const currentValue = stableStringify([current.variableMapping[key]]);
    const historicalValue = stableStringify([historical.variableMapping[key]]);
    if (currentValue === historicalValue) continue;
    if (!isReviewed(current, key) || !isReviewed(historical, key) ||
      currentValue !== stableStringify([currentPublic[key]]) ||
      historicalValue !== stableStringify([historicalPublic[key]])) return false;
  }
  return true;
}

/** Rollback never revives an earlier grant or private runtime wiring. */
function sameRollbackRuntimeDeclarations(current: InstallConfig, historical: InstallConfig): boolean {
  const declarations = (config: InstallConfig) => [
    config.sourceBuild ?? null,
    config.privateRunFiles ?? [],
    config.lifecycleActions ?? [],
    config.interfaceBlueprints ?? [],
    config.requiredInterfaces ?? [],
    config.runtimeBindingMaterialization ?? null,
  ];
  return stableStringify(declarations(current)) === stableStringify(declarations(historical));
}

function normalizeAppliedModulePath(
  path: string | undefined,
): string | undefined {
  const value = path?.trim();
  if (!value || value === ".") return undefined;
  const normalized = value.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!normalized || normalized === ".") return undefined;
  return normalized.replace(/\/+$/g, "");
}

function isPlainRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stateVersionMatchesCapsuleScope(
  capsule: Capsule,
  stateVersion: StateVersion,
): boolean {
  return (
    typeof stateVersion.id === "string" &&
    stateVersion.id.trim() !== "" &&
    stateVersion.workspaceId === capsule.workspaceId &&
    stateVersion.capsuleId === capsule.id &&
    stateVersion.environment === capsule.environment &&
    Number.isSafeInteger(stateVersion.generation) &&
    stateVersion.generation >= 1 &&
    typeof stateVersion.createdByRunId === "string" &&
    stateVersion.createdByRunId.trim() !== ""
  );
}

function stateVersionMatchesCapsuleCurrent(
  capsule: Capsule,
  stateVersion: StateVersion,
): boolean {
  return (
    stateVersionMatchesCapsuleScope(capsule, stateVersion) &&
    stateVersion.id === capsule.currentStateVersionId &&
    stateVersion.generation === capsule.currentStateGeneration
  );
}

function isOpenTofuOperation(value: unknown): value is PlanRun["operation"] {
  return value === "create" || value === "update" || value === "destroy";
}

function applyRunMatchesStateVersion(
  capsule: Capsule,
  stateVersion: StateVersion,
  applyRun: ApplyRun,
): boolean {
  const expected = applyRun.expected;
  return (
    applyRun.id === stateVersion.createdByRunId &&
    typeof applyRun.planRunId === "string" &&
    applyRun.planRunId.trim() !== "" &&
    applyRun.workspaceId === capsule.workspaceId &&
    applyRun.capsuleId === capsule.id &&
    isOpenTofuOperation(applyRun.operation) &&
    (applyRun.status === "succeeded" || applyRun.status === "failed") &&
    applyRun.stateVersionId === stateVersion.id &&
    expected !== undefined &&
    expected !== null &&
    typeof expected === "object" &&
    expected.capsuleId === capsule.id &&
    expected.planRunId === applyRun.planRunId
  );
}

function planRunMatchesAppliedState(
  capsule: Capsule,
  stateVersion: StateVersion,
  applyRun: ApplyRun,
  planRun: PlanRun,
): boolean {
  const expectedCurrentStateVersionId =
    applyRun.expected?.currentStateVersionId ?? null;
  const plannedCurrentStateVersionId =
    planRun.capsuleCurrentStateVersionId ?? null;
  const source = planRun.source as unknown;
  const context = planRun.capsuleContext;
  return (
    planRun.id === applyRun.planRunId &&
    planRun.workspaceId === capsule.workspaceId &&
    planRun.capsuleId === capsule.id &&
    planRun.status === "succeeded" &&
    isOpenTofuOperation(planRun.operation) &&
    planRun.operation === applyRun.operation &&
    (planRun.appliedApplyRunId === undefined ||
      planRun.appliedApplyRunId === applyRun.id) &&
    typeof planRun.sourceSnapshotId === "string" &&
    planRun.sourceSnapshotId.trim() !== "" &&
    source !== null &&
    typeof source === "object" &&
    !Array.isArray(source) &&
    (!capsule.sourceId ||
      (source as { readonly kind?: unknown }).kind === "git") &&
    expectedCurrentStateVersionId === plannedCurrentStateVersionId &&
    (planRun.baseStateGeneration === undefined ||
      (Number.isSafeInteger(planRun.baseStateGeneration) &&
        planRun.baseStateGeneration + 1 === stateVersion.generation)) &&
    (context === undefined ||
      context === null ||
      (context.workspaceId === capsule.workspaceId &&
        context.capsuleId === capsule.id &&
        context.environment === capsule.environment))
  );
}

function restoreRunMatchesStateVersion(
  capsule: Capsule,
  stateVersion: StateVersion,
  restoreRun: Run | undefined,
): restoreRun is Run & { readonly restoredFromStateVersionId: string } {
  return (
    restoreRun !== undefined &&
    restoreRun.id === stateVersion.createdByRunId &&
    restoreRun.type === "restore" &&
    restoreRun.status === "succeeded" &&
    restoreRun.workspaceId === capsule.workspaceId &&
    restoreRun.capsuleId === capsule.id &&
    restoreRun.environment === capsule.environment &&
    restoreRun.restoredStateVersionId === stateVersion.id &&
    typeof restoreRun.restoredFromStateVersionId === "string" &&
    restoreRun.restoredFromStateVersionId.trim() !== ""
  );
}

const PROVIDER_LOCKFILE_ARTIFACT_MAX_BYTES = 1024 * 1024;
const PROVIDER_LOCKFILE_CONTENT_TYPE = "application/vnd.opentofu.lock.hcl";

/**
 * Validates the private lockfile continuity metadata before a plan can become
 * terminal. Current runners return an object (provider-using) or explicit null
 * (proven provider-free); an absent field is intentionally retained as the
 * historical/older-runner unknown state and is not upgraded here.
 */
function assertProviderLockArtifactContinuity(
  runId: string,
  requiredProviders: readonly string[],
  providerLockDigest: string | undefined,
  artifact: OpenTofuPlanArtifact | null | undefined,
): void {
  if (artifact === undefined) return;
  const externalProviders = requiredProviders.filter(
    (provider) => !isOpenTofuBuiltinProviderSource(provider),
  );
  if (artifact === null) {
    if (externalProviders.length > 0 || providerLockDigest !== undefined) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "provider lockfile artifact is explicitly absent for a provider-using plan",
      );
    }
    return;
  }
  if (artifact.kind === "runner-local") {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "provider lockfile artifact must be promoted to durable storage before the PlanRun can complete",
    );
  }
  if (
    (artifact.kind !== "object-storage" && artifact.kind !== "local") ||
    typeof artifact.ref !== "string" ||
    artifact.ref.trim().length === 0 ||
    !/^sha256:[0-9a-f]{64}$/u.test(artifact.digest) ||
    providerLockDigest === undefined ||
    !/^sha256:[0-9a-f]{64}$/u.test(providerLockDigest) ||
    providerLockDigest !== artifact.digest ||
    typeof artifact.sizeBytes !== "number" ||
    !Number.isSafeInteger(artifact.sizeBytes) ||
    artifact.sizeBytes < 0 ||
    artifact.sizeBytes > PROVIDER_LOCKFILE_ARTIFACT_MAX_BYTES ||
    artifact.contentType !== PROVIDER_LOCKFILE_CONTENT_TYPE ||
    (artifact.createdAt !== undefined &&
      (typeof artifact.createdAt !== "number" ||
        !Number.isFinite(artifact.createdAt)))
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "provider lockfile artifact metadata is invalid",
    );
  }
  if (
    artifact.kind === "local" &&
    artifact.ref !== `local-opentofu://runs/${runId}/provider-lockfile`
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "provider lockfile artifact ref does not match the PlanRun",
    );
  }
  if (
    artifact.kind === "object-storage" &&
    !providerLockfileObjectRefMatchesRun(artifact.ref, runId)
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "provider lockfile object-storage ref does not match the PlanRun",
    );
  }
}

function providerLockfileObjectRefMatchesRun(ref: string, runId: string): boolean {
  const sanitizedRunId = runId.replace(/[^a-zA-Z0-9._-]+/g, "_");
  return (
    /^r2:\/\/[^/]+\//u.test(ref) &&
    (ref.endsWith(`/runs/${runId}/provider-lockfile.hcl`) ||
      ref.endsWith(`/runs/${sanitizedRunId}/provider-lockfile.hcl`) ||
      ref.endsWith(`/opentofu-plan-runs/${sanitizedRunId}/provider-lockfile.hcl`))
  );
}

/**
 * The control handed to a runner adapter: the renewal-owned cancellation
 * signal plus, when the dispatching host has a wall-time limit, its deadline.
 */
function runnerExecutionControl(
  signal: AbortSignal,
  deadlineAt: number | undefined,
  runLease?: RunExecutionControl["runLease"],
): RunExecutionControl {
  return { signal, ...(deadlineAt === undefined ? {} : { deadlineAt }), ...(runLease ? { runLease: { ...runLease } } : {}) };
}

/**
 * A system flow acting as the app's owner must still be that owner at the
 * epoch it read (see `DeployControlActorContext.actorOwnershipEpoch`).
 */
function assertActorIsAppOwner(
  context: DeployControlActorContext,
  ownership: { readonly ownerAccountId: string; readonly ownershipEpoch: number } | undefined,
): void {
  if (
    ownership === undefined ||
    ownership.ownerAccountId !== context.actor ||
    ownership.ownershipEpoch !== context.actorOwnershipEpoch
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "The app's owner changed before the Run was created",
      { reason: "app_owner_changed" },
    );
  }
}
