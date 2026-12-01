import { capsuleWithOwnershipForAdmission, sourceSyncAutoUpdateTarget, type SourceSyncAutoUpdateTarget, type SourceSyncPlanAdmission } from "./store.ts";
/**
 * OpenTofu-native deployment-control-plane domain.
 *
 * Takosumi owns the API-facing ledger and policy gate. RunnerProfiles provide
 * provider allowlists, state-backend ownership, and runner substrate choice.
 * A profile's open executorId resolves through an explicitly injected runner
 * registry. The reference distribution binds its container adapter there; Core
 * has no vendor or label-based execution branch.
 *
 * This module hosts the controller and run-execution ceremony. Four cohesive
 * concerns live in sibling files and are composed in here:
 *   - `runner_profiles.ts` — default RunnerProfile seed data
 *   - `policy.ts`          — RunnerProfile policy engine
 *   - `validation.ts`      — request / source validation and identity guards
 *   - `projection.ts`      — output / diagnostic projection and redaction
 */

import type { JsonValue } from "takosumi-contract";
import type {
  ApplyRun,
  ApplyRunResponse,
  ProviderConnection,
  ConnectionResponse,
  CreateApplyRunRequest,
  CreateConnectionRequest,
  CreatePlanRunRequest,
  GetCapsuleResponse,
  GetStateVersionResponse,
  OutputResponse,
  InstallConfig,
  OpenTofuModuleSource,
  ListConnectionsResponse,
  ListStateVersionsResponse,
  ListRunnerProfilesResponse,
  PlanRun,
  PlanRunResponse,
  PolicyConfig,
  RunnerProfile,
  RunDiagnostic,
  RunStatus,
  RunExecutionArtifactIdentity,
  RunExecutionAuthority,
  TestConnectionResponse,
} from "@takosumi/internal/deploy-control-api";
import type {
  Capsule,
  CapsuleAdoptedSourceRevision,
} from "takosumi-contract/capsules";
import type {
  CredentialRecipe,
  CredentialRecipeResponse,
  ListCredentialRecipesResponse,
} from "takosumi-contract/credential-recipes";
import type { ConnectionVault } from "../../adapters/vault/mod.ts";
import type { OutputAllowlistEntry } from "takosumi-contract/install-configs";
import type {
  BillingSettings,
  CapsuleUsageSummary,
  UsageEvent,
} from "takosumi-contract/billing";
import type {
  CompatibilityCheckManagementContext,
  EnsureOwnedSourceRequest,
  SourcesService,
} from "../sources/mod.ts";
import { evaluateSourceUrl } from "../sources/url-policy.ts";
import { publicCapsule, publicPlanRun, redactRunApproval } from "./projection.ts";
import type {
  CapsuleCompatibilityReport,
  CapsuleCompatibilityReportResponse,
  CreateSourceCompatibilityCheckRequest,
} from "takosumi-contract/capsules";
import { InMemoryAppOwnershipStore } from "../app-ownership/store.ts";
import type {
  CreateSourceRequest,
  CreateSourceResponse,
  CreateSourceSyncRequest,
  CreateSourceSyncResponse,
  ListSourcesResponse,
  ListSourceSnapshotsResponse,
  PatchSourceRequest,
  RotateSourceHookSecretResponse,
  Source,
  SourceResponse,
  SourceSnapshot,
  SourceSyncRun,
} from "takosumi-contract/sources";
import type { PageParams } from "takosumi-contract/pagination";
import { stableJsonDigest, stableStringify } from "../../shared/runtime/digest.ts";
import { log } from "../../shared/log.ts";
import {
  capsuleLifecycleExpected,
  InMemoryOpenTofuControlStore,
  CapsuleStateVersionGuardConflict,
  CapsulePlanCreationFenceConflictError,
  WorkspaceManagementAdmissionConflictError,
  CapsuleStateGenerationGuardConflict,
  PlanRunPreparationConflictError,
  type OpenTofuControlStore,
  type CapsulePlanCreationFence,
  type WorkspaceManagementAuthority,
  type FreezeWorkspaceManagementExpectation,
  type PlanRunInputs,
  type RuntimeSecretRetirementDispatchClaimInput,
} from "./store.ts";
import type { AppListViewer } from "../app-ownership/list-visibility.ts";
export type { CapsulePlanCreationFence } from "./store.ts";
import { OpenTofuControllerError, requireNonEmptyString, structuredErrorReason } from "./errors.ts";
import {
  type ActivityRecorder,
  NOOP_ACTIVITY_RECORDER,
  type RecordActivityInput,
} from "../activity/mod.ts";
import {
  assertRunnerProfileCatalog,
  createDefaultRunnerProfiles,
  DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
  DEFAULT_OPENTOFU_RUNNER_PROFILE_ID,
  executionEvidenceAuthoritiesEqual,
} from "./runner_profiles.ts";
import { evaluatePolicy } from "./policy.ts";
import {
  normalizeProviders,
  normalizeVariables,
  validateOperation,
  validatePlannedCapsuleCurrent,
  validateSource,
} from "./validation.ts";
import {
  errorDiagnostic,
  errorMessage,
  normalizePlanArtifact,
  normalizePlanSummary,
  redactRunDiagnostics,
  stateLockEvidence,
} from "./projection.ts";
import {
  evaluateActionPolicy,
  evaluateQuotaPolicy,
  evaluateResourceAllowlist,
  evaluateScopeBoundary,
} from "takosumi-policy";
import { type RootProviderBinding } from "takosumi-rootgen";
import type {
  Run,
  RunCostInfo,
  RunEventsResponse,
  RunLogsResponse,
  RunType,
} from "takosumi-contract/runs";
import type {
  CreateRestoreRequest,
} from "takosumi-contract/backups";
import type { Output } from "takosumi-contract/outputs";
import type { StateVersion } from "takosumi-contract/state-versions";
import type {
  CapsuleCurrentResourceInventoryResponse,
} from "takosumi-contract/current-resource-inventory";
import { getCapsuleAdoptedSourceSnapshot, getDestroyedCapsuleReinstallSource } from "./capsule_source_revision.ts";
import { recoveryPlanForStateVersion } from "./operator_state_recovery.ts";
import type { ArtifactReferenceAllocator } from "../../adapters/storage/artifact-references.ts";
import type {
  RuntimeSecretFileMaterializer,
} from "./runtime_secret_file_materializer.ts";
import { projectApplyRun, projectPlanRun } from "./projection_run.ts";
import {
  type CapsuleCoordination,
  type LeaseHandle,
  withCapsuleLease,
  withPlanLease,
} from "./capsule_lease.ts";
import {
  ConnectionsService,
  resolvedProviderBindingsDigest,
  type ResolvedCapsuleProviderBinding,
} from "../connections/mod.ts";
import { SourceLifecycleService } from "./source_lifecycle.ts";
import type {
  CapsuleModuleVariableMaterializer,
} from "./module_variable_materializer.ts";
import { ConnectionManagement } from "./connection_management.ts";
import { CapsuleQuery } from "./capsule_query.ts";
import { getCurrentResourceInventory } from "./current_resource_inventory.ts";
import { RunQueryService } from "./run_query.ts";
import {
  BillingService,
  DISABLED_BILLING_SETTINGS,
} from "./billing_service.ts";
import type {
  BillingEnforcement,
  QuotaPolicy,
  ShowbackRater,
} from "takosumi-contract/billing";
import type { ObservabilitySink } from "../observability/mod.ts";
import { UsageReportingService } from "./usage_service.ts";
export type { ProviderInstallationEvidence } from "./audit_events.ts";
export { auditEvent, providerInstallationAuditEvents } from "./audit_events.ts";
export { defaultProviderMirrorRequiredForProfile } from "./runner_profiles.ts";
export {
  jsonRecordFromPublicOutputs,
  releaseActivationCommands,
  releaseActivationOutputs,
} from "./run-engine/release_activation.ts";
export type {
  ReleaseActivationAction,
  ReleaseActivationCommand,
  ReleaseActivationResourceMigration,
} from "./run-engine/release_activation.ts";
// The usage input-type vocabulary is owned by the usage service; re-exported here
// so the historical `./domains/deploy-control/mod.ts` import path stays stable.
export type { RecordMeteredUsageInput } from "./usage_service.ts";
import type { RecordMeteredUsageInput } from "./usage_service.ts";
import {
  canonicalProviderAddress,
  compactLayeredPolicy,
  evaluateCompatibilityReportAgainstPolicy,
  evaluateConfiguredProviderAllowlist,
  evaluateProviderInstallationPolicy,
  evaluateProviderLockfilePolicy,
  mergePolicyConfigs,
  requiredProvidersFromCompatibilityReport,
  withDefaultProviderSupplyChainPolicy,
} from "./provider_policy.ts";
import { DriftService } from "./drift_service.ts";
import { RunCredentialBroker } from "./run_credential_broker.ts";
import type {
  RuntimeInputMaterializer,
} from "./runtime_input_materializer.ts";
import { RunEnvResolver } from "./run_env_resolver.ts";
import { RunVerificationService } from "./run_verification.ts";
import { RUN_RENEWAL_INTERVAL_MS } from "./run_lifecycle.ts";
export {
  isTerminalStatus,
  NON_TERMINAL_RUN_STATUSES,
  RUN_HEARTBEAT_STALE_MS,
  RUN_RENEWAL_INTERVAL_MS,
} from "./run_lifecycle.ts";
import {
  PlanResolutionService,
  providerBindingsFromResolved,
} from "./plan_resolution.ts";
import {
  RunEngine,
  type ApplyRunInternalContext,
  type CreateCapsulePlanInternal,
  type DeployControlActorContext,
  type EnqueueRun,
  type OpenTofuRunDispatch,
  type PrivateRunFileGrantMinter,
  type ReleaseActivator,
  type RestoreRunLifecycleEvent,
  type RunDispatchControl,
} from "./run-engine/run_engine.ts";

