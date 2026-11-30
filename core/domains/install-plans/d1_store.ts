import {
  assertCompletionGeneration,
  assertGitInstallPlanDrainFailureInput,
  assertImmutableScope,
  assertListOpenGitInstallAttemptsScope,
  assertTransitionGitInstallPlanInput,
  gitInstallPlanForDrainFailure,
  gitInstallPlanManagementAuthority,
  type ClaimGitInstallPlanResult,
  type CompleteGitInstallPlanResult,
  type CreateGitInstallPlanResult,
  type FailUnclaimedGitInstallPlanInput,
  type GitInstallPlanScope,
  type GitInstallPlanStore,
  type ListOpenGitInstallAttemptsInput,
  type PreparingGitPlanCoordinator,
  type StoredGitInstallPlan,
  type TransitionGitInstallPlanInput,
  type TransitionGitInstallPlanResult,
  isReconcileableGitInstallPlanPhase,
  isTerminalGitInstallPlanPhase,
} from "./store.ts";
import {
  assertWorkspaceManagementAuthorityInput,
  WorkspaceManagementAdmissionConflictError,
} from "../workspaces/management_admission.ts";
import type { WorkspaceManagementAuthority } from "../workspaces/management_admission.ts";
import { SQLITE_GIT_INSTALL_PLAN_MANAGEMENT_BLOCKER_SQL } from "./management_blockers_sql.ts";

interface D1Result<T> {
  readonly results?: readonly T[];
  readonly meta?: { readonly changes?: number };
}

interface D1Statement {
  bind(...values: unknown[]): D1Statement;
  first<T>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<D1Result<T>>;
  run<T = Record<string, unknown>>(): Promise<D1Result<T>>;
}

export interface GitInstallPlanD1Database {
  prepare(query: string): D1Statement;
}

interface GitInstallPlanD1Row {
  readonly id: string;
  readonly workspace_id: string;
  readonly actor_subject: string;
  readonly idempotency_key_hash: string;
  readonly request_digest: string;
  readonly phase: string;
  readonly generation: number | string;
  readonly record_json: string;
  readonly reconcile_lease_token: string | null;
  readonly reconcile_lease_expires_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

/** D1/raw-SQL realization. The migration catalog owns all DDL. */
export class D1GitInstallPlanStore implements GitInstallPlanStore {
  readonly durable = true;
  readonly #db: GitInstallPlanD1Database;

  constructor(db: GitInstallPlanD1Database) {
    this.#db = db;
  }

  async create(
    plan: StoredGitInstallPlan,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<CreateGitInstallPlanResult> {
    if (plan.workspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(plan.workspaceManagementAuthority, plan.workspaceId);
    }
    if (expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        plan.workspaceId,
      );
    }
    const observed = await this.#getByScope(plan);
    if (observed) return createResult(plan, observed);
    const authority = gitInstallPlanManagementAuthority(plan, expectedWorkspaceManagementAuthority);
    const result = await this.#db
      .prepare(
        `insert into git_install_plans
          (id, workspace_id, actor_subject, idempotency_key_hash,
           request_digest, phase, generation, record_json, created_at, updated_at)
         select ?, workspace.id, ?, ?, ?, ?, ?, ?, ?, ?
           from workspaces as workspace
          where workspace.id = ?
            and workspace.management_state = 'active'
            and workspace.management_epoch = ?
         on conflict (workspace_id, actor_subject, idempotency_key_hash) do nothing`,
      )
      .bind(
        plan.id,
        plan.actorSubject,
        plan.idempotencyKeyHash,
        plan.requestDigest,
        plan.phase,
        plan.generation,
        JSON.stringify(plan),
        plan.createdAt,
        plan.updatedAt,
        plan.workspaceId,
        authority.managementEpoch,
      )
      .run();
    if ((result.meta?.changes ?? 0) > 0) {
      const inserted = await this.get(plan.id);
      if (!inserted) throw new Error("Git install plan insert was not readable");
      return { status: "created", plan: inserted };
    }
    // A no-op can be either an existing scope (which is still observable
    // while draining) or a failed Workspace admission. Read back the scope
    // to distinguish those outcomes without an unconditional write.
    const existing = await this.#getByScope(plan);
    if (existing) return createResult(plan, existing);
    throw new WorkspaceManagementAdmissionConflictError(plan.workspaceId);
  }

