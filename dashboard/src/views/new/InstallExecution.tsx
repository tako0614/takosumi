import {
  batch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  on,
  onCleanup,
  Show,
  type JSX,
} from "solid-js";
import { AlertCircle, ChevronDown, ExternalLink, ShieldAlert } from "lucide-solid";
import {
  approveRun,
  ControlApiError,
  ControlApiIndeterminateError,
  createApplyRun,
  getCapsule,
  getRun,
  getRunCostInfo,
  getRunLogs,
  listCapsuleActivity,
  listStateVersions,
  openRunStream,
  type Run,
} from "../../lib/control-api.ts";
import { type MessageKey, t } from "../../i18n/index.ts";
import { Badge, Button, Checkbox, Spinner } from "../../components/ui/index.ts";
import { fetchFailedMessage, friendlyError } from "../../lib/error-copy.ts";
import { createLastGoodValue } from "../../lib/resource-read.ts";
import { formatUsdMicros } from "../../lib/billing-format.ts";
import {
  readRunCost,
  runCostDisplayHasContent,
  runCostDisplayState,
  type RunCostDisplayState,
} from "../../lib/run-cost.ts";
import CostSummary from "../../components/run/CostSummary.tsx";
import PlanResourceList from "../../components/run/PlanResourceList.tsx";
import PolicyReasonList from "../../components/run/PolicyReasonList.tsx";
import { runFailureHint, runApplyRequiresRecovery } from "../../lib/run-errors.ts";
import { defaultRetryPlanApi, retryPlanForRun } from "../../lib/run-retry.ts";
import { isAppRemovalRun } from "../../lib/app-access.ts";
import { runStatusLabel } from "../../lib/labels.ts";
import {
  stateVersionReadinessAfterApply,
  type StateVersionReadiness,
} from "../../lib/capsules-ui.ts";
import { installRunNeedsFallbackRead } from "./install-run-polling.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import { recoverApplyRun } from "../../lib/apply-run-recovery.ts";

/**
 * Why this Plan is being reviewed. Every purpose shares the same review and
 * apply rules (nothing applies before the explicit final action, no
 * consent survives a reload or a URL); only the words change.
 */
export type ReviewPurpose = "install" | "update" | "apply" | "uninstall";

interface ReviewCopy {
  readonly title: MessageKey;
  readonly hint: MessageKey;
  readonly loading: MessageKey;
  readonly loadingHint: MessageKey;
  readonly allow: MessageKey;
  readonly applying: MessageKey;
  readonly applyingHint: MessageKey;
  readonly blocked: MessageKey;
  readonly failed: MessageKey;
}

const REVIEW_COPY: Readonly<Record<ReviewPurpose, ReviewCopy>> = {
  install: {
    title: "installStore.reviewTitle",
    hint: "installStore.reviewHint",
    loading: "installStore.reviewing",
    loadingHint: "installStore.reviewingHint",
    allow: "installStore.allowInstall",
    applying: "installStore.installing",
    applyingHint: "installStore.installingHint",
    blocked: "installStore.planBlocked",
    failed: "installStore.runFailed",
  },
  update: {
    title: "app.review.updateTitle",
    hint: "app.review.updateHint",
    loading: "app.review.loading",
    loadingHint: "app.review.loadingHint",
    allow: "app.review.allowUpdate",
    applying: "app.review.updating",
    applyingHint: "app.review.applyingHint",
    blocked: "app.review.blocked",
    failed: "app.review.updateFailed",
  },
  apply: {
    title: "app.review.applyTitle",
    hint: "app.review.applyHint",
    loading: "app.review.loading",
    loadingHint: "app.review.loadingHint",
    allow: "app.review.allowApply",
    applying: "app.review.applying",
    applyingHint: "app.review.applyingHint",
    blocked: "app.review.blocked",
    failed: "app.review.applyFailed",
  },
  uninstall: {
    title: "app.review.uninstallTitle",
    hint: "app.review.uninstallHint",
    loading: "app.review.loading",
    loadingHint: "app.review.loadingHint",
    allow: "app.review.allowUninstall",
    applying: "app.review.uninstalling",
    applyingHint: "app.review.applyingHint",
    blocked: "app.review.blocked",
    failed: "app.review.uninstallFailed",
  },
};

interface Props {
  readonly planRunId: string;
  readonly initialRunId?: string;
  readonly onState?: (state: "installing" | "failed" | "ready") => void;
  readonly capsuleId: string;
  readonly onDone: () => void;
  readonly onRestart?: () => Promise<void>;
  readonly restartLabel?: string;
  /** Discards a never-applied attempt; omitted where the app is already installed. */
  readonly onDiscard?: () => Promise<void>;
  /** Defaults to the first install. */
  readonly purpose?: ReviewPurpose;
  /** Closes a review that can no longer be applied (failed or blocked). */
  readonly onClose?: () => void;
  /**
   * Show the Plan's structured policy reasons from this Run read. The app
   * page shows them above its review instead.
   */
  readonly showPolicyReasons?: boolean;
  /**
   * The reviewed Plan no longer matches what the person chose (they changed
   * something and the install is being prepared again): the apply click is
   * held and this says why.
   */
  readonly blockedReason?: string;
  /** Reuse the parent screen's visible progress instead of repeating it. */
  readonly blockedReasonId?: string;
  /** App management can retire before its route transition unmounts this review. */
  readonly isAppCurrent?: () => boolean;
  /** Same-tab navigation preserves a held removal review on the Run screen. */
  readonly onOpenHeldRemovalDetails?: () => void;
  /** An Apply was started (or may have been): what it applies can no longer change. */
  readonly onApplyStarted?: () => void;
  /** Offers a fresh uninstall Plan with a different Provider Connection. */
  readonly uninstallConnectionRecovery?: (
    runId: string,
    mode: UninstallConnectionReviewStage,
    disabled?: () => boolean,
  ) => JSX.Element;
  readonly uninstallConnectionScope?: string;
}

export type UninstallConnectionReviewStage = "before_approval" | "refused" | "failed";

