import { useLocation, useNavigate } from "@solidjs/router";
import {
  type Accessor,
  createMemo,
  createSignal,
  type JSX,
  Match,
  onCleanup,
  onMount,
  Show,
  Switch,
} from "solid-js";
import {
  initialSessionOptions,
  onSessionStateChange,
  readSessionState,
  refreshSessionAfterHomeReturn,
  refreshSessionState,
  suspendSessionRefreshWhileHomeIsHidden,
  type SessionError,
  type SessionRecord,
  type SessionState,
} from "../../lib/session.ts";
import { t } from "../../../../i18n/index.ts";
import Button from "../../../../components/ui/Button.tsx";
import { isHostedSessionUnavailable } from "../../../../lib/shared-auth-session-preflight.ts";
import { appPathForSignIn } from "../../../../lib/app-links.ts";

interface Props {
  children: (session: Accessor<SessionRecord>) => JSX.Element;
  loadingFallback?: JSX.Element;
  transportRecoveryLayout?: (body: JSX.Element) => JSX.Element;
  /** True when already mounted inside AppShell's `<main>` landmark. */
  insideMain?: boolean;
  revalidateHomeOnReturn?: () => boolean;
}

type AuthState = Exclude<SessionState["kind"], "loading"> | "loading";

/**
 * Wraps an account screen that requires a signed-in account-plane session.
 * While the session is being read on mount we render a small spinner (NOT
 * redirect, NOT render children) so the cookie roundtrip has a chance to
 * resolve. Only after the /api/v1/account/session/me probe resolves with `null`
 * do we redirect to /sign-in with the intended return path preserved in
 * `?return=`.
 *
 * Ported from takosumi dashboard-ui/src/components/auth/AuthGuard.tsx. Gates
 * on the account-plane cookie session, which is distinct from the takos
 * product `useAuth()` session.
 */
