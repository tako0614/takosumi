/**
 * The install page's one attempt (TASK-0115): a thin client of the
 * install-plan coordinator behind one install screen.
 *
 * The page asks the coordinator, follows the `userAction` it returns and
 * answers with PATCH. Nothing here decides compatibility, modules or
 * connections. Reading the attempt named by the URL is a GET only; the
 * coordinator is advanced (reconcile) only after the person starts or
 * continues in this page view.
 *
 * Two decisions only: 「インストール」 starts the attempt, and the review's
 * 「許可してインストール」 applies. In between, a complete sheet is confirmed
 * on its own once the person's edits settle, which only makes a Plan
 * (nothing is created in the cloud). A change after that marks the Plan out
 * of date and prepares the install again: the attempt is discarded and a new
 * one starts with the same answers.
 *
 * Setting values live in this controller's memory and leave it only inside
 * a confirming answer; they are forgotten when the install is stopped,
 * finished or the page goes away.
 */
import { createEffect, createMemo, createSignal, on, onCleanup, untrack } from "solid-js";
import type {
  CreateGitInstallAttemptRequest,
  GitInstallPlan,
  GitInstallPlanConnectionRequirement,
  GitInstallPlanInterfaceChoice,
  GitInstallPlanInterfaceLinkRequest,
  GitInstallPlanInterfaceRequirement,
  GitInstallPlanProviderBindingRequest,
  GitInstallPlanResponse,
  GitInstallPlanReviewSummary,
  GitInstallPlanUserAction,
  PatchGitInstallPlanRequest,
} from "takosumi-contract";
import {
  answerGitInstallAttempt,
  appOwnershipAvailable,
  ControlApiError,
  createGitInstallAttempt,
  discardGitInstallAttempt,
  getGitInstallPlan,
  listConnections,
  gitPlanReconcileDelayMs,
  isImmutableSourceRevision,
  isMissingControlRoute,
  legacyInstallWorkspaceId,
  reconcileGitInstallPlan,
  resolveStableSourceTag,
  resetAppOwnershipCache,
} from "../../lib/control-api.ts";
import { randomUuid } from "../../lib/random-uuid.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { currentWorkspaceId } from "../../lib/workspace-state.ts";
import { clearCapsuleListCache } from "../../lib/capsule-list.ts";
import { t } from "../../i18n/index.ts";
import {
  installRestartReceiptKey,
  installStartReceiptKey,
  readInstallStartReceipt,
  releaseInstallStartReceipt,
  retainInstallStartReceipt,
  type ResolvedStoreVersion,
} from "./install-start-receipt.ts";
import {
  appNameValue,
  attemptBelongsHere,
  attemptPastInputs,
  attemptCreateRequest,
  attemptProblemKey,
  awaitingResubmission,
  bindingsWith,
  canAdvance,
  connectionKey,
  connectionSettingChoices,
  cloudflarePublicUrlDraft,
  isCloudflarePublicUrl,
  currentConnectionSetting,
  interfaceLinksWith,
  continueVariables,
  deriveInstallView,
  INSTALL_SCREEN_STAGES,
  overridesForBindings,
  overridesForInterfaceLinks,
  progressSignature,
  replanRequest,
  restartRequest,
  reviewSummarySheet,
  retainedBindings,
  retainedInterfaceLinks,
  sameBindings,
  sameInterfaceLinks,
  sheetVariables,
  withConnectionOverrides,
  withInterfaceOverrides,
  type ConnectionOverrides,
  type ConnectionSettingChoice,
  type ConnectionSettingOrigin,
  type InterfaceOverrides,
  type InstallCandidate,
  type InstallView,
  type VariableDrafts,
} from "./install-attempt.ts";

type ProvideInputs = Extract<GitInstallPlanUserAction, { kind: "provide_inputs" }>;

/** Delay bounds between reconcile commands; see gitPlanReconcileDelayMs. */
const RECONCILE_FLOOR_MS = 250;
const RECONCILE_CEILING_MS = 3_000;
/** Two minutes without visible progress: stop following and offer Continue. */
const STALL_LIMIT_MS = 120_000;
/** A hard bound on reconcile commands per following session. */
const MAX_FOLLOW_ROUNDS = 240;
/** Consecutive failed or retryable reconciles before the page stops and says so. */
const MAX_RECONCILE_FAILURES = 3;
/**
 * How long a discard waits out a reconcile lease (a command the page let go
 * of may still be running on the server) before it says so: about fifteen
 * seconds in all, growing between tries. The server lease itself is longer.
 */
const DISCARD_LEASE_WAITS_MS = [1_000, 2_000, 3_000, 4_000, 5_000] as const;

/**
 * How long edits must rest before the sheet is confirmed on its own, or an
 * out-of-date Plan is prepared again.
 */
const SETTLE_MS = 900;

export type InstallMutation =
  | "start"
  | "answer"
  | "continue"
  | "discard"
  | "restart"
  | "replan";

/** How the page spends time between reconcile commands (replaceable in tests). */
export interface InstallAttemptPacing {
  readonly wait?: (milliseconds: number) => Promise<void>;
  readonly now?: () => number;
}

/** A failed request whose outcome the server may still have committed. */
function outcomeUnknown(cause: unknown): boolean {
  return !(cause instanceof ControlApiError) || cause.status === 0 || cause.status >= 500;
}

function errorCode(cause: unknown): string | undefined {
  return cause instanceof ControlApiError ? cause.code : undefined;
}

function reconcileBusyWaitMs(cause: unknown): number | undefined {
  if (!(cause instanceof ControlApiError) || cause.status !== 409 ||
    cause.code !== "reconcile_in_progress") return undefined;
  const hint = (cause.details as { readonly retryAfterMs?: unknown } | undefined)?.retryAfterMs;
  return typeof hint === "number" && Number.isSafeInteger(hint) && hint > 0
    ? Math.min(hint, STALL_LIMIT_MS)
    : RECONCILE_CEILING_MS;
}

function isAbort(cause: unknown): boolean {
  return cause instanceof Error && cause.name === "AbortError";
}

/** The server is still running a command for this attempt after the bounded wait. */
class InstallAttemptStillProcessingError extends Error {
  constructor() {
    super("The install attempt is still being processed");
    this.name = "InstallAttemptStillProcessingError";
  }
}

/** A fresh account has no legacy route when stable resolution is unavailable. */
class SourceRefRequiredError extends Error {
  constructor() {
    super("Stable source resolution is unavailable for this account");
    this.name = "SourceRefRequiredError";
  }
}

async function resolveStoreVersion(workspaceId: string | undefined, url: string): Promise<ResolvedStoreVersion> {
  try {
    const resolved = await resolveStableSourceTag(workspaceId, url);
    if (!isImmutableSourceRevision(resolved.commit)) {
      throw new ControlApiError(
        502,
        "invalid_stable_source_tag_response",
        "Stable source tag resolution did not return an immutable commit.",
      );
    }
    return resolved;
  } catch (cause) {
    if (!workspaceId && isMissingControlRoute(cause)) {
      throw new SourceRefRequiredError();
    }
    throw cause;
  }
}

/**
 * Discard one attempt. A newer generation (it moved on while the person
 * decided) is read again; a reconcile lease still held by an abandoned
 * command is waited out for a bounded time, after which the person is told
 * it is still processing. An unknown outcome is checked by GET only.
 */
async function discardInstallAttempt(
  plan: GitInstallPlan,
  pause: (milliseconds: number) => Promise<void> = (milliseconds) =>
    new Promise((resolve) => setTimeout(resolve, milliseconds)),
  isCurrent: () => boolean = () => true,
): Promise<GitInstallPlanResponse | undefined> {
  const scope = { isCurrent };
  let expected = plan.generation;
  const confirmedDiscard = (reply: GitInstallPlanResponse | undefined) => {
    const saved = reply?.installPlan;
    // Invalidation explains why the prior attempt cannot advance; the
    // stored terminal phase establishes that discarding it succeeded.
    return saved?.phase === "discarded" && saved.id === plan.id &&
      saved.createdBy === plan.createdBy && saved.workspaceId === plan.workspaceId &&
      saved.mode === plan.mode && saved.operation === plan.operation &&
      Number.isSafeInteger(saved.generation) && saved.generation > expected ? reply : undefined;
  };
  let leaseWaits = 0;
  let conflicts = 0;
  while (isCurrent()) {
    try {
      const discarded = confirmedDiscard(await discardGitInstallAttempt(plan.id, expected, scope));
      if (discarded) return discarded;
      throw new Error("Discard response did not confirm the saved attempt");
    } catch (cause) {
      if (!isCurrent()) return undefined;
      if (outcomeUnknown(cause)) {
        const saved = await getGitInstallPlan(plan.id, scope).catch(() => undefined);
        if (!isCurrent()) return undefined;
        const discarded = confirmedDiscard(saved);
        if (discarded) return discarded;
        throw cause;
      }
      const code = errorCode(cause);
      if (code === "reconcile_in_progress") {
        const waitMs = DISCARD_LEASE_WAITS_MS[leaseWaits];
        if (waitMs === undefined) throw new InstallAttemptStillProcessingError();
        leaseWaits += 1;
        await pause(waitMs);
      } else if (code !== "install_plan_generation_conflict" || ++conflicts > DISCARD_LEASE_WAITS_MS.length) {
        throw cause;
      }
      if (!isCurrent()) return undefined;
      const saved = await getGitInstallPlan(plan.id, scope);
      const discarded = confirmedDiscard(saved);
      if (discarded) return discarded;
      expected = saved.installPlan.generation;
    }
  }
  return undefined;
}

