import type {
  IdentityMergeContextPlanBinding,
  IdentityMergeContextPlanRecord,
  IdentityMergeContextAcceptance,
  IdentityMergeContextReceipt,
  IdentityMergeLock,
} from "./identity-context-state.ts";
import type { TakosumiSubject } from "@takosjp/takosumi-accounts-contract";
import type { ConnectionOAuthAttemptRecord, ConnectionOAuthAttemptSweepInput, ConnectionOAuthAttemptSweepResult } from "./connection-oauth-attempt.ts";
import type {
  CredentialUnlinkIntent,
  CredentialUnlinkReceipt,
  CredentialUnlinkMutation,
  UnlinkOperationProofContext,
} from "./identity-unlink-state.ts";
import type {
  TakosumiAccountRecord,
  TokenRecord,
  UpstreamIdentityRecord,
} from "./account-identity-records.ts";
import type {
  FinancialIdentityChallenge,
  FinancialSourceRegistration,
  FinancialSourceRawEvent,
  FinancialSourceMaterialization,
  FinancialSourceReceiptRecord,
  FinancialSourceDigest,
  FinancialSourceReceiverRegistration,
} from "./financial-source-contract.ts";

/** Exact address-bound evidence. Historical account booleans are not evidence. */
export interface AccountEmailProofRecord {
  subject: TakosumiSubject;
  address: string;
  normalizedAddress: string;
  providerId: string;
  upstreamIssuer: string;
  upstreamSubject: string;
  verification: "provider" | "mailbox";
  authoritative: boolean;
  observedAt: number;
  validUntil: number;
}

export interface UpstreamLoginTransactionRecord {
  id: string;
  providerId: string;
  browserBindingHash: string;
  codeVerifier: string;
  nonce: string;
  redirectUri: string;
  createdAt: number;
  expiresAt: number;
  prompt?: "login";
  maxAgeSeconds?: number;
  returnTo?: string;
  operationProof?: IdentityOperationProofContext;
  contextContinuation?: import("./identity-context-state.ts").IdentityContextContinuation;
  unlinkProof?: UnlinkOperationProofContext;
}

export interface HostedOidcGrantRecord {
  identityGeneration?: number;
  issuer?: string;
  sid: string;
  issuerSessionId: string;
  clientId: string;
  subject: TakosumiSubject;
  scope: string;
  authTime: number;
  createdAt: number;
  absoluteExpiresAt: number;
  revokedAt?: number;
  authorizationCodeHash?: string;
}

export interface HostedGrantAuthorityInput {
  readonly sid: string;
  readonly subject: TakosumiSubject;
  readonly issuerSessionId: string;
  readonly clientId: string;
}

export interface HostedGrantAuthoritySnapshot {
  readonly grant: HostedOidcGrantRecord;
  readonly authenticationGeneration: number;
}

export interface UpstreamIdentityStatusRecord {
  identityKey: string;
  canonicalSubject: TakosumiSubject;
  disabledAt?: number;
  operationId: string;
}

export interface IdentityOperationReceiptRecord {
  receiptId: string;
  operationId: string;
  role: "source" | "target";
  sourceSubject: TakosumiSubject;
  targetSubject: TakosumiSubject;
  subject: TakosumiSubject;
  providerId: string;
  upstreamIssuer: string;
  upstreamSubject: string;
  browserBindingHash: string;
  policyVersion: string;
  identityGeneration: number;
  transactionDigest: string;
  startedAt: number;
  completedAt: number;
  expiresAt: number;
  emailDigest: string;
  legConsent: true;
  legConsentAt: number;
  method: "upstream-oauth-operation" | "issuer-credential-reauth";
  /** Non-replayable, backend-normalized issuer session anchor. */
  issuerSessionHash: string;
  consumedByOperation?: string;
}
export type IdentityOperationProofContext = Omit<
  IdentityOperationReceiptRecord,
  "method" | "completedAt" | "emailDigest" | "consumedByOperation"
>;

export interface IdentityMergeProof {
  subject: TakosumiSubject;
  /** Public configured provider label only; immutable upstream IDs remain private. */
  providerId?:string;
  receiptId: string;
  method: IdentityOperationReceiptRecord["method"];
  identityGeneration: number;
  provedAt: number;
  legConsentAt?: number;
  authTime?: number;
  sessionDigest?: string;
  sessionLookupHash?: string;
}

