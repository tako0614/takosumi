import { OpenTofuControllerError } from "../deploy-control/errors.ts";
import {
  CapsuleLeaseBusyError,
  withCapsuleLease,
  type CapsuleCoordination,
} from "../deploy-control/capsule_lease.ts";
import type { OpenTofuControlStore } from "../deploy-control/store.ts";
import {
  CAPSULE_LIFECYCLE_BUSY_REASON,
  type CapsuleLifecycleAdmission,
} from "./mod.ts";

/** Admit a Capsule lifecycle change against facts re-read under its shared lease. */
export function createCapsuleLifecycleAdmission(
  coordination: CapsuleCoordination,
  store: Pick<OpenTofuControlStore, "getCapsule">,
): CapsuleLifecycleAdmission {
  return async ({ capsule, holderId, joinExistingHolder }, work) => {
    try {
      return await withCapsuleLease(
        coordination,
        {
          capsuleId: capsule.id,
          environment: capsule.environment,
          holderId,
          ...(joinExistingHolder === true ? { joinExistingHolder: true } : {}),
        },
        async () => {
          const current = await store.getCapsule(capsule.id);
          if (
            !current ||
            current.workspaceId !== capsule.workspaceId ||
            current.installingPrincipalId !== capsule.installingPrincipalId ||
            current.environment !== capsule.environment ||
            current.status === "destroyed"
          ) {
            throw new OpenTofuControllerError(
              "failed_precondition",
              `capsule ${capsule.id} lifecycle changed before admission`,
              { reason: CAPSULE_LIFECYCLE_BUSY_REASON },
            );
          }
          return await work(current);
        },
      );
    } catch (error) {
      if (error instanceof CapsuleLeaseBusyError) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `capsule ${capsule.id} is busy with another lifecycle operation`,
          { reason: CAPSULE_LIFECYCLE_BUSY_REASON },
        );
      }
      throw error;
    }
  };
}
