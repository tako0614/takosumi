/**
 * Account-plane session state mirror. Source of truth is the
 * `takosumi_session` HttpOnly cookie set by the in-process account plane
 * (`/api/v1/account/session/me`) on passkey
 * complete / OAuth callback.
 *
 * The cookie is `HttpOnly` so JavaScript cannot read or write it; we
 * therefore mirror it through fetch(`/api/v1/account/session/me`) which
 * returns the session subject when the cookie is valid, or
 * `{ session: null }` when it's missing / expired. Callers use the cached
 * value via `readSession()` and react to changes via `onSessionChange()`.
 *
 * NOTE: account screens use THIS cookie session (account-plane issuer),
 * which is distinct from the takos product `useAuth()` session. In the
 * merged single-origin world they may converge; keep them separate to
 * start. Ported from takosumi dashboard-ui/src/lib/session.ts.
 *
 * The module keeps a short (30s) TTL on the cached result so the SPA
 * doesn't fire a /me request on every render but still notices a
 * server-side revocation within a reasonable window.
 */
import {
  clearWorkspaceListCache,
  primeWorkspaceListCache,
} from "../../../lib/workspace-list.ts";
import {
  fetchDashboardBootstrap,
  fetchDashboardWorkspaceBootstrap,
  fetchInitialSharedDashboardBootstrap,
  DashboardBootstrapError,
  dashboardFailureKind,
  dashboardResponseErrorDetails,
  type DashboardBootstrapResponse,
} from "../../../lib/dashboard-bootstrap.ts";
import { TAKOSUMI_SHARED_DASHBOARD_SESSION_CAPABILITY } from "takosumi-contract";
import { hasPlatformExtensionCapability } from "../../../lib/runtime-capabilities.ts";
import { SESSION_ME } from "./paths.ts";
import { beginControlSessionVerification, clearControlSessionProjections, type Workspace } from "../../../lib/control-api.ts";
import {
  clearNotificationFeeds,
  primeHomeNotificationFeed,
  shareHomeNotificationRefresh,
  shouldShareHomeNotificationRead,
} from "../../../lib/notifications.ts";
import { clearCapsuleListCache } from "../../../lib/capsule-list.ts";
import { clearInstallConfigListCache } from "../../../lib/install-config-list.ts";
import {
  clearSharedAuthSessionPreflight,
  isKnownSharedAuthRoutePresent,
  probeInitialSharedAuthSession,
  SharedAuthSessionPreflightError,
} from "../../../lib/shared-auth-session-preflight.ts";

export interface SessionRecord {
  readonly subject: string;
  readonly expiresAt: number; // epoch ms; 0 means "server didn't tell us"
  readonly provider?: string;
  readonly displayName?: string;
  readonly email?: string;
  readonly primaryAccountId?: string;
}

export type SessionFailureKind = "maintenance" | "error";

/** A typed failure at the account/session boundary. */
export class SessionError extends Error {
  constructor(
    readonly kind: SessionFailureKind,
    readonly status: number,
    readonly headers: Headers,
    readonly body: unknown,
    message: string,
    readonly code?: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "SessionError";
  }

  get isMaintenance(): boolean {
    return this.kind === "maintenance";
  }
}

export type SessionState =
  | { readonly kind: "loading" }
  | { readonly kind: "authenticated"; readonly session: SessionRecord }
  | { readonly kind: "unauthenticated"; readonly preserveReturn?: boolean }
  | { readonly kind: "maintenance"; readonly error: SessionError }
  | { readonly kind: "error"; readonly error: SessionError };

const SESSION_ME_PATH = SESSION_ME;
const CACHE_TTL_MS = 30_000;
const SESSION_READ_DEADLINE_MS = 10_000;

const listeners = new Set<(s: SessionRecord | null) => void>();
const stateListeners = new Set<(state: SessionState) => void>();
let cachedSession: SessionRecord | null = null;
let cachedError: SessionError | null = null;
let cachedAt = 0;
let initialized = false;
let inflight: Promise<SessionRecord | null> | null = null;
let signOutInFlight: {
  readonly request: Promise<boolean>;
  readonly stillCurrent: () => boolean;
} | null = null;
let sessionEpoch = 0;

