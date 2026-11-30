import type { ActivityEvent } from "takosumi-contract/activity";
import type { Page, PageParams } from "takosumi-contract/pagination";
import type { ActivityLedgerPageInput } from "./ledger_policy.ts";

export interface ActivityServiceStore {
  // Activity audit-trail records (spec §27 audit_events / §34 Activity). The
  // Workspace-scoped audit ledger surfaced in the dashboard Activity view. Listing
  // orders newest first (createdAt desc, id desc) and defaults to 100 rows.
  putActivityEvent(event: ActivityEvent): Promise<ActivityEvent>;
  /** Exact immutable audit-row read for authority-fenced recovery replay. */
  getActivityEvent(id: string): Promise<ActivityEvent | undefined>;
  listActivityEvents(
    workspaceId: string,
    options?: { readonly limit?: number },
  ): Promise<readonly ActivityEvent[]>;
  /**
   * Bounded newest-first Activity projection across authorized Workspaces.
   * At most 12 ids keeps the D1 statement below its 100-variable limit.
   */
  listActivityEventsForWorkspaces(
    workspaceIds: readonly string[],
    options?: { readonly limit?: number },
  ): Promise<readonly ActivityEvent[]>;
  /**
   * Newest-first keyset page for one target inside the shared Activity ledger.
   * Resource Shape exposes this filtered projection as Resource events.
   */
  listActivityEventsForTargetPage(
    workspaceId: string,
    targetType: string,
    targetId: string,
    params: PageParams,
  ): Promise<Page<ActivityEvent>>;
  /**
   * Oldest-first keyset page over the whole Activity ledger for the
   * notification dispatcher: rows strictly after `after`, with
   * `createdAt <= untilCreatedAt`, ordered by `(createdAt, id)` with bytewise
   * id order (the scheduled-sweep cursor order). The SQL stores bound
   * `createdAt >= after.createdAt` explicitly so a `(created_at, id)` index
   * can range-scan; the ledger has no such index yet (TASK-0118 9.6).
   */
  listActivityEventsAfter(
    input: ActivityLedgerPageInput,
  ): Promise<readonly ActivityEvent[]>;
  /**
   * Newest-first keyset page across at most 12 internal Activity partitions
   * (the frozen namespaces the caller's apps record into). The caller filters
   * the page to the apps it may view; this read grants nothing.
   */
  listActivityEventsForWorkspacesPage(
    workspaceIds: readonly string[],
    params: PageParams,
  ): Promise<Page<ActivityEvent>>;
}
