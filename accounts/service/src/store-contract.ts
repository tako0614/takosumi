import type { TakosumiSubject } from "@takosjp/takosumi-accounts-contract";
import type {
  AccountSessionRecord,
  AuthorizationCodeRecord,
  TakosumiAccountRecord,
  TokenRecord,
  UpstreamIdentityRecord,
} from "./account-identity-records.ts";
import type { HostedIdentityStore } from "./identity-state.ts";
import type { NotificationDeliveryStore } from "./notification-deliveries-store.ts";
import type { NotificationPusherStore } from "./notification-pushers-store.ts";
import type { PasswordAuthStore } from "./password-store.ts";
import type {
  PasskeyChallengeAdmissionInput,
  PasskeyChallengeSweepInput,
  PasskeyChallengeSweepResult,
} from "./passkeys/passkey-challenge-policy.ts";
import type {
  PersonalAccessTokenAppAttenuation,
  PersonalAccessTokenInventoryPageInput,
  PersonalAccessTokenRecord,
} from "./pat-record-policy.ts";
import type {
  RefreshChainRetentionPageInput,
  RefreshChainRetentionPageResult,
} from "./refresh-chain-retention.ts";

export interface PersonalAccessTokenInventoryPage {
  /** At most `input.limit + 1` rows, in canonical ascending tuple order. */
  readonly items: readonly PersonalAccessTokenRecord[];
  /** All active and revoked PATs currently owned by `input.subject`. */
  readonly total: number;
  /** False only when a supplied cursor tuple is no longer subject-owned. */
  readonly cursorValid: boolean;
}

export interface PasskeyCredentialRecord {
  credentialId: string;
  subject: TakosumiSubject;
  publicKeyJwk: JsonWebKey;
  signCount: number;
  transports?: readonly string[];
  createdAt: number;
  updatedAt: number;
}

/**
 * Exact records matching one opaque account-plane bearer value. Durable stores
 * may resolve these together so collision rejection does not require one
 * database round trip per credential kind. The records remain candidates only;
 * expiry, audience, scope, account existence, and collision checks stay in the
 * service authorization layer.
 */
export interface AccountsBearerCredentialCandidates {
  readonly session?: AccountSessionRecord;
  readonly sessionAccount?: TakosumiAccountRecord;
  /** Current generation for this exact candidate, from the same database snapshot. */
  readonly sessionAuthenticationGeneration?: number;
  readonly accessToken?: TokenRecord;
  readonly accessAuthenticationGeneration?: number;
  readonly personalAccessToken?: PersonalAccessTokenRecord;
}

/**
 * Result of {@link AccountsStore.pruneRefreshChainPage}. Counts the rows deleted
 * from each retention-managed refresh-chain / authorization-code table so the
 * operator cleanup task can report progress.
 */
export interface RefreshChainPruneResult {
  /**
   * refresh_chain_links rows removed (past the age cutoff with no possibly-live
   * endpoint). The matching refresh_chain_links_by_root / _by_child index
   * entries are removed with them.
   */
  chainLinks: number;
  /** Expired refresh_chain_access_tokens rows actually removed. */
  chainAccessTokens: number;
  /** Old revoked_refresh_roots with no possibly-live family, actually removed. */
  revokedRoots: number;
  /** Old consumed_authorization_codes with no live issued closure, removed. */
  consumedCodes: number;
  /** Old auth_code_token_links with no possibly-live dependencies, removed. */
  authCodeTokenLinks: number;
}

export type OidcClientAuthMethod =
  "client_secret_basic" | "client_secret_post" | "none";

export interface OidcClientRecord {
  clientId: string;
  capsuleId: string;
  /** Exact control-plane authority activated by Apply; legacy absence denies. */
  activationDigest?: string;
  namespacePath: string;
  issuerUrl: string;
  redirectUris: readonly string[];
  allowedScopes: readonly string[];
  subjectMode: "pairwise";
  tokenEndpointAuthMethod: OidcClientAuthMethod;
  clientSecretHash?: string;
  createdAt: number;
  updatedAt: number;
}

export type PrivacyRequestKind = "export" | "delete";
export type PrivacyRequestStatus =
  | "received"
  | "processing"
  | "exported"
  | "login_disabled"
  | "deleted"
  | "rejected";

