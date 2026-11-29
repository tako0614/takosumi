import type { OpenTofuController } from "../deploy-control/mod.ts";
import { capsuleInterfaceMaterializationIntentId } from "../deploy-control/interface_materialization_intent.ts";
import { applyRunMutationDispatched } from "../deploy-control/store.ts";
import type { CapsuleInterfaceMaterializationIntentDrainer } from "./materialization_intent_drain.ts";
import type { InterfaceService } from "./service.ts";

type CapsuleRunObserverRegistration = Pick<
  OpenTofuController,
  | "setPlanRunQueuedObserver"
  | "setTerminalRunObserver"
  | "setPostApplyLeaseReleasedObserver"
  | "setApplyRunQueuedObserver"
  | "setRestoreRunObserver"
>;

type CapsuleInterfaceLifecycle = Pick<
  InterfaceService,
  | "markCapsulePlanPending"
  | "completeCapsulePlanObservation"
  | "retireCapsule"
  | "reconcileCapsule"
  | "markCapsuleUnknown"
  | "markCapsuleTerminating"
>;

/** Connect Run lifecycle events to Capsule Interface delivery state. */
export function registerCapsuleInterfaceRunObservers(
  controller: CapsuleRunObserverRegistration,
  interfaces: CapsuleInterfaceLifecycle,
  drainer: Pick<CapsuleInterfaceMaterializationIntentDrainer, "drainIntent">,
): void {
  controller.setPlanRunQueuedObserver(async (run) => {
    if (!run.capsuleId) return;
    await interfaces.markCapsulePlanPending(
      run.workspaceId,
      run.capsuleId,
      run.id,
    );
  });
  controller.setTerminalRunObserver(async (run) => {
    if (!run.capsuleId) return;
    if (!("planRunId" in run)) {
      // Plan completion never publishes a runtime revision. It clears only the
      // matching pending-observation condition. A successful read-only drift
      // plan records/clears Drifted while retaining the pinned revision.
      const driftChangeCount =
        (run.summary?.add ?? 0) +
        (run.summary?.change ?? 0) +
        (run.summary?.destroy ?? 0);
      await interfaces.completeCapsulePlanObservation(
        run.workspaceId,
        run.capsuleId,
        run.id,
        run.driftCheck === true && run.status === "succeeded"
          ? { drift: driftChangeCount > 0 ? "detected" : "clear" }
          : {},
      );
      return;
    }
    if (run.status === "succeeded") {
      if (run.operation === "destroy") {
        await interfaces.retireCapsule(run.workspaceId, run.capsuleId);
      }
      return;
    }
    if (run.status === "cancelled" && run.startedAt === undefined) {
      // Queued destroy cancellation must undo the early Terminating fence;
      // no provider dispatch occurred, so the pinned output is still valid.
      if (run.operation === "destroy") {
        await interfaces.reconcileCapsule(run.workspaceId, run.capsuleId);
      }
      return;
    }
    // The same predicate as Capsule runtime safety: a structured
    // pre-provider runner failure is not a mutation, while any lifecycle
    // action that actually ran is.
    const runtimeMutationDispatched = applyRunMutationDispatched(run);
    if (
      (run.status === "failed" && runtimeMutationDispatched) ||
      (run.status === "expired" && run.startedAt !== undefined)
    ) {
      await interfaces.markCapsuleUnknown(
        run.workspaceId,
        run.capsuleId,
        `OpenTofu ${run.operation} ${run.status}`,
      );
      return;
    }
    if (
      run.operation === "destroy" &&
      run.status === "failed" &&
      !runtimeMutationDispatched
    ) {
      // The queued destroy fence made Interfaces Terminating, but a missing
      // activator/credential/precondition failed before any lifecycle or
      // provider mutation. Reconcile from the still-safe pinned apply.
      await interfaces.reconcileCapsule(run.workspaceId, run.capsuleId);
    }
  });
  controller.setPostApplyLeaseReleasedObserver(
    async (run, materializationSourceApplyRunId = run.id) => {
      await drainer.drainIntent(
        capsuleInterfaceMaterializationIntentId(materializationSourceApplyRunId),
      );
    },
  );
  controller.setApplyRunQueuedObserver(async (run) => {
    if (run.operation === "destroy" && run.capsuleId) {
      await interfaces.markCapsuleTerminating(
        run.workspaceId,
        run.capsuleId,
      );
    }
  });
  controller.setRestoreRunObserver(async ({ phase, run }) => {
    const capsuleId = run.capsuleId;
    if (!capsuleId) return;
    if (phase === "succeeded") {
      await interfaces.reconcileCapsule(run.workspaceId, capsuleId);
      return;
    }
    // Restore replaces the pinned state/output generation. Fence runtime
    // delivery before dispatch and keep it fail-closed when restore fails.
    await interfaces.markCapsuleUnknown(
      run.workspaceId,
      capsuleId,
      phase === "started"
        ? "OpenTofu restore started"
        : "OpenTofu restore failed",
    );
  });
}
