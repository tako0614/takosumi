/**
 * Shared notification-feed primitives.
 *
 * The app-owned page and bell share the server's bounded app Activity
 * projection. Legacy hosts retain a separate Workspace-scoped bell snapshot.
 * Both surfaces use the same failure predicate and count helper.
 *
 * Honesty contract (inherited from the original feed): only values the backend
 * already recorded as public-safe Activity metadata are surfaced — no invented
 * prices, formulas, or messages.
 */
import { createSignal, untrack } from "solid-js";
import {
  type ActivityEvent,
  listActivity,
  type Workspace,
} from "./control-api.ts";
import { clearDashboardBootstrapCache, fetchDashboardBootstrap } from "./dashboard-bootstrap.ts";

/** Max events fetched per Workspace and rendered in the merged feed. */
export const NOTIF_PER_WORKSPACE_LIMIT = 50;
export const NOTIF_FEED_LIMIT = 60;

/** An ActivityEvent plus the Workspace it came from (for cross-Workspace labelling). */
export interface FeedEntry {
  readonly event: ActivityEvent;
  readonly workspaceHandle: string;
}

/** Actions we treat as failures / needs-attention (danger styling + badge). */
export function isFailureAction(action: string): boolean {
  return (
    action === "run.failed" ||
    action === "capsule.drift_detected" ||
    action === "resource.drift_detected" ||
    action === "connection.revoked" ||
    // Auto-update failures carry failure-toned copy in describeEvent; keep the
    // icon/styling in step so they don't render with the neutral Bell.
    action === "capsule.auto_update_failed" ||
    action === "capsule.auto_update_apply_failed" ||
    // A scheduled deletion that stopped waits for the owner to decide.
    action === "capsule.uninstall_blocked" ||
    // Interface publication gave up; it stays down until someone retries it.
    action === "interface_materialization.dead_lettered"
  );
}

/** The app an event is about, when the backend recorded one. */
function eventAppKey(event: ActivityEvent): string | undefined {
  const recorded = (event.metadata ?? {}).capsuleId;
  const target =
    event.targetType === "capsule" && typeof event.targetId === "string"
      ? event.targetId.trim()
      : "";
  const id =
    typeof recorded === "string" && recorded.trim() ? recorded.trim() : target;
  // Capsule ids are never reused, but keep the key Workspace-scoped anyway.
  return id ? `${event.workspaceId}\u0000${id}` : undefined;
}

function eventTime(event: ActivityEvent): number {
  const at = Date.parse(event.createdAt);
  return Number.isFinite(at) ? at : Number.NEGATIVE_INFINITY;
}

/** Removal is terminal for an app id: abandoned before apply (uninstall of a
 * never-applied app, or a discarded install) or torn down by a destroy. */
const APP_REMOVED_ACTIONS: ReadonlySet<string> = new Set([
  "capsule.abandoned",
  "run.destroyed",
]);

/** Failures a later successful apply of the same app replaces. A failed
 * removal (destroy plan or destroy apply) is not replaced by an apply. */
function appliedRunSettles(event: ActivityEvent): boolean {
  const metadata = event.metadata ?? {};
  switch (event.action) {
    case "run.failed":
      return (
        metadata.operation !== "destroy" && metadata.phase !== "destroy_apply"
      );
    case "capsule.drift_detected":
    case "resource.drift_detected":
    case "capsule.auto_update_failed":
    case "capsule.auto_update_apply_failed":
      return true;
    default:
      return false;
  }
}

/**
 * The failures in a feed that still need someone to act, as a set of the
 * feed's own events.
 *
 * A failure stops needing attention once later Activity of the same app
 * settles it: the app was removed (uninstalled, discarded or destroyed — the
 * event is about an app that no longer exists), a later successful apply
 * replaced a failed review, apply, drift or auto-update, or the owner
 * cancelled an uninstall that had stopped. Settled failures stay in the feed
 * as history; they only stop counting as 要対応. Only events in the feed are
 * consulted: a feed is the newest N events, so any later event of an app whose
 * failure is shown is in the same feed.
 */
