import type {
  GitInstallPlan,
  GitInstallPlanInitialConfiguration,
  GitInstallPlanModuleCandidate,
  GitInstallPlanPhase,
  GitInstallPlanProviderBindingRequest,
  GitInstallPlanVariablePresentation,
} from "takosumi-contract";
import type { JsonValue } from "takosumi-contract";
import type { CapsuleResourceSummary } from "takosumi-contract/capsules";
import type { CapsuleRequiredInterface } from "takosumi-contract/interfaces";
import {
  assertWorkspaceFreezeExpectation,
  assertWorkspaceManagementAuthorityInput,
  WorkspaceManagementAdmissionConflictError,
} from "../workspaces/management_admission.ts";
import type {
  FreezeWorkspaceManagementExpectation,
  WorkspaceManagementAdmissionValidator,
  WorkspaceManagementAuthority,
} from "../workspaces/management_admission.ts";

export const GIT_INSTALL_PLAN_RECONCILE_LEASE_MS = 30_000;

/** Idle lifetime of an install attempt before lazy expiry on read. */
export const GIT_INSTALL_ATTEMPT_IDLE_TTL_MS = 24 * 60 * 60 * 1000;

/** Upper bound for one actor's open-attempt listing. */
export const GIT_INSTALL_ATTEMPT_LIST_LIMIT = 20;

/** Value-free provider-credential policy axes used to offer connections. */
export interface GitInstallAttemptProviderPolicy {
  readonly allowedConnectionIds?: readonly string[];
  readonly forbiddenConnectionIds?: readonly string[];
  readonly allowedConnectionScopes?: readonly string[];
  readonly allowedCredentialRecipes?: readonly {
    readonly id: string;
    readonly authMode: string;
  }[];
  readonly requiredCredentialCapabilities?: readonly string[];
}

/** One provider identity that needs run-scoped credential material. */
export interface GitInstallAttemptRequirement {
  readonly provider: string;
  readonly moduleLocalName: string;
  readonly childAlias?: string;
  /** Exact analyzed release when host-delivered runtime bindings are needed. */
  readonly runtimeInputProviderVersion?: string;
}

/**
 * Private, value-free facts captured from immutable evidence when an attempt
 * pauses. Live data (connections, app names) is read again on every
 * projection; no variable value is ever captured here.
 */
export interface GitInstallAttemptFacts {
  readonly modules?: readonly GitInstallPlanModuleCandidate[];
  readonly inputs?: {
    readonly modulePath: string;
    readonly resources: readonly CapsuleResourceSummary[];
    readonly requirements: readonly GitInstallAttemptRequirement[];
    readonly variables: readonly GitInstallPlanVariablePresentation[];
    readonly requiredInterfaces?: readonly CapsuleRequiredInterface[];
    /** Candidate sets observed when this sheet was opened; reads never change them. */
    readonly autoInterfaceCandidates?: readonly {
      readonly requirementKey: string;
      readonly candidateIds: readonly string[];
    }[];
    /** Name only; captured for the accepted repository OIDC endpoint input. */
    readonly repositoryAccountsOidcPublicUrlVariable?: string;
    readonly providerPolicy?: GitInstallAttemptProviderPolicy;
  };
}

export interface StoredGitInstallPlan extends GitInstallPlan {
  /** Exact actor boundary used for idempotency; not projected separately. */
  readonly actorSubject: string;
  /**
   * Private: the operator-designated delegate app (Takos) whose own token
   * created this plan for its user (TASK-0118 P9.1-b). Copied to the Capsule.
   */
  readonly delegateCapsuleId?: string;
  /** SHA-256 digest of the caller's Idempotency-Key; raw key is never stored. */
  readonly idempotencyKeyHash: string;
  /** Original management admission; absent only on retained legacy rows. */
  readonly workspaceManagementAuthority?: WorkspaceManagementAuthority;
  /** Private Capsule execution-authority fence for revision coordination. */
  readonly capsuleExecutionAuthorityEpoch?: number;
  /**
   * Legacy private reviewed values. Records written before transient inputs
   * may still carry them; new records never do, and every terminal transition
   * scrubs them.
   */
  readonly initialVariables?: Readonly<Record<string, JsonValue>>;
  /**
   * Names (never values) of variables supplied in the request that started
   * atomic initial creation. While set, a reconcile without those values must
   * adopt an already committed Capsule or pause for resubmission instead of
   * creating authority without them.
   */
  readonly transientVariableNames?: readonly string[];
  /**
   * Set when a confirming request started atomic initial creation, with or
   * without variables. From then on a Capsule may exist: the attempt adopts
   * it by its deterministic id before any create, never expires, and accepts
   * only a resubmission until a definitive pre-commit failure proves no
   * Capsule was created.
   */
  readonly creationAttempted?: true;
  /** Set only when this attempt itself turned on polling for its Source. */
  readonly sourcePollingEnabledByAttempt?: true;
  /** Automatic bindings frozen at confirmation. Absent on older attempts. */
  readonly autoSelectedProviderBindings?: readonly GitInstallPlanProviderBindingRequest[];
  /** Implicit choices frozen at confirmation, including `later` with no provider. */
  readonly autoSelectedInterfaceKeys?: readonly string[];
  /** Private attempt facts; projected only through `userAction`. */
  readonly attemptFacts?: GitInstallAttemptFacts;
  /** Private create-only configuration retained until atomic initial creation. */
  readonly initialConfiguration?: GitInstallPlanInitialConfiguration;
  /** Private digest pin for the exact config returned by install preflight. */
  readonly preflightInstallConfigDigest?: string;
}

