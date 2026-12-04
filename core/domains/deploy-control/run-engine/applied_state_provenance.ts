/** Reads Capsule-scoped applied Plan lineage for Run Engine decisions. */
import type { ApplyRun, PlanRun } from "@takosumi/internal/deploy-control-api";
import type { Capsule } from "takosumi-contract/capsules";
import type { Run } from "takosumi-contract/runs";
import type { StateVersion } from "takosumi-contract/state-versions";
import {
  recoveryPlanForStateVersion,
  type RecoveryPlanProvenanceReader,
} from "../recovery_plan_provenance.ts";
import type { OpenTofuControlStore } from "../store.ts";

type AppliedStateProvenanceReader =
  & RecoveryPlanProvenanceReader
  & Pick<OpenTofuControlStore, "getStateVersion" | "getBackupRun">;

export async function readCurrentStateVersionForCapsule(
  store: AppliedStateProvenanceReader,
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
  const current = await store.getStateVersion(
    capsule.currentStateVersionId,
  );
  return current && stateVersionMatchesCapsuleCurrent(capsule, current)
    ? current
    : undefined;
}

export async function readCurrentStatePlanRunForCapsule(
  store: AppliedStateProvenanceReader,
  capsule: Capsule,
): Promise<PlanRun | undefined> {
  return (await readCurrentStatePlanProvenance(store, capsule))?.plan;
}

export async function readCurrentStatePlanProvenance(
  store: AppliedStateProvenanceReader,
  capsule: Capsule,
) {
  const current = await readCurrentStateVersionForCapsule(store, capsule);
  if (!current) return;
  return readValidatedPlanRunForStateVersion(store, capsule, current, new Set());
}

export async function readValidatedPlanRunForStateVersion(
  store: AppliedStateProvenanceReader,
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

  const applyRun = await store.getApplyRun(stateVersion.createdByRunId);
  if (applyRun) {
    if (!applyRunMatchesStateVersion(capsule, stateVersion, applyRun)) {
      return undefined;
    }
    const planRun = await store.getPlanRun(applyRun.planRunId);
    return planRun &&
      planRunMatchesAppliedState(capsule, stateVersion, applyRun, planRun)
      ? { plan: planRun, producer: stateVersion }
      : undefined;
  }

  const recoveredPlan = await recoveryPlanForStateVersion(store, capsule, stateVersion);
  if (recoveredPlan) return { plan: recoveredPlan, producer: stateVersion };

  const restoreRun = await store.getBackupRun(
    stateVersion.createdByRunId,
  );
  if (!restoreRunMatchesStateVersion(capsule, stateVersion, restoreRun)) {
    return undefined;
  }
  const restoredState = await store.getStateVersion(
    restoreRun.restoredFromStateVersionId!,
  );
  if (
    !restoredState ||
    !stateVersionMatchesCapsuleScope(capsule, restoredState) ||
    restoredState.generation >= stateVersion.generation
  ) {
    return undefined;
  }
  return await readValidatedPlanRunForStateVersion(
    store,
    capsule,
    restoredState,
    seenStateVersionIds,
  );
}

export function stateVersionMatchesCapsuleScope(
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

export function applyRunMatchesStateVersion(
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

export function planRunMatchesAppliedState(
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
