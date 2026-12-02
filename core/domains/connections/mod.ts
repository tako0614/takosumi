import type { AppOwnershipStore } from "../app-ownership/store.ts";
import { appOwnershipWithInMemoryFallback } from "../app-ownership/in_memory_reader.ts";
/**
 * Connections domain: Provider Connection binding resolution.
 *
 * After the credential-model collapse a Provider Connection IS the stored
 * credential record (the former `Connection` substrate + `ProviderEnv` resolver
 * projection folded onto one row). OpenTofu provider execution is bound through
 * these rows; the vault opens the sealed material at run time. Official hosted
 * provider compatibility profile handlers and managed-resource backends are
 * Operator/Cloud extensions, not OSS resolver materializations.
 */
import type { DestroyConnectionCredentialDelivery, ProviderConnection } from "@takosumi/internal/deploy-control-api";
import type {
  PreserveDestroyCredentialDelivery,
  RecoverRevokedDestroyCredentialShape,
} from "takosumi-contract/credential-recipe-host";
import type { ProviderConnectionResolutionEvidence } from "takosumi-contract/provider-resolution";
import type { Capsule } from "takosumi-contract/capsules";
import type { InstallConfig, PolicyConfig } from "takosumi-contract/install-configs";
import { randomUUID } from "node:crypto";
import type {
  ProviderBinding,
  ProviderBindings,
  ProviderBindingSet,
  DestroyProviderConnectionReplacement,
  ProviderConnectionMaterialization,
} from "takosumi-contract/connections";
import {
  canonicalRunCredentialSettings,
  parseDestroyProviderConnectionReplacements,
  isWorkspaceBindableOperatorConnection,
} from "takosumi-contract/connections";
import {
  isOpenTofuBuiltinProviderSource,
  isOpenTofuIdentifier,
  normalizeProviderSourceAddress,
  sameProviderSource,
} from "takosumi-contract/provider-env-rules";
import { stableJsonDigest, stableStringify } from "../../shared/runtime/digest.ts";
import {
  OpenTofuControllerError,
  PROVIDER_CONNECTION_NOT_READY_REASON,
  PROVIDER_CONNECTION_SETUP_REQUIRED_REASON,
} from "../deploy-control/errors.ts";
import type { WorkspacePersistenceStore } from "../workspaces/store.ts";
import type { ProviderConnectionStore } from "./store.ts";
import {
  effectiveProviderPolicy,
  evaluateProviderConnectionCredentialPolicy,
} from "../deploy-control/provider_policy.ts";

const CONNECTION_NOT_OWNED_BY_APP_OWNER_REASON = "connection_not_owned_by_app_owner";

/** One Provider Connection binding's resolution outcome. */
export interface ResolvedCapsuleProviderBinding {
  readonly provider: string;
  readonly moduleLocalName?: string;
  readonly childAlias?: string;
  readonly rootAlias?: string;
  /** @deprecated Ambiguous pre-v1 alias retained for stored-row compatibility. */
  readonly alias?: string;
  readonly runCredentialSettings?: ProviderBinding["runCredentialSettings"];
  readonly destroyCredentialDelivery?: DestroyConnectionCredentialDelivery;
  readonly connection: ProviderConnection;
  readonly materialization: ProviderConnectionMaterialization;
}

/** Hashes of the binding facts admitted for a manual replacement Destroy.
 * Stored only in private PlanRunInputs, never used to reconstruct credentials.
 */
export interface DestroyReceiptBindingProof {
  readonly contextDigest: string;
  readonly resolvedBindingsDigest: string;
  readonly connections: readonly { readonly id: string; readonly digest: string }[];
}

type ProviderBindingIdentity = Pick<
  ProviderBinding,
  "provider" | "moduleLocalName" | "childAlias" | "alias"
>;

/** Exact child-module provider identity required by one Run. */
export interface RequiredProviderBindingIdentity {
  readonly source: string;
  readonly moduleLocalName: string;
  /** Absent means the child module's default provider configuration. */
  readonly childAlias?: string;
  /** True when absence of this exact tuple must block the Run. */
  readonly credentialRequired?: boolean;
  readonly allowed: boolean;
  readonly version?: string;
}

export function validateCapsuleProviderBindings(
  value: unknown,
  field = "providerBindings",
): ProviderBindings {
  if (!Array.isArray(value)) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field} must be an array`,
    );
  }
  return value.map((entry, index) =>
    validateCapsuleProviderBinding(entry, `${field}[${index}]`),
  );
}

function validateCapsuleProviderBinding(
  value: unknown,
  field: string,
): ProviderBinding {
  if (!isRecord(value)) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field} must be an object`,
    );
  }
  const provider = nonEmptyField(value.provider, `${field}.provider`);
  const connectionId = nonEmptyField(
    value.connectionId,
    `${field}.connectionId`,
  );
  let alias =
    value.alias === undefined
      ? undefined
      : nonEmptyField(value.alias, `${field}.alias`);
  let moduleLocalName =
    value.moduleLocalName === undefined
      ? undefined
      : providerIdentifierField(
          value.moduleLocalName,
          `${field}.moduleLocalName`,
        );
  let childAlias =
    value.childAlias === undefined
      ? undefined
      : providerIdentifierField(value.childAlias, `${field}.childAlias`);
  let rootAlias =
    value.rootAlias === undefined
      ? undefined
      : providerIdentifierField(value.rootAlias, `${field}.rootAlias`);
  if (
    alias &&
    moduleLocalName === undefined &&
    childAlias === undefined &&
    rootAlias === undefined
  ) {
    const configurationAlias =
      /^([^\.]+)\.([^\.]+)$/u.exec(alias);
    if (
      configurationAlias &&
      isOpenTofuIdentifier(configurationAlias[1]!) &&
      isOpenTofuIdentifier(configurationAlias[2]!)
    ) {
      moduleLocalName = configurationAlias[1]!;
      childAlias = configurationAlias[2]!;
      rootAlias = configurationAlias[2]!;
      alias = undefined;
    }
  }
  const region =
    value.region === undefined
      ? undefined
      : nonEmptyField(value.region, `${field}.region`);
  let runCredentialSettings: ProviderBinding["runCredentialSettings"];
  try {
    runCredentialSettings = canonicalRunCredentialSettings(
      value.runCredentialSettings,
      `${field}.runCredentialSettings`,
    );
  } catch (error) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      error instanceof Error
        ? error.message
        : `${field}.runCredentialSettings is invalid`,
    );
  }
  return {
    provider,
    connectionId,
    ...(moduleLocalName ? { moduleLocalName } : {}),
    ...(childAlias ? { childAlias } : {}),
    ...(rootAlias ? { rootAlias } : {}),
    ...(alias ? { alias } : {}),
    ...(region ? { region } : {}),
    ...(runCredentialSettings ? { runCredentialSettings } : {}),
  };
}