// Re-export the shared error primitive and the four decomposed concerns so the
// domain's public entry point stays `./mod.ts` for importers and tests.
export {
  OpenTofuControllerError,
  OpenTofuRunnerExecutionError,
  OpenTofuRunnerInfrastructureError,
  isRunnerInfrastructureRequeueError,
  RUNNER_INFRASTRUCTURE_REQUEUED_REASON,
  SOURCE_REF_NOT_FOUND_REASON,
  type OpenTofuControllerErrorCode,
} from "./errors.ts";
export type {
  RunExecutionArtifactIdentity,
  RunExecutionAuthority,
  RunExecutionCommit,
  RunExecutionEvidence,
} from "takosumi-contract/runs";
export {
  assertRunnerProfileCatalog,
  createDefaultRunnerProfiles,
  DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
  DEFAULT_OPENTOFU_RUNNER_PROFILE_ID,
  executionEvidenceAuthoritiesEqual,
  parseEnabledRunnerProfileIds,
  resolveEnabledRunnerProfiles,
} from "./runner_profiles.ts";
export { providerMatches } from "./policy.ts";
export { publicCapsule, publicPlanRun, redactRunApproval } from "./projection.ts";
export {
  applyExpectedGuardFromPlanRun,
  assertStateGenerationMatches,
  checkApplyExpected,
} from "./validation.ts";
export type {
  ApplyRunInternalContext,
  CreateCapsulePlanInternal,
  DeployControlActorContext,
  EnqueueRun,
  GenericRootDispatchContext,
  GenericRootPlanContext,
  OpenTofuRunDispatch,
  PlanCompletionVerdict,
  PlanPolicyLayers,
  PrivateRunFileGrantMinter,
  ReleaseActivationInput,
  ReleaseActivationResult,
  ReleaseActivationStatus,
  ReleaseActivator,
  RestoreRunLifecycleEvent,
  RunClaimResult,
  RunDispatchControl,
  TerminalRunPersistResult,
} from "./run-engine/run_engine.ts";
export { mergeJsonVariableDefaults, snapshotModuleSource } from "./validation.ts";
export { moduleDispatchFromInputs } from "./run-engine/run_engine.ts";
export { runEnvironmentFailedRun, withRunEnvironmentEvidence } from "./run_env_resolver.ts";

export type { RunCredentials, RunCredentialRuntimeInputs } from "./run_credential_broker.ts";

import type {
  OpenTofuRunner,
  OpenTofuRunnerExecutorRegistry,
  OpenTofuStableSourceTagResolutionResult,
} from "./runner_contract.ts";
export type {
  OpenTofuApplyJob,
  OpenTofuApplyResult,
  OpenTofuCapsuleSourceFile,
  OpenTofuCapsuleSourceFilesJob,
  OpenTofuDestroyJob,
  OpenTofuDestroyResult,
  OpenTofuPlanJob,
  OpenTofuPlanResult,
  OpenTofuProviderExecutionFailure,
  OpenTofuRestoreAuthority,
  OpenTofuRestoreExecutionControl,
  OpenTofuRestoreJob,
  OpenTofuRestoreResult,
  OpenTofuRestoreSourceAuthority,
  OpenTofuRestoreSourceState,
  OpenTofuRunner,
  OpenTofuRunnerExecutorRegistry,
  OpenTofuServiceDataRestoreJob,
  OpenTofuSourceSyncJob,
  OpenTofuSourceSyncResult,
  OpenTofuStableSourceTagResolutionJob,
  OpenTofuStableSourceTagResolutionResult,
  PrivateRunFileDispatch,
  ReleaseCommandRunJob,
  ReleaseCommandRunResult,
  RunExecutionControl,
  RunExecutionDispatch,
  RunModuleDispatch,
} from "./runner_contract.ts";

export function providersRequiringProviderBindings(
  providers: readonly string[],
  runnerProfile?: Pick<RunnerProfile, "requireProviderBindings">,
): readonly string[] {
  if (runnerProfile && runnerProfile.requireProviderBindings !== true) {
    return [];
  }
  return normalizeProviders(providers);
}

export interface OpenTofuControllerDependencies {
  readonly validateUninstallRequester?: import("../capsules/uninstall_authorization.ts").UninstallRequesterValidator;
  readonly store?: OpenTofuControlStore;
  /** Physical app owner authority; Capsule JSON has no owner projection. */
  readonly appOwnership?: Pick<import("../app-ownership/store.ts").AppOwnershipStore, "getOwnership">;
  /**
   * Explicit binding for the reference `opentofu.default` executor. It also
   * supplies optional source-sync/source-read methods to the Source domain.
   */
  readonly runner?: OpenTofuRunner;
  /** Additional open executor-id to runner adapter bindings. */
  readonly runnerExecutors?: OpenTofuRunnerExecutorRegistry;
  /**
   * Operator extension seam: permits Workspace Provider Bindings to reference
   * operator-scoped Provider Connections. Defaults off for OSS/self-host.
   */
  readonly allowOperatorScopedProviderConnections?: boolean;
  /** Immutable release-owned connections used without runtime DB reconciliation. */
  readonly operatorProviderConnections?: readonly ProviderConnection[];
  readonly runnerProfiles?: readonly RunnerProfile[];
  /**
   * Host-pinned immutable controller/runner/executor artifacts. The controller
   * refuses to terminalize a newly successful mutation unless this authority
   * is present and the runner returns the exact same identities.
   */
  readonly executionEvidenceAuthority?: Pick<
    RunExecutionAuthority,
    "controllerArtifact" | "runnerArtifact" | "executorArtifact"
  >;
  readonly defaultRunnerProfileId?: string;
  readonly newId?: (prefix: string) => string;
  readonly now?: () => number;
  /**
   * Credential Vault broker. When present, the controller exposes the
   * ProviderConnection lifecycle (`createConnection` / `listConnections` /
   * `testConnection` / `deleteConnection`). When
   * absent, those methods throw `not_implemented`. The Vault is intentionally
   * Wired into plan/apply dispatch from Phase 1B onward: the RunOwner dispatcher
   * mints a {@link CredentialBundle} just before the container dispatch and
   * attaches it to the dispatch payload only (never stored, never logged).
   */
  readonly vault?: ConnectionVault;
  /** Host-owned private Run file grant minting; absent declarations need no hook. */
  readonly privateRunFileGrantMinter?: PrivateRunFileGrantMinter;
  /** Grant codec wall clock; injection is only for deterministic renewal tests. */
  readonly privateRunFileGrantNow?: () => number;
  readonly privateRunFileRefreshIntervalMs?: number;
  /**
   * Complete service-installed Credential Recipe catalog exposed through
   * discovery and used for connection validation. Omitted means that no
   * recipes are installed; Core never imports a reference catalog or infers
   * recipes from provider names.
   */
  readonly credentialRecipes?: readonly CredentialRecipe[];
  /**
   * Source domain service (Core Specification §6). When present, the controller
   * exposes the Source lifecycle (`createSource` / `listSources` / `getSource` /
   * `patchSource` / `createSourceSync` / `listSourceSnapshots`) and the
   * `source_sync` consumer path. When absent, those methods throw
   * `not_implemented`.
   */
  readonly sourcesService?: SourcesService;
  /**
   * Private host seam for deterministic, non-secret Capsule module values.
   * It is not a provider extension and receives no credential bundle.
   */
  readonly moduleVariableMaterializer?: CapsuleModuleVariableMaterializer;
  /** Private control-plane authority for Capsule-stable runner secret files. */
  readonly runtimeSecretFileMaterializer?: RuntimeSecretFileMaterializer;
  /**
   * Host materializer for run-scoped sensitive provider inputs. Omitted ⇒ a
   * Capsule whose Provider Connection declares the protocol fails closed.
   */
  readonly runtimeInputMaterializer?: RuntimeInputMaterializer;
  /** Host authority for allocating opaque durable artifact references. */
  readonly artifactReferenceAllocator?: ArtifactReferenceAllocator;
  /**
   * Out-of-process run dispatch. Defaults to an inline dispatcher that runs the
   * queued-run path immediately (preserving synchronous create-executes-run for
   * tests / local / node substrates). The GA Workers adapter injects a direct
   * per-run Durable Object scheduler.
   */
  readonly enqueueRun?: EnqueueRun;
  /**
   * Capsule lease seam (core-spec.md §22 / §23). When present, the apply
   * consumer acquires the `capsule:{capsuleId}:{environment}` lease
   * before executing a write run and releases it in `finally`, so only ONE
   * write run per (Capsule, environment) runs at a time. A busy lease
   * throws {@link CapsuleLeaseBusyError} so the queue redelivers. When
   * absent, the controller falls back to its in-process serialization on the
   * Capsule key (single-isolate safe; cross-isolate needs the DO-backed
   * seam). `source_sync` never takes the lease.
   */
  readonly capsuleCoordination?: CapsuleCoordination;
  /**
   * Renewal cadence (ms) for a long-running apply/destroy: how often the
   * controller re-stamps the run heartbeat + renews the held lease while a
   * single blocking runner fetch is in flight. Defaults to
   * {@link RUN_RENEWAL_INTERVAL_MS}. Tests inject a small value to drive the
   * renewal tick deterministically; values <= 0 disable the renewal timer.
   */
  readonly runRenewalIntervalMs?: number;
  /**
   * Workspace-scoped Activity audit trail (spec §27 audit_events / §34 Activity).
   * The controller emits run-lifecycle events (plan created, approved, applied,
   * destroyed) through it. Fire-and-forget: a failed audit
   * write never fails the run path. Defaults to a no-op recorder.
   */
  readonly activity?: ActivityRecorder;
  /**
   * Host-injected executor for Plan-pinned, service-side Capsule lifecycle
   * actions. Only terminal `succeeded` satisfies a declared phase: post-apply
   * failure retains provider state/output but leaves the Run failed and Capsule
   * non-ready; pre-destroy failure prevents provider destroy. Operator actions
   * receive no ProviderConnection material, while an explicitly authorized
   * runner action may receive dispatch-only credentials. Sensitive Outputs are
   * filtered before either path.
   */
  readonly releaseActivator?: ReleaseActivator;
  readonly observability?: Pick<ObservabilitySink, "recordMetric">;
  readonly metricTags?: Record<string, string>;
  /**
   * Operator/self-host billing default (§28). Workspace.billingSettings overrides
   * this. Omitted means self-host style `disabled`.
   */
  readonly defaultBillingSettings?: BillingSettings;
  /** Host-injected price policy. Omitted means measurements remain unrated. */
  readonly showbackRater?: ShowbackRater;
  /**
   * Seam B enforcement port. Omitted ⇒ OSS showback no-op (never blocks /
   * never charges). A commercial host may inject a closed implementation.
   */
  readonly billingEnforcement?: BillingEnforcement;
  /** Seam B plan-quota port. Omitted ⇒ OSS no-op (no plan limits). */
  readonly quotaPolicy?: QuotaPolicy;
  /** Explicit host invariant independent of the Workspace's showback setting. */
  readonly billingEnforcementRequired?: boolean;
}

