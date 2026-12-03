/**
 * Read-only client for a host contribution's managed-resource inventory.
 *
 * The OSS dashboard does not know how a host stores or reconciles these
 * resources. It only consumes the strict, versioned projection advertised by
 * the native `workspace.hosted-resources` contribution.
 */

import type { HostedResourceContribution } from "./hosted-resource-catalog.ts";
import { preflightSharedAuthSession } from "./shared-auth-session-preflight.ts";

export const HOSTED_RESOURCE_INVENTORY_KIND =
  "takosumi.hosted-resource-inventory@v1" as const;
export const HOSTED_RESOURCE_INVENTORY_PAGE_SIZE = 25;
export const HOSTED_RESOURCE_COUNTER_MAX_LENGTH = 128;

export interface HostedResourceInventoryQuery {
  readonly href: string;
  readonly workspaceId: string;
}

export function hostedResourceInventoryQuery(
  contribution: HostedResourceContribution | undefined,
  workspaceId: string | undefined,
): HostedResourceInventoryQuery | undefined {
  if (!contribution || !workspaceId) return undefined;
  return { href: contribution.href, workspaceId };
}

export type HostedResourceConditionStatus = "True" | "False" | "Unknown";

export interface HostedResourceCondition {
  readonly type: string;
  readonly status: HostedResourceConditionStatus;
  readonly reason: string;
  readonly lastTransitionTime: string;
}

export interface HostedResourceFormRef {
  readonly apiVersion: string;
  readonly kind: string;
  readonly definitionVersion: string;
  readonly schemaDigest: string;
}

export interface HostedResourceInventoryItem {
  readonly apiVersion: string;
  readonly kind: string;
  readonly name: string;
  readonly formRef: HostedResourceFormRef;
  readonly uid: string;
  readonly generation: string;
  readonly revision: string;
  readonly conditions: readonly HostedResourceCondition[];
  /** Present only when the host can prove a local Takosumi Workload relation. */
  readonly workloadId?: string;
}

export interface HostedResourceInventory {
  readonly kind: typeof HOSTED_RESOURCE_INVENTORY_KIND;
  readonly workspaceId: string;
  readonly items: readonly HostedResourceInventoryItem[];
  readonly nextCursor?: string;
}

/** Errors intentionally contain no backend response body or provider detail. */
export class HostedResourceInventoryError extends Error {
  constructor(readonly status: number, message = "Hosted resources unavailable") {
    super(message);
    this.name = "HostedResourceInventoryError";
  }
}

/**
 * Fetch one opaque-cursor page from the native contribution API.
 *
 * `href` is supplied by the trusted same-origin platform contribution. The
 * client appends only the workspace scope, bounded page size, and opaque cursor
 * and never interprets or reuses cursor contents.
 */
export async function listHostedResourceInventoryPage(
  href: string,
  workspaceId: string,
  cursor?: string,
  fetchImpl: typeof fetch = fetch,
): Promise<HostedResourceInventory> {
  const endpoint = contributionEndpoint(href);
  endpoint.searchParams.set("workspaceId", workspaceId);
  endpoint.searchParams.set(
    "limit",
    String(HOSTED_RESOURCE_INVENTORY_PAGE_SIZE),
  );
  if (cursor !== undefined) endpoint.searchParams.set("cursor", cursor);

  const preflight = preflightSharedAuthSession();
  if (preflight) await preflight;
  const response = await fetchImpl(endpoint.toString(), {
    method: "GET",
    credentials: "include",
    headers: { accept: "application/json" },
  });
  if (!response.ok) {
    throw new HostedResourceInventoryError(response.status);
  }

  let body: unknown;
  try {
    body = await response.json();
  } catch {
    throw new HostedResourceInventoryError(502);
  }
  return parseHostedResourceInventory(body, workspaceId);
}

/** Strictly validate the host-owned DTO before any field reaches the UI. */
export function parseHostedResourceInventory(
  value: unknown,
  expectedWorkspaceId: string,
): HostedResourceInventory {
  const record = object(value, "inventory");
  exactKeys(record, ["kind", "workspaceId", "items"], ["nextCursor"]);
  if (record.kind !== HOSTED_RESOURCE_INVENTORY_KIND) {
    throw new HostedResourceInventoryError(502);
  }
  stringField(record.workspaceId, "workspaceId");
  if (record.workspaceId !== expectedWorkspaceId) {
    throw new HostedResourceInventoryError(502);
  }
  if (!Array.isArray(record.items)) {
    throw new HostedResourceInventoryError(502);
  }
  const items = record.items.map((item, index) => parseItem(item, index));
  const nextCursor =
    record.nextCursor === undefined
      ? undefined
      : stringField(record.nextCursor, "nextCursor");
  if (nextCursor !== undefined) {
    if (nextCursor.length === 0) {
      throw new HostedResourceInventoryError(502);
    }
  }
  return {
    kind: HOSTED_RESOURCE_INVENTORY_KIND,
    workspaceId: record.workspaceId,
    items,
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  };
}