export default function AuthGuard(props: Props) {
  const loc = useLocation();
  // Cache-first: the session is held module-side and survives navigation, so a
  // page change that already has a known session renders instantly instead of
  // re-probing /session/me and flashing a full-screen spinner every time.
  // App-owned screens need only the session. Legacy Workspace screens fetch
  // their own list without making it a prerequisite for signing in.
  const cached = readSessionState(initialSessionOptions, {
    returningHome: props.insideMain === true && loc.pathname === "/",
  });
  const [session, setSession] = createSignal<SessionRecord | null>(
    cached.kind === "authenticated" ? cached.session : null,
  );
  const sessionOwner = createMemo(() => {
    const current = session();
    return current ? JSON.stringify([current.subject, current.primaryAccountId ?? null]) : undefined;
  });
  const [state, setState] = createSignal<AuthState>(
    cached.kind === "authenticated" ? "authenticated" : cached.kind,
  );
  const [hadAuthenticatedSession, setHadAuthenticatedSession] = createSignal(
    cached.kind === "authenticated",
  );
  const [failure, setFailure] = createSignal<SessionError | null>(
    cached.kind === "maintenance" || cached.kind === "error"
      ? cached.error
      : null,
  );
  const [checkingHomeSession, setCheckingHomeSession] = createSignal(false);
  const nav = useNavigate();
  const canSignInAgain = () => isHostedSessionUnavailable(failure()?.cause);
  const withRecoveryLayout = (body: JSX.Element) =>
    hadAuthenticatedSession() && failure()?.status === 0 && props.transportRecoveryLayout
      ? props.transportRecoveryLayout(body)
      : body;

  const redirectToSignIn = (preserveReturn: boolean): void => {
    const target = preserveReturn
      ? "/sign-in?return=" + encodeURIComponent(appPathForSignIn(loc))
      : "/sign-in";
    // A pending install must reach the owning server's login route; SPA
    // navigation would render the legacy sign-in screen instead. Keep the
    // explicit sign-out path local so it cannot start another issuer login.
    if (preserveReturn) window.location.assign(target);
    else nav(target, { replace: true });
  };

  const applyState = (
    next: SessionState,
    preserveReturn: boolean,
  ): void => {
    if (next.kind === "loading") {
      setSession(null);
      setState("loading");
      return;
    }
    setFailure(
      next.kind === "maintenance" || next.kind === "error"
        ? next.error
        : null,
    );
    if (next.kind === "authenticated") {
      setHadAuthenticatedSession(true);
      setSession(next.session);
      setState("authenticated");
      return;
    }
    setSession(null);
    setState(next.kind);
    if (next.kind === "unauthenticated") {
      setHadAuthenticatedSession(false);
      redirectToSignIn(preserveReturn);
    }
  };

  const retrySession = (): void => {
    applyState({ kind: "loading" }, false);
    void refreshSessionState(initialSessionOptions).then((next) =>
      applyState(next, true),
    );
  };

  onMount(() => {
    if (props.revalidateHomeOnReturn) {
      let wasVisible = document.visibilityState !== "hidden";
      let homeVerification: AbortController | undefined;
      let releaseWhileHidden: (() => void) | undefined;
      const releaseHiddenVerification = () => {
        releaseWhileHidden?.();
        releaseWhileHidden = undefined;
      };
      const visibilityChanged = () => {
        const visible = document.visibilityState !== "hidden";
        if (visible === wasVisible) return;
        wasVisible = visible;
        homeVerification?.abort();
        homeVerification = undefined;
        if (!props.revalidateHomeOnReturn?.() || (state() !== "authenticated" && state() !== "loading")) {
          releaseHiddenVerification();
          setCheckingHomeSession(false);
          return;
        }
        setCheckingHomeSession(true);
        if (!visible) {
          releaseWhileHidden = suspendSessionRefreshWhileHomeIsHidden();
          return;
        }
        const releasePreviousHidden = releaseWhileHidden;
        releaseWhileHidden = undefined;
        const verification = new AbortController();
        homeVerification = verification;
        void refreshSessionAfterHomeReturn(verification.signal).catch(() => undefined).finally(() => {
          releasePreviousHidden?.();
          if (homeVerification === verification) {
            homeVerification = undefined;
            setCheckingHomeSession(false);
          }
        });
      };
      document.addEventListener("visibilitychange", visibilityChanged);
      onCleanup(() => {
        homeVerification?.abort();
        homeVerification = undefined;
        releaseHiddenVerification();
        document.removeEventListener("visibilitychange", visibilityChanged);
      });
    }
    // With a cached session we already render the page; readSession() above has
    // already scheduled a quiet background refresh if it was stale, and
    // onSessionChange reacts if it changed. Only block on the probe when there
    // is no session yet (genuine first load / signed out).
    if (cached.kind !== "loading") {
      if (cached.kind === "unauthenticated") redirectToSignIn(true);
      return;
    }
    void refreshSessionState(initialSessionOptions).then((next) =>
      applyState(next, true),
    );
  });

  const off = onSessionStateChange((next) => {
    // The mount/retry promise owns the redirect when a foreground probe runs.
    // A background probe can reject a cached session while a route is open.
    // Sign-out and local clears leave sign-in to the explicit login action.
    if (next.kind === "unauthenticated" && state() === "loading") return;
    applyState(next, next.kind === "unauthenticated" && next.preserveReturn !== false);
  });
  onCleanup(() => off());

  const loading = () => props.loadingFallback ?? (
    <div class="auth-loading" role="status" aria-label={t("common.loading")}>
      <span class="tg-spinner" aria-hidden="true" />
    </div>
  );
  return (
    <Switch>
      <Match when={state() === "loading"}>
        {withRecoveryLayout(loading())}
      </Match>
      <Match when={state() === "maintenance" || state() === "error"}>
        {(() => {
          const panel = (
            <div class="sign-in-panel notfound-panel">
              <h1 class="sign-in-title">
                {canSignInAgain() ? t("auth.sessionCouldNotVerify") : state() === "maintenance"
                  ? t("auth.sessionMaintenanceTitle")
                  : t("errorBoundary.title")}
              </h1>
              <p class="sign-in-sub">
                {canSignInAgain() ? t("auth.sessionSignInAgainHint") : state() === "maintenance"
                  ? t("auth.sessionMaintenanceBody")
                  : t("errorBoundary.body")}
              </p>
              <Show when={canSignInAgain()}>
                <Button variant="secondary" type="button" onClick={() => redirectToSignIn(true)}>
                  {t("auth.sessionSignInAgain")}
                </Button>
              </Show>
              <Button variant="primary" type="button" onClick={retrySession}>
                {t("common.retry")}
              </Button>
              <Show when={failure()?.status && failure()!.status > 0}>
                <span class="sr-only" aria-live="polite">
                  {failure()!.status}
                </span>
              </Show>
            </div>
          );
          return withRecoveryLayout(
            props.insideMain ? (
              <div class="auth-page">{panel}</div>
            ) : (
              <main class="auth-page">{panel}</main>
            ),
          );
        })()}
      </Match>
      <Match when={state() === "authenticated" && session()}>
        {(s) => (
          <Show when={sessionOwner()} keyed>
            {(owner) => {
              // Keep revalidated fields live in this subtree without letting
              // its accessor cross the identity boundary during an update.
              const current = createMemo(
                (previous: SessionRecord) => sessionOwner() === owner ? s() : previous,
                s(),
              );
              if (!props.revalidateHomeOnReturn) return props.children(current);
              return (
                <Show when={!checkingHomeSession()} fallback={loading()}>
                  {props.children(current)}
                </Show>
              );
            }}
          </Show>
        )}
      </Match>
    </Switch>
  );
}