  async get(id: string): Promise<StoredGitInstallPlan | undefined> {
    const row = await this.#getByIdRow(id);
    return row ? rowPlan(row) : undefined;
  }

  async getByScope(scope: GitInstallPlanScope): Promise<StoredGitInstallPlan | undefined> {
    return await this.#getByScope(scope);
  }

  async revisionForPlanRun(capsuleId: string, workspaceId: string, planRunId: string): Promise<StoredGitInstallPlan | undefined> {
    const result = await this.#db.prepare(
      `select * from git_install_plans
        where workspace_id = ?
          and json_extract(record_json, '$.capsuleId') = ?
          and json_extract(record_json, '$.operation') = 'revision'
          and json_extract(record_json, '$.planRunId') = ?
        limit 2`,
    ).bind(workspaceId, capsuleId, planRunId).all<GitInstallPlanD1Row>();
    if (!Array.isArray(result.results)) throw new TypeError("Git revision lookup did not return rows");
    return result.results.length === 1 ? rowPlan(result.results[0]!) : undefined;
  }

  async preparingCoordinatorForCapsule(
    capsuleId: string,
    workspaceId: string,
    options: {
      readonly includeInstall: boolean;
      readonly currentStateGeneration: number;
      readonly currentInstallConfigId: string;
    },
  ): Promise<PreparingGitPlanCoordinator | undefined> {
    // A row counts until it creates its Plan Run; a revision row only while
    // its base is the current state generation and InstallConfig; install
    // rows only while the Capsule was never applied.
    const row = await this.#db
      .prepare(
        `select id, phase, json_extract(record_json, '$.operation') as operation,
                json_extract(record_json, '$.actorSubject') as actor_subject,
                updated_at
           from git_install_plans
          where workspace_id = ?
            and json_extract(record_json, '$.capsuleId') = ?
            and phase not in ('failed', 'reviewable', 'discarded')
            and json_extract(record_json, '$.planRunId') is null
            and json_extract(record_json, '$.workspaceManagementAuthority') is not null
            and (case when json_extract(record_json, '$.operation') = 'revision'
                      then json_type(record_json, '$.revision.base.capsuleStateGeneration') = 'integer'
                        and json_extract(record_json, '$.revision.base.capsuleStateGeneration') = ?
                        and json_extract(record_json, '$.revision.base.installConfigId') = ?
                      else ? = 1 end)
          order by updated_at desc, id desc
          limit 1`,
      )
      .bind(
        workspaceId,
        capsuleId,
        options.currentStateGeneration,
        options.currentInstallConfigId,
        options.includeInstall ? 1 : 0,
      )
      .first<{
        readonly id: string;
        readonly phase: PreparingGitPlanCoordinator["phase"];
        readonly operation: string | null;
        readonly actor_subject: string;
        readonly updated_at: string;
      }>();
    return row
      ? {
          id: row.id,
          operation: row.operation === "revision" ? "revision" : "install",
          phase: row.phase,
          actorSubject: row.actor_subject,
          updatedAt: row.updated_at,
        }
      : undefined;
  }

  async hasWorkspaceManagementBlockers(workspaceId: string): Promise<boolean> {
    const result = await this.#db
      .prepare(
        `select exists (
           select 1 from git_install_plans
            where workspace_id = ?
              and ${SQLITE_GIT_INSTALL_PLAN_MANAGEMENT_BLOCKER_SQL}
         ) as present`,
      )
      .bind(workspaceId)
      .first<{ readonly present: number }>();
    if (
      result === null ||
      typeof result !== "object" ||
      (result.present !== 0 && result.present !== 1)
    ) {
      throw new TypeError("Git install-plan blocker predicate result is indeterminate");
    }
    return result.present === 1;
  }

