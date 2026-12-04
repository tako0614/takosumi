import type { ApplyRun, PlanRun } from "@takosumi/internal/deploy-control-api";
import type { Run } from "takosumi-contract/runs";
import { DEFAULT_CAPSULE_LEASE_TTL_MS, type LeaseHandle } from "../capsule_lease.ts";
import { OpenTofuControllerError } from "../errors.ts";
import { RUN_HEARTBEAT_STALE_MS, RUN_RENEWAL_INTERVAL_MS } from "../run_lifecycle.ts";
import type { OpenTofuControlStore } from "../store.ts";

interface RunExecutionRenewalDependencies {
  readonly store: Pick<OpenTofuControlStore, "transitionRun">;
  readonly now: () => number;
  readonly intervalMs: number;
}

const RUN_EXECUTION_LEASE_LOST_REASON = "run_execution_lease_lost";
const RUN_EXECUTION_RENEWAL_UNAVAILABLE_REASON =
  "run_execution_renewal_unavailable";
const RUN_RENEWAL_TRANSPORT_RETRY_LIMIT = 1;
const RUN_RENEWAL_TRANSPORT_RETRY_MAX_DELAY_MS = 250;
type RunRenewalTarget = "run_heartbeat" | "capsule_lease";
type RunRenewalFailure = "lost" | "unavailable";

export class RunExecutionRenewalError extends OpenTofuControllerError {
  readonly target: RunRenewalTarget;
  readonly failure: RunRenewalFailure;
  readonly diagnosticCode: `${RunRenewalTarget}_${RunRenewalFailure}`;
  readonly originalError?: unknown;
  secondaryError?: unknown;
  /**
   * Present when the guarded work itself finished before the fence failed.
   * Its result may be the only proof of an external effect that already
   * happened (for example a `pre_destroy` lifecycle action), so callers can
   * still record it instead of losing it to the renewal failure.
   */
  completedWork?: { readonly result: unknown };

  constructor(input: {
    readonly kind: "plan" | "apply" | "restore";
    readonly runId: string;
    readonly target: RunRenewalTarget;
    readonly failure: RunRenewalFailure;
    readonly attempts: number;
    readonly originalError?: unknown;
  }) {
    const reason =
      input.failure === "lost"
        ? RUN_EXECUTION_LEASE_LOST_REASON
        : RUN_EXECUTION_RENEWAL_UNAVAILABLE_REASON;
    const diagnosticCode = `${input.target}_${input.failure}` as const;
    super(
      "failed_precondition",
      `${diagnosticCode}: ${input.kind} run ${input.runId} ${
        input.failure === "lost"
          ? "lost its execution fence"
          : "could not confirm its execution fence"
      }`,
      {
        reason,
        kind: input.kind,
        runId: input.runId,
        renewalTarget: input.target,
        failure: input.failure,
        attempts: input.attempts,
      },
    );
    this.name = "RunExecutionRenewalError";
    this.target = input.target;
    this.failure = input.failure;
    this.diagnosticCode = diagnosticCode;
    this.originalError = input.originalError;
  }

  preserveSecondaryError(error: unknown): void {
    if (
      error === undefined ||
      error === this ||
      this.secondaryError !== undefined
    ) {
      return;
    }
    this.secondaryError = error;
  }

  preserveCompletedWork(result: unknown): void {
    if (this.completedWork !== undefined || this.secondaryError !== undefined) {
      return;
    }
    this.completedWork = { result };
  }
}

function isRetryableCapsuleRenewalTransportError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    (error as { readonly retryable?: unknown }).retryable === true
  );
}

/**
 * Re-stamps a `running` run's heartbeat (the renewal harness, around a long
 * blocking runner fetch). Lease-fenced on the run id so a stale takeover that
 * already re-claimed the row with a fresh token does NOT get its heartbeat
 * bumped by the crashed prior owner. A lost CAS is a no-op (the run moved on).
 */
async function heartbeatRunningRun(
  deps: RunExecutionRenewalDependencies,
  kind: "plan" | "apply" | "restore",
  run: PlanRun | ApplyRun | Run,
  leaseToken: string,
): Promise<{ readonly won: boolean; readonly heartbeatAt: number }> {
  const now = deps.now();
  const result = await deps.store.transitionRun({
    id: run.id,
    kind,
    expectFrom: ["running"],
    expectLeaseToken: leaseToken,
    run: { ...run, heartbeatAt: now, updatedAt: now },
    heartbeatAt: now,
  });
  return { won: result.won, heartbeatAt: now };
}

/**
 * Runs `work` (a single long blocking external dispatch) under a renewal
 * guard:
 * every {@link RUN_RENEWAL_INTERVAL_MS} it re-stamps the run's heartbeat AND
 * renews the held lease so a sibling consumer never treats the run as crashed
 * mid-apply. A lost heartbeat CAS or non-acquired lease renewal aborts
 * immediately. A transport-unavailable probe gets one short retry only while
 * both fences retain deadline headroom; exhaustion aborts the signal passed to
 * `work`. Continuing after an ambiguous renewal failure would let a fenced-out
 * executor perform external adapter or release side effects beside its successor.
 */