export type GitInstallPlanScope = Pick<
  StoredGitInstallPlan,
  "workspaceId" | "actorSubject" | "idempotencyKeyHash"
>;

export interface ClaimedGitInstallPlan {
  readonly plan: StoredGitInstallPlan;
  readonly leaseToken: string;
  readonly leaseExpiresAt: string;
}

export type CreateGitInstallPlanResult =
  | { readonly status: "created"; readonly plan: StoredGitInstallPlan }
  | { readonly status: "replayed"; readonly plan: StoredGitInstallPlan }
  | { readonly status: "conflict"; readonly plan: StoredGitInstallPlan };

export type ClaimGitInstallPlanResult =
  | { readonly status: "claimed"; readonly claim: ClaimedGitInstallPlan }
  | { readonly status: "busy" | "conflict"; readonly plan: StoredGitInstallPlan }
  | { readonly status: "not_found" };

export type CompleteGitInstallPlanResult =
  | { readonly status: "completed"; readonly plan: StoredGitInstallPlan }
  | { readonly status: "conflict"; readonly plan: StoredGitInstallPlan }
  | { readonly status: "not_found" };

/** Private settlement of an admitted coordinator that was never claimed. */
export interface FailUnclaimedGitInstallPlanInput {
  readonly id: string;
  readonly expectedWorkspaceManagement: FreezeWorkspaceManagementExpectation;
  readonly completedAt: string;
}

export function assertGitInstallPlanDrainFailureInput(
  input: FailUnclaimedGitInstallPlanInput,
): void {
  if (!input || typeof input !== "object" ||
    typeof input.id !== "string" || input.id.trim() === "") {
    throw new TypeError("Git drain settlement requires one existing plan ID");
  }
  assertWorkspaceFreezeExpectation(input.expectedWorkspaceManagement);
  if (typeof input.completedAt !== "string" ||
    !Number.isFinite(Date.parse(input.completedAt)) ||
    new Date(input.completedAt).toISOString() !== input.completedAt) {
    throw new TypeError("Git drain settlement requires an ISO UTC completion time");
  }
}

/** The caller also fences its physical row, lease columns and Workspace. */
export function gitInstallPlanForDrainFailure(
  plan: StoredGitInstallPlan,
  input: FailUnclaimedGitInstallPlanInput,
): StoredGitInstallPlan | undefined {
  if (!plan || typeof plan !== "object" || Array.isArray(plan)) return undefined;
  const expected = input.expectedWorkspaceManagement;
  const original = plan.workspaceManagementAuthority;
  const operation = plan.operation === undefined ? "install" : plan.operation;
  // Normal creation has only these two initial states. Later phases require a
  // claim, even when a corrupt row still says generation zero.
  const initialPhase = plan.phase === "syncing_source"
    ? plan.preflight === undefined
    : plan.phase === "creating_capsule" && operation === "install" &&
      plan.preflight !== null && typeof plan.preflight === "object" &&
      !Array.isArray(plan.preflight);
  if (plan.id !== input.id || plan.workspaceId !== expected.workspaceId ||
    (operation !== "install" && operation !== "revision") ||
    plan.generation !== 0 || !initialPhase ||
    plan.completedAt !== undefined || plan.diagnostic !== undefined ||
    plan.sourceSyncRunId !== undefined || plan.planRunId !== undefined ||
    plan.compatibilityRequestDigest !== undefined ||
    !original || typeof original !== "object" || Array.isArray(original) ||
    original.workspaceId !== plan.workspaceId ||
    original.managementState !== "active" ||
    !Number.isSafeInteger(original.managementEpoch) || original.managementEpoch < 1 ||
    original.managementEpoch >= expected.managementEpoch) return undefined;
  if ([plan.actorSubject, plan.idempotencyKeyHash, plan.requestDigest].some(
    (value) => typeof value !== "string" || value.trim() === "",
  )) return undefined;
  const completedAt = Date.parse(input.completedAt);
  if (typeof plan.createdAt !== "string" ||
    !Number.isFinite(Date.parse(plan.createdAt)) ||
    new Date(plan.createdAt).toISOString() !== plan.createdAt ||
    plan.updatedAt !== plan.createdAt ||
    completedAt < Date.parse(plan.createdAt)) return undefined;
  // Existing request/configuration/provenance are retained, not recreated or
  // recaptured under the stopped Workspace's current epoch.
  const { initialVariables: _initialVariables, ...retained } = plan;
  return {
    ...retained,
    phase: "failed",
    diagnostic: {
      code: "workspace_management_draining",
      message: "Workspace management stopped before this install plan was claimed.",
    },
    updatedAt: input.completedAt,
    completedAt: input.completedAt,
  };
}