function providerIdentifierField(value: unknown, field: string): string {
  const normalized = nonEmptyField(value, field);
  if (!isOpenTofuIdentifier(normalized)) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field} must be a valid OpenTofu identifier`,
    );
  }
  return normalized;
}

function nonEmptyField(value: unknown, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      `${field} must be a non-empty string`,
    );
  }
  return value.trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Stable digest over a run's resolved Provider Connection bindings. The chosen
 * CredentialRecipe, including its resolved run-issuance descriptor, is pinned
 * with the connection id so changing a pre-run driver or issuance authority cannot slip between
 * reviewed plan and apply. Mutable verification status is deliberately
 * excluded; revocation still fails before minting.
 */
export async function resolvedProviderBindingsDigest(
  resolved: readonly ResolvedCapsuleProviderBinding[] | undefined,
): Promise<string> {
  assertUniqueProviderBindingIdentities(resolved ?? []);
  const entries = (resolved ?? [])
    .map((entry) => ({
      provider: normalizeProviderSourceAddress(entry.provider),
      moduleLocalName: entry.moduleLocalName ?? null,
      childAlias: entry.childAlias ?? null,
      rootAlias: entry.rootAlias ?? null,
      alias: entry.alias ?? null,
      materialization: entry.connection.materialization,
      credentialRecipe: entry.connection.credentialRecipe ?? null,
      connectionId: entry.connection.id,
      envNames: [...entry.connection.envNames].sort(),
      providerConfig: entry.connection.scopeHints?.providerConfig ?? null,
      moduleInputDefaults:
        entry.connection.scopeHints?.moduleInputDefaults ?? null,
      providerSettings: entry.connection.scopeHints?.providerSettings ?? null,
      credentialVerification: entry.connection.credentialVerification ?? null,
      runCredentialSettings: entry.runCredentialSettings ?? null,
      ...(entry.destroyCredentialDelivery
        ? { destroyCredentialDelivery: entry.destroyCredentialDelivery }
        : {}),
    }))
    .sort((a, b) => {
      const providerOrder = compareText(a.provider, b.provider);
      if (providerOrder !== 0) return providerOrder;
      return compareText(
        JSON.stringify([a.moduleLocalName, a.childAlias, a.rootAlias, a.alias]),
        JSON.stringify([b.moduleLocalName, b.childAlias, b.rootAlias, b.alias]),
      );
    });
  return await stableJsonDigest(entries);
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function destroyConnectionCredentialDelivery(
  bindings: readonly ResolvedCapsuleProviderBinding[],
): readonly DestroyConnectionCredentialDelivery[] {
  const deliveries = new Map<string, DestroyConnectionCredentialDelivery>();
  for (const { destroyCredentialDelivery: delivery } of bindings) {
    if (delivery) deliveries.set(delivery.connectionId, delivery);
  }
  return [...deliveries.values()].sort((a, b) => compareText(a.connectionId, b.connectionId));
}

interface ProviderBindingReadStore extends
  Pick<ProviderConnectionStore, "getConnection" | "listConnections" | "listOwnedConnections">,
  Pick<WorkspacePersistenceStore, "getWorkspace"> {
  getInstallConfig(id: string): Promise<InstallConfig | undefined>;
  getProviderBindingSetByCapsule(
    capsuleId: string,
    environment: string,
  ): Promise<ProviderBindingSet | undefined>;
}

export interface ConnectionsServiceDependencies {
  readonly appOwnership?: Pick<AppOwnershipStore, "getOwnership">;
  readonly store: ProviderBindingReadStore;
  readonly newId?: (prefix: string) => string;
  readonly now?: () => string;
  /**
   * Host-owned, credentialless Provider Connections projected directly from
   * the running release. They are not runtime database rows: release tooling
   * may reconcile durable copies for audit/migration purposes, but ordinary
   * reads and Run binding resolution use this immutable code authority.
   */
  readonly operatorProviderConnections?: readonly ProviderConnection[];
  /**
   * An operator extension may expose a Workspace-scoped Provider Connection
   * backed by an operator-scoped credential. OSS leaves this disabled so
   * operator credentials never become bindable by accident.
   */
  readonly allowOperatorScopedProviderConnections?: boolean;
}

export class ConnectionsService {
  readonly #appOwnership?: Pick<AppOwnershipStore, "getOwnership">;
  readonly #store: ProviderBindingReadStore;
  readonly #newId: (prefix: string) => string;
  readonly #now: () => string;
  readonly #allowOperatorScopedProviderConnections: boolean;
  readonly #operatorProviderConnections: ReadonlyMap<
    string,
    ProviderConnection
  >;

  constructor(dependencies: ConnectionsServiceDependencies) {
    this.#store = dependencies.store;
    this.#appOwnership = appOwnershipWithInMemoryFallback(dependencies);
    this.#newId =
      dependencies.newId ??
      ((prefix) =>
        `${prefix}_${randomUUID().replaceAll("-", "").slice(0, 24)}`);
    this.#now = dependencies.now ?? (() => new Date().toISOString());
    this.#allowOperatorScopedProviderConnections =
      dependencies.allowOperatorScopedProviderConnections === true;
    this.#operatorProviderConnections = operatorConnectionMap(
      dependencies.operatorProviderConnections ?? [],
    );
  }

  /**
   * Lists the provider-bindable Provider Connections visible to a Workspace. Source
   * git connections are never provider connections and are excluded.
   */
  async listProviderConnections(
    workspaceId?: string,
  ): Promise<readonly ProviderConnection[]> {
    const connections = workspaceId
      ? await this.#store.listConnections(workspaceId)
      : [];
    const operatorManagedConnections =
      await this.listReleaseOwnedProviderConnections(workspaceId);
    return [...connections, ...operatorManagedConnections].filter(
      (connection) => !isSourceGitKind(connection),
    );
  }

  /**
   * Lists only immutable release-owned Provider Connections. This projection
   * deliberately performs no durable store read so a slow Control database
   * cannot hide a built-in deployment destination from install discovery.
   */
  async listReleaseOwnedProviderConnections(
    workspaceId?: string,
  ): Promise<readonly ProviderConnection[]> {
    return workspaceId && this.#allowOperatorScopedProviderConnections
      ? [...this.#operatorProviderConnections.values()].filter(
          isWorkspaceBindableOperatorConnection,
        )
      : [];
  }

  /**
   * The same immutable release-owned bindable Provider Connections without a
   * Workspace partition: release configuration is operator-owned and never
   * belonged to a Workspace. Performs no durable store read.
   */
  async listReleaseOwnedBindableProviderConnections(): Promise<
    readonly ProviderConnection[]
  > {
    return this.#allowOperatorScopedProviderConnections
      ? [...this.#operatorProviderConnections.values()].filter(
          isWorkspaceBindableOperatorConnection,
        )
      : [];
  }

  /**
   * The account's own non-operator Connections when the store can list them
   * by owner (in-memory); `undefined` when it cannot.
   */
  async listOwnedConnections(
    ownerAccountId: string,
  ): Promise<readonly ProviderConnection[] | undefined> {
    return await this.#store.listOwnedConnections?.(ownerAccountId);
  }

  async getProviderConnection(id: string): Promise<ProviderConnection> {
    const connectionId = nonEmptyField(id, "id");
    const connection =
      this.#operatorProviderConnections.get(connectionId) ??
      (await this.#store.getConnection(connectionId));
    if (!connection || isSourceGitKind(connection)) {
      throw new OpenTofuControllerError(
        "not_found",
        `Provider Connection ${id} not found`,
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    return connection;
  }

  async resolveProviderBindings(
    capsule: Capsule,
  ): Promise<readonly ResolvedCapsuleProviderBinding[]> {
    const bindings = await this.#validatedProviderBindings(capsule);
    const policy = await this.#policyForCapsule(capsule);
    return await this.#resolveBindings(capsule, bindings, policy, "stored");
  }

  /**
   * Validates a complete proposed ProviderBinding set without reading or
   * changing the Capsule's current binding row. Configuration planning calls
   * this before its immutable-successor CAS so connection scope, provider
   * source, credential policy/readiness, and exact provider identity cannot
   * fail only after deployment authority has moved.
   */
  async validateProposedProviderBindingsForRun(input: {
    readonly capsule: Capsule;
    readonly bindings: ProviderBindings;
    readonly requiredProviders: readonly RequiredProviderBindingIdentity[];
    readonly installConfigPolicy?: PolicyConfig;
  }): Promise<void> {
    const bindings = validateCapsuleProviderBindings(
      input.bindings,
      "proposed capsule provider bindings",
    );
    const builtinBinding = bindings.find((binding) =>
      isOpenTofuBuiltinProviderSource(binding.provider)
    );
    if (builtinBinding) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `proposed ProviderBinding cannot target OpenTofu builtin runtime capability ${normalizeProviderSourceAddress(builtinBinding.provider)}`,
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    const workspace = await this.#store.getWorkspace(input.capsule.workspaceId);
    const policy = effectiveProviderPolicy(
      workspace?.policy,
      input.installConfigPolicy,
    );
    const resolved = await this.#resolveBindings(
      input.capsule,
      bindings,
      policy,
    );
    this.#selectProviderBindingsForRun(
      resolved,
      input.requiredProviders,
      false,
    );
  }

  async #validatedProviderBindings(capsule: Capsule): Promise<ProviderBindings> {
    const set = await this.#store.getProviderBindingSetByCapsule(
      capsule.id,
      capsule.environment,
    );
    const bindings = validateCapsuleProviderBindings(
      set?.bindings ?? [],
      "capsule provider binding set bindings",
    );
    const builtinBinding = bindings.find((binding) =>
      isOpenTofuBuiltinProviderSource(binding.provider)
    );
    if (builtinBinding) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `stored ProviderBinding cannot target OpenTofu builtin runtime capability ${normalizeProviderSourceAddress(builtinBinding.provider)}`,
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    return bindings;
  }

  async resolveProviderBindingsForRun(
    capsule: Capsule,
    requiredProviders: readonly RequiredProviderBindingIdentity[],
  ): Promise<readonly ResolvedCapsuleProviderBinding[]> {
    return await this.#resolveProviderBindingsForRun(
      capsule,
      requiredProviders,
      false,
    );
  }

  /**
   * Compatibility decoder for a PlanRun persisted before exact provider rows
   * existed. Only this path may interpret a source-only default binding as the
   * provider type's historical local name.
   */
  async resolveProviderBindingsForLegacyStoredRun(
    capsule: Capsule,
    requiredProviders: readonly RequiredProviderBindingIdentity[],
  ): Promise<readonly ResolvedCapsuleProviderBinding[]> {
    return await this.#resolveProviderBindingsForRun(
      capsule,
      requiredProviders,
      true,
    );
  }

  /** Value-free logical connection IDs for the applied provider identities. */
  async listAppliedDestroyConnectionIds(
    capsule: Capsule,
    requiredProviders: readonly RequiredProviderBindingIdentity[],
    replacementReadiness?: {
      readonly appliedReplacements?: readonly DestroyProviderConnectionReplacement[];
      readonly now: number;
    },
  ): Promise<{
    readonly requiredConnectionIds: readonly string[];
    readonly recoveryConnectionIds: readonly string[];
    readonly unavailableRecoveryConnectionIds?: readonly string[];
  }> {
    const bindings = await this.#selectStoredProviderBindingsForDestroy(
      capsule,
      requiredProviders,
    );
    const ids = [...new Set(bindings.map(({ connectionId }) => connectionId))];
    const eligible = await Promise.all(ids.map(async (id) =>
      await this.#isOperatorConnection(id) ? undefined : id
    ));
    const scope = {
      requiredConnectionIds: ids,
      recoveryConnectionIds: eligible.flatMap((id) => id === undefined ? [] : [id]),
    };
    if (!replacementReadiness) return scope;

    try {
      const prior = replacementReadiness.appliedReplacements === undefined
        ? []
        : parseDestroyProviderConnectionReplacements(
            replacementReadiness.appliedReplacements,
            { allowOriginalConnection: true },
          );
      const recoverable = new Set(scope.recoveryConnectionIds);
      if (prior.some(({ connectionId }) => !recoverable.has(connectionId))) return scope;
      const effectiveIds = new Map(prior.map(({ connectionId, replacementConnectionId }) =>
        [connectionId, replacementConnectionId]));
      // A replacement review retains unselected effective bindings from the
      // applied partial Destroy. Check those rows without opening credentials.
      const policy = await this.#policyForCapsule(capsule);
      const unavailable = await Promise.all(
        bindings.filter(({ connectionId }) => recoverable.has(connectionId))
          .map(async (binding) => {
            const effectiveId = effectiveIds.get(binding.connectionId) ?? binding.connectionId;
            try {
              const { connection } = await this.#resolveBinding(
                capsule, { ...binding, connectionId: effectiveId }, policy, "stored",
              );
              if (!verifiedConnectionExpiryAllowsUse(connection, replacementReadiness.now)) {
                return binding.connectionId;
              }
            } catch (error) {
              const reason = error instanceof OpenTofuControllerError && isRecord(error.details)
                ? error.details.reason
                : undefined;
              if (reason === PROVIDER_CONNECTION_NOT_READY_REASON ||
                reason === PROVIDER_CONNECTION_SETUP_REQUIRED_REASON ||
                reason === CONNECTION_NOT_OWNED_BY_APP_OWNER_REASON) {
                return binding.connectionId;
              }
              throw error;
            }
          }),
      );
      return {
        ...scope,
        unavailableRecoveryConnectionIds: [...new Set(unavailable.filter((id) => id !== undefined))],
      };
    } catch {
      // Optional readback failures must not erase the existing binding scope.
      return scope;
    }
  }

  async resolveAppliedDestroyProviderBindings(
    capsule: Capsule,
    requiredProviders: readonly RequiredProviderBindingIdentity[],
  ): Promise<readonly ResolvedCapsuleProviderBinding[]> {
    const bindings = await this.#selectStoredProviderBindingsForDestroy(capsule, requiredProviders);
    const policy = await this.#policyForCapsule(capsule);
    return await this.#resolveBindings(capsule, bindings, policy, "stored");
  }

  /** Resolve an explicit delete-only selection without mutating app bindings. */
  async resolveProviderBindingsForDestroyRecovery(input: {
    readonly capsule: Capsule;
    readonly requiredProviders: readonly RequiredProviderBindingIdentity[];
    readonly appliedDigest: string;
    readonly replacements: readonly DestroyProviderConnectionReplacement[];
    /** Replacement IDs used by the exact PlanRun that produced the current StateVersion. */
    readonly appliedPlanRecovery?: {
      readonly replacements: readonly DestroyProviderConnectionReplacement[];
      readonly credentialDelivery?: readonly DestroyConnectionCredentialDelivery[];
    };
    readonly hasVerifiedAccountScope: (connection: ProviderConnection) => boolean;
    readonly preserveCredentialDelivery?: PreserveDestroyCredentialDelivery;
    readonly resolveRevokedCredentialEvidence?: (connectionId: string) =>
      Promise<ProviderConnectionResolutionEvidence | undefined>;
    readonly recoverRevokedCredentialShape?: RecoverRevokedDestroyCredentialShape;
    readonly credentialDelivery?: readonly DestroyConnectionCredentialDelivery[];
    readonly recordReceiptBindingProof?: (proof: DestroyReceiptBindingProof) => void;
    /** Used only while creating a new manual Destroy Plan. */
    readonly captureCredentialDelivery?: boolean;
  }): Promise<readonly ResolvedCapsuleProviderBinding[]> {
    const refuse = (
      connectionRecoveryFailure?: "replacement_unverified" | "replacement_auth_mode_mismatch" | "bindings_mismatch",
    ): never => {
      const messages = {
        replacement_unverified: "The selected connection does not have verified cloud account information.",
        replacement_auth_mode_mismatch: "The selected connection uses a different authentication method from the applied connection.",
        bindings_mismatch: "The current provider bindings do not match the applied account and settings.",
      };
      throw new OpenTofuControllerError(
        "failed_precondition",
        connectionRecoveryFailure
          ? messages[connectionRecoveryFailure]
          : "The selected connection does not prove the applied provider account scope.",
        {
          reason: "destroy_connection_recovery_unproven",
          ...(connectionRecoveryFailure ? { connectionRecoveryFailure } : {}),
        },
      );
    };
    if (!/^sha256:[a-f0-9]{64}$/u.test(input.appliedDigest)) refuse();
    let selection: readonly DestroyProviderConnectionReplacement[];
    try { selection = parseDestroyProviderConnectionReplacements(input.replacements, { allowOriginalConnection: true }); }
    catch { return refuse(); }
    const replacements = new Map(selection.map(row => [row.connectionId, row.replacementConnectionId]));
    let appliedPlanReplacements: readonly DestroyProviderConnectionReplacement[] = [];
    if (input.appliedPlanRecovery !== undefined) {
      try { appliedPlanReplacements = parseDestroyProviderConnectionReplacements(input.appliedPlanRecovery.replacements, { allowOriginalConnection: true }); }
      catch { return refuse(); }
    }
    const appliedIdsByBinding = new Map(appliedPlanReplacements.map(row => [row.connectionId, row.replacementConnectionId]));
    const appliedDeliveryByBinding = new Map(
      (input.appliedPlanRecovery?.credentialDelivery ?? []).map((row) => [row.connectionId, row]),
    );
    if (selection.some(({ connectionId, replacementConnectionId }) =>
      connectionId === replacementConnectionId && !appliedIdsByBinding.has(connectionId))) refuse();
    const selectedBindings = await this.#selectStoredProviderBindingsForDestroy(
      input.capsule,
      input.requiredProviders,
    );
    const selectedIds = new Set(
      selectedBindings.map(({ connectionId }) => connectionId),
    );
    const originalBindingIds = new Set([
      ...appliedPlanReplacements.map(({ connectionId }) => connectionId),
      ...replacements.keys(),
    ]);
    for (const id of originalBindingIds) {
      if (!selectedIds.has(id) || await this.#isOperatorConnection(id)) refuse();
    }
    for (const id of appliedDeliveryByBinding.keys()) {
      if (!appliedIdsByBinding.has(id)) refuse();
    }
    const finish = async (bindings: readonly ResolvedCapsuleProviderBinding[]) => {
      if (!input.captureCredentialDelivery &&
        stableStringify(destroyConnectionCredentialDelivery(bindings)) !==
          stableStringify(input.credentialDelivery ?? [])) refuse();
      if (input.recordReceiptBindingProof) {
        const connections = new Map(bindings.map(({ connection }) => [connection.id, connection]));
        input.recordReceiptBindingProof({
          contextDigest: await this.#destroyReceiptBindingContextDigest(input.capsule, selectedBindings, policy),
          resolvedBindingsDigest: await resolvedProviderBindingsDigest(bindings),
          connections: await Promise.all([...connections].map(async ([id, connection]) => ({
            id, digest: await stableJsonDigest(connection),
          }))),
        });
      }
      return bindings;
    };
    const policy = await this.#policyForCapsule(input.capsule);
    const selected = await Promise.all(selectedBindings.map((binding) => {
      const connectionId = replacements.get(binding.connectionId) ?? binding.connectionId;
      const appliedId = appliedIdsByBinding.get(binding.connectionId);
      const bindingOrigin = connectionId === binding.connectionId || connectionId === appliedId
        ? "stored"
        : "selected";
      return this.#resolveBinding(input.capsule, { ...binding, connectionId }, policy, bindingOrigin);
    }));
    for (const [index, entry] of selected.entries()) {
      const bindingId = selectedBindings[index]!.connectionId;
      const replacementId = replacements.get(bindingId);
      if (replacementId === undefined) continue;
      if (entry.connection.id !== replacementId) refuse();
      if (!verifiedConnectionExpiryAllowsUse(entry.connection, Date.parse(this.#now()))) refuse();
      if (entry.connection.scope === "operator") refuse();
      if (!input.hasVerifiedAccountScope(entry.connection)) refuse("replacement_unverified");
    }
    // Compare against the exact connection IDs used by the PlanRun that made
    // the current state. A prior recovery may have replaced the binding's
    // stored logical ID without mutating the binding row. Only this comparison
    // aliases those IDs; returned entries and mint retain the new replacement.
    const withPriorDelivery = selected.map((entry, index) => {
      const delivery = appliedDeliveryByBinding.get(selectedBindings[index]!.connectionId);
      return delivery ? { ...entry, destroyCredentialDelivery: delivery } : entry;
    });
    const comparison = withPriorDelivery.map((entry, index) => {
      const bindingId = selectedBindings[index]!.connectionId;
      const appliedId = appliedIdsByBinding.get(bindingId) ?? bindingId;
      return appliedId === entry.connection.id ? entry : { ...entry, connection: { ...entry.connection, id: appliedId } };
    });
    if (await resolvedProviderBindingsDigest(comparison) === input.appliedDigest) {
      return finish(withPriorDelivery);
    }

    // Restore the former credential shape only for the applied digest check.
    // The selected Connection stays real and retains its current policy checks.
    const withAppliedCredentialShape = await Promise.all(comparison.map(async (entry, index) => {
      const selectedEntry = withPriorDelivery[index]!;
      const unchanged = { comparison: entry, selected: selectedEntry, authModeChanged: false };
      if (entry.connection.id === selectedEntry.connection.id) return unchanged;
      const replacementRecipe = entry.connection.credentialRecipe;
      if (!replacementRecipe) return unchanged;
      let original = await this.#store.getConnection(entry.connection.id).catch(() => null);
      // The selection names the logical binding. The missing row may be
      // its effective replacement from a prior partial Destroy.
      if (original === undefined && input.recoverRevokedCredentialShape &&
        replacements.has(selectedBindings[index]!.connectionId)) {
        const evidence = await input.resolveRevokedCredentialEvidence?.(entry.connection.id);
        if (evidence && sameProviderSource(entry.provider, evidence.provider)) {
          const shape = input.recoverRevokedCredentialShape(evidence, selectedEntry.connection);
          // Digest preimage only. The selected row still provides the sole
          // execution, account verification and mint authority.
          if (shape) original = { ...entry.connection, ...shape };
        }
      }
      const originalRecipe = original?.credentialRecipe;
      if (!original || !originalRecipe || original.scope === "operator" ||
        !sameProviderSource(entry.provider, original.providerSource) ||
        originalRecipe.id !== replacementRecipe.id) return unchanged;
      const authModeChanged = originalRecipe.authMode !== replacementRecipe.authMode;
      const appliedEnvNames = entry.destroyCredentialDelivery?.envNames ?? original.envNames;
      const appliedDelivery = stableStringify([...appliedEnvNames].sort());
      if (!authModeChanged && !entry.destroyCredentialDelivery &&
        stableStringify([...entry.connection.envNames].sort()) === appliedDelivery) return unchanged;
      const envNames = input.preserveCredentialDelivery?.(
        original,
        selectedEntry.connection,
        entry.destroyCredentialDelivery?.envNames,
      );
      // The Runner has one process environment. Keeping each departing
      // binding's delivered names equal also keeps their union equal.
      const sameDelivery = envNames && stableStringify([...envNames].sort()) === appliedDelivery;
      return {
        comparison: {
          ...entry,
          materialization: original.materialization,
          connection: {
            ...entry.connection,
            materialization: original.materialization,
            credentialRecipe: originalRecipe,
            envNames: original.envNames,
          },
        },
        selected: sameDelivery ? {
          ...selectedEntry,
          destroyCredentialDelivery: {
            connectionId: selectedBindings[index]!.connectionId,
            envNames,
          },
        } : undefined,
        authModeChanged,
      };
    }));
    if (await resolvedProviderBindingsDigest(withAppliedCredentialShape.map((row) => row.comparison)) !==
      input.appliedDigest) return refuse("bindings_mismatch");
    return finish(withAppliedCredentialShape.map((row) =>
      row.selected ?? refuse(row.authModeChanged ? "replacement_auth_mode_mismatch" : "bindings_mismatch")
    ));
  }

  /**
   * Observe a completed mutation after an explicit replacement was deleted or
   * after its exact admitted row expired. This proof supplies no executable binding.
   */
  async matchesUnavailableDestroyReceiptBindings(input: {
    readonly capsule: Capsule;
    readonly requiredProviders: readonly RequiredProviderBindingIdentity[];
    readonly replacements: readonly DestroyProviderConnectionReplacement[];
    readonly hasVerifiedAccountScope: (connection: ProviderConnection, observedAt?: number) => boolean;
    readonly startedAt: number;
    readonly observedAt: number;
    readonly proof: DestroyReceiptBindingProof;
  }): Promise<boolean> {
    if (!Number.isFinite(input.startedAt) || !Number.isFinite(input.observedAt) ||
      input.startedAt > input.observedAt) return false;
    const replacements = new Map(input.replacements.map(row => [row.connectionId, row.replacementConnectionId]));
    const bindings = await this.#selectStoredProviderBindingsForDestroy(input.capsule, input.requiredProviders);
    const policy = await this.#policyForCapsule(input.capsule);
    if (await this.#destroyReceiptBindingContextDigest(input.capsule, bindings, policy) !== input.proof.contextDigest) {
      return false;
    }
    const fingerprints = new Map(input.proof.connections.map(row => [row.id, row.digest]));
    const ids = new Set(bindings.map(binding => replacements.get(binding.connectionId) ?? binding.connectionId));
    if (ids.size !== fingerprints.size || [...ids].some(id => !fingerprints.has(id))) return false;

    const selectedReplacements = new Set(replacements.values());
    const unchangedIds = new Set(bindings.filter(binding => !replacements.has(binding.connectionId))
      .map(binding => binding.connectionId));
    const rows = await Promise.all([...ids].map(async id => ({
      id,
      connection: this.#operatorProviderConnections.get(id) ?? await this.#store.getConnection(id),
    })));
    let unavailable: "deleted" | "expired" | undefined;
    for (const { id, connection } of rows) {
      if (connection) {
        if (await stableJsonDigest(connection) !== fingerprints.get(id)) return false;
        if (!selectedReplacements.has(id)) continue;
        if (verifiedConnectionExpiryAllowsUse(connection, input.observedAt)) {
          if (!input.hasVerifiedAccountScope(connection)) return false;
          continue;
        }
        if (unavailable === "deleted" || unchangedIds.has(id) ||
          !verifiedConnectionExpiryAllowsUse(connection, input.startedAt) ||
          !input.hasVerifiedAccountScope(connection, input.startedAt)) return false;
        unavailable = "expired";
      } else {
        if (unavailable === "expired" || !selectedReplacements.has(id) || unchangedIds.has(id)) return false;
        unavailable = "deleted";
      }
    }
    return unavailable !== undefined;
  }

  async #destroyReceiptBindingContextDigest(
    capsule: Capsule, bindings: ProviderBindings, policy: PolicyConfig | undefined,
  ): Promise<string> {
    const workspace = await this.#store.getWorkspace(capsule.workspaceId);
    const ownership = await this.#appOwnership?.getOwnership(capsule.id);
    return await stableJsonDigest({
      capsuleId: capsule.id, workspaceId: capsule.workspaceId,
      workspaceOwner: workspace?.ownerUserId ?? null, ownership: ownership ?? null,
      installConfigId: capsule.installConfigId, bindings, policy: policy ?? null,
    });
  }

  async #selectStoredProviderBindingsForDestroy(
    capsule: Capsule,
    requiredProviders: readonly RequiredProviderBindingIdentity[],
  ): Promise<ProviderBindings> {
    // Validate all stored identities before narrowing to the applied plan.
    const bindings = await this.#validatedProviderBindings(capsule);
    assertUniqueProviderBindingIdentities(bindings);
    return this.#selectProviderBindingsForRun(bindings, requiredProviders, false);
  }

  async #isOperatorConnection(id: string): Promise<boolean> {
    return this.#operatorProviderConnections.has(id) ||
      (await this.#store.getConnection(id))?.scope === "operator";
  }

  async #resolveProviderBindingsForRun(
    capsule: Capsule,
    requiredProviders: readonly RequiredProviderBindingIdentity[],
    allowLegacySourceOnlyDefault: boolean,
  ): Promise<readonly ResolvedCapsuleProviderBinding[]> {
    const required = validateRequiredProviderBindingIdentities(requiredProviders);
    if (required.length === 0) {
      // Even a provider-free exact Plan must not let a legacy builtin binding
      // survive canonical runtime resolution as an apparently valid row.
      await this.#validatedProviderBindings(capsule);
      return [];
    }
    const explicit = await this.resolveProviderBindings(capsule);
    return this.#selectProviderBindingsForRun(
      explicit,
      required,
      allowLegacySourceOnlyDefault,
    );
  }

  async #resolveBindings(
    capsule: Pick<Capsule, "workspaceId"> & Partial<Pick<Capsule, "id">>,
    bindings: ProviderBindings,
    policy: PolicyConfig | undefined,
    bindingOrigin: "stored" | "selected" = "selected",
  ): Promise<readonly ResolvedCapsuleProviderBinding[]> {
    const resolved = await Promise.all(
      bindings.map((binding) =>
        this.#resolveBinding(capsule, binding, policy, bindingOrigin),
      ),
    );
    assertUniqueProviderBindingIdentities(resolved);
    return resolved;
  }

  #selectProviderBindingsForRun<Binding extends ProviderBindingIdentity>(
    explicit: readonly Binding[],
    requiredProviders: readonly RequiredProviderBindingIdentity[],
    allowLegacySourceOnlyDefault: boolean,
  ): readonly Binding[] {
    const required = validateRequiredProviderBindingIdentities(requiredProviders);
    const ambiguous = explicit.find(
      (entry) =>
        entry.alias !== undefined &&
        required.some(
          (identity) =>
            normalizeProviderSourceAddress(identity.source) ===
            normalizeProviderSourceAddress(entry.provider),
        ),
    );
    if (ambiguous) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `deprecated ambiguous ProviderBinding alias cannot satisfy an exact provider identity: ${ambiguous.alias}`,
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }

    const missing = required
      .filter(
        (required) =>
          required.credentialRequired === true &&
          !explicit.some((entry) =>
            sameProviderBindingIdentity(
              required,
              entry,
              allowLegacySourceOnlyDefault,
            )
          ),
      )
      .map(formatRequiredProviderBindingIdentity)
      .sort();
    if (missing.length > 0) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `provider connection is required for providers: ${missing.join(", ")}`,
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    return required.flatMap((identity) => {
      const match = explicit.find((entry) =>
        sameProviderBindingIdentity(
          identity,
          entry,
          allowLegacySourceOnlyDefault,
        )
      );
      return match ? [match] : [];
    });
  }

  /** Resolve one Target-selected Provider Connection for a Resource Run. */
  async resolveResourceProviderBinding(input: {
    readonly workspaceId: string;
    readonly provider: string;
    readonly alias?: string;
    readonly connectionId?: string;
    readonly required: boolean;
  }): Promise<readonly ResolvedCapsuleProviderBinding[]> {
    if (!input.connectionId) {
      if (input.required) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          `provider connection is required for provider ${input.provider}`,
          { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
        );
      }
      return [];
    }
    const resolved = await this.#resolveBinding(
      { workspaceId: input.workspaceId },
      {
        provider: input.provider,
        connectionId: input.connectionId,
        ...(input.alias ? { alias: input.alias } : {}),
      },
      undefined,
    );
    if (resolved.connection.scope === "operator") {
      throw new OpenTofuControllerError(
        "permission_denied",
        `Provider Connection ${resolved.connection.id} is operator-scoped and cannot back a user-managed Resource Target`,
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    return [resolved];
  }

  async #resolveBinding(
    capsule: Pick<Capsule, "workspaceId"> & Partial<Pick<Capsule, "id">>,
    binding: ProviderBinding,
    policy: PolicyConfig | undefined,
    bindingOrigin: "stored" | "selected" = "selected",
  ): Promise<ResolvedCapsuleProviderBinding> {
    const connection =
      this.#operatorProviderConnections.get(binding.connectionId) ??
      (await this.#store.getConnection(binding.connectionId));
    if (!connection) {
      // Revocation removes the Connection row but leaves the installed app's
      // binding. Treat that saved binding as unavailable, like an expired key.
      if (bindingOrigin === "stored") {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "The saved Provider Connection is unavailable.",
          { reason: PROVIDER_CONNECTION_NOT_READY_REASON },
        );
      }
      throw new OpenTofuControllerError(
        "not_found",
        `Provider Connection ${binding.connectionId} (provider ${binding.provider}) not found`,
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    if (isSourceGitKind(connection)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `Provider Connection ${connection.id} is a git source connection and cannot back a provider binding`,
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    const ownership = capsule.id ? await this.#appOwnership?.getOwnership(capsule.id) : undefined;
    if (connection.scope === "personal" || (ownership !== undefined && connection.scope !== "operator")) {
      const ownerAccountId = ownership?.ownerAccountId ?? (await this.#store.getWorkspace(capsule.workspaceId))?.ownerUserId;
      if (!ownerAccountId || connection.ownerAccountId !== ownerAccountId) {
        throw new OpenTofuControllerError("permission_denied", "Connection is not owned by the app owner", {
          reason: CONNECTION_NOT_OWNED_BY_APP_OWNER_REASON,
        });
      }
    }
    if (
      connection.scope === "workspace" &&
      connection.workspaceId !== capsule.workspaceId &&
      ownership === undefined
    ) {
      throw new OpenTofuControllerError(
        "permission_denied",
        `Provider Connection ${binding.connectionId} belongs to another Workspace`,
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    if (connection.scope === "operator") {
      if (
        !this.#allowOperatorScopedProviderConnections ||
        !isWorkspaceBindableOperatorConnection(connection)
      ) {
        throw new OpenTofuControllerError(
          "permission_denied",
          `Provider Connection ${connection.id} is operator-scoped and cannot back a generic provider binding`,
          { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
        );
      }
    }
    if (!sameProviderSource(binding.provider, connection.providerSource)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `Provider Connection ${binding.connectionId} provider ${connection.provider} does not match binding provider ${binding.provider}`,
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    const policyReasons = evaluateProviderConnectionCredentialPolicy(
      connection,
      policy,
    );
    if (policyReasons.length > 0) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        policyReasons[0]!,
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    if (!connectionUsableForProviderBinding(connection)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `Provider Connection ${binding.connectionId} status ${connection.status} is not verified`,
        { reason: PROVIDER_CONNECTION_NOT_READY_REASON },
      );
    }
    if (
      binding.runCredentialSettings !== undefined &&
      !isWorkspaceBindableOperatorConnection(connection)
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `Provider Connection ${binding.connectionId} does not accept run credential settings`,
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    // A release-owned run-issued connection is the current policy authority.
    // Stored Capsule bindings may predate a newly required non-secret policy
    // field, so resolving a Run must project the current declaration instead
    // of replaying a stale copy. The resolved value is included in the Plan
    // digest, preserving the Plan/Apply fence across release changes.
    const runCredentialSettings =
      isWorkspaceBindableOperatorConnection(connection) &&
      connection.runCredentialSettings !== undefined
        ? connection.runCredentialSettings
        : binding.runCredentialSettings;
    return {
      provider: binding.provider,
      ...(binding.moduleLocalName
        ? { moduleLocalName: binding.moduleLocalName }
        : {}),
      ...(binding.childAlias ? { childAlias: binding.childAlias } : {}),
      ...(binding.rootAlias ? { rootAlias: binding.rootAlias } : {}),
      ...(binding.alias ? { alias: binding.alias } : {}),
      ...(runCredentialSettings
        ? { runCredentialSettings }
        : {}),
      connection,
      materialization: connection.materialization,
    };
  }

  async #policyForCapsule(
    capsule: Pick<Capsule, "workspaceId" | "installConfigId">,
  ): Promise<PolicyConfig | undefined> {
    const [workspace, installConfig] = await Promise.all([
      this.#store.getWorkspace(capsule.workspaceId),
      this.#store.getInstallConfig(capsule.installConfigId),
    ]);
    return effectiveProviderPolicy(workspace?.policy, installConfig?.policy);
  }
}

function sameProviderBindingIdentity(
  required: RequiredProviderBindingIdentity,
  resolved: ProviderBindingIdentity,
  allowLegacySourceOnlyDefault: boolean,
): boolean {
  return (
    resolved.alias === undefined &&
    normalizeProviderSourceAddress(required.source) ===
      normalizeProviderSourceAddress(resolved.provider) &&
    (required.moduleLocalName === resolved.moduleLocalName ||
      (allowLegacySourceOnlyDefault &&
        resolved.moduleLocalName === undefined &&
        required.moduleLocalName === providerTypeName(resolved.provider))) &&
    required.childAlias === resolved.childAlias
  );
}

export function validateRequiredProviderBindingIdentities(
  requirements: readonly RequiredProviderBindingIdentity[],
): readonly RequiredProviderBindingIdentity[] {
  if (!Array.isArray(requirements)) {
    throw new OpenTofuControllerError(
      "invalid_argument",
      "required provider identities must be an array",
    );
  }
  const seen = new Set<string>();
  const validated: RequiredProviderBindingIdentity[] = [];
  const allowedKeys = new Set([
    "source",
    "moduleLocalName",
    "childAlias",
    "version",
    "allowed",
    "credentialRequired",
  ]);
  for (const [index, requirement] of requirements.entries()) {
    if (!isRecord(requirement)) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `required provider identities[${index}] must be an object`,
      );
    }
    const unexpected = Object.keys(requirement).find(
      (key) => !allowedKeys.has(key),
    );
    if (unexpected) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `required provider identities[${index}].${unexpected} is not allowed`,
      );
    }
    const source = nonEmptyField(
      requirement.source,
      `required provider identities[${index}].source`,
    );
    if (
      requirement.source !== source ||
      normalizeProviderSourceAddress(source) !== source
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `required provider identities[${index}].source must be canonical`,
      );
    }
    const moduleLocalName = providerIdentifierField(
      requirement.moduleLocalName,
      `required provider identities[${index}].moduleLocalName`,
    );
    if (requirement.moduleLocalName !== moduleLocalName) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `required provider identities[${index}].moduleLocalName must not contain surrounding whitespace`,
      );
    }
    const childAlias =
      requirement.childAlias === undefined
        ? undefined
        : providerIdentifierField(
        requirement.childAlias,
        `required provider identities[${index}].childAlias`,
      );
    if (
      childAlias !== undefined &&
      requirement.childAlias !== childAlias
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `required provider identities[${index}].childAlias must not contain surrounding whitespace`,
      );
    }
    if (requirement.allowed !== true) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `required provider identities[${index}].allowed must be true`,
      );
    }
    if (
      requirement.credentialRequired !== undefined &&
      typeof requirement.credentialRequired !== "boolean"
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `required provider identities[${index}].credentialRequired must be a boolean`,
      );
    }
    if (
      requirement.version !== undefined &&
      (typeof requirement.version !== "string" ||
        !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/u.test(
          requirement.version,
        ))
    ) {
      throw new OpenTofuControllerError(
        "invalid_argument",
        `required provider identities[${index}].version must be an exact version literal`,
      );
    }
    const identity: RequiredProviderBindingIdentity = {
      source,
      moduleLocalName,
      ...(childAlias ? { childAlias } : {}),
      ...(requirement.version ? { version: requirement.version } : {}),
      allowed: true,
      ...(requirement.credentialRequired !== undefined
        ? { credentialRequired: requirement.credentialRequired }
        : {}),
    };
    const key = providerBindingIdentityKey(identity);
    if (seen.has(key)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `duplicate required provider identity: ${formatRequiredProviderBindingIdentity(identity)}`,
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    seen.add(key);
    validated.push(identity);
  }
  return validated;
}

function providerBindingModuleLocalName(
  binding: Pick<ResolvedCapsuleProviderBinding, "provider" | "moduleLocalName">,
): string {
  return binding.moduleLocalName ?? providerTypeName(binding.provider);
}

function providerTypeName(source: string): string {
  const canonical = normalizeProviderSourceAddress(source);
  return canonical.split("/").at(-1) ?? canonical;
}

function formatRequiredProviderBindingIdentity(
  identity: RequiredProviderBindingIdentity,
): string {
  return `${normalizeProviderSourceAddress(identity.source)} (${identity.moduleLocalName}${identity.childAlias ? `.${identity.childAlias}` : " default"})`;
}

function assertUniqueProviderBindingIdentities(
  bindings: readonly ProviderBindingIdentity[],
): void {
  const seen = new Set<string>();
  for (const binding of bindings) {
    const identity = providerBindingIdentityKey({
      source: binding.provider,
      moduleLocalName: providerBindingModuleLocalName(binding),
      ...(binding.childAlias ? { childAlias: binding.childAlias } : {}),
      allowed: true,
    });
    if (seen.has(identity)) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `duplicate provider binding identity: ${formatRequiredProviderBindingIdentity({
          source: binding.provider,
          moduleLocalName: providerBindingModuleLocalName(binding),
          ...(binding.childAlias ? { childAlias: binding.childAlias } : {}),
          allowed: true,
        })}`,
        { reason: PROVIDER_CONNECTION_SETUP_REQUIRED_REASON },
      );
    }
    seen.add(identity);
  }
}

function providerBindingIdentityKey(
  identity: RequiredProviderBindingIdentity,
): string {
  return JSON.stringify([
    normalizeProviderSourceAddress(identity.source),
    identity.moduleLocalName,
    identity.childAlias ?? null,
  ]);
}

function operatorConnectionMap(
  connections: readonly ProviderConnection[],
): ReadonlyMap<string, ProviderConnection> {
  const result = new Map<string, ProviderConnection>();
  for (const connection of connections) {
    if (!isWorkspaceBindableOperatorConnection(connection)) {
      throw new TypeError(
        `operator Provider Connection ${connection.id} must be a verified workspace-bindable run-issued connection`,
      );
    }
    if (result.has(connection.id)) {
      throw new TypeError(
        `operator Provider Connection id ${connection.id} must be unique`,
      );
    }
    result.set(connection.id, Object.freeze({ ...connection }));
  }
  return result;
}

function isSourceGitKind(connection: ProviderConnection): boolean {
  return (
    connection.kind === "source_git_https_token" ||
    connection.kind === "source_git_ssh_key"
  );
}

function connectionUsableForProviderBinding(
  connection: ProviderConnection,
): boolean {
  return connection.status === "verified";
}

function verifiedConnectionExpiryAllowsUse(connection: ProviderConnection, now: number): boolean {
  return connection.expiresAt === undefined || Date.parse(connection.expiresAt) > now;
}

/** Collects the connection ids a run's vault-backed credential mint may draw from. */
export function mintableConnectionIds(
  resolved: readonly ResolvedCapsuleProviderBinding[],
): readonly string[] {
  const ids = new Set<string>();
  for (const entry of resolved) {
    ids.add(entry.connection.id);
  }
  return [...ids];
}

export function createConnectionsService(
  dependencies: ConnectionsServiceDependencies,
): ConnectionsService {
  return new ConnectionsService(dependencies);
}
