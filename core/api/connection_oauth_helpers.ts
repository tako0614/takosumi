import type { CreateConnectionRequest } from "@takosumi/internal/deploy-control-api";
import type { ConnectionOAuthDescriptor } from "./connection_oauth_ports.ts";
import { constantTimeEqualsString } from "takosumi-contract/internal/crypto";
import { OpenTofuControllerError } from "../domains/deploy-control/errors.ts";
import {
  assertWorkspaceManagementAuthorityInput,
  type WorkspaceManagementAuthority,
} from "../domains/deploy-control/store.ts";
import type {
  ConnectionOAuthCallbackInput,
  ConnectionOAuthCompletion,
  ConnectionOAuthHelper,
  ConnectionOAuthHelpers,
  ConnectionOAuthStartInput,
  ConnectionOAuthStartResponse,
} from "./deploy_control_shared.ts";

interface OAuthProviderConfig extends ConnectionOAuthDescriptor {
  readonly stateSecret: string;
}

interface SignedOAuthState {
  readonly helperId: string;
  /** Bind the consent request to the helper configuration used to complete it. */
  readonly configurationDigest?: string;
  /** Independent browser-bound attempts remain distinct within the same tick. */
  readonly nonce?: string;
  readonly expiresAt: number;
  readonly body: ConnectionOAuthStartInput["body"];
  /** Private Workspace admission tuple captured before OAuth preparation. */
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  /**
   * Authenticated account subject of the caller that started the flow,
   * captured at `start` time and protected by the state HMAC. The cross-site
   * callback authorizes against this (it has no session cookie). Optional so a
   * previously-issued (legacy) state still verifies, but the dashboard callback
   * refuses to mint when it is absent.
   */
  readonly subject?: string;
}

export interface ConnectionOAuthHelperComposition {
  /** Host-owned HMAC secret for short-lived OAuth state. */
  readonly stateSecret?: string;
  /** Complete host-installed helper descriptor set. */
  readonly descriptors: readonly ConnectionOAuthDescriptor[];
}

/**
 * Build the provider-neutral OAuth engine from an explicit host contribution.
 * Core never discovers vendor descriptors from environment variables.
 */
export function createConnectionOAuthHelpers(
  composition: ConnectionOAuthHelperComposition,
  fetchImpl: typeof fetch = fetch,
): ConnectionOAuthHelpers | undefined {
  const stateSecret = composition.stateSecret?.trim();
  if (!stateSecret) return undefined;
  const helpers: Record<string, ConnectionOAuthHelper> = {};
  for (const descriptor of composition.descriptors) {
    const helperId = descriptor.id.trim();
    if (!helperId) {
      throw new Error("Connection OAuth helper id must be non-empty");
    }
    if (helpers[helperId]) {
      throw new Error(`duplicate Connection OAuth helper id: ${helperId}`);
    }
    helpers[helperId] = createOAuthHelperFromConfig(
      { ...descriptor, id: helperId, stateSecret },
      fetchImpl,
    );
  }
  return Object.keys(helpers).length > 0 ? helpers : undefined;
}

function createOAuthHelperFromConfig(
  config: OAuthProviderConfig,
  fetchImpl: typeof fetch,
): ConnectionOAuthHelper {
  return {
    providerSource: config.providerSource,
    ...(config.browserBindingRequired ? { browserBindingRequired: true } : {}),
    credentialRecipe: config.credentialRecipe,
    ...(config.setupFields ? { setupFields: config.setupFields } : {}),
    start: async (input) => startOAuth(config, input),
    complete: async (input) => completeOAuth(config, input, fetchImpl),
  };
}

