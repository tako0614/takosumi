import type { GitInstallPlanDiagnostic } from "takosumi-contract";
import type { Capsule } from "takosumi-contract/install-configs";
import type { CapsulesService } from "../capsules/mod.ts";
import type { WorkspacesService } from "../workspaces/mod.ts";
import {
  OpenTofuControllerError,
  structuredErrorReason,
} from "../deploy-control/errors.ts";
import {
  WorkspaceManagementAdmissionConflictError,
  type WorkspaceManagementAuthority,
} from "../workspaces/management_admission.ts";
import {
  deterministicInitialCapsuleId,
  deterministicInstallSourceId,
} from "./source-reservation.ts";
import { boundedDiagnostic, boundedDiagnosticReason } from "./diagnostics.ts";
import type { GitInstallPlanStore, StoredGitInstallPlan } from "./store.ts";

interface GitInstallPlanDiscardOperations {
  readonly gitInstallPlans: Pick<GitInstallPlanStore, "transitionUnleased">;
  readonly capsules: Pick<CapsulesService, "getCapsule" | "abandonUnappliedCapsule">;
  readonly workspaces: Pick<WorkspacesService, "captureManagementAuthority">;
  retireOwnedSource(
    sourceId: string,
    reason: string,
  ): Promise<"retired" | "already_retired" | "deferred">;
}

export type GitInstallPlanDiscardFailure =
  | {
      readonly ok: false;
      readonly kind: "capsule_identity_conflict" | "install_attempt_applied" | "busy" | "conflict" | "not_found";
    }
  | {
      readonly ok: false;
      readonly kind: "abandon_refused";
      readonly reason?: string;
    };

type DiscardResult =
  | { readonly ok: true; readonly plan: StoredGitInstallPlan }
  | GitInstallPlanDiscardFailure;

export function capsuleHasAppliedState(capsule: Capsule): boolean {
  return Boolean(
    capsule.currentStateVersionId || capsule.currentStateGeneration > 0,
  );
}

export async function getCapsuleIfPresent(
  operations: Pick<GitInstallPlanDiscardOperations, "capsules">,
  capsuleId: string,
): Promise<Capsule | undefined> {
  try {
    return await operations.capsules.getCapsule(capsuleId);
  } catch (error) {
    if (error instanceof OpenTofuControllerError && error.code === "not_found") {
      return undefined;
    }
    throw error;
  }
}

const INITIAL_PHASES_WITHOUT_CAPSULE: ReadonlySet<string> = new Set([
  "syncing_source",
  "compiling_install",
  "analyzing_compatibility",
]);

/**
 * Phases in which a lease holder (a reconcile, or a confirming request) may
 * be creating or planning on this attempt's Capsule.
 */
const LEASABLE_CAPSULE_PHASES: ReadonlySet<string> = new Set([
  "creating_capsule",
  "planning",
  "awaiting_input",
]);

/** The deterministic or recorded Capsule this attempt may have created. */
function attemptCapsuleCandidate(plan: StoredGitInstallPlan): string | undefined {
  if (plan.capsuleId) return plan.capsuleId;
  if (INITIAL_PHASES_WITHOUT_CAPSULE.has(plan.phase)) return undefined;
  if (plan.phase === "awaiting_input" && plan.creationAttempted !== true) {
    return undefined;
  }
  return deterministicInitialCapsuleId(plan.id);
}

type AbandonCheck =
  | { readonly ok: true; readonly capsule?: Capsule; readonly authority?: WorkspaceManagementAuthority }
  | GitInstallPlanDiscardFailure;

/** Read-only: whether the Capsule can be abandoned, without abandoning it. */
async function checkAbandonableCapsule(
  operations: GitInstallPlanDiscardOperations,
  plan: StoredGitInstallPlan,
  capsuleId: string | undefined,
): Promise<AbandonCheck> {
  try {
    const capsule = capsuleId
      ? await getCapsuleIfPresent(operations, capsuleId)
      : undefined;
    if (!capsule) return { ok: true };
    if (
      capsule.workspaceId !== plan.workspaceId ||
      capsule.installingPrincipalId !== plan.createdBy ||
      (plan.sourceId !== undefined && capsule.sourceId !== plan.sourceId)
    ) {
      return {
        ok: false,
        kind: "capsule_identity_conflict",
      };
    }
    if (capsule.status === "destroyed") return { ok: true, capsule };
    if (capsuleHasAppliedState(capsule)) {
      return {
        ok: false,
        kind: "install_attempt_applied",
      };
    }
    return {
      ok: true,
      capsule,
      authority: await operations.workspaces.captureManagementAuthority(
        plan.workspaceId,
      ),
    };
  } catch (error) {
    const refusal = abandonRefusal(error);
    if (refusal) return refusal;
    throw error;
  }
}

function abandonRefusal(
  error: unknown,
): GitInstallPlanDiscardFailure | undefined {
  if (
    !(error instanceof OpenTofuControllerError) &&
    !(error instanceof WorkspaceManagementAdmissionConflictError)
  ) {
    return undefined;
  }
  const reason = boundedDiagnosticReason(
    error instanceof OpenTofuControllerError
      ? structuredErrorReason(error)
      : "workspace_management_admission_conflict",
  );
  return { ok: false, kind: "abandon_refused", ...(reason ? { reason } : {}) };
}

