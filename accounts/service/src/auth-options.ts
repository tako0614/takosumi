import type { OidcClientAuthMethod } from "./store-contract.ts";
import type { UpstreamOAuthProvider } from "./upstream.ts";

export interface OidcAuthorizationCodeFlow {
  subject: string;
  pairwiseSubjectSecret?: string | Uint8Array | CryptoKey;
  issueIdToken: (claims: Record<string, unknown>) => Promise<string>;
}

export interface OidcClientRegistration {
  /** Identity-only first-party registration; existing static/Capsule clients are unchanged. */
  profile?: "shared-account";
  enabled?: boolean;
  clientSecretHash?: string;
  clientId: string;
  redirectUris: readonly string[];
  /** If present, authorization requests are limited to this exact set. */
  allowedScopes?: readonly string[];
  clientSecret?: string;
  tokenEndpointAuthMethod?: OidcClientAuthMethod;
  /**
   * `always`: every authorization shows a consent screen, even when the user
   * is already signed in. Used for native public clients whose custom-scheme
   * redirect another app could claim (RFC 8252 §8.6).
   */
  consent?: "always";
  /** Human-readable client name shown on the consent screen. */
  displayName?: string;
}

export interface UpstreamOAuthOptions {
  passwordAccountReturnEnabled?: boolean;
  hostedSessionPolicy?: boolean;
  subjectSecret: string | Uint8Array | CryptoKey;
  providers: readonly UpstreamOAuthClientRegistration[];
  fetch?: typeof fetch;
  sessionTtlMs?: number;
}

export interface UpstreamOAuthClientRegistration {
  providerId: string;
  /** Non-secret provider label returned by auth-provider discovery. */
  label?: string;
  /** Open protocol token returned by auth-provider discovery. */
  protocol?: string;
  clientId: string;
  clientSecret?: string;
  redirectUri: string;
  scopes?: readonly string[];
  /** Explicit provider protocol/endpoints; providerId alone selects nothing. */
  provider: UpstreamOAuthProvider;
}

export interface PasskeyHttpOptions {
  hostedSessionPolicy?: boolean;
  rpId: string;
  rpName: string;
  origin: string;
  sessionTtlMs?: number;
}
