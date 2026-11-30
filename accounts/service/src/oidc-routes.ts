import { isInterfaceOAuthRole } from "../../../contract/internal-interface-invocation-source.ts";
import { InterfaceServiceError } from "../../../core/domains/interfaces/service.ts";
import {
  TAKOSUMI_ACCOUNTS_CAPSULE_OAUTH_SCOPES,
  type TakosumiSubject,
} from "@takosjp/takosumi-accounts-contract";
import type {
  AccountsStore,
  AuthorizationCodeRecord,
  OidcClientAuthMethod,
  TakosumiAccountRecord,
  TokenRecord,
} from "./store.ts";
import { derivePairwiseSubject } from "./subject.ts";
import {
  base64UrlEncodeBytes,
  constantTimeEqual,
  sha256Text,
} from "./encoding.ts";
import {
  bearerChallenge,
  bearerToken,
  json,
  readFormUrlEncoded,
  takosumiSubjectValue,
  withOAuthNoStoreHeaders,
} from "./http-helpers.ts";
import {
  personalAccessTokenIntrospectionBody,
  personalAccessTokenIsActive,
} from "./pat-routes.ts";
import type {
  OidcAuthorizationCodeFlow,
  OidcClientRegistration,
} from "./auth-options.ts";
import { readEnvVar } from "./read-env.ts";
import type { SharedHostedSessionContext } from "./shared-account-workspace.ts";
import { authLanguage, authPage, authSignInTitle, escapeAuthHtml, stagingSignInProduct } from "./auth-page.ts";
import { requireAccountSession } from "./account-session.ts";
import { accountAuthenticationGenerationMatches } from "./account-authentication-generation.ts";
import { HOSTED_CODE_TTL_MS, HOSTED_TOKEN_TTL_SECONDS, HOSTED_REFRESH_IDLE_MS, HOSTED_REFRESH_ABSOLUTE_MS, HOSTED_OIDC_SCOPES, hostedGrantIsActive, hostedIssuerSessionId, hostedOpaqueId } from "./hosted-oidc-profile.ts";
import { findActiveAccessToken, validateActiveAccessTokenRecord } from "./access-token-activity.ts";
import type { HostedGrantAuthoritySnapshot } from "./identity-state.ts";
import type { InterfaceOAuthActivityValidator } from "./access-token-activity.ts";
import type {
  ControlPlaneOperations,
  ControlWorkspaceRole,
} from "./control-operations.ts";
import type { AppRole } from "../../../contract/app-access.ts";

import { measureRequestPhaseOperation, type RequestPhaseObserver } from "./request-phase-diagnostics.ts";
import {
  reportLegacyWorkspaceClaim,
  type LegacyWorkspaceClaimSurface,
} from "./legacy-workspace-telemetry.ts";

type ResolveControlPlaneOperations = () => Promise<
  ControlPlaneOperations | undefined
>;

async function operationsForLiveGrant(input: {
  readonly operations: ControlPlaneOperations | undefined;
  readonly resolveOperations: ResolveControlPlaneOperations | undefined;
  readonly required: boolean;
}): Promise<ControlPlaneOperations | undefined> {
  if (!input.required || input.operations) return input.operations;
  return await input.resolveOperations?.();
}
import {
  validateOidcLiveGrant,
  type OidcLiveGrantFailureReason,
} from "./oidc-live-grant.ts";
import {
  accountMatchesLoginAllowlist,
  credentialLoginNotAllowedResponse,
  type LoginEmailAllowlist,
} from "./login-email-allowlist.ts";

// OIDC token / code lifetimes. These have safe production defaults and are
// operator-configurable via env (mirroring how passkey/session TTLs are
// configurable). Values are read once at module load. On Cloudflare Workers
// process env is not visible, so the defaults apply there unless the env is
// surfaced into the process; this only ever shortens or lengthens lifetimes,
// never disables a security check.
function readTtlMsEnv(name: string, fallbackMs: number): number {
  const raw = readEnvVar(name);
  if (raw === undefined) return fallbackMs;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed <= 0) return fallbackMs;
  return Math.floor(parsed);
}

/** Authorization-code lifetime (default 5 minutes). */
const AUTHORIZATION_CODE_TTL_MS = readTtlMsEnv(
  "TAKOSUMI_ACCOUNTS_AUTH_CODE_TTL_MS",
  5 * 60 * 1000,
);
/** Access-token lifetime in seconds (default 5 minutes). */
const ACCESS_TOKEN_TTL_SECONDS = Math.max(
  1,
  Math.floor(
    readTtlMsEnv("TAKOSUMI_ACCOUNTS_ACCESS_TOKEN_TTL_MS", 5 * 60 * 1000) / 1000,
  ),
);
/** Refresh-token lifetime (default 30 days). Deduplicated single source. */
const REFRESH_TOKEN_TTL_MS = readTtlMsEnv(
  "TAKOSUMI_ACCOUNTS_REFRESH_TOKEN_TTL_MS",
  30 * 24 * 60 * 60 * 1000,
);

