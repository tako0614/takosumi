/**
 * Unified Run read-projection facade (Core Specification §6.8 / §19 / §30).
 *
 * A thin collaborator pulled out of `OpenTofuController`: every method
 * here is a read-only projection over the {@link OpenTofuControlStore} (no
 * mutation, no run-execution coupling, no credential mint). The controller holds
 * one instance and re-exposes the public reads (`getRun` / `getRunLogs` /
 * `getRunEvents` / `getRunCost`) on its public API unchanged, so the `/api` run
 * ledger route layers keep calling the controller surface.
 *
 * Pure approval semantics live in projection_run alongside the Run projection;
 * this service delegates to that same predicate used by fenced cancellation.
 * Capsule context is also derived from the stored PlanRun alone. List reads
 * bulk-fetch those PlanRuns so ApplyRun projection does not issue one store
 * read per row.
 */

import type {
  ApplyRun,
  DeployControlAuditEvent,
  PlanRun,
  RunDiagnostic,
} from "@takosumi/internal/deploy-control-api";
import type { SourceSyncRun } from "takosumi-contract/sources";
import type {
  Run,
  RunCostInfo,
  RunEventsResponse,
  RunCredentialMintEvidence,
  RunLogsResponse,
  RunType,
} from "takosumi-contract/runs";
import {
  type OpenTofuControlStore,
  type RecoverableOpenTofuRunListOptions,
  type RunListPosition,
  type StoredRunRecord,
} from "./store.ts";
import { applyRunRunnerUsagePending } from "./run_finalization.ts";
import { storedRunRecordTimestamp } from "./run_timestamp.ts";
import { OpenTofuControllerError, requireNonEmptyString } from "./errors.ts";
import {
  planRunAwaitsApproval,
  projectApplyRun,
  projectPlanRun,
  projectPlanRunCost,
  projectSourceSyncRun,
} from "./projection_run.ts";
import type { AppListViewer } from "../app-ownership/list-visibility.ts";

/**
 * Recorded Capsule context + source/dependency snapshot projection threaded
 * onto the §19 Run projection options. Empty for runs without Capsule
 * context.
 */
export interface RunCapsuleProjection {
  capsuleId?: string;
  environment?: string;
  sourceSnapshotId?: string;
  compatibilityReportId?: string;
  dependencySnapshotId?: string;
  runGroupId?: string;
}

type LocatedRunRecord =
  | { kind: "plan"; row: PlanRun }
  | { kind: "apply"; row: ApplyRun }
  | { kind: "source_sync"; row: SourceSyncRun }
  | { kind: "compatibility_check" | "backup_or_restore" | "state_recovery"; row: Run };

type RunQueryStore = Pick<OpenTofuControlStore,
  | "getApplyRun"
  | "getBackupRun"
  | "getCompatibilityCheckRun"
  | "getPlanRun"
  | "getPlanRunsByIds"
  | "getSourceSyncRun"
  | "getStateRecoveryRun"
  | "listCredentialMintEventsForRun"
  | "listPendingRuntimeSecretRetirementRuns"
  | "listRecoverableOpenTofuRuns"
  | "listRunsByCapsulePage"
  | "listRunsByWorkspace"
  | "listRunsByWorkspacePage"
>;

/** Read-only unified Run projections over the run ledger. */
export class RunQueryService {
  readonly #store: RunQueryStore;

  constructor(store: RunQueryStore) {
    this.#store = store;
  }

  /**
   * Resolves a run id to the unified §6.8 {@link Run} projection, looking across
   * the Run ledgers in their lookup order. `waiting_approval`
   * is now a PERSISTED status (an approval gate parks the plan there at
   * completion); the projection reads it back directly.
   */
  async getRun(id: string): Promise<Run> {
    const run = await this.#requireRunRecord(id);
    switch (run.kind) {
      case "plan":
        return this.#projectPlan(run.row);
      case "apply":
        return this.#projectApply(run.row);
      case "source_sync":
        return projectSourceSyncRun(run.row);
      case "compatibility_check":
      case "backup_or_restore":
      case "state_recovery":
        return run.row;
    }
  }

