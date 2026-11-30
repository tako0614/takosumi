/**
 * Capsules domain service (Core Specification §5 / §6 / §16).
 *
 * A Capsule is the OpenTofu execution unit directly under a Workspace / Project
 * (`@workspace/name`): one Capsule = one OpenTofu root execution, one tfstate
 * lineage, outputs, and activity. It is configured by a service-side
 * InstallConfig and pinned to one Git Source. The App / Environment /
 * InstallProfile lanes model is retired; `environment` is a column on the
 * Capsule (UNIQUE(project_id, name, environment)).
 *
 * This service owns Capsule creation + lookup and immutable InstallConfig /
 * ProviderBindingSet authority transitions. No secret material flows through
 * it; bindings reference ProviderConnection ids only. There is intentionally
 * no standalone ProviderBindingSet writer: creation is atomic with the initial
 * Capsule authority, and later replacement is atomic with configuration
 * re-adoption.
 */

import type { Capsule, CapsuleStatus } from "takosumi-contract/capsules";
import type {
  ProviderBindingSet,
  InstallConfig,
  InstallConfigCommittedPostApplyRecoveryProof,
  InstallConfigLifecycleAction,
  InstallConfigPatchV1,
} from "takosumi-contract/install-configs";
import { installConfigSourceCoordinateMatches } from "takosumi-contract/install-configs";
import {
  clampPageLimit,
  DEFAULT_PAGE_LIMIT,
  pageFromProbe,
  type Page,
  type PageParams,
} from "takosumi-contract/pagination";
import {
  OpenTofuControllerError,
  requireNonEmptyString,
} from "../deploy-control/errors.ts";
import { validateResourceMigrationDeclaration } from "../deploy-control/resource_migrations.ts";
import type {
  CapsuleInstallConfigRebindInput,
  CapsuleInstallConfigRebindResult,
  CapsuleInitialAuthorityResult,
  CapsuleProviderBindingSetReplacement,
  CapsuleLifecycleMutation,
  CapsuleListPageParams,
  OpenTofuControlStore,
} from "../deploy-control/store.ts";
import {
  assertWorkspaceManagementAdmission,
  assertWorkspaceManagementAuthorityInput,
  WorkspaceManagementAdmissionConflictError,
  type WorkspaceManagementAuthority,
} from "../workspaces/management_admission.ts";
import {
  capsuleLifecycleExpected,
  providerBindingSetTargetsCapsule,
} from "../deploy-control/store.ts";
import {
  type IdempotentActivityRecorder,
  type ActivityRecorder,
  NOOP_ACTIVITY_RECORDER,
} from "../activity/mod.ts";
import {
  validateCapsuleInterfaceBlueprints,
  validateCapsuleRequiredInterfaces,
} from "../interfaces/service.ts";
import {
  DEFAULT_PROJECT_SLUG,
  defaultProjectId,
  ProjectsService,
} from "../projects/mod.ts";
import type { Project } from "takosumi-contract/projects";
import {
  containsSecretLikeString,
  isSecretKey,
} from "takosumi-contract/redaction";
import {
  capsuleInterfaceBlueprintsNeedInstallingPrincipal,
} from "takosumi-contract/interfaces";
import { materializeInstallContextVariables } from "../deploy-control/validation.ts";
import { parseInstallConfigPatchV1 } from "./install_config_patch.ts";
import { stableJsonDigest } from "../../adapters/source/digest.ts";
import { deriveCommittedPostApplyRecoveryProof } from "../deploy-control/committed_post_apply_recovery.ts";
import { isOpenTofuBuiltinProviderSource } from "takosumi-contract/provider-env-rules";
import { validateCapsuleProviderBindings } from "../connections/mod.ts";
import {
  advancedUninstallRecord,
  CAPSULE_UNINSTALL_REASONS,
  capsuleUninstallCancelRefusal,
  capsuleUninstallScheduleRefusal,
  DEFAULT_UNINSTALL_GRACE_DAYS,
  isUninstallRestorableStatus,
  scheduledUninstallRecord,
  uninstallGraceMs,
} from "./uninstall.ts";
import {
  scheduledUninstallManagementFailure,
  UNINSTALL_PAT_EXPIRY_MARGIN_MS,
  type UninstallRequesterAtValidator,
} from "./uninstall_authorization.ts";
import type { AppListViewer } from "../app-ownership/list-visibility.ts";
import type { AppOwnershipStore } from "../app-ownership/store.ts";

/**
 * Capsule name grammar (spec §5): a DNS-style slug. The name doubles as the
 * `@workspace/name` segment and the derived `slug`, so it stays lowercase alnum
 * + hyphen.
 */
const CAPSULE_NAME_PATTERN = /^[a-z0-9-]+$/;

/** Internal coordinator input; never accepted by the generic Capsule route. */
export interface CreateCapsuleInitialAuthorityRequest {
  readonly workspaceId: string;
  /** Defaults to the Workspace-qualified default Project. */
  readonly projectId?: string;
  /** Private Workspace-management authority retained from preparation. */
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  readonly name: string;
  readonly environment: string;
  /** Registered Git Source. */
  readonly sourceId: string;
  /** Authenticated Principal that initiated this installation. */
  readonly installingPrincipalId: string;
  /**
   * The app's first owner (TASK-0118 P9.1-c): the account that started the
   * install. The install coordinator always sets it. Without it (operator
   * routes whose principal is not an account) the Workspace's owner is used,
   * as before.
   */
  readonly ownerAccountId?: string;
  /** The delegate app whose token installed this app (TASK-0118 P9.1-b); stored privately. */
  readonly delegateCapsuleId?: string;
  /** Auto-update opt-in (see {@link Capsule.autoUpdate}). Defaults to off. */
  readonly autoUpdate?: boolean;
  readonly capsuleId: string;
  readonly installConfig: InstallConfig;
  readonly providerBindingSetId: string;
  readonly providerBindings: ProviderBindingSet["bindings"];
}

export interface CreateCapsuleInitialAuthorityResponse {
  readonly capsule: Capsule;
  readonly replayed: boolean;
}

export interface RebindCapsuleInstallConfigRequest {
  readonly capsuleId: string;
  readonly targetInstallConfigId: string;
  /** Private authority retained from configuration preparation. */
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
  readonly expected: Omit<CapsuleInstallConfigRebindInput["expected"], "targetInstallConfigDigest">;
  readonly actorSubject: string;
  readonly reason: string;
  readonly requestDigest: string;
  readonly providerBindingSetReplacement?:
    CapsuleProviderBindingSetReplacement;
}

export interface RebindCapsuleInstallConfigResponse {
  readonly capsule: Capsule;
  readonly replayed: boolean;
  readonly targetInstallConfigDigest: string;
  readonly targetProviderBindingSetDigest?: string;
}

function validateProviderBindingSetForCapsule(
  profile: ProviderBindingSet,
  capsule: Capsule,
): ProviderBindingSet {
  requireNonEmptyString(profile.id, "providerBindingSet.id");
  requireNonEmptyString(
    profile.capsuleId,
    "providerBindingSet.capsuleId",
  );
  requireNonEmptyString(
    profile.environment,
    "providerBindingSet.environment",
  );
  requireNonEmptyString(
    profile.createdAt,
    "providerBindingSet.createdAt",
  );
  requireNonEmptyString(
    profile.updatedAt,
    "providerBindingSet.updatedAt",
  );
  if (!providerBindingSetTargetsCapsule(profile, capsule)) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "provider binding set scope does not match Capsule authority",
    );
  }
  const bindings = validateCapsuleProviderBindings(
    profile.bindings,
    "providerBindingSet.bindings",
  );
  if (
    bindings.some((binding) =>
      isOpenTofuBuiltinProviderSource(binding.provider)
    )
  ) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "OpenTofu builtin providers cannot have ProviderBindings",
    );
  }
  return { ...profile, bindings };
}

async function validatedProviderBindingSetReplacement(
  replacement: CapsuleProviderBindingSetReplacement,
  capsule: Capsule,
): Promise<CapsuleProviderBindingSetReplacement> {
  requireNonEmptyString(
    replacement.expectedCurrentAuthorityDigest,
    "providerBindingSetReplacement.expectedCurrentAuthorityDigest",
  );
  requireNonEmptyString(
    replacement.targetDigest,
    "providerBindingSetReplacement.targetDigest",
  );
  const target = validateProviderBindingSetForCapsule(
    replacement.target,
    capsule,
  );
  if ((await stableJsonDigest(target)) !== replacement.targetDigest) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "target ProviderBindingSet digest does not match its exact value-free row",
    );
  }
  return { ...replacement, target };
}

/** Stable reason returned when an in-flight Capsule lifecycle holds its lease. */
export const CAPSULE_LIFECYCLE_BUSY_REASON = "capsule_lifecycle_busy";

/** Stable reason returned when durable runtime evidence forbids abandonment. */
export const CAPSULE_RUNTIME_STATE_PRESENT_REASON =
  "capsule_runtime_state_present";

/** Stable reason returned when an immutable repository-derived InstallConfig is patched. */
export const REPOSITORY_INSTALL_UX_IMMUTABLE_REASON =
  "repository_install_ux_immutable";

/** Stable reason returned when a reviewed generic OpenTofu config is patched. */
export const GENERIC_INSTALL_CONFIGURATION_IMMUTABLE_REASON =
  "generic_install_configuration_immutable";

/** Stable reason when an internal PATCH targets anything but a free template. */
export const INSTALL_CONFIG_IN_USE_REASON = "install_config_in_use";

/**
 * Host-owned admission shared by every Capsule lifecycle transition that can
 * race provider execution or post-Apply projection. The host receives the
 * observed Capsule and re-reads it while the common lifecycle lease is held.
 */
export type CapsuleLifecycleAdmission = <T>(
  input: {
    readonly capsule: Capsule;
    readonly holderId: string;
    /** Only an exact, proven-idempotent logical operation may opt in. */
    readonly joinExistingHolder?: boolean;
  },
  work: (capsule: Capsule) => Promise<T>,
) => Promise<T>;