function notify(s: SessionRecord | null): void {
  for (const l of listeners) l(s);
}

function notifyState(state: SessionState): void {
  for (const l of stateListeners) l(state);
}

interface SessionMeResponse {
  readonly subject?: string;
  readonly expiresAt?: number;
  readonly primaryAccountId?: string;
  readonly provider?: string;
  readonly displayName?: string;
  readonly email?: string;
  readonly session?: {
    readonly subject: string;
    readonly expiresAt?: number;
    readonly primaryAccountId?: string;
    readonly provider?: string;
    readonly displayName?: string;
    readonly email?: string;
  } | null;
}

function pickResponseRecord(data: SessionMeResponse): SessionRecord | null {
  // `/api/v1/account/session/me` uses the top-level shape, while the dashboard
  // bootstrap intentionally nests the same canonical fields under `session`.
  if (typeof data?.subject === "string" && data.subject.length > 0) {
    return {
      subject: data.subject,
      expiresAt: data.expiresAt ?? 0,
      provider: data.provider,
      displayName: data.displayName,
      email: data.email,
      primaryAccountId: data.primaryAccountId,
    };
  }
  const nested = data?.session;
  if (nested && typeof nested.subject === "string" && nested.subject) {
    return {
      subject: nested.subject,
      expiresAt: nested.expiresAt ?? 0,
      provider: nested.provider,
      displayName: nested.displayName,
      email: nested.email,
      primaryAccountId: nested.primaryAccountId,
    };
  }
  return null;
}

function isExplicitUnauthenticatedSession(data: unknown): boolean {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    return false;
  }
  return (
    Object.prototype.hasOwnProperty.call(data, "session") &&
    (data as { readonly session?: unknown }).session === null
  );
}

interface SessionRefreshOptions {
  /**
   * Legacy Workspace screens may request their list alongside the session.
   * The app-owned shell does not depend on that listing.
   */
  readonly includeWorkspaces?: boolean;
  /** Only the first guarded shell read waits for the existing RP health path. */
  readonly initialSharedAuthPreflight?: boolean;
  /** The signed-in Home navigation can share the active app badge refresh. */
  readonly shareHomeNotificationRead?: boolean;
}

/** The guarded shell's first session read (AuthGuard). */
export const initialSessionOptions: SessionRefreshOptions = {
  includeWorkspaces: false,
  initialSharedAuthPreflight: true,
};

interface SessionProbeResult {
  readonly session: SessionRecord | null;
  readonly workspaces?: readonly Workspace[];
  readonly notifications?: DashboardBootstrapResponse["notifications"];
}

function clearSessionProjections(): void {
  clearControlSessionProjections();
  clearNotificationFeeds();
  clearWorkspaceListCache();
  clearCapsuleListCache();
  clearInstallConfigListCache();
}