  async #requireRunRecord(id: string): Promise<LocatedRunRecord> {
    requireNonEmptyString(id, "runId");
    const planRun = await this.#store.getPlanRun(id);
    if (planRun) return { kind: "plan", row: planRun };
    const applyRun = await this.#store.getApplyRun(id);
    if (applyRun) return { kind: "apply", row: applyRun };
    const sync = await this.#store.getSourceSyncRun(id);
    if (sync) return { kind: "source_sync", row: sync };
    const compatibilityCheck = await this.#store.getCompatibilityCheckRun(id);
    if (compatibilityCheck) return { kind: "compatibility_check", row: compatibilityCheck };
    const backupRun = await this.#store.getBackupRun(id);
    if (backupRun) return { kind: "backup_or_restore", row: backupRun };
    const recoveryRun = await this.#store.getStateRecoveryRun(id);
    if (recoveryRun) return { kind: "state_recovery", row: recoveryRun };
    throw new OpenTofuControllerError("not_found", `run ${id} not found`);
  }

  /**
   * Lists a Workspace's unified Run projections newest first. The store returns
   * raw internal run rows with DB-side limit/order. Project them directly so
   * the dashboard list does not re-read every selected row by id; ApplyRun rows
   * still read their source PlanRun once when they need Capsule context.
   */
  async listRuns(
    workspaceId: string,
    options: { readonly limit?: number } = {},
  ): Promise<readonly Run[]> {
    requireNonEmptyString(workspaceId, "workspaceId");
    const rows = await this.#store.listRunsByWorkspace(workspaceId, options);
    return await this.#projectStoredRuns(rows);
  }

  async listRunsPage(
    workspaceId: string,
    options: { readonly limit?: number; readonly cursor?: string } = {},
    viewer?: AppListViewer,
  ): Promise<{ readonly runs: readonly Run[]; readonly nextCursor?: string }> {
    requireNonEmptyString(workspaceId, "workspaceId");
    const after = options.cursor === undefined
      ? undefined
      : decodeRunListCursor(options.cursor);
    const page = await this.#store.listRunsByWorkspacePage(workspaceId, {
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(after ? { after } : {}),
    }, viewer);
    const runs = await this.#projectStoredRuns(page.rows);
    const last = page.rows.at(-1);
    return {
      runs,
      ...(page.hasMore && last
        ? { nextCursor: encodeRunListCursor({
            createdAtMillis: storedRunRecordTimestamp(last),
            id: last.id,
          }) }
        : {}),
    };
  }

  /**
   * Lists one Capsule's unified Run projections newest first, with the same
   * opaque keyset cursor as the Workspace listing. `types` narrows the page to
   * exact Run types at the store; the caller authorizes the Capsule first.
   */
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
    requireNonEmptyString(capsuleId, "capsuleId");
    requireNonEmptyString(options.workspaceId, "workspaceId");
    const after = options.cursor === undefined
      ? undefined
      : decodeRunListCursor(options.cursor);
    const page = await this.#store.listRunsByCapsulePage(capsuleId, {
      workspaceId: options.workspaceId,
      ...(options.limit !== undefined ? { limit: options.limit } : {}),
      ...(after ? { after } : {}),
      ...(options.types !== undefined ? { kinds: options.types } : {}),
      ...(options.planRunId !== undefined ? { planRunId: options.planRunId } : {}),
    });
    const runs = await this.#projectStoredRuns(page.rows);
    const last = page.rows.at(-1);
    return {
      runs,
      ...(page.hasMore && last
        ? { nextCursor: encodeRunListCursor({
            createdAtMillis: storedRunRecordTimestamp(last),
            id: last.id,
          }) }
        : {}),
    };
  }

  async listRecoverableOpenTofuRuns(
    options: RecoverableOpenTofuRunListOptions,
  ): Promise<readonly Run[]> {
    const rows = await this.#store.listRecoverableOpenTofuRuns(options);
    return await this.#projectStoredRuns(rows);
  }

  async hasPendingRunnerUsage(input: {
    readonly runId: string;
    readonly workspaceId: string;
  }): Promise<boolean> {
    requireNonEmptyString(input.runId, "runId");
    requireNonEmptyString(input.workspaceId, "workspaceId");
    const run = await this.#store.getApplyRun(input.runId);
    return run !== undefined && run.workspaceId === input.workspaceId &&
      applyRunRunnerUsagePending(run);
  }

  async listPendingRuntimeSecretRetirementRuns(options: {
    readonly staleBeforeMs: number;
    readonly limit?: number;
  }): Promise<readonly Run[]> {
    const rows = await this.#store.listPendingRuntimeSecretRetirementRuns(
      options,
    );
    return await this.#projectStoredRuns(rows);
  }

  async #projectStoredRuns(rows: readonly StoredRunRecord[]): Promise<readonly Run[]> {
    const planRunIds = [
      ...new Set(
        rows
          .filter(isStoredApplyRun)
          .map((row) => row.planRunId),
      ),
    ];
    const plansById = new Map(
      (await this.#store.getPlanRunsByIds(planRunIds)).map((plan) => [
        plan.id,
        plan,
      ]),
    );
    return await Promise.all(
      rows.map((row) => this.#projectStoredRun(row, plansById)),
    );
  }

  async #projectStoredRun(
    row: StoredRunRecord,
    plansById: ReadonlyMap<string, PlanRun>,
  ): Promise<Run> {
    if (isStoredPlanRun(row)) return this.#projectPlan(row);
    if (isStoredApplyRun(row)) return this.#projectApply(row, plansById);
    if (isStoredSourceSyncRun(row)) return projectSourceSyncRun(row);
    if (isPublicRunRecord(row)) return row;
    const _exhaustive: never = row;
    void _exhaustive;
    throw new OpenTofuControllerError("not_found", "unsupported run record");
  }

  async #projectPlan(plan: PlanRun): Promise<Run> {
    return projectPlanRun(plan, {
      awaitingApproval: await this.planAwaitsApproval(plan),
      ...this.capsuleProjection(plan),
    });
  }

  async #projectApply(
    apply: ApplyRun,
    plansById?: ReadonlyMap<string, PlanRun>,
  ): Promise<Run> {
    const plan = plansById
      ? plansById.get(apply.planRunId)
      : await this.#store.getPlanRun(apply.planRunId);
    return projectApplyRun(apply, plan ? this.capsuleProjection(plan) : {});
  }

  /**
   * Reads the run-level diagnostics + audit trail for a Run (spec §30 `GET
   * /internal/v1/runs/:runId/logs`). Diagnostics + audit events are recorded on the
   * underlying PlanRun / ApplyRun ledger record; a `source_sync` run projects
   * public-safe phase timings plus its single `error`, when present. Returns
   * the unified `{ diagnostics, auditEvents }` shape. A missing run is a typed
   * 404.
   */
  async getRunLogs(id: string): Promise<RunLogsResponse> {
    const record = await this.#requireRunRecordWithLogs(id);
    const mints = await this.#store.listCredentialMintEventsForRun(id);
    const credentialMints: RunCredentialMintEvidence[] = [];
    for (const mint of mints) {
      if (mint.workspaceId !== record.workspaceId) continue;
      for (const evidence of mint.providerCredentialEvidence ?? []) {
        if (evidence.connectionId !== mint.connectionId) continue;
        credentialMints.push({
          connectionId: evidence.connectionId,
          provider: evidence.provider,
          createdAt: mint.createdAt,
          temporary: evidence.temporary,
          ttlEnforced: evidence.ttlEnforced,
          ...(evidence.expiresAt ? { expiresAt: evidence.expiresAt } : {}),
          ...(evidence.ttlSeconds !== undefined ? { ttlSeconds: evidence.ttlSeconds } : {}),
          ...(evidence.issuer ? { issuer: evidence.issuer } : {}),
        });
      }
    }
    return { diagnostics: record.diagnostics, auditEvents: record.auditEvents, credentialMints };
  }

  /**
   * Reads the run-level audit trail for a Run (spec §30 `GET
   * /internal/v1/runs/:runId/events`). MVP: the run-level audit events only.
   */
  async getRunEvents(id: string): Promise<RunEventsResponse> {
    const record = await this.#requireRunRecordWithLogs(id);
    return { auditEvents: record.auditEvents };
  }

  /**
   * Public, non-secret cost projection for a `plan` / `destroy_plan` Run. It
   * re-projects the values the controller ALREADY computed at plan time
   * (estimated USD, showback or host-extension decision, and policy reasons),
   * so a dashboard can explain the decision before apply. It computes no cost
   * and surfaces no secret material. Only a PlanRun (and the
   * destroy_plan that is a PlanRun) carries billing; an ApplyRun / SourceSyncRun
   * resolves to the PlanRun that produced it where possible, else `not_found`.
   */
  async getRunCost(id: string): Promise<RunCostInfo> {
    requireNonEmptyString(id, "runId");
    const planRun = await this.#store.getPlanRun(id);
    if (planRun) return projectPlanRunCost(planRun);
    // An apply / destroy_apply carries no billing of its own; resolve the
    // PlanRun it was applied from so the cost view follows the same run lineage.
    const applyRun = await this.#store.getApplyRun(id);
    if (applyRun) {
      const plan = await this.#store.getPlanRun(applyRun.planRunId);
      if (plan) return projectPlanRunCost(plan);
    }
    throw new OpenTofuControllerError(
      "not_found",
      `cost not available for run ${id}`,
    );
  }

  /**
   * Resolves a Run id to its underlying ledger record's `{ diagnostics,
   * auditEvents }`. PlanRun / ApplyRun carry both; a SourceSyncRun projects
   * public-safe phase timings and its `error`; its audit trail is empty. A
   * missing run is a typed 404. Used by the run logs/events routes; no
   * credential material or sensitive output value enters these projections.
   */
  async #requireRunRecordWithLogs(id: string): Promise<{
    readonly workspaceId: string;
    readonly diagnostics: readonly RunDiagnostic[];
    readonly auditEvents: readonly DeployControlAuditEvent[];
  }> {
    const run = await this.#requireRunRecord(id);
    const workspaceId = run.row.workspaceId;
    switch (run.kind) {
      case "plan":
      case "apply":
        return {
          workspaceId,
          diagnostics: run.row.diagnostics ?? [],
          auditEvents: run.row.auditEvents,
        };
      case "source_sync":
        return { workspaceId, diagnostics: sourceSyncDiagnostics(run.row), auditEvents: [] };
      case "compatibility_check":
      case "backup_or_restore": {
        const errorCode = run.row.errorCode;
        return {
          workspaceId,
          diagnostics: errorCode ? [{ severity: "error", code: errorCode, message: errorCode }] : [],
          auditEvents: [],
        };
      }
      case "state_recovery":
        return { workspaceId, diagnostics: [], auditEvents: [] };
    }
  }

  /**
   * Projects a PlanRun's recorded Capsule context + source snapshot onto
   * the §19 Run projection options. Empty for runs without Capsule
   * context.
   */
  capsuleProjection(planRun: PlanRun): RunCapsuleProjection {
    return {
      ...(planRun.capsuleContext
        ? {
            capsuleId: planRun.capsuleContext.capsuleId,
            environment: planRun.capsuleContext.environment,
          }
        : {}),
      ...(planRun.sourceSnapshotId
        ? { sourceSnapshotId: planRun.sourceSnapshotId }
        : {}),
      ...(planRun.compatibilityReportId
        ? { compatibilityReportId: planRun.compatibilityReportId }
        : {}),
      ...(planRun.dependencySnapshotId
        ? { dependencySnapshotId: planRun.dependencySnapshotId }
        : {}),
      ...(planRun.runGroupId ? { runGroupId: planRun.runGroupId } : {}),
    };
  }

  /**
   * Whether a plan run is parked awaiting an explicit approval before its apply
   * may proceed (§25 action policy). `waiting_approval` is now a PERSISTED status
   * (the plan completion parks the plan there when it is a destroy plan, an
   * action-policy delete/replace `requiresApproval` change), so this is a pure read of the persisted
   * status: a plan awaits approval iff it is still `waiting_approval` and has not
   * already been approved/applied.
   *
   * A legacy row persisted `succeeded` (before the persisted-status change) that
   * still carries an approval gate is also surfaced as awaiting approval, so old
   * rows keep their two-stage behavior.
   */
  planAwaitsApproval(planRun: PlanRun): Promise<boolean> {
    return Promise.resolve(planRunAwaitsApproval(planRun));
  }
}