export interface CapsulesServiceDependencies {
  readonly store: OpenTofuControlStore;
  readonly newId?: (prefix: string) => string;
  readonly now?: () => Date;
  /** Workspace-scoped Activity audit trail (spec §27 / §34). Defaults to no-op. */
  readonly activity?: ActivityRecorder & Partial<IdempotentActivityRecorder>;
  readonly projects?: ProjectsService;
  /** Revoke Interface links as part of the canonical no-state abandonment. */
  readonly revokeCapsuleInterfaceLinks?: (workspaceId: string, capsuleId: string) => Promise<void>;
  /** Optional host-owned lease shared by every Capsule lifecycle transition. */
  readonly capsuleLifecycleAdmission?: CapsuleLifecycleAdmission;
  /**
   * Two-stage uninstall grace period in whole days (operator setting
   * `TAKOSUMI_UNINSTALL_GRACE_DAYS`). Defaults to the OSS 7 days.
   */
  readonly uninstallGraceDays?: number;
  /** Accounts-owned exact-grant check at a new reservation's deadline. */
  readonly validateUninstallRequesterAt?: UninstallRequesterAtValidator;
  readonly appOwnership?: Pick<AppOwnershipStore, "getOwnership">;
  /** Best-effort post-commit cleanup for the Capsule's owned Source. */
  readonly retireOwnedSource?: (sourceId: string, reason: string) => Promise<unknown>;
}

interface PreparedCapsuleLifecycle {
  /** Immutable value snapshot captured before any lifecycle admission hook. */
  readonly capsule: Capsule;
  /** Execution epoch read before the authoritative Capsule snapshot. */
  readonly executionAuthorityEpoch: number;
  /** Exact active Workspace-management tuple retained through the CAS. */
  readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
}

export class CapsulesService {
  readonly #store: OpenTofuControlStore;
  readonly #newId: (prefix: string) => string;
  readonly #now: () => Date;
  readonly #activity: ActivityRecorder & Partial<IdempotentActivityRecorder>;
  readonly #projects: ProjectsService;
  readonly #revokeCapsuleInterfaceLinks?: (workspaceId: string, capsuleId: string) => Promise<void>;
  readonly #uninstallGraceDays: number;
  readonly #validateUninstallRequesterAt?: UninstallRequesterAtValidator;
  readonly #appOwnership?: Pick<AppOwnershipStore, "getOwnership">;
  readonly #retireOwnedSource?: (sourceId: string, reason: string) => Promise<unknown>;
  #capsuleLifecycleAdmission?: CapsuleLifecycleAdmission;
  #uninstallCancellationCleanup?: (planRunId: string) => Promise<void>;