const READINESS_READ_ATTEMPTS = 3;
const READINESS_RETRY_DELAY_MS = 1_000;
const READINESS_POLL_INTERVAL_MS = 3_000;
const READINESS_WAIT_MS = 30_000;

export function installRunStatusTone(
  type: string,
  status: string,
  readiness: StateVersionReadiness | undefined,
): "danger" | "ok" | "info" {
  if (status === "failed" || status === "cancelled" || status === "expired") {
    return "danger";
  }
  if (type === "apply" && readiness === "activation_failed") return "danger";
  if (status === "succeeded" && (type !== "apply" || readiness === "ready")) {
    return "ok";
  }
  return "info";
}

export interface BoundedReadOptions {
  readonly attempts?: number;
  readonly delayMs?: number;
  readonly sleep?: (delayMs: number) => Promise<void>;
  readonly signal?: AbortSignal;
}

export interface InstallReadinessReaders {
  readonly listStateVersions: (
    capsuleId: string,
    opts?: { readonly signal?: AbortSignal },
  ) => ReturnType<typeof listStateVersions>;
  readonly listCapsuleActivity: (
    capsuleId: string,
    limit?: number,
    opts?: { readonly signal?: AbortSignal },
  ) => ReturnType<typeof listCapsuleActivity>;
}

type InstallReadinessResult =
  | { readonly kind: "state"; readonly value: StateVersionReadiness }
  | { readonly kind: "paused" }
  | { readonly kind: "read-failed"; readonly cause: unknown };

function isAbortError(cause: unknown): boolean {
  return (
    (cause instanceof DOMException && cause.name === "AbortError") ||
    (cause instanceof Error && cause.name === "AbortError")
  );
}

function throwReadAbort(signal: AbortSignal): never {
  if (isAbortError(signal.reason)) throw signal.reason;
  throw new DOMException("Request was aborted.", "AbortError");
}

const defaultReadinessReaders: InstallReadinessReaders = {
  listStateVersions,
  listCapsuleActivity,
};

/**
 * Retry a read a finite number of times. Readiness is a derived read model,
 * so a short transient D1/Activity failure is worth retrying, but a failed
 * read must eventually remain observable to the UI instead of spinning.
 */
export async function boundedRead<T>(
  read: () => Promise<T>,
  options: BoundedReadOptions = {},
): Promise<T> {
  const attempts = Math.max(
    1,
    Math.floor(options.attempts ?? READINESS_READ_ATTEMPTS),
  );
  const delayMs = Math.max(
    0,
    Math.floor(options.delayMs ?? READINESS_RETRY_DELAY_MS),
  );
  const sleep =
    options.sleep ??
    ((duration: number) =>
      new Promise<void>((resolve) => globalThis.setTimeout(resolve, duration)));
  let lastError: unknown;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (options.signal?.aborted) throwReadAbort(options.signal);
    try {
      return await read();
    } catch (cause) {
      if (isAbortError(cause)) throw cause;
      if (options.signal?.aborted) throwReadAbort(options.signal);
      lastError = cause;
      if (attempt + 1 < attempts) await sleep(delayMs);
    }
  }
  throw lastError;
}

/** Read post-apply lifecycle evidence for one InstallExecution run. */
export async function readInstallReadiness(
  key: string,
  readers: InstallReadinessReaders = defaultReadinessReaders,
  retry: BoundedReadOptions = {},
): Promise<StateVersionReadiness> {
  const parsed = JSON.parse(key) as unknown;
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    !parsed.every((value) => typeof value === "string" && value.length > 0)
  ) {
    throw new Error("Install readiness key is invalid");
  }
  const [capsuleId, applyRunId] = parsed as [
    string,
    string,
  ];
  return await boundedRead(async () => {
    const [versions, activity] = await Promise.all([
      readers.listStateVersions(capsuleId, { signal: retry.signal }),
      readers.listCapsuleActivity(capsuleId, 100, { signal: retry.signal }),
    ]);
    return stateVersionReadinessAfterApply(
      versions.find((version) => version.createdByRunId === applyRunId),
      activity,
      capsuleId,
    );
  }, retry);
}

/**
 * The recorded change counts of a reviewed Plan, when they are a fact. A
 * removal that reports no deletions did not record its counts — removing
 * deletes by definition — so its counts are unknown rather than 0/0/0.
 */
export function reviewSummary(
  run: Pick<Run, "type" | "summary"> | undefined,
): Run["summary"] | undefined {
  const recorded = run?.summary;
  if (!recorded) return undefined;
  if (run.type === "destroy_plan" && (recorded.destroy ?? 0) === 0) return undefined;
  return recorded;
}

/**
 * Whether applying needs the explicit "I reviewed these changes" check: any
 * removal (a destroy Plan or a review opened to uninstall), unknown counts,
 * deletions, or a Plan the host marked as needing approval.
 */
export function reviewNeedsConfirmation(
  run: Pick<Run, "type" | "summary" | "requiresApproval"> | undefined,
  purpose: ReviewPurpose | undefined,
): boolean {
  const counts = reviewSummary(run);
  return (
    run?.type === "destroy_plan" ||
    purpose === "uninstall" ||
    !counts ||
    (counts.destroy ?? 0) > 0 ||
    run?.requiresApproval === true
  );
}

/** A reviewable Plan: an ordinary change or an uninstall's removal Plan. */
function isReviewRun(type: Run["type"] | undefined): boolean {
  return type === "plan" || type === "destroy_plan";
}

/** The Apply that executes a reviewed Plan. */
function isApplyRun(type: Run["type"] | undefined): boolean {
  return type === "apply" || type === "destroy_apply";
}

function isRunReadUnavailable(error: unknown): boolean {
  return error instanceof ControlApiError &&
    (error.status === 401 || error.status === 403 || error.status === 404);
}