async function startOAuth(
  config: OAuthProviderConfig,
  input: ConnectionOAuthStartInput,
): Promise<ConnectionOAuthStartResponse> {
  if (input.body.scope === "personal" && (
    input.body.workspaceId !== undefined ||
    !input.body.subject ||
    input.body.ownerAccountId !== input.body.subject ||
    input.expectedWorkspaceManagementAuthority !== undefined
  )) {
    throw new OpenTofuControllerError("invalid_argument", "invalid personal OAuth state");
  }
  const expectedWorkspaceManagementAuthority =
    input.expectedWorkspaceManagementAuthority;
  if (expectedWorkspaceManagementAuthority !== undefined) {
    try {
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        input.body.workspaceId ?? "",
      );
    } catch {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "OAuth Workspace management authority is invalid",
      );
    }
  }
  const expiresAt = Date.now() + 10 * 60 * 1000;
  const reserved = new Set(["response_type", "client_id", "redirect_uri", "state", "scope", "code_challenge", "code_challenge_method"]);
  if (Object.keys(config.authorizationParams ?? {}).some((key) => reserved.has(key))) {
    throw new OpenTofuControllerError("invalid_argument", "OAuth authorization parameters override required fields");
  }
  const state = await signState(
    {
      helperId: config.id,
      configurationDigest: await oauthConfigurationDigest(config),
      ...(config.browserBindingRequired ? { nonce: crypto.randomUUID() } : {}),
      expiresAt,
      body: input.body,
      ...(expectedWorkspaceManagementAuthority
        ? {
            expectedWorkspaceManagementAuthority: structuredClone(
              expectedWorkspaceManagementAuthority,
            ),
          }
        : {}),
      // Bind the OAuth state to the authenticated subject so the cross-site
      // callback can authorize from the signed state alone (no session cookie).
      ...(input.body.subject ? { subject: input.body.subject } : {}),
    },
    config.stateSecret,
  );
  const redirectUri = input.body.redirectUri ?? config.redirectUri;
  const url = new URL(config.authorizationUrl);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  if (config.pkce) {
    const verifier = await hmac(`pkce:${state}`, config.stateSecret);
    url.searchParams.set("code_challenge_method", "S256");
    url.searchParams.set("code_challenge", base64UrlEncode(new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)),
    )));
  }
  if (config.scopes.length > 0) {
    url.searchParams.set("scope", config.scopes.join(" "));
  }
  for (const [key, value] of Object.entries(config.authorizationParams ?? {})) {
    url.searchParams.set(key, value);
  }
  return {
    authorizationUrl: url.toString(),
    state,
    expiresAt: new Date(expiresAt).toISOString(),
  };
}

async function completeOAuth(
  config: OAuthProviderConfig,
  input: ConnectionOAuthCallbackInput,
  fetchImpl: typeof fetch,
): Promise<ConnectionOAuthCompletion> {
  const state = await verifyState(input.state, config.stateSecret);
  if (state.helperId !== config.id) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "OAuth state helper id does not match callback route",
    );
  }
  if (state.expiresAt < Date.now()) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "OAuth state expired",
    );
  }
  if (typeof state.configurationDigest !== "string" ||
    !constantTimeEqualsString(state.configurationDigest, await oauthConfigurationDigest(config))) {
    throw new OpenTofuControllerError("failed_precondition", "OAuth configuration changed; reconnect the provider");
  }
  if (state.body.scope === "personal" && (
    state.body.workspaceId !== undefined ||
    !state.subject ||
    state.body.subject !== state.subject ||
    state.body.ownerAccountId !== state.subject ||
    state.expectedWorkspaceManagementAuthority !== undefined
  )) {
    throw new OpenTofuControllerError("invalid_argument", "invalid personal OAuth state");
  }
  const redirectUri = state.body.redirectUri ?? config.redirectUri;
  const tokenResponse = await exchangeCode(
    config,
    input.code,
    redirectUri,
    fetchImpl,
    input.state,
  );
  const values = valuesFromTokenResponse(config, tokenResponse, state.body.scopeHints);
  if (state.expectedWorkspaceManagementAuthority !== undefined) {
    try {
      assertWorkspaceManagementAuthorityInput(
        state.expectedWorkspaceManagementAuthority,
        state.body.workspaceId ?? "",
      );
    } catch {
      throw new OpenTofuControllerError("invalid_argument", "invalid OAuth state");
    }
  }
  const request: CreateConnectionRequest = {
    ...(state.body.workspaceId ? { workspaceId: state.body.workspaceId } : {}),
    provider: config.providerSource,
    credentialRecipe: config.credentialRecipe,
    materialization: "oauth",
    ...(state.body.displayName ? { displayName: state.body.displayName } : {}),
    ...(state.body.scope ? { scope: state.body.scope } : {}),
    ...(state.body.ownerAccountId ? { ownerAccountId: state.body.ownerAccountId } : {}),
    ...(state.body.scopeHints ? { scopeHints: state.body.scopeHints } : {}),
    ...(state.body.expiresAt ? { expiresAt: state.body.expiresAt } : {}),
    values,
  };
  // Surface the HMAC-signed subject so the cross-site callback can authorize
  // the mint against the account that actually started the flow. Prefer the
  // top-level signed `subject`; fall back to a subject the caller threaded
  // through `body` for older states.
  const subject = state.subject ?? state.body.subject;
  return {
    request,
    ...(subject ? { subject } : {}),
    ...(state.expectedWorkspaceManagementAuthority
      ? {
          expectedWorkspaceManagementAuthority:
            structuredClone(state.expectedWorkspaceManagementAuthority),
        }
      : {}),
  };
}