  constructor(deps: CapsulesServiceDependencies) {
    this.#store = deps.store;
    this.#newId = deps.newId ?? defaultId;
    this.#now = deps.now ?? (() => new Date());
    this.#activity = deps.activity ?? NOOP_ACTIVITY_RECORDER;
    this.#projects =
      deps.projects ?? new ProjectsService({ store: deps.store });
    this.#revokeCapsuleInterfaceLinks = deps.revokeCapsuleInterfaceLinks;
    this.#capsuleLifecycleAdmission = deps.capsuleLifecycleAdmission;
    this.#uninstallGraceDays =
      deps.uninstallGraceDays ?? DEFAULT_UNINSTALL_GRACE_DAYS;
    this.#validateUninstallRequesterAt = deps.validateUninstallRequesterAt;
    this.#appOwnership = deps.appOwnership;
    this.#retireOwnedSource = deps.retireOwnedSource;
    // Fail at composition, not at the first uninstall request.
    uninstallGraceMs(this.#uninstallGraceDays);
  }

  /** Grace period, in whole days, applied to new uninstall requests. */
  get uninstallGraceDays(): number {
    return this.#uninstallGraceDays;
  }

  /**
   * Read-only: whether scheduling and cancelling an uninstall would pass the
   * same state admission the commands apply right now. Authorization,
   * credential kind and Workspace management fences stay the commands' own.
   */
  async uninstallAdmission(
    capsule: Capsule,
  ): Promise<{ readonly schedule: boolean; readonly cancel: boolean }> {
    let safety: ReturnType<OpenTofuControlStore["getCapsuleRuntimeSafety"]> | undefined;
    const read = () => (safety ??= this.#store.getCapsuleRuntimeSafety(capsule.id));
    const schedule = capsule.status === "uninstalled" ||
      (await capsuleUninstallScheduleRefusal(capsule, read)) === undefined;
    const cancel = (await capsuleUninstallCancelRefusal(capsule, read)) === undefined;
    return { schedule, cancel };
  }

  /**
   * Late-binds the best-effort cleanup that cancels the finalizer's teardown
   * Plan after an uninstall is cancelled, so it cannot linger as an approvable
   * destroy Plan for a Capsule that was kept.
   */
  setUninstallCancellationCleanup(
    cleanup: ((planRunId: string) => Promise<void>) | undefined,
  ): void {
    this.#uninstallCancellationCleanup = cleanup;
  }

  /** Late-binds the host-owned ordered lifecycle admission after composition. */
  setCapsuleLifecycleAdmission(
    admission: CapsuleLifecycleAdmission | undefined,
  ): void {
    this.#capsuleLifecycleAdmission = admission;
  }

  // --- Capsule (§5) ---------------------------------------------------------

  /**
   * Creates the complete initial deployment authority in one store commit.
   * This seam is intentionally create-only and accepts no existing Capsule;
   * all later deployment-intent changes use Configuration Plan/re-adoption.
   */
  async createCapsuleInitialAuthority(
    request: CreateCapsuleInitialAuthorityRequest,
  ): Promise<CreateCapsuleInitialAuthorityResponse> {
    requireNonEmptyString(request.capsuleId, "capsuleId");
    requireNonEmptyString(request.providerBindingSetId, "providerBindingSetId");
    requireNonEmptyString(request.workspaceId, "workspaceId");
    requireNonEmptyString(request.name, "name");
    requireNonEmptyString(request.environment, "environment");
    requireNonEmptyString(request.sourceId, "sourceId");
    if (request.ownerAccountId !== undefined) requireNonEmptyString(request.ownerAccountId, "ownerAccountId");
    if (request.delegateCapsuleId !== undefined) requireNonEmptyString(request.delegateCapsuleId, "delegateCapsuleId");
    requireNonEmptyString(
      request.installingPrincipalId,
      "installingPrincipalId",
    );
    if (!CAPSULE_NAME_PATTERN.test(request.name)) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `name ${request.name} must match ${CAPSULE_NAME_PATTERN.source}`,
      );
    }
    const suppliedWorkspaceManagementAuthority =
      request.expectedWorkspaceManagementAuthority;
    if (suppliedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        suppliedWorkspaceManagementAuthority,
        request.workspaceId,
      );
    }
    // Capture the private Workspace authority exactly once before any
    // asynchronous preparation when the coordinator did not supply one. The
    // store repeats this authority check in the same atomic initial-authority
    // write; a late read must never refresh a supplied epoch away.
    const workspaceManagement = await this.#store.getWorkspaceManagement(
      request.workspaceId,
    );
    const activeWorkspaceManagement =
      workspaceManagement?.workspaceId === request.workspaceId &&
      workspaceManagement.managementState === "active"
        ? workspaceManagement
        : undefined;
    const workspaceManagementKnownStopped =
      activeWorkspaceManagement === undefined;
    const workspaceManagementAuthorityMismatch =
      suppliedWorkspaceManagementAuthority !== undefined &&
      (activeWorkspaceManagement === undefined ||
        activeWorkspaceManagement.managementEpoch !==
          suppliedWorkspaceManagementAuthority.managementEpoch);
    const expectedWorkspaceManagementAuthority =
      suppliedWorkspaceManagementAuthority ??
      (activeWorkspaceManagement === undefined
        ? undefined
        : {
            workspaceId: activeWorkspaceManagement.workspaceId,
            managementState: "active" as const,
            managementEpoch: activeWorkspaceManagement.managementEpoch,
          });
    const workspace = await this.#store.getWorkspace(request.workspaceId);
    if (!workspace) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "workspace does not exist",
      );
    }
    const project = request.projectId
      ? await this.#projects.getProject(request.projectId)
      : (workspaceManagementKnownStopped ||
          workspaceManagementAuthorityMismatch)
        ? await this.#readExistingDefaultProject(request.workspaceId)
        : expectedWorkspaceManagementAuthority
          ? await this.#projects.ensureDefaultProject(
              request.workspaceId,
              expectedWorkspaceManagementAuthority,
            )
          : await this.#projects.ensureDefaultProject(request.workspaceId);
    if (project.workspaceId !== request.workspaceId) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "project is not available to this workspace",
      );
    }
    const source = await this.#store.getSource(request.sourceId);
    if (!source || source.workspaceId !== request.workspaceId) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "source is not available to this workspace",
      );
    }
    if (source.ownerCapsuleId !== undefined && source.ownerCapsuleId !== request.capsuleId) {
      throw new OpenTofuControllerError(
        "failed_precondition", "Source belongs to another app.",
        { reason: "source_owned_by_another_app" },
      );
    }
    const config = request.installConfig;
    if (config.workspaceId !== request.workspaceId) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "initial InstallConfig must belong to the Capsule Workspace",
      );
    }
    validateInstallConfigInternal(config);
    if (config.sourceSelector) {
      validateInstallConfigSourceSelector(config.sourceSelector);
      if (
        !installConfigSourceCoordinateMatches(config.sourceSelector, {
          url: source.url,
          path: source.defaultPath,
        })
      ) {
        throw new OpenTofuControllerError(
          "invalid_argument",
          "source does not match the initial InstallConfig source selector",
          { reason: "install_config_source_mismatch" },
        );
      }
    }
    if (config.sourceBuild) validateSourceBuild(config.sourceBuild);
    validateLifecycleActions(config);
    materializeInstallContextVariables(config.installContextVariableMapping, {
      workspaceId: request.workspaceId,
      capsuleId: request.capsuleId,
    });
    validateCapsuleInterfaceBlueprints(config.interfaceBlueprints ?? []);
    validateCapsuleRequiredInterfaces(config.requiredInterfaces ?? []);
    if (
      capsuleInterfaceBlueprintsNeedInstallingPrincipal(
        config.interfaceBlueprints,
      )
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "initial InstallConfig contains an unresolved installing Principal binding placeholder",
      );
    }
    const nowIso = config.createdAt;
    requireNonEmptyString(nowIso, "installConfig.createdAt");
    if (config.updatedAt !== nowIso) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "initial InstallConfig timestamps must identify one atomic transition",
      );
    }
    const capsule: Capsule = {
      id: request.capsuleId,
      workspaceId: request.workspaceId,
      // Frozen once, here. Every durable derivation reads it instead of the
      // Workspace id, so Workspace removal never moves a derived value.
      scopeRef: request.workspaceId,
      ...(request.delegateCapsuleId !== undefined ? { delegateCapsuleId: request.delegateCapsuleId } : {}),
      projectId: project.id,
      name: request.name,
      slug: request.name,
      sourceId: request.sourceId,
      installConfigId: config.id,
      installingPrincipalId: request.installingPrincipalId,
      environment: request.environment,
      currentStateGeneration: 0,
      status: "pending",
      ...(request.autoUpdate === true ? { autoUpdate: true } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };
    const providerBindingSet = validateProviderBindingSetForCapsule(
      {
        id: request.providerBindingSetId,
        workspaceId: request.workspaceId,
        capsuleId: request.capsuleId,
        environment: request.environment,
        bindings: request.providerBindings,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      capsule,
    );
    let result: CapsuleInitialAuthorityResult;
    try {
      result = await this.#store.createCapsuleInitialAuthority({
        installConfig: config,
        capsule,
        initialOwnership: {
          capsuleId: capsule.id,
          // The first owner is the account that installed the app (TASK-0118
          // P9.1-c), not whoever owns the Workspace whose columns it fills.
          ownerAccountId: request.ownerAccountId ?? workspace.ownerUserId,
          ownershipEpoch: 0,
          managementState: "active",
          managementEpoch: 0,
          storageRoot: `apps/${capsule.id}`,
        },
        providerBindingSet,
        ...(expectedWorkspaceManagementAuthority
          ? { expectedWorkspaceManagementAuthority }
          : {}),
      });
    } catch (error) {
      if (error instanceof WorkspaceManagementAdmissionConflictError) {
        throw workspaceManagementAdmissionErrorFor();
      }
      throw error;
    }
    if (result.status === "source_owned_by_another_app") {
      throw new OpenTofuControllerError(
        "failed_precondition", "Source belongs to another app.",
        { reason: "source_owned_by_another_app" },
      );
    }
    if (result.status === "conflict") {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Capsule initial deployment authority conflicts with existing state",
        { reason: "capsule_initial_authority_conflict" },
      );
    }
    // An exact replay is an observation only. In particular, do not backfill
    // the default Project or append another Activity event after a Workspace
    // has entered draining; the durable store already owns the replay proof.
    if (
      result.status === "replayed" &&
      (workspaceManagementKnownStopped || workspaceManagementAuthorityMismatch)
    ) {
      const persisted = await this.#store.getCapsule(result.capsule.id);
      if (!persisted) throw new Error("Created Capsule vanished before replay readback");
      return { capsule: persisted, replayed: true };
    }
    const activity = {
      workspaceId: result.capsule.workspaceId,
      action: "capsule.created",
      targetType: "capsule",
      targetId: result.capsule.id,
      metadata: {
        name: result.capsule.name,
        environment: result.capsule.environment,
        projectId: result.capsule.projectId,
        sourceId: result.capsule.sourceId,
        origin: "git",
        initialAuthority: true,
      },
    } as const;
    if (this.#activity.recordIdempotent) {
      await this.#activity.recordIdempotent(
        `activity_capsule_initial_authority_${result.capsule.id}`,
        result.capsule.createdAt,
        activity,
      );
    } else if (result.status === "created") {
      await this.#activity.record(activity);
    }
    const persisted = await this.#store.getCapsule(result.capsule.id);
    if (!persisted) throw new Error("Created Capsule vanished before readback");
    return {
      capsule: persisted,
      replayed: result.status === "replayed",
    };
  }

  async getCapsule(id: string): Promise<Capsule> {
    return await this.#requireCapsule(id);
  }

  async getCapsulesByIds(ids: readonly string[]): Promise<readonly Capsule[]> {
    for (const id of ids) requireNonEmptyString(id, "id");
    return await this.#store.getCapsulesByIds(ids);
  }

  /**
   * Rebind one Capsule to a newly-created immutable derived InstallConfig.
   * This is a separate explicit authority transition, never an ordinary patch
   * and never hidden inside Plan creation.
   */
  async rebindInstallConfig(
    request: RebindCapsuleInstallConfigRequest,
  ): Promise<RebindCapsuleInstallConfigResponse> {
    requireNonEmptyString(request.capsuleId, "capsuleId");
    requireNonEmptyString(request.targetInstallConfigId, "targetInstallConfigId");
    requireNonEmptyString(request.actorSubject, "actorSubject");
    requireNonEmptyString(request.reason, "reason");
    requireNonEmptyString(request.requestDigest, "requestDigest");
    if (
      request.reason.trim() !== request.reason ||
      new TextEncoder().encode(request.reason).byteLength > 256 ||
      /[\u0000-\u001f\u007f]/u.test(request.reason) ||
      containsSecretLikeString(request.reason)
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "re-adoption reason must be bounded non-secret text",
      );
    }
    const before = await this.#requireCapsule(request.capsuleId);
    if (
      before.status === "uninstalled" &&
      before.installConfigId !== request.targetInstallConfigId
    ) {
      // A new execution authority during the grace period would leave the
      // finalizer's teardown Plan pinned to a superseded epoch.
      throw new OpenTofuControllerError(
        "failed_precondition",
        `capsule ${request.capsuleId} is uninstalled; cancel the uninstall first`,
        { reason: CAPSULE_UNINSTALL_REASONS.uninstalled },
      );
    }
    const management = await this.#store.getWorkspaceManagement(before.workspaceId);
    if (request.expectedWorkspaceManagementAuthority !== undefined) {
      assertWorkspaceManagementAuthorityInput(
        request.expectedWorkspaceManagementAuthority,
        before.workspaceId,
      );
    }
    const workspaceManagementKnownStopped =
      management?.workspaceId !== before.workspaceId ||
      management.managementState !== "active";
    let expectedWorkspaceManagementAuthority =
      request.expectedWorkspaceManagementAuthority ??
      (!workspaceManagementKnownStopped && management?.managementState === "active"
        ? { ...management, managementState: "active" as const }
        : undefined);
    if (
      workspaceManagementKnownStopped &&
      before.installConfigId !== request.targetInstallConfigId
    ) {
      throw new WorkspaceManagementAdmissionConflictError(before.workspaceId);
    }
    const target = await this.getInstallConfig(request.targetInstallConfigId);
    if (
      target.workspaceId !== undefined &&
      target.workspaceId !== before.workspaceId
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "target InstallConfig is not available to the Capsule Workspace",
      );
    }
    const originalAuthority = await this.#store.getInstallConfigManagementAuthority(
      target.id,
    );
    const successor =
      target.internal?.reAdoption !== undefined || originalAuthority !== undefined;
    const managementObservationOnly = workspaceManagementKnownStopped ||
      (successor && (originalAuthority === undefined ||
        originalAuthority.managementEpoch !== management?.managementEpoch));
    if (successor) {
      expectedWorkspaceManagementAuthority = originalAuthority;
      if (before.installConfigId !== target.id) {
        if (originalAuthority === undefined) {
          throw new WorkspaceManagementAdmissionConflictError(before.workspaceId);
        }
        // The caller can confirm a capture, never replace the stored one.
        assertWorkspaceManagementAdmission(
          originalAuthority,
          before.workspaceId,
          request.expectedWorkspaceManagementAuthority,
        );
        assertWorkspaceManagementAdmission(management, before.workspaceId, originalAuthority);
      }
    }
    const targetInstallConfigDigest = await stableJsonDigest(target);
    const providerBindingSetReplacement = request.providerBindingSetReplacement;
    const validatedBindingReplacement = providerBindingSetReplacement
      ? await validatedProviderBindingSetReplacement(
          providerBindingSetReplacement,
          before,
        )
      : undefined;
    const rebind = async (): Promise<CapsuleInstallConfigRebindResult> =>
      await this.#store.rebindCapsuleInstallConfig({
        capsuleId: request.capsuleId,
        targetInstallConfigId: target.id,
        ...(expectedWorkspaceManagementAuthority
          ? { expectedWorkspaceManagementAuthority }
          : {}),
        ...(validatedBindingReplacement
          ? { providerBindingSetReplacement: validatedBindingReplacement }
          : {}),
        expected: {
          ...request.expected,
          targetInstallConfigDigest,
        },
        updatedAt: this.#now().toISOString(),
      });
    const admission = this.#capsuleLifecycleAdmission;
    const operationDigest = await stableJsonDigest({
      operation: validatedBindingReplacement
        ? "capsule_deployment_intent_rebind_v1"
        : "capsule_install_config_rebind_v1",
      capsuleId: request.capsuleId,
      targetInstallConfigId: target.id,
      targetInstallConfigDigest,
      requestDigest: request.requestDigest,
      expected: request.expected,
      ...(validatedBindingReplacement
        ? {
            providerBindingSetReplacement: {
              expectedCurrentAuthorityDigest:
                validatedBindingReplacement.expectedCurrentAuthorityDigest,
              targetDigest: validatedBindingReplacement.targetDigest,
            },
          }
        : {}),
    });
    const result = admission && before.installConfigId !== target.id
      ? await admission(
          {
            capsule: before,
            holderId: `capsule-rebind_${operationDigest.slice("sha256:".length)}`,
            joinExistingHolder: true,
          },
          async () => await rebind(),
        )
      : await rebind();
    if (result.status === "not_found") {
      throw new OpenTofuControllerError(
        "not_found",
        `capsule ${request.capsuleId} not found`,
      );
    }
    if (result.status === "busy") {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Capsule has an active Run",
        { reason: "capsule_install_config_rebind_busy" },
      );
    }
    if (result.status === "conflict") {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Capsule InstallConfig authority changed before rebind",
        { reason: "capsule_install_config_rebind_conflict" },
      );
    }
    const response: RebindCapsuleInstallConfigResponse = {
      capsule: result.capsule,
      replayed: result.status === "replayed",
      targetInstallConfigDigest,
      ...(validatedBindingReplacement
        ? {
            targetProviderBindingSetDigest:
              validatedBindingReplacement.targetDigest,
          }
        : {}),
    };
    // Exact observation cannot acquire a new lifecycle holder or backfill
    // Activity after its management epoch has ended, even if active again.
    if (result.status === "replayed" && managementObservationOnly) {
      return response;
    }
    const activity = {
      workspaceId: result.capsule.workspaceId,
      action: "capsule.install_config_rebound",
      targetType: "capsule",
      targetId: result.capsule.id,
      metadata: {
        actorSubject: request.actorSubject,
        reason: request.reason,
        previousInstallConfigId: request.expected.installConfigId,
        previousInstallConfigDigest: request.expected.installConfigDigest,
        targetInstallConfigId: target.id,
        targetInstallConfigDigest,
        requestDigest: request.requestDigest,
        ...(validatedBindingReplacement
          ? {
              previousProviderBindingSetAuthorityDigest:
                validatedBindingReplacement.expectedCurrentAuthorityDigest,
              targetProviderBindingSetDigest:
                validatedBindingReplacement.targetDigest,
            }
          : {}),
      },
    } as const;
    if (this.#activity.recordIdempotent) {
      await this.#activity.recordIdempotent(
        `activity_capsule_install_config_rebind_${target.id}`,
        result.capsule.updatedAt,
        activity,
      );
    } else if (result.status === "updated") {
      await this.#activity.record(activity);
    }
    return response;
  }

  async listCapsules(workspaceId: string): Promise<readonly Capsule[]> {
    requireNonEmptyString(workspaceId, "workspaceId");
    return await this.#store.listCapsules(workspaceId);
  }

  /** With `viewer`, apps the viewer may not see are excluded in the store query. */
  async listCapsulesPage(
    workspaceId: string,
    params: CapsuleListPageParams,
    viewer?: AppListViewer,
  ): Promise<Page<Capsule>> {
    requireNonEmptyString(workspaceId, "workspaceId");
    return await this.#store.listCapsulesPage(workspaceId, params, viewer);
  }

  /**
   * Patches the lifecycle status of a Capsule. Other ledger cursors
   * (currentStateVersionId / currentStateGeneration / currentOutputId) are owned
   * by the apply pipeline through the guarded `patchCapsule` store accessor
   * and are not exposed here.
   */
  async patchCapsuleStatus(
    id: string,
    status: CapsuleStatus,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<Capsule> {
    if (status === "destroyed") {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "destroyed status requires provider destroy or unapplied Capsule abandonment",
      );
    }
    if (status === "uninstalled") {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "uninstalled status is entered only through a scheduled uninstall",
      );
    }
    const suppliedAuthority = expectedWorkspaceManagementAuthority === undefined
      ? undefined
      : { ...expectedWorkspaceManagementAuthority };
    const prepared = await this.#prepareCapsuleLifecycle(id, suppliedAuthority);
    if (prepared.capsule.status === "uninstalled") {
      // The grace state carries a schedule and finalizer progress that a bare
      // status write would orphan. Cancelling is the only way back.
      throw new OpenTofuControllerError(
        "failed_precondition",
        `capsule ${id} is uninstalled; cancel the uninstall instead`,
        { reason: CAPSULE_UNINSTALL_REASONS.uninstalled },
      );
    }
    return await this.#updateCapsuleLifecycle(
      prepared,
      {
        kind: "status",
        status,
        expectedWorkspaceManagementAuthority:
          prepared.expectedWorkspaceManagementAuthority,
      },
    );
  }

  /**
   * Stage one of a two-stage uninstall: parks an applied Capsule in
   * `uninstalled` until the grace period ends. Nothing is torn down here; the
   * scheduled finalizer does that later and the owner may cancel until then.
   * Replaying the request for an already uninstalled Capsule returns it
   * unchanged with its original schedule.
   */
  async scheduleCapsuleUninstall(
    id: string,
    options: {
      readonly actor?: string;
      readonly requester?: import("takosumi-contract/capsules").CapsuleUninstallRequester;
      readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
    } = {},
  ): Promise<Capsule> {
    const requester = options.requester === undefined ? undefined : structuredClone(options.requester);
    if (requester && (!requester.subject.trim() ||
      (options.actor !== undefined && options.actor !== requester.subject))) {
      throw new OpenTofuControllerError("invalid_argument", "Uninstall requester must match the authenticated actor.");
    }
    if (requester?.grant?.kind === "oauth-access-token") {
      // Finalization pins this exact grant; refreshing cannot renew it. Even
      // zero grace does not guarantee background dispatch before token expiry.
      // Keep this at the shared admission boundary so every scheduling route
      // rejects before parking the Capsule or recording a reservation.
      throw new OpenTofuControllerError(
        "failed_precondition",
        "OAuth access tokens cannot schedule uninstall. Use an Accounts session or a PAT that remains valid through finalization.",
        { reason: CAPSULE_UNINSTALL_REASONS.oauthUnsupported },
      );
    }
    const suppliedAuthority =
      options.expectedWorkspaceManagementAuthority === undefined
        ? undefined
        : { ...options.expectedWorkspaceManagementAuthority };
    const prepared = await this.#prepareCapsuleLifecycle(id, suppliedAuthority);
    const schedule = async (): Promise<Capsule> => {
      const current = prepared.capsule;
      if (current.status === "uninstalled") return current;
      const refusal = await capsuleUninstallScheduleRefusal(
        current,
        () => this.#store.getCapsuleRuntimeSafety(id),
      );
      if (refusal) {
        throw new OpenTofuControllerError("failed_precondition", refusal.message, {
          reason: refusal.reason,
        });
      }
      if (!isUninstallRestorableStatus(current.status)) {
        throw new Error("uninstall schedule admission accepted a non-restorable status");
      }
      const uninstall = scheduledUninstallRecord({
        id: this.#newId("uninstall"),
        previous: current.uninstall,
        previousStatus: current.status,
        now: this.#now(),
        graceMs: uninstallGraceMs(this.#uninstallGraceDays),
        requester,
      });
      if (requester?.grant?.kind === "personal-access-token") {
        let validAtDeadline = false;
        try {
          // Check the same candidate that the CAS will persist, after lifecycle
          // admission. Accounts validates with expiresAt > validAtMs, so check
          // the millisecond before the inclusive six-hour expiry threshold.
          // No caller-supplied expiry or current-time check proves the pinned
          // PAT can authorize this future reservation.
          validAtDeadline = await this.#validateUninstallRequesterAt?.(
            requester,
            current.workspaceId,
            Date.parse(uninstall.scheduledDestroyAt) +
              UNINSTALL_PAT_EXPIRY_MARGIN_MS - 1,
          ) === true;
        } catch {
          // Accounts backend errors may include credentials; expose only the
          // stable refusal, and leave Capsule state and Activity untouched.
        }
        if (!validAtDeadline) {
          throw new OpenTofuControllerError(
            "failed_precondition",
            "PAT authorization could not be confirmed through the uninstall deadline and six-hour safety margin. Use an Accounts session or a PAT that remains valid for at least six hours after the scheduled finalization deadline.",
            { reason: CAPSULE_UNINSTALL_REASONS.patDeadlineUnverified },
          );
        }
      }
      if (requester?.managementAuthority === "app" || requester?.managementAuthority === "app-and-workspace") {
        const reason = await scheduledUninstallManagementFailure(
          this.#store, { ...current, uninstall }, this.#appOwnership,
        );
        if (reason) throw new OpenTofuControllerError(
          "failed_precondition", "Uninstall management authority changed before admission.", { reason },
        );
      }
      const updated = await this.#updateCapsuleLifecycle(prepared, {
        kind: "uninstall",
        status: "uninstalled",
        uninstall,
        expectedUninstallRevision: current.uninstall?.revision,
        expectedWorkspaceManagementAuthority:
          prepared.expectedWorkspaceManagementAuthority,
      });
      await this.#activity.record({
        workspaceId: updated.workspaceId,
        ...(options.actor ? { actorId: options.actor } : {}),
        action: "capsule.uninstall_scheduled",
        targetType: "capsule",
        targetId: updated.id,
        metadata: {
          name: updated.name,
          environment: updated.environment,
          uninstallId: uninstall.id,
          scheduledDestroyAt: uninstall.scheduledDestroyAt,
          graceDays: this.#uninstallGraceDays,
        },
      });
      return updated;
    };
    const admission = this.#capsuleLifecycleAdmission;
    return admission
      ? await admission(
          {
            capsule: structuredClone(prepared.capsule),
            holderId: this.#newId("capsule-uninstall"),
          },
          () => schedule(),
        )
      : await schedule();
  }

  /**
   * Cancels a scheduled uninstall during its grace period and returns the
   * Capsule to the status it had. Refused once the finalizer has approved the
   * teardown. Replaying a cancel that already took effect returns the Capsule.
   */
  async cancelCapsuleUninstall(
    id: string,
    options: {
      readonly actor?: string;
      readonly expectedUninstallId?: string;
      readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
    } = {},
  ): Promise<Capsule> {
    const expectedUninstallId = options.expectedUninstallId;
    const suppliedAuthority =
      options.expectedWorkspaceManagementAuthority === undefined
        ? undefined
        : { ...options.expectedWorkspaceManagementAuthority };
    const prepared = await this.#prepareCapsuleLifecycle(id, suppliedAuthority);
    const cancel = async (): Promise<Capsule> => {
      const current = prepared.capsule;
      const record = current.uninstall;
      if (expectedUninstallId !== undefined && record?.id !== expectedUninstallId) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "The uninstall reservation changed.",
          { reason: CAPSULE_UNINSTALL_REASONS.reservationChanged },
        );
      }
      if (
        (current.status !== "uninstalled" || record === undefined) &&
        record?.phase === "cancelled" &&
        current.status === record.previousStatus
      ) {
        return current;
      }
      // A teardown that is queued or running (including one the owner started
      // with "delete now") cannot be undone by restoring the status.
      const refusal = await capsuleUninstallCancelRefusal(
        current,
        () => this.#store.getCapsuleRuntimeSafety(id),
      );
      if (refusal || record === undefined) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          refusal?.message ?? `capsule ${id} is not uninstalled`,
          { reason: refusal?.reason ?? CAPSULE_UNINSTALL_REASONS.notUninstalled },
        );
      }
      const uninstall = advancedUninstallRecord(record, {
        phase: "cancelled",
        cancelledAt: this.#now().toISOString(),
      });
      const updated = await this.#updateCapsuleLifecycle(prepared, {
        kind: "uninstall",
        status: record.previousStatus,
        uninstall,
        expectedUninstallRevision: record.revision,
        expectedWorkspaceManagementAuthority:
          prepared.expectedWorkspaceManagementAuthority,
      });
      await this.#activity.record({
        workspaceId: updated.workspaceId,
        ...(options.actor ? { actorId: options.actor } : {}),
        action: "capsule.uninstall_cancelled",
        targetType: "capsule",
        targetId: updated.id,
        metadata: {
          name: updated.name,
          environment: updated.environment,
          uninstallId: record.id,
        },
      });
      if (record.destroyPlanRunId && this.#uninstallCancellationCleanup) {
        try {
          await this.#uninstallCancellationCleanup(record.destroyPlanRunId);
        } catch {
          // The cancel already committed. An approved Plan may remain in the
          // ledger, but Apply admission rejects its stale uninstall identity.
        }
      }
      return updated;
    };
    const admission = this.#capsuleLifecycleAdmission;
    return admission
      ? await admission(
          {
            capsule: structuredClone(prepared.capsule),
            holderId: this.#newId("capsule-uninstall-cancel"),
          },
          () => cancel(),
        )
      : await cancel();
  }

  /**
   * Internal finalizer step: records evidence or progress on the exact
   * uninstall revision the caller observed. A cancel, a newer request, or a
   * concurrent finalizer step makes this fail with the lifecycle-busy reason
   * and changes nothing. Never reachable from a public route.
   */
  async advanceCapsuleUninstall(
    id: string,
    expected: { readonly uninstallId: string; readonly revision: number },
    changes: Parameters<typeof advancedUninstallRecord>[1],
  ): Promise<Capsule> {
    if (changes.phase === "cancelled") {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "an uninstall is cancelled only through the cancel operation",
      );
    }
    const prepared = await this.#prepareCapsuleLifecycle(id);
    const current = prepared.capsule;
    const record = current.uninstall;
    if (
      current.status !== "uninstalled" ||
      record === undefined ||
      record.id !== expected.uninstallId ||
      record.revision !== expected.revision ||
      record.phase === "cancelled"
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `capsule ${id} uninstall changed before the update`,
        { reason: CAPSULE_LIFECYCLE_BUSY_REASON },
      );
    }
    return await this.#updateCapsuleLifecycle(prepared, {
      kind: "uninstall",
      status: "uninstalled",
      uninstall: advancedUninstallRecord(record, changes),
      expectedUninstallRevision: record.revision,
      expectedWorkspaceManagementAuthority:
        prepared.expectedWorkspaceManagementAuthority,
    });
  }

  /** Toggles the auto-update opt-in (see {@link Capsule.autoUpdate}). */
  async setCapsuleAutoUpdate(
    id: string,
    enabled: boolean,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<Capsule> {
    const suppliedAuthority = expectedWorkspaceManagementAuthority === undefined
      ? undefined
      : { ...expectedWorkspaceManagementAuthority };
    const prepared = await this.#prepareCapsuleLifecycle(id, suppliedAuthority);
    const updated = await this.#updateCapsuleLifecycle(
      prepared,
      {
        kind: "auto-update",
        enabled,
        expectedWorkspaceManagementAuthority:
          prepared.expectedWorkspaceManagementAuthority,
      },
    );
    await this.#activity.record({
      workspaceId: updated.workspaceId,
      action: enabled
        ? "capsule.auto_update_enabled"
        : "capsule.auto_update_disabled",
      targetType: "capsule",
      targetId: updated.id,
      metadata: { name: updated.name, environment: updated.environment },
    });
    return updated;
  }

  /**
   * Abandons a Capsule that never reached a successful apply. This is not a
   * destroy operation: no remote resources are claimed to have been torn down.
   * It only closes the local ledger row and its provider bindings. Retired
   * public-host reservation rows remain untouched until operator inventory can
   * prove that deleting that historical authority is safe.
   */
  async abandonUnappliedCapsule(
    id: string,
    reason: string,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<Capsule> {
    const suppliedAuthority = expectedWorkspaceManagementAuthority === undefined
      ? undefined
      : { ...expectedWorkspaceManagementAuthority };
    // Terminal cleanup is retryable after Workspace management stops. It does
    // not reopen the Capsule or admit a new lifecycle mutation.
    const existing = await this.#requireCapsule(id);
    if (existing.status === "destroyed") {
      const runtimeSafety = await this.#store.getCapsuleRuntimeSafety(existing.id);
      if (runtimeSafety || existing.currentStateVersionId || existing.currentStateGeneration > 0) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `capsule ${id} has runtime state and must use the destroy flow`,
          { reason: CAPSULE_RUNTIME_STATE_PRESENT_REASON },
        );
      }
      await this.#revokeCapsuleInterfaceLinks?.(existing.workspaceId, existing.id);
      await this.#retireAbandonedSource(existing);
      return existing;
    }
    const prepared = await this.#prepareCapsuleLifecycle(id, suppliedAuthority);
    const abandon = async (): Promise<Capsule> => {
      const current = prepared.capsule;
      const runtimeSafety = await this.#store.getCapsuleRuntimeSafety(current.id);
      if (runtimeSafety) {
        // Any durable runtime evidence proves that provider work reached a
        // lifecycle boundary, even when the committed StateVersion is missing
        // or corrupt. Keep the ledger row recoverable rather than converting
        // known or uncertain runtime effects into a false no-state abandonment.
        throw new OpenTofuControllerError(
          "failed_precondition",
          `capsule ${current.id} runtime safety does not permit abandonment`,
          { reason: CAPSULE_RUNTIME_STATE_PRESENT_REASON },
        );
      }
      if (
        current.currentStateVersionId ||
        current.currentStateGeneration > 0
      ) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `capsule ${id} has applied state and must use the destroy flow`,
        );
      }
      const result = await this.#store.commitCapsuleAbandonment({
        capsuleId: current.id,
        expected: {
          ...capsuleLifecycleExpected(
            current,
            prepared.executionAuthorityEpoch,
          ),
          workspaceId: current.workspaceId,
          environment: current.environment,
        },
        expectedWorkspaceManagementAuthority:
          prepared.expectedWorkspaceManagementAuthority,
        updatedAt: this.#now().toISOString(),
      });
      if (result.kind === "not-found") {
        throw new OpenTofuControllerError(
          "not_found",
          `capsule ${current.id} not found`,
        );
      }
      if (result.kind === "conflict") {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `capsule ${current.id} lifecycle changed or has runtime work before abandonment`,
          { reason: CAPSULE_LIFECYCLE_BUSY_REASON },
        );
      }
      const updated = result.capsule;
      await this.#revokeCapsuleInterfaceLinks?.(updated.workspaceId, updated.id);
      if (result.kind === "unchanged") {
        await this.#retireAbandonedSource(updated);
        return updated;
      }
      await this.#activity.record({
        workspaceId: updated.workspaceId,
        action: "capsule.abandoned",
        targetType: "capsule",
        targetId: updated.id,
        metadata: {
          name: updated.name,
          environment: updated.environment,
          reason,
        },
      });
      await this.#retireAbandonedSource(updated);
      return updated;
    };
    const admission = this.#capsuleLifecycleAdmission;
    return admission
      ? await admission(
          {
            capsule: structuredClone(prepared.capsule),
            holderId: this.#newId("capsule-abandon"),
          },
          () => abandon(),
        )
      : await abandon();
  }

  async #retireAbandonedSource(capsule: Capsule): Promise<void> {
    if (!this.#retireOwnedSource) return;
    try {
      await this.#retireOwnedSource(capsule.sourceId, "capsule abandoned before apply");
    } catch (error) {
      console.warn("capsule.abandon_source_retirement_failed", {
        capsuleId: capsule.id,
        errorName: error instanceof Error ? error.name : "unknown",
      });
    }
  }

  // --- InstallConfig (§11) --------------------------------------------------

  async putInstallConfig(config: InstallConfig): Promise<InstallConfig> {
    requireNonEmptyString(config.id, "id");
    requireNonEmptyString(config.name, "name");
    validateInstallConfigInternal(config);
    if (config.sourceSelector) {
      validateInstallConfigSourceSelector(config.sourceSelector);
    }
    if (config.sourceBuild) validateSourceBuild(config.sourceBuild);
    validateLifecycleActions(config);
    materializeInstallContextVariables(config.installContextVariableMapping, {
      workspaceId: "workspace-validation",
      capsuleId: "capsule-validation",
    });
    const configWorkspaceId = config.workspaceId;
    if (configWorkspaceId !== undefined) {
      const workspace = await this.#store.getWorkspace(configWorkspaceId);
      if (!workspace) {
        throw new OpenTofuControllerError(
          "invalid_argument",
          "workspace does not exist",
        );
      }
      // SECURITY (lifecycle-action self-authorization): `validateLifecycleActions`
      // checks the actions against the policy carried by the SAME write, so any
      // caller allowed to update a Workspace-owned config could widen
      // `policy.lifecycleActions` and install the actions it just authorized in
      // one call — including `executor: "operator"` commands, which the release
      // activator hands to the operator webhook with the operator bearer token.
      // Keep the stored policy as the ceiling for every internal
      // Workspace-owned update: a replacement may narrow it, never widen it.
      // The public Capsule-config PATCH is retired; the remaining operator
      // template PATCH accepts only unattached configs without workspaceId.
      const stored = await this.#store.getInstallConfig(config.id);
      if (stored) assertLifecycleActionsNotEscalated(stored, config);
    }
    validateCapsuleInterfaceBlueprints(config.interfaceBlueprints ?? []);
    validateCapsuleRequiredInterfaces(config.requiredInterfaces ?? []);
    return await this.#store.putInstallConfig(config);
  }

  async createInstallConfigIfAbsent(
    config: InstallConfig,
    expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
  ): Promise<boolean> {
    requireNonEmptyString(config.id, "id");
    requireNonEmptyString(config.name, "name");
    validateInstallConfigInternal(config);
    if (config.sourceSelector) {
      validateInstallConfigSourceSelector(config.sourceSelector);
    }
    if (config.sourceBuild) validateSourceBuild(config.sourceBuild);
    validateLifecycleActions(config);
    materializeInstallContextVariables(config.installContextVariableMapping, {
      workspaceId: "workspace-validation",
      capsuleId: "capsule-validation",
    });
    validateCapsuleInterfaceBlueprints(config.interfaceBlueprints ?? []);
    validateCapsuleRequiredInterfaces(config.requiredInterfaces ?? []);
    const workspaceId = config.workspaceId;
    if (expectedWorkspaceManagementAuthority !== undefined) {
      if (workspaceId === undefined) {
        throw new TypeError(
          "Workspace-neutral InstallConfig cannot carry Workspace management authority",
        );
      }
      assertWorkspaceManagementAuthorityInput(
        expectedWorkspaceManagementAuthority,
        workspaceId,
      );
    }
    let authority = expectedWorkspaceManagementAuthority;
    if (config.internal?.reAdoption !== undefined && authority === undefined) {
      // A successor was prepared before this call. Omission cannot approve it
      // with a fresh epoch; an already stored id remains observation-only.
      if (await this.#store.getInstallConfig(config.id)) return false;
      throw new WorkspaceManagementAdmissionConflictError(workspaceId ?? "");
    }
    if (workspaceId !== undefined) {
      if (authority === undefined) {
        // In-process callers may start preparation here. Accounts callers
        // pass their earlier capture; never refresh that supplied authority.
        const management = await this.#store.getWorkspaceManagement(workspaceId);
        if (
          management?.workspaceId !== workspaceId ||
          management.managementState !== "active"
        ) {
          // Existing ids are observations, not permission to finish a rebind.
          // Known-stopped preparation must not become active through a later
          // read if management changes while the canonical row is looked up.
          if (await this.#store.getInstallConfig(config.id)) return false;
          throw new WorkspaceManagementAdmissionConflictError(workspaceId);
        }
        authority = {
          workspaceId,
          managementState: "active",
          managementEpoch: management.managementEpoch,
        };
      }
      if (!(await this.#store.getWorkspace(workspaceId))) {
        throw new OpenTofuControllerError(
          "invalid_argument",
          "workspace does not exist",
        );
      }
    }
    return await this.#store.createInstallConfigIfAbsent(config, authority);
  }

  /** Internal continuation of sealed preparation, not a public config field. */
  async requireInstallConfigManagementAuthority(
    id: string,
    expected?: WorkspaceManagementAuthority,
  ): Promise<WorkspaceManagementAuthority> {
    const config = await this.getInstallConfig(id);
    const original = await this.#store.getInstallConfigManagementAuthority(id);
    if (config.workspaceId === undefined || original === undefined) {
      throw new WorkspaceManagementAdmissionConflictError(config.workspaceId ?? "");
    }
    assertWorkspaceManagementAdmission(original, config.workspaceId, expected);
    assertWorkspaceManagementAdmission(
      await this.#store.getWorkspaceManagement(config.workspaceId),
      config.workspaceId,
      original,
    );
    return original;
  }

  async getCapsuleExecutionAuthorityEpoch(
    capsuleId: string,
  ): Promise<number> {
    await this.#requireCapsule(capsuleId);
    const epoch = await this.#store.getCapsuleExecutionAuthorityEpoch(capsuleId);
    if (epoch === undefined) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Capsule execution authority is unavailable",
      );
    }
    return epoch;
  }

  /**
   * Derives the value-free receipt for the latest decisive failed Apply only.
   * Raw Run/StateVersion/Output rows stay inside Core; stores re-read them again
   * during the final pointer/epoch CAS.
   */
  async getInstallConfigReAdoptionRecoveryProof(
    capsuleId: string,
  ): Promise<InstallConfigCommittedPostApplyRecoveryProof | undefined> {
    const capsule = await this.#requireCapsule(capsuleId);
    const runtimeSafety = await this.#store.getCapsuleRuntimeSafety(capsule.id);
    if (
      runtimeSafety?.phase !== "unknown" ||
      runtimeSafety.runType !== "apply" ||
      capsule.currentStateVersionId === undefined ||
      capsule.currentOutputId === undefined
    ) {
      return undefined;
    }
    const [failedApplyRun, stateVersion, output] = await Promise.all([
      this.#store.getApplyRun(runtimeSafety.runId),
      this.#store.getStateVersion(capsule.currentStateVersionId),
      this.#store.getOutput(capsule.currentOutputId),
    ]);
    if (!failedApplyRun || !stateVersion || !output) return undefined;
    return await deriveCommittedPostApplyRecoveryProof(capsule, {
      failedApplyRun,
      stateVersion,
      output,
    });
  }

  /**
   * Apply a versioned, operator-selected mutable contribution to one exact
   * InstallConfig row. The caller chooses the target id explicitly; this
   * method never discovers a repository asset or selects a release.
   */
  async applyInstallConfigPatch(
    id: string,
    value: unknown,
  ): Promise<InstallConfig> {
    const patch = parseInstallConfigPatchV1(value);
    const current = await this.getInstallConfig(id);
    const genericOpenTofuConfig =
      current.internal?.genericOpenTofuVariableContractDigest !== undefined ||
      current.internal?.genericOpenTofuSourceSnapshotId !== undefined;
    const repositoryConfig =
      current.internal?.repositoryInstallUxDigest !== undefined ||
      current.internal?.sourceSnapshotId !== undefined;
    if (
      current.workspaceId !== undefined ||
      genericOpenTofuConfig ||
      repositoryConfig ||
      current.internal?.migrationRestore !== undefined ||
      current.internal?.reAdoption !== undefined
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Only an unattached Workspace-neutral InstallConfig template may be patched.",
        { reason: INSTALL_CONFIG_IN_USE_REASON },
      );
    }
    const nextPolicy = patchPolicy(current.policy, patch);
    const replacement: InstallConfig = {
      ...current,
      ...(hasOwn(patch, "variableMapping")
        ? { variableMapping: patch.variableMapping! }
        : {}),
      ...(hasOwn(patch, "variablePresentation")
        ? { variablePresentation: patch.variablePresentation! }
        : {}),
      ...(hasOwn(patch, "installExperience")
        ? { installExperience: patch.installExperience! }
        : {}),
      ...(hasOwn(patch, "outputAllowlist")
        ? { outputAllowlist: patch.outputAllowlist! }
        : {}),
      ...(hasOwn(patch, "interfaceBlueprints")
        ? { interfaceBlueprints: patch.interfaceBlueprints! }
        : {}),
      ...(hasOwn(patch, "lifecycleActions")
        ? { lifecycleActions: patch.lifecycleActions! }
        : {}),
      policy: nextPolicy,
      updatedAt: this.#now().toISOString(),
    };
    validateInstallConfigInternal(replacement);
    if (replacement.sourceSelector) {
      validateInstallConfigSourceSelector(replacement.sourceSelector);
    }
    if (replacement.sourceBuild) validateSourceBuild(replacement.sourceBuild);
    validateLifecycleActions(replacement);
    materializeInstallContextVariables(
      replacement.installContextVariableMapping,
      {
        workspaceId: "workspace-validation",
        capsuleId: "capsule-validation",
      },
    );
    validateCapsuleInterfaceBlueprints(replacement.interfaceBlueprints ?? []);
    validateCapsuleRequiredInterfaces(replacement.requiredInterfaces ?? []);
    if (
      !(await this.#store.replaceUnreferencedSharedInstallConfig(
        current,
        replacement,
      ))
    ) {
      if (!(await this.#store.getInstallConfig(id))) {
        throw new OpenTofuControllerError(
          "not_found",
          `install config ${id} not found`,
        );
      }
      throw new OpenTofuControllerError(
        "failed_precondition",
        "Only an unattached Workspace-neutral InstallConfig template may be patched.",
        { reason: INSTALL_CONFIG_IN_USE_REASON },
      );
    }
    return replacement;
  }

  async getInstallConfig(id: string): Promise<InstallConfig> {
    requireNonEmptyString(id, "id");
    const config = await this.#store.getInstallConfig(id);
    if (!config) {
      throw new OpenTofuControllerError(
        "not_found",
        `install config ${id} not found`,
      );
    }
    return config;
  }

  async getInstallConfigsByIds(
    ids: readonly string[],
  ): Promise<readonly InstallConfig[]> {
    for (const id of ids) requireNonEmptyString(id, "id");
    return await this.#store.getInstallConfigsByIds(ids);
  }

  async listInstallConfigs(
    workspaceId?: string,
    options: { readonly includeInternal?: boolean } = {},
  ): Promise<readonly InstallConfig[]> {
    const configs = await this.#store.listInstallConfigs(workspaceId);
    return options.includeInternal
      ? configs
      : configs.filter(isSelectableInstallConfig);
  }

  async listSharedInstallConfigs(
    options: { readonly includeInternal?: boolean } = {},
  ): Promise<readonly InstallConfig[]> {
    const configs = await this.#store.listSharedInstallConfigs();
    return options.includeInternal
      ? configs
      : configs.filter(isSelectableInstallConfig);
  }

  async listInstallConfigsPage(
    workspaceId: string,
    params: PageParams,
    options: { readonly includeInternal?: boolean } = {},
  ): Promise<Page<InstallConfig>> {
    requireNonEmptyString(workspaceId, "workspaceId");
    return filterInstallConfigPage(
      await this.#store.listInstallConfigsPage(workspaceId, params),
      options.includeInternal === true,
    );
  }

  async listSharedInstallConfigsPage(
    params: PageParams,
    options: { readonly includeInternal?: boolean } = {},
  ): Promise<Page<InstallConfig>> {
    return filterInstallConfigPage(
      await this.#store.listSharedInstallConfigsPage(params),
      options.includeInternal === true,
    );
  }

  /**
   * Bounded keyset page over the shared + one-Workspace union. Each exact
   * scope is paged in the durable store; the service only merges at most
   * `limit + 1` visible candidates from either side.
   */
  async listInstallConfigUnionPage(
    workspaceId: string | undefined,
    params: PageParams,
    options: {
      readonly view?: "all" | "store";
      readonly includeInternal?: boolean;
    } = {},
  ): Promise<Page<InstallConfig>> {
    if (workspaceId !== undefined) {
      requireNonEmptyString(workspaceId, "workspaceId");
    }
    const limit = clampPageLimit(params.limit);
    const visible = (config: InstallConfig): boolean => {
      if (!options.includeInternal && !isSelectableInstallConfig(config)) {
        return false;
      }
      return options.view !== "store" || isStoreInstallConfig(config);
    };
    const loads: Array<(page: PageParams) => Promise<Page<InstallConfig>>> = [
      (page) => this.#store.listSharedInstallConfigsPage(page),
    ];
    if (workspaceId !== undefined && options.view !== "store") {
      loads.push((page) =>
        this.#store.listInstallConfigsPage(workspaceId, page),
      );
    }
    const candidates = await Promise.all(
      loads.map((load) =>
        collectVisibleInstallConfigCandidates(
          load,
          params.cursor,
          limit + 1,
          visible,
        ),
      ),
    );
    return pageFromProbe(candidates.flat().sort(compareInstallConfigs), limit);
  }

  async getProviderBindingSetByCapsule(
    capsuleId: string,
    environment: string,
  ): Promise<ProviderBindingSet | undefined> {
    requireNonEmptyString(capsuleId, "capsuleId");
    requireNonEmptyString(environment, "environment");
    const capsule = await this.#requireCapsule(capsuleId);
    if (capsule.status === "destroyed") return undefined;
    return await this.#store.getProviderBindingSetByCapsule(
      capsuleId,
      environment,
    );
  }

  /**
   * Resolve the already durable default Project without creating one. This is
   * used only after the captured Workspace-management authority is known to be
   * stopped, where creating a new Project would be an unguarded side effect on
   * an exact initial-authority replay.
   */
  async #readExistingDefaultProject(workspaceId: string): Promise<Project> {
    const projectId = defaultProjectId(workspaceId);
    const byId = await this.#store.getProject(projectId);
    if (byId) return byId;
    const bySlug = await this.#store.getProjectBySlug(
      workspaceId,
      DEFAULT_PROJECT_SLUG,
    );
    if (bySlug) return bySlug;
    throw workspaceManagementAdmissionErrorFor();
  }

  async #requireCapsule(id: string): Promise<Capsule> {
    requireNonEmptyString(id, "id");
    const capsule = await this.#store.getCapsule(id);
    if (!capsule) {
      throw new OpenTofuControllerError("not_found", `capsule ${id} not found`);
    }
    return capsule;
  }

  /**
   * Captures the complete lifecycle revision in the direct-command order:
   * execution epoch, authoritative Capsule value, then Workspace-management
   * admission. A caller-supplied Workspace tuple is validated against the
   * current row but is never refreshed to the row's later epoch.
   */
  async #prepareCapsuleLifecycle(
    id: string,
    suppliedAuthority?: WorkspaceManagementAuthority,
  ): Promise<PreparedCapsuleLifecycle> {
    requireNonEmptyString(id, "id");
    const executionAuthorityEpoch =
      await this.#store.getCapsuleExecutionAuthorityEpoch(id);
    if (executionAuthorityEpoch === undefined) {
      throw new OpenTofuControllerError(
        "not_found",
        `capsule ${id} not found`,
      );
    }
    const capsule = structuredClone(await this.#requireCapsule(id));
    const workspaceManagement = await this.#store.getWorkspaceManagement(
      capsule.workspaceId,
    );
    let expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
    try {
      if (suppliedAuthority !== undefined) {
        assertWorkspaceManagementAuthorityInput(
          suppliedAuthority,
          capsule.workspaceId,
        );
        assertWorkspaceManagementAdmission(
          workspaceManagement,
          capsule.workspaceId,
          suppliedAuthority,
        );
        expectedWorkspaceManagementAuthority = { ...suppliedAuthority };
      } else {
        const active = assertWorkspaceManagementAdmission(
          workspaceManagement,
          capsule.workspaceId,
        );
        expectedWorkspaceManagementAuthority = {
          workspaceId: active.workspaceId,
          managementState: "active",
          managementEpoch: active.managementEpoch,
        };
      }
    } catch (error) {
      if (error instanceof WorkspaceManagementAdmissionConflictError) {
        throw workspaceManagementAdmissionErrorFor();
      }
      throw error;
    }
    return {
      capsule,
      executionAuthorityEpoch,
      expectedWorkspaceManagementAuthority,
    };
  }

  async #updateCapsuleLifecycle(
    prepared: PreparedCapsuleLifecycle,
    mutation: CapsuleLifecycleMutation,
  ): Promise<Capsule> {
    const result = await this.#store.updateCapsuleLifecycle({
      capsuleId: prepared.capsule.id,
      expected: capsuleLifecycleExpected(
        prepared.capsule,
        prepared.executionAuthorityEpoch,
      ),
      mutation,
      updatedAt: this.#now().toISOString(),
    });
    if (result.kind === "updated") return result.capsule;
    if (result.kind === "not-found") {
      throw new OpenTofuControllerError(
        "not_found",
        `capsule ${prepared.capsule.id} not found`,
      );
    }
    throw new OpenTofuControllerError(
      "failed_precondition",
      `capsule ${prepared.capsule.id} lifecycle changed before the update`,
      { reason: CAPSULE_LIFECYCLE_BUSY_REASON },
    );
  }
}

