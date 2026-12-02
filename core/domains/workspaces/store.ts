import type { Page, PageParams } from "takosumi-contract/pagination";
import type {
  AccountWorkspaceListParams,
  AccountWorkspacePage,
  Workspace,
  WorkspaceMember,
} from "takosumi-contract/workspaces";
import {
  assertWorkspaceManagementAuthorityInput,
  type WorkspaceManagement,
  type WorkspaceManagementAuthority,
} from "./management_admission.ts";
import {
  isCanonicalActiveWorkspaceOwner,
  parseWorkspaceMemberRecord,
  type WorkspaceAccountAuthority,
  workspaceAccountAuthorityAllowed,
} from "./membership_authority.ts";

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

export function workspaceAccountReplacementAllowed(input: WorkspaceAccountReplacementInput): boolean {
  return input.workspace.id === input.expectedWorkspace.id && workspaceAccountAuthorityAllowed(input);
}

export function validateWorkspaceReplacement(input: WorkspaceReplacementInput): void {
  const { workspace, expectedWorkspace, expectedWorkspaceManagementAuthority } = input;
  assertWorkspaceManagementAuthorityInput(expectedWorkspaceManagementAuthority, workspace.id);
  for (const key of ["id", "handle", "type", "ownerUserId", "createdAt"] as const) {
    if (workspace[key] !== expectedWorkspace[key]) {
      throw new TypeError(`Workspace replacement cannot change ${key}`);
    }
  }
}

/** Immutable identities and the reviewed member delta, before any I/O. */
export function validateWorkspaceMemberReplacement(input: WorkspaceOwnerMemberRepairInput): void {
  const { member, expectedMember, expectedWorkspace } = input;
  parseWorkspaceMemberRecord(member);
  if (expectedMember) parseWorkspaceMemberRecord(expectedMember);
  assertWorkspaceManagementAuthorityInput(input.expectedWorkspaceManagementAuthority, member.workspaceId);
  if (
    expectedWorkspace.id !== member.workspaceId ||
    (expectedMember !== undefined && (
      expectedMember.workspaceId !== member.workspaceId ||
      expectedMember.accountId !== member.accountId ||
      expectedMember.id !== member.id ||
      expectedMember.createdAt !== member.createdAt
    )) ||
    member.roles.length === 0 ||
    member.roles.some((role) => !["owner", "admin", "member", "viewer"].includes(role)) ||
    !["active", "invited", "suspended"].includes(member.status)
  ) throw new TypeError("Workspace membership replacement is invalid");
}

/** This is checked again against exact current rows by every durable adapter. */
export function workspaceMemberMutationAllowed(input: WorkspaceMemberMutationInput): boolean {
  const { expectedActor: actor, expectedMember: current, member, expectedWorkspace } = input;
  parseWorkspaceMemberRecord(actor);
  return actor.workspaceId === member.workspaceId && actor.status === "active" &&
    (actor.roles.includes("owner") || actor.roles.includes("admin")) &&
    (input.requiredActorRole !== "owner" || actor.roles.includes("owner")) &&
    (!(member.roles.includes("owner") || current?.roles.includes("owner")) || actor.roles.includes("owner")) &&
    (member.accountId !== expectedWorkspace.ownerUserId ||
      (member.status === "active" && member.roles.includes("owner")));
}

export function workspaceMemberMutationDropsOwner(input: WorkspaceOwnerMemberRepairInput): boolean {
  return input.expectedMember?.status === "active" && input.expectedMember.roles.includes("owner") &&
    (input.member.status !== "active" || !input.member.roles.includes("owner"));
}

export function validateWorkspaceOwnerMemberRepair(input: WorkspaceOwnerMemberRepairInput): void {
  validateWorkspaceMemberReplacement(input);
  if (
    input.member.accountId !== input.expectedWorkspace.ownerUserId ||
    input.member.status !== "active" || input.member.roles.length !== 1 || input.member.roles[0] !== "owner"
  ) throw new TypeError("Workspace owner repair must derive the stored namespace owner");
}

/** Initial roster authority belongs only to this exact fresh candidate. */
export function validateWorkspaceInitialOwner(candidate: Workspace, member: WorkspaceMember): void {
  if (member.createdAt !== candidate.createdAt || member.updatedAt !== candidate.updatedAt) {
    throw new TypeError("Initial member must match the new Workspace candidate");
  }
  validateWorkspaceOwnerMemberRepair({
    member, expectedWorkspace: candidate,
    expectedWorkspaceManagementAuthority: { workspaceId: candidate.id, managementState: "active", managementEpoch: 1 },
  });
}

/** Existing shared creation is a read, never a membership repair. */
export function sharedWorkspaceCreationAllowed(current: Workspace, candidate: Workspace, member: WorkspaceMember | undefined): boolean {
  return (["handle", "displayName", "type", "ownerUserId"] as const).every((key) => current[key] === candidate[key]) &&
    member?.workspaceId === current.id && member.accountId === current.ownerUserId && isCanonicalActiveWorkspaceOwner(member);
}

/** Initial roster authority belongs only to this exact fresh personal candidate. */
export function validatePersonalWorkspaceBootstrapOwnerMember(
  ownerUserId: string, candidate: Workspace, member: WorkspaceMember,
): void {
  if (candidate.ownerUserId !== ownerUserId || candidate.type !== "personal" ||
    member.createdAt !== candidate.createdAt || member.updatedAt !== candidate.updatedAt) {
    throw new TypeError("Personal bootstrap member must match the new owner candidate");
  }
  validateWorkspaceInitialOwner(candidate, member);
}