export async function withRunExecutionRenewal<T>(
  deps: RunExecutionRenewalDependencies,
  kind: "plan" | "apply" | "restore",
  run: PlanRun | ApplyRun | Run,
  leaseToken: string,
  lease: LeaseHandle | undefined,
  work: (
    signal: AbortSignal,
    assertHeldLease: () => Promise<void>,
  ) => Promise<T>,
): Promise<T> {
  const abortController = new AbortController();
  const initialFenceAt = run.heartbeatAt ?? deps.now();
  let lastHeartbeatAt = initialFenceAt;
  let runHeartbeatDeadline = initialFenceAt + RUN_HEARTBEAT_STALE_MS;
  let capsuleLeaseDeadline = lease
    ? initialFenceAt + DEFAULT_CAPSULE_LEASE_TTL_MS
    : Number.POSITIVE_INFINITY;
  const retryDelayMs = Math.min(
    RUN_RENEWAL_TRANSPORT_RETRY_MAX_DELAY_MS,
    Math.max(1, Math.floor(Math.max(deps.intervalMs, 1) / 20)),
  );
  const hasRetryHeadroom = (): boolean =>
    Math.min(runHeartbeatDeadline, capsuleLeaseDeadline) - deps.now() >
    retryDelayMs;
  const failClosed = (
    target: RunRenewalTarget,
    failure: RunRenewalFailure,
    attempts: number,
    originalError?: unknown,
  ): void => {
    if (abortController.signal.aborted) return;
    const error = new RunExecutionRenewalError({
      kind,
      runId: run.id,
      target,
      failure,
      attempts,
      ...(originalError === undefined ? {} : { originalError }),
    });
    abortController.abort(error);
  };
  let activeTick: Promise<void> | undefined;
  const renewRunHeartbeat = async (): Promise<boolean> => {
    let attempts = 0;
    while (!abortController.signal.aborted) {
      attempts += 1;
      let heartbeat: { readonly won: boolean; readonly heartbeatAt: number };
      try {
        heartbeat = await heartbeatRunningRun(
          deps,
          kind,
          run,
          leaseToken,
        );
      } catch (error) {
        if (
          attempts <= RUN_RENEWAL_TRANSPORT_RETRY_LIMIT &&
          hasRetryHeadroom()
        ) {
          await new Promise<void>((resolve) =>
            setTimeout(resolve, retryDelayMs),
          );
          continue;
        }
        failClosed(
          "run_heartbeat",
          "unavailable",
          attempts,
          error,
        );
        return false;
      }
      if (!heartbeat.won) {
        failClosed("run_heartbeat", "lost", attempts);
        return false;
      }
      lastHeartbeatAt = heartbeat.heartbeatAt;
      runHeartbeatDeadline = lastHeartbeatAt + RUN_HEARTBEAT_STALE_MS;
      return true;
    }
    return false;
  };
  const renewCapsuleLease = async (): Promise<boolean> => {
    if (!lease) return true;
    let attempts = 0;
    while (!abortController.signal.aborted) {
      attempts += 1;
      let renewed: Awaited<ReturnType<LeaseHandle["renew"]>>;
      try {
        renewed = await lease.renew(DEFAULT_CAPSULE_LEASE_TTL_MS);
      } catch (error) {
        if (
          isRetryableCapsuleRenewalTransportError(error) &&
          attempts <= RUN_RENEWAL_TRANSPORT_RETRY_LIMIT &&
          hasRetryHeadroom()
        ) {
          await new Promise<void>((resolve) =>
            setTimeout(resolve, retryDelayMs),
          );
          continue;
        }
        failClosed("capsule_lease", "unavailable", attempts, error);
        return false;
      }
      if (!renewed.acquired) {
        failClosed("capsule_lease", "lost", attempts);
        return false;
      }
      const renewedExpiresAt = Date.parse(renewed.expiresAt);
      capsuleLeaseDeadline = Number.isFinite(renewedExpiresAt)
        ? renewedExpiresAt
        : lastHeartbeatAt + DEFAULT_CAPSULE_LEASE_TTL_MS;
      return true;
    }
    return false;
  };
  const tick = async (): Promise<void> => {
    if (abortController.signal.aborted) return;
    if (!(await renewRunHeartbeat())) return;
    await renewCapsuleLease();
  };
  const runTick = (): Promise<void> => {
    if (activeTick) return activeTick;
    const pending = tick().finally(() => {
      if (activeTick === pending) activeTick = undefined;
    });
    activeTick = pending;
    return pending;
  };
  const assertHeldLease = async (): Promise<void> => {
    await runTick();
    if (abortController.signal.aborted) throw abortController.signal.reason;
  };
  // Validate both fences immediately before the external dispatch. This closes
  // the claim-to-dispatch window instead of waiting one interval to discover a
  // takeover that already happened.
  await assertHeldLease();
  const intervalMs = deps.intervalMs;
  const timer =
    intervalMs > 0
      ? setInterval(() => void runTick(), intervalMs)
      : undefined;
  if (timer) {
    // Some runtimes keep the event loop alive for a pending interval; unref
    // when available so the renewal timer never blocks process exit on its own.
    (timer as { unref?: () => void }).unref?.();
  }
  let result: T | undefined;
  let workError: unknown;
  let workFailed = false;
  try {
    result = await work(abortController.signal, assertHeldLease);
  } catch (error) {
    workFailed = true;
    workError = error;
  } finally {
    if (timer) clearInterval(timer);
    if (activeTick) await activeTick;
  }
  // Revalidate after the adapter has acknowledged cancellation/completion, but
  // before callers perform any terminal ledger or follow-up side effects.
  // Restore currently commits its terminal ledger inside `work`; a post-work
  // heartbeat would correctly lose against that terminal row and falsely turn
  // a successful restore into a fence-loss failure. Plan/apply keep their
  // terminal commit outside `work`, so they receive the final guard check.
  if (kind !== "restore" && !abortController.signal.aborted) await runTick();
  if (abortController.signal.aborted) {
    const renewalError = abortController.signal.reason;
    if (renewalError instanceof RunExecutionRenewalError) {
      if (workFailed) renewalError.preserveSecondaryError(workError);
      else renewalError.preserveCompletedWork(result);
    }
    throw renewalError;
  }
  if (workFailed) throw workError;
  return result as T;
}