function filterInstallConfigPage(
  page: Page<InstallConfig>,
  includeInternal: boolean,
): Page<InstallConfig> {
  if (includeInternal) return page;
  return {
    items: page.items.filter(isSelectableInstallConfig),
    ...(page.nextCursor ? { nextCursor: page.nextCursor } : {}),
  };
}

async function collectVisibleInstallConfigCandidates(
  load: (params: PageParams) => Promise<Page<InstallConfig>>,
  initialCursor: string | undefined,
  target: number,
  visible: (config: InstallConfig) => boolean,
): Promise<readonly InstallConfig[]> {
  const rows: InstallConfig[] = [];
  let cursor = initialCursor;
  do {
    const page = await load({
      limit: Math.min(DEFAULT_PAGE_LIMIT, Math.max(1, target - rows.length)),
      ...(cursor ? { cursor } : {}),
    });
    rows.push(...page.items.filter(visible));
    cursor = page.nextCursor;
  } while (rows.length < target && cursor !== undefined);
  return rows;
}

function compareInstallConfigs(a: InstallConfig, b: InstallConfig): number {
  return a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id);
}

function isStoreInstallConfig(config: InstallConfig): boolean {
  return config.workspaceId === undefined && config.store?.source !== undefined;
}

function patchPolicy(
  policy: InstallConfig["policy"],
  patch: InstallConfigPatchV1,
): InstallConfig["policy"] {
  if (!hasOwn(patch, "lifecycleActionPolicy")) return policy;
  if (patch.lifecycleActionPolicy !== null) {
    return { ...policy, lifecycleActions: patch.lifecycleActionPolicy };
  }
  const { lifecycleActions: _lifecycleActions, ...remaining } = policy;
  return remaining;
}