/** Localized words for a failed install request. */
export function installErrorMessage(cause: unknown): string {
  if (cause instanceof SourceRefRequiredError) {
    return t("installStore.error.sourceRefRequired");
  }
  if (cause instanceof InstallAttemptStillProcessingError) {
    return t("installStore.error.stillProcessing");
  }
  if (cause instanceof ControlApiError) {
    switch (cause.code) {
      case "install_plan_generation_conflict":
      case "reconcile_in_progress":
      case "install_plan_not_awaiting_input":
        return t("installStore.error.changed");
      case "install_attempt_invalid":
        return t(attemptProblemKey(cause.reason));
      case "install_inputs_incomplete":
        if (cause.reason === "interface_choice_required") return t("installStore.applyWait.interfaces");
        return cause.reason === "capsule_name_conflict"
          ? t("installStore.problem.nameTaken")
          : t("installStore.error.connectionsMissing");
      case "install_inputs_resubmission_only":
        return t("installStore.problem.resubmit");
      case "install_attempt_applied":
        return t("installStore.error.alreadyInstalled");
      case "install_attempt_discard_refused":
        return t("installStore.error.discardRefused");
      case "provider_binding_invalid":
        return t("installStore.problem.connection");
      case "interface_candidate_unavailable":
        return t("installStore.applyWait.interfaces");
      case "install_module_unavailable":
      case "install_module_required":
        return t("installStore.problem.module");
      default:
        if (
          cause.code === "invalid_request" &&
          cause.reason?.startsWith("install_variable_")
        ) {
          return t("installStore.error.settingsInvalid");
        }
    }
  }
  return friendlyError(cause, t).message;
}

export interface InstallAttemptOptions {
  readonly principalId: string;
  readonly accountId: string;
  /** The attempt the URL names, if any. */
  readonly attemptId: () => string | undefined;
  /** Put a new attempt's id into the URL. */
  readonly onStarted: (attemptId: string) => void;
  /** Take the attempt out of the URL; the page shows the same app again. */
  readonly onLeft: (plan: GitInstallPlan) => void;
  readonly pacing?: InstallAttemptPacing;
  /** How long edits rest before confirming or preparing again (tests shorten it). */
  readonly settleMs?: number;
  /**
   * The app comes from a Store listing (the page's own link says so), so an
   * emptied version means its newest release rather than the default branch.
   */
  readonly fromStore?: () => boolean;
}

