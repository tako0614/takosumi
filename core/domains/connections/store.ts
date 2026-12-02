import type { ProviderConnection } from "@takosumi/internal/deploy-control-api";
import type { Page, PageParams } from "takosumi-contract/pagination";
import { stableStringify } from "../../shared/runtime/digest.ts";
import type { StoredSecretBlob } from "../../shared/sealed-material.ts";
import {
  assertWorkspaceManagementAuthorityInput,
  type WorkspaceManagementAuthority,
} from "../workspaces/management_admission.ts";
import {
  parseWorkspaceMemberRecord,
  type WorkspaceAccountAuthority,
} from "../workspaces/membership_authority.ts";

/** Private account snapshot used by Connection mutations, never by Run mint. */
export type ConnectionActorAuthority = WorkspaceAccountAuthority;

/** One new Connection and, when required, its sealed credential material. */
export interface CreateConnectionRegistrationInput {
  readonly connection: ProviderConnection;
  readonly secretBlob?: StoredSecretBlob;
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  /** Explicit null is internal authority; omission must never select it. */
  readonly actorAuthority: ConnectionActorAuthority | null;
}

/** Internal monotonic expiry transition for one exact Connection snapshot. */
export interface MarkConnectionExpiredIfUnchangedInput {
  readonly expectedConnection: ProviderConnection;
  readonly observedAt: string;
}

/** Management-owned revocation of one observed Connection and its attached material. */
export interface RevokeConnectionIfUnchangedInput {
  readonly expectedConnection: ProviderConnection;
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  readonly actorAuthority: ConnectionActorAuthority | null;
}

/** A verification result belongs to the exact row AND sealed material tested. */
export interface CommitConnectionTestResultInput {
  readonly expectedConnection: ProviderConnection;
  /** null means material was observed absent, not an omitted CAS condition. */
  readonly expectedSecretBlob: StoredSecretBlob | null;
  readonly replacement: ProviderConnection;
  /** Atomic renewal of the exact observed sealed material, never a new owner. */
  readonly replacementSecretBlob?: StoredSecretBlob;
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  readonly actorAuthority: ConnectionActorAuthority | null;
}

function validateConnectionActorAuthority(
  authority: ConnectionActorAuthority | null,
  workspaceId: string | undefined,
): void {
  if (authority === null) return;
  if (!authority || typeof authority !== "object" || workspaceId === undefined ||
    typeof authority.actorAccountId !== "string" || authority.actorAccountId.trim() === "" ||
    authority.expectedWorkspace?.id !== workspaceId) {
    throw new TypeError("Connection mutation requires explicit internal or Workspace account authority");
  }
  if (authority.expectedActor !== undefined) {
    const member = parseWorkspaceMemberRecord(authority.expectedActor);
    if (member.workspaceId !== workspaceId || member.accountId !== authority.actorAccountId) {
      throw new TypeError("Connection actor does not match its Workspace account");
    }
  }
}

function validatePersonalConnectionAuthority(
  connection: ProviderConnection,
  management: WorkspaceManagementAuthority | undefined,
  actorAuthority: ConnectionActorAuthority | null,
): void {
  if (connection.workspaceId !== undefined || management !== undefined || actorAuthority !== null ||
    typeof connection.ownerAccountId !== "string" || connection.ownerAccountId.trim() === "") {
    throw new TypeError("Personal Connection requires an owner and no Workspace authority");
  }
}