/**
 * Request to plan / destroy-plan an Capsule (spec §23). Resolves the
 * Capsule -> InstallConfig -> Source, picks the latest SourceSnapshot,
 * and creates a plan run carrying Capsule context + the resolved
 * snapshot.
 */
export interface CreateCapsulePlanRequest {
  readonly capsuleId: string;
}

export class OpenTofuController {
  readonly #appOwnership: OpenTofuControllerDependencies["appOwnership"];
  readonly #store: OpenTofuControlStore;
  readonly #runner?: OpenTofuRunner;
  readonly #runnerExecutors: OpenTofuRunnerExecutorRegistry;
  readonly #vault?: ConnectionVault;
  readonly #sourcesService?: SourcesService;
  readonly #artifactReferenceAllocator?: ArtifactReferenceAllocator;
  readonly #defaultRunnerProfileId: string;
  readonly #newId: (prefix: string) => string;
  readonly #now: () => number;
  readonly #enqueueRun: EnqueueRun;
  readonly #capsuleCoordination?: CapsuleCoordination;
  readonly #runRenewalIntervalMs: number;
  readonly #activity: ActivityRecorder;
  readonly #releaseActivator?: ReleaseActivator;
  readonly #observability?: Pick<ObservabilitySink, "recordMetric">;
  readonly #metricTags: Record<string, string>;
  readonly #defaultBillingSettings: BillingSettings;
  readonly #allowOperatorScopedProviderConnections: boolean;
  readonly #seededProfiles: Promise<void>;
  readonly #configuredRunnerProfileIds: ReadonlySet<string>;
  readonly #mutationChains = new Map<string, Promise<void>>();
  readonly #sourceLifecycle: SourceLifecycleService;
  readonly #connections: ConnectionManagement;
  readonly #capsules: CapsuleQuery;
  readonly #runQuery: RunQueryService;
  readonly #billing: BillingService;
  readonly #usage: UsageReportingService;
  readonly #drift: DriftService;
  readonly #credentials: RunCredentialBroker;
  readonly #runEnv: RunEnvResolver;
  readonly #verification: RunVerificationService;
  readonly #planResolution: PlanResolutionService;
  readonly #usesExternalRunDispatcher: boolean;
  #connectionsService?: ConnectionsService;
  readonly #runEngine: RunEngine;
  readonly #credentialRecipes: readonly CredentialRecipe[];

