/**
 * The installed-app page (TASK-0115): one page for keeping an installed app.
 *
 * The control plane computes the app's state, its one primary action, its
 * ordered problems, every screen it can open, its version facts, what is in
 * progress and the uninstall terms (`GET /capsules/:id/app`); this page shows
 * that view and turns each action into the matching in-page flow. Its
 * sections follow what a person does with the app: open it and see its
 * state, deal with its problems, update or change its version, change its
 * settings and connections, see what it created and what that costs, read
 * its history (`GET /capsules/:id/runs`, page by
 * page), and uninstall it. Every change is reviewed in place — the exact
 * resource list and cost — and applies only from the explicit "Allow and …"
 * click; nothing is applied automatically and no consent travels in a URL or
 * storage.
 *
 * Rendered by the canonical `/apps/:id` route and, once an install completes,
 * by the install page, so an installed app reads the same wherever it is
 * opened.
 */
import "./app-page.css";
import "../../styles/wave-a.css";
import "../../styles/wave-b.css";
import "../new/install-view.css";
import {
  batch,
  createEffect,
  createMemo,
  createResource,
  createSignal,
  For,
  Match,
  on,
  onCleanup,
  onMount,
  Show,
  Switch,
  type Accessor,
  type JSX,
  type Resource,
  type ResourceActions,
} from "solid-js";
import { useLocation, useNavigate } from "@solidjs/router";
import type { DestroyProviderConnectionReplacement } from "takosumi-contract";
import {
  ChevronLeft, Clock3, FolderOpen, Link2, Plug, RefreshCw, Settings2, Smartphone, Trash2, Users,
} from "lucide-solid";
import AppFace from "../../components/AppFace.tsx";
import { Button, EmptyState, Skeleton, Toast } from "../../components/ui/index.ts";
import {
  cancelCapsuleUninstall,
  type CapsuleAppAction,
  type CapsuleAppProblem,
  type CapsuleAppView,
  type CapsuleCurrentResourceInventory,
  type CapsuleRunPage,
  type Capsule,
  ControlApiError,
  createCapsuleDestroyRecoveryPlan,
  advanceGitInstallPlan,
  advanceGitRevisionPlan,
  deleteCapsule,
  extractRunId,
  getCapsule,
  getAppConnectionChoices,
  resetAppOwnershipCache,
  getCapsuleApp,
  type CapsuleAppReadOptions,
  getCapsuleConfigurationContext,
  getCapsuleProviderBindingSet,
  getCapsuleUsageSummary,
  getCurrentResourceInventory,
  getInstallConfig,
  getRun,
  isInterfaceMaterializationRetryStale,
  isRevisionAlreadyCurrent,
  listCapsuleRuns,
  listProviderConnections,
  listSourceSnapshots,
  listStateVersions,
  type PublicStateVersion,
  planCapsule,
  requireReviewableRevisionPlan,
  resumeCapsuleConfigurationPlan,
  retryCapsuleInterfaceMaterializationFailure,
  type Run,
  type RunType,
  setCapsuleAutoUpdate,
} from "../../lib/control-api.ts";
import { useConfirmDialog } from "../../lib/confirm-dialog.ts";
import { friendlyError } from "../../lib/error-copy.ts";
import { clearCapsuleListCache } from "../../lib/capsule-list.ts";
import { createLastGoodValue, readyOrUndefined } from "../../lib/resource-read.ts";
import {
  releaseObservedRevisionPlanAttempt,
  type RevisionPlanAttemptScope,
  type RevisionPlanAttemptStore,
} from "../../lib/revision-plan-attempt.ts";
import { appUninstallConnectionNotice, appUninstallRecoveryConnections, appUninstallRecoveryMode, observeUninstallReadback, readUninstallPreflight } from "../../lib/capsule-uninstall.ts";
import {
  holdUninstallReview,
  isUninstallReviewHeld,
  reservedUninstallReview,
  submittedUninstallReview,
  trackSubmittedUninstallReview,
} from "../../lib/uninstall-review-hold.ts";
import { capsuleDisplayName } from "../../lib/capsules-ui.ts";
import { currentSessionCheck } from "../account/lib/session.ts";
import {
  APP_HISTORY_RUN_TYPES,
  appPrimaryActionLabel,
  appPrimaryStep,
  appInstalledRef,
  appVersionChangeBusy,
  appRunHistory,
  type AppOlderHistory,
  appStateSentence,
  appViewIncomplete,
  isSettled,
  mergeAppHistoryPages,
  openableScreens,
  primaryProblem,
  reviewPurposeForRun,
  settledValue,
  stateVersionLabels,
} from "../../lib/app-page.ts";
import { APP_PAGE_SECTIONS, appPageHref, installAttemptHref, reinstallHref, uninstallConnectionsHref, type AppPageSection } from "../../lib/app-links.ts";
import { listAppHostedResources } from "../../lib/app-hosted-resources.ts";
import {
  defaultRetryPlanApi,
  previewRetryChange,
  retryPlanForRun,
  type RetryPlanApi,
} from "../../lib/run-retry.ts";
import { runMutationOutcomeUnknown } from "../../lib/run-errors.ts";
import { locale, setDocumentTitle, t, type MessageKey } from "../../i18n/index.ts";
import InstallExecution, { type ReviewPurpose, type UninstallConnectionReviewStage } from "../new/InstallExecution.tsx";
import { AppManagementRow, AppSection, AppSectionVisibility, OpenAppButton } from "./app-ui.tsx";
import { currentOpenPlatform, rememberedOpenChoice } from "../../lib/open-choice-state.ts";
import { phoneClient } from "../../lib/open-routing.ts";
import AppAttentionSection from "./AppAttentionSection.tsx";
import AppPhoneSection from "./AppPhoneSection.tsx";
import AppVersionSection from "./AppVersionSection.tsx";
import AppReAdoptionInputs from "./AppReAdoptionInputs.tsx";
import { reAdoptionRevisionFromApp, reAdoptionRevisionFromError } from "../../lib/re-adoption-inputs.ts";
import AppSettingsSection from "./AppSettingsSection.tsx";
import AppCreatedSection from "./AppCreatedSection.tsx";
import AppHistorySection from "./AppHistorySection.tsx";
import AppLinkedSection from "./AppLinkedSection.tsx";
import AppSharingSection from "./AppSharingSection.tsx";
import AppUninstallConnectionRecovery from "./AppUninstallConnectionRecovery.tsx";
import { appPrimaryAllowed, isAppRemovalRun, resolveAppRole } from "../../lib/app-access.ts";
import { randomUuid } from "../../lib/random-uuid.ts";
import RunPolicyReasons from "./RunPolicyReasons.tsx";

/** Runs read per history page (the server accepts at most 100). */
export const APP_HISTORY_PAGE_SIZE = 20;

export type ReviewSection = "attention" | "version" | "settings";

interface ActiveReview {
  readonly section: ReviewSection;
  readonly purpose: ReviewPurpose;
  readonly planRunId: string;
  /** A run to follow first (an Apply already under way). */
  readonly initialRunId?: string;
  /** Recreates the same request when its review fails. */
  readonly restart?: () => Promise<string | null | undefined>;
  /** Opened because the server reported work in progress, not by a click. */
  readonly auto?: boolean;
}

type RemovalReceipt = NonNullable<ReturnType<typeof reservedUninstallReview>>;

const DONE_MESSAGE: Readonly<Record<ReviewPurpose, MessageKey>> = {
  install: "app.review.doneInstall",
  update: "app.review.doneUpdate",
  apply: "app.review.doneApply",
  uninstall: "app.review.doneUninstall",
};

/** States in which the server is still working on the app. */
const IN_PROGRESS_STATES = new Set<CapsuleAppView["state"]>([
  "installing",
  "updating",
  "uninstalling",
]);
const UNINSTALL_READ_TIMEOUT_MS = 5_000;

/** True only for a genuine "this app does not exist" answer. */
function isCapsuleNotFound(error: unknown): boolean {
  return (
    error instanceof ControlApiError &&
    (error.status === 404 || error.code === "not_found")
  );
}

function scrollToSection(section: AppPageSection | "review") {
  const id = section === "review" ? "app-review" : APP_PAGE_SECTIONS[section];
  document.getElementById(id)?.scrollIntoView({ block: "start", behavior: "instant" });
}

type AppManageProps = {
  readonly capsuleId: string;
  /** The canonical route can retire before the router unmounts this view. */
  readonly routeIsCurrent?: () => boolean;
  /** Signed-in principal (kept for embedding pages; screens come from the server). */
  readonly principalId?: string;
  readonly accountId?: string;
  /** The app pane selected by a canonical URL fragment. */
  readonly section?: AppPageSection;
  /**
   * The screen whose chooser the URL opens (`?open=<interface>`), and whether
   * Android's fallback brought the person back because the app did not open.
   */
  readonly openChooser?: { readonly interfaceId?: string; readonly missing: boolean };
  /** Shown once right after the install page applied the first install. */
  readonly justInstalled?: boolean;
  /** Every fresh read of the app, so an embedding page can follow it. */
  readonly onCapsule?: (capsule: Capsule) => void;
};

type AppConfigurationContext = Awaited<ReturnType<typeof getCapsuleConfigurationContext>>;
type AppReadTrigger = AbortSignal | CapsuleAppReadOptions;

type AppManagementReads = {
  readonly readOptions: (id: string, trigger?: AppReadTrigger | boolean) => CapsuleAppReadOptions & { readonly isCurrent: () => boolean };
  readonly context: Resource<AppConfigurationContext>;
  readonly contextLatest: Accessor<AppConfigurationContext | undefined>;
  readonly refetchContext: ResourceActions<AppConfigurationContext | undefined, AppReadTrigger>["refetch"];
  readonly appView: Resource<CapsuleAppView>;
  readonly app: Accessor<CapsuleAppView | undefined>;
  readonly refetchApp: ResourceActions<CapsuleAppView | undefined, AppReadTrigger>["refetch"];
};

function isAppReadRefusal(error: unknown): error is ControlApiError {
  return error instanceof ControlApiError &&
    (error.status === 401 || error.status === 403 || error.status === 404);
}

export default function AppManagePage(props: AppManageProps): JSX.Element {
  let disposed = false;
  let accessEpoch = 0;
  onCleanup(() => { disposed = true; });
  const capsuleId = () => props.capsuleId;
  const readOptions = (id: string, trigger?: AppReadTrigger | boolean) => {
    const options = trigger instanceof AbortSignal ? { signal: trigger } :
      typeof trigger === "object" ? trigger : {};
    const epoch = accessEpoch;
    const account = props.accountId;
    const principal = props.principalId;
    const sessionIsCurrent = currentSessionCheck();
    const routeIsCurrent = props.routeIsCurrent;
    // The incoming page's first reads can run during a router transition,
    // before the router commits the new path to browser history.
    const entryPath = trigger === false && routeIsCurrent && !routeIsCurrent() ? window.location.pathname : undefined;
    return {
      ...options,
      isCurrent: () => !disposed && accessEpoch === epoch && capsuleId() === id &&
        account === props.accountId && principal === props.principalId && sessionIsCurrent() &&
        (!routeIsCurrent || routeIsCurrent() ||
          (entryPath !== undefined && entryPath === window.location.pathname)) &&
        (options.isCurrent?.() ?? true),
    };
  };

  const [context, { refetch: refetchContext }] = createResource<AppConfigurationContext, string, AppReadTrigger>(
    capsuleId,
    (id, { refetching }) => getCapsuleConfigurationContext(id, {
      ...readOptions(id, refetching), reuseRecentSharedAuthProbe: !refetching,
    }),
  );
  const [appView, { refetch: refetchApp }] = createResource<CapsuleAppView, string, AppReadTrigger>(
    capsuleId,
    (id, { refetching }) => {
      const options = readOptions(id, refetching);
      return getCapsuleApp(id, options);
    },
  );
  // Retain a view through transport failures while the app is still readable.
  const contextLatest = createLastGoodValue(context, (value) => value.capsule.id === capsuleId(),
    (error) => !isAppReadRefusal(error));
  const app = createLastGoodValue(appView, (value) => value.capsuleId === capsuleId(),
    (error) => !isAppReadRefusal(error));
  const [refusal, setRefusal] = createSignal<ControlApiError>();
  const [retrying, setRetrying] = createSignal(false);
  const resourceRefusal = () => isAppReadRefusal(context.error) ? context.error :
    isAppReadRefusal(appView.error) ? appView.error : undefined;
  createEffect(on(resourceRefusal, (error) => {
    if (!error || refusal()) return;
    accessEpoch += 1;
    resetAppOwnershipCache();
    setRefusal(error);
  }));

  const retryAppReads = async () => {
    if (retrying()) return;
    const id = capsuleId();
    const options = readOptions(id, { cache: "no-store" });
    setRetrying(true);
    try {
      const [freshContext, freshApp] = await Promise.all([refetchContext(options), refetchApp(options)]);
      if (options.isCurrent() && freshContext?.capsule.id === id && freshApp?.capsuleId === id &&
        freshContext.capsule.workspaceId === freshApp.workspaceId &&
        freshContext === readyOrUndefined(context) && freshApp === readyOrUndefined(appView)) {
        if (refusal()) resetAppOwnershipCache();
        setRefusal(undefined);
      }
    } finally {
      if (!disposed) setRetrying(false);
    }
  };

  const loadError = () => resourceRefusal() ?? refusal() ??
    (contextLatest() ? undefined : context.error) ?? (app() ? undefined : appView.error);
  // Only the Capsule record can establish that the app is missing. A missing
  // App projection can also indicate an unavailable endpoint.
  const notFound = () => !contextLatest() && isCapsuleNotFound(context.error);
  createEffect(() => {
    if (loadError()) setDocumentTitle(notFound() ? t("app.notFound") : t("app.loadFailedTitle"));
  });

  const reads: AppManagementReads = { readOptions, context, contextLatest, refetchContext, appView, app, refetchApp };
  return (
    <Switch>
      <Match when={loadError()}>
        {(error) => (
          <Show
            when={notFound()}
            fallback={
              <EmptyState
                headingLevel={1}
                title={t("app.loadFailedTitle")}
                message={friendlyError(error(), t).message}
                action={
                  <Button
                    variant="secondary"
                    type="button"
                    busy={retrying()}
                    onClick={() => void retryAppReads()}
                  >
                    {t("common.retry")}
                  </Button>
                }
              />
            }
          >
            <EmptyState
              headingLevel={1}
              title={t("app.notFound")}
              message={t("app.notFoundMessage")}
              action={
                <Button variant="secondary" href="/">
                  {t("app.backHome")}
                </Button>
              }
            />
          </Show>
        )}
      </Match>
      <Match when={!contextLatest() || !app()}>
        <div class="ap-page">
          <Skeleton variant="block" />
        </div>
      </Match>
      <Match when={contextLatest() && app()}>
        {/* A refusal disposes the whole management scope, including its drafts and dialogs. */}
        <AppManageContent page={props} reads={reads} />
      </Match>
    </Switch>
  );
}

