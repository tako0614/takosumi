import type { Run } from "takosumi-contract/runs";
import type { RunListPosition, StoredRunListPage } from "./store.ts";
import { storedRunRecordTimestamp } from "./run_timestamp.ts";
import { OpenTofuControllerError } from "./errors.ts";

export interface RunListPage {
  readonly runs: readonly Run[];
  readonly nextCursor?: string;
}

/** The continuation belongs to the last stored row in the authorized page. */
export function projectRunListPage(
  page: StoredRunListPage,
  runs: readonly Run[],
): RunListPage {
  const last = page.rows.at(-1);
  return {
    runs,
    ...(page.hasMore && last
      ? { nextCursor: encodeRunListCursor({
          createdAtMillis: storedRunRecordTimestamp(last),
          id: last.id,
        }) }
      : {}),
  };
}

function encodeRunListCursor(position: RunListPosition): string {
  const bytes = new TextEncoder().encode(JSON.stringify({
    v: 1,
    createdAtMillis: position.createdAtMillis,
    id: position.id,
  }));
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

export function readRunListCursor(
  options: { readonly cursor?: string },
): RunListPosition | undefined {
  if (options.cursor === undefined) return undefined;
  const cursor = options.cursor;
  const invalid = (): never => {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "run list cursor is invalid",
    );
  };
  if (cursor.length > 2048 || !/^[A-Za-z0-9_-]+$/u.test(cursor)) return invalid();
  try {
    const base64 = cursor.replaceAll("-", "+").replaceAll("_", "/");
    const binary = atob(base64 + "=".repeat((4 - (base64.length % 4)) % 4));
    const bytes = Uint8Array.from(binary, (character) => character.charCodeAt(0));
    const value = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
    if (!value || typeof value !== "object") return invalid();
    const record = value as Record<string, unknown>;
    if (
      record.v !== 1 ||
      typeof record.createdAtMillis !== "number" ||
      !Number.isSafeInteger(record.createdAtMillis) ||
      typeof record.id !== "string" ||
      record.id.length === 0 ||
      record.id.length > 256
    ) return invalid();
    return { createdAtMillis: record.createdAtMillis, id: record.id };
  } catch {
    return invalid();
  }
}