export function attentionEvents(
  entries: readonly FeedEntry[] | undefined,
): ReadonlySet<ActivityEvent> {
  const removed = new Set<string>();
  const lastApplied = new Map<string, number>();
  const lastUninstallCancelled = new Map<string, number>();
  const latest = (times: Map<string, number>, key: string, at: number) => {
    if (at > (times.get(key) ?? Number.NEGATIVE_INFINITY)) times.set(key, at);
  };
  for (const { event } of entries ?? []) {
    const key = eventAppKey(event);
    if (!key) continue;
    if (APP_REMOVED_ACTIONS.has(event.action)) removed.add(key);
    else if (event.action === "run.applied") latest(lastApplied, key, eventTime(event));
    else if (event.action === "capsule.uninstall_cancelled") {
      latest(lastUninstallCancelled, key, eventTime(event));
    }
  }
  const open = new Set<ActivityEvent>();
  for (const { event } of entries ?? []) {
    if (!isFailureAction(event.action)) continue;
    const key = eventAppKey(event);
    if (key) {
      if (removed.has(key)) continue;
      const at = eventTime(event);
      if (appliedRunSettles(event) && (lastApplied.get(key) ?? Number.NEGATIVE_INFINITY) > at) continue;
      if (
        event.action === "capsule.uninstall_blocked" &&
        (lastUninstallCancelled.get(key) ?? Number.NEGATIVE_INFINITY) > at
      ) {
        continue;
      }
    }
    open.add(event);
  }
  return open;
}

// --- shared feed snapshot (TopBar badge + /notifications banner) -------------

/** Navigation-driven refresh throttle — no polling loop, just "don't refetch
 * the whole cross-Workspace trail on every route change". */
const NOTIF_FEED_TTL_MS = 30_000;

const [sharedFeed, setSharedFeed] = createSignal<
  readonly FeedEntry[] | undefined
>(undefined);
let sharedFeedFetchedAt = 0;
let sharedFeedScope = "";
let requestedSharedFeedScope = "";
const sharedFeedInflight = new Map<string, Promise<readonly FeedEntry[]>>();
let homeSessionFeed: Promise<readonly FeedEntry[]> | undefined;

interface WorkspaceFeedSnapshot {
  readonly workspaceId: string;
  readonly entries: readonly FeedEntry[];
  readonly fetchedAt: number;
}

const [workspaceFeedSnapshot, setWorkspaceFeedSnapshot] = createSignal<
  WorkspaceFeedSnapshot | undefined
>(undefined);
const workspaceFeedInflight = new Map<string, Promise<readonly FeedEntry[]>>();
let requestedWorkspaceId = "";
let notificationEpoch = 0;

/** The Home badge will refresh its previously loaded app feed on navigation. */
export function shouldShareHomeNotificationRead(): boolean {
  return requestedSharedFeedScope === "" && sharedFeedScope === "" && untrack(sharedFeed) !== undefined &&
    Date.now() - sharedFeedFetchedAt >= NOTIF_FEED_TTL_MS &&
    !sharedFeedInflight.has("");
}

/** While the session owner is reading the Home feed, share its settled snapshot. */
export function shareHomeNotificationRefresh(sessionRefresh: Promise<unknown>): void {
  const request: Promise<readonly FeedEntry[]> = sessionRefresh
    .then(() => homeSessionFeed === request ? untrack(sharedFeed) ?? [] : [])
    .finally(() => {
      if (homeSessionFeed === request) homeSessionFeed = undefined;
    });
  homeSessionFeed = request;
  void request.catch(() => undefined);
}

export function primeHomeNotificationFeed(entries: readonly FeedEntry[]): void {
  if (requestedSharedFeedScope !== "") return;
  sharedFeedFetchedAt = Date.now();
  sharedFeedScope = "";
  setSharedFeed(entries.slice(0, NOTIF_FEED_LIMIT));
}