async function fetchSessionMe(
  options: SessionRefreshOptions = {},
  freshSignal?: AbortSignal,
): Promise<SessionProbeResult> {
  if (typeof fetch === "undefined") {
    throw new SessionError(
      "error",
      0,
      new Headers(),
      undefined,
      "Session transport is unavailable.",
    );
  }
  try {
    const initialHealth = options.initialSharedAuthPreflight
      ? await probeInitialSharedAuthSession(!options.includeWorkspaces && !isKnownSharedAuthRoutePresent() &&
        hasPlatformExtensionCapability(TAKOSUMI_SHARED_DASHBOARD_SESSION_CAPABILITY)
        ? fetchInitialSharedDashboardBootstrap
        : undefined)
      : undefined;
    const bootstrap = initialHealth?.bootstrap;
    if (bootstrap) {
      return { session: bootstrap.authenticated ? { subject: bootstrap.subject, expiresAt: 0 } : null };
    }
    const sharedAuthRoute = initialHealth?.route ??
      (isKnownSharedAuthRoutePresent() ? "present" : "absent");
    const shareHomeNotificationRead = options.shareHomeNotificationRead && sharedAuthRoute === "present";
    if (shareHomeNotificationRead) {
      try {
        // The badge waits for the session owner. Keep its HTTP request out of
        // the shared transport cache so a later navigation gets the current cookie.
        const dashboard = await withSessionDeadline(SESSION_READ_DEADLINE_MS, freshSignal =>
          fetchDashboardBootstrap({ includeNotifications: true, initialHealthTicket: initialHealth?.ticket, freshSignal }));
        const session = dashboard && pickResponseRecord(dashboard);
        if (session) return { session, notifications: dashboard.notifications };
      } catch (error) {
        if (error instanceof DashboardBootstrapError && error.status === 401) return { session: null };
        if (error instanceof SharedAuthSessionPreflightError ||
          (error instanceof DashboardBootstrapError && error.kind === "maintenance")) throw error;
      }
    }
    // The notification bootstrap already used the initial health ticket.
    const initialHealthTicket = shareHomeNotificationRead ? undefined : initialHealth?.ticket;
    // The health result grants nothing. Canonical bootstrap must still
    // authenticate the Cookie (and authorize any explicitly requested list).
    const data = options.includeWorkspaces
      ? await fetchDashboardWorkspaceBootstrap({
        initialHealthTicket,
      })
      : await fetchDashboardBootstrap({
        initialHealthTicket,
        freshSignal,
      });
    if (!data) {
      // A present Hosted RP never falls back to a second account-session
      // projection when canonical bootstrap denied the request.
      return { session: sharedAuthRoute === "present"
        ? null
        : await fetchAccountSessionMe(freshSignal ? { signal: freshSignal, allowMissingSession: true } : undefined) };
    }
    const session = pickResponseRecord(data);
    if (!session) {
      throw new SessionError(
        "error",
        200,
        new Headers(),
        data,
        "Dashboard bootstrap response did not contain a session.",
      );
    }
    return { session, ...(Array.isArray(data.workspaces) ? { workspaces: data.workspaces } : {}) };
  } catch (error) {
    if (error instanceof SharedAuthSessionPreflightError) {
      const details = dashboardResponseErrorDetails(
        error.body,
        error.status,
        error.statusText,
      );
      throw new SessionError(
        dashboardFailureKind(
          error.status,
          error.headers,
          error.body,
          details.code,
        ),
        error.status,
        error.headers,
        error.body,
        error.status === 0 || error.status === 200
          ? error.message
          : details.message,
        details.code,
        error,
      );
    }
    if (error instanceof DashboardBootstrapError) {
      // A non-authentication response is authoritative for this probe. Do not
      // turn a maintenance/error response into a second probe that can produce
      // a misleading empty session (or lose the original headers/body).
      throw new SessionError(
        error.kind,
        error.status,
        error.headers,
        error.body,
        error.message,
        error.code,
        error,
      );
    }
    if (error instanceof SessionError) throw error;
    throw sessionErrorFromUnknown(error);
  }
}

async function fetchAccountSessionMe(
  confirmation?: { readonly signal: AbortSignal; readonly allowMissingSession?: boolean },
  path = SESSION_ME_PATH,
): Promise<SessionRecord | null> {
  try {
    const res = await fetch(path, {
      method: "GET",
      headers: { accept: "application/json" },
      credentials: "include",
      ...(confirmation ? { signal: confirmation.signal, cache: "no-store", redirect: "error" } : {}),
    });
    // Legacy bootstrap can tolerate a missing mirror route. A sign-out
    // readback needs an affirmative answer from the session owner.
    if ((!confirmation || confirmation.allowMissingSession) && (res.status === 401 || res.status === 404)) return null;
    const body = await readResponseBody(res);
    if (!res.ok || (confirmation && res.status !== 200)) throw sessionErrorFromResponse(res, body);
    const session = pickResponseRecord(body as SessionMeResponse);
    if (!session) {
      if (isExplicitUnauthenticatedSession(body)) return null;
      throw new SessionError(
        "error",
        res.status,
        new Headers(res.headers),
        body,
        "Account session response did not contain a session.",
      );
    }
    return session;
  } catch (error) {
    if (error instanceof SessionError) throw error;
    throw sessionErrorFromUnknown(error);
  }
}

