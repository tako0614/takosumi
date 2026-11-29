import {
  ACTIVITY_DEFAULT_LIMIT,
  ACTIVITY_MAX_LIMIT,
} from "takosumi-contract/activity";

/**
 * Clamps an Activity listing limit to `1..ACTIVITY_MAX_LIMIT`, defaulting to
 * `ACTIVITY_DEFAULT_LIMIT` when unset / non-finite (spec §27). The route layer
 * already rejects an out-of-range explicit limit; this is the store-side floor.
 */
export function clampActivityLimit(limit: number | undefined): number {
  if (limit === undefined || !Number.isFinite(limit)) {
    return ACTIVITY_DEFAULT_LIMIT;
  }
  const floored = Math.floor(limit);
  if (floored < 1) return 1;
  if (floored > ACTIVITY_MAX_LIMIT) return ACTIVITY_MAX_LIMIT;
  return floored;
}

export const ACTIVITY_WORKSPACE_BATCH_LIMIT = 12;

export interface ActivityLedgerPageInput {
  readonly after?: { readonly createdAt: string; readonly id: string };
  /** Inclusive upper bound on `createdAt` (ISO-8601). */
  readonly untilCreatedAt: string;
  readonly limit: number;
}

export const ACTIVITY_LEDGER_PAGE_MAX_LIMIT = 90;

export function clampActivityLedgerPageLimit(limit: number): number {
  return Number.isSafeInteger(limit)
    ? Math.max(1, Math.min(ACTIVITY_LEDGER_PAGE_MAX_LIMIT, limit))
    : ACTIVITY_LEDGER_PAGE_MAX_LIMIT;
}

export function boundedActivityWorkspaceIds(
  workspaceIds: readonly string[],
): readonly string[] {
  const ids = [...new Set(workspaceIds.map((id) => id.trim()))];
  if (
    ids.some((id) => id.length === 0) ||
    ids.length > ACTIVITY_WORKSPACE_BATCH_LIMIT
  ) {
    throw new RangeError(
      `Activity Workspace batch must contain at most ${ACTIVITY_WORKSPACE_BATCH_LIMIT} unique non-empty ids`,
    );
  }
  return ids;
}