export type TransitionGitInstallPlanResult =
  | { readonly status: "updated"; readonly plan: StoredGitInstallPlan }
  | { readonly status: "busy" | "conflict"; readonly plan: StoredGitInstallPlan }
  | { readonly status: "not_found" };

/**
 * CAS transition of an unleased plan. `lease` acquires the reconcile lease in
 * the same write; `expectedWorkspaceManagementAuthority` fences the write on
 * the original active admission (required for any transition that can lead
 * to new canonical work). A terminal transition such as discard omits it.
 */
export interface TransitionGitInstallPlanInput {
  readonly id: string;
  readonly expectedGeneration: number;
  readonly expectedPhase: GitInstallPlanPhase;
  readonly plan: StoredGitInstallPlan;
  readonly at: string;
  readonly lease?: { readonly token: string; readonly expiresAt: string };
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
}

/**
 * At least one of `workspaceId` and `actorSubject` is required. Without a
 * Workspace the listing is the actor's own open attempts across every
 * internal namespace (the account-level `GET /api/v1/install-plans?open=1`).
 */
export type ListOpenGitInstallAttemptsInput =
  | {
    readonly workspaceId: string;
    /** Absent lists every actor's open attempts (private cleanup checks). */
    readonly actorSubject?: string;
    readonly limit: number;
  }
  | {
    readonly workspaceId?: undefined;
    readonly actorSubject: string;
    readonly limit: number;
  };

/** Rejects an unbounded listing that names neither a Workspace nor an actor. */
export function assertListOpenGitInstallAttemptsScope(
  input: ListOpenGitInstallAttemptsInput,
): void {
  if (
    (input.workspaceId === undefined || input.workspaceId === "") &&
    (input.actorSubject === undefined || input.actorSubject === "")
  ) {
    throw new TypeError("listOpenAttempts requires a workspaceId or an actorSubject");
  }
}

export function assertTransitionGitInstallPlanInput(
  current: StoredGitInstallPlan,
  input: TransitionGitInstallPlanInput,
): void {
  const next = input.plan;
  if (
    next.generation !== input.expectedGeneration + 1 ||
    next.id !== input.id ||
    typeof input.at !== "string" ||
    !Number.isFinite(Date.parse(input.at)) ||
    (input.lease !== undefined &&
      (typeof input.lease.token !== "string" || input.lease.token === "" ||
        typeof input.lease.expiresAt !== "string" ||
        !Number.isFinite(Date.parse(input.lease.expiresAt))))
  ) {
    throw new TypeError("Git install plan transition input is invalid");
  }
  if (input.expectedWorkspaceManagementAuthority !== undefined) {
    assertWorkspaceManagementAuthorityInput(
      input.expectedWorkspaceManagementAuthority,
      current.workspaceId,
    );
  }
  if (next.workspaceManagementAuthority !== undefined) {
    assertWorkspaceManagementAuthorityInput(next.workspaceManagementAuthority, next.workspaceId);
  }
  // Answers may change the app name, module and connection selection; the
  // admission, actor, request identity and Git address never change.
  if (
    current.id !== next.id ||
    current.workspaceId !== next.workspaceId ||
    current.actorSubject !== next.actorSubject ||
    current.delegateCapsuleId !== next.delegateCapsuleId ||
    current.idempotencyKeyHash !== next.idempotencyKeyHash ||
    !sameWorkspaceManagementAuthority(
      current.workspaceManagementAuthority,
      next.workspaceManagementAuthority,
    ) ||
    current.capsuleExecutionAuthorityEpoch !== next.capsuleExecutionAuthorityEpoch ||
    current.preflightInstallConfigDigest !== next.preflightInstallConfigDigest ||
    current.requestDigest !== next.requestDigest ||
    current.createdBy !== next.createdBy ||
    current.createdAt !== next.createdAt ||
    (current.operation ?? "install") !== (next.operation ?? "install") ||
    current.mode !== next.mode ||
    canonicalJson(current.source) !== canonicalJson(next.source) ||
    current.capsule?.environment !== next.capsule?.environment ||
    canonicalJson(current.preflight) !== canonicalJson(next.preflight) ||
    canonicalJson(current.revision) !== canonicalJson(next.revision)
  ) {
    throw new TypeError("Git install plan immutable request scope changed");
  }
}

/** Key-order independent JSON, because jsonb storage reorders object keys. */
function canonicalJson(value: unknown): string {
  if (value === undefined) return "undefined";
  return JSON.stringify(value, (_key, item: unknown) =>
    item !== null && typeof item === "object" && !Array.isArray(item)
      ? Object.fromEntries(
          Object.entries(item as Record<string, unknown>)
            .filter(([, entry]) => entry !== undefined)
            .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
        )
      : item
  );
}

/**
 * An idle attempt waiting for its actor holds no lease and no execution
 * authority, so it does not block Workspace management. Every advance out of
 * `awaiting_input` re-checks the original active admission atomically.
 */