async function readResponseBody(response: Response): Promise<unknown> {
  const text = await response.text().catch(() => "");
  if (!text) return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function sessionErrorFromResponse(
  response: Response,
  body: unknown,
): SessionError {
  const details = dashboardResponseErrorDetails(
    body,
    response.status,
    response.statusText,
  );
  const headers = new Headers(response.headers);
  return new SessionError(
    dashboardFailureKind(response.status, headers, body, details.code),
    response.status,
    headers,
    body,
    details.message,
    details.code,
  );
}

function sessionErrorFromUnknown(error: unknown): SessionError {
  return new SessionError(
    "error",
    0,
    new Headers(),
    undefined,
    error instanceof Error && error.message
      ? error.message
      : "Session transport failed.",
    undefined,
    error,
  );
}

function sessionStateFromError(error: SessionError): SessionState {
  return error.kind === "maintenance"
    ? { kind: "maintenance", error }
    : { kind: "error", error };
}

/**
 * Trigger a server roundtrip to refresh the cached session. Resolves
 * with the latest known session record (or null). Subsequent calls
 * while a refresh is inflight return the same promise.
 */
export function refreshSession(
  options: SessionRefreshOptions = {},
): Promise<SessionRecord | null> {
  return inflight ?? startSessionRefresh(() => fetchSessionMe(options));
}

/** Keep the previous session until Home can verify the active cookie. */
export function suspendSessionRefreshWhileHomeIsHidden(): () => void {
  if (cachedSession) inflight = null;
  return beginControlSessionVerification();
}

/** Observe the current cookie after returning to Home, even if a read was already pending. */
export function refreshSessionAfterHomeReturn(ownerSignal?: AbortSignal): Promise<SessionRecord | null> {
  if (ownerSignal?.aborted) return Promise.resolve(cachedSession);
  if (signOutInFlight?.stillCurrent()) {
    return signOutInFlight.request.then((signedOut) => signedOut ? null : refreshSessionAfterHomeReturn(ownerSignal));
  }
  const finishVerification = beginControlSessionVerification();
  return startSessionRefresh(
    () => withSessionDeadline(SESSION_READ_DEADLINE_MS, signal => fetchSessionMe({}, ownerSignal ? AbortSignal.any([signal, ownerSignal]) : signal)),
    { finish: finishVerification, signal: ownerSignal },
  );
}

function startSessionRefresh(
  read: () => Promise<SessionProbeResult>,
  verification?: { readonly finish: () => void; readonly signal?: AbortSignal },
): Promise<SessionRecord | null> {
  const epoch = sessionEpoch;
  function replacement(): Promise<SessionRecord | null> | SessionRecord | null {
    if (epoch !== sessionEpoch) return null;
    if (inflight && inflight !== request) return inflight;
    if (cachedError) throw cachedError;
    return cachedSession;
  }
  const request = read()
    .then(({ session: s, workspaces, notifications }) => {
      verification?.finish();
      if (epoch !== sessionEpoch || inflight !== request || verification?.signal?.aborted) return replacement();
      // A refresh can observe revocation before the sign-out response arrives.
      const preserveReturn = !signOutInFlight?.stillCurrent();
      const sameSession = s && cachedSession?.subject === s.subject && cachedSession.primaryAccountId === s.primaryAccountId;
      if (verification || !sameSession) {
        clearSessionProjections();
      }
      cachedSession = s;
      cachedError = null;
      cachedAt = Date.now();
      initialized = true;
      // Prime only the new authenticated identity's projection, after clearing
      // the previous identity. Preserve the legacy combined bootstrap sharing.
      if (s && workspaces) primeWorkspaceListCache(workspaces);
      if (sameSession && Array.isArray(notifications)) primeHomeNotificationFeed(notifications);
      notify(s);
      notifyState(
        s ? { kind: "authenticated", session: s } : { kind: "unauthenticated", preserveReturn },
      );
      return s;
    })
    .catch((error) => {
      verification?.finish();
      if (epoch !== sessionEpoch || inflight !== request || verification?.signal?.aborted) return replacement();
      clearSessionProjections();
      const typed =
        error instanceof SessionError ? error : sessionErrorFromUnknown(error);
      cachedSession = null;
      cachedError = typed;
      cachedAt = Date.now();
      initialized = true;
      notifyState(sessionStateFromError(typed));
      throw typed;
    })
    .finally(() => {
      if (inflight === request) inflight = null;
    });
  inflight = request;
  return request;
}

/** Resolve the session probe into an explicit auth/maintenance state. */
export async function refreshSessionState(
  options: SessionRefreshOptions = {},
): Promise<SessionState> {
  try {
    const session = await refreshSession(options);
    return session
      ? { kind: "authenticated", session }
      : { kind: "unauthenticated" };
  } catch (error) {
    const typed =
      error instanceof SessionError ? error : sessionErrorFromUnknown(error);
    return sessionStateFromError(typed);
  }
}

function cacheIsFresh(): boolean {
  if (!initialized) return false;
  if (cachedAt === 0) return false;
  return Date.now() - cachedAt < CACHE_TTL_MS;
}

/**
 * Synchronous accessor for the cached session. Returns null until the
 * first `refreshSession()` resolves. Callers that need a guaranteed
 * up-to-date answer should `await refreshSession()` instead.
 *
 * Calling `readSession()` for the first time triggers a background
 * refresh so the next render has a value. If the cached result is
 * older than `CACHE_TTL_MS` we also kick off a background refresh
 * (but still return the cached value synchronously so the UI doesn't
 * flicker).
 */
export function readSession(
  options: SessionRefreshOptions = {},
): SessionRecord | null {
  const state = readSessionState(options);
  return state.kind === "authenticated" ? state.session : null;
}

/** Synchronous session/auth state mirror for guards and shell composition. */
export function readSessionState(
  options: SessionRefreshOptions = {},
  navigation?: { readonly returningHome: boolean },
): SessionState {
  if (!initialized && !inflight) {
    // Fire-and-forget; listeners will get notified when it resolves.
    void refreshSession(options).catch(() => undefined);
  } else if (!inflight && !cacheIsFresh()) {
    const shareHomeNotificationRead = navigation?.returningHome && isKnownSharedAuthRoutePresent() && cachedSession &&
      (cachedSession.expiresAt === 0 || cachedSession.expiresAt >= Date.now()) &&
      !signOutInFlight?.stillCurrent() && shouldShareHomeNotificationRead();
    if (shareHomeNotificationRead) {
      shareHomeNotificationRefresh(refreshSession({ ...options, shareHomeNotificationRead: true }));
    } else {
      void refreshSession(options).catch(() => undefined);
    }
  }
  if (
    cachedSession &&
    cachedSession.expiresAt > 0 &&
    cachedSession.expiresAt < Date.now()
  ) {
    clearSessionProjections();
    cachedSession = null;
  }
  // Preserve the cache-first contract while a stale authenticated session is
  // refreshed in the background. First-load probes and explicit retries still
  // expose `loading` because they have no usable session to render.
  if (cachedSession) return { kind: "authenticated", session: cachedSession };
  if (inflight || !initialized) return { kind: "loading" };
  if (cachedError) return sessionStateFromError(cachedError);
  return { kind: "unauthenticated" };
}

/**
 * `writeSession` API: with the HttpOnly cookie model the server
 * is the source of truth, so this just triggers a refresh (the cookie
 * was set by the server's Set-Cookie header before the SPA was
 * navigated here).
 */
export function writeSession(_s: SessionRecord): void {
  // Server is the source of truth; sync our cache from the cookie.
  void refreshSession().catch(() => undefined);
}

/**
 * The cached Workspace *list* is dropped (it is the previous session's
 * projection and must not be shown to whoever signs in next in this tab), but
 * the persisted current-Workspace *selection* is kept: it is validated against
 * the next session's own list by `selectAvailableWorkspaceId`, and discarding
 * it dumped returning users into an arbitrary first Workspace — usually the
 * empty auto-created personal one — which reads as "signed in as someone else".
 */
function clearLocalSession(): void {
  // A completed old probe cannot restore the just-cleared session, and a
  // later login must not share that old request.
  sessionEpoch++;
  inflight = null;
  clearSessionProjections();
  clearSharedAuthSessionPreflight();
  cachedSession = null;
  cachedError = null;
  cachedAt = Date.now();
  initialized = true;
  notify(null);
  notifyState({ kind: "unauthenticated", preserveReturn: false });
}

/** Clear an expired session and request best-effort server cleanup. */
export function clearSession(): void {
  clearLocalSession();
  if (typeof fetch !== "undefined") {
    // keepalive: the caller navigates to /sign-in right after this, which
    // would otherwise abort the revocation and leave the cookie valid
    // server-side while the user believes they signed out. Retry once.
    const revoke = () =>
      fetch(SESSION_ME_PATH, {
        method: "DELETE",
        credentials: "include",
        keepalive: true,
      });
    revoke().catch(() => revoke().catch(() => undefined));
  }
}

async function withSessionDeadline<T>(
  timeoutMs: number,
  request: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await request(controller.signal);
  } finally {
    clearTimeout(timeout);
  }
}