function AppManageContent({ page: props, reads }: { page: AppManageProps; reads: AppManagementReads }): JSX.Element {
  const { context, contextLatest, refetchContext, appView, app, refetchApp } = reads;
  const navigate = useNavigate();
  const location = useLocation();
  const { confirm } = useConfirmDialog();
  let disposed = false;
  let uninstallReadController: AbortController | undefined;
  let uninstallConfirmation: AbortController | undefined;
  onCleanup(() => {
    disposed = true;
    uninstallReadController?.abort();
    uninstallConfirmation?.abort();
  });
  const ownsPage = () => !disposed && (props.routeIsCurrent?.() ?? true);
  const capsuleId = () => props.capsuleId;
  const activeSection = () => props.section;
  const [visited, setVisited] = createSignal<{
    readonly capsuleId: string;
    readonly sections: ReadonlySet<AppPageSection>;
  }>({ capsuleId: capsuleId(), sections: new Set() });
  const sectionVisited = (...sections: readonly AppPageSection[]) => sections.some((section) =>
    activeSection() === section ||
    (visited().capsuleId === capsuleId() && visited().sections.has(section))
  );
  createEffect(on([capsuleId, activeSection], ([id, section]) => {
    setVisited((previous) => {
      const seen = previous.capsuleId === id ? previous.sections : new Set<AppPageSection>();
      if (!section || seen.has(section)) return previous.capsuleId === id ? previous : { capsuleId: id, sections: seen };
      return { capsuleId: id, sections: new Set([...seen, section]) };
    });
  }));
  const settingsVisited = () => sectionVisited("settings", "connections");
  const resourcesVisited = () => sectionVisited("created");
  const versionsVisited = () => sectionVisited("version", "history");
  const appPaneHref = (section?: AppPageSection) =>
    `${appPageHref(capsuleId())}${location.search}${section ? `#${APP_PAGE_SECTIONS[section]}` : ""}`;
  const openSection = (section: AppPageSection) => {
    if (activeSection() !== section) navigate(appPaneHref(section), { scroll: false });
  };
  const isPlainClick = (event: MouseEvent) =>
    event.button === 0 && !event.defaultPrevented &&
    !event.altKey && !event.ctrlKey && !event.metaKey && !event.shiftKey;
  const openSectionLink = (event: MouseEvent, section: AppPageSection) => {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    openSection(section);
  };
  const backToOverview = (event: MouseEvent) => {
    if (!isPlainClick(event)) return;
    event.preventDefault();
    // Always open this app's overview, even from a direct link. Keep the
    // pane in browser history so Back/Forward can restore its draft.
    navigate(appPaneHref(), { scroll: false });
  };

  const capsule = () => contextLatest()?.capsule;
  const authorityGuard = () => contextLatest()?.authorityGuard;
  const workspaceId = () => capsule()?.workspaceId;
  const [role, { refetch: refetchRole }] = createResource(
    () => capsule() ? { capsuleId: capsuleId(), workspaceId: workspaceId(), accountId: props.accountId, principalId: props.principalId } : null,
    resolveAppRole,
  );
  const appRole = () => role.error ? undefined : role();
  const isOwner = () => appRole() === "owner";
  const [sharingAvailable, setSharingAvailable] = createSignal<boolean>();
  const [memberChoices, { refetch: refetchMemberChoices }] = createResource(
    () => appRole() === "member" && settingsVisited() ? capsuleId() : null,
    (id) => getAppConnectionChoices(id),
  );



  const destroyed = () => app()?.state === "uninstalled";
  const applied = () => app()?.applied === true;
  const managed = () => applied() && !destroyed();
  const [installConfig, { refetch: refetchInstallConfig }] = createResource(
    () => {
      const view = app();
      // A complete App view already owns its projection. Missing optional
      // Store metadata there means the app uses its name and generated icon.
      const recoverDisplay = appViewIncomplete(view, "display") &&
        (!view?.displayName?.[locale()] || !(view?.screens[0]?.icon ?? view?.iconUrl));
      return settingsVisited() || recoverDisplay
        ? capsule()?.installConfigId ?? null
        : null;
    },
    (id) => getInstallConfig(id, { reuseRecentSharedAuthProbe: true }),
  );
  const installConfigValue = () => {
    const value = settledValue(installConfig);
    return value?.id === capsule()?.installConfigId ? value : undefined;
  };
  const displayName = () =>
    app()?.displayName?.[locale()] ??
    capsuleDisplayName(installConfigValue(), locale()) ??
    capsule()?.name ?? "";

  const [stateVersions, { refetch: refetchStateVersions }] = createResource<readonly PublicStateVersion[], string>(
    () => (applied() && versionsVisited() ? capsuleId() : null),
    (id, { refetching }) => {
      const scope = reads.readOptions(id, refetching !== false);
      return listStateVersions(id, {
        ...scope, cache: "no-store", withDeadline: true,
        isCurrent: () => !disposed && scope.isCurrent(),
      });
    },
  );
  const stateVersionList = () => stateVersions.error ? [] : settledValue(stateVersions) ?? [];
  const currentStateVersion = createMemo(() => {
    const id = capsule()?.currentStateVersionId;
    return id ? stateVersionList().find((version) => version.id === id) : undefined;
  });

  // Snapshots only name previous versions; the server already reports the
  // current and newest version.
  const [snapshots] = createResource(
    () => {
      const inst = capsule();
      return inst?.sourceId && managed() && versionsVisited() && stateVersionList().length > 1 ? inst.sourceId : null;
    },
    (id) => listSourceSnapshots(id),
  );
  const snapshotList = () => settledValue(snapshots) ?? [];

  const [bindingSet, { refetch: refetchBindings }] = createResource(
    () => (managed() && (settingsVisited() || resourcesVisited()) ? capsuleId() : null),
    (id) => getCapsuleProviderBindingSet(id, { reuseRecentSharedAuthProbe: true }),
  );
  const [connections, { refetch: refetchConnections }] = createResource(
    () => (managed() && isOwner() && (settingsVisited() || resourcesVisited() || sectionVisited("sharing"))
      ? { workspaceId: workspaceId() } : null),
    (key) => listProviderConnections(key.workspaceId, { reuseRecentSharedAuthProbe: true }),
  );
  let inventoryRequest: symbol | undefined;
  const [inventory, { refetch: refetchInventory }] = createResource<
    { readonly value: CapsuleCurrentResourceInventory; readonly isCurrent: () => boolean },
    string
  >(
    () => (managed() && resourcesVisited() ? capsuleId() : null),
    async (id, { refetching }) => {
      const scope = reads.readOptions(id, refetching !== false);
      const forWorkspace = workspaceId();
      const request = Symbol();
      inventoryRequest = request;
      const isCurrent = () => !disposed && inventoryRequest === request &&
        scope.isCurrent() && workspaceId() === forWorkspace;
      const value = await getCurrentResourceInventory(id, {
        isCurrent, workspaceId: forWorkspace,
        ...(refetching ? { cache: "no-store" } : {}),
      });
      return { value, isCurrent };
    },
  );
  const inventoryValue = () => {
    const result = readyOrUndefined(inventory);
    return result?.isCurrent() ? result.value : undefined;
  };
  const retryInventory = () => {
    if (!ownsPage() || activeSection() !== "created" || inventory.loading) return;
    void Promise.resolve(refetchInventory()).catch(() => undefined);
  };
  const [usage, { refetch: refetchUsage }] = createResource(
    () => (managed() && resourcesVisited() ? capsuleId() : null),
    getCapsuleUsageSummary,
  );
  const [hosted] = createResource(
    () => {
      const inst = capsule();
      return inst && managed() && inst.workspaceId && resourcesVisited()
        ? { workspaceId: inst.workspaceId, capsuleId: inst.id }
        : null;
    },
    (key) => listAppHostedResources(key.workspaceId, key.capsuleId),
  );

  // --- history: the app's own Runs, page by page --------------------------------
  type FirstHistoryPage = {
    readonly page: CapsuleRunPage;
    readonly epoch: number;
    readonly ownerIsCurrent: () => boolean;
  };
  const [historyReadEpoch, setHistoryReadEpoch] = createSignal(0);
  const [olderRuns, setOlderRuns] = createSignal<AppOlderHistory & { readonly ownerIsCurrent: () => boolean }>();
  const [moreBusy, setMoreBusy] = createSignal(false);
  const [moreError, setMoreError] = createSignal<string>();
  let firstHistoryRequest: AbortController | undefined;
  let olderHistoryRequest: AbortController | undefined;
  onCleanup(() => {
    firstHistoryRequest?.abort();
    olderHistoryRequest?.abort();
  });

  // A refusal also invalidates a first-page refresh already in flight.
  const retireHistory = () => {
    firstHistoryRequest?.abort();
    olderHistoryRequest?.abort();
    batch(() => {
      setHistoryReadEpoch((epoch) => epoch + 1);
      setOlderRuns(undefined);
      setMoreError(undefined);
    });
  };

  const [historyFirst, { refetch: refetchHistory }] = createResource<
    FirstHistoryPage,
    string,
    AppReadTrigger
  >(
    () => versionsVisited() ? capsuleId() : null,
    async (id, { refetching }) => {
      const owner = reads.readOptions(id, refetching !== false);
      const scope = typeof refetching === "object" ? reads.readOptions(id, refetching) : owner;
      const ownerIsCurrent = () => !disposed && owner.isCurrent();
      const epoch = historyReadEpoch();
      firstHistoryRequest?.abort();
      const request = new AbortController();
      firstHistoryRequest = request;
      const signal = scope.signal ? AbortSignal.any([scope.signal, request.signal]) : request.signal;
      const isCurrent = () => !disposed && scope.isCurrent() &&
        epoch === historyReadEpoch() && firstHistoryRequest === request;
      try {
        const page = await listCapsuleRuns(id, {
          limit: APP_HISTORY_PAGE_SIZE, types: APP_HISTORY_RUN_TYPES,
          signal, isCurrent, withDeadline: true, cache: "no-store",
          onReadRefusal: () => { if (isCurrent()) retireHistory(); },
        });
        return { page, epoch, ownerIsCurrent };
      } catch (cause) {
        if (isCurrent() && isAppReadRefusal(cause)) retireHistory();
        throw cause;
      } finally {
        if (firstHistoryRequest === request) firstHistoryRequest = undefined;
      }
    },
  );
  const historyFirstObserved = createMemo<FirstHistoryPage | undefined>((previous) => {
    const failure: unknown = historyFirst.error;
    const interrupted = failure instanceof DOMException &&
      (failure.name === "AbortError" || failure.name === "TimeoutError");
    const transient = interrupted || failure instanceof TypeError || (failure instanceof ControlApiError &&
      (failure.status === 0 || failure.status === 408 || failure.status === 429 || failure.status >= 500));
    const current = readyOrUndefined(historyFirst) ?? (historyFirst.loading || transient ? previous : undefined);
    return current?.epoch === historyReadEpoch() && current.ownerIsCurrent() ? current : undefined;
  });
  const historyFirstValue = () => historyFirstObserved()?.page;
  const historyFailed = () => !historyFirstValue() && (Boolean(historyFirst.error) || historyReadEpoch() > 0);
  const historyRefreshFailed = () => Boolean(historyFirstValue() && historyFirst.error) && !historyFirst.loading;
  const retryHistory = () => {
    if (!historyFirst.loading) void Promise.resolve(refetchHistory()).catch(() => undefined);
  };
  // Keep older pages while a refreshed first page still reaches them.
  const currentOlderRuns = () => {
    const older = olderRuns();
    return older?.ownerIsCurrent() ? older : undefined;
  };
  const historyPages = createMemo(() => mergeAppHistoryPages(historyFirstValue(), currentOlderRuns()));
  const historyRuns = () => historyPages().runs;
  const historyCursor = () => historyPages().nextCursor;
  createEffect(on(historyFirstValue, () => {
    // A superseded page must not keep the new cursor busy.
    olderHistoryRequest?.abort();
    setMoreError(undefined);
  }, { defer: true }));
  const loadMoreHistory = async () => {
    const first = historyFirstValue();
    const cursor = historyCursor();
    if (!first || !cursor || moreBusy()) return;
    const forCapsule = capsuleId();
    const scope = reads.readOptions(forCapsule);
    const ownerIsCurrent = () => !disposed && scope.isCurrent();
    const controller = new AbortController();
    olderHistoryRequest = controller;
    const isCurrent = () =>
      ownerIsCurrent() && first === historyFirstValue() && historyCursor() === cursor;
    setMoreBusy(true);
    setMoreError(undefined);
    try {
      const page = await listCapsuleRuns(forCapsule, {
        limit: APP_HISTORY_PAGE_SIZE,
        cursor,
        types: APP_HISTORY_RUN_TYPES,
        signal: controller.signal, isCurrent, withDeadline: true, cache: "no-store",
        onReadRefusal: () => { if (isCurrent()) retireHistory(); },
      });
      if (!isCurrent()) return;
      // Continue the older pages when this cursor came from them; otherwise
      // (the first page moved past them) start the older pages afresh.
      const appended = currentOlderRuns();
      const previous = appended?.nextCursor === cursor ? appended : undefined;
      setOlderRuns({
        ownerIsCurrent,
        startCursor: previous?.startCursor ?? cursor,
        runs: [...(previous?.runs ?? []), ...page.runs],
        ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
      });
    } catch (cause) {
      if (!isCurrent()) return;
      if (isAppReadRefusal(cause)) retireHistory();
      else setMoreError(friendlyError(cause, t).message);
    } finally {
      if (olderHistoryRequest === controller) {
        olderHistoryRequest = undefined;
        if (!disposed) setMoreBusy(false);
      }
    }
  };

  const versionLabels = createMemo(() =>
    stateVersionLabels({
      stateVersions: stateVersionList(),
      runs: historyRuns(),
      snapshots: snapshotList(),
    }),
  );
  const history = createMemo(() => {
    const current = app()?.version.current;
    return appRunHistory({
      runs: historyRuns(),
      stateVersions: stateVersionList(),
      snapshots: snapshotList(),
      ...(current
        ? {
            current: {
              ...(capsule()?.currentStateVersionId
                ? { stateVersionId: capsule()!.currentStateVersionId! }
                : {}),
              ref: current.ref,
              commit: current.commit,
            },
          }
        : {}),
    });
  });

  createEffect(() => {
    const inst = capsule();
    if (inst) setDocumentTitle(displayName() || inst.name);
  });

  createEffect(() => {
    const inst = capsule();
    if (inst) props.onCapsule?.(inst);
  });

  // For an opened pane, focus its heading. Returning restores the menu row
  // that opened it; a deep link with no visible row falls back to the title.
  createEffect(on([
    activeSection,
    () => Boolean(capsule() && app()),
  ], ([section, ready], previous) => {
    if (!ready || (!section && !previous?.[0])) return;
    const frame = requestAnimationFrame(() => {
      if (section) {
        const heading = document.getElementById(`${APP_PAGE_SECTIONS[section]}-title`) ??
          document.querySelector<HTMLElement>("[data-testid=app-section-back]");
        heading?.focus({ preventScroll: true });
        window.scrollTo({ top: 0, behavior: "instant" });
      } else {
        const row = document.querySelector<HTMLElement>(`[data-app-section-link="${previous?.[0]}"]`) ??
          document.getElementById("ap-app-title");
        // Restore the focused row into view, including at short mobile heights.
        row?.focus();
      }
    });
    onCleanup(() => cancelAnimationFrame(frame));
  }));

  const clearCaches = () => {
    const workspace = workspaceId();
    if (!workspace) return;
    clearCapsuleListCache(workspace);
  };

  const refreshAll = async () => {
    resetAppOwnershipCache();
    clearCaches();
    await Promise.allSettled([
      refetchApp(),
      refetchRole(),
      refetchMemberChoices(),
      refetchContext(),
      refetchStateVersions(),
      refetchHistory(),
      refetchBindings(),
      refetchConnections(),
      refetchInventory(),
      refetchUsage(),
    ]);
  };

  // While the server is working on the app, keep its view current; when that
  // work ends, re-read every section so they show what it changed.
  createEffect(() => {
    const view = app();
    if (!view) return;
    const working = IN_PROGRESS_STATES.has(view.state) || view.progress.revisionPreparing ||
      view.uninstall.scheduled?.phase === "destroying";
    if (!working) return;
    const fast = view.progress.run !== undefined || view.uninstall.scheduled?.phase === "destroying";
    const timer = setInterval(() => {
      if (!document.hidden && !appView.loading) void refetchApp();
    }, fast ? 5_000 : 15_000);
    onCleanup(() => clearInterval(timer));
  });
  createEffect(
    on(
      () => {
        const view = app();
        return view ? IN_PROGRESS_STATES.has(view.state) : undefined;
      },
      (working, wasWorking) => {
        if (wasWorking === true && working === false) void refreshAll();
      },
      { defer: true },
    ),
  );

  // --- in-page reviews ---------------------------------------------------------
  const [review, setReview] = createSignal<ActiveReview>();
  const [checkingUninstallReview, setCheckingUninstallReview] = createSignal<{ readonly review: ActiveReview }>();
  const [reservedReviewCheck, setReservedReviewCheck] = createSignal<{
    readonly receipt: RemovalReceipt;
    readonly state: "checking" | "unconfirmed";
  }>();
  const revisionAttempts: RevisionPlanAttemptStore = new Map();
  const rollbackAttemptKeys = new Map<string, string>();
  let reviewScopeEpoch = 0;
  const [reAdoptionRevisionId, setReAdoptionRevisionId] = createSignal<string>();
  const [autoUpdateBusy, setAutoUpdateBusy] = createSignal(false);
  const [autoUpdateError, setAutoUpdateError] = createSignal<string>();
  const [autoUpdateReadPending, setAutoUpdateReadPending] = createSignal<boolean>();
  const [screenRetryBusy, setScreenRetryBusy] = createSignal(false);
  const [screenRetryMessage, setScreenRetryMessage] = createSignal<string>();
  const reAdoptionTargetId = () => reAdoptionRevisionId() ?? reAdoptionRevisionFromApp(app());
  const uninstallReviewAppScope = () => [props.principalId, props.accountId, workspaceId(), capsuleId()] as const;
  const uninstallReviewScope = (planRunId: string) => [...uninstallReviewAppScope(), planRunId] as const;
  const [starting, setStarting] = createSignal<
    { readonly section: ReviewSection; readonly action?: CapsuleAppAction | "continue_revision" }
  >();
  const [sectionError, setSectionError] = createSignal<
    {
      readonly section: ReviewSection;
      readonly message: string;
      readonly configurationUnconfirmed?: true;
      readonly uninstallPlanUnconfirmed?: true;
    }
  >();
  const [notice, setNotice] = createSignal<
    { readonly section: ReviewSection; readonly message: string }
  >();
  // An automatically opened review of a first install never blocks other
  // actions, such as uninstalling an app that was never applied. A change the
  // server is applying to an installed app does.
  const reviewBusy = () =>
    starting() !== undefined ||
    (review() !== undefined && (review()!.auto !== true || app()?.state !== "installing"));
  // Bumped when a settings review closes unapplied, so the form shows what
  // the app actually runs rather than edits that were never applied.
  const [settingsSeed, setSettingsSeed] = createSignal(0);
  // Reviews of in-progress work the person closed are not reopened for them.
  const dismissedRuns = new Set<string>();
  const closeReview = (active: ActiveReview) => {
    setReview(undefined);
    setReservedReviewCheck(undefined);
    dismissedRuns.add(active.initialRunId ?? active.planRunId);
    if (active.section === "settings") setSettingsSeed((value) => value + 1);
  };
  // A review, its errors and notices belong to one app. If this page is
  // handed another app, none of them carry over.
  createEffect(
    on(
      () => [capsuleId(), props.accountId, props.principalId] as const,
      () => {
        reviewScopeEpoch += 1;
        revisionAttempts.clear();
        rollbackAttemptKeys.clear();
        setReview(undefined);
        setReservedReviewCheck(undefined);
        setReAdoptionRevisionId(undefined);
        setStarting(undefined);
        setSectionError(undefined);
        setNotice(undefined);
        setUninstallError(undefined);
        setAutoUpdateBusy(false);
        setAutoUpdateError(undefined);
        setAutoUpdateReadPending(undefined);
        setScreenRetryBusy(false);
        setScreenRetryMessage(undefined);
        setOlderRuns(undefined);
        setMoreError(undefined);
        dismissedRuns.clear();
      },
      { defer: true },
    ),
  );
  const errorFor = (section: ReviewSection) =>
    sectionError()?.section === section ? sectionError()!.message : undefined;
  const noticeFor = (section: ReviewSection) =>
    notice()?.section === section ? notice()!.message : undefined;
  const startingIn = (section: ReviewSection) => starting()?.section === section;

  const startReview = async (
    section: ReviewSection,
    purpose: ReviewPurpose,
    /** The Plan Run to review; `null` when the work continues elsewhere. */
    create: (isCurrent: () => boolean) => Promise<string | null | undefined>,
    options: {
      readonly restartable?: boolean;
      readonly action?: CapsuleAppAction | "continue_revision";
      readonly isCurrent?: () => boolean;
      readonly replaceReview?: { readonly previous: ActiveReview; readonly hold: () => ReturnType<typeof holdUninstallReview> | undefined };
      readonly submittedRemoval?: () => ReturnType<typeof trackSubmittedUninstallReview> | undefined;
    } = {},
  ) => {
    const busy = options.replaceReview ? starting() !== undefined || review() !== options.replaceReview.previous : reviewBusy();
    if (busy || appRole() === undefined || (purpose === "uninstall" && !isOwner())) return;
    // A result that arrives after the page moved to another app is dropped.
    const forCapsule = capsuleId();
    const forAccount = props.accountId;
    const forPrincipal = props.principalId;
    const forEpoch = reviewScopeEpoch;
    // A rollback from version history uses the ordinary "apply" review.
    const isRollback = section === "version" && purpose === "apply";
    const isOrdinaryUninstall = purpose === "uninstall" && options.action === "uninstall_now" &&
      !options.replaceReview && !options.submittedRemoval;
    const readbackWorkspace = isRollback || isOrdinaryUninstall ? capsule()?.workspaceId : undefined;
    const heldStarting = { section, ...(options.action ? { action: options.action } : {}) };
    setReservedReviewCheck(undefined);
    setStarting(heldStarting);
    const isCurrent = () => ownsPage() && reviewScopeEpoch === forEpoch && capsuleId() === forCapsule &&
      props.accountId === forAccount && props.principalId === forPrincipal &&
      appRole() !== undefined && (purpose !== "uninstall" || isOwner()) &&
      (!options.isCurrent || options.isCurrent());
    setSectionError(undefined);
    setNotice(undefined);
    let missingPlanId = false;
    let submittedOutcome: Parameters<ReturnType<typeof trackSubmittedUninstallReview>>[0];
    try {
      const planRunId = await create(isCurrent);
      if (!isCurrent()) return;
      // The work continues elsewhere (an install that waits on its own page).
      if (planRunId === null) return;
      if (!planRunId) {
        missingPlanId = true;
        throw new Error(t("app.review.notStarted"));
      }
      submittedOutcome = { saved: true };
      setReview({
        section,
        purpose,
        planRunId,
        ...(options.restartable === false ? {} : { restart: () => create(isCurrent) }),
      });
      if (purpose === "update") setReAdoptionRevisionId(undefined);
      queueMicrotask(() =>
        document.getElementById("app-review")?.scrollIntoView({ block: "nearest", behavior: "instant" }),
      );
    } catch (cause) {
      if (isCurrent()) {
        const uninstallConnectionRefused = purpose === "uninstall" && cause instanceof ControlApiError &&
          cause.status === 409 && cause.code === "failed_precondition" && cause.reason === "provider_connection_not_ready";
        const isConfigurationChange = section === "settings" && purpose === "apply";
        const hold = purpose === "uninstall" ? options.replaceReview?.hold() : undefined;
        const removalSubmitted = Boolean(hold || options.submittedRemoval?.());
        const details = (isRollback || isOrdinaryUninstall || removalSubmitted) && cause instanceof ControlApiError
          ? cause.details : undefined;
        const planCreationTimedOut = cause instanceof ControlApiError && cause.status === 409 &&
          cause.code === "failed_precondition" && cause.reason === "capsule_plan_creation_timeout";
        const savingTimedOut = planCreationTimedOut && typeof details === "object" && details !== null &&
          "stage" in details && details.stage === "plan_run_create";
        // Configuration authority is committed before the server begins creating its Plan.
        const reviewTimedOut = ((isRollback || isOrdinaryUninstall) && savingTimedOut) ||
          (isConfigurationChange && planCreationTimedOut);
        if (purpose === "update") {
          const target = reAdoptionRevisionFromError(cause, forCapsule, capsule()?.sourceId);
          if (target) setReAdoptionRevisionId(target);
        }
        const responseUncertain = (purpose === "update" || purpose === "uninstall" || isRollback || isConfigurationChange) &&
          (reviewTimedOut || (cause instanceof ControlApiError
            ? cause.isIndeterminate || cause.status === 0 || cause.status >= 500
            : cause instanceof TypeError));
        // Finding no newer version is an answer, not a failure.
        if (isRevisionAlreadyCurrent(cause)) {
          setNotice({ section, message: t("controlError.revisionAlreadyCurrent") });
        } else {
          const message = uninstallConnectionRefused ? t("app.uninstall.connectionUnavailable")
            : reviewTimedOut ? t("app.review.notStarted") : friendlyError(cause, t).message;
          setSectionError({
            section,
            message,
            ...(isConfigurationChange && responseUncertain ? { configurationUnconfirmed: true } : {}),
            ...(isOrdinaryUninstall && responseUncertain ? { uninstallPlanUnconfirmed: true } : {}),
          });
        }
        // A selected Connection can be removed between the inventory read and Plan admission.
        const replacementRefused = hold && cause instanceof ControlApiError && (
          (cause.status === 404 && cause.code === "not_found" && cause.reason === "provider_connection_setup_required") ||
          (cause.status === 409 && cause.code === "failed_precondition" &&
            (uninstallConnectionRefused || cause.reason === "provider_connection_setup_required" ||
              cause.reason === "destroy_connection_recovery_unproven"))
        );
        if (removalSubmitted && savingTimedOut && "reservedPlanRunId" in details) {
          hold?.recordReservation(details.reservedPlanRunId);
          submittedOutcome = { reservedPlanRunId: details.reservedPlanRunId };
        }
        if (hold && (responseUncertain || missingPlanId || savingTimedOut)) {
          // The old Plan can still be the latest while the replacement request is in flight.
          try {
            await readUninstallPreflight(async (scope) => await refetchApp(scope), { isCurrent });
          } catch {
            // Keep the approval held when the readback also fails.
          }
        } else if ((isOrdinaryUninstall || isRollback) && responseUncertain) {
          // The Plan may already be saved. Retry only the app read and let the
          // normal pending-review action open it.
          void Promise.resolve(refetchApp({ isCurrent, workspaceId: readbackWorkspace, retryTransient: true })).catch(() => {});
        } else if (uninstallConnectionRefused || replacementRefused || responseUncertain) {
          if (replacementRefused) hold.release();
          // The app view can report unavailable connections or work accepted
          // before a lost response; this fetch never repeats the mutation.
          try {
            void Promise.resolve(refetchApp({ isCurrent })).catch(() => {});
            if (isConfigurationChange) void Promise.resolve(refetchContext({ isCurrent })).catch(() => {});
          } catch {
            // Keep the original error when the readback also fails.
          }
        }
      }
    } finally {
      options.submittedRemoval?.()?.(isCurrent() ? submittedOutcome : undefined);
      // A retired replacement intent may release its own busy state, but
      // must never clear an action that replaced it on the same app.
      if (starting() === heldStarting) setStarting(undefined);
    }
  };

  // After a review ends, a poll that started before it ended may still report
  // the run it followed as in progress. Work is not followed again until the
  // fresh read that the end triggers has landed.
  const [autoOpenHeld, setAutoOpenHeld] = createSignal(false);
  const refreshAfterReview = () => {
    setAutoOpenHeld(true);
    void refreshAll().finally(() => setAutoOpenHeld(false));
  };
  const finishReview = (active: ActiveReview) => {
    setReview(undefined);
    dismissedRuns.add(active.initialRunId ?? active.planRunId);
    setNotice({ section: active.section, message: t(DONE_MESSAGE[active.purpose]) });
    refreshAfterReview();
  };

  const resumeConfigurationReview = () => {
    const saved = contextLatest();
    if (!saved?.configurationPlanResumable || context.loading || context.error) return;
    const id = saved.capsule.id;
    void startReview("settings", "apply", async (isCurrent) => {
      const result = await resumeCapsuleConfigurationPlan(id, {
        installConfigId: saved.capsule.installConfigId,
        authorityGuard: saved.authorityGuard,
      }, { isCurrent });
      return result.configurationPlan.planRunId;
    }, { restartable: false });
  };

  const switchableUninstallReview = (view: CapsuleAppView | undefined) => {
    const active = review();
    const pending = view?.progress.review;
    const latest = view?.latestRun;
    // A lost answer can leave the old removal review open after the server
    // saved another Plan. Only let the owner explicitly open the current one.
    return active?.section === "attention" && active.purpose === "uninstall" &&
      checkingUninstallReview()?.review !== active && !starting() && !uninstallBusy() && isOwner() && view?.applied &&
      view.capsuleId === capsuleId() && view.workspaceId === workspaceId() &&
      !view.progress.run && !view.progress.revisionPreparing &&
      pending?.runType === "destroy_plan" && latest?.type === "destroy_plan" &&
      latest.id === pending.runId && (latest.status === "succeeded" || latest.status === "waiting_approval") &&
      pending.runId !== active.planRunId && pending.runId !== active.initialRunId
      ? pending
      : undefined;
  };

  /** Opens the review of a run the server named (a plan waiting, a blocked plan). */
  const openRunReview = (runId: string, runType: RunType) => {
    const replacement = switchableUninstallReview(app());
    if ((isAppRemovalRun(runType) && !isOwner()) ||
      (reviewBusy() && !(replacement?.runId === runId && replacement.runType === runType))) return;
    setSectionError(undefined);
    setNotice(undefined);
    setReview({
      section: "attention",
      purpose: reviewPurposeForRun(runType, applied()),
      planRunId: runId,
    });
    queueMicrotask(() => scrollToSection("review"));
  };

  // Work the server reports in progress on an app that is not usable yet
  // (an install waiting for review or running), or a change being applied,
  // is followed in place. Only the explicit Allow click applies anything.
  createEffect(() => {
    const view = app();
    if (!view || review() || starting() || autoOpenHeld()) return;
    if (view.state !== "installing" && view.state !== "updating") return;
    const target = view.progress.review
      ? { runId: view.progress.review.runId, runType: view.progress.review.runType }
      : view.progress.run
        ? { runId: view.progress.run.id, runType: view.progress.run.type }
        : undefined;
    if (!target || dismissedRuns.has(target.runId) || (isAppRemovalRun(target.runType) && !isOwner())) return;
    setReview({
      section: "attention",
      purpose: reviewPurposeForRun(target.runType, view.applied),
      planRunId: target.runId,
      initialRunId: target.runId,
      auto: true,
    });
  });

  const policyReasonsOnCard = (runId: string) =>
    app()?.problems.some((problem) => problem.code === "policy_blocked" && problem.runId === runId) === true;
  const uninstallReviewBlockedReason = () => {
    const active = review();
    if (active?.purpose !== "uninstall") return;
    if (checkingUninstallReview()?.review === active || starting()?.action === "uninstall_now") return t("app.review.loading");
    if (switchableUninstallReview(app())) return t("app.uninstall.reviewReplaced");
    if (isUninstallReviewHeld(uninstallReviewScope(active.planRunId))) return t("app.uninstall.replacementReviewUnconfirmed");
  };
  const heldRemovalDetails = (held: ActiveReview) => {
    const canOpen = () => review() === held && checkingUninstallReview()?.review !== held &&
      isOwner() && !starting() && !uninstallBusy() &&
      !switchableUninstallReview(app()) && isUninstallReviewHeld(uninstallReviewScope(held.planRunId));
    return canOpen() ? () => {
      if (canOpen()) navigate(`/runs/${encodeURIComponent(held.planRunId)}`);
    } : undefined;
  };
  const sameReceipt = (expected: RemovalReceipt, current: RemovalReceipt | undefined) =>
    expected.token === current?.token && expected.planRunId === current.planRunId;
  const reservedReviewState = (receipt: RemovalReceipt) => {
    const check = reservedReviewCheck();
    return check && sameReceipt(receipt, check.receipt) ? check.state : undefined;
  };
  const checkReservedRemovalReview = async (receipt: RemovalReceipt, readReceipt: () => RemovalReceipt | undefined) => {
    const scope = uninstallReviewAppScope();
    const activeReview = review();
    if (reservedReviewState(receipt) === "checking") return;
    const epoch = uninstallEpoch;
    const ownsRead = () => ownsPage() && isOwner() && review() === activeReview && !starting() && !uninstallBusy() &&
      uninstallEpoch === epoch && uninstallReviewAppScope().every((part, index) => part === scope[index]) &&
      sameReceipt(receipt, readReceipt());
    if (!ownsRead()) return;
    const check = { receipt, state: "checking" as const };
    setReservedReviewCheck(check);
    const isCurrent = () => reservedReviewCheck() === check && ownsRead();
    try {
      const run = await getRun(receipt.planRunId, { cache: "no-store", isCurrent });
      if (!isCurrent()) return;
      if (run?.id === receipt.planRunId && run.type === "destroy_plan" &&
        run.workspaceId === scope[2] && run.capsuleId === scope[3]) {
        navigate(`/runs/${encodeURIComponent(run.id)}`);
      } else {
        setReservedReviewCheck({ ...check, state: "unconfirmed" });
      }
    } catch {
      // A reservation does not mean the Plan has committed.
      if (isCurrent()) setReservedReviewCheck({ ...check, state: "unconfirmed" });
    } finally {
      if (reservedReviewCheck() === check) setReservedReviewCheck(undefined);
    }
  };
  const submittedRemovalReceipt = () => {
    const view = app();
    return !review() && !starting() && !uninstallBusy() && isOwner() && view?.applied && !destroyed() &&
      view.capsuleId === capsuleId() && view.workspaceId === workspaceId()
      ? submittedUninstallReview(uninstallReviewAppScope()) : undefined;
  };
  const heldRemovalReceipt = (held: ActiveReview) =>
    review() === held ? reservedUninstallReview(uninstallReviewScope(held.planRunId)) : undefined;
  const reservedRemovalControl = (readReceipt: () => RemovalReceipt | undefined) => (
    <Show when={readReceipt()}>
      {(receipt) => (
        <>
          <Button type="button" variant="secondary" busy={reservedReviewState(receipt()) === "checking"}
            onClick={() => void checkReservedRemovalReview(receipt(), readReceipt)}>
            {t("app.uninstall.checkSubmittedReview")}
          </Button>
          <Show when={reservedReviewState(receipt()) === "unconfirmed"}>
            <p role="status">{t("app.uninstall.submittedReviewUnconfirmed")}</p>
          </Show>
        </>
      )}
    </Show>
  );
  const refreshUnconfirmedUninstallReview = (held?: ActiveReview) => {
    const error = sectionError();
    const scope = uninstallScope();
    const epoch = uninstallEpoch;
    const isCurrent = () => ownsPage() && isOwner() && review() === held &&
      (held !== undefined || (error?.uninstallPlanUnconfirmed === true && sectionError() === error)) &&
      uninstallScope() === scope && uninstallEpoch === epoch;
    void readUninstallPreflight(async (scope) => await refetchApp(scope), { isCurrent }).catch(() => {});
  };
  const reviewPanel = (section: ReviewSection) => (
    <Show when={review()?.section === section && (review()?.purpose !== "uninstall" || isOwner()) ? review() : undefined}>
      {(active) => (
        <div class="ap-review" id="app-review" data-testid="app-review" data-review-purpose={active().purpose}>
          <Show when={!starting() && active().purpose === "uninstall" && isUninstallReviewHeld(uninstallReviewScope(active().planRunId))}>
            {reservedRemovalControl(() => heldRemovalReceipt(active()))}
            <Show when={switchableUninstallReview(app())} fallback={
              <Button type="button" variant="secondary" busy={appView.loading}
                onClick={() => refreshUnconfirmedUninstallReview(active())}>
                {t("common.refresh")}
              </Button>
            }>
              {(latest) => (
                <Button type="button" variant="secondary" onClick={() => openRunReview(latest().runId, latest().runType)}>
                  {t("app.uninstall.openLatestReview")}
                </Button>
              )}
            </Show>
          </Show>
          {/* A blocked plan's problem card already names its reasons. */}
          <Show when={!policyReasonsOnCard(active().planRunId)}>
            <RunPolicyReasons runId={active().planRunId} capsuleId={capsuleId()} />
          </Show>
          <InstallExecution
            purpose={active().purpose}
            planRunId={active().planRunId}
            {...(active().initialRunId ? { initialRunId: active().initialRunId! } : {})}
            capsuleId={capsuleId()}
            isAppCurrent={ownsPage}
            onDone={() => finishReview(active())}
            blockedReason={uninstallReviewBlockedReason()}
            // Details can change during submission without remounting the connection recovery.
            onOpenHeldRemovalDetails={active().purpose === "uninstall" ? heldRemovalDetails(active()) : undefined}
            {...(active().purpose === "uninstall" ? {
              uninstallConnectionScope: uninstallScope(),
              uninstallConnectionRecovery: (runId: string, stage: UninstallConnectionReviewStage, disabled?: () => boolean) =>
                uninstallReviewRecovery(active(), runId, stage, disabled),
            } : {})}
            // An install review has nothing to cancel on this page: the app
            // stays installable, and Uninstall removes it.
            {...(active().purpose === "install" ? {} : { onDiscard: async () => closeReview(active()) })}
            // Closing after an unknown or failed outcome re-reads the app so
            // its state, problems and history show what actually happened.
            onClose={() => {
              closeReview(active());
              refreshAfterReview();
            }}
            {...(active().restart
              ? {
                  onRestart: async () => {
                    const forCapsule = capsuleId();
                    const current = active();
                    const restarted = await current.restart!();
                    if (restarted && capsuleId() === forCapsule && review() === current) {
                      // A restarted review follows its new Plan from the start.
                      setReview({
                        section: current.section,
                        purpose: current.purpose,
                        planRunId: restarted,
                        ...(current.restart ? { restart: current.restart } : {}),
                      });
                    }
                  },
                  restartLabel: t("app.review.retry"),
                }
              : {})}
          />
        </div>
      )}
    </Show>
  );

  // --- version actions -----------------------------------------------------------
  // Use the same request/key handling as a retry from Run details.
  const revisionAttemptScope = (id: string): RevisionPlanAttemptScope | undefined => {
    const { principalId, accountId } = props;
    const current = capsule();
    if (principalId && accountId && current?.id === id &&
      current.workspaceId && current.sourceId && current.currentStateVersionId) {
      return [
        principalId, accountId, current.workspaceId, current.sourceId,
        current.currentStateVersionId, current.currentStateGeneration, current.installConfigId,
      ];
    }
  };
  const versionPlanApi = defaultRetryPlanApi(revisionAttempts, rollbackAttemptKeys, undefined, revisionAttemptScope);
  const planRollbackFromHistory = defaultRetryPlanApi(revisionAttempts, rollbackAttemptKeys, () => {
    const { principalId, accountId } = props;
    if (principalId && accountId) return [principalId, accountId, `app-history:${capsuleId()}`];
  }).planRollback;
  // The installed ref, from the server's view or the Capsule's adopted
  // revision. An installed app never falls back to the Source's default ref:
  // without a known ref there is nothing to update.
  const currentRef = () => appInstalledRef(app(), capsule());
  const revisionReady = () => {
    const ref = currentRef();
    return managed() && typeof ref === "string" && ref.trim().length > 0;
  };
  const createRevisionRun = async (requested?: string, isCurrent?: () => boolean): Promise<string> => {
    const ref = (requested ?? app()?.version.savedReAdoption?.ref ?? currentRef())?.trim();
    if (!managed() || !ref) {
      throw new ControlApiError(
        409,
        "revision_unavailable",
        "The installed version is not known yet.",
      );
    }
    return (await versionPlanApi.planRevision(capsuleId(), ref, isCurrent))!;
  };
  const startUpdate = (ref?: string) =>
    void startReview("version", "update", (isCurrent) => createRevisionRun(ref, isCurrent));
  const startRollback = (stateVersionId: string) =>
    void startReview("version", "apply", async (isCurrent) =>
      extractRunId(await planRollbackFromHistory(stateVersionId, isCurrent, capsule()?.currentStateVersionId)));
  const saveOrCheckAutoUpdate = async (enabled: boolean, readOnly = false) => {
    const target = app();
    if (!target || autoUpdateBusy()) return;
    const pending = autoUpdateReadPending();
    if (readOnly ? pending !== enabled : pending !== undefined) return;
    const forAccount = props.accountId;
    const forPrincipal = props.principalId;
    const forEpoch = reviewScopeEpoch;
    const sessionIsCurrent = currentSessionCheck();
    const ownsToggle = () => ownsPage() && reviewScopeEpoch === forEpoch && capsuleId() === target.capsuleId &&
      props.accountId === forAccount && props.principalId === forPrincipal;
    const isCurrent = () => ownsToggle() && sessionIsCurrent();

    setAutoUpdateBusy(true);
    setAutoUpdateError(undefined);
    try {
      if (!readOnly) await setCapsuleAutoUpdate(target.capsuleId, enabled, { isCurrent });
      if (!isCurrent()) return;
      setAutoUpdateReadPending(enabled);
      // Use the same resource as background refreshes so response order cannot
      // replace a more recent app view with an older confirmation snapshot.
      const observed = await refetchApp({ isCurrent, cache: "no-store", workspaceId: target.workspaceId });
      if (!isCurrent()) return;
      // Solid still resolves a superseded refetch. Only the adopted view can confirm the setting.
      if (!observed || observed !== app() || typeof observed.version.autoUpdate !== "boolean") {
        setAutoUpdateError(t("app.version.autoReadUnconfirmed"));
        return;
      }
      setAutoUpdateReadPending(undefined);
      if (observed.version.autoUpdate !== enabled) {
        throw new ControlApiError(502, "auto_update_unconfirmed", "Automatic update setting could not be confirmed.");
      }
      await Promise.allSettled([refetchContext({ isCurrent })]);
    } catch (cause) {
      if (isCurrent()) {
        setAutoUpdateError(autoUpdateReadPending() === undefined
          ? friendlyError(cause, t).message
          : t("app.version.autoReadUnconfirmed"));
      }
    } finally {
      if (ownsToggle()) setAutoUpdateBusy(false);
    }
  };

  // --- the actions the server names ------------------------------------------------
  // "Review again" plans the failed run as the same change, the way the run
  // page does (lib/run-retry.ts): a removal as a removal, a first install with
  // its reviewed report, a version change to the same ref (with this page's
  // idempotency key), a rollback to the same version. Without a run, or for a
  // configuration change, the installed version is planned again with the
  // current configuration — never the Source's default ref. The app is re-read
  // first.
  const retryApi: RetryPlanApi = {
    ...versionPlanApi,
    planRevision: (_capsuleId, ref, isCurrent) => createRevisionRun(ref, isCurrent),
  };
  const retry = (problem: CapsuleAppProblem | undefined) => {
    const runId = problem?.runId;
    const removal = problem?.runType === "destroy_plan" || problem?.runType === "destroy_apply";
    const purpose: ReviewPurpose = removal ? "uninstall" : applied() ? "apply" : "install";
    void startReview("attention", purpose, async (isCurrent) => {
      if (!runId) {
        if (!applied()) return extractRunId(await planCapsule(capsuleId()));
        const installed = (await getCapsule(capsuleId(), { isCurrent })).currentStateVersionId;
        if (!isCurrent()) return;
        if (!installed) throw new Error(t("app.review.notStarted"));
        return extractRunId(await versionPlanApi.planRollback(installed, isCurrent));
      }
      const run = await getRun(runId, { isCurrent });
      if (!isCurrent() || run.capsuleId !== capsuleId() || (isAppRemovalRun(run.type) && !isOwner())) return;
      const fresh = await getCapsule(run.capsuleId, { isCurrent });
      if (!isCurrent()) return;
      return await retryPlanForRun(run, fresh, retryApi, isCurrent);
    }, { action: "retry" });
  };
  // Continuing an install advances the install attempt that owns this app
  // (its own reconciliation), never a plan beside it; only an app with no
  // attempt left is planned from its saved settings.
  // What "Review again" would plan for the server's primary problem, so a
  // re-plan of the installed version is labelled as such, not as a retry of
  // a change the failed plan never recorded.
  const [retryPreview] = createResource(
    () => {
      const view = app();
      const problem = view && primaryProblem(view);
      const inst = capsule();
      return view?.applied && view.primaryAction === "retry" && problem?.runId && inst
        ? { runId: problem.runId, inst }
        : null;
    },
    async ({ runId, inst }) => previewRetryChange(await getRun(runId), inst),
  );
  const retryLabel = (view: CapsuleAppView): MessageKey => {
    if (view.primaryAction !== "retry" || !view.applied) return "app.problem.retry";
    if (!primaryProblem(view)?.runId) return "app.problem.retryInstalled";
    const preview = retryPreview.state === "ready" ? retryPreview() : undefined;
    return preview?.kind === "installed" && !preview.recorded
      ? "app.problem.retryInstalled"
      : "app.problem.retry";
  };
  const continueInstall = () =>
    void startReview(
      "attention",
      "install",
      async (isCurrent) => {
        const attempt = app()?.progress.installPlanId;
        if (!attempt) return extractRunId(await planCapsule(capsuleId()));
        const advanced = await advanceGitInstallPlan(attempt, { isCurrent, expectedCapsuleId: capsuleId() });
        if (!isCurrent()) return;
        if (advanced.installPlan.planRunId) return advanced.installPlan.planRunId;
        // The install waits for a person (connections, settings, a module,
        // or starting over), and only whoever started it answers: its own
        // install page asks them for that.
        if (!props.principalId || advanced.installPlan.createdBy !== props.principalId) {
          throw new Error(t("app.problem.installNeedsInput"));
        }
        navigate(installAttemptHref(attempt));
        return null;
      },
      { action: "continue_install" },
    );
  // Continue the existing version change through its own coordinator, then
  // review it in place like any update.
  const continueRevision = (revisionPlanId: string) =>
    void startReview(
      "attention",
      "update",
      async (isCurrent) => {
        const forCapsule = capsuleId();
        const scope = revisionAttemptScope(forCapsule);
        const response = await advanceGitRevisionPlan(revisionPlanId, { isCurrent, expectedCapsuleId: forCapsule });
        if (!isCurrent()) return;
        const plan = response.revisionPlan;
        if (plan.id === revisionPlanId && plan.capsuleId === forCapsule &&
          typeof plan.revision?.targetRef === "string" &&
          ((response.nextAction === "review_run" && plan.planRunId) ||
            (response.nextAction === "none" && plan.phase === "failed"))) {
          releaseObservedRevisionPlanAttempt(
            revisionAttempts, forCapsule, JSON.stringify({ ref: plan.revision.targetRef }), plan.id, scope,
          );
        }
        return requireReviewableRevisionPlan(response).revisionPlan.planRunId;
      },
      { action: "continue_revision", restartable: false },
    );
  const screenRecoveryScope = () => {
    const forApp = capsuleId();
    const forAccount = props.accountId;
    const forPrincipal = props.principalId;
    const forEpoch = reviewScopeEpoch;
    const sessionIsCurrent = currentSessionCheck();
    const ownsScreen = () => ownsPage() && reviewScopeEpoch === forEpoch && capsuleId() === forApp &&
      props.accountId === forAccount && props.principalId === forPrincipal;
    return {
      ownsScreen,
      read: { isCurrent: () => ownsScreen() && sessionIsCurrent(), cache: "no-store" as const },
    };
  };
  const retryScreen = async (problem: CapsuleAppProblem | undefined) => {
    const failure = problem?.screenFailure;
    const forApp = capsuleId();
    if (!failure || appRole() === undefined || screenRetryBusy()) return;
    const { ownsScreen, read } = screenRecoveryScope();
    setScreenRetryBusy(true);
    setScreenRetryMessage(undefined);
    try {
      const receipt = await retryCapsuleInterfaceMaterializationFailure(forApp, failure.id, {
        failureDigest: failure.failureDigest,
        stateVersionId: failure.stateVersionId,
        stateGeneration: failure.stateGeneration,
      }, { isCurrent: read.isCurrent });
      if (read.isCurrent()) {
        setScreenRetryMessage(t(receipt ? "app.problem.screenRetryQueued" : "app.problem.screenRetryUnconfirmed"));
      }
    } catch (cause) {
      if (read.isCurrent()) setScreenRetryMessage(
        isInterfaceMaterializationRetryStale(cause)
          ? t("app.problem.screenRetryStale")
          : friendlyError(cause, t).message,
      );
    } finally {
      if (read.isCurrent()) await Promise.resolve(refetchApp(read)).catch(() => {});
      if (ownsScreen()) setScreenRetryBusy(false);
    }
  };
  const fixConnection = () => {
    if (managed() && !app()?.uninstall.scheduled) openSection("connections");
    else navigate("/connections");
  };

  // --- uninstall -------------------------------------------------------------------
  const [uninstallBusy, setUninstallBusy] = createSignal(false);
  const [uninstallError, setUninstallError] = createSignal<string>();
  const uninstallConnectionNotice = () => {
    const view = app();
    return view && appUninstallConnectionNotice(view);
  };
  const graceDays = () => {
    const terms = app()?.uninstall;
    return terms?.mode === "scheduled" ? terms.graceDays : undefined;
  };
  const uninstallScheduleLabel = () => {
    const days = graceDays();
    if (days === 0) return t("app.uninstall.scheduleWithoutGrace");
    return days === undefined ? t("app.uninstall.schedule") : t("app.uninstall.scheduleAfter", { days });
  };
  const uninstallImpact = () => {
    const usedBy = app()?.uninstall.impact?.usedBy;
    if (!usedBy?.length) return undefined;
    return t("app.links.uninstallImpact", {
      apps: usedBy.map((row) => row.otherApp?.displayName?.[locale()] || row.otherApp?.name || row.consumerCapsuleId).join(locale() === "ja" ? "、" : ", "),
      name: displayName(),
    });
  };
  // A removed app has nothing left to manage here. Drop every cached list
  // that still names it — including the account's app list, which this page's
  // role check had just read and Home lists from — and go Home.
  const leaveRemovedApp = () => {
    resetAppOwnershipCache();
    clearCaches();
    navigate("/", { replace: true });
  };
  type UninstallAttempt = {
    readonly kind: "schedule" | "cancel";
    readonly before: Capsule;
    readonly accountId: string | undefined;
    readonly principalId: string | undefined;
    readonly sessionIsCurrent: () => boolean;
    readonly epoch: number;
    readonly message?: string;
  };
  let uninstallEpoch = 0;
  const [uninstallRecovery, setUninstallRecovery] = createSignal<UninstallAttempt>();
  const [uninstallReadPending, setUninstallReadPending] = createSignal(false);
  let uninstallReadFlight: Promise<unknown> | undefined;
  const uninstallScope = createMemo(() => JSON.stringify([capsuleId(), workspaceId(), props.accountId, props.principalId]));
  createEffect(on(uninstallScope, () => {
    uninstallEpoch += 1;
    uninstallReadController?.abort();
    uninstallConfirmation?.abort();
    setUninstallBusy(false);
    setUninstallError(undefined);
    setUninstallRecovery(undefined);
  }));
  const sameUninstallScope = (operation: UninstallAttempt) => ownsPage() && operation.epoch === uninstallEpoch &&
    capsuleId() === operation.before.id && workspaceId() === operation.before.workspaceId &&
    props.accountId === operation.accountId && props.principalId === operation.principalId;
  const ownsUninstall = (operation: UninstallAttempt) => sameUninstallScope(operation) &&
    isOwner() && operation.sessionIsCurrent();
  const uninstallAttempt = (kind: UninstallAttempt["kind"], before: Capsule): UninstallAttempt => ({
    kind, before: structuredClone(before), accountId: props.accountId, principalId: props.principalId,
    epoch: uninstallEpoch, sessionIsCurrent: currentSessionCheck(),
  });
  /** One read-only pair; it never retries a mutation or waits indefinitely. */
  const rereadUninstall = async (operation: UninstallAttempt) => {
    if (!ownsUninstall(operation) || uninstallReadFlight) return "unverified" as const;
    clearCaches();
    const controller = new AbortController();
    uninstallReadController = controller;
    const scope = { signal: controller.signal, isCurrent: () => ownsUninstall(operation) };
    const reads = Promise.allSettled([
      Promise.resolve().then(() => scope.isCurrent() ? refetchContext(scope) : undefined),
      Promise.resolve().then(() => scope.isCurrent() ? refetchApp(scope) : undefined),
    ]);
    uninstallReadFlight = reads;
    setUninstallReadPending(true);
    // Keep a non-cooperative transport single-flight even after our deadline.
    void reads.finally(() => {
      if (uninstallReadFlight !== reads) return;
      uninstallReadFlight = undefined;
      setUninstallReadPending(false);
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const result = await Promise.race([
        reads,
        new Promise<undefined>((resolve) => {
          timer = setTimeout(() => { controller.abort(); resolve(undefined); }, UNINSTALL_READ_TIMEOUT_MS);
        }),
      ]);
      if (!ownsUninstall(operation) || !result) return "unverified" as const;
      const [context, view] = result;
      return context.status === "fulfilled" && context.value && view.status === "fulfilled" && view.value
        ? observeUninstallReadback(operation.kind, operation.before, context.value.capsule, view.value)
        : "unverified" as const;
    } finally { clearTimeout(timer); if (uninstallReadController === controller && !uninstallReadFlight) uninstallReadController = undefined; }
  };
  const recoverUninstall = async (operation: UninstallAttempt) => {
    if (!ownsUninstall(operation)) return;
    setUninstallRecovery(operation);
    const observed = await rereadUninstall(operation);
    if (!ownsUninstall(operation)) return;
    if (observed === "removed") {
      setUninstallRecovery(undefined);
      leaveRemovedApp();
    } else if (observed === "cancelled" || observed === "reservation") {
      // Show the current reservation as fact without attributing it to this request.
      setUninstallRecovery(undefined);
      setUninstallError(undefined);
    } else {
      setUninstallError(operation.message);
    }
  };
  const retryUninstallRead = async () => {
    const operation = uninstallRecovery();
    if (!operation || !ownsUninstall(operation) || uninstallBusy() || uninstallReadPending()) return;
    setUninstallBusy(true);
    try { await recoverUninstall(operation); }
    finally { if (sameUninstallScope(operation)) setUninstallBusy(false); }
  };
  const uninstall = async () => {
    const inst = capsule();
    if (!inst || !isOwner() || uninstallBusy() || sectionError()?.uninstallPlanUnconfirmed) return;
    const selection = uninstallAttempt("schedule", inst);
    const days = graceDays();
    const connectionNotice = uninstallConnectionNotice();
    uninstallConfirmation?.abort();
    const confirmation = new AbortController();
    uninstallConfirmation = confirmation;
    const messageKey = days === 0 ? "app.uninstall.confirmWithoutGrace" : "app.uninstall.confirmGrace";
    const ok = await confirm({
      signal: confirmation.signal,
      title: t("app.uninstall.confirmTitle"),
      message: [
        !applied()
          ? t("app.uninstall.confirmUnapplied", { name: displayName() })
          : days !== undefined
            ? t(messageKey, { name: displayName(), days })
            : t("app.uninstall.confirmMessage", { name: displayName() }),
        connectionNotice ? t(connectionNotice) : undefined,
        uninstallImpact(),
        app()?.incomplete?.includes("links") ? t("app.links.unreadable") : undefined,
      ].filter(Boolean).join("\n\n"),
      confirmText: t(applied() ? "app.uninstall.schedule" : "app.uninstall.cta"),
      cancelText: t("common.cancel"),
      danger: true,
    });
    if (uninstallConfirmation === confirmation) uninstallConfirmation = undefined;
    if (!ok || !ownsUninstall(selection) || uninstallBusy() || sectionError()?.uninstallPlanUnconfirmed) return;
    const operation = { ...selection, epoch: ++uninstallEpoch };
    setUninstallBusy(true);
    setUninstallError(undefined);
    setUninstallRecovery(undefined);
    try {
      const result = await deleteCapsule(inst.id, { isCurrent: () => ownsUninstall(operation) });
      if (!ownsUninstall(operation)) return;
      if (result.capsule?.status === "destroyed" || result.abandoned) {
        leaveRemovedApp();
        return;
      }
      await recoverUninstall(operation);
    } catch (cause) {
      if (!ownsUninstall(operation)) return;
      if (cause instanceof ControlApiError && cause.status >= 400 && cause.status < 500) {
        setUninstallError(friendlyError(cause, t).message);
        await rereadUninstall(operation);
        return;
      }
      await recoverUninstall({ ...operation, message: friendlyError(cause, t).message });
    } finally {
      if (sameUninstallScope(operation)) setUninstallBusy(false);
    }
  };
  const cancelUninstall = async () => {
    const inst = capsule();
    if (!inst || !isOwner() || uninstallBusy()) return;
    const uninstallId = app()?.uninstall.scheduled?.id;
    const operation = { ...uninstallAttempt("cancel", inst), epoch: ++uninstallEpoch };
    const scope = { isCurrent: () => ownsUninstall(operation) };
    setUninstallBusy(true);
    setUninstallError(undefined);
    setUninstallRecovery(undefined);
    try {
      if (!uninstallId || inst.uninstall?.id !== uninstallId) {
        setUninstallError(t("app.uninstall.reservationChanged"));
        await rereadUninstall(operation);
        return;
      }
      await cancelCapsuleUninstall(inst.id, uninstallId, scope);
      if (!scope.isCurrent()) return;
      await recoverUninstall(operation);
      if (scope.isCurrent()) {
        // The current app and reservation determine the outcome. History can refresh separately.
        void Promise.resolve(refetchHistory({ ...scope, signal: AbortSignal.timeout(UNINSTALL_READ_TIMEOUT_MS) }))
          .catch(() => undefined);
      }
    } catch (cause) {
      if (!scope.isCurrent()) return;
      if (cause instanceof ControlApiError && cause.status >= 400 && cause.status < 500) {
        setUninstallError(cause.reason === "capsule_uninstall_reservation_changed"
          ? t("app.uninstall.reservationChanged")
          : friendlyError(cause, t).message);
        await rereadUninstall(operation);
        return;
      }
      await recoverUninstall({ ...operation, message: friendlyError(cause, t).message });
    } finally {
      if (sameUninstallScope(operation)) setUninstallBusy(false);
    }
  };
  let immediateUninstallAttempt: { readonly scope: string; readonly key: string } | undefined;
  const immediateUninstallKey = (stateVersionId: string | undefined, latestRemovalId: string | undefined) => {
    const scope = JSON.stringify([uninstallScope(), stateVersionId, latestRemovalId]);
    const storageKey = `takosumi.immediate-uninstall:${uninstallScope()}`;
    if (immediateUninstallAttempt?.scope === scope) return immediateUninstallAttempt.key;
    try {
      const saved = JSON.parse(window.sessionStorage.getItem(storageKey) ?? "null");
      if (saved?.scope === scope && typeof saved.key === "string" &&
        /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u.test(saved.key)) {
        immediateUninstallAttempt = { scope, key: saved.key };
        return saved.key as string;
      }
    } catch {
      // Continue with the live page's key if session storage is unavailable.
    }
    const key = randomUuid();
    immediateUninstallAttempt = { scope, key };
    try {
      window.sessionStorage.setItem(storageKey, JSON.stringify(immediateUninstallAttempt));
    } catch {
      // Keep the in-memory attempt when persistence is unavailable.
    }
    return key;
  };
  // The immediate teardown is a plan reviewed in place: its removal list,
  // the explicit check and the approval dialog all stay in front of it.
  const pendingUninstallReview = () => {
    const pending = app()?.progress.review;
    return pending?.runType === "destroy_plan" ? pending : undefined;
  };
  const uninstallNow = () => {
    const inst = capsule();
    const latestRun = app()?.latestRun;
    if (!inst || !isOwner() || uninstallRecovery() || uninstallConnectionNotice() || runMutationOutcomeUnknown(latestRun)) return;
    const pending = pendingUninstallReview();
    if (pending) {
      openRunReview(pending.runId, pending.runType);
      return;
    }
    void startReview(
      "attention",
      "uninstall",
      async (isCurrent) => extractRunId(await deleteCapsule(inst.id, {
        immediate: true,
        idempotencyKey: immediateUninstallKey(inst.currentStateVersionId, isAppRemovalRun(latestRun?.type) ? latestRun?.id : undefined),
        isCurrent,
      })),
      { restartable: false, action: "uninstall_now" },
    );
  };
  const matchesUninstallReplacementRows = (
    view: CapsuleAppView,
    replacements: readonly DestroyProviderConnectionReplacement[],
  ) => {
    const allowed = view.uninstall.recoveryConnectionIds;
    const required = appUninstallRecoveryMode(view) === "unavailable"
      ? appUninstallRecoveryConnections(view).map(({ connectionId }) => connectionId)
      : view.uninstall.unavailableRecoveryConnectionIds ?? [];
    const chosen = new Set(replacements.map(({ connectionId }) => connectionId));
    return (allowed === undefined || replacements.every(({ connectionId }) => allowed.includes(connectionId))) &&
      required.every((connectionId) => chosen.has(connectionId));
  };
  const uninstallReviewRecovery = (
    heldReview: ActiveReview,
    runId: string,
    mode: UninstallConnectionReviewStage,
    disabled?: () => boolean,
  ) => {
    const scope = uninstallScope();
    const epoch = uninstallEpoch;
    const preflight = { review: heldReview };
    let active = true;
    onCleanup(() => { active = false; });
    const isCurrent = () => active && ownsPage() && isOwner() && uninstallScope() === scope &&
      uninstallEpoch === epoch && review() === heldReview && (mode === "failed" || heldReview.planRunId === runId);
    const reviewedApp = (view: CapsuleAppView | null | undefined) => {
      if (!view?.applied || view.capsuleId !== capsuleId() || view.workspaceId !== workspaceId() ||
        view.progress.run || view.progress.revisionPreparing || view.latestRun?.id !== runId) return;
      if (mode === "failed") return appUninstallRecoveryMode(view) === "failed" ? view : undefined;
      if (mode === "before_approval" && !view.uninstall.recoveryConnectionIds?.length) return;
      return view.progress.review?.runType === "destroy_plan" && view.progress.review.runId === runId &&
        view.latestRun.type === "destroy_plan" &&
        view.latestRun.status === (mode === "before_approval" ? "waiting_approval" : "succeeded")
        ? view
        : undefined;
    };
    onMount(() => {
      // The approval or just-failed Run can arrive before the app view catches up.
      if (isCurrent() && (mode === "failed" || !reviewedApp(app()))) {
        void Promise.resolve(refetchApp({ isCurrent })).catch(() => {});
      }
    });
    return (
      <Show when={isCurrent() && reviewedApp(app())}>
        {(view) => (
          <AppUninstallConnectionRecovery
            app={view()}
            mode={mode}
            disabled={starting() !== undefined || uninstallBusy() || disabled?.() === true}
            onCheckingChange={(checking) => {
              if (checking && isCurrent()) setCheckingUninstallReview(preflight);
              else if (checkingUninstallReview() === preflight) setCheckingUninstallReview(undefined);
            }}
            onReview={(replacements) => {
              if (disabled?.() || !isCurrent() || !reviewedApp(app())) return;
              let reviewHold: ReturnType<typeof holdUninstallReview> | undefined;
              void startReview("attention", "uninstall", async () => {
                const fresh = reviewedApp(await readUninstallPreflight(async (scope) => await refetchApp(scope), { isCurrent }));
                if (!isCurrent() || !fresh || !matchesUninstallReplacementRows(fresh, replacements)) {
                  throw new Error(t("app.uninstall.replacementAppliedEvidenceUnavailable"));
                }
                return extractRunId(await createCapsuleDestroyRecoveryPlan(fresh.capsuleId, replacements, {
                  isCurrent,
                  beforeDispatch: () => { reviewHold = holdUninstallReview(uninstallReviewScope(heldReview.planRunId)); },
                }));
              }, {
                restartable: false,
                action: "uninstall_now",
                replaceReview: { previous: heldReview, hold: () => reviewHold },
                isCurrent,
              });
            }}
          />
        )}
      </Show>
    );
  };

  const reviewUninstallWithConnection = (replacements: readonly DestroyProviderConnectionReplacement[]) => {
    const view = app();
    const mode = view && appUninstallRecoveryMode(view);
    if (!view || !isOwner() || !mode || review()) return;
    const receiptScope = uninstallReviewAppScope();
    const heldScope = uninstallScope();
    const heldEpoch = uninstallEpoch;
    const isCurrent = () => ownsPage() && isOwner() && uninstallEpoch === heldEpoch && uninstallScope() === heldScope;
    let submitted: ReturnType<typeof trackSubmittedUninstallReview> | undefined;
    void startReview(
      "attention",
      "uninstall",
      async (isCurrent) => {
        const fresh = await readUninstallPreflight(async (scope) => await refetchApp(scope), { isCurrent });
        if (!isCurrent() || !fresh || fresh.capsuleId !== view.capsuleId || fresh.workspaceId !== view.workspaceId ||
          fresh.workspaceId !== receiptScope[2] || fresh.capsuleId !== receiptScope[3] ||
          !fresh.applied || appUninstallRecoveryMode(fresh) !== mode ||
          fresh.latestRun?.id !== view.latestRun?.id || fresh.latestRun?.status !== view.latestRun?.status ||
          !matchesUninstallReplacementRows(fresh, replacements)) {
          throw new Error(t("app.uninstall.replacementAppliedEvidenceUnavailable"));
        }
        if (!view.uninstall.scheduled && (fresh.uninstall.scheduled ||
          fresh.state === "uninstalling" || fresh.state === "uninstall_scheduled")) {
          throw new Error(t("app.state.sentence.uninstalling"));
        }
        return extractRunId(await createCapsuleDestroyRecoveryPlan(fresh.capsuleId, replacements, {
          isCurrent,
          beforeDispatch: () => { submitted = trackSubmittedUninstallReview(receiptScope); },
        }));
      },
      { restartable: false, action: "uninstall_now", isCurrent, submittedRemoval: () => submitted },
    );
  };

  // --- the one primary action ---------------------------------------------------------
  const runPrimary = (view: CapsuleAppView) => {
    if (!appPrimaryAllowed(appRole(), view)) return;
    const step = appPrimaryStep(view);
    switch (step.kind) {
      case "show_created":
        openSection("created");
        return;
      case "review":
        if (review()?.section === "attention" && switchableUninstallReview(view)?.runId !== step.runId) {
          scrollToSection("review");
        } else {
          openRunReview(step.runId, step.runType);
        }
        return;
      case "retry":
        retry(step.problem);
        return;
      case "retry_screen":
        void retryScreen(step.problem);
        return;
      case "fix_connection":
        fixConnection();
        return;
      case "fix_interface_link":
        openSection("links");
        return;
      case "continue_install":
        continueInstall();
        return;
      case "cancel_uninstall":
        void cancelUninstall();
        return;
      case "uninstall_now":
        uninstallNow();
        return;
      default:
        // `open` and `reinstall` are links; `none` has nothing to do.
        return;
    }
  };
  /** A visible review or the Resources row already provides this action. */
  const primaryOpenInPlace = (view: CapsuleAppView) =>
    (view.primaryAction === "review" && review()?.section === "attention" && !switchableUninstallReview(view)) ||
    (view.primaryAction === "view_resources" && managed());
  const primaryBusy = (view: CapsuleAppView) =>
    starting()?.action === view.primaryAction ||
    (view.primaryAction === "cancel_uninstall" && uninstallBusy()) ||
    (view.primaryAction === "retry_screen" && screenRetryBusy());

  // --- header ------------------------------------------------------------------------
  const screens = () => openableScreens(app()?.screens ?? []);
  // --- how a screen opens on this phone (TASK-0119) -------------------------------
  /** The screen the chooser is for: the one the URL or Open named, else the primary. */
  const [chooserScreenId, setChooserScreenId] = createSignal(props.openChooser?.interfaceId);
  /**
   * The screen Android's fallback came back for (`&missing=1`), read once:
   * the URL drops `open` and `missing` as soon as the notice is on screen, so
   * a reload or a shared link does not claim the app failed to open again.
   */
  const missingScreenId = props.openChooser?.missing ? props.openChooser.interfaceId : undefined;
  let chooserQueryCleared = false;
  createEffect(() => {
    if (chooserQueryCleared || !app()) return;
    if (props.openChooser?.interfaceId === undefined && !props.openChooser?.missing) return;
    chooserQueryCleared = true;
    queueMicrotask(() => navigate(appPageHref(capsuleId(), "phone"), { replace: true, scroll: false }));
  });
  const chooserScreen = () => {
    const list = screens();
    const wanted = chooserScreenId();
    return list.find((screen) => screen.interfaceId === wanted) ?? list[0];
  };
  /** Open landed on the chooser (an iPhone custom scheme not chosen yet). */
  const showChooser = (interfaceId: string) => {
    setChooserScreenId(interfaceId);
    if (activeSection() !== "phone") {
      openSection("phone");
    } else {
      requestAnimationFrame(() => {
        document.querySelector<HTMLElement>("#phone a[href], #phone button:not([disabled])")?.focus({ preventScroll: true });
      });
    }
  };
  /**
   * 「開き方を変える」: on a phone, every screen that has a native app for this
   * phone or a choice this device remembered, with its name when there are
   * several screens.
   */
  const openChoiceChangeable = () => {
    const platform = currentOpenPlatform();
    if (platform === "desktop") return [];
    const list = screens();
    return list
      .map((screen, index) => ({ screen, index }))
      .filter(({ screen }) =>
        phoneClient(screen.clients, platform) !== undefined ||
        rememberedOpenChoice(capsuleId(), screen.interfaceId) !== undefined
      )
      .map(({ screen, index }) => ({
        interfaceId: screen.interfaceId,
        label: list.length > 1
          ? t("app.open.changeFor", { name: screen.name || t("app.open.screenN", { n: index + 1 }) })
          : t("app.open.change"),
      }));
  };
  const reinstallLink = (view: CapsuleAppView) => {
    const source = view.version.reinstall;
    if (!source) return "/new";
    const name = view.displayName?.[locale()];
    return reinstallHref({
      repositoryUrl: source.url,
      ref: source.commit,
      sourcePath: source.sourcePath,
      path: source.modulePath,
      ...(name ? { name } : {}),
    });
  };
  const iconUrl = () => {
    const icon = app()?.screens[0]?.icon;
    return icon?.kind === "image" ? icon.url : app()?.iconUrl ?? installConfigValue()?.store?.iconUrl;
  };
  const iconEmoji = () => {
    const icon = app()?.screens[0]?.icon;
    return icon?.kind === "glyph" ? icon.glyph : undefined;
  };
  /** Open as a secondary action: screens listed, primary is something else. */
  const secondaryScreens = (view: CapsuleAppView) =>
    view.primaryAction !== "open" && screens().length > 0 &&
    view.state !== "uninstalling" && view.state !== "uninstalled";
  const versionChangeBusy = appVersionChangeBusy;
  const updateAvailable = (view: CapsuleAppView) =>
    managed() && revisionReady() && (view.version.updateAvailable || view.version.stale) &&
    view.state === "installed" && !versionChangeBusy(view);

  const sectionVisible = (id: string): boolean => {
    const selected = activeSection();
    if (id === "app-gone") return true;
    if (id === "attention") {
      const view = app();
      const pendingChangeReview = (selected === "version" || selected === "settings" || selected === "connections") && !review() &&
        view?.state === "installed" && view.progress.review?.runType === "plan";
      return !selected || selected === id || review()?.section === "attention" ||
        starting()?.section === "attention" || Boolean(errorFor("attention")) || selected === "danger" || pendingChangeReview;
    }
    return selected === id;
  };

  const managementRow = (
    section: AppPageSection,
    label: MessageKey,
    icon: JSX.Element,
    options: { detail?: string; danger?: boolean } = {},
  ) => (
    <AppManagementRow
      section={section}
      href={appPaneHref(section)}
      onNavigate={openSectionLink}
      icon={icon}
      label={t(label)}
      detail={options.detail}
      danger={options.danger}
    />
  );

  return (
    <Show when={capsule() && app() ? { inst: capsule()!, view: app()! } : undefined}>
        {(loaded) => {
          const inst = () => loaded().inst;
          const view = () => loaded().view;
          const primaryLabel = () => {
            const action = view().primaryAction;
            if (action === "fix_connection" && view().uninstall.scheduled &&
              uninstallConnectionNotice() === "app.uninstall.connectionRemoved") return undefined;
            return action === "retry" ? retryLabel(view()) : appPrimaryActionLabel(action);
          };
          const runningUninstallRunId = () => {
            const current = view();
            const run = current.progress.run;
            return isOwner() && !review() && current.state === "uninstalling" &&
              current.primaryAction === "none" &&
              (run?.type === "destroy_apply" || (run?.type === "destroy_plan" && !current.uninstall.scheduled))
              ? run.id : undefined;
          };
          return (
            <AppSectionVisibility.Provider value={sectionVisible}>
            <div
              class="ap-page"
              data-testid="app-page"
              data-app-state={view().state}
              data-primary-action={view().primaryAction}
              data-app-section={activeSection() ?? "overview"}
            >
              <Show when={activeSection()}>
                <a
                  class="ap-overview-back"
                  data-testid="app-section-back"
                  href={appPaneHref()}
                  onClick={backToOverview}
                >
                  <ChevronLeft size={19} aria-hidden="true" />
                  {t("app.backToOverview")}
                </a>
              </Show>
              <Show when={context.error || appView.error}>
                <Toast tone="error">{t("app.refreshFailed")}</Toast>
              </Show>
              <header class="ap-header" data-testid="app-header">
                <AppFace
                  name={displayName()}
                  iconUrl={iconUrl()}
                  emoji={iconEmoji()}
                  class="ap-icon"
                />
                <div class="ap-title">
                  <h1 id="ap-app-title" tabindex="-1">
                    {displayName()}
                  </h1>
                  <Show when={(view().state !== "installed" || view().primaryAction !== "open") &&
                    appStateSentence(view()) !== "app.state.sentence.ready"}>
                    <p class="ap-state" data-testid="app-state-sentence">{t(appStateSentence(view()))}</p>
                  </Show>
                  <Show when={appViewIncomplete(view(), "screens")}>
                    <p class="ap-muted" role="alert" data-incomplete="screens">{t("app.incomplete.screens")}</p>
                  </Show>
                  <Show when={appViewIncomplete(view(), "display") && !installConfigValue()}>
                    <p class="ap-muted" role="status" data-incomplete="display">{t("app.incomplete.display")}</p>
                  </Show>
                </div>
                <div class="ap-actions" data-testid="app-primary">
                  <Switch>
                    <Match when={view().primaryAction === "open" && screens().length > 0}>
                      <OpenAppButton
                        surfaces={screens()}
                        appName={displayName()}
                        capsuleId={capsuleId()}
                        onChoose={showChooser}
                      />
                    </Match>
                    <Match when={view().primaryAction === "reinstall"}>
                      <Button
                        variant="primary"
                        href={reinstallLink(view())}
                      >
                        {t(view().version.reinstall ? "app.action.reinstall" : "nav.store")}
                      </Button>
                    </Match>
                    <Match when={runningUninstallRunId()}>
                      {(id) => (
                        <Button variant="secondary" href={`/runs/${encodeURIComponent(id())}`}>
                          {t("app.uninstall.viewProgress")}
                        </Button>
                      )}
                    </Match>
                    <Match when={!primaryOpenInPlace(view()) && appPrimaryAllowed(appRole(), view()) && primaryLabel()}>
                      {(label) => (
                        <Button
                          variant={view().primaryAction === "uninstall_now" ? "danger" : "primary"}
                          type="button"
                          busy={primaryBusy(view())}
                          disabled={uninstallBusy() || (reviewBusy() &&
                            !(view().primaryAction === "review" && switchableUninstallReview(view())))}
                          onClick={() => runPrimary(view())}
                        >
                          {t(label())}
                        </Button>
                      )}
                    </Match>
                  </Switch>
                  {/* Screens the server still lists stay openable while
                      another action is primary: an app that needs attention
                      may keep serving its last successful version. */}
                  <Show when={secondaryScreens(view())}>
                    <OpenAppButton
                      surfaces={screens()}
                      appName={displayName()}
                      variant="secondary"
                      capsuleId={capsuleId()}
                      onChoose={showChooser}
                    />
                  </Show>
                  <Show when={view().primaryAction === "open" || secondaryScreens(view())}>
                    <For each={openChoiceChangeable()}>
                      {(item) => (
                        <a
                          class="ap-open-change"
                          href="#phone"
                          data-testid="app-open-change"
                          data-interface-id={item.interfaceId}
                          onClick={(event) => {
                            event.preventDefault();
                            showChooser(item.interfaceId);
                          }}
                        >
                          {item.label}
                        </a>
                      )}
                    </For>
                  </Show>
                  <Show when={appViewIncomplete(view(), "screens")}>
                    <Button
                      variant="secondary"
                      type="button"
                      busy={appView.loading}
                      onClick={() => void refetchApp()}
                    >
                      {t("app.open.reload")}
                    </Button>
                  </Show>
                </div>
              </header>
              <Show when={!destroyed() && screenRetryMessage()}>
                {(message) => (
                  <div data-testid="screen-retry-result">
                    <Toast tone="neutral" onDismiss={() => setScreenRetryMessage(undefined)}>
                      {message()}
                      <Button variant="secondary" type="button" busy={appView.loading || screenRetryBusy()}
                        onClick={() => void refetchApp(screenRecoveryScope().read)}>
                        {t("common.refresh")}
                      </Button>
                    </Toast>
                  </div>
                )}
              </Show>

              <Show when={props.justInstalled && managed() && !activeSection() && view().primaryAction !== "open"}>
                <p class="ap-notice" role="status">{t("app.installedNotice")}</p>
              </Show>

              <Show when={!activeSection()}>
                <nav class="ap-management" aria-label={t("app.jump.label")} data-testid="app-management">
                  <Show when={managed()}>
                    <ul class="ap-menu-group">
                      {managementRow("settings", "app.settings.title", <Settings2 size={19} />)}
                      {managementRow("version", "app.version.title", <RefreshCw size={18} />, {
                        detail: updateAvailable(view()) ? t("app.version.update") : undefined,
                      })}
                      {managementRow("connections", "app.manage.connections", <Plug size={19} />)}
                      {managementRow("links", "app.links.title", <Link2 size={19} />)}
                    </ul>
                  </Show>
                  <ul class="ap-menu-group">
                    <Show when={managed()}>
                      {managementRow("created", "app.manage.resources", <FolderOpen size={19} />)}
                    </Show>
                    {managementRow("history", "app.history.title", <Clock3 size={19} />)}
                    <Show when={!destroyed() && appRole() !== undefined && sharingAvailable() !== false}>
                      {managementRow("sharing", "app.sharing.title", <Users size={19} />)}
                    </Show>
                    <Show when={!destroyed() && (view().primaryAction === "open" || secondaryScreens(view())) && chooserScreen()}>
                      {managementRow("phone", "app.phone.title", <Smartphone size={18} />)}
                    </Show>
                  </ul>
                  <Show when={!destroyed() && isOwner() && !view().uninstall.scheduled &&
                    view().state !== "uninstalling" && view().state !== "uninstall_scheduled"}>
                    <ul class="ap-menu-group">
                      {managementRow("danger", "app.uninstall.title", <Trash2 size={19} />, { danger: true })}
                    </ul>
                  </Show>
                </nav>
              </Show>

              <Show when={destroyed()}>
                <AppSection id="app-gone" title={t("app.gone.title")} subtitle={t("app.gone.body")}>
                  <div class="ap-row-actions">
                    <Button variant="secondary" href="/">{t("app.backHome")}</Button>
                  </div>
                </AppSection>
              </Show>

              <Show when={role.error}>
                <Toast tone="error">{friendlyError(role.error, t).message}
                  <Button variant="secondary" onClick={() => void refetchRole()}>{t("common.retry")}</Button>
                </Toast>
              </Show>
              <Show when={uninstallRecovery() && isOwner()}>
                <div data-testid="app-uninstall-recovery" role="status">
                  <Toast tone="neutral">{t("app.uninstall.unconfirmed")}
                    <Button variant="secondary" busy={uninstallBusy()} disabled={uninstallReadPending()} onClick={() => void retryUninstallRead()}>{t("common.refresh")}</Button>
                  </Toast>
                </div>
              </Show>
              <Show when={uninstallError()}>
                {(message) => <p class="wa-error" role="alert" data-testid="app-uninstall-error">{message()}</p>}
              </Show>
              <Show when={sectionError()?.uninstallPlanUnconfirmed && isOwner() && view().applied && !destroyed() &&
                !isAppRemovalRun(view().progress.run?.type) && !isAppRemovalRun(view().progress.review?.runType)}>
                <div data-testid="app-uninstall-plan-unconfirmed" role="status">
                  <Toast tone="neutral">{t("app.uninstall.unconfirmed")}
                    <Button type="button" variant="secondary" busy={appView.loading}
                      onClick={() => refreshUnconfirmedUninstallReview()}>{t("common.refresh")}</Button>
                  </Toast>
                </div>
              </Show>
              {reservedRemovalControl(submittedRemovalReceipt)}
              <AppAttentionSection
                canUninstall={isOwner()}
                app={view()}
                uninstallScope={uninstallScope()}
                displayName={displayName()}
                busy={reviewBusy() || uninstallBusy()}
                {...(starting()?.section === "attention" && starting()?.action
                  ? { startingAction: starting()!.action! }
                  : {})}
                uninstallBusy={uninstallBusy()}
                screenRetryBusy={screenRetryBusy()}
                {...(errorFor("attention") && !sectionError()?.uninstallPlanUnconfirmed ? { error: errorFor("attention")! } : {})}
                {...(noticeFor("attention") ? { notice: noticeFor("attention")! } : {})}
                {...(review()?.section === "attention"
                  ? { reviewRunId: review()!.initialRunId ?? review()!.planRunId }
                  : {})}
                switchableReviewId={switchableUninstallReview(view())?.runId}
                review={reviewPanel("attention")}
                actions={{
                  retry,
                  retryScreen: (problem) => void retryScreen(problem),
                  fixConnection,
                  fixInterfaceLink: () => openSection("links"),
                  continueInstall,
                  cancelUninstall: () => void cancelUninstall(),
                  uninstallNow,
                  reviewUninstallWithConnection,
                  openReview: openRunReview,
                  continueRevision,
                }}
              />

              <Show when={managed() && sectionVisited("version")}>
                <AppVersionSection
                  version={view().version}
                  versionIncomplete={appViewIncomplete(view(), "version")}
                  currentStateVersion={currentStateVersion()}
                  stateVersions={stateVersionList()}
                  stateVersionsLoading={stateVersions.loading}
                  stateVersionsFailed={Boolean(stateVersions.error)}
                  onRetryStateVersions={() => {
                    if (ownsPage() && activeSection() === "version" && !stateVersions.loading) void refetchStateVersions();
                  }}
                  versionLabels={versionLabels()}
                  revisionReady={revisionReady()}
                  reviewBusy={reviewBusy() || versionChangeBusy(view())}
                  starting={startingIn("version")}
                  error={errorFor("version")}
                  notice={noticeFor("version")}
                  onUpdate={(ref) => startUpdate(ref)}
                  onRollback={startRollback}
                  autoUpdateBusy={autoUpdateBusy()}
                  autoUpdateError={autoUpdateError()}
                  onAutoUpdate={(enabled) => void saveOrCheckAutoUpdate(enabled)}
                  autoUpdateReadUnconfirmed={autoUpdateReadPending() !== undefined}
                  onCheckAutoUpdate={() => {
                    const pending = autoUpdateReadPending();
                    if (pending !== undefined) void saveOrCheckAutoUpdate(pending, true);
                  }}
                  targetInputs={
                    <Show when={reAdoptionTargetId()}>
                      {target => <AppReAdoptionInputs
                        capsuleId={capsuleId()}
                        revisionPlanId={target()}
                        principalId={props.principalId}
                        busy={reviewBusy() || versionChangeBusy(view())}
                        onReview={create => startReview("version", "update", create, { restartable: false })}
                        onChanged={() => void Promise.allSettled([refetchContext(), refetchApp()])}
                      />}
                    </Show>
                  }
                  review={reviewPanel("version")}
                />
              </Show>
              <Show when={managed() && settingsVisited()}>
                <AppSettingsSection
                  capsuleId={capsuleId()}
                  pane={activeSection() === "connections" ? "connections" : "settings"}
                  workspaceId={inst().workspaceId}
                  member={appRole() === "member"}
                  accessKnown={appRole() !== undefined}
                  memberConnectionChoices={settledValue(memberChoices)}
                  canCreateConnection={isOwner()}
                  installConfig={installConfigValue()}
                  installConfigLoading={installConfig.loading}
                  authorityGuard={authorityGuard()}
                  authorityLoading={context.loading}
                  authorityFailed={Boolean(context.error)}
                  // A loaded app without a binding set uses no connections.
                  bindings={isSettled(bindingSet) ? (settledValue(bindingSet)?.bindings ?? []) : undefined}
                  capsuleInstallConfigId={inst().installConfigId}
                  seed={settingsSeed()}
                  bindingsLoading={bindingSet.loading}
                  bindingsFailed={Boolean(bindingSet.error)}
                  onRetryReads={() => {
                    if (context.error) void refetchContext();
                    if (!installConfigValue()) void refetchInstallConfig();
                    if (bindingSet.error) void refetchBindings();
                  }}
                  connections={settledValue(connections) ?? []}
                  onConnectionsChanged={() => void refetchConnections()}
                  // A settings change beside a running or pending version
                  // change would make that change fail when it is applied.
                  reviewBusy={reviewBusy() || versionChangeBusy(view())}
                  changeWaits={!reviewBusy() && versionChangeBusy(view())}
                  retryUnconfirmed={!reviewBusy() &&
                    (versionChangeBusy(view()) || contextLatest()?.configurationPlanResumable === true) &&
                    sectionError()?.section === "settings" && sectionError()?.configurationUnconfirmed === true}
                  onResumeReview={contextLatest()?.configurationPlanResumable ? resumeConfigurationReview : undefined}
                  starting={startingIn("settings")}
                  error={errorFor("settings")}
                  notice={noticeFor("settings")}
                  onReview={(create) => void startReview("settings", "apply", create, { restartable: false })}
                  review={reviewPanel("settings")}
                />
              </Show>
              <Show when={managed() && sectionVisited("links") &&
                JSON.stringify([capsuleId(), props.accountId, props.principalId])} keyed>
                <AppLinkedSection app={view()} active={activeSection() === "links"} isAppCurrent={ownsPage}
                  onChanged={async (scope) => { await refetchApp({ ...scope, cache: "no-store" }); }} />
              </Show>
              <Show when={managed() && resourcesVisited()}>
                <AppCreatedSection
                  inventory={inventoryValue()}
                  inventoryLoading={inventory.loading}
                  inventoryFailed={Boolean(inventory.error)}
                  onRetryInventory={retryInventory}
                  bindings={isSettled(bindingSet) ? (settledValue(bindingSet)?.bindings ?? []) : []}
                  connections={settledValue(connections) ?? []}
                  usage={settledValue(usage)}
                  usageLoading={usage.loading}
                  usageFailed={Boolean(usage.error)}
                  hosted={settledValue(hosted) ?? []}
                />
              </Show>

              {/* Wherever Open is offered, the same screen can go to a phone,
                  and on a phone this is where it chooses how the screen opens. */}
              <Show when={sectionVisited("phone") && (view().primaryAction === "open" || secondaryScreens(view()))
                ? chooserScreen() : undefined}>
                {(screen) => (
                  <AppPhoneSection
                    url={screen().url}
                    appName={displayName()}
                    capsuleId={capsuleId()}
                    interfaceId={screen().interfaceId}
                    clients={screen().clients}
                    missing={missingScreenId !== undefined && missingScreenId === screen().interfaceId}
                  />
                )}
              </Show>

              <Show when={sectionVisited("history")}>
              <AppHistorySection
                events={history()}
                loading={historyFirst.loading && !historyFirstValue()}
                failed={historyFailed()}
                refreshFailed={historyRefreshFailed()}
                onReload={retryHistory}
                hasMore={historyCursor() !== undefined}
                moreBusy={moreBusy()}
                moreError={moreError()}
                onMore={() => void loadMoreHistory()}
              />
              </Show>

              <Show when={sectionVisited("sharing") && !destroyed()}>
              <AppSharingSection
                capsuleId={capsuleId()}
                routeIsCurrent={props.routeIsCurrent}
                role={appRole()}
                accountId={props.accountId ?? props.principalId}
                connectionNames={isSettled(connections) ? (settledValue(connections) ?? []).filter((connection) => connection.scope !== "operator").map((connection) => connection.displayName || connection.id) : undefined}
                onChanged={refreshAll}
                onAvailability={setSharingAvailable}
              />
              </Show>
              <Show
                when={
                  sectionVisited("danger") && isOwner() && !destroyed() && !view().uninstall.scheduled &&
                  view().state !== "uninstalling" && view().state !== "uninstall_scheduled"
                }
              >
                <AppSection
                  id="danger"
                  title={t("app.uninstall.title")}
                  subtitle={
                    view().uninstall.mode === "discard"
                      ? t("app.uninstall.bodyUnapplied", { name: displayName() })
                      : t("app.uninstall.bodyImmediate")
                  }
                  testId="app-uninstall"
                >
                  <Show when={uninstallConnectionNotice()}>
                    {(notice) => <p role="status">{t(notice())}</p>}
                  </Show>
                  <Show when={uninstallImpact()}>
                    {(impact) => <p class="ap-muted">{impact()}</p>}
                  </Show>
                  <Show when={view().incomplete?.includes("links")}>
                    <p class="ap-muted">{t("app.links.unreadable")}</p>
                  </Show>
                  <Show when={appUninstallRecoveryMode(view()) === "unavailable" && uninstallScope()} keyed>
                    {(_scope) => <AppUninstallConnectionRecovery
                      app={view()}
                      mode="unavailable"
                      disabled={reviewBusy() || uninstallBusy() || Boolean(review())}
                      onReview={reviewUninstallWithConnection}
                    />}
                  </Show>
                  <div class="ap-row-actions">
                    <Show when={uninstallConnectionNotice() === "app.uninstall.connectionUnavailable"}>
                      <Button variant="secondary" href={uninstallConnectionsHref(capsuleId())}>{t("app.uninstall.viewConnections")}</Button>
                    </Show>
                    <Show
                      when={view().uninstall.mode === "discard"}
                      fallback={
                        <Show when={appUninstallRecoveryMode(view()) !== "unavailable"}>
                          <Button
                            variant="danger"
                            type="button"
                            busy={starting()?.action === "uninstall_now"}
                            disabled={reviewBusy() || uninstallBusy() || Boolean(uninstallRecovery()) || Boolean(uninstallConnectionNotice()) ||
                              runMutationOutcomeUnknown(view().latestRun)}
                            onClick={uninstallNow}
                          >
                            {t(pendingUninstallReview() ? "app.uninstall.openLatestReview" : "app.uninstall.reviewRemoval")}
                          </Button>
                        </Show>
                      }
                    >
                      <Button
                        variant="danger"
                        type="button"
                        busy={uninstallBusy()}
                        disabled={uninstallBusy() || reviewBusy()}
                        onClick={() => void uninstall()}
                      >
                        {t("app.uninstall.cta")}
                      </Button>
                    </Show>
                    <Show when={view().uninstall.mode === "scheduled" && !pendingUninstallReview()}>
                      <Button
                        variant="secondary"
                        type="button"
                        busy={uninstallBusy()}
                        disabled={uninstallBusy() || reviewBusy() || Boolean(sectionError()?.uninstallPlanUnconfirmed)}
                        onClick={() => void uninstall()}
                      >
                        {uninstallScheduleLabel()}
                      </Button>
                    </Show>
                  </div>
                </AppSection>
              </Show>
            </div>
            </AppSectionVisibility.Provider>
          );
        }}
    </Show>
  );
}
