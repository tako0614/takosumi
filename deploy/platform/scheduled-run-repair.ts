import type { Run, RunStatus, RunType } from "takosumi-contract/runs";
import { RUN_HEARTBEAT_STALE_MS } from "../../core/domains/deploy-control/run_lifecycle.ts";
import type { CloudflareWorkerEnv } from "../../worker/src/bindings.ts";

export interface OpenTofuRunRepairOperations {
  readonly workspaces: {
    listWorkspacesByIds(
      workspaceIds: readonly string[],
    ): Promise<
      readonly { readonly id: string; readonly archivedAt?: string }[]
    >;
  };
  readonly controller: {
    listRecoverableOpenTofuRuns(options: {
      readonly staleQueuedBeforeMs: number;
      readonly staleRunningBeforeMs: number;
      readonly limit?: number;
      readonly sweep?: true;
    }): Promise<readonly Run[]>;
    hasPendingRunnerUsage(input: {
      readonly runId: string;
      readonly workspaceId: string;
    }): Promise<boolean>;
    listPendingRuntimeSecretRetirementRuns(options: {
      readonly staleBeforeMs: number;
      readonly limit?: number;
    }): Promise<readonly Run[]>;
    claimPendingRuntimeSecretRetirementDispatch(input: {
      readonly runId: string;
      readonly staleBeforeMs: number;
      readonly attemptedAt: number;
    }): Promise<boolean>;
  };
}

type RepairRunAction = "plan" | "apply" | "source_sync" | "restore";

interface RunRepairDispatch {
  readonly action: RepairRunAction;
  readonly runId: string;
  readonly workspaceId: string;
}

export interface OpenTofuRunRepairScheduler {
  schedule(dispatch: RunRepairDispatch): Promise<void>;
}

const SCHEDULED_RUN_REPAIR_WORKSPACE_LIMIT = 100;
const SCHEDULED_RUN_REPAIR_RUNS_PER_WORKSPACE = 50;
const SCHEDULED_RUN_REPAIR_QUEUED_STALE_MS = 2 * 60 * 1000;
const SCHEDULED_RUN_REPAIR_WORKSPACE_LOOKUP_CHUNK_SIZE = 90;

export interface OpenTofuRunRepairResult {
  readonly workspacesScanned: number;
  readonly runsScanned: number;
  readonly rescheduled: number;
  readonly ordinaryFailures: number;
  readonly retirementFailures: number;
}

/**
 * Scheduled run repair safety net. Creation already schedules the per-run owner
 * directly for speed; this bounded sweep re-pokes old non-terminal rows whose
 * owner alarm/record was lost, terminal provider-applied rows with a durable
 * pending billing-finalization marker, and failed destroys with pending runner
 * usage even after their Workspace is frozen. The controller consumers stay
 * idempotent and own all state changes.
 */