/** Keep asynchronous responses scoped to the session active at dispatch. */
export function currentSessionCheck(): () => boolean {
  const epoch = sessionEpoch;
  const session = cachedSession;
  return () => epoch === sessionEpoch &&
    cachedSession?.subject === session?.subject &&
    cachedSession?.primaryAccountId === session?.primaryAccountId;
}

/** Read settings for the current shared account without replacing the shell session. */
export async function readSharedAccountProfile(
  subject: string,
): Promise<Pick<SessionRecord, "displayName" | "email"> | undefined> {
  if (!isKnownSharedAuthRoutePresent() || cachedSession?.subject !== subject) return undefined;
  const stillCurrent = currentSessionCheck();
  const profile = await withSessionDeadline(10_000, (signal) =>
    fetchAccountSessionMe({ signal }, `${SESSION_ME_PATH}?include=profile`)).catch(() => null);
  if (profile?.subject !== subject || !stillCurrent()) return undefined;
  return {
    displayName: typeof profile.displayName === "string" ? profile.displayName : undefined,
    email: typeof profile.email === "string" ? profile.email : undefined,
  };
}

/** Confirm explicit sign-out before the browser leaves the authenticated view. */
export function signOutSession(): Promise<boolean> {
  if (signOutInFlight) return signOutInFlight.request;
  const stillCurrent = currentSessionCheck();
  const request = (async () => {
    let confirmed = false;
    try {
      const response = await withSessionDeadline(45_000, signal => fetch(SESSION_ME_PATH, {
        method: "DELETE",
        credentials: "include",
        keepalive: true,
        redirect: "error",
        signal,
      }));
      confirmed = response.status === 204;
    } catch {
      // A transport failure can follow a committed revocation.
    }
    if (!stillCurrent()) return false;
    if (!confirmed) {
      try {
        confirmed = (await withSessionDeadline(8_000, signal => fetchAccountSessionMe({ signal }))) === null;
      } catch {
        return false;
      }
    }
    if (!confirmed || !stillCurrent()) return false;
    clearLocalSession();
    return true;
  })().finally(() => {
    signOutInFlight = null;
  });
  signOutInFlight = { request, stillCurrent };
  return request;
}

export function onSessionChange(
  fn: (s: SessionRecord | null) => void,
): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function onSessionStateChange(
  fn: (state: SessionState) => void,
): () => void {
  stateListeners.add(fn);
  return () => stateListeners.delete(fn);
}
