/**
 * The one install screen (TASK-0115): everything between 「インストール」 and
 * 「インストール」, with optional detail disclosed on demand.
 *
 * - The version and selected configuration, with a progress line while reading.
 *   Required inputs stay on the page; optional customization is disclosed.
 * - A module choice inline when the repository has several apps.
 * - One row per provider (chosen on its own when there is one candidate,
 *   connectable right here), and the settings (required, then optional;
 *   write-only ones never shown back).
 * - Cost stays visible. The resource inventory is available in details;
 *   policy failures and destructive changes are revealed without an extra click.
 * - 「インストール」 from the start, disabled with the reason until the
 *   Plan is ready, and 「インストールをやめる」 throughout.
 *
 * Nothing here asks for a "next" click: the attempt controller confirms a
 * complete sheet on its own and prepares the install again after a change.
 */
import { createEffect, createMemo, createResource, createSignal, For, Match, onCleanup, Show, Suspense, Switch } from "solid-js";
import { ChevronDown, ExternalLink, PlugZap } from "lucide-solid";
import type {
  GitInstallPlanConnectionRequirement,
  GitInstallPlanInterfaceRequirement,
  GitInstallPlanUserAction,
  GitInstallPlanVariablePresentation,
} from "takosumi-contract";
import {
  Badge,
  Button,
  FormField,
  Input,
  Select,
  Spinner,
  Textarea,
} from "../../components/ui/index.ts";
import { locale, t, type MessageKey } from "../../i18n/index.ts";
import { appPageHref } from "../../lib/app-links.ts";
import { appStateSentence } from "../../lib/app-page.ts";
import { getCapsuleAppWithSignal, getRun, testConnection } from "../../lib/control-api.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { isImeComposing } from "../../lib/ime.ts";
import { interfaceLabel } from "../../lib/interface-labels.ts";
import { providerConnectionStatusLabel } from "../../lib/labels.ts";
import { readableProviderSourceLabel } from "../../lib/provider-labels.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import ConnectionCreateForm from "../workspace/connections/ConnectionCreateForm.tsx";
import { PlannedResources } from "../app/PlannedResources.tsx";
import InstallExecution from "./InstallExecution.tsx";
import {
  appNameValue,
  attemptPastInputs,
  attemptProblemKey,
  awaitingResubmission,
  connectionKey,
  continueVariables,
  isCloudflarePublicUrl,
  selectedCandidate,
  selectedInterfaceCandidate,
  sheetVariables,
  variableInitialText,
  versionLabel,
  type ApplyBlock,
  type InstallProgress,
} from "./install-attempt.ts";
import type { InstallAttempt } from "./use-install-attempt.ts";

type ChooseModule = Extract<GitInstallPlanUserAction, { kind: "choose_module" }>;
type ReviewRun = Extract<GitInstallPlanUserAction, { kind: "review_run" }>;

/** The working progress lines (a spinner and words). */
type WorkingProgress = Exclude<InstallProgress, "paused" | "replanPaused" | "failed">;

const PROGRESS_TEXT: Readonly<Record<WorkingProgress, MessageKey>> = {
  reading: "installStore.progress.reading",
  analyzing: "installStore.progress.analyzing",
  planning: "installStore.progress.planning",
  replanning: "installStore.progress.replanning",
};

/** The id that ties 「インストール」 to why it waits. */
const APPLY_REASON_ID = "iv-apply-reason";

const APPLY_WAIT_TEXT: Readonly<Record<ApplyBlock, MessageKey>> = {
  reading: "installStore.applyWait.reading",
  paused: "installStore.applyWait.paused",
  module: "installStore.applyWait.module",
  connections: "installStore.applyWait.connections",
  interfaces: "installStore.applyWait.interfaces",
  settings: "installStore.applyWait.settings",
  invalid: "installStore.applyWait.invalid",
  checking: "installStore.applyWait.checking",
  editing: "installStore.applyWait.editing",
  replanning: "installStore.applyWait.replanning",
  failed: "installStore.applyWait.failed",
};

function localizedText(
  value: { readonly ja?: string; readonly en?: string } | undefined,
  fallback: string,
): string {
  const text = value?.[locale()]?.trim() || value?.ja?.trim() || value?.en?.trim();
  return text || fallback;
}

/** The screen's own error: the request that failed, or the attempt's reason. */
function ScreenError(props: { readonly attempt: InstallAttempt }) {
  const message = () => {
    // A paused or failed operation owns its message and retry in ProgressLine.
    const progress = props.attempt.view().progress;
    if (progress === "paused" || progress === "replanPaused" || progress === "failed") return undefined;
    const local = props.attempt.error();
    if (local) return local;
    const diagnostic = props.attempt.response()?.installPlan.diagnostic;
    return diagnostic ? t(attemptProblemKey(diagnostic.code)) : undefined;
  };
  return (
    <Show when={message()}>
      {(text) => <div class="iv-error" role="alert">{text()}</div>}
    </Show>
  );
}

function StopButton(props: { readonly attempt: InstallAttempt }) {
  return (
    <Button
      type="button"
      variant="ghost"
      busy={props.attempt.mutating() === "discard"}
      disabled={!props.attempt.view().canDiscard}
      onClick={() => void props.attempt.discard()}
    >
      {t("installStore.discard")}
    </Button>
  );
}

/**
 * What is under way, in one line. A paused install, a preparation that did
 * not go through and a Plan that failed continue from here.
 */