export async function repairStaleOpenTofuRuns(
  operations: OpenTofuRunRepairOperations,
  scheduler: OpenTofuRunRepairScheduler,
  options: {
    readonly now?: number;
    readonly workspaceLimit?: number;
    readonly runsPerWorkspace?: number;
    readonly queuedStaleMs?: number;
    readonly runningStaleMs?: number;
  } = {},
): Promise<OpenTofuRunRepairResult> {
  const now = options.now ?? Date.now();
  const workspaceLimit =
    options.workspaceLimit ?? SCHEDULED_RUN_REPAIR_WORKSPACE_LIMIT;
  const runsPerWorkspace =
    options.runsPerWorkspace ?? SCHEDULED_RUN_REPAIR_RUNS_PER_WORKSPACE;
  const queuedStaleMs =
    options.queuedStaleMs ?? SCHEDULED_RUN_REPAIR_QUEUED_STALE_MS;
  const runningStaleMs = options.runningStaleMs ?? RUN_HEARTBEAT_STALE_MS;
  let workspacesScanned = 0;
  let runsScanned = 0;
  let rescheduled = 0;
  let ordinaryFailures = 0;
  let retirementFailures = 0;
  const scheduledRunIds = new Set<string>();
  try {
    const runLimit = Math.max(
      0,
      Math.floor(runsPerWorkspace) *
        Math.max(1, Math.max(0, Math.floor(workspaceLimit))),
    );
    const runs = await operations.controller.listRecoverableOpenTofuRuns({
      staleQueuedBeforeMs: now - queuedStaleMs,
      staleRunningBeforeMs: now - runningStaleMs,
      limit: runLimit,
      sweep: true,
    });
    runsScanned = runs.length;
    const requiredWorkspaceIds = [
      ...new Set(
        runs.flatMap((run) =>
          typeof run.workspaceId === "string" ? [run.workspaceId] : [],
        ),
      ),
    ];
    const knownWorkspaceIds = new Set<string>();
    const activeWorkspaceIds = new Set<string>();
    for (
      let offset = 0;
      offset < requiredWorkspaceIds.length;
      offset += SCHEDULED_RUN_REPAIR_WORKSPACE_LOOKUP_CHUNK_SIZE
    ) {
      const workspaceIds = requiredWorkspaceIds.slice(
        offset,
        offset + SCHEDULED_RUN_REPAIR_WORKSPACE_LOOKUP_CHUNK_SIZE,
      );
      const requestedIds = new Set(workspaceIds);
      const workspaces =
        await operations.workspaces.listWorkspacesByIds(workspaceIds);
      for (const workspace of workspaces) {
        if (!requestedIds.has(workspace.id)) continue;
        knownWorkspaceIds.add(workspace.id);
        if (!workspace.archivedAt) activeWorkspaceIds.add(workspace.id);
      }
    }
    workspacesScanned = activeWorkspaceIds.size;
    for (const run of runs) {
      const workspaceId = run.workspaceId;
      if (!workspaceId) continue;
      const activeWorkspace = activeWorkspaceIds.has(workspaceId);
      if (!activeWorkspace) {
        if (
          !knownWorkspaceIds.has(workspaceId) ||
          run.type !== "destroy_apply" ||
          run.status !== "failed"
        ) continue;
        try {
          if (!await operations.controller.hasPendingRunnerUsage({
            runId: run.id,
            workspaceId,
          })) continue;
        } catch {
          ordinaryFailures += 1;
          continue;
        }
      }
      const dispatch = recoverableRunDispatch(run, now, {
        queuedStaleMs,
        runningStaleMs,
        fallbackWorkspaceId: workspaceId,
      });
      if (!dispatch) continue;
      try {
        await scheduler.schedule(dispatch);
        scheduledRunIds.add(run.id);
        rescheduled += 1;
      } catch {
        ordinaryFailures += 1;
      }
    }
  } catch {
    ordinaryFailures += 1;
  }

  try {
    // Terminal retirement intents are a Takosumi-owned outbox, not ordinary
    // Workspace execution. Scan them independently of the active Workspace
    // prefix so archived Workspaces and ids beyond the first catalog page still
    // retire sealed Capsule material. Failed attempts update their durable Run
    // timestamp, making this bounded oldest-attempt-first scan fair over time.
    const retirementStaleBeforeMs = now - queuedStaleMs;
    const retirementRuns =
      await operations.controller.listPendingRuntimeSecretRetirementRuns({
        staleBeforeMs: retirementStaleBeforeMs,
        limit: Math.max(1, Math.floor(runsPerWorkspace)),
      });
    runsScanned += retirementRuns.length;
    for (const run of retirementRuns) {
      if (scheduledRunIds.has(run.id)) continue;
      const workspaceId = run.workspaceId;
      if (!workspaceId) continue;
      const dispatch = recoverableRunDispatch(run, now, {
        queuedStaleMs,
        runningStaleMs,
        fallbackWorkspaceId: workspaceId,
      });
      if (!dispatch || dispatch.action !== "apply") continue;
      try {
        const claimed =
          await operations.controller
            .claimPendingRuntimeSecretRetirementDispatch({
              runId: run.id,
              staleBeforeMs: retirementStaleBeforeMs,
              attemptedAt: now,
            });
        if (!claimed) continue;
        await scheduler.schedule(dispatch);
        scheduledRunIds.add(run.id);
        rescheduled += 1;
      } catch {
        retirementFailures += 1;
      }
    }
  } catch {
    retirementFailures += 1;
  }
  return {
    workspacesScanned,
    runsScanned,
    rescheduled,
    ordinaryFailures,
    retirementFailures,
  };
}

