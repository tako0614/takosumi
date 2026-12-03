import type { Capsule, CapsuleAppView, ProviderConnection } from "./control-api.ts";
import { sameProviderSource } from "takosumi-contract/provider-env-rules";
import { verifiedCloudflareAccountId } from "../../../providers/cloudflare/connection-verification.ts";
import { isAppRemovalRun } from "./app-access.ts";
import { runMutationOutcomeUnknown } from "./run-errors.ts";
import { formatDateTime, t, type MessageKey } from "../i18n/index.ts";

const UNINSTALL_PREFLIGHT_TIMEOUT_MS = 30_000;

/** Bound the reads before a removal Plan is sent, including non-cooperative bodies. */
export async function readUninstallPreflight<T>(
  read: (scope: { readonly signal: AbortSignal; readonly isCurrent: () => boolean }) => Promise<T>,
  owner: { readonly signal?: AbortSignal; readonly isCurrent: () => boolean },
): Promise<T | undefined> {
  const controller = new AbortController();
  const isCurrent = () => !controller.signal.aborted && !owner.signal?.aborted && owner.isCurrent();
  if (!isCurrent()) return;

  let stop!: () => void;
  const stopped = new Promise<undefined>((resolve) => {
    stop = () => { resolve(undefined); controller.abort(); };
  });
  owner.signal?.addEventListener("abort", stop, { once: true });
  const timeout = setTimeout(stop, UNINSTALL_PREFLIGHT_TIMEOUT_MS);
  try {
    const value = await Promise.race([stopped, read({ signal: controller.signal, isCurrent })]);
    return isCurrent() ? value : undefined;
  } finally {
    clearTimeout(timeout);
    owner.signal?.removeEventListener("abort", stop);
    controller.abort();
  }
}

/** An offer is advisory. The server compares the selection to the applied Plan. */
export function isUninstallReplacementReady(connection: ProviderConnection, now = Date.now()): boolean {
  return connection.scope !== "operator" && connection.status === "verified" &&
    (connection.expiresAt === undefined || Date.parse(connection.expiresAt) > now) &&
    (!sameProviderSource(connection.providerSource, "cloudflare/cloudflare") ||
      verifiedCloudflareAccountId(connection) !== undefined);
}

export function appUninstallConnectionNotice(
  app: Pick<CapsuleAppView, "uninstall" | "problems">,
): MessageKey | undefined {
  if (app.uninstall.mode === "discard") return;
  const record = app.uninstall.scheduled;
  if (record?.phase === "destroying" && !record.blocked &&
    !app.problems.some((problem) => problem.code === "uninstall_failed")) return;
  const requiredConnectionIds = app.uninstall.requiredConnectionIds;
  const issues = app.problems.filter((problem) =>
    problem.code === "connection_unavailable" &&
    !(requiredConnectionIds !== undefined && problem.connectionId !== undefined &&
      !requiredConnectionIds.includes(problem.connectionId))
  );
  if (issues.some((problem) => problem.connectionStatus === "missing" || problem.connectionStatus === "revoked")) {
    return "app.uninstall.connectionRemoved";
  }
  if (issues.length > 0) return "app.uninstall.connectionUnavailable";
}

/** Connections an owner can replace in a reviewed uninstall plan. */
export function appUninstallRecoveryConnections(
  app: Pick<CapsuleAppView, "problems" | "uninstall">,
): Array<{
  readonly connectionId: string;
  readonly provider: string;
  readonly connectionStatus: NonNullable<CapsuleAppView["problems"][number]["connectionStatus"]>;
}> {
  const eligible = app.uninstall.recoveryConnectionIds;
  const seen = new Set<string>();
  return app.problems.flatMap((problem) => {
    const status = problem.connectionStatus;
    if (problem.code !== "connection_unavailable" || !problem.connectionId || !problem.provider ||
      status === undefined || seen.has(problem.connectionId) ||
      (eligible !== undefined && !eligible.includes(problem.connectionId))) return [];
    seen.add(problem.connectionId);
    return [{ connectionId: problem.connectionId, provider: problem.provider, connectionStatus: status }];
  });
}

export function appUninstallFailure(app: Pick<CapsuleAppView, "problems">) {
  return app.problems.find((problem) =>
    problem.code === "uninstall_failed" ||
    (problem.code === "run_failed" && isAppRemovalRun(problem.runType)),
  );
}

export function appUninstallAuthorizationBlocked(app: Pick<CapsuleAppView, "problems">): boolean {
  return app.problems.some((problem) => problem.code === "uninstall_blocked" && (
    problem.reason === "uninstall_requester_missing" ||
    problem.reason === "uninstall_requester_denied" ||
    problem.reason === "uninstall_authorization_unavailable"
  ));
}

