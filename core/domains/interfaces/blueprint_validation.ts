import type {
  CapsuleInterfaceBlueprint,
  CapsuleInterfaceBlueprintInput,
  CreateInterfaceBindingRequest,
  Interface,
  InterfaceInput,
  InterfaceSpec,
  JsonObject,
  JsonValue,
} from "takosumi-contract";
import { isValidInterfaceName, isValidInterfacePermissionToken } from "takosumi-contract";

export type InterfaceServiceErrorCode =
  | "permission_denied"
  | "invalid_argument"
  | "not_found"
  | "already_exists"
  | "conflict"
  | "failed_precondition"
  /** A re-point would leave only a pending link; the current link is kept (409). */
  | "interface_link_approval_required";

export class InterfaceServiceError extends Error {
  constructor(
    readonly code: InterfaceServiceErrorCode,
    message: string,
  ) {
    super(message);
    this.name = "InterfaceServiceError";
  }
}

export function validateCapsuleInterfaceBlueprints(
  blueprints: readonly CapsuleInterfaceBlueprint[],
): void {
  if (!Array.isArray(blueprints)) {
    throw new InterfaceServiceError(
      "invalid_argument",
      "interfaceBlueprints must be an array",
    );
  }
  if (blueprints.length > 64) {
    throw new InterfaceServiceError(
      "invalid_argument",
      "interfaceBlueprints exceeds 64 entries",
    );
  }
  const names = new Set<string>();
  const keys = new Set<string>();
  for (const blueprint of blueprints) {
    const blueprintRecord = requireRecord(blueprint, "Interface blueprint");
    assertOnlyKeys(
      blueprintRecord,
      ["key", "name", "labels", "spec", "bindings"],
      "Interface blueprint",
    );
    const name = validateInterfaceName(blueprint.name, "blueprint.name");
    if (names.has(name)) {
      throw new InterfaceServiceError(
        "invalid_argument",
        `duplicate Interface blueprint name: ${name}`,
      );
    }
    names.add(name);
    const key = requireText(blueprint.key, "blueprint.key");
    validateToken(key, "blueprint.key");
    if (keys.has(key)) {
      throw new InterfaceServiceError(
        "invalid_argument",
        `duplicate Interface blueprint key: ${key}`,
      );
    }
    keys.add(key);
    const blueprintSpecRecord = requireRecord(
      blueprint.spec,
      "blueprint.spec",
    ) as unknown as CapsuleInterfaceBlueprint["spec"];
    assertOnlyKeys(
      blueprintSpecRecord as unknown as Record<string, unknown>,
      ["type", "version", "document", "inputs", "access"],
      "blueprint.spec",
    );
    const { inputs: blueprintInputs, ...blueprintSpec } = blueprintSpecRecord;
    const inputs = materializeCapsuleBlueprintInputs(
      blueprintInputs,
      "capsule_blueprint_validation",
    );
    normalizeLabels(blueprint.labels ?? {});
    normalizeSpec({
      ...blueprintSpec,
      ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
    });
    validateCapsuleInterfaceBindingProposals(blueprint.bindings);
  }
}