export interface IdentityMergeAcknowledgements {
  operationId: string;
  sourceSubject: TakosumiSubject;
  targetSubject: TakosumiSubject;
  externalBindings: string;
  workspaceMembership: string;
  billingLedger: string;
  consumerIntentCustody: string;
  rpSessions: string;
  personalWorkspaceId: string;
  reconciledAt: number;
}

export interface IdentityMergeRecoveryAcknowledgements
  extends IdentityMergeAcknowledgements {
  undoOperationId: string;
  reviewedRecoveryRef: string;
  /** Explicit rollback confirmations are required for pre-activation abort. */
  preActivationRollback?: {
    externalBindings: string;
    workspaceMembership: string;
    billingLedger: string;
    rpSessions: string;
    consumerIntentCustody: string;
  };
}

export interface IdentityMergeOperation {
  operationId: string;
  sourceSubject: TakosumiSubject;
  targetSubject: TakosumiSubject;
  actor: TakosumiSubject;
  addressDigest: string;
  browserBindingHash: string;
  policyVersion: string;
  status:
    | "pending"
    | "proved"
    | "reconciled"
    | "active"
    | "quarantined"
    | "restored"
    | "aborted";
  revision: number;
  mutationId: string;
  createdAt: number;
  expiresAt: number;
  updatedAt: number;
  contextPlan?: IdentityMergeContextPlanBinding;
  sourceContextAcceptance?: IdentityMergeContextAcceptance;
  targetContextAcceptance?: IdentityMergeContextAcceptance;
  sourceProof?: IdentityMergeProof;
  targetProof?: IdentityMergeProof;
  consentAt?: number;
  acknowledgements?: IdentityMergeAcknowledgements;
  conflict?: string;
  undoOperationId?: string;
  recoveryAcknowledgements?: IdentityMergeRecoveryAcknowledgements;
}

export interface IdentityMergeSessionRequirement {
  sessionId?: string;
  sessionLookupHash?: string;
  subject: TakosumiSubject;
  authTime: number;
  reauthentication?: boolean;
}

export interface IdentityMergeMutation {
  expectedRevision: number;
  next: IdentityMergeOperation;
  now: number;
  /** Revalidated atomically with proof consumption/activation. */
  sessions?: readonly IdentityMergeSessionRequirement[];
  emailProofs?: readonly AccountEmailProofRecord[];
  receipt?: IdentityOperationReceiptRecord;
  contextPlanRecord?: IdentityMergeContextPlanRecord;
  contextReceipt?: IdentityMergeContextReceipt;
  contextReceipts?: readonly IdentityMergeContextReceipt[];
  proofReceipts?: readonly IdentityOperationReceiptRecord[];
  reserve?: boolean;
  /** Transient verified issuer status. Never serialized; real hosted consent
   * requires this capability. Raw unadopted self-host mutations remain optional. */
  availabilityCheckpoint?: import("./reviewed-recovery-issuer-availability.ts").ReviewedRecoveryIssuerAvailabilityCheckpoint;
  retryCapacity?: number;
  activate?: boolean;
  quarantine?: boolean;
  restore?: boolean;
  abort?: boolean;
  requireRecovery?: boolean;
}

export interface UnlinkUpstreamIdentityInput {
  subject: TakosumiSubject;
  identity: Pick<
    UpstreamIdentityRecord,
    "providerId" | "upstreamIssuer" | "upstreamSubject"
  >;
  proof: IdentityMergeSessionRequirement;
  operationId: string;
  now: number;
}

export interface IdentityMergeRetryCheckpoint {
  revision: number;
  mutationId: string;
  cursor?: string;
  leaseId?: string;
  leaseExpiresAt?: number;
  nextPollAt?: number;
  heartbeat?: {
    workerVersion: string;
    authorityContextDigest: string;
    completedAt: number;
  };
  updatedAt: number;
}
export interface IdentityMergeRetryPage {
  operations: readonly IdentityMergeOperation[];
  nextCursor?: string;
}
export interface IdentityMergeRetryCheckpointMutation {
  key: string;
  expectedRevision?: number;
  next: IdentityMergeRetryCheckpoint;
}