function hasOwn(value: object, key: PropertyKey): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

/**
 * Rejects any update to a Workspace-owned InstallConfig that gives its
 * lifecycle actions more authority than the stored row already had. The
 * operator-authored shared config the row was cloned from stays the ceiling;
 * narrowing (or leaving the actions and policy untouched) is always allowed.
 */
function assertLifecycleActionsNotEscalated(
  stored: InstallConfig,
  next: InstallConfig,
): void {
  assertLifecycleActionPolicyNotWidened(stored, next);
  // The policy ceiling alone is not enough: a row that legitimately inherited
  // `allowedExecutors: ["operator"]` would otherwise let the Workspace rewrite
  // the operator command itself, and an operator action is executed by the
  // operator's own release-activation webhook. Operator-executor actions on a
  // Workspace-owned config may therefore only be inherited verbatim or removed.
  const storedOperatorActions = new Set(
    (stored.lifecycleActions ?? [])
      .filter((action) => action.executor === "operator")
      .map(canonicalLifecycleActionKey),
  );
  for (const action of next.lifecycleActions ?? []) {
    if (action.executor !== "operator") continue;
    if (!storedOperatorActions.has(canonicalLifecycleActionKey(action))) {
      throw new OpenTofuControllerError(
        "permission_denied",
        `lifecycleActions.${action.id} runs with operator authority and cannot be authored on a Workspace-owned install config`,
      );
    }
  }
}

