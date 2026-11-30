import { authenticatePasskey, registerPasskeyCredential } from "./identity.ts";
import {
  createPasskeyAuthenticationOptions,
  createPasskeyRegistrationOptions,
  verifyPasskeyAttestationFormat,
  verifyPasskeyRegistrationClientData,
} from "./passkeys/passkey.ts";
import type { AccountsStore } from "./store.ts";
import type { PasskeyHttpOptions } from "./auth-options.ts";
import {
  errorJson,
  base64UrlBytesValue,
  isRecord,
  json,
  numberValue,
  readJsonObject,
  stringArrayValue,
  stringValue,
  takosumiSubjectValue,
} from "./http-helpers.ts";
import {
  extractAccountSessionId,
  requireAccountSession,
  rotateAccountSession,
  serializeAccountSessionCookie,
} from "./account-session.ts";
import {
  accountLoginNotAllowedResponse,
  accountMatchesLoginAllowlist,
  type LoginEmailAllowlist,
} from "./login-email-allowlist.ts";
import {
  type PasskeyChallengeIntent,
  passkeyChallengeKey,
  legacyPasskeyChallengeKey,
} from "./passkeys/passkey-challenge-store.ts";
import { consoleErrorRedacted } from "./redacted-log.ts";
import {
  PASSKEY_CHALLENGE_TTL_MS,
  PASSKEY_SUBJECT_MAX_BYTES,
  PASSKEY_SESSION_MAX_BYTES,
  passkeyComponentWithinBytes,
} from "./passkeys/passkey-challenge-policy.ts";

/**
 * Server-minted passkey challenge handling. Browsers must NOT pick their own
 * challenge — that defeats the purpose of WebAuthn replay protection. We mint a
 * 32-byte random challenge, bind it to
 * `subject + sessionId + intent + challenge` (register / authenticate), and
 * require the client to echo back the SAME bytes on `complete`. Including the
 * challenge in the key lets independent ceremonies proceed concurrently.
 *
 * The challenge is persisted in the `AccountsStore` (via bounded `admitPasskeyChallenge`
 * / `consumePasskeyChallenge`), NOT a module-local Map. The previous Map was
 * wrong on the Cloudflare Workers (D1) reference distribution, which is
 * multi-isolate with no request affinity: the `/options` and `/complete`
 * requests routinely hit different isolates, so the Map both broke legitimate
 * logins (`unknown_challenge`) and only enforced single-use per-isolate. The
 * store gives the same delete-on-read, internal-expiry, cross-replica
 * guarantees as `authorization_codes`. TTL is 5 minutes (matches the WebAuthn
 * `timeout` default).
 */
function mintChallenge(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary)
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");
}

async function issueChallenge(input: {
  store: AccountsStore;
  subject: string;
  sessionId: string | null;
  intent: PasskeyChallengeIntent;
}): Promise<{ ok: true; challenge: string } | { ok: false; response: Response }> {
  if (
    !passkeyComponentWithinBytes(input.subject, PASSKEY_SUBJECT_MAX_BYTES) ||
    (input.sessionId !== null &&
      !passkeyComponentWithinBytes(input.sessionId, PASSKEY_SESSION_MAX_BYTES))
  ) return { ok: false, response: errorJson("invalid_request", "invalid request", 400) };
  if (!input.store.admitPasskeyChallenge || !input.store.prunePasskeyChallenges) {
    return { ok: false, response: errorJson("passkey_challenge_unavailable", "passkey challenge unavailable", 503) };
  }
  const challenge = mintChallenge();
  const key = await passkeyChallengeKey({ ...input, challenge });
  const now = Date.now();
  try {
    // Admission includes its own bounded cleanup reservation. A shared/stale
    // sweep must not authorize multiple new writes against the same progress.
    const admitted = await input.store.admitPasskeyChallenge({
      key, challenge, now, expiresAt: now + PASSKEY_CHALLENGE_TTL_MS,
    });
    if (!admitted) {
      const response = errorJson("rate_limited", "too many passkey challenges", 429);
      // Refusal may be quota or a concurrent cleanup reservation; no write was
      // accepted. Clients can request a fresh ceremony after this short delay.
      response.headers.set("Retry-After", "1");
      return { ok: false, response };
    }
    return { ok: true, challenge };
  } catch (error) {
    consoleErrorRedacted("passkey_challenge_issuance_failed", error);
    return { ok: false, response: errorJson("passkey_challenge_unavailable", "passkey challenge unavailable", 503) };
  }
}

