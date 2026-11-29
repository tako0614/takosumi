/**
 * Run view (`/runs/:id`) — where a review lands after "変更を確認" and where a
 * deploy is executed.
 *
 * Layered for both personas: the SUMMARY layer leads with one plain sentence
 * about what is happening and the single next action (approve / deploy /
 * retry), plus the create/update/delete counts and any cost notice. Expert
 * material (snapshot ids, digests, policy, inputs, connections, audit trail)
 * lives in folded detail sections below — except diagnostics, which unfold
 * automatically when the run failed.
 *
 * Poll while non-terminal, approve a plan awaiting review, and apply a
 * finished policy-passed plan. Destructive plans need an explicit second
 * confirmation. Billing `blocked` gates the deploy button.
 */
import "../../styles/wave-a.css";
import "../../styles/wave-b.css";
import {
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  onCleanup,
  Show,
  Switch,
} from "solid-js";
import { useNavigate, useParams } from "@solidjs/router";
import { Activity, Check, Copy, ExternalLink } from "lucide-solid";
import { redactString } from "takosumi-contract/redaction";
import Page from "../account/components/auth/Page.tsx";
import { currentSessionCheck, type SessionRecord } from "../account/lib/session.ts";
import {
  abandonUnappliedCapsule,
  approveRun,
  ControlApiError,
  ControlApiIndeterminateError,
  cancelRun,
  createApplyRun,
  extractRunId,
  getCapsule,
  getInstallConfig,
  getRun,
  getRunCostInfo,
  getRunLogs,
  getSource,
  listCapsuleActivity,
  listStateVersions,
  listProviderConnectionsWithSignal,
  listReleaseOwnedProviderConnectionsWithSignal,
  listPlanApplyRunsWithDeadline,
  matchesReviewedApplyRun,
  openRunStream,
  type ProviderConnection,
  type ProviderResolution,
  type Run,
  type RunAuditEvent,
  type RunDiagnostic,
  type RunLogs,
} from "../../lib/control-api.ts";
import { readRunCost, runCostDisplayState } from "../../lib/run-cost.ts";
import { isActionablePlanResource } from "../../lib/run-plan-resources.ts";
import { readableProviderSourceLabel } from "../../lib/provider-labels.ts";
import { providerConnectionDisplayName } from "../../lib/provider-connections.ts";
import {
  createRunProviderConnectionRequestLoader,
  providerConnectionIdsFromResolutions,
} from "../../lib/run-provider-connections.ts";
import { createAction } from "../account/lib/action.tsx";
import {
  changeCountsForRun,
  changeCountsKnownForRun,
  changesFromLogs,
  connectionNamesFromLogs,
  inputNamesFromLogs,
  isTerminalRunStatus,
  runHasChangeSummary,
} from "../../lib/run-logs.ts";
import {
  awaitsDeployApproval,
  canApproveRun,
  isDeployApprovalCandidate,
  isReviewRun,
} from "../../lib/run-approval.ts";
import { canCancelRun } from "../../lib/run-cancel.ts";
import { isUninstallReviewHeld } from "../../lib/uninstall-review-hold.ts";
import { initialPlanRetryReport } from "../../lib/initial-plan-retry.ts";
import { defaultRetryPlanApi, retryPlanForRun } from "../../lib/run-retry.ts";
import type { RevisionPlanAttemptStore } from "../../lib/revision-plan-attempt.ts";
import {
  stateVersionReadinessAfterApply,
  type StateVersionReadiness,
} from "../../lib/capsules-ui.ts";
import {
  appendAppHandoff,
  createAppHandoffConnectHref,
  appHandoffFromSearch,
  appHandoffProductLabel,
} from "../../lib/app-handoff.ts";
import {
  diagnosticSeverityLabel,
  operationLabel,
  policyStatusLabel,
  policyTone,
  runStatusLabel,
  runTone,
} from "../../lib/labels.ts";
import { clearCapsuleListCache } from "../../lib/capsule-list.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import { runFailureHint, runApplyRequiresRecovery } from "../../lib/run-errors.ts";
import { clearInstallConfigListCache } from "../../lib/install-config-list.ts";
import { installReturnPathFromPrefill } from "../../lib/install-return-context.ts";
import { listAuthorizedUiSurfaces } from "../../lib/ui-surface-interfaces.ts";
import {
  formatDateTime,
  formatEpochDateTime,
  locale,
  setDocumentTitle,
  t,
} from "../../i18n/index.ts";
import {
  Badge,
  Button,
  Card,
  CardHeader,
  EmptyState,
  KVList,
  type KVItem,
  PageHeader,
  Skeleton,
  StatusBadge,
  type Tone,
} from "../../components/ui/index.ts";
import CostSummary from "../../components/run/CostSummary.tsx";
import PlanResourceList from "../../components/run/PlanResourceList.tsx";
import PolicyReasonList from "../../components/run/PolicyReasonList.tsx";
import { appPageHref } from "../../lib/app-links.ts";
import AppPhoneSection from "../app/AppPhoneSection.tsx";
import { fetchFailedMessage } from "../../lib/error-copy.ts";
import { recoverApplyRun } from "../../lib/apply-run-recovery.ts";
import {
  createLastGoodValue,
  readyOrUndefined,
} from "../../lib/resource-read.ts";

const APPLY_REQUEST_TIMEOUT_MS = 45_000;
const REVIEW_STATE_READ_TIMEOUT_MS = 5_000;
const COMPLETED_RUN_UI_SURFACE_READ_TIMEOUT_MS = 30_000;
const RELEASE_ACTIVATION_POLL_MS = 3_000;
/** Newest-slice size of the Workspace Run ledger fetched to decide whether a
 * succeeded review run's deploy approval was already consumed by a later
 * apply (matches the run history's first page). */

export default function RunView() {
  return <Page>{(session) => <Inner session={session()} />}</Page>;
}

function isSucceededApplyRun(run: Run | undefined): boolean {
  return run?.status === "succeeded" && (run.type === "apply" || run.type === "destroy_apply");
}

/** True when the Run read explicitly reports a missing Run. */
function isRunNotFound(error: unknown): boolean {
  return error instanceof ControlApiError && error.status === 404;
}

function isRunReadDenied(error: unknown): boolean {
  return error instanceof ControlApiError &&
    (error.status === 401 || error.status === 403);
}

function isRunReadUnavailable(error: unknown): boolean {
  return isRunReadDenied(error) || isRunNotFound(error);
}

function diagnosticDisplayText(value: string | undefined): string | undefined {
  if (!value) return undefined;
  const redacted = redactString(value);
  return redacted.length > 4_000 ? `${redacted.slice(0, 4_000)}...` : redacted;
}

const CORE_PLAN_TIMING_FIELDS = [
  "preClaimPreparationMs",
  "claimMs",
  "resolveRunEnvironmentMs",
  "providerBindingResolutionMs",
  "credentialMintMs",
  "brokerBindingResolutionMs",
  "brokerPrePolicyMs",
  "brokerRuntimeInputsMs",
  "vaultMintMs",
  "credentialValidationMs",
  "postMintPolicyAuditMs",
  "dispatchPreparationMs",
  "renewalOutsideRunnerMs",
  "runnerPlanMs",
] as const;

function corePlanTimingDetail(diagnostic: RunDiagnostic): string | undefined {
  if (diagnostic.code !== "core_plan_elapsed_timings" || diagnostic.severity !== "info" ||
    diagnostic.message !== "core Plan elapsed timings (ms)" || !diagnostic.detail ||
    diagnostic.detail.length > 4_000) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(diagnostic.detail);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== "object" || Object.keys(parsed).length !== CORE_PLAN_TIMING_FIELDS.length) {
    return undefined;
  }
  // Rebuild the documented, numeric-only projection. All other details use
  // ordinary diagnostic redaction, including malformed timings.
  const fields = parsed as Record<string, unknown>;
  const durations: Record<string, number> = {};
  for (const key of CORE_PLAN_TIMING_FIELDS) {
    const duration = fields[key];
    if (typeof duration !== "number" || !Number.isFinite(duration) || duration < 0) return undefined;
    durations[key] = duration;
  }
  return JSON.stringify(durations);
}

type AccessIssueKind =
  | "connection_verification"
  | "connection_setup"
  | "connection_changed"
  | "credential_service";

function accessIssueFromErrorCode(
  errorCode: string | undefined,
): AccessIssueKind | undefined {
  switch (errorCode) {
    case "provider_connection_not_ready":
      return "connection_verification";
    case "provider_connection_setup_required":
      return "connection_setup";
    case "provider_connection_changed":
      return "connection_changed";
    case "credential_service_unavailable":
      return "credential_service";
    default:
      return undefined;
  }
}

function accessIssueForRun(
  run: Run,
  diagnostics: readonly RunDiagnostic[],
): AccessIssueKind | undefined {
  const codeIssue = accessIssueFromErrorCode(run.errorCode);
  if (codeIssue) return codeIssue;
  for (const diagnostic of diagnostics) {
    const issue = accessIssueFromErrorCode(diagnostic.code);
    if (issue) return issue;
  }
  return undefined;
}

function accessIssueSummary(issue: AccessIssueKind): {
  readonly text: string;
  readonly sub: string;
} {
  switch (issue) {
    case "connection_verification":
      return {
        text: t("run.summary.connectionVerificationRequired"),
        sub: t("run.summary.connectionVerificationHint"),
      };
    case "connection_setup":
      return {
        text: t("run.summary.connectionSetupRequired"),
        sub: t("run.summary.connectionSetupHint"),
      };
    case "connection_changed":
      return {
        text: t("run.summary.connectionChanged"),
        sub: t("run.summary.connectionChangedHint"),
      };
    case "credential_service":
      return {
        text: t("run.summary.credentialServiceIssue"),
        sub: t("run.summary.credentialServiceHint"),
      };
  }
}

function accessIssueDiagnostic(issue: AccessIssueKind): {
  readonly title: string;
  readonly short: string;
  readonly detail: string;
} {
  switch (issue) {
    case "connection_verification":
      return {
        title: t("run.diagnostics.connectionVerificationRequired"),
        short: t("run.diagnostics.connectionVerificationShort"),
        detail: t("run.diagnostics.connectionVerificationDetail"),
      };
    case "connection_setup":
      return {
        title: t("run.diagnostics.connectionSetupRequired"),
        short: t("run.diagnostics.connectionSetupShort"),
        detail: t("run.diagnostics.connectionSetupDetail"),
      };
    case "connection_changed":
      return {
        title: t("run.diagnostics.connectionChanged"),
        short: t("run.diagnostics.connectionChangedShort"),
        detail: t("run.diagnostics.connectionChangedDetail"),
      };
    case "credential_service":
      return {
        title: t("run.diagnostics.credentialServiceIssue"),
        short: t("run.diagnostics.credentialServiceShort"),
        detail: t("run.diagnostics.credentialServiceDetail"),
      };
  }
}

