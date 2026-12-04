import type { CreateGitRevisionPlanRequest, GitRevisionPlanResponse } from "takosumi-contract";
import { ControlApiError } from "./control-api-error.ts";
import {
  throwIfAborted,
  throwIfReadRetired,
  withControlDeadline,
  type ControlReadScope,
  type RequestOpts,
  type createControlTransport,
} from "./control-transport.ts";
import {
  driveGitPlanReconcile,
  resolveGitPlanPollCadence,
  withGitPlanDeadline,
  type GitPlanPollCadence,
  type ResolvedGitPlanPollCadence,
} from "./git-plan-reconcile.ts";
import { randomUuid } from "./random-uuid.ts";

interface GitRevisionPlanTransport {
  readonly basePath: string;
  readonly controlFetch: ReturnType<typeof createControlTransport>["controlFetch"];
  readonly submitBoundedControlWrite: <T>(label: string, path: string, options: RequestOpts) => Promise<T>;
  readonly retryTransientControlRead: <T>(
    scope: ControlReadScope,
    read: () => Promise<T>,
    cadence: ResolvedGitPlanPollCadence,
  ) => Promise<T>;
}

/** Owns the Capsule revision coordinator while sharing the Dashboard's session transport. */
export function createGitRevisionPlanClient({
  basePath,
  controlFetch,
  submitBoundedControlWrite,
  retryTransientControlRead,
}: GitRevisionPlanTransport) {
  /** Starts the durable Capsule-local Git revision coordinator. */
  async function createGitRevisionPlan(
    capsuleId: string,
    request: CreateGitRevisionPlanRequest,
    idempotencyKey: string = randomUuid(),
    options: Pick<RequestOpts, "signal" | "isCurrent"> = {},
  ): Promise<GitRevisionPlanResponse> {
    throwIfAborted(options.signal);
    throwIfReadRetired(options);
    return await controlFetch<GitRevisionPlanResponse>(
      `${basePath}/capsules/${encodeURIComponent(capsuleId)}/revision-plans`,
      {
        method: "POST",
        headers: { "idempotency-key": idempotencyKey },
        body: request,
        signal: options.signal, isCurrent: options.isCurrent,
      },
    );
  }

  /** Advances exactly one durable Capsule-local revision coordinator phase. */
  async function reconcileGitRevisionPlan(
    revisionPlanId: string,
    options: Pick<RequestOpts, "signal" | "isCurrent"> = {},
  ): Promise<GitRevisionPlanResponse> {
    return await submitBoundedControlWrite<GitRevisionPlanResponse>(
      "Update progress",
      `${basePath}/revision-plans/${encodeURIComponent(revisionPlanId)}/reconcile`,
      { ...options, method: "POST" },
    );
  }

  /** A lost acknowledgement or concurrent reconciler can leave a settled Plan. */
  async function reconcileGitRevisionPlanForReview(
    revisionPlanId: string,
    options: Pick<RequestOpts, "signal" | "isCurrent">,
    cadence: ResolvedGitPlanPollCadence,
    capsuleId?: string,
  ): Promise<GitRevisionPlanResponse> {
    try {
      const response = await reconcileGitRevisionPlan(revisionPlanId, options);
      if (response?.revisionPlan) return response;
      throw new ControlApiError(0, "request_indeterminate", "The update progress response could not be read.");
    } catch (failure) {
      const needsReadback = failure instanceof ControlApiError
        ? failure.status === 0 || failure.status >= 500 ||
          (failure.status === 409 &&
            (failure.code === "reconcile_in_progress" || failure.code === "reconcile_conflict"))
        : failure instanceof TypeError;
      if (!needsReadback) throw failure;
      throwIfAborted(options.signal);
      throwIfReadRetired(options);

      // A GET is enough if this exact coordinator already settled. Pending
      // preparation still requires explicit continuation after the failure.
      const path = `${basePath}/revision-plans/${encodeURIComponent(revisionPlanId)}`;
      const response = await withControlDeadline("Update attempt read", { ...options, cache: "no-store" }, (scope) =>
        retryTransientControlRead(scope, async () => {
          const stored = await controlFetch<GitRevisionPlanResponse>(path, scope);
          if (stored?.revisionPlan) return stored;
          throw new ControlApiError(502, "invalid_revision_read_response", "The stored update attempt could not be read.");
        }, cadence));
      throwIfAborted(options.signal);
      throwIfReadRetired(options);
      const plan = response?.revisionPlan;
      if (plan?.id !== revisionPlanId || plan.operation !== "revision" ||
        (capsuleId !== undefined && plan.capsuleId !== capsuleId)) throw failure;
      if (response.nextAction === "review_run" && plan.phase === "reviewable" &&
        typeof plan.planRunId === "string" && plan.planRunId.length > 0) return response;
      if (response.nextAction === "none" && plan.phase === "failed") return response;
      throw failure;
    }
  }

  /**
   * Drives a revision coordinator through explicit reconciliation until its
   * Plan Run is reviewable. Approval and apply stay on the ordinary Run
   * surface; an uncertain create response is allowed to propagate so a caller
   * can retry this exact request with the same idempotency key.
   */
  async function createReviewableGitRevisionPlan(
    capsuleId: string,
    request: CreateGitRevisionPlanRequest,
    options: {
      readonly maxReconciles?: number;
      readonly idempotencyKey?: string;
      readonly isCurrent?: () => boolean;
      /** Bounds the entire coordinator wait; defaults to two minutes. */
      readonly timeoutMs?: number;
      /** Reconcile cadence; see {@link GitPlanPollCadence}. */
      readonly pollCadence?: GitPlanPollCadence;
      /** Observe this request's acknowledged coordinator before reconciliation. */
      readonly onCreated?: (response: GitRevisionPlanResponse) => void;
      /** Observe the coordinator's final response before a failed result is raised. */
      readonly onSettled?: (response: GitRevisionPlanResponse) => void;
    } = {},
  ): Promise<GitRevisionPlanResponse> {
    const cadence = resolveGitPlanPollCadence(options.pollCadence);
    return await withGitPlanDeadline("revision", options.timeoutMs, async (signal) => {
      const requestScope = { signal, isCurrent: options.isCurrent };
      const first = await createGitRevisionPlan(
        capsuleId,
        request,
        options.idempotencyKey,
        requestScope,
      );
      throwIfAborted(signal);
      throwIfReadRetired(requestScope);
      options.onCreated?.(first);
      const response = await driveGitPlanReconcile<GitRevisionPlanResponse>({
        kind: "revision",
        maxReconciles: options.maxReconciles ?? 120,
        checkAbort: () => throwIfAborted(signal),
        cadence,
        initial: first,
        reconcile: (current) =>
          reconcileGitRevisionPlanForReview(current.revisionPlan.id, requestScope, cadence, capsuleId),
      });
      throwIfReadRetired(requestScope);
      options.onSettled?.(response);
      return requireReviewableRevisionPlan(response);
    });
  }

  /**
   * Continues an existing revision coordinator through its own reconciliation
   * until it asks for a review. Resolves to its last response; the caller reads
   * `revisionPlan.planRunId`.
   */
  async function advanceGitRevisionPlan(
    revisionPlanId: string,
    options: {
      readonly timeoutMs?: number;
      readonly pollCadence?: GitPlanPollCadence;
      readonly isCurrent?: () => boolean;
      readonly expectedCapsuleId?: string;
    } = {},
  ): Promise<GitRevisionPlanResponse> {
    const cadence = resolveGitPlanPollCadence(options.pollCadence);
    return await withGitPlanDeadline("revision", options.timeoutMs, async (signal) => {
      const requestScope = { signal, isCurrent: options.isCurrent };
      const reconcile = () => reconcileGitRevisionPlanForReview(revisionPlanId, requestScope, cadence, options.expectedCapsuleId);
      const first = await reconcile();
      throwIfAborted(signal);
      throwIfReadRetired(requestScope);
      const response = await driveGitPlanReconcile<GitRevisionPlanResponse>({
        kind: "revision",
        maxReconciles: 120,
        checkAbort: () => throwIfAborted(signal),
        cadence,
        initial: first,
        reconcile,
      });
      throwIfReadRetired(requestScope);
      return response;
    });
  }

  return {
    createGitRevisionPlan,
    reconcileGitRevisionPlan,
    createReviewableGitRevisionPlan,
    advanceGitRevisionPlan,
  };
}

/**
 * The settled revision as a reviewable Plan Run, or its own diagnostic as a
 * `ControlApiError` (e.g. `revision_already_current` when there is nothing to
 * update).
 */
export function requireReviewableRevisionPlan(
  response: GitRevisionPlanResponse,
): GitRevisionPlanResponse & {
  readonly revisionPlan: { readonly planRunId: string };
} {
  const planRunId = response.revisionPlan.planRunId;
  if (response.nextAction !== "review_run" || !planRunId) {
    throw new ControlApiError(
      409,
      response.revisionPlan.diagnostic?.code ?? "revision_plan_failed",
      response.revisionPlan.diagnostic?.message ??
        "The revision plan did not produce a reviewable Run.",
      response,
    );
  }
  return { ...response, revisionPlan: { ...response.revisionPlan, planRunId } };
}

/** Whether a version check found that the app already runs that version. */
export function isRevisionAlreadyCurrent(error: unknown): boolean {
  return error instanceof ControlApiError && error.code === "revision_already_current";
}