function contributionEndpoint(href: string): URL {
  let endpoint: URL;
  try {
    endpoint = new URL(href, browserOrigin());
  } catch {
    throw new HostedResourceInventoryError(0);
  }
  if (endpoint.origin !== browserOrigin()) {
    throw new HostedResourceInventoryError(0);
  }
  return endpoint;
}

function browserOrigin(): string {
  return typeof window === "undefined" ? "https://takosumi.invalid" : window.location.origin;
}

function parseItem(value: unknown, index: number): HostedResourceInventoryItem {
  const record = object(value, `items[${index}]`);
  exactKeys(record, [
    "apiVersion",
    "kind",
    "name",
    "formRef",
    "uid",
    "generation",
    "revision",
    "conditions",
  ], ["workloadId"]);
  const formRef = parseFormRef(record.formRef, index);
  if (!Array.isArray(record.conditions)) {
    throw new HostedResourceInventoryError(502);
  }
  return {
    apiVersion: stringField(record.apiVersion, `items[${index}].apiVersion`),
    kind: stringField(record.kind, `items[${index}].kind`),
    name: stringField(record.name, `items[${index}].name`),
    formRef,
    uid: stringField(record.uid, `items[${index}].uid`),
    generation: decimalField(
      record.generation,
      `items[${index}].generation`,
    ),
    revision: decimalField(record.revision, `items[${index}].revision`),
    conditions: record.conditions.map((condition, conditionIndex) =>
      parseCondition(condition, index, conditionIndex),
    ),
    ...(record.workloadId === undefined
      ? {}
      : {
          workloadId: stringField(
            record.workloadId,
            `items[${index}].workloadId`,
          ),
        }),
  };
}

function parseFormRef(value: unknown, index: number): HostedResourceFormRef {
  const record = object(value, `items[${index}].formRef`);
  exactKeys(record, [
    "apiVersion",
    "kind",
    "definitionVersion",
    "schemaDigest",
  ]);
  return {
    apiVersion: stringField(
      record.apiVersion,
      `items[${index}].formRef.apiVersion`,
    ),
    kind: stringField(record.kind, `items[${index}].formRef.kind`),
    definitionVersion: stringField(
      record.definitionVersion,
      `items[${index}].formRef.definitionVersion`,
    ),
    schemaDigest: stringField(
      record.schemaDigest,
      `items[${index}].formRef.schemaDigest`,
    ),
  };
}

function parseCondition(
  value: unknown,
  itemIndex: number,
  conditionIndex: number,
): HostedResourceCondition {
  const record = object(
    value,
    `items[${itemIndex}].conditions[${conditionIndex}]`,
  );
  exactKeys(record, ["type", "status", "reason", "lastTransitionTime"]);
  const status = record.status;
  if (status !== "True" && status !== "False" && status !== "Unknown") {
    throw new HostedResourceInventoryError(502);
  }
  return {
    type: stringField(record.type, "condition.type"),
    status,
    reason: stringField(record.reason, "condition.reason"),
    lastTransitionTime: stringField(
      record.lastTransitionTime,
      "condition.lastTransitionTime",
    ),
  };
}

function object(value: unknown, _path: string): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new HostedResourceInventoryError(502);
  }
  return value as Record<string, unknown>;
}

function exactKeys(
  record: Record<string, unknown>,
  keys: readonly string[],
  optional: readonly string[] = [],
): void {
  const allowed = new Set([...keys, ...optional]);
  if (
    Object.keys(record).some((key) => !allowed.has(key)) ||
    keys.some((key) => !(key in record))
  ) {
    throw new HostedResourceInventoryError(502);
  }
}

function stringField(value: unknown, _path: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new HostedResourceInventoryError(502);
  }
  return value;
}

function decimalField(value: unknown, _path: string): string {
  if (
    typeof value !== "string" ||
    value.length === 0 ||
    value.length > HOSTED_RESOURCE_COUNTER_MAX_LENGTH ||
    !/^(?:0|[1-9][0-9]*)$/u.test(value)
  ) {
    throw new HostedResourceInventoryError(502);
  }
  return value;
}
