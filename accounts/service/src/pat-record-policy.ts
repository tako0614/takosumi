/** Shared PAT record predicates for session authorization and PAT routes. */
import type { TakosumiSubject } from "@takosjp/takosumi-accounts-contract";
import {
  personalAccessTokenStoredAppIdsAreWellFormed,
  type PersonalAccessTokenRecord,
} from "./store.ts";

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