export default function InstallExecution(props: Props) {
  let disposed = false;
  let executionEpoch = 0;
  let recoveryController: AbortController | undefined;
  let approvalConfirmation: AbortController | undefined;
  onCleanup(() => {
    disposed = true;
    recoveryController?.abort();
    approvalConfirmation?.abort();
  });
  const copy = () => REVIEW_COPY[props.purpose ?? "install"];
  const [runId, setRunId] = createSignal(props.initialRunId ?? props.planRunId);
  const executionScope = createMemo(() => JSON.stringify([
    props.capsuleId, props.planRunId, props.initialRunId ?? props.planRunId, props.uninstallConnectionScope,
  ]));
  const [readEpoch, setReadEpoch] = createSignal(0);
  const readScope = createMemo(() => ({ id: runId(), review: executionScope(), epoch: readEpoch() }));
  const ownsRead = (scope: ReturnType<typeof readScope>) => !disposed && readScope() === scope;
  let authorizedRunScope: ReturnType<typeof readScope> | undefined;
  let terminalFrame: { scope: ReturnType<typeof readScope>; run: Run } | undefined;
  const [run, { mutate, refetch }] = createResource(runId, async (id) => {
    const scope = readScope();
    const frameAtStart = terminalFrame;
    const value = await getRun(id, { cache: "no-store", isCurrent: () => ownsRead(scope) });
    if (value.id !== id || value.capsuleId !== props.capsuleId) throw new Error(t("installStore.recoveryUnverified"));
    if (ownsRead(scope)) {
      authorizedRunScope = scope;
      // An overlapping GET can still return the Plan's earlier approval state.
      if (terminalFrame?.scope === scope && terminalFrame !== frameAtStart && installRunNeedsFallbackRead(value)) {
        return terminalFrame.run;
      }
    }
    return value;
  });
  // Never `run()` / `run.latest`: both THROW once a load has failed, and the
  // 3s fallback read below must retain the last good Run through transient
  // failures. Refusal retires it until a fresh read establishes access again.
  const runLatest = createLastGoodValue(
    run,
    (r) => authorizedRunScope === readScope() && r.id === runId() && r.capsuleId === props.capsuleId,
    (error) => !isRunReadUnavailable(error),
  );
  const applyRequiresRecovery = () => runApplyRequiresRecovery(runLatest());
  const [applying, setApplying] = createSignal(false);
  const [stalePlanId, setStalePlanId] = createSignal<string>();
  const stalePlan = () => runId() === stalePlanId();
  const [refusedConnectionPlanId, setRefusedConnectionPlanId] = createSignal<string>();
  const refusedConnectionPlan = () => {
    const current = runLatest();
    return current?.type === "destroy_plan" && current.id === refusedConnectionPlanId() && current.id === props.planRunId
      ? current.id
      : undefined;
  };
  const [applyUnconfirmed, setApplyUnconfirmed] = createSignal(false);
  type ApplyAttempt = {
    readonly plan: Run;
    readonly epoch: number;
    readonly propsPlanId: string;
    readonly initialId: string;
    readonly uninstallScope: string | undefined;
  };
  const applyAttempt = (plan: Run): ApplyAttempt => ({
    plan, epoch: executionEpoch, propsPlanId: props.planRunId,
    initialId: props.initialRunId ?? props.planRunId, uninstallScope: props.uninstallConnectionScope,
  });
  const [recoverableApply, setRecoverableApply] = createSignal<ApplyAttempt>();
  const [checkingApply, setCheckingApply] = createSignal(false);
  const sameOwner = (attempt: ApplyAttempt) => !disposed && (props.isAppCurrent?.() ?? true) && attempt.epoch === executionEpoch &&
    props.capsuleId === attempt.plan.capsuleId && props.planRunId === attempt.propsPlanId &&
    (props.initialRunId ?? props.planRunId) === attempt.initialId &&
    props.uninstallConnectionScope === attempt.uninstallScope;
  const ownsApply = (attempt: ApplyAttempt) => {
    const current = runLatest();
    return sameOwner(attempt) && runId() === attempt.plan.id && current?.id === attempt.plan.id &&
      current.capsuleId === attempt.plan.capsuleId && current.workspaceId === attempt.plan.workspaceId &&
      current.type === attempt.plan.type;
  };
  const [logsOpen, setLogsOpen] = createSignal(false);
  const [logs, { refetch: refetchLogs }] = createResource(
    () => logsOpen() ? runId() : false,
    async (id) => {
      const scope = readScope();
      return { scope, logs: await getRunLogs(id, { isCurrent: () => ownsRead(scope) && logsOpen() }) };
    },
  );
  const logLatest = createLastGoodValue(logs, (value) => ownsRead(value.scope));
  createEffect(() => {
    if (!logsOpen()) return;
    const timer = setInterval(() => { if (!logs.loading) void refetchLogs(); }, 3_000);
    onCleanup(() => clearInterval(timer));
  });
  const [approving, setApproving] = createSignal(false);
  const [confirmed, setConfirmed] = createSignal(false);
  const [restarting, setRestarting] = createSignal(false);
  const retryApi = defaultRetryPlanApi();
  const [error, setError] = createSignal<string | null>(null);
  const [hasSeenApply, setHasSeenApply] = createSignal(false);
  createEffect(on(() => run.error, (error) => {
    if (!isRunReadUnavailable(error)) return;
    // Also retire callbacks for the old evidence and any unsubmitted consent.
    authorizedRunScope = undefined;
    terminalFrame = undefined;
    setReadEpoch((epoch) => epoch + 1);
    setLogsOpen(false);
    setConfirmed(false);
    approvalConfirmation?.abort();
    recoveryController?.abort();
  }));
  createEffect(() => { if (isApplyRun(runLatest()?.type)) setHasSeenApply(true); });
  createEffect(() => {
    if (hasSeenApply() || applying() || applyUnconfirmed()) props.onApplyStarted?.();
  });

  createEffect(() => {
    const scope = readScope();
    let close: (() => void) | undefined;
    // A late fallback response cannot reopen a stream after a terminal frame.
    let stopped = false;
    const stopStream = () => {
      stopped = true;
      close?.();
    };
    createEffect(() => {
      const latest = runLatest();
      if (stopped || !latest || authorizedRunScope !== scope || !ownsRead(scope)) return;
      if (!installRunNeedsFallbackRead(latest)) {
        stopStream();
        return;
      }
      if (close || run.error) return;
      close = openRunStream(scope.id, {
        onRun: (next) => {
          if (stopped || !ownsRead(scope) || next.id !== scope.id || next.capsuleId !== props.capsuleId) return;
          if (!installRunNeedsFallbackRead(next)) {
            terminalFrame = { scope, run: next };
            stopStream();
          }
          mutate(next);
          // A failed read's error outlives `mutate`; re-read so the pushed
          // status shows now rather than at the next fallback read.
          if (run.error) void refetch();
        },
      });
    });
    const timer = globalThis.setInterval(() => {
      const latest = runLatest();
      // A pending fallback read already has its own deadline. Keep one read
      // in flight so later ticks cannot replace its eventual result/error.
      if (ownsRead(scope) && !run.loading && installRunNeedsFallbackRead(latest)) {
        void refetch();
      }
    }, 3_000);
    onCleanup(() => {
      stopStream();
      globalThis.clearInterval(timer);
    });
  });

  if (typeof document !== "undefined") {
    let wasHidden = document.visibilityState === "hidden";
    const onVisibility = () => {
      const hidden = document.visibilityState === "hidden";
      const returned = wasHidden && !hidden;
      wasHidden = hidden;
      // Active Runs already poll. Recheck a completed Run on return only.
      if (returned && !run.loading && !installRunNeedsFallbackRead(runLatest())) void refetch();
    };
    document.addEventListener("visibilitychange", onVisibility);
    onCleanup(() => document.removeEventListener("visibilitychange", onVisibility));
  }

  const readinessKey = () => {
    const latest = runLatest();
    return latest?.type === "apply" && latest.status === "succeeded"
      ? JSON.stringify([props.capsuleId, latest.id])
      : null;
  };
  let activeReadinessController: AbortController | undefined;
  const [readiness, { refetch: refetchReadiness }] = createResource(
    readinessKey,
    async (key): Promise<InstallReadinessResult> => {
      activeReadinessController?.abort();
      const controller = new AbortController();
      activeReadinessController = controller;
      const { signal } = controller;
      let deadline: ReturnType<typeof setTimeout> | undefined;
      const waitLimit = new Promise<InstallReadinessResult>((resolve) => {
        deadline = setTimeout(() => {
          resolve({ kind: "paused" });
          controller.abort();
        }, READINESS_WAIT_MS);
      });
      const poll = async (): Promise<InstallReadinessResult> => {
        while (!signal.aborted) {
          const state = await readInstallReadiness(key, defaultReadinessReaders, { signal });
          if (state === "ready" || state === "activation_failed") {
            return { kind: "state", value: state };
          }
          await new Promise<void>((resolve) => setTimeout(resolve, READINESS_POLL_INTERVAL_MS));
        }
        throwReadAbort(signal);
      };
      try {
        return await Promise.race([poll(), waitLimit]);
      } catch (cause) {
        // controlFetch already redirects expired sessions to sign-in. Keep
        // that authority transition (and resource cancellation) intact; only
        // ordinary readback failures are represented as local retry state.
        if (
          isAbortError(cause) ||
          (cause instanceof ControlApiError && cause.status === 401)
        ) {
          throw cause;
        }
        if (cause instanceof ControlApiError || cause instanceof TypeError) {
          return { kind: "read-failed", cause };
        }
        throw cause;
      } finally {
        clearTimeout(deadline);
        controller.abort();
        if (activeReadinessController === controller) {
          activeReadinessController = undefined;
        }
      }
    },
  );
  createEffect(() => {
    if (readinessKey() !== null) return;
    activeReadinessController?.abort();
    activeReadinessController = undefined;
  });
  onCleanup(() => activeReadinessController?.abort());

  // Keep the review visible while the read is pending. After it settles,
  // ordinary failures show an inline retry and unexpected errors reach the
  // page error boundary rather than offering Open for an unknown app state.
  const readinessState = () => {
    if (readiness.loading) return undefined;
    const result = readiness.latest;
    return result?.kind === "state" ? result.value : undefined;
  };

  const readinessFailure = createMemo(() => {
    if (readiness.loading) return undefined;
    const result = readiness.latest;
    return result?.kind === "read-failed"
      ? friendlyError(result.cause, t)
      : undefined;
  });
  const readinessPaused = () => !readiness.loading && readiness.latest?.kind === "paused";

  createEffect(() => {
    if (!readinessKey()) return;
    if (readiness.loading) return;
    if (readinessFailure() || readinessPaused()) return;
    const state = readinessState();
    if (state === "ready") {
      props.onDone();
      return;
    }
    if (state === "activation_failed") {
      setError(t("installStore.activationFailed"));
    }
  });

  // A removal has no new runtime to wait for: its finished Apply is the end.
  let removalDoneFor: string | undefined;
  createEffect(() => {
    const latest = runLatest();
    if (
      latest?.type === "destroy_apply" && latest.status === "succeeded" &&
      removalDoneFor !== latest.id
    ) {
      removalDoneFor = latest.id;
      props.onDone();
    }
  });

  /** A removal Plan, or any review opened to uninstall. */
  const isRemoval = () =>
    runLatest()?.type === "destroy_plan" || props.purpose === "uninstall";
  const summary = () => reviewSummary(runLatest());
  // A removal always needs the explicit confirmation, whatever its counts say.
  const destructive = () => reviewNeedsConfirmation(runLatest(), props.purpose);
  const planReady = () => {
    const latest = runLatest();
    return (
      isReviewRun(latest?.type) &&
      latest?.status === "succeeded" &&
      latest.policyStatus === "pass"
    );
  };

  const { confirm } = useConfirmDialog();
  const approve = async () => {
    // An out-of-date Plan is never approved either.
    if (props.blockedReason) return;
    if (approving()) return;
    const plan = runLatest();
    if (!plan || plan.status !== "waiting_approval") return;
    const attempt = applyAttempt(plan);
    const scope = readScope();
    const isCurrent = () => ownsRead(scope) && ownsApply(attempt);
    if (!isCurrent()) return;
    // Approving a removal starts removing live resources: never one click.
    if (isRemoval()) {
      approvalConfirmation?.abort();
      const controller = new AbortController();
      approvalConfirmation = controller;
      const ok = await confirm({
        title: t("run.approveConfirm.destroyTitle"),
        message: t("run.approveConfirm.destroyMessageGeneric"),
        confirmText: t("run.approve"),
        cancelText: t("common.cancel"),
        danger: true,
        signal: controller.signal,
      });
      if (approvalConfirmation === controller) approvalConfirmation = undefined;
      if (!ok) return;
    }
    if (props.blockedReason || !isCurrent() || runLatest()?.status !== "waiting_approval" || approving()) return;
    setApproving(true);
    setError(null);
    try {
      const approved = await approveRun(plan, { reason: "dashboard install review", isCurrent });
      if (isCurrent()) mutate(approved);
    } catch (cause) {
      if (isCurrent()) setError(friendlyError(cause, t).message);
    } finally {
      if (sameOwner(attempt)) setApproving(false);
    }
  };

  const identifyApply = (id: string, attempt: ApplyAttempt) => {
    if (!ownsApply(attempt)) return;
    // Observing an exact Apply locks the answers/discard path before its
    // separate Run read starts. Its status is never taken from the listing.
    batch(() => {
      setHasSeenApply(true);
      mutate(undefined);
      setRunId(id);
      setApplyUnconfirmed(false);
      setRecoverableApply(undefined);
      setError(null);
    });
  };
  const recoverApply = async (attempt: ApplyAttempt) => {
    if (!ownsApply(attempt) || recoverableApply() !== attempt) return;
    recoveryController?.abort();
    const controller = new AbortController();
    recoveryController = controller;
    setCheckingApply(true);
    try {
      const recovered = await recoverApplyRun(attempt.plan, {
        signal: controller.signal,
        isCurrent: () => ownsApply(attempt) && recoverableApply() === attempt,
      });
      if (recovered && ownsApply(attempt)) identifyApply(recovered.id, attempt);
    } finally {
      if (recoveryController === controller) {
        recoveryController = undefined;
        if (sameOwner(attempt)) setCheckingApply(false);
      }
    }
  };
  const recheckApply = async () => {
    const attempt = recoverableApply();
    if (attempt && !applying() && !checkingApply()) await recoverApply(attempt);
  };
  const install = async () => {
    if (props.blockedReason || stalePlan() || refusedConnectionPlan() || applying() || applyUnconfirmed() || !planReady() || (destructive() && !confirmed())) return;
    const plan = runLatest();
    if (!plan || plan.id !== runId() || plan.capsuleId !== props.capsuleId || !plan.workspaceId) return;
    const attempt = applyAttempt(plan);
    setApplying(true);
    setError(null);
    try {
      const envelope = await createApplyRun(plan, {
        timeoutMs: 30_000,
        isCurrent: () => ownsApply(attempt),
      });
      identifyApply(envelope.run.id, attempt);
    } catch (cause) {
      if (!sameOwner(attempt)) return;
      if (cause instanceof ControlApiIndeterminateError && cause.operation === "apply") {
        // Read denial can retire the projection after the Apply was sent.
        // Its unknown outcome still prevents a second Apply.
        setRecoverableApply(attempt);
        setApplyUnconfirmed(true);
        setError(t("run.applyUnconfirmed"));
        await recoverApply(attempt);
      } else if (ownsApply(attempt)) {
        const refusal = cause instanceof ControlApiError ? cause : undefined;
        // These typed refusals also occur before Apply admission while
        // checking materialized inputs against the selected connection.
        const connectionUnavailable = refusal?.reason === "provider_connection_not_ready" ||
          refusal?.reason === "provider_connection_setup_required";
        const canReplaceConnection = props.uninstallConnectionRecovery && plan.type === "destroy_plan" && refusal?.status === 409 &&
          refusal.code === "failed_precondition" && (connectionUnavailable || refusal.reason === "destroy_connection_recovery_unproven");
        const message = refusal && refusal.status > 0
          ? friendlyError(refusal, t).message
          : t("common.fetchFailedGeneric");
        setError(canReplaceConnection && connectionUnavailable
          ? t("app.uninstall.reviewConnectionUnavailable")
          : message);
        if (canReplaceConnection) {
          setConfirmed(false);
          setRefusedConnectionPlanId(plan.id);
        }
        if (props.onClose && plan.type === "plan" && refusal?.isApplyStateConflict) {
          setConfirmed(false);
          setStalePlanId(plan.id);
        }
      }
    } finally {
      if (sameOwner(attempt)) setApplying(false);
    }
  };

  // Apply starts only from the final "Install" click on the reviewed Plan.
  // Nothing applies automatically, and no consent survives a reload or URL.
  // Unknown POSTs are held.
  let observedInitialRun = executionScope();
  createEffect(() => {
    const id = props.initialRunId ?? props.planRunId;
    const scope = executionScope();
    if (scope === observedInitialRun) return;
    observedInitialRun = scope;
    executionEpoch += 1;
    recoveryController?.abort();
    approvalConfirmation?.abort();
    setRecoverableApply(undefined); setCheckingApply(false); setApplying(false); setApproving(false);
    setRestarting(false);
    setConfirmed(false); setApplyUnconfirmed(false); setError(null); setRefusedConnectionPlanId(undefined);
    setStalePlanId(undefined);
    mutate(undefined); setRunId(id);
  });
  const retryFailedInstall = async () => {
    const previous = runLatest();
    const capsuleId = previous?.capsuleId;
    if (!previous || !capsuleId || restarting() || applyRequiresRecovery()) return;
    const attempt = applyAttempt(previous);
    const isCurrent = () => ownsApply(attempt);
    if (!isCurrent()) return;
    setRestarting(true); setError(null);
    try {
      const capsule = await getCapsule(capsuleId, { cache: "no-store", isCurrent });
      if (!isCurrent()) return;
      const id = await retryPlanForRun(previous, capsule, retryApi, isCurrent);
      if (!isCurrent()) return;
      if (!id) throw new Error(t("installStore.planMissing"));
      setConfirmed(false); setApplyUnconfirmed(false); mutate(undefined); setRunId(id);
    } catch (cause) {
      if (isCurrent()) setError(friendlyError(cause, t).message);
    } finally {
      if (sameOwner(attempt)) setRestarting(false);
    }
  };

  const retryReadiness = () => {
    setError(null);
    void refetchReadiness();
  };

  const restartWithLatestSource = async () => {
    const previous = runLatest();
    if (!previous || restarting() || applyRequiresRecovery()) return;
    const attempt = applyAttempt(previous);
    if (!ownsApply(attempt)) return;
    setRestarting(true);
    setError(null);
    try {
      await props.onRestart?.();
    } catch (cause) {
      if (ownsApply(attempt)) setError(friendlyError(cause, t).message);
    } finally {
      if (sameOwner(attempt)) setRestarting(false);
    }
  };

  // The review shows what the Plan will do in the user's cloud and what it is
  // estimated to cost. A failed cost read is shown as unknown, never as free.
  const reviewedPlanRunId = () => {
    const latest = runLatest();
    return isReviewRun(latest?.type) && latest?.status === "succeeded" ? latest.id : undefined;
  };
  const [planCost] = createResource(reviewedPlanRunId, (id) => {
    const scope = readScope();
    return readRunCost(() => getRunCostInfo(id, {
      isCurrent: () => ownsRead(scope) && reviewedPlanRunId() === id,
    }));
  });
  const costState = (): RunCostDisplayState | undefined => {
    // Never show the previous Plan's cost while the current one loads.
    if (planCost.loading) return undefined;
    if (planCost.error) return { kind: "unavailable" };
    const read = planCost();
    return read ? runCostDisplayState(read) : undefined;
  };
  const costLine = (state: RunCostDisplayState): string | undefined => {
    if (runCostDisplayHasContent(state)) return undefined;
    return state.kind === "rated_zero"
      ? t("installStore.costRatedZero", { amount: formatUsdMicros(0) })
      : t("installStore.costNotApplicable");
  };

  const [discarding, setDiscarding] = createSignal(false);
  const discard = async () => {
    setDiscarding(true);
    try {
      await props.onDiscard?.();
    } finally {
      setDiscarding(false);
    }
  };
  // Discarding is offered only before anything was applied.
  const discardButton = () => (
    <Show when={props.onDiscard && !hasSeenApply() && !applyUnconfirmed()}>
      <Button
        type="button"
        variant="ghost"
        busy={discarding()}
        disabled={applying() || discarding()}
        onClick={() => void discard()}
      >
        {props.purpose && props.purpose !== "install" ? t("app.review.cancel") : t("installStore.discard")}
      </Button>
    </Show>
  );

  const failed = () => {
    const status = runLatest()?.status;
    return status === "failed" || status === "cancelled" || status === "expired";
  };

  createEffect(() => {
    props.onState?.(failed() || error() ? "failed" : planReady() ? "ready" : "installing");
  });

  // The first install retries against its reviewed source or retained partial
  // state. Other reviews retry via the request that created them.
  const isInstall = () => (props.purpose ?? "install") === "install";
  const canRetryApply = () => isInstall();
  const canRestart = () => Boolean(props.onRestart) && (!isInstall() || !hasSeenApply());
  const closeButton = () => (
    <Show when={props.onClose}>
      {(close) => (
        <Button type="button" variant="ghost" onClick={() => close()()}>
          {t("app.review.close")}
        </Button>
      )}
    </Show>
  );
  const runDetailsButton = (runId: string) => (
    <Button
      type={props.onOpenHeldRemovalDetails ? "button" : undefined}
      href={props.onOpenHeldRemovalDetails ? undefined : `/runs/${encodeURIComponent(runId)}`}
      disabled={isRemoval() && Boolean(props.blockedReason) && !props.onOpenHeldRemovalDetails}
      onClick={props.onOpenHeldRemovalDetails}
      variant="ghost"
      icon={<ExternalLink size={16} />}
    >
      {t("installStore.runDetails")}
    </Button>
  );

  const resourceDetails = (current: () => NonNullable<ReturnType<typeof runLatest>>) => (<>
              <details class="iv-disclosure iv-resource-disclosure" data-testid="install-resource-details"
                open={(props.purpose ?? "install") !== "install" || destructive() || (summary()?.change ?? 0) > 0}>
                <summary>{t("installStore.resourceDetails")}<ChevronDown size={16} aria-hidden="true" /></summary>
                <Show when={isReviewRun(current().type) && summary()}>
                  <dl class="iv-change-counts" aria-label={t("installStore.changes")}>
                    <div>
                      <dt>{t("installStore.createCount")}</dt>
                      <dd>{summary()?.add ?? 0}</dd>
                    </div>
                    <div>
                      <dt>{t("installStore.updateCount")}</dt>
                      <dd>{summary()?.change ?? 0}</dd>
                    </div>
                    <div>
                      <dt>{t("installStore.deleteCount")}</dt>
                      <dd>{summary()?.destroy ?? 0}</dd>
                    </div>
                  </dl>
                </Show>

                <Show when={reviewedPlanRunId()}>
                  <section data-testid="install-plan-resources">
                    <PlanResourceList resources={current().planResources ?? []} sortByAction />
                  </section>
                </Show>
              </details>
            </>);

  return (
    <section class="iv-execution" aria-labelledby="iv-review-title">
      <Show when={run.loading && !run.error && !runLatest()}>
        <div class="iv-status" role="status">
          <Spinner size={18} />
          <div>
            <strong>{t(copy().loading)}</strong>
            <span>{t(copy().loadingHint)}</span>
          </div>
        </div>
      </Show>

      {/* First read failed: say so and offer a retry. The fallback read keeps
          trying every 3s, so the review appears on its own once it loads. */}
      <Show when={run.error && !runLatest()}>
        <div class="iv-status" role="alert">
          <AlertCircle size={18} />
          <div>
            <strong>{t("run.loadFailedTitle")}</strong>
            <span>{fetchFailedMessage(run.error, t)}</span>
          </div>
          <Button
            type="button"
            variant="secondary"
            busy={run.loading}
            onClick={() => void refetch()}
          >
            {t("common.retry")}
          </Button>
          {closeButton()}
        </div>
      </Show>

      <Show when={runLatest()}>
        {(current) => (
          <>
            <div classList={{ "iv-review-head": true, "iv-visually-hidden": isInstall() && (planReady() || isApplyRun(current().type)) }}>
              <div>
                <h2 id="iv-review-title">
                  {isApplyRun(current().type)
                    ? t(copy().applying)
                    : t(copy().title)}
                </h2>
                <Show when={!isInstall() || (!planReady() && !isApplyRun(current().type))}>
                  <p>
                    {isApplyRun(current().type)
                      ? t(copy().applyingHint)
                      : t(copy().hint)}
                  </p>
                </Show>
              </div>
              <Show when={!isInstall() || (!planReady() && !isApplyRun(current().type))}>
                <Badge
                  tone={installRunStatusTone(
                    current().type,
                    current().status,
                    readinessState(),
                  )}
                >
                  {isReviewRun(current().type) && current().status === "succeeded"
                    ? t("installStore.reviewReady")
                    : runStatusLabel(current().status)}
                </Badge>
              </Show>
            </div>

            <Show when={props.showPolicyReasons && isReviewRun(current().type) ? current().policyReasons : undefined}>
              {(reasons) => <PolicyReasonList reasons={reasons()} />}
            </Show>

            <div classList={{ "iv-decision": isInstall() && (Boolean(reviewedPlanRunId()) || current().status === "waiting_approval"), "iv-execution-contents": true }}>
              <Show when={reviewedPlanRunId()}>
                <section class="iv-sheet-block" data-testid="install-plan-cost" aria-labelledby="iv-cost-title">
                  <h3 classList={{ "iv-visually-hidden": isInstall() }} id="iv-cost-title">{t("installStore.costTitle")}</h3>
                  <Show when={costState()} fallback={<Spinner size={16} />}>
                    {(state) => (
                      <>
                        <CostSummary state={state()} />
                        <Show when={costLine(state())}>
                          {(line) => <p class="iv-muted">{line()}</p>}
                        </Show>
                      </>
                    )}
                  </Show>
                </section>
              </Show>

              <Show when={isReviewRun(current().type) && (summary() || reviewedPlanRunId()) && (!isInstall() || destructive() || (summary()?.change ?? 0) > 0)}>{resourceDetails(current)}</Show>
              <Show when={current().status === "waiting_approval" && !props.blockedReasonId ? props.blockedReason : undefined}>
                {(reason) => (
                  <p class="iv-apply-reason" id="iv-approve-outdated" role="status">{reason()}</p>
                )}
              </Show>
              <Show when={current().status === "waiting_approval"}>
                <div class="iv-action-row">
                  <Button
                    type="button"
                    variant="primary"
                    busy={approving()}
                    aria-disabled={props.blockedReason ? "true" : undefined}
                    aria-describedby={props.blockedReason ? props.blockedReasonId ?? "iv-approve-outdated" : undefined}
                    onClick={() => void approve()}
                  >
                    {t("installStore.approve")}
                  </Button>
                  {runDetailsButton(current().id)}
                  <Show when={isRemoval() && props.blockedReason}>{closeButton()}</Show>
                </div>
              </Show>

              <Show when={current().type === "destroy_plan" && current().status === "waiting_approval" &&
                current().policyStatus === "pass" && current().origin?.kind !== "scheduled_uninstall"
                ? current().id : undefined} keyed>
                {(runId) => props.uninstallConnectionRecovery?.(runId, "before_approval", approving)}
              </Show>

              <Show when={planReady() && !refusedConnectionPlan() && !stalePlan()}>
                <Show when={destructive()}>
                  <div class="iv-review-warning">
                    <ShieldAlert size={20} aria-hidden="true" />
                    <div>
                      <strong>{t("installStore.confirmTitle")}</strong>
                      <p>{t("installStore.confirmHint")}</p>
                      <Checkbox
                        checked={confirmed()}
                        onChange={(event) => setConfirmed(event.currentTarget.checked)}
                        label={t("installStore.confirm")}
                      />
                    </div>
                  </div>
                </Show>
                <Show when={!props.blockedReasonId ? props.blockedReason : undefined}>
                  {(reason) => (
                    <p class="iv-apply-reason" id="iv-plan-outdated" data-testid="install-plan-outdated" role="status">{reason()}</p>
                  )}
                </Show>
                <div class="iv-action-row">
                  <Button
                    type="button"
                    variant="primary"
                    size="lg"
                    busy={applying()}
                    disabled={applyUnconfirmed() || discarding() || (destructive() && !confirmed())}
                    // Held, not disabled, while the screen changed under it:
                    // still focusable so the reason is read out; the click
                    // does nothing (install() refuses).
                    aria-disabled={props.blockedReason ? "true" : undefined}
                    aria-describedby={props.blockedReason ? props.blockedReasonId ?? "iv-plan-outdated" : undefined}
                    onClick={() => void install()}
                  >
                    {t(copy().allow)}
                  </Button>
                  {discardButton()}
                  <Show when={(props.purpose ?? "install") !== "install"}>
                    {runDetailsButton(current().id)}
                  </Show>
                </div>
              </Show>

            </div>
            <Show when={isReviewRun(current().type) && (summary() || reviewedPlanRunId()) && isInstall() && !destructive() && (summary()?.change ?? 0) === 0}>{resourceDetails(current)}</Show>

            <Show
              when={
                isReviewRun(current().type) &&
                current().status === "succeeded" &&
                !planReady()
              }
            >
              <div class="iv-error" role="alert">
                <AlertCircle size={18} aria-hidden="true" />
                <div>
                  <strong>{t(copy().blocked)}</strong>
                  <p>{t("installStore.planBlockedHint")}</p>
                  <div class="iv-action-row">
                    <Button
                      href={`/runs/${encodeURIComponent(current().id)}`}
                      variant="secondary"
                      icon={<ExternalLink size={16} />}
                    >
                      {t("installStore.runDetails")}
                    </Button>
                    {discardButton()}
                    {closeButton()}
                  </div>
                </div>
              </div>
            </Show>

            <Show
              when={
                isApplyRun(current().type) &&
                !failed() &&
                !readinessFailure() &&
                !readinessPaused() &&
                readinessState() !== "activation_failed"
              }
            >
              <div class="iv-status" role="status" aria-live="polite">
                <Spinner size={18} />
                <div>
                  <strong>
                    {current().status === "succeeded"
                      ? t("installStore.finalizing")
                      : t(copy().applying)}
                  </strong>
                  <span>
                    {current().status === "succeeded"
                      ? t("installStore.finalizingHint")
                      : t(copy().applyingHint)}
                  </span>
                </div>
              </div>
            </Show>

            <Show
              when={
                current().type === "apply" &&
                (readinessFailure() || readinessPaused())
              }
            >
              <div class="iv-error" role="alert">
                <AlertCircle size={18} aria-hidden="true" />
                <div>
                  <strong>{t(readinessPaused() ? "installStore.readinessPaused" : "installStore.readinessFailed")}</strong>
                  <Show when={readinessFailure()}>
                    {(failure) => (
                      <>
                        <p>{failure().message}</p>
                        <Show when={failure().detail}>
                          {(detail) => (
                            <details class="wb-inline-details">
                              <summary>{t("common.details")}</summary>
                              <pre class="wa-pre">{detail()}</pre>
                            </details>
                          )}
                        </Show>
                      </>
                    )}
                  </Show>
                  <div class="iv-action-row">
                    <Button
                      type="button"
                      variant="secondary"
                      onClick={retryReadiness}
                    >
                      {t(readinessPaused() ? "installStore.checkReadinessAgain" : "common.retry")}
                    </Button>
                    <Button
                      href={`/runs/${encodeURIComponent(current().id)}`}
                      variant="ghost"
                      icon={<ExternalLink size={16} />}
                    >
                      {t("installStore.runDetails")}
                    </Button>
                  </div>
                </div>
              </div>
            </Show>

            <Show when={failed()}>
              <div class="iv-error" role="alert">
                <strong>{t(copy().failed)}</strong>
                <p>{runFailureHint(current().errorCode)}</p>
                <div class="iv-action-row">
                  <Show when={!applyRequiresRecovery() && isInstall() && isApplyRun(current().type) && canRetryApply()}>
                    <Button type="button" variant="primary" busy={restarting()} onClick={() => void retryFailedInstall()}>{t("installStore.retryInstall")}</Button>
                  </Show>
                  <Show when={!applyRequiresRecovery() && isInstall() && isReviewRun(current().type)}>
                    <Button
                      type="button"
                      variant="primary"
                      busy={restarting()}
                      disabled={restarting()}
                      onClick={() => void (canRestart() ? restartWithLatestSource() : retryFailedInstall())}
                    >
                      {canRestart() ? (props.restartLabel ?? t("installStore.restartWithLatestSource")) : t("installStore.retryInstall")}
                    </Button>
                  </Show>
                  <Show when={!applyRequiresRecovery() && !isInstall() && canRestart()}>
                    <Button
                      type="button"
                      variant="primary"
                      busy={restarting()}
                      disabled={restarting()}
                      onClick={() => void restartWithLatestSource()}
                    >
                      {props.restartLabel ?? t("app.review.retry")}
                    </Button>
                  </Show>
                  <Button
                    href={`/runs/${encodeURIComponent(current().id)}`}
                    variant="secondary"
                    icon={<ExternalLink size={16} />}
                  >
                    {t("installStore.runDetails")}
                  </Button>
                  {closeButton()}
                </div>
              </div>
              <Show when={!applyRequiresRecovery() && current().status === "failed" && isAppRemovalRun(current().type) && current().id} keyed>
                {(runId) => props.uninstallConnectionRecovery?.(runId, "failed")}
              </Show>
            </Show>
          </>
        )}
      </Show>

      <Show when={runLatest()}>
        <details class="iv-advanced" classList={{ "iv-resource-disclosure": isInstall() }} onToggle={(event) => {
          if (event.currentTarget.isConnected) setLogsOpen(event.currentTarget.open);
        }}>
          <summary>{t("installStore.logs")}<Show when={isInstall()}><ChevronDown size={16} aria-hidden="true" /></Show></summary>
          <Show when={isInstall() && planReady() ? runLatest() : undefined}>
            {(current) => <Button href={`/runs/${encodeURIComponent(current().id)}`} variant="ghost" icon={<ExternalLink size={16} />}>{t("installStore.runDetails")}</Button>}
          </Show>
          <Show when={logsOpen()}>
            <Show when={logs.loading && !logLatest()}><Spinner size={16} /></Show>
            <Show when={logs.error}><p role="alert">{fetchFailedMessage(logs.error, t)}</p></Show>
            <Show when={!logs.error && logLatest()}>{(value) => <pre class="iv-log-lines" data-testid="install-run-logs">{
              value().logs.diagnostics.map((d) => `[${d.severity}] ${d.message}${d.detail ? `\n${d.detail}` : ""}`).join("\n") || t("installStore.noLogs")
            }</pre>}</Show>
          </Show>
        </details>
      </Show>

      {/* The keyed value must be the message itself; `error() && …` passed
          `true` and rendered an empty alert. */}
      <Show when={runLatest() && !readinessFailure() && error()}>
        {(message) => (
          <div class="iv-error" role="alert">
            <AlertCircle size={18} aria-hidden="true" />
            <p>{message()}</p>
            {/* An Apply whose outcome is unknown is held — never retried from
                here — but the review can close; the run detail and the app's
                history show what happened. */}
            <Show when={applyUnconfirmed() || stalePlan()}>{closeButton()}</Show>
            <Show when={applyUnconfirmed() && recoverableApply()}>
              <Button type="button" variant="secondary" busy={checkingApply()} disabled={applying() || checkingApply()} onClick={() => void recheckApply()}>
                {t("common.retry")}
              </Button>
            </Show>
          </div>
        )}
      </Show>
      <Show when={refusedConnectionPlan()} keyed>
        {(planRunId) => (
          <>
            {props.uninstallConnectionRecovery?.(planRunId, "refused")}
            {closeButton()}
          </>
        )}
      </Show>
    </section>
  );
}
