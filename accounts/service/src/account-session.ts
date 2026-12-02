import { accountAuthenticationGenerationMatches, authenticationGenerationMatchesSnapshot, readOrdinaryAccountAuthenticationGeneration } from "./account-authentication-generation.ts";
import { isInterfaceOAuthRole } from "../../../contract/internal-interface-invocation-source.ts";
import type {
  TakosumiAccountsPatScope,
  TakosumiSubject,
} from "@takosjp/takosumi-accounts-contract";
import type { CapsuleUninstallRequester } from "takosumi-contract/capsules";
import { appActionAllowed, type AppAccess, type AppAccessResolver, type AppAction } from "../../../contract/app-access.ts";
import type { AccountsStore, AccountSessionRecord, PersonalAccessTokenRecord, TokenRecord } from "./store.ts";
import type { OidcClientRegistration } from "./auth-options.ts";
import type { HostedGrantAuthoritySnapshot } from "./identity-state.ts";
import { resolveOidcClient } from "./oidc-client-resolution.ts";
import { hostedGrantIsActive, hostedIssuerSessionId, hostedOpaqueId, HOSTED_SESSION_IDLE_MS, HOSTED_SESSION_ABSOLUTE_MS } from "./hosted-oidc-profile.ts";
import {
  errorJson,
  bearerChallenge,
  bearerToken,
  json,
} from "./http-helpers.ts";
// Shared PAT record predicates keep session admission aligned with PAT routes.
import {
  personalAccessTokenAppIdsAreWellFormed,
  personalAccessTokenAuthorityRecordIsWellFormed,
  personalAccessTokenIsActive,
} from "./pat-record-policy.ts";
import { sha256Text } from "./encoding.ts";
import { reportLegacyWorkspaceClaim } from "./legacy-workspace-telemetry.ts";
import {
  findActiveAccessToken,
  validateActiveAccessTokenRecord,
} from "./access-token-activity.ts";

export const TAKOSUMI_ACCOUNTS_SESSION_ME_PATH = "/api/v1/account/session/me";

export type AccountsBearerRequiredScope = TakosumiAccountsPatScope;

export type AccountsBearerSubject = {
  readonly subject: TakosumiSubject;
  /** Server-derived, value-free evidence for deadline reauthorization. */
  readonly uninstallRequester: CapsuleUninstallRequester;
  /**
   * OIDC client-local subject (`sub`) carried by an OAuth access token.
   * This is the subject an InterfaceBinding targets. It is intentionally
   * distinct from the stable Takosumi account subject used for account-plane
   * authorization.
   */
  readonly principalSubject?: string;
  readonly credential:
    "session" | "personal-access-token" | "oauth-access-token";
  readonly workspaceId?: string;
  readonly appIds?: readonly string[];
  /** Registered OAuth client of an OAuth access token; telemetry only. */
  readonly oauthClientId?: string;
};

type AccountSessionCredential = {
  readonly sessionId: string;
  readonly source: "header" | "hosted-cookie" | "legacy-cookie";
};

const legacyHostedSessionIdleMs = 12 * 60 * 60 * 1000;

function hostedSessionIdleExpiresAt(session: AccountSessionRecord, now: number): number {
  const absoluteExpiresAt = session.absoluteExpiresAt ?? now;
  // A session's immutable absolute lifetime identifies the policy at issuance.
  const idleMs = absoluteExpiresAt - session.createdAt === HOSTED_SESSION_ABSOLUTE_MS
    ? HOSTED_SESSION_IDLE_MS
    : legacyHostedSessionIdleMs;
  return Math.min(now + idleMs, absoluteExpiresAt);
}

// Restrictive service policy for this actual Request's lifetime. It carries
// no authenticated identity and leaves private Request-bound references intact.
const hostedSessionCookieRequests = new WeakSet<Request>();

function sessionCredentialMatchesPolicy(
  credential: AccountSessionCredential | null,
  session: AccountSessionRecord,
): boolean {
  return credential !== null &&
    !(session.policy === "hosted" && credential.source === "legacy-cookie");
}

export async function requireAccountSession(input: {
  request: Request;
  store: AccountsStore;
}): Promise<
  | { ok: true; subject: TakosumiSubject; sessionId: string }
  | { ok: false; response: Response }
> {
  const credential = extractAccountSessionCredential(input.request);
  const sessionId = credential?.sessionId;
  // This guard accepts sessions only, so the lexical check validates the
  // canonical format minted by this service; it does not route among
  // credential kinds. Multi-kind account/control authentication resolves
  // exact persisted records in requireAccountsBearer instead.
  if (!sessionId || !sessionId.startsWith("sess_")) {
    return { ok: false, response: bearerChallenge("invalid_session") };
  }
  const session = await input.store.findAccountSession(sessionId);
  if (session && !sessionCredentialMatchesPolicy(credential, session)) {
    return { ok: false, response: bearerChallenge("invalid_session") };
  }
  if (!session || session.expiresAt <= Date.now() || (session.policy === "hosted" && (!session.absoluteExpiresAt || session.absoluteExpiresAt <= Date.now() || !Number.isSafeInteger(session.authTime)))) {
    if (session) await input.store.deleteAccountSession(sessionId);
    return { ok: false, response: bearerChallenge("invalid_session") };
  }
  const account = await input.store.findAccount(session.subject);
  if (!account) {
    await input.store.deleteAccountSession(sessionId);
    return { ok: false, response: bearerChallenge("invalid_session") };
  }
  if (session.policy === "hosted") {
    const now = Date.now();
    if (!(await hostedSessionIsCurrent(input.store,session,now))) return {ok:false,response:bearerChallenge("invalid_session")};
    if (!input.store.touchHostedAccountSession || !(await input.store.touchHostedAccountSession(sessionId, now, hostedSessionIdleExpiresAt(session, now)))) {
      return { ok: false, response: bearerChallenge("invalid_session") };
    }
  } else if (!await ordinarySessionGenerationIsCurrent(input.store, session)) {
    return { ok: false, response: bearerChallenge("invalid_session") };
  }
  return { ok: true, subject: session.subject, sessionId };
}

