import {
  prepareConnectionExpiration,
  prepareConnectionRegistration,
  prepareConnectionRevocation,
  prepareConnectionTestResult,
  type CommitConnectionTestResultInput,
  type ConnectionActorAuthority,
  type CreateConnectionRegistrationInput,
  type MarkConnectionExpiredIfUnchangedInput,
  type RevokeConnectionIfUnchangedInput,
} from "../../../domains/connections/store.ts";
import type { StoredSecretBlob } from "../../../shared/sealed-material.ts";
import {
  assertWorkspaceBillingBindingRecord,
  assertWorkspaceBillingClaim,
  assertWorkspaceBillingIntent,
  workspaceBillingPreparationMatches,
  type StoredWorkspaceBillingBindingIntent,
  type WorkspaceBillingBindingClaimInput,
  type WorkspaceBillingBindingMutationResult,
} from "../../../domains/workspace-billing-bindings/store.ts";
import {
  sharedWorkspaceCreationAllowed,
  validatePersonalWorkspaceBootstrapOwnerMember,
  validateWorkspaceInitialOwner,
  validateWorkspaceMemberReplacement,
  validateWorkspaceOwnerMemberRepair,
  validateWorkspaceReplacement,
  workspaceAccountReplacementAllowed,
  workspaceMemberMutationAllowed,
  workspaceMemberMutationDropsOwner,
  type DeleteWorkspaceExclusiveInput,
  type DeleteWorkspaceExclusiveResult,
  type WorkspaceAccountReplacementInput,
  type WorkspaceMemberMutationInput,
  type WorkspaceOwnerMemberRepairInput,
  type WorkspaceReplacementInput,
} from "../../../domains/workspaces/store.ts";
import {
  isCanonicalActiveWorkspaceOwner,
  workspaceAccountAuthorityAllowed,
} from "../../../domains/workspaces/membership_authority.ts";
import { SqlWorkspaceFinancialSource, type FinancialSourceSqlPort, type WorkspaceFinancialSourceStore } from "../../../domains/workspaces/financial-source.ts";
import { isInstallPlanSourceReservation } from "../../../domains/install-plans/source-reservation.ts";
/**
 * D1-backed control-plane ledger (core-spec.md §27) — Workspace-direct Capsule
 * model.
 *
 * This is the Cloudflare D1 backend of {@link OpenTofuControlStore}. It
 * materializes the §27 logical schema as real per-entity tables (`workspaces`,
 * `sources`, `source_snapshots`, `connections`, `secret_blobs`,
 * `install_configs`, `capsules`, `provider_binding_sets`, `runs`,
 * `state_versions`, `outputs`, `artifacts`) created lazily with
 * `CREATE TABLE IF NOT EXISTS` on first use
 * (the schema-init promise is memoized per store instance).
 *
 * Several contract types carry more fields than the §27 columns (the internal
 * PlanRun / ApplyRun records especially, plus ProviderConnection / Source which extend
 * the public row with internal-only data). For those rows the store populates
 * the §27-named indexed columns it filters/sorts on AND a `record_json` /
 * `run_json` TEXT column holding the full contract shape, so a put/get round-trip
 * is exact while list/read paths stay column-indexed. The store never stores
 * secret plaintext: the sealed `secret_blobs` ciphertext is the only credential
 * material, kept off every list path.
 *
 * worker/ is outside the tsc include scope; this file is exercised by
 * `core/domains/deploy-control/store_{sources,connections}_test.ts`
 * through the shared {@link OpenTofuControlStore} contract and bundled by the
 * worker build.
 */
import {
  and,
  asc,
  desc,
  eq,
  exists,
  getTableColumns,
  gt,
  inArray,
  isNull,
  lt,
  ne,
  not,
  notExists,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { drizzle, type DrizzleD1Database } from "drizzle-orm/d1";
import { alias, integer, sqliteTable, text, type SQLiteColumn, type SQLiteTable } from "drizzle-orm/sqlite-core";
import { D1_APP_CREDENTIAL_MINT_LEASE_SCHEMA, D1_APP_OWNERSHIP_TRANSFER_SCHEMA } from "../../../domains/app-authorization/schema.ts";
import { APP_LIST_SCHEMA_ABSENT_TTL_MS, type AppListViewer } from "../../../domains/app-ownership/list-visibility.ts";
import {
  APP_OWNERSHIP_HISTORY_MAX_TRANSFERS,
  appOwnershipHistoryFromRows,
  appOwnershipHistorySchemaMissing,
  appOwnershipHistorySql,
  type AppOwnershipHistory,
  type AppOwnershipHistoryRow,
} from "../../../domains/deploy-control/app_payer_history.ts";

// Admission guard inserts deliberately target the pre-v77 column set. A
// predeployed v75/v76 database must be able to reject an unsafe write without
// the guard itself referencing columns that have not been migrated yet.
const legacyCapsuleGuardTable = sqliteTable("capsules", {
  id: text("id").primaryKey(),
  workspaceId: text("space_id"),
  projectId: text("project_id"),
  name: text("name"),
  slug: text("slug"),
  sourceId: text("source_id"),
  installConfigId: text("install_config_id"),
  environment: text("environment"),
  currentStateVersionId: text("current_state_version_id"),
  currentStateGeneration: integer("current_state_generation"),
  currentOutputId: text("current_output_snapshot_id"),
  status: text("status"),
  recordJson: text("record_json"),
  createdAt: text("created_at"),
  updatedAt: text("updated_at"),
  executionAuthorityEpoch: integer("execution_authority_epoch"),
});

// Connection admission guards also use INSERT SELECT. Keep their target at
// the v75/v76 shape; the new nullable owner column must not change the
// selected field count or make old D1 schema reads fail.
const legacyConnectionGuardTable = sqliteTable("connections", {
  id: text("id").primaryKey(),
  workspaceId: text("space_id"),
  provider: text("provider"),
  status: text("status"),
  connectionJson: text("connection_json"),
  createdAt: text("created_at"),
  updatedAt: text("updated_at"),
});

function capsuleWithoutPhysicalOwnership(capsule: Capsule): Capsule {
  const {
    ownerAccountId: _ownerAccountId,
    ownershipEpoch: _ownershipEpoch,
    managementState: _managementState,
    managementEpoch: _managementEpoch,
    storageRoot: _storageRoot,
    ...record
  } = capsule;
  void _ownerAccountId;
  void _ownershipEpoch;
  void _managementState;
  void _managementEpoch;
  void _storageRoot;
  return record as Capsule;
}

const legacyCredentialMintEventsTable = sqliteTable("credential_mint_events", {
  id: text("id").primaryKey(), runId: text("run_id"), workspaceId: text("space_id"),
  capsuleId: text("installation_id"), sourceId: text("source_id"), connectionId: text("connection_id"),
  phase: text("phase"), recordJson: text("record_json"), createdAt: text("created_at"),
});

const capsuleMembersWriteTable = sqliteTable("capsule_members", {
  capsuleId: text("capsule_id"), accountId: text("account_id"),
  status: text("status"), addedBy: text("added_by"),
  createdAt: text("created_at"), updatedAt: text("updated_at"),
});

const d1LegacyUsageSelect = {
  id: schema.usageEvents.id,
  workspaceId: schema.usageEvents.workspaceId,
  capsuleId: schema.usageEvents.capsuleId,
  runId: schema.usageEvents.runId,
  meterId: schema.usageEvents.meterId,
  resourceFamily: schema.usageEvents.resourceFamily,
  resourceId: schema.usageEvents.resourceId,
  operation: schema.usageEvents.operation,
  resourceMetadataJson: schema.usageEvents.resourceMetadataJson,
  kind: schema.usageEvents.kind,
  quantity: schema.usageEvents.quantity,
  usdMicros: schema.usageEvents.usdMicros,
  ratingStatus: schema.usageEvents.ratingStatus,
  source: schema.usageEvents.source,
  idempotencyKey: schema.usageEvents.idempotencyKey,
  createdAt: schema.usageEvents.createdAt,
};
import type {
  ApplyRun,
  ProviderConnection,
  InstallConfig,
  Capsule,
  PlanRun,
  RunnerProfile,
  StateVersion,
} from "@takosumi/internal/deploy-control-api";
import type {
  Source,
  SourceSnapshot,
  SourceSyncRun,
} from "takosumi-contract/sources";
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
import type { Output as Output } from "takosumi-contract/outputs";
import type { ArtifactRecord, Run, RunGroup } from "takosumi-contract/runs";
import {
  assertRecoveryCommitCandidate,
  exactRecoveryReplay,
  recoveryObservationMatches,
  type CommitRecoveredStateInput,
  type CommitRecoveredStateResult,
} from "../../../domains/deploy-control/operator_state_recovery.ts";
import type { ActivityEvent } from "takosumi-contract/activity";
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
import { usageEventUsdMicros } from "takosumi-contract/billing";
import type {
  CredentialMintEvent,
  SecurityFinding,
} from "takosumi-contract/security";
import type {
  CommitSourceSyncSuccessInput,
  CommitSourceSyncSuccessResult,
  SourceSyncAutoUpdateTarget,
  SourceSyncPlanAdmission,
  SourceSyncPlanPreparation,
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
  BeginWorkspaceDrainingResult,
  CommitCapsuleAbandonmentInput,
  CommitCapsuleAbandonmentResult,
  FreezeWorkspaceManagementExpectation,
  FreezeWorkspaceManagementResult,
  ProjectCreationInput,
  ProjectCreationResult,
  SourceConfigurationWriteInput,
  SourceConfigurationWriteResult,
  SourceHookSecretRotationInput,
  SourceHookSecretRotationResult,
  CapsuleExecutionAuthority,
  CapsuleExecutionAuthorityInput,
  CapsuleInitialAuthorityInput,
  CapsuleInitialAuthorityResult,
  CapsulePlanCreationFence,
  CapsuleApplyRunAdmissionFence,
  CapsuleInstallConfigRebindInput,
  CapsuleInstallConfigRebindResult,
  ClaimCapsuleInterfaceMaterializationIntentInput,
  MarkCapsuleStaleCommand,
  MarkCapsuleStaleResult,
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
  RunManagementAuthorityInput,
  RenewCapsuleInterfaceMaterializationIntentLeaseInput,
  RenewCapsuleInterfaceMaterializationIntentLeaseResult,
  RetryCapsuleInterfaceMaterializationIntentInput,
  RetryCapsuleInterfaceMaterializationIntentResult,
  RuntimeSecretRetirementDispatchClaimInput,
  SettleCapsuleInterfaceMaterializationIntentInput,
  SettleCapsuleInterfaceMaterializationIntentResult,
  StoredRunRecord,
  StoredSource,
  StoredSourceSyncRun,
  CapsuleListPageParams,
  TransitionRunInput,
  TransitionRunResult,
  AppendRunningRunAuditEventInput,
  WorkspaceManagement,
  WorkspaceManagementAuthority,
  DeleteSourceWithActivityInput,
  DeleteSourceWithActivityResult,
  RetireSourceInput,
  RetireSourceResult,
} from "../../../domains/deploy-control/store.ts";
import {
  SCHEDULED_SWEEP_CAPSULE_STATUS_LIST,
  assertExactRunTransitionInput,
  assertDrainRunSettlementInput,
  assertSourceSyncSuccessCommit,
  assertSourceConfigurationWriteInput,
  assertSourceHookSecretRotationInput,
  assertCapsuleAbandonmentInput,
  CapsulePlanCreationFenceConflictError,
  CapsuleApplyRunAdmissionConflictError,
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
  assertCapsuleApplyRunAdmissionFenceInput,
  capsuleApplyRunAdmissionFenceMatchesRun,
  capsuleAbandonmentTerminalMatches,
  capsuleRuntimeSafetyFromRun,
  capsuleUsageTotalsFromGroups,
  PLAN_RUN_LOOKUP_BATCH_SIZE,
  CapsuleStateVersionGuardConflict,
  CapsuleStateGenerationGuardConflict,
  isApplyRunRecord,
  isPlanRunRecord,
  isRestoreRunRecord,
  isSourceSyncRunRecord,
  readSourceSyncSnapshotProducer,
  isRecoverableOpenTofuRunRecord,
  runManagementAuthority,
  runManagementAuthorityForIdentity,
  runRequiresStoredManagementAuthority,
  runStoredIdentityMatches,
  normalizeStoredCapsuleCompatibilityLevel,
  normalizeStoredCapsuleCompatibilityReport,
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
  sourceSyncRunSuccessIdentityMatches,
  installConfigManagementAuthority,
  installConfigRequiresManagementAuthority,
  publicStoredInstallConfig,
  preserveStoredInstallConfigManagementAuthority,
  storeInstallConfig,
  sourceSyncRunImmutableIdentityMatches,
  sourceSyncRunStoredIdentityMatches,
  publicStoredRun,
  readSourceSyncAutoUpdateTargets,
  sourceSyncPlanPreparationDigest,
  storePreparedPlan,
  storedSourceSyncPlanPreparation,
  withoutPendingAutoApply,
  preserveStoredRunManagementAuthority,
  restoreRunCreationIdentityMatches,
  storeRunManagementAuthority,
  storeSourceSyncRun,
  assertWorkspaceManagementAdmission,
  assertCompatibilityCheckRunAdmissionInput,
  compatibilityCheckRunAdmissionMatches,
  compatibilityCheckReportForStorage,
  assertCommitCompatibilityCheckRunInput,
  compatibilityCheckRunCommitDisposition,
  assertCommitBackupRunInput,
  backupRunCommitDisposition,
  storedCapsuleCompatibilityProviderGraph,
  SourceSnapshotConflictError,
  SourceOwnershipConflictError,
  mergeReusableSourceSnapshotObservations,
  assertWorkspaceManagementAuthorityInput,
  assertWorkspaceFreezeExpectation,
  normalizeWorkspaceManagement,
  WorkspaceManagementAdmissionConflictError,
  validateCommitRestoredStateInterfaceMaterialization,
  validateCommitRunStateInterfaceMaterializationIntent,
} from "../../../domains/deploy-control/store.ts";
import {
  SQLITE_GIT_INSTALL_PLAN_MANAGEMENT_BLOCKER_SQL,
} from "../../../domains/install-plans/management_blockers_sql.ts";
import {
  capsuleInterfaceBlueprintsJson,
  type CapsuleInterfaceMaterializationIntent,
  validateCapsuleInterfaceMaterializationIntent,
} from "../../../domains/deploy-control/interface_materialization_intent.ts";
import {
  artifactRecordFromRow,
  coerceRunRowStatus,
  normalizeCapsuleRecord,
  normalizeOptionalCapsuleRecord,
  normalizeOptionalSourceSnapshotRecord,
  normalizeSourceSnapshotRecord,
  usageEventFromRow,
  workspaceMemberFromRow,
} from "../../../domains/deploy-control/store_row_mappers.ts";
import {
  stableJsonDigest,
  stableStringify,
} from "../../../shared/runtime/digest.ts";
import {
  committedPostApplyRecoveryProofMatches,
  exactRecoveryProofsEqual,
  type CommittedPostApplyRecoveryRows,
} from "../../../domains/deploy-control/committed_post_apply_recovery.ts";
import {
  observeSourceSyncSettlement,
  SOURCE_SYNC_SETTLEMENT_READ_PATHS,
  MAX_SOURCE_RECONCILIATION_CAPSULES,
  SourceSyncSettlementConflictError,
  type SourceSyncSettlementObservation,
  type SourceSyncSettlementReadKind,
} from "../../../domains/deploy-control/source_sync_settlement.ts";
import * as schema from "../drizzle/schema/d1.ts";
import type { D1Database, D1PreparedStatement, D1Result } from "../d1.ts";
import {
  activeControlD1MaintenanceFence,
  assertControlD1MaintenanceInactive,
  assertControlD1MaintenanceResultInactive,
  CONTROL_D1_MAINTENANCE_TABLE,
  repairControlD1MaintenanceGuards,
  wrapControlD1MaintenanceMigrationBatch,
} from "./maintenance.ts";
import { chunkD1InQueryValues } from "./query-limits.ts";
import {
  commitD1SourceOwnershipGroup,
  listD1SourceOwnershipIds,
  readD1SourceOwnershipGroup,
} from "./source-ownership-migration.ts";
import type { SourceOwnershipMigrationMutation } from "../../../domains/sources/ownership-migration.ts";
import { D1_PORTABLE_HOST_IDEMPOTENCY_SCHEMA_STATEMENTS } from "./portable-host-idempotency-schema.ts";
import {
  IDENTITY_INVENTORY_LIMIT,
  normalizeIdentityInventory,
  validateIdentityCommit,
  type CommitIdentityReconciliationInput,
  type ControlIdentityInventory,
  type IdentityReconciliationEvent,
  type StoredIdentityReconciliationOperation,
} from "../../../domains/identity-reconciliation/store.ts";
import { registerIdentityControlStorage } from "../../../domains/identity-reconciliation/storage-identity.ts";

/**
 * Discriminator stored in the single §27 `runs.type` column. PlanRun rows use
 * `plan`/`destroy_plan`/`drift_check`, ApplyRun rows use `apply`/`destroy_apply`,
 * and SourceSyncRun rows use `source_sync`. The typed accessors filter on these so
 * the controller keeps its internal shapes.
 */
const RUN_KIND_PLAN = "plan" as const;
const RUN_KIND_APPLY = "apply" as const;
const RUN_KIND_SOURCE_SYNC = "source_sync" as const;
const RUN_KIND_COMPATIBILITY_CHECK = "compatibility_check" as const;
const RUN_KIND_BACKUP = "backup" as const;
const RUN_KIND_RESTORE = "restore" as const;

// Cloudflare D1's maximum string/row payload is 2,000,000 bytes. The
// reconciliation envelope is a single bound JSON value shared by the guard
// and the two bulk write statements below; refuse an over-capacity settlement
// before any terminal or projection write is issued. The 1,000-Capsule bound
// itself is owned by source_sync_settlement.ts.
const D1_SOURCE_SYNC_SETTLEMENT_ENVELOPE_MAX_BYTES = 2_000_000;

/** Build a shallow AND tree for D1's production expression-depth limit. */
function d1WorkspaceFreezeAll(parts: readonly string[]): string {
  if (parts.length === 0) {
    throw new TypeError("Workspace freeze predicate group must not be empty");
  }
  if (parts.length === 1) return `(${parts[0]})`;
  const middle = Math.floor(parts.length / 2);
  return `(${d1WorkspaceFreezeAll(parts.slice(0, middle))} and ${
    d1WorkspaceFreezeAll(parts.slice(middle))
  })`;
}

/*
 * SQLite JSON functions throw on malformed input. Freeze is fail-closed, so
 * every projection below reads through a known-valid fallback while retaining
 * an explicit json_valid predicate that makes malformed rows blockers.
 */
const D1_WORKSPACE_FREEZE_NORMALIZED_RUN_JSON_SQL = `
  case when json_valid(run.run_json) = 1 then run.run_json else '{}' end
`;

const D1_WORKSPACE_FREEZE_RUN_JSON_SQL = "run.freeze_json";

const D1_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL = `
  case
    when json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.auditEvents') = 'array'
      then json_extract(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.auditEvents')
    else '[]'
  end
`;

const D1_WORKSPACE_FREEZE_VALID_APPLY_AUDIT_SQL = `
  json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.auditEvents') = 'array'
  and not exists (
    select 1
      from json_each(${D1_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}) as audit_event
     where audit_event.type <> 'object'
        or json_type(
          case when json_valid(audit_event.value) = 1
            then audit_event.value else '{}' end,
          '$.type'
        ) is not 'text'
        or trim(json_extract(
          case when json_valid(audit_event.value) = 1
            then audit_event.value else '{}' end,
          '$.type'
        )) = ''
        or case
          when json_type(
            case when json_valid(audit_event.value) = 1
              then audit_event.value else '{}' end,
            '$.data'
          ) is not null then
            json_type(
              case when json_valid(audit_event.value) = 1
                then audit_event.value else '{}' end,
              '$.data'
            ) <> 'object'
            or (
              json_type(
                case when json_valid(audit_event.value) = 1
                  then audit_event.value else '{}' end,
                '$.data.providerDispatched'
              ) is not null
              and json_type(
                case when json_valid(audit_event.value) = 1
                  then audit_event.value else '{}' end,
                '$.data.providerDispatched'
              ) not in ('true', 'false')
            )
            or (
              json_type(
                case when json_valid(audit_event.value) = 1
                  then audit_event.value else '{}' end,
                '$.data.lifecycleActionDispatched'
              ) is not null
              and json_type(
                case when json_valid(audit_event.value) = 1
                  then audit_event.value else '{}' end,
                '$.data.lifecycleActionDispatched'
              ) not in ('true', 'false')
            )
            or (
              json_type(
                case when json_valid(audit_event.value) = 1
                  then audit_event.value else '{}' end,
                '$.data.actionDispatched'
              ) is not null
              and json_type(
                case when json_valid(audit_event.value) = 1
                  then audit_event.value else '{}' end,
                '$.data.actionDispatched'
              ) not in ('true', 'false')
            )
          else 0
        end
  )
`;

const D1_WORKSPACE_FREEZE_APPLY_DISPATCHED_SQL = `
  exists (
    select 1
      from json_each(${D1_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}) as audit_event
     where json_type(
             case when json_valid(audit_event.value) = 1
               then audit_event.value else '{}' end,
             '$.data.providerDispatched'
           ) = 'true'
        or json_type(
             case when json_valid(audit_event.value) = 1
               then audit_event.value else '{}' end,
             '$.data.lifecycleActionDispatched'
           ) = 'true'
        or (
          json_extract(
            case when json_valid(audit_event.value) = 1
              then audit_event.value else '{}' end,
            '$.type'
          ) is not null
          and substr(
            json_extract(
              case when json_valid(audit_event.value) = 1
                then audit_event.value else '{}' end,
              '$.type'
            ),
            1,
            length('lifecycle_action.')
          ) = 'lifecycle_action.'
          and json_type(
            case when json_valid(audit_event.value) = 1
              then audit_event.value else '{}' end,
            '$.data.actionDispatched'
          ) = 'true'
        )
  )
`;

const D1_WORKSPACE_FREEZE_APPLY_FINALIZERS_SETTLED_SQL = `
  (
    select coalesce(max(case
      when json_extract(
        case when json_valid(audit_event.value) = 1
          then audit_event.value else '{}' end,
        '$.type'
      ) = 'billing.capture.pending' then cast(audit_event.key as integer)
    end), -1)
      from json_each(${D1_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}) as audit_event
  ) <= (
    select coalesce(max(case
      when json_extract(
        case when json_valid(audit_event.value) = 1
          then audit_event.value else '{}' end,
        '$.type'
      ) = 'billing.capture.completed' then cast(audit_event.key as integer)
    end), -1)
      from json_each(${D1_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}) as audit_event
  )
  and (
    select coalesce(max(case
      when json_extract(
        case when json_valid(audit_event.value) = 1
          then audit_event.value else '{}' end,
        '$.type'
      ) = 'runtime_secret.retirement.pending'
        then cast(audit_event.key as integer)
    end), -1)
      from json_each(${D1_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}) as audit_event
  ) <= (
    select coalesce(max(case
      when json_extract(
        case when json_valid(audit_event.value) = 1
          then audit_event.value else '{}' end,
        '$.type'
      ) = 'runtime_secret.retirement.completed'
        then cast(audit_event.key as integer)
    end), -1)
      from json_each(${D1_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}) as audit_event
  )
  and (
    select coalesce(max(case
      when json_extract(
        case when json_valid(audit_event.value) = 1
          then audit_event.value else '{}' end,
        '$.type'
      ) = 'runner_usage.pending' then cast(audit_event.key as integer)
    end), -1)
      from json_each(${D1_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}) as audit_event
  ) <= (
    select coalesce(max(case
      when json_extract(
        case when json_valid(audit_event.value) = 1
          then audit_event.value else '{}' end,
        '$.type'
      ) = 'runner_usage.completed' then cast(audit_event.key as integer)
    end), -1)
      from json_each(${D1_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}) as audit_event
  )
`;

const D1_WORKSPACE_FREEZE_PLAN_APPROVAL_SETTLED_SQL = `
  (
    json_type(
      ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.requiresApproval'
    ) is null
    or json_type(
      ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.requiresApproval'
    ) in ('true', 'false')
  )
  and (
    json_type(
      ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.appliedApplyRunId'
    ) is null
    or (
      json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.appliedApplyRunId'
      ) = 'text'
      and trim(json_extract(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.appliedApplyRunId'
      )) <> ''
    )
  )
  and (
    json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.approval') is null
    or (
      json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.approval') = 'object'
      and json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.approval.approvedAt'
      ) = 'integer'
      and json_extract(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.approval.approvedAt'
      ) between 0 and 9007199254740991
    )
  )
  and not (
    run.status = 'succeeded'
    and run.type <> 'drift_check'
    and (
      json_extract(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.operation'
      ) = 'destroy'
      or coalesce(json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.requiresApproval'
      ) = 'true', 0)
    )
    and json_type(
      ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.approval'
    ) is null
    and json_type(
      ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.appliedApplyRunId'
    ) is null
  )
`;

/** Exact state-only recovery evidence required before it can settle a failed create. */
function d1WorkspaceFreezeStateRecoverySettledSql(candidate: string): string {
  const runJson = `(case when json_valid(${candidate}.run_json) = 1
    then ${candidate}.run_json else '{}' end)`;
  const text = (path: string) => `json_type(${runJson}, '${path}') = 'text'
    and trim(json_extract(${runJson}, '${path}')) <> ''`;
  const digest = (path: string) => `length(json_extract(${runJson}, '${path}')) = 71
    and substr(json_extract(${runJson}, '${path}'), 1, 7) = 'sha256:'
    and substr(json_extract(${runJson}, '${path}'), 8) not glob '*[^0-9a-f]*'`;
  return d1WorkspaceFreezeAll([
    `${candidate}.lease_token is null`,
    `${candidate}.type = 'state_recovery'`,
    `${candidate}.status = 'succeeded'`,
    `json_valid(${candidate}.run_json) = 1`,
    `json_type(${runJson}) = 'object'`,
    text("$.id"),
    `json_extract(${runJson}, '$.id') is ${candidate}.id`,
    text("$.workspaceId"),
    `json_extract(${runJson}, '$.workspaceId') is ${candidate}.space_id`,
    `json_extract(${runJson}, '$.status') is ${candidate}.status`,
    `${candidate}.source_id is null`,
    `json_type(${runJson}, '$.sourceId') is null`,
    text("$.capsuleId"),
    `json_extract(${runJson}, '$.capsuleId') is ${candidate}.installation_id`,
    text("$.environment"),
    `json_extract(${runJson}, '$.environment') is ${candidate}.environment`,
    text("$.createdAt"),
    `json_extract(${runJson}, '$.createdAt') is ${candidate}.created_at`,
    `json_type(${runJson}, '$.heartbeatAt') is null
      and ${candidate}.heartbeat_at is null
      or json_type(${runJson}, '$.heartbeatAt') = 'integer'
        and ${candidate}.heartbeat_at between 0 and 9007199254740991
        and json_extract(${runJson}, '$.heartbeatAt') is ${candidate}.heartbeat_at`,
    `json_type(${runJson}, '$.startedAt') is null
      or json_type(${runJson}, '$.startedAt') = 'text'
        and trim(json_extract(${runJson}, '$.startedAt')) <> ''`,
    `json_type(${runJson}, '$.finishedAt') is null
      or json_type(${runJson}, '$.finishedAt') = 'text'
        and trim(json_extract(${runJson}, '$.finishedAt')) <> ''`,
    `json_extract(${runJson}, '$.type') = 'state_recovery'`,
    `json_type(${runJson}, '$.kind') is null`,
    `json_type(${runJson}, '$.operation') is null`,
    text("$.planRunId"),
    text("$.sourceSnapshotId"),
    `json_type(${runJson}, '$.stateRecovery') = 'object'`,
    text("$.stateRecovery.failedApplyRunId"),
    text("$.stateRecovery.recoveredStateVersionId"),
    text("$.stateRecovery.sourceSnapshotId"),
    `json_extract(${runJson}, '$.stateRecovery.sourceSnapshotId')
      is json_extract(${runJson}, '$.sourceSnapshotId')`,
    text("$.stateRecovery.plaintextSha256"),
    digest("$.stateRecovery.plaintextSha256"),
    text("$.stateRecovery.encryptedDigest"),
    digest("$.stateRecovery.encryptedDigest"),
    text("$.stateRecovery.artifactEvidenceDigest"),
    digest("$.stateRecovery.artifactEvidenceDigest"),
    `exists (
      select 1
        from state_versions as recovery_state
        join runs as failed_apply
          on failed_apply.id = json_extract(
            ${runJson}, '$.stateRecovery.failedApplyRunId'
          )
       where recovery_state.id = json_extract(
           ${runJson}, '$.stateRecovery.recoveredStateVersionId'
         )
         and recovery_state.space_id = ${candidate}.space_id
         and recovery_state.installation_id = ${candidate}.installation_id
         and recovery_state.environment = ${candidate}.environment
         and typeof(recovery_state.generation) = 'integer'
         and recovery_state.generation = 1
         and recovery_state.created_by_run_id = ${candidate}.id
         and recovery_state.digest = json_extract(
           ${runJson}, '$.stateRecovery.plaintextSha256'
         )
         and failed_apply.type = 'apply'
         and failed_apply.status = 'failed'
         and failed_apply.space_id = ${candidate}.space_id
         and failed_apply.installation_id = ${candidate}.installation_id
         and json_valid(failed_apply.run_json) = 1
         and json_type(failed_apply.run_json) = 'object'
         and json_extract(failed_apply.run_json, '$.id') is failed_apply.id
         and json_extract(failed_apply.run_json, '$.workspaceId') is failed_apply.space_id
         and json_extract(failed_apply.run_json, '$.status') is failed_apply.status
         and json_extract(failed_apply.run_json, '$.operation') = 'create'
         and json_extract(failed_apply.run_json, '$.planRunId') is
           json_extract(${runJson}, '$.planRunId')
         and json_extract(failed_apply.run_json, '$.capsuleId') is
           json_extract(${runJson}, '$.capsuleId')
         and json_type(failed_apply.run_json, '$.stateVersionId') is null
         and json_type(failed_apply.run_json, '$.outputId') is null
    )`,
  ]);
}

const D1_WORKSPACE_FREEZE_APPLY_SETTLED_SQL = `
  ${D1_WORKSPACE_FREEZE_VALID_APPLY_AUDIT_SQL}
  and ${D1_WORKSPACE_FREEZE_APPLY_FINALIZERS_SETTLED_SQL}
  and case run.status
    when 'succeeded' then 1
    when 'failed' then
      json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.stateVersionId'
      ) is null
      and json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.outputId'
      ) is null
      and json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.executionEvidence'
      ) is null
      and (
        exists (
          select 1
            from freeze_recovery_proofs as recovery
           where recovery.workspace_id = run.space_id
             and recovery.failed_apply_run_id = run.id
             and recovery.capsule_id = run.installation_id
             and json_extract(run.run_json, '$.operation') = 'create'
        )
        or (
          not (${D1_WORKSPACE_FREEZE_APPLY_DISPATCHED_SQL})
          and exists (
            select 1
              from json_each(
                ${D1_WORKSPACE_FREEZE_AUDIT_EVENTS_SQL}
              ) as audit_event
             where (
                 json_extract(
                     case when json_valid(audit_event.value) = 1
                       then audit_event.value else '{}' end,
                     '$.type'
                   ) = 'apply.failed'
                 or run.type = 'destroy_apply'
                   and json_extract(
                     case when json_valid(audit_event.value) = 1
                       then audit_event.value else '{}' end,
                     '$.type'
                   ) = 'destroy.failed'
               )
               and json_type(
                     case when json_valid(audit_event.value) = 1
                       then audit_event.value else '{}' end,
                     '$.data.providerDispatched'
                   ) = 'false'
          )
        )
      )
    else
      json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.stateVersionId'
      ) is null
      and json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.outputId'
      ) is null
      and json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.executionEvidence'
      ) is null
      and json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.startedAt'
      ) is null
      and json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.heartbeatAt'
      ) is null
      and not (${D1_WORKSPACE_FREEZE_APPLY_DISPATCHED_SQL})
  end
`;

const D1_WORKSPACE_FREEZE_RESTORE_SETTLED_SQL = `
  json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.capsuleId') = 'text'
  and trim(json_extract(
    ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.capsuleId'
  )) <> ''
  and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.environment') = 'text'
  and trim(json_extract(
    ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.environment'
  )) <> ''
  and case run.status
    when 'cancelled' then
      json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.startedAt') is null
      and json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.heartbeatAt'
      ) is null
      and json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoredStateVersionId'
      ) is null
      and json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoredServiceData'
      ) is null
    when 'succeeded' then
      json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoredStateVersionId'
      ) = 'text'
      and trim(json_extract(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoredStateVersionId'
      )) <> ''
      and json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoredFromStateVersionId'
      ) = 'text'
      and trim(json_extract(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoredFromStateVersionId'
      )) <> ''
      and (
        json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoreServiceData'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoredServiceData'
        ) is null
        or json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoreServiceData'
        ) = 'false'
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoredServiceData'
        ) is null
        or json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoreServiceData'
        ) = 'true'
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoredServiceData'
        ) = 'object'
        and json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoredServiceData.status'
        ) = 'restored'
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoredServiceData.ref'
        ) = 'text'
        and trim(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoredServiceData.ref'
        )) <> ''
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoredServiceData.digest'
        ) = 'text'
        and trim(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.restoredServiceData.digest'
        )) <> ''
      )
      and exists (
        select 1
          from freeze_restore_lineage as restore_lineage
         where restore_lineage.restore_run_id = run.id
      )
    else 0
  end
`;

const D1_WORKSPACE_FREEZE_RESTORE_STATE_PAIRS_SQL = `
  select
    run.id as restore_run_id,
    run.space_id as workspace_id,
    run.installation_id as capsule_id,
    target_state.id as target_state_version_id,
    target_state.generation as target_state_generation,
    source_state.id as source_state_version_id,
    source_state.generation as source_state_generation,
    source_state.created_by_run_id as source_created_by_run_id
  from freeze_runs as run
  join state_versions as target_state
    on target_state.id = json_extract(
      ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL},
      '$.restoredStateVersionId'
    )
  join state_versions as source_state
    on source_state.id = json_extract(
      ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL},
      '$.restoredFromStateVersionId'
    )
  where ${d1WorkspaceFreezeAll([
    `
      run.type = 'restore'
      and run.status = 'succeeded'
    `,
    `
      trim(target_state.id) <> ''
      and target_state.space_id = run.space_id
      and target_state.installation_id = run.installation_id
      and target_state.environment = run.environment
      and typeof(target_state.generation) = 'integer'
      and target_state.generation between 1 and 9007199254740991
      and target_state.created_by_run_id = run.id
    `,
    `
      trim(source_state.id) <> ''
      and source_state.space_id = run.space_id
      and source_state.installation_id = run.installation_id
      and source_state.environment = run.environment
      and typeof(source_state.generation) = 'integer'
      and source_state.generation between 1 and 9007199254740991
      and typeof(source_state.created_by_run_id) = 'text'
      and trim(source_state.created_by_run_id) <> ''
      and target_state.generation > source_state.generation
    `,
    `
      json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL},
        '$.restoreStateGeneration'
      ) = 'integer'
      and json_extract(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL},
        '$.restoreStateGeneration'
      ) = source_state.generation
    `,
  ])}
`;

const D1_WORKSPACE_FREEZE_RESTORE_LINEAGE_SQL = `
  select restore_state.restore_run_id
  from freeze_restore_state_pairs as restore_state
  left join capsule_interface_materialization_intents as direct_source_intent
    on direct_source_intent.id =
      'cimi_' || restore_state.source_created_by_run_id
  left join capsule_interface_materialization_intents as restore_source_intent
    on restore_source_intent.id =
      'cimi_restore_' || restore_state.source_created_by_run_id
  left join capsule_interface_materialization_intents as source_intent
    on source_intent.id = case
      when direct_source_intent.id is not null
        then 'cimi_' || restore_state.source_created_by_run_id
      else 'cimi_restore_' || restore_state.source_created_by_run_id
    end
  left join capsule_interface_materialization_intents as replacement_intent
    on replacement_intent.id = 'cimi_restore_' || restore_state.restore_run_id
  where (
    direct_source_intent.id is null
    and restore_source_intent.id is null
    or ${d1WorkspaceFreezeAll([
      `
        source_intent.id is not null
        and source_intent.workspace_id = restore_state.workspace_id
        and source_intent.capsule_id = restore_state.capsule_id
        and source_intent.state_version_id =
          restore_state.source_state_version_id
        and source_intent.state_generation =
          restore_state.source_state_generation
      `,
      `
        replacement_intent.id is not null
        and replacement_intent.apply_run_id is null
        and replacement_intent.restore_run_id = restore_state.restore_run_id
        and replacement_intent.source_intent_id = source_intent.id
        and replacement_intent.workspace_id = restore_state.workspace_id
        and replacement_intent.capsule_id = restore_state.capsule_id
      `,
      `
        replacement_intent.state_version_id =
          restore_state.target_state_version_id
        and replacement_intent.state_generation =
          restore_state.target_state_generation
        and replacement_intent.blueprints_digest =
          source_intent.blueprints_digest
      `,
    ])}
  )
`;

const D1_WORKSPACE_FREEZE_RUN_BLOCKER_SQL = `
  case when ${d1WorkspaceFreezeAll([
    `
      run.lease_token is null
      and run.type in (
        'plan', 'destroy_plan', 'drift_check', 'apply', 'destroy_apply',
        'source_sync', 'compatibility_check', 'backup', 'restore', 'state_recovery'
      )
      and run.status in ('succeeded', 'failed', 'cancelled', 'expired')
    `,
    `
      json_valid(run.run_json) = 1
      and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}) = 'object'
      and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.id') = 'text'
      and trim(json_extract(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.id'
      )) <> ''
      and json_extract(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.id'
      ) is run.id
      and json_type(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.workspaceId'
      ) = 'text'
      and trim(json_extract(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.workspaceId'
      )) <> ''
      and json_extract(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.workspaceId'
      ) is run.space_id
      and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.status') = 'text'
      and json_extract(
        ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.status'
      ) is run.status
    `,
    `case
      when run.source_id is null then
        json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceId') is null
      else
        json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceId') = 'text'
        and trim(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceId'
        )) <> ''
        and json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceId'
        ) is run.source_id
    end`,
    `case
      when run.installation_id is null then
        json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.capsuleId') is null
      else
        json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.capsuleId') = 'text'
        and trim(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.capsuleId'
        )) <> ''
        and json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.capsuleId'
        ) is run.installation_id
    end`,
    `case
      when run.type in ('plan', 'destroy_plan', 'drift_check') then
        json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.environment'
        ) is null
        and (
          json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.capsuleContext'
          ) is null
          and run.environment is null
          or json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.capsuleContext'
          ) = 'object'
          and json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL},
            '$.capsuleContext.workspaceId'
          ) = 'text'
          and json_extract(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL},
            '$.capsuleContext.workspaceId'
          ) is run.space_id
          and json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL},
            '$.capsuleContext.capsuleId'
          ) = 'text'
          and trim(json_extract(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL},
            '$.capsuleContext.capsuleId'
          )) <> ''
          and json_extract(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL},
            '$.capsuleContext.capsuleId'
          ) is run.installation_id
          and json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL},
            '$.capsuleContext.environment'
          ) = 'text'
          and trim(json_extract(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL},
            '$.capsuleContext.environment'
          )) <> ''
          and json_extract(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL},
            '$.capsuleContext.environment'
          ) is run.environment
        )
      else case
        when run.environment is null then
          json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.environment'
          ) is null
        else
          json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.environment'
          ) = 'text'
          and trim(json_extract(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.environment'
          )) <> ''
          and json_extract(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.environment'
          ) is run.environment
      end
    end`,
    `case
      when run.heartbeat_at is null then
        json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.heartbeatAt'
        ) is null
      else
        typeof(run.heartbeat_at) = 'integer'
        and run.heartbeat_at between 0 and 9007199254740991
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.heartbeatAt'
        ) = 'integer'
        and json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.heartbeatAt'
        ) is run.heartbeat_at
    end`,
    `case
      when run.type in (
        'plan', 'destroy_plan', 'drift_check', 'apply', 'destroy_apply'
      ) then
        json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.createdAt'
        ) = 'integer'
        and json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.createdAt'
        ) between 0 and 9007199254740991
        and cast(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.createdAt'
        ) as text) is run.created_at
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.updatedAt'
        ) = 'integer'
        and json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.updatedAt'
        ) between 0 and 9007199254740991
        and (
          json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.startedAt'
          ) is null
          or json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.startedAt'
          ) = 'integer'
          and json_extract(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.startedAt'
          ) between 0 and 9007199254740991
        )
        and (
          json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.finishedAt'
          ) is null
          or json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.finishedAt'
          ) = 'integer'
          and json_extract(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.finishedAt'
          ) between 0 and 9007199254740991
        )
      else
        json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.createdAt'
        ) = 'text'
        and trim(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.createdAt'
        )) <> ''
        and json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.createdAt'
        ) is run.created_at
        and (
          json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.startedAt'
          ) is null
          or json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.startedAt'
          ) = 'text'
          and trim(json_extract(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.startedAt'
          )) <> ''
        )
        and (
          json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.finishedAt'
          ) is null
          or json_type(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.finishedAt'
          ) = 'text'
          and trim(json_extract(
            ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.finishedAt'
          )) <> ''
        )
    end`,
    `case run.type
      when 'plan' then
        json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.kind') is null
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.type') is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.planRunId'
        ) is null
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.expected') is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.driftCheck'
        ) is null
        and json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.operation'
        ) in ('create', 'update')
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceDigest'
        ) = 'text'
        and trim(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceDigest'
        )) <> ''
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.variablesDigest'
        ) = 'text'
        and trim(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.variablesDigest'
        )) <> ''
        and ${D1_WORKSPACE_FREEZE_PLAN_APPROVAL_SETTLED_SQL}
      when 'destroy_plan' then
        json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.kind') is null
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.type') is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.planRunId'
        ) is null
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.expected') is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.driftCheck'
        ) is null
        and json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.operation'
        ) = 'destroy'
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceDigest'
        ) = 'text'
        and trim(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceDigest'
        )) <> ''
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.variablesDigest'
        ) = 'text'
        and trim(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.variablesDigest'
        )) <> ''
        and ${D1_WORKSPACE_FREEZE_PLAN_APPROVAL_SETTLED_SQL}
      when 'drift_check' then
        json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.kind') is null
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.type') is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.planRunId'
        ) is null
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.expected') is null
        and json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.operation'
        ) = 'update'
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.driftCheck'
        ) = 'true'
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceDigest'
        ) = 'text'
        and trim(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceDigest'
        )) <> ''
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.variablesDigest'
        ) = 'text'
        and trim(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.variablesDigest'
        )) <> ''
        and ${D1_WORKSPACE_FREEZE_PLAN_APPROVAL_SETTLED_SQL}
      when 'apply' then
        json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.kind') is null
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.type') is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceDigest'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.variablesDigest'
        ) is null
        and json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.operation'
        ) in ('create', 'update')
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.planRunId'
        ) = 'text'
        and trim(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.planRunId'
        )) <> ''
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.expected'
        ) = 'object'
        and ${D1_WORKSPACE_FREEZE_APPLY_SETTLED_SQL}
      when 'destroy_apply' then
        json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.kind') is null
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.type') is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceDigest'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.variablesDigest'
        ) is null
        and json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.operation'
        ) = 'destroy'
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.planRunId'
        ) = 'text'
        and trim(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.planRunId'
        )) <> ''
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.expected'
        ) = 'object'
        and ${D1_WORKSPACE_FREEZE_APPLY_SETTLED_SQL}
      when 'source_sync' then
        run.status in ('succeeded', 'failed')
        and json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.kind'
        ) = 'source_sync'
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.type') is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.operation'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceDigest'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.variablesDigest'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.planRunId'
        ) is null
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.expected') is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceId'
        ) = 'text'
        and trim(json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceId'
        )) <> ''
      when 'compatibility_check' then
        json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.type'
        ) = 'compatibility_check'
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.kind') is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.operation'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceDigest'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.variablesDigest'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.planRunId'
        ) is null
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.expected') is null
      when 'backup' then
        json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.type'
        ) = 'backup'
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.kind') is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.operation'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceDigest'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.variablesDigest'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.planRunId'
        ) is null
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.expected') is null
      when 'restore' then
        json_extract(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.type'
        ) = 'restore'
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.kind') is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.operation'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.sourceDigest'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.variablesDigest'
        ) is null
        and json_type(
          ${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.planRunId'
        ) is null
        and json_type(${D1_WORKSPACE_FREEZE_RUN_JSON_SQL}, '$.expected') is null
        and ${D1_WORKSPACE_FREEZE_RESTORE_SETTLED_SQL}
      when 'state_recovery' then
        exists (
          select 1 from freeze_recovery_proofs as recovery
           where recovery.run_id = run.id
        )
      else 0
    end`,
  ])}
  then 0 else 1 end = 1
`;

const D1_WORKSPACE_FREEZE_RECEIPT_JSON_SQL = `
  case when json_valid(intent.receipt_json) = 1
    then intent.receipt_json else '{}' end
`;

const D1_WORKSPACE_FREEZE_INTERFACE_BLOCKER_SQL = `
  case when ${d1WorkspaceFreezeAll([
    `
      intent.status = 'completed'
      and intent.lease_token is null
      and intent.lease_expires_at is null
      and intent.error_json is null
      and intent.dead_lettered_at is null
    `,
    `
      typeof(intent.id) = 'text'
      and trim(intent.id) <> ''
      and typeof(intent.workspace_id) = 'text'
      and trim(intent.workspace_id) <> ''
      and typeof(intent.capsule_id) = 'text'
      and trim(intent.capsule_id) <> ''
    `,
    `
      typeof(intent.install_config_id) = 'text'
      and trim(intent.install_config_id) <> ''
      and typeof(intent.state_version_id) = 'text'
      and trim(intent.state_version_id) <> ''
      and typeof(intent.output_id) = 'text'
      and trim(intent.output_id) <> ''
      and typeof(intent.completed_at) = 'text'
      and trim(intent.completed_at) <> ''
    `,
    `
      typeof(intent.state_generation) = 'integer'
      and intent.state_generation between 1 and 9007199254740991
      and typeof(intent.total_items) = 'integer'
      and intent.total_items between 1 and 9007199254740991
      and typeof(intent.next_item_index) = 'integer'
      and intent.next_item_index between 0 and 9007199254740991
      and intent.next_item_index between 0 and intent.total_items
      and typeof(intent.attempts) = 'integer'
      and intent.attempts between 0 and 9007199254740991
    `,
    `
      typeof(intent.blueprints_digest) = 'text'
      and length(intent.blueprints_digest) = 71
      and substr(intent.blueprints_digest, 1, 7) = 'sha256:'
      and substr(intent.blueprints_digest, 8) not glob '*[^0-9a-f]*'
    `,
    `(
      intent.apply_run_id is not null
      and typeof(intent.apply_run_id) = 'text'
      and trim(intent.apply_run_id) <> ''
      and intent.restore_run_id is null
      and intent.source_intent_id is null
      and intent.id = 'cimi_' || intent.apply_run_id
      or intent.apply_run_id is null
      and intent.restore_run_id is not null
      and typeof(intent.restore_run_id) = 'text'
      and trim(intent.restore_run_id) <> ''
      and intent.source_intent_id is not null
      and typeof(intent.source_intent_id) = 'text'
      and trim(intent.source_intent_id) <> ''
      and intent.id = 'cimi_restore_' || intent.restore_run_id
    )`,
    `exists (
      select 1
        from runs as origin_run
       where origin_run.id = coalesce(
               intent.apply_run_id,
               intent.restore_run_id
             )
         and origin_run.space_id = intent.workspace_id
         and origin_run.installation_id = intent.capsule_id
         and origin_run.status = 'succeeded'
         and (
           intent.apply_run_id is not null and origin_run.type = 'apply'
           or intent.restore_run_id is not null and origin_run.type = 'restore'
         )
    )`,
    `exists (
      select 1
        from state_versions as intent_state
       where intent_state.id = intent.state_version_id
         and intent_state.space_id = intent.workspace_id
         and intent_state.installation_id = intent.capsule_id
         and typeof(intent_state.generation) = 'integer'
         and intent_state.generation = intent.state_generation
         and intent_state.created_by_run_id = coalesce(
               intent.apply_run_id,
               intent.restore_run_id
             )
    )`,
    `(
      intent.restore_run_id is null
      or exists (
        select 1
          from runs as restore_origin
          join state_versions as source_state
            on source_state.id = json_extract(
              case when json_valid(restore_origin.run_json) = 1
                then restore_origin.run_json else '{}' end,
              '$.restoredFromStateVersionId'
            )
          join capsule_interface_materialization_intents as source_intent
            on source_intent.id = intent.source_intent_id
         where restore_origin.id = intent.restore_run_id
           and restore_origin.type = 'restore'
           and restore_origin.space_id = intent.workspace_id
           and restore_origin.installation_id = intent.capsule_id
           and json_valid(restore_origin.run_json) = 1
           and json_type(
                 case when json_valid(restore_origin.run_json) = 1
                   then restore_origin.run_json else '{}' end,
                 '$.restoredFromStateVersionId'
               ) = 'text'
           and source_state.space_id = intent.workspace_id
           and source_state.installation_id = intent.capsule_id
           and source_state.environment = json_extract(
                 case when json_valid(restore_origin.run_json) = 1
                   then restore_origin.run_json else '{}' end,
                 '$.environment'
               )
           and typeof(source_state.generation) = 'integer'
           and source_state.generation between 1 and 9007199254740991
           and typeof(source_state.created_by_run_id) = 'text'
           and trim(source_state.created_by_run_id) <> ''
           and source_intent.id = case
             when exists (
               select 1
                 from capsule_interface_materialization_intents
                where id = 'cimi_' || source_state.created_by_run_id
             ) then 'cimi_' || source_state.created_by_run_id
             else 'cimi_restore_' || source_state.created_by_run_id
           end
           and source_intent.workspace_id = intent.workspace_id
           and source_intent.capsule_id = intent.capsule_id
           and source_intent.install_config_id = intent.install_config_id
           and source_intent.state_version_id = source_state.id
           and source_intent.state_generation = source_state.generation
           and source_intent.blueprints_digest = intent.blueprints_digest
      )
    )`,
    `
      json_valid(intent.receipt_json) = 1
      and json_type(${D1_WORKSPACE_FREEZE_RECEIPT_JSON_SQL}) = 'object'
      and (
        select count(*)
          from json_each(${D1_WORKSPACE_FREEZE_RECEIPT_JSON_SQL})
      ) = 3
    `,
    `
      json_type(
        ${D1_WORKSPACE_FREEZE_RECEIPT_JSON_SQL}, '$.disposition'
      ) = 'text'
      and json_extract(
        ${D1_WORKSPACE_FREEZE_RECEIPT_JSON_SQL}, '$.disposition'
      ) in (
        'materialized',
        'retired_before_materialization',
        'superseded_before_materialization'
      )
    `,
    `
      json_type(
        ${D1_WORKSPACE_FREEZE_RECEIPT_JSON_SQL}, '$.blueprintsDigest'
      ) = 'text'
      and json_extract(
        ${D1_WORKSPACE_FREEZE_RECEIPT_JSON_SQL}, '$.blueprintsDigest'
      ) is intent.blueprints_digest
      and json_type(
        ${D1_WORKSPACE_FREEZE_RECEIPT_JSON_SQL}, '$.completedAt'
      ) = 'text'
      and json_extract(
        ${D1_WORKSPACE_FREEZE_RECEIPT_JSON_SQL}, '$.completedAt'
      ) is intent.completed_at
    `,
    `(
      json_extract(
        ${D1_WORKSPACE_FREEZE_RECEIPT_JSON_SQL}, '$.disposition'
      ) <> 'materialized'
      or intent.next_item_index = intent.total_items
    )`,
  ])}
  then 0 else 1 end = 1
`;

const D1_PRE_PROVIDER_FAILURE_CODE_SQL =
  PRE_PROVIDER_RUNNER_FAILURE_DIAGNOSTIC_CODES.map((code) => `'${code}'`).join(
    ", ",
  );

function compatibilityReportSourceId(value: string | null | undefined): string {
  if (!value?.trim()) {
    throw new TypeError(
      "CapsuleCompatibilityReport must reference a registered Git Source",
    );
  }
  return value;
}

function d1RunCreatedAtMillisOrder(): SQL {
  return sql`
    CASE
      WHEN ${schema.runs.createdAt} <> '' AND ${schema.runs.createdAt} NOT GLOB '*[^0-9]*'
        THEN CAST(${schema.runs.createdAt} AS INTEGER)
      ELSE (
        CAST(strftime('%s', ${schema.runs.createdAt}) AS INTEGER) * 1000
        + CAST(substr(strftime('%f', ${schema.runs.createdAt}), 4, 3) AS INTEGER)
      )
    END
  `;
}

/**
 * Parse a stored Run timestamp with the same numeric-then-Date.parse order as
 * runTimestampValue. SQLite casts are intentionally guarded by json_valid so
 * malformed values become NULL instead of silently becoming zero.
 */
function d1RecoverableRunTimestampMillis(value: SQL): SQL {
  const textValue = sql`trim(CAST(${value} AS TEXT))`;
  const numericValue = sql`CAST(${textValue} AS REAL)`;
  const isoValue = sql`
    CAST(strftime('%s', ${textValue}) AS INTEGER) * 1000
      + CAST(substr(strftime('%f', ${textValue}), 4, 3) AS INTEGER)
  `;
  const finiteNumericValue = sql`
    CASE
      WHEN abs(${numericValue}) <= 1.7976931348623157e+308
        THEN ${numericValue}
      ELSE NULL
    END
  `;
  return sql`
    CASE
      WHEN ${value} IS NULL THEN NULL
      WHEN json_valid(${textValue}) = 1 THEN
        CASE
          WHEN json_type(${textValue}) IN ('integer', 'real')
            THEN ${finiteNumericValue}
          ELSE NULL
        END
      WHEN substr(${textValue}, 1, 1) IN ('+', '-')
        AND json_valid(substr(${textValue}, 2)) = 1 THEN
        CASE
          WHEN json_type(substr(${textValue}, 2)) IN ('integer', 'real')
            THEN ${finiteNumericValue}
          ELSE NULL
        END
      WHEN strftime('%s', ${textValue}) IS NOT NULL THEN ${isoValue}
      ELSE NULL
    END
  `;
}

/** Mirrors runtimeSafetyCandidateIsInFlight in the shared store model. */
function d1RunRuntimeSafetyInFlightOrder(): SQL {
  return sql`
    CASE
      WHEN ${schema.runs.type} = 'destroy_apply'
        AND ${schema.runs.status} IN ('queued', 'running') THEN 1
      WHEN ${schema.runs.type} = 'restore'
        AND ${schema.runs.status} IN ('queued', 'running') THEN 1
      ELSE 0
    END
  `;
}

/** Mirrors runtimeSafetyCandidateEffectTimestamp in the shared store model. */
function d1RunRuntimeSafetyEffectAtMillisOrder(): SQL {
  return sql`
    CASE
      WHEN ${schema.runs.type} IN ('apply', 'destroy_apply') THEN COALESCE(
        CAST(json_extract(${schema.runs.runJson}, '$.finishedAt') AS REAL),
        CAST(json_extract(${schema.runs.runJson}, '$.updatedAt') AS REAL),
        ${schema.runs.heartbeatAt},
        CAST(json_extract(${schema.runs.runJson}, '$.startedAt') AS REAL),
        ${d1RunCreatedAtMillisOrder()}
      )
      WHEN ${schema.runs.type} = 'restore' THEN COALESCE(
        CAST(
          strftime('%s', json_extract(${schema.runs.runJson}, '$.finishedAt'))
          AS INTEGER
        ) * 1000 + CAST(
          substr(
            strftime('%f', json_extract(${schema.runs.runJson}, '$.finishedAt')),
            4,
            3
          ) AS INTEGER
        ),
        ${schema.runs.heartbeatAt},
        CAST(
          strftime('%s', json_extract(${schema.runs.runJson}, '$.startedAt'))
          AS INTEGER
        ) * 1000 + CAST(
          substr(
            strftime('%f', json_extract(${schema.runs.runJson}, '$.startedAt')),
            4,
            3
          ) AS INTEGER
        ),
        ${d1RunCreatedAtMillisOrder()}
      )
      ELSE ${d1RunCreatedAtMillisOrder()}
    END
  `;
}

/** Mirrors runtimeSafetyCandidateRiskRank in the shared store model. */
function d1RunRuntimeSafetyRiskOrder(): SQL {
  return sql`
    CASE
      WHEN ${schema.runs.type} = 'destroy_apply'
        AND ${schema.runs.status} = 'succeeded' THEN 3
      WHEN ${schema.runs.type} = 'destroy_apply'
        AND ${schema.runs.status} IN ('queued', 'running') THEN 2
      WHEN ${schema.runs.status} IN ('failed', 'expired') THEN 1
      WHEN ${schema.runs.type} = 'restore'
        AND ${schema.runs.status} IN ('queued', 'running') THEN 1
      ELSE 0
    END
  `;
}

function d1RuntimeSafetyCandidateWhere(capsuleId: string): SQL | undefined {
  return and(
    eq(schema.runs.capsuleId, capsuleId),
    or(
      and(
        eq(schema.runs.type, "apply"),
        or(
          eq(schema.runs.status, "succeeded"),
          and(eq(schema.runs.status, "failed"), d1RunMutationDispatched()),
          and(eq(schema.runs.status, "expired"), d1RunStarted()),
        ),
      ),
      and(
        eq(schema.runs.type, "destroy_apply"),
        or(
          inArray(schema.runs.status, ["queued", "running", "succeeded"]),
          and(eq(schema.runs.status, "failed"), d1RunMutationDispatched()),
          and(eq(schema.runs.status, "expired"), d1RunStarted()),
        ),
      ),
      and(
        eq(schema.runs.type, RUN_KIND_RESTORE),
        inArray(schema.runs.status, [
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
function d1CapsuleRuntimeSafetySafeOrAbsent(capsuleId: string): SQL {
  return sql`COALESCE((
    SELECT CASE
      WHEN ${schema.runs.type} IN ('apply', 'restore')
        AND ${schema.runs.status} = 'succeeded' THEN 1
      ELSE 0
    END
    FROM ${schema.runs}
    WHERE ${d1RuntimeSafetyCandidateWhere(capsuleId)}
    ORDER BY
      ${d1RunRuntimeSafetyInFlightOrder()} DESC,
      ${d1RunRuntimeSafetyEffectAtMillisOrder()} DESC,
      ${d1RunRuntimeSafetyRiskOrder()} DESC,
      ${schema.runs.id} DESC
    LIMIT 1
  ), 1) = 1`;
}

async function d1CommittedPostApplyRecoveryRows(
  db: DrizzleD1Database<typeof schema>,
  failedApplyRun: ApplyRun,
  proof: InstallConfigCommittedPostApplyRecoveryProof,
): Promise<D1CommittedPostApplyRecoveryRows | undefined> {
  // The runtime-safety query reads the complete stored Run JSON. Keep that
  // private snapshot for the same-statement Capsule fence, while exposing only
  // the public projection to the recovery-proof digest/validator.
  const failedApplyRunStored = structuredClone(
    failedApplyRun as StoredRunRecord,
  );
  const [stateVersionRow, outputRow] = await Promise.all([
    db
      .select()
      .from(schema.stateVersions)
      .where(eq(schema.stateVersions.id, proof.stateVersionId))
      .limit(1)
      .get(),
    db
      .select({ json: schema.outputs.recordJson })
      .from(schema.outputs)
      .where(eq(schema.outputs.id, proof.outputId))
      .limit(1)
      .get(),
  ]);
  const stateVersion = stateVersionRow
    ? stateVersionFromDrizzleRow(stateVersionRow)
    : undefined;
  const output = outputRow
    ? (jsonRecordFromD1Value(outputRow.json) as unknown as Output)
    : undefined;
  return stateVersion && output
    ? {
        failedApplyRun: publicStoredRun(failedApplyRunStored) as ApplyRun,
        failedApplyRunStored,
        stateVersion,
        output,
      }
    : undefined;
}

/** Raw D1 Run JSON retained only for the same-statement recovery fence. */
type D1CommittedPostApplyRecoveryRows = CommittedPostApplyRecoveryRows & {
  readonly failedApplyRunStored: StoredRunRecord;
};

/**
 * Same-statement D1 recovery fence. StateVersion has no JSON mirror, so every
 * physical field in its canonical domain row is compared explicitly.
 */
function d1CapsuleCommittedPostApplyRecoveryFence(
  db: DrizzleD1Database<typeof schema>,
  capsuleId: string,
  rows: D1CommittedPostApplyRecoveryRows,
): SQL {
  const failedRunFence = db
    .select({ id: schema.runs.id })
    .from(schema.runs)
    .where(
      and(
        eq(schema.runs.id, rows.failedApplyRun.id),
        // Compare the complete raw stored JSON, including private authority
        // metadata. Recovery proof derivation uses only failedApplyRun above.
        eq(schema.runs.runJson, rows.failedApplyRunStored),
      ),
    );
  const stateVersionFence = db
    .select({ id: schema.stateVersions.id })
    .from(schema.stateVersions)
    .where(
      and(
        eq(schema.stateVersions.id, rows.stateVersion.id),
        eq(schema.stateVersions.workspaceId, rows.stateVersion.workspaceId),
        eq(schema.stateVersions.capsuleId, rows.stateVersion.capsuleId),
        eq(schema.stateVersions.environment, rows.stateVersion.environment),
        eq(schema.stateVersions.generation, rows.stateVersion.generation),
        eq(schema.stateVersions.stateRef, rows.stateVersion.stateRef),
        eq(schema.stateVersions.digest, rows.stateVersion.digest),
        eq(
          schema.stateVersions.createdByRunId,
          rows.stateVersion.createdByRunId,
        ),
        eq(schema.stateVersions.createdAt, rows.stateVersion.createdAt),
      ),
    );
  const outputFence = db
    .select({ id: schema.outputs.id })
    .from(schema.outputs)
    .where(
      and(
        eq(schema.outputs.id, rows.output.id),
        eq(schema.outputs.recordJson, rows.output),
      ),
    );
  return and(
    sql`(
      SELECT ${schema.runs.id}
      FROM ${schema.runs}
      WHERE ${d1RuntimeSafetyCandidateWhere(capsuleId)}
      ORDER BY
        ${d1RunRuntimeSafetyInFlightOrder()} DESC,
        ${d1RunRuntimeSafetyEffectAtMillisOrder()} DESC,
        ${d1RunRuntimeSafetyRiskOrder()} DESC,
        ${schema.runs.id} DESC
      LIMIT 1
    ) = ${rows.failedApplyRun.id}`,
    exists(failedRunFence),
    exists(stateVersionFence),
    exists(outputFence),
  )!;
}

/**
 * One ordered snapshot query for the exact Workspace/Capsule batch seam.
 *
 * The JSON request CTE keeps D1 at one bound parameter regardless of batch
 * size, preserves duplicate pairs by their array index, and avoids the
 * per-item statement interleaving that would make runtime safety non-atomic.
 * Keep the candidate predicate and ordering in lockstep with the single-item
 * Drizzle query and the shared runtime-safety model above.
 */
const D1_CAPSULE_EXECUTION_AUTHORITY_BATCH_SQL = `
with ordered_capsule_authority_requests as (
  select
    cast(request.key as integer) as request_index,
    json_extract(request.value, '$.workspaceId') as workspace_id,
    json_extract(request.value, '$.capsuleId') as capsule_id
  from json_each(?) as request
),
requested_capsule_ids as (
  select distinct capsule_id
  from ordered_capsule_authority_requests
),
latest_capsule_runtime_safety as (
  select
    request.capsule_id,
    (
      select candidate.run_json
      from runs as candidate
      where candidate.installation_id = request.capsule_id
        and (
          (
            candidate.type = 'apply'
            and (
              candidate.status = 'succeeded'
              or (
                candidate.status = 'failed'
                and exists (
                  select 1
                  from json_each(candidate.run_json, '$.auditEvents') as audit_event
                  where json_extract(
                       audit_event.value,
                       '$.data.lifecycleActionDispatched'
                     ) = 1
                     or (
                       substr(
                         json_extract(audit_event.value, '$.type'),
                         1,
                         length('lifecycle_action.')
                       ) = 'lifecycle_action.'
                       and json_extract(
                         audit_event.value,
                         '$.data.actionDispatched'
                       ) = 1
                     )
                     or (
                       json_extract(
                         audit_event.value,
                         '$.data.providerDispatched'
                       ) = 1
                       and not exists (
                         select 1
                         from json_each(
                           candidate.run_json,
                           '$.diagnostics'
                         ) as diagnostic
                         where json_extract(
                           diagnostic.value,
                           '$.severity'
                         ) = 'error'
                           and json_extract(
                             diagnostic.value,
                             '$.code'
                           ) in (${D1_PRE_PROVIDER_FAILURE_CODE_SQL})
                       )
                     )
                )
              )
              or (
                candidate.status = 'expired'
                and json_extract(candidate.run_json, '$.startedAt') is not null
              )
            )
          )
          or (
            candidate.type = 'destroy_apply'
            and (
              candidate.status in ('queued', 'running', 'succeeded')
              or (
                candidate.status = 'failed'
                and exists (
                  select 1
                  from json_each(candidate.run_json, '$.auditEvents') as audit_event
                  where json_extract(
                       audit_event.value,
                       '$.data.lifecycleActionDispatched'
                     ) = 1
                     or (
                       substr(
                         json_extract(audit_event.value, '$.type'),
                         1,
                         length('lifecycle_action.')
                       ) = 'lifecycle_action.'
                       and json_extract(
                         audit_event.value,
                         '$.data.actionDispatched'
                       ) = 1
                     )
                     or (
                       json_extract(
                         audit_event.value,
                         '$.data.providerDispatched'
                       ) = 1
                       and not exists (
                         select 1
                         from json_each(
                           candidate.run_json,
                           '$.diagnostics'
                         ) as diagnostic
                         where json_extract(
                           diagnostic.value,
                           '$.severity'
                         ) = 'error'
                           and json_extract(
                             diagnostic.value,
                             '$.code'
                           ) in (${D1_PRE_PROVIDER_FAILURE_CODE_SQL})
                       )
                     )
                )
              )
              or (
                candidate.status = 'expired'
                and json_extract(candidate.run_json, '$.startedAt') is not null
              )
            )
          )
          or (
            candidate.type = 'restore'
            and candidate.status in (
              'queued', 'running', 'succeeded', 'failed', 'expired'
            )
          )
        )
      order by
        case
          when candidate.type = 'destroy_apply'
            and candidate.status in ('queued', 'running') then 1
          when candidate.type = 'restore'
            and candidate.status in ('queued', 'running') then 1
          else 0
        end desc,
        case
          when candidate.type in ('apply', 'destroy_apply') then coalesce(
            cast(json_extract(candidate.run_json, '$.finishedAt') as real),
            cast(json_extract(candidate.run_json, '$.updatedAt') as real),
            candidate.heartbeat_at,
            cast(json_extract(candidate.run_json, '$.startedAt') as real),
            case
              when candidate.created_at <> ''
                and candidate.created_at not glob '*[^0-9]*'
                then cast(candidate.created_at as integer)
              else (
                cast(strftime('%s', candidate.created_at) as integer) * 1000
                + cast(substr(strftime('%f', candidate.created_at), 4, 3) as integer)
              )
            end
          )
          when candidate.type = 'restore' then coalesce(
            cast(
              strftime(
                '%s',
                json_extract(candidate.run_json, '$.finishedAt')
              ) as integer
            ) * 1000 + cast(
              substr(
                strftime(
                  '%f',
                  json_extract(candidate.run_json, '$.finishedAt')
                ),
                4,
                3
              ) as integer
            ),
            candidate.heartbeat_at,
            cast(
              strftime(
                '%s',
                json_extract(candidate.run_json, '$.startedAt')
              ) as integer
            ) * 1000 + cast(
              substr(
                strftime(
                  '%f',
                  json_extract(candidate.run_json, '$.startedAt')
                ),
                4,
                3
              ) as integer
            ),
            case
              when candidate.created_at <> ''
                and candidate.created_at not glob '*[^0-9]*'
                then cast(candidate.created_at as integer)
              else (
                cast(strftime('%s', candidate.created_at) as integer) * 1000
                + cast(substr(strftime('%f', candidate.created_at), 4, 3) as integer)
              )
            end
          )
          else case
            when candidate.created_at <> ''
              and candidate.created_at not glob '*[^0-9]*'
              then cast(candidate.created_at as integer)
            else (
              cast(strftime('%s', candidate.created_at) as integer) * 1000
              + cast(substr(strftime('%f', candidate.created_at), 4, 3) as integer)
            )
          end
        end desc,
        case
          when candidate.type = 'destroy_apply'
            and candidate.status = 'succeeded' then 3
          when candidate.type = 'destroy_apply'
            and candidate.status in ('queued', 'running') then 2
          when candidate.status in ('failed', 'expired') then 1
          when candidate.type = 'restore'
            and candidate.status in ('queued', 'running') then 1
          else 0
        end desc,
        candidate.id desc
      limit 1
    ) as safety_json
  from requested_capsule_ids as request
)
select
  request.request_index,
  capsule.execution_authority_epoch as epoch,
  safety.safety_json
from ordered_capsule_authority_requests as request
left join capsules as capsule
  on capsule.space_id = request.workspace_id
 and capsule.id = request.capsule_id
 and capsule.status <> 'destroyed'
left join latest_capsule_runtime_safety as safety
  on safety.capsule_id = request.capsule_id
order by request.request_index
`;

/** Mirrors applyRunMutationDispatched in the shared store model. */
function d1RunMutationDispatched(): SQL {
  const preProviderFailureCodes = sql.join(
    PRE_PROVIDER_RUNNER_FAILURE_DIAGNOSTIC_CODES.map((code) => sql`${code}`),
    sql`, `,
  );
  return sql`
    EXISTS (
      SELECT 1
      FROM json_each(${schema.runs.runJson}, '$.auditEvents') AS audit_event
      WHERE json_extract(
        audit_event.value,
        '$.data.lifecycleActionDispatched'
      ) = 1
        OR (
          substr(
            json_extract(audit_event.value, '$.type'),
            1,
            length('lifecycle_action.')
          ) = 'lifecycle_action.'
          AND json_extract(audit_event.value, '$.data.actionDispatched') = 1
        )
    )
    OR (
      EXISTS (
        SELECT 1
        FROM json_each(${schema.runs.runJson}, '$.auditEvents') AS audit_event
        WHERE json_extract(
          audit_event.value,
          '$.data.providerDispatched'
        ) = 1
      )
      AND NOT EXISTS (
        SELECT 1
        FROM json_each(${schema.runs.runJson}, '$.diagnostics') AS diagnostic
        WHERE json_extract(diagnostic.value, '$.severity') = 'error'
          AND json_extract(diagnostic.value, '$.code') IN (
            ${preProviderFailureCodes}
          )
      )
    )
  `;
}

/** Mirrors applyRunBillingCapturePending in the shared store model. */
function d1RunBillingCapturePending(): SQL {
  return sql`
    (
      SELECT COALESCE(
        MAX(
          CASE
            WHEN json_extract(audit_event.value, '$.type') =
              'billing.capture.pending'
              THEN CAST(audit_event.key AS INTEGER) + 1
            ELSE 0
          END
        ),
        0
      )
      FROM json_each(${schema.runs.runJson}, '$.auditEvents') AS audit_event
    ) > (
      SELECT COALESCE(
        MAX(
          CASE
            WHEN json_extract(audit_event.value, '$.type') =
              'billing.capture.completed'
              THEN CAST(audit_event.key AS INTEGER) + 1
            ELSE 0
          END
        ),
        0
      )
      FROM json_each(${schema.runs.runJson}, '$.auditEvents') AS audit_event
    )
  `;
}

/** Mirrors applyRunRuntimeSecretRetirementPending in the shared store model. */
function d1RunRuntimeSecretRetirementPending(): SQL {
  return sql`
    (
      SELECT COALESCE(
        MAX(
          CASE
            WHEN json_extract(audit_event.value, '$.type') =
              'runtime_secret.retirement.pending'
              THEN CAST(audit_event.key AS INTEGER) + 1
            ELSE 0
          END
        ),
        0
      )
      FROM json_each(${schema.runs.runJson}, '$.auditEvents') AS audit_event
    ) > (
      SELECT COALESCE(
        MAX(
          CASE
            WHEN json_extract(audit_event.value, '$.type') =
              'runtime_secret.retirement.completed'
              THEN CAST(audit_event.key AS INTEGER) + 1
            ELSE 0
          END
        ),
        0
      )
      FROM json_each(${schema.runs.runJson}, '$.auditEvents') AS audit_event
    )
  `;
}

/** Mirrors applyRunRunnerUsagePending in the shared store model. */
function d1RunRunnerUsagePending(): SQL {
  return sql`
    json_extract(${schema.runs.runJson}, '$.status') = 'failed'
    AND json_extract(${schema.runs.runJson}, '$.operation') = 'destroy'
    AND (
      SELECT COALESCE(MAX(CAST(audit_event.key AS INTEGER) + 1), 0)
      FROM json_each(${schema.runs.runJson}, '$.auditEvents') AS audit_event
      WHERE json_extract(audit_event.value, '$.type') = 'runner_usage.pending'
    ) > (
      SELECT COALESCE(MAX(CAST(audit_event.key AS INTEGER) + 1), 0)
      FROM json_each(${schema.runs.runJson}, '$.auditEvents') AS audit_event
      WHERE json_extract(audit_event.value, '$.type') = 'runner_usage.completed'
    )
  `;
}

function d1CapsuleInstallConfigRebindBlocked(
  capsuleId: string,
  executionAuthorityEpoch: number,
): SQL {
  return and(
    eq(schema.runs.capsuleId, capsuleId),
    or(
      and(
        inArray(schema.runs.type, [RUN_KIND_APPLY, "destroy_apply"]),
        inArray(schema.runs.status, ["queued", "running"]),
      ),
      and(
        inArray(schema.runs.type, [RUN_KIND_PLAN, "destroy_plan"]),
        inArray(schema.runs.status, ["queued", "running"]),
        sql`COALESCE(json_extract(${schema.runs.runJson}, '$.appliedApplyRunId'), '') = ''`,
        sql`COALESCE(
          CAST(json_extract(${schema.runs.runJson}, '$.capsuleExecutionAuthorityEpoch') AS INTEGER),
          ${executionAuthorityEpoch}
        ) = ${executionAuthorityEpoch}`,
      ),
    ),
  )!;
}

/** An expired apply/destroy is uncertain only after it started. */
function d1RunStarted(): SQL {
  return sql`json_extract(${schema.runs.runJson}, '$.startedAt') IS NOT NULL`;
}

/**
 * Builds the keyset WHERE predicate `(createdAt, id) > (cursor)` over the
 * `(createdAtCol, idCol)` sort columns (mirrors the SQL store's `pgKeysetWhere`
 * for the D1 / SQLite backend). No cursor (first page) returns the filter
 * unchanged.
 */
// --- Workspace list visibility (app-ownership/list-visibility.ts) ----------

function d1JsonText(
  column: SQL,
  path: "$.capsuleId" | "$.sourceId" | "$.subject.kind" | "$.subject.id" | "$.planRunId" | "$.ownerCapsuleId",
): SQL {
  return sql`(case when json_valid(${column}) then json_extract(${column}, ${sql.raw(`'${path}'`)}) end)`;
}

/** An owned app the viewer is neither owner nor active member of, or outside its `appIds`. */
function d1AppHidden(alias: "hidden_app" | "live_app", viewer: AppListViewer): SQL {
  const app = sql.raw(alias);
  const outsideAppIds = viewer.appIds === undefined
    ? sql`0`
    : sql`${app}.id not in (select value from json_each(${JSON.stringify(viewer.appIds)}))`;
  return sql`(${app}.owner_account_id is not null and (${outsideAppIds}
    or (${app}.owner_account_id <> ${viewer.accountId} and not exists (
      select 1 from ${capsuleMembersWriteTable} app_member
      where app_member.capsule_id = ${app}.id and app_member.account_id = ${viewer.accountId}
        and app_member.status = 'active'))))`;
}

function d1CapsuleHidden(capsuleId: SQL, viewer: AppListViewer): SQL {
  return sql`exists (select 1 from ${schema.capsules} hidden_app
    where hidden_app.id = ${capsuleId} and ${d1AppHidden("hidden_app", viewer)})`;
}

/** A hidden live app in the Workspace (built from `sourceId` when given). */
function d1LiveAppsHidden(workspaceId: SQL, sourceId: SQL | undefined, viewer: AppListViewer): SQL {
  return sql`exists (select 1 from ${schema.capsules} live_app
    where live_app.space_id = ${workspaceId} and live_app.status <> 'destroyed'
      ${sourceId ? sql`and live_app.source_id = ${sourceId}` : sql``}
      and ${d1AppHidden("live_app", viewer)})`;
}

interface D1SourceRef { readonly id: SQL; readonly workspaceId: SQL; readonly json: SQL }

/** A Source is its owner app's; an ownerless Source is every live app's built from it. */
function d1SourceHidden(source: D1SourceRef, viewer: AppListViewer): SQL {
  const owner = sql`nullif(${d1JsonText(source.json, "$.ownerCapsuleId")}, '')`;
  return sql`(case when ${owner} is not null then ${d1CapsuleHidden(owner, viewer)}
    else ${d1LiveAppsHidden(source.workspaceId, source.id, viewer)} end)`;
}

interface D1RunRef { readonly capsuleId: SQL; readonly sourceId: SQL; readonly json: SQL }

/**
 * A Run is its Capsule's (an older apply row's plan's), else its Source's
 * apps'. The record's own fields back up the indexed columns.
 */
function d1RunHidden(run: D1RunRef, viewer: AppListViewer): SQL {
  const subjectKind = d1JsonText(run.json, "$.subject.kind");
  const subjectId = sql`nullif(${d1JsonText(run.json, "$.subject.id")}, '')`;
  const capsuleId = sql`coalesce(nullif(${run.capsuleId}, ''), nullif(${d1JsonText(run.json, "$.capsuleId")}, ''),
    case when ${subjectKind} = 'capsule' then ${subjectId} end,
    (select nullif(plan_run.installation_id, '') from ${schema.runs} plan_run
      where plan_run.id = ${d1JsonText(run.json, "$.planRunId")}))`;
  const sourceId = sql`coalesce(nullif(${run.sourceId}, ''), nullif(${d1JsonText(run.json, "$.sourceId")}, ''),
    case when ${subjectKind} = 'source' then ${subjectId} end)`;
  return sql`(case when ${capsuleId} is not null then ${d1CapsuleHidden(capsuleId, viewer)}
    when ${sourceId} is not null then exists (select 1 from ${schema.sources} run_source
      where run_source.id = ${sourceId} and ${d1SourceHidden({
        id: sql`run_source.id`, workspaceId: sql`run_source.space_id`, json: sql`run_source.record_json`,
      }, viewer)})
    else 0 end)`;
}

/** A backup is its Capsule's; a Workspace-wide backup is every live app's. */
function d1BackupHidden(viewer: AppListViewer): SQL {
  const backup = schema.backups;
  return sql`(case when nullif(${backup.capsuleId}, '') is not null
    then ${d1CapsuleHidden(sql`${backup.capsuleId}`, viewer)}
    else ${d1LiveAppsHidden(sql`${backup.workspaceId}`, undefined, viewer)} end)`;
}

/**
 * A usage event is its Capsule's, else its Run's apps'. An event whose Run is
 * gone cannot be attributed: hidden while the Workspace has an owned app.
 */
function d1UsageHidden(viewer: AppListViewer): SQL {
  const usage = schema.usageEvents;
  return sql`(case when nullif(${usage.capsuleId}, '') is not null
      then ${d1CapsuleHidden(sql`${usage.capsuleId}`, viewer)}
    when nullif(${usage.runId}, '') is null then 0
    when exists (select 1 from ${schema.runs} usage_run where usage_run.id = ${usage.runId})
      then exists (select 1 from ${schema.runs} usage_run where usage_run.id = ${usage.runId} and ${d1RunHidden({
        capsuleId: sql`usage_run.installation_id`, sourceId: sql`usage_run.source_id`, json: sql`usage_run.run_json`,
      }, viewer)})
    else exists (select 1 from ${schema.capsules} owned_app
      where owned_app.space_id = ${usage.workspaceId} and owned_app.owner_account_id is not null) end)`;
}

function d1KeysetWhere(
  filter: SQL | undefined,
  createdAtCol: SQLiteColumn | SQL,
  idCol: SQLiteColumn | SQL,
  cursor: { readonly createdAt: string | number; readonly id: string } | undefined,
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

/** Scheduled sweep IDs use SQLite BINARY ordering to match PostgreSQL C collation. */
function d1SweepIdOrder(id: SQLiteColumn): SQL {
  return sql`${id} collate binary`;
}

function d1SweepKeysetWhere(
  filter: SQL | undefined,
  createdAtCol: SQLiteColumn | SQL,
  idCol: SQLiteColumn,
  cursor: { readonly createdAt: string | number; readonly id: string } | undefined,
  upper?: { readonly createdAt: string | number; readonly id: string },
): SQL | undefined {
  const createdAt = sql`${createdAtCol}`;
  const id = d1SweepIdOrder(idCol);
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
 * Descending counterpart of {@link d1KeysetWhere} for a newest-first list
 * (`ORDER BY createdAt DESC, id DESC`, e.g. control backups): a row qualifies
 * when its keyset is strictly BEFORE the cursor position.
 */
function d1KeysetWhereDesc(
  filter: SQL | undefined,
  createdAtCol: SQLiteColumn,
  idCol: SQLiteColumn,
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
function d1WorkspaceUpdatedDescKeysetWhere(
  filter: SQL | undefined,
  cursor: { readonly createdAt: string; readonly id: string } | undefined,
): SQL | undefined {
  if (cursor === undefined) return filter;
  const keyset = or(
    lt(schema.workspaces.updatedAt, cursor.createdAt),
    and(
      eq(schema.workspaces.updatedAt, cursor.createdAt),
      gt(schema.workspaces.id, cursor.id),
    ),
  );
  return filter === undefined ? keyset : and(filter, keyset);
}

export type D1OpenTofuControlSchemaMode = "bootstrap" | "predeployed";

export interface CloudflareD1OpenTofuControlStoreOptions {
  readonly schemaMode?: D1OpenTofuControlSchemaMode;
}

type D1PredeployedWorkspacePageRow = {
  readonly row_kind: number | string;
  readonly maintenance_json: string | null;
  readonly columns_json: string | null;
  readonly migrations_json: string | null;
  readonly structures_json: string | null;
  readonly total: number | string | null;
  readonly workspace_record: unknown;
  readonly sort_key: string | null;
  readonly workspace_id: string | null;
};

type D1PredeployedWorkspaceRow = Pick<
  D1PredeployedWorkspacePageRow,
  "maintenance_json" | "columns_json" | "migrations_json" | "structures_json" | "workspace_record"
> & { readonly member_record: unknown };

// `createTakosumiWorkerService` constructs a fresh store for every request, but
// Cloudflare reuses the bound D1 object for the lifetime of an isolate. Keep the
// expensive immutable migration-catalog proof on that binding rather than on a
// request-local store instance. The maintenance singleton is still co-read and
// validated by every Workspace page statement, so an acquired maintenance fence
// continues to fail closed immediately.
const verifiedPredeployedD1Bindings = new WeakSet<object>();
const predeployedD1SchemaReadiness = new WeakMap<object, Promise<void>>();
const bootstrapD1SchemaReadiness = new WeakMap<object, Promise<void>>();
const workspaceBillingD1SchemaReadiness = new WeakMap<object, Promise<void>>();
const identityReconciliationD1SchemaReadiness = new WeakMap<object, Promise<void>>();
const backupOwnerD1SchemaReadiness = new WeakMap<object, Promise<void>>();

function ensurePredeployedD1SchemaReady(db: D1Database): Promise<void> {
  if (verifiedPredeployedD1Bindings.has(db)) return Promise.resolve();
  let readiness = predeployedD1SchemaReadiness.get(db);
  if (readiness) return readiness;
  const attempt = verifyD1PredeployedSchemaEvidence(db, 71)
    .then(() => {
      verifiedPredeployedD1Bindings.add(db);
    })
    .catch((error: unknown) => {
      if (predeployedD1SchemaReadiness.get(db) === attempt) {
        predeployedD1SchemaReadiness.delete(db);
      }
      throw error;
    });
  readiness = attempt;
  predeployedD1SchemaReadiness.set(db, readiness);
  return readiness;
}

/** New retained bindings are never queried/written on the v71 runtime bridge. */
function ensureWorkspaceBillingD1SchemaReady(db: D1Database): Promise<void> {
  const existing = workspaceBillingD1SchemaReadiness.get(db);
  if (existing) return existing;
  const attempt = verifyD1PredeployedSchemaEvidence(db, 72).catch((error: unknown) => {
    if (workspaceBillingD1SchemaReadiness.get(db) === attempt) workspaceBillingD1SchemaReadiness.delete(db);
    throw error;
  });
  workspaceBillingD1SchemaReadiness.set(db, attempt);
  return attempt;
}

function ensureIdentityReconciliationD1SchemaReady(db: D1Database): Promise<void> {
  const existing = identityReconciliationD1SchemaReadiness.get(db);
  if (existing) return existing;
  const attempt = verifyD1PredeployedSchemaEvidence(db, 73).catch((error: unknown) => {
    if (identityReconciliationD1SchemaReadiness.get(db) === attempt) identityReconciliationD1SchemaReadiness.delete(db);
    throw error;
  });
  identityReconciliationD1SchemaReadiness.set(db, attempt);
  return attempt;
}

/** Read-only indexed Backup capability, separate from ordinary runtime readiness.
 * Recheck exact index shape on every guard even after immutable catalog proof,
 * so a warm binding cannot silently adopt a dropped/replaced index. */
export async function verifyD1BackupOwnerIndexesPredeployed(db: D1Database): Promise<void> {
  let attempt = backupOwnerD1SchemaReadiness.get(db);
  try {
    // Maintenance is mutable and never covered by a cached catalog decision.
    await assertControlD1MaintenanceInactive(db);
    if (!attempt) {
      attempt = verifyD1PredeployedSchemaEvidence(db, 74);
      backupOwnerD1SchemaReadiness.set(db, attempt);
    }
    await attempt;
    // The catalog can advance across a completed maintenance window while a
    // binding stays warm. Co-read its entire bounded prefix with index shape;
    // one extra row suffices to reject any unknown tail without an unbounded read.
    const row = await db.prepare(`select ${D1_BACKUP_OWNER_INDEX_PROJECTION} as indexes_json,
      (select json_group_array(json_object('name', name, 'type', type, 'notnull', "notnull", 'pk', pk))
        from pragma_table_info('schema_migrations')) as columns_json,
      (select json_group_array(json_object('version', version, 'name', name, 'checksum', checksum, 'applied_at', applied_at))
        from (select version, name, checksum, applied_at from schema_migrations order by version limit ${D1_OPEN_TOFU_SCHEMA_MIGRATIONS.length + 1})) as migrations_json`)
      .first<{ readonly indexes_json: string | null; readonly columns_json: string | null; readonly migrations_json: string | null }>();
    await validateD1OpenTofuLedgerSchemaPredeployed(
      parseD1JsonArray<D1TableInfoRow>(row?.columns_json, "schema columns"),
      parseD1JsonArray<D1SchemaMigrationRow>(row?.migrations_json, "migration ledger"), 74,
    );
    validateD1BackupOwnerIndexes(parseD1JsonArray<D1RuntimeIndex>(row?.indexes_json, "Backup owner indexes"));
    await assertControlD1MaintenanceInactive(db);
  } catch {
    if (backupOwnerD1SchemaReadiness.get(db) === attempt) backupOwnerD1SchemaReadiness.delete(db);
    throw new Error("D1 OpenTofu indexed Backup schema verification failed");
  }
}

function ensureBootstrapD1SchemaReady(db: D1Database): Promise<void> {
  let readiness = bootstrapD1SchemaReadiness.get(db);
  if (readiness) return readiness;
  const attempt = ensureD1OpenTofuLedgerSchema(db).catch((error: unknown) => {
    if (bootstrapD1SchemaReadiness.get(db) === attempt) {
      bootstrapD1SchemaReadiness.delete(db);
    }
    throw error;
  });
  readiness = attempt;
  bootstrapD1SchemaReadiness.set(db, readiness);
  return readiness;
}

/**
 * Establish immutable schema readiness at the cached service-composition
 * boundary, before any request-scoped operation deadline starts. Maintenance
 * admission intentionally remains request-local in the store.
 */
export function initializeD1OpenTofuLedgerSchemaBinding(
  db: D1Database,
  schemaMode: D1OpenTofuControlSchemaMode,
): Promise<void> {
  return schemaMode === "predeployed"
    ? ensurePredeployedD1SchemaReady(db)
    : ensureBootstrapD1SchemaReady(db);
}

/**
 * Admission evidence owned by one request-scoped store.
 *
 * The scope is deliberately not exported or accepted by the public
 * constructor. A host obtains one only through
 * `createCloudflareD1OpenTofuControlStoreForRequest`, which creates a fresh
 * scope for that request and binds it to the exact D1 object. Keeping the
 * admission promise here (rather than on the D1 binding or in a module cache)
 * lets several store operations in one request share the first durable fence
 * read without allowing evidence to cross request boundaries.
 */
class D1RequestMaintenanceScope {
  #admission?: Promise<void>;

  constructor(private readonly binding: D1Database) {}

  ensure(binding: D1Database): Promise<void> {
    if (binding !== this.binding) {
      return Promise.reject(
        new Error("D1 request maintenance scope binding mismatch"),
      );
    }
    if (this.#admission !== undefined) return this.#admission;

    const attempt = assertControlD1MaintenanceInactive(binding).catch(
      (error: unknown) => {
        // Do not poison a request scope after a transient read failure. The
        // caller may retry the same operation, but every retry still has to
        // obtain fresh durable evidence before touching application tables.
        if (this.#admission === attempt) this.#admission = undefined;
        throw error;
      },
    );
    this.#admission = attempt;
    return attempt;
  }

  reset(): void {
    this.#admission = undefined;
  }
}

export class CloudflareD1OpenTofuControlStore implements OpenTofuControlStore {
  #presentV77Columns = new Set<string>();

  async #v77Column(table: "capsules" | "connections" | "usage_events" | "credential_mint_events", column: string): Promise<boolean> {
    const key = `${table}.${column}`;
    if (this.#presentV77Columns.has(key)) return true;
    const rows = await this.db.prepare(`pragma table_info(${table})`).all<{ name: string }>();
    const present = (rows.results ?? []).some((row) => row.name === column);
    if (present) this.#presentV77Columns.add(key);
    return present;
  }

  /** List-read-only negative cache for the v77 probe; writes keep the uncached probe. */
  #appListSchemaAbsentUntil = 0;

  /** The viewer to filter a Workspace list by; none before v77 (Workspace decision only). */
  async #appListViewer(viewer: AppListViewer | undefined): Promise<AppListViewer | undefined> {
    if (!viewer || Date.now() < this.#appListSchemaAbsentUntil) return undefined;
    if (await this.#v77Column("capsules", "owner_account_id")) return viewer;
    this.#appListSchemaAbsentUntil = Date.now() + APP_LIST_SCHEMA_ABSENT_TTL_MS;
    return undefined;
  }

  async #withConnectionOwners(rows: readonly ProviderConnection[]): Promise<readonly ProviderConnection[]> {
    if (!rows.length || !await this.#v77Column("connections", "owner_account_id")) return rows;
    const owners = new Map<string, string>();
    for (const ids of chunkD1InQueryValues([...new Set(rows.map((row) => row.id))])) {
      const ownerRows = await this.#orm.select({ id: schema.connections.id, ownerAccountId: schema.connections.ownerAccountId })
        .from(schema.connections).where(inArray(schema.connections.id, [...ids])).all();
      for (const row of ownerRows) if (row.ownerAccountId) owners.set(row.id, row.ownerAccountId);
    }
    return rows.map((connection) => {
      const { ownerAccountId: _ignored, ...record } = connection;
      void _ignored;
      const ownerAccountId = owners.get(connection.id);
      return ownerAccountId ? { ...record, ownerAccountId } : connection;
    });

  }

  async #connectionSnapshotMatches(current: ProviderConnection | undefined, expected: ProviderConnection): Promise<boolean> {
    if (!current) return false;
    // D1 persists JSON, where an omitted field and an explicit undefined field
    // have the same representation. Normalize before comparing key order.
    const expectedJson = stableStringify(JSON.parse(JSON.stringify(expected)));
    if (stableStringify(current) === expectedJson) return true;
    // A pre-v77 caller can still hold the just-registered JSON snapshot while
    // the physical owner column has already been initialized. Only the exact
    // immutable Workspace owner may account for that one additive difference.
    if (!current.ownerAccountId || expected.ownerAccountId || !current.workspaceId ||
      current.workspaceId !== expected.workspaceId) return false;
    const workspace = await this.getWorkspace(current.workspaceId);
    if (workspace?.ownerUserId !== current.ownerAccountId) return false;
    const { ownerAccountId: _owner, ...legacy } = current;
    void _owner;
    return stableStringify(legacy) === expectedJson;
  }

  async #initializeConnectionPhysicalOwner(connection: ProviderConnection): Promise<void> {
    if (connection.scope === "operator" ||
      !await this.#v77Column("connections", "owner_account_id")) return;
    const owner = connection.scope === "personal" ? connection.ownerAccountId
      : connection.ownerAccountId ?? (connection.workspaceId
        ? (await this.getWorkspace(connection.workspaceId))?.ownerUserId : undefined);

    if (!owner) return;
    await this.db.prepare(`update connections set owner_account_id=? where id=? and owner_account_id is null`)
      .bind(owner, connection.id).run();
  }

  #financialSourceStore():SqlWorkspaceFinancialSource {
    const db=this.db;
    const port:FinancialSourceSqlPort={dialect:"d1",
      query:async(statement,parameters=[])=>{
        await this.#ensureSchema();
        // The new capability always qualifies its actual global constraints
        // and hooks, including a warmed bootstrap handle. Historical ordinary
        // runtime and Backup floors do not call this source-only verifier.
        await verifyD1PredeployedSchemaEvidence(db, 75);
        await assertWorkspaceFinancialD1Triggers(db);
        const result=await db.prepare(statement).bind(...parameters).all<Record<string,unknown>>();
        return result.results??[];
      },
      enroll:async(_workspaceId,action)=>action(port),
    };
    return new SqlWorkspaceFinancialSource(port);
  }
  prepareWorkspaceFinancialEnrollment(...args:Parameters<WorkspaceFinancialSourceStore["prepareWorkspaceFinancialEnrollment"]>){return this.#financialSourceStore().prepareWorkspaceFinancialEnrollment(...args);}
  enrollWorkspaceFinancialSource(...args:Parameters<WorkspaceFinancialSourceStore["enrollWorkspaceFinancialSource"]>){return this.#financialSourceStore().enrollWorkspaceFinancialSource(...args);}
  getWorkspaceFinancialSourceHead(...args:Parameters<WorkspaceFinancialSourceStore["getWorkspaceFinancialSourceHead"]>){return this.#financialSourceStore().getWorkspaceFinancialSourceHead(...args);}
  readWorkspaceFinancialEnrollmentOriginal(...args:Parameters<WorkspaceFinancialSourceStore["readWorkspaceFinancialEnrollmentOriginal"]>){
    const db=this.db;
    // This historical GET must never enter #ensureSchema: its default bootstrap
    // mode can write DDL on a cold binding. Keep the request's maintenance
    // admission, then require the complete exact read-only v75 qualification.
    const port:FinancialSourceSqlPort={dialect:"d1",
      query:async(statement,parameters=[])=>{
        await (this.#requestMaintenanceScope?.ensure(db) ?? assertControlD1MaintenanceInactive(db));
        await verifyD1PredeployedSchemaEvidence(db, 75);
        await assertWorkspaceFinancialD1Triggers(db);
        if(!statement.trimStart().startsWith("select "))throw new Error("Financial original read requires SELECT");
        const result=await db.prepare(statement).bind(...parameters).all<Record<string,unknown>>();
        if(result.success!==true||!Array.isArray(result.results))throw new Error("Financial original read result unavailable");
        return result.results;
      },
      enroll:async()=>{throw new Error("Financial original read cannot enroll");},
    };
    return new SqlWorkspaceFinancialSource(port).readWorkspaceFinancialEnrollmentOriginal(...args);
  }
  captureWorkspaceFinancialSourceSnapshot(...args:Parameters<WorkspaceFinancialSourceStore["captureWorkspaceFinancialSourceSnapshot"]>){return this.#financialSourceStore().captureWorkspaceFinancialSourceSnapshot(...args);}
  listWorkspaceFinancialRawEvents(...args:Parameters<WorkspaceFinancialSourceStore["listWorkspaceFinancialRawEvents"]>){return this.#financialSourceStore().listWorkspaceFinancialRawEvents(...args);}
  getWorkspaceFinancialMaterialization(...args:Parameters<WorkspaceFinancialSourceStore["getWorkspaceFinancialMaterialization"]>){return this.#financialSourceStore().getWorkspaceFinancialMaterialization(...args);}
  materializeWorkspaceFinancialEvent(...args:Parameters<WorkspaceFinancialSourceStore["materializeWorkspaceFinancialEvent"]>){return this.#financialSourceStore().materializeWorkspaceFinancialEvent(...args);}
  recordWorkspaceFinancialReceipt(...args:Parameters<WorkspaceFinancialSourceStore["recordWorkspaceFinancialReceipt"]>){return this.#financialSourceStore().recordWorkspaceFinancialReceipt(...args);}
  listWorkspaceFinancialPendingEvents(...args:Parameters<WorkspaceFinancialSourceStore["listWorkspaceFinancialPendingEvents"]>){return this.#financialSourceStore().listWorkspaceFinancialPendingEvents(...args);}
  readonly persistence = "durable" as const;
  readonly #orm: DrizzleD1Database<typeof schema>;
  readonly #schemaMode: D1OpenTofuControlSchemaMode;
  #initialized?: Promise<void>;
  #usagePayerColumnPresent = false;
  #predeployedSchemaVerified: boolean;
  #requestMaintenanceScope?: D1RequestMaintenanceScope;

  /**
   * `bootstrap` creates and migrates the schema on first access;
   * `predeployed` only verifies it. Operator tools that must stay read-only
   * refuse a bootstrap store.
   */
  get schemaMode(): D1OpenTofuControlSchemaMode {
    return this.#schemaMode;
  }

  constructor(
    private readonly db: D1Database,
    options: CloudflareD1OpenTofuControlStoreOptions = {},
  ) {
    this.#orm = drizzle(db, { schema });
    this.#schemaMode = options.schemaMode ?? "bootstrap";
    this.#predeployedSchemaVerified =
      this.#schemaMode === "predeployed" &&
      verifiedPredeployedD1Bindings.has(db);
    registerIdentityControlStorage(this, db);
  }

  async #reserveScheduledSweepPage<T>(input: {
    // The `workspaces` lane row is no longer read (TASK-0118 9.1); stage 9.6
    // deletes it.
    readonly lane: "active_capsules" | "recoverable_runs";
    readonly limit: number;
    readonly buildAfter: (
      cursor?: { readonly createdAt: string; readonly id: string },
      upper?: { readonly createdAt: string; readonly id: string },
    ) => { readonly sql: string; readonly params: readonly unknown[] };
    readonly start: { readonly sql: string; readonly params: readonly unknown[] };
    readonly upper: { readonly sql: string; readonly params: readonly unknown[] };
    readonly mapRow: (row: Record<string, unknown>) => T;
  }): Promise<readonly T[]> {
    if (input.limit <= 0) return [];
    // D1 has no interactive transaction and allows at most 100 bound
    // parameters per statement. Page reads run in one batch, then a
    // generation-fenced UPDATE reserves the page by binding only the scalar
    // keyset values computed from those reads (11 parameters, independent of
    // eligibility predicate size). Competing ticks can observe the same old
    // generation, but only one can advance it; losers retry and re-read.
    // Eligibility predicates grow independently (e.g. billing/runner-usage
    // branches), so the reservation must never re-embed the page queries.
    for (let attempt = 0; attempt < 8; attempt += 1) {
      const snapshot = await this.db
        .prepare(
          `select generation, cursor_created_at, cursor_id, upper_created_at, upper_id
           from scheduled_sweep_cursors where lane = ?`,
        )
        .bind(input.lane)
        .first<{
          generation: number;
          cursor_created_at: string | null;
          cursor_id: string | null;
          upper_created_at: string | null;
          upper_id: string | null;
        }>();
      if (!snapshot) throw new Error("scheduled sweep cursor row is missing");
      const after = input.buildAfter(
        snapshot.cursor_created_at && snapshot.cursor_id &&
          snapshot.upper_created_at && snapshot.upper_id
          ? {
              createdAt: snapshot.cursor_created_at,
              id: snapshot.cursor_id,
            }
          : undefined,
        snapshot.upper_created_at && snapshot.upper_id
          ? { createdAt: snapshot.upper_created_at, id: snapshot.upper_id }
          : undefined,
      );
      const reads = await this.db.batch([
        this.db.prepare(after.sql).bind(...after.params),
        this.db.prepare(input.start.sql).bind(...input.start.params),
        this.db.prepare(input.upper.sql).bind(...input.upper.params),
      ]);
      const afterRows = (reads[0] as D1Result<Record<string, unknown>>)
        .results ?? [];
      const startRows = (reads[1] as D1Result<Record<string, unknown>>)
        .results ?? [];
      const upperRows = (reads[2] as D1Result<Record<string, unknown>>)
        .results ?? [];
      // Mid-lap pages continue after the cursor; an empty after-page wraps to
      // the lap-start page, mirroring the previous single-statement CTE.
      const pageRows = afterRows.length > 0 ? afterRows : startRows;
      const keyOf = (
        row: Record<string, unknown> | undefined,
      ): { readonly createdAt: string; readonly id: string } | undefined => {
        if (row === undefined) return undefined;
        const createdAt = row.sweep_created_at;
        const id = row.sweep_id;
        if (
          (typeof createdAt !== "string" && typeof createdAt !== "number") ||
          typeof id !== "string"
        ) {
          throw new Error("scheduled sweep page row has no keyset");
        }
        return { createdAt: String(createdAt), id };
      };
      const nextCursor = keyOf(pageRows[pageRows.length - 1]);
      // A non-empty after-page keeps the frozen lap ceiling; a wrap captures
      // the newest eligible row as the next ceiling (null when nothing is
      // eligible), so continuous arrivals cannot postpone the lap end.
      const nextUpper = afterRows.length > 0
        ? {
          createdAt: snapshot.upper_created_at,
          id: snapshot.upper_id,
        }
        : keyOf(upperRows[0]);
      const advanced = await this.db
        .prepare(
          `update scheduled_sweep_cursors
           set generation = generation + 1,
               cursor_created_at = cast(? as text),
               cursor_id = ?,
               upper_created_at = cast(? as text),
               upper_id = ?
           where lane = ?
             and generation = ?
             and cursor_created_at is ?
             and cursor_id is ?
             and upper_created_at is ?
             and upper_id is ?`,
        )
        .bind(
          nextCursor?.createdAt ?? null,
          nextCursor?.id ?? null,
          nextUpper?.createdAt ?? null,
          nextUpper?.id ?? null,
          input.lane,
          snapshot.generation,
          snapshot.cursor_created_at,
          snapshot.cursor_id,
          snapshot.upper_created_at,
          snapshot.upper_id,
        )
        .run();
      if (changes(advanced as D1Result) === 0) continue;
      return pageRows.map(input.mapRow);
    }
    throw new Error("scheduled sweep cursor changed too often");
  }

  /**
   * Create the request-local variant without exposing its opaque scope.
   * Callers cannot manufacture admission evidence or attach a scope to another
   * D1 binding because the scope is created and retained entirely here.
   */
  static forRequest(
    db: D1Database,
    options: CloudflareD1OpenTofuControlStoreOptions = {},
  ): CloudflareD1OpenTofuControlStore {
    const store = new CloudflareD1OpenTofuControlStore(db, options);
    store.#requestMaintenanceScope = new D1RequestMaintenanceScope(db);
    return store;
  }

  // -- RunnerProfile ----------------------------------------------------------

  async putRunnerProfile(profile: RunnerProfile): Promise<RunnerProfile> {
    await this.#drizzleUpsert(schema.runnerProfiles, {
      id: profile.id,
      recordJson: profile,
      createdAt: profile.createdAt,
    });
    return profile;
  }

  async getRunnerProfile(id: string): Promise<RunnerProfile | undefined> {
    return await this.#drizzleFirstJson<RunnerProfile>(
      schema.runnerProfiles,
      schema.runnerProfiles.recordJson,
      eq(schema.runnerProfiles.id, id),
    );
  }

  async listRunnerProfiles(): Promise<readonly RunnerProfile[]> {
    return await this.#drizzleManyJson<RunnerProfile>(
      schema.runnerProfiles,
      schema.runnerProfiles.recordJson,
      { orderBy: [asc(schema.runnerProfiles.id)] },
    );
  }

  // -- Runs (PlanRun / ApplyRun / SourceSyncRun share the §27 `runs` table) ----

  async putPlanRun(run: PlanRun): Promise<PlanRun> {
    const publicRun = publicStoredRun(run);
    await this.#putRun({
      id: publicRun.id,
      runGroupId: null,
      workspaceId: publicRun.workspaceId,
      capsuleId: publicRun.capsuleId ?? null,
      environment: publicRun.capsuleContext?.environment ?? null,
      type: planRunType(publicRun),
      status: publicRun.status,
      runJson: JSON.stringify(publicRun),
    });
    return publicRun;
  }

  async preparePlanRun(
    input: PreparePlanRunInput,
  ): Promise<PreparePlanRunResult> {
    input = structuredClone(input);
    assertD1AtomicCommitBatch(this.db, "preparePlanRun");
    assertPlanRunPreparation(input);
    if (input.expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        input.expectedWorkspaceManagementAuthority,
        input.run.workspaceId,
      );
    }
    await this.#ensureSchema();
    const appOwnershipPhysical = await this.#v77Column("capsules", "owner_account_id");
    const run = input.run;
    // Probe the complete immutable preparation before admission. An exact
    // replay is observation-only and remains idempotent while a Workspace is
    // draining; only a genuinely new row must pass the active-epoch guard.
    const rawExistingRun = await this.#getRawRun<StoredRunRecord>(run.id);
    if (rawExistingRun !== undefined) {
      const existingRun = coerceRunRowStatus(
        isPlanRunRecord(rawExistingRun) ? rawExistingRun : undefined,
      );
      const existingInputs = await this.getPlanRunInputs(run.id);
      if (
        planRunPreparationExactlyMatches(
          existingRun,
          existingInputs,
          input,
        ) && (!input.sourceSyncPlan ||
          sourceSyncPlanPreparationDigest(rawExistingRun, input.sourceSyncPlan.sourceSyncRunId) === run.executionInputsDigest)
      ) {
        return { status: "existing", run: publicStoredRun(existingRun) };
      }
      throw new PlanRunPreparationConflictError(run.id);
    }
    if (input.expectedWorkspaceManagementAuthority === undefined) {
      throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
    }
    const persistedRun = storePreparedPlan(
      input,
      input.expectedWorkspaceManagementAuthority,
    );
    const statements = [
      d1WorkspaceManagementAdmissionGuardStmt(
        this.#orm,
        run.workspaceId,
        run.id,
        input.expectedWorkspaceManagementAuthority,
        true,
      ),
      ...(input.expectedCapsulePlanAuthority !== undefined && run.capsuleId
        ? [
            d1CapsulePlanCreationFenceGuardStmt(
              this.#orm,
              run.capsuleId,
              run.id,
              input.expectedCapsulePlanAuthority,
              input.sourceSyncPlan,
              appOwnershipPhysical,
            ),
          ]
        : []),
      this.#orm.insert(schema.runs).values({
        id: run.id,
        runGroupId: null,
        workspaceId: run.workspaceId,
        sourceId: null,
        capsuleId: run.capsuleId ?? null,
        environment: run.capsuleContext?.environment ?? null,
        type: planRunType(run),
        status: run.status,
        leaseToken: null,
        heartbeatAt: run.heartbeatAt ?? null,
        runJson: persistedRun,
        createdAt: String(run.createdAt),
      }),
      ...(planRunPreparationPersistsInputs(run)
        ? [
            this.#orm.insert(schema.planRunInputs).values({
              planRunId: input.inputs.planRunId,
              inputsJson: input.inputs,
            }),
          ]
        : []),
      ...(run.capsuleId !== undefined
        ? [d1AppPlanAdmissionGuardStmt(this.#orm, run, appOwnershipPhysical)]
        : []),
    ];
    try {
      await this.#orm.batch(
        statements as [(typeof statements)[number], ...typeof statements],
      );
      return { status: "created", run: publicStoredRun(run) };
    } catch (error) {
      if (
        run.capsuleId !== undefined && isD1CapsuleStateGuardError(error)
      ) {
        throw new CapsulePlanCreationFenceConflictError(
          run.capsuleId ?? "unknown",
        );
      }
      if (isD1WorkspaceManagementGuardError(error)) {
        throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
      }
      // Plain INSERTs make duplicate preparation fail the whole D1 batch. Adopt
      // only an already-complete preparation with the same immutable execution
      // identity; never fill a torn legacy row from mutable current state.
      // Plan/Apply/Source-sync rows share one primary-key namespace. The typed
      // Plan accessor intentionally filters by kind, so a cross-kind collision
      // would otherwise surface the raw D1 UNIQUE error instead of the store's
      // immutable-preparation conflict contract.
      const rawCurrentRun = await this.#getRawRun<StoredRunRecord>(run.id);
      const currentRun = coerceRunRowStatus(
        rawCurrentRun && isPlanRunRecord(rawCurrentRun)
          ? rawCurrentRun
          : undefined,
      );
      const currentInputs = await this.getPlanRunInputs(run.id);
      if (
        planRunPreparationExactlyMatches(
          currentRun,
          currentInputs,
          input,
        ) && (!input.sourceSyncPlan ||
          sourceSyncPlanPreparationDigest(rawCurrentRun, input.sourceSyncPlan.sourceSyncRunId) === run.executionInputsDigest)
      ) {
        return { status: "existing", run: publicStoredRun(currentRun) };
      }
      if (
        rawCurrentRun !== undefined ||
        currentInputs !== undefined
      ) {
        throw new PlanRunPreparationConflictError(run.id);
      }
      throw error;
    }
  }

  async getSourceSyncPlanPreparation(planRunId: string): Promise<SourceSyncPlanPreparation | undefined> {
    return storedSourceSyncPlanPreparation(await this.#getRawRun<StoredRunRecord>(planRunId));
  }

  async getPlanRun(id: string): Promise<PlanRun | undefined> {
    const run = await this.#getRun<StoredRunRecord>(id, [
      RUN_KIND_PLAN,
      "destroy_plan",
      "drift_check",
    ]);
    return coerceRunRowStatus(run && isPlanRunRecord(run) ? run : undefined);
  }

  async getPlanRunsByIds(ids: readonly string[]): Promise<readonly PlanRun[]> {
    const uniqueIds = [...new Set(ids)];
    if (uniqueIds.length === 0) return [];
    await this.#ensureSchema();
    const rows: StoredRunRecord[] = [];
    for (
      let offset = 0;
      offset < uniqueIds.length;
      offset += PLAN_RUN_LOOKUP_BATCH_SIZE
    ) {
      rows.push(
        ...await this.#drizzleManyJson<StoredRunRecord>(
          schema.runs,
          schema.runs.runJson,
          {
            where: and(
              inArray(
                schema.runs.id,
                uniqueIds.slice(offset, offset + PLAN_RUN_LOOKUP_BATCH_SIZE),
              ),
              inArray(schema.runs.type, [RUN_KIND_PLAN, "destroy_plan", "drift_check"]),
            ),
          },
        ),
      );
    }
    return rows
      .map((row) => d1StoredRunFromD1Value(row))
      .filter((run): run is StoredRunRecord => run !== undefined)
      .map(publicStoredRun)
      .filter(isPlanRunRecord)
      .map((run) => coerceRunRowStatus(run)!);
  }

  async getRunManagementAuthority(
    input: RunManagementAuthorityInput,
  ): Promise<WorkspaceManagementAuthority | undefined> {
    input = structuredClone(input);
    await this.#ensureSchema();
    const types =
      input.kind === "plan"
        ? [RUN_KIND_PLAN, "destroy_plan", "drift_check"]
        : input.kind === "apply"
          ? [RUN_KIND_APPLY, "destroy_apply"]
          : input.kind === "source_sync"
            ? [RUN_KIND_SOURCE_SYNC]
            : [RUN_KIND_RESTORE];
    const row = await this.#orm
      .select({
        workspaceId: schema.runs.workspaceId,
        type: schema.runs.type,
        runJson: schema.runs.runJson,
      })
      .from(schema.runs)
      .where(
        and(
          eq(schema.runs.id, input.id),
          eq(schema.runs.workspaceId, input.workspaceId),
          inArray(schema.runs.type, types),
        ),
      )
      .get();
    if (row === undefined) return undefined;
    const run = d1StoredRunFromD1Value(
      row.runJson,
      input.kind === "source_sync",
    );
    return run === undefined
      ? undefined
      : runManagementAuthorityForIdentity(run, input);
  }

  async putApplyRun(run: ApplyRun): Promise<ApplyRun> {
    const publicRun = publicStoredRun(run);
    await this.#putRun({
      id: publicRun.id,
      runGroupId: null,
      workspaceId: publicRun.workspaceId,
      capsuleId: publicRun.capsuleId ?? null,
      environment: null,
      type: applyRunType(publicRun),
      status: publicRun.status,
      runJson: JSON.stringify(publicRun),
    });
    return publicRun;
  }

  async beginApplyRun(
    run: ApplyRun,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
    expectedCapsule?: CapsuleApplyRunAdmissionFence,
  ): Promise<BeginApplyRunResult> {
    ({ run, expectedWorkspaceManagementAuthority, expectedCapsule } = structuredClone({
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
    assertD1AtomicCommitBatch(this.db, "beginApplyRun");
    await this.#ensureSchema();
    const appOwnershipPhysical = await this.#v77Column("capsules", "owner_account_id");
    // Probe the complete existing row before checking mutable Workspace
    // admission. An occupied id is read-only adoption (including while the
    // Workspace drains); only a new row needs an active captured tuple.
    const existingRaw = await this.#getRawRun<StoredRunRecord>(run.id);
    if (existingRaw !== undefined) {
      return isApplyRunRecord(existingRaw)
        ? { status: "existing", run: publicStoredRun(existingRaw) }
        : { status: "conflict" };
    }
    // Missing authority must fail inside the same existing-ID-bypassing
    // batch, not before a concurrent creator can become visible.
    const persistedRun = expectedWorkspaceManagementAuthority === undefined
      ? publicStoredRun(run)
      : storeRunManagementAuthority(run, expectedWorkspaceManagementAuthority);
    const guard = d1WorkspaceManagementAdmissionGuardStmt(
      this.#orm,
      run.workspaceId,
      run.id,
      expectedWorkspaceManagementAuthority,
      true,
    );
    const capsuleId = run.capsuleId ?? expectedCapsule?.capsuleId;
    const expectedRunCapsuleId = typeof run.expected === "object" && run.expected !== null
      ? (run.expected as { readonly capsuleId?: unknown }).capsuleId
      : undefined;
    const capsuleGuard =
      run.capsuleId !== undefined || expectedCapsule !== undefined || expectedRunCapsuleId !== undefined
        ? d1CapsuleApplyRunAdmissionFenceGuardStmt(
            this.#orm,
            capsuleId ?? run.id,
            run.id,
            expectedCapsule,
            run.capsuleId !== undefined &&
              expectedCapsule !== undefined &&
              capsuleApplyRunAdmissionFenceMatchesRun(run, expectedCapsule),
          )
        : undefined;
    const appGuard = run.capsuleId !== undefined
      ? d1AppApplyAdmissionGuardStmt(
        this.#orm, run, appOwnershipPhysical, expectedCapsule?.requireReservedAutoApply,
      )
      : undefined;
    const insert = this.#orm
      .insert(schema.runs)
      .values({
        id: run.id,
        runGroupId: null,
        workspaceId: run.workspaceId,
        sourceId: null,
        capsuleId: run.capsuleId ?? null,
        environment: null,
        type: applyRunType(run),
        status: run.status,
        leaseToken: null,
        heartbeatAt: run.heartbeatAt ?? null,
        runJson: persistedRun as unknown,
        createdAt: String(run.createdAt),
      })
      .onConflictDoNothing({ target: schema.runs.id });
    try {
      if (capsuleGuard !== undefined) {
        const results = await this.#orm.batch(appGuard === undefined
          ? [guard, capsuleGuard, insert]
          : [guard, capsuleGuard, appGuard, insert]);
        if (changes(results[appGuard === undefined ? 2 : 3] as D1Result) > 0) {
          return { status: "created", run: publicStoredRun(run) };
        }
      } else {
        const results = await this.#orm.batch([guard, insert]);
        if (changes(results[1] as D1Result) > 0) {
          return { status: "created", run: publicStoredRun(run) };
        }
      }
    } catch (error) {
      if ((capsuleGuard !== undefined || appGuard !== undefined) && isD1CapsuleStateGuardError(error)) {
        throw new CapsuleApplyRunAdmissionConflictError(run.capsuleId);
      }
      if (isD1WorkspaceManagementGuardError(error)) {
        throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
      }
      throw error;
    }
    const current = await this.#getRawRun<StoredRunRecord>(run.id);
    return current && isApplyRunRecord(current)
      ? { status: "existing", run: publicStoredRun(current) }
      : { status: "conflict" };
  }

  async getApplyRun(id: string): Promise<ApplyRun | undefined> {
    const run = await this.#getRun<StoredRunRecord>(id, [
      RUN_KIND_APPLY,
      "destroy_apply",
    ]);
    return coerceRunRowStatus(run && isApplyRunRecord(run) ? run : undefined);
  }

  /**
   * Status-conditional, lease-fenced compare-and-set transition (same {won, run}
   * contract as the SQL store). A single conditional UPDATE fences on `id`,
   * `type` (the run family), `status ∈ expectFrom`, and — when set —
   * `lease_token = expectLeaseToken`, and when set the JSON `startedAt` equals
   * `expectStartedAt`, so a concurrent claimer or requeue loses deterministically.
   * On a win the status / run_json advance to `input.run`; `setLeaseToken` /
   * `clearLeaseToken` / `clearHeartbeat` / `heartbeatAt` write the lease and
   * heartbeat columns. A lost race (0 rows changed) re-reads the current row and
   * returns it with `won: false`.
   */
  async transitionRun(input: TransitionRunInput): Promise<TransitionRunResult> {
    input = structuredClone(input);
    assertExactRunTransitionInput(input);
    assertDrainRunSettlementInput(input);
    if (input.expectedWorkspaceManagementAuthority !== undefined) {
      // Validate malformed caller input up front. A valid but stale/mis-bound
      // authority is represented by the normal CAS miss below.
      assertWorkspaceManagementAuthorityInput(
        input.expectedWorkspaceManagementAuthority,
        input.expectedWorkspaceManagementAuthority.workspaceId,
      );
    }
    await this.#ensureSchema();
    const appOwnershipPhysical = input.setLeaseToken !== undefined &&
      (input.kind === "plan" || input.kind === "apply")
      ? await this.#v77Column("capsules", "owner_account_id") : false;
    const types =
      input.kind === "plan"
        ? [RUN_KIND_PLAN, "destroy_plan", "drift_check"]
        : input.kind === "apply"
          ? [RUN_KIND_APPLY, "destroy_apply"]
          : input.kind === "source_sync"
            ? [RUN_KIND_SOURCE_SYNC]
            : [RUN_KIND_RESTORE];
    const drainSettlement = input.expectDrainSettlement;
    if (
      input.kind === "source_sync" &&
      (!isSourceSyncRunRecord(input.run as StoredRunRecord) ||
        input.run.id !== input.id)
    ) {
      const current = await this.getSourceSyncRun(input.id);
      return { won: false, ...(current ? { run: current } : {}) };
    }
    const heartbeatAt = input.heartbeatAt ?? input.run.heartbeatAt;
    const candidate: PlanRun | ApplyRun | SourceSyncRun | Run =
      input.clearHeartbeat
        ? stripRunHeartbeat(input.run)
        : heartbeatAt === undefined
          ? input.run
          : ({ ...input.run, heartbeatAt } as
              PlanRun | ApplyRun | SourceSyncRun | Run);
    const persisted: PlanRun | ApplyRun | SourceSyncRun | Run =
      publicStoredRun(candidate);
    const leaseSet: { leaseToken?: string | null } = input.clearLeaseToken
      ? { leaseToken: null }
      : input.setLeaseToken !== undefined
        ? { leaseToken: input.setLeaseToken }
        : {};
    // A new lease is a fresh admission and must observe the authoritative Run
    // row's Workspace and its stored original management tuple in the same
    // conditional UPDATE. Heartbeat/finalizer transitions without
    // setLeaseToken retain their management-independent CAS behavior.
    const expectedManagement = input.expectedWorkspaceManagementAuthority;
    const requireStoredManagementAuthority =
      input.requireStoredManagementAuthority === true;
    const activeWorkspace =
      drainSettlement !== undefined
        ? exists(
            this.#orm
              .select({ one: sql`1` })
              .from(schema.workspaces)
              .where(
                and(
                  eq(schema.workspaces.id, schema.runs.workspaceId),
                  eq(
                    schema.workspaces.id,
                    drainSettlement.management.workspaceId,
                  ),
                  eq(schema.workspaces.managementState, "draining"),
                  eq(
                    schema.workspaces.managementEpoch,
                    drainSettlement.management.managementEpoch,
                  ),
                ),
              ),
          )
        : input.setLeaseToken === undefined && expectedManagement === undefined
          ? undefined
          : exists(
              this.#orm
                .select({ one: sql`1` })
                .from(schema.workspaces)
                .where(
                  and(
                    eq(schema.workspaces.id, schema.runs.workspaceId),
                    eq(schema.workspaces.managementState, "active"),
                    expectedManagement === undefined
                      ? undefined
                      : and(
                          eq(schema.workspaces.id, expectedManagement.workspaceId),
                          eq(schema.workspaces.managementEpoch, expectedManagement.managementEpoch),
                        ),
                  ),
                ),
            );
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
    const settlementExpectedTextEnvironment =
      input.kind === "restore" && settlementExpectedTextRun !== undefined
        ? (settlementExpectedTextRun as Run).environment
        : undefined;
    const settlementExpectedType =
      settlementExpectedRun === undefined
        ? undefined
        : input.kind === "source_sync"
          ? RUN_KIND_SOURCE_SYNC
          : input.kind === "restore"
            ? RUN_KIND_RESTORE
            : input.kind === "plan"
              ? planRunType(settlementExpectedRun as PlanRun)
              : applyRunType(settlementExpectedRun as ApplyRun);
    const settlementExpectedSnapshot =
      settlementExpectedRun === undefined
        ? undefined
        : input.kind === "source_sync" || input.kind === "restore"
          ? and(
              eq(
                schema.runs.runJson,
                d1RunJsonPreservingAuthority(settlementExpectedTextRun!),
              ),
              eq(
                schema.runs.workspaceId,
                settlementExpectedTextRun!.workspaceId,
              ),
              eq(
                schema.runs.status,
                settlementExpectedTextRun!.status,
              ),
              eq(schema.runs.type, settlementExpectedType!),
              settlementExpectedTextRun!.sourceId === undefined
                ? isNull(schema.runs.sourceId)
                : eq(
                    schema.runs.sourceId,
                    settlementExpectedTextRun!.sourceId,
                  ),
              input.kind === "source_sync"
                ? isNull(schema.runs.capsuleId)
                : settlementExpectedTextCapsuleId === undefined
                  ? isNull(schema.runs.capsuleId)
                  : eq(
                      schema.runs.capsuleId,
                      settlementExpectedTextCapsuleId,
                    ),
              input.kind === "source_sync"
                ? isNull(schema.runs.environment)
                : settlementExpectedTextEnvironment === undefined
                  ? isNull(schema.runs.environment)
                  : eq(
                      schema.runs.environment,
                      settlementExpectedTextEnvironment,
                    ),
              eq(
                schema.runs.createdAt,
                settlementExpectedTextRun!.createdAt,
              ),
              isNull(schema.runs.leaseToken),
              isNull(schema.runs.heartbeatAt),
            )
          : and(
              eq(
                schema.runs.runJson,
                d1RunJsonPreservingAuthority(
                  settlementExpectedPlanOrApply!,
                ),
              ),
              eq(
                schema.runs.workspaceId,
                settlementExpectedPlanOrApply!.workspaceId,
              ),
              eq(schema.runs.type, settlementExpectedType!),
              eq(schema.runs.status, settlementExpectedPlanOrApply!.status),
              settlementExpectedPlanOrApply!.capsuleId === undefined
                ? isNull(schema.runs.capsuleId)
                : eq(
                    schema.runs.capsuleId,
                    settlementExpectedPlanOrApply!.capsuleId,
                  ),
              isNull(schema.runs.leaseToken),
              settlementExpectedPlanOrApply!.heartbeatAt === undefined
                ? isNull(schema.runs.heartbeatAt)
                : eq(
                    schema.runs.heartbeatAt,
                    settlementExpectedPlanOrApply!.heartbeatAt,
                  ),
            );
    const runJson = input.kind === "plan" || input.kind === "apply"
      ? d1RunJsonPreservingAuditEvents(persisted as PlanRun | ApplyRun)
      : d1RunJsonPreservingAuthority(persisted);
    const appClaim = input.setLeaseToken !== undefined &&
        (input.kind === "plan" || input.kind === "apply")
      ? d1AppClaimAdmissionWhere(this.#orm, input, appOwnershipPhysical)
      : undefined;
    const automaticPreparation = input.setLeaseToken && input.kind === "plan" &&
        input.expectFrom.includes("queued") && (input.run as PlanRun).autoApplyRequested
      ? await this.getSourceSyncPlanPreparation(input.id) : undefined;
    const automaticClaim = automaticPreparation ? or(
      ne(schema.runs.status, "queued"),
      sql`json_extract(${schema.runs.runJson}, '$.startedAt') IS NOT NULL`,
      and(
        sql`json_extract(${schema.runs.runJson}, '$.sourceSyncPlanPreparation') = json(${JSON.stringify(automaticPreparation)})`,
        sql`json_extract(${schema.runs.runJson}, '$.executionInputsDigest') = ${automaticPreparation.executionInputsDigest}`,
        exists(this.#orm.select({ one: sql`1` }).from(schema.capsules).where(
          d1SourceSyncCandidateWhere(this.#orm, automaticPreparation.admission, appOwnershipPhysical, input.id),
        )),
      ),
    ) : undefined;
    const currentPlanBase = input.requireCurrentPlanBase !== true
      ? undefined
      : !isPlanRunRecord(candidate) || !candidate.capsuleId ||
          candidate.operation === "destroy" || candidate.driftCheck === true
      ? sql`false`
      : and(
          eq(schema.runs.type, RUN_KIND_PLAN),
          eq(schema.runs.capsuleId, candidate.capsuleId),
          sql`json_extract(${schema.runs.runJson}, '$.capsuleId') = ${schema.runs.capsuleId}`,
          exists(this.#orm.select({ one: sql`1` }).from(schema.capsules).where(and(
            eq(schema.capsules.id, schema.runs.capsuleId),
            eq(schema.capsules.workspaceId, schema.runs.workspaceId),
            sql`${schema.capsules.status} <> 'destroyed'`,
            sql`${schema.capsules.currentStateVersionId} IS json_extract(${schema.runs.runJson}, '$.capsuleCurrentStateVersionId')`,
            sql`${schema.capsules.currentStateGeneration} = coalesce(json_extract(${schema.runs.runJson}, '$.baseStateGeneration'), 0)`,
            sql`${schema.capsules.currentStateVersionId} IS ${candidate.capsuleCurrentStateVersionId ?? null}`,
            eq(schema.capsules.currentStateGeneration, candidate.baseStateGeneration ?? 0),
            sql`CASE WHEN json_valid(${schema.capsules.recordJson}) THEN
              ${schema.capsules.id} IS json_extract(${schema.capsules.recordJson}, '$.id') AND
              ${schema.capsules.workspaceId} IS json_extract(${schema.capsules.recordJson}, '$.workspaceId') AND
              ${schema.capsules.status} IS json_extract(${schema.capsules.recordJson}, '$.status') AND
              ${schema.capsules.currentStateVersionId} IS json_extract(${schema.capsules.recordJson}, '$.currentStateVersionId') AND
              ${schema.capsules.currentStateGeneration} IS json_extract(${schema.capsules.recordJson}, '$.currentStateGeneration')
            ELSE 0 END`,
          ))),
        );
    const result = await this.#orm
      .update(schema.runs)
      .set({
        status: persisted.status,
        runJson,
        ...(input.clearHeartbeat
          ? { heartbeatAt: null }
          : heartbeatAt === undefined
            ? {}
            : { heartbeatAt }),
        ...leaseSet,
      })
      .where(
        and(
          eq(schema.runs.id, input.id),
          inArray(schema.runs.type, types),
          inArray(schema.runs.status, [...input.expectFrom]),
          settlementExpectedSnapshot,
          input.expectExactRun === undefined
            ? undefined
            : and(
                isPlanRunRecord(input.expectExactRun)
                  ? and(
                    // The Apply commit preserves the reservation from the
                    // stored row. Match that key separately from JSON order.
                    eq(sql`json_extract(${schema.runs.runJson}, '$.pendingAutoApplyRunId')`,
                      input.expectExactRun.pendingAutoApplyRunId!),
                    eq(sql`json_remove(${schema.runs.runJson}, '$.pendingAutoApplyRunId')`,
                      d1RunJsonPreservingAuthority(withoutPendingAutoApply(input.expectExactRun))),
                  )
                  : eq(schema.runs.runJson, d1RunJsonPreservingAuthority(input.expectExactRun)),
                eq(schema.runs.status, input.expectExactRun.status),
                eq(schema.runs.type, input.kind === "plan"
                  ? RUN_KIND_PLAN
                  : input.expectExactRun.operation === "destroy" ? "destroy_apply" : RUN_KIND_APPLY),
                input.expectExactRun.capsuleId === undefined
                  ? isNull(schema.runs.capsuleId)
                  : eq(schema.runs.capsuleId, input.expectExactRun.capsuleId),
                isNull(schema.runs.leaseToken),
                input.expectExactRun.heartbeatAt === undefined
                  ? isNull(schema.runs.heartbeatAt)
                  : eq(schema.runs.heartbeatAt, input.expectExactRun.heartbeatAt),
              ),
          input.expectLeaseToken === undefined
            ? undefined
            : eq(schema.runs.leaseToken, input.expectLeaseToken),
          input.expectHeartbeatAt === undefined
            ? undefined
            : input.expectHeartbeatAt === null
              ? isNull(schema.runs.heartbeatAt)
              : eq(schema.runs.heartbeatAt, input.expectHeartbeatAt),
          input.expectStartedAt === undefined
            ? undefined
            : input.expectStartedAt === null
              ? sql`json_extract(${schema.runs.runJson}, '$.startedAt') IS NULL`
              : sql`json_extract(${schema.runs.runJson}, '$.startedAt') = ${input.expectStartedAt}`,
          activeWorkspace,
          appClaim,
          automaticClaim,
          currentPlanBase,
          d1RunStoredIdentityWhere(persisted, types),
          drainSettlement !== undefined
            ? d1RunDrainSettlementManagementFence(
                drainSettlement.management,
              )
            : input.setLeaseToken === undefined && !requireStoredManagementAuthority
              ? undefined
              : d1RunStoredManagementAuthorityMatchesCurrentWorkspace(),
        ),
      )
      .run();
    if (changes(result as D1Result) > 0) {
      return { won: true, run: publicStoredRun(persisted) };
    }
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
    await this.#ensureSchema();
    const types = input.kind === "plan"
      ? [RUN_KIND_PLAN, "destroy_plan", "drift_check"]
      : [RUN_KIND_APPLY, "destroy_apply"];
    const result = await this.#orm.update(schema.runs).set({
      runJson: sql`json_insert(
        ${schema.runs.runJson}, '$.auditEvents[#]', json(${JSON.stringify(input.event)})
      )`,
    }).where(and(
      eq(schema.runs.id, input.id),
      eq(schema.runs.workspaceId, input.workspaceId),
      inArray(schema.runs.type, types),
      eq(schema.runs.status, "running"),
      eq(schema.runs.leaseToken, input.leaseToken),
      sql`json_extract(${schema.runs.runJson}, '$.id') = ${input.id}`,
      sql`json_extract(${schema.runs.runJson}, '$.workspaceId') = ${input.workspaceId}`,
      sql`NOT EXISTS (
        SELECT 1 FROM json_each(${schema.runs.runJson}, '$.auditEvents') AS existing
        WHERE json_extract(existing.value, '$.id') = ${input.event.id}
      )`,
    )).run();
    return changes(result as D1Result) === 1;
  }

  async commitSourceSyncSuccess(
    input: CommitSourceSyncSuccessInput,
  ): Promise<CommitSourceSyncSuccessResult> {
    return await this.#commitSourceSyncSuccess(input, false);
  }

  async #commitSourceSyncSuccess(
    input: CommitSourceSyncSuccessInput,
    retriedLaneRace: boolean,
  ): Promise<CommitSourceSyncSuccessResult> {
    input = structuredClone(input);
    assertD1AtomicCommitBatch(this.db, "commitSourceSyncSuccess");
    await this.#ensureSchema();
    assertSourceSyncSuccessCommit(input);
    const snapshot = normalizeSourceSnapshotRecord(input.snapshot);
    // A consumer that no longer owns this exact running SourceSync must lose
    // before we dereference any Capsule lineage. Besides avoiding needless D1
    // work, this keeps a malformed unrelated lineage from turning a genuine
    // lease/identity loss into a settlement-conflict failure.
    const heldRow = await d1ReadSourceSyncSettlementRunRow(
      this.#orm,
      input.terminalRun.id,
    );
    const heldRun = d1SourceSyncSettlementHeldRun(
      heldRow,
      input.terminalRun,
      input.leaseToken,
    );
    if (heldRun === undefined) {
      const current = d1SourceSyncSettlementPublicRun(heldRow);
      return { won: false, ...(current ? { run: current } : {}) };
    }
    const snapshotLane = {
      sourceId: snapshot.sourceId,
      workspaceId: snapshot.workspaceId,
      url: snapshot.url,
      ref: snapshot.ref,
      path: snapshot.path,
    };
    const latestLane = await this.#readLatestSourceSnapshotForLane(snapshotLane);
    const latestLaneSnapshot = latestLane?.snapshot;
    const mergeCandidate = latestLaneSnapshot?.resolvedCommit === snapshot.resolvedCommit
      ? latestLaneSnapshot : undefined;
    const mergedSnapshot = mergeCandidate
      ? mergeReusableSourceSnapshotObservations(mergeCandidate, snapshot)
      : undefined;
    const reusableSnapshot = mergedSnapshot ? mergeCandidate : undefined;
    const committedSnapshot: SourceSnapshot = mergedSnapshot ?? snapshot;
    const terminalRun = reusableSnapshot && reusableSnapshot.id !== input.terminalRun.snapshotId
      ? { ...input.terminalRun, requestedSnapshotId: input.terminalRun.snapshotId,
          snapshotId: reusableSnapshot.id, archiveDigest: reusableSnapshot.archiveDigest,
          archiveSizeBytes: reusableSnapshot.archiveSizeBytes,
          resolvedCommit: reusableSnapshot.resolvedCommit }
      : input.terminalRun;
    const settlementInput = { ...input, terminalRun };
    // Fetch at most one row beyond the public reconciliation ceiling. Only a
    // coherent destroyed tombstone is excluded here. A physical/JSON mismatch
    // remains a candidate and is rejected by the atomic census guard below.
    const capsuleRows = await this.#orm
      .select({
        recordJson: sql<string>`CAST(${schema.capsules.recordJson} AS TEXT)`,
      })
      .from(schema.capsules)
      .where(
        and(
          eq(schema.capsules.workspaceId, input.terminalRun.workspaceId),
          sql`(${schema.capsules.id} = (select json_extract(record_json, '$.ownerCapsuleId') from sources where id = ${input.terminalRun.sourceId})
            or ((select json_extract(record_json, '$.ownerCapsuleId') from sources where id = ${input.terminalRun.sourceId}) is null
              and (${schema.capsules.sourceId} = ${input.terminalRun.sourceId}
                or json_extract(${schema.capsules.recordJson}, '$.sourceId') = ${input.terminalRun.sourceId})))`,
          not(
            sql.raw(
              d1SourceSyncSettlementCoherentDestroyedCapsuleSql("capsules"),
            ),
          ),
        ),
      )
      .orderBy(asc(schema.capsules.createdAt), asc(schema.capsules.id))
      .limit(MAX_SOURCE_RECONCILIATION_CAPSULES + 1);
    const observedCapsules = capsuleRows.map(({ recordJson }) => {
      const parsed = typeof recordJson === "string"
        ? parseD1JsonColumn(recordJson)
        : recordJson;
      if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new SourceSyncSettlementConflictError();
      }
      return normalizeCapsuleRecord(parsed as Capsule);
    }).filter((capsule) => capsule.status !== "destroyed");
    const observation = await observeSourceSyncSettlement(
      this,
      committedSnapshot,
      terminalRun,
      observedCapsules,
    );
    const settlement = d1SourceSyncSettlementEnvelope(
      settlementInput,
      committedSnapshot,
      observation,
      latestLaneSnapshot,
      latestLane?.recordJson,
    );
    const observedSnapshot = reusableSnapshot ?? await this.getSourceSnapshot(snapshot.id);
    const exactGuardSnapshot =
      observedSnapshot &&
      sourceSnapshotsExactlyMatch(observedSnapshot, reusableSnapshot ?? snapshot)
        ? observedSnapshot
        : snapshot;
    const persistAutoUpdateTargets = terminalRun.intent !== "manual_plan" &&
      settlement.changes.some(({ capsule }) => capsule.autoUpdate === true);
    const physicalAppOwnership = persistAutoUpdateTargets && await this.#v77Column("capsules", "owner_account_id");
    const statements = [
      d1SourceSyncSettlementGuardStmt(this.db, settlement.serialized),
      d1PreparedStatementFromDrizzle(
        this.db,
        d1RunLeaseGuardStmt(
          this.#orm,
          input.terminalRun.id,
          input.leaseToken,
          [RUN_KIND_SOURCE_SYNC],
          input.terminalRun,
        ),
      ),
      d1PreparedStatementFromDrizzle(
        this.db,
        d1RunIdentityGuardStmt(
          this.#orm,
          input.terminalRun,
          RUN_KIND_SOURCE_SYNC,
        ),
      ),
      d1PreparedStatementFromDrizzle(
        this.db,
        d1UpsertRunStmt(
          this.#orm,
          RUN_KIND_SOURCE_SYNC,
          terminalRun,
        ),
      ),
      d1PreparedStatementFromDrizzle(
        this.db,
        d1UpdateSourceSyncCursorStmt(
          this.#orm,
          terminalRun,
          committedSnapshot,
        ),
      ),
      d1PreparedStatementFromDrizzle(
        this.db,
        reusableSnapshot
          ? d1UpdateSourceSnapshotObservationStmt(this.#orm, reusableSnapshot, latestLane!.recordJson, committedSnapshot)
          : d1InsertSourceSnapshotIfAbsentStmt(this.#orm, snapshot),
      ),
      d1PreparedStatementFromDrizzle(
        this.db,
        d1SourceSnapshotExactGuardStmt(this.#orm, reusableSnapshot ? committedSnapshot : exactGuardSnapshot),
      ),
      ...(settlement.changes.length === 0
        ? []
        : [d1BulkSourceSyncStaleCapsulesStmt(this.db, settlement.serialized)]),
      ...(persistAutoUpdateTargets
        ? [d1StoreSourceSyncAutoUpdateTargets(this.db, settlement.serialized, physicalAppOwnership)]
        : []),
      ...(settlement.changes.length === 0
        ? []
        : [d1BulkSourceSyncActivityStmt(this.db, settlement.serialized)]),
    ];
    try {
      await this.db.batch(statements);
      return {
        won: true,
        run: publicStoredRun(terminalRun),
        snapshot: committedSnapshot,
        staleCapsules: settlement.changes.map(({ capsule }) => capsule),
      };
    } catch (error) {
      if (
        isD1RunLeaseLostError(error) ||
        isD1SourceSyncSettlementGuardError(error)
      ) {
        const currentRow = await d1ReadSourceSyncSettlementRunRow(
          this.#orm,
          input.terminalRun.id,
        );
        if (d1SourceSyncSettlementHeldRun(
          currentRow,
          input.terminalRun,
          input.leaseToken,
        ) !== undefined) {
          if (!retriedLaneRace) {
            const currentLane = await this.#readLatestSourceSnapshotForLane(snapshotLane);
            if (
              currentLane?.recordJson !== latestLane?.recordJson ||
              currentLane?.snapshot.id !== latestLaneSnapshot?.id ||
              currentLane?.snapshot.fetchedAt !== latestLaneSnapshot?.fetchedAt
            ) {
              return await this.#commitSourceSyncSuccess(input, true);
            }
          }
          throw new SourceSyncSettlementConflictError();
        }
        const current = d1SourceSyncSettlementPublicRun(currentRow);
        return { won: false, ...(current ? { run: current } : {}) };
      }
      if (isD1SourceSnapshotConflictError(error)) {
        throw new SourceSnapshotConflictError(snapshot.id);
      }
      throw error;
    }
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
    assertD1AtomicCommitBatch(this.db, "beginSourceSyncRun");
    await this.#ensureSchema();
    // Probe the complete immutable SourceSync identity before admission. Exact
    // retries are observation-only and remain readable while the Workspace is
    // draining; only a genuinely new id must pass the active-epoch guard.
    const existingRaw = await this.#getRawRun<StoredRunRecord>(run.id, true);
    if (existingRaw !== undefined) {
      return isSourceSyncRunRecord(existingRaw) &&
          sourceSyncRunImmutableIdentityMatches(existingRaw, run)
        ? { status: "existing", run: publicStoredRun(existingRaw) }
        : { status: "conflict" };
    }
    if (expectedWorkspaceManagementAuthority === undefined) {
      throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
    }
    // Retirement closes admission before archive cleanup. Fence the indexed
    // Source row in the same transaction as the create-only Run insert; a
    // preflight getSource() would race a concurrent retirement.
    const sourceForReservation = await this.getSource(run.sourceId);
    const reservation = sourceForReservation && isInstallPlanSourceReservation(sourceForReservation)
      ? sourceForReservation : undefined;
    const appActorGuard = await this.#v77Column("capsules", "owner_account_id")
      ? sql`(json_extract(source.record_json, '$.ownerCapsuleId') is null
          or (${reservation ? 1 : 0}=1
            and json_extract(source.record_json, '$.createdByInstallPlanId')=${reservation?.createdByInstallPlanId ?? null}
            and json_extract(source.record_json, '$.ownerCapsuleId')=${reservation?.ownerCapsuleId ?? null}
            and not exists(select 1 from capsules where id=json_extract(source.record_json, '$.ownerCapsuleId')))
          or exists (select 1 from capsules owner
            where owner.id=json_extract(source.record_json, '$.ownerCapsuleId')
              and owner.space_id=${run.workspaceId} and owner.source_id=${run.sourceId}
              and (owner.owner_account_id is null or (owner.management_state='active'
                and (owner.owner_account_id=${run.actorAccountId ?? null}
                  or exists (select 1 from capsule_members member where member.capsule_id=owner.id
                    and member.account_id=${run.actorAccountId ?? null} and member.status='active'))))))`
      : sql`1`;
    const sourceGuard = this.#orm.select({ guard: sql<number>`case when
      exists (select 1 from ${schema.sources} source
        where source.id = ${run.sourceId}
          and source.space_id = ${run.workspaceId}
          and source.status = 'active'
          and json_extract(source.record_json, '$.status') = 'active'
          and json_extract(source.record_json, '$.retiringAt') is null
          and ${appActorGuard})
      or exists (select 1 from ${schema.runs} existing where existing.id = ${run.id})
      then 1 else json_extract('source_sync_source_inactive', '$') end` })
      .from(sql`(select 1) as source_sync_source_guard`);
    // The guard is first in the batch and intentionally skips an id that races
    // into existence after the probe; that race is classified by the readback
    // below rather than re-admitting or overwriting the winner.
    const guard = d1WorkspaceManagementAdmissionGuardStmt(
      this.#orm,
      run.workspaceId,
      run.id,
      expectedWorkspaceManagementAuthority,
      true,
    );
    const persistedRun: SourceSyncRun | StoredSourceSyncRun =
      expectedWorkspaceManagementAuthority === undefined
        ? run
        : storeSourceSyncRun(run, expectedWorkspaceManagementAuthority);
    const insert = this.#orm
      .insert(schema.runs)
      .values({
        id: run.id,
        runGroupId: null,
        workspaceId: run.workspaceId,
        sourceId: run.sourceId,
        capsuleId: null,
        environment: null,
        type: RUN_KIND_SOURCE_SYNC,
        status: run.status,
        leaseToken: null,
        heartbeatAt: run.heartbeatAt ?? null,
        runJson: persistedRun as unknown,
        createdAt: String(run.createdAt),
      })
      .onConflictDoNothing({ target: schema.runs.id });
    try {
      const results = await this.#orm.batch([sourceGuard, guard, insert]);
      if (changes(results[2] as D1Result) > 0) {
        return { status: "created", run: publicStoredRun(run) };
      }
    } catch (error) {
      if (isD1WorkspaceManagementGuardError(error)) {
        throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
      }
      // SQLite reports only "malformed JSON" for the deliberate guard
      // expression; it does not include the invalid input string.
      if (error instanceof Error && (error.message.includes("source_sync_source_inactive") ||
        error.message.includes("malformed JSON"))) {
        return { status: "conflict" };
      }
      throw error;
    }
    const currentRow = await this.#orm
      .select({
        type: schema.runs.type,
        workspaceId: schema.runs.workspaceId,
        sourceId: schema.runs.sourceId,
        runJson: schema.runs.runJson,
      })
      .from(schema.runs)
      .where(eq(schema.runs.id, run.id))
      .get();
    const rawCurrent = d1StoredRunFromD1Value(currentRow?.runJson, true);
    return currentRow && currentRow.type === RUN_KIND_SOURCE_SYNC &&
        currentRow.workspaceId === run.workspaceId &&
        currentRow.sourceId === run.sourceId &&
        rawCurrent && isSourceSyncRunRecord(rawCurrent) &&
        sourceSyncRunImmutableIdentityMatches(rawCurrent, run)
      ? { status: "existing", run: publicStoredRun(rawCurrent) }
      : { status: "conflict" };
  }

  async putSourceSyncRun(run: SourceSyncRun): Promise<SourceSyncRun> {
    run = structuredClone(run);
    if (!isSourceSyncRunRecord(run as StoredRunRecord)) {
      throw new TypeError("SourceSyncRun stored identity cannot change");
    }
    await this.#ensureSchema();
    const publicRun = publicStoredRun(run);
    const values = {
      id: run.id,
      runGroupId: null,
      workspaceId: run.workspaceId,
      sourceId: run.sourceId,
      capsuleId: null,
      environment: null,
      type: RUN_KIND_SOURCE_SYNC,
      status: run.status,
      leaseToken: null,
      heartbeatAt: run.heartbeatAt ?? null,
      runJson: publicRun as unknown,
      createdAt: String(run.createdAt),
    };
    const result = await this.#orm
      .insert(schema.runs)
      .values(values)
      .onConflictDoUpdate({
        target: schema.runs.id,
        setWhere: d1SourceSyncRunStoredIdentityWhere(run),
        set: {
          ...values,
          runJson: d1SourceSyncRunJsonPreservingAuthority(publicRun),
        },
      })
      .run();
    if (changes(result as D1Result) === 0) {
      const current = await this.#getRawRun<StoredRunRecord>(run.id, true);
      if (
        current === undefined ||
        !sourceSyncRunStoredIdentityMatches(current, run)
      ) {
        throw new TypeError("SourceSyncRun stored identity cannot change");
      }
    }
    return publicStoredRun(run);
  }

  async getSourceSyncRun(id: string): Promise<SourceSyncRun | undefined> {
    return await this.#getRun<SourceSyncRun>(id, [RUN_KIND_SOURCE_SYNC]);
  }

  async getSourceSyncAutoUpdateTargets(run: SourceSyncRun): Promise<readonly SourceSyncAutoUpdateTarget[]> {
    await this.#ensureSchema();
    const row = await d1ReadSourceSyncSettlementRunRow(this.#orm, run.id);
    if (!row || row.type !== RUN_KIND_SOURCE_SYNC || row.status !== "succeeded" ||
        row.workspaceId !== run.workspaceId || row.sourceId !== run.sourceId) return [];
    return readSourceSyncAutoUpdateTargets(d1StoredRunFromD1Value(row.runJson, true), run);
  }

  async putCompatibilityCheckRun(run: Run): Promise<Run> {
    if (run.type !== RUN_KIND_COMPATIBILITY_CHECK) {
      throw new Error(
        "putCompatibilityCheckRun only accepts compatibility_check runs",
      );
    }
    const publicRun = publicStoredRun(run);
    await this.#putRun({
      id: publicRun.id,
      runGroupId: run.runGroupId ?? null,
      workspaceId: publicRun.workspaceId,
      sourceId: publicRun.sourceId ?? null,
      capsuleId: publicRun.capsuleId ?? null,
      environment: publicRun.environment ?? null,
      type: RUN_KIND_COMPATIBILITY_CHECK,
      status: publicRun.status,
      runJson: JSON.stringify(publicRun),
    });
    return publicRun;
  }

  async getCompatibilityCheckRun(id: string): Promise<Run | undefined> {
    return await this.#getRun<Run>(id, [RUN_KIND_COMPATIBILITY_CHECK]);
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
    assertD1AtomicCommitBatch(this.db, "beginCompatibilityCheckRun");
    await this.#ensureSchema();

    const readRow = async (): Promise<
      D1CompatibilityAdmissionRow | undefined
    > => await this.#orm
      .select({
        id: schema.runs.id,
        type: schema.runs.type,
        workspaceId: schema.runs.workspaceId,
        sourceId: schema.runs.sourceId,
        capsuleId: schema.runs.capsuleId,
        environment: schema.runs.environment,
        status: schema.runs.status,
        leaseToken: schema.runs.leaseToken,
        createdAt: schema.runs.createdAt,
        runJson: schema.runs.runJson,
      })
      .from(schema.runs)
      .where(eq(schema.runs.id, run.id))
      .get();

    // The probe is observational. An occupied id is replayable only when the
    // complete physical/JSON row and its original private authority remain
    // unchanged; mutable current Workspace state is irrelevant to replays.
    const existingRow = await readRow();
    if (existingRow !== undefined) {
      const current = d1CompatibilityRunFromAdmissionRow(existingRow);
      if (
        current === undefined ||
        !compatibilityCheckRunAdmissionMatches(
          current,
          run,
          expectedWorkspaceManagementAuthority,
        )
      ) {
        return { status: "conflict" };
      }
      try {
        await this.#orm.batch([
          d1CompatibilityExistingGuardStmt(
            this.#orm,
            current as Run,
            existingRow.runJson,
            expectedWorkspaceManagementAuthority,
          ),
        ]);
      } catch (error) {
        if (isD1CompatibilityCheckAdmissionGuardError(error)) {
          return { status: "conflict" };
        }
        throw error;
      }
      return { status: "existing", run: publicStoredRun(current) as Run };
    }

    // For a genuinely new id the active Workspace/epoch guard is the first
    // statement in the atomic batch. The create is insert-only; a raced id is
    // classified from a fresh physical read below, never adopted or repaired.
    const guard = d1WorkspaceManagementAdmissionGuardStmt(
      this.#orm,
      run.workspaceId,
      run.id,
      expectedWorkspaceManagementAuthority,
      true,
    );
    const insert = this.#orm
      .insert(schema.runs)
      .values({
        id: run.id,
        runGroupId: run.runGroupId ?? null,
        workspaceId: run.workspaceId,
        sourceId: run.sourceId ?? null,
        capsuleId: run.capsuleId ?? null,
        environment: run.environment ?? null,
        type: RUN_KIND_COMPATIBILITY_CHECK,
        status: run.status,
        leaseToken: null,
        heartbeatAt: run.heartbeatAt ?? null,
        runJson: storeRunManagementAuthority(
          run,
          expectedWorkspaceManagementAuthority,
        ) as unknown,
        createdAt: String(run.createdAt),
      })
      .onConflictDoNothing({ target: schema.runs.id });
    try {
      const results = await this.#orm.batch([guard, insert]);
      if (changes(results[1] as D1Result) > 0) {
        return { status: "created", run: publicStoredRun(run) };
      }
    } catch (error) {
      if (isD1WorkspaceManagementGuardError(error)) {
        throw new WorkspaceManagementAdmissionConflictError(
          run.workspaceId,
        );
      }
      throw error;
    }

    const currentRow = await readRow();
    const current = currentRow
      ? d1CompatibilityRunFromAdmissionRow(currentRow)
      : undefined;
    if (
      currentRow === undefined ||
      current === undefined ||
      !compatibilityCheckRunAdmissionMatches(
        current,
        run,
        expectedWorkspaceManagementAuthority,
      )
    ) {
      return { status: "conflict" };
    }
    try {
      await this.#orm.batch([
        d1CompatibilityExistingGuardStmt(
          this.#orm,
          current as Run,
          currentRow.runJson,
          expectedWorkspaceManagementAuthority,
        ),
      ]);
    } catch (error) {
      if (isD1CompatibilityCheckAdmissionGuardError(error)) {
        return { status: "conflict" };
      }
      throw error;
    }
    return { status: "existing", run: publicStoredRun(current) as Run };
  }

  async commitCompatibilityCheckRun(
    input: CommitCompatibilityCheckRunInput,
  ): Promise<CommitCompatibilityCheckRunResult> {
    // Clone and project caller-owned input before any await. The projection is
    // the exact set of values persisted by the report table below.
    input = structuredClone(input);
    input = {
      ...input,
      report: compatibilityCheckReportForStorage(input.report),
    };
    assertCommitCompatibilityCheckRunInput(input);
    assertD1AtomicCommitBatch(this.db, "commitCompatibilityCheckRun");
    await this.#ensureSchema();

    // These reads only classify the request. Every successful replay/commit is
    // repeated by an in-batch sentinel guard at the same D1 boundary.
    const runRow = await this.#orm
      .select({
        id: schema.runs.id,
        type: schema.runs.type,
        workspaceId: schema.runs.workspaceId,
        sourceId: schema.runs.sourceId,
        capsuleId: schema.runs.capsuleId,
        environment: schema.runs.environment,
        status: schema.runs.status,
        leaseToken: schema.runs.leaseToken,
        heartbeatAt: schema.runs.heartbeatAt,
        createdAt: schema.runs.createdAt,
        runJson: schema.runs.runJson,
      })
      .from(schema.runs)
      .where(eq(schema.runs.id, input.expectedRunningRun.id))
      .get();
    const current = runRow
      ? d1CompatibilityRunFromAdmissionRow(runRow)
      : undefined;
    if (runRow !== undefined && current === undefined) {
      return { status: "conflict" };
    }
    if (runRow === undefined || current === undefined) {
      return { status: "conflict" };
    }

    const reportRow = await this.#orm
      .select({
        id: schema.capsuleCompatibilityReports.id,
        sourceId: schema.capsuleCompatibilityReports.sourceId,
        capsuleId: schema.capsuleCompatibilityReports.capsuleId,
        sourceSnapshotId: schema.capsuleCompatibilityReports.sourceSnapshotId,
        modulePath: schema.capsuleCompatibilityReports.modulePath,
        level: schema.capsuleCompatibilityReports.level,
        findingsJson: schema.capsuleCompatibilityReports.findingsJson,
        providersJson: schema.capsuleCompatibilityReports.providersJson,
        resourcesJson: schema.capsuleCompatibilityReports.resourcesJson,
        dataSourcesJson: schema.capsuleCompatibilityReports.dataSourcesJson,
        provisionersJson: schema.capsuleCompatibilityReports.provisionersJson,
        rootModuleVariablesJson:
          schema.capsuleCompatibilityReports.rootModuleVariablesJson,
        rootModuleVariableDeclarationsJson:
          schema.capsuleCompatibilityReports.rootModuleVariableDeclarationsJson,
        rootModuleOutputsJson:
          schema.capsuleCompatibilityReports.rootModuleOutputsJson,
        createdAt: schema.capsuleCompatibilityReports.createdAt,
      })
      .from(schema.capsuleCompatibilityReports)
      .where(eq(schema.capsuleCompatibilityReports.id, input.report.id))
      .get();
    const currentReport = reportRow === undefined
      ? undefined
      : d1CompatibilityReportFromSettlementRow(reportRow);
    if (reportRow !== undefined && currentReport === undefined) {
      return { status: "conflict" };
    }

    const disposition = compatibilityCheckRunCommitDisposition(
      current,
      currentReport,
      input,
    );
    if (disposition === "conflict") {
      return { status: "conflict" };
    }

    const authority = runManagementAuthority(current);
    if (authority === undefined) {
      return { status: "conflict" };
    }

    if (disposition === "replay") {
      const replayGuard = d1CompatibilitySettlementGuardStmt(
        this.#orm,
        input,
        runRow,
        reportRow,
        authority,
        "replay",
      );
      try {
        // A valid guard selects no invalid row and performs no writes. Any
        // changed Run/report identity aborts the batch via the sentinel.
        await this.#orm.batch([replayGuard]);
      } catch (error) {
        if (isD1CompatibilityCheckCommitGuardError(error)) {
          return { status: "conflict" };
        }
        throw error;
      }
      return {
        status: "replayed",
        run: publicStoredRun(input.terminalRun),
        report: currentReport!,
      };
    }

    // The durable authority is retained by d1RunJsonPreservingAuthority; the
    // caller's terminal payload cannot mint or replace that private tuple.
    const storedTerminal = preserveStoredRunManagementAuthority(
      input.terminalRun,
      current,
    );
    const terminal = publicStoredRun(storedTerminal);
    const report = input.report;
    const providerGraph = storedCapsuleCompatibilityProviderGraph(report);
    const statements = [
      // The first guard repeats the expected running Run and report absence.
      // No current Workspace state is consulted during settlement.
      d1CompatibilitySettlementGuardStmt(
        this.#orm,
        input,
        runRow,
        undefined,
        authority,
        "commit",
      ),
      this.#orm
        .insert(schema.capsuleCompatibilityReports)
        .values({
          id: report.id,
          sourceId: report.sourceId,
          capsuleId: report.capsuleId ?? null,
          sourceSnapshotId: report.sourceSnapshotId,
          modulePath: report.modulePath ?? null,
          level: report.level,
          findingsJson: report.findings,
          providersJson: providerGraph,
          resourcesJson: report.resources,
          dataSourcesJson: report.dataSources,
          provisionersJson: report.provisioners,
          rootModuleVariablesJson: report.rootModuleVariables ?? [],
          rootModuleVariableDeclarationsJson:
            report.rootModuleVariableDeclarations ?? null,
          rootModuleOutputsJson: report.rootModuleOutputs ?? [],
          createdAt: report.createdAt,
        })
        .onConflictDoNothing({
          target: schema.capsuleCompatibilityReports.id,
        }),
      this.#orm
        .update(schema.runs)
        .set({
          status: terminal.status,
          leaseToken: null,
          heartbeatAt: terminal.heartbeatAt ?? null,
          runJson: d1RunJsonPreservingAuthority(terminal),
        })
        .where(
          d1CompatibilityRunSettlementWhere(
            input.expectedRunningRun,
            runRow.runJson,
            authority,
          ),
        ),
      // D1 has no per-statement row count. This final guard detects an update
      // miss and verifies the complete terminal Run + report pair in-batch;
      // a failure rolls back the report insert above.
      d1CompatibilityTerminalGuardStmt(
        this.#orm,
        input,
        storedTerminal,
        report,
        authority,
      ),
    ];
    try {
      await this.#orm.batch(
        statements as [(typeof statements)[number], ...typeof statements],
      );
    } catch (error) {
      if (isD1CompatibilityCheckCommitGuardError(error)) {
        return { status: "conflict" };
      }
      throw error;
    }
    return { status: "committed", run: terminal, report };
  }

  async putBackupRun(run: Run): Promise<Run> {
    if (run.type !== RUN_KIND_BACKUP && run.type !== "restore") {
      throw new Error("putBackupRun only accepts backup/restore runs");
    }
    const publicRun = publicStoredRun(run);
    await this.#putRun({
      id: publicRun.id,
      runGroupId: publicRun.runGroupId ?? null,
      workspaceId: publicRun.workspaceId,
      sourceId: publicRun.sourceId ?? null,
      capsuleId: publicRun.capsuleId ?? null,
      environment: publicRun.environment ?? null,
      type: publicRun.type,
      status: publicRun.status,
      runJson: JSON.stringify(publicRun),
    });
    return publicRun;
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
    assertD1AtomicCommitBatch(this.db, "beginBackupRun");
    await this.#ensureSchema();

    // The guard is first in the batch and has no occupied-id bypass: a
    // stopped or epoch-mismatched Workspace rejects even an existing Run id.
    // The insert is create-only; a raced or pre-existing id is always a
    // conflict and is never adopted or backfilled.
    const guard = d1ManualBackupWorkspaceManagementGuardStmt(
      this.#orm,
      run.workspaceId,
      run.id,
      expectedWorkspaceManagementAuthority,
    );
    const insert = this.#orm
      .insert(schema.runs)
      .values({
        id: run.id,
        runGroupId: run.runGroupId ?? null,
        workspaceId: run.workspaceId,
        sourceId: run.sourceId ?? null,
        capsuleId: run.capsuleId ?? null,
        environment: run.environment ?? null,
        type: RUN_KIND_BACKUP,
        status: run.status,
        leaseToken: null,
        heartbeatAt: run.heartbeatAt ?? null,
        runJson: storeRunManagementAuthority(
          run,
          expectedWorkspaceManagementAuthority,
        ) as unknown,
        createdAt: String(run.createdAt),
      })
      .onConflictDoNothing({ target: schema.runs.id });
    try {
      const results = await this.#orm.batch([guard, insert]);
      return changes(results[1] as D1Result) > 0
        ? { status: "created", run: publicStoredRun(run) }
        : { status: "conflict" };
    } catch (error) {
      if (isD1ManualBackupWorkspaceManagementGuardError(error)) {
        throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
      }
      throw error;
    }
  }

  async commitBackupRun(
    input: CommitBackupRunInput,
  ): Promise<CommitBackupRunResult> {
    // Clone before the first await: the settlement CAS and replay result must
    // remain bound to the caller's original immutable candidate.
    input = structuredClone(input);
    assertCommitBackupRunInput(input);
    assertD1AtomicCommitBatch(this.db, "commitBackupRun");
    await this.#ensureSchema();

    // These reads are observational only. Every classification that can
    // publish or replay is repeated by an atomic guard below, at the same D1
    // batch boundary as the optional record insert and Run CAS.
    const runRow = await this.#orm
      .select({
        id: schema.runs.id,
        type: schema.runs.type,
        workspaceId: schema.runs.workspaceId,
        sourceId: schema.runs.sourceId,
        capsuleId: schema.runs.capsuleId,
        environment: schema.runs.environment,
        status: schema.runs.status,
        leaseToken: schema.runs.leaseToken,
        createdAt: schema.runs.createdAt,
        runJson: schema.runs.runJson,
      })
      .from(schema.runs)
      .where(eq(schema.runs.id, input.expectedRunningRun.id))
      .get();
    const current = runRow
      ? d1BackupRunFromSettlementRow(runRow)
      : undefined;
    if (runRow !== undefined && current === undefined) {
      return { status: "conflict" };
    }
    if (current === undefined || runRow === undefined) {
      return { status: "conflict" };
    }

    const recordRows = input.record
      ? await this.#orm
          .select({
            id: schema.backups.id,
            workspaceId: schema.backups.workspaceId,
            capsuleId: schema.backups.capsuleId,
            environment: schema.backups.environment,
            createdByRunId: schema.backups.createdByRunId,
            recordJson: schema.backups.recordJson,
            createdAt: schema.backups.createdAt,
          })
          .from(schema.backups)
          .where(eq(schema.backups.id, input.record.id))
          .limit(1)
          .all()
      : await this.#orm
          .select({
            id: schema.backups.id,
            workspaceId: schema.backups.workspaceId,
            capsuleId: schema.backups.capsuleId,
            environment: schema.backups.environment,
            createdByRunId: schema.backups.createdByRunId,
            recordJson: schema.backups.recordJson,
            createdAt: schema.backups.createdAt,
          })
          .from(schema.backups)
          .where(d1BackupRecordOwnerWhere(input.expectedRunningRun.id))
          .limit(1)
          .all();
    const recordRow = recordRows[0];
    let currentRecord: BackupRecord | undefined;
    if (recordRow !== undefined) {
      currentRecord = d1BackupRecordFromSettlementRow(recordRow);
      if (currentRecord === undefined) {
        return { status: "conflict" };
      }
    }

    const disposition = backupRunCommitDisposition(
      current,
      currentRecord,
      input,
    );
    if (disposition === "conflict") {
      return { status: "conflict" };
    }

    if (disposition === "replay") {
      const replayGuard = d1BackupSettlementGuardStmt(
        this.#orm,
        input,
        runRow.runJson,
        "replay",
        recordRow?.recordJson,
      );
      try {
        // A valid guard SELECTs no invalid row, so this batch performs no
        // writes. If either the Run or its exact record changed, the sentinel
        // insert aborts the batch and the operation is a conflict.
        await this.#orm.batch([replayGuard]);
      } catch (error) {
        if (isD1BackupCommitGuardError(error)) {
          return { status: "conflict" };
        }
        throw error;
      }
      return {
        status: "replayed",
        run: publicStoredRun(input.terminalRun),
        ...(input.record ? { record: input.record } : {}),
      };
    }

    // Preserve the authority from the durable row in the SQL expression; the
    // caller's terminal payload is public data and cannot mint or replace it.
    preserveStoredRunManagementAuthority(input.terminalRun, current);
    const terminal = publicStoredRun(input.terminalRun);
    const statements = [
      // The first statement repeats the full expected-running guard and the
      // create-only record absence. It has no active-Workspace requirement:
      // finishing a run is allowed while management is draining.
      d1BackupSettlementGuardStmt(
        this.#orm,
        input,
        runRow.runJson,
        "commit",
        undefined,
      ),
      ...(input.record
        ? [
            this.#orm
              .insert(schema.backups)
              .values({
                id: input.record.id,
                workspaceId: input.record.workspaceId,
                capsuleId: input.record.capsuleId ?? null,
                environment: input.record.environment ?? null,
                createdByRunId: input.record.createdByRunId ?? null,
                recordJson: input.record,
                createdAt: input.record.createdAt,
              })
              .onConflictDoNothing({ target: schema.backups.id }),
          ]
        : []),
      this.#orm
        .update(schema.runs)
        .set({
          workspaceId: terminal.workspaceId,
          sourceId: terminal.sourceId ?? null,
          capsuleId: terminal.capsuleId ?? null,
          environment: terminal.environment ?? null,
          type: RUN_KIND_BACKUP,
          status: terminal.status,
          leaseToken: null,
          heartbeatAt: terminal.heartbeatAt ?? null,
          runJson: d1RunJsonPreservingAuthority(terminal),
          createdAt: String(terminal.createdAt),
        })
        .where(
          d1BackupRunSettlementWhere(
            input.expectedRunningRun,
            runRow.runJson,
            "running",
          ),
        ),
      // D1 batch has no per-statement row count. This final guard makes an
      // update miss (or malformed authority) abort and roll back a record
      // insert that preceded it.
      d1BackupTerminalGuardStmt(this.#orm, input),
    ];
    try {
      await this.#orm.batch(
        statements as [(typeof statements)[number], ...typeof statements],
      );
    } catch (error) {
      if (isD1BackupCommitGuardError(error)) {
        return { status: "conflict" };
      }
      throw error;
    }
    return {
      status: "committed",
      run: terminal,
      ...(input.record ? { record: input.record } : {}),
    };
  }

  async beginRestoreRun(
    run: Run,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<BeginRestoreRunResult> {
    ({ run, expectedWorkspaceManagementAuthority } = structuredClone({
      run,
      expectedWorkspaceManagementAuthority,
    }));
    if (
      run.type !== RUN_KIND_RESTORE ||
      (run.status !== "waiting_approval" && run.status !== "queued")
    ) {
      throw new TypeError(
        "Restore admission requires a new waiting or queued Restore",
      );
    }
    if (expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        run.workspaceId,
      );
    }
    assertD1AtomicCommitBatch(this.db, "beginRestoreRun");
    await this.#ensureSchema();
    // Existing immutable Restore creation is adoption-only. Probe before the
    // mutable Workspace guard so a retry remains readable during draining.
    const existingRaw = await this.#getRawRun<StoredRunRecord>(run.id);
    if (existingRaw !== undefined) {
      return isRestoreRunRecord(existingRaw) &&
          restoreRunCreationIdentityMatches(existingRaw, run)
        ? { status: "existing", run: publicStoredRun(existingRaw) }
        : { status: "conflict" };
    }
    if (expectedWorkspaceManagementAuthority === undefined) {
      throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
    }
    const persistedRun = storeRunManagementAuthority(
      run,
      expectedWorkspaceManagementAuthority,
    );
    const guard = d1WorkspaceManagementAdmissionGuardStmt(
      this.#orm,
      run.workspaceId,
      run.id,
      expectedWorkspaceManagementAuthority,
      true,
    );
    const insert = this.#orm
      .insert(schema.runs)
      .values({
        id: run.id,
        runGroupId: run.runGroupId ?? null,
        workspaceId: run.workspaceId,
        sourceId: run.sourceId ?? null,
        capsuleId: run.capsuleId ?? null,
        environment: run.environment ?? null,
        type: RUN_KIND_RESTORE,
        status: run.status,
        leaseToken: null,
        heartbeatAt: run.heartbeatAt ?? null,
        runJson: persistedRun as unknown,
        createdAt: String(run.createdAt),
      })
      .onConflictDoNothing({ target: schema.runs.id });
    try {
      const results = await this.#orm.batch([guard, insert]);
      if (changes(results[1] as D1Result) > 0) {
        return { status: "created", run: publicStoredRun(run) };
      }
    } catch (error) {
      if (isD1WorkspaceManagementGuardError(error)) {
        throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
      }
      throw error;
    }
    const current = await this.#getRawRun<StoredRunRecord>(run.id);
    return current && isRestoreRunRecord(current) &&
        restoreRunCreationIdentityMatches(current, run)
      ? { status: "existing", run: publicStoredRun(current) }
      : { status: "conflict" };
  }

  async getBackupRun(id: string): Promise<Run | undefined> {
    return await this.#getRun<Run>(id, [RUN_KIND_BACKUP, RUN_KIND_RESTORE]);
  }

  async getStateRecoveryRun(id: string): Promise<Run | undefined> {
    return await this.#getRun<Run>(id, ["state_recovery"]);
  }

  async listRunsByWorkspace(
    workspaceId: string,
    options: { readonly limit?: number } = {},
  ): Promise<readonly StoredRunRecord[]> {
    const limit = clampRunListLimit(options.limit);
    const rows = await this.#drizzleManyJson<StoredRunRecord>(
      schema.runs,
      schema.runs.runJson,
      {
        where: eq(schema.runs.workspaceId, workspaceId),
        orderBy: [desc(d1RunCreatedAtMillisOrder()), desc(schema.runs.id)],
        limit,
      },
    );
    return rows
      .map((row) => d1StoredRunFromD1Value(row))
      .filter(
        (row): row is StoredRunRecord => row !== undefined,
      )
      .map(publicStoredRun);
  }

  async listRunsByWorkspacePage(
    workspaceId: string,
    options: { readonly limit?: number; readonly after?: RunListPosition } = {},
    viewer?: AppListViewer,
  ): Promise<StoredRunListPage> {
    const limit = clampRunListLimit(options.limit);
    const createdAtMillis = d1RunCreatedAtMillisOrder();
    const idOrder = sql`${schema.runs.id} COLLATE BINARY`;
    const after = options.after;
    const visibleTo = await this.#appListViewer(viewer);
    const rows = await this.#drizzleManyJson<StoredRunRecord>(
      schema.runs,
      schema.runs.runJson,
      {
        where: and(
          eq(schema.runs.workspaceId, workspaceId),
          visibleTo ? sql`not ${d1RunHidden({
            capsuleId: sql`${schema.runs.capsuleId}`,
            sourceId: sql`${schema.runs.sourceId}`,
            json: sql`${schema.runs.runJson}`,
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
    );
    const decoded = rows
      .map((row) => d1StoredRunFromD1Value(row))
      .filter((row): row is StoredRunRecord => row !== undefined);
    return {
      rows: decoded.slice(0, limit).map(publicStoredRun),
      hasMore: decoded.length > limit,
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
    const createdAtMillis = d1RunCreatedAtMillisOrder();
    const idOrder = sql`${schema.runs.id} COLLATE BINARY`;
    const after = options.after;
    // Served by runs_installation_idx; the newest-first sort only spans this
    // one Capsule's rows.
    const rows = await this.#drizzleManyJson<StoredRunRecord>(
      schema.runs,
      schema.runs.runJson,
      {
        where: and(
          eq(schema.runs.capsuleId, capsuleId),
          eq(schema.runs.workspaceId, options.workspaceId),
          options.planRunId !== undefined
            ? inArray(schema.runs.type, ["apply", "destroy_apply"])
            : undefined,
          options.planRunId !== undefined
            ? eq(
                sql`json_extract(${schema.runs.runJson}, '$.planRunId')`,
                options.planRunId,
              )
            : undefined,
          options.kinds !== undefined
            ? inArray(schema.runs.type, [...options.kinds])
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
    const decoded = rows
      .map((row) => d1StoredRunFromD1Value(row))
      .filter((row): row is StoredRunRecord => row !== undefined);
    return {
      rows: decoded.slice(0, limit).map(publicStoredRun),
      hasMore: decoded.length > limit,
    };
  }

  async getCapsuleRuntimeSafety(
    capsuleId: string,
    options: { readonly excludeRunId?: string } = {},
  ): Promise<CapsuleRuntimeSafety | undefined> {
    const rows = await this.#drizzleManyJson<ApplyRun | Run>(
      schema.runs,
      schema.runs.runJson,
      {
        where: and(
          d1RuntimeSafetyCandidateWhere(capsuleId),
          options.excludeRunId
            ? ne(schema.runs.id, options.excludeRunId)
            : undefined,
        ),
        orderBy: [
          desc(d1RunRuntimeSafetyInFlightOrder()),
          desc(d1RunRuntimeSafetyEffectAtMillisOrder()),
          desc(d1RunRuntimeSafetyRiskOrder()),
          desc(schema.runs.id),
        ],
        limit: 1,
      },
    );
    return rows[0] ? capsuleRuntimeSafetyFromRun(rows[0]) : undefined;
  }

  async listRecoverableOpenTofuRuns(
    options: RecoverableOpenTofuRunListOptions,
  ): Promise<readonly StoredRunRecord[]> {
    const createdAt = d1RecoverableRunTimestampMillis(
      sql`${schema.runs.createdAt}`,
    );
    const finishedAt = d1RecoverableRunTimestampMillis(
      sql`json_extract(${schema.runs.runJson}, '$.finishedAt')`,
    );
    const updatedAt = d1RecoverableRunTimestampMillis(
      sql`json_extract(${schema.runs.runJson}, '$.updatedAt')`,
    );
    const startedAt = d1RecoverableRunTimestampMillis(
      sql`json_extract(${schema.runs.runJson}, '$.startedAt')`,
    );
    const committedAt = sql`COALESCE(${finishedAt}, ${updatedAt}, ${createdAt})`;
    const heartbeatAt = sql`CASE
      WHEN json_type(${schema.runs.runJson}, '$.heartbeatAt') IN (
        'integer',
        'real'
      ) THEN ${d1RecoverableRunTimestampMillis(
        sql`json_extract(${schema.runs.runJson}, '$.heartbeatAt')`,
      )}
      ELSE NULL
    END`;
    const runningReference = sql`COALESCE(
      ${heartbeatAt},
      ${startedAt},
      ${createdAt}
    )`;
    const dispatchableKinds = [
      RUN_KIND_PLAN,
      "destroy_plan",
      "drift_check",
      RUN_KIND_APPLY,
      "destroy_apply",
      RUN_KIND_SOURCE_SYNC,
      RUN_KIND_RESTORE,
    ] as const;
    const where = or(
      and(
        eq(schema.runs.status, "queued"),
        inArray(schema.runs.type, [...dispatchableKinds]),
        sql`${createdAt} > 0`,
        sql`${createdAt} <= ${options.staleQueuedBeforeMs}`,
      ),
      and(
        eq(schema.runs.status, "running"),
        inArray(schema.runs.type, [...dispatchableKinds]),
        sql`${createdAt} > 0`,
        sql`${runningReference} <= ${options.staleRunningBeforeMs}`,
      ),
      and(
        inArray(schema.runs.type, [RUN_KIND_APPLY, "destroy_apply"]),
        inArray(schema.runs.status, ["succeeded", "failed"]),
        d1RunBillingCapturePending(),
        sql`${committedAt} > 0`,
        sql`${committedAt} <= ${options.staleQueuedBeforeMs}`,
      ),
      and(
        inArray(schema.runs.type, [RUN_KIND_APPLY, "destroy_apply"]),
        inArray(schema.runs.status, ["succeeded", "failed"]),
        d1RunRunnerUsagePending(),
        sql`${committedAt} > 0`,
        sql`${committedAt} <= ${options.staleQueuedBeforeMs}`,
      ),
    );
    const limit = clampRecoverableOpenTofuRunListLimit(options.limit);
    if (options.sweep === true) {
      await this.#ensureSchema();
      const buildQuery = (
        cursor?: { readonly createdAt: string | number; readonly id: string },
        upper?: { readonly createdAt: string | number; readonly id: string },
        descending = false,
      ) => this.#orm
        .select({
          json: sql`${schema.runs.runJson}`.as("json"),
          sweepCreatedAt: sql`${createdAt}`.as("sweep_created_at"),
          sweepId: sql`${schema.runs.id}`.as("sweep_id"),
        })
        .from(schema.runs)
        .where(
          d1SweepKeysetWhere(
            where,
            createdAt,
            schema.runs.id,
            cursor,
            upper,
          ),
        )
        .orderBy(
          descending ? desc(createdAt) : asc(createdAt),
          descending ? desc(d1SweepIdOrder(schema.runs.id)) : asc(d1SweepIdOrder(schema.runs.id)),
        )
        .limit(descending ? 1 : limit)
        .toSQL();
      const emptyPage = this.#orm
        .select({
          json: sql`${schema.runs.runJson}`.as("json"),
          sweepCreatedAt: sql`${createdAt}`.as("sweep_created_at"),
          sweepId: sql`${schema.runs.id}`.as("sweep_id"),
        })
        .from(schema.runs)
        .where(sql`0 = 1`)
        .toSQL();
      const rows = await this.#reserveScheduledSweepPage({
        lane: "recoverable_runs",
        limit,
        buildAfter: (cursor, upper) => cursor && upper
          ? buildQuery(
              { ...cursor, createdAt: Number(cursor.createdAt) },
              { ...upper, createdAt: Number(upper.createdAt) },
            )
          : emptyPage,
        start: buildQuery(),
        upper: buildQuery(undefined, undefined, true),
        mapRow: (row) => d1StoredRunFromD1Value(row.json),
      });
      return rows
        .filter((row): row is StoredRunRecord => row !== undefined)
        .filter((row) => isRecoverableOpenTofuRunRecord(row, options))
        .map(publicStoredRun);
    }
    const rows = await this.#drizzleManyJson<StoredRunRecord>(
      schema.runs,
      schema.runs.runJson,
      {
        where,
        orderBy: [asc(createdAt), asc(schema.runs.id)],
        limit,
      },
    );
    // Keep the shared predicate as a fail-closed defense for legacy rows or
    // a future dialect drift; SQL performs the actual bound and ordering.
    return rows
      .map((row) => d1StoredRunFromD1Value(row))
      .filter(
        (row): row is StoredRunRecord =>
          row !== undefined && isRecoverableOpenTofuRunRecord(row, options),
      )
      .map(publicStoredRun);
  }

  async listPendingRuntimeSecretRetirementRuns(options: {
    readonly staleBeforeMs: number;
    readonly limit?: number;
  }): Promise<readonly ApplyRun[]> {
    const limit = clampRecoverableOpenTofuRunListLimit(options.limit);
    const lastAttempt = sql`COALESCE(
      CAST(json_extract(${schema.runs.runJson}, '$.updatedAt') AS INTEGER),
      CAST(json_extract(${schema.runs.runJson}, '$.finishedAt') AS INTEGER),
      ${d1RunCreatedAtMillisOrder()}
    )`;
    const rows = await this.#drizzleManyJson<StoredRunRecord>(
      schema.runs,
      schema.runs.runJson,
      {
        where: and(
          inArray(schema.runs.type, [RUN_KIND_APPLY, "destroy_apply"]),
          inArray(schema.runs.status, ["succeeded", "failed"]),
          d1RunRuntimeSecretRetirementPending(),
          sql`${lastAttempt} <= ${options.staleBeforeMs}`,
        ),
        orderBy: [asc(lastAttempt), asc(schema.runs.id)],
        limit,
      },
    );
    return rows
      .map((row) => d1StoredRunFromD1Value(row))
      .filter(
        (row): row is ApplyRun =>
          row !== undefined && isApplyRunRecord(row),
      )
      .map(publicStoredRun);
  }

  async claimPendingRuntimeSecretRetirementDispatch(
    input: RuntimeSecretRetirementDispatchClaimInput,
  ): Promise<boolean> {
    const observedStored = await this.#getRawRun<StoredRunRecord>(input.runId);
    const observed = observedStored && isApplyRunRecord(observedStored)
      ? observedStored
      : undefined;
    const claimed = observed
      ? runtimeSecretRetirementDispatchAttempt(observed, input)
      : undefined;
    if (!claimed) return false;
    const result = await this.#orm
      .update(schema.runs)
      .set({
        status: claimed.status,
        runJson: d1RunJsonPreservingAuthority(claimed),
      })
      .where(
        and(
          eq(schema.runs.id, input.runId),
          inArray(schema.runs.type, [RUN_KIND_APPLY, "destroy_apply"]),
          inArray(schema.runs.status, ["succeeded", "failed"]),
          // D1's serialized whole-row fence gives the same one-winner claim as
          // Postgres JSON equality and the synchronous memory adapter.
          eq(schema.runs.runJson, observed as unknown),
          d1RunRuntimeSecretRetirementPending(),
        ),
      )
      .run();
    return changes(result as D1Result) === 1;
  }

  async findSourceSyncRunForSnapshot(
    workspaceId: string,
    sourceId: string,
    snapshotId: string,
  ): Promise<SourceSyncRun | undefined> {
    await this.#ensureSchema();
    const runs = schema.runs;
    // Historical SourceSync rows may have an extra JSON string layer.
    const record = sql<string>`CASE WHEN json_valid(${runs.runJson}) = 1 THEN
      CASE json_type(${runs.runJson})
        WHEN 'object' THEN ${runs.runJson}
        WHEN 'text' THEN CASE WHEN json_valid(json_extract(${runs.runJson}, '$')) = 1
          THEN json_extract(${runs.runJson}, '$') END
      END
    END`;
    const rows = await this.#orm
      .select({ id: runs.id, json: record })
      .from(runs)
      .where(and(
        eq(runs.workspaceId, workspaceId),
        eq(runs.sourceId, sourceId),
        eq(runs.type, RUN_KIND_SOURCE_SYNC),
        eq(runs.status, "succeeded"),
        sql`json_extract(${record}, '$.snapshotId') = ${snapshotId}`,
        sql`json_type(${record}, '$.requestedSnapshotId') IS NULL`,
      ))
      .limit(2)
      .all();
    if (rows.length !== 1) return undefined;
    const [row] = rows;
    return readSourceSyncSnapshotProducer(
      parseD1JsonColumn(row.json),
      row.id,
      workspaceId,
      sourceId,
      snapshotId,
    );
  }

  async listSourceSyncRuns(
    sourceId: string,
  ): Promise<readonly SourceSyncRun[]> {
    const rows = await this.#drizzleManyJson<SourceSyncRun>(
      schema.runs,
      schema.runs.runJson,
      {
        where: and(
          eq(schema.runs.type, RUN_KIND_SOURCE_SYNC),
          eq(schema.runs.sourceId, sourceId),
        ),
        orderBy: [asc(schema.runs.createdAt), asc(schema.runs.id)],
      },
    );
    return rows
      .map((row) => d1StoredRunFromD1Value(row, true))
      .filter(
        (row): row is SourceSyncRun =>
          row !== undefined && isSourceSyncRunRecord(row),
      )
      .map(publicStoredRun);
  }

  // -- Artifact ledger (§30 artifacts) ---------------------------------------

  async putArtifactRecord(record: ArtifactRecord): Promise<ArtifactRecord> {
    await this.#drizzleUpsert(schema.artifacts, {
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
    await this.#ensureSchema();
    const rows = await this.#orm
      .select()
      .from(schema.artifacts)
      .where(eq(schema.artifacts.runId, runId))
      .orderBy(asc(schema.artifacts.createdAt), asc(schema.artifacts.id));
    return rows.map(artifactRecordFromRow);
  }

  // -- PlanRunInputs sidecar (internal; never projected) ----------------------

  async putPlanRunInputs(inputs: PlanRunInputs): Promise<void> {
    await this.#drizzleUpsert(
      schema.planRunInputs,
      {
        planRunId: inputs.planRunId,
        inputsJson: inputs,
      },
      {
        inputsJson: inputs,
      },
      schema.planRunInputs.planRunId,
    );
  }

  async getPlanRunInputs(
    planRunId: string,
  ): Promise<PlanRunInputs | undefined> {
    return await this.#drizzleFirstJson<PlanRunInputs>(
      schema.planRunInputs,
      schema.planRunInputs.inputsJson,
      eq(schema.planRunInputs.planRunId, planRunId),
    );
  }

  async deletePlanRunInputs(planRunId: string): Promise<void> {
    await this.#drizzleDelete(
      schema.planRunInputs,
      eq(schema.planRunInputs.planRunId, planRunId),
    );
  }

  // -- Workspace ------------------------------------------------------------------

  async putWorkspace(workspace: Workspace): Promise<Workspace> {
    await this.#drizzleUpsert(schema.workspaces, {
      id: workspace.id,
      handle: workspace.handle,
      recordJson: workspace,
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    });
    return workspace;
  }

  async createWorkspaceWithInitialOwner(workspace: Workspace, member: WorkspaceMember): Promise<Workspace | undefined> {
    validateWorkspaceInitialOwner(workspace, member);
    await this.#ensureSchema();
    const result = await this.#orm.batch([
      this.#orm.insert(schema.workspaces).values({ id: workspace.id, handle: workspace.handle, recordJson: workspace, createdAt: workspace.createdAt, updatedAt: workspace.updatedAt }).onConflictDoNothing(),
      this.#orm.insert(schema.workspaceMembers).select(this.#orm.select({
        id: sql<string>`${member.id}`.as("id"), workspaceId: sql<string>`${workspace.id}`.as("workspaceId"),
        accountId: sql<string>`${member.accountId}`.as("accountId"), status: sql<string>`'active'`.as("status"),
        recordJson: sql<WorkspaceMember>`${JSON.stringify(member)}`.as("recordJson"),
        createdAt: sql<string>`${member.createdAt}`.as("createdAt"), updatedAt: sql<string>`${member.updatedAt}`.as("updatedAt"),
      }).from(sql`(select 1) as initial_workspace_member_source`).where(sql`changes() = 1`)),
      this.#orm.select({ workspace: sql`${schema.workspaces.recordJson}`.as("workspace"), member: sql`${schema.workspaceMembers.recordJson}`.as("member") })
        .from(schema.workspaces).innerJoin(schema.workspaceMembers, and(
          eq(schema.workspaceMembers.workspaceId, schema.workspaces.id), eq(schema.workspaceMembers.accountId, workspace.ownerUserId),
          eq(schema.workspaceMembers.status, "active"),
          sql`json_extract(${schema.workspaceMembers.recordJson}, '$.id') = ${schema.workspaceMembers.id}`,
          sql`json_extract(${schema.workspaceMembers.recordJson}, '$.workspaceId') = ${schema.workspaceMembers.workspaceId}`,
          sql`json_extract(${schema.workspaceMembers.recordJson}, '$.accountId') = ${schema.workspaceMembers.accountId}`,
          sql`json_extract(${schema.workspaceMembers.recordJson}, '$.status') = ${schema.workspaceMembers.status}`,
          sql`json_extract(${schema.workspaceMembers.recordJson}, '$.createdAt') = ${schema.workspaceMembers.createdAt}`,
          sql`json_extract(${schema.workspaceMembers.recordJson}, '$.updatedAt') = ${schema.workspaceMembers.updatedAt}`,
        )).where(and(eq(schema.workspaces.handle, workspace.handle), eq(schema.workspaces.managementState, "active"))).limit(1),
    ]);
    const row = result[2][0];
    if (!row) return undefined;
    const current = parseD1WorkspaceRecord(row.workspace);
    const owner = jsonRecordFromD1Value(row.member) as unknown as WorkspaceMember;
    return sharedWorkspaceCreationAllowed(current, workspace, owner) ? current : undefined;
  }

  async deleteWorkspace(id: string, expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority): Promise<boolean> {
    if (expectedWorkspaceManagementAuthority === undefined) {
      return await this.#drizzleDelete(schema.workspaces, eq(schema.workspaces.id, id));
    }
    assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, id);
    await this.#ensureSchema();
    const result = await this.#orm.delete(schema.workspaces).where(and(
      eq(schema.workspaces.id, id),
      eq(schema.workspaces.managementState, "active"),
      eq(schema.workspaces.managementEpoch, expectedWorkspaceManagementAuthority.managementEpoch),
    )).run();
    if (changes(result as D1Result) > 0) return true;
    // This readback classifies a refused write; it never authorizes a retry.
    await this.#assertWorkspaceManagementAdmission(id, expectedWorkspaceManagementAuthority);
    return false;
  }

  async deleteWorkspaceExclusive(input: DeleteWorkspaceExclusiveInput): Promise<DeleteWorkspaceExclusiveResult> {
    const { expectedWorkspace, expectedWorkspaceManagementAuthority } = structuredClone(input);
    assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, expectedWorkspace.id);
    await this.#ensureSchema();
    const current = await this.getWorkspace(expectedWorkspace.id);
    if (current === undefined) return { status: "not_found" };
    try {
      await this.#assertWorkspaceManagementAdmission(expectedWorkspace.id, expectedWorkspaceManagementAuthority);
    } catch {
      return { status: "conflict" };
    }
    const blockers = await this.#workspaceDeleteBlockers(expectedWorkspace.id);
    if (blockers.length > 0) return { status: "blocked", blockers };
    const actor = input.expectedActor;
    if (input.requireCurrentMembership && (!actor || actor.workspaceId !== expectedWorkspace.id || !isCanonicalActiveWorkspaceOwner(actor))) return { status: "conflict" };
    // Delete the Workspace while the actor still exists, then remove its roster
    // only when that exact guarded delete succeeded in this atomic batch.
    const result = await this.#orm.batch([
      this.#orm.delete(schema.workspaces).where(and(
        eq(schema.workspaces.id, expectedWorkspace.id), eq(schema.workspaces.recordJson, expectedWorkspace),
        eq(schema.workspaces.managementState, "active"), eq(schema.workspaces.managementEpoch, expectedWorkspaceManagementAuthority.managementEpoch),
        input.requireCurrentMembership ? d1WorkspaceMemberSnapshotExists(this.#orm, actor!) : undefined,
        sql`not exists (select 1 from capsules where space_id = ${expectedWorkspace.id} and status <> 'destroyed')`,
        sql`not exists (select 1 from sources where space_id = ${expectedWorkspace.id})`,
        sql`not exists (select 1 from runs where space_id = ${expectedWorkspace.id} and status in ('queued', 'running'))`,
        sql`not exists (select 1 from usage_events where workspace_id = ${expectedWorkspace.id})`,
        sql`not exists (select 1 from backups where space_id = ${expectedWorkspace.id})`,
      )),
      this.#orm.delete(schema.workspaceMembers).where(and(
        eq(schema.workspaceMembers.workspaceId, expectedWorkspace.id), sql`changes() = 1`,
        sql`not exists (select 1 from workspaces where id = ${expectedWorkspace.id})`,
      )),
    ]);
    if (changes(result[0] as D1Result) > 0) return { status: "deleted" };
    const after = await this.getWorkspace(expectedWorkspace.id);
    if (after === undefined) return { status: "deleted" };
    const afterBlockers = await this.#workspaceDeleteBlockers(expectedWorkspace.id);
    if (afterBlockers.length > 0) return { status: "blocked", blockers: afterBlockers };
    try {
      await this.#assertWorkspaceManagementAdmission(expectedWorkspace.id, expectedWorkspaceManagementAuthority);
    } catch {
      return { status: "conflict" };
    }
    return { status: "conflict" };
  }

  async #workspaceDeleteBlockers(workspaceId: string): Promise<string[]> {
    const blockers: string[] = [];
    const capsules = await this.#orm.select({ id: schema.capsules.id })
      .from(schema.capsules)
      .where(and(eq(schema.capsules.workspaceId, workspaceId), ne(schema.capsules.status, "destroyed")))
      .limit(1);
    if (capsules.length > 0) blockers.push("capsule_exists");
    const sources = await this.#orm.select({ id: schema.sources.id })
      .from(schema.sources)
      .where(eq(schema.sources.workspaceId, workspaceId))
      .limit(1);
    if (sources.length > 0) blockers.push("source_exists");
    const runs = await this.#orm.select({ id: schema.runs.id })
      .from(schema.runs)
      .where(and(
        eq(schema.runs.workspaceId, workspaceId),
        or(eq(schema.runs.status, "queued"), eq(schema.runs.status, "running")),
      ))
      .limit(1);
    if (runs.length > 0) blockers.push("run_in_flight");
    const usage = await this.#orm.select({ id: schema.usageEvents.id })
      .from(schema.usageEvents)
      .where(eq(schema.usageEvents.workspaceId, workspaceId))
      .limit(1);
    if (usage.length > 0) blockers.push("usage_exists");
    const backups = await this.#orm.select({ id: schema.backups.id })
      .from(schema.backups)
      .where(eq(schema.backups.workspaceId, workspaceId))
      .limit(1);
    if (backups.length > 0) blockers.push("backup_exists");
    return blockers;
  }

  async replaceWorkspace(input: WorkspaceReplacementInput): Promise<boolean> {
    validateWorkspaceReplacement(input);
    return await this.#replaceWorkspace(input);
  }

  async replaceWorkspaceForAccount(input: WorkspaceAccountReplacementInput): Promise<boolean> {
    validateWorkspaceReplacement(input);
    if (!workspaceAccountReplacementAllowed(input)) return false;
    return await this.#replaceWorkspace(input,
      !input.requireCurrentMembership && input.expectedWorkspace.ownerUserId === input.actorAccountId
        ? undefined : d1WorkspaceMemberSnapshotExists(this.#orm, input.expectedActor!),
    );
  }

  async #replaceWorkspace(input: WorkspaceReplacementInput, actorGuard?: SQL): Promise<boolean> {
    const { workspace, expectedWorkspace, expectedWorkspaceManagementAuthority } = input;
    await this.#ensureSchema();
    // Admission and the observed public row belong to this UPDATE, not a
    // preceding read. A stopped/resumed writer cannot acquire a newer epoch.
    const result = await this.#orm.update(schema.workspaces)
      .set({ recordJson: workspace, updatedAt: workspace.updatedAt })
      .where(and(
        eq(schema.workspaces.id, workspace.id),
        eq(schema.workspaces.handle, expectedWorkspace.handle),
        eq(schema.workspaces.recordJson, expectedWorkspace),
        eq(schema.workspaces.managementState, "active"),
        eq(schema.workspaces.managementEpoch, expectedWorkspaceManagementAuthority.managementEpoch),
        actorGuard,
      )).run();
    if (changes(result as D1Result) > 0) return true;
    // Readback classifies a failed write only; it never authorizes a retry.
    assertWorkspaceManagementAdmission(
      await this.getWorkspaceManagement(workspace.id), workspace.id,
      expectedWorkspaceManagementAuthority,
    );
    return false;
  }

  async getWorkspaceManagement(
    workspaceId: string,
  ): Promise<WorkspaceManagement | undefined> {
    await this.#ensureSchema();
    const row = await this.#orm
      .select({
        managementState: schema.workspaces.managementState,
        managementEpoch: schema.workspaces.managementEpoch,
      })
      .from(schema.workspaces)
      .where(eq(schema.workspaces.id, workspaceId))
      .get();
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
    await this.#ensureSchema();
    const current = await this.getWorkspaceManagement(workspaceId);
    if (current === undefined) return { status: "not_found" };
    if (
      current.managementState === "active" &&
      current.managementEpoch === expected.managementEpoch &&
      current.managementEpoch >= Number.MAX_SAFE_INTEGER
    ) {
      throw new TypeError(
        `Workspace ${workspaceId} management epoch cannot advance safely`,
      );
    }
    const updated = await this.#orm
      .update(schema.workspaces)
      .set({
        managementState: "draining",
        managementEpoch: sql`${schema.workspaces.managementEpoch} + 1`,
      })
      .where(
        and(
          eq(schema.workspaces.id, workspaceId),
          eq(schema.workspaces.managementState, "active"),
          eq(schema.workspaces.managementEpoch, expected.managementEpoch),
        ),
      )
      .run();
    if (changes(updated as D1Result) > 0) {
      return {
        status: "started",
        management: {
          workspaceId,
          managementState: "draining",
          managementEpoch: expected.managementEpoch + 1,
        },
      };
    }
    const observed = await this.getWorkspaceManagement(workspaceId);
    if (observed === undefined) return { status: "not_found" };
    if (
      observed.managementState === "draining" &&
      observed.managementEpoch === expected.managementEpoch + 1
    ) {
      return { status: "existing", management: observed };
    }
    return { status: "conflict", management: observed };
  }

  async freezeWorkspaceManagementIfQuiescent(
    expectedInput: FreezeWorkspaceManagementExpectation,
  ): Promise<FreezeWorkspaceManagementResult> {
    const expected = structuredClone(expectedInput);
    assertWorkspaceFreezeExpectation(expected);
    await this.#ensureSchema();

    // This statement is the authority decision. There is deliberately no
    // pre-read: the exact draining fence and every all-Workspace blocker
    // predicate are evaluated by the same D1 write transaction. MATERIALIZED
    // projections are statement-local expression-depth fences, not observers.
    const updated = await this.db
      .prepare(
        `with
          freeze_expected(workspace_id, management_epoch) as materialized (
            values (?, ?)
          ),
          freeze_runs as materialized (
            select
              run.id,
              run.space_id,
              run.source_id,
              run.installation_id,
              run.environment,
              run.type,
              run.status,
              run.lease_token,
              run.heartbeat_at,
              run.run_json,
              run.created_at,
              ${D1_WORKSPACE_FREEZE_NORMALIZED_RUN_JSON_SQL} as freeze_json
            from runs as run
            join freeze_expected as expected
              on expected.workspace_id = run.space_id
          ),
          freeze_recovery_proofs as materialized (
            select
              recovery_run.id as run_id,
              recovery_run.space_id as workspace_id,
              recovery_run.installation_id as capsule_id,
              json_extract(
                case when json_valid(recovery_run.run_json) = 1
                  then recovery_run.run_json else '{}' end,
                '$.stateRecovery.failedApplyRunId'
              ) as failed_apply_run_id
            from runs as recovery_run
            where recovery_run.space_id = (
                    select workspace_id from freeze_expected
                  )
              and recovery_run.type = 'state_recovery'
              and ${d1WorkspaceFreezeStateRecoverySettledSql("recovery_run")}
          ),
          freeze_restore_state_pairs as materialized (
            ${D1_WORKSPACE_FREEZE_RESTORE_STATE_PAIRS_SQL}
          ),
          freeze_restore_lineage as materialized (
            ${D1_WORKSPACE_FREEZE_RESTORE_LINEAGE_SQL}
          ),
          freeze_run_blockers as materialized (
            select 1 as present
              from freeze_runs as run
             where (${D1_WORKSPACE_FREEZE_RUN_BLOCKER_SQL})
             limit 1
          ),
          freeze_interface_blockers as materialized (
            select 1 as present
              from capsule_interface_materialization_intents as intent
              join freeze_expected as expected
                on expected.workspace_id = intent.workspace_id
             where (${D1_WORKSPACE_FREEZE_INTERFACE_BLOCKER_SQL})
             limit 1
          ),
          freeze_git_blockers as materialized (
            select 1 as present
              from git_install_plans as git_plan
             where git_plan.workspace_id = (
                     select workspace_id from freeze_expected
                   )
               and (${SQLITE_GIT_INSTALL_PLAN_MANAGEMENT_BLOCKER_SQL})
             limit 1
          )
          update workspaces as workspace
            set management_state = 'frozen'
          where workspace.id = (
                  select workspace_id from freeze_expected
                )
            and workspace.management_state = 'draining'
            and workspace.management_epoch = (
                  select management_epoch from freeze_expected
                )
            and not exists (
              select 1 from freeze_run_blockers
            )
            and not exists (
              select 1 from freeze_interface_blockers
            )
            and not exists (
              select 1 from freeze_git_blockers
            )`,
      )
      .bind(expected.workspaceId, expected.managementEpoch)
      .run();
    if (changes(updated as D1Result) > 0) {
      return {
        status: "frozen",
        management: {
          workspaceId: expected.workspaceId,
          managementState: "frozen",
          managementEpoch: expected.managementEpoch,
        },
      };
    }

    // Readback classifies only the failed conditional mutation. It is never
    // used to authorize a second write or to replace the atomic blocker scan.
    const observed = await this.getWorkspaceManagement(expected.workspaceId);
    if (observed === undefined) return { status: "not_found" };
    if (observed.managementEpoch !== expected.managementEpoch) {
      return { status: "conflict", management: observed };
    }
    if (observed.managementState === "frozen") {
      return { status: "existing", management: observed };
    }
    if (observed.managementState === "draining") {
      return { status: "blocked", management: observed };
    }
    return { status: "conflict", management: observed };
  }

  async claimPersonalWorkspaceBootstrap(
    ownerUserId: string,
    candidate: Workspace,
    initialOwnerMember?: WorkspaceMember,
  ): Promise<Workspace | undefined> {
    if (initialOwnerMember) validatePersonalWorkspaceBootstrapOwnerMember(ownerUserId, candidate, initialOwnerMember);
    await this.#ensureSchema();
    const exactClaim = async (): Promise<Workspace | undefined> => {
      const row = await this.#orm
        .select({ value: schema.workspaces.recordJson })
        .from(schema.workspaces)
        .where(eq(schema.workspaces.personalBootstrapOwnerId, ownerUserId))
        .get();
      return row?.value as Workspace | undefined;
    };
    const existing = await exactClaim();
    if (existing) return existing;

    const adoptable = await this.#orm
      .select({ id: schema.workspaces.id })
      .from(schema.workspaces)
      .where(
        and(
          eq(schema.workspaces.ownerUserId, ownerUserId),
          eq(schema.workspaces.workspaceType, "personal"),
          isNull(schema.workspaces.personalBootstrapOwnerId),
        ),
      )
      .orderBy(asc(schema.workspaces.createdAt), asc(schema.workspaces.id))
      .limit(1)
      .get();
    if (adoptable !== undefined) {
      try {
        await this.#orm
          .update(schema.workspaces)
          .set({ personalBootstrapOwnerId: ownerUserId })
          .where(
            and(
              eq(schema.workspaces.id, adoptable.id),
              eq(schema.workspaces.ownerUserId, ownerUserId),
              eq(schema.workspaces.workspaceType, "personal"),
              isNull(schema.workspaces.personalBootstrapOwnerId),
            ),
          )
          .run();
      } catch (error) {
        const raced = await exactClaim();
        if (raced) return raced;
        throw error;
      }
      const adopted = await exactClaim();
      if (adopted) return adopted;
      throw new Error("personal Workspace bootstrap adoption did not persist");
    }

    const insertCandidate = this.#orm.insert(schema.workspaces).values({
        id: candidate.id,
        handle: candidate.handle,
        recordJson: candidate,
        createdAt: candidate.createdAt,
        updatedAt: candidate.updatedAt,
        personalBootstrapOwnerId: ownerUserId,
      }).onConflictDoNothing();
    if (initialOwnerMember) {
      // changes() refers to the immediately preceding statement in this
      // transaction. A conflicted candidate cannot install/repair an owner on
      // the winning or an existing Workspace. A member insert failure rolls
      // back the candidate too; never publish half an initial authority.
      await this.#orm.batch([
        insertCandidate,
        this.#orm.insert(schema.workspaceMembers).select(
          this.#orm.select({
            id: sql<string>`${initialOwnerMember.id}`.as("id"),
            workspaceId: sql<string>`${candidate.id}`.as("workspaceId"),
            accountId: sql<string>`${ownerUserId}`.as("accountId"),
            status: sql<string>`'active'`.as("status"),
            recordJson: sql<WorkspaceMember>`${JSON.stringify(initialOwnerMember)}`.as("recordJson"),
            createdAt: sql<string>`${initialOwnerMember.createdAt}`.as("createdAt"),
            updatedAt: sql<string>`${initialOwnerMember.updatedAt}`.as("updatedAt"),
          }).from(sql`(select 1) as personal_bootstrap_member_source`).where(sql`changes() = 1`),
        ),
      ]);
    } else {
      await insertCandidate.run();
    }
    return await exactClaim();
  }

  async getWorkspace(id: string): Promise<Workspace | undefined> {
    if (this.#schemaMode === "predeployed") {
      const row = await this.#readPredeployedWorkspace(id);
      return row.workspace_record === null ? undefined : parseD1WorkspaceRecord(row.workspace_record);
    }
    return await this.#drizzleFirstJson<Workspace>(
      schema.workspaces,
      schema.workspaces.recordJson,
      eq(schema.workspaces.id, id),
    );
  }

  async readWorkspaceMembership(
    workspaceId: string,
    accountId: string,
  ): Promise<{ readonly workspace: Workspace; readonly member: WorkspaceMember } | undefined> {
    if (this.#schemaMode !== "predeployed") {
      const workspace = await this.getWorkspace(workspaceId);
      if (!workspace) return undefined;
      const member = await this.getWorkspaceMember(workspaceId, accountId);
      return member ? { workspace, member } : undefined;
    }
    const row = await this.#readPredeployedWorkspace(workspaceId, accountId);
    if (row.workspace_record === null || row.member_record === null) return undefined;
    const workspace = parseD1WorkspaceRecord(row.workspace_record);
    const evidence = parseD1JsonObject(row.member_record, "member record");
    const member = workspaceMemberFromRow({
      id: evidence.id,
      workspaceId: evidence.workspaceId,
      accountId: evidence.accountId,
      status: evidence.status,
      recordJson: evidence.recordJson,
      createdAt: evidence.createdAt,
      updatedAt: evidence.updatedAt,
    }, { workspaceId, accountId });
    return { workspace, member };
  }

  async #readPredeployedWorkspace(id: string, accountId?: string): Promise<D1PredeployedWorkspaceRow> {
    const includeSchemaEvidence = !this.#predeployedSchemaVerified;
    const result = await this.db
      .prepare(
        `SELECT (
                  SELECT json_object(
                    'active', active,
                    'migration_bypass', migration_bypass,
                    'fence_id', fence_id,
                    'source_commit', source_commit,
                    'manifest_digest', manifest_digest,
                    'environment', environment,
                    'activated_at', activated_at,
                    'released_at', released_at,
                    'database_role', database_role,
                    'release_policy', release_policy,
                    'database_id', database_id,
                    'source_export_sha256', source_export_sha256,
                    'predecessor_fence_id', predecessor_fence_id,
                    'predecessor_source_commit', predecessor_source_commit,
                    'predecessor_manifest_digest', predecessor_manifest_digest
                  )
                  FROM _takosumi_control_schema_maintenance
                  WHERE singleton = 1
                ) AS maintenance_json,
                ${
                  includeSchemaEvidence
                    ? `(
                         SELECT json_group_array(json_object(
                           'cid', cid,
                           'name', name,
                           'type', type,
                           'notnull', "notnull",
                           'dflt_value', dflt_value,
                           'pk', pk
                         ))
                         FROM pragma_table_info('schema_migrations')
                       )`
                    : "NULL"
                } AS columns_json,
                ${
                  includeSchemaEvidence
                    ? `(
                         SELECT json_group_array(json_object(
                           'version', version,
                           'name', name,
                           'checksum', checksum,
                           'applied_at', applied_at
                         ))
                         FROM (
                           SELECT version, name, checksum, applied_at
                           FROM schema_migrations
                           ORDER BY version
                         ) AS ordered_migrations
                       )`
                    : "NULL"
                } AS migrations_json,
                ${includeSchemaEvidence ? D1_RUNTIME_STRUCTURE_PROJECTION : "NULL"} AS structures_json,
                (
                  SELECT record_json
                  FROM workspaces
                  WHERE id = ?
                  LIMIT 1
                ) AS workspace_record,
                ${accountId === undefined ? "NULL" : `(
                  SELECT json_object(
                    'id', id,
                    'workspaceId', workspace_id,
                    'accountId', account_id,
                    'status', status,
                    'recordJson', record_json,
                    'createdAt', created_at,
                    'updatedAt', updated_at
                  )
                  FROM workspace_members
                  WHERE workspace_id = ? AND account_id = ?
                  LIMIT 1
                )`} AS member_record`,
      )
      .bind(...(accountId === undefined ? [id] : [id, id, accountId]))
      .first<D1PredeployedWorkspaceRow>();
    if (!result) {
      throw new Error("D1 predeployed Workspace read evidence is incomplete");
    }
    await this.#acceptPredeployedReadinessEvidence(
      result,
      includeSchemaEvidence,
    );
    return result;
  }

  async listWorkspacesByIds(
    ids: readonly string[],
  ): Promise<readonly Workspace[]> {
    if (ids.length === 0) return [];
    const uniqueIds = [...new Set(ids)];
    const rows: Workspace[] = [];
    for (const idChunk of chunkD1InQueryValues(uniqueIds)) {
      rows.push(
        ...(await this.#drizzleManyJson<Workspace>(
          schema.workspaces,
          schema.workspaces.recordJson,
          {
            where: inArray(schema.workspaces.id, [...idChunk]),
          },
        )),
      );
    }
    const byId = new Map(rows.map((row) => [row.id, row] as const));
    return ids
      .map((id) => byId.get(id))
      .filter((row): row is Workspace => row !== undefined);
  }

  async getWorkspaceByHandle(handle: string): Promise<Workspace | undefined> {
    return await this.#drizzleFirstJson<Workspace>(
      schema.workspaces,
      schema.workspaces.recordJson,
      eq(schema.workspaces.handle, handle),
    );
  }

  async listWorkspaces(): Promise<readonly Workspace[]> {
    return await this.#drizzleManyJson<Workspace>(
      schema.workspaces,
      schema.workspaces.recordJson,
      {
        orderBy: [asc(schema.workspaces.createdAt), asc(schema.workspaces.id)],
      },
    );
  }

  async listWorkspacesPage(params: PageParams): Promise<Page<Workspace>> {
    const limit = clampPageLimit(params.limit);
    const cursor = decodeCursor(params.cursor);
    const rows = await this.#drizzleManyJson<Workspace>(
      schema.workspaces,
      schema.workspaces.recordJson,
      {
        ...(cursor
          ? {
              where: or(
                gt(schema.workspaces.createdAt, cursor.createdAt),
                and(
                  eq(schema.workspaces.createdAt, cursor.createdAt),
                  gt(schema.workspaces.id, cursor.id),
                ),
              ),
            }
          : {}),
        orderBy: [asc(schema.workspaces.createdAt), asc(schema.workspaces.id)],
        limit: limit + 1,
      },
    );
    return pageFromProbe(rows, limit);
  }

  async listWorkspacesByOwner(
    ownerUserId: string,
  ): Promise<readonly Workspace[]> {
    return await this.#drizzleManyJson<Workspace>(
      schema.workspaces,
      schema.workspaces.recordJson,
      {
        where: sql`${schema.workspaces.recordJson} ->> 'ownerUserId' = ${ownerUserId}`,
        orderBy: [asc(schema.workspaces.createdAt), asc(schema.workspaces.id)],
      },
    );
  }

  async putWorkspaceMember(member: WorkspaceMember): Promise<WorkspaceMember> {
    await this.#drizzleUpsert(
      schema.workspaceMembers,
      {
        id: member.id,
        workspaceId: member.workspaceId,
        accountId: member.accountId,
        status: member.status,
        recordJson: member,
        createdAt: member.createdAt,
        updatedAt: member.updatedAt,
      },
      {
        id: member.id,
        status: member.status,
        recordJson: member,
        createdAt: member.createdAt,
        updatedAt: member.updatedAt,
      },
      [schema.workspaceMembers.workspaceId, schema.workspaceMembers.accountId],
    );
    return member;
  }

  async mutateWorkspaceMember(input: WorkspaceMemberMutationInput): Promise<boolean> {
    validateWorkspaceMemberReplacement(input);
    if (!workspaceMemberMutationAllowed(input)) return false;
    return await this.#replaceWorkspaceMember(input, input.expectedActor);
  }

  async repairWorkspaceOwnerMember(input: WorkspaceOwnerMemberRepairInput): Promise<boolean> {
    validateWorkspaceOwnerMemberRepair(input);
    return await this.#replaceWorkspaceMember(input);
  }

  async #replaceWorkspaceMember(
    input: WorkspaceOwnerMemberRepairInput, expectedActor?: WorkspaceMember,
  ): Promise<boolean> {
    await this.#ensureSchema();
    const { member, expectedMember, expectedWorkspace, expectedWorkspaceManagementAuthority } = input;
    const workspace = this.#orm.select({ one: sql`1` }).from(schema.workspaces).where(and(
      eq(schema.workspaces.id, member.workspaceId),
      eq(schema.workspaces.handle, expectedWorkspace.handle),
      eq(schema.workspaces.recordJson, expectedWorkspace),
      eq(schema.workspaces.managementState, "active"),
      eq(schema.workspaces.managementEpoch, expectedWorkspaceManagementAuthority.managementEpoch),
    ));
    const occupied = this.#orm.select({ one: sql`1` }).from(schema.workspaceMembers).where(and(
      eq(schema.workspaceMembers.workspaceId, member.workspaceId),
      eq(schema.workspaceMembers.accountId, member.accountId),
    ));
    const otherOwner = this.#orm.select({ one: sql`1` }).from(schema.workspaceMembers).where(and(
      eq(schema.workspaceMembers.workspaceId, member.workspaceId),
      ne(schema.workspaceMembers.accountId, member.accountId),
      eq(schema.workspaceMembers.status, "active"),
      sql`length(${schema.workspaceMembers.id}) > 0`,
      sql`json_extract(${schema.workspaceMembers.recordJson}, '$.id') = ${schema.workspaceMembers.id}`,
      sql`json_extract(${schema.workspaceMembers.recordJson}, '$.workspaceId') = ${member.workspaceId}`,
      sql`json_extract(${schema.workspaceMembers.recordJson}, '$.accountId') = ${schema.workspaceMembers.accountId}`,
      sql`json_extract(${schema.workspaceMembers.recordJson}, '$.status') = 'active'`,
      sql`json_extract(${schema.workspaceMembers.recordJson}, '$.createdAt') = ${schema.workspaceMembers.createdAt}`,
      sql`json_extract(${schema.workspaceMembers.recordJson}, '$.updatedAt') = ${schema.workspaceMembers.updatedAt}`,
      sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${schema.workspaceMembers.createdAt}) = ${schema.workspaceMembers.createdAt}`,
      sql`strftime('%Y-%m-%dT%H:%M:%fZ', ${schema.workspaceMembers.updatedAt}) = ${schema.workspaceMembers.updatedAt}`,
      sql`json_type(${schema.workspaceMembers.recordJson}, '$.roles') = 'array'`,
      sql`not exists (select 1 from json_each(${schema.workspaceMembers.recordJson}, '$.roles') where type <> 'text' or value not in ('owner', 'admin', 'member', 'viewer'))`,
      sql`(select count(*) = count(distinct value) from json_each(${schema.workspaceMembers.recordJson}, '$.roles'))`,
      sql`exists (select 1 from json_each(${schema.workspaceMembers.recordJson}, '$.roles') where value = 'owner')`,
    ));
    // The SELECT predicates and target upsert are one SQL statement, including
    // actor revocation, exact target/absence, and the last-owner invariant.
    const result = await this.#orm.insert(schema.workspaceMembers).select(
      this.#orm.select({
        id: sql<string>`${member.id}`.as("id"),
        workspaceId: sql<string>`${member.workspaceId}`.as("workspaceId"),
        accountId: sql<string>`${member.accountId}`.as("accountId"),
        status: sql<string>`${member.status}`.as("status"),
        recordJson: sql<WorkspaceMember>`${JSON.stringify(member)}`.as("recordJson"),
        createdAt: sql<string>`${member.createdAt}`.as("createdAt"),
        updatedAt: sql<string>`${member.updatedAt}`.as("updatedAt"),
      }).from(sql`(select 1) as workspace_member_guard_source`).where(and(
        exists(workspace),
        expectedMember ? d1WorkspaceMemberSnapshotExists(this.#orm, expectedMember) : notExists(occupied),
        expectedActor ? d1WorkspaceMemberSnapshotExists(this.#orm, expectedActor) : undefined,
        workspaceMemberMutationDropsOwner(input) ? exists(otherOwner) : undefined,
      )),
    ).onConflictDoUpdate({
      target: [schema.workspaceMembers.workspaceId, schema.workspaceMembers.accountId],
      set: { status: member.status, recordJson: member, updatedAt: member.updatedAt },
    }).run();
    if (changes(result as D1Result) > 0) return true;
    assertWorkspaceManagementAdmission(
      await this.getWorkspaceManagement(member.workspaceId), member.workspaceId,
      expectedWorkspaceManagementAuthority,
    );
    return false;
  }

  async getWorkspaceMember(
    workspaceId: string,
    accountId: string,
  ): Promise<WorkspaceMember | undefined> {
    // The exact same question the bounded PAT authority reader asks, decoded by
    // the exact same authority: a row whose indexed identity and record_json
    // disagree is corruption, and a membership decision taken from it is not
    // one anybody can defend. Selecting the identity columns alongside the
    // record is what makes that check possible here.
    const row = await this.#drizzleFirst(
      schema.workspaceMembers,
      {
        id: schema.workspaceMembers.id,
        workspaceId: schema.workspaceMembers.workspaceId,
        accountId: schema.workspaceMembers.accountId,
        status: schema.workspaceMembers.status,
        recordJson: schema.workspaceMembers.recordJson,
        createdAt: schema.workspaceMembers.createdAt,
        updatedAt: schema.workspaceMembers.updatedAt,
      },
      and(
        eq(schema.workspaceMembers.workspaceId, workspaceId),
        eq(schema.workspaceMembers.accountId, accountId),
      ),
    );
    if (!row) return undefined;
    return workspaceMemberFromRow(row, { workspaceId, accountId });
  }

  async getWorkspaceBillingBindingIntent(workspaceId: string): Promise<StoredWorkspaceBillingBindingIntent | undefined> {
    await this.#ensureSchema();
    await ensureWorkspaceBillingD1SchemaReady(this.db);
    const row = await this.#orm.select().from(schema.workspaceBillingIntents).where(eq(schema.workspaceBillingIntents.workspaceId, workspaceId)).get();
    return row ? this.#decodeWorkspaceBillingIntent(row) : undefined;
  }

  async getWorkspaceBillingBinding(workspaceId: string): Promise<WorkspaceBillingBinding | undefined> {
    await this.#ensureSchema();
    await ensureWorkspaceBillingD1SchemaReady(this.db);
    const row = await this.#orm.select().from(schema.workspaceBillingBindings).where(eq(schema.workspaceBillingBindings.workspaceId, workspaceId)).get();
    return row ? this.#decodeWorkspaceBillingBinding(row) : undefined;
  }

  async readWorkspaceBillingBindingRecords(workspaceId: string): Promise<{
    readonly intent?: StoredWorkspaceBillingBindingIntent;
    readonly binding?: WorkspaceBillingBinding;
  }> {
    await this.#ensureSchema();
    await ensureWorkspaceBillingD1SchemaReady(this.db);
    // Anchor both lookups on the requested ID so an orphan acknowledgement
    // is visible to the domain's consistency check.
    const row = await this.#orm
      .select({
        intent: getTableColumns(schema.workspaceBillingIntents),
        binding: getTableColumns(schema.workspaceBillingBindings),
      })
      .from(sql`(select ${workspaceId} as workspace_id) as requested`)
      .leftJoin(schema.workspaceBillingIntents, sql`${schema.workspaceBillingIntents.workspaceId} = requested.workspace_id`)
      .leftJoin(schema.workspaceBillingBindings, sql`${schema.workspaceBillingBindings.workspaceId} = requested.workspace_id`)
      .get();
    if (!row) throw new TypeError("Workspace billing records read returned no row");
    return {
      ...(row.intent ? { intent: this.#decodeWorkspaceBillingIntent(row.intent) } : {}),
      ...(row.binding ? { binding: this.#decodeWorkspaceBillingBinding(row.binding) } : {}),
    };
  }

  #decodeWorkspaceBillingIntent(row: typeof schema.workspaceBillingIntents.$inferSelect): StoredWorkspaceBillingBindingIntent {
    const record = row.recordJson as StoredWorkspaceBillingBindingIntent;
    assertWorkspaceBillingIntent(record);
    if (record.workspaceId !== row.workspaceId || record.intentId !== row.intentId || record.billingAuthority !== row.billingAuthority ||
      record.workspaceRef !== row.workspaceRef || record.createdAt !== row.createdAt) throw new TypeError("Workspace billing intent columns disagree");
    return structuredClone(record);
  }

  #decodeWorkspaceBillingBinding(row: typeof schema.workspaceBillingBindings.$inferSelect): WorkspaceBillingBinding {
    const record = row.recordJson as WorkspaceBillingBinding;
    assertWorkspaceBillingBindingRecord(record);
    if (record.workspaceId !== row.workspaceId || record.intentId !== row.intentId || record.billingAuthority !== row.billingAuthority ||
      record.workspaceRef !== row.workspaceRef || record.organizationRef !== row.organizationRef || record.boundAt !== row.boundAt) throw new TypeError("Workspace billing binding columns disagree");
    return structuredClone(record);
  }

  #workspaceBillingAuthorityGuard(intent: StoredWorkspaceBillingBindingIntent): SQL {
    return and(exists(this.#orm.select({ one: sql`1` }).from(schema.workspaces).where(and(
      eq(schema.workspaces.id, intent.workspaceId), eq(schema.workspaces.recordJson, intent.originalWorkspace),
      eq(schema.workspaces.managementState, "active"), eq(schema.workspaces.managementEpoch, intent.originalAuthority.managementEpoch),
    ))), d1WorkspaceMemberSnapshotExists(this.#orm, intent.originalActor))!;
  }

  /** Validate the winner's original authority in the same batch, even if another replica just prepared it. */
  #persistedWorkspaceBillingAuthorityGuard(): SQL {
    const record = schema.workspaceBillingIntents.recordJson;
    const workspace = schema.workspaces;
    const member = schema.workspaceMembers;
    return sql`exists (select 1 from ${workspace} where ${workspace.id} = ${schema.workspaceBillingIntents.workspaceId}
      and ${workspace.recordJson} = json_extract(${record}, '$.originalWorkspace')
      and ${workspace.managementState} = 'active'
      and ${workspace.managementEpoch} = json_extract(${record}, '$.originalAuthority.managementEpoch'))
      and exists (select 1 from ${member} where ${member.workspaceId} = ${schema.workspaceBillingIntents.workspaceId}
        and ${member.accountId} = json_extract(${record}, '$.actorAccountId')
        and ${member.status} = 'active'
        and ${member.id} = json_extract(${record}, '$.originalActor.id')
        and ${member.createdAt} = json_extract(${record}, '$.originalActor.createdAt')
        and ${member.updatedAt} = json_extract(${record}, '$.originalActor.updatedAt')
        and json_extract(${member.recordJson}, '$.id') = json_extract(${record}, '$.originalActor.id')
        and json_extract(${member.recordJson}, '$.workspaceId') = ${schema.workspaceBillingIntents.workspaceId}
        and json_extract(${member.recordJson}, '$.accountId') = ${member.accountId}
        and json_extract(${member.recordJson}, '$.status') = 'active'
        and json_extract(${member.recordJson}, '$.roles') = json_extract(${record}, '$.originalActor.roles')
        and json_extract(${member.recordJson}, '$.createdAt') = ${member.createdAt}
        and json_extract(${member.recordJson}, '$.updatedAt') = ${member.updatedAt})`;
  }

  async prepareWorkspaceBillingBinding(intent: StoredWorkspaceBillingBindingIntent): Promise<WorkspaceBillingBindingMutationResult<StoredWorkspaceBillingBindingIntent>> {
    intent = structuredClone(intent);
    assertWorkspaceBillingIntent(intent);
    await this.#ensureSchema();
    await ensureWorkspaceBillingD1SchemaReady(this.db);
    const authority = this.#workspaceBillingAuthorityGuard(intent);
    const insert = this.#orm.insert(schema.workspaceBillingIntents).select(this.#orm.select({
      workspaceId: sql<string>`${intent.workspaceId}`.as("workspaceId"), intentId: sql<string>`${intent.intentId}`.as("intentId"),
      billingAuthority: sql<string>`${intent.billingAuthority}`.as("billingAuthority"), workspaceRef: sql<string>`${intent.workspaceRef}`.as("workspaceRef"),
      recordJson: sql<StoredWorkspaceBillingBindingIntent>`${JSON.stringify(intent)}`.as("recordJson"), createdAt: sql<string>`${intent.createdAt}`.as("createdAt"),
    }).from(sql`(select 1) as workspace_billing_prepare_source`).where(authority)).onConflictDoNothing();
    const read = this.#orm.select().from(schema.workspaceBillingIntents).where(and(
      eq(schema.workspaceBillingIntents.workspaceId, intent.workspaceId), authority, this.#persistedWorkspaceBillingAuthorityGuard(),
    ));
    const [inserted, rows] = await this.#orm.batch([insert, read]);
    if (rows[0]) {
      const record = this.#decodeWorkspaceBillingIntent(rows[0]);
      if (!workspaceBillingPreparationMatches(record, intent)) return { status: "conflict" };
      return { status: changes(inserted as D1Result) ? "created" : "existing", record };
    }
    // Readback is classification only. No refreshed authority is used to
    // retry the write or manufacture another intent after a refused prepare.
    const existing = await this.getWorkspaceBillingBindingIntent(intent.workspaceId);
    return existing && !workspaceBillingPreparationMatches(existing, intent) ? { status: "conflict" } : { status: "refused" };
  }

  async claimWorkspaceBillingBinding(input: WorkspaceBillingBindingClaimInput): Promise<WorkspaceBillingBindingMutationResult<WorkspaceBillingBinding>> {
    input = structuredClone(input);
    assertWorkspaceBillingClaim(input);
    await this.#ensureSchema();
    await ensureWorkspaceBillingD1SchemaReady(this.db);
    const { expectedIntent: intent, binding } = input;
    const intentGuard = exists(this.#orm.select({ one: sql`1` }).from(schema.workspaceBillingIntents).where(and(
      eq(schema.workspaceBillingIntents.workspaceId, intent.workspaceId), eq(schema.workspaceBillingIntents.intentId, intent.intentId),
      eq(schema.workspaceBillingIntents.recordJson, intent), this.#persistedWorkspaceBillingAuthorityGuard(),
    )));
    const authority = and(this.#workspaceBillingAuthorityGuard(intent), intentGuard)!;
    const insert = this.#orm.insert(schema.workspaceBillingBindings).select(this.#orm.select({
      workspaceId: sql<string>`${binding.workspaceId}`.as("workspaceId"), intentId: sql<string>`${binding.intentId}`.as("intentId"),
      billingAuthority: sql<string>`${binding.billingAuthority}`.as("billingAuthority"), workspaceRef: sql<string>`${binding.workspaceRef}`.as("workspaceRef"),
      organizationRef: sql<string>`${binding.organizationRef}`.as("organizationRef"), recordJson: sql<WorkspaceBillingBinding>`${JSON.stringify(binding)}`.as("recordJson"),
      boundAt: sql<string>`${binding.boundAt}`.as("boundAt"),
    }).from(sql`(select 1) as workspace_billing_claim_source`).where(authority)).onConflictDoNothing();
    const read = this.#orm.select().from(schema.workspaceBillingBindings).where(and(eq(schema.workspaceBillingBindings.workspaceId, binding.workspaceId), authority));
    const [inserted, rows] = await this.#orm.batch([insert, read]);
    if (rows[0]) {
      const record = this.#decodeWorkspaceBillingBinding(rows[0]);
      return workspaceBillingBindingMatches(record, binding)
        ? { status: changes(inserted as D1Result) ? "created" : "existing", record }
        : { status: "conflict" };
    }
    const existing = await this.getWorkspaceBillingBinding(binding.workspaceId);
    return existing && !workspaceBillingBindingMatches(existing, binding) ? { status: "conflict" } : { status: "refused" };
  }

  async captureIdentityReconciliationInventory(accountIds: readonly string[]): Promise<ControlIdentityInventory> {
    const roots = [...new Set(accountIds)].sort();
    if (roots.some((id) => typeof id !== "string" || !id)) throw new TypeError("Identity inventory roots are invalid");
    if (roots.length > IDENTITY_INVENTORY_LIMIT) return { accountIds: roots.slice(0, IDENTITY_INVENTORY_LIMIT + 1), workspaces: [], members: [], bindings: [], principalReferences: [], overflow: true };
    await this.#ensureSchema();
    await ensureIdentityReconciliationD1SchemaReady(this.db);
    const row = await this.db.prepare(D1_IDENTITY_INVENTORY_CAPTURE_SQL)
      .bind(JSON.stringify({ expectedInventory: { accountIds: roots } }))
      .first<D1IdentityInventoryRow>();
    if (!row) throw new TypeError("Identity inventory census is absent");
    return decodeD1IdentityInventory(roots, row);
  }

  async getIdentityReconciliationOperation(operationId: string): Promise<StoredIdentityReconciliationOperation | undefined> {
    await this.#ensureSchema();
    await ensureIdentityReconciliationD1SchemaReady(this.db);
    const row = await this.db.prepare("select * from identity_reconciliation_operations where operation_id = ?")
      .bind(operationId).first<D1IdentityOperationRow>();
    return row ? decodeD1IdentityOperation(row) : undefined;
  }

  async listIdentityReconciliationEvents(operationId: string): Promise<readonly IdentityReconciliationEvent[]> {
    await this.#ensureSchema();
    await ensureIdentityReconciliationD1SchemaReady(this.db);
    const result = await this.db.prepare("select * from identity_reconciliation_events where operation_id = ? order by revision")
      .bind(operationId).all<D1IdentityEventRow>();
    return (result.results ?? []).map(decodeD1IdentityEvent);
  }

  async commitIdentityReconciliation(input: CommitIdentityReconciliationInput): Promise<boolean> {
    input = structuredClone(input);
    validateIdentityCommit(input);
    const inventory = normalizeIdentityInventory(input.expectedInventory);
    if (inventory.accountIds.length > IDENTITY_INVENTORY_LIMIT ||
      [inventory.workspaces, inventory.members, inventory.bindings, inventory.principalReferences].some((rows) => rows.length > IDENTITY_INVENTORY_LIMIT)) return false;
    const envelope = JSON.stringify({ ...input, expectedInventory: inventory });
    if (new TextEncoder().encode(envelope).byteLength > D1_SOURCE_SYNC_SETTLEMENT_ENVELOPE_MAX_BYTES) throw new TypeError("Identity reconciliation envelope exceeds D1 capacity");
    await this.#ensureSchema();
    await ensureIdentityReconciliationD1SchemaReady(this.db);
    const statements = [this.db.prepare(input.expected ? D1_IDENTITY_OPERATION_UPDATE_SQL : D1_IDENTITY_OPERATION_INSERT_SQL).bind(envelope)];
    if (input.memberChange) statements.push(this.db.prepare(input.memberChange.before ? D1_IDENTITY_MEMBER_RESTORE_SQL : D1_IDENTITY_MEMBER_INSERT_SQL).bind(envelope));
    statements.push(this.db.prepare(D1_IDENTITY_EVENT_INSERT_SQL).bind(envelope));
    const eventIndex = statements.length - 1;
    statements.push(this.db.prepare(D1_IDENTITY_COMMIT_ASSERT_SQL).bind(envelope));
    try {
      // A fresh, globally unique mutation ticket is written first. Every later
      // statement consumes the immediately preceding successful write AND that
      // exact ticket. A constraint abort rolls the complete native batch back.
      const results = await this.db.batch(statements);
      return changes(results[0]!) === 1 && changes(results[eventIndex]!) === 1;
    } catch (error) {
      if (error instanceof Error && /(?:UNIQUE|PRIMARY KEY|NOT NULL) constraint failed: (?:identity_reconciliation_|workspace_members\.)/iu.test(error.message)) return false;
      throw error;
    }
  }

  async listWorkspaceMembers(
    workspaceId: string,
  ): Promise<readonly WorkspaceMember[]> {
    return await this.#drizzleManyJson<WorkspaceMember>(
      schema.workspaceMembers,
      schema.workspaceMembers.recordJson,
      {
        where: eq(schema.workspaceMembers.workspaceId, workspaceId),
        orderBy: [
          asc(schema.workspaceMembers.createdAt),
          asc(schema.workspaceMembers.id),
        ],
      },
    );
  }

  async listWorkspaceMembersByAccount(
    accountId: string,
  ): Promise<readonly WorkspaceMember[]> {
    return await this.#drizzleManyJson<WorkspaceMember>(
      schema.workspaceMembers,
      schema.workspaceMembers.recordJson,
      {
        where: eq(schema.workspaceMembers.accountId, accountId),
        orderBy: [
          asc(schema.workspaceMembers.createdAt),
          asc(schema.workspaceMembers.id),
        ],
      },
    );
  }

  async listWorkspacesForAccountPage(
    accountId: string,
    params: AccountWorkspaceListParams,
  ): Promise<AccountWorkspacePage> {
    if (this.#schemaMode === "predeployed") {
      return await this.#listPredeployedWorkspacesForAccountPage(
        accountId,
        params,
      );
    }
    await this.#ensureSchema();
    const includeArchived = params.includeArchived === true;
    const order = params.order ?? "created_asc";
    const limit = clampPageLimit(params.limit);
    const baseFilter = and(
      eq(schema.workspaceMembers.accountId, accountId),
      eq(schema.workspaceMembers.status, "active"),
      includeArchived
        ? undefined
        : sql`COALESCE(json_extract(${schema.workspaces.recordJson}, '$.archivedAt'), '') = ''`,
    );
    const total =
      params.includeTotal === false
        ? undefined
        : Number(
            (
              await this.#orm
                .select({ total: sql<number>`count(*)` })
                .from(schema.workspaceMembers)
                .innerJoin(
                  schema.workspaces,
                  eq(schema.workspaces.id, schema.workspaceMembers.workspaceId),
                )
                .where(baseFilter)
            )[0]?.total ?? 0,
          );
    const cursor = decodeCursor(params.cursor);
    const pageFilter =
      order === "updated_desc"
        ? d1WorkspaceUpdatedDescKeysetWhere(baseFilter, cursor)
        : d1KeysetWhere(
            baseFilter,
            schema.workspaces.createdAt,
            schema.workspaces.id,
            cursor,
          );
    const query = this.#orm
      .select({ value: schema.workspaces.recordJson })
      .from(schema.workspaceMembers)
      .innerJoin(
        schema.workspaces,
        eq(schema.workspaces.id, schema.workspaceMembers.workspaceId),
      )
      .where(pageFilter)
      .$dynamic();
    const ordered =
      order === "updated_desc"
        ? query.orderBy(
            desc(schema.workspaces.updatedAt),
            asc(schema.workspaces.id),
          )
        : query.orderBy(
            asc(schema.workspaces.createdAt),
            asc(schema.workspaces.id),
          );
    const workspaces = (await ordered.limit(limit + 1)).map(
      (row) => row.value as Workspace,
    );
    const page = pageFromProbeBy(workspaces, limit, (workspace) => ({
      createdAt:
        order === "updated_desc" ? workspace.updatedAt : workspace.createdAt,
      id: workspace.id,
    }));
    return { ...page, ...(total === undefined ? {} : { total }) };
  }

  async #listPredeployedWorkspacesForAccountPage(
    accountId: string,
    params: AccountWorkspaceListParams,
  ): Promise<AccountWorkspacePage> {
    const includeArchived = params.includeArchived === true;
    const order = params.order ?? "created_asc";
    const limit = clampPageLimit(params.limit);
    const cursor = decodeCursor(params.cursor);
    const baseFilter = ["m.account_id = ?", "m.status = ?"];
    const baseValues: unknown[] = [accountId, "active"];
    if (!includeArchived) {
      baseFilter.push(
        "COALESCE(json_extract(w.record_json, '$.archivedAt'), '') = ''",
      );
    }
    const cursorFilter: string[] = [];
    const cursorValues: unknown[] = [];
    if (cursor) {
      if (order === "updated_desc") {
        cursorFilter.push(
          "(sort_key < ? OR (sort_key = ? AND workspace_id > ?))",
        );
      } else {
        cursorFilter.push(
          "(sort_key > ? OR (sort_key = ? AND workspace_id > ?))",
        );
      }
      cursorValues.push(cursor.createdAt, cursor.createdAt, cursor.id);
    }
    const from =
      "workspace_members m INNER JOIN workspaces w ON w.id = m.workspace_id";
    const includeTotal = params.includeTotal !== false;
    const sortColumn =
      order === "updated_desc" ? "w.updated_at" : "w.created_at";
    const sortDirection = order === "updated_desc" ? "DESC" : "ASC";
    const includeSchemaEvidence = !this.#predeployedSchemaVerified;
    const columnsProjection = includeSchemaEvidence
      ? `(
           SELECT json_group_array(json_object(
             'cid', cid,
             'name', name,
             'type', type,
             'notnull', "notnull",
             'dflt_value', dflt_value,
             'pk', pk
           ))
           FROM pragma_table_info('schema_migrations')
         )`
      : "NULL";
    const migrationsProjection = includeSchemaEvidence
      ? `(
           SELECT json_group_array(json_object(
             'version', version,
             'name', name,
             'checksum', checksum,
             'applied_at', applied_at
           ))
           FROM (
             SELECT version, name, checksum, applied_at
             FROM schema_migrations
             ORDER BY version
           ) AS ordered_migrations
         )`
      : "NULL";
    const result = await this.db
      .prepare(
        `WITH base AS (
           SELECT w.record_json AS workspace_record,
                  ${sortColumn} AS sort_key,
                  w.id AS workspace_id
           FROM ${from}
           WHERE ${baseFilter.join(" AND ")}
         ),
         filtered AS (
           SELECT workspace_record, sort_key, workspace_id
           FROM base
           ${cursorFilter.length > 0 ? `WHERE ${cursorFilter.join(" AND ")}` : ""}
         ),
         page AS (
           SELECT workspace_record, sort_key, workspace_id
           FROM filtered
           ORDER BY sort_key ${sortDirection}, workspace_id ASC
           LIMIT ?
         )
         SELECT 0 AS row_kind,
                (
                  SELECT json_object(
                    'active', active,
                    'migration_bypass', migration_bypass,
                    'fence_id', fence_id,
                    'source_commit', source_commit,
                    'manifest_digest', manifest_digest,
                    'environment', environment,
                    'activated_at', activated_at,
                    'released_at', released_at,
                    'database_role', database_role,
                    'release_policy', release_policy,
                    'database_id', database_id,
                    'source_export_sha256', source_export_sha256,
                    'predecessor_fence_id', predecessor_fence_id,
                    'predecessor_source_commit', predecessor_source_commit,
                    'predecessor_manifest_digest', predecessor_manifest_digest
                  )
                  FROM _takosumi_control_schema_maintenance
                  WHERE singleton = 1
                ) AS maintenance_json,
                ${columnsProjection} AS columns_json,
                ${migrationsProjection} AS migrations_json,
                ${includeSchemaEvidence ? D1_RUNTIME_STRUCTURE_PROJECTION : "NULL"} AS structures_json,
                ${
                  includeTotal ? "(SELECT count(*) FROM base)" : "NULL"
                } AS total,
                NULL AS workspace_record,
                NULL AS sort_key,
                NULL AS workspace_id
         UNION ALL
         SELECT 1 AS row_kind,
                NULL AS maintenance_json,
                NULL AS columns_json,
                NULL AS migrations_json,
                NULL AS structures_json,
                NULL AS total,
                workspace_record,
                sort_key,
                workspace_id
         FROM page
         ORDER BY row_kind ASC, sort_key ${sortDirection}, workspace_id ASC`,
      )
      .bind(...baseValues, ...cursorValues, limit + 1)
      .all<D1PredeployedWorkspacePageRow>();

    // One SQL statement returns one readiness row followed by the ordered page.
    // Application rows stay unusable until the exact singleton and migration
    // evidence from that same read snapshot pass the fail-closed validators.
    const rows = result.results ?? [];
    const readiness = rows[0];
    if (
      !readiness ||
      Number(readiness.row_kind) !== 0 ||
      rows.slice(1).some((row) => Number(row.row_kind) !== 1)
    ) {
      throw new Error("D1 predeployed Workspace read evidence is incomplete");
    }
    await this.#acceptPredeployedReadinessEvidence(
      readiness,
      includeSchemaEvidence,
    );

    const workspaces = rows
      .slice(1)
      .map((row) => parseD1WorkspaceRecord(row.workspace_record));
    const page = pageFromProbeBy(workspaces, limit, (workspace) => ({
      createdAt:
        order === "updated_desc" ? workspace.updatedAt : workspace.createdAt,
      id: workspace.id,
    }));
    const total = includeTotal ? Number(readiness.total) : undefined;
    if (total !== undefined && (!Number.isSafeInteger(total) || total < 0)) {
      throw new Error("D1 predeployed Workspace total is invalid");
    }
    return { ...page, ...(total === undefined ? {} : { total }) };
  }

  async #acceptPredeployedReadinessEvidence(
    readiness: Pick<
      D1PredeployedWorkspacePageRow,
      "maintenance_json" | "columns_json" | "migrations_json" | "structures_json"
    >,
    includeSchemaEvidence: boolean,
  ): Promise<void> {
    const maintenance = parseD1JsonObject(
      readiness.maintenance_json,
      "maintenance",
    );
    await assertControlD1MaintenanceResultInactive({
      results: [maintenance],
      success: true,
    });
    if (!includeSchemaEvidence) return;

    const columns = parseD1JsonArray<D1TableInfoRow>(
      readiness.columns_json,
      "schema columns",
    );
    const migrations = parseD1JsonArray<D1SchemaMigrationRow>(
      readiness.migrations_json,
      "migration ledger",
    );
    await validateD1OpenTofuLedgerSchemaPredeployed(columns, migrations, 71);
    validateD1RuntimeStructures(readiness.structures_json, migrations.at(-1)!.version);
    this.#predeployedSchemaVerified = true;
    verifiedPredeployedD1Bindings.add(this.db);
    this.#initialized = Promise.resolve();
  }

  async putProject(project: Project): Promise<Project> {
    await this.#drizzleUpsert(schema.projects, {
      id: project.id,
      workspaceId: project.workspaceId,
      name: project.name,
      slug: project.slug,
      recordJson: project,
      createdAt: project.createdAt,
      updatedAt: project.updatedAt,
    });
    return project;
  }

  async createProjectRecord(
    input: ProjectCreationInput,
  ): Promise<ProjectCreationResult> {
    const project = input.project;
    if (input.expectedWorkspaceManagementAuthority !== undefined) {
      // Validate malformed caller evidence before schema initialization or any
      // write. A valid but stale epoch is classified by the conditional
      // INSERT below and becomes the typed admission conflict.
      assertWorkspaceManagementAuthorityInput(
        input.expectedWorkspaceManagementAuthority,
        project.workspaceId,
      );
    }
    await this.#ensureSchema();

    const currentRow = await this.#readD1StoredProjectRow(
      eq(schema.projects.id, project.id),
    );
    const current = currentRow ? projectFromD1Row(currentRow) : undefined;
    if (currentRow !== undefined && current === undefined) {
      // A physically present id whose redundant columns disagree with
      // record_json is immutable corruption, never a replay or a missing row.
      return { status: "conflict" };
    }

    // Exact candidate replay is observation-only and remains valid while the
    // Workspace is draining. It intentionally precedes management admission.
    if (
      current !== undefined &&
      stableStringify(current) === stableStringify(project)
    ) {
      return { status: "replayed", project: current };
    }
    if (current !== undefined) return { status: "conflict" };

    const existingSlotRow = await this.#readD1StoredProjectRow(
      and(
        eq(schema.projects.workspaceId, project.workspaceId),
        eq(schema.projects.slug, project.slug),
      ),
    );
    if (existingSlotRow !== undefined) {
      // Any physically occupied slug conflicts, including a corrupt record.
      return { status: "conflict" };
    }

    // The one INSERT ... SELECT is the mutation authority: it requires the
    // physical Workspace to be active (and, when supplied, at the captured
    // epoch), while rechecking both the id and Workspace/slug slot absence in
    // that same statement. No upsert/fallback can switch Workspace ownership.
    const workspace = d1WorkspaceManagementAdmissionExists(
      this.#orm,
      project.workspaceId,
      input.expectedWorkspaceManagementAuthority,
    );
    const existingId = this.#orm
      .select({ one: sql`1` })
      .from(schema.projects)
      .where(eq(schema.projects.id, project.id));
    const existingSlug = this.#orm
      .select({ one: sql`1` })
      .from(schema.projects)
      .where(
        and(
          eq(schema.projects.workspaceId, project.workspaceId),
          eq(schema.projects.slug, project.slug),
        ),
      );
    const inserted = await this.#orm
      .insert(schema.projects)
      .select(
        this.#orm
          .select({
            id: sql<string>`${project.id}`.as("id"),
            workspaceId: sql<string>`${project.workspaceId}`.as(
              "workspaceId",
            ),
            name: sql<string>`${project.name}`.as("name"),
            slug: sql<string>`${project.slug}`.as("slug"),
            recordJson: sql<Project>`${JSON.stringify(project)}`.as(
              "recordJson",
            ),
            createdAt: sql<string>`${project.createdAt}`.as("createdAt"),
            updatedAt: sql<string>`${project.updatedAt}`.as("updatedAt"),
          })
          .from(sql`(select 1) as project_creation_guard_source`)
          .where(
            and(
              workspace,
              notExists(existingId),
              notExists(existingSlug),
            ),
          ),
      )
      .run();
    if (changes(inserted as D1Result) > 0) {
      return { status: "created", project };
    }

    // A raced identical create may have won after the absence reads. Adopt
    // only the exact current record after validating its physical columns;
    // arbitrary id/slug occupancy never grants recovery authority.
    const afterRow = await this.#readD1StoredProjectRow(
      eq(schema.projects.id, project.id),
    );
    const after = afterRow ? projectFromD1Row(afterRow) : undefined;
    if (afterRow !== undefined && after === undefined) {
      return { status: "conflict" };
    }
    if (
      after !== undefined &&
      stableStringify(after) === stableStringify(project)
    ) {
      return { status: "replayed", project: after };
    }
    if (after !== undefined) return { status: "conflict" };

    const afterSlotRow = await this.#readD1StoredProjectRow(
      and(
        eq(schema.projects.workspaceId, project.workspaceId),
        eq(schema.projects.slug, project.slug),
      ),
    );
    if (afterSlotRow !== undefined) {
      return { status: "conflict" };
    }
    await this.#assertWorkspaceManagementAdmission(
      project.workspaceId,
      input.expectedWorkspaceManagementAuthority,
    );
    return { status: "conflict" };
  }

  async getProject(id: string): Promise<Project | undefined> {
    return await this.#drizzleFirstJson<Project>(
      schema.projects,
      schema.projects.recordJson,
      eq(schema.projects.id, id),
    );
  }

  async getProjectBySlug(
    workspaceId: string,
    slug: string,
  ): Promise<Project | undefined> {
    return await this.#drizzleFirstJson<Project>(
      schema.projects,
      schema.projects.recordJson,
      and(
        eq(schema.projects.workspaceId, workspaceId),
        eq(schema.projects.slug, slug),
      ),
    );
  }

  async listProjectsByWorkspace(
    workspaceId: string,
  ): Promise<readonly Project[]> {
    return await this.#drizzleManyJson<Project>(
      schema.projects,
      schema.projects.recordJson,
      {
        where: eq(schema.projects.workspaceId, workspaceId),
        orderBy: [asc(schema.projects.createdAt), asc(schema.projects.id)],
      },
    );
  }

  // -- InstallConfig ----------------------------------------------------------

  async putInstallConfig(config: InstallConfig): Promise<InstallConfig> {
    const publicConfig = publicStoredInstallConfig(config);
    await this.#ensureSchema();
    const values = {
      id: publicConfig.id,
      workspaceId: publicConfig.workspaceId ?? null,
      recordJson: publicConfig,
      createdAt: publicConfig.createdAt,
      updatedAt: publicConfig.updatedAt,
    };
    // A generic full-record writer may update ordinary configs, but it can
    // never mint, erase, replace, or re-own the store-private authority tuple
    // on an existing successor. The preservation expression reads the
    // existing JSON key inside the same upsert (no read/merge/write race).
    const result = await this.#orm
      .insert(schema.installConfigs)
      .values(values)
      .onConflictDoUpdate({
        target: schema.installConfigs.id,
        set: {
          ...values,
          recordJson: d1InstallConfigJsonPreservingAuthority(publicConfig),
        },
        setWhere: or(
          sql`json_type(${schema.installConfigs.recordJson}, '$.workspaceManagementAuthority') IS NULL`,
          and(
            publicConfig.workspaceId === undefined
              ? isNull(schema.installConfigs.workspaceId)
              : eq(schema.installConfigs.workspaceId, publicConfig.workspaceId),
            sql`json_extract(${schema.installConfigs.recordJson}, '$.id') = ${publicConfig.id}`,
            publicConfig.workspaceId === undefined
              ? sql`json_extract(${schema.installConfigs.recordJson}, '$.workspaceId') IS NULL`
              : sql`json_extract(${schema.installConfigs.recordJson}, '$.workspaceId') = ${publicConfig.workspaceId}`,
          ),
        ),
      })
      .run();
    if (changes(result as D1Result) === 0) {
      // The guarded conflict path means an existing metadata-bearing row did
      // not match the caller's immutable owner. Never report a proposed
      // payload as persisted; surface the write refusal after a read-only
      // helper check for a descriptive, fail-closed classification.
      const currentRow = await this.#orm
        .select({
          workspaceId: schema.installConfigs.workspaceId,
          json: schema.installConfigs.recordJson,
        })
        .from(schema.installConfigs)
        .where(eq(schema.installConfigs.id, publicConfig.id))
        .get();
      if (currentRow !== undefined) {
        preserveStoredInstallConfigManagementAuthority(
          publicConfig,
          currentRow.json as InstallConfig,
        );
      }
      throw new TypeError(
        "InstallConfig management authority write was not accepted",
      );
    }
    return publicConfig;
  }

  async createInstallConfigIfAbsent(
    config: InstallConfig,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<boolean> {
    const publicConfig = publicStoredInstallConfig(config);
    if (expectedWorkspaceManagementAuthority !== undefined) {
      if (publicConfig.workspaceId === undefined) {
        // A shared Workspace-neutral template has no management authority to
        // capture. Never silently ignore a caller's Workspace fence here.
        throw new TypeError(
          "Workspace management authority requires a Workspace-owned InstallConfig",
        );
      }
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        publicConfig.workspaceId,
      );
    }
    await this.#ensureSchema();

    // Existing rows are observation-only. In particular, a stopped Workspace
    // must not prevent an exact retry from returning false, and this method
    // never overwrites or repairs a colliding row.
    const existingId = this.#orm
      .select({ one: sql`1` })
      .from(schema.installConfigs)
      .where(eq(schema.installConfigs.id, publicConfig.id));
    const existing = await this.#orm
      .select({ id: schema.installConfigs.id })
      .from(schema.installConfigs)
      .where(eq(schema.installConfigs.id, publicConfig.id))
      .get();
    // Existing IDs are observation-only, including old rows lacking the
    // private tuple. Never backfill one from a later/current authority.
    if (existing !== undefined) return false;

    // storeInstallConfig strips caller-supplied private keys and requires the
    // original captured authority for a sealed successor. Plain configs retain
    // their historical no-tuple representation.
    const storedConfig = storeInstallConfig(
      publicConfig,
      expectedWorkspaceManagementAuthority,
    );

    if (publicConfig.workspaceId === undefined) {
      // Workspace-neutral templates retain their historical insert-only path;
      // there is no synthetic Workspace/fence to consult.
      const result = await this.#orm
        .insert(schema.installConfigs)
        .values({
          id: storedConfig.id,
          workspaceId: null,
          recordJson: storedConfig,
          createdAt: storedConfig.createdAt,
          updatedAt: storedConfig.updatedAt,
        })
        .onConflictDoNothing({ target: schema.installConfigs.id })
        .run();
      return changes(result as D1Result) > 0;
    }

    // A Workspace-owned config is admitted by this single conditional
    // INSERT ... SELECT. The physical Workspace and optional captured epoch
    // are checked in the same statement as the id absence; no pre-read may
    // authorize a race with Workspace drain.
    const workspace = d1WorkspaceManagementAdmissionExists(
      this.#orm,
      publicConfig.workspaceId,
      expectedWorkspaceManagementAuthority,
    );
    const inserted = await this.#orm
      .insert(schema.installConfigs)
      .select(
        this.#orm
          .select({
            id: sql<string>`${storedConfig.id}`.as("id"),
            workspaceId: sql<string>`${storedConfig.workspaceId}`.as("workspaceId"),
            recordJson: sql<InstallConfig>`${JSON.stringify(storedConfig)}`.as(
              "recordJson",
            ),
            createdAt: sql<string>`${storedConfig.createdAt}`.as("createdAt"),
            updatedAt: sql<string>`${storedConfig.updatedAt}`.as("updatedAt"),
          })
          .from(sql`(select 1) as install_config_creation_guard_source`)
          .where(and(workspace, notExists(existingId))),
      )
      .run();
    if (changes(inserted as D1Result) > 0) return true;

    // A concurrent writer may have won after the absence read. Classify an
    // actual id collision as the normal false result; never upsert/recover it.
    const after = await this.#orm
      .select({ id: schema.installConfigs.id })
      .from(schema.installConfigs)
      .where(eq(schema.installConfigs.id, publicConfig.id))
      .get();
    if (after !== undefined) return false;

    // No row was written and no concurrent id collision explains the result:
    // the guarded statement already observed a denied admission. Do not
    // refresh mutable Workspace state here: a concurrent reactivation must not
    // turn this refused write into a false success classification.
    throw new WorkspaceManagementAdmissionConflictError(publicConfig.workspaceId);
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
    await this.#ensureSchema();
    const referenced = this.#orm
      .select({ id: schema.capsules.id })
      .from(schema.capsules)
      .where(eq(schema.capsules.installConfigId, expected.id));
    const result = await this.#orm
      .update(schema.installConfigs)
      .set({
        workspaceId: null,
        recordJson: publicReplacement,
        updatedAt: publicReplacement.updatedAt,
      })
      .where(
        and(
          eq(schema.installConfigs.id, publicExpected.id),
          isNull(schema.installConfigs.workspaceId),
          eq(schema.installConfigs.recordJson, publicExpected),
          notExists(referenced),
        ),
      )
      .run();
    return changes(result as D1Result) > 0;
  }

  async getInstallConfig(id: string): Promise<InstallConfig | undefined> {
    const config = await this.#getRawInstallConfig(id);
    return config ? publicStoredInstallConfig(config) : undefined;
  }

  async getInstallConfigManagementAuthority(
    id: string,
  ): Promise<WorkspaceManagementAuthority | undefined> {
    const config = await this.#getRawInstallConfig(id);
    return config ? installConfigManagementAuthority(config) : undefined;
  }

  async getInstallConfigsByIds(
    ids: readonly string[],
  ): Promise<readonly InstallConfig[]> {
    if (ids.length === 0) return [];
    const rows: InstallConfig[] = [];
    for (const idChunk of chunkD1InQueryValues([...new Set(ids)])) {
      rows.push(
        ...(await this.#drizzleManyJson<InstallConfig>(
          schema.installConfigs,
          schema.installConfigs.recordJson,
          { where: inArray(schema.installConfigs.id, [...idChunk]) },
        )),
      );
    }
    const byId = new Map(
      rows.map((row) => {
        const publicConfig = publicStoredInstallConfig(row);
        return [publicConfig.id, publicConfig] as const;
      }),
    );
    return ids
      .map((id) => byId.get(id))
      .filter((row): row is InstallConfig => row !== undefined);
  }

  async listInstallConfigs(
    workspaceId?: string,
  ): Promise<readonly InstallConfig[]> {
    const configs = await this.#drizzleManyJson<InstallConfig>(
      schema.installConfigs,
      schema.installConfigs.recordJson,
      {
        where:
          workspaceId === undefined
            ? undefined
            : eq(schema.installConfigs.workspaceId, workspaceId),
        orderBy: [
          asc(schema.installConfigs.createdAt),
          asc(schema.installConfigs.id),
        ],
      },
    );
    return configs.map(publicStoredInstallConfig);
  }

  async listSharedInstallConfigs(): Promise<readonly InstallConfig[]> {
    const configs = await this.#drizzleManyJson<InstallConfig>(
      schema.installConfigs,
      schema.installConfigs.recordJson,
      {
        where: isNull(schema.installConfigs.workspaceId),
        orderBy: [
          asc(schema.installConfigs.createdAt),
          asc(schema.installConfigs.id),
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
      eq(schema.installConfigs.workspaceId, workspaceId),
      params,
    );
  }

  async listSharedInstallConfigsPage(
    params: PageParams,
  ): Promise<Page<InstallConfig>> {
    return await this.#listExactInstallConfigScopePage(
      isNull(schema.installConfigs.workspaceId),
      params,
    );
  }

  async #listExactInstallConfigScopePage(
    baseWhere: SQL,
    params: PageParams,
  ): Promise<Page<InstallConfig>> {
    const limit = clampPageLimit(params.limit);
    const rows = await this.#drizzleManyJson<InstallConfig>(
      schema.installConfigs,
      schema.installConfigs.recordJson,
      {
        where: d1KeysetWhere(
          baseWhere,
          schema.installConfigs.createdAt,
          schema.installConfigs.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [
          asc(schema.installConfigs.createdAt),
          asc(schema.installConfigs.id),
        ],
        limit: limit + 1,
      },
    );
    return pageFromProbe(rows.map(publicStoredInstallConfig), limit);
  }

  // -- Capsule -----------------------------------------------------------

  async putCapsule(capsule: Capsule): Promise<Capsule> {
    const normalized = capsuleWithoutPhysicalOwnership(normalizeCapsuleRecord(capsule));
    await this.#ensureSchema();
    const ownershipColumnAvailable = await this.#v77Column("capsules", "owner_account_id");
    const values = {
      id: normalized.id,
      workspaceId: normalized.workspaceId,
      projectId: normalized.projectId,
      name: normalized.name,
      slug: normalized.slug,
      sourceId: normalized.sourceId,
      installConfigId: normalized.installConfigId,
      environment: normalized.environment,
      currentStateVersionId: normalized.currentStateVersionId ?? null,
      currentStateGeneration: normalized.currentStateGeneration,
      currentOutputId: normalized.currentOutputId ?? null,
      status: normalized.status,
      recordJson: normalized,
      createdAt: normalized.createdAt,
      updatedAt: normalized.updatedAt,
    };
    if (ownershipColumnAvailable) await this.#drizzleUpsert(schema.capsules, values);
    else {
      const legacyValues = {
        ...values,
        recordJson: JSON.stringify(normalized),
        executionAuthorityEpoch: 1,
      };
      const { executionAuthorityEpoch: _insertOnlyEpoch, ...legacyUpdate } = legacyValues;
      void _insertOnlyEpoch;
      await this.#drizzleUpsert(legacyCapsuleGuardTable, legacyValues, legacyUpdate);
    }
    return normalized;
  }

  async createCapsuleInitialAuthority(
    input: CapsuleInitialAuthorityInput,
  ): Promise<CapsuleInitialAuthorityResult> {
    assertD1AtomicCommitBatch(this.db, "createCapsuleInitialAuthority");
    const capsule = capsuleWithoutPhysicalOwnership(normalizeCapsuleRecord(input.capsule));
    const ownership = input.initialOwnership;
    if (ownership && ownership.capsuleId !== capsule.id) return { status: "conflict" };
    if (input.expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        input.expectedWorkspaceManagementAuthority,
        capsule.workspaceId,
      );
    }
    await this.#ensureSchema();
    const ownershipColumnAvailable = await this.#v77Column("capsules", "owner_account_id");
    const storedCapsule = capsule;
    const binding = input.providerBindingSet;
    if (
      input.installConfig.id !== capsule.installConfigId ||
      input.installConfig.workspaceId !== capsule.workspaceId ||
      binding.workspaceId !== capsule.workspaceId ||
      binding.capsuleId !== capsule.id ||
      binding.environment !== capsule.environment
    ) {
      return { status: "conflict" };
    }
    // Initial authority has no successor capture. Strip any caller-supplied
    // store-private key before hashing, classifying, or inserting the config.
    const initialInstallConfig = publicStoredInstallConfig(input.installConfig);
    const [expectedConfig, expectedCapsule, expectedBinding] =
      await Promise.all([
        stableJsonDigest(initialInstallConfig),
        stableJsonDigest(capsuleWithScopeRef(storedCapsule)),
        stableJsonDigest(binding),
      ]);
    const classifyExisting = async (): Promise<
      CapsuleInitialAuthorityResult | undefined
    > => {
      const [existingConfig, existingCapsuleRow, existingBindings] =
        await Promise.all([
        this.getInstallConfig(input.installConfig.id),
        this.#orm
          .select({
            json: schema.capsules.recordJson,
            epoch: schema.capsules.executionAuthorityEpoch,
          })
          .from(schema.capsules)
          .where(eq(schema.capsules.id, capsule.id))
          .limit(1)
          .get(),
        this.#drizzleManyJson<ProviderBindingSet>(
          schema.providerBindingSets,
          schema.providerBindingSets.recordJson,
          {
            where: or(
              eq(schema.providerBindingSets.id, binding.id),
              and(
                eq(schema.providerBindingSets.capsuleId, capsule.id),
                eq(
                  schema.providerBindingSets.environment,
                  capsule.environment,
                ),
              ),
            ),
          },
        ),
      ]);
      const existingBinding = existingBindings.find(
        (candidate) => candidate.id === binding.id,
      );
      const existingBindingSlot = existingBindings.find(
        (candidate) =>
          candidate.capsuleId === capsule.id &&
          candidate.environment === capsule.environment,
      );
      if (
        !existingConfig &&
        !existingCapsuleRow &&
        !existingBinding &&
        !existingBindingSlot
      ) {
        return undefined;
      }
      if (
        !existingConfig ||
        !existingCapsuleRow ||
        !existingBinding ||
        existingBindingSlot?.id !== existingBinding.id
      ) {
        return { status: "conflict" };
      }
      const existingCapsule = normalizeCapsuleRecord(
        existingCapsuleRow.json as Capsule,
      );
      const [configDigest, capsuleDigest, bindingDigest] = await Promise.all([
        stableJsonDigest(existingConfig),
        stableJsonDigest(
          capsuleWithScopeRef(capsuleWithoutPhysicalOwnership(existingCapsule)),
        ),
        stableJsonDigest(existingBinding),
      ]);
      return existingCapsuleRow.epoch === 1 &&
          configDigest === expectedConfig &&
          capsuleDigest === expectedCapsule &&
          bindingDigest === expectedBinding
        ? { status: "replayed", capsule: existingCapsule }
        : { status: "conflict" };
    };
    const findDuplicateCapsule = () =>
      this.#orm
        .select({ id: schema.capsules.id })
        .from(schema.capsules)
        .where(
          and(
            eq(schema.capsules.projectId, capsule.projectId),
            eq(schema.capsules.name, capsule.name),
            eq(schema.capsules.environment, capsule.environment),
            ne(schema.capsules.status, "destroyed"),
          ),
        )
        .limit(1)
        .get();
    // An already published exact unit is a read-only replay even if its
    // Source was later removed or its owner metadata has drifted.
    const existing = await classifyExisting();
    if (existing) return existing;
    const classifySourceOwner = async (): Promise<
      "eligible" | "conflict" | "source_owned_by_another_app"
    > => {
      const row = await this.#readD1StoredSourceRow(capsule.sourceId);
      const source = row ? sourceFromD1Row(row) : undefined;
      if (!source || source.workspaceId !== capsule.workspaceId ||
        source.status !== "active" || source.retiringAt !== undefined) return "conflict";
      const other = await this.#orm.select({ id: schema.capsules.id })
        .from(schema.capsules)
        .where(and(
          ne(schema.capsules.id, capsule.id),
          d1CapsuleReferencesSourceWhere(capsule.workspaceId, capsule.sourceId),
        )).limit(1).get();
      return source.ownerCapsuleId !== undefined &&
          source.ownerCapsuleId !== capsule.id || other
        ? "source_owned_by_another_app"
        : "eligible";
    };
    const sourceOwnership = await classifySourceOwner();
    if (sourceOwnership === "conflict") {
      await this.#assertWorkspaceManagementAdmission(
        capsule.workspaceId,
        input.expectedWorkspaceManagementAuthority,
      );
      return { status: "conflict" };
    }
    if (sourceOwnership === "source_owned_by_another_app") {
      return { status: sourceOwnership };
    }
    const duplicate = await findDuplicateCapsule();
    if (duplicate) return { status: "conflict" };
    try {
      await this.#orm.batch([
        d1CapsuleInitialAuthorityWorkspaceGuardStmt(
          this.#orm,
          capsule.workspaceId,
          capsule.id,
          input.expectedWorkspaceManagementAuthority,
        ),
        d1CapsuleInitialAuthoritySourceClaimStmt(this.#orm, capsule),
        d1CapsuleInitialAuthoritySourceGuardStmt(this.#orm, capsule),
        this.#orm.insert(schema.installConfigs).values({
          id: initialInstallConfig.id,
          workspaceId: initialInstallConfig.workspaceId ?? null,
          recordJson: initialInstallConfig,
          createdAt: initialInstallConfig.createdAt,
          updatedAt: initialInstallConfig.updatedAt,
        }),
        this.#orm.insert(legacyCapsuleGuardTable).values({
          id: capsule.id,
          workspaceId: capsule.workspaceId,
          projectId: capsule.projectId,
          name: capsule.name,
          slug: capsule.slug,
          sourceId: capsule.sourceId,
          installConfigId: capsule.installConfigId,
          environment: capsule.environment,
          currentStateVersionId: null,
          currentStateGeneration: capsule.currentStateGeneration,
          currentOutputId: null,
          status: capsule.status,
          recordJson: JSON.stringify(storedCapsule),
          createdAt: capsule.createdAt,
          updatedAt: capsule.updatedAt,
          executionAuthorityEpoch: 1,
        }),
        ...(ownershipColumnAvailable && ownership ? [
          this.#orm.update(schema.capsules).set({
            ownerAccountId: ownership.ownerAccountId,
            ownershipEpoch: ownership.ownershipEpoch,
            managementState: ownership.managementState,
            managementEpoch: ownership.managementEpoch,
            storageRoot: ownership.storageRoot,
          }).where(eq(schema.capsules.id, capsule.id)),
          this.#orm.insert(capsuleMembersWriteTable).select(
            this.#orm.select({
              capsuleId: sql<string>`${capsule.id}`.as("capsuleId"),
              accountId: schema.workspaceMembers.accountId,
              status: sql<string>`'active'`.as("status"),
              addedBy: sql<string>`${ownership.ownerAccountId}`.as("addedBy"),
              createdAt: sql<string>`${capsule.createdAt}`.as("createdAt"),
              updatedAt: sql<string>`${capsule.createdAt}`.as("updatedAt"),
            }).from(schema.workspaceMembers).where(and(
              eq(schema.workspaceMembers.workspaceId, capsule.workspaceId),
              eq(schema.workspaceMembers.status, "active"),
              ne(schema.workspaceMembers.accountId, ownership.ownerAccountId),
              sql`json_extract(${schema.workspaceMembers.recordJson}, '$.status') = 'active'`,
              sql`json_extract(${schema.workspaceMembers.recordJson}, '$.workspaceId') = ${schema.workspaceMembers.workspaceId}`,
              sql`json_extract(${schema.workspaceMembers.recordJson}, '$.accountId') = ${schema.workspaceMembers.accountId}`,
              sql`exists (select 1 from json_each(${schema.workspaceMembers.recordJson}, '$.roles') where value in ('owner', 'admin'))`,
              // Only for an app owned by the Workspace's owner (TASK-0118 P9.1-c).
              sql`exists (select 1 from ${schema.workspaces} where ${schema.workspaces.id} = ${capsule.workspaceId} and ${schema.workspaces.ownerUserId} = ${ownership.ownerAccountId})`,
            )),
          ).onConflictDoNothing(),
        ] : []),
        this.#orm.insert(schema.providerBindingSets).values({
          id: binding.id,
          workspaceId: binding.workspaceId,
          capsuleId: binding.capsuleId,
          environment: binding.environment,
          recordJson: binding,
          createdAt: binding.createdAt,
          updatedAt: binding.updatedAt,
        }),
      ]);
    } catch (error) {
      // D1 has no interactive lock transaction. A concurrent identical batch
      // can win after the absence reads and make this batch hit a uniqueness
      // constraint. Re-read the complete authority before classifying that
      // outcome; only an exact durable unit is a replay, a durable collision is
      // a conflict, and an unexplained storage failure remains an error.
      const concurrent = await classifyExisting();
      if (concurrent) return concurrent;
      const afterOwnership = await classifySourceOwner();
      if (afterOwnership !== "eligible") return { status: afterOwnership };
      if (isD1CapsuleInitialAuthoritySourceGuardError(error)) {
        return { status: "conflict" };
      }
      if (await findDuplicateCapsule()) return { status: "conflict" };
      if (isD1CapsuleStateGuardError(error)) {
        throw new WorkspaceManagementAdmissionConflictError(
          capsule.workspaceId,
        );
      }
      throw error;
    }
    return { status: "created", capsule: storedCapsule };
  }

  async resolveCapsuleExecutionAuthority(
    workspaceId: string,
    capsuleId: string,
  ): Promise<CapsuleExecutionAuthority | undefined> {
    await this.#ensureSchema();
    const latestSafety = this.#orm
      .select({ json: schema.runs.runJson })
      .from(schema.runs)
      .where(d1RuntimeSafetyCandidateWhere(capsuleId))
      .orderBy(
        desc(d1RunRuntimeSafetyInFlightOrder()),
        desc(d1RunRuntimeSafetyEffectAtMillisOrder()),
        desc(d1RunRuntimeSafetyRiskOrder()),
        desc(schema.runs.id),
      )
      .limit(1)
      .as("latest_capsule_runtime_safety");
    const row = await this.#orm
      .select({
        epoch: schema.capsules.executionAuthorityEpoch,
        safetyJson: latestSafety.json,
      })
      .from(schema.capsules)
      .leftJoin(latestSafety, sql`true`)
      .where(
        and(
          eq(schema.capsules.id, capsuleId),
          eq(schema.capsules.workspaceId, workspaceId),
          ne(schema.capsules.status, "destroyed"),
        ),
      )
      .limit(1)
      .get();
    if (row === undefined) return undefined;
    const safety =
      row.safetyJson === null
        ? undefined
        : capsuleRuntimeSafetyFromRun(row.safetyJson as ApplyRun | Run);
    return safety !== undefined && safety.phase !== "safe"
      ? undefined
      : { workspaceId, capsuleId, executionAuthorityEpoch: row.epoch };
  }

  async resolveCapsuleExecutionAuthorities(
    inputs: readonly CapsuleExecutionAuthorityInput[],
  ): Promise<readonly (CapsuleExecutionAuthority | undefined)[]> {
    if (inputs.length === 0) return [];
    await this.#ensureSchema();
    const rows = await this.db
      .prepare(D1_CAPSULE_EXECUTION_AUTHORITY_BATCH_SQL)
      .bind(JSON.stringify(inputs))
      .all<{
        readonly request_index: number;
        readonly epoch: number | null;
        readonly safety_json: unknown | null;
      }>();
    const resolved: (CapsuleExecutionAuthority | undefined)[] = inputs.map(
      () => undefined,
    );
    for (const row of rows.results ?? []) {
      const index = Number(row.request_index);
      const input = inputs[index];
      if (!Number.isSafeInteger(index) || index < 0 || input === undefined) {
        throw new Error(
          "D1 Capsule execution-authority batch index is invalid",
        );
      }
      if (row.epoch === null) continue;
      const safety =
        row.safety_json === null
          ? undefined
          : capsuleRuntimeSafetyFromRun(
              jsonRecordFromD1Value(row.safety_json) as unknown as
                ApplyRun | Run,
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
    await this.#ensureSchema();
    const row = await this.#orm
      .select({ epoch: schema.capsules.executionAuthorityEpoch })
      .from(schema.capsules)
      .where(eq(schema.capsules.id, capsuleId))
      .limit(1)
      .get();
    return row?.epoch;
  }

  async rebindCapsuleInstallConfig(
    input: CapsuleInstallConfigRebindInput,
  ): Promise<CapsuleInstallConfigRebindResult> {
    const suppliedManagementAuthority = input.expectedWorkspaceManagementAuthority
      ? { ...input.expectedWorkspaceManagementAuthority }
      : undefined;
    // Validate the shape before any asynchronous read, then validate the
    // captured owner against the Capsule's persisted Workspace below. The
    // management epoch is caller authority and must never be refreshed here.
    if (suppliedManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        suppliedManagementAuthority,
        suppliedManagementAuthority.workspaceId,
      );
    }
    assertD1AtomicCommitBatch(this.db, "rebindCapsuleInstallConfig");
    await this.#ensureSchema();
    const row = await this.#orm
      .select({
        json: schema.capsules.recordJson,
        epoch: schema.capsules.executionAuthorityEpoch,
        workspaceId: schema.capsules.workspaceId,
      })
      .from(schema.capsules)
      .where(eq(schema.capsules.id, input.capsuleId))
      .limit(1)
      .get();
    if (!row) return { status: "not_found" };
    const capsule = normalizeCapsuleRecord(row.json as Capsule);
    if (suppliedManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        suppliedManagementAuthority,
        row.workspaceId,
      );
    }
    const observedManagement = await this.getWorkspaceManagement(row.workspaceId);
    const bindingReplacement = input.providerBindingSetReplacement;
    const bindingRows = bindingReplacement
      ? await this.#orm
          .select({
            id: schema.providerBindingSets.id,
            capsuleId: schema.providerBindingSets.capsuleId,
            environment: schema.providerBindingSets.environment,
            json: schema.providerBindingSets.recordJson,
          })
          .from(schema.providerBindingSets)
          .where(
            or(
              and(
                eq(schema.providerBindingSets.capsuleId, capsule.id),
                eq(
                  schema.providerBindingSets.environment,
                  capsule.environment,
                ),
              ),
              eq(
                schema.providerBindingSets.id,
                bindingReplacement.target.id,
              ),
            ),
          )
      : [];
    const currentBindingRow = bindingRows.find(
      (bindingRow) =>
        bindingRow.capsuleId === capsule.id &&
        bindingRow.environment === capsule.environment,
    );
    const currentBindingSet = currentBindingRow?.json as
      | ProviderBindingSet
      | undefined;
    const targetBindingIdRow = bindingRows.find(
      (bindingRow) => bindingRow.id === bindingReplacement?.target.id,
    );
    // Keep the complete stored JSON for the SQL equality fence, while all
    // semantic digests and public-facing values use the projection without
    // store-private metadata.
    const targetStoredConfig = await this.#getRawInstallConfig(
      input.targetInstallConfigId,
    );
    const targetConfig = targetStoredConfig
      ? publicStoredInstallConfig(targetStoredConfig)
      : undefined;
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
      return { status: "conflict", capsule };
    }
    if (capsule.installConfigId === input.targetInstallConfigId) {
      return bindingReplacement === undefined ||
          (currentBindingSet !== undefined &&
            (await stableJsonDigest(currentBindingSet)) ===
              bindingReplacement.targetDigest)
        ? { status: "replayed", capsule }
        : { status: "conflict", capsule };
    }
    const targetRequiresManagementAuthority = targetStoredConfig !== undefined &&
      installConfigRequiresManagementAuthority(targetStoredConfig);
    const originalManagementAuthority = targetStoredConfig
      ? installConfigManagementAuthority(targetStoredConfig)
      : undefined;
    let expectedManagementAuthority = suppliedManagementAuthority ??
      (observedManagement?.managementState === "active"
        ? { ...observedManagement, managementState: "active" as const }
        : undefined);
    if (targetRequiresManagementAuthority) {
      // Successor rows are bound to the authority captured at creation. A
      // legacy successor without the private tuple cannot authorize a fresh
      // pointer transition, and a caller tuple can only confirm the stored
      // value—it cannot replace it.
      if (originalManagementAuthority === undefined) {
        throw new WorkspaceManagementAdmissionConflictError(row.workspaceId);
      }
      if (suppliedManagementAuthority !== undefined) {
        assertWorkspaceManagementAdmission(
          originalManagementAuthority,
          row.workspaceId,
          suppliedManagementAuthority,
        );
      }
      expectedManagementAuthority = originalManagementAuthority;
    }
    if (targetRequiresManagementAuthority && originalManagementAuthority !== undefined) {
      assertWorkspaceManagementAdmission(
        observedManagement,
        row.workspaceId,
        originalManagementAuthority,
      );
    }
    if (
      observedManagement?.managementState !== "active" ||
      observedManagement.workspaceId !== row.workspaceId ||
      expectedManagementAuthority === undefined ||
      observedManagement.managementEpoch !== expectedManagementAuthority.managementEpoch
    ) {
      throw new WorkspaceManagementAdmissionConflictError(row.workspaceId);
    }
    const currentStoredConfig = await this.#getRawInstallConfig(
      capsule.installConfigId,
    );
    const currentConfig = currentStoredConfig
      ? publicStoredInstallConfig(currentStoredConfig)
      : undefined;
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
      row.epoch !== input.expected.executionAuthorityEpoch
    ) {
      return { status: "conflict", capsule };
    }
    const safetyRow = await this.#orm
      .select({ id: schema.runs.id, json: schema.runs.runJson })
      .from(schema.runs)
      .where(d1RuntimeSafetyCandidateWhere(input.capsuleId))
      .orderBy(
        desc(d1RunRuntimeSafetyInFlightOrder()),
        desc(d1RunRuntimeSafetyEffectAtMillisOrder()),
        desc(d1RunRuntimeSafetyRiskOrder()),
        desc(schema.runs.id),
      )
      .limit(1)
      .get();
    const safetyCandidate = safetyRow
      ? (jsonRecordFromD1Value(safetyRow.json) as unknown as ApplyRun | Run)
      : undefined;
    const runtimeSafety = safetyCandidate
      ? capsuleRuntimeSafetyFromRun(safetyCandidate)
      : undefined;
    const recoveryRows = recoveryProof &&
        safetyCandidate &&
        isApplyRunRecord(safetyCandidate) &&
        safetyCandidate.id === recoveryProof.failedApplyRunId
      ? await d1CommittedPostApplyRecoveryRows(
          this.#orm,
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
      return { status: "busy", capsule };
    }
    const blocking = this.#orm
      .select({ id: schema.runs.id })
      .from(schema.runs)
      .where(d1CapsuleInstallConfigRebindBlocked(
        input.capsuleId,
        input.expected.executionAuthorityEpoch,
      ));
    const currentConfigFence = currentStoredConfig
      ? this.#orm
          .select({ id: schema.installConfigs.id })
          .from(schema.installConfigs)
          .where(
            and(
              eq(schema.installConfigs.id, input.expected.installConfigId),
              eq(schema.installConfigs.recordJson, currentStoredConfig),
            ),
          )
      : this.#orm
          .select({ id: schema.installConfigs.id })
          .from(schema.installConfigs)
          .where(sql`0`);
    const targetConfigFence = targetStoredConfig
      ? this.#orm
          .select({ id: schema.installConfigs.id })
          .from(schema.installConfigs)
          .where(
            and(
              eq(schema.installConfigs.id, input.targetInstallConfigId),
              eq(schema.installConfigs.recordJson, targetStoredConfig),
            ),
          )
      : this.#orm
          .select({ id: schema.installConfigs.id })
          .from(schema.installConfigs)
          .where(sql`0`);
    const bindingSetAuthorityFence = bindingReplacement === undefined
      ? sql`true`
      : currentBindingRow && currentBindingSet
      ? exists(
          this.#orm
            .select({ id: schema.providerBindingSets.id })
            .from(schema.providerBindingSets)
            .where(
              and(
                eq(schema.providerBindingSets.id, currentBindingRow.id),
                eq(
                  schema.providerBindingSets.workspaceId,
                  capsule.workspaceId,
                ),
                eq(schema.providerBindingSets.capsuleId, capsule.id),
                eq(
                  schema.providerBindingSets.environment,
                  capsule.environment,
                ),
                eq(
                  schema.providerBindingSets.recordJson,
                  currentBindingSet,
                ),
              ),
            ),
        )
      : notExists(
          this.#orm
            .select({ id: schema.providerBindingSets.id })
            .from(schema.providerBindingSets)
            .where(
              and(
                eq(schema.providerBindingSets.capsuleId, capsule.id),
                eq(
                  schema.providerBindingSets.environment,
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
          this.#orm
            .select({ id: schema.providerBindingSets.id })
            .from(schema.providerBindingSets)
            .where(
              eq(
                schema.providerBindingSets.id,
                bindingReplacement.target.id,
              ),
            ),
        );
    const updated = normalizeCapsuleRecord({
      ...capsule,
      installConfigId: input.targetInstallConfigId,
      updatedAt: input.updatedAt,
    });
    // `batch()` is one isolated, ordered D1 transaction. Keep a deliberately
    // non-Capsule record in record_json until every dependent write has run:
    // only the batch whose conditional UPDATE changed this row can observe the
    // claim. A losing rebind may observe byte-identical final Capsule fields
    // (same target, epoch, and millisecond), but it can never observe another
    // transaction's uncommitted claim or mistake the finalized row for one.
    const rebindClaim = {
      contract: "takosumi.d1-capsule-install-config-rebind-claim/v1",
      capsuleId: input.capsuleId,
      expectedInstallConfigId: input.expected.installConfigId,
      targetInstallConfigId: input.targetInstallConfigId,
      expectedExecutionAuthorityEpoch:
        input.expected.executionAuthorityEpoch,
      targetProviderBindingSetDigest:
        bindingReplacement?.targetDigest ?? null,
    };
    const runtimeSafetyFence = recoveryRows
      ? d1CapsuleCommittedPostApplyRecoveryFence(
          this.#orm,
          input.capsuleId,
          recoveryRows,
        )
      : d1CapsuleRuntimeSafetySafeOrAbsent(input.capsuleId);
    const capsuleRebind = this.#orm
      .update(schema.capsules)
      .set({
        installConfigId: updated.installConfigId,
        recordJson: rebindClaim,
        updatedAt: updated.updatedAt,
        executionAuthorityEpoch: sql`${schema.capsules.executionAuthorityEpoch} + 1`,
      })
      .where(
        and(
          eq(schema.capsules.id, input.capsuleId),
          // The replacement record is derived from this exact observed JSON.
          // A same-timestamp auto-update / compatibility patch must make this
          // stale whole-record write lose instead of being overwritten.
          eq(schema.capsules.recordJson, capsule),
          eq(
            schema.capsules.installConfigId,
            input.expected.installConfigId,
          ),
          eq(
            schema.capsules.currentStateGeneration,
            input.expected.currentStateGeneration,
          ),
          input.expected.currentStateVersionId === undefined
            ? isNull(schema.capsules.currentStateVersionId)
            : eq(
                schema.capsules.currentStateVersionId,
                input.expected.currentStateVersionId,
              ),
          eq(schema.capsules.status, input.expected.status),
          eq(
            schema.capsules.executionAuthorityEpoch,
            input.expected.executionAuthorityEpoch,
          ),
          exists(currentConfigFence),
          exists(targetConfigFence),
          bindingSetAuthorityFence,
          targetBindingIdAvailableFence,
          runtimeSafetyFence,
          notExists(blocking),
        ),
      );
    // This guard is the first statement in the batch. A denied Workspace or
    // stale captured epoch deliberately inserts an invalid Capsule row, which
    // aborts the entire batch before the pointer, BindingSet, or intent writes
    // can leave a partial transition.
    const workspaceManagementGuard =
      d1CapsuleInitialAuthorityWorkspaceGuardStmt(
        this.#orm,
        row.workspaceId,
        input.capsuleId,
        expectedManagementAuthority,
      );
    const reboundCapsuleFence = this.#orm
      .select({ id: schema.capsules.id })
      .from(schema.capsules)
      .where(
        and(
          eq(schema.capsules.id, input.capsuleId),
          eq(
            schema.capsules.installConfigId,
            input.targetInstallConfigId,
          ),
          eq(schema.capsules.recordJson, rebindClaim),
          eq(
            schema.capsules.executionAuthorityEpoch,
            input.expected.executionAuthorityEpoch + 1,
          ),
        ),
      );
    const finalizeCapsuleRebind = this.#orm
      .update(schema.capsules)
      .set({ recordJson: capsuleWithoutPhysicalOwnership(updated) })
      .where(
        and(
          eq(schema.capsules.id, input.capsuleId),
          eq(
            schema.capsules.installConfigId,
            input.targetInstallConfigId,
          ),
          eq(schema.capsules.recordJson, rebindClaim),
          eq(
            schema.capsules.executionAuthorityEpoch,
            input.expected.executionAuthorityEpoch + 1,
          ),
        ),
      );
    const intentTable = schema.capsuleInterfaceMaterializationIntents;
    const replaceBindingSet = bindingReplacement
      ? [
          this.#orm
            .delete(schema.providerBindingSets)
            .where(
              and(
                eq(schema.providerBindingSets.capsuleId, input.capsuleId),
                eq(
                  schema.providerBindingSets.environment,
                  capsule.environment,
                ),
                exists(reboundCapsuleFence),
              ),
            ),
          d1InsertReboundProviderBindingSetStmt(
            this.#orm,
            bindingReplacement.target,
            {
              capsuleId: input.capsuleId,
              targetInstallConfigId: input.targetInstallConfigId,
              rebindClaim,
              executionAuthorityEpoch:
                input.expected.executionAuthorityEpoch + 1,
            },
          ),
        ]
      : [];
    const retireUnresolvedIntents = this.#orm
      .update(intentTable)
      .set({
        status: "completed",
        leaseToken: null,
        leaseExpiresAt: null,
        errorJson: null,
        receiptJson: sql`json_object(
          'disposition', 'superseded_before_materialization',
          'blueprintsDigest', ${intentTable.blueprintsDigest},
          'completedAt', ${input.updatedAt}
        )`,
        updatedAt: input.updatedAt,
        completedAt: input.updatedAt,
        deadLetteredAt: null,
      })
      .where(
        and(
          eq(intentTable.capsuleId, input.capsuleId),
          inArray(intentTable.status, ["pending", "dead_letter"]),
          exists(reboundCapsuleFence),
        ),
      );
    let results: readonly D1Result[];
    try {
      results = await this.#orm.batch([
        workspaceManagementGuard,
        capsuleRebind,
        ...replaceBindingSet,
        retireUnresolvedIntents,
        finalizeCapsuleRebind,
      ]);
    } catch (error) {
      // The batch guard intentionally uses the same invalid-row mechanism as
      // initial authority. Re-read only for failure classification: map the
      // error to a management conflict iff the persisted Workspace actually
      // rejects this captured authority; unrelated D1 failures propagate.
      if (isD1CapsuleStateGuardError(error)) {
        const management = await this.getWorkspaceManagement(
          row.workspaceId,
        );
        if (
          management === undefined ||
          management.managementState !== "active" ||
          management.managementEpoch !== expectedManagementAuthority.managementEpoch
        ) {
          throw new WorkspaceManagementAdmissionConflictError(
            row.workspaceId,
          );
        }
      }
      throw error;
    }
    const result = results[1];
    if (changes(result as D1Result) > 0) {
      return { status: "updated", capsule: updated };
    }
    const current = await this.getCapsule(input.capsuleId);
    if (!current) return { status: "not_found" };
    if (current.installConfigId === input.targetInstallConfigId) {
      const replayBindingSet = bindingReplacement
        ? await this.getProviderBindingSetByCapsule(
            current.id,
            current.environment,
          )
        : undefined;
      return bindingReplacement === undefined ||
          (replayBindingSet !== undefined &&
            (await stableJsonDigest(replayBindingSet)) ===
              bindingReplacement.targetDigest)
        ? { status: "replayed", capsule: current }
        : { status: "conflict", capsule: current };
    }
    const busy = await this.#orm
      .select({ id: schema.runs.id })
      .from(schema.runs)
      .where(d1CapsuleInstallConfigRebindBlocked(
        input.capsuleId,
        input.expected.executionAuthorityEpoch,
      ))
      .limit(1)
      .get();
    const currentSafetyRow = await this.#orm
      .select({ id: schema.runs.id, json: schema.runs.runJson })
      .from(schema.runs)
      .where(d1RuntimeSafetyCandidateWhere(input.capsuleId))
      .orderBy(
        desc(d1RunRuntimeSafetyInFlightOrder()),
        desc(d1RunRuntimeSafetyEffectAtMillisOrder()),
        desc(d1RunRuntimeSafetyRiskOrder()),
        desc(schema.runs.id),
      )
      .limit(1)
      .get();
    const currentSafetyCandidate = currentSafetyRow
      ? (jsonRecordFromD1Value(currentSafetyRow.json) as unknown as
          ApplyRun | Run)
      : undefined;
    const currentSafety = currentSafetyCandidate
      ? capsuleRuntimeSafetyFromRun(currentSafetyCandidate)
      : undefined;
    const currentRecoveryRows = recoveryProof &&
        currentSafetyCandidate &&
        isApplyRunRecord(currentSafetyCandidate) &&
        currentSafetyCandidate.id === recoveryProof.failedApplyRunId
      ? await d1CommittedPostApplyRecoveryRows(
          this.#orm,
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
      status: busy ||
          (recoveryProof === undefined
            ? currentSafety !== undefined && currentSafety.phase !== "safe"
            : !currentRecoveryMatches)
        ? "busy"
        : "conflict",
      capsule: current,
    };
  }

  async getCapsule(id: string): Promise<Capsule | undefined> {
    return normalizeOptionalCapsuleRecord(await this.#drizzleFirstJson<Capsule>(
      schema.capsules,
      schema.capsules.recordJson,
      eq(schema.capsules.id, id),
    ));
  }

  async getCapsuleStorageRoot(capsuleId: string): Promise<string | undefined> {
    const capsule = await this.#drizzleFirstJson<Capsule>(
      schema.capsules,
      schema.capsules.recordJson,
      eq(schema.capsules.id, capsuleId),
    );
    if (!capsule) return undefined;
    if (await this.#v77Column("capsules", "storage_root")) {
      const row = await this.db.prepare(`select storage_root from capsules where id=?`)
        .bind(capsuleId).first<{ storage_root: string | null }>();
      if (row && row.storage_root !== null) return row.storage_root;
    }
    // The legacy root of a row without a persisted one was written under the
    // Capsule's frozen scope, never its live Workspace id.
    return `workspaces/${capsuleScopeRef(capsule)}/capsules/${capsule.id}`;
  }

  async getCapsulesByIds(ids: readonly string[]): Promise<readonly Capsule[]> {
    if (ids.length === 0) return [];
    const rows: Capsule[] = [];
    for (const idChunk of chunkD1InQueryValues([...new Set(ids)])) {
      rows.push(
        ...(await this.#drizzleManyJson<Capsule>(
          schema.capsules,
          schema.capsules.recordJson,
          { where: inArray(schema.capsules.id, [...idChunk]) },
        )),
      );
    }
    const byId = new Map(
      rows.map((row) => [row.id, normalizeCapsuleRecord(row)] as const),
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
    return normalizeOptionalCapsuleRecord(await this.#drizzleFirstJson<Capsule>(
        schema.capsules,
        schema.capsules.recordJson,
        and(
          eq(schema.capsules.projectId, projectId),
          eq(schema.capsules.name, name),
          eq(schema.capsules.environment, environment),
          ne(schema.capsules.status, "destroyed"),
        ),
      ));
  }

  async listDueCapsuleUninstalls(input: {
    readonly now: string;
    readonly limit: number;
  }): Promise<readonly Capsule[]> {
    const scheduledDestroyAt =
      sql`json_extract(${schema.capsules.recordJson}, '$.uninstall.scheduledDestroyAt')`;
    const nextAttemptAt = sql`coalesce(json_extract(${schema.capsules.recordJson}, '$.uninstall.lastFinalizeAttemptAt'), ${scheduledDestroyAt})`;
    return (
      await this.#drizzleManyJson<Capsule>(
        schema.capsules,
        schema.capsules.recordJson,
        {
          where: and(
            eq(schema.capsules.status, "uninstalled"),
            sql`${scheduledDestroyAt} <= ${input.now}`,
            sql`json_extract(${schema.capsules.recordJson}, '$.uninstall.blockedReason') IS NULL`,
            exists(
              this.#orm
                .select({ one: sql`1` })
                .from(schema.workspaces)
                .where(
                  and(
                    eq(schema.workspaces.id, schema.capsules.workspaceId),
                    eq(schema.workspaces.managementState, "active"),
                  ),
                ),
            ),
          ),
          orderBy: [nextAttemptAt, asc(schema.capsules.id)],
          limit: Math.max(0, input.limit),
        },
      )
    ).map(normalizeCapsuleRecord);
  }

  async listCapsulesForSource(workspaceId: string, sourceId: string): Promise<readonly Capsule[]> {
    return (await this.#drizzleManyJson<Capsule>(schema.capsules, schema.capsules.recordJson, {
      where: and(eq(schema.capsules.workspaceId, workspaceId), eq(schema.capsules.sourceId, sourceId)),
      orderBy: [asc(schema.capsules.createdAt), asc(schema.capsules.id)],
    })).map(normalizeCapsuleRecord);
  }

  async listCapsules(workspaceId?: string): Promise<readonly Capsule[]> {
    return (
      await this.#drizzleManyJson<Capsule>(
        schema.capsules,
        schema.capsules.recordJson,
        {
          where:
            workspaceId === undefined
              ? undefined
              : eq(schema.capsules.workspaceId, workspaceId),
          orderBy: [asc(schema.capsules.createdAt), asc(schema.capsules.id)],
        },
      )
    ).map(normalizeCapsuleRecord);
  }

  async listCapsulesForScheduledSweep(limit: number): Promise<readonly Capsule[]> {
    const boundedLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
    await this.#ensureSchema();
    if (boundedLimit === 0) return [];
    const baseWhere = inArray(schema.capsules.status, [...SCHEDULED_SWEEP_CAPSULE_STATUS_LIST]);
    const buildQuery = (
      cursor?: { readonly createdAt: string; readonly id: string },
      upper?: { readonly createdAt: string; readonly id: string },
      descending = false,
    ) => this.#orm
      .select({
        json: sql`${schema.capsules.recordJson}`.as("json"),
        sweepCreatedAt: sql`${schema.capsules.createdAt}`.as("sweep_created_at"),
        sweepId: sql`${schema.capsules.id}`.as("sweep_id"),
      })
      .from(schema.capsules)
      .where(
        d1SweepKeysetWhere(
          baseWhere,
          schema.capsules.createdAt,
          schema.capsules.id,
          cursor,
          upper,
        ),
      )
      .orderBy(
        descending ? desc(schema.capsules.createdAt) : asc(schema.capsules.createdAt),
        descending ? desc(d1SweepIdOrder(schema.capsules.id)) : asc(d1SweepIdOrder(schema.capsules.id)),
      )
      .limit(descending ? 1 : boundedLimit)
      .toSQL();
    const emptyPage = this.#orm
      .select({
        json: sql`${schema.capsules.recordJson}`.as("json"),
        sweepCreatedAt: sql`${schema.capsules.createdAt}`.as("sweep_created_at"),
        sweepId: sql`${schema.capsules.id}`.as("sweep_id"),
      })
      .from(schema.capsules)
      .where(sql`0 = 1`)
      .toSQL();
    const capsules = await this.#reserveScheduledSweepPage({
      lane: "active_capsules",
      limit: boundedLimit,
      buildAfter: (cursor, upper) => cursor && upper ? buildQuery(cursor, upper) : emptyPage,
      start: buildQuery(),
      upper: buildQuery(undefined, undefined, true),
      mapRow: (row) => normalizeCapsuleRecord(
        jsonRecordFromD1Value(row.json) as unknown as Capsule,
      ),
    });
    return capsules;
  }

  async listCapsulesPage(
    workspaceId: string,
    params: CapsuleListPageParams,
    viewer?: AppListViewer,
  ): Promise<Page<Capsule>> {
    const limit = clampPageLimit(params.limit);
    const visibleTo = await this.#appListViewer(viewer);
    const rows = await this.#drizzleManyJson<Capsule>(
      schema.capsules,
      schema.capsules.recordJson,
      {
        where: d1KeysetWhere(
          and(
            eq(schema.capsules.workspaceId, workspaceId),
            params.includeDestroyed === false ? ne(schema.capsules.status, "destroyed") : undefined,
            visibleTo ? sql`not ${d1CapsuleHidden(sql`${schema.capsules.id}`, visibleTo)}` : undefined,
          ),
          schema.capsules.createdAt,
          schema.capsules.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [asc(schema.capsules.createdAt), asc(schema.capsules.id)],
        limit: limit + 1,
      },
    );
    return pageFromProbe(rows.map(normalizeCapsuleRecord), limit);
  }

  async getPublicHostReservation(
    hostname: string,
  ): Promise<PublicHostReservation | undefined> {
    await this.#ensureSchema();
    const row = await this.db
      .prepare(
        `select hostname, owner_user_id, workspace_id, installation_id,
                installation_name, allocation_kind, status,
                reserved_at, updated_at, released_at
         from public_host_reservations
         where hostname = ?`,
      )
      .bind(hostname.toLowerCase())
      .first<Record<string, unknown>>();
    return row ? publicHostReservationFromD1Row(row) : undefined;
  }

  async releasePublicHostsForCapsule(
    capsuleId: string,
    now: string,
  ): Promise<void> {
    await this.#ensureSchema();
    await this.db
      .prepare(
        `update public_host_reservations
         set status = 'released',
             updated_at = ?,
             released_at = ?
         where installation_id = ?
           and status = 'reserved'`,
      )
      .bind(now, now, capsuleId)
      .run();
  }

  async patchCapsule(
    id: string,
    patch: CapsulePatch,
    guard?: CapsuleStateVersionGuard,
  ): Promise<Capsule | undefined> {
    const existing = await this.getCapsule(id);
    if (!existing) return undefined;
    if (
      guard !== undefined &&
      (existing.currentStateVersionId !== guard.currentStateVersionId ||
        (guard.status !== undefined && existing.status !== guard.status))
    ) {
      throw new CapsuleStateVersionGuardConflict({
        id,
        expectedCurrentStateVersionId: guard.currentStateVersionId,
        actualCurrentStateVersionId: existing.currentStateVersionId,
        expectedStatus: guard.status,
        actualStatus: existing.status,
      });
    }
    const updated: Capsule = { ...existing, ...patch };
    if (!guard) return await this.putCapsule(updated);
    // Guarded path: a single conditional UPDATE so a concurrent writer that
    // moved currentStateVersionId/status loses the race deterministically.
    await this.#ensureSchema();
    const result = await this.#orm
      .update(schema.capsules)
      .set({
        currentStateVersionId: updated.currentStateVersionId ?? null,
        currentStateGeneration: updated.currentStateGeneration,
        currentOutputId: updated.currentOutputId ?? null,
        status: updated.status,
        recordJson: capsuleWithoutPhysicalOwnership(normalizeCapsuleRecord(updated)),
        updatedAt: updated.updatedAt,
      })
      .where(
        and(
          eq(schema.capsules.id, id),
          guard.currentStateVersionId === undefined
            ? isNull(schema.capsules.currentStateVersionId)
            : eq(
                schema.capsules.currentStateVersionId,
                guard.currentStateVersionId,
              ),
          guard.status === undefined
            ? undefined
            : eq(schema.capsules.status, guard.status),
        ),
      )
      .run();
    if (changes(result as D1Result) > 0) {
      return normalizeCapsuleRecord(updated);
    }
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
    await this.#ensureSchema();
    const expected = normalizeCapsuleRecord(input.expected);
    const updated = normalizeCapsuleRecord({
      ...expected,
      status: "stale",
      updatedAt: input.updatedAt,
    });
    const result = await this.#orm
      .update(schema.capsules)
      .set({
        status: updated.status,
        recordJson: capsuleWithoutPhysicalOwnership(updated),
        updatedAt: updated.updatedAt,
      })
      .where(
        and(
          eq(schema.capsules.id, input.capsuleId),
          eq(schema.capsules.workspaceId, expected.workspaceId),
          eq(schema.capsules.recordJson, expected),
          exists(
            this.#orm
              .select({ one: sql`1` })
              .from(schema.workspaces)
              .where(
                and(
                  eq(schema.workspaces.id, schema.capsules.workspaceId),
                  or(
                    eq(schema.workspaces.managementState, "active"),
                    eq(schema.workspaces.managementState, "draining"),
                  ),
                ),
              ),
          ),
        ),
      )
      .run();
    if (changes(result as D1Result) > 0) {
      return { kind: "updated", capsule: updated };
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
    const expectedWorkspaceManagementAuthority =
      input.mutation.kind !== "public-origin-reservation"
        ? input.mutation.expectedWorkspaceManagementAuthority
        : undefined;
    if (expectedWorkspaceManagementAuthority !== undefined) {
      // Validate the tuple's own shape before the asynchronous D1 write. A
      // valid but mis-bound Workspace remains a normal CAS conflict in the
      // SQL predicate below rather than a programming error.
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        expectedWorkspaceManagementAuthority.workspaceId,
      );
    }
    await this.#ensureSchema();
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
    const sourceSyncPlan = input.mutation.kind === "auto-update-claim" ? input.mutation.sourceSyncPlan : undefined;
    const physicalSourceSyncOwnership = sourceSyncPlan !== undefined && await this.#v77Column("capsules", "owner_account_id");
    const patch = capsuleLifecycleMutationPatch(
      input.mutation,
      input.updatedAt,
    );
    // json_patch merges objects recursively, which would carry fields of a
    // previous uninstall record into its replacement. The record is set whole.
    const { uninstall: uninstallRecord, ...mergePatch } = patch;
    const recordJson = uninstallRecord === undefined
      ? sql`json_patch(${schema.capsules.recordJson}, ${JSON.stringify(patch)})`
      : sql`json_set(json_patch(${schema.capsules.recordJson}, ${JSON.stringify(mergePatch)}), '$.uninstall', json(${JSON.stringify(uninstallRecord)}))`;
    const expectedUninstall = input.mutation.kind !== "uninstall"
      ? sql`true`
      : input.mutation.expectedUninstallRevision === undefined
        ? sql`json_extract(${schema.capsules.recordJson}, '$.uninstall') IS NULL`
        : sql`json_extract(${schema.capsules.recordJson}, '$.uninstall.revision') = ${input.mutation.expectedUninstallRevision}`;
    const workspaceManagementAuthority =
      input.mutation.kind === "public-origin-reservation"
        ? sql`true`
        : expectedWorkspaceManagementAuthority === undefined
          ? sql`0`
          : exists(
              this.#orm
                .select({ one: sql`1` })
                .from(schema.workspaces)
                .where(
                  and(
                    eq(schema.workspaces.id, schema.capsules.workspaceId),
                    eq(
                      schema.workspaces.id,
                      expectedWorkspaceManagementAuthority.workspaceId,
                    ),
                    eq(schema.workspaces.managementState, "active"),
                    eq(
                      schema.workspaces.managementEpoch,
                      expectedWorkspaceManagementAuthority.managementEpoch,
                    ),
                  ),
                ),
            );
    const appAuthority = capsuleUninstallAdmissionAuthority(input);
    const appManagementAuthority = appAuthority === undefined ? sql`true` : and(
      eq(schema.capsules.ownerAccountId, appAuthority.ownerAccountId),
      eq(schema.capsules.ownershipEpoch, appAuthority.ownershipEpoch),
      eq(schema.capsules.managementState, "active"),
      appAuthority.requireCurrentMembership ? exists(
        this.#orm.select({ one: sql`1` }).from(schema.workspaceMembers).where(and(
          eq(schema.workspaceMembers.workspaceId, schema.capsules.workspaceId),
          eq(schema.workspaceMembers.accountId, appAuthority.ownerAccountId),
          eq(schema.workspaceMembers.status, "active"),
          sql`json_extract(${schema.workspaceMembers.recordJson}, '$.accountId') = ${schema.workspaceMembers.accountId}`,
          sql`json_extract(${schema.workspaceMembers.recordJson}, '$.workspaceId') = ${schema.workspaceMembers.workspaceId}`,
          sql`json_extract(${schema.workspaceMembers.recordJson}, '$.status') = 'active'`,
          sql`json_type(${schema.workspaceMembers.recordJson}, '$.roles') = 'array'`,
          sql`exists (select 1 from json_each(${schema.workspaceMembers.recordJson}, '$.roles')
            where json_each.type = 'text' and json_each.value in ('owner', 'admin'))`,
        )),
      ) : sql`true`,
    );
    const result = await this.#orm
      .update(schema.capsules)
      .set({
        ...(patch.status ? { status: patch.status } : {}),
        recordJson,
        updatedAt: input.updatedAt,
      })
      .where(
        and(
          eq(schema.capsules.id, input.capsuleId),
          eq(
            schema.capsules.executionAuthorityEpoch,
            input.expected.executionAuthorityEpoch,
          ),
          expectedUninstall,
          appManagementAuthority,
          input.expected.currentStateVersionId === undefined
            ? isNull(schema.capsules.currentStateVersionId)
            : eq(
                schema.capsules.currentStateVersionId,
                input.expected.currentStateVersionId,
              ),
          eq(
            schema.capsules.currentStateGeneration,
            input.expected.currentStateGeneration,
          ),
          input.expected.currentOutputId === undefined
            ? isNull(schema.capsules.currentOutputId)
            : eq(
                schema.capsules.currentOutputId,
                input.expected.currentOutputId,
              ),
          eq(schema.capsules.status, input.expected.status),
          input.mutation.kind === "status"
            ? and(
              ne(schema.capsules.status, "destroyed"),
              ne(schema.capsules.status, "uninstalled"),
            )
            : input.mutation.kind === "uninstall"
              ? ne(schema.capsules.status, "destroyed")
              : sql`true`,
          input.expected.autoUpdate === undefined
            ? sql`json_extract(${schema.capsules.recordJson}, '$.autoUpdate') IS NULL`
            : sql`json_extract(${schema.capsules.recordJson}, '$.autoUpdate') = ${input.expected.autoUpdate ? 1 : 0}`,
          input.expected.autoUpdateAttemptSourceSnapshotId === undefined
            ? sql`json_extract(${schema.capsules.recordJson}, '$.autoUpdateAttemptSourceSnapshotId') IS NULL`
            : sql`json_extract(${schema.capsules.recordJson}, '$.autoUpdateAttemptSourceSnapshotId') = ${input.expected.autoUpdateAttemptSourceSnapshotId}`,
          input.expected.compatibilityReportId === undefined
            ? sql`json_extract(${schema.capsules.recordJson}, '$.compatibilityReportId') IS NULL`
            : sql`json_extract(${schema.capsules.recordJson}, '$.compatibilityReportId') = ${input.expected.compatibilityReportId}`,
          input.expected.compatibilityStatus === undefined
            ? sql`json_extract(${schema.capsules.recordJson}, '$.compatibilityStatus') IS NULL`
            : sql`json_extract(${schema.capsules.recordJson}, '$.compatibilityStatus') = ${input.expected.compatibilityStatus}`,
          input.mutation.kind === "auto-update-claim"
            ? sql`COALESCE(json_extract(${schema.capsules.recordJson}, '$.autoUpdateAttemptSourceSnapshotId'), '') <> ${input.mutation.sourceSnapshotId}`
            : sql`true`,
          input.mutation.kind === "auto-update-retire"
            ? sql`json_extract(${schema.capsules.recordJson}, '$.autoUpdateAttemptPlanRunId') = ${input.mutation.planRunId}`
            : undefined,
          sourceSyncPlan ? d1SourceSyncCandidateWhere(this.#orm, sourceSyncPlan, physicalSourceSyncOwnership) : undefined,
          workspaceManagementAuthority,
        ),
      )
      .run();
    const current = await this.getCapsule(input.capsuleId);
    if (changes(result as D1Result) > 0 && current) {
      return { kind: "updated", capsule: current };
    }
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
    // The caller's lifecycle and Workspace authority are a value snapshot;
    // never retain a mutable object while schema admission or batch execution
    // is in flight. Validation is deliberately before the first await.
    input = structuredClone(input);
    assertCapsuleAbandonmentInput(input);
    assertD1AtomicCommitBatch(this.db, "commitCapsuleAbandonment");
    await this.#ensureSchema();

    // Binding cleanup and the Capsule transition use the same complete
    // eligibility predicate. The first statement is conditional so an empty
    // binding slot is a valid no-op, while any failed predicate keeps the
    // Capsule untouched by the following UPDATE.
    const eligibility = d1CapsuleAbandonmentEligibility(this.#orm, input);
    const bindingDelete = this.#orm
      .delete(schema.providerBindingSets)
      .where(
        and(
          eq(schema.providerBindingSets.capsuleId, input.capsuleId),
          eq(
            schema.providerBindingSets.environment,
            input.expected.environment,
          ),
          exists(
            this.#orm
              .select({ one: sql`1` })
              .from(schema.capsules)
              .where(eligibility),
          ),
        ),
      );
    const capsuleUpdate = this.#orm
      .update(schema.capsules)
      .set({
        status: "destroyed",
        recordJson: sql`json_remove(json_patch(
          ${schema.capsules.recordJson},
          ${JSON.stringify({ status: "destroyed", updatedAt: input.updatedAt })}
        ), '$.ownerAccountId', '$.ownershipEpoch', '$.managementState', '$.managementEpoch', '$.storageRoot')`,
        updatedAt: input.updatedAt,
      })
      .where(eligibility);
    const finalSnapshot = this.#orm
      .select({
        id: schema.capsules.id,
        json: schema.capsules.recordJson,
        workspaceId: schema.capsules.workspaceId,
        environment: schema.capsules.environment,
        status: schema.capsules.status,
        currentStateVersionId: schema.capsules.currentStateVersionId,
        currentStateGeneration: schema.capsules.currentStateGeneration,
        currentOutputId: schema.capsules.currentOutputId,
        updatedAt: schema.capsules.updatedAt,
        epoch: schema.capsules.executionAuthorityEpoch,
        bindingExists: sql<number>`EXISTS (
          SELECT 1
            FROM ${schema.providerBindingSets}
           WHERE ${schema.providerBindingSets.capsuleId} = ${input.capsuleId}
             AND ${schema.providerBindingSets.environment} = ${input.expected.environment}
        )`,
      })
      .from(schema.capsules)
      .where(eq(schema.capsules.id, input.capsuleId))
      .limit(1);

    const results = await this.#orm.batch([
      bindingDelete,
      capsuleUpdate,
      finalSnapshot,
    ]);
    const updateResult = results[1] as D1Result;
    // Drizzle maps SELECT results in a batch to the row array itself; only
    // write statements retain D1Result metadata. This also keeps the read
    // portable with the SQLite fake, which intentionally preserves SELECT
    // rows in batch mode.
    const row = results[2][0];
    const current = row === undefined
      ? undefined
      : normalizeOptionalCapsuleRecord(
          jsonRecordFromD1Value(row.json) as unknown as Capsule,
        );
    if (changes(updateResult) > 0) {
      return current
        ? { kind: "updated", capsule: current }
        : { kind: "not-found" };
    }
    if (row === undefined || current === undefined) {
      return { kind: "not-found" };
    }
    const bindingExists = Number(row.bindingExists) !== 0;
    const exactReplay =
      !bindingExists &&
      row.id === input.capsuleId &&
      current.id === input.capsuleId &&
      row.workspaceId === input.expected.workspaceId &&
      row.environment === input.expected.environment &&
      row.status === "destroyed" &&
      row.updatedAt === input.updatedAt &&
      row.currentStateVersionId === null &&
      row.currentStateGeneration === 0 &&
      row.currentOutputId === (input.expected.currentOutputId ?? null) &&
      capsuleAbandonmentTerminalMatches(
        current,
        Number(row.epoch),
        input.expected,
        input.updatedAt,
      );
    return exactReplay
      ? { kind: "unchanged", capsule: current }
      : { kind: "conflict", current };
  }

  /**
   * Atomic provider-applied / destroy-apply ledger commit (spec §20 / §21 / §16) for D1.
   *
   * D1 has NO interactive transaction, but `batch([...])` commits a set of
   * statements atomically (all-or-nothing). So every WRITE — new/superseded
   * StateVersion, (apply) Output, and the Capsule
   * advance — is committed in ONE `this.#orm.batch(...)` call; a crash between
   * statements can no longer leave torn state.
   *
   * The pre-read only supplies the candidate updated record and an early,
   * descriptive conflict. The authoritative Capsule pointer/status CAS is a
   * guard statement inside the batch. It deliberately raises a SQL constraint
   * error when the expected pointer/status no longer matches, rolling the
   * entire batch back. Apply ownership is fenced the same way: when an apply
   * terminal row carries a lease token, the batch starts with a guard statement
   * that requires the current run row to still be `running` with that token.
   *
   * The Capsule guard mirrors {@link patchCapsule}:
   *   - row gone -> `{ capsule: undefined }` (no writes), same as today;
   *   - guard mismatch -> throw {@link CapsuleStateVersionGuardConflict} (no writes);
   *   - guard match -> batch the CAS, all ledger writes, and Capsule UPDATE.
   */
  async commitRunState(
    input: CommitRunStateInput,
  ): Promise<CommitRunStateResult> {
    assertD1AtomicCommitBatch(this.db, "commitRunState");
    await validateCommitRunStateInterfaceMaterializationIntent(input);
    await this.#ensureSchema();
    const { capsulePatch } = input;
    if (input.applyRunTerminal && input.applyRunLeaseToken !== undefined) {
      const row = await this.#orm
        .select({ leaseToken: schema.runs.leaseToken })
        .from(schema.runs)
        .where(
          and(
            eq(schema.runs.id, input.applyRunTerminal.id),
            inArray(schema.runs.type, [RUN_KIND_APPLY, "destroy_apply"]),
          ),
        )
        .get();
      if (row?.leaseToken !== input.applyRunLeaseToken) {
        return { applyRunLeaseLost: true };
      }
    }
    const current = await this.getCapsule(capsulePatch.id);
    if (!current) return { capsule: undefined };
    const guard = capsulePatch.guard;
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
    const statements = [
      ...(input.applyRunTerminal && input.applyRunLeaseToken !== undefined
        ? [
            d1RunLeaseGuardStmt(
              this.#orm,
              input.applyRunTerminal.id,
              input.applyRunLeaseToken,
              [RUN_KIND_APPLY, "destroy_apply"],
            ),
          ]
        : []),
      ...(input.applyRunTerminal
        ? [
            d1RunIdentityGuardStmt(
              this.#orm,
              input.applyRunTerminal,
              applyRunType(input.applyRunTerminal),
            ),
          ]
        : []),
      ...(input.planRunApplied
        ? [
            d1RunIdentityGuardStmt(
              this.#orm,
              input.planRunApplied,
              planRunType(input.planRunApplied),
            ),
          ]
        : []),
      d1CapsuleStateVersionGuardStmt(
        this.#orm,
        capsulePatch.id,
        guard.currentStateVersionId,
        guard.status,
      ),
      ...(input.stateVersion
        ? [d1UpsertStateVersionStmt(this.#orm, input.stateVersion)]
        : []),
      ...(input.output ? [d1UpsertOutputStmt(this.#orm, input.output)] : []),
      ...(input.interfaceMaterializationIntent
        ? [
            d1InsertOrAdoptCapsuleInterfaceMaterializationIntentStmt(
              this.#orm,
              input.interfaceMaterializationIntent,
            ),
          ]
        : []),
      // Commit-tail fold (S2): the terminal ApplyRun + the applied PlanRun join
      // the SAME atomic batch as the StateVersion so a torn tail can no longer
      // leave a stuck `running` Run over finished state. The apply
      // terminal clears its lease fence (lease_token = NULL); the plan patch is a
      // plain row write (already terminal succeeded, no lease).
      ...(input.applyRunTerminal
        ? [
            d1UpsertRunStmt(
              this.#orm,
              applyRunType(input.applyRunTerminal),
              input.applyRunTerminal,
            ),
          ]
        : []),
      ...(input.planRunApplied
        ? [
            d1UpsertRunStmt(
              this.#orm,
              planRunType(input.planRunApplied),
              input.planRunApplied,
            ),
          ]
        : []),
      this.#orm
        .update(schema.capsules)
        .set({
          currentStateVersionId: updated.currentStateVersionId ?? null,
          currentStateGeneration: updated.currentStateGeneration,
          currentOutputId: updated.currentOutputId ?? null,
          status: updated.status,
          recordJson: capsuleWithoutPhysicalOwnership(updated),
          updatedAt: updated.updatedAt,
        })
        .where(eq(schema.capsules.id, updated.id)),
    ];
    try {
      await this.#orm.batch(
        statements as [(typeof statements)[number], ...typeof statements],
      );
    } catch (error) {
      if (isD1RunLeaseLostError(error)) {
        return { applyRunLeaseLost: true };
      }
      if (isD1CapsuleStateGuardError(error)) {
        const actual = await this.getCapsule(capsulePatch.id);
        if (!actual) return { capsule: undefined };
        throw new CapsuleStateVersionGuardConflict({
          id: capsulePatch.id,
          expectedCurrentStateVersionId: guard.currentStateVersionId,
          actualCurrentStateVersionId: actual.currentStateVersionId,
          expectedStatus: guard.status,
          actualStatus: actual.status,
        });
      }
      throw error;
    }
    return { capsule: updated };
  }

  async commitRecoveredState(input: CommitRecoveredStateInput): Promise<CommitRecoveredStateResult> {
    assertD1AtomicCommitBatch(this.db, "commitRecoveredState");
    await assertRecoveryCommitCandidate(input);
    await this.#ensureSchema();
    const capsule = await this.getCapsule(input.expectedCapsule.id);
    const existingRun = await this.getStateRecoveryRun(input.recoveryRun.id);
    const existingStateVersion = await this.getStateVersion(input.stateVersion.id);
    const existingActivityRow = await this.#orm.select({ json: schema.auditEvents.recordJson })
      .from(schema.auditEvents).where(eq(schema.auditEvents.id, input.activity.id)).get();
    const existingActivity = existingActivityRow?.json as ActivityEvent | undefined;
    const currentEpoch = await this.getCapsuleExecutionAuthorityEpoch(input.expectedCapsule.id);
    if (exactRecoveryReplay(existingRun, input, existingStateVersion, capsule, currentEpoch, existingActivity)) {
      return { status: "replayed", run: existingRun!, stateVersion: existingStateVersion!, capsule: capsule! };
    }
    const [installConfig, storedInstallConfig, source, sourceSnapshot, planRun, failedApplyRun,
      workspaceManagement, executionAuthorityEpoch, runRows, generationRow] = await Promise.all([
      this.getInstallConfig(input.expectedInstallConfig.id),
      this.#getRawInstallConfig(input.expectedInstallConfig.id),
      this.getSource(input.expectedSource.id),
      this.getSourceSnapshot(input.expectedSourceSnapshot.id),
      this.getPlanRun(input.expectedPlanRun.id),
      this.getApplyRun(input.expectedFailedApplyRun.id),
      this.getWorkspaceManagement(input.expectedCapsule.workspaceId),
      this.getCapsuleExecutionAuthorityEpoch(input.expectedCapsule.id),
      this.#orm.select({
        id: schema.runs.id,
        workspaceId: schema.runs.workspaceId,
        capsuleId: schema.runs.capsuleId,
        type: schema.runs.type,
        status: schema.runs.status,
        leaseToken: schema.runs.leaseToken,
        json: schema.runs.runJson,
      }).from(schema.runs)
        .where(eq(schema.runs.capsuleId, input.expectedCapsule.id)).all(),
      this.#orm.select({ id: schema.stateVersions.id }).from(schema.stateVersions)
        .where(and(eq(schema.stateVersions.capsuleId, input.expectedCapsule.id),
          eq(schema.stateVersions.environment, input.expectedCapsule.environment),
          eq(schema.stateVersions.generation, 1))).get(),
    ]);
    const planPhysicalRow = runRows.find((row) => row.id === input.expectedPlanRun.id);
    const storedPlanRun = planPhysicalRow && d1StoredRunFromD1Value(planPhysicalRow.json);
    const planPhysicalMatches = planPhysicalRow?.workspaceId === input.expectedCapsule.workspaceId &&
      planPhysicalRow.capsuleId === input.expectedCapsule.id && planPhysicalRow.type === "plan" &&
      planPhysicalRow.status === "succeeded" && planPhysicalRow.leaseToken === null &&
      storedPlanRun !== undefined && isPlanRunRecord(storedPlanRun) &&
      storedPlanRun?.id === planPhysicalRow.id &&
      storedPlanRun.workspaceId === planPhysicalRow.workspaceId &&
      storedPlanRun.capsuleId === planPhysicalRow.capsuleId &&
      storedPlanRun.status === planPhysicalRow.status;
    const failedApplyPhysicalRow = runRows.find((row) => row.id === input.expectedFailedApplyRun.id);
    const storedFailedApplyRun = failedApplyPhysicalRow && d1StoredRunFromD1Value(failedApplyPhysicalRow.json);
    const failedApplyPhysicalMatches = failedApplyPhysicalRow?.workspaceId === input.expectedCapsule.workspaceId &&
      failedApplyPhysicalRow.capsuleId === input.expectedCapsule.id && failedApplyPhysicalRow.type === "apply" &&
      failedApplyPhysicalRow.status === "failed" && failedApplyPhysicalRow.leaseToken === null &&
      storedFailedApplyRun !== undefined && isApplyRunRecord(storedFailedApplyRun) &&
      storedFailedApplyRun?.id === failedApplyPhysicalRow.id &&
      storedFailedApplyRun.workspaceId === failedApplyPhysicalRow.workspaceId &&
      storedFailedApplyRun.capsuleId === failedApplyPhysicalRow.capsuleId &&
      storedFailedApplyRun.status === failedApplyPhysicalRow.status;
    const projectedInstallConfig = storedInstallConfig &&
      publicStoredInstallConfig(storedInstallConfig);
    const projectedPlanRun = storedPlanRun && planPhysicalMatches && isPlanRunRecord(storedPlanRun)
      ? publicStoredRun(storedPlanRun) as PlanRun
      : undefined;
    const projectedFailedApplyRun = storedFailedApplyRun && failedApplyPhysicalMatches &&
      isApplyRunRecord(storedFailedApplyRun)
      ? publicStoredRun(storedFailedApplyRun) as ApplyRun
      : undefined;
    const observed = {
      capsule,
      installConfig: stableStringify(installConfig) === stableStringify(projectedInstallConfig)
        ? projectedInstallConfig : undefined,
      source, sourceSnapshot,
      planRun: stableStringify(planRun) === stableStringify(projectedPlanRun)
        ? projectedPlanRun : undefined,
      failedApplyRun: stableStringify(failedApplyRun) === stableStringify(projectedFailedApplyRun)
        ? projectedFailedApplyRun : undefined,
      workspaceManagement: workspaceManagement?.managementState === "active"
        ? workspaceManagement as WorkspaceManagementAuthority : undefined,
      executionAuthorityEpoch, existingRun, existingStateVersion,
      existingGenerationOne: generationRow ? input.stateVersion : undefined,
      existingActivity,
      runsForCapsule: runRows.map((row) => row.json as StoredRunRecord),
    };
    if (!recoveryObservationMatches(input, observed)) return { status: "conflict" };
    const updated: Capsule = {
      ...capsule!, currentStateVersionId: input.stateVersion.id,
      currentStateGeneration: 1, currentOutputId: undefined,
      status: "error", updatedAt: input.recoveryRun.finishedAt!,
    };
    const run = input.recoveryRun;
    const state = input.stateVersion;
    try {
      await this.#orm.batch([
        d1RecoveredStateCandidateGuardStmt(this.#orm, input, {
          installConfig: storedInstallConfig,
          planRun: storedPlanRun,
          failedApplyRun: storedFailedApplyRun,
        }),
        this.#orm.insert(schema.runs).values({
          id: run.id, runGroupId: null, workspaceId: run.workspaceId,
          sourceId: null, capsuleId: run.capsuleId ?? null,
          environment: run.environment ?? null, type: "state_recovery",
          status: "succeeded", leaseToken: null, heartbeatAt: null,
          runJson: run, createdAt: run.createdAt,
        }),
        this.#orm.insert(schema.stateVersions).values({
          id: state.id, workspaceId: state.workspaceId, capsuleId: state.capsuleId,
          environment: state.environment, generation: 1, stateRef: state.stateRef,
          digest: state.digest, createdByRunId: run.id, createdAt: state.createdAt,
        }),
        this.#orm.insert(schema.auditEvents).values({
          id: input.activity.id, workspaceId: input.activity.workspaceId,
          actorId: input.activity.actorId ?? null, action: input.activity.action,
          targetType: input.activity.targetType, targetId: input.activity.targetId,
          runId: input.activity.runId ?? null, recordJson: input.activity,
          createdAt: input.activity.createdAt,
        }),
        this.#orm.update(schema.capsules).set({
          currentStateVersionId: state.id, currentStateGeneration: 1,
          currentOutputId: null, status: "error", recordJson: capsuleWithoutPhysicalOwnership(updated),
          updatedAt: updated.updatedAt,
          executionAuthorityEpoch: input.expectedExecutionAuthorityEpoch + 1,
        }).where(and(eq(schema.capsules.id, updated.id),
          eq(schema.capsules.executionAuthorityEpoch, input.expectedExecutionAuthorityEpoch),
          eq(schema.capsules.recordJson, input.expectedCapsule))),
      ]);
    } catch (error) {
      // The batch may have committed before its acknowledgement was lost.
      // Read back the exact same-key row; never dispatch or blindly repeat it.
      const [readRun, readState, readCapsule, readEpoch, readActivityRow] = await Promise.all([
        this.getStateRecoveryRun(run.id), this.getStateVersion(state.id), this.getCapsule(updated.id),
        this.getCapsuleExecutionAuthorityEpoch(updated.id),
        this.#orm.select({ json: schema.auditEvents.recordJson }).from(schema.auditEvents)
          .where(eq(schema.auditEvents.id, input.activity.id)).get(),
      ]);
      if (exactRecoveryReplay(readRun, input, readState, readCapsule, readEpoch, readActivityRow?.json as ActivityEvent | undefined)) {
        return { status: "replayed", run: readRun!, stateVersion: readState!, capsule: readCapsule! };
      }
      if (isD1CapsuleStateGuardError(error) || isD1RecoveryCandidateGuardError(error)) return { status: "conflict" };
      throw error;
    }
    return { status: "committed", run, stateVersion: state, capsule: updated };
  }

  async commitRestoredState(
    input: CommitRestoredStateInput,
  ): Promise<CommitRestoredStateResult> {
    assertD1AtomicCommitBatch(this.db, "commitRestoredState");
    await validateCommitRestoredStateInterfaceMaterialization(input);
    await this.#ensureSchema();
    const { capsulePatch } = input;
    const row = await this.#orm
      .select({ leaseToken: schema.runs.leaseToken })
      .from(schema.runs)
      .where(
        and(
          eq(schema.runs.id, input.restoreRunTerminal.id),
          eq(schema.runs.type, RUN_KIND_RESTORE),
        ),
      )
      .get();
    if (row?.leaseToken !== input.restoreRunLeaseToken) {
      return { restoreRunLeaseLost: true };
    }
    const current = await this.getCapsule(capsulePatch.id);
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
    const updated: Capsule = { ...current, ...capsulePatch.patch };
    const replacement = input.interfaceMaterializationReplacement;
    const statements = [
      d1RunLeaseGuardStmt(
        this.#orm,
        input.restoreRunTerminal.id,
        input.restoreRunLeaseToken,
        [RUN_KIND_RESTORE],
      ),
      d1RunIdentityGuardStmt(
        this.#orm,
        input.restoreRunTerminal,
        RUN_KIND_RESTORE,
      ),
      d1CapsuleRestoredStateGuardStmt(
        this.#orm,
        capsulePatch.id,
        guard.currentStateVersionId,
        guard.currentStateGeneration,
        guard.status,
      ),
      ...(replacement
        ? [
            d1InsertOrAdoptCapsuleInterfaceMaterializationIntentStmt(
              this.#orm,
              replacement.intent,
              input.restoreRunTerminal.restoredFromStateVersionId,
            ),
            this.#orm
              .update(schema.capsuleInterfaceMaterializationIntents)
              .set({
                status: "completed",
                leaseToken: null,
                leaseExpiresAt: null,
                errorJson: null,
                receiptJson: sql`json_object(
                  'disposition', 'superseded_before_materialization',
                  'blueprintsDigest', ${schema.capsuleInterfaceMaterializationIntents.blueprintsDigest},
                  'completedAt', ${replacement.intent.createdAt}
                )`,
                updatedAt: replacement.intent.createdAt,
                completedAt: replacement.intent.createdAt,
                deadLetteredAt: null,
              })
              .where(
                and(
                  eq(
                    schema.capsuleInterfaceMaterializationIntents.capsuleId,
                    replacement.intent.capsuleId,
                  ),
                  eq(
                    schema.capsuleInterfaceMaterializationIntents.status,
                    "pending",
                  ),
                  ne(
                    schema.capsuleInterfaceMaterializationIntents.id,
                    replacement.intent.id,
                  ),
                ),
              ),
          ]
        : []),
      d1UpsertStateVersionStmt(this.#orm, input.stateVersion),
      ...(input.output ? [d1UpsertOutputStmt(this.#orm, input.output)] : []),
      d1UpsertRunStmt(this.#orm, RUN_KIND_RESTORE, input.restoreRunTerminal),
      this.#orm
        .update(schema.capsules)
        .set({
          currentStateVersionId: updated.currentStateVersionId ?? null,
          currentStateGeneration: updated.currentStateGeneration,
          currentOutputId: updated.currentOutputId ?? null,
          status: updated.status,
          recordJson: capsuleWithoutPhysicalOwnership(updated),
          updatedAt: updated.updatedAt,
        })
        .where(eq(schema.capsules.id, updated.id)),
    ];
    try {
      await this.#orm.batch(
        statements as [(typeof statements)[number], ...typeof statements],
      );
    } catch (error) {
      if (isD1RunLeaseLostError(error)) {
        return { restoreRunLeaseLost: true };
      }
      if (isD1CapsuleStateGuardError(error)) {
        const actual = await this.getCapsule(capsulePatch.id);
        if (!actual) return { capsule: undefined };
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
      }
      throw error;
    }
    return { capsule: updated };
  }

  // -- ProviderConnection (+ sealed secret blob) --------------------------------------

  async putConnection(
    connection: ProviderConnection,
  ): Promise<ProviderConnection> {
    await this.#ensureSchema();
    const ownershipColumnAvailable = await this.#v77Column("connections", "owner_account_id");
    const values = {
      id: connection.id,
      workspaceId: connection.workspaceId ?? null,
      provider: connection.provider,
      status: connection.status,
      connectionJson: connection,
      createdAt: connection.createdAt,
      updatedAt: connection.updatedAt,
    };
    if (ownershipColumnAvailable) await this.#drizzleUpsert(schema.connections, values);
    else await this.#drizzleUpsert(legacyConnectionGuardTable, { ...values, connectionJson: JSON.stringify(connection) });
    if (ownershipColumnAvailable) await this.#initializeConnectionPhysicalOwner(connection);
    return connection;
  }

  async createConnectionRegistration(
    input: CreateConnectionRegistrationInput,
  ): Promise<boolean> {
    // Snapshot and validate before the first await. The durable adapter must
    // never retain caller-owned mutable Connection/blob objects across an
    // asynchronous D1 operation.
    const {
      connection,
      secretBlob,
      expectedWorkspaceManagementAuthority,
      actorAuthority,
    } = prepareConnectionRegistration(input);
    assertD1AtomicCommitBatch(this.db, "createConnectionRegistration");
    await this.#ensureSchema();
    const ownershipColumnAvailable = await this.#v77Column("connections", "owner_account_id");
    const connectionOwnerAccountId = connection.scope === "personal"
      ? connection.ownerAccountId
      : connection.scope === "workspace" && connection.workspaceId
        ? actorAuthority?.expectedWorkspace.ownerUserId ?? (await this.getWorkspace(connection.workspaceId))?.ownerUserId
        : undefined;


    // Match the other durable adapters' classification order: an occupied
    // identity is only a create-only false result when the captured Workspace
    // is currently admissible. The in-batch guard below remains authoritative
    // for a drain/epoch race after this read.
    if (connection.workspaceId !== undefined) {
      await this.#assertWorkspaceManagementAdmission(
        connection.workspaceId,
        expectedWorkspaceManagementAuthority,
      );
    }
    // The pure model check is only a cheap classification aid. The final
    // actor/Workspace snapshot guard below remains authoritative for a member
    // suspension or Workspace replacement that races this preparation.
    if (
      actorAuthority !== null &&
      !workspaceAccountAuthorityAllowed(actorAuthority)
    ) {
      return false;
    }

    // Existing identities are observation-only. In particular, an orphan
    // secret blob owned by this Connection id blocks a metadata-only retry,
    // and a blob id collision blocks a different Connection's pair.
    if (
      await d1ConnectionRegistrationHasCollision(
        this.#orm,
        connection.id,
        secretBlob?.id,
      )
    ) {
      return false;
    }

    const connectionInsert = this.#orm
      .insert(legacyConnectionGuardTable)
      .values({
        id: connection.id,
        workspaceId: connection.workspaceId ?? null,
        provider: connection.provider,
        status: connection.status,
        connectionJson: JSON.stringify(connection),
        createdAt: connection.createdAt,
        updatedAt: connection.updatedAt,
      });
    const statements = [
      ...(connection.workspaceId === undefined
        ? []
        : [
            d1ConnectionRegistrationWorkspaceGuardStmt(
              this.#orm,
              connection.workspaceId,
              connection.id,
              expectedWorkspaceManagementAuthority,
            ),
          ]),
      ...(actorAuthority === null
        ? []
        : [
            d1ConnectionActorAuthorityGuardStmt(
              this.#orm,
              actorAuthority,
              expectedWorkspaceManagementAuthority,
            ),
          ]),
      d1ConnectionRegistrationIdentityGuardStmt(
        this.#orm,
        connection.id,
        secretBlob?.id,
      ),
      connectionInsert,
      ...(ownershipColumnAvailable && connectionOwnerAccountId ? [
        this.#orm.update(schema.connections).set({ ownerAccountId: connectionOwnerAccountId })
          .where(eq(schema.connections.id, connection.id)),
      ] : []),
      ...(secretBlob === undefined
        ? []
        : [
            this.#orm.insert(schema.secretBlobs).values({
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
            }),
          ]),
    ];

    try {
      await this.#orm.batch(
        statements as [(typeof statements)[number], ...typeof statements],
      );
      return true;
    } catch (error) {
      // Plain inserts intentionally expose a raced id/owner/blob collision so
      // D1 rolls the whole batch back. Never retry or recapture after that
      // acknowledgement; the create-only result is simply false.
      if (isD1ConnectionActorGuardError(error)) return false;
      if (isD1ConnectionRegistrationCollisionError(error)) return false;
      if (isD1ConnectionRegistrationIdentityGuardError(error)) return false;
      if (
        connection.workspaceId !== undefined &&
        isD1ConnectionRegistrationWorkspaceGuardError(error)
      ) {
        throw new WorkspaceManagementAdmissionConflictError(
          connection.workspaceId,
        );
      }
      throw error;
    }
  }

  async createConnectionIfAbsent(
    connection: ProviderConnection,
  ): Promise<boolean> {
    await this.#ensureSchema();
    const ownershipColumnAvailable = await this.#v77Column("connections", "owner_account_id");
    const inserted = await this.#orm
      .insert(ownershipColumnAvailable ? schema.connections : legacyConnectionGuardTable)
      .values({
        id: connection.id,
        workspaceId: connection.workspaceId ?? null,
        provider: connection.provider,
        status: connection.status,
        connectionJson: ownershipColumnAvailable ? connection : JSON.stringify(connection),
        createdAt: connection.createdAt,
        updatedAt: connection.updatedAt,
      })
      .onConflictDoNothing({ target: schema.connections.id })
      .run();
    if (changes(inserted as D1Result) > 0) await this.#initializeConnectionPhysicalOwner(connection);
    return changes(inserted as D1Result) > 0;
  }

  async replaceConnectionIfUnchanged(
    expected: ProviderConnection,
    replacement: ProviderConnection,
  ): Promise<boolean> {
    if (replacement.id !== expected.id || replacement.ownerAccountId !== expected.ownerAccountId) return false;
    await this.#ensureSchema();
    const ownerColumnAvailable = await this.#v77Column("connections", "owner_account_id");
    const result = await this.#orm
      .update(schema.connections)
      .set({
        workspaceId: replacement.workspaceId ?? null,
        provider: replacement.provider,
        status: replacement.status,
        ...(ownerColumnAvailable && replacement.ownerAccountId !== undefined
          ? { ownerAccountId: replacement.ownerAccountId }
          : {}),
        connectionJson: replacement,
        createdAt: replacement.createdAt,
        updatedAt: replacement.updatedAt,
      })
      .where(
        and(
          eq(schema.connections.id, expected.id),
          d1ConnectionSnapshotJsonWhere(expected, ownerColumnAvailable),
        ),
      )
      .run();
    return changes(result as D1Result) > 0;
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
    // Snapshot and validate before the first await. The revocation CAS must
    // never retain caller-owned mutable Connection/authority objects while D1
    // schema work and the atomic delete batch are pending.
    const {
      expectedConnection,
      expectedWorkspaceManagementAuthority,
      actorAuthority,
    } = prepareConnectionRevocation(input);
    assertD1AtomicCommitBatch(this.db, "revokeConnectionIfUnchanged");
    await this.#ensureSchema();
    const ownerColumnAvailable = await this.#v77Column("connections", "owner_account_id");

    // Match the other durable adapters' classification order: a missing or
    // stale row is an observation-only false result, while a Workspace that
    // stopped accepting management work is a typed admission conflict. The
    // in-batch guards below remain authoritative for races after these reads.
    if (expectedConnection.workspaceId !== undefined) {
      await this.#assertWorkspaceManagementAdmission(
        expectedConnection.workspaceId,
        expectedWorkspaceManagementAuthority,
      );
    }
    // Keep the pure actor policy as a preflight classification only; the
    // in-batch exact Workspace/member guard below is the mutation authority.
    if (
      actorAuthority !== null &&
      !workspaceAccountAuthorityAllowed(actorAuthority)
    ) {
      return false;
    }
    const current = await this.getConnection(expectedConnection.id);
    if (!(await this.#connectionSnapshotMatches(current, expectedConnection))) {
      return false;
    }

    const statements = [
      ...(expectedConnection.workspaceId === undefined
        ? []
        : [
            d1ConnectionRevocationWorkspaceGuardStmt(
              this.#orm,
              expectedConnection.workspaceId,
              expectedWorkspaceManagementAuthority,
            ),
          ]),
      ...(actorAuthority === null
        ? []
        : [
            d1ConnectionActorAuthorityGuardStmt(
              this.#orm,
              actorAuthority,
              expectedWorkspaceManagementAuthority,
            ),
          ]),
      d1ConnectionRevocationSnapshotGuardStmt(this.#orm, expectedConnection, ownerColumnAvailable),
      // Delete whatever material is currently attached to this exact
      // Connection. Its blob id may have rotated since the caller observed
      // the Connection; a blob-id CAS would incorrectly preserve the secret.
      this.#orm
        .delete(schema.secretBlobs)
        .where(eq(schema.secretBlobs.connectionId, expectedConnection.id)),
      this.#orm
        .delete(schema.connections)
        .where(d1ConnectionRevocationSnapshotWhere(expectedConnection, ownerColumnAvailable)),
    ];

    try {
      const results = await this.#orm.batch(
        statements as [(typeof statements)[number], ...typeof statements],
      );
      return changes(results[results.length - 1] as D1Result) > 0;
    } catch (error) {
      // A failed guard aborts the whole batch. Management failure is distinct
      // from an exact-row CAS miss; unexpected D1 errors remain visible.
      if (isD1ConnectionActorGuardError(error)) return false;
      if (
        expectedConnection.workspaceId !== undefined &&
        isD1ConnectionRevocationWorkspaceGuardError(error)
      ) {
        throw new WorkspaceManagementAdmissionConflictError(
          expectedConnection.workspaceId,
        );
      }
      if (isD1ConnectionRevocationSnapshotGuardError(error)) return false;
      throw error;
    }
  }

  async commitConnectionTestResult(
    input: CommitConnectionTestResultInput,
  ): Promise<boolean> {
    // Snapshot and validate before the first await. Verification may only
    // publish result fields for the exact Connection/blob state that was
    // tested; caller-owned objects must not remain live across D1 work.
    const {
      expectedConnection,
      expectedSecretBlob,
      replacement,
      replacementSecretBlob,
      expectedWorkspaceManagementAuthority,
      actorAuthority,
    } = prepareConnectionTestResult(input);
    assertD1AtomicCommitBatch(this.db, "commitConnectionTestResult");
    await this.#ensureSchema();
    const ownerColumnAvailable = await this.#v77Column("connections", "owner_account_id");

    // Keep classification consistent with the other durable adapters: a
    // stopped or epoch-advanced Workspace is an admission conflict, while a
    // missing/stale Connection or blob is an observation-only false result.
    if (expectedConnection.workspaceId !== undefined) {
      await this.#assertWorkspaceManagementAdmission(
        expectedConnection.workspaceId,
        expectedWorkspaceManagementAuthority,
      );
    }
    // Keep this read-free policy check separate from the authoritative
    // same-batch Workspace/member snapshot guard below.
    if (
      actorAuthority !== null &&
      !workspaceAccountAuthorityAllowed(actorAuthority)
    ) {
      return false;
    }
    const current = await this.getConnection(expectedConnection.id);
    if (!(await this.#connectionSnapshotMatches(current, expectedConnection))) {
      return false;
    }
    const currentBlob = (await this.getSecretBlob(expectedConnection.id)) ?? null;
    if (JSON.stringify(currentBlob) !== JSON.stringify(expectedSecretBlob)) {
      return false;
    }

    const statements = [
      ...(expectedConnection.workspaceId === undefined
        ? []
        : [
            d1ConnectionRevocationWorkspaceGuardStmt(
              this.#orm,
              expectedConnection.workspaceId,
              expectedWorkspaceManagementAuthority,
            ),
          ]),
      ...(actorAuthority === null
        ? []
        : [
            d1ConnectionActorAuthorityGuardStmt(
              this.#orm,
              actorAuthority,
              expectedWorkspaceManagementAuthority,
            ),
          ]),
      d1ConnectionTestResultSnapshotGuardStmt(
        this.#orm,
        expectedConnection,
        expectedSecretBlob,
        ownerColumnAvailable,
      ),
      ...(replacementSecretBlob ? [this.#orm.update(schema.secretBlobs).set({
        ciphertext: replacementSecretBlob.ciphertext, encryptedDek: replacementSecretBlob.encryptedDek,
        nonce: replacementSecretBlob.nonce, aad: replacementSecretBlob.aad,
        keyVersion: replacementSecretBlob.keyVersion, rotatedAt: replacementSecretBlob.rotatedAt ?? null,
        blobJson: replacementSecretBlob,
      }).where(eq(schema.secretBlobs.connectionId, expectedConnection.id))] : []),
      this.#orm
        .update(schema.connections)
        .set({
          workspaceId: replacement.workspaceId ?? null,
          provider: replacement.provider,
          status: replacement.status,
          ...(ownerColumnAvailable && replacement.ownerAccountId !== undefined
            ? { ownerAccountId: replacement.ownerAccountId }
            : {}),
          connectionJson: replacement,
          createdAt: replacement.createdAt,
          updatedAt: replacement.updatedAt,
        })
        .where(d1ConnectionRevocationSnapshotWhere(expectedConnection, ownerColumnAvailable)),
    ];

    try {
      const results = await this.#orm.batch(
        statements as [(typeof statements)[number], ...typeof statements],
      );
      return changes(results[results.length - 1] as D1Result) > 0;
    } catch (error) {
      // Guard failures roll back the update and classify only their own
      // expected outcome; all unrelated D1 errors remain visible.
      if (isD1ConnectionActorGuardError(error)) return false;
      if (
        expectedConnection.workspaceId !== undefined &&
        isD1ConnectionTestResultWorkspaceGuardError(error)
      ) {
        throw new WorkspaceManagementAdmissionConflictError(
          expectedConnection.workspaceId,
        );
      }
      if (isD1ConnectionTestResultSnapshotGuardError(error)) return false;
      throw error;
    }
  }

  async getConnection(id: string): Promise<ProviderConnection | undefined> {
    const connection = await this.#drizzleFirstJson<ProviderConnection>(
      schema.connections,
      schema.connections.connectionJson,
      eq(schema.connections.id, id),
    );
    return connection ? (await this.#withConnectionOwners([connection]))[0] : undefined;
  }

  async listConnections(
    workspaceId: string,
  ): Promise<readonly ProviderConnection[]> {
    return await this.#withConnectionOwners(await this.#drizzleManyJson<ProviderConnection>(
      schema.connections,
      schema.connections.connectionJson,
      {
        where: eq(schema.connections.workspaceId, workspaceId),
        orderBy: [
          asc(schema.connections.createdAt),
          asc(schema.connections.id),
        ],
      },
    ));
  }

  async listConnectionsPage(
    workspaceId: string,
    params: PageParams,
  ): Promise<Page<ProviderConnection>> {
    const limit = clampPageLimit(params.limit);
    const rows = await this.#drizzleManyJson<ProviderConnection>(
      schema.connections,
      schema.connections.connectionJson,
      {
        where: d1KeysetWhere(
          eq(schema.connections.workspaceId, workspaceId),
          schema.connections.createdAt,
          schema.connections.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [
          asc(schema.connections.createdAt),
          asc(schema.connections.id),
        ],
        limit: limit + 1,
      },
    );
    return pageFromProbe(await this.#withConnectionOwners(rows), limit);
  }

  async listOperatorConnections(): Promise<readonly ProviderConnection[]> {
    const rows = await this.#drizzleManyJson<ProviderConnection>(
      schema.connections,
      schema.connections.connectionJson,
      {
        where: isNull(schema.connections.workspaceId),
        orderBy: [
          asc(schema.connections.createdAt),
          asc(schema.connections.id),
        ],
      },
    );
    return await this.#withConnectionOwners(rows.filter((row) => row.scope === "operator"));
  }

  async deleteConnection(id: string): Promise<boolean> {
    return await this.#drizzleDelete(
      schema.connections,
      eq(schema.connections.id, id),
    );
  }

  async putSecretBlob(blob: StoredSecretBlob): Promise<StoredSecretBlob> {
    // Sealed ciphertext only; keyed by connection id and intentionally NOT on
    // any list path so the blob is never list-indexable.
    await this.#drizzleUpsert(
      schema.secretBlobs,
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
      schema.secretBlobs.connectionId,
    );
    return blob;
  }

  async createSecretBlobIfAbsent(blob: StoredSecretBlob): Promise<boolean> {
    await this.#ensureSchema();
    const inserted = await this.#orm
      .insert(schema.secretBlobs)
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
      .onConflictDoNothing({ target: schema.secretBlobs.connectionId })
      .run();
    return changes(inserted as D1Result) > 0;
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
    await this.#ensureSchema();
    // One conditional UPDATE over the full sealed-material identity: the
    // previous row stays intact until the new one commits, and a concurrent
    // writer's row is never overwritten.
    const updated = await this.#orm
      .update(schema.secretBlobs)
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
      .where(d1ConnectionTestResultSecretBlobWhere(expected))
      .run();
    return changes(updated as D1Result) > 0;
  }

  async getSecretBlob(
    connectionId: string,
  ): Promise<StoredSecretBlob | undefined> {
    return await this.#drizzleFirstJson<StoredSecretBlob>(
      schema.secretBlobs,
      schema.secretBlobs.blobJson,
      eq(schema.secretBlobs.connectionId, connectionId),
    );
  }

  async deleteSecretBlob(connectionId: string): Promise<boolean> {
    return await this.#drizzleDelete(
      schema.secretBlobs,
      eq(schema.secretBlobs.connectionId, connectionId),
    );
  }

  // -- Source (+ snapshots) ---------------------------------------------------

  async putSource(source: StoredSource): Promise<StoredSource> {
    await this.#ensureSchema();
    const values = {
      id: source.id,
      workspaceId: source.workspaceId,
      status: source.status,
      recordJson: source,
      createdAt: source.createdAt,
      updatedAt: source.updatedAt,
    };
    const written = await this.#orm.insert(schema.sources).values(values)
      .onConflictDoUpdate({
        target: schema.sources.id,
        set: values,
        setWhere: sql`${schema.sources.workspaceId} = ${source.workspaceId}
          AND json_valid(${schema.sources.recordJson}) = 1
          AND json_extract(${schema.sources.recordJson}, '$.id') = ${schema.sources.id}
          AND json_extract(${schema.sources.recordJson}, '$.workspaceId') = ${schema.sources.workspaceId}
          AND json_extract(${schema.sources.recordJson}, '$.ownerCapsuleId') IS ${source.ownerCapsuleId ?? null}
          AND json_extract(${schema.sources.recordJson}, '$.createdByInstallPlanId') IS ${source.createdByInstallPlanId ?? null}`,
      }).run();
    if (changes(written as D1Result) !== 1) {
      throw new SourceOwnershipConflictError(source.id);
    }
    return source;
  }

  async rotateSourceHookSecret(input: SourceHookSecretRotationInput): Promise<SourceHookSecretRotationResult> {
    assertSourceHookSecretRotationInput(input);
    await this.#ensureSchema();
    const expected = input.expectedSource;
    const row = await this.#readD1StoredSourceRow(expected.id);
    const current = row ? sourceFromD1Row(row) : undefined;
    if (!current || stableStringify(current) !== stableStringify(expected)) {
      return { status: "conflict" };
    }
    const source = { ...current, hookSecretHash: input.hookSecretHash, updatedAt: input.updatedAt };
    const event = input.activity;
    // Both statements carry the same exact Source/Workspace predicate. D1
    // executes the batch in one transaction: an Activity id collision rolls
    // back the Source mutation, and a lost Source CAS inserts no Activity.
    const predicate = `id = ? and space_id = ? and status = ? and created_at = ?
      and updated_at = ? and record_json = ?
      and exists (select 1 from workspaces where workspaces.id = sources.space_id
        and workspaces.management_state = 'active' and workspaces.management_epoch = ?)`;
    const guard = [expected.id, expected.workspaceId, expected.status,
      expected.createdAt, expected.updatedAt, JSON.stringify(expected),
      input.expectedWorkspaceManagementAuthority.managementEpoch];
    const results = await this.db.batch([
      this.db.prepare(`insert into audit_events
        (id, space_id, actor_id, action, target_type, target_id, run_id, record_json, created_at)
        select ?, ?, ?, ?, ?, ?, ?, ?, ?
        where exists (select 1 from sources where ${predicate})`)
        .bind(event.id, event.workspaceId, event.actorId ?? null, event.action,
          event.targetType, event.targetId, event.runId ?? null,
          JSON.stringify(event), event.createdAt, ...guard),
      this.db.prepare(`update sources set record_json = ?, updated_at = ? where ${predicate}`)
        .bind(JSON.stringify(source), source.updatedAt, ...guard),
    ]);
    if (changes(results[1] as D1Result) > 0) return { status: "rotated", source };
    const afterRow = await this.#readD1StoredSourceRow(expected.id);
    const after = afterRow ? sourceFromD1Row(afterRow) : undefined;
    if (!after || stableStringify(after) !== stableStringify(expected)) return { status: "conflict" };
    await this.#assertWorkspaceManagementAdmission(expected.workspaceId, input.expectedWorkspaceManagementAuthority);
    return { status: "conflict" };
  }

  async writeSourceConfiguration(
    input: SourceConfigurationWriteInput,
  ): Promise<SourceConfigurationWriteResult> {
    assertSourceConfigurationWriteInput(input);
    await this.#ensureSchema();

    const source = input.source;
    const ownerMatches = input.expectedOwnerCapsule ? and(
      exists(this.#orm.select({ id: schema.capsules.id }).from(schema.capsules).where(and(
        eq(schema.capsules.id, input.expectedOwnerCapsule.id),
        eq(schema.capsules.workspaceId, source.workspaceId),
        eq(schema.capsules.sourceId, source.id),
        eq(schema.capsules.recordJson, input.expectedOwnerCapsule),
      ))),
      input.expectedSource?.ownerCapsuleId === undefined ? notExists(
        this.#orm.select({ id: schema.capsules.id }).from(schema.capsules).where(and(
          ne(schema.capsules.id, input.expectedOwnerCapsule.id),
          d1CapsuleReferencesSourceWhere(source.workspaceId, source.id),
          ne(schema.capsules.status, "destroyed"),
        )),
      ) : undefined,
    ) : undefined;
    if (input.expectedOwnerCapsule && stableStringify(await this.getCapsule(input.expectedOwnerCapsule.id)) !==
      stableStringify(input.expectedOwnerCapsule)) return { status: "conflict" };
    const currentRow = await this.#readD1StoredSourceRow(source.id);
    const current = currentRow ? sourceFromD1Row(currentRow) : undefined;
    if (currentRow !== undefined && current === undefined) {
      // A physically present row whose indexed identity/redundant columns do
      // not agree with record_json is immutable corruption. Do not treat it as
      // missing (which could turn this into CREATE) or as a replay/admission
      // result that lets a caller repair ownership through this path.
      return { status: "conflict" };
    }
    if (current && (current.ownerCapsuleId !== source.ownerCapsuleId ||
      current.createdByInstallPlanId !== source.createdByInstallPlanId)) {
      return { status: "conflict" };
    }

    // A replay is an observation-only read. It must remain available after a
    // Workspace starts draining, and therefore intentionally precedes every
    // management-admission check below.
    if (
      current !== undefined &&
      stableStringify(current) === stableStringify(source)
    ) {
      return { status: "replayed", source: current };
    }

    if (input.expectedSource !== undefined) {
      // An expected update is an exact CAS. A missing or changed row is a
      // normal configuration conflict, not an opportunity to create/rebind it.
      if (
        current === undefined ||
        stableStringify(current) !== stableStringify(input.expectedSource)
      ) {
        return { status: "conflict" };
      }

      const updated = await this.#orm
        .update(schema.sources)
        .set({
          status: source.status,
          recordJson: source,
          createdAt: source.createdAt,
          updatedAt: source.updatedAt,
        })
        .where(
          and(
            eq(schema.sources.id, source.id),
            // The persisted owner, not the incoming payload, is the
            // Workspace authority for this mutation.
            eq(schema.sources.workspaceId, source.workspaceId),
            eq(schema.sources.recordJson, input.expectedSource),
            ownerMatches,
            d1WorkspaceManagementAdmissionExists(
              this.#orm,
              source.workspaceId,
              input.expectedWorkspaceManagementAuthority,
            ),
          ),
        )
        .run();
      if (changes(updated as D1Result) > 0) {
        return { status: "updated", source };
      }

      // The conditional update can lose a race to another writer. Re-read
      // first for the exact candidate replay; only an unchanged expected row
      // then lets us classify the failed Workspace admission.
      const afterRow = await this.#readD1StoredSourceRow(source.id);
      const after = afterRow ? sourceFromD1Row(afterRow) : undefined;
      if (afterRow !== undefined && after === undefined) {
        return { status: "conflict" };
      }
      if (
        after !== undefined &&
        stableStringify(after) === stableStringify(source)
      ) {
        return { status: "replayed", source: after };
      }
      if (
        after === undefined ||
        stableStringify(after) !== stableStringify(input.expectedSource)
      ) {
        return { status: "conflict" };
      }
      await this.#assertWorkspaceManagementAdmission(
        source.workspaceId,
        input.expectedWorkspaceManagementAuthority,
      );
      return { status: "conflict" };
    }

    // No expected row means CREATE ONLY. An occupied id remains a conflict,
    // even when its Workspace is draining; only the exact candidate replay
    // above is idempotent.
    if (current !== undefined) return { status: "conflict" };

    // Insert-select makes the physical Workspace and its active management
    // epoch part of the same mutation statement. There is deliberately no
    // upsert fallback that could switch Workspace ownership or clobber a
    // synchronization cursor.
    const workspace = d1WorkspaceManagementAdmissionExists(
      this.#orm,
      source.workspaceId,
      input.expectedWorkspaceManagementAuthority,
    );
    const existing = this.#orm
      .select({ one: sql`1` })
      .from(schema.sources)
      .where(eq(schema.sources.id, source.id));
    const inserted = await this.#orm
      .insert(schema.sources)
      .select(
        this.#orm
          .select({
            id: sql<string>`${source.id}`.as("id"),
            workspaceId: sql<string>`${source.workspaceId}`.as(
              "workspaceId",
            ),
            status: sql<string>`${source.status}`.as("status"),
            recordJson: sql<StoredSource>`${JSON.stringify(source)}`.as(
              "recordJson",
            ),
            createdAt: sql<string>`${source.createdAt}`.as("createdAt"),
            updatedAt: sql<string>`${source.updatedAt}`.as("updatedAt"),
          })
          .from(sql`(select 1) as source_configuration_guard_source`)
          .where(and(workspace, notExists(existing))),
      )
      .run();
    if (changes(inserted as D1Result) > 0) {
      return { status: "created", source };
    }

    // A concurrent identical create may have won between the absence read and
    // this statement. Adopt only the exact candidate; an arbitrary row/id is
    // never recovery authority.
    const afterRow = await this.#readD1StoredSourceRow(source.id);
    const after = afterRow ? sourceFromD1Row(afterRow) : undefined;
    if (afterRow !== undefined && after === undefined) {
      return { status: "conflict" };
    }
    if (
      after !== undefined &&
      stableStringify(after) === stableStringify(source)
    ) {
      return { status: "replayed", source: after };
    }
    if (after !== undefined) return { status: "conflict" };
    await this.#assertWorkspaceManagementAdmission(
      source.workspaceId,
      input.expectedWorkspaceManagementAuthority,
    );
    return { status: "conflict" };
  }

  /**
   * Classify a conditional Source write that affected no rows. This read is
   * only a failure classification; the preceding INSERT/UPDATE predicate is
   * the authority for the mutation itself.
   */
  async #assertWorkspaceManagementAdmission(
    workspaceId: string,
    expected?: WorkspaceManagementAuthority,
  ): Promise<void> {
    const management = await this.getWorkspaceManagement(workspaceId);
    if (
      management === undefined ||
      management.managementState !== "active" ||
      (expected !== undefined &&
        management.managementEpoch !== expected.managementEpoch)
    ) {
      throw new WorkspaceManagementAdmissionConflictError(workspaceId);
    }
  }

  /**
   * Read the Source's physical identity columns together with its JSON record.
   * This deliberately does not change the public getSource path: guarded
   * configuration writes alone must reject rows whose redundant columns have
   * drifted from record_json instead of treating the row as absent.
   */
  async #readD1StoredSourceRow(
    sourceId: string,
  ): Promise<D1StoredSourceRow | undefined> {
    const row = await this.#orm
      .select({
        id: schema.sources.id,
        workspaceId: schema.sources.workspaceId,
        status: schema.sources.status,
        recordJson: schema.sources.recordJson,
        createdAt: schema.sources.createdAt,
        updatedAt: schema.sources.updatedAt,
      })
      .from(schema.sources)
      .where(eq(schema.sources.id, sourceId))
      .get();
    return row as D1StoredSourceRow | undefined;
  }

  /** Read Project physical identity columns alongside record_json. */
  async #readD1StoredProjectRow(
    where: SQL | undefined,
  ): Promise<D1StoredProjectRow | undefined> {
    const row = await this.#orm
      .select({
        id: schema.projects.id,
        workspaceId: schema.projects.workspaceId,
        name: schema.projects.name,
        slug: schema.projects.slug,
        recordJson: schema.projects.recordJson,
        createdAt: schema.projects.createdAt,
        updatedAt: schema.projects.updatedAt,
      })
      .from(schema.projects)
      .where(where)
      .get();
    return row as D1StoredProjectRow | undefined;
  }

  async getSource(id: string): Promise<StoredSource | undefined> {
    return await this.#drizzleFirstJson<StoredSource>(
      schema.sources,
      schema.sources.recordJson,
      eq(schema.sources.id, id),
    );
  }

  /** Operator-only, DDL-free migration port. Never called by reconciliation. */
  async listSourceIds(): Promise<readonly string[]> {
    await this.#ensureSchema();
    return listD1SourceOwnershipIds(this.db);
  }

  async readGroup(sourceId: string) {
    await this.#ensureSchema();
    return readD1SourceOwnershipGroup(this.db, this, sourceId);
  }

  async commitGroup(mutation: SourceOwnershipMigrationMutation): Promise<"committed" | "conflict"> {
    await this.#ensureSchema();
    return commitD1SourceOwnershipGroup(this.db, mutation);
  }

  async listSources(workspaceId?: string): Promise<readonly StoredSource[]> {
    return await this.#drizzleManyJson<StoredSource>(
      schema.sources,
      schema.sources.recordJson,
      {
        where:
          workspaceId === undefined
            ? undefined
            : eq(schema.sources.workspaceId, workspaceId),
        orderBy: [asc(schema.sources.createdAt), asc(schema.sources.id)],
      },
    );
  }

  async listAutoSyncSourcesDue(limit: number): Promise<readonly StoredSource[]> {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const latestRunAt = sql<string | null>`(
      select r.created_at from ${schema.runs} r
      where r.source_id = ${schema.sources.id} and r.type = ${RUN_KIND_SOURCE_SYNC}
      order by r.created_at desc, r.id desc limit 1
    )`;
    const latestAttemptAt = sql<string>`max(
      coalesce(json_extract(${schema.sources.recordJson}, '$.lastAutoSyncAttemptAt'), ''),
      coalesce(${latestRunAt}, '')
    )`;
    const rows = await this.#orm.select({ recordJson: sql<string>`CAST(${schema.sources.recordJson} AS TEXT)` })
      .from(schema.sources)
      .where(sql`json_extract(${schema.sources.recordJson}, '$.status') = 'active'
        and json_extract(${schema.sources.recordJson}, '$.autoSync') = 1
        and exists (
          select 1 from ${schema.workspaces} w
          where w.id = ${schema.sources.workspaceId}
            and w.management_state = 'active'
        )
        and (
          json_extract(${schema.sources.recordJson}, '$.ownerCapsuleId') is null
          or exists (
            select 1 from ${schema.capsules} owner
            where owner.id = json_extract(${schema.sources.recordJson}, '$.ownerCapsuleId')
              and owner.space_id = ${schema.sources.workspaceId}
              and owner.source_id = ${schema.sources.id}
              and owner.status not in ('destroyed', 'disabled', 'uninstalled')
              and owner.current_state_version_id is not null
              and json_valid(owner.record_json) = 1
              and json_extract(owner.record_json, '$.id') = owner.id
              and json_extract(owner.record_json, '$.workspaceId') = owner.space_id
              and json_extract(owner.record_json, '$.sourceId') = owner.source_id
              and json_extract(owner.record_json, '$.status') = owner.status
              and json_extract(owner.record_json, '$.currentStateVersionId') = owner.current_state_version_id
          )
        )
        and not (
          length(json_extract(${schema.sources.recordJson}, '$.defaultRef')) = 40
          and lower(json_extract(${schema.sources.recordJson}, '$.defaultRef')) not glob '*[^0-9a-f]*'
          and lower(json_extract(${schema.sources.recordJson}, '$.defaultRef')) = lower(coalesce(json_extract(${schema.sources.recordJson}, '$.lastSeenCommit'), ''))
        )`)
      .orderBy(asc(latestAttemptAt), asc(schema.sources.createdAt), asc(schema.sources.id))
      .limit(Math.floor(limit));
    return rows.map(({ recordJson }) => parseD1JsonColumn(recordJson) as StoredSource);
  }

  async listSourcesPage(
    workspaceId: string,
    params: PageParams,
    viewer?: AppListViewer,
  ): Promise<Page<StoredSource>> {
    const limit = clampPageLimit(params.limit);
    const visibleTo = await this.#appListViewer(viewer);
    const rows = await this.#drizzleManyJson<StoredSource>(
      schema.sources,
      schema.sources.recordJson,
      {
        where: d1KeysetWhere(
          and(
            eq(schema.sources.workspaceId, workspaceId),
            visibleTo ? sql`not ${d1SourceHidden({
              id: sql`${schema.sources.id}`,
              workspaceId: sql`${schema.sources.workspaceId}`,
              json: sql`${schema.sources.recordJson}`,
            }, visibleTo)}` : undefined,
          ),
          schema.sources.createdAt,
          schema.sources.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [asc(schema.sources.createdAt), asc(schema.sources.id)],
        limit: limit + 1,
      },
    );
    return pageFromProbe(rows, limit);
  }

  async listAllSourcesPage(params: PageParams): Promise<Page<StoredSource>> {
    const limit = clampPageLimit(params.limit);
    const rows = await this.#drizzleManyJson<StoredSource>(
      schema.sources,
      schema.sources.recordJson,
      {
        where: d1KeysetWhere(
          undefined,
          schema.sources.createdAt,
          schema.sources.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [asc(schema.sources.createdAt), asc(schema.sources.id)],
        limit: limit + 1,
      },
    );
    return pageFromProbe(rows, limit);
  }

  async deleteSource(id: string, expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority): Promise<boolean> {
    if (expectedWorkspaceManagementAuthority === undefined) {
      return await this.#drizzleDelete(schema.sources, eq(schema.sources.id, id));
    }
    const authority = expectedWorkspaceManagementAuthority;
    assertWorkspaceManagementAuthorityInput(authority, authority.workspaceId);
    await this.#ensureSchema();
    // Admission belongs to the DELETE predicate, including the original epoch.
    const result = await this.#orm.delete(schema.sources).where(and(
      eq(schema.sources.id, id),
      eq(schema.sources.workspaceId, authority.workspaceId),
      d1WorkspaceManagementAdmissionExists(this.#orm, authority.workspaceId, authority),
    )).run();
    if (changes(result as D1Result) > 0) return true;
    await this.#assertWorkspaceManagementAdmission(authority.workspaceId, authority);
    return false;
  }

  async deleteSourceWithActivity(input: DeleteSourceWithActivityInput): Promise<DeleteSourceWithActivityResult> {
    const { expectedSource, expectedWorkspaceManagementAuthority, activity } = structuredClone(input);
    assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, expectedSource.workspaceId);
    await this.#ensureSchema();
    const currentRow = await this.#readD1StoredSourceRow(expectedSource.id);
    const current = currentRow ? sourceFromD1Row(currentRow) : undefined;
    if (!current) return { status: "not_found" };
    if (current.workspaceId !== expectedSource.workspaceId) return { status: "not_found" };
    if (stableStringify(current) !== stableStringify(expectedSource)) return { status: "conflict" };
    try {
      await this.#assertWorkspaceManagementAdmission(expectedSource.workspaceId, expectedWorkspaceManagementAuthority);
    } catch {
      return { status: "conflict" };
    }
    if (current.ownerCapsuleId || current.retiringAt) {
      return { status: "blocked", blockers: ["source_retirement_required"] };
    }
    const history = await this.db.prepare(`select 1 from source_snapshots where source_id = ?
      union all select 1 from runs where source_id = ? and type = 'source_sync' limit 1`)
      .bind(current.id, current.id).first();
    if (history !== null) return { status: "blocked", blockers: ["source_retirement_required"] };
    const preBlockers = await this.#sourceDeleteBlockers(expectedSource.id, expectedSource.workspaceId);
    if (preBlockers.length > 0) return { status: "blocked", blockers: preBlockers };
    const predicate = `id = ? and space_id = ? and record_json = ?
      and json_extract(record_json, '$.ownerCapsuleId') is null
      and json_extract(record_json, '$.retiringAt') is null
      and exists (select 1 from workspaces where workspaces.id = sources.space_id
        and workspaces.management_state = 'active' and workspaces.management_epoch = ?)
      and not exists (select 1 from source_snapshots where source_id = sources.id)
      and not exists (select 1 from runs where source_id = sources.id and type = 'source_sync')
      and not exists (select 1 from capsules where capsules.source_id = sources.id and capsules.status <> 'destroyed')
      and not exists (select 1 from runs where runs.source_id = sources.id and runs.status in ('queued', 'running'))
      and not exists (select 1 from runs where runs.installation_id in
        (select id from capsules where capsules.source_id = sources.id) and runs.status in ('queued', 'running'))`;
    const guard = [expectedSource.id, expectedSource.workspaceId, JSON.stringify(expectedSource),
      expectedWorkspaceManagementAuthority.managementEpoch];
    const results = await this.db.batch([
      this.db.prepare(`insert into audit_events
        (id, space_id, actor_id, action, target_type, target_id, run_id, record_json, created_at)
        select ?, ?, ?, ?, ?, ?, ?, ?, ?
        where exists (select 1 from sources where ${predicate})`)
        .bind(activity.id, activity.workspaceId, activity.actorId ?? null, activity.action,
          activity.targetType, activity.targetId, activity.runId ?? null,
          JSON.stringify(activity), activity.createdAt, ...guard),
      this.db.prepare(`delete from sources where ${predicate}`).bind(...guard),
    ]);
    const deleted = changes(results[1] as D1Result) > 0;
    if (deleted) return { status: "deleted", source: current };
    const afterRow = await this.#readD1StoredSourceRow(expectedSource.id);
    const after = afterRow ? sourceFromD1Row(afterRow) : undefined;
    if (!after) {
      const wasActivity = await this.getActivityEvent(activity.id);
      if (wasActivity) return { status: "deleted", source: current };
      return { status: "not_found" };
    }
    if (stableStringify(after) !== stableStringify(expectedSource)) return { status: "conflict" };
    if (after.ownerCapsuleId || after.retiringAt) {
      return { status: "blocked", blockers: ["source_retirement_required"] };
    }
    const afterHistory = await this.db.prepare(`select 1 from source_snapshots where source_id = ?
      union all select 1 from runs where source_id = ? and type = 'source_sync' limit 1`)
      .bind(after.id, after.id).first();
    if (afterHistory !== null) return { status: "blocked", blockers: ["source_retirement_required"] };
    const afterBlockers = await this.#sourceDeleteBlockers(expectedSource.id, expectedSource.workspaceId);
    if (afterBlockers.length > 0) return { status: "blocked", blockers: afterBlockers };
    try {
      await this.#assertWorkspaceManagementAdmission(expectedSource.workspaceId, expectedWorkspaceManagementAuthority);
    } catch {
      return { status: "conflict" };
    }
    return { status: "conflict" };
  }

  async retireSource(input: RetireSourceInput): Promise<RetireSourceResult> {
    const { expectedSource, expectedWorkspaceManagementAuthority, activity } = structuredClone(input);
    assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, expectedSource.workspaceId);
    await this.#ensureSchema();
    const row = await this.#readD1StoredSourceRow(expectedSource.id);
    const current = row ? sourceFromD1Row(row) : undefined;
    if (!current || current.workspaceId !== expectedSource.workspaceId) return { status: "not_found" };
    if (stableStringify(current) !== stableStringify(expectedSource) ||
      current.status !== "disabled" || current.autoSync || !current.retiringAt) return { status: "conflict" };
    try {
      await this.#assertWorkspaceManagementAdmission(current.workspaceId, expectedWorkspaceManagementAuthority);
    } catch {
      return { status: "conflict" };
    }
    let missingOwnerReservation = false;
    if (current.ownerCapsuleId) {
      const owner = await this.getCapsule(current.ownerCapsuleId);
      if (!owner && isInstallPlanSourceReservation(current)) {
        missingOwnerReservation = true;
      } else if (!owner || owner.id !== current.ownerCapsuleId ||
        owner.workspaceId !== current.workspaceId || owner.sourceId !== current.id ||
        owner.status !== "destroyed")
        return { status: "blocked", blockers: ["source_owner_not_destroyed"] };
    }
    if (missingOwnerReservation && await this.db.prepare(`select 1 from capsules
      where source_id = ? or json_extract(record_json, '$.sourceId') = ? or id = ? limit 1`)
      .bind(current.id, current.id, current.ownerCapsuleId).first()) {
      return { status: "blocked", blockers: ["source_referenced_by_capsule"] };
    }
    const blockers = await this.#sourceDeleteBlockers(current.id, current.workspaceId);
    if (blockers.length) return { status: "blocked", blockers };
    const predicate = `id = ? and space_id = ? and status = 'disabled' and record_json = ?
      and json_extract(record_json, '$.autoSync') = 0
      and json_extract(record_json, '$.retiringAt') is not null
      and exists (select 1 from workspaces where workspaces.id = sources.space_id
        and workspaces.management_state = 'active' and workspaces.management_epoch = ?)
      and (${missingOwnerReservation
        ? `not exists (select 1 from capsules c
            where c.id = json_extract(sources.record_json, '$.ownerCapsuleId')
              or c.source_id = sources.id or json_extract(c.record_json, '$.sourceId') = sources.id)`
        : `nullif(json_extract(sources.record_json, '$.ownerCapsuleId'), '') is null
        or exists (select 1 from capsules owner
          where owner.id = json_extract(sources.record_json, '$.ownerCapsuleId')
            and owner.space_id = sources.space_id and owner.source_id = sources.id
            and owner.status = 'destroyed'
            and json_extract(owner.record_json, '$.id') = owner.id
            and json_extract(owner.record_json, '$.workspaceId') = owner.space_id
            and json_extract(owner.record_json, '$.sourceId') = owner.source_id
            and json_extract(owner.record_json, '$.status') = 'destroyed')`})
      and not exists (select 1 from capsules where capsules.source_id = sources.id and capsules.status <> 'destroyed')
      and not exists (select 1 from runs where runs.source_id = sources.id and runs.status in ('queued', 'running'))
      and not exists (select 1 from runs where runs.installation_id in
        (select id from capsules where capsules.source_id = sources.id) and runs.status in ('queued', 'running'))
      and (select count(*) from source_snapshots where source_id = sources.id) = ?
      and (select count(*) from runs where source_id = sources.id and type = 'source_sync') = ?`;
    const guard = [current.id, current.workspaceId, JSON.stringify(expectedSource),
      expectedWorkspaceManagementAuthority.managementEpoch,
      input.expectedSnapshotCount, input.expectedSourceSyncRunCount];
    const results = await this.db.batch([
      this.db.prepare(`insert into audit_events
        (id, space_id, actor_id, action, target_type, target_id, run_id, record_json, created_at)
        select ?, ?, ?, ?, ?, ?, ?, ?, ? where exists (select 1 from sources where ${predicate})`)
        .bind(activity.id, activity.workspaceId, activity.actorId ?? null, activity.action,
          activity.targetType, activity.targetId, activity.runId ?? null,
          JSON.stringify(activity), activity.createdAt, ...guard),
      this.db.prepare(`delete from sources where ${predicate}`).bind(...guard),
      this.db.prepare(`delete from source_snapshots where source_id = ?
        and exists (select 1 from audit_events where id = ? and action = 'source.retired'
          and target_type = 'source' and target_id = ?)`)
        .bind(current.id, activity.id, current.id),
    ]);
    if (changes(results[1] as D1Result) > 0) return { status: "deleted", source: current };
    const afterRow = await this.#readD1StoredSourceRow(current.id);
    const after = afterRow ? sourceFromD1Row(afterRow) : undefined;
    if (!after) return { status: "not_found" };
    const afterBlockers = await this.#sourceDeleteBlockers(current.id, current.workspaceId);
    if (afterBlockers.length) return { status: "blocked", blockers: afterBlockers };
    return { status: "conflict" };
  }

  async sourceLifecycleBlockers(sourceId: string, workspaceId: string): Promise<readonly string[]> {
    await this.#ensureSchema();
    const row = await this.db.prepare(`select
      exists (select 1 from capsules c where c.space_id = ?
        and (c.source_id = ? or json_extract(c.record_json, '$.sourceId') = ?)
        and not coalesce((c.status = 'destroyed' and json_extract(c.record_json, '$.status') = 'destroyed'
          and json_extract(c.record_json, '$.id') = c.id
          and json_extract(c.record_json, '$.workspaceId') = c.space_id
          and json_extract(c.record_json, '$.sourceId') = c.source_id), 0)) as live,
      exists (select 1 from runs r where r.space_id = ?
        and (r.status in ('queued','running') or json_extract(r.run_json, '$.status') in ('queued','running'))
        and (r.source_id = ? or json_extract(r.run_json, '$.sourceId') = ?
          or r.installation_id in (select c.id from capsules c
            where c.source_id = ? or json_extract(c.record_json, '$.sourceId') = ?)
          or json_extract(r.run_json, '$.capsuleId') in (select c.id from capsules c
            where c.source_id = ? or json_extract(c.record_json, '$.sourceId') = ?))) as inflight`)
      .bind(workspaceId, sourceId, sourceId, workspaceId, sourceId, sourceId,
        sourceId, sourceId, sourceId, sourceId).first<{ live: number; inflight: number }>();
    return [...(row?.live ? ["source_referenced_by_capsule"] : []),
      ...(row?.inflight ? ["source_has_in_flight_run"] : [])];
  }

  async #sourceDeleteBlockers(sourceId: string, workspaceId: string): Promise<string[]> {
    return [...await this.sourceLifecycleBlockers(sourceId, workspaceId)];
  }

  async putSourceSnapshot(snapshot: SourceSnapshot): Promise<SourceSnapshot> {
    const normalized = normalizeSourceSnapshotRecord(snapshot);
    await this.#drizzleUpsert(schema.sourceSnapshots, {
      id: normalized.id,
      sourceId: normalized.sourceId,
      recordJson: normalized,
      fetchedAt: normalized.fetchedAt,
    });
    return normalized;
  }

  async getSourceSnapshot(id: string): Promise<SourceSnapshot | undefined> {
    return normalizeOptionalSourceSnapshotRecord(
      await this.#drizzleFirstJson<SourceSnapshot>(
        schema.sourceSnapshots,
        schema.sourceSnapshots.recordJson,
        eq(schema.sourceSnapshots.id, id),
      ),
    );
  }

  async hasSourceSnapshotArchiveReference(archiveRef: string, sourceId?: string): Promise<boolean> {
    const row = await this.#orm
      .select({ id: schema.sourceSnapshots.id })
      .from(schema.sourceSnapshots)
      .where(and(sql`json_extract(${schema.sourceSnapshots.recordJson}, '$.archiveRef') = ${archiveRef}`,
        sourceId === undefined ? undefined : eq(schema.sourceSnapshots.sourceId, sourceId)))
      .limit(1)
      .get();
    return row !== undefined;
  }

  async hasForeignSourceArchiveReference(archiveRef: string, sourceId: string): Promise<boolean> {
    await this.#ensureSchema();
    const row = await this.db.prepare(`select 1 from source_snapshots
        where source_id is not ? and
          coalesce(nullif(json_extract(record_json, '$.archiveRef'), ''),
            json_extract(record_json, '$.archiveObjectKey')) = ?
       union all
       select 1 from runs where type = 'source_sync' and source_id is not ?
         and coalesce(nullif(json_extract(run_json, '$.archiveRef'), ''),
           json_extract(run_json, '$.archiveObjectKey')) = ? limit 1`)
      .bind(sourceId, archiveRef, sourceId, archiveRef).first();
    return row !== null;
  }

  async sourceRetirementArchiveBlocker(sourceId: string, prefix: string): Promise<"outside_scope" | "foreign_reference" | undefined> {
    await this.#ensureSchema();
    const row = await this.db.prepare(`with refs as (
      select source_id, json_extract(record_json, '$.sourceId') as json_source_id,
        coalesce(json_extract(record_json, '$.archiveRef'), json_extract(record_json, '$.archiveObjectKey')) as ref
        from source_snapshots
      union all
      select source_id, json_extract(run_json, '$.sourceId') as json_source_id,
        coalesce(json_extract(run_json, '$.archiveRef'), json_extract(run_json, '$.archiveObjectKey')) as ref
        from runs where type = 'source_sync'
    ) select 'foreign_reference' as blocker from refs
      where (refs.source_id is not ? or refs.json_source_id is not ?)
        and substr(refs.ref, 1, length(?)) = ?
        and not coalesce((
          refs.source_id is not null and refs.source_id = refs.json_source_id
          and (
            exists (select 1 from sources s where s.id = refs.source_id
              and s.status = 'disabled' and json_extract(s.record_json, '$.status') = 'disabled'
              and json_extract(s.record_json, '$.id') = s.id
              and json_extract(s.record_json, '$.workspaceId') = s.space_id
              and json_extract(s.record_json, '$.autoSync') = 0
              and nullif(json_extract(s.record_json, '$.retiringAt'), '') is not null
              and (nullif(json_extract(s.record_json, '$.ownerCapsuleId'), '') is null
                or exists (select 1 from capsules owner
                  where owner.id = json_extract(s.record_json, '$.ownerCapsuleId')
                    and owner.space_id = s.space_id and owner.source_id = s.id
                    and owner.status = 'destroyed'
                    and json_extract(owner.record_json, '$.id') = owner.id
                    and json_extract(owner.record_json, '$.workspaceId') = owner.space_id
                    and json_extract(owner.record_json, '$.sourceId') = owner.source_id
                    and json_extract(owner.record_json, '$.status') = 'destroyed')))
            or (not exists (select 1 from sources s where s.id = refs.source_id)
              and exists (select 1 from audit_events a where a.action = 'source.retired'
                and a.target_type = 'source' and a.target_id = refs.source_id))
          )
          and not exists (select 1 from capsules c
            where (c.source_id = refs.source_id
              or json_extract(c.record_json, '$.sourceId') = refs.source_id
              or c.id = (select json_extract(s.record_json, '$.ownerCapsuleId')
                from sources s where s.id = refs.source_id))
              and not coalesce((c.status = 'destroyed' and json_extract(c.record_json, '$.status') = 'destroyed'
                and json_extract(c.record_json, '$.id') = c.id
                and json_extract(c.record_json, '$.workspaceId') = c.space_id
                and json_extract(c.record_json, '$.sourceId') = refs.source_id
                and c.source_id = refs.source_id), 0))
          and not exists (select 1 from runs r
            where (r.status in ('queued', 'running')
              or json_extract(r.run_json, '$.status') in ('queued', 'running'))
              and (r.source_id = refs.source_id
                or json_extract(r.run_json, '$.sourceId') = refs.source_id
                or r.installation_id in (select c.id from capsules c
                  where c.source_id = refs.source_id
                    or json_extract(c.record_json, '$.sourceId') = refs.source_id)
                or json_extract(r.run_json, '$.capsuleId') in (select c.id from capsules c
                  where c.source_id = refs.source_id
                    or json_extract(c.record_json, '$.sourceId') = refs.source_id)))
        ), 0) limit 1`)
      .bind(sourceId, sourceId, prefix, prefix)
      .first<{ blocker: "outside_scope" | "foreign_reference" }>();
    return row?.blocker;
  }

  async listSourceRetirementArchiveRefsPage(sourceId: string, after: string | undefined, limit: number, prefix: string): Promise<{
    readonly archiveRefs: readonly string[]; readonly hasMore: boolean;
    readonly snapshotCount: number; readonly sourceSyncRunCount: number;
  }> {
    await this.#ensureSchema();
    const bounded = Math.max(1, Math.min(32, Math.floor(limit)));
    const counts = await this.db.prepare(`select
      (select count(*) from source_snapshots where source_id = ?) as snapshots,
      (select count(*) from runs where type = 'source_sync' and source_id = ?) as runs`)
      .bind(sourceId, sourceId).first<{ snapshots: number; runs: number }>();
    const refs = await this.db.prepare(`select distinct ref from (
      select coalesce(json_extract(record_json, '$.archiveRef'), json_extract(record_json, '$.archiveObjectKey')) as ref
        from source_snapshots where source_id = ?
      union all
      select coalesce(json_extract(run_json, '$.archiveRef'), json_extract(run_json, '$.archiveObjectKey')) as ref
        from runs where type = 'source_sync' and source_id = ?
    ) where ref is not null and substr(ref, 1, length(?)) = ?
      and (? is null or ref > ?) order by ref limit ?`)
      .bind(sourceId, sourceId, prefix, prefix, after ?? null, after ?? null, bounded + 1)
      .all<{ ref: string }>();
    const rows = refs.results ?? [];
    return { archiveRefs: rows.slice(0, bounded).map((row) => row.ref),
      hasMore: rows.length > bounded,
      snapshotCount: Number(counts?.snapshots ?? 0), sourceSyncRunCount: Number(counts?.runs ?? 0) };
  }

  async getLatestSourceSnapshotForLane(input: {
    readonly sourceId: string;
    readonly workspaceId: string;
    readonly url: string;
    readonly ref: string;
    readonly path: string;
  }): Promise<SourceSnapshot | undefined> {
    return (await this.#readLatestSourceSnapshotForLane(input))?.snapshot;
  }

  async #readLatestSourceSnapshotForLane(input: {
    readonly sourceId: string;
    readonly workspaceId: string;
    readonly url: string;
    readonly ref: string;
    readonly path: string;
  }): Promise<{ snapshot: SourceSnapshot; recordJson: string } | undefined> {
    const row = await this.#orm
      .select({ recordJson: sql<string>`CAST(${schema.sourceSnapshots.recordJson} AS TEXT)` })
      .from(schema.sourceSnapshots)
      .where(and(
        eq(schema.sourceSnapshots.sourceId, input.sourceId),
        sql`json_extract(${schema.sourceSnapshots.recordJson}, '$.workspaceId') = ${input.workspaceId}`,
        sql`json_extract(${schema.sourceSnapshots.recordJson}, '$.url') = ${input.url}`,
        sql`json_extract(${schema.sourceSnapshots.recordJson}, '$.ref') = ${input.ref}`,
        sql`json_extract(${schema.sourceSnapshots.recordJson}, '$.path') = ${input.path}`,
      ))
      .orderBy(desc(schema.sourceSnapshots.fetchedAt), desc(schema.sourceSnapshots.id))
      .limit(1)
      .get();
    if (row === undefined) return undefined;
    return {
      snapshot: normalizeSourceSnapshotRecord(parseD1JsonColumn(row.recordJson) as SourceSnapshot),
      recordJson: row.recordJson,
    };
  }

  async listSourceSnapshots(
    sourceId: string,
  ): Promise<readonly SourceSnapshot[]> {
    return (
      await this.#drizzleManyJson<SourceSnapshot>(
        schema.sourceSnapshots,
        schema.sourceSnapshots.recordJson,
        {
          where: eq(schema.sourceSnapshots.sourceId, sourceId),
          orderBy: [
            asc(schema.sourceSnapshots.fetchedAt),
            asc(schema.sourceSnapshots.id),
          ],
        },
      )
    ).map(normalizeSourceSnapshotRecord);
  }

  async listSourceSnapshotsBySourceIds(
    sourceIds: readonly string[],
  ): Promise<readonly SourceSnapshot[]> {
    if (sourceIds.length === 0) return [];
    const rows: SourceSnapshot[] = [];
    for (const sourceIdChunk of chunkD1InQueryValues([...new Set(sourceIds)])) {
      rows.push(
        ...(await this.#drizzleManyJson<SourceSnapshot>(
          schema.sourceSnapshots,
          schema.sourceSnapshots.recordJson,
          {
            where: inArray(schema.sourceSnapshots.sourceId, [...sourceIdChunk]),
            orderBy: [
              asc(schema.sourceSnapshots.fetchedAt),
              asc(schema.sourceSnapshots.id),
            ],
          },
        )),
      );
    }
    return rows
      .map(normalizeSourceSnapshotRecord)
      .sort(
        (a, b) =>
          a.fetchedAt.localeCompare(b.fetchedAt) || a.id.localeCompare(b.id),
      );
  }

  async listSourceSnapshotsPage(
    sourceId: string,
    params: PageParams,
  ): Promise<Page<SourceSnapshot>> {
    const limit = clampPageLimit(params.limit);
    const rows = await this.#drizzleManyJson<SourceSnapshot>(
      schema.sourceSnapshots,
      schema.sourceSnapshots.recordJson,
      {
        where: d1KeysetWhere(
          eq(schema.sourceSnapshots.sourceId, sourceId),
          schema.sourceSnapshots.fetchedAt,
          schema.sourceSnapshots.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [
          asc(schema.sourceSnapshots.fetchedAt),
          asc(schema.sourceSnapshots.id),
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
    await this.#drizzleUpsert(schema.capsuleCompatibilityReports, {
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
    await this.#ensureSchema();
    const rows = await this.#orm
      .select()
      .from(schema.capsuleCompatibilityReports)
      .where(eq(schema.capsuleCompatibilityReports.id, id))
      .limit(1);
    const row = rows[0];
    if (!row) return undefined;
    const providerGraph = parseStoredCapsuleCompatibilityProviderGraph(
      row.providersJson,
    );
    return {
      id: row.id,
      sourceId: compatibilityReportSourceId(row.sourceId),
      ...(row.capsuleId ? { capsuleId: row.capsuleId } : {}),
      sourceSnapshotId: row.sourceSnapshotId,
      ...(row.modulePath ? { modulePath: row.modulePath } : {}),
      level: normalizeStoredCapsuleCompatibilityLevel(row.level),
      findings: row.findingsJson as CapsuleCompatibilityReport["findings"],
      ...providerGraph,
      resources: row.resourcesJson as CapsuleCompatibilityReport["resources"],
      dataSources:
        row.dataSourcesJson as CapsuleCompatibilityReport["dataSources"],
      provisioners:
        row.provisionersJson as CapsuleCompatibilityReport["provisioners"],
      rootModuleVariables:
        row.rootModuleVariablesJson as CapsuleCompatibilityReport["rootModuleVariables"],
      ...(row.rootModuleVariableDeclarationsJson === null
        ? {}
        : {
            rootModuleVariableDeclarations:
              parseStoredCapsuleRootModuleVariableDeclarations(
                row.rootModuleVariableDeclarationsJson,
              ),
          }),
      rootModuleOutputs:
        row.rootModuleOutputsJson as CapsuleCompatibilityReport["rootModuleOutputs"],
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
    await this.#ensureSchema();
    const filters = [
      eq(schema.capsuleCompatibilityReports.sourceSnapshotId, sourceSnapshotId),
    ];
    if (options.sourceId) {
      filters.push(
        eq(schema.capsuleCompatibilityReports.sourceId, options.sourceId),
      );
    }
    if (options.capsuleId) {
      filters.push(
        or(
          isNull(schema.capsuleCompatibilityReports.capsuleId),
          eq(schema.capsuleCompatibilityReports.capsuleId, options.capsuleId),
        )!,
      );
    }
    const rows = await this.#orm
      .select()
      .from(schema.capsuleCompatibilityReports)
      .where(and(...filters))
      .orderBy(
        desc(schema.capsuleCompatibilityReports.createdAt),
        desc(schema.capsuleCompatibilityReports.id),
      )
      .limit(1);
    const row = rows[0];
    if (!row) return undefined;
    const providerGraph = parseStoredCapsuleCompatibilityProviderGraph(
      row.providersJson,
    );
    return {
      id: row.id,
      sourceId: compatibilityReportSourceId(row.sourceId),
      ...(row.capsuleId ? { capsuleId: row.capsuleId } : {}),
      sourceSnapshotId: row.sourceSnapshotId,
      ...(row.modulePath ? { modulePath: row.modulePath } : {}),
      level: normalizeStoredCapsuleCompatibilityLevel(row.level),
      findings: row.findingsJson as CapsuleCompatibilityReport["findings"],
      ...providerGraph,
      resources: row.resourcesJson as CapsuleCompatibilityReport["resources"],
      dataSources:
        row.dataSourcesJson as CapsuleCompatibilityReport["dataSources"],
      provisioners:
        row.provisionersJson as CapsuleCompatibilityReport["provisioners"],
      rootModuleVariables:
        row.rootModuleVariablesJson as CapsuleCompatibilityReport["rootModuleVariables"],
      ...(row.rootModuleVariableDeclarationsJson === null
        ? {}
        : {
            rootModuleVariableDeclarations:
              parseStoredCapsuleRootModuleVariableDeclarations(
                row.rootModuleVariableDeclarationsJson,
              ),
          }),
      rootModuleOutputs:
        row.rootModuleOutputsJson as CapsuleCompatibilityReport["rootModuleOutputs"],
      createdAt: row.createdAt,
    };
  }

  // -- ProviderBindingSet ------------------------------------------------------

  async getProviderBindingSetByCapsule(
    capsuleId: string,
    environment: string,
  ): Promise<ProviderBindingSet | undefined> {
    const rows = await this.#drizzleManyJson<ProviderBindingSet>(
      schema.providerBindingSets,
      schema.providerBindingSets.recordJson,
      {
        where: and(
          eq(schema.providerBindingSets.capsuleId, capsuleId),
          eq(schema.providerBindingSets.environment, environment),
        ),
        orderBy: [
          desc(schema.providerBindingSets.createdAt),
          desc(schema.providerBindingSets.id),
        ],
        limit: 1,
      },
    );
    return rows[0];
  }

  // -- StateVersion ----------------------------------------------------------

  async putStateVersion(snapshot: StateVersion): Promise<StateVersion> {
    await this.#drizzleUpsert(
      schema.stateVersions,
      {
        id: snapshot.id,
        workspaceId: snapshot.workspaceId,
        capsuleId: snapshot.capsuleId,
        environment: snapshot.environment,
        generation: snapshot.generation,
        stateRef: snapshot.stateRef,
        digest: snapshot.digest,
        createdByRunId: snapshot.createdByRunId,
        createdAt: snapshot.createdAt,
      },
      {
        id: snapshot.id,
        workspaceId: snapshot.workspaceId,
        stateRef: snapshot.stateRef,
        digest: snapshot.digest,
        createdByRunId: snapshot.createdByRunId,
        createdAt: snapshot.createdAt,
      },
      [
        schema.stateVersions.capsuleId,
        schema.stateVersions.environment,
        schema.stateVersions.generation,
      ],
    );
    return snapshot;
  }

  async getStateVersion(id: string): Promise<StateVersion | undefined> {
    await this.#ensureSchema();
    const row = await this.#orm
      .select()
      .from(schema.stateVersions)
      .where(eq(schema.stateVersions.id, id))
      .get();
    return row ? stateVersionFromDrizzleRow(row) : undefined;
  }

  async getStateVersionsByIds(
    ids: readonly string[],
  ): Promise<readonly StateVersion[]> {
    if (ids.length === 0) return [];
    await this.#ensureSchema();
    const rows: StateVersion[] = [];
    for (const idChunk of chunkD1InQueryValues([...new Set(ids)])) {
      const chunkRows = await this.#orm
        .select()
        .from(schema.stateVersions)
        .where(inArray(schema.stateVersions.id, [...idChunk]));
      rows.push(...chunkRows.map(stateVersionFromDrizzleRow));
    }
    const byId = new Map(rows.map((row) => [row.id, row] as const));
    return ids
      .map((id) => byId.get(id))
      .filter((row): row is StateVersion => row !== undefined);
  }

  async getLatestStateVersion(
    capsuleId: string,
    environment: string,
  ): Promise<StateVersion | undefined> {
    await this.#ensureSchema();
    const row = await this.#orm
      .select()
      .from(schema.stateVersions)
      .where(
        and(
          eq(schema.stateVersions.capsuleId, capsuleId),
          eq(schema.stateVersions.environment, environment),
        ),
      )
      .orderBy(desc(schema.stateVersions.generation))
      .limit(1)
      .get();
    return row ? stateVersionFromDrizzleRow(row) : undefined;
  }

  async listStateVersions(
    capsuleId: string,
    environment: string,
  ): Promise<readonly StateVersion[]> {
    await this.#ensureSchema();
    const rows = await this.#orm
      .select()
      .from(schema.stateVersions)
      .where(
        and(
          eq(schema.stateVersions.capsuleId, capsuleId),
          eq(schema.stateVersions.environment, environment),
        ),
      )
      .orderBy(asc(schema.stateVersions.generation));
    return rows.map(stateVersionFromDrizzleRow);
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
    await this.#ensureSchema();
    const rows = await this.#orm
      .select()
      .from(schema.stateVersions)
      .where(eq(schema.stateVersions.workspaceId, workspaceId))
      .orderBy(asc(schema.stateVersions.generation));
    return rows.map(stateVersionFromDrizzleRow);
  }

  // Retired installation_dependencies remain in the schema for a later
  // contract version. This read-only probe only blocks unsafe legacy consumers.
  async hasRetiredDependenciesForConsumer(
    consumerCapsuleId: string,
  ): Promise<boolean> {
    await this.#ensureSchema();
    const row = await this.#orm
      .select({ id: schema.dependencies.id })
      .from(schema.dependencies)
      .where(eq(schema.dependencies.consumerCapsuleId, consumerCapsuleId))
      .limit(1)
      .get();
    return row !== undefined;
  }

  // -- Output (§16 / §27 output_snapshots) -----------------------------

  async putOutput(snapshot: Output): Promise<Output> {
    await this.#drizzleUpsert(schema.outputs, {
      id: snapshot.id,
      workspaceId: snapshot.workspaceId,
      capsuleId: snapshot.capsuleId,
      stateGeneration: snapshot.stateGeneration,
      recordJson: snapshot,
      createdAt: snapshot.createdAt,
    });
    return snapshot;
  }

  async getOutput(id: string): Promise<Output | undefined> {
    return await this.#drizzleFirstJson<Output>(
      schema.outputs,
      schema.outputs.recordJson,
      eq(schema.outputs.id, id),
    );
  }

  async getCapsuleInterfaceMaterializationIntent(
    id: string,
  ): Promise<CapsuleInterfaceMaterializationIntent | undefined> {
    await this.#ensureSchema();
    const row = await this.#orm
      .select()
      .from(schema.capsuleInterfaceMaterializationIntents)
      .where(eq(schema.capsuleInterfaceMaterializationIntents.id, id))
      .get();
    if (!row) return undefined;
    const intent = capsuleInterfaceMaterializationIntentFromD1Row(row);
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
    await this.#ensureSchema();
    const rows = await this.#orm
      .select()
      .from(schema.capsuleInterfaceMaterializationIntents)
      .where(
        and(
          eq(
            schema.capsuleInterfaceMaterializationIntents.workspaceId,
            workspaceId,
          ),
          eq(
            schema.capsuleInterfaceMaterializationIntents.status,
            "dead_letter",
          ),
        ),
      )
      .orderBy(
        desc(schema.capsuleInterfaceMaterializationIntents.deadLetteredAt),
        desc(schema.capsuleInterfaceMaterializationIntents.id),
      )
      .limit(capsuleInterfaceMaterializationFailureListLimit(limit));
    const intents = rows.map(capsuleInterfaceMaterializationIntentFromD1Row);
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
    await this.#ensureSchema();
    const rows = await this.#orm
      .select()
      .from(schema.capsuleInterfaceMaterializationIntents)
      .where(
        and(
          eq(
            schema.capsuleInterfaceMaterializationIntents.capsuleId,
            capsuleId,
          ),
          eq(
            schema.capsuleInterfaceMaterializationIntents.status,
            "dead_letter",
          ),
        ),
      )
      .orderBy(
        desc(schema.capsuleInterfaceMaterializationIntents.deadLetteredAt),
        desc(schema.capsuleInterfaceMaterializationIntents.id),
      )
      .limit(capsuleInterfaceMaterializationFailureListLimit(limit));
    const intents = rows.map(capsuleInterfaceMaterializationIntentFromD1Row);
    await Promise.all(intents.map(validateCapsuleInterfaceMaterializationIntent));
    return intents;
  }

  async claimCapsuleInterfaceMaterializationIntent(
    input: ClaimCapsuleInterfaceMaterializationIntentInput,
  ): Promise<CapsuleInterfaceMaterializationIntent | undefined> {
    assertCapsuleInterfaceMaterializationIntentClaimInput(input);
    await this.#ensureSchema();
    const table = schema.capsuleInterfaceMaterializationIntents;
    const candidateId = sql<string>`(
      select ${table.id}
      from ${table}
      where ${table.status} = 'pending'
        and ${input.intentId === undefined
          ? sql`1`
          : sql`${table.id} = ${input.intentId}`}
        and ${table.nextRetryAt} <= ${input.claimedAt}
        and (
          ${table.leaseExpiresAt} is null
          or ${table.leaseExpiresAt} <= ${input.claimedAt}
        )
      order by ${table.nextRetryAt}, ${table.createdAt}, ${table.id}
      limit 1
    )`;
    const row = await this.#orm
      .update(table)
      .set({
        attempts: sql`${table.attempts} + 1`,
        leaseToken: input.leaseToken,
        leaseExpiresAt: input.leaseExpiresAt,
        updatedAt: input.claimedAt,
      })
      .where(eq(table.id, candidateId))
      .returning()
      .get();
    if (!row) return undefined;
    const intent = capsuleInterfaceMaterializationIntentFromD1Row(row);
    await validateCapsuleInterfaceMaterializationIntent(intent);
    return intent;
  }

  async renewCapsuleInterfaceMaterializationIntentLease(
    input: RenewCapsuleInterfaceMaterializationIntentLeaseInput,
  ): Promise<RenewCapsuleInterfaceMaterializationIntentLeaseResult> {
    assertRenewCapsuleInterfaceMaterializationIntentLeaseInput(input);
    await this.#ensureSchema();
    const table = schema.capsuleInterfaceMaterializationIntents;
    const row = await this.#orm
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
      .returning()
      .get();
    if (row) {
      const intent = capsuleInterfaceMaterializationIntentFromD1Row(row);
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
    await this.#ensureSchema();
    const table = schema.capsuleInterfaceMaterializationIntents;
    const error =
      input.outcome.kind === "completed" || input.outcome.kind === "progress"
      ? null
      : {
          code: input.outcome.code,
          detailDigest: input.outcome.detailDigest,
          recordedAt: input.settledAt,
        };
    const row = await this.#orm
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
              receiptJson: sql`json_object(
                'disposition', ${input.outcome.disposition},
                'blueprintsDigest', ${table.blueprintsDigest},
                'completedAt', ${input.settledAt}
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
            : sql`1`,
        ),
      )
      .returning()
      .get();
    if (row) {
      const intent = capsuleInterfaceMaterializationIntentFromD1Row(row);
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
    await this.#ensureSchema();
    const table = schema.capsuleInterfaceMaterializationIntents;
    const capsule = schema.capsules;
    const expected = input.expected;
    const row = await this.#orm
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
          sql`json_extract(${table.errorJson}, '$.code') = ${expected.error!.code}`,
          sql`json_extract(${table.errorJson}, '$.detailDigest') = ${expected.error!.detailDigest}`,
          sql`json_extract(${table.errorJson}, '$.recordedAt') = ${expected.error!.recordedAt}`,
          exists(
            this.#orm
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
                  eq(
                    capsule.currentStateGeneration,
                    input.expectedStateGeneration,
                  ),
                  eq(capsule.currentOutputId, expected.outputId),
                ),
              ),
          ),
        ),
      )
      .returning()
      .get();
    if (row) {
      const intent = capsuleInterfaceMaterializationIntentFromD1Row(row);
      await validateCapsuleInterfaceMaterializationIntent(intent);
      return { kind: "updated", intent };
    }
    return (await this.getCapsuleInterfaceMaterializationIntent(input.id))
      ? { kind: "conflict" }
      : { kind: "not-found" };
  }

  async getLatestOutput(capsuleId: string): Promise<Output | undefined> {
    const rows = await this.#drizzleManyJson<Output>(
      schema.outputs,
      schema.outputs.recordJson,
      {
        where: eq(schema.outputs.capsuleId, capsuleId),
        orderBy: [
          desc(schema.outputs.stateGeneration),
          desc(schema.outputs.createdAt),
          desc(schema.outputs.id),
        ],
        limit: 1,
      },
    );
    return rows[0];
  }

  async listOutputs(capsuleId: string): Promise<readonly Output[]> {
    return await this.#drizzleManyJson<Output>(
      schema.outputs,
      schema.outputs.recordJson,
      {
        where: eq(schema.outputs.capsuleId, capsuleId),
        orderBy: [
          schema.outputs.stateGeneration,
          schema.outputs.createdAt,
          schema.outputs.id,
        ],
      },
    );
  }

  async listOutputsByWorkspace(
    workspaceId: string,
  ): Promise<readonly Output[]> {
    return await this.#drizzleManyJson<Output>(
      schema.outputs,
      schema.outputs.recordJson,
      {
        where: eq(schema.outputs.workspaceId, workspaceId),
        orderBy: [
          schema.outputs.stateGeneration,
          schema.outputs.createdAt,
          schema.outputs.id,
        ],
      },
    );
  }

  // -- RunGroup (§19 / §24 / §27 run_groups) -----------------------------------

  async putRunGroup(group: RunGroup): Promise<RunGroup> {
    await this.#drizzleUpsert(schema.runGroups, {
      id: group.id,
      workspaceId: group.workspaceId,
      type: group.type,
      recordJson: group,
      createdAt: group.createdAt,
    });
    return group;
  }

  async getRunGroup(id: string): Promise<RunGroup | undefined> {
    return await this.#drizzleFirstJson<RunGroup>(
      schema.runGroups,
      schema.runGroups.recordJson,
      eq(schema.runGroups.id, id),
    );
  }

  async listRunGroups(workspaceId: string): Promise<readonly RunGroup[]> {
    return await this.#drizzleManyJson<RunGroup>(
      schema.runGroups,
      schema.runGroups.recordJson,
      {
        where: eq(schema.runGroups.workspaceId, workspaceId),
        orderBy: [asc(schema.runGroups.createdAt), asc(schema.runGroups.id)],
      },
    );
  }

  // -- Activity audit_events (§27 audit_events / §34 Activity) ------------------
  //
  // The §27 audit_events table keeps searchable columns (space_id / created_at)
  // for the Workspace-scoped Activity list; the full non-secret event round trips
  // through record_json. Listing is newest-first with a clamped limit.

  async putActivityEvent(event: ActivityEvent): Promise<ActivityEvent> {
    await this.#drizzleUpsert(schema.auditEvents, {
      id: event.id,
      workspaceId: event.workspaceId,
      actorId: event.actorId ?? null,
      action: event.action,
      targetType: event.targetType,
      targetId: event.targetId,
      runId: event.runId ?? null,
      recordJson: event,
      createdAt: event.createdAt,
    });
    return event;
  }

  async getActivityEvent(id: string): Promise<ActivityEvent | undefined> {
    return await this.#drizzleFirstJson<ActivityEvent>(
      schema.auditEvents,
      schema.auditEvents.recordJson,
      eq(schema.auditEvents.id, id),
    );
  }

  async listActivityEvents(
    workspaceId: string,
    options: { readonly limit?: number } = {},
  ): Promise<readonly ActivityEvent[]> {
    const limit = clampActivityLimit(options.limit);
    return await this.#drizzleManyJson<ActivityEvent>(
      schema.auditEvents,
      schema.auditEvents.recordJson,
      {
        where: eq(schema.auditEvents.workspaceId, workspaceId),
        orderBy: [
          desc(schema.auditEvents.createdAt),
          desc(schema.auditEvents.id),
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
    return await this.#drizzleManyJson<ActivityEvent>(
      schema.auditEvents,
      schema.auditEvents.recordJson,
      {
        where: inArray(schema.auditEvents.workspaceId, ids),
        orderBy: [
          desc(schema.auditEvents.createdAt),
          desc(schema.auditEvents.id),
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
    const rows = await this.#drizzleManyJson<ActivityEvent>(
      schema.auditEvents,
      schema.auditEvents.recordJson,
      {
        where: d1KeysetWhereDesc(
          and(
            eq(schema.auditEvents.workspaceId, workspaceId),
            eq(schema.auditEvents.targetType, targetType),
            eq(schema.auditEvents.targetId, targetId),
          ),
          schema.auditEvents.createdAt,
          schema.auditEvents.id,
          cursor,
        ),
        orderBy: [
          desc(schema.auditEvents.createdAt),
          desc(schema.auditEvents.id),
        ],
        limit: limit + 1,
      },
    );
    return pageFromProbe(rows, limit);
  }

  async listActivityEventsAfter(
    input: ActivityLedgerPageInput,
  ): Promise<readonly ActivityEvent[]> {
    const createdAt = schema.auditEvents.createdAt;
    const id = d1SweepIdOrder(schema.auditEvents.id);
    const after = input.after;
    return await this.#drizzleManyJson<ActivityEvent>(
      schema.auditEvents,
      schema.auditEvents.recordJson,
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
    const rows = await this.#drizzleManyJson<ActivityEvent>(
      schema.auditEvents,
      schema.auditEvents.recordJson,
      {
        where: d1KeysetWhereDesc(
          inArray(schema.auditEvents.workspaceId, ids),
          schema.auditEvents.createdAt,
          schema.auditEvents.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [
          desc(schema.auditEvents.createdAt),
          desc(schema.auditEvents.id),
        ],
        limit: limit + 1,
      },
    );
    return pageFromProbe(rows, limit);
  }

  // -- credential_mint_events (spec invariant 17) -----------------------------

  async putCredentialMintEvent(
    event: CredentialMintEvent,
  ): Promise<CredentialMintEvent> {
    const ownershipColumns = await this.#v77Column("credential_mint_events", "actor_account_id");
    const values = {
      id: event.id,
      runId: event.runId,
      // Physical columns space_id / installation_id are frozen; the contract
      // type renamed to workspaceId / capsuleId.
      workspaceId: event.workspaceId,
      capsuleId: event.capsuleId,
      sourceId: event.sourceId,
      connectionId: event.connectionId ?? "",
      phase: event.phase,
      recordJson: event,
      createdAt: event.createdAt,
    };
    if (ownershipColumns) {
      await this.#drizzleUpsert(schema.credentialMintEvents, {
        ...values,
        actorAccountId: event.actorAccountId ?? null,
        connectionOwnerAccountId: event.connectionOwnerAccountId ?? null,
        ownershipEpoch: event.ownershipEpoch ?? null,
      });
    } else {
      await this.#drizzleUpsert(legacyCredentialMintEventsTable, {
        ...values,
        recordJson: JSON.stringify(event),
      });
    }
    return event;
  }

  async listCredentialMintEventsForRun(
    runId: string,
  ): Promise<readonly CredentialMintEvent[]> {
    return await this.#drizzleManyJson<CredentialMintEvent>(
      schema.credentialMintEvents,
      schema.credentialMintEvents.recordJson,
      {
        where: eq(schema.credentialMintEvents.runId, runId),
        orderBy: [
          asc(schema.credentialMintEvents.createdAt),
          asc(schema.credentialMintEvents.id),
        ],
      },
    );
  }

  // -- security_findings ------------------------------------------------------

  async putSecurityFinding(finding: SecurityFinding): Promise<SecurityFinding> {
    await this.#drizzleUpsert(schema.securityFindings, {
      id: finding.id,
      // Physical columns space_id / installation_id are frozen; the contract
      // type renamed to workspaceId / capsuleId.
      workspaceId: finding.workspaceId,
      capsuleId: finding.capsuleId ?? null,
      runId: finding.runId ?? null,
      severity: finding.severity,
      type: finding.type,
      recordJson: finding,
      createdAt: finding.createdAt,
    });
    return finding;
  }

  async listSecurityFindings(
    workspaceId: string,
    options: { readonly runId?: string; readonly limit?: number } = {},
  ): Promise<readonly SecurityFinding[]> {
    const limit = clampActivityLimit(options.limit);
    return await this.#drizzleManyJson<SecurityFinding>(
      schema.securityFindings,
      schema.securityFindings.recordJson,
      {
        where:
          options.runId === undefined
            ? eq(schema.securityFindings.workspaceId, workspaceId)
            : and(
                eq(schema.securityFindings.workspaceId, workspaceId),
                eq(schema.securityFindings.runId, options.runId),
              ),
        orderBy: [
          desc(schema.securityFindings.createdAt),
          desc(schema.securityFindings.id),
        ],
        limit,
      },
    );
  }

  // -- usage ledger -----------------------------------------------------------

  async getAppBillingOwnership(capsuleId: string): Promise<Pick<Capsule, "ownerAccountId" | "ownershipEpoch"> | undefined> {
    await this.#ensureSchema();
    if (!await this.#v77Column("capsules", "owner_account_id") || !await this.#v77Column("capsules", "ownership_epoch")) return undefined;
    const row = await this.db.prepare(`select owner_account_id, ownership_epoch from capsules where id=?`)
      .bind(capsuleId).first<{ readonly owner_account_id: string | null; readonly ownership_epoch: number }>();
    return row ? { ownerAccountId: row.owner_account_id ?? undefined, ownershipEpoch: row.ownership_epoch } : undefined;
  }

  async getAppOwnershipHistory(capsuleId: string, at: string): Promise<AppOwnershipHistory | undefined> {
    await this.#ensureSchema();
    // D1 has no row locks. Its acceptance commits `management_state =
    // 'draining'` before stamping the acceptance time, so this one-statement
    // snapshot reports that window with the draining transfer's creation time.
    try {
      const result = await this.db.prepare(appOwnershipHistorySql({
        capsules: "capsules", transfers: "capsule_ownership_transfers", placeholder: "?",
      })).bind(capsuleId, at, APP_OWNERSHIP_HISTORY_MAX_TRANSFERS).all<AppOwnershipHistoryRow>();
      return appOwnershipHistoryFromRows(result.results ?? []);
    } catch (error) {
      if (appOwnershipHistorySchemaMissing(error)) return undefined;
      throw error;
    }
  }

  async putUsageEvent(event: UsageEvent): Promise<UsageEvent> {
    usageEventUsdMicros(event);
    const existing = await this.#usageEventByIdempotencyKey(
      event.idempotencyKey,
    );
    if (existing) return existing;
    await this.#ensureSchema();
    try {
      const columns = [
        "id", "workspace_id", "capsule_id", "run_id", "meter_id",
        "resource_family", "resource_id", "operation", "resource_metadata_json",
        "kind", "quantity", "usd_micros", "rating_status", "source",
        "idempotency_key", "created_at",
      ];
      const values: unknown[] = [
        event.id, event.workspaceId, event.capsuleId ?? null, event.runId ?? null,
        event.meterId ?? null, event.resourceFamily ?? null, event.resourceId ?? null,
        event.operation ?? null,
        event.resourceMetadata == null ? null : JSON.stringify(event.resourceMetadata),
        event.kind,
        event.quantity, event.usdMicros, event.ratingStatus, event.source,
        event.idempotencyKey, event.createdAt,
      ];
      if (await this.#hasUsagePayerColumn()) {
        columns.push("payer_account_id");
        values.push(event.payerAccountId ?? null);
      }
      const placeholders = values.map(() => "?").join(", ");
      await this.db.prepare(
        `insert into usage_events (${columns.join(", ")}) values (${placeholders}) on conflict (idempotency_key) do nothing`,
      ).bind(...values).run();
    } catch (error) {
      const raced = await this.#usageEventByIdempotencyKey(
        event.idempotencyKey,
      );
      if (raced && isD1UsageEventIdempotencyError(error)) return raced;
      throw error;
    }
    const winner = await this.#usageEventByIdempotencyKey(event.idempotencyKey);
    if (!winner) throw new Error("usage event winner missing after insert");
    return winner;
  }

  async listUsageEvents(workspaceId: string): Promise<readonly UsageEvent[]> {
    await this.#ensureSchema();
    const rows = await this.#orm
      .select(d1LegacyUsageSelect)
      .from(schema.usageEvents)
      .where(eq(schema.usageEvents.workspaceId, workspaceId))
      .orderBy(asc(schema.usageEvents.createdAt), asc(schema.usageEvents.id));
    return this.#usageEventsWithPayer(rows.map(usageEventFromRow));
  }

  async getCapsuleUsageTotals(
    capsuleId: string,
  ): Promise<CapsuleUsageTotals> {
    await this.#ensureSchema();
    const rows = await this.#orm
      .select({
        ratingStatus: schema.usageEvents.ratingStatus,
        count: sql<number | string>`count(*)`.as("count"),
        usdMicros: sql<number | string>`coalesce(sum(${schema.usageEvents.usdMicros}), 0)`
          .as("usd_micros"),
      })
      .from(schema.usageEvents)
      .where(eq(schema.usageEvents.capsuleId, capsuleId))
      .groupBy(schema.usageEvents.ratingStatus);
    return capsuleUsageTotalsFromGroups(rows);
  }

  async listUsageEventsPage(
    workspaceId: string,
    params: PageParams,
    viewer?: AppListViewer,
  ): Promise<Page<UsageEvent>> {
    await this.#ensureSchema();
    const limit = clampPageLimit(params.limit);
    const visibleTo = await this.#appListViewer(viewer);
    const rows = await this.#orm
      .select(d1LegacyUsageSelect)
      .from(schema.usageEvents)
      .where(
        d1KeysetWhereDesc(
          and(
            eq(schema.usageEvents.workspaceId, workspaceId),
            visibleTo ? sql`not ${d1UsageHidden(visibleTo)}` : undefined,
          ),
          schema.usageEvents.createdAt,
          schema.usageEvents.id,
          decodeCursor(params.cursor),
        ),
      )
      .orderBy(desc(schema.usageEvents.createdAt), desc(schema.usageEvents.id))
      .limit(limit + 1);
    return pageFromProbe(await this.#usageEventsWithPayer(rows.map(usageEventFromRow)), limit);
  }

  async listUsageEventsForPayerPage(
    payerAccountId: string,
    params: PageParams,
  ): Promise<Page<UsageEvent>> {
    await this.#ensureSchema();
    if (!(await this.#hasUsagePayerColumn())) return { items: [] };
    const limit = clampPageLimit(params.limit);
    const cursor = decodeCursor(params.cursor);
    const where = cursor
      ? `payer_account_id = ? and (created_at < ? or (created_at = ? and id < ?))`
      : `payer_account_id = ?`;
    const values = cursor
      ? [payerAccountId, cursor.createdAt, cursor.createdAt, cursor.id, limit + 1]
      : [payerAccountId, limit + 1];
    const result = await this.db.prepare(
      `select id, workspace_id as workspaceId, capsule_id as capsuleId, run_id as runId, meter_id as meterId, resource_family as resourceFamily, resource_id as resourceId, operation, resource_metadata_json as resourceMetadataJson, kind, quantity, usd_micros as usdMicros, rating_status as ratingStatus, source, idempotency_key as idempotencyKey, created_at as createdAt, payer_account_id as payerAccountId from usage_events where ${where} order by created_at desc, id desc limit ?`,
    ).bind(...values).all<Parameters<typeof usageEventFromRow>[0]>();
    if (result.success !== true || !Array.isArray(result.results)) {
      throw new Error("Usage payer page read result unavailable");
    }
    return pageFromProbe(result.results.map(usageEventFromRow), limit);
  }

  async #hasUsagePayerColumn(): Promise<boolean> {
    if (this.#usagePayerColumnPresent) return true;
    const columns = await d1ColumnNames(this.db, "usage_events");
    const present = columns.has("payer_account_id");
    if (present) this.#usagePayerColumnPresent = true;
    return present;
  }

  async #usageEventsWithPayer(events: readonly UsageEvent[]): Promise<UsageEvent[]> {
    if (!events.length || !(await this.#hasUsagePayerColumn())) return [...events];
    const payerById = new Map<string, string | null>();
    for (let start = 0; start < events.length; start += 90) {
      const batch = events.slice(start, start + 90);
      const placeholders = batch.map(() => "?").join(", ");
      const result = await this.db.prepare(
        `select id, payer_account_id from usage_events where id in (${placeholders})`,
      ).bind(...batch.map((event) => event.id)).all<{
        readonly id: string;
        readonly payer_account_id: string | null;
      }>();
      if (result.success !== true || !Array.isArray(result.results)) {
        throw new Error("Usage payer metadata read result unavailable");
      }
      for (const row of result.results) payerById.set(row.id, row.payer_account_id);
    }
    return events.map((event) => {
      const payerAccountId = payerById.get(event.id);
      return payerAccountId ? { ...event, payerAccountId } : event;
    });
  }

  async #usageEventByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<UsageEvent | undefined> {
    await this.#ensureSchema();
    const row = await this.#orm
      .select(d1LegacyUsageSelect)
      .from(schema.usageEvents)
      .where(eq(schema.usageEvents.idempotencyKey, idempotencyKey))
      .get();
    return row
      ? (await this.#usageEventsWithPayer([usageEventFromRow(row)]))[0]
      : undefined;
  }

  // -- backups (§33 layer 1 / §26 R2_BACKUPS) ----------------------------------
  //
  // One pointer row per sealed control-backup bundle written to R2_BACKUPS. The
  // bundle bytes live in object storage; only the pointer round trips through
  // record_json. Listing is newest-first (created_at desc, id desc).

  async putBackupRecord(record: BackupRecord): Promise<BackupRecord> {
    await this.#drizzleUpsert(schema.backups, {
      id: record.id,
      workspaceId: record.workspaceId,
      capsuleId: record.capsuleId ?? null,
      environment: record.environment ?? null,
      createdByRunId: record.createdByRunId,
      recordJson: record,
      createdAt: record.createdAt,
    });
    return record;
  }

  async getBackupRecord(id: string): Promise<BackupRecord | undefined> {
    return await this.#drizzleFirstJson<BackupRecord>(
      schema.backups,
      schema.backups.recordJson,
      eq(schema.backups.id, id),
    );
  }

  async listBackupRecords(
    workspaceId: string,
  ): Promise<readonly BackupRecord[]> {
    return await this.#drizzleManyJson<BackupRecord>(
      schema.backups,
      schema.backups.recordJson,
      {
        where: eq(schema.backups.workspaceId, workspaceId),
        orderBy: [desc(schema.backups.createdAt), desc(schema.backups.id)],
      },
    );
  }

  async listBackupRecordsPage(
    workspaceId: string,
    params: PageParams,
    viewer?: AppListViewer,
  ): Promise<Page<BackupRecord>> {
    const limit = clampPageLimit(params.limit);
    const visibleTo = await this.#appListViewer(viewer);
    // Newest-first listing ⇒ descending keyset.
    const rows = await this.#drizzleManyJson<BackupRecord>(
      schema.backups,
      schema.backups.recordJson,
      {
        where: d1KeysetWhereDesc(
          and(
            eq(schema.backups.workspaceId, workspaceId),
            visibleTo ? sql`not ${d1BackupHidden(visibleTo)}` : undefined,
          ),
          schema.backups.createdAt,
          schema.backups.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [desc(schema.backups.createdAt), desc(schema.backups.id)],
        limit: limit + 1,
      },
    );
    return pageFromProbe(rows, limit);
  }

  async listBackupRecordsPageForCapsule(
    capsuleId: string,
    params: PageParams,
  ): Promise<Page<BackupRecord>> {
    const limit = clampPageLimit(params.limit);
    const rows = await this.#drizzleManyJson<BackupRecord>(
      schema.backups,
      schema.backups.recordJson,
      {
        where: d1KeysetWhereDesc(
          eq(schema.backups.capsuleId, capsuleId),
          schema.backups.createdAt,
          schema.backups.id,
          decodeCursor(params.cursor),
        ),
        orderBy: [desc(schema.backups.createdAt), desc(schema.backups.id)],
        limit: limit + 1,
      },
    );
    return pageFromProbe(rows, limit);
  }

  // -- shared D1 helpers ------------------------------------------------------

  async #putRun(row: {
    readonly id: string;
    readonly runGroupId: string | null;
    readonly workspaceId: string;
    readonly sourceId?: string | null;
    readonly capsuleId: string | null;
    readonly environment: string | null;
    readonly type: string;
    readonly status: string;
    readonly runJson: string;
  }): Promise<void> {
    // The §27 `runs` table physically stores PlanRun / ApplyRun / SourceSyncRun
    // rows discriminated by `type`; the full internal record lives in `run_json`.
    // created_at is the internal record's createdAt (epoch number for plan/apply
    // runs, ISO string for source_sync) — stored verbatim so the typed get round
    // trips, and used only for stable list ordering.
    await this.#ensureSchema();
    const parsed = JSON.parse(row.runJson) as StoredRunRecord & {
      readonly leaseToken?: string | null;
      readonly heartbeatAt?: number | null;
    };
    const publicRun = publicStoredRun(parsed);
    const createdAt = publicRun.createdAt ?? 0;
    const result = await this.#orm
      .insert(schema.runs)
      .values({
        id: row.id,
        runGroupId: row.runGroupId,
        workspaceId: row.workspaceId,
        sourceId: row.sourceId ?? null,
        capsuleId: row.capsuleId,
        environment: row.environment,
        type: row.type,
        status: row.status,
        leaseToken: publicRun.leaseToken ?? null,
        heartbeatAt: publicRun.heartbeatAt ?? null,
        runJson: publicRun as unknown,
        createdAt: String(createdAt),
      })
      .onConflictDoUpdate({
        target: schema.runs.id,
        // A raw typed put may park/redeliver an existing row, but it can never
        // re-own that id for another Workspace or Run kind.  Keep this CAS in
        // the SQL statement so a concurrent writer cannot turn a failed
        // identity check into a successful overwrite.
        setWhere: d1RunStoredIdentityWhere(publicRun, [row.type]),
        set: {
          runGroupId: row.runGroupId,
          workspaceId: row.workspaceId,
          sourceId: row.sourceId ?? null,
          capsuleId: row.capsuleId,
          environment: row.environment,
          type: row.type,
          status: row.status,
          leaseToken: publicRun.leaseToken ?? null,
          heartbeatAt: publicRun.heartbeatAt ?? null,
          runJson: d1RunJsonPreservingAuthority(publicRun),
          createdAt: String(createdAt),
        },
      })
      .run();
    if (changes(result as D1Result) === 0) {
      const current = await this.#orm
        .select({
          type: schema.runs.type,
          workspaceId: schema.runs.workspaceId,
          runJson: schema.runs.runJson,
        })
        .from(schema.runs)
        .where(eq(schema.runs.id, row.id))
        .get();
      const currentRun = d1StoredRunFromD1Value(current?.runJson);
      if (
        current === undefined ||
        current.type !== row.type ||
        current.workspaceId !== row.workspaceId ||
        currentRun === undefined ||
        !runStoredIdentityMatches(currentRun, publicRun)
      ) {
        throw new TypeError("Run stored identity cannot change");
      }
    }
  }

  // Drizzle's `.insert(table).values(...)` demands a per-table insert model, so
  // the table/values stay `any` here; the conflict target is the table's `id`
  // column (or an explicit override) and rides through untyped with them. The
  // read helpers below take the concrete `SQLiteTable` / `SQLiteColumn` types.
  async #drizzleUpsert(
    table: any,
    values: Record<string, unknown>,
    set: Record<string, unknown> = values,
    target = table.id,
  ): Promise<void> {
    await this.#ensureSchema();
    await this.#orm
      .insert(table)
      .values(values)
      .onConflictDoUpdate({ target, set })
      .run();
  }

  async #drizzleDelete(
    table: SQLiteTable,
    where: SQL | undefined,
  ): Promise<boolean> {
    await this.#ensureSchema();
    const result = await this.#orm.delete(table).where(where).run();
    return changes(result as D1Result) > 0;
  }

  async #drizzleFirstJson<T>(
    table: SQLiteTable,
    jsonColumn: SQLiteColumn,
    where: SQL | undefined,
  ): Promise<T | undefined> {
    await this.#ensureSchema();
    const row = await this.#orm
      .select({ value: jsonColumn })
      .from(table)
      .where(where)
      .get();
    return row?.value as T | undefined;
  }

  /** Read the complete stored InstallConfig for internal CAS/fence paths. */
  async #getRawInstallConfig(
    id: string,
  ): Promise<InstallConfig | undefined> {
    return await this.#drizzleFirstJson<InstallConfig>(
      schema.installConfigs,
      schema.installConfigs.recordJson,
      eq(schema.installConfigs.id, id),
    );
  }

  /**
   * Select an explicit column projection rather than only the JSON record.
   *
   * Used where the decode has to cross-check the indexed identity against the
   * record it carries; `#drizzleFirstJson` cannot, because it selects only the
   * record.
   */
  async #drizzleFirst<S extends Record<string, SQLiteColumn>>(
    table: SQLiteTable,
    columns: S,
    where: SQL | undefined,
  ): Promise<Record<keyof S, unknown> | undefined> {
    await this.#ensureSchema();
    const row = await this.#orm
      .select(columns)
      .from(table)
      .where(where)
      .get();
    return row as Record<keyof S, unknown> | undefined;
  }

  async #drizzleManyJson<T>(
    table: SQLiteTable,
    jsonColumn: SQLiteColumn,
    input: {
      readonly where?: SQL | undefined;
      readonly orderBy?: readonly (SQL | SQLiteColumn)[];
      readonly limit?: number;
    } = {},
  ): Promise<readonly T[]> {
    await this.#ensureSchema();
    let query = this.#orm.select({ value: jsonColumn }).from(table).$dynamic();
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
    return rows.map((row) => row.value as T);
  }

  async #getRun<T>(
    id: string,
    types: readonly string[],
  ): Promise<T | undefined> {
    await this.#ensureSchema();
    const row = await this.#orm
      .select({ runJson: schema.runs.runJson })
      .from(schema.runs)
      .where(and(eq(schema.runs.id, id), inArray(schema.runs.type, [...types])))
      .get();
    const run = d1StoredRunFromD1Value(
      row?.runJson,
      types.length === 1 && types[0] === RUN_KIND_SOURCE_SYNC,
    );
    return run === undefined ? undefined : (publicStoredRun(run) as T);
  }

  /** Reads a shared runs row without narrowing to one typed run family. */
  async #getRawRun<T>(
    id: string,
    allowHistoricalSourceSyncEncoding = false,
  ): Promise<T | undefined> {
    await this.#ensureSchema();
    const row = await this.#orm
      .select({ runJson: schema.runs.runJson })
      .from(schema.runs)
      .where(eq(schema.runs.id, id))
      .get();
    return d1StoredRunFromD1Value(
      row?.runJson,
      allowHistoricalSourceSyncEncoding,
    ) as T | undefined;
  }

  async #ensureSchema(): Promise<void> {
    // The default store deliberately keeps this check outside the memoized
    // schema promise: an operator can acquire the maintenance fence after an
    // isolate has warmed, so every operation re-checks the durable fence before
    // it issues a read or write. The explicit request-scoped variant reuses its
    // binding-bound admission promise only for the lifetime of that request.
    const assertMaintenanceInactive = () =>
      this.#requestMaintenanceScope?.ensure(this.db) ??
      assertControlD1MaintenanceInactive(this.db);
    // Admission is request-local and must never become part of the memoized
    // schema readiness promise. A maintenance read that stalls on the first
    // operation must not make every later operation in this long-lived store
    // wait on the same pending fence check.
    await assertMaintenanceInactive();
    // Serialize concurrent callers onto the one in-flight bootstrap, but never
    // cache a REJECTED promise: a transient failure (e.g. a contended DDL) would
    // otherwise poison the isolate so every later method rejects forever. On
    // failure, clear the memo so the next call retries; on success, the resolved
    // promise stays cached and bootstrap runs exactly once.
    if (this.#initialized === undefined) {
      const attempt = (
        this.#schemaMode === "predeployed"
          ? ensurePredeployedD1SchemaReady(this.db).then(() => {
              this.#predeployedSchemaVerified = true;
            })
          : ensureBootstrapD1SchemaReady(this.db)
      ).catch((error: unknown) => {
        if (this.#initialized === attempt) {
          this.#initialized = undefined;
          this.#requestMaintenanceScope?.reset();
        }
        throw error;
      });
      this.#initialized = attempt;
    }
    await this.#initialized;
  }
}

export function createCloudflareD1OpenTofuControlStore(
  db: D1Database,
  options: CloudflareD1OpenTofuControlStoreOptions = {},
): OpenTofuControlStore {
  return new CloudflareD1OpenTofuControlStore(db, options);
}

/**
 * Build a store whose maintenance admission is scoped to one request.
 *
 * Call this exactly at a request boundary and do not retain the returned store
 * in an isolate/global cache. The default factory intentionally keeps its
 * per-operation durable fence check for long-lived services and background
 * work; this opt-in variant is only for a host that can prove the store lifetime
 * is one HTTP request.
 */
export function createCloudflareD1OpenTofuControlStoreForRequest(
  db: D1Database,
  options: CloudflareD1OpenTofuControlStoreOptions = {},
): OpenTofuControlStore {
  return CloudflareD1OpenTofuControlStore.forRequest(db, options);
}

// -- atomic-commit statement builders ------------------------------------------
//
// These return the UNAWAITED drizzle insert builders the atomic
// commitRunState batch feeds to this.#orm.batch(...). The column
// payloads mirror the #drizzleUpsert calls in
// put{StateVersion,Output} exactly so a record written
// through the atomic batch is byte-for-byte identical to one written through the
// individual put* path.

interface D1StoredSourceRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly status: string;
  readonly recordJson: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

interface D1StoredProjectRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly name: string;
  readonly slug: string;
  readonly recordJson: unknown;
  readonly createdAt: string;
  readonly updatedAt: string;
}

/**
 * Reconcile a D1 Source's indexed identity/redundant columns with its JSON
 * record before a guarded configuration CAS. A mismatch is an immutable
 * conflict; this path must never repair physical ownership or identity from a
 * caller payload.
 */
function sourceFromD1Row(row: D1StoredSourceRow): StoredSource | undefined {
  let value: unknown = row.recordJson;
  if (typeof value === "string") {
    if (value === "") return undefined;
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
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

/**
 * Reconcile a D1 Project's indexed identity/redundant columns with its JSON
 * record before create-only replay/conflict classification.
 */
function projectFromD1Row(row: D1StoredProjectRow): Project | undefined {
  let value: unknown = row.recordJson;
  if (typeof value === "string") {
    if (value === "") return undefined;
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const project = value as Partial<Project>;
  if (
    project.id !== row.id ||
    project.workspaceId !== row.workspaceId ||
    project.name !== row.name ||
    project.slug !== row.slug ||
    project.createdAt !== row.createdAt ||
    project.updatedAt !== row.updatedAt
  ) {
    return undefined;
  }
  return project as Project;
}

/**
 * Batch-able §27 `runs` upsert (the commit-tail fold helper). Mirrors the
 * `#putRun` column payload so a run written through the atomic batch is
 * identical to one written through `putPlanRun` / `putApplyRun`. Both rows fed
 * to this helper are TERMINAL (the succeeded ApplyRun and the apply-once PlanRun
 * marker), so the lease fence is always nulled — the fold never re-stamps a live
 * lease.
 */
function d1PersistedRunEnvironment(
  type: string,
  run: PlanRun | ApplyRun | SourceSyncRun | Run,
): string | null {
  if (
    type === "plan" || type === "destroy_plan" || type === "drift_check"
  ) {
    return (run as PlanRun).capsuleContext?.environment ?? null;
  }
  return (run as Partial<Run>).environment ?? null;
}

interface D1SourceSyncSettlementChange {
  readonly id: string;
  readonly before: Capsule;
  readonly capsule: Capsule;
  readonly activity: ActivityEvent;
}

interface D1SourceSyncSettlementEnvelope {
  readonly serialized: string;
  readonly changes: readonly D1SourceSyncSettlementChange[];
}

interface D1SourceSyncSettlementRunRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly sourceId: string | null;
  readonly type: string;
  readonly status: string;
  readonly leaseToken: string | null;
  readonly runJson: unknown;
}

async function d1ReadSourceSyncSettlementRunRow(
  orm: DrizzleD1Database<typeof schema>,
  runId: string,
): Promise<D1SourceSyncSettlementRunRow | undefined> {
  return await orm
    .select({
      id: schema.runs.id,
      workspaceId: schema.runs.workspaceId,
      sourceId: schema.runs.sourceId,
      type: schema.runs.type,
      status: schema.runs.status,
      leaseToken: schema.runs.leaseToken,
      // Bypass the jsonText decoder so malformed durable JSON becomes a
      // decoded-identity loss rather than throwing before we can classify the
      // commit as won:false.
      runJson: sql<string>`CAST(${schema.runs.runJson} AS TEXT)`,
    })
    .from(schema.runs)
    .where(eq(schema.runs.id, runId))
    .get();
}

function d1SourceSyncSettlementPublicRun(
  row: D1SourceSyncSettlementRunRow | undefined,
): SourceSyncRun | undefined {
  const run = d1StoredRunFromD1Value(row?.runJson, true);
  return run !== undefined && isSourceSyncRunRecord(run)
    ? publicStoredRun(run)
    : undefined;
}

/** Both indexed columns and decoded JSON must still describe the held Run. */
function d1SourceSyncSettlementHeldRun(
  row: D1SourceSyncSettlementRunRow | undefined,
  terminalRun: SourceSyncRun,
  leaseToken: string,
): SourceSyncRun | undefined {
  const run = d1StoredRunFromD1Value(row?.runJson, true);
  return row !== undefined &&
      row.id === terminalRun.id &&
      row.workspaceId === terminalRun.workspaceId &&
      row.sourceId === terminalRun.sourceId &&
      row.type === RUN_KIND_SOURCE_SYNC &&
      row.status === "running" &&
      row.leaseToken === leaseToken &&
      run !== undefined &&
      isSourceSyncRunRecord(run) &&
      run.status === "running" &&
      sourceSyncRunSuccessIdentityMatches(run, terminalRun)
    ? run
    : undefined;
}

/**
 * A destroyed row leaves the settlement census only when its searchable owner,
 * id, and status agree with one valid JSON object. Any torn/corrupt tombstone
 * remains visible so the atomic guard can reject it.
 */
function d1SourceSyncSettlementCoherentDestroyedCapsuleSql(
  alias: string,
): string {
  const record = `${alias}.record_json`;
  return `(CASE
    WHEN COALESCE(json_valid(${record}), 0) <> 1 THEN 0
    WHEN json_type(${record}, '$') IS NOT 'object' THEN 0
    WHEN ${alias}.status IS 'destroyed'
      AND json_extract(${record}, '$.id') IS ${alias}.id
      AND json_extract(${record}, '$.workspaceId') IS ${alias}.space_id
      AND json_extract(${record}, '$.status') IS ${alias}.status
      THEN 1
    ELSE 0
  END = 1)`;
}

const D1_SOURCE_SYNC_SETTLEMENT_BIND_MARKER =
  "__takosumi_source_sync_settlement_bound_json__";

/** Compile one Drizzle builder into the same native D1 batch as raw guards. */
function d1PreparedStatementFromDrizzle(
  db: D1Database,
  statement: {
    toSQL(): { readonly sql: string; readonly params: readonly unknown[] };
  },
): D1PreparedStatement {
  const query = statement.toSQL();
  const prepared = db.prepare(query.sql);
  return query.params.length === 0
    ? prepared
    : prepared.bind(...query.params);
}

/** Bind the envelope without interpolating its JSON into raw SQL text. */
function d1SourceSyncSettlementPreparedStatement(
  db: D1Database,
  statement: string,
  serialized: string,
): D1PreparedStatement {
  const pieces = statement.split(D1_SOURCE_SYNC_SETTLEMENT_BIND_MARKER);
  if (pieces.length !== 2) {
    throw new TypeError("SourceSync settlement SQL must contain one bind marker");
  }
  return db.prepare(`${pieces[0]!}?${pieces[1]!}`).bind(serialized);
}

/**
 * Serialize the complete settlement observation once. D1 receives this as one
 * JSON-table parameter rather than one bound parameter (or statement) per
 * Capsule/read. A source-sync success is refused before the batch when the
 * single value would exceed D1's documented string/row capacity.
 */
function d1SourceSyncSettlementEnvelope(
  input: CommitSourceSyncSuccessInput,
  snapshot: SourceSnapshot,
  observation: SourceSyncSettlementObservation,
  latestLaneSnapshot: SourceSnapshot | undefined,
  latestLaneRecordJson: string | undefined,
): D1SourceSyncSettlementEnvelope {
  if (
    observation.capsules.length > MAX_SOURCE_RECONCILIATION_CAPSULES ||
    new Set(observation.capsules.map((capsule) => capsule.id)).size !==
      observation.capsules.length
  ) {
    throw new SourceSyncSettlementConflictError();
  }
  const observedById = new Map(
    observation.capsules.map((capsule) => [capsule.id, capsule]),
  );
  const changes = observation.changes.map(({ capsule, activity }) => {
    const before = observedById.get(capsule.id);
    if (!before) throw new SourceSyncSettlementConflictError();
    return {
      id: capsule.id,
      before,
      capsule,
      activity,
    };
  });
  const serialized = JSON.stringify({
    workspaceId: input.terminalRun.workspaceId,
    terminalRun: publicStoredRun(input.terminalRun),
    leaseToken: input.leaseToken,
    snapshot,
    snapshotLane: {
      workspaceId: snapshot.workspaceId,
      sourceId: snapshot.sourceId,
      url: snapshot.url,
      ref: snapshot.ref,
      path: snapshot.path,
      latestId: latestLaneSnapshot?.id ?? null,
      latestFetchedAt: latestLaneSnapshot?.fetchedAt ?? null,
      latestRecordJson: latestLaneRecordJson ?? null,
    },
    capsules: observation.capsules.map((capsule) => ({
      id: capsule.id,
      capsule,
    })),
    reads: observation.reads,
    changes,
  });
  if (
    new TextEncoder().encode(serialized).byteLength >
    D1_SOURCE_SYNC_SETTLEMENT_ENVELOPE_MAX_BYTES
  ) {
    throw new SourceSyncSettlementConflictError();
  }
  return { serialized, changes };
}

function d1SqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function d1SourceSyncSettlementReadValuePath(path: string): string {
  return d1SqlStringLiteral(`$."${path}"`);
}

/**
 * Decode the physical JSON text the same way as the D1 getters. Ordinary Run
 * families accept the normal object representation only. SourceSync alone may
 * unwrap its historical extra JSON-string layers.
 */
function d1SourceSyncSettlementRunJson(
  alias: string,
  allowHistoricalSourceSyncEncoding = false,
): string {
  const json = `${alias}.run_json`;
  if (!allowHistoricalSourceSyncEncoding) {
    return `CASE
      WHEN COALESCE(json_valid(${json}), 0) <> 1 THEN NULL
      WHEN json_type(${json}, '$') = 'object' THEN ${json}
      ELSE NULL
    END`;
  }
  const once = `json_extract(${json}, '$')`;
  const twice = `json_extract(${once}, '$')`;
  return `CASE
    WHEN COALESCE(json_valid(${json}), 0) = 1 THEN CASE
      WHEN json_type(${json}, '$') = 'object' THEN ${json}
      WHEN json_type(${json}, '$') = 'text'
        AND COALESCE(json_valid(${once}), 0) = 1
        THEN CASE
          WHEN json_type(${once}, '$') = 'object' THEN ${once}
          WHEN json_type(${once}, '$') = 'text'
            THEN CASE
              WHEN COALESCE(json_valid(${twice}), 0) <> 1 THEN NULL
              WHEN json_type(${twice}, '$') = 'object' THEN ${twice}
              ELSE NULL
            END
          ELSE NULL
        END
      ELSE NULL
    END
    ELSE NULL
  END`;
}

function d1SourceSyncSettlementRunReadJson(
  normalizedJson: string,
  kindExpression: string,
): string {
  return `(CASE
    WHEN ${kindExpression} IN ('apply', 'plan')
      AND json_extract(${normalizedJson}, '$.status') = 'blocked'
      THEN json_set(${normalizedJson}, '$.status', 'failed')
    ELSE ${normalizedJson}
  END)`;
}

function d1SourceSyncSettlementReadProjectionMatches(
  kind: SourceSyncSettlementReadKind,
  actualJson: string,
  expectedJson: string,
): string {
  const paths = SOURCE_SYNC_SETTLEMENT_READ_PATHS[kind];
  const matches = paths.map((path) => {
    if (path === "$") {
      const expected = `json_extract(${expectedJson}, '$."$"')`;
      return `(CASE
        WHEN COALESCE(json_valid(${actualJson}), 0) = 1
          AND COALESCE(json_valid(${expected}), 0) = 1
          THEN json(${actualJson}) = json(${expected})
        ELSE 0
      END)`;
    }
    const actualPath = d1SqlStringLiteral(path);
    const expectedPath = d1SourceSyncSettlementReadValuePath(path);
    return `(json_type(${actualJson}, ${actualPath}) IS
        json_type(${expectedJson}, ${expectedPath})
      AND (
        json_type(${expectedJson}, ${expectedPath}) IS NULL
        OR json_extract(${actualJson}, ${actualPath}) IS
          json_extract(${expectedJson}, ${expectedPath})
      ))`;
  });
  return `(CASE
    WHEN COALESCE(json_valid(${actualJson}), 0) = 1
      AND COALESCE(json_valid(${expectedJson}), 0) = 1
      THEN CASE WHEN ${matches.join(" AND ")} THEN 1 ELSE 0 END
    ELSE 0
  END = 1)`;
}

function d1SourceSyncSettlementCapsuleMatches(
  actualAlias: string,
  expectedJson: string,
): string {
  const actual = `${actualAlias}`;
  const expected = (path: string) =>
    `json_extract(${expectedJson}, ${d1SqlStringLiteral(path)})`;
  return `(
    CASE WHEN json_valid(${actual}.record_json) = 1
      AND json_valid(${expected("$")}) = 1
      THEN json(${actual}.record_json) = json(${expected("$")})
      ELSE 0 END
    AND ${actual}.id IS ${expected("$.id")}
    AND ${actual}.space_id IS ${expected("$.workspaceId")}
    AND ${actual}.project_id IS ${expected("$.projectId")}
    AND ${actual}.name IS ${expected("$.name")}
    AND ${actual}.slug IS ${expected("$.slug")}
    AND ${actual}.source_id IS ${expected("$.sourceId")}
    AND ${actual}.install_config_id IS ${expected("$.installConfigId")}
    AND ${actual}.environment IS ${expected("$.environment")}
    AND ${actual}.current_state_version_id IS
      ${expected("$.currentStateVersionId")}
    AND ${actual}.current_state_generation IS
      ${expected("$.currentStateGeneration")}
    AND ${actual}.current_output_snapshot_id IS
      ${expected("$.currentOutputId")}
    AND ${actual}.status IS ${expected("$.status")}
    AND ${actual}.created_at IS ${expected("$.createdAt")}
    AND ${actual}.updated_at IS ${expected("$.updatedAt")}
  )`;
}

function d1SourceSyncSettlementSourceMatches(
  actualAlias: string,
  expectedJson: string,
): string {
  const expected = `json_extract(${expectedJson}, '$."$"')`;
  return `(
    CASE WHEN json_valid(${actualAlias}.record_json) = 1
      AND json_valid(${expected}) = 1
      THEN json_remove(${actualAlias}.record_json, '$.lastAutoSyncAttemptAt') = json(${expected})
      ELSE 0 END
    AND ${actualAlias}.id IS json_extract(${expected}, '$.id')
    AND ${actualAlias}.space_id IS json_extract(${expected}, '$.workspaceId')
    AND ${actualAlias}.status IS json_extract(${expected}, '$.status')
    AND ${actualAlias}.created_at IS json_extract(${expected}, '$.createdAt')
    AND ${actualAlias}.updated_at IS json_extract(${expected}, '$.updatedAt')
  )`;
}

function d1SourceSyncSettlementStateJson(actualAlias: string): string {
  return `json_object(
    'id', ${actualAlias}.id,
    'workspaceId', ${actualAlias}.space_id,
    'capsuleId', ${actualAlias}.installation_id,
    'environment', ${actualAlias}.environment,
    'generation', ${actualAlias}.generation,
    'stateRef', ${actualAlias}.object_key,
    'digest', ${actualAlias}.digest,
    'createdByRunId', ${actualAlias}.created_by_run_id,
    'createdAt', ${actualAlias}.created_at
  )`;
}

function d1SourceSyncSettlementRunClassifier(
  kind: SourceSyncSettlementReadKind,
  alias: string,
  normalizedJson: string,
): string {
  switch (kind) {
    case "apply":
      return `(
        ${alias}.type IN ('apply', 'destroy_apply')
        AND json_type(${normalizedJson}, '$.planRunId') IS NOT NULL
        AND json_type(${normalizedJson}, '$.expected') IS NOT NULL
      )`;
    case "plan":
      return `(
        ${alias}.type IN ('plan', 'destroy_plan', 'drift_check')
        AND json_type(${normalizedJson}, '$.sourceDigest') IS NOT NULL
        AND json_type(${normalizedJson}, '$.variablesDigest') IS NOT NULL
      )`;
    case "restore":
      return `(
        ${alias}.type IN ('backup', 'restore')
        AND ${normalizedJson} IS NOT NULL
        AND json_type(${normalizedJson}, '$') = 'object'
      )`;
    case "recovery":
      return `(
        ${alias}.type = 'state_recovery'
        AND ${normalizedJson} IS NOT NULL
        AND json_type(${normalizedJson}, '$') = 'object'
      )`;
    default:
      return "0";
  }
}

/**
 * Compare the complete observed census/read-set and the existing Activity
 * identities before any terminal or projection statement in the D1 batch.
 * A failed predicate selects a deliberately invalid Run row, forcing D1 to
 * abort the entire batch. The same JSON envelope is then reused by bulk stale
 * and Activity writes, keeping the 100-parameter limit independent of census
 * size.
 */
function d1SourceSyncSettlementGuardSql(): string {
  const reads = (kind: SourceSyncSettlementReadKind) => {
    const alias = "r";
    const normalized = `${alias}.normalized_json`;
    const projected = d1SourceSyncSettlementRunReadJson(
      normalized,
      "o.kind",
    );
    const classifier = d1SourceSyncSettlementRunClassifier(
      kind,
      alias,
      normalized,
    );
    const projection = d1SourceSyncSettlementReadProjectionMatches(
      kind,
      projected,
      "o.read_value",
    );
    if (kind === "source") {
      return `EXISTS (
        SELECT 1 FROM sources r
        WHERE r.id = o.id
          AND ${d1SourceSyncSettlementSourceMatches("r", "o.read_value")}
      )`;
    }
    if (kind === "snapshot") {
      return `EXISTS (
        SELECT 1 FROM source_snapshots r
        WHERE r.id = o.id
          AND CASE WHEN json_valid(r.record_json) = 1
            THEN ${d1SourceSyncSettlementReadProjectionMatches(
              kind,
              "r.record_json",
              "o.read_value",
            )}
            ELSE 0 END
          AND r.source_id IS json_extract(o.read_value, '$."$.sourceId"')
      )`;
    }
    if (kind === "state") {
      const state = d1SourceSyncSettlementStateJson("r");
      return `EXISTS (
        SELECT 1 FROM state_versions r
        WHERE r.id = o.id
          AND ${d1SourceSyncSettlementReadProjectionMatches(
            kind,
            state,
            "o.read_value",
          )}
      )`;
    }
    return `EXISTS (
      SELECT 1 FROM normalized_runs r
      WHERE r.id = o.id
        AND ${classifier}
        AND ${projection}
    )`;
  };
  const present = (kind: SourceSyncSettlementReadKind) => {
    if (kind === "source") return "EXISTS (SELECT 1 FROM sources r WHERE r.id = o.id)";
    if (kind === "snapshot") return "EXISTS (SELECT 1 FROM source_snapshots r WHERE r.id = o.id)";
    if (kind === "state") return "EXISTS (SELECT 1 FROM state_versions r WHERE r.id = o.id)";
    const alias = "r";
    const normalized = `${alias}.normalized_json`;
    return `EXISTS (
      SELECT 1 FROM normalized_runs r
      WHERE r.id = o.id
        AND ${d1SourceSyncSettlementRunClassifier(kind, alias, normalized)}
    )`;
  };
  const readMismatch = `(
    (SELECT count(*) FROM observed_reads)
      <> (SELECT count(*) FROM (
        SELECT kind, id FROM observed_reads GROUP BY kind, id
      ))
    OR EXISTS (
      SELECT 1 FROM observed_reads o
      WHERE typeof(o.kind) <> 'text'
        OR typeof(o.id) <> 'text'
        OR (o.read_value IS NULL AND (
      CASE o.kind
        WHEN 'source' THEN ${present("source")}
        WHEN 'snapshot' THEN ${present("snapshot")}
        WHEN 'state' THEN ${present("state")}
        WHEN 'apply' THEN ${present("apply")}
        WHEN 'plan' THEN ${present("plan")}
        WHEN 'restore' THEN ${present("restore")}
        WHEN 'recovery' THEN ${present("recovery")}
        ELSE 1
      END
    ))
      OR (o.read_value IS NOT NULL AND (
      CASE o.kind
        WHEN 'source' THEN NOT ${reads("source")}
        WHEN 'snapshot' THEN NOT ${reads("snapshot")}
        WHEN 'state' THEN NOT ${reads("state")}
        WHEN 'apply' THEN NOT ${reads("apply")}
        WHEN 'plan' THEN NOT ${reads("plan")}
        WHEN 'restore' THEN NOT ${reads("restore")}
        WHEN 'recovery' THEN NOT ${reads("recovery")}
        ELSE 1
      END
    ))
    )
  )`;
  const coherentDestroyed =
    d1SourceSyncSettlementCoherentDestroyedCapsuleSql("c");
  const censusMismatch = `(
    (SELECT count(*) FROM capsules c
      WHERE c.space_id = json_extract(e.payload, '$.workspaceId')
        AND (c.id = (SELECT json_extract(s.record_json, '$.ownerCapsuleId') FROM sources s WHERE s.id = json_extract(e.payload, '$.terminalRun.sourceId'))
          OR ((SELECT json_extract(s.record_json, '$.ownerCapsuleId') FROM sources s WHERE s.id = json_extract(e.payload, '$.terminalRun.sourceId')) IS NULL
            AND (c.source_id = json_extract(e.payload, '$.terminalRun.sourceId')
              OR json_extract(c.record_json, '$.sourceId') = json_extract(e.payload, '$.terminalRun.sourceId'))))
        AND NOT ${coherentDestroyed})
      <> (SELECT count(*) FROM observed_capsules)
    OR (SELECT count(*) FROM observed_capsules)
      <> (SELECT count(DISTINCT id) FROM observed_capsules)
    OR EXISTS (
      SELECT 1 FROM observed_capsules o
      WHERE typeof(o.id) <> 'text'
        OR json_extract(o.capsule_json, '$.id') IS NOT o.id
        OR json_extract(o.capsule_json, '$.workspaceId') IS NOT
          json_extract(e.payload, '$.workspaceId')
        OR NOT (o.id IS (SELECT json_extract(s.record_json, '$.ownerCapsuleId') FROM sources s WHERE s.id = json_extract(e.payload, '$.terminalRun.sourceId'))
          OR ((SELECT json_extract(s.record_json, '$.ownerCapsuleId') FROM sources s WHERE s.id = json_extract(e.payload, '$.terminalRun.sourceId')) IS NULL
            AND json_extract(o.capsule_json, '$.sourceId') IS json_extract(e.payload, '$.terminalRun.sourceId')))
        OR json_extract(o.capsule_json, '$.status') IS 'destroyed'
        OR NOT EXISTS (
        SELECT 1 FROM capsules c
        WHERE c.id = o.id
          AND c.space_id = json_extract(e.payload, '$.workspaceId')
          AND NOT ${coherentDestroyed}
          AND ${d1SourceSyncSettlementCapsuleMatches("c", "o.capsule_json")}
      )
    )
  )`;
  const changesMismatch = `(
    (SELECT count(*) FROM observed_changes)
      <> (SELECT count(DISTINCT id) FROM observed_changes)
    OR (SELECT count(*) FROM observed_changes)
      <> (SELECT count(DISTINCT json_extract(activity_json, '$.id'))
          FROM observed_changes)
    OR EXISTS (
      SELECT 1 FROM observed_changes ch
      WHERE COALESCE(json_valid(ch.before_json), 0) <> 1
        OR COALESCE(json_valid(ch.capsule_json), 0) <> 1
        OR COALESCE(json_valid(ch.activity_json), 0) <> 1
        OR typeof(ch.id) <> 'text'
        OR typeof(json_extract(ch.activity_json, '$.id')) <> 'text'
        OR json_extract(ch.capsule_json, '$.id') IS NOT ch.id
        OR json_extract(ch.capsule_json, '$.workspaceId') IS NOT
          json_extract(e.payload, '$.workspaceId')
        OR json_extract(ch.capsule_json, '$.status') IS NOT 'stale'
        OR json_extract(ch.activity_json, '$.action') IS NOT 'capsule.stale'
        OR json_extract(ch.activity_json, '$.targetType') IS NOT 'capsule'
        OR json_extract(ch.activity_json, '$.targetId') IS NOT ch.id
        OR json_extract(ch.activity_json, '$.workspaceId') IS NOT
          json_extract(e.payload, '$.workspaceId')
        OR NOT EXISTS (
          SELECT 1 FROM observed_capsules o
          WHERE o.id = ch.id
            AND CASE
              WHEN COALESCE(json_valid(o.capsule_json), 0) = 1
                AND COALESCE(json_valid(ch.before_json), 0) = 1
                THEN json(o.capsule_json) = json(ch.before_json)
              ELSE 0
            END
        )
        OR NOT EXISTS (
          SELECT 1 FROM capsules c
          WHERE c.id = ch.id
            AND c.space_id = json_extract(e.payload, '$.workspaceId')
            AND ${d1SourceSyncSettlementCapsuleMatches("c", "ch.before_json")}
        )
      )
    OR EXISTS (
      SELECT 1 FROM audit_events a
      JOIN observed_changes ch
        ON a.id = json_extract(ch.activity_json, '$.id')
      WHERE COALESCE(json_valid(a.record_json), 0) <> 1
        OR a.space_id IS NOT json_extract(ch.activity_json, '$.workspaceId')
        OR a.actor_id IS NOT json_extract(ch.activity_json, '$.actorId')
        OR a.action IS NOT json_extract(ch.activity_json, '$.action')
        OR a.target_type IS NOT json_extract(ch.activity_json, '$.targetType')
        OR a.target_id IS NOT json_extract(ch.activity_json, '$.targetId')
        OR a.run_id IS NOT json_extract(ch.activity_json, '$.runId')
        OR a.created_at IS NOT json_extract(ch.activity_json, '$.createdAt')
        OR CASE
          WHEN COALESCE(json_valid(a.record_json), 0) = 1
            AND COALESCE(json_valid(ch.activity_json), 0) = 1
            THEN json(a.record_json) IS NOT json(ch.activity_json)
          ELSE 1
        END
    )
  )`;
  const candidateRun = `EXISTS (
    SELECT 1 FROM source_sync_runs r
    WHERE r.id = json_extract(e.payload, '$.terminalRun.id')
      AND r.type = 'source_sync'
      AND r.status = 'running'
      AND r.lease_token IS json_extract(e.payload, '$.leaseToken')
      AND r.space_id IS json_extract(e.payload, '$.terminalRun.workspaceId')
      AND r.source_id IS json_extract(e.payload, '$.terminalRun.sourceId')
      AND COALESCE(json_valid(r.normalized_json), 0) = 1
      AND json_type(r.normalized_json, '$') = 'object'
      AND json_extract(r.normalized_json, '$.status') IS 'running'
      AND json_extract(r.normalized_json, '$.kind') IS 'source_sync'
      AND json_extract(r.normalized_json, '$.id') IS
        json_extract(e.payload, '$.terminalRun.id')
      AND json_extract(r.normalized_json, '$.workspaceId') IS
        json_extract(e.payload, '$.terminalRun.workspaceId')
      AND json_extract(r.normalized_json, '$.sourceId') IS
        json_extract(e.payload, '$.terminalRun.sourceId')
      AND json_extract(r.normalized_json, '$.url') IS
        json_extract(e.payload, '$.terminalRun.url')
      AND json_extract(r.normalized_json, '$.ref') IS
        json_extract(e.payload, '$.terminalRun.ref')
      AND json_extract(r.normalized_json, '$.path') IS
        json_extract(e.payload, '$.terminalRun.path')
      AND json_extract(r.normalized_json, '$.archiveRef') IS
        json_extract(e.payload, '$.terminalRun.archiveRef')
      AND (
        json_type(r.normalized_json, '$.snapshotId') IS NULL
        OR (
          json_type(r.normalized_json, '$.snapshotId') = 'text'
          AND json_extract(r.normalized_json, '$.snapshotId') IS
            coalesce(
              json_extract(e.payload, '$.terminalRun.requestedSnapshotId'),
              json_extract(e.payload, '$.terminalRun.snapshotId')
            )
        )
      )
      AND coalesce(json_extract(r.normalized_json, '$.intent'), 'observe') IS
        coalesce(json_extract(e.payload, '$.terminalRun.intent'), 'observe')
  )`;
  const laneMismatch = `(
    CASE
      WHEN json_type(e.payload, '$.snapshotLane.latestId') IS NULL
        OR json_type(e.payload, '$.snapshotLane.latestId') = 'null'
      THEN EXISTS (
        SELECT 1 FROM source_snapshots s
        WHERE s.source_id IS json_extract(e.payload, '$.snapshotLane.sourceId')
          AND json_extract(s.record_json, '$.workspaceId') IS json_extract(e.payload, '$.snapshotLane.workspaceId')
          AND json_extract(s.record_json, '$.url') IS json_extract(e.payload, '$.snapshotLane.url')
          AND json_extract(s.record_json, '$.ref') IS json_extract(e.payload, '$.snapshotLane.ref')
          AND json_extract(s.record_json, '$.path') IS json_extract(e.payload, '$.snapshotLane.path')
      )
      ELSE NOT EXISTS (
        SELECT 1 FROM source_snapshots s
        WHERE s.id IS json_extract(e.payload, '$.snapshotLane.latestId')
          AND s.source_id IS json_extract(e.payload, '$.snapshotLane.sourceId')
          AND s.fetched_at IS json_extract(e.payload, '$.snapshotLane.latestFetchedAt')
          AND s.record_json IS json_extract(e.payload, '$.snapshotLane.latestRecordJson')
          AND json_extract(s.record_json, '$.workspaceId') IS json_extract(e.payload, '$.snapshotLane.workspaceId')
          AND json_extract(s.record_json, '$.url') IS json_extract(e.payload, '$.snapshotLane.url')
          AND json_extract(s.record_json, '$.ref') IS json_extract(e.payload, '$.snapshotLane.ref')
          AND json_extract(s.record_json, '$.path') IS json_extract(e.payload, '$.snapshotLane.path')
      ) OR EXISTS (
        SELECT 1 FROM source_snapshots s
        WHERE s.source_id IS json_extract(e.payload, '$.snapshotLane.sourceId')
          AND json_extract(s.record_json, '$.workspaceId') IS json_extract(e.payload, '$.snapshotLane.workspaceId')
          AND json_extract(s.record_json, '$.url') IS json_extract(e.payload, '$.snapshotLane.url')
          AND json_extract(s.record_json, '$.ref') IS json_extract(e.payload, '$.snapshotLane.ref')
          AND json_extract(s.record_json, '$.path') IS json_extract(e.payload, '$.snapshotLane.path')
          AND (s.fetched_at > json_extract(e.payload, '$.snapshotLane.latestFetchedAt')
            OR (s.fetched_at = json_extract(e.payload, '$.snapshotLane.latestFetchedAt')
              AND s.id > json_extract(e.payload, '$.snapshotLane.latestId')))
      )
    END
  )`;
  return `
WITH
  envelope AS (SELECT ${D1_SOURCE_SYNC_SETTLEMENT_BIND_MARKER} AS payload),
  e AS (SELECT payload FROM envelope),
  observed_capsules AS (
    SELECT
      json_extract(item.value, '$.id') AS id,
      json_extract(item.value, '$.capsule') AS capsule_json
    FROM e, json_each(e.payload, '$.capsules') AS item
  ),
  observed_reads AS (
    SELECT
      json_extract(item.value, '$.kind') AS kind,
      json_extract(item.value, '$.id') AS id,
      json_extract(item.value, '$.value') AS read_value
    FROM e, json_each(e.payload, '$.reads') AS item
  ),
  observed_changes AS (
    SELECT
      json_extract(item.value, '$.id') AS id,
      json_extract(item.value, '$.before') AS before_json,
      json_extract(item.value, '$.capsule') AS capsule_json,
      json_extract(item.value, '$.activity') AS activity_json
    FROM e, json_each(e.payload, '$.changes') AS item
  ),
  normalized_runs AS MATERIALIZED (
    SELECT
      r.*,
      ${d1SourceSyncSettlementRunJson("r")} AS normalized_json
    FROM runs r
    WHERE EXISTS (
      SELECT 1 FROM observed_reads o
      WHERE o.id = r.id
        AND (
          (o.kind = 'apply' AND r.type IN ('apply', 'destroy_apply'))
          OR (o.kind = 'plan'
            AND r.type IN ('plan', 'destroy_plan', 'drift_check'))
          OR (o.kind = 'restore' AND r.type IN ('backup', 'restore'))
        )
    )
  ),
  source_sync_runs AS MATERIALIZED (
    SELECT
      r.*,
      ${d1SourceSyncSettlementRunJson("r", true)} AS normalized_json
    FROM runs r, e
    WHERE r.type = 'source_sync'
      AND r.id = json_extract(e.payload, '$.terminalRun.id')
  )
INSERT INTO runs (
  id, run_group_id, space_id, source_id, installation_id, environment,
  type, status, lease_token, heartbeat_at, run_json, created_at
)
SELECT
  json_extract(e.payload, '$.terminalRun.id'), NULL, NULL, NULL, NULL, NULL,
  NULL, NULL, NULL, NULL, NULL, NULL
FROM e
WHERE NOT (
  EXISTS (
    SELECT 1 FROM workspaces w
    WHERE w.id = json_extract(e.payload, '$.workspaceId')
      AND w.management_state IN ('active', 'draining')
  )
  AND ${candidateRun}
  AND NOT ${laneMismatch}
  AND NOT ${censusMismatch}
  AND NOT ${readMismatch}
  AND NOT ${changesMismatch}
  AND json_extract(e.payload, '$.workspaceId') IS
    json_extract(e.payload, '$.terminalRun.workspaceId')
)`;
}

const D1_SOURCE_SYNC_SETTLEMENT_GUARD_SQL =
  d1SourceSyncSettlementGuardSql();

function d1SourceSyncSettlementGuardStmt(
  db: D1Database,
  serialized: string,
): D1PreparedStatement {
  return d1SourceSyncSettlementPreparedStatement(
    db,
    D1_SOURCE_SYNC_SETTLEMENT_GUARD_SQL,
    serialized,
  );
}

const D1_BULK_SOURCE_SYNC_STALE_CAPSULES_SQL = `
WITH envelope AS (
  SELECT ${D1_SOURCE_SYNC_SETTLEMENT_BIND_MARKER} AS payload
),
observed_changes AS (
  SELECT
    json_extract(item.value, '$.before') AS before_json,
    json_extract(item.value, '$.capsule') AS capsule_json
  FROM envelope, json_each(envelope.payload, '$.changes') AS item
)
UPDATE capsules AS c
SET
  status = json_extract(ch.capsule_json, '$.status'),
  record_json = json(ch.capsule_json),
  updated_at = json_extract(ch.capsule_json, '$.updatedAt')
FROM observed_changes AS ch CROSS JOIN envelope AS e
WHERE c.id = json_extract(ch.capsule_json, '$.id')
  AND c.space_id = json_extract(e.payload, '$.workspaceId')
  AND json(c.record_json) = json(ch.before_json)
  AND c.status IS json_extract(ch.before_json, '$.status')
`;

function d1BulkSourceSyncStaleCapsulesStmt(
  db: D1Database,
  serialized: string,
): D1PreparedStatement {
  return d1SourceSyncSettlementPreparedStatement(
    db,
    D1_BULK_SOURCE_SYNC_STALE_CAPSULES_SQL,
    serialized,
  );
}

/** Capture app authority from the same rows changed by the guarded settlement batch. */
function d1StoreSourceSyncAutoUpdateTargets(
  db: D1Database,
  serialized: string,
  physicalAppOwnership: boolean,
): D1PreparedStatement {
  const owner = physicalAppOwnership ? `CASE WHEN c.owner_account_id IS NULL THEN
      json_object('kind', 'legacy')
    ELSE json_object('kind', 'owned', 'ownerAccountId', c.owner_account_id,
      'ownershipEpoch', c.ownership_epoch, 'managementEpoch', c.management_epoch,
      'managementState', c.management_state) END` : "json_object('kind', 'legacy')";
  const activeApp = physicalAppOwnership ? `c.owner_account_id IS NULL OR (
      length(trim(c.owner_account_id)) > 0 AND c.management_state = 'active'
      AND c.ownership_epoch >= 0 AND c.management_epoch >= 0
    )` : "1";
  return d1SourceSyncSettlementPreparedStatement(db, `
WITH envelope AS (SELECT ${D1_SOURCE_SYNC_SETTLEMENT_BIND_MARKER} AS payload)
UPDATE runs AS r
SET run_json = json_set(r.run_json, '$.sourceSyncAutoUpdateTargets', json((
  SELECT json_group_array(json_object(
    'capsuleId', c.id,
    'installConfigId', c.install_config_id,
    'autoUpdateRevision', json_extract(c.record_json, '$.autoUpdateRevision'),
    'currentStateGeneration', c.current_state_generation,
    'currentStateVersionId', c.current_state_version_id,
    'executionAuthorityEpoch', c.execution_authority_epoch,
    'appAuthority', json(${owner})
  ))
  FROM json_each(envelope.payload, '$.changes') AS ch
  JOIN capsules AS c ON c.id = json_extract(ch.value, '$.id')
  WHERE c.space_id = r.space_id AND c.status = 'stale'
    AND json_type(c.record_json, '$.autoUpdate') = 'true'
    AND c.execution_authority_epoch >= 1
    AND (${activeApp})
)))
FROM envelope
WHERE r.id = json_extract(envelope.payload, '$.terminalRun.id')
  AND r.type = 'source_sync' AND r.status = 'succeeded'`, serialized);
}

const D1_BULK_SOURCE_SYNC_ACTIVITY_SQL = `
WITH envelope AS (
  SELECT ${D1_SOURCE_SYNC_SETTLEMENT_BIND_MARKER} AS payload
),
observed_changes AS (
  SELECT json_extract(item.value, '$.activity') AS activity_json
  FROM envelope, json_each(envelope.payload, '$.changes') AS item
)
INSERT INTO audit_events (
  id, space_id, actor_id, action, target_type, target_id,
  run_id, created_at, record_json
)
SELECT
  json_extract(activity_json, '$.id'),
  json_extract(activity_json, '$.workspaceId'),
  json_extract(activity_json, '$.actorId'),
  json_extract(activity_json, '$.action'),
  json_extract(activity_json, '$.targetType'),
  json_extract(activity_json, '$.targetId'),
  json_extract(activity_json, '$.runId'),
  json_extract(activity_json, '$.createdAt'),
  json(activity_json)
FROM observed_changes
WHERE COALESCE(json_valid(activity_json), 0) = 1
ON CONFLICT(id) DO NOTHING
`;

function d1BulkSourceSyncActivityStmt(
  db: D1Database,
  serialized: string,
): D1PreparedStatement {
  return d1SourceSyncSettlementPreparedStatement(
    db,
    D1_BULK_SOURCE_SYNC_ACTIVITY_SQL,
    serialized,
  );
}

function d1UpsertRunStmt(
  orm: DrizzleD1Database<typeof schema>,
  type: string,
  run: PlanRun | ApplyRun | SourceSyncRun | Run,
) {
  const generic = run as Partial<Run>;
  const plan = isPlanRunRecord(run);
  const publicRun = publicStoredRun(plan ? withoutPendingAutoApply(run) : run);
  const values = {
    id: run.id,
    runGroupId: generic.runGroupId ?? null,
    workspaceId: run.workspaceId,
    sourceId: generic.sourceId ?? null,
    capsuleId: "capsuleId" in run ? (run.capsuleId ?? null) : null,
    environment: d1PersistedRunEnvironment(type, run),
    type,
    status: run.status,
    leaseToken: null,
    heartbeatAt: run.heartbeatAt ?? null,
    runJson: publicRun as unknown,
    createdAt: String(run.createdAt),
  };
  const merged = plan || type === RUN_KIND_APPLY || type === "destroy_apply"
    ? d1RunJsonPreservingAuditEvents(publicRun as PlanRun | ApplyRun)
    : d1RunJsonPreservingAuthority(publicRun);
  // An Apply may have captured its Plan before its reservation was cleared.
  const runJson = plan ? sql`json_patch(${merged}, CASE
    WHEN json_type(${schema.runs.runJson}, '$.pendingAutoApplyRunId') = 'text'
    THEN json_object('pendingAutoApplyRunId', json_extract(${schema.runs.runJson}, '$.pendingAutoApplyRunId'))
    ELSE '{}'
  END)` : merged;
  return orm
    .insert(schema.runs)
    .values(values)
    .onConflictDoUpdate({
      target: schema.runs.id,
      // The surrounding batch starts with d1RunIdentityGuardStmt, while this
      // conditional conflict update remains a last-line fence if this helper
      // is reused outside one of those commit tails.
      setWhere: d1RunStoredIdentityWhere(run, [type]),
      set: { ...values, runJson },
    });
}

/**
 * Advance a Source's scheduler cursor as part of the same lease-fenced
 * SourceSync success batch. The conditional update never creates a row and
 * only touches the Source whose persisted owner/address exactly matches the
 * terminal Run. `json_set` merges the two cursor fields into the existing
 * record so unrelated configuration/credential metadata cannot be clobbered.
 */
function d1UpdateSourceSyncCursorStmt(
  orm: DrizzleD1Database<typeof schema>,
  run: SourceSyncRun,
  snapshot: SourceSnapshot,
) {
  const observedAt = run.finishedAt ?? snapshot.fetchedAt;
  return orm
    .update(schema.sources)
    .set({
      recordJson: sql<StoredSource>`json_set(
        ${schema.sources.recordJson},
        '$.lastSeenCommit', ${snapshot.resolvedCommit},
        '$.updatedAt', ${observedAt}
      )`,
      updatedAt: observedAt,
    })
    .where(
      and(
        eq(schema.sources.id, run.sourceId),
        eq(schema.sources.workspaceId, run.workspaceId),
        sql`json_extract(${schema.sources.recordJson}, '$.url') = ${run.url}`,
        sql`json_extract(${schema.sources.recordJson}, '$.defaultRef') = ${run.ref}`,
        sql`json_extract(${schema.sources.recordJson}, '$.defaultPath') = ${run.path}`,
      ),
    );
}

function d1UpdateSourceSnapshotObservationStmt(
  orm: DrizzleD1Database<typeof schema>,
  previous: SourceSnapshot,
  previousRecordJson: string,
  replacement: SourceSnapshot,
) {
  return orm.update(schema.sourceSnapshots)
    .set({ recordJson: replacement })
    .where(and(
      eq(schema.sourceSnapshots.id, previous.id),
      eq(schema.sourceSnapshots.sourceId, previous.sourceId),
      sql`${schema.sourceSnapshots.recordJson} = ${previousRecordJson}`,
      eq(schema.sourceSnapshots.fetchedAt, previous.fetchedAt),
    ));
}

function d1InsertSourceSnapshotIfAbsentStmt(
  orm: DrizzleD1Database<typeof schema>,
  snapshot: SourceSnapshot,
) {
  const values = {
    id: snapshot.id,
    sourceId: snapshot.sourceId,
    recordJson: snapshot,
    fetchedAt: snapshot.fetchedAt,
  };
  return orm
    .insert(schema.sourceSnapshots)
    .values(values)
    .onConflictDoNothing({ target: schema.sourceSnapshots.id });
}

/**
 * Fails the surrounding D1 batch unless the immutable snapshot row is exactly
 * the one observed/inserted by this commit. The deliberate same-id insert has
 * no conflict handler, so a mismatched existing row aborts and rolls back the
 * already-issued terminal Run write.
 */
function d1SourceSnapshotExactGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  snapshot: SourceSnapshot,
) {
  const exact = orm
    .select({ one: sql`1` })
    .from(schema.sourceSnapshots)
    .where(
      and(
        eq(schema.sourceSnapshots.id, snapshot.id),
        eq(schema.sourceSnapshots.sourceId, snapshot.sourceId),
        eq(schema.sourceSnapshots.recordJson, snapshot),
        eq(schema.sourceSnapshots.fetchedAt, snapshot.fetchedAt),
      ),
    );
  return orm.insert(schema.sourceSnapshots).select(
    orm
      .select({
        id: sql<string>`${snapshot.id}`.as("id"),
        sourceId: sql<string>`${snapshot.sourceId}`.as("sourceId"),
        recordJson: sql<SourceSnapshot>`${JSON.stringify(snapshot)}`.as(
          "recordJson",
        ),
        fetchedAt: sql<string>`${snapshot.fetchedAt}`.as("fetchedAt"),
      })
      .from(sql`(select 1) as source_snapshot_guard`)
      .where(notExists(exact)),
  );
}

function d1RunLeaseGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  runId: string,
  leaseToken: string,
  types: readonly string[],
  sourceSyncIdentity?: SourceSyncRun,
) {
  const expectedLease = orm
    .select({ one: sql`1` })
    .from(schema.runs)
    .where(
      and(
        eq(schema.runs.id, runId),
        inArray(schema.runs.type, [...types]),
        eq(schema.runs.status, "running"),
        eq(schema.runs.leaseToken, leaseToken),
        sourceSyncIdentity === undefined
          ? undefined
          : d1SourceSyncRunStoredIdentityWhere(sourceSyncIdentity),
      ),
    );
  return orm.insert(schema.runs).select(
    orm
      .select({
        id: sql<string>`${runId}`.as("id"),
        runGroupId: sql<string | null>`null`.as("runGroupId"),
        // A failed predicate must abort even when the Run was concurrently
        // deleted. The deliberately invalid NULL in a NOT NULL column makes
        // the guard statement fail instead of selecting zero source rows and
        // allowing the later terminal upsert to resurrect a lease-less Run.
        workspaceId: sql<string>`null`.as("workspaceId"),
        sourceId: sql<string | null>`null`.as("sourceId"),
        capsuleId: sql<string | null>`null`.as("capsuleId"),
        environment: sql<string | null>`null`.as("environment"),
        type: sql<string>`null`.as("type"),
        status: sql<string>`null`.as("status"),
        leaseToken: sql<string | null>`null`.as("leaseToken"),
        heartbeatAt: sql<number | null>`null`.as("heartbeatAt"),
        runJson: sql<Run>`null`.as("runJson"),
        createdAt: sql<string>`null`.as("createdAt"),
      })
      .from(sql`(select 1) as guard_source`)
      .where(notExists(expectedLease)),
  );
}

/**
 * Abort an atomic terminal batch when the id is occupied by a different Run
 * owner/kind.  The guard permits an absent row (the existing upsert semantics)
 * and an exact immutable identity, but deliberately selects the invalid row
 * only for an occupied/mismatched id so D1 rolls back every later ledger write
 * instead of letting the upsert's conflict handler silently no-op.
 */
function d1RunIdentityGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  run: PlanRun | ApplyRun | SourceSyncRun | Run,
  type: string,
) {
  const occupied = orm
    .select({ one: sql`1` })
    .from(schema.runs)
    .where(eq(schema.runs.id, run.id));
  const exact = orm
    .select({ one: sql`1` })
    .from(schema.runs)
    .where(d1RunStoredIdentityWhere(run, [type]));
  return orm.insert(schema.runs).select(
    orm
      .select(d1InvalidWorkspaceManagementGuardRow(run.id))
      .from(sql`(select 1) as run_identity_guard_source`)
      .where(and(exists(occupied), notExists(exact))),
  );
}

/**
 * Fence a Run update to the physical owner/kind and its JSON identity.  The
 * indexed columns are redundant with run_json, so both representations must
 * still describe the candidate row before a transition may win.  Mutable
 * progress (status, heartbeat, diagnostics, and so on) is deliberately not
 * part of this identity predicate; the caller supplies those through the
 * separate CAS fences.
 */
function d1RunStoredIdentityWhere(
  run: PlanRun | ApplyRun | SourceSyncRun | Run,
  types: readonly string[],
): SQL {
  const runJson = schema.runs.runJson;
  const sourceSyncRun = isSourceSyncRunRecord(run as StoredRunRecord)
    ? (run as SourceSyncRun)
    : undefined;
  const kind = isRestoreRunRecord(run as StoredRunRecord)
    ? sql`json_extract(${runJson}, '$.type') = 'restore'`
    : undefined;
  const jsonIdentity = sourceSyncRun
    ? d1SourceSyncRunStoredIdentityMatches(sourceSyncRun)
    : and(
        sql`json_valid(${runJson}) = 1`,
        sql`json_extract(${runJson}, '$.id') = ${run.id}`,
        sql`json_extract(${runJson}, '$.workspaceId') = ${run.workspaceId}`,
        kind,
      );
  return and(
    eq(schema.runs.id, run.id),
    eq(schema.runs.workspaceId, run.workspaceId),
    inArray(schema.runs.type, [...types]),
    jsonIdentity,
  )!;
}

/**
 * A fresh execution lease is authorized by the tuple captured when the Run
 * was admitted, not by the replacement payload or a caller's optional
 * expectation.  This predicate validates that private tuple and matches it
 * to the currently active Workspace epoch in one UPDATE statement.
 */
function d1RunStoredManagementAuthorityMatchesCurrentWorkspace(): SQL {
  const runJson = schema.runs.runJson;
  const authorityPath = "$.workspaceManagementAuthority";
  const authorityWorkspacePath =
    "$.workspaceManagementAuthority.workspaceId";
  const authorityStatePath =
    "$.workspaceManagementAuthority.managementState";
  const authorityEpochPath =
    "$.workspaceManagementAuthority.managementEpoch";
  const safeEpoch = 9_007_199_254_740_991;
  return sql`json_valid(${runJson}) = 1
    AND json_type(${runJson}, ${authorityPath}) = 'object'
    AND json_type(${runJson}, ${authorityWorkspacePath}) = 'text'
    AND json_type(${runJson}, ${authorityStatePath}) = 'text'
    AND json_extract(${runJson}, ${authorityWorkspacePath}) = ${schema.runs.workspaceId}
    AND json_extract(${runJson}, ${authorityStatePath}) = 'active'
    AND json_type(${runJson}, ${authorityEpochPath}) = 'integer'
    AND CAST(json_extract(${runJson}, ${authorityEpochPath}) AS INTEGER) > 0
    AND CAST(json_extract(${runJson}, ${authorityEpochPath}) AS INTEGER) <= ${safeEpoch}
    AND EXISTS (
      SELECT 1
      FROM ${schema.workspaces}
      WHERE ${schema.workspaces.id} = ${schema.runs.workspaceId}
        AND ${schema.workspaces.managementState} = 'active'
        AND ${schema.workspaces.managementEpoch} = CAST(json_extract(${runJson}, ${authorityEpochPath}) AS INTEGER)
    )`;
}

/**
 * Drain settlement keeps the original admission tuple while the current
 * Workspace is in the exact draining epoch captured by the caller.  The
 * predicate is part of the same Run UPDATE as the snapshot/lease CAS; a stale
 * or malformed private tuple therefore cannot authorize a terminal write.
 */
function d1RunDrainSettlementManagementFence(
  expected: FreezeWorkspaceManagementExpectation,
): SQL {
  const runJson = schema.runs.runJson;
  const authorityPath = "$.workspaceManagementAuthority";
  const authorityWorkspacePath =
    "$.workspaceManagementAuthority.workspaceId";
  const authorityStatePath =
    "$.workspaceManagementAuthority.managementState";
  const authorityEpochPath =
    "$.workspaceManagementAuthority.managementEpoch";
  const safeEpoch = 9_007_199_254_740_991;
  return sql`CASE
    WHEN json_valid(${runJson}) = 1
      AND json_type(${runJson}, ${authorityPath}) = 'object'
      AND json_type(${runJson}, ${authorityWorkspacePath}) = 'text'
      AND trim(json_extract(${runJson}, ${authorityWorkspacePath})) <> ''
      AND json_extract(${runJson}, ${authorityWorkspacePath}) = ${schema.runs.workspaceId}
      AND json_type(${runJson}, ${authorityStatePath}) = 'text'
      AND json_extract(${runJson}, ${authorityStatePath}) = 'active'
      AND json_type(${runJson}, ${authorityEpochPath}) = 'integer'
      AND CAST(json_extract(${runJson}, ${authorityEpochPath}) AS INTEGER) > 0
      AND CAST(json_extract(${runJson}, ${authorityEpochPath}) AS INTEGER) <= ${safeEpoch}
      AND CAST(json_extract(${runJson}, ${authorityEpochPath}) AS INTEGER) < ${expected.managementEpoch}
    THEN 1
    ELSE 0
  END`;
}

/**
 * Complete in-batch admission fence for local Capsule abandonment. Keep this
 * predicate shared by the binding DELETE and Capsule UPDATE: if any persisted
 * owner, lifecycle cursor, Workspace authority, or runtime evidence changes,
 * neither statement may perform a cleanup.
 */
function d1CapsuleAbandonmentEligibility(
  orm: DrizzleD1Database<typeof schema>,
  input: CommitCapsuleAbandonmentInput,
): SQL {
  const expected = input.expected;
  const capsule = schema.capsules;
  const workspace = schema.workspaces;
  const workspaceAuthority = orm
    .select({ one: sql`1` })
    .from(workspace)
    .where(
      and(
        eq(workspace.id, expected.workspaceId),
        eq(workspace.managementState, "active"),
        eq(
          workspace.managementEpoch,
          input.expectedWorkspaceManagementAuthority.managementEpoch,
        ),
      ),
    );
  const runtimeSafetyCandidate = orm
    .select({ one: sql`1` })
    .from(schema.runs)
    .where(d1RuntimeSafetyCandidateWhere(input.capsuleId));
  const normalApplyInFlight = orm
    .select({ one: sql`1` })
    .from(schema.runs)
    .where(
      and(
        eq(schema.runs.capsuleId, input.capsuleId),
        eq(schema.runs.type, RUN_KIND_APPLY),
        inArray(schema.runs.status, ["queued", "running"]),
      ),
    );
  const invalidBindingSlot = orm
    .select({ one: sql`1` })
    .from(schema.providerBindingSets)
    .where(
      and(
        eq(schema.providerBindingSets.capsuleId, input.capsuleId),
        eq(
          schema.providerBindingSets.environment,
          expected.environment,
        ),
        or(
          ne(schema.providerBindingSets.workspaceId, expected.workspaceId),
          sql`json_type(${schema.providerBindingSets.recordJson}, '$.id') IS NULL
            OR json_type(${schema.providerBindingSets.recordJson}, '$.id') <> 'text'
            OR length(COALESCE(json_extract(${schema.providerBindingSets.recordJson}, '$.id'), '')) = 0
            OR json_extract(${schema.providerBindingSets.recordJson}, '$.id') <> ${schema.providerBindingSets.id}`,
          sql`json_type(${schema.providerBindingSets.recordJson}, '$.workspaceId') IS NULL
            OR json_type(${schema.providerBindingSets.recordJson}, '$.workspaceId') <> 'text'
            OR json_extract(${schema.providerBindingSets.recordJson}, '$.workspaceId') <> ${expected.workspaceId}`,
          sql`json_type(${schema.providerBindingSets.recordJson}, '$.capsuleId') IS NULL
            OR json_type(${schema.providerBindingSets.recordJson}, '$.capsuleId') <> 'text'
            OR json_extract(${schema.providerBindingSets.recordJson}, '$.capsuleId') <> ${input.capsuleId}`,
          sql`json_type(${schema.providerBindingSets.recordJson}, '$.environment') IS NULL
            OR json_type(${schema.providerBindingSets.recordJson}, '$.environment') <> 'text'
            OR json_extract(${schema.providerBindingSets.recordJson}, '$.environment') <> ${expected.environment}`,
        ),
      ),
    );
  return and(
    eq(capsule.id, input.capsuleId),
    eq(capsule.workspaceId, expected.workspaceId),
    eq(capsule.environment, expected.environment),
    eq(capsule.executionAuthorityEpoch, expected.executionAuthorityEpoch),
    isNull(capsule.currentStateVersionId),
    expected.currentStateVersionId === undefined ? sql`true` : sql`false`,
    eq(capsule.currentStateGeneration, expected.currentStateGeneration),
    eq(capsule.currentStateGeneration, 0),
    expected.currentOutputId === undefined
      ? isNull(capsule.currentOutputId)
      : eq(capsule.currentOutputId, expected.currentOutputId),
    eq(capsule.status, expected.status),
    ne(capsule.status, "destroyed"),
    // The physical columns are indexed projections; these JSON comparisons
    // also reject a repaired/torn record that would otherwise share the row id.
    sql`json_extract(${capsule.recordJson}, '$.id') = ${input.capsuleId}`,
    sql`json_extract(${capsule.recordJson}, '$.workspaceId') = ${expected.workspaceId}`,
    sql`json_extract(${capsule.recordJson}, '$.environment') = ${expected.environment}`,
    sql`json_extract(${capsule.recordJson}, '$.status') = ${expected.status}`,
    sql`json_extract(${capsule.recordJson}, '$.currentStateGeneration') = ${expected.currentStateGeneration}`,
    sql`json_extract(${capsule.recordJson}, '$.currentStateVersionId') IS NULL`,
    expected.currentOutputId === undefined
      ? sql`json_extract(${capsule.recordJson}, '$.currentOutputId') IS NULL`
      : sql`json_extract(${capsule.recordJson}, '$.currentOutputId') = ${expected.currentOutputId}`,
    expected.autoUpdate === undefined
      ? sql`json_extract(${capsule.recordJson}, '$.autoUpdate') IS NULL`
      : sql`json_extract(${capsule.recordJson}, '$.autoUpdate') = ${expected.autoUpdate ? 1 : 0}`,
    expected.autoUpdateAttemptSourceSnapshotId === undefined
      ? sql`json_extract(${capsule.recordJson}, '$.autoUpdateAttemptSourceSnapshotId') IS NULL`
      : sql`json_extract(${capsule.recordJson}, '$.autoUpdateAttemptSourceSnapshotId') = ${expected.autoUpdateAttemptSourceSnapshotId}`,
    expected.compatibilityReportId === undefined
      ? sql`json_extract(${capsule.recordJson}, '$.compatibilityReportId') IS NULL`
      : sql`json_extract(${capsule.recordJson}, '$.compatibilityReportId') = ${expected.compatibilityReportId}`,
    expected.compatibilityStatus === undefined
      ? sql`json_extract(${capsule.recordJson}, '$.compatibilityStatus') IS NULL`
      : sql`json_extract(${capsule.recordJson}, '$.compatibilityStatus') = ${expected.compatibilityStatus}`,
    exists(workspaceAuthority),
    notExists(runtimeSafetyCandidate),
    // Runtime-safety intentionally omits normal Apply queued/running rows;
    // abandonment must fence those separately because a stale lease does not
    // prove that provider work has stopped.
    notExists(normalApplyInFlight),
    // A binding slot is safe to delete only when both its indexed owner and
    // its persisted JSON identity target this Capsule. Missing slots remain
    // eligible; malformed/orphaned rows fail closed and stay for repair.
    notExists(invalidBindingSlot),
  )!;
}

/** App authority lives in JSON until v77 physical columns are available. */
function d1AppPlanAuthorityWhere(capsuleJson: SQL, planJson: SQL, continuation: SQL,
  physical: boolean): SQL {
  const owner = physical ? sql`${schema.capsules.ownerAccountId}`
    : sql`json_extract(${capsuleJson}, '$.ownerAccountId')`;
  const ownerEpoch = physical ? sql`${schema.capsules.ownershipEpoch}`
    : sql`json_extract(${capsuleJson}, '$.ownershipEpoch')`;
  const managementEpoch = physical ? sql`${schema.capsules.managementEpoch}`
    : sql`json_extract(${capsuleJson}, '$.managementEpoch')`;
  const state = physical ? sql`${schema.capsules.managementState}`
    : sql`json_extract(${capsuleJson}, '$.managementState')`;
  const legacy = physical ? sql`${schema.capsules.ownerAccountId} IS NULL`
    : sql`json_type(${capsuleJson}, '$.ownerAccountId') IS NULL
      AND json_type(${capsuleJson}, '$.ownershipEpoch') IS NULL
      AND json_type(${capsuleJson}, '$.managementEpoch') IS NULL
      AND json_type(${capsuleJson}, '$.managementState') IS NULL`;
  const ownedShape = physical ? sql`${schema.capsules.ownerAccountId} IS NOT NULL`
    : sql`json_type(${capsuleJson}, '$.ownerAccountId') = 'text'
      AND json_type(${capsuleJson}, '$.ownershipEpoch') = 'integer'
      AND json_type(${capsuleJson}, '$.managementEpoch') = 'integer'`;
  const planOwnerEpoch = sql`json_extract(${planJson}, '$.ownershipEpoch')`;
  const planManagementEpoch = sql`json_extract(${planJson}, '$.appManagementEpoch')`;
  return sql`json_valid(${capsuleJson}) = 1 AND json_valid(${planJson}) = 1 AND (
    ((${legacy})
      AND json_type(${planJson}, '$.ownershipEpoch') IS NULL
      AND json_type(${planJson}, '$.appManagementEpoch') IS NULL)
    OR
    ((${ownedShape})
      AND length(trim(${owner})) > 0
      AND ${ownerEpoch} BETWEEN 0 AND 9007199254740991
      AND ${managementEpoch} BETWEEN 0 AND 9007199254740991
      AND json_type(${planJson}, '$.ownershipEpoch') = 'integer'
      AND json_type(${planJson}, '$.appManagementEpoch') = 'integer'
      AND ${planOwnerEpoch} = ${ownerEpoch}
      AND ${planManagementEpoch} BETWEEN 0 AND 9007199254740991
      AND ((${state} = 'active' AND ${planManagementEpoch} = ${managementEpoch})
        OR (${continuation} AND ${state} = 'draining'
          AND ${managementEpoch} = ${planManagementEpoch} + 1))))`;
}

function d1LegacyAppWhere(capsuleJson: SQL, physical: boolean): SQL {
  return physical
    ? sql`json_valid(${capsuleJson}) = 1 AND ${schema.capsules.ownerAccountId} IS NULL`
    : sql`json_valid(${capsuleJson}) = 1
    AND json_type(${capsuleJson}, '$.ownerAccountId') IS NULL
    AND json_type(${capsuleJson}, '$.ownershipEpoch') IS NULL
    AND json_type(${capsuleJson}, '$.managementEpoch') IS NULL
    AND json_type(${capsuleJson}, '$.managementState') IS NULL`;
}

function d1LegacyPlanUnpinnedWhere(
  orm: DrizzleD1Database<typeof schema>, planRunId: SQL,
): SQL {
  const plan = alias(schema.runs, "legacy_app_plan");
  return notExists(orm.select({ one: sql`1` }).from(plan).where(and(
    eq(plan.id, planRunId),
    or(
      sql`json_valid(${plan.runJson}) <> 1`,
      sql`json_type(${plan.runJson}, '$.ownershipEpoch') IS NOT NULL`,
      sql`json_type(${plan.runJson}, '$.appManagementEpoch') IS NOT NULL`,
    ),
  )));
}

function d1AppPlanAdmissionGuardStmt(
  orm: DrizzleD1Database<typeof schema>, run: PlanRun, physical: boolean,
) {
  const capsule = schema.capsules;
  const current = orm.select({ one: sql`1` }).from(capsule).where(and(
    eq(capsule.id, run.capsuleId!),
    eq(capsule.workspaceId, run.workspaceId),
    d1AppPlanAuthorityWhere(sql`${capsule.recordJson}`,
      sql`${JSON.stringify({ ownershipEpoch: run.ownershipEpoch, appManagementEpoch: run.appManagementEpoch })}`,
      sql`0`, physical),
  ));
  const anyCapsule = orm.select({ one: sql`1` }).from(capsule)
    .where(eq(capsule.id, run.capsuleId!));
  return orm.insert(legacyCapsuleGuardTable).select(orm.select(d1InvalidCapsuleGuardRow(run.capsuleId!))
    .from(sql`(select 1) as app_plan_guard_source`)
    .where(and(notExists(current),
      run.ownershipEpoch === undefined && run.appManagementEpoch === undefined
        ? exists(anyCapsule)
        : undefined)));
}

function d1AppApplyAdmissionGuardStmt(
  orm: DrizzleD1Database<typeof schema>, run: ApplyRun, physical: boolean,
  requireReservedAutoApply?: true,
) {
  const capsule = schema.capsules;
  const plan = schema.runs;
  const current = orm.select({ one: sql`1` }).from(capsule).where(and(
    eq(capsule.id, run.capsuleId!),
    eq(capsule.workspaceId, run.workspaceId),
    or(and(d1LegacyAppWhere(sql`${capsule.recordJson}`, physical),
      d1LegacyPlanUnpinnedWhere(orm, sql`${run.planRunId}`)),
      exists(orm.select({ one: sql`1` }).from(plan).where(and(
      eq(plan.id, run.planRunId),
      inArray(plan.type, [RUN_KIND_PLAN, "destroy_plan", "drift_check"]),
      eq(plan.capsuleId, run.capsuleId!),
      eq(plan.workspaceId, run.workspaceId),
      d1AppPlanAuthorityWhere(sql`${capsule.recordJson}`, sql`${plan.runJson}`, sql`0`, physical),
    )))),
  ));
  const existing = orm.select({ one: sql`1` }).from(schema.runs)
    .where(eq(schema.runs.id, run.id));
  const reserved = requireReservedAutoApply === true
    ? orm.select({ one: sql`1` }).from(plan).where(and(
      eq(plan.id, run.planRunId),
      eq(plan.type, RUN_KIND_PLAN),
      eq(plan.status, "succeeded"),
      eq(plan.workspaceId, run.workspaceId),
      eq(plan.capsuleId, run.capsuleId!),
      sql`json_extract(${plan.runJson}, '$.id') = ${run.planRunId}`,
      sql`json_extract(${plan.runJson}, '$.workspaceId') = ${run.workspaceId}`,
      sql`json_extract(${plan.runJson}, '$.capsuleId') = ${run.capsuleId!}`,
      sql`json_extract(${plan.runJson}, '$.operation') = ${run.operation}`,
      sql`json_extract(${plan.runJson}, '$.pendingAutoApplyRunId') = ${run.id}`,
      sql`json_type(${plan.runJson}, '$.appliedApplyRunId') IS NULL`,
    ))
    : undefined;
  return orm.insert(legacyCapsuleGuardTable).select(orm.select(d1InvalidCapsuleGuardRow(run.capsuleId!))
    .from(sql`(select 1) as app_apply_guard_source`)
    .where(and(or(notExists(current), reserved && notExists(reserved)), notExists(existing))));
}

function d1AppClaimAdmissionWhere(
  orm: DrizzleD1Database<typeof schema>, input: TransitionRunInput, physical: boolean,
): SQL {
  const capsule = schema.capsules;
  const plan = alias(schema.runs, "app_claim_plan");
  const continuation = input.expectHeartbeatAt !== undefined &&
      input.expectFrom.includes("running")
    ? sql`${schema.runs.status} = 'running'`
    : sql`0`;
  const legacyPlanWhere = input.kind === "plan"
    ? sql`json_type(${schema.runs.runJson}, '$.ownershipEpoch') IS NULL
      AND json_type(${schema.runs.runJson}, '$.appManagementEpoch') IS NULL`
    : d1LegacyPlanUnpinnedWhere(orm,
      sql`json_extract(${schema.runs.runJson}, '$.planRunId')`);
  const planWhere = input.kind === "plan"
    ? d1AppPlanAuthorityWhere(sql`${capsule.recordJson}`, sql`${schema.runs.runJson}`, continuation, physical)
    : exists(orm.select({ one: sql`1` }).from(plan).where(and(
      eq(plan.id, sql`json_extract(${schema.runs.runJson}, '$.planRunId')`),
      inArray(plan.type, [RUN_KIND_PLAN, "destroy_plan", "drift_check"]),
      eq(plan.capsuleId, schema.runs.capsuleId),
      eq(plan.workspaceId, schema.runs.workspaceId),
      d1AppPlanAuthorityWhere(sql`${capsule.recordJson}`, sql`${plan.runJson}`, continuation, physical),
    )));
  return sql`(${schema.runs.capsuleId} IS NULL OR ${exists(
    orm.select({ one: sql`1` }).from(capsule).where(and(
      eq(capsule.id, schema.runs.capsuleId),
      eq(capsule.workspaceId, schema.runs.workspaceId),
      or(and(d1LegacyAppWhere(sql`${capsule.recordJson}`, physical), legacyPlanWhere), planWhere),
    )),
  )})`;
}

/** Exact new-Apply fence; an occupied Run ID remains read-only adoption. */
function d1CapsuleApplyRunAdmissionFenceGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  capsuleId: string,
  runId: string,
  fence: CapsuleApplyRunAdmissionFence | undefined,
  runMatches: boolean,
) {
  const capsule = schema.capsules;
  const current = orm.select({ one: sql`1` }).from(capsule).where(
    fence !== undefined && runMatches
      ? and(
        eq(capsule.id, fence.capsuleId),
        eq(capsule.workspaceId, fence.workspaceId),
        eq(capsule.environment, fence.environment),
        eq(capsule.status, fence.status),
        eq(capsule.installConfigId, fence.installConfigId),
        eq(capsule.executionAuthorityEpoch, fence.executionAuthorityEpoch),
        eq(capsule.currentStateGeneration, fence.currentStateGeneration),
        fence.currentStateVersionId === null
          ? isNull(capsule.currentStateVersionId)
          : eq(capsule.currentStateVersionId, fence.currentStateVersionId),
        sql`json_valid(${capsule.recordJson}) = 1`,
        sql`json_extract(${capsule.recordJson}, '$.id') = ${fence.capsuleId}`,
        sql`json_extract(${capsule.recordJson}, '$.workspaceId') = ${fence.workspaceId}`,
        sql`json_extract(${capsule.recordJson}, '$.environment') = ${fence.environment}`,
        sql`json_extract(${capsule.recordJson}, '$.status') = ${fence.status}`,
        sql`json_extract(${capsule.recordJson}, '$.installConfigId') = ${fence.installConfigId}`,
        sql`json_type(${capsule.recordJson}, '$.currentStateGeneration') = 'integer'`,
        sql`json_extract(${capsule.recordJson}, '$.currentStateGeneration') = ${fence.currentStateGeneration}`,
        fence.currentStateVersionId === null
          ? sql`json_extract(${capsule.recordJson}, '$.currentStateVersionId') IS NULL`
          : sql`json_extract(${capsule.recordJson}, '$.currentStateVersionId') = ${fence.currentStateVersionId}`,
        fence.requireAutoUpdate
          ? sql`json_type(${capsule.recordJson}, '$.autoUpdate') = 'true'`
          : undefined,
        fence.uninstall === undefined ? undefined : and(
          sql`json_extract(${capsule.recordJson}, '$.uninstall.phase') <> 'cancelled'`,
          sql`json_extract(${capsule.recordJson}, '$.uninstall.blockedReason') IS NULL`,
          sql`json_extract(${capsule.recordJson}, '$.uninstall.id') = ${fence.uninstall.id}`,
          sql`json_extract(${capsule.recordJson}, '$.uninstall.destroyPlanRunId') = ${fence.uninstall.destroyPlanRunId}`,
        ),
      )
      : sql`0`,
  );
  const existing = orm.select({ one: sql`1` }).from(schema.runs)
    .where(eq(schema.runs.id, runId));
  return orm.insert(legacyCapsuleGuardTable).select(
    orm.select(d1InvalidCapsuleGuardRow(capsuleId))
      .from(sql`(select 1) as capsule_apply_admission_guard_source`)
      .where(and(notExists(current), notExists(existing))),
  );
}

function d1CapsuleStateGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  capsuleId: string,
  currentStateGeneration: number,
  status: Capsule["status"] | undefined,
) {
  const expected = orm
    .select({ one: sql`1` })
    .from(schema.capsules)
    .where(
      and(
        eq(schema.capsules.id, capsuleId),
        eq(schema.capsules.currentStateGeneration, currentStateGeneration),
        status === undefined ? undefined : eq(schema.capsules.status, status),
      ),
    );
  return orm.insert(legacyCapsuleGuardTable).select(
    orm
      .select(d1InvalidCapsuleGuardRow(capsuleId))
      .from(sql`(select 1) as guard_source`)
      .where(notExists(expected)),
  );
}

/**
 * Atomic Restore commit guard. Restore carries both the generation cursor and
 * the exact current StateVersion pointer selected before runner dispatch;
 * checking only generation would allow a same-generation pointer replacement
 * to be overwritten by a stale restore worker.
 */
function d1CapsuleRestoredStateGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  capsuleId: string,
  currentStateVersionId: string | undefined,
  currentStateGeneration: number,
  status: Capsule["status"] | undefined,
) {
  const expected = orm
    .select({ one: sql`1` })
    .from(schema.capsules)
    .where(
      and(
        eq(schema.capsules.id, capsuleId),
        currentStateVersionId === undefined
          ? isNull(schema.capsules.currentStateVersionId)
          : eq(schema.capsules.currentStateVersionId, currentStateVersionId),
        eq(schema.capsules.currentStateGeneration, currentStateGeneration),
        status === undefined ? undefined : eq(schema.capsules.status, status),
      ),
    );
  return orm.insert(legacyCapsuleGuardTable).select(
    orm
      .select(d1InvalidCapsuleGuardRow(capsuleId))
      .from(sql`(select 1) as guard_source`)
      .where(notExists(expected)),
  );
}

function d1CapsuleStateVersionGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  capsuleId: string,
  currentStateVersionId: string | undefined,
  status: Capsule["status"] | undefined,
) {
  const expected = orm
    .select({ one: sql`1` })
    .from(schema.capsules)
    .where(
      and(
        eq(schema.capsules.id, capsuleId),
        currentStateVersionId === undefined
          ? isNull(schema.capsules.currentStateVersionId)
          : eq(schema.capsules.currentStateVersionId, currentStateVersionId),
        status === undefined ? undefined : eq(schema.capsules.status, status),
      ),
    );
  return orm.insert(legacyCapsuleGuardTable).select(
    orm
      .select(d1InvalidCapsuleGuardRow(capsuleId))
      .from(sql`(select 1) as guard_source`)
      .where(notExists(expected)),
  );
}

/**
 * Batch guard for configuration-plan creation.  The invalid insert is
 * selected only when both the exact Capsule fence is absent and no Plan row
 * with this deterministic id already exists.  The latter keeps an exact
 * replay valid after the Capsule has subsequently advanced; the former aborts
 * the whole D1 batch before Run/sidecar rows can be published.
 */
function d1CapsulePlanCreationFenceGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  capsuleId: string,
  planRunId: string,
  expected: CapsulePlanCreationFence,
  sourceSyncPlan?: SourceSyncPlanAdmission,
  physicalAppOwnership = false,
) {
  const expectedCapsule = orm
    .select({ one: sql`1` })
    .from(schema.capsules)
    .where(
      and(
        eq(schema.capsules.id, capsuleId),
        sourceSyncPlan
          ? d1SourceSyncCandidateWhere(orm, sourceSyncPlan, physicalAppOwnership, planRunId)
          : undefined,
        eq(schema.capsules.installConfigId, expected.installConfigId),
        eq(
          schema.capsules.executionAuthorityEpoch,
          expected.executionAuthorityEpoch,
        ),
        eq(schema.capsules.currentStateGeneration, expected.currentStateGeneration),
        expected.compatibilityReportId === undefined ? undefined
          : sql`json_extract(${schema.capsules.recordJson}, '$.compatibilityReportId') = ${expected.compatibilityReportId}`,
        expected.currentStateVersionId === undefined
          ? isNull(schema.capsules.currentStateVersionId)
          : eq(
              schema.capsules.currentStateVersionId,
              expected.currentStateVersionId,
            ),
      ),
    );
  const existingRun = orm
    .select({ one: sql`1` })
    .from(schema.runs)
    .where(eq(schema.runs.id, planRunId));
  return orm.insert(legacyCapsuleGuardTable).select(
    orm
      .select(d1InvalidCapsuleGuardRow(capsuleId))
      .from(sql`(select 1) as configuration_plan_guard_source`)
      .where(and(notExists(expectedCapsule), notExists(existingRun))),
  );
}

function d1SourceSyncCandidateWhere(
  orm: DrizzleD1Database<typeof schema>,
  admission: SourceSyncPlanAdmission,
  physicalAppOwnership: boolean,
  planRunId?: string,
) {
  const { snapshot, target } = admission;
  const latest = orm.select({ id: schema.sourceSnapshots.id }).from(schema.sourceSnapshots)
    .where(and(
      eq(schema.sourceSnapshots.sourceId, snapshot.sourceId),
      sql`json_extract(${schema.sourceSnapshots.recordJson}, '$.workspaceId') = ${snapshot.workspaceId}`,
      sql`json_extract(${schema.sourceSnapshots.recordJson}, '$.url') = ${snapshot.url}`,
      sql`json_extract(${schema.sourceSnapshots.recordJson}, '$.ref') = ${snapshot.ref}`,
      sql`json_extract(${schema.sourceSnapshots.recordJson}, '$.path') = ${snapshot.path}`,
    )).orderBy(desc(schema.sourceSnapshots.fetchedAt), desc(schema.sourceSnapshots.id)).limit(1);
  const capsules = schema.capsules;
  const owner = target.appAuthority;
  return and(
    eq(capsules.id, target.capsuleId),
    eq(capsules.workspaceId, snapshot.workspaceId),
    eq(capsules.sourceId, snapshot.sourceId),
    eq(capsules.installConfigId, target.installConfigId),
    eq(capsules.executionAuthorityEpoch, target.executionAuthorityEpoch),
    eq(capsules.currentStateGeneration, target.currentStateGeneration),
    sql`${capsules.currentStateVersionId} IS ${target.currentStateVersionId}`,
    eq(capsules.status, "stale"),
    sql`json_type(${capsules.recordJson}, '$.autoUpdate') = 'true'`,
    sql`json_extract(${capsules.recordJson}, '$.autoUpdateRevision') IS ${target.autoUpdateRevision}`,
    sql`(${latest}) = ${snapshot.id}`,
    planRunId === undefined ? undefined : and(
      sql`json_extract(${capsules.recordJson}, '$.autoUpdateAttemptSourceSnapshotId') = ${snapshot.id}`,
      sql`json_extract(${capsules.recordJson}, '$.autoUpdateAttemptPlanRunId') = ${planRunId}`,
    ),
    !physicalAppOwnership ? sql`${owner.kind === "legacy" ? 1 : 0}` :
      owner.kind === "legacy" ? isNull(capsules.ownerAccountId) : and(
        eq(capsules.ownerAccountId, owner.ownerAccountId),
        eq(capsules.ownershipEpoch, owner.ownershipEpoch),
        eq(capsules.managementState, "active"),
        eq(capsules.managementEpoch, owner.managementEpoch),
      ),
  );
}

/**
 * Correlated Workspace-management predicate used by single-statement Source
 * configuration writes. The persisted Source Workspace is supplied by the
 * caller only as an expected owner; the SQL row itself remains the authority.
 */
/** One envelope parameter keeps bounded censuses below D1's variable limit. */
const D1_IDENTITY_CENSUS_CTE = `with envelope(doc) as (values (?1)),
  identity_roots(account_id) as materialized (select value from envelope, json_each(doc, '$.expectedInventory.accountIds')),
  identity_workspace_ids(id) as materialized (
    select id from workspaces where owner_user_id in (select account_id from identity_roots)
      or json_extract(record_json, '$.ownerUserId') in (select account_id from identity_roots)
    union select workspace_id from workspace_members where account_id in (select account_id from identity_roots)
      or json_extract(record_json, '$.accountId') in (select account_id from identity_roots)
    union select json_extract(record_json, '$.workspaceId') from workspace_members where account_id in (select account_id from identity_roots)
      or json_extract(record_json, '$.accountId') in (select account_id from identity_roots)
  ),
  identity_workspaces as materialized (select * from workspaces where id in (select id from identity_workspace_ids)),
  identity_members as materialized (select * from workspace_members where account_id in (select account_id from identity_roots)
    or json_extract(record_json, '$.accountId') in (select account_id from identity_roots)
    or workspace_id in (select id from identity_workspace_ids)
    or json_extract(record_json, '$.workspaceId') in (select id from identity_workspace_ids)),
  identity_bindings as materialized (select * from workspace_billing_bindings where workspace_id in (select id from identity_workspace_ids)),
  identity_references as materialized (select * from interface_bindings where (subject_kind = 'Principal' and subject_id in (select account_id from identity_roots))
    or (json_extract(record_json, '$.spec.subjectRef.kind') = 'Principal' and json_extract(record_json, '$.spec.subjectRef.id') in (select account_id from identity_roots)))`;

const D1_IDENTITY_INVENTORY_CAPTURE_SQL = `${D1_IDENTITY_CENSUS_CTE}
  select
    (select json_group_array(json_object('id', id, 'handle', handle, 'record_json', record_json, 'owner_user_id', owner_user_id, 'workspace_type', workspace_type,
      'created_at', created_at, 'updated_at', updated_at, 'management_state', management_state,
      'management_epoch', management_epoch, 'bootstrap_owner_id', personal_bootstrap_owner_id))
      from (select * from identity_workspaces order by id limit 65)) as workspaces_json,
    (select json_group_array(json_object('id', id, 'workspace_id', workspace_id, 'account_id', account_id,
      'status', status, 'record_json', record_json, 'created_at', created_at, 'updated_at', updated_at))
      from (select * from identity_members order by id limit 65)) as members_json,
    (select json_group_array(json_object('workspace_id', workspace_id, 'intent_id', intent_id,
      'billing_authority', billing_authority, 'workspace_ref', workspace_ref, 'organization_ref', organization_ref,
      'record_json', record_json, 'bound_at', bound_at))
      from (select * from identity_bindings order by workspace_id limit 65)) as bindings_json,
    (select json_group_array(json_object('id', id, 'workspace_id', workspace_id, 'interface_id', interface_id,
      'subject_kind', subject_kind, 'subject_id', subject_id, 'phase', phase, 'generation', generation,
      'record_json', record_json, 'created_at', created_at, 'updated_at', updated_at))
      from (select * from identity_references order by id limit 65)) as references_json`;

/** Compare every JSON node while ignoring object serialization key order. */
function d1IdentityJsonEqual(left: string, right: string): string {
  return `(not exists (select fullkey, type, atom from json_tree(${left}) except select fullkey, type, atom from json_tree(${right}))
    and not exists (select fullkey, type, atom from json_tree(${right}) except select fullkey, type, atom from json_tree(${left})))`;
}

function d1IdentityMemberMatches(row: string, record: string): string {
  return `${row}.id = json_extract(${record}, '$.id')
    and ${row}.workspace_id = json_extract(${record}, '$.workspaceId')
    and ${row}.account_id = json_extract(${record}, '$.accountId')
    and ${row}.status = json_extract(${record}, '$.status')
    and ${row}.created_at = json_extract(${record}, '$.createdAt')
    and ${row}.updated_at = json_extract(${record}, '$.updatedAt')
    and ${d1IdentityJsonEqual(`${row}.record_json`, record)}`;
}

const D1_IDENTITY_INVENTORY_GUARD_SQL = d1WorkspaceFreezeAll([
  `json_extract(doc, '$.expectedInventory.overflow') = 0`,
  `(select count(*) from identity_roots) = (select count(distinct account_id) from identity_roots)`,
  `(select count(*) from identity_roots) <= 64`,
  `(select count(*) from identity_workspaces) = json_array_length(doc, '$.expectedInventory.workspaces')`,
  `(select count(*) from identity_members) = json_array_length(doc, '$.expectedInventory.members')`,
  `(select count(*) from identity_bindings) = json_array_length(doc, '$.expectedInventory.bindings')`,
  `(select count(*) from identity_references) = json_array_length(doc, '$.expectedInventory.principalReferences')`,
  `(select count(distinct json_extract(value, '$.workspace.id')) from json_each(doc, '$.expectedInventory.workspaces')) = json_array_length(doc, '$.expectedInventory.workspaces')`,
  `(select count(distinct json_extract(value, '$.id')) from json_each(doc, '$.expectedInventory.members')) = json_array_length(doc, '$.expectedInventory.members')`,
  `(select count(distinct json_extract(value, '$.workspaceId')) from json_each(doc, '$.expectedInventory.bindings')) = json_array_length(doc, '$.expectedInventory.bindings')`,
  `(select count(distinct json_extract(value, '$.id')) from json_each(doc, '$.expectedInventory.principalReferences')) = json_array_length(doc, '$.expectedInventory.principalReferences')`,
  `not exists (select 1 from json_each(doc, '$.expectedInventory.workspaces') expected
    where not exists (select 1 from identity_workspaces w
      where w.id = json_extract(expected.value, '$.workspace.id')
        and w.handle = json_extract(expected.value, '$.workspace.handle')
        and w.created_at = json_extract(expected.value, '$.workspace.createdAt')
        and w.updated_at = json_extract(expected.value, '$.workspace.updatedAt')
        and w.owner_user_id is json_extract(expected.value, '$.workspace.ownerUserId')
        and w.workspace_type is json_extract(expected.value, '$.workspace.type')
        and w.id = json_extract(expected.value, '$.management.workspaceId')
        and w.management_state = json_extract(expected.value, '$.management.managementState')
        and w.management_epoch = json_extract(expected.value, '$.management.managementEpoch')
        and w.personal_bootstrap_owner_id is json_extract(expected.value, '$.bootstrapOwnerId')
        and ${d1IdentityJsonEqual("w.record_json", "json_extract(expected.value, '$.workspace')")}))`,
  `not exists (select 1 from json_each(doc, '$.expectedInventory.members') expected
    where not exists (select 1 from identity_members m where ${d1IdentityMemberMatches("m", "expected.value")}))`,
  `not exists (select 1 from json_each(doc, '$.expectedInventory.bindings') expected
    where not exists (select 1 from identity_bindings b
      where b.workspace_id = json_extract(expected.value, '$.workspaceId')
        and b.intent_id = json_extract(expected.value, '$.intentId')
        and b.billing_authority = json_extract(expected.value, '$.billingAuthority')
        and b.workspace_ref = json_extract(expected.value, '$.workspaceRef')
        and b.organization_ref = json_extract(expected.value, '$.organizationRef')
        and b.bound_at = json_extract(expected.value, '$.boundAt')
        and ${d1IdentityJsonEqual("b.record_json", "expected.value")}))`,
  `not exists (select 1 from json_each(doc, '$.expectedInventory.principalReferences') expected
    where not exists (select 1 from identity_references r
      where r.id = json_extract(expected.value, '$.id')
        and r.workspace_id = json_extract(expected.value, '$.workspaceId')
        and r.subject_id = json_extract(expected.value, '$.subjectId')
        and r.id = json_extract(expected.value, '$.record.metadata.id')
        and r.workspace_id = json_extract(expected.value, '$.record.metadata.workspaceId')
        and r.interface_id = json_extract(expected.value, '$.record.spec.interfaceId')
        and r.subject_kind = json_extract(expected.value, '$.record.spec.subjectRef.kind')
        and r.subject_id = json_extract(expected.value, '$.record.spec.subjectRef.id')
        and r.phase = json_extract(expected.value, '$.record.status.phase')
        and r.generation = json_extract(expected.value, '$.record.metadata.generation')
        and r.created_at = json_extract(expected.value, '$.record.metadata.createdAt')
        and r.updated_at = json_extract(expected.value, '$.record.metadata.updatedAt')
        and ${d1IdentityJsonEqual("r.record_json", "json_extract(expected.value, '$.record')")}))`,
  `(json_type(doc, '$.memberChange') is null or (
    (json_type(doc, '$.memberChange.before') is null
      and not exists (select 1 from workspace_members m
        where m.id = json_extract(doc, '$.memberChange.after.id')
          or (m.workspace_id = json_extract(doc, '$.memberChange.after.workspaceId') and m.account_id = json_extract(doc, '$.memberChange.after.accountId'))))
    or (json_type(doc, '$.memberChange.before') = 'object' and exists (select 1 from workspace_members m
      where ${d1IdentityMemberMatches("m", "json_extract(doc, '$.memberChange.before')")}))))`
]);

const D1_IDENTITY_NEXT_OPERATION_COLUMNS_SQL = `json_extract(doc, '$.next.operationId'), json_extract(doc, '$.next.kind'),
  json_extract(doc, '$.next.immutableKey'), json_extract(doc, '$.next.revision'), json_extract(doc, '$.next.status'),
  json_extract(doc, '$.next.mutationId'), json_extract(doc, '$.next'), json_extract(doc, '$.next.createdAt'), json_extract(doc, '$.next.updatedAt')`;

// Keep inventory admission and operation CAS in separate expression trees.
// Materialization remains within the same SQLite statement/read snapshot.
const D1_IDENTITY_ADMITTED_CTE = `${D1_IDENTITY_CENSUS_CTE},
  identity_inventory_admission as materialized (select doc from envelope where ${D1_IDENTITY_INVENTORY_GUARD_SQL})`;

const D1_IDENTITY_OPERATION_INSERT_SQL = `${D1_IDENTITY_ADMITTED_CTE}
  insert into identity_reconciliation_operations
    (operation_id, kind, immutable_key, revision, status, mutation_id, record_json, created_at, updated_at)
  select ${D1_IDENTITY_NEXT_OPERATION_COLUMNS_SQL} from identity_inventory_admission where
    not exists (select 1 from identity_reconciliation_operations where operation_id = json_extract(doc, '$.next.operationId'))`;

const D1_IDENTITY_OPERATION_UPDATE_SQL = `${D1_IDENTITY_ADMITTED_CTE}
  update identity_reconciliation_operations set
    revision = json_extract((select doc from envelope), '$.next.revision'),
    status = json_extract((select doc from envelope), '$.next.status'),
    mutation_id = json_extract((select doc from envelope), '$.next.mutationId'),
    record_json = json_extract((select doc from envelope), '$.next'),
    updated_at = json_extract((select doc from envelope), '$.next.updatedAt')
  where exists (select 1 from identity_inventory_admission where operation_id = json_extract(doc, '$.expected.operationId')
    and kind = json_extract(doc, '$.expected.kind') and immutable_key = json_extract(doc, '$.expected.immutableKey')
    and revision = json_extract(doc, '$.expected.revision') and status = json_extract(doc, '$.expected.status')
    and mutation_id = json_extract(doc, '$.expected.mutationId')
    and created_at = json_extract(doc, '$.expected.createdAt') and updated_at = json_extract(doc, '$.expected.updatedAt')
    and ${d1IdentityJsonEqual("identity_reconciliation_operations.record_json", "json_extract(doc, '$.expected')")})`;

const D1_IDENTITY_TICKET_SQL = `changes() = 1 and exists (select 1 from identity_reconciliation_operations ticket
  where ticket.operation_id = json_extract(doc, '$.next.operationId') and ticket.revision = json_extract(doc, '$.next.revision')
    and ticket.mutation_id = json_extract(doc, '$.next.mutationId')
    and ${d1IdentityJsonEqual("ticket.record_json", "json_extract(doc, '$.next')")})`;

const D1_IDENTITY_MEMBER_INSERT_SQL = `with envelope(doc) as (values (?1))
  insert into workspace_members (id, workspace_id, account_id, status, record_json, created_at, updated_at)
  select json_extract(doc, '$.memberChange.after.id'), json_extract(doc, '$.memberChange.after.workspaceId'),
    json_extract(doc, '$.memberChange.after.accountId'), json_extract(doc, '$.memberChange.after.status'),
    json_extract(doc, '$.memberChange.after'), json_extract(doc, '$.memberChange.after.createdAt'), json_extract(doc, '$.memberChange.after.updatedAt')
  from envelope where ${D1_IDENTITY_TICKET_SQL}`;

const D1_IDENTITY_MEMBER_RESTORE_SQL = `with envelope(doc) as (values (?1))
  update workspace_members set status = json_extract((select doc from envelope), '$.memberChange.after.status'),
    record_json = json_extract((select doc from envelope), '$.memberChange.after'),
    updated_at = json_extract((select doc from envelope), '$.memberChange.after.updatedAt')
  where exists (select 1 from envelope where ${D1_IDENTITY_TICKET_SQL}
    and ${d1IdentityMemberMatches("workspace_members", "json_extract(doc, '$.memberChange.before')")})`;

const D1_IDENTITY_EVENT_INSERT_SQL = `with envelope(doc) as (values (?1))
  insert into identity_reconciliation_events (operation_id, revision, mutation_id, record_json, recorded_at)
  select json_extract(doc, '$.event.operationId'), json_extract(doc, '$.event.revision'), json_extract(doc, '$.event.mutationId'),
    json_extract(doc, '$.event'), json_extract(doc, '$.event.recordedAt') from envelope where ${D1_IDENTITY_TICKET_SQL}`;

// An unexpected ignored member/event write must not leave a winning operation
// without its complete after-image. NOT NULL failure rolls this batch back.
const D1_IDENTITY_COMMIT_ASSERT_SQL = `with envelope(doc) as (values (?1))
  insert into identity_reconciliation_events (operation_id, revision, mutation_id, record_json, recorded_at)
  select null, 0, null, null, null from envelope
  where exists (select 1 from identity_reconciliation_operations ticket
    where ticket.operation_id = json_extract(doc, '$.next.operationId') and ticket.mutation_id = json_extract(doc, '$.next.mutationId')
      and ${d1IdentityJsonEqual("ticket.record_json", "json_extract(doc, '$.next')")})
    and (not exists (select 1 from identity_reconciliation_events event
      where event.operation_id = json_extract(doc, '$.event.operationId') and event.revision = json_extract(doc, '$.event.revision')
        and event.mutation_id = json_extract(doc, '$.event.mutationId') and event.recorded_at = json_extract(doc, '$.event.recordedAt')
        and ${d1IdentityJsonEqual("event.record_json", "json_extract(doc, '$.event')")})
      or (json_type(doc, '$.memberChange') = 'object' and not exists (select 1 from workspace_members member
        where ${d1IdentityMemberMatches("member", "json_extract(doc, '$.memberChange.after')")})))`;

type D1IdentityInventoryRow = { readonly workspaces_json: string; readonly members_json: string; readonly bindings_json: string; readonly references_json: string };
type D1IdentityOperationRow = { readonly operation_id: string; readonly kind: string; readonly immutable_key: string; readonly revision: number; readonly status: string; readonly mutation_id: string; readonly record_json: string; readonly created_at: string; readonly updated_at: string };
type D1IdentityEventRow = { readonly operation_id: string; readonly revision: number; readonly mutation_id: string; readonly record_json: string; readonly recorded_at: string };

function decodeD1IdentityOperation(row: D1IdentityOperationRow): StoredIdentityReconciliationOperation {
  const record = jsonRecordFromD1Value(row.record_json) as unknown as StoredIdentityReconciliationOperation;
  if (record.operationId !== row.operation_id || record.kind !== row.kind || record.immutableKey !== row.immutable_key ||
    record.revision !== row.revision || record.status !== row.status || record.mutationId !== row.mutation_id ||
    record.createdAt !== row.created_at || record.updatedAt !== row.updated_at || !Number.isSafeInteger(row.revision) || row.revision < 1) throw new TypeError("Identity reconciliation operation columns disagree");
  return structuredClone(record);
}

function decodeD1IdentityEvent(row: D1IdentityEventRow): IdentityReconciliationEvent {
  const record = jsonRecordFromD1Value(row.record_json) as unknown as IdentityReconciliationEvent;
  if (record.operationId !== row.operation_id || record.revision !== row.revision || record.mutationId !== row.mutation_id ||
    record.recordedAt !== row.recorded_at || !Number.isSafeInteger(row.revision) || row.revision < 1) throw new TypeError("Identity reconciliation event columns disagree");
  return structuredClone(record);
}

function decodeD1IdentityInventory(accountIds: readonly string[], row: D1IdentityInventoryRow): ControlIdentityInventory {
  const workspaceRows = parseD1JsonArray<Record<string, unknown>>(row.workspaces_json, "identity Workspaces");
  const memberRows = parseD1JsonArray<Record<string, unknown>>(row.members_json, "identity members");
  const bindingRows = parseD1JsonArray<Record<string, unknown>>(row.bindings_json, "identity bindings");
  const referenceRows = parseD1JsonArray<Record<string, unknown>>(row.references_json, "identity Principal references");
  const workspaces = workspaceRows.map((entry) => {
    const workspace = parseD1WorkspaceRecord(entry.record_json);
    if (workspace.id !== entry.id || workspace.handle !== entry.handle || workspace.createdAt !== entry.created_at || workspace.updatedAt !== entry.updated_at ||
      (workspace.ownerUserId ?? null) !== entry.owner_user_id || (workspace.type ?? null) !== entry.workspace_type ||
      !["active", "draining", "frozen", "released"].includes(String(entry.management_state)) || !Number.isSafeInteger(entry.management_epoch) || Number(entry.management_epoch) < 1 ||
      (entry.bootstrap_owner_id !== null && typeof entry.bootstrap_owner_id !== "string")) throw new TypeError("Identity Workspace columns disagree");
    return { workspace, management: { workspaceId: workspace.id, managementState: entry.management_state as "active" | "draining" | "frozen" | "released", managementEpoch: Number(entry.management_epoch) },
      ...(entry.bootstrap_owner_id === null ? {} : { bootstrapOwnerId: entry.bootstrap_owner_id as string }) };
  });
  const members = memberRows.map((entry) => {
    const member = jsonRecordFromD1Value(entry.record_json) as unknown as WorkspaceMember;
    workspaceMemberFromRow({ id: entry.id as string, workspaceId: entry.workspace_id as string, accountId: entry.account_id as string,
      status: entry.status as string, recordJson: member, createdAt: entry.created_at as string, updatedAt: entry.updated_at as string },
      { workspaceId: entry.workspace_id as string, accountId: entry.account_id as string });
    return member;
  });
  const bindings = bindingRows.map((entry) => {
    const binding = jsonRecordFromD1Value(entry.record_json) as unknown as WorkspaceBillingBinding;
    assertWorkspaceBillingBindingRecord(binding);
    if (binding.workspaceId !== entry.workspace_id || binding.intentId !== entry.intent_id || binding.billingAuthority !== entry.billing_authority ||
      binding.workspaceRef !== entry.workspace_ref || binding.organizationRef !== entry.organization_ref || binding.boundAt !== entry.bound_at) throw new TypeError("Identity billing binding columns disagree");
    return binding;
  });
  const principalReferences = referenceRows.map((entry) => {
    const record = jsonRecordFromD1Value(entry.record_json);
    const metadata = record.metadata as Record<string, unknown> | undefined;
    const spec = record.spec as Record<string, unknown> | undefined;
    const subject = spec?.subjectRef as Record<string, unknown> | undefined;
    const status = record.status as Record<string, unknown> | undefined;
    if (!metadata || !spec || !subject || !status || metadata.id !== entry.id || metadata.workspaceId !== entry.workspace_id ||
      spec.interfaceId !== entry.interface_id || subject.kind !== entry.subject_kind || subject.id !== entry.subject_id || status.phase !== entry.phase ||
      metadata.generation !== entry.generation || metadata.createdAt !== entry.created_at || metadata.updatedAt !== entry.updated_at) throw new TypeError("Identity Principal reference columns disagree");
    return { id: entry.id as string, workspaceId: entry.workspace_id as string, subjectId: entry.subject_id as string, record };
  });
  return normalizeIdentityInventory({ accountIds, workspaces, members, bindings, principalReferences,
    overflow: [workspaceRows, memberRows, bindingRows, referenceRows].some((rows) => rows.length > IDENTITY_INVENTORY_LIMIT) });
}

function d1WorkspaceMemberSnapshotExists(
  orm: DrizzleD1Database<typeof schema>, member: WorkspaceMember,
): SQL {
  // Member decoding reconstructs key order. Match typed fields, not JSON text
  // serialization order, while also fencing every redundant physical column.
  const table = schema.workspaceMembers;
  return exists(orm.select({ one: sql`1` }).from(table).where(and(
    eq(table.id, member.id), eq(table.workspaceId, member.workspaceId),
    eq(table.accountId, member.accountId), eq(table.status, member.status),
    eq(table.createdAt, member.createdAt), eq(table.updatedAt, member.updatedAt),
    sql`json_extract(${table.recordJson}, '$.id') = ${member.id}`,
    sql`json_extract(${table.recordJson}, '$.workspaceId') = ${member.workspaceId}`,
    sql`json_extract(${table.recordJson}, '$.accountId') = ${member.accountId}`,
    sql`json_extract(${table.recordJson}, '$.status') = ${member.status}`,
    sql`json_extract(${table.recordJson}, '$.roles') = ${JSON.stringify(member.roles)}`,
    sql`json_extract(${table.recordJson}, '$.createdAt') = ${member.createdAt}`,
    sql`json_extract(${table.recordJson}, '$.updatedAt') = ${member.updatedAt}`,
  )));
}

function d1WorkspaceManagementAdmissionExists(
  orm: DrizzleD1Database<typeof schema>,
  workspaceId: string,
  expected?: WorkspaceManagementAuthority,
) {
  return exists(
    orm
      .select({ one: sql`1` })
      .from(schema.workspaces)
      .where(
        and(
          eq(schema.workspaces.id, workspaceId),
          eq(schema.workspaces.managementState, "active"),
          expected === undefined
            ? undefined
            : eq(schema.workspaces.managementEpoch, expected.managementEpoch),
        ),
      ),
  );
}

/**
 * Exact public Workspace snapshot used by account-facing Connection guards.
 * The generated owner/type columns and the redundant timestamps are fenced
 * together with the canonical JSON so a stale or repaired Workspace row cannot
 * authorize a Connection mutation under the same id.
 */
function d1ConnectionActorWorkspaceSnapshotExists(
  orm: DrizzleD1Database<typeof schema>,
  expectedWorkspace: ConnectionActorAuthority["expectedWorkspace"],
  expectedManagement?: WorkspaceManagementAuthority,
): SQL {
  const workspace = schema.workspaces;
  return exists(
    orm
      .select({ one: sql`1` })
      .from(workspace)
      .where(
        and(
          eq(workspace.id, expectedWorkspace.id),
          eq(workspace.handle, expectedWorkspace.handle),
          eq(workspace.recordJson, expectedWorkspace),
          eq(workspace.ownerUserId, expectedWorkspace.ownerUserId),
          eq(workspace.workspaceType, expectedWorkspace.type),
          eq(workspace.createdAt, expectedWorkspace.createdAt),
          eq(workspace.updatedAt, expectedWorkspace.updatedAt),
          eq(workspace.managementState, "active"),
          expectedManagement === undefined
            ? undefined
            : eq(workspace.managementEpoch, expectedManagement.managementEpoch),
        ),
      ),
  );
}

/**
 * In-batch account-authority guard for a Connection batch. Namespace
 * owners need no derived member row, but still require the exact Workspace
 * snapshot above. Other account actors require the exact active member row;
 * `workspaceAccountAuthorityAllowed` performs the closed role policy before
 * this SQL is built, while this predicate protects the final D1 state.
 */
function d1ConnectionActorAuthorityGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  authority: ConnectionActorAuthority,
  expectedManagement?: WorkspaceManagementAuthority,
) {
  const workspace = d1ConnectionActorWorkspaceSnapshotExists(
    orm,
    authority.expectedWorkspace,
    expectedManagement,
  );
  const actor = !authority.requireCurrentMembership && authority.expectedWorkspace.ownerUserId === authority.actorAccountId
    ? sql`1`
    : authority.expectedActor === undefined
      ? sql`0`
      : d1WorkspaceMemberSnapshotExists(orm, authority.expectedActor);
  return orm.insert(legacyConnectionGuardTable).select(
    orm
      .select(d1InvalidConnectionActorGuardRow())
      .from(sql`(select 1) as connection_actor_guard_source`)
      .where(not(and(workspace, actor)!)),
  );
}

/** Deliberately invalid Connection row used to abort a denied actor batch. */
function d1InvalidConnectionActorGuardRow() {
  return {
    id: sql<string>`'__takosumi_connection_actor_guard__'`.as("id"),
    workspaceId: sql<string>`null`.as("workspaceId"),
    provider: sql<string>`'guard'`.as("provider"),
    status: sql<string>`'guard'`.as("status"),
    connectionJson: sql<ProviderConnection>`'{}'`.as("connectionJson"),
    createdAt: sql<string>`null`.as("createdAt"),
    updatedAt: sql<string>`'0'`.as("updatedAt"),
  };
}

/**
 * Read-only create-only identity probe for a Connection registration. The
 * owner lookup intentionally runs even for metadata-only registrations so an
 * existing orphan secret blob cannot later be paired with a new Connection.
 */
async function d1ConnectionRegistrationHasCollision(
  orm: DrizzleD1Database<typeof schema>,
  connectionId: string,
  secretBlobId: string | undefined,
): Promise<boolean> {
  const existingConnection = await orm
    .select({ one: sql`1` })
    .from(schema.connections)
    .where(eq(schema.connections.id, connectionId))
    .get();
  if (existingConnection !== undefined) return true;

  const existingOwnerBlob = await orm
    .select({ one: sql`1` })
    .from(schema.secretBlobs)
    .where(eq(schema.secretBlobs.connectionId, connectionId))
    .get();
  if (existingOwnerBlob !== undefined) return true;

  if (secretBlobId === undefined) return false;
  const existingBlob = await orm
    .select({ one: sql`1` })
    .from(schema.secretBlobs)
    .where(eq(schema.secretBlobs.id, secretBlobId))
    .get();
  return existingBlob !== undefined;
}

/**
 * First-statement guard for Workspace-scoped Connection registration. An
 * absent/stale management tuple selects a deliberately invalid Connection
 * row; provider/status are NOT NULL so SQLite cannot silently accept an
 * id-only sentinel and let the following pair inserts commit.
 */
function d1ConnectionRegistrationWorkspaceGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  workspaceId: string,
  connectionId: string,
  expected?: WorkspaceManagementAuthority,
) {
  const workspace = d1WorkspaceManagementAdmissionExists(
    orm,
    workspaceId,
    expected,
  );
  return orm.insert(legacyConnectionGuardTable).select(
    orm
      .select(
        d1InvalidConnectionRegistrationGuardRow(
          connectionId,
          workspaceId,
          "workspace",
        ),
      )
      .from(sql`(select 1) as connection_registration_guard_source`)
      .where(not(workspace)),
  );
}

/**
 * In-batch create-only identity guard. This is required even after the
 * read-only collision probe: an orphan blob can be inserted after that probe
 * while a metadata-only registration has no blob INSERT whose unique index
 * would otherwise abort the batch. The guard covers Connection id, owner
 * reference, and incoming blob id for both Workspace and operator scopes.
 */
function d1ConnectionRegistrationIdentityGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  connectionId: string,
  secretBlobId: string | undefined,
) {
  const collisions = [
    exists(
      orm
        .select({ one: sql`1` })
        .from(schema.connections)
        .where(eq(schema.connections.id, connectionId)),
    ),
    exists(
      orm
        .select({ one: sql`1` })
        .from(schema.secretBlobs)
        .where(eq(schema.secretBlobs.connectionId, connectionId)),
    ),
    ...(secretBlobId === undefined
      ? []
      : [
          exists(
            orm
              .select({ one: sql`1` })
              .from(schema.secretBlobs)
              .where(eq(schema.secretBlobs.id, secretBlobId)),
          ),
        ]),
  ];
  return orm.insert(legacyConnectionGuardTable).select(
    orm
      .select(
        d1InvalidConnectionRegistrationGuardRow(
          connectionId,
          undefined,
          "identity",
        ),
      )
      .from(sql`(select 1) as connection_registration_identity_guard_source`)
      .where(or(...collisions)),
  );
}

/** Deliberately invalid Connection row used to abort a denied registration batch. */
function d1InvalidConnectionRegistrationGuardRow(
  connectionId: string,
  workspaceId: string | undefined,
  reason: "workspace" | "identity",
) {
  return {
    id: sql<string>`${connectionId}`.as("id"),
    workspaceId:
      workspaceId === undefined
        ? sql<string>`null`.as("workspaceId")
        : sql<string>`${workspaceId}`.as("workspaceId"),
    provider: reason === "workspace"
      ? sql<string>`null`.as("provider")
      : sql<string>`'guard'`.as("provider"),
    status: reason === "identity"
      ? sql<string>`null`.as("status")
      : sql<string>`'guard'`.as("status"),
    connectionJson: sql<ProviderConnection>`'{}'`.as("connectionJson"),
    createdAt: sql<string>`'0'`.as("createdAt"),
    updatedAt: sql<string>`'0'`.as("updatedAt"),
  };
}

/**
 * Exact durable Connection identity used by revocation CAS. The JSON payload
 * and every indexed physical field are fenced together so a repair or stale
 * read cannot delete a newer representation under the same id.
 */
function d1ConnectionRevocationSnapshotWhere(
  expectedConnection: ProviderConnection,
  ownerColumnAvailable: boolean,
): SQL {
  return and(
    eq(schema.connections.id, expectedConnection.id),
    expectedConnection.workspaceId === undefined
      ? isNull(schema.connections.workspaceId)
      : eq(schema.connections.workspaceId, expectedConnection.workspaceId),
    eq(schema.connections.provider, expectedConnection.provider),
    eq(schema.connections.status, expectedConnection.status),
    d1ConnectionSnapshotJsonWhere(expectedConnection, ownerColumnAvailable),
    eq(schema.connections.createdAt, expectedConnection.createdAt),
    eq(schema.connections.updatedAt, expectedConnection.updatedAt),
  )!;
}

function d1ConnectionSnapshotJsonWhere(expected: ProviderConnection, ownerColumnAvailable: boolean): SQL {
  if (!ownerColumnAvailable) return eq(schema.connections.connectionJson, expected);
  if (!expected.ownerAccountId) return and(
    eq(schema.connections.connectionJson, expected),
    expected.workspaceId
      ? or(
          isNull(schema.connections.ownerAccountId),
          sql`${schema.connections.ownerAccountId} = (select owner_user_id from workspaces where id = ${expected.workspaceId})`,
        )

      : isNull(schema.connections.ownerAccountId),
  )!;
  const { ownerAccountId, ...legacy } = expected;
  return and(
    sql`coalesce(${schema.connections.ownerAccountId}, json_extract(${schema.connections.connectionJson}, '$.ownerAccountId')) = ${ownerAccountId}`,
    or(
      eq(schema.connections.connectionJson, expected),
      sql`json_remove(${schema.connections.connectionJson}, '$.ownerAccountId') = ${JSON.stringify(legacy)}`,
    ),
  )!;
}

/** First-statement Workspace authority guard for Connection revocation. */
function d1ConnectionRevocationWorkspaceGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  workspaceId: string,
  expected?: WorkspaceManagementAuthority,
) {
  const workspace = orm
    .select({ one: sql`1` })
    .from(schema.workspaces)
    .where(
      and(
        eq(schema.workspaces.id, workspaceId),
        eq(schema.workspaces.managementState, "active"),
        expected === undefined
          ? sql`0`
          : eq(schema.workspaces.managementEpoch, expected.managementEpoch),
      ),
    );
  return orm.insert(legacyConnectionGuardTable).select(
    orm
      .select(
        d1InvalidConnectionRevocationGuardRow("workspace"),
      )
      .from(sql`(select 1) as connection_revocation_workspace_guard_source`)
      .where(notExists(workspace)),
  );
}

/**
 * In-batch exact-row CAS guard. There is intentionally no existing-id bypass:
 * a missing or changed row must abort before the blob delete, preserving both
 * rows and allowing the caller to classify the result as false.
 */
function d1ConnectionRevocationSnapshotGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  expectedConnection: ProviderConnection,
  ownerColumnAvailable: boolean,
) {
  const expected = orm
    .select({ one: sql`1` })
    .from(schema.connections)
    .where(d1ConnectionRevocationSnapshotWhere(expectedConnection, ownerColumnAvailable));
  return orm.insert(legacyConnectionGuardTable).select(
    orm
      .select(d1InvalidConnectionRevocationGuardRow("snapshot"))
      .from(sql`(select 1) as connection_revocation_snapshot_guard_source`)
      .where(notExists(expected)),
  );
}

/** Deliberately invalid Connection row used to abort a revoke batch. */
function d1InvalidConnectionRevocationGuardRow(
  reason: "workspace" | "snapshot",
) {
  return {
    id: sql<string>`'__takosumi_connection_revocation_guard__'`.as("id"),
    workspaceId: sql<string>`null`.as("workspaceId"),
    provider: reason === "workspace"
      ? sql<string>`null`.as("provider")
      : sql<string>`'guard'`.as("provider"),
    status: reason === "snapshot"
      ? sql<string>`null`.as("status")
      : sql<string>`'guard'`.as("status"),
    connectionJson: sql<ProviderConnection>`'{}'`.as("connectionJson"),
    createdAt: sql<string>`'0'`.as("createdAt"),
    updatedAt: sql<string>`'0'`.as("updatedAt"),
  };
}

/**
 * Full physical/JSON sealed-material identity used by test-result CAS and by
 * `replaceSecretBlobIfCurrent`.
 */
function d1ConnectionTestResultSecretBlobWhere(
  expectedSecretBlob: StoredSecretBlob,
): SQL {
  return and(
    eq(schema.secretBlobs.id, expectedSecretBlob.id),
    eq(schema.secretBlobs.connectionId, expectedSecretBlob.connectionId),
    expectedSecretBlob.workspaceId === undefined
      ? isNull(schema.secretBlobs.workspaceId)
      : eq(schema.secretBlobs.workspaceId, expectedSecretBlob.workspaceId),
    eq(schema.secretBlobs.kind, expectedSecretBlob.kind),
    eq(schema.secretBlobs.ciphertext, expectedSecretBlob.ciphertext),
    eq(schema.secretBlobs.encryptedDek, expectedSecretBlob.encryptedDek),
    eq(schema.secretBlobs.nonce, expectedSecretBlob.nonce),
    eq(schema.secretBlobs.aad, expectedSecretBlob.aad),
    eq(schema.secretBlobs.keyVersion, expectedSecretBlob.keyVersion),
    eq(schema.secretBlobs.createdAt, expectedSecretBlob.createdAt),
    expectedSecretBlob.rotatedAt === undefined
      ? isNull(schema.secretBlobs.rotatedAt)
      : eq(schema.secretBlobs.rotatedAt, expectedSecretBlob.rotatedAt),
    eq(schema.secretBlobs.blobJson, expectedSecretBlob),
  )!;
}

/**
 * In-batch Connection + blob snapshot guard for test-result publication.
 * `expectedSecretBlob === null` is an explicit owner absence predicate, not an
 * omitted condition; a newly attached blob therefore aborts the batch.
 */
function d1ConnectionTestResultSnapshotGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  expectedConnection: ProviderConnection,
  expectedSecretBlob: StoredSecretBlob | null,
  ownerColumnAvailable: boolean,
) {
  const connection = orm
    .select({ one: sql`1` })
    .from(schema.connections)
    .where(d1ConnectionRevocationSnapshotWhere(expectedConnection, ownerColumnAvailable));
  const blob = orm
    .select({ one: sql`1` })
    .from(schema.secretBlobs)
    .where(
      expectedSecretBlob === null
        ? eq(schema.secretBlobs.connectionId, expectedConnection.id)
        : d1ConnectionTestResultSecretBlobWhere(expectedSecretBlob),
    );
  const snapshot = orm
    .select({ one: sql`1` })
    .from(sql`(select 1) as connection_test_result_snapshot_source`)
    .where(
      and(
        exists(connection),
        expectedSecretBlob === null ? notExists(blob) : exists(blob),
      ),
    );
  return orm.insert(legacyConnectionGuardTable).select(
    orm
      .select(d1InvalidConnectionTestResultGuardRow())
      .from(sql`(select 1) as connection_test_result_guard_source`)
      .where(notExists(snapshot)),
  );
}

/** Deliberately invalid Connection row used to abort a stale-result batch. */
function d1InvalidConnectionTestResultGuardRow() {
  return {
    id: sql<string>`'__takosumi_connection_test_result_guard__'`.as("id"),
    workspaceId: sql<string>`null`.as("workspaceId"),
    provider: sql<string>`'guard'`.as("provider"),
    status: sql<string>`null`.as("status"),
    connectionJson: sql<ProviderConnection>`'{}'`.as("connectionJson"),
    createdAt: sql<string>`'0'`.as("createdAt"),
    updatedAt: sql<string>`'0'`.as("updatedAt"),
  };
}

/**
 * Build a Run JSON write that cannot replace its durable admission tuple. The
 * caller payload is projected first; an existing JSON key (even a malformed
 * private value) is then copied from the row being updated. This is
 * intentionally a SQL expression so a concurrent writer cannot be undone by
 * a JavaScript read/merge/write race.
 */
function d1RunJsonPreservingAuthority(
  run: PlanRun | ApplyRun | SourceSyncRun | Run,
): SQL {
  if (isSourceSyncRunRecord(run as StoredRunRecord)) {
    return d1SourceSyncRunJsonPreservingAuthority(run as SourceSyncRun);
  }
  const publicRun = publicStoredRun(run);
  const serialized = JSON.stringify(publicRun);
  const withAuthority = sql`CASE
    WHEN json_valid(${schema.runs.runJson}) = 1 THEN CASE
      WHEN json_type(${schema.runs.runJson}, '$.workspaceManagementAuthority') IS NULL
        THEN json(${serialized})
      ELSE json_set(
        json(${serialized}),
        '$.workspaceManagementAuthority',
        json_extract(${schema.runs.runJson}, '$.workspaceManagementAuthority')
      )
    END
    ELSE json(${serialized})
  END`;
  // Keep the exact witness object, including intentional nulls inside it.
  return sql`CASE
    WHEN json_valid(${schema.runs.runJson}) = 1 AND
      json_type(${schema.runs.runJson}, '$.sourceSyncPlanPreparation') = 'object'
    THEN json_set(${withAuthority}, '$.sourceSyncPlanPreparation',
      json_extract(${schema.runs.runJson}, '$.sourceSyncPlanPreparation'))
    ELSE ${withAuthority}
  END`;
}

/** Preserve a concurrent refresh acknowledgement through heartbeat/terminal writes. */
function d1RunJsonPreservingAuditEvents(run: PlanRun | ApplyRun): SQL {
  const current = schema.runs.runJson;
  const candidateEvents = JSON.stringify(run.auditEvents);
  return sql`json_set(
    ${d1RunJsonPreservingAuthority(run)}, '$.auditEvents',
    json((
      SELECT json_group_array(json(events.value)) FROM (
        SELECT existing.value AS value, 0 AS source, CAST(existing.key AS integer) AS position
        FROM json_each(${current}, '$.auditEvents') AS existing
        UNION ALL
        SELECT candidate.value AS value, 1 AS source, CAST(candidate.key AS integer) AS position
        FROM json_each(${candidateEvents}, '$') AS candidate
        WHERE NOT EXISTS (
          SELECT 1 FROM json_each(${current}, '$.auditEvents') AS existing
          WHERE json_extract(existing.value, '$.id') =
            json_extract(candidate.value, '$.id')
        )
        ORDER BY source, position
      ) AS events
    ))
  )`;
}

/** SourceSync keeps the historical helper name for its existing callers. */
function d1SourceSyncRunJsonPreservingAuthority(run: SourceSyncRun): SQL {
  const publicRun = publicStoredRun(run);
  const serialized = JSON.stringify(publicRun);
  const runJson = schema.runs.runJson;
  const withAuthority = sql`CASE
    WHEN json_valid(${runJson}) = 1 THEN CASE
      WHEN json_type(${runJson}, '$.workspaceManagementAuthority') IS NOT NULL
        THEN json_set(
          json(${serialized}),
          '$.workspaceManagementAuthority',
          json_extract(${runJson}, '$.workspaceManagementAuthority')
        )
      WHEN json_type(${runJson}, '$') = 'text' THEN CASE
        WHEN json_valid(json_extract(${runJson}, '$')) = 1 THEN CASE
          WHEN json_type(
            json_extract(${runJson}, '$'),
            '$.workspaceManagementAuthority'
          ) IS NOT NULL
            THEN json_set(
              json(${serialized}),
              '$.workspaceManagementAuthority',
              json_extract(
                json_extract(${runJson}, '$'),
                '$.workspaceManagementAuthority'
              )
            )
          ELSE json(${serialized})
        END
        ELSE json(${serialized})
      END
      ELSE json(${serialized})
    END
    ELSE json(${serialized})
  END`;
  return sql`json_patch(${withAuthority}, CASE
    WHEN json_type(${runJson}, '$.sourceSyncAutoUpdateTargets') = 'array'
    THEN json_object('sourceSyncAutoUpdateTargets', json_extract(${runJson}, '$.sourceSyncAutoUpdateTargets'))
    ELSE '{}'
  END)`;
}

/**
 * Persist a public InstallConfig while retaining the row's private original
 * Workspace-management authority. The existing JSON key is copied inside the
 * same upsert, so a full-record caller cannot erase, replace, or mint it via a
 * read/merge/write race.
 */
function d1InstallConfigJsonPreservingAuthority(config: InstallConfig): SQL {
  const publicConfig = publicStoredInstallConfig(config);
  const serialized = JSON.stringify(publicConfig);
  return sql`CASE
    WHEN json_valid(${schema.installConfigs.recordJson}) = 1 THEN CASE
      WHEN json_type(${schema.installConfigs.recordJson}, '$.workspaceManagementAuthority') IS NULL
        THEN json(${serialized})
      ELSE json_set(
        json(${serialized}),
        '$.workspaceManagementAuthority',
        json_extract(${schema.installConfigs.recordJson}, '$.workspaceManagementAuthority')
      )
    END
    ELSE json(${serialized})
  END`;
}

/**
 * Keep every SourceSync writer bound to the physical row's immutable owner
 * identity. Snapshot/result fields may be completed by a legacy finalizer, but
 * the durable JSON must still describe this exact SourceSync id and Workspace.
 */
function d1SourceSyncRunStoredIdentityMatches(run: SourceSyncRun): SQL {
  const runJson = schema.runs.runJson;
  return sql`CASE
    WHEN json_valid(${runJson}) = 1 THEN CASE
      WHEN json_type(${runJson}, '$') = 'object' THEN CASE
        WHEN json_extract(${runJson}, '$.kind') = 'source_sync' THEN CASE
          WHEN json_extract(${runJson}, '$.id') = ${run.id} THEN CASE
            WHEN json_extract(${runJson}, '$.workspaceId') = ${run.workspaceId}
              THEN 1
              ELSE 0
          END
          ELSE 0
        END
        ELSE 0
      END
      WHEN json_type(${runJson}, '$') = 'text' THEN CASE
        WHEN json_valid(json_extract(${runJson}, '$')) = 1 THEN CASE
          WHEN json_extract(json_extract(${runJson}, '$'), '$.kind') = 'source_sync' THEN CASE
            WHEN json_extract(json_extract(${runJson}, '$'), '$.id') = ${run.id} THEN CASE
              WHEN json_extract(json_extract(${runJson}, '$'), '$.workspaceId') = ${run.workspaceId}
                THEN 1
                ELSE 0
            END
            ELSE 0
          END
          ELSE 0
        END
        ELSE 0
      END
      ELSE 0
    END
    ELSE 0
  END`;
}

function d1SourceSyncRunStoredIdentityWhere(run: SourceSyncRun): SQL {
  return and(
    eq(schema.runs.id, run.id),
    eq(schema.runs.type, RUN_KIND_SOURCE_SYNC),
    eq(schema.runs.workspaceId, run.workspaceId),
    d1SourceSyncRunStoredIdentityMatches(run),
  )!;
}

/**
 * SourceSync queue claims must be fenced by the authority captured when the
 * row was admitted. This predicate deliberately lives in the conditional
 * UPDATE rather than in a read-then-update check: a delayed queue consumer
 * must lose after a drain/resume epoch advance even if the Workspace is active
 * again. Invalid or legacy authority metadata is a CAS miss, not an error.
 */
function d1SourceSyncRunManagementAuthorityMatchesCurrentWorkspace(): SQL {
  const runJson = schema.runs.runJson;
  const authorityPath = "$.workspaceManagementAuthority";
  const authorityWorkspacePath =
    "$.workspaceManagementAuthority.workspaceId";
  const authorityStatePath =
    "$.workspaceManagementAuthority.managementState";
  const authorityEpochPath =
    "$.workspaceManagementAuthority.managementEpoch";
  const safeEpoch = 9_007_199_254_740_991;
  return sql`CASE
    WHEN json_valid(${runJson}) = 1 THEN CASE
      WHEN json_type(${runJson}, ${authorityPath}) = 'object'
        AND json_type(${runJson}, ${authorityWorkspacePath}) = 'text'
        AND json_type(${runJson}, ${authorityStatePath}) = 'text'
        AND json_extract(${runJson}, ${authorityWorkspacePath}) = ${schema.runs.workspaceId}
        AND json_extract(${runJson}, ${authorityStatePath}) = 'active'
        AND json_type(${runJson}, ${authorityEpochPath}) = 'integer'
        AND CAST(json_extract(${runJson}, ${authorityEpochPath}) AS INTEGER) > 0
        AND CAST(json_extract(${runJson}, ${authorityEpochPath}) AS INTEGER) <= ${safeEpoch}
        AND EXISTS (
          SELECT 1
          FROM ${schema.workspaces}
          WHERE ${schema.workspaces.id} = ${schema.runs.workspaceId}
            AND ${schema.workspaces.managementState} = 'active'
            AND ${schema.workspaces.managementEpoch} = CAST(json_extract(${runJson}, ${authorityEpochPath}) AS INTEGER)
        )
      THEN 1
      ELSE 0
    END
    ELSE 0
  END`;
}

/**
 * Batch guard for new Workspace-scoped Run admissions. The invalid row is
 * selected only when the exact Workspace management authority is absent and
 * no Run with this id already exists; an exact replay therefore remains
 * idempotent without rechecking mutable management state. Because the guard is
 * the first statement in the D1 batch, a denied admission aborts every
 * dependent Run/sidecar write atomically.
 */
function d1WorkspaceManagementAdmissionGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  workspaceId: string,
  runId: string,
  expected?: WorkspaceManagementAuthority,
  requireExpectedAuthority = false,
) {
  const workspace = orm
    .select({ one: sql`1` })
    .from(schema.workspaces)
    .where(
      and(
          eq(schema.workspaces.id, workspaceId),
          eq(schema.workspaces.managementState, "active"),
        expected === undefined
          ? requireExpectedAuthority
            ? sql`0`
            : undefined
          : eq(schema.workspaces.managementEpoch, expected.managementEpoch),
      ),
  );
  const existingRun = orm
    .select({ one: sql`1` })
    .from(schema.runs)
    .where(eq(schema.runs.id, runId));
  return orm.insert(schema.runs).select(
    orm
      .select(d1InvalidWorkspaceManagementGuardRow(runId))
      .from(sql`(select 1) as workspace_management_guard_source`)
      .where(and(notExists(workspace), notExists(existingRun))),
  );
}

/**
 * First-statement guard for manual Backup admission. Unlike the general Run
 * guard, an occupied id never bypasses this Workspace check: a stopped or
 * epoch-mismatched Workspace must reject before the create-only insert can
 * classify that id as a conflict.
 */
function d1ManualBackupWorkspaceManagementGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  workspaceId: string,
  runId: string,
  expected: WorkspaceManagementAuthority,
) {
  const workspace = orm
    .select({ one: sql`1` })
    .from(schema.workspaces)
    .where(
      and(
        eq(schema.workspaces.id, workspaceId),
        eq(schema.workspaces.managementState, "active"),
        eq(schema.workspaces.managementEpoch, expected.managementEpoch),
      ),
    );
  return orm.insert(schema.runs).select(
    orm
      .select(d1InvalidWorkspaceManagementGuardRow(runId))
      .from(sql`(select 1) as manual_backup_workspace_management_guard_source`)
      .where(notExists(workspace)),
  );
}

/**
 * First-statement guard for a new Capsule initial-authority unit. Unlike the
 * Run admission guard this deliberately has no existing-id bypass: the
 * complete config/Capsule/binding unit is classified by the caller's
 * read-only replay/conflict probe before this batch, and a raced batch failure
 * is classified again only after the whole transaction has rolled back.
 */
function d1CapsuleInitialAuthorityWorkspaceGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  workspaceId: string,
  capsuleId: string,
  expected?: WorkspaceManagementAuthority,
) {
  const workspace = orm
    .select({ one: sql`1` })
    .from(schema.workspaces)
    .where(
      and(
        eq(schema.workspaces.id, workspaceId),
        eq(schema.workspaces.managementState, "active"),
        expected === undefined
          ? undefined
          : eq(schema.workspaces.managementEpoch, expected.managementEpoch),
      ),
    );
  return orm.insert(legacyCapsuleGuardTable).select(
    orm
      .select(d1InvalidCapsuleGuardRow(capsuleId))
      .from(sql`(select 1) as capsule_initial_authority_guard_source`)
      .where(notExists(workspace)),
  );
}

/** Within one Workspace, physical and valid JSON references both fence a Source. */
function d1CapsuleReferencesSourceWhere(workspaceId: string, sourceId: string) {
  return and(
    eq(schema.capsules.workspaceId, workspaceId),
    or(
      eq(schema.capsules.sourceId, sourceId),
      sql`CASE WHEN json_valid(${schema.capsules.recordJson}) = 1
        THEN json_extract(${schema.capsules.recordJson}, '$.sourceId') = ${sourceId}
        ELSE 0 END`,
    ),
  );
}

/** Claim a previously unowned Source in the same D1 batch as initial authority. */
function d1CapsuleInitialAuthoritySourceClaimStmt(
  orm: DrizzleD1Database<typeof schema>,
  capsule: Capsule,
) {
  const other = orm.select({ one: sql`1` }).from(schema.capsules)
    .where(and(
      ne(schema.capsules.id, capsule.id),
      d1CapsuleReferencesSourceWhere(capsule.workspaceId, capsule.sourceId),
    ));
  return orm.update(schema.sources)
    .set({
      recordJson: sql<StoredSource>`json_set(${schema.sources.recordJson}, '$.ownerCapsuleId', ${capsule.id})`,
    })
    .where(and(
      eq(schema.sources.id, capsule.sourceId),
      eq(schema.sources.workspaceId, capsule.workspaceId),
      eq(schema.sources.status, "active"),
      sql`json_extract(${schema.sources.recordJson}, '$.retiringAt') IS NULL`,
      sql`json_valid(${schema.sources.recordJson}) = 1`,
      sql`json_extract(${schema.sources.recordJson}, '$.id') = ${schema.sources.id}`,
      sql`json_extract(${schema.sources.recordJson}, '$.workspaceId') = ${schema.sources.workspaceId}`,
      sql`json_extract(${schema.sources.recordJson}, '$.status') = ${schema.sources.status}`,
      sql`json_extract(${schema.sources.recordJson}, '$.createdAt') = ${schema.sources.createdAt}`,
      sql`json_extract(${schema.sources.recordJson}, '$.updatedAt') = ${schema.sources.updatedAt}`,
      sql`(json_extract(${schema.sources.recordJson}, '$.ownerCapsuleId') IS NULL
        OR json_extract(${schema.sources.recordJson}, '$.ownerCapsuleId') = ${capsule.id})`,
      notExists(other),
    ));
}

/** Abort the whole batch with a Source-specific sentinel if the claim was lost. */
function d1CapsuleInitialAuthoritySourceGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  capsule: Capsule,
) {
  const eligible = orm.select({ one: sql`1` }).from(schema.sources)
    .where(and(
      eq(schema.sources.id, capsule.sourceId),
      eq(schema.sources.workspaceId, capsule.workspaceId),
      eq(schema.sources.status, "active"),
      sql`json_extract(${schema.sources.recordJson}, '$.retiringAt') IS NULL`,
      sql`json_valid(${schema.sources.recordJson}) = 1`,
      sql`json_extract(${schema.sources.recordJson}, '$.id') = ${schema.sources.id}`,
      sql`json_extract(${schema.sources.recordJson}, '$.workspaceId') = ${schema.sources.workspaceId}`,
      sql`json_extract(${schema.sources.recordJson}, '$.status') = ${schema.sources.status}`,
      sql`json_extract(${schema.sources.recordJson}, '$.createdAt') = ${schema.sources.createdAt}`,
      sql`json_extract(${schema.sources.recordJson}, '$.updatedAt') = ${schema.sources.updatedAt}`,
      sql`json_extract(${schema.sources.recordJson}, '$.ownerCapsuleId') = ${capsule.id}`,
    ));
  const other = orm.select({ one: sql`1` }).from(schema.capsules)
    .where(and(
      ne(schema.capsules.id, capsule.id),
      d1CapsuleReferencesSourceWhere(capsule.workspaceId, capsule.sourceId),
    ));
  return orm.insert(schema.sources).select(
    orm.select({
      id: sql<string>`${`${capsule.id}/source-claim-guard`}`.as("id"),
      workspaceId: sql<string>`${capsule.workspaceId}`.as("workspaceId"),
      status: sql<string>`null`.as("status"),
      recordJson: sql<StoredSource>`'{}'`.as("recordJson"),
      createdAt: sql<string>`''`.as("createdAt"),
      updatedAt: sql<string>`''`.as("updatedAt"),
    })
      .from(sql`(select 1) as capsule_initial_source_guard_source`)
      .where(or(notExists(eligible), exists(other))),
  );
}

/** Deliberately invalid Run row used to abort a denied D1 admission batch. */
function d1InvalidWorkspaceManagementGuardRow(runId: string) {
  return {
    id: sql<string>`${runId}`.as("id"),
    runGroupId: sql<string | null>`null`.as("runGroupId"),
    workspaceId: sql<string>`null`.as("workspaceId"),
    sourceId: sql<string | null>`null`.as("sourceId"),
    capsuleId: sql<string | null>`null`.as("capsuleId"),
    environment: sql<string | null>`null`.as("environment"),
    type: sql<string>`'plan'`.as("type"),
    status: sql<string>`'queued'`.as("status"),
    leaseToken: sql<string | null>`null`.as("leaseToken"),
    heartbeatAt: sql<number | null>`null`.as("heartbeatAt"),
    runJson: sql<unknown>`null`.as("runJson"),
    createdAt: sql<string>`'0'`.as("createdAt"),
  };
}

/** First statement of the recovery batch: exact authority and no newer work. */
function d1RecoveredStateCandidateGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  input: CommitRecoveredStateInput,
  observedRaw: {
    readonly installConfig?: InstallConfig;
    readonly planRun?: StoredRunRecord;
    readonly failedApplyRun?: StoredRunRecord;
  },
) {
  const capsule = input.expectedCapsule;
  const failed = input.expectedFailedApplyRun;
  const exact = sql`EXISTS (SELECT 1 FROM ${schema.workspaces}
      WHERE ${schema.workspaces.id} = ${capsule.workspaceId}
        AND ${schema.workspaces.managementState} = 'active'
        AND ${schema.workspaces.managementEpoch} = ${input.expectedWorkspaceManagement.managementEpoch})
    AND EXISTS (SELECT 1 FROM ${schema.capsules}
      WHERE ${schema.capsules.id} = ${capsule.id}
        AND ${schema.capsules.executionAuthorityEpoch} = ${input.expectedExecutionAuthorityEpoch}
        AND ${schema.capsules.currentStateVersionId} IS NULL
        AND ${schema.capsules.currentStateGeneration} = 0
        AND ${schema.capsules.currentOutputId} IS NULL
        AND ${schema.capsules.status} = 'error'
        AND ${schema.capsules.recordJson} = ${JSON.stringify(capsule)})
    AND EXISTS (SELECT 1 FROM ${schema.installConfigs}
      WHERE ${schema.installConfigs.id} = ${input.expectedInstallConfig.id}
        AND ${schema.installConfigs.recordJson} = ${JSON.stringify(observedRaw.installConfig)})
    AND EXISTS (SELECT 1 FROM ${schema.sources}
      WHERE ${schema.sources.id} = ${input.expectedSource.id}
        AND ${schema.sources.recordJson} = ${JSON.stringify(input.expectedSource)})
    AND EXISTS (SELECT 1 FROM ${schema.sourceSnapshots}
      WHERE ${schema.sourceSnapshots.id} = ${input.expectedSourceSnapshot.id}
        AND ${schema.sourceSnapshots.recordJson} = ${JSON.stringify(input.expectedSourceSnapshot)})
    AND EXISTS (SELECT 1 FROM ${schema.runs}
      WHERE ${schema.runs.id} = ${input.expectedPlanRun.id}
        AND ${schema.runs.workspaceId} = ${input.expectedCapsule.workspaceId}
        AND ${schema.runs.capsuleId} = ${input.expectedCapsule.id}
        AND ${schema.runs.type} = 'plan'
        AND ${schema.runs.status} = 'succeeded'
        AND ${schema.runs.leaseToken} IS NULL
        AND ${schema.runs.runJson} = ${JSON.stringify(observedRaw.planRun)})
    AND EXISTS (SELECT 1 FROM ${schema.runs}
      WHERE ${schema.runs.id} = ${failed.id}
        AND ${schema.runs.workspaceId} = ${input.expectedCapsule.workspaceId}
        AND ${schema.runs.capsuleId} = ${input.expectedCapsule.id}
        AND ${schema.runs.type} = 'apply'
        AND ${schema.runs.status} = 'failed'
        AND ${schema.runs.leaseToken} IS NULL
        AND ${schema.runs.runJson} = ${JSON.stringify(observedRaw.failedApplyRun)})
    AND NOT EXISTS (SELECT 1 FROM ${schema.runs}
      WHERE ${schema.runs.id} = ${input.recoveryRun.id})
    AND NOT EXISTS (SELECT 1 FROM ${schema.auditEvents}
      WHERE ${schema.auditEvents.id} = ${input.activity.id})
    AND NOT EXISTS (SELECT 1 FROM ${schema.stateVersions}
      WHERE ${schema.stateVersions.id} = ${input.stateVersion.id}
         OR (${schema.stateVersions.capsuleId} = ${capsule.id}
             AND ${schema.stateVersions.environment} = ${capsule.environment}
             AND ${schema.stateVersions.generation} = 1))
    AND NOT EXISTS (SELECT 1 FROM ${schema.runs}
      WHERE ${schema.runs.capsuleId} = ${capsule.id}
        AND ${schema.runs.id} NOT IN (${input.expectedPlanRun.id}, ${failed.id})
        AND (CASE WHEN typeof(json_extract(${schema.runs.runJson}, '$.createdAt')) = 'integer'
              THEN CAST(json_extract(${schema.runs.runJson}, '$.createdAt') AS INTEGER)
              ELSE COALESCE(unixepoch(json_extract(${schema.runs.runJson}, '$.createdAt')) * 1000, 9223372036854775807)
             END >= ${failed.createdAt}
             OR ${schema.runs.status} IN ('queued','running','waiting_approval')))`;
  return orm.insert(schema.runs).select(
    orm.select(d1InvalidWorkspaceManagementGuardRow(input.recoveryRun.id))
      .from(sql`(select 1) as recovery_guard_source`)
      .where(sql`NOT (${exact})`),
  );
}

function isD1RecoveryCandidateGuardError(error: unknown): boolean {
  return error instanceof Error && (
    error.message.includes("runs.space_id") ||
    error.message.includes("runs.workspace_id")
  );
}

/**
 * Deliberately invalid Capsule row selected only when a batch guard loses.
 * Using a constant one-row source makes concurrent deletion fail closed too:
 * the NOT NULL violation aborts the batch instead of silently selecting zero
 * rows and allowing StateVersion / Output writes to commit without a Capsule.
 */
function d1InvalidCapsuleGuardRow(capsuleId: string) {
  return {
    id: sql<string>`${capsuleId}`.as("id"),
    workspaceId: sql<string>`null`.as("workspaceId"),
    projectId: sql<string>`null`.as("projectId"),
    name: sql<string>`null`.as("name"),
    slug: sql<string>`null`.as("slug"),
    sourceId: sql<string | null>`null`.as("sourceId"),
    installConfigId: sql<string>`null`.as("installConfigId"),
    environment: sql<string>`null`.as("environment"),
    currentStateVersionId: sql<string | null>`null`.as("currentStateVersionId"),
    currentStateGeneration: sql<number>`0`.as("currentStateGeneration"),
    currentOutputId: sql<string | null>`null`.as("currentOutputId"),
    status: sql<string>`null`.as("status"),
    recordJson: sql<Capsule>`null`.as("recordJson"),
    createdAt: sql<string>`null`.as("createdAt"),
    updatedAt: sql<string>`null`.as("updatedAt"),
    executionAuthorityEpoch: sql<number>`1`.as("executionAuthorityEpoch"),
  };
}

function assertD1AtomicCommitBatch(
  db: D1Database,
  operation:
    | "preparePlanRun"
    | "beginApplyRun"
    | "beginBackupRun"
    | "beginCompatibilityCheckRun"
    | "commitBackupRun"
    | "commitCompatibilityCheckRun"
    | "beginRestoreRun"
    | "beginSourceSyncRun"
    | "createConnectionRegistration"
    | "revokeConnectionIfUnchanged"
    | "commitConnectionTestResult"
    | "commitRunState"
    | "commitRecoveredState"
    | "commitRestoredState"
    | "commitSourceSyncSuccess"
    | "commitCapsuleAbandonment"
    | "rebindCapsuleInstallConfig"
    | "createCapsuleInitialAuthority",
): void {
  if (typeof db.batch !== "function") {
    throw new Error(`D1 ${operation} requires atomic batch support`);
  }
}

function isD1RunLeaseLostError(error: unknown): boolean {
  return error instanceof Error
    ? error.message.includes("UNIQUE constraint failed: runs.id") ||
        error.message.includes("constraint failed: runs.id") ||
        error.message.includes("NOT NULL constraint failed: runs.space_id") ||
        error.message.includes("constraint failed: runs.space_id")
    : false;
}

function isD1SourceSyncSettlementGuardError(error: unknown): boolean {
  return error instanceof Error
    ? error.message.includes("UNIQUE constraint failed: runs.id") ||
        error.message.includes("constraint failed: runs.id") ||
        error.message.includes("NOT NULL constraint failed: runs.space_id") ||
        error.message.includes("constraint failed: runs.space_id")
    : false;
}

function isD1SourceSnapshotConflictError(error: unknown): boolean {
  return error instanceof Error
    ? error.message.includes(
        "UNIQUE constraint failed: source_snapshots.id",
      ) || error.message.includes("constraint failed: source_snapshots.id")
    : false;
}

function isD1CapsuleStateGuardError(error: unknown): boolean {
  // The deliberately invalid insert guard trips either the canonical primary /
  // active-name uniqueness constraint (row still exists) or a NOT NULL
  // constraint (row was concurrently deleted). Schema migrations run before
  // this path, so an unrenamed pre-v1 table is never runtime authority.
  return error instanceof Error
    ? error.message.includes("UNIQUE constraint failed: capsules.id") ||
        error.message.includes("constraint failed: capsules.id") ||
        error.message.includes(
          "UNIQUE constraint failed: capsules.project_id, capsules.name, capsules.environment",
        ) ||
        error.message.includes(
          "NOT NULL constraint failed: capsules.space_id",
        ) ||
        error.message.includes("constraint failed: capsules.space_id")
    : false;
}

function isD1CapsuleInitialAuthoritySourceGuardError(error: unknown): boolean {
  return error instanceof Error &&
    (error.message.includes("NOT NULL constraint failed: sources.status") ||
      error.message.includes("constraint failed: sources.status"));
}

function isD1WorkspaceManagementGuardError(error: unknown): boolean {
  return error instanceof Error
    ? error.message.includes("NOT NULL constraint failed: runs.space_id") ||
        error.message.includes("constraint failed: runs.space_id")
    : false;
}

function isD1ManualBackupWorkspaceManagementGuardError(
  error: unknown,
): boolean {
  if (isD1WorkspaceManagementGuardError(error)) return true;
  // The invalid guard row uses the candidate id. When that id is already
  // occupied, SQLite reports the guard's failed insert as a primary-key
  // collision; the create-only Run insert itself uses ON CONFLICT DO NOTHING.
  return error instanceof Error &&
    (error.message.includes("UNIQUE constraint failed: runs.id") ||
      error.message.includes("constraint failed: runs.id"));
}

function isD1CompatibilityCheckAdmissionGuardError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.includes("UNIQUE constraint failed: runs.id") ||
    error.message.includes("constraint failed: runs.id") ||
    error.message.includes("NOT NULL constraint failed: runs.space_id") ||
    error.message.includes("constraint failed: runs.space_id");
}

function isD1BackupCommitGuardError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  // Settlement guards reuse the candidate Run id. A failed predicate either
  // collides with that existing id or selects the deliberate NULL Workspace
  // row when the Run vanished; both are ordinary CAS conflicts.
  return error.message.includes("UNIQUE constraint failed: runs.id") ||
    error.message.includes("constraint failed: runs.id") ||
    error.message.includes("NOT NULL constraint failed: runs.space_id") ||
    error.message.includes("constraint failed: runs.space_id");
}

function isD1CompatibilityCheckCommitGuardError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.message.includes("UNIQUE constraint failed: runs.id") ||
    error.message.includes("constraint failed: runs.id") ||
    error.message.includes("NOT NULL constraint failed: runs.space_id") ||
    error.message.includes("constraint failed: runs.space_id");
}

function isD1ConnectionRegistrationCollisionError(error: unknown): boolean {
  // The registration batch contains only plain Connection/secret-blob
  // inserts, so any SQLite UNIQUE failure is an occupied create-only identity
  // (Connection id, secret-blob owner, or incoming secret-blob id). Do not
  // classify NOT NULL guard failures as collisions.
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return message.includes("UNIQUE constraint failed") ||
    message.includes("constraint failed: connections.id") ||
    message.includes("constraint failed: secret_blobs.connection_id") ||
    message.includes("constraint failed: secret_blobs.id");
}

function isD1ConnectionActorGuardError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return message.includes("NOT NULL constraint failed: connections.created_at") ||
    message.includes("constraint failed: connections.created_at");
}

function isD1ConnectionRegistrationWorkspaceGuardError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return message.includes("NOT NULL constraint failed: connections.provider") ||
    message.includes("constraint failed: connections.provider");
}

function isD1ConnectionRegistrationIdentityGuardError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return message.includes("NOT NULL constraint failed: connections.status") ||
    message.includes("constraint failed: connections.status");
}

function isD1ConnectionRevocationWorkspaceGuardError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return message.includes("NOT NULL constraint failed: connections.provider") ||
    message.includes("constraint failed: connections.provider");
}

function isD1ConnectionRevocationSnapshotGuardError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return message.includes("NOT NULL constraint failed: connections.status") ||
    message.includes("constraint failed: connections.status") ||
    message.includes("UNIQUE constraint failed: connections.id") ||
    message.includes("constraint failed: connections.id");
}

function isD1ConnectionTestResultWorkspaceGuardError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return message.includes("NOT NULL constraint failed: connections.provider") ||
    message.includes("constraint failed: connections.provider");
}

function isD1ConnectionTestResultSnapshotGuardError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message;
  return message.includes("NOT NULL constraint failed: connections.status") ||
    message.includes("constraint failed: connections.status") ||
    message.includes("UNIQUE constraint failed: connections.id") ||
    message.includes("constraint failed: connections.id");
}

function isD1UsageEventIdempotencyError(error: unknown): boolean {
  return error instanceof Error
    ? error.message.includes(
        "UNIQUE constraint failed: usage_events.idempotency_key",
      ) ||
        error.message.includes(
          "constraint failed: usage_events.idempotency_key",
        )
    : false;
}

function d1UpsertStateVersionStmt(
  orm: DrizzleD1Database<typeof schema>,
  snapshot: StateVersion,
) {
  return orm
    .insert(schema.stateVersions)
    .values({
      id: snapshot.id,
      workspaceId: snapshot.workspaceId,
      capsuleId: snapshot.capsuleId,
      environment: snapshot.environment,
      generation: snapshot.generation,
      stateRef: snapshot.stateRef,
      digest: snapshot.digest,
      createdByRunId: snapshot.createdByRunId,
      createdAt: snapshot.createdAt,
    })
    .onConflictDoUpdate({
      target: [
        schema.stateVersions.capsuleId,
        schema.stateVersions.environment,
        schema.stateVersions.generation,
      ],
      set: {
        id: snapshot.id,
        workspaceId: snapshot.workspaceId,
        stateRef: snapshot.stateRef,
        digest: snapshot.digest,
        createdByRunId: snapshot.createdByRunId,
        createdAt: snapshot.createdAt,
      },
    });
}

function d1UpsertOutputStmt(
  orm: DrizzleD1Database<typeof schema>,
  snapshot: Output,
) {
  const values = {
    id: snapshot.id,
    workspaceId: snapshot.workspaceId,
    capsuleId: snapshot.capsuleId,
    stateGeneration: snapshot.stateGeneration,
    recordJson: snapshot,
    createdAt: snapshot.createdAt,
  };
  return orm
    .insert(schema.outputs)
    .values(values)
    .onConflictDoUpdate({ target: schema.outputs.id, set: values });
}

/** Inserts the target binding set only after the same batch won the rebind CAS. */
function d1InsertReboundProviderBindingSetStmt(
  orm: DrizzleD1Database<typeof schema>,
  target: ProviderBindingSet,
  input: {
    readonly capsuleId: string;
    readonly targetInstallConfigId: string;
    readonly rebindClaim: unknown;
    readonly executionAuthorityEpoch: number;
  },
) {
  const reboundCapsule = orm
    .select({ id: schema.capsules.id })
    .from(schema.capsules)
    .where(
      and(
        eq(schema.capsules.id, input.capsuleId),
        eq(
          schema.capsules.installConfigId,
          input.targetInstallConfigId,
        ),
        eq(schema.capsules.recordJson, input.rebindClaim),
        eq(
          schema.capsules.executionAuthorityEpoch,
          input.executionAuthorityEpoch,
        ),
      ),
    );
  const candidate = orm
    .select({
      id: sql<string>`${target.id}`.as("id"),
      workspaceId: sql<string>`${target.workspaceId}`.as("workspaceId"),
      capsuleId: sql<string>`${target.capsuleId}`.as("capsuleId"),
      environment: sql<string>`${target.environment}`.as("environment"),
      recordJson: sql<ProviderBindingSet>`${JSON.stringify(target)}`.as(
        "recordJson",
      ),
      createdAt: sql<string>`${target.createdAt}`.as("createdAt"),
      updatedAt: sql<string>`${target.updatedAt}`.as("updatedAt"),
    })
    .from(sql`(select 1) as rebound_provider_binding_set`)
    .where(exists(reboundCapsule));
  return orm.insert(schema.providerBindingSets).select(candidate);
}

/**
 * One fixed D1 batch statement for any blueprint count. A matching immutable
 * row selects zero candidate rows (replay adoption); any colliding mismatch
 * selects NULL for a NOT NULL column so the whole batch rolls back.
 */
function d1InsertOrAdoptCapsuleInterfaceMaterializationIntentStmt(
  orm: DrizzleD1Database<typeof schema>,
  intent: CapsuleInterfaceMaterializationIntent,
  restoredFromStateVersionId?: string,
) {
  const blueprintsJson = capsuleInterfaceBlueprintsJson(intent.blueprints);
  const candidate = sql`
    with candidate (
      id, apply_run_id, restore_run_id, source_intent_id,
      workspace_id, capsule_id, install_config_id,
      state_version_id, output_id, state_generation, blueprints_digest,
      blueprints_json, total_items, next_item_index,
      status, attempts, next_retry_at, lease_token,
      lease_expires_at, error_json, receipt_json, created_at, updated_at,
      completed_at, dead_lettered_at
    ) as (values (
      ${intent.id}, ${intent.applyRunId ?? null},
      ${intent.restoreRunId ?? null}, ${intent.sourceIntentId ?? null},
      ${intent.workspaceId},
      ${intent.capsuleId}, ${intent.installConfigId}, ${intent.stateVersionId},
      ${intent.outputId}, ${intent.stateGeneration}, ${intent.blueprintsDigest},
      ${blueprintsJson}, ${intent.totalItems}, ${intent.nextItemIndex},
      ${intent.status}, ${intent.attempts},
      ${intent.nextRetryAt}, ${intent.leaseToken ?? null},
      ${intent.leaseExpiresAt ?? null},
      ${intent.error ? JSON.stringify(intent.error) : null},
      ${intent.receipt ? JSON.stringify(intent.receipt) : null},
      ${intent.createdAt}, ${intent.updatedAt}, ${intent.completedAt ?? null},
      ${intent.deadLetteredAt ?? null}
    ))
    select
      candidate.id,
      candidate.apply_run_id,
      candidate.restore_run_id,
      candidate.source_intent_id,
      case when exists (
        select 1 from capsule_interface_materialization_intents collision
        where collision.id = candidate.id
           or collision.apply_run_id = candidate.apply_run_id
           or collision.restore_run_id = candidate.restore_run_id
           or (
             collision.capsule_id = candidate.capsule_id
             and collision.state_generation = candidate.state_generation
           )
      ) or (
        candidate.source_intent_id is not null
        and not exists (
          select 1 from capsule_interface_materialization_intents source
          where source.id = candidate.source_intent_id
            and source.workspace_id = candidate.workspace_id
            and source.capsule_id = candidate.capsule_id
            and source.install_config_id = candidate.install_config_id
            and source.state_version_id = ${restoredFromStateVersionId ?? null}
            and exists (
              select 1 from state_versions source_state
              where source_state.id = source.state_version_id
                and source_state.space_id = source.workspace_id
                and source_state.installation_id = source.capsule_id
                and source_state.generation = source.state_generation
            )
            and exists (
              select 1 from outputs source_output
              where source_output.id = source.output_id
                and source_output.space_id = source.workspace_id
                and source_output.installation_id = source.capsule_id
                and source_output.state_generation = source.state_generation
            )
            and source.blueprints_digest = candidate.blueprints_digest
            and source.blueprints_json = candidate.blueprints_json
        )
      ) then null else candidate.workspace_id end,
      candidate.capsule_id,
      candidate.install_config_id,
      candidate.state_version_id,
      candidate.output_id,
      candidate.state_generation,
      candidate.blueprints_digest,
      candidate.blueprints_json,
      candidate.total_items,
      candidate.next_item_index,
      candidate.status,
      candidate.attempts,
      candidate.next_retry_at,
      candidate.lease_token,
      candidate.lease_expires_at,
      candidate.error_json,
      candidate.receipt_json,
      candidate.created_at,
      candidate.updated_at,
      candidate.completed_at,
      candidate.dead_lettered_at
    from candidate
    where not exists (
      select 1 from capsule_interface_materialization_intents exact
      where exact.id = candidate.id
        and exact.apply_run_id is candidate.apply_run_id
        and exact.restore_run_id is candidate.restore_run_id
        and exact.source_intent_id is candidate.source_intent_id
        and exact.workspace_id = candidate.workspace_id
        and exact.capsule_id = candidate.capsule_id
        and exact.install_config_id = candidate.install_config_id
        and exact.state_version_id = candidate.state_version_id
        and exact.output_id = candidate.output_id
        and exact.state_generation = candidate.state_generation
        and exact.blueprints_digest = candidate.blueprints_digest
        and exact.blueprints_json = candidate.blueprints_json
        and exact.total_items = candidate.total_items
    )
  `;
  return orm
    .insert(schema.capsuleInterfaceMaterializationIntents)
    .select(candidate)
    .onConflictDoNothing();
}

function capsuleInterfaceMaterializationIntentFromD1Row(
  row: typeof schema.capsuleInterfaceMaterializationIntents.$inferSelect,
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
    blueprints: JSON.parse(
      row.blueprintsJson,
    ) as CapsuleInterfaceMaterializationIntent["blueprints"],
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

function stripRunHeartbeat<R extends PlanRun | ApplyRun | SourceSyncRun | Run>(
  run: R,
): R {
  const { heartbeatAt, ...withoutHeartbeat } = run;
  void heartbeatAt;
  return withoutHeartbeat as R;
}

// -- run-kind discriminators ---------------------------------------------------

function planRunType(run: PlanRun): string {
  if (run.driftCheck === true) return "drift_check";
  return run.operation === "destroy" ? "destroy_plan" : RUN_KIND_PLAN;
}

function applyRunType(run: ApplyRun): string {
  return run.operation === "destroy" ? "destroy_apply" : RUN_KIND_APPLY;
}

/** Decode a D1 JSON column into one durable Run object. */
function d1StoredRunFromD1Value(
  value: unknown,
  allowHistoricalSourceSyncEncoding = false,
): StoredRunRecord | undefined {
  let parsed = value;
  // `jsonText(..., { mode: "json" })` normally returns an object. SourceSync
  // rows written by the old JSON.stringify-to-json-column path have one extra
  // string layer; retain that read-only compatibility without broadening it to
  // unrelated Run families or rewriting private metadata.
  const maxDepth = allowHistoricalSourceSyncEncoding ? 2 : 1;
  for (let depth = 0; depth < maxDepth && typeof parsed === "string"; depth += 1) {
    if (parsed.trim() === "") return undefined;
    parsed = parseD1JsonColumn(parsed);
  }
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as StoredRunRecord)
    : undefined;
}

interface D1CompatibilityAdmissionRow {
  readonly id: string;
  readonly type: string;
  readonly workspaceId: string;
  readonly sourceId: string | null;
  readonly capsuleId: string | null;
  readonly environment: string | null;
  readonly status: string;
  readonly leaseToken: string | null;
  readonly heartbeatAt?: number | null;
  readonly createdAt: string;
  readonly runJson: unknown;
}

interface D1CompatibilitySettlementReportRow {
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

/** Parse one compatibility Run while rejecting physical/JSON identity drift. */
function d1CompatibilityRunFromAdmissionRow(
  row: D1CompatibilityAdmissionRow,
): StoredRunRecord | undefined {
  const run = d1StoredRunFromD1Value(row.runJson);
  const generic = run as unknown as Partial<Run> | undefined;
  if (
    row.type !== RUN_KIND_COMPATIBILITY_CHECK ||
    run === undefined ||
    run.id !== row.id ||
    run.workspaceId !== row.workspaceId ||
    generic?.type !== RUN_KIND_COMPATIBILITY_CHECK ||
    run.status !== row.status ||
    row.leaseToken !== null ||
    !(row.heartbeatAt === undefined ||
      (row.heartbeatAt === null
        ? run.heartbeatAt === undefined || run.heartbeatAt === null
        : run.heartbeatAt === row.heartbeatAt)) ||
    run.createdAt !== row.createdAt ||
    !d1BackupNullablePhysicalMatches(generic?.sourceId, row.sourceId) ||
    !d1BackupNullablePhysicalMatches(generic?.capsuleId, row.capsuleId) ||
    !d1BackupNullablePhysicalMatches(generic?.environment, row.environment)
  ) {
    return undefined;
  }
  return run;
}

/** Parse one compatibility report while rejecting malformed persisted JSON. */
function d1CompatibilityReportFromSettlementRow(
  row: D1CompatibilitySettlementReportRow,
): CapsuleCompatibilityReport | undefined {
  try {
    // jsonText columns are usually decoded by Drizzle, but an older driver
    // may return text. Decode arrays explicitly and fail closed on malformed
    // or partial rows.
    const decodeArray = (value: unknown): unknown => {
      if (typeof value === "string") {
        if (value.trim() === "") return undefined;
        return parseD1JsonColumn(value);
      }
      return value;
    };
    const findingValues = decodeArray(row.findingsJson);
    const resourceValues = decodeArray(row.resourcesJson);
    const dataSourceValues = decodeArray(row.dataSourcesJson);
    const provisionerValues = decodeArray(row.provisionersJson);
    const rootVariableValues = decodeArray(row.rootModuleVariablesJson);
    const rootOutputValues = decodeArray(row.rootModuleOutputsJson);
    if (
      !Array.isArray(findingValues) || !Array.isArray(resourceValues) ||
      !Array.isArray(dataSourceValues) || !Array.isArray(provisionerValues) ||
      !Array.isArray(rootVariableValues) || !Array.isArray(rootOutputValues) ||
      typeof row.id !== "string" || typeof row.sourceSnapshotId !== "string" ||
      typeof row.createdAt !== "string"
    ) {
      return undefined;
    }
    const providerGraph = parseStoredCapsuleCompatibilityProviderGraph(
      typeof row.providersJson === "string"
        ? parseD1JsonColumn(row.providersJson)
        : row.providersJson,
    );
    const report = {
      id: row.id,
      sourceId: compatibilityReportSourceId(row.sourceId),
      ...(row.capsuleId ? { capsuleId: row.capsuleId } : {}),
      sourceSnapshotId: row.sourceSnapshotId,
      ...(row.modulePath ? { modulePath: row.modulePath } : {}),
      level: normalizeStoredCapsuleCompatibilityLevel(row.level),
      findings: findingValues as CapsuleCompatibilityReport["findings"],
      ...providerGraph,
      resources: resourceValues as CapsuleCompatibilityReport["resources"],
      dataSources:
        dataSourceValues as CapsuleCompatibilityReport["dataSources"],
      provisioners:
        provisionerValues as CapsuleCompatibilityReport["provisioners"],
      rootModuleVariables:
        rootVariableValues as CapsuleCompatibilityReport["rootModuleVariables"],
      ...(row.rootModuleVariableDeclarationsJson === null
        ? {}
        : {
            rootModuleVariableDeclarations:
              parseStoredCapsuleRootModuleVariableDeclarations(
                typeof row.rootModuleVariableDeclarationsJson === "string"
                  ? parseD1JsonColumn(row.rootModuleVariableDeclarationsJson)
                  : row.rootModuleVariableDeclarationsJson,
              ),
          }),
      rootModuleOutputs:
        rootOutputValues as CapsuleCompatibilityReport["rootModuleOutputs"],
      createdAt: row.createdAt,
    } satisfies CapsuleCompatibilityReport;
    return compatibilityCheckReportForStorage(report);
  } catch {
    return undefined;
  }
}

interface D1BackupSettlementRunRow {
  readonly id: string;
  readonly type: string;
  readonly workspaceId: string;
  readonly sourceId: string | null;
  readonly capsuleId: string | null;
  readonly environment: string | null;
  readonly status: string;
  readonly leaseToken: string | null;
  readonly createdAt: string;
  readonly runJson: unknown;
}

interface D1BackupSettlementRecordRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly capsuleId: string | null;
  readonly environment: string | null;
  readonly createdByRunId: string | null;
  readonly recordJson: unknown;
  readonly createdAt: string;
}

function d1BackupRunFromSettlementRow(
  row: D1BackupSettlementRunRow,
): StoredRunRecord | undefined {
  const run = d1StoredRunFromD1Value(row.runJson);
  const generic = run as unknown as Partial<Run> | undefined;
  if (
    row.type !== RUN_KIND_BACKUP ||
    run === undefined ||
    run.id !== row.id ||
    run.workspaceId !== row.workspaceId ||
    generic?.type !== RUN_KIND_BACKUP ||
    run.status !== row.status ||
    row.leaseToken !== null ||
    run.createdAt !== row.createdAt ||
    !d1BackupNullablePhysicalMatches(generic?.sourceId, row.sourceId) ||
    !d1BackupNullablePhysicalMatches(generic?.capsuleId, row.capsuleId) ||
    !d1BackupNullablePhysicalMatches(generic?.environment, row.environment)
  ) {
    return undefined;
  }
  return run;
}

function d1BackupRecordFromSettlementRow(
  row: D1BackupSettlementRecordRow,
): BackupRecord | undefined {
  let value: unknown = row.recordJson;
  if (typeof value === "string") {
    if (value.trim() === "") return undefined;
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Partial<BackupRecord>;
  if (
    row.id !== record.id ||
    row.workspaceId !== record.workspaceId ||
    row.createdAt !== record.createdAt ||
    !d1BackupNullablePhysicalMatches(record.capsuleId, row.capsuleId) ||
    !d1BackupNullablePhysicalMatches(record.environment, row.environment) ||
    !d1BackupNullablePhysicalMatches(record.createdByRunId, row.createdByRunId)
  ) {
    return undefined;
  }
  return value as BackupRecord;
}

function d1BackupNullablePhysicalMatches(
  logical: unknown,
  physical: string | null,
): boolean {
  return physical === null
    ? logical === undefined || logical === null
    : logical === physical;
}

function d1BackupNullableWhere(
  column: SQLiteColumn,
  value: string | undefined,
): SQL {
  return value === undefined ? isNull(column) : eq(column, value);
}

/** Match the original active Workspace-management tuple sealed in a Run. */
function d1CompatibilityRunAuthorityWhere(
  authority: WorkspaceManagementAuthority,
): SQL {
  const runJson = schema.runs.runJson;
  const authorityPath = "$.workspaceManagementAuthority";
  const workspacePath = "$.workspaceManagementAuthority.workspaceId";
  const statePath = "$.workspaceManagementAuthority.managementState";
  const epochPath = "$.workspaceManagementAuthority.managementEpoch";
  const safeEpoch = 9_007_199_254_740_991;
  return sql`json_valid(${runJson}) = 1
    AND json_type(${runJson}, ${authorityPath}) = 'object'
    AND json_type(${runJson}, ${workspacePath}) = 'text'
    AND json_type(${runJson}, ${statePath}) = 'text'
    AND json_extract(${runJson}, ${workspacePath}) = ${authority.workspaceId}
    AND json_extract(${runJson}, ${workspacePath}) = ${schema.runs.workspaceId}
    AND json_extract(${runJson}, ${statePath}) = 'active'
    AND json_type(${runJson}, ${epochPath}) = 'integer'
    AND CAST(json_extract(${runJson}, ${epochPath}) AS INTEGER) > 0
    AND CAST(json_extract(${runJson}, ${epochPath}) AS INTEGER) <= ${safeEpoch}
    AND CAST(json_extract(${runJson}, ${epochPath}) AS INTEGER) = ${authority.managementEpoch}`;
}

/** Exact physical/JSON predicate used by compatibility replay sentinels. */
function d1CompatibilityRunAdmissionWhere(
  run: Run,
  rawRunJson: unknown,
  authority: WorkspaceManagementAuthority,
): SQL {
  const runJson = schema.runs.runJson;
  const nullableJson = (path: string, value: string | undefined): SQL =>
    value === undefined || value === null
      ? sql`json_extract(${runJson}, ${path}) IS NULL`
      : sql`json_extract(${runJson}, ${path}) = ${value}`;
  return and(
    eq(schema.runs.id, run.id),
    eq(schema.runs.workspaceId, run.workspaceId),
    eq(schema.runs.type, RUN_KIND_COMPATIBILITY_CHECK),
    eq(schema.runs.status, run.status),
    d1BackupNullableWhere(schema.runs.sourceId, run.sourceId),
    d1BackupNullableWhere(schema.runs.capsuleId, run.capsuleId),
    d1BackupNullableWhere(schema.runs.environment, run.environment),
    isNull(schema.runs.leaseToken),
    eq(schema.runs.createdAt, String(run.createdAt)),
    rawRunJson === undefined
      ? undefined
      : eq(schema.runs.runJson, rawRunJson as unknown),
    sql`json_valid(${runJson}) = 1`,
    sql`json_extract(${runJson}, '$.id') = ${run.id}`,
    sql`json_extract(${runJson}, '$.workspaceId') = ${run.workspaceId}`,
    sql`json_extract(${runJson}, '$.type') = 'compatibility_check'`,
    sql`json_extract(${runJson}, '$.status') = ${run.status}`,
    sql`json_extract(${runJson}, '$.sourceId') = ${run.sourceId}`,
    nullableJson("$.capsuleId", run.capsuleId),
    nullableJson("$.environment", run.environment),
    sql`json_extract(${runJson}, '$.sourceSnapshotId') = ${run.sourceSnapshotId}`,
    sql`json_extract(${runJson}, '$.createdBy') = ${run.createdBy}`,
    sql`json_extract(${runJson}, '$.createdAt') = ${run.createdAt}`,
    d1CompatibilityRunAuthorityWhere(authority),
  )!;
}

/** Guard-only batch statement for an occupied compatibility Run id. */
function d1CompatibilityExistingGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  run: Run,
  rawRunJson: unknown,
  authority: WorkspaceManagementAuthority,
) {
  const exact = orm
    .select({ one: sql`1` })
    .from(schema.runs)
    .where(d1CompatibilityRunAdmissionWhere(run, rawRunJson, authority));
  return orm.insert(schema.runs).select(
    orm
      .select(d1InvalidWorkspaceManagementGuardRow(run.id))
      .from(sql`(select 1) as compatibility_admission_guard_source`)
      .where(notExists(exact)),
  );
}

/** Exact persisted report columns used by compatibility settlement guards. */
function d1CompatibilityReportSettlementWhere(
  report: CapsuleCompatibilityReport,
  rawReport?: D1CompatibilitySettlementReportRow,
): SQL {
  const normalized = compatibilityCheckReportForStorage(report);
  const providerGraph = storedCapsuleCompatibilityProviderGraph(normalized);
  const values = rawReport ?? {
    id: normalized.id,
    sourceId: normalized.sourceId,
    capsuleId: normalized.capsuleId ?? null,
    sourceSnapshotId: normalized.sourceSnapshotId,
    modulePath: normalized.modulePath ?? null,
    level: normalized.level,
    findingsJson: normalized.findings,
    providersJson: providerGraph,
    resourcesJson: normalized.resources,
    dataSourcesJson: normalized.dataSources,
    provisionersJson: normalized.provisioners,
    rootModuleVariablesJson: normalized.rootModuleVariables ?? [],
    rootModuleVariableDeclarationsJson:
      normalized.rootModuleVariableDeclarations ?? null,
    rootModuleOutputsJson: normalized.rootModuleOutputs ?? [],
    createdAt: normalized.createdAt,
  } satisfies D1CompatibilitySettlementReportRow;
  const nullable = (column: SQLiteColumn, value: unknown): SQL =>
    value === null || value === undefined ? isNull(column) : eq(column, value);
  return and(
    eq(schema.capsuleCompatibilityReports.id, values.id),
    nullable(schema.capsuleCompatibilityReports.sourceId, values.sourceId),
    nullable(schema.capsuleCompatibilityReports.capsuleId, values.capsuleId),
    eq(
      schema.capsuleCompatibilityReports.sourceSnapshotId,
      values.sourceSnapshotId,
    ),
    nullable(schema.capsuleCompatibilityReports.modulePath, values.modulePath),
    eq(schema.capsuleCompatibilityReports.level, values.level),
    eq(schema.capsuleCompatibilityReports.findingsJson, values.findingsJson),
    eq(schema.capsuleCompatibilityReports.providersJson, values.providersJson),
    eq(schema.capsuleCompatibilityReports.resourcesJson, values.resourcesJson),
    eq(
      schema.capsuleCompatibilityReports.dataSourcesJson,
      values.dataSourcesJson,
    ),
    eq(
      schema.capsuleCompatibilityReports.provisionersJson,
      values.provisionersJson,
    ),
    eq(
      schema.capsuleCompatibilityReports.rootModuleVariablesJson,
      values.rootModuleVariablesJson,
    ),
    nullable(
      schema.capsuleCompatibilityReports.rootModuleVariableDeclarationsJson,
      values.rootModuleVariableDeclarationsJson,
    ),
    eq(
      schema.capsuleCompatibilityReports.rootModuleOutputsJson,
      values.rootModuleOutputsJson,
    ),
    eq(schema.capsuleCompatibilityReports.createdAt, values.createdAt),
  )!;
}

/** Original Run authority plus physical identity; current Workspace is unused. */
function d1CompatibilityRunSettlementWhere(
  run: Run,
  rawRunJson: unknown,
  authority: WorkspaceManagementAuthority,
): SQL {
  return and(
    d1CompatibilityRunAdmissionWhere(run, rawRunJson, authority),
    run.heartbeatAt === undefined
      ? isNull(schema.runs.heartbeatAt)
      : eq(schema.runs.heartbeatAt, run.heartbeatAt),
  )!;
}

/** First/replay compatibility guard for one atomic D1 settlement batch. */
function d1CompatibilitySettlementGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  input: CommitCompatibilityCheckRunInput,
  runRow: D1CompatibilityAdmissionRow,
  reportRow: D1CompatibilitySettlementReportRow | undefined,
  authority: WorkspaceManagementAuthority,
  mode: "commit" | "replay",
) {
  const run = mode === "replay"
    ? input.terminalRun
    : input.expectedRunningRun;
  const runMatch = orm
    .select({ one: sql`1` })
    .from(schema.runs)
    .where(
      d1CompatibilityRunSettlementWhere(run, runRow.runJson, authority),
    );
  const reportMatch = mode === "commit"
    ? orm
        .select({ one: sql`1` })
        .from(schema.capsuleCompatibilityReports)
        .where(eq(schema.capsuleCompatibilityReports.id, input.report.id))
    : reportRow === undefined
      ? orm
          .select({ one: sql`1` })
          .from(schema.capsuleCompatibilityReports)
          .where(sql`false`)
      : orm
          .select({ one: sql`1` })
          .from(schema.capsuleCompatibilityReports)
          .where(
            d1CompatibilityReportSettlementWhere(input.report, reportRow),
          );
  const reportSatisfied: SQL = mode === "commit"
    ? notExists(reportMatch)
    : exists(reportMatch);
  const satisfied = and(exists(runMatch), reportSatisfied)!;
  return orm.insert(schema.runs).select(
    orm
      .select(d1InvalidWorkspaceManagementGuardRow(input.expectedRunningRun.id))
      .from(sql`(select 1) as compatibility_settlement_guard_source`)
      .where(not(satisfied)),
  );
}

/** Final guard proves the terminal Run and exact report survived the batch. */
function d1CompatibilityTerminalGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  input: CommitCompatibilityCheckRunInput,
  storedTerminal: StoredRunRecord,
  report: CapsuleCompatibilityReport,
  authority: WorkspaceManagementAuthority,
) {
  const terminal = publicStoredRun(storedTerminal) as Run;
  const runMatch = orm
    .select({ one: sql`1` })
    .from(schema.runs)
    .where(
      d1CompatibilityRunSettlementWhere(
        terminal,
        storedTerminal,
        authority,
      ),
    );
  const reportMatch = orm
    .select({ one: sql`1` })
    .from(schema.capsuleCompatibilityReports)
    .where(d1CompatibilityReportSettlementWhere(report));
  const satisfied = and(exists(runMatch), exists(reportMatch))!;
  return orm.insert(schema.runs).select(
    orm
      .select(d1InvalidWorkspaceManagementGuardRow(input.expectedRunningRun.id))
      .from(sql`(select 1) as compatibility_settlement_terminal_guard_source`)
      .where(not(satisfied)),
  );
}

/** Original admission authority only; current Workspace state is irrelevant at settlement. */
function d1BackupRunAuthorityWhere(): SQL {
  const runJson = schema.runs.runJson;
  const authorityPath = "$.workspaceManagementAuthority";
  const workspacePath = "$.workspaceManagementAuthority.workspaceId";
  const statePath = "$.workspaceManagementAuthority.managementState";
  const epochPath = "$.workspaceManagementAuthority.managementEpoch";
  const safeEpoch = 9_007_199_254_740_991;
  return sql`json_valid(${runJson}) = 1
    AND json_type(${runJson}, ${authorityPath}) = 'object'
    AND json_type(${runJson}, ${workspacePath}) = 'text'
    AND json_type(${runJson}, ${statePath}) = 'text'
    AND json_extract(${runJson}, ${workspacePath}) = ${schema.runs.workspaceId}
    AND json_extract(${runJson}, ${statePath}) = 'active'
    AND json_type(${runJson}, ${epochPath}) = 'integer'
    AND CAST(json_extract(${runJson}, ${epochPath}) AS INTEGER) > 0
    AND CAST(json_extract(${runJson}, ${epochPath}) AS INTEGER) <= ${safeEpoch}`;
}

function d1BackupRunSettlementWhere(
  run: Run,
  rawRunJson: unknown,
  status: Run["status"],
): SQL {
  return and(
    eq(schema.runs.id, run.id),
    eq(schema.runs.workspaceId, run.workspaceId),
    eq(schema.runs.type, RUN_KIND_BACKUP),
    eq(schema.runs.status, status),
    d1BackupNullableWhere(schema.runs.sourceId, run.sourceId),
    d1BackupNullableWhere(schema.runs.capsuleId, run.capsuleId),
    d1BackupNullableWhere(schema.runs.environment, run.environment),
    isNull(schema.runs.leaseToken),
    eq(schema.runs.createdAt, String(run.createdAt)),
    rawRunJson === undefined
      ? undefined
      : eq(schema.runs.runJson, rawRunJson as unknown),
    sql`json_valid(${schema.runs.runJson}) = 1`,
    sql`json_extract(${schema.runs.runJson}, '$.id') = ${run.id}`,
    sql`json_extract(${schema.runs.runJson}, '$.workspaceId') = ${run.workspaceId}`,
    sql`json_extract(${schema.runs.runJson}, '$.type') = 'backup'`,
    sql`json_extract(${schema.runs.runJson}, '$.status') = ${status}`,
    d1BackupRunAuthorityWhere(),
  )!;
}

function d1BackupRecordSettlementWhere(
  record: BackupRecord,
  rawRecordJson: unknown,
): SQL {
  return and(
    eq(schema.backups.id, record.id),
    eq(schema.backups.workspaceId, record.workspaceId),
    d1BackupNullableWhere(schema.backups.capsuleId, record.capsuleId),
    d1BackupNullableWhere(schema.backups.environment, record.environment),
    d1BackupNullableWhere(schema.backups.createdByRunId, record.createdByRunId),
    eq(schema.backups.createdAt, record.createdAt),
    rawRecordJson === undefined
      ? undefined
      : eq(schema.backups.recordJson, rawRecordJson as unknown),
  )!;
}

function d1BackupRecordOwnerWhere(runId: string): SQL {
  return or(
    eq(schema.backups.createdByRunId, runId),
    sql`case
      when json_valid(${schema.backups.recordJson}) = 1
        then json_extract(${schema.backups.recordJson}, '$.createdByRunId')
      else null
    end = ${runId}`,
  )!;
}

/** Build a sentinel guard for replay or the first commit statement. */
function d1BackupSettlementGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  input: CommitBackupRunInput,
  rawRunJson: unknown,
  mode: "commit" | "replay",
  rawRecordJson: unknown,
) {
  const run = mode === "replay"
    ? input.terminalRun
    : input.expectedRunningRun;
  const runMatch = orm
    .select({ one: sql`1` })
    .from(schema.runs)
    .where(d1BackupRunSettlementWhere(run, rawRunJson, run.status));
  const recordMatch = input.record
    ? orm
        .select({ one: sql`1` })
        .from(schema.backups)
        .where(
          mode === "replay"
            ? d1BackupRecordSettlementWhere(input.record, rawRecordJson)
            : eq(schema.backups.id, input.record.id),
        )
    : orm
        .select({ one: sql`1` })
        .from(schema.backups)
        .where(d1BackupRecordOwnerWhere(input.expectedRunningRun.id));
  const recordSatisfied: SQL = input.record && mode === "commit"
    ? notExists(recordMatch)
    : input.record
      ? exists(recordMatch)
      : notExists(recordMatch);
  const satisfied = and(exists(runMatch), recordSatisfied)!;
  return orm.insert(schema.runs).select(
    orm
      .select(d1InvalidWorkspaceManagementGuardRow(input.expectedRunningRun.id))
      .from(sql`(select 1) as backup_settlement_guard_source`)
      .where(not(satisfied)),
  );
}

/** Final D1 guard verifies the terminal row and its optional record in-batch. */
function d1BackupTerminalGuardStmt(
  orm: DrizzleD1Database<typeof schema>,
  input: CommitBackupRunInput,
) {
  const runMatch = orm
    .select({ one: sql`1` })
    .from(schema.runs)
    .where(
      d1BackupRunSettlementWhere(
        input.terminalRun,
        undefined,
        input.terminalRun.status,
      ),
    );
  const recordMatch = input.record
    ? orm
        .select({ one: sql`1` })
        .from(schema.backups)
        .where(d1BackupRecordSettlementWhere(input.record, input.record))
    : orm
        .select({ one: sql`1` })
        .from(schema.backups)
        .where(d1BackupRecordOwnerWhere(input.expectedRunningRun.id));
  const recordSatisfied: SQL = input.record
    ? exists(recordMatch)
    : notExists(recordMatch);
  const satisfied = and(exists(runMatch), recordSatisfied)!;
  return orm.insert(schema.runs).select(
    orm
      .select(d1InvalidWorkspaceManagementGuardRow(input.expectedRunningRun.id))
      .from(sql`(select 1) as backup_settlement_terminal_guard_source`)
      .where(not(satisfied)),
  );
}

function jsonRecordFromD1Value(value: unknown): Record<string, unknown> {
  const parsed =
    typeof value === "string" && value.trim().length > 0
      ? parseD1JsonColumn(value)
      : value;
  return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {};
}

function parseD1JsonColumn(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return undefined;
  }
}

function stateVersionFromDrizzleRow(row: {
  readonly id: string;
  readonly workspaceId: string;
  readonly capsuleId: string;
  readonly environment: string;
  readonly generation: number;
  readonly stateRef: string;
  readonly digest: string;
  readonly createdByRunId: string;
  readonly createdAt: string;
}): StateVersion {
  return {
    id: row.id,
    workspaceId: row.workspaceId,
    capsuleId: row.capsuleId,
    environment: row.environment,
    generation: row.generation,
    stateRef: row.stateRef,
    digest: row.digest,
    createdByRunId: row.createdByRunId,
    createdAt: row.createdAt,
  };
}

function changes(result: D1Result): number {
  return result.meta?.changes ?? 0;
}

const D1_SERVICE_FORM_REGISTRY_STATEMENTS = [
  `create table if not exists service_form_packages (
    package_digest text primary key,
    status text not null check (status in ('installed','deprecated','revoked')),
    record_json text not null,
    installed_at text not null,
    updated_at text not null
  )`,
  `create index if not exists service_form_packages_status_updated_digest_idx
    on service_form_packages (status, updated_at, package_digest)`,
  `create table if not exists service_form_definitions (
    form_ref_key text primary key,
    package_digest text not null,
    api_version text not null,
    kind text not null,
    definition_version text not null,
    schema_digest text not null,
    record_json text not null,
    installed_at text not null,
    foreign key (package_digest) references service_form_packages(package_digest)
  )`,
  `create index if not exists service_form_definitions_package_idx
    on service_form_definitions (package_digest)`,
  `create unique index if not exists service_form_definitions_ref_package_unique
    on service_form_definitions (form_ref_key, package_digest)`,
  `create index if not exists service_form_definitions_kind_installed_ref_idx
    on service_form_definitions (kind, installed_at, form_ref_key)`,
  `create table if not exists service_form_activations (
    id text primary key,
    form_ref_key text not null,
    package_digest text not null,
    scope_type text not null check (scope_type in ('operator','workspace','space')),
    scope_id text,
    status text not null check (status in ('active','inactive')),
    revision integer not null check (revision >= 1),
    record_json text not null,
    created_at text not null,
    updated_at text not null,
    foreign key (form_ref_key, package_digest)
      references service_form_definitions(form_ref_key, package_digest),
    check (
      (scope_type = 'operator' and scope_id is null)
      or (scope_type in ('workspace','space') and length(trim(scope_id)) > 0)
    )
  )`,
  `create index if not exists service_form_activations_scope_status_updated_id_idx
    on service_form_activations (scope_type, scope_id, status, updated_at, id)`,
  `create index if not exists service_form_activations_identity_idx
    on service_form_activations (form_ref_key, package_digest)`,
] as const;

const TAKOFORM_V0_IDENTITY_MIGRATION_REQUIRED =
  "TAKOFORM_V0_IDENTITY_MIGRATION_REQUIRED: legacy Service Form rows or exact identity evidence exist; export the legacy registry and Resource/Run/backup pins, reinstall verified takoform v0 packages, and run the reviewed exact-pin backfill before retrying";

const D1_TAKOFORM_V0_BLOCKING_EVIDENCE_SQL = `
  exists (select 1 from service_form_packages limit 1)
  or exists (select 1 from service_form_definitions limit 1)
  or exists (select 1 from service_form_activations limit 1)
  or exists (
    select 1 from resource_shapes
    where form_ref_json is not null or package_digest is not null
    limit 1
  )
  or exists (
    select 1 from resolution_locks
    where form_ref_json is not null
       or package_digest is not null
       or instr(coalesce(native_resources_json, ''), '"formRef"') > 0
    limit 1
  )
  or exists (
    select 1 from runs
    where instr(run_json, '"formRef"') > 0
    limit 1
  )
  or exists (
    select 1 from backups
    where instr(record_json, '"formRef"') > 0
    limit 1
  )`;

/**
 * Fail-closed takoform v0 schema cutover. Package bytes and their serialized
 * FormRefs share one digest, so legacy identities cannot be rewritten in
 * place. The migration accepts only an empty legacy registry, retains it
 * under explicit archive names, and creates the flat type/version schema.
 */
const D1_SERVICE_FORM_TAKOFORM_V0_STATEMENTS = [
  `create table __takoform_v0_identity_migration_guard (
    safe integer not null
      constraint takoform_v0_identity_migration_requires_export
      check (safe = 1)
  )`,
  `insert into __takoform_v0_identity_migration_guard (safe)
   select case when (${D1_TAKOFORM_V0_BLOCKING_EVIDENCE_SQL}) then 0 else 1 end`,
  `drop table __takoform_v0_identity_migration_guard`,
  `alter table service_form_activations
    rename to service_form_activations__takoform_v1alpha1`,
  `alter table service_form_definitions
    rename to service_form_definitions__takoform_v1alpha1`,
  `alter table service_form_packages
    rename to service_form_packages__takoform_v1alpha1`,
  `drop index if exists service_form_packages_status_updated_digest_idx`,
  `drop index if exists service_form_activations_scope_status_updated_id_idx`,
  `drop index if exists service_form_activations_identity_idx`,
  `drop index if exists service_form_definitions_package_idx`,
  `drop index if exists service_form_definitions_ref_package_unique`,
  `drop index if exists service_form_definitions_kind_installed_ref_idx`,
  `create index service_form_packages__takoform_v1alpha1_status_updated_digest_idx
    on service_form_packages__takoform_v1alpha1
      (status, updated_at, package_digest)`,
  `create index service_form_definitions__takoform_v1alpha1_package_idx
    on service_form_definitions__takoform_v1alpha1 (package_digest)`,
  `create unique index service_form_definitions__takoform_v1alpha1_ref_package_unique
    on service_form_definitions__takoform_v1alpha1
      (form_ref_key, package_digest)`,
  `create index service_form_definitions__takoform_v1alpha1_kind_installed_ref_idx
    on service_form_definitions__takoform_v1alpha1
      (kind, installed_at, form_ref_key)`,
  `create index service_form_activations__takoform_v1alpha1_scope_status_updated_id_idx
    on service_form_activations__takoform_v1alpha1
      (scope_type, scope_id, status, updated_at, id)`,
  `create index service_form_activations__takoform_v1alpha1_identity_idx
    on service_form_activations__takoform_v1alpha1
      (form_ref_key, package_digest)`,
  `create table service_form_packages (
    package_digest text primary key,
    status text not null check (status in ('installed','deprecated','revoked')),
    record_json text not null,
    installed_at text not null,
    updated_at text not null
  )`,
  `create index service_form_packages_status_updated_digest_idx
    on service_form_packages (status, updated_at, package_digest)`,
  `create table service_form_definitions (
    form_ref_key text primary key,
    package_digest text not null,
    type text not null,
    version text not null,
    schema_digest text not null,
    record_json text not null,
    installed_at text not null,
    foreign key (package_digest) references service_form_packages(package_digest)
  )`,
  `create index service_form_definitions_package_idx
    on service_form_definitions (package_digest)`,
  `create unique index service_form_definitions_ref_package_unique
    on service_form_definitions (form_ref_key, package_digest)`,
  `create index service_form_definitions_type_installed_ref_idx
    on service_form_definitions (type, installed_at, form_ref_key)`,
  `create table service_form_activations (
    id text primary key,
    form_ref_key text not null,
    package_digest text not null,
    scope_type text not null check (scope_type in ('operator','workspace','space')),
    scope_id text,
    status text not null check (status in ('active','inactive')),
    revision integer not null check (revision >= 1),
    record_json text not null,
    created_at text not null,
    updated_at text not null,
    foreign key (form_ref_key, package_digest)
      references service_form_definitions(form_ref_key, package_digest),
    check (
      (scope_type = 'operator' and scope_id is null)
      or (scope_type in ('workspace','space') and length(trim(scope_id)) > 0)
    )
  )`,
  `create index service_form_activations_scope_status_updated_id_idx
    on service_form_activations (scope_type, scope_id, status, updated_at, id)`,
  `create index service_form_activations_identity_idx
    on service_form_activations (form_ref_key, package_digest)`,
] as const;

/**
 * Rebuild both Service Form definition/activation pairs with the composite
 * parent key declared inline. D1 restore exports replay table rows before
 * external indexes, so the activation foreign key must be backed by a table
 * UNIQUE constraint during row import. The old activation tables are dropped
 * before their parent definition tables, and every copy/drop/rename/index step
 * is submitted with the migration ledger row as one atomic batch.
 */
const D1_SERVICE_FORM_RESTORE_SAFE_STATEMENTS = [
  `create table service_form_definitions__takosumi_v60 (
    form_ref_key text primary key,
    package_digest text not null,
    type text not null,
    version text not null,
    schema_digest text not null,
    record_json text not null,
    installed_at text not null,
    constraint service_form_definitions_ref_package_unique
      unique (form_ref_key, package_digest),
    foreign key (package_digest) references service_form_packages(package_digest)
  )`,
  `create table service_form_activations__takosumi_v60 (
    id text primary key,
    form_ref_key text not null,
    package_digest text not null,
    scope_type text not null check (scope_type in ('operator','workspace','space')),
    scope_id text,
    status text not null check (status in ('active','inactive')),
    revision integer not null check (revision >= 1),
    record_json text not null,
    created_at text not null,
    updated_at text not null,
    foreign key (form_ref_key, package_digest)
      references service_form_definitions__takosumi_v60(form_ref_key, package_digest),
    check (
      (scope_type = 'operator' and scope_id is null)
      or (scope_type in ('workspace','space') and length(trim(scope_id)) > 0)
    )
  )`,
  `create table service_form_definitions__takoform_v1alpha1__takosumi_v60 (
    form_ref_key text primary key,
    package_digest text not null,
    api_version text not null,
    kind text not null,
    definition_version text not null,
    schema_digest text not null,
    record_json text not null,
    installed_at text not null,
    constraint service_form_definitions__takoform_v1alpha1_ref_package_unique
      unique (form_ref_key, package_digest),
    foreign key (package_digest)
      references service_form_packages__takoform_v1alpha1(package_digest)
  )`,
  `create table service_form_activations__takoform_v1alpha1__takosumi_v60 (
    id text primary key,
    form_ref_key text not null,
    package_digest text not null,
    scope_type text not null check (scope_type in ('operator','workspace','space')),
    scope_id text,
    status text not null check (status in ('active','inactive')),
    revision integer not null check (revision >= 1),
    record_json text not null,
    created_at text not null,
    updated_at text not null,
    foreign key (form_ref_key, package_digest)
      references service_form_definitions__takoform_v1alpha1__takosumi_v60(
        form_ref_key, package_digest
      ),
    check (
      (scope_type = 'operator' and scope_id is null)
      or (scope_type in ('workspace','space') and length(trim(scope_id)) > 0)
    )
  )`,
  `insert into service_form_definitions__takosumi_v60 (
     form_ref_key, package_digest, type, version, schema_digest, record_json,
     installed_at
   ) select form_ref_key, package_digest, type, version, schema_digest,
            record_json, installed_at
       from service_form_definitions`,
  `insert into service_form_definitions__takoform_v1alpha1__takosumi_v60 (
     form_ref_key, package_digest, api_version, kind, definition_version,
     schema_digest, record_json, installed_at
   ) select form_ref_key, package_digest, api_version, kind, definition_version,
            schema_digest, record_json, installed_at
       from service_form_definitions__takoform_v1alpha1`,
  `insert into service_form_activations__takosumi_v60 (
     id, form_ref_key, package_digest, scope_type, scope_id, status, revision,
     record_json, created_at, updated_at
   ) select id, form_ref_key, package_digest, scope_type, scope_id, status,
            revision, record_json, created_at, updated_at
       from service_form_activations`,
  `insert into service_form_activations__takoform_v1alpha1__takosumi_v60 (
     id, form_ref_key, package_digest, scope_type, scope_id, status, revision,
     record_json, created_at, updated_at
   ) select id, form_ref_key, package_digest, scope_type, scope_id, status,
            revision, record_json, created_at, updated_at
       from service_form_activations__takoform_v1alpha1`,
  `drop table service_form_activations`,
  `drop table service_form_activations__takoform_v1alpha1`,
  `drop table service_form_definitions`,
  `drop table service_form_definitions__takoform_v1alpha1`,
  `alter table service_form_definitions__takosumi_v60
    rename to service_form_definitions`,
  `alter table service_form_activations__takosumi_v60
    rename to service_form_activations`,
  `alter table service_form_definitions__takoform_v1alpha1__takosumi_v60
    rename to service_form_definitions__takoform_v1alpha1`,
  `alter table service_form_activations__takoform_v1alpha1__takosumi_v60
    rename to service_form_activations__takoform_v1alpha1`,
  `create index service_form_definitions_package_idx
    on service_form_definitions (package_digest)`,
  `create index service_form_definitions_type_installed_ref_idx
    on service_form_definitions (type, installed_at, form_ref_key)`,
  `create index service_form_activations_scope_status_updated_id_idx
    on service_form_activations (scope_type, scope_id, status, updated_at, id)`,
  `create index service_form_activations_identity_idx
    on service_form_activations (form_ref_key, package_digest)`,
  `create index service_form_definitions__takoform_v1alpha1_package_idx
    on service_form_definitions__takoform_v1alpha1 (package_digest)`,
  `create index service_form_definitions__takoform_v1alpha1_kind_installed_ref_idx
    on service_form_definitions__takoform_v1alpha1
      (kind, installed_at, form_ref_key)`,
  `create index service_form_activations__takoform_v1alpha1_scope_status_updated_id_idx
    on service_form_activations__takoform_v1alpha1
      (scope_type, scope_id, status, updated_at, id)`,
  `create index service_form_activations__takoform_v1alpha1_identity_idx
    on service_form_activations__takoform_v1alpha1 (form_ref_key, package_digest)`,
] as const;

const D1_OFFERING_CATALOG_STATEMENTS = [
  `create table if not exists offering_catalogs (
    catalog_key text primary key,
    catalog_id text not null,
    catalog_version text not null,
    effective_at text not null,
    record_json text not null,
    created_at text not null,
    created_by text not null
  )`,
  `create unique index if not exists offering_catalogs_id_version_unique
    on offering_catalogs (catalog_id, catalog_version)`,
  `create index if not exists offering_catalogs_created_key_idx
    on offering_catalogs (created_at, catalog_key)`,
  `create index if not exists offering_catalogs_effective_key_idx
    on offering_catalogs (effective_at, catalog_key)`,
] as const;

/**
 * Exact former OSS Host tables retired by migration v66. The migration keeps
 * the immutable v1-v65 lineage replayable, but the current schema exports and
 * bootstrap no longer expose these tables as application storage.
 */
export const D1_RETIRED_HOST_TABLES = [
  "offering_catalogs",
  "portable_host_idempotency",
  "resource_identity_fences",
  "resource_shapes",
  "resolution_locks",
  "service_form_activations",
  "service_form_activations__takoform_v1alpha1",
  "service_form_definitions",
  "service_form_definitions__takoform_v1alpha1",
  "service_form_packages",
  "service_form_packages__takoform_v1alpha1",
  "space_policies",
  "target_pools",
] as const;

const D1_RETIRED_HOST_DISPOSITION_GUARD =
  "retired_host_rows_require_operator_disposition";
const D1_RETAINED_INTERFACE_HOST_EVIDENCE_GUARD =
  "retained_interface_host_evidence_requires_operator_disposition";
const D1_RETIRED_HOST_DISPOSITION_GUARD_TABLE =
  "__takosumi_retired_host_disposition_guard";

export const D1_RETIRED_HOST_SCHEMA_RETIREMENT_STATEMENTS = [
  `create table ${D1_RETIRED_HOST_DISPOSITION_GUARD_TABLE} (
    safe integer not null
      constraint ${D1_RETIRED_HOST_DISPOSITION_GUARD}
      check (safe = 1),
    retained_interface_safe integer not null
      constraint ${D1_RETAINED_INTERFACE_HOST_EVIDENCE_GUARD}
      check (retained_interface_safe = 1)
  )`,
  `insert into ${D1_RETIRED_HOST_DISPOSITION_GUARD_TABLE} (
     safe, retained_interface_safe
   )
   select
     case when (
       exists (select 1 from resource_shapes limit 1)
       or exists (select 1 from resolution_locks limit 1)
       or exists (select 1 from target_pools limit 1)
       or exists (select 1 from space_policies limit 1)
       or exists (select 1 from resource_identity_fences limit 1)
       or exists (select 1 from service_form_packages limit 1)
       or exists (select 1 from service_form_definitions limit 1)
       or exists (select 1 from service_form_activations limit 1)
       or exists (
         select 1 from service_form_packages__takoform_v1alpha1 limit 1
       )
       or exists (
         select 1 from service_form_definitions__takoform_v1alpha1 limit 1
       )
       or exists (
         select 1 from service_form_activations__takoform_v1alpha1 limit 1
       )
       or exists (select 1 from portable_host_idempotency limit 1)
       or exists (select 1 from offering_catalogs limit 1)
     ) then 0 else 1 end,
     case when (
       exists (
         select 1 from interfaces
         where case
           when json_valid(record_json) = 0 then 1
           when json_type(record_json) is not 'object' then 1
           when owner_kind = 'Resource' then 1
           when form_ref_key is not null then 1
           when form_schema_digest is not null then 1
           when descriptor_name is not null then 1
           when descriptor_version is not null then 1
           when json_type(record_json, '$.metadata') is not 'object' then 1
           when json_type(
             record_json, '$.metadata.ownerRef'
           ) is not 'object' then 1
           when json_type(
             record_json, '$.metadata.ownerRef.kind'
           ) is not 'text' then 1
           when json_extract(
             record_json, '$.metadata.ownerRef.kind'
           ) = 'Resource' then 1
           when json_type(
             record_json, '$.metadata.materializedFrom'
           ) is not null and json_type(
             record_json, '$.metadata.materializedFrom'
           ) is not 'object' then 1
           when json_type(
             record_json, '$.metadata.materializedFrom'
           ) = 'object' and json_type(
             record_json, '$.metadata.materializedFrom.source'
           ) is not 'text' then 1
           when json_extract(
             record_json, '$.metadata.materializedFrom.source'
           ) = 'form_descriptor' then 1
           when json_type(record_json, '$.spec') is not 'object' then 1
           when json_type(
             record_json, '$.spec.inputs'
           ) is not null and json_type(
             record_json, '$.spec.inputs'
           ) is not 'object' then 1
           when exists (
             select 1
             from json_each(record_json, '$.spec.inputs') as input
             where case
               when input.type <> 'object' then 1
               when json_type(input.value, '$.source') is not 'text' then 1
               when json_extract(input.value, '$.source') = 'resource_output'
                 then 1
               else 0
             end = 1
           ) then 1
           when json_type(record_json, '$.status') is not 'object' then 1
           when json_type(
             record_json, '$.status.provenance'
           ) is not null and json_type(
             record_json, '$.status.provenance'
           ) is not 'object' then 1
           when exists (
             select 1
             from json_each(record_json, '$.status.provenance') as provenance
             where case
               when provenance.type <> 'object' then 1
               when json_type(
                 provenance.value, '$.source'
               ) is not 'text' then 1
               when json_extract(
                 provenance.value, '$.source'
               ) = 'resource_output' then 1
               else 0
             end = 1
           ) then 1
           else 0
         end = 1
         limit 1
       )
       or exists (
         select 1 from interface_bindings
         where case
           when json_valid(record_json) = 0 then 1
           when json_type(record_json) is not 'object' then 1
           when subject_kind = 'Resource' then 1
           when json_type(record_json, '$.metadata') is not 'object' then 1
           when json_type(
             record_json, '$.metadata.materializedFrom'
           ) is not null and json_type(
             record_json, '$.metadata.materializedFrom'
           ) is not 'object' then 1
           when json_type(
             record_json, '$.metadata.materializedFrom'
           ) = 'object' and json_type(
             record_json, '$.metadata.materializedFrom.source'
           ) is not 'text' then 1
           when json_extract(
             record_json, '$.metadata.materializedFrom.source'
           ) in ('form_host_descriptor', 'capsule_resource_binding') then 1
           when json_type(record_json, '$.spec') is not 'object' then 1
           when json_type(
             record_json, '$.spec.subjectRef'
           ) is not 'object' then 1
           when json_type(
             record_json, '$.spec.subjectRef.kind'
           ) is not 'text' then 1
           when json_extract(
             record_json, '$.spec.subjectRef.kind'
           ) = 'Resource' then 1
           when json_type(record_json, '$.status') is not 'object' then 1
           else 0
         end = 1
         limit 1
       )
     ) then 0 else 1 end`,
  `drop table ${D1_RETIRED_HOST_DISPOSITION_GUARD_TABLE}`,
  `drop table service_form_activations`,
  `drop table service_form_activations__takoform_v1alpha1`,
  `drop table resource_shapes`,
  `drop table resolution_locks`,
  `drop table service_form_definitions`,
  `drop table service_form_definitions__takoform_v1alpha1`,
  `drop table service_form_packages`,
  `drop table service_form_packages__takoform_v1alpha1`,
  `drop table resource_identity_fences`,
  `drop table space_policies`,
  `drop table target_pools`,
  `drop table portable_host_idempotency`,
  `drop table offering_catalogs`,
  `drop table if exists interfaces__takosumi_v66`,
  `create table interfaces__takosumi_v66 (
    id text primary key,
    workspace_id text not null,
    owner_kind text not null,
    owner_id text not null,
    name text not null,
    interface_type text not null,
    phase text not null,
    generation integer not null,
    resolved_revision integer not null,
    oauth_resource_uri text,
    record_json text not null,
    created_at text not null,
    updated_at text not null
  )`,
  `insert into interfaces__takosumi_v66 (
     id, workspace_id, owner_kind, owner_id, name, interface_type, phase,
     generation, resolved_revision, oauth_resource_uri, record_json,
     created_at, updated_at
   )
   select id, workspace_id, owner_kind, owner_id, name, interface_type, phase,
          generation, resolved_revision, oauth_resource_uri, record_json,
          created_at, updated_at
   from interfaces`,
  `drop table interfaces`,
  `alter table interfaces__takosumi_v66 rename to interfaces`,
  `create unique index interfaces_active_name_unique
     on interfaces (workspace_id, owner_kind, owner_id, name)
     where phase <> 'Retired'`,
  `create index interfaces_workspace_type_phase_idx
     on interfaces (workspace_id, interface_type, phase)`,
  `create index interfaces_authorized_page_idx
     on interfaces (workspace_id, phase, created_at, id)`,
  `create unique index interfaces_oauth_resource_claim_unique
     on interfaces (workspace_id, owner_kind, owner_id, oauth_resource_uri)
     where oauth_resource_uri is not null`,
] as const;

/**
 * Fresh databases still replay the immutable Host migration lineage. These
 * tables exist only as a transient pre-v28 scaffold and are removed by v66;
 * they are deliberately absent from the current bootstrap statement list.
 */
const D1_RETIRED_RESOURCE_MIGRATION_REPLAY_TABLES = [
  {
    table: "resource_shapes",
    statements: [
      `create table resource_shapes (
    id text primary key,
    space_id text not null,
    project text,
    environment text,
    kind text not null,
    form_ref_json text,
    package_digest text,
    name text not null,
    managed_by text not null,
    spec_json text not null,
    phase text not null,
    generation integer not null,
    observed_generation integer not null,
    outputs_json text,
    execution_json text,
    state_adoption_json text,
    conditions_json text,
    labels_json text,
    created_at text not null,
    updated_at text not null,
    observation_lease_id text,
    observation_claimed_at text,
    last_observation_attempt_at text,
    last_operation_run_id text,
    pending_operation_json text,
    owner_json text
  )`,
      `create unique index if not exists resource_shapes_space_kind_name_unique
    on resource_shapes (space_id, kind, name)`,
      `create index if not exists resource_shapes_space_idx
    on resource_shapes (space_id)`,
      `create index if not exists resource_shapes_space_created_id_idx
    on resource_shapes (space_id, created_at, id)`,
      `create index if not exists resource_shapes_ready_kind_created_id_idx
    on resource_shapes (kind, phase, created_at, id)`,
      `create index if not exists resource_shapes_observation_due_idx
    on resource_shapes (
      phase, last_observation_attempt_at, observation_claimed_at, id
    )`,
      `create index resource_shapes_unpinned_form_kind_id_idx
        on resource_shapes (kind, id) where form_ref_json is null`,
    ],
  },
  {
    table: "resolution_locks",
    statements: [
      `create table resolution_locks (
    resource_id text primary key,
    form_ref_json text,
    package_digest text,
    selected_implementation text not null,
    target_pool text,
    target text not null,
    target_snapshot_json text,
    implementation_snapshot_json text,
    implementation_plugin text,
    implementation_options_json text,
    implementation_fingerprint text,
    locked integer not null,
    reason_json text not null,
    portability text,
    native_resources_json text,
    locked_at text not null,
    updated_at text not null
  )`,
      `create index resolution_locks_unpinned_form_resource_idx
        on resolution_locks (resource_id) where form_ref_json is null`,
    ],
  },
  {
    table: "target_pools",
    statements: [
      `create table target_pools (
    id text primary key,
    space_id text not null,
    name text not null,
    spec_json text not null,
    created_at text not null,
    updated_at text not null
  )`,
      `create unique index if not exists target_pools_space_name_unique
    on target_pools (space_id, name)`,
      `create index if not exists target_pools_space_idx
    on target_pools (space_id)`,
      `create index target_pools_space_created_id_idx
        on target_pools (space_id, created_at, id)`,
    ],
  },
  {
    table: "space_policies",
    statements: [
      `create table space_policies (
    id text primary key,
    space_id text not null,
    name text not null,
    spec_json text not null,
    created_at text not null,
    updated_at text not null
  )`,
      `create unique index if not exists space_policies_space_name_unique
    on space_policies (space_id, name)`,
      `create index space_policies_space_idx
        on space_policies (space_id)`,
    ],
  },
] as const;

// Migration-only by design: do not add these to the pre-migration bootstrap
// statement list. v57 must create/adopt the schema and record its ledger row in
// one atomic D1 batch, including when a maintenance fence is active.
const D1_OBSERVABILITY_TABLE_STATEMENTS = [
  `create table if not exists takosumi_observability_audit (
    sequence integer primary key,
    event_id text not null unique,
    event_json text not null,
    previous_hash text not null,
    hash text not null,
    occurred_at text not null,
    created_at text not null default current_timestamp
  )`,
  `create table if not exists takosumi_observability_metrics (
    id text primary key,
    name text not null,
    kind text not null,
    value real not null,
    unit text,
    tags_json text,
    space_id text,
    group_id text,
    actor_json text,
    payload_json text,
    observed_at text not null,
    request_id text,
    correlation_id text,
    created_at text not null default current_timestamp
  )`,
  `create table if not exists takosumi_observability_traces (
    id text primary key,
    trace_id text not null,
    span_id text not null,
    name text not null,
    kind text not null,
    status text not null,
    space_id text,
    group_id text,
    start_time text not null,
    end_time text not null,
    event_json text not null,
    created_at text not null default current_timestamp
  )`,
] as const;

const D1_OBSERVABILITY_INDEX_STATEMENTS = [
  `create index if not exists takosumi_observability_audit_occurred_idx
    on takosumi_observability_audit (occurred_at, sequence)`,
  `create index if not exists takosumi_observability_metrics_name_idx
    on takosumi_observability_metrics (name, observed_at)`,
  `create index if not exists takosumi_observability_metrics_space_idx
    on takosumi_observability_metrics (space_id, observed_at)`,
  `create index if not exists takosumi_observability_metrics_observed_idx
    on takosumi_observability_metrics (observed_at, id)`,
  `create index if not exists takosumi_observability_traces_trace_idx
    on takosumi_observability_traces (trace_id, start_time)`,
  `create index if not exists takosumi_observability_traces_space_idx
    on takosumi_observability_traces (space_id, start_time)`,
  `create index if not exists takosumi_observability_traces_started_idx
    on takosumi_observability_traces (start_time, id)`,
] as const;

// Migration-only: table + receipt are created atomically by v76, never by boot
// before its migration ledger row. Retained consent has no ephemeral FK/cascade.
const D1_INTERFACE_LINK_STATEMENTS = [
  `create table if not exists interface_links (
    id text primary key,
    generation integer not null check (generation >= 1),
    consumer_capsule_id text not null,
    requirement_key text not null,
    provider_interface_id text not null,
    provider_capsule_id text not null,
    state text not null check (state in ('pending_approval', 'active', 'declined', 'revoked')),
    record_json text not null,
    created_at text not null,
    updated_at text not null
  )`,
  `create unique index if not exists interface_links_current_consumer_requirement_unique
    on interface_links (consumer_capsule_id, requirement_key)
    where state in ('pending_approval', 'active')`,
  `create index if not exists interface_links_consumer_lineage_idx
    on interface_links (consumer_capsule_id, requirement_key, generation)`,
  `create index if not exists interface_links_provider_interface_idx on interface_links (provider_interface_id)`,
  `create index if not exists interface_links_provider_capsule_idx on interface_links (provider_capsule_id)`,
] as const;

// TASK-0118 Phase 3 expansion. Existing rows are backfilled separately; no
// owner/slug uniqueness is safe until collision resolution in Phase 9.
const D1_APP_OWNERSHIP_STATEMENTS = [
  `alter table capsules add column owner_account_id text`,
  `alter table capsules add column ownership_epoch integer not null default 0`,
  `alter table capsules add column management_state text not null default 'active'`,
  `alter table capsules add column management_epoch integer not null default 0`,
  `alter table capsules add column storage_root text`,
  `create table capsule_members (
    capsule_id text not null,
    account_id text not null,
    status text not null check (status in ('active', 'invited')),
    added_by text,
    created_at text not null,
    updated_at text not null,
    primary key (capsule_id, account_id)
  )`,
  `create index capsule_members_account_status_idx on capsule_members (account_id, status)`,
  `alter table connections add column owner_account_id text`,
  `alter table usage_events add column payer_account_id text`,
  `alter table credential_mint_events add column actor_account_id text`,
  `alter table credential_mint_events add column connection_owner_account_id text`,
  `alter table credential_mint_events add column ownership_epoch integer`,
  `create table account_billing_bindings (
    account_id text primary key,
    billing_authority text not null,
    billing_ref text not null,
    organization_ref text,
    created_at text not null,
    updated_at text not null
  )`,
] as const;

const D1_APP_AUTHORIZATION_STATEMENTS = [
  `create table if not exists capsule_ownership_transfers (
    id text primary key,
    capsule_id text not null,
    from_account_id text not null,
    to_account_id text not null,
    ownership_epoch integer not null constraint capsule_ownership_transfers_epoch_check check (ownership_epoch >= 0),
    drain_management_epoch integer,
    state text not null constraint capsule_ownership_transfers_state_check check (state in ('pending','accepted','cancelled')),
    created_at text not null,
    updated_at text not null
  )`,
  `create unique index if not exists capsule_ownership_transfers_one_pending
    on capsule_ownership_transfers (capsule_id) where state = 'pending'`,
  `create index if not exists capsule_ownership_transfers_recipient
    on capsule_ownership_transfers (to_account_id, state)`,
  `create table if not exists app_credential_mint_leases (
    id text primary key,
    capsule_id text not null,
    run_id text not null,
    owner_account_id text not null,
    ownership_epoch integer not null,
    management_epoch integer not null,
    actor_account_ids_json text not null,
    expires_at integer not null,
    created_at text not null
  )`,
  `create index if not exists app_credential_mint_leases_capsule_expiry
    on app_credential_mint_leases (capsule_id, expires_at)`,
] as const;

// TASK-0118 rollout (v79): nonunique indexes read by per-app Workspace list
// visibility (#676), owner-scoped Connection lists and the transfer-ledger
// payer walk. A separate migration because v76-v78 may already be applied on
// a target; their checksums never change. No row rewrite or authority change.
const D1_APP_LIST_VISIBILITY_INDEX_STATEMENTS = [
  `create index if not exists usage_events_workspace_created_idx
    on usage_events (workspace_id, created_at, id)`,
  `create index if not exists backups_space_created_idx
    on backups (space_id, created_at, id)`,
  `create index if not exists capsules_space_source_idx
    on capsules (space_id, source_id)`,
  `create index if not exists connections_owner_created_idx
    on connections (owner_account_id, created_at, id)`,
  `create index if not exists capsule_ownership_transfers_capsule_state_epoch_idx
    on capsule_ownership_transfers (capsule_id, state, ownership_epoch)`,
] as const;

const D1_INTERFACE_AUTHORIZATION_INDEX_STATEMENTS = [
  `create index if not exists interfaces_authorized_page_idx
    on interfaces (workspace_id, phase, created_at, id)`,
  `create index if not exists interface_bindings_authorized_current_idx
    on interface_bindings (
      workspace_id, subject_kind, subject_id, interface_id
    ) where phase = 'Ready'`,
] as const;

const D1_RESOURCE_IDENTITY_FENCE_STATEMENTS = [
  `create table if not exists resource_identity_fences (
    resource_id text primary key,
    last_generation integer not null,
    fence_revision integer not null
  )`,
] as const;

const D1_RESOURCE_IDENTITY_FENCE_OWNER_RECEIPT_STATEMENTS = [
  `alter table resource_identity_fences add column retired_owner_json text`,
] as const;

const D1_GIT_INSTALL_PLAN_STATEMENTS = [
  `create table if not exists git_install_plans (
    id text primary key,
    workspace_id text not null,
    actor_subject text not null,
    idempotency_key_hash text not null,
    request_digest text not null,
    phase text not null,
    generation integer not null check (generation >= 0),
    record_json text not null,
    reconcile_lease_token text,
    reconcile_lease_expires_at text,
    created_at text not null,
    updated_at text not null
  )`,
  `create unique index if not exists git_install_plans_actor_key_unique
    on git_install_plans (
      workspace_id, actor_subject, idempotency_key_hash
    )`,
  `create index if not exists git_install_plans_workspace_phase_idx
    on git_install_plans (workspace_id, phase)`,
] as const;

const D1_CAPSULE_INTERFACE_MATERIALIZATION_INTENT_STATEMENTS = [
  `create table if not exists capsule_interface_materialization_intents (
    id text primary key,
    apply_run_id text,
    restore_run_id text,
    source_intent_id text,
    workspace_id text not null,
    capsule_id text not null,
    install_config_id text not null,
    state_version_id text not null,
    output_id text not null,
    state_generation integer not null check (state_generation >= 1),
    blueprints_digest text not null
      check (substr(blueprints_digest, 1, 7) = 'sha256:'
        and length(blueprints_digest) = 71
        and substr(blueprints_digest, 8) not glob '*[^0-9a-f]*'),
    blueprints_json text not null
      check (length(cast(blueprints_json as blob)) <= 1048576),
    total_items integer not null check (total_items >= 1),
    next_item_index integer not null
      check (next_item_index >= 0 and next_item_index <= total_items),
    status text not null check (status in ('pending', 'completed', 'dead_letter')),
    attempts integer not null check (attempts >= 0),
    next_retry_at text not null,
    lease_token text,
    lease_expires_at text,
    error_json text,
    receipt_json text,
    created_at text not null,
    updated_at text not null,
    completed_at text,
    dead_lettered_at text,
    check (
      (apply_run_id is not null and restore_run_id is null and source_intent_id is null)
      or
      (apply_run_id is null and restore_run_id is not null and source_intent_id is not null)
    )
  )`,
  `create unique index if not exists capsule_interface_materialization_intents_apply_run_unique
    on capsule_interface_materialization_intents (apply_run_id)`,
  `create unique index if not exists capsule_interface_materialization_intents_restore_run_unique
    on capsule_interface_materialization_intents (restore_run_id)`,
  `create unique index if not exists capsule_interface_materialization_intents_capsule_generation_unique
    on capsule_interface_materialization_intents (capsule_id, state_generation)`,
  `create index if not exists capsule_interface_materialization_intents_pending_idx
    on capsule_interface_materialization_intents (status, next_retry_at)`,
  `create index if not exists capsule_interface_materialization_intents_dead_letter_idx
    on capsule_interface_materialization_intents (
      workspace_id, status, dead_lettered_at desc, id desc
    )`,
] as const;

async function d1ResourceIdentityFenceOwnerReceiptStatements(
  db: D1Database,
): Promise<readonly string[]> {
  return await d1EnsureColumnStatements(
    db,
    "resource_identity_fences",
    "retired_owner_json",
    "text",
  );
}

async function d1PersonalWorkspaceBootstrapIdentityStatements(
  db: D1Database,
): Promise<readonly string[]> {
  return [
    ...(await d1EnsureColumnStatements(
      db,
      "workspaces",
      "owner_user_id",
      `text generated always as (json_extract(record_json, '$.ownerUserId')) virtual`,
    )),
    ...(await d1EnsureColumnStatements(
      db,
      "workspaces",
      "workspace_type",
      `text generated always as (json_extract(record_json, '$.type')) virtual`,
    )),
    ...(await d1EnsureColumnStatements(
      db,
      "workspaces",
      "personal_bootstrap_owner_id",
      "text",
    )),
    `create index if not exists workspaces_owner_type_created_idx
       on workspaces (owner_user_id, workspace_type, created_at, id)`,
    `create unique index if not exists workspaces_personal_bootstrap_owner_unique
       on workspaces (personal_bootstrap_owner_id)
       where personal_bootstrap_owner_id is not null`,
  ];
}

async function d1CapsuleExecutionAuthorityEpochStatements(
  db: D1Database,
): Promise<readonly string[]> {
  return [
    ...(await d1EnsureColumnStatements(
      db,
      "capsules",
      "execution_authority_epoch",
      "integer not null default 1 check (execution_authority_epoch >= 1)",
    )),
    `create trigger if not exists capsules_execution_authority_epoch_on_destroy
       after update of status on capsules
       for each row
       when old.status <> 'destroyed' and new.status = 'destroyed'
       begin
         update capsules
            set execution_authority_epoch = old.execution_authority_epoch + 1
          where id = new.id;
       end`,
    `create index if not exists capsules_execution_authority_exact_idx
       on capsules (space_id, id)`,
  ];
}

/**
 * D1 batch grouping limits for schema bootstrap.
 *
 * Cloudflare documents three limits that bind a `batch()`: every statement
 * inside a batch is subject to the 100,000-byte SQL statement ceiling and the
 * 100 bound-parameter ceiling, and a D1 request/batch must finish inside 30
 * seconds. No maximum statement count per batch is documented, so the
 * bootstrap keeps a group small enough to stay far inside the request window
 * instead of assuming an undocumented ceiling. Splitting on both statement
 * count and total bytes keeps a group's payload bounded even when a few
 * generated statements are unusually large.
 */
export const D1_MAX_STATEMENT_BYTES = 100_000;
export const D1_SCHEMA_BATCH_MAX_STATEMENTS = 50;
const D1_SCHEMA_BATCH_MAX_BYTES = 80_000;

/**
 * A statement, or a run of statements that must stay inside one batch because
 * they are only correct together (a `drop index` immediately followed by the
 * `create index` that replaces it).
 */
type D1SchemaStatementUnit = string | readonly string[];

function d1SchemaStatementUnitStatements(
  unit: D1SchemaStatementUnit,
): readonly string[] {
  return typeof unit === "string" ? [unit] : unit;
}

/**
 * Split schema statements into batch-sized groups without ever splitting a
 * unit. Exported for the bootstrap batching test, which derives the expected
 * batch count from the group count rather than pinning a magic number.
 */
export function groupD1SchemaStatements(
  units: readonly D1SchemaStatementUnit[],
): readonly (readonly string[])[] {
  const encoder = new TextEncoder();
  const groups: string[][] = [];
  let group: string[] = [];
  let bytes = 0;
  for (const unit of units) {
    const statements = d1SchemaStatementUnitStatements(unit);
    if (statements.length === 0) continue;
    let unitBytes = 0;
    for (const statement of statements) {
      const size = encoder.encode(statement).byteLength;
      if (size > D1_MAX_STATEMENT_BYTES) {
        throw new Error(
          `D1 schema statement of ${size} bytes exceeds the D1 ceiling of ${D1_MAX_STATEMENT_BYTES} bytes`,
        );
      }
      unitBytes += size;
    }
    if (
      group.length > 0 &&
      (group.length + statements.length > D1_SCHEMA_BATCH_MAX_STATEMENTS ||
        bytes + unitBytes > D1_SCHEMA_BATCH_MAX_BYTES)
    ) {
      groups.push(group);
      group = [];
      bytes = 0;
    }
    group.push(...statements);
    bytes += unitBytes;
  }
  if (group.length > 0) groups.push(group);
  return groups;
}

/**
 * Issue schema DDL as batch transactions instead of one round trip per
 * statement. Each group is atomic: D1 runs a batch as a single transaction, so
 * a failure anywhere in a group rolls the whole group back rather than leaving
 * a half-applied group behind.
 */
async function runD1SchemaStatementGroups(
  db: D1Database,
  units: readonly D1SchemaStatementUnit[],
): Promise<void> {
  for (const group of groupD1SchemaStatements(units)) {
    await runD1AtomicSql(db, group);
  }
}

/**
 * Every table / index / trigger / view name the database already holds, read
 * once. The bootstrap used to probe `sqlite_master` (or rely on
 * `IF NOT EXISTS`) once per statement; one inventory read answers the same
 * questions for the whole pass and lets an already-converged database issue no
 * DDL at all.
 */
class D1SchemaObjects {
  readonly tables = new Set<string>();
  readonly indexes = new Set<string>();
  readonly triggers = new Set<string>();
  readonly views = new Set<string>();
  /** `sqlite_master.sql` per table, so a DDL-shape probe costs no extra read. */
  readonly tableSql = new Map<string, string>();

  names(kind: string): Set<string> | undefined {
    if (kind === "table") return this.tables;
    if (kind === "index") return this.indexes;
    if (kind === "trigger") return this.triggers;
    if (kind === "view") return this.views;
    return undefined;
  }

  has(kind: string, name: string): boolean {
    return this.names(kind)?.has(name) ?? false;
  }

  add(kind: string, name: string): void {
    this.names(kind)?.add(name);
  }

  renameTable(from: string, to: string): void {
    this.tables.delete(from);
    this.tables.add(to);
    const sql = this.tableSql.get(from);
    this.tableSql.delete(from);
    if (sql !== undefined) this.tableSql.set(to, sql);
  }
}

async function readD1SchemaObjects(db: D1Database): Promise<D1SchemaObjects> {
  const result = await db.prepare(`select type, name, sql from sqlite_master`)
    .all<{
      readonly type?: string;
      readonly name?: string;
      readonly sql?: string | null;
    }>();
  const objects = new D1SchemaObjects();
  for (const row of result.results ?? []) {
    if (typeof row.type !== "string" || typeof row.name !== "string") continue;
    objects.add(row.type, row.name);
    if (row.type === "table" && typeof row.sql === "string") {
      objects.tableSql.set(row.name, row.sql);
    }
  }
  return objects;
}

const D1_CREATE_IF_NOT_EXISTS =
  /^create\s+(?:unique\s+)?(table|index|trigger|view)\s+if\s+not\s+exists\s+(?:"([a-z_][a-z0-9_]*)"|([a-z_][a-z0-9_]*))(?=[\s(]|$)/iu;
const D1_DROP_INDEX_IF_EXISTS =
  /^drop\s+index\s+if\s+exists\s+(?:"([a-z_][a-z0-9_]*)"|([a-z_][a-z0-9_]*))\s*;?\s*$/iu;

/**
 * True only when `sql` is provably a no-op against `objects`. The predicate is
 * deliberately narrow: an `IF NOT EXISTS` create whose object already exists,
 * or an `IF EXISTS` index drop whose index is already gone. Anything it cannot
 * parse exactly stays pending, so skipping can never lose a statement.
 */
function isSettledD1SchemaStatement(
  sql: string,
  objects: D1SchemaObjects,
): boolean {
  const trimmed = sql.trim();
  const created = D1_CREATE_IF_NOT_EXISTS.exec(trimmed);
  if (created) {
    const kind = created[1].toLowerCase();
    const name = created[2] ?? created[3];
    return name !== undefined && objects.has(kind, name);
  }
  const dropped = D1_DROP_INDEX_IF_EXISTS.exec(trimmed);
  if (dropped) {
    const name = dropped[1] ?? dropped[2];
    return name !== undefined && !objects.indexes.has(name);
  }
  return false;
}

/** Drop the statements the current schema already satisfies. */
function pendingD1SchemaStatements(
  statements: readonly string[],
  objects: D1SchemaObjects,
): readonly string[] {
  return statements.filter(
    (sql) => !isSettledD1SchemaStatement(sql, objects),
  );
}

/**
 * Bootstrap the §27 control-plane tables for the default self-host mode.
 * Idempotent (`IF NOT EXISTS`) and called once per store instance via the
 * memoized init promise. Hosts using `predeployed` mode call the strict
 * read-only ledger verifier instead. Rich internal
 * records (runner profiles, runs, install configs, connections, sources,
 * snapshots, Provider Binding sets, Workspaces, and provider resolution
 * records) keep a `record_json` / `run_json` TEXT column carrying the full
 * contract shape alongside indexed columns. `runs_inputs` is the internal PlanRun
 * inputs sidecar (never projected); `secret_blobs` holds sealed ciphertext only.
 */
export async function ensureD1OpenTofuLedgerSchema(
  db: D1Database,
  options: { readonly throughMigrationVersion?: number } = {},
): Promise<void> {
  const throughMigrationVersion =
    options.throughMigrationVersion ??
    D1_OPEN_TOFU_SCHEMA_MIGRATIONS.at(-1)?.version;
  if (
    throughMigrationVersion === undefined ||
    !D1_OPEN_TOFU_SCHEMA_MIGRATIONS.some(
      (migration) => migration.version === throughMigrationVersion,
    )
  ) {
    throw new Error("D1 OpenTofu schema migration ceiling is invalid");
  }
  const statements = [
    `create table if not exists workspaces (
      id text primary key,
      handle text not null,
      record_json text not null,
      created_at text not null,
      updated_at text not null
    )`,
    `create unique index if not exists workspaces_handle_unique
      on workspaces (handle)`,
    `create table if not exists workspace_members (
      id text primary key,
      workspace_id text not null,
      account_id text not null,
      status text not null,
      record_json text not null,
      created_at text not null,
      updated_at text not null
    )`,
    `create unique index if not exists workspace_members_workspace_account_unique
      on workspace_members (workspace_id, account_id)`,
    `create index if not exists workspace_members_workspace_status_idx
      on workspace_members (workspace_id, status)`,
    `create index if not exists workspace_members_account_status_idx
      on workspace_members (account_id, status)`,
    `create table if not exists projects (
      id text primary key,
      workspace_id text not null,
      name text not null,
      slug text not null,
      record_json text not null,
      created_at text not null,
      updated_at text not null
    )`,
    `create unique index if not exists projects_workspace_slug_unique
      on projects (workspace_id, slug)`,
    `create index if not exists projects_workspace_idx
      on projects (workspace_id)`,
    `create table if not exists sources (
      id text primary key,
      space_id text not null,
      status text not null,
      record_json text not null,
      created_at text not null,
      updated_at text not null
    )`,
    `create index if not exists sources_space_idx
      on sources (space_id)`,
    `create index if not exists sources_status_idx
      on sources (status)`,
    `create table if not exists source_snapshots (
      id text primary key,
      source_id text,
      record_json text not null,
      fetched_at text not null
    )`,
    `create index if not exists source_snapshots_source_idx
      on source_snapshots (source_id)`,
    `create table if not exists connections (
      id text primary key,
      space_id text,
      provider text not null,
      status text not null,
      connection_json text not null,
      created_at text not null,
      updated_at text not null
    )`,
    `create index if not exists connections_space_idx
      on connections (space_id)`,
    `create index if not exists connections_provider_idx
      on connections (provider)`,
    `create index if not exists connections_status_idx
      on connections (status)`,
    `create table if not exists secret_blobs (
      id text primary key,
      connection_id text not null,
      space_id text,
      kind text not null,
      ciphertext text not null,
      encrypted_dek text not null,
      nonce text not null,
      aad text not null,
      key_version integer not null,
      created_at text not null,
      rotated_at text,
      blob_json text not null
    )`,
    `create unique index if not exists secret_blobs_connection_idx
      on secret_blobs (connection_id)`,
    `create table if not exists install_configs (
      id text primary key,
      space_id text,
      record_json text not null,
      created_at text not null,
      updated_at text not null
    )`,
    `create index if not exists install_configs_space_idx
      on install_configs (space_id)`,
    `create index if not exists install_configs_space_created_id_idx
      on install_configs (space_id, created_at, id)`,
    `create table if not exists capsules (
      id text primary key,
      space_id text not null,
      project_id text,
      name text not null,
      slug text not null,
      source_id text,
      install_type text not null,
      install_config_id text not null,
      environment text not null,
      current_state_version_id text,
      current_state_generation integer not null default 0,
      current_output_snapshot_id text,
      status text not null,
      record_json text not null,
      created_at text not null,
      updated_at text not null
    )`,
    `drop index if exists capsules_space_name_environment_unique`,
    `drop index if exists installations_space_name_environment_unique`,
    `create unique index if not exists capsules_project_name_environment_active_unique
      on capsules (project_id, name, environment)
      where status != 'destroyed'`,
    `create index if not exists capsules_space_idx
      on capsules (space_id)`,
    `create index if not exists capsules_project_idx
      on capsules (project_id)`,
    `create index if not exists capsules_current_state_version_idx
      on capsules (current_state_version_id)`,
    `create table if not exists capsule_compatibility_reports (
      id text primary key,
      source_id text,
      installation_id text,
      source_snapshot_id text not null,
      level text not null,
      findings_json text not null,
      providers_json text not null,
      resources_json text not null,
      data_sources_json text not null,
      provisioners_json text not null,
      root_module_variables_json text not null default '[]',
      root_module_outputs_json text not null default '[]',
      created_at text not null,
      module_path text
    )`,
    `create index if not exists capsule_compatibility_reports_source_snapshot_idx
      on capsule_compatibility_reports (source_snapshot_id)`,
    `create index if not exists capsule_compatibility_reports_source_idx
      on capsule_compatibility_reports (source_id)`,
    `create index if not exists capsule_compatibility_reports_installation_idx
      on capsule_compatibility_reports (installation_id)`,
    `create index if not exists capsule_compatibility_reports_level_idx
      on capsule_compatibility_reports (level)`,
    `create table if not exists provider_env_binding_sets (
      id text primary key,
      space_id text not null,
      installation_id text not null,
      environment text not null,
      record_json text not null,
      created_at text not null,
      updated_at text not null
    )`,
    `create unique index if not exists provider_env_binding_sets_installation_environment_unique
      on provider_env_binding_sets (installation_id, environment)`,
    `create index if not exists provider_env_binding_sets_installation_idx
      on provider_env_binding_sets (installation_id)`,
    `create table if not exists runs (
      id text primary key,
      run_group_id text,
      space_id text not null,
      source_id text,
      installation_id text,
      environment text,
      type text not null,
      status text not null,
      lease_token text,
      heartbeat_at integer,
      run_json text not null,
      created_at text not null default ""
    )`,
    `create index if not exists runs_space_idx
      on runs (space_id)`,
    `create index if not exists runs_source_idx
      on runs (source_id)`,
    `create index if not exists runs_installation_idx
      on runs (installation_id)`,
    `create index if not exists runs_installation_created_at_idx
      on runs (installation_id, created_at)`,
    `create index if not exists runs_type_idx
      on runs (type)`,
    `create index if not exists runs_created_at_idx
      on runs (created_at)`,
    `create table if not exists runs_inputs (
      plan_run_id text primary key,
      inputs_json text not null
    )`,
    `create table if not exists state_versions (
      id text primary key,
      space_id text not null,
      installation_id text not null,
      environment text not null,
      generation integer not null,
      object_key text not null,
      digest text not null,
      created_by_run_id text not null,
      created_at text not null
    )`,
    `create unique index if not exists state_versions_installation_environment_generation_unique
      on state_versions (installation_id, environment, generation)`,
    `create index if not exists state_versions_installation_idx
      on state_versions (installation_id)`,
    `create table if not exists deployments (
      id text primary key,
      space_id text not null,
      installation_id text not null,
      environment text not null,
      apply_run_id text not null,
      source_snapshot_id text not null,
      dependency_snapshot_id text,
      state_generation integer not null,
      output_snapshot_id text not null,
      outputs_public_json text not null,
      status text not null,
      created_at text not null
    )`,
    `create index if not exists deployments_space_idx
      on deployments (space_id)`,
    `create index if not exists deployments_installation_idx
      on deployments (installation_id)`,
    `create index if not exists deployments_apply_idx
      on deployments (apply_run_id)`,
    `create table if not exists artifacts (
      id text primary key,
      run_id text not null,
      kind text not null,
      object_key text not null,
      digest text not null,
      size_bytes integer not null,
      created_at text not null
    )`,
    `create index if not exists artifacts_run_idx
      on artifacts (run_id)`,
    `create table if not exists runner_profiles (
      id text primary key,
      record_json text not null,
      created_at text not null
    )`,
    `create table if not exists installation_dependencies (
      id text primary key,
      space_id text not null,
      producer_installation_id text not null,
      consumer_installation_id text not null,
      record_json text not null,
      created_at text not null
    )`,
    `create index if not exists installation_dependencies_space_idx
      on installation_dependencies (space_id)`,
    `create index if not exists installation_dependencies_consumer_idx
      on installation_dependencies (consumer_installation_id)`,
    `create index if not exists installation_dependencies_producer_idx
      on installation_dependencies (producer_installation_id)`,
    `create table if not exists dependency_snapshots (
      id text primary key,
      run_id text not null,
      record_json text not null,
      created_at text not null
    )`,
    `create index if not exists dependency_snapshots_run_idx
      on dependency_snapshots (run_id)`,
    `create table if not exists outputs (
      id text primary key,
      space_id text not null,
      installation_id text not null,
      state_generation integer not null,
      record_json text not null,
      created_at text not null
    )`,
    `create index if not exists outputs_installation_idx
      on outputs (installation_id)`,
    `create table if not exists output_shares (
      id text primary key,
      from_space_id text not null,
      to_space_id text not null,
      producer_installation_id text not null,
      status text not null,
      record_json text not null,
      created_at text not null
    )`,
    `create index if not exists output_shares_from_space_idx
      on output_shares (from_space_id)`,
    `create index if not exists output_shares_to_space_idx
      on output_shares (to_space_id)`,
    `create index if not exists output_shares_producer_idx
      on output_shares (producer_installation_id)`,
    `create table if not exists run_groups (
      id text primary key,
      space_id text not null,
      type text not null,
      record_json text not null,
      created_at text not null
    )`,
    `create index if not exists run_groups_space_idx
      on run_groups (space_id)`,
    `create table if not exists audit_events (
      id text primary key,
      space_id text not null,
      actor_id text,
      action text not null,
      target_type text not null,
      target_id text not null,
      run_id text,
      created_at text not null,
      record_json text not null
    )`,
    `create index if not exists audit_events_space_idx
      on audit_events (space_id)`,
    `create index if not exists audit_events_space_target_created_id_idx
      on audit_events (space_id, target_type, target_id, created_at, id)`,
    `create table if not exists credential_mint_events (
      id text primary key,
      run_id text not null,
      space_id text not null,
      installation_id text,
      source_id text,
      connection_id text not null,
      phase text not null,
      record_json text not null,
      created_at text not null
    )`,
    `create index if not exists credential_mint_events_run_idx
      on credential_mint_events (run_id)`,
    `create index if not exists credential_mint_events_space_idx
      on credential_mint_events (space_id)`,
    `create index if not exists credential_mint_events_source_idx
      on credential_mint_events (source_id)`,
    `create table if not exists security_findings (
      id text primary key,
      space_id text not null,
      installation_id text,
      run_id text,
      severity text not null,
      type text not null,
      record_json text not null,
      created_at text not null
    )`,
    `create index if not exists security_findings_space_idx
      on security_findings (space_id)`,
    `create index if not exists security_findings_run_idx
      on security_findings (run_id)`,
    `create index if not exists security_findings_severity_idx
      on security_findings (severity)`,
    `create table if not exists usage_events (
      id text primary key,
      workspace_id text not null,
      capsule_id text,
      run_id text,
      meter_id text,
      resource_family text,
      resource_id text,
      operation text,
      resource_metadata_json text,
      kind text not null,
      quantity real not null,
      usd_micros integer not null,
      source text not null,
      idempotency_key text not null,
      created_at text not null
    )`,
    `create index if not exists usage_events_workspace_idx
      on usage_events (workspace_id)`,
    `create index if not exists usage_events_run_idx
      on usage_events (run_id)`,
    `create unique index if not exists usage_events_idempotency_key_unique
      on usage_events (idempotency_key)`,
    `create table if not exists public_host_reservations (
      hostname text primary key,
      owner_user_id text not null,
      workspace_id text not null,
      installation_id text not null,
      installation_name text not null,
      allocation_kind text not null,
      status text not null,
      reserved_at text not null,
      updated_at text not null,
      released_at text
    )`,
    `create index if not exists public_host_reservations_workspace_idx
      on public_host_reservations (workspace_id)`,
    `create index if not exists public_host_reservations_owner_kind_idx
      on public_host_reservations (owner_user_id, allocation_kind, status)`,
    `create index if not exists public_host_reservations_installation_idx
      on public_host_reservations (installation_id)`,
    `create index if not exists public_host_reservations_status_idx
      on public_host_reservations (status)`,
    `create table if not exists backups (
      id text primary key,
      space_id text not null,
      installation_id text,
      environment text,
      created_by_run_id text,
      record_json text not null,
      created_at text not null
    )`,
    `create index if not exists backups_space_idx
      on backups (space_id)`,
    `create index if not exists backups_installation_idx
      on backups (installation_id)`,
    ...(throughMigrationVersion >= 74 ? D1_BACKUP_OWNER_INDEX_STATEMENTS : []),
    // Runtime declaration layer. Values are non-secret declaration documents
    // and resolved public output inputs; credentials remain references only.
    `create table if not exists interfaces (
      id text primary key,
      workspace_id text not null,
      owner_kind text not null,
      owner_id text not null,
      name text not null,
      interface_type text not null,
      phase text not null,
      generation integer not null,
      resolved_revision integer not null,
      oauth_resource_uri text,
      record_json text not null,
      created_at text not null,
      updated_at text not null
    )`,
    `create unique index if not exists interfaces_active_name_unique
      on interfaces (workspace_id, owner_kind, owner_id, name)
      where phase <> 'Retired'`,
    `create index if not exists interfaces_workspace_type_phase_idx
      on interfaces (workspace_id, interface_type, phase)`,
    ...(throughMigrationVersion >= 58
      ? [D1_INTERFACE_AUTHORIZATION_INDEX_STATEMENTS[0]]
      : []),
    `create unique index if not exists interfaces_oauth_resource_claim_unique
      on interfaces (workspace_id, owner_kind, owner_id, oauth_resource_uri)
      where oauth_resource_uri is not null`,
    `create table if not exists interface_bindings (
      id text primary key,
      workspace_id text not null,
      interface_id text not null,
      subject_kind text not null,
      subject_id text not null,
      phase text not null,
      generation integer not null,
      record_json text not null,
      created_at text not null,
      updated_at text not null
    )`,
    `create unique index if not exists interface_bindings_active_subject_unique
      on interface_bindings (interface_id, subject_kind, subject_id)
      where phase <> 'Revoked'`,
    `create index if not exists interface_bindings_interface_idx
      on interface_bindings (interface_id)`,
    `create index if not exists interface_bindings_workspace_subject_idx
      on interface_bindings (workspace_id, subject_kind, subject_id)`,
    ...(throughMigrationVersion >= 58
      ? [D1_INTERFACE_AUTHORIZATION_INDEX_STATEMENTS[1]]
      : []),
  ];
  const tableStatements = statements.filter((sql) => !isD1IndexStatement(sql));
  const indexStatements = statements.filter((sql) => isD1IndexStatement(sql));
  // One `sqlite_master` read answers every "does this object already exist?"
  // question the pass would otherwise ask one no-op DDL round trip at a time,
  // and one ledger read replaces the per-migration `where version = ?` probe.
  // An already-converged database therefore issues no statement at all.
  const objects = await readD1SchemaObjects(db);
  const ledger = await readD1SchemaMigrationLedgerRows(db, objects);
  await validateD1SchemaMigrationLedgerRows(ledger);
  // Guarded table renames run BEFORE the final-name `create table if not exists`
  // ensure-DDL so a rename (e.g. spaces -> workspaces) renames the existing
  // populated table instead of colliding with a freshly-created empty
  // final-name table. Each entry no-ops unless its source exists and its target
  // does not, so the pass converges identically on fresh, existing, and
  // already-renamed databases. (Empty until the 17-noun rename populates it.)
  const renamed = await applyD1PreCreateRenames(db, objects);
  const pendingTableStatements = pendingD1SchemaStatements(
    tableStatements,
    objects,
  );
  await runD1SchemaStatementGroups(db, pendingTableStatements);
  const migrated = await migrateD1OpenTofuLedgerSchema(
    db,
    throughMigrationVersion,
    objects,
    ledger,
  );
  // The migration chain creates, drops, and rebuilds objects, so the index tail
  // re-reads the inventory — but only when this pass actually wrote something.
  // A converged database keeps the snapshot it started with.
  const indexObjects =
    renamed || pendingTableStatements.length > 0 || migrated
      ? await readD1SchemaObjects(db)
      : objects;
  const serviceFormIndexStatements = indexObjects.tables.has(
    "service_form_definitions",
  )
    ? (await d1ServiceFormRegistryReplayStatements(db, indexObjects)).filter(
        (sql) => isD1IndexStatement(sql),
      )
    : [];
  const hasRestoreSafeServiceFormUnique =
    d1ServiceFormDefinitionSqlHasInlineUnique(
      indexObjects.tableSql.get("service_form_definitions"),
    );
  const bootstrapIndexStatements = indexStatements.filter(
    (sql) =>
      !(
        hasRestoreSafeServiceFormUnique &&
        /^create\s+unique\s+index\s+(?:if\s+not\s+exists\s+)?service_form_definitions_ref_package_unique\b/iu.test(
          sql.trimStart(),
        )
      ),
  );
  await runD1SchemaStatementGroups(
    db,
    pendingD1SchemaStatements(
      [...bootstrapIndexStatements, ...serviceFormIndexStatements],
      indexObjects,
    ),
  );
}

/**
 * Final-name table renames applied before the ensure-DDL in
 * {@link ensureD1OpenTofuLedgerSchema}. P4 17-noun rename: a pre-existing
 * (populated) ledger table is renamed to its final name BEFORE the
 * `create table if not exists <final>` ensure-DDL would otherwise create an
 * empty final-name table beside it. Guarded so the pass is a no-op on fresh
 * databases (no source table) and on already-renamed databases (target exists).
 * Column-level renames + the project_id add + value-translation + record_json
 * blob-key rewrites are then applied by the versioned migration
 * `d1_opentofu_workspace_capsule_rename` (version 17).
 */
const D1_OPEN_TOFU_PRE_CREATE_RENAMES: readonly {
  readonly from: string;
  readonly to: string;
}[] = [
  { from: "spaces", to: "workspaces" },
  { from: "installations", to: "capsules" },
  { from: "state_snapshots", to: "state_versions" },
  { from: "output_snapshots", to: "outputs" },
];

async function applyD1PreCreateRenames(
  db: D1Database,
  objects: D1SchemaObjects,
): Promise<boolean> {
  return await applyD1GuardedTableRenames(
    db,
    D1_OPEN_TOFU_PRE_CREATE_RENAMES,
    objects,
  );
}

/**
 * Applies each `{ from, to }` table rename only when `from` exists and `to` does
 * not, making the pass an idempotent no-op on fresh and already-renamed
 * databases. Exported for boot-convergence tests.
 */
export async function applyD1GuardedTableRenames(
  db: D1Database,
  renames: readonly { readonly from: string; readonly to: string }[],
  objects?: D1SchemaObjects,
): Promise<boolean> {
  const exists = (table: string): Promise<boolean> =>
    objects
      ? Promise.resolve(objects.tables.has(table))
      : d1TableExists(db, table);
  let renamed = false;
  for (const { from, to } of renames) {
    if ((await exists(from)) && !(await exists(to))) {
      await db.prepare(`alter table ${from} rename to ${to}`).run();
      objects?.renameTable(from, to);
      renamed = true;
    }
  }
  return renamed;
}

/** @returns whether the chain wrote anything, so the caller can reuse its inventory. */
async function migrateD1OpenTofuLedgerSchema(
  db: D1Database,
  throughMigrationVersion: number,
  objects: D1SchemaObjects,
  ledger: readonly D1SchemaMigrationRow[],
): Promise<boolean> {
  const createdLedger = !objects.tables.has("schema_migrations");
  await ensureD1SchemaMigrationLedger(db, objects);
  // A legacy/empty database can acquire the fence before this ledger exists.
  // Cover the newly created table before the migration chain yields. An absent
  // out-of-band fence table means no fence was ever acquired and there is
  // nothing to repair, which the inventory already answers without a read.
  const repairedGuards = objects.tables.has(CONTROL_D1_MAINTENANCE_TABLE);
  if (repairedGuards) await repairControlD1MaintenanceGuards(db);
  const applied = new Map(ledger.map((row) => [row.version, row] as const));
  const pending = D1_OPEN_TOFU_SCHEMA_MIGRATIONS.filter(
    (migration) =>
      migration.version <= throughMigrationVersion &&
      !applied.has(migration.version),
  );
  if (pending.length > 0) {
    await prepareRetiredD1HostMigrationReplaySchema(db, applied);
    await prepareRetiredD1WorkspaceOutputSyncMigration(db, applied);
  }
  for (const migration of pending) {
    await applyD1OpenTofuSchemaMigration(db, migration);
  }
  return createdLedger || repairedGuards || pending.length > 0;
}

/**
 * Historical D1 migrations before v66 assume the four Resource projection
 * tables were supplied by request-time bootstrap. Recreate that precondition
 * only while replaying the immutable lineage; v66 removes the empty scaffold
 * in the same migration chain. Once v66 is recorded, startup never recreates
 * the retired schema.
 */
async function prepareRetiredD1HostMigrationReplaySchema(
  db: D1Database,
  applied: ReadonlyMap<number, D1SchemaMigrationRow>,
): Promise<void> {
  if (applied.has(66)) return;

  const newlyCreatedTables = new Set<string>();
  const statements: string[] = [];
  for (const replay of D1_RETIRED_RESOURCE_MIGRATION_REPLAY_TABLES) {
    if (await d1TableExists(db, replay.table)) continue;
    newlyCreatedTables.add(replay.table);
    statements.push(...replay.statements);
  }
  if (statements.length === 0) return;

  const prepared = statements.map((sql) => db.prepare(sql));
  const fence = await activeControlD1MaintenanceFence(db);
  if (!fence) {
    await runD1AtomicStatements(db, prepared);
    return;
  }
  await runD1AtomicStatements(
    db,
    await wrapControlD1MaintenanceMigrationBatch(db, fence, prepared, {
      newlyCreatedTables,
    }),
  );
}

/**
 * Migration 26 is immutable history and originally backfilled a table created
 * by the then-current bootstrap schema. The table is no longer part of the
 * current schema, so a fresh database needs this transient compatibility table
 * only while replaying migration 26; migration 27 removes it immediately.
 */
async function prepareRetiredD1WorkspaceOutputSyncMigration(
  db: D1Database,
  applied: ReadonlyMap<number, D1SchemaMigrationRow>,
): Promise<void> {
  if (applied.has(26) || (await d1TableExists(db, "workspace_output_sync"))) {
    return;
  }
  const create = db.prepare(
    `create table workspace_output_sync (
        workspace_id text primary key,
        enabled integer not null default 1,
        output_revision integer not null default 0,
        reconciled_revision integer not null default 0,
        active_run_group_id text,
        consecutive_passes integer not null default 0,
        updated_at text not null
      )`,
  );
  const fence = await activeControlD1MaintenanceFence(db);
  if (!fence) {
    await create.run();
    return;
  }
  await runD1AtomicStatements(
    db,
    await wrapControlD1MaintenanceMigrationBatch(db, fence, [create], {
      newlyCreatedTables: new Set(["workspace_output_sync"]),
    }),
  );
}

function isD1IndexStatement(sql: string): boolean {
  const normalized = sql.trimStart().toLowerCase();
  return (
    normalized.startsWith("create index") ||
    normalized.startsWith("create unique index")
  );
}

type D1OpenTofuSchemaMigration = {
  readonly version: number;
  readonly name: string;
  readonly checksumSource: string | (() => string);
  readonly apply: (db: D1Database) => Promise<void>;
  /**
   * Destructive migrations expose their complete statement set before any
   * write. The migration runner appends the ledger INSERT and submits the
   * whole set through one D1 batch transaction.
   */
  readonly atomicStatements?: (db: D1Database) => Promise<readonly string[]>;
  readonly atomicPreparedStatements?: (
    db: D1Database,
  ) => Promise<readonly D1PreparedStatement[]>;
  readonly permanentlyDroppedTables?: readonly string[];
};

const D1_PRIVATE_RUN_FILE_STATEMENTS = [
  `create table private_run_file_pointers (
    workspace_id text not null,
    capsule_id text not null,
    environment text not null,
    slot text not null check (length(trim(slot)) > 0),
    version integer not null check (typeof(version) = 'integer' and version > 0),
    digest text not null check (length(digest) = 71 and substr(digest, 1, 7) = 'sha256:' and substr(digest, 8) not glob '*[^0-9a-f]*'),
    blob_id text not null check (length(trim(blob_id)) > 0),
    latest_commit_id text not null check (length(trim(latest_commit_id)) > 0),
    primary key (workspace_id, capsule_id, environment, slot)
  )`,
  `create table private_run_file_receipts (
    workspace_id text not null,
    capsule_id text not null,
    environment text not null,
    slot text not null check (length(trim(slot)) > 0),
    commit_id text not null check (length(trim(commit_id)) > 0),
    expected_version integer not null check (typeof(expected_version) = 'integer' and expected_version >= 0),
    version integer not null check (typeof(version) = 'integer' and version = expected_version + 1),
    digest text not null check (length(digest) = 71 and substr(digest, 1, 7) = 'sha256:' and substr(digest, 8) not glob '*[^0-9a-f]*'),
    blob_id text not null check (length(trim(blob_id)) > 0),
    primary key (workspace_id, capsule_id, environment, slot, commit_id)
  )`,
] as const;

const D1_SCHEDULED_SWEEP_CURSOR_STATEMENTS = [
  `create table scheduled_sweep_cursors (
    lane text primary key check (lane in ('workspaces', 'active_capsules', 'recoverable_runs')),
    generation integer not null default 0 check (typeof(generation) = 'integer' and generation >= 0),
    cursor_created_at text,
    cursor_id text,
    upper_created_at text,
    upper_id text,
    check ((cursor_created_at is null) = (cursor_id is null)),
    check ((upper_created_at is null) = (upper_id is null))
  )`,
  `insert into scheduled_sweep_cursors (lane, generation)
   values ('workspaces', 0), ('active_capsules', 0), ('recoverable_runs', 0)`,
] as const;

const D1_WORKSPACE_BILLING_BINDING_STATEMENTS = [
  `create table workspace_billing_intents (
    workspace_id text primary key,
    intent_id text not null,
    billing_authority text not null,
    workspace_ref text not null,
    record_json text not null,
    created_at text not null
  )`,
  `create unique index workspace_billing_intents_intent_unique on workspace_billing_intents (intent_id)`,
  `create unique index workspace_billing_intents_authority_ref_unique on workspace_billing_intents (billing_authority, workspace_ref)`,
  `create table workspace_billing_bindings (
    workspace_id text primary key,
    intent_id text not null,
    billing_authority text not null,
    workspace_ref text not null,
    organization_ref text not null,
    record_json text not null,
    bound_at text not null
  )`,
  `create unique index workspace_billing_bindings_intent_unique on workspace_billing_bindings (intent_id)`,
  `create unique index workspace_billing_bindings_authority_ref_unique on workspace_billing_bindings (billing_authority, workspace_ref)`,
  `create unique index workspace_billing_bindings_authority_org_unique on workspace_billing_bindings (billing_authority, organization_ref)`,
] as const;

const D1_IDENTITY_RECONCILIATION_STATEMENTS = [
  `create table if not exists identity_reconciliation_operations (
    operation_id text primary key,
    kind text not null,
    immutable_key text not null,
    revision integer not null,
    status text not null,
    mutation_id text not null,
    record_json text not null,
    created_at text not null,
    updated_at text not null
  )`,
  `create unique index if not exists identity_reconciliation_operations_mutation_unique on identity_reconciliation_operations (mutation_id)`,
  `create table if not exists identity_reconciliation_events (
    operation_id text not null,
    revision integer not null,
    mutation_id text not null,
    record_json text not null,
    recorded_at text not null,
    primary key (operation_id, revision)
  )`,
  `create unique index if not exists identity_reconciliation_events_mutation_unique on identity_reconciliation_events (mutation_id)`,
] as const;

// Separate forward declaration: migration 9's historical index array is immutable.
const D1_BACKUP_OWNER_INDEX_STATEMENTS = [
  `create index if not exists backups_created_by_run_id_idx on backups(created_by_run_id)`,
  `create index if not exists backups_legacy_created_by_run_text_idx on backups((cast((case when json_valid(record_json) = 1 then json_extract(record_json, '$.createdByRunId') else null end) as text)))`,
] as const;

const D1_WORKSPACE_FINANCIAL_SOURCE_STATEMENTS = [
  "create table if not exists workspace_financial_sources (\n workspace_id text primary key, source_ref text not null, incarnation text not null,\n registration_json text not null, enrollment_json text not null, identity_json text not null,\n permission_sequence integer not null default 0 check(permission_sequence between 0 and 9007199254740991),\n last_event_ref text, management_state text not null, closed integer not null default 0 check(closed in (0,1)),\n materialized_sequence integer not null default 0 check(materialized_sequence between 0 and permission_sequence),\n materialized_digest text not null, enrolled_at text not null\n)",
  "create unique index if not exists workspace_financial_sources_source_ref_unique on workspace_financial_sources(source_ref)",
  "create table if not exists workspace_financial_events (\n event_ref text primary key, workspace_id text not null, source_ref text not null, incarnation text not null,\n sequence integer not null check(sequence between 1 and 9007199254740991), previous_event_ref text,\n kind text not null, payload_json text not null, closed integer not null check(closed in (0,1)), recorded_at text not null\n)",
  "create unique index if not exists workspace_financial_events_workspace_sequence_unique on workspace_financial_events(workspace_id,sequence)",
  "create table if not exists workspace_financial_materializations (\n event_ref text primary key, source_ref text not null, incarnation text not null, sequence integer not null,\n previous_digest text not null, digest text not null, expected_head_json text not null, record_json text not null\n)",
  "create table if not exists workspace_financial_receipts (\n event_ref text not null, receiver_ref text not null, target_ref text not null, record_json text not null,\n primary key(event_ref,receiver_ref)\n)",
  "create trigger if not exists workspace_financial_events_update_immutable before update on workspace_financial_events begin select raise(abort,'Immutable financial source custody'); end",
  "create trigger if not exists workspace_financial_events_delete_immutable before delete on workspace_financial_events begin select raise(abort,'Immutable financial source custody'); end",
  "create trigger if not exists workspace_financial_materializations_update_immutable before update on workspace_financial_materializations begin select raise(abort,'Immutable financial source custody'); end",
  "create trigger if not exists workspace_financial_materializations_delete_immutable before delete on workspace_financial_materializations begin select raise(abort,'Immutable financial source custody'); end",
  "create trigger if not exists workspace_financial_receipts_update_immutable before update on workspace_financial_receipts begin select raise(abort,'Immutable financial source custody'); end",
  "create trigger if not exists workspace_financial_receipts_delete_immutable before delete on workspace_financial_receipts begin select raise(abort,'Immutable financial source custody'); end",
  "create trigger if not exists workspace_financial_materializations_progress after insert on workspace_financial_materializations begin\n select case when not exists(select 1 from workspace_financial_events e join workspace_financial_sources h on h.workspace_id=e.workspace_id\n where e.event_ref=NEW.event_ref and e.source_ref=NEW.source_ref and e.incarnation=NEW.incarnation and e.sequence=NEW.sequence\n and h.materialized_sequence=NEW.sequence-1 and h.materialized_digest=NEW.previous_digest\n and h.permission_sequence=json_extract(NEW.expected_head_json,'$.permissionSequence') and h.closed=json_extract(NEW.expected_head_json,'$.closed') and h.last_event_ref is json_extract(NEW.expected_head_json,'$.lastEventRef') and h.management_state=json_extract(NEW.expected_head_json,'$.managementState')\n and (NEW.sequence=1 and e.previous_event_ref is null or exists(select 1 from workspace_financial_materializations prior\n where prior.event_ref=e.previous_event_ref and prior.sequence=NEW.sequence-1 and prior.source_ref=NEW.source_ref and prior.incarnation=NEW.incarnation and prior.digest=NEW.previous_digest))) then raise(abort,'Financial materialization predecessor conflict') end;\n update workspace_financial_sources set materialized_sequence=NEW.sequence,materialized_digest=NEW.digest where workspace_id=(select workspace_id from workspace_financial_events where event_ref=NEW.event_ref);\n end",
  "create trigger if not exists workspaces_financial_source_insert after insert on workspaces begin\n \n select case when exists(select 1 from workspace_financial_sources where workspace_id=NEW.id) then raise(abort,'Financial source is permanently closed') end;\n insert into workspace_financial_events(event_ref,workspace_id,source_ref,incarnation,sequence,previous_event_ref,kind,payload_json,closed,recorded_at)\n select source_ref || '/event/' || (permission_sequence+1),workspace_id,source_ref,incarnation,permission_sequence+1,last_event_ref,'workspace-update',\n json_object('before',json('null'),'after',json(json_object('record_json',json(NEW.record_json),'id',NEW.id,'handle',NEW.handle,'created_at',NEW.created_at,'updated_at',NEW.updated_at,'management_state',NEW.management_state,'management_epoch',NEW.management_epoch,'personal_bootstrap_owner_id',NEW.personal_bootstrap_owner_id))),0,strftime('%Y-%m-%dT%H:%M:%fZ','now') from workspace_financial_sources where workspace_id=NEW.id and closed=0 and 1;\n update workspace_financial_sources set permission_sequence=permission_sequence+1,last_event_ref=source_ref || '/event/' || (permission_sequence+1),closed=0,management_state=NEW.management_state\n where workspace_id=NEW.id and closed=0 and 1;\n end",
  "create trigger if not exists workspaces_financial_source_update before update on workspaces begin\n select case when NEW.id is not OLD.id and exists(select 1 from workspace_financial_sources where workspace_id in (OLD.id,NEW.id)) then raise(abort,'Financial Workspace identity relocation refused') end;\n select case when exists(select 1 from workspace_financial_sources where workspace_id=NEW.id and closed=1) then raise(abort,'Financial source is permanently closed') end;\n insert into workspace_financial_events(event_ref,workspace_id,source_ref,incarnation,sequence,previous_event_ref,kind,payload_json,closed,recorded_at)\n select source_ref || '/event/' || (permission_sequence+1),workspace_id,source_ref,incarnation,permission_sequence+1,last_event_ref,case when OLD.management_state is not NEW.management_state or OLD.management_epoch is not NEW.management_epoch then 'management-update' else 'workspace-update' end,\n json_object('before',json(json_object('record_json',json(OLD.record_json),'id',OLD.id,'handle',OLD.handle,'created_at',OLD.created_at,'updated_at',OLD.updated_at,'management_state',OLD.management_state,'management_epoch',OLD.management_epoch,'personal_bootstrap_owner_id',OLD.personal_bootstrap_owner_id)),'after',json(json_object('record_json',json(NEW.record_json),'id',NEW.id,'handle',NEW.handle,'created_at',NEW.created_at,'updated_at',NEW.updated_at,'management_state',NEW.management_state,'management_epoch',NEW.management_epoch,'personal_bootstrap_owner_id',NEW.personal_bootstrap_owner_id))),0,strftime('%Y-%m-%dT%H:%M:%fZ','now') from workspace_financial_sources where workspace_id=NEW.id and closed=0 and (OLD.record_json is not NEW.record_json or OLD.id is not NEW.id or OLD.handle is not NEW.handle or OLD.management_state is not NEW.management_state or OLD.management_epoch is not NEW.management_epoch or OLD.personal_bootstrap_owner_id is not NEW.personal_bootstrap_owner_id or OLD.created_at is not NEW.created_at or OLD.updated_at is not NEW.updated_at);\n update workspace_financial_sources set permission_sequence=permission_sequence+1,last_event_ref=source_ref || '/event/' || (permission_sequence+1),closed=0,management_state=NEW.management_state\n where workspace_id=NEW.id and closed=0 and (OLD.record_json is not NEW.record_json or OLD.id is not NEW.id or OLD.handle is not NEW.handle or OLD.management_state is not NEW.management_state or OLD.management_epoch is not NEW.management_epoch or OLD.personal_bootstrap_owner_id is not NEW.personal_bootstrap_owner_id or OLD.created_at is not NEW.created_at or OLD.updated_at is not NEW.updated_at);\n end",
  "create trigger if not exists workspaces_financial_source_delete before delete on workspaces begin\n \n select case when exists(select 1 from workspace_financial_sources where workspace_id=OLD.id and closed=1) then raise(abort,'Financial source is permanently closed') end;\n insert into workspace_financial_events(event_ref,workspace_id,source_ref,incarnation,sequence,previous_event_ref,kind,payload_json,closed,recorded_at)\n select source_ref || '/event/' || (permission_sequence+1),workspace_id,source_ref,incarnation,permission_sequence+1,last_event_ref,'workspace-delete',\n json_object('before',json(json_object('record_json',json(OLD.record_json),'id',OLD.id,'handle',OLD.handle,'created_at',OLD.created_at,'updated_at',OLD.updated_at,'management_state',OLD.management_state,'management_epoch',OLD.management_epoch,'personal_bootstrap_owner_id',OLD.personal_bootstrap_owner_id)),'after',json('null')),1,strftime('%Y-%m-%dT%H:%M:%fZ','now') from workspace_financial_sources where workspace_id=OLD.id and closed=0 and 1;\n update workspace_financial_sources set permission_sequence=permission_sequence+1,last_event_ref=source_ref || '/event/' || (permission_sequence+1),closed=1,management_state=management_state\n where workspace_id=OLD.id and closed=0 and 1;\n end",
  "create trigger if not exists workspace_members_financial_source_insert after insert on workspace_members begin\n \n select case when exists(select 1 from workspace_financial_sources where workspace_id=NEW.workspace_id and closed=1) then raise(abort,'Financial source is permanently closed') end;\n insert into workspace_financial_events(event_ref,workspace_id,source_ref,incarnation,sequence,previous_event_ref,kind,payload_json,closed,recorded_at)\n select source_ref || '/event/' || (permission_sequence+1),workspace_id,source_ref,incarnation,permission_sequence+1,last_event_ref,'member-insert',\n json_object('before',json('null'),'after',json(json_object('id',NEW.id,'workspace_id',NEW.workspace_id,'account_id',NEW.account_id,'status',NEW.status,'record_json',json(NEW.record_json),'created_at',NEW.created_at,'updated_at',NEW.updated_at))),0,strftime('%Y-%m-%dT%H:%M:%fZ','now') from workspace_financial_sources where workspace_id=NEW.workspace_id and closed=0 and 1;\n update workspace_financial_sources set permission_sequence=permission_sequence+1,last_event_ref=source_ref || '/event/' || (permission_sequence+1),closed=0,management_state=management_state\n where workspace_id=NEW.workspace_id and closed=0 and 1;\n end",
  "create trigger if not exists workspace_members_financial_source_update before update on workspace_members begin\n select case when NEW.workspace_id is not OLD.workspace_id and exists(select 1 from workspace_financial_sources where workspace_id in (OLD.workspace_id,NEW.workspace_id)) then raise(abort,'Financial member identity relocation refused') end;\n select case when exists(select 1 from workspace_financial_sources where workspace_id=NEW.workspace_id and closed=1) then raise(abort,'Financial source is permanently closed') end;\n insert into workspace_financial_events(event_ref,workspace_id,source_ref,incarnation,sequence,previous_event_ref,kind,payload_json,closed,recorded_at)\n select source_ref || '/event/' || (permission_sequence+1),workspace_id,source_ref,incarnation,permission_sequence+1,last_event_ref,'member-update',\n json_object('before',json(json_object('id',OLD.id,'workspace_id',OLD.workspace_id,'account_id',OLD.account_id,'status',OLD.status,'record_json',json(OLD.record_json),'created_at',OLD.created_at,'updated_at',OLD.updated_at)),'after',json(json_object('id',NEW.id,'workspace_id',NEW.workspace_id,'account_id',NEW.account_id,'status',NEW.status,'record_json',json(NEW.record_json),'created_at',NEW.created_at,'updated_at',NEW.updated_at))),0,strftime('%Y-%m-%dT%H:%M:%fZ','now') from workspace_financial_sources where workspace_id=NEW.workspace_id and closed=0 and (OLD.record_json is not NEW.record_json or OLD.workspace_id is not NEW.workspace_id or OLD.account_id is not NEW.account_id or OLD.status is not NEW.status or OLD.id is not NEW.id or OLD.created_at is not NEW.created_at or OLD.updated_at is not NEW.updated_at);\n update workspace_financial_sources set permission_sequence=permission_sequence+1,last_event_ref=source_ref || '/event/' || (permission_sequence+1),closed=0,management_state=management_state\n where workspace_id=NEW.workspace_id and closed=0 and (OLD.record_json is not NEW.record_json or OLD.workspace_id is not NEW.workspace_id or OLD.account_id is not NEW.account_id or OLD.status is not NEW.status or OLD.id is not NEW.id or OLD.created_at is not NEW.created_at or OLD.updated_at is not NEW.updated_at);\n end",
  "create trigger if not exists workspace_members_financial_source_delete before delete on workspace_members begin\n \n select case when 0 then raise(abort,'Financial source is permanently closed') end;\n insert into workspace_financial_events(event_ref,workspace_id,source_ref,incarnation,sequence,previous_event_ref,kind,payload_json,closed,recorded_at)\n select source_ref || '/event/' || (permission_sequence+1),workspace_id,source_ref,incarnation,permission_sequence+1,last_event_ref,'member-delete',\n json_object('before',json(json_object('id',OLD.id,'workspace_id',OLD.workspace_id,'account_id',OLD.account_id,'status',OLD.status,'record_json',json(OLD.record_json),'created_at',OLD.created_at,'updated_at',OLD.updated_at)),'after',json('null')),0,strftime('%Y-%m-%dT%H:%M:%fZ','now') from workspace_financial_sources where workspace_id=OLD.workspace_id and closed=0 and 1;\n update workspace_financial_sources set permission_sequence=permission_sequence+1,last_event_ref=source_ref || '/event/' || (permission_sequence+1),closed=0,management_state=management_state\n where workspace_id=OLD.workspace_id and closed=0 and 1;\n end",
  "create trigger if not exists workspace_billing_bindings_financial_source_update before update on workspace_billing_bindings when exists(select 1 from workspace_financial_sources where workspace_id=OLD.workspace_id) begin select raise(abort,'Enrolled financial binding is immutable'); end",
  "create trigger if not exists workspace_billing_bindings_financial_source_delete before delete on workspace_billing_bindings when exists(select 1 from workspace_financial_sources where workspace_id=OLD.workspace_id) begin select raise(abort,'Enrolled financial binding is immutable'); end",
  "create trigger if not exists workspace_financial_sources_delete_retained before delete on workspace_financial_sources begin select raise(abort,'Financial source tombstone is retained'); end",
  "create trigger if not exists workspace_financial_sources_update_guard before update on workspace_financial_sources begin\n select case when NEW.workspace_id is not OLD.workspace_id or NEW.source_ref is not OLD.source_ref or NEW.incarnation is not OLD.incarnation\n or NEW.registration_json is not OLD.registration_json or NEW.enrollment_json is not OLD.enrollment_json or NEW.identity_json is not OLD.identity_json or NEW.enrolled_at is not OLD.enrolled_at or OLD.closed=1 and NEW.closed<>1\n then raise(abort,'Immutable financial source identity') end;\n select case when NEW.permission_sequence<>OLD.permission_sequence and (NEW.permission_sequence<>OLD.permission_sequence+1 or NEW.materialized_sequence<>OLD.materialized_sequence or NEW.materialized_digest<>OLD.materialized_digest\n or not exists(select 1 from workspace_financial_events e where e.event_ref=NEW.last_event_ref and e.workspace_id=OLD.workspace_id and e.sequence=NEW.permission_sequence and e.source_ref=OLD.source_ref and e.incarnation=OLD.incarnation and e.previous_event_ref is OLD.last_event_ref and e.closed=NEW.closed))\n then raise(abort,'Noncontiguous financial source event') end;\n select case when NEW.permission_sequence=OLD.permission_sequence and (NEW.last_event_ref is not OLD.last_event_ref or NEW.closed<>OLD.closed or NEW.management_state<>OLD.management_state)\n then raise(abort,'Financial source mutation needs raw event') end;\n select case when NEW.materialized_sequence<>OLD.materialized_sequence and (NEW.materialized_sequence<>OLD.materialized_sequence+1 or NEW.permission_sequence<>OLD.permission_sequence\n or not exists(select 1 from workspace_financial_materializations m join workspace_financial_events e on e.event_ref=m.event_ref where e.workspace_id=OLD.workspace_id and m.sequence=NEW.materialized_sequence and m.digest=NEW.materialized_digest and m.previous_digest=OLD.materialized_digest))\n then raise(abort,'Noncontiguous financial materialization') end;\n select case when NEW.materialized_sequence=OLD.materialized_sequence and NEW.materialized_digest<>OLD.materialized_digest then raise(abort,'Financial digest rewrite refused') end;\n end"
] as const;

async function assertWorkspaceFinancialD1Triggers(db:D1Database):Promise<void>{
  const expected=D1_WORKSPACE_FINANCIAL_SOURCE_STATEMENTS.filter(statement=>statement.startsWith("create trigger "));
  const names=expected.map(statement=>/^create trigger (?:if not exists )?(\w+)/u.exec(statement)![1]!);
  const result=await db.prepare(`select name,sql from sqlite_master where type='trigger' and name in (${names.map(()=>"?").join(",")})`).bind(...names).all<{readonly name:string;readonly sql:string}>();
  if(result.results?.length!==expected.length||expected.some((statement,index)=>normalizedD1IndexSql((result.results!.find(row=>row.name===names[index])?.sql??"").replace(/create trigger if not exists /iu,"create trigger "))!==normalizedD1IndexSql(statement.replace("create trigger if not exists ","create trigger "))))
    throw new Error("D1 Workspace financial source trigger qualification failed");
}

const D1_OPEN_TOFU_SCHEMA_MIGRATIONS = [
  {
    version: 1,
    name: "d1_opentofu_connections_and_secret_blobs_shape",
    checksumSource: `
connections.space_id nullable
connections record_json -> provider + connection_json
secret_blobs blob_json compatibility shape -> canonical secret_blobs columns
`,
    async apply(db) {
      await ensureD1Column(db, "connections", "space_id", "text");
      await rebuildConnectionsTableIfNeeded(db);
      await migrateD1ConnectionsJsonShape(db);
      await migrateD1SecretBlobsShape(db);
    },
  },
  {
    version: 2,
    name: "d1_opentofu_installations_output_snapshot_pointer",
    checksumSource: `
installations.current_output_snapshot_id nullable output snapshot pointer
`,
    async apply(db) {
      // P4: on a fresh post-rename DB the ledger table is created as `capsules`
      // (already carrying current_output_snapshot_id), so the legacy
      // `installations` table is absent — skip rather than ALTER a missing table.
      // (checksumSource is unchanged so already-migrated ledgers stay stable.)
      if (!(await d1TableExists(db, "installations"))) return;
      await ensureD1Column(
        db,
        "installations",
        "current_output_snapshot_id",
        "text",
      );
    },
  },
  {
    version: 3,
    name: "d1_opentofu_runs_projection_columns",
    checksumSource: `
runs.source_id nullable
runs.installation_id nullable
runs.environment nullable
runs.lease_token nullable
runs.heartbeat_at integer nullable
legacy source_sync rows backfill source_id from run_json.sourceId or installation_id and clear installation_id
`,
    async apply(db) {
      await ensureD1Column(db, "runs", "source_id", "text");
      await ensureD1Column(db, "runs", "installation_id", "text");
      await ensureD1Column(db, "runs", "environment", "text");
      await ensureD1Column(db, "runs", "lease_token", "text");
      await ensureD1Column(db, "runs", "heartbeat_at", "integer");
      await rebuildRunsTableIfNeeded(db);
      await backfillD1SourceScopedRuns(db);
    },
  },
  {
    version: 4,
    name: "d1_opentofu_credential_mint_source_scope",
    checksumSource: `
credential_mint_events.source_id nullable source-scoped git mint audit pointer
`,
    async apply(db) {
      await ensureD1Column(db, "credential_mint_events", "source_id", "text");
    },
  },
  {
    version: 6,
    name: "d1_opentofu_backups_installation_run_projection",
    checksumSource: `
backups.installation_id nullable
backups.environment nullable
backups.created_by_run_id nullable Run pointer
`,
    async apply(db) {
      await ensureD1Column(db, "backups", "installation_id", "text");
      await ensureD1Column(db, "backups", "environment", "text");
      await ensureD1Column(db, "backups", "created_by_run_id", "text");
    },
  },
  {
    version: 7,
    name: "d1_opentofu_provider_catalog_table",
    checksumSource: `
provider_templates renamed to provider_catalog
provider catalog indexes renamed to provider_catalog_*
`,
    async apply(db) {
      await ensureD1ProviderCatalogTable(db);
    },
  },
  {
    version: 8,
    name: "d1_opentofu_provider_materialization_values",
    checksumSource: () => `
	provider_catalog.primary_materialization uses oauth/secret only
	provider_envs.materialization uses oauth/secret only
	global provider_envs rows are removed in OSS
${D1_PROVIDER_MATERIALIZATION_CANONICALIZATION_STATEMENTS.join("\n---\n")}
`,
    async apply(db) {
      // `provider_envs` is no longer created by the boot ensure-DDL (it is
      // retired and renamed aside by migration 16). On a FRESH database this
      // historical canonicalization still needs the table to operate on, so
      // create it here (apply-body only; the checksumSource is unchanged so
      // already-migrated databases keep a stable ledger checksum).
      await db
        .prepare(
          `create table if not exists provider_envs (
            id text primary key,
            space_id text not null,
            provider_source text not null,
            materialization text not null check (materialization in ('oauth','secret')),
            status text not null,
            record_json text not null,
            created_at text not null,
            updated_at text not null
          )`,
        )
        .run();
      await runD1SchemaStatementGroups(
        db,
        D1_PROVIDER_MATERIALIZATION_CANONICALIZATION_STATEMENTS,
      );
    },
  },
  {
    version: 9,
    name: "d1_opentofu_drizzle_index_parity",
    checksumSource: () => `
canonical named indexes match the Drizzle D1 schema
old composite bootstrap indexes are dropped and recreated with canonical columns
provider_env_binding_sets unique index uses the public Drizzle name
${D1_OPEN_TOFU_CANONICAL_INDEX_STATEMENTS.join("\n---\n")}
`,
    async apply(db) {
      await ensureD1OpenTofuCanonicalIndexes(db);
    },
  },
  {
    version: 10,
    name: "d1_opentofu_provider_materialization_constraints",
    checksumSource: () => `
	provider_catalog.primary_materialization CHECK oauth/secret
	provider_envs.materialization CHECK oauth/secret
	provider_envs rows require a Space in OSS
${D1_PROVIDER_MATERIALIZATION_CANONICALIZATION_STATEMENTS.join("\n---\n")}
`,
    async apply(db) {
      await runD1SchemaStatementGroups(
        db,
        D1_PROVIDER_MATERIALIZATION_CANONICALIZATION_STATEMENTS,
      );
      await rebuildD1ProviderCatalogWithConstraints(db);
      await rebuildD1ProviderEnvsWithConstraints(db);
      await ensureD1OpenTofuCanonicalIndexes(db);
    },
  },
  {
    version: 11,
    name: "d1_opentofu_provider_catalog_ownership_repair",
    checksumSource: () => `
provider_catalog rows copied from legacy provider_templates repair old ownership/gateway eligibility flags
${D1_PROVIDER_CATALOG_OWNERSHIP_REPAIR_STATEMENTS.join("\n---\n")}
`,
    async apply(db) {
      await runD1SchemaStatementGroups(
        db,
        D1_PROVIDER_CATALOG_OWNERSHIP_REPAIR_STATEMENTS,
      );
    },
  },
  {
    version: 12,
    name: "d1_opentofu_upload_origin_nullable_source_repair",
    checksumSource: `
source_snapshots.source_id nullable for upload-origin snapshots
installations.source_id nullable for upload-origin installations
`,
    async apply(db) {
      await rebuildSourceSnapshotsTableIfNeeded(db);
      await rebuildInstallationsTableIfNeeded(db);
    },
  },
  {
    version: 13,
    name: "d1_opentofu_usage_event_meter_metadata",
    checksumSource: `
usage_events.meter_id nullable provider/runtime meter id
usage_events.resource_family nullable open managed resource family
usage_events.resource_id nullable provider/runtime resource id
usage_events.operation nullable provider/runtime operation
usage_events.resource_metadata_json nullable non-secret resource metadata
`,
    async apply(db) {
      await ensureD1Column(db, "usage_events", "meter_id", "text");
      await ensureD1Column(db, "usage_events", "resource_family", "text");
      await ensureD1Column(db, "usage_events", "resource_id", "text");
      await ensureD1Column(db, "usage_events", "operation", "text");
      await ensureD1Column(
        db,
        "usage_events",
        "resource_metadata_json",
        "text",
      );
    },
  },
  {
    version: 16,
    name: "d1_opentofu_provider_credential_collapse",
    checksumSource: `
provider_envs.materialization merged onto connections.connection_json (id-equal join)
connection_json.materialization/providerSource backfilled (default secret / provider)
provider_catalog renamed aside to provider_catalog_retired (non-destructive)
provider_envs renamed aside to provider_envs_retired (non-destructive)
`,
    async apply(db) {
      // Fold the retired ProviderEnv resolver projection onto the unified
      // Connection row. `provider_envs.id == connections.id`, so merge by id.
      // Connections with no matching provider_envs row (git source connections)
      // default to materialization 'secret' and providerSource = provider.
      if (await d1TableExists(db, "provider_envs")) {
        await db
          .prepare(
            `update connections set connection_json = json_set(
               json_set(
                 connection_json,
                 '$.materialization',
                 coalesce(
                   (select pe.materialization from provider_envs pe where pe.id = connections.id),
                   json_extract(connection_json, '$.materialization'),
                   case
                     when json_extract(connection_json, '$.credentialDriver') in ('cloudflare_oauth', 'gcp_oauth_bootstrap')
                     then 'oauth'
                   end,
                   'secret'
                 )
               ),
               '$.providerSource',
               coalesce(
                 (select pe.provider_source from provider_envs pe where pe.id = connections.id),
                 json_extract(connection_json, '$.providerSource'),
                 json_extract(connection_json, '$.provider')
               )
             )`,
          )
          .run();
      } else {
        await db
          .prepare(
            `update connections set connection_json = json_set(
               json_set(
                 connection_json,
                 '$.materialization',
                 coalesce(
                   json_extract(connection_json, '$.materialization'),
                   case
                     when json_extract(connection_json, '$.credentialDriver') in ('cloudflare_oauth', 'gcp_oauth_bootstrap')
                     then 'oauth'
                   end,
                   'secret'
                 )
               ),
               '$.providerSource',
               coalesce(
                 json_extract(connection_json, '$.providerSource'),
                 json_extract(connection_json, '$.provider')
               )
             )`,
          )
          .run();
      }
      // Rename-aside (non-destructive): the live Provider Catalog / Provider Env
      // tables are retired. Guarded so the pass converges on fresh, existing, and
      // already-renamed databases.
      await applyD1GuardedTableRenames(db, [
        { from: "provider_catalog", to: "provider_catalog_retired" },
        { from: "provider_envs", to: "provider_envs_retired" },
      ]);
    },
  },
  {
    version: 17,
    name: "d1_opentofu_workspace_capsule_rename",
    checksumSource: `
P4 17-noun rename (table renames applied by applyD1PreCreateRenames before ensure-DDL):
  spaces -> workspaces, installations -> capsules,
  state_snapshots -> state_versions, output_snapshots -> outputs.
capsules.current_deployment_id renamed to current_state_version_id (guarded).
capsules.project_id added (nullable, Workspace-owned Project pointer).
projects table + one default Project (prj_default_<workspaceId>) backfilled per Workspace;
capsules.project_id backfilled to the default Project.
retire_deployment_tracking value-translation: capsules.current_state_version_id set from the
  highest-generation StateVersion per (capsule, environment); the column previously held a
  retired deployments.id.
record_json blob-key rewrites (rename-aside, replacement semantics):
  capsules: spaceId->workspaceId, currentOutputSnapshotId->currentOutputId,
            currentDeploymentId->currentStateVersionId (value from the translated column),
            projectId set from the column;
  state_versions/outputs: spaceId->workspaceId, installationId->capsuleId;
  output_shares: fromSpaceId->fromWorkspaceId, toSpaceId->toWorkspaceId,
                 producerInstallationId->producerCapsuleId.
stale pre-rename named indexes dropped (the canonical new-name indexes are (re)created by the
  ensure-DDL index tail).
`,
    async apply(db) {
      // 1. capsules column moves (the table itself was renamed by the
      //    pre-create rename; on a fresh DB the ensure-DDL already created the
      //    final column shape so each step below is a guarded no-op).
      await renameD1ColumnIfNeeded(
        db,
        "capsules",
        "current_deployment_id",
        "current_state_version_id",
      );
      if (await d1TableExists(db, "capsules")) {
        await ensureD1Column(db, "capsules", "project_id", "text");
        // The pre-create rename can move `installations` -> `capsules` before the
        // historical column-add migrations (e.g. v2's current_output_snapshot_id,
        // which guards on the now-absent `installations` name) get a chance to
        // run, so re-assert the canonical nullable pointer columns here.
        await ensureD1Column(
          db,
          "capsules",
          "current_state_version_id",
          "text",
        );
        await ensureD1Column(
          db,
          "capsules",
          "current_output_snapshot_id",
          "text",
        );
      }

      // 2. projects table (also created by the ensure-DDL table pass; defensive).
      await db
        .prepare(
          `create table if not exists projects (
            id text primary key,
            workspace_id text not null,
            name text not null,
            slug text not null,
            record_json text not null,
            created_at text not null,
            updated_at text not null
          )`,
        )
        .run();

      // 3. Backfill one default Project per Workspace, then point every
      //    pre-Project Capsule at its Workspace's default Project.
      if (await d1TableExists(db, "workspaces")) {
        await db
          .prepare(
            `insert into projects (id, workspace_id, name, slug, record_json, created_at, updated_at)
             select
               'prj_default_' || w.id,
               w.id,
               'Default',
               'default',
               json_object(
                 'id', 'prj_default_' || w.id,
                 'workspaceId', w.id,
                 'name', 'Default',
                 'slug', 'default',
                 'projectJson', json_object(),
                 'createdAt', w.created_at,
                 'updatedAt', w.updated_at
               ),
               w.created_at,
               w.updated_at
             from workspaces w
             where not exists (
               select 1 from projects p where p.id = 'prj_default_' || w.id
             )`,
          )
          .run();
      }
      if (await d1TableExists(db, "capsules")) {
        await db
          .prepare(
            `update capsules set project_id = 'prj_default_' || space_id
             where project_id is null
               and exists (
                 select 1 from projects p
                 where p.id = 'prj_default_' || capsules.space_id
               )`,
          )
          .run();
      }

      // 4. retire_deployment_tracking value-translation: rewrite the pointer that
      //    used to be a deployments.id into the highest-generation StateVersion id
      //    for the Capsule's current environment.
      if (
        (await d1TableExists(db, "capsules")) &&
        (await d1TableExists(db, "state_versions"))
      ) {
        await db
          .prepare(
            `update capsules set current_state_version_id = (
               select sv.id from state_versions sv
               where sv.installation_id = capsules.id
                 and sv.environment = capsules.environment
               order by sv.generation desc limit 1
             )
             where exists (
               select 1 from state_versions sv
               where sv.installation_id = capsules.id
                 and sv.environment = capsules.environment
             )`,
          )
          .run();
      }

      // 5. record_json blob-key rewrites (so getCapsule / getStateVersion /
      //    getOutput deserialize the renamed contract fields).
      await renameD1JsonKey(db, "capsules", "spaceId", "workspaceId");
      await renameD1JsonKey(
        db,
        "capsules",
        "currentOutputSnapshotId",
        "currentOutputId",
      );
      if (await d1TableExists(db, "capsules")) {
        // currentStateVersionId carries the value-translated column (not the old
        // currentDeploymentId value); set it from the column, then drop the
        // stale key.
        await db
          .prepare(
            `update capsules
             set record_json = json_set(
               record_json, '$.currentStateVersionId', current_state_version_id
             )
             where current_state_version_id is not null`,
          )
          .run();
        await db
          .prepare(
            `update capsules
             set record_json = json_remove(record_json, '$.currentDeploymentId')
             where json_extract(record_json, '$.currentDeploymentId') is not null`,
          )
          .run();
        await db
          .prepare(
            `update capsules
             set record_json = json_set(record_json, '$.projectId', project_id)
             where project_id is not null`,
          )
          .run();
      }
      // state_versions is stored columnar (no record_json blob), so it carries
      // no JSON keys to rewrite — only outputs / output_shares / capsules do.
      await renameD1JsonKey(db, "outputs", "spaceId", "workspaceId");
      await renameD1JsonKey(db, "outputs", "installationId", "capsuleId");
      await renameD1JsonKey(
        db,
        "output_shares",
        "fromSpaceId",
        "fromWorkspaceId",
      );
      await renameD1JsonKey(db, "output_shares", "toSpaceId", "toWorkspaceId");
      await renameD1JsonKey(
        db,
        "output_shares",
        "producerInstallationId",
        "producerCapsuleId",
      );

      // 6. Drop stale pre-rename named indexes carried over by the table rename;
      //    the ensure-DDL index tail recreates the canonical new-name indexes.
      await runD1SchemaStatementGroups(
        db,
        [
          "spaces_handle_unique",
          "installations_space_name_environment_unique",
          "installations_space_idx",
          "installations_current_deployment_idx",
          "state_snapshots_installation_environment_generation_unique",
          "state_snapshots_installation_idx",
          "output_snapshots_installation_idx",
        ].map((indexName) => `drop index if exists ${indexName}`),
      );
    },
  },
  {
    version: 18,
    name: "d1_opentofu_compatibility_report_root_interface",
    checksumSource: `
capsule_compatibility_reports.root_module_variables_json text not null default []
capsule_compatibility_reports.root_module_outputs_json text not null default []
`,
    async apply(db) {
      await ensureD1Column(
        db,
        "capsule_compatibility_reports",
        "root_module_variables_json",
        "text not null default '[]'",
      );
      await ensureD1Column(
        db,
        "capsule_compatibility_reports",
        "root_module_outputs_json",
        "text not null default '[]'",
      );
    },
  },
  {
    version: 19,
    name: "d1_opentofu_public_host_reservations",
    checksumSource: `
public_host_reservations table for atomic hostname claims
hostname primary key
workspace / installation / status indexes
`,
    async apply(db) {
      await db
        .prepare(
          `create table if not exists public_host_reservations (
            hostname text primary key,
            workspace_id text not null,
            installation_id text not null,
            installation_name text not null,
            status text not null,
            reserved_at text not null,
            updated_at text not null,
            released_at text
          )`,
        )
        .run();
      await db
        .prepare(
          `create index if not exists public_host_reservations_workspace_idx
            on public_host_reservations (workspace_id)`,
        )
        .run();
      await db
        .prepare(
          `create index if not exists public_host_reservations_installation_idx
            on public_host_reservations (installation_id)`,
        )
        .run();
      await db
        .prepare(
          `create index if not exists public_host_reservations_status_idx
            on public_host_reservations (status)`,
        )
        .run();
    },
  },
  {
    version: 20,
    name: "d1_opentofu_public_host_reservations_backfill",
    checksumSource: `
backfill public_host_reservations from existing Capsule output URLs
dedupe url launch_url app_url per Capsule
prefer active over stale over error over pending over disabled
skip workers.dev hosts
`,
    async apply(db) {
      await db
        .prepare(
          `with raw_hosts as (
            select c.id as installation_id,
                   c.space_id as workspace_id,
                   c.name as installation_name,
                   c.status as installation_status,
                   c.created_at as installation_created_at,
                   json_extract(o.record_json, '$.publicOutputs.url') as url
            from capsules c
            join outputs o on o.id = c.current_output_snapshot_id
            where c.status != 'destroyed'
            union all
            select c.id, c.space_id, c.name, c.status, c.created_at,
                   json_extract(o.record_json, '$.publicOutputs.launch_url')
            from capsules c
            join outputs o on o.id = c.current_output_snapshot_id
            where c.status != 'destroyed'
            union all
            select c.id, c.space_id, c.name, c.status, c.created_at,
                   json_extract(o.record_json, '$.publicOutputs.app_url')
            from capsules c
            join outputs o on o.id = c.current_output_snapshot_id
            where c.status != 'destroyed'
          ),
          parsed_hosts as (
            select installation_id,
                   workspace_id,
                   installation_name,
                   installation_status,
                   installation_created_at,
                   lower(
                     case
                       when url like 'https://%' then
                         case
                           when instr(substr(url, 9), '/') > 0
                             then substr(substr(url, 9), 1, instr(substr(url, 9), '/') - 1)
                           else substr(url, 9)
                         end
                       else null
                     end
                   ) as hostname,
                   case installation_status
                     when 'active' then 400
                     when 'stale' then 300
                     when 'error' then 200
                     when 'pending' then 100
                     when 'disabled' then 50
                     else 0
                   end as priority
            from raw_hosts
            where url is not null
          ),
          distinct_hosts as (
            select hostname,
                   installation_id,
                   workspace_id,
                   installation_name,
                   installation_status,
                   installation_created_at,
                   max(priority) as priority
            from parsed_hosts
            where hostname is not null
              and hostname != ''
              and hostname not like '%.workers.dev'
            group by hostname, installation_id
          ),
          ranked as (
            select *,
                   row_number() over (
                     partition by hostname
                     order by priority desc, installation_created_at desc, installation_id desc
                   ) as rn
            from distinct_hosts
          ),
          migration_clock as (
            select strftime('%Y-%m-%dT%H:%M:%fZ', 'now') as now
          )
          insert into public_host_reservations (
            hostname, workspace_id, installation_id, installation_name,
            status, reserved_at, updated_at, released_at
          )
          select hostname,
                 workspace_id,
                 installation_id,
                 installation_name,
                 'reserved',
                 migration_clock.now,
                 migration_clock.now,
                 null
          from ranked
          cross join migration_clock
          where rn = 1
          on conflict(hostname) do update set
            workspace_id = excluded.workspace_id,
            installation_id = excluded.installation_id,
            installation_name = excluded.installation_name,
            status = 'reserved',
            updated_at = excluded.updated_at,
            released_at = null
          where public_host_reservations.status = 'released'
             or public_host_reservations.installation_id = excluded.installation_id`,
        )
        .run();
    },
  },
  {
    version: 21,
    name: "d1_opentofu_capsule_active_name_unique",
    checksumSource: `
Capsule name uniqueness applies only to non-destroyed rows
drop old full-row capsules/installation unique indexes
create partial active unique index on space/name/environment where status != destroyed
`,
    async apply(db) {
      await db
        .prepare(`drop index if exists capsules_space_name_environment_unique`)
        .run();
      await db
        .prepare(
          `drop index if exists installations_space_name_environment_unique`,
        )
        .run();
      await db
        .prepare(
          `create unique index if not exists capsules_space_name_environment_active_unique
          on capsules (space_id, name, environment)
          where status != 'destroyed'`,
        )
        .run();
    },
  },
  {
    version: 22,
    name: "d1_opentofu_install_config_store_key",
    checksumSource: `
install_configs.config_json top-level catalog key renamed to store
existing store value wins when both keys are present
catalog key removed after convergence
`,
    async apply(db) {
      await db
        .prepare(
          `update install_configs
           set record_json = case
             when json_type(record_json, '$.store') is not null
               then json_remove(record_json, '$.catalog')
             else json_remove(
               json_set(
                 record_json,
                 '$.store',
                 json_extract(record_json, '$.catalog')
               ),
               '$.catalog'
             )
           end
           where json_type(record_json, '$.catalog') is not null`,
        )
        .run();
    },
  },
  {
    version: 23,
    name: "d1_opentofu_public_host_owner_slots",
    checksumSource: `
public_host_reservations.owner_user_id owner account attribution
public_host_reservations.allocation_kind scoped or vanity
existing rows classified from the Workspace handle and attributed to ownerUserId
`,
    async apply(db) {
      await ensureD1Column(
        db,
        "public_host_reservations",
        "owner_user_id",
        "text",
      );
      await ensureD1Column(
        db,
        "public_host_reservations",
        "allocation_kind",
        "text not null default 'scoped'",
      );
      await db
        .prepare(
          `update public_host_reservations
           set owner_user_id = (
                 select json_extract(workspaces.record_json, '$.ownerUserId')
                 from workspaces
                 where workspaces.id = public_host_reservations.workspace_id
               ),
               allocation_kind = case
                 when exists (
                   select 1
                   from workspaces
                   where workspaces.id = public_host_reservations.workspace_id
                     and substr(
                       public_host_reservations.hostname,
                       1,
                       length(json_extract(workspaces.record_json, '$.handle')) + 1
                     ) = json_extract(workspaces.record_json, '$.handle') || '-'
                 ) then 'scoped'
                 else 'vanity'
               end
           where owner_user_id is null or owner_user_id = ''`,
        )
        .run();
      const orphaned = await db
        .prepare(
          `select count(*) as count
           from public_host_reservations
           where owner_user_id is null or owner_user_id = ''`,
        )
        .first<{ count: number | string }>();
      if (Number(orphaned?.count ?? 0) > 0) {
        throw new Error(
          "public host owner-slot migration found a reservation without a Workspace owner",
        );
      }
      await db
        .prepare(`drop table if exists public_host_reservations__owner_slots`)
        .run();
      await db
        .prepare(
          `create table public_host_reservations__owner_slots (
            hostname text primary key,
            owner_user_id text not null,
            workspace_id text not null,
            installation_id text not null,
            installation_name text not null,
            allocation_kind text not null
              check (allocation_kind in ('scoped','vanity')),
            status text not null
              check (status in ('reserved','released')),
            reserved_at text not null,
            updated_at text not null,
            released_at text
          )`,
        )
        .run();
      await db
        .prepare(
          `insert into public_host_reservations__owner_slots (
             hostname, owner_user_id, workspace_id, installation_id,
             installation_name, allocation_kind, status,
             reserved_at, updated_at, released_at
           )
           select hostname, owner_user_id, workspace_id, installation_id,
                  installation_name, allocation_kind, status,
                  reserved_at, updated_at, released_at
           from public_host_reservations`,
        )
        .run();
      await db.prepare(`drop table public_host_reservations`).run();
      await db
        .prepare(
          `alter table public_host_reservations__owner_slots
           rename to public_host_reservations`,
        )
        .run();
      await db
        .prepare(
          `create index if not exists public_host_reservations_workspace_idx
           on public_host_reservations (workspace_id)`,
        )
        .run();
      await db
        .prepare(
          `create index if not exists public_host_reservations_installation_idx
           on public_host_reservations (installation_id)`,
        )
        .run();
      await db
        .prepare(
          `create index if not exists public_host_reservations_status_idx
           on public_host_reservations (status)`,
        )
        .run();
      await db
        .prepare(
          `create index if not exists public_host_reservations_owner_kind_idx
           on public_host_reservations (owner_user_id, allocation_kind, status)`,
        )
        .run();
    },
  },
  {
    version: 24,
    name: "d1_opentofu_public_host_legacy_grandfather",
    checksumSource: `
pre-owner-slot public host reservations are grandfathered as scoped
only reservations created after this migration can consume vanity slots
`,
    async atomicStatements() {
      return [
        `update public_host_reservations
           set allocation_kind = 'scoped'
           where allocation_kind != 'scoped'`,
      ];
    },
    async apply(db) {
      await db
        .prepare(
          `update public_host_reservations
           set allocation_kind = 'scoped'
           where allocation_kind != 'scoped'`,
        )
        .run();
    },
  },
  {
    version: 25,
    name: "d1_opentofu_install_config_runner_profile",
    checksumSource: `
current install_configs runnerId values converge from retired provider-specific profiles
opentofu-default is the only built-in provider-neutral runner profile
custom runner profiles and historical runs remain unchanged
`,
    async atomicStatements() {
      return [
        `update install_configs
           set record_json = json_set(
             record_json,
             '$.runnerId',
             'opentofu-default'
           )
           where json_extract(record_json, '$.runnerId') in (
             'cloudflare-default',
             'aws-provider-env-candidate',
             'gcp-provider-env-candidate',
             'azure-provider-env-candidate',
             'kubernetes-provider-env-candidate',
             'github-provider-env-candidate',
             'digitalocean-provider-env-candidate',
             'hcloud-provider-env-candidate',
             'vultr-provider-env-candidate',
             'scaleway-provider-env-candidate',
             'openstack-provider-env-candidate',
             'docker-custom-example',
             'generic-opentofu-provider'
           )`,
      ];
    },
    async apply(db) {
      await db
        .prepare(
          `update install_configs
           set record_json = json_set(
             record_json,
             '$.runnerId',
             'opentofu-default'
           )
           where json_extract(record_json, '$.runnerId') in (
             'cloudflare-default',
             'aws-provider-env-candidate',
             'gcp-provider-env-candidate',
             'azure-provider-env-candidate',
             'kubernetes-provider-env-candidate',
             'github-provider-env-candidate',
             'digitalocean-provider-env-candidate',
             'hcloud-provider-env-candidate',
             'vultr-provider-env-candidate',
             'scaleway-provider-env-candidate',
             'openstack-provider-env-candidate',
             'docker-custom-example',
             'generic-opentofu-provider'
           )`,
        )
        .run();
    },
  },
  {
    version: 26,
    name: "d1_opentofu_workspace_output_sync",
    checksumSource: `
workspace_output_sync tracks Takosumi-specific Workspace reconciliation state
existing Workspaces default enabled and start at revision 1 when a Capsule has a current Output
OpenTofu outputs remain authoritative in the outputs table
`,
    async atomicStatements() {
      return [
        `insert into workspace_output_sync (
             workspace_id, enabled, output_revision, reconciled_revision,
             active_run_group_id, consecutive_passes, updated_at
           )
           select w.id,
                  1,
                  case when exists (
                    select 1 from capsules c
                    where c.space_id = w.id
                      and coalesce(
                        json_extract(c.record_json, '$.currentOutputId'),
                        c.current_output_snapshot_id,
                        json_extract(c.record_json, '$.currentOutputId')
                      ) is not null
                  ) then 1 else 0 end,
                  0,
                  null,
                  0,
                  w.updated_at
           from workspaces w
           where true
           on conflict(workspace_id) do nothing`,
      ];
    },
    async apply(db) {
      await db
        .prepare(
          `insert into workspace_output_sync (
             workspace_id, enabled, output_revision, reconciled_revision,
             active_run_group_id, consecutive_passes, updated_at
           )
           select w.id,
                  1,
                  case when exists (
                    select 1 from capsules c
                    where c.space_id = w.id
                      and coalesce(
                        json_extract(c.record_json, '$.currentOutputId'),
                        c.current_output_snapshot_id,
                        json_extract(c.record_json, '$.currentOutputId')
                      ) is not null
                  ) then 1 else 0 end,
                  0,
                  null,
                  0,
                  w.updated_at
           from workspaces w
           where true
           on conflict(workspace_id) do nothing`,
        )
        .run();
    },
  },
  {
    version: 27,
    name: "d1_opentofu_workspace_output_sync_retire",
    checksumSource: `
workspace_output_sync execution state is retired
ordinary OpenTofu outputs remain in the outputs table
historical migration 26 remains immutable
`,
    async atomicStatements() {
      return [
        `drop index if exists workspace_output_sync_pending_idx`,
        `drop table if exists workspace_output_sync`,
      ];
    },
    permanentlyDroppedTables: ["workspace_output_sync"],
    async apply(db) {
      await db
        .prepare(`drop index if exists workspace_output_sync_pending_idx`)
        .run();
      await db.prepare(`drop table if exists workspace_output_sync`).run();
    },
  },
  {
    version: 28,
    name: "d1_resource_shape_resolution_lock_identity",
    checksumSource: `
resolution_locks.target_pool nullable legacy-compatible TargetPool identity
resolution_locks.target_snapshot_json nullable immutable non-secret Target snapshot
resolution_locks.implementation_snapshot_json nullable immutable non-secret implementation descriptor snapshot
resolution_locks.implementation_plugin nullable pinned adapter plugin
resolution_locks.implementation_options_json nullable pinned non-secret plugin options
resolution_locks.implementation_fingerprint nullable canonical selected implementation identity
`,
    async atomicStatements(db) {
      return await d1ResolutionLockIdentityStatements(db);
    },
    async apply(db) {
      await ensureD1Column(db, "resolution_locks", "target_pool", "text");
      await ensureD1Column(
        db,
        "resolution_locks",
        "target_snapshot_json",
        "text",
      );
      await ensureD1Column(
        db,
        "resolution_locks",
        "implementation_snapshot_json",
        "text",
      );
      await ensureD1Column(
        db,
        "resolution_locks",
        "implementation_plugin",
        "text",
      );
      await ensureD1Column(
        db,
        "resolution_locks",
        "implementation_options_json",
        "text",
      );
      await ensureD1Column(
        db,
        "resolution_locks",
        "implementation_fingerprint",
        "text",
      );
    },
  },
  {
    version: 29,
    name: "d1_capsule_compatibility_auto_rewrite_retire",
    checksumSource: `
legacy auto_capsulized reports normalize to ready
legacy Capsule compatibilityStatus normalizes to ready
normalized module artifact pointers are retired
current Runs always dispatch the immutable SourceSnapshot archive
`,
    async atomicStatements(db) {
      return await d1CompatibilityAutoRewriteRetireStatements(db);
    },
    async apply(db) {
      const columns = await d1ColumnNames(db, "capsule_compatibility_reports");
      if (columns.size === 0) return;
      const clearsLegacyPointers =
        columns.has("normalized_object_key") &&
        columns.has("normalized_digest");
      await db
        .prepare(
          clearsLegacyPointers
            ? `update capsule_compatibility_reports
               set level = 'ready',
                   normalized_object_key = null,
                   normalized_digest = null
               where level = 'auto_capsulized'`
            : `update capsule_compatibility_reports
               set level = 'ready'
               where level = 'auto_capsulized'`,
        )
        .run();
      await db
        .prepare(
          `update capsules
           set record_json = json_set(
             record_json,
             '$.compatibilityStatus',
             'ready'
           )
           where json_extract(
             record_json,
             '$.compatibilityStatus'
           ) = 'auto_capsulized'`,
        )
        .run();
    },
  },
  {
    version: 30,
    name: "d1_workspace_members_create",
    checksumSource: `
workspace_members is the canonical Workspace membership ledger
every Workspace namespace owner is backfilled as an active owner member
the separate membership snapshot and no-op outbox are retired
`,
    async atomicStatements() {
      return D1_WORKSPACE_MEMBERS_CREATE_STATEMENTS;
    },
    async apply(db) {
      await db
        .prepare(
          `create table if not exists workspace_members (
            id text primary key,
            workspace_id text not null,
            account_id text not null,
            status text not null,
            record_json text not null,
            created_at text not null,
            updated_at text not null
          )`,
        )
        .run();
      await db
        .prepare(
          `create unique index if not exists workspace_members_workspace_account_unique
             on workspace_members (workspace_id, account_id)`,
        )
        .run();
      await db
        .prepare(
          `create index if not exists workspace_members_workspace_status_idx
             on workspace_members (workspace_id, status)`,
        )
        .run();
      await db
        .prepare(
          `create index if not exists workspace_members_account_status_idx
             on workspace_members (account_id, status)`,
        )
        .run();
      await db
        .prepare(
          `insert into workspace_members (
             id, workspace_id, account_id, status, record_json, created_at, updated_at
           )
           select
             'wsm_' || id || '_' || json_extract(record_json, '$.ownerUserId'),
             id,
             json_extract(record_json, '$.ownerUserId'),
             'active',
             json_object(
               'id', 'wsm_' || id || '_' || json_extract(record_json, '$.ownerUserId'),
               'workspaceId', id,
               'accountId', json_extract(record_json, '$.ownerUserId'),
               'roles', json_array('owner'),
               'status', 'active',
               'createdAt', created_at,
               'updatedAt', updated_at
             ),
             created_at,
             updated_at
           from workspaces
           where nullif(json_extract(record_json, '$.ownerUserId'), '') is not null
           on conflict(workspace_id, account_id) do nothing`,
        )
        .run();
    },
  },
  {
    version: 31,
    name: "d1_capsule_install_discriminators_retire",
    checksumSource: `
install_configs.install_type physical discriminator removed
capsules.install_type physical discriminator removed
legacy installType/sourceKind/templateBinding JSON keys removed
Git Source plus DB InstallConfig are the only Capsule execution authority
`,
    async atomicStatements(db) {
      return [
        ...(await d1InstallConfigsWithoutInstallTypeStatements(db)),
        ...(await d1CapsulesWithoutInstallTypeStatements(db)),
      ];
    },
    async apply(db) {
      await runD1AtomicSql(db, [
        ...(await d1InstallConfigsWithoutInstallTypeStatements(db)),
        ...(await d1CapsulesWithoutInstallTypeStatements(db)),
      ]);
    },
  },
  {
    version: 32,
    name: "d1_capsule_project_boundary_enforce",
    // This text is immutable: valid v32-v42 ledgers persist its digest. The
    // idempotent implementation may repair a missing default Project while a
    // not-yet-applied v32 runs, but that repair must not rewrite the accepted
    // identity of databases which already applied this migration.
    checksumSource: `
capsules.project_id is required for every current Capsule
existing null project_id values point to the Workspace default Project
active Capsule name uniqueness is scoped to project_id/name/environment
source_id remains nullable only for historical pre-Git-only operator migration rows
`,
    async atomicStatements(db) {
      return await d1CapsulesWithRequiredProjectStatements(db);
    },
    async apply(db) {
      await runD1AtomicSql(
        db,
        await d1CapsulesWithRequiredProjectStatements(db),
      );
    },
  },
  {
    version: 33,
    name: "d1_resource_execution_state_add",
    checksumSource: `
resource_shapes.execution_json stores the latest Resource-owned run and state pointer
no backing Capsule, Capsule StateVersion, or Capsule Output is created
`,
    async atomicStatements(db) {
      return await d1EnsureColumnStatements(
        db,
        "resource_shapes",
        "execution_json",
        "text",
      );
    },
    async apply(db) {
      if (!(await d1TableExists(db, "resource_shapes"))) return;
      const columns = await d1ColumnNames(db, "resource_shapes");
      if (!columns.has("execution_json")) {
        await db
          .prepare(`alter table resource_shapes add column execution_json text`)
          .run();
      }
    },
  },
  {
    version: 34,
    name: "d1_connection_secret_partition_backfill",
    checksumSource: `
historical Connection rows receive their explicit encryption partition once
provider-family inference is confined to this migration and absent current partitions fail closed
secret blob kind metadata is normalized to the explicit partition token
`,
    async atomicStatements(db) {
      return await d1ConnectionSecretPartitionBackfillStatements(db);
    },
    async apply(db) {
      if (!(await d1TableExists(db, "connections"))) return;
      await db
        .prepare(
          `update connections
           set connection_json = json_set(
             connection_json,
             '$.secretPartition',
             case
               when json_extract(connection_json, '$.kind') in ('source_git_https_token', 'source_git_ssh_key')
                 then 'source:git'
               when lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) = 'cloudflare'
                 or lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) like '%/cloudflare/cloudflare'
                 then 'cloudflare'
               when lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) = 'aws'
                 or lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) like '%/hashicorp/aws'
                 then 'aws'
               when lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) in ('google', 'gcp')
                 or lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) like '%/hashicorp/google'
                 or lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) like '%/hashicorp/google-beta'
                 then 'gcp'
               when lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) in ('kubernetes', 'helm')
                 or lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) like '%/hashicorp/kubernetes'
                 or lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) like '%/hashicorp/helm'
                 then 'k8s'
               else 'local-adapters'
             end
           )
           where nullif(json_extract(connection_json, '$.secretPartition'), '') is null`,
        )
        .run();
      if (!(await d1TableExists(db, "secret_blobs"))) return;
      await db
        .prepare(
          `update secret_blobs
           set kind = (
                 select json_extract(connection_json, '$.secretPartition')
                 from connections
                 where connections.id = secret_blobs.connection_id
               ),
               blob_json = json_set(
                 blob_json,
                 '$.kind',
                 (
                   select json_extract(connection_json, '$.secretPartition')
                   from connections
                   where connections.id = secret_blobs.connection_id
                 )
               )
           where exists (
             select 1 from connections
             where connections.id = secret_blobs.connection_id
               and nullif(json_extract(connection_json, '$.secretPartition'), '') is not null
           )`,
        )
        .run();
    },
  },
  {
    version: 35,
    name: "d1_resource_legacy_state_adoption_add",
    checksumSource: `
resource_shapes.state_adoption_json stores only an operator-confirmed one-shot descriptor
candidate reporting is read-only and Resource execution never scans for a legacy Capsule
`,
    async atomicStatements(db) {
      return await d1EnsureColumnStatements(
        db,
        "resource_shapes",
        "state_adoption_json",
        "text",
      );
    },
    async apply(db) {
      if (!(await d1TableExists(db, "resource_shapes"))) return;
      const columns = await d1ColumnNames(db, "resource_shapes");
      if (!columns.has("state_adoption_json")) {
        await db
          .prepare(
            `alter table resource_shapes add column state_adoption_json text`,
          )
          .run();
      }
    },
  },
  {
    version: 36,
    name: "d1_install_config_trust_level_retire",
    checksumSource: `
install_configs no longer stores trust_level
InstallConfig record_json no longer carries trustLevel
Store discovery requires an explicit store.source and trust labels never grant execution authority
`,
    async atomicStatements(db) {
      return await d1InstallConfigsWithoutTrustLevelStatements(db);
    },
    async apply(db) {
      await runD1AtomicSql(
        db,
        await d1InstallConfigsWithoutTrustLevelStatements(db),
      );
    },
  },
  {
    version: 37,
    name: "d1_oss_usage_ledger_clean_cut",
    checksumSource: `
usage_events uses canonical workspace_id and capsule_id columns
usage_events.usd_micros is required and no commercial balance fields remain
OSS commercial account plan subscription balance reservation and recharge tables are retired
`,
    async atomicStatements(db) {
      return [
        ...(await d1UsageEventsCanonicalStatements(db)),
        ...[
          "billing_accounts",
          "plans",
          "space_subscriptions",
          "credit_balances",
          "billing_auto_recharge_attempts",
          "credit_reservations",
        ].map((table) => `drop table if exists ${table}`),
      ];
    },
    permanentlyDroppedTables: [
      "billing_accounts",
      "plans",
      "space_subscriptions",
      "credit_balances",
      "billing_auto_recharge_attempts",
      "credit_reservations",
    ],
    async apply(db) {
      await runD1AtomicSql(db, [
        ...(await d1UsageEventsCanonicalStatements(db)),
        ...[
          "billing_accounts",
          "plans",
          "space_subscriptions",
          "credit_balances",
          "billing_auto_recharge_attempts",
          "credit_reservations",
        ].map((table) => `drop table if exists ${table}`),
      ]);
    },
  },
  {
    version: 38,
    name: "d1_install_config_variable_defaults_normalize",
    checksumSource: `
pre-v1 InstallConfig variablePresentation string defaults are normalized once
reserved service-name strings become explicit Capsule-derived default descriptors
all other strings become literal descriptors and current reads perform no compatibility interpretation
`,
    async atomicPreparedStatements(db) {
      return await d1InstallConfigVariableDefaultStatements(db);
    },
    async apply(db) {
      await normalizeD1InstallConfigVariableDefaults(db);
    },
  },
  {
    version: 39,
    name: "d1_usage_event_rating_status",
    checksumSource: `
usage_events.rating_status is explicit rated or unrated evidence
pre-migration amounts had no explicit host rating authority and are reset to zero/unrated
`,
    async atomicStatements(db) {
      return await d1UsageEventsWithRatingStatusStatements(db);
    },
    async apply(db) {
      await runD1AtomicSql(
        db,
        await d1UsageEventsWithRatingStatusStatements(db),
      );
    },
  },
  {
    version: 40,
    name: "d1_resource_list_keyset_indexes",
    checksumSource: `
Resource and TargetPool public lists use bounded keyset pagination
Space plus created_at plus id indexes serve both first and cursor pages
`,
    async atomicStatements() {
      return [
        `create index if not exists resource_shapes_space_created_id_idx
         on resource_shapes (space_id, created_at, id)`,
        `create index if not exists target_pools_space_created_id_idx
         on target_pools (space_id, created_at, id)`,
      ];
    },
    async apply(db) {
      await db
        .prepare(
          `create index if not exists resource_shapes_space_created_id_idx
           on resource_shapes (space_id, created_at, id)`,
        )
        .run();
      await db
        .prepare(
          `create index if not exists target_pools_space_created_id_idx
           on target_pools (space_id, created_at, id)`,
        )
        .run();
    },
  },
  {
    version: 41,
    name: "d1_resource_event_target_keyset_index",
    checksumSource: `
Resource event reads project one target from the shared Activity ledger
Space plus target_type plus target_id plus created_at plus id serves newest-first keyset pages
`,
    async atomicStatements() {
      return [
        `create index if not exists audit_events_space_target_created_id_idx
         on audit_events (space_id, target_type, target_id, created_at, id)`,
      ];
    },
    async apply(db) {
      await db
        .prepare(
          `create index if not exists audit_events_space_target_created_id_idx
           on audit_events (space_id, target_type, target_id, created_at, id)`,
        )
        .run();
    },
  },
  {
    version: 42,
    name: "d1_resource_observation_schedule_lease",
    checksumSource: `
Scheduled Resource observation uses a durable internal lease and last-attempt timestamp
Ready current-generation candidates are ordered globally without creating another Resource ledger
Abandoned claims expire and exact lease tokens fence completion
`,
    async atomicStatements(db) {
      return await d1ResourceObservationScheduleLeaseStatements(db);
    },
    async apply(db) {
      if (!(await d1TableExists(db, "resource_shapes"))) return;
      const columns = await d1ColumnNames(db, "resource_shapes");
      if (!columns.has("observation_lease_id")) {
        await db
          .prepare(
            `alter table resource_shapes add column observation_lease_id text`,
          )
          .run();
      }
      if (!columns.has("observation_claimed_at")) {
        await db
          .prepare(
            `alter table resource_shapes add column observation_claimed_at text`,
          )
          .run();
      }
      if (!columns.has("last_observation_attempt_at")) {
        await db
          .prepare(
            `alter table resource_shapes add column last_observation_attempt_at text`,
          )
          .run();
      }
      await db
        .prepare(
          `create index if not exists resource_shapes_observation_due_idx
           on resource_shapes (
             phase, last_observation_attempt_at, observation_claimed_at, id
           )`,
        )
        .run();
    },
  },
  {
    version: 43,
    name: "d1_resource_ready_kind_inventory_index",
    checksumSource: `
Host-operated reconciliation reads canonical fully observed Ready Resources by exact kind
Kind plus phase plus created_at plus id bounds the global inventory keyset scan
`,
    async atomicStatements(db) {
      if (!(await d1TableExists(db, "resource_shapes"))) return [];
      return [
        `create index if not exists resource_shapes_ready_kind_created_id_idx
         on resource_shapes (kind, phase, created_at, id)`,
      ];
    },
    async apply(db) {
      if (!(await d1TableExists(db, "resource_shapes"))) return;
      await db
        .prepare(
          `create index if not exists resource_shapes_ready_kind_created_id_idx
           on resource_shapes (kind, phase, created_at, id)`,
        )
        .run();
    },
  },
  {
    version: 44,
    name: "d1_pre_ga_canonical_schema_convergence",
    checksumSource: `
historical request-time bootstrap and ALTER order are converged to one canonical table shape
capsule compatibility normalized artifact pointers are physically removed
resolution lock Resource execution Run StateVersion and Workspace rows and constraints are preserved
named indexes replace equivalent historical inline unique constraints
`,
    async atomicStatements() {
      return D1_PRE_GA_CANONICAL_SCHEMA_CONVERGENCE_STATEMENTS;
    },
    async apply(db) {
      await runD1AtomicSql(
        db,
        D1_PRE_GA_CANONICAL_SCHEMA_CONVERGENCE_STATEMENTS,
      );
    },
  },
  {
    version: 45,
    name: "d1_service_form_registry",
    checksumSource: () => `
optional zero-form-capable Service Form registry
exact package and FormRef identities persist separately from activations
no offering price managed-capacity or Cloud commercial state
${D1_SERVICE_FORM_REGISTRY_STATEMENTS.join("\n---\n")}
`,
    async atomicStatements(db) {
      return await d1ServiceFormRegistryReplayStatements(db);
    },
    async apply(db) {
      await runD1SchemaStatementGroups(
        db,
        await d1ServiceFormRegistryReplayStatements(db),
      );
    },
  },
  {
    version: 46,
    name: "d1_resource_exact_form_identity_add",
    checksumSource: `
Resource and ResolutionLock store the exact installed FormRef and package digest pair
legacy null/null rows remain readable and discoverable for bounded explicit backfill
partial or invalid exact identities fail closed in durable Resource stores
`,
    async atomicStatements(db) {
      return await d1ResourceExactFormIdentityStatements(db);
    },
    async apply(db) {
      await runD1AtomicSql(db, await d1ResourceExactFormIdentityStatements(db));
    },
  },
  {
    version: 47,
    name: "d1_interface_oauth_resource_claim",
    checksumSource: `
one canonical OAuth resource can be claimed by at most one Interface under the same Workspace owner
the nullable projection is populated only through exact Interface generation revision and record CAS
legacy resolved Interfaces stay unclaimed until Binding refresh issuance or introspection revalidates them
`,
    async atomicStatements(db) {
      if (!(await d1TableExists(db, "interfaces"))) return [];
      const columns = await d1ColumnNames(db, "interfaces");
      return [
        ...(columns.has("oauth_resource_uri")
          ? []
          : [`alter table interfaces add column oauth_resource_uri text`]),
        `create unique index if not exists interfaces_oauth_resource_claim_unique
         on interfaces (workspace_id, owner_kind, owner_id, oauth_resource_uri)
         where oauth_resource_uri is not null`,
      ];
    },
    async apply(db) {
      if (!(await d1TableExists(db, "interfaces"))) return;
      await ensureD1Column(db, "interfaces", "oauth_resource_uri", "text");
      await db
        .prepare(
          `create unique index if not exists interfaces_oauth_resource_claim_unique
           on interfaces (workspace_id, owner_kind, owner_id, oauth_resource_uri)
           where oauth_resource_uri is not null`,
        )
        .run();
    },
  },
  {
    version: 48,
    name: "d1_interface_form_descriptor_lineage",
    checksumSource: `
portable Form descriptor Interfaces project exact FormRef schema and descriptor name version
all four columns remain null for every other Interface materialization source
the immutable Interface record remains authority and the columns are query projections only
`,
    async atomicStatements(db) {
      if (!(await d1TableExists(db, "interfaces"))) return [];
      const columns = await d1ColumnNames(db, "interfaces");
      return [
        ...(columns.has("form_ref_key")
          ? []
          : [`alter table interfaces add column form_ref_key text`]),
        ...(columns.has("form_schema_digest")
          ? []
          : [`alter table interfaces add column form_schema_digest text`]),
        ...(columns.has("descriptor_name")
          ? []
          : [`alter table interfaces add column descriptor_name text`]),
        ...(columns.has("descriptor_version")
          ? []
          : [`alter table interfaces add column descriptor_version text`]),
        `create index if not exists interfaces_form_descriptor_idx
         on interfaces (
           workspace_id, form_ref_key, form_schema_digest,
           descriptor_name, descriptor_version
         ) where form_ref_key is not null`,
      ];
    },
    async apply(db) {
      if (!(await d1TableExists(db, "interfaces"))) return;
      await ensureD1Column(db, "interfaces", "form_ref_key", "text");
      await ensureD1Column(db, "interfaces", "form_schema_digest", "text");
      await ensureD1Column(db, "interfaces", "descriptor_name", "text");
      await ensureD1Column(db, "interfaces", "descriptor_version", "text");
      await db
        .prepare(
          `create index if not exists interfaces_form_descriptor_idx
           on interfaces (
             workspace_id, form_ref_key, form_schema_digest,
             descriptor_name, descriptor_version
           ) where form_ref_key is not null`,
        )
        .run();
    },
  },
  {
    version: 49,
    name: "d1_interface_canonical_table_convergence",
    checksumSource: () => `
historical Interfaces created before v47 and v48 appended projection columns after the record columns
the canonical table order matches the current D1 schema while preserving every Interface and InterfaceBinding row
the complete rebuild index recreation and migration ledger insert execute in one D1 batch transaction
${D1_INTERFACE_CANONICAL_TABLE_CONVERGENCE_STATEMENTS.join("\n---\n")}
`,
    permanentlyDroppedTables: ["interfaces__takosumi_v49"],
    async atomicStatements() {
      return D1_INTERFACE_CANONICAL_TABLE_CONVERGENCE_STATEMENTS;
    },
    async apply(db) {
      await runD1AtomicSql(
        db,
        D1_INTERFACE_CANONICAL_TABLE_CONVERGENCE_STATEMENTS,
      );
    },
  },
  {
    version: 50,
    name: "d1_generic_offering_catalog",
    checksumSource: () => `
immutable generic noncommercial Offering catalog snapshots
exact catalog id/version is the only lookup authority; no latest fallback
Cloud price capacity manager billing SLA and support state are absent
${D1_OFFERING_CATALOG_STATEMENTS.join("\n---\n")}
`,
    async atomicStatements() {
      return D1_OFFERING_CATALOG_STATEMENTS;
    },
    async apply(db) {
      await runD1AtomicSql(db, D1_OFFERING_CATALOG_STATEMENTS);
    },
  },
  {
    version: 51,
    name: "d1_install_config_scope_keyset_index",
    checksumSource: `
shared and one-Workspace InstallConfig pages are exact-scope keyset reads
space_id plus created_at plus id satisfies filtering ordering and limit without a scope-wide sort
the legacy global InstallConfig enumeration remains unchanged for backup compatibility
`,
    async atomicStatements(db) {
      if (!(await d1TableExists(db, "install_configs"))) return [];
      return [
        `create index if not exists install_configs_space_created_id_idx
         on install_configs (space_id, created_at, id)`,
      ];
    },
    async apply(db) {
      if (!(await d1TableExists(db, "install_configs"))) return;
      await db
        .prepare(
          `create index if not exists install_configs_space_created_id_idx
           on install_configs (space_id, created_at, id)`,
        )
        .run();
    },
  },
  {
    version: 52,
    name: "d1_capsule_compatibility_report_module_path",
    checksumSource: `
a compatibility report records the module path the Capsule Gate actually analyzed
a plan may only reuse a report whose recorded path equals the module path it executes
reports written before this column stay null and cannot gate a plan
`,
    async atomicStatements(db) {
      if (!(await d1TableExists(db, "capsule_compatibility_reports")))
        return [];
      const columns = await d1ColumnNames(db, "capsule_compatibility_reports");
      return columns.has("module_path")
        ? []
        : [
            `alter table capsule_compatibility_reports add column module_path text`,
          ];
    },
    async apply(db) {
      if (!(await d1TableExists(db, "capsule_compatibility_reports"))) return;
      await ensureD1Column(
        db,
        "capsule_compatibility_reports",
        "module_path",
        "text",
      );
    },
  },
  {
    version: 53,
    name: "d1_resource_shape_backend_revision",
    checksumSource: `
Resource last_operation_run_id is the canonical direct-plugin backend lifecycle revision
Resource pending_operation_json durably fences restart recovery to its exact canonical Run
legacy rows remain null and direct-plugin compatibility reads fail closed until reconciled
both nullable columns are additive and preserve all existing Resource rows
`,
    async atomicStatements(db) {
      return [
        ...(await d1EnsureColumnStatements(
          db,
          "resource_shapes",
          "last_operation_run_id",
          "text",
        )),
        ...(await d1EnsureColumnStatements(
          db,
          "resource_shapes",
          "pending_operation_json",
          "text",
        )),
      ];
    },
    async apply(db) {
      await ensureD1Column(
        db,
        "resource_shapes",
        "last_operation_run_id",
        "text",
      );
      await ensureD1Column(
        db,
        "resource_shapes",
        "pending_operation_json",
        "text",
      );
    },
  },
  {
    version: 54,
    name: "d1_service_form_takoform_v0_identity",
    checksumSource: () => `
takoform v0 flat FormRef identity replaces the Kubernetes-style apiVersion/kind vocabulary
the exact legacy registry is retained under __takoform_v1alpha1 archive names
any populated registry row or durable Resource Run or backup identity evidence fails closed
only an empty legacy registry is archived before the new flat-identity tables are created
the new service_form_definitions schema persists the takoform v0 type and version columns
${D1_SERVICE_FORM_TAKOFORM_V0_STATEMENTS.join("\n---\n")}
`,
    async atomicStatements(db) {
      return await d1ServiceFormTakoformV0Statements(db);
    },
    async apply(db) {
      await runD1AtomicSql(db, await d1ServiceFormTakoformV0Statements(db));
    },
  },
  {
    version: 55,
    name: "d1_resource_operation_recovery_state",
    checksumSource: `
Resource rows persist a monotonic revision fence for compare-and-swap writes
pending_operation_json retains the canonical direct-plugin Run claim across restarts
last_operation_run_id retains the finalized Run pointer used by repair
`,
    async atomicStatements(db) {
      return await d1ResourceOperationRecoveryStateStatements(db);
    },
    async apply(db) {
      await runD1AtomicSql(
        db,
        await d1ResourceOperationRecoveryStateStatements(db),
      );
    },
  },
  {
    version: 56,
    name: "d1_resource_capsule_owner",
    checksumSource: `
Resource owner_json persists only host-authenticated Capsule execution ownership
portable request bodies cannot submit owner_json
the exact installing Principal is retained for launcher Binding materialization
`,
    async atomicStatements(db) {
      return await d1ResourceCapsuleOwnerStatements(db);
    },
    async apply(db) {
      await runD1AtomicSql(db, await d1ResourceCapsuleOwnerStatements(db));
    },
  },
  {
    version: 57,
    name: "d1_observability_schema",
    checksumSource: () => `
observability tables and indexes are canonical control D1 schema
runtime metric trace and audit requests execute data statements only
legacy metric tables gain the nullable unit column without rewriting rows
retention deletes use observed_at and start_time indexes
${D1_OBSERVABILITY_TABLE_STATEMENTS.join("\n---\n")}
${D1_OBSERVABILITY_INDEX_STATEMENTS.join("\n---\n")}
`,
    async atomicStatements(db) {
      return await d1ObservabilitySchemaStatements(db);
    },
    async apply(db) {
      await runD1AtomicSql(db, await d1ObservabilitySchemaStatements(db));
    },
  },
  {
    version: 58,
    name: "d1_interface_authorization_indexes",
    checksumSource: () => `
bounded Interface authorization pages scan one Workspace in stable cursor order
current Principal Bindings are exact Workspace subject phase and Interface probes
request handling never creates or repairs these indexes
${D1_INTERFACE_AUTHORIZATION_INDEX_STATEMENTS.join("\n---\n")}
`,
    async atomicStatements() {
      return D1_INTERFACE_AUTHORIZATION_INDEX_STATEMENTS;
    },
    async apply(db) {
      await runD1AtomicSql(db, D1_INTERFACE_AUTHORIZATION_INDEX_STATEMENTS);
    },
  },
  {
    version: 59,
    name: "d1_portable_host_idempotency",
    checksumSource: () => `
portable Form host mutations use an exact Workspace Actor Space and Idempotency-Key scope
reservation insert is atomic and success or release requires the exact reservation and fingerprint
successful wire responses remain replayable with ordered headers and exact body bytes
${D1_PORTABLE_HOST_IDEMPOTENCY_SCHEMA_STATEMENTS.join("\n---\n")}
`,
    async atomicStatements() {
      return D1_PORTABLE_HOST_IDEMPOTENCY_SCHEMA_STATEMENTS;
    },
    async apply(db) {
      await runD1AtomicSql(db, D1_PORTABLE_HOST_IDEMPOTENCY_SCHEMA_STATEMENTS);
    },
  },
  {
    version: 60,
    name: "d1_service_form_restore_safe_unique_constraints",
    checksumSource: () => `
Service Form current and retained v1alpha1 definition parent keys are inline named UNIQUE constraints
external composite unique indexes are removed so D1 restore row order retains valid activation foreign keys
current and archived definitions and activations preserve all rows columns checks foreign keys and nonunique indexes
${D1_SERVICE_FORM_RESTORE_SAFE_STATEMENTS.join("\n---\n")}
`,
    async atomicStatements() {
      return D1_SERVICE_FORM_RESTORE_SAFE_STATEMENTS;
    },
    async apply(db) {
      await runD1AtomicSql(db, D1_SERVICE_FORM_RESTORE_SAFE_STATEMENTS);
    },
  },
  {
    version: 61,
    name: "d1_resource_identity_fence",
    checksumSource: () => `
Resource identity fences are keyed by Resource id and preserve the last observed incarnation generation
the additive table starts empty; live rows lazily adopt a fence when touched
no historical Resource rows are backfilled by this migration
${D1_RESOURCE_IDENTITY_FENCE_STATEMENTS.join("\n---\n")}
`,
    async atomicStatements() {
      return D1_RESOURCE_IDENTITY_FENCE_STATEMENTS;
    },
    async apply(db) {
      await runD1AtomicSql(db, D1_RESOURCE_IDENTITY_FENCE_STATEMENTS);
    },
  },
  {
    version: 62,
    name: "d1_resource_identity_fence_owner_receipt",
    checksumSource: () => `
Resource identity fences retain the last authenticated Resource owner across canonical retirement
the nullable receipt is cleared when a new incarnation consumes its fence
${D1_RESOURCE_IDENTITY_FENCE_OWNER_RECEIPT_STATEMENTS.join("\n---\n")}
`,
    async atomicStatements(db) {
      return await d1ResourceIdentityFenceOwnerReceiptStatements(db);
    },
    async apply(db) {
      await runD1AtomicSql(
        db,
        await d1ResourceIdentityFenceOwnerReceiptStatements(db),
      );
    },
  },
  {
    version: 63,
    name: "d1_personal_workspace_bootstrap_identity",
    checksumSource: `
Workspaces expose generated owner/type columns for indexed oldest-personal adoption
personal_bootstrap_owner_id is a nullable system-only owner claim
existing personal Workspaces remain marker-null until lazily adopted
ordinary personal Workspaces remain unlimited because only the marker is unique
`,
    async atomicStatements(db) {
      return await d1PersonalWorkspaceBootstrapIdentityStatements(db);
    },
    async apply(db) {
      await runD1AtomicSql(
        db,
        await d1PersonalWorkspaceBootstrapIdentityStatements(db),
      );
    },
  },
  {
    version: 64,
    name: "d1_capsule_execution_authority_epoch",
    checksumSource: `
Capsules carry a private monotonic execution authority epoch with default one
the epoch advances atomically only when status crosses from non-destroyed to destroyed
the database trigger also covers terminal writes from older application processes
exact Workspace and Capsule authority reads use a bounded indexed lookup
Workspace visibility and membership changes never advance Capsule execution authority
`,
    async atomicStatements(db) {
      return await d1CapsuleExecutionAuthorityEpochStatements(db);
    },
    async apply(db) {
      await runD1AtomicSql(
        db,
        await d1CapsuleExecutionAuthorityEpochStatements(db),
      );
    },
  },
  {
    version: 65,
    name: "d1_git_install_plans",
    checksumSource: () => `
Git install plans persist only the secret-free normalized request and canonical Source Snapshot InstallConfig Capsule and Plan Run references
idempotency is exact within Workspace Actor and hashed Idempotency-Key scope
reconcile claims are CAS generation fenced and recover after a bounded lease
request handling performs data statements only and never creates schema
${D1_GIT_INSTALL_PLAN_STATEMENTS.join("\n---\n")}
`,
    async atomicStatements() {
      return D1_GIT_INSTALL_PLAN_STATEMENTS;
    },
    async apply(db) {
      await runD1AtomicSql(db, D1_GIT_INSTALL_PLAN_STATEMENTS);
    },
  },
  {
    version: 66,
    name: "d1_retired_host_schema_drop_empty",
    checksumSource: () => `
Takosumi no longer owns the embedded Resource Form Host or generic Offering schema
all current and retained Host tables must be empty before any physical drop
populated or unknown durable state requires operator inventory export and explicit disposition
the preflight drops and migration ledger insert execute in one atomic D1 batch
fresh databases replay immutable v1-v65 history before converging to the Host-free schema
${D1_RETIRED_HOST_SCHEMA_RETIREMENT_STATEMENTS.join("\n---\n")}
`,
    async atomicStatements() {
      return D1_RETIRED_HOST_SCHEMA_RETIREMENT_STATEMENTS;
    },
    permanentlyDroppedTables: [
      ...D1_RETIRED_HOST_TABLES,
      D1_RETIRED_HOST_DISPOSITION_GUARD_TABLE,
      "interfaces__takosumi_v66",
    ],
    async apply(db) {
      await runD1AtomicSql(db, D1_RETIRED_HOST_SCHEMA_RETIREMENT_STATEMENTS);
    },
  },
  {
    version: 67,
    name: "d1_capsule_interface_materialization_intents",
    checksumSource: () => `
Successful non-destroy Apply commits retain exact Plan-pinned Interface blueprints as unresolved value-free intent
apply Run identity and Capsule state generation are independently unique replay fences
blueprint payloads are canonical JSON with a one MiB aggregate ceiling
request handling performs one fixed intent statement independent of blueprint count
${D1_CAPSULE_INTERFACE_MATERIALIZATION_INTENT_STATEMENTS.join("\n---\n")}
`,
    async atomicStatements() {
      return D1_CAPSULE_INTERFACE_MATERIALIZATION_INTENT_STATEMENTS;
    },
    async apply(db) {
      await runD1AtomicSql(
        db,
        D1_CAPSULE_INTERFACE_MATERIALIZATION_INTENT_STATEMENTS,
      );
    },
  },
  {
    version: 68,
    name: "d1_capsule_compatibility_variable_declarations",
    checksumSource: `
capsule_compatibility_reports.root_module_variable_declarations_json nullable exact type and default metadata
legacy reports remain null and require a fresh compatibility check
an analyzed module with no variable declarations stores an empty JSON array
`,
    async atomicStatements(db) {
      return await d1EnsureColumnStatements(
        db,
        "capsule_compatibility_reports",
        "root_module_variable_declarations_json",
        "text",
      );
    },
    async apply(db) {
      await ensureD1Column(
        db,
        "capsule_compatibility_reports",
        "root_module_variable_declarations_json",
        "text",
      );
    },
  },
  {
    version: 69,
    name: "d1_workspace_management_quiescence",
    checksumSource: `
Workspaces carry private management_state and management_epoch columns
existing rows default to active and epoch 1 without changing record_json
putWorkspace and personal bootstrap writes preserve these private columns
`,
    async atomicStatements(db) {
      return [
        ...(await d1EnsureColumnStatements(
          db,
          "workspaces",
          "management_state",
          "text not null default 'active'",
        )),
        ...(await d1EnsureColumnStatements(
          db,
          "workspaces",
          "management_epoch",
          "integer not null default 1",
        )),
      ];
    },
    async apply(db) {
      await runD1AtomicSql(
        db,
        [
          ...(await d1EnsureColumnStatements(
            db,
            "workspaces",
            "management_state",
            "text not null default 'active'",
          )),
          ...(await d1EnsureColumnStatements(
            db,
            "workspaces",
            "management_epoch",
            "integer not null default 1",
          )),
        ],
      );
    },
  },
  {
    version: 70,
    name: "d1_private_run_files",
    checksumSource: `
Private Run files have scoped CAS pointers and immutable commit receipts.
The latest_commit_id distinguishes the winning CAS from equal-content competitors.
No foreign key to a Run or Capsule: receipts and pointers outlive attempts.
`,
    async atomicStatements() {
      return D1_PRIVATE_RUN_FILE_STATEMENTS;
    },
    async apply(db) {
      await runD1AtomicSql(db, D1_PRIVATE_RUN_FILE_STATEMENTS);
    },
  },
  {
    version: 71,
    name: "d1_scheduled_sweep_cursors",
    checksumSource: () => `
Persistent keyset cursors reserve bounded pages for Workspace, active Capsule, and recoverable Run sweeps.
One D1 batch selects the page and compare-and-swap advances one lane generation.
Cursor positions contain no foreign keys so deleted rows do not invalidate progress.
${D1_SCHEDULED_SWEEP_CURSOR_STATEMENTS.join("\n---\n")}
`,
    async atomicStatements() {
      return D1_SCHEDULED_SWEEP_CURSOR_STATEMENTS;
    },
    async apply(db) {
      await runD1AtomicSql(db, D1_SCHEDULED_SWEEP_CURSOR_STATEMENTS);
    },
  },
  {
    version: 72,
    name: "d1_workspace_billing_bindings",
    checksumSource: () => `Retained append-only Workspace billing enrollment intents and acknowledgements.
No wallet, Workspace JSON marker, relink, or Workspace/Account cascade foreign key.
${D1_WORKSPACE_BILLING_BINDING_STATEMENTS.join("\n---\n")}`,
    async atomicStatements() { return D1_WORKSPACE_BILLING_BINDING_STATEMENTS; },
    async apply(db) { await runD1AtomicSql(db, D1_WORKSPACE_BILLING_BINDING_STATEMENTS); },
  },
  {
    version: 73,
    name: "d1_identity_reconciliation",
    checksumSource: () => `Retained Control identity reconciliation CAS operations and append-only events.
No identity, Workspace, membership, or billing cascade foreign key.
${D1_IDENTITY_RECONCILIATION_STATEMENTS.join("\n---\n")}`,
    async atomicStatements() { return D1_IDENTITY_RECONCILIATION_STATEMENTS; },
    async apply(db) { await runD1AtomicSql(db, D1_IDENTITY_RECONCILIATION_STATEMENTS); },
  },
  {
    version: 74,
    name: "d1_backup_owner_lookup_indexes",
    checksumSource: () => `Nonunique exact physical and legacy TEXT-affinity Backup owner lookup indexes.
No data rewrite, ownership normalization, unique constraint or authority change.
${D1_BACKUP_OWNER_INDEX_STATEMENTS.join("\n---\n")}`,
    async atomicStatements() { return D1_BACKUP_OWNER_INDEX_STATEMENTS; },
    async apply(db) { await runD1AtomicSql(db, D1_BACKUP_OWNER_INDEX_STATEMENTS); },
  },
  {
    version: 75,
    name: "d1_workspace_financial_source",
    checksumSource: () => `Explicit original Workspace permission-source enrollment, immutable raw events/materializations/receipts and same-primary mutation triggers. No ephemeral FK/cascade.
${D1_WORKSPACE_FINANCIAL_SOURCE_STATEMENTS.join("\n---\n")}`,
    async atomicStatements() { return D1_WORKSPACE_FINANCIAL_SOURCE_STATEMENTS; },
    async apply(db) { await runD1AtomicSql(db, D1_WORKSPACE_FINANCIAL_SOURCE_STATEMENTS); },
  },
  {
    version: 76,
    name: "d1_interface_links",
    checksumSource: () => `expand: TASK-0118 Phase 4; retained consumer selection and provider consent.
Unique constraint applies only to the new empty table; no existing Interface or Binding rewrite.
Atomic exact-prior replacement and provider reverse lookup; no ephemeral FK/cascade.
Forward repair retains the additive schema and uses a compatible artifact; no production down migration.
${D1_INTERFACE_LINK_STATEMENTS.join("\n---\n")}`,
    async atomicStatements() { return D1_INTERFACE_LINK_STATEMENTS; },
    async apply(db) { await runD1AtomicSql(db, D1_INTERFACE_LINK_STATEMENTS); },
  },
  {
    version: 77,
    name: "d1_app_ownership",
    checksumSource: () => `expand: TASK-0118 Phase 3 per-Capsule ownership. Nullable owner/payer columns permit bounded backfill; no owner slug uniqueness or historical rewrite. No cascade FK.\n${D1_APP_OWNERSHIP_STATEMENTS.join("\n---\n")}`,
    async atomicStatements() { return D1_APP_OWNERSHIP_STATEMENTS; },
    async apply(db) { await runD1AtomicSql(db, D1_APP_OWNERSHIP_STATEMENTS); },
  },
  {
    version: 78,
    name: "d1_app_authorization",
    checksumSource: () => `expand: TASK-0118 Phase 6 transfer ledger and credential mint leases. No existing ownership migration is changed.\n${D1_APP_AUTHORIZATION_STATEMENTS.join("\n---\n")}`,
    async atomicStatements() { return D1_APP_AUTHORIZATION_STATEMENTS; },
    async apply(db) { await runD1AtomicSql(db, D1_APP_AUTHORIZATION_STATEMENTS); },
  },
  {
    version: 79,
    name: "d1_app_list_visibility_indexes",
    checksumSource: () => `expand: TASK-0118 rollout; nonunique indexes for per-app Workspace list visibility, owner Connection lists and transfer-ledger payer history.
No data rewrite, unique constraint or authority change; v76-v78 checksums are unchanged.
Forward repair retains the indexes; no production down migration.
${D1_APP_LIST_VISIBILITY_INDEX_STATEMENTS.join("\n---\n")}`,
    async atomicStatements() { return D1_APP_LIST_VISIBILITY_INDEX_STATEMENTS; },
    async apply(db) { await runD1AtomicSql(db, D1_APP_LIST_VISIBILITY_INDEX_STATEMENTS); },
  },
] as const satisfies readonly D1OpenTofuSchemaMigration[];

/**
 * v45 is replayed during destructive convergence. Once v54 has installed the
 * flat schema, replay must record the old ledger row without recreating the
 * retired kind-based table shape.
 */
async function d1ServiceFormRegistryReplayStatements(
  db: D1Database,
  objects?: D1SchemaObjects,
): Promise<readonly string[]> {
  const present = objects
    ? objects.tables.has("service_form_definitions")
    : await d1TableExists(db, "service_form_definitions");
  if (present) {
    const columns = await d1ColumnNames(db, "service_form_definitions");
    if (!columns.has("kind")) return [];
  }
  return D1_SERVICE_FORM_REGISTRY_STATEMENTS;
}

async function d1ServiceFormTakoformV0Statements(
  db: D1Database,
): Promise<readonly string[]> {
  const archiveTables = [
    "service_form_packages__takoform_v1alpha1",
    "service_form_definitions__takoform_v1alpha1",
    "service_form_activations__takoform_v1alpha1",
  ] as const;
  const archivePresence = await Promise.all(
    archiveTables.map((table) => d1TableExists(db, table)),
  );
  const archiveCount = archivePresence.filter(Boolean).length;
  if (archiveCount !== 0 && archiveCount !== archiveTables.length) {
    throw new Error(
      "TAKOFORM_V0_IDENTITY_SCHEMA_STATE_INVALID: only part of the retained v1alpha1 registry archive exists",
    );
  }
  const definitionColumns = await d1ColumnNames(db, "service_form_definitions");
  const hasLegacyShape =
    definitionColumns.has("api_version") &&
    definitionColumns.has("kind") &&
    definitionColumns.has("definition_version") &&
    !definitionColumns.has("type") &&
    !definitionColumns.has("version");
  const hasV0Shape =
    definitionColumns.has("type") &&
    definitionColumns.has("version") &&
    !definitionColumns.has("api_version") &&
    !definitionColumns.has("kind") &&
    !definitionColumns.has("definition_version");
  if (
    (archiveCount === 0 && !hasLegacyShape) ||
    (archiveCount === archiveTables.length && !hasV0Shape)
  ) {
    throw new Error(
      "TAKOFORM_V0_IDENTITY_SCHEMA_STATE_INVALID: Service Form registry columns do not match the v54 migration phase",
    );
  }
  if (await d1HasTakoformV0BlockingEvidence(db)) {
    throw new Error(TAKOFORM_V0_IDENTITY_MIGRATION_REQUIRED);
  }
  if (archiveCount === archiveTables.length) {
    const archiveEvidence = await db
      .prepare(
        `select case when (
           exists (
             select 1 from service_form_packages__takoform_v1alpha1 limit 1
           )
           or exists (
             select 1 from service_form_definitions__takoform_v1alpha1 limit 1
           )
           or exists (
             select 1 from service_form_activations__takoform_v1alpha1 limit 1
           )
         ) then 1 else 0 end as blocked`,
      )
      .first<{ readonly blocked: number }>();
    if (archiveEvidence?.blocked === 1) {
      throw new Error(TAKOFORM_V0_IDENTITY_MIGRATION_REQUIRED);
    }
    return [];
  }
  return D1_SERVICE_FORM_TAKOFORM_V0_STATEMENTS;
}

async function d1HasTakoformV0BlockingEvidence(
  db: D1Database,
): Promise<boolean> {
  const probes = [
    `select 1 as found from service_form_packages limit 1`,
    `select 1 as found from service_form_definitions limit 1`,
    `select 1 as found from service_form_activations limit 1`,
    `select 1 as found from resource_shapes
     where form_ref_json is not null or package_digest is not null
     limit 1`,
    `select 1 as found from resolution_locks
     where form_ref_json is not null
        or package_digest is not null
        or instr(coalesce(native_resources_json, ''), '"formRef"') > 0
     limit 1`,
    `select 1 as found from runs
     where instr(run_json, '"formRef"') > 0
     limit 1`,
    `select 1 as found from backups
     where instr(record_json, '"formRef"') > 0
     limit 1`,
  ] as const;
  for (const sql of probes) {
    const row = await db.prepare(sql).first<{ readonly found: number }>();
    if (row?.found === 1) return true;
  }
  return false;
}

async function d1ResourceOperationRecoveryStateStatements(
  db: D1Database,
): Promise<readonly string[]> {
  if (!(await d1TableExists(db, "resource_shapes"))) return [];
  const columns = await d1ColumnNames(db, "resource_shapes");
  return [
    ...(columns.has("revision")
      ? []
      : [
          `alter table resource_shapes
             add column revision integer not null default 0`,
        ]),
    ...(columns.has("pending_operation_json")
      ? []
      : [
          `alter table resource_shapes
             add column pending_operation_json text`,
        ]),
    ...(columns.has("last_operation_run_id")
      ? []
      : [
          `alter table resource_shapes
             add column last_operation_run_id text`,
        ]),
  ];
}

async function d1ResourceCapsuleOwnerStatements(
  db: D1Database,
): Promise<readonly string[]> {
  if (!(await d1TableExists(db, "resource_shapes"))) return [];
  const columns = await d1ColumnNames(db, "resource_shapes");
  return columns.has("owner_json")
    ? []
    : [`alter table resource_shapes add column owner_json text`];
}

async function d1ObservabilitySchemaStatements(
  db: D1Database,
): Promise<readonly string[]> {
  const metricsExists = await d1TableExists(
    db,
    "takosumi_observability_metrics",
  );
  const metricColumns = metricsExists
    ? await d1ColumnNames(db, "takosumi_observability_metrics")
    : new Set<string>();
  return [
    ...D1_OBSERVABILITY_TABLE_STATEMENTS,
    ...(metricsExists && !metricColumns.has("unit")
      ? [
          `alter table takosumi_observability_metrics
             add column unit text`,
        ]
      : []),
    ...D1_OBSERVABILITY_INDEX_STATEMENTS,
  ];
}

/**
 * v47/v48 added nullable Interface projections with ALTER TABLE on already
 * initialized databases. SQLite appends those columns, while a fresh current
 * database creates them before record_json/created_at/updated_at. The control
 * schema verifier intentionally treats column order as physical authority, so
 * converge the two layouts without changing row values.
 *
 * D1 batch() is the transaction boundary. The reserved temporary table is
 * excluded from maintenance-trigger recreation because it is renamed away
 * before the atomic batch commits; the canonical `interfaces` guard is
 * recreated by the maintenance wrapper.
 */
const D1_INTERFACE_CANONICAL_TABLE_CONVERGENCE_STATEMENTS = [
  `drop table if exists interfaces__takosumi_v49`,
  `create table interfaces__takosumi_v49 (
    id text primary key,
    workspace_id text not null,
    owner_kind text not null,
    owner_id text not null,
    name text not null,
    interface_type text not null,
    phase text not null,
    generation integer not null,
    resolved_revision integer not null,
    oauth_resource_uri text,
    form_ref_key text,
    form_schema_digest text,
    descriptor_name text,
    descriptor_version text,
    record_json text not null,
    created_at text not null,
    updated_at text not null
  )`,
  `insert into interfaces__takosumi_v49 (
     id, workspace_id, owner_kind, owner_id, name, interface_type, phase,
     generation, resolved_revision, oauth_resource_uri, form_ref_key,
     form_schema_digest, descriptor_name, descriptor_version, record_json,
     created_at, updated_at
   )
   select id, workspace_id, owner_kind, owner_id, name, interface_type, phase,
          generation, resolved_revision, oauth_resource_uri, form_ref_key,
          form_schema_digest, descriptor_name, descriptor_version, record_json,
          created_at, updated_at
   from interfaces`,
  `drop table interfaces`,
  `alter table interfaces__takosumi_v49 rename to interfaces`,
  `create unique index interfaces_active_name_unique
     on interfaces (workspace_id, owner_kind, owner_id, name)
     where phase <> 'Retired'`,
  `create index interfaces_workspace_type_phase_idx
     on interfaces (workspace_id, interface_type, phase)`,
  `create unique index interfaces_oauth_resource_claim_unique
     on interfaces (workspace_id, owner_kind, owner_id, oauth_resource_uri)
     where oauth_resource_uri is not null`,
  `create index interfaces_form_descriptor_idx
     on interfaces (
       workspace_id, form_ref_key, form_schema_digest,
       descriptor_name, descriptor_version
     ) where form_ref_key is not null`,
] as const;

/**
 * v1..v24 were historically executed from request-time bootstrap code. Two
 * live databases therefore have an identical immutable migration ledger but
 * different physical CREATE TABLE shapes (ALTER-appended columns and inline
 * UNIQUE constraints). Candidate migration must converge the physical schema,
 * not merely advance the ledger. Every rebuild is data preserving and the
 * complete set, including the v44 ledger insert, is one D1 batch transaction.
 */
const D1_PRE_GA_CANONICAL_SCHEMA_CONVERGENCE_STATEMENTS = [
  `drop table if exists capsule_compatibility_reports__takosumi_v44`,
  `create table capsule_compatibility_reports__takosumi_v44 (
    id text primary key,
    source_id text,
    installation_id text,
    source_snapshot_id text not null,
    level text not null,
    findings_json text not null,
    providers_json text not null,
    resources_json text not null,
    data_sources_json text not null,
    provisioners_json text not null,
    root_module_variables_json text not null default '[]',
    root_module_outputs_json text not null default '[]',
    created_at text not null
  )`,
  `insert into capsule_compatibility_reports__takosumi_v44 (
     id, source_id, installation_id, source_snapshot_id, level,
     findings_json, providers_json, resources_json, data_sources_json,
     provisioners_json, root_module_variables_json, root_module_outputs_json,
     created_at
   ) select id, source_id, installation_id, source_snapshot_id, level,
            findings_json, providers_json, resources_json, data_sources_json,
            provisioners_json, root_module_variables_json,
            root_module_outputs_json, created_at
     from capsule_compatibility_reports`,
  `drop table capsule_compatibility_reports`,
  `alter table capsule_compatibility_reports__takosumi_v44
   rename to capsule_compatibility_reports`,
  `create index capsule_compatibility_reports_source_snapshot_idx
   on capsule_compatibility_reports (source_snapshot_id)`,
  `create index capsule_compatibility_reports_source_idx
   on capsule_compatibility_reports (source_id)`,
  `create index capsule_compatibility_reports_installation_idx
   on capsule_compatibility_reports (installation_id)`,
  `create index capsule_compatibility_reports_level_idx
   on capsule_compatibility_reports (level)`,

  `drop table if exists resolution_locks__takosumi_v44`,
  `create table resolution_locks__takosumi_v44 (
    resource_id text primary key,
    selected_implementation text not null,
    target_pool text,
    target text not null,
    target_snapshot_json text,
    implementation_snapshot_json text,
    implementation_plugin text,
    implementation_options_json text,
    implementation_fingerprint text,
    locked integer not null,
    reason_json text not null,
    portability text,
    native_resources_json text,
    locked_at text not null,
    updated_at text not null
  )`,
  `insert into resolution_locks__takosumi_v44 (
     resource_id, selected_implementation, target_pool, target,
     target_snapshot_json, implementation_snapshot_json,
     implementation_plugin, implementation_options_json,
     implementation_fingerprint, locked, reason_json, portability,
     native_resources_json, locked_at, updated_at
   ) select resource_id, selected_implementation, target_pool, target,
            target_snapshot_json, implementation_snapshot_json,
            implementation_plugin, implementation_options_json,
            implementation_fingerprint, locked, reason_json, portability,
            native_resources_json, locked_at, updated_at
     from resolution_locks`,
  `drop table resolution_locks`,
  `alter table resolution_locks__takosumi_v44 rename to resolution_locks`,

  `drop table if exists resource_shapes__takosumi_v44`,
  `create table resource_shapes__takosumi_v44 (
    id text primary key,
    space_id text not null,
    project text,
    environment text,
    kind text not null,
    name text not null,
    managed_by text not null,
    spec_json text not null,
    phase text not null,
    generation integer not null,
    observed_generation integer not null,
    outputs_json text,
    execution_json text,
    state_adoption_json text,
    conditions_json text,
    labels_json text,
    created_at text not null,
    updated_at text not null,
    observation_lease_id text,
    observation_claimed_at text,
    last_observation_attempt_at text
  )`,
  `insert into resource_shapes__takosumi_v44 (
     id, space_id, project, environment, kind, name, managed_by, spec_json,
     phase, generation, observed_generation, outputs_json, execution_json,
     state_adoption_json, conditions_json, labels_json, created_at, updated_at,
     observation_lease_id, observation_claimed_at,
     last_observation_attempt_at
   ) select id, space_id, project, environment, kind, name, managed_by,
            spec_json, phase, generation, observed_generation, outputs_json,
            execution_json, state_adoption_json, conditions_json, labels_json,
            created_at, updated_at, observation_lease_id,
            observation_claimed_at, last_observation_attempt_at
     from resource_shapes`,
  `drop table resource_shapes`,
  `alter table resource_shapes__takosumi_v44 rename to resource_shapes`,
  `create unique index resource_shapes_space_kind_name_unique
   on resource_shapes (space_id, kind, name)`,
  `create index resource_shapes_space_idx on resource_shapes (space_id)`,
  `create index resource_shapes_space_created_id_idx
   on resource_shapes (space_id, created_at, id)`,
  `create index resource_shapes_ready_kind_created_id_idx
   on resource_shapes (kind, phase, created_at, id)`,
  `create index resource_shapes_observation_due_idx
   on resource_shapes (
     phase, last_observation_attempt_at, observation_claimed_at, id
   )`,

  `drop table if exists runs__takosumi_v44`,
  `create table runs__takosumi_v44 (
    id text primary key,
    run_group_id text,
    space_id text not null,
    source_id text,
    installation_id text,
    environment text,
    type text not null,
    status text not null,
    lease_token text,
    heartbeat_at integer,
    run_json text not null,
    created_at text not null default ""
  )`,
  `insert into runs__takosumi_v44 (
     id, run_group_id, space_id, source_id, installation_id, environment,
     type, status, lease_token, heartbeat_at, run_json, created_at
   ) select id, run_group_id, space_id, source_id, installation_id,
            environment, type, status, lease_token, heartbeat_at, run_json,
            created_at
     from runs`,
  `drop table runs`,
  `alter table runs__takosumi_v44 rename to runs`,
  `create index runs_space_idx on runs (space_id)`,
  `create index runs_source_idx on runs (source_id)`,
  `create index runs_installation_idx on runs (installation_id)`,
  `create index runs_installation_created_at_idx
   on runs (installation_id, created_at)`,
  `create index runs_type_idx on runs (type)`,
  `create index runs_created_at_idx on runs (created_at)`,

  `drop table if exists state_versions__takosumi_v44`,
  `create table state_versions__takosumi_v44 (
    id text primary key,
    space_id text not null,
    installation_id text not null,
    environment text not null,
    generation integer not null,
    object_key text not null,
    digest text not null,
    created_by_run_id text not null,
    created_at text not null
  )`,
  `insert into state_versions__takosumi_v44 (
     id, space_id, installation_id, environment, generation, object_key,
     digest, created_by_run_id, created_at
   ) select id, space_id, installation_id, environment, generation,
            object_key, digest, created_by_run_id, created_at
     from state_versions`,
  `drop table state_versions`,
  `alter table state_versions__takosumi_v44 rename to state_versions`,
  `create unique index state_versions_installation_environment_generation_unique
   on state_versions (installation_id, environment, generation)`,
  `create index state_versions_installation_idx
   on state_versions (installation_id)`,

  `drop table if exists workspaces__takosumi_v44`,
  `create table workspaces__takosumi_v44 (
    id text primary key,
    handle text not null,
    record_json text not null,
    created_at text not null,
    updated_at text not null
  )`,
  `insert into workspaces__takosumi_v44 (
     id, handle, record_json, created_at, updated_at
   ) select id, handle, record_json, created_at, updated_at from workspaces`,
  `drop table workspaces`,
  `alter table workspaces__takosumi_v44 rename to workspaces`,
  `create unique index workspaces_handle_unique on workspaces (handle)`,
] as const;

const D1_WORKSPACE_MEMBERS_CREATE_STATEMENTS = [
  `create table if not exists workspace_members (
    id text primary key,
    workspace_id text not null,
    account_id text not null,
    status text not null,
    record_json text not null,
    created_at text not null,
    updated_at text not null
  )`,
  `create unique index if not exists workspace_members_workspace_account_unique
   on workspace_members (workspace_id, account_id)`,
  `create index if not exists workspace_members_workspace_status_idx
   on workspace_members (workspace_id, status)`,
  `create index if not exists workspace_members_account_status_idx
   on workspace_members (account_id, status)`,
  `insert into workspace_members (
     id, workspace_id, account_id, status, record_json, created_at, updated_at
   )
   select
     'wsm_' || id || '_' || json_extract(record_json, '$.ownerUserId'),
     id,
     json_extract(record_json, '$.ownerUserId'),
     'active',
     json_object(
       'id', 'wsm_' || id || '_' || json_extract(record_json, '$.ownerUserId'),
       'workspaceId', id,
       'accountId', json_extract(record_json, '$.ownerUserId'),
       'roles', json_array('owner'),
       'status', 'active',
       'createdAt', created_at,
       'updatedAt', updated_at
     ),
     created_at,
     updated_at
   from workspaces
   where nullif(json_extract(record_json, '$.ownerUserId'), '') is not null
   on conflict(workspace_id, account_id) do nothing`,
] as const;

async function d1EnsureColumnStatements(
  db: D1Database,
  table: string,
  column: string,
  definition: string,
): Promise<readonly string[]> {
  if (!(await d1TableExists(db, table))) return [];
  const columns = await d1ColumnNames(db, table);
  return columns.has(column)
    ? []
    : [`alter table ${table} add column ${column} ${definition}`];
}

async function d1ResolutionLockIdentityStatements(
  db: D1Database,
): Promise<readonly string[]> {
  const definitions = [
    ["target_pool", "text"],
    ["target_snapshot_json", "text"],
    ["implementation_snapshot_json", "text"],
    ["implementation_plugin", "text"],
    ["implementation_options_json", "text"],
    ["implementation_fingerprint", "text"],
  ] as const;
  const statements: string[] = [];
  for (const [column, definition] of definitions) {
    statements.push(
      ...(await d1EnsureColumnStatements(
        db,
        "resolution_locks",
        column,
        definition,
      )),
    );
  }
  return statements;
}

async function d1CompatibilityAutoRewriteRetireStatements(
  db: D1Database,
): Promise<readonly string[]> {
  const columns = await d1ColumnNames(db, "capsule_compatibility_reports");
  if (columns.size === 0) return [];
  const clearsLegacyPointers =
    columns.has("normalized_object_key") && columns.has("normalized_digest");
  return [
    clearsLegacyPointers
      ? `update capsule_compatibility_reports
         set level = 'ready',
             normalized_object_key = null,
             normalized_digest = null
         where level = 'auto_capsulized'`
      : `update capsule_compatibility_reports
         set level = 'ready'
         where level = 'auto_capsulized'`,
    `update capsules
     set record_json = json_set(
       record_json,
       '$.compatibilityStatus',
       'ready'
     )
     where json_extract(record_json, '$.compatibilityStatus') = 'auto_capsulized'`,
  ];
}

async function d1ConnectionSecretPartitionBackfillStatements(
  db: D1Database,
): Promise<readonly string[]> {
  if (!(await d1TableExists(db, "connections"))) return [];
  const statements = [
    `update connections
     set connection_json = json_set(
       connection_json,
       '$.secretPartition',
       case
         when json_extract(connection_json, '$.kind') in ('source_git_https_token', 'source_git_ssh_key')
           then 'source:git'
         when lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) = 'cloudflare'
           or lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) like '%/cloudflare/cloudflare'
           then 'cloudflare'
         when lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) = 'aws'
           or lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) like '%/hashicorp/aws'
           then 'aws'
         when lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) in ('google', 'gcp')
           or lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) like '%/hashicorp/google'
           or lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) like '%/hashicorp/google-beta'
           then 'gcp'
         when lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) in ('kubernetes', 'helm')
           or lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) like '%/hashicorp/kubernetes'
           or lower(coalesce(json_extract(connection_json, '$.providerSource'), json_extract(connection_json, '$.provider'), provider)) like '%/hashicorp/helm'
           then 'k8s'
         else 'local-adapters'
       end
     )
     where nullif(json_extract(connection_json, '$.secretPartition'), '') is null`,
  ];
  if (await d1TableExists(db, "secret_blobs")) {
    statements.push(
      `update secret_blobs
       set kind = (
             select json_extract(connection_json, '$.secretPartition')
             from connections
             where connections.id = secret_blobs.connection_id
           ),
           blob_json = json_set(
             blob_json,
             '$.kind',
             (
               select json_extract(connection_json, '$.secretPartition')
               from connections
               where connections.id = secret_blobs.connection_id
             )
           )
       where exists (
         select 1 from connections
         where connections.id = secret_blobs.connection_id
           and nullif(json_extract(connection_json, '$.secretPartition'), '') is not null
       )`,
    );
  }
  return statements;
}

async function d1InstallConfigVariableDefaultStatements(
  db: D1Database,
): Promise<readonly D1PreparedStatement[]> {
  if (!(await d1TableExists(db, "install_configs"))) return [];
  const rows = await db
    .prepare(`select id, record_json from install_configs`)
    .all<{ readonly id: string; readonly record_json: string }>();
  const statements: D1PreparedStatement[] = [];
  for (const row of rows.results ?? []) {
    const normalized = normalizedInstallConfigVariableDefaults(row);
    if (normalized === null) continue;
    statements.push(
      db
        .prepare(`update install_configs set record_json = ? where id = ?`)
        .bind(normalized, row.id),
    );
  }
  return statements;
}

function normalizedInstallConfigVariableDefaults(row: {
  readonly id: string;
  readonly record_json: string;
}): string | null {
  let record: Record<string, unknown>;
  try {
    record = JSON.parse(row.record_json) as Record<string, unknown>;
  } catch {
    throw new Error(`InstallConfig ${row.id} contains invalid JSON`);
  }
  const presentation = record.variablePresentation;
  if (!Array.isArray(presentation)) return null;
  let changed = false;
  const normalized = presentation.map((entry) => {
    if (
      !entry ||
      typeof entry !== "object" ||
      Array.isArray(entry) ||
      typeof (entry as { readonly defaultValue?: unknown }).defaultValue !==
        "string"
    ) {
      return entry;
    }
    changed = true;
    const value = (entry as { readonly defaultValue: string }).defaultValue;
    const defaultValue =
      value === "service-name"
        ? { source: "capsule_name" }
        : value === "service-name-with-workspace" ||
            value === "service-name-with-space"
          ? { source: "workspace_scoped_capsule_name" }
          : { source: "literal", value };
    return { ...entry, defaultValue };
  });
  return changed
    ? JSON.stringify({ ...record, variablePresentation: normalized })
    : null;
}

async function d1ResourceObservationScheduleLeaseStatements(
  db: D1Database,
): Promise<readonly string[]> {
  if (!(await d1TableExists(db, "resource_shapes"))) return [];
  const columns = await d1ColumnNames(db, "resource_shapes");
  const statements: string[] = [];
  if (!columns.has("observation_lease_id")) {
    statements.push(
      `alter table resource_shapes add column observation_lease_id text`,
    );
  }
  if (!columns.has("observation_claimed_at")) {
    statements.push(
      `alter table resource_shapes add column observation_claimed_at text`,
    );
  }
  if (!columns.has("last_observation_attempt_at")) {
    statements.push(
      `alter table resource_shapes add column last_observation_attempt_at text`,
    );
  }
  statements.push(
    `create index if not exists resource_shapes_observation_due_idx
     on resource_shapes (
       phase, last_observation_attempt_at, observation_claimed_at, id
     )`,
  );
  return statements;
}

async function d1ResourceExactFormIdentityStatements(
  db: D1Database,
): Promise<readonly string[]> {
  const statements: string[] = [];
  if (await d1TableExists(db, "resource_shapes")) {
    const columns = await d1ColumnNames(db, "resource_shapes");
    if (!columns.has("form_ref_json")) {
      statements.push(
        `alter table resource_shapes add column form_ref_json text`,
      );
    }
    if (!columns.has("package_digest")) {
      statements.push(
        `alter table resource_shapes add column package_digest text`,
      );
    }
    statements.push(
      `create index if not exists resource_shapes_unpinned_form_kind_id_idx
       on resource_shapes (kind, id) where form_ref_json is null`,
      `create trigger if not exists resource_shapes_form_identity_pair_insert
       before insert on resource_shapes
       when (new.form_ref_json is null) <> (new.package_digest is null)
       begin
         select raise(abort, 'Resource form identity must be a complete pair');
       end`,
      `create trigger if not exists resource_shapes_form_identity_pair_update
       before update of form_ref_json, package_digest on resource_shapes
       when (new.form_ref_json is null) <> (new.package_digest is null)
       begin
         select raise(abort, 'Resource form identity must be a complete pair');
       end`,
    );
  }
  if (await d1TableExists(db, "resolution_locks")) {
    const columns = await d1ColumnNames(db, "resolution_locks");
    if (!columns.has("form_ref_json")) {
      statements.push(
        `alter table resolution_locks add column form_ref_json text`,
      );
    }
    if (!columns.has("package_digest")) {
      statements.push(
        `alter table resolution_locks add column package_digest text`,
      );
    }
    statements.push(
      `create index if not exists resolution_locks_unpinned_form_resource_idx
       on resolution_locks (resource_id) where form_ref_json is null`,
      `create trigger if not exists resolution_locks_form_identity_pair_insert
       before insert on resolution_locks
       when (new.form_ref_json is null) <> (new.package_digest is null)
       begin
         select raise(abort, 'ResolutionLock form identity must be a complete pair');
       end`,
      `create trigger if not exists resolution_locks_form_identity_pair_update
       before update of form_ref_json, package_digest on resolution_locks
       when (new.form_ref_json is null) <> (new.package_digest is null)
       begin
         select raise(abort, 'ResolutionLock form identity must be a complete pair');
       end`,
    );
  }
  return statements;
}

async function normalizeD1InstallConfigVariableDefaults(
  db: D1Database,
): Promise<void> {
  if (!(await d1TableExists(db, "install_configs"))) return;
  const rows = await db
    .prepare(`select id, record_json from install_configs`)
    .all<{ readonly id: string; readonly record_json: string }>();
  for (const row of rows.results ?? []) {
    let record: Record<string, unknown>;
    try {
      record = JSON.parse(row.record_json) as Record<string, unknown>;
    } catch {
      throw new Error(`InstallConfig ${row.id} contains invalid JSON`);
    }
    const presentation = record.variablePresentation;
    if (!Array.isArray(presentation)) continue;
    let changed = false;
    const normalized = presentation.map((entry) => {
      if (
        !entry ||
        typeof entry !== "object" ||
        Array.isArray(entry) ||
        typeof (entry as { readonly defaultValue?: unknown }).defaultValue !==
          "string"
      ) {
        return entry;
      }
      changed = true;
      const value = (entry as { readonly defaultValue: string }).defaultValue;
      const defaultValue =
        value === "service-name"
          ? { source: "capsule_name" }
          : value === "service-name-with-workspace" ||
              value === "service-name-with-space"
            ? { source: "workspace_scoped_capsule_name" }
            : { source: "literal", value };
      return { ...entry, defaultValue };
    });
    if (!changed) continue;
    await db
      .prepare(`update install_configs set record_json = ? where id = ?`)
      .bind(
        JSON.stringify({ ...record, variablePresentation: normalized }),
        row.id,
      )
      .run();
  }
}

/**
 * P4 helper: rename a D1 column only when the legacy column exists and the
 * target does not (idempotent on fresh / already-migrated databases, no-op when
 * the table is absent).
 */
async function renameD1ColumnIfNeeded(
  db: D1Database,
  table: string,
  from: string,
  to: string,
): Promise<void> {
  if (!(await d1TableExists(db, table))) return;
  const columns = await d1ColumnNames(db, table);
  if (columns.has(from) && !columns.has(to)) {
    await db
      .prepare(`alter table ${table} rename column ${from} to ${to}`)
      .run();
  }
}

/**
 * P4 helper: rename a top-level key inside a JSON text column (replacement
 * semantics — set the new key from the old value, then drop the old key). Only
 * rows that actually carry the legacy key are touched, so it is idempotent and a
 * no-op once converged (or when the table is absent).
 */
async function renameD1JsonKey(
  db: D1Database,
  table: string,
  fromKey: string,
  toKey: string,
  column = "record_json",
): Promise<void> {
  if (!(await d1TableExists(db, table))) return;
  await db
    .prepare(
      `update ${table}
       set ${column} = json_remove(
         json_set(${column}, '$.${toKey}', json_extract(${column}, '$.${fromKey}')),
         '$.${fromKey}'
       )
       where json_extract(${column}, '$.${fromKey}') is not null`,
    )
    .run();
}

/**
 * Create the ledger table when it is missing. An existing ledger was already
 * read and validated by {@link readD1SchemaMigrationLedgerRows}, so this issues
 * no statement at all on an established database.
 */
async function ensureD1SchemaMigrationLedger(
  db: D1Database,
  objects: D1SchemaObjects,
): Promise<void> {
  if (objects.tables.has("schema_migrations")) return;
  await db
    .prepare(
      `create table if not exists schema_migrations (
      version integer primary key,
      name text not null,
      checksum text not null,
      applied_at text not null
    )`,
    )
    .run();
  objects.add("table", "schema_migrations");
  assertD1SchemaMigrationLedgerShape(
    await d1ColumnInfo(db, "schema_migrations"),
  );
}

/**
 * Read the whole migration ledger in one statement. An absent table is the
 * fresh-database case and yields an empty ledger rather than an error. Every
 * decision the bootstrap makes about applied migrations comes from this one
 * snapshot instead of a `select ... where version = ?` per catalog entry.
 */
async function readD1SchemaMigrationLedgerRows(
  db: D1Database,
  objects: D1SchemaObjects,
): Promise<readonly D1SchemaMigrationRow[]> {
  if (!objects.tables.has("schema_migrations")) return [];
  assertD1SchemaMigrationLedgerShape(
    await d1ColumnInfo(db, "schema_migrations"),
  );
  const rows = await db
    .prepare(
      `select version, name, checksum, applied_at
      from schema_migrations
      order by version`,
    )
    .all<D1SchemaMigrationRow>();
  return rows.results ?? [];
}

function assertD1SchemaMigrationLedgerShape(
  rows: readonly D1TableInfoRow[],
): void {
  const info = new Map(rows.map((row) => [row.name, row]));
  const version = info.get("version");
  const name = info.get("name");
  const checksum = info.get("checksum");
  const appliedAt = info.get("applied_at");
  if (
    !version ||
    version.pk !== 1 ||
    d1ColumnType(version) !== "integer" ||
    !name ||
    name.notnull !== 1 ||
    d1ColumnType(name) !== "text" ||
    !checksum ||
    checksum.notnull !== 1 ||
    d1ColumnType(checksum) !== "text" ||
    !appliedAt ||
    appliedAt.notnull !== 1 ||
    d1ColumnType(appliedAt) !== "text"
  ) {
    throw new Error(
      "D1 OpenTofu schema_migrations table does not match the canonical ledger shape",
    );
  }
}

type D1SchemaMigrationRow = {
  readonly version: number;
  readonly name: string;
  readonly checksum: string;
  readonly applied_at: string;
};

const D1_RUNTIME_INDEX_PROJECTION = `json_object('name', indexes.name, 'unique', indexes."unique", 'partial', indexes.partial,
  'columns', (select json_group_array(name) from (select name from pragma_index_info(indexes.name) order by seqno)),
  'sql', (select sql from sqlite_master where type = 'index' and name = indexes.name),
  'xinfo', (select json_group_array(json_object('seqno', seqno, 'cid', cid, 'name', name, 'desc', "desc", 'coll', coll, 'key', "key"))
    from (select * from pragma_index_xinfo(indexes.name) order by seqno)))`;
const D1_BACKUP_OWNER_INDEX_PROJECTION = `(select json_group_array(${D1_RUNTIME_INDEX_PROJECTION})
  from pragma_index_list('backups') indexes where indexes.name in ('backups_created_by_run_id_idx', 'backups_legacy_created_by_run_text_idx'))`;

/** Cold readiness co-reads structures; warm Workspace reads stay one statement. */
const D1_RUNTIME_STRUCTURE_PROJECTION = `(
  select json_group_array(json_object('name', master.name, 'sql', master.sql,
    'columns', (select json_group_array(json_object('name', name, 'type', type, 'notnull', "notnull", 'pk', pk, 'defaultValue', dflt_value)) from pragma_table_xinfo(master.name)),
    'indexes', (select json_group_array(${D1_RUNTIME_INDEX_PROJECTION}) from pragma_index_list(master.name) indexes),
    'foreignKeys', (select count(*) from pragma_foreign_key_list(master.name))))
  from sqlite_master master where master.type = 'table' and master.name in (
    'workspaces', 'workspace_members', 'interface_bindings', 'interface_links', 'scheduled_sweep_cursors',
    'capsules', 'capsule_members', 'capsule_ownership_transfers', 'app_credential_mint_leases', 'connections', 'usage_events', 'credential_mint_events', 'account_billing_bindings',
    'workspace_billing_intents', 'workspace_billing_bindings',
    'identity_reconciliation_operations', 'identity_reconciliation_events', 'backups',
    'workspace_financial_sources','workspace_financial_events','workspace_financial_materializations','workspace_financial_receipts')
)`;

type D1RuntimeIndex = {
  readonly name: string;
  readonly unique: number;
  readonly partial: number;
  readonly columns: readonly (string | null)[];
  readonly sql: string | null;
  readonly xinfo: readonly { readonly seqno: number; readonly cid: number; readonly name: string | null; readonly desc: number; readonly coll: string; readonly key: number }[];
};
type D1RuntimeStructure = {
  readonly name: string;
  readonly sql: string | null;
  readonly columns: readonly { readonly name: string; readonly type: string; readonly notnull: number; readonly pk: number; readonly defaultValue: string | null }[];
  readonly indexes: readonly D1RuntimeIndex[];
  readonly foreignKeys: number;
};

/** Normalize SQL syntax only. Quoted JSON paths/string literals retain every
 * byte and case: lowercasing them could qualify a different owner expression. */
function normalizedD1IndexSql(value: string | null): string | null {
  if (typeof value !== "string") return null;
  let result = "", quote = "";
  for (let i = 0; i < value.length; i++) {
    const character = value[i]!;
    if (quote) {
      result += character;
      if (character === quote) {
        if (value[i + 1] === quote) result += value[++i];
        else quote = "";
      }
    } else if (character === "'" || character === '"') {
      quote = character;
      result += character;
    } else if (/\s/u.test(character)) {
      if (result && !result.endsWith(" ")) result += " ";
    } else result += character.toLowerCase();
  }
  return result.trim().replace(/^create (unique )?index if not exists /u, "create $1index ");
}

function validateD1BackupOwnerIndexes(indexes: readonly D1RuntimeIndex[]): void {
  const expected = [
    { name: "backups_created_by_run_id_idx", cid: 4, column: "created_by_run_id" },
    { name: "backups_legacy_created_by_run_text_idx", cid: -2, column: null },
  ] as const;
  for (const [position, identity] of expected.entries()) {
    const found = indexes.filter(index => index.name === identity.name);
    const index = found[0];
    const xinfo = [
      { seqno: 0, cid: identity.cid, name: identity.column, desc: 0, coll: "BINARY", key: 1 },
      { seqno: 1, cid: -1, name: null, desc: 0, coll: "BINARY", key: 0 },
    ];
    if (found.length !== 1 || !index || index.unique !== 0 || index.partial !== 0 ||
      stableStringify(index.columns) !== stableStringify([identity.column]) ||
      normalizedD1IndexSql(index.sql) !== normalizedD1IndexSql(D1_BACKUP_OWNER_INDEX_STATEMENTS[position]!) ||
      stableStringify(index.xinfo) !== stableStringify(xinfo)) throw new Error("D1 OpenTofu predeployed schema verification failed");
  }
}

function validateD1RuntimeStructures(value: unknown, head: number): void {
  const tables = new Map(parseD1JsonArray<D1RuntimeStructure>(value, "runtime structures").map((table) => [table.name, table]));
  type Column = readonly [name: string, type: "text" | "integer", notnull: number, pk?: number];
  const check = (name: string, expected: readonly Column[], indexes: readonly (readonly [string, readonly string[], number?])[] = []) => {
    const table = tables.get(name);
    if (!table || table.columns.length !== expected.length || expected.some(([columnName, type, required, pk = 0]) => {
      const column = table.columns.find((item) => item.name === columnName);
      return !column || column.type.toLowerCase() !== type || column.notnull !== required || column.pk !== pk;
    }) || indexes.some(([indexName, columns, partial = 0]) => !table.indexes.some((index) => index.name === indexName && index.unique === 1 && index.partial === partial && stableStringify(index.columns) === stableStringify(columns))) ||
      ((name === "interface_links" || name === "capsule_members" || name === "capsule_ownership_transfers" || name === "app_credential_mint_leases" || name === "account_billing_bindings" || name.startsWith("identity_reconciliation_") || name.startsWith("workspace_financial_")) && table.foreignKeys !== 0)) throw new Error("D1 OpenTofu predeployed schema verification failed");
  };
  check("workspaces", [["id", "text", 0, 1], ["handle", "text", 1], ["record_json", "text", 1], ["created_at", "text", 1], ["updated_at", "text", 1],
    ["owner_user_id", "text", 0], ["workspace_type", "text", 0], ["personal_bootstrap_owner_id", "text", 0], ["management_state", "text", 1], ["management_epoch", "integer", 1]],
    [["workspaces_handle_unique", ["handle"]], ["workspaces_personal_bootstrap_owner_unique", ["personal_bootstrap_owner_id"], 1]]);
  check("workspace_members", [["id", "text", 0, 1], ["workspace_id", "text", 1], ["account_id", "text", 1], ["status", "text", 1], ["record_json", "text", 1], ["created_at", "text", 1], ["updated_at", "text", 1]],
    [["workspace_members_workspace_account_unique", ["workspace_id", "account_id"]]]);
  check("interface_bindings", [["id", "text", 0, 1], ["workspace_id", "text", 1], ["interface_id", "text", 1], ["subject_kind", "text", 1], ["subject_id", "text", 1],
    ["phase", "text", 1], ["generation", "integer", 1], ["record_json", "text", 1], ["created_at", "text", 1], ["updated_at", "text", 1]],
    [["interface_bindings_active_subject_unique", ["interface_id", "subject_kind", "subject_id"], 1]]);
  if (head >= 76) {
    check("interface_links", [["id", "text", 0, 1], ["generation", "integer", 1], ["consumer_capsule_id", "text", 1], ["requirement_key", "text", 1],
      ["provider_interface_id", "text", 1], ["provider_capsule_id", "text", 1], ["state", "text", 1], ["record_json", "text", 1], ["created_at", "text", 1], ["updated_at", "text", 1]],
      [["interface_links_current_consumer_requirement_unique", ["consumer_capsule_id", "requirement_key"], 1]]);
    const indexes = tables.get("interface_links")!.indexes;
    for (const [position, name, columns, cids, unique, partial] of [
      [1, "interface_links_current_consumer_requirement_unique", ["consumer_capsule_id", "requirement_key"], [2, 3], 1, 1],
      [2, "interface_links_consumer_lineage_idx", ["consumer_capsule_id", "requirement_key", "generation"], [2, 3, 1], 0, 0],
      [3, "interface_links_provider_interface_idx", ["provider_interface_id"], [4], 0, 0],
      [4, "interface_links_provider_capsule_idx", ["provider_capsule_id"], [5], 0, 0],
    ] as const) {
      const found = indexes.filter((index) => index.name === name), index = found[0];
      const xinfo = [...columns.map((column, offset) => ({ seqno: offset, cid: cids[offset], name: column, desc: 0, coll: "BINARY", key: 1 })),
        { seqno: columns.length, cid: -1, name: null, desc: 0, coll: "BINARY", key: 0 }];
      if (found.length !== 1 || !index || index.unique !== unique || index.partial !== partial ||
        stableStringify(index.columns) !== stableStringify(columns) || stableStringify(index.xinfo) !== stableStringify(xinfo) ||
        normalizedD1IndexSql(index.sql) !== normalizedD1IndexSql(D1_INTERFACE_LINK_STATEMENTS[position])) {
        throw new Error("D1 OpenTofu predeployed schema verification failed");
      }
    }
  }
  if (head >= 77) {
    const hasColumns = (name: string, expected: readonly Column[]) => {
      const table = tables.get(name);
      if (!table || expected.some(([columnName, type, required, pk = 0]) => {
        const column = table.columns.find(item => item.name === columnName);
        return !column || column.type.toLowerCase() !== type || column.notnull !== required || column.pk !== pk;
      })) throw new Error("D1 OpenTofu predeployed schema verification failed");
    };
    hasColumns("capsules", [["owner_account_id", "text", 0], ["ownership_epoch", "integer", 1], ["management_state", "text", 1], ["management_epoch", "integer", 1], ["storage_root", "text", 0]]);
    hasColumns("connections", [["owner_account_id", "text", 0]]);
    hasColumns("usage_events", [["payer_account_id", "text", 0]]);
    hasColumns("credential_mint_events", [["actor_account_id", "text", 0], ["connection_owner_account_id", "text", 0], ["ownership_epoch", "integer", 0]]);
    check("capsule_members", [["capsule_id", "text", 1, 1], ["account_id", "text", 1, 2], ["status", "text", 1], ["added_by", "text", 0], ["created_at", "text", 1], ["updated_at", "text", 1]]);
    check("account_billing_bindings", [["account_id", "text", 0, 1], ["billing_authority", "text", 1], ["billing_ref", "text", 1], ["organization_ref", "text", 0], ["created_at", "text", 1], ["updated_at", "text", 1]]);
    for (const [name, statement] of [["capsule_members", D1_APP_OWNERSHIP_STATEMENTS[5]], ["account_billing_bindings", D1_APP_OWNERSHIP_STATEMENTS[12]]] as const) {
      if (normalizedD1IndexSql(tables.get(name)?.sql ?? null) !== normalizedD1IndexSql(statement)) throw new Error("D1 OpenTofu predeployed schema verification failed");
    }
    for (const [name, column, expected] of [
      ["capsules", "ownership_epoch", "0"], ["capsules", "management_state", "'active'"], ["capsules", "management_epoch", "0"],
    ] as const) {
      if (tables.get(name)?.columns.find(item => item.name === column)?.defaultValue !== expected) throw new Error("D1 OpenTofu predeployed schema verification failed");
    }
    const memberIndex = tables.get("capsule_members")!.indexes.find(index => index.name === "capsule_members_account_status_idx");
    if (!memberIndex || memberIndex.unique !== 0 || memberIndex.partial !== 0 || stableStringify(memberIndex.columns) !== stableStringify(["account_id", "status"]) ||
      normalizedD1IndexSql(memberIndex.sql) !== normalizedD1IndexSql(D1_APP_OWNERSHIP_STATEMENTS[6])) throw new Error("D1 OpenTofu predeployed schema verification failed");

  }
  if (head >= 78) {
    check("capsule_ownership_transfers", [["id", "text", 0, 1], ["capsule_id", "text", 1],
      ["from_account_id", "text", 1], ["to_account_id", "text", 1], ["ownership_epoch", "integer", 1],
      ["drain_management_epoch", "integer", 0], ["state", "text", 1], ["created_at", "text", 1],
      ["updated_at", "text", 1]],
      [["capsule_ownership_transfers_one_pending", ["capsule_id"], 1]]);
    check("app_credential_mint_leases", [["id", "text", 0, 1], ["capsule_id", "text", 1],
      ["run_id", "text", 1], ["owner_account_id", "text", 1], ["ownership_epoch", "integer", 1],
      ["management_epoch", "integer", 1], ["actor_account_ids_json", "text", 1], ["expires_at", "integer", 1],
      ["created_at", "text", 1]]);
    const mintLeases = tables.get("app_credential_mint_leases")!;
    const mintLeaseIndex = mintLeases.indexes.find((index) => index.name === "app_credential_mint_leases_capsule_expiry");
    if (normalizedD1IndexSql(mintLeases.sql) !== normalizedD1IndexSql(
      D1_APP_CREDENTIAL_MINT_LEASE_SCHEMA[0].replace(/^create table if not exists /u, "create table ")) ||
      !mintLeaseIndex || mintLeaseIndex.unique !== 0 || mintLeaseIndex.partial !== 0 ||
      stableStringify(mintLeaseIndex.columns) !== stableStringify(["capsule_id", "expires_at"]) ||
      normalizedD1IndexSql(mintLeaseIndex.sql) !== normalizedD1IndexSql(D1_APP_CREDENTIAL_MINT_LEASE_SCHEMA[1])) {
      throw new Error("D1 OpenTofu predeployed schema verification failed");
    }
    const transfer = tables.get("capsule_ownership_transfers")!;
    if (normalizedD1IndexSql(transfer.sql) !== normalizedD1IndexSql(
      D1_APP_OWNERSHIP_TRANSFER_SCHEMA[0].replace(/^create table if not exists /u, "create table "))) {
      throw new Error("D1 OpenTofu predeployed schema verification failed");
    }
    for (const [position, name, columns, unique, partial] of [
      [1, "capsule_ownership_transfers_one_pending", ["capsule_id"], 1, 1],
      [2, "capsule_ownership_transfers_recipient", ["to_account_id", "state"], 0, 0],
    ] as const) {
      const index = transfer.indexes.find((item) => item.name === name);
      if (!index || index.unique !== unique || index.partial !== partial ||
        stableStringify(index.columns) !== stableStringify(columns) ||
        normalizedD1IndexSql(index.sql) !== normalizedD1IndexSql(D1_APP_OWNERSHIP_TRANSFER_SCHEMA[position])) {
        throw new Error("D1 OpenTofu predeployed schema verification failed");
      }
    }
  }
  if (head >= 79) {
    // Older tables keep history-dependent physical column order, so qualify the
    // key column names and the exact DDL rather than column ids.
    for (const [position, tableName, name, columns] of [
      [0, "usage_events", "usage_events_workspace_created_idx", ["workspace_id", "created_at", "id"]],
      [1, "backups", "backups_space_created_idx", ["space_id", "created_at", "id"]],
      [2, "capsules", "capsules_space_source_idx", ["space_id", "source_id"]],
      [3, "connections", "connections_owner_created_idx", ["owner_account_id", "created_at", "id"]],
      [4, "capsule_ownership_transfers", "capsule_ownership_transfers_capsule_state_epoch_idx", ["capsule_id", "state", "ownership_epoch"]],
    ] as const) {
      const found = tables.get(tableName)?.indexes.filter((index) => index.name === name) ?? [];
      const index = found[0];
      if (found.length !== 1 || !index || index.unique !== 0 || index.partial !== 0 ||
        stableStringify(index.columns) !== stableStringify(columns) ||
        normalizedD1IndexSql(index.sql) !== normalizedD1IndexSql(D1_APP_LIST_VISIBILITY_INDEX_STATEMENTS[position])) {
        throw new Error("D1 OpenTofu predeployed schema verification failed");
      }
    }
  }
  check("scheduled_sweep_cursors", [["lane", "text", 0, 1], ["generation", "integer", 1], ["cursor_created_at", "text", 0], ["cursor_id", "text", 0], ["upper_created_at", "text", 0], ["upper_id", "text", 0]]);
  if (head >= 72) {
    check("workspace_billing_intents", [["workspace_id", "text", 0, 1], ["intent_id", "text", 1], ["billing_authority", "text", 1], ["workspace_ref", "text", 1], ["record_json", "text", 1], ["created_at", "text", 1]],
      [["workspace_billing_intents_intent_unique", ["intent_id"]], ["workspace_billing_intents_authority_ref_unique", ["billing_authority", "workspace_ref"]]]);
    check("workspace_billing_bindings", [["workspace_id", "text", 0, 1], ["intent_id", "text", 1], ["billing_authority", "text", 1], ["workspace_ref", "text", 1], ["organization_ref", "text", 1], ["record_json", "text", 1], ["bound_at", "text", 1]],
      [["workspace_billing_bindings_intent_unique", ["intent_id"]], ["workspace_billing_bindings_authority_ref_unique", ["billing_authority", "workspace_ref"]], ["workspace_billing_bindings_authority_org_unique", ["billing_authority", "organization_ref"]]]);
  }
  if (head >= 73) {
    check("identity_reconciliation_operations", [["operation_id", "text", 0, 1], ["kind", "text", 1], ["immutable_key", "text", 1], ["revision", "integer", 1], ["status", "text", 1], ["mutation_id", "text", 1], ["record_json", "text", 1], ["created_at", "text", 1], ["updated_at", "text", 1]],
      [["identity_reconciliation_operations_mutation_unique", ["mutation_id"]]]);
    check("identity_reconciliation_events", [["operation_id", "text", 1, 1], ["revision", "integer", 1, 2], ["mutation_id", "text", 1], ["record_json", "text", 1], ["recorded_at", "text", 1]],
      [["identity_reconciliation_events_mutation_unique", ["mutation_id"]]]);
  }
  if(head>=75){
    check("workspace_financial_sources",[["workspace_id","text",0,1],["source_ref","text",1],["incarnation","text",1],["registration_json","text",1],["enrollment_json","text",1],["identity_json","text",1],
      ["permission_sequence","integer",1],["last_event_ref","text",0],["management_state","text",1],["closed","integer",1],["materialized_sequence","integer",1],["materialized_digest","text",1],["enrolled_at","text",1]]);
    check("workspace_financial_events",[["event_ref","text",0,1],["workspace_id","text",1],["source_ref","text",1],["incarnation","text",1],["sequence","integer",1],
      ["previous_event_ref","text",0],["kind","text",1],["payload_json","text",1],["closed","integer",1],["recorded_at","text",1]]);
    check("workspace_financial_materializations",[["event_ref","text",0,1],["source_ref","text",1],["incarnation","text",1],["sequence","integer",1],
      ["previous_digest","text",1],["digest","text",1],["expected_head_json","text",1],["record_json","text",1]]);
    check("workspace_financial_receipts",[["event_ref","text",1,1],["receiver_ref","text",1,2],["target_ref","text",1],["record_json","text",1]]);
    for(const [tableName,indexName,columns,cids] of [
      ["workspace_financial_sources","workspace_financial_sources_source_ref_unique",["source_ref"],[1]],
      ["workspace_financial_events","workspace_financial_events_workspace_sequence_unique",["workspace_id","sequence"],[1,4]],
    ] as const){
      const found=tables.get(tableName)!.indexes.filter(index=>index.name===indexName),index=found[0];
      const xinfo=[...columns.map((name,position)=>({seqno:position,cid:cids[position],name,desc:0,coll:"BINARY",key:1})),
        {seqno:columns.length,cid:-1,name:null,desc:0,coll:"BINARY",key:0}];
      const expected=D1_WORKSPACE_FINANCIAL_SOURCE_STATEMENTS.find(statement=>statement.startsWith(`create unique index if not exists ${indexName} `))!;
      const normalize=(sql:string|null)=>normalizedD1IndexSql(sql)?.replace(/^create unique index if not exists /u,"create unique index ");
      if(found.length!==1||!index||index.unique!==1||index.partial!==0||stableStringify(index.columns)!==stableStringify(columns)||
        stableStringify(index.xinfo)!==stableStringify(xinfo)||normalize(index.sql)!==normalize(expected))throw new Error("D1 financial source constraints unavailable");
    }
  }

  if (head >= 74) {
    check("backups", [["id", "text", 0, 1], ["space_id", "text", 1], ["installation_id", "text", 0], ["environment", "text", 0],
      ["created_by_run_id", "text", 0], ["record_json", "text", 1], ["created_at", "text", 1]]);
    validateD1BackupOwnerIndexes(tables.get("backups")!.indexes);
  }
}

/**
 * Strict read-only readiness check for hosts that predeploy the OSS control
 * schema. Unlike {@link ensureD1OpenTofuLedgerSchema}, this function never
 * executes DDL or data migration. During the additive TASK-0118 rollout it
 * accepts complete v75 through v79 catalogs with exact names/checksums and
 * physical shape.
 */
export async function verifyD1OpenTofuLedgerSchemaPredeployed(
  db: D1Database,
): Promise<void> {
  await verifyD1PredeployedSchemaEvidence(db, 75);
  await assertWorkspaceFinancialD1Triggers(db);
}

/** Runtime floors never weaken complete catalog and physical qualification. */
async function verifyD1PredeployedSchemaEvidence(db: D1Database, minimumVersion: 71 | 72 | 73 | 74 | 75 | 76 | 77 | 78 | 79): Promise<void> {
  let columns: readonly D1TableInfoRow[];
  let rows: readonly D1SchemaMigrationRow[];
  let structures: string | null;
  try {
    const [columnRows, result, structureRow] = await Promise.all([
      d1ColumnInfo(db, "schema_migrations"),
      db
        .prepare(
          `select version, name, checksum, applied_at
           from schema_migrations
           order by version`,
        )
        .all<D1SchemaMigrationRow>(),
      db.prepare(`select ${D1_RUNTIME_STRUCTURE_PROJECTION} as structures_json`).first<{ readonly structures_json: string }>(),
    ]);
    columns = columnRows;
    rows = result.results ?? [];
    structures = structureRow?.structures_json ?? null;
  } catch {
    throw new Error("D1 OpenTofu predeployed schema verification failed");
  }

  await validateD1OpenTofuLedgerSchemaPredeployed(columns, rows, minimumVersion);
  validateD1RuntimeStructures(structures, rows.at(-1)!.version);
}

async function validateD1OpenTofuLedgerSchemaPredeployed(
  columns: readonly D1TableInfoRow[],
  rows: readonly D1SchemaMigrationRow[],
  minimumVersion: 71 | 72 | 73 | 74 | 75 | 76 | 77 | 78 | 79 = 76,
): Promise<void> {
  assertD1SchemaMigrationLedgerShape(columns);
  const head = rows.at(-1)?.version;
  if ((head !== 71 && head !== 72 && head !== 73 && head !== 74 && head !== 75 && head !== 76 && head !== 77 && head !== 78 && head !== 79) || head < minimumVersion) throw new Error("D1 OpenTofu predeployed schema verification failed");
  const catalog = D1_OPEN_TOFU_SCHEMA_MIGRATIONS.filter((migration) => migration.version <= head);
  if (rows.length !== catalog.length) {
    throw new Error("D1 OpenTofu predeployed schema verification failed");
  }
  const expectedChecksums = await expectedD1OpenTofuSchemaMigrationChecksums();
  for (let index = 0; index < rows.length; index += 1) {
    const migration = catalog[index];
    const row = rows[index];
    if (
      !migration ||
      !row ||
      row.version !== migration.version ||
      row.name !== migration.name ||
      row.checksum !== expectedChecksums[index]
    ) {
      throw new Error("D1 OpenTofu predeployed schema verification failed");
    }
  }
}

let d1OpenTofuSchemaMigrationChecksums: Promise<readonly string[]> | undefined;

function expectedD1OpenTofuSchemaMigrationChecksums(): Promise<
  readonly string[]
> {
  d1OpenTofuSchemaMigrationChecksums ??= Promise.all(
    D1_OPEN_TOFU_SCHEMA_MIGRATIONS.map((migration) =>
      d1OpenTofuSchemaMigrationChecksum(migration),
    ),
  );
  return d1OpenTofuSchemaMigrationChecksums;
}

function parseD1WorkspaceRecord(value: unknown): Workspace {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error("D1 Workspace record is invalid");
  }
  return parsed as Workspace;
}

function parseD1JsonObject(
  value: unknown,
  label: string,
): Record<string, unknown> {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`D1 predeployed Workspace ${label} is invalid`);
  }
  return parsed as Record<string, unknown>;
}

function parseD1JsonArray<T>(value: unknown, label: string): readonly T[] {
  const parsed = typeof value === "string" ? JSON.parse(value) : value;
  if (!Array.isArray(parsed)) {
    throw new Error(`D1 predeployed Workspace ${label} is invalid`);
  }
  return parsed as readonly T[];
}

/**
 * Reject a ledger the current catalog cannot own. Name and checksum are checked
 * here, once, for every recorded row — the bootstrap no longer re-reads and
 * re-compares one row per catalog entry as it walks the chain.
 */
async function validateD1SchemaMigrationLedgerRows(
  rows: readonly D1SchemaMigrationRow[],
): Promise<void> {
  if (rows.length === 0) return;
  const checksums = await expectedD1OpenTofuSchemaMigrationChecksums();
  const knownMigrations: ReadonlyMap<
    number,
    { readonly migration: D1OpenTofuSchemaMigration; readonly checksum: string }
  > = new Map(
    D1_OPEN_TOFU_SCHEMA_MIGRATIONS.map(
      (migration, index) =>
        [
          migration.version as number,
          { migration, checksum: checksums[index] },
        ] as const,
    ),
  );
  for (const row of rows) {
    const known = knownMigrations.get(row.version);
    if (!known) {
      throw new Error(
        `D1 OpenTofu schema migration ${row.version} is not present in the current migration catalog`,
      );
    }
    if (row.name !== known.migration.name) {
      throw new Error(
        `D1 OpenTofu schema migration ${row.version} name mismatch: ledger has ${row.name}, code has ${known.migration.name}`,
      );
    }
    if (row.checksum !== known.checksum) {
      throw new Error(
        `D1 OpenTofu schema migration ${row.version} checksum mismatch: ledger has ${row.checksum}, code has ${known.checksum}`,
      );
    }
  }
}

/**
 * Apply one not-yet-recorded migration. The ledger snapshot already proved that
 * every recorded row matches the catalog, so this only ever runs for a
 * migration the ledger does not hold.
 */
async function applyD1OpenTofuSchemaMigration(
  db: D1Database,
  migration: D1OpenTofuSchemaMigration,
): Promise<void> {
  const checksum = await d1OpenTofuSchemaMigrationChecksum(migration);
  const ledgerInsert = db
    .prepare(
      `insert into schema_migrations (version, name, checksum, applied_at)
      values (?, ?, ?, ?)`,
    )
    .bind(
      migration.version,
      migration.name,
      checksum,
      new Date().toISOString(),
    );
  if (migration.atomicStatements || migration.atomicPreparedStatements) {
    const atomicSql = migration.atomicStatements
      ? await migration.atomicStatements(db)
      : undefined;
    const migrationStatements = migration.atomicPreparedStatements
      ? await migration.atomicPreparedStatements(db)
      : atomicSql!.map((statement) => db.prepare(statement));
    let batch: readonly D1PreparedStatement[] = [
      ...migrationStatements,
      ledgerInsert,
    ];
    const fence = await activeControlD1MaintenanceFence(db);
    if (fence) {
      batch = await wrapControlD1MaintenanceMigrationBatch(db, fence, batch, {
        permanentlyDroppedTables: new Set(
          migration.permanentlyDroppedTables ?? [],
        ),
        newlyCreatedTables: atomicSql
          ? d1TablesCreatedByAtomicSql(atomicSql)
          : new Set(),
      });
    }
    await runD1AtomicStatements(db, batch);
    return;
  }

  if (migration.version >= 24 && (await activeControlD1MaintenanceFence(db))) {
    throw new Error(
      `D1 OpenTofu schema migration ${migration.version} is not atomic under the maintenance fence`,
    );
  }

  await migration.apply(db);
  await ledgerInsert.run();
}

function d1TablesCreatedByAtomicSql(
  statements: readonly string[],
): ReadonlySet<string> {
  const created = new Set<string>();
  for (const statement of statements) {
    for (const match of statement.matchAll(
      /\bcreate\s+table\s+(?:if\s+not\s+exists\s+)?(?:"([a-z_][a-z0-9_]*)"|([a-z_][a-z0-9_]*))/giu,
    )) {
      const table = (match[1] ?? match[2])?.toLowerCase();
      if (table) created.add(table);
    }
    for (const match of statement.matchAll(
      /\balter\s+table\s+(?:"([a-z_][a-z0-9_]*)"|([a-z_][a-z0-9_]*))\s+rename\s+to\s+(?:"([a-z_][a-z0-9_]*)"|([a-z_][a-z0-9_]*))/giu,
    )) {
      const from = (match[1] ?? match[2])?.toLowerCase();
      const to = (match[3] ?? match[4])?.toLowerCase();
      if (from && to && created.delete(from)) created.add(to);
    }
    for (const match of statement.matchAll(
      /\bdrop\s+table\s+(?:if\s+exists\s+)?(?:"([a-z_][a-z0-9_]*)"|([a-z_][a-z0-9_]*))/giu,
    )) {
      const table = (match[1] ?? match[2])?.toLowerCase();
      if (table) created.delete(table);
    }
  }
  return created;
}

async function d1OpenTofuSchemaMigrationChecksum(
  migration: D1OpenTofuSchemaMigration,
): Promise<string> {
  const checksumSource =
    typeof migration.checksumSource === "function"
      ? migration.checksumSource()
      : migration.checksumSource;
  return await sha256Digest(
    `${migration.version}\n${migration.name}\n${checksumSource.trim()}\n`,
  );
}

const D1_PROVIDER_MATERIALIZATION_CANONICALIZATION_STATEMENTS = [
  `update provider_catalog
          set primary_materialization = case
            when primary_materialization in ('takosumi_managed','gateway') then 'secret'
            when primary_materialization = 'user_env_set' then 'secret'
            when primary_materialization in ('oauth','secret') then primary_materialization
            else 'secret'
          end
          where primary_materialization not in ('oauth','secret')
             or primary_materialization = 'gateway'`,
  `delete from provider_envs
          where space_id is null`,
  `update provider_envs
          set materialization = case
            when materialization in ('takosumi_managed','user_env_set','gateway') then 'secret'
            when materialization in ('oauth','secret') then materialization
            else 'secret'
          end
          where materialization not in ('oauth','secret')
             or materialization = 'gateway'`,
] as const;

const D1_PROVIDER_CATALOG_OWNERSHIP_REPAIR_STATEMENTS = [
  `update provider_catalog
          set primary_materialization = 'secret',
              gateway_eligible = 0
          where primary_materialization <> 'secret'
             or gateway_eligible <> 0`,
] as const;

// Historical checksum source for migration 9. Do not add new indexes here:
// live ledgers already store this migration checksum. New indexes belong in the
// initial ensure-DDL tail and in a new additive migration.
const D1_OPEN_TOFU_CANONICAL_INDEX_STATEMENTS = [
  `create unique index if not exists spaces_handle_unique
      on spaces (handle)`,
  `create index if not exists sources_space_idx
      on sources (space_id)`,
  `create index if not exists sources_status_idx
      on sources (status)`,
  `create index if not exists source_snapshots_source_idx
      on source_snapshots (source_id)`,
  `create index if not exists connections_space_idx
      on connections (space_id)`,
  `create index if not exists connections_provider_idx
      on connections (provider)`,
  `create index if not exists connections_status_idx
      on connections (status)`,
  `create unique index if not exists secret_blobs_connection_idx
      on secret_blobs (connection_id)`,
  `create index if not exists provider_envs_space_idx
      on provider_envs (space_id)`,
  `create index if not exists provider_envs_provider_source_idx
      on provider_envs (provider_source)`,
  `create index if not exists provider_envs_materialization_idx
      on provider_envs (materialization)`,
  `create index if not exists provider_envs_status_idx
      on provider_envs (status)`,
  `create unique index if not exists provider_catalog_source_unique
      on provider_catalog (provider_source)`,
  `create index if not exists provider_catalog_primary_materialization_idx
      on provider_catalog (primary_materialization)`,
  `create index if not exists provider_catalog_gateway_eligible_idx
      on provider_catalog (gateway_eligible)`,
  `create index if not exists install_configs_space_idx
      on install_configs (space_id)`,
  `create index if not exists install_configs_install_type_idx
      on install_configs (install_type)`,
  `create unique index if not exists installations_space_name_environment_unique
      on installations (space_id, name, environment)`,
  `create index if not exists installations_space_idx
      on installations (space_id)`,
  `create index if not exists installations_current_deployment_idx
      on installations (current_deployment_id)`,
  `create index if not exists capsule_compatibility_reports_source_snapshot_idx
      on capsule_compatibility_reports (source_snapshot_id)`,
  `create index if not exists capsule_compatibility_reports_source_idx
      on capsule_compatibility_reports (source_id)`,
  `create index if not exists capsule_compatibility_reports_installation_idx
      on capsule_compatibility_reports (installation_id)`,
  `create index if not exists capsule_compatibility_reports_level_idx
      on capsule_compatibility_reports (level)`,
  `create unique index if not exists provider_env_binding_sets_installation_environment_unique
      on provider_env_binding_sets (installation_id, environment)`,
  `create index if not exists provider_env_binding_sets_installation_idx
      on provider_env_binding_sets (installation_id)`,
  `create index if not exists runs_space_idx
      on runs (space_id)`,
  `create index if not exists runs_source_idx
      on runs (source_id)`,
  `create index if not exists runs_installation_idx
      on runs (installation_id)`,
  `create index if not exists runs_installation_created_at_idx
      on runs (installation_id, created_at)`,
  `create index if not exists runs_type_idx
      on runs (type)`,
  `create index if not exists runs_created_at_idx
      on runs (created_at)`,
  `create unique index if not exists state_snapshots_installation_environment_generation_unique
      on state_snapshots (installation_id, environment, generation)`,
  `create index if not exists state_snapshots_installation_idx
      on state_snapshots (installation_id)`,
  `create index if not exists deployments_space_idx
      on deployments (space_id)`,
  `create index if not exists deployments_installation_idx
      on deployments (installation_id)`,
  `create index if not exists deployments_apply_idx
      on deployments (apply_run_id)`,
  `create index if not exists artifacts_run_idx
      on artifacts (run_id)`,
  `create index if not exists installation_dependencies_space_idx
      on installation_dependencies (space_id)`,
  `create index if not exists installation_dependencies_consumer_idx
      on installation_dependencies (consumer_installation_id)`,
  `create index if not exists installation_dependencies_producer_idx
      on installation_dependencies (producer_installation_id)`,
  `create index if not exists dependency_snapshots_run_idx
      on dependency_snapshots (run_id)`,
  `create index if not exists output_snapshots_installation_idx
      on output_snapshots (installation_id)`,
  `create index if not exists output_shares_from_space_idx
      on output_shares (from_space_id)`,
  `create index if not exists output_shares_to_space_idx
      on output_shares (to_space_id)`,
  `create index if not exists output_shares_producer_idx
      on output_shares (producer_installation_id)`,
  `create index if not exists run_groups_space_idx
      on run_groups (space_id)`,
  `create index if not exists audit_events_space_idx
      on audit_events (space_id)`,
  `create index if not exists audit_events_space_target_created_id_idx
      on audit_events (space_id, target_type, target_id, created_at, id)`,
  `create index if not exists credential_mint_events_run_idx
      on credential_mint_events (run_id)`,
  `create index if not exists credential_mint_events_space_idx
      on credential_mint_events (space_id)`,
  `create index if not exists credential_mint_events_source_idx
      on credential_mint_events (source_id)`,
  `create index if not exists security_findings_space_idx
      on security_findings (space_id)`,
  `create index if not exists security_findings_run_idx
      on security_findings (run_id)`,
  `create index if not exists security_findings_severity_idx
      on security_findings (severity)`,
  `create index if not exists usage_events_workspace_idx
      on usage_events (workspace_id)`,
  `create index if not exists usage_events_run_idx
      on usage_events (run_id)`,
  `create unique index if not exists usage_events_idempotency_key_unique
      on usage_events (idempotency_key)`,
  `create index if not exists backups_space_idx
      on backups (space_id)`,
  `create index if not exists backups_installation_idx
      on backups (installation_id)`,
] as const;

async function ensureD1OpenTofuCanonicalIndexes(db: D1Database): Promise<void> {
  // Column probes are memoized per table: the canonical list names ~30 distinct
  // tables across ~60 statements, and the pass used to re-probe every one.
  const objects = await readD1SchemaObjects(db);
  const columnsByTable = new Map<string, Set<string>>();
  const units: (readonly string[])[] = [];
  for (const statement of D1_OPEN_TOFU_CANONICAL_INDEX_STATEMENTS) {
    // P4: this historical index-parity pass names the pre-rename tables
    // (spaces / installations / state_snapshots / output_snapshots). On a fresh
    // post-rename DB those tables are created under their final names, so the
    // legacy-named target is absent — skip it rather than CREATE INDEX on a
    // missing table. The canonical NEW-name indexes are created by the
    // ensure-DDL index tail. (The statement strings — and thus this migration's
    // checksumSource — are unchanged, so already-migrated ledgers stay stable.)
    const tableName = parseD1CreateIndexTable(statement);
    let tableColumns = columnsByTable.get(tableName);
    if (tableColumns === undefined) {
      // A missing table yields an empty column set; every real table has at
      // least one column, so the two cases never collide.
      tableColumns = objects.tables.has(tableName)
        ? await d1ColumnNames(db, tableName)
        : new Set<string>();
      columnsByTable.set(tableName, tableColumns);
    }
    if (tableColumns.size === 0) continue;
    const indexColumns = parseD1CreateIndexColumns(statement);
    if (indexColumns.some((column) => !tableColumns.has(column))) continue;
    const indexName = parseD1CreateIndexName(statement);
    // The drop and the create replacing it stay in one batch, so no group
    // boundary can leave the index dropped and not recreated.
    units.push([`drop index if exists ${indexName}`, statement]);
  }
  await runD1SchemaStatementGroups(db, units);
}

function parseD1CreateIndexName(statement: string): string {
  const match = /\bindex\s+if\s+not\s+exists\s+([a-z_][a-z0-9_]*)\b/i.exec(
    statement,
  );
  if (!match) {
    throw new Error(`Unable to parse D1 index name from: ${statement}`);
  }
  return match[1];
}

function parseD1CreateIndexTable(statement: string): string {
  const match = /\bon\s+([a-z_][a-z0-9_]*)\s*\(/i.exec(statement);
  if (!match) {
    throw new Error(`Unable to parse D1 index target table from: ${statement}`);
  }
  return match[1];
}

function parseD1CreateIndexColumns(statement: string): readonly string[] {
  const match = /\bon\s+[a-z_][a-z0-9_]*\s*\(([^)]+)\)/i.exec(statement);
  if (!match) {
    throw new Error(`Unable to parse D1 index columns from: ${statement}`);
  }
  return match[1].split(",").map((column) => column.trim());
}

async function sha256Digest(value: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value),
  );
  return `sha256:${[...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")}`;
}

async function migrateD1SecretBlobsShape(db: D1Database): Promise<void> {
  const columns = await d1ColumnNames(db, "secret_blobs");
  if (columns.has("id")) return;
  await db
    .prepare(`alter table secret_blobs rename to secret_blobs_legacy`)
    .run();
  await db
    .prepare(
      `create table secret_blobs (
      id text primary key,
      connection_id text not null,
      space_id text,
      kind text not null,
      ciphertext text not null,
      encrypted_dek text not null,
      nonce text not null,
      aad text not null,
      key_version integer not null,
      created_at text not null,
      rotated_at text,
      blob_json text not null
    )`,
    )
    .run();
  await db
    .prepare(
      `insert into secret_blobs (
      id,
      connection_id,
      space_id,
      kind,
      ciphertext,
      encrypted_dek,
      nonce,
      aad,
      key_version,
      created_at,
      rotated_at,
      blob_json
    )
    select
      'secret_' || connection_id,
      connection_id,
      null,
      'static_secret',
      json_extract(blob_json, '$.ciphertext'),
      coalesce(json_extract(blob_json, '$.encryptedDek'), json_extract(blob_json, '$.keyVersion'), 'legacy'),
      coalesce(json_extract(blob_json, '$.nonce'), json_extract(blob_json, '$.iv'), ''),
      case
        when json_type(json_extract(blob_json, '$.aad')) = 'object' then json(json_extract(blob_json, '$.aad'))
        else coalesce(json_extract(blob_json, '$.aad'), '{}')
      end,
      coalesce(json_extract(blob_json, '$.keyVersion'), 1),
      coalesce(json_extract(blob_json, '$.createdAt'), '1970-01-01T00:00:00.000Z'),
      json_extract(blob_json, '$.rotatedAt'),
      blob_json
    from secret_blobs_legacy`,
    )
    .run();
  await db
    .prepare(
      `create unique index if not exists secret_blobs_connection_idx on secret_blobs (connection_id)`,
    )
    .run();
  await db.prepare(`drop table secret_blobs_legacy`).run();
}

async function ensureD1Column(
  db: D1Database,
  table: string,
  column: string,
  definition: string,
): Promise<void> {
  const names = await d1ColumnNames(db, table);
  if (names.has(column)) return;
  await db
    .prepare(`alter table ${table} add column ${column} ${definition}`)
    .run();
}

async function ensureD1ProviderCatalogTable(db: D1Database): Promise<void> {
  await db
    .prepare(
      `create table if not exists provider_catalog (
        id text primary key,
        provider_source text not null,
        primary_materialization text not null check (primary_materialization in ('oauth','secret')),
        gateway_eligible integer not null,
        record_json text not null,
        created_at text not null,
        updated_at text not null
      )`,
    )
    .run();
  if (await d1TableExists(db, "provider_templates")) {
    await db
      .prepare(
        `insert or ignore into provider_catalog
          (id, provider_source, primary_materialization, gateway_eligible, record_json, created_at, updated_at)
          select
            id,
            provider_source,
            case
              when primary_credential_source in ('takosumi_managed','gateway') then 'secret'
              when primary_credential_source = 'user_env_set' then 'secret'
              when primary_credential_source in ('oauth','secret') then primary_credential_source
              else 'secret'
            end,
            0,
            record_json,
            created_at,
            updated_at
            from provider_templates`,
      )
      .run();
    await db
      .prepare(`drop index if exists provider_templates_source_unique`)
      .run();
    await db
      .prepare(
        `drop index if exists provider_templates_primary_credential_source_idx`,
      )
      .run();
    await db
      .prepare(`drop index if exists provider_templates_default_eligible_idx`)
      .run();
    await db.prepare(`drop table if exists provider_templates`).run();
  }
  await db
    .prepare(
      `create unique index if not exists provider_catalog_source_unique
        on provider_catalog (provider_source)`,
    )
    .run();
  await db
    .prepare(
      `create index if not exists provider_catalog_primary_materialization_idx
        on provider_catalog (primary_materialization)`,
    )
    .run();
  await db
    .prepare(
      `create index if not exists provider_catalog_gateway_eligible_idx
        on provider_catalog (gateway_eligible)`,
    )
    .run();
}

async function rebuildD1ProviderCatalogWithConstraints(
  db: D1Database,
): Promise<void> {
  await db.prepare(`drop index if exists provider_catalog_source_unique`).run();
  await db
    .prepare(
      `drop index if exists provider_catalog_primary_materialization_idx`,
    )
    .run();
  await db
    .prepare(`drop index if exists provider_catalog_gateway_eligible_idx`)
    .run();
  await db
    .prepare(`alter table provider_catalog rename to provider_catalog_v9`)
    .run();
  await db
    .prepare(
      `create table provider_catalog (
        id text primary key,
        provider_source text not null,
        primary_materialization text not null check (primary_materialization in ('oauth','secret')),
        gateway_eligible integer not null check (gateway_eligible in (0,1)),
        record_json text not null,
        created_at text not null,
        updated_at text not null
      )`,
    )
    .run();
  await db
    .prepare(
      `insert into provider_catalog
        (id, provider_source, primary_materialization, gateway_eligible, record_json, created_at, updated_at)
      select
        id,
        provider_source,
        case
          when primary_materialization in ('takosumi_managed','gateway') then 'secret'
          when primary_materialization = 'user_env_set' then 'secret'
          when primary_materialization in ('oauth','secret') then primary_materialization
          else 'secret'
        end,
        0,
        record_json,
        created_at,
        updated_at
      from provider_catalog_v9`,
    )
    .run();
  await db.prepare(`drop table provider_catalog_v9`).run();
}

async function rebuildD1ProviderEnvsWithConstraints(
  db: D1Database,
): Promise<void> {
  await db.prepare(`drop index if exists provider_envs_space_idx`).run();
  await db
    .prepare(`drop index if exists provider_envs_provider_source_idx`)
    .run();
  await db
    .prepare(`drop index if exists provider_envs_materialization_idx`)
    .run();
  await db.prepare(`drop index if exists provider_envs_status_idx`).run();
  await db
    .prepare(`alter table provider_envs rename to provider_envs_v9`)
    .run();
  await db
    .prepare(
      `create table provider_envs (
        id text primary key,
        space_id text not null,
        provider_source text not null,
        materialization text not null check (materialization in ('oauth','secret')),
        status text not null,
        record_json text not null,
        created_at text not null,
        updated_at text not null
      )`,
    )
    .run();
  await db
    .prepare(
      `insert into provider_envs
        (id, space_id, provider_source, materialization, status, record_json, created_at, updated_at)
      select
        id,
        space_id,
        provider_source,
        case
          when materialization in ('takosumi_managed','user_env_set','gateway') then 'secret'
          when materialization in ('oauth','secret') then materialization
          else 'secret'
        end,
        status,
        record_json,
        created_at,
        updated_at
      from provider_envs_v9
      where space_id is not null`,
    )
    .run();
  await db.prepare(`drop table provider_envs_v9`).run();
}

async function d1TableExists(db: D1Database, table: string): Promise<boolean> {
  const result = await db
    .prepare(`select name from sqlite_master where type = 'table' and name = ?`)
    .bind(table)
    .first<{ name?: string }>();
  return result?.name === table;
}

function d1ServiceFormDefinitionSqlHasInlineUnique(
  sql: string | undefined,
): boolean {
  return (
    typeof sql === "string" &&
    /\bconstraint\s+service_form_definitions_ref_package_unique\s+unique\s*\(\s*form_ref_key\s*,\s*package_digest\s*\)/iu.test(
      sql,
    )
  );
}

async function d1ColumnNames(
  db: D1Database,
  table: string,
): Promise<Set<string>> {
  const rows = await d1ColumnInfo(db, table);
  return new Set(
    rows
      .map((row) => row.name)
      .filter((name): name is string => typeof name === "string"),
  );
}

type D1TableInfoRow = {
  readonly name?: string;
  readonly type?: string;
  readonly notnull?: number;
  readonly pk?: number;
};

function d1ColumnType(row: D1TableInfoRow): string {
  return (row.type ?? "").toLowerCase();
}

async function d1ColumnInfo(
  db: D1Database,
  table: string,
): Promise<readonly D1TableInfoRow[]> {
  const result = await db
    // table_info omits generated columns. table_xinfo is the canonical
    // superset and keeps additive generated projection migrations idempotent.
    .prepare(`pragma table_xinfo(${table})`)
    .all<D1TableInfoRow>();
  return result.results ?? [];
}

/**
 * D1 `batch()` executes the statements as one transaction. Destructive table
 * rebuilds must use this helper so a transport failure cannot strand the
 * database between copy/drop/rename steps or expose a partial schema to a
 * concurrent request.
 */
async function runD1AtomicSql(
  db: D1Database,
  statements: readonly string[],
): Promise<void> {
  await runD1AtomicStatements(
    db,
    statements.map((statement) => db.prepare(statement)),
  );
}

async function runD1AtomicStatements(
  db: D1Database,
  statements: readonly D1PreparedStatement[],
): Promise<void> {
  if (statements.length === 0) return;
  if (!db.batch) {
    throw new Error("D1 atomic schema migration requires batch support");
  }
  const results = await db.batch(statements);
  if (
    results.length !== statements.length ||
    results.some((result) => result.success === false)
  ) {
    throw new Error("D1 atomic schema rebuild failed");
  }
}

async function d1UsageEventsCanonicalStatements(
  db: D1Database,
): Promise<readonly string[]> {
  const columns = await d1ColumnNames(db, "usage_events");
  if (columns.size === 0) return [];
  if (
    columns.has("workspace_id") &&
    columns.has("capsule_id") &&
    !columns.has("space_id") &&
    !columns.has("installation_id")
  ) {
    return [];
  }
  return [
    `drop table if exists usage_events__current`,
    `create table usage_events__current (
        id text primary key,
        workspace_id text not null,
        capsule_id text,
        run_id text,
        meter_id text,
        resource_family text,
        resource_id text,
        operation text,
        resource_metadata_json text,
        kind text not null,
        quantity real not null,
        usd_micros integer not null,
        source text not null,
        idempotency_key text not null,
        created_at text not null
      )`,
    `insert into usage_events__current (
        id, workspace_id, capsule_id, run_id, meter_id, resource_family,
        resource_id, operation, resource_metadata_json, kind, quantity,
        usd_micros, source, idempotency_key, created_at
      )
      select id, space_id, installation_id, run_id, meter_id, resource_family,
             resource_id, operation, resource_metadata_json, kind, quantity,
             usd_micros, source, idempotency_key, created_at
      from usage_events
      where usd_micros is not null`,
    `drop table usage_events`,
    `alter table usage_events__current rename to usage_events`,
    `create index if not exists usage_events_workspace_idx
       on usage_events (workspace_id)`,
    `create index if not exists usage_events_run_idx
       on usage_events (run_id)`,
    `create unique index if not exists usage_events_idempotency_key_unique
       on usage_events (idempotency_key)`,
  ];
}

async function d1UsageEventsWithRatingStatusStatements(
  db: D1Database,
): Promise<readonly string[]> {
  if (!(await d1TableExists(db, "usage_events"))) return [];
  const columns = await d1ColumnNames(db, "usage_events");
  if (columns.has("rating_status")) return [];
  return [
    `drop table if exists usage_events__rated`,
    `create table usage_events__rated (
        id text primary key,
        workspace_id text not null,
        capsule_id text,
        run_id text,
        meter_id text,
        resource_family text,
        resource_id text,
        operation text,
        resource_metadata_json text,
        kind text not null,
        quantity real not null,
        usd_micros integer not null,
        rating_status text not null
          check (
            rating_status in ('rated', 'unrated')
            and (rating_status = 'rated' or usd_micros = 0)
          ),
        source text not null,
        idempotency_key text not null,
        created_at text not null
      )`,
    `insert into usage_events__rated (
        id, workspace_id, capsule_id, run_id, meter_id, resource_family,
        resource_id, operation, resource_metadata_json, kind, quantity,
        usd_micros, rating_status, source, idempotency_key, created_at
      )
      select id, workspace_id, capsule_id, run_id, meter_id, resource_family,
             resource_id, operation, resource_metadata_json, kind, quantity,
             0, 'unrated', source, idempotency_key, created_at
      from usage_events`,
    `drop table usage_events`,
    `alter table usage_events__rated rename to usage_events`,
    `create index if not exists usage_events_workspace_idx
       on usage_events (workspace_id)`,
    `create index if not exists usage_events_run_idx
       on usage_events (run_id)`,
    `create unique index if not exists usage_events_idempotency_key_unique
       on usage_events (idempotency_key)`,
  ];
}

async function d1InstallConfigsWithoutInstallTypeStatements(
  db: D1Database,
): Promise<readonly string[]> {
  const columns = await d1ColumnNames(db, "install_configs");
  if (!columns.has("install_type")) return [];
  return [
    `drop table if exists install_configs__current`,
    `create table install_configs__current (
        id text primary key,
        space_id text,
        trust_level text not null,
        record_json text not null,
        created_at text not null,
        updated_at text not null
      )`,
    `insert into install_configs__current
        (id, space_id, trust_level, record_json, created_at, updated_at)
       select id,
              space_id,
              trust_level,
              json_remove(record_json, '$.installType', '$.sourceKind', '$.templateBinding'),
              created_at,
              updated_at
       from install_configs`,
    `drop table install_configs`,
    `alter table install_configs__current rename to install_configs`,
    `create index if not exists install_configs_space_idx
       on install_configs (space_id)`,
  ];
}

async function d1InstallConfigsWithoutTrustLevelStatements(
  db: D1Database,
): Promise<readonly string[]> {
  const columns = await d1ColumnNames(db, "install_configs");
  if (!columns.has("trust_level")) return [];
  return [
    `drop table if exists install_configs__current`,
    `create table install_configs__current (
        id text primary key,
        space_id text,
        record_json text not null,
        created_at text not null,
        updated_at text not null
      )`,
    `insert into install_configs__current
        (id, space_id, record_json, created_at, updated_at)
       select id,
              space_id,
              json_remove(record_json, '$.trustLevel'),
              created_at,
              updated_at
       from install_configs`,
    `drop table install_configs`,
    `alter table install_configs__current rename to install_configs`,
    `create index if not exists install_configs_space_idx
       on install_configs (space_id)`,
  ];
}

async function d1CapsulesWithoutInstallTypeStatements(
  db: D1Database,
): Promise<readonly string[]> {
  const columns = await d1ColumnNames(db, "capsules");
  if (!columns.has("install_type")) return [];
  return [
    `drop table if exists capsules__current`,
    `create table capsules__current (
        id text primary key,
        space_id text not null,
        project_id text,
        name text not null,
        slug text not null,
        source_id text,
        install_config_id text not null,
        environment text not null,
        current_state_version_id text,
        current_state_generation integer not null default 0,
        current_output_snapshot_id text,
        status text not null,
        record_json text not null,
        created_at text not null,
        updated_at text not null
      )`,
    `insert into capsules__current
        (id, space_id, project_id, name, slug, source_id, install_config_id,
         environment, current_state_version_id, current_state_generation,
         current_output_snapshot_id, status, record_json, created_at, updated_at)
       select id,
              space_id,
              project_id,
              name,
              slug,
              source_id,
              install_config_id,
              environment,
              current_state_version_id,
              current_state_generation,
              current_output_snapshot_id,
              status,
              json_remove(record_json, '$.installType'),
              created_at,
              updated_at
       from capsules`,
    `drop table capsules`,
    `alter table capsules__current rename to capsules`,
    `create unique index if not exists capsules_space_name_environment_active_unique
       on capsules (space_id, name, environment)
       where status != 'destroyed'`,
    `create index if not exists capsules_space_idx on capsules (space_id)`,
    `create index if not exists capsules_project_idx on capsules (project_id)`,
    `create index if not exists capsules_current_state_version_idx
       on capsules (current_state_version_id)`,
  ];
}

async function d1CapsulesWithRequiredProjectStatements(
  db: D1Database,
): Promise<readonly string[]> {
  if (!(await d1TableExists(db, "capsules"))) return [];
  if (
    !(await d1TableExists(db, "projects")) ||
    !(await d1TableExists(db, "workspaces"))
  ) {
    throw new Error(
      "cannot enforce Capsule Project boundary: Project or Workspace storage is absent",
    );
  }
  const info = await d1ColumnInfo(db, "capsules");
  const projectId = info.find((column) => column.name === "project_id");
  if (!projectId) {
    throw new Error(
      "cannot enforce Capsule Project boundary: project_id is absent",
    );
  }

  const ensureDefaultProjects = `insert into projects
       (id, workspace_id, name, slug, record_json, created_at, updated_at)
       select
         'prj_default_' || w.id,
         w.id,
         'Default',
         'default',
         json_object(
           'id', 'prj_default_' || w.id,
           'workspaceId', w.id,
           'name', 'Default',
           'slug', 'default',
           'projectJson', json_object(),
           'createdAt', w.created_at,
           'updatedAt', w.updated_at
         ),
         w.created_at,
         w.updated_at
       from workspaces w
       where exists (
         select 1 from capsules c
         where c.space_id = w.id and c.project_id is null
       )
         and not exists (
           select 1 from projects p
           where p.id = 'prj_default_' || w.id
         )`;
  const backfill = `update capsules
       set project_id = 'prj_default_' || space_id
       where project_id is null
         and exists (
           select 1 from projects p
           where p.id = 'prj_default_' || capsules.space_id
         )`;

  if (projectId.notnull === 1) {
    return [
      ensureDefaultProjects,
      backfill,
      `drop index if exists capsules_space_name_environment_active_unique`,
      `create unique index if not exists capsules_project_name_environment_active_unique
         on capsules (project_id, name, environment)
         where status != 'destroyed'`,
    ];
  }

  return [
    ensureDefaultProjects,
    backfill,
    `drop table if exists capsules__project_current`,
    `create table capsules__project_current (
        id text primary key,
        space_id text not null,
        project_id text not null,
        name text not null,
        slug text not null,
        source_id text,
        install_config_id text not null,
        environment text not null,
        current_state_version_id text,
        current_state_generation integer not null default 0,
        current_output_snapshot_id text,
        status text not null,
        record_json text not null,
        created_at text not null,
        updated_at text not null
      )`,
    `insert into capsules__project_current
        (id, space_id, project_id, name, slug, source_id, install_config_id,
         environment, current_state_version_id, current_state_generation,
         current_output_snapshot_id, status, record_json, created_at, updated_at)
       select id,
              space_id,
              project_id,
              name,
              slug,
              source_id,
              install_config_id,
              environment,
              current_state_version_id,
              current_state_generation,
              current_output_snapshot_id,
              status,
              json_set(record_json, '$.projectId', project_id),
              created_at,
              updated_at
       from capsules`,
    `drop table capsules`,
    `alter table capsules__project_current rename to capsules`,
    `create unique index if not exists capsules_project_name_environment_active_unique
       on capsules (project_id, name, environment)
       where status != 'destroyed'`,
    `create index if not exists capsules_space_idx on capsules (space_id)`,
    `create index if not exists capsules_project_idx on capsules (project_id)`,
    `create index if not exists capsules_current_state_version_idx
       on capsules (current_state_version_id)`,
  ];
}

async function rebuildConnectionsTableIfNeeded(db: D1Database): Promise<void> {
  const info = await d1ColumnInfo(db, "connections");
  const spaceId = info.find((row) => row.name === "space_id");
  if (!spaceId || spaceId.notnull !== 1) return;
  await db
    .prepare(
      `create table connections__takosumi_migrate (
	      id text primary key,
	      space_id text,
	      provider text not null,
	      status text not null,
	      connection_json text not null,
	      created_at text not null,
	      updated_at text not null
	    )`,
    )
    .run();
  await db
    .prepare(
      `insert into connections__takosumi_migrate
	      (id, space_id, provider, status, connection_json, created_at, updated_at)
	      select id,
	             space_id,
	             coalesce(json_extract(record_json, '$.provider'), ''),
	             status,
	             record_json,
	             created_at,
	             updated_at
	      from connections`,
    )
    .run();
  await db.prepare(`drop table connections`).run();
  await db
    .prepare(`alter table connections__takosumi_migrate rename to connections`)
    .run();
}

async function migrateD1ConnectionsJsonShape(db: D1Database): Promise<void> {
  const columns = await d1ColumnNames(db, "connections");
  if (columns.has("connection_json") && columns.has("provider")) return;
  await db
    .prepare(
      `create table connections__takosumi_json_migrate (
      id text primary key,
      space_id text,
      provider text not null,
      status text not null,
      connection_json text not null,
      created_at text not null,
      updated_at text not null
    )`,
    )
    .run();
  const jsonColumn = columns.has("connection_json")
    ? "connection_json"
    : "record_json";
  const providerExpression = columns.has("provider")
    ? "provider"
    : `coalesce(json_extract(${jsonColumn}, '$.provider'), '')`;
  await db
    .prepare(
      `insert into connections__takosumi_json_migrate
      (id, space_id, provider, status, connection_json, created_at, updated_at)
      select id,
             space_id,
             ${providerExpression},
             status,
             ${jsonColumn},
             created_at,
             updated_at
      from connections`,
    )
    .run();
  await db.prepare(`drop table connections`).run();
  await db
    .prepare(
      `alter table connections__takosumi_json_migrate rename to connections`,
    )
    .run();
}

async function rebuildRunsTableIfNeeded(db: D1Database): Promise<void> {
  const info = await d1ColumnInfo(db, "runs");
  const byName = new Map(info.map((row) => [row.name, row]));
  if (
    byName.get("installation_id")?.notnull !== 1 &&
    byName.get("environment")?.notnull !== 1
  ) {
    return;
  }
  const hasSourceId = byName.has("source_id");
  const hasLeaseToken = byName.has("lease_token");
  const hasHeartbeatAt = byName.has("heartbeat_at");
  await db
    .prepare(
      `create table runs__takosumi_migrate (
      id text primary key,
      run_group_id text,
      space_id text not null,
      source_id text,
      installation_id text,
      environment text,
      type text not null,
      status text not null,
      lease_token text,
      heartbeat_at integer,
      run_json text not null,
      created_at text not null default ""
    )`,
    )
    .run();
  await db
    .prepare(
      `insert into runs__takosumi_migrate
      (id, run_group_id, space_id, source_id, installation_id, environment, type, status, lease_token, heartbeat_at, run_json, created_at)
      select id, run_group_id, space_id, ${hasSourceId ? "source_id" : "null"}, installation_id, environment, type, status, ${hasLeaseToken ? "lease_token" : "null"}, ${hasHeartbeatAt ? "heartbeat_at" : "null"}, run_json, created_at
      from runs`,
    )
    .run();
  await db.prepare(`drop table runs`).run();
  await db.prepare(`alter table runs__takosumi_migrate rename to runs`).run();
}

async function rebuildSourceSnapshotsTableIfNeeded(
  db: D1Database,
): Promise<void> {
  const info = await d1ColumnInfo(db, "source_snapshots");
  const sourceId = info.find((row) => row.name === "source_id");
  if (!sourceId || sourceId.notnull !== 1) return;
  await db
    .prepare(`drop table if exists source_snapshots__takosumi_migrate`)
    .run();
  await db
    .prepare(
      `create table source_snapshots__takosumi_migrate (
      id text primary key,
      source_id text,
      record_json text not null,
      fetched_at text not null
    )`,
    )
    .run();
  await db
    .prepare(
      `insert into source_snapshots__takosumi_migrate
      (id, source_id, record_json, fetched_at)
      select id, source_id, record_json, fetched_at
      from source_snapshots`,
    )
    .run();
  await db.prepare(`drop table source_snapshots`).run();
  await db
    .prepare(
      `alter table source_snapshots__takosumi_migrate rename to source_snapshots`,
    )
    .run();
  await db
    .prepare(
      `create index if not exists source_snapshots_source_idx
      on source_snapshots (source_id)`,
    )
    .run();
}

async function rebuildInstallationsTableIfNeeded(
  db: D1Database,
): Promise<void> {
  const info = await d1ColumnInfo(db, "installations");
  const sourceId = info.find((row) => row.name === "source_id");
  if (!sourceId || sourceId.notnull !== 1) return;
  const columns = await d1ColumnNames(db, "installations");
  const hasCurrentOutputId = columns.has("current_output_snapshot_id");
  await db
    .prepare(`drop table if exists installations__takosumi_migrate`)
    .run();
  await db
    .prepare(
      `create table installations__takosumi_migrate (
      id text primary key,
      space_id text not null,
      name text not null,
      slug text not null,
      source_id text,
      install_type text not null,
      install_config_id text not null,
      environment text not null,
      current_deployment_id text,
      current_state_generation integer not null default 0,
      current_output_snapshot_id text,
      status text not null,
      record_json text not null,
      created_at text not null,
      updated_at text not null
    )`,
    )
    .run();
  await db
    .prepare(
      `insert into installations__takosumi_migrate
      (id, space_id, name, slug, source_id, install_type, install_config_id, environment, current_deployment_id, current_state_generation, current_output_snapshot_id, status, record_json, created_at, updated_at)
      select id,
             space_id,
             name,
             slug,
             source_id,
             install_type,
             install_config_id,
             environment,
             current_deployment_id,
             current_state_generation,
             ${hasCurrentOutputId ? "current_output_snapshot_id" : "null"},
             status,
             record_json,
             created_at,
             updated_at
      from installations`,
    )
    .run();
  await db.prepare(`drop table installations`).run();
  await db
    .prepare(
      `alter table installations__takosumi_migrate rename to installations`,
    )
    .run();
  await db
    .prepare(
      `create unique index if not exists installations_space_name_environment_active_unique
      on installations (space_id, name, environment)
      where status != 'destroyed'`,
    )
    .run();
  await db
    .prepare(
      `create index if not exists installations_space_idx
      on installations (space_id)`,
    )
    .run();
  await db
    .prepare(
      `create index if not exists installations_current_deployment_idx
      on installations (current_deployment_id)`,
    )
    .run();
}

/**
 * Back-fill source-scoped `source_sync` runs into the `runs.source_id` column,
 * matching the Postgres ledger migration v42 step
 * (`deploy.takosumi_d1_schema_projection_columns.create`).
 *
 * Before the Source-scoped ledger split, `source_sync` rows were written with
 * the source id stored in `installation_id` (and `run_json.sourceId`). The D1
 * column-add path (`ensureD1Column` / `rebuildRunsTableIfNeeded`) only
 * materializes the `source_id` column; it never normalizes those legacy rows.
 * This normalizes every historical row before current readers use the canonical
 * `source_id` key, exactly like Postgres v42. Current read paths have no retired
 * `installation_id == sourceId` fallback.
 *
 * Idempotent: the `source_id is null` guard means re-running is a no-op once a
 * row has been normalized. Mirrors the Postgres
 * `set source_id = coalesce(run_json->>'sourceId', installation_id), installation_id = null`
 * semantics with the SQLite `json_extract(run_json, '$.sourceId')` accessor.
 */
async function backfillD1SourceScopedRuns(db: D1Database): Promise<void> {
  await db
    .prepare(
      `update runs
      set source_id = coalesce(json_extract(run_json, '$.sourceId'), installation_id),
          installation_id = null
      where type = ?
        and source_id is null`,
    )
    .bind(RUN_KIND_SOURCE_SYNC)
    .run();
}

function publicHostReservationFromD1Row(
  row: Record<string, unknown> | null,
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
