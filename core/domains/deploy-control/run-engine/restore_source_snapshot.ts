import type { Capsule } from "takosumi-contract/capsules";
import type { Output } from "takosumi-contract/outputs";
import type { Run } from "takosumi-contract/runs";
import type { StateVersion } from "takosumi-contract/state-versions";
import { OpenTofuControllerError } from "../errors.ts";
import {
  capsuleInterfaceMaterializationIntentId,
  restoredCapsuleInterfaceMaterializationIntentId,
  type CapsuleInterfaceMaterializationIntent,
} from "../interface_materialization_intent.ts";
import {
  recoveryPlanForStateVersion,
  stateVersionIdForRecoveryRun,
  type RecoveryPlanProvenanceReader,
} from "../recovery_plan_provenance.ts";
import type { OpenTofuRestoreSourceState } from "../runner_contract.ts";
import type { OpenTofuControlStore } from "../store.ts";

type RestoreSourceVersion = Pick<Run, "restoredFromStateVersionId" | "restoreStateGeneration">;
type RestoreSourceStateReader = RecoveryPlanProvenanceReader & Pick<OpenTofuControlStore, "getStateVersion">;

export function assertRestoreSourceVersionId(
  run: RestoreSourceVersion,
): asserts run is RestoreSourceVersion & { readonly restoredFromStateVersionId: string } {
  // Restore provenance is an exact StateVersion identity, never a
  // generation-only lookup.  Generation numbers are scoped cursors and a
  // stale/replayed run must not be allowed to select another row that merely
  // happens to have the same generation.
  if (
    typeof run.restoredFromStateVersionId !== "string" ||
    run.restoredFromStateVersionId.trim() === ""
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "restore run is missing its exact source StateVersion identity",
    );
  }
}

export function assertRestoreSourceVersion(
  run: RestoreSourceVersion,
  capsule: Pick<Capsule, "id" | "workspaceId">,
  environment: string,
  source: StateVersion | undefined,
): asserts source is StateVersion {
  if (
    !source ||
    source.id !== run.restoredFromStateVersionId ||
    source.workspaceId !== capsule.workspaceId ||
    source.capsuleId !== capsule.id ||
    source.environment !== environment ||
    source.generation !== run.restoreStateGeneration ||
    typeof source.stateRef !== "string" ||
    source.stateRef.trim() === "" ||
    typeof source.digest !== "string" ||
    source.digest.trim() === "" ||
    typeof source.createdByRunId !== "string" ||
    source.createdByRunId.trim() === ""
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `exact restore source StateVersion ${run.restoredFromStateVersionId} is missing or changed before dispatch`,
    );
  }
}

export async function assertRecoveryRestoreSource(
  store: RecoveryPlanProvenanceReader,
  capsule: Capsule,
  state: StateVersion,
): Promise<void> {
  const recoveryStateId = await stateVersionIdForRecoveryRun(state.createdByRunId);
  const recoveryRun = await store.getStateRecoveryRun(state.createdByRunId);
  // The canonical recovery id also identifies a deleted creator. Do not
  // silently reclassify an orphaned recovery as a legacy Apply state.
  if (!recoveryRun && state.id !== recoveryStateId) return;
  if (state.id !== recoveryStateId ||
    !await recoveryPlanForStateVersion(store, capsule, state)) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "restore source recovery lineage is missing or changed",
    );
  }
}

function restoreSourceStateFromStateVersion(
  state: StateVersion,
): OpenTofuRestoreSourceState {
  return {
    stateVersionId: state.id,
    workspaceId: state.workspaceId,
    capsuleId: state.capsuleId,
    environment: state.environment,
    generation: state.generation,
    stateRef: state.stateRef,
    digest: state.digest,
    createdByRunId: state.createdByRunId,
  };
}

export function projectRestoreSourceSnapshot(
  store: RestoreSourceStateReader,
  capsule: Capsule,
  source: StateVersion,
) {
  const sourceState = restoreSourceStateFromStateVersion(source);
  // Bind the read-only authority to the selected StateVersion id, rather
  // than closing over its first read. Restore adapters must re-read this
  // exact row immediately before writing a target artifact so a source
  // update, deletion, or store outage fails closed.
  const sourceAuthority = {
    readExact: async () => {
      const exact = await store.getStateVersion(source.id);
      if (exact) await assertRecoveryRestoreSource(store, capsule, exact);
      return exact ? restoreSourceStateFromStateVersion(exact) : undefined;
    },
  };
  return { sourceState, sourceAuthority };
}

export async function readRestoreInterfaceMaterializationIntent(
  store: Pick<OpenTofuControlStore, "getCapsuleInterfaceMaterializationIntent">,
  state: StateVersion,
): Promise<CapsuleInterfaceMaterializationIntent | undefined> {
  const candidateIds = [
    capsuleInterfaceMaterializationIntentId(state.createdByRunId),
    restoredCapsuleInterfaceMaterializationIntentId(state.createdByRunId),
  ];
  for (const id of candidateIds) {
    const intent =
      await store.getCapsuleInterfaceMaterializationIntent(id);
    if (!intent) continue;
    if (
      intent.workspaceId !== state.workspaceId ||
      intent.capsuleId !== state.capsuleId ||
      intent.stateVersionId !== state.id ||
      intent.stateGeneration !== state.generation
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "restore_interface_snapshot_mismatch: the durable Interface declaration does not match its StateVersion",
      );
    }
    return intent;
  }
  return undefined;
}

export function assertRestoreWithoutSourceIntent(
  currentIntent: CapsuleInterfaceMaterializationIntent | undefined,
): void {
  if (currentIntent) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "restore_interface_snapshot_missing: the selected StateVersion has no exact durable Interface declaration; run a fresh Apply before restoring it",
    );
  }
}

export function requireRestoreOutputSnapshot(
  sourceOutput: Output | undefined,
  sourceInterfaceMaterializationIntent: CapsuleInterfaceMaterializationIntent,
  source: Pick<StateVersion, "generation">,
): Output {
  if (!sourceOutput) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "restore_interface_output_missing: the selected Interface declaration has no exact Output snapshot; run a fresh Apply",
    );
  }
  if (
    sourceOutput.id !== sourceInterfaceMaterializationIntent.outputId ||
    sourceOutput.workspaceId !== sourceInterfaceMaterializationIntent.workspaceId ||
    sourceOutput.capsuleId !== sourceInterfaceMaterializationIntent.capsuleId ||
    sourceOutput.stateGeneration !==
      sourceInterfaceMaterializationIntent.stateGeneration ||
    sourceOutput.stateGeneration !== source.generation
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "restore_interface_output_mismatch: the exact Output snapshot does not match its durable Interface declaration",
    );
  }
  return sourceOutput;
}

export function latestOutputAtGeneration(
  outputs: readonly Output[],
  stateGeneration: number,
): Output | undefined {
  return outputs
    .filter((snapshot) => snapshot.stateGeneration === stateGeneration)
    .sort(
      (left, right) =>
        right.createdAt.localeCompare(left.createdAt) ||
        right.id.localeCompare(left.id),
    )[0];
}
