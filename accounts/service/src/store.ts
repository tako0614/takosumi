import { MemoryPasswordAuthStore, memoryPasswordSubjectActive, memoryPasswordRevocationAllowed, type PasswordAuthStore } from "./password-store.ts";
import type { ConnectionOAuthAttemptRecord, ConnectionOAuthAttemptSweepInput, ConnectionOAuthAttemptSweepResult } from "./connection-oauth-attempt.ts";
import { prepareInterfaceInvocationAccessRecord } from "../../../contract/internal-interface-invocation-source.ts";
import type {
  AccountSessionRecord,
  AuthorizationCodeRecord,
  TakosumiAccountRecord,
  TokenRecord,
  UpstreamIdentityRecord,
} from "./account-identity-records.ts";
import { hashSessionId } from "./session-hash-salt.ts";
import {
  passkeyChallengeAdmissionPolicy,
  passkeyChallengeSweepLimit,
  passkeyChallengeWindowStart,
  type PasskeyChallengeAdmissionInput,
  type PasskeyChallengeSweepInput,
  type PasskeyChallengeSweepResult,
} from "./passkeys/passkey-challenge-policy.ts";
import { HostedIdentityRecords } from "./hosted-identity-records.ts";
import type { IdentityOperationReceiptRecord, AccountEmailProofRecord, HostedOidcGrantRecord, IdentityMergeMutation, IdentityMergeOperation, UnlinkUpstreamIdentityInput, UpstreamIdentityStatusRecord, UpstreamLoginTransactionRecord } from "./identity-state.ts";
import { MemoryIdentityRecordRepository } from "./memory-identity-records.ts";
import type { TakosumiSubject } from "@takosjp/takosumi-accounts-contract";
import {
  assertPersonalAccessTokenAppAttenuation,
  assertPersonalAccessTokenInventoryPageInput,
  type PersonalAccessTokenAppAttenuation,
  type PersonalAccessTokenInventoryPageInput,
  type PersonalAccessTokenRecord,
} from "./pat-record-policy.ts";
import type {
  RefreshChainRetentionPageInput,
  RefreshChainRetentionPageResult,
  RefreshChainRetentionPhase,
} from "./refresh-chain-retention.ts";
import { sha256Text } from "./encoding.ts";
import {
  MAX_REFRESH_CHAIN_RETENTION_DEPENDENCIES,
  refreshChainRetentionNow,
} from "./refresh-chain-retention.ts";
import type { FinancialSourceRegistration, FinancialSourceReceiptRecord } from "./financial-source-contract.ts";
import type {
  FinancialSourceParentScope, FinancialSourceParentHead, FinancialSourceParentVector,
  FinancialSourceEnrollmentMutation, FinancialSourceProofMutation, FinancialSourceProofRecord,
  FinancialSourceRevocationMutation, FinancialSourceRawRecord, FinancialSourcePendingPage,
  FinancialSourceMaterializationRecord, FinancialSourceMaterializationMutation, FinancialSourceReceiptMutation,
} from "./identity-state.ts";

import type {
  AccountsStore,
  OidcClientRecord,
  PasskeyCredentialRecord,
  PersonalAccessTokenInventoryPage,
  PrivacyRequestRecord,
  RefreshChainPruneResult,
} from "./store-contract.ts";
import {
  MemoryNotificationPusherRecords,
  type NotificationPusherStore,
} from "./notification-pushers-store.ts";
import {
  MemoryNotificationDeliveryRecords,
  type NotificationDeliveryStore,
} from "./notification-deliveries-store.ts";
export type { AccountEmailProofRecord, UpstreamLoginTransactionRecord, HostedOidcGrantRecord, IdentityMergeOperation, IdentityMergeMutation, UnlinkUpstreamIdentityInput, UpstreamIdentityStatusRecord } from "./identity-state.ts";
export type {
  AccountSessionRecord,
  AuthorizationCodeRecord,
  TakosumiAccountRecord,
  TokenRecord,
  UpstreamIdentityRecord,
} from "./account-identity-records.ts";
export {
  assertPersonalAccessTokenAppAttenuation,
  assertPersonalAccessTokenInventoryPageInput,
  PERSONAL_ACCESS_TOKEN_INVENTORY_MAX_LIMIT,
  personalAccessTokenStoredAppIdsAreWellFormed,
} from "./pat-record-policy.ts";
export type {
  PersonalAccessTokenAppAttenuation,
  PersonalAccessTokenInventoryCursor,
  PersonalAccessTokenInventoryPageInput,
  PersonalAccessTokenRecord,
} from "./pat-record-policy.ts";
export type {
  AccountsBearerCredentialCandidates,
  AccountsStore,
  OidcClientAuthMethod,
  OidcClientRecord,
  PasskeyCredentialRecord,
  PersonalAccessTokenInventoryPage,
  PrivacyRequestKind,
  PrivacyRequestRecord,
  PrivacyRequestStatus,
  RefreshChainPruneResult,
} from "./store-contract.ts";

function comparePersonalAccessTokenInventoryTuple(
  left: PersonalAccessTokenRecord,
  right: PersonalAccessTokenRecord,
): number {
  return (
    left.createdAt - right.createdAt ||
    (left.tokenId < right.tokenId ? -1 : left.tokenId > right.tokenId ? 1 : 0)
  );
}

