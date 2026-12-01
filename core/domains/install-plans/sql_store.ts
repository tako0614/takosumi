import type { SqlClient } from "../../adapters/storage/sql.ts";
import {
  assertWorkspaceManagementAdmission,
  assertWorkspaceManagementAuthorityInput,
  WorkspaceManagementAdmissionConflictError,
} from "../workspaces/management_admission.ts";
import type { WorkspaceManagementAuthority } from "../workspaces/management_admission.ts";
import { pgWorkspaceManagementForTransaction } from "../workspaces/management_admission_sql.ts";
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
import { PG_GIT_INSTALL_PLAN_MANAGEMENT_BLOCKER_SQL } from "./management_blockers_sql.ts";

const TABLE = "takosumi_git_install_plans";

interface GitInstallPlanRow extends Record<string, unknown> {
  id: string;
  workspace_id: string;
  actor_subject: string;
  idempotency_key_hash: string;
  request_digest: string;
  phase: string;
  generation: number | string;
  record_json: unknown;
  reconcile_lease_token: string | null;
  reconcile_lease_expires_at: string | null;
  created_at: string;
  updated_at: string;
}

/** Postgres/raw-SQL realization. Schema is migration-owned; no DDL runs here. */
export class SqlGitInstallPlanStore implements GitInstallPlanStore {
  readonly durable = true;
  readonly #client: SqlClient;

  constructor(client: SqlClient) {
    this.#client = client;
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
    return await this.#client.transaction(async (transaction) => {
      // An existing exact scope is an observation-only replay/conflict and is
      // intentionally readable while Workspace management is draining.
      const existing = await this.#getByScope(plan, transaction);
      if (existing) return createResult(plan, existing);
      const authority = gitInstallPlanManagementAuthority(plan, expectedWorkspaceManagementAuthority);

      // Workspace is the outer lock for a new dependent row. The persisted
      // active/epoch predicate below keeps the write bound to this Workspace.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        plan.workspaceId,
      );
      // A concurrent writer may have created this scope while the initial
      // observation raced with the Workspace lock. Re-check before applying
      // the mutable admission predicate so that exact retries remain readable
      // even if management stopped in the meantime.
      const afterLock = await this.#getByScope(plan, transaction);
      if (afterLock) return createResult(plan, afterLock);
      assertWorkspaceManagementAdmission(
        management,
        plan.workspaceId,
        authority,
      );
      const inserted = await transaction.query<GitInstallPlanRow>(
        `insert into ${TABLE}
          (id, workspace_id, actor_subject, idempotency_key_hash,
           request_digest, phase, generation, record_json, created_at, updated_at)
         select $1, workspace.id, $2, $3, $4, $5, $6, $7::jsonb, $8, $9
           from takosumi_workspaces as workspace
          where workspace.id = $10
            and workspace.management_state = 'active'
            and workspace.management_epoch = $11
         on conflict (workspace_id, actor_subject, idempotency_key_hash) do nothing
         returning *`,
        [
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
        ],
      );
      if (inserted.rowCount > 0 && inserted.rows[0]) {
        return { status: "created", plan: rowPlan(inserted.rows[0]) };
      }