function canonicalLifecycleActionKey(
  action: InstallConfigLifecycleAction,
): string {
  return JSON.stringify(action, (_key, value: unknown) =>
    value !== null && typeof value === "object" && !Array.isArray(value)
      ? Object.fromEntries(
          Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
            a.localeCompare(b),
          ),
        )
      : value,
  );
}

function assertLifecycleActionPolicyNotWidened(
  stored: InstallConfig,
  next: InstallConfig,
): void {
  const nextPolicy = next.policy.lifecycleActions;
  if (!nextPolicy) return;
  const storedPolicy = stored.policy.lifecycleActions;
  if (!storedPolicy) {
    throw new OpenTofuControllerError(
      "permission_denied",
      "policy.lifecycleActions cannot be granted to a Workspace-owned install config",
    );
  }
  for (const executor of nextPolicy.allowedExecutors) {
    if (!storedPolicy.allowedExecutors.includes(executor)) {
      throw new OpenTofuControllerError(
        "permission_denied",
        `policy.lifecycleActions.allowedExecutors cannot add ${executor}`,
      );
    }
  }
  for (const capability of nextPolicy.allowedRunnerCapabilities) {
    if (!storedPolicy.allowedRunnerCapabilities.includes(capability)) {
      throw new OpenTofuControllerError(
        "permission_denied",
        `policy.lifecycleActions.allowedRunnerCapabilities cannot add ${capability}`,
      );
    }
  }
  if (
    nextPolicy.allowProviderCredentials === true &&
    storedPolicy.allowProviderCredentials !== true
  ) {
    throw new OpenTofuControllerError(
      "permission_denied",
      "policy.lifecycleActions.allowProviderCredentials cannot be granted",
    );
  }
}