/**
 * Discards one install attempt (or an install plan that has not recorded its
 * Capsule) on behalf of its creator. Nothing is ever abandoned under a lease
 * holder:
 *
 * 1. Read-only checks first; a refusal there writes nothing.
 * 2. Where a lease holder could be creating or planning on the Capsule, a
 *    lease-free CAS reserves the row by moving it to the terminal,
 *    non-claimable `failed` phase (`install_attempt_discard_incomplete`). A
 *    held lease or a newer generation refuses the reservation, and no later
 *    claim can start. If the discard then stops, the creator discards again.
 * 3. The never-applied Capsule is abandoned (which retires its binding slot
 *    and leaves its per-install InstallConfig as unreferenced history).
 * 4. One lease-free CAS records the terminal `discarded` phase and scrubs
 *    retained private inputs.
 *
 * Source retirement follows the committed terminal transition. A failed
 * cleanup is retried by a repeated discard or the scheduled sweeper.
 */
export async function discardGitInstallPlan(
  operations: GitInstallPlanDiscardOperations,
  observed: StoredGitInstallPlan,
  diagnostic: GitInstallPlanDiagnostic,
): Promise<DiscardResult> {
  if (observed.phase === "discarded") {
    await retireDiscardedPlanSource(operations, observed);
    return { ok: true, plan: observed };
  }
  const store = operations.gitInstallPlans;
  const capsuleId = attemptCapsuleCandidate(observed);
  let check = await checkAbandonableCapsule(operations, observed, capsuleId);
  if (!check.ok) return check;
  let current = observed;
  if (capsuleId && LEASABLE_CAPSULE_PHASES.has(observed.phase)) {
    const reservedAt = new Date().toISOString();
    const {
      initialVariables: _initialVariables,
      transientVariableNames: _transientVariableNames,
      awaitingInput: _awaitingInput,
      expiresAt: _expiresAt,
      ...retained
    } = observed;
    const reserved = await store.transitionUnleased({
      id: observed.id,
      expectedGeneration: observed.generation,
      expectedPhase: observed.phase,
      plan: {
        ...retained,
        phase: "failed",
        generation: observed.generation + 1,
        diagnostic: boundedDiagnostic({
          code: "install_attempt_discard_incomplete",
          message: observed.mode === "attempt"
            ? "Discarding this install attempt did not finish; discard it again."
            : "Discarding this install plan did not finish; discard it again.",
        }),
        updatedAt: reservedAt,
        completedAt: reservedAt,
      },
      at: reservedAt,
    });
    if (reserved.status !== "updated") return { ok: false, kind: reserved.status };
    current = reserved.plan;
    // A crashed lease holder may have committed the Capsule after the first
    // read; the reserved row is stable now, so read it again.
    check = await checkAbandonableCapsule(operations, current, capsuleId);
    if (!check.ok) return check;
  }
  if (check.capsule) {
    try {
      await operations.capsules.abandonUnappliedCapsule(
        check.capsule.id,
        current.mode === "attempt"
          ? "install attempt discarded before first successful apply"
          : "install plan discarded before first successful apply",
        check.authority,
      );
    } catch (error) {
      const refusal = abandonRefusal(error);
      if (refusal) return refusal;
      throw error;
    }
  }
  const completedAt = new Date().toISOString();
  const {
    initialVariables: _initialVariables,
    transientVariableNames: _transientVariableNames,
    awaitingInput: _awaitingInput,
    expiresAt: _expiresAt,
    ...retained
  } = current;
  const result = await store.transitionUnleased({
    id: current.id,
    expectedGeneration: current.generation,
    expectedPhase: current.phase,
    plan: {
      ...retained,
      phase: "discarded",
      generation: current.generation + 1,
      diagnostic: boundedDiagnostic(diagnostic),
      updatedAt: completedAt,
      completedAt,
    },
    at: completedAt,
  });
  if (result.status !== "updated") return { ok: false, kind: result.status };
  await retireDiscardedPlanSource(operations, result.plan);
  return { ok: true, plan: result.plan };
}

/**
 * Retirement is best effort after terminal commit. The deterministic Source
 * id covers a crash between Source creation and plan progress persistence.
 * A recorded legacy or reviewed-preflight Source has another id and is left
 * to the scheduled Source retirement once nothing references it.
 */
export async function retireDiscardedPlanSource(
  operations: Pick<GitInstallPlanDiscardOperations, "retireOwnedSource">,
  plan: StoredGitInstallPlan,
): Promise<void> {
  if ((plan.operation ?? "install") !== "install") return;
  try {
    await operations.retireOwnedSource(
      deterministicInstallSourceId(plan.id),
      plan.mode === "attempt" ? "install attempt discarded" : "install plan discarded",
    );
  } catch (error) {
    console.warn("install_attempt.source_retirement_failed", {
      installPlanId: plan.id,
      errorName: error instanceof Error ? error.name : "unknown",
    });
  }
}

/**
 * Phases in which an install plan that is not an attempt can still be
 * discarded: before it recorded a Capsule, or `failed` there (including an
 * interrupted discard). Such a plan has no other exit: it never expires, and
 * a drain settles only never-claimed plans.
 */
const NON_ATTEMPT_DISCARDABLE_PHASES: ReadonlySet<string> = new Set([
  "syncing_source",
  "compiling_install",
  "analyzing_compatibility",
  "creating_capsule",
  "failed",
  "discarded",
]);

export function nonAttemptPlanIsDiscardable(plan: StoredGitInstallPlan): boolean {
  return (plan.operation ?? "install") === "install" &&
    plan.capsuleId === undefined &&
    NON_ATTEMPT_DISCARDABLE_PHASES.has(plan.phase);
}