function validateCapsuleInterfaceBindingProposals(
  proposals: CapsuleInterfaceBlueprint["bindings"],
): void {
  if (proposals === undefined) return;
  if (!Array.isArray(proposals)) {
    throw new InterfaceServiceError(
      "invalid_argument",
      "Interface blueprint bindings must be an array",
    );
  }
  if (proposals.length > 64) {
    throw new InterfaceServiceError(
      "invalid_argument",
      "Interface blueprint bindings exceeds 64 entries",
    );
  }
  const keys = new Set<string>();
  const subjects = new Set<string>();
  for (const proposal of proposals) {
    const raw = requireRecord(proposal, "Interface binding proposal");
    assertOnlyKeys(
      raw,
      ["key", "subjectRef", "subject", "permissions", "delivery"],
      "Interface binding proposal",
    );
    const key = requireText(raw.key, "Interface binding proposal key");
    validateToken(key, "Interface binding proposal key");
    if (keys.has(key)) {
      throw new InterfaceServiceError(
        "invalid_argument",
        `duplicate Interface binding proposal key: ${key}`,
      );
    }
    keys.add(key);
    const hasSubjectRef = raw.subjectRef !== undefined;
    const hasSubjectTemplate = raw.subject !== undefined;
    if (hasSubjectRef === hasSubjectTemplate) {
      throw new InterfaceServiceError(
        "invalid_argument",
        "Interface binding proposal must contain exactly one of subjectRef or subject",
      );
    }
    let subjectIdentity: string;
    if (hasSubjectRef) {
      validateBindingRequest({
        subjectRef: raw.subjectRef,
        permissions: raw.permissions,
        delivery: raw.delivery,
      } as CreateInterfaceBindingRequest);
      const subject = requireRecord(raw.subjectRef, "subjectRef");
      subjectIdentity = `${String(subject.kind)}\u0000${String(subject.id)}`;
    } else {
      const subject = requireRecord(raw.subject, "subject");
      assertOnlyKeys(subject, ["source"], "Interface binding proposal subject");
      if (subject.source !== "installing_principal") {
        throw new InterfaceServiceError(
          "invalid_argument",
          "Interface binding proposal subject.source must be installing_principal",
        );
      }
      validateBindingRequest({
        subjectRef: { kind: "Principal", id: "installing-principal" },
        permissions: raw.permissions,
        delivery: raw.delivery,
      } as CreateInterfaceBindingRequest);
      subjectIdentity = "installing_principal";
    }
    if (subjects.has(subjectIdentity)) {
      throw new InterfaceServiceError(
        "invalid_argument",
        "Interface binding proposals must use distinct subjects",
      );
    }
    subjects.add(subjectIdentity);
  }
}

export function materializeCapsuleBlueprintInputs(
  inputs: Readonly<Record<string, CapsuleInterfaceBlueprintInput>> | undefined,
  capsuleId: string,
): Readonly<Record<string, InterfaceInput>> {
  if (inputs !== undefined && !isRecord(inputs)) {
    throw new InterfaceServiceError(
      "invalid_argument",
      "blueprint.spec.inputs must be an object",
    );
  }
  const materialized: Record<string, InterfaceInput> = {};
  for (const [name, source] of Object.entries(inputs ?? {})) {
    const raw = requireRecord(source, `blueprint input ${name}`);
    if (raw.source === "literal") {
      assertOnlyKeys(raw, ["source", "value"], `blueprint input ${name}`);
      validateJsonDocument(raw.value, `blueprint input ${name}.value`);
      materialized[name] = {
        source: "literal",
        value: raw.value as JsonValue,
      };
      continue;
    }
    if (raw.source === "capsule_output") {
      assertOnlyKeys(
        raw,
        ["source", "outputName", "pointer"],
        `blueprint input ${name}`,
      );
      materialized[name] = {
        source: "capsule_output",
        capsuleId,
        outputName: requireText(raw.outputName, `${name}.outputName`),
        ...(raw.pointer !== undefined
          ? { pointer: validatePointer(raw.pointer, name) }
          : {}),
      };
      continue;
    }
    throw new InterfaceServiceError(
      "invalid_argument",
      `unsupported Interface blueprint input source for ${name}`,
    );
  }
  return materialized;
}

export function hasUnownedCapsuleOutput(
  ownerRef: Interface["metadata"]["ownerRef"],
  spec: InterfaceSpec,
): boolean {
  return Object.values(spec.inputs ?? {}).some(
    (input) =>
      input.source === "capsule_output" &&
      (ownerRef.kind !== "Capsule" || input.capsuleId !== ownerRef.id),
  );
}