/**
 * Extract the bearer session_id from a request. Accepts (in order):
 *   1. The `Authorization: Bearer ...` header (non-cookie session clients).
 *   2. The `x-takosumi-account-session` header (compat with non-cookie clients).
 *   3. The `__Host-takosumi_session` HttpOnly cookie, then the non-hosted
 *      `takosumi_session` cookie. The selected cookie name must be unique.
 *
 * Cookie sources are preferred for new browser flows because the cookie
 * is `HttpOnly` / `Secure` / `SameSite=Lax`; clients must not write
 * to `localStorage` (Agent 6 item 7). Lax is required for Takosumi Accounts
 * to act as an OIDC issuer for apps on other origins: the browser must send
 * the account session on the top-level `/oauth/authorize` navigation.
 */
export function extractAccountSessionId(request: Request): string | null {
  return extractAccountSessionCredential(request)?.sessionId ?? null;
}

function extractAccountSessionCredential(request: Request): AccountSessionCredential | null {
  const bearer = bearerToken(request.headers.get("authorization"));
  if (bearer) return { sessionId: bearer, source: "header" };
  const headerSession = request.headers.get("x-takosumi-account-session");
  if (headerSession) return { sessionId: headerSession, source: "header" };
  const credential = readSessionCookie(request.headers.get("cookie"));
  return credential?.source === "legacy-cookie" && hostedSessionCookieRequests.has(request)
    ? null
    : credential;
}

export const ACCOUNT_SESSION_COOKIE_NAME = "takosumi_session";
export const HOSTED_ACCOUNT_SESSION_COOKIE_NAME = "__Host-takosumi_session";

function readSessionCookie(header: string | null): AccountSessionCredential | null {
  if (!header) return null;
  const parts = header.split(";");
  for (const expected of [HOSTED_ACCOUNT_SESSION_COOKIE_NAME, ACCOUNT_SESSION_COOKIE_NAME]) {
    const matches = parts.filter((part) => {
      const idx = part.indexOf("=");
      return idx !== -1 && part.slice(0, idx).trim() === expected;
    });
    if (matches.length === 0) continue;
    if (matches.length !== 1) return null;
    const part = matches[0]!;
    try {
      const sessionId = decodeURIComponent(part.slice(part.indexOf("=") + 1).trim());
      return sessionId ? {
        sessionId,
        source: expected === HOSTED_ACCOUNT_SESSION_COOKIE_NAME ? "hosted-cookie" : "legacy-cookie",
      } : null;
    } catch { return null; }
  }
  return null;
}

/** Apply Hosted cookie selection without copying or mutating the actual Request. */
export function applyHostedAccountSessionCookiePolicy(request: Request): Request {
  hostedSessionCookieRequests.add(request);
  return request;
}

/**
 * Mint a fresh opaque session id (`sess_<uuid>`). Use this for every
 * successful authentication so previously-leaked session ids are useless.
 */
export function mintAccountSessionId(): string {
  return `sess_${crypto.randomUUID()}`;
}

/**
 * Rotate an account session. When a prior id is presented and still exists,
 * the store must atomically persist the new record and revoke the old id;
 * stores without that aggregate port fail closed. A stale cookie whose session
 * is no longer present (for example after a database restore or blue/green
 * cutover) is treated like no prior session, so it cannot permanently lock the
 * browser out of sign-in. Returns the new session id and expiry.
 *
 * Per Agent 6 item 8, every successful authentication (passkey complete,
 * OAuth callback) must mint a new session_id, even if the caller already
 * had a prior session.
 */