/** Discard the previous session's snapshots and fence its pending reads. */
export function clearNotificationFeeds(): void {
  notificationEpoch++;
  clearDashboardBootstrapCache();
  setSharedFeed(undefined);
  sharedFeedFetchedAt = 0;
  sharedFeedScope = "";
  requestedSharedFeedScope = "";
  sharedFeedInflight.clear();
  homeSessionFeed = undefined;
  setWorkspaceFeedSnapshot(undefined);
  requestedWorkspaceId = "";
  workspaceFeedInflight.clear();
}

/** Reactive last-loaded cross-Workspace feed (`undefined` before first load). */
export const notificationFeed = sharedFeed;

/** Last loaded badge feed for `workspaceId`, or `undefined` while that
 * Workspace has not been loaded. The snapshot is deliberately separate from
 * the cross-Workspace notifications page feed. */
export function workspaceNotificationFeed(
  workspaceId: string,
): readonly FeedEntry[] | undefined {
  const snapshot = workspaceFeedSnapshot();
  return snapshot?.workspaceId === workspaceId ? snapshot.entries : undefined;
}

/** Unsettled failures currently in the feed for a Workspace — the count both
 * the TopBar bell badge and the /notifications page's 要対応 banner show, from
 * one shared derivation ({@link attentionEvents}). The count is scoped to the
 * CURRENT Workspace when `workspaceId` is given — the feed itself stays
 * cross-Workspace (the page labels other Workspaces' entries). An empty/absent
 * `workspaceId` counts every Workspace. */
export function attentionCount(
  entries: readonly FeedEntry[] | undefined,
  workspaceId?: string,
): number {
  const seenBefore = readAcknowledgedAt();
  const open = attentionEvents(entries);
  return (entries ?? []).filter(
    (entry) =>
      open.has(entry.event) &&
      (!workspaceId || entry.event.workspaceId === workspaceId) &&
      !isAcknowledged(entry, seenBefore),
  ).length;
}

const ACK_STORAGE_KEY = "takosumi.notifications.acknowledgedAt";
const [acknowledgedVersion, setAcknowledgedVersion] = createSignal(0);

/**
 * Read the "everything up to here has been seen" mark.
 *
 * Without it the bell badge could never be cleared: it counted every failure in
 * the last 50 activity events, so one failed deploy kept the badge red for days
 * — long enough that users learn to ignore it and miss the next real failure.
 */
export function readAcknowledgedAt(): number {
  void acknowledgedVersion();
  if (typeof localStorage === "undefined") return 0;
  const raw = localStorage.getItem(ACK_STORAGE_KEY);
  const value = raw ? Date.parse(raw) : Number.NaN;
  return Number.isFinite(value) ? value : 0;
}

function isAcknowledged(entry: FeedEntry, seenBefore: number): boolean {
  if (seenBefore === 0) return false;
  const at = Date.parse(entry.event.createdAt);
  return Number.isFinite(at) && at <= seenBefore;
}

/** Mark every currently-known event as seen. */
export function acknowledgeNotifications(
  entries: readonly FeedEntry[] | undefined,
): void {
  if (typeof localStorage === "undefined") return;
  const newest = (entries ?? []).reduce((max, entry) => {
    const at = Date.parse(entry.event.createdAt);
    return Number.isFinite(at) && at > max ? at : max;
  }, 0);
  const mark = newest > 0 ? newest : Date.now();
  localStorage.setItem(ACK_STORAGE_KEY, new Date(mark).toISOString());
  notifyAcknowledged();
}

const ackListeners = new Set<() => void>();
export function onNotificationsAcknowledged(listener: () => void): () => void {
  ackListeners.add(listener);
  return () => ackListeners.delete(listener);
}
function notifyAcknowledged(): void {
  setAcknowledgedVersion((n) => n + 1);
  for (const listener of [...ackListeners]) listener();
}

/**
 * Loads (or re-loads) the shared feed snapshot. TTL-throttled unless `force`;
 * concurrent callers share one in-flight request. Rejects only when the
 * Workspace list itself is unreachable (per-Workspace activity failures are
 * already absorbed by {@link loadNotificationFeed}).
 */