type ConsumeResult =
  | { ok: true; challenge: string }
  | { ok: false; error: "unknown_challenge" };

async function consumeChallenge(input: {
  store: AccountsStore;
  subject: string;
  sessionId: string | null;
  intent: PasskeyChallengeIntent;
  presented: string;
}): Promise<ConsumeResult> {
  if (
    !passkeyComponentWithinBytes(input.subject, PASSKEY_SUBJECT_MAX_BYTES) ||
    (input.sessionId !== null &&
      !passkeyComponentWithinBytes(input.sessionId, PASSKEY_SESSION_MAX_BYTES)) ||
    !/^[A-Za-z0-9_-]{43}$/.test(input.presented)
  ) return { ok: false, error: "unknown_challenge" };
  const context = { ...input, challenge: input.presented };
  const key = await passkeyChallengeKey(context);
  // Single-shot read+delete in the store with internal expiry handling
  // (mirrors consumeAuthorizationCode). `undefined` covers unknown AND expired;
  // either way we fail closed.
  const now = Date.now();
  const current = await input.store.consumePasskeyChallenge(key, now);
  const stored = current === undefined
    ? await input.store.consumePasskeyChallenge(legacyPasskeyChallengeKey(context), now)
    : current;
  if (stored === undefined || stored !== input.presented) {
    return { ok: false, error: "unknown_challenge" };
  }
  return { ok: true, challenge: stored };
}

export async function handlePasskeyRegisterOptions(input: {
  request: Request;
  store: AccountsStore;
  passkeys: PasskeyHttpOptions;
}): Promise<Response> {
  const session = await requireAccountSession({
    request: input.request,
    store: input.store,
  });
  if (!session.ok) return session.response;
  const body = await readJsonObject(input.request);
  if (!body) return errorJson("invalid_request", "invalid request", 400);
  const subject = session.subject;

  const account = await input.store.findAccount(subject);
  if (!account) return errorJson("invalid_session", "invalid session", 401);

  const sessionId = session.sessionId;
  const issued = await issueChallenge({
    store: input.store,
    subject,
    sessionId,
    intent: "register",
  });
  if (!issued.ok) return issued.response;
  const challenge = issued.challenge;
  return json(
    createPasskeyRegistrationOptions({
      rp: {
        id: input.passkeys.rpId,
        name: input.passkeys.rpName,
      },
      user: {
        id: subject,
        name: stringValue(body.userName) ?? account.email ?? subject,
        displayName:
          stringValue(body.displayName) ??
          account.displayName ??
          account.email ??
          subject,
      },
      challenge,
    }),
  );
}