export function normalizeSpec(spec: InterfaceSpec): InterfaceSpec {
  const raw = requireRecord(spec, "spec");
  assertOnlyKeys(
    raw,
    ["type", "version", "document", "documentSchema", "inputs", "access"],
    "spec",
  );
  const access = requireRecord(raw.access, "spec.access");
  assertOnlyKeys(
    access,
    ["visibility", "policyRef", "resourceUriInput"],
    "spec.access",
  );
  validateToken(raw.type, "spec.type");
  validateToken(raw.version, "spec.version");
  validateJsonDocument(raw.document, "spec.document");
  if (raw.documentSchema !== undefined) {
    validateJsonDocument(raw.documentSchema, "spec.documentSchema");
  }
  const inputs = normalizeInputs(raw.inputs ?? {});
  if (
    access.resourceUriInput !== undefined &&
    !Object.prototype.hasOwnProperty.call(
      inputs,
      requireText(access.resourceUriInput, "spec.access.resourceUriInput"),
    )
  ) {
    throw new InterfaceServiceError(
      "invalid_argument",
      "spec.access.resourceUriInput must name an Interface input",
    );
  }
  if (access.policyRef !== undefined) {
    requireText(access.policyRef, "spec.access.policyRef");
  }
  if (!["private", "workspace", "public"].includes(String(access.visibility))) {
    throw new InterfaceServiceError(
      "invalid_argument",
      "spec.access.visibility must be private, workspace, or public",
    );
  }
  const normalized: InterfaceSpec = {
    type: requireText(raw.type, "spec.type"),
    version: requireText(raw.version, "spec.version"),
    document: raw.document as JsonValue,
    ...(raw.documentSchema !== undefined
      ? { documentSchema: raw.documentSchema as JsonObject }
      : {}),
    ...(Object.keys(inputs).length > 0 ? { inputs } : {}),
    access: {
      visibility: access.visibility as InterfaceSpec["access"]["visibility"],
      ...(access.policyRef
        ? { policyRef: requireText(access.policyRef, "spec.access.policyRef") }
        : {}),
      ...(access.resourceUriInput
        ? {
            resourceUriInput: requireText(
              access.resourceUriInput,
              "spec.access.resourceUriInput",
            ),
          }
        : {}),
    },
  };
  if (jsonByteLength(normalized) > 262_144) {
    throw new InterfaceServiceError(
      "invalid_argument",
      "Interface spec exceeds 256 KiB",
    );
  }
  return normalized;
}

function normalizeInputs(
  inputs: unknown,
): Readonly<Record<string, InterfaceInput>> {
  const inputRecord = requireRecord(inputs, "spec.inputs");
  const entries = Object.entries(inputRecord);
  if (entries.length > 64) {
    throw new InterfaceServiceError(
      "invalid_argument",
      "spec.inputs exceeds 64 entries",
    );
  }
  const normalized: Record<string, InterfaceInput> = {};
  for (const [name, input] of entries) {
    validateInputName(name);
    const raw = requireRecord(input, `spec.inputs.${name}`);
    if (raw.source === "literal") {
      assertOnlyKeys(raw, ["source", "value"], `spec.inputs.${name}`);
      validateJsonDocument(raw.value, `spec.inputs.${name}.value`);
      normalized[name] = { source: "literal", value: raw.value as JsonValue };
      continue;
    }
    if (raw.source === "capsule_output") {
      assertOnlyKeys(
        raw,
        ["source", "capsuleId", "outputName", "pointer"],
        `spec.inputs.${name}`,
      );
      normalized[name] = {
        source: "capsule_output",
        capsuleId: requireText(raw.capsuleId, `${name}.capsuleId`),
        outputName: requireText(raw.outputName, `${name}.outputName`),
        ...(raw.pointer !== undefined
          ? { pointer: validatePointer(raw.pointer, name) }
          : {}),
      };
      continue;
    }
    throw new InterfaceServiceError(
      "invalid_argument",
      `unsupported Interface input source for ${name}`,
    );
  }
  return normalized;
}

