import type { ApplyRun } from "@takosumi/internal/deploy-control-api";
import type { Capsule } from "takosumi-contract/capsules";
import type { InstallConfig } from "takosumi-contract/install-configs";
import type { StateVersion } from "takosumi-contract/state-versions";
import {
  recoveryPlanForStateVersion,
  stateVersionIdForRecoveryRun,
  type RecoveryPlanProvenanceReader,
} from "../recovery_plan_provenance.ts";
import type { OpenTofuControlStore } from "../store.ts";

type FailedFirstApplyCleanupEvidenceReader =
  & RecoveryPlanProvenanceReader
  & Pick<OpenTofuControlStore, "listOutputs">;

/**
 * Proves that a pre-destroy action is compensating for a failed first apply
 * rather than tearing down a live Capsule. This is intentionally narrow:
 * only generation 1 with no Output and either a persisted provider failure
 * or exact state-only recovery may use the cleanup pairing. Recovery proves
 * state custody and absent paired post_apply, not the provider outcome.
 * Any missing or contradictory
 * evidence returns `undefined`, leaving the normal missing-Output guard in
 * force.
 */
export async function readFailedFirstApplyCleanupEvidence(
  store: FailedFirstApplyCleanupEvidenceReader,
  input: {
    readonly applyRun: ApplyRun;
    readonly capsule: Capsule;
    readonly stateVersion: StateVersion;
    readonly lifecycleActions: InstallConfig["lifecycleActions"];
  },
): Promise<{
  readonly creatorRunId: string;
  readonly failedApplyRunId?: string;
  readonly pairedActionIds: readonly string[];
  readonly reason: string;
  readonly alreadyPersisted: boolean;
} | undefined> {
  const preDestroyActions = (input.lifecycleActions ?? []).filter(
    (action) => action.phase === "pre_destroy",
  );
  if (
    preDestroyActions.length === 0 ||
    preDestroyActions.some(
      (action) => action.kind !== "command" || action.cleanupFor === undefined,
    )
  ) {
    return undefined;
  }
  const actionsById = new Map(
    (input.lifecycleActions ?? []).map((action) => [action.id, action]),
  );
  const pairedActionIds = preDestroyActions.map(
    (action) => (action.kind === "command" ? action.cleanupFor : undefined)!,
  );
  if (
    pairedActionIds.length === 0 ||
    pairedActionIds.some((id) => {
      const paired = actionsById.get(id);
      return !paired || paired.phase !== "post_apply";
    })
  ) {
    return undefined;
  }

  if (
    input.capsule.currentStateVersionId !== input.stateVersion.id ||
    input.capsule.currentStateGeneration !== input.stateVersion.generation ||
    input.stateVersion.capsuleId !== input.capsule.id ||
    input.stateVersion.workspaceId !== input.capsule.workspaceId ||
    input.stateVersion.environment !== input.capsule.environment ||
    input.stateVersion.generation !== 1 ||
    input.capsule.currentOutputId !== undefined
  ) {
    return undefined;
  }

  const creatorRunId = input.stateVersion.createdByRunId;
  const recoveryRun = await store.getStateRecoveryRun(creatorRunId);
  if (recoveryRun &&
    (input.stateVersion.id !== await stateVersionIdForRecoveryRun(creatorRunId) ||
      !await recoveryPlanForStateVersion(store, input.capsule, input.stateVersion))) {
    return undefined;
  }
  const failedApplyRunId = recoveryRun?.stateRecovery?.failedApplyRunId;
  const creatorRun = await store.getApplyRun(failedApplyRunId ?? creatorRunId);
  if (
    !creatorRun ||
    creatorRun.id !== (failedApplyRunId ?? creatorRunId) ||
    creatorRun.workspaceId !== input.capsule.workspaceId ||
    creatorRun.capsuleId !== input.capsule.id ||
    creatorRun.operation !== "create" ||
    creatorRun.status !== "failed" ||
    (recoveryRun ? creatorRun.stateVersionId !== undefined : creatorRun.stateVersionId !== input.stateVersion.id) ||
    creatorRun.outputId !== undefined
  ) {
    return undefined;
  }

  // A failed first apply must not have left an Output row behind even if a
  // stale Capsule pointer was later cleared. The generation-scoped check is
  // deliberately stronger than the two pointer checks above.
  const generationOutputs = await store.listOutputs(input.capsule.id);
  if (
    generationOutputs.some(
      (output) => output.stateGeneration === input.stateVersion.generation,
    )
  ) {
    return undefined;
  }

  const cleanupProvenanceMatches = recoveryRun ? !creatorRun.auditEvents.some(
    (event) => event.data?.providerApplySucceeded === true,
  ) : creatorRun.auditEvents.some((event) => {
    if (event.type !== "apply.failed") return false;
    const data = event.data;
    return (
      data?.providerDispatched === true &&
      data.providerApplySucceeded === false &&
      data.statePersistence === "persisted" &&
      data.stateVersionId === input.stateVersion.id
    );
  });
  if (!cleanupProvenanceMatches) return undefined;

  // Any lifecycle dispatch on the creator run invalidates the compensation
  // proof. In particular, a post_apply action may have mutated an external
  // system even though no Output was persisted.
  const lifecycleDispatched = [
    ...creatorRun.auditEvents,
    ...input.applyRun.auditEvents,
  ].some((event) => {
    const data = event.data;
    return (
      data?.lifecycleActionDispatched === true ||
      (event.type.startsWith("lifecycle_action.") &&
        data?.actionDispatched === true) ||
      (recoveryRun !== undefined &&
        (event.type.startsWith("lifecycle_action.post_apply.") ||
          data?.phase === "post_apply" || data?.lifecycleActionPhase === "post_apply"))
    );
  });
  if (lifecycleDispatched) return undefined;

  // State recovery proves custody, not the provider outcome. The exemption
  // concerns only the paired post_apply action that could not have run.
  const reason = recoveryRun ? "recovered_failed_create_before_post_apply" : "provider_failed_before_post_apply";
  const marker = input.applyRun.auditEvents.find((event) => {
    if (event.type !== "lifecycle_action.pre_destroy.not_applicable") {
      return false;
    }
    const data = event.data;
    if (
      data?.stateVersionId !== input.stateVersion.id ||
      data.creatorRunId !== creatorRunId ||
      data.failedApplyRunId !== failedApplyRunId ||
      data.reason !== reason ||
      data.actionDispatched !== false
    ) {
      return false;
    }
    const markerIds = Array.isArray(data.pairedActionIds)
      ? data.pairedActionIds.filter(
          (id): id is string => typeof id === "string",
        )
      : data.pairedActionId !== undefined
        ? typeof data.pairedActionId === "string"
          ? [data.pairedActionId]
          : []
        : [];
    return (
      markerIds.length === pairedActionIds.length &&
      markerIds.every((id) => pairedActionIds.includes(id))
    );
  });

  return {
    creatorRunId,
    ...(failedApplyRunId ? { failedApplyRunId } : {}),
    pairedActionIds,
    reason,
    alreadyPersisted: marker !== undefined,
  };
}