async function oauthConfigurationDigest(config: OAuthProviderConfig): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify({
    providerSource: config.providerSource,
    credentialRecipe: [config.credentialRecipe.id, config.credentialRecipe.authMode, config.credentialRecipe.secretPartition],
    clientId: config.clientId,
    authorizationUrl: config.authorizationUrl,
    tokenUrl: config.tokenUrl,
    redirectUri: config.redirectUri,
    scopes: [...new Set(config.scopes)].sort(),
    authorizationParams: Object.entries(config.authorizationParams ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0),
    pkce: config.pkce === true,
    browserBindingRequired: config.browserBindingRequired === true,
  }));
  // Host client-secret rotation is deliberately not part of the consent identity.
  return base64UrlEncode(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
}

async function exchangeCode(
  config: OAuthProviderConfig,
  code: string,
  redirectUri: string,
  fetchImpl: typeof fetch,
  state: string,
): Promise<Record<string, unknown>> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: config.clientId,
    redirect_uri: redirectUri,
  });
  if (config.clientSecret) body.set("client_secret", config.clientSecret);
  if (config.pkce) body.set("code_verifier", await hmac(`pkce:${state}`, config.stateSecret));
  const response = await fetchImpl(config.tokenUrl, {
    method: "POST",
    headers: {
      accept: "application/json",
      "content-type": "application/x-www-form-urlencoded",
    },
    body,
  });
  if (!response.ok) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `OAuth token exchange failed with status ${response.status}`,
    );
  }
  const json = await response.json();
  if (!isRecord(json)) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "OAuth token response was not an object",
    );
  }
  return json;
}

function valuesFromTokenResponse(
  config: OAuthProviderConfig,
  tokenResponse: Record<string, unknown>,
  scopeHints?: ConnectionOAuthStartInput["body"]["scopeHints"],
): Readonly<Record<string, string>> {
  let mapped: Readonly<Record<string, string>>;
  try {
    mapped = config.mapTokenResponse({
      tokenResponse,
      helperId: config.id,
      clientId: config.clientId,
      ...(scopeHints ? { scopeHints } : {}),
      ...(config.clientSecret ? { clientSecret: config.clientSecret } : {}),
    });
  } catch (error) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      error instanceof Error && error.message.trim() !== ""
        ? error.message
        : `OAuth token response mapping failed for helper ${config.id}`,
    );
  }
  const entries = Object.entries(mapped);
  if (
    entries.length === 0 ||
    entries.some(
      ([key, value]) =>
        key.trim() === "" || typeof value !== "string" || value.length === 0,
    )
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `OAuth token response mapping for helper ${config.id} returned invalid connection values`,
    );
  }
  return Object.fromEntries(entries);
}

async function signState(
  state: SignedOAuthState,
  secret: string,
): Promise<string> {
  const payload = base64UrlEncode(
    new TextEncoder().encode(JSON.stringify(state)),
  );
  const signature = await hmac(payload, secret);
  return `${payload}.${signature}`;
}

async function verifyState(
  token: string,
  secret: string,
): Promise<SignedOAuthState> {
  const [payload, signature, extra] = token.split(".");
  if (!payload || !signature || extra !== undefined) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "invalid OAuth state",
    );
  }
  const expected = await hmac(payload, secret);
  if (!constantTimeEqualsString(signature, expected)) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "invalid OAuth state",
    );
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(base64UrlDecode(payload)));
  } catch {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "invalid OAuth state",
    );
  }
  if (!isSignedOAuthState(parsed)) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "invalid OAuth state",
    );
  }
  return parsed;
}

async function hmac(payload: string, secret: string): Promise<string> {
  const key = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign(
    "HMAC",
    key,
    new TextEncoder().encode(payload),
  );
  return base64UrlEncode(new Uint8Array(signature));
}

function base64UrlEncode(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/u, "");
}

function base64UrlDecode(value: string): Uint8Array {
  const padded = value
    .replaceAll("-", "+")
    .replaceAll("_", "/")
    .padEnd(Math.ceil(value.length / 4) * 4, "=");
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) {
    bytes[index] = binary.charCodeAt(index);
  }
  return bytes;
}

function isSignedOAuthState(value: unknown): value is SignedOAuthState {
  if (!isRecord(value)) return false;
  return (
    typeof value.helperId === "string" &&
    value.helperId.trim() !== "" &&
    typeof value.expiresAt === "number" &&
    isRecord(value.body) &&
    (value.expectedWorkspaceManagementAuthority === undefined ||
      isWorkspaceManagementAuthority(value.expectedWorkspaceManagementAuthority))
  );
}

function isWorkspaceManagementAuthority(
  value: unknown,
): value is WorkspaceManagementAuthority {
  if (!isRecord(value)) return false;
  const managementEpoch = value.managementEpoch;
  return (
    typeof value.workspaceId === "string" &&
    value.workspaceId.trim() !== "" &&
    value.managementState === "active" &&
    typeof managementEpoch === "number" &&
    Number.isSafeInteger(managementEpoch) &&
    managementEpoch >= 1
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