export async function handlePasskeyRegisterComplete(input: {
  request: Request;
  store: AccountsStore;
  passkeys: PasskeyHttpOptions;
}): Promise<Response> {
  // Agent 6 item 1: passkey enrollment must be done on behalf of an
  // already-authenticated Account session. Without this gate any caller
  // could attach a passkey to any subject they can name.
  const session = await requireAccountSession({
    request: input.request,
    store: input.store,
  });
  if (!session.ok) return session.response;
  const sessionId = session.sessionId;

  const body = await readJsonObject(input.request);
  if (!body) return errorJson("invalid_request", "invalid request", 400);
  const subject = session.subject;
  const credentialId = stringValue(body.credentialId);
  const publicKeyJwk = isRecord(body.publicKeyJwk)
    ? (body.publicKeyJwk as JsonWebKey)
    : undefined;
  // Agent 6 item 2 + 4 (fail-closed): the registration ceremony fields are
  // MANDATORY, symmetric with authenticate/complete. Previously they were
  // optional, so a caller that simply omitted `challenge` skipped ALL
  // challenge / clientDataJSON / attestation verification and bound an
  // arbitrary public key to the session subject. The `/options` endpoint
  // always mints a challenge and a real WebAuthn client always produces
  // clientDataJSON + attestationObject, so requiring them is correct.
  const presentedChallenge = stringValue(body.challenge);
  const clientDataJSON = base64UrlBytesValue(body.clientDataJSON);
  const attestationObject = base64UrlBytesValue(body.attestationObject);
  if (
    !credentialId ||
    !publicKeyJwk ||
    !presentedChallenge ||
    !clientDataJSON ||
    !attestationObject
  ) {
    return errorJson("invalid_request", "invalid request", 400);
  }

  // Agent 6 item 2: the challenge presented on complete must match the
  // server-minted challenge stored on the matching options call. Look up
  // via the same (subject, sessionId, intent) tuple used at issue time.
  {
    const consumed = await consumeChallenge({
      store: input.store,
      subject,
      sessionId,
      intent: "register",
      presented: presentedChallenge,
    });
    if (!consumed.ok) {
      return errorJson(
        consumed.error,
        consumed.error.replaceAll("_", " "),
        400,
      );
    }
    // Agent 6 item 4: verify the registration ceremony matches the issued
    // challenge / origin / attestation policy. These checks are now always
    // run because the fields above are mandatory.
    try {
      verifyPasskeyRegistrationClientData({
        expectedChallenge: consumed.challenge,
        expectedOrigin: input.passkeys.origin,
        clientDataJSON,
      });
    } catch (error) {
      consoleErrorRedacted("passkey_registration_clientdata_failed", error);
      return errorJson(
        "passkey_registration_failed",
        "passkey registration verification failed",
        400,
      );
    }
    try {
      await verifyPasskeyAttestationFormat({
        attestationObject,
        expectedFormat: "none",
        rpId: input.passkeys.rpId,
      });
    } catch (error) {
      consoleErrorRedacted("passkey_registration_attestation_failed", error);
      return errorJson(
        "passkey_registration_failed",
        "passkey registration verification failed",
        400,
      );
    }
  }

  try {
    const credential = await registerPasskeyCredential({
      store: input.store,
      subject,
      credentialId,
      publicKeyJwk,
      signCount: numberValue(body.signCount) ?? 0,
      transports: stringArrayValue(body.transports),
    });
    return json({
      credential_id: credential.credentialId,
      subject: credential.subject,
      sign_count: credential.signCount,
    });
  } catch (error) {
    consoleErrorRedacted("passkey_registration_failed", error);
    return errorJson(
      "passkey_registration_failed",
      "passkey registration failed",
      400,
    );
  }
}

export async function handlePasskeyAuthenticateOptions(input: {
  request: Request;
  store: AccountsStore;
  passkeys: PasskeyHttpOptions;
}): Promise<Response> {
  const body = await readJsonObject(input.request);
  if (!body) return errorJson("invalid_request", "invalid request", 400);
  const subject = takosumiSubjectValue(body.subject);
  if (!subject || !passkeyComponentWithinBytes(subject, PASSKEY_SUBJECT_MAX_BYTES)) {
    return errorJson("invalid_request", "invalid request", 400);
  }

  // Agent 6 item 2 + 3: server-mint challenge keyed by (subject,
  // sessionId, intent). For authenticate, sessionId is normally null
  // (this is the pre-login flow), but if the caller is already signed in
  // and registering a step-up, we still bind to the existing session.
  const sessionId = extractAccountSessionId(input.request);
  const issued = await issueChallenge({
    store: input.store,
    subject,
    sessionId,
    intent: "authenticate",
  });
  if (!issued.ok) return issued.response;
  const challenge = issued.challenge;
  return json(
    createPasskeyAuthenticationOptions({
      rpId: input.passkeys.rpId,
      challenge,
      // Discoverable credentials keep this response invariant for registered
      // and unknown subjects. Returning a subject-specific credential list is
      // an account/passkey enumeration oracle.
      allowCredentials: [],
    }),
  );
}

