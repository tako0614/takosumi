import type {
  TakosumiAccountsPatScope,
  TakosumiSubject,
} from "@takosjp/takosumi-accounts-contract";

/** Shared PAT record and persistence policy for Accounts stores and authorization. */
export interface PersonalAccessTokenRecord {
  tokenId: string;
  tokenPrefix: string;
  subject: TakosumiSubject;
  name: string;
  scopes: readonly TakosumiAccountsPatScope[];
  workspaceId?: string;
  /** Optional app fence; live AppAccess is still required for each operation. */
  appIds?: readonly string[];
  createdAt: number;
  expiresAt?: number;
  revokedAt?: number;
  lastUsedAt?: number;
}

/** Empty appIds is a persisted deny-all snapshot, distinct from undefined. */
export function personalAccessTokenStoredAppIdsAreWellFormed(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= 10_000 &&
    new Set(value).size === value.length &&
    value.every((id) => typeof id === "string" && id.length > 0 &&
      id.length <= 256 && id.trim() === id);
}

export interface PersonalAccessTokenAppAttenuation {
  readonly subject: TakosumiSubject;
  readonly tokenId: string;
  readonly expectedWorkspaceId: string;
  readonly appIds: readonly string[];
}

export function assertPersonalAccessTokenAppAttenuation(input: PersonalAccessTokenAppAttenuation): void {
  if (!input.subject || !input.tokenId || !input.expectedWorkspaceId ||
    !personalAccessTokenStoredAppIdsAreWellFormed(input.appIds)) {
    throw new TypeError("PAT app attenuation input is invalid");
  }
}

export const PERSONAL_ACCESS_TOKEN_INVENTORY_MAX_LIMIT = 100;

export interface PersonalAccessTokenInventoryCursor {
  readonly createdAt: number;
  readonly tokenId: string;
}

export interface PersonalAccessTokenInventoryPageInput {
  readonly subject: TakosumiSubject;
  /** Public page size. Stores read one additional row as the truncation probe. */
  readonly limit: number;
  readonly cursor?: PersonalAccessTokenInventoryCursor;
}

export function assertPersonalAccessTokenInventoryPageInput(
  input: PersonalAccessTokenInventoryPageInput,
): void {
  if (
    !Number.isInteger(input.limit) ||
    input.limit < 1 ||
    input.limit > PERSONAL_ACCESS_TOKEN_INVENTORY_MAX_LIMIT
  ) {
    throw new TypeError(
      `PAT inventory limit must be between 1 and ${PERSONAL_ACCESS_TOKEN_INVENTORY_MAX_LIMIT}`,
    );
  }
  if (
    input.cursor &&
    (!Number.isSafeInteger(input.cursor.createdAt) ||
      input.cursor.createdAt < 0 ||
      typeof input.cursor.tokenId !== "string" ||
      input.cursor.tokenId.length === 0 ||
      input.cursor.tokenId.length > 256)
  ) {
    throw new TypeError("PAT inventory cursor tuple is invalid");
  }
}

export function timestampIsValid(value: unknown): value is number {
  return (
    Number.isSafeInteger(value) &&
    (value as number) >= 0 &&
    Number.isFinite(new Date(value as number).getTime())
  );
}

export function optionalTimestampIsValid(value: unknown): boolean {
  return value === undefined || timestampIsValid(value);
}

export function isTakosumiSubject(value: unknown): value is TakosumiSubject {
  return (
    typeof value === "string" &&
    /^tsub_[^\s]+$/u.test(value) &&
    value.length <= 256
  );
}

export function personalAccessTokenAppIdsAreWellFormed(value: unknown): boolean {
  return value === undefined || personalAccessTokenStoredAppIdsAreWellFormed(value);
}

export function personalAccessTokenAuthorityRecordIsWellFormed(
  record: PersonalAccessTokenRecord,
): boolean {
  return (
    typeof record.tokenId === "string" &&
    record.tokenId.length > 0 &&
    record.tokenId.length <= 256 &&
    isTakosumiSubject(record.subject) &&
    Array.isArray(record.scopes) &&
    record.scopes.length > 0 &&
    timestampIsValid(record.createdAt) &&
    optionalTimestampIsValid(record.expiresAt) &&
    optionalTimestampIsValid(record.revokedAt) &&
    (record.workspaceId === undefined ||
      (typeof record.workspaceId === "string" &&
        record.workspaceId.length > 0 &&
        record.workspaceId.length <= 256)) &&
    personalAccessTokenAppIdsAreWellFormed(record.appIds)
  );
}

export function personalAccessTokenIsActive(
  record: PersonalAccessTokenRecord,
  now: number,
): boolean {
  return (
    record.revokedAt === undefined &&
    personalAccessTokenAppIdsAreWellFormed(record.appIds) &&
    (record.expiresAt === undefined || record.expiresAt > now)
  );
}
