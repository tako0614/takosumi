import type { ApplyRun, PlanRun } from "@takosumi/internal/deploy-control-api";
import type { Capsule } from "takosumi-contract/capsules";
import type { Run } from "takosumi-contract/runs";
import type { SourceSnapshot } from "takosumi-contract/sources";
import type { StateVersion } from "takosumi-contract/state-versions";
import { recoveryPlanForStateVersion } from "../../../domains/deploy-control/recovery_plan_provenance.ts";
import type { OpenTofuRestoreSourceState } from "../../../domains/deploy-control/runner_contract.ts";
import type { D1Database } from "../d1.ts";

type RestoreSourceDatabase = Pick<D1Database, "prepare">;

export interface RecoverySourceProof {
  readonly encryptedDigest: string;
  readonly failedApplyRunId: string;
  readonly evidenceDigest: string;
}

async function readExactLedgerRun<T extends { readonly id: string; readonly workspaceId: string; readonly capsuleId?: string; readonly environment?: string; readonly status: string; readonly type?: string }>(
  database: RestoreSourceDatabase,
  id: string,
  type: string,
  status: string,
  source: OpenTofuRestoreSourceState,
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

export async function assertExactRecoveredStateVersion(
  database: RestoreSourceDatabase,
  source: OpenTofuRestoreSourceState,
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

export async function assertExactRestoreOriginStateVersion(
  database: RestoreSourceDatabase,
  source: OpenTofuRestoreSourceState,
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