/** Private Accounts storage records. The financial wire alone never qualifies
 * a caller, source registration, client, receiver or deployment graph. */
export type FinancialSourceParentScope =
  | { readonly kind: "grant"; readonly sid: string }
  | { readonly kind: "issuer-session"; readonly issuerSessionId: string }
  | { readonly kind: "client"; readonly clientId: string }
  | { readonly kind: "account-generation"; readonly subject: TakosumiSubject; readonly identityGeneration: number };

/** The physical logical key is the actual parent scope, independent of a
 * caller-selected registry. A closed scope can never be rebound or reopened. */
export interface FinancialSourceParentHead {
  readonly v: 1;
  readonly scope: FinancialSourceParentScope;
  readonly registrationRef: string;
  readonly incarnation: string;
  readonly affectedRef: string;
  readonly revision: number;
  readonly sequence: number;
  readonly lastEventRef: string;
  readonly state: "open" | "closed";
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface FinancialSourceParentVector<T> {
  readonly grant: T;
  readonly issuerSession: T;
  readonly client: T;
  readonly accountGeneration: T;
}

export interface FinancialSourceParentEnrollment {
  readonly scope: FinancialSourceParentScope;
  /** Exact observed head, or absence. Existing open heads retain their identity. */
  readonly expected?: FinancialSourceParentHead;
  /** Used only for a genuinely absent parent under current-root guards. */
  readonly affectedRef: string;
  readonly eventRef: string;
}

/** Created only by financial-source.ts's private verified WeakMap factory. */
declare const financialSourcePrecommit: unique symbol;
export interface FinancialSourcePrecommitCheckpoint {
  readonly [financialSourcePrecommit]: true;
}

export interface FinancialSourceControlEvidence {
  readonly evidenceRef: string;
  readonly evidenceDigest: FinancialSourceDigest;
  readonly expiresAt: number;
  readonly source: {
    readonly registrationRef: string;
    readonly incarnation: string;
    readonly affectedRef: string;
    readonly sequence: number;
    readonly eventRef: string | null;
    readonly eventDigest: FinancialSourceDigest;
    readonly receivers: readonly FinancialSourceReceiverRegistration[];
  };
}

/** Transient original accessToken is solely for the memory store's actual
 * synchronous token-map lookup. D1/PG join accessTokenHash and ignore plaintext.
 * Neither accessToken nor precommitCheckpoint may enter JSON, SQL records or logs. */
export interface FinancialSourceAuthoritySnapshot {
  readonly registration: FinancialSourceRegistration;
  readonly challenge: FinancialIdentityChallenge;
  readonly accessToken: string;
  readonly accessTokenHash: string;
  readonly expectedAccess: TokenRecord;
  readonly expectedGrant: HostedOidcGrantRecord;
  readonly expectedIdentityGeneration: number;
  readonly control: FinancialSourceControlEvidence;
  readonly now: number;
  readonly precommitCheckpoint: FinancialSourcePrecommitCheckpoint;
}

export interface FinancialSourceEnrollmentMutation extends FinancialSourceAuthoritySnapshot {
  readonly evidenceRef: string;
  readonly parents: FinancialSourceParentVector<FinancialSourceParentEnrollment>;
}

export interface FinancialSourceParentReference {
  readonly scope: FinancialSourceParentScope;
  readonly registrationRef: string;
  readonly incarnation: string;
  readonly affectedRef: string;
  readonly sequence: number;
  readonly eventRef: string;
  readonly eventDigest: FinancialSourceDigest;
}

/** Immutable issued proof custody; the actual service graph, active roots and
 * full receiver acknowledgements qualify issuance, never this record's presence. */
export interface FinancialSourceProofRecord {
  readonly v: 1;
  readonly proofRef: string;
  readonly challenge: FinancialIdentityChallenge;
  readonly issuer: string;
  readonly subject: TakosumiSubject;
  readonly clientId: string;
  readonly sid: string;
  readonly issuerSessionId: string;
  /** Private custody only; excluded from the closed public proof projection. */
  readonly accessTokenHash: string;
  readonly accessExpiresAt: number;
  readonly identityGeneration: number;
  readonly control: FinancialSourceControlEvidence;
  readonly parents: FinancialSourceParentVector<FinancialSourceParentReference>;
  readonly issuedAt: number;
  readonly expiresAt: number;
}

/** Private original-record census, not a new wire/index or authority claim.
 * Full challenge/caller/vector consistency is validated after this broad match. */
export interface FinancialSourceProofLookup {
  readonly registrationRef: string;
  readonly challengeRef: string;
  readonly accessTokenHash: string;
}

export interface FinancialSourceProofMutation extends FinancialSourceAuthoritySnapshot {
  readonly expectedParents: FinancialSourceParentVector<FinancialSourceParentHead>;
  readonly proof: FinancialSourceProofRecord;
}

export type FinancialSourceProtectedMutation = FinancialSourceEnrollmentMutation | FinancialSourceProofMutation;

export interface FinancialSourceRevocationMutation {
  readonly scope: Exclude<FinancialSourceParentScope, { readonly kind: "account-generation" }>;
  readonly evidenceRef: string;
  readonly now: number;
}

/** Only owned security facts are captured. No bearer, email, body, secret,
 * receiver-selected subset or mutable future authority is retained here. */
export type FinancialSourceRawCause =
  | { readonly kind: "enrollment"; readonly challengeRef: string; readonly accessTokenHash: string; readonly sid: string; readonly identityGeneration: number }
  | { readonly kind: "grant-revoked"; readonly sid: string; readonly revokedAt: number }
  | { readonly kind: "issuer-session-revoked"; readonly issuerSessionId: string; readonly revokedAt: number }
  | { readonly kind: "client-revoked"; readonly clientId: string; readonly revokedAt: number }
  | { readonly kind: "identity-generation-advanced"; readonly subject: TakosumiSubject; readonly previousGeneration: number; readonly nextGeneration: number; readonly operationId: string; readonly operationRevision: number; /** Legacy unlink has no durable operation revision; zero is explicit only with this marker. */ readonly legacyUnlink?: true; readonly reason: "reserve" | "activate" | "quarantine" | "abort" | "restore" | "unlink" };

export interface FinancialSourceRawRecord {
  readonly raw: FinancialSourceRawEvent;
  readonly parent: FinancialSourceParentScope;
  readonly parentRevision: number;
  readonly cause: FinancialSourceRawCause;
  readonly capturedAt: number;
}

/** A pending row retains the COMPLETE immutable configured receiver set. ACKs
 * live separately; pending is removed only after every exact receiver ACK. */
export interface FinancialSourcePendingRecord {
  readonly registration: FinancialSourceRegistration;
  readonly eventRef: string;
  readonly createdAt: number;
}

export interface FinancialSourcePendingPage {
  readonly entries: readonly FinancialSourcePendingRecord[];
  readonly nextCursor?: string;
}

export interface FinancialSourceMaterializationRecord {
  readonly rawRecord: FinancialSourceRawRecord;
  readonly materialization: FinancialSourceMaterialization;
}

export interface FinancialSourceMaterializationMutation {
  /** CAS the entire immutable owner payload, not merely wire metadata. */
  readonly expectedRaw: FinancialSourceRawRecord;
  readonly expectedPredecessor?: FinancialSourceMaterializationRecord;
  readonly materialization: FinancialSourceMaterialization;
}

export interface FinancialSourceReceiptMutation {
  readonly expectedMaterialization: FinancialSourceMaterializationRecord;
  readonly receipt: FinancialSourceReceiptRecord;
}

/** Optional ports keep ordinary self-host Accounts independent of hosted mode. */
export interface HostedIdentityStore {
  /** Read the live grant and generation at one storage snapshot. A missing,
   * aliased or fenced account, or a revoked session/client, yields no result. */
  findHostedGrantAuthority?(
    input: HostedGrantAuthorityInput,
  ): Promise<HostedGrantAuthoritySnapshot | undefined>;
  /** Read the exact access token and its requested grant authority in one storage snapshot. */
  findHostedGrantAuthorityWithAccessToken?(
    input: HostedGrantAuthorityInput,
    token: string,
  ): Promise<{ record: TokenRecord; authority: HostedGrantAuthoritySnapshot | undefined } | undefined>;
  pruneConnectionOAuthAttempts?(input: ConnectionOAuthAttemptSweepInput): ConnectionOAuthAttemptSweepResult | Promise<ConnectionOAuthAttemptSweepResult>;
  createConnectionOAuthAttempt?(record: ConnectionOAuthAttemptRecord): boolean | Promise<boolean>;
  consumeConnectionOAuthAttempt?(id: string, browserBindingHash: string, now: number):
    ConnectionOAuthAttemptRecord | undefined | Promise<ConnectionOAuthAttemptRecord | undefined>;
  registerFinancialSourceRegistration?(registration: FinancialSourceRegistration): Promise<boolean>;
  findFinancialSourceRegistration?(registrationRef: string): Promise<FinancialSourceRegistration | undefined>;
  findFinancialSourceParent?(scope: FinancialSourceParentScope): Promise<FinancialSourceParentHead | undefined>;
  enrollFinancialSourceParents?(input: FinancialSourceEnrollmentMutation): Promise<FinancialSourceParentVector<FinancialSourceParentHead> | undefined>;
  issueFinancialSourceProof?(input: FinancialSourceProofMutation): Promise<FinancialSourceProofRecord | undefined>;
  findFinancialSourceProof?(proofRef: string): Promise<FinancialSourceProofRecord | undefined>;
  findFinancialSourceProofsForOriginalRequest?(input: FinancialSourceProofLookup): Promise<readonly FinancialSourceProofRecord[]>;
  revokeHostedOidcScope?(input: FinancialSourceRevocationMutation): Promise<boolean>;
  findFinancialSourceRaw?(eventRef: string): Promise<FinancialSourceRawRecord | undefined>;
  listFinancialSourcePending?(input: { readonly registrationRef: string; readonly after?: string; readonly limit: number }): Promise<FinancialSourcePendingPage>;
  findFinancialSourceMaterialization?(eventRef: string): Promise<FinancialSourceMaterializationRecord | undefined>;
  commitFinancialSourceMaterialization?(input: FinancialSourceMaterializationMutation): Promise<boolean>;
  findFinancialSourceReceipt?(input: { readonly registrationRef: string; readonly eventRef: string; readonly receiverRef: string }): Promise<FinancialSourceReceiptRecord | undefined>;
  recordFinancialSourceReceipt?(input: FinancialSourceReceiptMutation): Promise<boolean>;
  createOwnerOperationContextEvidence?(record: import("./owner-operation-contract.ts").OwnerOperationContextEvidence): Promise<boolean>;
  findOwnerOperationContextEvidence?(input: import("./owner-operation-evidence.ts").OwnerOperationContextEvidenceLookup): Promise<import("./owner-operation-contract.ts").OwnerOperationContextEvidence | undefined>;
  createOwnerOperationReceiptEvidence?(record: import("./owner-operation-contract.ts").OwnerOperationReceiptEvidence): Promise<boolean>;
  findOwnerOperationReceiptEvidence?(input: import("./owner-operation-evidence.ts").OwnerOperationReceiptEvidenceLookup): Promise<import("./owner-operation-contract.ts").OwnerOperationReceiptEvidence | undefined>;
  findReviewedRecoveryApproval?(digest: string): Promise<import("./reviewed-recovery-state.ts").ReviewedRecoveryApprovalRecord | undefined>;
  findCurrentReviewedRecoveryApproval?(operationId: string): Promise<import("./reviewed-recovery-state.ts").ReviewedRecoveryApprovalPointer | undefined>;
  findReviewedRecoveryApprovalByRef?(input: {operationId:string;recoveryId:string;reviewedApprovalRef:string}): Promise<string | undefined>;
  compareAndSetReviewedRecoveryApproval?(input: import("./reviewed-recovery-state.ts").ReviewedRecoveryApprovalMutation): Promise<boolean>;
  createCredentialUnlinkAuthorityTicket?(
    record: import("./identity-context-state.ts").CredentialUnlinkAuthorityTicket,
  ): boolean | Promise<boolean>;
  findCredentialUnlinkAuthorityTicket?(
    operationId: string,
  ):
    | import("./identity-context-state.ts").CredentialUnlinkAuthorityTicket
    | undefined
    | Promise<
        | import("./identity-context-state.ts").CredentialUnlinkAuthorityTicket
        | undefined
      >;
  createIdentityMergeContextPlan?(
    record: IdentityMergeContextPlanRecord,
  ): boolean | Promise<boolean>;
  findIdentityMergeContextPlan?(
    planId: string,
  ):
    | IdentityMergeContextPlanRecord
    | undefined
    | Promise<IdentityMergeContextPlanRecord | undefined>;
  createIdentityMergeContextReceipt?(
    record: IdentityMergeContextReceipt,
  ): boolean | Promise<boolean>;
  findIdentityMergeContextReceipt?(
    receiptId: string,
  ):
    | IdentityMergeContextReceipt
    | undefined
    | Promise<IdentityMergeContextReceipt | undefined>;
  findIdentityMergeLock?(
    subject: TakosumiSubject,
  ): IdentityMergeLock | undefined | Promise<IdentityMergeLock | undefined>;
  createCredentialUnlinkIntent?(
    record: CredentialUnlinkIntent,
  ): boolean | Promise<boolean>;
  findCredentialUnlinkIntent?(
    operationId: string,
  ):
    | CredentialUnlinkIntent
    | undefined
    | Promise<CredentialUnlinkIntent | undefined>;
  createCredentialUnlinkReceipt?(
    record: CredentialUnlinkReceipt,
  ): boolean | Promise<boolean>;
  findCredentialUnlinkReceipt?(
    receiptId: string,
  ):
    | CredentialUnlinkReceipt
    | undefined
    | Promise<CredentialUnlinkReceipt | undefined>;
  completeCredentialUnlink?(
    input: CredentialUnlinkMutation,
  ): boolean | Promise<boolean>;
  listIdentityMergeOperations?(input: {
    after?: string;
    limit: number;
  }): IdentityMergeRetryPage | Promise<IdentityMergeRetryPage>;
  findIdentityMergeRetryCheckpoint?(
    key: string,
  ):
    | IdentityMergeRetryCheckpoint
    | undefined
    | Promise<IdentityMergeRetryCheckpoint | undefined>;
  compareAndSetIdentityMergeRetryCheckpoint?(
    input: IdentityMergeRetryCheckpointMutation,
  ): boolean | Promise<boolean>;
  findHostedAccountSessionAnchor?(
    sessionId: string,
  ): string | undefined | Promise<string | undefined>;
  createIdentityOperationReceipt?(
    record: IdentityOperationReceiptRecord,
  ): boolean | Promise<boolean>;
  findIdentityOperationReceipt?(
    receiptId: string,
  ):
    | IdentityOperationReceiptRecord
    | undefined
    | Promise<IdentityOperationReceiptRecord | undefined>;
  isHostedOidcSessionHashRevoked?(
    issuerSessionHash: string,
  ): boolean | Promise<boolean>;
  listCanonicalUpstreamIdentities?(
    subject: TakosumiSubject,
  ):
    | readonly UpstreamIdentityRecord[]
    | Promise<readonly UpstreamIdentityRecord[]>;
  getAccountAuthenticationGeneration?(
    subject: TakosumiSubject,
  ): number | Promise<number>;
  hashAccountSessionId?(sessionId: string): string | Promise<string>;
  isHostedOidcClientRevoked?(clientId: string): boolean | Promise<boolean>;
  isHostedOidcSessionRevoked?(
    issuerSessionId: string,
  ): boolean | Promise<boolean>;
  saveAccountEmailProof?(record: AccountEmailProofRecord): void | Promise<void>;
  findAccountEmailProof?(
    subject: TakosumiSubject,
  ):
    | AccountEmailProofRecord
    | undefined
    | Promise<AccountEmailProofRecord | undefined>;
  findAccountsByEmailCandidate?(
    address: string,
  ):
    | readonly TakosumiAccountRecord[]
    | Promise<readonly TakosumiAccountRecord[]>;
  findCanonicalAccount?(
    subject: TakosumiSubject,
  ):
    | TakosumiAccountRecord
    | undefined
    | Promise<TakosumiAccountRecord | undefined>;
  isAccountAuthenticationFenced?(
    subject: TakosumiSubject,
  ): boolean | Promise<boolean>;
  findUpstreamIdentityStatus?(
    identity: Pick<
      UpstreamIdentityRecord,
      "providerId" | "upstreamIssuer" | "upstreamSubject"
    >,
  ):
    | UpstreamIdentityStatusRecord
    | undefined
    | Promise<UpstreamIdentityStatusRecord | undefined>;
  saveUpstreamLoginTransaction?(
    record: UpstreamLoginTransactionRecord,
  ): void | Promise<void>;
  consumeUpstreamLoginTransaction?(
    id: string,
    browserBindingHash: string,
    now: number,
  ):
    | UpstreamLoginTransactionRecord
    | undefined
    | Promise<UpstreamLoginTransactionRecord | undefined>;
  saveHostedOidcGrant?(record: HostedOidcGrantRecord): void | Promise<void>;
  findHostedOidcGrant?(
    sid: string,
  ):
    | HostedOidcGrantRecord
    | undefined
    | Promise<HostedOidcGrantRecord | undefined>;
  findHostedOidcGrantForSession?(input: {
    issuerSessionId: string;
    clientId: string;
    subject: TakosumiSubject;
  }):
    | HostedOidcGrantRecord
    | undefined
    | Promise<HostedOidcGrantRecord | undefined>;
  findHostedOidcGrantForCode?(
    authorizationCodeHash: string,
  ):
    | HostedOidcGrantRecord
    | undefined
    | Promise<HostedOidcGrantRecord | undefined>;
  revokeHostedOidcGrant?(sid: string, now: number): void | Promise<void>;
  revokeHostedOidcSessionGrants?(
    issuerSessionId: string,
    now: number,
  ): void | Promise<void>;
  revokeHostedOidcClientGrants?(
    clientId: string,
    now: number,
  ): void | Promise<void>;
  touchHostedAccountSession?(
    sessionId: string,
    now: number,
    idleExpiresAt: number,
  ): boolean | Promise<boolean>;
  createIdentityMergeOperation?(
    record: IdentityMergeOperation,
  ): boolean | Promise<boolean>;
  findIdentityMergeOperation?(
    operationId: string,
  ):
    | IdentityMergeOperation
    | undefined
    | Promise<IdentityMergeOperation | undefined>;
  compareAndSetIdentityMerge?(
    input: IdentityMergeMutation,
  ): boolean | Promise<boolean>;
  unlinkCanonicalUpstreamIdentity?(
    input: UnlinkUpstreamIdentityInput,
  ): boolean | Promise<boolean>;
}

export function upstreamIdentityKey(
  identity: Pick<
    UpstreamIdentityRecord,
    "providerId" | "upstreamIssuer" | "upstreamSubject"
  >,
): string {
  return JSON.stringify([
    identity.providerId,
    identity.upstreamIssuer,
    identity.upstreamSubject,
  ]);
}

/** ECMAScript String.trim WhiteSpace + LineTerminator code points. SQL candidate
 * predicates use this exact set rather than database-default ASCII-space trim.
 * U+0085 and U+180E are deliberately excluded. Historical contacts stay intact. */
export const MERGE_EMAIL_TRIM_CODE_POINTS = [
  0x0009, 0x000a, 0x000b, 0x000c, 0x000d, 0x0020, 0x00a0, 0x1680, 0x2000,
  0x2001, 0x2002, 0x2003, 0x2004, 0x2005, 0x2006, 0x2007, 0x2008, 0x2009,
  0x200a, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000, 0xfeff,
] as const;

/** Conservative matching: preserve ASCII local case and aliases, IDNA domain only. */
export function normalizeMergeEmail(value: string): string | undefined {
  const address = value.trim();
  const at = address.lastIndexOf("@");
  const local = address.slice(0, at);
  const domain = address.slice(at + 1);
  if (
    at < 1 ||
    at !== address.indexOf("@") ||
    local.length > 64 ||
    !/^[\x21-\x7e]+$/.test(local) ||
    /[<>(),:;\\[\]\"]/.test(local) ||
    !domain ||
    /[\s/:?#@%\\]/.test(domain)
  )
    return undefined;
  try {
    const host = new URL(`https://${domain}`).hostname;
    if (
      !host ||
      host.startsWith("[") ||
      host.endsWith(".") ||
      !host.includes(".") ||
      // ASCII domains may change case only. URL IPv4 shortcuts and other
      // host canonicalization are not part of conservative email matching.
      (/^[\x00-\x7f]+$/.test(domain) &&
        host.toLowerCase() !== domain.toLowerCase())
    )
      return undefined;
    return `${local}@${host.toLowerCase()}`;
  } catch {
    return undefined;
  }
}