async function observeSlowOidcRefreshStage<T>(
  stage: string,
  operation: () => T | Promise<T>,
): Promise<T> {
  const timer = setTimeout(() => {
    console.warn(
      JSON.stringify({
        event: "oidc_refresh_stage_slow",
        stage,
        thresholdMs: 2_000,
      }),
    );
  }, 2_000);
  try {
    return await operation();
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Generate an opaque access token. 32 bytes of entropy, prefixed `takat_`.
 * The previous `dev-${randomUUID()}` prefix was misleading: it shipped in
 * production Authorization headers / logs / introspection responses and read
 * like a dev placeholder, plus UUIDv4 has less entropy than 32 random bytes.
 */
function generateAccessToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `takat_${base64UrlEncodeBytes(bytes)}`;
}

/** Generate an opaque refresh token. 32 bytes of entropy, prefixed `takrt_`. */
function generateRefreshToken(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  return `takrt_${base64UrlEncodeBytes(bytes)}`;
}

// F30 fix: refresh-token rotation chains and authorization-code reuse
// cascades are now persisted in the `AccountsStore` (see migration
// 019_refresh_chain.sql). Each operator replica therefore observes the
// same chain state, and the state survives restarts. The previous
// in-process Maps/Sets lived in this file as a best-effort approximation;
// they have been replaced by store calls. Reuse detection is fully
// store-backed: `isAuthorizationCodeConsumed` + `consumeAuthorizationCode`
// (single-shot delete) cover replay across replicas, so there is no
// remaining in-process reuse state to keep here.

type ResolvedOidcClient = {
  profile?: "shared-account";
  enabled?: boolean;
  clientId: string;
  capsuleId?: string;
  namespacePath?: string;
  issuerUrl?: string;
  redirectUris: readonly string[];
  allowedScopes?: readonly string[];
  subjectMode?: "pairwise";
  tokenEndpointAuthMethod: OidcClientAuthMethod;
  clientSecret?: string;
  clientSecretHash?: string;
  consent?: "always";
  displayName?: string;
};

async function resolveOidcClient(input: {
  clientId: string;
  clients: ReadonlyMap<string, OidcClientRegistration>;
  store: AccountsStore;
}): Promise<ResolvedOidcClient | undefined> {
  const staticClient = input.clients.get(input.clientId);
  if (staticClient) {
    if (staticClient.profile === "shared-account") {
      if (staticClient.enabled !== true) {
        await input.store.revokeHostedOidcClientGrants?.(staticClient.clientId,Date.now());
        return undefined;
      }
      if (!input.store.isHostedOidcClientRevoked || await input.store.isHostedOidcClientRevoked(staticClient.clientId)) return undefined;
    }
    return {
      clientId: staticClient.clientId,
      profile: staticClient.profile,
      enabled: staticClient.enabled,
      clientSecretHash: staticClient.clientSecretHash,
      redirectUris: staticClient.redirectUris,
      allowedScopes: staticClient.allowedScopes,
      tokenEndpointAuthMethod:
        staticClient.tokenEndpointAuthMethod ??
        (staticClient.clientSecret ? "client_secret_post" : "none"),
      clientSecret: staticClient.clientSecret,
      ...(staticClient.consent === "always"
        ? {
            consent: "always" as const,
            displayName: staticClient.displayName ?? staticClient.clientId,
          }
        : {}),
    };
  }
  const dynamicClient = await input.store.findOidcClient(input.clientId);
  if (!dynamicClient) return undefined;
  return {
    clientId: dynamicClient.clientId,
    capsuleId: dynamicClient.capsuleId,
    namespacePath: dynamicClient.namespacePath,
    issuerUrl: dynamicClient.issuerUrl,
    redirectUris: dynamicClient.redirectUris,
    allowedScopes: dynamicClient.allowedScopes,
    subjectMode: dynamicClient.subjectMode,
    tokenEndpointAuthMethod: dynamicClient.tokenEndpointAuthMethod,
    clientSecretHash: dynamicClient.clientSecretHash,
  };
}

function oidcTokenClientCredentials(
  request: Request,
  params: URLSearchParams,
): { clientId?: string; secret?: string; method: "basic" | "post" | "conflicting" } {
  const basic = basicClientCredentials(request.headers.get("authorization"));
  if (basic) return {...basic, method: params.has("client_secret") ? "conflicting" : "basic"};
  return {
    method: "post",
    clientId: params.get("client_id") ?? undefined,
    secret: params.get("client_secret") ?? undefined,
  };
}

type OidcTokenDenialStage =
  | "authorization_code_missing"
  | "authorization_code_reused"
  | "authorization_code_unknown_or_expired"
  | "authentication_generation_changed"
  | "client_id_mismatch"
  | "client_registration_missing"
  | "client_authentication_failed"
  | "redirect_uri_mismatch"
  | "pkce_verification_failed"
  | `live_grant_${OidcLiveGrantFailureReason}`;

function oidcTokenDenial(
  stage: OidcTokenDenialStage,
  error: "invalid_client" | "invalid_grant",
  status: 400 | 401 = 400,
): Response {
  // OAuth responses deliberately stay coarse so callers cannot probe code or
  // client validity. The server log contains only a closed reason label: no
  // code, client id, redirect URI, subject, or credential is emitted.
  console.warn(JSON.stringify({ event: "oidc_token_denied", stage }));
  return json({ error }, status);
}

function basicClientCredentials(
  authorization: string | null,
): { clientId: string; secret: string } | undefined {
  if (!authorization?.startsWith("Basic ")) return undefined;
  try {
    const decoded = atob(authorization.slice("Basic ".length).trim());
    const separator = decoded.indexOf(":");
    if (separator <= 0) return undefined;
    return {
      clientId: decodeURIComponent(decoded.slice(0, separator)),
      secret: decodeURIComponent(decoded.slice(separator + 1)),
    };
  } catch {
    return undefined;
  }
}

async function validateOidcClientSecret(
  client: ResolvedOidcClient,
  secret: string | undefined,
  method?: "basic" | "post" | "conflicting",
): Promise<boolean> {
  if (client.profile === "shared-account" && (client.enabled !== true || method !== "basic")) return false;
  if (client.tokenEndpointAuthMethod === "none") return true;
  if (!secret) return false;
  if (client.clientSecret !== undefined) {
    return constantTimeEqual(secret, client.clientSecret);
  }
  if (!client.clientSecretHash) return false;
  const candidateHash = await sha256Text(`takosumi-oidc-client:${secret}`);
  return constantTimeEqual(candidateHash, client.clientSecretHash);
}

async function authenticateOidcClient(input: {
  clientId: string | undefined;
  secret: string | undefined;
  method?: "basic" | "post" | "conflicting";
  clients: ReadonlyMap<string, OidcClientRegistration>;
  store: AccountsStore;
  /** Introspection is confidential-client only; revocation also permits public clients. */
  requireConfidential: boolean;
}): Promise<
  | { ok: true; client: ResolvedOidcClient }
  | { ok: false; error: "invalid_client"; status: 401 }
> {
  if (!input.clientId) {
    return { ok: false, error: "invalid_client", status: 401 };
  }
  const client = await resolveOidcClient({
    clientId: input.clientId,
    clients: input.clients,
    store: input.store,
  });
  if (!client) {
    return { ok: false, error: "invalid_client", status: 401 };
  }
  if (input.requireConfidential && client.tokenEndpointAuthMethod === "none") {
    return { ok: false, error: "invalid_client", status: 401 };
  }
  if (!(await validateOidcClientSecret(client, input.secret, input.method))) {
    return { ok: false, error: "invalid_client", status: 401 };
  }
  return { ok: true, client };
}

async function resolveOidcAuthorizationSubject(input: {
  client: ResolvedOidcClient | undefined;
  flow: OidcAuthorizationCodeFlow;
  sessionSubject: TakosumiSubject;
  scope: string;
  requestedWorkspaceId?: string;
  store: AccountsStore;
  operations?: ControlPlaneOperations;
}): Promise<
  | {
      ok: true;
      record: {
        subject: string;
        takosumiSubject?: TakosumiSubject;
        capsuleId?: string;
        workspaceId?: string;
        role?: string;
      };
    }
  | { ok: false; status: number; error: string; errorDescription: string }
> {
  if (!input.client) {
    return {
      ok: false,
      status: 400,
      error: "unauthorized_client",
      errorDescription: "OIDC client registration was not found",
    };
  }
  if (input.client.profile === "shared-account") {
    if (input.client.enabled !== true || input.requestedWorkspaceId !== undefined || !scopeIsAllowed(input.scope, HOSTED_OIDC_SCOPES)) {
      return {ok:false, status:400, error:"unauthorized_client", errorDescription:"shared-account identity-only policy denied"};
    }
    const account = input.store.findCanonicalAccount ? await input.store.findCanonicalAccount(input.sessionSubject) : await input.store.findAccount(input.sessionSubject);
    if (!account || account.subject !== input.sessionSubject || (await input.store.isAccountAuthenticationFenced?.(account.subject))) {
      return {ok:false, status:403, error:"access_denied", errorDescription:"account login is unavailable"};
    }
    return {ok:true, record:{subject: account.subject, takosumiSubject:account.subject}};
  }
  const liveGrant = await validateOidcLiveGrant({
    store: input.store,
    operations: input.operations,
    client: input.client,
    scope: input.scope,
    takosumiSubject: input.sessionSubject,
    capsuleId: input.client.capsuleId,
    workspaceId: input.requestedWorkspaceId,
  });
  if (!liveGrant.ok) {
    return oidcAuthorizationGrantFailure(liveGrant.reason);
  }
  if (!liveGrant.capsuleId) {
    return {
      ok: true,
      record: {
        subject: input.sessionSubject,
        takosumiSubject: input.sessionSubject,
        ...(liveGrant.workspaceId
          ? { workspaceId: liveGrant.workspaceId }
          : {}),
        ...(liveGrant.role ? { role: liveGrant.role } : {}),
      },
    };
  }
  if (!input.flow.pairwiseSubjectSecret) {
    return {
      ok: false,
      status: 500,
      error: "server_error",
      errorDescription: "Capsule OIDC clients require pairwiseSubjectSecret",
    };
  }
  if (!input.operations) {
    return {
      ok: false,
      status: 400,
      error: "unauthorized_client",
      errorDescription: "OIDC client Capsule authority is not available",
    };
  }
  const pairwiseSubject = await derivePairwiseSubject({
    secret: input.flow.pairwiseSubjectSecret,
    takosumiSubject: input.sessionSubject,
    clientId: `${liveGrant.capsuleName ?? liveGrant.capsuleId}:${
      liveGrant.capsuleId
    }:${input.client.clientId}`,
  });
  try {
    const capsule = await input.operations.capsules.getCapsule(
      liveGrant.capsuleId,
    );
    const installConfig = await input.operations.capsules.getInstallConfig(
      capsule.installConfigId,
    );
    if (liveGrant.appRole && (installConfig.requiredInterfaces?.length ?? 0) > 0) {
      const ensureRequiredInterfaces =
        input.operations.interfaces?.ensureCapsuleRequiredInterfaces;
      if (ensureRequiredInterfaces) await ensureRequiredInterfaces.call(input.operations.interfaces, {
        workspaceId: capsule.workspaceId,
        capsuleId: liveGrant.capsuleId,
        principalId: pairwiseSubject,
        requirements: installConfig.requiredInterfaces!,
      });
    }
  } catch (error) {
    if (!(error instanceof InterfaceServiceError) || !["not_found", "failed_precondition", "conflict"].includes(error.code)) return {
      ok: false,
      status: 503,
      error: "temporarily_unavailable",
      errorDescription:
        "Capsule required Interface authorization could not be established",
    };
  }
  return {
    ok: true,
    record: {
      subject: pairwiseSubject,
      takosumiSubject: input.sessionSubject,
      capsuleId: liveGrant.capsuleId,
      // Persist only the requested restriction. The independently resolved
      // legacy Workspace role remains a current public claim, not a new fence.
      workspaceId: input.requestedWorkspaceId,
      role: liveGrant.role,
    },
  };
}

function oidcAuthorizationGrantFailure(reason: OidcLiveGrantFailureReason): {
  ok: false;
  status: number;
  error: string;
  errorDescription: string;
} {
  if (reason === "workspace_membership_inactive") {
    return {
      ok: false,
      status: 403,
      error: "access_denied",
      errorDescription: "the account cannot access this Capsule Workspace",
    };
  }
  if (reason === "scope_not_granted") {
    return {
      ok: false,
      status: 400,
      error: "invalid_scope",
      errorDescription: "requested scope is outside the current Capsule grant",
    };
  }
  return {
    ok: false,
    status: 400,
    error: "unauthorized_client",
    errorDescription: "OIDC client Capsule grant is not active",
  };
}

export function scopeIsAllowed(
  requestedScope: string,
  allowedScopes: readonly string[],
): boolean {
  const allowed = new Set(allowedScopes);
  const requested = requestedScope.trim().split(/\s+/).filter(Boolean);
  return requested.length > 0 && requested.every((scope) => allowed.has(scope));
}

/**
 * Control-plane delegation scopes are never implied by a registration. A client
 * that does not name them in `allowedScopes` has no declared authority over
 * Workspaces, Capsules, or Runs, so an SSO-only registration cannot widen
 * itself into deploy control by editing its own authorize URL. Every other
 * scope — `profile`, `email`, `offline_access`, product scopes — is untouched
 * by this check, and a registration that does declare a delegation scope keeps
 * it.
 */
function undeclaredDelegationScopes(
  requestedScope: string,
  allowedScopes: readonly string[] | undefined,
): string[] {
  const declared = new Set(allowedScopes ?? []);
  const delegation = new Set<string>(TAKOSUMI_ACCOUNTS_CAPSULE_OAUTH_SCOPES);
  return requestedScope
    .trim()
    .split(/\s+/)
    .filter((scope) => delegation.has(scope) && !declared.has(scope));
}

/** Host-only proof from the authentication that verified this browser request. */
export type CapsuleAuthorizeSessionResolver = (request: Request) => Promise<
  | {
      kind: "authenticated";
      subject: TakosumiSubject;
      identityGeneration: number;
      issuer: string;
      clientId: string;
      sessionId: string;
      expiresAt: number;
    }
  | { kind: "unauthenticated" }
  | { kind: "unavailable" }
>;

export async function handleAuthorize(input: {
  issuer?: string;
  request: Request;
  url: URL;
  flow: OidcAuthorizationCodeFlow;
  clients: ReadonlyMap<string, OidcClientRegistration>;
  store: AccountsStore;
  operations?: ControlPlaneOperations;
  resolveOperations?: ResolveControlPlaneOperations;
  resolveCapsuleAuthorizeSession?: CapsuleAuthorizeSessionResolver;
  loginEmailAllowlist?: LoginEmailAllowlist;
  /**
   * Called once an authenticated request names `workspace_id` (TASK-0118
   * Phase 9 telemetry). A sign-in redirect is not a use: the authorization
   * request is repeated with a session after sign-in.
   */
  observeWorkspaceRequest?: () => void;
}): Promise<Response> {
  const response = withOAuthNoStoreHeaders(
    await handleAuthorizeUncached(input),
  );
  // Authorize branches on the presented session cookie and fetch destination;
  // no-store is the primary cache guard, while Vary documents those inputs
  // for intermediaries that inspect the response metadata.
  const vary = response.headers.get("vary");
  response.headers.set(
    "vary",
    vary ? `${vary}, Cookie, Sec-Fetch-Dest` : "Cookie, Sec-Fetch-Dest",
  );
  return response;
}

async function handleAuthorizeUncached(input: {
  issuer?: string;
  request: Request;
  url: URL;
  flow: OidcAuthorizationCodeFlow;
  clients: ReadonlyMap<string, OidcClientRegistration>;
  store: AccountsStore;
  operations?: ControlPlaneOperations;
  resolveOperations?: ResolveControlPlaneOperations;
  resolveCapsuleAuthorizeSession?: CapsuleAuthorizeSessionResolver;
  loginEmailAllowlist?: LoginEmailAllowlist;
  observeWorkspaceRequest?: () => void;
}): Promise<Response> {
  // OAuth authorization is a top-level navigation. A subresource request can
  // carry the account session cookie without any user interaction and follow
  // the code redirect to the registered client (for example via <img>).
  // Non-browser callers omit Sec-Fetch-Dest, so only an explicitly non-document
  // browser destination is rejected.
  const fetchDest = input.request.headers.get("sec-fetch-dest");
  if (fetchDest !== null && fetchDest !== "document") {
    return json(
      {
        error: "invalid_request",
        error_description: "authorize must be a top-level navigation",
      },
      400,
    );
  }
  const responseType = input.url.searchParams.get("response_type");
  const clientId = input.url.searchParams.get("client_id");
  const redirectUri = input.url.searchParams.get("redirect_uri");
  if (responseType !== "code" || !clientId || !redirectUri) {
    return json(
      {
        error: "invalid_request",
        error_description:
          "response_type=code, client_id, and redirect_uri are required",
      },
      400,
    );
  }
  if (input.resolveCapsuleAuthorizeSession && (
    input.request.method !== "GET" ||
    input.issuer !== input.url.origin ||
    [...input.url.searchParams.keys()].some((name) => input.url.searchParams.getAll(name).length !== 1) ||
    input.url.searchParams.has("workspace_id") ||
    input.clients.has(clientId)
  )) return json({ error: "not found" }, 404);
  const client = await resolveOidcClient({
    clientId,
    clients: input.clients,
    store: input.store,
  });
  if (input.resolveCapsuleAuthorizeSession && (
    !client?.capsuleId ||
    client.namespacePath !== "identity.oidc" ||
    client.issuerUrl !== input.issuer ||
    client.subjectMode !== "pairwise" ||
    client.tokenEndpointAuthMethod !== "none" ||
    client.clientSecretHash !== undefined
  )) return json({ error: "not found" }, 404);
  if (!client) {
    // Reject any client_id that is neither a configured static client nor a
    // dynamic registration. Falling through would issue an unauthenticated
    // anonymous code, which is unsafe for OIDC.
    return json({ error: "unauthorized_client" }, 400);
  }
  if (client.profile === "shared-account" && client.enabled !== true) return json({error:"unauthorized_client"},400);
  if (client.profile === "shared-account" && input.issuer) {
    // Reverse proxies/workerd transports may use an internal HTTP URL. Public
    // Origin and sign-in redirects are anchored to the configured issuer.
    input.url = new URL(input.url.pathname + input.url.search, input.issuer);
  }
  if (!client.redirectUris.includes(redirectUri)) {
    return json(
      {
        error: "invalid_request",
        error_description: "redirect_uri is not registered for this client",
      },
      400,
    );
  }
  // PKCE is mandatory for the authorization-code flow per current OAuth 2.1 /
  // OIDC security profile. Only the S256 transformation is accepted; plain is
  // explicitly forbidden.
  const codeChallenge = input.url.searchParams.get("code_challenge");
  const codeChallengeMethod =
    input.url.searchParams.get("code_challenge_method") ?? "S256";
  if (!codeChallenge) {
    return json(
      {
        error: "invalid_request",
        error_description: "code_challenge is required (PKCE is mandatory)",
      },
      400,
    );
  }
  if (codeChallengeMethod !== "S256") {
    return json(
      {
        error: "invalid_request",
        error_description: "code_challenge_method must be S256",
      },
      400,
    );
  }
  const requestedScope = input.url.searchParams.get("scope") ?? "openid";
  const scope = client.profile === "shared-account" ? [...new Set(requestedScope.trim().split(/\s+/u).filter(Boolean))].join(" ") : requestedScope;
  if (client?.allowedScopes && !scopeIsAllowed(scope, client.allowedScopes)) {
    return json(
      {
        error: "invalid_scope",
        error_description: "requested scope is outside the Capsule grant",
      },
      400,
    );
  }
  // Minting gate only: a code/token already issued under an undeclared
  // delegation scope keeps working, so this cannot break an existing refresh
  // chain. It refuses the scope up front, before any grant is created.
  const undeclaredDelegation = undeclaredDelegationScopes(
    scope,
    client.allowedScopes,
  );
  if (undeclaredDelegation.length > 0) {
    return json(
      {
        error: "invalid_scope",
        error_description:
          "control-plane delegation scope is not declared by this client registration: " +
          undeclaredDelegation.join(" "),
      },
      400,
    );
  }
  if (client.profile === "shared-account") {
    const parameters = input.url.searchParams;
    if (!includesScope(scope,"openid") || !scopeIsAllowed(scope,HOSTED_OIDC_SCOPES)) return json({error:"invalid_scope"},400);
    if (!parameters.get("nonce") || parameters.get("nonce")!.length > 512 || !parameters.get("state") || parameters.get("state")!.length > 512 || requestedScope.length > 2048 || !/^[A-Za-z0-9_-]{43}$/u.test(codeChallenge) || !parameters.has("code_challenge_method") ||
      ["response_mode","request","request_uri","claims","workspace_id","resource","audience"].some((name) => parameters.has(name) && !(name === "response_mode" && parameters.get(name) === "query")) ||
      ["response_type","client_id","redirect_uri","scope","nonce","state","code_challenge","code_challenge_method","prompt","max_age","reauth"].some((name) => parameters.getAll(name).length > 1)) return json({error:"invalid_request"},400);
    const prompts = (parameters.get("prompt") ?? "").split(/\s+/u).filter(Boolean);
    if (prompts.some((prompt) => !["none","login","consent"].includes(prompt)) || (prompts.includes("none") && prompts.length > 1)) return json({error:"invalid_request"},400);
    const maxAge = parameters.get("max_age");
    if (maxAge !== null && (!/^\d+$/u.test(maxAge) || !Number.isSafeInteger(Number(maxAge)))) return json({error:"invalid_request"},400);
  } else if (client.consent === "always") {
    const invalid = nativeConsentRequestProblem(input.url.searchParams, codeChallenge, requestedScope);
    if (invalid) return json({ error: "invalid_request", error_description: invalid }, 400);
  } else if (input.request.method !== "GET") return json({error:"invalid_request"},400);
  if (input.resolveCapsuleAuthorizeSession) {
    const proof = await input.resolveCapsuleAuthorizeSession(input.request)
      .catch(() => ({ kind: "unavailable" as const }));
    if (proof.kind === "unavailable") return json({ error: "temporarily_unavailable" }, 503);
    if (proof.kind === "unauthenticated") return authorizeSignInRedirect(input.url);
    const generation = proof.identityGeneration;
    const findCanonical = input.store.findCanonicalAccount?.bind(input.store);
    const getGeneration = input.store.getAccountAuthenticationGeneration?.bind(input.store);
    const isFenced = input.store.isAccountAuthenticationFenced?.bind(input.store);
    const findGrant = input.store.findHostedOidcGrant?.bind(input.store);
    const isClientRevoked = input.store.isHostedOidcClientRevoked?.bind(input.store);
    const isSessionRevoked = input.store.isHostedOidcSessionRevoked?.bind(input.store);
    if (!findCanonical || !getGeneration || !isFenced || !findGrant || !isClientRevoked || !isSessionRevoked) {
      return json({ error: "temporarily_unavailable" }, 503);
    }
    const checkProof = async () => {
      const account = await findCanonical(proof.subject);
      const grant = await findGrant(proof.sessionId);
      if (account?.subject !== proof.subject || !grant ||
        grant.sid !== proof.sessionId || grant.issuer !== proof.issuer ||
        grant.clientId !== proof.clientId || grant.subject !== proof.subject ||
        grant.identityGeneration !== generation || grant.revokedAt !== undefined ||
        await isClientRevoked(grant.clientId) || await isSessionRevoked(grant.issuerSessionId) ||
        await getGeneration(proof.subject) !== generation ||
        await isFenced(proof.subject) || Math.min(proof.expiresAt, grant.absoluteExpiresAt) <= Date.now()
      ) return json({ error: "access_denied" }, 403);
      if (!accountMatchesLoginAllowlist(account, input.loginEmailAllowlist)) {
        return credentialLoginNotAllowedResponse(input.request);
      }
    };
    if (!Number.isSafeInteger(generation) || generation < 0 || !Number.isSafeInteger(proof.expiresAt)) {
      return json({ error: "access_denied" }, 403);
    }
    const rejectedProof = await checkProof();
    if (rejectedProof) return rejectedProof;
    const operations = await operationsForLiveGrant({
      operations: input.operations,
      resolveOperations: input.resolveOperations,
      required: true,
    });
    const authorized = await resolveOidcAuthorizationSubject({
      client,
      flow: input.flow,
      sessionSubject: proof.subject,
      scope,
      store: input.store,
      operations,
    });
    if (!authorized.ok) {
      return json({ error: authorized.error, error_description: authorized.errorDescription }, authorized.status);
    }
    const noLongerAllowed = await checkProof();
    if (noLongerAllowed) return noLongerAllowed;
    return await saveAuthorizeRedirect(input.store, input.url, crypto.randomUUID(), {
      ...authorized.record,
      clientId,
      redirectUri,
      scope,
      identityGeneration: generation,
      nonce: input.url.searchParams.get("nonce") ?? undefined,
      codeChallenge,
      codeChallengeMethod,
      expiresAt: Date.now() + AUTHORIZATION_CODE_TTL_MS,
    });
  }
  const nativeConsentPrompts = client.consent === "always"
    ? (input.url.searchParams.get("prompt") ?? "").split(/\s+/u).filter(Boolean)
    : [];
  const session = await requireAccountSession({
    request: input.request,
    store: input.store,
  });
  if (!session.ok && client.consent === "always") {
    // A POST without the session that loaded the consent page is never a sign-in.
    if (input.request.method !== "GET") return json({ error: "invalid_request" }, 400);
    if (nativeConsentPrompts.includes("none")) return nativeAuthorizeError(redirectUri, input.url.searchParams.get("state"), "login_required", input.issuer ?? input.url.origin);
  }
  if (!session.ok) return client.profile === "shared-account" && input.url.searchParams.get("prompt") === "none"
    ? hostedAuthorizeError(redirectUri,input.url.searchParams.get("state"),"login_required") : authorizeSignInRedirect(input.url);
  // Consent is never remembered for these clients, so a silent request cannot succeed.
  if (nativeConsentPrompts.includes("none")) return nativeAuthorizeError(redirectUri, input.url.searchParams.get("state"), "consent_required", input.issuer ?? input.url.origin);
  const sessionRecord = await input.store.findAccountSession(session.sessionId);
  if (!sessionRecord || sessionRecord.subject !== session.subject) return authorizeSignInRedirect(input.url);
  let reauthenticationStartedAt: number | undefined;
  if (client.profile === "shared-account") {
    if (sessionRecord?.policy !== "hosted" || !Number.isSafeInteger(sessionRecord.authTime)) return authorizeSignInRedirect(input.url);
    const prompt = (input.url.searchParams.get("prompt") ?? "").split(/\s+/u).filter(Boolean).join(" ");
    const maxAge = input.url.searchParams.get("max_age");
    const authAge = Math.floor(Date.now()/1000) - sessionRecord.authTime!;
    // A prompt=login request must observe a newly rotated issuer session. Bind
    // that checkpoint in a short server transaction, never trust a URL flag.
    if (input.request.method === "GET" && (prompt.split(/\s+/u).includes("login") || (maxAge !== null && Number(maxAge) === 0))) {
      const proof = input.url.searchParams.get("reauth");
      const proved = proof?.startsWith("hreauth_") ? await input.store.consumeAuthorizationCode(proof) : undefined;
      if (prompt === "none" && !proved) return hostedAuthorizeError(redirectUri,input.url.searchParams.get("state"),"login_required");
      const authorizationPolicyHash = await hostedAuthorizationPolicyHash(input.url,scope,false);
      const currentSessionHash = await hostedIssuerSessionId(session.sessionId);
      if (!proved || proved.expiresAt <= Date.now() || proved.authorizationPolicyHash !== authorizationPolicyHash ||
        proved.clientId !== client.clientId || proved.redirectUri !== redirectUri || proved.subject !== session.subject ||
        proved.nonce !== input.url.searchParams.get("nonce") || proved.codeChallenge !== codeChallenge || proved.scope !== scope ||
        (proved.identityGeneration ?? 0) !== (sessionRecord.identityGeneration ?? 0) ||
        proved.issuerSessionId !== (sessionRecord.issuerSessionId ?? currentSessionHash) ||
        proved.authorizationSessionHash === currentSessionHash || !Number.isSafeInteger(proved.reauthenticationStartedAt) ||
        sessionRecord.createdAt < proved.reauthenticationStartedAt! || !sessionRecord.reauthenticatedAt ||
        sessionRecord.reauthenticatedAt < Math.floor(proved.reauthenticationStartedAt!/1000)) {
        const challenge = hostedOpaqueId("hreauth_");
        await input.store.saveAuthorizationCode(challenge,{
          clientId,redirectUri,scope,subject:session.subject,nonce:input.url.searchParams.get("nonce")!,codeChallenge,
          authorizationPolicyHash,authorizationSessionHash:currentSessionHash,
          issuerSessionId:sessionRecord.issuerSessionId ?? currentSessionHash,identityGeneration:sessionRecord.identityGeneration ?? 0,
          reauthenticationStartedAt:Date.now(),expiresAt:Date.now()+300_000,
        });
        const next = new URL(input.url); next.searchParams.set("reauth",challenge);
        return authorizeSignInRedirect(next, true);
      }
      reauthenticationStartedAt = proved.reauthenticationStartedAt;
    }
    if (input.request.method === "GET" && maxAge !== null && Number(maxAge) > 0 && authAge > Number(maxAge)) {
      if (prompt === "none") return hostedAuthorizeError(redirectUri,input.url.searchParams.get("state"),"login_required");
      return authorizeSignInRedirect(input.url, true);
    }
  }
  const requestedWorkspaceValues = input.url.searchParams.getAll("workspace_id");
  if (requestedWorkspaceValues.length > 0) input.observeWorkspaceRequest?.();
  const requestedWorkspaceId =
    requestedWorkspaceValues.length === 0
      ? undefined
      : requestedWorkspaceValues.length === 1
        ? boundedAuthorizeWorkspaceId(requestedWorkspaceValues[0])
        : undefined;
  if (
    requestedWorkspaceValues.length > 0 &&
    requestedWorkspaceId === undefined
  ) {
    return json(
      {
        error: "invalid_request",
        error_description:
          "workspace_id must contain one valid Workspace identifier",
      },
      400,
    );
  }
  const operations = await operationsForLiveGrant({
    operations: input.operations,
    resolveOperations: input.resolveOperations,
    required:
      client.capsuleId !== undefined || requestedWorkspaceId !== undefined,
  });
  const subject = await resolveOidcAuthorizationSubject({
    client,
    flow: input.flow,
    sessionSubject: session.subject,
    scope,
    requestedWorkspaceId,
    store: input.store,
    operations,
  });
  if (!subject.ok) {
    return json(
      {
        error: subject.error,
        error_description: subject.errorDescription,
      },
      subject.status,
    );
  }

  if (client.consent === "always") {
    const consent = await handleNativeConsentStep({
      issuer: input.issuer,
      request: input.request,
      url: input.url,
      store: input.store,
      client,
      redirectUri,
      scope,
      codeChallenge,
      codeChallengeMethod,
      session,
    });
    if (consent) return consent;
  }

  const now = Date.now();
  let hostedMetadata: Partial<AuthorizationCodeRecord> = {};
  const code = client.profile === "shared-account" ? hostedOpaqueId("hcode_") : crypto.randomUUID();
  if (client.profile === "shared-account") {
    const issuerSessionId = sessionRecord!.issuerSessionId ?? await hostedIssuerSessionId(session.sessionId);
    const existing = await input.store.findHostedOidcGrantForSession?.({issuerSessionId,clientId,subject:session.subject});
    const alreadyConsented = existing && existing.revokedAt === undefined && existing.absoluteExpiresAt > now && scopeIsAllowed(scope, existing.scope.split(/\s+/u));
    const consentRequired = !alreadyConsented || (input.url.searchParams.get("prompt") ?? "").split(/\s+/u).includes("consent");
    if (consentRequired && input.request.method !== "POST") {
      if (input.url.searchParams.get("prompt") === "none") return hostedAuthorizeError(redirectUri,input.url.searchParams.get("state"),"consent_required");
      const transaction = hostedOpaqueId("hcons_");
      await input.store.saveAuthorizationCode(transaction,{
        clientId,redirectUri,scope,subject:session.subject,nonce:input.url.searchParams.get("nonce")!,codeChallenge,codeChallengeMethod,
        issuerSessionId,identityGeneration:sessionRecord!.identityGeneration ?? 0,authTime:sessionRecord!.authTime,
        authorizationPolicyHash:await hostedAuthorizationPolicyHash(input.url,scope,true),
        authorizationSessionHash:await hostedIssuerSessionId(session.sessionId),reauthenticationStartedAt,
        expiresAt:now+300_000,
      });
      return hostedConsentPage(input.request, input.url, transaction, client, scope, redirectUri);
    }
    if (input.request.method === "POST") {
      if (input.request.headers.get("origin") !== input.url.origin) return json({error:"invalid_request"},403);
      const form = await readFormUrlEncoded(input.request);
      const transaction = form.get("consent_transaction");
      const consent = transaction?.startsWith("hcons_") ? await input.store.consumeAuthorizationCode(transaction) : undefined;
      // The durable touch inside the guard rechecks row liveness even when the
      // request store cached its earlier read. Rotation/revocation during the
      // consent await cannot turn the retired cookie into a code.
      const currentSession = await requireAccountSession({request:input.request,store:input.store});
      if (!currentSession.ok || currentSession.subject !== session.subject || currentSession.sessionId !== session.sessionId) return json({error:"invalid_request"},400);
      const currentGeneration = await input.store.getAccountAuthenticationGeneration?.(session.subject);
      const prompts = (input.url.searchParams.get("prompt") ?? "").split(/\s+/u).filter(Boolean);
      const maxAge = input.url.searchParams.get("max_age");
      const strictFreshness = prompts.includes("login") || (maxAge !== null && Number(maxAge) === 0);
      if ([...form.keys()].some((key)=>!["approve","consent_transaction"].includes(key)) || form.getAll("approve").length !== 1 || form.getAll("consent_transaction").length !== 1 || form.get("approve") !== "yes" ||
        !consent || consent.expiresAt <= Date.now() || consent.clientId !== clientId || consent.redirectUri !== redirectUri ||
        consent.scope !== scope || consent.subject !== session.subject || consent.nonce !== input.url.searchParams.get("nonce") ||
        consent.codeChallenge !== codeChallenge || consent.codeChallengeMethod !== codeChallengeMethod || consent.issuerSessionId !== issuerSessionId ||
        consent.authorizationPolicyHash !== await hostedAuthorizationPolicyHash(input.url,scope,true) ||
        consent.authorizationSessionHash !== await hostedIssuerSessionId(session.sessionId) || consent.authTime !== sessionRecord!.authTime ||
        (consent.identityGeneration ?? 0) !== (sessionRecord!.identityGeneration ?? 0) || (consent.identityGeneration ?? 0) !== currentGeneration ||
        (maxAge !== null && Number(maxAge) > 0 && Math.floor(Date.now()/1000)-sessionRecord!.authTime! > Number(maxAge)) ||
        (strictFreshness && (!Number.isSafeInteger(consent.reauthenticationStartedAt) || consent.reauthenticationStartedAt! > Date.now() ||
          Date.now()-consent.reauthenticationStartedAt! > 300_000 || sessionRecord!.createdAt < consent.reauthenticationStartedAt! ||
          !sessionRecord!.reauthenticatedAt || sessionRecord!.reauthenticatedAt < Math.floor(consent.reauthenticationStartedAt!/1000)))) {
        return json({error:"invalid_request"},400);
      }
    }
    if (!input.store.saveHostedOidcGrant) return json({error:"temporarily_unavailable"},503);
    const sid = hostedOpaqueId("hsid_");
    const authTime = sessionRecord!.authTime!;
    await input.store.saveHostedOidcGrant({issuer:input.issuer ?? input.url.origin,identityGeneration:sessionRecord!.identityGeneration ?? 0,sid,issuerSessionId,clientId,subject:session.subject,scope,authTime,createdAt:now,absoluteExpiresAt:now+HOSTED_REFRESH_ABSOLUTE_MS,authorizationCodeHash:await sha256Text(`takosumi-hosted-code:${code}`)});
    hostedMetadata = {issuer:input.issuer ?? input.url.origin,identityGeneration:sessionRecord!.identityGeneration ?? 0,oidcProfile:"shared-account",sid,issuerSessionId,authTime,familyStartedAt:now,familyExpiresAt:now+HOSTED_REFRESH_ABSOLUTE_MS};
  }
  return await saveAuthorizeRedirect(input.store, input.url, code, {
    ...hostedMetadata,
    ...(client.profile !== "shared-account" && subject.record.takosumiSubject && (sessionRecord.identityGeneration ?? 0) > 0
      ? { identityGeneration: sessionRecord.identityGeneration } : {}),
    clientId,
    redirectUri,
    scope,
    subject: subject.record.subject,
    takosumiSubject: subject.record.takosumiSubject,
    capsuleId: subject.record.capsuleId,
    workspaceId: subject.record.workspaceId,
    role: subject.record.role,
    nonce: input.url.searchParams.get("nonce") ?? undefined,
    codeChallenge,
    codeChallengeMethod,
    expiresAt: now + (client.profile === "shared-account" ? HOSTED_CODE_TTL_MS : AUTHORIZATION_CODE_TTL_MS),
  }, client.consent === "always" ? input.issuer ?? input.url.origin : undefined);
}

async function saveAuthorizeRedirect(
  store: AccountsStore,
  authorizeUrl: URL,
  code: string,
  record: AuthorizationCodeRecord,
  responseIssuer?: string,
): Promise<Response> {
  await store.saveAuthorizationCode(code, record);
  const redirect = new URL(record.redirectUri);
  redirect.searchParams.set("code", code);
  const state = authorizeUrl.searchParams.get("state");
  if (state) redirect.searchParams.set("state", state);
  // RFC 9207: native consent clients learn which issuer answered, so a code
  // from one issuer cannot be redeemed in a flow started with another.
  if (responseIssuer !== undefined) redirect.searchParams.set("iss", responseIssuer);
  return Response.redirect(redirect, 302);
}

function boundedAuthorizeWorkspaceId(value: string): string | undefined {
  const trimmed = value.trim();
  return trimmed.length > 0 &&
    trimmed.length <= 256 &&
    !/[\u0000-\u001f\u007f]/u.test(trimmed)
    ? trimmed
    : undefined;
}

function authorizeSignInRedirect(authorizeUrl: URL, fresh = false): Response {
  const signInUrl = new URL("/sign-in", authorizeUrl.origin);
  if (fresh) {signInUrl.searchParams.set("prompt", "login"); signInUrl.searchParams.set("max_age", "0");}
  signInUrl.searchParams.set(
    "return",
    `${authorizeUrl.pathname}${authorizeUrl.search}`,
  );
  return Response.redirect(signInUrl, 302);
}

export async function handleToken(input: {
  issuer: string;
  request: Request;
  store: AccountsStore;
  flow: OidcAuthorizationCodeFlow;
  clients: ReadonlyMap<string, OidcClientRegistration>;
  operations?: ControlPlaneOperations;
  resolveOperations?: ResolveControlPlaneOperations;
  loginEmailAllowlist?: LoginEmailAllowlist;
  diagnostics?: RequestPhaseObserver;
}): Promise<Response> {
  return withOAuthNoStoreHeaders(await handleTokenUncached(input));
}

async function handleTokenUncached(input: {
  issuer: string;
  request: Request;
  store: AccountsStore;
  flow: OidcAuthorizationCodeFlow;
  clients: ReadonlyMap<string, OidcClientRegistration>;
  operations?: ControlPlaneOperations;
  resolveOperations?: ResolveControlPlaneOperations;
  loginEmailAllowlist?: LoginEmailAllowlist;
  diagnostics?: RequestPhaseObserver;
}): Promise<Response> {
  const params = await readFormUrlEncoded(input.request);
  const grantType = params.get("grant_type");
  if (grantType === "refresh_token") {
    return await handleRefreshToken({
      issuer: input.issuer,
      request: input.request,
      params,
      store: input.store,
      flow: input.flow,
      clients: input.clients,
      operations: input.operations,
      resolveOperations: input.resolveOperations,
      loginEmailAllowlist: input.loginEmailAllowlist,
    });
  }
  if (grantType !== "authorization_code") {
    return json({ error: "unsupported_grant_type" }, 400);
  }

  const prepared = await measureRequestPhaseOperation(
    input.diagnostics,
    "oidc_token_preconsume",
    async () => {
      const code = params.get("code");
      if (!code)
        return oidcTokenDenial("authorization_code_missing", "invalid_grant");
      // A consent transaction is not a code. Refuse it before consuming, so a
      // presented transaction id can neither mint tokens nor burn the pending consent.
      if (isNativeConsentTransaction(code))
        return oidcTokenDenial("authorization_code_unknown_or_expired", "invalid_grant");

      const credentials = oidcTokenClientCredentials(input.request, params);
      const hostedCode = code.startsWith("hcode_");
      let hostedAuthorizationSid: string | undefined;
      if (hostedCode) {
        const clientAuth = await authenticateOidcClient({clientId:credentials.clientId,secret:credentials.secret,method:credentials.method,clients:input.clients,store:input.store,requireConfidential:true});
        if (!clientAuth.ok || clientAuth.client.profile !== "shared-account") return json({error:"invalid_client"},401);
        const grant = await input.store.findHostedOidcGrantForCode?.(await sha256Text(`takosumi-hosted-code:${code}`));
        if (!grant || grant.clientId !== clientAuth.client.clientId) return json({error:"invalid_grant"},400);
        hostedAuthorizationSid = grant.sid;
        if (await input.store.isAuthorizationCodeConsumed(code)) {
          await input.store.revokeHostedOidcGrant?.(grant.sid,Date.now());
          await cascadeRevokeAuthorizationCode(code,input.store);
          return oidcTokenDenial("authorization_code_reused","invalid_grant");
        }
      } else if (await input.store.isAuthorizationCodeConsumed(code)) {
        await cascadeRevokeAuthorizationCode(code, input.store);
        return oidcTokenDenial("authorization_code_reused", "invalid_grant");
      }
      // Internal locals from this invocation, never a reusable authority input.
      return { code, credentials, hostedCode, hostedAuthorizationSid };
    },
  );
  if (prepared instanceof Response) return prepared;
  const { code, credentials, hostedCode, hostedAuthorizationSid } = prepared;
  const consumedRecord = await measureRequestPhaseOperation(
    input.diagnostics,
    "oidc_token_consume",
    () => input.store.consumeAuthorizationCode(code),
  );
  const validated = await measureRequestPhaseOperation(
    input.diagnostics,
    "oidc_token_live_grant",
    async () => {
      const record = consumedRecord;
      if (!record || record.expiresAt <= Date.now()) {
        // Grant-owned code evidence outlives the short generic code tombstone.
        // Replay still revokes the SID after generic retention has pruned its row.
        if (hostedAuthorizationSid) {
          await input.store.revokeHostedOidcGrant?.(hostedAuthorizationSid,Date.now());
          await cascadeRevokeAuthorizationCode(code,input.store);
        }
        return oidcTokenDenial(
          "authorization_code_unknown_or_expired",
          "invalid_grant",
        );
      }
      if (record.oidcProfile !== "shared-account" && !await accountAuthenticationGenerationMatches(input.store, record.takosumiSubject, record.identityGeneration)) {
        return oidcTokenDenial("authentication_generation_changed", "invalid_grant");
      }

      if (credentials.clientId !== record.clientId) {
        return oidcTokenDenial("client_id_mismatch", "invalid_grant");
      }
      const client = await resolveOidcClient({
        clientId: record.clientId,
        clients: input.clients,
        store: input.store,
      });
      if (!client) {
        return oidcTokenDenial("client_registration_missing", "invalid_grant");
      }
      if (!(await validateOidcClientSecret(client, credentials.secret, credentials.method))) {
        return oidcTokenDenial(
          "client_authentication_failed",
          "invalid_client",
          401,
        );
      }
      if (params.get("redirect_uri") !== record.redirectUri) {
        return oidcTokenDenial("redirect_uri_mismatch", "invalid_grant");
      }
      if (record.oidcProfile === "shared-account" && (!hostedCode || !record.nonce || !/^[A-Za-z0-9._~-]{43,128}$/u.test(params.get("code_verifier") ?? "") || !(await hostedGrantIsActive({store:input.store,client,record,issuer:input.issuer})))) return json({error:"invalid_grant"},400);
      if (record.oidcProfile !== "shared-account" && client.profile === "shared-account") return json({error:"invalid_grant"},400);
      if (!(await isPkceVerifierValid(record, params.get("code_verifier")))) {
        return oidcTokenDenial("pkce_verification_failed", "invalid_grant");
      }
      const operations = await operationsForLiveGrant({
        operations: input.operations,
        resolveOperations: input.resolveOperations,
        required:
          client.capsuleId !== undefined || record.workspaceId !== undefined,
      });
      const liveGrant = await validateOidcLiveGrant({
        store: input.store,
        operations,
        client,
        scope: record.scope,
        takosumiSubject: record.takosumiSubject,
        capsuleId: record.capsuleId,
        workspaceId: record.workspaceId,
      });
      if (!liveGrant.ok) {
        return oidcTokenDenial(`live_grant_${liveGrant.reason}`, "invalid_grant");
      }
      return { record, liveGrant };
    },
  );
  if (validated instanceof Response) return validated;
  const { record, liveGrant } = validated;

  return await measureRequestPhaseOperation(
    input.diagnostics,
    "oidc_token_issue",
    async () => {
      // Mark this code as consumed and start tracking the tokens issued through
      // it so a reuse attempt can cascade-revoke the descendants.
      await input.store.markAuthorizationCodeConsumed(code);

      const refreshToken = includesScope(record.scope, "offline_access")
        ? (record.oidcProfile === "shared-account" ? hostedOpaqueId("hrt_") : generateRefreshToken())
        : undefined;
      if (refreshToken) {
        await input.store.saveRefreshToken(refreshToken, {
          ...hostedRecordMetadata(record),
          clientId: record.clientId,
          scope: record.scope,
          subject: record.subject,
          takosumiSubject: record.takosumiSubject,
          capsuleId: liveGrant.capsuleId,
          workspaceId: record.workspaceId,
          role: liveGrant.role,
          expiresAt: record.oidcProfile === "shared-account" ? Math.min(Date.now()+HOSTED_REFRESH_IDLE_MS,record.familyExpiresAt!) : Date.now() + REFRESH_TOKEN_TTL_MS,
        });
        // The refresh token at chain creation is by definition its own
        // root; no parent link is recorded yet. `addRefreshChainLink` is
        // called on subsequent rotations.
      }

      return await issueTokenResponse({
        ...hostedRecordMetadata(record),
        issuer: input.issuer,
        store: input.store,
        flow: input.flow,
        clientId: record.clientId,
        scope: record.scope,
        subject: record.subject,
        takosumiSubject: record.takosumiSubject,
        capsuleId: liveGrant.capsuleId,
        workspaceId: liveGrant.workspaceId,
        workspaceConstraintId: record.workspaceId,
        role: liveGrant.role,
        appRole: liveGrant.appRole,
        nonce: record.nonce,
        refreshToken,
        chainRefreshToken: refreshToken,
        authorizationCode: code,
      });
    },
  );
}

async function handleRefreshToken(input: {
  issuer: string;
  request: Request;
  params: URLSearchParams;
  store: AccountsStore;
  flow: OidcAuthorizationCodeFlow;
  clients: ReadonlyMap<string, OidcClientRegistration>;
  operations?: ControlPlaneOperations;
  resolveOperations?: ResolveControlPlaneOperations;
  loginEmailAllowlist?: LoginEmailAllowlist;
}): Promise<Response> {
  const refreshToken = input.params.get("refresh_token");
  if (!refreshToken) return json({ error: "invalid_grant" }, 400);

  // Refresh-token reuse detection (RFC 6749 §10.4 / OAuth 2.1 §4.3.1).
  // If a refresh token has already been rotated (i.e. it has a registered
  // child token) but the caller is presenting the old token, that indicates
  // either a replay attack or a leaked token. Revoke the entire chain — all
  // refresh tokens and any access tokens minted through it — and reject.
  const hostedRefresh = refreshToken.startsWith("hrt_");
  const child = hostedRefresh ? undefined : await observeSlowOidcRefreshStage("reuse_check", () =>
    input.store.getRefreshChainChild(refreshToken),
  );
  if (child !== undefined) {
    await input.store.revokeRefreshChain(refreshToken);
    return json({ error: "invalid_grant" }, 400);
  }

  const record = await observeSlowOidcRefreshStage("token_load", () =>
    input.store.findRefreshToken(refreshToken),
  );
  if (!record || (!hostedRefresh && record.expiresAt <= Date.now())) {
    if (record) await input.store.deleteToken(refreshToken);
    return json({ error: "invalid_grant" }, 400);
  }
  // Defense in depth on the refresh path: even when the token row survived a
  // partial cascade delete (e.g. a `revokeRefreshChain` that physically
  // removed some but not all chain rows), reject any token whose resolved
  // refresh-chain root has been recorded revoked. A freshly issued or rotated
  // valid token's root is never in `revoked_refresh_roots`, so this never
  // rejects a legitimate grant.
  if (
    await observeSlowOidcRefreshStage("revocation_check", () =>
      input.store.isRefreshRootRevoked(refreshToken),
    )
  ) {
    await input.store.deleteToken(refreshToken);
    return json({ error: "invalid_grant" }, 400);
  }
  const credentials = oidcTokenClientCredentials(input.request, input.params);
  if (credentials.clientId && credentials.clientId !== record.clientId) {
    return json({ error: "invalid_grant" }, 400);
  }
  const client = await observeSlowOidcRefreshStage("client_lookup", () =>
    resolveOidcClient({
      clientId: record.clientId,
      clients: input.clients,
      store: input.store,
    }),
  );
  if (!client) {
    return json({ error: "invalid_grant" }, 400);
  }
  if (
    !(await observeSlowOidcRefreshStage("client_auth", () =>
      validateOidcClientSecret(client, credentials.secret, credentials.method),
    ))
  ) {
    return json({ error: "invalid_client" }, 401);
  }
  if (record.oidcProfile === "shared-account") {
    if (!hostedRefresh || credentials.clientId !== record.clientId) return json({error:"invalid_grant"},400);
    if (await input.store.getRefreshChainChild(refreshToken) !== undefined) {
      await input.store.revokeHostedOidcGrant?.(record.sid!,Date.now());
      await input.store.revokeRefreshChain(refreshToken);
      return json({error:"invalid_grant"},400);
    }
    if (record.expiresAt <= Date.now() || !record.familyStartedAt || !record.familyExpiresAt || record.familyExpiresAt <= Date.now() || record.familyExpiresAt > record.familyStartedAt+HOSTED_REFRESH_ABSOLUTE_MS || !(await hostedGrantIsActive({store:input.store,client,record,issuer:input.issuer}))) {
      await input.store.revokeHostedOidcGrant?.(record.sid!,Date.now());
      await input.store.revokeRefreshChain(refreshToken);
      return json({error:"invalid_grant"},400);
    }
    const requestedScope = input.params.get("scope");
    if (requestedScope !== null && requestedScope !== record.scope) return json({error:"invalid_scope"},400);
  } else if (hostedRefresh || client.profile === "shared-account" ||
    !await accountAuthenticationGenerationMatches(input.store, record.takosumiSubject, record.identityGeneration)) return json({error:"invalid_grant"},400);
  const operations = await operationsForLiveGrant({
    operations: input.operations,
    resolveOperations: input.resolveOperations,
    required:
      client.capsuleId !== undefined || record.workspaceId !== undefined,
  });
  const liveGrant = await observeSlowOidcRefreshStage("live_grant", () =>
    validateOidcLiveGrant({
      store: input.store,
      operations,
      client,
      scope: record.scope,
      takosumiSubject: record.takosumiSubject,
      capsuleId: record.capsuleId,
      workspaceId: record.workspaceId,
    }),
  );
  if (!liveGrant.ok) {
    await input.store.revokeRefreshChain(refreshToken);
    return json({ error: "invalid_grant" }, 400);
  }

  // The deployment login allowlist governs continued authority, not only the
  // initial sign-in: a subject that is no longer allowed must not be able to
  // renew OAuth access indefinitely through refresh-token rotation. The token
  // row is left in place so restoring the address restores the grant; only the
  // renewal is refused. Deployments without an allowlist do no lookup here.
  const refreshSubject = record.takosumiSubject;
  if (input.loginEmailAllowlist && refreshSubject) {
    const account = await observeSlowOidcRefreshStage("login_allowlist", () =>
      input.store.findAccount(refreshSubject),
    );
    if (
      !account ||
      !accountMatchesLoginAllowlist(account, input.loginEmailAllowlist)
    ) {
      return json({ error: "invalid_grant" }, 400);
    }
  }

  // Rotate: mint a brand-new refresh token, invalidate the old one, and
  // remember the parent/child link so a future presentation of the old token
  // is treated as reuse.
  const newRefreshToken = record.oidcProfile === "shared-account" ? hostedOpaqueId("hrt_") : generateRefreshToken();

  // G6 fix: claim the rotation ATOMICALLY before minting anything. The
  // chain-link insert is conflict-detecting on the parent (old) token:
  // it returns true only when this request inserted the link. The
  // sequential reuse check above (getRefreshChainChild) closes the
  // post-rotation replay window, but it is a read-then-write that two
  // concurrent presentations of the SAME valid refresh token can both
  // pass (both see child === undefined). Without an atomic claim both
  // would mint independent child families (double-spend). Performing the
  // link insert first turns the parent token into a single-winner claim:
  // the loser gets `false` and is treated as reuse — revoke the chain and
  // reject — rather than minting a second family.
  const linked = await observeSlowOidcRefreshStage("rotation_claim", () =>
    input.store.addRefreshChainLink(refreshToken, newRefreshToken),
  );
  if (!linked) {
    if (record.oidcProfile === "shared-account") await input.store.revokeHostedOidcGrant?.(record.sid!,Date.now());
    await input.store.revokeRefreshChain(refreshToken);
    return json({ error: "invalid_grant" }, 400);
  }

  await observeSlowOidcRefreshStage("rotation_write", async () => {
    await input.store.saveRefreshToken(newRefreshToken, {
      ...hostedRecordMetadata(record),
      clientId: record.clientId,
      scope: record.scope,
      subject: record.subject,
      takosumiSubject: record.takosumiSubject,
      capsuleId: liveGrant.capsuleId,
      workspaceId: record.workspaceId,
      role: liveGrant.role,
      expiresAt: record.oidcProfile === "shared-account" ? Math.min(Date.now()+HOSTED_REFRESH_IDLE_MS,record.familyExpiresAt!) : Date.now() + REFRESH_TOKEN_TTL_MS,
    });
    if (record.oidcProfile !== "shared-account") await input.store.deleteToken(refreshToken);
  });

  return await observeSlowOidcRefreshStage("token_issue", () =>
    issueTokenResponse({
      ...hostedRecordMetadata(record),
      issuer: input.issuer,
      store: input.store,
      flow: input.flow,
      clientId: record.clientId,
      scope: record.scope,
      subject: record.subject,
      takosumiSubject: record.takosumiSubject,
      capsuleId: liveGrant.capsuleId,
      workspaceId: liveGrant.workspaceId,
      workspaceConstraintId: record.workspaceId,
      role: liveGrant.role,
      appRole: liveGrant.appRole,
      refreshToken: newRefreshToken,
      chainRefreshToken: newRefreshToken,
    }),
  );
}

async function cascadeRevokeAuthorizationCode(
  code: string,
  store: AccountsStore,
): Promise<void> {
  // The store-side cascade deletes every access token issued from this
  // code AND every refresh chain rooted by it (including all rotations
  // and the access tokens those rotations minted). No further work is
  // required on the route layer.
  await store.revokeTokensIssuedFromCode(code);
}

async function issueTokenResponse(input: {
  identityGeneration?: number;
  oidcProfile?: "shared-account";
  authTime?: number;
  sid?: string;
  issuerSessionId?: string;
  familyStartedAt?: number;
  familyExpiresAt?: number;
  issuer: string;
  store: AccountsStore;
  flow: OidcAuthorizationCodeFlow;
  clientId: string;
  scope: string;
  subject: string;
  takosumiSubject?: TakosumiSubject;
  capsuleId?: string;
  workspaceId?: string;
  /** Exact saved grant restriction, separate from the live legacy claim. */
  workspaceConstraintId: string | undefined;
  role?: string;
  appRole?: AppRole;
  nonce?: string;
  refreshToken?: string;
  /** New or rotated refresh token whose chain root tracks issued access tokens. */
  chainRefreshToken?: string;
  /** Authorization code that produced this access token, for reuse cascade. */
  authorizationCode?: string;
}): Promise<Response> {
  const issuedAt = Math.floor(Date.now() / 1000);
  const expiresIn = input.oidcProfile === "shared-account" ? HOSTED_TOKEN_TTL_SECONDS : ACCESS_TOKEN_TTL_SECONDS;
  const account = input.takosumiSubject
    ? await input.store.findAccount(input.takosumiSubject)
    : undefined;
  // The live-grant validator is the authority for both Capsule and
  // Workspace-bound composition tokens. A Workspace-only grant deliberately
  // has no capsule_id, but still needs the verified Workspace and current role
  // projected into the ID token.
  const takosumiClaims =
    input.capsuleId !== undefined || input.workspaceId !== undefined
      ? {
          ...(input.capsuleId ? { capsule_id: input.capsuleId } : {}),
          ...(input.workspaceId ? { workspace_id: input.workspaceId } : {}),
          ...(input.role ? { role: input.role } : {}),
          ...(input.appRole ? { app_role: input.appRole } : {}),
        }
      : undefined;
  observeLegacyWorkspaceClaims("id_token", input.clientId, takosumiClaims, false);
  // email_verified reflects the upstream identity provider's assertion,
  // carried onto the account record by `resolveUpstreamAccount`. When the
  // value is genuinely unknown (provider omitted it, or the store has not
  // persisted it yet) we default to false rather than silently asserting
  // verification.
  const emailVerified = input.oidcProfile === "shared-account" ? await hostedEmailVerified(input.store,account) : readAccountEmailVerified(account);
  const includesEmailClaims = includesScope(input.scope, "email");
  const includesProfileClaims = includesScope(input.scope, "profile");
  const idToken = await input.flow.issueIdToken({
    iss: input.issuer,
    sub: input.subject,
    aud: input.clientId,
    ...(includesEmailClaims && account?.email
      ? { email: account.email, email_verified: emailVerified }
      : {}),
    ...(includesProfileClaims && account?.displayName
      ? { name: account.displayName }
      : {}),
    ...(includesProfileClaims && account?.picture
      ? { picture: account.picture }
      : {}),
    ...(takosumiClaims ? { takosumi: takosumiClaims } : {}),
    ...(input.nonce ? { nonce: input.nonce } : {}),
    ...(input.oidcProfile === "shared-account" ? {auth_time:input.authTime,sid:input.sid} : {}),
    iat: issuedAt,
    exp: issuedAt + expiresIn,
  });
  const accessToken = input.oidcProfile === "shared-account" ? hostedOpaqueId("hat_") : generateAccessToken();
  await input.store.saveAccessToken(accessToken, {
    ...hostedRecordMetadata(input),
    clientId: input.clientId,
    scope: input.scope,
    subject: input.subject,
    takosumiSubject: input.takosumiSubject,
    capsuleId: input.capsuleId,
    workspaceId: input.workspaceConstraintId,
    role: input.role,
    expiresAt: (issuedAt + expiresIn) * 1000,
  });
  if (input.chainRefreshToken) {
    await input.store.linkAccessTokenToRefreshChain(
      input.chainRefreshToken,
      accessToken,
    );
  }
  if (input.authorizationCode) {
    await input.store.linkAccessTokenToAuthCode(
      input.authorizationCode,
      accessToken,
      input.refreshToken,
    );
  }
  if (input.oidcProfile === "shared-account") {
    const grant = await input.store.findHostedOidcGrant?.(input.sid!);
    if (!grant || grant.revokedAt !== undefined || grant.absoluteExpiresAt <= Date.now() || !input.store.isHostedOidcClientRevoked || await input.store.isHostedOidcClientRevoked(input.clientId) || !input.store.getAccountAuthenticationGeneration || (input.identityGeneration ?? 0) !== await input.store.getAccountAuthenticationGeneration(input.takosumiSubject!) || !input.store.isHostedOidcSessionRevoked || await input.store.isHostedOidcSessionRevoked(input.issuerSessionId!) || (input.chainRefreshToken && await input.store.isRefreshRootRevoked(input.chainRefreshToken))) {
      await input.store.deleteToken(accessToken);
      if (input.refreshToken) await input.store.revokeRefreshChain(input.refreshToken);
      return json({error:"invalid_grant"},400);
    }
  } else if (!await accountAuthenticationGenerationMatches(input.store, input.takosumiSubject, input.identityGeneration)) {
    await input.store.deleteToken(accessToken);
    if (input.refreshToken) await input.store.revokeRefreshChain(input.refreshToken);
    return json({ error: "invalid_grant" }, 400);
  }
  const body: Record<string, unknown> = {
    access_token: accessToken,
    token_type: "Bearer",
    expires_in: expiresIn,
    scope: input.scope,
    id_token: idToken,
  };
  if (input.refreshToken) {
    body.refresh_token = input.refreshToken;
  }

  return json(body);
}

function readAccountEmailVerified(
  account: TakosumiAccountRecord | undefined,
): boolean {
  // `emailVerified` is set from the upstream IdP's `email_verified` claim in
  // `resolveUpstreamAccount` (carried via `AccountProfileInput.emailVerified`)
  // and is now persisted end to end (Postgres `accounts.email_verified`,
  // D1/in-memory document), so the re-read at token issuance preserves it. We
  // only emit `email_verified: true` when the upstream provider actually
  // asserted it, and default to false when genuinely unknown.
  return account?.emailVerified === true;
}

export async function handleUserInfo(input: {
  issuer?: string;
  request: Request;
  store: AccountsStore;
  /** Static OIDC clients supplied by the Accounts composition root. */
  clients: ReadonlyMap<string, OidcClientRegistration>;
  operations?: ControlPlaneOperations;
  resolveOperations?: ResolveControlPlaneOperations;
  /**
   * Optional expected audience for the access token. When provided, the
   * access token's recorded audience (or ordinary-token clientId fallback)
   * must match. When not provided, the UserInfo endpoint accepts any audience
   * the access token already binds to — RFC 7662 §2.2 leaves audience
   * enforcement to the issuer. Callers that need strict per-resource audience
   * enforcement should pass expectedAudience.
   */
  expectedAudience?: string;
  interfaceOAuthActivityValidator?: InterfaceOAuthActivityValidator;
}): Promise<Response> {
  return withOAuthNoStoreHeaders(await handleUserInfoUncached(input));
}

async function handleUserInfoUncached(input: {
  issuer?: string;
  request: Request;
  store: AccountsStore;
  clients: ReadonlyMap<string, OidcClientRegistration>;
  operations?: ControlPlaneOperations;
  resolveOperations?: ResolveControlPlaneOperations;
  expectedAudience?: string;
  interfaceOAuthActivityValidator?: InterfaceOAuthActivityValidator;
}): Promise<Response> {
  const accessToken = bearerToken(input.request.headers.get("authorization"));
  if (!accessToken) return bearerChallenge("invalid_token");

  const record = await findActiveAccessToken({
    store: input.store,
    token: accessToken,
    ...(input.interfaceOAuthActivityValidator
      ? {
          interfaceOAuthActivityValidator:
            input.interfaceOAuthActivityValidator,
        }
      : {}),
  });
  if (record) {
    const audience = record.audience ?? record.clientId;
    // Interface OAuth tokens bind directly to a resolved resource URI;
    // ordinary OAuth tokens retain the OIDC clientId audience fallback.
    if (
      input.expectedAudience !== undefined &&
      audience !== input.expectedAudience
    ) {
      return bearerChallenge("invalid_token");
    }

    const body: Record<string, unknown> = {
      sub: record.subject,
      aud: audience,
      scope: record.scope,
    };
    if (isInterfaceOAuthRole(record.role)) {
      body.token_use = record.appDataAuthority ? "interface_app_data" : "interface_oauth";
      // The Workspace is compatibility evidence: a Capsule-owned Interface's
      // token is complete without it (TASK-0118 Phase 9).
      body.takosumi = {
        ...(!record.appDataAuthority && record.workspaceId ? { workspace_id: record.workspaceId } : {}),
        ...(record.capsuleId ? { capsule_id: record.capsuleId } : {}),
        ...(record.appDataAuthority ? { app_data: record.appDataAuthority } : {}),
        interface_id: record.interfaceId,
        interface_binding_id: record.interfaceBindingId,
        interface_resolved_revision: record.interfaceResolvedRevision,
      };
      observeLegacyWorkspaceClaims("interface_oauth_userinfo", record.clientId, body.takosumi, false);
      return json(body, 200, {
        "cache-control": "no-store",
        pragma: "no-cache",
      });
    }
    const client = await resolveOidcClient({
      clientId: record.clientId,
      clients: input.clients,
      store: input.store,
    });
    if (!client) return bearerChallenge("invalid_token");
    if (!(await hostedGrantIsActive({store:input.store,record,client,issuer:input.issuer}))) return bearerChallenge("invalid_token");
    const operations = await operationsForLiveGrant({
      operations: input.operations,
      resolveOperations: input.resolveOperations,
      required:
        client.capsuleId !== undefined || record.workspaceId !== undefined,
    });
    const liveGrant = await validateOidcLiveGrant({
      store: input.store,
      operations,
      client,
      scope: record.scope,
      takosumiSubject: record.takosumiSubject,
      capsuleId: record.capsuleId,
      workspaceId: record.workspaceId,
    });
    if (!liveGrant.ok) return bearerChallenge("invalid_token");

    // The live-grant validator has already proved this Workspace binding and
    // current membership. Composition clients may be Workspace-bound without
    // belonging to a Capsule, so do not gate the claims on capsuleId.
    if (liveGrant.capsuleId || liveGrant.workspaceId) {
      body.takosumi = {
        ...(liveGrant.capsuleId
          ? { capsule_id: liveGrant.capsuleId }
          : {}),
        ...(liveGrant.workspaceId
          ? { workspace_id: liveGrant.workspaceId }
          : {}),
        ...(liveGrant.role ? { role: liveGrant.role } : {}),
        ...(liveGrant.appRole ? { app_role: liveGrant.appRole } : {}),
      };
      // Emit a flat `workspace_memberships` claim that installable apps, including
      // Installed Capsule surfaces read directly for their
      // membership checks. The token record binds a single accessible
      // Workspace, so the claim is a one-element array derived from it.
      if (liveGrant.workspaceId) {
        body.workspace_memberships = [liveGrant.workspaceId];
      }
      observeLegacyWorkspaceClaims(
        "userinfo",
        record.clientId,
        body.takosumi,
        body.workspace_memberships !== undefined,
      );
    }
    const account = record.takosumiSubject
      ? await input.store.findAccount(record.takosumiSubject)
      : undefined;
    if (includesScope(record.scope, "email")) {
      if (account?.email) body.email = account.email;
      if (account) body.email_verified = record.oidcProfile === "shared-account" ? await hostedEmailVerified(input.store,account) : readAccountEmailVerified(account);
    }
    if (includesScope(record.scope, "profile")) {
      if (account?.displayName) body.name = account.displayName;
      if (account?.picture) body.picture = account.picture;
    }
    return json(body, 200, {
      "cache-control": "no-store",
      pragma: "no-cache",
    });
  }

  const patRecord = await input.store.findPersonalAccessToken(accessToken);
  if (!patRecord || !personalAccessTokenIsActive(patRecord, Date.now())) {
    return bearerChallenge("invalid_token");
  }
  await input.store.recordPersonalAccessTokenUsed(
    patRecord.tokenId,
    Date.now(),
  );
  return json({
    sub: patRecord.subject,
    scope: patRecord.scopes.join(" "),
  });
}

export async function handleRevoke(input: {
  request: Request;
  store: AccountsStore;
  /** Static OIDC clients are always supplied by the Accounts composition root. */
  clients: ReadonlyMap<string, OidcClientRegistration>;
}): Promise<Response> {
  return withOAuthNoStoreHeaders(await handleRevokeUncached(input));
}

async function handleRevokeUncached(input: {
  request: Request;
  store: AccountsStore;
  clients: ReadonlyMap<string, OidcClientRegistration>;
}): Promise<Response> {
  const params = await readFormUrlEncoded(input.request);
  // RFC 7009 §2.1: the authorization server MUST require client
  // authentication for confidential clients and MUST authenticate clients
  // that issued access/refresh tokens. We honor that universally for the
  // reference implementation.
  const credentials = oidcTokenClientCredentials(input.request, params);
  const auth = await authenticateOidcClient({
    clientId: credentials.clientId,
    secret: credentials.secret,
    method: credentials.method,
    clients: input.clients,
    store: input.store,
    requireConfidential: false,
  });
  if (!auth.ok) {
    return json({ error: auth.error }, auth.status);
  }
  const token = params.get("token");
  if (!token) {
    return new Response(null, { status: 200 });
  }
  const authenticatedClientId = auth.client.clientId;
  // Only revoke tokens that were issued for the authenticated client. This
  // protects against a malicious client revoking another client's tokens.
  const accessRecord = await input.store.findAccessToken(token);
  if (accessRecord) {
    if (
      authenticatedClientId !== undefined &&
      accessRecord.clientId !== authenticatedClientId
    ) {
      // RFC 7009 §2.2 allows the server to return 200 for unknown tokens or
      // tokens owned by another client to avoid leaking information.
      return new Response(null, { status: 200 });
    }
    if (accessRecord.oidcProfile === "shared-account") await input.store.revokeHostedOidcGrant?.(accessRecord.sid!,Date.now());
    await input.store.deleteToken(token);
    return new Response(null, { status: 200 });
  }
  const refreshRecord = await input.store.findRefreshToken(token);
  if (refreshRecord) {
    if (
      authenticatedClientId !== undefined &&
      refreshRecord.clientId !== authenticatedClientId
    ) {
      return new Response(null, { status: 200 });
    }
    if (refreshRecord.oidcProfile === "shared-account") {
      await input.store.revokeHostedOidcGrant?.(refreshRecord.sid!,Date.now());
      await input.store.revokeRefreshChain(token);
    }
    await input.store.deleteToken(token);
    return new Response(null, { status: 200 });
  }
  const patRecord = await input.store.findPersonalAccessToken(token);
  if (patRecord) {
    // Personal access tokens are not OIDC-client-scoped; only the owning
    // subject can revoke them through the PAT endpoint. The OIDC /revoke
    // endpoint must not be a back door, so refuse to revoke PATs here.
    return new Response(null, { status: 200 });
  }
  return new Response(null, { status: 200 });
}

interface IntrospectionInput {
  issuer: string;
  request: Request;
  store: AccountsStore;
  /** Static OIDC clients are always supplied by the Accounts composition root. */
  clients: ReadonlyMap<string, OidcClientRegistration>;
  hostedAppAuthorizationClientId?: string;
  interfaceOAuthActivityValidator?: InterfaceOAuthActivityValidator;
  operations?: ControlPlaneOperations;
  resolveOperations?: ResolveControlPlaneOperations;
}

export async function handleIntrospect(input: IntrospectionInput): Promise<Response> {
  return withOAuthNoStoreHeaders(await handleIntrospectUncached(input));
}

async function handleIntrospectUncached(input: IntrospectionInput): Promise<Response> {
  const params = await readFormUrlEncoded(input.request);
  // RFC 7662 §2.1: the introspection endpoint MUST require client
  // authentication for any introspection request. Reject unauthenticated
  // calls with 401 invalid_client.
  const credentials = oidcTokenClientCredentials(input.request, params);
  const auth = await authenticateOidcClient({
    clientId: credentials.clientId,
    secret: credentials.secret,
    method: credentials.method,
    clients: input.clients,
    store: input.store,
    requireConfidential: true,
  });
  if (!auth.ok) {
    // RFC 7662 §2.2 allows responding with `{ active: false }` when the
    // request fails authentication so that introspection cannot be used as
    // a token-existence oracle. We still set 401 because the caller did not
    // authenticate. OAuth access, Interface OAuth, refresh, and personal
    // access credentials all remain undiscoverable to anonymous callers.
    return json({ error: auth.error }, auth.status);
  }
  const token = params.get("token");
  if (!token) return json({ active: false });
  const authenticatedClientId = auth.client.clientId;
  if (params.has("takosumi_proof")) {
    if (
      params.getAll("takosumi_proof").length !== 1 ||
      params.get("takosumi_proof") !== "app_authorize" ||
      params.getAll("token").length !== 1 ||
      params.getAll("token_type_hint").length !== 1 ||
      params.get("token_type_hint") !== "access_token" ||
      params.has("resource") ||
      params.has("client_id") ||
      credentials.method !== "basic" ||
      authenticatedClientId !== input.hostedAppAuthorizationClientId ||
      auth.client.profile !== "shared-account"
    ) return json({ active: false });

    // A proof is derived from the live RP access token, never from the
    // account's current generation or a refresh token. Its grant reference
    // lets the caller's Accounts composition check revocation before issuance.
    const record = await input.store.findAccessToken(token);
    const generation = record?.identityGeneration;
    if (
      !record || record.clientId !== authenticatedClientId ||
      record.oidcProfile !== "shared-account" || !record.sid ||
      typeof generation !== "number" || !Number.isSafeInteger(generation) || generation < 0 ||
      record.expiresAt <= Date.now() ||
      !(await hostedGrantIsActive({ store: input.store, record, client: auth.client, issuer: input.issuer })) ||
      record.expiresAt <= Date.now()
    ) return json({ active: false });

    return json({
      ...introspectionBody(record, "oauth_access"),
      takosumi_app_authorization: {
        issuer: input.issuer,
        session_id: record.sid,
        identity_generation: generation,
      },
    });
  }
  const requestedResource = params.get("resource");

  const accessRecord = await findActiveAccessToken({
    store: input.store,
    token,
    ...(input.interfaceOAuthActivityValidator
      ? {
          interfaceOAuthActivityValidator:
            input.interfaceOAuthActivityValidator,
        }
      : {}),
  });
  if (accessRecord) {
    if (auth.client.profile === "shared-account" && accessRecord.oidcProfile !== "shared-account") return json({active:false});
    if (!(await hostedGrantIsActive({store:input.store,record:accessRecord,client:auth.client,issuer:input.issuer}))) return json({active:false});
    const interfaceOAuth = isInterfaceOAuthRole(accessRecord.role);
    // Ordinary OAuth tokens remain client-owned. Interface invocation tokens
    // are resource-owned: a confidential Accounts client may introspect them
    // only when it supplies the exact resource audience it is serving.
    if (interfaceOAuth) {
      if (
        !requestedResource ||
        !accessRecord.audience ||
        requestedResource !== accessRecord.audience
      ) {
        return json({ active: false });
      }
    } else if (accessRecord.clientId !== authenticatedClientId) {
      return json({ active: false });
    }
    let liveClaims: { workspaceId?: string; role?: ControlWorkspaceRole; appRole?: AppRole } | undefined;
    if (!interfaceOAuth) {
      const operations = await operationsForLiveGrant({
        operations: input.operations,
        resolveOperations: input.resolveOperations,
        required:
          auth.client.capsuleId !== undefined ||
          accessRecord.workspaceId !== undefined,
      });
      const liveGrant = await validateOidcLiveGrant({
        store: input.store,
        operations,
        client: auth.client,
        scope: accessRecord.scope,
        takosumiSubject: accessRecord.takosumiSubject,
        capsuleId: accessRecord.capsuleId,
        workspaceId: accessRecord.workspaceId,
      });
      if (!liveGrant.ok) return json({ active: false });
      liveClaims = liveGrant;
    }
    return json(observedIntrospectionBody(introspectionBody(accessRecord, "oauth_access", liveClaims)));
  }
  const refreshRecord = await input.store.findRefreshToken(token);
  if (refreshRecord) {
    if (refreshRecord.clientId !== authenticatedClientId) {
      return json({ active: false });
    }
    if (!(await hostedGrantIsActive({store:input.store,record:refreshRecord,client:auth.client,issuer:input.issuer})) || refreshRecord.expiresAt <= Date.now() || (refreshRecord.oidcProfile === "shared-account" && (await input.store.getRefreshChainChild(token) !== undefined || await input.store.isRefreshRootRevoked(token)))) return json({active:false});
    if (refreshRecord.oidcProfile !== "shared-account" && !await accountAuthenticationGenerationMatches(input.store, refreshRecord.takosumiSubject, refreshRecord.identityGeneration)) return json({ active: false });
    const operations = await operationsForLiveGrant({
      operations: input.operations,
      resolveOperations: input.resolveOperations,
      required:
        auth.client.capsuleId !== undefined ||
        refreshRecord.workspaceId !== undefined,
    });
    const liveGrant = await validateOidcLiveGrant({
      store: input.store,
      operations,
      client: auth.client,
      scope: refreshRecord.scope,
      takosumiSubject: refreshRecord.takosumiSubject,
      capsuleId: refreshRecord.capsuleId,
      workspaceId: refreshRecord.workspaceId,
    });
    if (!liveGrant.ok) return json({ active: false });
    return json(
      observedIntrospectionBody(introspectionBody(refreshRecord, "refresh_token", liveGrant)),
    );
  }
  if (auth.client.profile === "shared-account") return json({active:false});
  const patRecord = await input.store.findPersonalAccessToken(token);
  if (patRecord) {
    if (!personalAccessTokenIsActive(patRecord, Date.now())) {
      return json({ active: false });
    }
    await input.store.recordPersonalAccessTokenUsed(
      patRecord.tokenId,
      Date.now(),
    );
    const operations = await operationsForLiveGrant({
      operations: input.operations,
      resolveOperations: input.resolveOperations,
      required: patRecord.workspaceId !== undefined,
    });
    const liveRole = await introspectionWorkspaceRole(
      operations,
      patRecord.workspaceId,
      patRecord.subject,
    );
    if (patRecord.workspaceId !== undefined && !liveRole) {
      return json({ active: false });
    }
    return json(
      observedIntrospectionBody(
        personalAccessTokenIntrospectionBody(patRecord, input.issuer, liveRole),
        authenticatedClientId,
      ),
    );
  }
  return json({ active: false });
}

export function includesScope(scope: string, required: string): boolean {
  return scope.split(/\s+/).includes(required);
}

async function isPkceVerifierValid(
  record: AuthorizationCodeRecord,
  verifier: string | null,
): Promise<boolean> {
  if (!record.codeChallenge) return false;
  if (!verifier) return false;
  // Only S256 is supported. Plain (and any other method) is rejected
  // explicitly as defense-in-depth even if a migrated record still
  // carries it.
  if (record.codeChallengeMethod !== "S256") return false;
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(verifier),
  );
  return constantTimeEqual(
    base64UrlEncodeBytes(new Uint8Array(digest)),
    record.codeChallenge,
  );
}