export function validateBindingRequest(request: CreateInterfaceBindingRequest): void {
  const raw = requireRecord(request, "binding request");
  assertOnlyKeys(
    raw,
    ["subjectRef", "permissions", "delivery"],
    "binding request",
  );
  const subjectRef = requireRecord(raw.subjectRef, "subjectRef");
  const delivery = requireRecord(raw.delivery, "delivery");
  assertOnlyKeys(subjectRef, ["kind", "id"], "subjectRef");
  assertOnlyKeys(delivery, ["type", "credentialRef", "options"], "delivery");
  if (
    !["Principal", "ServiceAccount", "Capsule"].includes(
      String(subjectRef.kind),
    )
  ) {
    throw new InterfaceServiceError(
      "invalid_argument",
      "subjectRef.kind is not supported",
    );
  }
  requireText(subjectRef.id, "subjectRef.id");
  normalizeTokens(raw.permissions, "permissions");
  validateToken(delivery.type, "delivery.type");
  if (delivery.credentialRef !== undefined) {
    normalizeCredentialReference(delivery.credentialRef);
  }
  if (delivery.options !== undefined) {
    requireRecord(delivery.options, "delivery.options");
    validateJsonDocument(delivery.options, "delivery.options");
  }
}

export function normalizeCredentialReference(value: unknown): string {
  const reference = requireText(value, "delivery.credentialRef");
  if (
    reference.length > 256 ||
    // `capability:` is the host-runtime materialization vocabulary for the
    // same thing: an opaque host reference, never credential material.
    !/^(?:secret|credential|capability)[/:][A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(
      reference,
    )
  ) {
    throw new InterfaceServiceError(
      "invalid_argument",
      "delivery.credentialRef must be a secret/..., credential/..., or capability/... reference identifier",
    );
  }
  return reference;
}

export function normalizeLabels(labels: unknown): Readonly<Record<string, string>> {
  const entries = Object.entries(requireRecord(labels, "labels"));
  if (entries.length > 64) {
    throw new InterfaceServiceError(
      "invalid_argument",
      "labels exceeds 64 entries",
    );
  }
  return Object.fromEntries(
    entries.map(([key, value]) => [
      requireBoundedText(key, "label key", 128),
      requireBoundedText(value, `label ${key}`, 1024),
    ]),
  );
}

export function normalizeTokens(values: unknown, field: string): readonly string[] {
  if (!Array.isArray(values)) {
    throw new InterfaceServiceError(
      "invalid_argument",
      `${field} must be an array`,
    );
  }
  if (values.length === 0) {
    throw new InterfaceServiceError(
      "invalid_argument",
      `${field} must not be empty`,
    );
  }
  if (values.length > 64) {
    throw new InterfaceServiceError(
      "invalid_argument",
      `${field} exceeds 64 entries`,
    );
  }
  return [
    ...new Set(
      values.map((value) => {
        validatePermissionToken(value, field);
        return value.trim();
      }),
    ),
  ];
}

export function validateToken(value: unknown, field: string): void {
  const normalized = requireText(value, field);
  if (normalized.length > 256 || /\s/u.test(normalized)) {
    throw new InterfaceServiceError(
      "invalid_argument",
      `${field} must be a non-whitespace token no longer than 256 characters`,
    );
  }
}

export function validatePermissionToken(value: unknown, field: string): void {
  const normalized = requireText(value, field);
  if (!isValidInterfacePermissionToken(normalized)) {
    throw new InterfaceServiceError(
      "invalid_argument",
      `${field} must be one RFC 6749 scope token no longer than 256 characters`,
    );
  }
}

function validateInputName(name: string): void {
  if (!isValidInterfaceName(name)) {
    throw new InterfaceServiceError(
      "invalid_argument",
      `invalid Interface input name: ${name}`,
    );
  }
}

export function validateInterfaceName(value: unknown, field: string): string {
  const name = requireText(value, field);
  if (!isValidInterfaceName(name)) {
    throw new InterfaceServiceError(
      "invalid_argument",
      `${field} must start with a letter and contain only letters, digits, dot, underscore, or hyphen`,
    );
  }
  return name;
}

function validatePointer(pointer: unknown, inputName: string): string {
  if (typeof pointer !== "string") {
    throw new InterfaceServiceError(
      "invalid_argument",
      `input ${inputName} pointer must be a string`,
    );
  }
  if (pointer.length > 1024 || (pointer !== "" && !pointer.startsWith("/"))) {
    throw new InterfaceServiceError(
      "invalid_argument",
      `input ${inputName} pointer must be an RFC 6901 JSON Pointer`,
    );
  }
  if (/~(?:[^01]|$)/u.test(pointer)) {
    throw new InterfaceServiceError(
      "invalid_argument",
      `input ${inputName} pointer contains an invalid escape`,
    );
  }
  return pointer;
}

export function validateJsonDocument(
  value: unknown,
  field = "spec.document",
  maxBytes = 65_536,
): void {
  const stack: Array<{ readonly entry: unknown; readonly depth: number }> = [
    { entry: value, depth: 0 },
  ];
  const seen = new WeakSet<object>();
  while (stack.length > 0) {
    const { entry, depth } = stack.pop()!;
    if (depth > 32) {
      throw new InterfaceServiceError(
        "invalid_argument",
        `${field} exceeds depth 32`,
      );
    }
    if (Array.isArray(entry)) {
      if (seen.has(entry)) {
        throw new InterfaceServiceError(
          "invalid_argument",
          `${field} must be acyclic JSON`,
        );
      }
      seen.add(entry);
      for (const child of entry) {
        stack.push({ entry: child, depth: depth + 1 });
      }
      continue;
    }
    if (isRecord(entry)) {
      if (seen.has(entry)) {
        throw new InterfaceServiceError(
          "invalid_argument",
          `${field} must be acyclic JSON`,
        );
      }
      seen.add(entry);
      for (const child of Object.values(entry)) {
        stack.push({ entry: child, depth: depth + 1 });
      }
      continue;
    }
    if (
      entry !== null &&
      typeof entry !== "string" &&
      typeof entry !== "boolean" &&
      !(typeof entry === "number" && Number.isFinite(entry))
    ) {
      throw new InterfaceServiceError(
        "invalid_argument",
        `${field} must be valid JSON`,
      );
    }
  }
  if (jsonByteLength(value) > maxBytes) {
    throw new InterfaceServiceError(
      "invalid_argument",
      `${field} exceeds ${Math.floor(maxBytes / 1024)} KiB`,
    );
  }
}

export function jsonByteLength(value: unknown): number {
  return new TextEncoder().encode(JSON.stringify(value)).byteLength;
}

export function requireRecord(value: unknown, field: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new InterfaceServiceError(
      "invalid_argument",
      `${field} must be an object`,
    );
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function requireText(value: unknown, field: string): string {
  return requireBoundedText(value, field, 1024);
}

function requireBoundedText(
  value: unknown,
  field: string,
  maxLength: number,
): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new InterfaceServiceError("invalid_argument", `${field} is required`);
  }
  const normalized = value.trim();
  if (normalized.length > maxLength) {
    throw new InterfaceServiceError(
      "invalid_argument",
      `${field} exceeds ${maxLength} characters`,
    );
  }
  return normalized;
}

export function assertOnlyKeys(
  record: Record<string, unknown>,
  allowed: readonly string[],
  field: string,
): void {
  const accepted = new Set(allowed);
  const unknown = Object.keys(record).filter((key) => !accepted.has(key));
  if (unknown.length > 0) {
    throw new InterfaceServiceError(
      "invalid_argument",
      `${field} contains unknown field ${unknown.sort()[0]}`,
    );
  }
}
