import { WorkspaceFinancialSourceService, type WorkspaceFinancialSourceStore } from "./financial-source.ts";
/**
 * Workspaces domain service (Core Specification §4).
 *
 * A Workspace is first a personal purpose/resource boundary under which
 * Projects and Capsules live. Membership is optional composition around that
 * boundary; it is not what gives the Workspace its identity. The stable
 * `@handle` is a technical identifier and presentation input, not user-owned
 * authority. This service owns Workspace creation and lookup over the shared
 * control-plane ledger plus the handle and bootstrap identity invariants.
 *
 * No secret material flows through this service.
 */

import {
  WORKSPACE_HANDLE_PATTERN,
  type AccountWorkspaceListParams,
  type AccountWorkspacePage,
  type Workspace,
  type WorkspaceMember,
  type WorkspaceMemberStatus,
  type WorkspaceRole,
  type WorkspaceType,
} from "takosumi-contract/workspaces";
import {
  isRecord,
  OpenTofuControllerError,
  requireNonEmptyString,
} from "../deploy-control/errors.ts";
import type { Capsule } from "@takosumi/internal/deploy-control-api";
import type { BackupRecord } from "takosumi-contract/backups";
import type { UsageEvent } from "takosumi-contract/billing";
import type { StoredRunRecord } from "../deploy-control/stored_run_record.ts";
import type { StoredSource } from "../sources/stored_source.ts";
import type { WorkspaceBillingBindingPersistence } from "../workspace-billing-bindings/store.ts";
import type { WorkspacePersistenceStore } from "./store.ts";
import {
  assertWorkspaceManagementAdmission,
  assertWorkspaceManagementAuthorityInput,
  WorkspaceManagementAdmissionConflictError,
  type WorkspaceManagementAuthority,
} from "./management_admission.ts";
import type { Page, PageParams } from "takosumi-contract/pagination";
import { runIsInFlight } from "takosumi-contract/runs";
import { WorkspaceBillingBindingsService } from "../workspace-billing-bindings/mod.ts";

// The contract owns the stable technical API-identifier grammar (lowercase
// alnum start, then 1-38 of `[a-z0-9-]`). This service enforces it while the
// dashboard generates and disambiguates handles from purpose/name input.

export interface CreateWorkspaceRequest {
  readonly handle: string;
  readonly displayName: string;
  readonly type: WorkspaceType;
  readonly ownerUserId: string;
}

export interface WorkspaceMetadataPatch {
  readonly displayName?: string;
  readonly policy?: Workspace["policy"];
  readonly archived?: boolean;
}

/** Reads for the deletion precheck. The store rechecks blockers during the atomic delete. */
interface WorkspaceDeletionReader {
  listCapsules(workspaceId?: string): Promise<readonly Capsule[]>;
  listSources(workspaceId?: string): Promise<readonly StoredSource[]>;
  listRunsByWorkspace(
    workspaceId: string,
    options?: { readonly limit?: number },
  ): Promise<readonly StoredRunRecord[]>;
  listUsageEvents(workspaceId: string): Promise<readonly UsageEvent[]>;
  listBackupRecords(workspaceId: string): Promise<readonly BackupRecord[]>;
}

type WorkspaceStore =
  & WorkspacePersistenceStore
  & WorkspaceDeletionReader
  & WorkspaceBillingBindingPersistence
  & WorkspaceFinancialSourceStore;

export interface WorkspacesServiceDependencies {
  readonly store: WorkspaceStore;
  /**
   * Composition-owned hook that establishes the canonical per-Workspace
   * default Project. It is idempotent and keeps Workspace creation from
   * producing a Project-less namespace.
   */
  readonly ensureDefaultProject?: (workspaceId: string) => Promise<unknown>;
  readonly newId?: (prefix: string) => string;
  readonly now?: () => Date;
}

export interface UpsertWorkspaceMemberRequest {
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  /** A stricter caller policy, checked against the current durable actor. */
  readonly requiredActorRole?: "owner";
  readonly requireCurrentMembership?: boolean;
  readonly workspaceId: string;
  readonly accountId: string;
  readonly roles?: readonly WorkspaceRole[];
  readonly status?: WorkspaceMemberStatus;
  readonly actorAccountId: string;
}