export async function rotateAccountSession(input: {
  store: AccountsStore;
  oldSessionId?: string | null;
  subject: TakosumiSubject;
  now: number;
  ttlMs: number;
  hostedPolicy?: boolean;
  authenticationTime?: number;
  freshlyAuthenticatedAt?: number;
}): Promise<{ sessionId: string; expiresAt: number; cookieExpiresAt: number }> {
  if (input.hostedPolicy && [input.authenticationTime,input.freshlyAuthenticatedAt].some((value)=>value !== undefined && (!Number.isSafeInteger(value) || value < 0 || value > Math.floor(input.now/1000)+60))) {
    throw new TypeError("hosted authentication times must be verified integer timestamps");
  }
  if (input.hostedPolicy) {
    const account = await input.store.findCanonicalAccount?.(input.subject);
    if (!account || account.subject !== input.subject || await input.store.isAccountAuthenticationFenced?.(input.subject)) throw new Error("hosted account authentication is unavailable");
  }
  const identityGeneration = input.hostedPolicy
    ? await input.store.getAccountAuthenticationGeneration?.(input.subject)
    : await readOrdinaryAccountAuthenticationGeneration(input.store, input.subject);
  const sessionId = input.hostedPolicy ? hostedOpaqueId("sess_h_") : mintAccountSessionId();
  const expiresAt = input.now + (input.hostedPolicy ? HOSTED_SESSION_IDLE_MS : input.ttlMs);
  const previous = input.oldSessionId ? await input.store.findAccountSession(input.oldSessionId) : undefined;
  let issuerSessionId: string | undefined;
  if (input.hostedPolicy) {
    issuerSessionId = await hostedIssuerSessionId(sessionId);
    if (previous?.policy === "hosted") {
      const previousAnchor = previous.issuerSessionId ?? await hostedIssuerSessionId(input.oldSessionId!);
      const previousGeneration = await input.store.getAccountAuthenticationGeneration?.(previous.subject);
      if (/^sha256:[A-Za-z0-9_-]{43}$/u.test(previousAnchor) &&
        (previous.identityGeneration ?? 0) === previousGeneration &&
        !(await input.store.isAccountAuthenticationFenced?.(previous.subject)) &&
        input.store.isHostedOidcSessionRevoked && !(await input.store.isHostedOidcSessionRevoked(previousAnchor))) {
        issuerSessionId = previousAnchor;
      }
    }
  }
  const next = {
    sessionId,
    subject: input.subject,
    createdAt: input.now,
    expiresAt,
    ...(identityGeneration ? { identityGeneration } : {}),
    ...(input.hostedPolicy ? {
      policy: "hosted" as const,
      issuerSessionId,
      identityGeneration,
      authTime: input.authenticationTime ?? Math.floor(input.now / 1000),
      ...(input.freshlyAuthenticatedAt !== undefined ? {reauthenticatedAt:input.freshlyAuthenticatedAt} : {}),
      absoluteExpiresAt: input.now + HOSTED_SESSION_ABSOLUTE_MS,
    } : {}),
  };
  if (input.oldSessionId && input.oldSessionId !== sessionId) {
    if (previous) {
      if (!input.store.replaceAccountSession) {
        throw new Error(
          "account session rotation requires atomic replaceAccountSession store support",
        );
      }
      const replaced = await input.store.replaceAccountSession(
        input.oldSessionId,
        next,
      );
      if (!replaced) {
        throw new Error(
          "account session rotation lost the durable replacement race",
        );
      }
    } else {
      await input.store.saveAccountSession(next);
    }
  } else {
    await input.store.saveAccountSession(next);
  }
  return { sessionId, expiresAt, cookieExpiresAt: next.absoluteExpiresAt ?? expiresAt };
}

export interface AccountSessionCookieOptions {
  readonly secure: boolean;
  readonly maxAgeSeconds: number;
  readonly path?: string;
  readonly hostedPolicy?: boolean;
}