export function gitInstallPlanPhaseBlocksWorkspaceManagement(
  phase: unknown,
): boolean {
  return !isTerminalGitInstallPlanPhase(phase) && phase !== "awaiting_input";
}

/** Pre-Capsule coordinator phases an unleased expired attempt may idle in. */
const EXPIRABLE_COORDINATOR_PHASES: ReadonlySet<string> = new Set([
  "syncing_source",
  "compiling_install",
  "analyzing_compatibility",
]);

/**
 * An unleased attempt past `expiresAt` before its Capsule exists can never
 * advance (reconcile refuses it and any claim re-checks the original
 * admission), so it stops blocking Workspace management instead of waiting
 * for its creator's discard. The SQL predicates encode the same rule with
 * ISO-8601 UTC string comparison against the database clock.
 */
export function isExpiredIdleGitInstallAttempt(
  plan: Pick<StoredGitInstallPlan, "mode" | "phase" | "expiresAt">,
  nowIso: string,
): boolean {
  return plan.mode === "attempt" &&
    EXPIRABLE_COORDINATOR_PHASES.has(plan.phase) &&
    typeof plan.expiresAt === "string" &&
    plan.expiresAt <= nowIso;
}

/** Attempts the actor may still resume (`reviewable` is filtered further). */
export function isOpenGitInstallAttemptPhase(phase: unknown): boolean {
  return phase !== "failed" && phase !== "discarded";
}

const UNFINISHED_NON_ATTEMPT_INSTALL_PHASES: ReadonlySet<string> = new Set([
  "syncing_source",
  "compiling_install",
  "analyzing_compatibility",
  "creating_capsule",
]);

/**
 * An install plan that is not an attempt and has not recorded its Capsule.
 * It is listed with the open attempts so its creator can see and discard it:
 * it never expires, and nothing else ends one that stopped making progress.
 * The SQL listings encode the same predicate.
 */
function isUnfinishedNonAttemptInstall(plan: StoredGitInstallPlan): boolean {
  return plan.mode !== "attempt" &&
    UNFINISHED_NON_ATTEMPT_INSTALL_PHASES.has(plan.phase) &&
    plan.capsuleId == null;
}

/** A coordinator row still preparing a Plan for one Capsule. */
export interface PreparingGitPlanCoordinator {
  readonly id: string;
  readonly operation: "install" | "revision";
  readonly phase: GitInstallPlanPhase;
  /** Who started it; only they answer an attempt that awaits input. */
  readonly actorSubject: string;
  readonly updatedAt: string;
}

/**
 * A revision coordinator that has not created its Plan Run after this long
 * has lost its client (the client's own deadline is two minutes): it no
 * longer holds the app as updating, a second revision is admitted, and the
 * app page offers to continue it.
 */
export const GIT_REVISION_PREPARATION_STALL_AFTER_MS = 10 * 60 * 1000;

/** Whether a preparing coordinator last moved at least the stall window ago. */
export function gitRevisionPreparationStalled(
  coordinator: Pick<PreparingGitPlanCoordinator, "updatedAt">,
  now: number,
): boolean {
  return now - Date.parse(coordinator.updatedAt) >= GIT_REVISION_PREPARATION_STALL_AFTER_MS;
}

/** The Capsule facts a preparing-coordinator lookup is pinned to. */
export interface PreparingCoordinatorCapsule {
  readonly id: string;
  readonly workspaceId: string;
  readonly currentStateGeneration: number;
  readonly installConfigId: string;
}

/**
 * The revision coordinator that holds this Capsule's version and
 * configuration changes, if any: still preparing its Plan, still moving (not
 * stalled), reconcilable, and pinned to the Capsule's current state
 * generation and InstallConfig. The app view, a second revision and configuration changes use
 * this one definition, so a row the app page no longer shows as updating
 * never blocks a change either.
 */
export async function activeGitRevisionPreparation(
  store: Pick<GitInstallPlanStore, "preparingCoordinatorForCapsule">,
  capsule: PreparingCoordinatorCapsule,
  now: number,
): Promise<PreparingGitPlanCoordinator | undefined> {
  const coordinator = await store.preparingCoordinatorForCapsule(
    capsule.id,
    capsule.workspaceId,
    {
      includeInstall: false,
      currentStateGeneration: capsule.currentStateGeneration,
      currentInstallConfigId: capsule.installConfigId,
    },
  );
  return coordinator?.operation === "revision" &&
      !gitRevisionPreparationStalled(coordinator, now)
    ? coordinator
    : undefined;
}