function recoverableRunDispatch(
  run: Pick<
    Run,
    | "id"
    | "type"
    | "status"
    | "workspaceId"
    | "createdAt"
    | "startedAt"
    | "heartbeatAt"
    | "finishedAt"
  >,
  now: number,
  options: {
    readonly queuedStaleMs: number;
    readonly runningStaleMs: number;
    readonly fallbackWorkspaceId: string;
  },
):
  | RunRepairDispatch
  | undefined {
  const action = repairActionForRunType(run.type);
  if (!action) return undefined;
  const billingFinalizationRepair =
    action === "apply" &&
    (run.status === "succeeded" || run.status === "failed");
  if (!isRecoverableRunStatus(run.status) && !billingFinalizationRepair) {
    return undefined;
  }
  const ageMs =
    run.status === "queued"
      ? runAgeMs(now, run.createdAt)
      : run.status === "running"
        ? runAgeMs(
            now,
            run.heartbeatAt ?? runTimestampMs(run.startedAt) ?? run.createdAt,
          )
        : runAgeMs(now, run.finishedAt ?? run.createdAt);
  const staleMs =
    run.status === "running" ? options.runningStaleMs : options.queuedStaleMs;
  if (!Number.isFinite(ageMs) || ageMs < staleMs) return undefined;
  return {
    action,
    runId: run.id,
    workspaceId: run.workspaceId ?? options.fallbackWorkspaceId,
  };
}

function isRecoverableRunStatus(
  status: RunStatus,
): status is "queued" | "running" {
  return status === "queued" || status === "running";
}

export function repairActionForRunType(type: RunType): RepairRunAction | undefined {
  if (type === "plan" || type === "destroy_plan" || type === "drift_check") {
    return "plan";
  }
  if (type === "apply" || type === "destroy_apply") return "apply";
  if (type === "source_sync") return "source_sync";
  if (type === "restore") return "restore";
  return undefined;
}

export async function scheduleRunOwnerRepair(
  env: Pick<CloudflareWorkerEnv, "RUN_OWNER">,
  dispatch: RunRepairDispatch,
): Promise<void> {
  const namespace = env.RUN_OWNER;
  if (!namespace) return;
  const response = await namespace
    .get(namespace.idFromName(dispatch.runId))
    .fetch(
      new Request("https://opentofu-run-owner/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "takosumi.opentofu-run-owner.start@v1",
          action: dispatch.action,
          runId: dispatch.runId,
          workspaceId: dispatch.workspaceId,
          cause: "controller_retry",
          queueAttempt: 1,
          messageId: `scheduled-repair:${dispatch.runId}:${Date.now().toString(36)}`,
        }),
      }),
    );
  if (!response.ok) {
    throw new Error("opentofu run owner repair scheduling failed");
  }
}

function runAgeMs(now: number, value: string | number | undefined): number {
  const at = runTimestampMs(value);
  return at === undefined ? Number.NaN : now - at;
}

function runTimestampMs(
  value: string | number | undefined,
): number | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value === "number") return value;
  const numeric = Number(value);
  if (Number.isFinite(numeric)) return numeric;
  const parsed = Date.parse(value);
  return Number.isFinite(parsed) ? parsed : undefined;
}