export class WorkspacesService {
  readonly billingBindings: WorkspaceBillingBindingsService;
  readonly financialSource: WorkspaceFinancialSourceService;
  readonly #store: WorkspaceStore;
  readonly #ensureDefaultProject?: (workspaceId: string) => Promise<unknown>;
  readonly #newId: (prefix: string) => string;
  readonly #now: () => Date;
  /**
   * Serializes personal-Workspace bootstrap per owner inside one service
   * instance. Durable stores still provide the cross-process owner claim;
   * this closes the in-memory/read-before-write window for concurrent logins.
   */
  readonly #personalEnsures = new Map<string, Promise<Workspace>>();
  readonly #sharedPersonalEnsures = new Map<string, Promise<Workspace>>();

  constructor(deps: WorkspacesServiceDependencies) {
    this.#store = deps.store;
    this.#ensureDefaultProject = deps.ensureDefaultProject;
    this.#newId = deps.newId ?? defaultId;
    this.#now = deps.now ?? (() => new Date());
    this.financialSource = new WorkspaceFinancialSourceService(this.#store, this.#now);
    this.billingBindings = new WorkspaceBillingBindingsService({ store: this.#store, newId: this.#newId, now: this.#now });
  }

  /** Private preparation fence; the eventual store mutation rechecks it. */
  async captureManagementAuthority(
    workspaceId: string,
  ): Promise<WorkspaceManagementAuthority> {
    requireNonEmptyString(workspaceId, "workspaceId");
    const management = assertWorkspaceManagementAdmission(
      await this.#store.getWorkspaceManagement(workspaceId),
      workspaceId,
    );
    return {
      workspaceId,
      managementState: "active",
      managementEpoch: management.managementEpoch,
    };
  }

  async createWorkspace(request: CreateWorkspaceRequest): Promise<Workspace> {
    requireNonEmptyString(request.handle, "handle");
    requireNonEmptyString(request.displayName, "displayName");
    requireNonEmptyString(request.ownerUserId, "ownerUserId");
    if (request.type !== "personal" && request.type !== "organization") {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `type must be one of personal, organization`,
      );
    }
    if (!WORKSPACE_HANDLE_PATTERN.test(request.handle)) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `handle ${request.handle} must match ${WORKSPACE_HANDLE_PATTERN.source}`,
      );
    }
    const existing = await this.#store.getWorkspaceByHandle(request.handle);
    if (existing) {
      if (workspaceMatchesCreateRequest(existing, request)) {
        await this.#ensureOwnerMember(existing);
        await this.#completeDefaultProjectRepair(existing.id);
        return existing;
      }
      throw new OpenTofuControllerError(
        "failed_precondition",
        "workspace already exists",
      );
    }
    const nowIso = this.#now().toISOString();
    const workspace: Workspace = {
      id: this.#newId("ws"),
      handle: request.handle,
      displayName: request.displayName,
      type: request.type,
      ownerUserId: request.ownerUserId,
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    let created: Workspace;
    try {
      created = await this.#store.putWorkspace(workspace);
    } catch (error) {
      const recovered = await this.#store.getWorkspaceByHandle(request.handle);
      if (!recovered || !workspaceMatchesCreateRequest(recovered, request)) {
        throw error;
      }
      created = recovered;
    }
    await this.#ensureOwnerMember(created);
    await this.#completeDefaultProjectRepair(created.id);
    return created;
  }

  /** Shared creation may install authority only with an actually fresh row. */
  async createWorkspaceForSharedAccount(request: CreateWorkspaceRequest): Promise<Workspace> {
    requireNonEmptyString(request.handle, "handle");
    requireNonEmptyString(request.displayName, "displayName");
    requireNonEmptyString(request.ownerUserId, "ownerUserId");
    if (request.type !== "organization" || !WORKSPACE_HANDLE_PATTERN.test(request.handle)) {
      throw new OpenTofuControllerError("invalid_argument", "Shared Workspace creation requires type organization and a valid handle");
    }
    const nowIso = this.#now().toISOString();
    const candidate: Workspace = {
      id: this.#newId("ws"), handle: request.handle, displayName: request.displayName,
      type: request.type, ownerUserId: request.ownerUserId, createdAt: nowIso, updatedAt: nowIso,
    };
    const member: WorkspaceMember = {
      id: this.#newId("wsm"), workspaceId: candidate.id, accountId: candidate.ownerUserId,
      roles: ["owner"], status: "active", createdAt: nowIso, updatedAt: nowIso,
    };
    const workspace = await this.#store.createWorkspaceWithInitialOwner(candidate, member);
    if (!workspace) {
      const existing = await this.#store.getWorkspaceByHandle(request.handle);
      if (existing && workspaceMatchesCreateRequest(existing, request)) {
        throw new OpenTofuControllerError("permission_denied", "Existing Workspace requires its current active owner membership");
      }
      throw new OpenTofuControllerError("failed_precondition", "workspace already exists");
    }
    await this.#requireCurrentSharedOwner(workspace);
    await this.#completeDefaultProjectRepair(workspace.id);
    await this.#requireCurrentSharedOwner(workspace);
    return workspace;
  }

  async getWorkspace(id: string): Promise<Workspace> {
    requireNonEmptyString(id, "id");
    const workspace = await this.#store.getWorkspace(id);
    if (!workspace) {
      throw new OpenTofuControllerError("not_found", "workspace not found");
    }
    return workspace;
  }

  async listWorkspacesByIds(
    ids: readonly string[],
  ): Promise<readonly Workspace[]> {
    const normalizedIds = ids.filter((id) => {
      requireNonEmptyString(id, "id");
      return true;
    });
    return await this.#store.listWorkspacesByIds(normalizedIds);
  }

  /**
   * Updates the mutable, non-identity fields of a Workspace (spec §30 `PATCH
   * /internal/v1/workspaces/:workspaceId`). The handle, type, owner, and billing
   * are immutable here. Bumps `updatedAt`.
   */
  async updateWorkspace(
    id: string,
    patch: WorkspaceMetadataPatch,
  ): Promise<Workspace> {
    return await this.#updateWorkspace(id, patch);
  }

  async updateWorkspaceForAccount(
    id: string, patch: WorkspaceMetadataPatch, actorAccountId: string,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
    options?: { readonly requireCurrentMembership?: boolean },
  ): Promise<Workspace> {
    requireNonEmptyString(actorAccountId, "actorAccountId");
    return await this.#updateWorkspace(id, patch, actorAccountId, expectedWorkspaceManagementAuthority, options?.requireCurrentMembership);
  }

  async #updateWorkspace(
    id: string, patch: WorkspaceMetadataPatch, actorAccountId?: string,
    suppliedAuthority?: WorkspaceManagementAuthority,
    requireCurrentMembership = false,
  ): Promise<Workspace> {
    requireNonEmptyString(id, "id");
    if (patch.displayName !== undefined) {
      requireNonEmptyString(patch.displayName, "displayName");
    }
    if (
      patch.policy !== undefined &&
      (typeof patch.policy !== "object" ||
        patch.policy === null ||
        Array.isArray(patch.policy))
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "policy must be an object",
      );
    }
    if (
      patch.displayName === undefined &&
      patch.policy === undefined &&
      patch.archived === undefined
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "displayName, policy, or archived is required",
      );
    }
    if (suppliedAuthority) assertWorkspaceManagementAuthorityInput(suppliedAuthority, id);
    const expectedWorkspaceManagementAuthority = suppliedAuthority ?? await this.captureManagementAuthority(id)
      .catch((error: unknown) => { throw workspaceMutationError(error); });
    const workspace = await this.getWorkspace(id);
    const expectedActor = actorAccountId === undefined || (!requireCurrentMembership && workspace.ownerUserId === actorAccountId)
      ? undefined : await this.#store.getWorkspaceMember(id, actorAccountId);
    if (actorAccountId !== undefined && (requireCurrentMembership || workspace.ownerUserId !== actorAccountId) &&
      (!expectedActor || expectedActor.status !== "active" ||
        (!expectedActor.roles.includes("owner") && !expectedActor.roles.includes("admin")))
    ) throw new OpenTofuControllerError("permission_denied", "actor cannot update Workspace settings");
    const nowIso = this.#now().toISOString();
    const updated: Workspace = {
      ...workspace,
      ...(patch.displayName !== undefined
        ? { displayName: patch.displayName }
        : {}),
      ...(patch.policy !== undefined ? { policy: patch.policy } : {}),
      ...(patch.archived === true
        ? { archivedAt: workspace.archivedAt ?? nowIso }
        : {}),
      updatedAt: nowIso,
    };
    if (patch.archived === false) {
      delete (updated as { archivedAt?: string }).archivedAt;
    }
    const replacement = {
      workspace: updated,
      expectedWorkspace: workspace,
      expectedWorkspaceManagementAuthority,
    };
    const replaced = await (actorAccountId === undefined
      ? this.#store.replaceWorkspace(replacement)
      : this.#store.replaceWorkspaceForAccount({ ...replacement, actorAccountId, expectedActor, requireCurrentMembership })
    ).catch((error: unknown) => { throw workspaceMutationError(error); });
    if (!replaced) {
      throw new OpenTofuControllerError(
        "failed_precondition", "Workspace changed while preparing this update.",
        { reason: "workspace_changed" },
      );
    }
    return updated;
  }

  async getWorkspaceByHandle(handle: string): Promise<Workspace | undefined> {
    requireNonEmptyString(handle, "handle");
    return await this.#store.getWorkspaceByHandle(handle);
  }

  /**
   * Deletes an empty Workspace as the Workspace owner. The actor must be
   * the namespace owner (`ownerUserId`) or an active `owner` member;
   * admins and lesser roles observe `permission_denied`.
   *
   * Only an empty Workspace is deletable: a non-destroyed Capsule, any
   * Source, any queued/running Run, any recorded usage evidence, or any
   * retained backup record (control export or pre-destroy export) blocks
   * with `failed_precondition` carrying a machine-readable reason. (OSS
   * showback records usage as UsageEvents and a `disabled` Workspace that
   * never applied has none; there is no money-hold ledger in OSS, so any
   * usage evidence conservatively counts as an unsettled hold/settlement.)
   * Backups block because Workspace-scoped routes resolve the Workspace
   * first: deleting with retained exports would make them unreachable.
   *
   * Deletion removes the Workspace row, its private management state, and
   * its member rows (personal data hygiene) in one storage boundary; no
   * cloud-resource destroy is performed (destroy flows stay out of scope).
   * Run-history and Activity rows that reference the Workspace are left in
   * place and become unreachable through the Workspace-scoped routes, which
   * all resolve the Workspace first. An already-deleted Workspace observes
   * `not_found`.
   *
   * The emptiness reads and the row deletes share one atomic boundary
   * (`deleteWorkspaceExclusive`): the Workspace row lock (Postgres),
   * conditional predicates (D1 batch), or a synchronous section (memory)
   * serializes concurrent creation against deletion.
   */
  async deleteWorkspaceForAccount(
    id: string,
    actorAccountId: string,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
    options?: { readonly requireCurrentMembership?: boolean },
  ): Promise<Workspace> {
    requireNonEmptyString(id, "id");
    requireNonEmptyString(actorAccountId, "actorAccountId");
    if (expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        id,
      );
    }
    const workspace = await this.getWorkspace(id);
    const expectedActor = options?.requireCurrentMembership || workspace.ownerUserId !== actorAccountId
      ? await this.#store.getWorkspaceMember(id, actorAccountId) : undefined;
    if (options?.requireCurrentMembership || workspace.ownerUserId !== actorAccountId) {
      if (expectedActor?.status !== "active" || !expectedActor.roles.includes("owner")) {
        throw new OpenTofuControllerError(
          "permission_denied",
          "only the Workspace owner can delete the Workspace",
        );
      }
    }
    // Admission fence: a draining Workspace refuses, like every mutation.
    const authority = expectedWorkspaceManagementAuthority ??
      await this.captureManagementAuthority(id).catch((error: unknown) => {
        throw workspaceMutationError(error);
      });
    const blockers: string[] = [];
    const capsules = await this.#store.listCapsules(id);
    if (capsules.some((capsule) => capsule.status !== "destroyed")) {
      blockers.push("capsule_exists");
    }
    const sources = await this.#store.listSources(id);
    if (sources.length > 0) {
      blockers.push("source_exists");
    }
    const runs = await this.#store.listRunsByWorkspace(id);
    if (runs.some((run) => runIsInFlight(run.status))) {
      blockers.push("run_in_flight");
    }
    const usageEvents = await this.#store.listUsageEvents(id);
    if (usageEvents.length > 0) {
      blockers.push("usage_exists");
    }
    const backups = await this.#store.listBackupRecords(id);
    if (backups.length > 0) {
      blockers.push("backup_exists");
    }
    if (blockers.length > 0) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `Workspace ${id} is not empty (${blockers.join(", ")}); remove them first.`,
        { reason: "workspace_not_empty", blockers },
      );
    }
    const outcome = await this.#store.deleteWorkspaceExclusive({
      expectedWorkspace: workspace,
      expectedWorkspaceManagementAuthority: authority,
      ...(options?.requireCurrentMembership ? { requireCurrentMembership: true, expectedActor } : {}),
    }).catch((error: unknown) => {
      throw workspaceMutationError(error);
    });
    if (outcome.status === "deleted") return workspace;
    if (outcome.status === "not_found") {
      throw new OpenTofuControllerError("not_found", "workspace not found");
    }
    if (outcome.status === "blocked") {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `Workspace ${id} is not empty (${outcome.blockers.join(", ")}); remove them first.`,
        { reason: "workspace_not_empty", blockers: [...outcome.blockers] },
      );
    }
    throw workspaceMutationError(
      new WorkspaceManagementAdmissionConflictError(id),
    );
  }

  async listWorkspaces(): Promise<readonly Workspace[]> {
    return await this.#store.listWorkspaces();
  }

  /** Bounded operator scan over the complete durable Workspace ledger. */
  async listWorkspacesPage(params: PageParams): Promise<Page<Workspace>> {
    return await this.#store.listWorkspacesPage(params);
  }

  /**
   * Lists only the Workspaces directly owned by `ownerUserId` (spec §4). Scopes
   * the dashboard session list (`GET /api/v1/workspaces`) to the caller's own
   * workspaces instead of loading every tenant's Workspace and filtering in the
   * route.
   */
  async listWorkspacesByOwner(
    ownerUserId: string,
  ): Promise<readonly Workspace[]> {
    requireNonEmptyString(ownerUserId, "ownerUserId");
    return await this.#store.listWorkspacesByOwner(ownerUserId);
  }

  /** Lists Workspaces where the account has an active canonical membership. */
  async listWorkspacesForAccount(
    accountId: string,
  ): Promise<readonly Workspace[]> {
    requireNonEmptyString(accountId, "accountId");
    const workspaces: Workspace[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.#store.listWorkspacesForAccountPage(accountId, {
        includeArchived: true,
        includeTotal: false,
        order: "created_asc",
        ...(cursor ? { cursor } : {}),
      });
      workspaces.push(...page.items);
      cursor = page.nextCursor;
    } while (cursor !== undefined);
    return workspaces;
  }

  /**
   * Bounded account-scoped list over the canonical active membership join.
   * Durable stores push archive filtering, order, cursor, and limit into SQL.
   */
  async listWorkspacesForAccountPage(
    accountId: string,
    params: AccountWorkspaceListParams,
  ): Promise<AccountWorkspacePage> {
    requireNonEmptyString(accountId, "accountId");
    return await this.#store.listWorkspacesForAccountPage(accountId, params);
  }

  /** Exact active-membership lookup used when a selected Workspace is off-page. */
  async getWorkspaceForAccount(
    accountId: string,
    workspaceId: string,
  ): Promise<Workspace | undefined> {
    requireNonEmptyString(accountId, "accountId");
    requireNonEmptyString(workspaceId, "workspaceId");
    const workspace = await this.#store.getWorkspace(workspaceId);
    if (!workspace || workspace.ownerUserId === accountId) return workspace;
    const member = await this.#store.getWorkspaceMember(workspaceId, accountId);
    if (member?.status !== "active") return undefined;
    return workspace;
  }

  /** Reads a Workspace with the canonical membership for the selected account. */
  async readWorkspaceMembership(
    workspaceId: string,
    accountId: string,
  ): Promise<{ readonly workspace: Workspace; readonly member: WorkspaceMember } | undefined> {
    requireNonEmptyString(workspaceId, "workspaceId");
    requireNonEmptyString(accountId, "accountId");
    if (this.#store.readWorkspaceMembership) {
      return await this.#store.readWorkspaceMembership(workspaceId, accountId);
    }
    const workspace = await this.#store.getWorkspace(workspaceId);
    if (!workspace) return undefined;
    const member = await this.#store.getWorkspaceMember(workspaceId, accountId);
    return member ? { workspace, member } : undefined;
  }

  /** Exact membership lookup for authorization hot paths. */
  async getWorkspaceMember(
    workspaceId: string,
    accountId: string,
  ): Promise<WorkspaceMember | undefined> {
    requireNonEmptyString(workspaceId, "workspaceId");
    requireNonEmptyString(accountId, "accountId");
    return await this.#store.getWorkspaceMember(workspaceId, accountId);
  }

  /** Returns the single canonical WorkspaceMember roster. */
  async listWorkspaceMembers(
    workspaceId: string,
  ): Promise<readonly WorkspaceMember[]> {
    await this.getWorkspace(workspaceId);
    return await this.#store.listWorkspaceMembers(workspaceId);
  }

  /**
   * Adds or updates a member after checking the actor against the same durable
   * roster. Removal is represented by `status: "suspended"`.
   */
  async upsertWorkspaceMember(
    request: UpsertWorkspaceMemberRequest,
  ): Promise<WorkspaceMember> {
    requireNonEmptyString(request.workspaceId, "workspaceId");
    requireNonEmptyString(request.accountId, "accountId");
    requireNonEmptyString(request.actorAccountId, "actorAccountId");
    if (request.expectedWorkspaceManagementAuthority) {
      assertWorkspaceManagementAuthorityInput(request.expectedWorkspaceManagementAuthority, request.workspaceId);
    }
    const expectedWorkspaceManagementAuthority = request.expectedWorkspaceManagementAuthority ?? await this.captureManagementAuthority(request.workspaceId)
      .catch((error: unknown) => { throw workspaceMutationError(error); });
    const workspace = await this.getWorkspace(request.workspaceId);
    if (!request.requireCurrentMembership) await this.#ensureOwnerMember(workspace, expectedWorkspaceManagementAuthority);
    const members = await this.#store.listWorkspaceMembers(workspace.id);
    const actor = members.find(
      (member) => member.accountId === request.actorAccountId,
    );
    if (
      !actor ||
      actor.status !== "active" ||
      (!actor.roles.includes("owner") && !actor.roles.includes("admin")) ||
      (request.requiredActorRole === "owner" && !actor.roles.includes("owner"))
    ) {
      throw new OpenTofuControllerError(
        "permission_denied",
        "actor cannot manage Workspace members",
      );
    }
    const existing = members.find(
      (member) => member.accountId === request.accountId,
    );
    const roles = normalizeRoles(
      request.roles ?? existing?.roles ?? ["member"],
    );
    const status = request.status ?? existing?.status ?? "active";
    if (!isWorkspaceMemberStatus(status)) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "status must be one of active, invited, suspended",
      );
    }
    if (roles.includes("owner") && !actor.roles.includes("owner")) {
      throw new OpenTofuControllerError(
        "permission_denied",
        "only an owner can grant the owner role",
      );
    }
    if (existing?.roles.includes("owner") && !actor.roles.includes("owner")) {
      throw new OpenTofuControllerError(
        "permission_denied",
        "only an owner can update an owner membership",
      );
    }
    if (request.accountId === workspace.ownerUserId) {
      if (status !== "active" || !roles.includes("owner")) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "the Workspace namespace owner must remain an active owner",
        );
      }
    }
    const dropsActiveOwner =
      existing?.status === "active" &&
      existing.roles.includes("owner") &&
      (status !== "active" || !roles.includes("owner"));
    if (
      dropsActiveOwner &&
      members.filter(
        (member) =>
          member.status === "active" && member.roles.includes("owner"),
      ).length <= 1
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "cannot remove or demote the last active owner",
      );
    }
    const nowIso = this.#now().toISOString();
    const member: WorkspaceMember = {
      id: existing?.id ?? this.#newId("wsm"),
      workspaceId: workspace.id,
      accountId: request.accountId,
      roles,
      status,
      createdAt: existing?.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    const committed = await this.#store.mutateWorkspaceMember({
      member, expectedActor: actor, expectedMember: existing,
      requiredActorRole: request.requiredActorRole,
      expectedWorkspace: workspace, expectedWorkspaceManagementAuthority,
    }).catch((error: unknown) => { throw workspaceMutationError(error); });
    if (!committed) {
      throw new OpenTofuControllerError(
        "failed_precondition", "Workspace membership changed while preparing this update.",
        { reason: "workspace_membership_changed" },
      );
    }
    return member;
  }

  /**
   * Idempotent personal-Workspace creation for the accounts-plane login hook
   * (wired in M9).
   *
   * `handle` is a presentation preference, not an ownership key. A preferred
   * handle may already belong to another account or to an organization, in
   * which case this method derives subject-based fallbacks and, if all
   * predictable handles are occupied, a fresh non-user-derived candidate. The
   * durable store first returns the exact bootstrap claim, otherwise atomically
   * adopts the owner's oldest personal Workspace, and only creates a new row
   * when none exists.
   */
  async ensurePersonalWorkspace(
    ownerUserId: string,
    handle: string,
  ): Promise<Workspace> {
    requireNonEmptyString(ownerUserId, "ownerUserId");
    requireNonEmptyString(handle, "handle");

    const pending = this.#personalEnsures.get(ownerUserId);
    if (pending) return await pending;

    const operation = this.#ensurePersonalWorkspaceOnce(ownerUserId, handle);
    this.#personalEnsures.set(ownerUserId, operation);
    try {
      return await operation;
    } finally {
      if (this.#personalEnsures.get(ownerUserId) === operation) {
        this.#personalEnsures.delete(ownerUserId);
      }
    }
  }

  async #ensurePersonalWorkspaceOnce(
    ownerUserId: string,
    preferredHandle: string,
    requireCurrentOwner = false,
  ): Promise<Workspace> {
    for (const candidateHandle of personalWorkspaceHandleCandidates(
      ownerUserId,
      preferredHandle,
      freshPersonalWorkspaceHandle,
    )) {
      const nowIso = this.#now().toISOString();
      const candidate: Workspace = {
        id: this.#newId("ws"), handle: candidateHandle, displayName: candidateHandle,
        type: "personal", ownerUserId, createdAt: nowIso, updatedAt: nowIso,
      };
      const claimed = await this.#store.claimPersonalWorkspaceBootstrap(
        ownerUserId,
        candidate,
        requireCurrentOwner ? {
          id: this.#newId("wsm"), workspaceId: candidate.id, accountId: ownerUserId,
          roles: ["owner"], status: "active", createdAt: nowIso, updatedAt: nowIso,
        } : undefined,
      );
      if (!claimed) continue;
      if (!isOwnedPersonalWorkspace(claimed, ownerUserId)) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "personal Workspace bootstrap ownership did not match the requested account",
        );
      }
      if (requireCurrentOwner) {
        await this.#requireCurrentSharedOwner(claimed);
        await this.#completeDefaultProjectRepair(claimed.id);
        await this.#requireCurrentSharedOwner(claimed);
        return claimed;
      }
      return await this.#repairPersonalWorkspace(claimed);
    }
    throw new OpenTofuControllerError(
      "failed_precondition",
      "personal Workspace bootstrap handle candidates are unavailable",
    );
  }

  /**
   * Shared hosted bootstrap installs initial owner membership atomically only
   * when creating a fresh Workspace. Existing/adopted namespaces require the
   * current active owner row; sign-in never repairs a revoked/missing roster.
   * Ordinary self-host ensure retains its historical owner-repair behavior.
   */
  async ensurePersonalWorkspaceForSharedAccount(ownerUserId: string, handle: string): Promise<Workspace> {
    requireNonEmptyString(ownerUserId, "ownerUserId");
    requireNonEmptyString(handle, "handle");
    const pending = this.#sharedPersonalEnsures.get(ownerUserId);
    if (pending) return await pending;
    const operation = this.#ensurePersonalWorkspaceOnce(ownerUserId, handle, true);
    this.#sharedPersonalEnsures.set(ownerUserId, operation);
    try { return await operation; }
    finally {
      if (this.#sharedPersonalEnsures.get(ownerUserId) === operation) this.#sharedPersonalEnsures.delete(ownerUserId);
    }
  }

  async #requireCurrentSharedOwner(workspace: Workspace): Promise<void> {
    const member = await this.#store.getWorkspaceMember(workspace.id, workspace.ownerUserId);
    if (!member || member.workspaceId !== workspace.id || member.accountId !== workspace.ownerUserId ||
      member.status !== "active" || !member.roles.includes("owner")) {
      throw new OpenTofuControllerError("permission_denied", "Current shared Workspace owner membership is required.");
    }
  }

  async #repairPersonalWorkspace(workspace: Workspace): Promise<Workspace> {
    await this.#ensureOwnerMember(workspace);
    await this.#completeDefaultProjectRepair(workspace.id);
    return workspace;
  }

  async #completeDefaultProjectRepair(workspaceId: string): Promise<void> {
    try {
      await this.#ensureDefaultProject?.(workspaceId);
    } catch (error) {
      // The Project is a management grouping, not login authority. A stopped
      // Workspace can still be returned without completing this optional
      // repair. Never hide an unrelated storage/hook error or a missing owner.
      if (
        error instanceof OpenTofuControllerError &&
        error.code === "failed_precondition" &&
        isRecord(error.details) &&
        error.details.reason === "workspace_management_admission_conflict"
      ) {
        const management = await this.#store.getWorkspaceManagement(workspaceId);
        if (
          management?.workspaceId === workspaceId &&
          management.managementState !== "active"
        ) return;
      }
      throw error;
    }
  }

  async #ensureOwnerMember(
    workspace: Workspace, expected?: WorkspaceManagementAuthority,
  ): Promise<void> {
    // A login may observe stopped management, but it cannot repair a roster
    // then. Ordinary mutations retain their original tuple across this step.
    const management = expected ?? await this.#store.getWorkspaceManagement(workspace.id);
    const authority: WorkspaceManagementAuthority | undefined = management?.managementState === "active"
      ? { workspaceId: workspace.id, managementState: "active", managementEpoch: management.managementEpoch }
      : undefined;
    const existing = await this.#store.getWorkspaceMember(
      workspace.id,
      workspace.ownerUserId,
    );
    if (existing?.status === "active" && existing.roles.includes("owner")) {
      return;
    }
    if (!authority) return;
    const nowIso = this.#now().toISOString();
    const member: WorkspaceMember = {
      id: existing?.id ?? this.#newId("wsm"),
      workspaceId: workspace.id,
      accountId: workspace.ownerUserId,
      roles: ["owner"],
      status: "active",
      createdAt: existing?.createdAt ?? workspace.createdAt ?? nowIso,
      updatedAt: nowIso,
    };
    try {
      const repaired = await this.#store.repairWorkspaceOwnerMember({
        member, expectedMember: existing, expectedWorkspace: workspace,
        expectedWorkspaceManagementAuthority: authority,
      });
      if (!repaired) {
        const current = await this.#store.getWorkspaceMember(workspace.id, workspace.ownerUserId);
        if (current?.status === "active" && current.roles.includes("owner")) return;
        throw new OpenTofuControllerError(
          "failed_precondition", "Workspace owner membership changed during repair.",
          { reason: "workspace_membership_changed" },
        );
      }
    } catch (error) {
      // A bootstrap remains observational after an admission race. Only a
      // distinct future login may capture a new epoch and attempt repair.
      if (error instanceof WorkspaceManagementAdmissionConflictError && expected === undefined) return;
      throw workspaceMutationError(error);
    }
  }
}

