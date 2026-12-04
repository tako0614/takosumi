import type { TransitionRunInput } from "./store.ts";

/** Storage projection for the durable Run compare-and-set adapters. */
export function runTransitionStorageKinds(
  input: Pick<TransitionRunInput, "kind">,
): string[] {
  return input.kind === "plan"
    ? ["plan", "destroy_plan", "drift_check"]
    : input.kind === "apply"
      ? ["apply", "destroy_apply"]
      : input.kind === "source_sync"
        ? ["source_sync"]
        : ["restore"];
}

export function projectRunTransitionHeartbeat(
  input: Pick<TransitionRunInput, "run" | "heartbeatAt" | "clearHeartbeat">,
): {
  readonly candidate: TransitionRunInput["run"];
  readonly heartbeatAt: number | undefined;
} {
  const heartbeatAt = input.heartbeatAt ?? input.run.heartbeatAt;
  if (input.clearHeartbeat) {
    const { heartbeatAt: previousHeartbeat, ...candidate } = input.run;
    void previousHeartbeat;
    return { candidate, heartbeatAt };
  }
  const candidate = heartbeatAt === undefined ? input.run : { ...input.run, heartbeatAt };
  return { candidate, heartbeatAt };
}

export function runTransitionHeartbeatColumns(
  input: Pick<TransitionRunInput, "clearHeartbeat">,
  heartbeatAt: number | undefined,
): { readonly heartbeatAt?: number | null } {
  return input.clearHeartbeat
    ? { heartbeatAt: null }
    : heartbeatAt === undefined
      ? {}
      : { heartbeatAt };
}

export function runTransitionLeaseColumns(
  input: Pick<TransitionRunInput, "clearLeaseToken" | "setLeaseToken">,
): { readonly leaseToken?: string | null } {
  return input.clearLeaseToken
    ? { leaseToken: null }
    : input.setLeaseToken !== undefined
      ? { leaseToken: input.setLeaseToken }
      : {};
}
