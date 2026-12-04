import { resourceTypeMatchesPattern } from "../../contract/plan-scope.ts";
import type { JsonRecord, PlanScopeSelector } from "./types.ts";
import { isRecord, recordField, stringField } from "./util.ts";

export function firstMissingRequiredOutput(
  planJson: string,
  requiredNames: readonly string[],
): string | undefined {
  if (requiredNames.length === 0) return undefined;
  const plan: unknown = JSON.parse(planJson);
  const version = stringField(plan, "format_version");
  const root = recordField(recordField(plan, "configuration"), "root_module");
  if (!version || !/^1\.\d+$/u.test(version) || !isRecord(root)) return undefined;
  // OpenTofu omits the declaration map when the root has no outputs.
  const outputs = root.outputs;
  if (outputs === undefined) return requiredNames[0];
  if (!isRecord(outputs)) return undefined;
  return requiredNames.find((name) => !Object.hasOwn(outputs, name));
}

export function summaryFromPlanJson(planJson: string): {
  readonly add: number;
  readonly change: number;
  readonly destroy: number;
} {
  const parsed = JSON.parse(planJson) as {
    readonly resource_changes?: unknown;
  };
  let add = 0;
  let change = 0;
  let destroy = 0;
  if (Array.isArray(parsed.resource_changes)) {
    for (const changeRecord of parsed.resource_changes) {
      const actions = recordField(
        recordField(changeRecord, "change"),
        "actions",
      );
      if (!Array.isArray(actions)) continue;
      if (actions.includes("create")) add++;
      if (actions.includes("update")) change++;
      if (actions.includes("delete")) destroy++;
    }
  }
  return { add, change, destroy };
}

/**
 * Returns only allowlisted, fully-known, non-sensitive root outputs from a
 * reviewed OpenTofu plan. This is intentionally narrower than the encrypted
 * plan JSON artifact: it exists so the controller can resolve declarative
 * service connections before the final saved plan is produced.
 */
export function plannedOutputsFromPlanJson(
  planJson: string,
  outputAllowlist:
    | Readonly<
        Record<string, { readonly from: string; readonly sensitive?: boolean }>
      >
    | undefined,
): JsonRecord | undefined {
  if (!outputAllowlist || Object.keys(outputAllowlist).length === 0) {
    return undefined;
  }
  const parsed = JSON.parse(planJson) as { readonly output_changes?: unknown };
  if (!isRecord(parsed.output_changes)) return undefined;
  const requested = new Set(
    Object.values(outputAllowlist).flatMap((entry) =>
      entry.sensitive === true ? [] : [entry.from],
    ),
  );
  const outputs: JsonRecord = {};
  for (const name of requested) {
    const change = recordField(parsed.output_changes, name);
    if (!change) continue;
    const after = recordField(change, "after");
    if (after === undefined) continue;
    if (containsTrue(recordField(change, "after_unknown"))) continue;
    if (containsTrue(recordField(change, "after_sensitive"))) continue;
    if (!isJsonValue(after)) continue;
    outputs[name] = { sensitive: false, value: after };
  }
  return Object.keys(outputs).length > 0 ? outputs : undefined;
}

function containsTrue(value: unknown): boolean {
  if (value === true) return true;
  if (Array.isArray(value)) return value.some(containsTrue);
  if (!isRecord(value)) return false;
  return Object.values(value).some(containsTrue);
}

function isJsonValue(value: unknown): boolean {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "boolean"
  ) {
    return true;
  }
  if (typeof value === "number") return Number.isFinite(value);
  if (Array.isArray(value)) return value.every(isJsonValue);
  if (!isRecord(value)) return false;
  return Object.values(value).every(isJsonValue);
}

