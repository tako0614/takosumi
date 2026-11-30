import type { ApplyRun, PlanRun } from "@takosumi/internal/deploy-control-api";
import type { Run } from "takosumi-contract/runs";
import type { SourceSyncRun } from "takosumi-contract/sources";

/** The Run families held together in the control ledger. */
export type StoredRunRecord = PlanRun | ApplyRun | SourceSyncRun | Run;

export function isPlanRunRecord(row: StoredRunRecord): row is PlanRun {
  return "sourceDigest" in row && "variablesDigest" in row;
}

export function isApplyRunRecord(row: StoredRunRecord): row is ApplyRun {
  return "planRunId" in row && "expected" in row;
}

export function isSourceSyncRunRecord(row: StoredRunRecord): row is SourceSyncRun {
  return "kind" in row && row.kind === "source_sync";
}

export function isPublicRunRecord(row: StoredRunRecord): row is Run {
  return (
    !isPlanRunRecord(row) &&
    !isApplyRunRecord(row) &&
    !isSourceSyncRunRecord(row)
  );
}

export function isRestoreRunRecord(row: StoredRunRecord): row is Run {
  return isPublicRunRecord(row) && row.type === "restore";
}