export interface PrivacyRequestRecord {
  requestId: string;
  subject: TakosumiSubject;
  kind: PrivacyRequestKind;
  status: PrivacyRequestStatus;
  retentionRecordId: string;
  policyRef: string;
  requestSummary?: string;
  exportRef?: string;
  completedAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface AccountsStore
  extends
    HostedIdentityStore,
    Partial<NotificationPusherStore>,
    Partial<NotificationDeliveryStore> {
  readonly passwordAuth?: PasswordAuthStore;
  /**
   * Optional bounded lookup for all credential kinds sharing one opaque token.
   * Implementations must use exact indexed keys and must not select a winner.
   */
  resolveAccountsBearerCandidates?(
    token: string,
  ):
    | AccountsBearerCredentialCandidates
    | Promise<AccountsBearerCredentialCandidates>;
  saveAccount(record: TakosumiAccountRecord): void | Promise<void>;
  findAccount(
    subject: TakosumiSubject,
  ):
    | TakosumiAccountRecord
    | undefined
    | Promise<TakosumiAccountRecord | undefined>;
  findAccountByVerifiedEmail(
    email: string,
  ):
    | TakosumiAccountRecord
    | undefined
    | Promise<TakosumiAccountRecord | undefined>;
  linkUpstreamIdentity(record: UpstreamIdentityRecord): void | Promise<void>;
  linkUpstreamIdentityIfAbsent?(record: UpstreamIdentityRecord): boolean | Promise<boolean>;
  findUpstreamIdentity(input: {
    providerId: string;
    upstreamIssuer: string;
    upstreamSubject: string;
  }):
    | UpstreamIdentityRecord
    | undefined
    | Promise<UpstreamIdentityRecord | undefined>;
  savePasskeyCredential(record: PasskeyCredentialRecord): void | Promise<void>;
  findPasskeyCredential(
    credentialId: string,
  ):
    | PasskeyCredentialRecord
    | undefined
    | Promise<PasskeyCredentialRecord | undefined>;
  listPasskeyCredentialsForSubject(
    subject: TakosumiSubject,
  ):
    | readonly PasskeyCredentialRecord[]
    | Promise<readonly PasskeyCredentialRecord[]>;
  saveAccountSession(record: AccountSessionRecord): void | Promise<void>;
  findAccountSession(
    sessionId: string,
  ):
    | AccountSessionRecord
    | undefined
    | Promise<AccountSessionRecord | undefined>;
  deleteAccountSession(sessionId: string): void | Promise<void>;
  /**
   * Atomically persist `next` and revoke `previousSessionId`. Stores that do
   * not expose this port cannot safely rotate an already-presented session;
   * callers must fail closed instead of accepting a partial two-write result.
   */
  replaceAccountSession?(
    previousSessionId: string,
    next: AccountSessionRecord,
  ): boolean | Promise<boolean>;
  savePrivacyRequest(record: PrivacyRequestRecord): void | Promise<void>;
  findPrivacyRequest(
    requestId: string,
  ):
    | PrivacyRequestRecord
    | undefined
    | Promise<PrivacyRequestRecord | undefined>;
  listPrivacyRequestsForSubject(
    subject: TakosumiSubject,
  ): readonly PrivacyRequestRecord[] | Promise<readonly PrivacyRequestRecord[]>;
  saveAuthorizationCode(
    code: string,
    record: AuthorizationCodeRecord,
  ): void | Promise<void>;
  consumeAuthorizationCode(
    code: string,
  ):
    | AuthorizationCodeRecord
    | undefined
    | Promise<AuthorizationCodeRecord | undefined>;
  saveAccessToken(token: string, record: TokenRecord): void | Promise<void>;
  findAccessToken(
    token: string,
  ): TokenRecord | undefined | Promise<TokenRecord | undefined>;
  /** Exact read by the persisted, nonsecret token hash for deferred authority. */
  findAccessTokenByHash?(
    tokenHash: string,
  ): TokenRecord | undefined | Promise<TokenRecord | undefined>;
  saveRefreshToken(token: string, record: TokenRecord): void | Promise<void>;
  findRefreshToken(
    token: string,
  ): TokenRecord | undefined | Promise<TokenRecord | undefined>;
  deleteToken(token: string): void | Promise<void>;
  savePersonalAccessToken(
    token: string,
    record: PersonalAccessTokenRecord,
  ): void | Promise<void>;
  findPersonalAccessToken(
    token: string,
  ):
    | PersonalAccessTokenRecord
    | undefined
    | Promise<PersonalAccessTokenRecord | undefined>;
  /** Exact read by public token identity, without presenting the bearer secret. */
  findPersonalAccessTokenById?(
    subject: TakosumiSubject,
    tokenId: string,
  ):
    | PersonalAccessTokenRecord
    | undefined
    | Promise<PersonalAccessTokenRecord | undefined>;
  listPersonalAccessTokensForSubject(
    subject: TakosumiSubject,
  ):
    | readonly PersonalAccessTokenRecord[]
    | Promise<readonly PersonalAccessTokenRecord[]>;
  /** Atomic metadata count + keyset page read for the versioned inventory. */
  listPersonalAccessTokenInventoryPage(
    input: PersonalAccessTokenInventoryPageInput,
  ):
    | PersonalAccessTokenInventoryPage
    | Promise<PersonalAccessTokenInventoryPage>;
  /** Single-row CAS: subject, token ID, Workspace, and absent appIds must all match. */
  attenuatePersonalAccessTokenApps?(
    input: PersonalAccessTokenAppAttenuation,
  ): boolean | Promise<boolean>;
  revokePersonalAccessToken(input: {
    subject: TakosumiSubject;
    tokenId: string;
    revokedAt: number;
  }):
    | PersonalAccessTokenRecord
    | undefined
    | Promise<PersonalAccessTokenRecord | undefined>;
  recordPersonalAccessTokenUsed(
    tokenId: string,
    lastUsedAt: number,
  ): void | Promise<void>;
  saveOidcClient(record: OidcClientRecord): void | Promise<void>;
  findOidcClient(
    clientId: string,
  ): OidcClientRecord | undefined | Promise<OidcClientRecord | undefined>;
  findOidcClientForCapsule(
    capsuleId: string,
  ): OidcClientRecord | undefined | Promise<OidcClientRecord | undefined>;
  /**
   * Authoritatively removes one dynamic OIDC client registration. Tokens and
   * codes may remain for audit/reuse detection, but every authority-bearing
   * OIDC path must resolve the live registration, so deletion makes them inert.
   */
  revokeOidcClient(clientId: string): void | Promise<void>;
  /**
   * F30 fix: persistent refresh-token rotation chain links. The OIDC
   * token endpoint records the parent->child rotation so a subsequent
   * presentation of the parent (rotated-out) token can be detected as
   * refresh-token reuse (RFC 6749 §10.4 / OAuth 2.1 §4.3.1). The chain
   * also carries the root token across all descendants so a cascade
   * revoke can be issued against the entire issuance chain.
   *
   * Implementations MUST persist the link so that multiple operator
   * replicas observe the same chain state; in-process maps are not
   * sufficient because two replicas may both treat a rotated-out token
   * as still-valid.
   *
   * G6 fix: this is the ATOMIC rotation claim. The link insert MUST be
   * conflict-detecting on `parentToken`: it returns `true` only when this
   * call inserted the link, and `false` when a link for `parentToken`
   * already existed. A `false` result means the parent token was already
   * rotated (possibly by a concurrent presentation of the same valid
   * refresh token), so the caller MUST treat it as reuse and revoke the
   * chain rather than minting a second child family (double-spend).
   */
  addRefreshChainLink(
    parentToken: string,
    childToken: string,
  ): boolean | Promise<boolean>;
  /**
   * Returns a value indicating whether a rotation child of the given refresh
   * token is recorded (`undefined` = no child). Used by `handleRefreshToken`
   * to detect reuse of a rotated-out token.
   *
   * The returned string is an OPAQUE presence signal whose representation
   * differs per backend (the in-memory store returns the raw child token; the
   * Postgres and D1 stores return the child token's `sha256:` hash). Callers
   * MUST treat it as presence-only (`!== undefined`) and MUST NOT compare it,
   * re-present it to the token endpoint, or pass it to `deleteToken`.
   */
  getRefreshChainChild(
    token: string,
  ): string | undefined | Promise<string | undefined>;
  /**
   * Revokes the entire refresh chain rooted at `rootToken`. The store
   * performs the cascade delete INTERNALLY: it deletes every refresh token in
   * the chain (and every access token minted by a chain rotation) before
   * returning.
   *
   * The returned array carries OPAQUE diagnostic identifiers for the revoked
   * chain (raw tokens on the in-memory store; `sha256:` hashes on the
   * Postgres and D1 stores), for test assertions / bookkeeping only. Callers
   * MUST NOT pass these back to `deleteToken` (on durable backends they are
   * hashes, which `deleteToken` would hash again and never match) — the
   * deletion has already happened inside this method.
   */
  revokeRefreshChain(
    rootToken: string,
  ): readonly string[] | Promise<readonly string[]>;
  /**
   * Marks the authorization code (one-shot) as consumed. Used by the
   * token endpoint to detect authorization-code reuse and cascade-revoke
   * the tokens issued from the first exchange (OAuth 2.1 §4.1.4).
   */
  markAuthorizationCodeConsumed(code: string): void | Promise<void>;
  /**
   * Returns true if the authorization code has already been marked as
   * consumed by `markAuthorizationCodeConsumed`.
   */
  isAuthorizationCodeConsumed(code: string): boolean | Promise<boolean>;
  /**
   * Records the access token (and optionally the refresh-chain root)
   * that was issued by exchanging the given authorization code. The
   * tokens recorded here are revoked by
   * `revokeTokensIssuedFromCode` when the code is replayed.
   */
  linkAccessTokenToAuthCode(
    code: string,
    accessToken: string,
    refreshTokenRoot?: string,
  ): void | Promise<void>;
  /**
   * Records that the access token was minted by a rotation in the
   * refresh chain rooted at `refreshTokenRoot`. `revokeRefreshChain`
   * deletes every access token linked here so a refresh-token replay
   * cascade also invalidates outstanding access tokens minted by chain
   * rotations.
   */
  linkAccessTokenToRefreshChain(
    refreshTokenRoot: string,
    accessToken: string,
  ): void | Promise<void>;
  /**
   * Returns the access and refresh root tokens that were issued by
   * exchanging the given authorization code. The caller is responsible
   * for cascading the refresh chain revocations.
   */
  revokeTokensIssuedFromCode(code: string):
    | {
        access: readonly string[];
        refresh: readonly string[];
      }
    | Promise<{ access: readonly string[]; refresh: readonly string[] }>;
  /**
   * Bounded retention page for refresh-chain / authorization-code tracking
   * state. The timestamp+primary-key cursor and limit are mandatory so no
   * operator tick can materialize or delete an unbounded set.
   * Age is candidate selection only: actual stored expiry and bounded live
   * dependencies must permit deletion. Retained rows consume scanned budget
   * and advance the cursor, which the operator resumes across slices.
   */
  pruneRefreshChainPage(
    input: RefreshChainRetentionPageInput,
  ): RefreshChainRetentionPageResult | Promise<RefreshChainRetentionPageResult>;
  /**
   * Returns true if the refresh-chain root resolved from `token` (the root of
   * whichever chain `token` belongs to) has been recorded as revoked by
   * {@link revokeRefreshChain}. Defense in depth on the refresh path: the
   * primary revocation guarantee is that revokeRefreshChain physically
   * deletes every chain refresh-token row, but this lets the token endpoint
   * also reject any token whose resolved root is revoked even if a row
   * survived a partial cascade. Implemented identically across all backends.
   */
  isRefreshRootRevoked(token: string): boolean | Promise<boolean>;
  /**
   * Bounded HTTP issuance. A successful admission owns its cleanup work and
   * atomically spends the shared window budget with the challenge insertion.
   * False refuses issuance without saving a challenge. Required at composition
   * when passkeys are enabled; no fallback to the legacy unbounded save port.
   */
  admitPasskeyChallenge?(
    input: PasskeyChallengeAdmissionInput,
  ): boolean | Promise<boolean>;
  prunePasskeyChallenges?(
    input: PasskeyChallengeSweepInput,
  ): PasskeyChallengeSweepResult | Promise<PasskeyChallengeSweepResult>;
  /** Legacy trusted exact-key save with overwrite, retained for compatibility. */
  savePasskeyChallenge(
    key: string,
    challenge: string,
    expiresAt: number,
  ): void | Promise<void>;
  /**
   * Single-shot consume: returns the stored challenge for `key` and deletes
   * it atomically (delete-on-read) so a challenge can be used at most once,
   * preserving the WebAuthn single-use replay guarantee across replicas.
   * Returns `undefined` if no challenge is stored or it has expired (in which
   * case the expired row is also removed).
   */
  consumePasskeyChallenge(
    key: string,
    now: number,
  ): string | undefined | Promise<string | undefined>;
}