export function useInstallAttempt(options: InstallAttemptOptions) {
  const [response, setResponse] = createSignal<GitInstallPlanResponse>();
  const [loading, setLoading] = createSignal(false);
  const [loadFailed, setLoadFailed] = createSignal(false);
  const [driving, setDriving] = createSignal(false);
  const [mutating, setMutating] = createSignal<InstallMutation>();
  const [confirming, setConfirming] = createSignal(false);
  const [error, setError] = createSignal<string>();
  const [drafts, setDrafts] = createSignal<VariableDrafts>({});
  const [nameDraft, setNameDraftSignal] = createSignal<string>();
  /** The name field has typing not yet left (Enter or blur). */
  const [nameEditing, setNameEditing] = createSignal(false);
  /** A version being typed, before it is left (Enter or blur). */
  const [versionDraft, setVersionDraftSignal] = createSignal<string>();
  /** Typed settings not yet left (Enter or blur); a choice counts at once. */
  const [settingsEditing, setSettingsEditing] = createSignal<ReadonlySet<string>>(new Set());
  // A pinned ref alone does not say that the person selected the Store default.
  const [acceptedLatest, setAcceptedLatest] = createSignal<{
    readonly attemptId: string;
    readonly version: ResolvedStoreVersion;
  }>();
  const resolvedVersion = createMemo(() => {
    const current = response()?.installPlan;
    const latest = acceptedLatest();
    return current && latest?.attemptId === current.id && latest.version.commit === current.source.ref
      ? latest.version
      : undefined;
  });
  const latestSelected = () => resolvedVersion() !== undefined;
  const [settingsChoices, setSettingsChoices] = createSignal<{
    readonly context: string; readonly choices: readonly ConnectionSettingChoice[];
  }>();
  const [settingsChoicesLoading, setSettingsChoicesLoading] = createSignal(false);
  let settingsRead = 0;
  const settingsContext = (): string | undefined => {
    const current = response();
    if (disposed || !current || current.userAction.kind !== "provide_inputs" || locked() ||
      current.installPlan.createdBy !== options.principalId || current.installPlan.id !== options.attemptId()) return undefined;
    return JSON.stringify([epoch, options.principalId, current.installPlan.id, current.installPlan.generation,
      current.installPlan.createdBy, current.installPlan.workspaceId,
      current.userAction.name.current,
      current.userAction.variables.map((field) => [field.name, field.publicEndpoint]),
      current.userAction.connections.map((row) => [connectionKey(row), row.selectedConnectionId ?? "",
        row.candidates.map((candidate) => [candidate.id, candidate.status])])]);
  };
  const connectionSettings = () => {
    const held = settingsChoices();
    const context = settingsContext();
    return held && context !== undefined && held.context === context ? held.choices : [];
  };
  const invalidatePublicUrls = () => setDrafts((held) => Object.fromEntries(Object.entries(held).map(([name, draft]) => [name,
    draft.publicEndpoint ? { ...draft, publicEndpoint: { ...draft.publicEndpoint, confirmed: false } } : draft])));
  const loadConnectionSettings = async () => {
    const current = response();
    const context = settingsContext();
    if (!context || current?.userAction.kind !== "provide_inputs") return;
    const read = ++settingsRead;
    setSettingsChoices(undefined);
    if (!awaitingResubmission(current.userAction)) invalidatePublicUrls();
    setSettingsChoicesLoading(true);
    const ids = [...new Set(current.userAction.connections.flatMap((row) =>
      row.candidates.some((candidate) => candidate.id === row.selectedConnectionId && candidate.status === "verified")
        ? [row.selectedConnectionId!] : []))];
    try {
      const rows = (ids.length ? await listConnections(current.installPlan.workspaceId).catch(() => []) : [])
        .filter((row) => ids.includes(row.id));
      if (!disposed && read === settingsRead && settingsContext() === context) {
        setSettingsChoices({ context, choices: connectionSettingChoices(current.userAction.connections,
          rows, current.installPlan.createdBy, current.installPlan.workspaceId) });
      }
    } finally {
      if (!disposed && read === settingsRead) setSettingsChoicesLoading(false);
    }
  };
  const applyConnectionSettings = (name: string, choice: ConnectionSettingChoice): boolean => {
    const current = response();
    if (locked() || current?.userAction.kind !== "provide_inputs" || awaitingResubmission(current.userAction) ||
      !connectionSettings().includes(choice)) return false;
    const variable = current.userAction.variables.find((field) => field.name === name);
    if (!variable || variable.type !== "json" || variable.sensitive || variable.defaultValue !== undefined || variable.derivedDefault) return false;
    const draft = drafts()[name];
    if (draft?.value && (!draft.connectionSetting || currentConnectionSetting(current.userAction.connections, draft.connectionSetting))) return false;
    setDraft(name, JSON.stringify(choice.value), { connectionSetting: {
      requirementKey: choice.requirementKey, connectionId: choice.connectionId,
    } });
    return true;
  };

  /** The last sheet the coordinator asked for, kept while it moves past it. */
  const [sheet, setSheet] = createSignal<ProvideInputs>();
  /** Committed choices on a GET-only reopen; never treated as live candidates. */
  const [reviewSummary, setReviewSummary] = createSignal<GitInstallPlanReviewSummary>();
  /** Connections chosen after the sheet went behind; the next attempt uses them. */
  const [overrides, setOverrides] = createSignal<ConnectionOverrides>({});
  /** Linked app edits made after the Plan, kept until the replacement receives them. */
  const [interfaceOverrides, setInterfaceOverrides] = createSignal<InterfaceOverrides>({});
  const [interfaceLinksToSend, setInterfaceLinksToSend] = createSignal<readonly GitInstallPlanInterfaceLinkRequest[]>();
  /** A failed answer waits for Continue or another choice, never an automatic retry. */
  const [interfaceSendBlocked, setInterfaceSendBlocked] = createSignal(false);
  /** A version typed for the next attempt (a version is read by a new attempt). */
  const [refDraft, setRefDraft] = createSignal<string>();
  /** Bumped by every edit the person makes. */
  const [editVersion, setEditVersion] = createSignal(0);
  /** The person acted in this page view; a complete sheet may be confirmed. */
  const [armed, setArmed] = createSignal(false);
  /** `editVersion` when this attempt's Plan was asked for. */
  const [planVersion, setPlanVersion] = createSignal<number>();
  /** The install is being prepared again until its new Plan (or the person) is needed. */
  const [replanning, setReplanning] = createSignal(false);
  /** An Apply started: the answers it applies can no longer change here. */
  const [answersLocked, setLocked] = createSignal(false);
  /** Pending saved-review reads hold edits without permanently locking a fresh Plan. */
  const [reviewHolds, setReviewHolds] = createSignal<ReadonlySet<symbol>>(new Set());
  const reviewHeld = () => reviewHolds().size > 0;
  const locked = () => answersLocked() || reviewHeld();
  const holdReview = () => {
    const token = Symbol();
    setReviewHolds((held) => new Set([...held, token]));
    return () => setReviewHolds((held) => {
      if (!held.has(token)) return held;
      const next = new Set(held);
      next.delete(token);
      return next;
    });
  };
  /** Preparing again did not go through; Continue tries it again. */
  const [replanStalled, setReplanStalled] = createSignal(false);
  /**
   * The connections the person chose that the new attempt did not start
   * with (they changed them while its start was being sent again): its
   * sheet receives them before it is confirmed.
   */
  const [bindingsToSend, setBindingsToSend] =
    createSignal<readonly GitInstallPlanProviderBindingRequest[]>();
  const settleMs = options.settleMs ?? SETTLE_MS;
  /** The attempt and edit a confirmation was sent for on its own, never twice. */
  let autoSentFor: string | undefined;
  /** The edit the last preparation-again covered, never prepared twice. */
  let replannedVersion = -1;
  /**
   * `editVersion` when the earliest confirmation whose outcome is not known
   * yet was sent. A read that shows the attempt moved past its sheet adopts
   * it, so a confirmation whose answer was lost still dates its Plan.
   */
  let unconfirmedPlanVersion: number | undefined;
  /** `editVersion` when this page began following the attempt it holds. */
  let attemptBaseVersion = 0;
  /** The attempt preparing-again discarded before its replacement started. */
  let replanDiscarded: string | undefined;
  /**
   * The replacement whose start could not be confirmed: it is sent again
   * exactly as it was (and so with its idempotency key), never a new one
   * beside it that could leave the first behind.
   */
  let pendingReplan:
    | {
        readonly workspaceId?: string;
        readonly request: CreateGitInstallAttemptRequest;
        readonly name: string;
        readonly refText?: string;
        readonly latest?: ResolvedStoreVersion;
        readonly keepAutomaticConnections: boolean;
      }
    | undefined;

  const now = options.pacing?.now ?? (() => Date.now());
  const wait = options.pacing?.wait ??
    ((milliseconds: number) => new Promise<void>((resolve) => setTimeout(resolve, milliseconds)));

  let disposed = false;
  /** Only a page entered in an old Workspace context is bound to its selection. */
  let legacyWorkspaceContext: string | undefined;
  /** The old selector may be empty when the install discovers/creates its context. */
  let legacyWorkspaceSelection: string | undefined;
  /** Bumped whenever the attempt or workspace this page follows changes. */
  let epoch = 0;
  let driveRun: Promise<void> | undefined;
  let driveAbort: AbortController | undefined;
  let stopRequested = false;
  let wake: (() => void) | undefined;
  /** The sheet answer in flight, so Review can wait for it instead of failing. */
  let answerRun: Promise<unknown> | undefined;
  let answerAbort: AbortController | undefined;
  /** An unconfirmed start keeps its key and the release already sent to the server. */
  let pendingStart:
    | {
        readonly workspaceId?: string;
        readonly body: string;
        readonly key: string;
      readonly storageKey?: string;
        readonly latest?: ResolvedStoreVersion;
      }
    | undefined;

  /** Stop following now and abort any outstanding coordinator requests. */
  const halt = () => {
    stopRequested = true;
    driveAbort?.abort();
    answerAbort?.abort();
    wake?.();
  };

  onCleanup(() => {
    disposed = true;
    halt();
  });

  /** The URL names an attempt that has not been read (or refused) yet. */
  const awaitingLoad = () =>
    Boolean(options.attemptId()) && !response() && !loadFailed();

  /**
   * The Plan asked for no longer matches what the person chose: they changed
   * something after it was asked for, or chose another version.
   */
  const outdated = createMemo(() => {
    if (refDraft() !== undefined || (replanDiscarded !== undefined && replanStalled())) return true;
    const asked = planVersion();
    return asked !== undefined && editVersion() > asked &&
      attemptPastInputs(response()?.installPlan.phase);
  });

  /** A name, version or typed setting is still being typed in. */
  const editing = () =>
    nameEditing() || versionDraft() !== undefined || settingsEditing().size > 0;

  /** The typed app name is not one the API accepts (and differs from the current one). */
  const nameInvalid = () => {
    const typed = nameDraft()?.trim();
    const current = sheet()?.name.current ?? response()?.installPlan.capsule.name;
    return typed !== undefined && typed !== current && !appNameValue(typed);
  };

  const restartReceiptKey = (plan: GitInstallPlan, request = restartRequest(plan)) => installRestartReceiptKey(
    [options.principalId, options.accountId, legacyWorkspaceContext], plan.id, request,
  );

  const view = createMemo<InstallView>(() => {
    const current = mutating();
    const held = response();
    const derived = deriveInstallView(held, {
      starting: current === "start",
      driving: driving(),
      mutating: current !== undefined && current !== "answer",
      answering: current === "answer",
      loading: awaitingLoad(),
      loadFailed: loadFailed(),
      drafts: drafts(),
      name: nameDraft(),
      armed: armed(),
      confirming: confirming() || current === "continue",
      outdated: outdated(),
      replanning: replanning(),
      replanStalled: replanStalled(),
      editing: editing(),
      nameInvalid: nameInvalid(),
      answersKept: sheet() !== undefined,
    });
    if (derived.stage === "discarded" && held) {
      const storageKey = restartReceiptKey(held.installPlan);
      if (current === "restart" || pendingStart?.storageKey === storageKey || readInstallStartReceipt(storageKey)) {
        return { ...derived, primary: "restart", primaryBlocked: current !== undefined };
      }
    }
    return { ...derived, canDiscard: derived.canDiscard && !reviewHeld() };
  });

  /** The connection rows as the person last chose them. */
  const connectionRows = createMemo(() => {
    const retained = sheet();
    return retained ? withConnectionOverrides(retained.connections, overrides()) : [];
  });
  const interfaceRows = createMemo(() => {
    const retained = sheet();
    return retained ? withInterfaceOverrides(retained.interfaces, interfaceOverrides()) : [];
  });

  const clearCaches = (workspaceId?: string) => {
    resetAppOwnershipCache();
    clearCapsuleListCache(workspaceId);
  };

  const forgetInputs = () => {
    setDrafts({});
    ++settingsRead;
    setSettingsChoices(undefined);
    setSettingsChoicesLoading(false);
    setNameDraftSignal(undefined);
    setNameEditing(false);
    setVersionDraftSignal(undefined);
    setSettingsEditing(new Set<string>());
  };

  /** Everything this page view kept for one install, values included. */
  const forgetSession = () => {
    forgetInputs();
    setSheet(undefined);
    setReviewSummary(undefined);
    setOverrides({});
    setInterfaceOverrides({});
    setInterfaceLinksToSend(undefined);
    setInterfaceSendBlocked(false);
    setRefDraft(undefined);
    setPlanVersion(undefined);
    setReplanning(false);
    setReplanStalled(false);
    setBindingsToSend(undefined);
    setArmed(false);
    setLocked(false);
    autoSentFor = undefined;
    unconfirmedPlanVersion = undefined;
    replanDiscarded = undefined;
    pendingReplan = undefined;
  };

  /** The person changed something: count it, and let the page act on it. */
  const edited = () => {
    setEditVersion((value) => value + 1);
    setArmed(true);
  };

  /**
   * Accept a coordinator answer only for the attempt this page follows.
   * Returns the response the page now holds: an answer older than the one
   * held (a slow read overtaken by a newer answer) is ignored.
   */
  const accept = (
    next: GitInstallPlanResponse,
    expectedEpoch: number,
  ): GitInstallPlanResponse | undefined => {
    if (disposed || expectedEpoch !== epoch ||
      (legacyWorkspaceContext && currentWorkspaceId() !== legacyWorkspaceSelection)) return undefined;
    const held = response();
    const attemptId = held?.installPlan.id ?? untrack(options.attemptId);
    if (
      !attemptId ||
      !attemptBelongsHere(next, {
        attemptId,
        workspaceId: legacyWorkspaceContext,
        principalId: options.principalId,
      })
    ) {
      return undefined;
    }
    if (held && next.installPlan.generation < held.installPlan.generation) return held;
    if (next.installPlan.capsuleId && !held?.installPlan.capsuleId) {
      clearCaches(next.installPlan.workspaceId);
    }
    // The sheet is kept while the coordinator moves past it, so the screen
    // keeps showing (and editing) what the person chose. A fresh sheet is
    // the coordinator's word again: no Plan was asked for from it yet.
    if (next.userAction.kind === "provide_inputs") {
      setSheet(next.userAction);
      setReviewSummary(undefined);
      // Connections chosen but not yet received stay shown until they are.
      const unsent = untrack(bindingsToSend);
      setOverrides(unsent ? overridesForBindings(next.userAction.connections, unsent) : {});
      const pendingLinks = untrack(interfaceLinksToSend);
      const requirementKeys = new Set(next.userAction.interfaces.map((requirement) => requirement.requirementKey));
      const unsentLinks = pendingLinks?.filter((link) => requirementKeys.has(link.requirementKey));
      if (pendingLinks && unsentLinks && !sameInterfaceLinks(pendingLinks, unsentLinks)) setInterfaceLinksToSend(unsentLinks);
      setInterfaceOverrides(unsentLinks ? overridesForInterfaceLinks(next.userAction.interfaces, unsentLinks) : {});
      // A field the new sheet no longer has can never be left: stop waiting for it.
      const names = new Set(sheetVariables(next.userAction).map((variable) => variable.name));
      setSettingsEditing((current) => {
        const kept = [...current].filter((name) => names.has(name));
        return kept.length === current.size ? current : new Set(kept);
      });
      setPlanVersion(undefined);
      // Still asking for the sheet: no confirmation went through.
      unconfirmedPlanVersion = undefined;
    } else if (attemptPastInputs(next.installPlan.phase)) {
      if (!untrack(sheet) && next.reviewSummary) {
        const hydrated = reviewSummarySheet(next.reviewSummary);
        setSheet(hydrated.sheet);
        setDrafts(hydrated.drafts);
        setReviewSummary(next.reviewSummary);
      }
      // Past the sheet with no answer that dated the Plan (a lost answer, or
      // an attempt opened again): date it by the earliest confirmation that
      // may have made it, or else by when this page began following it, so
      // any later edit marks it out of date (never the other way round).
      if (untrack(planVersion) === undefined) {
        setPlanVersion(unconfirmedPlanVersion ?? attemptBaseVersion);
        unconfirmedPlanVersion = undefined;
      }
    }
    setResponse(next);
    setLoadFailed(false);
    return next;
  };

  // The URL names the attempt; reading it never advances or answers it.
  createEffect(
    on([options.attemptId, currentWorkspaceId], ([attemptId, workspaceId]) => {
      const held = untrack(response);
      if (held && legacyWorkspaceContext && legacyWorkspaceSelection !== workspaceId) {
        // Never let an attempt keep writing under a workspace the person left.
        epoch += 1;
        halt();
        setResponse(undefined);
        setAcceptedLatest(undefined);
        forgetSession();
        setError(undefined);
        options.onLeft(held.installPlan);
        return;
      }
      if (attemptId && held?.installPlan.id === attemptId) return;
      epoch += 1;
      halt();
      setResponse(undefined);
      setAcceptedLatest(undefined);
      setLoadFailed(false);
      setError(undefined);
      forgetSession();
      if (!attemptId) return;
      legacyWorkspaceContext = undefined;
      legacyWorkspaceSelection = workspaceId;
      attemptBaseVersion = untrack(editVersion);
      const expected = epoch;
      const controller = new AbortController();
      const isCurrent = () => !disposed && expected === epoch;
      onCleanup(() => controller.abort());
      setLoading(true);
      Promise.all([
        getGitInstallPlan(attemptId, { signal: controller.signal, isCurrent }),
        appOwnershipAvailable(controller.signal),
      ])
        .then(([next, personal]) => {
          if (!isCurrent()) return;
          legacyWorkspaceContext = personal ? undefined : workspaceId || undefined;
          if (!accept(next, expected)) setLoadFailed(true);
        })
        .catch(() => {
          if (isCurrent()) setLoadFailed(true);
        })
        .finally(() => {
          if (isCurrent()) setLoading(false);
        });
    }),
  );

  /** A pause between reconcile commands that Stop can cut short. */
  const pause = (milliseconds: number) =>
    new Promise<void>((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        wake = undefined;
        resolve();
      };
      wake = finish;
      void wait(milliseconds).then(finish, finish);
    });

  /**
   * Follow the coordinator while it works on its own (`wait`), or try a step
   * again (`retry` without `restart`). Progress is a visible change of phase,
   * action or evidence — never the generation alone, which every claim
   * bumps. Without progress the pause grows to the ceiling, and after the
   * stall limit (or the round bound) the page stops and offers Continue.
   */
  const drive = () => {
    const current = response();
    if (driveRun || disposed || !current || !canAdvance(current)) return;
    stopRequested = false;
    const expected = epoch;
    const controller = new AbortController();
    driveAbort = controller;
    const scope = {
      signal: controller.signal,
      isCurrent: () => !disposed && !stopRequested && expected === epoch,
    };
    setDriving(true);
    setError(undefined);
    driveRun = (async () => {
      let stalled = 0;
      let failures = 0;
      let rounds = 0;
      let lastProgressAt = now();
      let observeUntil: number | undefined;
      try {
        while (!disposed && !stopRequested && expected === epoch) {
          const before = response();
          if (!before || !canAdvance(before)) break;
          if (rounds >= MAX_FOLLOW_ROUNDS || now() - lastProgressAt >= STALL_LIMIT_MS) break;
          rounds += 1;
          const observing = observeUntil !== undefined;
          const read = () => getGitInstallPlan(before.installPlan.id, scope);
          let next: GitInstallPlanResponse | undefined;
          let failed: unknown;
          try {
            next = observing
              ? await read()
              : await reconcileGitInstallPlan(before.installPlan.id, { ...scope, boundResponse: true });
          } catch (cause) {
            if (controller.signal.aborted || isAbort(cause)) break;
            failed = cause;
            if (!observing) next = await read().catch(() => undefined);
          }
          if (!scope.isCurrent()) break;
          const held = next ? accept(next, expected) : response();
          if (next && !held) break;
          const after = held ?? before;
          const progressed = progressSignature(after) !== progressSignature(before);
          const busyWait = reconcileBusyWaitMs(failed);
          const busyObserved = busyWait !== undefined && next === held && next !== undefined;
          const transportUnconfirmed = failed !== undefined &&
            (outcomeUnknown(failed) || errorCode(failed) === "request_timeout");
          if (progressed) {
            stalled = 0;
            lastProgressAt = now();
            observeUntil = undefined;
          } else {
            stalled += 1;
            // A busy response proves another reconcile holds the command.
            // Follow the saved attempt until it moves or the wait hint ends.
            if (busyObserved) observeUntil = now() + busyWait;
            // A lost response leaves the command's outcome unknown. Read
            // until it advances or the stall limit returns control to the person.
            else if (!observing && transportUnconfirmed) observeUntil = lastProgressAt + STALL_LIMIT_MS;
            else if (observeUntil !== undefined && next === held && next && now() >= observeUntil) {
              observeUntil = undefined;
            }
          }
          const retryable = !observing && after.userAction.kind === "retry" && !after.userAction.restart;
          // Temporary read failures during observation keep its existing bound.
          failures = !progressed && !busyObserved && !transportUnconfirmed && (failed !== undefined || retryable) ? failures + 1 : 0;
          if (failures >= MAX_RECONCILE_FAILURES) {
            if (failed !== undefined) setError(installErrorMessage(failed));
            break;
          }
          if (stopRequested || !canAdvance(after)) break;
          await pause(
            gitPlanReconcileDelayMs({
              stalledRounds: Math.max(stalled, failures),
              minDelayMs: RECONCILE_FLOOR_MS,
              maxDelayMs: RECONCILE_CEILING_MS,
              jitter: Math.random(),
            }),
          );
        }
      } finally {
        driveRun = undefined;
        if (driveAbort === controller) driveAbort = undefined;
        wake = undefined;
        if (!disposed) setDriving(false);
      }
    })();
  };

  /** Stop following and wait until no reconcile command is in flight. */
  const stopDriving = async () => {
    halt();
    await driveRun?.catch(() => undefined);
  };

  const refresh = async (
    expected = epoch,
    readOptions: { signal?: AbortSignal; ownsRead?: () => boolean; retryTransient?: boolean } = {},
  ): Promise<GitInstallPlanResponse | undefined> => {
    const current = response();
    if (!current) return undefined;
    const { signal, ownsRead, retryTransient } = readOptions;
    const isCurrent = () => !disposed && expected === epoch && (ownsRead?.() ?? true);
    try {
      const fresh = await getGitInstallPlan(current.installPlan.id, { signal, isCurrent, retryTransient });
      return isCurrent() ? accept(fresh, expected) : undefined;
    } catch {
      return undefined;
    }
  };

  const pendingInstallKey = (workspaceId: string | undefined, body: string, storageKey?: string) =>
    pendingStart && pendingStart.workspaceId === workspaceId && pendingStart.body === body && pendingStart.storageKey === storageKey
      ? pendingStart.key : undefined;

  /** POST one attempt; an unconfirmed POST is resent with the same key. */
  const postAttempt = async (
    workspaceId: string | undefined,
    request: CreateGitInstallAttemptRequest,
    isCurrent: () => boolean,
    latest?: ResolvedStoreVersion,
    receipt?: { readonly key: string; readonly replay: boolean; readonly storageKey: string },
  ): Promise<GitInstallPlanResponse> => {
    const body = JSON.stringify(request);
    const key = receipt?.key ?? pendingInstallKey(workspaceId, body) ?? randomUuid();
    pendingStart = { workspaceId, body, key, latest, storageKey: receipt?.storageKey };
    try {
      const created = await createGitInstallAttempt(workspaceId, request, key, {
        isCurrent,
        ...(receipt
          ? { beforeDispatch: () => retainInstallStartReceipt(receipt.storageKey, { key, ...(latest ? { latest } : {}) }) }
          : {}),
      });
      // A success status can reach the browser even when the receipt body is
      // lost. Keep the same key and pinned source until a receipt arrives.
      if (typeof created?.installPlan?.id !== "string" || !created.installPlan.id ||
        typeof created.userAction?.kind !== "string") {
        throw new ControlApiError(0, "install_attempt_unconfirmed", "The install attempt could not be confirmed.", undefined, true);
      }
      pendingStart = undefined;
      return created;
    } catch (cause) {
      if (!receipt?.replay && !outcomeUnknown(cause)) pendingStart = undefined;
      throw cause;
    }
  };

  const adoptNewAttempt = (
    created: GitInstallPlanResponse,
    expected: number,
    adoptOptions: { readonly keepAnswers?: boolean; readonly latest?: ResolvedStoreVersion } = {},
  ): boolean => {
    if (disposed || expected !== epoch ||
      (legacyWorkspaceContext && currentWorkspaceId() !== legacyWorkspaceSelection)) return false;
    if (
      !attemptBelongsHere(created, {
        attemptId: created.installPlan.id,
        workspaceId: legacyWorkspaceContext,
        principalId: options.principalId,
      })
    ) {
      setError(t("installStore.error.unavailable"));
      return false;
    }
    // Preparing again keeps the person's answers (and the sheet they see)
    // for the new attempt; anything else starts from nothing.
    if (!adoptOptions.keepAnswers) forgetSession();
    else if (reviewSummary()) {
      // A committed review belongs to its old attempt. Keep only public
      // drafts while the replacement obtains its own candidate/input sheet.
      setReviewSummary(undefined);
      setSheet(undefined);
    }
    setPlanVersion(undefined);
    unconfirmedPlanVersion = undefined;
    attemptBaseVersion = untrack(editVersion);
    setAcceptedLatest(adoptOptions.latest
      ? { attemptId: created.installPlan.id, version: adoptOptions.latest }
      : undefined);
    setResponse(created);
    // An idempotent start may return the attempt after it already reached
    // its sheet. Adopt that sheet just as a later GET or PATCH response.
    if (created.userAction.kind === "provide_inputs") accept(created, expected);
    setLoadFailed(false);
    setArmed(true);
    options.onStarted(created.installPlan.id);
    drive();
    return true;
  };

  const startWithReceipt = async ({
    workspaceId, request, storageKey, retainedKey, latest, expected, isCurrent,
  }: {
    readonly workspaceId: string | undefined;
    readonly request: CreateGitInstallAttemptRequest;
    readonly storageKey: string;
    readonly retainedKey?: string;
    readonly latest?: ResolvedStoreVersion;
    readonly expected: number;
    readonly isCurrent: () => boolean;
  }): Promise<boolean> => {
    const previousKey = retainedKey ?? pendingInstallKey(workspaceId, JSON.stringify(request), storageKey);
    const key = previousKey ?? randomUuid();
    try {
      const created = await postAttempt(workspaceId, request, isCurrent, latest, {
        key, replay: previousKey !== undefined, storageKey,
      });
      if (!isCurrent() || !adoptNewAttempt(created, expected, { latest })) return false;
      releaseInstallStartReceipt(storageKey, key);
      return true;
    } catch (cause) {
      // A refusal of a replay does not resolve whether the first POST committed.
      if (!previousKey && isCurrent() && !outcomeUnknown(cause)) releaseInstallStartReceipt(storageKey, key);
      throw cause;
    }
  };

  /** Install: the only place an attempt begins. */
  const start = async (
    candidate: InstallCandidate,
    startOptions: { readonly fromStore: boolean; readonly isCurrent?: () => boolean },
  ): Promise<void> => {
    // An attempt the URL already names (even one still loading) is the one
    // this page follows; Install never starts a second beside it.
    if (mutating() || response() || untrack(options.attemptId) || startOptions.isCurrent?.() === false) return;
    let expected = epoch;
    const stillOpening = () => !disposed && expected === epoch && !untrack(options.attemptId) &&
      (startOptions.isCurrent?.() ?? true);
    setMutating("start");
    setError(undefined);
    try {
      // The mount's initial URL effect runs after the first microtask. Let it
      // establish this page's epoch before a fast POST can resolve.
      await Promise.resolve();
      expected = epoch;
      const selectedWorkspace = currentWorkspaceId();
      const workspaceId = await legacyInstallWorkspaceId(selectedWorkspace || undefined, { isCurrent: stillOpening });
      const stillStartingHere = () => stillOpening() &&
        (!workspaceId || currentWorkspaceId() === selectedWorkspace);
      if (!stillStartingHere()) return;
      legacyWorkspaceContext = workspaceId;
      legacyWorkspaceSelection = selectedWorkspace;
      const ref = candidate.ref.trim();
      const storeLatest = startOptions.fromStore && !ref;
      const storageKey = installStartReceiptKey(
        [options.principalId, options.accountId, workspaceId],
        startOptions.fromStore,
        attemptCreateRequest(candidate),
      );
      const saved = readInstallStartReceipt(storageKey);
      const retained = saved && Boolean(saved.latest) === storeLatest ? saved : undefined;
      let latest = retained?.latest;
      if (storeLatest && !latest) {
        const pending = pendingStart;
        // Retry an unconfirmed start with its original release if the rest of
        // the request still matches. A fresh start resolves the current release.
        if (pending?.latest && pending.workspaceId === workspaceId && pending.storageKey === storageKey) {
          const pinned = attemptCreateRequest({ ...candidate, ref: pending.latest.commit });
          if (JSON.stringify(pinned) === pending.body) latest = pending.latest;
        }
        latest ??= await resolveStoreVersion(workspaceId, candidate.url);
      }
      if (!stillStartingHere()) return;
      const request = attemptCreateRequest({ ...candidate, ref: latest?.commit ?? ref });
      await startWithReceipt({
        workspaceId, request, storageKey, retainedKey: retained?.key, latest, expected, isCurrent: stillStartingHere,
      });
    } catch (cause) {
      if (stillOpening()) setError(installErrorMessage(cause));
    } finally {
      if (!disposed) setMutating(undefined);
    }
  };

  /**
   * 「続ける」: continue a paused attempt, try a step again, confirm a
   * complete sheet that was waiting for the person (a reopened attempt, or a
   * confirmation that did not go through), prepare the install again after
   * that failed, or try a Plan that failed again with the same answers.
   */
  const resume = () => {
    if (mutating() || reviewHeld()) return;
    setArmed(true);
    if (interfaceLinksToSend() !== undefined && response()?.userAction.kind === "provide_inputs") {
      setInterfaceSendBlocked(false);
      return;
    }
    if (replanStalled()) {
      void replan();
      return;
    }
    const current = response();
    if (current && view().stage === "failed" && sheet()) {
      void replan();
      return;
    }
    if (current?.userAction.kind === "provide_inputs") {
      if (view().readyToConfirm) {
        autoSentFor = `${current.installPlan.id}:${editVersion()}`;
        void confirm();
      }
      return;
    }
    drive();
  };

  /** One PATCH; a stale or refused answer shows the attempt as it is now. */
  const answer = async (
    patch: Omit<PatchGitInstallPlanRequest, "expectedGeneration">,
    kind: "answer" | "continue",
  ): Promise<GitInstallPlanResponse | undefined> => {
    const current = response();
    if (!current || mutating()) return undefined;
    const expected = epoch;
    const isCurrent = () => !disposed && expected === epoch &&
      (!legacyWorkspaceContext || currentWorkspaceId() === legacyWorkspaceSelection);
    const controller = new AbortController();
    answerAbort = controller;
    setMutating(kind);
    setError(undefined);
    const run = (async () => {
      try {
        const next = await answerGitInstallAttempt(current.installPlan.id, {
          expectedGeneration: current.installPlan.generation,
          ...patch,
        }, { signal: controller.signal, isCurrent });
        return accept(next, expected);
      } catch (cause) {
        if (controller.signal.aborted || !isCurrent()) return undefined;
        // Whatever happened, show the attempt as the server holds it now.
        const unconfirmed = outcomeUnknown(cause);
        const fresh = await refresh(expected, {
          signal: controller.signal,
          ownsRead: isCurrent,
          retryTransient: unconfirmed && kind === "continue",
        });
        if (controller.signal.aborted || !isCurrent()) return undefined;
        if (unconfirmed && kind === "continue" && fresh && !fresh.invalidated &&
          fresh.installPlan.generation > current.installPlan.generation && attemptPastInputs(fresh.installPlan.phase)) {
          return fresh;
        }
        // A saved module choice can resume preparation without sending it again.
        if (unconfirmed && current.userAction.kind === "choose_module" &&
          patch.modulePath !== undefined && fresh && !fresh.invalidated &&
          fresh.installPlan.generation > current.installPlan.generation &&
          fresh.installPlan.options.modulePath === patch.modulePath &&
          (canAdvance(fresh) || fresh.userAction.kind === "provide_inputs")) {
          return fresh;
        }
        setError(
          unconfirmed && kind === "continue"
            ? t("installStore.error.continueUnconfirmed")
            : installErrorMessage(cause),
        );
        return undefined;
      } finally {
        answerAbort = undefined;
        if (!disposed) setMutating(undefined);
      }
    })();
    if (kind === "answer") answerRun = run;
    try {
      return await run;
    } finally {
      if (answerRun === run) answerRun = undefined;
    }
  };

  /** The repository has several apps: the person's choice, inline. */
  const chooseModule = async (modulePath: string): Promise<void> => {
    if (locked()) return;
    edited();
    const next = await answer({ modulePath }, "answer");
    if (next) drive();
  };

  /**
   * Choose a row's connection. While the coordinator asks for the sheet the
   * choice is its answer; once it moved past the sheet the choice is kept
   * here and the install is prepared again with it.
   */
  const chooseConnection = async (
    requirement: GitInstallPlanConnectionRequirement,
    connectionId: string,
  ): Promise<boolean> => {
    if (locked()) return false;
    const current = response();
    if (current?.userAction.kind === "provide_inputs") {
      edited();
      const next = await answer(
        { providerBindings: bindingsWith(current.userAction.connections, requirement, connectionId) },
        "answer",
      );
      return Boolean(next);
    }
    // Past the sheet the choice prepares the install again; while the
    // repository is read again there is no sheet to answer yet.
    if (!sheet() || !attemptPastInputs(current?.installPlan.phase)) return false;
    setOverrides((overridden) => ({ ...overridden, [connectionKey(requirement)]: connectionId }));
    edited();
    return true;
  };

  /** Send a full linked app answer; any failed send keeps the choice for Continue. */
  const sendInterfaceLinks = async (): Promise<boolean> => {
    const links = interfaceLinksToSend();
    const current = response();
    if (!links || mutating() || current?.userAction.kind !== "provide_inputs" || awaitingResubmission(current.userAction)) return false;
    setInterfaceSendBlocked(true);
    const next = await answer({ interfaceLinks: [...links] }, "answer");
    if (next) {
      const pending = interfaceLinksToSend();
      if (pending && sameInterfaceLinks(pending, links)) {
        setInterfaceLinksToSend(undefined);
        setInterfaceOverrides({});
      }
      setInterfaceSendBlocked(false);
      if (canAdvance(next)) drive();
      return true;
    }
    setArmed(false);
    return false;
  };

  /** One inline app choice; after a Plan it prepares the install again. */
  const chooseInterface = async (
    requirement: GitInstallPlanInterfaceRequirement,
    choice: GitInstallPlanInterfaceChoice | undefined,
  ): Promise<boolean> => {
    if (locked()) return false;
    const current = response();
    if (current?.userAction.kind === "provide_inputs") {
      if (mutating() || awaitingResubmission(current.userAction)) return false;
      const links = interfaceLinksWith(interfaceRows(), requirement.requirementKey, choice, current.installPlan.options.interfaceLinks);
      setInterfaceSendBlocked(true);
      setInterfaceOverrides((held) => ({ ...held, [requirement.requirementKey]: choice }));
      setInterfaceLinksToSend(links);
      edited();
      return await sendInterfaceLinks();
    }
    if (!sheet() || !attemptPastInputs(current?.installPlan.phase)) return false;
    setInterfaceOverrides((held) => ({ ...held, [requirement.requirementKey]: choice }));
    edited();
    return true;
  };

  /**
   * A connection made from the screen is chosen for its row once the
   * coordinator offers it there. A connection the install policy refuses is
   * reported, never silently left unselected. Once the coordinator moved
   * past the sheet, the new attempt it prepares checks the choice.
   */
  const adoptConnection = async (
    requirement: GitInstallPlanConnectionRequirement,
    connectionId: string,
    isCurrent = () => true,
  ): Promise<"selected" | "not_offered" | "unavailable"> => {
    if (!isCurrent()) return "unavailable";
    if (response()?.userAction.kind !== "provide_inputs") {
      return (await chooseConnection(requirement, connectionId)) ? "selected" : "unavailable";
    }
    const fresh = await refresh(epoch, { ownsRead: isCurrent });
    if (!isCurrent() || fresh?.userAction.kind !== "provide_inputs") return "unavailable";
    const row = fresh.userAction.connections.find(
      (candidate) =>
        candidate.provider === requirement.provider &&
        candidate.moduleLocalName === requirement.moduleLocalName &&
        candidate.childAlias === requirement.childAlias &&
        candidate.rootAlias === requirement.rootAlias,
    );
    if (!row?.candidates.some((candidate) => candidate.id === connectionId)) {
      return "not_offered";
    }
    if (row.selectedConnectionId === connectionId) return "selected";
    return (await chooseConnection(row, connectionId)) ? "selected" : "unavailable";
  };

  /** The name the install uses now (before any typing is left). */
  const currentName = (): string | undefined =>
    sheet()?.name.current ?? response()?.installPlan.capsule.name;

  /** Typing in the name field; it counts as a change once the field is left. */
  const setNameDraft = (value: string | undefined) => {
    if (locked()) return;
    setNameDraftSignal(value);
    setNameEditing(value !== undefined);
    // A failed rename must not send the old generated URL with an unsaved
    // new name. Only the accepted server name can generate its replacement.
    if (value !== undefined) invalidatePublicUrls();
  };

  /**
   * The name field was left (blur or Enter). While the coordinator asks for
   * the sheet the new name is its answer; after that the install is
   * prepared again with it.
   */
  const saveName = async (): Promise<void> => {
    setNameEditing(false);
    if (locked()) return;
    const typed = nameDraft()?.trim();
    if (typed === undefined) return;
    const current = response();
    if (current?.userAction.kind === "provide_inputs" && awaitingResubmission(current.userAction)) return;
    if (typed === currentName()) {
      setNameDraftSignal(undefined);
      return;
    }
    // Any change counts, valid or not: an invalid name holds the apply (and
    // anything sent) until it is fixed.
    edited();
    if (!appNameValue(typed) || current?.userAction.kind !== "provide_inputs") return;
    const next = await answer({ capsuleName: typed }, "answer");
    // A name typed while this rename was in flight is kept for the next one.
    if (next && nameDraft()?.trim() === typed) setNameDraftSignal(undefined);
  };

  /**
   * A setting entered on the screen; it stays in this page's memory only. A
   * choice counts at once; typed text counts when its field is left
   * (`commitDraft`), so no Plan is made from half-typed values.
   */
  const setDraft = (name: string, value: string, draftOptions: { readonly typing?: boolean; readonly connectionSetting?: ConnectionSettingOrigin } = {}) => {
    if (locked()) return;
    setDrafts((current) => ({ ...current, [name]: { value, touched: true,
      ...(draftOptions.connectionSetting ? { connectionSetting: draftOptions.connectionSetting } : {}) } }));
    if (draftOptions.typing) {
      setSettingsEditing((current) => new Set(current).add(name));
      return;
    }
    edited();
  };

  /** Explicitly return to the standard URL, without retaining a custom override. */
  const useStandardPublicUrl = (name: string) => {
    const current = sheet();
    if (locked() || !current || awaitingResubmission(current) ||
      !current.variables.some((variable) => variable.name === name && isCloudflarePublicUrl(variable))) return;
    setDrafts((held) => { const next = { ...held }; delete next[name]; return next; });
    commitDraft(name);
    edited();
  };

  /** A typed setting's field was left (blur or Enter). */
  const commitDraft = (name: string) => {
    if (!settingsEditing().has(name)) return;
    setSettingsEditing((current) => {
      const next = new Set(current);
      next.delete(name);
      return next;
    });
    if (!locked()) edited();
  };

  /**
   * Another version: it is read by a new attempt, so the install is
   * prepared again with it (empty means the default, or a Store listing's
   * newest release).
   */
  /** Typing in the version field; it counts once the field is left. */
  const setVersionDraft = (text: string) => {
    if (locked() || !response()) return;
    setVersionDraftSignal(text);
  };

  /** The version field was left (blur or Enter). */
  const commitVersion = () => {
    const typed = versionDraft();
    setVersionDraftSignal(undefined);
    if (typed !== undefined) changeVersion(typed);
  };

  /**
   * Another version. It is kept even while a request is in flight (it is
   * read by the next attempt), so the install is prepared again with it.
   */
  const changeVersion = (text: string) => {
    const current = response();
    if (!current || locked()) return;
    const next = text.trim();
    const pending = refDraft();
    const currentRef = current.installPlan.source.ref;
    if (next === pending) return;
    // The Store default edits as a blank value. Typing an explicit ref, even
    // its pinned commit, is a new selection; clearing an explicit Store HEAD
    // selects the latest release rather than the same default branch again.
    const unchanged = latestSelected()
      ? next === ""
      : next === currentRef || (next === "" && currentRef === "HEAD" && !options.fromStore?.());
    if (pending === undefined && unchanged) return;
    setRefDraft(next);
    edited();
  };

  /**
   * Confirm the sheet; setting values leave memory only here. A sheet answer
   * still in flight (leaving the name field starts one) is waited for first.
   * The page sends it on its own once the sheet is complete and edits
   * settle; it only makes a Plan.
   */
  const confirm = async (): Promise<void> => {
    if (confirming() || locked()) return;
    const expected = epoch;
    setConfirming(true);
    try {
      while (answerRun) await answerRun.catch(() => undefined);
      if (disposed || expected !== epoch || locked()) return;
      if (interfaceLinksToSend() !== undefined) return;
      const current = response();
      if (current?.userAction.kind !== "provide_inputs") return;
      if (!view().readyToConfirm) return;
      const action = current.userAction;
      const values = continueVariables(action, drafts());
      if (!values.ok) {
        setError(t("installStore.error.settingsInvalid"));
        setArmed(false);
        return;
      }
      const typed = nameDraft()?.trim();
      const rename = typed !== undefined && typed !== action.name.current &&
        !awaitingResubmission(action);
      // A generated URL depends on this exact connection. Freeze it in the
      // same answer so a changed sole automatic candidate cannot substitute
      // another account after the page composed the URL.
      const endpointOrigin = awaitingResubmission(action) ? undefined : action.variables
        .map((variable) => drafts()[variable.name]?.publicEndpoint).find((origin) => origin !== undefined);
      const endpointRow = endpointOrigin && action.connections.find((row) => connectionKey(row) === endpointOrigin.requirementKey);
      // Snapshot every implicit candidate set shown on this sheet. This is
      // observation evidence for the final compatibility check, not a choice
      // to persist in the attempt's options. Resubmission cannot change it.
      const observedInterfaces = awaitingResubmission(action) ? [] : action.interfaces.flatMap((requirement) => {
        return current.installPlan.options.interfaceLinks?.some((answer) =>
          answer.requirementKey === requirement.requirementKey
        )
          ? []
          : [{ requirementKey: requirement.requirementKey,
            candidateIds: requirement.candidates.map((candidate) => candidate.id) }];
      });
      // Dated before it is sent: if the answer is lost but the server made
      // the Plan, a later read adopts this edit number for it.
      unconfirmedPlanVersion ??= untrack(editVersion);
      const next = await answer(
        {
          continue: true,
          ...(endpointRow && endpointOrigin ? { providerBindings: bindingsWith(action.connections, endpointRow, endpointOrigin.connectionId) } : {}),
          ...(observedInterfaces.length > 0 ? { observedInterfaces } : {}),
          ...(Object.keys(values.variables).length > 0 ? { variables: values.variables } : {}),
          ...(rename ? { capsuleName: typed } : {}),
        },
        "continue",
      );
      if (disposed || expected !== epoch) return;
      if (!next) {
        // Not sent again on its own: the person continues or changes
        // something. (A read that shows it went through dated its Plan.)
        setArmed(false);
        if (attemptPastInputs(response()?.installPlan.phase)) drive();
        return;
      }
      if (rename && nameDraft()?.trim() === typed) setNameDraftSignal(undefined);
      drive();
    } finally {
      if (!disposed) setConfirming(false);
    }
  };

  /**
   * Prepare the install again after a change made once its Plan was asked
   * for: discard the attempt (its unapplied app goes with it) and start a
   * new one with the same repository, the person's name, version, module and
   * connections. Setting values stay here and go with the new attempt's
   * confirmation. Runs at most once per edit; a failure waits for Continue,
   * and a replacement that could not be confirmed is sent again exactly as
   * it was (same idempotency key), never a second one beside it.
   */
  const replan = async (): Promise<boolean> => {
    const current = response();
    if (!current || mutating() || locked()) return false;
    let expected = epoch;
    const isCurrent = () => !disposed && expected === epoch;
    replannedVersion = untrack(editVersion);
    setMutating("replan");
    setReplanning(true);
    setReplanStalled(false);
    setError(undefined);
    try {
      await stopDriving();
      if (!isCurrent()) return false;
      const latest = response() ?? current;
      const plan = latest.installPlan;
      const planWorkspaceId = legacyWorkspaceContext;
      const retained = sheet();
      const reviewed = reviewSummary();
      const rows = retained ? withConnectionOverrides(retained.connections, overrides()) : [];
      const linkedRows = retained ? withInterfaceOverrides(retained.interfaces, interfaceOverrides()) : [];
      let replacement = pendingReplan;
      if (!replacement || replacement.workspaceId !== planWorkspaceId) {
        const typed = nameDraft()?.trim();
        const name = typed && appNameValue(typed) ? typed : (currentName() ?? plan.capsule.name);
        const refText = refDraft();
        const selectedLatest = refText === "" && options.fromStore?.()
          ? await resolveStoreVersion(planWorkspaceId, plan.source.url)
          : refText === undefined ? resolvedVersion() : undefined;
        if (!isCurrent()) return false;
        const ref = selectedLatest?.commit ?? refText ?? plan.source.ref;
        const keepAutomaticConnections = (ref || "HEAD") === plan.source.ref;
        const request = replanRequest(plan, {
          name,
          ref,
          ...(retained ? { modulePath: retained.modulePath } : {}),
          providerBindings: reviewed
            ? reviewed.connections
              .filter(({ autoSelected }) => keepAutomaticConnections || autoSelected !== true)
              .map(({ displayName: _label, autoSelected: _automatic, ...binding }) => binding)
            : retained ? retainedBindings(rows, keepAutomaticConnections) : (plan.options.providerBindings ?? []),
          ...(reviewed || linkedRows.length > 0 || plan.options.interfaceLinks !== undefined
            ? { interfaceLinks: reviewed ? reviewed.interfaces.map(({ requirementKey, choice }) => ({ requirementKey, choice }))
              : retained ? retainedInterfaceLinks(linkedRows, plan.options.interfaceLinks) : plan.options.interfaceLinks }
            : {}),
        });
        if (plan.phase !== "discarded" && replanDiscarded !== plan.id) {
          const discarded = await discardInstallAttempt(plan, wait, isCurrent);
          if (!discarded || !isCurrent()) return false;
          replanDiscarded = plan.id;
        }
        replacement = { workspaceId: planWorkspaceId, request, name, refText, latest: selectedLatest, keepAutomaticConnections };
      }
      if (legacyWorkspaceContext && currentWorkspaceId() !== legacyWorkspaceSelection) return false;
      clearCaches(replacement.workspaceId);
      expected = ++epoch;
      pendingReplan = replacement;
      const created = await postAttempt(replacement.workspaceId, replacement.request, isCurrent);
      const latestLinkedRows = retained ? withInterfaceOverrides(retained.interfaces, interfaceOverrides()) : [];
      if (!adoptNewAttempt(created, expected, { keepAnswers: true, latest: replacement.latest })) return false;
      pendingReplan = undefined;
      replanDiscarded = undefined;
      // A start sent again as it was may carry older connections than the
      // person chose meanwhile: the new sheet receives the current ones.
      if (retained && !reviewed) {
        const chosen = retainedBindings(rows, replacement.keepAutomaticConnections);
        if (!sameBindings(chosen, replacement.request.options?.providerBindings ?? [])) {
          setBindingsToSend(chosen);
        }
      }
      // Read again after the await: a choice made while the replacement
      // POST was in flight belongs to its first sheet, never its old Plan.
      if (retained && !reviewed) {
        const requirementKeys = created.userAction.kind === "provide_inputs"
          ? new Set(created.userAction.interfaces.map((requirement) => requirement.requirementKey)) : undefined;
        const chosen = retainedInterfaceLinks(latestLinkedRows, plan.options.interfaceLinks)
          .filter((link) => !requirementKeys || requirementKeys.has(link.requirementKey));
        if (!sameInterfaceLinks(chosen, replacement.request.options?.interfaceLinks ?? [])) {
          setInterfaceLinksToSend(chosen);
          setInterfaceSendBlocked(false);
        }
      }
      // The new attempt starts with these answers; until its own sheet
      // arrives the screen keeps showing them.
      if (retained && !reviewed && created.userAction.kind !== "provide_inputs") {
        setSheet({
          ...retained,
          connections: rows,
          interfaces: latestLinkedRows,
          name: { ...retained.name, current: replacement.name, conflict: false },
        });
      }
      setOverrides({});
      const unsentLinks = interfaceLinksToSend();
      setInterfaceOverrides(created.userAction.kind === "provide_inputs" && unsentLinks
        ? overridesForInterfaceLinks(created.userAction.interfaces, unsentLinks) : {});
      if (nameDraft()?.trim() === replacement.name) setNameDraftSignal(undefined);
      if (refDraft() === replacement.refText) setRefDraft(undefined);
      return true;
    } catch (cause) {
      if (!isCurrent()) return false;
      // Only a start whose outcome is unknown is sent again as it was; a
      // refused one is built again from the answers on the screen.
      if (pendingReplan && !outcomeUnknown(cause)) pendingReplan = undefined;
      setError(installErrorMessage(cause));
      setReplanning(false);
      setReplanStalled(true);
      // While the attempt still exists, show it as it is now; once it is
      // discarded, the screen keeps the person's answers for Continue.
      if (!replanDiscarded) await refresh(expected);
      return false;
    } finally {
      if (!disposed) setMutating(undefined);
    }
  };

  /** Explicit editing obtains a fresh input sheet through the usual replan. */
  const editReviewSummary = async (): Promise<boolean> => {
    if (!reviewSummary() || mutating() || locked()) return false;
    edited();
    return await replan();
  };

  // Connections the new attempt did not start with are its sheet's first
  // answer (before any confirmation).
  createEffect(() => {
    const current = response();
    if (interfaceLinksToSend() === undefined || interfaceSendBlocked() || current?.userAction.kind !== "provide_inputs" || mutating() || confirming()) return;
    void sendInterfaceLinks();
  });

  createEffect(() => {
    const current = response();
    const unsent = bindingsToSend();
    if (!unsent || current?.userAction.kind !== "provide_inputs" || mutating() || confirming()) return;
    setBindingsToSend(undefined);
    if (awaitingResubmission(current.userAction)) return;
    void answer({ providerBindings: [...unsent] }, "answer").then((next) => {
      // An answer that moved the attempt on is followed like any other.
      if (next && canAdvance(next)) drive();
    });
  });

  // A complete sheet is confirmed on its own once edits settle, at most once
  // per attempt and edit, and only after the person acted in this page view.
  createEffect(() => {
    const current = response();
    const ready = view().readyToConfirm;
    const version = editVersion();
    if (current?.userAction.kind !== "provide_inputs" || !ready || locked()) return;
    if (!armed() || mutating() || confirming() || editing() || nameInvalid() || outdated()) return;
    if (bindingsToSend() !== undefined || interfaceLinksToSend() !== undefined) return;
    const key = `${current.installPlan.id}:${version}`;
    if (autoSentFor === key) return;
    const timer = setTimeout(() => {
      if (disposed || autoSentFor === key || untrack(editVersion) !== version) return;
      autoSentFor = key;
      void confirm();
    }, settleMs);
    onCleanup(() => clearTimeout(timer));
  });

  // Read once per exact live selection. A failed read waits for an explicit retry.
  let publicUrlReadContext: string | undefined;
  createEffect(() => {
    const current = response();
    const context = settingsContext();
    if (!context || current?.userAction.kind !== "provide_inputs" || awaitingResubmission(current.userAction) ||
      !current.userAction.variables.some(isCloudflarePublicUrl)) return;
    if (publicUrlReadContext === context) return;
    publicUrlReadContext = context;
    void loadConnectionSettings();
  });

  // Automatic suggestions do not arm a GET-only reopen or alter manual input.
  createEffect(() => {
    const current = response();
    if (current?.userAction.kind !== "provide_inputs" || locked() || awaitingResubmission(current.userAction) ||
      nameEditing() || nameDraft() !== undefined) return;
    const choices = connectionSettings();
    const held = drafts();
    const next = { ...held };
    let changed = false;
    for (const variable of current.userAction.variables) {
      const draft = held[variable.name];
      if (draft?.touched && !draft.publicEndpoint) continue;
      const candidate = cloudflarePublicUrlDraft(current.userAction, variable, choices);
      if (candidate && JSON.stringify(candidate) !== JSON.stringify(draft)) {
        next[variable.name] = candidate;
        changed = true;
      }
    }
    if (changed) { setDrafts(next); setEditVersion((version) => version + 1); }
  });

  // An out-of-date Plan is prepared again once edits settle, once per edit.
  createEffect(() => {
    if (!outdated() || locked() || replanStalled()) return;
    const stage = view().stage;
    const version = editVersion();
    if ((!INSTALL_SCREEN_STAGES.has(stage) && stage !== "failed") || stage === "starting") return;
    if (mutating() || confirming() || editing() || nameInvalid() || version <= replannedVersion) return;
    const timer = setTimeout(() => {
      if (disposed || untrack(editVersion) !== version) return;
      void replan();
    }, settleMs);
    onCleanup(() => clearTimeout(timer));
  });

  // Preparing again ends when the new Plan is there or the person is needed.
  createEffect(() => {
    if (!replanning() || mutating()) return;
    const current = view();
    if (
      current.stage === "review" || current.stage === "choose_module" ||
      (current.stage === "provide_inputs" && !current.readyToConfirm) ||
      !INSTALL_SCREEN_STAGES.has(current.stage)
    ) {
      setReplanning(false);
    }
  });

  /** 「やめる」: throw the whole attempt away. Never alongside another request. */
  const discard = async (): Promise<boolean> => {
    const current = response();
    if (!current || mutating() || reviewHeld()) return false;
    const expected = epoch;
    const isCurrent = () => !disposed && expected === epoch;
    setMutating("discard");
    setError(undefined);
    try {
      // A reconcile in flight is aborted rather than awaited; the discard then
      // reads the generation it left behind (and waits out its lease).
      await stopDriving();
      if (!isCurrent()) return false;
      const latest = response() ?? current;
      const discarded = latest.installPlan.phase === "discarded"
        ? latest
        : await discardInstallAttempt(latest.installPlan, wait, isCurrent);
      if (!discarded || !isCurrent()) return false;
      clearCaches(latest.installPlan.workspaceId);
      epoch += 1;
      setResponse(undefined);
      forgetSession();
      setAcceptedLatest(undefined);
      options.onLeft(discarded.installPlan);
      return true;
    } catch (cause) {
      if (isCurrent()) {
        setError(installErrorMessage(cause));
        await refresh(expected);
      }
      return false;
    } finally {
      if (!disposed) setMutating(undefined);
    }
  };

  /**
   * Start over: discard this attempt and read the same app again. With the
   * person's answers still on the screen (a Plan that failed), they are
   * kept: the install is prepared again with them.
   */
  const restart = async (): Promise<boolean> => {
    const current = response();
    if (!current || mutating() || reviewHeld()) return false;
    if (sheet()) return await replan();
    let expected = epoch;
    const isCurrent = () => !disposed && expected === epoch;
    setMutating("restart");
    setError(undefined);
    try {
      await stopDriving();
      if (!isCurrent()) return false;
      const latest = response() ?? current;
      const discarded = latest.installPlan.phase === "discarded"
        ? latest
        : await discardInstallAttempt(latest.installPlan, wait, isCurrent);
      const workspaceId = legacyWorkspaceContext;
      if (!discarded || !isCurrent() || (legacyWorkspaceContext && currentWorkspaceId() !== legacyWorkspaceSelection)) return false;
      const latestVersion = resolvedVersion();
      if (!accept(discarded, expected)) return false;
      clearCaches(workspaceId);
      const request = restartRequest(discarded.installPlan);
      const storageKey = restartReceiptKey(discarded.installPlan, request);
      const saved = readInstallStartReceipt(storageKey);
      expected = ++epoch;
      return await startWithReceipt({
        workspaceId, request, storageKey, retainedKey: saved?.key, latest: saved?.latest ?? latestVersion, expected, isCurrent,
      });
    } catch (cause) {
      if (isCurrent()) setError(installErrorMessage(cause));
      return false;
    } finally {
      if (!disposed) setMutating(undefined);
    }
  };

  const reload = async (): Promise<void> => {
    const attemptId = options.attemptId();
    if (!attemptId || mutating()) return;
    const expected = epoch;
    const isCurrent = () => !disposed && expected === epoch;
    setError(undefined);
    setLoading(true);
    try {
      const next = await getGitInstallPlan(attemptId, { isCurrent });
      if (isCurrent() && !accept(next, expected)) setLoadFailed(true);
    } catch {
      if (isCurrent()) setLoadFailed(true);
    } finally {
      if (isCurrent()) setLoading(false);
    }
  };

  /**
   * An Apply started for the reviewed Plan: from now on nothing on the
   * screen changes what is being installed. The screen keeps showing what
   * it applies until the install finishes.
   */
  const lockAnswers = () => {
    setLocked(true);
  };

  /** The install is done: nothing typed for it stays in memory. */
  const finish = () => {
    halt();
    forgetSession();
  };

  return {
    response,
    view,
    loading,
    driving,
    mutating,
    confirming,
    error,
    setError,
    drafts,
    setDraft,
    connectionSettings,
    settingsChoicesLoading,
    loadConnectionSettings,
    applyConnectionSettings,
    useStandardPublicUrl,
    commitDraft,
    nameDraft,
    setNameDraft,
    versionDraft,
    setVersionDraft,
    commitVersion,
    resolvedVersion,
    latestSelected,
    sheet,
    reviewSummary,
    editReviewSummary,
    connectionRows,
    interfaceRows,
    refDraft,
    outdated,
    replanning,
    locked,
    lockAnswers,
    holdReview,
    start,
    resume,
    chooseModule,
    chooseConnection,
    chooseInterface,
    adoptConnection,
    saveName,
    changeVersion,
    confirm,
    discard,
    restart,
    reload,
    finish,
  };
}

export type InstallAttempt = ReturnType<typeof useInstallAttempt>;