/**
 * Reports a compatibility Workspace claim the moment it is emitted (TASK-0118
 * Phase 9). Only the surface, the registered client and which companion
 * claims were present are reported; never a Workspace, subject or token. The
 * client id identifies an app integration or installation (a Capsule public
 * client is per installation), not a person.
 */
function observeLegacyWorkspaceClaims(
  surface: LegacyWorkspaceClaimSurface,
  clientId: string | undefined,
  takosumi: unknown,
  memberships: boolean,
): void {
  if (typeof takosumi !== "object" || takosumi === null) return;
  const claims = takosumi as Record<string, unknown>;
  if (typeof claims.workspace_id !== "string") return;
  reportLegacyWorkspaceClaim({
    surface,
    ...(clientId !== undefined ? { clientId } : {}),
    capsuleBound: typeof claims.capsule_id === "string",
    appRole: typeof claims.app_role === "string",
    memberships,
  });
}

/**
 * Reports the Workspace claim of an introspection response. An OAuth token
 * names its own client; a personal access token names only the fixed
 * `takosumi-accounts-pat`, so for it the client that receives the claim is the
 * authenticated introspecting client (a resource server such as an installed
 * app). Workspace-bound PATs may never expire, so introspection is where they
 * keep reading the claim long after they were created.
 */