export async function handlePasskeyAuthenticateComplete(input: {
  request: Request;
  store: AccountsStore;
  passkeys: PasskeyHttpOptions;
  secureCookie: boolean;
  loginEmailAllowlist?: LoginEmailAllowlist;
}): Promise<Response> {
  const body = await readJsonObject(input.request);
  if (!body) return errorJson("invalid_request", "invalid request", 400);
  const credentialId = stringValue(body.credentialId);
  const expectedChallenge = stringValue(body.expectedChallenge);
  const authenticatorData = base64UrlBytesValue(body.authenticatorData);
  const clientDataJSON = base64UrlBytesValue(body.clientDataJSON);
  const signature = base64UrlBytesValue(body.signature);
  if (
    !credentialId ||
    !expectedChallenge ||
    !authenticatorData ||
    !clientDataJSON ||
    !signature
  ) {
    return errorJson("invalid_request", "invalid request", 400);
  }

  // Agent 6 item 2: verify the server-minted challenge by looking up the
  // record we stored on the matching options call. We don't know subject
  // yet (we'll know after authenticatePasskey resolves it from the
  // credentialId); use the credential subject after lookup. To support
  // pre-login (no session) the consume key is the same as issue.
  const existingCredential =
    await input.store.findPasskeyCredential(credentialId);
  if (!existingCredential) {
    return errorJson(
      "passkey_authentication_failed",
      "passkey authentication failed",
      401,
    );
  }
  const presentingSessionId = extractAccountSessionId(input.request);
  const consumed = await consumeChallenge({
    store: input.store,
    subject: existingCredential.subject,
    sessionId: presentingSessionId,
    intent: "authenticate",
    presented: expectedChallenge,
  });
  if (!consumed.ok) {
    return errorJson(consumed.error, consumed.error.replaceAll("_", " "), 400);
  }

  try {
    const result = await authenticatePasskey({
      store: input.store,
      credentialId,
      expectedChallenge: consumed.challenge,
      expectedOrigin: input.passkeys.origin,
      rpId: input.passkeys.rpId,
      authenticatorData,
      clientDataJSON,
      signature,
    });
    if (
      !accountMatchesLoginAllowlist(result.account, input.loginEmailAllowlist)
    ) {
      return accountLoginNotAllowedResponse(input.request, input.secureCookie);
    }
    const now = Date.now();
    // Agent 6 item 8: rotate the session id on successful authentication.
    // If the caller presented a prior session, revoke it; otherwise just
    // mint a new one.
    const ttlMs = input.passkeys.sessionTtlMs ?? 30 * 24 * 60 * 60 * 1000;
    const rotated = await rotateAccountSession({
      store: input.store,
      oldSessionId: presentingSessionId,
      subject: result.account.subject,
      now,
      ttlMs,
      hostedPolicy: input.passkeys.hostedSessionPolicy,
      freshlyAuthenticatedAt: input.passkeys.hostedSessionPolicy ? Math.floor(now / 1000) : undefined,
    });

    // Agent 6 item 6 (parity with OAuth callback): set the session via
    // an HttpOnly cookie. Do NOT return the session_id in the body —
    // browser clients should rely on the cookie; programmatic callers
    // (CLI / Tauri) should send the Authorization bearer themselves and
    // are not the primary user of this endpoint.
    const cookie = serializeAccountSessionCookie(rotated.sessionId, {
      secure: input.secureCookie,
      maxAgeSeconds: Math.max(1, Math.floor((rotated.cookieExpiresAt - now) / 1000)),
      hostedPolicy: input.passkeys.hostedSessionPolicy,
    });
    return json(
      {
        subject: result.account.subject,
        expires_at: rotated.expiresAt,
        credential_id: result.credential.credentialId,
      },
      200,
      {
        "set-cookie": cookie,
      },
    );
  } catch (error) {
    consoleErrorRedacted("passkey_authentication_failed", error);
    return errorJson(
      "passkey_authentication_failed",
      "passkey authentication failed",
      401,
    );
  }
}
