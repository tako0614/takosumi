import { sourceCreatorPlanAllowsRetirement } from "../sources/retirement_policy.ts";
import { POSTGRES_FOREIGN_SOURCE_ARCHIVE_REFERENCE_QUERY, POSTGRES_SOURCE_RETIREMENT_ARCHIVE_BLOCKER_QUERY, POSTGRES_SOURCE_RETIREMENT_ARCHIVE_REFS_PAGE_QUERY } from "../../adapters/storage/source-archive-reference-query.ts";
import { SqlWorkspaceFinancialSource, type FinancialSourceSqlPort, type WorkspaceFinancialSourceStore } from "../workspaces/financial-source.ts";
import { isInstallPlanSourceReservation } from "../install-plans/source-reservation.ts";
/**
 * SQL-backed OpenTofu deployment-control-plane ledger (core-spec.md §27).
 *
 * The store keeps searchable columns for common list/read paths and persists
 * the contract object as JSON so the public run ledger can evolve without a
 * schema migration for every non-indexed field.
 *
 * Logical schema is the Workspace/Capsule model. Frozen pre-v1 physical column
 * names such as `space_id` / `installation_id` remain private to this adapter;
 * TypeScript schema keys and JSON records are canonical. A SINGLE `runs` table
 * stores the internal PlanRun
 * (kind `plan`), ApplyRun (kind `apply`), SourceSyncRun (kind `source_sync`),
 * CompatibilityCheck Run (kind `compatibility_check`), and Backup Run records
 * persist as rows discriminated by `kind`; the typed accessors verify the row
 * kind before parsing.
 */
import type {
  ApplyRun,
  ProviderConnection,
  InstallConfig,
  Capsule,
  PlanRun,
  RunnerProfile,
  StateVersion,
} from "@takosumi/internal/deploy-control-api";
import type { SqlClient, SqlParameters, SqlValue } from "../../adapters/storage/sql.ts";
import { appApplyAdmission, appClaimAdmission, appPlanAdmission, planApprovalBaseMatches } from "./app_run_admission.ts";
import {
  APP_OWNERSHIP_HISTORY_MAX_TRANSFERS,
  appOwnershipHistoryFromRows,
  appOwnershipHistorySchemaMissing,
  appOwnershipHistorySql,
  type AppOwnershipHistory,
  type AppOwnershipHistoryRow,
} from "./app_payer_history.ts";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lt,
  ne,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { drizzle, type PgRemoteDatabase } from "drizzle-orm/pg-proxy";
import { jsonb, pgTable, text, type PgColumn, type PgTable } from "drizzle-orm/pg-core";
import * as pgSchema from "../../adapters/storage/drizzle/schema/postgres.ts";
import { APP_LIST_SCHEMA_ABSENT_TTL_MS, type AppListViewer } from "../app-ownership/list-visibility.ts";
import { isMissingOwnershipSchemaError } from "../app-ownership/store.ts";


// Admission compares the exact deployment snapshot. Ownership is read from
// physical columns by the AppOwnershipStore and is never merged into JSON.
const PG_CAPSULE_ADMISSION_JSON = `installation_json`;

type PgCapsuleAdmissionOwnershipRow = {
  readonly ownerAccountId: string | null;
  readonly ownershipEpoch: number | string | null;
  readonly managementState: string | null;
  readonly managementEpoch: number | string | null;
};

function pgCapsuleForAppAdmission(
  capsule: Capsule | undefined,
  row: PgCapsuleAdmissionOwnershipRow | undefined,
): Capsule | undefined {
  if (!row?.ownerAccountId) return capsuleWithOwnershipForAdmission(capsule, undefined);
  return capsuleWithOwnershipForAdmission(capsule, {
    ownerAccountId: row.ownerAccountId,
    ownershipEpoch: Number(row.ownershipEpoch),
    managementState: row.managementState as "active" | "draining" | "frozen",
    managementEpoch: Number(row.managementEpoch),
  });
}

const pgLegacyUsageSelect = {
  id: pgSchema.usageEvents.id,
  workspaceId: pgSchema.usageEvents.workspaceId,
  capsuleId: pgSchema.usageEvents.capsuleId,
  runId: pgSchema.usageEvents.runId,
  meterId: pgSchema.usageEvents.meterId,
  resourceFamily: pgSchema.usageEvents.resourceFamily,
  resourceId: pgSchema.usageEvents.resourceId,
  operation: pgSchema.usageEvents.operation,
  resourceMetadataJson: pgSchema.usageEvents.resourceMetadataJson,
  kind: pgSchema.usageEvents.kind,
  quantity: pgSchema.usageEvents.quantity,
  usdMicros: pgSchema.usageEvents.usdMicros,
  ratingStatus: pgSchema.usageEvents.ratingStatus,
  source: pgSchema.usageEvents.source,
  idempotencyKey: pgSchema.usageEvents.idempotencyKey,
  createdAt: pgSchema.usageEvents.createdAt,
};

function pgConnectionSnapshotJsonWhere(expected: ProviderConnection): SQL {
  if (!expected.ownerAccountId) return and(
    sql`${pgSchema.connections.connectionJson}::jsonb = ${JSON.stringify(expected)}::jsonb`,
    expected.workspaceId
      ? or(
          isNull(pgSchema.connections.ownerAccountId),
          sql`${pgSchema.connections.ownerAccountId} = (select owner_user_id from takosumi_workspaces where id = ${expected.workspaceId})`,
        )

      : isNull(pgSchema.connections.ownerAccountId),
  )!;
  const { ownerAccountId, ...legacy } = expected;
  return and(
    sql`(${pgSchema.connections.connectionJson}::jsonb - 'ownerAccountId') = ${JSON.stringify(legacy)}::jsonb`,
    sql`coalesce(${pgSchema.connections.ownerAccountId}, ${pgSchema.connections.connectionJson}->>'ownerAccountId') = ${ownerAccountId}`,
  )!;
}
import type { SourceSnapshot, SourceSyncRun } from "takosumi-contract/sources";
import type { CapsuleCompatibilityReport } from "takosumi-contract/capsules";
import { capsuleScopeRef, capsuleWithScopeRef } from "takosumi-contract/capsules";
import type {
  AccountWorkspaceListParams,
  AccountWorkspacePage,
  Workspace,
  WorkspaceMember,
} from "takosumi-contract/workspaces";
import { type WorkspaceBillingBinding, workspaceBillingBindingMatches } from "takosumi-contract";
import type { Project } from "takosumi-contract/projects";
import type { ProviderBindingSet } from "takosumi-contract/connections";
import type { InstallConfigCommittedPostApplyRecoveryProof } from "takosumi-contract/install-configs";
import type { Output } from "takosumi-contract/outputs";
import type { ArtifactRecord, Run, RunGroup } from "takosumi-contract/runs";
import {
  assertRecoveryCommitCandidate,
  exactRecoveryReplay,
  recoveryObservationMatches,
  type CommitRecoveredStateInput,
  type CommitRecoveredStateResult,
} from "./operator_state_recovery.ts";
import type { ActivityEvent } from "takosumi-contract/activity";
import { getCapsuleAdoptedSourceSnapshot } from "./capsule_source_revision.ts";
import { inventorySourceOwnershipGroup, sourceOwnershipMigrationReportFromRow, sourceOwnershipSplitCopyId,
  type SourceOwnershipMigrationGroup, type SourceOwnershipMigrationMutation,
  type SourceOwnershipMigrationReport, type SourceOwnershipMigrationReportReference,
  type SourceOwnershipMigrationStore } from "../sources/ownership-migration.ts";
import type { StoredGitInstallPlan } from "../install-plans/store.ts";
import {
  clampPageLimit,
  decodeCursor,
  type Page,
  type PageParams,
  pageFromProbe,
  pageFromProbeBy,
  pageSorted,
} from "takosumi-contract/pagination";
import type { BackupRecord } from "takosumi-contract/backups";
import type { UsageEvent } from "takosumi-contract/billing";
import type {
  CredentialMintEvent,
  SecurityFinding,
} from "takosumi-contract/security";
import type {
  CommitSourceSyncSuccessInput,
  CommitSourceSyncSuccessResult,
  CommitRunStateInput,
  CommitRunStateResult,
  CommitRestoredStateInput,
  CommitRestoredStateResult,
  BeginApplyRunResult,
  BeginBackupRunResult,
  BeginCompatibilityCheckRunResult,
  CommitCompatibilityCheckRunInput,
  CommitCompatibilityCheckRunResult,
  CommitBackupRunInput,
  CommitBackupRunResult,
  BeginRestoreRunResult,
  BeginSourceSyncRunResult,
  ConnectionActorAuthority,
  CreateConnectionRegistrationInput,
  CommitConnectionTestResultInput,
  CapsuleExecutionAuthority,
  CapsuleExecutionAuthorityInput,
  CapsuleInitialAuthorityInput,
  CapsuleInitialAuthorityResult,
  SourceConfigurationWriteInput,
  SourceConfigurationWriteResult,
  SourceHookSecretRotationInput,
  SourceHookSecretRotationResult,
  CapsuleInstallConfigRebindInput,
  CapsuleInstallConfigRebindResult,
  ClaimCapsuleInterfaceMaterializationIntentInput,
  MarkConnectionExpiredIfUnchangedInput,
  RevokeConnectionIfUnchangedInput,
  MarkCapsuleStaleCommand,
  MarkCapsuleStaleResult,
  CommitCapsuleAbandonmentInput,
  CommitCapsuleAbandonmentResult,
  CapsuleApplyRunAdmissionFence,
  UpdateCapsuleLifecycleCommand,
  UpdateCapsuleLifecycleResult,
  CapsuleRuntimeSafety,
  CapsuleUsageTotals,
  CapsulePatch,
  CapsuleStateVersionGuard,
  OpenTofuControlStore,
  PreparePlanRunInput,
  PreparePlanRunResult,
  PlanRunInputs,
  PublicHostReservation,
  RecoverableOpenTofuRunListOptions,
  RunListPosition,
  StoredRunListPage,
  CapsuleRunListOptions,
  RenewCapsuleInterfaceMaterializationIntentLeaseInput,
  RenewCapsuleInterfaceMaterializationIntentLeaseResult,
  RetryCapsuleInterfaceMaterializationIntentInput,
  RetryCapsuleInterfaceMaterializationIntentResult,
  RuntimeSecretRetirementDispatchClaimInput,
  SettleCapsuleInterfaceMaterializationIntentInput,
  SettleCapsuleInterfaceMaterializationIntentResult,
  StoredInstallConfig,
  StoredManagedRun,
  StoredRunRecord,
  StoredSecretBlob,
  StoredSource,
  ProjectCreationInput,
  ProjectCreationResult,
  CapsuleListPageParams,
  BeginWorkspaceDrainingResult,
  FreezeWorkspaceManagementExpectation,
  FreezeWorkspaceManagementResult,
  WorkspaceManagement,
  WorkspaceManagementAuthority,
  WorkspaceAccountReplacementInput,
  WorkspaceMemberMutationInput,
  WorkspaceOwnerMemberRepairInput,
  WorkspaceReplacementInput,
  RunManagementAuthorityInput,
  TransitionRunInput,
  TransitionRunResult,
  AppendRunningRunAuditEventInput,
  DeleteWorkspaceExclusiveInput,
  DeleteWorkspaceExclusiveResult,
  DeleteSourceWithActivityInput,
  DeleteSourceWithActivityResult,
  RetireSourceInput,
  RetireSourceResult,
} from "./store.ts";
import {
  SCHEDULED_SWEEP_CAPSULE_STATUS_LIST,
  assertExactRunTransitionInput,
  assertDrainRunSettlementInput,
  assertSourceSyncSuccessCommit,
  assertSourceConfigurationWriteInput,
  assertSourceHookSecretRotationInput,
  assertWorkspaceManagementAdmission,
  assertWorkspaceManagementAuthorityInput,
  assertWorkspaceFreezeExpectation,
  assertCompatibilityCheckRunAdmissionInput,
  compatibilityCheckRunAdmissionMatches,
  compatibilityCheckReportForStorage,
  assertCommitCompatibilityCheckRunInput,
  compatibilityCheckRunCommitDisposition,
  assertCommitBackupRunInput,
  backupRunCommitDisposition,
  prepareConnectionExpiration,
  prepareConnectionRegistration,
  prepareConnectionRevocation,
  prepareConnectionTestResult,
  validateWorkspaceMemberReplacement,
  validateWorkspaceOwnerMemberRepair,
  validatePersonalWorkspaceBootstrapOwnerMember,
  validateWorkspaceInitialOwner,
  sharedWorkspaceCreationAllowed,
  isCanonicalActiveWorkspaceOwner,
  assertWorkspaceBillingIntent,
  assertWorkspaceBillingClaim,
  assertWorkspaceBillingBindingRecord,
  workspaceBillingPreparationMatches,
  validateWorkspaceReplacement,
  assertCapsulePlanCreationFence,
  assertPlanRunPreparation,
  assertCapsuleInterfaceMaterializationIntentClaimInput,
  assertCapsuleInterfaceMaterializationIntentSettlementInput,
  assertRetryCapsuleInterfaceMaterializationIntentInput,
  assertRenewCapsuleInterfaceMaterializationIntentLeaseInput,
  boundedActivityWorkspaceIds,
  capsuleInterfaceMaterializationFailureListLimit,
  clampActivityLimit,
  clampActivityLedgerPageLimit,
  type ActivityLedgerPageInput,
  clampRecoverableOpenTofuRunListLimit,
  clampRunListLimit,
  capsuleLifecycleMutationAlreadyApplied,
  capsuleLifecycleMutationPatch,
  capsuleUninstallAdmissionAuthority,
  assertCapsuleAbandonmentInput,
  capsuleAbandonmentTerminalMatches,
  capsuleAbandonmentTerminalCapsule,
  assertCapsuleApplyRunAdmissionFenceInput,
  capsuleApplyRunAdmissionFenceMatchesRun,
  capsuleApplyRunAdmissionFenceMatchesCurrent,
  reservedAutoApplyMatches,
  withoutPendingAutoApply,
  capsuleRuntimeSafetyFromRun,
  capsuleUsageTotalsFromGroups,
  PLAN_RUN_LOOKUP_BATCH_SIZE,
  CapsuleStateVersionGuardConflict,
  CapsuleStateGenerationGuardConflict,
  WorkspaceManagementAdmissionConflictError,
  CapsuleApplyRunAdmissionConflictError,
  CapsulePlanCreationFenceConflictError,
  isApplyRunRecord,
  isPlanRunRecord,
  isSourceSyncRunRecord,
  readSourceSyncSnapshotProducer,
  isRecoverableOpenTofuRunRecord,
  normalizeStoredCapsuleCompatibilityLevel,
  normalizeStoredCapsuleCompatibilityReport,
  normalizeWorkspaceManagement,
  parseStoredCapsuleRootModuleVariableDeclarations,
  parseStoredCapsuleCompatibilityProviderGraph,
  planRunPreparationPersistsInputs,
  PRE_PROVIDER_RUNNER_FAILURE_DIAGNOSTIC_CODES,
  planRunPreparationExactlyMatches,
  PlanRunPreparationConflictError,
  providerBindingSetAuthorityDigest,
  providerBindingSetTargetsCapsule,
  runtimeSecretRetirementDispatchAttempt,
  sourceSnapshotsExactlyMatch,
  workspaceAccountReplacementAllowed,
  workspaceAccountAuthorityAllowed,
  workspaceMemberMutationAllowed,
  workspaceMemberMutationDropsOwner,
  installConfigManagementAuthority,
  installConfigRequiresManagementAuthority,
  publicStoredInstallConfig,
  storeInstallConfig,
  sourceSyncRunStoredIdentityMatches,
  sourceSyncRunManagementAuthority,
  sourceSyncRunImmutableIdentityMatches,
  runStoredIdentityMatches,
  runDrainSettlementMatches,
  runRequiresStoredManagementAuthority,
  runManagementAuthority,
  runManagementAuthorityForIdentity,
  preserveStoredRunManagementAuthority,
  storeRunManagementAuthority,
  restoreRunCreationIdentityMatches,
  publicStoredRun,
  readSourceSyncAutoUpdateTargets,
  sourceSyncAutoUpdateTarget,
  assertSourceSyncPlanAdmission,
  sourceSyncPlanPreparationDigest,
  storePreparedPlan,
  storedSourceSyncPlanPreparation,
  sourceSyncPlanAdmissionMatches,
  type SourceSyncPlanAdmission,
  type SourceSyncPlanPreparation,
  type SourceSyncAutoUpdateTarget,
  capsuleWithoutOwnership,
  capsuleWithOwnershipForAdmission,
  storeSourceSyncRun,
  sourceSyncRunSuccessIdentityMatches,
  storedCapsuleCompatibilityProviderGraph,
  SourceSnapshotConflictError,
  SourceOwnershipConflictError,
  mergeReusableSourceSnapshotObservations,
  validateCommitRestoredStateInterfaceMaterialization,
  validateCommitRunStateInterfaceMaterializationIntent,
} from "./store.ts";
import {
  PG_GIT_INSTALL_PLAN_MANAGEMENT_BLOCKER_SQL,
} from "../install-plans/management_blockers_sql.ts";
import {
  capsuleInterfaceBlueprintsJson,
  type CapsuleInterfaceMaterializationIntent,
  validateCapsuleInterfaceMaterializationIntent,
} from "./interface_materialization_intent.ts";
import {
  artifactRecordFromRow,
  coerceRunRowStatus,
  normalizeCapsuleRecord,
  normalizeOptionalCapsuleRecord,
  normalizeOptionalSourceSnapshotRecord,
  normalizeSourceSnapshotRecord,
  normalizeUsageEvent,
  parseWorkspaceMemberRecord,
  WorkspaceMemberRowError,
  workspaceMemberFromRow,
  usageEventFromRow,
  usageResourceMetadataFromRow,
} from "./store_row_mappers.ts";
import type { SqlTransaction } from "../../adapters/storage/sql.ts";
import {
  stableJsonDigest,
  sha256Hex,
  stableStringify,
} from "../../adapters/source/digest.ts";
import {
  committedPostApplyRecoveryProofMatches,
  exactRecoveryProofsEqual,
  type CommittedPostApplyRecoveryRows,
} from "./committed_post_apply_recovery.ts";
import {
  observeSourceSyncSettlement,
  sourceSyncSettlementCensusMatches,
  sourceSyncSettlementReadMatches,
  MAX_SOURCE_RECONCILIATION_CAPSULES,
  SourceSyncSettlementConflictError,
  type SourceSyncSettlementRead,
  type SourceSyncSettlementReader,
} from "./source_sync_settlement.ts";
import {
  type CommitIdentityReconciliationInput,
  type ControlIdentityInventory,
  type IdentityReconciliationEvent,
  type IdentityWorkspaceSnapshot,
  type StoredIdentityReconciliationOperation,
  IDENTITY_INVENTORY_LIMIT,
  identityInventoryMatches,
  normalizeIdentityInventory,
  validateIdentityCommit,
} from "../identity-reconciliation/store.ts";
import { registerIdentityControlStorage } from "../identity-reconciliation/storage-identity.ts";

/** Discriminator stored in the single `runs` table (§27). */
// §27 runs.type values. Destroy runs persist their own discriminator
// (destroy_plan / destroy_apply) so the raw table matches the spec enum and
// the D1 backend; the typed accessors read both kinds of their family.
const RUN_KINDS_PLAN = ["plan", "destroy_plan"] as const;
const RUN_KINDS_APPLY = ["apply", "destroy_apply"] as const;
const RUN_KIND_SOURCE_SYNC = "source_sync";
const RUN_KIND_COMPATIBILITY_CHECK = "compatibility_check";

function compatibilityReportSourceId(value: string | null | undefined): string {
  if (!value?.trim()) {
    throw new TypeError(
      "CapsuleCompatibilityReport must reference a registered Git Source",
    );
  }
  return value;
}
const RUN_KIND_BACKUP = "backup";
const RUN_KIND_RESTORE = "restore";

/*
 * Complete, fail-closed safety projection used only by the private Workspace
 * freeze command.  This is deliberately not a second Run decoder: it checks
 * the physical/JSON fields that identify execution authority and the small
 * terminal evidence set described by workspace-management-quiescence.md.
 */
const PG_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL = `
  case
    when jsonb_typeof(run.run_json -> 'auditEvents') = 'array'
      then run.run_json -> 'auditEvents'
    else '[]'::jsonb
  end
`;

const PG_WORKSPACE_FREEZE_VALID_APPLY_AUDIT_SQL = `
  jsonb_typeof(run.run_json -> 'auditEvents') = 'array'
  and not exists (
    select 1
      from jsonb_array_elements(
        ${PG_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}
      ) as audit_event(value)
     where jsonb_typeof(audit_event.value) is distinct from 'object'
        or jsonb_typeof(audit_event.value -> 'type') is distinct from 'string'
        or btrim(audit_event.value ->> 'type') = ''
        or case
             when audit_event.value ? 'data' then
               jsonb_typeof(audit_event.value -> 'data') is distinct from 'object'
               or (
                 audit_event.value -> 'data' ? 'providerDispatched'
                 and jsonb_typeof(
                   audit_event.value -> 'data' -> 'providerDispatched'
                 ) is distinct from 'boolean'
            )
               or (
                 audit_event.value -> 'data' ? 'lifecycleActionDispatched'
                 and jsonb_typeof(
                   audit_event.value -> 'data' -> 'lifecycleActionDispatched'
                 ) is distinct from 'boolean'
               )
               or (
                 audit_event.value -> 'data' ? 'actionDispatched'
                 and jsonb_typeof(
                   audit_event.value -> 'data' -> 'actionDispatched'
                 ) is distinct from 'boolean'
               )
             else false
           end
  )
`;

const PG_WORKSPACE_FREEZE_APPLY_DISPATCHED_SQL = `
  exists (
    select 1
      from jsonb_array_elements(
        ${PG_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}
      ) as audit_event(value)
     where audit_event.value -> 'data' -> 'providerDispatched' = 'true'::jsonb
        or audit_event.value -> 'data' -> 'lifecycleActionDispatched' = 'true'::jsonb
        or (
          left(
            audit_event.value ->> 'type',
            length('lifecycle_action.')
          ) = 'lifecycle_action.'
          and audit_event.value -> 'data' -> 'actionDispatched' = 'true'::jsonb
        )
  )
`;

const PG_WORKSPACE_FREEZE_APPLY_FINALIZERS_SETTLED_SQL = `
  (
    select coalesce(
      max(audit_event.ordinality) filter (
        where audit_event.value ->> 'type' = 'billing.capture.pending'
      ),
      0
    )
      from jsonb_array_elements(
        ${PG_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}
      ) with ordinality as audit_event(value, ordinality)
  ) <= (
    select coalesce(
      max(audit_event.ordinality) filter (
        where audit_event.value ->> 'type' = 'billing.capture.completed'
      ),
      0
    )
      from jsonb_array_elements(
        ${PG_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}
      ) with ordinality as audit_event(value, ordinality)
  )
  and (
    select coalesce(
      max(audit_event.ordinality) filter (
        where audit_event.value ->> 'type' = 'runtime_secret.retirement.pending'
      ),
      0
    )
      from jsonb_array_elements(
        ${PG_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}
      ) with ordinality as audit_event(value, ordinality)
  ) <= (
    select coalesce(
      max(audit_event.ordinality) filter (
        where audit_event.value ->> 'type' = 'runtime_secret.retirement.completed'
      ),
      0
    )
      from jsonb_array_elements(
        ${PG_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}
      ) with ordinality as audit_event(value, ordinality)
  )
  and (
    select coalesce(
      max(audit_event.ordinality) filter (
        where audit_event.value ->> 'type' = 'runner_usage.pending'
      ),
      0
    )
      from jsonb_array_elements(
        ${PG_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}
      ) with ordinality as audit_event(value, ordinality)
  ) <= (
    select coalesce(
      max(audit_event.ordinality) filter (
        where audit_event.value ->> 'type' = 'runner_usage.completed'
      ),
      0
    )
      from jsonb_array_elements(
        ${PG_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}
      ) with ordinality as audit_event(value, ordinality)
  )
`;

/** Exact state-only recovery evidence required before it can settle a failed create. */
const PG_WORKSPACE_FREEZE_STATE_RECOVERY_SETTLED_SQL = (candidate: string) => `
  ${candidate}.lease_token is null
  and ${candidate}.kind = 'state_recovery'
  and ${candidate}.status = 'succeeded'
  and jsonb_typeof(${candidate}.run_json) = 'object'
  and jsonb_typeof(${candidate}.run_json -> 'id') = 'string'
  and btrim(${candidate}.run_json ->> 'id') <> ''
  and ${candidate}.run_json ->> 'id' = ${candidate}.id
  and jsonb_typeof(${candidate}.run_json -> 'workspaceId') = 'string'
  and btrim(${candidate}.run_json ->> 'workspaceId') <> ''
  and ${candidate}.run_json ->> 'workspaceId' = ${candidate}.space_id
  and jsonb_typeof(${candidate}.run_json -> 'status') = 'string'
  and ${candidate}.run_json ->> 'status' = ${candidate}.status
  and ${candidate}.source_id is null
  and not (${candidate}.run_json ? 'sourceId')
  and jsonb_typeof(${candidate}.run_json -> 'capsuleId') = 'string'
  and btrim(${candidate}.run_json ->> 'capsuleId') <> ''
  and ${candidate}.run_json ->> 'capsuleId' = ${candidate}.installation_id
  and jsonb_typeof(${candidate}.run_json -> 'environment') = 'string'
  and btrim(${candidate}.run_json ->> 'environment') <> ''
  and jsonb_typeof(${candidate}.run_json -> 'createdAt') = 'string'
  and btrim(${candidate}.run_json ->> 'createdAt') <> ''
  and ${candidate}.run_json ->> 'createdAt' = ${candidate}.created_at
  and (
    not (${candidate}.run_json ? 'heartbeatAt')
    and ${candidate}.heartbeat_at is null
    or jsonb_typeof(${candidate}.run_json -> 'heartbeatAt') = 'number'
      and ${candidate}.heartbeat_at between 0 and 9007199254740991
      and ${candidate}.run_json -> 'heartbeatAt' = to_jsonb(${candidate}.heartbeat_at)
  )
  and (
    not (${candidate}.run_json ? 'startedAt')
    or jsonb_typeof(${candidate}.run_json -> 'startedAt') = 'string'
      and btrim(${candidate}.run_json ->> 'startedAt') <> ''
  )
  and (
    not (${candidate}.run_json ? 'finishedAt')
    or jsonb_typeof(${candidate}.run_json -> 'finishedAt') = 'string'
      and btrim(${candidate}.run_json ->> 'finishedAt') <> ''
  )
  and jsonb_typeof(${candidate}.run_json -> 'type') = 'string'
  and ${candidate}.run_json ->> 'type' = 'state_recovery'
  and not (${candidate}.run_json ? 'kind')
  and not (${candidate}.run_json ? 'operation')
  and jsonb_typeof(${candidate}.run_json -> 'capsuleId') = 'string'
  and jsonb_typeof(${candidate}.run_json -> 'planRunId') = 'string'
  and btrim(${candidate}.run_json ->> 'planRunId') <> ''
  and jsonb_typeof(${candidate}.run_json -> 'sourceSnapshotId') = 'string'
  and btrim(${candidate}.run_json ->> 'sourceSnapshotId') <> ''
  and jsonb_typeof(${candidate}.run_json -> 'stateRecovery') = 'object'
  and jsonb_typeof(${candidate}.run_json -> 'stateRecovery' -> 'failedApplyRunId') = 'string'
  and btrim(${candidate}.run_json -> 'stateRecovery' ->> 'failedApplyRunId') <> ''
  and jsonb_typeof(${candidate}.run_json -> 'stateRecovery' -> 'recoveredStateVersionId') = 'string'
  and btrim(${candidate}.run_json -> 'stateRecovery' ->> 'recoveredStateVersionId') <> ''
  and jsonb_typeof(${candidate}.run_json -> 'stateRecovery' -> 'sourceSnapshotId') = 'string'
  and ${candidate}.run_json -> 'stateRecovery' ->> 'sourceSnapshotId' =
    ${candidate}.run_json ->> 'sourceSnapshotId'
  and jsonb_typeof(${candidate}.run_json -> 'stateRecovery' -> 'plaintextSha256') = 'string'
  and ${candidate}.run_json -> 'stateRecovery' ->> 'plaintextSha256' ~ '^sha256:[0-9a-f]{64}$'
  and jsonb_typeof(${candidate}.run_json -> 'stateRecovery' -> 'encryptedDigest') = 'string'
  and ${candidate}.run_json -> 'stateRecovery' ->> 'encryptedDigest' ~ '^sha256:[0-9a-f]{64}$'
  and jsonb_typeof(${candidate}.run_json -> 'stateRecovery' -> 'artifactEvidenceDigest') = 'string'
  and ${candidate}.run_json -> 'stateRecovery' ->> 'artifactEvidenceDigest' ~ '^sha256:[0-9a-f]{64}$'
  and exists (
    select 1
      from takosumi_state_versions as recovery_state
      join takosumi_runs as failed_apply
        on failed_apply.id = ${candidate}.run_json -> 'stateRecovery' ->> 'failedApplyRunId'
     where recovery_state.id =
         ${candidate}.run_json -> 'stateRecovery' ->> 'recoveredStateVersionId'
       and recovery_state.space_id = ${candidate}.space_id
       and recovery_state.installation_id = ${candidate}.installation_id
       and recovery_state.environment = ${candidate}.run_json ->> 'environment'
       and recovery_state.generation = 1
       and recovery_state.snapshot_json -> 'id' = to_jsonb(recovery_state.id)
       and recovery_state.snapshot_json -> 'workspaceId' = to_jsonb(recovery_state.space_id)
       and recovery_state.snapshot_json -> 'capsuleId' = to_jsonb(recovery_state.installation_id)
       and recovery_state.snapshot_json -> 'environment' = to_jsonb(recovery_state.environment)
       and recovery_state.snapshot_json -> 'generation' = to_jsonb(recovery_state.generation)
       and recovery_state.snapshot_json -> 'createdByRunId' = to_jsonb(${candidate}.id)
       and recovery_state.snapshot_json -> 'digest' =
         ${candidate}.run_json -> 'stateRecovery' -> 'plaintextSha256'
       and failed_apply.kind = 'apply'
       and failed_apply.status = 'failed'
       and failed_apply.space_id = ${candidate}.space_id
       and failed_apply.installation_id = ${candidate}.installation_id
       and failed_apply.run_json ->> 'id' = failed_apply.id
       and failed_apply.run_json ->> 'workspaceId' = failed_apply.space_id
       and failed_apply.run_json ->> 'status' = failed_apply.status
       and failed_apply.run_json ->> 'operation' = 'create'
       and failed_apply.run_json ->> 'planRunId' = ${candidate}.run_json ->> 'planRunId'
       and failed_apply.run_json ->> 'capsuleId' = ${candidate}.run_json ->> 'capsuleId'
       and not (failed_apply.run_json ? 'stateVersionId')
       and not (failed_apply.run_json ? 'outputId')
  )
`;

const PG_WORKSPACE_FREEZE_RUN_BLOCKER_SQL = `
  not coalesce((
    run.lease_token is null
    and run.kind in (
      'plan', 'destroy_plan', 'drift_check', 'apply', 'destroy_apply',
      'source_sync', 'compatibility_check', 'backup', 'restore', 'state_recovery'
    )
    and run.status in ('succeeded', 'failed', 'cancelled', 'expired')
    and jsonb_typeof(run.run_json) = 'object'
    and jsonb_typeof(run.run_json -> 'id') = 'string'
    and btrim(run.run_json ->> 'id') <> ''
    and run.run_json ->> 'id' = run.id
    and jsonb_typeof(run.run_json -> 'workspaceId') = 'string'
    and btrim(run.run_json ->> 'workspaceId') <> ''
    and run.run_json ->> 'workspaceId' = run.space_id
    and jsonb_typeof(run.run_json -> 'status') = 'string'
    and run.run_json ->> 'status' = run.status
    and case
      when run.source_id is null then not (run.run_json ? 'sourceId')
      else jsonb_typeof(run.run_json -> 'sourceId') = 'string'
        and btrim(run.run_json ->> 'sourceId') <> ''
        and run.run_json ->> 'sourceId' = run.source_id
    end
    and case
      when run.installation_id is null then not (run.run_json ? 'capsuleId')
      else jsonb_typeof(run.run_json -> 'capsuleId') = 'string'
        and btrim(run.run_json ->> 'capsuleId') <> ''
        and run.run_json ->> 'capsuleId' = run.installation_id
    end
    and (
      not (run.run_json ? 'environment')
      or (
        jsonb_typeof(run.run_json -> 'environment') = 'string'
        and btrim(run.run_json ->> 'environment') <> ''
      )
    )
    and case
      when run.kind in ('plan', 'destroy_plan', 'drift_check') then
        not (run.run_json ? 'environment')
        and (
          not (run.run_json ? 'capsuleContext')
          or (
            jsonb_typeof(run.run_json -> 'capsuleContext') = 'object'
            and jsonb_typeof(run.run_json -> 'capsuleContext' -> 'workspaceId') = 'string'
            and run.run_json -> 'capsuleContext' ->> 'workspaceId' = run.space_id
            and jsonb_typeof(run.run_json -> 'capsuleContext' -> 'capsuleId') = 'string'
            and btrim(run.run_json -> 'capsuleContext' ->> 'capsuleId') <> ''
            and run.run_json -> 'capsuleContext' ->> 'capsuleId' = run.installation_id
            and jsonb_typeof(run.run_json -> 'capsuleContext' -> 'environment') = 'string'
            and btrim(run.run_json -> 'capsuleContext' ->> 'environment') <> ''
          )
        )
      else true
    end
    and case
      when run.heartbeat_at is null then not (run.run_json ? 'heartbeatAt')
      else run.heartbeat_at between 0 and 9007199254740991
        and jsonb_typeof(run.run_json -> 'heartbeatAt') = 'number'
        and run.run_json -> 'heartbeatAt' = to_jsonb(run.heartbeat_at)
    end
    and case
      when run.kind in ('plan', 'destroy_plan', 'drift_check', 'apply', 'destroy_apply')
      then
        case when jsonb_typeof(run.run_json -> 'createdAt') = 'number' then
          run.run_json ->> 'createdAt' ~ '^(0|[1-9][0-9]*)$'
          and (run.run_json ->> 'createdAt')::numeric <= 9007199254740991
        else false end
        and run.run_json ->> 'createdAt' = run.created_at
        and case when jsonb_typeof(run.run_json -> 'updatedAt') = 'number' then
          run.run_json ->> 'updatedAt' ~ '^(0|[1-9][0-9]*)$'
          and (run.run_json ->> 'updatedAt')::numeric <= 9007199254740991
        else false end
        and (
          not (run.run_json ? 'startedAt')
          or case when jsonb_typeof(run.run_json -> 'startedAt') = 'number' then
            run.run_json ->> 'startedAt' ~ '^(0|[1-9][0-9]*)$'
            and (run.run_json ->> 'startedAt')::numeric <= 9007199254740991
          else false end
        )
        and (
          not (run.run_json ? 'finishedAt')
          or case when jsonb_typeof(run.run_json -> 'finishedAt') = 'number' then
            run.run_json ->> 'finishedAt' ~ '^(0|[1-9][0-9]*)$'
            and (run.run_json ->> 'finishedAt')::numeric <= 9007199254740991
          else false end
        )
      else
        jsonb_typeof(run.run_json -> 'createdAt') = 'string'
        and btrim(run.run_json ->> 'createdAt') <> ''
        and run.run_json ->> 'createdAt' = run.created_at
        and (
          not (run.run_json ? 'startedAt')
          or (
            jsonb_typeof(run.run_json -> 'startedAt') = 'string'
            and btrim(run.run_json ->> 'startedAt') <> ''
          )
        )
        and (
          not (run.run_json ? 'finishedAt')
          or (
            jsonb_typeof(run.run_json -> 'finishedAt') = 'string'
            and btrim(run.run_json ->> 'finishedAt') <> ''
          )
        )
    end
    and case
      when run.kind in ('plan', 'destroy_plan', 'drift_check') then
        (
          not (run.run_json ? 'requiresApproval')
          or jsonb_typeof(run.run_json -> 'requiresApproval') = 'boolean'
        )
        and (
          not (run.run_json ? 'appliedApplyRunId')
          or (
            jsonb_typeof(run.run_json -> 'appliedApplyRunId') = 'string'
            and btrim(run.run_json ->> 'appliedApplyRunId') <> ''
          )
        )
        and (
          not (run.run_json ? 'approval')
          or (
            jsonb_typeof(run.run_json -> 'approval') = 'object'
            and case when jsonb_typeof(
              run.run_json -> 'approval' -> 'approvedAt'
            ) = 'number' then
              run.run_json -> 'approval' ->> 'approvedAt' ~
                '^(0|[1-9][0-9]*)$'
              and (run.run_json -> 'approval' ->> 'approvedAt')::numeric <=
                9007199254740991
            else false end
          )
        )
        and not (
          run.status = 'succeeded'
          and run.kind <> 'drift_check'
          and (
            run.run_json ->> 'operation' = 'destroy'
            or coalesce(
              run.run_json -> 'requiresApproval' = 'true'::jsonb,
              false
            )
          )
          and not (run.run_json ? 'approval')
          and not (run.run_json ? 'appliedApplyRunId')
        )
      else true
    end
    and case run.kind
      when 'plan' then
        not (run.run_json ? 'kind')
        and not (run.run_json ? 'type')
        and not (run.run_json ? 'planRunId')
        and not (run.run_json ? 'expected')
        and not (run.run_json ? 'driftCheck')
        and run.run_json ->> 'operation' in ('create', 'update')
        and jsonb_typeof(run.run_json -> 'sourceDigest') = 'string'
        and btrim(run.run_json ->> 'sourceDigest') <> ''
        and jsonb_typeof(run.run_json -> 'variablesDigest') = 'string'
        and btrim(run.run_json ->> 'variablesDigest') <> ''
      when 'destroy_plan' then
        not (run.run_json ? 'kind')
        and not (run.run_json ? 'type')
        and not (run.run_json ? 'planRunId')
        and not (run.run_json ? 'expected')
        and not (run.run_json ? 'driftCheck')
        and run.run_json ->> 'operation' = 'destroy'
        and jsonb_typeof(run.run_json -> 'sourceDigest') = 'string'
        and btrim(run.run_json ->> 'sourceDigest') <> ''
        and jsonb_typeof(run.run_json -> 'variablesDigest') = 'string'
        and btrim(run.run_json ->> 'variablesDigest') <> ''
      when 'drift_check' then
        not (run.run_json ? 'kind')
        and not (run.run_json ? 'type')
        and not (run.run_json ? 'planRunId')
        and not (run.run_json ? 'expected')
        and run.run_json ->> 'operation' = 'update'
        and run.run_json -> 'driftCheck' = 'true'::jsonb
        and jsonb_typeof(run.run_json -> 'sourceDigest') = 'string'
        and btrim(run.run_json ->> 'sourceDigest') <> ''
        and jsonb_typeof(run.run_json -> 'variablesDigest') = 'string'
        and btrim(run.run_json ->> 'variablesDigest') <> ''
      when 'apply' then
        not (run.run_json ? 'kind')
        and not (run.run_json ? 'type')
        and not (run.run_json ? 'sourceDigest')
        and not (run.run_json ? 'variablesDigest')
        and run.run_json ->> 'operation' in ('create', 'update')
        and jsonb_typeof(run.run_json -> 'planRunId') = 'string'
        and btrim(run.run_json ->> 'planRunId') <> ''
        and jsonb_typeof(run.run_json -> 'expected') = 'object'
        and ${PG_WORKSPACE_FREEZE_VALID_APPLY_AUDIT_SQL}
        and ${PG_WORKSPACE_FREEZE_APPLY_FINALIZERS_SETTLED_SQL}
        and case run.status
          when 'succeeded' then true
          when 'failed' then
            not (run.run_json ? 'stateVersionId')
            and not (run.run_json ? 'outputId')
            and not (run.run_json ? 'executionEvidence')
            and (
              exists (
                select 1
                  from takosumi_runs as recovery_run
                 where recovery_run.space_id = run.space_id
                   and recovery_run.run_json -> 'stateRecovery' ->> 'failedApplyRunId' = run.id
                   and recovery_run.run_json ->> 'capsuleId' = run.run_json ->> 'capsuleId'
                   and run.run_json ->> 'operation' = 'create'
                   and ${PG_WORKSPACE_FREEZE_STATE_RECOVERY_SETTLED_SQL("recovery_run")}
              )
              or (
                not (${PG_WORKSPACE_FREEZE_APPLY_DISPATCHED_SQL})
                and exists (
              select 1
                from jsonb_array_elements(
                  ${PG_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}
                ) as audit_event(value)
               where audit_event.value ->> 'type' = 'apply.failed'
                 and audit_event.value -> 'data' -> 'providerDispatched' = 'false'::jsonb
                )
              )
            )
          else
            not (run.run_json ? 'stateVersionId')
            and not (run.run_json ? 'outputId')
            and not (run.run_json ? 'executionEvidence')
            and not (run.run_json ? 'startedAt')
            and not (run.run_json ? 'heartbeatAt')
            and not (${PG_WORKSPACE_FREEZE_APPLY_DISPATCHED_SQL})
        end
      when 'destroy_apply' then
        not (run.run_json ? 'kind')
        and not (run.run_json ? 'type')
        and not (run.run_json ? 'sourceDigest')
        and not (run.run_json ? 'variablesDigest')
        and run.run_json ->> 'operation' = 'destroy'
        and jsonb_typeof(run.run_json -> 'planRunId') = 'string'
        and btrim(run.run_json ->> 'planRunId') <> ''
        and jsonb_typeof(run.run_json -> 'expected') = 'object'
        and ${PG_WORKSPACE_FREEZE_VALID_APPLY_AUDIT_SQL}
        and ${PG_WORKSPACE_FREEZE_APPLY_FINALIZERS_SETTLED_SQL}
        and case run.status
          when 'succeeded' then true
          when 'failed' then
            not (run.run_json ? 'stateVersionId')
            and not (run.run_json ? 'outputId')
            and not (run.run_json ? 'executionEvidence')
            and not (${PG_WORKSPACE_FREEZE_APPLY_DISPATCHED_SQL})
            and exists (
              select 1
                from jsonb_array_elements(
                  ${PG_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}
                ) as audit_event(value)
               where (
                   audit_event.value ->> 'type' = 'apply.failed'
                   or audit_event.value ->> 'type' = 'destroy.failed'
                 )
                 and audit_event.value -> 'data' -> 'providerDispatched' = 'false'::jsonb
            )
          else
            not (run.run_json ? 'stateVersionId')
            and not (run.run_json ? 'outputId')
            and not (run.run_json ? 'executionEvidence')
            and not (run.run_json ? 'startedAt')
            and not (run.run_json ? 'heartbeatAt')
            and not (${PG_WORKSPACE_FREEZE_APPLY_DISPATCHED_SQL})
        end
      when 'source_sync' then
        run.status in ('succeeded', 'failed')
        and run.run_json ->> 'kind' = 'source_sync'
        and not (run.run_json ? 'type')
        and not (run.run_json ? 'operation')
        and not (run.run_json ? 'sourceDigest')
        and not (run.run_json ? 'variablesDigest')
        and not (run.run_json ? 'planRunId')
        and not (run.run_json ? 'expected')
        and jsonb_typeof(run.run_json -> 'sourceId') = 'string'
        and btrim(run.run_json ->> 'sourceId') <> ''
      when 'compatibility_check' then
        run.run_json ->> 'type' = 'compatibility_check'
        and not (run.run_json ? 'kind')
        and not (run.run_json ? 'operation')
        and not (run.run_json ? 'sourceDigest')
        and not (run.run_json ? 'variablesDigest')
        and not (run.run_json ? 'planRunId')
        and not (run.run_json ? 'expected')
      when 'backup' then
        run.run_json ->> 'type' = 'backup'
        and not (run.run_json ? 'kind')
        and not (run.run_json ? 'operation')
        and not (run.run_json ? 'sourceDigest')
        and not (run.run_json ? 'variablesDigest')
        and not (run.run_json ? 'planRunId')
        and not (run.run_json ? 'expected')
      when 'restore' then
        run.run_json ->> 'type' = 'restore'
        and not (run.run_json ? 'kind')
        and not (run.run_json ? 'operation')
        and not (run.run_json ? 'sourceDigest')
        and not (run.run_json ? 'variablesDigest')
        and not (run.run_json ? 'planRunId')
        and not (run.run_json ? 'expected')
        and jsonb_typeof(run.run_json -> 'capsuleId') = 'string'
        and btrim(run.run_json ->> 'capsuleId') <> ''
        and jsonb_typeof(run.run_json -> 'environment') = 'string'
        and btrim(run.run_json ->> 'environment') <> ''
        and case run.status
          when 'cancelled' then
            not (run.run_json ? 'startedAt')
            and not (run.run_json ? 'heartbeatAt')
            and not (run.run_json ? 'restoredStateVersionId')
            and not (run.run_json ? 'restoredServiceData')
          when 'succeeded' then
            jsonb_typeof(run.run_json -> 'restoredStateVersionId') = 'string'
            and btrim(run.run_json ->> 'restoredStateVersionId') <> ''
            and jsonb_typeof(run.run_json -> 'restoredFromStateVersionId') = 'string'
            and btrim(run.run_json ->> 'restoredFromStateVersionId') <> ''
            and (
              not (run.run_json ? 'restoreServiceData')
              and not (run.run_json ? 'restoredServiceData')
              or run.run_json -> 'restoreServiceData' = 'false'::jsonb
                and not (run.run_json ? 'restoredServiceData')
              or run.run_json -> 'restoreServiceData' = 'true'::jsonb
                and jsonb_typeof(run.run_json -> 'restoredServiceData') = 'object'
                and run.run_json -> 'restoredServiceData' ->> 'status' = 'restored'
                and jsonb_typeof(
                  run.run_json -> 'restoredServiceData' -> 'ref'
                ) = 'string'
                and btrim(
                  run.run_json -> 'restoredServiceData' ->> 'ref'
                ) <> ''
                and jsonb_typeof(
                  run.run_json -> 'restoredServiceData' -> 'digest'
                ) = 'string'
                and btrim(
                  run.run_json -> 'restoredServiceData' ->> 'digest'
                ) <> ''
               )
            and exists (
              select 1
                from takosumi_state_versions as target_state
                join takosumi_state_versions as source_state
                  on source_state.id = run.run_json ->> 'restoredFromStateVersionId'
               where target_state.id = run.run_json ->> 'restoredStateVersionId'
                 and target_state.space_id = run.space_id
                 and target_state.installation_id = run.installation_id
                 and target_state.environment = run.run_json ->> 'environment'
                 and source_state.space_id = run.space_id
                 and source_state.installation_id = run.installation_id
                 and source_state.environment = run.run_json ->> 'environment'
                 and target_state.generation > source_state.generation
                 and jsonb_typeof(run.run_json -> 'restoreStateGeneration') = 'number'
                 and run.run_json -> 'restoreStateGeneration' =
                   to_jsonb(source_state.generation)
                 and jsonb_typeof(target_state.snapshot_json) = 'object'
                 and target_state.snapshot_json -> 'id' = to_jsonb(target_state.id)
                 and target_state.snapshot_json -> 'workspaceId' = to_jsonb(target_state.space_id)
                 and target_state.snapshot_json -> 'capsuleId' = to_jsonb(target_state.installation_id)
                 and target_state.snapshot_json -> 'environment' = to_jsonb(target_state.environment)
                 and target_state.snapshot_json -> 'generation' =
                   to_jsonb(target_state.generation)
                 and target_state.snapshot_json -> 'createdByRunId' = to_jsonb(run.id)
                 and jsonb_typeof(source_state.snapshot_json) = 'object'
                 and source_state.snapshot_json -> 'id' = to_jsonb(source_state.id)
                 and source_state.snapshot_json -> 'workspaceId' = to_jsonb(source_state.space_id)
                 and source_state.snapshot_json -> 'capsuleId' = to_jsonb(source_state.installation_id)
                 and source_state.snapshot_json -> 'environment' = to_jsonb(source_state.environment)
                 and source_state.snapshot_json -> 'generation' =
                   to_jsonb(source_state.generation)
                 and jsonb_typeof(source_state.snapshot_json -> 'createdByRunId') = 'string'
                 and btrim(source_state.snapshot_json ->> 'createdByRunId') <> ''
                 and (
                   (
                     not exists (
                       select 1
                         from takosumi_capsule_interface_materialization_intents
                        where id = 'cimi_' ||
                          (source_state.snapshot_json ->> 'createdByRunId')
                     )
                     and not exists (
                       select 1
                         from takosumi_capsule_interface_materialization_intents
                        where id = 'cimi_restore_' ||
                          (source_state.snapshot_json ->> 'createdByRunId')
                     )
                   )
                   or exists (
                     select 1
                       from takosumi_capsule_interface_materialization_intents
                         as source_intent
                      where source_intent.id = case
                        when exists (
                          select 1
                            from takosumi_capsule_interface_materialization_intents
                           where id = 'cimi_' ||
                             (source_state.snapshot_json ->> 'createdByRunId')
                        ) then 'cimi_' ||
                          (source_state.snapshot_json ->> 'createdByRunId')
                        else 'cimi_restore_' ||
                          (source_state.snapshot_json ->> 'createdByRunId')
                      end
                        and source_intent.workspace_id = run.space_id
                        and source_intent.capsule_id = run.installation_id
                        and source_intent.state_version_id = source_state.id
                        and source_intent.state_generation = source_state.generation
                        and exists (
                          select 1
                            from takosumi_capsule_interface_materialization_intents
                              as replacement_intent
                           where replacement_intent.id = 'cimi_restore_' || run.id
                             and replacement_intent.apply_run_id is null
                             and replacement_intent.restore_run_id = run.id
                             and replacement_intent.source_intent_id = source_intent.id
                             and replacement_intent.workspace_id = run.space_id
                             and replacement_intent.capsule_id = run.installation_id
                             and replacement_intent.state_version_id = target_state.id
                             and replacement_intent.state_generation = target_state.generation
                             and replacement_intent.blueprints_digest =
                               source_intent.blueprints_digest
                        )
                   )
                 )
            )
          else false
        end
      when 'state_recovery' then
        ${PG_WORKSPACE_FREEZE_STATE_RECOVERY_SETTLED_SQL("run")}
      else false
    end
  ), false)
`;

const PG_WORKSPACE_FREEZE_INTERFACE_BLOCKER_SQL = `
  not coalesce((
    intent.status = 'completed'
    and intent.lease_token is null
    and intent.lease_expires_at is null
    and intent.error_json is null
    and intent.dead_lettered_at is null
    and btrim(intent.id) <> ''
    and btrim(intent.workspace_id) <> ''
    and btrim(intent.capsule_id) <> ''
    and btrim(intent.install_config_id) <> ''
    and btrim(intent.state_version_id) <> ''
    and btrim(intent.output_id) <> ''
    and btrim(intent.completed_at) <> ''
    and intent.state_generation >= 1
    and intent.total_items >= 1
    and intent.next_item_index between 0 and intent.total_items
    and intent.attempts >= 0
    and intent.blueprints_digest ~ '^sha256:[0-9a-f]{64}$'
    and (
      intent.apply_run_id is not null
      and btrim(intent.apply_run_id) <> ''
      and intent.restore_run_id is null
      and intent.source_intent_id is null
      and intent.id = 'cimi_' || intent.apply_run_id
      or intent.apply_run_id is null
      and intent.restore_run_id is not null
      and btrim(intent.restore_run_id) <> ''
      and intent.source_intent_id is not null
      and btrim(intent.source_intent_id) <> ''
      and intent.id = 'cimi_restore_' || intent.restore_run_id
    )
    and exists (
      select 1
        from takosumi_runs as origin_run
       where origin_run.id = coalesce(intent.apply_run_id, intent.restore_run_id)
         and origin_run.space_id = intent.workspace_id
         and origin_run.installation_id = intent.capsule_id
         and origin_run.status = 'succeeded'
         and (
           intent.apply_run_id is not null and origin_run.kind = 'apply'
           or intent.restore_run_id is not null and origin_run.kind = 'restore'
         )
    )
    and exists (
      select 1
        from takosumi_state_versions as intent_state
       where intent_state.id = intent.state_version_id
         and intent_state.space_id = intent.workspace_id
         and intent_state.installation_id = intent.capsule_id
         and intent_state.generation = intent.state_generation
         and jsonb_typeof(intent_state.snapshot_json) = 'object'
         and intent_state.snapshot_json -> 'id' = to_jsonb(intent_state.id)
         and intent_state.snapshot_json -> 'workspaceId' = to_jsonb(intent_state.space_id)
         and intent_state.snapshot_json -> 'capsuleId' = to_jsonb(intent_state.installation_id)
         and intent_state.snapshot_json -> 'generation' =
           to_jsonb(intent_state.generation)
         and intent_state.snapshot_json -> 'createdByRunId' =
           to_jsonb(coalesce(intent.apply_run_id, intent.restore_run_id))
    )
    and (
      intent.restore_run_id is null
      or exists (
        select 1
          from takosumi_runs as restore_origin
          join takosumi_state_versions as source_state
            on source_state.id =
              restore_origin.run_json ->> 'restoredFromStateVersionId'
          join takosumi_capsule_interface_materialization_intents
            as source_intent
            on source_intent.id = intent.source_intent_id
         where restore_origin.id = intent.restore_run_id
           and restore_origin.kind = 'restore'
           and restore_origin.space_id = intent.workspace_id
           and restore_origin.installation_id = intent.capsule_id
           and jsonb_typeof(
                 restore_origin.run_json -> 'restoredFromStateVersionId'
               ) = 'string'
           and source_state.space_id = intent.workspace_id
           and source_state.installation_id = intent.capsule_id
           and source_state.environment =
             restore_origin.run_json ->> 'environment'
           and source_state.generation >= 1
           and jsonb_typeof(source_state.snapshot_json) = 'object'
           and source_state.snapshot_json -> 'id' = to_jsonb(source_state.id)
           and source_state.snapshot_json -> 'workspaceId' = to_jsonb(source_state.space_id)
           and source_state.snapshot_json -> 'capsuleId' =
             to_jsonb(source_state.installation_id)
           and source_state.snapshot_json -> 'environment' =
             to_jsonb(source_state.environment)
           and source_state.snapshot_json -> 'generation' =
             to_jsonb(source_state.generation)
           and jsonb_typeof(
                 source_state.snapshot_json -> 'createdByRunId'
               ) = 'string'
           and btrim(
                 source_state.snapshot_json ->> 'createdByRunId'
               ) <> ''
           and source_intent.id = case
             when exists (
               select 1
                 from takosumi_capsule_interface_materialization_intents
                where id = 'cimi_' ||
                  (source_state.snapshot_json ->> 'createdByRunId')
             ) then 'cimi_' ||
               (source_state.snapshot_json ->> 'createdByRunId')
             else 'cimi_restore_' ||
               (source_state.snapshot_json ->> 'createdByRunId')
           end
           and source_intent.workspace_id = intent.workspace_id
           and source_intent.capsule_id = intent.capsule_id
           and source_intent.install_config_id = intent.install_config_id
           and source_intent.state_version_id = source_state.id
           and source_intent.state_generation = source_state.generation
           and source_intent.blueprints_digest = intent.blueprints_digest
      )
    )
    and jsonb_typeof(intent.receipt_json) = 'object'
    and (
      select count(*)
        from jsonb_object_keys(
          case when jsonb_typeof(intent.receipt_json) = 'object'
            then intent.receipt_json else '{}'::jsonb end
        )
    ) = 3
    and jsonb_typeof(intent.receipt_json -> 'disposition') = 'string'
    and intent.receipt_json ->> 'disposition' in (
      'materialized',
      'retired_before_materialization',
      'superseded_before_materialization'
    )
    and jsonb_typeof(intent.receipt_json -> 'blueprintsDigest') = 'string'
    and intent.receipt_json ->> 'blueprintsDigest' = intent.blueprints_digest
    and jsonb_typeof(intent.receipt_json -> 'completedAt') = 'string'
    and intent.receipt_json ->> 'completedAt' = intent.completed_at
    and (
      intent.receipt_json ->> 'disposition' <> 'materialized'
      or intent.next_item_index = intent.total_items
    )
  ), false)
`;

/** Internal transaction abort used when a manual-backup settlement CAS loses. */
class BackupCommitConflictError extends Error {
  constructor() {
    super("manual Backup settlement conflict");
    this.name = "BackupCommitConflictError";
  }
}

/** Internal transaction abort used when a compatibility settlement CAS loses. */
class CompatibilityCheckCommitConflictError extends Error {
  constructor() {
    super("compatibility Check settlement conflict");
    this.name = "CompatibilityCheckCommitConflictError";
  }
}

const PG_PRE_PROVIDER_FAILURE_CODE_SQL =
  PRE_PROVIDER_RUNNER_FAILURE_DIAGNOSTIC_CODES.map((code) => `'${code}'`).join(
    ", ",
  );

function pgRunCreatedAtMillisOrder(): SQL {
  return sql`
    CASE
      WHEN ${pgSchema.runs.createdAt} ~ '^[0-9]+$'
        THEN ${pgSchema.runs.createdAt}::double precision
      ELSE EXTRACT(EPOCH FROM ${pgSchema.runs.createdAt}::timestamptz) * 1000
    END
  `;
}

/**
 * Parse a stored Run timestamp with the same numeric-then-Date.parse order as
 * runTimestampValue, without allowing malformed input to reach a cast.
 *
 * This deliberately remains local to recoverable-run queries. The older
 * runtime-safety expressions above have a separate compatibility surface and
 * must not be changed as part of this bounded listing fix.
 */
function pgRecoverableRunTimestampMillis(value: SQL): SQL {
  return sql`
    CASE
      WHEN ${value} IS NULL THEN NULL
      WHEN pg_input_is_valid(${value}, 'double precision') THEN
        CASE
          WHEN (${value})::double precision BETWEEN
            -1.7976931348623157e+308::double precision AND
            1.7976931348623157e+308::double precision
            THEN (${value})::double precision
          ELSE NULL
        END
      WHEN pg_input_is_valid(${value}, 'timestamptz') THEN
        FLOOR(EXTRACT(EPOCH FROM (${value})::timestamptz) * 1000)
      ELSE NULL
    END
  `;
}

/**
 * Safety ordering is based on the lifecycle effect, not immutable creation.
 * A restore can sit in waiting_approval while newer applies finish, then become
 * queued; while destructive work is in flight it must dominate every terminal
 * candidate regardless of when its Run row was created.
 */
function pgRunRuntimeSafetyInFlightOrder(): SQL {
  return sql`
    CASE
      WHEN ${pgSchema.runs.kind} = 'destroy_apply'
        AND ${pgSchema.runs.status} IN ('queued', 'running') THEN 1
      WHEN ${pgSchema.runs.kind} = 'restore'
        AND ${pgSchema.runs.status} IN ('queued', 'running') THEN 1
      ELSE 0
    END
  `;
}

/** Mirrors runtimeSafetyCandidateEffectTimestamp in store.ts. */
function pgRunRuntimeSafetyEffectAtMillisOrder(): SQL {
  return sql`
    CASE
      WHEN ${pgSchema.runs.kind} IN ('apply', 'destroy_apply') THEN COALESCE(
        NULLIF(${pgSchema.runs.runJson} ->> 'finishedAt', '')::double precision,
        NULLIF(${pgSchema.runs.runJson} ->> 'updatedAt', '')::double precision,
        ${pgSchema.runs.heartbeatAt}::double precision,
        NULLIF(${pgSchema.runs.runJson} ->> 'startedAt', '')::double precision,
        ${pgRunCreatedAtMillisOrder()}
      )
      WHEN ${pgSchema.runs.kind} = 'restore' THEN COALESCE(
        EXTRACT(
          EPOCH FROM NULLIF(${pgSchema.runs.runJson} ->> 'finishedAt', '')::timestamptz
        ) * 1000,
        ${pgSchema.runs.heartbeatAt}::double precision,
        EXTRACT(
          EPOCH FROM NULLIF(${pgSchema.runs.runJson} ->> 'startedAt', '')::timestamptz
        ) * 1000,
        ${pgRunCreatedAtMillisOrder()}
      )
      ELSE ${pgRunCreatedAtMillisOrder()}
    END
  `;
}

/** Mirrors runtimeSafetyCandidateRiskRank in store.ts. */
function pgRunRuntimeSafetyRiskOrder(): SQL {
  return sql`
    CASE
      WHEN ${pgSchema.runs.kind} = 'destroy_apply'
        AND ${pgSchema.runs.status} = 'succeeded' THEN 3
      WHEN ${pgSchema.runs.kind} = 'destroy_apply'
        AND ${pgSchema.runs.status} IN ('queued', 'running') THEN 2
      WHEN ${pgSchema.runs.status} IN ('failed', 'expired') THEN 1
      WHEN ${pgSchema.runs.kind} = 'restore'
        AND ${pgSchema.runs.status} IN ('queued', 'running') THEN 1
      ELSE 0
    END
  `;
}

function pgRuntimeSafetyCandidateWhere(capsuleId: string): SQL | undefined {
  return and(
    eq(pgSchema.runs.capsuleId, capsuleId),
    or(
      and(
        eq(pgSchema.runs.kind, "apply"),
        or(
          eq(pgSchema.runs.status, "succeeded"),
          and(eq(pgSchema.runs.status, "failed"), pgRunMutationDispatched()),
          and(eq(pgSchema.runs.status, "expired"), pgRunStarted()),
        ),
      ),
      and(
        eq(pgSchema.runs.kind, "destroy_apply"),
        or(
          inArray(pgSchema.runs.status, ["queued", "running", "succeeded"]),
          and(eq(pgSchema.runs.status, "failed"), pgRunMutationDispatched()),
          and(eq(pgSchema.runs.status, "expired"), pgRunStarted()),
        ),
      ),
      and(
        eq(pgSchema.runs.kind, RUN_KIND_RESTORE),
        inArray(pgSchema.runs.status, [
          "queued",
          "running",
          "succeeded",
          "failed",
          "expired",
        ]),
      ),
    ),
  );
}

/** Atomic CAS fence mirroring capsuleRuntimeSafetyFromRun. */
function pgCapsuleRuntimeSafetySafeOrAbsent(capsuleId: string): SQL {
  return sql`COALESCE((
    SELECT CASE
      WHEN ${pgSchema.runs.kind} IN ('apply', 'restore')
        AND ${pgSchema.runs.status} = 'succeeded' THEN TRUE
      ELSE FALSE
    END
    FROM ${pgSchema.runs}
    WHERE ${pgRuntimeSafetyCandidateWhere(capsuleId)}
    ORDER BY
      ${pgRunRuntimeSafetyInFlightOrder()} DESC,
      ${pgRunRuntimeSafetyEffectAtMillisOrder()} DESC,
      ${pgRunRuntimeSafetyRiskOrder()} DESC,
      ${pgSchema.runs.id} DESC
    LIMIT 1
  ), TRUE)`;
}

/**
 * PostgreSQL keeps the raw Run JSON alongside the public proof material. The
 * authority key is private persistence metadata and must not participate in
 * recovery proof digests, but the same raw snapshot still fences the eventual
 * capsule UPDATE against a concurrent Run change.
 */
type PgCommittedPostApplyRecoveryRows = CommittedPostApplyRecoveryRows & {
  readonly failedApplyRunStored: StoredRunRecord;
};

async function pgCommittedPostApplyRecoveryRows(
  db: PgRemoteDatabase<typeof pgSchema>,
  failedApplyRun: ApplyRun,
  proof: InstallConfigCommittedPostApplyRecoveryProof,
): Promise<PgCommittedPostApplyRecoveryRows | undefined> {
  const failedApplyRunStored = structuredClone(
    failedApplyRun as StoredRunRecord,
  );
  const [stateRows, outputRows] = await Promise.all([
    db
      .select({ json: pgSchema.stateVersions.snapshotJson })
      .from(pgSchema.stateVersions)
      .where(eq(pgSchema.stateVersions.id, proof.stateVersionId))
      .limit(1),
    db
      .select({ json: pgSchema.outputs.snapshotJson })
      .from(pgSchema.outputs)
      .where(eq(pgSchema.outputs.id, proof.outputId))
      .limit(1),
  ]);
  const stateVersion = parseRow(stateRows[0]) as StateVersion | undefined;
  const output = parseRow(outputRows[0]) as Output | undefined;
  return stateVersion && output
    ? {
        // Proof material is derived from the public Run projection; the
        // private authority metadata remains available only to the SQL fence.
        failedApplyRun: publicStoredRun(failedApplyRunStored) as ApplyRun,
        failedApplyRunStored,
        stateVersion,
        output,
      }
    : undefined;
}

/**
 * Same-statement recovery fence: latest decisive candidate plus the complete
 * Run/StateVersion/Output JSON rows used to derive the value-free receipt.
 */
function pgCapsuleCommittedPostApplyRecoveryFence(
  db: PgRemoteDatabase<typeof pgSchema>,
  capsuleId: string,
  rows: PgCommittedPostApplyRecoveryRows,
): SQL {
  const failedRunFence = db
    .select({ id: pgSchema.runs.id })
    .from(pgSchema.runs)
    .where(
      and(
        eq(pgSchema.runs.id, rows.failedApplyRun.id),
        // Compare the complete raw stored JSON, including private authority
        // metadata. Only the public projection is fed into proof digests.
        eq(pgSchema.runs.runJson, rows.failedApplyRunStored),
      ),
    );
  const stateVersionFence = db
    .select({ id: pgSchema.stateVersions.id })
    .from(pgSchema.stateVersions)
    .where(
      and(
        eq(pgSchema.stateVersions.id, rows.stateVersion.id),
        eq(pgSchema.stateVersions.snapshotJson, rows.stateVersion),
      ),
    );
  const outputFence = db
    .select({ id: pgSchema.outputs.id })
    .from(pgSchema.outputs)
    .where(
      and(
        eq(pgSchema.outputs.id, rows.output.id),
        eq(pgSchema.outputs.snapshotJson, rows.output),
      ),
    );
  return and(
    sql`(
      SELECT ${pgSchema.runs.id}
      FROM ${pgSchema.runs}
      WHERE ${pgRuntimeSafetyCandidateWhere(capsuleId)}
      ORDER BY
        ${pgRunRuntimeSafetyInFlightOrder()} DESC,
        ${pgRunRuntimeSafetyEffectAtMillisOrder()} DESC,
        ${pgRunRuntimeSafetyRiskOrder()} DESC,
        ${pgSchema.runs.id} DESC
      LIMIT 1
    ) = ${rows.failedApplyRun.id}`,
    exists(failedRunFence),
    exists(stateVersionFence),
    exists(outputFence),
  )!;
}

/** PostgreSQL counterpart of the ordered D1 authority snapshot statement. */
const PG_CAPSULE_EXECUTION_AUTHORITY_BATCH_SQL = `
with ordered_capsule_authority_requests as (
  select
    (request.ordinality - 1)::integer as request_index,
    request.value ->> 'workspaceId' as workspace_id,
    request.value ->> 'capsuleId' as capsule_id
  from jsonb_array_elements($1::jsonb) with ordinality
    as request(value, ordinality)
),
requested_capsule_ids as (
  select distinct capsule_id
  from ordered_capsule_authority_requests
),
latest_capsule_runtime_safety as (
  select
    request.capsule_id,
    candidate.run_json as safety_json
  from requested_capsule_ids as request
  left join lateral (
    select candidate.run_json
    from takosumi_runs as candidate
    where candidate.installation_id = request.capsule_id
      and (
        (
          candidate.kind = 'apply'
          and (
            candidate.status = 'succeeded'
            or (
              candidate.status = 'failed'
              and exists (
                select 1
                from jsonb_array_elements(
                  coalesce(candidate.run_json -> 'auditEvents', '[]'::jsonb)
                ) as audit_event
                where audit_event -> 'data' ->> 'lifecycleActionDispatched' = 'true'
                   or (
                     left(audit_event ->> 'type', length('lifecycle_action.')) = 'lifecycle_action.'
                     and audit_event -> 'data' ->> 'actionDispatched' = 'true'
                   )
                   or (
                     audit_event -> 'data' ->> 'providerDispatched' = 'true'
                     and not exists (
                       select 1
                       from jsonb_array_elements(
                         coalesce(candidate.run_json -> 'diagnostics', '[]'::jsonb)
                       ) as diagnostic
                       where diagnostic ->> 'severity' = 'error'
                         and diagnostic ->> 'code' in (${PG_PRE_PROVIDER_FAILURE_CODE_SQL})
                     )
                   )
              )
            )
            or (
              candidate.status = 'expired'
              and nullif(candidate.run_json ->> 'startedAt', '') is not null
            )
          )
        )
        or (
          candidate.kind = 'destroy_apply'
          and (
            candidate.status in ('queued', 'running', 'succeeded')
            or (
              candidate.status = 'failed'
              and exists (
                select 1
                from jsonb_array_elements(
                  coalesce(candidate.run_json -> 'auditEvents', '[]'::jsonb)
                ) as audit_event
                where audit_event -> 'data' ->> 'lifecycleActionDispatched' = 'true'
                   or (
                     left(audit_event ->> 'type', length('lifecycle_action.')) = 'lifecycle_action.'
                     and audit_event -> 'data' ->> 'actionDispatched' = 'true'
                   )
                   or (
                     audit_event -> 'data' ->> 'providerDispatched' = 'true'
                     and not exists (
                       select 1
                       from jsonb_array_elements(
                         coalesce(candidate.run_json -> 'diagnostics', '[]'::jsonb)
                       ) as diagnostic
                       where diagnostic ->> 'severity' = 'error'
                         and diagnostic ->> 'code' in (${PG_PRE_PROVIDER_FAILURE_CODE_SQL})
                     )
                   )
              )
            )
            or (
              candidate.status = 'expired'
              and nullif(candidate.run_json ->> 'startedAt', '') is not null
            )
          )
        )
        or (
          candidate.kind = 'restore'
          and candidate.status in (
            'queued', 'running', 'succeeded', 'failed', 'expired'
          )
        )
      )
    order by
      case
        when candidate.kind = 'destroy_apply'
          and candidate.status in ('queued', 'running') then 1
        when candidate.kind = 'restore'
          and candidate.status in ('queued', 'running') then 1
        else 0
      end desc,
      case
        when candidate.kind in ('apply', 'destroy_apply') then coalesce(
          nullif(candidate.run_json ->> 'finishedAt', '')::double precision,
          nullif(candidate.run_json ->> 'updatedAt', '')::double precision,
          candidate.heartbeat_at::double precision,
          nullif(candidate.run_json ->> 'startedAt', '')::double precision,
          case
            when candidate.created_at ~ '^[0-9]+$'
              then candidate.created_at::double precision
            else extract(epoch from candidate.created_at::timestamptz) * 1000
          end
        )
        when candidate.kind = 'restore' then coalesce(
          extract(
            epoch from nullif(
              candidate.run_json ->> 'finishedAt',
              ''
            )::timestamptz
          ) * 1000,
          candidate.heartbeat_at::double precision,
          extract(
            epoch from nullif(
              candidate.run_json ->> 'startedAt',
              ''
            )::timestamptz
          ) * 1000,
          case
            when candidate.created_at ~ '^[0-9]+$'
              then candidate.created_at::double precision
            else extract(epoch from candidate.created_at::timestamptz) * 1000
          end
        )
        else case
          when candidate.created_at ~ '^[0-9]+$'
            then candidate.created_at::double precision
          else extract(epoch from candidate.created_at::timestamptz) * 1000
        end
      end desc,
      case
        when candidate.kind = 'destroy_apply'
          and candidate.status = 'succeeded' then 3
        when candidate.kind = 'destroy_apply'
          and candidate.status in ('queued', 'running') then 2
        when candidate.status in ('failed', 'expired') then 1
        when candidate.kind = 'restore'
          and candidate.status in ('queued', 'running') then 1
        else 0
      end desc,
      candidate.id desc
    limit 1
  ) as candidate on true
)
select
  request.request_index,
  capsule.execution_authority_epoch as epoch,
  safety.safety_json
from ordered_capsule_authority_requests as request
left join takosumi_capsules as capsule
  on capsule.space_id = request.workspace_id
 and capsule.id = request.capsule_id
 and capsule.status <> 'destroyed'
left join latest_capsule_runtime_safety as safety
  on safety.capsule_id = request.capsule_id
order by request.request_index
`;

/** Mirrors applyRunMutationDispatched in the shared store model. */
function pgRunMutationDispatched(): SQL {
  const preProviderFailureCodes = sql.join(
    PRE_PROVIDER_RUNNER_FAILURE_DIAGNOSTIC_CODES.map((code) => sql`${code}`),
    sql`, `,
  );
  return sql`
    EXISTS (
      SELECT 1
      FROM jsonb_array_elements(
        COALESCE(${pgSchema.runs.runJson} -> 'auditEvents', '[]'::jsonb)
      ) AS audit_event
      WHERE audit_event -> 'data' ->> 'lifecycleActionDispatched' = 'true'
         OR (
           LEFT(audit_event ->> 'type', LENGTH('lifecycle_action.')) = 'lifecycle_action.'
           AND audit_event -> 'data' ->> 'actionDispatched' = 'true'
         )
    )
    OR (
      EXISTS (
        SELECT 1
        FROM jsonb_array_elements(
          COALESCE(${pgSchema.runs.runJson} -> 'auditEvents', '[]'::jsonb)
        ) AS audit_event
        WHERE audit_event -> 'data' ->> 'providerDispatched' = 'true'
      )
      AND NOT EXISTS (
        SELECT 1
        FROM jsonb_array_elements(
          COALESCE(${pgSchema.runs.runJson} -> 'diagnostics', '[]'::jsonb)
        ) AS diagnostic
        WHERE diagnostic ->> 'severity' = 'error'
          AND diagnostic ->> 'code' IN (${preProviderFailureCodes})
      )
    )
  `;
}

/** Mirrors applyRunBillingCapturePending in the shared store model. */
function pgRunBillingCapturePending(): SQL {
  return sql`
    (
      SELECT COALESCE(
        MAX(audit_event.ordinality) FILTER (
          WHERE audit_event.value ->> 'type' = 'billing.capture.pending'
        ),
        0
      )
      FROM jsonb_array_elements(
        COALESCE(${pgSchema.runs.runJson} -> 'auditEvents', '[]'::jsonb)
      ) WITH ORDINALITY AS audit_event(value, ordinality)
    ) > (
      SELECT COALESCE(
        MAX(audit_event.ordinality) FILTER (
          WHERE audit_event.value ->> 'type' = 'billing.capture.completed'
        ),
        0
      )
      FROM jsonb_array_elements(
        COALESCE(${pgSchema.runs.runJson} -> 'auditEvents', '[]'::jsonb)
      ) WITH ORDINALITY AS audit_event(value, ordinality)
    )
  `;
}

/** Mirrors applyRunRuntimeSecretRetirementPending in the shared store model. */
function pgRunRuntimeSecretRetirementPending(): SQL {
  return sql`
    (
      SELECT COALESCE(
        MAX(audit_event.ordinality) FILTER (
          WHERE audit_event.value ->> 'type' = 'runtime_secret.retirement.pending'
        ),
        0
      )
      FROM jsonb_array_elements(
        COALESCE(${pgSchema.runs.runJson} -> 'auditEvents', '[]'::jsonb)
      ) WITH ORDINALITY AS audit_event(value, ordinality)
    ) > (
      SELECT COALESCE(
        MAX(audit_event.ordinality) FILTER (
          WHERE audit_event.value ->> 'type' = 'runtime_secret.retirement.completed'
        ),
        0
      )
      FROM jsonb_array_elements(
        COALESCE(${pgSchema.runs.runJson} -> 'auditEvents', '[]'::jsonb)
      ) WITH ORDINALITY AS audit_event(value, ordinality)
    )
  `;
}

/** Mirrors applyRunRunnerUsagePending in the shared store model. */
function pgRunRunnerUsagePending(): SQL {
  return sql`
    ${pgSchema.runs.runJson} ->> 'status' = 'failed'
    AND ${pgSchema.runs.runJson} ->> 'operation' = 'destroy'
    AND (
      SELECT COALESCE(MAX(audit_event.ordinality) FILTER (
        WHERE audit_event.value ->> 'type' = 'runner_usage.pending'
      ), 0)
      FROM jsonb_array_elements(
        COALESCE(${pgSchema.runs.runJson} -> 'auditEvents', '[]'::jsonb)
      ) WITH ORDINALITY AS audit_event(value, ordinality)
    ) > (
      SELECT COALESCE(MAX(audit_event.ordinality) FILTER (
        WHERE audit_event.value ->> 'type' = 'runner_usage.completed'
      ), 0)
      FROM jsonb_array_elements(
        COALESCE(${pgSchema.runs.runJson} -> 'auditEvents', '[]'::jsonb)
      ) WITH ORDINALITY AS audit_event(value, ordinality)
    )
  `;
}

function pgCapsuleInstallConfigRebindBlocked(
  capsuleId: string,
  executionAuthorityEpoch: number,
): SQL {
  return and(
    eq(pgSchema.runs.capsuleId, capsuleId),
    or(
      and(
        inArray(pgSchema.runs.kind, [...RUN_KINDS_APPLY]),
        inArray(pgSchema.runs.status, ["queued", "running"]),
      ),
      and(
        inArray(pgSchema.runs.kind, [...RUN_KINDS_PLAN]),
        inArray(pgSchema.runs.status, ["queued", "running"]),
        sql`COALESCE(${pgSchema.runs.runJson} ->> 'appliedApplyRunId', '') = ''`,
        sql`COALESCE(
          NULLIF(${pgSchema.runs.runJson} ->> 'capsuleExecutionAuthorityEpoch', '')::integer,
          ${executionAuthorityEpoch}
        ) = ${executionAuthorityEpoch}`,
      ),
    ),
  )!;
}

/** An expired apply/destroy is uncertain only after it started. */
function pgRunStarted(): SQL {
  return sql`NULLIF(${pgSchema.runs.runJson} ->> 'startedAt', '') IS NOT NULL`;
}

/**
 * Builds the keyset WHERE predicate `(createdAt, id) > (cursor)` over the given
 * `(createdAtCol, idCol)` sort columns: a row qualifies when its createdAt is
 * strictly after the cursor, or equal-createdAt with a strictly-greater id. When
 * there is no cursor (first page) the existing filter is returned unchanged.
 */
function pgKeysetWhere(
  filter: SQL | undefined,
  createdAtCol: PgColumn | SQL,
  idCol: PgColumn | SQL,
  cursor: { readonly createdAt: string; readonly id: string } | undefined,
): SQL | undefined {
  if (cursor === undefined) return filter;
  const createdAt = sql`${createdAtCol}`;
  const id = sql`${idCol}`;
  const keyset = or(
    gt(createdAt, cursor.createdAt),
    and(eq(createdAt, cursor.createdAt), gt(id, cursor.id)),
  );
  return filter === undefined ? keyset : and(filter, keyset);
}

/** Scheduled sweep IDs use PostgreSQL's bytewise C collation to match SQLite BINARY. */
function pgSweepIdOrder(id: PgColumn): SQL {
  return sql`${id} collate "C"`;
}

function pgSweepKeysetWhere(
  filter: SQL | undefined,
  createdAtCol: PgColumn | SQL,
  idCol: PgColumn,
  cursor: { readonly createdAt: string; readonly id: string } | undefined,
  upper?: { readonly createdAt: string; readonly id: string },
): SQL | undefined {
  const createdAt = sql`${createdAtCol}`;
  const id = pgSweepIdOrder(idCol);
  const after = cursor === undefined ? undefined : or(
    gt(createdAt, cursor.createdAt),
    and(eq(createdAt, cursor.createdAt), gt(id, cursor.id)),
  );
  const beforeUpper = upper === undefined ? undefined : or(
    lt(createdAt, upper.createdAt),
    and(eq(createdAt, upper.createdAt), or(lt(id, upper.id), eq(id, upper.id))),
  );
  return and(filter, after, beforeUpper);
}

/**
 * Descending counterpart of {@link pgKeysetWhere} for a newest-first list
 * (`ORDER BY createdAt DESC, id DESC`, e.g. control backups): a row qualifies
 * when its keyset is strictly BEFORE the cursor position.
 */
function pgKeysetWhereDesc(
  filter: SQL | undefined,
  createdAtCol: PgColumn,
  idCol: PgColumn,
  cursor: { readonly createdAt: string; readonly id: string } | undefined,
): SQL | undefined {
  if (cursor === undefined) return filter;
  const keyset = or(
    lt(createdAtCol, cursor.createdAt),
    and(eq(createdAtCol, cursor.createdAt), lt(idCol, cursor.id)),
  );
  return filter === undefined ? keyset : and(filter, keyset);
}

/** Dashboard order is updated_at DESC with id ASC (the established UI order). */
function pgWorkspaceUpdatedDescKeysetWhere(
  filter: SQL | undefined,
  cursor: { readonly createdAt: string; readonly id: string } | undefined,
): SQL | undefined {
  if (cursor === undefined) return filter;
  const keyset = or(
    lt(pgSchema.workspaces.updatedAt, cursor.createdAt),
    and(
      eq(pgSchema.workspaces.updatedAt, cursor.createdAt),
      gt(pgSchema.workspaces.id, cursor.id),
    ),
  );
  return filter === undefined ? keyset : and(filter, keyset);
}

/** Read-only source qualification; missing/changed mutation hooks fail closed. */
async function assertWorkspaceFinancialPostgresTriggers(client:SqlClient):Promise<void>{
  const functions=[["takosumi_financial_source_head_guard", "6aa5d426d2d316b3235cf3ab8fe8bc6ad959cfd82e33e3cc751fa6d071af3cde"], ["takosumi_financial_source_immutable", "39afee079da5321da8da1f55d344ae494646912163d07d8a6f8b4964c66265d5"], ["takosumi_financial_source_materialize", "fa26a7aecd21d235ae000d37d56ecde96ebe726569e856d1685092d42109f36c"], ["takosumi_financial_source_mutation", "77bb9daa1060997c0f1498814b71dfda116f21aeadc31fa37ad9c55ab39c7697"], ["takosumi_financial_binding_immutable", "457df4e32ebf5a27d954bad650415c19e036c898f9f7a079ca819d76f7712b16"]] as const;
  const triggers=[["takosumi_workspace_financial_sources_guard", "takosumi_workspace_financial_sources", "takosumi_financial_source_head_guard", 27], ["takosumi_workspace_financial_events_immutable", "takosumi_workspace_financial_events", "takosumi_financial_source_immutable", 27], ["takosumi_workspace_financial_materializations_immutable", "takosumi_workspace_financial_materializations", "takosumi_financial_source_immutable", 27], ["takosumi_workspace_financial_receipts_immutable", "takosumi_workspace_financial_receipts", "takosumi_financial_source_immutable", 27], ["takosumi_workspace_financial_materializations_progress", "takosumi_workspace_financial_materializations", "takosumi_financial_source_materialize", 5], ["takosumi_workspaces_financial_source", "takosumi_workspaces", "takosumi_financial_source_mutation", 27], ["takosumi_workspaces_financial_source_insert", "takosumi_workspaces", "takosumi_financial_source_mutation", 5], ["takosumi_workspace_members_financial_source", "takosumi_workspace_members", "takosumi_financial_source_mutation", 27], ["takosumi_workspace_members_financial_source_insert", "takosumi_workspace_members", "takosumi_financial_source_mutation", 5], ["takosumi_workspace_billing_bindings_financial_source", "takosumi_workspace_billing_bindings", "takosumi_financial_binding_immutable", 27]] as const;
  const functionsResult=await client.query<{name:string;body:string;oid:string;namespace:string;configuration_default:boolean;security_invoker:boolean}>(`select p.proname as name,p.prosrc as body,p.oid::text as oid,p.pronamespace::text as namespace,
      p.proconfig is null as configuration_default,not p.prosecdef as security_invoker
    from pg_proc p join pg_language l on l.oid=p.prolang
    where p.pronamespace=current_schema()::regnamespace and p.proname like 'takosumi_financial_%'
      and p.pronargs=0 and p.prorettype='trigger'::regtype and p.prokind='f' and l.lanname='plpgsql'`);
  const triggerResult=await client.query<{name:string;table_name:string;function_name:string;function_oid:string;function_namespace:string;table_namespace:string;event_bits:number;enabled:string;columns:string;no_when:boolean;no_arguments:boolean}>(`select t.tgname as name,c.relname as table_name,p.proname as function_name,
      t.tgfoid::text as function_oid,p.pronamespace::text as function_namespace,c.relnamespace::text as table_namespace,
      t.tgtype::integer as event_bits,t.tgenabled as enabled,t.tgattr::text as columns,t.tgqual is null as no_when,t.tgnargs=0 as no_arguments
    from pg_trigger t join pg_class c on c.oid=t.tgrelid join pg_proc p on p.oid=t.tgfoid
    where c.relnamespace=current_schema()::regnamespace and not t.tgisinternal and (t.tgname like '%financial_source%' or t.tgname like '%financial%immutable%' or t.tgname like '%financial%progress%')`);
  const qualifiedFunctions=await Promise.all(functionsResult.rows.map(async row=>({...row,digest:await sha256Hex(new TextEncoder().encode(row.body))})));
  if(functions.some(([name,hash])=>!qualifiedFunctions.some(row=>row.name===name&&row.digest===hash&&row.configuration_default&&row.security_invoker))||
    triggers.some(([name,table,fn,bits])=>{
      const qualified=qualifiedFunctions.find(row=>row.name===fn&&row.digest===functions.find(([name])=>name===fn)?.[1]&&row.configuration_default&&row.security_invoker);
      return !qualified||!triggerResult.rows.some(row=>row.name===name&&row.table_name===table&&row.function_name===fn&&
        row.function_oid===qualified.oid&&row.function_namespace===qualified.namespace&&row.table_namespace===qualified.namespace&&
        row.event_bits===bits&&row.enabled==="O"&&row.columns===""&&row.no_when&&row.no_arguments);
    }))
    throw new Error("PostgreSQL Workspace financial source trigger qualification failed");
}

export class SqlOpenTofuControlStore implements OpenTofuControlStore, SourceOwnershipMigrationStore {
  /**
   * The Postgres store never creates or migrates its schema on access (the
   * migration runner does). Read-only operator tools require `predeployed`.
   */
  get schemaMode(): "predeployed" {
    return "predeployed";
  }

  async #withConnectionOwners(rows: readonly ProviderConnection[]): Promise<readonly ProviderConnection[]> {
    if (!rows.length) return rows;
    const owners = new Map<string, string>();
    const ids = [...new Set(rows.map((row) => row.id))];
    for (let offset = 0; offset < ids.length; offset += 100) {
      const chunk = ids.slice(offset, offset + 100);
      const found = await this.#db.select({ id: pgSchema.connections.id, ownerAccountId: pgSchema.connections.ownerAccountId })
        .from(pgSchema.connections).where(inArray(pgSchema.connections.id, chunk));
      for (const row of found) if (row.ownerAccountId) owners.set(row.id, row.ownerAccountId);
    }
    return rows.map((connection) => {
      const { ownerAccountId: _ignored, ...record } = connection;
      void _ignored;
      const ownerAccountId = owners.get(connection.id);
      return ownerAccountId ? { ...record, ownerAccountId } : connection;
    });

  }

  async #initializeCapsulePhysicalOwner(ownership: CapsuleInitialAuthorityInput["initialOwnership"], slug: string, client: SqlClient = this.#client): Promise<void> {
    if (!ownership) return;
    await client.query(`update takosumi_capsules set owner_account_id=coalesce(owner_account_id,$2),
      ownership_epoch=case when owner_account_id is null then $3 else ownership_epoch end,
      management_state=case when owner_account_id is null then $4 else management_state end,
      management_epoch=case when owner_account_id is null then $5 else management_epoch end,
      storage_root=coalesce(storage_root,$6), slug=coalesce(slug,$7)
      where id=$1`, [ownership.capsuleId,ownership.ownerAccountId,ownership.ownershipEpoch,
      ownership.managementState,ownership.managementEpoch,ownership.storageRoot,slug]);
  }

  async #initializeConnectionPhysicalOwner(
    connection: ProviderConnection, client: SqlClient = this.#client,
    ownerAccountId?: string,
  ): Promise<void> {
    if (connection.scope === "operator") return;
    const owner = ownerAccountId ?? connection.ownerAccountId ??
      (connection.workspaceId
        ? client === this.#client
          ? (await this.getWorkspace(connection.workspaceId))?.ownerUserId
          : (await client.query<{ owner_user_id: string | null }>(
            `select owner_user_id from takosumi_workspaces where id=$1`, [connection.workspaceId])).rows[0]?.owner_user_id
        : undefined);

    if (!owner) return;
    await client.query(`update takosumi_connections set owner_account_id=$2 where id=$1 and owner_account_id is null`,
      [connection.id, owner]);
  }

  #financialSourceStore():SqlWorkspaceFinancialSource {
    const client=this.#client;
    const make=(executor:SqlClient):FinancialSourceSqlPort=>({dialect:"postgres",
      query:async(statement,parameters=[])=>{
        await assertWorkspaceFinancialPostgresTriggers(executor);
        let n=0;const sql=statement.replace(/\?/gu,()=>`$${++n}`);
        return (await executor.query(sql,parameters)).rows;
      },
      enroll:async(workspaceId,action)=>executor.transaction(async tx=>{
        // Same EXCLUSIVE gate/order as canonical reconciliation: unlike SHARE
        // ROW EXCLUSIVE it blocks FOR UPDATE entrants before taking Members.
        // Otherwise a member writer can hold the Workspace row while its
        // Members write waits on enrollment's table lock, creating a cycle.
        await tx.query("lock table takosumi_workspaces, takosumi_workspace_members in exclusive mode");
        await tx.query("select id from takosumi_workspaces where id=$1 for update",[workspaceId]);
        return action(make(tx));
      }),
    });
    return new SqlWorkspaceFinancialSource(make(client));
  }
  prepareWorkspaceFinancialEnrollment(...args:Parameters<WorkspaceFinancialSourceStore["prepareWorkspaceFinancialEnrollment"]>){return this.#financialSourceStore().prepareWorkspaceFinancialEnrollment(...args);}
  enrollWorkspaceFinancialSource(...args:Parameters<WorkspaceFinancialSourceStore["enrollWorkspaceFinancialSource"]>){return this.#financialSourceStore().enrollWorkspaceFinancialSource(...args);}
  getWorkspaceFinancialSourceHead(...args:Parameters<WorkspaceFinancialSourceStore["getWorkspaceFinancialSourceHead"]>){return this.#financialSourceStore().getWorkspaceFinancialSourceHead(...args);}
  readWorkspaceFinancialEnrollmentOriginal(...args:Parameters<WorkspaceFinancialSourceStore["readWorkspaceFinancialEnrollmentOriginal"]>){return this.#financialSourceStore().readWorkspaceFinancialEnrollmentOriginal(...args);}
  captureWorkspaceFinancialSourceSnapshot(...args:Parameters<WorkspaceFinancialSourceStore["captureWorkspaceFinancialSourceSnapshot"]>){return this.#financialSourceStore().captureWorkspaceFinancialSourceSnapshot(...args);}
  listWorkspaceFinancialRawEvents(...args:Parameters<WorkspaceFinancialSourceStore["listWorkspaceFinancialRawEvents"]>){return this.#financialSourceStore().listWorkspaceFinancialRawEvents(...args);}
  getWorkspaceFinancialMaterialization(...args:Parameters<WorkspaceFinancialSourceStore["getWorkspaceFinancialMaterialization"]>){return this.#financialSourceStore().getWorkspaceFinancialMaterialization(...args);}
  materializeWorkspaceFinancialEvent(...args:Parameters<WorkspaceFinancialSourceStore["materializeWorkspaceFinancialEvent"]>){return this.#financialSourceStore().materializeWorkspaceFinancialEvent(...args);}
  recordWorkspaceFinancialReceipt(...args:Parameters<WorkspaceFinancialSourceStore["recordWorkspaceFinancialReceipt"]>){return this.#financialSourceStore().recordWorkspaceFinancialReceipt(...args);}
  listWorkspaceFinancialPendingEvents(...args:Parameters<WorkspaceFinancialSourceStore["listWorkspaceFinancialPendingEvents"]>){return this.#financialSourceStore().listWorkspaceFinancialPendingEvents(...args);}
  readonly persistence = "durable" as const;
  readonly #client: SqlClient;
  readonly #db: PgRemoteDatabase<typeof pgSchema>;
  #usagePayerColumnPresent = false;

  constructor(input: { readonly client: SqlClient }) {
    registerIdentityControlStorage(this, input.client);
    this.#client = input.client;
    this.#db = drizzle(
      async (query, params, method) => {
        const result = await this.#client.query(query, params);
        if (method !== "all") return { rows: [...result.rows] };
        const columns = selectedDriverColumns(query);
        return {
          rows: result.rows.map((row) =>
            columns.map((column) => (row as Record<string, unknown>)[column]),
          ),
        };
      },
      { schema: pgSchema },
    );
  }

  async putRunnerProfile(profile: RunnerProfile): Promise<RunnerProfile> {
    await this.#pgUpsert(pgSchema.runnerProfiles, {
      id: profile.id,
      profileJson: profile,
      createdAt: profile.createdAt,
    });
    return profile;
  }

  async getRunnerProfile(id: string): Promise<RunnerProfile | undefined> {
    return await this.#pgFirstJson<RunnerProfile>(
      pgSchema.runnerProfiles,
      pgSchema.runnerProfiles.profileJson,
      eq(pgSchema.runnerProfiles.id, id),
    );
  }

  async listRunnerProfiles(): Promise<readonly RunnerProfile[]> {
    return await this.#pgManyJson<RunnerProfile>(
      pgSchema.runnerProfiles,
      pgSchema.runnerProfiles.profileJson,
      { orderBy: [asc(pgSchema.runnerProfiles.id)] },
    );
  }

  // --- runs (single §27 table; rows discriminated by kind) -----------------

  async putPlanRun(run: PlanRun): Promise<PlanRun> {
    await this.#putRunDrizzle(
      run.driftCheck === true
        ? "drift_check"
        : run.operation === "destroy"
          ? "destroy_plan"
          : "plan",
      {
        id: run.id,
        workspaceId: run.workspaceId,
        capsuleId: run.capsuleId ?? null,
        createdAt: run.createdAt,
        json: run,
      },
    );
    return publicStoredRun(run);
  }

  async preparePlanRun(
    input: PreparePlanRunInput,
  ): Promise<PreparePlanRunResult> {
    input = structuredClone(input);
    assertPlanRunPreparation(input);
    if (input.expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        input.expectedWorkspaceManagementAuthority,
        input.run.workspaceId,
      );
    }
    return await this.#client.transaction(async (transaction) => {
      const db = this.#drizzleForClient(transaction);
      const run = input.run;
      // An existing exact row is an idempotent replay and deliberately does
      // not revalidate mutable current authority. A new row must lock and
      // validate the Workspace first, before any dependent Capsule lock or
      // Run/sidecar write, so a draining race cannot leave a stale Plan.
      const existingRun = await db
        .select({ id: pgSchema.runs.id })
        .from(pgSchema.runs)
        .where(eq(pgSchema.runs.id, run.id))
        .limit(1);
      let storedRun: StoredRunRecord = publicStoredRun(run);
      if (existingRun.length === 0) {
        const management = await pgWorkspaceManagementForTransaction(
          transaction,
          run.workspaceId,
        );
        if (input.expectedWorkspaceManagementAuthority === undefined) {
          throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
        }
        const expectedWorkspaceManagementAuthority =
          input.expectedWorkspaceManagementAuthority;
        assertWorkspaceManagementAdmission(
          management,
          run.workspaceId,
          expectedWorkspaceManagementAuthority,
        );
        storedRun = storePreparedPlan(
          input,
          expectedWorkspaceManagementAuthority,
        );
        if (run.capsuleId) {
          const rows = await transaction.query<PgCapsuleAdmissionOwnershipRow & {
            installConfigId: string | null;
            currentStateVersionId: string | null;
            executionAuthorityEpoch: number | string | null;
            capsuleJson: unknown;
          }>(
            `select
               install_config_id as "installConfigId",
               current_state_version_id as "currentStateVersionId",
               execution_authority_epoch as "executionAuthorityEpoch",
               owner_account_id as "ownerAccountId",
               ownership_epoch as "ownershipEpoch",
               management_state as "managementState",
               management_epoch as "managementEpoch",
               ${PG_CAPSULE_ADMISSION_JSON} as "capsuleJson"
             from takosumi_capsules
             where id = $1
             for update`,
            [run.capsuleId],
          );
          const row = rows.rows[0];
          let persistedCapsule: Capsule | undefined;
          try {
            persistedCapsule = row
              ? normalizeOptionalCapsuleRecord(parseJson(row.capsuleJson) as Capsule)
              : undefined;
          } catch {
            persistedCapsule = undefined;
          }
          const capsule = persistedCapsule
            ? {
                ...persistedCapsule,
                ...(row?.installConfigId
                  ? { installConfigId: row.installConfigId }
                  : {}),
                currentStateVersionId:
                  row?.currentStateVersionId ?? undefined,
              }
            : undefined;
          if (input.expectedCapsulePlanAuthority !== undefined) {
            assertCapsulePlanCreationFence(
              capsule,
              row?.executionAuthorityEpoch === null ||
                  row?.executionAuthorityEpoch === undefined
                ? undefined
                : Number(row.executionAuthorityEpoch),
              input.expectedCapsulePlanAuthority,
            );
          }
          if (input.sourceSyncPlan) {
            const reader = new SqlOpenTofuControlStore({ client: transaction });
            const latest = await reader.getLatestSourceSnapshotForLane(input.sourceSyncPlan.snapshot);
            assertSourceSyncPlanAdmission(capsule, run, input.sourceSyncPlan, latest?.id);
          }
          if (!appPlanAdmission(pgCapsuleForAppAdmission(capsule, row), run)) {
            throw new CapsulePlanCreationFenceConflictError(run.capsuleId);
          }
        }
      }
      const inserted = await db
        .insert(pgSchema.runs)
        .values({
          id: run.id,
          kind: run.driftCheck === true
            ? "drift_check"
            : run.operation === "destroy"
              ? "destroy_plan"
              : "plan",
          workspaceId: run.workspaceId,
          sourceId: null,
          capsuleId: run.capsuleId ?? null,
          status: run.status,
          leaseToken: null,
          heartbeatAt: run.heartbeatAt ?? null,
          createdAt: String(run.createdAt),
          runJson: storedRun,
        })
        .onConflictDoNothing({ target: pgSchema.runs.id })
        .returning({ json: pgSchema.runs.runJson });
      if (inserted.length === 0) {
        const currentRunRows = await db
          .select({ json: pgSchema.runs.runJson })
          .from(pgSchema.runs)
          .where(eq(pgSchema.runs.id, run.id))
          .limit(1);
        const currentInputRows = await db
          .select({ json: pgSchema.planRunInputs.inputsJson })
          .from(pgSchema.planRunInputs)
          .where(eq(pgSchema.planRunInputs.planRunId, run.id))
          .limit(1);
        const parsedCurrentRun = parseRow(currentRunRows[0]) as
          | StoredRunRecord
          | undefined;
        const currentRun = coerceRunRowStatus(
          parsedCurrentRun && isPlanRunRecord(parsedCurrentRun)
            ? parsedCurrentRun
            : undefined,
        );
        const currentInputs = parseRow(currentInputRows[0]) as
          | PlanRunInputs
          | undefined;
        if (
          planRunPreparationExactlyMatches(
            currentRun,
            currentInputs,
            input,
          ) && (!input.sourceSyncPlan ||
            sourceSyncPlanPreparationDigest(parsedCurrentRun, input.sourceSyncPlan.sourceSyncRunId) === run.executionInputsDigest)
        ) {
          return {
            status: "existing" as const,
            run: publicStoredRun(currentRun),
          };
        }
        throw new PlanRunPreparationConflictError(run.id);
      }
      if (planRunPreparationPersistsInputs(run)) {
        await db.insert(pgSchema.planRunInputs).values({
          planRunId: input.inputs.planRunId,
          inputsJson: input.inputs,
        });
      }
      return { status: "created" as const, run: publicStoredRun(run) };
    });
  }

  async getPlanRun(id: string): Promise<PlanRun | undefined> {
    const run = await this.#getRun<StoredRunRecord>(id, [
      ...RUN_KINDS_PLAN,
      "drift_check",
    ]);
    return coerceRunRowStatus(
      run && isPlanRunRecord(run) ? publicStoredRun(run) : undefined,
    );
  }

  async getSourceSyncPlanPreparation(planRunId: string): Promise<SourceSyncPlanPreparation | undefined> {
    return storedSourceSyncPlanPreparation(await this.#getRun<StoredRunRecord>(planRunId, RUN_KINDS_PLAN));
  }

  async getPlanRunsByIds(ids: readonly string[]): Promise<readonly PlanRun[]> {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return [];
    const rows: StoredRunRecord[] = [];
    for (
      let offset = 0;
      offset < uniqueIds.length;
      offset += PLAN_RUN_LOOKUP_BATCH_SIZE
    ) {
      rows.push(
        ...await this.#pgManyJson<StoredRunRecord>(
          pgSchema.runs,
          pgSchema.runs.runJson,
          {
            where: and(
              inArray(
                pgSchema.runs.id,
                uniqueIds.slice(offset, offset + PLAN_RUN_LOOKUP_BATCH_SIZE),
              ),
              inArray(pgSchema.runs.kind, [...RUN_KINDS_PLAN, "drift_check"]),
            ),
          },
        ),
      );
    }
    return rows
      .map(publicStoredRun)
      .filter(isPlanRunRecord)
      .map((run) => coerceRunRowStatus(run)!);
  }

  async getRunManagementAuthority(
    input: RunManagementAuthorityInput,
  ): Promise<WorkspaceManagementAuthority | undefined> {
    input = structuredClone(input);
    const kinds = input.kind === "plan"
      ? [...RUN_KINDS_PLAN, "drift_check"]
      : input.kind === "apply"
        ? [...RUN_KINDS_APPLY]
        : input.kind === "source_sync"
          ? [RUN_KIND_SOURCE_SYNC]
          : [RUN_KIND_RESTORE];
    const rows = await this.#db
      .select({
        id: pgSchema.runs.id,
        workspaceId: pgSchema.runs.workspaceId,
        kind: pgSchema.runs.kind,
        json: pgSchema.runs.runJson,
      })
      .from(pgSchema.runs)
      .where(
        and(
          eq(pgSchema.runs.id, input.id),
          eq(pgSchema.runs.workspaceId, input.workspaceId),
          inArray(pgSchema.runs.kind, kinds),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (row === undefined) return undefined;
    let value: unknown;
    try {
      value = parseJson(row.json);
    } catch {
      return undefined;
    }
    if (value === null || typeof value !== "object") return undefined;
    return runManagementAuthorityForIdentity(
      value as StoredRunRecord,
      input,
    );
  }

  async putApplyRun(run: ApplyRun): Promise<ApplyRun> {
    await this.#putRunDrizzle(
      run.operation === "destroy" ? "destroy_apply" : "apply",
      {
        id: run.id,
        workspaceId: run.workspaceId,
        capsuleId: run.capsuleId ?? null,
        createdAt: run.createdAt,
        json: run,
      },
    );
    return publicStoredRun(run);
  }

  async beginApplyRun(
    run: ApplyRun,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
    expectedCapsule?: CapsuleApplyRunAdmissionFence,
  ): Promise<BeginApplyRunResult> {
    ({ run, expectedWorkspaceManagementAuthority, expectedCapsule } =
      structuredClone({
        run,
        expectedWorkspaceManagementAuthority,
        expectedCapsule,
      }));
    if (expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        run.workspaceId,
      );
    }
    if (expectedCapsule !== undefined) {
      assertCapsuleApplyRunAdmissionFenceInput(expectedCapsule);
    }
    return await this.#client.transaction(async (transaction) => {
      const db = this.#drizzleForClient(transaction);
      const existingRows = await db
        .select({
          kind: pgSchema.runs.kind,
          workspaceId: pgSchema.runs.workspaceId,
          json: pgSchema.runs.runJson,
        })
        .from(pgSchema.runs)
        .where(eq(pgSchema.runs.id, run.id))
        .limit(1);
      const existing = parseRow(existingRows[0]) as
        | StoredRunRecord
        | undefined;
      if (existing) {
        return isApplyRunRecord(existing)
          ? {
              status: "existing" as const,
              run: coerceRunRowStatus(publicStoredRun(existing))!,
            }
          : { status: "conflict" as const };
      }

      // Workspace is the outer lock in this transaction. The active state is
      // always required for a new Apply row; an expected authority additionally
      // pins the exact management epoch captured by the caller.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        run.workspaceId,
      );
      // A concurrent creator may have inserted this id while the Workspace
      // lock was being acquired. Re-read it before checking mutable authority
      // or the Capsule fence so same-id adoption remains read-only.
      const lockedExistingRows = await db
        .select({
          kind: pgSchema.runs.kind,
          workspaceId: pgSchema.runs.workspaceId,
          json: pgSchema.runs.runJson,
        })
        .from(pgSchema.runs)
        .where(eq(pgSchema.runs.id, run.id))
        .limit(1);
      const lockedExisting = parseRow(lockedExistingRows[0]) as
        | StoredRunRecord
        | undefined;
      if (lockedExisting) {
        return isApplyRunRecord(lockedExisting)
          ? {
              status: "existing" as const,
              run: coerceRunRowStatus(publicStoredRun(lockedExisting))!,
            }
          : { status: "conflict" as const };
      }
      if (expectedWorkspaceManagementAuthority === undefined) {
        throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
      }
      assertWorkspaceManagementAdmission(
        management,
        run.workspaceId,
        expectedWorkspaceManagementAuthority,
      );

      if (run.capsuleId === undefined) {
        const expectedRunCapsuleId =
          typeof run.expected === "object" && run.expected !== null
            ? (run.expected as { readonly capsuleId?: unknown }).capsuleId
            : undefined;
        if (expectedRunCapsuleId !== undefined) {
          throw new CapsuleApplyRunAdmissionConflictError(undefined);
        }
        if (expectedCapsule !== undefined) {
          throw new CapsuleApplyRunAdmissionConflictError(undefined);
        }
      } else {
        if (expectedCapsule === undefined) {
          throw new CapsuleApplyRunAdmissionConflictError(run.capsuleId);
        }
        if (!capsuleApplyRunAdmissionFenceMatchesRun(run, expectedCapsule)) {
          throw new CapsuleApplyRunAdmissionConflictError(run.capsuleId);
        }
        const capsuleRows = await transaction.query<PgCapsuleAdmissionOwnershipRow & {
          readonly id: string;
          readonly workspaceId: string;
          readonly environment: string;
          readonly installConfigId: string;
          readonly currentStateVersionId: string | null;
          readonly status: string;
          readonly executionAuthorityEpoch: number | string | null;
          readonly capsuleJson: unknown;
        }>(
          `select
             id,
             space_id as "workspaceId",
             environment,
             install_config_id as "installConfigId",
             current_state_version_id as "currentStateVersionId",
             status,
             execution_authority_epoch as "executionAuthorityEpoch",
             owner_account_id as "ownerAccountId",
             ownership_epoch as "ownershipEpoch",
             management_state as "managementState",
             management_epoch as "managementEpoch",
             ${PG_CAPSULE_ADMISSION_JSON} as "capsuleJson"
           from takosumi_capsules
          where id = $1
          for update`,
          [run.capsuleId],
        );
        const capsuleRow = capsuleRows.rows[0];
        let persistedCapsule: Capsule | undefined;
        try {
          persistedCapsule = capsuleRow
            ? normalizeOptionalCapsuleRecord(
                parseJson(capsuleRow.capsuleJson) as Capsule,
              )
            : undefined;
        } catch {
          persistedCapsule = undefined;
        }
        const persistedEpoch = capsuleRow?.executionAuthorityEpoch === null ||
            capsuleRow?.executionAuthorityEpoch === undefined
          ? undefined
          : Number(capsuleRow.executionAuthorityEpoch);
        if (
          capsuleRow === undefined ||
          persistedCapsule === undefined ||
          capsuleRow.id !== run.capsuleId ||
          capsuleRow.workspaceId !== expectedCapsule.workspaceId ||
          capsuleRow.environment !== expectedCapsule.environment ||
          capsuleRow.installConfigId !== expectedCapsule.installConfigId ||
          capsuleRow.status !== expectedCapsule.status ||
          (capsuleRow.currentStateVersionId ?? null) !==
            expectedCapsule.currentStateVersionId ||
          persistedEpoch === undefined ||
          !capsuleApplyRunAdmissionFenceMatchesCurrent(
            persistedCapsule,
            persistedEpoch,
            expectedCapsule,
          )
        ) {
          throw new CapsuleApplyRunAdmissionConflictError(run.capsuleId);
        }
        const planRows = await transaction.query<{ readonly runJson: unknown }>(
          `select run_json as "runJson" from takosumi_runs
             where id = $1 and kind in ('plan', 'destroy_plan', 'drift_check')
             for update`,
          [run.planRunId],
        );
        const storedPlan = planRows.rows[0]
          ? parseJson(planRows.rows[0].runJson) as StoredRunRecord
          : undefined;
        const plan = storedPlan && isPlanRunRecord(storedPlan) ? storedPlan : undefined;
        if (!reservedAutoApplyMatches(run, plan, expectedCapsule) ||
            !appApplyAdmission(pgCapsuleForAppAdmission(persistedCapsule, capsuleRow), plan, run)) {
          throw new CapsuleApplyRunAdmissionConflictError(run.capsuleId);
        }
      }

      const inserted = await db
        .insert(pgSchema.runs)
        .values({
          id: run.id,
          kind: run.operation === "destroy" ? "destroy_apply" : "apply",
          workspaceId: run.workspaceId,
          sourceId: null,
          capsuleId: run.capsuleId ?? null,
          status: run.status,
          leaseToken: null,
          heartbeatAt: run.heartbeatAt ?? null,
          createdAt: String(run.createdAt),
          runJson: storeRunManagementAuthority(
            run,
            expectedWorkspaceManagementAuthority,
          ),
        })
        .onConflictDoNothing({ target: pgSchema.runs.id })
        .returning({ json: pgSchema.runs.runJson });
      if (inserted[0]) {
        return { status: "created" as const, run: publicStoredRun(run) };
      }
      const currentRows = await db
        .select({
          kind: pgSchema.runs.kind,
          workspaceId: pgSchema.runs.workspaceId,
          json: pgSchema.runs.runJson,
        })
        .from(pgSchema.runs)
        .where(eq(pgSchema.runs.id, run.id))
        .limit(1);
      const current = parseRow(currentRows[0]) as
        | StoredRunRecord
        | undefined;
      return current && isApplyRunRecord(current)
        ? {
            status: "existing" as const,
            run: coerceRunRowStatus(publicStoredRun(current))!,
          }
        : { status: "conflict" as const };
    });
  }

  async getApplyRun(id: string): Promise<ApplyRun | undefined> {
    const run = await this.#getRun<StoredRunRecord>(id, RUN_KINDS_APPLY);
    return coerceRunRowStatus(
      run && isApplyRunRecord(run) ? publicStoredRun(run) : undefined,
    );
  }

  /**
   * Status-conditional, lease-fenced compare-and-set transition (the queue
   * consumer's correctness-critical claim primitive). Mirrors the CAS shape of
   * the revoke-debt `#updateMutable`: a guarded drizzle UPDATE that only matches
   * the row when its `status` is still in `expectFrom` (and, when set, its
   * `leaseToken` still equals `expectLeaseToken`, and when set the persisted
   * `startedAt` equals `expectStartedAt`). On a win the row's status / run JSON
   * advance to `input.run`; `setLeaseToken` / `clearLeaseToken` /
   * `clearHeartbeat` / `heartbeatAt` write the lease and heartbeat columns. A
   * lost race (0 rows) re-reads the current row and returns it with `won: false`.
   */
  async transitionRun(input: TransitionRunInput): Promise<TransitionRunResult> {
    input = structuredClone(input);
    assertExactRunTransitionInput(input);
    assertDrainRunSettlementInput(input);
    if (input.expectedWorkspaceManagementAuthority !== undefined) {
      // Validate the caller's captured authority before any database work.
      // A valid but stale/mis-bound expectation is a normal CAS loss below;
      // malformed input is a programming error and throws TypeError.
      assertWorkspaceManagementAuthorityInput(
        input.expectedWorkspaceManagementAuthority,
        input.expectedWorkspaceManagementAuthority.workspaceId,
      );
    }
    const candidate = input.run as StoredRunRecord;
    const candidateKindMatches =
      input.kind === "plan"
        ? isPlanRunRecord(candidate)
        : input.kind === "apply"
          ? isApplyRunRecord(candidate)
          : input.kind === "source_sync"
            ? isSourceSyncRunRecord(candidate)
            : "type" in candidate && candidate.type === RUN_KIND_RESTORE;
    if (!candidateKindMatches || input.run.id !== input.id) {
      const currentRun =
        input.kind === "plan"
          ? await this.getPlanRun(input.id)
          : input.kind === "apply"
            ? await this.getApplyRun(input.id)
            : input.kind === "source_sync"
              ? await this.getSourceSyncRun(input.id)
              : await this.getBackupRun(input.id);
      return { won: false, ...(currentRun ? { run: currentRun } : {}) };
    }
    const kinds =
      input.kind === "plan"
        ? [...RUN_KINDS_PLAN, "drift_check"]
        : input.kind === "apply"
          ? [...RUN_KINDS_APPLY]
          : input.kind === "source_sync"
            ? [RUN_KIND_SOURCE_SYNC]
            : [RUN_KIND_RESTORE];
    const drainSettlement = input.expectDrainSettlement;
    const heartbeatAt = input.heartbeatAt ?? input.run.heartbeatAt;
    const persisted: PlanRun | ApplyRun | SourceSyncRun | Run =
      input.clearHeartbeat
        ? stripRunHeartbeat(input.run)
        : heartbeatAt === undefined
          ? input.run
          : ({ ...input.run, heartbeatAt } as
              PlanRun | ApplyRun | SourceSyncRun | Run);
    const leaseSet: { leaseToken?: string | null } = input.clearLeaseToken
      ? { leaseToken: null }
      : input.setLeaseToken !== undefined
        ? { leaseToken: input.setLeaseToken }
        : {};
    const requireStoredManagementAuthority =
      input.requireStoredManagementAuthority === true;
    const requireCurrentPlanBase = input.requireCurrentPlanBase === true;
    const update = async (
      db: PgRemoteDatabase<typeof pgSchema>,
      expectedWorkspaceId?: string,
      current?: StoredRunRecord,
    ): Promise<PlanRun | ApplyRun | SourceSyncRun | Run | undefined> => {
      let runForWrite: PlanRun | ApplyRun | SourceSyncRun | Run =
        publicStoredRun(persisted as StoredRunRecord);
      let currentRun = current;
      let storedAuthority: WorkspaceManagementAuthority | undefined;
      if (
        currentRun === undefined &&
        (input.kind === "source_sync" ||
          input.setLeaseToken !== undefined ||
          requireStoredManagementAuthority ||
          drainSettlement !== undefined)
      ) {
          const currentRows = await db
            .select({ json: pgSchema.runs.runJson })
            .from(pgSchema.runs)
            .where(
              and(
                eq(pgSchema.runs.id, input.id),
                inArray(pgSchema.runs.kind, kinds),
              ),
            )
            .limit(1);
          currentRun = parseRow(currentRows[0]) as
            | StoredRunRecord
            | undefined;
      }
      if (
        currentRun !== undefined &&
        !runStoredIdentityMatches(
          currentRun,
          input.run as StoredRunRecord,
        )
      ) {
        return undefined;
      }
      if (
        drainSettlement !== undefined &&
        (currentRun === undefined || !runDrainSettlementMatches(currentRun, input))
      ) {
        return undefined;
      }
      if (
        (input.setLeaseToken !== undefined || requireStoredManagementAuthority) &&
        (currentRun === undefined || !runRequiresStoredManagementAuthority(currentRun))
      ) {
        return undefined;
      }
      if (input.setLeaseToken !== undefined || requireStoredManagementAuthority) {
        storedAuthority = currentRun
          ? runManagementAuthority(currentRun)
          : undefined;
        if (storedAuthority === undefined) return undefined;
      }
      const expectedRunWorkspaceId = expectedWorkspaceId ?? input.run.workspaceId;
      const runIdentityFence = and(
        // The indexed Workspace owner and JSON identity must still describe
        // the candidate row. Mutable progress fields intentionally remain
        // unfenced so a same-lease heartbeat may race this write safely.
        eq(pgSchema.runs.workspaceId, expectedRunWorkspaceId),
        sql`${pgSchema.runs.runJson} ->> 'id' = ${input.id}`,
        sql`${pgSchema.runs.runJson} ->> 'workspaceId' = ${expectedRunWorkspaceId}`,
        input.kind === "source_sync"
          ? sql`${pgSchema.runs.runJson} ->> 'kind' = ${RUN_KIND_SOURCE_SYNC}`
          : input.kind === "restore"
            ? sql`${pgSchema.runs.runJson} ->> 'type' = ${RUN_KIND_RESTORE}`
            : sql`true`,
      );
      const runAuthorityFence = input.setLeaseToken === undefined &&
          !requireStoredManagementAuthority
        ? sql`true`
        : storedAuthority === undefined
          ? sql`false`
          : and(
              sql`${pgSchema.runs.runJson} -> 'workspaceManagementAuthority' ->> 'workspaceId' = ${storedAuthority.workspaceId}`,
              sql`${pgSchema.runs.runJson} -> 'workspaceManagementAuthority' ->> 'managementState' = ${storedAuthority.managementState}`,
              sql`${pgSchema.runs.runJson} -> 'workspaceManagementAuthority' ->> 'managementEpoch' = ${String(storedAuthority.managementEpoch)}`,
            );
      const settlementWorkspaceFence = drainSettlement === undefined
        ? sql`true`
        : exists(
            db
              .select({ one: sql`1` })
              .from(pgSchema.workspaces)
              .where(
                and(
                  eq(
                    pgSchema.workspaces.id,
                    drainSettlement.management.workspaceId,
                  ),
                  eq(pgSchema.workspaces.managementState, "draining"),
                  eq(
                    pgSchema.workspaces.managementEpoch,
                    drainSettlement.management.managementEpoch,
                  ),
                ),
              ),
          );
      const settlementOriginalAuthorityFence = drainSettlement === undefined
        ? sql`true`
        : sql`jsonb_typeof(${pgSchema.runs.runJson}) = 'object'
          AND jsonb_typeof(${pgSchema.runs.runJson} -> 'workspaceManagementAuthority') = 'object'
          AND jsonb_typeof(${pgSchema.runs.runJson} -> 'workspaceManagementAuthority' -> 'workspaceId') = 'string'
          AND btrim(${pgSchema.runs.runJson} -> 'workspaceManagementAuthority' ->> 'workspaceId') <> ''
          AND ${pgSchema.runs.runJson} -> 'workspaceManagementAuthority' ->> 'workspaceId' = ${pgSchema.runs.workspaceId}
          AND jsonb_typeof(${pgSchema.runs.runJson} -> 'workspaceManagementAuthority' -> 'managementState') = 'string'
          AND ${pgSchema.runs.runJson} -> 'workspaceManagementAuthority' ->> 'managementState' = 'active'
          AND jsonb_typeof(${pgSchema.runs.runJson} -> 'workspaceManagementAuthority' -> 'managementEpoch') = 'number'
          AND CASE
            WHEN ${pgSchema.runs.runJson} -> 'workspaceManagementAuthority' ->> 'managementEpoch' ~ '^(0|[1-9][0-9]*)$'
            THEN (${pgSchema.runs.runJson} -> 'workspaceManagementAuthority' ->> 'managementEpoch')::numeric > 0
              AND (${pgSchema.runs.runJson} -> 'workspaceManagementAuthority' ->> 'managementEpoch')::numeric <= 9007199254740991
              AND (${pgSchema.runs.runJson} -> 'workspaceManagementAuthority' ->> 'managementEpoch')::numeric < ${drainSettlement.management.managementEpoch}
            ELSE false
          END`;
      const settlementExpectedRun = drainSettlement?.expectedRun;
      const settlementExpectedPlanOrApply =
        settlementExpectedRun === undefined ||
        input.kind === "source_sync" ||
        input.kind === "restore"
          ? undefined
          : settlementExpectedRun as PlanRun | ApplyRun;
      const settlementExpectedTextRun =
        settlementExpectedRun === undefined ||
        (input.kind !== "source_sync" && input.kind !== "restore")
          ? undefined
          : settlementExpectedRun as SourceSyncRun | Run;
      const settlementExpectedTextCapsuleId =
        input.kind === "restore" && settlementExpectedTextRun !== undefined
          ? (settlementExpectedTextRun as Run).capsuleId
          : undefined;
      const settlementExpectedKind =
        settlementExpectedRun === undefined
          ? undefined
          : input.kind === "source_sync"
            ? RUN_KIND_SOURCE_SYNC
            : input.kind === "restore"
              ? RUN_KIND_RESTORE
              : input.kind === "plan"
                ? (settlementExpectedRun as PlanRun).driftCheck === true
                  ? "drift_check"
                  : (settlementExpectedRun as PlanRun).operation === "destroy"
                    ? "destroy_plan"
                    : "plan"
                : (settlementExpectedRun as ApplyRun).operation === "destroy"
                  ? "destroy_apply"
                  : "apply";
      const settlementExpectedSnapshot =
        settlementExpectedRun === undefined
          ? undefined
          : input.kind === "source_sync" || input.kind === "restore"
            ? and(
                eq(
                  pgSchema.runs.runJson,
                  runJsonPreservingManagementAuthority(
                    settlementExpectedTextRun!,
                  ),
                ),
                eq(
                  pgSchema.runs.workspaceId,
                  settlementExpectedTextRun!.workspaceId,
                ),
                eq(
                  pgSchema.runs.status,
                  settlementExpectedTextRun!.status,
                ),
                eq(pgSchema.runs.kind, settlementExpectedKind!),
                settlementExpectedTextRun!.sourceId === undefined
                  ? isNull(pgSchema.runs.sourceId)
                  : eq(
                      pgSchema.runs.sourceId,
                      settlementExpectedTextRun!.sourceId,
                    ),
                input.kind === "source_sync"
                  ? isNull(pgSchema.runs.capsuleId)
                  : settlementExpectedTextCapsuleId === undefined
                    ? isNull(pgSchema.runs.capsuleId)
                    : eq(
                        pgSchema.runs.capsuleId,
                        settlementExpectedTextCapsuleId,
                      ),
                eq(
                  pgSchema.runs.createdAt,
                  settlementExpectedTextRun!.createdAt,
                ),
                isNull(pgSchema.runs.leaseToken),
                isNull(pgSchema.runs.heartbeatAt),
              )
            : and(
                eq(
                  pgSchema.runs.runJson,
                  runJsonPreservingManagementAuthority(
                    settlementExpectedPlanOrApply!,
                  ),
                ),
                eq(
                  pgSchema.runs.workspaceId,
                  settlementExpectedPlanOrApply!.workspaceId,
                ),
                eq(
                  pgSchema.runs.status,
                  settlementExpectedPlanOrApply!.status,
                ),
                eq(pgSchema.runs.kind, settlementExpectedKind!),
                settlementExpectedPlanOrApply!.capsuleId === undefined
                  ? isNull(pgSchema.runs.capsuleId)
                  : eq(
                      pgSchema.runs.capsuleId,
                      settlementExpectedPlanOrApply!.capsuleId,
                    ),
                isNull(pgSchema.runs.leaseToken),
                settlementExpectedPlanOrApply!.heartbeatAt === undefined
                  ? isNull(pgSchema.runs.heartbeatAt)
                  : eq(
                      pgSchema.runs.heartbeatAt,
                      settlementExpectedPlanOrApply!.heartbeatAt,
                    ),
              );
      // PostgreSQL JSONB considers 1.0 equal to 1.  Keep the freeze
      // predicate's canonical integer representation fence in this CAS so a
      // raw timestamp cannot be normalized by the settlement writer and
      // silently clear a blocker.
      const settlementTimestampFence =
        drainSettlement === undefined ||
        input.kind === "source_sync" ||
        input.kind === "restore"
          ? sql`true`
          : sql`CASE
          WHEN jsonb_typeof(${pgSchema.runs.runJson} -> 'createdAt') = 'number' THEN
            ${pgSchema.runs.runJson} ->> 'createdAt' ~ '^(0|[1-9][0-9]*)$'
            AND (${pgSchema.runs.runJson} ->> 'createdAt')::numeric <= 9007199254740991
          ELSE false
        END
        AND ${pgSchema.runs.runJson} ->> 'createdAt' = ${pgSchema.runs.createdAt}
        AND CASE
          WHEN jsonb_typeof(${pgSchema.runs.runJson} -> 'updatedAt') = 'number' THEN
            ${pgSchema.runs.runJson} ->> 'updatedAt' ~ '^(0|[1-9][0-9]*)$'
            AND (${pgSchema.runs.runJson} ->> 'updatedAt')::numeric <= 9007199254740991
          ELSE false
        END
        AND (
          NOT (${pgSchema.runs.runJson} ? 'startedAt')
          OR CASE
            WHEN jsonb_typeof(${pgSchema.runs.runJson} -> 'startedAt') = 'number' THEN
              ${pgSchema.runs.runJson} ->> 'startedAt' ~ '^(0|[1-9][0-9]*)$'
              AND (${pgSchema.runs.runJson} ->> 'startedAt')::numeric <= 9007199254740991
            ELSE false
          END
        )
        AND (
          NOT (${pgSchema.runs.runJson} ? 'finishedAt')
          OR CASE
            WHEN jsonb_typeof(${pgSchema.runs.runJson} -> 'finishedAt') = 'number' THEN
              ${pgSchema.runs.runJson} ->> 'finishedAt' ~ '^(0|[1-9][0-9]*)$'
              AND (${pgSchema.runs.runJson} ->> 'finishedAt')::numeric <= 9007199254740991
            ELSE false
          END
        )
        AND CASE
          WHEN ${pgSchema.runs.heartbeatAt} IS NULL THEN
            NOT (${pgSchema.runs.runJson} ? 'heartbeatAt')
          ELSE
            ${pgSchema.runs.heartbeatAt} BETWEEN 0 AND 9007199254740991
            AND jsonb_typeof(${pgSchema.runs.runJson} -> 'heartbeatAt') = 'number'
            AND ${pgSchema.runs.runJson} ->> 'heartbeatAt' ~ '^(0|[1-9][0-9]*)$'
            AND ${pgSchema.runs.runJson} -> 'heartbeatAt' = to_jsonb(${pgSchema.runs.heartbeatAt})
        END`;
      const rows = await db
        .update(pgSchema.runs)
        .set({
          status: runForWrite.status,
          runJson: input.kind === "plan" || input.kind === "apply"
            ? runJsonPreservingAuditEvents(runForWrite as PlanRun | ApplyRun)
            : runJsonPreservingManagementAuthority(runForWrite as StoredRunRecord),
          ...(input.clearHeartbeat
            ? { heartbeatAt: null }
            : heartbeatAt === undefined
              ? {}
              : { heartbeatAt }),
          ...leaseSet,
        })
        .where(
          and(
            eq(pgSchema.runs.id, input.id),
            runIdentityFence,
            runAuthorityFence,
            settlementWorkspaceFence,
            settlementOriginalAuthorityFence,
            settlementExpectedSnapshot,
            settlementTimestampFence,
            expectedWorkspaceId === undefined
              ? sql`true`
              : eq(pgSchema.runs.workspaceId, expectedWorkspaceId),
            inArray(pgSchema.runs.kind, kinds),
            inArray(pgSchema.runs.status, [...input.expectFrom]),
            input.expectExactRun === undefined
              ? undefined
              : and(
                  eq(
                    pgSchema.runs.runJson,
                    runJsonPreservingManagementAuthority(input.expectExactRun),
                  ),
                  eq(pgSchema.runs.status, input.expectExactRun.status),
                  eq(
                    pgSchema.runs.kind,
                    input.kind === "plan" ? "plan"
                      : input.expectExactRun.operation === "destroy" ? "destroy_apply" : "apply",
                  ),
                  input.expectExactRun.capsuleId === undefined
                    ? isNull(pgSchema.runs.capsuleId)
                    : eq(pgSchema.runs.capsuleId, input.expectExactRun.capsuleId),
                  isNull(pgSchema.runs.leaseToken),
                  input.expectExactRun.heartbeatAt === undefined
                    ? isNull(pgSchema.runs.heartbeatAt)
                    : eq(pgSchema.runs.heartbeatAt, input.expectExactRun.heartbeatAt),
                ),
            input.expectLeaseToken === undefined
              ? sql`true`
              : eq(pgSchema.runs.leaseToken, input.expectLeaseToken),
            input.expectHeartbeatAt === undefined
              ? sql`true`
              : input.expectHeartbeatAt === null
                ? isNull(pgSchema.runs.heartbeatAt)
                : eq(pgSchema.runs.heartbeatAt, input.expectHeartbeatAt),
            input.expectStartedAt === undefined
              ? sql`true`
              : input.expectStartedAt === null
                ? sql`${pgSchema.runs.runJson} ->> 'startedAt' IS NULL`
                : sql`${pgSchema.runs.runJson} ->> 'startedAt' = ${String(input.expectStartedAt)}`,
          ),
        )
        .returning({ json: pgSchema.runs.runJson });
      return parseRow(rows[0]) as
        | PlanRun
        | ApplyRun
        | SourceSyncRun
        | Run
        | undefined;
    };
    let won: PlanRun | ApplyRun | SourceSyncRun | Run | undefined;
    if (
      input.setLeaseToken !== undefined ||
      input.expectedWorkspaceManagementAuthority !== undefined ||
      requireStoredManagementAuthority ||
      requireCurrentPlanBase ||
      drainSettlement !== undefined
    ) {
      // The replacement payload is not authority: read the Workspace id from
      // the authoritative existing Run row, then lock that Workspace before
      // attempting the dependent Run CAS.
      won = await this.#client.transaction(async (transaction) => {
        const runRows = await transaction.query<{
          readonly workspaceId: string | null;
        }>(
          `select space_id as "workspaceId"
             from takosumi_runs
            where id = $1
            limit 1`,
          [input.id],
        );
        const workspaceId = runRows.rows[0]?.workspaceId;
        const management = workspaceId
          ? await pgWorkspaceManagementForTransaction(transaction, workspaceId)
          : undefined;
        if (
          !management ||
          (drainSettlement === undefined
            ? management.managementState !== "active"
            : management.managementState !== "draining")
        ) {
          return undefined;
        }
        const expected = input.expectedWorkspaceManagementAuthority ??
          drainSettlement?.management;
        if (
          expected !== undefined &&
          (expected.workspaceId !== management.workspaceId ||
            expected.managementEpoch !== management.managementEpoch)
        ) {
          // State/epoch loss is deliberately represented as the ordinary CAS
          // miss; callers re-read the current Run below.
          return undefined;
        }
        let current: StoredRunRecord | undefined;
        if (
          input.setLeaseToken !== undefined ||
          requireStoredManagementAuthority ||
          requireCurrentPlanBase ||
          drainSettlement !== undefined
        ) {
          const currentRows = await transaction.query<{
            readonly runJson: unknown;
          }>(
            `select run_json as "runJson"
               from takosumi_runs
              where id = $1
              limit 1`,
            [input.id],
          );
          current = parseJson(currentRows.rows[0]?.runJson) as
            | StoredRunRecord
            | undefined;
          if (
            drainSettlement !== undefined &&
            (current === undefined || !runDrainSettlementMatches(current, input))
          ) {
            return undefined;
          }
          const authority = current ? runManagementAuthority(current) : undefined;
          if (
            (input.setLeaseToken !== undefined ||
              requireStoredManagementAuthority) &&
            (authority === undefined ||
              authority.workspaceId !== management.workspaceId ||
              authority.managementEpoch !== management.managementEpoch)
          ) {
            // The persisted original authority, not a caller's optional
            // expectation, fences every fresh lease or explicitly guarded
            // transition. Missing or malformed legacy metadata is an ordinary
            // CAS miss.
            return undefined;
          }
          if (requireCurrentPlanBase &&
            (input.kind !== "plan" || !current || !isPlanRunRecord(current) || !current.capsuleId)) {
            return undefined;
          }
          if ((input.setLeaseToken !== undefined || requireCurrentPlanBase) && current !== undefined &&
            (isPlanRunRecord(current) || isApplyRunRecord(current)) && current.capsuleId !== undefined &&
            (input.kind === "plan" || input.kind === "apply")) {
            const observedCapsuleId = current.capsuleId;
            const capsuleRows = await transaction.query<PgCapsuleAdmissionOwnershipRow & {
              readonly capsuleJson: unknown;
              readonly workspaceId: string;
              readonly status: string;
              readonly currentStateVersionId: string | null;
              readonly executionAuthorityEpoch: number;
            }>(
              `select ${PG_CAPSULE_ADMISSION_JSON} as "capsuleJson",
                      owner_account_id as "ownerAccountId",
                      ownership_epoch as "ownershipEpoch",
                      management_state as "managementState",
                      management_epoch as "managementEpoch",
                      space_id as "workspaceId",
                      status,
                      current_state_version_id as "currentStateVersionId",
                      execution_authority_epoch as "executionAuthorityEpoch"
                 from takosumi_capsules where id = $1 for update`,
              [observedCapsuleId],
            );
            // Lock the Run after the Capsule, matching transfer's lock order.
            // A concurrent direct Run write cannot replace its pinned epochs
            // between this read and the lease CAS.
            const lockedRunRows = await transaction.query<{
              readonly runJson: unknown;
              readonly status: string;
            }>(
              `select run_json as "runJson", status from takosumi_runs where id = $1 for update`,
              [input.id],
            );
            const lockedRun = lockedRunRows.rows[0]
              ? parseJson(lockedRunRows.rows[0].runJson) as StoredRunRecord
              : undefined;
            if (!lockedRun ||
              !(isPlanRunRecord(lockedRun) || isApplyRunRecord(lockedRun)) ||
              lockedRunRows.rows[0]?.status !== lockedRun.status ||
              lockedRun.capsuleId !== observedCapsuleId ||
              lockedRun.workspaceId !== management.workspaceId ||
              runManagementAuthority(lockedRun)?.managementEpoch !== management.managementEpoch) {
              return undefined;
            }
            current = lockedRun;
            let capsule: Capsule | undefined;
            try {
              capsule = capsuleRows.rows[0]
                ? normalizeOptionalCapsuleRecord(parseJson(capsuleRows.rows[0].capsuleJson) as Capsule)
                : undefined;
            } catch {
              capsule = undefined;
            }
            if (requireCurrentPlanBase) {
              const row = capsuleRows.rows[0];
              if (!isPlanRunRecord(current) || !isPlanRunRecord(candidate) || !capsule ||
                !planApprovalBaseMatches(current, capsule) || !planApprovalBaseMatches(candidate, capsule) ||
                row?.workspaceId !== capsule.workspaceId || row.status !== capsule.status ||
                row.currentStateVersionId !== (capsule.currentStateVersionId ?? null)) return undefined;
              if (input.setLeaseToken === undefined) {
                return await update(this.#drizzleForClient(transaction), management.workspaceId, current);
              }
            }
            let plan: PlanRun | undefined;
            if (isPlanRunRecord(current)) {
              plan = current;
              if (input.setLeaseToken !== undefined && current.status === "queued" && current.startedAt === undefined) {
                const stored = storedSourceSyncPlanPreparation(current);
                if (stored) {
                  const reader = new SqlOpenTofuControlStore({ client: transaction });
                  const latest = await reader.getLatestSourceSnapshotForLane(stored.admission.snapshot);
                  if (!sourceSyncPlanAdmissionMatches(capsule, stored.admission, latest?.id, current.id) ||
                      Number(capsuleRows.rows[0]?.executionAuthorityEpoch) !== stored.admission.target.executionAuthorityEpoch) {
                    return undefined;
                  }
                }
              }
            } else if (isApplyRunRecord(current)) {
              const planRows = await transaction.query<{ readonly runJson: unknown }>(
                `select run_json as "runJson" from takosumi_runs where id = $1 and kind in ('plan', 'destroy_plan', 'drift_check') for update`,
                [current.planRunId],
              );
              const stored = planRows.rows[0]
                ? parseJson(planRows.rows[0].runJson) as StoredRunRecord
                : undefined;
              plan = stored && isPlanRunRecord(stored) ? stored : undefined;
            }
            if (!appClaimAdmission(pgCapsuleForAppAdmission(capsule, capsuleRows.rows[0]), plan, current,
              current.status === "running" && input.expectFrom.includes("running") &&
                input.expectHeartbeatAt !== undefined)) {
              return undefined;
            }
          }
        }
        // The initial Run read did not lock the dependent row. Bind the CAS to
        // that same Workspace so a concurrent row replacement cannot make the
        // locked active Workspace authorize a Run now owned by another one.
        return await update(
          this.#drizzleForClient(transaction),
          management.workspaceId,
          current,
        );
      });
    } else {
      won = await update(this.#db);
    }
    if (won) return { won: true, run: publicStoredRun(won) };
    // Lost the CAS race (or the row vanished): re-read the now-current row so
    // callers observe the winning transition instead of clobbering it.
    const current =
      input.kind === "plan"
        ? await this.getPlanRun(input.id)
        : input.kind === "apply"
          ? await this.getApplyRun(input.id)
          : input.kind === "source_sync"
            ? await this.getSourceSyncRun(input.id)
            : await this.getBackupRun(input.id);
    return { won: false, ...(current ? { run: current } : {}) };
  }

  async appendRunningRunAuditEvent(
    input: AppendRunningRunAuditEventInput,
  ): Promise<boolean> {
    const kinds = input.kind === "plan"
      ? [...RUN_KINDS_PLAN, "drift_check"]
      : [...RUN_KINDS_APPLY];
    const eventJson = JSON.stringify(input.event);
    const rows = await this.#db.update(pgSchema.runs).set({
      runJson: sql`jsonb_set(
        ${pgSchema.runs.runJson}, '{auditEvents}',
        COALESCE(${pgSchema.runs.runJson} -> 'auditEvents', '[]'::jsonb) || ${eventJson}::jsonb
      )`,
    }).where(and(
      eq(pgSchema.runs.id, input.id),
      eq(pgSchema.runs.workspaceId, input.workspaceId),
      inArray(pgSchema.runs.kind, kinds),
      eq(pgSchema.runs.status, "running"),
      eq(pgSchema.runs.leaseToken, input.leaseToken),
      sql`${pgSchema.runs.runJson} ->> 'id' = ${input.id}`,
      sql`${pgSchema.runs.runJson} ->> 'workspaceId' = ${input.workspaceId}`,
      sql`NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(
          COALESCE(${pgSchema.runs.runJson} -> 'auditEvents', '[]'::jsonb)
        ) AS existing(value)
        WHERE existing.value ->> 'id' = ${input.event.id}
      )`,
    )).returning({ id: pgSchema.runs.id });
    return rows.length === 1;
  }

  async commitSourceSyncSuccess(
    input: CommitSourceSyncSuccessInput,
  ): Promise<CommitSourceSyncSuccessResult> {
    input = structuredClone(input);
    assertSourceSyncSuccessCommit(input);
    const snapshot = normalizeSourceSnapshotRecord(input.snapshot);
    const outcome = await this.#client.transaction(
      async (transaction: SqlTransaction) => {
        const db = this.#drizzleForClient(transaction);
        // Workspace is the outer lock for this settlement. A completed
        // SourceSync may converge while the Workspace is draining, but no
        // terminal/projection writes are allowed once it is frozen/released.
        const management = await pgWorkspaceManagementForTransaction(
          transaction,
          input.terminalRun.workspaceId,
        );

        // A cheap unlocked read preserves the stale-lease fast path. Recheck
        // after taking the Capsule census lock: transfer accepts with Capsule
        // then Run locks, so settlement must take them in that order too.
        const candidateRows = await transaction.query<{
          readonly kind: string;
          readonly workspaceId: string;
          readonly sourceId: string | null;
          readonly status: string;
          readonly leaseToken: string | null;
        }>(
          `select kind, space_id as "workspaceId", source_id as "sourceId",
                  status, lease_token as "leaseToken"
             from takosumi_runs where id = $1`,
          [input.terminalRun.id],
        );
        const candidateRun = candidateRows.rows[0];
        if (!candidateRun || candidateRun.kind !== RUN_KIND_SOURCE_SYNC ||
          candidateRun.workspaceId !== input.terminalRun.workspaceId ||
          candidateRun.sourceId !== input.terminalRun.sourceId ||
          candidateRun.status !== "running" || candidateRun.leaseToken !== input.leaseToken) {
          return { won: false as const };
        }

        // Take only this Source owner's Capsule lock before its Run lock,
        // matching transfer admission order while keeping other apps independent.
        const lockedCapsuleRows = await pgLockSourceSyncSettlementCapsules(
          transaction,
          input.terminalRun.workspaceId,
          input.terminalRun.sourceId,
        );
        const lockedCapsules = lockedCapsuleRows.map(({ capsule }) => capsule);

        // The locked reread preserves same-lease heartbeat semantics and
        // observes a takeover that won the row lock as an ordinary CAS loss.
        const currentRows = await transaction.query<{
          readonly id: string;
          readonly kind: string;
          readonly workspaceId: string;
          readonly sourceId: string | null;
          readonly status: string;
          readonly leaseToken: string | null;
          readonly runJson: unknown;
        }>(
          `select id,
                  kind,
                  space_id as "workspaceId",
                  source_id as "sourceId",
                  status,
                  lease_token as "leaseToken",
                  run_json as "runJson"
             from takosumi_runs
            where id = $1
            for update`,
          [input.terminalRun.id],
        );
        const currentRow = currentRows.rows[0];
        const current = parseJson(currentRow?.runJson) as
          | StoredRunRecord
          | undefined;
        if (
          currentRow === undefined ||
          currentRow.kind !== RUN_KIND_SOURCE_SYNC ||
          currentRow.workspaceId !== input.terminalRun.workspaceId ||
          currentRow.sourceId !== input.terminalRun.sourceId ||
          currentRow.status !== "running" ||
          currentRow.leaseToken !== input.leaseToken ||
          current === undefined ||
          !isSourceSyncRunRecord(current) ||
          !sourceSyncRunSuccessIdentityMatches(
            current,
            input.terminalRun,
          )
        ) {
          return { won: false as const };
        }
        if (
          current.status !== "running" ||
          !management ||
          (management.managementState !== "active" &&
            management.managementState !== "draining")
        ) {
          // The held Run still has this caller's immutable identity and lease;
          // a same-lease Workspace/management change is an observation
          // conflict, not an acknowledged lease loss.
          throw new SourceSyncSettlementConflictError();
        }




        // The Source cursor is part of this same settlement. Lock its exact
        // row (when present) before helper observation; Source creation also
        // takes the Workspace lock above, so an absent row is a stable read.
        await pgLockSourceSyncSettlementSource(
          transaction,
          input.terminalRun.sourceId,
        );

        const reader = new SqlOpenTofuControlStore({ client: transaction });
        const latestLane = await reader.#pgLatestSourceSnapshotLaneRow({
          sourceId: snapshot.sourceId,
          workspaceId: snapshot.workspaceId,
          url: snapshot.url,
          ref: snapshot.ref,
          path: snapshot.path,
        });
        const latestLaneSnapshot = latestLane?.snapshot;
        const candidate = latestLaneSnapshot?.resolvedCommit === snapshot.resolvedCommit
          ? latestLaneSnapshot : undefined;
        const mergedSnapshot = candidate
          ? mergeReusableSourceSnapshotObservations(candidate, snapshot)
          : undefined;
        // Distinct ready observations of the same commit belong to distinct
        // snapshots. The merge helper returns undefined in that case.
        const reusableRow = mergedSnapshot ? latestLane : undefined;
        const reusableSnapshot = reusableRow?.snapshot;
        const committedSnapshot: SourceSnapshot = mergedSnapshot ?? snapshot;
        const terminalRun = reusableSnapshot && reusableSnapshot.id !== input.terminalRun.snapshotId
          ? { ...input.terminalRun, requestedSnapshotId: input.terminalRun.snapshotId,
              snapshotId: reusableSnapshot.id, archiveDigest: reusableSnapshot.archiveDigest,
              archiveSizeBytes: reusableSnapshot.archiveSizeBytes,
              resolvedCommit: reusableSnapshot.resolvedCommit }
          : input.terminalRun;
        const observation = await observeSourceSyncSettlement(
          reader,
          committedSnapshot,
          terminalRun,
          lockedCapsules,
        );

        // Revalidate the exact owning Capsule, including physical columns,
        // before publishing its observation.
        if (
          !sourceSyncSettlementCensusMatches(
            lockedCapsules,
            observation.capsules,
          )
        ) {
          throw new SourceSyncSettlementConflictError();
        }
        const currentCapsules = await pgLockSourceSyncSettlementCapsules(
          transaction,
          input.terminalRun.workspaceId,
          input.terminalRun.sourceId,
        );
        if (
          !sourceSyncSettlementCensusMatches(
            observation.capsules,
            currentCapsules.map(({ capsule }) => capsule),
          )
        ) {
          throw new SourceSyncSettlementConflictError();
        }

        // The helper discovers the complete lineage read-set. Lock each
        // referenced row in deterministic table/id order, including rows that
        // currently belong to another Run family (a missing Apply read must
        // not be invalidated by an unlocked Restore row with the same id).
        await pgLockSourceSyncSettlementLineage(
          transaction,
          observation.reads,
        );

        const readsMatch = await pgSourceSyncSettlementReadsMatch(
          transaction,
          reader,
          observation.reads,
        );
        if (!readsMatch) throw new SourceSyncSettlementConflictError();

        const committedRun = publicStoredRun(terminalRun);
        const changedIds = new Set(observation.changes.map(({ capsule }) => capsule.id));
        const targets = terminalRun.intent === "manual_plan" ? [] :
          lockedCapsuleRows.flatMap(({ capsule, target }) =>
            target && changedIds.has(capsule.id) ? [target] : []);
        const terminalCommitted = await pgUpdateTerminalRunWithLease(
          db,
          RUN_KIND_SOURCE_SYNC,
          [RUN_KIND_SOURCE_SYNC],
          committedRun,
          input.leaseToken,
          targets,
        );
        if (!terminalCommitted) return { won: false as const };
        if (reusableRow) {
          const updated = await db.update(pgSchema.sourceSnapshots)
            .set({ snapshotJson: committedSnapshot })
            .where(and(
              eq(pgSchema.sourceSnapshots.id, reusableRow.snapshot.id),
              eq(pgSchema.sourceSnapshots.sourceId, reusableRow.snapshot.sourceId),
              // The public snapshot is normalized on read. Match the exact
              // persisted JSON, including legacy archive-reference aliases.
              eq(pgSchema.sourceSnapshots.snapshotJson, reusableRow.rawJson),
            )).returning({ id: pgSchema.sourceSnapshots.id });
          if (!updated.length) throw new SourceSyncSettlementConflictError();
        } else {
          await pgInsertOrAdoptSourceSnapshot(db, snapshot);
        }
        await pgMergeSourceSyncCursor(db, committedRun, committedSnapshot);

        // Stale Capsules and their matching Activity rows are part of the
        // same authority unit. Every update remains exact-record guarded even
        // though the Workspace/Capsule locks above already serialize normal
        // writers; a zero-row result is an observation conflict and aborts the
        // transaction rather than terminalizing a partial census.
        for (const { capsule, activity } of observation.changes) {
          const expectedCapsule = observation.capsules.find(
            (candidate) => candidate.id === capsule.id,
          );
          if (!expectedCapsule) {
            throw new SourceSyncSettlementConflictError();
          }
          const values = capsuleValues(capsule);
          const updated = await db
            .update(pgSchema.capsules)
            .set({
              status: values.status,
              capsuleJson: values.capsuleJson,
              updatedAt: values.updatedAt,
            })
            .where(
              and(
                eq(pgSchema.capsules.id, capsule.id),
                eq(pgSchema.capsules.workspaceId, capsule.workspaceId),
                eq(pgSchema.capsules.status, expectedCapsule.status),
                eq(pgSchema.capsules.capsuleJson, expectedCapsule),
              ),
            )
            .returning({ json: pgSchema.capsules.capsuleJson });
          if (!updated[0]) {
            throw new SourceSyncSettlementConflictError();
          }
          await pgInsertOrAdoptSourceSyncActivity(db, activity);
        }

        return {
          won: true as const,
          run: committedRun,
          snapshot: committedSnapshot,
          staleCapsules: observation.changes.map(({ capsule }) => capsule),
        };
      },
    );
    if (outcome.won) {
      return {
        won: true,
        run: outcome.run,
        snapshot: outcome.snapshot,
        staleCapsules: outcome.staleCapsules,
      };
    }
    const current = await this.getSourceSyncRun(input.terminalRun.id);
    return { won: false, ...(current ? { run: current } : {}) };
  }

  async beginSourceSyncRun(
    run: SourceSyncRun,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<BeginSourceSyncRunResult> {
    ({ run, expectedWorkspaceManagementAuthority } = structuredClone({
      run,
      expectedWorkspaceManagementAuthority,
    }));
    if (expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        run.workspaceId,
      );
    }
    return await this.#client.transaction(async (transaction) => {
      const db = this.#drizzleForClient(transaction);

      // Workspace is the outer lock for a new SourceSyncRun admission. An
      // existing exact immutable row is an idempotent read and may be adopted
      // while draining, so the admission check is deliberately after it.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        run.workspaceId,
      );
      const existingRows = await db
        .select({
          kind: pgSchema.runs.kind,
          workspaceId: pgSchema.runs.workspaceId,
          sourceId: pgSchema.runs.sourceId,
          json: pgSchema.runs.runJson,
        })
        .from(pgSchema.runs)
        .where(eq(pgSchema.runs.id, run.id))
        .limit(1);
      const existingRow = existingRows[0];
      const existing = parseRow(existingRow) as
        | StoredRunRecord
        | undefined;
      if (existingRow !== undefined) {
        return existingRow.kind === RUN_KIND_SOURCE_SYNC &&
            existingRow.workspaceId === run.workspaceId &&
            existingRow.sourceId === run.sourceId &&
            existing !== undefined &&
            isSourceSyncRunRecord(existing) &&
            sourceSyncRunImmutableIdentityMatches(existing, run)
          ? { status: "existing" as const, run: publicStoredRun(existing) }
          : { status: "conflict" as const };
      }

      if (expectedWorkspaceManagementAuthority === undefined) {
        // New SourceSync rows must carry the authority captured before any
        // asynchronous preparation. Existing exact rows above remain
        // read-only replays and never backfill this private field.
        throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
      }
      assertWorkspaceManagementAdmission(
        management,
        run.workspaceId,
        expectedWorkspaceManagementAuthority,
      );
      // Retirement/configuration takes the same Workspace-then-Source lock.
      // A new sync must not be admitted after the Source is disabled or gone.
      const sourceRows = await transaction.query<PgStoredSourceRow>(
        `select id, space_id as "workspaceId", status, source_json as "sourceJson",
                created_at as "createdAt", updated_at as "updatedAt"
           from takosumi_sources where id = $1 for update`,
        [run.sourceId],
      );
      const source = sourceRows.rows[0] ? sourceFromPgRow(sourceRows.rows[0]) : undefined;
      if (!source || source.workspaceId !== run.workspaceId || source.status !== "active" || source.retiringAt) {
        return { status: "conflict" as const };
      }
      // Member removal and transfer hold this same Source row lock. Check
      // current access after acquiring it so a revoked actor cannot enqueue
      // a new Run immediately after the cancellation transaction commits.
      if (source.ownerCapsuleId) {
        const authority = await transaction.query<{ id: string }>(
          `select $1::text as id where
            ($5::boolean and not exists(select 1 from takosumi_capsules where id=$1))
            or exists(select 1 from takosumi_capsules c where c.id=$1 and c.space_id=$2 and c.source_id=$3
              and (c.owner_account_id is null or (c.management_state='active' and
                (c.owner_account_id=$4 or exists(select 1 from takosumi_capsule_members m
                  where m.capsule_id=c.id and m.account_id=$4 and m.status='active')))))`,
          [source.ownerCapsuleId, run.workspaceId, run.sourceId, run.actorAccountId ?? null,
            isInstallPlanSourceReservation(source)],
        );
        if (authority.rows.length !== 1) return { status: "conflict" as const };
      }
      const stored = storeSourceSyncRun(
        run,
        expectedWorkspaceManagementAuthority,
      );
      const inserted = await db
        .insert(pgSchema.runs)
        .values({
          id: run.id,
          kind: RUN_KIND_SOURCE_SYNC,
          workspaceId: run.workspaceId,
          sourceId: run.sourceId,
          capsuleId: null,
          status: run.status,
          leaseToken: null,
          heartbeatAt: run.heartbeatAt ?? null,
          createdAt: String(run.createdAt),
          runJson: stored,
        })
        .onConflictDoNothing({ target: pgSchema.runs.id })
        .returning({ json: pgSchema.runs.runJson });
      if (inserted[0]) {
        return { status: "created" as const, run: publicStoredRun(stored) };
      }

      // A cross-Workspace id collision can bypass the target Workspace lock;
      // adopt only an exact SourceSyncRun identity after the failed insert.
      const currentRows = await db
        .select({
          kind: pgSchema.runs.kind,
          workspaceId: pgSchema.runs.workspaceId,
          sourceId: pgSchema.runs.sourceId,
          json: pgSchema.runs.runJson,
        })
        .from(pgSchema.runs)
        .where(eq(pgSchema.runs.id, run.id))
        .limit(1);
      const currentRow = currentRows[0];
      const current = parseRow(currentRow) as
        | StoredRunRecord
        | undefined;
      return currentRow && currentRow.kind === RUN_KIND_SOURCE_SYNC &&
          currentRow.workspaceId === run.workspaceId &&
          currentRow.sourceId === run.sourceId &&
          current && isSourceSyncRunRecord(current) &&
          sourceSyncRunImmutableIdentityMatches(current, run)
        ? { status: "existing" as const, run: publicStoredRun(current) }
        : { status: "conflict" as const };
    });
  }

  async putSourceSyncRun(run: SourceSyncRun): Promise<SourceSyncRun> {
    if (!isSourceSyncRunRecord(run as StoredRunRecord)) {
      throw new TypeError("SourceSyncRun stored identity cannot change");
    }
    // The caller's payload is always public. On conflict, preserve the
    // existing private authority key in the same PostgreSQL upsert statement.
    const publicRun = publicStoredRun(run);
    const runJson = sourceSyncRunJsonPreservingAuthority(publicRun);
    const written = await this.#db
      .insert(pgSchema.runs)
      .values({
        id: publicRun.id,
        kind: RUN_KIND_SOURCE_SYNC,
        workspaceId: publicRun.workspaceId,
        sourceId: publicRun.sourceId,
        capsuleId: null,
        status: publicRun.status,
        leaseToken: null,
        heartbeatAt: publicRun.heartbeatAt ?? null,
        createdAt: String(publicRun.createdAt),
        runJson: publicRun,
      })
      .onConflictDoUpdate({
        target: pgSchema.runs.id,
        set: {
          kind: RUN_KIND_SOURCE_SYNC,
          workspaceId: publicRun.workspaceId,
          sourceId: publicRun.sourceId,
          capsuleId: null,
          status: publicRun.status,
          leaseToken: null,
          heartbeatAt: publicRun.heartbeatAt ?? null,
          createdAt: String(publicRun.createdAt),
          runJson,
        },
        setWhere: and(
          eq(pgSchema.runs.kind, RUN_KIND_SOURCE_SYNC),
          eq(pgSchema.runs.workspaceId, publicRun.workspaceId),
          sql`${pgSchema.runs.runJson} ->> 'id' = ${publicRun.id}`,
          sql`${pgSchema.runs.runJson} ->> 'workspaceId' = ${publicRun.workspaceId}`,
          sql`${pgSchema.runs.runJson} ->> 'kind' = ${RUN_KIND_SOURCE_SYNC}`,
        ),
      })
      .returning({ id: pgSchema.runs.id });
    if (written.length === 0) {
      const existingRows = await this.#db
        .select({
          kind: pgSchema.runs.kind,
          workspaceId: pgSchema.runs.workspaceId,
          json: pgSchema.runs.runJson,
        })
        .from(pgSchema.runs)
        .where(eq(pgSchema.runs.id, publicRun.id))
        .limit(1);
      const existingRow = existingRows[0];
      const existing = parseRow(existingRow) as StoredRunRecord | undefined;
      if (
        existingRow !== undefined &&
        (existingRow.kind !== RUN_KIND_SOURCE_SYNC ||
          existingRow.workspaceId !== publicRun.workspaceId ||
          existing === undefined ||
          !sourceSyncRunStoredIdentityMatches(existing, publicRun as StoredRunRecord))
      ) {
        throw new TypeError("SourceSyncRun stored identity cannot change");
      }
    }
    return publicRun;
  }

  async getSourceSyncRun(id: string): Promise<SourceSyncRun | undefined> {
    const run = await this.#getRun<StoredRunRecord>(id, RUN_KIND_SOURCE_SYNC);
    return run && isSourceSyncRunRecord(run) ? publicStoredRun(run) : undefined;
  }

  async getSourceSyncAutoUpdateTargets(run: SourceSyncRun): Promise<readonly SourceSyncAutoUpdateTarget[]> {
    return readSourceSyncAutoUpdateTargets(
      await this.#getRun<StoredRunRecord>(run.id, RUN_KIND_SOURCE_SYNC),
      run,
    );
  }

  async putCompatibilityCheckRun(run: Run): Promise<Run> {
    if (run.type !== "compatibility_check") {
      throw new Error(
        "putCompatibilityCheckRun only accepts compatibility_check runs",
      );
    }
    await this.#putRunDrizzle(RUN_KIND_COMPATIBILITY_CHECK, {
      id: run.id,
      workspaceId: run.workspaceId,
      sourceId: run.sourceId ?? null,
      capsuleId: run.capsuleId ?? null,
      createdAt: run.createdAt,
      json: run,
    });
    return publicStoredRun(run);
  }

  async getCompatibilityCheckRun(id: string): Promise<Run | undefined> {
    const run = await this.#getRun<StoredRunRecord>(
      id,
      RUN_KIND_COMPATIBILITY_CHECK,
    );
    return run ? (publicStoredRun(run) as Run) : undefined;
  }

  async beginCompatibilityCheckRun(
    inputRun: Run,
    inputExpectedWorkspaceManagementAuthority: WorkspaceManagementAuthority,
  ): Promise<BeginCompatibilityCheckRunResult> {
    const {
      run,
      expectedWorkspaceManagementAuthority,
    } = structuredClone({
      run: inputRun,
      expectedWorkspaceManagementAuthority:
        inputExpectedWorkspaceManagementAuthority,
    });
    assertCompatibilityCheckRunAdmissionInput(
      run,
      expectedWorkspaceManagementAuthority,
    );
    return await this.#client.transaction(async (transaction) => {
      // Workspace is the outer lock for a new compatibility analysis. Existing
      // exact rows are read-only replays and therefore do not re-check the
      // mutable current Workspace state.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        run.workspaceId,
      );
      const readRow = async (): Promise<
        PgCompatibilityAdmissionRow | undefined
      > => {
        const rows = await transaction.query<PgCompatibilityAdmissionRow>(
          `select id,
                  kind,
                  space_id as "workspaceId",
                  source_id as "sourceId",
                  installation_id as "capsuleId",
                  status,
                  lease_token as "leaseToken",
                  created_at as "createdAt",
                  run_json as "runJson"
             from takosumi_runs
            where id = $1
            for update`,
          [run.id],
        );
        return rows.rows[0];
      };
      const existingRow = await readRow();
      if (existingRow !== undefined) {
        const current = pgCompatibilityRunFromAdmissionRow(existingRow);
        if (
          current === undefined ||
          !compatibilityCheckRunAdmissionMatches(
            current,
            run,
            expectedWorkspaceManagementAuthority,
          )
        ) {
          return { status: "conflict" as const };
        }
        return {
          status: "existing" as const,
          run: publicStoredRun(current) as Run,
        };
      }

      assertWorkspaceManagementAdmission(
        management,
        run.workspaceId,
        expectedWorkspaceManagementAuthority,
      );
      const stored = storeRunManagementAuthority(
        run,
        expectedWorkspaceManagementAuthority,
      );
      const inserted = await transaction.query<{ readonly id: string }>(
        `insert into takosumi_runs
          (id, kind, space_id, source_id, installation_id, status,
           lease_token, heartbeat_at, created_at, run_json)
         select $1, $2, workspace.id, $4, $5, $6,
                null, $7, $8, $9::jsonb
           from takosumi_workspaces as workspace
          where workspace.id = $3
            and workspace.management_state = 'active'
            and workspace.management_epoch = $10
         on conflict (id) do nothing
         returning id`,
        [
          run.id,
          RUN_KIND_COMPATIBILITY_CHECK,
          run.workspaceId,
          run.sourceId,
          run.capsuleId ?? null,
          run.status,
          run.heartbeatAt ?? null,
          String(run.createdAt),
          JSON.stringify(stored),
          expectedWorkspaceManagementAuthority.managementEpoch,
        ],
      );
      if (inserted.rows.length > 0) {
        return { status: "created" as const, run: publicStoredRun(run) };
      }

      // A raced id collision is never adopted blindly. Re-read the durable
      // row under the same transaction and apply the exact read-only matcher.
      const currentRow = await readRow();
      const current = currentRow
        ? pgCompatibilityRunFromAdmissionRow(currentRow)
        : undefined;
      return currentRow !== undefined && current !== undefined &&
          compatibilityCheckRunAdmissionMatches(
            current,
            run,
            expectedWorkspaceManagementAuthority,
          )
        ? { status: "existing" as const, run: publicStoredRun(current) as Run }
        : { status: "conflict" as const };
    });
  }

  async commitCompatibilityCheckRun(
    input: CommitCompatibilityCheckRunInput,
  ): Promise<CommitCompatibilityCheckRunResult> {
    // Settlement data is caller-owned. Clone and project the report before
    // the first asynchronous operation so a later caller mutation cannot
    // alter the CAS candidate or the returned replay value.
    input = structuredClone(input);
    input = {
      ...input,
      report: compatibilityCheckReportForStorage(input.report),
    };
    assertCommitCompatibilityCheckRunInput(input);

    try {
      return await this.#client.transaction(async (transaction) => {
        // Workspace is the outer lock for every settlement. The mutable
        // Workspace state is intentionally observational here: an admitted
        // analysis may finish while management is draining or frozen.
        await pgWorkspaceManagementForTransaction(
          transaction,
          input.expectedRunningRun.workspaceId,
        );

        const runRows = await transaction.query<PgCompatibilitySettlementRunRow>(
          `select id,
                  kind,
                  space_id as "workspaceId",
                  source_id as "sourceId",
                  installation_id as "capsuleId",
                  status,
                  lease_token as "leaseToken",
                  heartbeat_at as "heartbeatAt",
                  created_at as "createdAt",
                  run_json as "runJson"
             from takosumi_runs
            where id = $1
            for update`,
          [input.expectedRunningRun.id],
        );
        const runRow = runRows.rows[0];
        const current = runRow
          ? pgCompatibilityRunFromAdmissionRow(runRow)
          : undefined;
        if (runRow !== undefined && current === undefined) {
          return { status: "conflict" as const };
        }
        if (runRow === undefined || current === undefined) {
          return { status: "conflict" as const };
        }

        const reportRows = await transaction.query<PgCompatibilitySettlementReportRow>(
          `select id,
                  source_id as "sourceId",
                  installation_id as "capsuleId",
                  source_snapshot_id as "sourceSnapshotId",
                  module_path as "modulePath",
                  level,
                  findings_json as "findingsJson",
                  providers_json as "providersJson",
                  resources_json as "resourcesJson",
                  data_sources_json as "dataSourcesJson",
                  provisioners_json as "provisionersJson",
                  root_module_variables_json as "rootModuleVariablesJson",
                  root_module_variable_declarations_json as "rootModuleVariableDeclarationsJson",
                  root_module_outputs_json as "rootModuleOutputsJson",
                  created_at as "createdAt"
             from takosumi_capsule_compatibility_reports
            where id = $1
            for update`,
          [input.report.id],
        );
        const reportRow = reportRows.rows[0];
        const currentReport = reportRow === undefined
          ? undefined
          : pgCompatibilityReportFromSettlementRow(reportRow);
        if (reportRow !== undefined && currentReport === undefined) {
          return { status: "conflict" as const };
        }

        const disposition = compatibilityCheckRunCommitDisposition(
          current,
          currentReport,
          input,
        );
        if (disposition === "conflict") {
          return { status: "conflict" as const };
        }
        if (disposition === "replay") {
          // A replay is read-only. Returning the parsed durable projection
          // avoids blessing a caller payload when optional storage defaults
          // differ in representation.
          return {
            status: "replayed" as const,
            run: publicStoredRun(input.terminalRun),
            report: currentReport!,
          };
        }

        // Validate the transition against the locked durable authority. The
        // SQL expression below preserves that same private tuple atomically;
        // caller-injected metadata is never written.
        const storedTerminal = preserveStoredRunManagementAuthority(
          input.terminalRun,
          current,
        );
        const terminal = publicStoredRun(storedTerminal);
        const report = input.report;
        const providerGraph = storedCapsuleCompatibilityProviderGraph(report);
        const insertedReport = await transaction.query<{ readonly id: string }>(
          `insert into takosumi_capsule_compatibility_reports
            (id, source_id, installation_id, source_snapshot_id, module_path,
             level, findings_json, providers_json, resources_json,
             data_sources_json, provisioners_json, root_module_variables_json,
             root_module_variable_declarations_json, root_module_outputs_json,
             created_at)
           values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb,
                   $10::jsonb, $11::jsonb, $12::jsonb, $13::jsonb,
                   $14::jsonb, $15)
           on conflict (id) do nothing
           returning id`,
          [
            report.id,
            report.sourceId,
            report.capsuleId ?? null,
            report.sourceSnapshotId,
            report.modulePath ?? null,
            report.level,
            JSON.stringify(report.findings),
            JSON.stringify(providerGraph),
            JSON.stringify(report.resources),
            JSON.stringify(report.dataSources),
            JSON.stringify(report.provisioners),
            JSON.stringify(report.rootModuleVariables ?? []),
            report.rootModuleVariableDeclarations === undefined
              ? null
              : JSON.stringify(report.rootModuleVariableDeclarations),
            JSON.stringify(report.rootModuleOutputs ?? []),
            report.createdAt,
          ],
        );
        if (insertedReport.rows.length === 0) {
          // The report id was occupied after the observational read. Roll the
          // whole transaction back rather than turning the collision into a
          // terminal Run update.
          throw new CompatibilityCheckCommitConflictError();
        }

        const updated = await transaction.query<{ readonly id: string }>(
          `update takosumi_runs as run
              set status = $1,
                  lease_token = null,
                  heartbeat_at = $2,
                  run_json = $3::jsonb || case
                    when run.run_json ? 'workspaceManagementAuthority'
                      then jsonb_build_object(
                        'workspaceManagementAuthority',
                        run.run_json -> 'workspaceManagementAuthority'
                      )
                    else '{}'::jsonb
                  end
            where run.id = $4
              and run.kind = 'compatibility_check'
              and run.space_id = $5
              and run.source_id is not distinct from $6
              and run.installation_id is not distinct from $7
              and run.status = 'running'
              and run.lease_token is null
              and run.heartbeat_at is not distinct from $2
              and run.created_at = $8
              and run.run_json = $9::jsonb
           returning run.id`,
          [
            terminal.status,
            terminal.heartbeatAt ?? null,
            JSON.stringify(terminal),
            input.expectedRunningRun.id,
            input.expectedRunningRun.workspaceId,
            input.expectedRunningRun.sourceId ?? null,
            input.expectedRunningRun.capsuleId ?? null,
            String(input.expectedRunningRun.createdAt),
            JSON.stringify(current),
          ],
        );
        if (updated.rows.length === 0) {
          throw new CompatibilityCheckCommitConflictError();
        }
        return {
          status: "committed" as const,
          run: terminal,
          report,
        };
      });
    } catch (error) {
      if (error instanceof CompatibilityCheckCommitConflictError) {
        return { status: "conflict" };
      }
      throw error;
    }
  }

  async putBackupRun(run: Run): Promise<Run> {
    if (run.type !== "backup" && run.type !== "restore") {
      throw new Error("putBackupRun only accepts backup/restore runs");
    }
    await this.#putRunDrizzle(run.type, {
      id: run.id,
      workspaceId: run.workspaceId,
      capsuleId: run.capsuleId ?? null,
      createdAt: run.createdAt,
      json: run,
    });
    return publicStoredRun(run);
  }

  async beginBackupRun(
    inputRun: Run,
    inputExpectedWorkspaceManagementAuthority: WorkspaceManagementAuthority,
  ): Promise<BeginBackupRunResult> {
    const {
      run,
      expectedWorkspaceManagementAuthority,
    } = structuredClone({
      run: inputRun,
      expectedWorkspaceManagementAuthority:
        inputExpectedWorkspaceManagementAuthority,
    });
    if (run.type !== RUN_KIND_BACKUP || run.status !== "running") {
      throw new TypeError("Backup admission requires a new running Backup");
    }
    assertWorkspaceManagementAuthorityInput(
      expectedWorkspaceManagementAuthority,
      run.workspaceId,
    );
    return await this.#client.transaction(async (transaction) => {
      // The Workspace is the outer lock for manual-backup admission. A
      // stopped or epoch-mismatched Workspace rejects even an occupied Run id;
      // the idempotency conflict is checked only after this guard.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        run.workspaceId,
      );
      assertWorkspaceManagementAdmission(
        management,
        run.workspaceId,
        expectedWorkspaceManagementAuthority,
      );

      const db = this.#drizzleForClient(transaction);
      const existingRows = await db
        .select({ id: pgSchema.runs.id })
        .from(pgSchema.runs)
        .where(eq(pgSchema.runs.id, run.id))
        .limit(1);
      if (existingRows.length > 0) {
        return { status: "conflict" as const };
      }

      const inserted = await db
        .insert(pgSchema.runs)
        .values({
          id: run.id,
          kind: RUN_KIND_BACKUP,
          workspaceId: run.workspaceId,
          sourceId: run.sourceId ?? null,
          capsuleId: run.capsuleId ?? null,
          status: run.status,
          leaseToken: null,
          heartbeatAt: run.heartbeatAt ?? null,
          createdAt: String(run.createdAt),
          runJson: storeRunManagementAuthority(
            run,
            expectedWorkspaceManagementAuthority,
          ),
        })
        .onConflictDoNothing({ target: pgSchema.runs.id })
        .returning({ json: pgSchema.runs.runJson });
      return inserted.length > 0
        ? { status: "created" as const, run: publicStoredRun(run) }
        : { status: "conflict" as const };
    });
  }

  async commitBackupRun(
    input: CommitBackupRunInput,
  ): Promise<CommitBackupRunResult> {
    // The settlement payload is caller-owned. Clone and validate it before
    // entering the asynchronous transaction so no caller mutation can alter
    // the CAS candidate or the returned replay projection.
    input = structuredClone(input);
    assertCommitBackupRunInput(input);

    try {
      return await this.#client.transaction(async (transaction) => {
        // Workspace is the outer lock for every manual-backup settlement. A
        // terminal commit may finish while the Workspace is draining, so this
        // lock is observational only and deliberately does not assert active
        // state or an epoch.
        await pgWorkspaceManagementForTransaction(
          transaction,
          input.expectedRunningRun.workspaceId,
        );

        // Lock and read the exact Run row after the Workspace lock. The raw
        // JSON is retained for the terminal compare-and-set below; no caller
        // metadata is trusted to supply the durable authority tuple.
        const runRows = await transaction.query<PgBackupSettlementRunRow>(
          `select id,
                  kind,
                  space_id as "workspaceId",
                  source_id as "sourceId",
                  installation_id as "capsuleId",
                  status,
                  lease_token as "leaseToken",
                  created_at as "createdAt",
                  run_json as "runJson"
             from takosumi_runs
            where id = $1
            for update`,
          [input.expectedRunningRun.id],
        );
        const runRow = runRows.rows[0];
        const current = runRow
          ? pgBackupRunFromSettlementRow(runRow)
          : undefined;
        // A present but malformed or physically divergent row is a conflict,
        // never an invitation to repair it with the candidate payload.
        if (runRow !== undefined && current === undefined) {
          return { status: "conflict" as const };
        }
        if (current === undefined || runRow === undefined) {
          return { status: "conflict" as const };
        }

        // Success settles against its candidate Backup id. Failure has no
        // candidate id, so inspect every pointer whose physical or sealed JSON
        // owner names this Run; an existing pointer makes the failure a
        // conflict rather than silently coexisting with a published record.
        const recordRows = input.record
          ? await transaction.query<PgBackupSettlementRecordRow>(
              `select id,
                      space_id as "workspaceId",
                      installation_id as "capsuleId",
                      environment,
                      created_by_run_id as "createdByRunId",
                      backup_json as "backupJson",
                      created_at as "createdAt"
                 from takosumi_backups
                where id = $1
                for update`,
              [input.record.id],
            )
          : await transaction.query<PgBackupSettlementRecordRow>(
              `select id,
                      space_id as "workspaceId",
                      installation_id as "capsuleId",
                      environment,
                      created_by_run_id as "createdByRunId",
                      backup_json as "backupJson",
                      created_at as "createdAt"
                 from takosumi_backups
                where created_by_run_id = $1
                   or backup_json ->> 'createdByRunId' = $1
                order by id
                limit 1
                for update`,
              [input.expectedRunningRun.id],
            );
        let currentRecord: BackupRecord | undefined;
        const recordRow = recordRows.rows[0];
        if (recordRow !== undefined) {
          currentRecord = pgBackupRecordFromSettlementRow(recordRow);
          if (currentRecord === undefined) {
            return { status: "conflict" as const };
          }
        }

        const disposition = backupRunCommitDisposition(
          current,
          currentRecord,
          input,
        );
        if (disposition === "conflict") {
          return { status: "conflict" as const };
        }
        if (disposition === "replay") {
          return {
            status: "replayed" as const,
            run: publicStoredRun(input.terminalRun),
            ...(input.record ? { record: input.record } : {}),
          };
        }

        // This helper verifies that the transition cannot change the durable
        // owner/kind. The SQL expression below preserves the authority from
        // the locked row itself, ignoring any caller-injected private key.
        preserveStoredRunManagementAuthority(input.terminalRun, current);

        if (input.record !== undefined) {
          const record = input.record;
          const inserted = await transaction.query<{ readonly id: string }>(
            `insert into takosumi_backups
              (id, space_id, installation_id, environment,
               created_by_run_id, backup_json, created_at)
             values ($1, $2, $3, $4, $5, $6::jsonb, $7)
             on conflict (id) do nothing
             returning id`,
            [
              record.id,
              record.workspaceId,
              record.capsuleId ?? null,
              record.environment ?? null,
              record.createdByRunId ?? null,
              JSON.stringify(record),
              record.createdAt,
            ],
          );
          if (inserted.rows.length === 0) {
            // A concurrent/colliding pointer must roll back the entire
            // settlement transaction; do not turn it into a replay.
            throw new BackupCommitConflictError();
          }
        }

        const terminal = publicStoredRun(input.terminalRun);
        const updated = await transaction.query<{ readonly id: string }>(
          `update takosumi_runs as run
              set space_id = $1,
                  source_id = $2,
                  installation_id = $3,
                  status = $4,
                  lease_token = null,
                  heartbeat_at = $5,
                  created_at = $6,
                  run_json = $7::jsonb || case
                    when run.run_json ? 'workspaceManagementAuthority'
                      then jsonb_build_object(
                        'workspaceManagementAuthority',
                        run.run_json -> 'workspaceManagementAuthority'
                      )
                    else '{}'::jsonb
                  end
            where run.id = $8
              and run.kind = 'backup'
              and run.space_id = $1
              and run.source_id is not distinct from $2
              and run.installation_id is not distinct from $3
              and run.status = 'running'
              and run.lease_token is null
              and run.created_at = $6
              and run.run_json = $9::jsonb
           returning run.id`,
          [
            terminal.workspaceId,
            terminal.sourceId ?? null,
            terminal.capsuleId ?? null,
            terminal.status,
            terminal.heartbeatAt ?? null,
            terminal.createdAt,
            JSON.stringify(terminal),
            input.expectedRunningRun.id,
            JSON.stringify(current),
          ],
        );
        if (updated.rows.length === 0) {
          throw new BackupCommitConflictError();
        }
        return {
          status: "committed" as const,
          run: terminal,
          ...(input.record ? { record: input.record } : {}),
        };
      });
    } catch (error) {
      if (error instanceof BackupCommitConflictError) {
        return { status: "conflict" };
      }
      throw error;
    }
  }

  async beginRestoreRun(
    inputRun: Run,
    inputExpectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<BeginRestoreRunResult> {
    const {
      run,
      expectedWorkspaceManagementAuthority,
    } = structuredClone({
      run: inputRun,
      expectedWorkspaceManagementAuthority:
        inputExpectedWorkspaceManagementAuthority,
    });
    if (
      run.type !== RUN_KIND_RESTORE ||
      (run.status !== "waiting_approval" && run.status !== "queued")
    ) {
      throw new TypeError("Restore admission requires a new waiting or queued Restore");
    }
    if (expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        run.workspaceId,
      );
    }
    return await this.#client.transaction(async (transaction) => {
      const db = this.#drizzleForClient(transaction);
      const existingRows = await db
        .select({
          kind: pgSchema.runs.kind,
          workspaceId: pgSchema.runs.workspaceId,
          json: pgSchema.runs.runJson,
        })
        .from(pgSchema.runs)
        .where(eq(pgSchema.runs.id, run.id))
        .limit(1);
      const existing = parseRow(existingRows[0]) as
        | StoredRunRecord
        | undefined;
      if (existingRows.length > 0) {
        return existing &&
            existingRows[0]?.kind === RUN_KIND_RESTORE &&
            existingRows[0]?.workspaceId === run.workspaceId &&
            restoreRunCreationIdentityMatches(existing as Run, run)
          ? {
              status: "existing" as const,
              run: publicStoredRun(existing) as Run,
            }
          : { status: "conflict" as const };
      }
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        run.workspaceId,
      );
      if (expectedWorkspaceManagementAuthority === undefined) {
        throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
      }
      assertWorkspaceManagementAdmission(
        management,
        run.workspaceId,
        expectedWorkspaceManagementAuthority,
      );
      const stored = storeRunManagementAuthority(
        run,
        expectedWorkspaceManagementAuthority,
      );
      const inserted = await db
        .insert(pgSchema.runs)
        .values({
          id: run.id,
          kind: RUN_KIND_RESTORE,
          workspaceId: run.workspaceId,
          sourceId: run.sourceId ?? null,
          capsuleId: run.capsuleId ?? null,
          status: run.status,
          leaseToken: null,
          heartbeatAt: run.heartbeatAt ?? null,
          createdAt: String(run.createdAt),
          runJson: stored,
        })
        .onConflictDoNothing({ target: pgSchema.runs.id })
        .returning({ json: pgSchema.runs.runJson });
      if (inserted.length > 0) {
        return { status: "created" as const, run: publicStoredRun(run) as Run };
      }
      const currentRows = await db
        .select({
          kind: pgSchema.runs.kind,
          workspaceId: pgSchema.runs.workspaceId,
          json: pgSchema.runs.runJson,
        })
        .from(pgSchema.runs)
        .where(eq(pgSchema.runs.id, run.id))
        .limit(1);
      const current = parseRow(currentRows[0]) as
        | StoredRunRecord
        | undefined;
      return current &&
          currentRows[0]?.kind === RUN_KIND_RESTORE &&
          currentRows[0]?.workspaceId === run.workspaceId &&
          restoreRunCreationIdentityMatches(current as Run, run)
        ? {
            status: "existing" as const,
            run: publicStoredRun(current) as Run,
          }
        : { status: "conflict" as const };
    });
  }

  async getBackupRun(id: string): Promise<Run | undefined> {
    const run = await this.#getRun<StoredRunRecord>(id, [
      RUN_KIND_BACKUP,
      RUN_KIND_RESTORE,
    ]);
    return run ? (publicStoredRun(run) as Run) : undefined;
  }

  async getStateRecoveryRun(id: string): Promise<Run | undefined> {
    const run = await this.#getRun<StoredRunRecord>(id, ["state_recovery"]);
    return run ? (publicStoredRun(run) as Run) : undefined;
  }

  async listRunsByWorkspace(
    workspaceId: string,
    options: { readonly limit?: number } = {},
  ): Promise<readonly StoredRunRecord[]> {
    const limit = clampRunListLimit(options.limit);
    const rows = await this.#pgManyJson<StoredRunRecord>(
      pgSchema.runs,
      pgSchema.runs.runJson,
      {
        where: eq(pgSchema.runs.workspaceId, workspaceId),
        orderBy: [desc(pgRunCreatedAtMillisOrder()), desc(pgSchema.runs.id)],
        limit,
      },
    );
    return rows.map(publicStoredRun);
  }

  async listRunsByWorkspacePage(
    workspaceId: string,
    options: { readonly limit?: number; readonly after?: RunListPosition } = {},
    viewer?: AppListViewer,
  ): Promise<StoredRunListPage> {
    const limit = clampRunListLimit(options.limit);
    const createdAtMillis = pgRunCreatedAtMillisOrder();
    const idOrder = sql`${pgSchema.runs.id} COLLATE "C"`;
    const after = options.after;
    const rows = await this.#withAppListViewer(viewer, (visibleTo) => this.#pgManyJson<StoredRunRecord>(
      pgSchema.runs,
      pgSchema.runs.runJson,
      {
        where: and(
          eq(pgSchema.runs.workspaceId, workspaceId),
          visibleTo ? sql`not ${pgRunHidden({
            capsuleId: sql`${pgSchema.runs.capsuleId}`,
            sourceId: sql`${pgSchema.runs.sourceId}`,
            json: sql`${pgSchema.runs.runJson}`,
          }, visibleTo)}` : undefined,
          after
            ? or(
                lt(createdAtMillis, after.createdAtMillis),
                and(
                  eq(createdAtMillis, after.createdAtMillis),
                  lt(idOrder, after.id),
                ),
              )
            : undefined,
        ),
        orderBy: [desc(createdAtMillis), desc(idOrder)],
        limit: limit + 1,
      },
    ));
    return {
      rows: rows.slice(0, limit).map(publicStoredRun),
      hasMore: rows.length > limit,
    };
  }

  async listRunsByCapsulePage(
    capsuleId: string,
    options: CapsuleRunListOptions,
  ): Promise<StoredRunListPage> {
    const limit = clampRunListLimit(options.limit);
    if (options.kinds !== undefined && options.kinds.length === 0) {
      return { rows: [], hasMore: false };
    }
    const createdAtMillis = pgRunCreatedAtMillisOrder();
    const idOrder = sql`${pgSchema.runs.id} COLLATE "C"`;
    const after = options.after;
    // Served by takosumi_runs_installation_idx; the newest-first sort only
    // spans this one Capsule's rows.
    const rows = await this.#pgManyJson<StoredRunRecord>(
      pgSchema.runs,
      pgSchema.runs.runJson,
      {
        where: and(
          eq(pgSchema.runs.capsuleId, capsuleId),
          eq(pgSchema.runs.workspaceId, options.workspaceId),
          options.planRunId !== undefined
            ? inArray(pgSchema.runs.kind, ["apply", "destroy_apply"])
            : undefined,
          options.planRunId !== undefined
            ? eq(
                sql`${pgSchema.runs.runJson} ->> 'planRunId'`,
                options.planRunId,
              )
            : undefined,
          options.kinds !== undefined
            ? inArray(pgSchema.runs.kind, [...options.kinds])
            : undefined,
          after
            ? or(
                lt(createdAtMillis, after.createdAtMillis),
                and(
                  eq(createdAtMillis, after.createdAtMillis),
                  lt(idOrder, after.id),
                ),
              )
            : undefined,
        ),
        orderBy: [desc(createdAtMillis), desc(idOrder)],
        limit: limit + 1,
      },
    );
    return {
      rows: rows.slice(0, limit).map(publicStoredRun),
      hasMore: rows.length > limit,
    };
  }

  async getCapsuleRuntimeSafety(
    capsuleId: string,
    options: { readonly excludeRunId?: string } = {},
  ): Promise<CapsuleRuntimeSafety | undefined> {
    const rows = await this.#pgManyJson<ApplyRun | Run>(
      pgSchema.runs,
      pgSchema.runs.runJson,
      {
        where: and(
          pgRuntimeSafetyCandidateWhere(capsuleId),
          options.excludeRunId
            ? ne(pgSchema.runs.id, options.excludeRunId)
            : undefined,
        ),
        orderBy: [
          desc(pgRunRuntimeSafetyInFlightOrder()),
          desc(pgRunRuntimeSafetyEffectAtMillisOrder()),
          desc(pgRunRuntimeSafetyRiskOrder()),
          desc(pgSchema.runs.id),
        ],
        limit: 1,
      },
    );
    return rows[0] ? capsuleRuntimeSafetyFromRun(rows[0]) : undefined;
  }

  async listRecoverableOpenTofuRuns(
    options: RecoverableOpenTofuRunListOptions,
  ): Promise<readonly StoredRunRecord[]> {
    const createdAt = pgRecoverableRunTimestampMillis(
      sql`${pgSchema.runs.createdAt}`,
    );
    const finishedAt = pgRecoverableRunTimestampMillis(
      sql`${pgSchema.runs.runJson} ->> 'finishedAt'`,
    );
    const updatedAt = pgRecoverableRunTimestampMillis(
      sql`${pgSchema.runs.runJson} ->> 'updatedAt'`,
    );
    const startedAt = pgRecoverableRunTimestampMillis(
      sql`${pgSchema.runs.runJson} ->> 'startedAt'`,
    );
    const committedAt = sql`COALESCE(${finishedAt}, ${updatedAt}, ${createdAt})`;
    const heartbeatAt = sql`CASE
      WHEN jsonb_typeof(${pgSchema.runs.runJson} -> 'heartbeatAt') = 'number'
        THEN ${pgRecoverableRunTimestampMillis(
          sql`${pgSchema.runs.runJson} ->> 'heartbeatAt'`,
        )}
      ELSE NULL
    END`;
    const runningReference = sql`COALESCE(
      ${heartbeatAt},
      ${startedAt},
      ${createdAt}
    )`;
    const dispatchableKinds = [
      ...RUN_KINDS_PLAN,
      "drift_check",
      ...RUN_KINDS_APPLY,
      RUN_KIND_SOURCE_SYNC,
      RUN_KIND_RESTORE,
    ] as const;
    const where = or(
      and(
        eq(pgSchema.runs.status, "queued"),
        inArray(pgSchema.runs.kind, [...dispatchableKinds]),
        sql`${createdAt} > 0`,
        sql`${createdAt} <= ${options.staleQueuedBeforeMs}`,
      ),
      and(
        eq(pgSchema.runs.status, "running"),
        inArray(pgSchema.runs.kind, [...dispatchableKinds]),
        sql`${createdAt} > 0`,
        sql`${runningReference} <= ${options.staleRunningBeforeMs}`,
      ),
      and(
        inArray(pgSchema.runs.kind, [...RUN_KINDS_APPLY]),
        inArray(pgSchema.runs.status, ["succeeded", "failed"]),
        pgRunBillingCapturePending(),
        sql`${committedAt} > 0`,
        sql`${committedAt} <= ${options.staleQueuedBeforeMs}`,
      ),
      and(
        inArray(pgSchema.runs.kind, [...RUN_KINDS_APPLY]),
        inArray(pgSchema.runs.status, ["succeeded", "failed"]),
        pgRunRunnerUsagePending(),
        sql`${committedAt} > 0`,
        sql`${committedAt} <= ${options.staleQueuedBeforeMs}`,
      ),
    );
    const limit = clampRecoverableOpenTofuRunListLimit(options.limit);
    if (options.sweep === true) {
      return await this.#client.transaction(async (transaction) => {
        const cursorRows = await transaction.query<{
          generation: number | string;
          cursor_created_at: string | null;
          cursor_id: string | null;
          upper_created_at: string | null;
          upper_id: string | null;
        }>(
          `select generation, cursor_created_at, cursor_id, upper_created_at, upper_id
           from takosumi_scheduled_sweep_cursors
           where lane = 'recoverable_runs'
           for update`,
        );
        const cursorRow = cursorRows.rows[0];
        if (!cursorRow) throw new Error("scheduled sweep cursor row is missing");
        const db = this.#drizzleForClient(transaction);
        const selectPage = async (
          cursor?: { readonly createdAt: string; readonly id: string },
          upper?: { readonly createdAt: string; readonly id: string },
          descending = false,
        ) => {
          const query = db.select({
            json: sql`${pgSchema.runs.runJson}`.as("json"),
            sweepCreatedAt: sql`${createdAt}`.as("sweep_created_at"),
            sweepId: sql`${pgSchema.runs.id}`.as("sweep_id"),
          })
          .from(pgSchema.runs)
          .where(
            pgSweepKeysetWhere(
              where,
              createdAt,
              pgSchema.runs.id,
              cursor,
              upper,
            ),
          )
          .orderBy(
            descending ? desc(createdAt) : asc(createdAt),
            descending ? desc(pgSweepIdOrder(pgSchema.runs.id)) : asc(pgSweepIdOrder(pgSchema.runs.id)),
          )
          .limit(descending ? 1 : limit).toSQL();
          const result = await transaction.query<{
            json: unknown;
            sweep_created_at: number | string;
            sweep_id: string;
          }>(query.sql, query.params as SqlParameters);
          return result.rows;
        };
        let upper = cursorRow.upper_created_at && cursorRow.upper_id
          ? { createdAt: cursorRow.upper_created_at, id: cursorRow.upper_id }
          : undefined;
        let rows = cursorRow.cursor_created_at && cursorRow.cursor_id && upper
          ? await selectPage({
              createdAt: cursorRow.cursor_created_at,
              id: cursorRow.cursor_id,
            }, upper)
          : [];
        if (rows.length === 0) {
          const upperRow = (await selectPage(undefined, undefined, true))[0];
          upper = upperRow
            ? { createdAt: String(upperRow.sweep_created_at), id: upperRow.sweep_id }
            : undefined;
          rows = upper ? await selectPage(undefined, upper) : [];
        }
        const records = rows
          .map((row) => parseRow(row) as StoredRunRecord)
          .filter((row): row is StoredRunRecord => Boolean(row))
          .filter((row) => isRecoverableOpenTofuRunRecord(row, options))
          .map(publicStoredRun);
        const tail = rows.at(-1);
        const tailCreatedAt = tail?.sweep_created_at === undefined
          ? null
          : String(tail.sweep_created_at);
        const tailId = typeof tail?.sweep_id === "string" ? tail.sweep_id : null;
        await transaction.query(
          `update takosumi_scheduled_sweep_cursors
           set generation = generation + 1,
               cursor_created_at = $1,
               cursor_id = $2,
               upper_created_at = $3,
               upper_id = $4
           where lane = 'recoverable_runs'`,
          [tailCreatedAt, tailId, upper?.createdAt ?? null, upper?.id ?? null],
        );
        return records;
      });
    }
    const rows = await this.#db
      .select({ json: pgSchema.runs.runJson })
      .from(pgSchema.runs)
      .where(where)
      .orderBy(asc(createdAt), asc(pgSchema.runs.id))
      .limit(limit);
    return rows
      .map((row) => parseRow(row) as StoredRunRecord)
      .filter((row): row is StoredRunRecord => Boolean(row))
      // Keep the shared predicate as a fail-closed defense for legacy rows or
      // a future dialect drift; SQL performs the actual bound and ordering.
      .filter((row) => isRecoverableOpenTofuRunRecord(row, options))
      .map(publicStoredRun);
  }

  async listCapsulesForScheduledSweep(limit: number): Promise<readonly Capsule[]> {
    const boundedLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
    if (boundedLimit === 0) return [];
    return await this.#client.transaction(async (transaction) => {
      const cursorRows = await transaction.query<{
        generation: number | string;
        cursor_created_at: string | null;
        cursor_id: string | null;
        upper_created_at: string | null;
        upper_id: string | null;
      }>(
        `select generation, cursor_created_at, cursor_id, upper_created_at, upper_id
         from takosumi_scheduled_sweep_cursors
         where lane = 'active_capsules'
         for update`,
      );
      const cursorRow = cursorRows.rows[0];
      if (!cursorRow) throw new Error("scheduled sweep cursor row is missing");
      const db = this.#drizzleForClient(transaction);
      const selectPage = async (
        cursor?: { readonly createdAt: string; readonly id: string },
        upper?: { readonly createdAt: string; readonly id: string },
        descending = false,
      ) => {
        const query = db.select({
          json: sql`${pgSchema.capsules.capsuleJson}`.as("json"),
          sweepCreatedAt: sql`${pgSchema.capsules.createdAt}`.as("sweep_created_at"),
          sweepId: sql`${pgSchema.capsules.id}`.as("sweep_id"),
        })
        .from(pgSchema.capsules)
        .where(
          pgSweepKeysetWhere(
            inArray(pgSchema.capsules.status, [...SCHEDULED_SWEEP_CAPSULE_STATUS_LIST]),
            pgSchema.capsules.createdAt,
            pgSchema.capsules.id,
            cursor,
            upper,
          ),
        )
        .orderBy(
          descending ? desc(pgSchema.capsules.createdAt) : asc(pgSchema.capsules.createdAt),
          descending ? desc(pgSweepIdOrder(pgSchema.capsules.id)) : asc(pgSweepIdOrder(pgSchema.capsules.id)),
        )
        .limit(descending ? 1 : boundedLimit).toSQL();
        const result = await transaction.query<{
          json: unknown;
          sweep_created_at: string;
          sweep_id: string;
        }>(query.sql, query.params as SqlParameters);
        return result.rows;
      };
      let upper = cursorRow.upper_created_at && cursorRow.upper_id
        ? { createdAt: cursorRow.upper_created_at, id: cursorRow.upper_id }
        : undefined;
      let rows = cursorRow.cursor_created_at && cursorRow.cursor_id && upper
        ? await selectPage({
            createdAt: cursorRow.cursor_created_at,
            id: cursorRow.cursor_id,
          }, upper)
        : [];
      if (rows.length === 0) {
        const upperRow = (await selectPage(undefined, undefined, true))[0];
        upper = upperRow
          ? { createdAt: upperRow.sweep_created_at, id: upperRow.sweep_id }
          : undefined;
        rows = upper ? await selectPage(undefined, upper) : [];
      }
      const capsules = rows.map((row) =>
        normalizeCapsuleRecord(parseRow(row) as Capsule),
      );
      const tail = rows.at(-1);
      await transaction.query(
        `update takosumi_scheduled_sweep_cursors
         set generation = generation + 1,
             cursor_created_at = $1,
             cursor_id = $2,
             upper_created_at = $3,
             upper_id = $4
         where lane = 'active_capsules'`,
        [tail?.sweep_created_at ?? null, tail?.sweep_id ?? null, upper?.createdAt ?? null, upper?.id ?? null],
      );
      return capsules;
    });
  }

  async listPendingRuntimeSecretRetirementRuns(options: {
    readonly staleBeforeMs: number;
    readonly limit?: number;
  }): Promise<readonly ApplyRun[]> {
    const limit = clampRecoverableOpenTofuRunListLimit(options.limit);
    const lastAttempt = sql`COALESCE(
      NULLIF(${pgSchema.runs.runJson} ->> 'updatedAt', '')::double precision,
      NULLIF(${pgSchema.runs.runJson} ->> 'finishedAt', '')::double precision,
      ${pgRunCreatedAtMillisOrder()}
    )`;
    const rows = await this.#db
      .select({ json: pgSchema.runs.runJson })
      .from(pgSchema.runs)
      .where(
        and(
          inArray(pgSchema.runs.kind, [...RUN_KINDS_APPLY]),
          inArray(pgSchema.runs.status, ["succeeded", "failed"]),
          pgRunRuntimeSecretRetirementPending(),
          sql`${lastAttempt} <= ${options.staleBeforeMs}`,
        ),
      )
      .orderBy(asc(lastAttempt), asc(pgSchema.runs.id))
      .limit(limit);
    return rows
      .map((row) => parseRow(row) as StoredRunRecord)
      .filter((row): row is ApplyRun => Boolean(row && isApplyRunRecord(row)))
      .map(publicStoredRun);
  }

  async claimPendingRuntimeSecretRetirementDispatch(
    input: RuntimeSecretRetirementDispatchClaimInput,
  ): Promise<boolean> {
    const observedRaw = await this.#getRun<StoredRunRecord>(
      input.runId,
      RUN_KINDS_APPLY,
    );
    const observed = observedRaw && isApplyRunRecord(observedRaw)
      ? publicStoredRun(observedRaw)
      : undefined;
    const claimed = observed
      ? runtimeSecretRetirementDispatchAttempt(observed, input)
      : undefined;
    if (!claimed) return false;
    const rows = await this.#db
      .update(pgSchema.runs)
      .set({
        status: claimed.status,
        runJson: runJsonPreservingManagementAuthority(
          claimed as StoredRunRecord,
        ),
      })
      .where(
        and(
          eq(pgSchema.runs.id, input.runId),
          inArray(pgSchema.runs.kind, [...RUN_KINDS_APPLY]),
          inArray(pgSchema.runs.status, ["succeeded", "failed"]),
          // This exact JSON fence is the attempt claim. A concurrent sweep or
          // completed retirement changes the row and makes this update lose.
          eq(pgSchema.runs.runJson, observedRaw),
          pgRunRuntimeSecretRetirementPending(),
        ),
      )
      .returning({ id: pgSchema.runs.id });
    return rows.length === 1;
  }

  async findSourceSyncRunForSnapshot(
    workspaceId: string,
    sourceId: string,
    snapshotId: string,
  ): Promise<SourceSyncRun | undefined> {
    const runs = pgSchema.runs;
    const rows = await this.#db
      .select({ id: runs.id, json: runs.runJson })
      .from(runs)
      .where(and(
        eq(runs.workspaceId, workspaceId),
        eq(runs.sourceId, sourceId),
        eq(runs.kind, RUN_KIND_SOURCE_SYNC),
        eq(runs.status, "succeeded"),
        sql`${runs.runJson} ->> 'snapshotId' = ${snapshotId}`,
        sql`${runs.runJson} -> 'requestedSnapshotId' IS NULL`,
      ))
      .limit(2);
    if (rows.length !== 1) return undefined;
    const [row] = rows;
    return readSourceSyncSnapshotProducer(row.json, row.id, workspaceId, sourceId, snapshotId);
  }

  async listSourceSyncRuns(
    sourceId: string,
  ): Promise<readonly SourceSyncRun[]> {
    const currentRows = await this.#db
      .select({ json: pgSchema.runs.runJson })
      .from(pgSchema.runs)
      .where(
        and(
          eq(pgSchema.runs.kind, RUN_KIND_SOURCE_SYNC),
          eq(pgSchema.runs.sourceId, sourceId),
        ),
      )
      .orderBy(asc(pgSchema.runs.createdAt), asc(pgSchema.runs.id));
    return currentRows
      .map((row) => parseRow(row) as SourceSyncRun)
      .map(publicStoredRun);
  }

  // --- artifact ledger (§30 artifacts) -------------------------------------

  async putArtifactRecord(record: ArtifactRecord): Promise<ArtifactRecord> {
    await this.#pgUpsert(pgSchema.artifacts, {
      id: record.id,
      runId: record.runId,
      kind: record.kind,
      ref: record.ref,
      digest: record.digest,
      sizeBytes: record.sizeBytes,
      createdAt: record.createdAt,
    });
    return record;
  }

  async listArtifactRecordsForRun(
    runId: string,
  ): Promise<readonly ArtifactRecord[]> {
    const rows = await this.#db
      .select()
      .from(pgSchema.artifacts)
      .where(eq(pgSchema.artifacts.runId, runId))
      .orderBy(asc(pgSchema.artifacts.createdAt), asc(pgSchema.artifacts.id));
    return rows.map(artifactRecordFromRow);
  }

  async #putRunDrizzle(
    kind: string,
    fields: {
      readonly id: string;
      readonly workspaceId: string;
      readonly sourceId?: string | null;
      readonly capsuleId: string | null;
      readonly createdAt: number | string;
      readonly json: unknown;
    },
  ): Promise<void> {
    const run = fields.json as {
      readonly status?: string;
      readonly leaseToken?: string | null;
      readonly heartbeatAt?: number | null;
    };
    const publicRun = publicStoredRun(fields.json as StoredRunRecord);
    const values = {
      id: fields.id,
      kind,
      workspaceId: fields.workspaceId,
      sourceId: fields.sourceId ?? null,
      capsuleId: fields.capsuleId,
      // The §27 ledger keeps status / lease coordination as indexed columns; the
      // canonical value still rides in run_json. Default status to `queued` so a
      // run without an explicit status still satisfies the NOT NULL column.
      status: run.status ?? "queued",
      leaseToken: run.leaseToken ?? null,
      heartbeatAt: run.heartbeatAt ?? null,
      // created_at is TEXT so it can hold both the internal epoch-number runs
      // and the ISO-string SourceSyncRun without a per-kind column.
      createdAt: String(fields.createdAt),
      runJson: publicRun,
    };
    const written = await this.#db
      .insert(pgSchema.runs)
      .values(values)
      .onConflictDoUpdate({
        target: pgSchema.runs.id,
        set: {
          kind: values.kind,
          workspaceId: values.workspaceId,
          sourceId: values.sourceId,
          capsuleId: values.capsuleId,
          status: values.status,
          leaseToken: values.leaseToken,
          heartbeatAt: values.heartbeatAt,
          createdAt: values.createdAt,
          runJson: runJsonPreservingManagementAuthority(
            publicRun as StoredRunRecord,
          ),
        },
        setWhere: and(
          eq(pgSchema.runs.kind, kind),
          eq(pgSchema.runs.workspaceId, fields.workspaceId),
          sql`${pgSchema.runs.runJson} ->> 'id' = ${fields.id}`,
          sql`${pgSchema.runs.runJson} ->> 'workspaceId' = ${fields.workspaceId}`,
        ),
      })
      .returning({ id: pgSchema.runs.id });
    if (written.length === 0) {
      throw new TypeError("Run stored identity cannot change");
    }
  }

  async #getRun<T>(
    id: string,
    kinds: string | readonly string[],
  ): Promise<T | undefined> {
    const list = typeof kinds === "string" ? [kinds] : [...kinds];
    const rows = await this.#db
      .select({ json: pgSchema.runs.runJson })
      .from(pgSchema.runs)
      .where(and(eq(pgSchema.runs.id, id), inArray(pgSchema.runs.kind, list)))
      .limit(1);
    return parseRow(rows[0]) as T | undefined;
  }

  // --- plan-run inputs sidecar (never projected into the public ledger) -----

  async putPlanRunInputs(inputs: PlanRunInputs): Promise<void> {
    await this.#db
      .insert(pgSchema.planRunInputs)
      .values({ planRunId: inputs.planRunId, inputsJson: inputs })
      .onConflictDoUpdate({
        target: pgSchema.planRunInputs.planRunId,
        set: { inputsJson: inputs },
      });
  }

  async getPlanRunInputs(
    planRunId: string,
  ): Promise<PlanRunInputs | undefined> {
    const rows = await this.#db
      .select({ json: pgSchema.planRunInputs.inputsJson })
      .from(pgSchema.planRunInputs)
      .where(eq(pgSchema.planRunInputs.planRunId, planRunId))
      .limit(1);
    return parseRow(rows[0]) as PlanRunInputs | undefined;
  }

  async deletePlanRunInputs(planRunId: string): Promise<void> {
    await this.#db
      .delete(pgSchema.planRunInputs)
      .where(eq(pgSchema.planRunInputs.planRunId, planRunId));
  }

  // --- Workspaces (§4) -----------------------------------------------------

  async putWorkspace(workspace: Workspace): Promise<Workspace> {
    await this.#db
      .insert(pgSchema.workspaces)
      .values({
        id: workspace.id,
        handle: workspace.handle,
        spaceJson: workspace,
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt,
      })
      .onConflictDoUpdate({
        target: pgSchema.workspaces.id,
        set: {
          handle: workspace.handle,
          spaceJson: workspace,
          createdAt: workspace.createdAt,
          updatedAt: workspace.updatedAt,
        },
      });
    return workspace;
  }

  async createWorkspaceWithInitialOwner(workspace: Workspace, member: WorkspaceMember): Promise<Workspace | undefined> {
    validateWorkspaceInitialOwner(workspace, member);
    return await this.#client.transaction(async (transaction) => {
      const db = this.#drizzleForClient(transaction);
      const inserted = await db.insert(pgSchema.workspaces).values({
        id: workspace.id, handle: workspace.handle, spaceJson: workspace,
        createdAt: workspace.createdAt, updatedAt: workspace.updatedAt,
      }).onConflictDoNothing().returning({ id: pgSchema.workspaces.id });
      if (inserted.length === 1) {
        await db.insert(pgSchema.workspaceMembers).values({
          id: member.id, workspaceId: workspace.id, accountId: member.accountId, status: member.status,
          memberJson: member, createdAt: member.createdAt, updatedAt: member.updatedAt,
        });
        return workspace;
      }
      const rows = await db.select({ json: pgSchema.workspaces.spaceJson }).from(pgSchema.workspaces)
        .where(eq(pgSchema.workspaces.handle, workspace.handle)).limit(1);
      const existing = parseRow(rows[0]) as Workspace | undefined;
      if (!existing) return undefined;
      const management = await pgWorkspaceManagementForTransaction(transaction, existing.id);
      if (management?.managementState !== "active") return undefined;
      const snapshot = await this.#workspaceMemberMutationSnapshot(transaction, existing, [workspace.ownerUserId]);
      const owner = snapshot?.members.find((row) => row.accountId === workspace.ownerUserId);
      return snapshot && sharedWorkspaceCreationAllowed(existing, workspace, owner) ? existing : undefined;
    });
  }

  async deleteWorkspace(id: string, expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority): Promise<boolean> {
    if (expectedWorkspaceManagementAuthority === undefined) {
      return await this.#pgDelete(pgSchema.workspaces, eq(pgSchema.workspaces.id, id));
    }
    assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, id);
    return await this.#client.transaction(async (transaction) => {
      assertWorkspaceManagementAdmission(
        await pgWorkspaceManagementForTransaction(transaction, id),
        id,
        expectedWorkspaceManagementAuthority,
      );
      const rows = await this.#drizzleForClient(transaction)
        .delete(pgSchema.workspaces)
        .where(eq(pgSchema.workspaces.id, id))
        .returning({ id: pgSchema.workspaces.id });
      return rows.length === 1;
    });
  }

  async deleteWorkspaceExclusive(input: DeleteWorkspaceExclusiveInput): Promise<DeleteWorkspaceExclusiveResult> {
    const { expectedWorkspace, expectedWorkspaceManagementAuthority } = structuredClone(input);
    assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, expectedWorkspace.id);
    return await this.#client.transaction(async (transaction) => {
      const management = await pgWorkspaceManagementForTransaction(transaction, expectedWorkspace.id);
      if (management === undefined) return { status: "not_found" as const };
      try {
        assertWorkspaceManagementAdmission(management, expectedWorkspace.id, expectedWorkspaceManagementAuthority);
      } catch {
        return { status: "conflict" as const };
      }
      const wsRows = await transaction.query<{ readonly spaceJson: unknown }>(
        `select space_json as "spaceJson" from takosumi_workspaces where id = $1`,
        [expectedWorkspace.id],
      );
      const currentRow = wsRows.rows[0];
      if (!currentRow) return { status: "not_found" as const };
      if (stableStringify(currentRow.spaceJson) !== stableStringify(expectedWorkspace)) return { status: "conflict" as const };
      if (input.requireCurrentMembership) {
        const expectedActor = input.expectedActor;
        if (!expectedActor || expectedActor.workspaceId !== expectedWorkspace.id || !isCanonicalActiveWorkspaceOwner(expectedActor)) return { status: "conflict" as const };
        const snapshot = await this.#workspaceMemberMutationSnapshot(transaction, expectedWorkspace, [expectedActor.accountId]);
        const actor = snapshot?.members.find((row) => row.accountId === expectedActor.accountId);
        if (!actor || !workspaceMemberLogicalEquals(actor, expectedActor) || !isCanonicalActiveWorkspaceOwner(actor)) return { status: "conflict" as const };
      }
      const blockers: string[] = [];
      const hasCapsule = await transaction.query(
        `select 1 from takosumi_capsules where space_id = $1 and status <> 'destroyed' limit 1`,
        [expectedWorkspace.id],
      );
      if (hasCapsule.rows.length > 0) blockers.push("capsule_exists");
      const hasSource = await transaction.query(
        `select 1 from takosumi_sources where space_id = $1 limit 1`,
        [expectedWorkspace.id],
      );
      if (hasSource.rows.length > 0) blockers.push("source_exists");
      const hasRun = await transaction.query(
        `select 1 from takosumi_runs where space_id = $1 and status in ('queued', 'running') limit 1`,
        [expectedWorkspace.id],
      );
      if (hasRun.rows.length > 0) blockers.push("run_in_flight");
      const hasUsage = await transaction.query(
        `select 1 from takosumi_usage_events where workspace_id = $1 limit 1`,
        [expectedWorkspace.id],
      );
      if (hasUsage.rows.length > 0) blockers.push("usage_exists");
      const hasBackup = await transaction.query(
        `select 1 from takosumi_backups where space_id = $1 limit 1`,
        [expectedWorkspace.id],
      );
      if (hasBackup.rows.length > 0) blockers.push("backup_exists");
      if (blockers.length > 0) return { status: "blocked" as const, blockers };
      await transaction.query(`delete from takosumi_workspace_members where workspace_id = $1`, [expectedWorkspace.id]);
      const deleted = await this.#drizzleForClient(transaction)
        .delete(pgSchema.workspaces)
        .where(eq(pgSchema.workspaces.id, expectedWorkspace.id))
        .returning({ id: pgSchema.workspaces.id });
      if (deleted.length !== 1) return { status: "not_found" as const };
      return { status: "deleted" as const };
    });
  }

  async replaceWorkspace(input: WorkspaceReplacementInput): Promise<boolean> {
    validateWorkspaceReplacement(input);
    const {
      workspace,
      expectedWorkspace,
      expectedWorkspaceManagementAuthority,
    } = input;
    return await this.#client.transaction(async (transaction) => {
      // Workspace management is the outer authority lock. The exact epoch is
      // checked while this row is locked, before the observed public JSON CAS.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        workspace.id,
      );
      assertWorkspaceManagementAdmission(
        management,
        workspace.id,
        expectedWorkspaceManagementAuthority,
      );
      const db = this.#drizzleForClient(transaction);
      const rows = await db
        .update(pgSchema.workspaces)
        .set({
          // Metadata replacement deliberately changes only the public JSON
          // and its audit timestamp; private management columns stay intact.
          spaceJson: workspace,
          updatedAt: workspace.updatedAt,
        })
        .where(
          and(
            eq(pgSchema.workspaces.id, expectedWorkspace.id),
            eq(pgSchema.workspaces.handle, expectedWorkspace.handle),
            eq(pgSchema.workspaces.spaceJson, expectedWorkspace),
          ),
        )
        .returning({ id: pgSchema.workspaces.id });
      return rows.length === 1;
    });
  }

  async replaceWorkspaceForAccount(
    input: WorkspaceAccountReplacementInput,
  ): Promise<boolean> {
    // Validate the immutable/public replacement and actor shape before any
    // asynchronous preparation. The transaction below is the sole admission
    // and write boundary; no current authority is recaptured here.
    validateWorkspaceReplacement(input);
    if (!workspaceAccountReplacementAllowed(input)) return false;
    const {
      workspace,
      expectedWorkspace,
      expectedWorkspaceManagementAuthority,
      actorAccountId,
      expectedActor,
    } = input;
    return await this.#client.transaction(async (transaction) => {
      // Workspace management is the outer lock for account-facing metadata
      // writes, matching replaceWorkspace and the member mutation paths.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        workspace.id,
      );
      assertWorkspaceManagementAdmission(
        management,
        workspace.id,
        expectedWorkspaceManagementAuthority,
      );

      // The namespace owner is authoritative even when an imported/legacy
      // roster has no derived owner member. Other actors must be re-read under
      // the Workspace lock, with physical identity and the exact observed
      // logical member snapshot checked before the metadata CAS.
      if (input.requireCurrentMembership || expectedWorkspace.ownerUserId !== actorAccountId) {
        if (expectedActor === undefined) return false;
        const snapshot = await this.#workspaceMemberMutationSnapshot(
          transaction,
          expectedWorkspace,
          [actorAccountId],
        );
        if (snapshot === undefined) return false;
        const currentActor = snapshot.members.find(
          (member) => member.accountId === actorAccountId,
        );
        if (
          currentActor === undefined ||
          !workspaceMemberLogicalEquals(currentActor, expectedActor) ||
          !workspaceAccountReplacementAllowed({
            ...input,
            expectedActor: currentActor,
          })
        ) {
          return false;
        }
      }

      const db = this.#drizzleForClient(transaction);
      const rows = await db
        .update(pgSchema.workspaces)
        .set({
          // Account metadata replacement changes only the public JSON and its
          // audit timestamp; private management columns remain untouched.
          spaceJson: workspace,
          updatedAt: workspace.updatedAt,
        })
        .where(
          and(
            eq(pgSchema.workspaces.id, expectedWorkspace.id),
            eq(pgSchema.workspaces.handle, expectedWorkspace.handle),
            eq(pgSchema.workspaces.spaceJson, expectedWorkspace),
          ),
        )
        .returning({ id: pgSchema.workspaces.id });
      return rows.length === 1;
    });
  }

  async getWorkspaceManagement(
    workspaceId: string,
  ): Promise<WorkspaceManagement | undefined> {
    const rows = await this.#db
      .select({
        managementState: pgSchema.workspaces.managementState,
        managementEpoch: pgSchema.workspaces.managementEpoch,
      })
      .from(pgSchema.workspaces)
      .where(eq(pgSchema.workspaces.id, workspaceId))
      .limit(1);
    const row = rows[0];
    return row
      ? normalizeWorkspaceManagement(
          workspaceId,
          row.managementState,
          row.managementEpoch,
        )
      : undefined;
  }

  async beginWorkspaceDraining(
    workspaceId: string,
    expectedInput: WorkspaceManagementAuthority,
  ): Promise<BeginWorkspaceDrainingResult> {
    const expected = { ...expectedInput };
    assertWorkspaceManagementAuthorityInput(expected, workspaceId);
    return await this.#client.transaction(async (transaction) => {
      // Workspace is the outer lock for every management transition. Dependent
      // Run/Capsule locks are acquired only after this row is locked by callers.
      const current = await pgWorkspaceManagementForTransaction(
        transaction,
        workspaceId,
      );
      if (current === undefined) return { status: "not_found" as const };
      if (
        current.managementState === "active" &&
        current.managementEpoch === expected.managementEpoch
      ) {
        if (current.managementEpoch >= Number.MAX_SAFE_INTEGER) {
          throw new TypeError(
            `Workspace ${workspaceId} management epoch cannot advance safely`,
          );
        }
        const rows = await transaction.query<{
          readonly managementState: string | null;
          readonly managementEpoch: number | string | null;
        }>(
          `update takosumi_workspaces
              set management_state = 'draining',
                  management_epoch = management_epoch + 1
            where id = $1
              and management_state = 'active'
              and management_epoch = $2
          returning management_state as "managementState",
                    management_epoch as "managementEpoch"`,
          [workspaceId, expected.managementEpoch],
        );
        const row = rows.rows[0];
        if (row !== undefined) {
          return {
            status: "started" as const,
            management: normalizeWorkspaceManagement(
              workspaceId,
              row.managementState,
              row.managementEpoch,
            ),
          };
        }
      }
      if (
        current.managementState === "draining" &&
        expected.managementEpoch < Number.MAX_SAFE_INTEGER &&
        current.managementEpoch === expected.managementEpoch + 1
      ) {
        return { status: "existing" as const, management: current };
      }
      return { status: "conflict" as const, management: current };
    });
  }

  async freezeWorkspaceManagementIfQuiescent(
    expectedInput: FreezeWorkspaceManagementExpectation,
  ): Promise<FreezeWorkspaceManagementResult> {
    const expected = structuredClone(expectedInput);
    assertWorkspaceFreezeExpectation(expected);
    return await this.#client.transaction(async (transaction) => {
      // Keep the Workspace lock outermost. Every management-fenced admission
      // takes this lock before inserting dependent work, so the blocker scan
      // and draining -> frozen CAS share one serialization boundary.
      const current = await pgWorkspaceManagementForTransaction(
        transaction,
        expected.workspaceId,
      );
      if (current === undefined) return { status: "not_found" as const };
      if (current.managementEpoch !== expected.managementEpoch) {
        return {
          status: "conflict" as const,
          management: current,
        };
      }
      if (current.managementState === "frozen") {
        return { status: "existing" as const, management: current };
      }
      if (current.managementState !== "draining") {
        return {
          status: "conflict" as const,
          management: current,
        };
      }

      const rows = await transaction.query<{
        readonly managementState: string | null;
        readonly managementEpoch: number | string | null;
      }>(
        `update takosumi_workspaces as workspace
            set management_state = 'frozen'
          where workspace.id = $1
            and workspace.management_state = 'draining'
            and workspace.management_epoch = $2
            and not exists (
              select 1
                from takosumi_runs as run
               where run.space_id = workspace.id
                 and (${PG_WORKSPACE_FREEZE_RUN_BLOCKER_SQL})
            )
            and not exists (
              select 1
                from takosumi_capsule_interface_materialization_intents as intent
               where intent.workspace_id = workspace.id
                 and (${PG_WORKSPACE_FREEZE_INTERFACE_BLOCKER_SQL})
            )
            and not exists (
              select 1
                from takosumi_git_install_plans as git_plan
               where git_plan.workspace_id = workspace.id
                 and (${PG_GIT_INSTALL_PLAN_MANAGEMENT_BLOCKER_SQL})
            )
        returning workspace.management_state as "managementState",
                  workspace.management_epoch as "managementEpoch"`,
        [expected.workspaceId, expected.managementEpoch],
      );
      const row = rows.rows[0];
      if (row === undefined) {
        // The row is still locked and was confirmed as the exact draining
        // expectation above; a failed conditional update is therefore a
        // complete, fail-closed blocker result rather than a stale readback.
        return { status: "blocked" as const, management: current };
      }
      return {
        status: "frozen" as const,
        management: normalizeWorkspaceManagement(
          expected.workspaceId,
          row.managementState,
          row.managementEpoch,
        ),
      };
    });
  }

  async claimPersonalWorkspaceBootstrap(
    ownerUserId: string,
    candidate: Workspace,
    initialOwnerMember?: WorkspaceMember,
  ): Promise<Workspace | undefined> {
    if (initialOwnerMember) validatePersonalWorkspaceBootstrapOwnerMember(ownerUserId, candidate, initialOwnerMember);
    const exactClaim = async (): Promise<Workspace | undefined> => {
      const rows = await this.#db
        .select({ json: pgSchema.workspaces.spaceJson })
        .from(pgSchema.workspaces)
        .where(eq(pgSchema.workspaces.personalBootstrapOwnerId, ownerUserId))
        .limit(1);
      return parseRow(rows[0]) as Workspace | undefined;
    };
    const existing = await exactClaim();
    if (existing) return existing;

    const adoptable = await this.#db
      .select({ id: pgSchema.workspaces.id })
      .from(pgSchema.workspaces)
      .where(
        and(
          eq(pgSchema.workspaces.ownerUserId, ownerUserId),
          eq(pgSchema.workspaces.workspaceType, "personal"),
          isNull(pgSchema.workspaces.personalBootstrapOwnerId),
        ),
      )
      .orderBy(asc(pgSchema.workspaces.createdAt), asc(pgSchema.workspaces.id))
      .limit(1);
    const adoptableId = adoptable[0]?.id;
    if (adoptableId !== undefined) {
      try {
        await this.#db
          .update(pgSchema.workspaces)
          .set({ personalBootstrapOwnerId: ownerUserId })
          .where(
            and(
              eq(pgSchema.workspaces.id, adoptableId),
              eq(pgSchema.workspaces.ownerUserId, ownerUserId),
              eq(pgSchema.workspaces.workspaceType, "personal"),
              isNull(pgSchema.workspaces.personalBootstrapOwnerId),
            ),
          );
      } catch (error) {
        const raced = await exactClaim();
        if (raced) return raced;
        throw error;
      }
      const adopted = await exactClaim();
      if (adopted) return adopted;
      throw new Error("personal Workspace bootstrap adoption did not persist");
    }

    const insertCandidate = (db: PgRemoteDatabase<typeof pgSchema>) => db.insert(pgSchema.workspaces).values({
        id: candidate.id,
        handle: candidate.handle,
        spaceJson: candidate,
        createdAt: candidate.createdAt,
        updatedAt: candidate.updatedAt,
        personalBootstrapOwnerId: ownerUserId,
      }).onConflictDoNothing().returning({ id: pgSchema.workspaces.id });
    if (initialOwnerMember) {
      await this.#client.transaction(async (transaction) => {
        const db = this.#drizzleForClient(transaction);
        const inserted = await insertCandidate(db);
        if (inserted.length === 0) return;
        // One transaction publishes the new namespace and its first owner.
        // Existing/adopted namespaces never reach this insert or an upsert.
        await db.insert(pgSchema.workspaceMembers).values({
          id: initialOwnerMember.id, workspaceId: candidate.id, accountId: ownerUserId,
          status: "active", memberJson: initialOwnerMember,
          createdAt: initialOwnerMember.createdAt, updatedAt: initialOwnerMember.updatedAt,
        });
      });
    } else {
      await insertCandidate(this.#db);
    }
    return await exactClaim();
  }

  async getWorkspace(id: string): Promise<Workspace | undefined> {
    const rows = await this.#db
      .select({ json: pgSchema.workspaces.spaceJson })
      .from(pgSchema.workspaces)
      .where(eq(pgSchema.workspaces.id, id))
      .limit(1);
    return parseRow(rows[0]) as Workspace | undefined;
  }

  async listWorkspacesByIds(
    ids: readonly string[],
  ): Promise<readonly Workspace[]> {
    if (ids.length === 0) return [];
    const rows = await this.#db
      .select({ json: pgSchema.workspaces.spaceJson })
      .from(pgSchema.workspaces)
      .where(inArray(pgSchema.workspaces.id, [...new Set(ids)]));
    const byId = new Map(
      rows.map((row) => {
        const value = parseRow(row) as Workspace;
        return [value.id, value] as const;
      }),
    );
    return ids
      .map((id) => byId.get(id))
      .filter((row): row is Workspace => row !== undefined);
  }

  async getWorkspaceByHandle(handle: string): Promise<Workspace | undefined> {
    const rows = await this.#db
      .select({ json: pgSchema.workspaces.spaceJson })
      .from(pgSchema.workspaces)
      .where(eq(pgSchema.workspaces.handle, handle))
      .limit(1);
    return parseRow(rows[0]) as Workspace | undefined;
  }

  async listWorkspaces(): Promise<readonly Workspace[]> {
    const rows = await this.#db
      .select({ json: pgSchema.workspaces.spaceJson })
      .from(pgSchema.workspaces)
      .orderBy(asc(pgSchema.workspaces.createdAt), asc(pgSchema.workspaces.id));
    return rows.map((row) => parseRow(row) as Workspace);
  }

  async listWorkspacesPage(params: PageParams): Promise<Page<Workspace>> {
    const limit = clampPageLimit(params.limit);
    const cursor = decodeCursor(params.cursor);
    const rows = cursor
      ? await this.#db
          .select({ json: pgSchema.workspaces.spaceJson })
          .from(pgSchema.workspaces)
          .where(
            or(
              gt(pgSchema.workspaces.createdAt, cursor.createdAt),
              and(
                eq(pgSchema.workspaces.createdAt, cursor.createdAt),
                gt(pgSchema.workspaces.id, cursor.id),
              ),
            ),
          )
          .orderBy(
            asc(pgSchema.workspaces.createdAt),
            asc(pgSchema.workspaces.id),
          )
          .limit(limit + 1)
      : await this.#db
          .select({ json: pgSchema.workspaces.spaceJson })
          .from(pgSchema.workspaces)
          .orderBy(
            asc(pgSchema.workspaces.createdAt),
            asc(pgSchema.workspaces.id),
          )
          .limit(limit + 1);
    return pageFromProbe(
      rows.map((row) => parseRow(row) as Workspace),
      limit,
    );
  }

  async listWorkspacesByOwner(
    ownerUserId: string,
  ): Promise<readonly Workspace[]> {
    const rows = await this.#db
      .select({ json: pgSchema.workspaces.spaceJson })
      .from(pgSchema.workspaces)
      .where(
        sql`${pgSchema.workspaces.spaceJson} ->> 'ownerUserId' = ${ownerUserId}`,
      )
      .orderBy(asc(pgSchema.workspaces.createdAt), asc(pgSchema.workspaces.id));
    return rows.map((row) => parseRow(row) as Workspace);
  }

  async putWorkspaceMember(member: WorkspaceMember): Promise<WorkspaceMember> {
    await this.#db
      .insert(pgSchema.workspaceMembers)
      .values({
        id: member.id,
        workspaceId: member.workspaceId,
        accountId: member.accountId,
        status: member.status,
        memberJson: member,
        createdAt: member.createdAt,
        updatedAt: member.updatedAt,
      })
      .onConflictDoUpdate({
        target: [
          pgSchema.workspaceMembers.workspaceId,
          pgSchema.workspaceMembers.accountId,
        ],
        set: {
          id: member.id,
          status: member.status,
          memberJson: member,
          createdAt: member.createdAt,
          updatedAt: member.updatedAt,
        },
      });
    return member;
  }

  async mutateWorkspaceMember(
    input: WorkspaceMemberMutationInput,
  ): Promise<boolean> {
    validateWorkspaceMemberReplacement(input);
    const {
      member,
      expectedMember,
      expectedActor,
      expectedWorkspace,
      expectedWorkspaceManagementAuthority,
    } = input;
    return await this.#client.transaction(async (transaction) => {
      // Workspace management is the outer authority lock for every membership
      // mutation. A stopped Workspace therefore fails before any member read.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        member.workspaceId,
      );
      assertWorkspaceManagementAdmission(
        management,
        member.workspaceId,
        expectedWorkspaceManagementAuthority,
      );
      const snapshot = await this.#workspaceMemberMutationSnapshot(
        transaction,
        expectedWorkspace,
        [
          member.accountId,
          expectedActor.accountId,
          expectedWorkspace.ownerUserId,
        ],
      );
      if (snapshot === undefined) return false;
      const currentTarget = snapshot.members.find(
        (row) => row.accountId === member.accountId,
      );
      const currentActor = snapshot.members.find(
        (row) => row.accountId === expectedActor.accountId,
      );
      if (
        !workspaceMemberMutationAllowed(input) ||
        currentActor === undefined ||
        !workspaceMemberLogicalEquals(currentActor, expectedActor) ||
        !workspaceMemberExpectedMatches(currentTarget, expectedMember)
      ) {
        return false;
      }
      if (
        workspaceMemberMutationDropsOwner(input) &&
        !(await this.#workspaceMemberHasAnotherActiveOwner(
          transaction,
          member.workspaceId,
          member.accountId,
        ))
      ) {
        return false;
      }
      return await this.#writeWorkspaceMemberMutation(
        transaction,
        input,
        currentTarget,
      );
    });
  }

  async repairWorkspaceOwnerMember(
    input: WorkspaceOwnerMemberRepairInput,
  ): Promise<boolean> {
    validateWorkspaceOwnerMemberRepair(input);
    const {
      member,
      expectedMember,
      expectedWorkspace,
      expectedWorkspaceManagementAuthority,
    } = input;
    return await this.#client.transaction(async (transaction) => {
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        member.workspaceId,
      );
      assertWorkspaceManagementAdmission(
        management,
        member.workspaceId,
        expectedWorkspaceManagementAuthority,
      );
      const snapshot = await this.#workspaceMemberMutationSnapshot(
        transaction,
        expectedWorkspace,
        [member.accountId, expectedWorkspace.ownerUserId],
      );
      if (
        snapshot === undefined ||
        // Derive the namespace owner from the locked stored Workspace, never
        // from a caller-selected account.
        snapshot.workspace.ownerUserId !== member.accountId
      ) {
        return false;
      }
      const currentTarget = snapshot.members.find(
        (row) => row.accountId === member.accountId,
      );
      if (!workspaceMemberExpectedMatches(currentTarget, expectedMember)) {
        return false;
      }
      return await this.#writeWorkspaceMemberMutation(
        transaction,
        input,
        currentTarget,
      );
    });
  }

  async #writeWorkspaceMemberMutation(
    transaction: SqlTransaction,
    input: WorkspaceMemberMutationInput | WorkspaceOwnerMemberRepairInput,
    current: WorkspaceMember | undefined,
  ): Promise<boolean> {
    const member = input.member;
    const db = this.#drizzleForClient(transaction);
    if (current !== undefined) {
      const rows = await db
        .update(pgSchema.workspaceMembers)
        .set({
          id: member.id,
          status: member.status,
          memberJson: member,
          createdAt: member.createdAt,
          updatedAt: member.updatedAt,
        })
        .where(
          and(
            eq(pgSchema.workspaceMembers.id, current.id),
            eq(pgSchema.workspaceMembers.workspaceId, member.workspaceId),
            eq(pgSchema.workspaceMembers.accountId, member.accountId),
          ),
        )
        .returning({ id: pgSchema.workspaceMembers.id });
      return rows.length === 1;
    }
    const rows = await db
      .insert(pgSchema.workspaceMembers)
      .values({
        id: member.id,
        workspaceId: member.workspaceId,
        accountId: member.accountId,
        status: member.status,
        memberJson: member,
        createdAt: member.createdAt,
        updatedAt: member.updatedAt,
      })
      .onConflictDoNothing({
        target: [
          pgSchema.workspaceMembers.workspaceId,
          pgSchema.workspaceMembers.accountId,
        ],
      })
      .returning({ id: pgSchema.workspaceMembers.id });
    return rows.length === 1;
  }

  async #workspaceMemberMutationSnapshot(
    transaction: SqlTransaction,
    expectedWorkspace: Workspace,
    accountIds: readonly string[],
  ): Promise<WorkspaceMemberMutationSnapshot | undefined> {
    const workspaceRows = await transaction.query<PgWorkspaceMutationWorkspaceRow>(
      `select id,
              handle,
              space_json as "spaceJson",
              workspace_type as "workspaceType",
              owner_user_id as "ownerUserId",
              created_at as "createdAt"
         from takosumi_workspaces
        where id = $1
        for update`,
      [expectedWorkspace.id],
    );
    const workspaceRow = workspaceRows.rows[0];
    if (workspaceRow === undefined) return undefined;
    const currentWorkspace = parseJson(workspaceRow.spaceJson) as
      | Workspace
      | undefined;
    if (
      currentWorkspace === undefined ||
      !workspaceMutationRowMatches(
        workspaceRow,
        currentWorkspace,
        expectedWorkspace,
      )
    ) {
      return undefined;
    }
    const sortedAccountIds = [...new Set(accountIds)].sort();
    if (sortedAccountIds.length === 0) {
      // Namespace-owner authority deliberately bypasses the derived member
      // roster. Keep the exact Workspace evidence above while avoiding a
      // malformed/stale owner member row becoming an unrelated dependency.
      return { workspace: currentWorkspace, members: [] };
    }
    const accountPlaceholders = sortedAccountIds
      .map((_, index) => `$${index + 2}`)
      .join(", ");
    const memberRows = await transaction.query<PgWorkspaceMemberRow>(
      `select id,
              workspace_id as "workspaceId",
              account_id as "accountId",
              status,
              member_json as "recordJson",
              created_at as "createdAt",
              updated_at as "updatedAt"
         from takosumi_workspace_members
        where workspace_id = $1
          and account_id in (${accountPlaceholders})
        order by account_id, id
        for update`,
      [expectedWorkspace.id, ...sortedAccountIds],
    );
    const members = memberRows.rows.map((row) =>
      workspaceMemberFromRow(row, {
        workspaceId: expectedWorkspace.id,
        accountId: row.accountId,
      }),
    );
    return { workspace: currentWorkspace, members };
  }

  /**
   * Revalidate an account-facing Connection command against the exact
   * Workspace/member snapshot captured before its asynchronous preparation.
   * The caller already holds the Workspace management lock; this helper then
   * takes the canonical Workspace/member snapshot lock before any
   * Connection/blob lock or write.  A null authority is the explicit trusted
   * internal path and deliberately keeps the historical behavior unchanged.
   */
  async #connectionActorAuthorityMatches(
    transaction: SqlTransaction,
    authority: ConnectionActorAuthority | null,
  ): Promise<boolean> {
    if (authority === null) return true;
    if (!workspaceAccountAuthorityAllowed(authority)) return false;

    let snapshot: WorkspaceMemberMutationSnapshot | undefined;
    try {
      snapshot = await this.#workspaceMemberMutationSnapshot(
        transaction,
        authority.expectedWorkspace,
        !authority.requireCurrentMembership && authority.expectedWorkspace.ownerUserId === authority.actorAccountId
          ? []
          : [authority.actorAccountId],
      );
    } catch (error) {
      // A malformed canonical member row is an authority denial for this
      // command; unrelated SQL/storage failures must remain visible.
      if (error instanceof WorkspaceMemberRowError) return false;
      throw error;
    }
    if (snapshot === undefined) return false;

    // Namespace owners are authoritative even when the roster has no member
    // row. The exact Workspace snapshot above still fences an owner change.
    if (!authority.requireCurrentMembership && snapshot.workspace.ownerUserId === authority.actorAccountId) {
      return workspaceAccountAuthorityAllowed({
        requireCurrentMembership: authority.requireCurrentMembership,
        actorAccountId: authority.actorAccountId,
        expectedWorkspace: snapshot.workspace,
      });
    }

    const expectedActor = authority.expectedActor;
    const currentActor = snapshot.members.find(
      (member) => member.accountId === authority.actorAccountId,
    );
    if (
      expectedActor === undefined ||
      currentActor === undefined ||
      !workspaceMemberLogicalEquals(currentActor, expectedActor)
    ) {
      return false;
    }
    return workspaceAccountAuthorityAllowed({
      requireCurrentMembership: authority.requireCurrentMembership,
      actorAccountId: authority.actorAccountId,
      expectedWorkspace: snapshot.workspace,
      expectedActor: currentActor,
    });
  }

  async #workspaceMemberHasAnotherActiveOwner(
    transaction: SqlTransaction,
    workspaceId: string,
    excludedAccountId: string,
  ): Promise<boolean> {
    const rows = await transaction.query<{ readonly id: string }>(
      `select id
         from takosumi_workspace_members
        where workspace_id = $1
          and account_id <> $2
          and status = 'active'
          and length(id) > 0
          and member_json ->> 'id' = id
          and member_json ->> 'workspaceId' = workspace_id
          and member_json ->> 'accountId' = account_id
          and member_json ->> 'status' = status
          and member_json ->> 'createdAt' = created_at
          and member_json ->> 'updatedAt' = updated_at
          and case
                when pg_input_is_valid(member_json ->> 'createdAt', 'timestamptz')
                  then to_char(
                    (member_json ->> 'createdAt')::timestamptz at time zone 'UTC',
                    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
                  ) = member_json ->> 'createdAt'
                else false
              end
          and case
                when pg_input_is_valid(member_json ->> 'updatedAt', 'timestamptz')
                  then to_char(
                    (member_json ->> 'updatedAt')::timestamptz at time zone 'UTC',
                    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
                  ) = member_json ->> 'updatedAt'
                else false
              end
          and jsonb_typeof(member_json -> 'roles') = 'array'
          and member_json -> 'roles' ? 'owner'
          and (
            select count(*)
              from jsonb_array_elements(
                case
                  when jsonb_typeof(member_json -> 'roles') = 'array'
                    then member_json -> 'roles'
                  else '[]'::jsonb
                end
              ) as role(value)
             where jsonb_typeof(role.value) <> 'string'
                or role.value #>> '{}' not in ('owner', 'admin', 'member', 'viewer')
          ) = 0
          and (
            select count(*)
              from jsonb_array_elements(
                case
                  when jsonb_typeof(member_json -> 'roles') = 'array'
                    then member_json -> 'roles'
                  else '[]'::jsonb
                end
              ) as role(value)
          ) = (
            select count(distinct role.value #>> '{}')
              from jsonb_array_elements(
                case
                  when jsonb_typeof(member_json -> 'roles') = 'array'
                    then member_json -> 'roles'
                  else '[]'::jsonb
                end
              ) as role(value)
          )
        limit 1`,
      [workspaceId, excludedAccountId],
    );
    return rows.rows.length > 0;
  }

  async getWorkspaceMember(
    workspaceId: string,
    accountId: string,
  ): Promise<WorkspaceMember | undefined> {
    // One decoder across both dialects and the bounded PAT reader: a persisted
    // record that is not a well-formed membership is corruption, not a member.
    const record = await this.#pgFirstJson<unknown>(
      pgSchema.workspaceMembers,
      pgSchema.workspaceMembers.memberJson,
      and(
        eq(pgSchema.workspaceMembers.workspaceId, workspaceId),
        eq(pgSchema.workspaceMembers.accountId, accountId),
      ),
    );
    return record === undefined
      ? undefined
      : parseWorkspaceMemberRecord(record);
  }

  async getWorkspaceBillingBindingIntent(workspaceId: string): Promise<import("./store.ts").StoredWorkspaceBillingBindingIntent | undefined> {
    const rows = await this.#db.select().from(pgSchema.workspaceBillingIntents).where(eq(pgSchema.workspaceBillingIntents.workspaceId, workspaceId)).limit(1);
    return rows[0] ? this.#decodeWorkspaceBillingIntent(rows[0]) : undefined;
  }

  async getWorkspaceBillingBinding(workspaceId: string): Promise<WorkspaceBillingBinding | undefined> {
    const rows = await this.#db.select().from(pgSchema.workspaceBillingBindings).where(eq(pgSchema.workspaceBillingBindings.workspaceId, workspaceId)).limit(1);
    return rows[0] ? this.#decodeWorkspaceBillingBinding(rows[0]) : undefined;
  }

  #decodeWorkspaceBillingIntent(row: typeof pgSchema.workspaceBillingIntents.$inferSelect): import("./store.ts").StoredWorkspaceBillingBindingIntent {
    const record = row.recordJson as import("./store.ts").StoredWorkspaceBillingBindingIntent;
    assertWorkspaceBillingIntent(record);
    if (record.workspaceId !== row.workspaceId || record.intentId !== row.intentId || record.billingAuthority !== row.billingAuthority ||
      record.workspaceRef !== row.workspaceRef || record.createdAt !== row.createdAt) throw new TypeError("Workspace billing intent columns disagree");
    return structuredClone(record);
  }

  #decodeWorkspaceBillingBinding(row: typeof pgSchema.workspaceBillingBindings.$inferSelect): WorkspaceBillingBinding {
    const record = row.recordJson as WorkspaceBillingBinding;
    assertWorkspaceBillingBindingRecord(record);
    if (record.workspaceId !== row.workspaceId || record.intentId !== row.intentId || record.billingAuthority !== row.billingAuthority ||
      record.workspaceRef !== row.workspaceRef || record.organizationRef !== row.organizationRef || record.boundAt !== row.boundAt) throw new TypeError("Workspace billing binding columns disagree");
    return structuredClone(record);
  }

  async #workspaceBillingAuthorityMatches(transaction: SqlTransaction, intent: import("./store.ts").StoredWorkspaceBillingBindingIntent): Promise<boolean> {
    const management = await pgWorkspaceManagementForTransaction(transaction, intent.workspaceId);
    if (management?.managementState !== "active" || management.managementEpoch !== intent.originalAuthority.managementEpoch) return false;
    const snapshot = await this.#workspaceMemberMutationSnapshot(transaction, intent.originalWorkspace, [intent.actorAccountId]);
    const actor = snapshot?.members.find((row) => row.accountId === intent.actorAccountId);
    return actor?.status === "active" && (actor.roles.includes("owner") || actor.roles.includes("admin")) && workspaceMemberExpectedMatches(actor, intent.originalActor);
  }

  async prepareWorkspaceBillingBinding(intent: import("./store.ts").StoredWorkspaceBillingBindingIntent): Promise<import("./store.ts").WorkspaceBillingBindingMutationResult<import("./store.ts").StoredWorkspaceBillingBindingIntent>> {
    intent = structuredClone(intent);
    assertWorkspaceBillingIntent(intent);
    return await this.#client.transaction(async (transaction) => {
      // The shared Workspace row is the same lock used by management/member
      // mutations. New binding admission cannot outrun draining or revocation.
      if (!(await this.#workspaceBillingAuthorityMatches(transaction, intent))) return { status: "refused" };
      const db = this.#drizzleForClient(transaction);
      const existingRows = await db.select().from(pgSchema.workspaceBillingIntents).where(eq(pgSchema.workspaceBillingIntents.workspaceId, intent.workspaceId)).limit(1);
      if (existingRows[0]) {
        const existing = this.#decodeWorkspaceBillingIntent(existingRows[0]);
        if (!workspaceBillingPreparationMatches(existing, intent)) return { status: "conflict" };
        if (!(await this.#workspaceBillingAuthorityMatches(transaction, existing))) return { status: "refused" };
        return { status: "existing", record: existing };
      }
      const inserted = await db.insert(pgSchema.workspaceBillingIntents).values({
        workspaceId: intent.workspaceId, intentId: intent.intentId, billingAuthority: intent.billingAuthority,
        workspaceRef: intent.workspaceRef, recordJson: intent, createdAt: intent.createdAt,
      }).onConflictDoNothing().returning({ workspaceId: pgSchema.workspaceBillingIntents.workspaceId });
      return inserted.length ? { status: "created", record: intent } : { status: "conflict" };
    });
  }

  async claimWorkspaceBillingBinding(input: import("./store.ts").WorkspaceBillingBindingClaimInput): Promise<import("./store.ts").WorkspaceBillingBindingMutationResult<WorkspaceBillingBinding>> {
    input = structuredClone(input);
    assertWorkspaceBillingClaim(input);
    return await this.#client.transaction(async (transaction) => {
      if (!(await this.#workspaceBillingAuthorityMatches(transaction, input.expectedIntent))) return { status: "refused" };
      const db = this.#drizzleForClient(transaction);
      const intents = await db.select().from(pgSchema.workspaceBillingIntents).where(eq(pgSchema.workspaceBillingIntents.workspaceId, input.binding.workspaceId)).limit(1);
      if (!intents[0] || stableStringify(this.#decodeWorkspaceBillingIntent(intents[0])) !== stableStringify(input.expectedIntent)) return { status: "conflict" };
      const rows = await db.select().from(pgSchema.workspaceBillingBindings).where(eq(pgSchema.workspaceBillingBindings.workspaceId, input.binding.workspaceId)).limit(1);
      if (rows[0]) {
        const binding = this.#decodeWorkspaceBillingBinding(rows[0]);
        return workspaceBillingBindingMatches(binding, input.binding) ? { status: "existing", record: binding } : { status: "conflict" };
      }
      const binding = input.binding;
      const inserted = await db.insert(pgSchema.workspaceBillingBindings).values({
        workspaceId: binding.workspaceId, intentId: binding.intentId, billingAuthority: binding.billingAuthority,
        workspaceRef: binding.workspaceRef, organizationRef: binding.organizationRef, recordJson: binding, boundAt: binding.boundAt,
      }).onConflictDoNothing().returning({ workspaceId: pgSchema.workspaceBillingBindings.workspaceId });
      return inserted.length ? { status: "created", record: binding } : { status: "conflict" };
    });
  }

  async listWorkspaceMembers(
    workspaceId: string,
  ): Promise<readonly WorkspaceMember[]> {
    return await this.#pgManyJson<WorkspaceMember>(
      pgSchema.workspaceMembers,
      pgSchema.workspaceMembers.memberJson,
      {
        where: eq(pgSchema.workspaceMembers.workspaceId, workspaceId),
        orderBy: [
          asc(pgSchema.workspaceMembers.createdAt),
          asc(pgSchema.workspaceMembers.id),
        ],
      },
    );
  }

  async captureIdentityReconciliationInventory(
    accountIds: readonly string[],
  ): Promise<ControlIdentityInventory> {
    // A plan must not combine different committed snapshots of the four
    // ledgers. Commit takes stronger locks and repeats this same census.
    return await this.#client.transaction(async (transaction) => {
      await transaction.query(
        "set transaction isolation level repeatable read read only",
      );
      return await this.#identityReconciliationInventory(transaction, accountIds);
    });
  }

  async #identityReconciliationInventory(
    client: SqlClient,
    accountIds: readonly string[],
  ): Promise<ControlIdentityInventory> {
    const roots = [...new Set(accountIds)].sort();
    if (roots.length < 1 || roots.length > 2 || roots.some((id) => !id)) {
      throw new TypeError("Identity inventory requires one or two original roots");
    }
    const parameters = [roots, IDENTITY_INVENTORY_LIMIT + 1];
    // Original-root context discovery has no status or Workspace join:
    // inactive rows and orphan membership contexts remain identity evidence.
    const workspaceRows = await client.query<PgIdentityWorkspaceRow>(
      `select workspace.id, workspace.handle,
              workspace.space_json as "spaceJson",
              workspace.workspace_type as "workspaceType",
              workspace.owner_user_id as "ownerUserId",
              workspace.created_at as "createdAt",
              workspace.updated_at as "updatedAt",
              workspace.management_state as "managementState",
              workspace.management_epoch as "managementEpoch",
              workspace.personal_bootstrap_owner_id as "bootstrapOwnerId"
         from takosumi_workspaces as workspace
        where workspace.owner_user_id = any($1::text[])
           or workspace.space_json ->> 'ownerUserId' = any($1::text[])
           or exists (
             select 1 from takosumi_workspace_members as member
              where member.workspace_id = workspace.id
                and (member.account_id = any($1::text[])
                     or member.member_json ->> 'accountId' = any($1::text[]))
           )
        order by workspace.id
        limit $2`,
      parameters,
    );
    const memberRows = await client.query<PgWorkspaceMemberRow>(
      `with contexts as (
         select id from takosumi_workspaces
          where owner_user_id = any($1::text[])
             or space_json ->> 'ownerUserId' = any($1::text[])
         union
         select workspace_id from takosumi_workspace_members
          where account_id = any($1::text[])
             or member_json ->> 'accountId' = any($1::text[])
       )
       select id, workspace_id as "workspaceId", account_id as "accountId",
              status, member_json as "recordJson",
              created_at as "createdAt", updated_at as "updatedAt"
         from takosumi_workspace_members
        where account_id = any($1::text[])
           or member_json ->> 'accountId' = any($1::text[])
           or workspace_id in (select id from contexts)
           or member_json ->> 'workspaceId' in (select id from contexts)
        order by id
        limit $2`,
      parameters,
    );
    // Do not derive this predicate from the bounded Workspace result: an
    // overflow or orphan member must not hide its retained immutable binding.
    const bindingRows = await client.query<
      typeof pgSchema.workspaceBillingBindings.$inferSelect
    >(
      `select workspace_id as "workspaceId", intent_id as "intentId",
              billing_authority as "billingAuthority", workspace_ref as "workspaceRef",
              organization_ref as "organizationRef", record_json as "recordJson",
              bound_at as "boundAt"
         from takosumi_workspace_billing_bindings
        where workspace_id in (
          select id from takosumi_workspaces
           where owner_user_id = any($1::text[])
              or space_json ->> 'ownerUserId' = any($1::text[])
          union
          select workspace_id from takosumi_workspace_members
           where account_id = any($1::text[])
              or member_json ->> 'accountId' = any($1::text[])
        )
        order by workspace_id
        limit $2`,
      parameters,
    );
    const referenceRows = await client.query<PgIdentityPrincipalReferenceRow>(
      `select id, workspace_id as "workspaceId", interface_id as "interfaceId",
              subject_kind as "subjectKind", subject_id as "subjectId",
              phase, generation, record_json as "recordJson",
              created_at as "createdAt", updated_at as "updatedAt"
         from takosumi_interface_bindings
        where (subject_kind = 'Principal' and subject_id = any($1::text[]))
           or (record_json #>> '{spec,subjectRef,kind}' = 'Principal'
               and record_json #>> '{spec,subjectRef,id}' = any($1::text[]))
        order by id
        limit $2`,
      parameters,
    );
    const workspaces = workspaceRows.rows.map(identityWorkspaceFromPgRow);
    const members = memberRows.rows.map((row) => workspaceMemberFromRow(row, {
      workspaceId: row.workspaceId,
      accountId: row.accountId,
    }));
    const bindings = bindingRows.rows.map((row) => {
      try {
        return this.#decodeWorkspaceBillingBinding({
          ...row,
          recordJson: parseJson(row.recordJson),
        });
      } catch {
        throw new PgIdentityReconciliationRowError(
          "Identity inventory billing binding is malformed",
        );
      }
    });
    const principalReferences = referenceRows.rows.map(identityPrincipalReferenceFromPgRow);
    return normalizeIdentityInventory({
      accountIds: roots,
      workspaces: workspaces.slice(0, IDENTITY_INVENTORY_LIMIT),
      members: members.slice(0, IDENTITY_INVENTORY_LIMIT),
      bindings: bindings.slice(0, IDENTITY_INVENTORY_LIMIT),
      principalReferences: principalReferences.slice(0, IDENTITY_INVENTORY_LIMIT),
      overflow: [workspaces, members, bindings, principalReferences].some(
        (rows) => rows.length > IDENTITY_INVENTORY_LIMIT,
      ),
    });
  }

  async getIdentityReconciliationOperation(
    operationId: string,
  ): Promise<StoredIdentityReconciliationOperation | undefined> {
    return await this.#identityReconciliationOperation(this.#client, operationId);
  }

  async #identityReconciliationOperation(
    client: SqlClient,
    operationId: string,
  ): Promise<StoredIdentityReconciliationOperation | undefined> {
    const result = await client.query<PgIdentityReconciliationOperationRow>(
      `select operation_id as "operationId", kind, immutable_key as "immutableKey",
              revision, status, mutation_id as "mutationId", record_json as "recordJson",
              created_at as "createdAt", updated_at as "updatedAt"
         from takosumi_identity_reconciliation_operations
        where operation_id = $1`,
      [operationId],
    );
    return result.rows[0]
      ? identityOperationFromPgRow(result.rows[0])
      : undefined;
  }

  async listIdentityReconciliationEvents(
    operationId: string,
  ): Promise<readonly IdentityReconciliationEvent[]> {
    const result = await this.#client.query<PgIdentityReconciliationEventRow>(
      `select operation_id as "operationId", revision, mutation_id as "mutationId",
              record_json as "recordJson", recorded_at as "recordedAt"
         from takosumi_identity_reconciliation_events
        where operation_id = $1
        order by revision`,
      [operationId],
    );
    return result.rows.map(identityEventFromPgRow);
  }

  async commitIdentityReconciliation(
    input: CommitIdentityReconciliationInput,
  ): Promise<boolean> {
    input = structuredClone(input);
    validateIdentityCommit(input);
    return await this.#client.transaction(async (transaction) => {
      // This bounded owner operation protects predicates, not merely rows.
      // EXCLUSIVE blocks both phantom INSERT/UPDATE/DELETE and new FOR UPDATE
      // entrants. Workspace is first, matching existing Core admission order;
      // all reconciliation commands acquire this one fixed table order.
      await transaction.query(`lock table
        takosumi_workspaces,
        takosumi_workspace_members,
        takosumi_workspace_billing_bindings,
        takosumi_interface_bindings,
        takosumi_identity_reconciliation_operations,
        takosumi_identity_reconciliation_events
        in exclusive mode`);
      let current: StoredIdentityReconciliationOperation | undefined;
      let inventory: ControlIdentityInventory;
      try {
        current = await this.#identityReconciliationOperation(
          transaction,
          input.next.operationId,
        );
        inventory = await this.#identityReconciliationInventory(
          transaction,
          input.expectedInventory.accountIds,
        );
      } catch (error) {
        if (error instanceof PgIdentityReconciliationRowError ||
          error instanceof WorkspaceMemberRowError) return false;
        throw error;
      }
      if (
        stableStringify(current) !== stableStringify(input.expected) ||
        !identityInventoryMatches(inventory, input.expectedInventory)
      ) return false;

      // Classify expected collisions before changing a member. Unexpected
      // constraint/storage errors below throw and roll back the entire unit.
      const conflicts = await transaction.query<{ readonly operationId: string }>(
        `select operation_id as "operationId"
           from takosumi_identity_reconciliation_operations
          where mutation_id = $1
          union all
         select operation_id as "operationId"
           from takosumi_identity_reconciliation_events
          where mutation_id = $1 or (operation_id = $2 and revision = $3)`,
        [input.next.mutationId, input.next.operationId, input.next.revision],
      );
      if (conflicts.rows.length !== 0) return false;

      if (input.memberChange) {
        const { before, after } = input.memberChange;
        const existingRows = await transaction.query<PgWorkspaceMemberRow>(
          `select id, workspace_id as "workspaceId", account_id as "accountId",
                  status, member_json as "recordJson",
                  created_at as "createdAt", updated_at as "updatedAt"
             from takosumi_workspace_members
            where (workspace_id = $1 and account_id = $2) or id = $3`,
          [after.workspaceId, after.accountId, after.id],
        );
        let existing: WorkspaceMember | undefined;
        try {
          if (existingRows.rows.length > 1) return false;
          const row = existingRows.rows[0];
          existing = row ? workspaceMemberFromRow(row, {
            workspaceId: after.workspaceId,
            accountId: after.accountId,
          }) : undefined;
          parseWorkspaceMemberRecord(after);
        } catch (error) {
          if (error instanceof WorkspaceMemberRowError) return false;
          throw error;
        }
        if (stableStringify(existing) !== stableStringify(before)) return false;
        let written;
        if (before) {
          written = await transaction.query(
            `update takosumi_workspace_members
                set status = $1, member_json = $2::jsonb, updated_at = $3
              where id = $4 and workspace_id = $5 and account_id = $6
              returning id`,
            [after.status, JSON.stringify(after), after.updatedAt,
              after.id, after.workspaceId, after.accountId],
          );
        } else {
          written = await transaction.query(
            `insert into takosumi_workspace_members
              (id, workspace_id, account_id, status, member_json, created_at, updated_at)
             values ($1, $2, $3, $4, $5::jsonb, $6, $7)
             returning id`,
            [after.id, after.workspaceId, after.accountId, after.status,
              JSON.stringify(after), after.createdAt, after.updatedAt],
          );
        }
        if (written.rows.length !== 1) {
          throw new TypeError("Identity reconciliation member write did not persist");
        }
      }
      const next = input.next;
      let operationWritten;
      if (current) {
        operationWritten = await transaction.query(
          `update takosumi_identity_reconciliation_operations
              set revision = $1, status = $2, mutation_id = $3,
                  record_json = $4::jsonb, updated_at = $5
            where operation_id = $6
            returning operation_id`,
          [next.revision, next.status, next.mutationId, JSON.stringify(next),
            next.updatedAt, next.operationId],
        );
      } else {
        operationWritten = await transaction.query(
          `insert into takosumi_identity_reconciliation_operations
            (operation_id, kind, immutable_key, revision, status, mutation_id,
             record_json, created_at, updated_at)
           values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9)
           returning operation_id`,
          [next.operationId, next.kind, next.immutableKey, next.revision,
            next.status, next.mutationId, JSON.stringify(next), next.createdAt,
            next.updatedAt],
        );
      }
      if (operationWritten.rows.length !== 1) {
        throw new TypeError("Identity reconciliation operation write did not persist");
      }
      const event = input.event;
      const eventWritten = await transaction.query(
        `insert into takosumi_identity_reconciliation_events
          (operation_id, revision, mutation_id, record_json, recorded_at)
         values ($1, $2, $3, $4::jsonb, $5)
         returning operation_id`,
        [event.operationId, event.revision, event.mutationId,
          JSON.stringify(event), event.recordedAt],
      );
      if (eventWritten.rows.length !== 1) {
        throw new TypeError("Identity reconciliation event write did not persist");
      }
      return true;
    });
  }

  async listWorkspaceMembersByAccount(
    accountId: string,
  ): Promise<readonly WorkspaceMember[]> {
    return await this.#pgManyJson<WorkspaceMember>(
      pgSchema.workspaceMembers,
      pgSchema.workspaceMembers.memberJson,
      {
        where: eq(pgSchema.workspaceMembers.accountId, accountId),
        orderBy: [
          asc(pgSchema.workspaceMembers.createdAt),
          asc(pgSchema.workspaceMembers.id),
        ],
      },
    );
  }

  async listWorkspacesForAccountPage(
    accountId: string,
    params: AccountWorkspaceListParams,
  ): Promise<AccountWorkspacePage> {
    const includeArchived = params.includeArchived === true;
    const order = params.order ?? "created_asc";
    const limit = clampPageLimit(params.limit);
    const baseFilter = and(
      eq(pgSchema.workspaceMembers.accountId, accountId),
      eq(pgSchema.workspaceMembers.status, "active"),
      includeArchived
        ? undefined
        : sql`COALESCE(${pgSchema.workspaces.spaceJson} ->> 'archivedAt', '') = ''`,
    );
    const total =
      params.includeTotal === false
        ? undefined
        : Number(
            (
              await this.#db
                .select({ total: sql<number>`count(*)` })
                .from(pgSchema.workspaceMembers)
                .innerJoin(
                  pgSchema.workspaces,
                  eq(
                    pgSchema.workspaces.id,
                    pgSchema.workspaceMembers.workspaceId,
                  ),
                )
                .where(baseFilter)
            )[0]?.total ?? 0,
          );
    const cursor = decodeCursor(params.cursor);
    const pageFilter =
      order === "updated_desc"
        ? pgWorkspaceUpdatedDescKeysetWhere(baseFilter, cursor)
        : pgKeysetWhere(
            baseFilter,
            pgSchema.workspaces.createdAt,
            pgSchema.workspaces.id,
            cursor,
          );
    const query = this.#db
      .select({ json: pgSchema.workspaces.spaceJson })
      .from(pgSchema.workspaceMembers)
      .innerJoin(
        pgSchema.workspaces,
        eq(pgSchema.workspaces.id, pgSchema.workspaceMembers.workspaceId),
      )
      .where(pageFilter)
      .$dynamic();
    const ordered =
      order === "updated_desc"
        ? query.orderBy(
            desc(pgSchema.workspaces.updatedAt),
            asc(pgSchema.workspaces.id),
          )
        : query.orderBy(
            asc(pgSchema.workspaces.createdAt),
            asc(pgSchema.workspaces.id),
          );
    const workspaces = (await ordered.limit(limit + 1)).map(
      (row) => parseRow(row) as Workspace,
    );
    const page = pageFromProbeBy(workspaces, limit, (workspace) => ({
      createdAt:
        order === "updated_desc" ? workspace.updatedAt : workspace.createdAt,
      id: workspace.id,
    }));
    return { ...page, ...(total === undefined ? {} : { total }) };
  }

  async putProject(project: Project): Promise<Project> {
    await this.#db
      .insert(pgSchema.projects)
      .values({
        id: project.id,
        workspaceId: project.workspaceId,
        name: project.name,
        slug: project.slug,
        projectJson: project,
        createdAt: project.createdAt,
        updatedAt: project.updatedAt,
      })
      .onConflictDoUpdate({
        target: pgSchema.projects.id,
        set: {
          workspaceId: project.workspaceId,
          name: project.name,
          slug: project.slug,
          projectJson: project,
          createdAt: project.createdAt,
          updatedAt: project.updatedAt,
        },
      });
    return project;
  }

  async createProjectRecord(
    input: ProjectCreationInput,
  ): Promise<ProjectCreationResult> {
    const { project, expectedWorkspaceManagementAuthority } = input;
    if (expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        project.workspaceId,
      );
    }
    return await this.#client.transaction(async (transaction) => {
      // Workspace is the outer lock for this create-only operation. Existing
      // id/slug observations are classified before the mutable admission
      // check so exact retries and ordinary conflicts remain readable while a
      // Workspace is draining.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        project.workspaceId,
      );
      const currentRows = await transaction.query<PgProjectRow>(
        `select id,
                workspace_id as "workspaceId",
                name,
                slug,
                project_json as "projectJson",
                created_at as "createdAt",
                updated_at as "updatedAt"
           from takosumi_projects
          where id = $1
          for update`,
        [project.id],
      );
      const currentRow = currentRows.rows[0];
      if (currentRow) {
        // The persisted physical owner is authoritative; a caller cannot
        // rebind an occupied id to another Workspace or repair JSON drift.
        if (currentRow.workspaceId !== project.workspaceId) {
          return { status: "conflict" as const };
        }
        const current = projectFromPgRow(currentRow);
        if (!current) return { status: "conflict" as const };
        return (await stableJsonDigest(current)) ===
            (await stableJsonDigest(project))
          ? { status: "replayed" as const, project: current }
          : { status: "conflict" as const };
      }

      // A different id occupying this Workspace/slug is a read-only conflict;
      // the database unique index remains the final race-safe authority below.
      const slugRows = await transaction.query<PgProjectRow>(
        `select id,
                workspace_id as "workspaceId",
                name,
                slug,
                project_json as "projectJson",
                created_at as "createdAt",
                updated_at as "updatedAt"
           from takosumi_projects
          where workspace_id = $1
            and slug = $2
          for update`,
        [project.workspaceId, project.slug],
      );
      if (slugRows.rows[0]) return { status: "conflict" as const };

      assertWorkspaceManagementAdmission(
        management,
        project.workspaceId,
        expectedWorkspaceManagementAuthority,
      );
      const expectedEpochPredicate =
        expectedWorkspaceManagementAuthority === undefined
          ? ""
          : "\n            and workspace.management_epoch = $8";
      const inserted = await transaction.query<PgProjectRow>(
        `insert into takosumi_projects
          (id, workspace_id, name, slug, project_json, created_at, updated_at)
         select $1, workspace.id, $2, $3, $4::jsonb, $5, $6
           from takosumi_workspaces as workspace
          where workspace.id = $7
            and workspace.management_state = 'active'${expectedEpochPredicate}
         on conflict do nothing
         returning id,
                   workspace_id as "workspaceId",
                   name,
                   slug,
                   project_json as "projectJson",
                   created_at as "createdAt",
                   updated_at as "updatedAt"`,
        [
          project.id,
          project.name,
          project.slug,
          JSON.stringify(project),
          project.createdAt,
          project.updatedAt,
          project.workspaceId,
          ...(expectedWorkspaceManagementAuthority === undefined
            ? []
            : [expectedWorkspaceManagementAuthority.managementEpoch]),
        ],
      );
      const insertedRow = inserted.rows[0];
      const created = insertedRow
        ? projectFromPgRow(insertedRow)
        : undefined;
      if (created) return { status: "created" as const, project: created };

      // A raw concurrent writer may have won the id/slug race while this
      // transaction was waiting. Classify an exact id candidate as replay,
      // otherwise preserve the create-only conflict boundary.
      const afterIdRows = await transaction.query<PgProjectRow>(
        `select id,
                workspace_id as "workspaceId",
                name,
                slug,
                project_json as "projectJson",
                created_at as "createdAt",
                updated_at as "updatedAt"
           from takosumi_projects
          where id = $1
          limit 1`,
        [project.id],
      );
      const afterId = afterIdRows.rows[0];
      if (afterId) {
        if (afterId.workspaceId !== project.workspaceId) {
          return { status: "conflict" as const };
        }
        const persisted = projectFromPgRow(afterId);
        if (
          persisted &&
          (await stableJsonDigest(persisted)) ===
            (await stableJsonDigest(project))
        ) {
          return { status: "replayed" as const, project: persisted };
        }
        return { status: "conflict" as const };
      }
      const afterSlugRows = await transaction.query<PgProjectRow>(
        `select id,
                workspace_id as "workspaceId",
                name,
                slug,
                project_json as "projectJson",
                created_at as "createdAt",
                updated_at as "updatedAt"
           from takosumi_projects
          where workspace_id = $1
            and slug = $2
          limit 1`,
        [project.workspaceId, project.slug],
      );
      if (afterSlugRows.rows[0]) return { status: "conflict" as const };
      // A row-less insert can only have lost the persisted Workspace predicate
      // (including a missing/stale epoch); surface that as the typed admission
      // refusal rather than claiming a successful create.
      assertWorkspaceManagementAdmission(
        undefined,
        project.workspaceId,
        expectedWorkspaceManagementAuthority,
      );
      return { status: "conflict" as const };
    });
  }

  async getProject(id: string): Promise<Project | undefined> {
    return await this.#pgFirstJson<Project>(
      pgSchema.projects,
      pgSchema.projects.projectJson,
      eq(pgSchema.projects.id, id),
    );
  }

  async getProjectBySlug(
    workspaceId: string,
    slug: string,
  ): Promise<Project | undefined> {
    return await this.#pgFirstJson<Project>(
      pgSchema.projects,
      pgSchema.projects.projectJson,
      and(
        eq(pgSchema.projects.workspaceId, workspaceId),
        eq(pgSchema.projects.slug, slug),
      ),
    );
  }

  async listProjectsByWorkspace(
    workspaceId: string,
  ): Promise<readonly Project[]> {
    return await this.#pgManyJson<Project>(
      pgSchema.projects,
      pgSchema.projects.projectJson,
      {
        where: eq(pgSchema.projects.workspaceId, workspaceId),
        orderBy: [asc(pgSchema.projects.createdAt), asc(pgSchema.projects.id)],
      },
    );
  }

  // --- install_configs (§11) ------------------------------------------------

  async putInstallConfig(config: InstallConfig): Promise<InstallConfig> {
    const publicConfig = publicStoredInstallConfig(config);
    const configJson = installConfigJsonPreservingAuthority(publicConfig);
    const written = await this.#db
      .insert(pgSchema.installConfigs)
      .values({
        id: publicConfig.id,
        workspaceId: publicConfig.workspaceId ?? null,
        configJson: publicConfig,
        createdAt: publicConfig.createdAt,
        updatedAt: publicConfig.updatedAt,
      })
      .onConflictDoUpdate({
        target: pgSchema.installConfigs.id,
        set: {
          workspaceId: publicConfig.workspaceId ?? null,
          configJson,
          createdAt: publicConfig.createdAt,
          updatedAt: publicConfig.updatedAt,
        },
        // A stored private tuple pins the row to its original Workspace. An
        // ordinary config without that key retains the historical full-write
        // behavior; the SQL predicate makes the metadata-bearing decision
        // atomic with the upsert itself.
        setWhere: or(
          sql`NOT (${pgSchema.installConfigs.configJson} ? 'workspaceManagementAuthority')`,
          and(
            publicConfig.workspaceId === undefined
              ? isNull(pgSchema.installConfigs.workspaceId)
              : eq(
                  pgSchema.installConfigs.workspaceId,
                  publicConfig.workspaceId,
                ),
            sql`${pgSchema.installConfigs.configJson} ->> 'id' = ${publicConfig.id}`,
            publicConfig.workspaceId === undefined
              ? sql`${pgSchema.installConfigs.configJson} ->> 'workspaceId' IS NULL`
              : sql`${pgSchema.installConfigs.configJson} ->> 'workspaceId' = ${publicConfig.workspaceId}`,
          ),
        ),
      })
      .returning({ id: pgSchema.installConfigs.id });
    if (written.length === 0) {
      // A zero-row upsert means the private metadata fence rejected the
      // candidate (or the row disappeared between the conflict and return).
      // Never report a successful write when PostgreSQL did not publish one.
      throw new TypeError(
        "InstallConfig management authority belongs to its original Workspace",
      );
    }
    return publicConfig;
  }

  async createInstallConfigIfAbsent(
    config: InstallConfig,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<boolean> {
    const publicConfig = publicStoredInstallConfig(config);
    const workspaceId = config.workspaceId;
    if (workspaceId === undefined) {
      if (expectedWorkspaceManagementAuthority !== undefined) {
        throw new TypeError(
          "Workspace-neutral InstallConfig cannot carry Workspace management authority",
        );
      }
      const existing = await this.#db
        .select({ id: pgSchema.installConfigs.id })
        .from(pgSchema.installConfigs)
        .where(eq(pgSchema.installConfigs.id, publicConfig.id))
        .limit(1);
      if (existing[0] !== undefined) return false;
      const stored = storeInstallConfig(config);
      const rows = await this.#db
        .insert(pgSchema.installConfigs)
        .values({
          id: stored.id,
          workspaceId: null,
          configJson: stored,
          createdAt: stored.createdAt,
          updatedAt: stored.updatedAt,
        })
        .onConflictDoNothing({ target: pgSchema.installConfigs.id })
        .returning({ id: pgSchema.installConfigs.id });
      return rows.length === 1;
    }

    // Validate caller-captured authority before opening a transaction or
    // issuing any database write. The persisted Workspace row remains the
    // authority for the admission decision below.
    if (expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        workspaceId,
      );
    }

    return await this.#client.transaction(async (transaction) => {
      // Workspace is the outer lock for this create-only operation. Existing
      // config ids are read-only observations, so retries remain available
      // while management is draining; only a genuinely new row is admitted.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        workspaceId,
      );
      const current = await transaction.query<{ readonly id: string }>(
        `select id
           from takosumi_install_configs
          where id = $1
          for update`,
        [config.id],
      );
      if (current.rows[0] !== undefined) return false;

      assertWorkspaceManagementAdmission(
        management,
        workspaceId,
        expectedWorkspaceManagementAuthority,
      );
      const stored = storeInstallConfig(
        config,
        expectedWorkspaceManagementAuthority,
      );

      // Keep the admission predicate in the write itself. This protects the
      // row publication boundary if a future caller changes the lock scope,
      // and pins an optional captured epoch without introducing a sentinel.
      const expectedEpochPredicate =
        expectedWorkspaceManagementAuthority === undefined
          ? ""
          : "\n            and workspace.management_epoch = $6";
      const inserted = await transaction.query<{ readonly id: string }>(
        `insert into takosumi_install_configs
          (id, space_id, config_json, created_at, updated_at)
         select $1, workspace.id, $2::jsonb, $3, $4
           from takosumi_workspaces as workspace
          where workspace.id = $5
            and workspace.management_state = 'active'${expectedEpochPredicate}
         on conflict (id) do nothing
         returning id`,
        [
          stored.id,
          JSON.stringify(stored),
          stored.createdAt,
          stored.updatedAt,
          workspaceId,
          ...(expectedWorkspaceManagementAuthority === undefined
            ? []
            : [expectedWorkspaceManagementAuthority.managementEpoch]),
        ],
      );
      if (inserted.rows.length > 0) return true;

      // A competing raw writer may have won the id race. Classify that as an
      // ordinary existing row rather than retrying or overwriting it.
      const after = await transaction.query<{ readonly id: string }>(
        `select id
           from takosumi_install_configs
          where id = $1
          limit 1`,
        [config.id],
      );
      if (after.rows[0] !== undefined) return false;

      // No row was published and no competing id exists. This can only be a
      // failed persisted Workspace predicate (missing/stopped/stale), which
      // must remain a typed admission refusal rather than a false success.
      assertWorkspaceManagementAdmission(
        undefined,
        workspaceId,
        expectedWorkspaceManagementAuthority,
      );
      return false;
    });
  }

  async replaceUnreferencedSharedInstallConfig(
    expected: InstallConfig,
    replacement: InstallConfig,
  ): Promise<boolean> {
    const publicExpected = publicStoredInstallConfig(expected);
    const publicReplacement = publicStoredInstallConfig(replacement);
    if (
      publicReplacement.id !== publicExpected.id ||
      publicExpected.workspaceId !== undefined ||
      publicReplacement.workspaceId !== undefined
    ) {
      return false;
    }
    const referenced = this.#db
      .select({ id: pgSchema.capsules.id })
      .from(pgSchema.capsules)
      .where(eq(pgSchema.capsules.installConfigId, expected.id));
    const rows = await this.#db
      .update(pgSchema.installConfigs)
      .set({
        workspaceId: null,
        configJson: publicReplacement,
        updatedAt: publicReplacement.updatedAt,
      })
      .where(
        and(
          eq(pgSchema.installConfigs.id, publicExpected.id),
          isNull(pgSchema.installConfigs.workspaceId),
          eq(pgSchema.installConfigs.configJson, publicExpected),
          notExists(referenced),
        ),
      )
      .returning({ id: pgSchema.installConfigs.id });
    return rows.length === 1;
  }

  async getInstallConfig(id: string): Promise<InstallConfig | undefined> {
    const config = await this.#pgFirstJson<InstallConfig>(
      pgSchema.installConfigs,
      pgSchema.installConfigs.configJson,
      eq(pgSchema.installConfigs.id, id),
    );
    return config ? publicStoredInstallConfig(config) : undefined;
  }

  async getInstallConfigManagementAuthority(
    id: string,
  ): Promise<WorkspaceManagementAuthority | undefined> {
    const config = await this.#pgFirstJson<InstallConfig>(
      pgSchema.installConfigs,
      pgSchema.installConfigs.configJson,
      eq(pgSchema.installConfigs.id, id),
    );
    return config ? installConfigManagementAuthority(config) : undefined;
  }

  async getInstallConfigsByIds(
    ids: readonly string[],
  ): Promise<readonly InstallConfig[]> {
    if (ids.length === 0) return [];
    const rows = await this.#db
      .select({ json: pgSchema.installConfigs.configJson })
      .from(pgSchema.installConfigs)
      .where(inArray(pgSchema.installConfigs.id, [...new Set(ids)]));
    const byId = new Map(
      rows.map((row) => {
        const value = publicStoredInstallConfig(
          parseRow(row) as InstallConfig,
        );
        return [value.id, value] as const;
      }),
    );
    return ids
      .map((id) => byId.get(id))
      .filter((row): row is InstallConfig => row !== undefined);
  }

  async listInstallConfigs(
    workspaceId?: string,
  ): Promise<readonly InstallConfig[]> {
    const configs = await this.#pgManyJson<InstallConfig>(
      pgSchema.installConfigs,
      pgSchema.installConfigs.configJson,
      {
        where:
          workspaceId === undefined
            ? undefined
            : eq(pgSchema.installConfigs.workspaceId, workspaceId),
        orderBy: [
          asc(pgSchema.installConfigs.createdAt),
          asc(pgSchema.installConfigs.id),
        ],
      },
    );
    return configs.map(publicStoredInstallConfig);
  }

  async listSharedInstallConfigs(): Promise<readonly InstallConfig[]> {
    const configs = await this.#pgManyJson<InstallConfig>(
      pgSchema.installConfigs,
      pgSchema.installConfigs.configJson,
      {
        where: isNull(pgSchema.installConfigs.workspaceId),
        orderBy: [
          asc(pgSchema.installConfigs.createdAt),
          asc(pgSchema.installConfigs.id),
        ],
      },
    );
    return configs.map(publicStoredInstallConfig);
  }

  async listInstallConfigsPage(
    workspaceId: string,
    params: PageParams,
  ): Promise<Page<InstallConfig>> {
    return await this.#listExactInstallConfigScopePage(
      eq(pgSchema.installConfigs.workspaceId, workspaceId),
      params,
    );
  }

  async listSharedInstallConfigsPage(
    params: PageParams,
  ): Promise<Page<InstallConfig>> {
    return await this.#listExactInstallConfigScopePage(
      isNull(pgSchema.installConfigs.workspaceId),
      params,
    );
  }

  async #listExactInstallConfigScopePage(
    baseWhere: SQL,
    params: PageParams,
  ): Promise<Page<InstallConfig>> {
    const limit = clampPageLimit(params.limit);
    const rows = await this.#pgManyJson<InstallConfig>(
      pgSchema.installConfigs,
      pgSchema.installConfigs.configJson,
      {
        where: pgKeysetWhere(
          baseWhere,
          pgSchema.installConfigs.createdAt,
          pgSchema.installConfigs.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [
          asc(pgSchema.installConfigs.createdAt),
          asc(pgSchema.installConfigs.id),
        ],
        limit: limit + 1,
      },
    );
    return pageFromProbe(rows.map(publicStoredInstallConfig), limit);
  }

  // --- Capsules (§5 / §27, active UNIQUE(project_id, name, environment)) ---

  async putCapsule(capsule: Capsule): Promise<Capsule> {
    const values = capsuleValues(capsule);
    await this.#db
      .insert(pgSchema.capsules)
      .values(values)
      .onConflictDoUpdate({
        target: pgSchema.capsules.id,
        set: {
          workspaceId: values.workspaceId,
          projectId: values.projectId,
          name: values.name,
          environment: values.environment,
          sourceId: values.sourceId,
          installConfigId: values.installConfigId,
          currentStateVersionId: values.currentStateVersionId,
          status: values.status,
          capsuleJson: values.capsuleJson,
          createdAt: values.createdAt,
          updatedAt: values.updatedAt,
        },
      });
    return capsuleWithoutOwnership(normalizeCapsuleRecord(capsule));
  }

  async createCapsuleInitialAuthority(
    input: CapsuleInitialAuthorityInput,
  ): Promise<CapsuleInitialAuthorityResult> {
    const capsule = capsuleWithoutOwnership(normalizeCapsuleRecord(input.capsule));
    const ownership = input.initialOwnership;
    if (ownership && ownership.capsuleId !== capsule.id) return { status: "conflict" };
    if (input.expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        input.expectedWorkspaceManagementAuthority,
        capsule.workspaceId,
      );
    }
    const binding = input.providerBindingSet;
    const installConfig = publicStoredInstallConfig(input.installConfig);
    if (
      installConfig.id !== capsule.installConfigId ||
      installConfig.workspaceId !== capsule.workspaceId ||
      binding.workspaceId !== capsule.workspaceId ||
      binding.capsuleId !== capsule.id ||
      binding.environment !== capsule.environment
    ) {
      return { status: "conflict" };
    }
    return await this.#client.transaction(async (transaction) => {
      const db = this.#drizzleForClient(transaction);
      // Workspace is the outer lock for this multi-row create. Existing exact
      // rows are idempotent reads and may be adopted while draining; a new
      // authority unit is admitted only after this persisted row is locked.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        capsule.workspaceId,
      );
      // Keep Workspace -> Source -> Capsule-table lock order. The Source row
      // cannot be rebound by another writer while the initial unit is made.
      const sourceRows = await transaction.query<PgStoredSourceRow>(
        `select id, space_id as "workspaceId", status,
                source_json as "sourceJson", created_at as "createdAt",
                updated_at as "updatedAt"
           from takosumi_sources where id = $1 for update`,
        [capsule.sourceId],
      );
      const sourceRow = sourceRows.rows[0];
      const source = sourceRow ? sourceFromPgRow(sourceRow) : undefined;
      // Initial authority is rare and must be one exact create-or-replay CAS.
      // Serialize every candidate across the three tables so two concurrent
      // first-install requests cannot both observe absence and turn a unique
      // constraint into an indeterminate transport-style failure.
      await transaction.query(
        `lock table takosumi_install_configs,
                    takosumi_capsules,
                    takosumi_provider_env_binding_sets
           in share row exclusive mode`,
      );
      const [configRows, capsuleRows, bindingRows] = await Promise.all([
        db
          .select({ json: pgSchema.installConfigs.configJson })
          .from(pgSchema.installConfigs)
          .where(eq(pgSchema.installConfigs.id, input.installConfig.id))
          .limit(1),
        db
          .select({
            json: pgSchema.capsules.capsuleJson,
            epoch: pgSchema.capsules.executionAuthorityEpoch,
          })
          .from(pgSchema.capsules)
          .where(eq(pgSchema.capsules.id, capsule.id))
          .limit(1),
        db
          .select({ json: pgSchema.providerBindingSets.profileJson })
          .from(pgSchema.providerBindingSets)
          .where(
            or(
              eq(pgSchema.providerBindingSets.id, binding.id),
              and(
                eq(pgSchema.providerBindingSets.capsuleId, capsule.id),
                eq(
                  pgSchema.providerBindingSets.environment,
                  capsule.environment,
                ),
              ),
            ),
          ),
      ]);
      const bindingRow = bindingRows.find((row) => {
        const candidate = parseJson(row.json) as ProviderBindingSet;
        return candidate.id === binding.id;
      });
      const bindingSlotRow = bindingRows.find((row) => {
        const candidate = parseJson(row.json) as ProviderBindingSet;
        return candidate.capsuleId === capsule.id &&
          candidate.environment === capsule.environment;
      });
      if (
        configRows[0] ||
        capsuleRows[0] ||
        bindingRow ||
        bindingSlotRow
      ) {
        if (
          !configRows[0] ||
          !capsuleRows[0] ||
          !bindingRow ||
          bindingSlotRow !== bindingRow
        ) {
          return { status: "conflict" as const };
        }
        const [configDigest, capsuleDigest, bindingDigest] = await Promise.all([
          stableJsonDigest(
            publicStoredInstallConfig(parseJson(configRows[0].json) as InstallConfig),
          ),
          stableJsonDigest(
            capsuleWithScopeRef(
              capsuleWithoutOwnership(normalizeCapsuleRecord(parseJson(capsuleRows[0].json) as Capsule)),
            ),
          ),
          stableJsonDigest(parseJson(bindingRow.json)),
        ]);
        const [expectedConfig, expectedCapsule, expectedBinding] =
          await Promise.all([
            stableJsonDigest(installConfig),
            stableJsonDigest(capsuleWithScopeRef(capsule)),
            stableJsonDigest(binding),
          ]);
        return capsuleRows[0].epoch === 1 &&
            configDigest === expectedConfig &&
            capsuleDigest === expectedCapsule &&
            bindingDigest === expectedBinding
          ? { status: "replayed" as const, capsule }
          : { status: "conflict" as const };
      }
      // Exact replay above is an observation-only read even if the Source was
      // later removed or another Capsule now references its historical id.
      if (!source || source.workspaceId !== capsule.workspaceId ||
        source.status !== "active" || source.retiringAt !== undefined) {
        assertWorkspaceManagementAdmission(
          management,
          capsule.workspaceId,
          input.expectedWorkspaceManagementAuthority,
        );
        return { status: "conflict" as const };
      }
      const otherReference = await transaction.query<{ readonly id: string }>(
        `select id from takosumi_capsules
          where space_id = $3 and id <> $1
            and (source_id = $2 or installation_json ->> 'sourceId' = $2)
          limit 1`,
        [capsule.id, capsule.sourceId, capsule.workspaceId],
      );
      if (source.ownerCapsuleId !== undefined && source.ownerCapsuleId !== capsule.id ||
        otherReference.rows.length > 0) {
        return { status: "source_owned_by_another_app" as const };
      }
      const duplicate = await db
        .select({ id: pgSchema.capsules.id })
        .from(pgSchema.capsules)
        .where(
          and(
            eq(pgSchema.capsules.projectId, capsule.projectId),
            eq(pgSchema.capsules.name, capsule.name),
            eq(pgSchema.capsules.environment, capsule.environment),
            ne(pgSchema.capsules.status, "destroyed"),
          ),
        )
        .limit(1);
      if (duplicate[0]) return { status: "conflict" as const };
      assertWorkspaceManagementAdmission(
        management,
        capsule.workspaceId,
        input.expectedWorkspaceManagementAuthority,
      );
      if (source.ownerCapsuleId === undefined) {
        const claimed = await transaction.query<{ readonly id: string }>(
          `update takosumi_sources
              set source_json = jsonb_set(source_json, '{ownerCapsuleId}', to_jsonb($1::text), true)
            where id = $2 and space_id = $3 and source_json = $4::jsonb
              and source_json ->> 'ownerCapsuleId' is null
              and status = 'active' and source_json ->> 'retiringAt' is null
              and not exists (
                select 1 from takosumi_capsules as other
                 where other.space_id = $3 and other.id <> $1
                   and (other.source_id = $2 or other.installation_json ->> 'sourceId' = $2)
              )
          returning id`,
          [capsule.id, capsule.sourceId, capsule.workspaceId, JSON.stringify(source)],
        );
        if (claimed.rows.length !== 1) {
          return { status: "source_owned_by_another_app" as const };
        }
      }
      await db.insert(pgSchema.installConfigs).values({
        id: installConfig.id,
        workspaceId: installConfig.workspaceId ?? null,
        configJson: installConfig,
        createdAt: installConfig.createdAt,
        updatedAt: installConfig.updatedAt,
      });
      await db.insert(pgSchema.capsules).values(capsuleValues(capsule));
      await this.#initializeCapsulePhysicalOwner(ownership, capsule.slug, transaction);
      if (ownership) {
        await transaction.query(
          `insert into takosumi_capsule_members
             (capsule_id, account_id, status, added_by, created_at, updated_at)
           select $1, member.account_id, 'active', $2, $3, $3
             from takosumi_workspace_members as member
            where member.workspace_id=$4 and member.status='active'
              and member.account_id<>$2
              and member.member_json ->> 'status'='active'
              and member.member_json ->> 'workspaceId'=member.workspace_id
              and member.member_json ->> 'accountId'=member.account_id
              and (member.member_json -> 'roles' ? 'owner' or member.member_json -> 'roles' ? 'admin')
              -- Only for an app owned by the Workspace's owner (TASK-0118 P9.1-c).
              and exists (select 1 from takosumi_workspaces as workspace
                           where workspace.id=$4 and workspace.owner_user_id=$2)
           on conflict (capsule_id, account_id) do nothing`,
          [capsule.id, ownership.ownerAccountId, capsule.createdAt, capsule.workspaceId],
        );
      }
      await db.insert(pgSchema.providerBindingSets).values({
        id: binding.id,
        workspaceId: binding.workspaceId,
        capsuleId: binding.capsuleId,
        environment: binding.environment,
        profileJson: binding,
        createdAt: binding.createdAt,
        updatedAt: binding.updatedAt,
      });
      return { status: "created" as const, capsule };
    });
  }

  async resolveCapsuleExecutionAuthority(
    workspaceId: string,
    capsuleId: string,
  ): Promise<CapsuleExecutionAuthority | undefined> {
    const latestSafety = this.#db
      .select({ json: pgSchema.runs.runJson })
      .from(pgSchema.runs)
      .where(pgRuntimeSafetyCandidateWhere(capsuleId))
      .orderBy(
        desc(pgRunRuntimeSafetyInFlightOrder()),
        desc(pgRunRuntimeSafetyEffectAtMillisOrder()),
        desc(pgRunRuntimeSafetyRiskOrder()),
        desc(pgSchema.runs.id),
      )
      .limit(1)
      .as("latest_capsule_runtime_safety");
    const rows = await this.#db
      .select({
        epoch: pgSchema.capsules.executionAuthorityEpoch,
        safetyJson: latestSafety.json,
      })
      .from(pgSchema.capsules)
      .leftJoin(latestSafety, sql`true`)
      .where(
        and(
          eq(pgSchema.capsules.id, capsuleId),
          eq(pgSchema.capsules.workspaceId, workspaceId),
          ne(pgSchema.capsules.status, "destroyed"),
        ),
      )
      .limit(1);
    const row = rows[0];
    if (row === undefined) return undefined;
    const safety =
      row.safetyJson === null
        ? undefined
        : capsuleRuntimeSafetyFromRun(
            parseJson(row.safetyJson) as ApplyRun | Run,
          );
    return safety !== undefined && safety.phase !== "safe"
      ? undefined
      : {
          workspaceId,
          capsuleId,
          executionAuthorityEpoch: row.epoch,
        };
  }

  async resolveCapsuleExecutionAuthorities(
    inputs: readonly CapsuleExecutionAuthorityInput[],
  ): Promise<readonly (CapsuleExecutionAuthority | undefined)[]> {
    if (inputs.length === 0) return [];
    const rows = await this.#client.query<{
      readonly request_index: number | string;
      readonly epoch: number | string | null;
      readonly safety_json: unknown | null;
    }>(PG_CAPSULE_EXECUTION_AUTHORITY_BATCH_SQL, [JSON.stringify(inputs)]);
    const resolved: (CapsuleExecutionAuthority | undefined)[] = inputs.map(
      () => undefined,
    );
    for (const row of rows.rows) {
      const index = Number(row.request_index);
      const input = inputs[index];
      if (!Number.isSafeInteger(index) || index < 0 || input === undefined) {
        throw new Error(
          "Postgres Capsule execution-authority batch index is invalid",
        );
      }
      if (row.epoch === null) continue;
      const safety =
        row.safety_json === null
          ? undefined
          : capsuleRuntimeSafetyFromRun(
              parseJson(row.safety_json) as ApplyRun | Run,
            );
      if (safety !== undefined && safety.phase !== "safe") continue;
      resolved[index] = {
        workspaceId: input.workspaceId,
        capsuleId: input.capsuleId,
        executionAuthorityEpoch: Number(row.epoch),
      };
    }
    return resolved;
  }

  async getCapsuleExecutionAuthorityEpoch(
    capsuleId: string,
  ): Promise<number | undefined> {
    const rows = await this.#db
      .select({ epoch: pgSchema.capsules.executionAuthorityEpoch })
      .from(pgSchema.capsules)
      .where(eq(pgSchema.capsules.id, capsuleId))
      .limit(1);
    return rows[0]?.epoch;
  }

  async rebindCapsuleInstallConfig(
    input: CapsuleInstallConfigRebindInput,
  ): Promise<CapsuleInstallConfigRebindResult> {
    const expectedManagementAuthority = input.expectedWorkspaceManagementAuthority
      ? { ...input.expectedWorkspaceManagementAuthority }
      : undefined;
    // Validate the shape before opening a transaction, then validate the
    // captured owner again against the Capsule's persisted Workspace below.
    // The current Workspace row is the authority for admission; callers must
    // not refresh a stale captured epoch here.
    if (expectedManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        expectedManagementAuthority,
        expectedManagementAuthority.workspaceId,
      );
    }
    return await this.#client.transaction(async (transaction) => {
      const db = this.#drizzleForClient(transaction);
      const bindingReplacement = input.providerBindingSetReplacement;
      const capsuleRows = await db
        .select({
          json: pgSchema.capsules.capsuleJson,
          epoch: pgSchema.capsules.executionAuthorityEpoch,
          workspaceId: pgSchema.capsules.workspaceId,
        })
        .from(pgSchema.capsules)
        .where(eq(pgSchema.capsules.id, input.capsuleId))
        .limit(1);
      const capsuleRow = capsuleRows[0];
      if (!capsuleRow) return { status: "not_found" as const };
      const capsule = normalizeCapsuleRecord(
        parseJson(capsuleRow.json) as Capsule,
      );
      if (expectedManagementAuthority !== undefined) {
        assertWorkspaceManagementAuthorityInput(
          expectedManagementAuthority,
          capsuleRow.workspaceId,
        );
      }
      // Workspace is the outer lock for this authority transition. No
      // Capsule, BindingSet, InstallConfig, or intent row is locked before it;
      // this preserves the lock order used by the other guarded writers.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        capsuleRow.workspaceId,
      );
      // ProviderBindingSet writers take ROW EXCLUSIVE table locks. This
      // stronger, replacement-only lock makes both an existing row and exact
      // absence stable through the digest check and atomic transition, after
      // the Workspace lock above (avoiding lock inversion).
      if (bindingReplacement) {
        await transaction.query(
          "lock table takosumi_provider_env_binding_sets in share row exclusive mode",
        );
      }
      const bindingRows = bindingReplacement
        ? await transaction.query<{
            readonly id: string;
            readonly capsule_id: string;
            readonly environment: string;
            readonly json: unknown;
          }>(
            `select id,
                    installation_id as capsule_id,
                    environment,
                    profile_json as json
               from takosumi_provider_env_binding_sets
              where (installation_id = $1 and environment = $2)
                 or id = $3
              order by id
              for update`,
            [
              capsule.id,
              capsule.environment,
              bindingReplacement.target.id,
            ],
          )
        : undefined;
      const currentBindingRow = bindingRows?.rows.find(
        (row) =>
          row.capsule_id === capsule.id &&
          row.environment === capsule.environment,
      );
      const currentBindingSet = currentBindingRow
        ? (parseJson(currentBindingRow.json) as ProviderBindingSet)
        : undefined;
      const targetBindingIdRow = bindingRows?.rows.find(
        (row) => row.id === bindingReplacement?.target.id,
      );
      // Lock current and target in stable id order through the Capsule CAS.
      // InstallConfig patching takes a conflicting UPDATE lock, so a patch
      // either wins before these digest checks or waits until rebind commits.
      const configRows = await transaction.query<{
        readonly id: string;
        readonly json: unknown;
      }>(
        `select id, config_json as json
           from takosumi_install_configs
          where id = $1 or id = $2
          order by id
          for share`,
        [capsule.installConfigId, input.targetInstallConfigId],
      );
      const storedConfigsById = new Map<string, StoredInstallConfig>(
        configRows.rows.map((row) => [
          row.id,
          parseJson(row.json) as StoredInstallConfig,
        ]),
      );
      const configsById = new Map<string, InstallConfig>(
        [...storedConfigsById.entries()].map(([id, config]) => [
          id,
          publicStoredInstallConfig(config),
        ] as const),
      );
      const targetStoredConfig = storedConfigsById.get(
        input.targetInstallConfigId,
      );
      const targetConfig = configsById.get(input.targetInstallConfigId);
      const recoveryProof = input.expected.committedPostApplyRecovery;
      if (
        !targetConfig ||
        (await stableJsonDigest(targetConfig)) !==
          input.expected.targetInstallConfigDigest ||
        !exactRecoveryProofsEqual(
          targetConfig.internal?.reAdoption?.committedPostApplyRecovery,
          recoveryProof,
        ) ||
        (bindingReplacement !== undefined &&
          ((await stableJsonDigest(bindingReplacement.target)) !==
              bindingReplacement.targetDigest ||
            !providerBindingSetTargetsCapsule(
              bindingReplacement.target,
              capsule,
            ) ||
            (targetBindingIdRow !== undefined &&
              targetBindingIdRow !== currentBindingRow)))
      ) {
        return { status: "conflict" as const, capsule };
      }
      if (capsule.installConfigId === input.targetInstallConfigId) {
        return bindingReplacement === undefined ||
            (currentBindingSet !== undefined &&
              (await stableJsonDigest(currentBindingSet)) ===
                bindingReplacement.targetDigest)
          ? { status: "replayed" as const, capsule }
          : { status: "conflict" as const, capsule };
      }
      // A successor carrying a re-adoption receipt is admitted only against
      // the private authority captured when that exact row was created. A
      // malformed or missing receipt is fail-closed; exact completed replays
      // above intentionally remain read-only while draining.
      const targetRequiresManagementAuthority = targetStoredConfig !== undefined
        ? installConfigRequiresManagementAuthority(targetStoredConfig)
        : targetConfig !== undefined &&
          installConfigRequiresManagementAuthority(targetConfig);
      const originalAuthority = targetStoredConfig === undefined
        ? undefined
        : installConfigManagementAuthority(targetStoredConfig);
      if (targetRequiresManagementAuthority) {
        if (originalAuthority === undefined) {
          throw new WorkspaceManagementAdmissionConflictError(
            capsuleRow.workspaceId,
          );
        }
        if (expectedManagementAuthority !== undefined) {
          assertWorkspaceManagementAdmission(
            originalAuthority,
            capsuleRow.workspaceId,
            expectedManagementAuthority,
          );
        }
        assertWorkspaceManagementAdmission(
          management,
          capsuleRow.workspaceId,
          originalAuthority,
        );
      } else {
        assertWorkspaceManagementAdmission(
          management,
          capsuleRow.workspaceId,
          expectedManagementAuthority,
        );
      }
      const currentStoredConfig = storedConfigsById.get(
        capsule.installConfigId,
      );
      const currentConfig = configsById.get(capsule.installConfigId) as
        | InstallConfig
        | undefined;
      if (
        !currentConfig ||
        capsule.installConfigId !== input.expected.installConfigId ||
        (await stableJsonDigest(currentConfig)) !==
          input.expected.installConfigDigest ||
        (bindingReplacement !== undefined &&
          ((currentBindingSet !== undefined &&
              !providerBindingSetTargetsCapsule(currentBindingSet, capsule)) ||
            (await providerBindingSetAuthorityDigest(currentBindingSet)) !==
              bindingReplacement.expectedCurrentAuthorityDigest)) ||
        capsule.currentStateGeneration !==
          input.expected.currentStateGeneration ||
        capsule.currentStateVersionId !==
          input.expected.currentStateVersionId ||
        capsule.status !== input.expected.status ||
        capsuleRow.epoch !== input.expected.executionAuthorityEpoch
      ) {
        return { status: "conflict" as const, capsule };
      }
      const safetyRows = await db
        .select({ id: pgSchema.runs.id, json: pgSchema.runs.runJson })
        .from(pgSchema.runs)
        .where(pgRuntimeSafetyCandidateWhere(input.capsuleId))
        .orderBy(
          desc(pgRunRuntimeSafetyInFlightOrder()),
          desc(pgRunRuntimeSafetyEffectAtMillisOrder()),
          desc(pgRunRuntimeSafetyRiskOrder()),
          desc(pgSchema.runs.id),
        )
        .limit(1);
      const safetyCandidate = safetyRows[0]
        ? (parseRow(safetyRows[0]) as ApplyRun | Run)
        : undefined;
      const runtimeSafety = safetyCandidate
        ? capsuleRuntimeSafetyFromRun(safetyCandidate)
        : undefined;
      const recoveryRows = recoveryProof &&
          safetyCandidate &&
          isApplyRunRecord(safetyCandidate) &&
          safetyCandidate.id === recoveryProof.failedApplyRunId
        ? await pgCommittedPostApplyRecoveryRows(
            db,
            safetyCandidate,
            recoveryProof,
          )
        : undefined;
      const committedRecoveryMatches = Boolean(
        recoveryProof &&
          recoveryRows &&
          (await committedPostApplyRecoveryProofMatches(
            recoveryProof,
            capsule,
            recoveryRows,
          )),
      );
      const runtimeSafetyPermitsRebind = recoveryProof === undefined
        ? runtimeSafety === undefined || runtimeSafety.phase === "safe"
        : runtimeSafety?.phase === "unknown" &&
          runtimeSafety.runType === "apply" &&
          runtimeSafety.runId === recoveryProof.failedApplyRunId &&
          committedRecoveryMatches;
      if (!runtimeSafetyPermitsRebind) {
        return { status: "busy" as const, capsule };
      }
      const blocking = db
        .select({ id: pgSchema.runs.id })
        .from(pgSchema.runs)
        .where(pgCapsuleInstallConfigRebindBlocked(
          input.capsuleId,
          input.expected.executionAuthorityEpoch,
        ));
      const currentConfigFence = db
        .select({ id: pgSchema.installConfigs.id })
        .from(pgSchema.installConfigs)
        .where(
          and(
            eq(pgSchema.installConfigs.id, input.expected.installConfigId),
            currentStoredConfig === undefined
              ? sql`false`
              : eq(
                  pgSchema.installConfigs.configJson,
                  currentStoredConfig,
                ),
          ),
        );
      const targetConfigFence = db
        .select({ id: pgSchema.installConfigs.id })
        .from(pgSchema.installConfigs)
        .where(
          and(
            eq(
              pgSchema.installConfigs.id,
              input.targetInstallConfigId,
            ),
            targetStoredConfig === undefined
              ? sql`false`
              : eq(
                  pgSchema.installConfigs.configJson,
                  targetStoredConfig,
                ),
          ),
        );
      const bindingSetAuthorityFence = bindingReplacement === undefined
        ? sql`true`
        : currentBindingRow && currentBindingSet
        ? exists(
            db
              .select({ id: pgSchema.providerBindingSets.id })
              .from(pgSchema.providerBindingSets)
              .where(
                and(
                  eq(pgSchema.providerBindingSets.id, currentBindingRow.id),
                  eq(
                    pgSchema.providerBindingSets.workspaceId,
                    capsule.workspaceId,
                  ),
                  eq(pgSchema.providerBindingSets.capsuleId, capsule.id),
                  eq(
                    pgSchema.providerBindingSets.environment,
                    capsule.environment,
                  ),
                  eq(
                    pgSchema.providerBindingSets.profileJson,
                    currentBindingSet,
                  ),
                ),
              ),
          )
        : notExists(
            db
              .select({ id: pgSchema.providerBindingSets.id })
              .from(pgSchema.providerBindingSets)
              .where(
                and(
                  eq(pgSchema.providerBindingSets.capsuleId, capsule.id),
                  eq(
                    pgSchema.providerBindingSets.environment,
                    capsule.environment,
                  ),
                ),
              ),
          );
      const targetBindingIdAvailableFence = bindingReplacement === undefined
        ? sql`true`
        : currentBindingRow?.id === bindingReplacement.target.id
        ? bindingSetAuthorityFence
        : notExists(
            db
              .select({ id: pgSchema.providerBindingSets.id })
              .from(pgSchema.providerBindingSets)
              .where(
                eq(
                  pgSchema.providerBindingSets.id,
                  bindingReplacement.target.id,
                ),
              ),
          );
      const updated = normalizeCapsuleRecord({
        ...capsule,
        installConfigId: input.targetInstallConfigId,
        updatedAt: input.updatedAt,
      });
      const runtimeSafetyFence = recoveryRows
        ? pgCapsuleCommittedPostApplyRecoveryFence(
            db,
            input.capsuleId,
            recoveryRows,
          )
        : pgCapsuleRuntimeSafetySafeOrAbsent(input.capsuleId);
      const rows = await db
        .update(pgSchema.capsules)
        .set({
          installConfigId: updated.installConfigId,
          capsuleJson: capsuleWithoutOwnership(updated),
          updatedAt: updated.updatedAt,
          executionAuthorityEpoch: sql`${pgSchema.capsules.executionAuthorityEpoch} + 1`,
        })
        .where(
          and(
            eq(pgSchema.capsules.id, input.capsuleId),
            eq(pgSchema.capsules.workspaceId, capsuleRow.workspaceId),
            // The replacement record is derived from this exact observed
            // JSON. Fence the whole record so a concurrent non-authority
            // patch cannot be erased by the stale whole-JSON write below.
            // updated_at is ordinary audit time and is not a revision.
            eq(pgSchema.capsules.capsuleJson, capsule),
            eq(
              pgSchema.capsules.installConfigId,
              input.expected.installConfigId,
            ),
            input.expected.currentStateVersionId === undefined
              ? isNull(pgSchema.capsules.currentStateVersionId)
              : eq(
                  pgSchema.capsules.currentStateVersionId,
                  input.expected.currentStateVersionId,
                ),
            eq(pgSchema.capsules.status, input.expected.status),
            eq(
              pgSchema.capsules.executionAuthorityEpoch,
              input.expected.executionAuthorityEpoch,
            ),
            sql`(${pgSchema.capsules.capsuleJson} ->> 'currentStateGeneration')::integer = ${input.expected.currentStateGeneration}`,
            // Also require the row to still exist. The shared lock above makes
            // this exact JSON fence part of the same authority transition.
            exists(currentConfigFence),
            exists(targetConfigFence),
            bindingSetAuthorityFence,
            targetBindingIdAvailableFence,
            runtimeSafetyFence,
            notExists(blocking),
          ),
        )
        .returning({ json: pgSchema.capsules.capsuleJson });
      if (rows[0]) {
        if (bindingReplacement) {
          const bindingTable = pgSchema.providerBindingSets;
          await db
            .delete(bindingTable)
            .where(
              and(
                eq(bindingTable.capsuleId, input.capsuleId),
                eq(bindingTable.environment, capsule.environment),
              ),
            );
          const targetBindingSet = bindingReplacement.target;
          await db.insert(bindingTable).values({
            id: targetBindingSet.id,
            workspaceId: targetBindingSet.workspaceId,
            capsuleId: targetBindingSet.capsuleId,
            environment: targetBindingSet.environment,
            profileJson: targetBindingSet,
            createdAt: targetBindingSet.createdAt,
            updatedAt: targetBindingSet.updatedAt,
          });
        }
        const intentTable =
          pgSchema.capsuleInterfaceMaterializationIntents;
        await db
          .update(intentTable)
          .set({
            status: "completed",
            leaseToken: null,
            leaseExpiresAt: null,
            errorJson: null,
            receiptJson: sql`jsonb_build_object(
              'disposition', 'superseded_before_materialization',
              'blueprintsDigest', ${intentTable.blueprintsDigest},
              'completedAt', ${input.updatedAt}::text
            )`,
            updatedAt: input.updatedAt,
            completedAt: input.updatedAt,
            deadLetteredAt: null,
          })
          .where(
            and(
              eq(intentTable.capsuleId, input.capsuleId),
              inArray(intentTable.status, ["pending", "dead_letter"]),
            ),
          );
        return {
          status: "updated" as const,
          capsule: normalizeCapsuleRecord(parseRow(rows[0]) as Capsule),
        };
      }
      const currentRows = await db
        .select({ json: pgSchema.capsules.capsuleJson })
        .from(pgSchema.capsules)
        .where(eq(pgSchema.capsules.id, input.capsuleId))
        .limit(1);
      const current = normalizeOptionalCapsuleRecord(
        parseRow(currentRows[0]) as Capsule | undefined,
      );
      if (!current) return { status: "not_found" as const };
      if (current.installConfigId === input.targetInstallConfigId) {
        return bindingReplacement === undefined ||
            (currentBindingSet !== undefined &&
              (await stableJsonDigest(currentBindingSet)) ===
                bindingReplacement.targetDigest)
          ? { status: "replayed" as const, capsule: current }
          : { status: "conflict" as const, capsule: current };
      }
      const busyRows = await db
        .select({ id: pgSchema.runs.id })
        .from(pgSchema.runs)
        .where(pgCapsuleInstallConfigRebindBlocked(
          input.capsuleId,
          input.expected.executionAuthorityEpoch,
        ))
        .limit(1);
      const currentSafetyRows = await db
        .select({ id: pgSchema.runs.id, json: pgSchema.runs.runJson })
        .from(pgSchema.runs)
        .where(pgRuntimeSafetyCandidateWhere(input.capsuleId))
        .orderBy(
          desc(pgRunRuntimeSafetyInFlightOrder()),
          desc(pgRunRuntimeSafetyEffectAtMillisOrder()),
          desc(pgRunRuntimeSafetyRiskOrder()),
          desc(pgSchema.runs.id),
        )
        .limit(1);
      const currentSafetyCandidate = currentSafetyRows[0]
        ? (parseRow(currentSafetyRows[0]) as ApplyRun | Run)
        : undefined;
      const currentSafety = currentSafetyCandidate
        ? capsuleRuntimeSafetyFromRun(currentSafetyCandidate)
        : undefined;
      const currentRecoveryRows = recoveryProof &&
          currentSafetyCandidate &&
          isApplyRunRecord(currentSafetyCandidate) &&
          currentSafetyCandidate.id === recoveryProof.failedApplyRunId
        ? await pgCommittedPostApplyRecoveryRows(
            db,
            currentSafetyCandidate,
            recoveryProof,
          )
        : undefined;
      const currentRecoveryMatches = Boolean(
        recoveryProof &&
          currentRecoveryRows &&
          (await committedPostApplyRecoveryProofMatches(
            recoveryProof,
            current,
            currentRecoveryRows,
          )),
      );
      return {
        status: busyRows.length > 0 ||
            (recoveryProof === undefined
              ? currentSafety !== undefined && currentSafety.phase !== "safe"
              : !currentRecoveryMatches)
          ? ("busy" as const)
          : ("conflict" as const),
        capsule: current,
      };
    });
  }

  async getCapsule(id: string): Promise<Capsule | undefined> {
    const rows = await this.#db
      .select({ json: pgSchema.capsules.capsuleJson })
      .from(pgSchema.capsules)
      .where(eq(pgSchema.capsules.id, id))
      .limit(1);
    return normalizeOptionalCapsuleRecord(parseRow(rows[0]) as Capsule | undefined);
  }

  async getCapsuleStorageRoot(capsuleId: string): Promise<string | undefined> {
    const result = await this.#client.query<{
      readonly workspace_id: string;
      readonly scope_type: string | null;
      readonly scope_text: string | null;
      readonly storage_root: string | null;
    }>(
      `select space_id as workspace_id,
              jsonb_typeof(installation_json->'scopeRef') as scope_type,
              installation_json->>'scopeRef' as scope_text,
              storage_root
         from takosumi_capsules where id=$1`,
      [capsuleId],
    );
    const row = result.rows[0];
    if (!row) return undefined;
    if (row.storage_root !== null) return row.storage_root;
    // The legacy root of a row without a persisted one was written under the
    // Capsule's frozen scope, never its live Workspace id. Validated exactly
    // as the memory and D1 stores do: an absent key falls back to the
    // Workspace id; JSON null, a number, a boolean or a structure is invalid
    // (`->>` alone would coerce it to text or read null as absent).
    const scopeRef: unknown = row.scope_type === null
      ? undefined
      : row.scope_type === "string"
        ? row.scope_text
        : { type: row.scope_type };
    return `workspaces/${capsuleScopeRef({
      workspaceId: row.workspace_id,
      scopeRef: scopeRef as string | undefined,
    })}/capsules/${capsuleId}`;
  }

  async getCapsulesByIds(ids: readonly string[]): Promise<readonly Capsule[]> {
    if (ids.length === 0) return [];
    const rows = await this.#db
      .select({ json: pgSchema.capsules.capsuleJson })
      .from(pgSchema.capsules)
      .where(inArray(pgSchema.capsules.id, [...new Set(ids)]));
    const byId = new Map(
      rows.map((row) => {
        const value = normalizeCapsuleRecord(parseRow(row) as Capsule);
        return [value.id, value] as const;
      }),
    );
    return ids
      .map((id) => byId.get(id))
      .filter((row): row is Capsule => row !== undefined);
  }

  async getCapsuleByName(
    projectId: string,
    name: string,
    environment: string,
  ): Promise<Capsule | undefined> {
    const rows = await this.#db
      .select({ json: pgSchema.capsules.capsuleJson })
      .from(pgSchema.capsules)
      .where(
        and(
          eq(pgSchema.capsules.projectId, projectId),
          eq(pgSchema.capsules.name, name),
          eq(pgSchema.capsules.environment, environment),
          ne(pgSchema.capsules.status, "destroyed"),
        ),
      )
      .limit(1);
    return normalizeOptionalCapsuleRecord(parseRow(rows[0]) as Capsule | undefined);
  }

  async listDueCapsuleUninstalls(input: {
    readonly now: string;
    readonly limit: number;
  }): Promise<readonly Capsule[]> {
    const scheduledDestroyAt =
      sql`${pgSchema.capsules.capsuleJson} -> 'uninstall' ->> 'scheduledDestroyAt'`;
    const nextAttemptAt = sql`coalesce(${pgSchema.capsules.capsuleJson} -> 'uninstall' ->> 'lastFinalizeAttemptAt', ${scheduledDestroyAt})`;
    const rows = await this.#pgManyJson<Capsule>(
      pgSchema.capsules,
      pgSchema.capsules.capsuleJson,
      {
        where: and(
          eq(pgSchema.capsules.status, "uninstalled"),
          sql`${scheduledDestroyAt} <= ${input.now}`,
          sql`${pgSchema.capsules.capsuleJson} -> 'uninstall' -> 'blockedReason' IS NULL`,
          exists(
            this.#db
              .select({ one: sql`1` })
              .from(pgSchema.workspaces)
              .where(
                and(
                  eq(pgSchema.workspaces.id, pgSchema.capsules.workspaceId),
                  eq(pgSchema.workspaces.managementState, "active"),
                ),
              ),
          ),
        ),
        orderBy: [nextAttemptAt, asc(pgSchema.capsules.id)],
        limit: Math.max(0, input.limit),
      },
    );
    return rows.map(normalizeCapsuleRecord);
  }

  async listCapsulesForSource(workspaceId: string, sourceId: string): Promise<readonly Capsule[]> {
    const rows = await this.#db.select({ json: pgSchema.capsules.capsuleJson })
      .from(pgSchema.capsules)
      .where(and(eq(pgSchema.capsules.workspaceId, workspaceId), eq(pgSchema.capsules.sourceId, sourceId)))
      .orderBy(asc(pgSchema.capsules.createdAt), asc(pgSchema.capsules.id));
    return rows.map((row) => normalizeCapsuleRecord(parseRow(row) as Capsule));
  }

  async listCapsules(workspaceId?: string): Promise<readonly Capsule[]> {
    const query = this.#db
      .select({ json: pgSchema.capsules.capsuleJson })
      .from(pgSchema.capsules)
      .$dynamic();
    const rows = await (
      workspaceId === undefined
        ? query
        : query.where(eq(pgSchema.capsules.workspaceId, workspaceId))
    ).orderBy(asc(pgSchema.capsules.createdAt), asc(pgSchema.capsules.id));
    return rows.map((row) => normalizeCapsuleRecord(parseRow(row) as Capsule));
  }

  async listCapsulesPage(
    workspaceId: string,
    params: CapsuleListPageParams,
    viewer?: AppListViewer,
  ): Promise<Page<Capsule>> {
    const limit = clampPageLimit(params.limit);
    const rows = await this.#withAppListViewer(viewer, (visibleTo) => this.#pgManyJson<Capsule>(
      pgSchema.capsules,
      pgSchema.capsules.capsuleJson,
      {
        where: pgKeysetWhere(
          and(
            eq(pgSchema.capsules.workspaceId, workspaceId),
            params.includeDestroyed === false ? ne(pgSchema.capsules.status, "destroyed") : undefined,
            visibleTo ? sql`not ${pgCapsuleHidden(sql`${pgSchema.capsules.id}`, visibleTo)}` : undefined,
          ),
          pgSchema.capsules.createdAt,
          pgSchema.capsules.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [asc(pgSchema.capsules.createdAt), asc(pgSchema.capsules.id)],
        limit: limit + 1,
      },
    ));
    return pageFromProbe(rows.map(normalizeCapsuleRecord), limit);
  }

  async getPublicHostReservation(
    hostname: string,
  ): Promise<PublicHostReservation | undefined> {
    const rows = await this.#client.query<Record<string, unknown>>(
      `select hostname, owner_user_id, workspace_id, installation_id,
              installation_name, allocation_kind, status,
              reserved_at, updated_at, released_at
       from takosumi_public_host_reservations
       where hostname = $1`,
      [hostname.toLowerCase()],
    );
    const row = rows.rows[0];
    return row ? publicHostReservationFromRow(row) : undefined;
  }

  async releasePublicHostsForCapsule(
    capsuleId: string,
    now: string,
  ): Promise<void> {
    await this.#client.query(
      `update takosumi_public_host_reservations
       set status = 'released',
           updated_at = $2,
           released_at = $2
       where installation_id = $1
         and status = 'reserved'`,
      [capsuleId, now],
    );
  }

  async patchCapsule(
    id: string,
    patch: CapsulePatch,
    guard?: CapsuleStateVersionGuard,
  ): Promise<Capsule | undefined> {
    const current = await this.getCapsule(id);
    if (!current) return undefined;
    if (
      guard !== undefined &&
      (current.currentStateVersionId !== guard.currentStateVersionId ||
        (guard.status !== undefined && current.status !== guard.status))
    ) {
      throw new CapsuleStateVersionGuardConflict({
        id,
        expectedCurrentStateVersionId: guard.currentStateVersionId,
        actualCurrentStateVersionId: current.currentStateVersionId,
        expectedStatus: guard.status,
        actualStatus: current.status,
      });
    }
    const updated: Capsule = { ...current, ...patch };
    if (!guard) return await this.putCapsule(updated);
    // Guarded path: fence on current_state_version_id (and optionally status) in the
    // UPDATE predicate so a concurrent writer cannot win the race between read and
    // write. `is not distinct from` matches NULL == NULL for the unset cursor.
    const values = capsuleValues(updated);
    const guardedCurrentStateVersion =
      guard.currentStateVersionId === undefined ||
      guard.currentStateVersionId === null
        ? isNull(pgSchema.capsules.currentStateVersionId)
        : eq(
            pgSchema.capsules.currentStateVersionId,
            guard.currentStateVersionId,
          );
    const rows = await this.#db
      .update(pgSchema.capsules)
      .set({
        workspaceId: values.workspaceId,
        name: values.name,
        environment: values.environment,
        sourceId: values.sourceId,
        installConfigId: values.installConfigId,
        currentStateVersionId: values.currentStateVersionId,
        status: values.status,
        capsuleJson: values.capsuleJson,
        updatedAt: values.updatedAt,
      })
      .where(
        and(
          eq(pgSchema.capsules.id, updated.id),
          guardedCurrentStateVersion,
          guard.status === undefined
            ? sql`true`
            : eq(pgSchema.capsules.status, guard.status),
        ),
      )
      .returning({ json: pgSchema.capsules.capsuleJson });
    const patched = normalizeOptionalCapsuleRecord(
      parseRow(rows[0]) as Capsule | undefined,
    );
    if (patched) return patched;
    const actual = await this.getCapsule(id);
    if (!actual) return undefined;
    throw new CapsuleStateVersionGuardConflict({
      id,
      expectedCurrentStateVersionId: guard.currentStateVersionId,
      actualCurrentStateVersionId: actual.currentStateVersionId,
      expectedStatus: guard.status,
      actualStatus: actual.status,
    });
  }

  async markCapsuleStale(
    input: MarkCapsuleStaleCommand,
  ): Promise<MarkCapsuleStaleResult> {
    input = structuredClone(input);
    const expected = normalizeCapsuleRecord(input.expected);
    const updated = normalizeCapsuleRecord({
      ...expected,
      status: "stale",
      updatedAt: input.updatedAt,
    });
    const rows = await this.#client.transaction(async (transaction) => {
      // Serialize with freeze on the owning Workspace before changing the
      // Capsule. This is causal settlement, not a fresh active-epoch admission.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        expected.workspaceId,
      );
      if (
        !management ||
        (management.managementState !== "active" &&
          management.managementState !== "draining")
      ) {
        return [];
      }
      return await this.#drizzleForClient(transaction)
        .update(pgSchema.capsules)
        .set({
          status: updated.status,
          capsuleJson: capsuleWithoutOwnership(updated),
          updatedAt: updated.updatedAt,
        })
        .where(
          and(
            eq(pgSchema.capsules.id, input.capsuleId),
            eq(pgSchema.capsules.workspaceId, expected.workspaceId),
            eq(pgSchema.capsules.capsuleJson, expected),
          ),
        )
        .returning({ json: pgSchema.capsules.capsuleJson });
    });
    if (rows[0]) {
      return {
        kind: "updated",
        capsule: normalizeCapsuleRecord(parseRow(rows[0]) as Capsule),
      };
    }
    const current = await this.getCapsule(input.capsuleId);
    return current
      ? { kind: "conflict", current }
      : { kind: "not-found" };
  }

  async updateCapsuleLifecycle(
    input: UpdateCapsuleLifecycleCommand,
  ): Promise<UpdateCapsuleLifecycleResult> {
    input = structuredClone(input);
    // Capture the caller's original admission tuple before any asynchronous
    // SQL preparation. A later Workspace transition must not change the
    // authority this marker update was admitted with.
    const expectedWorkspaceManagementAuthority =
      input.mutation.kind !== "public-origin-reservation"
        ? structuredClone(input.mutation.expectedWorkspaceManagementAuthority)
        : undefined;
    if (expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        expectedWorkspaceManagementAuthority.workspaceId,
      );
    }
    if (
      input.mutation.kind === "status" &&
      ((input.mutation.status as Capsule["status"]) === "destroyed" ||
        (input.mutation.status as Capsule["status"]) === "uninstalled")
    ) {
      const current = await this.getCapsule(input.capsuleId);
      return current
        ? { kind: "conflict", current }
        : { kind: "not-found" };
    }
    const patch = capsuleLifecycleMutationPatch(
      input.mutation,
      input.updatedAt,
    );
    // The uninstall record is replaced as a whole; `||` replaces top-level
    // keys, so the previous record never leaks into the new one.
    const expectedUninstall = input.mutation.kind !== "uninstall"
      ? sql`true`
      : input.mutation.expectedUninstallRevision === undefined
        ? sql`${pgSchema.capsules.capsuleJson} -> 'uninstall' IS NULL`
        : sql`${pgSchema.capsules.capsuleJson} -> 'uninstall' ->> 'revision' = ${String(input.mutation.expectedUninstallRevision)}`;
    const expectedStateVersion = input.expected.currentStateVersionId ===
        undefined
      ? isNull(pgSchema.capsules.currentStateVersionId)
      : eq(
          pgSchema.capsules.currentStateVersionId,
          input.expected.currentStateVersionId,
        );
    const expectedOutput = input.expected.currentOutputId === undefined
      ? sql`${pgSchema.capsules.capsuleJson} ->> 'currentOutputId' IS NULL`
      : sql`${pgSchema.capsules.capsuleJson} ->> 'currentOutputId' = ${input.expected.currentOutputId}`;
    const expectedAutoUpdate = input.expected.autoUpdate === undefined
      ? sql`${pgSchema.capsules.capsuleJson} ->> 'autoUpdate' IS NULL`
      : sql`${pgSchema.capsules.capsuleJson} ->> 'autoUpdate' = ${String(input.expected.autoUpdate)}`;
    const expectedAutoUpdateAttempt =
      input.expected.autoUpdateAttemptSourceSnapshotId === undefined
        ? sql`${pgSchema.capsules.capsuleJson} ->> 'autoUpdateAttemptSourceSnapshotId' IS NULL`
        : sql`${pgSchema.capsules.capsuleJson} ->> 'autoUpdateAttemptSourceSnapshotId' = ${input.expected.autoUpdateAttemptSourceSnapshotId}`;
    const expectedCompatibilityReport =
      input.expected.compatibilityReportId === undefined
        ? sql`${pgSchema.capsules.capsuleJson} ->> 'compatibilityReportId' IS NULL`
        : sql`${pgSchema.capsules.capsuleJson} ->> 'compatibilityReportId' = ${input.expected.compatibilityReportId}`;
    const expectedCompatibilityStatus =
      input.expected.compatibilityStatus === undefined
        ? sql`${pgSchema.capsules.capsuleJson} ->> 'compatibilityStatus' IS NULL`
        : sql`${pgSchema.capsules.capsuleJson} ->> 'compatibilityStatus' = ${input.expected.compatibilityStatus}`;
    const claimNotAlreadyApplied = input.mutation.kind === "auto-update-claim"
      ? sql`${pgSchema.capsules.capsuleJson} ->> 'autoUpdateAttemptSourceSnapshotId' IS DISTINCT FROM ${input.mutation.sourceSnapshotId}`
      : sql`true`;
    const appAuthority = capsuleUninstallAdmissionAuthority(input);
    const appManagementAuthority = appAuthority === undefined ? sql`true` : and(
      eq(pgSchema.capsules.ownerAccountId, appAuthority.ownerAccountId),
      eq(pgSchema.capsules.ownershipEpoch, appAuthority.ownershipEpoch),
      eq(pgSchema.capsules.managementState, "active"),
      appAuthority.requireCurrentMembership ? exists(
        this.#db.select({ one: sql`1` }).from(pgSchema.workspaceMembers).where(and(
          eq(pgSchema.workspaceMembers.workspaceId, pgSchema.capsules.workspaceId),
          eq(pgSchema.workspaceMembers.accountId, appAuthority.ownerAccountId),
          eq(pgSchema.workspaceMembers.status, "active"),
          sql`${pgSchema.workspaceMembers.memberJson} ->> 'accountId' = ${pgSchema.workspaceMembers.accountId}`,
          sql`${pgSchema.workspaceMembers.memberJson} ->> 'workspaceId' = ${pgSchema.workspaceMembers.workspaceId}`,
          sql`${pgSchema.workspaceMembers.memberJson} ->> 'status' = 'active'`,
          or(
            sql`(${pgSchema.workspaceMembers.memberJson}::jsonb -> 'roles') @> '["owner"]'::jsonb`,
            sql`(${pgSchema.workspaceMembers.memberJson}::jsonb -> 'roles') @> '["admin"]'::jsonb`,
          ),
        )),
      ) : sql`true`,
    );
    const update = async (
      db: PgRemoteDatabase<typeof pgSchema>,
      expectedWorkspaceId?: string,
    ) =>
      await db
        .update(pgSchema.capsules)
        .set({
          ...(patch.status ? { status: patch.status } : {}),
          capsuleJson: sql`(${pgSchema.capsules.capsuleJson} || ${JSON.stringify(patch)}::jsonb)
            - 'ownerAccountId' - 'ownershipEpoch' - 'managementState' - 'managementEpoch' - 'storageRoot'`,
          updatedAt: input.updatedAt,
        })
        .where(
          and(
            eq(pgSchema.capsules.id, input.capsuleId),
            expectedWorkspaceId === undefined
              ? sql`true`
              : eq(pgSchema.capsules.workspaceId, expectedWorkspaceId),
            eq(
              pgSchema.capsules.executionAuthorityEpoch,
              input.expected.executionAuthorityEpoch,
            ),
            expectedStateVersion,
            sql`COALESCE((${pgSchema.capsules.capsuleJson} ->> 'currentStateGeneration')::integer, 0) = ${input.expected.currentStateGeneration}`,
            expectedOutput,
            eq(pgSchema.capsules.status, input.expected.status),
            input.mutation.kind === "status"
              ? and(
                ne(pgSchema.capsules.status, "destroyed"),
                ne(pgSchema.capsules.status, "uninstalled"),
              )
              : input.mutation.kind === "uninstall"
                ? ne(pgSchema.capsules.status, "destroyed")
                : sql`true`,
            expectedUninstall,
            appManagementAuthority,
            expectedAutoUpdate,
            expectedAutoUpdateAttempt,
            expectedCompatibilityReport,
            expectedCompatibilityStatus,
            claimNotAlreadyApplied,
            input.mutation.kind === "auto-update-claim" && input.mutation.sourceSyncPlan
              ? pgSourceSyncClaimWhere(db, input.mutation.sourceSyncPlan)
              : undefined,
            input.mutation.kind === "auto-update-retire"
              ? sql`${pgSchema.capsules.capsuleJson} ->> 'autoUpdateAttemptPlanRunId' = ${input.mutation.planRunId}`
              : undefined,
          ),
        )
        .returning({ json: pgSchema.capsules.capsuleJson });
    let rows: Awaited<ReturnType<typeof update>> = [];
    if (input.mutation.kind !== "public-origin-reservation") {
      // Lock the persisted Capsule Workspace first, then pin that same
      // workspace id in the lifecycle UPDATE. A drain racing any managed
      // lifecycle mutation therefore loses atomically; no generic drain
      // bypass is introduced.
      rows = await this.#client.transaction(async (transaction) => {
        const capsuleRows = await transaction.query<{
          readonly workspaceId: string | null;
        }>(
          `select space_id as "workspaceId"
             from takosumi_capsules
            where id = $1
            limit 1`,
          [input.capsuleId],
        );
        const workspaceId = capsuleRows.rows[0]?.workspaceId;
        if (!workspaceId) return [];
        const management = await pgWorkspaceManagementForTransaction(
          transaction,
          workspaceId,
        );
        if (!management || management.managementState !== "active") return [];
        if (expectedWorkspaceManagementAuthority === undefined) return [];
        if (
          expectedWorkspaceManagementAuthority.workspaceId !== workspaceId ||
          expectedWorkspaceManagementAuthority.managementEpoch !==
            management.managementEpoch
        ) {
          return [];
        }
        return await update(
          this.#drizzleForClient(transaction),
          management.workspaceId,
        );
      });
    } else {
      rows = await update(this.#db);
    }
    if (rows[0]) {
      return {
        kind: "updated",
        capsule: normalizeCapsuleRecord(parseRow(rows[0]) as Capsule),
      };
    }
    const current = await this.getCapsule(input.capsuleId);
    const epoch = current
      ? await this.getCapsuleExecutionAuthorityEpoch(current.id)
      : undefined;
    if (
      current &&
      epoch !== undefined &&
      capsuleLifecycleMutationAlreadyApplied(current, epoch, input)
    ) {
      return { kind: "unchanged", capsule: current };
    }
    return current
      ? { kind: "conflict", current }
      : { kind: "not-found" };
  }

  async commitCapsuleAbandonment(
    input: CommitCapsuleAbandonmentInput,
  ): Promise<CommitCapsuleAbandonmentResult> {
    input = structuredClone(input);
    assertCapsuleAbandonmentInput(input);

    return await this.#client.transaction(async (transaction) => {
      // Discover the persisted Workspace before taking the shared lock. The
      // second read is FOR UPDATE and all guarded writes below remain on that
      // same pinned transaction, so a rebind cannot move the Capsule between
      // authority validation and the terminal update.
      const observedRows = await transaction.query<{
        readonly workspaceId: string | null;
        readonly environment: string | null;
      }>(
        `select space_id as "workspaceId", environment
           from takosumi_capsules
          where id = $1
          limit 1`,
        [input.capsuleId],
      );
      const persistedWorkspaceId = observedRows.rows[0]?.workspaceId;
      if (!persistedWorkspaceId) return { kind: "not-found" as const };
      const observedEnvironment = observedRows.rows[0]?.environment;
      if (!observedEnvironment) return { kind: "not-found" as const };
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        persistedWorkspaceId,
      );
      // Rebind locks the provider slot before its Capsule UPDATE, so retain
      // that lock order (Workspace -> binding -> Capsule) to avoid a
      // cross-adapter deadlock while both commands target one Capsule.
      const bindingRows = await transaction.query<{
        readonly json: unknown;
        readonly id: string;
        readonly workspaceId: string;
        readonly capsuleId: string;
        readonly environment: string;
      }>(
        `select id,
                space_id as "workspaceId",
                installation_id as "capsuleId",
                environment,
                profile_json as "json"
           from takosumi_provider_env_binding_sets
          where installation_id = $1
            and environment = $2
          for update`,
        [input.capsuleId, observedEnvironment],
      );
      const capsuleRows = await transaction.query<{
        readonly json: unknown;
        readonly id: string;
        readonly workspaceId: string | null;
        readonly environment: string | null;
        readonly status: string | null;
        readonly epoch: number | string | null;
      }>(
        `select id,
                installation_json as "json",
                space_id as "workspaceId",
                environment,
                status,
                execution_authority_epoch as "epoch"
           from takosumi_capsules
          where id = $1
          for update`,
        [input.capsuleId],
      );
      const capsuleRow = capsuleRows.rows[0];
      if (!capsuleRow) return { kind: "not-found" as const };
      const current = normalizeCapsuleRecord(
        parseRow(capsuleRow) as Capsule,
      );
      const epoch = Number(capsuleRow.epoch);
      const binding = bindingRows.rows[0]
        ? parseRow(bindingRows.rows[0]) as ProviderBindingSet
        : undefined;
      const bindingRow = bindingRows.rows[0];

      // Exact replay is a read-only observation and remains available while
      // the Workspace is draining/frozen. Presence of a binding disqualifies
      // replay: an arbitrary destroyed row must never authorize cleanup.
      if (
        binding === undefined &&
        capsuleRow.id === current.id &&
        capsuleRow.id === input.capsuleId &&
        capsuleRow.workspaceId === current.workspaceId &&
        capsuleRow.environment === current.environment &&
        capsuleRow.status === current.status &&
        capsuleAbandonmentTerminalMatches(
          current,
          epoch,
          input.expected,
          input.updatedAt,
        )
      ) {
        return { kind: "unchanged" as const, capsule: current };
      }

      const expected = input.expected;
      const expectedStateVersion = expected.currentStateVersionId === undefined
        ? isNull(pgSchema.capsules.currentStateVersionId)
        : sql`false`;
      const expectedOutput = expected.currentOutputId === undefined
        ? sql`${pgSchema.capsules.capsuleJson} ->> 'currentOutputId' IS NULL`
        : sql`${pgSchema.capsules.capsuleJson} ->> 'currentOutputId' = ${expected.currentOutputId}`;
      const expectedAutoUpdate = expected.autoUpdate === undefined
        ? sql`${pgSchema.capsules.capsuleJson} ->> 'autoUpdate' IS NULL`
        : sql`${pgSchema.capsules.capsuleJson} ->> 'autoUpdate' = ${String(expected.autoUpdate)}`;
      const expectedAutoUpdateAttempt =
        expected.autoUpdateAttemptSourceSnapshotId === undefined
          ? sql`${pgSchema.capsules.capsuleJson} ->> 'autoUpdateAttemptSourceSnapshotId' IS NULL`
          : sql`${pgSchema.capsules.capsuleJson} ->> 'autoUpdateAttemptSourceSnapshotId' = ${expected.autoUpdateAttemptSourceSnapshotId}`;
      const expectedCompatibilityReport =
        expected.compatibilityReportId === undefined
          ? sql`${pgSchema.capsules.capsuleJson} ->> 'compatibilityReportId' IS NULL`
          : sql`${pgSchema.capsules.capsuleJson} ->> 'compatibilityReportId' = ${expected.compatibilityReportId}`;
      const expectedCompatibilityStatus = expected.compatibilityStatus === undefined
        ? sql`${pgSchema.capsules.capsuleJson} ->> 'compatibilityStatus' IS NULL`
        : sql`${pgSchema.capsules.capsuleJson} ->> 'compatibilityStatus' = ${expected.compatibilityStatus}`;
      const db = this.#drizzleForClient(transaction);
      const runtimeCandidateAbsent = notExists(
        db
          .select({ id: pgSchema.runs.id })
          .from(pgSchema.runs)
          .where(pgRuntimeSafetyCandidateWhere(input.capsuleId)),
      );
      const normalApplyAbsent = notExists(
        db
          .select({ id: pgSchema.runs.id })
          .from(pgSchema.runs)
          .where(
            and(
              eq(pgSchema.runs.capsuleId, input.capsuleId),
              eq(pgSchema.runs.kind, "apply"),
              inArray(pgSchema.runs.status, ["queued", "running"]),
            ),
          ),
      );
      const bindingSlotFence = binding === undefined
        ? notExists(
            db
              .select({ id: pgSchema.providerBindingSets.id })
              .from(pgSchema.providerBindingSets)
              .where(
                and(
                  eq(pgSchema.providerBindingSets.capsuleId, input.capsuleId),
                  eq(
                    pgSchema.providerBindingSets.environment,
                    current.environment,
                  ),
                ),
              ),
          )
        : exists(
            db
              .select({ id: pgSchema.providerBindingSets.id })
              .from(pgSchema.providerBindingSets)
              .where(
                and(
                  eq(pgSchema.providerBindingSets.id, binding.id),
                  eq(
                    pgSchema.providerBindingSets.workspaceId,
                    binding.workspaceId,
                  ),
                  eq(
                    pgSchema.providerBindingSets.capsuleId,
                    binding.capsuleId,
                  ),
                  eq(
                    pgSchema.providerBindingSets.environment,
                    binding.environment,
                  ),
                  eq(pgSchema.providerBindingSets.profileJson, binding),
                ),
              ),
          );

      if (
        current.status === "destroyed" ||
        capsuleRow.id !== current.id ||
        capsuleRow.id !== input.capsuleId ||
        capsuleRow.workspaceId !== current.workspaceId ||
        capsuleRow.environment !== current.environment ||
        capsuleRow.status !== current.status ||
        current.workspaceId !== expected.workspaceId ||
        current.environment !== expected.environment ||
        !Number.isSafeInteger(epoch) ||
        epoch !== expected.executionAuthorityEpoch ||
        current.currentStateVersionId !== expected.currentStateVersionId ||
        current.currentStateGeneration !== expected.currentStateGeneration ||
        current.currentStateVersionId !== undefined ||
        current.currentStateGeneration !== 0 ||
        current.status !== expected.status ||
        (binding !== undefined && (!providerBindingSetTargetsCapsule(binding, current) ||
          !bindingRow ||
          bindingRow.id !== binding.id ||
          bindingRow.workspaceId !== binding.workspaceId ||
          bindingRow.capsuleId !== binding.capsuleId ||
          bindingRow.environment !== binding.environment)) ||
        !management ||
        management.managementState !== "active" ||
        management.managementEpoch !==
          input.expectedWorkspaceManagementAuthority.managementEpoch ||
        input.expectedWorkspaceManagementAuthority.workspaceId !==
          current.workspaceId
      ) {
        return { kind: "conflict" as const, current };
      }

      const terminal = capsuleAbandonmentTerminalCapsule(
        current,
        input.updatedAt,
      );
      const terminalValues = capsuleValues(terminal);
      const updatedRows = await db
        .update(pgSchema.capsules)
        .set({
          status: "destroyed",
          capsuleJson: terminalValues.capsuleJson,
          updatedAt: terminal.updatedAt,
        })
        .where(
          and(
            eq(pgSchema.capsules.id, input.capsuleId),
            eq(pgSchema.capsules.workspaceId, expected.workspaceId),
            eq(pgSchema.capsules.environment, expected.environment),
            eq(
              pgSchema.capsules.executionAuthorityEpoch,
              expected.executionAuthorityEpoch,
            ),
            expectedStateVersion,
            sql`COALESCE((${pgSchema.capsules.capsuleJson} ->> 'currentStateGeneration')::integer, 0) = 0`,
            expectedOutput,
            eq(pgSchema.capsules.status, expected.status),
            ne(pgSchema.capsules.status, "destroyed"),
            expectedAutoUpdate,
            expectedAutoUpdateAttempt,
            expectedCompatibilityReport,
            expectedCompatibilityStatus,
            runtimeCandidateAbsent,
            normalApplyAbsent,
            bindingSlotFence,
          ),
        )
        .returning({ json: pgSchema.capsules.capsuleJson });
      if (!updatedRows[0]) return { kind: "conflict" as const, current };

      // Deleting the binding in this transaction makes a delete/update fault
      // roll back both rows. Missing binding is an ordinary successful
      // abandonment and therefore does not require a separate write.
      if (binding !== undefined) {
        await db
          .delete(pgSchema.providerBindingSets)
          .where(
            and(
              eq(pgSchema.providerBindingSets.capsuleId, input.capsuleId),
              eq(pgSchema.providerBindingSets.environment, current.environment),
            ),
          );
      }
      return {
        kind: "updated" as const,
        capsule: normalizeCapsuleRecord(
          parseRow(updatedRows[0]) as Capsule,
        ),
      };
    });
  }

  /**
   * Atomic provider-applied / destroy-apply ledger commit (spec §20 / §21 / §16). All
   * writes — StateVersion, (apply) Output,
   * and the guarded Capsule advance — run inside ONE Postgres interactive
   * transaction so a mid-sequence failure rolls the whole unit back instead of
   * leaving torn state. The transaction is opened through the {@link SqlClient}
   * `transaction` seam (a pinned connection), which every SqlClient implements.
   *
   * The guard is fenced in the UPDATE predicate exactly as
   * {@link patchCapsule}: a guard miss (no row updated) re-reads to decide
   * between `{ capsule: undefined }` (row gone) and a thrown
   * {@link CapsuleStateVersionGuardConflict} (row moved). A thrown conflict aborts
   * the transaction and rolls back every preceding write.
   */
  async commitRunState(
    input: CommitRunStateInput,
  ): Promise<CommitRunStateResult> {
    await validateCommitRunStateInterfaceMaterializationIntent(input);
    return await this.#client.transaction(
      async (transaction: SqlTransaction) => {
        const txDb = this.#drizzleForClient(transaction);
        return await this.#commitRunStateWrites(txDb, input);
      },
    );
  }

  async commitRecoveredState(input: CommitRecoveredStateInput): Promise<CommitRecoveredStateResult> {
    await assertRecoveryCommitCandidate(input);
    return await this.#client.transaction(async (transaction: SqlTransaction) => {
      const db = this.#drizzleForClient(transaction);
      // All mutable authority rows are locked before the candidate is checked.
      // The Capsule lock also serializes ordinary admission against this cursor.
      for (const [table, id] of [
        ["takosumi_workspaces", input.expectedCapsule.workspaceId],
        ["takosumi_install_configs", input.expectedInstallConfig.id],
        ["takosumi_sources", input.expectedSource.id],
        ["takosumi_source_snapshots", input.expectedSourceSnapshot.id],
        ["takosumi_runs", input.expectedPlanRun.id],
        ["takosumi_runs", input.expectedFailedApplyRun.id],
        ["takosumi_capsules", input.expectedCapsule.id],
      ] as const) {
        await transaction.query(`select id from ${table} where id = $1 for update`, [id]);
      }
      const first = async <T>(table: PgTable, column: PgColumn, id: string): Promise<T | undefined> => {
        const rows = await db.select({ json: column }).from(table).where(eq((table as typeof pgSchema.runs).id, id)).limit(1);
        return parseRow(rows[0]) as T | undefined;
      };
      const capsule = await this.#getCapsuleOn(db, input.expectedCapsule.id);
      const storedInstallConfig = await first<InstallConfig>(pgSchema.installConfigs, pgSchema.installConfigs.configJson, input.expectedInstallConfig.id);
      const installConfig = storedInstallConfig && publicStoredInstallConfig(storedInstallConfig);
      const source = await first<StoredSource>(pgSchema.sources, pgSchema.sources.sourceJson, input.expectedSource.id);
      const sourceSnapshot = await first<SourceSnapshot>(pgSchema.sourceSnapshots, pgSchema.sourceSnapshots.snapshotJson, input.expectedSourceSnapshot.id);
      const existingRun = await first<Run>(pgSchema.runs, pgSchema.runs.runJson, input.recoveryRun.id);
      const existingStateVersion = await first<StateVersion>(pgSchema.stateVersions, pgSchema.stateVersions.snapshotJson, input.stateVersion.id);
      const [managementRow] = await db.select({ state: pgSchema.workspaces.managementState, epoch: pgSchema.workspaces.managementEpoch })
        .from(pgSchema.workspaces).where(eq(pgSchema.workspaces.id, input.expectedCapsule.workspaceId));
      const [epochRow] = await db.select({ epoch: pgSchema.capsules.executionAuthorityEpoch })
        .from(pgSchema.capsules).where(eq(pgSchema.capsules.id, input.expectedCapsule.id));
      const existingActivity = await first<ActivityEvent>(pgSchema.auditEvents, pgSchema.auditEvents.eventJson, input.activity.id);
      if (exactRecoveryReplay(existingRun, input, existingStateVersion, capsule, epochRow?.epoch, existingActivity)) {
        return { status: "replayed", run: existingRun!, stateVersion: existingStateVersion!, capsule: capsule! };
      }
      const [generationRow] = await db.select({ json: pgSchema.stateVersions.snapshotJson }).from(pgSchema.stateVersions)
        .where(and(eq(pgSchema.stateVersions.capsuleId, input.expectedCapsule.id),
          eq(pgSchema.stateVersions.environment, input.expectedCapsule.environment),
          eq(pgSchema.stateVersions.generation, 1)));
      const runRows = await db.select({
        id: pgSchema.runs.id,
        workspaceId: pgSchema.runs.workspaceId,
        capsuleId: pgSchema.runs.capsuleId,
        kind: pgSchema.runs.kind,
        status: pgSchema.runs.status,
        leaseToken: pgSchema.runs.leaseToken,
        json: pgSchema.runs.runJson,
      }).from(pgSchema.runs)
        .where(eq(pgSchema.runs.capsuleId, input.expectedCapsule.id));
      const planRow = runRows.find((row) => row.id === input.expectedPlanRun.id);
      const planRecord = planRow && parseJson(planRow.json) as StoredRunRecord | undefined;
      const planRun = planRow && planRecord && planRow.workspaceId === input.expectedCapsule.workspaceId &&
        planRow.capsuleId === input.expectedCapsule.id && planRow.kind === "plan" &&
        planRow.status === "succeeded" && planRow.leaseToken === null &&
        isPlanRunRecord(planRecord) &&
        planRecord.id === planRow.id && planRecord.workspaceId === planRow.workspaceId &&
        planRecord.capsuleId === planRow.capsuleId && planRecord.status === planRow.status
        ? publicStoredRun(planRecord) : undefined;
      const failedApplyRow = runRows.find((row) => row.id === input.expectedFailedApplyRun.id);
      const failedApplyRecord = failedApplyRow && parseJson(failedApplyRow.json) as StoredRunRecord | undefined;
      const failedApplyRun = failedApplyRow && failedApplyRecord &&
        failedApplyRow.workspaceId === input.expectedCapsule.workspaceId &&
        failedApplyRow.capsuleId === input.expectedCapsule.id && failedApplyRow.kind === "apply" &&
        failedApplyRow.status === "failed" && failedApplyRow.leaseToken === null &&
        isApplyRunRecord(failedApplyRecord) &&
        failedApplyRecord.id === failedApplyRow.id &&
        failedApplyRecord.workspaceId === failedApplyRow.workspaceId &&
        failedApplyRecord.capsuleId === failedApplyRow.capsuleId &&
        failedApplyRecord.status === failedApplyRow.status
        ? publicStoredRun(failedApplyRecord) : undefined;
      const observed = {
        capsule, installConfig, source, sourceSnapshot,
        planRun,
        failedApplyRun,
        workspaceManagement: managementRow?.state === "active"
          ? { workspaceId: input.expectedCapsule.workspaceId, managementState: "active" as const, managementEpoch: managementRow.epoch }
          : undefined,
        executionAuthorityEpoch: epochRow?.epoch,
        existingRun, existingStateVersion,
        existingGenerationOne: generationRow && parseRow(generationRow) as StateVersion | undefined,
        existingActivity,
        runsForCapsule: runRows.map((row) => publicStoredRun(parseRow(row) as StoredRunRecord)),
      };
      if (!recoveryObservationMatches(input, observed)) return { status: "conflict" };
      const updated: Capsule = {
        ...capsule!, currentStateVersionId: input.stateVersion.id,
        currentStateGeneration: 1, currentOutputId: undefined,
        status: "error", updatedAt: input.recoveryRun.finishedAt!,
      };
      await db.insert(pgSchema.runs).values({
        id: input.recoveryRun.id, kind: "state_recovery", workspaceId: input.recoveryRun.workspaceId,
        sourceId: null, capsuleId: input.recoveryRun.capsuleId ?? null,
        status: "succeeded", leaseToken: null, heartbeatAt: null,
        createdAt: input.recoveryRun.createdAt, runJson: input.recoveryRun,
      });
      await db.insert(pgSchema.stateVersions).values({
        id: input.stateVersion.id, workspaceId: input.stateVersion.workspaceId,
        capsuleId: input.stateVersion.capsuleId, environment: input.stateVersion.environment,
        generation: 1, snapshotJson: input.stateVersion, createdAt: input.stateVersion.createdAt,
      });
      await db.insert(pgSchema.auditEvents).values({
        id: input.activity.id, workspaceId: input.activity.workspaceId,
        actorId: input.activity.actorId ?? null, action: input.activity.action,
        targetType: input.activity.targetType, targetId: input.activity.targetId,
        runId: input.activity.runId ?? null, eventJson: input.activity,
        createdAt: input.activity.createdAt,
      });
      const values = capsuleValues(updated);
      const rows = await db.update(pgSchema.capsules).set({
        currentStateVersionId: values.currentStateVersionId,
        status: values.status, capsuleJson: values.capsuleJson, updatedAt: values.updatedAt,
      }).where(and(
        eq(pgSchema.capsules.id, updated.id),
        isNull(pgSchema.capsules.currentStateVersionId),
        eq(pgSchema.capsules.executionAuthorityEpoch, input.expectedExecutionAuthorityEpoch),
        sql`${pgSchema.capsules.capsuleJson} = ${JSON.stringify(input.expectedCapsule)}::jsonb`,
      )).returning({ json: pgSchema.capsules.capsuleJson });
      if (rows.length !== 1) throw new Error("state recovery Capsule CAS lost after ledger insert");
      // v108's BEFORE UPDATE OF status trigger rewrites the epoch to OLD even
      // for error -> error. A separate epoch-only UPDATE avoids that trigger.
      const epochRows = await db.update(pgSchema.capsules).set({
        executionAuthorityEpoch: input.expectedExecutionAuthorityEpoch + 1,
      }).where(and(eq(pgSchema.capsules.id, updated.id),
        eq(pgSchema.capsules.executionAuthorityEpoch, input.expectedExecutionAuthorityEpoch)))
        .returning({ epoch: pgSchema.capsules.executionAuthorityEpoch });
      if (epochRows.length !== 1) throw new Error("state recovery epoch CAS lost after ledger insert");
      return { status: "committed", run: input.recoveryRun, stateVersion: input.stateVersion, capsule: updated };
    });
  }

  async commitRestoredState(
    input: CommitRestoredStateInput,
  ): Promise<CommitRestoredStateResult> {
    await validateCommitRestoredStateInterfaceMaterialization(input);
    return await this.#client.transaction(
      async (transaction: SqlTransaction) => {
        const db = this.#drizzleForClient(transaction);
        const { capsulePatch } = input;
        const current = await this.#getCapsuleOn(db, capsulePatch.id);
        if (!current) return { capsule: undefined };
        const guard = capsulePatch.guard;
        if (current.currentStateVersionId !== guard.currentStateVersionId) {
          throw new CapsuleStateVersionGuardConflict({
            id: capsulePatch.id,
            expectedCurrentStateVersionId: guard.currentStateVersionId,
            actualCurrentStateVersionId: current.currentStateVersionId,
            expectedStatus: guard.status,
            actualStatus: current.status,
          });
        }
        if (
          current.currentStateGeneration !== guard.currentStateGeneration ||
          (guard.status !== undefined && current.status !== guard.status)
        ) {
          throw new CapsuleStateGenerationGuardConflict({
            id: capsulePatch.id,
            expectedCurrentStateGeneration: guard.currentStateGeneration,
            actualCurrentStateGeneration: current.currentStateGeneration,
            expectedStatus: guard.status,
            actualStatus: current.status,
          });
        }
        const restoreRunCommitted = await pgUpdateTerminalRunWithLease(
          db,
          RUN_KIND_RESTORE,
          [RUN_KIND_RESTORE],
          input.restoreRunTerminal,
          input.restoreRunLeaseToken,
        );
        if (!restoreRunCommitted) return { restoreRunLeaseLost: true };
        const replacement = input.interfaceMaterializationReplacement;
        if (replacement) {
          const table = pgSchema.capsuleInterfaceMaterializationIntents;
          const [source] = await db
            .select()
            .from(table)
            .where(eq(table.id, replacement.sourceIntentId));
          const [sourceState] = source
            ? await db
                .select()
                .from(pgSchema.stateVersions)
                .where(eq(pgSchema.stateVersions.id, source.stateVersionId))
            : [];
          const [sourceOutput] = source
            ? await db
                .select()
                .from(pgSchema.outputs)
                .where(eq(pgSchema.outputs.id, source.outputId))
            : [];
          const sourceBlueprintsJson = capsuleInterfaceBlueprintsJson(
            replacement.intent.blueprints,
          );
          if (
            !source ||
            source.workspaceId !== replacement.intent.workspaceId ||
            source.capsuleId !== replacement.intent.capsuleId ||
            source.installConfigId !== replacement.intent.installConfigId ||
            source.stateVersionId !==
              input.restoreRunTerminal.restoredFromStateVersionId ||
            !sourceState ||
            sourceState.workspaceId !== source.workspaceId ||
            sourceState.capsuleId !== source.capsuleId ||
            sourceState.generation !== source.stateGeneration ||
            !sourceOutput ||
            sourceOutput.workspaceId !== source.workspaceId ||
            sourceOutput.capsuleId !== source.capsuleId ||
            sourceOutput.stateGeneration !== source.stateGeneration ||
            source.blueprintsDigest !== replacement.intent.blueprintsDigest ||
            source.blueprintsJson !== sourceBlueprintsJson
          ) {
            throw new TypeError(
              "Restore Interface materialization source snapshot is missing or changed",
            );
          }
          await pgInsertOrAdoptCapsuleInterfaceMaterializationIntent(
            db,
            replacement.intent,
          );
          await db
            .update(table)
            .set({
              status: "completed",
              leaseToken: null,
              leaseExpiresAt: null,
              errorJson: null,
              receiptJson: sql`jsonb_build_object(
                'disposition', 'superseded_before_materialization',
                'blueprintsDigest', ${table.blueprintsDigest},
                'completedAt', ${replacement.intent.createdAt}::text
              )`,
              updatedAt: replacement.intent.createdAt,
              completedAt: replacement.intent.createdAt,
              deadLetteredAt: null,
            })
            .where(
              and(
                eq(table.capsuleId, replacement.intent.capsuleId),
                eq(table.status, "pending"),
                ne(table.id, replacement.intent.id),
              ),
            );
        }
        await pgUpsertStateVersion(db, input.stateVersion);
        if (input.output) {
          await pgUpsertOutput(db, input.output);
        }

        const updated: Capsule = {
          ...current,
          ...capsulePatch.patch,
        };
        const values = capsuleValues(updated);
        const rows = await db
          .update(pgSchema.capsules)
          .set({
            workspaceId: values.workspaceId,
            name: values.name,
            environment: values.environment,
            sourceId: values.sourceId,
            installConfigId: values.installConfigId,
            currentStateVersionId: values.currentStateVersionId,
            status: values.status,
            capsuleJson: values.capsuleJson,
            updatedAt: values.updatedAt,
          })
          .where(
            and(
              eq(pgSchema.capsules.id, updated.id),
              guard.currentStateVersionId === undefined
                ? isNull(pgSchema.capsules.currentStateVersionId)
                : eq(
                    pgSchema.capsules.currentStateVersionId,
                    guard.currentStateVersionId,
                  ),
              sql`COALESCE((${pgSchema.capsules.capsuleJson}->>'currentStateGeneration')::integer, 0) = ${guard.currentStateGeneration}`,
              guard.status === undefined
                ? sql`true`
                : eq(pgSchema.capsules.status, guard.status),
            ),
          )
          .returning({ json: pgSchema.capsules.capsuleJson });
        const patched = normalizeOptionalCapsuleRecord(
          parseRow(rows[0]) as Capsule | undefined,
        );
        if (patched) return { capsule: patched };
        const actual = await this.#getCapsuleOn(db, capsulePatch.id);
        if (!actual) {
          throw new Error(
            `Capsule ${capsulePatch.id} disappeared during Restore commit`,
          );
        }
        if (actual.currentStateVersionId !== guard.currentStateVersionId) {
          throw new CapsuleStateVersionGuardConflict({
            id: capsulePatch.id,
            expectedCurrentStateVersionId: guard.currentStateVersionId,
            actualCurrentStateVersionId: actual.currentStateVersionId,
            expectedStatus: guard.status,
            actualStatus: actual.status,
          });
        }
        throw new CapsuleStateGenerationGuardConflict({
          id: capsulePatch.id,
          expectedCurrentStateGeneration: guard.currentStateGeneration,
          actualCurrentStateGeneration: actual.currentStateGeneration,
          expectedStatus: guard.status,
          actualStatus: actual.status,
        });
      },
    );
  }

  /**
   * Runs the apply-commit write set against the given drizzle handle (the shared
   * `#db` or a transaction-bound one). Returns `{ capsule }` patched, or
   * `{ capsule: undefined }` on a guard miss whose Capsule row is gone;
   * throws {@link CapsuleStateVersionGuardConflict} on a guard conflict.
   */
  async #commitRunStateWrites(
    db: PgRemoteDatabase<typeof pgSchema>,
    input: CommitRunStateInput,
  ): Promise<CommitRunStateResult> {
    const { capsulePatch } = input;
    let applyRunCommitted = false;
    if (input.applyRunTerminal && input.applyRunLeaseToken !== undefined) {
      applyRunCommitted = await pgUpdateTerminalRunWithLease(
        db,
        input.applyRunTerminal.operation === "destroy"
          ? "destroy_apply"
          : "apply",
        RUN_KINDS_APPLY,
        input.applyRunTerminal,
        input.applyRunLeaseToken,
      );
      if (!applyRunCommitted) return { applyRunLeaseLost: true };
    }
    if (input.stateVersion) {
      await pgUpsertStateVersion(db, input.stateVersion);
    }
    if (input.output) {
      await pgUpsertOutput(db, input.output);
    }
    if (input.interfaceMaterializationIntent) {
      await pgInsertOrAdoptCapsuleInterfaceMaterializationIntent(
        db,
        input.interfaceMaterializationIntent,
      );
    }
    // Commit-tail fold (S2): the succeeded ApplyRun + the applied PlanRun land in
    // the SAME interactive transaction as the StateVersion. The apply terminal
    // clears its lease fence (`lease_token = NULL`, mirrors transitionRun
    // clearLeaseToken); the plan patch is a plain row write (already terminal).
    if (input.applyRunTerminal && !applyRunCommitted) {
      await pgUpsertRun(
        db,
        input.applyRunTerminal.operation === "destroy"
          ? "destroy_apply"
          : "apply",
        input.applyRunTerminal,
      );
    }
    if (input.planRunApplied) {
      await pgUpsertRun(
        db,
        input.planRunApplied.driftCheck === true
          ? "drift_check"
          : input.planRunApplied.operation === "destroy"
            ? "destroy_plan"
            : "plan",
        input.planRunApplied,
      );
    }
    // Guarded Capsule advance, fenced on current_state_version_id (and
    // optionally status) so the patch lands atomically with the writes above.
    const guard = capsulePatch.guard;
    const current = await this.#getCapsuleOn(db, capsulePatch.id);
    if (!current) return { capsule: undefined };
    if (
      current.currentStateVersionId !== guard.currentStateVersionId ||
      (guard.status !== undefined && current.status !== guard.status)
    ) {
      throw new CapsuleStateVersionGuardConflict({
        id: capsulePatch.id,
        expectedCurrentStateVersionId: guard.currentStateVersionId,
        actualCurrentStateVersionId: current.currentStateVersionId,
        expectedStatus: guard.status,
        actualStatus: current.status,
      });
    }
    const updated: Capsule = { ...current, ...capsulePatch.patch };
    const values = capsuleValues(updated);
    const guardedCurrentStateVersion =
      guard.currentStateVersionId === undefined ||
      guard.currentStateVersionId === null
        ? isNull(pgSchema.capsules.currentStateVersionId)
        : eq(
            pgSchema.capsules.currentStateVersionId,
            guard.currentStateVersionId,
          );
    const rows = await db
      .update(pgSchema.capsules)
      .set({
        workspaceId: values.workspaceId,
        name: values.name,
        environment: values.environment,
        sourceId: values.sourceId,
        installConfigId: values.installConfigId,
        currentStateVersionId: values.currentStateVersionId,
        status: values.status,
        capsuleJson: values.capsuleJson,
        updatedAt: values.updatedAt,
      })
      .where(
        and(
          eq(pgSchema.capsules.id, updated.id),
          guardedCurrentStateVersion,
          guard.status === undefined
            ? sql`true`
            : eq(pgSchema.capsules.status, guard.status),
        ),
      )
      .returning({ json: pgSchema.capsules.capsuleJson });
    const patched = normalizeOptionalCapsuleRecord(
      parseRow(rows[0]) as Capsule | undefined,
    );
    if (patched) return { capsule: patched };
    const actual = await this.#getCapsuleOn(db, capsulePatch.id);
    if (!actual) return { capsule: undefined };
    throw new CapsuleStateVersionGuardConflict({
      id: capsulePatch.id,
      expectedCurrentStateVersionId: guard.currentStateVersionId,
      actualCurrentStateVersionId: actual.currentStateVersionId,
      expectedStatus: guard.status,
      actualStatus: actual.status,
    });
  }

  /** Reads one Capsule by id on the given drizzle handle (tx-aware). */
  async #getCapsuleOn(
    db: PgRemoteDatabase<typeof pgSchema>,
    id: string,
  ): Promise<Capsule | undefined> {
    const rows = await db
      .select({ json: pgSchema.capsules.capsuleJson })
      .from(pgSchema.capsules)
      .where(eq(pgSchema.capsules.id, id))
      .limit(1);
    return normalizeOptionalCapsuleRecord(
      parseRow(rows[0]) as Capsule | undefined,
    );
  }

  /**
   * Builds a drizzle handle whose query callback proxies to the given pinned
   * {@link SqlTransaction}, so the same column-mapped builders run inside the
   * transaction's connection. Mirrors the constructor's `#db` wiring.
   */
  #drizzleForClient(client: SqlClient): PgRemoteDatabase<typeof pgSchema> {
    return drizzle(
      async (query, params, method) => {
        const result = await client.query(query, params);
        if (method !== "all") return { rows: [...result.rows] };
        const columns = selectedDriverColumns(query);
        return {
          rows: result.rows.map((row) =>
            columns.map((column) => (row as Record<string, unknown>)[column]),
          ),
        };
      },
      { schema: pgSchema },
    );
  }

  // --- connections + sealed secret blobs ------------------------------------

  async putConnection(
    connection: ProviderConnection,
  ): Promise<ProviderConnection> {
    const values = {
      id: connection.id,
      workspaceId: connection.workspaceId ?? null,
      ownerAccountId: connection.ownerAccountId ?? null,
      provider: connection.provider,
      status: connection.status,
      connectionJson: connection,
      createdAt: connection.createdAt,
      updatedAt: connection.updatedAt,
    };
    const { ownerAccountId: _insertOnlyOwner, ...update } = values;
    void _insertOnlyOwner;
    await this.#pgUpsert(pgSchema.connections, values, update);
    await this.#initializeConnectionPhysicalOwner(connection);
    return connection;
  }

  async createConnectionRegistration(
    input: CreateConnectionRegistrationInput,
  ): Promise<boolean> {
    // Snapshot and validate all caller input before opening the transaction;
    // the returned objects are detached from any later caller mutation.
    const {
      connection,
      secretBlob,
      expectedWorkspaceManagementAuthority,
      actorAuthority,
    } = prepareConnectionRegistration(input);
    const connectionOwnerAccountId = connection.ownerAccountId ?? (connection.workspaceId
      ? (await this.getWorkspace(connection.workspaceId))?.ownerUserId : undefined);

    try {
      return await this.#client.transaction(async (transaction) => {
        if (connection.scope === "workspace") {
          const workspaceId = connection.workspaceId;
          if (workspaceId === undefined) {
            // prepareConnectionRegistration already rejects this shape. Keep
            // the check at the durable boundary so a future helper change
            // cannot accidentally admit an unscoped registration.
            throw new TypeError(
              "Workspace Connection registration requires a Workspace id",
            );
          }
          const management = await pgWorkspaceManagementForTransaction(
            transaction,
            workspaceId,
          );
          assertWorkspaceManagementAdmission(
            management,
            workspaceId,
            expectedWorkspaceManagementAuthority,
          );
          if (
            !(await this.#connectionActorAuthorityMatches(
              transaction,
              actorAuthority,
            ))
          ) {
            return false;
          }
        }

        // Existing orphan blobs are part of the registration identity. Read
        // all occupied identities before either insert; a later unique race
        // is handled by the transaction-level catch below and rolls back both
        // rows rather than leaving a partial pair.
        const collisions = await transaction.query<{ readonly collision: number }>(
          `select 1 as collision
             from takosumi_connections
            where id = $1
           union all
           select 1 as collision
             from takosumi_connection_secret_blobs
            where connection_id = $1
           union all
           select 1 as collision
             from takosumi_connection_secret_blobs
            where id = $2
            limit 1`,
          [connection.id, secretBlob?.id ?? null],
        );
        if (collisions.rows.length > 0) return false;

        const db = this.#drizzleForClient(transaction);
        await db.insert(pgSchema.connections).values({
          id: connection.id,
          workspaceId: connection.workspaceId ?? null,
          ownerAccountId: connectionOwnerAccountId ?? null,
          provider: connection.provider,
          status: connection.status,
          connectionJson: connection,
          createdAt: connection.createdAt,
          updatedAt: connection.updatedAt,
        });
        if (secretBlob !== undefined) {
          await db.insert(pgSchema.secretBlobs).values({
            id: secretBlob.id,
            connectionId: secretBlob.connectionId,
            workspaceId: secretBlob.workspaceId ?? null,
            kind: secretBlob.kind,
            ciphertext: secretBlob.ciphertext,
            encryptedDek: secretBlob.encryptedDek,
            nonce: secretBlob.nonce,
            aad: secretBlob.aad,
            keyVersion: secretBlob.keyVersion,
            createdAt: secretBlob.createdAt,
            rotatedAt: secretBlob.rotatedAt ?? null,
            blobJson: secretBlob,
          });
        }
        await this.#initializeConnectionPhysicalOwner(connection, transaction, connectionOwnerAccountId);
        return true;
      });
    } catch (error) {
      // A concurrent connection/blob insert can win after the observation
      // query. The SQL transaction has already rolled back here, so report
      // the create-only collision without exposing a half-written pair.
      if (isUniqueConstraintViolation(error)) return false;
      throw error;
    }
  }

  async createConnectionIfAbsent(
    connection: ProviderConnection,
  ): Promise<boolean> {
    const inserted = await this.#db
      .insert(pgSchema.connections)
      .values({
        id: connection.id,
        workspaceId: connection.workspaceId ?? null,
        ownerAccountId: connection.ownerAccountId ?? null,
        provider: connection.provider,
        status: connection.status,
        connectionJson: connection,
        createdAt: connection.createdAt,
        updatedAt: connection.updatedAt,
      })
      .onConflictDoNothing({ target: pgSchema.connections.id })
      .returning({ id: pgSchema.connections.id });
    if (inserted.length === 1) await this.#initializeConnectionPhysicalOwner(connection);
    return inserted.length === 1;
  }

  async replaceConnectionIfUnchanged(
    expected: ProviderConnection,
    replacement: ProviderConnection,
  ): Promise<boolean> {
    if (replacement.id !== expected.id || replacement.ownerAccountId !== expected.ownerAccountId) return false;

    const updated = await this.#db
      .update(pgSchema.connections)
      .set({
        workspaceId: replacement.workspaceId ?? null,
        ...(replacement.ownerAccountId !== undefined
          ? { ownerAccountId: replacement.ownerAccountId }
          : {}),
        provider: replacement.provider,
        status: replacement.status,
        connectionJson: replacement,
        createdAt: replacement.createdAt,
        updatedAt: replacement.updatedAt,
      })
      .where(
        and(
          eq(pgSchema.connections.id, expected.id),
          pgConnectionSnapshotJsonWhere(expected),
        ),
      )
      .returning({ id: pgSchema.connections.id });
    return updated.length === 1;
  }

  async markConnectionExpiredIfUnchanged(
    input: MarkConnectionExpiredIfUnchangedInput,
  ): Promise<boolean> {
    const prepared = prepareConnectionExpiration(input);
    if (prepared === undefined) return false;
    return await this.replaceConnectionIfUnchanged(
      prepared.expectedConnection,
      prepared.replacement,
    );
  }

  async revokeConnectionIfUnchanged(
    input: RevokeConnectionIfUnchangedInput,
  ): Promise<boolean> {
    // Snapshot and validate before opening the transaction. Workspace-scoped
    // callers must supply the authority captured for this exact operation;
    // operator-scoped rows intentionally carry no Workspace fence.
    const {
      expectedConnection,
      expectedWorkspaceManagementAuthority,
      actorAuthority,
    } = prepareConnectionRevocation(input);
    return await this.#client.transaction(async (transaction) => {
      if (expectedConnection.scope === "workspace") {
        const workspaceId = expectedConnection.workspaceId;
        if (workspaceId === undefined) {
          throw new TypeError(
            "Workspace Connection revocation requires a Workspace id",
          );
        }
        const management = await pgWorkspaceManagementForTransaction(
          transaction,
          workspaceId,
        );
        assertWorkspaceManagementAdmission(
          management,
          workspaceId,
          expectedWorkspaceManagementAuthority,
        );
        if (
          !(await this.#connectionActorAuthorityMatches(
            transaction,
            actorAuthority,
          ))
        ) {
          return false;
        }
      }

      // After the Workspace/member authority snapshot above, lock the
      // Connection row before comparing or deleting it. A stale or missing
      // row returns false without touching an orphan/current blob.
      const locked = await transaction.query<{
        readonly id: string;
        readonly connectionJson: unknown;
      }>(
        `select id, connection_json as "connectionJson"
           from takosumi_connections
          where id = $1
          for update`,
        [expectedConnection.id],
      );
      const row = locked.rows[0];
      if (row === undefined) return false;
      const current = parseJson(row.connectionJson);
      if (current === null || typeof current !== "object" || Array.isArray(current)) {
        return false;
      }

      const db = this.#drizzleForClient(transaction);
      const deleted = await db
        .delete(pgSchema.connections)
        .where(
          and(
            eq(pgSchema.connections.id, expectedConnection.id),
            expectedConnection.workspaceId === undefined
              ? isNull(pgSchema.connections.workspaceId)
              : eq(
                  pgSchema.connections.workspaceId,
                  expectedConnection.workspaceId,
                ),
            eq(pgSchema.connections.provider, expectedConnection.provider),
            eq(pgSchema.connections.status, expectedConnection.status),
            pgConnectionSnapshotJsonWhere(expectedConnection),
            eq(pgSchema.connections.createdAt, expectedConnection.createdAt),
            eq(pgSchema.connections.updatedAt, expectedConnection.updatedAt),
          ),
        )
        .returning({ id: pgSchema.connections.id });
      if (deleted.length === 0) return false;

      // Remove whichever sealed material is currently attached to this exact
      // Connection. Blob rotation is not part of the Connection CAS.
      await db
        .delete(pgSchema.secretBlobs)
        .where(eq(pgSchema.secretBlobs.connectionId, expectedConnection.id));
      return true;
    });
  }

  async commitConnectionTestResult(
    input: CommitConnectionTestResultInput,
  ): Promise<boolean> {
    // Snapshot and validate before opening asynchronous SQL work. The
    // expected blob is an explicit observation: null means the owner was
    // absent, not that the material predicate should be skipped.
    const {
      expectedConnection,
      expectedSecretBlob,
      replacement,
      replacementSecretBlob,
      expectedWorkspaceManagementAuthority,
      actorAuthority,
    } = prepareConnectionTestResult(input);

    return await this.#client.transaction(async (transaction) => {
      if (expectedConnection.workspaceId !== undefined) {
        const management = await pgWorkspaceManagementForTransaction(
          transaction,
          expectedConnection.workspaceId,
        );
        assertWorkspaceManagementAdmission(
          management,
          expectedConnection.workspaceId,
          expectedWorkspaceManagementAuthority,
        );
        if (
          !(await this.#connectionActorAuthorityMatches(
            transaction,
            actorAuthority,
          ))
        ) {
          return false;
        }
      }

      // After the Workspace/member authority snapshot above, lock the
      // Connection first, then whichever sealed-material row is currently
      // attached. Raw blob writers do not acquire the Connection lock, so the
      // final UPDATE below repeats the full blob predicate to linearize a
      // rotation or a null->present insertion that races this observation.
      const lockedConnection = await transaction.query<{
        readonly id: string;
        readonly workspaceId: string | null;
        readonly provider: string;
        readonly status: string;
        readonly connectionJson: unknown;
        readonly createdAt: string;
        readonly updatedAt: string;
      }>(
        `select id,
                space_id as "workspaceId",
                provider,
                status,
                connection_json as "connectionJson",
                created_at as "createdAt",
                updated_at as "updatedAt"
           from takosumi_connections
          where id = $1
          for update`,
        [expectedConnection.id],
      );
      const connectionRow = lockedConnection.rows[0];
      if (connectionRow === undefined) return false;
      const currentJson = parseJson(connectionRow.connectionJson);
      if (
        currentJson === null ||
        typeof currentJson !== "object" ||
        Array.isArray(currentJson)
      ) {
        return false;
      }

      await transaction.query(
        `select id
           from takosumi_connection_secret_blobs
          where connection_id = $1
          for update`,
        [expectedConnection.id],
      );

      const db = this.#drizzleForClient(transaction);
      const connectionFence = and(
        eq(pgSchema.connections.id, expectedConnection.id),
        expectedConnection.workspaceId === undefined
          ? isNull(pgSchema.connections.workspaceId)
          : eq(
              pgSchema.connections.workspaceId,
              expectedConnection.workspaceId,
            ),
        eq(pgSchema.connections.provider, expectedConnection.provider),
        eq(pgSchema.connections.status, expectedConnection.status),
        pgConnectionSnapshotJsonWhere(expectedConnection),
        eq(pgSchema.connections.createdAt, expectedConnection.createdAt),
        eq(pgSchema.connections.updatedAt, expectedConnection.updatedAt),
      )!;

      const blobFence = expectedSecretBlob === null
        ? notExists(
            db
              .select({ id: pgSchema.secretBlobs.id })
              .from(pgSchema.secretBlobs)
              .where(
                eq(
                  pgSchema.secretBlobs.connectionId,
                  expectedConnection.id,
                ),
              ),
          )
        : exists(
            db
              .select({ id: pgSchema.secretBlobs.id })
              .from(pgSchema.secretBlobs)
              .where(
                and(
                  eq(pgSchema.secretBlobs.id, expectedSecretBlob.id),
                  eq(
                    pgSchema.secretBlobs.connectionId,
                    expectedSecretBlob.connectionId,
                  ),
                  expectedSecretBlob.workspaceId === undefined
                    ? isNull(pgSchema.secretBlobs.workspaceId)
                    : eq(
                        pgSchema.secretBlobs.workspaceId,
                        expectedSecretBlob.workspaceId,
                      ),
                  eq(pgSchema.secretBlobs.kind, expectedSecretBlob.kind),
                  eq(
                    pgSchema.secretBlobs.ciphertext,
                    expectedSecretBlob.ciphertext,
                  ),
                  eq(
                    pgSchema.secretBlobs.encryptedDek,
                    expectedSecretBlob.encryptedDek,
                  ),
                  eq(pgSchema.secretBlobs.nonce, expectedSecretBlob.nonce),
                  eq(pgSchema.secretBlobs.aad, expectedSecretBlob.aad),
                  eq(
                    pgSchema.secretBlobs.keyVersion,
                    expectedSecretBlob.keyVersion,
                  ),
                  eq(
                    pgSchema.secretBlobs.createdAt,
                    expectedSecretBlob.createdAt,
                  ),
                  expectedSecretBlob.rotatedAt === undefined
                    ? isNull(pgSchema.secretBlobs.rotatedAt)
                    : eq(
                        pgSchema.secretBlobs.rotatedAt,
                        expectedSecretBlob.rotatedAt,
                      ),
                  sql`${pgSchema.secretBlobs.blobJson}::jsonb = ${JSON.stringify(expectedSecretBlob)}::jsonb`,
                ),
              ),
          );

      const updated = await db
        .update(pgSchema.connections)
        .set({
          workspaceId: replacement.workspaceId ?? null,
          ...(replacement.ownerAccountId !== undefined
            ? { ownerAccountId: replacement.ownerAccountId }
            : {}),
          provider: replacement.provider,
          status: replacement.status,
          connectionJson: replacement,
          createdAt: replacement.createdAt,
          updatedAt: replacement.updatedAt,
        })
        .where(and(connectionFence, blobFence))
        .returning({ id: pgSchema.connections.id });
      if (updated.length === 1 && replacementSecretBlob) {
        await db.update(pgSchema.secretBlobs).set({
          ciphertext: replacementSecretBlob.ciphertext, encryptedDek: replacementSecretBlob.encryptedDek,
          nonce: replacementSecretBlob.nonce, aad: replacementSecretBlob.aad,
          keyVersion: replacementSecretBlob.keyVersion, rotatedAt: replacementSecretBlob.rotatedAt ?? null,
          blobJson: replacementSecretBlob,
        }).where(eq(pgSchema.secretBlobs.connectionId, expectedConnection.id));
      }
      return updated.length === 1;
    });
  }

  async getConnection(id: string): Promise<ProviderConnection | undefined> {
    const connection = await this.#pgFirstJson<ProviderConnection>(
      pgSchema.connections,
      pgSchema.connections.connectionJson,
      eq(pgSchema.connections.id, id),
    );
    return connection ? (await this.#withConnectionOwners([connection]))[0] : undefined;
  }

  async listConnections(
    workspaceId: string,
  ): Promise<readonly ProviderConnection[]> {
    return await this.#withConnectionOwners(await this.#pgManyJson<ProviderConnection>(
      pgSchema.connections,
      pgSchema.connections.connectionJson,
      {
        where: eq(pgSchema.connections.workspaceId, workspaceId),
        orderBy: [
          asc(pgSchema.connections.createdAt),
          asc(pgSchema.connections.id),
        ],
      },
    ));
  }

  async listConnectionsPage(
    workspaceId: string,
    params: PageParams,
  ): Promise<Page<ProviderConnection>> {
    const limit = clampPageLimit(params.limit);
    const rows = await this.#pgManyJson<ProviderConnection>(
      pgSchema.connections,
      pgSchema.connections.connectionJson,
      {
        where: pgKeysetWhere(
          eq(pgSchema.connections.workspaceId, workspaceId),
          pgSchema.connections.createdAt,
          pgSchema.connections.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [
          asc(pgSchema.connections.createdAt),
          asc(pgSchema.connections.id),
        ],
        limit: limit + 1,
      },
    );
    return pageFromProbe(await this.#withConnectionOwners(rows), limit);
  }

  async listOperatorConnections(): Promise<readonly ProviderConnection[]> {
    const rows = await this.#pgManyJson<ProviderConnection>(
      pgSchema.connections,
      pgSchema.connections.connectionJson,
      {
        where: and(
          isNull(pgSchema.connections.workspaceId),
          sql`${pgSchema.connections.connectionJson}->>'scope'='operator'`,
        ),
        orderBy: [
          asc(pgSchema.connections.createdAt),
          asc(pgSchema.connections.id),
        ],
      },
    );
    return await this.#withConnectionOwners(rows);
  }

  async deleteConnection(id: string): Promise<boolean> {
    return await this.#pgDelete(
      pgSchema.connections,
      eq(pgSchema.connections.id, id),
    );
  }

  async putSecretBlob(blob: StoredSecretBlob): Promise<StoredSecretBlob> {
    await this.#pgUpsert(
      pgSchema.secretBlobs,
      {
        id: blob.id,
        connectionId: blob.connectionId,
        workspaceId: blob.workspaceId ?? null,
        kind: blob.kind,
        ciphertext: blob.ciphertext,
        encryptedDek: blob.encryptedDek,
        nonce: blob.nonce,
        aad: blob.aad,
        keyVersion: blob.keyVersion,
        createdAt: blob.createdAt,
        rotatedAt: blob.rotatedAt ?? null,
        blobJson: blob,
      },
      {
        id: blob.id,
        workspaceId: blob.workspaceId ?? null,
        kind: blob.kind,
        ciphertext: blob.ciphertext,
        encryptedDek: blob.encryptedDek,
        nonce: blob.nonce,
        aad: blob.aad,
        keyVersion: blob.keyVersion,
        createdAt: blob.createdAt,
        rotatedAt: blob.rotatedAt ?? null,
        blobJson: blob,
      },
      pgSchema.secretBlobs.connectionId,
    );
    return blob;
  }

  async createSecretBlobIfAbsent(blob: StoredSecretBlob): Promise<boolean> {
    const inserted = await this.#db
      .insert(pgSchema.secretBlobs)
      .values({
        id: blob.id,
        connectionId: blob.connectionId,
        workspaceId: blob.workspaceId ?? null,
        kind: blob.kind,
        ciphertext: blob.ciphertext,
        encryptedDek: blob.encryptedDek,
        nonce: blob.nonce,
        aad: blob.aad,
        keyVersion: blob.keyVersion,
        createdAt: blob.createdAt,
        rotatedAt: blob.rotatedAt ?? null,
        blobJson: blob,
      })
      .onConflictDoNothing({ target: pgSchema.secretBlobs.connectionId })
      .returning({ id: pgSchema.secretBlobs.id });
    return inserted.length === 1;
  }

  async replaceSecretBlobIfCurrent(
    expected: StoredSecretBlob,
    replacement: StoredSecretBlob,
  ): Promise<boolean> {
    if (
      replacement.id !== expected.id ||
      replacement.connectionId !== expected.connectionId
    ) {
      throw new TypeError(
        "sealed material replacement must keep its owner reference",
      );
    }
    // One conditional UPDATE: the previous row stays intact until the new
    // one commits, and a concurrent writer's row is never overwritten.
    const updated = await this.#db
      .update(pgSchema.secretBlobs)
      .set({
        workspaceId: replacement.workspaceId ?? null,
        kind: replacement.kind,
        ciphertext: replacement.ciphertext,
        encryptedDek: replacement.encryptedDek,
        nonce: replacement.nonce,
        aad: replacement.aad,
        keyVersion: replacement.keyVersion,
        createdAt: replacement.createdAt,
        rotatedAt: replacement.rotatedAt ?? null,
        blobJson: replacement,
      })
      .where(
        and(
          eq(pgSchema.secretBlobs.connectionId, expected.connectionId),
          eq(pgSchema.secretBlobs.id, expected.id),
          eq(pgSchema.secretBlobs.ciphertext, expected.ciphertext),
          eq(pgSchema.secretBlobs.aad, expected.aad),
          eq(pgSchema.secretBlobs.keyVersion, expected.keyVersion),
          sql`${pgSchema.secretBlobs.blobJson}::jsonb = ${JSON.stringify(expected)}::jsonb`,
        ),
      )
      .returning({ id: pgSchema.secretBlobs.id });
    return updated.length === 1;
  }

  async getSecretBlob(
    connectionId: string,
  ): Promise<StoredSecretBlob | undefined> {
    return await this.#pgFirstJson<StoredSecretBlob>(
      pgSchema.secretBlobs,
      pgSchema.secretBlobs.blobJson,
      eq(pgSchema.secretBlobs.connectionId, connectionId),
    );
  }

  async deleteSecretBlob(connectionId: string): Promise<boolean> {
    return await this.#pgDelete(
      pgSchema.secretBlobs,
      eq(pgSchema.secretBlobs.connectionId, connectionId),
    );
  }

  // --- sources (public + internal hook-secret hash / lastSeenCommit) --------

  async putSource(source: StoredSource): Promise<StoredSource> {
    const values = {
      id: source.id,
      workspaceId: source.workspaceId,
      status: source.status,
      sourceJson: source,
      createdAt: source.createdAt,
      updatedAt: source.updatedAt,
    };
    const written = await this.#db.insert(pgSchema.sources).values(values)
      .onConflictDoUpdate({
        target: pgSchema.sources.id,
        set: values,
        setWhere: sql`(${pgSchema.sources.workspaceId} = ${source.workspaceId}
          and ${pgSchema.sources.sourceJson} ->> 'id' = ${pgSchema.sources.id}
          and ${pgSchema.sources.sourceJson} ->> 'workspaceId' = ${pgSchema.sources.workspaceId}
          and ${pgSchema.sources.sourceJson} ->> 'ownerCapsuleId' is not distinct from ${source.ownerCapsuleId ?? null}
          and ${pgSchema.sources.sourceJson} ->> 'createdByInstallPlanId' is not distinct from ${source.createdByInstallPlanId ?? null})`,
      }).returning({ id: pgSchema.sources.id });
    if (written.length !== 1) throw new SourceOwnershipConflictError(source.id);
    return source;
  }

  async rotateSourceHookSecret(input: SourceHookSecretRotationInput): Promise<SourceHookSecretRotationResult> {
    assertSourceHookSecretRotationInput(input);
    const expected = input.expectedSource;
    return await this.#client.transaction(async (transaction) => {
      // Serialize with Workspace drain and guarded configuration writes.
      const management = await pgWorkspaceManagementForTransaction(transaction, expected.workspaceId);
      const rows = await transaction.query<PgStoredSourceRow>(
        `select id, space_id as "workspaceId", status, source_json as "sourceJson",
                created_at as "createdAt", updated_at as "updatedAt"
           from takosumi_sources where id = $1 for update`,
        [expected.id],
      );
      const current = rows.rows[0] ? sourceFromPgRow(rows.rows[0]) : undefined;
      if (!current || rows.rows[0]?.workspaceId !== expected.workspaceId ||
          await stableJsonDigest(current) !== await stableJsonDigest(expected)) {
        return { status: "conflict" as const };
      }
      assertWorkspaceManagementAdmission(management, expected.workspaceId, input.expectedWorkspaceManagementAuthority);
      const source = { ...current, hookSecretHash: input.hookSecretHash, updatedAt: input.updatedAt };
      const updated = await transaction.query<PgStoredSourceRow>(
        `update takosumi_sources as source_row
            set source_json = $1::jsonb, updated_at = $2
          where source_row.id = $3 and source_row.space_id = $4
            and source_row.status = $5 and source_row.created_at = $6
            and source_row.updated_at = $7 and source_row.source_json = $8::jsonb
            and exists (select 1 from takosumi_workspaces as workspace
                         where workspace.id = source_row.space_id
                           and workspace.management_state = 'active'
                           and workspace.management_epoch = $9)
        returning source_row.id, source_row.space_id as "workspaceId", source_row.status,
                  source_row.source_json as "sourceJson", source_row.created_at as "createdAt",
                  source_row.updated_at as "updatedAt"`,
        [JSON.stringify(source), source.updatedAt, expected.id, expected.workspaceId,
         expected.status, expected.createdAt, expected.updatedAt, JSON.stringify(expected),
         input.expectedWorkspaceManagementAuthority.managementEpoch],
      );
      const persisted = updated.rows[0] ? sourceFromPgRow(updated.rows[0]) : undefined;
      if (!persisted) return { status: "conflict" as const };
      const event = input.activity;
      // A duplicate Activity id throws and rolls the Source UPDATE back.
      await transaction.query(
        `insert into takosumi_audit_events
          (id, space_id, actor_id, action, target_type, target_id, run_id, event_json, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
        [event.id, event.workspaceId, event.actorId ?? null, event.action,
         event.targetType, event.targetId, event.runId ?? null, JSON.stringify(event), event.createdAt],
      );
      return { status: "rotated" as const, source: persisted };
    });
  }

  async writeSourceConfiguration(
    input: SourceConfigurationWriteInput,
  ): Promise<SourceConfigurationWriteResult> {
    assertSourceConfigurationWriteInput(input);
    const source = input.source;
    return await this.#client.transaction(async (transaction) => {
      // Workspace is the outer lock for every guarded Source configuration
      // write. The source row is then locked and compared while that same
      // persisted Workspace remains pinned for the eventual CAS.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        source.workspaceId,
      );
      const currentRows = await transaction.query<PgStoredSourceRow>(
        `select id,
                space_id as "workspaceId",
                status,
                source_json as "sourceJson",
                created_at as "createdAt",
                updated_at as "updatedAt"
           from takosumi_sources
          where id = $1
          for update`,
        [source.id],
      );
      const currentRow = currentRows.rows[0];
      if (input.expectedOwnerCapsule) {
        const rows = await transaction.query<{ capsuleJson: unknown }>(
          `select installation_json as "capsuleJson" from takosumi_capsules
           where id = $1 and space_id = $2 for update`,
          [input.expectedOwnerCapsule.id, source.workspaceId],
        );
        if (!rows.rows[0] || stableStringify(parseJson(rows.rows[0].capsuleJson)) !==
          stableStringify(input.expectedOwnerCapsule)) return { status: "conflict" as const };
        if (input.expectedSource?.ownerCapsuleId === undefined) {
          const other = await transaction.query<{ id: string }>(
            `select id from takosumi_capsules where space_id = $1 and id <> $2
              and (source_id = $3 or installation_json ->> 'sourceId' = $3)
              and status <> 'destroyed' limit 1 for update`,
            [source.workspaceId, input.expectedOwnerCapsule.id, source.id],
          );
          if (other.rows.length) return { status: "conflict" as const };
        }
      }


      // A Source id is globally unique. An id physically owned by another
      // Workspace is a conflict and must never be rebound by the candidate.
      if (currentRow && currentRow.workspaceId !== source.workspaceId) {
        return { status: "conflict" as const };
      }
      const current = currentRow
        ? sourceFromPgRow(currentRow)
        : undefined;
      if (currentRow && !current) {
        // Treat a physically/JSON-inconsistent row as an immutable conflict;
        // no caller payload is allowed to repair its ownership or identity.
        return { status: "conflict" as const };
      }
      if (current && (current.ownerCapsuleId !== source.ownerCapsuleId ||
        current.createdByInstallPlanId !== source.createdByInstallPlanId)) {
        return { status: "conflict" as const };
      }

      if (current) {
        // CREATE-only calls cannot overwrite an existing Source, even when the
        // candidate happens to be byte-for-byte identical. An exact candidate
        // is instead an observation-only replay, including the create-shaped
        // call used to retry a stopped request. This replay intentionally wins
        // before evaluating a stale expectedSource: no write can be performed
        // by this branch, so it remains safe and idempotent.
        const currentDigest = await stableJsonDigest(current);
        const candidateDigest = await stableJsonDigest(source);
        if (candidateDigest === currentDigest) {
          // Exact replay is an observation-only read and remains available
          // while Workspace management is draining or frozen.
          return { status: "replayed" as const, source: current };
        }
        if (input.expectedSource === undefined) {
          return { status: "conflict" as const };
        }
        const expectedDigest = await stableJsonDigest(input.expectedSource);
        if (currentDigest !== expectedDigest) {
          return { status: "conflict" as const };
        }

        assertWorkspaceManagementAdmission(
          management,
          source.workspaceId,
          input.expectedWorkspaceManagementAuthority,
        );
        const expectedEpochPredicate =
          input.expectedWorkspaceManagementAuthority === undefined
            ? ""
            : "\n                   and workspace.management_epoch = $11";
        const updated = await transaction.query<PgStoredSourceRow>(
          `update takosumi_sources as source_row
              set status = $1,
                  source_json = $2::jsonb,
                  created_at = $3,
                  updated_at = $4
            where source_row.id = $5
              and source_row.space_id = $6
              and source_row.status = $8
              and source_row.created_at = $9
              and source_row.updated_at = $10
              and source_row.source_json = $7::jsonb
              and exists (
                select 1
                  from takosumi_workspaces as workspace
                 where workspace.id = source_row.space_id
                   and workspace.management_state = 'active'${expectedEpochPredicate}
              )
          returning source_row.id,
                    source_row.space_id as "workspaceId",
                    source_row.status,
                    source_row.source_json as "sourceJson",
                    source_row.created_at as "createdAt",
                    source_row.updated_at as "updatedAt"`,
          [
            source.status,
            JSON.stringify(source),
            source.createdAt,
            source.updatedAt,
            source.id,
            source.workspaceId,
            JSON.stringify(input.expectedSource),
            input.expectedSource.status,
            input.expectedSource.createdAt,
            input.expectedSource.updatedAt,
            ...(input.expectedWorkspaceManagementAuthority === undefined
              ? []
              : [input.expectedWorkspaceManagementAuthority.managementEpoch]),
          ],
        );
        const updatedRow = updated.rows[0];
        const persisted = updatedRow
          ? sourceFromPgRow(updatedRow)
          : undefined;
        return persisted
          ? { status: "updated" as const, source: persisted }
          : { status: "conflict" as const };
      }

      // A missing expectedSource is the only path that can create a Source.
      if (input.expectedSource !== undefined) {
        return { status: "conflict" as const };
      }
      assertWorkspaceManagementAdmission(
        management,
        source.workspaceId,
        input.expectedWorkspaceManagementAuthority,
      );
      const expectedEpochPredicate =
        input.expectedWorkspaceManagementAuthority === undefined
          ? ""
          : "\n             and workspace.management_epoch = $7";
      const inserted = await transaction.query<PgStoredSourceRow>(
        `insert into takosumi_sources
          (id, space_id, status, source_json, created_at, updated_at)
         select $1, workspace.id, $2, $3::jsonb, $4, $5
           from takosumi_workspaces as workspace
          where workspace.id = $6
            and workspace.management_state = 'active'${expectedEpochPredicate}
         on conflict (id) do nothing
         returning id,
                   space_id as "workspaceId",
                   status,
                   source_json as "sourceJson",
                   created_at as "createdAt",
                   updated_at as "updatedAt"`,
        [
          source.id,
          source.status,
          JSON.stringify(source),
          source.createdAt,
          source.updatedAt,
          source.workspaceId,
          ...(input.expectedWorkspaceManagementAuthority === undefined
            ? []
            : [input.expectedWorkspaceManagementAuthority.managementEpoch]),
        ],
      );
      const insertedRow = inserted.rows[0];
      const persisted = insertedRow
        ? sourceFromPgRow(insertedRow)
        : undefined;
      if (persisted) return { status: "created" as const, source: persisted };

      // Distinguish an id collision from a lost Workspace admission without
      // writing anything in either case.
      const afterRows = await transaction.query<PgStoredSourceRow>(
        `select id,
                space_id as "workspaceId",
                status,
                source_json as "sourceJson",
                created_at as "createdAt",
                updated_at as "updatedAt"
           from takosumi_sources
          where id = $1
          limit 1`,
        [source.id],
      );
      if (afterRows.rows[0]) return { status: "conflict" as const };
      // The preflight assertion above protects normal paths; this second
      // assertion turns a predicate miss (including a stale epoch) into the
      // typed admission error without fabricating a Source result.
      assertWorkspaceManagementAdmission(
        undefined,
        source.workspaceId,
        input.expectedWorkspaceManagementAuthority,
      );
      return { status: "conflict" as const };
    });
  }

  async getSource(id: string): Promise<StoredSource | undefined> {
    return await this.#pgFirstJson<StoredSource>(
      pgSchema.sources,
      pgSchema.sources.sourceJson,
      eq(pgSchema.sources.id, id),
    );
  }

  async listSources(workspaceId?: string): Promise<readonly StoredSource[]> {
    return await this.#pgManyJson<StoredSource>(
      pgSchema.sources,
      pgSchema.sources.sourceJson,
      {
        where:
          workspaceId === undefined
            ? undefined
            : eq(pgSchema.sources.workspaceId, workspaceId),
        orderBy: [asc(pgSchema.sources.createdAt), asc(pgSchema.sources.id)],
      },
    );
  }

  /** Operator-only Source migration. This is deliberately not on the ordinary control port. */
  async listSourceIds(): Promise<readonly string[]> {
    const rows = await this.#client.query<{ id: string }>(
      `select id from takosumi_sources order by id`,
    );
    return rows.rows.map((row) => row.id);
  }

  async readGroup(sourceId: string): Promise<SourceOwnershipMigrationGroup | undefined> {
    return await this.#client.transaction(async (transaction) => {
      await transaction.query(`set transaction isolation level repeatable read read only`);
      return await pgReadSourceOwnershipGroup(transaction, sourceId);
    });
  }

  async commitGroup(input: SourceOwnershipMigrationMutation): Promise<"committed" | "conflict"> {
    const mutation = structuredClone(input);
    try {
      return await this.#client.transaction(async (transaction) => {
        await transaction.query(`set transaction isolation level serializable`);
        // Workspace is the outer lock used by the ordinary dependent writers.
        const management = await pgWorkspaceManagementForTransaction(
          transaction, mutation.expected.source.workspaceId,
        );
        if (!management) return "conflict" as const;
        const observed = await pgReadSourceOwnershipGroup(transaction, mutation.sourceId);
        if (!observed || stableStringify(observed) !== stableStringify(mutation.expected) ||
          inventorySourceOwnershipGroup(observed).action !== mutation.action ||
          observed.inFlightRunIds.length !== 0) return "conflict" as const;
        await pgCommitSourceOwnershipGroup(transaction, mutation);
        return "committed" as const;
      });
    } catch (error) {
      // A concurrent insertion or update can cause a serializable retry error.
      // The operator must re-inventory and re-copy explicitly, never blind-retry.
      if (typeof error === "object" && error !== null &&
        "code" in error && (error.code === "40001" || error.code === "40P01" ||
          error.code === "23505")) {
        return "conflict";
      }
      throw error;
    }
  }

  async listAutoSyncSourcesDue(limit: number): Promise<readonly StoredSource[]> {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const sources = pgSchema.sources;
    const latestRunAt = sql<string | null>`(
      select r.created_at from takosumi_runs r
      where r.source_id = ${sources.id} and r.kind = ${RUN_KIND_SOURCE_SYNC}
      order by r.created_at desc, r.id desc
      limit 1
    )`;
    const rows = await this.#db.select({ sourceJson: sources.sourceJson })
      .from(sources)
      .where(sql`${sources.sourceJson} ->> 'status' = 'active'
        and ${sources.sourceJson} ->> 'autoSync' = 'true'
        and exists (
          select 1 from takosumi_workspaces workspace
          where workspace.id = ${sources.workspaceId}
            and workspace.management_state = 'active'
        )
        and (
          ${sources.sourceJson} ->> 'ownerCapsuleId' is null
          or exists (
            select 1 from takosumi_capsules owner
            where owner.id = ${sources.sourceJson} ->> 'ownerCapsuleId'
              and owner.space_id = ${sources.workspaceId}
              and owner.source_id = ${sources.id}
              and owner.status not in ('disabled', 'uninstalled', 'destroyed')
              and owner.current_state_version_id is not null
          )
        )
        and not (
          ${sources.sourceJson} ->> 'defaultRef' ~* '^[0-9a-f]{40}$'
          and lower(${sources.sourceJson} ->> 'defaultRef') = lower(coalesce(${sources.sourceJson} ->> 'lastSeenCommit', ''))
        )`)
      .orderBy(
        sql`greatest(${sources.sourceJson} ->> 'lastAutoSyncAttemptAt', ${latestRunAt}) asc nulls first`,
        asc(sources.createdAt),
        asc(sources.id),
      )
      .limit(Math.floor(limit));
    return rows.map(({ sourceJson }) => parseJson(sourceJson) as StoredSource);
  }

  async listSourcesPage(
    workspaceId: string,
    params: PageParams,
    viewer?: AppListViewer,
  ): Promise<Page<StoredSource>> {
    const limit = clampPageLimit(params.limit);
    const rows = await this.#withAppListViewer(viewer, (visibleTo) => this.#pgManyJson<StoredSource>(
      pgSchema.sources,
      pgSchema.sources.sourceJson,
      {
        where: pgKeysetWhere(
          and(
            eq(pgSchema.sources.workspaceId, workspaceId),
            visibleTo ? sql`not ${pgSourceHidden({
              id: sql`${pgSchema.sources.id}`,
              workspaceId: sql`${pgSchema.sources.workspaceId}`,
              json: sql`${pgSchema.sources.sourceJson}`,
            }, visibleTo)}` : undefined,
          ),
          pgSchema.sources.createdAt,
          pgSchema.sources.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [asc(pgSchema.sources.createdAt), asc(pgSchema.sources.id)],
        limit: limit + 1,
      },
    ));
    return pageFromProbe(rows, limit);
  }

  async listAllSourcesPage(params: PageParams): Promise<Page<StoredSource>> {
    const limit = clampPageLimit(params.limit);
    const rows = await this.#pgManyJson<StoredSource>(
      pgSchema.sources,
      pgSchema.sources.sourceJson,
      {
        where: pgKeysetWhere(
          undefined,
          pgSchema.sources.createdAt,
          pgSchema.sources.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [asc(pgSchema.sources.createdAt), asc(pgSchema.sources.id)],
        limit: limit + 1,
      },
    );
    return pageFromProbe(rows, limit);
  }

  async deleteSource(id: string, expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority): Promise<boolean> {
    if (expectedWorkspaceManagementAuthority === undefined) {
      return await this.#pgDelete(pgSchema.sources, eq(pgSchema.sources.id, id));
    }
    const authority = expectedWorkspaceManagementAuthority;
    assertWorkspaceManagementAuthorityInput(authority, authority.workspaceId);
    return await this.#client.transaction(async (transaction) => {
      // Hold the same outer Workspace lock as drain and Source configuration.
      assertWorkspaceManagementAdmission(
        await pgWorkspaceManagementForTransaction(transaction, authority.workspaceId),
        authority.workspaceId,
        authority,
      );
      const rows = await this.#drizzleForClient(transaction)
        .delete(pgSchema.sources)
        .where(and(eq(pgSchema.sources.id, id), eq(pgSchema.sources.workspaceId, authority.workspaceId)))
        .returning({ id: pgSchema.sources.id });
      return rows.length === 1;
    });
  }

  async deleteSourceWithActivity(input: DeleteSourceWithActivityInput): Promise<DeleteSourceWithActivityResult> {
    const { expectedSource, expectedWorkspaceManagementAuthority, activity } = structuredClone(input);
    assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, expectedSource.workspaceId);
    return await this.#client.transaction(async (transaction) => {
      const management = await pgWorkspaceManagementForTransaction(transaction, expectedSource.workspaceId);
      if (management === undefined) return { status: "not_found" as const };
      try {
        assertWorkspaceManagementAdmission(management, expectedSource.workspaceId, expectedWorkspaceManagementAuthority);
      } catch {
        return { status: "conflict" as const };
      }
      const rows = await transaction.query<PgStoredSourceRow>(
        `select id, space_id as "workspaceId", status, source_json as "sourceJson",
                created_at as "createdAt", updated_at as "updatedAt"
           from takosumi_sources where id = $1 for update`,
        [expectedSource.id],
      );
      const currentRow = rows.rows[0];
      const current = currentRow ? sourceFromPgRow(currentRow) : undefined;
      if (!current) return { status: "not_found" as const };
      if (current.workspaceId !== expectedSource.workspaceId) return { status: "not_found" as const };
      if (stableStringify(current) !== stableStringify(expectedSource)) return { status: "conflict" as const };
      if (current.ownerCapsuleId || current.retiringAt) {
        return { status: "blocked" as const, blockers: ["source_retirement_required"] };
      }
      const history = await transaction.query(
        `select 1 from takosumi_source_snapshots where source_id = $1
         union all
         select 1 from takosumi_runs where source_id = $1 and kind = 'source_sync'
         limit 1`, [current.id],
      );
      if (history.rows.length > 0) {
        return { status: "blocked" as const, blockers: ["source_retirement_required"] };
      }
      const refCapsule = await transaction.query(
        `select 1 from takosumi_capsules where source_id = $1 and status <> 'destroyed' limit 1`,
        [expectedSource.id],
      );
      if (refCapsule.rows.length > 0) {
        return { status: "blocked" as const, blockers: ["source_referenced_by_capsule"] };
      }
      const inflightDirect = await transaction.query(
        `select 1 from takosumi_runs where source_id = $1 and status in ('queued', 'running') limit 1`,
        [expectedSource.id],
      );
      if (inflightDirect.rows.length > 0) {
        return { status: "blocked" as const, blockers: ["source_has_in_flight_run"] };
      }
      const inflightCapsule = await transaction.query(
        `select 1 from takosumi_runs r where r.status in ('queued', 'running')
           and r.installation_id in (select id from takosumi_capsules where source_id = $1) limit 1`,
        [expectedSource.id],
      );
      if (inflightCapsule.rows.length > 0) {
        return { status: "blocked" as const, blockers: ["source_has_in_flight_run"] };
      }
      const inflightWorkspaceSource = await transaction.query(
        `select 1 from takosumi_runs where space_id = $1 and source_id = $2 and status in ('queued', 'running') limit 1`,
        [expectedSource.workspaceId, expectedSource.id],
      );
      if (inflightWorkspaceSource.rows.length > 0) {
        return { status: "blocked" as const, blockers: ["source_has_in_flight_run"] };
      }
      const deleted = await this.#drizzleForClient(transaction)
        .delete(pgSchema.sources)
        .where(and(eq(pgSchema.sources.id, expectedSource.id), eq(pgSchema.sources.workspaceId, expectedSource.workspaceId)))
        .returning({ id: pgSchema.sources.id });
      if (deleted.length !== 1) return { status: "not_found" as const };
      await transaction.query(
        `insert into takosumi_audit_events
          (id, space_id, actor_id, action, target_type, target_id, run_id, event_json, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
        [activity.id, activity.workspaceId, activity.actorId ?? null, activity.action,
         activity.targetType, activity.targetId, activity.runId ?? null, JSON.stringify(activity), activity.createdAt],
      );
      return { status: "deleted" as const, source: current };
    });
  }

  async sourceLifecycleBlockers(sourceId: string, workspaceId: string): Promise<readonly string[]> {
    const result = await this.#client.query<{ live: boolean; inflight: boolean }>(`
      select exists (select 1 from takosumi_capsules c where c.space_id = $2
        and (c.source_id = $1 or c.installation_json ->> 'sourceId' = $1)
        and not coalesce((c.status = 'destroyed' and c.installation_json ->> 'status' = 'destroyed'
          and c.installation_json ->> 'id' = c.id
          and c.installation_json ->> 'workspaceId' = c.space_id
          and c.installation_json ->> 'sourceId' = c.source_id), false)) as live,
      exists (select 1 from takosumi_runs r where r.space_id = $2
        and (r.status in ('queued','running') or r.run_json ->> 'status' in ('queued','running'))
        and (r.source_id = $1 or r.run_json ->> 'sourceId' = $1
          or r.installation_id in (select c.id from takosumi_capsules c
            where c.source_id = $1 or c.installation_json ->> 'sourceId' = $1)
          or r.run_json ->> 'capsuleId' in (select c.id from takosumi_capsules c
            where c.source_id = $1 or c.installation_json ->> 'sourceId' = $1))) as inflight`,
      [sourceId, workspaceId]);
    const row = result.rows[0];
    return [...(row?.live ? ["source_referenced_by_capsule"] : []),
      ...(row?.inflight ? ["source_has_in_flight_run"] : [])];
  }

  async retireSource(input: RetireSourceInput): Promise<RetireSourceResult> {
    const { expectedSource, expectedWorkspaceManagementAuthority, activity } = structuredClone(input);
    assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, expectedSource.workspaceId);
    return await this.#client.transaction(async (transaction) => {
      const management = await pgWorkspaceManagementForTransaction(transaction, expectedSource.workspaceId);
      if (management === undefined) return { status: "not_found" as const };
      try {
        assertWorkspaceManagementAdmission(management, expectedSource.workspaceId, expectedWorkspaceManagementAuthority);
      } catch {
        return { status: "conflict" as const };
      }
      const rows = await transaction.query<PgStoredSourceRow>(
        `select id, space_id as "workspaceId", status, source_json as "sourceJson",
                created_at as "createdAt", updated_at as "updatedAt"
           from takosumi_sources where id = $1 for update`, [expectedSource.id],
      );
      const current = rows.rows[0] ? sourceFromPgRow(rows.rows[0]) : undefined;
      if (!current || current.workspaceId !== expectedSource.workspaceId) return { status: "not_found" as const };
      if (stableStringify(current) !== stableStringify(expectedSource) ||
        current.status !== "disabled" || current.autoSync || !current.retiringAt)
        return { status: "conflict" as const };
      let missingOwnerReservation = false;
      if (current.ownerCapsuleId) {
        const owners = await transaction.query<{
          id: string; workspaceId: string; sourceId: string | null; status: string; capsuleJson: unknown;
        }>(`select id, space_id as "workspaceId", source_id as "sourceId", status,
                   installation_json as "capsuleJson"
              from takosumi_capsules where id = $1`, [current.ownerCapsuleId]);
        const owner = owners.rows[0];
        const record = owner ? parseJson(owner.capsuleJson) as Capsule : undefined;
        if (!owner && isInstallPlanSourceReservation(current)) {
          missingOwnerReservation = true;
        } else if (!owner || !record || owner.id !== current.ownerCapsuleId ||
          owner.workspaceId !== current.workspaceId || owner.sourceId !== current.id ||
          owner.status !== "destroyed" || record.id !== owner.id ||
          record.workspaceId !== owner.workspaceId || record.sourceId !== owner.sourceId ||
          record.status !== owner.status) {
          return { status: "blocked" as const, blockers: ["source_owner_not_destroyed"] };
        }
      }
      const live = await transaction.query(
        missingOwnerReservation
          ? `select 1 from takosumi_capsules where source_id = $1
              or installation_json ->> 'sourceId' = $1 or id = $2 limit 1`
          : `select 1 from takosumi_capsules where source_id = $1 and status <> 'destroyed' limit 1`,
        missingOwnerReservation ? [current.id, current.ownerCapsuleId] : [current.id],
      );
      if (live.rows.length) return { status: "blocked" as const, blockers: ["source_referenced_by_capsule"] };
      const inflight = await transaction.query(
        `select 1 from takosumi_runs where status in ('queued', 'running')
          and (source_id = $1 or installation_id in
            (select id from takosumi_capsules where source_id = $1)) limit 1`, [current.id],
      );
      if (inflight.rows.length) return { status: "blocked" as const, blockers: ["source_has_in_flight_run"] };
      const census = await transaction.query<{ snapshots: string; runs: string }>(
        `select (select count(*) from takosumi_source_snapshots where source_id = $1) as snapshots,
                (select count(*) from takosumi_runs where source_id = $1 and kind = 'source_sync') as runs`,
        [current.id],
      );
      if (Number(census.rows[0]?.snapshots) !== input.expectedSnapshotCount ||
        Number(census.rows[0]?.runs) !== input.expectedSourceSyncRunCount)
        return { status: "conflict" as const };
      const deleted = await transaction.query(
        `delete from takosumi_sources s where id = $1 and space_id = $2
          and (not $3::boolean or not exists (select 1 from takosumi_capsules c
            where c.id = $4 or c.source_id = s.id or c.installation_json ->> 'sourceId' = s.id))
          returning id`,
        [current.id, current.workspaceId, missingOwnerReservation, current.ownerCapsuleId ?? null],
      );
      if (deleted.rows.length !== 1) return { status: "conflict" as const };
      await transaction.query(`delete from takosumi_source_snapshots where source_id = $1`, [current.id]);
      await transaction.query(
        `insert into takosumi_audit_events
          (id, space_id, actor_id, action, target_type, target_id, run_id, event_json, created_at)
         values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
        [activity.id, activity.workspaceId, activity.actorId ?? null, activity.action,
         activity.targetType, activity.targetId, activity.runId ?? null, JSON.stringify(activity), activity.createdAt],
      );
      return { status: "deleted" as const, source: current };
    });
  }

  async putSourceSnapshot(snapshot: SourceSnapshot): Promise<SourceSnapshot> {
    const normalized = normalizeSourceSnapshotRecord(snapshot);
    await this.#pgUpsert(pgSchema.sourceSnapshots, {
      id: normalized.id,
      sourceId: normalized.sourceId,
      snapshotJson: normalized,
      fetchedAt: normalized.fetchedAt,
    });
    return normalized;
  }

  async getSourceSnapshot(id: string): Promise<SourceSnapshot | undefined> {
    return normalizeOptionalSourceSnapshotRecord(
      await this.#pgFirstJson<SourceSnapshot>(
        pgSchema.sourceSnapshots,
        pgSchema.sourceSnapshots.snapshotJson,
        eq(pgSchema.sourceSnapshots.id, id),
      ),
    );
  }

  async getLatestSourceSnapshotForLane(input: {
    readonly sourceId: string;
    readonly workspaceId: string;
    readonly url: string;
    readonly ref: string;
    readonly path: string;
  }): Promise<SourceSnapshot | undefined> {
    return (await this.#pgLatestSourceSnapshotLaneRow(input))?.snapshot;
  }

  async #pgLatestSourceSnapshotLaneRow(input: {
    readonly sourceId: string;
    readonly workspaceId: string;
    readonly url: string;
    readonly ref: string;
    readonly path: string;
  }): Promise<{ readonly snapshot: SourceSnapshot; readonly rawJson: SourceSnapshot } | undefined> {
    const snapshots = pgSchema.sourceSnapshots;
    const rows = await this.#db.select({ snapshotJson: snapshots.snapshotJson })
      .from(snapshots)
      .where(and(
        eq(snapshots.sourceId, input.sourceId),
        sql`${snapshots.snapshotJson} ->> 'workspaceId' = ${input.workspaceId}`,
        sql`${snapshots.snapshotJson} ->> 'url' = ${input.url}`,
        sql`${snapshots.snapshotJson} ->> 'ref' = ${input.ref}`,
        sql`${snapshots.snapshotJson} ->> 'path' = ${input.path}`,
      ))
      .orderBy(desc(snapshots.fetchedAt), desc(snapshots.id))
      .limit(1);
    if (!rows[0]) return undefined;
    const rawJson = parseJson(rows[0].snapshotJson) as SourceSnapshot;
    return { snapshot: normalizeSourceSnapshotRecord(rawJson), rawJson };
  }

  async hasSourceSnapshotArchiveReference(archiveRef: string, sourceId?: string): Promise<boolean> {
    const snapshots = pgSchema.sourceSnapshots;
    const rows = await this.#db.select({ id: snapshots.id })
      .from(snapshots)
      .where(and(sql`${snapshots.snapshotJson} ->> 'archiveRef' = ${archiveRef}`,
        sourceId === undefined ? undefined : eq(snapshots.sourceId, sourceId)))
      .limit(1);
    return rows.length !== 0;
  }

  async hasForeignSourceArchiveReference(archiveRef: string, sourceId: string): Promise<boolean> {
    const rows = await this.#client.query(
      POSTGRES_FOREIGN_SOURCE_ARCHIVE_REFERENCE_QUERY, [archiveRef, sourceId],
    );
    return rows.rows.length !== 0;
  }

  async sourceRetirementArchiveBlocker(sourceId: string, prefix: string): Promise<"outside_scope" | "foreign_reference" | undefined> {
    const rows = await this.#client.query<{ blocker: "outside_scope" | "foreign_reference" }>(
      POSTGRES_SOURCE_RETIREMENT_ARCHIVE_BLOCKER_QUERY, [sourceId, prefix]);
    return rows.rows[0]?.blocker;
  }

  async listSourceRetirementArchiveRefsPage(sourceId: string, after: string | undefined, limit: number, prefix: string): Promise<{
    readonly archiveRefs: readonly string[]; readonly hasMore: boolean;
    readonly snapshotCount: number; readonly sourceSyncRunCount: number;
  }> {
    const bounded = Math.max(1, Math.min(32, Math.floor(limit)));
    const [counts, refs] = await Promise.all([
      this.#client.query<{ snapshots: string; runs: string }>(
        `select (select count(*) from takosumi_source_snapshots where source_id = $1) as snapshots,
                (select count(*) from takosumi_runs where kind = 'source_sync' and source_id = $1) as runs`, [sourceId]),
      this.#client.query<{ ref: string }>(
        POSTGRES_SOURCE_RETIREMENT_ARCHIVE_REFS_PAGE_QUERY,
        [sourceId, after ?? null, bounded + 1, prefix]),
    ]);
    return { archiveRefs: refs.rows.slice(0, bounded).map((row) => row.ref),
      hasMore: refs.rows.length > bounded,
      snapshotCount: Number(counts.rows[0]?.snapshots ?? 0),
      sourceSyncRunCount: Number(counts.rows[0]?.runs ?? 0) };
  }

  async listSourceSnapshots(
    sourceId: string,
  ): Promise<readonly SourceSnapshot[]> {
    return (
      await this.#pgManyJson<SourceSnapshot>(
        pgSchema.sourceSnapshots,
        pgSchema.sourceSnapshots.snapshotJson,
        {
          where: eq(pgSchema.sourceSnapshots.sourceId, sourceId),
          orderBy: [
            asc(pgSchema.sourceSnapshots.fetchedAt),
            asc(pgSchema.sourceSnapshots.id),
          ],
        },
      )
    ).map(normalizeSourceSnapshotRecord);
  }

  async listSourceSnapshotsBySourceIds(
    sourceIds: readonly string[],
  ): Promise<readonly SourceSnapshot[]> {
    if (sourceIds.length === 0) return [];
    return (
      await this.#pgManyJson<SourceSnapshot>(
        pgSchema.sourceSnapshots,
        pgSchema.sourceSnapshots.snapshotJson,
        {
          where: inArray(pgSchema.sourceSnapshots.sourceId, [...sourceIds]),
          orderBy: [
            asc(pgSchema.sourceSnapshots.fetchedAt),
            asc(pgSchema.sourceSnapshots.id),
          ],
        },
      )
    ).map(normalizeSourceSnapshotRecord);
  }

  async listSourceSnapshotsPage(
    sourceId: string,
    params: PageParams,
  ): Promise<Page<SourceSnapshot>> {
    const limit = clampPageLimit(params.limit);
    const rows = await this.#pgManyJson<SourceSnapshot>(
      pgSchema.sourceSnapshots,
      pgSchema.sourceSnapshots.snapshotJson,
      {
        where: pgKeysetWhere(
          eq(pgSchema.sourceSnapshots.sourceId, sourceId),
          pgSchema.sourceSnapshots.fetchedAt,
          pgSchema.sourceSnapshots.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [
          asc(pgSchema.sourceSnapshots.fetchedAt),
          asc(pgSchema.sourceSnapshots.id),
        ],
        limit: limit + 1,
      },
    );
    return pageFromProbeBy(
      rows.map(normalizeSourceSnapshotRecord),
      limit,
      (s) => ({
        createdAt: s.fetchedAt,
        id: s.id,
      }),
    );
  }

  async putCapsuleCompatibilityReport(
    report: CapsuleCompatibilityReport,
  ): Promise<CapsuleCompatibilityReport> {
    const normalized = normalizeStoredCapsuleCompatibilityReport(report);
    await this.#pgUpsert(pgSchema.capsuleCompatibilityReports, {
      id: normalized.id,
      sourceId: normalized.sourceId ?? null,
      capsuleId: normalized.capsuleId ?? null,
      sourceSnapshotId: normalized.sourceSnapshotId,
      modulePath: normalized.modulePath ?? null,
      level: normalized.level,
      findingsJson: normalized.findings,
      providersJson: storedCapsuleCompatibilityProviderGraph(normalized),
      resourcesJson: normalized.resources,
      dataSourcesJson: normalized.dataSources,
      provisionersJson: normalized.provisioners,
      rootModuleVariablesJson: normalized.rootModuleVariables ?? [],
      rootModuleVariableDeclarationsJson:
        normalized.rootModuleVariableDeclarations ?? null,
      rootModuleOutputsJson: normalized.rootModuleOutputs ?? [],
      createdAt: normalized.createdAt,
    });
    return normalized;
  }

  async getCapsuleCompatibilityReport(
    id: string,
  ): Promise<CapsuleCompatibilityReport | undefined> {
    const rows = await this.#db
      .select()
      .from(pgSchema.capsuleCompatibilityReports)
      .where(eq(pgSchema.capsuleCompatibilityReports.id, id))
      .limit(1);
    const row = rows[0];
    if (!row) return undefined;
    const providerGraph = parseStoredCapsuleCompatibilityProviderGraph(
      parseJson(row.providersJson),
    );
    return {
      id: row.id,
      sourceId: compatibilityReportSourceId(row.sourceId),
      ...(row.capsuleId ? { capsuleId: row.capsuleId } : {}),
      sourceSnapshotId: row.sourceSnapshotId,
      ...(row.modulePath ? { modulePath: row.modulePath } : {}),
      level: normalizeStoredCapsuleCompatibilityLevel(row.level),
      findings: parseJson(
        row.findingsJson,
      ) as CapsuleCompatibilityReport["findings"],
      ...providerGraph,
      resources: parseJson(
        row.resourcesJson,
      ) as CapsuleCompatibilityReport["resources"],
      dataSources: parseJson(
        row.dataSourcesJson,
      ) as CapsuleCompatibilityReport["dataSources"],
      provisioners: parseJson(
        row.provisionersJson,
      ) as CapsuleCompatibilityReport["provisioners"],
      rootModuleVariables: parseJson(
        row.rootModuleVariablesJson,
      ) as CapsuleCompatibilityReport["rootModuleVariables"],
      ...(row.rootModuleVariableDeclarationsJson === null
        ? {}
        : {
            rootModuleVariableDeclarations:
              parseStoredCapsuleRootModuleVariableDeclarations(
                parseJson(row.rootModuleVariableDeclarationsJson),
              ),
          }),
      rootModuleOutputs: parseJson(
        row.rootModuleOutputsJson,
      ) as CapsuleCompatibilityReport["rootModuleOutputs"],
      createdAt: row.createdAt,
    };
  }

  async getLatestCapsuleCompatibilityReportForSourceSnapshot(
    sourceSnapshotId: string,
    options: {
      readonly sourceId?: string;
      readonly capsuleId?: string;
    } = {},
  ): Promise<CapsuleCompatibilityReport | undefined> {
    const filters = [
      eq(
        pgSchema.capsuleCompatibilityReports.sourceSnapshotId,
        sourceSnapshotId,
      ),
    ];
    if (options.sourceId) {
      filters.push(
        eq(pgSchema.capsuleCompatibilityReports.sourceId, options.sourceId),
      );
    }
    if (options.capsuleId) {
      filters.push(
        or(
          isNull(pgSchema.capsuleCompatibilityReports.capsuleId),
          eq(pgSchema.capsuleCompatibilityReports.capsuleId, options.capsuleId),
        )!,
      );
    }
    const rows = await this.#db
      .select()
      .from(pgSchema.capsuleCompatibilityReports)
      .where(and(...filters))
      .orderBy(
        desc(pgSchema.capsuleCompatibilityReports.createdAt),
        desc(pgSchema.capsuleCompatibilityReports.id),
      )
      .limit(1);
    const row = rows[0];
    if (!row) return undefined;
    const providerGraph = parseStoredCapsuleCompatibilityProviderGraph(
      parseJson(row.providersJson),
    );
    return {
      id: row.id,
      sourceId: compatibilityReportSourceId(row.sourceId),
      ...(row.capsuleId ? { capsuleId: row.capsuleId } : {}),
      sourceSnapshotId: row.sourceSnapshotId,
      ...(row.modulePath ? { modulePath: row.modulePath } : {}),
      level: normalizeStoredCapsuleCompatibilityLevel(row.level),
      findings: parseJson(
        row.findingsJson,
      ) as CapsuleCompatibilityReport["findings"],
      ...providerGraph,
      resources: parseJson(
        row.resourcesJson,
      ) as CapsuleCompatibilityReport["resources"],
      dataSources: parseJson(
        row.dataSourcesJson,
      ) as CapsuleCompatibilityReport["dataSources"],
      provisioners: parseJson(
        row.provisionersJson,
      ) as CapsuleCompatibilityReport["provisioners"],
      rootModuleVariables: parseJson(
        row.rootModuleVariablesJson,
      ) as CapsuleCompatibilityReport["rootModuleVariables"],
      ...(row.rootModuleVariableDeclarationsJson === null
        ? {}
        : {
            rootModuleVariableDeclarations:
              parseStoredCapsuleRootModuleVariableDeclarations(
                parseJson(row.rootModuleVariableDeclarationsJson),
              ),
          }),
      rootModuleOutputs: parseJson(
        row.rootModuleOutputsJson,
      ) as CapsuleCompatibilityReport["rootModuleOutputs"],
      createdAt: row.createdAt,
    };
  }

  // --- Provider Binding sets (physical key: installation_id, environment) --

  async getProviderBindingSetByCapsule(
    capsuleId: string,
    environment: string,
  ): Promise<ProviderBindingSet | undefined> {
    const rows = await this.#pgManyJson<ProviderBindingSet>(
      pgSchema.providerBindingSets,
      pgSchema.providerBindingSets.profileJson,
      {
        where: and(
          eq(pgSchema.providerBindingSets.capsuleId, capsuleId),
          eq(pgSchema.providerBindingSets.environment, environment),
        ),
        orderBy: [
          desc(pgSchema.providerBindingSets.createdAt),
          desc(pgSchema.providerBindingSets.id),
        ],
        limit: 1,
      },
    );
    return rows[0];
  }

  // --- StateVersion (physical key: installation_id, environment, generation) -

  async putStateVersion(snapshot: StateVersion): Promise<StateVersion> {
    await pgUpsertStateVersion(this.#db, snapshot);
    return snapshot;
  }

  async getStateVersion(id: string): Promise<StateVersion | undefined> {
    return await this.#pgFirstJson<StateVersion>(
      pgSchema.stateVersions,
      pgSchema.stateVersions.snapshotJson,
      eq(pgSchema.stateVersions.id, id),
    );
  }

  async getStateVersionsByIds(
    ids: readonly string[],
  ): Promise<readonly StateVersion[]> {
    if (ids.length === 0) return [];
    const rows = await this.#db
      .select({ json: pgSchema.stateVersions.snapshotJson })
      .from(pgSchema.stateVersions)
      .where(inArray(pgSchema.stateVersions.id, [...new Set(ids)]));
    const byId = new Map(
      rows.map((row) => {
        const value = parseRow(row) as StateVersion;
        return [value.id, value] as const;
      }),
    );
    return ids
      .map((id) => byId.get(id))
      .filter((row): row is StateVersion => row !== undefined);
  }

  async getLatestStateVersion(
    capsuleId: string,
    environment: string,
  ): Promise<StateVersion | undefined> {
    const rows = await this.#pgManyJson<StateVersion>(
      pgSchema.stateVersions,
      pgSchema.stateVersions.snapshotJson,
      {
        where: and(
          eq(pgSchema.stateVersions.capsuleId, capsuleId),
          eq(pgSchema.stateVersions.environment, environment),
        ),
        orderBy: [desc(pgSchema.stateVersions.generation)],
        limit: 1,
      },
    );
    return rows[0];
  }

  async listStateVersions(
    capsuleId: string,
    environment: string,
  ): Promise<readonly StateVersion[]> {
    return await this.#pgManyJson<StateVersion>(
      pgSchema.stateVersions,
      pgSchema.stateVersions.snapshotJson,
      {
        where: and(
          eq(pgSchema.stateVersions.capsuleId, capsuleId),
          eq(pgSchema.stateVersions.environment, environment),
        ),
        orderBy: [asc(pgSchema.stateVersions.generation)],
      },
    );
  }

  async listStateVersionsPage(
    capsuleId: string,
    environment: string,
    params: PageParams,
  ): Promise<Page<StateVersion>> {
    return pageSorted(
      await this.listStateVersions(capsuleId, environment),
      params,
    );
  }

  async listStateVersionsByWorkspace(
    workspaceId: string,
  ): Promise<readonly StateVersion[]> {
    return await this.#pgManyJson<StateVersion>(
      pgSchema.stateVersions,
      pgSchema.stateVersions.snapshotJson,
      {
        where: eq(pgSchema.stateVersions.workspaceId, workspaceId),
        orderBy: [asc(pgSchema.stateVersions.generation)],
      },
    );
  }

  // Retired installation_dependencies remain in the schema for a later
  // contract version. This read-only probe only blocks unsafe legacy consumers.
  async hasRetiredDependenciesForConsumer(
    consumerCapsuleId: string,
  ): Promise<boolean> {
    const rows = await this.#db
      .select({ id: pgSchema.dependencies.id })
      .from(pgSchema.dependencies)
      .where(eq(pgSchema.dependencies.consumerCapsuleId, consumerCapsuleId))
      .limit(1);
    return rows.length > 0;
  }

  // --- output_snapshots (§16) -----------------------------------------------

  async putOutput(snapshot: Output): Promise<Output> {
    await pgUpsertOutput(this.#db, snapshot);
    return snapshot;
  }

  async getOutput(id: string): Promise<Output | undefined> {
    return await this.#pgFirstJson<Output>(
      pgSchema.outputs,
      pgSchema.outputs.snapshotJson,
      eq(pgSchema.outputs.id, id),
    );
  }

  async getCapsuleInterfaceMaterializationIntent(
    id: string,
  ): Promise<CapsuleInterfaceMaterializationIntent | undefined> {
    const rows = await this.#db
      .select()
      .from(pgSchema.capsuleInterfaceMaterializationIntents)
      .where(eq(pgSchema.capsuleInterfaceMaterializationIntents.id, id))
      .limit(1);
    if (!rows[0]) return undefined;
    const intent = capsuleInterfaceMaterializationIntentFromPgRow(rows[0]);
    await validateCapsuleInterfaceMaterializationIntent(intent);
    return intent;
  }

  async listDeadLetteredCapsuleInterfaceMaterializationIntents(
    workspaceId: string,
    limit?: number,
  ): Promise<readonly CapsuleInterfaceMaterializationIntent[]> {
    if (typeof workspaceId !== "string" || workspaceId.trim() === "") {
      throw new TypeError("workspaceId is required");
    }
    const rows = await this.#db
      .select()
      .from(pgSchema.capsuleInterfaceMaterializationIntents)
      .where(
        and(
          eq(
            pgSchema.capsuleInterfaceMaterializationIntents.workspaceId,
            workspaceId,
          ),
          eq(
            pgSchema.capsuleInterfaceMaterializationIntents.status,
            "dead_letter",
          ),
        ),
      )
      .orderBy(
        desc(pgSchema.capsuleInterfaceMaterializationIntents.deadLetteredAt),
        desc(pgSchema.capsuleInterfaceMaterializationIntents.id),
      )
      .limit(capsuleInterfaceMaterializationFailureListLimit(limit));
    const intents = rows.map(capsuleInterfaceMaterializationIntentFromPgRow);
    await Promise.all(intents.map(validateCapsuleInterfaceMaterializationIntent));
    return intents;
  }

  async listDeadLetteredCapsuleInterfaceMaterializationIntentsForCapsule(
    capsuleId: string,
    limit?: number,
  ): Promise<readonly CapsuleInterfaceMaterializationIntent[]> {
    if (typeof capsuleId !== "string" || capsuleId.trim() === "") {
      throw new TypeError("capsuleId is required");
    }
    const rows = await this.#db
      .select()
      .from(pgSchema.capsuleInterfaceMaterializationIntents)
      .where(
        and(
          eq(
            pgSchema.capsuleInterfaceMaterializationIntents.capsuleId,
            capsuleId,
          ),
          eq(
            pgSchema.capsuleInterfaceMaterializationIntents.status,
            "dead_letter",
          ),
        ),
      )
      .orderBy(
        desc(pgSchema.capsuleInterfaceMaterializationIntents.deadLetteredAt),
        desc(pgSchema.capsuleInterfaceMaterializationIntents.id),
      )
      .limit(capsuleInterfaceMaterializationFailureListLimit(limit));
    const intents = rows.map(capsuleInterfaceMaterializationIntentFromPgRow);
    await Promise.all(intents.map(validateCapsuleInterfaceMaterializationIntent));
    return intents;
  }

  async claimCapsuleInterfaceMaterializationIntent(
    input: ClaimCapsuleInterfaceMaterializationIntentInput,
  ): Promise<CapsuleInterfaceMaterializationIntent | undefined> {
    assertCapsuleInterfaceMaterializationIntentClaimInput(input);
    const table = pgSchema.capsuleInterfaceMaterializationIntents;
    const candidateId = sql<string>`(
      select ${table.id}
      from ${table}
      where ${table.status} = 'pending'
        and ${input.intentId === undefined
          ? sql`true`
          : sql`${table.id} = ${input.intentId}`}
        and ${table.nextRetryAt} <= ${input.claimedAt}
        and (
          ${table.leaseExpiresAt} is null
          or ${table.leaseExpiresAt} <= ${input.claimedAt}
        )
      order by ${table.nextRetryAt}, ${table.createdAt}, ${table.id}
      for update skip locked
      limit 1
    )`;
    const rows = await this.#db
      .update(table)
      .set({
        attempts: sql`${table.attempts} + 1`,
        leaseToken: input.leaseToken,
        leaseExpiresAt: input.leaseExpiresAt,
        updatedAt: input.claimedAt,
      })
      .where(eq(table.id, candidateId))
      .returning();
    if (!rows[0]) return undefined;
    const intent = capsuleInterfaceMaterializationIntentFromPgRow(rows[0]);
    await validateCapsuleInterfaceMaterializationIntent(intent);
    return intent;
  }

  async renewCapsuleInterfaceMaterializationIntentLease(
    input: RenewCapsuleInterfaceMaterializationIntentLeaseInput,
  ): Promise<RenewCapsuleInterfaceMaterializationIntentLeaseResult> {
    assertRenewCapsuleInterfaceMaterializationIntentLeaseInput(input);
    const table = pgSchema.capsuleInterfaceMaterializationIntents;
    const rows = await this.#db
      .update(table)
      .set({
        leaseExpiresAt: input.leaseExpiresAt,
        updatedAt: input.renewedAt,
      })
      .where(
        and(
          eq(table.id, input.id),
          eq(table.status, "pending"),
          eq(table.leaseToken, input.leaseToken),
          eq(table.nextItemIndex, input.expectedNextItemIndex),
          gt(table.leaseExpiresAt, input.renewedAt),
          sql`${input.leaseExpiresAt} > ${table.leaseExpiresAt}`,
        ),
      )
      .returning();
    if (rows[0]) {
      const intent = capsuleInterfaceMaterializationIntentFromPgRow(rows[0]);
      await validateCapsuleInterfaceMaterializationIntent(intent);
      return { kind: "updated", intent };
    }
    return (await this.getCapsuleInterfaceMaterializationIntent(input.id))
      ? { kind: "lease-lost" }
      : { kind: "not-found" };
  }

  async settleCapsuleInterfaceMaterializationIntent(
    input: SettleCapsuleInterfaceMaterializationIntentInput,
  ): Promise<SettleCapsuleInterfaceMaterializationIntentResult> {
    assertCapsuleInterfaceMaterializationIntentSettlementInput(input);
    const table = pgSchema.capsuleInterfaceMaterializationIntents;
    const error =
      input.outcome.kind === "completed" || input.outcome.kind === "progress"
      ? null
      : {
          code: input.outcome.code,
          detailDigest: input.outcome.detailDigest,
          recordedAt: input.settledAt,
        };
    const rows = await this.#db
      .update(table)
      .set({
        status: input.outcome.kind === "completed"
          ? "completed"
          : input.outcome.kind === "retry" || input.outcome.kind === "progress"
            ? "pending"
            : "dead_letter",
        ...(input.outcome.kind === "progress" ? { attempts: 0 } : {}),
        ...(input.outcome.kind !== "progress" || input.outcome.releaseLease
          ? { leaseToken: null, leaseExpiresAt: null }
          : {}),
        errorJson: error,
        updatedAt: input.settledAt,
        ...(input.outcome.kind === "completed"
          ? {
              receiptJson: sql`jsonb_build_object(
                'disposition', ${input.outcome.disposition}::text,
                'blueprintsDigest', ${table.blueprintsDigest},
                'completedAt', ${input.settledAt}::text
              )`,
              completedAt: input.settledAt,
              deadLetteredAt: null,
              nextItemIndex:
                input.outcome.disposition === "materialized"
                  ? sql`${table.totalItems}`
                  : sql`${table.nextItemIndex}`,
            }
          : input.outcome.kind === "progress"
            ? {
                nextItemIndex: input.outcome.nextItemIndex,
                ...(input.outcome.releaseLease
                  ? { nextRetryAt: input.outcome.nextRetryAt! }
                  : {}),
                receiptJson: null,
                completedAt: null,
                deadLetteredAt: null,
              }
          : input.outcome.kind === "retry"
            ? {
                nextRetryAt: input.outcome.nextRetryAt,
                receiptJson: null,
                completedAt: null,
                deadLetteredAt: null,
              }
            : {
                receiptJson: null,
                completedAt: null,
                deadLetteredAt: input.settledAt,
              }),
      })
      .where(
        and(
          eq(table.id, input.id),
          eq(table.status, "pending"),
          eq(table.leaseToken, input.leaseToken),
          eq(table.nextItemIndex, input.expectedNextItemIndex),
          gt(table.leaseExpiresAt, input.settledAt),
          input.outcome.kind === "progress"
            ? sql`${table.totalItems} >= ${input.outcome.nextItemIndex}`
            : sql`true`,
        ),
      )
      .returning();
    if (rows[0]) {
      const intent = capsuleInterfaceMaterializationIntentFromPgRow(rows[0]);
      await validateCapsuleInterfaceMaterializationIntent(intent);
      return { kind: "updated", intent };
    }
    return (await this.getCapsuleInterfaceMaterializationIntent(input.id))
      ? { kind: "lease-lost" }
      : { kind: "not-found" };
  }

  async retryCapsuleInterfaceMaterializationIntent(
    input: RetryCapsuleInterfaceMaterializationIntentInput,
  ): Promise<RetryCapsuleInterfaceMaterializationIntentResult> {
    assertRetryCapsuleInterfaceMaterializationIntentInput(input);
    const table = pgSchema.capsuleInterfaceMaterializationIntents;
    const capsule = pgSchema.capsules;
    const expected = input.expected;
    const rows = await this.#db
      .update(table)
      .set({
        status: "pending",
        nextRetryAt: input.retriedAt,
        leaseToken: null,
        leaseExpiresAt: null,
        errorJson: null,
        receiptJson: null,
        completedAt: null,
        deadLetteredAt: null,
        updatedAt: input.retriedAt,
      })
      .where(
        and(
          eq(table.id, input.id),
          eq(table.workspaceId, input.workspaceId),
          eq(table.status, "dead_letter"),
          eq(table.stateVersionId, input.expectedStateVersionId),
          eq(table.stateGeneration, input.expectedStateGeneration),
          eq(table.outputId, expected.outputId),
          eq(table.blueprintsDigest, expected.blueprintsDigest),
          eq(table.totalItems, expected.totalItems),
          eq(table.nextItemIndex, expected.nextItemIndex),
          eq(table.attempts, expected.attempts),
          eq(table.updatedAt, expected.updatedAt),
          eq(table.deadLetteredAt, expected.deadLetteredAt!),
          sql`${table.errorJson}->>'code' = ${expected.error!.code}`,
          sql`${table.errorJson}->>'detailDigest' = ${expected.error!.detailDigest}`,
          sql`${table.errorJson}->>'recordedAt' = ${expected.error!.recordedAt}`,
          exists(
            this.#db
              .select({ id: capsule.id })
              .from(capsule)
              .where(
                and(
                  eq(capsule.id, table.capsuleId),
                  eq(capsule.workspaceId, input.workspaceId),
                  ne(capsule.status, "destroyed"),
                  eq(capsule.installConfigId, table.installConfigId),
                  eq(
                    capsule.currentStateVersionId,
                    input.expectedStateVersionId,
                  ),
                  sql`(${capsule.capsuleJson}->>'currentStateGeneration')::integer = ${input.expectedStateGeneration}`,
                  sql`${capsule.capsuleJson}->>'currentOutputId' = ${expected.outputId}`,
                ),
              ),
          ),
        ),
      )
      .returning();
    if (rows[0]) {
      const intent = capsuleInterfaceMaterializationIntentFromPgRow(rows[0]);
      await validateCapsuleInterfaceMaterializationIntent(intent);
      return { kind: "updated", intent };
    }
    return (await this.getCapsuleInterfaceMaterializationIntent(input.id))
      ? { kind: "conflict" }
      : { kind: "not-found" };
  }

  async getLatestOutput(capsuleId: string): Promise<Output | undefined> {
    const rows = await this.#pgManyJson<Output>(
      pgSchema.outputs,
      pgSchema.outputs.snapshotJson,
      {
        where: eq(pgSchema.outputs.capsuleId, capsuleId),
        orderBy: [
          desc(pgSchema.outputs.stateGeneration),
          desc(pgSchema.outputs.createdAt),
          desc(pgSchema.outputs.id),
        ],
        limit: 1,
      },
    );
    return rows[0];
  }

  async listOutputs(capsuleId: string): Promise<readonly Output[]> {
    return await this.#pgManyJson<Output>(
      pgSchema.outputs,
      pgSchema.outputs.snapshotJson,
      {
        where: eq(pgSchema.outputs.capsuleId, capsuleId),
        orderBy: [
          pgSchema.outputs.stateGeneration,
          pgSchema.outputs.createdAt,
          pgSchema.outputs.id,
        ],
      },
    );
  }

  async listOutputsByWorkspace(
    workspaceId: string,
  ): Promise<readonly Output[]> {
    return await this.#pgManyJson<Output>(
      pgSchema.outputs,
      pgSchema.outputs.snapshotJson,
      {
        where: eq(pgSchema.outputs.workspaceId, workspaceId),
        orderBy: [
          pgSchema.outputs.stateGeneration,
          pgSchema.outputs.createdAt,
          pgSchema.outputs.id,
        ],
      },
    );
  }

  // --- output_shares (§18) --------------------------------------------------

  // --- run_groups (§19 / §24) -----------------------------------------------

  async putRunGroup(group: RunGroup): Promise<RunGroup> {
    await this.#pgUpsert(pgSchema.runGroups, {
      id: group.id,
      workspaceId: group.workspaceId,
      type: group.type,
      groupJson: group,
      createdAt: group.createdAt,
    });
    return group;
  }

  async getRunGroup(id: string): Promise<RunGroup | undefined> {
    return await this.#pgFirstJson<RunGroup>(
      pgSchema.runGroups,
      pgSchema.runGroups.groupJson,
      eq(pgSchema.runGroups.id, id),
    );
  }

  async listRunGroups(workspaceId: string): Promise<readonly RunGroup[]> {
    return await this.#pgManyJson<RunGroup>(
      pgSchema.runGroups,
      pgSchema.runGroups.groupJson,
      {
        where: eq(pgSchema.runGroups.workspaceId, workspaceId),
        orderBy: [
          asc(pgSchema.runGroups.createdAt),
          asc(pgSchema.runGroups.id),
        ],
      },
    );
  }

  // --- audit_events (§27 / §34 Activity) ------------------------------------
  //
  // The §27 audit_events row keeps searchable columns (space_id / created_at)
  // for the list path; the full event (including non-secret metadata) round
  // trips through `event_json`. Listing is newest-first (created_at desc, id
  // desc) with a clamped limit.

  async putActivityEvent(event: ActivityEvent): Promise<ActivityEvent> {
    await this.#pgUpsert(pgSchema.auditEvents, {
      id: event.id,
      workspaceId: event.workspaceId,
      actorId: event.actorId ?? null,
      action: event.action,
      targetType: event.targetType,
      targetId: event.targetId,
      runId: event.runId ?? null,
      eventJson: event,
      createdAt: event.createdAt,
    });
    return event;
  }

  async getActivityEvent(id: string): Promise<ActivityEvent | undefined> {
    return await this.#pgFirstJson<ActivityEvent>(
      pgSchema.auditEvents,
      pgSchema.auditEvents.eventJson,
      eq(pgSchema.auditEvents.id, id),
    );
  }

  async listActivityEvents(
    workspaceId: string,
    options: { readonly limit?: number } = {},
  ): Promise<readonly ActivityEvent[]> {
    const limit = clampActivityLimit(options.limit);
    return await this.#pgManyJson<ActivityEvent>(
      pgSchema.auditEvents,
      pgSchema.auditEvents.eventJson,
      {
        where: eq(pgSchema.auditEvents.workspaceId, workspaceId),
        orderBy: [
          desc(pgSchema.auditEvents.createdAt),
          desc(pgSchema.auditEvents.id),
        ],
        limit,
      },
    );
  }

  async listActivityEventsForWorkspaces(
    workspaceIds: readonly string[],
    options: { readonly limit?: number } = {},
  ): Promise<readonly ActivityEvent[]> {
    const ids = boundedActivityWorkspaceIds(workspaceIds);
    if (ids.length === 0) return [];
    const limit = clampActivityLimit(options.limit);
    return await this.#pgManyJson<ActivityEvent>(
      pgSchema.auditEvents,
      pgSchema.auditEvents.eventJson,
      {
        where: inArray(pgSchema.auditEvents.workspaceId, ids),
        orderBy: [
          desc(pgSchema.auditEvents.createdAt),
          desc(pgSchema.auditEvents.id),
        ],
        limit,
      },
    );
  }

  async listActivityEventsForTargetPage(
    workspaceId: string,
    targetType: string,
    targetId: string,
    params: PageParams,
  ): Promise<Page<ActivityEvent>> {
    const limit = clampPageLimit(params.limit);
    const cursor = decodeCursor(params.cursor);
    const rows = await this.#pgManyJson<ActivityEvent>(
      pgSchema.auditEvents,
      pgSchema.auditEvents.eventJson,
      {
        where: pgKeysetWhereDesc(
          and(
            eq(pgSchema.auditEvents.workspaceId, workspaceId),
            eq(pgSchema.auditEvents.targetType, targetType),
            eq(pgSchema.auditEvents.targetId, targetId),
          ),
          pgSchema.auditEvents.createdAt,
          pgSchema.auditEvents.id,
          cursor,
        ),
        orderBy: [
          desc(pgSchema.auditEvents.createdAt),
          desc(pgSchema.auditEvents.id),
        ],
        limit: limit + 1,
      },
    );
    return pageFromProbe(rows, limit);
  }

  async listActivityEventsAfter(
    input: ActivityLedgerPageInput,
  ): Promise<readonly ActivityEvent[]> {
    const createdAt = pgSchema.auditEvents.createdAt;
    const id = pgSweepIdOrder(pgSchema.auditEvents.id);
    const after = input.after;
    return await this.#pgManyJson<ActivityEvent>(
      pgSchema.auditEvents,
      pgSchema.auditEvents.eventJson,
      {
        // The explicit lower bound lets a created_at-leading index range-scan;
        // the tie-break then orders equal timestamps by bytewise id.
        where: and(
          sql`${createdAt} <= ${input.untilCreatedAt}`,
          after === undefined
            ? undefined
            : and(
                sql`${createdAt} >= ${after.createdAt}`,
                or(
                  gt(createdAt, after.createdAt),
                  and(eq(createdAt, after.createdAt), sql`${id} > ${after.id}`),
                ),
              ),
        ),
        orderBy: [asc(createdAt), asc(id)],
        limit: clampActivityLedgerPageLimit(input.limit),
      },
    );
  }

  async listActivityEventsForWorkspacesPage(
    workspaceIds: readonly string[],
    params: PageParams,
  ): Promise<Page<ActivityEvent>> {
    const ids = boundedActivityWorkspaceIds(workspaceIds);
    if (ids.length === 0) return { items: [] };
    const limit = clampPageLimit(params.limit);
    const rows = await this.#pgManyJson<ActivityEvent>(
      pgSchema.auditEvents,
      pgSchema.auditEvents.eventJson,
      {
        where: pgKeysetWhereDesc(
          inArray(pgSchema.auditEvents.workspaceId, ids),
          pgSchema.auditEvents.createdAt,
          pgSchema.auditEvents.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [
          desc(pgSchema.auditEvents.createdAt),
          desc(pgSchema.auditEvents.id),
        ],
        limit: limit + 1,
      },
    );
    return pageFromProbe(rows, limit);
  }

  // --- credential_mint_events (spec invariant 17) ---------------------------
  //
  // Non-secret mint audit rows. The JSON payload carries metadata only:
  // run/space/installation/connection/phase/provider labels.

  async putCredentialMintEvent(
    event: CredentialMintEvent,
  ): Promise<CredentialMintEvent> {
    await this.#pgUpsert(pgSchema.credentialMintEvents, {

      id: event.id,
      runId: event.runId,
      // Physical columns space_id / installation_id are frozen; the contract
      // type renamed to workspaceId / capsuleId.
      workspaceId: event.workspaceId,
      capsuleId: event.capsuleId ?? null,
      sourceId: event.sourceId ?? null,
      connectionId: event.connectionId ?? "",
      phase: event.phase,
      eventJson: event,
      createdAt: event.createdAt,
      actorAccountId: event.actorAccountId ?? null,
      connectionOwnerAccountId: event.connectionOwnerAccountId ?? null,
      ownershipEpoch: event.ownershipEpoch ?? null,
    });
    return event;
  }

  async listCredentialMintEventsForRun(
    runId: string,
  ): Promise<readonly CredentialMintEvent[]> {
    return await this.#pgManyJson<CredentialMintEvent>(
      pgSchema.credentialMintEvents,
      pgSchema.credentialMintEvents.eventJson,
      {
        where: eq(pgSchema.credentialMintEvents.runId, runId),
        orderBy: [
          asc(pgSchema.credentialMintEvents.createdAt),
          asc(pgSchema.credentialMintEvents.id),
        ],
      },
    );
  }

  async putSecurityFinding(finding: SecurityFinding): Promise<SecurityFinding> {
    await this.#pgUpsert(pgSchema.securityFindings, {
      id: finding.id,
      // Physical columns space_id / installation_id are frozen; the contract
      // type renamed to workspaceId / capsuleId.
      workspaceId: finding.workspaceId,
      capsuleId: finding.capsuleId ?? null,
      runId: finding.runId ?? null,
      severity: finding.severity,
      type: finding.type,
      findingJson: finding,
      createdAt: finding.createdAt,
    });
    return finding;
  }

  async listSecurityFindings(
    workspaceId: string,
    options: { readonly runId?: string; readonly limit?: number } = {},
  ): Promise<readonly SecurityFinding[]> {
    const limit = clampActivityLimit(options.limit);
    return await this.#pgManyJson<SecurityFinding>(
      pgSchema.securityFindings,
      pgSchema.securityFindings.findingJson,
      {
        where:
          options.runId === undefined
            ? eq(pgSchema.securityFindings.workspaceId, workspaceId)
            : and(
                eq(pgSchema.securityFindings.workspaceId, workspaceId),
                eq(pgSchema.securityFindings.runId, options.runId),
              ),
        orderBy: [
          desc(pgSchema.securityFindings.createdAt),
          desc(pgSchema.securityFindings.id),
        ],
        limit,
      },
    );
  }

  // --- provider-neutral OSS showback usage --------------------------------

  async getAppBillingOwnership(capsuleId: string): Promise<Pick<Capsule, "ownerAccountId" | "ownershipEpoch"> | undefined> {
    const columns = await this.#client.query<{ readonly present: boolean }>(
      `select count(*) = 2 as present from information_schema.columns where table_schema = current_schema() and table_name = 'takosumi_capsules' and column_name in ('owner_account_id', 'ownership_epoch')`,
    );
    if (!columns.rows[0]?.present) return undefined;
    const result = await this.#client.query<{
      readonly owner_account_id: string | null;
      readonly ownership_epoch: number;
    }>(`select owner_account_id, ownership_epoch from takosumi_capsules where id=$1`, [capsuleId]);
    const row = result.rows[0];
    return row ? { ownerAccountId: row.owner_account_id ?? undefined, ownershipEpoch: row.ownership_epoch } : undefined;
  }

  async getAppOwnershipHistory(capsuleId: string, at: string): Promise<AppOwnershipHistory | undefined> {
    try {
      return await this.#client.transaction(async (transaction) => {
        // PostgreSQL acceptance holds this row FOR UPDATE and stamps its
        // acceptance time only after taking the lock. Taking FOR SHARE first
        // means any acceptance this read's snapshot misses is stamped later
        // than this read, hence after the event time the caller bounded by now.
        await transaction.query(`select 1 from takosumi_capsules where id = $1 for share`, [capsuleId]);
        const result = await transaction.query<AppOwnershipHistoryRow>(
          appOwnershipHistorySql({
            capsules: "takosumi_capsules", transfers: "takosumi_capsule_ownership_transfers", placeholder: "$",
          }),
          [capsuleId, at, APP_OWNERSHIP_HISTORY_MAX_TRANSFERS],
        );
        return appOwnershipHistoryFromRows(result.rows);
      });
    } catch (error) {
      if (appOwnershipHistorySchemaMissing(error)) return undefined;
      throw error;
    }
  }

  async putUsageEvent(event: UsageEvent): Promise<UsageEvent> {
    const existing = await this.#usageEventByIdempotencyKey(
      event.idempotencyKey,
    );
    if (existing) return existing;
    const normalized = normalizeUsageEvent(event);
    // A missing pre-read is only an optimization, never insertion authority.
    // Recovery callers can race: the unique key chooses one immutable winner.
    const columns = [
      "id", "workspace_id", "capsule_id", "run_id", "meter_id",
      "resource_family", "resource_id", "operation", "resource_metadata_json",
      "kind", "quantity", "usd_micros", "rating_status", "source",
      "idempotency_key", "created_at",
    ];
    const values: SqlValue[] = [
      normalized.id, normalized.workspaceId, normalized.capsuleId ?? null,
      normalized.runId ?? null, normalized.meterId ?? null,
      normalized.resourceFamily ?? null, normalized.resourceId ?? null,
      normalized.operation ?? null, normalized.resourceMetadata ?? null,
      normalized.kind, normalized.quantity, normalized.usdMicros,
      normalized.ratingStatus, normalized.source, normalized.idempotencyKey,
      normalized.createdAt,
    ];
    if (await this.#hasUsagePayerColumn()) {
      columns.push("payer_account_id");
      values.push(normalized.payerAccountId ?? null);
    }
    const quotedColumns = columns.map((column) => `"${column}"`).join(", ");
    const placeholders = values.map((_, index) => `$${index + 1}`).join(", ");
    try {
      await this.#client.query(
        `insert into "takosumi_usage_events" (${quotedColumns}) values (${placeholders}) on conflict ("idempotency_key") do nothing`,
        values,
      );
    } catch (cause) {
      throw new Error("usage event insert failed", { cause });
    }
    // A separate statement sees the committed winner after a conflicting
    // insert waited for it. A same-statement CTE can retain an older snapshot.
    const winner = await this.#usageEventByIdempotencyKey(
      normalized.idempotencyKey,
    );
    if (!winner) throw new Error("usage event winner missing after insert");
    return winner;
  }

  async #usageEventByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<UsageEvent | undefined> {
    const rows = await this.#db
      .select(pgLegacyUsageSelect)
      .from(pgSchema.usageEvents)
      .where(eq(pgSchema.usageEvents.idempotencyKey, idempotencyKey))
      .limit(1);
    const row = rows[0];
    if (!row) return undefined;
    return (await this.#usageEventsWithPayer([usageEventFromRow(row)]))[0];
  }

  async listUsageEvents(workspaceId: string): Promise<readonly UsageEvent[]> {
    const rows = await this.#db
      .select(pgLegacyUsageSelect)
      .from(pgSchema.usageEvents)
      .where(eq(pgSchema.usageEvents.workspaceId, workspaceId))
      .orderBy(
        asc(pgSchema.usageEvents.createdAt),
        asc(pgSchema.usageEvents.id),
      );
    return this.#usageEventsWithPayer(rows.map(usageEventFromRow));
  }

  async getCapsuleUsageTotals(
    capsuleId: string,
  ): Promise<CapsuleUsageTotals> {
    const rows = await this.#db
      .select({
        ratingStatus: pgSchema.usageEvents.ratingStatus,
        count: sql<number | string>`count(*)`.as("count"),
        usdMicros: sql<number | string>`coalesce(sum(${pgSchema.usageEvents.usdMicros}), 0)`
          .as("usd_micros"),
      })
      .from(pgSchema.usageEvents)
      .where(eq(pgSchema.usageEvents.capsuleId, capsuleId))
      .groupBy(pgSchema.usageEvents.ratingStatus);
    return capsuleUsageTotalsFromGroups(rows);
  }

  async listUsageEventsPage(
    workspaceId: string,
    params: PageParams,
    viewer?: AppListViewer,
  ): Promise<Page<UsageEvent>> {
    const limit = clampPageLimit(params.limit);
    const rows = await this.#withAppListViewer(viewer, (visibleTo) => this.#db
      .select(pgLegacyUsageSelect)
      .from(pgSchema.usageEvents)
      .where(
        pgKeysetWhereDesc(
          and(
            eq(pgSchema.usageEvents.workspaceId, workspaceId),
            visibleTo ? sql`not ${pgUsageHidden(visibleTo)}` : undefined,
          ),
          pgSchema.usageEvents.createdAt,
          pgSchema.usageEvents.id,
          decodeCursor(params.cursor),
        ),
      )
      .orderBy(
        desc(pgSchema.usageEvents.createdAt),
        desc(pgSchema.usageEvents.id),
      )
      .limit(limit + 1));
    return pageFromProbe(await this.#usageEventsWithPayer(rows.map(usageEventFromRow)), limit);
  }

  async listUsageEventsForPayerPage(
    payerAccountId: string,
    params: PageParams,
  ): Promise<Page<UsageEvent>> {
    if (!(await this.#hasUsagePayerColumn())) return { items: [] };
    const limit = clampPageLimit(params.limit);
    const cursor = decodeCursor(params.cursor);
    const where = cursor
      ? `payer_account_id = $1 and (created_at < $2 or (created_at = $2 and id < $3))`
      : `payer_account_id = $1`;
    const values = cursor
      ? [payerAccountId, cursor.createdAt, cursor.id, limit + 1]
      : [payerAccountId, limit + 1];
    const limitParameter = `$${values.length}`;
    type RawUsageRow = Omit<Parameters<typeof usageEventFromRow>[0], "quantity" | "usdMicros"> & {
      readonly quantity: number | string;
      readonly usdMicros: number | string;
    };
    const result = await this.#client.query<RawUsageRow>(
      `select id, workspace_id as "workspaceId", capsule_id as "capsuleId", run_id as "runId", meter_id as "meterId", resource_family as "resourceFamily", resource_id as "resourceId", operation, resource_metadata_json as "resourceMetadataJson", kind, quantity, usd_micros as "usdMicros", rating_status as "ratingStatus", source, idempotency_key as "idempotencyKey", created_at as "createdAt", payer_account_id as "payerAccountId" from takosumi_usage_events where ${where} order by created_at desc, id desc limit ${limitParameter}`,
      values,
    );
    return pageFromProbe(
      result.rows.map((row) => usageEventFromRow({
        ...row,
        // Raw pg results keep bigint/numeric values as text; Drizzle's
        // column decoders do not run on this bounded payer query.
        quantity: Number(row.quantity),
        usdMicros: Number(row.usdMicros),
      })),
      limit,
    );
  }

  async #hasUsagePayerColumn(): Promise<boolean> {
    if (this.#usagePayerColumnPresent) return true;
    const result = await this.#client.query<{ readonly present: boolean }>(
      `select exists (select 1 from information_schema.columns where table_schema = current_schema() and table_name = 'takosumi_usage_events' and column_name = 'payer_account_id') as present`,
    );
    const present = Boolean(result.rows[0]?.present);
    if (present) this.#usagePayerColumnPresent = true;
    return present;
  }

  async #usageEventsWithPayer(events: readonly UsageEvent[]): Promise<UsageEvent[]> {
    if (!events.length || !(await this.#hasUsagePayerColumn())) return [...events];
    const result = await this.#client.query<{ readonly id: string; readonly payer_account_id: string | null }>(
      `select id, payer_account_id from takosumi_usage_events where id = any($1::text[])`,
      [events.map((event) => event.id)],
    );
    const payers = new Map(result.rows.map((row) => [row.id, row.payer_account_id]));
    return events.map((event) => {
      const payerAccountId = payers.get(event.id);
      return payerAccountId ? { ...event, payerAccountId } : event;
    });
  }

  // --- backups (§33 layer 1; bytes live in the configured artifact store) ----
  //
  // One ledger pointer row per sealed control-backup bundle. The bundle bytes
  // live outside the ledger; only the pointer round trips through `backup_json`.
  // Listing is newest-first (created_at desc, id desc).

  async putBackupRecord(record: BackupRecord): Promise<BackupRecord> {
    await this.#pgUpsert(pgSchema.backups, {
      id: record.id,
      workspaceId: record.workspaceId,
      capsuleId: record.capsuleId ?? null,
      environment: record.environment ?? null,
      createdByRunId: record.createdByRunId ?? null,
      backupJson: record,
      createdAt: record.createdAt,
    });
    return record;
  }

  async getBackupRecord(id: string): Promise<BackupRecord | undefined> {
    return await this.#pgFirstJson<BackupRecord>(
      pgSchema.backups,
      pgSchema.backups.backupJson,
      eq(pgSchema.backups.id, id),
    );
  }

  async listBackupRecords(
    workspaceId: string,
  ): Promise<readonly BackupRecord[]> {
    return await this.#pgManyJson<BackupRecord>(
      pgSchema.backups,
      pgSchema.backups.backupJson,
      {
        where: eq(pgSchema.backups.workspaceId, workspaceId),
        orderBy: [desc(pgSchema.backups.createdAt), desc(pgSchema.backups.id)],
      },
    );
  }

  async listBackupRecordsPage(
    workspaceId: string,
    params: PageParams,
    viewer?: AppListViewer,
  ): Promise<Page<BackupRecord>> {
    const limit = clampPageLimit(params.limit);
    // Newest-first listing ⇒ descending keyset.
    const rows = await this.#withAppListViewer(viewer, (visibleTo) => this.#pgManyJson<BackupRecord>(
      pgSchema.backups,
      pgSchema.backups.backupJson,
      {
        where: pgKeysetWhereDesc(
          and(
            eq(pgSchema.backups.workspaceId, workspaceId),
            visibleTo ? sql`not ${pgBackupHidden(visibleTo)}` : undefined,
          ),
          pgSchema.backups.createdAt,
          pgSchema.backups.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [desc(pgSchema.backups.createdAt), desc(pgSchema.backups.id)],
        limit: limit + 1,
      },
    ));
    return pageFromProbe(rows, limit);
  }

  async listBackupRecordsPageForCapsule(
    capsuleId: string,
    params: PageParams,
  ): Promise<Page<BackupRecord>> {
    const limit = clampPageLimit(params.limit);
    const rows = await this.#pgManyJson<BackupRecord>(
      pgSchema.backups,
      pgSchema.backups.backupJson,
      {
        where: pgKeysetWhereDesc(
          eq(pgSchema.backups.capsuleId, capsuleId),
          pgSchema.backups.createdAt,
          pgSchema.backups.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [desc(pgSchema.backups.createdAt), desc(pgSchema.backups.id)],
        limit: limit + 1,
      },
    );
    return pageFromProbe(rows, limit);
  }

  // Drizzle's `.insert(table).values(...)` demands a per-table insert model, so
  // the table/values stay `any` here; the conflict target is the table's `id`
  // column (or an explicit override) and rides through untyped with them. The
  // read helpers below take the concrete `PgTable` / `PgColumn` types.
  async #pgUpsert(
    table: any,
    values: Record<string, unknown>,
    set: Record<string, unknown> = values,
    target = table.id,
  ): Promise<void> {
    await this.#db
      .insert(table)
      .values(values)
      .onConflictDoUpdate({ target, set });
  }

  async #pgDelete(
    table: PgTable & { readonly id: PgColumn },
    where: SQL | undefined,
  ): Promise<boolean> {
    const rows = await this.#db
      .delete(table)
      .where(where)
      .returning({ id: table.id });
    return rows.length > 0;
  }

  async #pgFirstJson<T>(
    table: PgTable,
    jsonColumn: PgColumn,
    where: SQL | undefined,
  ): Promise<T | undefined> {
    const rows = await this.#db
      .select({ json: jsonColumn })
      .from(table)
      .where(where)
      .limit(1);
    return parseRow(rows[0]) as T | undefined;
  }

  /** List-read-only negative cache: skips the failing filtered read before v123. */
  #appListSchemaAbsentUntil = 0;

  /**
   * Applies a Workspace list's viewer predicate. A target before v123 has no
   * ownership schema: the list then keeps the Workspace decision unfiltered,
   * and later lists skip the filtered attempt for a short TTL.
   */
  async #withAppListViewer<T>(
    viewer: AppListViewer | undefined,
    read: (viewer: AppListViewer | undefined) => Promise<T>,
  ): Promise<T> {
    if (!viewer || Date.now() < this.#appListSchemaAbsentUntil) return await read(undefined);
    try {
      return await read(viewer);
    } catch (error) {
      if (!isMissingOwnershipSchemaError(error) &&
        !isMissingOwnershipSchemaError((error as { readonly cause?: unknown } | undefined)?.cause)) throw error;
      this.#appListSchemaAbsentUntil = Date.now() + APP_LIST_SCHEMA_ABSENT_TTL_MS;
      return await read(undefined);
    }
  }

  async #pgManyJson<T>(
    table: PgTable,
    jsonColumn: PgColumn,
    input: {
      readonly where?: SQL | undefined;
      readonly orderBy?: readonly (SQL | PgColumn | SQL.Aliased)[];
      readonly limit?: number;
    } = {},
  ): Promise<readonly T[]> {
    let query = this.#db.select({ json: jsonColumn }).from(table).$dynamic();
    if (input.where !== undefined) {
      query = query.where(input.where);
    }
    if (input.orderBy !== undefined) {
      query = query.orderBy(...input.orderBy);
    }
    if (input.limit !== undefined) {
      query = query.limit(input.limit);
    }
    const rows = await query;
    return rows.map((row) => parseRow(row) as T);
  }
}

// --- Workspace list visibility (app-ownership/list-visibility.ts) ----------

/** An owned app the viewer is neither owner nor active member of, or outside its `appIds`. */
function pgAppHidden(alias: "hidden_app" | "live_app", viewer: AppListViewer): SQL {
  const app = sql.raw(alias);
  const outsideAppIds = viewer.appIds === undefined
    ? sql`false`
    : sql`${app}.id not in (select json_array_elements_text(${JSON.stringify(viewer.appIds)}::json))`;
  return sql`(${app}.owner_account_id is not null and (${outsideAppIds}
    or (${app}.owner_account_id <> ${viewer.accountId} and not exists (
      select 1 from ${pgSchema.capsuleMembers} app_member
      where app_member.capsule_id = ${app}.id and app_member.account_id = ${viewer.accountId}
        and app_member.status = 'active'))))`;
}

function pgCapsuleHidden(capsuleId: SQL, viewer: AppListViewer): SQL {
  return sql`exists (select 1 from ${pgSchema.capsules} hidden_app
    where hidden_app.id = ${capsuleId} and ${pgAppHidden("hidden_app", viewer)})`;
}

/** A hidden live app in the Workspace (built from `sourceId` when given). */
function pgLiveAppsHidden(workspaceId: SQL, sourceId: SQL | undefined, viewer: AppListViewer): SQL {
  return sql`exists (select 1 from ${pgSchema.capsules} live_app
    where live_app.space_id = ${workspaceId} and live_app.status <> 'destroyed'
      ${sourceId ? sql`and live_app.source_id = ${sourceId}` : sql``}
      and ${pgAppHidden("live_app", viewer)})`;
}

interface PgSourceRef { readonly id: SQL; readonly workspaceId: SQL; readonly json: SQL }

/** A Source is its owner app's; an ownerless Source is every live app's built from it. */
function pgSourceHidden(source: PgSourceRef, viewer: AppListViewer): SQL {
  const owner = sql`nullif(${source.json}->>'ownerCapsuleId', '')`;
  return sql`(case when ${owner} is not null then ${pgCapsuleHidden(owner, viewer)}
    else ${pgLiveAppsHidden(source.workspaceId, source.id, viewer)} end)`;
}

interface PgRunRef { readonly capsuleId: SQL; readonly sourceId: SQL; readonly json: SQL }

/**
 * A Run is its Capsule's (an older apply row's plan's), else its Source's
 * apps'. The record's own fields back up the indexed columns.
 */
function pgRunHidden(run: PgRunRef, viewer: AppListViewer): SQL {
  const capsuleId = sql`coalesce(nullif(${run.capsuleId}, ''), nullif(${run.json}->>'capsuleId', ''),
    case when ${run.json}->'subject'->>'kind' = 'capsule' then nullif(${run.json}->'subject'->>'id', '') end,
    (select nullif(plan_run.installation_id, '') from ${pgSchema.runs} plan_run
      where plan_run.id = ${run.json}->>'planRunId'))`;
  const sourceId = sql`coalesce(nullif(${run.sourceId}, ''), nullif(${run.json}->>'sourceId', ''),
    case when ${run.json}->'subject'->>'kind' = 'source' then nullif(${run.json}->'subject'->>'id', '') end)`;
  return sql`(case when ${capsuleId} is not null then ${pgCapsuleHidden(capsuleId, viewer)}
    when ${sourceId} is not null then exists (select 1 from ${pgSchema.sources} run_source
      where run_source.id = ${sourceId} and ${pgSourceHidden({
        id: sql`run_source.id`, workspaceId: sql`run_source.space_id`, json: sql`run_source.source_json`,
      }, viewer)})
    else false end)`;
}

/** A backup is its Capsule's; a Workspace-wide backup is every live app's. */
function pgBackupHidden(viewer: AppListViewer): SQL {
  const backup = pgSchema.backups;
  return sql`(case when nullif(${backup.capsuleId}, '') is not null
    then ${pgCapsuleHidden(sql`${backup.capsuleId}`, viewer)}
    else ${pgLiveAppsHidden(sql`${backup.workspaceId}`, undefined, viewer)} end)`;
}

/**
 * A usage event is its Capsule's, else its Run's apps'. An event whose Run is
 * gone cannot be attributed: hidden while the Workspace has an owned app.
 */
function pgUsageHidden(viewer: AppListViewer): SQL {
  const usage = pgSchema.usageEvents;
  return sql`(case when nullif(${usage.capsuleId}, '') is not null
      then ${pgCapsuleHidden(sql`${usage.capsuleId}`, viewer)}
    when nullif(${usage.runId}, '') is null then false
    when exists (select 1 from ${pgSchema.runs} usage_run where usage_run.id = ${usage.runId})
      then exists (select 1 from ${pgSchema.runs} usage_run where usage_run.id = ${usage.runId} and ${pgRunHidden({
        capsuleId: sql`usage_run.installation_id`, sourceId: sql`usage_run.source_id`, json: sql`usage_run.run_json`,
      }, viewer)})
    else exists (select 1 from ${pgSchema.capsules} owned_app
      where owned_app.space_id = ${usage.workspaceId} and owned_app.owner_account_id is not null) end)`;
}

interface JsonRow extends Record<string, unknown> {
  readonly json: unknown;
}

interface PgWorkspaceMutationWorkspaceRow extends Record<string, unknown> {
  readonly id: string;
  readonly handle: string;
  readonly spaceJson: unknown;
  readonly workspaceType: string | null;
  readonly ownerUserId: string | null;
  readonly createdAt: string;
}

interface PgWorkspaceMemberRow extends Record<string, unknown> {
  readonly id: string;
  readonly workspaceId: string;
  readonly accountId: string;
  readonly status: string;
  readonly recordJson: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

class PgIdentityReconciliationRowError extends TypeError {}

interface PgIdentityWorkspaceRow extends PgWorkspaceMutationWorkspaceRow {
  readonly updatedAt: string;
  readonly managementState: string;
  readonly managementEpoch: number | string;
  readonly bootstrapOwnerId: string | null;
}

interface PgIdentityPrincipalReferenceRow extends Record<string, unknown> {
  readonly id: string;
  readonly workspaceId: string;
  readonly interfaceId: string;
  readonly subjectKind: string;
  readonly subjectId: string;
  readonly phase: string;
  readonly generation: number;
  readonly recordJson: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface PgIdentityReconciliationOperationRow extends Record<string, unknown> {
  readonly operationId: string;
  readonly kind: string;
  readonly immutableKey: string;
  readonly revision: number;
  readonly status: string;
  readonly mutationId: string;
  readonly recordJson: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface PgIdentityReconciliationEventRow extends Record<string, unknown> {
  readonly operationId: string;
  readonly revision: number;
  readonly mutationId: string;
  readonly recordJson: unknown;
  readonly recordedAt: string;
}

function identityRecordFromPgJson(value: unknown): Record<string, unknown> {
  let record: unknown;
  try {
    record = parseJson(value);
  } catch {
    throw new PgIdentityReconciliationRowError("Identity reconciliation JSON is malformed");
  }
  if (record === null || typeof record !== "object" || Array.isArray(record)) {
    throw new PgIdentityReconciliationRowError("Identity reconciliation record is malformed");
  }
  return record as Record<string, unknown>;
}

function identityWorkspaceFromPgRow(row: PgIdentityWorkspaceRow): IdentityWorkspaceSnapshot {
  const record = identityRecordFromPgJson(row.spaceJson);
  const workspace = record as unknown as Workspace;
  const epoch = Number(row.managementEpoch);
  if (
    !workspaceMutationRowMatches(row, workspace, workspace) ||
    typeof workspace.id !== "string" || workspace.id === "" ||
    typeof workspace.handle !== "string" || workspace.handle === "" ||
    typeof workspace.displayName !== "string" ||
    (workspace.type !== "personal" && workspace.type !== "organization") ||
    typeof workspace.ownerUserId !== "string" || workspace.ownerUserId === "" ||
    typeof workspace.createdAt !== "string" ||
    typeof workspace.updatedAt !== "string" || row.updatedAt !== workspace.updatedAt ||
    (row.managementState !== "active" && row.managementState !== "draining" && row.managementState !== "frozen" && row.managementState !== "released") ||
    !Number.isSafeInteger(epoch) || epoch < 1 ||
    (row.bootstrapOwnerId !== null && (typeof row.bootstrapOwnerId !== "string" || row.bootstrapOwnerId === ""))
  ) throw new PgIdentityReconciliationRowError("Identity inventory Workspace columns disagree");
  return {
    workspace: structuredClone(workspace),
    management: { workspaceId: row.id, managementState: row.managementState, managementEpoch: epoch },
    ...(row.bootstrapOwnerId === null ? {} : { bootstrapOwnerId: row.bootstrapOwnerId }),
  };
}

function identityPrincipalReferenceFromPgRow(
  row: PgIdentityPrincipalReferenceRow,
): ControlIdentityInventory["principalReferences"][number] {
  const record = identityRecordFromPgJson(row.recordJson);
  const metadata = identityRecordFromPgJson(record.metadata);
  const spec = identityRecordFromPgJson(record.spec);
  const subject = identityRecordFromPgJson(spec.subjectRef);
  const status = identityRecordFromPgJson(record.status);
  if (
    record.kind !== "InterfaceBinding" ||
    typeof row.id !== "string" || row.id === "" || metadata.id !== row.id ||
    metadata.workspaceId !== row.workspaceId || metadata.generation !== row.generation ||
    !Number.isSafeInteger(row.generation) || row.generation < 1 ||
    metadata.createdAt !== row.createdAt || metadata.updatedAt !== row.updatedAt ||
    spec.interfaceId !== row.interfaceId || row.subjectKind !== "Principal" ||
    subject.kind !== row.subjectKind || subject.id !== row.subjectId ||
    status.phase !== row.phase
  ) throw new PgIdentityReconciliationRowError("Identity inventory Principal reference columns disagree");
  return { id: row.id, workspaceId: row.workspaceId, subjectId: row.subjectId, record: structuredClone(record) };
}

function identityOperationFromPgRow(
  row: PgIdentityReconciliationOperationRow,
): StoredIdentityReconciliationOperation {
  const record = identityRecordFromPgJson(row.recordJson);
  if (
    record.operationId !== row.operationId || !row.operationId ||
    record.kind !== row.kind || (row.kind !== "merge" && row.kind !== "unlink") ||
    record.immutableKey !== row.immutableKey || !row.immutableKey ||
    record.revision !== row.revision || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
    record.status !== row.status || !["prepared", "applied", "preserved", "recovered"].includes(row.status) ||
    record.mutationId !== row.mutationId || !row.mutationId ||
    record.createdAt !== row.createdAt || record.updatedAt !== row.updatedAt
  ) throw new PgIdentityReconciliationRowError("Identity reconciliation operation columns disagree");
  return structuredClone(record) as unknown as StoredIdentityReconciliationOperation;
}

function identityEventFromPgRow(row: PgIdentityReconciliationEventRow): IdentityReconciliationEvent {
  const record = identityRecordFromPgJson(row.recordJson);
  if (
    record.operationId !== row.operationId || !row.operationId ||
    record.revision !== row.revision || !Number.isSafeInteger(row.revision) || row.revision < 1 ||
    record.mutationId !== row.mutationId || !row.mutationId ||
    record.recordedAt !== row.recordedAt ||
    typeof record.decision !== "string" ||
    !["prepared", "merge-applied", "unlink-preserved", "merge-aborted", "merge-restored"].includes(record.decision)
  ) throw new PgIdentityReconciliationRowError("Identity reconciliation event columns disagree");
  return structuredClone(record) as unknown as IdentityReconciliationEvent;
}

interface WorkspaceMemberMutationSnapshot {
  readonly workspace: Workspace;
  readonly members: readonly WorkspaceMember[];
}

function workspaceMutationRowMatches(
  row: PgWorkspaceMutationWorkspaceRow,
  current: Workspace,
  expected: Workspace,
): boolean {
  return row.id === expected.id &&
    row.handle === expected.handle &&
    row.workspaceType === expected.type &&
    row.ownerUserId === expected.ownerUserId &&
    row.createdAt === expected.createdAt &&
    current.id === row.id &&
    current.handle === row.handle &&
    stableStringify(current) === stableStringify(expected);
}

function workspaceMemberLogicalEquals(
  left: WorkspaceMember,
  right: WorkspaceMember,
): boolean {
  return left.id === right.id &&
    left.workspaceId === right.workspaceId &&
    left.accountId === right.accountId &&
    left.status === right.status &&
    left.createdAt === right.createdAt &&
    left.updatedAt === right.updatedAt &&
    left.roles.length === right.roles.length &&
    left.roles.every((role, index) => role === right.roles[index]);
}

function workspaceMemberExpectedMatches(
  current: WorkspaceMember | undefined,
  expected: WorkspaceMember | undefined,
): boolean {
  return expected === undefined
    ? current === undefined
    : current !== undefined && workspaceMemberLogicalEquals(current, expected);
}

/** Lock the shared Workspace row before dependent management writes. */
export async function pgWorkspaceManagementForTransaction(
  transaction: SqlTransaction,
  workspaceId: string,
): Promise<WorkspaceManagement | undefined> {
  const rows = await transaction.query<{
    readonly managementState: string | null;
    readonly managementEpoch: number | string | null;
  }>(
    `select management_state as "managementState",
            management_epoch as "managementEpoch"
       from takosumi_workspaces
      where id = $1
      for update`,
    [workspaceId],
  );
  const row = rows.rows[0];
  return row
    ? normalizeWorkspaceManagement(
        workspaceId,
        row.managementState,
        row.managementEpoch,
      )
    : undefined;
}

interface PgCompatibilityAdmissionRow extends Record<string, unknown> {
  readonly id: string;
  readonly kind: string;
  readonly workspaceId: string;
  readonly sourceId: string | null;
  readonly capsuleId: string | null;
  readonly status: string;
  readonly leaseToken: string | null;
  readonly heartbeatAt?: number | null;
  readonly createdAt: string;
  readonly runJson: unknown;
}

interface PgCompatibilitySettlementRunRow extends PgCompatibilityAdmissionRow {
  readonly heartbeatAt: number | null;
}

interface PgCompatibilitySettlementReportRow extends Record<string, unknown> {
  readonly id: string;
  readonly sourceId: string | null;
  readonly capsuleId: string | null;
  readonly sourceSnapshotId: string;
  readonly modulePath: string | null;
  readonly level: string;
  readonly findingsJson: unknown;
  readonly providersJson: unknown;
  readonly resourcesJson: unknown;
  readonly dataSourcesJson: unknown;
  readonly provisionersJson: unknown;
  readonly rootModuleVariablesJson: unknown;
  readonly rootModuleVariableDeclarationsJson: unknown;
  readonly rootModuleOutputsJson: unknown;
  readonly createdAt: string;
}

/** Parse one locked compatibility Run while rejecting physical/JSON drift. */
function pgCompatibilityRunFromAdmissionRow(
  row: PgCompatibilityAdmissionRow,
): StoredRunRecord | undefined {
  let value: unknown;
  try {
    value = parseJson(row.runJson);
  } catch {
    return undefined;
  }
  if (
    row.kind !== RUN_KIND_COMPATIBILITY_CHECK ||
    value === null || typeof value !== "object" || Array.isArray(value)
  ) {
    return undefined;
  }
  const run = value as Partial<Run>;
  return run.id === row.id &&
      run.workspaceId === row.workspaceId &&
      run.type === RUN_KIND_COMPATIBILITY_CHECK &&
      run.status === row.status &&
      row.leaseToken === null &&
      (row.heartbeatAt === undefined ||
        (row.heartbeatAt === null
          ? run.heartbeatAt === undefined || run.heartbeatAt === null
          : run.heartbeatAt === row.heartbeatAt)) &&
      run.createdAt === row.createdAt &&
      nullablePhysicalMatches(run.sourceId, row.sourceId) &&
      nullablePhysicalMatches(run.capsuleId, row.capsuleId)
    ? value as StoredRunRecord
    : undefined;
}

/** Parse one compatibility report while rejecting malformed persisted JSON. */
function pgCompatibilityReportFromSettlementRow(
  row: PgCompatibilitySettlementReportRow,
): CapsuleCompatibilityReport | undefined {
  try {
    const findings = parseJson(row.findingsJson);
    const resources = parseJson(row.resourcesJson);
    const dataSources = parseJson(row.dataSourcesJson);
    const provisioners = parseJson(row.provisionersJson);
    const rootModuleVariables = parseJson(row.rootModuleVariablesJson);
    const rootModuleOutputs = parseJson(row.rootModuleOutputsJson);
    if (
      !Array.isArray(findings) || !Array.isArray(resources) ||
      !Array.isArray(dataSources) || !Array.isArray(provisioners) ||
      !Array.isArray(rootModuleVariables) || !Array.isArray(rootModuleOutputs) ||
      typeof row.id !== "string" || typeof row.sourceSnapshotId !== "string" ||
      typeof row.createdAt !== "string"
    ) {
      return undefined;
    }
    const providerGraph = parseStoredCapsuleCompatibilityProviderGraph(
      parseJson(row.providersJson),
    );
    const report = {
      id: row.id,
      sourceId: compatibilityReportSourceId(row.sourceId),
      ...(row.capsuleId ? { capsuleId: row.capsuleId } : {}),
      sourceSnapshotId: row.sourceSnapshotId,
      ...(row.modulePath ? { modulePath: row.modulePath } : {}),
      level: normalizeStoredCapsuleCompatibilityLevel(row.level),
      findings: findings as CapsuleCompatibilityReport["findings"],
      ...providerGraph,
      resources: resources as CapsuleCompatibilityReport["resources"],
      dataSources: dataSources as CapsuleCompatibilityReport["dataSources"],
      provisioners: provisioners as CapsuleCompatibilityReport["provisioners"],
      rootModuleVariables:
        rootModuleVariables as CapsuleCompatibilityReport["rootModuleVariables"],
      ...(row.rootModuleVariableDeclarationsJson === null
        ? {}
        : {
            rootModuleVariableDeclarations:
              parseStoredCapsuleRootModuleVariableDeclarations(
                parseJson(row.rootModuleVariableDeclarationsJson),
              ),
          }),
      rootModuleOutputs:
        rootModuleOutputs as CapsuleCompatibilityReport["rootModuleOutputs"],
      createdAt: row.createdAt,
    } satisfies CapsuleCompatibilityReport;
    return compatibilityCheckReportForStorage(report);
  } catch {
    return undefined;
  }
}

interface PgBackupSettlementRunRow extends Record<string, unknown> {
  readonly id: string;
  readonly kind: string;
  readonly workspaceId: string;
  readonly sourceId: string | null;
  readonly capsuleId: string | null;
  readonly status: string;
  readonly leaseToken: string | null;
  readonly createdAt: string;
  readonly runJson: unknown;
}

interface PgBackupSettlementRecordRow extends Record<string, unknown> {
  readonly id: string;
  readonly workspaceId: string;
  readonly capsuleId: string | null;
  readonly environment: string | null;
  readonly createdByRunId: string | null;
  readonly backupJson: unknown;
  readonly createdAt: string;
}

function nullablePhysicalMatches(
  logical: unknown,
  physical: string | null,
): boolean {
  return physical === null
    ? logical === undefined || logical === null
    : logical === physical;
}

/** Parse one locked Run while rejecting physical/JSON identity drift. */
function pgBackupRunFromSettlementRow(
  row: PgBackupSettlementRunRow,
): StoredRunRecord | undefined {
  let value: unknown;
  try {
    value = parseJson(row.runJson);
  } catch {
    return undefined;
  }
  if (
    row.kind !== RUN_KIND_BACKUP ||
    typeof value !== "object" || value === null || Array.isArray(value)
  ) {
    return undefined;
  }
  const run = value as Partial<Run>;
  return run.id === row.id &&
      run.workspaceId === row.workspaceId &&
      run.type === RUN_KIND_BACKUP &&
      run.status === row.status &&
      row.leaseToken === null &&
      run.createdAt === row.createdAt &&
      nullablePhysicalMatches(run.sourceId, row.sourceId) &&
      nullablePhysicalMatches(run.capsuleId, row.capsuleId)
    ? (value as StoredRunRecord)
    : undefined;
}

/** Parse one locked Backup pointer while rejecting physical/JSON drift. */
function pgBackupRecordFromSettlementRow(
  row: PgBackupSettlementRecordRow,
): BackupRecord | undefined {
  let value: unknown;
  try {
    value = parseJson(row.backupJson);
  } catch {
    return undefined;
  }
  if (
    typeof value !== "object" || value === null || Array.isArray(value)
  ) {
    return undefined;
  }
  const record = value as Partial<BackupRecord>;
  if (
    row.id !== record.id ||
    row.workspaceId !== record.workspaceId ||
    row.createdAt !== record.createdAt ||
    !nullablePhysicalMatches(record.capsuleId, row.capsuleId) ||
    !nullablePhysicalMatches(record.environment, row.environment) ||
    !nullablePhysicalMatches(record.createdByRunId, row.createdByRunId)
  ) {
    return undefined;
  }
  return value as BackupRecord;
}

interface PgStoredSourceRow extends Record<string, unknown> {
  readonly id: string;
  readonly workspaceId: string;
  readonly status: string;
  readonly sourceJson: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** One consistent, physical-column-checked inventory for the operator migration. */
async function pgReadSourceOwnershipGroup(
  client: SqlClient,
  sourceId: string,
): Promise<SourceOwnershipMigrationGroup | undefined> {
  const sourceRows = await client.query<PgStoredSourceRow>(
    `select id, space_id as "workspaceId", status, source_json as "sourceJson",
            created_at as "createdAt", updated_at as "updatedAt"
       from takosumi_sources where id = $1`, [sourceId],
  );
  const sourceRow = sourceRows.rows[0];
  if (!sourceRow) return undefined;
  const source = sourceFromPgRow(sourceRow);
  if (!source) throw new Error(`source_ownership_migration_source_row_drift:${sourceId}`);
  const capsuleRows = await client.query<{
    id: string; workspaceId: string; sourceId: string | null; status: string;
    installConfigId: string; currentStateVersionId: string | null; capsuleJson: unknown;
  }>(
    `select id, space_id as "workspaceId", source_id as "sourceId", status,
            install_config_id as "installConfigId",
            current_state_version_id as "currentStateVersionId",
            installation_json as "capsuleJson"
       from takosumi_capsules
      where source_id = $1 or installation_json ->> 'sourceId' = $1
      order by id`, [sourceId],
  );
  const capsules: { capsule: Capsule; adoptedSnapshotId?: string }[] = [];
  // The canonical helper covers Apply, restore, and recovery provenance. All
  // reads it performs use this transaction's connection/snapshot.
  const lineageReader = new SqlOpenTofuControlStore({ client });
  for (const row of capsuleRows.rows) {
    const capsule = parseJson(row.capsuleJson) as Capsule;
    if (capsule.id !== row.id || capsule.workspaceId !== row.workspaceId ||
      capsule.sourceId !== row.sourceId || capsule.status !== row.status ||
      capsule.installConfigId !== row.installConfigId ||
      (capsule.currentStateVersionId ?? null) !== row.currentStateVersionId) {
      throw new Error(`source_ownership_migration_capsule_row_drift:${row.id}`);
    }
    const adopted = await getCapsuleAdoptedSourceSnapshot(lineageReader, capsule);
    capsules.push({ capsule, ...(adopted ? { adoptedSnapshotId: adopted.id } : {}) });
  }
  const snapshotRows = await client.query<{
    id: string; sourceId: string | null; fetchedAt: string; snapshotJson: unknown;
  }>(
    `select id, source_id as "sourceId", fetched_at as "fetchedAt",
            snapshot_json as "snapshotJson"
       from takosumi_source_snapshots
      where source_id = $1 or snapshot_json ->> 'sourceId' = $1
      order by id`, [sourceId],
  );
  const snapshots = snapshotRows.rows.map((row) => {
    const snapshot = parseJson(row.snapshotJson) as SourceSnapshot;
    if (snapshot.id !== row.id || snapshot.sourceId !== row.sourceId ||
      snapshot.fetchedAt !== row.fetchedAt) {
      throw new Error(`source_ownership_migration_snapshot_row_drift:${row.id}`);
    }
    return snapshot;
  });
  const runRows = await client.query<{
    id: string; kind: string; workspaceId: string; sourceId: string | null;
    capsuleId: string | null; status: string; runJson: unknown;
  }>(
    `select id, kind, space_id as "workspaceId", source_id as "sourceId",
            installation_id as "capsuleId", status, run_json as "runJson"
       from takosumi_runs where source_id = $1 or run_json ->> 'sourceId' = $1
         or installation_id in (select id from takosumi_capsules where source_id = $1)
         or run_json ->> 'capsuleId' in
           (select id from takosumi_capsules where source_id = $1)
       order by id`, [sourceId],
  );
  const syncRuns: SourceSyncRun[] = [];
  const compatibilityRuns: Run[] = [];
  const planRuns: PlanRun[] = [];
  const inFlightRunIds: string[] = [];
  for (const row of runRows.rows) {
    const run = parseJson(row.runJson) as Record<string, unknown>;
    if (run.id !== row.id || run.workspaceId !== row.workspaceId ||
      (run.sourceId ?? null) !== row.sourceId ||
      (run.capsuleId ?? null) !== row.capsuleId || run.status !== row.status ||
      (run.kind !== undefined && run.kind !== row.kind) ||
      (run.type !== undefined && run.type !== row.kind)) {
      throw new Error(`source_ownership_migration_run_row_drift:${row.id}`);
    }
    // PostgreSQL has no run_group_id column; the canonical run_json owns this
    // relationship. Cloning a grouped Source run without its RunGroup would
    // leave a false membership edge, so historical rows fail closed.
    if ((row.kind === "source_sync" || row.kind === "compatibility_check") &&
      run.runGroupId !== undefined && run.runGroupId !== null) {
      throw new Error(`source_ownership_migration_grouped_source_run:${row.id}`);
    }
    if (row.status !== "succeeded" && row.status !== "failed" &&
      row.status !== "cancelled" && row.status !== "expired") {
      inFlightRunIds.push(row.id);
    }
    if (row.kind === "source_sync" && row.sourceId === sourceId) {
      syncRuns.push(run as unknown as SourceSyncRun);
    }
    if (row.kind === "compatibility_check") {
      compatibilityRuns.push(run as unknown as Run);
    }
    if ((row.kind === "plan" || row.kind === "destroy_plan" ||
      row.kind === "drift_check") && row.capsuleId !== null) {
      planRuns.push(run as unknown as PlanRun);
    }
  }
  const reportRows = await client.query<PgCompatibilitySettlementReportRow>(
    `select id, source_id as "sourceId", installation_id as "capsuleId",
            source_snapshot_id as "sourceSnapshotId", module_path as "modulePath",
            level, findings_json as "findingsJson", providers_json as "providersJson",
            resources_json as "resourcesJson", data_sources_json as "dataSourcesJson",
            provisioners_json as "provisionersJson",
            root_module_variables_json as "rootModuleVariablesJson",
            root_module_variable_declarations_json as "rootModuleVariableDeclarationsJson",
            root_module_outputs_json as "rootModuleOutputsJson", created_at as "createdAt"
       from takosumi_capsule_compatibility_reports
      where source_id = $1 or source_snapshot_id in
        (select id from takosumi_source_snapshots where source_id = $1)
        or installation_id in (select id from takosumi_capsules where source_id = $1)
        -- A report without a Source (before 2026-07-14) belongs to the group
        -- through an app reference: a Capsule, Run or install plan of an app.
        or (source_id is null and id in (
          select installation_json ->> 'compatibilityReportId' from takosumi_capsules where source_id = $1
          union select run_json ->> 'compatibilityReportId' from takosumi_runs
            where installation_id in (select id from takosumi_capsules where source_id = $1)
          union select record_json ->> 'compatibilityReportId' from takosumi_git_install_plans
            where record_json ->> 'capsuleId' in (select id from takosumi_capsules where source_id = $1)
          union select record_json -> 'preflight' ->> 'compatibilityReportId' from takosumi_git_install_plans
            where record_json ->> 'capsuleId' in (select id from takosumi_capsules where source_id = $1)))
      order by id`, [sourceId],
  );
  // The migration moves reports without interpreting them, so rows from older
  // releases (for example a retired flat providers_json array) are carried
  // verbatim rather than read through the current report contract.
  const reports: SourceOwnershipMigrationReport[] = [];
  for (const row of reportRows.rows) {
    const report = sourceOwnershipMigrationReportFromRow(row, parseJson);
    reports.push(report.sourceId !== null ? report
      : { ...report, unscopedReferences: await pgUnscopedReportReferences(client, report.id) });
  }
  const gitPlanRows = await client.query<{
    id: string; workspaceId: string; phase: string; generation: number;
    reconcileLeaseToken: string | null; recordJson: unknown;
  }>(
    `select id, workspace_id as "workspaceId", phase, generation,
            reconcile_lease_token as "reconcileLeaseToken", record_json as "recordJson"
       from takosumi_git_install_plans
      where record_json ->> 'sourceId' = $1
         or record_json -> 'preflight' ->> 'sourceId' = $1
         or record_json ->> 'capsuleId' in
           (select id from takosumi_capsules where source_id = $1)
         or id = $2
      order by id`, [sourceId, source.createdByInstallPlanId ?? null],
  );
  const gitPlans = gitPlanRows.rows.map((row) => {
    const plan = parseJson(row.recordJson) as StoredGitInstallPlan;
    if (plan.id !== row.id || plan.workspaceId !== row.workspaceId ||
      plan.phase !== row.phase || plan.generation !== Number(row.generation)) {
      throw new Error(`source_ownership_migration_git_plan_row_drift:${row.id}`);
    }
    if ((plan.phase !== "reviewable" && plan.phase !== "failed" &&
      plan.phase !== "discarded" && !sourceCreatorPlanAllowsRetirement(plan, Date.now())) ||
      row.reconcileLeaseToken !== null) {
      inFlightRunIds.push(`git_install_plan:${row.id}`);
    }
    return plan;
  });
  const referencedCompatibilityRunIds = new Set(gitPlans.flatMap((plan) =>
    [plan.compatibilityCheckRunId, plan.preflight?.compatibilityCheckRunId]
      .filter((id): id is string => !!id)));
  for (const id of referencedCompatibilityRunIds) {
    if (compatibilityRuns.some((run) => run.id === id)) continue;
    const rows = await client.query<{
      id: string; kind: string; workspaceId: string; sourceId: string | null;
      capsuleId: string | null; status: string; runJson: unknown;
    }>(
      `select id, kind, space_id as "workspaceId", source_id as "sourceId",
              installation_id as "capsuleId", status, run_json as "runJson"
         from takosumi_runs where id = $1`, [id],
    );
    const row = rows.rows[0];
    if (!row) continue; // Engine reports the missing provenance before writing.
    const run = parseJson(row.runJson) as Run;
    if (row.kind !== "compatibility_check" || run.type !== row.kind ||
      run.id !== row.id || run.workspaceId !== row.workspaceId ||
      (run.sourceId ?? null) !== row.sourceId ||
      (run.capsuleId ?? null) !== row.capsuleId || run.status !== row.status) {
      throw new Error(`source_ownership_migration_run_row_drift:${id}`);
    }
    if (run.runGroupId !== undefined && run.runGroupId !== null) {
      throw new Error(`source_ownership_migration_grouped_source_run:${id}`);
    }
    compatibilityRuns.push(run);
    if (row.status !== "succeeded" && row.status !== "failed" &&
      row.status !== "cancelled" && row.status !== "expired") {
      inFlightRunIds.push(id);
    }
  }
  compatibilityRuns.sort((a, b) => a.id.localeCompare(b.id));
  const configIds = new Set<string>([
    ...capsules.map(({ capsule }) => capsule.installConfigId),
    ...gitPlans.flatMap((plan) => [plan.installConfigId, plan.preflight?.installConfigId,
      plan.revision?.base.installConfigId]).filter((id): id is string => !!id),
  ]);
  const pinnedConfigRows = await client.query<{
    id: string; workspaceId: string | null; configJson: unknown;
    createdAt: string; updatedAt: string;
  }>(
    `select id, space_id as "workspaceId", config_json as "configJson",
            created_at as "createdAt", updated_at as "updatedAt"
       from takosumi_install_configs
      where config_json #>> '{internal,genericOpenTofuSourceSnapshotId}' in
              (select id from takosumi_source_snapshots where source_id = $1)
         or config_json #>> '{internal,sourceSnapshotId}' in
              (select id from takosumi_source_snapshots where source_id = $1)
         or config_json #>> '{internal,migrationRestore,sourceSnapshotId}' in
              (select id from takosumi_source_snapshots where source_id = $1)
         or config_json #>> '{internal,reAdoption,sourceSnapshotId}' in
              (select id from takosumi_source_snapshots where source_id = $1)
      order by id`, [sourceId],
  );
  const configRows = [...pinnedConfigRows.rows];
  for (const id of configIds) {
    if (configRows.some((row) => row.id === id)) continue;
    const row = await client.query<typeof configRows[number]>(
      `select id, space_id as "workspaceId", config_json as "configJson",
              created_at as "createdAt", updated_at as "updatedAt"
         from takosumi_install_configs where id = $1`, [id],
    );
    if (!row.rows[0]) throw new Error(`source_ownership_migration_missing_install_config:${id}`);
    configRows.push(row.rows[0]);
  }
  const installConfigs = configRows.map((row) => {
    const config = parseJson(row.configJson) as StoredInstallConfig;
    if (config.id !== row.id || (config.workspaceId ?? null) !== row.workspaceId ||
      config.createdAt !== row.createdAt || config.updatedAt !== row.updatedAt ||
      (config.workspaceId !== undefined && config.workspaceId !== source.workspaceId)) {
      throw new Error(`source_ownership_migration_install_config_row_drift:${row.id}`);
    }
    return config;
  }).sort((a, b) => a.id.localeCompare(b.id));
  return { source, capsules, snapshots, syncRuns, compatibilityRuns, planRuns, reports, gitPlans,
    installConfigs,
    inFlightRunIds: [...new Set(inFlightRunIds)].sort() };
}

/**
 * Every app, in any Source, that references a report without a Source. Read in
 * the group's transaction, so the commit's re-read compares it too.
 */
async function pgUnscopedReportReferences(
  client: SqlClient,
  reportId: string,
): Promise<readonly SourceOwnershipMigrationReportReference[]> {
  const found = await client.query<{ capsuleId: string; sourceId: string | null }>(
    `select c.id as "capsuleId", c.source_id as "sourceId" from takosumi_capsules c
      where c.id in (select installation_id from takosumi_capsule_compatibility_reports where id = $1)
         or c.installation_json ->> 'compatibilityReportId' = $1
         or c.id in (select installation_id from takosumi_runs
           where run_json ->> 'compatibilityReportId' = $1)
         or c.id in (select record_json ->> 'capsuleId' from takosumi_git_install_plans
           where record_json ->> 'compatibilityReportId' = $1
              or record_json -> 'preflight' ->> 'compatibilityReportId' = $1)
      order by c.id`, [reportId],
  );
  return found.rows.map((row) => ({ capsuleId: row.capsuleId, sourceId: row.sourceId ?? null }));
}

/** All row changes for one Source happen under the caller's serializable transaction. */
async function pgCommitSourceOwnershipGroup(
  transaction: SqlTransaction,
  mutation: SourceOwnershipMigrationMutation,
): Promise<void> {
  const expected = mutation.expected;
  const source = mutation.retainedSource;
  if (source.id !== mutation.sourceId || source.workspaceId !== expected.source.workspaceId ||
    mutation.splits.some((split) => split.source.id === source.id ||
      split.source.workspaceId !== source.workspaceId ||
      split.source.ownerCapsuleId !== split.capsuleId ||
      split.capsule.id !== split.capsuleId ||
      split.capsule.sourceId !== split.source.id) ||
    new Set(mutation.splits.map((split) => split.capsuleId)).size !== mutation.splits.length ||
    mutation.splits.some((split) => !expected.capsules.some(({ capsule }) =>
      capsule.id === split.capsuleId && capsule.status !== "destroyed"))) {
    throw new TypeError("invalid Source ownership migration mutation");
  }
  const updatedSource = await transaction.query(
    `update takosumi_sources set status = $2, source_json = $3::jsonb,
            updated_at = $4 where id = $1 and space_id = $5 returning id`,
    [source.id, source.status, JSON.stringify(source), source.updatedAt, source.workspaceId],
  );
  if (updatedSource.rows.length !== 1) throw new Error("Source ownership migration lost Source row");
  for (const snapshot of mutation.retainedSnapshots) {
    if (!expected.snapshots.some((old) => old.id === snapshot.id &&
      old.sourceId === snapshot.sourceId) || snapshot.sourceId !== source.id) {
      throw new TypeError("invalid retained SourceSnapshot");
    }
    const result = await transaction.query(
      `update takosumi_source_snapshots set snapshot_json = $2::jsonb
        where id = $1 and source_id = $3 returning id`,
      [snapshot.id, JSON.stringify(snapshot), source.id],
    );
    if (result.rows.length !== 1) throw new Error("Source ownership migration lost SourceSnapshot row");
  }
  for (const run of mutation.retainedSyncRuns) {
    if (!expected.syncRuns.some((old) => old.id === run.id &&
      old.sourceId === run.sourceId) || run.sourceId !== source.id) {
      throw new TypeError("invalid retained SourceSyncRun");
    }
    const result = await transaction.query(
      `update takosumi_runs set run_json = $2::jsonb
        where id = $1 and kind = 'source_sync' and source_id = $3 returning id`,
      [run.id, JSON.stringify(run), source.id],
    );
    if (result.rows.length !== 1) throw new Error("Source ownership migration lost SourceSyncRun row");
  }
  for (const run of mutation.retainedCompatibilityRuns) {
    const original = expected.compatibilityRuns.find((old) => old.id === run.id);
    if (!original?.capsuleId || run.capsuleId !== undefined ||
      original.type !== "compatibility_check" || original.sourceId !== source.id ||
      !mutation.splits.some((split) => split.capsuleId === original.capsuleId) ||
      stableStringify(run) !== stableStringify({ ...original, capsuleId: undefined })) {
      throw new TypeError("invalid retained compatibility Run");
    }
    const result = await transaction.query(
      `update takosumi_runs
          set installation_id = null, run_json = $2::jsonb
        where id = $1 and kind = 'compatibility_check' and source_id = $3
          and installation_id = $4 returning id`,
      [run.id, JSON.stringify(run), source.id, original.capsuleId],
    );
    if (result.rows.length !== 1) {
      throw new Error("Source ownership migration lost compatibility Run row");
    }
  }
  for (const report of mutation.retainedReports) {
    const original = expected.reports.find((old) => old.id === report.id);
    if (!original?.capsuleId || report.capsuleId !== undefined ||
      original.sourceId !== source.id ||
      !mutation.splits.some((split) => split.capsuleId === original.capsuleId) ||
      stableStringify(report) !== stableStringify({ ...original, capsuleId: undefined })) {
      throw new TypeError("invalid retained compatibility report");
    }
    const result = await transaction.query(
      `update takosumi_capsule_compatibility_reports
          set installation_id = null
        where id = $1 and source_id = $2 and installation_id = $3 returning id`,
      [report.id, source.id, original.capsuleId],
    );
    if (result.rows.length !== 1) {
      throw new Error("Source ownership migration lost compatibility report row");
    }
  }
  for (const split of mutation.splits) {
    const freshSource = split.source;
    await transaction.query(
      `insert into takosumi_sources
        (id, space_id, status, source_json, created_at, updated_at)
       values ($1, $2, $3, $4::jsonb, $5, $6)`,
      [freshSource.id, freshSource.workspaceId, freshSource.status,
        JSON.stringify(freshSource), freshSource.createdAt, freshSource.updatedAt],
    );
    for (const { originalId, config } of split.installConfigs) {
      const original = expected.installConfigs.find((entry) => entry.id === originalId);
      if (!original || config.id === originalId ||
        (config.workspaceId ?? null) !== (original.workspaceId ?? null) ||
        stableStringify(config.workspaceManagementAuthority) !==
          stableStringify(original.workspaceManagementAuthority)) {
        throw new TypeError("invalid split InstallConfig");
      }
      await transaction.query(
        `insert into takosumi_install_configs
          (id, space_id, config_json, created_at, updated_at)
         values ($1, $2, $3::jsonb, $4, $5)`,
        [config.id, config.workspaceId ?? null, JSON.stringify(config),
          config.createdAt, config.updatedAt],
      );
    }
    for (const run of split.syncRuns) {
      if (run.sourceId !== freshSource.id || run.workspaceId !== freshSource.workspaceId) {
        throw new TypeError("invalid split SourceSyncRun");
      }
      await transaction.query(
        `insert into takosumi_runs
          (id, kind, space_id, source_id, installation_id, status,
           lease_token, heartbeat_at, created_at, run_json)
         values ($1, 'source_sync', $2, $3, null, $4, null, $5, $6, $7::jsonb)`,
        [run.id, run.workspaceId, run.sourceId, run.status,
          run.heartbeatAt ?? null, String(run.createdAt), JSON.stringify(run)],
      );
    }
    for (const snapshot of split.snapshots) {
      if (snapshot.sourceId !== freshSource.id || snapshot.workspaceId !== freshSource.workspaceId ||
        !split.syncRuns.some((run) => run.id === snapshot.fetchedByRunId)) {
        throw new TypeError("invalid split SourceSnapshot");
      }
      await transaction.query(
        `insert into takosumi_source_snapshots
          (id, source_id, snapshot_json, fetched_at)
         values ($1, $2, $3::jsonb, $4)`,
        [snapshot.id, snapshot.sourceId, JSON.stringify(snapshot), snapshot.fetchedAt],
      );
    }
    const originalReportsByCopyId = new Map(await Promise.all(expected.reports.map(async (old) =>
      [await sourceOwnershipSplitCopyId("cgr", old.id, split.capsuleId), old] as const)));
    for (const report of split.reports) {
      const original = originalReportsByCopyId.get(report.id);
      if (!original || report.sourceId !== freshSource.id ||
        (report.capsuleId !== undefined && report.capsuleId !== split.capsuleId) ||
        !split.snapshots.some((snapshot) => snapshot.id === report.sourceSnapshotId) ||
        report.sourceSnapshotId !==
          await sourceOwnershipSplitCopyId("snap", original.sourceSnapshotId, split.capsuleId) ||
        stableStringify(report) !== stableStringify({ ...original, id: report.id,
          sourceId: report.sourceId, sourceSnapshotId: report.sourceSnapshotId })) {
        throw new TypeError("invalid split compatibility report");
      }
      // Only identity changes. Copy the stored analysis columns from the
      // original row this transaction just re-read and compared, so a report
      // written by an older release keeps its exact stored shape.
      const copied = await transaction.query(
        `insert into takosumi_capsule_compatibility_reports
          (id, source_id, installation_id, source_snapshot_id, module_path,
           level, findings_json, providers_json, resources_json, data_sources_json,
           provisioners_json, root_module_variables_json,
           root_module_variable_declarations_json, root_module_outputs_json, created_at)
         select $1, $2, $3, $4, module_path,
                level, findings_json, providers_json, resources_json, data_sources_json,
                provisioners_json, root_module_variables_json,
                root_module_variable_declarations_json, root_module_outputs_json, created_at
           from takosumi_capsule_compatibility_reports
          where id = $5 and source_id = $6
         returning id`,
        [report.id, report.sourceId, report.capsuleId ?? null, report.sourceSnapshotId,
          original.id, source.id],
      );
      if (copied.rows.length !== 1) {
        throw new Error("Source ownership migration lost compatibility report row");
      }
    }
    for (const run of split.compatibilityRuns) {
      if (run.type !== "compatibility_check" || run.sourceId !== freshSource.id ||
        run.workspaceId !== freshSource.workspaceId ||
        expected.compatibilityRuns.length === 0 ||
        expected.compatibilityRuns.some((old) => old.id === run.id) ||
        (run.sourceSnapshotId !== undefined &&
          !split.snapshots.some((snapshot) => snapshot.id === run.sourceSnapshotId)) ||
        (run.compatibilityReportId !== undefined &&
          !split.reports.some((report) => report.id === run.compatibilityReportId) &&
          // A kept report without a Source is referenced by its original id.
          !expected.reports.some((report) => report.id === run.compatibilityReportId &&
            report.sourceId === null))) {
        throw new TypeError("invalid split compatibility Run");
      }
      await transaction.query(
        `insert into takosumi_runs
          (id, kind, space_id, source_id, installation_id, status,
           lease_token, heartbeat_at, created_at, run_json)
         values ($1, 'compatibility_check', $2, $3, $4, $5, null, $6, $7, $8::jsonb)`,
        [run.id, run.workspaceId, run.sourceId, run.capsuleId ?? null,
          run.status, run.heartbeatAt ?? null, String(run.createdAt), JSON.stringify(run)],
      );
    }
    const capsuleResult = await transaction.query(
      `update takosumi_capsules set source_id = $2, installation_json = $3::jsonb,
              install_config_id = $4, updated_at = $5
        where id = $1 and source_id = $6 and space_id = $7 returning id`,
      [split.capsuleId, freshSource.id, JSON.stringify(split.capsule),
        split.capsule.installConfigId, split.capsule.updatedAt, source.id, source.workspaceId],
    );
    if (capsuleResult.rows.length !== 1) throw new Error("Source ownership migration lost Capsule row");
    for (const plan of split.planRuns) {
      if (plan.capsuleId !== split.capsuleId ||
        !expected.planRuns.some((old) => old.id === plan.id && old.capsuleId === plan.capsuleId)) {
        throw new TypeError("invalid split PlanRun");
      }
      const result = await transaction.query(
        `update takosumi_runs set run_json = $2::jsonb
          where id = $1 and kind in ('plan', 'destroy_plan', 'drift_check')
            and installation_id = $3 returning id`,
        [plan.id, JSON.stringify(plan), split.capsuleId],
      );
      if (result.rows.length !== 1) throw new Error("Source ownership migration lost PlanRun row");
    }
    for (const plan of split.gitPlans) {
      if (plan.capsuleId !== split.capsuleId ||
        !expected.gitPlans.some((old) => old.id === plan.id)) {
        throw new TypeError("invalid split GitInstallPlan");
      }
      const result = await transaction.query(
        `update takosumi_git_install_plans set record_json = $2::jsonb
          where id = $1 and workspace_id = $3 returning id`,
        [plan.id, JSON.stringify(plan), source.workspaceId],
      );
      if (result.rows.length !== 1) throw new Error("Source ownership migration lost GitInstallPlan row");
    }
  }
  for (const activity of mutation.activity) {
    if (activity.workspaceId !== source.workspaceId || activity.action !== "source.split" ||
      !mutation.splits.some((split) => split.source.id === activity.targetId)) {
      throw new TypeError("invalid Source ownership migration Activity");
    }
    await transaction.query(
      `insert into takosumi_audit_events
        (id, space_id, actor_id, action, target_type, target_id, run_id,
         event_json, created_at)
       values ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9)`,
      [activity.id, activity.workspaceId, activity.actorId ?? null, activity.action,
        activity.targetType, activity.targetId, activity.runId ?? null,
        JSON.stringify(activity), activity.createdAt],
    );
  }
}

/**
 * Reconcile the physical Source columns with the sealed JSON record before a
 * configuration CAS. A mismatch is treated as an immutable conflict; callers
 * cannot use a candidate write to repair ownership or identity drift.
 */
function sourceFromPgRow(row: PgStoredSourceRow): StoredSource | undefined {
  const value = parseJson(row.sourceJson);
  if (value === null || typeof value !== "object") return undefined;
  const source = value as Partial<StoredSource>;
  if (
    source.id !== row.id ||
    source.workspaceId !== row.workspaceId ||
    source.status !== row.status ||
    source.createdAt !== row.createdAt ||
    source.updatedAt !== row.updatedAt
  ) {
    return undefined;
  }
  return source as StoredSource;
}

interface PgProjectRow extends Record<string, unknown> {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly slug: string;
  readonly projectJson: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/** Reconcile physical Project columns with the canonical JSON record. */
function projectFromPgRow(row: PgProjectRow): Project | undefined {
  const value = parseJson(row.projectJson);
  if (value === null || typeof value !== "object") return undefined;
  const project = value as Partial<Project>;
  if (
    project.id !== row.id ||
    project.workspaceId !== row.workspaceId ||
    project.name !== row.name ||
    project.slug !== row.slug ||
    project.createdAt !== row.createdAt ||
    project.updatedAt !== row.updatedAt ||
    project.projectJson === null ||
    typeof project.projectJson !== "object"
  ) {
    return undefined;
  }
  return project as Project;
}

function parseRow(row: JsonRow | undefined): unknown {
  if (!row) return undefined;
  return parseJson(row.json);
}

function parseJson(value: unknown): unknown {
  if (typeof value === "string") {
    if (value === "") return null;
    return JSON.parse(value);
  }
  return value;
}

function isUniqueConstraintViolation(error: unknown): boolean {
  if (error === null || typeof error !== "object") return false;
  const candidate = error as {
    readonly code?: unknown;
    readonly message?: unknown;
  };
  return candidate.code === "23505" ||
    (typeof candidate.message === "string" &&
      /duplicate key|unique constraint/iu.test(candidate.message));
}

/**
 * Persist a public Run payload while retaining the row's private original
 * Workspace-management authority. The RHS references the existing PostgreSQL
 * JSONB value, so transitions, terminal commits, and raw puts all preserve
 * that key atomically instead of relying on a pre-read merge.
 */
function runJsonPreservingManagementAuthority(
  run: StoredRunRecord,
): SQL {
  const publicRun = publicStoredRun(run);
  return sql`${JSON.stringify(publicRun)}::jsonb || CASE
    WHEN ${pgSchema.runs.runJson} ? 'workspaceManagementAuthority'
    THEN jsonb_build_object(
      'workspaceManagementAuthority',
      ${pgSchema.runs.runJson} -> 'workspaceManagementAuthority'
    )
    ELSE '{}'::jsonb
  END || CASE
    WHEN ${pgSchema.runs.runJson} ? 'sourceSyncAutoUpdateTargets'
    THEN jsonb_build_object('sourceSyncAutoUpdateTargets', ${pgSchema.runs.runJson} -> 'sourceSyncAutoUpdateTargets')
    ELSE '{}'::jsonb
  END || CASE
    WHEN ${pgSchema.runs.runJson} ? 'sourceSyncPlanPreparation'
    THEN jsonb_build_object('sourceSyncPlanPreparation', ${pgSchema.runs.runJson} -> 'sourceSyncPlanPreparation')
    ELSE '{}'::jsonb
  END`;
}

/** Merge the current append-only audit trail into a same-row Run replacement. */
function runJsonPreservingAuditEvents(run: PlanRun | ApplyRun): SQL {
  const current = pgSchema.runs.runJson;
  const candidateEvents = JSON.stringify(run.auditEvents);
  return sql`jsonb_set(
    ${runJsonPreservingManagementAuthority(run)}, '{auditEvents}',
    COALESCE(${current} -> 'auditEvents', '[]'::jsonb) ||
    COALESCE((
      SELECT jsonb_agg(candidate.value ORDER BY candidate.ordinality)
      FROM jsonb_array_elements(${candidateEvents}::jsonb)
        WITH ORDINALITY AS candidate(value, ordinality)
      WHERE NOT EXISTS (
        SELECT 1 FROM jsonb_array_elements(
          COALESCE(${current} -> 'auditEvents', '[]'::jsonb)
        ) AS existing(value)
        WHERE existing.value ->> 'id' = candidate.value ->> 'id'
      )
    ), '[]'::jsonb)
  )`;
}

function sourceSyncRunJsonPreservingAuthority(run: SourceSyncRun): SQL {
  return runJsonPreservingManagementAuthority(run);
}

/**
 * Persist a public InstallConfig while retaining the row's private original
 * Workspace-management authority. The existing JSONB key is copied inside
 * the same SQL write, so a public full-record rewrite cannot erase, replace,
 * or mint that metadata through a read/merge/write race.
 */
function installConfigJsonPreservingAuthority(config: InstallConfig): SQL {
  const publicConfig = publicStoredInstallConfig(config);
  return sql`${JSON.stringify(publicConfig)}::jsonb || CASE
    WHEN ${pgSchema.installConfigs.configJson} ? 'workspaceManagementAuthority'
    THEN jsonb_build_object(
      'workspaceManagementAuthority',
      ${pgSchema.installConfigs.configJson} -> 'workspaceManagementAuthority'
    )
    ELSE '{}'::jsonb
  END`;
}

function capsuleValues(capsule: Capsule) {
  const normalized = capsuleWithoutOwnership(normalizeCapsuleRecord(capsule));
  return {
    id: normalized.id,
    workspaceId: normalized.workspaceId,
    projectId: normalized.projectId,
    name: normalized.name,
    environment: normalized.environment,
    sourceId: normalized.sourceId,
    installConfigId: normalized.installConfigId,
    currentStateVersionId: normalized.currentStateVersionId ?? null,
    status: normalized.status,
    capsuleJson: normalized,
    createdAt: normalized.createdAt,
    updatedAt: normalized.updatedAt,
  };
}

function stripRunHeartbeat<R extends PlanRun | ApplyRun | SourceSyncRun | Run>(
  run: R,
): R {
  const { heartbeatAt, ...withoutHeartbeat } = run;
  void heartbeatAt;
  return withoutHeartbeat as R;
}

// --- tx-aware upserts -------------------------------------------------------
//
// These mirror the `#pgUpsert(...)` payloads in putStateVersion
// / putOutput but take an explicit drizzle handle so the SAME insert can
// run on either the shared `#db` (the put* methods) or a transaction-bound
// drizzle handle (the atomic commitRunState path). Keeping ONE column
// payload per entity means the transactional and non-transactional writes stay
// byte-for-byte identical.

/**
 * Tx-aware §27 `runs` upsert (the commit-tail fold helper). Writes a PlanRun /
 * ApplyRun row through the given drizzle handle (the transaction-bound one), so
 * the run-status write commits atomically with the StateVersion. Mirrors the
 * `#putRunDrizzle` column payload exactly. `clearLease` nulls the lease fence on
 * the same write (the terminal ApplyRun path); otherwise the lease column rides
 * the run's own `heartbeatAt`.
 *
 * Both rows written through this helper are TERMINAL (the succeeded ApplyRun and
 * the apply-once PlanRun marker), so the lease fence is always nulled — the
 * commit-tail fold never re-stamps a live lease.
 */
async function pgUpsertRun(
  db: PgRemoteDatabase<typeof pgSchema>,
  kind: string,
  run: PlanRun | ApplyRun,
): Promise<void> {
  const plan = isPlanRunRecord(run);
  const publicRun = publicStoredRun(plan ? withoutPendingAutoApply(run) : run);
  const merged = runJsonPreservingAuditEvents(publicRun);
  // An Apply may have captured its Plan before its reservation was cleared.
  const runJson = plan ? sql`${merged} || CASE
    WHEN ${pgSchema.runs.runJson} ? 'pendingAutoApplyRunId'
    THEN jsonb_build_object('pendingAutoApplyRunId', ${pgSchema.runs.runJson} -> 'pendingAutoApplyRunId')
    ELSE '{}'::jsonb
  END` : merged;
  const values = {
    id: publicRun.id,
    kind,
    workspaceId: publicRun.workspaceId,
    sourceId: null,
    capsuleId: publicRun.capsuleId ?? null,
    status: publicRun.status,
    leaseToken: null as string | null,
    heartbeatAt: publicRun.heartbeatAt ?? null,
    createdAt: String(publicRun.createdAt),
    runJson: publicRun,
  };
  const written = await db
    .insert(pgSchema.runs)
    .values(values)
    .onConflictDoUpdate({
      target: pgSchema.runs.id,
      set: {
        kind: values.kind,
        workspaceId: values.workspaceId,
        sourceId: values.sourceId,
        capsuleId: values.capsuleId,
        status: values.status,
        leaseToken: values.leaseToken,
        heartbeatAt: values.heartbeatAt,
        createdAt: values.createdAt,
        runJson,
      },
      setWhere: and(
        eq(pgSchema.runs.kind, kind),
        eq(pgSchema.runs.workspaceId, publicRun.workspaceId),
        sql`${pgSchema.runs.runJson} ->> 'id' = ${publicRun.id}`,
        sql`${pgSchema.runs.runJson} ->> 'workspaceId' = ${publicRun.workspaceId}`,
      ),
    })
    .returning({ id: pgSchema.runs.id });
  if (written.length === 0) {
    throw new TypeError("Run stored identity cannot change");
  }
}

async function pgUpdateTerminalRunWithLease(
  db: PgRemoteDatabase<typeof pgSchema>,
  kind: string,
  allowedKinds: readonly string[],
  run: PlanRun | ApplyRun | SourceSyncRun | Run,
  leaseToken: string,
  autoUpdateTargets?: readonly SourceSyncAutoUpdateTarget[],
): Promise<boolean> {
  const publicRun = publicStoredRun(run as StoredRunRecord);
  const runJson = runJsonPreservingManagementAuthority(publicRun);
  const values = {
    kind,
    workspaceId: publicRun.workspaceId,
    sourceId: "sourceId" in publicRun ? (publicRun.sourceId ?? null) : null,
    capsuleId: "capsuleId" in publicRun ? (publicRun.capsuleId ?? null) : null,
    status: publicRun.status,
    leaseToken: null as string | null,
    heartbeatAt: publicRun.heartbeatAt ?? null,
    createdAt: String(publicRun.createdAt),
    runJson: kind === "plan" || kind === "destroy_plan" || kind === "drift_check" ||
        kind === "apply" || kind === "destroy_apply"
      ? runJsonPreservingAuditEvents(publicRun as PlanRun | ApplyRun)
      : autoUpdateTargets?.length
        ? sql`${runJson} || jsonb_build_object('sourceSyncAutoUpdateTargets', ${JSON.stringify(autoUpdateTargets)}::jsonb)`
        : runJson,
  };
  const rows = await db
    .update(pgSchema.runs)
    .set(values)
    .where(
      and(
        eq(pgSchema.runs.id, publicRun.id),
        inArray(pgSchema.runs.kind, [...allowedKinds]),
        eq(pgSchema.runs.workspaceId, publicRun.workspaceId),
        sql`${pgSchema.runs.runJson} ->> 'id' = ${publicRun.id}`,
        sql`${pgSchema.runs.runJson} ->> 'workspaceId' = ${publicRun.workspaceId}`,
        kind === RUN_KIND_SOURCE_SYNC
          ? sql`${pgSchema.runs.runJson} ->> 'kind' = ${RUN_KIND_SOURCE_SYNC}`
          : kind === RUN_KIND_RESTORE
            ? sql`${pgSchema.runs.runJson} ->> 'type' = ${RUN_KIND_RESTORE}`
            : sql`true`,
        eq(pgSchema.runs.status, "running"),
        eq(pgSchema.runs.leaseToken, leaseToken),
      ),
    )
    .returning({ id: pgSchema.runs.id });
  return rows.length > 0;
}

async function pgInsertOrAdoptSourceSnapshot(
  db: PgRemoteDatabase<typeof pgSchema>,
  snapshot: SourceSnapshot,
): Promise<void> {
  const inserted = await db
    .insert(pgSchema.sourceSnapshots)
    .values({
      id: snapshot.id,
      sourceId: snapshot.sourceId,
      snapshotJson: snapshot,
      fetchedAt: snapshot.fetchedAt,
    })
    .onConflictDoNothing({ target: pgSchema.sourceSnapshots.id })
    .returning({ id: pgSchema.sourceSnapshots.id });
  if (inserted.length > 0) return;
  const rows = await db
    .select({ json: pgSchema.sourceSnapshots.snapshotJson })
    .from(pgSchema.sourceSnapshots)
    .where(eq(pgSchema.sourceSnapshots.id, snapshot.id))
    .limit(1);
  const existing = normalizeOptionalSourceSnapshotRecord(
    parseRow(rows[0]) as SourceSnapshot | undefined,
  );
  if (!existing || !sourceSnapshotsExactlyMatch(existing, snapshot)) {
    throw new SourceSnapshotConflictError(snapshot.id);
  }
}

/**
 * Fold the successful SourceSync observation into the existing Source row.
 *
 * The address predicates pin the physical Source and its configured default
 * Git address, while the JSON mutation is built from the current row so every
 * other configuration and hook field is preserved. Compliant configuration
 * CAS writes serialize through the Workspace lock; if one advances the row
 * first, this update observes that latest JSON rather than replacing it. This
 * helper never creates a Source row and does not consult Workspace management:
 * it settles the same lease that was already committed above.
 */
async function pgMergeSourceSyncCursor(
  db: PgRemoteDatabase<typeof pgSchema>,
  run: SourceSyncRun,
  snapshot: SourceSnapshot,
): Promise<void> {
  if (snapshot.resolvedCommit === undefined) return;
  const observedAt = run.finishedAt ?? snapshot.fetchedAt;
  await db
    .update(pgSchema.sources)
    .set({
      sourceJson: sql`jsonb_set(
        jsonb_set(
          ${pgSchema.sources.sourceJson},
          '{lastSeenCommit}',
          to_jsonb(${snapshot.resolvedCommit}::text),
          true
        ),
        '{updatedAt}',
        to_jsonb(${observedAt}::text),
        true
      )`,
      updatedAt: observedAt,
    })
    .where(
      and(
        eq(pgSchema.sources.id, run.sourceId),
        eq(pgSchema.sources.workspaceId, run.workspaceId),
        sql`${pgSchema.sources.sourceJson} ->> 'workspaceId' = ${run.workspaceId}`,
        sql`${pgSchema.sources.sourceJson} ->> 'url' = ${run.url}`,
        sql`${pgSchema.sources.sourceJson} ->> 'defaultRef' = ${run.ref}`,
        sql`${pgSchema.sources.sourceJson} ->> 'defaultPath' = ${run.path}`,
      ),
    );
}

function pgSourceSyncClaimWhere(db: PgRemoteDatabase<typeof pgSchema>, admission: SourceSyncPlanAdmission) {
  const { snapshot, target } = admission;
  const capsules = pgSchema.capsules;
  const snapshots = pgSchema.sourceSnapshots;
  const latest = db.select({ id: snapshots.id }).from(snapshots)
    .where(and(
      eq(snapshots.sourceId, snapshot.sourceId),
      sql`${snapshots.snapshotJson} ->> 'workspaceId' = ${snapshot.workspaceId}`,
      sql`${snapshots.snapshotJson} ->> 'url' = ${snapshot.url}`,
      sql`${snapshots.snapshotJson} ->> 'ref' = ${snapshot.ref}`,
      sql`${snapshots.snapshotJson} ->> 'path' = ${snapshot.path}`,
    )).orderBy(desc(snapshots.fetchedAt), desc(snapshots.id)).limit(1);
  const owner = target.appAuthority;
  return and(
    eq(capsules.workspaceId, snapshot.workspaceId),
    eq(capsules.sourceId, snapshot.sourceId),
    eq(capsules.installConfigId, target.installConfigId),
    sql`${capsules.capsuleJson} ->> 'autoUpdateRevision' IS NOT DISTINCT FROM ${target.autoUpdateRevision}`,
    sql`(${latest}) = ${snapshot.id}`,
    owner.kind === "legacy" ? isNull(capsules.ownerAccountId) : and(
      eq(capsules.ownerAccountId, owner.ownerAccountId),
      eq(capsules.ownershipEpoch, owner.ownershipEpoch),
      eq(capsules.managementState, "active"),
      eq(capsules.managementEpoch, owner.managementEpoch),
    ),
  );
}

interface PgSourceSyncSettlementCapsuleRow extends Record<string, unknown>, PgCapsuleAdmissionOwnershipRow {
  readonly executionAuthorityEpoch: number | string | null;
  readonly id: string;
  readonly workspaceId: string;
  readonly projectId: string;
  readonly name: string;
  readonly environment: string;
  readonly sourceId: string | null;
  readonly installConfigId: string;
  readonly currentStateVersionId: string | null;
  readonly status: string;
  readonly capsuleJson: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * Lock and decode the non-destroyed owning Capsule for a SourceSync
 * settlement. A coherent destroyed row is terminal history and is excluded;
 * any disagreement between its physical and canonical identity keeps it in
 * the census and fails closed below instead of silently hiding corruption.
 * Physical columns are checked against the canonical JSON while the lock is
 * held so an out-of-band fixture cannot be mistaken for a stable observation.
 */
async function pgLockSourceSyncSettlementCapsules(
  transaction: SqlTransaction,
  workspaceId: string,
  sourceId: string,
): Promise<readonly {
  readonly capsule: Capsule;
  readonly target: SourceSyncAutoUpdateTarget | undefined;
}[]> {
  const rows = await transaction.query<PgSourceSyncSettlementCapsuleRow>(
    `select id,
            space_id as "workspaceId",
            project_id as "projectId",
            name,
            environment,
            source_id as "sourceId",
            install_config_id as "installConfigId",
            current_state_version_id as "currentStateVersionId",
            execution_authority_epoch as "executionAuthorityEpoch",
            owner_account_id as "ownerAccountId",
            ownership_epoch as "ownershipEpoch",
            management_state as "managementState",
            management_epoch as "managementEpoch",
            status,
            installation_json as "capsuleJson",
            created_at as "createdAt",
            updated_at as "updatedAt"
      from takosumi_capsules
      where space_id = $1
        and (id = (select source_json ->> 'ownerCapsuleId' from takosumi_sources where id = $2 and space_id = $1)
          or ((select source_json ->> 'ownerCapsuleId' from takosumi_sources where id = $2 and space_id = $1) is null
            and (source_id = $2 or installation_json ->> 'sourceId' = $2)))
        and not (
          status = 'destroyed'
          and coalesce(installation_json ->> 'status', '') = 'destroyed'
          and coalesce(installation_json ->> 'id', '') = id
          and coalesce(installation_json ->> 'workspaceId', '') = space_id
        )
      order by created_at, id
      limit ${MAX_SOURCE_RECONCILIATION_CAPSULES + 1}
      for update`,
    [workspaceId, sourceId],
  );
  return rows.rows.map((row) => {
    const capsule = normalizeCapsuleRecord(
      parseJson(row.capsuleJson) as Capsule,
    );
    if (
      capsule.id !== row.id ||
      capsule.workspaceId !== row.workspaceId ||
      capsule.projectId !== row.projectId ||
      capsule.name !== row.name ||
      capsule.environment !== row.environment ||
      (capsule.sourceId ?? null) !== row.sourceId ||
      capsule.installConfigId !== row.installConfigId ||
      (capsule.currentStateVersionId ?? null) !==
        row.currentStateVersionId ||
      capsule.status !== row.status ||
      capsule.createdAt !== row.createdAt ||
      capsule.updatedAt !== row.updatedAt
    ) {
      throw new SourceSyncSettlementConflictError();
    }
    return {
      capsule,
      target: sourceSyncAutoUpdateTarget(
        pgCapsuleForAppAdmission(capsule, row),
        Number(row.executionAuthorityEpoch),
      ),
    };
  });
}

/** Lock the exact Source row before the helper captures its full record. */
async function pgLockSourceSyncSettlementSource(
  transaction: SqlTransaction,
  sourceId: string,
): Promise<void> {
  await transaction.query(
    `select id
       from takosumi_sources
      where id = $1
      for update`,
    [sourceId],
  );
}

/**
 * Lock every lineage row named by one helper observation. Run-family reads
 * share the physical `runs` table, so IDs are locked together even when a
 * getter observed an absent Apply but a Restore row occupies that ID.
 */
async function pgLockSourceSyncSettlementLineage(
  transaction: SqlTransaction,
  reads: readonly SourceSyncSettlementRead[],
): Promise<void> {
  const stateIds = new Set<string>();
  const runIds = new Set<string>();
  const snapshotIds = new Set<string>();
  for (const read of reads) {
    if (!read.id) continue;
    switch (read.kind) {
      case "state":
        stateIds.add(read.id);
        break;
      case "apply":
      case "plan":
      case "restore":
        runIds.add(read.id);
        break;
      case "snapshot":
        snapshotIds.add(read.id);
        break;
      case "source":
        // The exact Source is locked before helper observation, regardless of
        // whether the getter reports it present or absent.
        break;
    }
  }

  const lockIds = async (table: string, ids: Set<string>): Promise<void> => {
    const ordered = [...ids].sort();
    if (ordered.length === 0) return;
    const placeholders = ordered.map((_, index) => `$${index + 1}`).join(", ");
    await transaction.query(
      `select id
         from ${table}
        where id in (${placeholders})
        order by id
        for update`,
      ordered,
    );
  };

  // Keep the lock order stable across concurrent SourceSync settlements.
  await lockIds("takosumi_state_versions", stateIds);
  await lockIds("takosumi_runs", runIds);
  await lockIds("takosumi_source_snapshots", snapshotIds);
}

/** Read one helper-projected lineage entity through the transaction-bound store. */
async function pgSourceSyncSettlementReadRecord(
  reader: SourceSyncSettlementReader,
  read: SourceSyncSettlementRead,
): Promise<unknown> {
  switch (read.kind) {
    case "source":
      return await reader.getSource(read.id);
    case "state":
      return await reader.getStateVersion(read.id);
    case "apply":
      return await reader.getApplyRun(read.id);
    case "plan":
      return await reader.getPlanRun(read.id);
    case "recovery":
      return await reader.getStateRecoveryRun(read.id);
    case "restore":
      return await reader.getBackupRun(read.id);
    case "snapshot":
      return await reader.getSourceSnapshot(read.id);
  }
}

/** Validate every observed read, including explicit absence (`value: null`). */
async function pgSourceSyncSettlementReadsMatch(
  transaction: SqlTransaction,
  reader: SourceSyncSettlementReader,
  reads: readonly SourceSyncSettlementRead[],
): Promise<boolean> {
  const records = new Map<string, unknown>();
  const physicalMatches = new Map<string, boolean>();
  for (const read of reads) {
    const key = `${read.kind}\u0000${read.id}`;
    if (!records.has(key)) {
      records.set(key, await pgSourceSyncSettlementReadRecord(reader, read));
    }
    if (!sourceSyncSettlementReadMatches(read, records.get(key))) {
      return false;
    }
    if (!physicalMatches.has(key)) {
      physicalMatches.set(
        key,
        await pgSourceSyncSettlementPhysicalReadMatches(
          transaction,
          read,
          records.get(key),
        ),
      );
    }
    if (!physicalMatches.get(key)) return false;
  }
  return true;
}

interface PgSourceSyncSettlementSnapshotRow extends Record<string, unknown> {
  readonly id: string;
  readonly sourceId: string | null;
  readonly snapshotJson: unknown;
}

interface PgSourceSyncSettlementStateRow extends Record<string, unknown> {
  readonly id: string;
  readonly workspaceId: string;
  readonly capsuleId: string;
  readonly environment: string;
  readonly generation: number;
  readonly snapshotJson: unknown;
  readonly createdAt: string;
}

interface PgSourceSyncSettlementRunRow extends Record<string, unknown> {
  readonly id: string;
  readonly kind: string;
  readonly runJson: unknown;
}

/**
 * Re-check the physical projection for one observed lineage read while all
 * rows are held by the settlement transaction. The JSON getters above are
 * intentionally retained for the domain projection; these checks close the
 * gap where a torn searchable column would otherwise leave the same JSON
 * looking stable.
 */
async function pgSourceSyncSettlementPhysicalReadMatches(
  transaction: SqlTransaction,
  read: SourceSyncSettlementRead,
  record: unknown,
): Promise<boolean> {
  switch (read.kind) {
    case "source": {
      const rows = await transaction.query<PgStoredSourceRow>(
        `select id,
                space_id as "workspaceId",
                status,
                source_json as "sourceJson",
                created_at as "createdAt",
                updated_at as "updatedAt"
           from takosumi_sources
          where id = $1
          limit 1`,
        [read.id],
      );
      const row = rows.rows[0];
      if (read.value === null) return row === undefined;
      if (row === undefined) return false;
      try {
        const physical = sourceFromPgRow(row);
        return physical !== undefined &&
          stableStringify(physical) === stableStringify(record);
      } catch {
        return false;
      }
    }
    case "snapshot": {
      const rows = await transaction.query<PgSourceSyncSettlementSnapshotRow>(
        `select id,
                source_id as "sourceId",
                snapshot_json as "snapshotJson"
           from takosumi_source_snapshots
          where id = $1
          limit 1`,
        [read.id],
      );
      const row = rows.rows[0];
      if (read.value === null) return row === undefined;
      if (row === undefined || record === undefined || record === null ||
        typeof record !== "object" || Array.isArray(record)) return false;
      const snapshot = record as Partial<SourceSnapshot>;
      return row.sourceId === (snapshot.sourceId ?? null);
    }
    case "state": {
      const rows = await transaction.query<PgSourceSyncSettlementStateRow>(
        `select id,
                space_id as "workspaceId",
                installation_id as "capsuleId",
                environment,
                generation,
                snapshot_json as "snapshotJson",
                created_at as "createdAt"
           from takosumi_state_versions
          where id = $1
          limit 1`,
        [read.id],
      );
      const row = rows.rows[0];
      if (read.value === null) return row === undefined;
      if (row === undefined || record === undefined || record === null ||
        typeof record !== "object" || Array.isArray(record)) return false;
      const state = record as Partial<StateVersion>;
      return row.id === state.id &&
        row.workspaceId === state.workspaceId &&
        row.capsuleId === state.capsuleId &&
        row.environment === state.environment &&
        row.generation === state.generation &&
        row.createdAt === state.createdAt;
    }
    case "apply":
    case "plan":
    case "restore":
    case "recovery": {
      const rows = await transaction.query<PgSourceSyncSettlementRunRow>(
        `select id,
                kind,
                run_json as "runJson"
           from takosumi_runs
          where id = $1
          limit 1`,
        [read.id],
      );
      const row = rows.rows[0];
      if (read.value === null) {
        return row === undefined ||
          !pgSourceSyncSettlementRunFamilyMatches(read.kind, row);
      }
      return row !== undefined &&
        pgSourceSyncSettlementRunFamilyMatches(read.kind, row);
    }
  }
}

/** Match the physical Run discriminator to the getter family before commit. */
function pgSourceSyncSettlementRunFamilyMatches(
  kind: Extract<SourceSyncSettlementRead["kind"], "apply" | "plan" | "restore" | "recovery">,
  row: PgSourceSyncSettlementRunRow,
): boolean {
  const allowed = kind === "apply"
    ? ["apply", "destroy_apply"]
    : kind === "plan"
      ? ["plan", "destroy_plan", "drift_check"]
      : kind === "recovery" ? ["state_recovery"] : ["backup", "restore"];
  if (!allowed.includes(row.kind)) return false;
  let value: unknown;
  try {
    value = parseJson(row.runJson);
  } catch {
    return false;
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  if (kind === "apply") {
    return Object.hasOwn(value, "planRunId") && Object.hasOwn(value, "expected");
  }
  if (kind === "plan") {
    return Object.hasOwn(value, "sourceDigest") &&
      Object.hasOwn(value, "variablesDigest");
  }
  return true;
}

/** Create-or-adopt a deterministic stale Activity row without overwriting IDs. */
async function pgInsertOrAdoptSourceSyncActivity(
  db: PgRemoteDatabase<typeof pgSchema>,
  activity: ActivityEvent,
): Promise<void> {
  const inserted = await db
    .insert(pgSchema.auditEvents)
    .values({
      id: activity.id,
      workspaceId: activity.workspaceId,
      actorId: activity.actorId ?? null,
      action: activity.action,
      targetType: activity.targetType,
      targetId: activity.targetId,
      runId: activity.runId ?? null,
      eventJson: activity,
      createdAt: activity.createdAt,
    })
    .onConflictDoNothing({ target: pgSchema.auditEvents.id })
    .returning({ id: pgSchema.auditEvents.id });
  if (inserted.length > 0) return;

  const rows = await db
    .select({
      id: pgSchema.auditEvents.id,
      workspaceId: pgSchema.auditEvents.workspaceId,
      actorId: pgSchema.auditEvents.actorId,
      action: pgSchema.auditEvents.action,
      targetType: pgSchema.auditEvents.targetType,
      targetId: pgSchema.auditEvents.targetId,
      runId: pgSchema.auditEvents.runId,
      createdAt: pgSchema.auditEvents.createdAt,
      json: pgSchema.auditEvents.eventJson,
    })
    .from(pgSchema.auditEvents)
    .where(eq(pgSchema.auditEvents.id, activity.id))
    .limit(1);
  const row = rows[0];
  const existing = parseRow(row) as ActivityEvent | undefined;
  if (
    !row ||
    !existing ||
    row.workspaceId !== activity.workspaceId ||
    (row.actorId ?? undefined) !== activity.actorId ||
    row.action !== activity.action ||
    row.targetType !== activity.targetType ||
    row.targetId !== activity.targetId ||
    (row.runId ?? undefined) !== activity.runId ||
    row.createdAt !== activity.createdAt ||
    stableStringify(existing) !== stableStringify(activity)
  ) {
    throw new SourceSyncSettlementConflictError();
  }
}

async function pgUpsertStateVersion(
  db: PgRemoteDatabase<typeof pgSchema>,
  snapshot: StateVersion,
): Promise<void> {
  await db
    .insert(pgSchema.stateVersions)
    .values({
      id: snapshot.id,
      workspaceId: snapshot.workspaceId,
      capsuleId: snapshot.capsuleId,
      environment: snapshot.environment,
      generation: snapshot.generation,
      snapshotJson: snapshot,
      createdAt: snapshot.createdAt,
    })
    .onConflictDoUpdate({
      target: [
        pgSchema.stateVersions.capsuleId,
        pgSchema.stateVersions.environment,
        pgSchema.stateVersions.generation,
      ],
      set: {
        id: snapshot.id,
        workspaceId: snapshot.workspaceId,
        snapshotJson: snapshot,
        createdAt: snapshot.createdAt,
      },
    });
}

async function pgUpsertOutput(
  db: PgRemoteDatabase<typeof pgSchema>,
  snapshot: Output,
): Promise<void> {
  await db
    .insert(pgSchema.outputs)
    .values({
      id: snapshot.id,
      workspaceId: snapshot.workspaceId,
      capsuleId: snapshot.capsuleId,
      stateGeneration: snapshot.stateGeneration,
      snapshotJson: snapshot,
      createdAt: snapshot.createdAt,
    })
    .onConflictDoUpdate({
      target: pgSchema.outputs.id,
      set: {
        id: snapshot.id,
        workspaceId: snapshot.workspaceId,
        capsuleId: snapshot.capsuleId,
        stateGeneration: snapshot.stateGeneration,
        snapshotJson: snapshot,
        createdAt: snapshot.createdAt,
      },
    });
}

async function pgInsertOrAdoptCapsuleInterfaceMaterializationIntent(
  db: PgRemoteDatabase<typeof pgSchema>,
  intent: CapsuleInterfaceMaterializationIntent,
): Promise<void> {
  const blueprintsJson = capsuleInterfaceBlueprintsJson(intent.blueprints);
  await db
    .insert(pgSchema.capsuleInterfaceMaterializationIntents)
    .values({
      id: intent.id,
      applyRunId: intent.applyRunId ?? null,
      restoreRunId: intent.restoreRunId ?? null,
      sourceIntentId: intent.sourceIntentId ?? null,
      workspaceId: intent.workspaceId,
      capsuleId: intent.capsuleId,
      installConfigId: intent.installConfigId,
      stateVersionId: intent.stateVersionId,
      outputId: intent.outputId,
      stateGeneration: intent.stateGeneration,
      blueprintsDigest: intent.blueprintsDigest,
      blueprintsJson,
      totalItems: intent.totalItems,
      nextItemIndex: intent.nextItemIndex,
      status: intent.status,
      attempts: intent.attempts,
      nextRetryAt: intent.nextRetryAt,
      leaseToken: intent.leaseToken ?? null,
      leaseExpiresAt: intent.leaseExpiresAt ?? null,
      errorJson: intent.error ?? null,
      receiptJson: intent.receipt ?? null,
      createdAt: intent.createdAt,
      updatedAt: intent.updatedAt,
      completedAt: intent.completedAt ?? null,
      deadLetteredAt: intent.deadLetteredAt ?? null,
    })
    .onConflictDoNothing();
  const table = pgSchema.capsuleInterfaceMaterializationIntents;
  const collisions = await db
    .select()
    .from(table)
    .where(
      or(
        eq(table.id, intent.id),
        ...(intent.applyRunId
          ? [eq(table.applyRunId, intent.applyRunId)]
          : []),
        ...(intent.restoreRunId
          ? [eq(table.restoreRunId, intent.restoreRunId)]
          : []),
        and(
          eq(table.capsuleId, intent.capsuleId),
          eq(table.stateGeneration, intent.stateGeneration),
        ),
      ),
    );
  if (
    collisions.length !== 1 ||
    collisions[0]?.id !== intent.id ||
    (collisions[0].applyRunId ?? undefined) !== intent.applyRunId ||
    (collisions[0].restoreRunId ?? undefined) !== intent.restoreRunId ||
    (collisions[0].sourceIntentId ?? undefined) !== intent.sourceIntentId ||
    collisions[0].workspaceId !== intent.workspaceId ||
    collisions[0].capsuleId !== intent.capsuleId ||
    collisions[0].installConfigId !== intent.installConfigId ||
    collisions[0].stateVersionId !== intent.stateVersionId ||
    collisions[0].outputId !== intent.outputId ||
    collisions[0].stateGeneration !== intent.stateGeneration ||
    collisions[0].blueprintsDigest !== intent.blueprintsDigest ||
    collisions[0].blueprintsJson !== blueprintsJson ||
    collisions[0].totalItems !== intent.totalItems
  ) {
    throw new Error(
      "capsule Interface materialization intent identity/content conflict",
    );
  }
}

function capsuleInterfaceMaterializationIntentFromPgRow(
  row: typeof pgSchema.capsuleInterfaceMaterializationIntents.$inferSelect,
): CapsuleInterfaceMaterializationIntent {
  return {
    id: row.id,
    ...(row.applyRunId ? { applyRunId: row.applyRunId } : {}),
    ...(row.restoreRunId ? { restoreRunId: row.restoreRunId } : {}),
    ...(row.sourceIntentId ? { sourceIntentId: row.sourceIntentId } : {}),
    workspaceId: row.workspaceId,
    capsuleId: row.capsuleId,
    installConfigId: row.installConfigId,
    stateVersionId: row.stateVersionId,
    outputId: row.outputId,
    stateGeneration: row.stateGeneration,
    blueprintsDigest: row.blueprintsDigest,
    blueprints: parseJson(row.blueprintsJson) as CapsuleInterfaceMaterializationIntent["blueprints"],
    totalItems: row.totalItems,
    nextItemIndex: row.nextItemIndex,
    status: row.status as CapsuleInterfaceMaterializationIntent["status"],
    attempts: row.attempts,
    nextRetryAt: row.nextRetryAt,
    ...(row.leaseToken ? { leaseToken: row.leaseToken } : {}),
    ...(row.leaseExpiresAt ? { leaseExpiresAt: row.leaseExpiresAt } : {}),
    ...(row.errorJson
      ? {
          error: row.errorJson as NonNullable<
            CapsuleInterfaceMaterializationIntent["error"]
          >,
        }
      : {}),
    ...(row.receiptJson
      ? {
          receipt: row.receiptJson as NonNullable<
            CapsuleInterfaceMaterializationIntent["receipt"]
          >,
        }
      : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.completedAt ? { completedAt: row.completedAt } : {}),
    ...(row.deadLetteredAt ? { deadLetteredAt: row.deadLetteredAt } : {}),
  };
}

function selectedDriverColumns(query: string): readonly string[] {
  const lower = query.toLowerCase();
  const select = lower.match(/^select\s+([\s\S]+?)\s+from\s/);
  const returning = lower.match(/\sreturning\s+([\s\S]+)$/);
  const list = select?.[1] ?? returning?.[1];
  if (!list) return [];
  return list.split(",").map((part) => {
    const alias = /\s+as\s+"?([a-z_][a-z0-9_]*)"?\s*$/.exec(part);
    if (alias) return alias[1];
    const identifiers = [...part.matchAll(/"?([a-z_][a-z0-9_]*)"?/g)];
    return identifiers.at(-1)?.[1] ?? part.trim().replaceAll('"', "");
  });
}

function publicHostReservationFromRow(
  row: Record<string, unknown> | undefined,
): PublicHostReservation {
  if (!row) {
    throw new Error("public host reservation row was not returned");
  }
  return {
    hostname: String(row.hostname),
    ownerUserId: String(row.owner_user_id ?? row.workspace_id),
    workspaceId: String(row.workspace_id),
    capsuleId: String(row.installation_id),
    capsuleName: String(row.installation_name),
    allocationKind: row.allocation_kind === "vanity" ? "vanity" : "scoped",
    status:
      row.status === "released" || row.status === "reserved"
        ? row.status
        : "reserved",
    reservedAt: String(row.reserved_at),
    updatedAt: String(row.updated_at),
    ...(row.released_at ? { releasedAt: String(row.released_at) } : {}),
  };
}