export async function refreshNotificationFeed(
  options: {
    readonly force?: boolean;
    readonly selectedWorkspaceId?: string;
  } = {},
): Promise<readonly FeedEntry[]> {
  const scope = options.selectedWorkspaceId?.trim() ?? "";
  if (!options.force && !scope && homeSessionFeed) return homeSessionFeed;
  // A navigation effect may call this cache accessor. Cache invalidation must
  // not subscribe that effect and restart a read during session teardown.
  const current = untrack(sharedFeed);
  if (
    !options.force &&
    current !== undefined &&
    sharedFeedScope === scope &&
    Date.now() - sharedFeedFetchedAt < NOTIF_FEED_TTL_MS
  ) {
    return current;
  }
  requestedSharedFeedScope = scope;
  const currentInflight = sharedFeedInflight.get(scope);
  if (currentInflight) return currentInflight;
  const epoch = notificationEpoch;
  const request = (async () => {
    const bootstrap = await fetchDashboardBootstrap({
      includeNotifications: true,
      selectedWorkspaceId: scope || undefined,
    });
    if (!Array.isArray(bootstrap?.notifications)) {
      throw new Error("Dashboard notification projection is unavailable");
    }
    const entries = bootstrap.notifications.slice(0, NOTIF_FEED_LIMIT);
    if (notificationEpoch === epoch && requestedSharedFeedScope === scope) {
      sharedFeedFetchedAt = Date.now();
      sharedFeedScope = scope;
      setSharedFeed(entries);
    }
    return entries;
  })().finally(() => {
    if (sharedFeedInflight.get(scope) === request) {
      sharedFeedInflight.delete(scope);
    }
  });
  sharedFeedInflight.set(scope, request);
  return request;
}

/**
 * Refresh the TopBar badge from exactly one Workspace Activity endpoint.
 *
 * Navigation used to call {@link refreshNotificationFeed}, which first listed
 * every Workspace and then opened one Activity request for every result. A
 * user with N Workspaces therefore paid N+1 API requests on ordinary shell
 * navigation. This path is intentionally scoped and bounded to one request.
 */
export async function refreshWorkspaceNotificationFeed(
  workspaceId: string,
  options: { readonly force?: boolean } = {},
): Promise<readonly FeedEntry[]> {
  const normalizedWorkspaceId = workspaceId.trim();
  if (!normalizedWorkspaceId) return [];
  requestedWorkspaceId = normalizedWorkspaceId;

  const current = untrack(workspaceFeedSnapshot);
  if (
    !options.force &&
    current?.workspaceId === normalizedWorkspaceId &&
    Date.now() - current.fetchedAt < NOTIF_FEED_TTL_MS
  ) {
    return current.entries;
  }

  const currentInflight = workspaceFeedInflight.get(normalizedWorkspaceId);
  if (currentInflight) return currentInflight;
  const epoch = notificationEpoch;

  const request = listActivity(normalizedWorkspaceId, NOTIF_PER_WORKSPACE_LIMIT)
    .then((events): readonly FeedEntry[] =>
      events.slice(0, NOTIF_FEED_LIMIT).map((event) => ({
        event,
        // The badge never renders the handle. Keeping this non-secret field
        // deterministic avoids a Workspace-list read solely for decoration.
        workspaceHandle: normalizedWorkspaceId,
      })),
    )
    .then((entries) => {
      if (notificationEpoch === epoch && requestedWorkspaceId === normalizedWorkspaceId) {
        setWorkspaceFeedSnapshot({
          workspaceId: normalizedWorkspaceId,
          entries,
          fetchedAt: Date.now(),
        });
      }
      return entries;
    })
    .finally(() => {
      if (workspaceFeedInflight.get(normalizedWorkspaceId) === request) {
        workspaceFeedInflight.delete(normalizedWorkspaceId);
      }
    });
  workspaceFeedInflight.set(normalizedWorkspaceId, request);
  return request;
}
