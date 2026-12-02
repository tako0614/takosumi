import {
  type WorkspaceBillingBinding,
  type WorkspaceBillingBindingIntent,
  workspaceBillingIntentMatches,
} from "takosumi-contract";
import type { Workspace, WorkspaceMember } from "takosumi-contract/workspaces";
import { stableStringify } from "../../shared/runtime/digest.ts";
import {
  assertWorkspaceManagementAuthorityInput,
  type WorkspaceManagementAuthority,
} from "../workspaces/management_admission.ts";
import { parseWorkspaceMemberRecord } from "../workspaces/membership_authority.ts";

/** Private source snapshots are never forwarded to a billing owner. */
export interface StoredWorkspaceBillingBindingIntent extends WorkspaceBillingBindingIntent {
  readonly originalWorkspace: Workspace;
  readonly originalActor: WorkspaceMember;
  readonly originalAuthority: WorkspaceManagementAuthority;
}

export type WorkspaceBillingBindingMutationResult<T> =
  | { readonly status: "created"; readonly record: T }
  | { readonly status: "existing"; readonly record: T }
  | { readonly status: "conflict" }
  | { readonly status: "refused" };

export interface WorkspaceBillingBindingClaimInput {
  readonly expectedIntent: StoredWorkspaceBillingBindingIntent;
  readonly binding: WorkspaceBillingBinding;
}

export interface WorkspaceBillingBindingPersistence {
  /** Immutable retained rows have no delete/relink API or Workspace-cascade ownership. */
  getWorkspaceBillingBindingIntent(workspaceId: string): Promise<StoredWorkspaceBillingBindingIntent | undefined>;
  getWorkspaceBillingBinding(workspaceId: string): Promise<WorkspaceBillingBinding | undefined>;
  /** Co-read the retained intent and acknowledgement in one storage snapshot. */
  readWorkspaceBillingBindingRecords?(workspaceId: string): Promise<{
    readonly intent?: StoredWorkspaceBillingBindingIntent;
    readonly binding?: WorkspaceBillingBinding;
  }>;
  prepareWorkspaceBillingBinding(intent: StoredWorkspaceBillingBindingIntent): Promise<WorkspaceBillingBindingMutationResult<StoredWorkspaceBillingBindingIntent>>;
  claimWorkspaceBillingBinding(input: WorkspaceBillingBindingClaimInput): Promise<WorkspaceBillingBindingMutationResult<WorkspaceBillingBinding>>;
}

export function assertWorkspaceBillingBindingRecord(binding: WorkspaceBillingBinding): void {
  const strings = [binding.workspaceId, binding.intentId, binding.billingAuthority, binding.workspaceRef,
    binding.actorAccountId, binding.organizationRef, binding.ownerAcknowledgementRef];
  if (strings.some((value) => typeof value !== "string" || !value || value.length > 256) ||
    !/^[A-Za-z0-9_-]{8,128}$/.test(binding.workspaceRef) || !Number.isSafeInteger(binding.managementEpoch) || binding.managementEpoch < 1 ||
    [binding.workspaceCreatedAt, binding.createdAt, binding.boundAt].some((value) => typeof value !== "string" || value !== new Date(value).toISOString())) {
    throw new TypeError("Invalid retained Workspace billing binding");
  }
}

/** New enrollment requires the real current owner/admin membership, without namespace-owner fallback. */
export function assertWorkspaceBillingIntent(input: StoredWorkspaceBillingBindingIntent): void {
  const strings = [input.intentId, input.workspaceId, input.billingAuthority, input.workspaceRef, input.actorAccountId];
  if (strings.some((value) => typeof value !== "string" || !value || value.length > 256) ||
    !/^[A-Za-z0-9_-]{8,128}$/.test(input.workspaceRef) ||
    input.createdAt !== new Date(input.createdAt).toISOString() ||
    input.workspaceCreatedAt !== input.originalWorkspace.createdAt || input.workspaceId !== input.originalWorkspace.id ||
    input.managementEpoch !== input.originalAuthority.managementEpoch) throw new TypeError("Invalid Workspace billing intent");
  assertWorkspaceManagementAuthorityInput(input.originalAuthority, input.workspaceId);
  const member = parseWorkspaceMemberRecord(input.originalActor);
  if (member.workspaceId !== input.workspaceId || member.accountId !== input.actorAccountId ||
    member.status !== "active" || (!member.roles.includes("owner") && !member.roles.includes("admin"))) {
    throw new TypeError("Workspace billing intent requires current owner/admin membership");
  }
}

export function assertWorkspaceBillingClaim(input: WorkspaceBillingBindingClaimInput): void {
  assertWorkspaceBillingIntent(input.expectedIntent);
  assertWorkspaceBillingBindingRecord(input.binding);
  if (!workspaceBillingIntentMatches(input.binding, input.expectedIntent) ||
    !input.binding.organizationRef || input.binding.organizationRef.length > 256 ||
    !input.binding.ownerAcknowledgementRef || input.binding.ownerAcknowledgementRef.length > 256 ||
    input.binding.boundAt !== new Date(input.binding.boundAt).toISOString()) throw new TypeError("Invalid Workspace billing owner acknowledgement");
}

/** Concurrent prepare candidates select one intent; they cannot switch its scope or incarnation. */
export function workspaceBillingPreparationMatches(left: StoredWorkspaceBillingBindingIntent, right: StoredWorkspaceBillingBindingIntent): boolean {
  const sameOriginalIntentPayload = left.intentId !== right.intentId ||
    (left.workspaceRef === right.workspaceRef && left.actorAccountId === right.actorAccountId &&
      left.createdAt === right.createdAt && left.managementEpoch === right.managementEpoch &&
      stableStringify(left.originalWorkspace) === stableStringify(right.originalWorkspace) &&
      stableStringify(left.originalActor) === stableStringify(right.originalActor) &&
      stableStringify(left.originalAuthority) === stableStringify(right.originalAuthority));
  return sameOriginalIntentPayload && left.workspaceId === right.workspaceId && left.billingAuthority === right.billingAuthority &&
    left.workspaceCreatedAt === right.workspaceCreatedAt && left.originalWorkspace.ownerUserId === right.originalWorkspace.ownerUserId &&
    left.originalWorkspace.type === right.originalWorkspace.type && left.originalWorkspace.handle === right.originalWorkspace.handle;
}