  async hasNonterminalPlanSourceReference(workspaceId: string, sourceId: string, expiredBefore: string): Promise<boolean> {
    const result = await this.#db
      .prepare(
        `select exists (
           select 1 from git_install_plans
            where workspace_id = ?
              and json_valid(record_json) = 1
              and json_extract(record_json, '$.sourceId') = ?
              and phase not in ('failed', 'reviewable', 'discarded')
              and (json_extract(record_json, '$.expiresAt') is null or json_extract(record_json, '$.expiresAt') > ?)
         ) as present`,
      )
      .bind(workspaceId, sourceId, expiredBefore)
      .first<{ readonly present: number }>();
    if (result === null || (result.present !== 0 && result.present !== 1)) {
      throw new TypeError("Git install-plan Source reference result is indeterminate");
    }
    return result.present === 1;
  }

  async failUnclaimedDuringDrain(
    inputValue: FailUnclaimedGitInstallPlanInput,
  ): Promise<CompleteGitInstallPlanResult> {
    // Validate and detach caller-owned input before the first await. The
    // expected Workspace observation is an authority fence, not a mutable
    // object that a caller may change while this statement is in flight.
    const input = structuredClone(inputValue);
    assertGitInstallPlanDrainFailureInput(input);
    const expectedManagement = input.expectedWorkspaceManagement;

    const observedRow = await this.#getByIdRow(input.id);
    if (!observedRow) return { status: "not_found" };
    const observed = rowPlan(observedRow);

    // A drain settlement only consumes an exact, never-claimed snapshot.
    // Keep malformed/unknown rows fail-closed and classify every valid row
    // that does not satisfy the private command as an unchanged conflict.
    if (!d1UnclaimedGitInstallPlanRowMatches(observedRow, observed, input)) {
      return { status: "conflict", plan: observed };
    }
    const failed = gitInstallPlanForDrainFailure(observed, input);
    if (!failed) return { status: "conflict", plan: observed };

    const claimedRow = await this.#db
      .prepare(
        `update git_install_plans
            set phase = ?, record_json = ?, updated_at = ?
          where id = ?
            and workspace_id = ?
            and actor_subject = ?
            and idempotency_key_hash = ?
            and request_digest = ?
            and phase = ?
            and typeof(generation) = 'integer'
            and generation = 0
            and json_valid(record_json) = 1
            and json_type(record_json, '$.generation') = 'integer'
            and json_extract(record_json, '$.generation') = 0
            and record_json = ?
            and created_at = ?
            and updated_at = ?
            and reconcile_lease_token is null
            and reconcile_lease_expires_at is null
            and exists (
              select 1 from workspaces as workspace
               where workspace.id = git_install_plans.workspace_id
                 and workspace.id = ?
                 and workspace.management_state = 'draining'
                 and workspace.management_epoch = ?
            )
          returning *`,
      )
      .bind(
        failed.phase,
        JSON.stringify(failed),
        failed.updatedAt,
        observedRow.id,
        observedRow.workspace_id,
        observedRow.actor_subject,
        observedRow.idempotency_key_hash,
        observedRow.request_digest,
        observedRow.phase,
        observedRow.record_json,
        observedRow.created_at,
        observedRow.updated_at,
        expectedManagement.workspaceId,
        expectedManagement.managementEpoch,
      )
      .first<GitInstallPlanD1Row>();
    if (claimedRow) {
      return { status: "completed", plan: rowPlan(claimedRow) };
    }

    // A lost CAS is observation-only. Never retry the mutation; classify the
    // latest row (or its absence) for the caller instead.
    const latestRow = await this.#getByIdRow(input.id);
    if (!latestRow) return { status: "not_found" };
    return { status: "conflict", plan: rowPlan(latestRow) };
  }