function ProgressLine(props: { readonly attempt: InstallAttempt }) {
  const view = () => props.attempt.view();
  const stoppedText = (kind: InstallProgress) => {
    const error = props.attempt.error();
    if (error) return error;
    switch (kind) {
      case "replanPaused":
        return t("installStore.progress.replanPaused");
      case "failed":
        return t(attemptProblemKey(view().retryCode));
      default:
        return view().stage === "provide_inputs"
          ? t("installStore.progress.pausedReady")
          : t("installStore.progress.paused");
    }
  };
  const working = (kind: InstallProgress): kind is WorkingProgress =>
    kind !== "paused" && kind !== "replanPaused" && kind !== "failed";
  return (
    <Show when={view().progress}>
      {(kind) => (
        <div
          class="iv-progress"
          id={APPLY_REASON_ID}
          role={kind() === "failed" ? "alert" : "status"}
          aria-live="polite"
          data-testid="install-progress"
          data-progress={kind()}
        >
          <Show when={working(kind()) ? kind() as WorkingProgress : undefined} fallback={<span>{stoppedText(kind())}</span>}>
            {(progress) => (
              <>
                <span aria-hidden="true"><Spinner size={16} /></span>
                <span>{t(PROGRESS_TEXT[progress()])}</span>
              </>
            )}
          </Show>
          <Show when={!working(kind())}>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={props.attempt.mutating() !== undefined}
              onClick={() => props.attempt.resume()}
            >
              {kind() === "failed" ? t("installStore.problem.retry") : t("installStore.continue")}
            </Button>
          </Show>
          {/* A failed Plan's reason and logs are on its run's page. */}
          <Show when={kind() === "failed" ? props.attempt.response()?.installPlan.planRunId : undefined}>
            {(runId) => (
              <Button variant="ghost" size="sm" href={`/runs/${encodeURIComponent(runId())}`} icon={<ExternalLink size={16} />}>
                {t("installStore.runDetails")}
              </Button>
            )}
          </Show>
        </div>
      )}
    </Show>
  );
}

/** Reveal missing inputs/errors without collapsing a disclosure the person opened. */
function revealWhen(element: HTMLDetailsElement, needed: () => unknown) {
  createEffect(() => { if (needed()) element.open = true; });
}

/** The repository has several apps: one is chosen right here. */
function ModuleChoice(props: { readonly attempt: InstallAttempt; readonly action: ChooseModule }) {
  const [draft, setDraft] = createSignal("");
  const busy = () => props.attempt.mutating() !== undefined;
  const choose = async (path: string) => {
    if (busy() || draft() === path) return;
    setDraft(path);
    await props.attempt.chooseModule(path);
    // A refused/lost answer stays retryable by selecting the row again.
    setDraft("");
  };
  onCleanup(() => queueMicrotask(() => {
    if (!document.activeElement || document.activeElement === document.body) {
      document.getElementById("iv-sheet-title")?.focus({ preventScroll: true });
    }
  }));
  return (
    <section class="iv-sheet-block" data-testid="install-module-chooser" aria-labelledby="iv-module-title">
      <h3 id="iv-module-title">{t("installStore.moduleTitle")}</h3>
      <fieldset class="iv-module-options" aria-describedby="iv-module-hint" disabled={busy()}>
        <legend class="iv-visually-hidden">{t("installStore.moduleTitle")}</legend>
        <p id="iv-module-hint" class="iv-muted">{t("installStore.moduleHint")}</p>
        <For each={props.action.modules}>
          {(module) => (
            <button type="button" class="iv-module-option" data-module-path={module.path}
              aria-pressed={draft() === module.path} disabled={busy()}
              onClick={() => void choose(module.path)}>
              <span class="iv-module-mark" aria-hidden="true" />
              <span>
                <strong>{module.path === "." ? t("installStore.rootConfiguration") : module.path}</strong>
                <Show when={module.recommended}><span class="iv-recommendation">{t("installStore.moduleRecommended")}</span></Show>
                <Show when={module.providers.length > 0}>
                  <span class="iv-module-providers">{[...new Set(module.providers.map((source) => {
                    const label = readableProviderSourceLabel(source);
                    const version = module.providerVersions?.[source];
                    return version ? `${label} ${version}` : label;
                  }))].join(", ")}</span>
                </Show>
              </span>
            </button>
          )}
        </For>
      </fieldset>
    </section>
  );
}

/**
 * Before the Plan: the definition's preview of what the app creates, the
 * cost as not known yet, and 「インストール」 disabled with its reason.
 */
function PlanPreview(props: { readonly attempt: InstallAttempt }) {
  const block = () => props.attempt.view().applyBlock;
  return (
    <section class="iv-execution" data-testid="install-plan-preview" data-apply-block={block() ?? ""} aria-label={t("installStore.reviewTitle")}>

      <div class="iv-decision">
        <section class="iv-sheet-block" data-testid="install-cost-pending" aria-labelledby="iv-cost-pending-title">
          <h3 class="iv-visually-hidden" id="iv-cost-pending-title">{t("installStore.costTitle")}</h3>
          <p class="iv-muted">{t("installStore.costPending")}</p>
        </section>
        <Show when={!props.attempt.view().progress ? block() : undefined}>
          {(reason) => (
            <p class="iv-apply-reason" id={APPLY_REASON_ID} data-testid="install-apply-reason">
              {t(APPLY_WAIT_TEXT[reason()])}
            </p>
          )}
        </Show>
        <div class="iv-action-row">
          {/* Focusable (aria-disabled, not disabled) so its reason is read
              out; it never does anything before the Plan is ready. */}
          <Button
            type="button"
            variant="primary"
            size="lg"
            aria-disabled="true"
            aria-describedby={block() ? APPLY_REASON_ID : undefined}
            onClick={(event) => event.preventDefault()}
          >
            {t("installStore.allowInstall")}
          </Button>
          <StopButton attempt={props.attempt} />
        </div>
      </div>
      <details class="iv-disclosure iv-resource-disclosure" data-testid="install-planned-resources" ref={(element) => revealWhen(element, () => props.attempt.sheet()?.resources.some((resource) => !resource.allowed))}>
        <summary>{t("installStore.resourceDetails")}<ChevronDown size={16} aria-hidden="true" /></summary>
        <Show when={props.attempt.sheet()} fallback={<p class="iv-muted">{t("installStore.plannedPending")}</p>}>
          {(sheet) => (
            <>
              <PlannedResources resources={sheet().resources} />
              <p class="iv-muted">{t("installStore.plannedHint")}</p>
            </>
          )}
        </Show>
      </details>
    </section>
  );
}