export function prepareConnectionTestResult(
  input: CommitConnectionTestResultInput,
): CommitConnectionTestResultInput {
  const snapshot = structuredClone(input);
  const { expectedConnection, expectedSecretBlob, replacement } = snapshot;
  const renewed = snapshot.replacementSecretBlob;
  if (renewed?.renewalLease && (typeof renewed.renewalLease.owner !== "string" ||
    !renewed.renewalLease.owner || renewed.renewalLease.owner.length > 100 ||
    finiteConnectionTimestamp(renewed.renewalLease.expiresAt) === undefined)) {
    throw new TypeError("Connection renewal lease must have a bounded owner and finite expiry");
  }
  if (renewed && (!expectedSecretBlob || renewed.id !== expectedSecretBlob.id ||
    renewed.connectionId !== expectedConnection.id || renewed.workspaceId !== expectedConnection.workspaceId ||
    renewed.kind !== expectedSecretBlob.kind || renewed.createdAt !== expectedSecretBlob.createdAt)) {
    throw new TypeError("Connection renewal cannot replace sealed-material ownership");
  }
  // Both commands require the same exact management scope, but verification
  // may replace only its own result fields, never identity or configuration.
  prepareConnectionRevocation(snapshot);
  if (!replacement || expectedConnection.status === "revoked" ||
    !["pending", "verified", "expired"].includes(replacement.status)) {
    throw new TypeError("Connection test requires an operational result");
  }
  const identity = (connection: ProviderConnection) => {
    const { status: _status, updatedAt: _updatedAt, verifiedAt: _verifiedAt,
      credentialVerification: _verification, scopeHints: _scopeHints, ...rest } = connection;
    return stableStringify(JSON.parse(JSON.stringify(rest)));
  };
  if (identity(expectedConnection) !== identity(replacement)) {
    throw new TypeError("Connection test cannot replace identity or configuration");
  }
  if (expectedSecretBlob !== null && (!expectedSecretBlob ||
    expectedSecretBlob.connectionId !== expectedConnection.id ||
    expectedSecretBlob.workspaceId !== expectedConnection.workspaceId ||
    expectedSecretBlob.kind !== expectedConnection.secretPartition)) {
    throw new TypeError("Connection test requires the observed owner's sealed material or explicit absence");
  }
  if (finiteConnectionTimestamp(replacement.updatedAt) === undefined) {
    throw new TypeError("Connection test requires a finite result timestamp");
  }
  return snapshot;
}

export function prepareConnectionRevocation(
  input: RevokeConnectionIfUnchangedInput,
): RevokeConnectionIfUnchangedInput {
  const snapshot = structuredClone(input);
  const { expectedConnection: connection, expectedWorkspaceManagementAuthority: authority } = snapshot;
  if (!connection || typeof connection.id !== "string" || connection.id.trim() === "") {
    throw new TypeError("Connection revocation requires an observed Connection");
  }
  if (connection.scope === "workspace") {
    if (typeof connection.workspaceId !== "string" || connection.workspaceId.trim() === "" || authority === undefined) {
      throw new TypeError("Workspace Connection revocation requires captured management authority");
    }
    assertWorkspaceManagementAuthorityInput(authority, connection.workspaceId);
  } else if (connection.scope === "personal") {
    validatePersonalConnectionAuthority(connection, authority, snapshot.actorAuthority);
  } else if (connection.scope !== "operator" || connection.workspaceId !== undefined || authority !== undefined) {
    throw new TypeError("Operator Connection revocation cannot carry Workspace authority");
  }
  validateConnectionActorAuthority(snapshot.actorAuthority, connection.workspaceId);
  return snapshot;
}

/** Snapshot before asynchronous storage work; no caller object remains writable. */
export function prepareConnectionRegistration(
  input: CreateConnectionRegistrationInput,
): CreateConnectionRegistrationInput {
  const snapshot = structuredClone(input);
  const { connection, secretBlob, expectedWorkspaceManagementAuthority } = snapshot;
  if ([connection.id, connection.provider, connection.providerSource,
    connection.createdAt, connection.updatedAt].some((value) =>
    typeof value !== "string" || value.trim() === "") || connection.status !== "pending") {
    throw new TypeError("Connection registration requires a new pending Connection");
  }
  if (connection.scope === "workspace") {
    if (typeof connection.workspaceId !== "string" || connection.workspaceId.trim() === "" ||
      expectedWorkspaceManagementAuthority === undefined) {
      throw new TypeError("Workspace Connection registration requires captured management authority");
    }
    assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, connection.workspaceId);
  } else if (connection.scope === "personal") {
    validatePersonalConnectionAuthority(connection, expectedWorkspaceManagementAuthority, snapshot.actorAuthority);
  } else if (connection.scope !== "operator" || connection.workspaceId !== undefined ||
    expectedWorkspaceManagementAuthority !== undefined) {
    throw new TypeError("Operator Connection registration cannot carry Workspace authority");
  }
  validateConnectionActorAuthority(snapshot.actorAuthority, connection.workspaceId);
  if (connection.secretPartition !== undefined &&
    (typeof connection.secretPartition !== "string" || connection.secretPartition.trim() === "")) {
    throw new TypeError("Connection registration has an invalid secret partition");
  }
  if ((connection.secretPartition !== undefined) !== (secretBlob !== undefined)) {
    throw new TypeError("Connection registration must include its declared sealed material");
  }
  if (secretBlob && (
    secretBlob.connectionId !== connection.id || secretBlob.workspaceId !== connection.workspaceId ||
    secretBlob.kind !== connection.secretPartition ||
    [secretBlob.id, secretBlob.ciphertext, secretBlob.encryptedDek, secretBlob.nonce,
      secretBlob.aad, secretBlob.createdAt].some((value) => typeof value !== "string" || value.trim() === "") ||
    !Number.isSafeInteger(secretBlob.keyVersion) || secretBlob.keyVersion < 1
  )) {
    throw new TypeError("Connection registration sealed material does not match its owner");
  }
  return snapshot;
}