export function serializeAccountSessionCookie(
  sessionId: string,
  options: AccountSessionCookieOptions,
): string {
  const hosted = options.hostedPolicy || sessionId.startsWith("sess_h_");
  if (hosted && (!options.secure || (options.path !== undefined && options.path !== "/"))) {
    throw new TypeError("hosted issuer cookies require Secure and Path=/");
  }
  return [
    `${hosted ? HOSTED_ACCOUNT_SESSION_COOKIE_NAME : ACCOUNT_SESSION_COOKIE_NAME}=${encodeURIComponent(sessionId)}`,
    `Path=${options.path ?? "/"}`,
    "HttpOnly",
    "SameSite=Lax",
    `Max-Age=${hosted ? Math.min(options.maxAgeSeconds, HOSTED_SESSION_ABSOLUTE_MS / 1000) : options.maxAgeSeconds}`,
    options.secure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");
}

export function clearAccountSessionCookie(secure: boolean, hostedPolicy = false): string {
  return [
    `${hostedPolicy ? HOSTED_ACCOUNT_SESSION_COOKIE_NAME : ACCOUNT_SESSION_COOKIE_NAME}=`,
    "Path=/",
    "HttpOnly",
    "SameSite=Lax",
    "Max-Age=0",
    secure ? "Secure" : "",
  ]
    .filter(Boolean)
    .join("; ");
}

export interface AccountSessionMeResponse {
  readonly subject?: TakosumiSubject;
  readonly createdAt?: number;
  readonly expiresAt?: number;
  readonly primaryAccountId?: string;
  readonly session?: null;
}

/**
 * GET /api/v1/account/session/me — return the session subject for the
 * cookie/bearer-presenting browser. Used by the dashboard SPA to
 * mirror the HttpOnly session cookie into its local cache without
 * exposing the raw session id to JavaScript.
 *
 * Returns 200 with `{ subject, createdAt, expiresAt, primaryAccountId? }` on
 * success. Returns 200 with `{ session: null }` when the cookie /
 * bearer is absent or no longer valid. This route is a public session
 * mirror for the browser shell; protected account/control routes still
 * return 401 through `requireAccountSession` / `requireAccountsBearer`.
 * `primaryAccountId` is omitted when the operator cannot resolve a
 * single primary owning account for this subject.
 */
export async function handleAccountSessionMeGet(input: {
  request: Request;
  store: AccountsStore;
  resolvePrimaryAccountId?: (
    subject: TakosumiSubject,
  ) => Promise<string | undefined> | string | undefined;
}): Promise<Response> {
  const session = await requireAccountSession({
    request: input.request,
    store: input.store,
  });
  if (!session.ok) {
    return json({ session: null }, 200, { "cache-control": "no-store" });
  }
  const record = await input.store.findAccountSession(session.sessionId);
  // The session existed when requireAccountSession resolved (we re-fetch only
  // to surface expiresAt without re-running the full guard).
  const expiresAt = record?.expiresAt ?? 0;
  const createdAt = record?.createdAt ?? 0;
  const primaryAccountId = input.resolvePrimaryAccountId
    ? await input.resolvePrimaryAccountId(session.subject)
    : undefined;
  const body: AccountSessionMeResponse =
    primaryAccountId !== undefined
      ? {
          subject: session.subject,
          createdAt,
          expiresAt,
          primaryAccountId,
        }
      : {
          subject: session.subject,
          createdAt,
          expiresAt,
        };
  return json(body, 200, { "cache-control": "no-store" });
}

/**
 * DELETE /api/v1/account/session/me — clear the HttpOnly session cookie
 * and revoke the server-side session record. Returns 204 on success.
 *
 * Idempotent: if no session is presented, we still emit the
 * `Max-Age=0` Set-Cookie header so the browser drops any stale cookie
 * that might still be sitting around.
 */
export async function handleAccountSessionMeDelete(input: {
  request: Request;
  store: AccountsStore;
  secureCookie: boolean;
  hostedPolicy?: boolean;
}): Promise<Response> {
  const credential = extractAccountSessionCredential(input.request);
  const sessionId = input.hostedPolicy && credential?.source === "legacy-cookie"
    ? null
    : credential?.sessionId;
  let hostedPolicy = input.hostedPolicy;
  if (sessionId && sessionId.startsWith("sess_")) {
    try {
      const session = await input.store.findAccountSession(sessionId);
      hostedPolicy ||= session?.policy === "hosted";
      // Retired records can retain a Hosted anchor. Recovery through that
      // anchor accepts only the Host cookie or an explicit header carrier.
      const carrierAllowed = session
        ? sessionCredentialMatchesPolicy(credential, session)
        : credential?.source === "hosted-cookie" || credential?.source === "header";
      if (carrierAllowed) {
        if (session?.policy === "hosted" || sessionId.startsWith("sess_h_")) {
          if (!input.store.revokeHostedOidcSessionGrants) throw new Error("hosted session revocation unavailable");
          const anchor = await resolveHostedSessionAnchor(input.store,sessionId,session);
          if (anchor) await input.store.revokeHostedOidcSessionGrants(anchor,Date.now());
        }
        await input.store.deleteAccountSession(sessionId);
      }
    } catch {
      return errorJson(
        "session_revocation_unavailable",
        "The session could not be revoked. Try again.",
        503,
        input.request,
        { "cache-control": "no-store" },
      );
    }
  }
  const cookie = clearAccountSessionCookie(input.secureCookie, hostedPolicy || sessionId?.startsWith("sess_h_"));
  return new Response(null, {
    status: 204,
    headers: {
      "set-cookie": cookie,
      "cache-control": "no-store",
    },
  });
}

interface AccountsBearerInput {
  request: Request;
  store: AccountsStore;
  scope: AccountsBearerRequiredScope;
  readonly assertActive?: () => void;
  /** Shared staging Control accepts an explicit PAT as its only bearer kind. */
  readonly personalAccessTokenOnly?: true;
  /**
   * True when the same request already authenticated this credential and this
   * call only re-checks it; the Workspace-binding telemetry is then not
   * written a second time.
   */
  readonly recheck?: boolean;
}

type AccountsBearerDecision =
  | { ok: true; auth: AccountsBearerSubject }
  | { ok: false; response: Response };

export async function requireAccountsBearer(input: AccountsBearerInput): Promise<AccountsBearerDecision> {
  const assertActive = input.assertActive;
  assertActive?.();
  if (input.personalAccessTokenOnly) return await requireSharedAccountsPat(input);
  // Non-session credentials arrive in the Authorization header. Sessions may
  // also arrive in that header, the explicit session header, or the HttpOnly
  // cookie. An explicit header always wins over a cookie so a stale browser
  // session cannot override the caller's selected credential.
  const headerToken =
    bearerToken(input.request.headers.get("authorization")) ??
    input.request.headers.get("x-takosumi-account-session");
  const credential: AccountSessionCredential | null = headerToken != null
    ? { sessionId: headerToken, source: "header" }
    : extractAccountSessionCredential(input.request);
  const token = credential?.sessionId;
  if (!token) {
    return { ok: false, response: bearerChallenge("invalid_token") };
  }

  // Token prefixes are generation/display formatting only. Resolve the same
  // opaque value against every credential store so authorization follows the
  // authenticated persisted record rather than caller-controlled spelling.
  // Durable stores may coalesce the exact lookups into one bounded statement;
  // the service still evaluates every candidate and rejects collisions.
  const now = Date.now();
  const resolved = input.store.resolveAccountsBearerCandidates
    ? await input.store.resolveAccountsBearerCandidates(token)
    : undefined;
  assertActive?.();
  const bearerCandidates = resolved
    ? ([
        resolved.session,
        await validateActiveAccessTokenRecord({
          store: input.store,
          token,
          record: resolved.accessToken,
          authenticationGeneration: resolved.accessAuthenticationGeneration,
          now,
          ...(assertActive ? { assertActive } : {}),
        }),
        resolved.personalAccessToken,
      ] as const)
    : await Promise.all([
        input.store.findAccountSession(token),
        findActiveAccessToken({ store: input.store, token, now, ...(assertActive ? { assertActive } : {}) }),
        input.store.findPersonalAccessToken(token),
      ]);
  assertActive?.();
  const [sessionRecord, accessRecord, personalAccessTokenRecord] =
    bearerCandidates;
  if (sessionRecord && !sessionCredentialMatchesPolicy(credential, sessionRecord)) {
    return { ok: false, response: bearerChallenge("invalid_token") };
  }

  let sessionSubject: TakosumiSubject | undefined;
  if (sessionRecord) {
    if (sessionRecord.expiresAt <= now || (sessionRecord.policy === "hosted" && (!sessionRecord.absoluteExpiresAt || sessionRecord.absoluteExpiresAt <= now || !Number.isSafeInteger(sessionRecord.authTime)))) {
      assertActive?.();
      await input.store.deleteAccountSession(token);
      assertActive?.();
    } else {
      const account = resolved
        ? resolved.sessionAccount
        : await input.store.findAccount(sessionRecord.subject);
      assertActive?.();
      let current = Boolean(account) && sessionRecord.policy !== "hosted" &&
        (resolved?.sessionAuthenticationGeneration === undefined
          ? await ordinarySessionGenerationIsCurrent(input.store, sessionRecord)
          : authenticationGenerationMatchesSnapshot(resolved.sessionAuthenticationGeneration, sessionRecord.identityGeneration));
      assertActive?.();
      if (account && sessionRecord.policy === "hosted" &&
        await hostedSessionIsCurrent(input.store, sessionRecord, now, assertActive)) {
        assertActive?.();
        if (input.store.touchHostedAccountSession) {
          current = await input.store.touchHostedAccountSession(token, now, hostedSessionIdleExpiresAt(sessionRecord, now));
          assertActive?.();
        }
      }
      if (current) {
        sessionSubject = sessionRecord.subject;
      } else if (!account || sessionRecord.policy === "hosted") {
        assertActive?.();
        await input.store.deleteAccountSession(token);
        assertActive?.();
      }
    }
  }

  const interfaceOAuth = isInterfaceOAuthRole(accessRecord?.role) || accessRecord?.oidcProfile === "shared-account";
  const oauthAccessTokenCandidate =
    accessRecord?.takosumiSubject && !interfaceOAuth
      ? {
          record: accessRecord,
          takosumiSubject: accessRecord.takosumiSubject,
        }
      : undefined;
  const activePersonalAccessTokenRecord =
    personalAccessTokenRecord &&
    personalAccessTokenIsActive(personalAccessTokenRecord, now)
    && personalAccessTokenAppIdsAreWellFormed(personalAccessTokenRecord.appIds)
      ? personalAccessTokenRecord
      : undefined;
  const candidateCount =
    Number(sessionSubject !== undefined) +
    Number(oauthAccessTokenCandidate !== undefined) +
    Number(activePersonalAccessTokenRecord !== undefined);

  // Interface OAuth is audience-bound invocation authority, never an
  // account/control-plane credential. Any cross-store collision is likewise
  // rejected rather than choosing an order-dependent principal.
  if (interfaceOAuth || candidateCount !== 1) {
    return { ok: false, response: bearerChallenge("invalid_token") };
  }

  if (sessionSubject) {
    return {
      ok: true,
      auth: {
        subject: sessionSubject,
        uninstallRequester: { subject: sessionSubject },
        credential: "session",
      },
    };
  }

  if (oauthAccessTokenCandidate) {
    const { record, takosumiSubject } = oauthAccessTokenCandidate;
    if (!oauthAccessTokenHasScope(record.scope, input.scope)) {
      return {
        ok: false,
        response: errorJson(
          "insufficient_scope",
          "insufficient scope",
          403,
          undefined,
          {
            "www-authenticate": `Bearer error="insufficient_scope", scope="${oauthScopeForRequiredAccess(input.scope)}"`,
          },
        ),
      };
    }
    const tokenHash = await sha256Text(token);
    assertActive?.();
    return {
      ok: true,
      auth: {
        subject: takosumiSubject,
        uninstallRequester: {
          subject: takosumiSubject,
          grant: {
            kind: "oauth-access-token",
            tokenHash,
          },
        },
        principalSubject: record.subject,
        credential: "oauth-access-token",
        oauthClientId: record.clientId,
        // A Capsule OIDC token is for that installed app, even when its user
        // has no Workspace membership and the live grant omits workspaceId.
        ...(record.capsuleId !== undefined ? { appIds: [record.capsuleId] } : {}),
        ...(record.workspaceId ? { workspaceId: record.workspaceId } : {}),
      },
    };
  }

  // candidateCount === 1 guarantees this record exists after the two branches
  // above. Keep the guard explicit so future candidate kinds remain fail-closed.
  if (!activePersonalAccessTokenRecord) {
    return { ok: false, response: bearerChallenge("invalid_token") };
  }
  return await authorizePersonalAccessToken(input, activePersonalAccessTokenRecord, now);
}

async function requireSharedAccountsPat(input: AccountsBearerInput): Promise<AccountsBearerDecision> {
  const { request, store, assertActive } = input;
  const token = request.headers.get("authorization")?.match(/^Bearer ([^\s,]+)$/iu)?.[1];
  if (!token || request.headers.has("cookie") || request.headers.has("x-takosumi-account-session")) {
    return { ok: false, response: bearerChallenge("invalid_token") };
  }
  if (!store.resolveAccountsBearerCandidates ||
    !store.findCanonicalAccount || !store.isAccountAuthenticationFenced) {
    return sharedAccountsPatUnavailable();
  }
  try {
    const now = Date.now();
    const candidates = await store.resolveAccountsBearerCandidates(token);
    assertActive?.();
    const record = candidates.personalAccessToken;
    if (candidates.session || candidates.accessToken || !record ||
      !personalAccessTokenAuthorityRecordIsWellFormed(record) ||
      !personalAccessTokenIsActive(record, now)) {
      return { ok: false, response: bearerChallenge("invalid_token") };
    }
    const [account, fenced] = await Promise.all([
      store.findCanonicalAccount(record.subject),
      store.isAccountAuthenticationFenced(record.subject),
    ]);
    assertActive?.();
    if (account?.subject !== record.subject || fenced !== false ||
      !personalAccessTokenIsActive(record, Date.now())) {
      return { ok: false, response: bearerChallenge("invalid_token") };
    }
    return await authorizePersonalAccessToken(input, record, now);
  } catch {
    assertActive?.();
    return sharedAccountsPatUnavailable();
  }
}

function sharedAccountsPatUnavailable(): AccountsBearerDecision {
  return { ok: false, response: errorJson("authentication_unavailable", "Authentication is unavailable.", 503) };
}

async function authorizePersonalAccessToken(
  input: AccountsBearerInput,
  record: PersonalAccessTokenRecord,
  now: number,
): Promise<AccountsBearerDecision> {
  const assertActive = input.assertActive;
  if (!personalAccessTokenHasScope(record.scopes, input.scope)) {
    return {
      ok: false,
      response: errorJson(
        "insufficient_scope",
        "insufficient scope",
        403,
        undefined,
        {
          "www-authenticate": `Bearer error="insufficient_scope", scope="${input.scope}"`,
        },
      ),
    };
  }
  assertActive?.();
  await input.store.recordPersonalAccessTokenUsed(
    record.tokenId,
    now,
  );
  assertActive?.();
  if (
    !input.recheck &&
    record.workspaceId &&
    record.appIds === undefined
  ) {
    // TASK-0118 Phase 9: a PAT bound only to a Workspace fences every route it
    // calls by that Workspace, successor routes included, and stage 9.4
    // refuses it. Count each use, whatever route it reaches.
    reportLegacyWorkspaceClaim({
      surface: "personal_access_bearer",
      capsuleBound: false,
      appRole: false,
      memberships: false,
    });
  }
  return {
    ok: true,
    auth: {
      subject: record.subject,
      uninstallRequester: {
        subject: record.subject,
        grant: {
          kind: "personal-access-token",
          tokenId: record.tokenId,
        },
      },
      credential: "personal-access-token",
      ...(record.workspaceId
        ? { workspaceId: record.workspaceId }
        : {}),
      ...(record.appIds !== undefined
        ? { appIds: record.appIds }
        : {}),
    },
  };
}

function oauthScopeForRequiredAccess(
  required: AccountsBearerRequiredScope,
): string {
  if (
    required === "resources:read" ||
    required === "ai.models.read" ||
    required === "ai.chat" ||
    required === "ai.embeddings"
  ) {
    return required;
  }
  return required === "read" ? "capsules:read" : "capsules:write";
}

export function oauthAccessTokenHasScope(
  scope: string,
  required: AccountsBearerRequiredScope,
): boolean {
  if (required === "admin") return false;
  const scopes = new Set(scope.split(/\s+/u).filter(Boolean));
  if (
    required === "resources:read" ||
    required === "ai.models.read" ||
    required === "ai.chat" ||
    required === "ai.embeddings"
  ) {
    return scopes.has(required);
  }
  if (scopes.has("capsules:write")) return true;
  return required === "read" && scopes.has("capsules:read");
}

/**
 * True when a credential may act on `workspaceId`. Workspace-unrestricted
 * credentials (browser sessions, account-wide PATs) pass; a restricted one
 * passes only for its own Workspace. This is a fence, not an authorization —
 * membership is still checked separately.
 */
export function bearerWorkspaceAllows(
  auth: Pick<AccountsBearerSubject, "workspaceId">,
  workspaceId: string,
): boolean {
  return !auth.workspaceId || auth.workspaceId === workspaceId;
}

/** PAT app fence only. Callers must also resolve live AppAccess and action role. */
export function bearerAppAllows(
  auth: Pick<AccountsBearerSubject, "appIds">,
  capsuleId: string,
): boolean {
  return auth.appIds === undefined ||
    (personalAccessTokenAppIdsAreWellFormed(auth.appIds) && auth.appIds.includes(capsuleId));
}

/** Re-evaluate every app request against the token fence and live role. */
export async function resolveBearerAppAccess(input: {
  auth: Pick<AccountsBearerSubject, "subject" | "workspaceId" | "appIds">;
  capsuleId: string;
  action: AppAction;
  resolver: AppAccessResolver | undefined;
  /** Required whenever a legacy Workspace-bound credential is presented. */
  capsuleWorkspaceId?: string;
}): Promise<AppAccess | undefined> {
  if (!bearerAppAllows(input.auth, input.capsuleId) ||
    (input.auth.workspaceId !== undefined &&
      input.auth.workspaceId !== input.capsuleWorkspaceId)) return undefined;
  const access = await input.resolver?.resolveAppAccess(input.auth.subject, input.capsuleId);
  return access?.capsuleId === input.capsuleId &&
    (access.role === "owner" || access.role === "member") &&
    appActionAllowed(access.role, input.action)
    ? access
    : undefined;
}

export function personalAccessTokenHasScope(
  scopes: readonly TakosumiAccountsPatScope[],
  required: AccountsBearerRequiredScope,
): boolean {
  if (scopes.includes("admin")) return true;
  if (required === "admin") return false;
  return scopes.includes(required);
}

export async function handleHostedGlobalLogout(input: {
  request: Request;
  store: AccountsStore;
  issuer: string;
}): Promise<Response> {
  if (input.request.headers.get("origin") !== new URL(input.issuer).origin) {
    return errorJson("csrf_failed", "Origin must exactly match the Accounts issuer.", 403, input.request);
  }
  const credential = extractAccountSessionCredential(input.request);
  const sessionId = credential?.source === "legacy-cookie" ? null : credential?.sessionId;
  if (sessionId && sessionId.startsWith("sess_h_")) {
    if (!input.store.revokeHostedOidcSessionGrants) return errorJson("session_revocation_unavailable", "Session revocation unavailable.", 503, input.request);
    const anchor = await resolveHostedSessionAnchor(input.store,sessionId);
    if (anchor) await input.store.revokeHostedOidcSessionGrants(anchor, Date.now());
    await input.store.deleteAccountSession(sessionId);
  }
  return new Response(null, { status: 204, headers: {
    "set-cookie": clearAccountSessionCookie(true, true), "cache-control": "no-store",
  } });
}

async function ordinarySessionGenerationIsCurrent(store: AccountsStore, session: AccountSessionRecord): Promise<boolean> {
  return accountAuthenticationGenerationMatches(store, session.subject, session.identityGeneration);
}

async function hostedSessionIsCurrent(store: AccountsStore, session: AccountSessionRecord, now: number, assertActive?: () => void): Promise<boolean> {
  assertActive?.();
  if (!store.getAccountAuthenticationGeneration || !store.findCanonicalAccount || !store.isAccountAuthenticationFenced ||
    !Number.isSafeInteger(session.authTime) || session.authTime! < 0 || session.authTime! > Math.floor(now/1000)+60 ||
    !session.absoluteExpiresAt || session.absoluteExpiresAt > session.createdAt+HOSTED_SESSION_ABSOLUTE_MS || session.expiresAt > session.absoluteExpiresAt) return false;
  const generation = await store.getAccountAuthenticationGeneration(session.subject);
  assertActive?.();
  if ((session.identityGeneration ?? 0) !== generation) return false;
  const fenced = await store.isAccountAuthenticationFenced(session.subject);
  assertActive?.();
  if (fenced) return false;
  const issuerSessionId = session.issuerSessionId ?? await hostedIssuerSessionId(session.sessionId);
  assertActive?.();
  if (!/^sha256:[A-Za-z0-9_-]{43}$/u.test(issuerSessionId) || !store.isHostedOidcSessionRevoked) return false;
  const revoked = await store.isHostedOidcSessionRevoked(issuerSessionId);
  assertActive?.();
  if (revoked) return false;
  const account = await store.findCanonicalAccount(session.subject);
  assertActive?.();
  return account?.subject === session.subject;
}

async function resolveHostedSessionAnchor(store: AccountsStore, sessionId: string, session?: AccountSessionRecord): Promise<string | undefined> {
  const current = session ?? await store.findAccountSession(sessionId);
  const anchor = current?.issuerSessionId ?? await store.findHostedAccountSessionAnchor?.(sessionId) ??
    (current?.policy === "hosted" ? await hostedIssuerSessionId(sessionId) : undefined);
  // Unknown cookies must not mint arbitrary durable revocation records.
  if (anchor !== undefined && !/^sha256:[A-Za-z0-9_-]{43}$/u.test(anchor)) throw new Error("hosted session anchor is invalid");
  return anchor;
}

/**
 * Constructed only by the trusted RP gateway after its local session and
 * issuer grant verification. The callback checks the same authenticated grant
 * again after awaited owner handshakes. No public route deserializes this
 * context, accepts a subject header, or forwards an issuer browser cookie.
 */
export interface SharedHostedSessionContext {
  readonly kind: "shared-hosted-session";
  readonly canonicalAccountId: TakosumiSubject;
  readonly activeWorkspaceId?: string;
  readonly assertCurrentGrant: () => Promise<boolean>;
}

// Only this issuer's original request context carries the reader. Results are
// never retained, and a directory backed by another store cannot use it.
const sharedGrantSubjectReaders = new WeakMap<SharedHostedSessionContext, {
  readonly store: AccountsStore;
  readonly readCurrentCanonicalSubject: () => Promise<TakosumiSubject | undefined>;
}>();

export function sharedGrantSubjectReader(session: SharedHostedSessionContext, store: AccountsStore) {
  const reader = sharedGrantSubjectReaders.get(session);
  return reader?.store === store ? reader.readCurrentCanonicalSubject : undefined;
}

/** Dedicated shared directory grant: never an account/control bearer promotion. */
export async function resolveSharedAccountGrantSession(input: {
  issuer?: string;
  request: Request;
  store: AccountsStore;
  /** The same base store when `store` is wrapped by the Accounts handler. */
  canonicalSubjectStore?: AccountsStore;
  clients: ReadonlyMap<string, OidcClientRegistration>;
  /** Receives the grant's registered OAuth client (telemetry only). */
  observeClientId?: (clientId: string) => void;
}): Promise<{ok:true;session:SharedHostedSessionContext}|{ok:false;response:Response}> {
  const token = bearerToken(input.request.headers.get("authorization"));
  if (!token) return {ok:false,response:bearerChallenge("invalid_token")};
  const candidateFromRecord = async (store: AccountsStore, record: TokenRecord | undefined) => {
    if (!record || record.oidcProfile !== "shared-account") return undefined;
    const configured = input.clients.get(record.clientId);
    // Both consumers immediately validate the grant. On a snapshot-capable
    // store that check already reads current client revocation together with
    // the grant, issuer session, and account generation. Keep normal client
    // resolution for disabled registrations and stores with separate reads.
    const client = store.findHostedGrantAuthority && store.isHostedOidcClientRevoked &&
        configured?.profile === "shared-account" && configured.enabled === true
      ? configured
      : await resolveOidcClient({clientId:record.clientId,clients:input.clients,store});
    return client?.profile === "shared-account" ? {store,client,record,issuer:input.issuer} : undefined;
  };
  const loadCandidate = async (store: AccountsStore) =>
    await candidateFromRecord(store, await findActiveAccessToken({store,token}));
  const load = async () => {
    const candidate = await loadCandidate(input.store);
    return candidate && await hostedGrantIsActive(candidate) ? candidate.record : undefined;
  };
  const record = await load();
  if (!record?.takosumiSubject) return {ok:false,response:bearerChallenge("invalid_token")};
  input.observeClientId?.(record.clientId);
  const session: SharedHostedSessionContext = {
    kind: "shared-hosted-session", canonicalAccountId: record.takosumiSubject,
    assertCurrentGrant: async () => {
      const current = await load();
      return current?.subject === record.subject && current.sid === record.sid;
    },
  };
  const canonicalSubjectStore = input.canonicalSubjectStore ?? input.store;
  if (canonicalSubjectStore.findHostedGrantAuthority && record.sid && record.issuerSessionId) {
    const grantKey = {
      sid: record.sid, subject: record.takosumiSubject,
      issuerSessionId: record.issuerSessionId, clientId: record.clientId,
    };
    sharedGrantSubjectReaders.set(session, {
      store: canonicalSubjectStore,
      async readCurrentCanonicalSubject() {
        let authoritySnapshot: HostedGrantAuthoritySnapshot | null | undefined;
        let candidate: Awaited<ReturnType<typeof loadCandidate>>;
        if (canonicalSubjectStore.findHostedGrantAuthorityWithAccessToken) {
          const snapshot = await canonicalSubjectStore.findHostedGrantAuthorityWithAccessToken(grantKey, token);
          if (!snapshot) return undefined;
          authoritySnapshot = snapshot.authority ?? null;
          const active = await validateActiveAccessTokenRecord({ store: canonicalSubjectStore, token, record: snapshot.record });
          candidate = await candidateFromRecord(canonicalSubjectStore, active);
        } else {
          candidate = await loadCandidate(canonicalSubjectStore);
        }
        if (!candidate || !canonicalSubjectStore.findHostedGrantAuthority ||
          candidate.record.subject !== grantKey.subject ||
          candidate.record.takosumiSubject !== grantKey.subject ||
          candidate.record.sid !== grantKey.sid ||
          candidate.record.clientId !== grantKey.clientId ||
          candidate.record.issuer !== record.issuer ||
          candidate.record.issuerSessionId !== grantKey.issuerSessionId) return undefined;
        // The snapshot includes the exact canonical account and merge fence.
        return await hostedGrantIsActive({ ...candidate, authoritySnapshot }) ? grantKey.subject : undefined;
      },
    });
  }
  return {ok:true,session};
}