function DiagnosticPre(props: { readonly text: string }) {
  const [copied, setCopied] = createSignal(false);
  let disposed = false;
  let resetTimer: ReturnType<typeof setTimeout> | undefined;
  onCleanup(() => {
    disposed = true;
    if (resetTimer !== undefined) clearTimeout(resetTimer);
  });
  const copy = async () => {
    if (typeof navigator === "undefined" || !navigator.clipboard) return;
    try {
      await navigator.clipboard.writeText(props.text);
      if (disposed) return;
      setCopied(true);
      if (resetTimer !== undefined) clearTimeout(resetTimer);
      resetTimer = setTimeout(() => {
        if (!disposed) setCopied(false);
      }, 2_000);
    } catch {
      // Clipboard may be unavailable in restricted contexts; leave text selectable.
    }
  };
  return (
    <div class="wa-pre-block">
      <div class="wa-pre-bar">
        <button
          type="button"
          class="wa-pre-copy"
          onClick={() => void copy()}
        >
          <Show when={copied()} fallback={<Copy size={14} aria-hidden="true" />}>
            <Check size={14} aria-hidden="true" />
          </Show>
          <span>
            {copied() ? t("account.apiKeys.copied") : t("account.apiKeys.copy")}
          </span>
        </button>
        <span class="sr-only" aria-live="polite">
          {copied() ? t("account.apiKeys.copied") : ""}
        </span>
      </div>
      <pre class="wa-pre">{props.text}</pre>
    </div>
  );
}

function DiagnosticRow(props: { diagnostic: RunDiagnostic }) {
  const accessIssue = () => accessIssueFromErrorCode(props.diagnostic.code);
  const message = () =>
    accessIssue()
      ? accessIssueDiagnostic(accessIssue()!).short
      : (diagnosticDisplayText(props.diagnostic.message) ?? "diagnostic");
  const detail = () =>
    accessIssue()
      ? accessIssueDiagnostic(accessIssue()!).detail
      : corePlanTimingDetail(props.diagnostic) ?? diagnosticDisplayText(props.diagnostic.detail);
  // A raw (code-less) runner error keeps its own newlines — the .wa-diag-msg
  // span flattens them into flowing prose. Render multi-line raw text in a
  // <pre> (THEME's .wa-pre applies white-space: pre-wrap). Classified issues
  // stay a tidy one-line span. Provider-connection causes are selected only by
  // the diagnostic's stable code and receive friendly copy above.
  const rawMultilineMessage = () =>
    !accessIssue() && /\n/u.test(message());
  return (
    <li class={`wa-diag wa-diag-${props.diagnostic.severity}`}>
      <span class="wa-diag-sev">
        {diagnosticSeverityLabel(props.diagnostic.severity)}
      </span>
      <Show
        when={rawMultilineMessage()}
        fallback={<span class="wa-diag-msg">{message()}</span>}
      >
        <DiagnosticPre text={message()} />
      </Show>
      <Show when={detail()}>
        {(text) => <DiagnosticPre text={text()} />}
      </Show>
    </li>
  );
}

function AuditEventRow(props: { event: RunAuditEvent }) {
  const eventType = () =>
    String(
      props.event.type ?? props.event.action ?? props.event.message ?? "event",
    );
  const at = () => {
    const raw = props.event.at ?? props.event.createdAt;
    if (typeof raw === "number") return formatEpochDateTime(raw);
    if (typeof raw === "string") return formatDateTime(raw);
    return "";
  };
  const detail = () => {
    const raw = props.event.detail ?? props.event.data ?? props.event.metadata;
    if (raw === undefined) return "";
    try {
      return JSON.stringify(raw, null, 2);
    } catch {
      return String(raw);
    }
  };

  return (
    <li class="wa-audit-row">
      <div class="wa-audit-head">
        <code>{eventType()}</code>
        <Show when={at()}>
          {(value) => <span class="muted">{value()}</span>}
        </Show>
      </div>
      <Show when={detail()}>
        {(value) => (
          <details class="wb-inline-details">
            <summary>{t("run.audit.detail")}</summary>
            <pre class="wa-pre">{value()}</pre>
          </details>
        )}
      </Show>
    </li>
  );
}

function NameList(props: { readonly names: readonly string[] }) {
  return (
    <ul class="wa-list">
      <For each={props.names}>
        {(n) => (
          <li>
            <code>{n}</code>
          </li>
        )}
      </For>
    </ul>
  );
}

interface ProviderResolutionRow {
  readonly provider: string;
  readonly connectionId?: string;
  readonly connectionName?: string;
  readonly status: ProviderResolution["status"];
  readonly blockedReason?: string;
}

function providerRequirementLabel(resolution: ProviderResolution): string {
  const requirement = resolution.requirement;
  const provider =
    requirement.providerSource || requirement.providerName || "provider";
  return requirement.alias ? `${provider}.${requirement.alias}` : provider;
}

function providerResolutionStatusLabel(
  status: ProviderResolution["status"],
): string {
  switch (status) {
    case "resolved_provider_connection":
      return t("run.connections.statusResolved");
    case "blocked_missing_connection":
      return t("run.connections.statusMissing");
    case "blocked_policy":
      return t("run.connections.statusBlocked");
  }
}

function providerResolutionTone(status: ProviderResolution["status"]): Tone {
  switch (status) {
    case "resolved_provider_connection":
      return "ok";
    case "blocked_missing_connection":
      return "warn";
    case "blocked_policy":
      return "danger";
  }
}

function providerDisplayName(provider: string): string {
  return readableProviderSourceLabel(provider);
}

function providerResolutionNeedsAttention(row: ProviderResolutionRow): boolean {
  return row.status !== "resolved_provider_connection";
}

function providerConnectionName(
  connectionId: string | undefined,
  connectionsById: ReadonlyMap<string, ProviderConnection>,
): string | undefined {
  if (!connectionId) return undefined;
  const connection = connectionsById.get(connectionId);
  return connection
    ? providerConnectionDisplayName(connection) ||
        providerDisplayName(connection.providerSource)
    : undefined;
}

function providerResolutionRows(
  run: Run | undefined,
  connectionsById: ReadonlyMap<string, ProviderConnection>,
): readonly ProviderResolutionRow[] {
  return (run?.providerResolutions ?? []).map((resolution) => {
    const evidence = resolution.evidence;
    const connectionId =
      resolution.connectionId ??
      (evidence.kind === "provider_connection"
        ? evidence.connectionId
        : undefined);
    const connection = connectionId
      ? connectionsById.get(connectionId)
      : undefined;
    return {
      provider: providerRequirementLabel(resolution),
      connectionId,
      connectionName: providerConnectionName(connectionId, connectionsById),
      status: resolution.status,
      blockedReason:
        resolution.blockedReason ??
        (evidence.kind === "blocked" ? evidence.reason : undefined),
    };
  });
}

function ProviderResolutionTable(props: {
  readonly rows: readonly ProviderResolutionRow[];
}) {
  return (
    <div class="wa-provider-resolution-list">
      <For each={props.rows}>
        {(row) => (
          <div class="wa-provider-resolution-row">
            <div>
              <span class="wa-provider-resolution-label">
                {t("run.connections.provider")}
              </span>
              <span>{providerDisplayName(row.provider)}</span>
            </div>
            <div>
              <span class="wa-provider-resolution-label">
                {t("run.connections.connection")}
              </span>
              <span>{row.connectionName ?? "—"}</span>
            </div>
            <div>
              <span class="wa-provider-resolution-label">
                {t("run.connections.status")}
              </span>
              <Badge tone={providerResolutionTone(row.status)}>
                {providerResolutionStatusLabel(row.status)}
              </Badge>
              <Show when={row.blockedReason}>
                {(reason) => <p class="muted">{reason()}</p>}
              </Show>
            </div>
          </div>
        )}
      </For>
    </div>
  );
}