export interface GitInstallPlanStore {
  readonly durable: boolean;
  create(
    plan: StoredGitInstallPlan,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<CreateGitInstallPlanResult>;
  get(id: string): Promise<StoredGitInstallPlan | undefined>;
  /** Observation only: an exact replay must not require new admission. */
  getByScope(scope: GitInstallPlanScope): Promise<StoredGitInstallPlan | undefined>;
  /** Read-only exact saved Plan link. Missing or ambiguous records have no hint. */
  revisionForPlanRun?(
    capsuleId: string,
    workspaceId: string,
    planRunId: string,
  ): Promise<StoredGitInstallPlan | undefined>;
  /**
   * The newest coordinator row still preparing a Plan for this Capsule: a
   * non-terminal row (not `failed`, `reviewable` or `discarded`) that has not
   * created its Plan Run yet. Once a Plan Run exists the Run itself says what
   * is happening, so a row a client never reconciled past `planning` does not
   * keep the Capsule busy. Rows written before management-authority
   * persistence (no authority, or JSON null) can never be reconciled again
   * and are not returned. A revision row counts only while its base is the
   * Capsule's current state generation and InstallConfig: once another change
   * was applied, or settings rebound the Capsule (which keeps the
   * generation), its reconcile fails on the moved base. Install rows count only with
   * `includeInstall` (a never-applied Capsule); an applied Capsule is never
   * held by an install row. Scoped to the Capsule's Workspace so the read
   * stays on its index.
   */
  preparingCoordinatorForCapsule(
    capsuleId: string,
    workspaceId: string,
    options: {
      readonly includeInstall: boolean;
      readonly currentStateGeneration: number;
      readonly currentInstallConfigId: string;
    },
  ): Promise<PreparingGitPlanCoordinator | undefined>;
  /**
   * Private Workspace-wide quiescence observation. A terminal plan is settled
   * only after both reconciliation lease columns have been cleared.
   */
  hasWorkspaceManagementBlockers(workspaceId: string): Promise<boolean>;
  /** Read-only protection for Source retirement candidate selection. */
  hasNonterminalPlanSourceReference(workspaceId: string, sourceId: string, expiredBefore: string): Promise<boolean>;
  /** No new reconcile lease or execution authority is granted by this command. */
  failUnclaimedDuringDrain(
    input: FailUnclaimedGitInstallPlanInput,
  ): Promise<CompleteGitInstallPlanResult>;
  claimReconcile(input: {
    readonly id: string;
    readonly expectedGeneration: number;
    readonly leaseToken: string;
    readonly claimedAt: string;
    readonly leaseExpiresAt: string;
    readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  }): Promise<ClaimGitInstallPlanResult>;
  completeReconcile(input: {
    readonly id: string;
    readonly expectedGeneration: number;
    readonly leaseToken: string;
    readonly plan: StoredGitInstallPlan;
  }): Promise<CompleteGitInstallPlanResult>;
  /** CAS write of an unleased plan (answers, continue claim, discard). */
  transitionUnleased(
    input: TransitionGitInstallPlanInput,
  ): Promise<TransitionGitInstallPlanResult>;
  /**
   * Newest-first attempt-mode install plans that are not failed/discarded and
   * whose reviewable Capsule was never applied, together with install plans
   * that are not attempts and have not recorded a Capsule yet (syncing the
   * Source through creating the Capsule), filtered before the limit.
   */
  listOpenAttempts(
    input: ListOpenGitInstallAttemptsInput,
  ): Promise<readonly StoredGitInstallPlan[]>;
}

function clone<T>(value: T): T {
  return structuredClone(value);
}

interface InMemoryEntry {
  plan: StoredGitInstallPlan;
  leaseToken?: string;
  leaseExpiresAt?: string;
}

/** Development/test realization with the same idempotency and CAS semantics. */
export class InMemoryGitInstallPlanStore implements GitInstallPlanStore {
  readonly durable = false;
  readonly #entries = new Map<string, InMemoryEntry>();
  readonly #scopeIndex = new Map<string, string>();
  readonly #workspaceManagementValidator?: WorkspaceManagementAdmissionValidator;

  constructor(
    workspaceManagementValidator?: WorkspaceManagementAdmissionValidator,
  ) {
    this.#workspaceManagementValidator = workspaceManagementValidator;
  }

  /** Whether this Git store shares the exact admission validator instance. */
  usesWorkspaceManagementAdmissionValidator(
    validator: WorkspaceManagementAdmissionValidator,
  ): boolean {
    return this.#workspaceManagementValidator === validator;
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
    const scope = scopeKey(plan);
    const existingId = this.#scopeIndex.get(scope);
    if (existingId) {
      const existing = this.#entries.get(existingId)!.plan;
      return {
        status:
          existing.requestDigest === plan.requestDigest
            ? "replayed"
            : "conflict",
        plan: clone(existing),
      };
    }
    if (this.#entries.has(plan.id)) {
      throw new Error("Git install plan id collision");
    }
    const authority = gitInstallPlanManagementAuthority(plan, expectedWorkspaceManagementAuthority);
    this.#assertNewAdmission(plan.workspaceId, authority);
    this.#entries.set(plan.id, { plan: clone(plan) });
    this.#scopeIndex.set(scope, plan.id);
    return { status: "created", plan: clone(plan) };
  }

  async get(id: string): Promise<StoredGitInstallPlan | undefined> {
    const entry = this.#entries.get(id);
    return entry ? clone(entry.plan) : undefined;
  }

