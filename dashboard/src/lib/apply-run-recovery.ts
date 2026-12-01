import {
  ControlApiError, ControlReadTransportError, getRunWithOptions, listPlanApplyRuns,
  matchesReviewedApplyRun, type ApplyReviewRun, type Run,
} from "./control-api.ts";

const APPLY_RECOVERY_TIMEOUT_MS = 5_000;

function isTransientRecoveryReadFailure(failure: unknown): boolean {
  if (failure instanceof ControlReadTransportError) return true;
  if (!(failure instanceof ControlApiError)) return false;
  // The history reader also uses 502 for structurally incomplete results.
  return failure.status === 503 || failure.status === 504 ||
    (failure.status === 502 && failure.code !== "invalid_capsule_runs_response" &&
      failure.code !== "incomplete_capsule_runs_response");
}

/** Read-only reconciliation of one already-requested Apply. UI ownership is
 * supplied by each caller; no mutation or result status is inferred here. */
export async function recoverApplyRun(
  plan: ApplyReviewRun,
  options: { readonly signal?: AbortSignal; readonly isCurrent: () => boolean },
): Promise<Run | undefined> {
  const { id: planId, capsuleId, workspaceId } = plan;
  if (!options.isCurrent() || options.signal?.aborted || !planId ||
    !capsuleId || !workspaceId ||
    (plan.type !== "plan" && plan.type !== "destroy_plan")) return;
  const controller = new AbortController();
  let abort!: () => void;
  const stopped = new Promise<undefined>((resolve) => {
    abort = () => { controller.abort(); resolve(undefined); };
  });
  options.signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(abort, APPLY_RECOVERY_TIMEOUT_MS);
  const scope = {
    signal: controller.signal, cache: "no-store" as const, isCurrent: options.isCurrent,
    identifyReadTransportFailure: true,
  };
  const readWithRetry = async <T>(read: () => Promise<T>): Promise<T> => {
    try {
      return await read();
    } catch (failure) {
      if (scope.signal.aborted || !scope.isCurrent() || !isTransientRecoveryReadFailure(failure)) throw failure;
      return await read();
    }
  };
  const read = async () => {
    const matches = await readWithRetry(() => listPlanApplyRuns(plan, scope));
    if (!options.isCurrent() || controller.signal.aborted || matches.length !== 1) return;
    const candidate = matches[0]!;
    // History locates a candidate only. Re-evaluate current access and
    // exact lineage before either caller leaves its unconfirmed state.
    const current = await readWithRetry(() => getRunWithOptions(candidate.id, scope));
    if (!options.isCurrent() || controller.signal.aborted) return;
    return current?.id === candidate.id && matchesReviewedApplyRun(plan, current)
      ? current : undefined;
  };
  try {
    // The shared five-second budget covers pages and the individual read,
    // including a fetch/body that does not cooperate with AbortSignal.
    return await Promise.race([read(), stopped]);
  } catch {
    // Failed, aborted, incomplete and ambiguous reads remain unconfirmed.
  } finally {
    clearTimeout(timeout);
    options.signal?.removeEventListener("abort", abort);
  }
}