/**
 * The Plan is ready: what the app creates, its cost, policy reasons and the
 * one apply click. A reopened review first asks the app where it stands
 * (GET /capsules/:id/app): an apply already running is followed instead of
 * offering the click again. A saved state can also belong to a failed or
 * removed app, which must be opened in its own management page.
 */
function PlanReview(props: {
  readonly attempt: InstallAttempt;
  readonly action: ReviewRun;
  readonly onDone: (capsuleId: string) => void;
}) {
  // The coordinator owns the saved Plan ID. Capsule-wide latest work is not
  // retry lineage: only an actual Apply's exact planRunId can replace it.
  let releaseHold: (() => void) | undefined = props.attempt.holdReview();
  let disposed = false;
  let readEpoch = 0;
  onCleanup(() => { disposed = true; readEpoch += 1; releaseHold?.(); });
  // Replacing a response object with the same canonical binding must not
  // remount execution and roll back a Retry's locally retained Plan ID.
  const binding = createMemo(() => [props.action.capsuleId, props.action.planRunId] as const, undefined, {
    equals: (previous, next) => previous[0] === next[0] && previous[1] === next[1],
  });
  const [entry, { refetch }] = createResource(
    binding,
    async ([capsuleId, planRunId]) => {
      const epoch = ++readEpoch;
      const current = () => !disposed && epoch === readEpoch &&
        props.action.capsuleId === capsuleId && props.action.planRunId === planRunId;
      const app = await getCapsuleAppWithSignal(capsuleId, undefined, { isCurrent: current });
      if (!current()) throw new Error(t("installStore.recoveryUnverified"));
      if (app.applied || app.status === "destroyed") {
        const existing = app.applied && app.state === "installed" ? "complete" : "manage";
        return { app, verified: true, existing };
      }
      const latest = app.progress.run ?? app.latestRun;
      const candidateId = latest?.id ?? app.progress.review?.runId;
      if (!candidateId || candidateId === planRunId) return { app, verified: !app.progress.revisionPreparing };
      const candidate = await getRun(candidateId, { isCurrent: current });
      if (!current() || candidate.id !== candidateId || candidate.capsuleId !== capsuleId ||
        candidate.workspaceId !== app.workspaceId) {
        throw new Error(t("installStore.recoveryUnverified"));
      }
      return {
        app,
        verified: !app.progress.revisionPreparing && candidate.type === "apply" && candidate.planRunId === planRunId,
        initialRunId: candidate.id,
      };
    },
  );
  const resolved = () => entry.error ? undefined : entry.latest;
  createEffect(() => {
    const value = resolved();
    if (entry.loading || !value?.verified) {
      releaseHold ??= props.attempt.holdReview();
    } else {
      // Keep answers locked across releasing the temporary resolution hold.
      if (value.initialRunId || value.existing) props.attempt.lockAnswers();
      releaseHold?.();
      releaseHold = undefined;
      if (value.existing === "complete") props.onDone(props.action.capsuleId);
    }
  });
  const block = () => props.attempt.view().applyBlock;
  return (
    <section class="iv-plan-review" data-testid="install-review" data-apply-block={block() ?? ""}>
      <Show when={entry.error}>
        <div class="iv-error" role="alert" data-testid="install-review-read-error">
          <span>{friendlyError(entry.error, t).message}</span>
          <Button type="button" variant="secondary" busy={entry.loading} onClick={() => void refetch()}>{t("common.retry")}</Button>
        </div>
      </Show>
      <Show when={!entry.error}>
      <Show
        when={!entry.loading}
        fallback={<div class="iv-status" role="status"><Spinner size={18} decorative /><span>{t("common.loading")}</span></div>}
      >
        <Show when={!resolved()?.existing} fallback={
          <Show when={resolved()?.existing === "manage" ? resolved()?.app : undefined}>
            {(app) => (
              <div class="iv-status" role="status" data-testid="install-existing-app">
                <p>{t(app().state === "needs_attention"
                  ? "installStore.existingNeedsAttention"
                  : appStateSentence(app()))}</p>
                <Button variant="primary" href={appPageHref(app().capsuleId)}>
                  {t("installStore.manageApp")}
                </Button>
              </div>
            )}
          </Show>
        }>
          <Show when={resolved()?.verified} fallback={
            <div class="iv-error" role="alert" data-testid="install-review-unverified">
              <p>{t("installStore.recoveryUnverifiedHint")}</p>
              <Button type="button" variant="secondary" onClick={() => void refetch()}>{t("common.retry")}</Button>
              <Show when={resolved()?.initialRunId}>{(id) =>
                <Button href={`/runs/${encodeURIComponent(id())}`} variant="ghost">{t("installStore.runDetails")}</Button>
              }</Show>
            </div>
          }>
          <InstallExecution
            showPolicyReasons
            planRunId={props.action.planRunId}
            initialRunId={resolved()?.initialRunId}
            capsuleId={props.action.capsuleId}
            blockedReason={block() ? t(APPLY_WAIT_TEXT[block()!]) : undefined}
            blockedReasonId={props.attempt.view().progress ? APPLY_REASON_ID : undefined}
            onApplyStarted={() => props.attempt.lockAnswers()}
            onDone={() => props.onDone(props.action.capsuleId)}
            restartLabel={t("installStore.problem.restart")}
            onRestart={async () => {
              if (!(await props.attempt.restart())) {
                throw new Error(props.attempt.error() ?? t("installStore.error.unavailable"));
              }
            }}
            onDiscard={async () => {
              await props.attempt.discard();
            }}
          />
          </Show>
        </Show>
      </Show>
      </Show>
    </section>
  );
}