  async getByScope(scope: GitInstallPlanScope): Promise<StoredGitInstallPlan | undefined> {
    const id = this.#scopeIndex.get(scopeKey(scope));
    return id === undefined ? undefined : await this.get(id);
  }

  revisionForPlanRun(capsuleId: string, workspaceId: string, planRunId: string): Promise<StoredGitInstallPlan | undefined> {
    const found: StoredGitInstallPlan[] = [];
    for (const { plan } of this.#entries.values()) {
      if (plan.workspaceId === workspaceId && plan.capsuleId === capsuleId &&
        plan.operation === "revision" && plan.planRunId === planRunId) {
        found.push(plan);
        if (found.length === 2) break;
      }
    }
    return Promise.resolve(found.length === 1 ? clone(found[0]!) : undefined);
  }

  preparingCoordinatorForCapsule(
    capsuleId: string,
    workspaceId: string,
    options: {
      readonly includeInstall: boolean;
      readonly currentStateGeneration: number;
      readonly currentInstallConfigId: string;
    },
  ): Promise<PreparingGitPlanCoordinator | undefined> {
    const candidates = Array.from(this.#entries.values())
      .map(({ plan }) => plan)
      .filter((plan) =>
        plan.workspaceId === workspaceId &&
        plan.capsuleId === capsuleId &&
        !isTerminalGitInstallPlanPhase(plan.phase) &&
        plan.planRunId === undefined &&
        // `!= null`: JSON null reads as absent, as in the SQL stores.
        plan.workspaceManagementAuthority != null &&
        (plan.operation === "revision"
          ? plan.revision?.base?.capsuleStateGeneration === options.currentStateGeneration &&
            plan.revision.base.installConfigId === options.currentInstallConfigId
          : options.includeInstall)
      )
      .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.id.localeCompare(a.id));
    const newest = candidates[0];
    return Promise.resolve(
      newest
        ? {
            id: newest.id,
            operation: newest.operation === "revision" ? "revision" : "install",
            phase: newest.phase,
            actorSubject: newest.actorSubject,
            updatedAt: newest.updatedAt,
          }
        : undefined,
    );
  }

  hasWorkspaceManagementBlockersNow(workspaceId: string): boolean {
    for (const entry of this.#entries.values()) {
      if (entry.plan.workspaceId !== workspaceId) continue;
      const leased = entry.leaseToken !== undefined ||
        entry.leaseExpiresAt !== undefined;
      if (leased) return true;
      if (
        gitInstallPlanPhaseBlocksWorkspaceManagement(entry.plan.phase) &&
        !isExpiredIdleGitInstallAttempt(entry.plan, new Date().toISOString())
      ) {
        return true;
      }
    }
    return false;
  }

  async hasWorkspaceManagementBlockers(workspaceId: string): Promise<boolean> {
    return this.hasWorkspaceManagementBlockersNow(workspaceId);
  }

  async hasNonterminalPlanSourceReference(workspaceId: string, sourceId: string, expiredBefore: string): Promise<boolean> {
    for (const { plan } of this.#entries.values()) {
      if (plan.workspaceId === workspaceId && plan.sourceId === sourceId &&
        !isTerminalGitInstallPlanPhase(plan.phase) &&
        !(plan.expiresAt && plan.expiresAt <= expiredBefore)) return true;
    }
    return false;
  }

  async failUnclaimedDuringDrain(
    inputValue: FailUnclaimedGitInstallPlanInput,
  ): Promise<CompleteGitInstallPlanResult> {
    const input = clone(inputValue);
    assertGitInstallPlanDrainFailureInput(input);
    const entry = this.#entries.get(input.id);
    if (!entry) return { status: "not_found" };
    const next = gitInstallPlanForDrainFailure(entry.plan, input);
    if (!next || entry.leaseToken !== undefined || entry.leaseExpiresAt !== undefined ||
      this.#workspaceManagementValidator?.isWorkspaceManagementDraining?.(
        input.expectedWorkspaceManagement,
      ) !== true) {
      return { status: "conflict", plan: clone(entry.plan) };
    }
    // There is no await between checking the co-located Workspace and writing
    // the existing entry. The command never acquires or clears a claim lease.
    entry.plan = clone(next);
    return { status: "completed", plan: clone(next) };
  }

