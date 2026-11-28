import {
  MemoryWorkspaceFinancialSource, workspaceFinancialPage, type WorkspaceFinancialSourceStore, type WorkspaceFinancialEnrollmentCandidate,
  type WorkspaceFinancialRegistration, type WorkspaceFinancialMaterializationInput,
  type WorkspaceFinancialReceipt, type WorkspaceFinancialEnrollmentOriginalQuery,
} from "../workspaces/financial-source.ts";
/**
 * Persistence boundary for the control-plane ledger (core-spec.md §27).
 *
 * The logical schema is the Workspace-owned OpenTofu Capsule DAG model: workspaces,
 * sources(+snapshots), connections(+secret blobs), install_configs,
 * capsules (active UNIQUE(project_id, name, environment)), provider binding sets,
 * a SINGLE `runs` table (internal PlanRun / ApplyRun / SourceSyncRun records
 * persist as rows discriminated by run kind; the public §19 Run is a
 * projection), StateVersions, and Outputs.
 *
 * The in-memory implementation is for dev/test only. Production/staging hosts
 * inject the SQL store or the D1 store, both of which materialize the §27
 * tables.
 */
import type {
  ApplyRun,
  ProviderConnection,
  DispatchStateAdoption,
  DispatchPriorState,
  DispatchRuntimeInputs,
  DispatchGeneratedRoot,
  InstallConfig,
  Capsule,
  PlanRun,
  RunnerProfile,
  RunStatus,
  StateVersion,
} from "@takosumi/internal/deploy-control-api";
import {
  type ControlIdentityReconciliationStore, type ControlIdentityInventory, type StoredIdentityReconciliationOperation,
  type IdentityReconciliationEvent, type CommitIdentityReconciliationInput,
  IDENTITY_INVENTORY_LIMIT, identityInventoryMatches, normalizeIdentityInventory, validateIdentityCommit,
} from "../identity-reconciliation/store.ts";
import { coerceRunStatus } from "@takosumi/internal/deploy-control-api";
import {
  type WorkspaceBillingBinding, type WorkspaceBillingBindingIntent,
  workspaceBillingBindingMatches, workspaceBillingIntentMatches,
} from "takosumi-contract";
import { planRunAwaitsApproval } from "./projection_run.ts";
import { appApplyAdmission, appClaimAdmission, appPlanAdmission, appRunAuthority, planApprovalBaseMatches } from "./app_run_admission.ts";
import {
  assertRecoveryCommitCandidate,
  exactRecoveryReplay,
  recoveryObservationMatches,
  type CommitRecoveredStateInput,
  type CommitRecoveredStateResult,
} from "./operator_state_recovery.ts";
import {
  observeSourceSyncSettlement,
  sourceSyncSettlementCensusMatches,
  sourceSyncSettlementReadMatches,
  SourceSyncSettlementConflictError,
} from "./source_sync_settlement.ts";
import type { InMemoryGitInstallPlanStore } from "../install-plans/store.ts";
import { isInstallPlanSourceReservation } from "../install-plans/source-reservation.ts";
import {
  interfaceIntentBlocksWorkspaceManagement,
  runBlocksWorkspaceManagement,
} from "./workspace_management_blockers.ts";
import {
  APPLY_BILLING_CAPTURE_PENDING_EVENT,
  APPLY_BILLING_CAPTURE_COMPLETED_EVENT,
  APPLY_RUNTIME_SECRET_RETIREMENT_PENDING_EVENT,
  APPLY_RUNTIME_SECRET_RETIREMENT_COMPLETED_EVENT,
  APPLY_RUNTIME_SECRET_RETIREMENT_DEFERRED_EVENT,
  APPLY_RUNNER_USAGE_PENDING_EVENT,
  APPLY_RUNNER_USAGE_COMPLETED_EVENT,
  applyRunBillingCapturePending,
  applyRunRuntimeSecretRetirementPending,
  applyRunRunnerUsagePending,
} from "./run_finalization.ts";
export {
  APPLY_BILLING_CAPTURE_PENDING_EVENT,
  APPLY_BILLING_CAPTURE_COMPLETED_EVENT,
  APPLY_RUNTIME_SECRET_RETIREMENT_PENDING_EVENT,
  APPLY_RUNTIME_SECRET_RETIREMENT_COMPLETED_EVENT,
  APPLY_RUNTIME_SECRET_RETIREMENT_DEFERRED_EVENT,
  APPLY_RUNNER_USAGE_PENDING_EVENT,
  APPLY_RUNNER_USAGE_COMPLETED_EVENT,
  applyRunBillingCapturePending,
  applyRunRuntimeSecretRetirementPending,
  applyRunRunnerUsagePending,
} from "./run_finalization.ts";
import type {
  CapsuleCompatibilityLevel,
  CapsuleCompatibilityReport,
  CapsulePublicOriginReservation,
  CapsuleUninstall,
  CapsuleUninstallRestorableStatus,
} from "takosumi-contract/capsules";
import { capsuleScopeRef, capsuleWithScopeRef } from "takosumi-contract/capsules";
import type {
  Source,
  SourceSnapshot,
  SourceSyncRun,
} from "takosumi-contract/sources";
import type {
  AccountWorkspaceListParams,
  AccountWorkspacePage,
  Workspace,
  WorkspaceMember,
} from "takosumi-contract/workspaces";
import type { CapsuleMember, CapsuleOwnership } from "../app-ownership/store.ts";
import { appHiddenFromViewer, type AppListViewer } from "../app-ownership/list-visibility.ts";
import {
  APP_OWNERSHIP_HISTORY_MAX_TRANSFERS,
  type AppOwnershipHistory,
  type AppOwnershipTransferRecord,
  type CapsuleOwnershipTransferRow,
} from "./app_payer_history.ts";
import { parseWorkspaceMemberRecord } from "./store_row_mappers.ts";
import type { Project } from "takosumi-contract/projects";
import type { ProviderBindingSet } from "takosumi-contract/connections";
import type {
  InstallConfigCommittedPostApplyRecoveryProof,
  InstallConfigLifecycleAction,
  OutputAllowlistEntry,
  SourceBuildConfig,
} from "takosumi-contract/install-configs";
import {
  ACTIVITY_DEFAULT_LIMIT,
  ACTIVITY_MAX_LIMIT,
  type ActivityEvent,
} from "takosumi-contract/activity";
import {
  clampPageLimit,
  decodeCursor,
  type Page,
  type PageParams,
  pageFromProbeBy,
  pageSorted,
  pageSortedBy,
  pageSortedDesc,
} from "takosumi-contract/pagination";
import type { Output } from "takosumi-contract/outputs";
import {
  RUN_LIST_DEFAULT_LIMIT,
  RUN_LIST_MAX_LIMIT,
  type ArtifactRecord,
  type Run,
  type RunAuditEvent,
  type RunGroup,
  type RunType,
} from "takosumi-contract/runs";
import { runIsInFlight } from "takosumi-contract/runs";
import type { BackupRecord } from "takosumi-contract/backups";
import type { UsageEvent } from "takosumi-contract/billing";
import { usageEventUsdMicros } from "takosumi-contract/billing";
import type {
  CredentialMintEvent,
  SecurityFinding,
} from "takosumi-contract/security";
import type { JsonValue } from "takosumi-contract";
import { currentRuntime } from "../../shared/runtime/index.ts";
import { log } from "../../shared/log.ts";
import {
  stableJsonDigest,
  stableStringify,
} from "../../adapters/source/digest.ts";
import {
  committedPostApplyRecoveryProofMatches,
  exactCommittedPostApplyRecoveryRowsMatch,
  exactRecoveryProofsEqual,
  type CommittedPostApplyRecoveryRows,
} from "./committed_post_apply_recovery.ts";
import {
  capsuleInterfaceMaterializationIntentContentKey,
  type CapsuleInterfaceMaterializationIntent,
  type CapsuleInterfaceMaterializationIntentDisposition,
  type InterfaceMaterializationWriteAuthority,
  type PlanPinnedCapsuleInterfaceMaterialization,
  validateCapsuleInterfaceMaterializationIntent,
} from "./interface_materialization_intent.ts";

export interface CapsuleListPageParams extends PageParams {
  readonly includeDestroyed?: boolean;
}

/** Validates the current persisted compatibility enum and fails closed. */
export function normalizeStoredCapsuleCompatibilityLevel(
  level: unknown,
): CapsuleCompatibilityLevel {
  if (level === "ready" || level === "needs_patch" || level === "unsupported") {
    return level;
  }
  throw new TypeError(`invalid Capsule compatibility level: ${String(level)}`);
}

/** Validates a persisted report against the current public contract. */
export function normalizeStoredCapsuleCompatibilityReport(
  report: CapsuleCompatibilityReport,
): CapsuleCompatibilityReport {
  if (!report.sourceId?.trim()) {
    throw new TypeError(
      "CapsuleCompatibilityReport must reference a registered Git Source",
    );
  }
  normalizeStoredCapsuleCompatibilityLevel(
    (report as { readonly level: unknown }).level,
  );
  storedCapsuleCompatibilityProviderGraph(report);
  const declarations = (
    report as { readonly rootModuleVariableDeclarations?: unknown }
  ).rootModuleVariableDeclarations;
  return declarations === undefined
    ? report
    : {
        ...report,
        rootModuleVariableDeclarations:
          parseStoredCapsuleRootModuleVariableDeclarations(declarations),
      };
}

export function parseStoredCapsuleRootModuleVariableDeclarations(
  value: unknown,
): NonNullable<
  CapsuleCompatibilityReport["rootModuleVariableDeclarations"]
> {
  if (!Array.isArray(value)) {
    throw new TypeError(
      "stored Capsule root module variable declarations must be an array",
    );
  }
  const names = new Set<string>();
  return value.map((entry, index) => {
    const declaration = closedRecord(
      entry,
      ["name", "type", "hasDefault"],
      `stored Capsule root module variable declarations[${index}]`,
    );
    const name = requiredStoredString(declaration.name, "name");
    if (names.has(name)) {
      throw new TypeError(
        "stored Capsule root module variable declaration names must be unique",
      );
    }
    names.add(name);
    const type = declaration.type;
    if (
      type !== "string" &&
      type !== "number" &&
      type !== "boolean" &&
      type !== "json" &&
      type !== "unknown"
    ) {
      throw new TypeError(
        "stored Capsule root module variable declaration type is invalid",
      );
    }
    return {
      name,
      type,
      hasDefault: requiredStoredBoolean(
        declaration.hasDefault,
        "hasDefault",
      ),
    };
  });
}

/**
 * Closed representation kept in the historical `providers_json` column.
 *
 * The physical column name is private storage history. Its current value is a
 * two-layer graph: every reachable package for policy/supply-chain checks and
 * the selected root's exact identities for bindings/root generation. An old
 * provider array is deliberately not inferred as either layer (see
 * `classifyStoredCapsuleCompatibilityProviderColumn` for that retired shape).
 */
export interface StoredCapsuleCompatibilityProviderGraph {
  readonly providerPackages: CapsuleCompatibilityReport["providerPackages"];
  readonly rootProviderRequirements: CapsuleCompatibilityReport["rootProviderRequirements"];
}

export function storedCapsuleCompatibilityProviderGraph(
  report: CapsuleCompatibilityReport,
): StoredCapsuleCompatibilityProviderGraph {
  return parseStoredCapsuleCompatibilityProviderGraph({
    providerPackages: (report as { readonly providerPackages?: unknown })
      .providerPackages,
    rootProviderRequirements: (
      report as { readonly rootProviderRequirements?: unknown }
    ).rootProviderRequirements,
  });
}

export function parseStoredCapsuleCompatibilityProviderGraph(
  value: unknown,
): StoredCapsuleCompatibilityProviderGraph {
  const record = closedRecord(
    value,
    ["providerPackages", "rootProviderRequirements"],
    "stored Capsule compatibility provider graph",
  );
  if (!Array.isArray(record.providerPackages)) {
    throw new TypeError(
      "stored Capsule compatibility provider graph.providerPackages must be an array",
    );
  }
  if (!Array.isArray(record.rootProviderRequirements)) {
    throw new TypeError(
      "stored Capsule compatibility provider graph.rootProviderRequirements must be an array",
    );
  }
  return {
    providerPackages: record.providerPackages.map((entry, index) => {
      const providerPackage = closedRecord(
        entry,
        ["source", "allowed"],
        `stored Capsule compatibility providerPackages[${index}]`,
        ["version"],
      );
      return {
        source: requiredStoredString(providerPackage.source, "source"),
        ...(providerPackage.version === undefined
          ? {}
          : {
              version: requiredStoredString(
                providerPackage.version,
                "version",
              ),
            }),
        allowed: requiredStoredBoolean(providerPackage.allowed, "allowed"),
      };
    }),
    rootProviderRequirements: record.rootProviderRequirements.map(
      (entry, index) => {
        const requirement = closedRecord(
          entry,
          ["source", "moduleLocalName"],
          `stored Capsule compatibility rootProviderRequirements[${index}]`,
          ["childAlias", "version", "credentialRequired"],
        );
        return {
          source: requiredStoredString(requirement.source, "source"),
          moduleLocalName: requiredStoredString(
            requirement.moduleLocalName,
            "moduleLocalName",
          ),
          ...(requirement.childAlias === undefined
            ? {}
            : {
                childAlias: requiredStoredString(
                  requirement.childAlias,
                  "childAlias",
                ),
              }),
          ...(requirement.version === undefined
            ? {}
            : {
                version: requiredStoredString(requirement.version, "version"),
              }),
          ...(requirement.credentialRequired === undefined
            ? {}
            : {
                credentialRequired: requiredStoredBoolean(
                  requirement.credentialRequired,
                  "credentialRequired",
                ),
              }),
        };
      },
    ),
  };
}

/**
 * Which representation a stored `providers_json` value uses.
 *
 * - `graph`: the current closed two-layer value accepted by
 *   `parseStoredCapsuleCompatibilityProviderGraph`.
 * - `retired_flat_array`: the value releases wrote before the two-layer graph
 *   (first written 2026-08-27). It is a bare JSON array with one object per
 *   child-module provider, each in one of the two retired element shapes
 *   below. An analysis that found no provider, or failed, wrote `[]`.
 *
 *   Analyzer requirement (2026-06-07 .. 2026-08-27 17:07 UTC). The analyzer
 *   result was stored as is, plus the per-era enrichment keys:
 *
 *   ```ts
 *   {
 *     source: string;               // always
 *     allowed: boolean;             // always
 *     aliases?: string[];           // configuration alias names
 *     versionConstraint?: string;
 *     credentialSources?: ("takosumi_managed" | "user_env_set")[];
 *                                   // 2026-06-09 .. 06-20 (catalog enrichment)
 *     ownershipOptions?: string[];  // 2026-06-20 .. 06-27 (ownership enrichment)
 *     credentialRequired?: boolean; // since 2026-07-14
 *     localName?: string;           // since 2026-07-29
 *   }
 *   ```
 *
 *   Provider-neutral requirement (2026-08-27 17:07 UTC until the graph; the
 *   pre-squash `f93f163ef` and `94d3de2ea` builds):
 *
 *   ```ts
 *   {
 *     source: string;
 *     moduleLocalName: string;
 *     allowed: boolean;
 *     childAlias?: string;
 *     version?: string;
 *     credentialRequired?: boolean;
 *   }
 *   ```
 *
 * Classification never converts one shape into the other: a flat list has a
 * single layer, so it can be neither the package-policy layer nor the root's
 * exact identities. Ordinary report readers keep rejecting it. Only a caller
 * that moves a stored report without interpreting its analysis, such as the
 * operator Source ownership migration, uses this function. Anything else
 * (malformed graph, scalar, field outside both element shapes) is a damaged row
 * and throws.
 */
export type StoredCapsuleCompatibilityProviderColumnShape =
  | "graph"
  | "retired_flat_array";

const RETIRED_CREDENTIAL_SOURCES: ReadonlySet<unknown> = new Set([
  "takosumi_managed",
  "user_env_set",
]);

export function classifyStoredCapsuleCompatibilityProviderColumn(
  value: unknown,
): StoredCapsuleCompatibilityProviderColumnShape {
  if (!Array.isArray(value)) {
    parseStoredCapsuleCompatibilityProviderGraph(value);
    return "graph";
  }
  value.forEach((entry, index) => {
    const label = `stored Capsule compatibility retired providers[${index}]`;
    const providerNeutral =
      typeof entry === "object" &&
      entry !== null &&
      "moduleLocalName" in entry;
    const requirement = providerNeutral
      ? closedRecord(entry, ["source", "moduleLocalName", "allowed"], label, [
          "childAlias",
          "version",
          "credentialRequired",
        ])
      : closedRecord(entry, ["source", "allowed"], label, [
          "aliases",
          "versionConstraint",
          "credentialSources",
          "ownershipOptions",
          "credentialRequired",
          "localName",
        ]);
    requiredStoredString(requirement.source, `${label}.source`);
    requiredStoredBoolean(requirement.allowed, `${label}.allowed`);
    if (providerNeutral) {
      requiredStoredString(
        requirement.moduleLocalName,
        `${label}.moduleLocalName`,
      );
    }
    for (const field of [
      "versionConstraint",
      "localName",
      "childAlias",
      "version",
    ] as const) {
      if (requirement[field] !== undefined) {
        requiredStoredString(requirement[field], `${label}.${field}`);
      }
    }
    if (requirement.credentialRequired !== undefined) {
      requiredStoredBoolean(
        requirement.credentialRequired,
        `${label}.credentialRequired`,
      );
    }
    for (const field of ["aliases", "ownershipOptions"] as const) {
      const list = requirement[field];
      if (
        list !== undefined &&
        (!Array.isArray(list) ||
          list.some((item) => typeof item !== "string"))
      ) {
        throw new TypeError(`${label}.${field} must be an array of strings`);
      }
    }
    const credentialSources = requirement.credentialSources;
    if (
      credentialSources !== undefined &&
      (!Array.isArray(credentialSources) ||
        credentialSources.some((item) => !RETIRED_CREDENTIAL_SOURCES.has(item)))
    ) {
      throw new TypeError(
        `${label}.credentialSources must list takosumi_managed or user_env_set`,
      );
    }
  });
  return "retired_flat_array";
}

function closedRecord(
  value: unknown,
  requiredKeys: readonly string[],
  label: string,
  optionalKeys: readonly string[] = [],
): Readonly<Record<string, unknown>> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new TypeError(`${label} must be an object`);
  }
  const record = value as Readonly<Record<string, unknown>>;
  const allowedKeys = new Set([...requiredKeys, ...optionalKeys]);
  if (Object.keys(record).some((key) => !allowedKeys.has(key))) {
    throw new TypeError(`${label} contains an unsupported field`);
  }
  if (requiredKeys.some((key) => !(key in record))) {
    throw new TypeError(`${label} is missing a required field`);
  }
  return record;
}

function requiredStoredString(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`${field} must be a non-empty string`);
  }
  return value;
}

function requiredStoredBoolean(value: unknown, field: string): boolean {
  if (typeof value !== "boolean") {
    throw new TypeError(`${field} must be a boolean`);
  }
  return value;
}

/**
 * Internal (non-public) plan inputs persisted alongside a PlanRun so the queue
 * consumer can re-run the plan after the create call returns. The public PlanRun
 * deliberately keeps only `variablesDigest`; the values live here and are never
 * projected into the public ledger. Retained for an applyable succeeded or
 * approval-waiting Plan until Apply consumes it; other terminal Plans remove it.
 */
export interface PlanRunInputs {
  readonly planRunId: string;
  readonly variables: Readonly<Record<string, JsonValue>>;
  readonly rollbackInstallConfig?: PlanRun["rollbackInstallConfig"];
  /**
   * Private Plan-time fence for host-materialized, non-secret module values.
   * Apply re-runs the materializer with this exact digest before dispatch.
   */
  readonly moduleVariableMaterializationDigest?: string;
  /** Optional child-module wrapper generated from DB/provider configuration. */
  readonly generatedRoot?: DispatchGeneratedRoot;
  /** Operator module wrapper; never sourced from Capsule input. */
  readonly operatorModule?: {
    readonly files: readonly {
      readonly path: string;
      readonly text: string;
    }[];
  };
  /** Historical one-shot state adoption; no current route creates it. */
  readonly stateAdoption?: DispatchStateAdoption;
  /** Exact canonical state descriptor; never part of a public Run. */
  readonly priorState?: DispatchPriorState;
  /** Workspace-local, non-secret capture selection; never a public projection. */
  readonly workspaceOutputAllowlist?: Readonly<
    Record<string, OutputAllowlistEntry>
  >;
  /** Explicit InstallConfig projection for UI/public Output reads. */
  readonly outputAllowlist?: Readonly<Record<string, OutputAllowlistEntry>>;
  readonly sourceBuild?: SourceBuildConfig;
  readonly lifecycleActions?: readonly InstallConfigLifecycleAction[];
  /** Exact value-free Interface blueprint authority captured at Plan time. */
  readonly interfaceMaterialization?: PlanPinnedCapsuleInterfaceMaterialization;
  /**
   * Value-free run-scoped sensitive input wiring pinned at Plan: the exact
   * generated-root ephemeral variable, the provider instance that reads it, the
   * nonce baked into the reviewed root, and the deliverable binding names. The
   * values themselves are minted at Apply and never persist here.
   */
  readonly runtimeInputs?: readonly DispatchRuntimeInputs[];
  /** Exact value-free service declaration; grants are minted per winning Run. */
  readonly privateRunFileSlots?: readonly { readonly slot: string }[];
  /** Non-secret binding proof usable only for a completed manual Destroy receipt. */
  readonly destroyReceiptBindingProof?: import("../connections/mod.ts").DestroyReceiptBindingProof;
  /** Read-only legacy envelope retained for historical PlanRun rows. */
  readonly sealed?: LegacySealedPlanRunInputs;
}

/**
 * Historical encrypted PlanRunInputs envelope. New preparation no longer
 * writes it, but persisted rows remain readable during retirement.
 */
export interface LegacySealedPlanRunInputs {
  readonly ciphertext: string;
  readonly contentDigest: string;
  readonly names: readonly string[];
}

/**
 * Private Workspace-management lifecycle.  This is deliberately separate
 * from the public Workspace contract and from a Capsule's execution epoch.
 */
export type WorkspaceManagementState =
  | "active"
  | "draining"
  | "frozen"
  | "released";

export interface WorkspaceManagement {
  readonly workspaceId: string;
  readonly managementState: WorkspaceManagementState;
  readonly managementEpoch: number;
}

/** Exact active-management authority captured before a new admission. */
export interface WorkspaceManagementAuthority {
  readonly workspaceId: string;
  readonly managementState: "active";
  readonly managementEpoch: number;
}

/** Metadata replacement from one observed row and original management epoch. */
export interface WorkspaceReplacementInput {
  readonly workspace: Workspace;
  readonly expectedWorkspace: Workspace;
  readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
}

/** Accounts mutation; absence of a member only authorizes the namespace owner. */
export interface WorkspaceAccountReplacementInput extends WorkspaceReplacementInput {
  readonly actorAccountId: string;
  readonly expectedActor?: WorkspaceMember;
  /** Trusted shared-account policy; namespace ownership alone grants nothing. */
  readonly requireCurrentMembership?: boolean;
}

export type WorkspaceAccountAuthority = Pick<WorkspaceAccountReplacementInput,
  "actorAccountId" | "expectedWorkspace" | "expectedActor" | "requireCurrentMembership">;

/** Existing namespace-owner / active owner-admin policy, without a target mutation. */
export function workspaceAccountAuthorityAllowed(input: WorkspaceAccountAuthority): boolean {
  if (!input.actorAccountId) return false;
  if (!input.requireCurrentMembership && input.expectedWorkspace.ownerUserId === input.actorAccountId) return true;
  const actor = input.expectedActor;
  if (actor) parseWorkspaceMemberRecord(actor);
  return actor?.accountId === input.actorAccountId && actor.workspaceId === input.expectedWorkspace.id &&
    actor.status === "active" && (actor.roles.includes("owner") || actor.roles.includes("admin"));
}

export function workspaceAccountReplacementAllowed(input: WorkspaceAccountReplacementInput): boolean {
  return input.workspace.id === input.expectedWorkspace.id && workspaceAccountAuthorityAllowed(input);
}

export function validateWorkspaceReplacement(input: WorkspaceReplacementInput): void {
  const { workspace, expectedWorkspace, expectedWorkspaceManagementAuthority } = input;
  assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, workspace.id);
  for (const key of ["id", "handle", "type", "ownerUserId", "createdAt"] as const) {
    if (workspace[key] !== expectedWorkspace[key]) {
      throw new TypeError(`Workspace replacement cannot change ${key}`);
    }
  }
}

export interface WorkspaceOwnerMemberRepairInput {
  readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
  readonly expectedWorkspace: Workspace;
  readonly expectedMember?: WorkspaceMember;
  readonly member: WorkspaceMember;
}

export interface WorkspaceMemberMutationInput extends WorkspaceOwnerMemberRepairInput {
  readonly expectedActor: WorkspaceMember;
  readonly requiredActorRole?: "owner";
}

/** Immutable identities and the reviewed member delta, before any I/O. */
export function validateWorkspaceMemberReplacement(input: WorkspaceOwnerMemberRepairInput): void {
  const { member, expectedMember, expectedWorkspace } = input;
  parseWorkspaceMemberRecord(member);
  if (expectedMember) parseWorkspaceMemberRecord(expectedMember);
  assertWorkspaceManagementAuthorityInput(input.expectedWorkspaceManagementAuthority, member.workspaceId);
  if (
    expectedWorkspace.id !== member.workspaceId ||
    (expectedMember !== undefined && (
      expectedMember.workspaceId !== member.workspaceId ||
      expectedMember.accountId !== member.accountId ||
      expectedMember.id !== member.id ||
      expectedMember.createdAt !== member.createdAt
    )) ||
    member.roles.length === 0 ||
    member.roles.some((role) => !["owner", "admin", "member", "viewer"].includes(role)) ||
    !["active", "invited", "suspended"].includes(member.status)
  ) throw new TypeError("Workspace membership replacement is invalid");
}

/** This is checked again against exact current rows by every durable adapter. */
export function workspaceMemberMutationAllowed(input: WorkspaceMemberMutationInput): boolean {
  const { expectedActor: actor, expectedMember: current, member, expectedWorkspace } = input;
  parseWorkspaceMemberRecord(actor);
  return actor.workspaceId === member.workspaceId && actor.status === "active" &&
    (actor.roles.includes("owner") || actor.roles.includes("admin")) &&
    (input.requiredActorRole !== "owner" || actor.roles.includes("owner")) &&
    (!(member.roles.includes("owner") || current?.roles.includes("owner")) || actor.roles.includes("owner")) &&
    (member.accountId !== expectedWorkspace.ownerUserId ||
      (member.status === "active" && member.roles.includes("owner")));
}

export function workspaceMemberMutationDropsOwner(input: WorkspaceOwnerMemberRepairInput): boolean {
  return input.expectedMember?.status === "active" && input.expectedMember.roles.includes("owner") &&
    (input.member.status !== "active" || !input.member.roles.includes("owner"));
}

export function validateWorkspaceOwnerMemberRepair(input: WorkspaceOwnerMemberRepairInput): void {
  validateWorkspaceMemberReplacement(input);
  if (
    input.member.accountId !== input.expectedWorkspace.ownerUserId ||
    input.member.status !== "active" || input.member.roles.length !== 1 || input.member.roles[0] !== "owner"
  ) throw new TypeError("Workspace owner repair must derive the stored namespace owner");
}

/** Initial roster authority belongs only to this exact fresh candidate. */
export function validateWorkspaceInitialOwner(candidate: Workspace, member: WorkspaceMember): void {
  if (member.createdAt !== candidate.createdAt || member.updatedAt !== candidate.updatedAt) {
    throw new TypeError("Initial member must match the new Workspace candidate");
  }
  validateWorkspaceOwnerMemberRepair({
    member, expectedWorkspace: candidate,
    expectedWorkspaceManagementAuthority: { workspaceId: candidate.id, managementState: "active", managementEpoch: 1 },
  });
}

/** Existing shared creation is a read, never a membership repair. */
export function sharedWorkspaceCreationAllowed(current: Workspace, candidate: Workspace, member: WorkspaceMember | undefined): boolean {
  return (["handle", "displayName", "type", "ownerUserId"] as const).every((key) => current[key] === candidate[key]) &&
    member?.workspaceId === current.id && member.accountId === current.ownerUserId && isCanonicalActiveWorkspaceOwner(member);
}

/** Initial roster authority belongs only to this exact fresh personal candidate. */
export function validatePersonalWorkspaceBootstrapOwnerMember(
  ownerUserId: string, candidate: Workspace, member: WorkspaceMember,
): void {
  if (candidate.ownerUserId !== ownerUserId || candidate.type !== "personal" ||
    member.createdAt !== candidate.createdAt || member.updatedAt !== candidate.updatedAt) {
    throw new TypeError("Personal bootstrap member must match the new owner candidate");
  }
  validateWorkspaceInitialOwner(candidate, member);
}

/** Private source snapshots are never forwarded to a billing owner. */
export interface StoredWorkspaceBillingBindingIntent extends WorkspaceBillingBindingIntent {
  readonly originalWorkspace: Workspace;
  readonly originalActor: WorkspaceMember;
  readonly originalAuthority: WorkspaceManagementAuthority;
}

export type WorkspaceBillingBindingMutationResult<T> =
  | { readonly status: "created"; readonly record: T }
  | { readonly status: "existing"; readonly record: T }
  | { readonly status: "conflict" }
  | { readonly status: "refused" };

export interface WorkspaceBillingBindingClaimInput {
  readonly expectedIntent: StoredWorkspaceBillingBindingIntent;
  readonly binding: WorkspaceBillingBinding;
}

export function assertWorkspaceBillingBindingRecord(binding: WorkspaceBillingBinding): void {
  const strings = [binding.workspaceId, binding.intentId, binding.billingAuthority, binding.workspaceRef,
    binding.actorAccountId, binding.organizationRef, binding.ownerAcknowledgementRef];
  if (strings.some((value) => typeof value !== "string" || !value || value.length > 256) ||
    !/^[A-Za-z0-9_-]{8,128}$/.test(binding.workspaceRef) || !Number.isSafeInteger(binding.managementEpoch) || binding.managementEpoch < 1 ||
    [binding.workspaceCreatedAt, binding.createdAt, binding.boundAt].some((value) => typeof value !== "string" || value !== new Date(value).toISOString())) {
    throw new TypeError("Invalid retained Workspace billing binding");
  }
}

/** New enrollment requires the real current owner/admin membership, without namespace-owner fallback. */
export function assertWorkspaceBillingIntent(input: StoredWorkspaceBillingBindingIntent): void {
  const strings = [input.intentId, input.workspaceId, input.billingAuthority, input.workspaceRef, input.actorAccountId];
  if (strings.some((value) => typeof value !== "string" || !value || value.length > 256) ||
    !/^[A-Za-z0-9_-]{8,128}$/.test(input.workspaceRef) ||
    input.createdAt !== new Date(input.createdAt).toISOString() ||
    input.workspaceCreatedAt !== input.originalWorkspace.createdAt || input.workspaceId !== input.originalWorkspace.id ||
    input.managementEpoch !== input.originalAuthority.managementEpoch) throw new TypeError("Invalid Workspace billing intent");
  assertWorkspaceManagementAuthorityInput(input.originalAuthority, input.workspaceId);
  const member = parseWorkspaceMemberRecord(input.originalActor);
  if (member.workspaceId !== input.workspaceId || member.accountId !== input.actorAccountId ||
    member.status !== "active" || (!member.roles.includes("owner") && !member.roles.includes("admin"))) {
    throw new TypeError("Workspace billing intent requires current owner/admin membership");
  }
}

export function assertWorkspaceBillingClaim(input: WorkspaceBillingBindingClaimInput): void {
  assertWorkspaceBillingIntent(input.expectedIntent);
  assertWorkspaceBillingBindingRecord(input.binding);
  if (!workspaceBillingIntentMatches(input.binding, input.expectedIntent) ||
    !input.binding.organizationRef || input.binding.organizationRef.length > 256 ||
    !input.binding.ownerAcknowledgementRef || input.binding.ownerAcknowledgementRef.length > 256 ||
    input.binding.boundAt !== new Date(input.binding.boundAt).toISOString()) throw new TypeError("Invalid Workspace billing owner acknowledgement");
}

/** Concurrent prepare candidates select one intent; they cannot switch its scope or incarnation. */
export function workspaceBillingPreparationMatches(left: StoredWorkspaceBillingBindingIntent, right: StoredWorkspaceBillingBindingIntent): boolean {
  const sameOriginalIntentPayload = left.intentId !== right.intentId ||
    (left.workspaceRef === right.workspaceRef && left.actorAccountId === right.actorAccountId &&
      left.createdAt === right.createdAt && left.managementEpoch === right.managementEpoch &&
      stableStringify(left.originalWorkspace) === stableStringify(right.originalWorkspace) &&
      stableStringify(left.originalActor) === stableStringify(right.originalActor) &&
      stableStringify(left.originalAuthority) === stableStringify(right.originalAuthority));
  return sameOriginalIntentPayload && left.workspaceId === right.workspaceId && left.billingAuthority === right.billingAuthority &&
    left.workspaceCreatedAt === right.workspaceCreatedAt && left.originalWorkspace.ownerUserId === right.originalWorkspace.ownerUserId &&
    left.originalWorkspace.type === right.originalWorkspace.type && left.originalWorkspace.handle === right.originalWorkspace.handle;
}

/** A malformed row cannot count as authority merely because it contains owner. */
export function isCanonicalActiveWorkspaceOwner(value: unknown): boolean {
  try {
    const member = parseWorkspaceMemberRecord(value);
    return member.status === "active" && member.roles.includes("owner");
  } catch {
    return false;
  }
}

/** Shared synchronous authority for co-located in-memory domain stores. */
export interface WorkspaceManagementAdmissionValidator {
  isWorkspaceManagementAdmissionAllowed(
    workspaceId: string,
    expected?: WorkspaceManagementAuthority,
  ): boolean;
  /** Optional private drain settlement; absent implementations fail closed. */
  isWorkspaceManagementDraining?(
    expected: FreezeWorkspaceManagementExpectation,
  ): boolean;
  /**
   * Optional co-located read for the open install-attempt listing: whether a
   * Capsule exists, is not destroyed and was never applied.
   */
  isNeverAppliedCapsule?(capsuleId: string): boolean;
}

export class WorkspaceManagementAdmissionConflictError extends Error {
  override readonly name = "WorkspaceManagementAdmissionConflictError";

  constructor(readonly workspaceId: string) {
    super(`Workspace ${workspaceId} is not accepting new management work`);
  }
}

export type BeginWorkspaceDrainingResult =
  | {
      readonly status: "started" | "existing";
      readonly management: WorkspaceManagement;
    }
  | {
      readonly status: "conflict";
      readonly management: WorkspaceManagement;
    }
  | { readonly status: "not_found" };

export type FreezeWorkspaceManagementExpectation = WorkspaceManagement & {
  readonly managementState: "draining";
};

export type FreezeWorkspaceManagementResult =
  | {
      readonly status: "frozen" | "existing" | "blocked" | "conflict";
      readonly management: WorkspaceManagement;
    }
  | { readonly status: "not_found" };

export function assertWorkspaceFreezeExpectation(
  expected: FreezeWorkspaceManagementExpectation,
): void {
  if (
    !expected || typeof expected !== "object" ||
    typeof expected.workspaceId !== "string" || expected.workspaceId.trim() === "" ||
    expected.managementState !== "draining" ||
    !Number.isSafeInteger(expected.managementEpoch) || expected.managementEpoch < 1
  ) throw new TypeError("Workspace freeze requires one exact draining management observation");
}

function validWorkspaceManagementState(
  value: unknown,
): value is WorkspaceManagementState {
  return (
    value === "active" ||
    value === "draining" ||
    value === "frozen" ||
    value === "released"
  );
}

/** Validate a stored private state before it can influence admission. */
export function normalizeWorkspaceManagement(
  workspaceId: string,
  managementState: unknown,
  managementEpoch: unknown,
): WorkspaceManagement {
  const epoch = Number(managementEpoch);
  if (
    !validWorkspaceManagementState(managementState) ||
    !Number.isSafeInteger(epoch) ||
    epoch < 1
  ) {
    throw new TypeError(`Workspace ${workspaceId} management state is invalid`);
  }
  return {
    workspaceId,
    managementState,
    managementEpoch: epoch,
  };
}

/** Validate caller-captured active authority before issuing a guarded write. */
export function assertWorkspaceManagementAuthorityInput(
  expected: WorkspaceManagementAuthority,
  workspaceId: string,
): void {
  if (
    typeof expected.workspaceId !== "string" ||
    expected.workspaceId.trim() === "" ||
    expected.workspaceId !== workspaceId ||
    expected.managementState !== "active" ||
    !Number.isSafeInteger(expected.managementEpoch) ||
    expected.managementEpoch < 1
  ) {
    throw new TypeError(
      `Workspace ${workspaceId} management authority expectation is invalid`,
    );
  }
}

/** Shared fail-closed admission predicate for all storage adapters. */
export function assertWorkspaceManagementAdmission(
  actual: WorkspaceManagement | undefined,
  workspaceId: string,
  expected?: WorkspaceManagementAuthority,
): WorkspaceManagement {
  if (expected !== undefined) {
    assertWorkspaceManagementAuthorityInput(expected, workspaceId);
  }
  if (
    actual === undefined ||
    actual.workspaceId !== workspaceId ||
    actual.managementState !== "active" ||
    (expected !== undefined &&
      actual.managementEpoch !== expected.managementEpoch)
  ) {
    throw new WorkspaceManagementAdmissionConflictError(workspaceId);
  }
  return actual;
}

/** Atomic empty-Workspace delete input: the observed Workspace plus its captured authority. */
export interface DeleteWorkspaceExclusiveInput {
  readonly expectedWorkspace: Workspace;
  readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
  readonly expectedActor?: WorkspaceMember;
  readonly requireCurrentMembership?: boolean;
}

export type DeleteWorkspaceExclusiveResult =
  | { readonly status: "deleted" }
  | { readonly status: "not_found" }
  | { readonly status: "conflict" }
  | { readonly status: "blocked"; readonly blockers: readonly string[] };

/** Atomic Source delete + `source.deleted` Activity input. */
export interface DeleteSourceWithActivityInput {
  readonly expectedSource: StoredSource;
  readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
  readonly activity: ActivityEvent;
}

/** Final retirement boundary after archive custody has removed the referenced bytes. */
export type RetireSourceInput = DeleteSourceWithActivityInput & {
  /** Archive deletion covered this complete immutable snapshot census. */
  readonly expectedSnapshotCount: number;
  readonly expectedSourceSyncRunCount: number;
};
export type RetireSourceResult = DeleteSourceWithActivityResult;

export type DeleteSourceWithActivityResult =
  | { readonly status: "deleted"; readonly source: StoredSource }
  | { readonly status: "not_found" }
  | { readonly status: "conflict" }
  | { readonly status: "blocked"; readonly blockers: readonly string[] };

/**
 * One immutable Plan preparation unit. The Run must not become queue-visible
 * unless its exact private inputs commit with it. `inputs` is the at-rest
 * representation (possibly sealed); the Run's `executionInputsDigest` pins
 * the canonical plaintext bundle.
 */
export interface SourceSyncPlanAdmission {
  readonly sourceSyncRunId: string;
  readonly target: SourceSyncAutoUpdateTarget;
  readonly snapshot: Pick<SourceSnapshot, "id" | "workspaceId" | "sourceId" | "url" | "ref" | "path">;
}

export interface PreparePlanRunInput {
  readonly run: PlanRun;
  readonly inputs: PlanRunInputs;
  readonly sourceSyncPlan?: SourceSyncPlanAdmission;
  /**
   * Optional exact Capsule authority fence for a configuration Plan.  The
   * store validates this in the same transaction that publishes the Run row;
   * ordinary plan callers omit it and retain their existing behavior.
   */
  readonly expectedCapsulePlanAuthority?: CapsulePlanCreationFence;
  /** Optional exact active Workspace-management authority for new admission. */
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
}

/**
 * Exact Capsule authority captured by the configuration-plan coordinator.
 * `currentStateVersionId` uses `undefined` for the no-state cursor (SQL/D1
 * adapters translate their nullable column to the same value).
 */
export interface CapsulePlanCreationFence {
  readonly installConfigId: string;
  readonly executionAuthorityEpoch: number;
  readonly currentStateGeneration: number;
  readonly currentStateVersionId: string | undefined;
}

/**
 * Exact Capsule authority captured before an ApplyRun is admitted.  Apply
 * creation is the last queue-visible boundary after plan preparation, so the
 * original Capsule owner, lifecycle status captured during Apply preparation,
 * install target, and state cursor must still be unchanged.
 */
export interface CapsuleApplyRunAdmissionFence {
  readonly capsuleId: string;
  readonly workspaceId: string;
  readonly environment: string;
  readonly status: Exclude<Capsule["status"], "destroyed">;
  readonly installConfigId: string;
  readonly executionAuthorityEpoch: number;
  readonly currentStateVersionId: string | null;
  readonly currentStateGeneration: number;
  /** An unattended update requires the current explicit opt-in at admission. */
  readonly requireAutoUpdate?: true;
  /** New automatic admissions must still own the pending Plan reservation. */
  readonly requireReservedAutoApply?: true;
  /** Exact live request authorizing a finalizer-created destroy Plan. */
  readonly uninstall?: {
    readonly id: string;
    readonly destroyPlanRunId: string;
  };
}

/** Raised when a new Capsule-bound ApplyRun lost its captured Capsule fence. */
export class CapsuleApplyRunAdmissionConflictError extends Error {
  override readonly name = "CapsuleApplyRunAdmissionConflictError";

  constructor(readonly capsuleId: string | undefined) {
    super(
      capsuleId === undefined
        ? "Capsule-bound ApplyRun admission fence is missing or mismatched"
        : `Capsule ${capsuleId} changed before its ApplyRun could be admitted`,
    );
  }
}

function isCapsuleApplyRunAdmissionStatus(
  value: unknown,
): value is CapsuleApplyRunAdmissionFence["status"] {
  return value === "pending" || value === "active" || value === "stale" ||
    value === "error" || value === "disabled" || value === "uninstalled";
}

function isCapsuleApplyRunAdmissionFenceShape(
  value: unknown,
): value is CapsuleApplyRunAdmissionFence {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const fence = value as Record<string, unknown>;
  const uninstall = fence.uninstall as Record<string, unknown> | undefined;
  return typeof fence.capsuleId === "string" && fence.capsuleId.trim() !== "" &&
    typeof fence.workspaceId === "string" && fence.workspaceId.trim() !== "" &&
    typeof fence.environment === "string" && fence.environment.trim() !== "" &&
    isCapsuleApplyRunAdmissionStatus(fence.status) &&
    typeof fence.installConfigId === "string" &&
    fence.installConfigId.trim() !== "" &&
    Number.isSafeInteger(fence.executionAuthorityEpoch) &&
    (fence.executionAuthorityEpoch as number) >= 1 &&
    (fence.currentStateVersionId === null ||
      (typeof fence.currentStateVersionId === "string" &&
        fence.currentStateVersionId.trim() !== "")) &&
    Number.isSafeInteger(fence.currentStateGeneration) &&
    (fence.currentStateGeneration as number) >= 0 &&
    (fence.requireAutoUpdate === undefined || fence.requireAutoUpdate === true) &&
    (fence.requireReservedAutoApply === undefined ||
      (fence.requireReservedAutoApply === true && fence.requireAutoUpdate === true)) &&
    (uninstall === undefined ||
      (fence.status === "uninstalled" &&
        typeof uninstall === "object" && uninstall !== null &&
        typeof uninstall.id === "string" &&
        uninstall.id.trim() !== "" &&
        typeof uninstall.destroyPlanRunId === "string" &&
        uninstall.destroyPlanRunId.trim() !== ""));
}

/** Validate a present ApplyRun Capsule fence before mutable admission work. */
export function assertCapsuleApplyRunAdmissionFenceInput(
  expectedCapsule: CapsuleApplyRunAdmissionFence,
): void {
  if (!isCapsuleApplyRunAdmissionFenceShape(expectedCapsule)) {
    throw new TypeError("Capsule ApplyRun admission fence is invalid");
  }
}

/** Build the exact ApplyRun Capsule fence from one captured Capsule snapshot. */
export function capsuleApplyRunAdmissionFence(
  capsule: Capsule,
  executionAuthorityEpoch: number,
  uninstall?: CapsuleApplyRunAdmissionFence["uninstall"],
): CapsuleApplyRunAdmissionFence {
  const expectedCapsule = {
    capsuleId: capsule.id,
    workspaceId: capsule.workspaceId,
    environment: capsule.environment,
    status: capsule.status as CapsuleApplyRunAdmissionFence["status"],
    installConfigId: capsule.installConfigId,
    executionAuthorityEpoch,
    currentStateVersionId: capsule.currentStateVersionId ?? null,
    currentStateGeneration: capsule.currentStateGeneration,
    ...(uninstall ? { uninstall } : {}),
  } satisfies CapsuleApplyRunAdmissionFence;
  assertCapsuleApplyRunAdmissionFenceInput(expectedCapsule);
  return expectedCapsule;
}

/** Pure run-side matcher used by every storage adapter's new-row fence. */
export function capsuleApplyRunAdmissionFenceMatchesRun(
  run: ApplyRun,
  expectedCapsule: CapsuleApplyRunAdmissionFence,
): boolean {
  if (!isCapsuleApplyRunAdmissionFenceShape(expectedCapsule)) return false;
  const expected = run.expected as unknown;
  if (typeof expected !== "object" || expected === null || Array.isArray(expected)) {
    return false;
  }
  const guard = expected as {
    readonly capsuleId?: unknown;
    readonly currentStateVersionId?: unknown;
    readonly capsuleExecutionAuthorityEpoch?: unknown;
  };
  return run.capsuleId === expectedCapsule.capsuleId &&
    run.workspaceId === expectedCapsule.workspaceId &&
    (!expectedCapsule.requireAutoUpdate || run.operation === "update") &&
    (expectedCapsule.uninstall === undefined ||
      (run.operation === "destroy" &&
        run.planRunId === expectedCapsule.uninstall.destroyPlanRunId)) &&
    guard.capsuleId === expectedCapsule.capsuleId &&
    guard.currentStateVersionId === expectedCapsule.currentStateVersionId &&
    (guard.capsuleExecutionAuthorityEpoch === undefined
      ? 1
      : guard.capsuleExecutionAuthorityEpoch) ===
      expectedCapsule.executionAuthorityEpoch;
}

/** An already settled reservation cannot authorize a new ApplyRun. */
export function reservedAutoApplyMatches(
  run: ApplyRun,
  plan: PlanRun | undefined,
  expected: CapsuleApplyRunAdmissionFence,
): boolean {
  return expected.requireReservedAutoApply !== true || (
    plan?.pendingAutoApplyRunId === run.id && plan.status === "succeeded" &&
      plan.id === run.planRunId && plan.workspaceId === run.workspaceId &&
      plan.capsuleId === run.capsuleId && plan.operation === run.operation &&
      plan.appliedApplyRunId === undefined
  );
}

/** Pure current-row matcher for the Capsule admission fence. */
export function capsuleApplyRunAdmissionFenceMatchesCurrent(
  capsule: Capsule | undefined,
  executionAuthorityEpoch: number | undefined,
  expectedCapsule: CapsuleApplyRunAdmissionFence,
): boolean {
  if (
    capsule === undefined ||
    !isCapsuleApplyRunAdmissionFenceShape(expectedCapsule) ||
    executionAuthorityEpoch === undefined
  ) {
    return false;
  }
  return capsule.id === expectedCapsule.capsuleId &&
    capsule.workspaceId === expectedCapsule.workspaceId &&
    capsule.environment === expectedCapsule.environment &&
    capsule.status === expectedCapsule.status &&
    capsule.installConfigId === expectedCapsule.installConfigId &&
    executionAuthorityEpoch === expectedCapsule.executionAuthorityEpoch &&
    (capsule.currentStateVersionId ?? null) ===
      expectedCapsule.currentStateVersionId &&
    capsule.currentStateGeneration === expectedCapsule.currentStateGeneration &&
    (!expectedCapsule.requireAutoUpdate || capsule.autoUpdate === true) &&
    (expectedCapsule.uninstall === undefined ||
      (capsule.uninstall !== undefined &&
        capsule.uninstall.phase !== "cancelled" &&
        capsule.uninstall.blockedReason === undefined &&
        capsule.uninstall.id === expectedCapsule.uninstall.id &&
        capsule.uninstall.destroyPlanRunId ===
          expectedCapsule.uninstall.destroyPlanRunId));
}

/** Raised when a fenced configuration Plan lost its Capsule authority race. */
export class CapsulePlanCreationFenceConflictError extends Error {
  override readonly name = "CapsulePlanCreationFenceConflictError";

  constructor(readonly capsuleId: string) {
    super(
      `Capsule ${capsuleId} changed before its fenced Plan could be persisted`,
    );
  }
}

/** Shared fail-closed predicate for in-memory and durable store adapters. */
export function assertCapsulePlanCreationFence(
  capsule: Capsule | undefined,
  executionAuthorityEpoch: number | undefined,
  expected: CapsulePlanCreationFence,
): void {
  if (
    capsule === undefined ||
    executionAuthorityEpoch !== expected.executionAuthorityEpoch ||
    capsule.installConfigId !== expected.installConfigId ||
    capsule.currentStateGeneration !== expected.currentStateGeneration ||
    capsule.currentStateVersionId !== expected.currentStateVersionId
  ) {
    throw new CapsulePlanCreationFenceConflictError(capsule?.id ?? "unknown");
  }
}

export interface PreparePlanRunResult {
  readonly status: "created" | "existing";
  readonly run: PlanRun;
}

/** Small aggregate read used by the per-Capsule usage projection. */
export interface CapsuleUsageTotals {
  readonly usdMicros: number;
  readonly eventCount: number;
  readonly ratedEventCount: number;
}

/** Leave room for kind filters under D1's per-statement bind-parameter ceiling. */
export const PLAN_RUN_LOOKUP_BATCH_SIZE = 96;

/** Fold SQL GROUP BY rows with the same rated-cost/count rules as the memory store. */
export function capsuleUsageTotalsFromGroups(
  rows: readonly {
    readonly ratingStatus: string;
    readonly count: number | string;
    readonly usdMicros: number | string;
  }[],
): CapsuleUsageTotals {
  let usdMicros = 0;
  let eventCount = 0;
  let ratedEventCount = 0;
  for (const row of rows) {
    const count = Number(row.count) || 0;
    eventCount += count;
    if (row.ratingStatus === "rated") {
      ratedEventCount += count;
      usdMicros += Number(row.usdMicros) || 0;
    }
  }
  return { usdMicros, eventCount, ratedEventCount };
}

/**
 * Failed Plans are terminal and are never dispatched. Their private
 * preparation bundle has no recovery consumer, so retaining it would only
 * leave sensitive/generated inputs in the sidecar indefinitely. A create-time
 * policy denial is the normal path that reaches `preparePlanRun` already
 * failed, but the status check also keeps manually recovered/legacy failures
 * bounded.
 */
export function planRunPreparationPersistsInputs(run: PlanRun): boolean {
  return run.status !== "failed";
}

export class PlanRunPreparationConflictError extends Error {
  override readonly name = "PlanRunPreparationConflictError";

  constructor(readonly planRunId: string) {
    super(
      `PlanRun ${planRunId} already exists with different immutable preparation inputs`,
    );
  }
}

export function assertPlanRunPreparation(input: PreparePlanRunInput): void {
  const digest = input.run.executionInputsDigest;
  if (!digest?.trim()) {
    throw new TypeError("prepared PlanRun must carry executionInputsDigest");
  }
  if (input.inputs.planRunId !== input.run.id) {
    throw new TypeError("PlanRunInputs must reference the prepared PlanRun");
  }
  if (input.sourceSyncPlan) {
    const { snapshot, target } = input.sourceSyncPlan;
    const owner = target.appAuthority;
    if (!input.run.autoApplyRequested || input.run.capsuleId !== target.capsuleId ||
        !input.expectedCapsulePlanAuthority || input.run.operation !== "update" ||
        snapshot.id !== input.run.sourceSnapshotId || snapshot.workspaceId !== input.run.workspaceId ||
        input.run.origin?.kind !== "revision" || input.run.origin.ref !== snapshot.ref ||
        input.run.createdBy !== (owner.kind === "owned" ? owner.ownerAccountId : "system:auto-update") ||
        input.run.ownershipEpoch !== (owner.kind === "owned" ? owner.ownershipEpoch : undefined) ||
        input.run.appManagementEpoch !== (owner.kind === "owned" ? owner.managementEpoch : undefined)) {
      throw new CapsulePlanCreationFenceConflictError(target.capsuleId);
    }
  }
  if (input.run.dependencySnapshotId !== undefined) {
    throw new TypeError(
      "new PlanRun preparation cannot carry a legacy dependencySnapshotId",
    );
  }
}

/**
 * Canonical digest frame for an independent Plan. Keep the historical
 * dependencySnapshot:null field so queued Plans prepared before dependency
 * retirement retain their exact execution-input digest.
 */
export function planRunExecutionInputsDigestMaterial(inputs: PlanRunInputs) {
  return { planRunInputs: inputs, dependencySnapshot: null };
}

export function planRunPreparationExactlyMatches(
  existingRun: PlanRun | undefined,
  existingInputs: PlanRunInputs | undefined,
  candidate: PreparePlanRunInput,
): existingRun is PlanRun {
  if (!existingRun) return false;
  if (
    existingRun.executionInputsDigest !== candidate.run.executionInputsDigest ||
    stableStringify(planRunPreparationIdentity(existingRun)) !==
      stableStringify(planRunPreparationIdentity(candidate.run)) ||
    (existingInputs !== undefined &&
      !planRunInputsPreparationExactlyMatches(existingInputs, candidate.inputs))
  ) {
    return false;
  }
  // A failed create is intentionally committed without its private inputs.
  // The immutable Run identity/digest still makes an exact retry
  // idempotent, while a missing sidecar on any other terminal row remains a
  // conflict that must not be repaired from mutable state.
  if (
    existingInputs === undefined &&
    !(
      existingRun.status === "failed" &&
      // A runner can fail after a queued row has committed its inputs; the
      // terminal transition then removes that sidecar. An exact replay is
      // still safe when the immutable run identity and execution digest match
      // even though the newly assembled candidate is queued again.
      !planRunPreparationPersistsInputs(existingRun)
    )
  ) {
    return false;
  }
  return true;
}

function planRunInputsPreparationExactlyMatches(
  existing: PlanRunInputs,
  candidate: PlanRunInputs,
): boolean {
  if (
    existing.planRunId === "" ||
    existing.planRunId !== candidate.planRunId
  ) {
    return false;
  }
  if (!existing.sealed && !candidate.sealed) {
    return stableStringify(existing) === stableStringify(candidate);
  }
  if (!existing.sealed || !candidate.sealed) return false;
  // AES-GCM ciphertext intentionally changes on every seal. The stable content
  // digest + key inventory identify the same sealed plaintext, while the Run's
  // executionInputsDigest pins the complete plaintext PlanRunInputs bundle.
  return (
    existing.sealed.contentDigest === candidate.sealed.contentDigest &&
    stableStringify(existing.sealed.names) ===
      stableStringify(candidate.sealed.names)
  );
}

function planRunPreparationIdentity(run: PlanRun) {
  return {
    id: run.id,
    workspaceId: run.workspaceId,
    createdBy: run.createdBy,
    ownershipEpoch: run.ownershipEpoch,
    appManagementEpoch: run.appManagementEpoch,
    capsuleId: run.capsuleId,
    capsuleCurrentStateVersionId: run.capsuleCurrentStateVersionId,
    capsuleExecutionAuthorityEpoch: run.capsuleExecutionAuthorityEpoch,
    source: run.source,
    sourceDigest: run.sourceDigest,
    operation: run.operation,
    dependencySnapshotId: run.dependencySnapshotId,
    runnerProfileId: run.runnerProfileId,
    variablesDigest: run.variablesDigest,
    executionInputsDigest: run.executionInputsDigest,
    rollbackInstallConfig: run.rollbackInstallConfig,
    requiredProviders: run.requiredProviders,
    requiredProviderRequirements: run.requiredProviderRequirements,
    policy: { status: run.policy.status, reasons: run.policy.reasons },
    compatibilityReportId: run.compatibilityReportId,
    baseStateGeneration: run.baseStateGeneration,
    sourceSnapshotId: run.sourceSnapshotId,
    capsuleContext: run.capsuleContext,
    runGroupId: run.runGroupId,
    driftCheck: run.driftCheck,
    refreshOnly: run.refreshOnly,
    autoApplyRequested: run.autoApplyRequested,
    ...(run.destroyConnectionRecovery ? { destroyConnectionRecovery: run.destroyConnectionRecovery } : {}),
  };
}

/**
 * Private sealed-material row. Provider credentials use a Connection id as the
 * owner reference; control-plane runtime material uses a namespaced Capsule
 * reference without creating a ProviderConnection. `connectionId` is the
 * historical column name for that opaque owner reference. The store sees only
 * ciphertext and authenticated metadata; it never decrypts.
 *
 * Historical rows may contain provider-labelled values. New writes use the
 * connection's explicit `secretPartition`; Core must never grow a provider or
 * auth-flow enum merely to persist encrypted bytes.
 */
export type StoredSecretBlobKind = string;

export interface StoredSecretBlob {
  /** Private durable single-flight claim. An expired claim requires reconnect, never blind reuse. */
  readonly renewalLease?: { readonly owner: string; readonly expiresAt: string };
  readonly id: string;
  /** Opaque owner reference; not necessarily a ProviderConnection id. */
  readonly connectionId: string;
  readonly workspaceId?: string;
  readonly kind: StoredSecretBlobKind;
  /** Base64 of the sealed bytes (the crypto prepends the nonce to the ciphertext). */
  readonly ciphertext: string;
  /** Wrapped/encrypted DEK label for the current secret-boundary crypto scheme. */
  readonly encryptedDek: string;
  /** Base64 of the nonce (also embedded in `ciphertext`); kept for blob clarity. */
  readonly nonce: string;
  /** JSON-encoded additional-authenticated-data fields bound into the seal. */
  readonly aad: string;
  readonly keyVersion: number;
  readonly createdAt: string;
  readonly rotatedAt?: string;
}

/** Private account snapshot used by Connection mutations, never by Run mint. */
export type ConnectionActorAuthority = WorkspaceAccountAuthority;

/** One new Connection and, when required, its sealed credential material. */
export interface CreateConnectionRegistrationInput {
  readonly connection: ProviderConnection;
  readonly secretBlob?: StoredSecretBlob;
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  /** Explicit null is internal authority; omission must never select it. */
  readonly actorAuthority: ConnectionActorAuthority | null;
}

/** Internal monotonic expiry transition for one exact Connection snapshot. */
export interface MarkConnectionExpiredIfUnchangedInput {
  readonly expectedConnection: ProviderConnection;
  readonly observedAt: string;
}

/** Management-owned revocation of one observed Connection and its attached material. */
export interface RevokeConnectionIfUnchangedInput {
  readonly expectedConnection: ProviderConnection;
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  readonly actorAuthority: ConnectionActorAuthority | null;
}

/** A verification result belongs to the exact row AND sealed material tested. */
export interface CommitConnectionTestResultInput {
  readonly expectedConnection: ProviderConnection;
  /** null means material was observed absent, not an omitted CAS condition. */
  readonly expectedSecretBlob: StoredSecretBlob | null;
  readonly replacement: ProviderConnection;
  /** Atomic renewal of the exact observed sealed material, never a new owner. */
  readonly replacementSecretBlob?: StoredSecretBlob;
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  readonly actorAuthority: ConnectionActorAuthority | null;
}

function validateConnectionActorAuthority(
  authority: ConnectionActorAuthority | null,
  workspaceId: string | undefined,
): void {
  if (authority === null) return;
  if (!authority || typeof authority !== "object" || workspaceId === undefined ||
    typeof authority.actorAccountId !== "string" || authority.actorAccountId.trim() === "" ||
    authority.expectedWorkspace?.id !== workspaceId) {
    throw new TypeError("Connection mutation requires explicit internal or Workspace account authority");
  }
  if (authority.expectedActor !== undefined) {
    const member = parseWorkspaceMemberRecord(authority.expectedActor);
    if (member.workspaceId !== workspaceId || member.accountId !== authority.actorAccountId) {
      throw new TypeError("Connection actor does not match its Workspace account");
    }
  }
}

function validatePersonalConnectionAuthority(
  connection: ProviderConnection,
  management: WorkspaceManagementAuthority | undefined,
  actorAuthority: ConnectionActorAuthority | null,
): void {
  if (connection.workspaceId !== undefined || management !== undefined || actorAuthority !== null ||
    typeof connection.ownerAccountId !== "string" || connection.ownerAccountId.trim() === "") {
    throw new TypeError("Personal Connection requires an owner and no Workspace authority");
  }
}

export function prepareConnectionTestResult(
  input: CommitConnectionTestResultInput,
): CommitConnectionTestResultInput {
  const snapshot = structuredClone(input);
  const { expectedConnection, expectedSecretBlob, replacement } = snapshot;
  const renewed = snapshot.replacementSecretBlob;
  if (renewed?.renewalLease && (typeof renewed.renewalLease.owner !== "string" ||
    !renewed.renewalLease.owner || renewed.renewalLease.owner.length > 100 ||
    finiteConnectionTimestamp(renewed.renewalLease.expiresAt) === undefined)) {
    throw new TypeError("Connection renewal lease must have a bounded owner and finite expiry");
  }
  if (renewed && (!expectedSecretBlob || renewed.id !== expectedSecretBlob.id ||
    renewed.connectionId !== expectedConnection.id || renewed.workspaceId !== expectedConnection.workspaceId ||
    renewed.kind !== expectedSecretBlob.kind || renewed.createdAt !== expectedSecretBlob.createdAt)) {
    throw new TypeError("Connection renewal cannot replace sealed-material ownership");
  }
  // Both commands require the same exact management scope, but verification
  // may replace only its own result fields, never identity or configuration.
  prepareConnectionRevocation(snapshot);
  if (!replacement || expectedConnection.status === "revoked" ||
    !["pending", "verified", "expired"].includes(replacement.status)) {
    throw new TypeError("Connection test requires an operational result");
  }
  const identity = (connection: ProviderConnection) => {
    const { status: _status, updatedAt: _updatedAt, verifiedAt: _verifiedAt,
      credentialVerification: _verification, scopeHints: _scopeHints, ...rest } = connection;
    return stableStringify(JSON.parse(JSON.stringify(rest)));
  };
  if (identity(expectedConnection) !== identity(replacement)) {
    throw new TypeError("Connection test cannot replace identity or configuration");
  }
  if (expectedSecretBlob !== null && (!expectedSecretBlob ||
    expectedSecretBlob.connectionId !== expectedConnection.id ||
    expectedSecretBlob.workspaceId !== expectedConnection.workspaceId ||
    expectedSecretBlob.kind !== expectedConnection.secretPartition)) {
    throw new TypeError("Connection test requires the observed owner's sealed material or explicit absence");
  }
  if (finiteConnectionTimestamp(replacement.updatedAt) === undefined) {
    throw new TypeError("Connection test requires a finite result timestamp");
  }
  return snapshot;
}

export function prepareConnectionRevocation(
  input: RevokeConnectionIfUnchangedInput,
): RevokeConnectionIfUnchangedInput {
  const snapshot = structuredClone(input);
  const { expectedConnection: connection, expectedWorkspaceManagementAuthority: authority } = snapshot;
  if (!connection || typeof connection.id !== "string" || connection.id.trim() === "") {
    throw new TypeError("Connection revocation requires an observed Connection");
  }
  if (connection.scope === "workspace") {
    if (typeof connection.workspaceId !== "string" || connection.workspaceId.trim() === "" || authority === undefined) {
      throw new TypeError("Workspace Connection revocation requires captured management authority");
    }
    assertWorkspaceManagementAuthorityInput(authority, connection.workspaceId);
  } else if (connection.scope === "personal") {
    validatePersonalConnectionAuthority(connection, authority, snapshot.actorAuthority);
  } else if (connection.scope !== "operator" || connection.workspaceId !== undefined || authority !== undefined) {
    throw new TypeError("Operator Connection revocation cannot carry Workspace authority");
  }
  validateConnectionActorAuthority(snapshot.actorAuthority, connection.workspaceId);
  return snapshot;
}

/** Snapshot before asynchronous storage work; no caller object remains writable. */
export function prepareConnectionRegistration(
  input: CreateConnectionRegistrationInput,
): CreateConnectionRegistrationInput {
  const snapshot = structuredClone(input);
  const { connection, secretBlob, expectedWorkspaceManagementAuthority } = snapshot;
  if ([connection.id, connection.provider, connection.providerSource,
    connection.createdAt, connection.updatedAt].some((value) =>
    typeof value !== "string" || value.trim() === "") || connection.status !== "pending") {
    throw new TypeError("Connection registration requires a new pending Connection");
  }
  if (connection.scope === "workspace") {
    if (typeof connection.workspaceId !== "string" || connection.workspaceId.trim() === "" ||
      expectedWorkspaceManagementAuthority === undefined) {
      throw new TypeError("Workspace Connection registration requires captured management authority");
    }
    assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, connection.workspaceId);
  } else if (connection.scope === "personal") {
    validatePersonalConnectionAuthority(connection, expectedWorkspaceManagementAuthority, snapshot.actorAuthority);
  } else if (connection.scope !== "operator" || connection.workspaceId !== undefined ||
    expectedWorkspaceManagementAuthority !== undefined) {
    throw new TypeError("Operator Connection registration cannot carry Workspace authority");
  }
  validateConnectionActorAuthority(snapshot.actorAuthority, connection.workspaceId);
  if (connection.secretPartition !== undefined &&
    (typeof connection.secretPartition !== "string" || connection.secretPartition.trim() === "")) {
    throw new TypeError("Connection registration has an invalid secret partition");
  }
  if ((connection.secretPartition !== undefined) !== (secretBlob !== undefined)) {
    throw new TypeError("Connection registration must include its declared sealed material");
  }
  if (secretBlob && (
    secretBlob.connectionId !== connection.id || secretBlob.workspaceId !== connection.workspaceId ||
    secretBlob.kind !== connection.secretPartition ||
    [secretBlob.id, secretBlob.ciphertext, secretBlob.encryptedDek, secretBlob.nonce,
      secretBlob.aad, secretBlob.createdAt].some((value) => typeof value !== "string" || value.trim() === "") ||
    !Number.isSafeInteger(secretBlob.keyVersion) || secretBlob.keyVersion < 1
  )) {
    throw new TypeError("Connection registration sealed material does not match its owner");
  }
  return snapshot;
}

/**
 * Prepare the value-reducing Connection expiry transition before any store
 * await. Invalid input returns no transition; callers must fail closed.
 */
export function prepareConnectionExpiration(
  input: MarkConnectionExpiredIfUnchangedInput,
): {
  readonly expectedConnection: ProviderConnection;
  readonly replacement: ProviderConnection;
} | undefined {
  if (!input || typeof input !== "object") return undefined;
  let snapshot: MarkConnectionExpiredIfUnchangedInput;
  try {
    snapshot = structuredClone(input);
  } catch {
    return undefined;
  }
  const expected = snapshot?.expectedConnection;
  if (!expected || typeof expected !== "object") return undefined;
  if (
    typeof expected.id !== "string" ||
    expected.id.trim() === "" ||
    (expected.scope === "personal" &&
      (expected.workspaceId !== undefined || typeof expected.ownerAccountId !== "string" ||
        expected.ownerAccountId.trim() === "")) ||
    (expected.status !== "pending" && expected.status !== "verified")
  ) {
    return undefined;
  }
  const expiresAt = finiteConnectionTimestamp(expected.expiresAt);
  const observedAt = finiteConnectionTimestamp(snapshot.observedAt);
  const updatedAt = finiteConnectionTimestamp(expected.updatedAt);
  if (expiresAt === undefined || observedAt === undefined || updatedAt === undefined) {
    return undefined;
  }
  if (expiresAt > observedAt) return undefined;
  return {
    expectedConnection: expected,
    replacement: {
      ...expected,
      status: "expired",
      // A delayed observer cannot move the operational timestamp backwards.
      updatedAt: updatedAt >= observedAt ? expected.updatedAt : snapshot.observedAt,
    },
  };
}

function finiteConnectionTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? millis : undefined;
}

/**
 * Persisted Source record. Extends the public {@link Source} with internal fields
 * that are NEVER projected into the public API:
 *   - `hookSecretHash` — SHA-256 of the per-source webhook bearer (the plaintext
 *     is returned exactly once at creation and never stored).
 *   - `lastSeenCommit` — last commit the scheduler/webhook observed via a
 *     `source_sync`; used to skip re-syncing when the ref has not moved.
 *   - `autoSync` — whether the scheduler should poll this source.
 *   - `lastAutoSyncAttemptAt` — latest scheduled poll admission, including
 *     failures that never created a SourceSyncRun.
 */
export interface StoredSource extends Source {
  readonly hookSecretHash: string;
  readonly lastSeenCommit?: string;
  readonly lastAutoSyncAttemptAt?: string;
  readonly autoSync: boolean;
  /** Private deterministic creator identity for app-owned Source admission. */
  readonly createdByInstallPlanId?: string;
  /** Durable resume marker; a disabled Source with this marker cannot sync. */
  readonly retiringAt?: string;
  /** Last fully deleted archive ref. Retirement retries resume after this key. */
  readonly retirementArchiveCursor?: string;
  /** Frozen census prevents a late historical row from escaping archive custody. */
  readonly retirementSnapshotCount?: number;
  readonly retirementSourceSyncRunCount?: number;
}

/** Existing Source owner and creator identities are immutable. */
export class SourceOwnershipConflictError extends Error {
  override readonly name = "SourceOwnershipConflictError";
  readonly reason = "source_owned_by_another_app";

  constructor(readonly sourceId: string) {
    super(`Source ${sourceId} owner or creator identity cannot be changed`);
  }
}

function sourceOwnershipIdentityUnchanged(current: StoredSource, next: StoredSource): boolean {
  return current.workspaceId === next.workspaceId &&
    current.ownerCapsuleId === next.ownerCapsuleId &&
    current.createdByInstallPlanId === next.createdByInstallPlanId;
}

/** Create one Workspace-owned Project without changing an occupied id or slug. */
export interface ProjectCreationInput {
  readonly project: Project;
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
}

export type ProjectCreationResult =
  | { readonly status: "created" | "replayed"; readonly project: Project }
  | { readonly status: "conflict" };

/** Create-only when expectedSource is absent; otherwise an exact-record configuration CAS. */
export interface SourceConfigurationWriteInput {
  /** Internal lane convergence: the owner and applied state must still match. */
  readonly expectedOwnerCapsule?: Capsule;
  readonly source: StoredSource;
  readonly expectedSource?: StoredSource;
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
}

export type SourceConfigurationWriteResult =
  | { readonly status: "created" | "updated" | "replayed"; readonly source: StoredSource }
  | { readonly status: "conflict" };

/** Replace only the private webhook verifier under an exact Source and Workspace CAS. */
export interface SourceHookSecretRotationInput {
  readonly expectedSource: StoredSource;
  readonly hookSecretHash: string;
  readonly updatedAt: string;
  readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
  readonly activity: ActivityEvent;
}

export type SourceHookSecretRotationResult =
  | { readonly status: "rotated"; readonly source: StoredSource }
  | { readonly status: "conflict" };

export function assertSourceHookSecretRotationInput(input: SourceHookSecretRotationInput): void {
  const { expectedSource, hookSecretHash, updatedAt, activity } = input;
  assertWorkspaceManagementAuthorityInput(input.expectedWorkspaceManagementAuthority, expectedSource.workspaceId);
  if (
    typeof hookSecretHash !== "string" || hookSecretHash.length === 0 ||
    hookSecretHash === expectedSource.hookSecretHash ||
    typeof updatedAt !== "string" || !Number.isFinite(Date.parse(updatedAt)) ||
    !activity || typeof activity.id !== "string" || activity.id.length === 0 ||
    activity.workspaceId !== expectedSource.workspaceId ||
    activity.action !== "source.hook_secret_rotated" ||
    activity.targetType !== "source" || activity.targetId !== expectedSource.id ||
    activity.createdAt !== updatedAt || activity.runId !== undefined ||
    !activity.metadata || typeof activity.metadata !== "object" ||
    Array.isArray(activity.metadata) || Object.keys(activity.metadata).length !== 0
  ) throw new TypeError("Source hook secret rotation input is invalid");
}

export function assertSourceConfigurationWriteInput(input: SourceConfigurationWriteInput): void {
  if (input.expectedOwnerCapsule && (
    !input.expectedSource ||
    (input.source.ownerCapsuleId !== undefined && input.source.ownerCapsuleId !== input.expectedOwnerCapsule.id) ||
    input.expectedOwnerCapsule.sourceId !== input.source.id ||
    input.expectedOwnerCapsule.workspaceId !== input.source.workspaceId ||
    input.expectedOwnerCapsule.status === "destroyed"
  )) throw new TypeError("Source lane write must be fenced by its owning app");
  if (input.expectedWorkspaceManagementAuthority !== undefined) {
    assertWorkspaceManagementAuthorityInput(input.expectedWorkspaceManagementAuthority, input.source.workspaceId);
  }
  if (input.expectedSource !== undefined && (
    input.expectedSource.id !== input.source.id ||
    input.expectedSource.workspaceId !== input.source.workspaceId ||
    input.expectedSource.url !== input.source.url ||
    input.expectedSource.hookSecretHash !== input.source.hookSecretHash ||
    input.expectedSource.createdAt !== input.source.createdAt ||
    input.expectedSource.lastSeenCommit !== input.source.lastSeenCommit
  )) {
    throw new TypeError("Source configuration cannot change identity or synchronization observations");
  }
  if (input.expectedSource === undefined && input.source.lastSeenCommit !== undefined) {
    throw new TypeError("Source creation cannot provide a synchronization observation");
  }
  if (input.expectedSource === undefined && input.source.lastAutoSyncAttemptAt !== undefined) {
    throw new TypeError("Source creation cannot provide an auto-sync attempt marker");
  }
  if (input.source.lastAutoSyncAttemptAt !== undefined &&
    (!Number.isFinite(Date.parse(input.source.lastAutoSyncAttemptAt)) ||
      (input.expectedSource?.lastAutoSyncAttemptAt !== undefined &&
        input.source.lastAutoSyncAttemptAt < input.expectedSource.lastAutoSyncAttemptAt))) {
    throw new TypeError("Source auto-sync attempt marker must be a nondecreasing timestamp");
  }
  if (input.expectedSource?.lastAutoSyncAttemptAt !== undefined &&
    input.source.lastAutoSyncAttemptAt === undefined) {
    throw new TypeError("Source auto-sync attempt marker cannot be cleared");
  }
}

export interface CapsuleStateVersionGuard {
  readonly currentStateVersionId: string | undefined;
  readonly status?: Capsule["status"];
}

export class CapsuleStateVersionGuardConflict extends Error {
  readonly expectedCurrentStateVersionId: string | undefined;
  readonly actualCurrentStateVersionId: string | undefined;
  readonly expectedStatus?: Capsule["status"];
  readonly actualStatus?: Capsule["status"];

  constructor(input: {
    readonly id: string;
    readonly expectedCurrentStateVersionId: string | undefined;
    readonly actualCurrentStateVersionId: string | undefined;
    readonly expectedStatus?: Capsule["status"];
    readonly actualStatus?: Capsule["status"];
  }) {
    super(
      `Capsule ${input.id} currentStateVersionId guard lost the race: ` +
        `expected ${input.expectedCurrentStateVersionId ?? "<none>"} but row ` +
        `is now ${input.actualCurrentStateVersionId ?? "<none>"}` +
        (input.expectedStatus === undefined
          ? ""
          : `; status expected ${input.expectedStatus} but row is ${input.actualStatus}`),
    );
    this.name = "CapsuleStateVersionGuardConflict";
    this.expectedCurrentStateVersionId = input.expectedCurrentStateVersionId;
    this.actualCurrentStateVersionId = input.actualCurrentStateVersionId;
    this.expectedStatus = input.expectedStatus;
    this.actualStatus = input.actualStatus;
  }
}

export class CapsuleStateGenerationGuardConflict extends Error {
  readonly expectedCurrentStateGeneration: number;
  readonly actualCurrentStateGeneration: number;
  readonly expectedStatus?: Capsule["status"];
  readonly actualStatus?: Capsule["status"];

  constructor(input: {
    readonly id: string;
    readonly expectedCurrentStateGeneration: number;
    readonly actualCurrentStateGeneration: number;
    readonly expectedStatus?: Capsule["status"];
    readonly actualStatus?: Capsule["status"];
  }) {
    super(
      `Capsule ${input.id} currentStateGeneration guard lost the race: ` +
        `expected ${input.expectedCurrentStateGeneration} but row is ` +
        `${input.actualCurrentStateGeneration}` +
        (input.expectedStatus === undefined
          ? ""
          : `; status expected ${input.expectedStatus} but row is ${input.actualStatus}`),
    );
    this.name = "CapsuleStateGenerationGuardConflict";
    this.expectedCurrentStateGeneration = input.expectedCurrentStateGeneration;
    this.actualCurrentStateGeneration = input.actualCurrentStateGeneration;
    this.expectedStatus = input.expectedStatus;
    this.actualStatus = input.actualStatus;
  }
}

export interface CommitRunStateResult {
  readonly capsule?: Capsule;
  /**
   * The apply run no longer holds the expected lease fence. No commit writes were
   * applied; callers must treat this as a stale worker/no-op.
   */
  readonly applyRunLeaseLost?: true;
}

export type PublicHostReservationStatus = "reserved" | "released";
export type HistoricalPublicHostAllocationKind = "scoped" | "vanity";

export interface PublicHostReservation {
  readonly hostname: string;
  readonly ownerUserId: string;
  readonly workspaceId: string;
  readonly capsuleId: string;
  readonly capsuleName: string;
  readonly allocationKind: HistoricalPublicHostAllocationKind;
  readonly status: PublicHostReservationStatus;
  readonly reservedAt: string;
  readonly updatedAt: string;
  readonly releasedAt?: string;
}

/** Fields a controller may patch on a Capsule row. */
export type CapsulePatch = Partial<
  Pick<
    Capsule,
    | "currentStateVersionId"
    | "currentStateGeneration"
    | "currentOutputId"
    | "compatibilityReportId"
    | "compatibilityStatus"
    | "status"
    | "autoUpdate"
    | "autoUpdateAttemptSourceSnapshotId"
    // Private host bookkeeping for a host-assigned public origin. It is
    // patchable because the host learns the reservation during a Run and must
    // be able to release it after teardown; it is never public projection.
    | "publicOriginReservation"
    | "updatedAt"
  >
>;

export interface MarkCapsuleStaleCommand {
  readonly capsuleId: string;
  /** Exact canonical Capsule record observed by the lifecycle caller. */
  readonly expected: Capsule;
  /** Causal observations may settle while draining, but never after freeze. */
  readonly reason: "source-revision";
  readonly updatedAt: string;
}

export type MarkCapsuleStaleResult =
  | { readonly kind: "updated"; readonly capsule: Capsule }
  | { readonly kind: "conflict"; readonly current: Capsule }
  | { readonly kind: "not-found" };

/**
 * Private lifecycle revision observed before a metadata mutation. State/output
 * cursor ownership remains with the Apply/restore commits; lifecycle writers
 * may only proceed while this exact revision is still current.
 */
export interface CapsuleLifecycleExpected {
  readonly executionAuthorityEpoch: number;
  readonly currentStateVersionId: string | undefined;
  readonly currentStateGeneration: number;
  readonly currentOutputId: string | undefined;
  readonly status: Capsule["status"];
  readonly autoUpdate: boolean | undefined;
  readonly autoUpdateAttemptSourceSnapshotId: string | undefined;
  readonly compatibilityReportId: string | undefined;
  readonly compatibilityStatus: Capsule["compatibilityStatus"];
}

/**
 * Exact never-applied Capsule snapshot required by the local abandonment CAS.
 * Workspace identity is repeated here because it is part of the persisted
 * binding slot and must be fenced together with the lifecycle revision.
 */
export interface CapsuleAbandonmentExpected extends CapsuleLifecycleExpected {
  readonly workspaceId: string;
  readonly environment: string;
}

/** Atomically retires one never-applied Capsule and its binding slot. */
export interface CommitCapsuleAbandonmentInput {
  readonly capsuleId: string;
  readonly expected: CapsuleAbandonmentExpected;
  readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
  readonly updatedAt: string;
}

export type CommitCapsuleAbandonmentResult =
  | { readonly kind: "updated"; readonly capsule: Capsule }
  | { readonly kind: "unchanged"; readonly capsule: Capsule }
  | { readonly kind: "conflict"; readonly current: Capsule }
  | { readonly kind: "not-found" };

export type CapsuleLifecycleMutation =
  | {
      readonly kind: "status";
      /**
       * `destroyed` is entered only by a committed destroy or abandonment, and
       * `uninstalled` only through the `uninstall` mutation below.
       */
      readonly status: Exclude<Capsule["status"], "destroyed" | "uninstalled">;
      /** Original active Workspace-management authority for this mutation. */
      readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
    }
  | {
      readonly kind: "auto-update";
      readonly enabled: boolean;
      /** Original active Workspace-management authority for this mutation. */
      readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
    }
  | {
      readonly kind: "auto-update-claim";
      readonly sourceSnapshotId: string;
      readonly planRunId?: string;
      readonly sourceSyncPlan?: SourceSyncPlanAdmission;
      /**
       * Original Workspace-management authority captured by the source
       * preparation. The auto-update marker is a new management admission,
       * so a caller must confirm that exact tuple is still active.
       */
      readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
    }
  | {
      readonly kind: "auto-update-retire";
      readonly planRunId: string;
      readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
    }
  | {
      readonly kind: "compatibility";
      readonly reportId: string;
      readonly status: CapsuleCompatibilityLevel;
      /** Original active Workspace-management authority for this mutation. */
      readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
    }
  | {
      /**
       * Private host bookkeeping for an origin a host fixed for this Capsule.
       * It is lifecycle-owned like every other Capsule metadata write: a
       * read-modify-write of the whole record would let a plan-time reservation
       * clobber a concurrent Apply's state cursor.
       */
      readonly kind: "public-origin-reservation";
      readonly reservation: CapsulePublicOriginReservation;
    }
  | {
      /**
       * Two-stage uninstall bookkeeping: entering the grace state, recording
       * finalizer progress, or cancelling. `uninstall` replaces the whole
       * record (adapters must not merge it into the previous one) and the
       * write is fenced on the exact revision of the record it replaces, in
       * addition to the ordinary lifecycle expectation.
       */
      readonly kind: "uninstall";
      readonly status: "uninstalled" | CapsuleUninstallRestorableStatus;
      readonly uninstall: CapsuleUninstall;
      /** Revision of the record being replaced; `undefined` when none exists. */
      readonly expectedUninstallRevision: number | undefined;
      /** Original active Workspace-management authority for this mutation. */
      readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
    };

/** One typed mutation boundary for Capsule lifecycle-owned metadata. */
export interface UpdateCapsuleLifecycleCommand {
  readonly capsuleId: string;
  readonly expected: CapsuleLifecycleExpected;
  readonly mutation: CapsuleLifecycleMutation;
  readonly updatedAt: string;
}

export type UpdateCapsuleLifecycleResult =
  | { readonly kind: "updated"; readonly capsule: Capsule }
  | { readonly kind: "unchanged"; readonly capsule: Capsule }
  | { readonly kind: "conflict"; readonly current: Capsule }
  | { readonly kind: "not-found" };

/** New reservations fence app authority; progress/cancellation must still record a refusal. */
export function capsuleUninstallAdmissionAuthority(input: UpdateCapsuleLifecycleCommand): {
  readonly ownerAccountId: string;
  readonly ownershipEpoch: number;
  readonly requireCurrentMembership: boolean;
} | undefined {
  if (input.mutation.kind !== "uninstall" || input.mutation.status !== "uninstalled" ||
    input.expected.status === "uninstalled") return undefined;
  const requester = input.mutation.uninstall.requester;
  if (requester?.managementAuthority !== "app" && requester?.managementAuthority !== "app-and-workspace") return undefined;
  const epoch = requester.appOwnershipEpoch;
  if (!requester.subject?.trim() || typeof epoch !== "number" || !Number.isSafeInteger(epoch) || epoch < 0) {
    throw new TypeError("App uninstall authority is invalid");
  }
  return { ownerAccountId: requester.subject, ownershipEpoch: epoch,
    requireCurrentMembership: requester.managementAuthority === "app-and-workspace" };
}

export function capsuleLifecycleExpected(
  capsule: Capsule,
  executionAuthorityEpoch: number,
): CapsuleLifecycleExpected {
  return {
    executionAuthorityEpoch,
    currentStateVersionId: capsule.currentStateVersionId,
    currentStateGeneration: capsule.currentStateGeneration,
    currentOutputId: capsule.currentOutputId,
    status: capsule.status,
    autoUpdate: capsule.autoUpdate,
    autoUpdateAttemptSourceSnapshotId:
      capsule.autoUpdateAttemptSourceSnapshotId,
    compatibilityReportId: capsule.compatibilityReportId,
    compatibilityStatus: capsule.compatibilityStatus,
  };
}

/** Build the terminal local-abandonment projection from an observed Capsule. */
export function capsuleAbandonmentTerminalCapsule(
  capsule: Capsule,
  updatedAt: string,
): Capsule {
  return normalizeCapsule({
    ...capsule,
    status: "destroyed",
    updatedAt,
  });
}

/**
 * Read-only exact replay fence for local abandonment. A destroyed row never
 * authorizes a new cleanup; replay is accepted only when the terminal record
 * is precisely the one derived from the supplied active expectation and the
 * execution epoch advanced once.
 */
export function capsuleAbandonmentTerminalMatches(
  capsule: Capsule,
  executionAuthorityEpoch: number,
  expected: CapsuleAbandonmentExpected,
  updatedAt: string,
): boolean {
  return expected.status !== "destroyed" &&
    expected.currentStateVersionId === undefined &&
    expected.currentStateGeneration === 0 &&
    capsule.workspaceId === expected.workspaceId &&
    capsule.environment === expected.environment &&
    capsule.status === "destroyed" &&
    capsule.updatedAt === updatedAt &&
    executionAuthorityEpoch === expected.executionAuthorityEpoch + 1 &&
    capsule.currentStateVersionId === expected.currentStateVersionId &&
    capsule.currentStateGeneration === expected.currentStateGeneration &&
    capsule.currentOutputId === expected.currentOutputId &&
    capsule.autoUpdate === expected.autoUpdate &&
    capsule.autoUpdateAttemptSourceSnapshotId ===
      expected.autoUpdateAttemptSourceSnapshotId &&
    capsule.compatibilityReportId === expected.compatibilityReportId &&
    capsule.compatibilityStatus === expected.compatibilityStatus;
}

/** Validate command shape before an adapter opens a transaction. */
export function assertCapsuleAbandonmentInput(
  input: CommitCapsuleAbandonmentInput,
): void {
  if (
    typeof input.capsuleId !== "string" || input.capsuleId.trim().length === 0
  ) {
    throw new TypeError("capsuleId must be a non-empty string");
  }
  if (
    typeof input.expected.workspaceId !== "string" ||
    input.expected.workspaceId.trim().length === 0 ||
    typeof input.expected.environment !== "string" ||
    input.expected.environment.trim().length === 0 ||
    !Number.isSafeInteger(input.expected.executionAuthorityEpoch) ||
    input.expected.executionAuthorityEpoch < 1
  ) {
    throw new TypeError("Capsule abandonment expectation is invalid");
  }
  assertWorkspaceManagementAuthorityInput(
    input.expectedWorkspaceManagementAuthority,
    input.expected.workspaceId,
  );
  if (typeof input.updatedAt !== "string" || input.updatedAt.trim().length === 0) {
    throw new TypeError("updatedAt must be a non-empty string");
  }
}

export function capsuleLifecycleMutationPatch(
  mutation: CapsuleLifecycleMutation,
  updatedAt: string,
): Partial<
  Pick<
    Capsule,
    | "status"
    | "autoUpdate"
    | "autoUpdateAttemptSourceSnapshotId"
    | "autoUpdateAttemptPlanRunId"
    | "autoUpdateRevision"
    | "compatibilityReportId"
    | "compatibilityStatus"
    | "publicOriginReservation"
    | "uninstall"
    | "updatedAt"
  >
> {
  switch (mutation.kind) {
    case "status":
      return { status: mutation.status, updatedAt };
    case "uninstall":
      assertCapsuleUninstallMutation(mutation);
      return {
        status: mutation.status,
        uninstall: mutation.uninstall,
        updatedAt,
      };
    case "auto-update":
      return mutation.enabled ? { autoUpdate: true, updatedAt } : {
        autoUpdate: false,
        autoUpdateAttemptPlanRunId: null,
        autoUpdateRevision: crypto.randomUUID(),
        updatedAt,
      };
    case "auto-update-retire":
      return { autoUpdateAttemptPlanRunId: null, updatedAt };
    case "auto-update-claim":
      if (mutation.sourceSnapshotId.trim().length === 0) {
        throw new TypeError("sourceSnapshotId must be a non-empty string");
      }
      return {
        autoUpdateAttemptSourceSnapshotId: mutation.sourceSnapshotId,
        ...(mutation.planRunId ? { autoUpdateAttemptPlanRunId: mutation.planRunId } : {}),
        updatedAt,
      };
    case "compatibility":
      if (mutation.reportId.trim().length === 0) {
        throw new TypeError("reportId must be a non-empty string");
      }
      return {
        compatibilityReportId: mutation.reportId,
        compatibilityStatus: mutation.status,
        updatedAt,
      };
    case "public-origin-reservation":
      return { publicOriginReservation: mutation.reservation, updatedAt };
  }
}

/**
 * Shape check for an uninstall mutation before any adapter writes it. The
 * replacement record must advance the revision by exactly one and agree with
 * the status it is written together with.
 */
export function assertCapsuleUninstallMutation(
  mutation: Extract<CapsuleLifecycleMutation, { readonly kind: "uninstall" }>,
): void {
  const { uninstall, status, expectedUninstallRevision } = mutation;
  if (
    expectedUninstallRevision !== undefined &&
    (!Number.isSafeInteger(expectedUninstallRevision) ||
      expectedUninstallRevision < 1)
  ) {
    throw new TypeError("expectedUninstallRevision must be a positive integer");
  }
  if (uninstall.revision !== (expectedUninstallRevision ?? 0) + 1) {
    throw new TypeError("uninstall.revision must advance by exactly one");
  }
  if (
    typeof uninstall.id !== "string" || uninstall.id.trim().length === 0 ||
    !Number.isFinite(Date.parse(uninstall.requestedAt)) ||
    !Number.isFinite(Date.parse(uninstall.scheduledDestroyAt)) ||
    (uninstall.lastFinalizeAttemptAt !== undefined &&
      !Number.isFinite(Date.parse(uninstall.lastFinalizeAttemptAt))) ||
    (uninstall.preDestroyExportStartedAt !== undefined &&
      !Number.isFinite(Date.parse(uninstall.preDestroyExportStartedAt))) ||
    (uninstall.authorizationRejectedAt !== undefined &&
      !Number.isFinite(Date.parse(uninstall.authorizationRejectedAt))) ||
    (uninstall.requester !== undefined &&
      (typeof uninstall.requester.subject !== "string" || !uninstall.requester.subject.trim() ||
        (uninstall.requester.managementAuthority !== undefined &&
          !["workspace", "app", "app-and-workspace"].includes(uninstall.requester.managementAuthority)) ||
        (uninstall.requester.appOwnershipEpoch !== undefined &&
          (!Number.isSafeInteger(uninstall.requester.appOwnershipEpoch) || uninstall.requester.appOwnershipEpoch < 0)) ||
        ((uninstall.requester.managementAuthority === "app" ||
          uninstall.requester.managementAuthority === "app-and-workspace") &&
          uninstall.requester.appOwnershipEpoch === undefined)))
  ) {
    throw new TypeError("uninstall record is invalid");
  }
  const cancelled = uninstall.phase === "cancelled";
  if (cancelled !== (status !== "uninstalled")) {
    throw new TypeError("uninstall phase does not match the Capsule status");
  }
  if (cancelled && status !== uninstall.previousStatus) {
    throw new TypeError("a cancelled uninstall restores its previous status");
  }
}

/** Exact revision fence for the `uninstall` mutation; other kinds pass. */
export function capsuleUninstallRevisionMatches(
  capsule: Capsule,
  mutation: CapsuleLifecycleMutation,
): boolean {
  return mutation.kind !== "uninstall" ||
    capsule.uninstall?.revision === mutation.expectedUninstallRevision;
}

function capsuleLifecycleRevisionMatches(
  capsule: Capsule,
  executionAuthorityEpoch: number,
  expected: CapsuleLifecycleExpected,
): boolean {
  return executionAuthorityEpoch === expected.executionAuthorityEpoch &&
    capsule.currentStateVersionId === expected.currentStateVersionId &&
    capsule.currentStateGeneration === expected.currentStateGeneration &&
    capsule.currentOutputId === expected.currentOutputId &&
    capsule.status === expected.status &&
    capsule.autoUpdate === expected.autoUpdate &&
    capsule.autoUpdateAttemptSourceSnapshotId ===
      expected.autoUpdateAttemptSourceSnapshotId &&
    capsule.compatibilityReportId === expected.compatibilityReportId &&
    capsule.compatibilityStatus === expected.compatibilityStatus;
}

export function capsuleLifecycleMutationAlreadyApplied(
  capsule: Capsule,
  executionAuthorityEpoch: number,
  input: UpdateCapsuleLifecycleCommand,
): boolean {
  if (
    input.mutation.kind !== "auto-update-claim" ||
    capsule.autoUpdateAttemptSourceSnapshotId !==
      input.mutation.sourceSnapshotId ||
    (input.mutation.planRunId !== undefined && capsule.autoUpdateAttemptPlanRunId !== input.mutation.planRunId)
  ) {
    return false;
  }
  return executionAuthorityEpoch === input.expected.executionAuthorityEpoch &&
    capsule.currentStateVersionId === input.expected.currentStateVersionId &&
    capsule.currentStateGeneration === input.expected.currentStateGeneration &&
    capsule.currentOutputId === input.expected.currentOutputId &&
    capsule.status === input.expected.status &&
    capsule.autoUpdate === input.expected.autoUpdate &&
    capsule.compatibilityReportId === input.expected.compatibilityReportId &&
    capsule.compatibilityStatus === input.expected.compatibilityStatus;
}

/**
 * Complete initial deployment intent for one Capsule. InstallConfig,
 * Capsule, binding-set (including explicit empty), and epoch 1 must appear as
 * one store commit; no generic post-create binding writer participates.
 */
export interface CapsuleInitialAuthorityInput {
  readonly installConfig: InstallConfig;
  readonly capsule: Capsule;
  /** Physical app ownership initialized atomically with the Capsule. */
  readonly initialOwnership?: CapsuleOwnership;
  readonly providerBindingSet: ProviderBindingSet;
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
}

export type CapsuleInitialAuthorityResult =
  | { readonly status: "created" | "replayed"; readonly capsule: Capsule }
  | { readonly status: "conflict" }
  | { readonly status: "source_owned_by_another_app" };

/** Capsule JSON is an opaque deployment snapshot, never an ownership mirror. */
export function capsuleWithoutOwnership(capsule: Capsule): Capsule {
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
  return record;
}

/** Transient admission view only; never store this object as Capsule JSON. */
export function capsuleWithOwnershipForAdmission(
  capsule: Capsule | undefined,
  ownership: Pick<CapsuleOwnership, "ownerAccountId" | "ownershipEpoch" | "managementState" | "managementEpoch"> | undefined,
): Capsule | undefined {
  if (!capsule) return undefined;
  const snapshot = capsuleWithoutOwnership(capsule);
  return ownership ? { ...snapshot, ...ownership } : snapshot;
}

export interface CapsuleInstallConfigRebindInput {
  readonly capsuleId: string;
  readonly targetInstallConfigId: string;
  /**
   * Optional exact active Workspace-management authority captured before
   * asynchronous rebind preparation. New rebinds require this authority (or
   * a captured active authority when omitted); exact completed replays remain
   * read-only observations while management is draining.
   */
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  /**
   * Optional value-free ProviderBindingSet replacement committed with the
   * InstallConfig pointer and execution-authority epoch transition. Absence is
   * itself authority and is therefore represented by an exact digest rather
   * than an optional expected row.
   */
  readonly providerBindingSetReplacement?:
    CapsuleProviderBindingSetReplacement;
  readonly expected: {
    readonly installConfigId: string;
    readonly installConfigDigest: string;
    /** Exact full-row digest of the immutable target InstallConfig. */
    readonly targetInstallConfigDigest: string;
    readonly currentStateGeneration: number;
    readonly currentStateVersionId: string | undefined;
    readonly status: Capsule["status"];
    readonly executionAuthorityEpoch: number;
    /** Exact value-free exception for one committed post_apply failure. */
    readonly committedPostApplyRecovery?:
      InstallConfigCommittedPostApplyRecoveryProof;
  };
  readonly updatedAt: string;
}

export interface CapsuleProviderBindingSetReplacement {
  readonly expectedCurrentAuthorityDigest: string;
  readonly target: ProviderBindingSet;
  readonly targetDigest: string;
}

/**
 * Exact authority digest for the Capsule/environment binding-set slot. The
 * domain wrapper makes an absent row an explicit, stable CAS value.
 */
export async function providerBindingSetAuthorityDigest(
  bindingSet: ProviderBindingSet | undefined,
): Promise<string> {
  return await stableJsonDigest({
    contract: "takosumi.capsule-provider-binding-set-authority/v1",
    bindingSet: bindingSet ?? null,
  });
}

export type CapsuleInstallConfigRebindResult =
  | { readonly status: "updated" | "replayed"; readonly capsule: Capsule }
  | {
      readonly status: "conflict" | "busy";
      readonly capsule: Capsule;
    }
  | { readonly status: "not_found" };

/**
 * Atomic provider-applied ledger commit: Run + StateVersion + Output. The
 * terminal Run may be failed and Capsule `error` when a pinned post-apply
 * lifecycle action did not terminal-succeed; provider state is still retained.
 */
export interface CommitRunStateInput {
  /**
   * Omitted only when provider execution failed after dispatch without leaving
   * readable state. The terminal Run, consumed Plan, and Capsule error patch
   * still commit atomically; no synthetic StateVersion is created.
   */
  readonly stateVersion?: StateVersion;
  readonly output?: Output;
  readonly capsulePatch: {
    readonly id: string;
    readonly patch: CapsulePatch;
    readonly guard: CapsuleStateVersionGuard;
  };
  /** Terminal apply / destroy-apply Run committed with StateVersion/Output. */
  readonly applyRunTerminal?: ApplyRun;
  /**
   * Fence token held by the worker attempting to commit `applyRunTerminal`.
   * A mismatch means a stale worker lost ownership; stores return
   * `{ applyRunLeaseLost: true }` without writing any part of the apply ledger.
   */
  readonly applyRunLeaseToken?: string;
  /**
   * Source PlanRun with its `appliedApplyRunId` marker (apply-once).
   */
  readonly planRunApplied?: PlanRun;
  /** Created only by a successful, non-destroy Apply with pinned blueprints. */
  readonly interfaceMaterializationIntent?: CapsuleInterfaceMaterializationIntent;
}

export interface ClaimCapsuleInterfaceMaterializationIntentInput {
  /** Restricts the lease CAS to one exact obligation instead of global order. */
  readonly intentId?: string;
  readonly leaseToken: string;
  readonly claimedAt: string;
  readonly leaseExpiresAt: string;
}

export function assertCapsuleInterfaceMaterializationIntentClaimInput(
  input: ClaimCapsuleInterfaceMaterializationIntentInput,
): void {
  requiredIntentLifecycleTimestamp(input.claimedAt, "claimedAt");
  requiredIntentLifecycleTimestamp(input.leaseExpiresAt, "leaseExpiresAt");
  if (typeof input.leaseToken !== "string" || input.leaseToken.trim().length === 0) {
    throw new TypeError("leaseToken must be a non-empty string");
  }
  if (
    input.intentId !== undefined &&
    (typeof input.intentId !== "string" || input.intentId.trim().length === 0)
  ) {
    throw new TypeError("intentId must be a non-empty string when provided");
  }
  if (Date.parse(input.leaseExpiresAt) <= Date.parse(input.claimedAt)) {
    throw new TypeError("leaseExpiresAt must be after claimedAt");
  }
}

export interface RenewCapsuleInterfaceMaterializationIntentLeaseInput {
  readonly id: string;
  readonly leaseToken: string;
  readonly expectedNextItemIndex: number;
  readonly renewedAt: string;
  readonly leaseExpiresAt: string;
}

export type RenewCapsuleInterfaceMaterializationIntentLeaseResult =
  | {
      readonly kind: "updated";
      readonly intent: CapsuleInterfaceMaterializationIntent;
    }
  | { readonly kind: "lease-lost" }
  | { readonly kind: "not-found" };

export function assertRenewCapsuleInterfaceMaterializationIntentLeaseInput(
  input: RenewCapsuleInterfaceMaterializationIntentLeaseInput,
): void {
  if (typeof input.id !== "string" || input.id.trim() === "") {
    throw new TypeError("id must be a non-empty string");
  }
  if (
    typeof input.leaseToken !== "string" ||
    input.leaseToken.trim() === ""
  ) {
    throw new TypeError("leaseToken must be a non-empty string");
  }
  if (
    !Number.isSafeInteger(input.expectedNextItemIndex) ||
    input.expectedNextItemIndex < 0
  ) {
    throw new TypeError("expectedNextItemIndex is invalid");
  }
  requiredIntentLifecycleTimestamp(input.renewedAt, "renewedAt");
  requiredIntentLifecycleTimestamp(input.leaseExpiresAt, "leaseExpiresAt");
  if (Date.parse(input.leaseExpiresAt) <= Date.parse(input.renewedAt)) {
    throw new TypeError("leaseExpiresAt must be after renewedAt");
  }
}

export type SettleCapsuleInterfaceMaterializationIntentOutcome =
  | {
      readonly kind: "completed";
      readonly disposition: CapsuleInterfaceMaterializationIntentDisposition;
    }
  | {
      readonly kind: "progress";
      readonly nextItemIndex: number;
      readonly releaseLease: boolean;
      /** Required when releasing; equal time is allowed for fair immediate work. */
      readonly nextRetryAt?: string;
    }
  | {
      readonly kind: "retry";
      readonly code: string;
      readonly detailDigest: string;
      readonly nextRetryAt: string;
    }
  | {
      readonly kind: "dead-letter";
      readonly code: string;
      readonly detailDigest: string;
    };

export interface SettleCapsuleInterfaceMaterializationIntentInput {
  readonly id: string;
  readonly leaseToken: string;
  readonly expectedNextItemIndex: number;
  readonly settledAt: string;
  readonly outcome: SettleCapsuleInterfaceMaterializationIntentOutcome;
}

export type SettleCapsuleInterfaceMaterializationIntentResult =
  | {
      readonly kind: "updated";
      readonly intent: CapsuleInterfaceMaterializationIntent;
    }
  | { readonly kind: "lease-lost" }
  | { readonly kind: "not-found" };

export const CAPSULE_INTERFACE_MATERIALIZATION_FAILURE_LIST_LIMIT = 100;

/** Exact ledger CAS used by the authorized dead-letter forward-retry command. */
export interface RetryCapsuleInterfaceMaterializationIntentInput {
  readonly id: string;
  readonly workspaceId: string;
  readonly expected: CapsuleInterfaceMaterializationIntent;
  readonly expectedStateVersionId: string;
  readonly expectedStateGeneration: number;
  readonly retriedAt: string;
}

export type RetryCapsuleInterfaceMaterializationIntentResult =
  | {
      readonly kind: "updated";
      readonly intent: CapsuleInterfaceMaterializationIntent;
    }
  | { readonly kind: "not-found" }
  | { readonly kind: "conflict" };

export function assertRetryCapsuleInterfaceMaterializationIntentInput(
  input: RetryCapsuleInterfaceMaterializationIntentInput,
): void {
  if (
    typeof input.id !== "string" ||
    input.id.trim() === "" ||
    typeof input.workspaceId !== "string" ||
    input.workspaceId.trim() === ""
  ) {
    throw new TypeError("retry intent id and workspaceId are required");
  }
  requiredIntentLifecycleTimestamp(input.retriedAt, "retriedAt");
  if (
    input.expected.id !== input.id ||
    input.expected.workspaceId !== input.workspaceId ||
    input.expected.status !== "dead_letter" ||
    !input.expected.error ||
    !input.expected.deadLetteredAt ||
    input.expected.leaseToken !== undefined ||
    input.expected.leaseExpiresAt !== undefined ||
    input.expected.stateVersionId !== input.expectedStateVersionId ||
    input.expected.stateGeneration !== input.expectedStateGeneration
  ) {
    throw new TypeError("retry expectation is not an exact dead-letter snapshot");
  }
}

function supersededCapsuleInterfaceMaterializationIntent(
  current: CapsuleInterfaceMaterializationIntent,
  completedAt: string,
): CapsuleInterfaceMaterializationIntent {
  const {
    leaseToken: _leaseToken,
    leaseExpiresAt: _leaseExpiresAt,
    error: _error,
    receipt: _receipt,
    completedAt: _completedAt,
    deadLetteredAt: _deadLetteredAt,
    ...base
  } = current;
  void _leaseToken;
  void _leaseExpiresAt;
  void _error;
  void _receipt;
  void _completedAt;
  void _deadLetteredAt;
  return {
    ...base,
    status: "completed",
    receipt: {
      disposition: "superseded_before_materialization",
      blueprintsDigest: current.blueprintsDigest,
      completedAt,
    },
    updatedAt: completedAt,
    completedAt,
  };
}

export function capsuleInterfaceMaterializationFailureListLimit(
  value: number | undefined,
): number {
  const limit = value ?? 50;
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > CAPSULE_INTERFACE_MATERIALIZATION_FAILURE_LIST_LIMIT
  ) {
    throw new TypeError(
      `limit must be an integer from 1 to ${CAPSULE_INTERFACE_MATERIALIZATION_FAILURE_LIST_LIMIT}`,
    );
  }
  return limit;
}

export function assertCapsuleInterfaceMaterializationIntentSettlementInput(
  input: SettleCapsuleInterfaceMaterializationIntentInput,
): void {
  if (typeof input.id !== "string" || input.id.trim().length === 0) {
    throw new TypeError("id must be a non-empty string");
  }
  if (
    typeof input.leaseToken !== "string" ||
    input.leaseToken.trim().length === 0
  ) {
    throw new TypeError("leaseToken must be a non-empty string");
  }
  requiredIntentLifecycleTimestamp(input.settledAt, "settledAt");
  if (
    !Number.isSafeInteger(input.expectedNextItemIndex) ||
    input.expectedNextItemIndex < 0
  ) {
    throw new TypeError("expectedNextItemIndex is invalid");
  }
  if (input.outcome.kind === "completed") {
    if (
      input.outcome.disposition !== "materialized" &&
      input.outcome.disposition !== "retired_before_materialization" &&
      input.outcome.disposition !== "superseded_before_materialization"
    ) {
      throw new TypeError("disposition is invalid");
    }
    return;
  }
  if (input.outcome.kind === "progress") {
    if (
      !Number.isSafeInteger(input.outcome.nextItemIndex) ||
      input.outcome.nextItemIndex <= input.expectedNextItemIndex
    ) {
      throw new TypeError("progress nextItemIndex must advance the cursor");
    }
    if (input.outcome.releaseLease) {
      requiredIntentLifecycleTimestamp(
        input.outcome.nextRetryAt!,
        "nextRetryAt",
      );
      if (
        Date.parse(input.outcome.nextRetryAt!) < Date.parse(input.settledAt)
      ) {
        throw new TypeError("progress nextRetryAt must not precede settledAt");
      }
    } else if (input.outcome.nextRetryAt !== undefined) {
      throw new TypeError("retained progress lease cannot change nextRetryAt");
    }
    return;
  }
  if (!/^[a-z][a-z0-9_]{0,127}$/u.test(input.outcome.code)) {
    throw new TypeError("outcome code is invalid");
  }
  if (!/^sha256:[0-9a-f]{64}$/u.test(input.outcome.detailDigest)) {
    throw new TypeError("outcome detailDigest is invalid");
  }
  if (input.outcome.kind === "retry") {
    requiredIntentLifecycleTimestamp(input.outcome.nextRetryAt, "nextRetryAt");
    if (Date.parse(input.outcome.nextRetryAt) <= Date.parse(input.settledAt)) {
      throw new TypeError("nextRetryAt must be after settledAt");
    }
  }
}

/** Shared fail-closed validation used before any substrate commit writes. */
export async function validateCommitRunStateInterfaceMaterializationIntent(
  input: CommitRunStateInput,
): Promise<void> {
  const intent = input.interfaceMaterializationIntent;
  if (!intent) return;
  await validateCapsuleInterfaceMaterializationIntent(intent);
  if (
    !input.applyRunTerminal ||
    input.applyRunTerminal.status !== "succeeded" ||
    input.applyRunTerminal.operation === "destroy" ||
    !input.stateVersion ||
    !input.output
  ) {
    throw new TypeError(
      "Interface materialization intent requires a succeeded non-destroy Apply commit",
    );
  }
  if (
    intent.applyRunId !== input.applyRunTerminal.id ||
    intent.workspaceId !== input.applyRunTerminal.workspaceId ||
    intent.capsuleId !== input.applyRunTerminal.capsuleId ||
    intent.capsuleId !== input.capsulePatch.id ||
    intent.stateVersionId !== input.stateVersion.id ||
    intent.outputId !== input.output.id ||
    intent.stateGeneration !== input.stateVersion.generation ||
    intent.stateGeneration !== input.output.stateGeneration ||
    intent.stateGeneration !== input.capsulePatch.patch.currentStateGeneration
  ) {
    throw new TypeError(
      "Interface materialization intent does not match the atomic Apply ledger commit",
    );
  }
}

export interface CommitRestoredStateResult {
  readonly capsule?: Capsule;
  /**
   * The restore run no longer holds the expected lease fence. No restore ledger
   * writes were applied; callers must treat this as a stale worker/no-op.
   */
  readonly restoreRunLeaseLost?: true;
}

export interface CommitRestoredStateInput {
  readonly stateVersion: StateVersion;
  /**
   * Output snapshot rebased onto the restored StateVersion generation. When
   * present it must commit in the same atomic unit as the restored state,
   * Capsule cursors, terminal Run, and lease-fence clear.
   */
  readonly output?: Output;
  readonly capsulePatch: {
    readonly id: string;
    readonly patch: CapsulePatch;
    readonly guard: {
      /** Exact current-pointer CAS; generation alone is not sufficient. */
      readonly currentStateVersionId: string | undefined;
      readonly currentStateGeneration: number;
      readonly status?: Capsule["status"];
    };
  };
  readonly restoreRunTerminal: Run;
  readonly restoreRunLeaseToken: string;
  /**
   * Exact source snapshot copied onto the restored generation. Stores retire
   * prior pending obligations and adopt this replacement in the same commit.
   */
  readonly interfaceMaterializationReplacement?: {
    readonly sourceIntentId: string;
    readonly intent: CapsuleInterfaceMaterializationIntent;
  };
}

export async function validateCommitRestoredStateInterfaceMaterialization(
  input: CommitRestoredStateInput,
): Promise<void> {
  const replacement = input.interfaceMaterializationReplacement;
  if (!replacement) return;
  const intent = replacement.intent;
  await validateCapsuleInterfaceMaterializationIntent(intent);
  if (
    input.restoreRunTerminal.type !== "restore" ||
    input.restoreRunTerminal.status !== "succeeded" ||
    typeof input.restoreRunTerminal.restoredFromStateVersionId !== "string" ||
    input.restoreRunTerminal.restoredFromStateVersionId.trim() === "" ||
    !input.output ||
    intent.applyRunId !== undefined ||
    intent.restoreRunId !== input.restoreRunTerminal.id ||
    intent.sourceIntentId !== replacement.sourceIntentId ||
    intent.workspaceId !== input.restoreRunTerminal.workspaceId ||
    intent.capsuleId !== input.restoreRunTerminal.capsuleId ||
    intent.capsuleId !== input.capsulePatch.id ||
    intent.stateVersionId !== input.stateVersion.id ||
    intent.outputId !== input.output.id ||
    intent.stateGeneration !== input.stateVersion.generation ||
    intent.stateGeneration !== input.output.stateGeneration ||
    intent.stateGeneration !== input.capsulePatch.patch.currentStateGeneration
  ) {
    throw new TypeError(
      "Interface materialization replacement does not match the atomic Restore commit",
    );
  }
}

/**
 * Status-conditional, lease-fenced compare-and-set transition of a single run
 * row (the most correctness-critical primitive of the RunOwner). Unlike
 * {@link OpenTofuControlStore.putPlanRun} or the insert-only
 * `beginApplyRun` creation primitive, `transitionRun` is the post-insert
 * mutation: it advances a run's `status` (and lease/heartbeat) ONLY when the
 * row still matches the pre-read expectation, so two consumers racing the
 * same `queued → running` claim cannot both win.
 *
 *   - `id` / `kind` — the row to transition; `kind` selects the run family
 *     (`plan` PlanRun rows, `apply` ApplyRun rows, `source_sync`
 *     SourceSyncRun rows, or `restore` backup/restore rows) so the discriminator
 *     can't be crossed.
 *   - `expectFrom` — the set of statuses the row MUST currently be in for the
 *     CAS to fire. A row whose status is outside this set loses (`won: false`).
 *   - `expectLeaseToken` — when set, the CAS additionally requires the row's
 *     current `leaseToken` to equal this value (a stale fence token loses). When
 *     unset, the lease column is NOT part of the predicate.
 *   - `expectHeartbeatAt` — when set, the CAS additionally requires the row's
 *     current heartbeat column to equal this value (`null` means absent). This
 *     fences stale-`running` takeovers so only the first consumer that observed
 *     the stale heartbeat can re-claim the run.
 *   - `expectStartedAt` — when set, the CAS additionally requires the persisted
 *     run payload's `startedAt` to equal this value (`null` means absent). This
 *     lets cancellation distinguish a never-started queued row from the same
 *     run requeued after execution already began.
 *   - `run` — the new run payload to persist on a win; its `status` is the SET
 *     target (the row's status column + run JSON both move to `run.status`).
 *   - `setLeaseToken` / `clearLeaseToken` — the lease column write on a win:
 *     `setLeaseToken` stamps a new fence token, `clearLeaseToken` nulls it.
 *     Mutually exclusive; omit both to leave the lease column unchanged.
 *   - `clearHeartbeat` — clears both the indexed heartbeat column and the
 *     persisted run JSON's heartbeat on a win. Used when a retryable runner reset
 *     parks a run back at `queued`.
 *   - `heartbeatAt` — when provided, the heartbeat column (and the persisted run
 *     JSON's `heartbeatAt`) move to this value on a win; omit to take the
 *     heartbeat carried on `run`.
 *
 * Returns `{ won: true, run }` with the post-transition run on a win, or
 * `{ won: false, run }` with the RE-READ current row on a lost race (so callers
 * observe the winning transition instead of clobbering it); `run` is absent only
 * when the row truly vanished.
 */
export interface TransitionRunInput {
  readonly id: string;
  readonly kind: "plan" | "apply" | "source_sync" | "restore";
  readonly expectFrom: readonly RunStatus[];
  readonly expectLeaseToken?: string;
  readonly expectHeartbeatAt?: number | null;
  readonly expectStartedAt?: number | string | null;
  /**
   * Exact observed terminal Run for a same-status Apply finalizer or Plan continuation settlement.
   * Requires a lease-free row and matching indexed identity/status/heartbeat;
   * cannot be combined with execution lease or heartbeat mutation options.
   * Ordinary progress transitions intentionally do not use this fence.
   */
  readonly expectExactRun?: ApplyRun | PlanRun;
  /** Private drain convergence; never grants execution or recaptures admission. */
  readonly expectDrainSettlement?: {
    readonly management: FreezeWorkspaceManagementExpectation;
    readonly expectedRun: PlanRun | ApplyRun | SourceSyncRun | Run;
  };
  readonly run: PlanRun | ApplyRun | SourceSyncRun | Run;
  readonly setLeaseToken?: string;
  readonly clearLeaseToken?: boolean;
  readonly clearHeartbeat?: boolean;
  readonly heartbeatAt?: number;
  /** Optional exact active Workspace-management fence for this transition. */
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  /**
   * Require the Run's persisted admission tuple to match the currently active
   * Workspace even when this transition does not acquire a new lease.
   *
   * This is an internal approval/admission guard.  The caller's replacement
   * payload and optional expectation never supply the tuple; the original
   * private metadata on the stored row remains authoritative.
   */
  readonly requireStoredManagementAuthority?: boolean;
  /** Atomically compare the stored ordinary Plan's base with the current Capsule on approval. */
  readonly requireCurrentPlanBase?: boolean;
}

/** Append-only audit write accepted only from the current running Run owner. */
export interface AppendRunningRunAuditEventInput {
  readonly id: string;
  readonly kind: "plan" | "apply";
  readonly workspaceId: string;
  readonly leaseToken: string;
  readonly event: RunAuditEvent;
}

export function mergeRunAuditEvents<R extends PlanRun | ApplyRun>(
  candidate: R,
  current: R,
): R {
  const currentIds = new Set(current.auditEvents.map((event) => event.id));
  return {
    ...candidate,
    auditEvents: [
      ...current.auditEvents,
      ...candidate.auditEvents.filter((event) => !currentIds.has(event.id)),
    ],
  };
}

/** The existing cancellation states, with no queued execution evidence. */
export function runCanCancelDuringDrain(run: StoredRunRecord): run is PlanRun | ApplyRun {
  const plan = isPlanRunRecord(run);
  if (plan === isApplyRunRecord(run) || "kind" in run || "type" in run) return false;
  // Cancellation must not replace malformed safety evidence with valid dates.
  // Approval-waiting historical rows may omit optional completion timestamps.
  for (const field of ["createdAt", "updatedAt", "startedAt", "finishedAt", "heartbeatAt"] as const) {
    const value = run[field];
    if (value === undefined && field !== "createdAt" && field !== "updatedAt") continue;
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return false;
  }
  if (plan && (run.approval !== undefined || run.appliedApplyRunId !== undefined)) return false;
  if (run.status === "queued") {
    return run.startedAt === undefined && run.heartbeatAt === undefined &&
      run.finishedAt === undefined;
  }
  return plan && planRunAwaitsApproval(run);
}

function drainIsoTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string") return undefined;
  const time = Date.parse(value);
  return Number.isSafeInteger(time) && time >= 0 &&
      new Date(time).toISOString() === value
    ? time
    : undefined;
}

/** Never normalize malformed execution evidence into a settled SourceSync. */
export function sourceSyncRunForDrainFailure(
  run: SourceSyncRun,
  finishedAt: string,
): SourceSyncRun | undefined {
  if (
    !isSourceSyncRunRecord(run) || isPlanRunRecord(run) || isApplyRunRecord(run) ||
    "type" in run || run.status !== "queued"
  ) return undefined;
  for (const field of [
    "startedAt", "heartbeatAt", "finishedAt", "resolvedCommit", "archiveDigest",
    "archiveSizeBytes", "phaseTimings", "error", "errorCode",
  ] as const) {
    if (run[field] !== undefined) return undefined;
  }
  // Sources allocates the snapshot ID before enqueueing, alongside archiveRef.
  // It is immutable creation identity, not proof that a snapshot was written.
  if (run.snapshotId !== undefined &&
    (typeof run.snapshotId !== "string" || run.snapshotId.length === 0)) return undefined;
  const times = [run.createdAt, run.updatedAt, finishedAt].map(drainIsoTimestamp);
  const [created, updated, finished] = times;
  if (
    created === undefined || updated === undefined || finished === undefined ||
    updated < created || finished < updated
  ) return undefined;
  return {
    ...run,
    status: "failed",
    errorCode: "workspace_management_draining",
    error: "Workspace management stopped before this source sync was started.",
    updatedAt: finishedAt,
    finishedAt,
  };
}

/** Restore selection references are not execution results; preserve them unchanged. */
export function restoreRunForDrainCancellation(run: Run, finishedAt: string): Run | undefined {
  if (
    !isRestoreRunRecord(run) || "kind" in run ||
    (run.status !== "queued" && run.status !== "waiting_approval") ||
    typeof run.capsuleId !== "string" || run.capsuleId.length === 0 ||
    typeof run.environment !== "string" || run.environment.length === 0
  ) return undefined;
  for (const field of [
    "startedAt", "heartbeatAt", "finishedAt", "restoredStateVersionId",
    "restoredServiceData", "executionEvidence", "errorCode",
  ] as const) {
    if (run[field] !== undefined) return undefined;
  }
  const created = drainIsoTimestamp(run.createdAt);
  const finished = drainIsoTimestamp(finishedAt);
  if (created === undefined || finished === undefined || finished < created) return undefined;
  return { ...run, status: "cancelled", finishedAt };
}

/** Validate terminal-only drain convergence before any adapter observes or writes. */
export function assertDrainRunSettlementInput(input: TransitionRunInput): void {
  const drain = input.expectDrainSettlement;
  if (drain === undefined) return;
  assertWorkspaceFreezeExpectation(drain.management);
  const expected = drain.expectedRun;
  if (
    !expected || typeof expected !== "object" ||
    expected.id !== input.id || transitionKindForRun(expected) !== input.kind ||
    input.expectFrom.length !== 1 || input.expectFrom[0] !== expected.status ||
    input.expectExactRun !== undefined ||
    input.expectedWorkspaceManagementAuthority !== undefined ||
    input.requireStoredManagementAuthority !== undefined ||
    input.setLeaseToken !== undefined || input.expectLeaseToken !== undefined ||
    input.heartbeatAt !== undefined || input.clearHeartbeat === true ||
    input.expectHeartbeatAt !== undefined ||
    (input.expectStartedAt !== undefined &&
      (input.expectStartedAt !== null ||
        (expected.status !== "queued" &&
          !(isRestoreRunRecord(expected) && expected.status === "waiting_approval"))))
  ) throw new TypeError("Drain settlement requires an exact unclaimed Run observation");
  if (isSourceSyncRunRecord(expected)) {
    const failed = isSourceSyncRunRecord(input.run)
      ? sourceSyncRunForDrainFailure(expected, input.run.updatedAt)
      : undefined;
    if (
      failed === undefined ||
      stableStringify(publicStoredRun(input.run)) !== stableStringify(publicStoredRun(failed))
    ) throw new TypeError("Drain settlement may only fail a never-started SourceSync");
    return;
  }
  if (isRestoreRunRecord(expected)) {
    const cancelled = isRestoreRunRecord(input.run) && typeof input.run.finishedAt === "string"
      ? restoreRunForDrainCancellation(expected, input.run.finishedAt)
      : undefined;
    if (
      cancelled === undefined ||
      stableStringify(publicStoredRun(input.run)) !== stableStringify(publicStoredRun(cancelled))
    ) throw new TypeError("Drain settlement may only cancel a never-started Restore");
    return;
  }
  if (
    !runCanCancelDuringDrain(expected) ||
    (!isPlanRunRecord(input.run) && !isApplyRunRecord(input.run)) ||
    !Array.isArray(expected.auditEvents) || !Array.isArray(input.run.auditEvents)
  ) throw new TypeError("Drain settlement requires an exact unclaimed Plan or Apply observation");
  const now = input.run.updatedAt;
  const eventType = `${input.kind}.cancelled`;
  const cancelled = {
    ...publicStoredRun(expected),
    status: "cancelled",
    auditEvents: [
      ...expected.auditEvents,
      { id: `${expected.id}:${eventType}:${now}`, type: eventType, at: now },
    ],
    updatedAt: now,
    finishedAt: now,
  };
  if (
    typeof now !== "number" || !Number.isSafeInteger(now) || now < expected.updatedAt ||
    stableStringify(publicStoredRun(input.run)) !== stableStringify(cancelled)
  ) throw new TypeError("Drain cancellation may only append its cancellation event and terminal timestamps");
}

/** Snapshot and original-admission fence; adapters also fence Workspace and lease. */
export function runDrainSettlementMatches(
  current: StoredRunRecord,
  input: TransitionRunInput,
): boolean {
  const drain = input.expectDrainSettlement;
  if (drain === undefined) return true;
  const original = runManagementAuthority(current);
  return current.workspaceId === drain.management.workspaceId &&
    original !== undefined && original.managementEpoch < drain.management.managementEpoch &&
    stableStringify(publicStoredRun(current)) ===
      stableStringify(publicStoredRun(drain.expectedRun));
}

/** Validate the narrow terminal-finalizer mode before any adapter writes. */
export function assertExactRunTransitionInput(input: TransitionRunInput): void {
  const expected = input.expectExactRun;
  if (expected === undefined) return;
  if (input.kind === "plan") {
    if (!expected || typeof expected !== "object" ||
        !isPlanRunRecord(expected) || !isPlanRunRecord(input.run) ||
        expected.id !== input.id || expected.status !== "succeeded" ||
        expected.operation !== "update" || expected.autoApplyRequested !== true ||
        typeof expected.pendingAutoApplyRunId !== "string" || !expected.pendingAutoApplyRunId ||
        input.expectFrom.length !== 1 || input.expectFrom[0] !== "succeeded" ||
        input.setLeaseToken !== undefined || input.clearLeaseToken === true ||
        input.expectLeaseToken !== undefined || input.heartbeatAt !== undefined ||
        input.clearHeartbeat === true || input.expectHeartbeatAt !== undefined ||
        input.expectStartedAt !== undefined) {
      throw new TypeError("Exact Plan continuation settlement requires the succeeded pending Plan");
    }
    if (stableStringify(withoutPendingAutoApply(publicStoredRun(expected))) !==
        stableStringify(publicStoredRun(input.run))) {
      throw new TypeError("Exact Plan continuation settlement may only clear its reservation");
    }
    return;
  }
  if (
    !expected || typeof expected !== "object" ||
    input.kind !== "apply" ||
    !isApplyRunRecord(expected) || !isApplyRunRecord(input.run) ||
    expected.id !== input.id ||
    !runStoredIdentityMatches(expected, input.run) ||
    expected.operation !== input.run.operation ||
    (expected.status !== "succeeded" && expected.status !== "failed") ||
    input.run.status !== expected.status ||
    input.expectFrom.length !== 1 || input.expectFrom[0] !== expected.status ||
    input.setLeaseToken !== undefined || input.clearLeaseToken === true ||
    input.expectLeaseToken !== undefined ||
    input.heartbeatAt !== undefined || input.clearHeartbeat === true ||
    input.expectHeartbeatAt !== undefined || input.expectStartedAt !== undefined ||
    (input.run.heartbeatAt ?? null) !== (expected.heartbeatAt ?? null)
  ) {
    throw new TypeError("Exact Run observation requires a terminal Apply finalizer transition");
  }
  const { auditEvents: beforeEvents, updatedAt: _beforeUpdatedAt, ...before } =
    publicStoredRun(expected);
  const { auditEvents: afterEvents, updatedAt: _afterUpdatedAt, ...after } =
    publicStoredRun(input.run);
  const appendedType = afterEvents.at(-1)?.type;
  const finalizesPendingWork =
    appendedType === APPLY_BILLING_CAPTURE_COMPLETED_EVENT
      ? applyRunBillingCapturePending(expected)
      : ((appendedType === APPLY_RUNTIME_SECRET_RETIREMENT_COMPLETED_EVENT ||
          appendedType === APPLY_RUNTIME_SECRET_RETIREMENT_DEFERRED_EVENT) &&
          applyRunRuntimeSecretRetirementPending(expected)) ||
        (appendedType === APPLY_RUNNER_USAGE_COMPLETED_EVENT &&
          applyRunRunnerUsagePending(expected));
  if (
    stableStringify(before) !== stableStringify(after) ||
    afterEvents.length !== beforeEvents.length + 1 ||
    stableStringify(afterEvents.slice(0, beforeEvents.length)) !==
      stableStringify(beforeEvents) ||
    !finalizesPendingWork
  ) {
    throw new TypeError("Exact Run finalization may only append one pending-work outcome");
  }
}

/**
 * Exact internal identity for observing a Run's original admission tuple.
 * Public callers must supply the physical Workspace and Run family so a
 * stale/mis-bound row is treated as absent rather than becoming authority.
 */
export interface RunManagementAuthorityInput {
  readonly id: string;
  readonly workspaceId: string;
  readonly kind: TransitionRunInput["kind"];
}

export interface TransitionRunResult {
  readonly won: boolean;
  readonly run?: PlanRun | ApplyRun | SourceSyncRun | Run;
}

/**
 * One fenced storage commit for a successful Source sync. The terminal Run and
 * the immutable snapshot it names are one authority unit: neither may become
 * visible without the other.
 */
export interface CommitSourceSyncSuccessInput {
  readonly terminalRun: SourceSyncRun;
  readonly leaseToken: string;
  readonly snapshot: SourceSnapshot;
}

/** Internal authority for one app that opted in during SourceSync settlement. */
export interface SourceSyncAutoUpdateTarget {
  readonly capsuleId: string;
  readonly installConfigId: string;
  readonly autoUpdateRevision: string | null;
  readonly currentStateGeneration: number;
  readonly currentStateVersionId: string | null;
  readonly executionAuthorityEpoch: number;
  readonly appAuthority: NonNullable<ReturnType<typeof appRunAuthority>>;
}

export function sourceSyncAutoUpdateTarget(
  capsule: Capsule | undefined,
  executionAuthorityEpoch: number | undefined,
): SourceSyncAutoUpdateTarget | undefined {
  if (!capsule || capsule.autoUpdate !== true ||
      typeof executionAuthorityEpoch !== "number" ||
      !Number.isSafeInteger(executionAuthorityEpoch) || executionAuthorityEpoch < 1) return undefined;
  const appAuthority = appRunAuthority(capsule);
  if (!appAuthority || (appAuthority.kind === "owned" && appAuthority.managementState !== "active")) return undefined;
  return {
    capsuleId: capsule.id,
    installConfigId: capsule.installConfigId,
    autoUpdateRevision: capsule.autoUpdateRevision ?? null,
    currentStateGeneration: capsule.currentStateGeneration,
    currentStateVersionId: capsule.currentStateVersionId ?? null,
    executionAuthorityEpoch,
    appAuthority,
  };
}

export function readSourceSyncAutoUpdateTargets(
  row: StoredRunRecord | undefined,
  run: SourceSyncRun,
): readonly SourceSyncAutoUpdateTarget[] {
  if (!row || !isSourceSyncRunRecord(row) || row.status !== "succeeded" ||
      row.intent === "manual_plan" || row.snapshotId === undefined ||
      row.snapshotId !== run.snapshotId || !sourceSyncRunImmutableIdentityMatches(row, run)) return [];
  const targets = (row as StoredManagedRun).sourceSyncAutoUpdateTargets;
  return Array.isArray(targets) ? structuredClone(targets.filter(target =>
    target && typeof target.capsuleId === "string" && target.capsuleId !== ""
  )) : [];
}

export interface CommitSourceSyncSuccessResult {
  readonly won: boolean;
  /** Current SourceSyncRun on a lost lease race, when the row still exists. */
  readonly run?: SourceSyncRun;
  /** Canonical snapshot row committed with the successful Run. */
  readonly snapshot?: SourceSnapshot;
  /** Exact projections committed with the successful Run, never a later census. */
  readonly staleCapsules?: readonly Capsule[];
}

export class SourceSnapshotConflictError extends Error {
  override readonly name = "SourceSnapshotConflictError";

  constructor(readonly snapshotId: string) {
    super(
      `SourceSnapshot ${snapshotId} already exists with different canonical content`,
    );
  }
}

/** Merge refreshable observations, or decline reuse when distinct snapshots have different valid evidence. */
export function mergeReusableSourceSnapshotObservations(
  existing: SourceSnapshot,
  observed: SourceSnapshot,
): SourceSnapshot | undefined {
  let incompatible = false;
  const preserveOrRefresh = <T extends { readonly status: string; readonly digest?: string }>(
    previous: T | undefined,
    next: T | undefined,
  ): T | undefined => {
    if (previous === undefined) return next;
    if (previous.status !== "invalid") {
      if (next === undefined || next.status === "invalid") return previous;
      if (stableStringify(previous) !== stableStringify(next)) {
        incompatible = true;
        return previous;
      }
      return previous;
    }
    if (next === undefined || next.status === "invalid") return previous;
    if (previous.digest !== undefined && previous.digest !== next?.digest) {
      incompatible = true;
      return previous;
    }
    return next ?? previous;
  };
  const merged = {
    ...existing,
    // The latest resolution names the ref (an older row may predate the field).
    ...(observed.resolvedRef !== undefined ? { resolvedRef: observed.resolvedRef } : {}),
    repositoryInstallMetadata: preserveOrRefresh(existing.repositoryInstallMetadata, observed.repositoryInstallMetadata),
    repositoryManifest: preserveOrRefresh(existing.repositoryManifest, observed.repositoryManifest),
    repositoryModules: preserveOrRefresh(existing.repositoryModules, observed.repositoryModules),
  };
  if (!incompatible) return merged;
  if (existing.id === observed.id) throw new SourceSnapshotConflictError(existing.id);
  return undefined;
}

export function sourceSnapshotsExactlyMatch(
  left: SourceSnapshot,
  right: SourceSnapshot,
): boolean {
  return stableStringify(left) === stableStringify(right);
}

/**
 * Compare only the immutable creation identity of two SourceSyncRuns.
 * Mutable execution/result fields (status, timestamps, lease/heartbeat,
 * resolution evidence and errors) are intentionally excluded. Pre-v1 rows
 * without an intent are the default `observe` intent.
 */
export function sourceSyncRunImmutableIdentityMatches(
  left: SourceSyncRun,
  right: SourceSyncRun,
): boolean {
  return left.id === right.id &&
    left.kind === right.kind &&
    left.workspaceId === right.workspaceId &&
    left.sourceId === right.sourceId &&
    left.url === right.url &&
    left.ref === right.ref &&
    left.path === right.path &&
    left.archiveRef === right.archiveRef &&
    (left.requestedSnapshotId ?? left.snapshotId) ===
      (right.requestedSnapshotId ?? right.snapshotId) &&
    (left.intent ?? "observe") === (right.intent ?? "observe");
}

/** Success may fill an old missing snapshot id, but no creation coordinate. */
export function sourceSyncRunSuccessIdentityMatches(
  stored: StoredRunRecord,
  terminal: SourceSyncRun,
): boolean {
  if (!isSourceSyncRunRecord(stored)) return false;
  return sourceSyncRunImmutableIdentityMatches(
    stored.snapshotId === undefined ? { ...stored, snapshotId: terminal.snapshotId } : stored,
    terminal,
  );
}

/**
 * Rejects a caller that tries to atomically bind a succeeded Run to anything
 * other than its exact canonical SourceSnapshot.
 */
export function assertSourceSyncSuccessCommit(
  input: CommitSourceSyncSuccessInput,
): void {
  const { terminalRun: run, snapshot } = input;
  // archiveRef is deliberately not an equality fence: an unchanged commit may
  // reuse an older immutable archive while the Run retains its newly allocated
  // publication target. The digest/size and exact Run/Snapshot identities still
  // bind the canonical bytes.
  if (
    run.status !== "succeeded" ||
    run.snapshotId !== snapshot.id ||
    snapshot.fetchedByRunId !== run.id ||
    snapshot.workspaceId !== run.workspaceId ||
    snapshot.sourceId !== run.sourceId ||
    snapshot.url !== run.url ||
    snapshot.ref !== run.ref ||
    snapshot.path !== run.path ||
    snapshot.resolvedCommit !== run.resolvedCommit ||
    snapshot.archiveDigest !== run.archiveDigest ||
    snapshot.archiveSizeBytes !== run.archiveSizeBytes ||
    snapshot.fetchedAt !== run.finishedAt ||
    snapshot.repositoryInstallMetadata === undefined ||
    snapshot.repositoryManifest === undefined ||
    snapshot.repositoryModules === undefined
  ) {
    throw new TypeError(
      "successful SourceSyncRun must reference its exact canonical SourceSnapshot",
    );
  }
}

export type StoredRunRecord = PlanRun | ApplyRun | SourceSyncRun | Run;

/** Store-owned metadata, excluded from InstallConfig seals and runtime digests. */
export type StoredInstallConfig = InstallConfig & {
  readonly workspaceManagementAuthority?: WorkspaceManagementAuthority;
};

export function publicStoredInstallConfig(config: InstallConfig): InstallConfig {
  const {
    workspaceManagementAuthority: _workspaceManagementAuthority,
    ...publicConfig
  } = config as StoredInstallConfig;
  return publicConfig;
}

export function installConfigRequiresManagementAuthority(
  config: InstallConfig,
): boolean {
  return config.internal?.reAdoption !== undefined ||
    Object.prototype.hasOwnProperty.call(config, "workspaceManagementAuthority");
}

/** Missing/corrupt historical metadata is observation-only, never backfilled. */
export function installConfigManagementAuthority(
  config: InstallConfig,
): WorkspaceManagementAuthority | undefined {
  const authority = (config as StoredInstallConfig).workspaceManagementAuthority;
  if (
    config.workspaceId === undefined ||
    typeof authority !== "object" || authority === null
  ) {
    return undefined;
  }
  try {
    assertWorkspaceManagementAuthorityInput(authority, config.workspaceId);
  } catch {
    return undefined;
  }
  return {
    workspaceId: authority.workspaceId,
    managementState: "active",
    managementEpoch: authority.managementEpoch,
  };
}

/** Only creation of a sealed successor admits its original preparation. */
export function storeInstallConfig(
  config: InstallConfig,
  authority?: WorkspaceManagementAuthority,
): StoredInstallConfig {
  const publicConfig = publicStoredInstallConfig(config);
  if (publicConfig.internal?.reAdoption === undefined) return publicConfig;
  if (publicConfig.workspaceId === undefined || authority === undefined) {
    throw new WorkspaceManagementAdmissionConflictError(
      publicConfig.workspaceId ?? "",
    );
  }
  assertWorkspaceManagementAuthorityInput(authority, publicConfig.workspaceId);
  return {
    ...publicConfig,
    workspaceManagementAuthority: {
      workspaceId: authority.workspaceId,
      managementState: "active",
      managementEpoch: authority.managementEpoch,
    },
  };
}

/** Full-record writers cannot mint, erase, replace, or re-own stored authority. */
export function preserveStoredInstallConfigManagementAuthority(
  config: InstallConfig,
  current: InstallConfig | undefined,
): StoredInstallConfig {
  const publicConfig = publicStoredInstallConfig(config);
  if (
    !current ||
    !Object.prototype.hasOwnProperty.call(current, "workspaceManagementAuthority")
  ) {
    return publicConfig;
  }
  if (current.id !== config.id || current.workspaceId !== config.workspaceId) {
    throw new TypeError(
      "InstallConfig management authority belongs to its original Workspace",
    );
  }
  return {
    ...publicConfig,
    workspaceManagementAuthority:
      (current as StoredInstallConfig).workspaceManagementAuthority,
  };
}

/** Private persistence metadata; never part of a public Run or queue payload. */
type RunManagementMetadata = {
  readonly workspaceManagementAuthority?: WorkspaceManagementAuthority;
  readonly sourceSyncAutoUpdateTargets?: readonly SourceSyncAutoUpdateTarget[];
  readonly sourceSyncPlanPreparation?: SourceSyncPlanPreparation;
};
export type StoredManagedRun = StoredRunRecord & RunManagementMetadata;
export type StoredSourceSyncRun = SourceSyncRun & StoredManagedRun;

export function runStoredIdentityMatches(
  left: StoredRunRecord,
  right: StoredRunRecord,
): boolean {
  return left.id === right.id && left.workspaceId === right.workspaceId &&
    transitionKindForRun(left) === transitionKindForRun(right);
}

/** Only these operations grant a new management execution lease. */
export function runRequiresStoredManagementAuthority(
  run: StoredRunRecord,
): boolean {
  const kind = transitionKindForRun(run);
  return kind === "plan" || kind === "apply" || kind === "restore" ||
    kind === "source_sync";
}

export function runManagementAuthority(
  run: StoredRunRecord,
): WorkspaceManagementAuthority | undefined {
  const authority = (run as StoredManagedRun).workspaceManagementAuthority;
  if (typeof authority !== "object" || authority === null) return undefined;
  try {
    assertWorkspaceManagementAuthorityInput(authority, run.workspaceId);
  } catch {
    return undefined;
  }
  return {
    workspaceId: authority.workspaceId,
    managementState: "active",
    managementEpoch: authority.managementEpoch,
  };
}

/**
 * Return the stored original tuple only for one exact Run identity.  This is
 * an internal observation seam: a mismatched id, Workspace, or Run family is
 * indistinguishable from a missing/malformed authority.
 */
export function runManagementAuthorityForIdentity(
  run: StoredRunRecord,
  input: RunManagementAuthorityInput,
): WorkspaceManagementAuthority | undefined {
  if (
    run.id !== input.id ||
    run.workspaceId !== input.workspaceId ||
    transitionKindForRun(run) !== input.kind
  ) {
    return undefined;
  }
  const authority = runManagementAuthority(run);
  return authority === undefined ? undefined : { ...authority };
}

/** Stable owner/type fence; legacy completion may still fill snapshot fields. */
export function sourceSyncRunStoredIdentityMatches(
  left: StoredRunRecord,
  right: StoredRunRecord,
): boolean {
  return isSourceSyncRunRecord(left) && isSourceSyncRunRecord(right) &&
    left.id === right.id && left.workspaceId === right.workspaceId;
}

/** Missing or corrupt historical authority cannot authorize a fresh lease. */
export function sourceSyncRunManagementAuthority(
  run: SourceSyncRun,
): WorkspaceManagementAuthority | undefined {
  return runManagementAuthority(run);
}

export interface SourceSyncPlanPreparation {
  readonly admission: SourceSyncPlanAdmission;
  readonly executionInputsDigest: string;
}

export function storedSourceSyncPlanPreparation(run: StoredRunRecord | undefined): SourceSyncPlanPreparation | undefined {
  return run && isPlanRunRecord(run) ? (run as StoredManagedRun).sourceSyncPlanPreparation : undefined;
}

export function sourceSyncPlanPreparationDigest(
  run: StoredRunRecord | undefined,
  sourceSyncRunId: string,
): string | undefined {
  const stored = storedSourceSyncPlanPreparation(run);
  return stored?.admission.sourceSyncRunId === sourceSyncRunId ? stored.executionInputsDigest : undefined;
}

export function storePreparedPlan(input: PreparePlanRunInput, authority: WorkspaceManagementAuthority): StoredManagedRun {
  return {
    ...storeRunManagementAuthority(input.run, authority),
    ...(input.sourceSyncPlan ? { sourceSyncPlanPreparation: {
      admission: input.sourceSyncPlan,
      executionInputsDigest: input.run.executionInputsDigest!,
    } } : {}),
  };
}

export function sourceSyncPlanAdmissionMatches(
  capsule: Capsule | undefined,
  admission: SourceSyncPlanAdmission,
  latestSnapshotId: string | undefined,
  planRunId?: string,
): boolean {
  const { snapshot, target } = admission;
  return capsule !== undefined && capsule.id === target.capsuleId &&
    capsule.status === "stale" && capsule.autoUpdate === true &&
    capsule.workspaceId === snapshot.workspaceId && capsule.sourceId === snapshot.sourceId &&
    capsule.installConfigId === target.installConfigId &&
    capsule.currentStateGeneration === target.currentStateGeneration &&
    (capsule.currentStateVersionId ?? null) === target.currentStateVersionId &&
    (capsule.autoUpdateRevision ?? null) === target.autoUpdateRevision &&
    latestSnapshotId === snapshot.id &&
    (planRunId === undefined || (capsule.autoUpdateAttemptSourceSnapshotId === snapshot.id &&
      capsule.autoUpdateAttemptPlanRunId === planRunId));
}

export function assertSourceSyncPlanAdmission(
  capsule: Capsule | undefined,
  run: PlanRun,
  admission: SourceSyncPlanAdmission,
  latestSnapshotId: string | undefined,
): void {
  if (!sourceSyncPlanAdmissionMatches(capsule, admission, latestSnapshotId, run.id)) {
    throw new CapsulePlanCreationFenceConflictError(run.capsuleId ?? "unknown");
  }
}

export function withoutPendingAutoApply(run: PlanRun): PlanRun {
  const { pendingAutoApplyRunId: _pending, ...settled } = run;
  return settled;
}

/** Project only Run records; unrelated stored JSON documents are untouched. */
export function publicStoredRun<T extends StoredRunRecord>(run: T): T {
  const {
    workspaceManagementAuthority: _workspaceManagementAuthority,
    sourceSyncAutoUpdateTargets: _sourceSyncAutoUpdateTargets,
    sourceSyncPlanPreparation: _sourceSyncPlanPreparation,
    ...publicRun
  } = run as StoredManagedRun;
  return publicRun as T;
}

/** A public payload can neither replace nor manufacture stored authority. */
export function preserveStoredRunManagementAuthority<T extends StoredRunRecord>(
  run: T,
  current: StoredRunRecord | undefined,
): T {
  const publicRun = publicStoredRun(run);
  if (
    !current ||
    !Object.prototype.hasOwnProperty.call(current, "workspaceManagementAuthority")
  ) return publicRun;
  if (!runStoredIdentityMatches(current, run)) {
    throw new TypeError("Run update cannot change stored management owner or kind");
  }
  return {
    ...publicRun,
    workspaceManagementAuthority:
      (current as StoredManagedRun).workspaceManagementAuthority,
    ...((current as StoredManagedRun).sourceSyncAutoUpdateTargets !== undefined
      ? { sourceSyncAutoUpdateTargets: (current as StoredManagedRun).sourceSyncAutoUpdateTargets }
      : {}),
    ...((current as StoredManagedRun).sourceSyncPlanPreparation !== undefined
      ? { sourceSyncPlanPreparation: (current as StoredManagedRun).sourceSyncPlanPreparation }
      : {}),
  } as T;
}

/** Only atomic new admission may attach the original captured authority. */
export function storeSourceSyncRun(
  run: SourceSyncRun,
  authority: WorkspaceManagementAuthority,
): StoredSourceSyncRun {
  return storeRunManagementAuthority(run, authority);
}

/** Used only by a guarded new admission, never to backfill an existing row. */
export function storeRunManagementAuthority<T extends StoredRunRecord>(
  run: T,
  authority: WorkspaceManagementAuthority,
): T & RunManagementMetadata {
  assertWorkspaceManagementAuthorityInput(authority, run.workspaceId);
  return {
    ...publicStoredRun(run),
    workspaceManagementAuthority: {
      workspaceId: authority.workspaceId,
      managementState: "active",
      managementEpoch: authority.managementEpoch,
    },
  };
}

export type BeginCompatibilityCheckRunResult =
  | { readonly status: "created" | "existing"; readonly run: Run }
  | { readonly status: "conflict" };

/** A compatibility admission starts analysis, not a queued execution lease. */
export function assertCompatibilityCheckRunAdmissionInput(
  run: Run,
  authority: WorkspaceManagementAuthority,
): void {
  assertWorkspaceManagementAuthorityInput(authority, run.workspaceId);
  assertRunningCompatibilityCheckRun(run);
}

function assertRunningCompatibilityCheckRun(run: Run): void {
  if (
    run.type !== "compatibility_check" || run.status !== "running" ||
    [run.id, run.workspaceId, run.sourceId, run.sourceSnapshotId,
      run.createdBy, run.createdAt, run.startedAt].some(
        (value) => typeof value !== "string" || value.trim().length === 0,
      ) ||
    run.finishedAt !== undefined || run.errorCode !== undefined ||
    run.compatibilityReportId !== undefined
  ) throw new TypeError("Compatibility admission requires one new running analysis");
}

/** Adopt only the same started analysis and its stored original authority. */
export function compatibilityCheckRunAdmissionMatches(
  current: StoredRunRecord,
  candidate: Run,
  authority: WorkspaceManagementAuthority,
): boolean {
  if (!isPublicRunRecord(current)) return false;
  const original = runManagementAuthority(current);
  if (!original || original.workspaceId !== authority.workspaceId ||
    original.managementEpoch !== authority.managementEpoch) return false;
  try {
    assertCompatibilityCheckRunAdmissionInput(current, original);
  } catch {
    return false;
  }
  return current.id === candidate.id &&
    current.workspaceId === candidate.workspaceId &&
    current.sourceId === candidate.sourceId &&
    (current.capsuleId ?? undefined) === (candidate.capsuleId ?? undefined) &&
    current.sourceSnapshotId === candidate.sourceSnapshotId &&
    current.createdBy === candidate.createdBy;
}

export interface CommitCompatibilityCheckRunInput {
  readonly expectedRunningRun: Run;
  readonly terminalRun: Run;
  readonly report: CapsuleCompatibilityReport;
}

export type CommitCompatibilityCheckRunResult =
  | {
      readonly status: "committed" | "replayed";
      readonly run: Run;
      readonly report: CapsuleCompatibilityReport;
    }
  | { readonly status: "conflict" };

/** The existing report columns, including their optional-field defaults. */
export function compatibilityCheckReportForStorage(
  report: CapsuleCompatibilityReport,
): CapsuleCompatibilityReport {
  const normalized = normalizeStoredCapsuleCompatibilityReport(report);
  return {
    id: normalized.id,
    sourceId: normalized.sourceId,
    ...(normalized.capsuleId ? { capsuleId: normalized.capsuleId } : {}),
    sourceSnapshotId: normalized.sourceSnapshotId,
    ...(normalized.modulePath ? { modulePath: normalized.modulePath } : {}),
    level: normalized.level,
    findings: normalized.findings,
    ...storedCapsuleCompatibilityProviderGraph(normalized),
    resources: normalized.resources,
    dataSources: normalized.dataSources,
    provisioners: normalized.provisioners,
    rootModuleVariables: normalized.rootModuleVariables ?? [],
    ...(normalized.rootModuleVariableDeclarations !== undefined
      ? { rootModuleVariableDeclarations: normalized.rootModuleVariableDeclarations }
      : {}),
    rootModuleOutputs: normalized.rootModuleOutputs ?? [],
    createdAt: normalized.createdAt,
  };
}

function compatibilitySettlementJson(value: object): string {
  return stableStringify(JSON.parse(JSON.stringify(value)));
}

export function assertCommitCompatibilityCheckRunInput(
  input: CommitCompatibilityCheckRunInput,
): void {
  const { expectedRunningRun: expected, terminalRun: terminal } = input;
  assertRunningCompatibilityCheckRun(expected);
  const report = compatibilityCheckReportForStorage(input.report);
  const identity = (run: Run) => {
    const {
      status: _status, finishedAt: _finishedAt, errorCode: _errorCode,
      compatibilityReportId: _reportId, ...rest
    } = publicStoredRun(run);
    return rest;
  };
  if (
    (terminal.status !== "succeeded" && terminal.status !== "failed") ||
    typeof terminal.finishedAt !== "string" || terminal.finishedAt.trim().length === 0 ||
    (terminal.status === "succeeded" && terminal.errorCode !== undefined) ||
    compatibilitySettlementJson(identity(expected)) !==
      compatibilitySettlementJson(identity(terminal)) ||
    typeof report.id !== "string" || report.id.trim().length === 0 ||
    typeof report.createdAt !== "string" || report.createdAt.trim().length === 0 ||
    terminal.compatibilityReportId !== report.id ||
    report.sourceId !== expected.sourceId ||
    report.sourceSnapshotId !== expected.sourceSnapshotId ||
    report.capsuleId !== (expected.capsuleId ?? undefined)
  ) {
    throw new TypeError("Compatibility settlement requires one unchanged running analysis and its exact terminal report");
  }
}

/** Only already-admitted durable evidence may settle, including while draining. */
export function compatibilityCheckRunCommitDisposition(
  current: StoredRunRecord | undefined,
  currentReport: CapsuleCompatibilityReport | undefined,
  input: CommitCompatibilityCheckRunInput,
): "commit" | "replay" | "conflict" {
  if (!current || !isPublicRunRecord(current) || current.type !== "compatibility_check") {
    return "conflict";
  }
  const original = runManagementAuthority(current);
  if (!original) return "conflict";
  try {
    assertCompatibilityCheckRunAdmissionInput(input.expectedRunningRun, original);
    const currentJson = compatibilitySettlementJson(publicStoredRun(current));
    if (currentJson === compatibilitySettlementJson(publicStoredRun(input.terminalRun))) {
      return currentReport !== undefined &&
          compatibilitySettlementJson(compatibilityCheckReportForStorage(currentReport)) ===
            compatibilitySettlementJson(compatibilityCheckReportForStorage(input.report))
        ? "replay" : "conflict";
    }
    return currentReport === undefined &&
        currentJson === compatibilitySettlementJson(publicStoredRun(input.expectedRunningRun))
      ? "commit" : "conflict";
  } catch {
    return "conflict";
  }
}

/** A manual backup has no resume protocol: an occupied Run id never starts work again. */
export type BeginBackupRunResult =
  | { readonly status: "created"; readonly run: Run }
  | { readonly status: "conflict" };

export interface CommitBackupRunInput {
  readonly expectedRunningRun: Run;
  readonly terminalRun: Run;
  readonly record?: BackupRecord;
}

export type CommitBackupRunResult =
  | { readonly status: "committed" | "replayed"; readonly run: Run; readonly record?: BackupRecord }
  | { readonly status: "conflict" };

/** Compare the JSON that durable adapters actually persist (optional keys may be undefined). */
function backupSettlementJson(value: Run | BackupRecord | Record<string, unknown>): string {
  return stableStringify(JSON.parse(JSON.stringify(value)));
}

export function assertCommitBackupRunInput(input: CommitBackupRunInput): void {
  const { expectedRunningRun: expected, terminalRun: terminal, record } = input;
  const identity = (run: Run) => {
    const { status: _status, finishedAt: _finishedAt, errorCode: _errorCode, ...rest } = publicStoredRun(run);
    return rest;
  };
  if (
    expected.type !== "backup" || expected.status !== "running" ||
    expected.finishedAt !== undefined || expected.errorCode !== undefined ||
    typeof expected.startedAt !== "string" || expected.startedAt.length === 0 ||
    (terminal.status !== "succeeded" && terminal.status !== "failed") ||
    typeof terminal.finishedAt !== "string" || terminal.finishedAt.length === 0 ||
    backupSettlementJson(identity(expected)) !== backupSettlementJson(identity(terminal))
  ) throw new TypeError("Backup settlement requires one unchanged running Backup and its terminal result");
  if (terminal.status === "succeeded") {
    if (
      terminal.errorCode !== undefined || !record || !record.id ||
      record.workspaceId !== expected.workspaceId || record.createdByRunId !== expected.id ||
      record.capsuleId !== expected.capsuleId || record.environment !== expected.environment ||
      record.createdAt !== expected.createdAt
    ) throw new TypeError("A successful Backup requires its exact Workspace and Run record");
  } else if (record !== undefined) {
    throw new TypeError("A failed Backup cannot publish a backup record");
  }
}

/** Classify only durable evidence; caller metadata can never grant authority. */
export function backupRunCommitDisposition(
  current: StoredRunRecord | undefined,
  currentRecord: BackupRecord | undefined,
  input: CommitBackupRunInput,
): "commit" | "replay" | "conflict" {
  if (!current || !isPublicRunRecord(current) || current.type !== "backup" || !runManagementAuthority(current)) {
    return "conflict";
  }
  if (backupSettlementJson(publicStoredRun(current)) === backupSettlementJson(publicStoredRun(input.terminalRun))) {
    const recordMatches = currentRecord === undefined
      ? input.record === undefined
      : input.record !== undefined && backupSettlementJson(currentRecord) === backupSettlementJson(input.record);
    return recordMatches ? "replay" : "conflict";
  }
  return currentRecord === undefined &&
      backupSettlementJson(publicStoredRun(current)) === backupSettlementJson(publicStoredRun(input.expectedRunningRun))
    ? "commit" : "conflict";
}

export type BeginRestoreRunResult =
  | { readonly status: "created"; readonly run: Run }
  | { readonly status: "existing"; readonly run: Run }
  | { readonly status: "conflict" };

export function restoreRunCreationIdentityMatches(left: Run, right: Run): boolean {
  const identity = (run: Run) => ({
    id: run.id,
    workspaceId: run.workspaceId,
    type: run.type,
    capsuleId: run.capsuleId,
    environment: run.environment,
    backupId: run.backupId,
    restoreStateGeneration: run.restoreStateGeneration,
    restoreServiceData: run.restoreServiceData,
    restoredFromStateVersionId: run.restoredFromStateVersionId,
    planDigest: run.planDigest,
    createdBy: run.createdBy,
    createdAt: run.createdAt,
  });
  return left.type === "restore" && right.type === "restore" &&
    stableStringify(identity(left)) === stableStringify(identity(right));
}

/** Atomic insert-or-adopt result for an immutable ApplyRun creation row. */
export type BeginApplyRunResult =
  | { readonly status: "created"; readonly run: ApplyRun }
  | { readonly status: "existing"; readonly run: ApplyRun }
  | { readonly status: "conflict"; readonly run?: ApplyRun };

/** Atomic insert-or-adopt result for an immutable SourceSyncRun creation row. */
export type BeginSourceSyncRunResult =
  | { readonly status: "created"; readonly run: SourceSyncRun }
  | { readonly status: "existing"; readonly run: SourceSyncRun }
  | { readonly status: "conflict" };

export interface RecoverableOpenTofuRunListOptions {
  readonly staleQueuedBeforeMs: number;
  readonly staleRunningBeforeMs: number;
  readonly limit?: number;
  /** Internal scheduled repair sweep cursor; public operator reads remain unchanged. */
  readonly sweep?: true;
}

interface ScheduledSweepCursorPosition {
  readonly createdAt: string;
  readonly id: string;
}

/** Stable keyset position for the public newest-first Workspace Run list. */
export interface RunListPosition {
  readonly createdAtMillis: number;
  readonly id: string;
}

export interface StoredRunListPage {
  readonly rows: readonly StoredRunRecord[];
  readonly hasMore: boolean;
}

export interface CapsuleRunListOptions {
  readonly workspaceId: string;
  readonly limit?: number;
  readonly after?: RunListPosition;
  /** Exact persisted run kinds (the public Run `type`); absent means all. */
  readonly kinds?: readonly RunType[];
  /** Exact parent PlanRun, restricted to matching ApplyRun rows. */
  readonly planRunId?: string;
}

export interface RuntimeSecretRetirementDispatchClaimInput {
  readonly runId: string;
  /** The row must still be pending and no newer than this retry fence. */
  readonly staleBeforeMs: number;
  /** Wall-clock time of this dispatch attempt; persisted without values. */
  readonly attemptedAt: number;
}

/**
 * Durable runtime-safety projection derived from the single Run ledger.
 * Interface authorization consults this value at the capability boundary, so
 * correctness never depends solely on an in-process terminal-run observer.
 */
export type CapsuleRuntimeSafety =
  | {
      readonly phase: "safe";
      readonly runId: string;
      readonly runType: "apply" | "restore";
    }
  | {
      readonly phase: "unknown";
      readonly runId: string;
      readonly runType: "apply" | "destroy_apply" | "restore";
    }
  | {
      readonly phase: "terminating";
      readonly runId: string;
      readonly runType: "destroy_apply";
    }
  | {
      readonly phase: "retired";
      readonly runId: string;
      readonly runType: "destroy_apply";
    };

export interface OpenTofuControlStore extends ControlIdentityReconciliationStore, WorkspaceFinancialSourceStore {
  /** Declares whether ledger writes survive process restart. */
  readonly persistence: "durable" | "ephemeral";
  putRunnerProfile(profile: RunnerProfile): Promise<RunnerProfile>;
  getRunnerProfile(id: string): Promise<RunnerProfile | undefined>;
  listRunnerProfiles(): Promise<readonly RunnerProfile[]>;

  // Internal run records. PHYSICALLY these persist into the single §27 `runs`
  // table (discriminated by run kind: plan/destroy_plan rows for PlanRun,
  // apply/destroy_apply rows for ApplyRun, source_sync rows for SourceSyncRun);
  // the typed accessors stay so the controller keeps its internal shapes.
  putPlanRun(run: PlanRun): Promise<PlanRun>;
  getPlanRun(id: string): Promise<PlanRun | undefined>;
  getSourceSyncPlanPreparation(planRunId: string): Promise<SourceSyncPlanPreparation | undefined>;
  getPlanRunsByIds(ids: readonly string[]): Promise<readonly PlanRun[]>;
  /** Internal-only observation of a Run's saved original Workspace authority. */
  getRunManagementAuthority(
    input: RunManagementAuthorityInput,
  ): Promise<WorkspaceManagementAuthority | undefined>;

  /** Insert-or-adopt one atomic, immutable Plan preparation unit. */
  preparePlanRun(input: PreparePlanRunInput): Promise<PreparePlanRunResult>;

  // Internal (non-public) plan inputs for the RunOwner. Never projected.
  putPlanRunInputs(inputs: PlanRunInputs): Promise<void>;
  getPlanRunInputs(planRunId: string): Promise<PlanRunInputs | undefined>;
  deletePlanRunInputs(planRunId: string): Promise<void>;

  putApplyRun(run: ApplyRun): Promise<ApplyRun>;
  /** Insert-only creation. A same-id row is returned without mutation. */
  beginApplyRun(
    run: ApplyRun,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
    expectedCapsule?: CapsuleApplyRunAdmissionFence,
  ): Promise<BeginApplyRunResult>;
  getApplyRun(id: string): Promise<ApplyRun | undefined>;

  /**
   * Status-conditional, lease-fenced compare-and-set transition of a run row.
   * The post-insert mutation primitive: advances a run's status (+ lease /
   * heartbeat) ONLY when the row still matches `expectFrom` (and, when set, the
   * `expectLeaseToken` fence). See {@link TransitionRunInput} for the win/lose
   * contract; a lost race re-reads and returns the current row with `won: false`.
   */
  transitionRun(input: TransitionRunInput): Promise<TransitionRunResult>;

  appendRunningRunAuditEvent(input: AppendRunningRunAuditEventInput): Promise<boolean>;

  /**
   * Lease-fenced atomic commit of a succeeded SourceSyncRun and its canonical
   * SourceSnapshot. A lost fence writes neither record.
   */
  commitSourceSyncSuccess(
    input: CommitSourceSyncSuccessInput,
  ): Promise<CommitSourceSyncSuccessResult>;

  // SourceSyncRun ledger records (rows of `runs` with kind source_sync).
  /** Insert-or-adopt one immutable SourceSyncRun creation row. */
  beginSourceSyncRun(
    run: SourceSyncRun,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<BeginSourceSyncRunResult>;
  putSourceSyncRun(run: SourceSyncRun): Promise<SourceSyncRun>;
  getSourceSyncRun(id: string): Promise<SourceSyncRun | undefined>;
  /** Read the unique producing Run even after its Source and Snapshot retire. */
  findSourceSyncRunForSnapshot(
    workspaceId: string,
    sourceId: string,
    snapshotId: string,
  ): Promise<SourceSyncRun | undefined>;
  getSourceSyncAutoUpdateTargets(run: SourceSyncRun): Promise<readonly SourceSyncAutoUpdateTarget[]>;
  listSourceSyncRuns(sourceId: string): Promise<readonly SourceSyncRun[]>;
  putCompatibilityCheckRun(run: Run): Promise<Run>;
  beginCompatibilityCheckRun(
    run: Run,
    expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority,
  ): Promise<BeginCompatibilityCheckRunResult>;
  commitCompatibilityCheckRun(
    input: CommitCompatibilityCheckRunInput,
  ): Promise<CommitCompatibilityCheckRunResult>;
  getCompatibilityCheckRun(id: string): Promise<Run | undefined>;
  putBackupRun(run: Run): Promise<Run>;
  beginBackupRun(run: Run, expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority): Promise<BeginBackupRunResult>;
  commitBackupRun(input: CommitBackupRunInput): Promise<CommitBackupRunResult>;
  beginRestoreRun(run: Run, expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority): Promise<BeginRestoreRunResult>;
  getBackupRun(id: string): Promise<Run | undefined>;
  getStateRecoveryRun(id: string): Promise<Run | undefined>;
  listRunsByWorkspace(
    workspaceId: string,
    options?: { readonly limit?: number },
  ): Promise<readonly StoredRunRecord[]>;
  /** With `viewer`, rows the viewer may not see are excluded in the query (app-ownership/list-visibility.ts). */
  listRunsByWorkspacePage(
    workspaceId: string,
    options?: { readonly limit?: number; readonly after?: RunListPosition },
    viewer?: AppListViewer,
  ): Promise<StoredRunListPage>;
  /**
   * One Capsule's run rows in the Workspace listing's newest-first keyset
   * order. The owning Workspace is matched as well as the Capsule, and
   * `kinds` optionally narrows the rows to exact persisted run kinds.
   */
  listRunsByCapsulePage(
    capsuleId: string,
    options: CapsuleRunListOptions,
  ): Promise<StoredRunListPage>;
  /** Latest decisive mutation for runtime Interface safety, if one exists. */
  getCapsuleRuntimeSafety(
    capsuleId: string,
    options?: { readonly excludeRunId?: string },
  ): Promise<CapsuleRuntimeSafety | undefined>;
  /**
   * Internal scheduler safety net read: returns oldest-first dispatchable
   * non-terminal OpenTofu rows plus terminal provider-applied rows whose durable
   * billing finalization marker is still pending. This is intentionally not the
   * public newest-first run list, because repair must find very old work even
   * when it is far outside dashboard pagination.
   */
  listRecoverableOpenTofuRuns(
    options: RecoverableOpenTofuRunListOptions,
  ): Promise<readonly StoredRunRecord[]>;
  /**
   * One bounded, atomically advanced page of live Capsules (`active` or
   * `stale`) for the per-app scheduled sweep (stale auto-plan and drift
   * check). Backed by the `active_capsules` cursor lane.
   */
  listCapsulesForScheduledSweep(limit: number): Promise<readonly Capsule[]>;
  /**
   * Fair oldest-attempt-first retirement outbox scan. Kept separate from
   * ordinary queued execution so archived or late-listed Workspaces cannot
   * strand a terminal destroy cleanup intent.
   */
  listPendingRuntimeSecretRetirementRuns(
    options: {
      readonly staleBeforeMs: number;
      readonly limit?: number;
    },
  ): Promise<readonly ApplyRun[]>;
  /**
   * Whole-Run CAS claim for one pending retirement dispatch. A winner appends
   * value-free attempt evidence and rotates retry ordering before the external
   * scheduler is called; stale, completed, missing, and raced rows return false.
   */
  claimPendingRuntimeSecretRetirementDispatch(
    input: RuntimeSecretRetirementDispatchClaimInput,
  ): Promise<boolean>;

  // Artifact ledger rows (spec §30 artifacts). Artifact bytes live in object
  // storage; these rows keep non-secret run-scoped pointers for audit and
  // backup/export manifests.
  putArtifactRecord(record: ArtifactRecord): Promise<ArtifactRecord>;
  listArtifactRecordsForRun(runId: string): Promise<readonly ArtifactRecord[]>;

  // Workspace records (spec §4). The owner namespace Capsules live under.
  /** Low-level creation/fixture writer; ordinary metadata changes use replaceWorkspace. */
  putWorkspace(workspace: Workspace): Promise<Workspace>;
  /** Fresh Workspace + first owner in one boundary; existing rows never repaired. */
  createWorkspaceWithInitialOwner(workspace: Workspace, member: WorkspaceMember): Promise<Workspace | undefined>;
  /**
   * Low-level Workspace row deletion. Callers must enforce ownership and
   * emptiness (no Capsules, Sources, in-flight Runs, or usage evidence)
   * before calling. When supplied, the original management authority is
   * checked atomically with deletion. Returns false when the
   * Workspace row is already absent. Member, Run-history, and Activity rows
   * that reference the Workspace are left in place and become unreachable
   * through the Workspace-scoped routes (every route resolves the Workspace
   * first). No cloud-resource destroy is performed here or by any caller.
   */
  deleteWorkspace(id: string, expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority): Promise<boolean>;
  /**
   * Atomic empty-Workspace deletion. The emptiness check (no non-destroyed
   * Capsule, no Source, no in-flight Run, no usage evidence, no retained
   * backup record) and the row deletes share one storage boundary, so a
   * concurrent creation cannot slip between the check and the delete. Member
   * rows are removed in the same boundary (PII hygiene); Run-history and
   * Activity rows remain and become unreachable via Workspace-scoped routes.
   */
  deleteWorkspaceExclusive(input: DeleteWorkspaceExclusiveInput): Promise<DeleteWorkspaceExclusiveResult>;
  /** Atomic management admission and full observed-row CAS; false means stale metadata. */
  replaceWorkspace(input: WorkspaceReplacementInput): Promise<boolean>;
  replaceWorkspaceForAccount(input: WorkspaceAccountReplacementInput): Promise<boolean>;
  /** Read private management state; never part of public Workspace JSON. */
  getWorkspaceManagement(
    workspaceId: string,
  ): Promise<WorkspaceManagement | undefined>;
  /** Atomically CAS active -> draining, advancing the private epoch. */
  beginWorkspaceDraining(
    workspaceId: string,
    expected: WorkspaceManagementAuthority,
  ): Promise<BeginWorkspaceDrainingResult>;
  /** All-Workspace blocker check and draining -> frozen CAS in one storage boundary. */
  freezeWorkspaceManagementIfQuiescent(
    expected: FreezeWorkspaceManagementExpectation,
  ): Promise<FreezeWorkspaceManagementResult>;
  /**
   * Claims the one system-managed personal bootstrap slot for an owner.
   *
   * The operation is atomic at the durable store boundary. It returns an
   * already claimed Workspace, otherwise adopts the oldest owned personal
   * Workspace, otherwise inserts `candidate`. A conflicting candidate handle
   * or id returns `undefined`; ordinary personal Workspaces are never rejected
   * merely because the owner already has a bootstrap claim.
   */
  claimPersonalWorkspaceBootstrap(
    ownerUserId: string,
    candidate: Workspace,
    /** Insert atomically with a newly created candidate only; never repair an existing/adopted roster. */
    initialOwnerMember?: WorkspaceMember,
  ): Promise<Workspace | undefined>;
  getWorkspace(id: string): Promise<Workspace | undefined>;
  readWorkspaceMembership?(
    workspaceId: string,
    accountId: string,
  ): Promise<{ readonly workspace: Workspace; readonly member: WorkspaceMember } | undefined>;
  listWorkspacesByIds(ids: readonly string[]): Promise<readonly Workspace[]>;
  getWorkspaceByHandle(handle: string): Promise<Workspace | undefined>;
  listWorkspaces(): Promise<readonly Workspace[]>;
  /** Bounded keyset page over every durable Workspace in `(createdAt, id)` order. */
  listWorkspacesPage(params: PageParams): Promise<Page<Workspace>>;
  /**
   * Lists only the Workspaces directly owned by `ownerUserId` (spec §4), same
   * `(createdAt, id)` sort as `listWorkspaces`. Used by the dashboard session
   * `GET /api/v1/workspaces` to scope the read to the caller's spaces instead of
   * loading every tenant's Workspace and filtering in the route.
   */
  listWorkspacesByOwner(ownerUserId: string): Promise<readonly Workspace[]>;

  // Canonical Workspace membership ledger. The Workspace namespace owner is
  // persisted as an ordinary active owner member on Workspace creation.
  putWorkspaceMember(member: WorkspaceMember): Promise<WorkspaceMember>;
  /** Exact actor/target CAS and current role invariants under management admission. */
  mutateWorkspaceMember(input: WorkspaceMemberMutationInput): Promise<boolean>;
  /** Derived namespace-owner repair only; never a stopped-Workspace bypass. */
  repairWorkspaceOwnerMember(input: WorkspaceOwnerMemberRepairInput): Promise<boolean>;
  /** Immutable retained rows have no delete/relink API or Workspace-cascade ownership. */
  getWorkspaceBillingBindingIntent(workspaceId: string): Promise<StoredWorkspaceBillingBindingIntent | undefined>;
  getWorkspaceBillingBinding(workspaceId: string): Promise<WorkspaceBillingBinding | undefined>;
  /** Co-read the retained intent and acknowledgement in one storage snapshot. */
  readWorkspaceBillingBindingRecords?(workspaceId: string): Promise<{
    readonly intent?: StoredWorkspaceBillingBindingIntent;
    readonly binding?: WorkspaceBillingBinding;
  }>;
  prepareWorkspaceBillingBinding(intent: StoredWorkspaceBillingBindingIntent): Promise<WorkspaceBillingBindingMutationResult<StoredWorkspaceBillingBindingIntent>>;
  claimWorkspaceBillingBinding(input: WorkspaceBillingBindingClaimInput): Promise<WorkspaceBillingBindingMutationResult<WorkspaceBillingBinding>>;
  getWorkspaceMember(
    workspaceId: string,
    accountId: string,
  ): Promise<WorkspaceMember | undefined>;
  listWorkspaceMembers(
    workspaceId: string,
  ): Promise<readonly WorkspaceMember[]>;
  listWorkspaceMembersByAccount(
    accountId: string,
  ): Promise<readonly WorkspaceMember[]>;
  /**
   * Pages Workspaces through the canonical active WorkspaceMember ledger.
   * Filtering, ordering, and the page bound belong in the durable store so an
   * account with many archived Workspaces never becomes a caller-sized `IN`.
   */
  listWorkspacesForAccountPage(
    accountId: string,
    params: AccountWorkspaceListParams,
  ): Promise<AccountWorkspacePage>;

  // Workspace-owned Project records. Capsules reference one Project id.
  /** Low-level record seeding; normal creation uses createProjectRecord. */
  putProject(project: Project): Promise<Project>;
  createProjectRecord(input: ProjectCreationInput): Promise<ProjectCreationResult>;
  getProject(id: string): Promise<Project | undefined>;
  getProjectBySlug(
    workspaceId: string,
    slug: string,
  ): Promise<Project | undefined>;
  listProjectsByWorkspace(workspaceId: string): Promise<readonly Project[]>;

  // InstallConfig records. The legacy optional list enumerates every config
  // when `workspaceId` is absent; latency-sensitive reads must use the
  // explicit shared-only operation instead of filtering that global result.
  putInstallConfig(config: InstallConfig): Promise<InstallConfig>;
  /**
   * Insert-only creation for immutable derived InstallConfig rows. New
   * Workspace-owned rows require active management in the same atomic write;
   * existing ids are read-only observations, not permission to rebind a Capsule.
   */
  createInstallConfigIfAbsent(
    config: InstallConfig,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<boolean>;
  /**
   * Exact-row CAS for the sole mutable InstallConfig class: an unattached,
   * Workspace-neutral operator template. The replacement is rejected in the
   * same store statement when any Capsule references the id. Destroyed rows
   * intentionally count because they remain durable provenance.
   */
  replaceUnreferencedSharedInstallConfig(
    expected: InstallConfig,
    replacement: InstallConfig,
  ): Promise<boolean>;
  getInstallConfig(id: string): Promise<InstallConfig | undefined>;
  /** Internal-only original authority for unfinished sealed successor work. */
  getInstallConfigManagementAuthority(
    id: string,
  ): Promise<WorkspaceManagementAuthority | undefined>;
  getInstallConfigsByIds(
    ids: readonly string[],
  ): Promise<readonly InstallConfig[]>;
  listInstallConfigs(workspaceId?: string): Promise<readonly InstallConfig[]>;
  listSharedInstallConfigs(): Promise<readonly InstallConfig[]>;
  listInstallConfigsPage(
    workspaceId: string,
    params: PageParams,
  ): Promise<Page<InstallConfig>>;
  listSharedInstallConfigsPage(
    params: PageParams,
  ): Promise<Page<InstallConfig>>;

  // Capsule records (active UNIQUE(project_id, name, environment)).
  putCapsule(capsule: Capsule): Promise<Capsule>;
  /** Atomic create-only initial deployment-authority coordinator. */
  createCapsuleInitialAuthority(
    input: CapsuleInitialAuthorityInput,
  ): Promise<CapsuleInitialAuthorityResult>;
  /**
   * Resolves the private execution-authority epoch for one exact
   * Workspace/Capsule pair. Destroyed Capsules and mismatched pairs are absent.
   * Unsafe runtime phases are absent from the same store snapshot as the
   * Capsule read. The epoch is durable metadata and is never projected into
   * Capsule. Durable adapters must use one indexed database statement; callers
   * must not compose Capsule and Run reads themselves.
   */
  resolveCapsuleExecutionAuthority(
    workspaceId: string,
    capsuleId: string,
  ): Promise<CapsuleExecutionAuthority | undefined>;
  /**
   * Ordered batch form of {@link resolveCapsuleExecutionAuthority}. The result
   * at each index belongs to the input at the same index, including duplicate
   * pairs. Durable adapters resolve the whole batch in one database statement
   * so callers cannot observe a different runtime-safety snapshot per item.
   */
  resolveCapsuleExecutionAuthorities(
    inputs: readonly CapsuleExecutionAuthorityInput[],
  ): Promise<readonly (CapsuleExecutionAuthority | undefined)[]>;
  /** Exact persisted JSON snapshot; physical ownership metadata is read separately. */
  getCapsule(id: string): Promise<Capsule | undefined>;
  /**
   * Persisted artifact allocation root (`storage_root`). A row without one
   * (before ownership expansion) returns the legacy root built from the
   * Capsule's frozen `scopeRef`, never from its live Workspace id.
   */
  getCapsuleStorageRoot(id: string): Promise<string | undefined>;
  getCapsulesByIds(ids: readonly string[]): Promise<readonly Capsule[]>;
  getCapsuleByName(
    projectId: string,
    name: string,
    environment: string,
  ): Promise<Capsule | undefined>;
  listCapsules(workspaceId?: string): Promise<readonly Capsule[]>;
  /** Source-scoped legacy lane census; does not claim Source ownership. */
  listCapsulesForSource(workspaceId: string, sourceId: string): Promise<readonly Capsule[]>;
  /**
   * Internal scheduler read for the two-stage uninstall finalizer: Capsules in
   * `uninstalled` whose `uninstall.scheduledDestroyAt` is at or before `now`,
   * whose request is not blocked, and whose Workspace accepts management work,
   * least recently attempted first (or schedule time before any attempt),
   * then Capsule id, at most `limit` rows. Neither a blocked request nor a
   * draining Workspace may hold the head of the queue.
   */
  listDueCapsuleUninstalls(input: {
    readonly now: string;
    readonly limit: number;
  }): Promise<readonly Capsule[]>;
  /**
   * Keyset-paged Capsule listing (spec §30 list route). Pages by the
   * existing `(createdAt, id)` sort; returns at most `params.limit` (default /
   * cap {@link MAX_PAGE_LIMIT}) rows plus an opaque `nextCursor` when more exist.
   */
  listCapsulesPage(
    workspaceId: string,
    params: CapsuleListPageParams,
    viewer?: AppListViewer,
  ): Promise<Page<Capsule>>;
  getPublicHostReservation(
    hostname: string,
  ): Promise<PublicHostReservation | undefined>;
  releasePublicHostsForCapsule(capsuleId: string, now: string): Promise<void>;
  patchCapsule(
    id: string,
    patch: CapsulePatch,
    guard?: CapsuleStateVersionGuard,
  ): Promise<Capsule | undefined>;
  /** Exact-record CAS for lifecycle-owned transitions to `stale`. */
  markCapsuleStale(
    input: MarkCapsuleStaleCommand,
  ): Promise<MarkCapsuleStaleResult>;
  /** Exact Apply-cursor/epoch CAS for lifecycle-owned metadata. */
  updateCapsuleLifecycle(
    input: UpdateCapsuleLifecycleCommand,
  ): Promise<UpdateCapsuleLifecycleResult>;
  /** Atomically retires a never-applied Capsule and removes its binding slot. */
  commitCapsuleAbandonment(
    input: CommitCapsuleAbandonmentInput,
  ): Promise<CommitCapsuleAbandonmentResult>;
  /** Private epoch read that does not reinterpret current Run safety. */
  getCapsuleExecutionAuthorityEpoch(
    capsuleId: string,
  ): Promise<number | undefined>;
  /** Exact execution-authority CAS for immutable InstallConfig replacement. */
  rebindCapsuleInstallConfig(
    input: CapsuleInstallConfigRebindInput,
  ): Promise<CapsuleInstallConfigRebindResult>;

  /** Atomically commits terminal Run + StateVersion + optional Output + Capsule cursor. */
  commitRunState(input: CommitRunStateInput): Promise<CommitRunStateResult>;
  /** Operator-only state recovery. Does not dispatch or create an Output. */
  commitRecoveredState(input: CommitRecoveredStateInput): Promise<CommitRecoveredStateResult>;
  /** Internal recovery/test read; this is never projected through the public API. */
  getCapsuleInterfaceMaterializationIntent(
    id: string,
  ): Promise<CapsuleInterfaceMaterializationIntent | undefined>;
  /** Bounded newest-first read of the same ledger's Workspace dead letters. */
  listDeadLetteredCapsuleInterfaceMaterializationIntents(
    workspaceId: string,
    limit?: number,
  ): Promise<readonly CapsuleInterfaceMaterializationIntent[]>;
  /** The same dead-letter projection for one app, newest first. */
  listDeadLetteredCapsuleInterfaceMaterializationIntentsForCapsule(
    capsuleId: string,
    limit?: number,
  ): Promise<readonly CapsuleInterfaceMaterializationIntent[]>;
  /**
   * Atomically claims the globally oldest due/expired intent, or only the exact
   * `intentId` when supplied. Exact mode never falls through to another row.
   */
  claimCapsuleInterfaceMaterializationIntent(
    input: ClaimCapsuleInterfaceMaterializationIntentInput,
  ): Promise<CapsuleInterfaceMaterializationIntent | undefined>;
  /** Extends one still-live exact lease/cursor; never reacquires an expired row. */
  renewCapsuleInterfaceMaterializationIntentLease(
    input: RenewCapsuleInterfaceMaterializationIntentLeaseInput,
  ): Promise<RenewCapsuleInterfaceMaterializationIntentLeaseResult>;
  /** Lease-token CAS for retry or one durable terminal disposition. */
  settleCapsuleInterfaceMaterializationIntent(
    input: SettleCapsuleInterfaceMaterializationIntentInput,
  ): Promise<SettleCapsuleInterfaceMaterializationIntentResult>;
  /** Exact failure-snapshot + Capsule-state CAS that reopens the same row. */
  retryCapsuleInterfaceMaterializationIntent(
    input: RetryCapsuleInterfaceMaterializationIntentInput,
  ): Promise<RetryCapsuleInterfaceMaterializationIntentResult>;

  commitRestoredState(
    input: CommitRestoredStateInput,
  ): Promise<CommitRestoredStateResult>;

  // ProviderConnection records (public fields) + their sealed secret blobs. The blob is
  // stored in a separate namespace so the public ProviderConnection can be listed
  // without ever touching ciphertext.
  putConnection(connection: ProviderConnection): Promise<ProviderConnection>;
  /** Atomic create-only pair; a occupied Connection or blob identity returns false. */
  createConnectionRegistration(input: CreateConnectionRegistrationInput): Promise<boolean>;
  /** Atomic fixed-id create used by deploy-time credential reconciliation. */
  createConnectionIfAbsent(connection: ProviderConnection): Promise<boolean>;
  /**
   * Replaces one exact public Connection row. A concurrent mutation or removal
   * loses the compare-and-swap and returns false without writing.
   */
  replaceConnectionIfUnchanged(
    expected: ProviderConnection,
    replacement: ProviderConnection,
  ): Promise<boolean>;
  /** Monotonic expiry transition for one exact pending/verified snapshot. */
  markConnectionExpiredIfUnchanged(
    input: MarkConnectionExpiredIfUnchangedInput,
  ): Promise<boolean>;
  revokeConnectionIfUnchanged(input: RevokeConnectionIfUnchangedInput): Promise<boolean>;
  commitConnectionTestResult(input: CommitConnectionTestResultInput): Promise<boolean>;
  getConnection(id: string): Promise<ProviderConnection | undefined>;
  listConnections(workspaceId: string): Promise<readonly ProviderConnection[]>;
  /** Keyset-paged Workspace ProviderConnection listing (spec §30 connection list route). */
  listConnectionsPage(
    workspaceId: string,
    params: PageParams,
  ): Promise<Page<ProviderConnection>>;
  /**
   * Lists instance-wide `operator`-scoped Connections (no owning Workspace). Backs
   * the §30 operator-scope `GET /api/connections` listing for the unrestricted
   * bearer when `?workspaceId` is omitted.
   */
  listOperatorConnections(): Promise<readonly ProviderConnection[]>;
  /**
   * Non-operator Connections owned by one account, including personal ones
   * without a Workspace. Optional: only the in-memory store implements it;
   * durable compositions read owners through the account resource reader.
   */
  listOwnedConnections?(ownerAccountId: string): Promise<readonly ProviderConnection[]>;
  deleteConnection(id: string): Promise<boolean>;

  putSecretBlob(blob: StoredSecretBlob): Promise<StoredSecretBlob>;
  /** Atomic sealed-material create; an existing opaque owner reference wins. */
  createSecretBlobIfAbsent(blob: StoredSecretBlob): Promise<boolean>;
  /**
   * Atomic sealed-material replace. The row is swapped only while it is still
   * exactly `expected`, so a re-seal never passes through a moment with no
   * material and never overwrites a concurrent writer. `false` means the row
   * moved or is gone; the caller re-reads it instead of retrying blindly. The
   * replacement must keep `expected`'s row id and opaque owner reference.
   */
  replaceSecretBlobIfCurrent(
    expected: StoredSecretBlob,
    replacement: StoredSecretBlob,
  ): Promise<boolean>;
  getSecretBlob(connectionId: string): Promise<StoredSecretBlob | undefined>;
  deleteSecretBlob(connectionId: string): Promise<boolean>;

  // Source records (public fields + internal hook-secret hash / lastSeenCommit /
  // autoSync). The hook secret plaintext is NEVER stored.
  /** Low-level record seeding; configuration uses the guarded CAS below and sync uses its leased commit. */
  putSource(source: StoredSource): Promise<StoredSource>;
  writeSourceConfiguration(
    input: SourceConfigurationWriteInput,
  ): Promise<SourceConfigurationWriteResult>;
  rotateSourceHookSecret(input: SourceHookSecretRotationInput): Promise<SourceHookSecretRotationResult>;
  getSource(id: string): Promise<StoredSource | undefined>;
  listSources(workspaceId?: string): Promise<readonly StoredSource[]>;
  /** Fair scheduler batch: least recently attempted active autoSync sources first. */
  listAutoSyncSourcesDue(limit: number): Promise<readonly StoredSource[]>;
  /** Keyset-paged Source listing for a Workspace (spec §30 source list route). */
  listSourcesPage(
    workspaceId: string,
    params: PageParams,
    viewer?: AppListViewer,
  ): Promise<Page<StoredSource>>;
  /** Bounded keyset page across every Workspace for scheduled polling. */
  listAllSourcesPage(params: PageParams): Promise<Page<StoredSource>>;
  deleteSource(id: string, expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority): Promise<boolean>;
  /**
   * Atomic pristine, unowned Source deletion with value-free `source.deleted` Activity.
   * The reference/in-flight checks, the row delete, and the Activity insert
   * share one storage boundary (transaction / D1 batch), so a concurrent
   * Capsule/Run creation cannot slip between the check and the delete and a
   * lost Activity cannot follow a committed delete.
   */
  deleteSourceWithActivity(input: DeleteSourceWithActivityInput): Promise<DeleteSourceWithActivityResult>;
  retireSource(input: RetireSourceInput): Promise<RetireSourceResult>;
  /** Bounded existence probes; never materialize Source or Workspace history. */
  sourceLifecycleBlockers(sourceId: string, workspaceId: string): Promise<readonly string[]>;

  // SourceSnapshot records (immutable archive snapshots).
  putSourceSnapshot(snapshot: SourceSnapshot): Promise<SourceSnapshot>;
  getSourceSnapshot(id: string): Promise<SourceSnapshot | undefined>;
  listSourceSnapshots(sourceId: string): Promise<readonly SourceSnapshot[]>;
  /** True when any retained SourceSnapshot still references these archive bytes. */
  hasSourceSnapshotArchiveReference(archiveRef: string, sourceId?: string): Promise<boolean>;
  /** Historical cross-Source archive reuse must not let retirement delete foreign bytes. */
  hasForeignSourceArchiveReference(archiveRef: string, sourceId: string): Promise<boolean>;
  /** Bounded, keyset-ordered retirement work and a complete row census. */
  listSourceRetirementArchiveRefsPage(sourceId: string, after: string | undefined, limit: number, prefix: string): Promise<{
    readonly archiveRefs: readonly string[];
    readonly hasMore: boolean;
    readonly snapshotCount: number;
    readonly sourceSyncRunCount: number;
  }>;
  /** Full-scope set preflight before any archive page is physically deleted. */
  sourceRetirementArchiveBlocker(sourceId: string, prefix: string): Promise<"outside_scope" | "foreign_reference" | undefined>;
  /** Latest immutable observation for one exact Source lane, bounded to one row. */
  getLatestSourceSnapshotForLane(input: {
    readonly sourceId: string;
    readonly workspaceId: string;
    readonly url: string;
    readonly ref: string;
    readonly path: string;
  }): Promise<SourceSnapshot | undefined>;
  /**
   * Lists SourceSnapshots for a batch of Source ids in ONE query (used by the
   * control-backup bundle to replace a per-Source round-trip). SourceSnapshots
   * have no `space_id` column, so this batches by the already-loaded id list
   * rather than space-scoping. An empty `sourceIds` yields an empty result. Order is not
   * contractual — callers re-group/sort per Source.
   */
  listSourceSnapshotsBySourceIds(
    sourceIds: readonly string[],
  ): Promise<readonly SourceSnapshot[]>;
  /**
   * Keyset-paged SourceSnapshot listing for a Source (spec §30 pagination). The
   * keyset column is `fetchedAt` (not `createdAt`); the opaque cursor carries it
   * in the `createdAt` slot.
   */
  listSourceSnapshotsPage(
    sourceId: string,
    params: PageParams,
  ): Promise<Page<SourceSnapshot>>;

  // CapsuleCompatibilityReport records (spec §12 / §27).
  putCapsuleCompatibilityReport(
    report: CapsuleCompatibilityReport,
  ): Promise<CapsuleCompatibilityReport>;
  getCapsuleCompatibilityReport(
    id: string,
  ): Promise<CapsuleCompatibilityReport | undefined>;
  getLatestCapsuleCompatibilityReportForSourceSnapshot(
    sourceSnapshotId: string,
    options?: {
      readonly sourceId?: string;
      readonly capsuleId?: string;
    },
  ): Promise<CapsuleCompatibilityReport | undefined>;

  // Provider Binding records, one row per (capsule, environment). Creation and
  // replacement are intentionally available only through the atomic initial
  // authority and deployment-intent rebind operations above. A standalone
  // writer would be a second configuration authority.
  getProviderBindingSetByCapsule(
    capsuleId: string,
    environment: string,
  ): Promise<ProviderBindingSet | undefined>;

  // StateVersion records (spec §20). Immutable per-(Capsule, environment,
  // generation) metadata recorded after a successful apply/destroy state
  // persist. The encrypted state bytes live in the state store; only the metadata
  // enters the ledger.
  putStateVersion(snapshot: StateVersion): Promise<StateVersion>;
  getStateVersion(id: string): Promise<StateVersion | undefined>;
  /**
   * Resolves StateVersions by id without per-id store round-trips. Results
   * preserve caller order and duplicates while omitting missing ids.
   */
  getStateVersionsByIds(
    ids: readonly string[],
  ): Promise<readonly StateVersion[]>;
  getLatestStateVersion(
    capsuleId: string,
    environment: string,
  ): Promise<StateVersion | undefined>;
  listStateVersions(
    capsuleId: string,
    environment: string,
  ): Promise<readonly StateVersion[]>;
  listStateVersionsPage(
    capsuleId: string,
    environment: string,
    params: PageParams,
  ): Promise<Page<StateVersion>>;
  /**
   * Lists all StateVersions for a Workspace in one query. SQL adapters may use
   * a legacy physical `space_id` column internally. Spans all environments;
   * callers that need per-(Capsule, environment) grouping/order re-group.
   */
  listStateVersionsByWorkspace(
    workspaceId: string,
  ): Promise<readonly StateVersion[]>;

  /** Read-only compatibility check for legacy installation_dependencies rows. */
  hasRetiredDependenciesForConsumer(consumerCapsuleId: string): Promise<boolean>;

  // Output records (spec §16 / §27 output_snapshots). Recorded after a
  // successful apply: bounded Workspace-local outputs + the separately
  // allowlisted publicOutputs + digest; the raw envelope stays an encrypted
  // artifact-store object (rawArtifactRef).
  putOutput(snapshot: Output): Promise<Output>;
  getOutput(id: string): Promise<Output | undefined>;
  getLatestOutput(capsuleId: string): Promise<Output | undefined>;
  listOutputs(capsuleId: string): Promise<readonly Output[]>;
  /**
   * Lists all Outputs for a Workspace in one query. SQL adapters may use a
   * legacy physical `space_id` column internally. Order is not contractual;
   * callers that need per-Capsule grouping/order re-group.
   */
  listOutputsByWorkspace(workspaceId: string): Promise<readonly Output[]>;

  // RunGroup records (spec §19 / §24 / §27 run_groups). Groups independent Runs
  // for a Workspace update or drift check.
  putRunGroup(group: RunGroup): Promise<RunGroup>;
  getRunGroup(id: string): Promise<RunGroup | undefined>;
  listRunGroups(workspaceId: string): Promise<readonly RunGroup[]>;

  // Activity audit-trail records (spec §27 audit_events / §34 Activity). The
  // Workspace-scoped audit ledger surfaced in the dashboard Activity view. Listing
  // orders newest first (createdAt desc, id desc) and defaults to 100 rows.
  putActivityEvent(event: ActivityEvent): Promise<ActivityEvent>;
  /** Exact immutable audit-row read for authority-fenced recovery replay. */
  getActivityEvent(id: string): Promise<ActivityEvent | undefined>;
  listActivityEvents(
    workspaceId: string,
    options?: { readonly limit?: number },
  ): Promise<readonly ActivityEvent[]>;
  /**
   * Bounded newest-first Activity projection across authorized Workspaces.
   * At most 12 ids keeps the D1 statement below its 100-variable limit.
   */
  listActivityEventsForWorkspaces(
    workspaceIds: readonly string[],
    options?: { readonly limit?: number },
  ): Promise<readonly ActivityEvent[]>;
  /**
   * Newest-first keyset page for one target inside the shared Activity ledger.
   * Resource Shape exposes this filtered projection as Resource events.
   */
  listActivityEventsForTargetPage(
    workspaceId: string,
    targetType: string,
    targetId: string,
    params: PageParams,
  ): Promise<Page<ActivityEvent>>;
  /**
   * Oldest-first keyset page over the whole Activity ledger for the
   * notification dispatcher: rows strictly after `after`, with
   * `createdAt <= untilCreatedAt`, ordered by `(createdAt, id)` with bytewise
   * id order (the scheduled-sweep cursor order). The SQL stores bound
   * `createdAt >= after.createdAt` explicitly so a `(created_at, id)` index
   * can range-scan; the ledger has no such index yet (TASK-0118 9.6).
   */
  listActivityEventsAfter(
    input: ActivityLedgerPageInput,
  ): Promise<readonly ActivityEvent[]>;
  /**
   * Newest-first keyset page across at most 12 internal Activity partitions
   * (the frozen namespaces the caller's apps record into). The caller filters
   * the page to the apps it may view; this read grants nothing.
   */
  listActivityEventsForWorkspacesPage(
    workspaceIds: readonly string[],
    params: PageParams,
  ): Promise<Page<ActivityEvent>>;

  // Credential mint audit rows (spec invariant 17). Values are never persisted;
  // this ledger records only run/Workspace/Capsule/connection/phase metadata.
  putCredentialMintEvent(
    event: CredentialMintEvent,
  ): Promise<CredentialMintEvent>;
  listCredentialMintEventsForRun(
    runId: string,
  ): Promise<readonly CredentialMintEvent[]>;

  // Security findings (§26 / §30). Values are non-secret security metadata
  // emitted by Capsule Gate, plan policy, and later scanners.
  putSecurityFinding(finding: SecurityFinding): Promise<SecurityFinding>;
  listSecurityFindings(
    workspaceId: string,
    options?: { readonly runId?: string; readonly limit?: number },
  ): Promise<readonly SecurityFinding[]>;

  // Provider-neutral OSS showback ledger. Commercial plans, subscriptions,
  // balances, reservations, payment-provider records, and settlement live in
  // the host extension and never enter this store.
  /** Canonical physical owner/epoch for billing; undefined on legacy schemas. */
  getAppBillingOwnership(capsuleId: string): Promise<Pick<Capsule, "ownerAccountId" | "ownershipEpoch"> | undefined>;
  /**
   * Independent-meter payer history: the physical owner tuple, the creation
   * time of a pending transfer that is draining the app (if any), and the
   * accepted transfers walked back from
   * the current owner to one row past the first acceptance at or before `at`
   * (at most APP_OWNERSHIP_HISTORY_MAX_TRANSFERS rows), read as one
   * consistent snapshot. Undefined when the owner is not yet backfilled or
   * the v77 columns / transfer ledger are unavailable. Callers validate it
   * with `appPayerAtEventTime`.
   */
  getAppOwnershipHistory(capsuleId: string, at: string): Promise<AppOwnershipHistory | undefined>;
  putUsageEvent(event: UsageEvent): Promise<UsageEvent>;
  listUsageEvents(workspaceId: string): Promise<readonly UsageEvent[]>;
  getCapsuleUsageTotals(capsuleId: string): Promise<CapsuleUsageTotals>;
  /** Keyset-paged usage-event listing for a Workspace (spec §30 pagination). */
  listUsageEventsPage(
    workspaceId: string,
    params: PageParams,
    viewer?: AppListViewer,
  ): Promise<Page<UsageEvent>>;
  /** Payer-only history. Rows are never inferred from a Workspace owner. */
  listUsageEventsForPayerPage(
    payerAccountId: string,
    params: PageParams,
  ): Promise<Page<UsageEvent>>;

  // Control-backup ledger pointers. One row per sealed control-backup bundle
  // written to artifact storage. The bundle bytes
  // live in artifact storage; only the pointer (ref / digest / sizeBytes)
  // enters the ledger. Listing orders newest first (createdAt desc, id desc).
  putBackupRecord(record: BackupRecord): Promise<BackupRecord>;
  getBackupRecord(id: string): Promise<BackupRecord | undefined>;
  listBackupRecords(workspaceId: string): Promise<readonly BackupRecord[]>;
  /**
   * Keyset-paged control-backup listing for a Workspace (spec §30 pagination).
   * Ordered newest-first (createdAt DESC, id DESC), so the keyset descends.
   */
  listBackupRecordsPage(
    workspaceId: string,
    params: PageParams,
    viewer?: AppListViewer,
  ): Promise<Page<BackupRecord>>;
  /**
   * Newest-first keyset page of the backups taken of one app (`capsuleId`
   * recorded on the backup). Workspace-wide backups name no app and are not
   * listed here; the caller has already decided the app.
   */
  listBackupRecordsPageForCapsule(
    capsuleId: string,
    params: PageParams,
  ): Promise<Page<BackupRecord>>;
}

export interface CapsuleExecutionAuthority {
  readonly workspaceId: string;
  readonly capsuleId: string;
  readonly executionAuthorityEpoch: number;
}

export interface CapsuleExecutionAuthorityInput {
  readonly workspaceId: string;
  readonly capsuleId: string;
}

export interface CapsuleExecutionAuthorityResolver {
  resolveExact(
    input: CapsuleExecutionAuthorityInput,
  ): Promise<CapsuleExecutionAuthority | undefined>;
  resolveExactMany(
    inputs: readonly CapsuleExecutionAuthorityInput[],
  ): Promise<readonly (CapsuleExecutionAuthority | undefined)[]>;
}

/**
 * Provider-neutral exact runtime-authority seam.
 *
 * The durable epoch changes when execution authority is irreversibly replaced:
 * Capsule retirement and an explicit immutable InstallConfig re-adoption both
 * invalidate every previously reviewed Plan. Derived runtime safety is a
 * reversible suspension: unsafe phases return no authority without consuming a
 * new epoch. Each store adapter resolves the Capsule row and its latest
 * runtime-safety candidate at one linearization point; the outer adapter never
 * composes separate reads.
 */
export function createCapsuleExecutionAuthorityResolver(
  store: Pick<
    OpenTofuControlStore,
    "resolveCapsuleExecutionAuthority" | "resolveCapsuleExecutionAuthorities"
  >,
): CapsuleExecutionAuthorityResolver {
  return {
    resolveExact(input) {
      return store.resolveCapsuleExecutionAuthority(
        input.workspaceId,
        input.capsuleId,
      );
    },
    resolveExactMany(inputs) {
      return store.resolveCapsuleExecutionAuthorities(inputs);
    },
  };
}

/**
 * Read-coerces a persisted PlanRun / ApplyRun's `status` to the unified
 * {@link RunStatus} (RunStatus unify, S2). A row written before the `blocked` →
 * `failed` collapse stored `status: "blocked"`; this maps it to `failed` on read
 * so old rows read back in the new model. Undefined passes through.
 */
function coerceRunRowStatus<R extends PlanRun | ApplyRun>(
  run: R | undefined,
): R | undefined {
  if (!run || run.status !== ("blocked" as unknown as R["status"])) return run;
  return { ...run, status: coerceRunStatus(run.status) } as R;
}

export class InMemoryOpenTofuControlStore implements OpenTofuControlStore {
  readonly persistence = "ephemeral" as const;
  /**
   * Nothing is created or migrated on access (there is no schema). Read-only
   * operator tools require `predeployed` from any store they are given.
   */
  get schemaMode(): "predeployed" {
    return "predeployed";
  }
  readonly #runnerProfiles = new Map<string, RunnerProfile>();
  /** Single in-memory Run ledger; typed methods below are filtered views. */
  readonly #runs = new Map<string, StoredRunRecord>();
  readonly #planRunInputs = new Map<string, PlanRunInputs>();
  /**
   * Per-run lease fence tokens. `leaseToken` is NOT a field of the public
   * PlanRun / ApplyRun JSON (it rides only the indexed `runs.lease_token`
   * column in the SQL / D1 backends), so the in-memory store keeps it in a
   * side map keyed by run id to mirror the same fence semantics in
   * {@link transitionRun}.
   */
  readonly #runLeases = new Map<string, string>();

  /** Private authority read for the in-memory credential issuance fence. */
  getRunLeaseToken(runId: string): string | undefined {
    return this.#runLeases.get(runId);
  }
  // The `workspaces` lane row still exists in both durable schemas, but no
  // sweep reads it any more (TASK-0118 9.1); stage 9.6 deletes the row.
  readonly #scheduledSweepCursors = new Map<
    "active_capsules" | "recoverable_runs",
    { readonly cursor: ScheduledSweepCursorPosition; readonly upper: ScheduledSweepCursorPosition }
  >();
  readonly #workspaces = new Map<string, Workspace>();
  readonly #workspaceManagement = new Map<string, WorkspaceManagement>();
  #gitInstallPlanStore: InMemoryGitInstallPlanStore | undefined;
  readonly #personalWorkspaceBootstrapIds = new Map<string, string>();
  readonly #workspaceMembers = new Map<string, WorkspaceMember>();
  readonly #capsuleMembers = new Map<string, CapsuleMember>();
  readonly #workspaceBillingIntents = new Map<string, StoredWorkspaceBillingBindingIntent>();
  readonly #workspaceBillingBindings = new Map<string, WorkspaceBillingBinding>();
  readonly #financialSource = new MemoryWorkspaceFinancialSource();
  readonly #identityOperations = new Map<string, StoredIdentityReconciliationOperation>();
  readonly #identityEvents = new Map<string, IdentityReconciliationEvent>();
  #identityPrincipalStore?: { retainedPrincipalReferences(accountIds: readonly string[]): ControlIdentityInventory["principalReferences"] };
  readonly #projects = new Map<string, Project>();
  readonly #installConfigs = new Map<string, InstallConfig>();
  readonly #capsules = new Map<string, Capsule>();
  readonly #capsuleOwnership = new Map<string, CapsuleOwnership>();
  readonly #capsuleOwnershipTransfers = new Map<string, CapsuleOwnershipTransferRow>();
  readonly #capsuleExecutionAuthorityEpochs = new Map<string, number>();
  readonly #publicHostReservations = new Map<string, PublicHostReservation>();
  readonly #connections = new Map<string, ProviderConnection>();
  readonly #secretBlobs = new Map<string, StoredSecretBlob>();
  readonly #sources = new Map<string, StoredSource>();
  readonly #sourceSnapshots = new Map<string, SourceSnapshot>();
  readonly #capsuleCompatibilityReports = new Map<
    string,
    CapsuleCompatibilityReport
  >();
  readonly #providerBindingSets = new Map<string, ProviderBindingSet>();
  readonly #stateVersions = new Map<string, StateVersion>();
  readonly #legacyDependencyConsumers = new Set<string>();
  readonly #outputs = new Map<string, Output>();
  readonly #capsuleInterfaceMaterializationIntents = new Map<
    string,
    CapsuleInterfaceMaterializationIntent
  >();
  readonly #runGroups = new Map<string, RunGroup>();
  readonly #activityEvents = new Map<string, ActivityEvent>();
  readonly #credentialMintEvents = new Map<string, CredentialMintEvent>();
  readonly #securityFindings = new Map<string, SecurityFinding>();
  readonly #usageEvents = new Map<string, UsageEvent>();
  readonly #backupRecords = new Map<string, BackupRecord>();
  readonly #artifactRecords = new Map<string, ArtifactRecord>();

  /** Test fixture input for retained legacy rows; this is not a store write port. */
  constructor(options: {
    readonly legacyDependencyConsumerCapsuleIds?: readonly string[];
  } = {}) {
    maybeWarnInMemoryStore("InMemoryOpenTofuControlStore");
    for (const capsuleId of options.legacyDependencyConsumerCapsuleIds ?? []) {
      this.#legacyDependencyConsumers.add(capsuleId);
    }
  }

  #financialDetach<T>(value:T):T {
    const result=structuredClone(value);
    const freeze=(entry:unknown):void=>{if(entry && typeof entry==="object"){for(const value of Object.values(entry))freeze(value);Object.freeze(entry);}};
    freeze(result);return result;
  }
  #financialPutWorkspace(id:string,workspace:Workspace):void {
    this.#financialSource.record(id,"workspace-update",this.#workspaces.get(id),workspace);
    this.#workspaces.set(id,this.#financialSource.heads.has(id)?this.#financialDetach(workspace):workspace);
  }
  #financialPutMember(key:string,member:WorkspaceMember):void {
    const before=this.#workspaceMembers.get(key);
    this.#financialSource.record(member.workspaceId,before?"member-update":"member-insert",before,member);
    this.#workspaceMembers.set(key,this.#financialSource.heads.has(member.workspaceId)?this.#financialDetach(member):member);
  }
  #financialPutManagement(id:string,management:WorkspaceManagement):void {
    const before=this.#workspaceManagement.get(id);
    if(before)this.#financialSource.record(id,"management-update",before,management,management.managementState);
    this.#workspaceManagement.set(id,structuredClone(management));
  }
  #financialDeleteWorkspace(id:string):boolean {
    const before=this.#workspaces.get(id);
    if(before)this.#financialSource.record(id,"workspace-delete",before,undefined);
    return this.#workspaces.delete(id);
  }
  #financialDeleteMember(key:string):boolean {
    const before=this.#workspaceMembers.get(key);
    if(before)this.#financialSource.record(before.workspaceId,"member-delete",before,undefined);
    return this.#workspaceMembers.delete(key);
  }
  #financialCandidate(workspaceId:string):WorkspaceFinancialEnrollmentCandidate|undefined {
    const workspace=this.#workspaces.get(workspaceId),management=this.#workspaceManagement.get(workspaceId),binding=this.#workspaceBillingBindings.get(workspaceId);
    if(!workspace||!management||!binding)return undefined;
    const members=[...this.#workspaceMembers.values()].filter(m=>m.workspaceId===workspaceId).sort((a,b)=>a.createdAt.localeCompare(b.createdAt)||a.id.localeCompare(b.id));
    return structuredClone({workspace,management,binding,members});
  }
  async prepareWorkspaceFinancialEnrollment(workspaceId:string){
    const candidate=this.#financialCandidate(workspaceId);
    return candidate&&candidate.members.length<=64&&candidate.management.managementState==="active"&&!candidate.workspace.archivedAt?candidate:undefined;
  }
  async enrollWorkspaceFinancialSource(input:{original:WorkspaceFinancialEnrollmentCandidate;registration:WorkspaceFinancialRegistration;enrolledAt:string}){
    input=structuredClone(input);
    const head=this.#financialSource.enroll(this.#financialCandidate(input.original.workspace.id),input);
    if(head){
      // Prevent retained caller references from mutating enrolled authority
      // without passing the actual source mutation hooks.
      const id=head.workspaceId,w=this.#workspaces.get(id);
      if(w)this.#workspaces.set(id,this.#financialDetach(w));
      for(const [key,m]of this.#workspaceMembers)if(m.workspaceId===id)this.#workspaceMembers.set(key,this.#financialDetach(m));
    }
    return head;
  }
  async getWorkspaceFinancialSourceHead(workspaceId:string){return structuredClone(this.#financialSource.heads.get(workspaceId));}
  async readWorkspaceFinancialEnrollmentOriginal(input:WorkspaceFinancialEnrollmentOriginalQuery){
    return this.#financialSource.readOriginal(input);
  }
  async captureWorkspaceFinancialSourceSnapshot(input:{workspaceId:string;actorAccountId:string}){
    return this.#financialSource.snapshot(this.#financialCandidate(input.workspaceId),input.actorAccountId);
  }
  async listWorkspaceFinancialRawEvents(input:{workspaceId:string;afterSequence:number;limit:number}){
    workspaceFinancialPage(input);
    return structuredClone([...this.#financialSource.events.values()].filter(e=>e.workspaceId===input.workspaceId&&e.permissionSequence>input.afterSequence)
      .sort((a,b)=>a.permissionSequence-b.permissionSequence).slice(0,input.limit));
  }
  async getWorkspaceFinancialMaterialization(eventRef:string){return structuredClone(this.#financialSource.materializations.get(eventRef));}
  async materializeWorkspaceFinancialEvent(input:WorkspaceFinancialMaterializationInput){return this.#financialSource.materialize(input);}
  async recordWorkspaceFinancialReceipt(input:WorkspaceFinancialReceipt){return this.#financialSource.receipt(input);}
  async listWorkspaceFinancialPendingEvents(input:{workspaceId:string;receiverRef:string;afterSequence:number;limit:number}){
    workspaceFinancialPage(input);
    return structuredClone([...this.#financialSource.materializations.values()].filter(m=>this.#financialSource.events.get(m.eventRef)?.workspaceId===input.workspaceId&&
      m.permissionSequence>input.afterSequence&&!this.#financialSource.hasReceipt(m.eventRef,input.receiverRef))
      .sort((a,b)=>a.permissionSequence-b.permissionSequence).slice(0,input.limit));
  }

  /** Pin the actual co-located InterfaceBinding store, never an empty census. */
  attachIdentityReconciliationPrincipalStore(store: { retainedPrincipalReferences(accountIds: readonly string[]): ControlIdentityInventory["principalReferences"] }): void {
    if (this.#identityPrincipalStore && this.#identityPrincipalStore !== store) throw new TypeError("Identity reconciliation cannot replace its paired Principal store");
    this.#identityPrincipalStore = store;
  }

  #identityInventory(accountIds: readonly string[]): ControlIdentityInventory {
    if (!this.#identityPrincipalStore) throw new TypeError("Identity reconciliation requires the actual retained Principal inventory");
    const roots = new Set(accountIds);
    if (roots.size < 1 || roots.size > 2 || [...roots].some((id) => !id)) throw new TypeError("Identity inventory requires one or two original roots");
    const rootMembers = [...this.#workspaceMembers.values()].filter((row) => roots.has(row.accountId));
    const referenced = new Set(rootMembers.map((row) => row.workspaceId));
    const workspaces = [...this.#workspaces.values()].filter((row) => roots.has(row.ownerUserId) || referenced.has(row.id));
    const contextIds = new Set([...referenced, ...workspaces.map((row) => row.id)]);
    const members = [...this.#workspaceMembers.values()].filter((row) => roots.has(row.accountId) || contextIds.has(row.workspaceId));
    const bindings = [...this.#workspaceBillingBindings.values()].filter((row) => contextIds.has(row.workspaceId));
    const principalReferences = this.#identityPrincipalStore.retainedPrincipalReferences([...roots]);
    return normalizeIdentityInventory(structuredClone({
      accountIds: [...roots],
      workspaces: workspaces.slice(0, IDENTITY_INVENTORY_LIMIT).map((workspace) => ({ workspace,
        management: this.#workspaceManagement.get(workspace.id)!,
        ...([...this.#personalWorkspaceBootstrapIds].find(([, id]) => id === workspace.id)?.[0]
          ? { bootstrapOwnerId: [...this.#personalWorkspaceBootstrapIds].find(([, id]) => id === workspace.id)![0] } : {}),
      })),
      members: members.slice(0, IDENTITY_INVENTORY_LIMIT), bindings: bindings.slice(0, IDENTITY_INVENTORY_LIMIT),
      principalReferences: principalReferences.slice(0, IDENTITY_INVENTORY_LIMIT),
      overflow: [members, workspaces, bindings, principalReferences].some((rows) => rows.length > IDENTITY_INVENTORY_LIMIT),
    }));
  }

  async captureIdentityReconciliationInventory(accountIds: readonly string[]): Promise<ControlIdentityInventory> {
    return Promise.resolve(this.#identityInventory(accountIds));
  }

  getIdentityReconciliationOperation(operationId: string): Promise<StoredIdentityReconciliationOperation | undefined> {
    const record = this.#identityOperations.get(operationId);
    return Promise.resolve(record ? structuredClone(record) : undefined);
  }

  listIdentityReconciliationEvents(operationId: string): Promise<readonly IdentityReconciliationEvent[]> {
    return Promise.resolve([...this.#identityEvents.values()].filter((row) => row.operationId === operationId).sort((a, b) => a.revision - b.revision).map((row) => structuredClone(row)));
  }

  async commitIdentityReconciliation(input: CommitIdentityReconciliationInput): Promise<boolean> {
    const candidate = structuredClone(input);
    validateIdentityCommit(candidate);
    const { next, expected, event, expectedInventory, memberChange } = candidate;
    // No await: actual roster, slots, pins, Principal references and the complete
    // predicate census are checked in the same section as all three writes.
    if (!identityInventoryMatches(this.#identityInventory(expectedInventory.accountIds), expectedInventory) ||
      stableStringify(this.#identityOperations.get(next.operationId)) !== stableStringify(expected)) return Promise.resolve(false);
    const eventKey = `${event.operationId}:${event.revision}`;
    if (this.#identityEvents.has(eventKey) || [...this.#identityEvents.values()].some((row) => row.mutationId === event.mutationId) ||
      [...this.#identityOperations.values()].some((row) => row.mutationId === next.mutationId)) throw new TypeError("Identity reconciliation event or mutation already exists");
    if (memberChange) {
      const key = workspaceMemberKey(memberChange.after.workspaceId, memberChange.after.accountId);
      if (stableStringify(this.#workspaceMembers.get(key)) !== stableStringify(memberChange.before)) return Promise.resolve(false);
      if ([...this.#workspaceMembers.values()].some((row) => row.id === memberChange.after.id && (row.workspaceId !== memberChange.after.workspaceId || row.accountId !== memberChange.after.accountId))) throw new TypeError("Identity reconciliation member identity collision");
      this.#financialPutMember(key, structuredClone(memberChange.after));
    }
    this.#identityOperations.set(next.operationId, next);
    this.#identityEvents.set(eventKey, event);
    return Promise.resolve(true);
  }

  isNeverAppliedCapsule(capsuleId: string): boolean {
    const capsule = this.#capsules.get(capsuleId);
    return capsule !== undefined && capsule.status !== "destroyed" &&
      capsule.currentStateGeneration === 0 &&
      capsule.currentStateVersionId === undefined;
  }

  /** Named composition pairing; no async observer or generic blocker callback. */
  attachGitInstallPlanStore(store: InMemoryGitInstallPlanStore): void {
    if (!store.usesWorkspaceManagementAdmissionValidator(this)) {
      throw new TypeError("Workspace freeze requires Git and control stores with the same admission validator");
    }
    if (this.#gitInstallPlanStore !== undefined && this.#gitInstallPlanStore !== store) {
      throw new TypeError("Workspace freeze cannot replace its paired Git store");
    }
    this.#gitInstallPlanStore = store;
  }

  /**
   * Synchronous half of the in-memory Interface authority transaction. The
   * Interface adapter invokes this immediately before mutating its own Map, so
   * no task boundary exists between the durable-fence check and the write.
   */
  isCapsuleInterfaceMaterializationWriteAuthorityCurrent(
    authority: InterfaceMaterializationWriteAuthority,
    checkedAt: string,
  ): boolean {
    const intent = this.#capsuleInterfaceMaterializationIntents.get(
      authority.intentId,
    );
    const capsule = this.#capsules.get(authority.capsuleId);
    return Boolean(
      intent &&
        capsule &&
        intent.status === "pending" &&
        intent.leaseToken === authority.leaseToken &&
        intent.nextItemIndex === authority.expectedNextItemIndex &&
        intent.leaseExpiresAt !== undefined &&
        Date.parse(intent.leaseExpiresAt) > Date.parse(checkedAt) &&
        intent.workspaceId === authority.workspaceId &&
        intent.capsuleId === authority.capsuleId &&
        intent.installConfigId === authority.installConfigId &&
        intent.stateVersionId === authority.stateVersionId &&
        intent.outputId === authority.outputId &&
        intent.stateGeneration === authority.stateGeneration &&
        capsule.workspaceId === authority.workspaceId &&
        capsule.id === authority.capsuleId &&
        capsule.installConfigId === authority.installConfigId &&
        capsule.status !== "destroyed" &&
        capsule.currentStateVersionId === authority.stateVersionId &&
        capsule.currentOutputId === authority.outputId &&
        capsule.currentStateGeneration === authority.stateGeneration,
    );
  }

  putRunnerProfile(profile: RunnerProfile): Promise<RunnerProfile> {
    this.#runnerProfiles.set(profile.id, profile);
    return Promise.resolve(profile);
  }

  getRunnerProfile(id: string): Promise<RunnerProfile | undefined> {
    return Promise.resolve(this.#runnerProfiles.get(id));
  }

  listRunnerProfiles(): Promise<readonly RunnerProfile[]> {
    return Promise.resolve(
      Array.from(this.#runnerProfiles.values()).sort((a, b) =>
        a.id.localeCompare(b.id),
      ),
    );
  }

  putPlanRun(run: PlanRun): Promise<PlanRun> {
    this.#runs.set(run.id, preserveStoredRunManagementAuthority(run, this.#runs.get(run.id)));
    return Promise.resolve(publicStoredRun(run));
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
    const current = this.#runs.get(input.run.id);
    if (current !== undefined) {
      const currentRun = isPlanRunRecord(current)
        ? coerceRunRowStatus(current)
        : undefined;
      const currentInputs = this.#planRunInputs.get(input.run.id);
      if (
        planRunPreparationExactlyMatches(
          currentRun,
          currentInputs,
          input,
        ) && (!input.sourceSyncPlan ||
          sourceSyncPlanPreparationDigest(current, input.sourceSyncPlan.sourceSyncRunId) === input.run.executionInputsDigest)
      ) {
        return { status: "existing", run: publicStoredRun(currentRun) };
      }
      throw new PlanRunPreparationConflictError(input.run.id);
    }
    if (input.expectedWorkspaceManagementAuthority === undefined) {
      throw new WorkspaceManagementAdmissionConflictError(input.run.workspaceId);
    }
    assertWorkspaceManagementAdmission(
      this.#workspaceManagement.get(input.run.workspaceId),
      input.run.workspaceId,
      input.expectedWorkspaceManagementAuthority,
    );
    if (this.#planRunInputs.has(input.run.id)) {
      throw new PlanRunPreparationConflictError(input.run.id);
    }
    if (input.expectedCapsulePlanAuthority !== undefined) {
      assertCapsulePlanCreationFence(
        input.run.capsuleId
          ? this.#capsules.get(input.run.capsuleId)
          : undefined,
        input.run.capsuleId
          ? this.#capsuleExecutionAuthorityEpochs.get(input.run.capsuleId) ?? 1
          : undefined,
        input.expectedCapsulePlanAuthority,
      );
    }
    if (input.run.capsuleId !== undefined &&
      !appPlanAdmission(this.#capsuleForAppAdmission(input.run.capsuleId), input.run)) {
      throw new CapsulePlanCreationFenceConflictError(input.run.capsuleId);
    }
    if (input.sourceSyncPlan) {
      assertSourceSyncPlanAdmission(
        input.run.capsuleId ? this.#capsules.get(input.run.capsuleId) : undefined,
        input.run,
        input.sourceSyncPlan,
        this.#latestSourceSnapshotForLane(input.sourceSyncPlan.snapshot)?.id,
      );
    }
    // No await or externally observable callback exists between these writes.
    // Publish the queue-visible Run last so even an in-process observer cannot
    // see it before the exact private inputs are present.
    if (planRunPreparationPersistsInputs(input.run)) {
      this.#planRunInputs.set(input.run.id, input.inputs);
    }
    this.#runs.set(input.run.id, storePreparedPlan(input, input.expectedWorkspaceManagementAuthority));
    return { status: "created", run: publicStoredRun(input.run) };
  }

  getPlanRun(id: string): Promise<PlanRun | undefined> {
    const run = this.#runs.get(id);
    return Promise.resolve(
      run && isPlanRunRecord(run) ? publicStoredRun(coerceRunRowStatus(run)!) : undefined,
    );
  }

  async getSourceSyncPlanPreparation(planRunId: string): Promise<SourceSyncPlanPreparation | undefined> {
    return structuredClone(storedSourceSyncPlanPreparation(this.#runs.get(planRunId)));
  }

  getPlanRunsByIds(ids: readonly string[]): Promise<readonly PlanRun[]> {
    if (ids.length === 0) return Promise.resolve([]);
    const runs: PlanRun[] = [];
    for (const id of new Set(ids)) {
      const run = this.#runs.get(id);
      if (run && isPlanRunRecord(run)) {
        runs.push(publicStoredRun(coerceRunRowStatus(run)!) as PlanRun);
      }
    }
    return Promise.resolve(runs);
  }

  getRunManagementAuthority(
    input: RunManagementAuthorityInput,
  ): Promise<WorkspaceManagementAuthority | undefined> {
    const run = this.#runs.get(input.id);
    return Promise.resolve(
      run === undefined
        ? undefined
        : runManagementAuthorityForIdentity(run, input),
    );
  }

  putPlanRunInputs(inputs: PlanRunInputs): Promise<void> {
    this.#planRunInputs.set(inputs.planRunId, inputs);
    return Promise.resolve();
  }

  getPlanRunInputs(planRunId: string): Promise<PlanRunInputs | undefined> {
    return Promise.resolve(this.#planRunInputs.get(planRunId));
  }

  deletePlanRunInputs(planRunId: string): Promise<void> {
    this.#planRunInputs.delete(planRunId);
    return Promise.resolve();
  }

  putApplyRun(run: ApplyRun): Promise<ApplyRun> {
    this.#runs.set(run.id, preserveStoredRunManagementAuthority(run, this.#runs.get(run.id)));
    return Promise.resolve(publicStoredRun(run));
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
    const current = this.#runs.get(run.id);
    if (current) {
      return isApplyRunRecord(current)
        ? { status: "existing", run: publicStoredRun(coerceRunRowStatus(current)!) }
        : { status: "conflict" };
    }
    if (expectedWorkspaceManagementAuthority === undefined) {
      throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
    }
    assertWorkspaceManagementAdmission(
      this.#workspaceManagement.get(run.workspaceId),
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
      const capsule = this.#capsules.get(run.capsuleId);
      const executionAuthorityEpoch = capsule === undefined
        ? undefined
        : this.#capsuleExecutionAuthorityEpochs.get(capsule.id) ?? 1;
      if (
        !capsuleApplyRunAdmissionFenceMatchesCurrent(
          capsule,
          executionAuthorityEpoch,
          expectedCapsule,
        )
      ) {
        throw new CapsuleApplyRunAdmissionConflictError(run.capsuleId);
      }
      const storedPlan = this.#runs.get(run.planRunId);
      const plan = storedPlan && isPlanRunRecord(storedPlan) ? storedPlan : undefined;
      if (!reservedAutoApplyMatches(run, plan, expectedCapsule) ||
          !appApplyAdmission(this.#capsuleForAppAdmission(run.capsuleId), plan, run)) {
        throw new CapsuleApplyRunAdmissionConflictError(run.capsuleId);
      }
    }
    this.#runs.set(
      run.id,
      storeRunManagementAuthority(run, expectedWorkspaceManagementAuthority),
    );
    return { status: "created", run: publicStoredRun(run) };
  }

  getApplyRun(id: string): Promise<ApplyRun | undefined> {
    const run = this.#runs.get(id);
    return Promise.resolve(
      run && isApplyRunRecord(run) ? publicStoredRun(coerceRunRowStatus(run)!) : undefined,
    );
  }

  /**
   * In-memory compare-and-set. The store is single-threaded, so the read +
   * conditional write are already atomic with respect to other awaits; the JS
   * predicate is byte-identical in SEMANTICS to the SQL / D1 fenced UPDATE:
   * the transition fires only when the current status is in `expectFrom` AND
   * (when set) the lease, heartbeat, and started-at fences match. A miss re-reads
   * (here: returns the unchanged in-memory row) with `won: false`.
   */
  transitionRun(input: TransitionRunInput): Promise<TransitionRunResult> {
    input = structuredClone(input);
    assertExactRunTransitionInput(input);
    assertDrainRunSettlementInput(input);
    const current = this.#runs.get(input.id);
    if (!current || transitionKindForRun(current) !== input.kind) {
      return Promise.resolve({ won: false });
    }
    if (runRequiresStoredManagementAuthority(current) &&
      (input.run.id !== input.id || !runStoredIdentityMatches(current, input.run))
    ) {
      return Promise.resolve({ won: false, run: publicStoredRun(current) });
    }
    const requireStoredManagementAuthority =
      input.requireStoredManagementAuthority === true;
    if (input.expectedWorkspaceManagementAuthority !== undefined) {
      // Validate the caller's captured authority before comparing it with the
      // persisted Run Workspace. A valid but stale/mis-bound expectation is a
      // normal CAS loss; malformed input is a programming error.
      assertWorkspaceManagementAuthorityInput(
        input.expectedWorkspaceManagementAuthority,
        input.expectedWorkspaceManagementAuthority.workspaceId,
      );
      const expected = input.expectedWorkspaceManagementAuthority;
      const management = this.#workspaceManagement.get(current.workspaceId);
      if (
        current.workspaceId !== expected.workspaceId ||
        management === undefined ||
        management.managementState !== "active" ||
        management.managementEpoch !== expected.managementEpoch
      ) {
        return Promise.resolve({ won: false, run: publicStoredRun(current) });
      }
    }
    if (
      input.setLeaseToken !== undefined &&
      this.#workspaceManagement.get(current.workspaceId)?.managementState !==
        "active"
    ) {
      return Promise.resolve({ won: false, run: publicStoredRun(current) });
    }
    if (runRequiresStoredManagementAuthority(current) && input.setLeaseToken !== undefined) {
      const authority = runManagementAuthority(current);
      const management = this.#workspaceManagement.get(current.workspaceId);
      if (
        authority === undefined ||
        management?.managementEpoch !== authority.managementEpoch ||
        input.run.workspaceId !== current.workspaceId
      ) {
        return Promise.resolve({ won: false, run: publicStoredRun(current) });
      }
    }
    if (input.setLeaseToken !== undefined && isPlanRunRecord(current) &&
        current.status === "queued" && current.startedAt === undefined) {
      const stored = storedSourceSyncPlanPreparation(current);
      if (stored && (!sourceSyncPlanAdmissionMatches(
        current.capsuleId ? this.#capsules.get(current.capsuleId) : undefined,
        stored.admission,
        this.#latestSourceSnapshotForLane(stored.admission.snapshot)?.id,
        current.id,
      ) || this.#capsuleExecutionAuthorityEpochs.get(stored.admission.target.capsuleId) !==
          stored.admission.target.executionAuthorityEpoch)) {
        return Promise.resolve({ won: false, run: publicStoredRun(current) });
      }
    }
    if (input.setLeaseToken !== undefined &&
      (isPlanRunRecord(current) || isApplyRunRecord(current)) && current.capsuleId !== undefined) {
      const storedPlan = isPlanRunRecord(current)
        ? current
        : isApplyRunRecord(current) ? this.#runs.get(current.planRunId) : undefined;
      if (!appClaimAdmission(this.#capsuleForAppAdmission(current.capsuleId),
        storedPlan && isPlanRunRecord(storedPlan) ? storedPlan : undefined,
        current, current.status === "running" && input.expectFrom.includes("running") &&
          input.expectHeartbeatAt !== undefined)) {
        return Promise.resolve({ won: false, run: publicStoredRun(current) });
      }
    }
    if (requireStoredManagementAuthority) {
      // Approval/release transitions do not necessarily acquire a lease, but
      // they still must be admitted by the original tuple persisted on this
      // Run.  Never derive authority from the replacement payload or the
      // caller's optional expectation.
      const authority = runManagementAuthority(current);
      const management = this.#workspaceManagement.get(current.workspaceId);
      if (
        authority === undefined ||
        authority.workspaceId !== current.workspaceId ||
        management?.managementState !== "active" ||
        management.managementEpoch !== authority.managementEpoch
      ) {
        return Promise.resolve({ won: false, run: publicStoredRun(current) });
      }
    }
    if (input.requireCurrentPlanBase === true) {
      const capsule = isPlanRunRecord(current) && current.capsuleId
        ? this.#capsules.get(current.capsuleId) : undefined;
      if (!isPlanRunRecord(current) || !isPlanRunRecord(input.run) ||
        !planApprovalBaseMatches(current, capsule) || !planApprovalBaseMatches(input.run, capsule)) {
        return Promise.resolve({ won: false, run: publicStoredRun(current) });
      }
    }
    const currentLease = this.#runLeases.get(input.id);
    if (input.expectDrainSettlement !== undefined) {
      const expected = input.expectDrainSettlement.management;
      const management = this.#workspaceManagement.get(current.workspaceId);
      if (
        management?.managementState !== "draining" ||
        management.managementEpoch !== expected.managementEpoch ||
        currentLease !== undefined || !runDrainSettlementMatches(current, input)
      ) return Promise.resolve({ won: false, run: publicStoredRun(current) });
    }
    const statusMatches = input.expectFrom.includes(current.status);
    const leaseMatches =
      input.expectLeaseToken === undefined ||
      input.expectLeaseToken === currentLease;
    const currentHeartbeat = current.heartbeatAt ?? null;
    const heartbeatMatches =
      input.expectHeartbeatAt === undefined ||
      input.expectHeartbeatAt === currentHeartbeat;
    const currentStartedAt = current.startedAt ?? null;
    const startedAtMatches =
      input.expectStartedAt === undefined ||
      input.expectStartedAt === currentStartedAt;
    const exactRunMatches = input.expectExactRun === undefined || (
      currentLease === undefined &&
      stableStringify(publicStoredRun(current)) ===
        stableStringify(publicStoredRun(input.expectExactRun))
    );
    if (
      !statusMatches ||
      !leaseMatches ||
      !heartbeatMatches ||
      !startedAtMatches ||
      !exactRunMatches
    ) {
      return Promise.resolve({ won: false, run: publicStoredRun(current) });
    }
    let persisted: PlanRun | ApplyRun | SourceSyncRun | Run =
      input.clearHeartbeat
        ? stripRunHeartbeat(input.run)
        : ({
            ...input.run,
            ...resolvedHeartbeat(input),
          } as PlanRun | ApplyRun | SourceSyncRun | Run);
    if (input.kind === "plan" && isPlanRunRecord(current)) {
      persisted = mergeRunAuditEvents(persisted as PlanRun, current);
    } else if (input.kind === "apply" && isApplyRunRecord(current)) {
      persisted = mergeRunAuditEvents(persisted as ApplyRun, current);
    }
    this.#runs.set(input.id, preserveStoredRunManagementAuthority(persisted, current));
    if (input.clearLeaseToken) {
      this.#runLeases.delete(input.id);
    } else if (input.setLeaseToken !== undefined) {
      this.#runLeases.set(input.id, input.setLeaseToken);
    }
    return Promise.resolve({ won: true, run: publicStoredRun(persisted) });
  }

  appendRunningRunAuditEvent(input: AppendRunningRunAuditEventInput): Promise<boolean> {
    const current = this.#runs.get(input.id);
    if (
      !current || current.workspaceId !== input.workspaceId ||
      transitionKindForRun(current) !== input.kind || current.status !== "running" ||
      this.#runLeases.get(input.id) !== input.leaseToken ||
      !(isPlanRunRecord(current) || isApplyRunRecord(current))
    ) return Promise.resolve(false);
    if (current.auditEvents.some((event) => event.id === input.event.id)) {
      return Promise.resolve(false);
    }
    this.#runs.set(input.id, { ...current, auditEvents: [...current.auditEvents, input.event] });
    return Promise.resolve(true);
  }

  async commitSourceSyncSuccess(
    input: CommitSourceSyncSuccessInput,
  ): Promise<CommitSourceSyncSuccessResult> {
    return this.#commitSourceSyncSuccessAttempt(input, false);
  }

  async #commitSourceSyncSuccessAttempt(
    input: CommitSourceSyncSuccessInput,
    retriedLaneObservation: boolean,
  ): Promise<CommitSourceSyncSuccessResult> {
    input = structuredClone(input);
    assertSourceSyncSuccessCommit(input);
    const snapshot = normalizeSourceSnapshot(input.snapshot);
    let current = this.#runs.get(input.terminalRun.id);
    if (
      !current ||
      !isSourceSyncRunRecord(current) ||
      !sourceSyncRunSuccessIdentityMatches(current, input.terminalRun) ||
      current.status !== "running" ||
      this.#runLeases.get(current.id) !== input.leaseToken
    ) {
      return Promise.resolve({
        won: false,
        ...(current && isSourceSyncRunRecord(current)
          ? { run: publicStoredRun(current) }
          : {}),
      });
    }
    const existingRequestedSnapshot = this.#sourceSnapshots.get(snapshot.id);
    if (existingRequestedSnapshot && !sourceSnapshotsExactlyMatch(existingRequestedSnapshot, snapshot)) {
      throw new SourceSnapshotConflictError(snapshot.id);
    }
    const latestLaneSnapshot = this.#latestSourceSnapshotForLane(snapshot);
    const candidateReusable = latestLaneSnapshot?.resolvedCommit === snapshot.resolvedCommit
      ? latestLaneSnapshot : undefined;
    const merged = candidateReusable
      ? mergeReusableSourceSnapshotObservations(candidateReusable, snapshot)
      : undefined;
    const reusableSnapshot = merged ? candidateReusable : undefined;
    const committedSnapshot = merged ?? snapshot;
    const terminalRun = reusableSnapshot && reusableSnapshot.id !== input.terminalRun.snapshotId
      ? { ...input.terminalRun, requestedSnapshotId: input.terminalRun.snapshotId,
          snapshotId: reusableSnapshot.id, archiveDigest: reusableSnapshot.archiveDigest,
          archiveSizeBytes: reusableSnapshot.archiveSizeBytes,
          resolvedCommit: reusableSnapshot.resolvedCommit }
      : input.terminalRun;
    const readCapsules = (): readonly Capsule[] => {
      const source = this.#sources.get(input.terminalRun.sourceId);
      const owner = source?.ownerCapsuleId ? this.#capsules.get(source.ownerCapsuleId) : undefined;
      if (!source) return [];
      if (source.ownerCapsuleId) return owner && owner.workspaceId === input.terminalRun.workspaceId &&
        owner.status !== "destroyed" ? [owner] : [];
      // Preserve legacy live apps until their Source ownership is backfilled.
      return [...this.#capsules.values()].filter((capsule) =>
        capsule.workspaceId === input.terminalRun.workspaceId &&
        capsule.sourceId === source.id && capsule.status !== "destroyed");
    };
    const observation = await observeSourceSyncSettlement(
      this, committedSnapshot, terminalRun, readCapsules(),
    );
    // No await may follow this revalidation before all dependent Map writes.
    current = this.#runs.get(input.terminalRun.id);
    const management = this.#workspaceManagement.get(input.terminalRun.workspaceId);
    const currentCapsules = readCapsules();
    const readsMatch = observation.reads.every((read) => {
      let record: unknown;
      const run = this.#runs.get(read.id);
      switch (read.kind) {
        case "source": record = this.#sources.get(read.id); break;
        case "state": record = this.#stateVersions.get(read.id); break;
        case "snapshot": record = this.#sourceSnapshots.get(read.id); break;
        case "apply": record = run && isApplyRunRecord(run)
          ? publicStoredRun(coerceRunRowStatus(run)!) : undefined; break;
        case "plan": record = run && isPlanRunRecord(run)
          ? publicStoredRun(coerceRunRowStatus(run)!) : undefined; break;
        case "recovery": record = run && isPublicRunRecord(run) && run.type === "state_recovery"
          ? publicStoredRun(run) : undefined; break;
        case "restore": record = run && isPublicRunRecord(run) &&
            (run.type === "backup" || run.type === "restore")
          ? publicStoredRun(run) : undefined; break;
      }
      return sourceSyncSettlementReadMatches(read, record);
    });
    if (!current || !isSourceSyncRunRecord(current) ||
      !sourceSyncRunSuccessIdentityMatches(current, input.terminalRun) ||
      current.status !== "running" || this.#runLeases.get(current.id) !== input.leaseToken) {
      return {
        won: false,
        ...(current && isSourceSyncRunRecord(current) ? { run: publicStoredRun(current) } : {}),
      };
    }
    if (!this.#workspaces.has(input.terminalRun.workspaceId) || !management ||
      (management.managementState !== "active" && management.managementState !== "draining")) {
      // This consumer still owns the Run. Do not acknowledge a running Run as
      // a lease loser: the service must terminally fail this observation.
      throw new SourceSyncSettlementConflictError();
    }
    const currentLatestLaneSnapshot = this.#latestSourceSnapshotForLane(snapshot);
    if ((currentLatestLaneSnapshot?.id ?? undefined) !== (latestLaneSnapshot?.id ?? undefined) ||
      (currentLatestLaneSnapshot !== undefined && latestLaneSnapshot !== undefined &&
        !sourceSnapshotsExactlyMatch(currentLatestLaneSnapshot, latestLaneSnapshot))) {
      if (!retriedLaneObservation) return this.#commitSourceSyncSuccessAttempt(input, true);
      throw new SourceSyncSettlementConflictError();
    }
    if (!sourceSyncSettlementCensusMatches(observation.capsules, currentCapsules) ||
      !readsMatch) throw new SourceSyncSettlementConflictError();
    const existingSnapshot = this.#sourceSnapshots.get(snapshot.id);
    if (
      existingSnapshot &&
      !sourceSnapshotsExactlyMatch(existingSnapshot, snapshot)
    ) {
      return Promise.reject(new SourceSnapshotConflictError(snapshot.id));
    }
    for (const { activity } of observation.changes) {
      const existing = this.#activityEvents.get(activity.id);
      if (existing && stableStringify(existing) !== stableStringify(activity)) {
        throw new SourceSyncSettlementConflictError();
      }
    }
    // All validation/conflict checks happen before mutation. These synchronous
    // Map writes form one in-process critical section with no await/interleaving
    // point.
    const targets = terminalRun.intent === "manual_plan" ? [] :
      observation.changes.flatMap(({ capsule }) => {
        const target = sourceSyncAutoUpdateTarget(
          this.#capsuleForAppAdmission(capsule.id),
          this.#capsuleExecutionAuthorityEpochs.get(capsule.id) ?? 1,
        );
        return target ? [target] : [];
      });
    const stored: StoredSourceSyncRun = {
      ...preserveStoredRunManagementAuthority(terminalRun, current),
      ...(targets.length ? { sourceSyncAutoUpdateTargets: targets } : {}),
    };
    this.#runs.set(input.terminalRun.id, stored);
    if (!reusableSnapshot && !existingSnapshot) this.#sourceSnapshots.set(snapshot.id, snapshot);
    else if (reusableSnapshot) this.#sourceSnapshots.set(reusableSnapshot.id, committedSnapshot);
    for (const { capsule, activity } of observation.changes) {
      this.#setCapsule(capsule);
      this.#activityEvents.set(activity.id, activity);
    }
    this.#runLeases.delete(input.terminalRun.id);
    const source = this.#sources.get(input.terminalRun.sourceId);
    if (source &&
      source.workspaceId === input.terminalRun.workspaceId &&
      source.url === terminalRun.url &&
      source.defaultRef === terminalRun.ref &&
      source.defaultPath === terminalRun.path
    ) {
      this.#sources.set(source.id, {
        ...source,
        lastSeenCommit: committedSnapshot.resolvedCommit,
        updatedAt: terminalRun.finishedAt ?? committedSnapshot.fetchedAt,
      });
    }
    return {
      won: true,
      run: publicStoredRun(terminalRun),
      snapshot: committedSnapshot,
      staleCapsules: observation.changes.map(({ capsule }) => capsule),
    };
  }

  putSourceSyncRun(run: SourceSyncRun): Promise<SourceSyncRun> {
    const current = this.#runs.get(run.id);
    if (!isSourceSyncRunRecord(run) ||
      (current !== undefined && !sourceSyncRunStoredIdentityMatches(current, run))
    ) {
      return Promise.reject(new TypeError("SourceSyncRun stored identity cannot change"));
    }
    this.#runs.set(run.id, preserveStoredRunManagementAuthority(run, current));
    return Promise.resolve(publicStoredRun(run));
  }

  async beginSourceSyncRun(
    run: SourceSyncRun,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<BeginSourceSyncRunResult> {
    if (expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        run.workspaceId,
      );
    }
    const current = this.#runs.get(run.id);
    if (current !== undefined) {
      return isSourceSyncRunRecord(current) &&
          sourceSyncRunImmutableIdentityMatches(current, run)
        ? { status: "existing", run: publicStoredRun(current) }
        : { status: "conflict" };
    }
    // New rows require a real, active Workspace. Existing immutable retries
    // above deliberately bypass this mutable admission check while draining.
    if (expectedWorkspaceManagementAuthority === undefined) {
      throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
    }
    assertWorkspaceManagementAdmission(
      this.#workspaceManagement.get(run.workspaceId),
      run.workspaceId,
      expectedWorkspaceManagementAuthority,
    );
    // Admission and insertion share this synchronous in-memory boundary. A
    // Source retired while the caller was allocating its archive cannot leave
    // a new orphan SourceSyncRun behind. Exact existing replay above is read-only.
    const source = this.#sources.get(run.sourceId);
    if (!source || source.workspaceId !== run.workspaceId || source.status !== "active" || source.retiringAt) {
      return { status: "conflict" };
    }
    if (source.ownerCapsuleId) {
      const capsule = this.#capsules.get(source.ownerCapsuleId);
      const ownership = this.#capsuleOwnership.get(source.ownerCapsuleId);
      const actor = run.actorAccountId;
      const member = actor ? this.#capsuleMembers.get(`${source.ownerCapsuleId}\0${actor}`) : undefined;
      // The trusted install coordinator reserves its Source before creating
      // the Capsule. Public Source input cannot mint this reservation marker.
      const initialReservation = !capsule && isInstallPlanSourceReservation(source);
      if (!initialReservation && (!capsule || capsule.workspaceId !== run.workspaceId ||
        capsule.sourceId !== run.sourceId ||
        (ownership !== undefined &&
          (ownership.managementState !== "active" ||
            (ownership.ownerAccountId !== actor && member?.status !== "active"))))) {
        return { status: "conflict" };
      }
    }
    this.#runs.set(run.id, storeSourceSyncRun(run, expectedWorkspaceManagementAuthority));
    return { status: "created", run: publicStoredRun(run) };
  }

  getSourceSyncRun(id: string): Promise<SourceSyncRun | undefined> {
    const run = this.#runs.get(id);
    return Promise.resolve(run && isSourceSyncRunRecord(run) ? publicStoredRun(run) : undefined);
  }

  async findSourceSyncRunForSnapshot(
    workspaceId: string,
    sourceId: string,
    snapshotId: string,
  ): Promise<SourceSyncRun | undefined> {
    let match: readonly [string, SourceSyncRun] | undefined;
    for (const [id, run] of this.#runs) {
      if (
        !isSourceSyncRunRecord(run) || run.workspaceId !== workspaceId ||
        run.sourceId !== sourceId || run.status !== "succeeded" ||
        run.snapshotId !== snapshotId || run.requestedSnapshotId !== undefined
      ) continue;
      if (match !== undefined) return undefined;
      match = [id, run];
    }
    return match && readSourceSyncSnapshotProducer(match[1], match[0], workspaceId, sourceId, snapshotId);
  }

  async getSourceSyncAutoUpdateTargets(run: SourceSyncRun): Promise<readonly SourceSyncAutoUpdateTarget[]> {
    return readSourceSyncAutoUpdateTargets(this.#runs.get(run.id), run);
  }

  listSourceSyncRuns(sourceId: string): Promise<readonly SourceSyncRun[]> {
    return Promise.resolve(
      Array.from(this.#runs.values())
        .filter(isSourceSyncRunRecord)
        .filter((row) => row.sourceId === sourceId)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        )
        .map(publicStoredRun),
    );
  }

  putCompatibilityCheckRun(run: Run): Promise<Run> {
    if (run.type !== "compatibility_check") {
      return Promise.reject(
        new Error(
          "putCompatibilityCheckRun only accepts compatibility_check runs",
        ),
      );
    }
    this.#runs.set(run.id, preserveStoredRunManagementAuthority(run, this.#runs.get(run.id)));
    return Promise.resolve(publicStoredRun(run));
  }

  async beginCompatibilityCheckRun(
    run: Run,
    expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority,
  ): Promise<BeginCompatibilityCheckRunResult> {
    ({ run, expectedWorkspaceManagementAuthority } = structuredClone({ run, expectedWorkspaceManagementAuthority }));
    assertCompatibilityCheckRunAdmissionInput(run, expectedWorkspaceManagementAuthority);
    if (this.#runLeases.has(run.id)) return { status: "conflict" };
    const current = this.#runs.get(run.id);
    if (current !== undefined) {
      return compatibilityCheckRunAdmissionMatches(current, run, expectedWorkspaceManagementAuthority)
        ? { status: "existing", run: publicStoredRun(current) as Run }
        : { status: "conflict" };
    }
    assertWorkspaceManagementAdmission(
      this.#workspaceManagement.get(run.workspaceId),
      run.workspaceId,
      expectedWorkspaceManagementAuthority,
    );
    this.#runs.set(run.id, storeRunManagementAuthority(run, expectedWorkspaceManagementAuthority));
    return { status: "created", run: publicStoredRun(run) };
  }

  async commitCompatibilityCheckRun(
    input: CommitCompatibilityCheckRunInput,
  ): Promise<CommitCompatibilityCheckRunResult> {
    input = structuredClone(input);
    input = { ...input, report: compatibilityCheckReportForStorage(input.report) };
    assertCommitCompatibilityCheckRunInput(input);
    if (this.#runLeases.has(input.expectedRunningRun.id)) return { status: "conflict" };
    const current = this.#runs.get(input.expectedRunningRun.id);
    const currentReport = this.#capsuleCompatibilityReports.get(input.report.id);
    const disposition = compatibilityCheckRunCommitDisposition(current, currentReport, input);
    if (disposition === "conflict") return { status: "conflict" };
    if (disposition === "commit") {
      const terminal = preserveStoredRunManagementAuthority(input.terminalRun, current);
      this.#capsuleCompatibilityReports.set(input.report.id, structuredClone(input.report));
      this.#runs.set(input.terminalRun.id, structuredClone(terminal));
    }
    return {
      status: disposition === "commit" ? "committed" : "replayed",
      run: publicStoredRun(input.terminalRun),
      report: input.report,
    };
  }

  getCompatibilityCheckRun(id: string): Promise<Run | undefined> {
    const run = this.#runs.get(id);
    return Promise.resolve(
      run && isPublicRunRecord(run) && run.type === "compatibility_check"
        ? publicStoredRun(run)
        : undefined,
    );
  }

  putBackupRun(run: Run): Promise<Run> {
    if (run.type !== "backup" && run.type !== "restore") {
      return Promise.reject(
        new Error("putBackupRun only accepts backup/restore runs"),
      );
    }
    this.#runs.set(run.id, preserveStoredRunManagementAuthority(run, this.#runs.get(run.id)));
    return Promise.resolve(publicStoredRun(run));
  }

  async beginBackupRun(run: Run, expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority): Promise<BeginBackupRunResult> {
    ({ run, expectedWorkspaceManagementAuthority } = structuredClone({ run, expectedWorkspaceManagementAuthority }));
    if (run.type !== "backup" || run.status !== "running") {
      throw new TypeError("Backup admission requires a new running Backup");
    }
    assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, run.workspaceId);
    assertWorkspaceManagementAdmission(this.#workspaceManagement.get(run.workspaceId), run.workspaceId, expectedWorkspaceManagementAuthority);
    if (this.#runs.has(run.id)) return { status: "conflict" };
    this.#runs.set(run.id, storeRunManagementAuthority(run, expectedWorkspaceManagementAuthority));
    return { status: "created", run: publicStoredRun(run) };
  }

  async commitBackupRun(input: CommitBackupRunInput): Promise<CommitBackupRunResult> {
    input = structuredClone(input);
    assertCommitBackupRunInput(input);
    const current = this.#runs.get(input.expectedRunningRun.id);
    let currentRecord = input.record ? this.#backupRecords.get(input.record.id) : undefined;
    if (!input.record) {
      for (const record of this.#backupRecords.values()) {
        if (record.createdByRunId !== input.expectedRunningRun.id) continue;
        currentRecord = record;
        break;
      }
    }
    const disposition = backupRunCommitDisposition(current, currentRecord, input);
    if (disposition === "conflict") return { status: "conflict" };
    if (disposition === "commit") {
      if (input.record) this.#backupRecords.set(input.record.id, structuredClone(input.record));
      this.#runs.set(input.terminalRun.id, preserveStoredRunManagementAuthority(input.terminalRun, current));
    }
    return {
      status: disposition === "commit" ? "committed" : "replayed",
      run: publicStoredRun(input.terminalRun),
      ...(input.record ? { record: input.record } : {}),
    };
  }

  async beginRestoreRun(run: Run, expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority): Promise<BeginRestoreRunResult> {
    ({ run, expectedWorkspaceManagementAuthority } = structuredClone({ run, expectedWorkspaceManagementAuthority }));
    if (run.type !== "restore" || (run.status !== "waiting_approval" && run.status !== "queued")) {
      throw new TypeError("Restore admission requires a new waiting or queued Restore");
    }
    if (expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, run.workspaceId);
    }
    const current = this.#runs.get(run.id);
    if (current !== undefined) {
      return isPublicRunRecord(current) && restoreRunCreationIdentityMatches(current, run)
        ? { status: "existing", run: publicStoredRun(current) } : { status: "conflict" };
    }
    if (expectedWorkspaceManagementAuthority === undefined) throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
    assertWorkspaceManagementAdmission(this.#workspaceManagement.get(run.workspaceId), run.workspaceId, expectedWorkspaceManagementAuthority);
    this.#runs.set(run.id, storeRunManagementAuthority(run, expectedWorkspaceManagementAuthority));
    return { status: "created", run: publicStoredRun(run) };
  }

  getBackupRun(id: string): Promise<Run | undefined> {
    const run = this.#runs.get(id);
    return Promise.resolve(
      run &&
        isPublicRunRecord(run) &&
        (run.type === "backup" || run.type === "restore")
        ? publicStoredRun(run)
        : undefined,
    );
  }

  getStateRecoveryRun(id: string): Promise<Run | undefined> {
    const run = this.#runs.get(id);
    return Promise.resolve(run && isPublicRunRecord(run) && run.type === "state_recovery"
      ? publicStoredRun(run) : undefined);
  }

  listRunsByWorkspace(
    workspaceId: string,
    options: { readonly limit?: number } = {},
  ): Promise<readonly StoredRunRecord[]> {
    const limit = clampRunListLimit(options.limit);
    const rows = Array.from(this.#runs.values()).filter(
      (row) => row.workspaceId === workspaceId,
    );
    return Promise.resolve(
      rows.sort(compareStoredRunRecordsDesc).slice(0, limit).map(publicStoredRun),
    );
  }

  listRunsByWorkspacePage(
    workspaceId: string,
    options: { readonly limit?: number; readonly after?: RunListPosition } = {},
    viewer?: AppListViewer,
  ): Promise<StoredRunListPage> {
    const limit = clampRunListLimit(options.limit);
    const hidden = viewer ? this.#appListHidden(viewer) : undefined;
    const rows = Array.from(this.#runs.values())
      .filter((row) => row.workspaceId === workspaceId && !hidden?.run(row))
      .filter((row) => {
        const after = options.after;
        if (!after) return true;
        const timestamp = storedRunRecordTimestamp(row);
        return timestamp < after.createdAtMillis ||
          (timestamp === after.createdAtMillis && compareRunIdsBinary(row.id, after.id) < 0);
      })
      .sort((a, b) =>
        storedRunRecordTimestamp(b) - storedRunRecordTimestamp(a) ||
        compareRunIdsBinary(b.id, a.id)
      )
      .slice(0, limit + 1);
    return Promise.resolve({
      rows: rows.slice(0, limit).map(publicStoredRun),
      hasMore: rows.length > limit,
    });
  }

  listRunsByCapsulePage(
    capsuleId: string,
    options: CapsuleRunListOptions,
  ): Promise<StoredRunListPage> {
    const limit = clampRunListLimit(options.limit);
    const kinds = options.kinds === undefined ? undefined : new Set<string>(options.kinds);
    const after = options.after;
    const rows = Array.from(this.#runs.values())
      .filter((row) =>
        row.workspaceId === options.workspaceId &&
        storedRunRecordCapsuleId(row) === capsuleId &&
        (options.planRunId === undefined ||
          (isApplyRunRecord(row) && row.planRunId === options.planRunId)) &&
        (kinds === undefined || kinds.has(storedRunRecordKind(row)))
      )
      .filter((row) => {
        if (!after) return true;
        const timestamp = storedRunRecordTimestamp(row);
        return timestamp < after.createdAtMillis ||
          (timestamp === after.createdAtMillis && compareRunIdsBinary(row.id, after.id) < 0);
      })
      .sort((a, b) =>
        storedRunRecordTimestamp(b) - storedRunRecordTimestamp(a) ||
        compareRunIdsBinary(b.id, a.id)
      )
      .slice(0, limit + 1);
    return Promise.resolve({
      rows: rows.slice(0, limit).map(publicStoredRun),
      hasMore: rows.length > limit,
    });
  }

  #capsuleRuntimeSafetyCandidate(
    capsuleId: string,
    excludeRunId?: string,
  ): ApplyRun | Run | undefined {
    const rows = Array.from(this.#runs.values()).filter(
      (run): run is ApplyRun | Run =>
        run.id !== excludeRunId &&
        (isApplyRunRecord(run) || isPublicRunRecord(run)) &&
        runtimeSafetyCandidate(run, capsuleId),
    );
    return rows.sort(compareRuntimeSafetyCandidatesDesc)[0];
  }

  #capsuleRuntimeSafety(capsuleId: string, excludeRunId?: string): CapsuleRuntimeSafety | undefined {
    const latest = this.#capsuleRuntimeSafetyCandidate(capsuleId, excludeRunId);
    return latest ? capsuleRuntimeSafetyFromRun(latest) : undefined;
  }

  getCapsuleRuntimeSafety(
    capsuleId: string,
    options: { readonly excludeRunId?: string } = {},
  ): Promise<CapsuleRuntimeSafety | undefined> {
    return Promise.resolve(this.#capsuleRuntimeSafety(capsuleId, options.excludeRunId));
  }

  listRecoverableOpenTofuRuns(
    options: RecoverableOpenTofuRunListOptions,
  ): Promise<readonly StoredRunRecord[]> {
    const limit = clampRecoverableOpenTofuRunListLimit(options.limit);
    const rows = Array.from(this.#runs.values());
    const eligible = rows
      .filter((row) => isRecoverableOpenTofuRunRecord(row, options))
      .sort((a, b) =>
        storedRunRecordTimestamp(a) - storedRunRecordTimestamp(b) ||
        compareRunIdsBinary(a.id, b.id)
      );
    return Promise.resolve(
      (options.sweep === true
        ? this.#takeScheduledSweepPage("recoverable_runs", eligible, limit, (row) => ({
            createdAt: String(storedRunRecordTimestamp(row)),
            id: row.id,
          }))
        : eligible.slice(0, limit)
      ).map(publicStoredRun),
    );
  }

  listPendingRuntimeSecretRetirementRuns(options: {
    readonly staleBeforeMs: number;
    readonly limit?: number;
  }): Promise<readonly ApplyRun[]> {
    const limit = clampRecoverableOpenTofuRunListLimit(options.limit);
    return Promise.resolve(
      Array.from(this.#runs.values())
        .filter((row): row is ApplyRun =>
          isPendingRuntimeSecretRetirementRun(row, options.staleBeforeMs)
        )
        .sort(comparePendingRuntimeSecretRetirementRunsAsc)
        .slice(0, limit)
        .map(publicStoredRun),
    );
  }

  claimPendingRuntimeSecretRetirementDispatch(
    input: RuntimeSecretRetirementDispatchClaimInput,
  ): Promise<boolean> {
    const current = this.#runs.get(input.runId);
    const claimed = current
      ? runtimeSecretRetirementDispatchAttempt(current, input)
      : undefined;
    if (!claimed) return Promise.resolve(false);
    // No await occurs between the read and write, so this is the in-memory
    // adapter's whole-row CAS linearization point.
    this.#runs.set(input.runId, preserveStoredRunManagementAuthority(claimed, current));
    return Promise.resolve(true);
  }

  putArtifactRecord(record: ArtifactRecord): Promise<ArtifactRecord> {
    this.#artifactRecords.set(record.id, record);
    return Promise.resolve(record);
  }

  listArtifactRecordsForRun(runId: string): Promise<readonly ArtifactRecord[]> {
    return Promise.resolve(
      Array.from(this.#artifactRecords.values())
        .filter((row) => row.runId === runId)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ),
    );
  }

  putWorkspace(workspace: Workspace): Promise<Workspace> {
    this.#financialPutWorkspace(workspace.id, workspace);
    if (!this.#workspaceManagement.has(workspace.id)) {
      this.#financialPutManagement(workspace.id, {
        workspaceId: workspace.id,
        managementState: "active",
        managementEpoch: 1,
      });
    }
    return Promise.resolve(workspace);
  }

  async createWorkspaceWithInitialOwner(workspace: Workspace, member: WorkspaceMember): Promise<Workspace | undefined> {
    validateWorkspaceInitialOwner(workspace, member);
    const existing = Array.from(this.#workspaces.values()).find((row) => row.handle === workspace.handle || row.id === workspace.id);
    if (existing) {
      return existing.handle === workspace.handle && this.isWorkspaceManagementAdmissionAllowed(existing.id) &&
        sharedWorkspaceCreationAllowed(existing, workspace, this.#workspaceMembers.get(workspaceMemberKey(existing.id, workspace.ownerUserId)))
        ? structuredClone(existing) : undefined;
    }
    // Validate before publishing either row; a colliding member identity must
    // never leave a newly created Workspace without its initial authority.
    if (this.#workspaceMembers.has(workspaceMemberKey(workspace.id, member.accountId)) ||
      Array.from(this.#workspaceMembers.values()).some((row) => row.id === member.id)) throw new Error("Workspace member identity already exists");
    this.#financialPutWorkspace(workspace.id, structuredClone(workspace));
    this.#financialPutManagement(workspace.id, { workspaceId: workspace.id, managementState: "active", managementEpoch: 1 });
    this.#financialPutMember(workspaceMemberKey(workspace.id, member.accountId), structuredClone(member));
    return structuredClone(workspace);
  }

  async deleteWorkspace(id: string, expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority): Promise<boolean> {
    if (expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAdmission(
        this.#workspaces.has(id) ? this.#workspaceManagement.get(id) : undefined,
        id,
        expectedWorkspaceManagementAuthority,
      );
    }
    const existed = this.#financialDeleteWorkspace(id);
    this.#workspaceManagement.delete(id);
    return Promise.resolve(existed);
  }

  async deleteWorkspaceExclusive(input: DeleteWorkspaceExclusiveInput): Promise<DeleteWorkspaceExclusiveResult> {
    const { expectedWorkspace, expectedWorkspaceManagementAuthority } = structuredClone(input);
    assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, expectedWorkspace.id);
    // Single synchronous boundary: no await between the emptiness reads and
    // the row deletes, so a concurrent in-process creation cannot interleave.
    const current = this.#workspaces.get(expectedWorkspace.id);
    if (current === undefined) return { status: "not_found" };
    if (stableStringify(current) !== stableStringify(expectedWorkspace)) return { status: "conflict" };
    if (input.requireCurrentMembership && (!input.expectedActor ||
      input.expectedActor.workspaceId !== expectedWorkspace.id || !isCanonicalActiveWorkspaceOwner(input.expectedActor) ||
      stableStringify(this.#workspaceMembers.get(workspaceMemberKey(expectedWorkspace.id, input.expectedActor.accountId))) !== stableStringify(input.expectedActor))) {
      return { status: "conflict" };
    }
    try {
      assertWorkspaceManagementAdmission(
        this.#workspaceManagement.get(expectedWorkspace.id),
        expectedWorkspace.id,
        expectedWorkspaceManagementAuthority,
      );
    } catch (error) {
      if (error instanceof WorkspaceManagementAdmissionConflictError) return { status: "conflict" };
      throw error;
    }
    const blockers: string[] = [];
    for (const capsule of this.#capsules.values()) {
      if (capsule.workspaceId === expectedWorkspace.id && capsule.status !== "destroyed") {
        blockers.push("capsule_exists");
        break;
      }
    }
    for (const source of this.#sources.values()) {
      if (source.workspaceId === expectedWorkspace.id) {
        blockers.push("source_exists");
        break;
      }
    }
    for (const run of this.#runs.values()) {
      if (run.workspaceId === expectedWorkspace.id && runIsInFlight(run.status)) {
        blockers.push("run_in_flight");
        break;
      }
    }
    for (const event of this.#usageEvents.values()) {
      if (event.workspaceId === expectedWorkspace.id) {
        blockers.push("usage_exists");
        break;
      }
    }
    for (const record of this.#backupRecords.values()) {
      if (record.workspaceId === expectedWorkspace.id) {
        blockers.push("backup_exists");
        break;
      }
    }
    if (blockers.length > 0) return { status: "blocked", blockers };
    this.#financialDeleteWorkspace(expectedWorkspace.id);
    for (const [key, member] of [...this.#workspaceMembers]) {
      if (member.workspaceId === expectedWorkspace.id) this.#financialDeleteMember(key);
    }
    this.#workspaceManagement.delete(expectedWorkspace.id);
    return { status: "deleted" };
  }

  async replaceWorkspace(input: WorkspaceReplacementInput): Promise<boolean> {
    return this.#replaceWorkspace(input);
  }

  #replaceWorkspace(input: WorkspaceReplacementInput): boolean {
    validateWorkspaceReplacement(input);
    const { workspace, expectedWorkspace, expectedWorkspaceManagementAuthority } = input;
    assertWorkspaceManagementAdmission(
      this.#workspaceManagement.get(workspace.id),
      workspace.id,
      expectedWorkspaceManagementAuthority,
    );
    const current = this.#workspaces.get(workspace.id);
    if (current === undefined || stableStringify(current) !== stableStringify(expectedWorkspace)) {
      return false;
    }
    this.#financialPutWorkspace(workspace.id, structuredClone(workspace));
    return true;
  }

  async replaceWorkspaceForAccount(input: WorkspaceAccountReplacementInput): Promise<boolean> {
    validateWorkspaceReplacement(input);
    assertWorkspaceManagementAdmission(
      this.#workspaceManagement.get(input.workspace.id), input.workspace.id,
      input.expectedWorkspaceManagementAuthority,
    );
    if (!workspaceAccountReplacementAllowed(input)) return false;
    if ((input.requireCurrentMembership || input.expectedWorkspace.ownerUserId !== input.actorAccountId) &&
      stableStringify(this.#workspaceMembers.get(workspaceMemberKey(input.workspace.id, input.actorAccountId))) !==
        stableStringify(input.expectedActor)
    ) return false;
    return this.#replaceWorkspace(input);
  }

  isWorkspaceManagementAdmissionAllowed(
    workspaceId: string,
    expected?: WorkspaceManagementAuthority,
  ): boolean {
    if (expected !== undefined) {
      assertWorkspaceManagementAuthorityInput(expected, expected.workspaceId);
    }
    const current = this.#workspaceManagement.get(workspaceId);
    return this.#workspaces.has(workspaceId) &&
      current?.workspaceId === workspaceId &&
      current.managementState === "active" &&
      (expected === undefined ||
        (expected.workspaceId === workspaceId &&
          expected.managementEpoch === current.managementEpoch));
  }

  isWorkspaceManagementDraining(
    expected: FreezeWorkspaceManagementExpectation,
  ): boolean {
    assertWorkspaceFreezeExpectation(expected);
    const current = this.#workspaceManagement.get(expected.workspaceId);
    return this.#workspaces.has(expected.workspaceId) &&
      current?.workspaceId === expected.workspaceId &&
      current.managementState === "draining" &&
      current.managementEpoch === expected.managementEpoch;
  }

  getWorkspaceManagement(
    workspaceId: string,
  ): Promise<WorkspaceManagement | undefined> {
    if (!this.#workspaces.has(workspaceId)) return Promise.resolve(undefined);
    const current = this.#workspaceManagement.get(workspaceId);
    if (current) return Promise.resolve({ ...current });
    const initial: WorkspaceManagement = {
      workspaceId,
      managementState: "active",
      managementEpoch: 1,
    };
    this.#financialPutManagement(workspaceId, initial);
    return Promise.resolve({ ...initial });
  }

  async beginWorkspaceDraining(
    workspaceId: string,
    expected: WorkspaceManagementAuthority,
  ): Promise<BeginWorkspaceDrainingResult> {
    assertWorkspaceManagementAuthorityInput(expected, workspaceId);
    if (!this.#workspaces.has(workspaceId)) {
      return Promise.resolve({ status: "not_found" });
    }
    const current = this.#workspaceManagement.get(workspaceId) ?? {
      workspaceId,
      managementState: "active" as const,
      managementEpoch: 1,
    };
    if (
      current.managementState === "active" &&
      current.managementEpoch === expected.managementEpoch
    ) {
      if (current.managementEpoch >= Number.MAX_SAFE_INTEGER) {
        return Promise.reject(
          new TypeError(
            `Workspace ${workspaceId} management epoch cannot advance safely`,
          ),
        );
      }
      const draining: WorkspaceManagement = {
        workspaceId,
        managementState: "draining",
        managementEpoch: current.managementEpoch + 1,
      };
      this.#financialPutManagement(workspaceId, draining);
      return Promise.resolve({ status: "started", management: { ...draining } });
    }
    if (
      current.managementState === "draining" &&
      current.managementEpoch === expected.managementEpoch + 1
    ) {
      return Promise.resolve({ status: "existing", management: { ...current } });
    }
    return Promise.resolve({ status: "conflict", management: { ...current } });
  }

  async freezeWorkspaceManagementIfQuiescent(
    expectedInput: FreezeWorkspaceManagementExpectation,
  ): Promise<FreezeWorkspaceManagementResult> {
    const expected = structuredClone(expectedInput);
    assertWorkspaceFreezeExpectation(expected);
    const { workspaceId } = expected;
    if (!this.#workspaces.has(workspaceId)) return { status: "not_found" };
    const management = this.#workspaceManagement.get(workspaceId) ?? {
      workspaceId, managementState: "active" as const, managementEpoch: 1,
    };
    if (management.managementEpoch !== expected.managementEpoch) {
      return { status: "conflict", management: { ...management } };
    }
    if (management.managementState === "frozen") {
      return { status: "existing", management: { ...management } };
    }
    if (management.managementState !== "draining") {
      return { status: "conflict", management: { ...management } };
    }
    if (!this.#gitInstallPlanStore) {
      throw new TypeError("Workspace freeze requires the paired in-memory Git store");
    }
    const ledgers = {
      runs: this.#runs,
      stateVersions: this.#stateVersions,
      interfaceIntents: this.#capsuleInterfaceMaterializationIntents,
    };
    // No await between any ledger observation and the management-state CAS.
    let blocked = this.#gitInstallPlanStore.hasWorkspaceManagementBlockersNow(workspaceId);
    for (const [id, run] of this.#runs) {
      if (run.workspaceId !== workspaceId) continue;
      if (id !== run.id || this.#runLeases.has(id) || runBlocksWorkspaceManagement(run, ledgers)) {
        blocked = true;
        break;
      }
    }
    if (!blocked) {
      for (const [id, intent] of this.#capsuleInterfaceMaterializationIntents) {
        if (intent.workspaceId === workspaceId &&
          (id !== intent.id || interfaceIntentBlocksWorkspaceManagement(intent, ledgers))) {
          blocked = true;
          break;
        }
      }
    }
    if (blocked) return { status: "blocked", management: { ...management } };
    const frozen: WorkspaceManagement = { ...management, managementState: "frozen" };
    this.#financialPutManagement(workspaceId, frozen);
    return { status: "frozen", management: { ...frozen } };
  }

  claimPersonalWorkspaceBootstrap(
    ownerUserId: string,
    candidate: Workspace,
    initialOwnerMember?: WorkspaceMember,
  ): Promise<Workspace | undefined> {
    if (initialOwnerMember) validatePersonalWorkspaceBootstrapOwnerMember(ownerUserId, candidate, initialOwnerMember);
    const claimedId = this.#personalWorkspaceBootstrapIds.get(ownerUserId);
    if (claimedId !== undefined) {
      const claimed = this.#workspaces.get(claimedId);
      if (!claimed) {
        return Promise.reject(
          new Error("personal Workspace bootstrap claim is dangling"),
        );
      }
      return Promise.resolve(claimed);
    }

    const adoptable = Array.from(this.#workspaces.values())
      .filter(
        (workspace) =>
          workspace.ownerUserId === ownerUserId &&
          workspace.type === "personal",
      )
      .sort(
        (left, right) =>
          left.createdAt.localeCompare(right.createdAt) ||
          left.id.localeCompare(right.id),
      )[0];
    if (adoptable) {
      this.#personalWorkspaceBootstrapIds.set(ownerUserId, adoptable.id);
      if (!this.#workspaceManagement.has(adoptable.id)) {
        this.#financialPutManagement(adoptable.id, {
          workspaceId: adoptable.id,
          managementState: "active",
          managementEpoch: 1,
        });
      }
      return Promise.resolve(adoptable);
    }

    if (
      this.#workspaces.has(candidate.id) ||
      Array.from(this.#workspaces.values()).some(
        (workspace) => workspace.handle === candidate.handle,
      )
    ) {
      return Promise.resolve(undefined);
    }
    if (initialOwnerMember && Array.from(this.#workspaceMembers.values()).some((row) => row.id === initialOwnerMember.id)) {
      return Promise.reject(new Error("Initial personal Workspace member identity is occupied"));
    }
    this.#financialPutWorkspace(candidate.id, candidate);
    this.#financialPutManagement(candidate.id, {
      workspaceId: candidate.id,
      managementState: "active",
      managementEpoch: 1,
    });
    this.#personalWorkspaceBootstrapIds.set(ownerUserId, candidate.id);
    if (initialOwnerMember) this.#financialPutMember(
      workspaceMemberKey(candidate.id, ownerUserId), structuredClone(initialOwnerMember),
    );
    return Promise.resolve(candidate);
  }

  getWorkspace(id: string): Promise<Workspace | undefined> {
    return Promise.resolve(this.#workspaces.get(id));
  }

  listWorkspacesByIds(ids: readonly string[]): Promise<readonly Workspace[]> {
    return Promise.resolve(
      ids
        .map((id) => this.#workspaces.get(id))
        .filter((row): row is Workspace => row !== undefined),
    );
  }

  getWorkspaceByHandle(handle: string): Promise<Workspace | undefined> {
    return Promise.resolve(
      Array.from(this.#workspaces.values()).find(
        (row) => row.handle === handle,
      ),
    );
  }

  listWorkspaces(): Promise<readonly Workspace[]> {
    return Promise.resolve(
      Array.from(this.#workspaces.values()).sort(
        (a, b) =>
          a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      ),
    );
  }

  listWorkspacesPage(params: PageParams): Promise<Page<Workspace>> {
    return Promise.resolve(
      pageSorted(
        Array.from(this.#workspaces.values()).sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ),
        params,
      ),
    );
  }

  listWorkspacesByOwner(ownerUserId: string): Promise<readonly Workspace[]> {
    return Promise.resolve(
      Array.from(this.#workspaces.values())
        .filter((row) => row.ownerUserId === ownerUserId)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ),
    );
  }

  putWorkspaceMember(member: WorkspaceMember): Promise<WorkspaceMember> {
    this.#financialPutMember(
      workspaceMemberKey(member.workspaceId, member.accountId),
      member,
    );
    return Promise.resolve(member);
  }

  async mutateWorkspaceMember(input: WorkspaceMemberMutationInput): Promise<boolean> {
    validateWorkspaceMemberReplacement(input);
    assertWorkspaceManagementAdmission(
      this.#workspaceManagement.get(input.member.workspaceId), input.member.workspaceId,
      input.expectedWorkspaceManagementAuthority,
    );
    if (!workspaceMemberMutationAllowed(input) ||
      !this.#workspaceMemberReplacementMatches(input) ||
      stableStringify(this.#workspaceMembers.get(workspaceMemberKey(input.member.workspaceId, input.expectedActor.accountId))) !==
        stableStringify(input.expectedActor)
    ) return false;
    if (workspaceMemberMutationDropsOwner(input) && !Array.from(this.#workspaceMembers.values()).some((row) =>
      row.workspaceId === input.member.workspaceId && row.accountId !== input.member.accountId &&
      isCanonicalActiveWorkspaceOwner(row)
    )) return false;
    this.#financialPutMember(workspaceMemberKey(input.member.workspaceId, input.member.accountId), structuredClone(input.member));
    return true;
  }

  async repairWorkspaceOwnerMember(input: WorkspaceOwnerMemberRepairInput): Promise<boolean> {
    validateWorkspaceOwnerMemberRepair(input);
    assertWorkspaceManagementAdmission(
      this.#workspaceManagement.get(input.member.workspaceId), input.member.workspaceId,
      input.expectedWorkspaceManagementAuthority,
    );
    if (!this.#workspaceMemberReplacementMatches(input)) return false;
    this.#financialPutMember(workspaceMemberKey(input.member.workspaceId, input.member.accountId), structuredClone(input.member));
    return true;
  }

  #workspaceMemberReplacementMatches(input: WorkspaceOwnerMemberRepairInput): boolean {
    return stableStringify(this.#workspaces.get(input.member.workspaceId)) === stableStringify(input.expectedWorkspace) &&
      stableStringify(this.#workspaceMembers.get(workspaceMemberKey(input.member.workspaceId, input.member.accountId))) ===
        stableStringify(input.expectedMember);
  }

  getWorkspaceMember(
    workspaceId: string,
    accountId: string,
  ): Promise<WorkspaceMember | undefined> {
    return Promise.resolve(
      this.#workspaceMembers.get(workspaceMemberKey(workspaceId, accountId)),
    );
  }

  getWorkspaceBillingBindingIntent(workspaceId: string): Promise<StoredWorkspaceBillingBindingIntent | undefined> {
    const record = this.#workspaceBillingIntents.get(workspaceId);
    return Promise.resolve(record ? structuredClone(record) : undefined);
  }

  getWorkspaceBillingBinding(workspaceId: string): Promise<WorkspaceBillingBinding | undefined> {
    const record = this.#workspaceBillingBindings.get(workspaceId);
    return Promise.resolve(record ? structuredClone(record) : undefined);
  }

  prepareWorkspaceBillingBinding(intent: StoredWorkspaceBillingBindingIntent): Promise<WorkspaceBillingBindingMutationResult<StoredWorkspaceBillingBindingIntent>> {
    intent = structuredClone(intent);
    assertWorkspaceBillingIntent(intent);
    const current = this.#workspaceBillingIntents.get(intent.workspaceId);
    if (current && !workspaceBillingPreparationMatches(current, intent)) return Promise.resolve({ status: "conflict" });
    if (!this.#workspaceBillingAuthorityMatches(intent) || (current && !this.#workspaceBillingAuthorityMatches(current))) return Promise.resolve({ status: "refused" });
    if (current) return Promise.resolve({ status: "existing", record: structuredClone(current) });
    if (Array.from(this.#workspaceBillingIntents.values()).some((row) => row.intentId === intent.intentId ||
      (row.billingAuthority === intent.billingAuthority && row.workspaceRef === intent.workspaceRef))) return Promise.resolve({ status: "conflict" });
    this.#workspaceBillingIntents.set(intent.workspaceId, intent);
    return Promise.resolve({ status: "created", record: structuredClone(intent) });
  }

  claimWorkspaceBillingBinding(input: WorkspaceBillingBindingClaimInput): Promise<WorkspaceBillingBindingMutationResult<WorkspaceBillingBinding>> {
    input = structuredClone(input);
    assertWorkspaceBillingClaim(input);
    const { expectedIntent, binding } = input;
    const intent = this.#workspaceBillingIntents.get(binding.workspaceId);
    if (!intent || stableStringify(intent) !== stableStringify(expectedIntent)) return Promise.resolve({ status: "conflict" });
    const existing = this.#workspaceBillingBindings.get(binding.workspaceId);
    if (existing && !workspaceBillingBindingMatches(existing, binding)) return Promise.resolve({ status: "conflict" });
    if (!this.#workspaceBillingAuthorityMatches(intent)) return Promise.resolve({ status: "refused" });
    if (existing) return Promise.resolve({ status: "existing", record: structuredClone(existing) });
    if (Array.from(this.#workspaceBillingBindings.values()).some((row) => row.billingAuthority === binding.billingAuthority &&
      (row.organizationRef === binding.organizationRef || row.workspaceRef === binding.workspaceRef))) return Promise.resolve({ status: "conflict" });
    this.#workspaceBillingBindings.set(binding.workspaceId, binding);
    return Promise.resolve({ status: "created", record: structuredClone(binding) });
  }

  #workspaceBillingAuthorityMatches(intent: StoredWorkspaceBillingBindingIntent): boolean {
    const workspace = this.#workspaces.get(intent.workspaceId);
    const management = this.#workspaceManagement.get(intent.workspaceId);
    const member = this.#workspaceMembers.get(workspaceMemberKey(intent.workspaceId, intent.actorAccountId));
    return stableStringify(workspace) === stableStringify(intent.originalWorkspace) &&
      management?.managementState === "active" && management.managementEpoch === intent.originalAuthority.managementEpoch &&
      stableStringify(member) === stableStringify(intent.originalActor) && member?.status === "active" &&
      (member.roles.includes("owner") || member.roles.includes("admin"));
  }

  listWorkspaceMembers(
    workspaceId: string,
  ): Promise<readonly WorkspaceMember[]> {
    return Promise.resolve(
      Array.from(this.#workspaceMembers.values())
        .filter((row) => row.workspaceId === workspaceId)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ),
    );
  }

  listWorkspaceMembersByAccount(
    accountId: string,
  ): Promise<readonly WorkspaceMember[]> {
    return Promise.resolve(
      Array.from(this.#workspaceMembers.values())
        .filter((row) => row.accountId === accountId)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ),
    );
  }

  listWorkspacesForAccountPage(
    accountId: string,
    params: AccountWorkspaceListParams,
  ): Promise<AccountWorkspacePage> {
    const includeArchived = params.includeArchived === true;
    const order = params.order ?? "created_asc";
    const workspaceIds = new Set(
      Array.from(this.#workspaceMembers.values())
        .filter(
          (member) =>
            member.accountId === accountId && member.status === "active",
        )
        .map((member) => member.workspaceId),
    );
    const all = Array.from(this.#workspaces.values()).filter(
      (workspace) =>
        workspaceIds.has(workspace.id) &&
        (includeArchived || !isArchivedWorkspace(workspace)),
    );
    all.sort(
      order === "updated_desc"
        ? compareWorkspaceUpdatedDesc
        : compareWorkspaceCreatedAsc,
    );

    const limit = clampPageLimit(params.limit);
    const cursor = decodeCursor(params.cursor);
    const afterCursor = cursor
      ? all.filter((workspace) =>
          workspaceAfterAccountCursor(workspace, order, cursor),
        )
      : all;
    const page = pageFromProbeBy(
      afterCursor.slice(0, limit + 1),
      limit,
      (workspace) => accountWorkspaceKeyset(workspace, order),
    );
    return Promise.resolve({
      ...page,
      ...(params.includeTotal === false ? {} : { total: all.length }),
    });
  }

  putProject(project: Project): Promise<Project> {
    this.#projects.set(project.id, project);
    return Promise.resolve(project);
  }

  async createProjectRecord(input: ProjectCreationInput): Promise<ProjectCreationResult> {
    const { project, expectedWorkspaceManagementAuthority } = input;
    if (expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, project.workspaceId);
    }
    const current = this.#projects.get(project.id);
    if (current !== undefined) {
      return stableStringify(current) === stableStringify(project)
        ? { status: "replayed", project: current }
        : { status: "conflict" };
    }
    if (Array.from(this.#projects.values()).some(
      (existing) => existing.workspaceId === project.workspaceId && existing.slug === project.slug,
    )) {
      return { status: "conflict" };
    }
    assertWorkspaceManagementAdmission(
      this.#workspaces.has(project.workspaceId) ? this.#workspaceManagement.get(project.workspaceId) : undefined,
      project.workspaceId,
      expectedWorkspaceManagementAuthority,
    );
    // Workspace admission, slug uniqueness and publication share one synchronous section.
    const created = structuredClone(project);
    this.#projects.set(created.id, created);
    return { status: "created", project: created };
  }

  getProject(id: string): Promise<Project | undefined> {
    return Promise.resolve(this.#projects.get(id));
  }

  getProjectBySlug(
    workspaceId: string,
    slug: string,
  ): Promise<Project | undefined> {
    return Promise.resolve(
      Array.from(this.#projects.values()).find(
        (row) => row.workspaceId === workspaceId && row.slug === slug,
      ),
    );
  }

  listProjectsByWorkspace(workspaceId: string): Promise<readonly Project[]> {
    return Promise.resolve(
      Array.from(this.#projects.values())
        .filter((row) => row.workspaceId === workspaceId)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ),
    );
  }

  async putInstallConfig(config: InstallConfig): Promise<InstallConfig> {
    const stored = preserveStoredInstallConfigManagementAuthority(
      config,
      this.#installConfigs.get(config.id),
    );
    this.#installConfigs.set(config.id, structuredClone(stored));
    return structuredClone(publicStoredInstallConfig(stored));
  }

  async createInstallConfigIfAbsent(
    config: InstallConfig,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<boolean> {
    if (expectedWorkspaceManagementAuthority !== undefined) {
      if (config.workspaceId === undefined) {
        throw new TypeError(
          "Workspace-neutral InstallConfig cannot carry Workspace management authority",
        );
      }
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        config.workspaceId,
      );
    }
    if (this.#installConfigs.has(config.id)) return false;
    if (config.workspaceId !== undefined) {
      assertWorkspaceManagementAdmission(
        this.#workspaces.has(config.workspaceId)
          ? this.#workspaceManagement.get(config.workspaceId)
          : undefined,
        config.workspaceId,
        expectedWorkspaceManagementAuthority,
      );
    }
    // Admission and publication share one synchronous section.
    this.#installConfigs.set(
      config.id,
      structuredClone(storeInstallConfig(config, expectedWorkspaceManagementAuthority)),
    );
    return true;
  }

  replaceUnreferencedSharedInstallConfig(
    expected: InstallConfig,
    replacement: InstallConfig,
  ): Promise<boolean> {
    const current = this.#installConfigs.get(expected.id);
    if (
      current === undefined ||
      JSON.stringify(current) !== JSON.stringify(publicStoredInstallConfig(expected)) ||
      current.workspaceId !== undefined ||
      replacement.id !== expected.id ||
      replacement.workspaceId !== undefined ||
      Array.from(this.#capsules.values()).some(
        (capsule) => capsule.installConfigId === expected.id,
      )
    ) {
      return Promise.resolve(false);
    }
    this.#installConfigs.set(
      replacement.id,
      structuredClone(publicStoredInstallConfig(replacement)),
    );
    return Promise.resolve(true);
  }

  getInstallConfig(id: string): Promise<InstallConfig | undefined> {
    const stored = this.#installConfigs.get(id);
    return Promise.resolve(
      stored ? structuredClone(publicStoredInstallConfig(stored)) : undefined,
    );
  }

  getInstallConfigManagementAuthority(
    id: string,
  ): Promise<WorkspaceManagementAuthority | undefined> {
    const stored = this.#installConfigs.get(id);
    return Promise.resolve(stored ? installConfigManagementAuthority(stored) : undefined);
  }

  getInstallConfigsByIds(
    ids: readonly string[],
  ): Promise<readonly InstallConfig[]> {
    return Promise.resolve(
      ids
        .map((id) => this.#installConfigs.get(id))
        .filter((row): row is InstallConfig => row !== undefined)
        .map((row) => structuredClone(publicStoredInstallConfig(row))),
    );
  }

  listInstallConfigs(workspaceId?: string): Promise<readonly InstallConfig[]> {
    const rows = Array.from(this.#installConfigs.values());
    const filtered =
      workspaceId === undefined
        ? rows
        : rows.filter((row) => row.workspaceId === workspaceId);
    return Promise.resolve(
      filtered.sort(
        (a, b) =>
          a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      ).map((row) => structuredClone(publicStoredInstallConfig(row))),
    );
  }

  listSharedInstallConfigs(): Promise<readonly InstallConfig[]> {
    return Promise.resolve(
      Array.from(this.#installConfigs.values())
        .filter((row) => row.workspaceId === undefined)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ).map((row) => structuredClone(publicStoredInstallConfig(row))),
    );
  }

  async listInstallConfigsPage(
    workspaceId: string,
    params: PageParams,
  ): Promise<Page<InstallConfig>> {
    return pageSorted(
      Array.from(this.#installConfigs.values())
        .filter((row) => row.workspaceId === workspaceId)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ).map((row) => structuredClone(publicStoredInstallConfig(row))),
      params,
    );
  }

  async listSharedInstallConfigsPage(
    params: PageParams,
  ): Promise<Page<InstallConfig>> {
    return pageSorted(
      Array.from(this.#installConfigs.values())
        .filter((row) => row.workspaceId === undefined)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ).map((row) => structuredClone(publicStoredInstallConfig(row))),
      params,
    );
  }

  putCapsule(capsuleInput: Capsule): Promise<Capsule> {
    const capsule = normalizeCapsule(capsuleWithoutOwnership(capsuleInput));
    for (const existing of this.#capsules.values()) {
      if (
        existing.id !== capsule.id &&
        existing.status !== "destroyed" &&
        capsule.status !== "destroyed" &&
        existing.projectId === capsule.projectId &&
        existing.name === capsule.name &&
        existing.environment === capsule.environment
      ) {
        return Promise.reject(
          new Error(
            `capsule unique(project_id, name, environment) violated: ` +
              `${capsule.projectId}/${capsule.name} ` +
              `(${capsule.environment})`,
          ),
        );
      }
    }
    this.#setCapsule(capsule);
    return Promise.resolve(capsule);
  }

  /** In-memory implementation of the same separate physical tuple as SQL/D1. */
  getCapsuleOwnership(capsuleId: string): CapsuleOwnership | undefined {
    const record = this.#capsuleOwnership.get(capsuleId);
    return record ? structuredClone(record) : undefined;
  }

  #capsuleForAppAdmission(capsuleId: string): Capsule | undefined {
    return capsuleWithOwnershipForAdmission(
      this.#capsules.get(capsuleId), this.#capsuleOwnership.get(capsuleId),
    );
  }

  setCapsuleOwnership(record: CapsuleOwnership, onlyIfMissing = false, expectedOwnershipEpoch?: number): boolean {
    const current = this.#capsuleOwnership.get(record.capsuleId);
    if (!this.#capsules.has(record.capsuleId) || (onlyIfMissing && current) ||
      (expectedOwnershipEpoch !== undefined && (current?.ownershipEpoch ?? 0) !== expectedOwnershipEpoch)) return false;
    this.#capsuleOwnership.set(record.capsuleId, structuredClone(record));
    return true;
  }

  createCapsuleInitialAuthority(
    input: CapsuleInitialAuthorityInput,
  ): Promise<CapsuleInitialAuthorityResult> {
    if (input.expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(input.expectedWorkspaceManagementAuthority, input.capsule.workspaceId);
    }
    const { providerBindingSet } = input;
    const installConfig = publicStoredInstallConfig(input.installConfig);
    const capsule = normalizeCapsule(capsuleWithoutOwnership(input.capsule));
    const ownership = input.initialOwnership;
    if (ownership && ownership.capsuleId !== capsule.id) return Promise.resolve({ status: "conflict" });
    const exact =
      installConfig.id === capsule.installConfigId &&
      installConfig.workspaceId === capsule.workspaceId &&
      providerBindingSet.workspaceId === capsule.workspaceId &&
      providerBindingSet.capsuleId === capsule.id &&
      providerBindingSet.environment === capsule.environment;
    if (!exact) return Promise.resolve({ status: "conflict" });

    const existingConfig = this.#installConfigs.get(installConfig.id);
    const existingCapsule = this.#capsules.get(capsule.id);
    const existingBinding = this.#providerBindingSets.get(providerBindingSet.id);
    const existingBindingSlot = memoryProviderBindingSetForCapsule(
      this.#providerBindingSets,
      capsule.id,
      capsule.environment,
    );
    if (
      existingConfig ||
      existingCapsule ||
      existingBinding ||
      existingBindingSlot
    ) {
      const epoch = this.#capsuleExecutionAuthorityEpochs.get(capsule.id);
      return Promise.resolve(
        existingConfig &&
          existingCapsule &&
          existingBinding &&
          existingBindingSlot?.id === existingBinding.id &&
          epoch === 1 &&
          stableStringify(publicStoredInstallConfig(existingConfig)) === stableStringify(installConfig) &&
          stableStringify(capsuleWithScopeRef(existingCapsule)) ===
            stableStringify(capsuleWithScopeRef(capsule)) &&
          stableStringify(existingBinding) === stableStringify(providerBindingSet)
          ? { status: "replayed", capsule: existingCapsule }
          : { status: "conflict" },
      );
    }
    const source = this.#sources.get(capsule.sourceId);
    if (!source || source.workspaceId !== capsule.workspaceId ||
        source.status !== "active" || source.retiringAt !== undefined) {
      try {
        assertWorkspaceManagementAdmission(
          this.#workspaces.has(capsule.workspaceId)
            ? this.#workspaceManagement.get(capsule.workspaceId)
            : undefined,
          capsule.workspaceId,
          input.expectedWorkspaceManagementAuthority,
        );
      } catch (error) {
        return Promise.reject(error);
      }
      return Promise.resolve({ status: "conflict" });
    }
    if (source.ownerCapsuleId !== undefined && source.ownerCapsuleId !== capsule.id ||
      [...this.#capsules.values()].some((other) =>
        other.id !== capsule.id && other.workspaceId === capsule.workspaceId &&
        other.sourceId === capsule.sourceId)) {
      return Promise.resolve({ status: "source_owned_by_another_app" });
    }
    const duplicate = Array.from(this.#capsules.values()).some(
      (candidate) =>
        candidate.status !== "destroyed" &&
        candidate.projectId === capsule.projectId &&
        candidate.name === capsule.name &&
        candidate.environment === capsule.environment,
    );
    if (duplicate) return Promise.resolve({ status: "conflict" });
    try {
      assertWorkspaceManagementAdmission(
        this.#workspaces.has(capsule.workspaceId) ? this.#workspaceManagement.get(capsule.workspaceId) : undefined,
        capsule.workspaceId,
        input.expectedWorkspaceManagementAuthority,
      );
    } catch (error) {
      return Promise.reject(error);
    }
    if (source.ownerCapsuleId === undefined) {
      this.#sources.set(source.id, { ...source, ownerCapsuleId: capsule.id });
    }
    this.#installConfigs.set(installConfig.id, installConfig);
    this.#capsuleExecutionAuthorityEpochs.set(capsule.id, 1);
    this.#capsules.set(capsule.id, capsule);
    if (ownership) this.#capsuleOwnership.set(capsule.id, structuredClone(ownership));
    this.#providerBindingSets.set(providerBindingSet.id, providerBindingSet);
    // The Workspace's owner/admin people join a new app as members only when
    // the app's owner is the Workspace's owner. An app installed by someone
    // else is that person's alone (TASK-0118 P9.1-c).
    if (ownership && this.#workspaces.get(capsule.workspaceId)?.ownerUserId === ownership.ownerAccountId) {
      for (const member of this.#workspaceMembers.values()) {
        if (member.workspaceId !== capsule.workspaceId || member.accountId === ownership.ownerAccountId ||
          member.status !== "active" || !member.roles.some((role) => role === "owner" || role === "admin")) continue;
        this.#capsuleMembers.set(`${capsule.id}\0${member.accountId}`, {
          capsuleId: capsule.id, accountId: member.accountId, status: "active",
          addedBy: ownership.ownerAccountId, createdAt: capsule.createdAt, updatedAt: capsule.createdAt,
        });
      }
    }
    return Promise.resolve({ status: "created", capsule });
  }

  listCapsuleMembers(capsuleId: string): readonly CapsuleMember[] {
    return [...this.#capsuleMembers.values()].filter((member) => member.capsuleId === capsuleId)
      .map((member) => structuredClone(member));
  }

  putCapsuleMember(member: CapsuleMember): boolean {
    const ownership = this.#capsuleOwnership.get(member.capsuleId);
    if (!ownership || ownership.ownerAccountId === member.accountId) return false;
    this.#capsuleMembers.set(`${member.capsuleId}\0${member.accountId}`, structuredClone(member));
    return true;
  }

  deleteCapsuleMember(capsuleId: string, accountId: string): boolean {
    return this.#capsuleMembers.delete(`${capsuleId}\0${accountId}`);
  }

  #setCapsule(capsule: Capsule): void {
    const previous = this.#capsules.get(capsule.id);
    const epoch = this.#capsuleExecutionAuthorityEpochs.get(capsule.id) ?? 1;
    this.#capsuleExecutionAuthorityEpochs.set(
      capsule.id,
      previous !== undefined &&
        previous.status !== "destroyed" &&
        capsule.status === "destroyed"
        ? epoch + 1
        : epoch,
    );
    this.#capsules.set(capsule.id, capsule);
  }

  resolveCapsuleExecutionAuthority(
    workspaceId: string,
    capsuleId: string,
  ): Promise<CapsuleExecutionAuthority | undefined> {
    return Promise.resolve(
      this.#resolveCapsuleExecutionAuthority(workspaceId, capsuleId),
    );
  }

  resolveCapsuleExecutionAuthorities(
    inputs: readonly CapsuleExecutionAuthorityInput[],
  ): Promise<readonly (CapsuleExecutionAuthority | undefined)[]> {
    return Promise.resolve(
      inputs.map(({ workspaceId, capsuleId }) =>
        this.#resolveCapsuleExecutionAuthority(workspaceId, capsuleId),
      ),
    );
  }

  #resolveCapsuleExecutionAuthority(
    workspaceId: string,
    capsuleId: string,
  ): CapsuleExecutionAuthority | undefined {
    const capsule = this.#capsules.get(capsuleId);
    const safety = this.#capsuleRuntimeSafety(capsuleId);
    if (
      !capsule ||
      capsule.workspaceId !== workspaceId ||
      capsule.status === "destroyed" ||
      (safety !== undefined && safety.phase !== "safe")
    ) {
      return undefined;
    }
    return {
      workspaceId,
      capsuleId,
      executionAuthorityEpoch:
        this.#capsuleExecutionAuthorityEpochs.get(capsuleId) ?? 1,
    };
  }

  getCapsule(id: string): Promise<Capsule | undefined> {
    return Promise.resolve(this.#capsules.get(id));
  }

  async getCapsuleStorageRoot(id: string): Promise<string | undefined> {
    const capsule = this.#capsules.get(id);
    // Without a persisted root the legacy root is the one written under the
    // Capsule's frozen scope, never the live Workspace id. Async, so an
    // invalid scopeRef rejects as it does in the durable stores.
    return capsule ? this.#capsuleOwnership.get(id)?.storageRoot ??
      `workspaces/${capsuleScopeRef(capsule)}/capsules/${capsule.id}` : undefined;
  }

  getCapsulesByIds(ids: readonly string[]): Promise<readonly Capsule[]> {
    return Promise.resolve(
      ids
        .map((id) => this.#capsules.get(id))
        .filter((row): row is Capsule => row !== undefined),
    );
  }

  getCapsuleByName(
    projectId: string,
    name: string,
    environment: string,
  ): Promise<Capsule | undefined> {
    return Promise.resolve(
      Array.from(this.#capsules.values()).find(
        (row) =>
          row.status !== "destroyed" &&
          row.projectId === projectId &&
          row.name === name &&
          row.environment === environment,
      ),
    );
  }

  listDueCapsuleUninstalls(input: {
    readonly now: string;
    readonly limit: number;
  }): Promise<readonly Capsule[]> {
    const due = Array.from(this.#capsules.values())
      .filter(
        (row) =>
          row.status === "uninstalled" &&
          row.uninstall !== undefined &&
          row.uninstall.blockedReason === undefined &&
          row.uninstall.scheduledDestroyAt <= input.now &&
          this.#workspaceManagement.get(row.workspaceId)?.managementState ===
            "active",
      )
      .sort(
        (a, b) =>
          (a.uninstall!.lastFinalizeAttemptAt ?? a.uninstall!.scheduledDestroyAt).localeCompare(
            b.uninstall!.lastFinalizeAttemptAt ?? b.uninstall!.scheduledDestroyAt,
          ) || a.id.localeCompare(b.id),
      );
    return Promise.resolve(due.slice(0, Math.max(0, input.limit)));
  }

  listCapsulesForSource(workspaceId: string, sourceId: string): Promise<readonly Capsule[]> {
    return Promise.resolve([...this.#capsules.values()]
      .filter((capsule) => capsule.workspaceId === workspaceId && capsule.sourceId === sourceId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)));
  }

  listCapsules(workspaceId?: string): Promise<readonly Capsule[]> {
    const rows = Array.from(this.#capsules.values());
    const filtered =
      workspaceId === undefined
        ? rows
        : rows.filter((row) => row.workspaceId === workspaceId);
    return Promise.resolve(
      filtered.sort(
        (a, b) =>
          a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      ),
    );
  }

  listCapsulesForScheduledSweep(limit: number): Promise<readonly Capsule[]> {
    const boundedLimit = Number.isFinite(limit) ? Math.max(0, Math.floor(limit)) : 0;
    const eligible = Array.from(this.#capsules.values())
      .filter((capsule) => SCHEDULED_SWEEP_CAPSULE_STATUSES.has(capsule.status))
      .sort((a, b) => compareSweepPosition(
        { createdAt: a.createdAt, id: a.id },
        { createdAt: b.createdAt, id: b.id },
      ));
    return Promise.resolve(
      this.#takeScheduledSweepPage(
        "active_capsules",
        eligible,
        boundedLimit,
        (capsule) => ({ createdAt: capsule.createdAt, id: capsule.id }),
      ),
    );
  }

  #takeScheduledSweepPage<T>(
    lane: "active_capsules" | "recoverable_runs",
    rows: readonly T[],
    limit: number,
    position: (row: T) => ScheduledSweepCursorPosition,
  ): T[] {
    if (limit <= 0) return [];
    if (rows.length === 0) {
      this.#scheduledSweepCursors.delete(lane);
      return [];
    }
    const lap = this.#scheduledSweepCursors.get(lane);
    const after = lap
      ? rows.filter((row) =>
        compareSweepPosition(position(row), lap.cursor) > 0 &&
        compareSweepPosition(position(row), lap.upper) <= 0
      )
      : [];
    // When the current lap reaches its end, the next bounded page starts a new lap.
    const continuing = after.length > 0;
    const page = (continuing ? after : rows).slice(0, limit);
    const tail = page.at(-1);
    if (tail) this.#scheduledSweepCursors.set(lane, {
      cursor: position(tail),
      upper: continuing ? lap!.upper : position(rows[rows.length - 1]!),
    });
    return page;
  }

  async listCapsulesPage(
    workspaceId: string,
    params: CapsuleListPageParams,
    viewer?: AppListViewer,
  ): Promise<Page<Capsule>> {
    const hidden = viewer ? this.#appListHidden(viewer) : undefined;
    const rows = (await this.listCapsules(workspaceId)).filter((row) => !hidden?.capsule(row.id));
    const visibleRows =
      params.includeDestroyed === false
        ? rows.filter((row) => row.status !== "destroyed")
        : rows;
    return pageSorted(visibleRows, params);
  }

  /** The memory mirror of the list rule in app-ownership/list-visibility.ts. */
  #appListHidden(viewer: AppListViewer) {
    const capsule = (id: string | undefined): boolean => !!id &&
      appHiddenFromViewer(viewer, id, this.#capsuleOwnership.get(id)?.ownerAccountId,
        () => this.#capsuleMembers.get(`${id}\0${viewer.accountId}`)?.status === "active");
    const liveApps = (workspaceId: string, sourceId?: string) => [...this.#capsules.values()].filter((row) =>
      row.workspaceId === workspaceId && row.status !== "destroyed" && (sourceId === undefined || row.sourceId === sourceId));
    const source = (row: StoredSource | undefined): boolean => {
      if (!row) return false;
      if (typeof row.ownerCapsuleId === "string" && row.ownerCapsuleId) return capsule(row.ownerCapsuleId);
      return liveApps(row.workspaceId, row.id).some((app) => capsule(app.id));
    };
    const run = (row: StoredRunRecord): boolean => {
      const fields = row as {
        readonly capsuleId?: string; readonly planRunId?: string; readonly sourceId?: string;
        readonly subject?: { readonly kind?: string; readonly id?: string };
      };
      const planCapsuleId = fields.planRunId
        ? (this.#runs.get(fields.planRunId) as { readonly capsuleId?: string } | undefined)?.capsuleId
        : undefined;
      const capsuleId = fields.capsuleId || (fields.subject?.kind === "capsule" ? fields.subject.id : undefined) ||
        planCapsuleId;
      if (capsuleId) return capsule(capsuleId);
      const sourceId = fields.sourceId || (fields.subject?.kind === "source" ? fields.subject.id : undefined);
      return sourceId ? source(this.#sources.get(sourceId)) : false;
    };
    return {
      capsule,
      run,
      source,
      backup: (row: BackupRecord): boolean =>
        row.capsuleId ? capsule(row.capsuleId) : liveApps(row.workspaceId).some((app) => capsule(app.id)),
      usage: (row: UsageEvent): boolean => {
        if (row.capsuleId) return capsule(row.capsuleId);
        if (!row.runId) return false;
        const owning = this.#runs.get(row.runId);
        if (owning) return run(owning);
        // An unattributable event stays hidden while the Workspace has an owned app.
        return [...this.#capsules.values()].some((app) =>
          app.workspaceId === row.workspaceId && this.#capsuleOwnership.has(app.id));
      },
    };
  }

  getPublicHostReservation(
    hostname: string,
  ): Promise<PublicHostReservation | undefined> {
    return Promise.resolve(
      this.#publicHostReservations.get(hostname.toLowerCase()),
    );
  }

  releasePublicHostsForCapsule(capsuleId: string, now: string): Promise<void> {
    for (const [hostname, reservation] of this.#publicHostReservations) {
      if (
        reservation.capsuleId !== capsuleId ||
        reservation.status !== "reserved"
      ) {
        continue;
      }
      this.#publicHostReservations.set(hostname, {
        ...reservation,
        status: "released",
        updatedAt: now,
        releasedAt: now,
      });
    }
    return Promise.resolve();
  }

  patchCapsule(
    id: string,
    patch: CapsulePatch,
    guard?: CapsuleStateVersionGuard,
  ): Promise<Capsule | undefined> {
    const existing = this.#capsules.get(id);
    if (!existing) return Promise.resolve(undefined);
    if (
      guard !== undefined &&
      (existing.currentStateVersionId !== guard.currentStateVersionId ||
        (guard.status !== undefined && existing.status !== guard.status))
    ) {
      return Promise.reject(
        new CapsuleStateVersionGuardConflict({
          id,
          expectedCurrentStateVersionId: guard.currentStateVersionId,
          actualCurrentStateVersionId: existing.currentStateVersionId,
          expectedStatus: guard.status,
          actualStatus: existing.status,
        }),
      );
    }
    const updated = normalizeCapsule({ ...existing, ...patch });
    this.#setCapsule(updated);
    return Promise.resolve(updated);
  }

  markCapsuleStale(
    input: MarkCapsuleStaleCommand,
  ): Promise<MarkCapsuleStaleResult> {
    input = structuredClone(input);
    const current = this.#capsules.get(input.capsuleId);
    if (!current) return Promise.resolve({ kind: "not-found" });
    const management = this.#workspaceManagement.get(current.workspaceId);
    if (
      !this.#workspaces.has(current.workspaceId) ||
      !management ||
      (management.managementState !== "active" &&
        management.managementState !== "draining") ||
      stableStringify(current) !== stableStringify(input.expected)
    ) {
      return Promise.resolve({ kind: "conflict", current });
    }
    const updated = normalizeCapsule({
      ...current,
      status: "stale",
      updatedAt: input.updatedAt,
    });
    this.#setCapsule(updated);
    return Promise.resolve({ kind: "updated", capsule: updated });
  }

  updateCapsuleLifecycle(
    input: UpdateCapsuleLifecycleCommand,
  ): Promise<UpdateCapsuleLifecycleResult> {
    const current = this.#capsules.get(input.capsuleId);
    if (!current) return Promise.resolve({ kind: "not-found" });
    const epoch = this.#capsuleExecutionAuthorityEpochs.get(current.id) ?? 1;
    if (!capsuleLifecycleRevisionMatches(current, epoch, input.expected)) {
      if (capsuleLifecycleMutationAlreadyApplied(current, epoch, input)) {
        return Promise.resolve({ kind: "unchanged", capsule: current });
      }
      return Promise.resolve({ kind: "conflict", current });
    }
    if (input.mutation.kind === "auto-update-claim" && input.mutation.sourceSyncPlan) {
      const admission = input.mutation.sourceSyncPlan;
      if (!sourceSyncPlanAdmissionMatches(current, admission, this.#latestSourceSnapshotForLane(admission.snapshot)?.id) ||
          stableStringify(sourceSyncAutoUpdateTarget(this.#capsuleForAppAdmission(current.id), epoch)) !==
            stableStringify(admission.target)) return Promise.resolve({ kind: "conflict", current });
    }
    if (input.mutation.kind === "auto-update-retire" &&
        current.autoUpdateAttemptPlanRunId !== input.mutation.planRunId) {
      return Promise.resolve({ kind: "conflict", current });
    }
    if (!capsuleUninstallRevisionMatches(current, input.mutation)) {
      return Promise.resolve({ kind: "conflict", current });
    }
    if (capsuleLifecycleMutationAlreadyApplied(current, epoch, input)) {
      return Promise.resolve({ kind: "unchanged", capsule: current });
    }
    if (input.mutation.kind !== "public-origin-reservation") {
      const expectedAuthority =
        input.mutation.expectedWorkspaceManagementAuthority;
      // Runtime callers may still supply an older/malformed payload despite
      // the required TypeScript field. Missing authority fails closed while
      // an already-applied auto-update marker above remains a read-only replay.
      if (expectedAuthority === undefined) {
        return Promise.resolve({ kind: "conflict", current });
      }
      assertWorkspaceManagementAuthorityInput(
        expectedAuthority,
        expectedAuthority.workspaceId,
      );
      const management = this.#workspaceManagement.get(current.workspaceId);
      if (
        management === undefined ||
        management.managementState !== "active" ||
        expectedAuthority.workspaceId !== current.workspaceId ||
        expectedAuthority.managementEpoch !== management.managementEpoch
      ) {
        return Promise.resolve({ kind: "conflict", current });
      }
    }
    const appAuthority = capsuleUninstallAdmissionAuthority(input);
    if (appAuthority) {
      const ownership = this.#capsuleOwnership.get(current.id);
      if (!ownership || ownership.ownerAccountId !== appAuthority.ownerAccountId ||
        ownership.ownershipEpoch !== appAuthority.ownershipEpoch || ownership.managementState !== "active") {
        return Promise.resolve({ kind: "conflict", current });
      }
      if (appAuthority.requireCurrentMembership) {
        const workspace = this.#workspaces.get(current.workspaceId);
        if (!workspace || !workspaceAccountAuthorityAllowed({
          actorAccountId: appAuthority.ownerAccountId, expectedWorkspace: workspace,
          expectedActor: this.#workspaceMembers.get(workspaceMemberKey(current.workspaceId, appAuthority.ownerAccountId)),
          requireCurrentMembership: true,
        })) return Promise.resolve({ kind: "conflict", current });
      }
    }
    if (
      (input.mutation.kind === "status" &&
        ((input.mutation.status as Capsule["status"]) === "destroyed" ||
          (input.mutation.status as Capsule["status"]) === "uninstalled" ||
          current.status === "destroyed" ||
          current.status === "uninstalled")) ||
      (input.mutation.kind === "uninstall" && current.status === "destroyed")
    ) {
      // A destroyed Capsule is terminal. The dedicated abandonment command is
      // the only local path that may enter this state; malformed runtime
      // payloads must not bypass that boundary.
      return Promise.resolve({ kind: "conflict", current });
    }
    const updated = normalizeCapsule({
      ...current,
      ...capsuleLifecycleMutationPatch(input.mutation, input.updatedAt),
    });
    this.#setCapsule(updated);
    return Promise.resolve({ kind: "updated", capsule: updated });
  }

  commitCapsuleAbandonment(
    input: CommitCapsuleAbandonmentInput,
  ): Promise<CommitCapsuleAbandonmentResult> {
    input = structuredClone(input);
    assertCapsuleAbandonmentInput(input);
    const current = this.#capsules.get(input.capsuleId);
    if (!current) return Promise.resolve({ kind: "not-found" });
    const epoch = this.#capsuleExecutionAuthorityEpochs.get(current.id) ?? 1;
    const bindingCandidates = Array.from(this.#providerBindingSets.values())
      .filter(
        (candidate) =>
          candidate.capsuleId === current.id &&
          candidate.environment === current.environment,
      );
    const binding = bindingCandidates[0];

    // Replay is deliberately read-only and may be observed while the
    // Workspace is draining. A destroyed row with a binding is never a valid
    // replay and therefore cannot authorize cleanup of arbitrary rows.
    if (
      binding === undefined &&
      capsuleAbandonmentTerminalMatches(
        current,
        epoch,
        input.expected,
        input.updatedAt,
      )
    ) {
      return Promise.resolve({ kind: "unchanged", capsule: current });
    }
    if (
      current.status === "destroyed" ||
      current.workspaceId !== input.expected.workspaceId ||
      current.environment !== input.expected.environment ||
      !capsuleLifecycleRevisionMatches(current, epoch, input.expected) ||
      current.currentStateVersionId !== undefined ||
      current.currentStateGeneration !== 0
    ) {
      return Promise.resolve({ kind: "conflict", current });
    }
    if (
      bindingCandidates.some(
        (candidate) => !providerBindingSetTargetsCapsule(candidate, current),
      )
    ) {
      return Promise.resolve({ kind: "conflict", current });
    }
    const management = this.#workspaceManagement.get(current.workspaceId);
    if (
      management === undefined ||
      management.managementState !== "active" ||
      input.expectedWorkspaceManagementAuthority.workspaceId !==
        current.workspaceId ||
      input.expectedWorkspaceManagementAuthority.managementEpoch !==
        management.managementEpoch
    ) {
      return Promise.resolve({ kind: "conflict", current });
    }
    if (this.#capsuleRuntimeSafetyCandidate(current.id) !== undefined) {
      return Promise.resolve({ kind: "conflict", current });
    }
    const normalApplyInFlight = Array.from(this.#runs.values()).some(
      (row) =>
        isApplyRunRecord(row) &&
        row.capsuleId === current.id &&
        row.operation !== "destroy" &&
        (row.status === "queued" || row.status === "running"),
    );
    if (normalApplyInFlight) {
      return Promise.resolve({ kind: "conflict", current });
    }

    const updated = capsuleAbandonmentTerminalCapsule(current, input.updatedAt);
    if (bindingCandidates.length > 0) {
      for (const [key, candidate] of this.#providerBindingSets) {
        if (
          candidate.capsuleId === current.id &&
          candidate.environment === current.environment
        ) {
          this.#providerBindingSets.delete(key);
        }
      }
    }
    this.#setCapsule(updated);
    return Promise.resolve({ kind: "updated", capsule: updated });
  }

  getCapsuleExecutionAuthorityEpoch(
    capsuleId: string,
  ): Promise<number | undefined> {
    if (!this.#capsules.has(capsuleId)) return Promise.resolve(undefined);
    return Promise.resolve(
      this.#capsuleExecutionAuthorityEpochs.get(capsuleId) ?? 1,
    );
  }

  async rebindCapsuleInstallConfig(
    input: CapsuleInstallConfigRebindInput,
  ): Promise<CapsuleInstallConfigRebindResult> {
    const observedCapsule = this.#capsules.get(input.capsuleId);
    if (!observedCapsule) return { status: "not_found" };
    const suppliedWorkspaceManagementAuthority =
      input.expectedWorkspaceManagementAuthority;
    if (suppliedWorkspaceManagementAuthority !== undefined) {
      // Check the caller's captured authority against the Capsule's actual
      // Workspace before any asynchronous digest work. A mis-bound authority
      // is malformed input, not a normal CAS loss.
      assertWorkspaceManagementAuthorityInput(
        suppliedWorkspaceManagementAuthority,
        observedCapsule.workspaceId,
      );
    }
    // Keep a value snapshot rather than the caller's mutable object while the
    // digest promises below are in flight.
    const expectedWorkspaceManagementAuthority =
      suppliedWorkspaceManagementAuthority === undefined
        ? undefined
        : {
            workspaceId: suppliedWorkspaceManagementAuthority.workspaceId,
            managementState: "active" as const,
            managementEpoch:
              suppliedWorkspaceManagementAuthority.managementEpoch,
          };
    const observedWorkspaceManagement = this.#workspaceManagement.get(
      observedCapsule.workspaceId,
    );
    // Snapshot the active authority before the asynchronous digest calculations
    // below. The snapshot is deliberately retained through the final guard so
    // a draining -> active epoch change cannot bless stale preparation.
    const capturedWorkspaceManagementAuthority =
      observedWorkspaceManagement?.managementState === "active"
        ? {
            workspaceId: observedWorkspaceManagement.workspaceId,
            managementState: "active" as const,
            managementEpoch: observedWorkspaceManagement.managementEpoch,
          }
        : undefined;
    const observedTarget = this.#installConfigs.get(
      input.targetInstallConfigId,
    );
    const observedConfig = this.#installConfigs.get(
      observedCapsule.installConfigId,
    );
    const bindingReplacement = input.providerBindingSetReplacement;
    const observedBindingSet = bindingReplacement
      ? memoryProviderBindingSetForCapsule(
          this.#providerBindingSets,
          observedCapsule.id,
          observedCapsule.environment,
        )
      : undefined;
    const observedTargetBindingIdRow = bindingReplacement
      ? this.#providerBindingSets.get(bindingReplacement.target.id)
      : undefined;
    const recoveryProof = input.expected.committedPostApplyRecovery;
    const observedSafetyCandidate = this.#capsuleRuntimeSafetyCandidate(
      input.capsuleId,
    );
    const observedRecoveryRows = recoveryProof &&
        observedSafetyCandidate &&
        isApplyRunRecord(observedSafetyCandidate) &&
        observedSafetyCandidate.id === recoveryProof.failedApplyRunId
      ? memoryCommittedPostApplyRecoveryRows(
          this.#stateVersions,
          this.#outputs,
          observedSafetyCandidate,
          recoveryProof,
        )
      : undefined;
    const observedRecoveryRowsJson = observedRecoveryRows
      ? stableStringify(observedRecoveryRows)
      : undefined;
    const [
      observedConfigDigest,
      observedTargetDigest,
      observedRecoveryMatches,
      observedBindingSetAuthorityDigest,
      observedTargetBindingSetDigest,
    ] = await Promise.all([
      observedConfig ? stableJsonDigest(publicStoredInstallConfig(observedConfig)) : undefined,
      observedTarget ? stableJsonDigest(publicStoredInstallConfig(observedTarget)) : undefined,
      recoveryProof && observedRecoveryRows
        ? committedPostApplyRecoveryProofMatches(
            recoveryProof,
            observedCapsule,
            observedRecoveryRows,
          )
        : false,
      bindingReplacement
        ? providerBindingSetAuthorityDigest(observedBindingSet)
        : undefined,
      bindingReplacement
        ? stableJsonDigest(bindingReplacement.target)
        : undefined,
    ]);

    // stableJsonDigest is asynchronous. Re-read the authority row after that
    // await so two concurrent callers cannot both commit from the same stale
    // in-memory snapshot. No await occurs between this point and the write.
    const capsule = this.#capsules.get(input.capsuleId);
    if (!capsule) return { status: "not_found" };
    const target = this.#installConfigs.get(input.targetInstallConfigId);
    const currentBindingSet = bindingReplacement
      ? memoryProviderBindingSetForCapsule(
          this.#providerBindingSets,
          capsule.id,
          capsule.environment,
        )
      : undefined;
    const targetBindingIdRow = bindingReplacement
      ? this.#providerBindingSets.get(bindingReplacement.target.id)
      : undefined;
    if (
      !observedTarget ||
      target !== observedTarget ||
      observedTargetDigest !== input.expected.targetInstallConfigDigest ||
      !exactRecoveryProofsEqual(
        target.internal?.reAdoption?.committedPostApplyRecovery,
        recoveryProof,
      ) ||
      (bindingReplacement !== undefined &&
        (observedTargetBindingSetDigest !== bindingReplacement.targetDigest ||
          !providerBindingSetTargetsCapsule(
            bindingReplacement.target,
            capsule,
          ) ||
          (capsule.installConfigId !== input.targetInstallConfigId &&
            (targetBindingIdRow !== observedTargetBindingIdRow ||
              (targetBindingIdRow !== undefined &&
                targetBindingIdRow !== currentBindingSet)))))
    ) {
      return { status: "conflict", capsule };
    }
    if (capsule.installConfigId === input.targetInstallConfigId) {
      return bindingReplacement === undefined ||
          (currentBindingSet !== undefined &&
            stableStringify(currentBindingSet) ===
              stableStringify(bindingReplacement.target))
        ? { status: "replayed", capsule }
        : { status: "conflict", capsule };
    }
    const originalAuthority = installConfigManagementAuthority(target);
    if (installConfigRequiresManagementAuthority(target)) {
      if (originalAuthority === undefined) {
        throw new WorkspaceManagementAdmissionConflictError(capsule.workspaceId);
      }
      if (expectedWorkspaceManagementAuthority !== undefined) {
        assertWorkspaceManagementAdmission(
          originalAuthority,
          capsule.workspaceId,
          expectedWorkspaceManagementAuthority,
        );
      }
    }
    const currentConfig = this.#installConfigs.get(capsule.installConfigId);
    const epoch = this.#capsuleExecutionAuthorityEpochs.get(capsule.id) ?? 1;
    if (
      !observedConfig ||
      currentConfig !== observedConfig ||
      capsule.installConfigId !== observedCapsule.installConfigId ||
      capsule.installConfigId !== input.expected.installConfigId ||
      observedConfigDigest !== input.expected.installConfigDigest ||
      (bindingReplacement !== undefined &&
        ((currentBindingSet !== undefined &&
            !providerBindingSetTargetsCapsule(currentBindingSet, capsule)) ||
          currentBindingSet !== observedBindingSet ||
          observedBindingSetAuthorityDigest !==
            bindingReplacement.expectedCurrentAuthorityDigest)) ||
      capsule.currentStateGeneration !==
        input.expected.currentStateGeneration ||
      capsule.currentStateVersionId !==
        input.expected.currentStateVersionId ||
      capsule.status !== input.expected.status ||
      epoch !== input.expected.executionAuthorityEpoch
    ) {
      return { status: "conflict", capsule };
    }
    const currentSafetyCandidate = this.#capsuleRuntimeSafetyCandidate(
      capsule.id,
    );
    const runtimeSafety = currentSafetyCandidate
      ? capsuleRuntimeSafetyFromRun(currentSafetyCandidate)
      : undefined;
    const currentRecoveryRows = recoveryProof &&
        currentSafetyCandidate &&
        isApplyRunRecord(currentSafetyCandidate) &&
        currentSafetyCandidate.id === recoveryProof.failedApplyRunId
      ? memoryCommittedPostApplyRecoveryRows(
          this.#stateVersions,
          this.#outputs,
          currentSafetyCandidate,
          recoveryProof,
        )
      : undefined;
    const committedRecoveryStillMatches = Boolean(
      recoveryProof &&
        observedRecoveryMatches &&
        observedSafetyCandidate === currentSafetyCandidate &&
        observedRecoveryRowsJson !== undefined &&
        currentRecoveryRows &&
        stableStringify(currentRecoveryRows) === observedRecoveryRowsJson &&
        exactCommittedPostApplyRecoveryRowsMatch(capsule, currentRecoveryRows),
    );
    const runtimeSafetyPermitsRebind = recoveryProof === undefined
      ? runtimeSafety === undefined || runtimeSafety.phase === "safe"
      : runtimeSafety?.phase === "unknown" &&
        runtimeSafety.runType === "apply" &&
        runtimeSafety.runId === recoveryProof.failedApplyRunId &&
        committedRecoveryStillMatches;
    if (
      Array.from(this.#runs.values()).some((run) =>
        runBlocksCapsuleInstallConfigRebind(run, capsule.id, epoch),
      ) ||
      !runtimeSafetyPermitsRebind
    ) {
      return { status: "busy", capsule };
    }
    // All asynchronous preparation is complete. Re-check both the authority
    // captured at entry and the current row immediately before the synchronous
    // in-memory commit. Existing target replays returned above intentionally
    // bypass this new-admission guard.
    if (capturedWorkspaceManagementAuthority === undefined) {
      throw new WorkspaceManagementAdmissionConflictError(
        capsule.workspaceId,
      );
    }
    const effectiveAuthority =
      originalAuthority ?? expectedWorkspaceManagementAuthority;
    if (effectiveAuthority !== undefined) {
      assertWorkspaceManagementAdmission(
        observedWorkspaceManagement,
        capsule.workspaceId,
        effectiveAuthority,
      );
    }
    assertWorkspaceManagementAdmission(
      this.#workspaceManagement.get(capsule.workspaceId),
      capsule.workspaceId,
      capturedWorkspaceManagementAuthority,
    );
    const updated = normalizeCapsule({
      ...capsule,
      installConfigId: input.targetInstallConfigId,
      updatedAt: input.updatedAt,
    });
    const supersededIntents = [
      ...this.#capsuleInterfaceMaterializationIntents.entries(),
    ].flatMap(([id, intent]) =>
      intent.capsuleId === capsule.id && intent.status !== "completed"
        ? [[
            id,
            supersededCapsuleInterfaceMaterializationIntent(
              intent,
              input.updatedAt,
            ),
          ] as const]
        : []
    );
    const replacedBindingSetIds = bindingReplacement
      ? [...this.#providerBindingSets.entries()]
          .filter(([, existing]) =>
            existing.capsuleId === capsule.id &&
            existing.environment === capsule.environment
          )
          .map(([id]) => id)
      : [];
    // From the authority re-read above through these writes there is no await:
    // the epoch/config transition and retirement of every unresolved projection
    // obligation therefore form one in-memory commit boundary.
    for (const [id, intent] of supersededIntents) {
      this.#capsuleInterfaceMaterializationIntents.set(id, intent);
    }
    if (bindingReplacement) {
      for (const id of replacedBindingSetIds) {
        this.#providerBindingSets.delete(id);
      }
      this.#providerBindingSets.set(
        bindingReplacement.target.id,
        bindingReplacement.target,
      );
    }
    this.#capsuleExecutionAuthorityEpochs.set(capsule.id, epoch + 1);
    this.#capsules.set(capsule.id, updated);
    return { status: "updated", capsule: updated };
  }

  /**
   * In-memory commit. The store is single-threaded, so the sequential writes are
   * already atomic with respect to other awaits — there is no concurrent writer
   * to interleave. There is, however, NO rollback: if a write throws partway
   * (e.g. the guarded patch hits a conflict), the StateVersion /
   * Output already set into the maps stay set. The SQL and D1 backends
   * roll back / batch for true all-or-nothing; the in-memory store is dev/test
   * only and surfaces the error to the caller, which fails the run. To keep the
   * guard-conflict case torn-free even here, the guarded Capsule patch is
   * evaluated FIRST so a guard miss/conflict short-circuits before any
   * StateVersion / Output write lands.
   */
  async commitRunState(
    input: CommitRunStateInput,
  ): Promise<CommitRunStateResult> {
    await validateCommitRunStateInterfaceMaterializationIntent(input);
    const { capsulePatch } = input;
    if (
      input.applyRunTerminal &&
      input.applyRunLeaseToken !== undefined &&
      this.#runLeases.get(input.applyRunTerminal.id) !==
        input.applyRunLeaseToken
    ) {
      return { applyRunLeaseLost: true };
    }
    const existing = this.#capsules.get(capsulePatch.id);
    if (!existing) {
      return { capsule: undefined };
    }
    const guard = capsulePatch.guard;
    if (
      existing.currentStateVersionId !== guard.currentStateVersionId ||
      (guard.status !== undefined && existing.status !== guard.status)
    ) {
      throw new CapsuleStateVersionGuardConflict({
        id: capsulePatch.id,
        expectedCurrentStateVersionId: guard.currentStateVersionId,
        actualCurrentStateVersionId: existing.currentStateVersionId,
        expectedStatus: guard.status,
        actualStatus: existing.status,
      });
    }
    const intent = input.interfaceMaterializationIntent;
    if (intent) {
      const candidateKey = capsuleInterfaceMaterializationIntentContentKey(intent);
      const collisions = [
        this.#capsuleInterfaceMaterializationIntents.get(intent.id),
        ...[...this.#capsuleInterfaceMaterializationIntents.values()].filter(
          (current) =>
            current.applyRunId === intent.applyRunId ||
            (current.capsuleId === intent.capsuleId &&
              current.stateGeneration === intent.stateGeneration),
        ),
      ].filter(
        (current): current is CapsuleInterfaceMaterializationIntent =>
          current !== undefined,
      );
      if (
        collisions.some(
          (current) =>
            current.id !== intent.id ||
            capsuleInterfaceMaterializationIntentContentKey(current) !==
              candidateKey,
        )
      ) {
        throw new Error(
          "capsule Interface materialization intent identity/content conflict",
        );
      }
    }
    const currentApplyRun = input.applyRunTerminal && this.#runs.get(input.applyRunTerminal.id);
    const applyRunTerminal = input.applyRunTerminal && preserveStoredRunManagementAuthority(
      currentApplyRun && isApplyRunRecord(currentApplyRun)
        ? mergeRunAuditEvents(input.applyRunTerminal, currentApplyRun)
        : input.applyRunTerminal,
      currentApplyRun);
    const currentPlan = input.planRunApplied && this.#runs.get(input.planRunApplied.id);
    const pendingAutoApplyRunId = currentPlan && isPlanRunRecord(currentPlan)
      ? currentPlan.pendingAutoApplyRunId : undefined;
    const planRunApplied = input.planRunApplied && preserveStoredRunManagementAuthority({
      ...withoutPendingAutoApply(input.planRunApplied),
      ...(pendingAutoApplyRunId === undefined ? {} : { pendingAutoApplyRunId }),
    }, currentPlan);
    if (input.stateVersion) {
      this.#stateVersions.set(input.stateVersion.id, input.stateVersion);
    }
    if (input.output) {
      this.#outputs.set(input.output.id, input.output);
    }
    // Commit-tail fold (S2): the terminal ApplyRun + the applied PlanRun land in
    // the SAME atomic unit as the StateVersion so a crash can no longer tear them.
    // The apply terminal clears its lease fence (mirrors transitionRun
    // clearLeaseToken); the plan patch is a plain write (already terminal, no
    // lease).
    if (applyRunTerminal) {
      this.#runs.set(applyRunTerminal.id, applyRunTerminal);
      this.#runLeases.delete(applyRunTerminal.id);
    }
    if (planRunApplied) {
      this.#runs.set(planRunApplied.id, planRunApplied);
    }
    if (intent && !this.#capsuleInterfaceMaterializationIntents.has(intent.id)) {
      this.#capsuleInterfaceMaterializationIntents.set(intent.id, intent);
    }
    const updated = normalizeCapsule({
      ...existing,
      ...capsulePatch.patch,
    });
    this.#setCapsule(updated);
    return { capsule: updated };
  }

  async commitRecoveredState(input: CommitRecoveredStateInput): Promise<CommitRecoveredStateResult> {
    await assertRecoveryCommitCandidate(input);
    const run = this.#runs.get(input.recoveryRun.id);
    const existingRun = run && isPublicRunRecord(run) ? publicStoredRun(run) : undefined;
    const existingState = this.#stateVersions.get(input.stateVersion.id);
    const capsule = this.#capsules.get(input.expectedCapsule.id);
    const epoch = this.#capsuleExecutionAuthorityEpochs.get(input.expectedCapsule.id);
    const existingActivity = this.#activityEvents.get(input.activity.id);
    if (exactRecoveryReplay(existingRun, input, existingState, capsule, epoch, existingActivity)) {
      return { status: "replayed", run: existingRun!, stateVersion: existingState!, capsule: capsule! };
    }
    const management = this.#workspaceManagement.get(input.expectedCapsule.workspaceId);
    const storedPlan = this.#runs.get(input.expectedPlanRun.id) as PlanRun | undefined;
    const storedFailedApply = this.#runs.get(input.expectedFailedApplyRun.id) as ApplyRun | undefined;
    const storedConfig = this.#installConfigs.get(input.expectedInstallConfig.id);
    if (this.#runLeases.has(input.expectedPlanRun.id) ||
      this.#runLeases.has(input.expectedFailedApplyRun.id)) return { status: "conflict" };
    const observed = {
      capsule,
      installConfig: storedConfig ? publicStoredInstallConfig(storedConfig) : undefined,
      source: this.#sources.get(input.expectedSource.id),
      sourceSnapshot: this.#sourceSnapshots.get(input.expectedSourceSnapshot.id),
      planRun: storedPlan ? publicStoredRun(storedPlan) : undefined,
      failedApplyRun: storedFailedApply ? publicStoredRun(storedFailedApply) : undefined,
      workspaceManagement: management?.managementState === "active" ? management as WorkspaceManagementAuthority : undefined,
      executionAuthorityEpoch: this.#capsuleExecutionAuthorityEpochs.get(input.expectedCapsule.id),
      existingRun,
      existingStateVersion: existingState,
      existingGenerationOne: [...this.#stateVersions.values()].find((state) =>
        state.capsuleId === input.expectedCapsule.id && state.environment === input.expectedCapsule.environment && state.generation === 1),
      existingActivity,
      runsForCapsule: [...this.#runs.values()].filter((row) => "capsuleId" in row && row.capsuleId === input.expectedCapsule.id),
    };
    if (!recoveryObservationMatches(input, observed)) return { status: "conflict" };
    const updated = normalizeCapsule({
      ...capsule!, currentStateVersionId: input.stateVersion.id,
      currentStateGeneration: 1, currentOutputId: undefined, status: "error",
      updatedAt: input.recoveryRun.finishedAt!,
    });
    // No await or throw between writes: this is one in-memory ledger operation.
    this.#runs.set(input.recoveryRun.id, input.recoveryRun);
    this.#stateVersions.set(input.stateVersion.id, input.stateVersion);
    this.#activityEvents.set(input.activity.id, input.activity);
    this.#capsuleExecutionAuthorityEpochs.set(input.expectedCapsule.id, epoch! + 1);
    this.#setCapsule(updated);
    return { status: "committed", run: input.recoveryRun, stateVersion: input.stateVersion, capsule: updated };
  }

  getCapsuleInterfaceMaterializationIntent(
    id: string,
  ): Promise<CapsuleInterfaceMaterializationIntent | undefined> {
    return Promise.resolve(this.#capsuleInterfaceMaterializationIntents.get(id));
  }

  listDeadLetteredCapsuleInterfaceMaterializationIntents(
    workspaceId: string,
    limit?: number,
  ): Promise<readonly CapsuleInterfaceMaterializationIntent[]> {
    if (typeof workspaceId !== "string" || workspaceId.trim() === "") {
      throw new TypeError("workspaceId is required");
    }
    const boundedLimit = capsuleInterfaceMaterializationFailureListLimit(limit);
    return Promise.resolve(
      [...this.#capsuleInterfaceMaterializationIntents.values()]
        .filter(
          (intent) =>
            intent.workspaceId === workspaceId &&
            intent.status === "dead_letter",
        )
        .sort(
          (left, right) =>
            (right.deadLetteredAt ?? "").localeCompare(
              left.deadLetteredAt ?? "",
            ) || right.id.localeCompare(left.id),
        )
        .slice(0, boundedLimit),
    );
  }

  listDeadLetteredCapsuleInterfaceMaterializationIntentsForCapsule(
    capsuleId: string,
    limit?: number,
  ): Promise<readonly CapsuleInterfaceMaterializationIntent[]> {
    if (typeof capsuleId !== "string" || capsuleId.trim() === "") {
      throw new TypeError("capsuleId is required");
    }
    const boundedLimit = capsuleInterfaceMaterializationFailureListLimit(limit);
    return Promise.resolve(
      [...this.#capsuleInterfaceMaterializationIntents.values()]
        .filter(
          (intent) =>
            intent.capsuleId === capsuleId &&
            intent.status === "dead_letter",
        )
        .sort(
          (left, right) =>
            (right.deadLetteredAt ?? "").localeCompare(
              left.deadLetteredAt ?? "",
            ) || right.id.localeCompare(left.id),
        )
        .slice(0, boundedLimit),
    );
  }

  claimCapsuleInterfaceMaterializationIntent(
    input: ClaimCapsuleInterfaceMaterializationIntentInput,
  ): Promise<CapsuleInterfaceMaterializationIntent | undefined> {
    assertCapsuleInterfaceMaterializationIntentClaimInput(input);
    const { claimedAt, leaseExpiresAt, leaseToken } = input;
    const candidate = [...this.#capsuleInterfaceMaterializationIntents.values()]
      .filter(
        (intent) =>
          (input.intentId === undefined || intent.id === input.intentId) &&
          intent.status === "pending" &&
          Date.parse(intent.nextRetryAt) <= Date.parse(claimedAt) &&
          (intent.leaseExpiresAt === undefined ||
            Date.parse(intent.leaseExpiresAt) <= Date.parse(claimedAt)),
      )
      .sort(
        (left, right) =>
          left.nextRetryAt.localeCompare(right.nextRetryAt) ||
          left.createdAt.localeCompare(right.createdAt) ||
          left.id.localeCompare(right.id),
      )[0];
    if (!candidate) return Promise.resolve(undefined);
    const claimed: CapsuleInterfaceMaterializationIntent = {
      ...candidate,
      attempts: candidate.attempts + 1,
      leaseToken,
      leaseExpiresAt,
      updatedAt: claimedAt,
    };
    this.#capsuleInterfaceMaterializationIntents.set(claimed.id, claimed);
    return Promise.resolve(claimed);
  }

  async renewCapsuleInterfaceMaterializationIntentLease(
    input: RenewCapsuleInterfaceMaterializationIntentLeaseInput,
  ): Promise<RenewCapsuleInterfaceMaterializationIntentLeaseResult> {
    assertRenewCapsuleInterfaceMaterializationIntentLeaseInput(input);
    const current = this.#capsuleInterfaceMaterializationIntents.get(input.id);
    if (!current) return { kind: "not-found" };
    if (
      current.status !== "pending" ||
      current.leaseToken !== input.leaseToken ||
      current.nextItemIndex !== input.expectedNextItemIndex ||
      current.leaseExpiresAt === undefined ||
      Date.parse(current.leaseExpiresAt) <= Date.parse(input.renewedAt) ||
      Date.parse(input.leaseExpiresAt) <= Date.parse(current.leaseExpiresAt)
    ) {
      return { kind: "lease-lost" };
    }
    const renewed: CapsuleInterfaceMaterializationIntent = {
      ...current,
      leaseExpiresAt: input.leaseExpiresAt,
      updatedAt: input.renewedAt,
    };
    await validateCapsuleInterfaceMaterializationIntent(renewed);
    this.#capsuleInterfaceMaterializationIntents.set(renewed.id, renewed);
    return { kind: "updated", intent: renewed };
  }

  async settleCapsuleInterfaceMaterializationIntent(
    input: SettleCapsuleInterfaceMaterializationIntentInput,
  ): Promise<SettleCapsuleInterfaceMaterializationIntentResult> {
    assertCapsuleInterfaceMaterializationIntentSettlementInput(input);
    const current = this.#capsuleInterfaceMaterializationIntents.get(input.id);
    if (!current) return { kind: "not-found" };
    if (
      current.status !== "pending" ||
      current.leaseToken !== input.leaseToken ||
      current.nextItemIndex !== input.expectedNextItemIndex ||
      current.leaseExpiresAt === undefined ||
      Date.parse(current.leaseExpiresAt) <= Date.parse(input.settledAt)
    ) {
      return { kind: "lease-lost" };
    }
    if (input.outcome.kind === "progress") {
      if (input.outcome.nextItemIndex > current.totalItems) {
        throw new TypeError("progress nextItemIndex exceeds totalItems");
      }
      const progressed: CapsuleInterfaceMaterializationIntent = {
        ...current,
        nextItemIndex: input.outcome.nextItemIndex,
        // Attempts count consecutive failed claims for retry backoff. A
        // durable progress checkpoint proves this claim made forward progress,
        // so the next claim starts a fresh failure streak.
        attempts: 0,
        updatedAt: input.settledAt,
        error: undefined,
        ...(input.outcome.releaseLease
          ? {
              leaseToken: undefined,
              leaseExpiresAt: undefined,
              nextRetryAt: input.outcome.nextRetryAt!,
            }
          : {}),
      };
      await validateCapsuleInterfaceMaterializationIntent(progressed);
      this.#capsuleInterfaceMaterializationIntents.set(
        progressed.id,
        progressed,
      );
      return { kind: "updated", intent: progressed };
    }
    const {
      leaseToken: _leaseToken,
      leaseExpiresAt: _leaseExpiresAt,
      error: _error,
      receipt: _receipt,
      completedAt: _completedAt,
      deadLetteredAt: _deadLetteredAt,
      ...base
    } = current;
    void _leaseToken;
    void _leaseExpiresAt;
    void _error;
    void _receipt;
    void _completedAt;
    void _deadLetteredAt;
    const updated: CapsuleInterfaceMaterializationIntent =
      input.outcome.kind === "completed"
        ? {
            ...base,
            status: "completed",
            nextItemIndex:
              input.outcome.disposition === "materialized"
                ? current.totalItems
                : current.nextItemIndex,
            updatedAt: input.settledAt,
            completedAt: input.settledAt,
            receipt: {
              disposition: input.outcome.disposition,
              blueprintsDigest: current.blueprintsDigest,
              completedAt: input.settledAt,
            },
          }
        : input.outcome.kind === "retry"
          ? {
              ...base,
              status: "pending",
              nextRetryAt: input.outcome.nextRetryAt,
              updatedAt: input.settledAt,
              error: {
                code: input.outcome.code,
                detailDigest: input.outcome.detailDigest,
                recordedAt: input.settledAt,
              },
            }
          : {
              ...base,
              status: "dead_letter",
              updatedAt: input.settledAt,
              deadLetteredAt: input.settledAt,
              error: {
                code: input.outcome.code,
                detailDigest: input.outcome.detailDigest,
                recordedAt: input.settledAt,
              },
            };
    await validateCapsuleInterfaceMaterializationIntent(updated);
    this.#capsuleInterfaceMaterializationIntents.set(updated.id, updated);
    return { kind: "updated", intent: updated };
  }

  async retryCapsuleInterfaceMaterializationIntent(
    input: RetryCapsuleInterfaceMaterializationIntentInput,
  ): Promise<RetryCapsuleInterfaceMaterializationIntentResult> {
    assertRetryCapsuleInterfaceMaterializationIntentInput(input);
    const current = this.#capsuleInterfaceMaterializationIntents.get(input.id);
    if (!current || current.workspaceId !== input.workspaceId) {
      return { kind: "not-found" };
    }
    const capsule = this.#capsules.get(current.capsuleId);
    if (
      capsuleInterfaceMaterializationIntentContentKey(current) !==
        capsuleInterfaceMaterializationIntentContentKey(input.expected) ||
      stableStringify(current) !== stableStringify(input.expected) ||
      !capsule ||
      capsule.workspaceId !== input.workspaceId ||
      capsule.status === "destroyed" ||
      capsule.installConfigId !== current.installConfigId ||
      capsule.currentStateVersionId !== input.expectedStateVersionId ||
      capsule.currentStateGeneration !== input.expectedStateGeneration ||
      capsule.currentOutputId !== current.outputId
    ) {
      return { kind: "conflict" };
    }
    const {
      error: _error,
      deadLetteredAt: _deadLetteredAt,
      ...base
    } = current;
    void _error;
    void _deadLetteredAt;
    const retried: CapsuleInterfaceMaterializationIntent = {
      ...base,
      status: "pending",
      nextRetryAt: input.retriedAt,
      updatedAt: input.retriedAt,
    };
    await validateCapsuleInterfaceMaterializationIntent(retried);
    // Validation digests asynchronously. A re-adoption or another lifecycle
    // transition may have retired/replaced either authority row while it was
    // awaiting, so re-read both references before the synchronous write.
    if (
      this.#capsuleInterfaceMaterializationIntents.get(current.id) !== current ||
      this.#capsules.get(capsule.id) !== capsule
    ) {
      return { kind: "conflict" };
    }
    this.#capsuleInterfaceMaterializationIntents.set(retried.id, retried);
    return { kind: "updated", intent: retried };
  }

  async commitRestoredState(
    input: CommitRestoredStateInput,
  ): Promise<CommitRestoredStateResult> {
    await validateCommitRestoredStateInterfaceMaterialization(input);
    if (
      this.#runLeases.get(input.restoreRunTerminal.id) !==
      input.restoreRunLeaseToken
    ) {
      return { restoreRunLeaseLost: true };
    }
    const { capsulePatch } = input;
    const existing = this.#capsules.get(capsulePatch.id);
    if (!existing) {
      return { capsule: undefined };
    }
    const guard = capsulePatch.guard;
    if (existing.currentStateVersionId !== guard.currentStateVersionId) {
      throw new CapsuleStateVersionGuardConflict({
        id: capsulePatch.id,
        expectedCurrentStateVersionId: guard.currentStateVersionId,
        actualCurrentStateVersionId: existing.currentStateVersionId,
        expectedStatus: guard.status,
        actualStatus: existing.status,
      });
    }
    if (
      existing.currentStateGeneration !== guard.currentStateGeneration ||
      (guard.status !== undefined && existing.status !== guard.status)
    ) {
      throw new CapsuleStateGenerationGuardConflict({
        id: capsulePatch.id,
        expectedCurrentStateGeneration: guard.currentStateGeneration,
        actualCurrentStateGeneration: existing.currentStateGeneration,
        expectedStatus: guard.status,
        actualStatus: existing.status,
      });
    }
    const replacement = input.interfaceMaterializationReplacement;
    if (replacement) {
      const source = this.#capsuleInterfaceMaterializationIntents.get(
        replacement.sourceIntentId,
      );
      const sourceState = source
        ? this.#stateVersions.get(source.stateVersionId)
        : undefined;
      const sourceOutput = source
        ? this.#outputs.get(source.outputId)
        : undefined;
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
        stableStringify(source.blueprints) !==
          stableStringify(replacement.intent.blueprints)
      ) {
        throw new TypeError(
          "Restore Interface materialization source snapshot is missing or changed",
        );
      }
      const candidateKey = capsuleInterfaceMaterializationIntentContentKey(
        replacement.intent,
      );
      const collisions = [
        ...this.#capsuleInterfaceMaterializationIntents.values(),
      ].filter(
        (candidate) =>
          candidate.id === replacement.intent.id ||
          (replacement.intent.restoreRunId !== undefined &&
            candidate.restoreRunId === replacement.intent.restoreRunId) ||
          (replacement.intent.applyRunId !== undefined &&
            candidate.applyRunId === replacement.intent.applyRunId) ||
          (candidate.capsuleId === replacement.intent.capsuleId &&
            candidate.stateGeneration === replacement.intent.stateGeneration),
      );
      if (
        collisions.length > 1 ||
        (collisions[0] &&
          capsuleInterfaceMaterializationIntentContentKey(collisions[0]) !==
            candidateKey)
      ) {
        throw new TypeError(
          "Restore Interface materialization replacement identity/content conflict",
        );
      }
    }
    const updated = normalizeCapsule({
      ...existing,
      ...capsulePatch.patch,
    });
    const restoreRunTerminal = preserveStoredRunManagementAuthority(
      input.restoreRunTerminal, this.#runs.get(input.restoreRunTerminal.id));
    this.#stateVersions.set(input.stateVersion.id, input.stateVersion);
    if (input.output) {
      this.#outputs.set(input.output.id, input.output);
    }
    this.#runs.set(restoreRunTerminal.id, restoreRunTerminal);
    this.#runLeases.delete(input.restoreRunTerminal.id);
    this.#setCapsule(updated);
    if (replacement) {
      const completedAt = replacement.intent.createdAt;
      for (const [id, current] of this.#capsuleInterfaceMaterializationIntents) {
        if (
          current.capsuleId !== replacement.intent.capsuleId ||
          current.status !== "pending" ||
          id === replacement.intent.id
        ) {
          continue;
        }
        this.#capsuleInterfaceMaterializationIntents.set(id, {
          ...current,
          status: "completed",
          leaseToken: undefined,
          leaseExpiresAt: undefined,
          error: undefined,
          receipt: {
            disposition: "superseded_before_materialization",
            blueprintsDigest: current.blueprintsDigest,
            completedAt,
          },
          updatedAt: completedAt,
          completedAt,
          deadLetteredAt: undefined,
        });
      }
      if (!this.#capsuleInterfaceMaterializationIntents.has(replacement.intent.id)) {
        this.#capsuleInterfaceMaterializationIntents.set(
          replacement.intent.id,
          replacement.intent,
        );
      }
    }
    return { capsule: updated };
  }

  putConnection(connection: ProviderConnection): Promise<ProviderConnection> {
    const owned = this.#ownedConnection(connection);
    this.#connections.set(connection.id, owned);
    return Promise.resolve(owned);
  }

  #ownedConnection(connection: ProviderConnection): ProviderConnection {
    if (connection.scope !== "workspace" || !connection.workspaceId) return connection;
    const ownerAccountId = this.#connections.get(connection.id)?.ownerAccountId ??
      connection.ownerAccountId ?? this.#workspaces.get(connection.workspaceId)?.ownerUserId;
    return ownerAccountId ? { ...connection, ownerAccountId } : connection;
  }

  #connectionSnapshotMatches(current: ProviderConnection | undefined, expected: ProviderConnection): boolean {
    if (!current) return false;
    if (JSON.stringify(current) === JSON.stringify(expected)) return true;
    if (!current.ownerAccountId || expected.ownerAccountId || !current.workspaceId ||
      current.workspaceId !== expected.workspaceId ||
      this.#workspaces.get(current.workspaceId)?.ownerUserId !== current.ownerAccountId) return false;
    const { ownerAccountId: _owner, ...legacy } = current;
    void _owner;
    return JSON.stringify(legacy) === JSON.stringify(expected);
  }

  async createConnectionRegistration(input: CreateConnectionRegistrationInput): Promise<boolean> {
    const { connection, secretBlob, expectedWorkspaceManagementAuthority, actorAuthority } = prepareConnectionRegistration(input);
    if (connection.workspaceId !== undefined) {
      assertWorkspaceManagementAdmission(this.#workspaceManagement.get(connection.workspaceId),
        connection.workspaceId, expectedWorkspaceManagementAuthority);
    }
    if (!this.#connectionActorAuthorityMatches(actorAuthority)) return false;
    if (this.#connections.has(connection.id) || this.#secretBlobs.has(connection.id) ||
      (secretBlob !== undefined && Array.from(this.#secretBlobs.values()).some((blob) => blob.id === secretBlob.id))) {
      return false;
    }
    // No await between the authority/collision checks and publishing either row.
    if (secretBlob) this.#secretBlobs.set(connection.id, secretBlob);
    this.#connections.set(connection.id, this.#ownedConnection(connection));
    return true;
  }

  async revokeConnectionIfUnchanged(input: RevokeConnectionIfUnchangedInput): Promise<boolean> {
    const { expectedConnection, expectedWorkspaceManagementAuthority, actorAuthority } = prepareConnectionRevocation(input);
    if (expectedConnection.workspaceId !== undefined) {
      assertWorkspaceManagementAdmission(this.#workspaceManagement.get(expectedConnection.workspaceId),
        expectedConnection.workspaceId, expectedWorkspaceManagementAuthority);
    }
    if (!this.#connectionActorAuthorityMatches(actorAuthority)) return false;
    const current = this.#connections.get(expectedConnection.id);
    if (!this.#connectionSnapshotMatches(current, expectedConnection)) return false;
    this.#secretBlobs.delete(expectedConnection.id);
    this.#connections.delete(expectedConnection.id);
    return true;
  }

  async commitConnectionTestResult(input: CommitConnectionTestResultInput): Promise<boolean> {
    const { expectedConnection, expectedSecretBlob, replacement, replacementSecretBlob, expectedWorkspaceManagementAuthority, actorAuthority } =
      prepareConnectionTestResult(input);
    if (expectedConnection.workspaceId !== undefined) {
      assertWorkspaceManagementAdmission(this.#workspaceManagement.get(expectedConnection.workspaceId),
        expectedConnection.workspaceId, expectedWorkspaceManagementAuthority);
    }
    if (!this.#connectionActorAuthorityMatches(actorAuthority)) return false;
    const current = this.#connections.get(expectedConnection.id);
    const blob = this.#secretBlobs.get(expectedConnection.id) ?? null;
    if (!this.#connectionSnapshotMatches(current, expectedConnection) ||
      JSON.stringify(blob) !== JSON.stringify(expectedSecretBlob)) return false;
    // No await between the management, row and material predicates and write.
    this.#connections.set(replacement.id, this.#ownedConnection(replacement));
    if (replacementSecretBlob) this.#secretBlobs.set(replacement.id, replacementSecretBlob);
    return true;
  }

  #connectionActorAuthorityMatches(authority: ConnectionActorAuthority | null): boolean {
    if (authority === null) return true;
    if (!workspaceAccountAuthorityAllowed(authority)) return false;
    const workspace = this.#workspaces.get(authority.expectedWorkspace.id);
    if (workspace === undefined || stableStringify(workspace) !== stableStringify(authority.expectedWorkspace)) return false;
    return (!authority.requireCurrentMembership && workspace.ownerUserId === authority.actorAccountId) ||
      stableStringify(this.#workspaceMembers.get(workspaceMemberKey(workspace.id, authority.actorAccountId))) ===
        stableStringify(authority.expectedActor);
  }

  createConnectionIfAbsent(connection: ProviderConnection): Promise<boolean> {
    if (this.#connections.has(connection.id)) return Promise.resolve(false);
    this.#connections.set(connection.id, this.#ownedConnection(connection));
    return Promise.resolve(true);
  }

  replaceConnectionIfUnchanged(
    expected: ProviderConnection,
    replacement: ProviderConnection,
  ): Promise<boolean> {
    const current = this.#connections.get(expected.id);
    if (
      !current ||
      replacement.id !== expected.id ||
      (replacement.ownerAccountId !== expected.ownerAccountId &&
        (expected.ownerAccountId !== undefined || replacement.ownerAccountId !== current.ownerAccountId)) ||
      !this.#connectionSnapshotMatches(current, expected)
    ) {
      return Promise.resolve(false);
    }
    this.#connections.set(replacement.id, this.#ownedConnection(replacement));
    return Promise.resolve(true);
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

  getConnection(id: string): Promise<ProviderConnection | undefined> {
    return Promise.resolve(this.#connections.get(id));
  }

  listConnections(workspaceId: string): Promise<readonly ProviderConnection[]> {
    return Promise.resolve(
      Array.from(this.#connections.values())
        .filter((row) => row.workspaceId === workspaceId)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ),
    );
  }

  async listConnectionsPage(
    workspaceId: string,
    params: PageParams,
  ): Promise<Page<ProviderConnection>> {
    return pageSorted(await this.listConnections(workspaceId), params);
  }

  listOperatorConnections(): Promise<readonly ProviderConnection[]> {
    return Promise.resolve(
      Array.from(this.#connections.values())
        .filter(
          (row) => row.workspaceId === undefined && row.scope === "operator",
        )
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ),
    );
  }

  listOwnedConnections(ownerAccountId: string): Promise<readonly ProviderConnection[]> {
    return Promise.resolve(
      Array.from(this.#connections.values())
        .filter((row) => row.scope !== "operator" && row.ownerAccountId === ownerAccountId)
        .sort((a, b) => a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
    );
  }

  deleteConnection(id: string): Promise<boolean> {
    return Promise.resolve(this.#connections.delete(id));
  }

  putSecretBlob(blob: StoredSecretBlob): Promise<StoredSecretBlob> {
    this.#secretBlobs.set(blob.connectionId, blob);
    return Promise.resolve(blob);
  }

  createSecretBlobIfAbsent(blob: StoredSecretBlob): Promise<boolean> {
    if (this.#secretBlobs.has(blob.connectionId)) return Promise.resolve(false);
    this.#secretBlobs.set(blob.connectionId, blob);
    return Promise.resolve(true);
  }

  replaceSecretBlobIfCurrent(
    expected: StoredSecretBlob,
    replacement: StoredSecretBlob,
  ): Promise<boolean> {
    if (
      replacement.id !== expected.id ||
      replacement.connectionId !== expected.connectionId
    ) {
      return Promise.reject(
        new TypeError("sealed material replacement must keep its owner reference"),
      );
    }
    const current = this.#secretBlobs.get(expected.connectionId);
    if (!current || JSON.stringify(current) !== JSON.stringify(expected)) {
      return Promise.resolve(false);
    }
    this.#secretBlobs.set(replacement.connectionId, replacement);
    return Promise.resolve(true);
  }

  getSecretBlob(connectionId: string): Promise<StoredSecretBlob | undefined> {
    return Promise.resolve(this.#secretBlobs.get(connectionId));
  }

  deleteSecretBlob(connectionId: string): Promise<boolean> {
    return Promise.resolve(this.#secretBlobs.delete(connectionId));
  }

  putSource(source: StoredSource): Promise<StoredSource> {
    const current = this.#sources.get(source.id);
    if (current && !sourceOwnershipIdentityUnchanged(current, source)) {
      return Promise.reject(new SourceOwnershipConflictError(source.id));
    }
    this.#sources.set(source.id, source);
    return Promise.resolve(source);
  }

  async writeSourceConfiguration(
    input: SourceConfigurationWriteInput,
  ): Promise<SourceConfigurationWriteResult> {
    assertSourceConfigurationWriteInput(input);
    const current = this.#sources.get(input.source.id);
    if (input.expectedOwnerCapsule && stableStringify(this.#capsules.get(input.expectedOwnerCapsule.id)) !==
      stableStringify(input.expectedOwnerCapsule)) return { status: "conflict" };
    if (input.expectedOwnerCapsule && input.expectedSource?.ownerCapsuleId === undefined &&
      [...this.#capsules.values()].some((capsule) => capsule.id !== input.expectedOwnerCapsule!.id &&
        capsule.workspaceId === input.source.workspaceId && capsule.sourceId === input.source.id &&
        capsule.status !== "destroyed")) return { status: "conflict" };

    if (current && stableStringify(current) === stableStringify(input.source)) {
      return { status: "replayed", source: current };
    }
    if (input.expectedSource === undefined ? current !== undefined : (
      current === undefined ||
      current.workspaceId !== input.source.workspaceId ||
      stableStringify(current) !== stableStringify(input.expectedSource)
    )) {
      return { status: "conflict" };
    }
    if (current && !sourceOwnershipIdentityUnchanged(current, input.source)) {
      return { status: "conflict" };
    }
    assertWorkspaceManagementAdmission(
      this.#workspaces.has(input.source.workspaceId) ? this.#workspaceManagement.get(input.source.workspaceId) : undefined,
      input.source.workspaceId,
      input.expectedWorkspaceManagementAuthority,
    );
    // No await between the exact-source/Workspace predicates and publication.
    const source = structuredClone(input.source);
    this.#sources.set(source.id, source);
    return { status: current === undefined ? "created" : "updated", source };
  }

  async rotateSourceHookSecret(input: SourceHookSecretRotationInput): Promise<SourceHookSecretRotationResult> {
    assertSourceHookSecretRotationInput(input);
    const current = this.#sources.get(input.expectedSource.id);
    if (!current || stableStringify(current) !== stableStringify(input.expectedSource)) {
      return { status: "conflict" };
    }
    assertWorkspaceManagementAdmission(
      this.#workspaces.has(current.workspaceId) ? this.#workspaceManagement.get(current.workspaceId) : undefined,
      current.workspaceId,
      input.expectedWorkspaceManagementAuthority,
    );
    if (this.#activityEvents.has(input.activity.id)) {
      throw new Error(`Activity ${input.activity.id} already exists`);
    }
    const source = { ...current, hookSecretHash: input.hookSecretHash, updatedAt: input.updatedAt };
    // No await between admission, collision check and both in-memory publications.
    this.#activityEvents.set(input.activity.id, structuredClone(input.activity));
    this.#sources.set(source.id, source);
    return { status: "rotated", source };
  }

  getSource(id: string): Promise<StoredSource | undefined> {
    return Promise.resolve(this.#sources.get(id));
  }

  listSources(workspaceId?: string): Promise<readonly StoredSource[]> {
    const rows = Array.from(this.#sources.values());
    const filtered =
      workspaceId === undefined
        ? rows
        : rows.filter((row) => row.workspaceId === workspaceId);
    return Promise.resolve(
      filtered.sort(
        (a, b) =>
          a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
      ),
    );
  }

  async listAutoSyncSourcesDue(limit: number): Promise<readonly StoredSource[]> {
    if (!Number.isFinite(limit) || limit <= 0) return [];
    const latestSync = new Map<string, string>();
    for (const run of this.#runs.values()) {
      if (!isSourceSyncRunRecord(run)) continue;
      const current = latestSync.get(run.sourceId);
      if (current === undefined || run.createdAt > current) {
        latestSync.set(run.sourceId, run.createdAt);
      }
    }
    return [...this.#sources.values()]
      .filter((source) => source.status === "active" && source.autoSync &&
        this.#workspaces.has(source.workspaceId) &&
        this.#workspaceManagement.get(source.workspaceId)?.managementState === "active" &&
        (source.ownerCapsuleId === undefined || (() => {
          const owner = this.#capsules.get(source.ownerCapsuleId);
          return owner !== undefined && owner.workspaceId === source.workspaceId &&
            owner.sourceId === source.id && owner.status !== "destroyed" &&
            owner.status !== "disabled" && owner.status !== "uninstalled" &&
            owner.currentStateVersionId != null;
        })()) &&
        !( /^[0-9a-f]{40}$/iu.test(source.defaultRef) &&
          source.lastSeenCommit?.toLowerCase() === source.defaultRef.toLowerCase()))
      .sort((a, b) => {
        const aSync = [latestSync.get(a.id), a.lastAutoSyncAttemptAt]
          .filter((value): value is string => value !== undefined).sort().at(-1);
        const bSync = [latestSync.get(b.id), b.lastAutoSyncAttemptAt]
          .filter((value): value is string => value !== undefined).sort().at(-1);
        if (aSync === undefined && bSync !== undefined) return -1;
        if (aSync !== undefined && bSync === undefined) return 1;
        return (aSync ?? "").localeCompare(bSync ?? "") ||
          a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
      })
      .slice(0, Math.floor(limit));
  }

  async listSourcesPage(
    workspaceId: string,
    params: PageParams,
    viewer?: AppListViewer,
  ): Promise<Page<StoredSource>> {
    const hidden = viewer ? this.#appListHidden(viewer) : undefined;
    return pageSorted((await this.listSources(workspaceId)).filter((row) => !hidden?.source(row)), params);
  }

  async listAllSourcesPage(params: PageParams): Promise<Page<StoredSource>> {
    return pageSorted(await this.listSources(), params);
  }

  async deleteSource(id: string, expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority): Promise<boolean> {
    if (expectedWorkspaceManagementAuthority !== undefined) {
      const source = this.#sources.get(id);
      if (!source) return Promise.resolve(false);
      assertWorkspaceManagementAdmission(
        this.#workspaces.has(source.workspaceId) ? this.#workspaceManagement.get(source.workspaceId) : undefined,
        source.workspaceId,
        expectedWorkspaceManagementAuthority,
      );
    }
    return Promise.resolve(this.#sources.delete(id));
  }

  async deleteSourceWithActivity(input: DeleteSourceWithActivityInput): Promise<DeleteSourceWithActivityResult> {
    const { expectedSource, expectedWorkspaceManagementAuthority, activity } = structuredClone(input);
    assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, expectedSource.workspaceId);
    // Single synchronous boundary: no await between reference checks, the row
    // delete, and the Activity insert.
    const current = this.#sources.get(expectedSource.id);
    if (current === undefined) return { status: "not_found" };
    if (current.workspaceId !== expectedSource.workspaceId) return { status: "not_found" };
    if (stableStringify(current) !== stableStringify(expectedSource)) return { status: "conflict" };
    try {
      assertWorkspaceManagementAdmission(
        this.#workspaces.has(current.workspaceId) ? this.#workspaceManagement.get(current.workspaceId) : undefined,
        current.workspaceId,
        expectedWorkspaceManagementAuthority,
      );
    } catch (error) {
      if (error instanceof WorkspaceManagementAdmissionConflictError) return { status: "conflict" };
      throw error;
    }
    if (current.ownerCapsuleId || current.retiringAt ||
      [...this.#sourceSnapshots.values()].some((snapshot) => snapshot.sourceId === current.id) ||
      [...this.#runs.values()].some((run) => isSourceSyncRunRecord(run) && run.sourceId === current.id)) {
      return { status: "blocked", blockers: ["source_retirement_required"] };
    }
    for (const capsule of this.#capsules.values()) {
      if (capsule.sourceId === current.id && capsule.status !== "destroyed") {
        return { status: "blocked", blockers: ["source_referenced_by_capsule"] };
      }
    }
    if (this.#hasInFlightSourceRunSync(current)) {
      return { status: "blocked", blockers: ["source_has_in_flight_run"] };
    }
    if (this.#activityEvents.has(activity.id)) {
      throw new Error(`Activity ${activity.id} already exists`);
    }
    this.#sources.delete(current.id);
    this.#activityEvents.set(activity.id, activity);
    return { status: "deleted", source: current };
  }

  async retireSource(input: RetireSourceInput): Promise<RetireSourceResult> {
    const { expectedSource, expectedWorkspaceManagementAuthority, activity } = structuredClone(input);
    assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, expectedSource.workspaceId);
    const current = this.#sources.get(expectedSource.id);
    if (!current || current.workspaceId !== expectedSource.workspaceId) return { status: "not_found" };
    if (stableStringify(current) !== stableStringify(expectedSource) ||
      current.status !== "disabled" || current.autoSync || !current.retiringAt) return { status: "conflict" };
    try {
      assertWorkspaceManagementAdmission(
        this.#workspaces.has(current.workspaceId) ? this.#workspaceManagement.get(current.workspaceId) : undefined,
        current.workspaceId, expectedWorkspaceManagementAuthority,
      );
    } catch (error) {
      if (error instanceof WorkspaceManagementAdmissionConflictError) return { status: "conflict" };
      throw error;
    }
    let missingOwnerReservation = false;
    if (current.ownerCapsuleId && (() => {
      const owner = this.#capsules.get(current.ownerCapsuleId);
      if (!owner) {
        missingOwnerReservation = isInstallPlanSourceReservation(current);
        return !missingOwnerReservation;
      }
      return owner.workspaceId !== current.workspaceId || owner.sourceId !== current.id ||
        owner.status !== "destroyed";
    })()) return { status: "blocked", blockers: ["source_owner_not_destroyed"] };
    for (const capsule of this.#capsules.values()) {
      if (capsule.sourceId !== current.id) continue;
      if (missingOwnerReservation || capsule.status !== "destroyed")
        return { status: "blocked", blockers: ["source_referenced_by_capsule"] };
    }
    if (this.#hasInFlightSourceRunSync(current))
      return { status: "blocked", blockers: ["source_has_in_flight_run"] };
    const snapshotCount = [...this.#sourceSnapshots.values()].filter((row) => row.sourceId === current.id).length;
    const syncRunCount = [...this.#runs.values()].filter((row) => isSourceSyncRunRecord(row) && row.sourceId === current.id).length;
    if (snapshotCount !== input.expectedSnapshotCount || syncRunCount !== input.expectedSourceSyncRunCount)
      return { status: "conflict" };
    if (this.#activityEvents.has(activity.id)) return { status: "conflict" };
    for (const [id, snapshot] of this.#sourceSnapshots) {
      if (snapshot.sourceId === current.id) this.#sourceSnapshots.delete(id);
    }
    this.#sources.delete(current.id);
    this.#activityEvents.set(activity.id, activity);
    return { status: "deleted", source: current };
  }

  sourceLifecycleBlockers(sourceId: string, workspaceId: string): Promise<readonly string[]> {
    const blockers: string[] = [];
    for (const capsule of this.#capsules.values()) {
      if (capsule.workspaceId === workspaceId && capsule.sourceId === sourceId && capsule.status !== "destroyed") {
        blockers.push("source_referenced_by_capsule"); break;
      }
    }
    const source = this.#sources.get(sourceId);
    if (source && this.#hasInFlightSourceRunSync(source)) blockers.push("source_has_in_flight_run");
    return Promise.resolve(blockers);
  }

  #hasInFlightSourceRunSync(stored: StoredSource): boolean {
    for (const run of this.#runs.values()) {
      if (!runIsInFlight(run.status)) continue;
      if (run.workspaceId !== stored.workspaceId) continue;
      const record = run as unknown as Record<string, unknown>;
      if (record["sourceId"] === stored.id) return true;
      const capsuleId = record["capsuleId"];
      if (typeof capsuleId === "string" && capsuleId.length > 0) {
        if (this.#capsules.get(capsuleId)?.sourceId === stored.id) return true;
      }
    }
    return false;
  }

  putSourceSnapshot(snapshot: SourceSnapshot): Promise<SourceSnapshot> {
    const normalized = normalizeSourceSnapshot(snapshot);
    this.#sourceSnapshots.set(normalized.id, normalized);
    return Promise.resolve(normalized);
  }

  getSourceSnapshot(id: string): Promise<SourceSnapshot | undefined> {
    return Promise.resolve(this.#sourceSnapshots.get(id));
  }

  hasSourceSnapshotArchiveReference(archiveRef: string, sourceId?: string): Promise<boolean> {
    for (const snapshot of this.#sourceSnapshots.values()) {
      if (snapshot.archiveRef === archiveRef && (sourceId === undefined || snapshot.sourceId === sourceId)) return Promise.resolve(true);
    }
    return Promise.resolve(false);
  }

  hasForeignSourceArchiveReference(archiveRef: string, sourceId: string): Promise<boolean> {
    for (const snapshot of this.#sourceSnapshots.values()) {
      if (snapshot.archiveRef === archiveRef && snapshot.sourceId !== sourceId) return Promise.resolve(true);
    }
    for (const run of this.#runs.values()) {
      if (isSourceSyncRunRecord(run) && run.archiveRef === archiveRef && run.sourceId !== sourceId)
        return Promise.resolve(true);
    }
    return Promise.resolve(false);
  }

  listSourceRetirementArchiveRefsPage(sourceId: string, after: string | undefined, limit: number, prefix: string): Promise<{
    readonly archiveRefs: readonly string[]; readonly hasMore: boolean;
    readonly snapshotCount: number; readonly sourceSyncRunCount: number;
  }> {
    const snapshots = [...this.#sourceSnapshots.values()].filter((row) => row.sourceId === sourceId);
    const runs = [...this.#runs.values()].filter(isSourceSyncRunRecord)
      .filter((row) => row.sourceId === sourceId);
    const refs = [...new Set([...snapshots.map((row) => row.archiveRef), ...runs.map((row) => row.archiveRef)])]
      .filter((ref) => ref.startsWith(prefix) && (after === undefined || ref > after)).sort();
    const bounded = refs.slice(0, limit);
    return Promise.resolve({ archiveRefs: bounded, hasMore: refs.length > limit,
      snapshotCount: snapshots.length, sourceSyncRunCount: runs.length });
  }

  sourceRetirementArchiveBlocker(sourceId: string, prefix: string): Promise<"outside_scope" | "foreign_reference" | undefined> {
    const refs = [
      ...[...this.#sourceSnapshots.values()].map((row) => ({ sourceId: row.sourceId, ref: row.archiveRef })),
      ...[...this.#runs.values()].filter(isSourceSyncRunRecord).map((row) => ({ sourceId: row.sourceId, ref: row.archiveRef })),
    ];
    if (refs.some((row) => row.sourceId !== sourceId && row.ref.startsWith(prefix) &&
      !this.#retirementReferenceReleasedSync(row.sourceId)))
      return Promise.resolve("foreign_reference");
    return Promise.resolve(undefined);
  }

  #retirementReferenceReleasedSync(sourceId: string | undefined): boolean {
    if (!sourceId) return false;
    const source = this.#sources.get(sourceId);
    if (source) {
      if (source.status !== "disabled" || source.autoSync || !source.retiringAt) return false;
      if (source.ownerCapsuleId) {
        const owner = this.#capsules.get(source.ownerCapsuleId);
        if (!owner || owner.workspaceId !== source.workspaceId || owner.sourceId !== sourceId ||
          owner.status !== "destroyed") return false;
      }
    } else if (![...this.#activityEvents.values()].some((event) => event.action === "source.retired" &&
      event.targetType === "source" && event.targetId === sourceId)) return false;
    if ([...this.#capsules.values()].some((capsule) => capsule.sourceId === sourceId && capsule.status !== "destroyed"))
      return false;
    for (const run of this.#runs.values()) {
      if (!runIsInFlight(run.status)) continue;
      const record = run as unknown as Record<string, unknown>;
      if (record["sourceId"] === sourceId ||
        (typeof record["capsuleId"] === "string" && this.#capsules.get(record["capsuleId"])?.sourceId === sourceId))
        return false;
    }
    return true;
  }

  getLatestSourceSnapshotForLane(input: {
    readonly sourceId: string;
    readonly workspaceId: string;
    readonly url: string;
    readonly ref: string;
    readonly path: string;
  }): Promise<SourceSnapshot | undefined> {
    return Promise.resolve(this.#latestSourceSnapshotForLane(input));
  }

  #latestSourceSnapshotForLane(input: {
    readonly sourceId: string;
    readonly workspaceId: string;
    readonly url: string;
    readonly ref: string;
    readonly path: string;
  }): SourceSnapshot | undefined {
    let latest: SourceSnapshot | undefined;
    for (const candidate of this.#sourceSnapshots.values()) {
      if (candidate.sourceId !== input.sourceId || candidate.workspaceId !== input.workspaceId ||
        candidate.url !== input.url || candidate.ref !== input.ref || candidate.path !== input.path) continue;
      if (!latest || candidate.fetchedAt > latest.fetchedAt ||
        (candidate.fetchedAt === latest.fetchedAt && candidate.id > latest.id)) latest = candidate;
    }
    return latest;
  }

  listSourceSnapshots(sourceId: string): Promise<readonly SourceSnapshot[]> {
    return Promise.resolve(
      Array.from(this.#sourceSnapshots.values())
        .filter((row) => row.sourceId === sourceId)
        .sort(
          (a, b) =>
            a.fetchedAt.localeCompare(b.fetchedAt) || a.id.localeCompare(b.id),
        ),
    );
  }

  listSourceSnapshotsBySourceIds(
    sourceIds: readonly string[],
  ): Promise<readonly SourceSnapshot[]> {
    if (sourceIds.length === 0) return Promise.resolve([]);
    const ids = new Set(sourceIds);
    return Promise.resolve(
      Array.from(this.#sourceSnapshots.values()).filter(
        (row) => row.sourceId !== undefined && ids.has(row.sourceId),
      ),
    );
  }

  async listSourceSnapshotsPage(
    sourceId: string,
    params: PageParams,
  ): Promise<Page<SourceSnapshot>> {
    return pageSortedBy(
      await this.listSourceSnapshots(sourceId),
      params,
      (s) => ({
        createdAt: s.fetchedAt,
        id: s.id,
      }),
    );
  }

  putCapsuleCompatibilityReport(
    report: CapsuleCompatibilityReport,
  ): Promise<CapsuleCompatibilityReport> {
    const normalized = normalizeStoredCapsuleCompatibilityReport(report);
    this.#capsuleCompatibilityReports.set(normalized.id, normalized);
    return Promise.resolve(normalized);
  }

  getCapsuleCompatibilityReport(
    id: string,
  ): Promise<CapsuleCompatibilityReport | undefined> {
    return Promise.resolve(this.#capsuleCompatibilityReports.get(id));
  }

  getLatestCapsuleCompatibilityReportForSourceSnapshot(
    sourceSnapshotId: string,
    options: {
      readonly sourceId?: string;
      readonly capsuleId?: string;
    } = {},
  ): Promise<CapsuleCompatibilityReport | undefined> {
    const candidates = [...this.#capsuleCompatibilityReports.values()]
      .filter(
        (report) =>
          report.sourceSnapshotId === sourceSnapshotId &&
          (options.sourceId === undefined ||
            report.sourceId === options.sourceId) &&
          (options.capsuleId === undefined ||
            report.capsuleId === undefined ||
            report.capsuleId === options.capsuleId),
      )
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      );
    return Promise.resolve(candidates[0]);
  }

  getProviderBindingSetByCapsule(
    capsuleId: string,
    environment: string,
  ): Promise<ProviderBindingSet | undefined> {
    return Promise.resolve(
      Array.from(this.#providerBindingSets.values()).find(
        (row) => row.capsuleId === capsuleId && row.environment === environment,
      ),
    );
  }

  putStateVersion(snapshot: StateVersion): Promise<StateVersion> {
    this.#stateVersions.set(snapshot.id, snapshot);
    return Promise.resolve(snapshot);
  }

  getStateVersion(id: string): Promise<StateVersion | undefined> {
    return Promise.resolve(this.#stateVersions.get(id));
  }

  getStateVersionsByIds(
    ids: readonly string[],
  ): Promise<readonly StateVersion[]> {
    return Promise.resolve(
      ids
        .map((id) => this.#stateVersions.get(id))
        .filter((row): row is StateVersion => row !== undefined),
    );
  }

  listStateVersions(
    capsuleId: string,
    environment: string,
  ): Promise<readonly StateVersion[]> {
    return Promise.resolve(
      Array.from(this.#stateVersions.values())
        .filter(
          (row) =>
            row.capsuleId === capsuleId && row.environment === environment,
        )
        .sort((a, b) => a.generation - b.generation),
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

  listStateVersionsByWorkspace(
    workspaceId: string,
  ): Promise<readonly StateVersion[]> {
    return Promise.resolve(
      Array.from(this.#stateVersions.values()).filter(
        (row) => row.workspaceId === workspaceId,
      ),
    );
  }

  getLatestStateVersion(
    capsuleId: string,
    environment: string,
  ): Promise<StateVersion | undefined> {
    let latest: StateVersion | undefined;
    for (const row of this.#stateVersions.values()) {
      if (row.capsuleId !== capsuleId || row.environment !== environment)
        continue;
      if (!latest || row.generation > latest.generation) latest = row;
    }
    return Promise.resolve(latest);
  }

  hasRetiredDependenciesForConsumer(consumerCapsuleId: string): Promise<boolean> {
    return Promise.resolve(
      this.#legacyDependencyConsumers.has(consumerCapsuleId),
    );
  }

  putOutput(snapshot: Output): Promise<Output> {
    this.#outputs.set(snapshot.id, snapshot);
    return Promise.resolve(snapshot);
  }

  getOutput(id: string): Promise<Output | undefined> {
    return Promise.resolve(this.#outputs.get(id));
  }

  getLatestOutput(capsuleId: string): Promise<Output | undefined> {
    let latest: Output | undefined;
    for (const row of this.#outputs.values()) {
      if (row.capsuleId !== capsuleId) continue;
      // The latest projection is the one at the highest state generation; ties
      // (re-applied same generation) break to the most recently created.
      if (
        !latest ||
        row.stateGeneration > latest.stateGeneration ||
        (row.stateGeneration === latest.stateGeneration &&
          row.createdAt.localeCompare(latest.createdAt) >= 0)
      ) {
        latest = row;
      }
    }
    return Promise.resolve(latest);
  }

  listOutputs(capsuleId: string): Promise<readonly Output[]> {
    return Promise.resolve(
      Array.from(this.#outputs.values())
        .filter((row) => row.capsuleId === capsuleId)
        .sort(
          (a, b) =>
            a.stateGeneration - b.stateGeneration ||
            a.createdAt.localeCompare(b.createdAt) ||
            a.id.localeCompare(b.id),
        ),
    );
  }

  listOutputsByWorkspace(workspaceId: string): Promise<readonly Output[]> {
    return Promise.resolve(
      Array.from(this.#outputs.values()).filter(
        (row) => row.workspaceId === workspaceId,
      ),
    );
  }

  putRunGroup(group: RunGroup): Promise<RunGroup> {
    this.#runGroups.set(group.id, group);
    return Promise.resolve(group);
  }

  getRunGroup(id: string): Promise<RunGroup | undefined> {
    return Promise.resolve(this.#runGroups.get(id));
  }

  listRunGroups(workspaceId: string): Promise<readonly RunGroup[]> {
    return Promise.resolve(
      Array.from(this.#runGroups.values())
        .filter((row) => row.workspaceId === workspaceId)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ),
    );
  }

  putActivityEvent(event: ActivityEvent): Promise<ActivityEvent> {
    this.#activityEvents.set(event.id, event);
    return Promise.resolve(event);
  }

  getActivityEvent(id: string): Promise<ActivityEvent | undefined> {
    return Promise.resolve(this.#activityEvents.get(id));
  }

  listActivityEvents(
    workspaceId: string,
    options: { readonly limit?: number } = {},
  ): Promise<readonly ActivityEvent[]> {
    const limit = clampActivityLimit(options.limit);
    const rows = Array.from(this.#activityEvents.values())
      .filter((row) => row.workspaceId === workspaceId)
      // Newest first: createdAt desc, then id desc as a stable tie-break.
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      )
      .slice(0, limit);
    return Promise.resolve(rows);
  }

  async listActivityEventsForWorkspaces(
    workspaceIds: readonly string[],
    options: { readonly limit?: number } = {},
  ): Promise<readonly ActivityEvent[]> {
    const ids = boundedActivityWorkspaceIds(workspaceIds);
    if (ids.length === 0) return [];
    const idSet = new Set(ids);
    const limit = clampActivityLimit(options.limit);
    return Array.from(this.#activityEvents.values())
      .filter((row) => idSet.has(row.workspaceId))
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      )
      .slice(0, limit);
  }

  listActivityEventsForTargetPage(
    workspaceId: string,
    targetType: string,
    targetId: string,
    params: PageParams,
  ): Promise<Page<ActivityEvent>> {
    const newestFirst = Array.from(this.#activityEvents.values())
      .filter(
        (row) =>
          row.workspaceId === workspaceId &&
          row.targetType === targetType &&
          row.targetId === targetId,
      )
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      );
    return Promise.resolve(pageSortedDesc(newestFirst, params));
  }

  listActivityEventsAfter(
    input: ActivityLedgerPageInput,
  ): Promise<readonly ActivityEvent[]> {
    const limit = clampActivityLedgerPageLimit(input.limit);
    const after = input.after;
    return Promise.resolve(
      Array.from(this.#activityEvents.values())
        .filter((row) =>
          row.createdAt <= input.untilCreatedAt &&
          (after === undefined ||
            row.createdAt > after.createdAt ||
            (row.createdAt === after.createdAt && bytewiseCompare(row.id, after.id) > 0))
        )
        .sort((a, b) =>
          a.createdAt < b.createdAt ? -1 : a.createdAt > b.createdAt ? 1 : bytewiseCompare(a.id, b.id)
        )
        .slice(0, limit),
    );
  }

  async listActivityEventsForWorkspacesPage(
    workspaceIds: readonly string[],
    params: PageParams,
  ): Promise<Page<ActivityEvent>> {
    const ids = new Set(boundedActivityWorkspaceIds(workspaceIds));
    if (ids.size === 0) return { items: [] };
    const newestFirst = Array.from(this.#activityEvents.values())
      .filter((row) => ids.has(row.workspaceId))
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      );
    return pageSortedDesc(newestFirst, params);
  }

  putCredentialMintEvent(
    event: CredentialMintEvent,
  ): Promise<CredentialMintEvent> {
    this.#credentialMintEvents.set(event.id, event);
    return Promise.resolve(event);
  }

  listCredentialMintEventsForRun(
    runId: string,
  ): Promise<readonly CredentialMintEvent[]> {
    return Promise.resolve(
      Array.from(this.#credentialMintEvents.values())
        .filter((row) => row.runId === runId)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ),
    );
  }

  putSecurityFinding(finding: SecurityFinding): Promise<SecurityFinding> {
    this.#securityFindings.set(finding.id, finding);
    return Promise.resolve(finding);
  }

  listSecurityFindings(
    workspaceId: string,
    options: { readonly runId?: string; readonly limit?: number } = {},
  ): Promise<readonly SecurityFinding[]> {
    const limit = clampActivityLimit(options.limit);
    return Promise.resolve(
      Array.from(this.#securityFindings.values())
        .filter((row) => row.workspaceId === workspaceId)
        .filter((row) =>
          options.runId === undefined ? true : row.runId === options.runId,
        )
        .sort(
          (a, b) =>
            b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
        )
        .slice(0, limit),
    );
  }

  async getAppBillingOwnership(capsuleId: string): Promise<Pick<Capsule, "ownerAccountId" | "ownershipEpoch"> | undefined> {
    const capsule = this.#capsules.get(capsuleId);
    if (!capsule) return undefined;
    // Same authority as the SQL/D1 physical columns: the separate ownership tuple.
    const ownership = this.#capsuleOwnership.get(capsuleId);
    return ownership
      ? { ownerAccountId: ownership.ownerAccountId, ownershipEpoch: ownership.ownershipEpoch }
      : { ownerAccountId: capsule.ownerAccountId, ownershipEpoch: capsule.ownershipEpoch ?? 0 };
  }

  /**
   * In-memory equivalent of a `capsule_ownership_transfers` row write. The
   * transfer mutations run on the SQL/D1 authorization stores; this mirror
   * lets memory-backed compositions and parity tests hold the same ledger.
   */
  putCapsuleOwnershipTransfer(row: CapsuleOwnershipTransferRow): void {
    this.#capsuleOwnershipTransfers.set(row.id, structuredClone(row));
  }

  async getAppOwnershipHistory(capsuleId: string, at: string): Promise<AppOwnershipHistory | undefined> {
    const capsule = this.#capsules.get(capsuleId);
    if (!capsule) return undefined;
    const tuple = this.#capsuleOwnership.get(capsuleId);
    const owner = tuple ?? {
      ownerAccountId: capsule.ownerAccountId, ownershipEpoch: capsule.ownershipEpoch ?? 0,
      managementState: "active", managementEpoch: 0,
    };
    if (!owner.ownerAccountId) return undefined;
    const rows = [...this.#capsuleOwnershipTransfers.values()]
      .filter((row) => row.capsuleId === capsuleId)
      .sort((a, b) => a.id.localeCompare(b.id));
    const draining = owner.managementState === "draining"
      ? rows.find((row) => row.state === "pending" && row.drainManagementEpoch === owner.managementEpoch)
      : undefined;
    // Same breadth-first walk as the SQL/D1 recursive read, including its
    // lexical stop condition and the duplicates it would reach.
    const transfers: AppOwnershipTransferRecord[] = [];
    let frontier = [{ depth: 0, epoch: owner.ownershipEpoch, prior: owner.ownerAccountId, settled: 0 }];
    while (frontier.length > 0) {
      const next: typeof frontier = [];
      for (const step of frontier) {
        if (step.settled >= 2 || step.depth >= APP_OWNERSHIP_HISTORY_MAX_TRANSFERS) continue;
        for (const row of rows) {
          if (row.state !== "accepted" || row.toAccountId !== step.prior || row.ownershipEpoch !== step.epoch - 1) continue;
          transfers.push({ ownershipEpoch: row.ownershipEpoch, fromAccountId: row.fromAccountId,
            toAccountId: row.toAccountId, acceptedAt: row.updatedAt });
          next.push({ depth: step.depth + 1, epoch: row.ownershipEpoch, prior: row.fromAccountId,
            settled: step.settled + (row.updatedAt <= at ? 1 : 0) });
        }
      }
      frontier = next;
    }
    return {
      ownerAccountId: owner.ownerAccountId, ownershipEpoch: owner.ownershipEpoch,
      ...(draining ? { drainingTransferCreatedAt: draining.createdAt } : {}), transfers,
    };
  }

  async putUsageEvent(event: UsageEvent): Promise<UsageEvent> {
    const existing = Array.from(this.#usageEvents.values()).find(
      (row) => row.idempotencyKey === event.idempotencyKey,
    );
    if (existing) return existing;
    const normalized = normalizeUsageEvent(event);
    this.#usageEvents.set(event.id, normalized);
    return normalized;
  }

  /** Additive backfill only; never change an already attributed payer. */
  setUsagePayerIfMissing(eventId: string, payerAccountId: string): boolean {
    const current = this.#usageEvents.get(eventId);
    if (!current || current.payerAccountId) return false;
    this.#usageEvents.set(eventId, { ...current, payerAccountId });
    return true;
  }

  listUsageEvents(workspaceId: string): Promise<readonly UsageEvent[]> {
    return Promise.resolve(
      Array.from(this.#usageEvents.values())
        .filter((row) => row.workspaceId === workspaceId)
        .sort(
          (a, b) =>
            a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
        ),
    );
  }

  async getCapsuleUsageTotals(capsuleId: string): Promise<CapsuleUsageTotals> {
    const events = Array.from(this.#usageEvents.values()).filter(
      (event) => event.capsuleId === capsuleId,
    );
    const rated = events.filter((event) => event.ratingStatus === "rated");
    return {
      usdMicros: rated.reduce((sum, event) => sum + event.usdMicros, 0),
      eventCount: events.length,
      ratedEventCount: rated.length,
    };
  }

  async listUsageEventsPage(
    workspaceId: string,
    params: PageParams,
    viewer?: AppListViewer,
  ): Promise<Page<UsageEvent>> {
    const hidden = viewer ? this.#appListHidden(viewer) : undefined;
    const newestFirst = (await this.listUsageEvents(workspaceId)).filter((row) => !hidden?.usage(row)).sort(
      (a, b) =>
        b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
    );
    return pageSortedDesc(newestFirst, params);
  }

  async listUsageEventsForPayerPage(
    payerAccountId: string,
    params: PageParams,
  ): Promise<Page<UsageEvent>> {
    const newestFirst = Array.from(this.#usageEvents.values())
      .filter((event) => event.payerAccountId === payerAccountId)
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      );
    return pageSortedDesc(newestFirst, params);
  }

  putBackupRecord(record: BackupRecord): Promise<BackupRecord> {
    this.#backupRecords.set(record.id, record);
    return Promise.resolve(record);
  }

  getBackupRecord(id: string): Promise<BackupRecord | undefined> {
    return Promise.resolve(this.#backupRecords.get(id));
  }

  listBackupRecords(workspaceId: string): Promise<readonly BackupRecord[]> {
    return Promise.resolve(
      Array.from(this.#backupRecords.values())
        .filter((row) => row.workspaceId === workspaceId)
        // Newest first: createdAt desc, then id desc as a stable tie-break.
        .sort(
          (a, b) =>
            b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
        ),
    );
  }

  async listBackupRecordsPage(
    workspaceId: string,
    params: PageParams,
    viewer?: AppListViewer,
  ): Promise<Page<BackupRecord>> {
    const hidden = viewer ? this.#appListHidden(viewer) : undefined;
    // Newest-first listing ⇒ descending keyset pager.
    return pageSortedDesc((await this.listBackupRecords(workspaceId)).filter((row) => !hidden?.backup(row)), params);
  }

  listBackupRecordsPageForCapsule(
    capsuleId: string,
    params: PageParams,
  ): Promise<Page<BackupRecord>> {
    const newestFirst = Array.from(this.#backupRecords.values())
      .filter((row) => row.capsuleId === capsuleId)
      .sort(
        (a, b) =>
          b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id),
      );
    return Promise.resolve(pageSortedDesc(newestFirst, params));
  }
}

/**
 * Clamps an Activity listing limit to `1..ACTIVITY_MAX_LIMIT`, defaulting to
 * `ACTIVITY_DEFAULT_LIMIT` when unset / non-finite (spec §27). The route layer
 * already rejects an out-of-range explicit limit; this is the store-side floor.
 */
export function clampActivityLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return ACTIVITY_DEFAULT_LIMIT;
  }
  const floored = Math.floor(limit);
  if (floored < 1) return 1;
  if (floored > ACTIVITY_MAX_LIMIT) return ACTIVITY_MAX_LIMIT;
  return floored;
}

export const ACTIVITY_WORKSPACE_BATCH_LIMIT = 12;

export interface ActivityLedgerPageInput {
  readonly after?: { readonly createdAt: string; readonly id: string };
  /** Inclusive upper bound on `createdAt` (ISO-8601). */
  readonly untilCreatedAt: string;
  readonly limit: number;
}

export const ACTIVITY_LEDGER_PAGE_MAX_LIMIT = 90;

export function clampActivityLedgerPageLimit(limit: number): number {
  return Number.isSafeInteger(limit)
    ? Math.max(1, Math.min(ACTIVITY_LEDGER_PAGE_MAX_LIMIT, limit))
    : ACTIVITY_LEDGER_PAGE_MAX_LIMIT;
}

/** UTF-8/bytewise order for ASCII ids, matching SQLite BINARY and PostgreSQL "C". */
function bytewiseCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function boundedActivityWorkspaceIds(
  workspaceIds: readonly string[],
): readonly string[] {
  const ids = [...new Set(workspaceIds.map((id) => id.trim()))];
  if (
    ids.some((id) => id.length === 0) ||
    ids.length > ACTIVITY_WORKSPACE_BATCH_LIMIT
  ) {
    throw new RangeError(
      `Activity Workspace batch must contain at most ${ACTIVITY_WORKSPACE_BATCH_LIMIT} unique non-empty ids`,
    );
  }
  return ids;
}

/** Store-side clamp for Workspace Run listings. Route layers reject bad input. */
export function clampRunListLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return RUN_LIST_DEFAULT_LIMIT;
  }
  const floored = Math.floor(limit);
  if (floored < 1) return 1;
  if (floored > RUN_LIST_MAX_LIMIT) return RUN_LIST_MAX_LIMIT;
  return floored;
}

const RECOVERABLE_RUN_LIST_DEFAULT_LIMIT = 100;
const RECOVERABLE_RUN_LIST_MAX_LIMIT = 5_000;

export function clampRecoverableOpenTofuRunListLimit(
  limit: number | undefined,
): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return RECOVERABLE_RUN_LIST_DEFAULT_LIMIT;
  }
  const floored = Math.floor(limit);
  if (floored < 1) return 1;
  if (floored > RECOVERABLE_RUN_LIST_MAX_LIMIT) {
    return RECOVERABLE_RUN_LIST_MAX_LIMIT;
  }
  return floored;
}

/** True only for rows that can change whether a Capsule runtime is safe. */
export function runtimeSafetyCandidate(
  row: ApplyRun | Run,
  capsuleId: string,
): boolean {
  if (row.capsuleId !== capsuleId) return false;
  if (isApplyRunRecord(row)) {
    if (row.operation === "destroy") {
      if (
        row.status === "queued" ||
        row.status === "running" ||
        row.status === "succeeded"
      ) {
        return true;
      }
      if (row.status === "failed") return applyRunMutationDispatched(row);
      return row.status === "expired" && row.startedAt !== undefined;
    }
    // A normal apply keeps the pinned revision while queued/running. A prior
    // unsafe result therefore remains decisive until a later apply succeeds.
    if (row.status === "succeeded") return true;
    if (row.status === "failed") return applyRunMutationDispatched(row);
    return row.status === "expired" && row.startedAt !== undefined;
  }
  return (
    row.type === "restore" &&
    ["queued", "running", "succeeded", "failed", "expired"].includes(row.status)
  );
}

/**
 * Stable runner diagnostics that prove an Apply stopped before provider
 * mutation could begin. Keep the SQL-backed stores in lockstep with this
 * exported list; human-readable messages are deliberately not authority.
 */
export const PRE_PROVIDER_RUNNER_FAILURE_DIAGNOSTIC_CODES = [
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
  // The runner Durable Object durably fenced its `preparing` mutation
  // authority as `not_dispatched` before the container received the
  // Apply/Destroy request. It is never relayed from container output and never
  // emitted after dispatch. A lifecycle action that already ran still makes
  // the Run decisive (see applyRunMutationDispatched).
  "runner_mutation_not_dispatched",
] as const;

const PRE_PROVIDER_RUNNER_FAILURE_DIAGNOSTIC_CODE_SET = new Set<string>(
  PRE_PROVIDER_RUNNER_FAILURE_DIAGNOSTIC_CODES,
);

function applyRunStoppedBeforeProviderMutation(row: ApplyRun): boolean {
  return (
    row.diagnostics?.some(
      (diagnostic) =>
        diagnostic.severity === "error" &&
        diagnostic.code !== undefined &&
        PRE_PROVIDER_RUNNER_FAILURE_DIAGNOSTIC_CODE_SET.has(diagnostic.code),
    ) ?? false
  );
}

/**
 * Failed apply/destroy rows are decisive only after provider dispatch or a
 * service-side lifecycle action was actually invoked. Pre-flight credential,
 * policy, stale-plan, unavailable-activator, or queue failures cannot have
 * changed the Capsule and therefore keep the last pinned runtime revision.
 */
export function applyRunMutationDispatched(row: ApplyRun): boolean {
  // A lifecycle action that ran is a Capsule mutation even when the later
  // provider step failed before dispatch: the per-action audit event carries
  // that proof (`actionDispatched`) without the terminal-event flag.
  const lifecycleActionDispatched = row.auditEvents.some(
    (event) =>
      event.data?.lifecycleActionDispatched === true ||
      (event.type.startsWith("lifecycle_action.") &&
        event.data?.actionDispatched === true),
  );
  if (lifecycleActionDispatched) return true;
  return applyRunProviderMutationDispatched(row);
}

/** Provider execution evidence only; a cleanup action cannot authorize a new destroy. */
export function applyRunProviderMutationDispatched(row: ApplyRun): boolean {
  const providerRunnerInvoked = row.auditEvents.some(
    (event) => event.data?.providerDispatched === true,
  );
  return providerRunnerInvoked && !applyRunStoppedBeforeProviderMutation(row);
}

export function capsuleRuntimeSafetyFromRun(
  row: ApplyRun | Run,
): CapsuleRuntimeSafety {
  if (isApplyRunRecord(row)) {
    if (row.operation === "destroy") {
      if (row.status === "succeeded") {
        return { phase: "retired", runId: row.id, runType: "destroy_apply" };
      }
      if (row.status === "queued" || row.status === "running") {
        return {
          phase: "terminating",
          runId: row.id,
          runType: "destroy_apply",
        };
      }
      return { phase: "unknown", runId: row.id, runType: "destroy_apply" };
    }
    return row.status === "succeeded"
      ? { phase: "safe", runId: row.id, runType: "apply" }
      : { phase: "unknown", runId: row.id, runType: "apply" };
  }
  return row.status === "succeeded"
    ? { phase: "safe", runId: row.id, runType: "restore" }
    : { phase: "unknown", runId: row.id, runType: "restore" };
}

/**
 * True while a destructive Run can still mutate the Capsule after every
 * already-terminal Run in the ledger. Creation time cannot order this case: a
 * restore may wait for approval, then become queued long after a newer apply
 * succeeded. An in-flight restore/destroy therefore always wins the safety
 * projection until it reaches a terminal status.
 */
export function runtimeSafetyCandidateIsInFlight(row: ApplyRun | Run): boolean {
  if (isApplyRunRecord(row)) {
    return (
      row.operation === "destroy" &&
      (row.status === "queued" || row.status === "running")
    );
  }
  return (
    row.type === "restore" &&
    (row.status === "queued" || row.status === "running")
  );
}

/**
 * Timestamp of the decisive safety EFFECT, rather than immutable Run creation.
 * Apply-family rows maintain numeric updated/finished timestamps. Restore rows
 * use an ISO finished/started time plus the numeric heartbeat stamped by the
 * fenced claim/terminal transition. Legacy rows fall back to createdAt.
 */
export function runtimeSafetyCandidateEffectTimestamp(
  row: ApplyRun | Run,
): number {
  if (isApplyRunRecord(row)) {
    return (
      runTimestampValue(row.finishedAt) ??
      runTimestampValue(row.updatedAt) ??
      runTimestampValue(row.heartbeatAt) ??
      runTimestampValue(row.startedAt) ??
      runTimestampValue(row.createdAt) ??
      0
    );
  }
  return (
    runTimestampValue(row.finishedAt) ??
    runTimestampValue(row.heartbeatAt) ??
    runTimestampValue(row.startedAt) ??
    runTimestampValue(row.createdAt) ??
    0
  );
}

/** Fail-closed tie breaker when two effects share the same clock tick. */
export function runtimeSafetyCandidateRiskRank(row: ApplyRun | Run): number {
  const phase = capsuleRuntimeSafetyFromRun(row).phase;
  if (phase === "retired") return 3;
  if (phase === "terminating") return 2;
  if (phase === "unknown") return 1;
  return 0;
}

/**
 * Shared newest-decisive-first ordering used by the in-memory backend and
 * mirrored by the PostgreSQL/D1 ORDER BY expressions.
 */
export function compareRuntimeSafetyCandidatesDesc(
  a: ApplyRun | Run,
  b: ApplyRun | Run,
): number {
  return (
    Number(runtimeSafetyCandidateIsInFlight(b)) -
      Number(runtimeSafetyCandidateIsInFlight(a)) ||
    runtimeSafetyCandidateEffectTimestamp(b) -
      runtimeSafetyCandidateEffectTimestamp(a) ||
    runtimeSafetyCandidateRiskRank(b) - runtimeSafetyCandidateRiskRank(a) ||
    b.id.localeCompare(a.id)
  );
}

/** Newest-first sort across internal numeric timestamps and ISO public rows. */
export function compareStoredRunRecordsDesc(
  a: StoredRunRecord,
  b: StoredRunRecord,
): number {
  return (
    storedRunRecordTimestamp(b) - storedRunRecordTimestamp(a) ||
    b.id.localeCompare(a.id)
  );
}

/** Binary/code-point ordering used by keyset queries to match SQL C/BINARY. */
function compareRunIdsBinary(a: string, b: string): number {
  const left = Array.from(a, (character) => character.codePointAt(0)!);
  const right = Array.from(b, (character) => character.codePointAt(0)!);
  const length = Math.min(left.length, right.length);
  for (let index = 0; index < length; index += 1) {
    const difference = left[index]! - right[index]!;
    if (difference !== 0) return difference;
  }
  return left.length - right.length;
}

/** Oldest-first sort across internal numeric timestamps and ISO public rows. */
export function compareStoredRunRecordsAsc(
  a: StoredRunRecord,
  b: StoredRunRecord,
): number {
  return (
    storedRunRecordTimestamp(a) - storedRunRecordTimestamp(b) ||
    a.id.localeCompare(b.id)
  );
}

function memoryCommittedPostApplyRecoveryRows(
  stateVersions: ReadonlyMap<string, StateVersion>,
  outputs: ReadonlyMap<string, Output>,
  failedApplyRun: ApplyRun,
  proof: InstallConfigCommittedPostApplyRecoveryProof,
): CommittedPostApplyRecoveryRows | undefined {
  const stateVersion = stateVersions.get(proof.stateVersionId);
  const output = outputs.get(proof.outputId);
  return stateVersion && output
    ? { failedApplyRun: publicStoredRun(failedApplyRun), stateVersion, output }
    : undefined;
}

export function isRecoverableOpenTofuRunRecord(
  row: StoredRunRecord,
  options: RecoverableOpenTofuRunListOptions,
): boolean {
  if (
    isApplyRunRecord(row) &&
    (row.status === "succeeded" || row.status === "failed") &&
    (applyRunBillingCapturePending(row) || applyRunRunnerUsagePending(row))
  ) {
    const committedAt =
      runTimestampValue(row.finishedAt) ??
      runTimestampValue(row.updatedAt) ??
      storedRunRecordTimestamp(row);
    return (
      Number.isFinite(committedAt) &&
      committedAt > 0 &&
      committedAt <= options.staleQueuedBeforeMs
    );
  }
  if (row.status !== "queued" && row.status !== "running") return false;
  if (!isDispatchableOpenTofuRunRecord(row)) return false;
  const createdAt = storedRunRecordTimestamp(row);
  if (!Number.isFinite(createdAt) || createdAt <= 0) return false;
  if (row.status === "queued") {
    return createdAt <= options.staleQueuedBeforeMs;
  }
  const reference =
    typeof row.heartbeatAt === "number" && Number.isFinite(row.heartbeatAt)
      ? row.heartbeatAt
      : (runTimestampValue(row.startedAt) ?? createdAt);
  return reference <= options.staleRunningBeforeMs;
}

export function isPendingRuntimeSecretRetirementRun(
  row: StoredRunRecord,
  staleBeforeMs: number,
): row is ApplyRun {
  if (
    !isApplyRunRecord(row) ||
    (row.status !== "succeeded" && row.status !== "failed") ||
    !applyRunRuntimeSecretRetirementPending(row)
  ) {
    return false;
  }
  const lastAttempt =
    runTimestampValue(row.updatedAt) ??
    runTimestampValue(row.finishedAt) ??
    storedRunRecordTimestamp(row);
  return (
    Number.isFinite(lastAttempt) &&
    lastAttempt > 0 &&
    lastAttempt <= staleBeforeMs
  );
}

export function comparePendingRuntimeSecretRetirementRunsAsc(
  left: ApplyRun,
  right: ApplyRun,
): number {
  const attempt = (run: ApplyRun) =>
    runTimestampValue(run.updatedAt) ??
    runTimestampValue(run.finishedAt) ??
    storedRunRecordTimestamp(run);
  return attempt(left) - attempt(right) || left.id.localeCompare(right.id);
}

/** Builds the value-free CAS replacement shared by every store adapter. */
export function runtimeSecretRetirementDispatchAttempt(
  row: StoredRunRecord,
  input: RuntimeSecretRetirementDispatchClaimInput,
): ApplyRun | undefined {
  if (
    row.id !== input.runId ||
    !isPendingRuntimeSecretRetirementRun(row, input.staleBeforeMs) ||
    !Number.isFinite(input.attemptedAt) ||
    input.attemptedAt <= 0
  ) {
    return undefined;
  }
  const attemptedAt = Math.max(
    Math.floor(input.attemptedAt),
    Math.floor(row.updatedAt) + 1,
  );
  return {
    ...row,
    updatedAt: attemptedAt,
    auditEvents: [
      ...row.auditEvents,
      {
        id: `audit_runtime_secret_retirement_deferred_${row.id}_${attemptedAt}_${row.auditEvents.length}`,
        type: APPLY_RUNTIME_SECRET_RETIREMENT_DEFERRED_EVENT,
        at: attemptedAt,
      },
    ],
  };
}

export function storedRunRecordTimestamp(row: StoredRunRecord): number {
  return runTimestampValue(row.createdAt) ?? 0;
}

function runTimestampValue(
  value: number | string | undefined,
): number | undefined {
  if (typeof value === "number") return value;
  if (value === undefined) return undefined;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}

function isDispatchableOpenTofuRunRecord(row: StoredRunRecord): boolean {
  if (isPlanRunRecord(row)) return true;
  if (isApplyRunRecord(row)) return true;
  if (isSourceSyncRunRecord(row)) return true;
  return isRestoreRunRecord(row);
}

/**
 * A rebind may not race provider execution or a Plan that is still computing.
 * Already-computed Plans are superseded by the epoch transition and cannot be
 * applied afterward; terminal/consumed rows remain historical evidence.
 */
export function runBlocksCapsuleInstallConfigRebind(
  row: StoredRunRecord,
  capsuleId: string,
  currentExecutionAuthorityEpoch: number,
): boolean {
  if (isApplyRunRecord(row)) {
    if (row.capsuleId !== capsuleId) return false;
    return row.status === "queued" || row.status === "running";
  }
  if (isPlanRunRecord(row)) {
    if (row.capsuleId !== capsuleId) return false;
    if (row.appliedApplyRunId) return false;
    if (
      row.capsuleExecutionAuthorityEpoch !== undefined &&
      row.capsuleExecutionAuthorityEpoch !== currentExecutionAuthorityEpoch
    ) {
      return false;
    }
    return (
      row.status === "queued" ||
      row.status === "running"
    );
  }
  return false;
}

function memoryProviderBindingSetForCapsule(
  bindingSets: ReadonlyMap<string, ProviderBindingSet>,
  capsuleId: string,
  environment: string,
): ProviderBindingSet | undefined {
  return [...bindingSets.values()].find(
    (bindingSet) =>
      bindingSet.capsuleId === capsuleId &&
      bindingSet.environment === environment,
  );
}

export function providerBindingSetTargetsCapsule(
  bindingSet: ProviderBindingSet,
  capsule: Capsule,
): boolean {
  return typeof bindingSet.id === "string" && bindingSet.id.length > 0 &&
    bindingSet.workspaceId === capsule.workspaceId &&
    bindingSet.capsuleId === capsule.id &&
    bindingSet.environment === capsule.environment;
}

export function isPlanRunRecord(row: StoredRunRecord): row is PlanRun {
  return "sourceDigest" in row && "variablesDigest" in row;
}

export function isApplyRunRecord(row: StoredRunRecord): row is ApplyRun {
  return "planRunId" in row && "expected" in row;
}

export function isSourceSyncRunRecord(row: StoredRunRecord): row is SourceSyncRun {
  return "kind" in row && row.kind === "source_sync";
}

function isSourceSyncSnapshotProducer(
  value: unknown,
  id: string,
  workspaceId: string,
  sourceId: string,
  snapshotId: string,
): value is SourceSyncRun {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const run = value as Record<string, unknown>;
  if (
    run.id !== id || run.kind !== "source_sync" || run.workspaceId !== workspaceId ||
    run.sourceId !== sourceId || run.status !== "succeeded" || run.snapshotId !== snapshotId ||
    run.requestedSnapshotId !== undefined
  ) return false;
  for (const field of [
    "url", "ref", "path", "archiveRef", "createdAt", "updatedAt", "resolvedCommit",
  ]) {
    const text = run[field];
    if (typeof text !== "string" || text.length === 0) return false;
  }
  const { finishedAt, archiveDigest, archiveSizeBytes } = run;
  return (finishedAt === undefined || typeof finishedAt === "string") &&
    (archiveDigest === undefined || typeof archiveDigest === "string") &&
    (archiveSizeBytes === undefined || (
      typeof archiveSizeBytes === "number" && Number.isSafeInteger(archiveSizeBytes) && archiveSizeBytes >= 0
    ));
}

/** Verify a uniquely selected producer against the indexed identity before projecting it. */
export function readSourceSyncSnapshotProducer(
  value: unknown,
  id: string,
  workspaceId: string,
  sourceId: string,
  snapshotId: string,
): SourceSyncRun | undefined {
  return isSourceSyncSnapshotProducer(value, id, workspaceId, sourceId, snapshotId)
    ? publicStoredRun(value)
    : undefined;
}

function isPublicRunRecord(row: StoredRunRecord): row is Run {
  return (
    !isPlanRunRecord(row) &&
    !isApplyRunRecord(row) &&
    !isSourceSyncRunRecord(row)
  );
}

/**
 * The persisted run kind of a ledger row: the SQL stores' `type`/`kind`
 * column, which equals the public Run `type`.
 */
function storedRunRecordKind(row: StoredRunRecord): string {
  if (isPlanRunRecord(row)) {
    return row.driftCheck === true
      ? "drift_check"
      : row.operation === "destroy"
        ? "destroy_plan"
        : "plan";
  }
  if (isApplyRunRecord(row)) {
    return row.operation === "destroy" ? "destroy_apply" : "apply";
  }
  if (isSourceSyncRunRecord(row)) return "source_sync";
  return row.type;
}

/** The Capsule column the SQL stores persist for a ledger row. */
function storedRunRecordCapsuleId(row: StoredRunRecord): string | undefined {
  return isSourceSyncRunRecord(row) ? undefined : row.capsuleId;
}

export function isRestoreRunRecord(row: StoredRunRecord): row is Run {
  return isPublicRunRecord(row) && row.type === "restore";
}

function transitionKindForRun(
  row: StoredRunRecord,
): TransitionRunInput["kind"] | undefined {
  if (isPlanRunRecord(row)) return "plan";
  if (isApplyRunRecord(row)) return "apply";
  if (isSourceSyncRunRecord(row)) return "source_sync";
  return isRestoreRunRecord(row) ? "restore" : undefined;
}

function resolvedHeartbeat(
  input: Pick<TransitionRunInput, "heartbeatAt" | "run">,
): { readonly heartbeatAt?: number } {
  const heartbeatAt = input.heartbeatAt ?? input.run.heartbeatAt;
  return heartbeatAt === undefined ? {} : { heartbeatAt };
}

function stripRunHeartbeat<R extends PlanRun | ApplyRun | SourceSyncRun | Run>(
  run: R,
): R {
  const { heartbeatAt, ...withoutHeartbeat } = run;
  void heartbeatAt;
  return withoutHeartbeat as R;
}

export function normalizeCapsule(capsule: Capsule): Capsule {
  if (capsule.compatibilityStatus !== undefined) {
    normalizeStoredCapsuleCompatibilityLevel(capsule.compatibilityStatus);
  }
  return capsule;
}

export function normalizeSourceSnapshot(
  snapshot: SourceSnapshot,
): SourceSnapshot {
  if (snapshot.origin !== "git" || !snapshot.sourceId?.trim()) {
    throw new TypeError(
      "SourceSnapshot must originate from a registered Git Source",
    );
  }
  return snapshot;
}

function normalizeUsageEvent(event: UsageEvent): UsageEvent {
  const usdMicros = usageEventUsdMicros(event);
  return {
    ...event,
    workspaceId: event.workspaceId,
    usdMicros,
  };
}

/**
 * Capsule statuses the per-app scheduled sweep visits: `stale` ones may get an
 * auto-plan, `active` ones a drift check. Every store filters the
 * `active_capsules` cursor lane by exactly this list.
 */
export const SCHEDULED_SWEEP_CAPSULE_STATUS_LIST = [
  "active",
  "stale",
] as const satisfies readonly Capsule["status"][];

const SCHEDULED_SWEEP_CAPSULE_STATUSES: ReadonlySet<string> = new Set(
  SCHEDULED_SWEEP_CAPSULE_STATUS_LIST,
);

function compareSweepPosition(
  left: ScheduledSweepCursorPosition,
  right: ScheduledSweepCursorPosition,
): number {
  const leftTime = Number(left.createdAt);
  const rightTime = Number(right.createdAt);
  const timeOrder = Number.isFinite(leftTime) && Number.isFinite(rightTime)
    ? leftTime - rightTime
    : compareRunIdsBinary(left.createdAt, right.createdAt);
  return timeOrder || compareRunIdsBinary(left.id, right.id);
}

function workspaceMemberKey(workspaceId: string, accountId: string): string {
  return `${workspaceId}\u0000${accountId}`;
}

function requiredIntentLifecycleTimestamp(value: string, field: string): string {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    !Number.isFinite(Date.parse(value))
  ) {
    throw new TypeError(`${field} must be a valid timestamp`);
  }
  return value;
}

function isArchivedWorkspace(workspace: Workspace): boolean {
  return (
    typeof workspace.archivedAt === "string" && workspace.archivedAt.length > 0
  );
}

function compareWorkspaceCreatedAsc(a: Workspace, b: Workspace): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

function compareWorkspaceUpdatedDesc(a: Workspace, b: Workspace): number {
  return b.updatedAt.localeCompare(a.updatedAt) || a.id.localeCompare(b.id);
}

function accountWorkspaceKeyset(
  workspace: Workspace,
  order: AccountWorkspaceListParams["order"],
): { readonly createdAt: string; readonly id: string } {
  return {
    createdAt:
      order === "updated_desc" ? workspace.updatedAt : workspace.createdAt,
    id: workspace.id,
  };
}

function workspaceAfterAccountCursor(
  workspace: Workspace,
  order: AccountWorkspaceListParams["order"],
  cursor: { readonly createdAt: string; readonly id: string },
): boolean {
  const keyset = accountWorkspaceKeyset(workspace, order);
  if (order === "updated_desc") {
    return (
      keyset.createdAt < cursor.createdAt ||
      (keyset.createdAt === cursor.createdAt && keyset.id > cursor.id)
    );
  }
  return (
    keyset.createdAt > cursor.createdAt ||
    (keyset.createdAt === cursor.createdAt && keyset.id > cursor.id)
  );
}

function maybeWarnInMemoryStore(storeName: string): void {
  if (!shouldWarnInMemoryStore()) return;
  log.warn("service.deploy_control.in_memory_store", {
    store: storeName,
    detail:
      "OpenTofu Run, Capsule, StateVersion, and Output records will NOT persist " +
      "across restart or isolate recycle. Inject a durable store for " +
      "production/staging.",
  });
}

function shouldWarnInMemoryStore(): boolean {
  const env = readEnvMap();
  if (env === undefined) return true;
  if (env.get("PRODUCTION")) return true;
  const nodeEnv = env.get("NODE_ENV");
  if (typeof nodeEnv === "string" && nodeEnv.toLowerCase() === "production") {
    return true;
  }
  return false;
}

function readEnvMap(): { get(name: string): string | undefined } | undefined {
  const runtime = currentRuntime();
  if (runtime.kind === "workers" || runtime.kind === "unknown") {
    return undefined;
  }
  return runtime.env;
}