/**
 * Prepare the value-reducing Connection expiry transition before any store
 * await. Invalid input returns no transition; callers must fail closed.
 */
export function prepareConnectionExpiration(
  input: MarkConnectionExpiredIfUnchangedInput,
): {
  readonly expectedConnection: ProviderConnection;
  readonly replacement: ProviderConnection;
} | undefined {
  if (!input || typeof input !== "object") return undefined;
  let snapshot: MarkConnectionExpiredIfUnchangedInput;
  try {
    snapshot = structuredClone(input);
  } catch {
    return undefined;
  }
  const expected = snapshot?.expectedConnection;
  if (!expected || typeof expected !== "object") return undefined;
  if (
    typeof expected.id !== "string" ||
    expected.id.trim() === "" ||
    (expected.scope === "personal" &&
      (expected.workspaceId !== undefined || typeof expected.ownerAccountId !== "string" ||
        expected.ownerAccountId.trim() === "")) ||
    (expected.status !== "pending" && expected.status !== "verified")
  ) {
    return undefined;
  }
  const expiresAt = finiteConnectionTimestamp(expected.expiresAt);
  const observedAt = finiteConnectionTimestamp(snapshot.observedAt);
  const updatedAt = finiteConnectionTimestamp(expected.updatedAt);
  if (expiresAt === undefined || observedAt === undefined || updatedAt === undefined) {
    return undefined;
  }
  if (expiresAt > observedAt) return undefined;
  return {
    expectedConnection: expected,
    replacement: {
      ...expected,
      status: "expired",
      // A delayed observer cannot move the operational timestamp backwards.
      updatedAt: updatedAt >= observedAt ? expected.updatedAt : snapshot.observedAt,
    },
  };
}

function finiteConnectionTimestamp(value: unknown): number | undefined {
  if (typeof value !== "string" || value.trim() === "") return undefined;
  const millis = Date.parse(value);
  return Number.isFinite(millis) ? millis : undefined;
}

/** Persistence for ProviderConnection records and their atomic lifecycle transitions. */
export interface ProviderConnectionStore {
  // ProviderConnection records (public fields) + their sealed secret blobs. The blob is
  // stored in a separate namespace so the public ProviderConnection can be listed
  // without ever touching ciphertext.
  putConnection(connection: ProviderConnection): Promise<ProviderConnection>;
  /** Atomic create-only pair; a occupied Connection or blob identity returns false. */
  createConnectionRegistration(input: CreateConnectionRegistrationInput): Promise<boolean>;
  /** Atomic fixed-id create used by deploy-time credential reconciliation. */
  createConnectionIfAbsent(connection: ProviderConnection): Promise<boolean>;
  /**
   * Replaces one exact public Connection row. A concurrent mutation or removal
   * loses the compare-and-swap and returns false without writing.
   */
  replaceConnectionIfUnchanged(
    expected: ProviderConnection,
    replacement: ProviderConnection,
  ): Promise<boolean>;
  /** Monotonic expiry transition for one exact pending/verified snapshot. */
  markConnectionExpiredIfUnchanged(
    input: MarkConnectionExpiredIfUnchangedInput,
  ): Promise<boolean>;
  revokeConnectionIfUnchanged(input: RevokeConnectionIfUnchangedInput): Promise<boolean>;
  commitConnectionTestResult(input: CommitConnectionTestResultInput): Promise<boolean>;
  getConnection(id: string): Promise<ProviderConnection | undefined>;
  listConnections(workspaceId: string): Promise<readonly ProviderConnection[]>;
  /** Keyset-paged Workspace ProviderConnection listing (spec §30 connection list route). */
  listConnectionsPage(
    workspaceId: string,
    params: PageParams,
  ): Promise<Page<ProviderConnection>>;
  /**
   * Lists instance-wide `operator`-scoped Connections (no owning Workspace). Backs
   * the §30 operator-scope `GET /api/connections` listing for the unrestricted
   * bearer when `?workspaceId` is omitted.
   */
  listOperatorConnections(): Promise<readonly ProviderConnection[]>;
  /**
   * Non-operator Connections owned by one account, including personal ones
   * without a Workspace. Optional: only the in-memory store implements it;
   * durable compositions read owners through the account resource reader.
   */
  listOwnedConnections?(ownerAccountId: string): Promise<readonly ProviderConnection[]>;
  deleteConnection(id: string): Promise<boolean>;
}