export class InMemoryAccountsStore implements AccountsStore {
  readonly #accounts = new Map<TakosumiSubject, TakosumiAccountRecord>();
  readonly #upstreamIdentities = new Map<string, UpstreamIdentityRecord>();
  readonly #passkeyCredentials = new Map<string, PasskeyCredentialRecord>();
  readonly #accountSessions = new Map<string, AccountSessionRecord>();
  readonly #privacyRequests = new Map<string, PrivacyRequestRecord>();
  readonly #privacyRequestsBySubject = new Map<TakosumiSubject, Set<string>>();
  readonly #notificationPushers = new MemoryNotificationPusherRecords();
  readonly #notificationDeliveries = new MemoryNotificationDeliveryRecords();
  readonly #authorizationCodes = new Map<string, AuthorizationCodeRecord>();
  readonly #accessTokens = new Map<string, TokenRecord>();
  readonly #refreshTokens = new Map<string, TokenRecord>();
  readonly #personalAccessTokens = new Map<string, PersonalAccessTokenRecord>();
  readonly #personalAccessTokenIdsBySecret = new Map<string, string>();
  readonly #oidcClients = new Map<string, OidcClientRecord>();
  readonly #oidcClientsByCapsule = new Map<string, string>();
  // F30: persistent refresh-token rotation chain state. Each Map / Set
  // is the in-memory analogue of the corresponding accounts_v1 table the
  // production migration adds (refresh_chain_links / revoked_refresh_roots
  // / consumed_authorization_codes / auth_code_token_links).
  readonly #refreshChainChildren = new Map<string, string>();
  readonly #refreshChainRoots = new Map<string, string>();
  readonly #refreshChainMembers = new Map<string, Set<string>>();
  readonly #refreshChainTokenEdges = new Map<string, number>();
  // revoked-root -> revokedAt ms. Read by isRefreshRootRevoked (defense in
  // depth on the refresh path) and pruned by pruneRefreshChainPage.
  readonly #revokedRefreshChainRoots = new Map<string, number>();
  // code -> consumedAt ms, for time-based retention.
  readonly #consumedAuthorizationCodes = new Map<string, number>();
  readonly #authorizationCodeTokens = new Map<
    string,
    { access: Set<string>; refresh: Set<string>; createdAt: number }
  >();
  readonly #refreshChainAccessTokens = new Map<string, Set<string>>();
  // `${root}\n${access}` -> createdAt ms. This mirrors the durable
  // refresh_chain_access_tokens row timestamp so the in-memory reference
  // adapter can exercise the same bounded retention cursor contract.
  readonly #refreshChainAccessTokenCreatedAt = new Map<string, number>();
  // parent-token -> createdAt ms for refresh_chain_links retention.
  readonly #refreshChainLinkCreatedAt = new Map<string, number>();
  readonly #refreshChainRetentionIndexes = new Map<
    RefreshChainRetentionPhase,
    Array<{ readonly at: number; readonly key: string }>
  >([
    ["chain_links", []],
    ["chain_access_tokens", []],
    ["revoked_roots", []],
    ["consumed_codes", []],
    ["auth_code_token_links", []],
  ]);
  // WebAuthn challenge store: key -> { challenge, expiresAt }. Single-shot
  // delete-on-read via consumePasskeyChallenge.
  readonly #passkeyChallenges = new Map<
    string,
    { challenge: string; expiresAt: number }
  >();
  #passkeyChallengeSweep: Iterator<[
    string, { challenge: string; expiresAt: number },
  ]> | undefined;
  #passkeyWindowStart = -1;

  readonly #identityRecords = new MemoryIdentityRecordRepository(this.#accounts, this.#accountSessions, this.#upstreamIdentities, (subjects, now) => {
    for (const [key, value] of this.#accountSessions) if (subjects.includes(value.subject)) this.#accountSessions.delete(key);
    for (const [key, value] of this.#authorizationCodes) if (subjects.includes(value.subject) || value.takosumiSubject && subjects.includes(value.takosumiSubject)) this.#authorizationCodes.delete(key);
    for (const map of [this.#accessTokens, this.#refreshTokens]) for (const [key, value] of map) if (subjects.includes(value.subject) || value.takosumiSubject && subjects.includes(value.takosumiSubject)) map.delete(key);
  }, (accessToken) => this.#accessTokens.get(accessToken));
  readonly #hosted = new HostedIdentityRecords(this.#identityRecords, this);
  readonly passwordAuth: PasswordAuthStore = new MemoryPasswordAuthStore(this.#accounts, (subject, now) => {
    const key = `authentication_generations\n${subject}`;
    const previous = this.#identityRecords.records.get(key) as { generation: number } | undefined;
    this.#identityRecords.records.set(key, { subject, generation: (previous?.generation ?? 0) + 1 });
    this.#identityRecords.revoke([subject], now);
    for (const [key, value] of this.#identityRecords.records) {
      const grant = value as { subject?: string };
      if (key.startsWith("hosted_oidc_grants\n") && grant.subject === subject) {
        this.#identityRecords.records.set(key, { ...grant, revokedAt: now });
      }
    }
  }, (subject, authorization, fallbackAnchor) => {
    const session = this.#accountSessions.get(authorization.sessionId);
    const records = this.#identityRecords.records;
    const generation = (records.get(`authentication_generations\n${subject}`) as { generation: number } | undefined)?.generation ?? 0;
    const lock = records.get(`identity_merge_locks\n${subject}`) as { operationId: string } | undefined;
    const operation = lock ? records.get(`identity_merge_operations\n${lock.operationId}`) as { status: string } | undefined : undefined;
    return session?.subject === subject && session.expiresAt > authorization.now &&
      (session.absoluteExpiresAt === undefined || session.absoluteExpiresAt > authorization.now) &&
      (session.policy !== "hosted" || session.absoluteExpiresAt !== undefined && session.absoluteExpiresAt > authorization.now &&
        !records.has(`hosted_oidc_revoked_sessions\n${session.issuerSessionId ?? fallbackAnchor}`)) &&
      (session.identityGeneration ?? 0) === authorization.generation && generation === authorization.generation &&
      !records.has(`canonical_accounts\n${subject}`) && (!lock || operation?.status === "active");
  }, (subject) => memoryPasswordSubjectActive(this.#identityRecords.records, subject),
  (subject) => memoryPasswordRevocationAllowed(this.#identityRecords.records, subject));

  registerFinancialSourceRegistration(registration: FinancialSourceRegistration): Promise<boolean> { return this.#hosted.registerFinancialSourceRegistration(registration); }
  findFinancialSourceRegistration(registrationRef: string): Promise<FinancialSourceRegistration | undefined> { return this.#hosted.findFinancialSourceRegistration(registrationRef); }
  findFinancialSourceParent(scope: FinancialSourceParentScope): Promise<FinancialSourceParentHead | undefined> { return this.#hosted.findFinancialSourceParent(scope); }
  enrollFinancialSourceParents(input: FinancialSourceEnrollmentMutation): Promise<FinancialSourceParentVector<FinancialSourceParentHead> | undefined> { return this.#hosted.enrollFinancialSourceParents(input); }
  issueFinancialSourceProof(input: FinancialSourceProofMutation): Promise<FinancialSourceProofRecord | undefined> { return this.#hosted.issueFinancialSourceProof(input); }
  findFinancialSourceProof(proofRef: string): Promise<FinancialSourceProofRecord | undefined> { return this.#hosted.findFinancialSourceProof(proofRef); }
  findFinancialSourceProofsForOriginalRequest(input: Parameters<HostedIdentityRecords["findFinancialSourceProofsForOriginalRequest"]>[0]): ReturnType<HostedIdentityRecords["findFinancialSourceProofsForOriginalRequest"]> { return this.#hosted.findFinancialSourceProofsForOriginalRequest(input); }
  revokeHostedOidcScope(input: FinancialSourceRevocationMutation): Promise<boolean> { return this.#hosted.revokeHostedOidcScope(input); }
  findFinancialSourceRaw(eventRef: string): Promise<FinancialSourceRawRecord | undefined> { return this.#hosted.findFinancialSourceRaw(eventRef); }
  listFinancialSourcePending(input: { readonly registrationRef: string; readonly after?: string; readonly limit: number }): Promise<FinancialSourcePendingPage> { return this.#hosted.listFinancialSourcePending(input); }
  findFinancialSourceMaterialization(eventRef: string): Promise<FinancialSourceMaterializationRecord | undefined> { return this.#hosted.findFinancialSourceMaterialization(eventRef); }
  commitFinancialSourceMaterialization(input: FinancialSourceMaterializationMutation): Promise<boolean> { return this.#hosted.commitFinancialSourceMaterialization(input); }
  findFinancialSourceReceipt(input: { readonly registrationRef: string; readonly eventRef: string; readonly receiverRef: string }): Promise<FinancialSourceReceiptRecord | undefined> { return this.#hosted.findFinancialSourceReceipt(input); }
  recordFinancialSourceReceipt(input: FinancialSourceReceiptMutation): Promise<boolean> { return this.#hosted.recordFinancialSourceReceipt(input); }

  createOwnerOperationContextEvidence(record: import("./owner-operation-contract.ts").OwnerOperationContextEvidence): Promise<boolean> { return this.#hosted.createOwnerOperationContextEvidence(record); }
  findOwnerOperationContextEvidence(input: import("./owner-operation-evidence.ts").OwnerOperationContextEvidenceLookup): Promise<import("./owner-operation-contract.ts").OwnerOperationContextEvidence | undefined> { return this.#hosted.findOwnerOperationContextEvidence(input); }
  createOwnerOperationReceiptEvidence(record: import("./owner-operation-contract.ts").OwnerOperationReceiptEvidence): Promise<boolean> { return this.#hosted.createOwnerOperationReceiptEvidence(record); }
  findOwnerOperationReceiptEvidence(input: import("./owner-operation-evidence.ts").OwnerOperationReceiptEvidenceLookup): Promise<import("./owner-operation-contract.ts").OwnerOperationReceiptEvidence | undefined> { return this.#hosted.findOwnerOperationReceiptEvidence(input); }
  findReviewedRecoveryApproval(digest: string): Promise<import("./reviewed-recovery-state.ts").ReviewedRecoveryApprovalRecord | undefined> { return this.#hosted.findReviewedRecoveryApproval(digest); }
  findCurrentReviewedRecoveryApproval(operationId: string): Promise<import("./reviewed-recovery-state.ts").ReviewedRecoveryApprovalPointer | undefined> { return this.#hosted.findCurrentReviewedRecoveryApproval(operationId); }
  findReviewedRecoveryApprovalByRef(input: {operationId:string;recoveryId:string;reviewedApprovalRef:string}): Promise<string | undefined> { return this.#hosted.findReviewedRecoveryApprovalByRef(input); }
  compareAndSetReviewedRecoveryApproval(input: import("./reviewed-recovery-state.ts").ReviewedRecoveryApprovalMutation): Promise<boolean> { return this.#hosted.compareAndSetReviewedRecoveryApproval(input); }

  async findHostedAccountSessionAnchor(sessionId: string): Promise<string|undefined> { return this.#hosted.findHostedAccountSessionAnchor(await hashSessionId(sessionId)); }
  createCredentialUnlinkIntent(record: import("./identity-unlink-state.ts").CredentialUnlinkIntent): Promise<boolean> { return this.#hosted.createCredentialUnlinkIntent(record); }
  findCredentialUnlinkIntent(id: string): Promise<import("./identity-unlink-state.ts").CredentialUnlinkIntent | undefined> { return this.#hosted.findCredentialUnlinkIntent(id); }
  createCredentialUnlinkReceipt(record: import("./identity-unlink-state.ts").CredentialUnlinkReceipt): Promise<boolean> { return this.#hosted.createCredentialUnlinkReceipt(record); }
  findCredentialUnlinkReceipt(id: string): Promise<import("./identity-unlink-state.ts").CredentialUnlinkReceipt | undefined> { return this.#hosted.findCredentialUnlinkReceipt(id); }
  completeCredentialUnlink(input: import("./identity-unlink-state.ts").CredentialUnlinkMutation): Promise<boolean> { return this.#hosted.completeCredentialUnlink(input); }
  listIdentityMergeOperations(input: {after?:string;limit:number}): Promise<import("./identity-state.ts").IdentityMergeRetryPage> { return this.#hosted.listIdentityMergeOperations(input); }
  findIdentityMergeRetryCheckpoint(key:string):Promise<import("./identity-state.ts").IdentityMergeRetryCheckpoint|undefined>{return this.#hosted.findIdentityMergeRetryCheckpoint(key);}
  compareAndSetIdentityMergeRetryCheckpoint(input:import("./identity-state.ts").IdentityMergeRetryCheckpointMutation):Promise<boolean>{return this.#hosted.compareAndSetIdentityMergeRetryCheckpoint(input);}
  createCredentialUnlinkAuthorityTicket(record:import("./identity-context-state.ts").CredentialUnlinkAuthorityTicket):Promise<boolean>{return this.#hosted.createCredentialUnlinkAuthorityTicket(record);}
  findCredentialUnlinkAuthorityTicket(operationId:string):Promise<import("./identity-context-state.ts").CredentialUnlinkAuthorityTicket|undefined>{return this.#hosted.findCredentialUnlinkAuthorityTicket(operationId);}
  createIdentityMergeContextPlan(record:import("./identity-context-state.ts").IdentityMergeContextPlanRecord):Promise<boolean>{return this.#hosted.createIdentityMergeContextPlan(record);}
  findIdentityMergeContextPlan(planId:string):Promise<import("./identity-context-state.ts").IdentityMergeContextPlanRecord|undefined>{return this.#hosted.findIdentityMergeContextPlan(planId);}
  createIdentityMergeContextReceipt(record:import("./identity-context-state.ts").IdentityMergeContextReceipt):Promise<boolean>{return this.#hosted.createIdentityMergeContextReceipt(record);}
  findIdentityMergeContextReceipt(receiptId:string):Promise<import("./identity-context-state.ts").IdentityMergeContextReceipt|undefined>{return this.#hosted.findIdentityMergeContextReceipt(receiptId);}
  findIdentityMergeLock(subject:TakosumiSubject):Promise<import("./identity-context-state.ts").IdentityMergeLock|undefined>{return this.#hosted.findIdentityMergeLock(subject);}
  createIdentityOperationReceipt(record: IdentityOperationReceiptRecord): Promise<boolean> { return this.#hosted.createIdentityOperationReceipt(record); }
  findIdentityOperationReceipt(receiptId: string): Promise<IdentityOperationReceiptRecord | undefined> { return this.#hosted.findIdentityOperationReceipt(receiptId); }
  isHostedOidcSessionHashRevoked(issuerSessionHash: string): Promise<boolean> { return this.#hosted.isHostedOidcSessionHashRevoked(issuerSessionHash); }
  listCanonicalUpstreamIdentities(subject: TakosumiSubject): Promise<readonly UpstreamIdentityRecord[]> { return this.#hosted.listCanonicalUpstreamIdentities(subject); }
  getAccountAuthenticationGeneration(subject: TakosumiSubject): Promise<number> { return this.#hosted.getAccountAuthenticationGeneration(subject); }
  hashAccountSessionId(sessionId: string): Promise<string> { return hashSessionId(sessionId); }
  isHostedOidcClientRevoked(clientId: string): Promise<boolean> { return this.#hosted.isHostedOidcClientRevoked(clientId); }
  isHostedOidcSessionRevoked(issuerSessionId: string): Promise<boolean> { return this.#hosted.isHostedOidcSessionRevoked(issuerSessionId); }
  saveAccountEmailProof(record: AccountEmailProofRecord): Promise<void> { return this.#hosted.saveAccountEmailProof(record); }
  findAccountEmailProof(subject: TakosumiSubject): Promise<AccountEmailProofRecord | undefined> { return this.#hosted.findAccountEmailProof(subject); }
  findAccountsByEmailCandidate(address: string): Promise<readonly TakosumiAccountRecord[]> { return this.#hosted.findAccountsByEmailCandidate(address); }
  findCanonicalAccount(subject: TakosumiSubject): Promise<TakosumiAccountRecord | undefined> { return this.#hosted.findCanonicalAccount(subject); }
  isAccountAuthenticationFenced(subject: TakosumiSubject): Promise<boolean> { return this.#hosted.isAccountAuthenticationFenced(subject); }
  findUpstreamIdentityStatus(identity: Pick<UpstreamIdentityRecord, "providerId" | "upstreamIssuer" | "upstreamSubject">): Promise<UpstreamIdentityStatusRecord | undefined> { return this.#hosted.findUpstreamIdentityStatus(identity); }
  pruneConnectionOAuthAttempts(input: ConnectionOAuthAttemptSweepInput): Promise<ConnectionOAuthAttemptSweepResult> { return this.#hosted.pruneConnectionOAuthAttempts(input); }
  createConnectionOAuthAttempt(record: ConnectionOAuthAttemptRecord): Promise<boolean> { return this.#hosted.createConnectionOAuthAttempt(record); }
  consumeConnectionOAuthAttempt(id: string, browserBindingHash: string, now: number): Promise<ConnectionOAuthAttemptRecord | undefined> { return this.#hosted.consumeConnectionOAuthAttempt(id, browserBindingHash, now); }
  saveUpstreamLoginTransaction(record: UpstreamLoginTransactionRecord): Promise<void> { return this.#hosted.saveUpstreamLoginTransaction(record); }
  consumeUpstreamLoginTransaction(id: string, browserBindingHash: string, now: number): Promise<UpstreamLoginTransactionRecord | undefined> { return this.#hosted.consumeUpstreamLoginTransaction(id, browserBindingHash, now); }
  saveHostedOidcGrant(record: HostedOidcGrantRecord): Promise<void> { return this.#hosted.saveHostedOidcGrant(record); }
  findHostedOidcGrant(sid: string): Promise<HostedOidcGrantRecord | undefined> { return this.#hosted.findHostedOidcGrant(sid); }
  findHostedOidcGrantForSession(input: {issuerSessionId: string; clientId: string; subject: TakosumiSubject}): Promise<HostedOidcGrantRecord | undefined> { return this.#hosted.findHostedOidcGrantForSession(input); }
  findHostedOidcGrantForCode(authorizationCodeHash: string): Promise<HostedOidcGrantRecord | undefined> { return this.#hosted.findHostedOidcGrantForCode(authorizationCodeHash); }
  revokeHostedOidcGrant(sid: string, now: number): Promise<void> { return this.#hosted.revokeHostedOidcGrant(sid, now); }
  revokeHostedOidcSessionGrants(issuerSessionId: string, now: number): Promise<void> { return this.#hosted.revokeHostedOidcSessionGrants(issuerSessionId, now); }
  revokeHostedOidcClientGrants(clientId: string, now: number): Promise<void> { return this.#hosted.revokeHostedOidcClientGrants(clientId, now); }
  touchHostedAccountSession(sessionId: string, now: number, idleExpiresAt: number): Promise<boolean> { return this.#hosted.touchHostedAccountSession(sessionId, now, idleExpiresAt); }
  createIdentityMergeOperation(record: IdentityMergeOperation): Promise<boolean> { return this.#hosted.createIdentityMergeOperation(record); }
  findIdentityMergeOperation(operationId: string): Promise<IdentityMergeOperation | undefined> { return this.#hosted.findIdentityMergeOperation(operationId); }
  compareAndSetIdentityMerge(input: IdentityMergeMutation): Promise<boolean> { return this.#hosted.compareAndSetIdentityMerge(input); }
  unlinkCanonicalUpstreamIdentity(input: UnlinkUpstreamIdentityInput): Promise<boolean> { return this.#hosted.unlinkCanonicalUpstreamIdentity(input); }

  saveAccount(record: TakosumiAccountRecord): void {
    const existing = this.#accounts.get(record.subject);
    this.#accounts.set(record.subject, {
      ...existing,
      ...record,
      emailVerified: record.emailVerified ?? existing?.emailVerified,
      termsVersion: record.termsVersion ?? existing?.termsVersion,
      termsAcceptedAt: record.termsAcceptedAt ?? existing?.termsAcceptedAt,
      termsAcceptedSource:
        record.termsAcceptedSource ?? existing?.termsAcceptedSource,
    });
  }

  findAccount(subject: TakosumiSubject): TakosumiAccountRecord | undefined {
    return this.#accounts.get(subject);
  }

  findAccountByVerifiedEmail(email: string): TakosumiAccountRecord | undefined {
    const normalized = normalizeAccountEmail(email);
    if (!normalized) return undefined;
    for (const account of this.#accounts.values()) {
      if (
        account.emailVerified === true &&
        normalizeAccountEmail(account.email) === normalized
      ) {
        return account;
      }
    }
    return undefined;
  }

  linkUpstreamIdentityIfAbsent(record: UpstreamIdentityRecord): boolean { const key=upstreamIdentityKey(record); if(this.#upstreamIdentities.has(key))return false; this.#upstreamIdentities.set(key,{...record}); return true; }

  linkUpstreamIdentity(record: UpstreamIdentityRecord): void {
    this.#upstreamIdentities.set(upstreamIdentityKey(record), record);
  }

  findUpstreamIdentity(input: {
    providerId: string;
    upstreamIssuer: string;
    upstreamSubject: string;
  }): UpstreamIdentityRecord | undefined {
    return this.#upstreamIdentities.get(upstreamIdentityKey(input));
  }

  savePasskeyCredential(record: PasskeyCredentialRecord): void {
    this.#passkeyCredentials.set(record.credentialId, record);
  }

  findPasskeyCredential(
    credentialId: string,
  ): PasskeyCredentialRecord | undefined {
    return this.#passkeyCredentials.get(credentialId);
  }

  listPasskeyCredentialsForSubject(
    subject: TakosumiSubject,
  ): readonly PasskeyCredentialRecord[] {
    return [...this.#passkeyCredentials.values()].filter(
      (credential) => credential.subject === subject,
    );
  }

  saveAccountSession(record: AccountSessionRecord): void | Promise<void> {
    if(record.policy==="hosted")return (async()=>{await this.#hosted.rememberHostedAccountSessionAnchor(await hashSessionId(record.sessionId),record);this.#accountSessions.set(record.sessionId,record);})();
    this.#accountSessions.set(record.sessionId, record);
  }

  findAccountSession(sessionId: string): AccountSessionRecord | undefined {
    return this.#accountSessions.get(sessionId);
  }

  deleteAccountSession(sessionId: string): void {
    this.#accountSessions.delete(sessionId);
  }

  replaceAccountSession(previousSessionId: string, next: AccountSessionRecord): boolean | Promise<boolean> {
    const replace=()=>{
      if(!this.#accountSessions.has(previousSessionId)||this.#accountSessions.has(next.sessionId))return false;
      this.#accountSessions.set(next.sessionId,structuredClone(next));this.#accountSessions.delete(previousSessionId);return true;
    };
    if(next.policy==="hosted")return (async()=>{await this.#hosted.rememberHostedAccountSessionAnchor(await hashSessionId(next.sessionId),next);return replace();})();
    return replace();
  }

  saveNotificationPusher(...args: Parameters<NotificationPusherStore["saveNotificationPusher"]>) { return this.#notificationPushers.saveNotificationPusher(...args); }
  hasAnyNotificationPusher(...args: Parameters<NotificationPusherStore["hasAnyNotificationPusher"]>) { return this.#notificationPushers.hasAnyNotificationPusher(...args); }
  listNotificationPushersForSubject(...args: Parameters<NotificationPusherStore["listNotificationPushersForSubject"]>) { return this.#notificationPushers.listNotificationPushersForSubject(...args); }
  findNotificationPusher(...args: Parameters<NotificationPusherStore["findNotificationPusher"]>) { return this.#notificationPushers.findNotificationPusher(...args); }
  deleteNotificationPusher(...args: Parameters<NotificationPusherStore["deleteNotificationPusher"]>) { return this.#notificationPushers.deleteNotificationPusher(...args); }
  removeNotificationPusher(...args: Parameters<NotificationPusherStore["removeNotificationPusher"]>) { return this.#notificationPushers.removeNotificationPusher(...args); }
  recordNotificationPusherOutcome(...args: Parameters<NotificationPusherStore["recordNotificationPusherOutcome"]>) { return this.#notificationPushers.recordNotificationPusherOutcome(...args); }
  getNotificationDispatchCursor(...args: Parameters<NotificationDeliveryStore["getNotificationDispatchCursor"]>) { return this.#notificationDeliveries.getNotificationDispatchCursor(...args); }
  compareAndSetNotificationDispatchCursor(...args: Parameters<NotificationDeliveryStore["compareAndSetNotificationDispatchCursor"]>) { return this.#notificationDeliveries.compareAndSetNotificationDispatchCursor(...args); }
  enqueueNotificationDeliveries(...args: Parameters<NotificationDeliveryStore["enqueueNotificationDeliveries"]>) { return this.#notificationDeliveries.enqueueNotificationDeliveries(...args); }
  claimNotificationDeliveries(...args: Parameters<NotificationDeliveryStore["claimNotificationDeliveries"]>) { return this.#notificationDeliveries.claimNotificationDeliveries(...args); }
  settleNotificationDelivery(...args: Parameters<NotificationDeliveryStore["settleNotificationDelivery"]>) { return this.#notificationDeliveries.settleNotificationDelivery(...args); }
  pruneNotificationDeliveries(...args: Parameters<NotificationDeliveryStore["pruneNotificationDeliveries"]>) { return this.#notificationDeliveries.pruneNotificationDeliveries(...args); }

  savePrivacyRequest(record: PrivacyRequestRecord): void {
    const existing = this.#privacyRequests.get(record.requestId);
    if (existing && existing.subject !== record.subject) {
      throw new TypeError(
        "privacy request id is already owned by another subject",
      );
    }
    this.#privacyRequests.set(record.requestId, record);
    const ids =
      this.#privacyRequestsBySubject.get(record.subject) ?? new Set<string>();
    ids.add(record.requestId);
    this.#privacyRequestsBySubject.set(record.subject, ids);
  }

  findPrivacyRequest(requestId: string): PrivacyRequestRecord | undefined {
    return this.#privacyRequests.get(requestId);
  }

  listPrivacyRequestsForSubject(
    subject: TakosumiSubject,
  ): readonly PrivacyRequestRecord[] {
    const ids = this.#privacyRequestsBySubject.get(subject);
    if (!ids) return [];
    return [...ids]
      .flatMap((id) => {
        const record = this.#privacyRequests.get(id);
        return record ? [record] : [];
      })
      .sort(
        (a, b) =>
          b.createdAt - a.createdAt || a.requestId.localeCompare(b.requestId),
      );
  }

  saveAuthorizationCode(code: string, record: AuthorizationCodeRecord): void {
    this.#authorizationCodes.set(code, record);
  }

  consumeAuthorizationCode(code: string): AuthorizationCodeRecord | undefined {
    const record = this.#authorizationCodes.get(code);
    this.#authorizationCodes.delete(code);
    return record;
  }

  saveAccessToken(token: string, record: TokenRecord): void {
    record = prepareInterfaceInvocationAccessRecord(record, true);
    this.#accessTokens.set(token, record);
  }

  findAccessToken(token: string): TokenRecord | undefined {
    return this.#accessTokens.get(token);
  }

  async findAccessTokenByHash(
    tokenHash: string,
  ): Promise<TokenRecord | undefined> {
    for (const [token, record] of this.#accessTokens) {
      if (await sha256Text(token) === tokenHash) return record;
    }
    return undefined;
  }

  saveRefreshToken(token: string, record: TokenRecord): void {
    record = prepareInterfaceInvocationAccessRecord(record, false);
    this.#refreshTokens.set(token, record);
  }

  findRefreshToken(token: string): TokenRecord | undefined {
    return this.#refreshTokens.get(token);
  }

  deleteToken(token: string): void {
    this.#accessTokens.delete(token);
    this.#refreshTokens.delete(token);
  }

  savePersonalAccessToken(
    token: string,
    record: PersonalAccessTokenRecord,
  ): void {
    this.#personalAccessTokens.set(record.tokenId, { ...record });
    this.#personalAccessTokenIdsBySecret.set(token, record.tokenId);
  }

  findPersonalAccessToken(
    token: string,
  ): PersonalAccessTokenRecord | undefined {
    const tokenId = this.#personalAccessTokenIdsBySecret.get(token);
    const record = tokenId
      ? this.#personalAccessTokens.get(tokenId)
      : undefined;
    return record ? { ...record } : undefined;
  }

  findPersonalAccessTokenById(
    subject: TakosumiSubject,
    tokenId: string,
  ): PersonalAccessTokenRecord | undefined {
    const record = this.#personalAccessTokens.get(tokenId);
    return record?.subject === subject ? { ...record } : undefined;
  }

  listPersonalAccessTokensForSubject(
    subject: TakosumiSubject,
  ): readonly PersonalAccessTokenRecord[] {
    return [...this.#personalAccessTokens.values()]
      .filter((record) => record.subject === subject)
      .sort((left, right) => left.createdAt - right.createdAt)
      .map((record) => ({ ...record }));
  }

  listPersonalAccessTokenInventoryPage(
    input: PersonalAccessTokenInventoryPageInput,
  ): PersonalAccessTokenInventoryPage {
    assertPersonalAccessTokenInventoryPageInput(input);
    const records = [...this.#personalAccessTokens.values()]
      .filter((record) => record.subject === input.subject)
      .sort(comparePersonalAccessTokenInventoryTuple);
    const cursorValid = input.cursor
      ? records.some(
          (record) =>
            record.createdAt === input.cursor!.createdAt &&
            record.tokenId === input.cursor!.tokenId,
        )
      : true;
    const after = input.cursor
      ? records.filter(
          (record) =>
            record.createdAt > input.cursor!.createdAt ||
            (record.createdAt === input.cursor!.createdAt &&
              record.tokenId > input.cursor!.tokenId),
        )
      : records;
    return {
      items: after
        .slice(0, input.limit + 1)
        .map((record) => ({ ...record })),
      total: records.length,
      cursorValid,
    };
  }

  attenuatePersonalAccessTokenApps(input: PersonalAccessTokenAppAttenuation): boolean {
    assertPersonalAccessTokenAppAttenuation(input);
    const record = this.#personalAccessTokens.get(input.tokenId);
    if (!record || record.subject !== input.subject ||
      record.workspaceId !== input.expectedWorkspaceId || record.appIds !== undefined) return false;
    this.#personalAccessTokens.set(input.tokenId, { ...record, appIds: [...input.appIds] });
    return true;
  }

  revokePersonalAccessToken(input: {
    subject: TakosumiSubject;
    tokenId: string;
    revokedAt: number;
  }): PersonalAccessTokenRecord | undefined {
    const record = this.#personalAccessTokens.get(input.tokenId);
    if (!record || record.subject !== input.subject) return undefined;
    const updated = { ...record, revokedAt: input.revokedAt };
    this.#personalAccessTokens.set(input.tokenId, updated);
    return { ...updated };
  }

  recordPersonalAccessTokenUsed(tokenId: string, lastUsedAt: number): void {
    const record = this.#personalAccessTokens.get(tokenId);
    if (!record) return;
    this.#personalAccessTokens.set(tokenId, { ...record, lastUsedAt });
  }

  saveOidcClient(record: OidcClientRecord): void {
    const existing = this.#oidcClients.get(record.clientId);
    if (existing && existing.capsuleId !== record.capsuleId) {
      throw new Error(
        `OIDC client ${record.clientId} is already bound to another Capsule`,
      );
    }
    const existingClientId = this.#oidcClientsByCapsule.get(record.capsuleId);
    if (existingClientId && existingClientId !== record.clientId) {
      throw new Error(
        `Capsule ${record.capsuleId} already has another OIDC client`,
      );
    }
    this.#oidcClients.set(record.clientId, record);
    this.#oidcClientsByCapsule.set(record.capsuleId, record.clientId);
  }

  findOidcClient(clientId: string): OidcClientRecord | undefined {
    return this.#oidcClients.get(clientId);
  }

  findOidcClientForCapsule(capsuleId: string): OidcClientRecord | undefined {
    const clientId = this.#oidcClientsByCapsule.get(capsuleId);
    return clientId ? this.#oidcClients.get(clientId) : undefined;
  }

  revokeOidcClient(clientId: string): void {
    const existing = this.#oidcClients.get(clientId);
    if (!existing) return;
    this.#oidcClients.delete(clientId);
    if (this.#oidcClientsByCapsule.get(existing.capsuleId) === clientId) {
      this.#oidcClientsByCapsule.delete(existing.capsuleId);
    }
  }

  addRefreshChainLink(parentToken: string, childToken: string): boolean {
    // G6 fix: atomic check-and-set. If a link for this parent already
    // exists, the token was already rotated (concurrent or sequential);
    // report the conflict so the caller can treat it as reuse instead of
    // minting a second child family.
    if (this.#refreshChainChildren.has(parentToken)) return false;
    this.#refreshChainChildren.set(parentToken, childToken);
    const createdAt = Date.now();
    this.#refreshChainLinkCreatedAt.set(parentToken, createdAt);
    this.#upsertRefreshChainRetentionCandidate(
      "chain_links",
      parentToken,
      createdAt,
    );
    const root = this.#refreshChainRoots.get(parentToken) ?? parentToken;
    this.#refreshChainRoots.set(parentToken, root);
    this.#refreshChainRoots.set(childToken, root);
    let members = this.#refreshChainMembers.get(root);
    if (!members) {
      members = new Set();
      this.#refreshChainMembers.set(root, members);
    }
    for (const token of [parentToken, childToken]) {
      members.add(token);
      this.#refreshChainTokenEdges.set(token, (this.#refreshChainTokenEdges.get(token) ?? 0) + 1);
    }
    return true;
  }

  getRefreshChainChild(token: string): string | undefined {
    return this.#refreshChainChildren.get(token);
  }

  revokeRefreshChain(rootToken: string): readonly string[] {
    const root = this.#refreshChainRoots.get(rootToken) ?? rootToken;
    const revokedAt = Date.now();
    this.#revokedRefreshChainRoots.set(root, revokedAt);
    this.#upsertRefreshChainRetentionCandidate(
      "revoked_roots",
      root,
      revokedAt,
    );
    const tokens = new Set<string>();
    tokens.add(root);
    for (const token of this.#refreshChainMembers.get(root) ?? []) tokens.add(token);
    tokens.add(rootToken);
    // Cascade-delete every refresh token in the chain. Mirrors the
    // postgres path which deletes the matching oauth_refresh_tokens
    // rows by hash.
    for (const token of tokens) {
      this.#refreshTokens.delete(token);
    }
    // Cascade-delete access tokens minted by any rotation in the
    // chain. Symmetric to the in-process behavior.
    const linkedAccessTokens = this.#refreshChainAccessTokens.get(root);
    if (linkedAccessTokens) {
      for (const accessToken of linkedAccessTokens) {
        this.#accessTokens.delete(accessToken);
      }
    }
    return [...tokens];
  }

  markAuthorizationCodeConsumed(code: string): void {
    const consumedAt = Date.now();
    this.#consumedAuthorizationCodes.set(code, consumedAt);
    this.#upsertRefreshChainRetentionCandidate(
      "consumed_codes",
      code,
      consumedAt,
    );
    if (!this.#authorizationCodeTokens.has(code)) {
      this.#authorizationCodeTokens.set(code, {
        access: new Set(),
        refresh: new Set(),
        createdAt: consumedAt,
      });
      this.#upsertRefreshChainRetentionCandidate(
        "auth_code_token_links",
        code,
        consumedAt,
      );
    }
  }

  isAuthorizationCodeConsumed(code: string): boolean {
    return this.#consumedAuthorizationCodes.has(code);
  }

  linkAccessTokenToAuthCode(
    code: string,
    accessToken: string,
    refreshTokenRoot?: string,
  ): void {
    let entry = this.#authorizationCodeTokens.get(code);
    if (!entry) {
      entry = { access: new Set(), refresh: new Set(), createdAt: Date.now() };
      this.#authorizationCodeTokens.set(code, entry);
      this.#upsertRefreshChainRetentionCandidate(
        "auth_code_token_links",
        code,
        entry.createdAt,
      );
    }
    entry.access.add(accessToken);
    if (refreshTokenRoot) entry.refresh.add(refreshTokenRoot);
  }

  linkAccessTokenToRefreshChain(
    refreshTokenRoot: string,
    accessToken: string,
  ): void {
    const root =
      this.#refreshChainRoots.get(refreshTokenRoot) ?? refreshTokenRoot;
    let set = this.#refreshChainAccessTokens.get(root);
    if (!set) {
      set = new Set();
      this.#refreshChainAccessTokens.set(root, set);
    }
    set.add(accessToken);
    const key = `${root}\n${accessToken}`;
    if (!this.#refreshChainAccessTokenCreatedAt.has(key)) {
      const createdAt = Date.now();
      this.#refreshChainAccessTokenCreatedAt.set(key, createdAt);
      this.#upsertRefreshChainRetentionCandidate(
        "chain_access_tokens",
        key,
        createdAt,
      );
    }
  }

  revokeTokensIssuedFromCode(code: string): {
    access: readonly string[];
    refresh: readonly string[];
  } {
    const entry = this.#authorizationCodeTokens.get(code);
    if (!entry) return { access: [], refresh: [] };
    // Cascade-delete the access tokens issued from this code, then
    // cascade-revoke every refresh chain that was rooted by this code.
    for (const accessToken of entry.access) {
      this.#accessTokens.delete(accessToken);
    }
    const accessOut = [...entry.access];
    const refreshOut = [...entry.refresh];
    for (const refreshRoot of entry.refresh) {
      this.revokeRefreshChain(refreshRoot);
    }
    return { access: accessOut, refresh: refreshOut };
  }

  isRefreshRootRevoked(token: string): boolean {
    const root = this.#refreshChainRoots.get(token) ?? token;
    return this.#revokedRefreshChainRoots.has(root);
  }

  pruneRefreshChainPage(
    input: RefreshChainRetentionPageInput,
  ): RefreshChainRetentionPageResult {
    assertInMemoryRetentionInput(input);
    const now = refreshChainRetentionNow(input);
    const phase = input.cursor?.phase ?? "chain_links";
    const cursor = decodeInMemoryRetentionCursor(input.cursor?.after);
    const cutoff =
      phase === "consumed_codes" || phase === "auth_code_token_links"
        ? input.consumedCodeBefore
        : input.chainBefore;
    const candidates = this.#refreshChainRetentionCandidatesAfter(
      phase,
      cursor,
      cutoff,
      input.limit,
    );
    const counts: RefreshChainPruneResult = {
      chainLinks: 0,
      chainAccessTokens: 0,
      revokedRoots: 0,
      consumedCodes: 0,
      authCodeTokenLinks: 0,
    };
    for (const candidate of candidates) {
      if (this.#retentionCandidateHasLiveDependency(phase, candidate.key, now)) continue;
      if (phase === "chain_links") {
        const child = this.#refreshChainChildren.get(candidate.key);
        const root = this.#refreshChainRoots.get(candidate.key) ?? candidate.key;
        this.#refreshChainChildren.delete(candidate.key);
        this.#refreshChainLinkCreatedAt.delete(candidate.key);
        this.#removeRefreshChainRetentionCandidate(
          "chain_links",
          candidate.key,
        );
        for (const token of child === undefined ? [candidate.key] : [candidate.key, child]) {
          const edges = (this.#refreshChainTokenEdges.get(token) ?? 1) - 1;
          if (edges > 0) this.#refreshChainTokenEdges.set(token, edges);
          else {
            this.#refreshChainTokenEdges.delete(token);
            this.#refreshChainRoots.delete(token);
            this.#refreshChainMembers.get(root)?.delete(token);
          }
        }
        if (this.#refreshChainMembers.get(root)?.size === 0) this.#refreshChainMembers.delete(root);
        counts.chainLinks += 1;
      } else if (phase === "chain_access_tokens") {
        const [root, accessToken] = splitRefreshChainAccessKey(candidate.key);
        this.#refreshChainAccessTokenCreatedAt.delete(candidate.key);
        this.#removeRefreshChainRetentionCandidate(
          "chain_access_tokens",
          candidate.key,
        );
        const set = this.#refreshChainAccessTokens.get(root);
        set?.delete(accessToken);
        if (set?.size === 0) this.#refreshChainAccessTokens.delete(root);
        counts.chainAccessTokens += 1;
      } else if (phase === "revoked_roots") {
        this.#revokedRefreshChainRoots.delete(candidate.key);
        this.#removeRefreshChainRetentionCandidate(
          "revoked_roots",
          candidate.key,
        );
        counts.revokedRoots += 1;
      } else if (phase === "consumed_codes") {
        this.#consumedAuthorizationCodes.delete(candidate.key);
        this.#removeRefreshChainRetentionCandidate(
          "consumed_codes",
          candidate.key,
        );
        counts.consumedCodes += 1;
      } else {
        this.#authorizationCodeTokens.delete(candidate.key);
        this.#removeRefreshChainRetentionCandidate(
          "auth_code_token_links",
          candidate.key,
        );
        counts.authCodeTokenLinks += 1;
      }
    }
    const last = candidates.at(-1);
    if (candidates.length === input.limit && last) {
      return {
        ...counts,
        scanned: candidates.length,
        done: false,
        cursor: {
          phase,
          after: JSON.stringify([last.at, last.key]),
        },
      };
    }
    const nextPhase = nextInMemoryRetentionPhase(phase);
    return {
      ...counts,
      scanned: candidates.length,
      done: nextPhase === undefined,
      ...(nextPhase ? { cursor: { phase: nextPhase } } : {}),
    };
  }

  #retentionRecordIsLive(record: { readonly expiresAt: number } | undefined, now: number): boolean {
    return record !== undefined && (!Number.isFinite(record.expiresAt) || record.expiresAt > now);
  }

  #retentionRootHasLiveTokens(root: string, now: number): boolean {
    const members = this.#refreshChainMembers.get(root);
    const access = this.#refreshChainAccessTokens.get(root);
    // Individual expired links are still collected. A large family is revisited
    // after those bounded pages have reduced its dependency set.
    if ((members?.size ?? 0) > 2 * MAX_REFRESH_CHAIN_RETENTION_DEPENDENCIES ||
        (access?.size ?? 0) > MAX_REFRESH_CHAIN_RETENTION_DEPENDENCIES) return true;
    if (this.#retentionRecordIsLive(this.#refreshTokens.get(root), now)) return true;
    for (const token of members ?? []) {
      if (this.#retentionRecordIsLive(this.#refreshTokens.get(token), now)) return true;
    }
    for (const token of access ?? []) {
      if (this.#retentionRecordIsLive(this.#accessTokens.get(token), now)) return true;
    }
    return false;
  }

  #retentionCandidateHasLiveDependency(phase: RefreshChainRetentionPhase, key: string, now: number): boolean {
    if (phase === "chain_links") {
      const child = this.#refreshChainChildren.get(key);
      return this.#retentionRecordIsLive(this.#refreshTokens.get(key), now) ||
        (child !== undefined && this.#retentionRecordIsLive(this.#refreshTokens.get(child), now));
    }
    if (phase === "chain_access_tokens") {
      return this.#retentionRecordIsLive(this.#accessTokens.get(splitRefreshChainAccessKey(key)[1]), now);
    }
    if (phase === "revoked_roots") return this.#retentionRootHasLiveTokens(key, now);
    if (this.#retentionRecordIsLive(this.#authorizationCodes.get(key), now)) return true;
    const entry = this.#authorizationCodeTokens.get(key);
    if (!entry) return false;
    if (entry.access.size > MAX_REFRESH_CHAIN_RETENTION_DEPENDENCIES ||
        entry.refresh.size > MAX_REFRESH_CHAIN_RETENTION_DEPENDENCIES) return true;
    for (const token of entry.access) {
      if (this.#retentionRecordIsLive(this.#accessTokens.get(token), now)) return true;
    }
    for (const root of entry.refresh) {
      if (this.#retentionRootHasLiveTokens(root, now)) return true;
    }
    return false;
  }

  #refreshChainRetentionCandidatesAfter(
    phase: RefreshChainRetentionPhase,
    cursor: { readonly at: number; readonly key: string },
    cutoff: number,
    limit: number,
  ): Array<{ readonly at: number; readonly key: string }> {
    const index = this.#refreshChainRetentionIndexes.get(phase);
    if (!index) return [];
    let low = 0;
    let high = index.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = index[middle]!;
      if (
        candidate.at < cursor.at ||
        (candidate.at === cursor.at && candidate.key <= cursor.key)
      ) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    const candidates: Array<{ readonly at: number; readonly key: string }> = [];
    for (
      let position = low;
      position < index.length && candidates.length < limit;
      position += 1
    ) {
      const candidate = index[position]!;
      if (candidate.at > cutoff) break;
      candidates.push(candidate);
    }
    return candidates;
  }

  #upsertRefreshChainRetentionCandidate(
    phase: RefreshChainRetentionPhase,
    key: string,
    at: number,
  ): void {
    this.#removeRefreshChainRetentionCandidate(phase, key);
    const index = this.#refreshChainRetentionIndexes.get(phase)!;
    let low = 0;
    let high = index.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = index[middle]!;
      if (candidate.at < at || (candidate.at === at && candidate.key < key)) {
        low = middle + 1;
      } else {
        high = middle;
      }
    }
    index.splice(low, 0, { at, key });
  }

  #removeRefreshChainRetentionCandidate(
    phase: RefreshChainRetentionPhase,
    key: string,
  ): void {
    const index = this.#refreshChainRetentionIndexes.get(phase);
    if (!index) return;
    const position = index.findIndex((candidate) => candidate.key === key);
    if (position >= 0) index.splice(position, 1);
  }

  admitPasskeyChallenge(input: PasskeyChallengeAdmissionInput): boolean {
    const policy = passkeyChallengeAdmissionPolicy(input);
    if (policy.windowStart < this.#passkeyWindowStart) return false;
    this.prunePasskeyChallenges({ now: input.now });
    if (this.#passkeyChallenges.has(input.key)) {
      throw new Error("duplicate passkey challenge");
    }
    const quota = this.#passkeyChallenges.get(policy.key);
    if (quota && (quota.expiresAt !== policy.expiresAt ||
      !/^[0-9]{1,3}$/.test(quota.challenge))) return false;
    const count = quota ? Number(quota.challenge) : 0;
    if (quota && count < 1) return false;
    if (count >= policy.limit) return false;
    this.#passkeyChallenges.set(policy.key, {
      challenge: String(count + 1), expiresAt: policy.expiresAt,
    });
    this.#passkeyChallenges.set(input.key, {
      challenge: input.challenge, expiresAt: input.expiresAt,
    });
    return true;
  }

  prunePasskeyChallenges(input: PasskeyChallengeSweepInput): PasskeyChallengeSweepResult {
    const limit = passkeyChallengeSweepLimit(input);
    this.#passkeyWindowStart = Math.max(this.#passkeyWindowStart, passkeyChallengeWindowStart(input.now));
    this.#passkeyChallengeSweep ??= this.#passkeyChallenges.entries();
    let scanned = 0;
    let deleted = 0;
    while (scanned < limit) {
      const next = this.#passkeyChallengeSweep.next();
      if (next.done) {
        this.#passkeyChallengeSweep = undefined;
        break;
      }
      scanned++;
      const [key, record] = next.value;
      if (Number.isFinite(record.expiresAt) && record.expiresAt <= input.now) {
        this.#passkeyChallenges.delete(key);
        deleted++;
      }
    }
    return { scanned, deleted };
  }

  savePasskeyChallenge(
    key: string,
    challenge: string,
    expiresAt: number,
  ): void {
    this.#passkeyChallenges.set(key, { challenge, expiresAt });
  }

  consumePasskeyChallenge(key: string, now: number): string | undefined {
    const entry = this.#passkeyChallenges.get(key);
    if (entry === undefined) return undefined;
    // Single-shot: delete regardless of expiry so an expired challenge cannot
    // be replayed and stale rows do not accumulate.
    this.#passkeyChallenges.delete(key);
    if (!Number.isFinite(entry.expiresAt) || !Number.isFinite(now) || entry.expiresAt <= now) return undefined;
    return entry.challenge;
  }
}

const IN_MEMORY_RETENTION_PHASES: readonly RefreshChainRetentionPhase[] = [
  "chain_links",
  "chain_access_tokens",
  "revoked_roots",
  "consumed_codes",
  "auth_code_token_links",
];

function nextInMemoryRetentionPhase(
  phase: RefreshChainRetentionPhase,
): RefreshChainRetentionPhase | undefined {
  const index = IN_MEMORY_RETENTION_PHASES.indexOf(phase);
  return IN_MEMORY_RETENTION_PHASES[index + 1];
}

function decodeInMemoryRetentionCursor(
  value: string | undefined,
): { readonly at: number; readonly key: string } {
  if (value === undefined) return { at: -1, key: "" };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new TypeError("invalid in-memory refresh-chain retention cursor");
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length !== 2 ||
    !Number.isFinite(parsed[0]) ||
    typeof parsed[1] !== "string"
  ) {
    throw new TypeError("invalid in-memory refresh-chain retention cursor");
  }
  return { at: Number(parsed[0]), key: parsed[1] };
}

function assertInMemoryRetentionInput(
  input: RefreshChainRetentionPageInput,
): void {
  if (
    !Number.isSafeInteger(input.limit) ||
    input.limit <= 0 ||
    input.limit > 1_000
  ) {
    throw new TypeError(
      "refresh-chain retention limit must be between 1 and 1000",
    );
  }
  if (
    !Number.isFinite(input.chainBefore) ||
    !Number.isFinite(input.consumedCodeBefore)
  ) {
    throw new TypeError("refresh-chain retention cutoffs must be finite");
  }
  if (!IN_MEMORY_RETENTION_PHASES.includes(input.cursor?.phase ?? "chain_links")) {
    throw new TypeError("invalid in-memory refresh-chain retention phase");
  }
}

function splitRefreshChainAccessKey(
  key: string,
): readonly [root: string, accessToken: string] {
  const separator = key.indexOf("\n");
  if (separator < 0) {
    throw new TypeError("invalid in-memory refresh-chain access key");
  }
  return [key.slice(0, separator), key.slice(separator + 1)];
}

function upstreamIdentityKey(input: {
  providerId: string;
  upstreamIssuer: string;
  upstreamSubject: string;
}): string {
  return [input.providerId, input.upstreamIssuer, input.upstreamSubject].join(
    "\n",
  );
}

function normalizeAccountEmail(email: string | undefined): string | undefined {
  const trimmed = email?.trim().toLowerCase();
  return trimmed ? trimmed : undefined;
}