  async claimReconcile(
    input: Parameters<GitInstallPlanStore["claimReconcile"]>[0],
  ): Promise<ClaimGitInstallPlanResult> {
    const entry = this.#entries.get(input.id);
    if (!entry) return { status: "not_found" };
    if (input.expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        input.expectedWorkspaceManagementAuthority,
        entry.plan.workspaceId,
      );
    }
    if (entry.plan.generation !== input.expectedGeneration) {
      return { status: "conflict", plan: clone(entry.plan) };
    }
    if (!isReconcileableGitInstallPlanPhase(entry.plan.phase)) {
      return { status: "conflict", plan: clone(entry.plan) };
    }
    if (
      entry.leaseToken &&
      entry.leaseExpiresAt &&
      entry.leaseExpiresAt > input.claimedAt
    ) {
      return { status: "busy", plan: clone(entry.plan) };
    }
    this.#assertNewAdmission(
      entry.plan.workspaceId,
      gitInstallPlanManagementAuthority(entry.plan, input.expectedWorkspaceManagementAuthority),
    );
    entry.plan = {
      ...entry.plan,
      generation: entry.plan.generation + 1,
      updatedAt: input.claimedAt,
    };
    entry.leaseToken = input.leaseToken;
    entry.leaseExpiresAt = input.leaseExpiresAt;
    return {
      status: "claimed",
      claim: {
        plan: clone(entry.plan),
        leaseToken: input.leaseToken,
        leaseExpiresAt: input.leaseExpiresAt,
      },
    };
  }

  async completeReconcile(
    input: Parameters<GitInstallPlanStore["completeReconcile"]>[0],
  ): Promise<CompleteGitInstallPlanResult> {
    const entry = this.#entries.get(input.id);
    if (!entry) return { status: "not_found" };
    if (
      entry.plan.generation !== input.expectedGeneration ||
      typeof entry.leaseToken !== "string" || entry.leaseToken.length === 0 ||
      entry.leaseToken !== input.leaseToken
    ) {
      return { status: "conflict", plan: clone(entry.plan) };
    }
    assertCompletionGeneration(input.expectedGeneration, input.plan);
    assertImmutableScope(entry.plan, input.plan);
    entry.plan = clone(input.plan);
    delete entry.leaseToken;
    delete entry.leaseExpiresAt;
    return { status: "completed", plan: clone(entry.plan) };
  }

  async transitionUnleased(
    inputValue: TransitionGitInstallPlanInput,
  ): Promise<TransitionGitInstallPlanResult> {
    const input = clone(inputValue);
    const entry = this.#entries.get(input.id);
    if (!entry) return { status: "not_found" };
    assertTransitionGitInstallPlanInput(entry.plan, input);
    if (
      entry.plan.generation !== input.expectedGeneration ||
      entry.plan.phase !== input.expectedPhase
    ) {
      return { status: "conflict", plan: clone(entry.plan) };
    }
    if (entry.leaseExpiresAt !== undefined && entry.leaseExpiresAt > input.at) {
      return { status: "busy", plan: clone(entry.plan) };
    }
    if (input.expectedWorkspaceManagementAuthority !== undefined) {
      this.#assertNewAdmission(
        entry.plan.workspaceId,
        gitInstallPlanManagementAuthority(
          entry.plan,
          input.expectedWorkspaceManagementAuthority,
        ),
      );
    }
    entry.plan = clone(input.plan);
    if (input.lease) {
      entry.leaseToken = input.lease.token;
      entry.leaseExpiresAt = input.lease.expiresAt;
    } else {
      delete entry.leaseToken;
      delete entry.leaseExpiresAt;
    }
    return { status: "updated", plan: clone(entry.plan) };
  }

  async listOpenAttempts(
    input: ListOpenGitInstallAttemptsInput,
  ): Promise<readonly StoredGitInstallPlan[]> {
    assertListOpenGitInstallAttemptsScope(input);
    return Array.from(this.#entries.values())
      .map(({ plan }) => plan)
      .filter((plan) =>
        (input.workspaceId === undefined || plan.workspaceId === input.workspaceId) &&
        (input.actorSubject === undefined || plan.actorSubject === input.actorSubject) &&
        (plan.operation ?? "install") === "install" &&
        (plan.mode === "attempt"
          ? isOpenGitInstallAttemptPhase(plan.phase) &&
            // A reviewable attempt stays open only while its Capsule was never
            // applied. Without a co-located Capsule reader the caller filters.
            (plan.phase !== "reviewable" || plan.capsuleId === undefined ||
              this.#workspaceManagementValidator?.isNeverAppliedCapsule?.(
                plan.capsuleId,
              ) !== false)
          : isUnfinishedNonAttemptInstall(plan))
      )
      .sort((left, right) =>
        right.updatedAt.localeCompare(left.updatedAt) ||
        (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
      )
      .slice(0, input.limit)
      .map((plan) => clone(plan));
  }

  #assertNewAdmission(
    workspaceId: string,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): void {
    if (
      this.#workspaceManagementValidator?.isWorkspaceManagementAdmissionAllowed(
        workspaceId,
        expectedWorkspaceManagementAuthority,
      ) !== true
    ) {
      throw new WorkspaceManagementAdmissionConflictError(workspaceId);
    }
  }
}

/** Terminal phases are clear only when no reconciliation lease is retained. */
export function isTerminalGitInstallPlanPhase(
  phase: unknown,
): phase is "reviewable" | "failed" | "discarded" {
  return phase === "reviewable" || phase === "failed" || phase === "discarded";
}

/** Only known nonterminal phases may be claimed for reconciliation. */
export function isReconcileableGitInstallPlanPhase(
  phase: unknown,
): boolean {
  return phase === "syncing_source" ||
    phase === "compiling_install" ||
    phase === "analyzing_compatibility" ||
    phase === "creating_capsule" ||
    phase === "planning";
}