  async claimReconcile(input: {
    readonly id: string;
    readonly expectedGeneration: number;
    readonly leaseToken: string;
    readonly claimedAt: string;
    readonly leaseExpiresAt: string;
    readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  }): Promise<ClaimGitInstallPlanResult> {
    const observedRow = await this.#getByIdRow(input.id);
    if (!observedRow) return { status: "not_found" };
    const observed = rowPlan(observedRow);
    if (input.expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        input.expectedWorkspaceManagementAuthority,
        observed.workspaceId,
      );
    }
    if (observed.generation !== input.expectedGeneration) {
      return { status: "conflict", plan: observed };
    }
    if (
      !isReconcileableGitInstallPlanPhase(observed.phase) ||
      observedRow.phase !== observed.phase ||
      isTerminalGitInstallPlanPhase(observedRow.phase)
    ) {
      return { status: "conflict", plan: observed };
    }
    if (leaseIsBusy(observedRow, input.claimedAt)) {
      return { status: "busy", plan: observed };
    }
    const claimedGeneration = observed.generation + 1;
    const authority = gitInstallPlanManagementAuthority(observed, input.expectedWorkspaceManagementAuthority);
    // D1 binds JS numbers as SQL reals. Normalize new JSON writes, while
    // admitting legacy 1.0 only when it equals the physical integer exactly.
    const claimedRow = await this.#db
      .prepare(
        `update git_install_plans
            set generation = cast(? as integer),
                record_json = json_set(record_json, '$.generation', cast(? as integer), '$.updatedAt', ?),
                reconcile_lease_token = ?,
                reconcile_lease_expires_at = ?, updated_at = ?
          where id = ? and workspace_id = ? and generation = ?
            and (reconcile_lease_expires_at is null or reconcile_lease_expires_at <= ?)
            and phase in (
              'syncing_source', 'compiling_install',
              'analyzing_compatibility', 'creating_capsule', 'planning'
            )
            and json_valid(record_json) = 1
            and json_type(record_json, '$.phase') = 'text'
            and json_extract(record_json, '$.phase') = phase
            and json_type(record_json, '$.workspaceId') = 'text'
            and json_extract(record_json, '$.workspaceId') = workspace_id
            and typeof(generation) = 'integer'
            and json_type(record_json, '$.generation') in ('integer', 'real')
            and json_extract(record_json, '$.generation') = generation
            and exists (
              select 1 from workspaces as workspace
               where workspace.id = git_install_plans.workspace_id
                 and workspace.management_state = 'active'
                 and workspace.management_epoch = ?
            )
          returning *`,
      )
      .bind(
        claimedGeneration,
        claimedGeneration,
        input.claimedAt,
        input.leaseToken,
        input.leaseExpiresAt,
        input.claimedAt,
        input.id,
        observed.workspaceId,
        input.expectedGeneration,
        input.claimedAt,
        authority.managementEpoch,
      )
      .first<GitInstallPlanD1Row>();
    if (claimedRow) {
      return {
        status: "claimed",
        claim: {
          plan: rowPlan(claimedRow),
          leaseToken: input.leaseToken,
          leaseExpiresAt: input.leaseExpiresAt,
        },
      };
    }
    const latestRow = await this.#getByIdRow(input.id);
    if (!latestRow) return { status: "not_found" };
    const latest = rowPlan(latestRow);
    if (latest.workspaceId !== observed.workspaceId) {
      return { status: "conflict", plan: latest };
    }
    if (latest.generation !== input.expectedGeneration) {
      return { status: "conflict", plan: latest };
    }
    if (
      !isReconcileableGitInstallPlanPhase(latest.phase) ||
      latestRow.phase !== latest.phase ||
      isTerminalGitInstallPlanPhase(latestRow.phase)
    ) {
      return { status: "conflict", plan: latest };
    }
    if (leaseIsBusy(latestRow, input.claimedAt)) {
      return { status: "busy", plan: latest };
    }
    throw new WorkspaceManagementAdmissionConflictError(observed.workspaceId);
  }

  async completeReconcile(input: {
    readonly id: string;
    readonly expectedGeneration: number;
    readonly leaseToken: string;
    readonly plan: StoredGitInstallPlan;
  }): Promise<CompleteGitInstallPlanResult> {
    const current = await this.get(input.id);
    if (!current) return { status: "not_found" };
    assertCompletionGeneration(input.expectedGeneration, input.plan);
    assertImmutableScope(current, input.plan);
    const result = await this.#db
      .prepare(
        `update git_install_plans
            set phase = ?, record_json = ?, updated_at = ?,
                reconcile_lease_token = null, reconcile_lease_expires_at = null
          where id = ? and generation = ? and reconcile_lease_token = ?`,
      )
      .bind(
        input.plan.phase,
        JSON.stringify(input.plan),
        input.plan.updatedAt,
        input.id,
        input.expectedGeneration,
        input.leaseToken,
      )
      .run();
    if ((result.meta?.changes ?? 0) > 0) {
      return { status: "completed", plan: input.plan };
    }
    const latest = await this.get(input.id);
    return latest
      ? { status: "conflict", plan: latest }
      : { status: "not_found" };
  }

  async transitionUnleased(
    inputValue: TransitionGitInstallPlanInput,
  ): Promise<TransitionGitInstallPlanResult> {
    const input = structuredClone(inputValue);
    const observedRow = await this.#getByIdRow(input.id);
    if (!observedRow) return { status: "not_found" };
    const observed = rowPlan(observedRow);
    assertTransitionGitInstallPlanInput(observed, input);
    const classify = (
      row: GitInstallPlanD1Row,
      plan: StoredGitInstallPlan,
    ): TransitionGitInstallPlanResult | undefined => {
      if (
        plan.generation !== input.expectedGeneration ||
        plan.phase !== input.expectedPhase ||
        row.phase !== plan.phase
      ) {
        return { status: "conflict", plan };
      }
      if (leaseIsBusy(row, input.at)) return { status: "busy", plan };
      return undefined;
    };
    const refused = classify(observedRow, observed);
    if (refused) return refused;
    const authority = input.expectedWorkspaceManagementAuthority === undefined
      ? undefined
      : gitInstallPlanManagementAuthority(
          observed,
          input.expectedWorkspaceManagementAuthority,
        );
    const next = input.plan;
    // The exact observed row is the CAS fence. The optional admission
    // predicate shares the statement so an answer can never start new work
    // under a stopped or replaced management epoch.
    const updatedRow = await this.#db
      .prepare(
        `update git_install_plans
            set phase = ?, generation = cast(? as integer), record_json = ?,
                updated_at = ?, reconcile_lease_token = ?,
                reconcile_lease_expires_at = ?
          where id = ? and workspace_id = ? and generation = ? and phase = ?
            and record_json = ?
            and (reconcile_lease_expires_at is null or reconcile_lease_expires_at <= ?)
            ${authority === undefined ? "" : `and exists (
              select 1 from workspaces as workspace
               where workspace.id = git_install_plans.workspace_id
                 and workspace.management_state = 'active'
                 and workspace.management_epoch = ?
            )`}
          returning *`,
      )
      .bind(
        next.phase,
        next.generation,
        JSON.stringify(next),
        next.updatedAt,
        input.lease?.token ?? null,
        input.lease?.expiresAt ?? null,
        observedRow.id,
        observedRow.workspace_id,
        input.expectedGeneration,
        input.expectedPhase,
        observedRow.record_json,
        input.at,
        ...(authority === undefined ? [] : [authority.managementEpoch]),
      )
      .first<GitInstallPlanD1Row>();
    if (updatedRow) return { status: "updated", plan: rowPlan(updatedRow) };
    const latestRow = await this.#getByIdRow(input.id);
    if (!latestRow) return { status: "not_found" };
    const latest = rowPlan(latestRow);
    const latestRefusal = classify(latestRow, latest);
    if (latestRefusal) return latestRefusal;
    if (latestRow.record_json !== observedRow.record_json) {
      return { status: "conflict", plan: latest };
    }
    if (authority !== undefined) {
      throw new WorkspaceManagementAdmissionConflictError(observed.workspaceId);
    }
    return { status: "conflict", plan: latest };
  }

  async listOpenAttempts(
    input: ListOpenGitInstallAttemptsInput,
  ): Promise<readonly StoredGitInstallPlan[]> {
    assertListOpenGitInstallAttemptsScope(input);
    const limit = Math.max(1, Math.min(200, Math.trunc(input.limit)));
    const scope = [
      ...(input.workspaceId === undefined ? [] : ["workspace_id = ?"]),
      ...(input.actorSubject === undefined ? [] : ["actor_subject = ?"]),
    ];
    const result = await this.#db
      .prepare(
        `select * from git_install_plans
          where ${scope.join(" and ")}
            and phase not in ('failed', 'discarded')
            and json_valid(record_json) = 1
            and coalesce(json_extract(record_json, '$.operation'), 'install') = 'install'
            and (
              (
                json_extract(record_json, '$.mode') = 'attempt'
                and (
                  phase <> 'reviewable'
                  or exists (
                    select 1 from capsules as capsule
                     where capsule.id = json_extract(git_install_plans.record_json, '$.capsuleId')
                       and capsule.status <> 'destroyed'
                       and capsule.current_state_generation = 0
                       and capsule.current_state_version_id is null
                  )
                )
              )
              or (
                json_extract(record_json, '$.mode') is not 'attempt'
                and phase in ('syncing_source', 'compiling_install',
                  'analyzing_compatibility', 'creating_capsule')
                and json_extract(record_json, '$.capsuleId') is null
              )
            )
          order by updated_at desc, id asc
          limit ?`,
      )
      .bind(
        ...(input.workspaceId === undefined ? [] : [input.workspaceId]),
        ...(input.actorSubject === undefined ? [] : [input.actorSubject]),
        limit,
      )
      .all<GitInstallPlanD1Row>();
    return (result.results ?? []).map(rowPlan);
  }

  async #getByScope(
    plan: Pick<
      StoredGitInstallPlan,
      "workspaceId" | "actorSubject" | "idempotencyKeyHash"
    >,
  ): Promise<StoredGitInstallPlan | undefined> {
    const row = await this.#db
      .prepare(
        `select * from git_install_plans
          where workspace_id = ? and actor_subject = ? and idempotency_key_hash = ?`,
      )
      .bind(plan.workspaceId, plan.actorSubject, plan.idempotencyKeyHash)
      .first<GitInstallPlanD1Row>();
    return row ? rowPlan(row) : undefined;
  }

  async #getByIdRow(id: string): Promise<GitInstallPlanD1Row | undefined> {
    const row = await this.#db
      .prepare("select * from git_install_plans where id = ?")
      .bind(id)
      .first<GitInstallPlanD1Row>();
    return row ?? undefined;
  }
}

