import type { Page, PageParams } from "takosumi-contract/pagination";
import type {
  AccountWorkspaceListParams,
  AccountWorkspacePage,
  Workspace,
  WorkspaceMember,
} from "takosumi-contract/workspaces";
import type { WorkspaceManagement, WorkspaceManagementAuthority } from "./management_admission.ts";
import type { WorkspaceAccountAuthority } from "./membership_authority.ts";

/** Metadata replacement from one observed row and original management epoch. */
export interface WorkspaceReplacementInput {
  readonly workspace: Workspace;
  readonly expectedWorkspace: Workspace;
  readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
}

/** Accounts mutation; absence of a member only authorizes the namespace owner. */
export interface WorkspaceAccountReplacementInput
  extends WorkspaceReplacementInput, WorkspaceAccountAuthority {}

export interface WorkspaceOwnerMemberRepairInput {
  readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
  readonly expectedWorkspace: Workspace;
  readonly expectedMember?: WorkspaceMember;
  readonly member: WorkspaceMember;
}

export interface WorkspaceMemberMutationInput extends WorkspaceOwnerMemberRepairInput {
  readonly expectedActor: WorkspaceMember;
  readonly requiredActorRole?: "owner";
}

/** Atomic empty-Workspace delete input: the observed Workspace plus its captured authority. */
export interface DeleteWorkspaceExclusiveInput {
  readonly expectedWorkspace: Workspace;
  readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
  readonly expectedActor?: WorkspaceMember;
  readonly requireCurrentMembership?: boolean;
}

export type DeleteWorkspaceExclusiveResult =
  | { readonly status: "deleted" }
  | { readonly status: "not_found" }
  | { readonly status: "conflict" }
  | { readonly status: "blocked"; readonly blockers: readonly string[] };

/** Workspace and membership operations over the shared Control ledger. */
export interface WorkspacePersistenceStore {
  // Workspace records (spec §4). The owner namespace Capsules live under.
  /** Low-level creation/fixture writer; ordinary metadata changes use replaceWorkspace. */
  putWorkspace(workspace: Workspace): Promise<Workspace>;
  /** Fresh Workspace + first owner in one boundary; existing rows never repaired. */
  createWorkspaceWithInitialOwner(workspace: Workspace, member: WorkspaceMember): Promise<Workspace | undefined>;
  /**
   * Atomic empty-Workspace deletion. The emptiness check (no non-destroyed
   * Capsule, no Source, no in-flight Run, no usage evidence, no retained
   * backup record) and the row deletes share one storage boundary, so a
   * concurrent creation cannot slip between the check and the delete. Member
   * rows are removed in the same boundary (PII hygiene); Run-history and
   * Activity rows remain and become unreachable via Workspace-scoped routes.
   */
  deleteWorkspaceExclusive(input: DeleteWorkspaceExclusiveInput): Promise<DeleteWorkspaceExclusiveResult>;
  /** Atomic management admission and full observed-row CAS; false means stale metadata. */
  replaceWorkspace(input: WorkspaceReplacementInput): Promise<boolean>;
  replaceWorkspaceForAccount(input: WorkspaceAccountReplacementInput): Promise<boolean>;
  /** Read private management state; never part of public Workspace JSON. */
  getWorkspaceManagement(
    workspaceId: string,
  ): Promise<WorkspaceManagement | undefined>;
  /**
   * Claims the one system-managed personal bootstrap slot for an owner.
   *
   * The operation is atomic at the durable store boundary. It returns an
   * already claimed Workspace, otherwise adopts the oldest owned personal
   * Workspace, otherwise inserts `candidate`. A conflicting candidate handle
   * or id returns `undefined`; ordinary personal Workspaces are never rejected
   * merely because the owner already has a bootstrap claim.
   */
  claimPersonalWorkspaceBootstrap(
    ownerUserId: string,
    candidate: Workspace,
    /** Insert atomically with a newly created candidate only; never repair an existing/adopted roster. */
    initialOwnerMember?: WorkspaceMember,
  ): Promise<Workspace | undefined>;
  getWorkspace(id: string): Promise<Workspace | undefined>;
  readWorkspaceMembership?(
    workspaceId: string,
    accountId: string,
  ): Promise<{ readonly workspace: Workspace; readonly member: WorkspaceMember } | undefined>;
  listWorkspacesByIds(ids: readonly string[]): Promise<readonly Workspace[]>;
  getWorkspaceByHandle(handle: string): Promise<Workspace | undefined>;
  listWorkspaces(): Promise<readonly Workspace[]>;
  /** Bounded keyset page over every durable Workspace in `(createdAt, id)` order. */
  listWorkspacesPage(params: PageParams): Promise<Page<Workspace>>;
  /**
   * Lists only the Workspaces directly owned by `ownerUserId` (spec §4), same
   * `(createdAt, id)` sort as `listWorkspaces`. Used by the dashboard session
   * `GET /api/v1/workspaces` to scope the read to the caller's spaces instead of
   * loading every tenant's Workspace and filtering in the route.
   */
  listWorkspacesByOwner(ownerUserId: string): Promise<readonly Workspace[]>;
  /** Exact actor/target CAS and current role invariants under management admission. */
  mutateWorkspaceMember(input: WorkspaceMemberMutationInput): Promise<boolean>;
  /** Derived namespace-owner repair only; never a stopped-Workspace bypass. */
  repairWorkspaceOwnerMember(input: WorkspaceOwnerMemberRepairInput): Promise<boolean>;
  getWorkspaceMember(
    workspaceId: string,
    accountId: string,
  ): Promise<WorkspaceMember | undefined>;
  listWorkspaceMembers(
    workspaceId: string,
  ): Promise<readonly WorkspaceMember[]>;
  /**
   * Pages Workspaces through the canonical active WorkspaceMember ledger.
   * Filtering, ordering, and the page bound belong in the durable store so an
   * account with many archived Workspaces never becomes a caller-sized `IN`.
   */
  listWorkspacesForAccountPage(
    accountId: string,
    params: AccountWorkspaceListParams,
  ): Promise<AccountWorkspacePage>;
}