function observedIntrospectionBody(
  body: Record<string, unknown>,
  introspectingClientId?: string,
): Record<string, unknown> {
  const personalAccess = body.token_use === "personal_access";
  observeLegacyWorkspaceClaims(
    body.token_use === "interface_oauth"
      ? "interface_oauth_introspection"
      : personalAccess
        ? "personal_access_introspection"
        : "introspection",
    personalAccess
      ? introspectingClientId
      : typeof body.client_id === "string" ? body.client_id : undefined,
    body.takosumi,
    false,
  );
  return body;
}

function introspectionBody(
  record: TokenRecord,
  ordinaryTokenUse: "oauth_access" | "refresh_token",
  liveClaims?: { workspaceId?: string; role?: string; appRole?: AppRole },
): Record<string, unknown> {
  if (record.expiresAt < Date.now()) {
    return { active: false };
  }
  const interfaceOAuth = isInterfaceOAuthRole(record.role);
  return {
    active: true,
    token_use: interfaceOAuth ? (record.appDataAuthority ? "interface_app_data" : "interface_oauth") : ordinaryTokenUse,
    client_id: record.clientId,
    sub: record.subject,
    aud: record.audience ?? record.clientId,
    scope: record.scope,
    ...(interfaceOAuth
      ? {
          takosumi: {
            ...(!record.appDataAuthority && record.workspaceId ? { workspace_id: record.workspaceId } : {}),
            ...(record.capsuleId ? { capsule_id: record.capsuleId } : {}),
            ...(record.appDataAuthority ? { app_data: record.appDataAuthority } : {}),
            interface_id: record.interfaceId,
            interface_binding_id: record.interfaceBindingId,
            interface_resolved_revision: record.interfaceResolvedRevision,
          },
        }
      : record.capsuleId || liveClaims?.workspaceId
        ? {
            takosumi: {
              ...(record.capsuleId ? { capsule_id: record.capsuleId } : {}),
              ...(liveClaims?.workspaceId
                ? { workspace_id: liveClaims.workspaceId }
                : {}),
              ...(liveClaims?.role ? { role: liveClaims.role } : {}),
              ...(liveClaims?.appRole ? { app_role: liveClaims.appRole } : {}),
            },
          }
        : {}),
    exp: Math.floor(record.expiresAt / 1000),
  };
}