function encodeRunListCursor(position: RunListPosition): string {
  const bytes = new TextEncoder().encode(JSON.stringify({
    v: 1,
    createdAtMillis: position.createdAtMillis,
    id: position.id,
  }));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodeRunListCursor(cursor: string): RunListPosition {
  const invalid = (): never => {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "run list cursor is invalid",
    );
  };
  if (cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/u.test(cursor)) return invalid();
  try {
    const base64 = cursor.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const value = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    if (!value || typeof value !== "object") return invalid();
    const record = value as Record<string, unknown>;
    if (
      record.v !== 1 ||
      typeof record.createdAtMillis !== "number" ||
      !Number.isSafeInteger(record.createdAtMillis) ||
      typeof record.id !== "string" ||
      record.id.length === 0 ||
      record.id.length > 256
    ) return invalid();
    return { createdAtMillis: record.createdAtMillis, id: record.id };
  } catch {
    return invalid();
  }
}

function isStoredPlanRun(row: StoredRunRecord): row is PlanRun {
  const candidate = row as Partial<PlanRun>;
  return (
    typeof candidate.sourceDigest === "string" &&
    typeof candidate.variablesDigest === "string" &&
    typeof candidate.policyDecisionDigest === "string" &&
    candidate.policy !== undefined
  );
}