// Trimmed per-resource change list (address/type/actions only) extracted from
// `tofu show -json tfplan`. Used by the plan-JSON policy on the service side.
export function resourceChangesFromPlanJson(
  planJson: string,
  scopeSelectors?: readonly PlanScopeSelector[],
): Array<{
  address: string;
  type: string;
  providerSource?: string;
  actions: string[];
  importing?: true;
  scope?: { facts: Record<string, string | number | boolean> };
}> {
  const parsed = JSON.parse(planJson) as {
    readonly resource_changes?: unknown;
  };
  const out: Array<{
    address: string;
    type: string;
    providerSource?: string;
    actions: string[];
    importing?: true;
    scope?: { facts: Record<string, string | number | boolean> };
  }> = [];
  if (!Array.isArray(parsed.resource_changes)) return out;
  for (const changeRecord of parsed.resource_changes) {
    const address = stringField(changeRecord, "address");
    const type = stringField(changeRecord, "type");
    const providerSource = stringField(changeRecord, "provider_name");
    const change = recordField(changeRecord, "change");
    const actions = recordField(change, "actions");
    const importing = recordField(change, "importing");
    if (!address || !type || !Array.isArray(actions)) continue;
    const resourceChange = {
      address,
      type,
      ...(providerSource ? { providerSource } : {}),
      actions: actions.filter(
        (action): action is string => typeof action === "string",
      ),
      ...(isRecord(importing) ? { importing: true as const } : {}),
      ...scopeProjectionForPlanResource(type, change, scopeSelectors),
    };
    out.push(resourceChange);
  }
  return out;
}

export function scopeProjectionForPlanResource(
  type: string,
  change: unknown,
  selectors: readonly PlanScopeSelector[] = [],
): { scope?: { facts: Record<string, string | number | boolean> } } {
  const matching = selectors.filter((selector) =>
    resourceTypeMatchesPattern(type, selector.resourceTypePattern),
  );
  if (matching.length === 0) return {};
  const facts: Record<string, string | number | boolean> = {};
  const ambiguous = new Set<string>();
  for (const selector of matching) {
    for (const [dimension, pointer] of Object.entries(selector.dimensions)) {
      if (ambiguous.has(dimension)) continue;
      const value = selectedNonSecretScalar(change, pointer);
      if (value === undefined) continue;
      const existing = facts[dimension];
      if (existing !== undefined && existing !== value) {
        delete facts[dimension];
        ambiguous.add(dimension);
        continue;
      }
      facts[dimension] = value;
    }
  }
  return Object.keys(facts).length > 0 ? { scope: { facts } } : {};
}

function selectedNonSecretScalar(
  change: unknown,
  pointer: string,
): string | number | boolean | undefined {
  const after = recordField(change, "after");
  const phase = after === undefined || after === null ? "before" : "after";
  const source = phase === "after" ? after : recordField(change, "before");
  if (source === undefined || source === null) return undefined;
  const selected = jsonPointerLookup(source, pointer);
  if (!selected.found || !isScopeScalar(selected.value)) return undefined;
  const sensitive = recordField(change, `${phase}_sensitive`);
  const unknown = recordField(change, `${phase}_unknown`);
  if (jsonPointerBlocked(sensitive, pointer)) return undefined;
  if (jsonPointerBlocked(unknown, pointer)) return undefined;
  return selected.value;
}

function jsonPointerLookup(
  value: unknown,
  pointer: string,
): { readonly found: boolean; readonly value?: unknown } {
  let current = value;
  for (const segment of jsonPointerSegments(pointer)) {
    if (Array.isArray(current)) {
      if (!/^(?:0|[1-9][0-9]*)$/u.test(segment)) return { found: false };
      const index = Number(segment);
      if (index >= current.length) return { found: false };
      current = current[index];
      continue;
    }
    if (!isRecord(current) || !(segment in current)) return { found: false };
    current = current[segment];
  }
  return { found: true, value: current };
}

function jsonPointerBlocked(mask: unknown, pointer: string): boolean {
  let current = mask;
  if (current === true) return true;
  for (const segment of jsonPointerSegments(pointer)) {
    if (Array.isArray(current)) {
      const index = /^(?:0|[1-9][0-9]*)$/u.test(segment) ? Number(segment) : -1;
      current = index >= 0 ? current[index] : undefined;
    } else if (isRecord(current)) {
      current = current[segment];
    } else {
      return false;
    }
    if (current === true) return true;
  }
  return false;
}

function jsonPointerSegments(pointer: string): readonly string[] {
  return pointer
    .slice(1)
    .split("/")
    .map((segment) => segment.replace(/~1/g, "/").replace(/~0/g, "~"));
}

function isScopeScalar(value: unknown): value is string | number | boolean {
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}
