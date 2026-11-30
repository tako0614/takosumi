import type { TakosumiSubject } from "@takosjp/takosumi-accounts-contract";
import type { InterfaceAppDataAuthority } from "takosumi-contract/interfaces";
import type { InterfaceInvocationProvenance } from "../../../contract/internal-interface-invocation-source.ts";

export interface AuthorizationCodeRecord {
  /** Complete normalized authorize policy and the exact browser session checked by GET. */
  authorizationPolicyHash?: string;
  authorizationSessionHash?: string;
  /** Server checkpoint requiring fresh interactive proof; never supplied by the browser. */
  reauthenticationStartedAt?: number;
  identityGeneration?: number;
  oidcProfile?: "shared-account";
  issuer?: string;
  authTime?: number;
  sid?: string;
  issuerSessionId?: string;
  familyStartedAt?: number;
  familyExpiresAt?: number;
  clientId: string;
  redirectUri: string;
  scope: string;
  subject: string;
  takosumiSubject?: TakosumiSubject;
  capsuleId?: string;
  workspaceId?: string;
  role?: string;
  nonce?: string;
  codeChallenge?: string;
  codeChallengeMethod?: string;
  expiresAt: number;
}

export interface TokenRecord {
  /** Access-only private source evidence; never public claims or chain authority. */
  invocationSource?: InterfaceInvocationProvenance;
  /** Short-lived app-data evidence, absent from ordinary code/refresh grants. */
  appDataAuthority?: InterfaceAppDataAuthority;
  appDataClient?: { readonly clientId: string; readonly scope: string };
  identityGeneration?: number;
  oidcProfile?: "shared-account";
  issuer?: string;
  authTime?: number;
  sid?: string;
  issuerSessionId?: string;
  nonce?: string;
  familyStartedAt?: number;
  familyExpiresAt?: number;
  clientId: string;
  /** Invocation-time OAuth audience. Absent on ordinary client tokens. */
  audience?: string;
  scope: string;
  subject: string;
  takosumiSubject?: TakosumiSubject;
  capsuleId?: string;
  workspaceId?: string;
  role?: string;
  /** Interface evidence carried only by short-lived interface OAuth tokens. */
  interfaceId?: string;
  interfaceBindingId?: string;
  interfaceResolvedRevision?: number;
  expiresAt: number;
}

export interface TakosumiAccountRecord {
  subject: TakosumiSubject;
  email?: string;
  /**
   * The upstream identity provider's `email_verified` assertion, carried onto
   * the account by `resolveUpstreamAccount`. Tri-state on purpose:
   * - `true`  — the upstream IdP asserted the email is verified;
   * - `false` — the upstream IdP asserted the email is NOT verified;
   * - `undefined` — genuinely unknown (the provider omitted the claim).
   *
   * Persisted as a NULLable column with no DEFAULT on Postgres so an existing
   * row predating this field reads back as `undefined` (unknown), never a
   * coerced `false`. The OIDC token endpoint only emits `email_verified: true`
   * in the id_token when this is exactly `true`.
   */
  emailVerified?: boolean;
  displayName?: string;
  /** Optional upstream profile image URL exposed through OIDC UserInfo. */
  picture?: string;
  termsVersion?: string;
  termsAcceptedAt?: number;
  termsAcceptedSource?: string;
  createdAt: number;
  updatedAt: number;
}

export interface UpstreamIdentityRecord {
  providerId: string;
  upstreamIssuer: string;
  upstreamSubject: string;
  subject: TakosumiSubject;
  createdAt: number;
  updatedAt: number;
}

export interface AccountSessionRecord {
  /** Stable non-replayable issuer session anchor across routine rotations. */
  issuerSessionId?: string;
  identityGeneration?: number;
  reauthenticatedAt?: number;
  policy?: "hosted";
  authTime?: number;
  absoluteExpiresAt?: number;
  sessionId: string;
  subject: TakosumiSubject;
  createdAt: number;
  expiresAt: number;
}
