/** Read-only lineage for a state-only recovery; no commit or artifact authority. */
import type { ApplyRun, PlanRun } from "@takosumi/internal/deploy-control-api";
import type { Capsule } from "takosumi-contract/capsules";
import type { Run } from "takosumi-contract/runs";
import type { SourceSnapshot } from "takosumi-contract/sources";
import type { StateVersion } from "takosumi-contract/state-versions";
import { stableJsonDigest } from "../../adapters/source/digest.ts";

export type RecoveryPlanProvenanceReader = {
  getStateRecoveryRun(id: string): Promise<Run | undefined>;
  getApplyRun(id: string): Promise<ApplyRun | undefined>;
  getPlanRun(id: string): Promise<PlanRun | undefined>;
  getSourceSnapshot(id: string): Promise<SourceSnapshot | undefined>;
};

/** Stable canonical identity shared by the recovery writer and state readers. */
export async function stateVersionIdForRecoveryRun(runId: string): Promise<string> {
  const digest = await stableJsonDigest({ kind: "takosumi.state-recovery-state-version-id@v1", runId });
  return `state_${digest.slice("sha256:".length)}`;
}
/** Resolve a recovered StateVersion only through its exact failed Apply + pinned Plan. */
export async function recoveryPlanForStateVersion(
  reader: RecoveryPlanProvenanceReader,
  capsule: Capsule,
  state: StateVersion,
): Promise<PlanRun | undefined> {
  const run = await reader.getStateRecoveryRun(state.createdByRunId);
  if (!run || run.id !== state.createdByRunId ||
    state.id !== await stateVersionIdForRecoveryRun(run.id) ||
    run.type !== "state_recovery" || run.status !== "succeeded" ||
    run.workspaceId !== capsule.workspaceId || run.capsuleId !== capsule.id ||
    run.environment !== capsule.environment || run.executionEvidence !== undefined ||
    state.workspaceId !== capsule.workspaceId || state.capsuleId !== capsule.id ||
    state.environment !== capsule.environment || state.generation !== 1 ||
    run.stateRecovery?.recoveredStateVersionId !== state.id ||
    run.stateRecovery.plaintextSha256 !== state.digest ||
    run.stateRecovery.sourceSnapshotId !== run.sourceSnapshotId ||
    !run.planRunId) return undefined;
  const [failed, plan, snapshot] = await Promise.all([
    reader.getApplyRun(run.stateRecovery.failedApplyRunId),
    reader.getPlanRun(run.planRunId),
    reader.getSourceSnapshot(run.sourceSnapshotId!),
  ]);
  return failed?.id === run.stateRecovery.failedApplyRunId &&
    failed.status === "failed" && failed.operation === "create" &&
    failed.workspaceId === capsule.workspaceId && failed.capsuleId === capsule.id &&
    failed.stateVersionId === undefined && failed.outputId === undefined &&
    failed.planRunId === plan?.id &&
    plan?.status === "succeeded" && plan.operation === "create" &&
    plan.baseStateGeneration === 0 && plan.capsuleCurrentStateVersionId == null &&
    (plan.appliedApplyRunId === undefined || plan.appliedApplyRunId === failed.id) &&
    plan.workspaceId === capsule.workspaceId && plan.capsuleId === capsule.id &&
    plan.sourceSnapshotId === run.sourceSnapshotId &&
    snapshot !== undefined && recoveryPlanMatchesSource(capsule, plan, snapshot)
    ? plan : undefined;
}

export function recoveryPlanMatchesSource(capsule: Capsule, plan: PlanRun, snapshot: SourceSnapshot): boolean {
  return plan.capsuleContext?.workspaceId === capsule.workspaceId &&
    plan.capsuleContext.capsuleId === capsule.id &&
    plan.capsuleContext.environment === capsule.environment &&
    snapshot.workspaceId === capsule.workspaceId && snapshot.sourceId === capsule.sourceId &&
    snapshot.origin === "git" && plan.source.kind === "git" &&
    plan.source.url === snapshot.url &&
    plan.source.commit?.toLowerCase() === snapshot.resolvedCommit.toLowerCase();
}
