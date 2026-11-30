import type { WorkspaceBillingBinding, WorkspaceBillingBindingIntent } from "takosumi-contract";
import type { Workspace, WorkspaceMember } from "takosumi-contract/workspaces";
import type { WorkspaceManagementAuthority } from "../workspaces/management_admission.ts";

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
