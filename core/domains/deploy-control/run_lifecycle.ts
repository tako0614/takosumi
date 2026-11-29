import type { RunStatus } from "@takosumi/internal/deploy-control-api";
import { IN_FLIGHT_RUN_STATUSES, runIsInFlight } from "takosumi-contract/runs";
import { DEFAULT_CAPSULE_LEASE_TTL_MS } from "./capsule_lease.ts";

/**
 * Stale-heartbeat takeover window. A run left `running` by a crashed consumer
 * may be retried once its heartbeat is older than this; a fresh `running`
 * heartbeat means a sibling consumer holds the run and the duplicate no-ops.
 */
export const RUN_HEARTBEAT_STALE_MS = 10 * 60 * 1000;

/**
 * Renewal cadence for a long-running apply/destroy: re-stamp the run heartbeat
 * and renew the lease at a fraction of the tighter of the lease TTL and the
 * heartbeat-stale window, so a sibling never observes the run as crashed while
 * the single blocking runner fetch is in flight. `/3` leaves room for at least
 * two renewals before either deadline elapses.
 */
export const RUN_RENEWAL_INTERVAL_MS = Math.floor(
  Math.min(DEFAULT_CAPSULE_LEASE_TTL_MS, RUN_HEARTBEAT_STALE_MS) / 3,
);

/**
 * The non-terminal run statuses a TERMINAL transition (succeeded / failed /
 * cancelled) is allowed to fire from. A run already in a terminal state is
 * never re-terminalized (the fenced CAS loses and the existing row stands).
 *
 * Derived from the contract's one exhaustive `RUN_PROGRESS_PHASE` map rather
 * than restated: a new `RunStatus` fails to compile until it is classified
 * there, instead of silently becoming a state no terminal transition may fire
 * from.
 */
export const NON_TERMINAL_RUN_STATUSES: readonly RunStatus[] =
  IN_FLIGHT_RUN_STATUSES;

/**
 * Whether a run status is settled — the run engine will not dispatch / re-run it.
 * The unified RunStatus has no `blocked`; `waiting_approval` is settled for this
 * purpose (the plan execution finished and is parked awaiting a human approval,
 * so a DLQ retry must NOT re-fail it).
 *
 * The exact complement of {@link NON_TERMINAL_RUN_STATUSES}, and derived from
 * the same map so the two can never disagree about a status one of them has
 * been taught about and the other has not.
 */
export function isTerminalStatus(status: RunStatus): boolean {
  return !runIsInFlight(status);
}