function assertSafeInstallConfigPath(value: string, field: string): void {
  if (
    typeof value !== "string" ||
    value.trim().length === 0 ||
    value.startsWith("/") ||
    value.split(/[\\/]+/).some((part) => part === "..") ||
    value.includes("\0")
  ) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field} must be a safe relative path inside the SourceSnapshot`,
    );
  }
}

const INSTALL_CONFIG_DIGEST = /^sha256:[0-9a-f]{64}$/u;

/**
 * Validate private provenance markers at the InstallConfig write boundary.
 *
 * Generic OpenTofu compilation has no repository-manifest authority. Its
 * source snapshot and variable-contract digest are therefore one inseparable
 * pair, and the selected module path must already be canonical. Repository
 * manifest markers remain a historical compatibility shape; they are checked
 * by their consuming flows rather than tightened here, but a generic row may
 * never carry either marker.
 */
function validateInstallConfigInternal(config: InstallConfig): void {
  const internal = config.internal;
  if (!internal) return;

  const restore = internal.migrationRestore;
  if (restore) {
    if (
      !INSTALL_CONFIG_DIGEST.test(restore.bundleDigest) ||
      !INSTALL_CONFIG_DIGEST.test(restore.idempotencyKeyHash) ||
      !INSTALL_CONFIG_DIGEST.test(restore.requestDigest) ||
      !restore.migrationId ||
      !restore.sourceSnapshotId ||
      !restore.compatibilityCheckRunId ||
      !restore.compatibilityReportId ||
      !restore.actorSubject ||
      internal.genericOpenTofuVariableContractDigest !== undefined ||
      internal.genericOpenTofuSourceSnapshotId !== undefined ||
      internal.sourceSnapshotId !== undefined ||
      internal.repositoryInstallUxDigest !== undefined ||
      internal.reAdoption !== undefined
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        "migration restore provenance must be complete and exclusive",
      );
    }
  }

  const hasGenericDigest =
    internal.genericOpenTofuVariableContractDigest !== undefined;
  const hasGenericSnapshot =
    internal.genericOpenTofuSourceSnapshotId !== undefined;
  if (!hasGenericDigest && !hasGenericSnapshot) return;

  if (!hasGenericDigest || !hasGenericSnapshot) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "generic OpenTofu provenance requires both a variable-contract digest and SourceSnapshot id",
    );
  }
  if (
    internal.sourceSnapshotId !== undefined ||
    internal.repositoryInstallUxDigest !== undefined
  ) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "generic OpenTofu provenance cannot be mixed with repository-manifest provenance",
    );
  }
  if (
    typeof internal.genericOpenTofuVariableContractDigest !== "string" ||
    !INSTALL_CONFIG_DIGEST.test(internal.genericOpenTofuVariableContractDigest)
  ) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "genericOpenTofuVariableContractDigest must be sha256:<lowercase hex>",
    );
  }
  if (
    typeof internal.genericOpenTofuSourceSnapshotId !== "string" ||
    internal.genericOpenTofuSourceSnapshotId.trim() !==
      internal.genericOpenTofuSourceSnapshotId ||
    internal.genericOpenTofuSourceSnapshotId.length === 0 ||
    internal.genericOpenTofuSourceSnapshotId.length > 256 ||
    /[\u0000-\u001f\u007f]/u.test(internal.genericOpenTofuSourceSnapshotId)
  ) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "genericOpenTofuSourceSnapshotId must be a bounded SourceSnapshot id",
    );
  }
  if (
    typeof config.modulePath !== "string" ||
    !isCanonicalInstallConfigModulePath(config.modulePath)
  ) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "generic OpenTofu provenance requires a canonical safe modulePath",
    );
  }
}

/** Match the source-sync module index's canonical directory spelling. */
function isCanonicalInstallConfigModulePath(value: string): boolean {
  if (
    value.length === 0 ||
    value.trim() !== value ||
    value.length > 1_024 ||
    value.startsWith("/") ||
    value.startsWith("./") ||
    value.endsWith("/") ||
    value.includes("\\") ||
    value.includes("\0") ||
    /^[A-Za-z]:/u.test(value)
  ) {
    return false;
  }
  if (value === ".") return true;
  return !value
    .split("/")
    .some((segment) => segment.length === 0 || segment === "." || segment === "..");
}

function validateInstallConfigSourceSelector(
  selector: NonNullable<InstallConfig["sourceSelector"]>,
): void {
  const url = selector.url.trim();
  if (
    url.length === 0 ||
    url.length > 4096 ||
    /[\u0000-\u001f\u007f]/u.test(url)
  ) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "sourceSelector.url must be a non-empty Git URL without control characters",
    );
  }
  assertSafeInstallConfigPath(selector.path, "sourceSelector.path");
}

function validateSourceBuild(
  sourceBuild: NonNullable<InstallConfig["sourceBuild"]>,
): void {
  if (sourceBuild.commands.length === 0 || sourceBuild.commands.length > 8) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "sourceBuild.commands must contain 1-8 commands",
    );
  }
  if (sourceBuild.outputs.length === 0 || sourceBuild.outputs.length > 16) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "sourceBuild.outputs must contain 1-16 paths",
    );
  }
  for (const [index, command] of sourceBuild.commands.entries()) {
    if (command.argv.length === 0 || command.argv.length > 32) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `sourceBuild.commands[${index}].argv must contain 1-32 arguments`,
      );
    }
    for (const argument of command.argv) {
      if (
        typeof argument !== "string" ||
        argument.length === 0 ||
        argument.length > 4096 ||
        argument.includes("\0")
      ) {
        throw new OpenTofuControllerError(
          "invalid_argument",
          `sourceBuild.commands[${index}].argv contains an invalid argument`,
        );
      }
    }
    if (command.workingDirectory) {
      assertSafeInstallConfigPath(
        command.workingDirectory,
        `sourceBuild.commands[${index}].workingDirectory`,
      );
    }
  }
  for (const [index, output] of sourceBuild.outputs.entries()) {
    assertSafeInstallConfigPath(output, `sourceBuild.outputs[${index}]`);
    if (/^\.[\\/]*$/u.test(output)) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `sourceBuild.outputs[${index}] must name a produced path`,
      );
    }
  }
}

const LIFECYCLE_ACTION_ENV_NAME_RE = /^[A-Z_][A-Z0-9_]*$/u;
const LIFECYCLE_ACTION_RESERVED_ENV_RE = /^(?:TAKOSUMI_|OPENTOFU_|TF_)/u;
const LIFECYCLE_ACTION_RESERVED_ENV_NAMES = new Set(["PATH", "HOME", "PWD"]);

function validateLifecycleActions(config: InstallConfig): void {
  const actions = config.lifecycleActions ?? [];
  if (actions.length === 0) return;
  if (actions.length > 20) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "lifecycleActions must contain at most 20 actions",
    );
  }
  const policy = config.policy.lifecycleActions;
  if (!policy) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "lifecycleActions require policy.lifecycleActions",
    );
  }
  const ids = new Set<string>();
  const actionsById = new Map<string, InstallConfigLifecycleAction>();
  for (const [index, action] of actions.entries()) {
    validateLifecycleAction(action, index);
    if (ids.has(action.id)) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `lifecycleActions[${index}].id must be unique`,
      );
    }
    ids.add(action.id);
    actionsById.set(action.id, action);
    if (!policy.allowedExecutors.includes(action.executor)) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `lifecycleActions[${index}].executor is not allowed by policy.lifecycleActions`,
      );
    }
    if (!policy.allowedRunnerCapabilities.includes(action.runnerCapability)) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `lifecycleActions[${index}].runnerCapability is not allowed by policy.lifecycleActions`,
      );
    }
    if (action.kind === "command" && action.useProviderCredentials === true) {
      if (action.executor !== "runner") {
        throw new OpenTofuControllerError(
          "invalid_argument",
          `lifecycleActions[${index}].useProviderCredentials is supported only by runner actions`,
        );
      }
      if (policy.allowProviderCredentials !== true) {
        throw new OpenTofuControllerError(
          "invalid_argument",
          `lifecycleActions[${index}].useProviderCredentials is not allowed by policy.lifecycleActions`,
        );
      }
    }
  }
  for (const [index, action] of actions.entries()) {
    if (action.kind !== "command" || action.cleanupFor === undefined) {
      continue;
    }
    const paired = actionsById.get(action.cleanupFor);
    if (!paired || paired.phase !== "post_apply") {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `lifecycleActions[${index}].cleanupFor must reference a post_apply action`,
      );
    }
  }
}

function validateLifecycleAction(
  action: InstallConfigLifecycleAction,
  index: number,
): void {
  const field = `lifecycleActions[${index}]`;
  if (action.apiVersion !== "takosumi.dev/v1alpha1") {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field}.apiVersion is unsupported`,
    );
  }
  if (action.kind !== "command" && action.kind !== "resource_migration") {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field}.kind is unsupported`,
    );
  }
  if (!action.id || action.id.length > 128 || /[\0\r\n]/u.test(action.id)) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field}.id is invalid`,
    );
  }
  if (action.kind === "resource_migration") {
    try {
      validateResourceMigrationDeclaration(action, field);
    } catch (error) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        error instanceof Error ? error.message : `${field} is invalid`,
      );
    }
    if (!/^[a-z0-9][a-z0-9._/-]{0,127}$/u.test(action.runnerCapability)) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `${field}.runnerCapability is invalid`,
      );
    }
    if (
      action.timeoutSeconds !== undefined &&
      (!Number.isInteger(action.timeoutSeconds) ||
        action.timeoutSeconds < 1 ||
        action.timeoutSeconds > 6 * 60 * 60)
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `${field}.timeoutSeconds must be an integer between 1 and 21600`,
      );
    }
    return;
  }
  if (action.phase !== "post_apply" && action.phase !== "pre_destroy") {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field}.phase is unsupported`,
    );
  }
  if (action.cleanupFor !== undefined) {
    if (action.phase !== "pre_destroy") {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `${field}.cleanupFor is supported only on pre_destroy actions`,
      );
    }
    if (
      typeof action.cleanupFor !== "string" ||
      action.cleanupFor.length === 0 ||
      action.cleanupFor.length > 128 ||
      /[\0\r\n]/u.test(action.cleanupFor)
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `${field}.cleanupFor is invalid`,
      );
    }
  }
  if (action.executor !== "runner" && action.executor !== "operator") {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field}.executor is unsupported`,
    );
  }
  if (action.command.length === 0 || action.command.length > 40) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field}.command must contain 1-40 arguments`,
    );
  }
  for (const argument of action.command) {
    if (
      typeof argument !== "string" ||
      argument.length === 0 ||
      argument.length > 4096 ||
      /[\0\r\n]/u.test(argument)
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `${field}.command contains an invalid argument`,
      );
    }
  }
  if (action.workingDirectory) {
    assertSafeInstallConfigPath(
      action.workingDirectory,
      `${field}.workingDirectory`,
    );
  }
  if (!/^[a-z0-9][a-z0-9._/-]{0,127}$/u.test(action.runnerCapability)) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field}.runnerCapability is invalid`,
    );
  }
  if (
    action.timeoutSeconds !== undefined &&
    (!Number.isInteger(action.timeoutSeconds) ||
      action.timeoutSeconds < 1 ||
      action.timeoutSeconds > 6 * 60 * 60)
  ) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field}.timeoutSeconds must be an integer between 1 and 21600`,
    );
  }
  const envEntries = Object.entries(action.env ?? {});
  if (envEntries.length > 64) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field}.env must contain at most 64 entries`,
    );
  }
  for (const [name, value] of envEntries) {
    if (
      !LIFECYCLE_ACTION_ENV_NAME_RE.test(name) ||
      LIFECYCLE_ACTION_RESERVED_ENV_RE.test(name) ||
      LIFECYCLE_ACTION_RESERVED_ENV_NAMES.has(name) ||
      isSecretKey(name) ||
      typeof value !== "string" ||
      value.length === 0 ||
      value.length > 4096 ||
      /[\0\r\n]/u.test(value) ||
      containsSecretLikeString(value)
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `${field}.env contains an invalid or secret-like entry`,
      );
    }
  }
}

function isSelectableInstallConfig(config: InstallConfig): boolean {
  if (config.internal?.reason === "per_install_overrides") return false;
  if (
    config.workspaceId !== undefined &&
    /^icfg_[0-9a-f]{16}$/iu.test(config.id)
  ) {
    return false;
  }
  return true;
}

function workspaceManagementAdmissionErrorFor(): OpenTofuControllerError {
  return new OpenTofuControllerError(
    "failed_precondition",
    "Workspace is not accepting this management operation.",
    { reason: "workspace_management_admission_conflict" },
  );
}

function defaultId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}
