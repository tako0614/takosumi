import type { Capsule } from "takosumi-contract/capsules";
import type { Output } from "takosumi-contract/outputs";
import type { Run } from "takosumi-contract/runs";
import type { StateVersion } from "takosumi-contract/state-versions";
import {
  createRestoredCapsuleInterfaceMaterializationIntent,
  type CapsuleInterfaceMaterializationIntent,
} from "../interface_materialization_intent.ts";
import type { OpenTofuRestoreResult } from "../runner_contract.ts";
import type { CommitRestoredStateInput } from "../store.ts";

/** Project the target rows from the acknowledged immutable Restore artifact. */
export function projectRestoredArtifacts({
  capsule,
  environment,
  nextGeneration,
  restoreResult,
  run,
  sourceOutput,
  now,
  newId,
}: {
  readonly capsule: Pick<Capsule, "id" | "workspaceId">;
  readonly environment: string;
  readonly nextGeneration: number;
  readonly restoreResult: Pick<OpenTofuRestoreResult, "state">;
  readonly run: Pick<Run, "id">;
  readonly sourceOutput: Output | undefined;
  readonly now: string;
  readonly newId: (prefix: string) => string;
}): { readonly restoredState: StateVersion; readonly restoredOutput: Output | undefined } {
  const restoredState: StateVersion = {
    id: newId("state"),
    workspaceId: capsule.workspaceId,
    capsuleId: capsule.id,
    environment,
    generation: nextGeneration,
    // Persist the Runner-attested immutable operation artifact reference.
    // The host's allocated dispatch reference is the logical target coordinate.
    stateRef: restoreResult.state.stateRef,
    digest: restoreResult.state.digest,
    createdByRunId: run.id,
    createdAt: now,
  };
  const restoredOutput: Output | undefined = sourceOutput
    ? {
        ...sourceOutput,
        id: newId("out"),
        stateGeneration: nextGeneration,
        createdAt: now,
      }
    : undefined;
  return { restoredState, restoredOutput };
}

/** Construct the single lease-fenced publication of a completed Restore. */
export function buildRestoreStateCommit({
  capsule,
  restoredState,
  restoredOutput,
  nextGeneration,
  now,
  completed,
  leaseToken,
  sourceInterfaceMaterializationIntent,
  run,
}: {
  readonly capsule: Pick<Capsule, "id" | "currentStateVersionId" | "currentStateGeneration" | "status">;
  readonly restoredState: StateVersion;
  readonly restoredOutput: Output | undefined;
  readonly nextGeneration: number;
  readonly now: string;
  readonly completed: Run;
  readonly leaseToken: string;
  readonly sourceInterfaceMaterializationIntent: CapsuleInterfaceMaterializationIntent | undefined;
  readonly run: Pick<Run, "id">;
}): CommitRestoredStateInput {
  return {
    stateVersion: restoredState,
    ...(restoredOutput ? { output: restoredOutput } : {}),
    capsulePatch: {
      id: capsule.id,
      patch: {
        currentStateVersionId: restoredState.id,
        currentStateGeneration: nextGeneration,
        currentOutputId: restoredOutput?.id,
        status: "stale",
        updatedAt: now,
      },
      guard: {
        currentStateVersionId: capsule.currentStateVersionId,
        currentStateGeneration: capsule.currentStateGeneration,
        status: capsule.status,
      },
    },
    restoreRunTerminal: completed,
    restoreRunLeaseToken: leaseToken,
    ...(sourceInterfaceMaterializationIntent && restoredOutput
      ? {
          interfaceMaterializationReplacement: {
            sourceIntentId: sourceInterfaceMaterializationIntent.id,
            intent: createRestoredCapsuleInterfaceMaterializationIntent({
              restoreRunId: run.id,
              sourceIntent: sourceInterfaceMaterializationIntent,
              stateVersionId: restoredState.id,
              outputId: restoredOutput.id,
              stateGeneration: nextGeneration,
              createdAt: now,
            }),
          },
        }
      : {}),
  };
}