function createResult(
  plan: StoredGitInstallPlan,
  existing: StoredGitInstallPlan,
): CreateGitInstallPlanResult {
  return {
    status:
      existing.requestDigest === plan.requestDigest ? "replayed" : "conflict",
    plan: existing,
  };
}

function leaseIsBusy(
  row: Pick<GitInstallPlanD1Row, "reconcile_lease_expires_at">,
  claimedAt: string,
): boolean {
  return row.reconcile_lease_expires_at !== null &&
    row.reconcile_lease_expires_at > claimedAt;
}

function d1UnclaimedGitInstallPlanRowMatches(
  row: GitInstallPlanD1Row,
  plan: StoredGitInstallPlan,
  input: FailUnclaimedGitInstallPlanInput,
): boolean {
  const workspaceId = input.expectedWorkspaceManagement.workspaceId;
  return row.id === input.id &&
    row.id === plan.id &&
    row.workspace_id === workspaceId &&
    row.workspace_id === plan.workspaceId &&
    row.actor_subject === plan.actorSubject &&
    row.idempotency_key_hash === plan.idempotencyKeyHash &&
    row.request_digest === plan.requestDigest &&
    row.phase === plan.phase &&
    d1PhysicalGenerationIsZero(row.generation) &&
    plan.generation === 0 &&
    row.created_at === plan.createdAt &&
    row.updated_at === plan.updatedAt &&
    row.reconcile_lease_token === null &&
    row.reconcile_lease_expires_at === null;
}

function d1PhysicalGenerationIsZero(value: number | string): boolean {
  return typeof value === "number" && Number.isInteger(value) && value === 0;
}

function rowPlan(row: GitInstallPlanD1Row): StoredGitInstallPlan {
  const plan = JSON.parse(row.record_json) as StoredGitInstallPlan;
  const generation = Number(row.generation);
  if (
    !Number.isSafeInteger(generation) ||
    plan.id !== row.id ||
    plan.workspaceId !== row.workspace_id ||
    plan.actorSubject !== row.actor_subject ||
    plan.idempotencyKeyHash !== row.idempotency_key_hash ||
    plan.requestDigest !== row.request_digest ||
    plan.generation !== generation
  ) {
    throw new TypeError("invalid Git install plan row identity");
  }
  return structuredClone(plan);
}