export function InstallScreen(props: {
  readonly attempt: InstallAttempt;
  readonly workspaceId?: string;
  /** The install started from a Store listing (an empty version means its newest release). */
  readonly fromStore: boolean;
  readonly storeModulePath?: string | undefined;
  readonly onDone: (capsuleId: string) => void;
}) {
  let disposed = false;
  onCleanup(() => { disposed = true; });
  const attempt = () => props.attempt;
  const view = () => props.attempt.view();
  const plan = () => props.attempt.response()?.installPlan;
  const sheet = () => props.attempt.sheet();
  const summary = () => props.attempt.reviewSummary();
  const resubmitting = () => {
    const current = sheet();
    return Boolean(current && props.attempt.response()?.userAction.kind === "provide_inputs" && awaitingResubmission(current));
  };
  const busy = () => props.attempt.mutating() !== undefined;
  /** An Apply started: the answers on this screen are what it applies. */
  const locked = () => props.attempt.locked();
  /**
   * A connection can be answered while the sheet is asked for, or changed
   * once the Plan was asked for (preparing the install again); not while a
   * new attempt is still reading the repository.
   */
  const connectionsEditable = () =>
    !locked() && (view().stage === "provide_inputs" || attemptPastInputs(plan()?.phase));
  // The provider row whose connection form is open inside the screen.
  const [connecting, setConnecting] = createSignal<string>();
  const [rowErrors, setRowErrors] = createSignal<Readonly<Record<string, string>>>({});

  const formId = (requirement: GitInstallPlanConnectionRequirement) =>
    `install-connect-${connectionKey(requirement).replace(/[^A-Za-z0-9_-]/gu, "-")}`;

  const setRowError = (requirement: GitInstallPlanConnectionRequirement, message?: string) =>
    setRowErrors((current) => {
      const next = { ...current };
      if (message) next[connectionKey(requirement)] = message;
      else delete next[connectionKey(requirement)];
      return next;
    });

  /** Closing a row's form returns focus that fell to the page to its toggle. */
  const focusToggleIfLost = (requirement: GitInstallPlanConnectionRequirement) =>
    queueMicrotask(() => {
      if (document.activeElement && document.activeElement !== document.body) return;
      document
        .querySelector<HTMLElement>(`[aria-controls="${formId(requirement)}"]`)
        ?.focus({ preventScroll: true });
    });

  const toggleConnect = (requirement: GitInstallPlanConnectionRequirement) => {
    const key = connectionKey(requirement);
    if (connecting() === key) {
      setConnecting(undefined);
      focusToggleIfLost(requirement);
      return;
    }
    setConnecting(key);
  };

  /** A connection saved from the screen is chosen for its row once offered there. */
  const adopt = async (requirement: GitInstallPlanConnectionRequirement, connectionId: string, isCurrent = () => true) => {
    const result = await attempt().adoptConnection(requirement, connectionId, isCurrent);
    if (result === "selected" && isCurrent()) {
      setRowError(requirement);
      if (connecting() === connectionKey(requirement)) {
        setConnecting(undefined);
        focusToggleIfLost(requirement);
      }
    }
    return result;
  };

  // Typed credentials are tested once after saving, as on the connections
  // page; OAuth connections arrive verified and skip the test.
  const verify = async (requirement: GitInstallPlanConnectionRequirement, connectionId: string) => {
    const currentAttempt = attempt();
    const attemptId = plan()?.id;
    const sessionIsCurrent = currentSessionCheck();
    const key = connectionKey(requirement);
    const isCurrent = () => !disposed && sessionIsCurrent() && !locked() &&
      attemptId !== undefined && attempt() === currentAttempt && plan()?.id === attemptId &&
      rows().some((row) => connectionKey(row) === key);
    if (!isCurrent()) return;
    try {
      const result = await testConnection(connectionId, { isCurrent });
      if (!isCurrent()) return;
      if (result.status === "unconfirmed") {
        setRowError(requirement, t("conn.test.unconfirmed"));
        return;
      }
      if (result.status !== "verified") {
        setRowError(requirement, t("conn.test.notReady", {
          status: providerConnectionStatusLabel(result.status),
        }));
        return;
      }
    } catch (cause) {
      if (isCurrent()) setRowError(requirement, friendlyError(cause, t).message);
      return;
    }
    if ((await adopt(requirement, connectionId, isCurrent)) === "not_offered" && isCurrent()) {
      setRowError(requirement, t("installStore.connectionNotAllowed"));
    }
  };

  // Rows and fields are keyed by identity strings, so a new answer from the
  // coordinator keeps their DOM (and a half-filled connection form) in place.
  const sameKeys = (left: readonly string[], right: readonly string[]) =>
    left.length === right.length && left.every((key, index) => key === right[index]);
  const rows = () => props.attempt.connectionRows();
  const rowKeys = createMemo(() => rows().map(connectionKey), [], { equals: sameKeys });
  const requirementFor = (key: string) => rows().find((requirement) => connectionKey(requirement) === key);
  const missingRows = () => rows().filter((requirement) => !selectedCandidate(requirement)).length;
  const interfaces = () => props.attempt.interfaceRows();
  const interfaceKeys = createMemo(() => interfaces().map((requirement) => requirement.requirementKey), [], { equals: sameKeys });
  const interfaceFor = (key: string) => interfaces().find((requirement) => requirement.requirementKey === key);

  const InterfaceRow = (rowProps: { readonly requirement: GitInstallPlanInterfaceRequirement; readonly index: number }) => {
    const requirement = () => rowProps.requirement;
    const selected = () => selectedInterfaceCandidate(requirement());
    const duplicate = () => selected() && interfaces().some((row) =>
      row.requirementKey !== requirement().requirementKey &&
      row.choice?.kind === "interface" && row.choice.interfaceId === selected()?.id
    );
    const selectedValue = () => requirement().choice?.kind === "later" ? "later" : selected()?.id ?? "";
    return (
      <article
        class="iv-connection-row"
        data-testid="install-required-interface"
        data-requirement-key={requirement().requirementKey}
        data-interface-state={duplicate() ? "duplicate" : selected() ? "selected" : requirement().choice?.kind === "later" ? "later" : "missing"}
      >
        <div class="iv-connection-head">
          <strong>{interfaceLabel(requirement().requirementKey)}</strong>
          <Show when={requirement().autoSelected && selected()}>
            <Badge tone="ok">{t("installStore.interfaces.automatic")}</Badge>
          </Show>
        </div>
        <p class="iv-muted">{t("installStore.interfaces.type")}: {interfaceLabel(requirement().type)} {requirement().version}</p>
        <Show when={requirement().permissions.length > 0}>
          <p class="iv-muted">{t("installStore.interfaces.permissions")}: {requirement().permissions.map(interfaceLabel).join(", ")}</p>
        </Show>
        <Show when={requirement().linkStoreUnavailable}>
          <p class="iv-muted" data-testid="install-interface-store-unavailable">{t("installStore.interfaces.storeUnavailable")}</p>
        </Show>
        <Show when={duplicate()}>
          <p class="iv-muted">{t("installStore.interfaces.duplicate")}</p>
        </Show>
        <Show when={requirement().candidates.length > 0} fallback={<p class="iv-muted">{t("installStore.interfaces.none")}</p>}>
          <FormField label={`${t("installStore.interfaces.choose")} ${rowProps.index + 1}: ${interfaceLabel(requirement().requirementKey)}`} required>
            <Select
              value={selectedValue()}
              disabled={busy() || resubmitting() || !connectionsEditable()}
              data-testid="install-interface-choice"
              data-requirement-key={requirement().requirementKey}
              onChange={async (event) => {
                const element = event.currentTarget;
                const value = element.value;
                const choice = value === "later" ? { kind: "later" as const }
                  : value ? { kind: "interface" as const, interfaceId: value } : undefined;
                await attempt().chooseInterface(requirement(), choice);
                element.value = selectedValue();
              }}
            >
              <option value="" disabled selected={selectedValue() === ""}>{t("installStore.interfaces.choose")}</option>
              <For each={requirement().candidates}>
                {(candidate) => <option value={candidate.id} selected={selectedValue() === candidate.id}>{candidate.capsuleName} — {candidate.name}</option>}
              </For>
              <option value="later" selected={selectedValue() === "later"}>{t("installStore.interfaces.later")}</option>
            </Select>
          </FormField>
        </Show>
      </article>
    );
  };

  const ConnectionRow = (rowProps: { readonly requirement: GitInstallPlanConnectionRequirement }) => {
    const requirement = () => rowProps.requirement;
    const selected = () => selectedCandidate(requirement());
    const open = () => connecting() === connectionKey(requirement());
    const choosable = () =>
      !resubmitting() &&
      (requirement().candidates.length > 1 || (requirement().candidates.length === 1 && !selected()));
    return (
      <article
        class="iv-connection-row"
        data-testid="install-required-connection"
        data-provider-source={requirement().provider}
        data-module-local-name={requirement().moduleLocalName}
        data-child-alias={requirement().childAlias ?? ""}
        data-connection-state={selected() ? "connected" : "missing"}
      >
        <div class="iv-connection-head">
          <strong>
            {readableProviderSourceLabel(requirement().provider)}
            {requirement().childAlias ? ` (${requirement().childAlias})` : ""}
          </strong>
          <Badge tone={selected() ? "ok" : "warn"}>
            {selected() ? `✓ ${t("installStore.connectionReady")}` : t("installStore.connectionMissing")}
          </Badge>
        </div>
        <Show
          when={choosable()}
          fallback={
            <Show when={selected()}>
              {(connection) => <p class="iv-connection-name">{connection().displayName}</p>}
            </Show>
          }
        >
          <FormField label={t("installStore.destination")} required>
            <Select
              value={selected()?.id ?? ""}
              disabled={busy() || !connectionsEditable()}
              onChange={async (event) => {
                const element = event.currentTarget;
                // A refused choice must not stay shown: return to the
                // current selection.
                if (!(await attempt().chooseConnection(requirement(), element.value))) {
                  element.value = selectedCandidate(requirement())?.id ?? "";
                }
              }}
            >
              <option value="">{t("installStore.chooseConnection")}</option>
              <For each={requirement().candidates}>
                {(candidate) => (
                  <option value={candidate.id} selected={candidate.id === selected()?.id}>
                    {candidate.displayName}
                  </option>
                )}
              </For>
            </Select>
          </FormField>
        </Show>
        <Show when={!resubmitting() && connectionsEditable()}>
          <div class="iv-action-row">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              icon={<PlugZap size={16} />}
              aria-expanded={open()}
              aria-controls={formId(requirement())}
              onClick={() => toggleConnect(requirement())}
            >
              {open()
                ? t("installStore.closePanel")
                : requirement().candidates.length === 0
                  ? t("installStore.connect")
                  : t("installStore.addConnection")}
            </Button>
          </div>
        </Show>
        <Show when={rowErrors()[connectionKey(requirement())]}>
          {(message) => <p class="iv-muted" role="alert">{message()}</p>}
        </Show>
        <Show when={open()}>
          <div class="iv-inline-connect" id={formId(requirement())}>
            {/* The form reads the setup catalog; suspend here, not the page. */}
            <Suspense fallback={<div role="status"><Spinner size={18} decorative />{t("common.loading")}</div>}>
              <div>
                <ConnectionCreateForm
                  workspaceId={props.workspaceId}
                  initialProviderSource={requirement().provider}
                  restrictToInitialProvider
                  onCreated={async (connection) => {
                    // A saved OAuth connection is already verified; a typed one
                    // is tested first (verifyConnection) and adopted there.
                    if (connection.status === "verified") {
                      if ((await adopt(requirement(), connection.id)) === "not_offered") {
                        setRowError(requirement(), t("installStore.connectionNotAllowed"));
                      }
                    }
                  }}
                  verifyConnection={(connectionId) => verify(requirement(), connectionId)}
                />
              </div>
            </Suspense>
          </div>
        </Show>
      </article>
    );
  };

  // Settings are checked against the sheet the person sees, whatever the
  // coordinator is doing now.
  const settingsCheck = createMemo(() => {
    const current = sheet();
    return current ? continueVariables(current, props.attempt.drafts()) : undefined;
  });

  const draftText = (variable: GitInstallPlanVariablePresentation) => {
    const draft = attempt().drafts()[variable.name];
    return draft?.touched || variable.sensitive ? (draft?.value ?? "") : variableInitialText(variable);
  };

  const fieldHint = (variable: GitInstallPlanVariablePresentation) => {
    const description = localizedText(variable.description, "");
    const note = variable.sensitive
      ? variable.type === "json"
        ? `${t("installStore.secretJsonHint")} ${t("installStore.secretHint")}`
        : t("installStore.secretHint")
      : variable.derivedDefault
        ? t("installStore.derivedHint")
        : "";
    return [description, note].filter(Boolean).join(" ") || undefined;
  };

  const VariableField = (fieldProps: { readonly variable: GitInstallPlanVariablePresentation }) => {
    const variable = () => fieldProps.variable;
    const fieldLocked = () => locked() || variable().userEditable === false;
    const standardUrl = () => {
      const draft = attempt().drafts()[variable().name];
      return !draft?.touched || draft.publicEndpoint !== undefined;
    };
    const suggestedUrl = () => {
      const draft = attempt().drafts()[variable().name];
      return draft?.publicEndpoint?.confirmed && !invalid() ? draft.value : undefined;
    };
    const invalid = () => {
      const check = settingsCheck();
      return Boolean(check && !check.ok && check.invalid.includes(variable().name));
    };
    // A choice counts at once; typed text counts when its field is left.
    const choose = (value: string) => attempt().setDraft(variable().name, value);
    const type = (value: string) => attempt().setDraft(variable().name, value, { typing: true });
    const leave = () => attempt().commitDraft(variable().name);
    const leaveOnEnter = (event: KeyboardEvent) => {
      // Enter that confirms an IME conversion must not commit the setting
      // (and start preparing the install again) with half-typed text.
      if (event.key === "Enter" && !isImeComposing(event)) {
        event.preventDefault();
        leave();
      }
    };
    return (
      <FormField
        as={isCloudflarePublicUrl(variable()) ? "group" : "label"}
        label={localizedText(variable().label, variable().name)}
        hint={fieldHint(variable())}
        error={invalid() ? t("installStore.settingInvalid") : undefined}
        required={variable().required}
      >
        <Switch
          fallback={
            <Input
              type={variable().sensitive ? "password" : variable().type === "number" ? "number" : "text"}
              inputmode={variable().sensitive && variable().type === "number" ? "decimal" : undefined}
              autocomplete={variable().sensitive ? "new-password" : "off"}
              value={draftText(variable())}
              placeholder={variable().sensitive ? undefined : variable().placeholder}
              spellcheck={false}
              disabled={fieldLocked()}
              data-variable-name={variable().name}
              onInput={(event) => type(event.currentTarget.value)}
              onBlur={leave}
              onKeyDown={leaveOnEnter}
            />
          }
        >
          <Match when={isCloudflarePublicUrl(variable())}>
            <div class="iv-public-url" data-testid="install-public-url">
              <Show when={standardUrl()} fallback={
                <Input type="url" aria-label={localizedText(variable().label, variable().name)} autocomplete="off" value={draftText(variable())} placeholder={variable().placeholder}
                  spellcheck={false} disabled={fieldLocked()} data-variable-name={variable().name}
                  onInput={(event) => type(event.currentTarget.value)} onBlur={leave} onKeyDown={leaveOnEnter} />
              }>
                <Show when={suggestedUrl()} fallback={
                  <div class="iv-public-url-pending" role="status">
                    <span>{t(attempt().settingsChoicesLoading() ? "installStore.urlLoading" : "installStore.urlUnavailable")}</span>
                    <Button size="sm" variant="secondary" disabled={fieldLocked() || attempt().settingsChoicesLoading() || resubmitting()}
                      onClick={() => void attempt().loadConnectionSettings()}>{t("common.retry")}</Button>
                  </div>
                }>{(url) => <output class="iv-public-url-value" data-variable-name={variable().name}>{url()}</output>}</Show>
              </Show>
              <details class="iv-public-url-options" data-testid="install-public-url-options">
                <summary>{t("installStore.changePublicUrl")}</summary>
                <div class="iv-public-url-modes" role="group" aria-label={localizedText(variable().label, variable().name)}>
                  <Button size="sm" variant="secondary" aria-pressed={standardUrl()} disabled={fieldLocked() || resubmitting()}
                    onClick={() => attempt().useStandardPublicUrl(variable().name)}>{t("installStore.standardUrl")}</Button>
                  <Button size="sm" variant="secondary" aria-pressed={!standardUrl()} disabled={fieldLocked() || resubmitting()}
                    onClick={() => { if (standardUrl()) type(suggestedUrl() ?? ""); }}>{t("installStore.customUrl")}</Button>
                </div>
              </details>
            </div>
          </Match>
          {/* A yes/no setting is a choice even when it is write-only: the
              value lives only in this page's memory either way. */}
          <Match when={variable().type === "boolean"}>
            <Select
              value={draftText(variable())}
              disabled={fieldLocked()}
              data-variable-name={variable().name}
              onChange={(event) => choose(event.currentTarget.value)}
            >
              <option value="">{t("installStore.selectValue")}</option>
              <option value="true">{t("installStore.yes")}</option>
              <option value="false">{t("installStore.no")}</option>
            </Select>
          </Match>
          {/* A JSON value gets lines to edit. A write-only one stays a
              password field instead (one line: JSON needs no line breaks),
              so no browser ever shows it as typed. */}
          <Match when={variable().type === "json" && !variable().sensitive}>
            <div>
            <Show when={variable().defaultValue === undefined && !variable().derivedDefault && !resubmitting()}>
            <Button size="sm" variant="secondary" disabled={fieldLocked() || attempt().settingsChoicesLoading()}
              onClick={() => void attempt().loadConnectionSettings()}>
              {t("installStore.connectionSettings")}
            </Button>
            <For each={attempt().connectionSettings()}>{(choice) =>
              <Button size="sm" variant="secondary" disabled={fieldLocked()}
                onClick={() => attempt().applyConnectionSettings(variable().name, choice)}>
                {choice.displayName} · {readableProviderSourceLabel(choice.provider)} · {choice.moduleLocalName}
                {choice.childAlias ? ` · ${choice.childAlias}` : ""}{choice.rootAlias ? ` · ${choice.rootAlias}` : ""}: {JSON.stringify(choice.value)}
              </Button>
            }</For>
            </Show>
            <Textarea
              value={draftText(variable())}
              spellcheck={false}
              autocomplete="off"
              disabled={fieldLocked()}
              data-variable-name={variable().name}
              onInput={(event) => type(event.currentTarget.value)}
              onBlur={leave}
            />
            </div>
          </Match>
        </Switch>
      </FormField>
    );
  };

  const variables = () => {
    const current = sheet();
    return current ? sheetVariables(current) : [];
  };
  const requiredNames = createMemo(
    () => variables().filter((variable) => variable.required).map((variable) => variable.name),
    [],
    { equals: sameKeys },
  );
  const optionalNames = createMemo(
    () => variables().filter((variable) => !variable.required).map((variable) => variable.name),
    [],
    { equals: sameKeys },
  );
  const variableFor = (name: string) => variables().find((variable) => variable.name === name);

  // --- name and version ---------------------------------------------------------
  const currentName = () => sheet()?.name.current ?? plan()?.capsule.name ?? "";
  const nameText = () => attempt().nameDraft() ?? currentName();
  const nameError = () => {
    const typed = attempt().nameDraft()?.trim();
    if (typed !== undefined && typed !== currentName() && !appNameValue(typed)) return t("installStore.invalidName");
    return view().nameProblem === "conflict" ? t("installStore.nameTaken") : undefined;
  };
  const proposedName = () => {
    const current = sheet();
    return current && view().stage === "provide_inputs" && current.name.conflict && !resubmitting() &&
        current.name.proposed !== current.name.current && nameText() !== current.name.proposed
      ? current.name.proposed
      : undefined;
  };
  const versionShown = () => {
    const typed = attempt().refDraft();
    if (typed !== undefined) return typed;
    const ref = plan()?.source.ref ?? "";
    const resolved = attempt().resolvedVersion();
    if (attempt().latestSelected()) return "";
    if (resolved && resolved.commit === ref) return resolved.tag;
    return ref === "HEAD" && !props.fromStore ? "" : ref;
  };
  const versionText = () => attempt().versionDraft() ?? versionShown();
  const modulePath = () => sheet()?.modulePath ?? summary()?.modulePath ?? plan()?.installModulePath;
  const explicitlySelected = () => Boolean(plan()?.options.modulePath) && props.storeModulePath !== modulePath();
  const configurationLabel = () => {
    if (moduleAction()) return t("installStore.configurationRequired");
    const selected = modulePath();
    if (selected === undefined) return t("installStore.configurationChecking");
    if (props.storeModulePath === selected) return t("installStore.configurationStore");
    return t(plan()?.options.modulePath === undefined
      ? "installStore.configurationAutomatic"
      : "installStore.configurationSelected");
  };

  const reviewAction = () => {
    const action = props.attempt.response()?.userAction;
    return view().stage === "review" && action?.kind === "review_run" ? action : undefined;
  };
  const moduleAction = () => {
    const action = props.attempt.response()?.userAction;
    return view().stage === "choose_module" && action?.kind === "choose_module" ? action : undefined;
  };

  return (
    <section
      class="iv-workbench iv-sheet"
      data-testid="install-configuration"
      data-install-state={view().applyBlock ?? "review"}
      aria-labelledby="iv-sheet-title"
    >
      <div class="iv-section-head iv-visually-hidden">
        <h2 id="iv-sheet-title" data-stage-heading tabindex="-1">{t("installStore.sheetTitle")}</h2>
      </div>
      <ScreenError attempt={props.attempt} />

      <div class="iv-configuration-content" id="iv-configuration-editor">
          <Show when={resubmitting()}>
            <aside class="iv-setup-note" role="status" data-testid="install-resubmit">
              <strong>{t("installStore.resubmitTitle")}</strong>
              <p>{t("installStore.resubmitHint")}</p>
            </aside>
          </Show>
          <Show when={moduleAction()}>{(action) => <ModuleChoice attempt={props.attempt} action={action()} />}</Show>
          <Show when={rows().length > 0 || (summary()?.connections.length ?? 0) > 0}>
            <section class="iv-settings iv-connections" data-testid="install-connections" aria-labelledby="iv-connections-title">
              <h3 id="iv-connections-title">{t("installStore.cloudConnection")}</h3>
              <Show when={missingRows() > 0}>
                <p class="iv-muted">{t("installStore.providerHint")}</p>
              </Show>
              <For each={rowKeys()}>
                {(key) => (
                  <Show when={requirementFor(key)}>
                    {(requirement) => <ConnectionRow requirement={requirement()} />}
                  </Show>
                )}
              </For>
              <For each={summary()?.connections}>
                {(connection) => (
                  <article class="iv-connection-row" data-testid="install-required-connection"
                    data-provider-source={connection.provider} data-module-local-name={connection.moduleLocalName}
                    data-child-alias={connection.childAlias ?? ""} data-connection-state="selected">
                    <div class="iv-connection-head">
                      <strong>{readableProviderSourceLabel(connection.provider)}{connection.childAlias ? ` (${connection.childAlias})` : ""}</strong>
                      <Show when={connection.autoSelected === true}>
                        <Badge>{t("installStore.interfaces.automatic")}</Badge>
                      </Show>
                    </div>
                    <p class="iv-connection-name">{connection.displayName}</p>
                  </article>
                )}
              </For>
            </section>
          </Show>

          <Show when={interfaces().length > 0 || (summary()?.interfaces.length ?? 0) > 0}>
            <section class="iv-sheet-block" aria-labelledby="iv-interfaces-title" data-testid="install-interfaces">
              <h3 id="iv-interfaces-title">{t("installStore.interfaces.title")}</h3>
              <For each={interfaceKeys()}>
                {(key, index) => <Show when={interfaceFor(key)}>{(requirement) => <InterfaceRow requirement={requirement()} index={index()} />}</Show>}
              </For>
              <For each={summary()?.interfaces}>
                {(link) => (
                  <article class="iv-connection-row" data-testid="install-required-interface" data-requirement-key={link.requirementKey}>
                    <div class="iv-connection-head">
                      <strong>{interfaceLabel(link.requirementKey)}</strong>
                      <Show when={link.autoSelected}><Badge>{t("installStore.interfaces.automatic")}</Badge></Show>
                    </div>
                    <p class="iv-connection-name">{link.choice.kind === "interface" ? link.displayName || link.choice.interfaceId : t("installStore.interfaces.later")}</p>
                  </article>
                )}
              </For>
            </section>
          </Show>

          <Show when={!summary() && requiredNames().length > 0}>
            <section class="iv-settings" aria-label={t("installStore.setupTitle")} data-testid="install-settings">
              <h3>{t("installStore.setupTitle")}</h3>
              <div class="iv-fields">
                  <For each={requiredNames()}>
                    {(name) => <Show when={variableFor(name)}>{(variable) => <VariableField variable={variable()} />}</Show>}
                  </For>
              </div>
            </section>
          </Show>

          <details class="iv-disclosure" data-testid="install-customization" ref={(element) => revealWhen(element, () => {
            const check = settingsCheck();
            return nameError() || proposedName() || (check && !check.ok && check.invalid.some((name) => optionalNames().includes(name)));
          })}>
            <summary>{t("installStore.optionalSettings")}</summary>
              <div class="iv-choices" data-testid="install-basics" role="group" aria-label={t("installStore.basicsTitle")}>
                <details class="iv-choice iv-version-choice" data-testid="install-version-choice">
                  <summary><span>{t("installStore.versionLabel")}</span><strong>{versionText() ? versionLabel(versionText()) ?? t("installStore.defaultBranch") : t(props.fromStore ? "installStore.latest" : "installStore.defaultBranch")}</strong><ChevronDown size={16} aria-hidden="true" /></summary>
                  <div class="iv-choice-content">
                  <FormField
                    label={t("installStore.sourceRef")}
                    hint={props.fromStore ? t("installStore.sourceRefStableHint") : t("installStore.sourceRefHint")}
                  >
                    <Input
                      value={versionText()}
                      placeholder={props.fromStore ? t("installStore.sourceRefStable") : undefined}
                      spellcheck={false}
                      disabled={resubmitting() || !plan() || locked()}
                      data-testid="install-version"
                      onInput={(event) => attempt().setVersionDraft(event.currentTarget.value)}
                      onBlur={() => attempt().commitVersion()}
                      onKeyDown={(event) => {
                        if (event.key === "Enter" && !isImeComposing(event)) {
                          event.preventDefault();
                          attempt().commitVersion();
                        }
                      }}
                    />
                  </FormField>
                  </div>
                </details>
                <div class="iv-configuration-summary" data-testid="install-configuration-choice">
                  <span>{t("installStore.configuration")}</span>
                  <span class="iv-choice-selection">
                    <strong data-testid="install-selected-configuration">{configurationLabel()}</strong>
                    <Show when={!moduleAction() && explicitlySelected() && modulePath() && modulePath() !== "."}>
                      <span class="iv-choice-context">{modulePath()}</span>
                    </Show>
                  </span>
                </div>
              </div>
            <section data-testid="install-name-settings">
              <FormField label={t("installStore.name")} hint={t("installStore.nameHint")} error={nameError()} required>
                <Input
                  value={nameText()}
                  spellcheck={false}
                  disabled={!sheet() || resubmitting() || locked()}
                  data-testid="install-app-name"
                  onInput={(event) => attempt().setNameDraft(event.currentTarget.value)}
                  onBlur={() => void attempt().saveName()}
                  onKeyDown={(event) => {
                    if (event.key === "Enter" && !isImeComposing(event)) {
                      event.preventDefault();
                      void attempt().saveName();
                    }
                  }}
                />
              </FormField>
              <Show when={proposedName()}>
                {(proposed) => (
                  <div class="iv-action-row iv-name-proposal">
                    <Button
                      type="button"
                      variant="secondary"
                      size="sm"
                      disabled={busy()}
                      onClick={() => {
                        attempt().setNameDraft(proposed());
                        void attempt().saveName();
                      }}
                    >
                      {t("installStore.useProposedName", { name: proposed() })}
                    </Button>
                  </div>
                )}
              </Show>
            </section>
            <Show when={summary()}>
              <div class="iv-action-row">
                <Button
                  type="button"
                  variant="secondary"
                  disabled={busy() || locked()}
                  data-testid="install-review-edit"
                  onClick={() => void attempt().editReviewSummary()}
                >
                  {t("installStore.reviewEdit")}
                </Button>
                <p class="iv-muted">{t("installStore.reviewEditHint")}</p>
              </div>
            </Show>
            <Show when={summary()}>
              {(review) => (
                <div class="iv-fields">
                  <For each={review().settings}>
                    {(setting) => (
                      <FormField label={setting.name}>
                        <output data-variable-name={setting.name}>
                          {setting.sensitive || setting.value === undefined
                            ? t(setting.set ? "installStore.reviewSet" : "installStore.reviewNotSet")
                            : typeof setting.value === "string" ? setting.value : JSON.stringify(setting.value)}
                        </output>
                      </FormField>
                    )}
                  </For>
                </div>
              )}
            </Show>
            <Show when={!summary() && optionalNames().length > 0}>
              <section data-testid="install-optional-settings">
                <p class="iv-muted">{t("installStore.optionalSettingsHint")}</p>
                <div class="iv-fields">
                  <For each={optionalNames()}>
                    {(name) => <Show when={variableFor(name)}>{(variable) => <VariableField variable={variable()} />}</Show>}
                  </For>
                </div>
              </section>
            </Show>
          </details>

      </div>

      <ProgressLine attempt={props.attempt} />
      <Show when={reviewAction()} fallback={<PlanPreview attempt={props.attempt} />}>
        {(action) => <PlanReview attempt={props.attempt} action={action()} onDone={props.onDone} />}
      </Show>
    </section>
  );
}