async function introspectionWorkspaceRole(
  operations: ControlPlaneOperations | undefined,
  workspaceId: string | undefined,
  subject: string | undefined,
): Promise<string | undefined> {
  if (!operations || !workspaceId || !subject) return undefined;
  try {
    const workspace = await operations.workspaces.getWorkspace(workspaceId);
    if (workspace.ownerUserId === subject) return "owner";
    const member = (await operations.members.listMembers(workspaceId)).find(
      (candidate) =>
        candidate.accountId === subject && candidate.status === "active",
    );
    if (!member) return undefined;
    const recognizedRoles = [
      "owner",
      "admin",
      "member",
      "viewer",
    ] as const satisfies readonly ControlWorkspaceRole[];
    return recognizedRoles.find((role) => member.roles.includes(role));
  } catch {
    return undefined;
  }
}

function hostedAuthorizeError(redirectUri: string,state: string|null,error: string): Response {
  const url = new URL(redirectUri); url.searchParams.set("error",error);
  if (state) url.searchParams.set("state",state);
  return Response.redirect(url,302);
}
function hostedConsentPage(
  request: Request,
  url: URL,
  transaction: string,
  client: ResolvedOidcClient,
  scope: string,
  redirectUri: string,
): Response {
  const language = authLanguage(request);
  const ja = language === "ja";
  const nonce = base64UrlEncodeBytes(crypto.getRandomValues(new Uint8Array(16)));
  const redirect = new URL(redirectUri);
  const stage = url.origin === "https://auth-staging.takos.jp";
  const stageClientName = stage ? stagingSignInProduct(client.clientId) : undefined;
  const name = stageClientName ?? client.displayName ?? client.clientId;
  const scopes = NATIVE_CONSENT_COPY[language].scopes;
  const permissions = scope.split(/\s+/u).filter(Boolean).map((item) =>
    `<li>${escapeAuthHtml(Object.hasOwn(scopes, item) ? scopes[item]! : item)}</li>`).join("");
  const title = stageClientName ? authSignInTitle(language, stageClientName) : NATIVE_CONSENT_COPY[language].title(name);
  const body = `<ul class="auth-permissions" aria-label="${ja ? "共有される情報" : "Information to share"}">${permissions}</ul>` +
    `<dl class="auth-context"><dt>${ja ? "戻り先" : "Returns to"}</dt><dd>${escapeAuthHtml(redirect.host)}</dd></dl>` +
    `<form method="post" action="${escapeAuthHtml(url.pathname + url.search)}"><input type="hidden" name="consent_transaction" value="${escapeAuthHtml(transaction)}">` +
    `<div class="actions"><button class="auth-button auth-button--primary" type="submit" name="approve" value="yes">${ja ? "許可して続ける" : "Allow and continue"}</button></div></form>`;
  return new Response(authPage({ language, nonce, issuer: url.origin, title, body, ...(stage ? { badge: ja ? "ステージング" : "Staging" } : {}) }), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-language": language,
      "cache-control": "no-store",
      // form-action also governs the redirect that answers the POST.
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self' ${redirect.origin}; frame-ancestors 'none'; base-uri 'none'`,
      // Keep the issuer Origin on the POST without sending the Referer cross-origin.
      "referrer-policy": "same-origin",
    },
  });
}