export function publicGitInstallPlan(plan: StoredGitInstallPlan): GitInstallPlan {
  const {
    actorSubject: _actorSubject,
    delegateCapsuleId: _delegateCapsuleId,
    idempotencyKeyHash: _idempotencyKeyHash,
    workspaceManagementAuthority: _workspaceManagementAuthority,
    capsuleExecutionAuthorityEpoch: _capsuleExecutionAuthorityEpoch,
    initialVariables: _initialVariables,
    initialConfiguration: _initialConfiguration,
    preflightInstallConfigDigest: _preflightInstallConfigDigest,
    transientVariableNames: _transientVariableNames,
    creationAttempted: _creationAttempted,
    sourcePollingEnabledByAttempt: _sourcePollingEnabledByAttempt,
    sourceCreatedByAttempt: _sourceCreatedByAttempt,
    autoSelectedProviderBindings: _autoSelectedProviderBindings,
    autoSelectedInterfaceKeys,
    attemptFacts: _attemptFacts,
    ...publicPlan
  } = plan as StoredGitInstallPlan & { readonly sourceCreatedByAttempt?: boolean };
  return {
    ...publicPlan,
    ...(autoSelectedInterfaceKeys !== undefined
      ? { implicitInterfaceKeys: autoSelectedInterfaceKeys }
      : {}),
  };
}

export function assertImmutableScope(
  current: StoredGitInstallPlan,
  next: StoredGitInstallPlan,
): void {
  if (next.workspaceManagementAuthority !== undefined) {
    assertWorkspaceManagementAuthorityInput(next.workspaceManagementAuthority, next.workspaceId);
  }
  if (
    current.id !== next.id ||
    current.workspaceId !== next.workspaceId ||
    current.actorSubject !== next.actorSubject ||
    current.delegateCapsuleId !== next.delegateCapsuleId ||
    current.idempotencyKeyHash !== next.idempotencyKeyHash ||
    !sameWorkspaceManagementAuthority(
      current.workspaceManagementAuthority,
      next.workspaceManagementAuthority,
    ) ||
    current.capsuleExecutionAuthorityEpoch !==
      next.capsuleExecutionAuthorityEpoch ||
    current.preflightInstallConfigDigest !==
      next.preflightInstallConfigDigest ||
    current.requestDigest !== next.requestDigest ||
    current.createdBy !== next.createdBy ||
    current.createdAt !== next.createdAt ||
    (current.operation ?? "install") !== (next.operation ?? "install") ||
    canonicalJson(current.source) !== canonicalJson(next.source) ||
    canonicalJson(current.capsule) !== canonicalJson(next.capsule) ||
    canonicalJson(current.options) !== canonicalJson(next.options) ||
    canonicalJson(current.preflight) !== canonicalJson(next.preflight) ||
    canonicalJson(current.revision) !== canonicalJson(next.revision) ||
    (current.preflight !== undefined &&
      (current.installConfigBaseId !== next.installConfigBaseId ||
        current.installConfigBaseDigest !== next.installConfigBaseDigest)) ||
    (current.operation === "revision" &&
      (current.sourceId !== next.sourceId ||
        current.capsuleId !== next.capsuleId ||
        current.installConfigId !== next.installConfigId ||
        current.installConfigBaseId !== next.installConfigBaseId ||
        current.installConfigBaseDigest !== next.installConfigBaseDigest ||
        current.installModulePath !== next.installModulePath))
  ) {
    throw new TypeError("Git install plan immutable request scope changed");
  }
}

/** A caller may confirm the durable admission, never replace or recapture it. */
export function gitInstallPlanManagementAuthority(
  plan: StoredGitInstallPlan,
  expected?: WorkspaceManagementAuthority,
): WorkspaceManagementAuthority {
  const authority = plan.workspaceManagementAuthority;
  if (authority === undefined) {
    throw new WorkspaceManagementAdmissionConflictError(plan.workspaceId);
  }
  assertWorkspaceManagementAuthorityInput(authority, plan.workspaceId);
  if (expected !== undefined) {
    assertWorkspaceManagementAuthorityInput(expected, plan.workspaceId);
    if (!sameWorkspaceManagementAuthority(authority, expected)) {
      throw new WorkspaceManagementAdmissionConflictError(plan.workspaceId);
    }
  }
  return authority;
}

function sameWorkspaceManagementAuthority(
  left: WorkspaceManagementAuthority | undefined,
  right: WorkspaceManagementAuthority | undefined,
): boolean {
  return left?.workspaceId === right?.workspaceId &&
    left?.managementState === right?.managementState &&
    left?.managementEpoch === right?.managementEpoch;
}

export function assertCompletionGeneration(
  expectedGeneration: number,
  plan: StoredGitInstallPlan,
): void {
  if (plan.generation !== expectedGeneration) {
    throw new TypeError("Git install plan completion generation changed");
  }
}

function scopeKey(plan: GitInstallPlanScope): string {
  return `${plan.workspaceId}\0${plan.actorSubject}\0${plan.idempotencyKeyHash}`;
}