export function appUninstallRecoveryMode(
  app: Pick<CapsuleAppView, "applied" | "state" | "progress" | "uninstall" | "problems" | "latestRun">,
): "unavailable" | "failed" | undefined {
  if (app.uninstall.mode === "discard" || app.progress.run || app.progress.review) return;

  // A failed teardown may have used replacement keys. The reported issues
  // describe the applied bindings, so use the full binding set when retrying.
  const run = app.latestRun;
  if (runMutationOutcomeUnknown(run)) return;
  if (app.applied && app.state === "needs_attention" && run?.status === "failed" &&
    isAppRemovalRun(run.type) &&
    run.errorCode !== "policy_denied" && !app.problems.some((problem) =>
      problem.code === "policy_blocked" && problem.runId === run.id)) return "failed";
  if (appUninstallConnectionNotice(app) && appUninstallRecoveryConnections(app).length > 0) return "unavailable";
}

/**
 * The one sentence that says where an app's uninstall stands, from the
 * control plane's app view: a teardown that failed or was stopped says so
 * rather than repeating the scheduled date.
 */
export function appUninstallBanner(
  app: Pick<CapsuleAppView, "uninstall" | "problems">,
  name: string,
  now: number = Date.now(),
): string {
  const record = app.uninstall.scheduled;
  if (appUninstallAuthorizationBlocked(app)) return t("app.uninstall.bannerAuthorizationBlocked", { name });
  const notice = appUninstallConnectionNotice(app);
  if (notice === "app.uninstall.connectionRemoved") return t("app.uninstall.bannerConnectionRemoved", { name });
  if (notice === "app.uninstall.connectionUnavailable") return t("app.uninstall.bannerConnection", { name });
  if (appUninstallFailure(app)) {
    return t("app.uninstall.bannerFailed", { name });
  }
  if (record?.blocked || app.problems.some((problem) => problem.code === "uninstall_blocked")) {
    return t("app.uninstall.bannerBlocked", { name });
  }
  if (!record) return t("app.uninstall.bannerDue", { name });
  if (record.phase === "destroying") return t("app.uninstall.bannerDestroying", { name });
  return Date.parse(record.deleteAfter) > now
    ? t("app.uninstall.banner", { name, date: formatDateTime(record.deleteAfter) })
    : t("app.uninstall.bannerDue", { name });
}

/** What happened to the app's data before its teardown, when recorded. */
export function appUninstallExportNote(
  app: Pick<CapsuleAppView, "uninstall">,
): string | undefined {
  const exported = app.uninstall.scheduled?.preDestroyExport;
  switch (exported?.status) {
    case "exported":
      return exported.includesServiceData === false
        ? t("app.uninstall.exportExportedLedgerOnly")
        : t("app.uninstall.exportExported");
    case "failed":
      return t("app.uninstall.exportFailed");
    case "skipped":
      return t("app.uninstall.exportSkipped");
    default:
      return undefined;
  }
}

/** Public readback facts, never evidence that this caller created a reservation. */
export function observeUninstallReadback(
  kind: "schedule" | "cancel",
  before: Pick<Capsule, "id" | "workspaceId" | "status" | "uninstall">,
  current: Pick<Capsule, "id" | "workspaceId" | "status" | "uninstall">,
  app: Pick<CapsuleAppView, "capsuleId" | "workspaceId" | "state" | "applied" | "uninstall">,
): "removed" | "reservation" | "cancelled" | "unverified" {
  if (current.id !== before.id || app.capsuleId !== before.id ||
    current.workspaceId !== before.workspaceId || app.workspaceId !== before.workspaceId) return "unverified";
  if (kind === "schedule" && current.status === "destroyed" && app.state === "uninstalled") return "removed";
  const previous = before.uninstall;
  const record = current.uninstall;
  if (typeof record?.id !== "string" || !record.id.trim() || !Number.isSafeInteger(record.revision) || record.revision < 1) return "unverified";
  if (kind === "cancel") {
    return previous?.phase === "scheduled" && previous.id === record.id &&
        Number.isSafeInteger(previous.revision) && previous.revision > 0 && record.revision === previous.revision + 1 &&
        record.phase === "cancelled" && typeof record.cancelledAt === "string" && Number.isFinite(Date.parse(record.cancelledAt)) &&
        ["active", "stale", "error"].includes(record.previousStatus) &&
        record.previousStatus === previous.previousStatus && current.status === previous.previousStatus &&
        app.applied && !app.uninstall.scheduled && app.state !== "uninstalled" &&
        app.state !== "uninstalling" && app.state !== "uninstall_scheduled"
      ? "cancelled" : "unverified";
  }
  const scheduled = app.uninstall.scheduled;
  return current.status === "uninstalled" && record.id !== previous?.id &&
      (previous === undefined || previous.phase === "cancelled") &&
      (record.phase === "scheduled" || record.phase === "destroying") &&
      scheduled?.phase === record.phase && scheduled.requestedAt === record.requestedAt &&
      (scheduled.id === undefined || scheduled.id === record.id) &&
      scheduled.deleteAfter === record.scheduledDestroyAt &&
      (app.state === "uninstall_scheduled" || app.state === "uninstalling")
    ? "reservation" : "unverified";
}