function workspaceMutationError(error: unknown): unknown {
  return error instanceof WorkspaceManagementAdmissionConflictError
    ? new OpenTofuControllerError(
      "failed_precondition", "Workspace is not accepting this management operation.",
      { reason: "workspace_management_admission_conflict" },
    )
    : error;
}

function workspaceMatchesCreateRequest(
  workspace: Workspace,
  request: CreateWorkspaceRequest,
): boolean {
  return (
    workspace.handle === request.handle &&
    workspace.displayName === request.displayName &&
    workspace.type === request.type &&
    workspace.ownerUserId === request.ownerUserId
  );
}

function isOwnedPersonalWorkspace(
  workspace: Workspace,
  ownerUserId: string,
): boolean {
  return workspace.type === "personal" && workspace.ownerUserId === ownerUserId;
}

/** Stable, valid fallback shared with the Accounts bootstrap convention. */
function fallbackPersonalWorkspaceHandle(subject: string): string {
  const tail = subject
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "")
    .slice(0, 36);
  return `u-${tail.length > 0 ? tail : "anon"}`.slice(0, 39);
}

function* personalWorkspaceHandleCandidates(
  ownerUserId: string,
  preferredHandle: string,
  freshHandle: () => string,
): Iterable<string> {
  const fallback = fallbackPersonalWorkspaceHandle(ownerUserId);
  const suffix = `-${stableSubjectDigest(ownerUserId)}`;
  const room = Math.max(2, 39 - suffix.length);
  const disambiguated = `${fallback.slice(0, room)}${suffix}`.replace(
    /-+$/,
    "",
  );
  const deterministic = new Set(
    [preferredHandle, fallback, disambiguated].filter((candidate) =>
      WORKSPACE_HANDLE_PATTERN.test(candidate),
    ),
  );
  yield* deterministic;

  // Deterministic presentation candidates are intentionally predictable and
  // can all be occupied by unrelated rows. Only generate this final candidate
  // after those claims fail; the durable owner slot, rather than this random
  // handle, remains the cross-process convergence authority.
  const fresh = freshHandle();
  if (!deterministic.has(fresh)) yield fresh;
}

/** Fresh non-user-derived escape hatch when every presentation handle is busy. */
function freshPersonalWorkspaceHandle(): string {
  return `p-${crypto.randomUUID().replaceAll("-", "")}`.slice(0, 39);
}

/** Small synchronous digest used only to disambiguate sanitized subjects. */
function stableSubjectDigest(subject: string): string {
  let hash = 2166136261;
  for (const character of subject) {
    hash ^= character.codePointAt(0) ?? 0;
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(36).padStart(7, "0").slice(0, 7);
}

function defaultId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

const WORKSPACE_ROLES: readonly WorkspaceRole[] = [
  "owner",
  "admin",
  "member",
  "viewer",
];

function normalizeRoles(
  roles: readonly WorkspaceRole[],
): readonly WorkspaceRole[] {
  if (
    roles.length === 0 ||
    roles.some((role) => !WORKSPACE_ROLES.includes(role))
  ) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "roles must contain one or more of owner, admin, member, viewer",
    );
  }
  return [...new Set(roles)];
}

function isWorkspaceMemberStatus(
  value: string,
): value is WorkspaceMemberStatus {
  return value === "active" || value === "invited" || value === "suspended";
}
