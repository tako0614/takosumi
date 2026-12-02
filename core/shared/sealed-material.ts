/**
 * Private sealed-material row. Provider credentials use a Connection id as the
 * owner reference; control-plane runtime material uses a namespaced Capsule
 * reference without creating a ProviderConnection. `connectionId` is the
 * historical column name for that opaque owner reference. The store sees only
 * ciphertext and authenticated metadata; it never decrypts.
 *
 * Historical rows may contain provider-labelled values. New writes use the
 * connection's explicit `secretPartition`; Core must never grow a provider or
 * auth-flow enum merely to persist encrypted bytes.
 */
export type StoredSecretBlobKind = string;

export interface StoredSecretBlob {
  /** Private durable single-flight claim. An expired claim requires reconnect, never blind reuse. */
  readonly renewalLease?: { readonly owner: string; readonly expiresAt: string };
  readonly id: string;
  /** Opaque owner reference; not necessarily a ProviderConnection id. */
  readonly connectionId: string;
  readonly workspaceId?: string;
  readonly kind: StoredSecretBlobKind;
  /** Base64 of the sealed bytes (the crypto prepends the nonce to the ciphertext). */
  readonly ciphertext: string;
  /** Wrapped/encrypted DEK label for the current secret-boundary crypto scheme. */
  readonly encryptedDek: string;
  /** Base64 of the nonce (also embedded in `ciphertext`); kept for blob clarity. */
  readonly nonce: string;
  /** JSON-encoded additional-authenticated-data fields bound into the seal. */
  readonly aad: string;
  readonly keyVersion: number;
  readonly createdAt: string;
  readonly rotatedAt?: string;
}