function isStoredApplyRun(row: StoredRunRecord): row is ApplyRun {
  const candidate = row as Partial<ApplyRun>;
  return (
    typeof candidate.planRunId === "string" &&
    candidate.expected !== undefined &&
    candidate.stateBackend !== undefined
  );
}

function isStoredSourceSyncRun(row: StoredRunRecord): row is SourceSyncRun {
  return (row as Partial<SourceSyncRun>).kind === "source_sync";
}

function isPublicRunRecord(row: StoredRunRecord): row is Run {
  return typeof (row as Partial<Run>).type === "string";
}

function sourceSyncDiagnostics(sync: SourceSyncRun): readonly RunDiagnostic[] {
  const diagnostics: RunDiagnostic[] = [];
  const timingDetail = sourceSyncTimingDetail(sync);
  if (timingDetail) {
    diagnostics.push({
      severity: "info",
      message: "source sync phase timings recorded",
      detail: timingDetail,
    });
  }
  if (sync.error) {
    diagnostics.push({
      severity: "error",
      ...(sync.errorCode ? { code: sync.errorCode } : {}),
      message: sync.error,
    });
  }
  return diagnostics;
}

function sourceSyncTimingDetail(sync: SourceSyncRun): string | undefined {
  const details =
    sync.phaseTimings?.flatMap((timing) => {
      if (!/^[a-z][a-z0-9_]{0,63}$/u.test(timing.phase)) return [];
      if (
        typeof timing.durationMs !== "number" ||
        !Number.isFinite(timing.durationMs) ||
        timing.durationMs < 0
      ) {
        return [];
      }
      return [`${timing.phase}=${Math.round(timing.durationMs)}ms`];
    }) ?? [];
  return details.length > 0 ? details.join(", ") : undefined;
}