      // A concurrent writer may have won the scope unique key while this
      // transaction waited for the Workspace lock. Re-read only to classify
      // that existing row; an absent row means the admission predicate lost.
      const after = await this.#getByScope(plan, transaction);
      if (after) return createResult(plan, after);
      throw new WorkspaceManagementAdmissionConflictError(plan.workspaceId);
    });
  }

  async get(id: string): Promise<StoredGitInstallPlan | undefined> {
    return await this.#getById(id);
  }

  async getByScope(scope: GitInstallPlanScope): Promise<StoredGitInstallPlan | undefined> {
    return await this.#getByScope(scope);
  }

  async revisionForPlanRun(capsuleId: string, workspaceId: string, planRunId: string): Promise<StoredGitInstallPlan | undefined> {
    const result = await this.#client.query<GitInstallPlanRow>(
      `select * from ${TABLE}
        where workspace_id = $1
          and record_json ->> 'capsuleId' = $2
          and record_json ->> 'operation' = 'revision'
          and record_json ->> 'planRunId' = $3
        limit 2`,
      [workspaceId, capsuleId, planRunId],
    );
    return result.rows.length === 1 ? rowPlan(result.rows[0]!) : undefined;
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
    // rows only while the Capsule was never applied. `->>` reads JSON null
    // authority as absent, like D1's json_extract.
    const result = await this.#client.query<{
      readonly id: string;
      readonly phase: PreparingGitPlanCoordinator["phase"];
      readonly operation: string | null;
      readonly actor_subject: string;
      readonly updated_at: string;
    }>(
      `select id, phase, record_json ->> 'operation' as operation,
              record_json ->> 'actorSubject' as actor_subject,
              updated_at
         from ${TABLE}
        where workspace_id = $2
          and record_json ->> 'capsuleId' = $1
          and phase not in ('failed', 'reviewable', 'discarded')
          and record_json ->> 'planRunId' is null
          and record_json ->> 'workspaceManagementAuthority' is not null
          and (case when record_json ->> 'operation' = 'revision'
                    then record_json #> '{revision,base,capsuleStateGeneration}' =
                        to_jsonb($4::bigint)
                      and record_json #>> '{revision,base,installConfigId}' = $5
                    else $3::boolean end)
        order by updated_at desc, id desc
        limit 1`,
      [
        capsuleId,
        workspaceId,
        options.includeInstall,
        options.currentStateGeneration,
        options.currentInstallConfigId,
      ],
    );
    const row = result.rows[0];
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
    const result = await this.#client.query<{ readonly present: boolean }>(
      `select exists (
         select 1 from ${TABLE}
          where workspace_id = $1
            and ${PG_GIT_INSTALL_PLAN_MANAGEMENT_BLOCKER_SQL}
       ) as present`,
      [workspaceId],
    );
    if (
      result.rows.length !== 1 ||
      typeof result.rows[0]?.present !== "boolean"
    ) {
      throw new TypeError("Git install-plan blocker predicate result is indeterminate");
    }
    return result.rows[0].present;
  }

  async hasNonterminalPlanSourceReference(workspaceId: string, sourceId: string, expiredBefore: string): Promise<boolean> {
    const result = await this.#client.query<{ readonly present: boolean }>(
      `select exists (
         select 1 from ${TABLE}
          where workspace_id = $1
            and record_json ->> 'sourceId' = $2
            and phase not in ('failed', 'reviewable', 'discarded')
            and (record_json ->> 'expiresAt' is null or record_json ->> 'expiresAt' > $3)
       ) as present`,
      [workspaceId, sourceId, expiredBefore],
    );
    if (result.rows.length !== 1 || typeof result.rows[0]?.present !== "boolean") {
      throw new TypeError("Git install-plan Source reference result is indeterminate");
    }
    return result.rows[0].present;
  }

  async failUnclaimedDuringDrain(
    inputValue: FailUnclaimedGitInstallPlanInput,
  ): Promise<CompleteGitInstallPlanResult> {
    // Validate and detach caller-owned input before the first await. The
    // expected Workspace observation is an authority fence, not a mutable
    // object that a caller may change while this transaction is in flight.
    const input = structuredClone(inputValue);
    assertGitInstallPlanDrainFailureInput(input);
    const expectedManagement = input.expectedWorkspaceManagement;

    return await this.#client.transaction(async (transaction) => {
      // Workspace is the outer lock for every management-fenced dependent
      // write. Even a missing Workspace is observed before classifying an
      // existing Git row, so a stale/foreign row is never treated as absent.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        expectedManagement.workspaceId,
      );
      const observedRow = await this.#getByIdRow(input.id, transaction);
      if (!observedRow) return { status: "not_found" as const };
      const observed = rowPlan(observedRow);

      // A drain settlement only consumes an exact, never-claimed snapshot.
      // Keep malformed/unknown rows fail-closed and classify every valid row
      // that does not satisfy the private command as an unchanged conflict.
      if (
        !pgUnclaimedGitInstallPlanRowMatches(
          observedRow,
          observed,
          input,
        ) ||
        management === undefined ||
        management.managementState !== "draining" ||
        management.managementEpoch !== expectedManagement.managementEpoch
      ) {
        return { status: "conflict" as const, plan: observed };
      }
      const failed = gitInstallPlanForDrainFailure(observed, input);
      if (!failed) return { status: "conflict" as const, plan: observed };

      const originalRecordJson = recordJsonSnapshot(observedRow.record_json);
      const result = await transaction.query<GitInstallPlanRow>(
        `update ${TABLE}
            set phase = $1, record_json = $2::jsonb, updated_at = $3
          where id = $4
            and workspace_id = $5
            and actor_subject = $6
            and idempotency_key_hash = $7
            and request_digest = $8
            and phase = $9
            and generation = $10
            and jsonb_typeof(record_json -> 'generation') = 'number'
            and record_json ->> 'generation' = generation::text
            and record_json = $11::jsonb
            and created_at = $12
            and updated_at = $13
            and reconcile_lease_token is null
            and reconcile_lease_expires_at is null
            and exists (
              select 1 from takosumi_workspaces as workspace
               where workspace.id = ${TABLE}.workspace_id
                 and workspace.id = $14
                 and workspace.management_state = 'draining'
                 and workspace.management_epoch = $15
            )
          returning *`,
        [
          failed.phase,
          JSON.stringify(failed),
          failed.updatedAt,
          input.id,
          observedRow.workspace_id,
          observedRow.actor_subject,
          observedRow.idempotency_key_hash,
          observedRow.request_digest,
          observedRow.phase,
          observedRow.generation,
          originalRecordJson,
          observedRow.created_at,
          observedRow.updated_at,
          expectedManagement.workspaceId,
          expectedManagement.managementEpoch,
        ],
      );
      const row = result.rows[0];
      if (row) {
        return { status: "completed" as const, plan: rowPlan(row) };
      }

      // A lost CAS is observation-only. Never retry the mutation; classify the
      // latest row (or its absence) for the caller instead.
      const latestRow = await this.#getByIdRow(input.id, transaction);
      if (!latestRow) return { status: "not_found" as const };
      return { status: "conflict" as const, plan: rowPlan(latestRow) };
    });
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

    const workspaceId = observed.workspaceId;
    return await this.#client.transaction(async (transaction) => {
      // Capture the Git row's Workspace before taking the shared Workspace
      // lock; never trust a caller-supplied Workspace to choose the lock.
      const management = await pgWorkspaceManagementForTransaction(
        transaction,
        workspaceId,
      );
      const currentRow = await this.#getByIdRow(input.id, transaction);
      if (!currentRow) return { status: "not_found" };
      const current = rowPlan(currentRow);
      if (current.workspaceId !== workspaceId) {
        return { status: "conflict", plan: current };
      }
      if (current.generation !== input.expectedGeneration) {
        return { status: "conflict", plan: current };
      }
      if (
        !isReconcileableGitInstallPlanPhase(current.phase) ||
        currentRow.phase !== current.phase ||
        isTerminalGitInstallPlanPhase(currentRow.phase)
      ) {
        return { status: "conflict", plan: current };
      }
      if (leaseIsBusy(currentRow, input.claimedAt)) {
        return { status: "busy", plan: current };
      }

      const authority = gitInstallPlanManagementAuthority(current, input.expectedWorkspaceManagementAuthority);
      assertWorkspaceManagementAdmission(
        management,
        workspaceId,
        authority,
      );
      const claimed: StoredGitInstallPlan = {
        ...current,
        generation: current.generation + 1,
        updatedAt: input.claimedAt,
      };
      const result = await transaction.query<GitInstallPlanRow>(
        `update ${TABLE}
            set generation = $1, record_json = $2::jsonb,
                reconcile_lease_token = $3, reconcile_lease_expires_at = $4,
                updated_at = $5
          where id = $6 and workspace_id = $7 and generation = $8
            and phase in (
              'syncing_source', 'compiling_install',
              'analyzing_compatibility', 'creating_capsule', 'planning'
            )
            and jsonb_typeof(record_json -> 'phase') = 'string'
            and record_json ->> 'phase' = phase
            and jsonb_typeof(record_json -> 'workspaceId') = 'string'
            and record_json ->> 'workspaceId' = workspace_id
            and jsonb_typeof(record_json -> 'generation') = 'number'
            and record_json ->> 'generation' = generation::text
            and (reconcile_lease_expires_at is null or reconcile_lease_expires_at <= $5)
            and exists (
              select 1 from takosumi_workspaces as workspace
               where workspace.id = ${TABLE}.workspace_id
                 and workspace.management_state = 'active'
                 and workspace.management_epoch = $9
            )
          returning *`,
        [
          claimed.generation,
          JSON.stringify(claimed),
          input.leaseToken,
          input.leaseExpiresAt,
          input.claimedAt,
          input.id,
          workspaceId,
          input.expectedGeneration,
          authority.managementEpoch,
        ],
      );
      const row = result.rows[0];
      if (row) {
        return {
          status: "claimed",
          claim: {
            plan: rowPlan(row),
            leaseToken: input.leaseToken,
            leaseExpiresAt: input.leaseExpiresAt,
          },
        };
      }
      const latestRow = await this.#getByIdRow(input.id, transaction);
      if (!latestRow) return { status: "not_found" };
      const latest = rowPlan(latestRow);
      if (latest.workspaceId !== workspaceId) {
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
      throw new WorkspaceManagementAdmissionConflictError(workspaceId);
    });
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
    const result = await this.#client.query<GitInstallPlanRow>(
      `update ${TABLE}
          set phase = $1, record_json = $2::jsonb, updated_at = $3,
              reconcile_lease_token = null, reconcile_lease_expires_at = null
        where id = $4 and generation = $5 and reconcile_lease_token = $6
        returning *`,
      [
        input.plan.phase,
        JSON.stringify(input.plan),
        input.plan.updatedAt,
        input.id,
        input.expectedGeneration,
        input.leaseToken,
      ],
    );
    if (result.rows[0]) {
      return { status: "completed", plan: rowPlan(result.rows[0]) };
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
      row: GitInstallPlanRow,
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
    const workspaceId = observed.workspaceId;
    const next = input.plan;
    return await this.#client.transaction(async (transaction) => {
      const authority = input.expectedWorkspaceManagementAuthority === undefined
        ? undefined
        : gitInstallPlanManagementAuthority(
            observed,
            input.expectedWorkspaceManagementAuthority,
          );
      // Workspace is the outer lock for an admission-fenced transition, as
      // for a reconcile claim. A terminal transition needs no admission.
      const management = authority === undefined
        ? undefined
        : await pgWorkspaceManagementForTransaction(transaction, workspaceId);
      const currentRow = await this.#getByIdRow(input.id, transaction);
      if (!currentRow) return { status: "not_found" as const };
      const current = rowPlan(currentRow);
      const currentRefusal = classify(currentRow, current);
      if (currentRefusal) return currentRefusal;
      if (
        recordJsonSnapshot(currentRow.record_json) !==
          recordJsonSnapshot(observedRow.record_json)
      ) {
        return { status: "conflict" as const, plan: current };
      }
      if (authority !== undefined) {
        assertWorkspaceManagementAdmission(management, workspaceId, authority);
      }
      const result = await transaction.query<GitInstallPlanRow>(
        `update ${TABLE}
            set phase = $1, generation = $2, record_json = $3::jsonb,
                updated_at = $4, reconcile_lease_token = $5,
                reconcile_lease_expires_at = $6
          where id = $7 and workspace_id = $8 and generation = $9
            and phase = $10
            and record_json = $11::jsonb
            and (reconcile_lease_expires_at is null or reconcile_lease_expires_at <= $12)
            ${authority === undefined ? "" : `and exists (
              select 1 from takosumi_workspaces as workspace
               where workspace.id = ${TABLE}.workspace_id
                 and workspace.management_state = 'active'
                 and workspace.management_epoch = $13
            )`}
          returning *`,
        [
          next.phase,
          next.generation,
          JSON.stringify(next),
          next.updatedAt,
          input.lease?.token ?? null,
          input.lease?.expiresAt ?? null,
          input.id,
          workspaceId,
          input.expectedGeneration,
          input.expectedPhase,
          recordJsonSnapshot(currentRow.record_json),
          input.at,
          ...(authority === undefined ? [] : [authority.managementEpoch]),
        ],
      );
      const row = result.rows[0];
      if (row) return { status: "updated" as const, plan: rowPlan(row) };
      const latestRow = await this.#getByIdRow(input.id, transaction);
      if (!latestRow) return { status: "not_found" as const };
      const latest = rowPlan(latestRow);
      return classify(latestRow, latest) ??
        { status: "conflict" as const, plan: latest };
    });
  }

  async listOpenAttempts(
    input: ListOpenGitInstallAttemptsInput,
  ): Promise<readonly StoredGitInstallPlan[]> {
    assertListOpenGitInstallAttemptsScope(input);
    const limit = Math.max(1, Math.min(200, Math.trunc(input.limit)));
    const params: (string | number)[] = [];
    const scope: string[] = [];
    if (input.workspaceId !== undefined) {
      params.push(input.workspaceId);
      scope.push(`workspace_id = $${params.length}`);
    }
    if (input.actorSubject !== undefined) {
      params.push(input.actorSubject);
      scope.push(`actor_subject = $${params.length}`);
    }
    params.push(limit);
    const result = await this.#client.query<GitInstallPlanRow>(
      `select * from ${TABLE}
        where ${scope.join(" and ")}
          and phase not in ('failed', 'discarded')
          and coalesce(record_json ->> 'operation', 'install') = 'install'
          and (
            (
              record_json ->> 'mode' = 'attempt'
              and (
                phase <> 'reviewable'
                or exists (
                  select 1 from takosumi_capsules as capsule
                   where capsule.id = ${TABLE}.record_json ->> 'capsuleId'
                     and capsule.status <> 'destroyed'
                     and capsule.current_state_version_id is null
                     and coalesce(capsule.installation_json ->> 'currentStateGeneration', '0') = '0'
                )
              )
            )
            or (
              record_json ->> 'mode' is distinct from 'attempt'
              and phase in ('syncing_source', 'compiling_install',
                'analyzing_compatibility', 'creating_capsule')
              and record_json ->> 'capsuleId' is null
            )
          )
        order by updated_at desc, id asc
        limit $${params.length}`,
      params,
    );
    return result.rows.map(rowPlan);
  }

  async #getByScope(
    plan: Pick<
      StoredGitInstallPlan,
      "workspaceId" | "actorSubject" | "idempotencyKeyHash"
    >,
    client: SqlClient = this.#client,
  ): Promise<StoredGitInstallPlan | undefined> {
    const result = await client.query<GitInstallPlanRow>(
      `select * from ${TABLE}
        where workspace_id = $1 and actor_subject = $2
        and idempotency_key_hash = $3`,
      [plan.workspaceId, plan.actorSubject, plan.idempotencyKeyHash],
    );
    return result.rows[0] ? rowPlan(result.rows[0]) : undefined;
  }

  async #getById(
    id: string,
    client: SqlClient = this.#client,
  ): Promise<StoredGitInstallPlan | undefined> {
    const row = await this.#getByIdRow(id, client);
    return row ? rowPlan(row) : undefined;
  }

  async #getByIdRow(
    id: string,
    client: SqlClient = this.#client,
  ): Promise<GitInstallPlanRow | undefined> {
    const result = await client.query<GitInstallPlanRow>(
      `select * from ${TABLE} where id = $1`,
      [id],
    );
    return result.rows[0];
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
  row: Pick<GitInstallPlanRow, "reconcile_lease_expires_at">,
  claimedAt: string,
): boolean {
  return row.reconcile_lease_expires_at !== null &&
    row.reconcile_lease_expires_at > claimedAt;
}

function pgUnclaimedGitInstallPlanRowMatches(
  row: GitInstallPlanRow,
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
    pgPhysicalGenerationIsZero(row.generation) &&
    plan.generation === 0 &&
    row.created_at === plan.createdAt &&
    row.updated_at === plan.updatedAt &&
    row.reconcile_lease_token === null &&
    row.reconcile_lease_expires_at === null;
}

function pgPhysicalGenerationIsZero(value: number | string): boolean {
  return value === 0 || value === "0";
}

function recordJsonSnapshot(value: unknown): string {
  if (typeof value === "string") return value;
  const serialized = JSON.stringify(value);
  if (typeof serialized !== "string") {
    throw new TypeError("invalid Git install plan record_json");
  }
  return serialized;
}

function rowPlan(row: GitInstallPlanRow): StoredGitInstallPlan {
  const raw =
    typeof row.record_json === "string"
      ? JSON.parse(row.record_json)
      : row.record_json;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new TypeError("invalid Git install plan record_json");
  }
  const plan = raw as StoredGitInstallPlan;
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