function hostedRecordMetadata(record: {
  identityGeneration?: number; issuer?: string; oidcProfile?: "shared-account"; authTime?: number; sid?: string; issuerSessionId?: string; nonce?: string; familyStartedAt?: number; familyExpiresAt?: number;
}): Partial<TokenRecord> {
  return record.oidcProfile === "shared-account" ? {identityGeneration:record.identityGeneration,issuer:record.issuer,oidcProfile:record.oidcProfile,authTime:record.authTime,sid:record.sid,issuerSessionId:record.issuerSessionId,nonce:record.nonce,familyStartedAt:record.familyStartedAt,familyExpiresAt:record.familyExpiresAt} : (record.identityGeneration ?? 0) > 0 ? { identityGeneration: record.identityGeneration } : {};
}
async function hostedEmailVerified(store: AccountsStore, account: TakosumiAccountRecord|undefined): Promise<boolean> {
  if (!account?.email || account.emailVerified !== true) return false;
  const proof = await store.findAccountEmailProof?.(account.subject);
  return !!proof && proof.address === account.email && proof.observedAt <= Date.now() && proof.validUntil > Date.now();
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

const NATIVE_CONSENT_TRANSACTION_PREFIX = "ncons_";
const NATIVE_CONSENT_TTL_MS = 10 * 60 * 1000;
const NATIVE_CONSENT_SINGLE_PARAMETERS = [
  "response_type", "client_id", "redirect_uri", "scope", "state", "nonce",
  "code_challenge", "code_challenge_method", "prompt", "response_mode",
] as const;
const NATIVE_CONSENT_REJECTED_PARAMETERS = [
  "request", "request_uri", "claims", "resource", "audience", "workspace_id",
] as const;

/**
 * Native consent clients use a narrow authorize request: the consent screen
 * describes exactly the account-wide scope that will be issued, so request
 * objects, Workspace binding, resource indicators and duplicated parameters
 * are refused instead of silently changing what the user approved.
 */
function nativeConsentRequestProblem(
  parameters: URLSearchParams,
  codeChallenge: string,
  requestedScope: string,
): string | undefined {
  if (NATIVE_CONSENT_SINGLE_PARAMETERS.some((name) => parameters.getAll(name).length > 1)) {
    return "authorize parameters must not repeat";
  }
  if (NATIVE_CONSENT_REJECTED_PARAMETERS.some((name) => parameters.has(name))) {
    return "this client accepts only the plain authorization code request";
  }
  const responseMode = parameters.get("response_mode");
  if (responseMode !== null && responseMode !== "query") return "response_mode must be query";
  const state = parameters.get("state");
  if (!state || state.length > 512) return "state is required and must be at most 512 characters";
  const nonce = parameters.get("nonce");
  if (nonce !== null && (nonce.length === 0 || nonce.length > 512)) return "nonce must be at most 512 characters";
  if (requestedScope.length > 1024) return "scope is too long";
  // S256 of a 32-byte or longer verifier is always 43 base64url characters.
  if (!/^[A-Za-z0-9_-]{43}$/u.test(codeChallenge)) return "code_challenge must be an S256 challenge";
  // Fresh re-authentication (prompt=login, max_age) is not implemented for
  // these clients, so it is refused instead of being silently ignored.
  if (parameters.has("max_age")) return "max_age is not supported for this client";
  const prompts = (parameters.get("prompt") ?? "").split(/\s+/u).filter(Boolean);
  if (prompts.some((prompt) => !["none", "consent"].includes(prompt)) || (prompts.includes("none") && prompts.length > 1)) {
    return "prompt is not supported";
  }
  return undefined;
}

/**
 * Consent step for native public clients. GET renders the screen and records a
 * short single-use transaction bound to this browser session and to the exact
 * authorize request; the same-origin POST consumes it. Returns undefined when
 * the user approved and the caller may issue the code.
 */
async function handleNativeConsentStep(input: {
  issuer?: string;
  request: Request;
  url: URL;
  store: AccountsStore;
  client: ResolvedOidcClient;
  redirectUri: string;
  scope: string;
  codeChallenge: string;
  codeChallengeMethod: string;
  session: { subject: TakosumiSubject; sessionId: string };
}): Promise<Response | undefined> {
  const state = input.url.searchParams.get("state");
  const nonce = input.url.searchParams.get("nonce") ?? undefined;
  const policyHash = await nativeConsentPolicyHash(input.url, input.scope);
  const sessionHash = await sha256Text(`takosumi-native-consent-session:${input.session.sessionId}`);
  if (input.request.method === "GET") {
    const transaction = hostedOpaqueId(NATIVE_CONSENT_TRANSACTION_PREFIX);
    await input.store.saveAuthorizationCode(transaction, {
      clientId: input.client.clientId,
      redirectUri: input.redirectUri,
      scope: input.scope,
      subject: input.session.subject,
      takosumiSubject: input.session.subject,
      nonce,
      codeChallenge: input.codeChallenge,
      codeChallengeMethod: input.codeChallengeMethod,
      authorizationPolicyHash: policyHash,
      authorizationSessionHash: sessionHash,
      expiresAt: Date.now() + NATIVE_CONSENT_TTL_MS,
    });
    const account = await input.store.findAccount(input.session.subject);
    return nativeConsentPage({
      url: input.url,
      issuer: input.issuer ?? input.url.origin,
      request: input.request,
      transaction,
      client: input.client,
      scope: input.scope,
      redirectUri: input.redirectUri,
      accountLabel: account?.email ?? account?.displayName,
    });
  }
  if (input.request.method !== "POST") return json({ error: "invalid_request" }, 400);
  const issuerOrigin = new URL(input.issuer ?? input.url.origin).origin;
  if (input.request.headers.get("origin") !== issuerOrigin || input.request.headers.has("authorization")) {
    return json({ error: "invalid_request" }, 403);
  }
  const form = await readFormUrlEncoded(input.request);
  const transaction = form.get("consent_transaction");
  const decision = form.get("decision");
  if (
    [...form.keys()].some((key) => key !== "consent_transaction" && key !== "decision") ||
    form.getAll("consent_transaction").length !== 1 || form.getAll("decision").length !== 1 ||
    (decision !== "approve" && decision !== "deny") ||
    !transaction?.startsWith(NATIVE_CONSENT_TRANSACTION_PREFIX)
  ) {
    return json({ error: "invalid_request" }, 400);
  }
  // Single use: a replayed or stale form never reaches code issuance.
  const record = await input.store.consumeAuthorizationCode(transaction);
  // The transaction is bound to the session that rendered the page: a POST
  // carrying another (or a rotated) session cookie is refused. This reads the
  // request-scoped session, so it does not observe a sign-out that lands
  // during this same request.
  const current = await requireAccountSession({ request: input.request, store: input.store });
  if (
    !record || record.expiresAt <= Date.now() ||
    !current.ok || current.sessionId !== input.session.sessionId || current.subject !== input.session.subject ||
    record.clientId !== input.client.clientId || record.redirectUri !== input.redirectUri ||
    record.scope !== input.scope || record.subject !== input.session.subject ||
    (record.nonce ?? undefined) !== nonce ||
    record.codeChallenge !== input.codeChallenge || record.codeChallengeMethod !== input.codeChallengeMethod ||
    record.authorizationPolicyHash !== policyHash || record.authorizationSessionHash !== sessionHash
  ) {
    return json({ error: "invalid_request" }, 400);
  }
  if (decision === "deny") {
    return nativeAuthorizeError(input.redirectUri, state, "access_denied", input.issuer ?? input.url.origin);
  }
  return undefined;
}

/** Binds every authorize parameter, so approving one request cannot authorize another. */
async function nativeConsentPolicyHash(url: URL, scope: string): Promise<string> {
  const parameters = new URLSearchParams(url.search);
  parameters.set("scope", scope);
  const policy = [...parameters].sort(([leftKey, leftValue], [rightKey, rightValue]) =>
    leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0
  );
  return sha256Text(JSON.stringify(["native-consent-policy@v1", url.pathname, policy]));
}

function nativeAuthorizeError(redirectUri: string, state: string | null, error: string, issuer: string): Response {
  const url = new URL(redirectUri);
  url.searchParams.set("error", error);
  if (state) url.searchParams.set("state", state);
  url.searchParams.set("iss", issuer);
  return Response.redirect(url, 302);
}

/** True for consent transactions that must never be redeemed at the token endpoint. */
function isNativeConsentTransaction(code: string): boolean {
  return code.startsWith(NATIVE_CONSENT_TRANSACTION_PREFIX);
}

const NATIVE_CONSENT_COPY = {
  ja: {
    lang: "ja",
    title: (client: string) => `${client} のアクセス許可`,
    account: "アカウント",
    scopes: {
      openid: "アカウントを識別する",
      profile: "名前とプロフィール画像を見る",
      email: "メールアドレスを見る",
      offline_access: "ログイン状態を維持する",
      "capsules:read": "アプリ、Run、状態を見る",
      "capsules:write": "このアカウントでTakosumiを操作する（アプリの変更、Runの承認と取り消し、接続・ソース・スペースの変更など）",
    } as Record<string, string>,
    warning: "心当たりがない場合は、許可しないでください。",
    returnsTo: "戻り先",
    approve: "許可する",
    deny: "許可しない",
  },
  en: {
    lang: "en",
    title: (client: string) => `Access for ${client}`,
    account: "Account",
    scopes: {
      openid: "Identify your account",
      profile: "See your name and profile picture",
      email: "See your email address",
      offline_access: "Stay signed in on this device",
      "capsules:read": "See your apps, Runs and their state",
      "capsules:write": "Act on Takosumi as this account (change apps, approve and cancel Runs, and change connections, sources and workspaces)",
    } as Record<string, string>,
    warning: "If you did not request this, choose Don't allow.",
    returnsTo: "Returns to",
    approve: "Allow",
    deny: "Don't allow",
  },
} as const;

function nativeConsentPage(input: {
  url: URL;
  issuer: string;
  request: Request;
  transaction: string;
  client: ResolvedOidcClient;
  scope: string;
  redirectUri: string;
  accountLabel?: string;
}): Response {
  const escape = escapeAuthHtml;
  const language = authLanguage(input.request);
  const copy = NATIVE_CONSENT_COPY[language];
  const client = input.client.displayName ?? input.client.clientId;
  const scopes = [...new Set(input.scope.split(/\s+/u).filter(Boolean))];
  const nonce = base64UrlEncodeBytes(crypto.getRandomValues(new Uint8Array(16)));
  const redirect = new URL(input.redirectUri);
  // form-action also governs the redirect that answers the POST. A custom
  // scheme has an opaque origin, so name it as a scheme source.
  const redirectSource = redirect.protocol === "https:" || redirect.protocol === "http:"
    ? redirect.origin
    : /^[a-z][a-z0-9+.-]*:$/u.test(redirect.protocol) ? redirect.protocol : "'none'";
  const body =
    `<ul class="auth-permissions">${scopes.map((scope) => `<li>${escape(Object.hasOwn(copy.scopes, scope) ? copy.scopes[scope]! : scope)}</li>`).join("")}</ul>` +
    `<dl class="auth-context">${input.accountLabel ? `<dt>${escape(copy.account)}</dt><dd>${escape(input.accountLabel)}</dd>` : ""}<dt>${escape(copy.returnsTo)}</dt><dd>${escape(input.redirectUri)}</dd></dl>` +
    `<p class="warn">${escape(copy.warning)}</p>` +
    `<form method="post" action="${escape(input.url.pathname + input.url.search)}"><input type="hidden" name="consent_transaction" value="${escape(input.transaction)}">` +
    `<div class="actions"><button class="auth-button" type="submit" name="decision" value="deny">${escape(copy.deny)}</button><button class="auth-button auth-button--primary" type="submit" name="decision" value="approve">${escape(copy.approve)}</button></div></form>`;
  return new Response(authPage({ language, nonce, issuer: input.issuer, title: copy.title(client), body }), {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self' ${redirectSource}; frame-ancestors 'none'; base-uri 'none'`,
      "x-frame-options": "DENY",
      // Keep the issuer Origin on the POST while hiding the URL from other origins.
      "referrer-policy": "same-origin",
      "content-language": copy.lang,
    },
  });
}

/** Bind all query extensions too, so a future authorize option cannot bypass consent custody. */
async function hostedAuthorizationPolicyHash(url: URL, scope: string, includeReauth: boolean): Promise<string> {
  const parameters = new URLSearchParams(url.search);
  parameters.set("scope",scope);
  if (parameters.has("prompt")) parameters.set("prompt",[...new Set((parameters.get("prompt") ?? "").split(/\s+/u).filter(Boolean))].sort().join(" "));
  if (parameters.has("max_age")) parameters.set("max_age",String(Number(parameters.get("max_age"))));
  if (!includeReauth) parameters.delete("reauth");
  const policy = [...parameters].sort(([leftKey,leftValue],[rightKey,rightValue])=>(leftKey < rightKey ? -1 : leftKey > rightKey ? 1 : leftValue < rightValue ? -1 : leftValue > rightValue ? 1 : 0));
  return sha256Text(JSON.stringify(["hosted-authorization-policy@v1",url.origin,url.pathname,policy]));
}