  constructor(dependencies: OpenTofuControllerDependencies = {}) {
    this.#store = dependencies.store ?? new InMemoryOpenTofuControlStore();
    const appOwnership = dependencies.appOwnership ??
      (this.#store instanceof InMemoryOpenTofuControlStore
        ? new InMemoryAppOwnershipStore(this.#store)
        : undefined);
    this.#appOwnership = appOwnership;
    this.#runner = dependencies.runner;
    const runnerExecutors = new Map(dependencies.runnerExecutors ?? []);
    for (const executorId of runnerExecutors.keys()) {
      if (!executorId.trim()) {
        throw new Error(
          "runner executor registry contains an empty executorId",
        );
      }
    }
    if (dependencies.runner) {
      const configuredDefault = runnerExecutors.get(
        DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
      );
      if (configuredDefault && configuredDefault !== dependencies.runner) {
        throw new Error(
          `runner executor ${DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID} is configured more than once`,
        );
      }
      runnerExecutors.set(
        DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
        dependencies.runner,
      );
    }
    this.#runnerExecutors = runnerExecutors;
    this.#vault = dependencies.vault;
    this.#credentialRecipes = normalizeCredentialRecipeCatalog(
      dependencies.credentialRecipes ?? [],
    );
    this.#sourcesService = dependencies.sourcesService;
    this.#artifactReferenceAllocator = dependencies.artifactReferenceAllocator;
    this.#connections = new ConnectionManagement(this.#store, this.#vault);
    this.#capsules = new CapsuleQuery(this.#store, publicCapsule);
    this.#runQuery = new RunQueryService(this.#store);
    this.#capsuleCoordination = dependencies.capsuleCoordination;
    this.#runRenewalIntervalMs =
      dependencies.runRenewalIntervalMs !== undefined &&
      Number.isFinite(dependencies.runRenewalIntervalMs)
        ? dependencies.runRenewalIntervalMs
        : RUN_RENEWAL_INTERVAL_MS;
    this.#activity = dependencies.activity ?? NOOP_ACTIVITY_RECORDER;
    this.#releaseActivator = dependencies.releaseActivator;
    this.#observability = dependencies.observability;
    this.#metricTags = dependencies.metricTags ?? {};
    this.#defaultBillingSettings =
      dependencies.defaultBillingSettings ?? DISABLED_BILLING_SETTINGS;
    this.#allowOperatorScopedProviderConnections =
      dependencies.allowOperatorScopedProviderConnections === true;
    this.#defaultRunnerProfileId =
      dependencies.defaultRunnerProfileId ?? DEFAULT_OPENTOFU_RUNNER_PROFILE_ID;
    this.#newId = dependencies.newId ?? newId;
    this.#now = dependencies.now ?? (() => Date.now());
    this.#sourceLifecycle = new SourceLifecycleService({
      store: this.#store,
      appOwnership,
      now: this.#now,
      newId: this.#newId,
      runRenewalIntervalMs: this.#runRenewalIntervalMs,
      ...(dependencies.sourcesService
        ? { sourcesService: dependencies.sourcesService }
        : {}),
      ...(this.#runner ? { runner: this.#runner } : {}),
      requireVault: () => this.#requireVault(),
      shouldProcessRun: (status, heartbeatAt) =>
        this.#runEngine.shouldProcessRun(status, heartbeatAt),
      onCapsuleStaleForNewSnapshot: (input) =>
        this.#maybeAutoUpdateStaleCapsule(input),
    });
    this.#billing = new BillingService({
      store: this.#store,
      newId: this.#newId,
      now: this.#now,
      defaultBillingSettings: this.#defaultBillingSettings,
      requireWorkspace: (workspaceId) => this.#requireWorkspace(workspaceId),
      ...(dependencies.showbackRater
        ? { rater: dependencies.showbackRater }
        : {}),
      ...(dependencies.billingEnforcement
        ? { enforcement: dependencies.billingEnforcement }
        : {}),
      ...(dependencies.quotaPolicy ? { quota: dependencies.quotaPolicy } : {}),
      ...(dependencies.billingEnforcementRequired === true
        ? { enforcementRequired: true }
        : {}),
    });
    this.#usage = new UsageReportingService({
      store: this.#store,
      newId: this.#newId,
      now: this.#now,
      requireWorkspace: (workspaceId) => this.#requireWorkspace(workspaceId),
      billing: this.#billing,
    });
    this.#drift = new DriftService({
      createPlanRun: (capsuleId, destroy, context, internal) =>
        this.#runEngine.createCapsulePlanRun(
          capsuleId,
          destroy,
          context,
          internal,
        ),
      recordActivity: (event) => this.#runEngine.recordActivity(event),
    });
    this.#credentials = new RunCredentialBroker({
      store: this.#store,
      appOwnership,
      newId: this.#newId,
      now: this.#now,
      ...(this.#vault ? { vault: this.#vault } : {}),
      resolveRunProviderBindings: (planRun) =>
        this.#runEngine.resolveRunProviderBindings(planRun),
      policyForPlanRun: (planRun) => this.#runEngine.policyForPlanRun(planRun),
      runtimeInputsForPlanRun: (planRun) =>
        this.#runEngine.runtimeInputsForPlanRun(planRun),
      ...(dependencies.runtimeInputMaterializer
        ? { runtimeInputMaterializer: dependencies.runtimeInputMaterializer }
        : {}),
    });
    this.#runEnv = new RunEnvResolver({
      credentials: this.#credentials,
      resolveRunProviderBindings: (planRun) =>
        this.#runEngine.resolveRunProviderBindings(planRun),
    });
    this.#verification = new RunVerificationService({
      store: this.#store,
      ...(this.#artifactReferenceAllocator
        ? { artifactReferenceAllocator: this.#artifactReferenceAllocator }
        : {}),
      policyForPlanRun: (planRun) => this.#runEngine.policyForPlanRun(planRun),
    });
    // Default to an inline dispatcher: run the consumer immediately so local /
    // node substrates and tests keep the historical synchronous semantics.
    this.#usesExternalRunDispatcher = dependencies.enqueueRun !== undefined;
    this.#enqueueRun =
      dependencies.enqueueRun ??
      ((dispatch) => this.#runEngine.dispatchQueuedRun(dispatch));
    this.#planResolution = new PlanResolutionService({
      ...(dependencies.runtimeInputMaterializer
        ? { runtimeInputMaterializer: dependencies.runtimeInputMaterializer }
        : {}),
      resolveCapsuleProviderBindingsForRun: (capsule, requiredProviders) =>
        this.#runEngine.resolveCapsuleProviderBindingsForRun(
          capsule,
          requiredProviders,
        ),
    });
    const runnerProfiles =
      dependencies.runnerProfiles ?? createDefaultRunnerProfiles(this.#now());
    // Validate the complete catalog synchronously before the async seed starts.
    // A malformed production composition must not partially write runner
    // profiles and only fail when a later Run happens to select one.
    assertRunnerProfileCatalog(runnerProfiles, { rejectUnknownKeys: true });
    if (dependencies.executionEvidenceAuthority) {
      for (const profile of runnerProfiles) {
        const profileAuthority = profile.executionEvidenceAuthority;
        if (
          profileAuthority &&
          !executionEvidenceAuthoritiesEqual(
            profileAuthority,
            dependencies.executionEvidenceAuthority,
          )
        ) {
          throw new Error(
            `runner profile ${profile.id} execution evidence authority conflicts with controller authority`,
          );
        }
      }
    }
    if (
      dependencies.defaultRunnerProfileId !== undefined &&
      !runnerProfiles.some(
        (profile) => profile.id === dependencies.defaultRunnerProfileId,
      )
    ) {
      throw new Error(
        `unknown default runner profile id ${dependencies.defaultRunnerProfileId}`,
      );
    }
    this.#configuredRunnerProfileIds = new Set(
      runnerProfiles.map((profile) => profile.id),
    );
    this.#seededProfiles = this.#seedRunnerProfiles(runnerProfiles);
    this.#runEngine = new RunEngine({
      store: this.#store,
      appOwnership,
      validateUninstallRequester: dependencies.validateUninstallRequester,
      runnerExecutors: this.#runnerExecutors,
      sourcesService: this.#sourcesService,
      artifactReferenceAllocator: this.#artifactReferenceAllocator,
      defaultRunnerProfileId: this.#defaultRunnerProfileId,
      newId: this.#newId,
      now: this.#now,
      enqueueRun: this.#enqueueRun,
      enqueueArtifactLedgerRetry: this.#usesExternalRunDispatcher,
      capsuleCoordination: this.#capsuleCoordination,
      runRenewalIntervalMs: this.#runRenewalIntervalMs,
      activity: this.#activity,
      releaseActivator: this.#releaseActivator,
      observability: this.#observability,
      metricTags: this.#metricTags,
      allowOperatorScopedProviderConnections:
        this.#allowOperatorScopedProviderConnections,
      operatorProviderConnections:
        dependencies.operatorProviderConnections ?? [],
      runnerProfiles,
      seededProfiles: this.#seededProfiles,
      ...(dependencies.executionEvidenceAuthority
        ? { executionEvidenceAuthority: dependencies.executionEvidenceAuthority }
        : {}),
      runQuery: this.#runQuery,
      billing: this.#billing,
      drift: this.#drift,
      runEnv: this.#runEnv,
      verification: this.#verification,
      planResolution: this.#planResolution,
      hasVerifiedAccountScope: (connection, observedAt) => this.#vault?.hasVerifiedAccountScope?.(connection, observedAt) === true,
      preserveDestroyCredentialDelivery: (applied, replacement, names) =>
        this.#vault?.preserveDestroyCredentialDelivery?.(applied, replacement, names),
      recoverRevokedDestroyCredentialShape: (evidence, replacement) =>
        this.#vault?.recoverRevokedDestroyCredentialShape?.(evidence, replacement),
      ...(dependencies.privateRunFileGrantMinter
        ? { privateRunFileGrantMinter: dependencies.privateRunFileGrantMinter }
        : {}),
      ...(dependencies.privateRunFileGrantNow
        ? { privateRunFileGrantNow: dependencies.privateRunFileGrantNow }
        : {}),
      ...(dependencies.privateRunFileRefreshIntervalMs !== undefined
        ? { privateRunFileRefreshIntervalMs: dependencies.privateRunFileRefreshIntervalMs }
        : {}),
      ...(dependencies.moduleVariableMaterializer
        ? {
            moduleVariableMaterializer:
              dependencies.moduleVariableMaterializer,
          }
        : {}),
      ...(dependencies.runtimeSecretFileMaterializer
        ? {
            runtimeSecretFileMaterializer:
              dependencies.runtimeSecretFileMaterializer,
          }
        : {}),
      ...(dependencies.runtimeInputMaterializer
        ? { runtimeInputMaterializer: dependencies.runtimeInputMaterializer }
        : {}),
      sourceLifecycle: this.#sourceLifecycle,
      capsules: this.#capsules,
      runSerialized: <T>(key: string, work: () => Promise<T>): Promise<T> =>
        this.#runSerialized(key, work),
    });
  }

  setTerminalRunObserver(
    observer: ((run: PlanRun | ApplyRun) => Promise<void>) | undefined,
  ): void {
    this.#runEngine.setTerminalObserver(observer);
  }

  /**
   * Installs the post-lease fast-path hook for successful non-destroy Apply
   * runs. This callback is invoked only after the RunEngine's outer Capsule
   * (or create-plan) lease has fully released; terminal lifecycle observers
   * continue to run with their existing timing and authority.
   */
  setPostApplyLeaseReleasedObserver(
    observer:
      | ((
          run: ApplyRun,
          materializationSourceApplyRunId?: string,
        ) => Promise<void>)
      | undefined,
  ): void {
    this.#runEngine.setPostApplyLeaseReleasedObserver(observer);
  }

  setPlanRunQueuedObserver(
    observer: ((run: PlanRun) => Promise<void>) | undefined,
  ): void {
    this.#runEngine.setPlanQueuedObserver(observer);
  }

  setApplyRunQueuedObserver(
    observer: ((run: ApplyRun) => Promise<void>) | undefined,
  ): void {
    this.#runEngine.setApplyQueuedObserver(observer);
  }

  setRestoreRunObserver(
    observer: ((event: RestoreRunLifecycleEvent) => Promise<void>) | undefined,
  ): void {
    this.#runEngine.setRestoreObserver(observer);
  }

  setInterfaceOutputSourcesResolver(
    resolver:
      | ((input: {
          readonly workspaceId: string;
          readonly capsuleId: string;
        }) => Promise<readonly string[]>)
      | undefined,
  ): void {
    this.#runEngine.setInterfaceOutputSourcesResolver(resolver);
  }

  usesExternalRunDispatcher(): boolean {
    return this.#usesExternalRunDispatcher;
  }

  async listRunnerProfiles(): Promise<ListRunnerProfilesResponse> {
    await this.#seededProfiles;
    return {
      runnerProfiles: (await this.#store.listRunnerProfiles()).filter(
        (profile) => this.#configuredRunnerProfileIds.has(profile.id),
      ),
    };
  }

  listCredentialRecipes(): Promise<ListCredentialRecipesResponse> {
    return Promise.resolve({ recipes: this.#credentialRecipes });
  }

  getCredentialRecipe(recipeId: string): Promise<CredentialRecipeResponse> {
    requireNonEmptyString(recipeId, "recipeId");
    const recipe = this.#credentialRecipes.find(
      (candidate) => candidate.id === recipeId,
    );
    if (!recipe) {
      throw new OpenTofuControllerError(
        "not_found",
        `credential recipe ${recipeId} not found`,
      );
    }
    return Promise.resolve({ recipe });
  }

  async getWorkspaceBilling(workspaceId: string): Promise<{
    readonly billing: {
      readonly settings: BillingSettings;
    };
  }> {
    return await this.#usage.getWorkspaceBilling(workspaceId);
  }

  getCapsuleUsageSummary(capsuleId: string): Promise<CapsuleUsageSummary> {
    return this.#usage.getCapsuleUsageSummary(capsuleId);
  }

  async listWorkspaceUsage(
    workspaceId: string,
    params?: PageParams,
    viewer?: AppListViewer,
  ): Promise<{
    readonly usageEvents: readonly UsageEvent[];
    readonly nextCursor?: string;
  }> {
    return await this.#usage.listWorkspaceUsage(workspaceId, params, viewer);
  }

  async recordMeteredUsage(
    workspaceId: string,
    input: RecordMeteredUsageInput,
  ): Promise<{ readonly usageEvent: UsageEvent }> {
    return await this.#usage.recordMeteredUsage(workspaceId, input);
  }

  async updateWorkspaceBillingSettings(
    workspaceId: string,
    input: { readonly billingSettings: BillingSettings },
  ): Promise<{ readonly billing: { readonly settings: BillingSettings } }> {
    return await this.#billing.updateWorkspaceBillingSettings(
      workspaceId,
      input,
    );
  }

  // --- Run / Capsule lifecycle (delegated to the RunEngine collaborator) ------

  createPlanRun(
    request: CreatePlanRunRequest,
    context: DeployControlActorContext = {},
  ): Promise<PlanRunResponse> {
    return this.#runEngine.createPlanRun(request, context);
  }

  createCapsulePlan(
    capsuleId: string,
    context: DeployControlActorContext = {},
    internal: CreateCapsulePlanInternal = {},
  ): Promise<PlanRunResponse> {
    return this.#runEngine.createCapsulePlan(capsuleId, context, internal);
  }

  validateCapsuleConfigurationProviderBindings(input: Parameters<
    RunEngine["validateCapsuleConfigurationProviderBindings"]
  >[0]): Promise<void> {
    return this.#runEngine.validateCapsuleConfigurationProviderBindings(input);
  }

  async createCapsuleDestroyPlan(
    capsuleId: string,
    context: DeployControlActorContext = {},
    internal: Pick<
      CreateCapsulePlanInternal,
      | "runnerProfileId"
      | "sourceSnapshotId"
      | "planRunId"
      | "expectedWorkspaceManagementAuthority"
      | "destroyProviderConnectionReplacements"
    > & { readonly idempotencyKey?: string } = {},
  ): Promise<PlanRunResponse> {
    const { idempotencyKey, ...options } = internal;
    if (idempotencyKey === undefined) {
      return await this.#runEngine.createCapsuleDestroyPlan(capsuleId, context, options);
    }
    requireNonEmptyString(context.actor, "actor");
    if (options.planRunId !== undefined || options.sourceSnapshotId !== undefined ||
      options.runnerProfileId !== undefined || options.destroyProviderConnectionReplacements !== undefined) {
      throw new OpenTofuControllerError("invalid_argument", "Idempotency-Key is only supported for ordinary immediate uninstall.");
    }
    const { capsule } = await this.#capsules.getCapsule(capsuleId);
    const digest = await stableJsonDigest({
      kind: "takosumi.immediate-uninstall@v1",
      actor: context.actor,
      workspaceId: capsule.workspaceId,
      capsuleId,
      idempotencyKey,
    });
    const planRunId = `plan_${digest.slice("sha256:".length)}`;
    const conflict = () => new OpenTofuControllerError(
      "failed_precondition",
      "The previous uninstall request no longer matches the current Plan inputs. Check the original Run.",
      { reason: "uninstall_plan_preparation_conflict" },
    );
    const existing = await this.#store.getPlanRun(planRunId);
    if (existing) {
      if (existing.workspaceId !== capsule.workspaceId || existing.capsuleId !== capsuleId ||
        existing.createdBy !== context.actor || existing.operation !== "destroy" ||
        existing.origin !== undefined || existing.destroyConnectionRecovery?.replacements.some(
          ({ connectionId, replacementConnectionId }) => connectionId !== replacementConnectionId,
        )) throw conflict();
      // An already-serviced replay returns its saved Plan. Queued Plans use the
      // atomic preparation path so a missing delivery can also be repaired.
      if (existing.status !== "queued") {
        if (context.actorOwnershipEpoch !== undefined) {
          const ownership = await this.#appOwnership?.getOwnership(capsuleId);
          if (ownership?.ownerAccountId !== context.actor || ownership?.ownershipEpoch !== context.actorOwnershipEpoch) {
            throw new OpenTofuControllerError("failed_precondition", "The app's owner changed before the Run could be read.", {
              reason: "app_owner_changed",
            });
          }
        }
        return { planRun: publicPlanRun(existing) };
      }
    }
    try {
      return await this.#runEngine.createCapsuleDestroyPlan(capsuleId, context, { ...options, planRunId });
    } catch (error) {
      if (error instanceof PlanRunPreparationConflictError) throw conflict();
      throw error;
    }
  }

  createCapsuleDriftCheck(
    capsuleId: string,
    context: DeployControlActorContext = {},
  ): Promise<PlanRunResponse> {
    return this.#runEngine.createCapsuleDriftCheck(capsuleId, context);
  }

  createApplyRun(
    request: CreateApplyRunRequest,
    context: DeployControlActorContext = {},
    internal: ApplyRunInternalContext = {},
  ): Promise<ApplyRunResponse> {
    return this.#runEngine.createApplyRun(request, context, internal);
  }

  dispatchQueuedRun(
    dispatch: OpenTofuRunDispatch,
    control: RunDispatchControl = {},
  ): Promise<void> {
    return this.#runEngine.dispatchQueuedRun(dispatch, control);
  }

  runQueuedRestore(runId: string): Promise<Run | undefined> {
    return this.#runEngine.runQueuedRestore(runId);
  }

  runQueuedSourceSync(runId: string): Promise<SourceSyncRun | undefined> {
    return this.#runEngine.runQueuedSourceSync(runId);
  }

  markRunFailed(
    action: "plan" | "apply" | "restore" | "source_sync",
    runId: string,
    reason: string,
  ): Promise<boolean> {
    return this.#runEngine.markRunFailed(action, runId, reason);
  }

  runQueuedPlan(runId: string): Promise<PlanRun | undefined> {
    return this.#runEngine.runQueuedPlan(runId);
  }

  runQueuedApply(runId: string): Promise<ApplyRunResponse> {
    return this.#runEngine.runQueuedApply(runId);
  }

  createRestoreRun(
    workspaceId: string,
    backupId: string,
    request: CreateRestoreRequest,
    context: DeployControlActorContext = {},
  ): Promise<Run> {
    return this.#runEngine.createRestoreRun(
      workspaceId,
      backupId,
      request,
      context,
    );
  }

  cancelRun(id: string): Promise<Run> {
    return this.#runEngine.cancelRun(id);
  }

  /** Private management convergence; not exposed through bootstrap or HTTP. */
  settleRunDuringDrain(
    id: string,
    management: FreezeWorkspaceManagementExpectation,
  ): Promise<Run> {
    return this.#runEngine.settleRunDuringDrain(id, management);
  }

  approveRun(
    id: string,
    input: { readonly approvedBy?: string; readonly reason?: string } = {},
  ): Promise<Run> {
    return this.#runEngine.approveRun(id, input);
  }
  async getPlanRun(id: string): Promise<PlanRunResponse> {
    requireNonEmptyString(id, "planRunId");
    const planRun = await this.#store.getPlanRun(id);
    if (!planRun) {
      throw new OpenTofuControllerError(
        "not_found",
        `plan run ${id} not found`,
      );
    }
    return { planRun: publicPlanRun(planRun) };
  }

  async getApplyRun(id: string): Promise<ApplyRunResponse> {
    return await this.#capsules.getApplyRun(id);
  }

  async getCapsule(id: string): Promise<GetCapsuleResponse> {
    return await this.#capsules.getCapsule(id);
  }

  /**
   * Read-only projection of the Git revision adopted by the current applied
   * StateVersion. It never falls back to or mutates Source.defaultRef.
   */
  readDestroyedCapsuleReinstallSource(capsule: Capsule) {
    return getDestroyedCapsuleReinstallSource(this.#store, capsule);
  }

  async getCapsuleAdoptedSourceRevision(
    id: string,
  ): Promise<CapsuleAdoptedSourceRevision | undefined> {
    requireNonEmptyString(id, "capsuleId");
    const capsule = await this.#store.getCapsule(id);
    if (!capsule) {
      throw new OpenTofuControllerError("not_found", `Capsule ${id} not found`);
    }
    const snapshot = await getCapsuleAdoptedSourceSnapshot(
      this.#store,
      capsule,
    );
    return snapshot
      ? {
          sourceSnapshotId: snapshot.id,
          ref: snapshot.ref,
          path: snapshot.path,
          resolvedCommit: snapshot.resolvedCommit,
        }
      : undefined;
  }

  readPendingRepositoryReAdoptionReceipt(...args: Parameters<RunEngine["readPendingRepositoryReAdoptionReceipt"]>) {
    return this.#runEngine.readPendingRepositoryReAdoptionReceipt(...args);
  }

  async listCapsuleAppliedDestroyConnectionIds(...args: Parameters<RunEngine["listCapsuleAppliedDestroyConnectionIds"]>) {
    return await this.#runEngine.listCapsuleAppliedDestroyConnectionIds(...args);
  }

  async getCurrentOutput(capsuleId: string): Promise<OutputResponse> {
    return await this.#capsules.getCurrentOutput(capsuleId);
  }

  /**
   * Reserves the next page of live Capsules (`active` or `stale`) for the
   * per-app scheduled sweep (spec §28; TASK-0118 9.1), capped at `limit`. The
   * sweep decides per Capsule: a `stale` one may get an auto-plan, an
   * `active` one a drift check (a `pending` / `disabled` / `destroyed` /
   * `error` Capsule has no stable deployed state to compare against). The page
   * is reserved before the caller acts, so successive calls walk every live
   * Capsule regardless of its Workspace. A non-positive limit returns an
   * empty list.
   */
  async listCapsulesForScheduledSweep(limit: number): Promise<readonly Capsule[]> {
    return await this.#capsules.listCapsulesForScheduledSweep(limit);
  }

  async listStateVersions(
    capsuleId: string,
    params?: PageParams,
  ): Promise<ListStateVersionsResponse> {
    return await this.#capsules.listStateVersions(capsuleId, params);
  }

  async listStateVersionsByWorkspace(
    workspaceId: string,
  ): Promise<readonly StateVersion[]> {
    return await this.#capsules.listStateVersionsByWorkspace(workspaceId);
  }

  async listStateVersionsByIds(
    ids: readonly string[],
  ): Promise<readonly StateVersion[]> {
    return await this.#capsules.listStateVersionsByIds(ids);
  }

  async getStateVersion(id: string): Promise<GetStateVersionResponse> {
    return await this.#capsules.getStateVersion(id);
  }

  async getCurrentResourceInventory(
    capsuleId: string,
  ): Promise<CapsuleCurrentResourceInventoryResponse> {
    return await getCurrentResourceInventory(this.#store, capsuleId);
  }

  /** Internal domain read used by adapters following an ApplyRun.outputId. */
  async getOutput(id: string): Promise<Output | undefined> {
    requireNonEmptyString(id, "outputId");
    return await this.#store.getOutput(id);
  }

  async createStateVersionRollbackPlan(
    stateVersionId: string,
    context: DeployControlActorContext & {
      readonly idempotencyKey?: string;
      readonly requireCurrentState?: true;
    } = {},
  ): Promise<PlanRunResponse> {
    const { idempotencyKey, requireCurrentState, ...actorContext } = context;
    const { stateVersion } = await this.getStateVersion(stateVersionId);
    const sourceSnapshotId = await this.#sourceSnapshotIdForStateVersion(
      stateVersion,
      new Set(),
    );
    if (!sourceSnapshotId) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `state version ${stateVersionId} has no source snapshot provenance`,
      );
    }
    const conflict = () => new OpenTofuControllerError(
      "failed_precondition",
      "The previous rollback request no longer matches the current Plan inputs. Check the original Run.",
      { reason: "rollback_plan_preparation_conflict" },
    );
    let planRunId: string | undefined;
    if (idempotencyKey !== undefined) {
      requireNonEmptyString(actorContext.actor, "actor");
      const digest = await stableJsonDigest({
        kind: "takosumi.state-version-rollback@v1",
        actor: actorContext.actor,
        workspaceId: stateVersion.workspaceId,
        capsuleId: stateVersion.capsuleId,
        stateVersionId: stateVersion.id,
        ...(requireCurrentState ? { requireCurrentState } : {}),
        idempotencyKey,
      });
      planRunId = `plan_${digest.slice("sha256:".length)}`;
      const existing = await this.#store.getPlanRun(planRunId);
      if (existing) {
        if (existing.workspaceId !== stateVersion.workspaceId || existing.capsuleId !== stateVersion.capsuleId ||
          existing.createdBy !== actorContext.actor || existing.operation !== "update" ||
          existing.sourceSnapshotId !== sourceSnapshotId || existing.origin?.kind !== "rollback" ||
          existing.origin.stateVersionId !== stateVersion.id) throw conflict();
        // Queued replays still use atomic preparation to repair a lost enqueue.
        // Already-started requests retain their Plan across state changes.
        if (existing.status !== "queued") return { planRun: publicPlanRun(existing) };
      }
    }
    try {
      return await this.#runEngine.createCapsulePlanRun(stateVersion.capsuleId, false, actorContext, {
        sourceSnapshotId,
        origin: { kind: "rollback", stateVersionId: stateVersion.id },
        ...(requireCurrentState
          ? { requiredCurrentState: { id: stateVersion.id, generation: stateVersion.generation } }
          : {}),
        ...(planRunId === undefined ? {} : { planRunId }),
      });
    } catch (error) {
      if (planRunId !== undefined && error instanceof PlanRunPreparationConflictError) throw conflict();
      throw error;
    }
  }

  async createInitialCapsuleRetryPlan(
    capsuleId: string,
    request: { readonly actor: string; readonly compatibilityReportId: string; readonly idempotencyKey: string },
  ): Promise<PlanRunResponse> {
    const { actor, compatibilityReportId, idempotencyKey } = request;
    const { capsule } = await this.#capsules.getCapsule(capsuleId);
    const digest = await stableJsonDigest({
      kind: "takosumi.initial-capsule-retry@v1",
      actor, workspaceId: capsule.workspaceId, capsuleId, idempotencyKey,
    });
    const planRunId = `plan_${digest.slice("sha256:".length)}`;
    const conflict = () => new OpenTofuControllerError(
      "failed_precondition",
      "The saved retry does not match this installation review.",
      { reason: "initial_retry_preparation_conflict" },
    );
    const existing = await this.#store.getPlanRun(planRunId);
    if (existing) {
      if (existing.workspaceId !== capsule.workspaceId || existing.capsuleId !== capsuleId ||
          existing.createdBy !== actor || existing.operation !== "create" || existing.baseStateGeneration !== 0 ||
          existing.compatibilityReportId !== compatibilityReportId) throw conflict();
      if (existing.status !== "queued") return { planRun: publicPlanRun(existing) };
    }
    try {
      return await this.createCapsulePlan(capsuleId, { actor }, {
        planRunId, compatibilityReportId, requireInitialState: true, requireCurrentCompatibilityReport: true,
      });
    } catch (error) {
      if (error instanceof PlanRunPreparationConflictError) throw conflict();
      throw error;
    }
  }

  async #sourceSnapshotIdForStateVersion(
    stateVersion: StateVersion,
    seen: Set<string>,
  ): Promise<string | undefined> {
    if (seen.has(stateVersion.id)) return undefined;
    seen.add(stateVersion.id);
    const applyRun = await this.#store.getApplyRun(stateVersion.createdByRunId);
    if (applyRun) {
      return (await this.#store.getPlanRun(applyRun.planRunId))
        ?.sourceSnapshotId;
    }
    const capsule = await this.#store.getCapsule(stateVersion.capsuleId);
    if (capsule) {
      const recoveredPlan = await recoveryPlanForStateVersion(this.#store, capsule, stateVersion);
      if (recoveredPlan) return recoveredPlan.sourceSnapshotId;
    }
    const restoreRun = await this.#store.getBackupRun(
      stateVersion.createdByRunId,
    );
    if (
      restoreRun?.type !== "restore" ||
      !restoreRun.restoredFromStateVersionId
    ) {
      return undefined;
    }
    const source = await this.#store.getStateVersion(
      restoreRun.restoredFromStateVersionId,
    );
    return source
      ? await this.#sourceSnapshotIdForStateVersion(source, seen)
      : undefined;
  }

  // --- Connections (provider credential registration; Phase 1A) -------------

  async createConnection(
    request: CreateConnectionRequest,
    expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority | undefined,
    actorAccountId: string | null,
  ): Promise<ConnectionResponse> {
    return await this.#connections.createConnection(
      request,
      expectedWorkspaceManagementAuthority,
      actorAccountId,
    );
  }

  async listConnections(
    workspaceId: string,
    params?: PageParams,
  ): Promise<ListConnectionsResponse> {
    return await this.#connections.listConnections(workspaceId, params);
  }

  /**
   * Lists instance-wide `operator`-scoped Connections (spec §30 `GET
   * /internal/v1/connections` with `?workspaceId` omitted). Never includes secret values.
   */
  async listOperatorConnections(): Promise<ListConnectionsResponse> {
    return await this.#connections.listOperatorConnections();
  }

  async getConnection(connectionId: string): Promise<ProviderConnection> {
    return await this.#connections.getConnection(connectionId);
  }

  async testConnection(
    connectionId: string,
    expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority | undefined,
    actorAccountId: string | null,
  ): Promise<TestConnectionResponse> {
    return await this.#connections.testConnection(
      connectionId,
      expectedWorkspaceManagementAuthority,
      actorAccountId,
    );
  }

  async deleteConnection(
    connectionId: string,
    expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority | undefined,
    actorAccountId: string | null,
  ): Promise<boolean> {
    return await this.#connections.deleteConnection(
      connectionId,
      expectedWorkspaceManagementAuthority,
      actorAccountId,
    );
  }

  #requireVault(): ConnectionVault {
    if (!this.#vault) {
      throw new OpenTofuControllerError(
        "not_implemented",
        "connection vault is not configured",
      );
    }
    return this.#vault;
  }

  /**
   * Auto-update pipeline (asynchronous "app feel"): a Capsule that opted in
   * (`autoUpdate`) and just went `stale` because its Source resolved a new
   * snapshot gets an update plan run created here, flagged
   * `autoApplyRequested` so the RunOwner applies it when CLEAN. One
   * automatic attempt per snapshot (`autoUpdateAttemptSourceSnapshotId`
   * marker) — a failed attempt is not retry-looped; the Capsule stays 更新が
   * あります and the next new snapshot (or a manual update) retries. Failures
   * are recorded as Activity and never fail the source sync.
   */
  async #maybeAutoUpdateStaleCapsule(input: {
    readonly target: SourceSyncAutoUpdateTarget;
    readonly sourceSyncRunId: string;
    readonly snapshot: SourceSnapshot;
    readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
  }): Promise<void> {
    const { target, snapshot, sourceSyncRunId, expectedWorkspaceManagementAuthority } = input;
    const planIdDigest = await stableJsonDigest([sourceSyncRunId, target.capsuleId, snapshot.id]);
    const planRunId = `plan_auto_${planIdDigest.slice("sha256:".length)}`;
    const sourceSyncPlan: SourceSyncPlanAdmission = {
      sourceSyncRunId,
      target,
      snapshot: {
        id: snapshot.id, workspaceId: snapshot.workspaceId, sourceId: snapshot.sourceId,
        url: snapshot.url, ref: snapshot.ref, path: snapshot.path,
      },
    };
    try {
      const capsule = await this.#store.getCapsule(target.capsuleId);
      if (!capsule || capsule.status !== "stale" || capsule.sourceId !== snapshot.sourceId ||
          capsule.workspaceId !== expectedWorkspaceManagementAuthority.workspaceId) return;
      const currentTarget = sourceSyncAutoUpdateTarget(
        capsuleWithOwnershipForAdmission(capsule, await this.#appOwnership?.getOwnership(capsule.id)),
        await this.#store.getCapsuleExecutionAuthorityEpoch(capsule.id),
      );
      if (stableStringify(currentTarget ?? null) !== stableStringify(target)) return;
      if ((await this.#store.getLatestSourceSnapshotForLane(snapshot))?.id !== snapshot.id) return;

      if (capsule.autoUpdateAttemptSourceSnapshotId !== snapshot.id) {
        const config = await this.#store.getInstallConfig(capsule.installConfigId);
        if (!config || await this.#runEngine.readPendingRepositoryReAdoptionReceipt(capsule, config)) return;
        const claim = await this.#store.updateCapsuleLifecycle({
          capsuleId: capsule.id,
          expected: capsuleLifecycleExpected(capsule, target.executionAuthorityEpoch),
          mutation: {
            kind: "auto-update-claim",
            sourceSnapshotId: snapshot.id,
            planRunId,
            sourceSyncPlan,
            expectedWorkspaceManagementAuthority,
          },
          updatedAt: new Date(this.#now()).toISOString(),
        });
        if (claim.kind !== "updated" && claim.kind !== "unchanged") return;
        if (claim.capsule.autoUpdateAttemptPlanRunId !== planRunId) return;
      } else if (capsule.autoUpdateAttemptPlanRunId !== planRunId) {
        // A legacy marker or a different SourceSync already owns this attempt.
        return;
      }

      if (await this.#runEngine.resumePreparedSourceSyncPlan({
        sourceSyncPlan, planRunId, expectedWorkspaceManagementAuthority,
      })) return;

      const owner = target.appAuthority;
      await this.createCapsulePlan(
        capsule.id,
        owner.kind === "owned"
          ? { actor: owner.ownerAccountId, actorOwnershipEpoch: owner.ownershipEpoch }
          : { actor: "system:auto-update" },
        {
          planRunId,
          sourceSyncPlan,
          autoApplyRequested: true,
          sourceSnapshotId: snapshot.id,
          expectedWorkspaceManagementAuthority,
          expectedCapsulePlanAuthority: {
            installConfigId: target.installConfigId,
            executionAuthorityEpoch: target.executionAuthorityEpoch,
            currentStateGeneration: target.currentStateGeneration,
            currentStateVersionId: target.currentStateVersionId ?? undefined,
          },
          origin: { kind: "revision", ref: snapshot.ref },
        },
      );
    } catch (error) {
      const knownRefusal =
        (error instanceof OpenTofuControllerError && structuredErrorReason(error) !== "capsule_plan_creation_timeout") ||
        error instanceof CapsulePlanCreationFenceConflictError ||
        error instanceof WorkspaceManagementAdmissionConflictError ||
        error instanceof PlanRunPreparationConflictError;
      log.warn("service.deploy_control.auto_update_enqueue_failed", {
        capsuleId: target.capsuleId, sourceSnapshotId: snapshot.id, error,
      });
      // A transport may have lost the claim, Plan, or dispatch acknowledgement.
      // Leave the id reserved and let the same SourceSync delivery resume it.
      if (!knownRefusal) throw error;
      const current = await this.#store.getCapsule(target.capsuleId);
      if (current?.autoUpdateAttemptPlanRunId !== planRunId ||
          await this.#store.getPlanRun(planRunId) !== undefined) return;
      const retired = await this.#store.updateCapsuleLifecycle({
        capsuleId: current.id,
        expected: capsuleLifecycleExpected(current, target.executionAuthorityEpoch),
        mutation: { kind: "auto-update-retire", planRunId, expectedWorkspaceManagementAuthority },
        updatedAt: new Date(this.#now()).toISOString(),
      });
      if (retired.kind !== "updated") return;
      await this.#activity.record({
        workspaceId: snapshot.workspaceId,
        action: "capsule.auto_update_failed",
        targetType: "capsule",
        targetId: target.capsuleId,
        metadata: {
          sourceSnapshotId: snapshot.id,
          message: error instanceof Error ? error.message : String(error),
        },
      }).catch(() => {});
    }
  }

  // --- Sources (Core Specification §6) --------------------------------------

  // Keep the inner await so Source operations retain their settlement order.
  async #withSources<T>(call: (service: SourcesService) => Promise<T>): Promise<T> {
    const service = this.#sourcesService;
    if (!service) {
      throw new OpenTofuControllerError(
        "not_implemented",
        "sources service is not configured",
      );
    }
    return await call(service);
  }

  async createSource(
    request: CreateSourceRequest,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<CreateSourceResponse> {
    return await this.#withSources((service) =>
      service.createSource(request, expectedWorkspaceManagementAuthority),
    );
  }

  async ensureOwnedSource(
    request: EnsureOwnedSourceRequest,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<SourceResponse> {
    return await this.#withSources((service) =>
      service.ensureOwnedSource(request, expectedWorkspaceManagementAuthority),
    );
  }

  async listSources(
    workspaceId: string,
    params?: PageParams,
    viewer?: AppListViewer,
  ): Promise<ListSourcesResponse> {
    return await this.#withSources((service) => service.listSources(workspaceId, params, viewer));
  }

  async getSource(id: string): Promise<SourceResponse> {
    return await this.#withSources((service) => service.getSource(id));
  }

  async patchSource(
    id: string,
    patch: PatchSourceRequest,
  ): Promise<SourceResponse> {
    return await this.#withSources((service) => service.patchSource(id, patch));
  }

  async rotateSourceHookSecret(id: string, actorId?: string): Promise<RotateSourceHookSecretResponse> {
    return await this.#withSources((service) => service.rotateSourceHookSecret(id, actorId));
  }

  async deleteSource(id: string, actorId?: string, expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority): Promise<SourceResponse> {
    return await this.#withSources((service) =>
      service.deleteSource(id, actorId, expectedWorkspaceManagementAuthority),
    );
  }

  async createSourceSync(
    sourceId: string,
    options: CreateSourceSyncRequest & { readonly dedupe?: boolean } = {},
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
    actorAccountId?: string,
  ): Promise<CreateSourceSyncResponse> {
    return await this.#withSources((service) =>
      service.createSync(
        sourceId,
        options,
        expectedWorkspaceManagementAuthority,
        actorAccountId,
      ),
    );
  }

  async convergeOwnedSourceLane(sourceId: string): Promise<SourceResponse> {
    return await this.#withSources((service) => service.convergeOwnedSourceLane(sourceId));
  }

  async createSourceReconciliationSyncs(
    sourceId: string,
    options: { readonly scheduled?: boolean } = {},
  ): Promise<readonly CreateSourceSyncResponse[]> {
    return await this.#withSources((service) => service.createReconciliationSyncs(sourceId, options));
  }

  async listSourceSnapshots(
    sourceId: string,
    params?: PageParams,
  ): Promise<ListSourceSnapshotsResponse> {
    return await this.#withSources((service) => service.listSnapshots(sourceId, params));
  }

  async getSourceSnapshot(id: string): Promise<SourceSnapshot> {
    return await this.#withSources((service) => service.getSourceSnapshot(id));
  }

  /**
   * Reads bounded public files from an immutable SourceSnapshot through the
   * Runner boundary. This is an in-process control-plane operation used for
   * repository-owned presentation metadata; it never reads a forge API or the
   * mutable branch directly.
   */
  async readSourceSnapshotFiles(
    id: string,
    options?: { readonly modulePath?: string },
  ): Promise<readonly { readonly path: string; readonly text: string }[]> {
    if (!this.#sourcesService) {
      throw new OpenTofuControllerError(
        "not_implemented",
        "SourceSnapshot file inspection is not configured",
      );
    }
    const snapshot = await this.#withSources((service) => service.getSourceSnapshot(id));
    const { source } = await this.#withSources((service) => service.getSource(snapshot.sourceId));
    const workspace = await this.#requireWorkspace(source.workspaceId);
    return await this.#sourcesService.readCapsuleSourceFiles(snapshot, {
      ...options,
      ...(workspace.policy?.providerInstallation?.requireMirror === true
        ? { requireProviderMirror: true }
        : {}),
    });
  }

  async resolveStableSourceTag(
    url: string,
  ): Promise<OpenTofuStableSourceTagResolutionResult> {
    const policy = evaluateSourceUrl(url);
    if (!policy.ok || policy.scheme !== "https") {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "stable source tag resolution requires a public HTTPS Git URL",
      );
    }
    if (!this.#runner?.resolveStableSourceTag) {
      throw new OpenTofuControllerError(
        "not_implemented",
        "stable source tag resolution is not configured",
      );
    }
    try {
      return await this.#runner.resolveStableSourceTag({
        runId: `source_tag_${crypto.randomUUID().replaceAll("-", "")}`,
        url,
      });
    } catch (error) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        error instanceof Error
          ? error.message
          : "stable source tag resolution failed",
      );
    }
  }

  async createSourceCompatibilityCheck(
    sourceId: string,
    request: CreateSourceCompatibilityCheckRequest = {},
    context: CompatibilityCheckManagementContext = { kind: "fresh" },
  ): Promise<CapsuleCompatibilityReportResponse> {
    return await this.#withSources((service) =>
      service.createCompatibilityCheck(
        sourceId,
        request,
        context,
      ),
    );
  }

  async getCompatibilityReport(
    reportId: string,
  ): Promise<CapsuleCompatibilityReportResponse> {
    return await this.#withSources((service) => service.getCompatibilityReport(reportId));
  }

  async getSourceSyncRun(id: string): Promise<SourceSyncRun> {
    return await this.#withSources((service) => service.getSyncRun(id));
  }

  // --- Unified Run facade (Core Specification §6.8) -------------------------

  /**
   * Resolves a run id to the unified §6.8 {@link Run} projection, looking across
   * the PlanRun / ApplyRun / SourceSyncRun ledgers by id prefix. A plan that is
   * `succeeded` but still requires approval (destructive resource changes,
   * or its environment requires approval and it has not been approved) projects
   * to `waiting_approval`.
   */
  async getRun(id: string): Promise<Run> {
    return await this.#runQuery.getRun(id);
  }

  async listRuns(
    workspaceId: string,
    options: { readonly limit?: number } = {},
  ): Promise<readonly Run[]> {
    return await this.#runQuery.listRuns(workspaceId, options);
  }

  async listRunsPage(
    workspaceId: string,
    options: { readonly limit?: number; readonly cursor?: string } = {},
    viewer?: AppListViewer,
  ): Promise<{ readonly runs: readonly Run[]; readonly nextCursor?: string }> {
    return await this.#runQuery.listRunsPage(workspaceId, options, viewer);
  }

  async listCapsuleRunsPage(
    capsuleId: string,
    options: {
      readonly workspaceId: string;
      readonly limit?: number;
      readonly cursor?: string;
      readonly types?: readonly RunType[];
      readonly planRunId?: string;
    },
  ): Promise<{ readonly runs: readonly Run[]; readonly nextCursor?: string }> {
    return await this.#runQuery.listCapsuleRunsPage(capsuleId, options);
  }

  async listRecoverableOpenTofuRuns(options: {
    readonly staleQueuedBeforeMs: number;
    readonly staleRunningBeforeMs: number;
    readonly limit?: number;
    readonly sweep?: true;
  }): Promise<readonly Run[]> {
    return await this.#runQuery.listRecoverableOpenTofuRuns(options);
  }

  async hasPendingRunnerUsage(input: {
    readonly runId: string;
    readonly workspaceId: string;
  }): Promise<boolean> {
    return await this.#runQuery.hasPendingRunnerUsage(input);
  }

  async listPendingRuntimeSecretRetirementRuns(options: {
    readonly staleBeforeMs: number;
    readonly limit?: number;
  }): Promise<readonly Run[]> {
    return await this.#runQuery.listPendingRuntimeSecretRetirementRuns(options);
  }

  async claimPendingRuntimeSecretRetirementDispatch(
    input: RuntimeSecretRetirementDispatchClaimInput,
  ): Promise<boolean> {
    return await this.#store.claimPendingRuntimeSecretRetirementDispatch(input);
  }

  async getRunLogs(id: string): Promise<RunLogsResponse> {
    return await this.#runQuery.getRunLogs(id);
  }

  async getRunEvents(id: string): Promise<RunEventsResponse> {
    return await this.#runQuery.getRunEvents(id);
  }

  async getRunCost(id: string): Promise<RunCostInfo> {
    return await this.#runQuery.getRunCost(id);
  }

  async listAutoSyncSourcesDue(limit: number): Promise<readonly Source[]> {
    return await this.#withSources((service) => service.listAutoSyncSourcesDue(limit));
  }

  async verifySourceHookSecret(
    sourceId: string,
    presentedSecret: string,
  ): Promise<boolean> {
    return await this.#withSources((service) => service.verifyHookSecret(sourceId, presentedSecret));
  }

  async #requireWorkspace(workspaceId: string) {
    const workspace = await this.#store.getWorkspace(workspaceId);
    if (!workspace) {
      throw new OpenTofuControllerError("not_found", "workspace not found");
    }
    return workspace;
  }

  async #seedRunnerProfiles(profiles: readonly RunnerProfile[]): Promise<void> {
    for (const profile of profiles) {
      await this.#store.putRunnerProfile(profile);
    }
  }

  #runSerialized<T>(key: string, work: () => Promise<T>): Promise<T> {
    const previous = this.#mutationChains.get(key) ?? Promise.resolve();
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const chain = previous.then(
      () => next,
      () => next,
    );
    this.#mutationChains.set(key, chain);
    return previous
      .catch(() => {})
      .then(work)
      .finally(() => {
        release();
        if (this.#mutationChains.get(key) === chain) {
          this.#mutationChains.delete(key);
        }
      });
  }
}

function normalizeCredentialRecipeCatalog(
  recipes: readonly CredentialRecipe[],
): readonly CredentialRecipe[] {
  const byId = new Map<string, CredentialRecipe>();
  for (const recipe of recipes) {
    requireNonEmptyString(recipe.id, "credentialRecipe.id");
    if (byId.has(recipe.id)) {
      throw new Error(`duplicate Credential Recipe id: ${recipe.id}`);
    }
    byId.set(recipe.id, recipe);
  }
  return [...byId.values()].sort((left, right) =>
    left.id.localeCompare(right.id),
  );
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}