function Inner(props: { readonly session: SessionRecord }) {
  const params = useParams();
  const navigate = useNavigate();
  const runId = createMemo(() => {
    const segment = params.id ?? "";
    try {
      return decodeURIComponent(segment);
    } catch {
      // Preserve malformed segments for the existing not-found read path.
      return segment;
    }
  });
  let disposed = false;
  let runEpoch = 0;
  const revisionRetryAttempts: RevisionPlanAttemptStore = new Map();
  const rollbackAttemptKeys = new Map<string, string>();
  const retryApi = defaultRetryPlanApi(revisionRetryAttempts, rollbackAttemptKeys, () => [
    props.session.subject,
    props.session.primaryAccountId ?? props.session.subject,
    runId(),
  ]);
  let applyReadController: AbortController | undefined;
  onCleanup(() => {
    disposed = true;
    applyReadController?.abort();
  });
  const appHandoff = appHandoffFromSearch(
    typeof location === "undefined" ? "" : location.search,
  );
  const readScope = createMemo(() => ({ id: runId() }));
  const readOptions = (scope = readScope()) => {
    const isCurrentSession = currentSessionCheck();
    return { isCurrent: () => !disposed && readScope() === scope && isCurrentSession() };
  };
  const [run, { refetch: refetchRun, mutate: mutateRun }] = createResource<Run, ReturnType<typeof readScope>>(
    readScope,
    (scope, { refetching }) => getRun(scope.id, {
      ...readOptions(scope), reuseRecentSharedAuthProbe: !refetching,
    }),
  );
  // Keep the last good Run through a transport failure. A definitive refusal
  // or missing record retires the view and its actions.
  const runLatest = createLastGoodValue(
    run,
    (r) => r.id === runId(),
    (error) => !isRunReadUnavailable(error),
  );
  const [logs, { refetch: refetchLogs }] = createResource<
    { scope: ReturnType<typeof readScope>; logs: RunLogs },
    ReturnType<typeof readScope>
  >(
    readScope,
    async (scope, { refetching }) => ({
      scope,
      logs: await getRunLogs(scope.id, {
        ...readOptions(scope), reuseRecentSharedAuthProbe: !refetching,
      }),
    }),
  );
  // Logs are supporting detail. Read .latest in an effect so a slow initial
  // log request never suspends the Run screen itself.
  const [logsSnapshot, setLogsSnapshot] = createSignal<{
    scope: ReturnType<typeof readScope>;
    logs: RunLogs;
  }>();
  createEffect(() => {
    if (logs.error) return;
    const value = logs.latest;
    if (value?.scope === readScope()) setLogsSnapshot(value);
  });
  const logData = () => {
    const value = logsSnapshot();
    return value?.scope === readScope() ? value.logs : undefined;
  };
  // A failed cost read is unavailable and is never treated as free.
  const [cost, { refetch: refetchCost }] = createResource(readScope, async (scope) => ({
    scope, read: await readRunCost(() => getRunCostInfo(scope.id, readOptions(scope))),
  }));
  const costRead = () => {
    const value = readyOrUndefined(cost);
    return value?.scope === readScope() ? value.read : undefined;
  };
  const costBlocked = () => {
    const read = costRead();
    return read?.status === "loaded" && read.cost.blocked;
  };
  const canApplyWithCost = () => costRead() !== undefined && !costBlocked();
  const providerConnectionRequest = createMemo(() => {
    const current = runLatest();
    const referencedConnectionIds = providerConnectionIdsFromResolutions(
      current?.providerResolutions,
    );
    const workspaceId =
      referencedConnectionIds.length > 0 ? (current?.workspaceId ?? "") : "";
    // Keep the resource key stable across ordinary Run polling when the
    // referenced ids have not changed. The empty JSON request is deliberately
    // truthy: Solid must invoke the fetcher on an ids -> zero transition so it
    // can abort the previous read, while the helper performs no network reads.
    // JSON preserves exact id boundaries — no provider/name/source inference or
    // delimiter ambiguity.
    return JSON.stringify({
      workspaceId,
      referencedConnectionIds,
    });
  });
  const providerConnectionRequestLoader =
    createRunProviderConnectionRequestLoader({
      releaseOwned: listReleaseOwnedProviderConnectionsWithSignal,
      workspace: listProviderConnectionsWithSignal,
    });
  onCleanup(() => providerConnectionRequestLoader.abort());
  const [providerConnectionsForRun, { refetch: refetchProviderConnections }] =
    createResource<readonly ProviderConnection[], string>(
      providerConnectionRequest,
      (request: string) => {
        const parsed = JSON.parse(request) as {
          readonly workspaceId: string;
          readonly referencedConnectionIds: readonly string[];
        };
        return providerConnectionRequestLoader.load(
          parsed.workspaceId,
          parsed.referencedConnectionIds,
        );
      },
    );
  // Activity feeds post-apply readiness, so fetch it only for a succeeded
  // apply/destroy-apply run, then poll only while release activation remains
  // unsettled. Runtime launch URLs are read separately from Interface.
  const [activity, { refetch: refetchActivity }] = createResource<
    Awaited<ReturnType<typeof listCapsuleActivity>>, string
  >(
    () => {
      const r = runLatest();
      if (!r?.capsuleId) return null;
      return isSucceededApplyRun(r) ? r.capsuleId : null;
    },
    (id, { refetching }) => listCapsuleActivity(id, 100, {
      ...readOptions(), reuseRecentSharedAuthProbe: !refetching,
    }),
  );
  // The owning app, for the plain-language summary sentence + back link.
  const capsuleId = createMemo(() => runLatest()?.capsuleId ?? null);
  const completedAppActionId = () => isSucceededApplyRun(runLatest()) ? capsuleId() : undefined;
  const [capsule, { refetch: refetchCapsule }] = createResource(
    () => {
      const id = capsuleId();
      return id ? { id, scope: readScope() } : null;
    },
    async ({ id, scope }) => ({
      scope,
      value: await getCapsule(id, {
        ...readOptions(scope),
        // A Plan also uses this read to check the base state before approval.
        reuseRecentSharedAuthProbe: isSucceededApplyRun(runLatest()),
        cache: "no-store", signal: AbortSignal.timeout(REVIEW_STATE_READ_TIMEOUT_MS),
      }),
    }),
  );
  const capsuleLatest = () => {
    const current = readyOrUndefined(capsule);
    return current?.scope === readScope() && current.value.id === capsuleId() ? current.value : undefined;
  };
  const reviewState = (r: Run): "ready" | "checking" | "unavailable" | "changed" => {
    const guard = r.applyExpected;
    if (r.type !== "plan" || !r.capsuleId || guard?.planId !== r.id ||
      guard.capsuleId !== r.capsuleId || guard.currentStateVersionId === undefined) return "ready";
    if (capsule.loading) return "checking";
    const current = capsuleLatest();
    if (!current || !r.workspaceId || current.workspaceId !== r.workspaceId) return "unavailable";
    return (current.currentStateVersionId ?? null) === guard.currentStateVersionId ? "ready" : "changed";
  };
  const canApproveCurrentRun = (r: Run | undefined): boolean =>
    r !== undefined && canApproveRun(r) && reviewState(r) === "ready";
  const appName = () => {
    const app = capsuleLatest();
    if (!app || app.workspaceId !== runLatest()?.workspaceId) return undefined;
    const name = app.displayName?.[locale()];
    return typeof name === "string" && name.trim() ? name : app.name;
  };
  const canRestartFailedInitialPlan = createMemo(() => {
    const r = runLatest();
    const currentCapsule = capsuleLatest();
    return Boolean(
      r &&
        currentCapsule &&
        r.type === "plan" &&
        isTerminalRunStatus(r.status) &&
        r.status !== "succeeded" &&
        currentCapsule.id === r.capsuleId &&
        currentCapsule.currentStateGeneration === 0 &&
        !currentCapsule.currentStateVersionId &&
        currentCapsule.sourceId,
    );
  });
  const ordinaryRetryAllowed = createMemo(() => {
    const r = runLatest();
    if (runApplyRequiresRecovery(r)) return false;
    if (
      !r ||
      r.type !== "plan" ||
      !isTerminalRunStatus(r.status) ||
      r.status === "succeeded"
    ) {
      return true;
    }
    // Retrying the same reviewed source and explicitly restarting from latest
    // source are separate choices. A runner/credential repair does not require
    // abandoning the retained first install. Wait for its authoritative read.
    if (capsule.error) return false;
    if (capsuleLatest()?.id !== r.capsuleId) return false;
    return Boolean(
      initialPlanRetryReport(r, capsuleLatest()) ||
        ((r.baseStateGeneration ?? 0) > 0 &&
          (capsuleLatest()?.currentStateGeneration ?? 0) > 0),
    );
  });
  const appliedRunStateVersionKey = createMemo(() => {
    const r = runLatest();
    const id = capsuleId();
    if (!id || !r || r.type !== "apply" || r.status !== "succeeded") {
      return undefined;
    }
    return `${id}:${r.id}`;
  });
  const [stateVersions, { refetch: refetchStateVersions }] = createResource<
    Awaited<ReturnType<typeof listStateVersions>>, string
  >(
    appliedRunStateVersionKey,
    async (key, { refetching }) => {
      const [id] = key.split(":");
      return await listStateVersions(id, { ...readOptions(), reuseRecentSharedAuthProbe: !refetching });
    },
  );
  const completedRunStateVersion = createMemo(() => {
    const r = runLatest();
    if (!r || r.type !== "apply" || r.status !== "succeeded") {
      return undefined;
    }
    // Use a settled read; Solid can retain the previous value while reloading.
    return readyOrUndefined(stateVersions)?.find((row) =>
      row.createdByRunId === r.id && row.capsuleId === r.capsuleId && row.workspaceId === r.workspaceId,
    );
  });
  const completedRunReadiness = createMemo((): StateVersionReadiness | "historical" => {
    const r = runLatest();
    if (!r || r.type !== "apply" || r.status !== "succeeded") {
      return "settling";
    }
    if (capsule.loading) return "settling";
    const app = capsuleLatest();
    if (!app || app.workspaceId !== r.workspaceId) return "unavailable";
    const version = completedRunStateVersion();
    if (app.status === "destroyed" || (version && app.currentStateGeneration > version.generation)) {
      return "historical";
    }
    if (stateVersions.loading || activity.loading) {
      return "settling";
    }
    if (stateVersions.error || activity.error) {
      return "unavailable";
    }
    // Older Capsule projections can omit the StateVersion id. In either
    // case the current generation must match the one committed by this Run.
    if (version && (app.currentStateGeneration !== version.generation ||
      (app.currentStateVersionId !== undefined && app.currentStateVersionId !== version.id))) {
      return "unavailable";
    }
    return stateVersionReadinessAfterApply(
      version,
      activity.latest ?? [],
      capsuleId() ?? undefined,
    );
  });
  type CompletedRunUiSurfaceScope = { workspaceId: string; capsuleId: string; runId: string };
  const completedRunUiSurfaceKey = createMemo<CompletedRunUiSurfaceScope | undefined>((previous) => {
    const r = runLatest();
    const id = capsuleId();
    if (
      !r ||
      !id ||
      r.type !== "apply" ||
      r.status !== "succeeded" ||
      completedRunReadiness() !== "ready"
    ) {
      return undefined;
    }
    // A fresh Run response for the same ready Apply leaves its launcher read in place.
    if (previous?.runId === r.id && previous.capsuleId === id && previous.workspaceId === r.workspaceId) {
      return previous;
    }
    return { workspaceId: r.workspaceId, capsuleId: id, runId: r.id };
  });
  const [completedRunUiSurfaces, { refetch: refetchCompletedRunUiSurfaces }] = createResource<{
    scope: CompletedRunUiSurfaceScope;
    surfaces: Awaited<ReturnType<typeof listAuthorizedUiSurfaces>>;
    incomplete: boolean;
  }, CompletedRunUiSurfaceScope>(
    completedRunUiSurfaceKey,
    async (scope, { refetching }) => {
      const { workspaceId, capsuleId: id } = scope;
      const owner = readOptions();
      const controller = new AbortController();
      // Bound auth, the Interface request, and its body with one deadline.
      const deadline = setTimeout(() => controller.abort(), COMPLETED_RUN_UI_SURFACE_READ_TIMEOUT_MS);
      let incomplete = false;
      try {
        const surfaces = await listAuthorizedUiSurfaces(workspaceId || undefined, {
          capsuleId: id,
          signal: controller.signal,
          isCurrent: () => owner.isCurrent() && completedRunUiSurfaceKey() === scope,
          reuseRecentSharedAuthProbe: !refetching,
          onIncomplete: () => { incomplete = true; },
        });
        return { scope, surfaces, incomplete };
      } finally {
        clearTimeout(deadline);
      }
    },
  );
  const completedRunUiSurfaceRead = createMemo(() => {
    const scope = completedRunUiSurfaceKey();
    if (!scope || completedRunUiSurfaces.error) return undefined;
    // Reading .latest during the first load would suspend the whole Run view.
    const state = completedRunUiSurfaces.state;
    if (state !== "ready" && state !== "refreshing") return undefined;
    const value = completedRunUiSurfaces.latest;
    if (value?.scope !== scope) return undefined;
    return value;
  });
  const completedRunLaunchUrl = createMemo(() => {
    // Runtime launch surfaces are Interface-owned. StateVersion history,
    // OpenTofu Outputs, Store metadata, and release activation responses do
    // not carry or infer a launch URL. Any malformed/unbound Interface read
    // fails closed to the service-detail action below.
    if (completedRunUiSurfaces.error) return undefined;
    return completedRunUiSurfaceRead()?.surfaces[0]?.url;
  });

  const clearWorkspaceProjectionCaches = (
    workspaceId: string | undefined,
  ): void => {
    if (!workspaceId) return;
    clearCapsuleListCache(workspaceId);
    clearInstallConfigListCache(workspaceId);
  };

  createEffect(() => {
    const r = runLatest();
    const titleKey =
      r?.type === "apply" || r?.type === "destroy_apply"
        ? "run.title.apply"
        : r?.type === "destroy_plan"
          ? "run.title.destroy"
          : r?.type === "plan"
            ? "run.title.plan"
            : "run.title.other";
    const baseTitle = t(titleKey as Parameters<typeof t>[0]);
    const name = appName();
    const status = r ? runStatusLabel(r.status) : undefined;
    const parts = [name, baseTitle, status].filter(Boolean);
    setDocumentTitle(parts.length > 0 ? parts.join(" · ") : baseTitle);
  });

  const [lastLauncherCacheClearKey, setLastLauncherCacheClearKey] =
    createSignal<string | undefined>();
  createEffect(() => {
    const r = runLatest();
    if (!r || !isTerminalRunStatus(r.status)) return;
    if (r.type !== "apply" && r.type !== "destroy_apply") {
      return;
    }
    const key = `${r.id}:${r.status}:${r.workspaceId}`;
    if (lastLauncherCacheClearKey() === key) return;
    setLastLauncherCacheClearKey(key);
    clearWorkspaceProjectionCaches(r.workspaceId);
  });

  // Primary: subscribe after the first read establishes a current, live Run.
  // The 3s poll below stays as a fallback for when the stream can't connect.
  const [sseActive, setSseActive] = createSignal(false);
  const activeRunStreamScope = createMemo(() => {
    const current = runLatest();
    return current && !isTerminalRunStatus(current.status) ? readScope() : undefined;
  });
  createEffect(() => {
    const scope = activeRunStreamScope();
    if (!scope) return;
    const { isCurrent } = readOptions(scope);
    let closed = false;
    const stopStream = () => {
      if (closed) return;
      closed = true;
      setSseActive(false);
      close();
    };
    const close = openRunStream(scope.id, {
      onOpen: () => {
        if (!closed && isCurrent()) setSseActive(true);
      },
      onRun: (r) => {
        if (closed || !isCurrent() || r.id !== scope.id) return;
        mutateRun(r);
        // `mutate` does not clear a failed read's error, and the last-good
        // accessor ignores the value while it stands: re-read once so the
        // pushed status shows instead of freezing until the run ends.
        if (run.error) void refetchRun();
        void refetchLogs();
        if (isTerminalRunStatus(r.status)) stopStream();
      },
      onError: () => {
        if (!closed && isCurrent()) setSseActive(false);
      },
    });
    onCleanup(stopStream);
  });

  // Fallback poll while the run is non-terminal and the SSE stream is not
  // driving updates. Considerate: pauses on a hidden tab (and refetches on
  // return) and yields entirely to SSE when the stream is live.
  const [pageVisible, setPageVisible] = createSignal(
    typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  if (typeof document !== "undefined") {
    const onVisibility = () => {
      const visible = document.visibilityState !== "hidden";
      const returned = visible && !pageVisible();
      setPageVisible(visible);
      const current = runLatest();
      if (!returned || !current) return;
      // Returning to an open tab also rechecks access to a completed Run.
      void refetchRun();
      if (!isTerminalRunStatus(current.status)) void refetchLogs();
    };
    document.addEventListener("visibilitychange", onVisibility);
    onCleanup(() =>
      document.removeEventListener("visibilitychange", onVisibility),
    );
  }
  createEffect(() => {
    const current = runLatest();
    if (!current || isTerminalRunStatus(current.status)) return;
    if (!pageVisible() || sseActive()) return;
    // Tracks the load state, so every settled read re-arms the next poll. A
    // failed read leaves `runLatest()` on the same last-good object, which
    // alone would never re-run this effect and polling would silently stop.
    if (run.loading) return;
    const timer = setTimeout(() => {
      void refetchRun();
      void refetchLogs();
    }, 3000);
    onCleanup(() => clearTimeout(timer));
  });

  createEffect(() => {
    const current = runLatest();
    if (
      !current ||
      current.type !== "apply" ||
      current.status !== "succeeded" ||
      !pageVisible()
    ) {
      return;
    }
    const readiness = completedRunReadiness();
    if (readiness === "ready" || readiness === "activation_failed" || readiness === "historical") return;
    const timer = setTimeout(() => {
      void Promise.all([
        capsule.loading ? undefined : refetchCapsule(), refetchStateVersions(), refetchActivity(),
      ]);
    }, RELEASE_ACTIVATION_POLL_MS);
    onCleanup(() => clearTimeout(timer));
  });

  const inputs = createMemo(() =>
    inputNamesFromLogs(logData()?.auditEvents ?? []),
  );
  const changes = createMemo(() =>
    changesFromLogs(logData()?.auditEvents ?? []),
  );
  const planResources = createMemo(() => runLatest()?.planResources ?? []);
  const changeCounts = createMemo(() =>
    changeCountsForRun(runLatest(), logData()?.auditEvents ?? []),
  );
  // `run.summary` is optional on the wire — when the backend recorded neither
  // a summary nor log-parsable change items, changeCounts() is an all-zero
  // FALLBACK, not a fact. The destructive gate and the completed-run changes
  // card must both distinguish "0 changes" from "unknown".
  const changeCountsKnown = createMemo(() => {
    if (run.error) return false;
    return changeCountsKnownForRun(runLatest(), logData()?.auditEvents ?? []);
  });
  // A destroy plan that reports 削除0 is not a recorded fact — a removal
  // deletes resources by definition, so the backend simply did not record the
  // counts. Treat all-zero destroy counts as UNKNOWN so the honest 記録なし
  // shows instead of contradicting the destructive warning with 作成0/変更0/削除0.
  const changeCountsTrustworthy = createMemo(() => {
    if (!changeCountsKnown()) return false;
    const r = runLatest();
    if (
      (r?.type === "destroy_plan" || r?.type === "destroy_apply") &&
      changeCounts().delete === 0
    ) {
      return false;
    }
    return true;
  });
  const connections = createMemo(() =>
    connectionNamesFromLogs(logData()?.auditEvents ?? []),
  );
  const providerConnectionsById = createMemo(
    () =>
      // `.error` first: reading an errored resource throws, which would take the
      // whole run view (and, via the root boundary, the shell) down. A failed
      // connection list degrades to no name resolution, not a crash; the
      // explicit retry notice below keeps the failure visible.
      new Map(
        (providerConnectionsForRun.error
          ? []
          : (providerConnectionsForRun() ?? [])
        ).map((connection) => [connection.id, connection]),
      ),
  );
  const providerRows = createMemo(() =>
    providerResolutionRows(runLatest(), providerConnectionsById()),
  );
  const providerRowsNeedingAttention = createMemo(() =>
    providerRows().filter(providerResolutionNeedsAttention),
  );
  const diagnosticRows = createMemo(() => logData()?.diagnostics ?? []);
  const connectionVerificationRequired = createMemo(() => {
    const r = runLatest();
    return r ? accessIssueForRun(r, diagnosticRows()) !== undefined : false;
  });
  const runAccessIssue = createMemo(() => {
    const r = runLatest();
    return r ? accessIssueForRun(r, diagnosticRows()) : undefined;
  });
  const showDiagnosticsPanel = createMemo(
    () =>
      connectionVerificationRequired() ||
      diagnosticRows().length > 0 ||
      Boolean(logs.error) ||
      (logs.loading && runLatest()?.status === "failed"),
  );

  const [applied, setApplied] = createSignal(false);
  const [needsConfirm, setNeedsConfirm] = createSignal(false);
  const [stalePlanId, setStalePlanId] = createSignal<string>();
  const stalePlan = () => runId() === stalePlanId();
  type ApplyAttempt = { readonly plan: Run; readonly epoch: number };
  const [unconfirmedApply, setUnconfirmedApply] = createSignal<ApplyAttempt>();
  const [checkingApply, setCheckingApply] = createSignal(false);
  const ownsApply = ({ plan, epoch }: ApplyAttempt): boolean => {
    const current = runLatest();
    return !disposed && epoch === runEpoch && runId() === plan.id &&
      current?.id === plan.id && current.capsuleId === plan.capsuleId &&
      current.workspaceId === plan.workspaceId && current.type === plan.type;
  };
  const heldUninstallApp = (r: Run | undefined): string | undefined =>
    r?.type === "destroy_plan" && isUninstallReviewHeld([
      props.session.subject,
      props.session.primaryAccountId ?? props.session.subject,
      r.workspaceId,
      r.capsuleId,
      r.id,
    ]) ? r.capsuleId : undefined;

  const approve = createAction(async (attempt: ApplyAttempt) => {
    const current = runLatest();
    if (!ownsApply(attempt) || !canApproveCurrentRun(current) || heldUninstallApp(current)) return;
    try {
      const approved = await approveRun(attempt.plan, { isCurrent: () => ownsApply(attempt) });
      if (!ownsApply(attempt)) return;
      mutateRun(approved);
      await Promise.all([run.error ? refetchRun() : undefined, refetchLogs()]);
    } catch (cause) {
      if (ownsApply(attempt)) throw cause;
    }
  });
  const cancel = createAction(async (attempt: ApplyAttempt) => {
    const current = runLatest();
    if (!ownsApply(attempt) || !current || !canCancelRun(current)) return;
    const { isCurrent: ownsRead } = readOptions();
    const isCurrent = () => ownsRead() && ownsApply(attempt);
    try {
      const cancelled = await cancelRun(current, { isCurrent });
      if (!isCurrent()) return;
      mutateRun(cancelled);
      await Promise.all([run.loading || run.error ? refetchRun() : undefined, refetchLogs()]);
    } catch (cause) {
      if (isCurrent()) throw cause;
    }
  });

  // Whether this plan's deploy approval is still OPEN is not a run-local
  // fact: an apply / destroy_apply explicitly linked by planRunId consumes it
  // (the run history's semantics, shared via lib/run-approval.ts). Read the
  // exact Apply history whenever this run could await a
  // deploy — an already-applied plan opened from history must not present
  // 承認待ち + an active デプロイを実行 CTA again.
  const [siblingRuns, { refetch: refetchSiblingRuns }] = createResource(
    () => {
      if (run.error) return null;
      const r = runLatest();
      if (!r?.capsuleId || !isDeployApprovalCandidate(r)) return null;
      // Recheck the approval ledger for every fresh review, including a return to the tab.
      return [r.capsuleId, r.id, r.workspaceId, r.type, readScope()] as const;
    },
    ([capsuleId, id, workspaceId, type, scope]) =>
      listPlanApplyRunsWithDeadline({ capsuleId, id, workspaceId, type }, readOptions(scope)),
  );
  const isDeployableRun = (r: Run): boolean => {
    if (!isDeployApprovalCandidate(r) || applied() || unconfirmedApply() || stalePlan() || heldUninstallApp(r)) return false;
    if (reviewState(r) !== "ready") return false;
    // A failed or unfinished history read cannot prove approval is still open.
    if (siblingRuns.error || siblingRuns.loading) return false;
    const siblings = siblingRuns.latest;
    // Still loading: stay conservative — don't claim an open approval yet.
    if (siblings === undefined) return false;
    return awaitsDeployApproval(r, siblings);
  };
  // True once the sibling ledger POSITIVELY shows this plan's approval was
  // consumed by an explicitly linked apply attempt (never true while the
  // ledger read is still loading or failed) — drives the settled "already
  // deployed" summary line instead of a contradictory "ready to deploy" with
  // no button.
  const deployApprovalConsumed = (r: Run): boolean => {
    if (!isDeployApprovalCandidate(r) || applied()) return false;
    if (siblingRuns.error || siblingRuns.loading) return false;
    const siblings = siblingRuns.latest;
    if (siblings === undefined) return false;
    return !awaitsDeployApproval(r, siblings);
  };
  const applyRunHref = (id: string): string => {
    const path = `/runs/${encodeURIComponent(id)}`;
    return appendAppHandoff(path, appHandoff) ?? path;
  };
  const linkedApplyHref = (plan: Run): string | undefined => {
    if (!deployApprovalConsumed(plan) || unconfirmedApply()) return;
    const siblings = readyOrUndefined(siblingRuns);
    const linked = siblings?.length === 1 ? siblings[0] : undefined;
    if (!linked || !matchesReviewedApplyRun(plan, linked) || !/^[A-Za-z0-9_-]+$/u.test(linked.id)) return;
    return applyRunHref(linked.id);
  };
  // The sibling ledger or the reviewed base state is still being checked:
  // isDeployableRun stays conservatively false until it resolves, so the deploy
  // button is withheld — don't show a "ready to deploy" line during this
  // window (a settled 確認中 progress line instead of ready-copy-with-no-button).
  const deployApprovalResolving = (r: Run): boolean =>
    isDeployApprovalCandidate(r) &&
    !applied() &&
    !siblingRuns.error &&
    (siblingRuns.loading || siblingRuns.latest === undefined || reviewState(r) === "checking");
  // A succeeded review run whose policy did NOT pass: it never becomes
  // deployable, so it must still offer a way forward (re-plan) instead of
  // dead-ending on the "blocked" line.
  const isPolicyBlockedReview = (r: Run): boolean =>
    isReviewRun(r) && r.status === "succeeded" && r.policyStatus !== "pass";
  // Header badge status: a succeeded review run still awaiting its deploy is
  // already approved/passed — the remaining step is EXECUTION, so present
  // 実行待ち (ready to run), not 承認待ち (which reads as "still needs approval"
  // and mislabels the destructive-execute stage). Reuses the deploy-CTA
  // condition so the list and detail can never disagree.
  const displayStatus = (r: Run): Run["status"] | "ready_to_deploy" =>
    isDeployableRun(r) ? "ready_to_deploy" : r.status;
  // Deploy/destructive CTAs read the change counts; before the logs land those
  // counts are an all-zero fallback, so requiresDestructiveConfirmation would
  // briefly flip the plain "デプロイ" button to the destructive gate. Hold both
  // as a skeleton until the counts are trustworthy (backend summary, or the
  // log fetch has settled).
  const deployCtaReady = (r: Run): boolean =>
    runHasChangeSummary(r) || !logs.loading;
  // Fail-closed: when the counts are unknowable (no backend summary, nothing
  // parsed from the logs) a plan with deletes would read as 0 — require the
  // explicit destructive confirmation instead of silently applying.
  const requiresDestructiveConfirmation = (r: Run): boolean =>
    isDeployableRun(r) &&
    (needsConfirm() ||
      r.type === "destroy_plan" ||
      r.requiresApproval === true ||
      changeCounts().delete > 0 ||
      !changeCountsKnown());

  const recoverApply = async (attempt: ApplyAttempt): Promise<Run | undefined> => {
    if (!ownsApply(attempt) || unconfirmedApply() !== attempt) return;
    const controller = new AbortController();
    applyReadController?.abort();
    applyReadController = controller;
    setCheckingApply(true);
    try {
      return await recoverApplyRun(attempt.plan, {
        signal: controller.signal,
        isCurrent: () => ownsApply(attempt) && unconfirmedApply() === attempt,
      });
    } finally {
      if (applyReadController === controller) {
        applyReadController = undefined;
        if (ownsApply(attempt)) setCheckingApply(false);
      }
    }
  };
  const finishApply = async (envelope: unknown, attempt: ApplyAttempt) => {
    if (!ownsApply(attempt)) return;
    setUnconfirmedApply(undefined);
    setNeedsConfirm(false);
    setApplied(true);
    clearWorkspaceProjectionCaches(attempt.plan.workspaceId);
    const applyRunId = extractRunId(envelope);
    if (applyRunId && applyRunId !== attempt.plan.id) {
      navigate(applyRunHref(applyRunId));
      return;
    }
    await Promise.all([refetchRun(), refetchLogs()]);
  };
  const recheckApply = createAction(async () => {
    const attempt = unconfirmedApply();
    if (!attempt) return;
    const recovered = await recoverApply(attempt);
    if (recovered) await finishApply({ run: recovered }, attempt);
  });
  const deploy = createAction(async (confirmedReview?: boolean) => {
    let envelope: unknown;
    const currentRun = runLatest();
    if (!currentRun || currentRun.id !== runId() || !currentRun.capsuleId ||
      !currentRun.workspaceId || !isReviewRun(currentRun) || unconfirmedApply() || stalePlan() || heldUninstallApp(currentRun)) return;
    if (reviewState(currentRun) !== "ready" || !canApplyWithCost()) return;
    const attempt = { plan: currentRun, epoch: runEpoch };
    if (
      currentRun &&
      requiresDestructiveConfirmation(currentRun) &&
      confirmedReview !== true
    ) {
      setNeedsConfirm(true);
      return;
    }
    try {
      envelope = await createApplyRun(currentRun, {
        timeoutMs: APPLY_REQUEST_TIMEOUT_MS,
        isCurrent: () => ownsApply(attempt),
      });
    } catch (error) {
      if (!ownsApply(attempt)) return;
      if (currentRun.type === "plan" && error instanceof ControlApiError && error.isApplyStateConflict) {
        setNeedsConfirm(false);
        setStalePlanId(currentRun.id);
      }
      if (!(error instanceof ControlApiIndeterminateError) || error.operation !== "apply") throw error;
      setUnconfirmedApply(attempt);
      const recovered = await recoverApply(attempt);
      if (!ownsApply(attempt)) return;
      if (!recovered) throw error;
      envelope = { run: recovered };
    }
    await finishApply(envelope, attempt);
  });

  const { confirm } = useConfirmDialog();
  const [restartConfirmation, setRestartConfirmation] = createSignal<{
    readonly controller: AbortController;
    readonly isCurrent: () => boolean;
  }>();
  createEffect(() => {
    const pending = restartConfirmation();
    if (pending && !pending.isCurrent()) pending.controller.abort();
  });
  onCleanup(() => restartConfirmation()?.controller.abort());
  let pendingRestart: {
    readonly path: string;
    readonly sourceId: string;
    readonly installConfigId: string;
    readonly isCurrent: () => boolean;
  } | undefined;

  const restartFailedInitialPlan = createAction(async () => {
    const currentRun = runLatest();
    const instId = currentRun?.capsuleId;
    if (
      !currentRun ||
      !instId ||
      currentRun.type !== "plan" ||
      !isTerminalRunStatus(currentRun.status) ||
      currentRun.status === "succeeded"
    ) {
      throw new Error(t("run.restartLatestSourceUnavailable"));
    }

    const attempt = { plan: currentRun, epoch: runEpoch };
    const { subject, primaryAccountId } = props.session;
    const sessionIsCurrent = currentSessionCheck();
    const isCurrent = () => ownsApply(attempt) && sessionIsCurrent() &&
      props.session.subject === subject && props.session.primaryAccountId === primaryAccountId;
    if (!isCurrent()) return;

    try {
      // The old Run and immutable snapshot remain in history. The server
      // atomically checks that only the never-applied app is abandoned.
      const currentCapsule = await getCapsule(instId, { isCurrent, cache: "no-store" });
      if (!isCurrent()) return;
      if (
        currentCapsule.id !== instId ||
        currentCapsule.workspaceId !== currentRun.workspaceId ||
        currentCapsule.currentStateGeneration !== 0 ||
        currentCapsule.currentStateVersionId ||
        !currentCapsule.sourceId
      ) {
        throw new Error(t("run.restartLatestSourceUnavailable"));
      }
      // A completed abandonment can retire its source before the browser
      // receives the response. Retry with the prefill from this Run and session.
      let restartPath: string | undefined;
      if (currentCapsule.status === "destroyed" && pendingRestart?.isCurrent() &&
        pendingRestart.sourceId === currentCapsule.sourceId &&
        pendingRestart.installConfigId === currentCapsule.installConfigId) {
        restartPath = pendingRestart.path;
      } else {
        const [source, installConfig] = await Promise.all([
          getSource(currentCapsule.sourceId, { isCurrent }),
          getInstallConfig(currentCapsule.installConfigId, { isCurrent }),
        ]);
        if (!isCurrent()) return;
        restartPath = installReturnPathFromPrefill({
          git: source.url,
          sourcePath: source.defaultPath,
          ...(installConfig.modulePath ? { path: installConfig.modulePath } : {}),
          name: currentCapsule.name,
        });
      }
      if (!restartPath) {
        throw new Error(t("run.restartLatestSourceUnavailable"));
      }

      const pending = { controller: new AbortController(), isCurrent };
      setRestartConfirmation(pending);
      const accepted = await confirm({
        title: t("run.restartLatestSourceConfirm.title"),
        message: t("run.restartLatestSourceConfirm.message", { name: currentCapsule.name }),
        confirmText: t("run.restartLatestSource"),
        cancelText: t("common.cancel"),
        danger: true,
        signal: pending.controller.signal,
      });
      if (restartConfirmation() === pending) setRestartConfirmation(undefined);
      if (!accepted || !isCurrent()) return;

      // After a dropped response the server may report alreadyDeleted; the
      // destroyed projection is still required before navigation.
      pendingRestart = { path: restartPath, sourceId: currentCapsule.sourceId,
        installConfigId: currentCapsule.installConfigId, isCurrent };
      const abandoned = await abandonUnappliedCapsule({
        id: currentCapsule.id,
        workspaceId: currentCapsule.workspaceId,
      }, { isCurrent });
      if (!isCurrent()) return;
      if (!abandoned) {
        throw new Error(t("run.restartLatestSourceUnavailable"));
      }
      pendingRestart = undefined;
      clearWorkspaceProjectionCaches(currentCapsule.workspaceId);
      navigate(appendAppHandoff(restartPath, appHandoff) ?? restartPath);
    } catch (cause) {
      if (isCurrent()) throw cause;
    }
  });

  const retryPlan = createAction(async () => {
    const currentRun = runLatest();
    const instId = currentRun?.capsuleId;
    if (!currentRun || !instId) return;
    const attempt = { plan: currentRun, epoch: runEpoch };
    const { subject, primaryAccountId } = props.session;
    const isCurrent = () => ownsApply(attempt) &&
      props.session.subject === subject && props.session.primaryAccountId === primaryAccountId;
    if (!isCurrent()) return;
    try {
      const capsule = await getCapsule(instId, { isCurrent });
      if (!isCurrent()) return;
      const newRunId = await retryPlanForRun(currentRun, capsule, retryApi, isCurrent);
      if (newRunId && isCurrent()) {
        navigate(
          appendAppHandoff(`/runs/${newRunId}`, appHandoff) ??
            `/runs/${newRunId}`,
        );
      }
    } catch (cause) {
      if (isCurrent()) throw cause;
    }
  });

  // Reset per-run UI state when the same component navigates to another Run.
  let lastRunId = runId();
  createEffect(() => {
    const id = runId();
    if (id === lastRunId) return;
    lastRunId = id;
    runEpoch += 1;
    pendingRestart = undefined;
    revisionRetryAttempts.clear();
    rollbackAttemptKeys.clear();
    applyReadController?.abort();
    setUnconfirmedApply(undefined);
    setCheckingApply(false);
    deploy.clearError();
    recheckApply.clearError();
    retryPlan.clearError();
    restartFailedInitialPlan.clearError();
    approve.clearError();
    cancel.clearError();
    setApplied(false);
    setNeedsConfirm(false);
    setStalePlanId(undefined);
  });

  const confirmApprove = async (): Promise<void> => {
    const r = runLatest();
    if (!r || !canApproveCurrentRun(r) || approve.busy() || heldUninstallApp(r)) return;
    const attempt = { plan: r, epoch: runEpoch };
    if (!ownsApply(attempt)) return;
    if (r.type !== "destroy_plan") {
      await approve.run(attempt);
      return;
    }
    const name = appName();
    const ok = await confirm({
      title: t("run.approveConfirm.destroyTitle"),
      message: name
        ? t("run.approveConfirm.destroyMessage", { name })
        : t("run.approveConfirm.destroyMessageGeneric"),
      confirmText: t("run.approve"),
      cancelText: t("common.cancel"),
      danger: true,
    });
    if (!ok || !ownsApply(attempt) || !canApproveCurrentRun(runLatest()) || approve.busy() || heldUninstallApp(r)) return;
    await approve.run(attempt);
  };
  const confirmCancel = async (): Promise<void> => {
    const r = runLatest();
    if (!r || !canCancelRun(r) || cancel.busy()) return;
    const attempt = { plan: r, epoch: runEpoch };
    if (!ownsApply(attempt)) return;
    const operation = operationLabel(r?.type);
    const name = appName();
    const ok = await confirm({
      title: t("run.cancelConfirm.title"),
      message: name
        ? t("run.cancelConfirm.message", { name, operation })
        : t("run.cancelConfirm.messageGeneric", { operation }),
      confirmText: t("run.cancelConfirm.cta"),
      cancelText: t("run.cancelConfirm.keep"),
      danger: true,
    });
    const current = runLatest();
    if (!ok || !ownsApply(attempt) || !current || !canCancelRun(current) || cancel.busy()) return;
    await cancel.run(attempt);
  };
  // Only the states the run API's cancel route actually accepts: a `running`
  // apply (or plan) is not stoppable, and offering the control there answered
  // 409 on every click. The rule lives in lib/run-cancel.ts so it stays
  // mirrored with `#cancelRun`.
  const cancellable = () => {
    const r = runLatest();
    return r !== undefined && canCancelRun(r);
  };

  const appConnectHref = () =>
    createAppHandoffConnectHref(appHandoff, completedRunLaunchUrl());

  // --- summary layer ---------------------------------------------------------

  type SummaryKind = "progress" | "action" | "ok" | "danger" | "error" | "history";
  interface Summary {
    readonly kind: SummaryKind;
    readonly text: string;
    readonly sub?: string;
    readonly retry?: () => unknown;
  }

  const summary = createMemo((): Summary | null => {
    const r = runLatest();
    if (!r) return null;
    if (r.type === "restore" && r.status === "waiting_approval") {
      return { kind: "history", text: t("run.summary.restoreApprovalRetired") };
    }
    // Terminal, non-failure statuses: render a settled line (no spinner). A
    // cancelled/expired run has stopped polling, so a "progress" fallback would
    // spin forever and contradict the terminal badge in the header.
    if (r.status === "cancelled") {
      return { kind: "danger", text: t("run.summary.cancelled") };
    }
    if (r.status === "expired") {
      return {
        kind: "error",
        text: t("run.summary.expired"),
        sub: t("run.summary.expiredHint"),
      };
    }
    if (r.type === "state_recovery" && r.status === "succeeded") {
      return {
        kind: "action",
        text: t("run.summary.stateRecoverySucceeded"),
        sub: t("run.summary.stateRecoverySucceededHint"),
      };
    }
    const name = appName();
    if (r.type === "apply" || r.type === "destroy_apply") {
      const isRemoval = r.type === "destroy_apply";
      if (r.status === "queued" || r.status === "running") {
        return {
          kind: "progress",
          text: t(isRemoval ? "run.summary.removing" : "run.summary.applying"),
        };
      }
      if (r.status === "succeeded") {
        if (r.type === "apply") {
          const readiness = completedRunReadiness();
          if (readiness === "historical") {
            return { kind: "history", text: t("run.summary.applySucceeded"), sub: t("run.summary.historicalApply") };
          }
          if (readiness === "settling") {
            return { kind: "progress", text: t("run.summary.finishing") };
          }
          if (readiness === "activation_pending") {
            return {
              kind: "progress",
              text: t("run.summary.activationPending"),
            };
          }
          if (readiness === "activation_failed") {
            return {
              kind: "error",
              text: t("run.summary.activationFailed"),
              sub: t("app.surfaces.activationFailed"),
            };
          }
          if (readiness === "unavailable") {
            return {
              kind: "error",
              text: t("run.summary.readinessUnavailable"),
              sub: t("run.summary.readinessUnavailableHint"),
            };
          }
        }
        return {
          kind: "ok",
          text: t(
            isRemoval ? "run.summary.removed" : "run.summary.applySucceeded",
          ),
        };
      }
      if (r.status === "failed") {
        const accessIssue = accessIssueForRun(r, diagnosticRows());
        if (accessIssue) {
          const accessSummary = accessIssueSummary(accessIssue);
          return {
            kind: "action",
            text: accessSummary.text,
            sub: accessSummary.sub,
          };
        }
        return {
          kind: "error",
          text: t("run.summary.failed", { operation: operationLabel(r.type) }),
          sub: runFailureHint(r.errorCode),
        };
      }
      return {
        kind: "progress",
        text: t("run.summary.fallback", { status: runStatusLabel(r.status) }),
      };
    }
    if (isReviewRun(r)) {
      // The Apply alert replaces the ready-to-deploy summary for this review.
      if (stalePlan()) return null;
      if (unconfirmedApply()) {
        return { kind: "progress", text: t("run.applyUnconfirmed") };
      }
      if (applied()) {
        return { kind: "ok", text: t("run.summary.applied") };
      }
      switch (r.status) {
        case "queued":
          return { kind: "progress", text: t("run.summary.queued") };
        case "running":
          return { kind: "progress", text: t("run.summary.planning") };
        case "waiting_approval": {
          const state = reviewState(r);
          if (state === "checking") return { kind: "progress", text: t("run.summary.checkingDeploy") };
          if (state === "changed") return { kind: "action", text: t("controlError.stateGenerationMismatch") };
          if (state === "unavailable") {
            return { kind: "error", text: t("run.summary.approvalUnavailable"), retry: refetchCapsule };
          }
          return { kind: "action", text: t("run.summary.waitingApproval") };
        }
        case "succeeded": {
          if (r.policyStatus !== "pass") {
            // Not a dead end: the re-plan action renders alongside (see
            // isPolicyBlockedReview) and this hint points at the next step.
            return {
              kind: "danger",
              text: t("run.summary.blocked"),
              sub: t("run.summary.blockedHint"),
            };
          }
          // The sibling ledger says a later apply already consumed this
          // plan's approval (e.g. opened from history) — settle the summary
          // instead of claiming the deploy is still waiting to be run.
          if (siblingRuns.error) {
            return { kind: "error", text: t("run.summary.approvalUnavailable"), retry: refetchSiblingRuns };
          }
          if (deployApprovalConsumed(r)) {
            return {
              kind: "ok",
              text: t("run.summary.alreadyApplied"),
              sub: linkedApplyHref(r) ? undefined : t("run.summary.checkExecutionHistory"),
            };
          }
          // Ledger still loading: the deploy button is withheld, so show a
          // neutral 確認中 line instead of "ready to deploy" copy with no button.
          if (deployApprovalResolving(r)) {
            return { kind: "progress", text: t("run.summary.checkingDeploy") };
          }
          const state = reviewState(r);
          if (state === "changed") {
            return { kind: "action", text: t("controlError.stateGenerationMismatch") };
          }
          if (state === "unavailable") {
            return { kind: "error", text: t("run.summary.approvalUnavailable"), retry: refetchCapsule };
          }
          // Only show the create/update/delete sub when the counts are a
          // recorded fact — a destroy reporting 削除0 (or a plan with no
          // recorded summary) must not sit under the ready line contradicting
          // it. Honest omission over a fake 作成0/変更0/削除0.
          const counts = changeCounts();
          const sub = changeCountsTrustworthy()
            ? t("run.summary.readyChanges", {
                create: counts.create,
                update: counts.update,
                delete: counts.delete,
              })
            : undefined;
          return r.type === "destroy_plan"
            ? {
                kind: "danger",
                text: name
                  ? t("run.summary.destroyReady", { name })
                  : t("run.summary.destroyReadyGeneric"),
                sub,
              }
            : {
                kind: "action",
                text: name
                  ? t("run.summary.ready", { name })
                  : t("run.summary.readyGeneric"),
                sub,
              };
        }
        case "failed":
          const accessIssue = accessIssueForRun(r, diagnosticRows());
          if (accessIssue) {
            const accessSummary = accessIssueSummary(accessIssue);
            return {
              kind: "action",
              text: accessSummary.text,
              sub: accessSummary.sub,
            };
          }
          return {
            kind: "error",
            text: t("run.summary.failed", {
              operation: operationLabel(r.type),
            }),
            sub: runFailureHint(r.errorCode),
          };
        default:
          return {
            kind: "progress",
            text: t("run.summary.fallback", {
              status: runStatusLabel(r.status),
            }),
          };
      }
    }
    if (r.type === "drift_check" && r.status === "succeeded") {
      return { kind: "ok", text: t("run.summary.driftDone") };
    }
    // Read-only preparation runs (追加前の確認 / 内容の取得) get a plain
    // sentence instead of the mechanical status fallback.
    if (r.type === "compatibility_check" || r.type === "source_sync") {
      const doneKey =
        r.type === "compatibility_check"
          ? "run.summary.compatDone"
          : "run.summary.syncDone";
      const runningKey =
        r.type === "compatibility_check"
          ? "run.summary.compatRunning"
          : "run.summary.syncRunning";
      if (r.status === "succeeded") return { kind: "ok", text: t(doneKey) };
      if (r.status === "failed") {
        return {
          kind: "error",
          text: t("run.summary.failed", { operation: operationLabel(r.type) }),
          sub: runFailureHint(r.errorCode),
        };
      }
      return { kind: "progress", text: t(runningKey) };
    }
    // A terminal run must never fall through to the spinning "progress"
    // shape: polling has stopped, so the spinner would turn forever beside a
    // red 失敗 badge. (Reached by backup/restore, and by a failed drift check.)
    return {
      kind: isTerminalRunStatus(r.status) ? "error" : "progress",
      text: t("run.summary.fallback", { status: runStatusLabel(r.status) }),
    };
  });

  const supportDetailItems = (r: Run): readonly KVItem[] => {
    const out: KVItem[] = [
      { label: t("run.details.type"), value: operationLabel(r.type) },
      {
        label: t("run.details.policy"),
        value: r.policyStatus ? (
          <StatusBadge
            status={r.policyStatus}
            label={policyStatusLabel}
            tone={policyTone}
          />
        ) : (
          <span class="muted">—</span>
        ),
      },
    ];
    out.push({
      label: t("run.details.created"),
      value: formatDateTime(r.createdAt),
    });
    out.push({
      label: t("run.details.started"),
      value: formatDateTime(r.startedAt),
    });
    out.push({
      label: t("run.details.finished"),
      value: formatDateTime(r.finishedAt),
    });
    if (r.errorCode) {
      out.push({
        label: t("run.details.error"),
        value: <code>{r.errorCode}</code>,
      });
    }
    return out;
  };

  const debugDetailItems = (r: Run): readonly KVItem[] => {
    const out: KVItem[] = [
      { label: t("run.details.runId"), value: <code>{r.id}</code> },
    ];
    if (r.capsuleId) {
      out.push({
        label: t("run.details.capsule"),
        value: <code>{r.capsuleId}</code>,
      });
    }
    if (r.sourceSnapshotId) {
      out.push({
        label: t("run.details.sourceSnapshot"),
        value: <code>{r.sourceSnapshotId}</code>,
      });
    }
    if (r.dependencySnapshotId) {
      out.push({
        label: t("run.details.dependencySnapshot"),
        value: <code>{r.dependencySnapshotId}</code>,
      });
    }
    if (r.baseStateGeneration !== undefined) {
      out.push({
        label: t("run.details.baseGeneration"),
        value: <code>{r.baseStateGeneration}</code>,
      });
    }
    if (r.planDigest) {
      out.push({
        label: t("run.details.planDigest"),
        value: <code>{r.planDigest}</code>,
      });
    }
    return out;
  };

  const pageTitle = () => {
    const r = runLatest();
    if (!r) return t("run.title.other");
    if (r.type === "apply") return t("run.title.apply");
    if (r.type === "destroy_apply" || r.type === "destroy_plan")
      return t("run.title.destroy");
    if (r.type === "plan") return t("run.title.plan");
    return t("run.title.other");
  };

  return installConsole();

  function installConsole() {
    return (
      <>
        <PageHeader
          title={
            <span class="wa-title-row">
              {pageTitle()}
              <Show when={runLatest()}>
                {(r) => (
                  <StatusBadge
                    status={displayStatus(r())}
                    label={runStatusLabel}
                    tone={runTone}
                  />
                )}
              </Show>
            </span>
          }
          subtitle={appName() ? `${appName()}` : undefined}
          actions={completedAppActionId() || isRunReadUnavailable(run.error) ? undefined : (
            <Show
              when={capsuleId()}
              fallback={
                <Button variant="ghost" href="/">
                  {t("app.backHome")}
                </Button>
              }
            >
              {(id) => (
                <Button
                  variant="ghost"
                  href={appPageHref(id())}
                >
                  {t("run.backToApp")}
                </Button>
              )}
            </Show>
          )}
        />

        <Switch>
          {/* Initial load ONLY — every 3s fallback poll / visibility refetch /
              approve refetch also flips run.loading, and unmounting the whole
              console for a skeleton on each of those would flicker and evict
              focus. Keep rendering `.latest` during refetches (mirrors
              RunGroupView). */}
          <Match when={run.loading && !run.error && !runLatest()}>
            <Card>
              <Skeleton variant="block" />
            </Card>
          </Match>
          {/* An initial failure or a definitive denial leaves no Run to show.
              A transient refresh failure keeps the last good Run and shows a
              quiet refresh notice in the content Match below. */}
          <Match when={run.error && !runLatest()}>
            <Show
              when={isRunReadUnavailable(run.error)}
              fallback={
                <EmptyState
                  icon={<Activity size={28} />}
                  title={t("run.loadFailedTitle")}
                  message={fetchFailedMessage(run.error, t)}
                  action={
                    <Button
                      variant="secondary"
                      type="button"
                      onClick={() => void refetchRun()}
                    >
                      {t("common.retry")}
                    </Button>
                  }
                />
              }
            >
              <EmptyState
                icon={<Activity size={28} />}
                title={t(isRunReadDenied(run.error) ? "run.accessDeniedTitle" : "run.notFoundTitle")}
                message={t(isRunReadDenied(run.error) ? "run.accessDeniedMessage" : "run.notFoundMessage")}
                action={
                  // Reload Home under the current session. A different account
                  // may be signed in from another tab.
                  <Button variant="secondary" href="/" rel={isRunReadDenied(run.error) ? "external" : undefined}>
                    {t("app.backHome")}
                  </Button>
                }
              />
            </Show>
          </Match>
          {/* `runLatest()`, never `run()` / `run.latest`: both throw on error,
              and a transient error must keep the last-good run rendered here. */}
          <Match when={runLatest()}>
            {(r) => (
              <div class="wa-stack">
                {/* Quiet inline notice when a refetch failed but we still have
                    the last-good run — mirrors RunGroupView's refresh notice. */}
                <Show when={run.error}>
                  <p class="wa-notice" role="alert">
                    {t("run.refreshFailed")}
                  </p>
                </Show>
                <Show when={completedRunUiSurfaceKey() && !completedRunUiSurfaces.loading &&
                  (completedRunUiSurfaces.error || completedRunUiSurfaceRead()?.incomplete)}>
                  <p class="wa-notice" role="alert">
                    {t("app.incomplete.screens")}
                    <Button variant="secondary" size="sm" type="button" onClick={() => void refetchCompletedRunUiSurfaces()}>
                      {t("app.open.reload")}
                    </Button>
                  </p>
                </Show>
                {/* ===== summary layer ===== */}
                <Card>
                  <Show when={summary()}>
                    {(s) => (
                      <div
                        class={`av-run-summary av-run-summary-${s().kind}`}
                        role="status"
                        aria-live="polite"
                      >
                        <Show when={s().kind === "progress"}>
                          <span class="av-run-spinner" aria-hidden="true" />
                        </Show>
                        <div class="av-run-summary-text">
                          <p class="av-run-summary-line">{s().text}</p>
                          <Show when={s().sub}>
                            {(sub) => <p class="av-run-summary-sub">{sub()}</p>}
                          </Show>
                          {/* A connection problem gets a direct path to the
                              connections screen — the hint alone strands the
                              user on this page. */}
                          <Show
                            when={
                              runAccessIssue() === "connection_setup" ||
                              runAccessIssue() === "connection_verification"
                            }
                          >
                            <Button
                              variant="secondary"
                              size="sm"
                              href="/connections"
                            >
                              {t("run.connections.setupCta")}
                            </Button>
                          </Show>
                        </div>
                      </div>
                    )}
                  </Show>
                  <Show when={summary()?.retry}>
                    {(retry) => (
                      <Button variant="secondary" type="button" onClick={() => void retry()()}>
                        {t("common.retry")}
                      </Button>
                    )}
                  </Show>
                  {/* Why a policy stopped this plan or made it wait for an
                      approval: structured codes, never the recorded prose. */}
                  <PolicyReasonList reasons={r().policyReasons ?? []} />

                  {/* cost (backend values only). A failed read is an explicit
                      unknown-cost line, never silence; a rated-zero or
                      billing-disabled cost renders nothing unless blocked. */}
                  <Show when={isDeployableRun(r()) && cost.loading}>
                    <p class="wa-cost-line" role="status">{t("run.cost.loading")}</p>
                  </Show>
                  <Show
                    when={(() => {
                      const read = isDeployableRun(r()) ? costRead() : undefined;
                      return read ? runCostDisplayState(read) : undefined;
                    })()}
                  >
                    {(state) => (
                      <>
                        <CostSummary state={state()} />
                        <Show when={state().kind === "unavailable"}>
                          <Button variant="secondary" size="sm" type="button" onClick={() => void refetchCost()}>
                            {t("run.cost.retry")}
                          </Button>
                        </Show>
                      </>
                    )}
                  </Show>

                  {/* primary action */}
                  <div class="wa-form-actions">
                    <Show when={linkedApplyHref(r())}>
                      {(href) => <Button variant="secondary" href={href()}>{t("run.viewExecution")}</Button>}
                    </Show>
                    <Show when={(canApproveRun(r()) || (isDeployApprovalCandidate(r()) && !deployApprovalConsumed(r()))) &&
                      heldUninstallApp(r())}>
                      {(id) => (
                        <>
                          <p role="status">{t("app.uninstall.replacementReviewUnconfirmed")}</p>
                          <Button variant="secondary" href={appPageHref(id())}>{t("run.backToApp")}</Button>
                        </>
                      )}
                    </Show>
                    <Show when={canApproveCurrentRun(r()) && !heldUninstallApp(r())}>
                      <Button
                        variant={
                          r().type === "destroy_plan" ? "danger" : "primary"
                        }
                        type="button"
                        busy={approve.busy()}
                        onClick={() => void confirmApprove()}
                      >
                        {approve.busy() ? t("run.approving") : t("run.approve")}
                      </Button>
                    </Show>

                    {/* Deploy CTA counts aren't trustworthy until the logs
                        land — hold the deploy / destructive gate as a skeleton
                        so it doesn't flash the wrong button first. */}
                    <Show when={isDeployableRun(r()) && !deployCtaReady(r())}>
                      <Skeleton variant="row" count={1} />
                    </Show>

                    <Show
                      when={
                        !applied() &&
                        isDeployableRun(r()) &&
                        deployCtaReady(r()) &&
                        !requiresDestructiveConfirmation(r())
                      }
                    >
                      <Button
                        variant={
                          r().type === "destroy_plan" ? "danger" : "primary"
                        }
                        type="button"
                        disabled={deploy.busy() || !canApplyWithCost()}
                        busy={deploy.busy()}
                        onClick={() => void deploy.run(undefined)}
                      >
                        {deploy.busy()
                          ? t("run.deploying")
                          : costBlocked()
                            ? t("run.deployBlocked")
                            : t("run.deploy")}
                      </Button>
                    </Show>

                    {/* A failed first-install Plan must abandon its never-
                        applied Capsule before resolving fresh source. Retrying
                        the same Plan would reuse its immutable stale snapshot. */}
                    <Show when={canRestartFailedInitialPlan()}>
                      <Button
                        variant="secondary"
                        type="button"
                        busy={restartFailedInitialPlan.busy()}
                        onClick={() => void restartFailedInitialPlan.run()}
                      >
                        {t("run.restartLatestSource")}
                      </Button>
                    </Show>

                    {/* Same-source first-install retries preserve their exact
                        review; an installed app's change repeats the change
                        its plan records (lib/run-retry.ts). */}
                    <Show
                      when={
                        Boolean(r().capsuleId) &&
                        ordinaryRetryAllowed() &&
                        ((isTerminalRunStatus(r().status) &&
                          r().status !== "succeeded") ||
                          isPolicyBlockedReview(r()) ||
                          connectionVerificationRequired())
                      }
                    >
                      <Button
                        variant="secondary"
                        type="button"
                        busy={retryPlan.busy()}
                        onClick={() => void retryPlan.run()}
                      >
                        {t("run.retryPlan")}
                      </Button>
                    </Show>

                    <Show when={cancellable()}>
                      <Button
                        variant="ghost"
                        type="button"
                        busy={cancel.busy()}
                        onClick={() => void confirmCancel()}
                      >
                        {t("run.cancel")}
                      </Button>
                    </Show>

                    <Show when={completedAppActionId()}>
                      {(id) => (
                        <>
                          <Show when={completedRunLaunchUrl()}>
                            {(url) => (
                              <Button
                                variant="primary"
                                href={url()}
                                target="_blank"
                                rel="noreferrer noopener"
                                icon={<ExternalLink size={16} />}
                              >
                                {t("apps.openApp")}
                              </Button>
                            )}
                          </Show>
                          <Show when={appConnectHref()}>
                            {(href) => (
                              <Button variant="secondary" href={href()}>
                                {t("run.appHandoff.open", {
                                  app: appHandoffProductLabel(
                                    appHandoff!.product,
                                  ),
                                })}
                              </Button>
                            )}
                          </Show>
                          <Button
                            variant={
                              completedRunLaunchUrl() ? "secondary" : "primary"
                            }
                            href={appPageHref(id())}
                          >
                            {t("run.backToApp")}
                          </Button>
                        </>
                      )}
                    </Show>
                  </div>

                  {/* destructive double-confirmation */}
                  <Show
                    when={
                      !applied() &&
                      requiresDestructiveConfirmation(r()) &&
                      deployCtaReady(r())
                    }
                  >
                    <p class="wa-deploy-warn">{t("run.destructiveWarning")}</p>
                    <div class="wa-form-actions">
                      {/* This control only navigates back — it does NOT cancel
                          the plan (a succeeded plan can't be cancelled; its
                          deploy approval is simply left unused). Name it for
                          what it does so it doesn't imply an abort. */}
                      <Button
                        variant="secondary"
                        type="button"
                        disabled={deploy.busy()}
                        onClick={() => {
                          setNeedsConfirm(false);
                          const id = capsuleId();
                          if (id)
                            navigate(appPageHref(id));
                        }}
                      >
                        {t("run.stopGoBack")}
                      </Button>
                      <Button
                        variant="danger"
                        type="button"
                        disabled={deploy.busy() || !canApplyWithCost()}
                        busy={deploy.busy()}
                        onClick={() => void deploy.run(true)}
                      >
                        {deploy.busy()
                          ? t("run.deploying")
                          : costBlocked()
                            ? t("run.deployBlocked")
                            : t("run.destructiveConfirm")}
                      </Button>
                    </div>
                  </Show>

                  <Show when={approve.error()}>
                    {(m) => (
                      <p class="wa-error" role="alert">
                        {m()}
                      </p>
                    )}
                  </Show>
                  <Show when={unconfirmedApply()}>
                    <p class="wa-error" role="alert">{t("run.applyUnconfirmed")}</p>
                    <Button
                      variant="secondary"
                      type="button"
                      disabled={deploy.busy() || checkingApply() || recheckApply.busy()}
                      busy={checkingApply()}
                      onClick={() => void recheckApply.run()}
                    >
                      {t("common.retry")}
                    </Button>
                  </Show>
                  <Show when={!unconfirmedApply() && deploy.error()}>
                    {(m) => (
                      <p class="wa-error" role="alert">
                        {m()}
                      </p>
                    )}
                  </Show>
                  <Show when={retryPlan.error()}>
                    {(m) => (
                      <p class="wa-error" role="alert">
                        {m()}
                      </p>
                    )}
                  </Show>
                  <Show when={restartFailedInitialPlan.error()}>
                    {(m) => (
                      <p class="wa-error" role="alert">
                        {m()}
                      </p>
                    )}
                  </Show>
                  <Show when={r().status !== "cancelled" && cancel.error()}>
                    {(m) => (
                      <p class="wa-error" role="alert">
                        {m()}
                      </p>
                    )}
                  </Show>
                </Card>

                {/* Its own card beside the summary, not nested in it. Not
                    while an app that sent the person here takes them back. */}
                <Show when={!appHandoff && r().status === "succeeded" && r().type === "apply" && completedRunLaunchUrl()}>
                  {(url) => (
                    <AppPhoneSection
                      url={url()}
                      appName={completedRunUiSurfaceRead()?.surfaces[0]?.name ?? appName() ?? ""}
                    />
                  )}
                </Show>

                {/* ===== changes (counts always, lists folded). Read-only
                    preparation runs (確認 / 取得) never change resources —
                    an all-zero strip there is noise, so it renders only for
                    plan/apply-family runs. ===== */}
                <Show
                  when={
                    runLatest()?.type !== "compatibility_check" &&
                    runLatest()?.type !== "source_sync"
                  }
                >
                  <Card>
                    {/* Past tense once an apply-family run has settled — the
                        changes HAPPENED; a review run keeps the future tense
                        (its changes are still a proposal). */}
                    <CardHeader
                      title={t(
                        (r().type === "apply" ||
                          r().type === "destroy_apply") &&
                          isTerminalRunStatus(r().status)
                          ? "run.changes.titleDone"
                          : "run.changes.title",
                      )}
                    />
                    {/* Honest zero: a settled run with neither a backend
                        summary nor log-derived items must say "no record",
                        never 作成0/変更0/削除0 (live-verified false zeros on a
                        real apply). A destroy reporting 削除0 is likewise not a
                        fact (see changeCountsTrustworthy) — it must not sit next
                        to the "既存リソースの削除が含まれます" warning. While the log
                        refetch is in flight the strip stays (record may arrive). */}
                    <Show
                      when={
                        changeCountsTrustworthy() ||
                        !isTerminalRunStatus(r().status) ||
                        logs.loading
                      }
                      fallback={
                        <p class="muted">{t("run.changes.noRecord")}</p>
                      }
                    >
                      <div class="wa-change-strip">
                        <span class="wa-change-stat wa-change-create">
                          {t("run.changes.create")}{" "}
                          <strong>{changeCounts().create}</strong>
                        </span>
                        <span class="wa-change-stat wa-change-update">
                          {t("run.changes.update")}{" "}
                          <strong>{changeCounts().update}</strong>
                        </span>
                        <span class="wa-change-stat wa-change-delete">
                          {t("run.changes.delete")}{" "}
                          <strong>{changeCounts().delete}</strong>
                        </span>
                      </div>
                    </Show>
                    <Show when={changes().length > 0}>
                      <details class="wb-disclosure">
                        <summary>{t("common.details")}</summary>
                        <div class="wa-change-grid">
                          <For each={["create", "update", "delete"] as const}>
                            {(action) => (
                              <div class="wa-change-col">
                                <h4>
                                  {t(
                                    `run.changes.${action}` as Parameters<
                                      typeof t
                                    >[0],
                                  )}
                                </h4>
                                <Show
                                  when={
                                    changes().filter((c) => c.action === action)
                                      .length > 0
                                  }
                                  fallback={
                                    <p class="muted">{t("common.none")}</p>
                                  }
                                >
                                  <ul>
                                    <For
                                      each={changes().filter(
                                        (c) => c.action === action,
                                      )}
                                    >
                                      {(item) => (
                                        <li>
                                          <code>{item.label}</code>
                                        </li>
                                      )}
                                    </For>
                                  </ul>
                                </Show>
                              </div>
                            )}
                          </For>
                        </div>
                      </details>
                    </Show>
                  </Card>
                </Show>

                {/* ===== change detail — surfaced by default, not buried ===== */}
                <Show when={planResources().some(isActionablePlanResource)}>
                  <Card>
                    <PlanResourceList resources={planResources()} />
                  </Card>
                </Show>

                {/* Provider resolution evidence remains rendered from the Run
                    even when its optional name lookup fails. Keep that read
                    failure explicit and retryable instead of silently turning
                    the connection map into an empty state. */}
                <Show when={providerConnectionsForRun.error}>
                  {(error) => (
                    <Card>
                      <p class="wa-notice" role="alert">
                        <span>
                          {fetchFailedMessage(error(), t)}
                        </span>{" "}
                        <Button
                          variant="secondary"
                          size="sm"
                          type="button"
                          onClick={() => void refetchProviderConnections()}
                        >
                          {t("common.retry")}
                        </Button>
                      </p>
                    </Card>
                  )}
                </Show>

                <Show when={providerRowsNeedingAttention().length > 0}>
                  <details class="wb-disclosure">
                    <summary>{t("run.connections.reviewTitle")}</summary>
                    <Card>
                      <p class="wa-notice">{t("run.connections.reviewBody")}</p>
                      <ProviderResolutionTable
                        rows={providerRowsNeedingAttention()}
                      />
                    </Card>
                  </details>
                </Show>

                {/* ===== diagnostics — shown only when there is signal ===== */}
                <Show when={showDiagnosticsPanel()}>
                  <Card>
                    <CardHeader title={t("run.diagnostics.title")} />
                    <Show when={connectionVerificationRequired()}>
                      <div class="wa-stack">
                        <p class="wa-notice">
                          {accessIssueDiagnostic(runAccessIssue()!).title}
                        </p>
                      </div>
                    </Show>
                    <Switch>
                      {/* Prefer last-good diagnostics: only skeleton / show the
                          fetch-failed line on the INITIAL load (no snapshot) —
                          a transient refetch error must keep the diagnostics on
                          screen, not swap them for an error line. */}
                      <Match when={logs.loading && !logData()}>
                        <Skeleton variant="row" count={2} />
                      </Match>
                      <Match when={diagnosticRows().length > 0}>
                        <Show
                          when={
                            r().status === "failed" &&
                            !connectionVerificationRequired()
                          }
                        >
                          <p class="wa-error">{t("run.diagnostics.failed")}</p>
                        </Show>
                        <details class="wb-disclosure">
                          <summary>
                            {t("common.details")}{" "}
                            <Badge tone="muted">
                              {diagnosticRows().length}
                            </Badge>
                          </summary>
                          <ul class="wa-diags">
                            <For each={diagnosticRows()}>
                              {(d) => <DiagnosticRow diagnostic={d} />}
                            </For>
                          </ul>
                        </details>
                      </Match>
                      <Match when={logs.error && !logData()}>
                        <p class="wa-error">
                          {fetchFailedMessage(logs.error, t)}
                        </p>
                      </Match>
                    </Switch>
                  </Card>
                </Show>

                {/* ===== expert details (folded) ===== */}
                <details class="wb-disclosure">
                  <summary>{t("run.details.title")}</summary>
                  <div class="wa-stack">
                    <Card>
                      <KVList items={supportDetailItems(r())} />
                    </Card>
                    <details class="wb-disclosure">
                      <summary>{t("run.details.debug")}</summary>
                      <Card>
                        <KVList items={debugDetailItems(r())} />
                      </Card>
                    </details>
                    <Card>
                      <CardHeader title={t("run.inputs.title")} />
                      <Show
                        when={inputs().length > 0}
                        fallback={<p class="muted">{t("run.inputs.empty")}</p>}
                      >
                        <NameList names={inputs()} />
                      </Show>
                    </Card>
                    <Card>
                      <CardHeader title={t("run.connections.title")} />
                      <Show
                        when={
                          connections().length > 0 || providerRows().length > 0
                        }
                        fallback={
                          <p class="muted">{t("run.connections.empty")}</p>
                        }
                      >
                        <Show
                          when={providerRows().length > 0}
                          fallback={<NameList names={connections()} />}
                        >
                          <ProviderResolutionTable rows={providerRows()} />
                        </Show>
                      </Show>
                    </Card>
                    <details class="wb-disclosure">
                      <summary>
                        {t("run.audit.title")}{" "}
                        <Badge tone="muted">
                          {(logData()?.auditEvents ?? []).length}
                        </Badge>
                      </summary>
                      <Card>
                        <Show
                          when={(logData()?.auditEvents ?? []).length > 0}
                          fallback={<p class="muted">{t("run.audit.empty")}</p>}
                        >
                          <ul class="wa-audit">
                            <For each={logData()?.auditEvents ?? []}>
                              {(event) => <AuditEventRow event={event} />}
                            </For>
                          </ul>
                        </Show>
                      </Card>
                    </details>
                  </div>
                </details>
              </div>
            )}
          </Match>
        </Switch>
      </>
    );
  }
}
