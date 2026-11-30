/**
 * Value-free facts and the `userAction` projection for coordinator-owned Git
 * install attempts (`mode: "attempt"`).
 *
 * Facts are captured from immutable evidence (SourceSnapshot module index,
 * the exact compatibility report and the compiled InstallConfig preview) when
 * an attempt pauses. Live data that can change while the actor looks at the
 * sheet — eligible Provider Connections and app-name collisions — is read
 * again for every projection, so creating a connection elsewhere is visible
 * on the next read without another coordinator write. Attempt facts capture
 * no variable values. A committed review may project only values explicitly
 * declared non-sensitive by the accepted repository presentation.
 */
import type {
  GitInstallPlanConnectionCandidate,
  GitInstallPlanConnectionRequirement,
  GitInstallPlanInterfaceLinkRequest,
  GitInstallPlanInterfaceRequirement,
  GitInstallPlanModuleCandidate,
  GitInstallPlanNameProposal,
  GitInstallPlanProviderBindingRequest,
  GitInstallPlanReviewSummary,
  GitInstallPlanUserAction,
  GitInstallPlanVariablePresentation,
  JsonValue,
  PolicyConfig,
  ProviderConnection,
} from "takosumi-contract";
import type {
  Capsule,
  InstallConfig,
} from "takosumi-contract/install-configs";
import type { ProviderBinding, ProviderBindingSet } from "takosumi-contract/connections";
import type {
  CapsuleCompatibilityReport,
  CapsuleRootModuleVariableDeclaration,
} from "takosumi-contract/capsules";
import { isWorkspaceBindableOperatorConnection } from "takosumi-contract/connections";
import {
  isProviderRuntimeInputs,
  providerVersionMeetsRuntimeInputFloor,
} from "takosumi-contract/credential-recipes";
import { sameProviderSource } from "takosumi-contract/provider-env-rules";
import { isSecretKey } from "takosumi-contract/redaction";
import type { SourceSnapshot } from "takosumi-contract/sources";
import type { CapsuleRequiredInterface, Interface } from "takosumi-contract/interfaces";
import { accountsOidcModuleVariableProfile } from "../../../../core/domains/deploy-control/accounts_oidc_module_variable_profile.ts";
import { capsuleSlug, workspaceSlugSuffix } from "../../../../core/domains/capsules/repository_install_ux_compiler.ts";

import type {
  GitInstallAttemptFacts,
  GitInstallAttemptProviderPolicy,
  GitInstallAttemptRequirement,
  StoredGitInstallPlan,
} from "../../../../core/domains/install-plans/store.ts";
import { defaultProjectId } from "../../../../core/domains/projects/mod.ts";
import { OpenTofuControllerError } from "../../../../core/domains/deploy-control/errors.ts";
import type { ControlPlaneOperations } from "../control-operations.ts";
import { alternateInstallName } from "./install-names.ts";
import { declaredRepositoryManifestModulePath } from "./repo-owned-install-config.ts";

const MAX_FACT_MODULES = 100;
const MAX_FACT_RESOURCES = 200;
const MAX_FACT_VARIABLES = 256;

import { deterministicInitialCapsuleId, deterministicInstallSourceId } from "../../../../core/domains/install-plans/source-reservation.ts";
export { deterministicInitialCapsuleId, deterministicInstallSourceId };

/** Module candidates captured for a `module` pause. */
export function moduleCandidates(
  snapshot: SourceSnapshot,
): readonly GitInstallPlanModuleCandidate[] {
  const index = snapshot.repositoryModules;
  if (!index || index.status !== "ready") return [];
  const manifest = snapshot.repositoryManifest;
  const install = manifest?.status === "present" ? manifest.document.install : undefined;
  const recommendation = install && "defaultModule" in install
    ? install.defaultModule
    : undefined;
  return index.modules.slice(0, MAX_FACT_MODULES).map((module) => {
    const pinnedPackages = module.providerPackages.flatMap(({ source, version }) =>
      version === undefined ? [] : [[source, version] as const]
    );
    return {
      path: module.path,
      providers: [
        ...new Set(module.providerPackages.map((provider) => provider.source)),
      ].sort(),
      ...(pinnedPackages.length > 0
        ? { providerVersions: Object.fromEntries(pinnedPackages) }
        : {}),
      ...(recommendation !== undefined &&
          declaredRepositoryManifestModulePath(snapshot, module.path) === recommendation
        ? { recommended: true as const }
        : {}),
    };
  });
}

export type AttemptInputFactsResult =
  | { readonly ok: true; readonly facts: NonNullable<GitInstallAttemptFacts["inputs"]> }
  | { readonly ok: false; readonly code: string; readonly message: string };

/** A UI opt-in backed by accepted declarations, with no host-owned override. */
function publicEndpointPresentation(install: InstallConfig, base: InstallConfig): {
  readonly variable: string;
  readonly endpoint: NonNullable<GitInstallPlanVariablePresentation["publicEndpoint"]>;
} | undefined {
  const internal = install.internal;
  if (internal?.reason !== "per_install_overrides" || !internal.sourceSnapshotId ||
    !/^sha256:[a-f0-9]{64}$/u.test(internal.repositoryInstallUxDigest ?? "") ||
    install.installExperience?.repositoryInstallUx?.status !== "accepted") return undefined;
  const endpoints = install.installExperience.projections?.filter((entry) => entry.kind === "public_endpoint") ?? [];
  const names = install.installExperience.projections?.filter((entry) => entry.kind === "service_name") ?? [];
  if (endpoints.length !== 1 || names.length !== 1) return undefined;
  const url = endpoints[0]!.variables.url;
  const serviceName = names[0]!.variable;
  if (!url || url === serviceName || endpoints[0]!.variables.subdomain ||
    endpoints[0]!.variables.routePattern || endpoints[0]!.baseDomain ||
    Object.hasOwn(base.variableMapping, url) || Object.hasOwn(base.variableMapping, serviceName)) return undefined;
  const field = install.variablePresentation?.find((entry) => entry.name === url);
  const name = install.variablePresentation?.find((entry) => entry.name === serviceName);
  const source = name?.defaultValue?.source;
  if (field?.format !== "cloudflare-workers-url" || field.type !== "string" || field.secret ||
    field.defaultValue !== undefined || isSecretKey(url) || name?.secret || isSecretKey(serviceName) ||
    (source !== "capsule_name" && source !== "workspace_scoped_capsule_name")) return undefined;
  return { variable: url, endpoint: { serviceNameVariable: serviceName, serviceNameSource: source } };
}

/**
 * Inputs facts for one analyzed module. `installConfig` is the preview the
 * coordinator will commit (repository manifest) or the materialized generic
 * configuration; `baseConfig` supplies host-owned generic values.
 */
export function attemptInputFacts(input: {
  readonly modulePath: string;
  readonly report: CapsuleCompatibilityReport;
  readonly installConfig: InstallConfig;
  readonly baseConfig: InstallConfig;
  readonly repositoryManifest: boolean;
}): AttemptInputFactsResult {
  const runtimeBindings = input.installConfig.runtimeBindingMaterialization;
  const needsRuntimeInputs = Boolean(
    runtimeBindings?.generatedSecrets?.length || runtimeBindings?.oidcClient,
  );
  const requirements: GitInstallAttemptRequirement[] = input.report
    .rootProviderRequirements
    .filter((requirement) => requirement.credentialRequired === true)
    .map((requirement) => ({
      provider: requirement.source,
      moduleLocalName: requirement.moduleLocalName,
      ...(requirement.childAlias !== undefined
        ? { childAlias: requirement.childAlias }
        : {}),
      ...(needsRuntimeInputs && requirement.version !== undefined
        ? { runtimeInputProviderVersion: requirement.version }
        : {}),
    }));
  let variables: GitInstallPlanVariablePresentation[];
  if (input.repositoryManifest) {
    variables = [];
    const endpoint = publicEndpointPresentation(input.installConfig, input.baseConfig);
    for (const entry of input.installConfig.variablePresentation ?? []) {
      const literalDefault = entry.defaultValue?.source === "literal"
        ? entry.defaultValue.value
        : undefined;
      const derivedDefault = entry.defaultValue?.source === "capsule_name" ||
          entry.defaultValue?.source === "workspace_scoped_capsule_name"
        ? entry.defaultValue.source
        : undefined;
      if (entry.secret === true) {
        // Install-time secret values have no host materialization boundary
        // yet; the compiler rejects them. A required one makes the attempt
        // impossible, an optional one is simply not offered.
        if (entry.required === true && entry.defaultValue === undefined) {
          return {
            ok: false,
            code: "repository_install_ux_secret_materialization_required",
            message:
              "This app needs a secret setting that Takosumi cannot accept at install time yet.",
          };
        }
        continue;
      }
      const sensitive = isSecretKey(entry.name);
      variables.push({
        name: entry.name,
        type: entry.type ?? "unknown",
        required: entry.required === true && entry.defaultValue === undefined,
        sensitive,
        ...(entry.advanced === true ? { advanced: true } : {}),
        label: entry.label,
        ...(entry.helper ? { description: entry.helper } : {}),
        ...(entry.placeholder && !sensitive
          ? { placeholder: entry.placeholder }
          : {}),
        ...(entry.format && !sensitive ? { format: entry.format } : {}),
        ...(endpoint?.variable === entry.name ? { publicEndpoint: endpoint.endpoint } : {}),
        ...(literalDefault !== undefined && !sensitive
          ? { defaultValue: literalDefault as JsonValue }
          : {}),
        ...(derivedDefault ? { derivedDefault } : {}),
      });
    }
  } else {
    const declarations: readonly CapsuleRootModuleVariableDeclaration[] =
      input.report.rootModuleVariableDeclarations ?? [];
    const hostMapped = input.baseConfig.variableMapping;
    variables = declarations
      .filter((declaration) =>
        !Object.prototype.hasOwnProperty.call(hostMapped, declaration.name)
      )
      .map((declaration) => ({
        name: declaration.name,
        type: declaration.type,
        required: !declaration.hasDefault,
        // HCL `sensitive` cannot be proven statically: every generic value
        // is write-only, exactly as the public InstallConfig projection.
        sensitive: true,
      }));
  }
  let repositoryAccountsOidcPublicUrlVariable: string | undefined;
  if (input.repositoryManifest) {
    try {
      repositoryAccountsOidcPublicUrlVariable = accountsOidcModuleVariableProfile(
        input.installConfig,
      )?.publicUrlVariable;
    } catch {
      return {
        ok: false,
        code: "repository_install_ux_profile_invalid",
        message: "This app's reviewed sign-in settings are invalid.",
      };
    }
  }
  return {
    ok: true,
    facts: {
      modulePath: input.modulePath,
      resources: input.report.resources.slice(0, MAX_FACT_RESOURCES).map(
        (resource) => ({
          type: resource.type,
          ...(resource.count !== undefined ? { count: resource.count } : {}),
          allowed: resource.allowed,
        }),
      ),
      requirements,
      variables: variables.slice(0, MAX_FACT_VARIABLES),
      ...(input.installConfig.requiredInterfaces?.length
        ? { requiredInterfaces: input.installConfig.requiredInterfaces }
        : {}),
      ...(repositoryAccountsOidcPublicUrlVariable !== undefined
        ? { repositoryAccountsOidcPublicUrlVariable }
        : {}),
      ...(providerPolicyFrom(input.installConfig.policy)
        ? { providerPolicy: providerPolicyFrom(input.installConfig.policy) }
        : {}),
    },
  };
}

function providerPolicyFrom(
  policy: PolicyConfig | undefined,
): GitInstallAttemptProviderPolicy | undefined {
  const credentials = policy?.providerCredentials;
  if (!credentials) return undefined;
  const reduced: GitInstallAttemptProviderPolicy = {
    ...(credentials.allowedConnectionIds
      ? { allowedConnectionIds: [...credentials.allowedConnectionIds] }
      : {}),
    ...(credentials.forbiddenConnectionIds
      ? { forbiddenConnectionIds: [...credentials.forbiddenConnectionIds] }
      : {}),
    ...(credentials.allowedConnectionScopes
      ? { allowedConnectionScopes: [...credentials.allowedConnectionScopes] }
      : {}),
    ...(credentials.allowedCredentialRecipes
      ? {
          allowedCredentialRecipes: credentials.allowedCredentialRecipes.map(
            (recipe) => ({ id: recipe.id, authMode: recipe.authMode }),
          ),
        }
      : {}),
    ...(credentials.requiredCredentialCapabilities
      ? {
          requiredCredentialCapabilities: [
            ...credentials.requiredCredentialCapabilities,
          ],
        }
      : {}),
  };
  return Object.keys(reduced).length > 0 ? reduced : undefined;
}

/**
 * Intersects the Workspace ceiling with the install policy on the same axes
 * the deploy-control policy composer enforces. The result only decides what
 * the sheet offers; the atomic creation re-validates every binding.
 */
function mergedProviderPolicy(
  workspace: PolicyConfig | undefined,
  install: GitInstallAttemptProviderPolicy | undefined,
): GitInstallAttemptProviderPolicy {
  const ceiling = providerPolicyFrom(workspace) ?? {};
  const local = install ?? {};
  const intersect = (
    left: readonly string[] | undefined,
    right: readonly string[] | undefined,
  ) => left === undefined
    ? right
    : right === undefined
      ? left
      : right.filter((value) => left.includes(value));
  const recipes = ceiling.allowedCredentialRecipes === undefined
    ? local.allowedCredentialRecipes
    : local.allowedCredentialRecipes === undefined
      ? ceiling.allowedCredentialRecipes
      : local.allowedCredentialRecipes.filter((recipe) =>
          ceiling.allowedCredentialRecipes!.some((candidate) =>
            candidate.id === recipe.id && candidate.authMode === recipe.authMode
          )
        );
  const forbidden = [
    ...(ceiling.forbiddenConnectionIds ?? []),
    ...(local.forbiddenConnectionIds ?? []),
  ];
  const capabilities = [
    ...(ceiling.requiredCredentialCapabilities ?? []),
    ...(local.requiredCredentialCapabilities ?? []),
  ];
  const allowedIds = intersect(
    ceiling.allowedConnectionIds,
    local.allowedConnectionIds,
  );
  const allowedScopes = intersect(
    ceiling.allowedConnectionScopes,
    local.allowedConnectionScopes,
  );
  return {
    ...(allowedIds !== undefined ? { allowedConnectionIds: allowedIds } : {}),
    ...(forbidden.length > 0 ? { forbiddenConnectionIds: forbidden } : {}),
    ...(allowedScopes !== undefined
      ? { allowedConnectionScopes: allowedScopes }
      : {}),
    ...(recipes !== undefined ? { allowedCredentialRecipes: recipes } : {}),
    ...(capabilities.length > 0
      ? { requiredCredentialCapabilities: capabilities }
      : {}),
  };
}

function connectionAllowed(
  connection: ProviderConnection,
  policy: GitInstallAttemptProviderPolicy,
): boolean {
  if (
    policy.allowedConnectionIds !== undefined &&
    !policy.allowedConnectionIds.includes(connection.id)
  ) return false;
  if (policy.forbiddenConnectionIds?.includes(connection.id)) return false;
  if (
    policy.allowedConnectionScopes !== undefined &&
    !policy.allowedConnectionScopes.includes(connection.scope)
  ) return false;
  if (policy.allowedCredentialRecipes !== undefined) {
    const recipe = connection.credentialRecipe;
    if (
      !recipe ||
      !policy.allowedCredentialRecipes.some((candidate) =>
        candidate.id === recipe.id && candidate.authMode === recipe.authMode
      )
    ) return false;
  }
  if (policy.requiredCredentialCapabilities !== undefined) {
    const verification = connection.credentialVerification;
    const capabilities = verification?.kind ===
        "takosumi.credential-verification@v1"
      ? new Set(verification.capabilities ?? [])
      : new Set<string>();
    if (
      policy.requiredCredentialCapabilities.some((capability) =>
        !capabilities.has(capability)
      )
    ) return false;
  }
  return true;
}

/**
 * A Workspace-scoped connection is offered only to the person who will own
 * the app: its installer (TASK-0118 P9.1-c). Binding accepts only rows that
 * record the app owner as their owner, so anything else (another person's
 * row, or a legacy row without a recorded owner) would be a dead end.
 */
function isOfferableConnection(
  connection: ProviderConnection,
  workspace: { readonly id: string; readonly ownerUserId: string },
  appOwnerAccountId: string,
  personalOwner?: string,
): boolean {
  return isWorkspaceBindableOperatorConnection(connection) ||
    (connection.status === "verified" &&
      connection.ownerAccountId === appOwnerAccountId &&
      ((connection.scope === "workspace" && connection.workspaceId === workspace.id) ||
        // Before the app exists, provider preflight uses the workspace owner.
        (connection.scope === "personal" && connection.workspaceId === undefined &&
          workspace.ownerUserId === appOwnerAccountId &&
          connection.ownerAccountId === personalOwner)));
}

async function personalInstallConnections(
  operations: ControlPlaneOperations,
  owner: string,
): Promise<readonly ProviderConnection[]> {
  const reader = operations.accountResources;
  if (!reader) return (await operations.connections.listOwnedConnections?.(owner) ?? [])
    .filter((connection) => connection.scope === "personal");
  const rows: ProviderConnection[] = [];
  let cursor: string | undefined;
  for (let read = 0; read < 20; read++) {
    const page = await reader.listConnections(owner, { limit: 100, ...(cursor ? { cursor } : {}) });
    rows.push(...page.items.filter((connection) => connection.scope === "personal"));
    if (!page.nextCursor) return rows;
    if (page.nextCursor === cursor) break;
    cursor = page.nextCursor;
  }
  // A partial list cannot be used to decide that a choice is unique.
  throw new Error("Personal install connection list is incomplete");
}

function sameRequirement(
  requirement: GitInstallAttemptRequirement,
  binding: Pick<
    GitInstallPlanProviderBindingRequest,
    "provider" | "moduleLocalName" | "childAlias"
  >,
): boolean {
  return requirement.provider === binding.provider &&
    requirement.moduleLocalName === binding.moduleLocalName &&
    (requirement.childAlias ?? undefined) === (binding.childAlias ?? undefined);
}

/** Live connection rows for an `inputs` pause. */
export async function connectionRequirements(
  operations: ControlPlaneOperations,
  plan: Pick<
    StoredGitInstallPlan,
    "workspaceId" | "createdBy" | "options" | "attemptFacts" | "creationAttempted" | "autoSelectedProviderBindings"
  >,
  personalOwner?: string,
): Promise<readonly GitInstallPlanConnectionRequirement[]> {
  const facts = plan.attemptFacts?.inputs;
  if (!facts || facts.requirements.length === 0) return [];
  const [workspaceConnections, personalConnections, workspace] = await Promise.all([
    operations.connections.listProviderConnections(plan.workspaceId),
    personalOwner === plan.createdBy ? personalInstallConnections(operations, personalOwner) : [],
    operations.workspaces.getWorkspace(plan.workspaceId),
  ]);
  const connections = [...new Map(
    [...workspaceConnections, ...personalConnections].map((connection) => [connection.id, connection]),
  ).values()];
  const policy = mergedProviderPolicy(workspace.policy, facts.providerPolicy);
  // A definitive pre-commit refusal reopens the sheet and removes
  // creationAttempted. Re-evaluate its automatic choices on the next
  // confirmation. A resubmission still uses every frozen binding.
  const explicit = (plan.options.providerBindings ?? []).filter((binding) =>
    plan.creationAttempted === true || !wasAutoSelectedProviderBinding(plan, binding)
  );
  // The committed app is owned by the person who started the install.
  return facts.requirements.map((requirement) => {
    const eligible = connections.filter((connection) =>
      workspace.id === plan.workspaceId &&
      isOfferableConnection(connection, workspace, plan.createdBy, personalOwner) &&
      sameProviderSource(requirement.provider, connection.providerSource) &&
      connectionAllowed(connection, policy)
    );
    const candidates: GitInstallPlanConnectionCandidate[] = eligible
      .map((connection) => ({
        id: connection.id,
        displayName: connection.displayName || connection.id,
        status: connection.status,
        scope: connection.scope,
      }))
      .sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    const answer = explicit.find((binding) => sameRequirement(requirement, binding));
    const providerVersion = requirement.runtimeInputProviderVersion;
    // Known recipe versions inform automatic selection only. Retained facts
    // without a pin and connections without a declaration keep the old choice.
    const automatic = providerVersion !== undefined &&
      providerVersionMeetsRuntimeInputFloor(providerVersion, providerVersion) &&
      eligible.every((connection) => isProviderRuntimeInputs(connection.credentialRecipe?.runtimeInputs))
      ? eligible.filter((connection) => providerVersionMeetsRuntimeInputFloor(
          providerVersion,
          connection.credentialRecipe?.runtimeInputs?.minimumProviderVersion ?? "",
        ))
      : eligible;
    const selected = answer?.connectionId ??
      (automatic.length === 1 ? automatic[0]!.id : undefined);
    return {
      provider: requirement.provider,
      moduleLocalName: requirement.moduleLocalName,
      ...(requirement.childAlias !== undefined
        ? {
            childAlias: requirement.childAlias,
            rootAlias: answer?.rootAlias ?? requirement.childAlias,
          }
        : answer?.rootAlias !== undefined
          ? { rootAlias: answer.rootAlias }
          : {}),
      candidates,
      ...(selected !== undefined ? { selectedConnectionId: selected } : {}),
      autoSelected: answer === undefined && selected !== undefined,
    };
  });
}

/** True when each requirement has a selection among its live candidates. */
export function connectionsReady(
  rows: readonly GitInstallPlanConnectionRequirement[],
): boolean {
  return rows.every((row) =>
    row.selectedConnectionId !== undefined &&
    row.candidates.some((candidate) => candidate.id === row.selectedConnectionId)
  );
}

/** Exact binding answers for atomic creation, including any automatic selection. */
export function effectiveProviderBindings(
  rows: readonly GitInstallPlanConnectionRequirement[],
): readonly GitInstallPlanProviderBindingRequest[] {
  return rows.map((row) => ({
    provider: row.provider,
    moduleLocalName: row.moduleLocalName,
    ...(row.childAlias !== undefined ? { childAlias: row.childAlias } : {}),
    ...(row.rootAlias !== undefined ? { rootAlias: row.rootAlias } : {}),
    connectionId: row.selectedConnectionId!,
  }));
}

export function wasAutoSelectedProviderBinding(
  plan: Pick<StoredGitInstallPlan, "autoSelectedProviderBindings">,
  binding: ProviderBinding,
): boolean | undefined {
  return plan.autoSelectedProviderBindings?.some((selected) =>
    selected.provider === binding.provider &&
    selected.moduleLocalName === binding.moduleLocalName &&
    selected.childAlias === binding.childAlias &&
    selected.rootAlias === binding.rootAlias &&
    selected.connectionId === binding.connectionId
  );
}

/** Whether a binding answer names an exact requirement of the analyzed module. */
export function bindingMatchesRequirement(
  facts: NonNullable<GitInstallAttemptFacts["inputs"]>,
  binding: GitInstallPlanProviderBindingRequest,
): boolean {
  return facts.requirements.some((requirement) =>
    sameRequirement(requirement, binding)
  );
}

/** Live providers accessible to this already-admitted install actor. */
export async function interfaceRequirements(
  operations: ControlPlaneOperations,
  plan: Pick<
    StoredGitInstallPlan,
    "id" | "workspaceId" | "options" | "attemptFacts" | "autoSelectedInterfaceKeys"
  >,
  requirements: readonly CapsuleRequiredInterface[] =
    plan.attemptFacts?.inputs?.requiredInterfaces ?? [],
): Promise<readonly GitInstallPlanInterfaceRequirement[]> {
  if (requirements.length === 0) return [];
  const linkStoreUnavailable = operations.interfaces?.interfaceLinksAvailable
    ? !await operations.interfaces.interfaceLinksAvailable()
    : false;
  const capsuleId = deterministicInitialCapsuleId(plan.id);
  const capsules = new Map(
    (await operations.capsules.listCapsules(plan.workspaceId))
      .filter((capsule) => capsule.workspaceId === plan.workspaceId &&
        capsule.status !== "destroyed" && capsule.status !== "uninstalled" &&
        capsule.uninstall?.phase !== "scheduled" && capsule.id !== capsuleId)
      .map((capsule) => [capsule.id, capsule]),
  );
  const rows = await Promise.all(requirements.map(async (requirement) => {
    const offered = await operations.interfaces?.listInterfaceLinkCandidates?.({
      workspaceId: plan.workspaceId,
      capsuleId,
      requirement,
    }) ?? [];
    const candidates = offered.filter((candidate) =>
      candidate.metadata.workspaceId === plan.workspaceId &&
      candidate.metadata.ownerRef.kind === "Capsule" &&
      capsules.has(candidate.metadata.ownerRef.id) &&
      candidate.status.phase === "Resolved" &&
      candidate.spec.type === requirement.interface.type &&
      candidate.spec.version === requirement.interface.version
    ).map((candidate) => ({
      id: candidate.metadata.id,
      name: candidate.metadata.name,
      capsuleId: candidate.metadata.ownerRef.id,
      capsuleName: capsules.get(candidate.metadata.ownerRef.id)!.name,
    })).sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    const answer = plan.options.interfaceLinks?.find((entry) =>
      entry.requirementKey === requirement.key
    );
    const onlyCandidate = candidates.length === 1 ? offered.find((candidate) =>
      candidate.metadata.id === candidates[0]!.id
    ) : undefined;
    const choice = answer?.choice ?? (candidates.length === 1 &&
      onlyCandidate?.spec.access.visibility !== "private"
      ? { kind: "interface" as const, interfaceId: candidates[0]!.id }
      : candidates.length === 0 ? { kind: "later" as const } : undefined);
    return {
      requirementKey: requirement.key,
      type: requirement.interface.type,
      version: requirement.interface.version,
      permissions: requirement.permissions,
      candidates,
      ...(linkStoreUnavailable ? { linkStoreUnavailable: true as const } : {}),
      ...(choice ? { choice } : {}),
      autoSelected: answer === undefined
        ? choice?.kind === "interface"
        : choice?.kind === "interface" &&
          plan.autoSelectedInterfaceKeys?.includes(requirement.key) === true,
    };
  }));
  const used = new Set(rows.flatMap((row) =>
    !row.autoSelected && row.choice?.kind === "interface" ? [row.choice.interfaceId] : []
  ));
  return rows.map((row) => {
    if (!row.autoSelected || row.choice?.kind !== "interface") return row;
    if (used.has(row.choice.interfaceId)) {
      return { ...row, choice: undefined, autoSelected: false };
    }
    used.add(row.choice.interfaceId);
    return row;
  });
}

/** Missing choices block only when multiple providers need a user decision. */
export function interfacesReady(rows: readonly GitInstallPlanInterfaceRequirement[]): boolean {
  return !duplicateSelectedInterface(rows) && rows.every((row) => {
    const choice = row.choice;
    return choice?.kind === "later" || choice?.kind === "interface" &&
      row.candidates.some((candidate) => candidate.id === choice.interfaceId);
  });
}

/** A provider can back only one requirement of the same consumer Capsule. */
export function duplicateSelectedInterface(rows: readonly GitInstallPlanInterfaceRequirement[]): boolean {
  const selected = rows.flatMap((row) => row.choice?.kind === "interface" ? [row.choice.interfaceId] : []);
  return new Set(selected).size !== selected.length;
}

/** Freeze the choices without persisting provider documents or grant material. */
export function effectiveInterfaceLinks(
  rows: readonly GitInstallPlanInterfaceRequirement[],
): readonly GitInstallPlanInterfaceLinkRequest[] {
  return rows.filter((row) => row.choice !== undefined).map((row) => ({
    requirementKey: row.requirementKey,
    choice: row.choice!,
  }));
}

/**
 * Reconstruct the committed review sheet. A generic OpenTofu value is always
 * write-only; only a compiled repository presentation permits a public value.
 * The coordinator's pre-commit answers are never used as value authority.
 */
export function committedAttemptReviewSummary(input: {
  readonly plan: StoredGitInstallPlan;
  readonly installConfig?: InstallConfig;
  readonly baseConfig?: InstallConfig;
  readonly bindingSet?: ProviderBindingSet;
  readonly connections: readonly ProviderConnection[];
  readonly interfaces?: readonly Interface[];
}): GitInstallPlanReviewSummary {
  const { plan, installConfig, baseConfig, bindingSet } = input;
  const displayNames = new Map(input.connections.map((connection) => [
    connection.id,
    connection.displayName || connection.id,
  ]));
  const interfaceNames = new Map((input.interfaces ?? []).map((value) => [
    value.metadata.id, value.metadata.name,
  ]));
  const trustedRepositoryPresentation = baseConfig !== undefined &&
    typeof plan.installConfigBaseId === "string" &&
    installConfig?.installExperience?.repositoryInstallUx?.status === "accepted" &&
    installConfig.internal?.sourceSnapshotId === plan.sourceSnapshotId &&
    typeof installConfig.internal?.repositoryInstallUxDigest === "string" &&
    baseConfig.id === plan.installConfigBaseId;
  const presented = new Map(
    (installConfig?.variablePresentation ?? []).map((entry) => [entry.name, entry]),
  );
  return {
    modulePath: installConfig?.modulePath ?? plan.installModulePath ??
      plan.attemptFacts?.inputs?.modulePath ?? plan.options.modulePath ?? ".",
    appName: plan.capsule.name,
    environment: plan.capsule.environment,
    connections: (bindingSet?.bindings ?? []).map((binding) => ({
      provider: binding.provider,
      moduleLocalName: binding.moduleLocalName ?? binding.provider.split("/").at(-1) ?? "",
      ...(binding.childAlias !== undefined ? { childAlias: binding.childAlias } : {}),
      ...(binding.rootAlias !== undefined ? { rootAlias: binding.rootAlias } : {}),
      connectionId: binding.connectionId,
      displayName: displayNames.get(binding.connectionId) ?? binding.connectionId,
      autoSelected: wasAutoSelectedProviderBinding(plan, binding) ?? null,
    })),
    interfaces: (plan.options.interfaceLinks ?? []).map((link) => ({
      requirementKey: link.requirementKey,
      choice: link.choice,
      ...(link.choice.kind === "interface" && interfaceNames.get(link.choice.interfaceId)
        ? { displayName: interfaceNames.get(link.choice.interfaceId) }
        : {}),
      autoSelected: plan.autoSelectedInterfaceKeys?.includes(link.requirementKey) === true,
    })),
    settings: (installConfig ? plan.attemptFacts?.inputs?.variables ?? [] : []).map((variable) => {
      const set = Object.prototype.hasOwnProperty.call(
        installConfig?.variableMapping ?? {},
        variable.name,
      );
      const declaration = presented.get(variable.name);
      const publicValue = trustedRepositoryPresentation &&
        variable.sensitive === false &&
        declaration !== undefined && declaration.secret !== true &&
        !Object.prototype.hasOwnProperty.call(baseConfig.variableMapping, variable.name) &&
        !baseConfig.variablePresentation?.some((entry) => entry.name === variable.name) &&
        !isSecretKey(variable.name);
      return {
        name: variable.name,
        sensitive: !publicValue,
        set,
        ...(publicValue ? { type: variable.type, required: variable.required } : {}),
        ...(set && publicValue
          ? { value: installConfig?.variableMapping[variable.name] as JsonValue }
          : {}),
      };
    }),
  };
}

/** Live collision check against active Capsules in the default Project. */
export async function nameProposal(
  operations: ControlPlaneOperations,
  plan: Pick<StoredGitInstallPlan, "id" | "workspaceId" | "capsule">,
): Promise<GitInstallPlanNameProposal> {
  const own = deterministicInitialCapsuleId(plan.id);
  const projectId = defaultProjectId(plan.workspaceId);
  const taken = new Set(
    (await operations.capsules.listCapsules(plan.workspaceId))
      .filter((capsule: Capsule) =>
        capsule.id !== own &&
        capsule.status !== "destroyed" &&
        capsule.environment === plan.capsule.environment &&
        (capsule.projectId === undefined || capsule.projectId === projectId)
      )
      .map((capsule) => capsule.name),
  );
  const current = plan.capsule.name;
  if (!taken.has(current)) return { current, proposed: current, conflict: false };
  const candidate = await alternateInstallName(plan.workspaceId, plan.id);
  return { current, proposed: taken.has(candidate) ? current : candidate, conflict: true };
}

export type AttemptVariablesCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly names: readonly string[] };

/**
 * Cheap pre-claim validation of the confirming request's variables against
 * the captured presentation. Names only ever leave this function.
 */
export function checkAttemptVariables(
  facts: NonNullable<GitInstallAttemptFacts["inputs"]> | undefined,
  variables: Readonly<Record<string, JsonValue>>,
): AttemptVariablesCheck {
  const declared = new Map(
    (facts?.variables ?? []).map((variable) => [variable.name, variable]),
  );
  const unknown = Object.keys(variables).filter((name) => !declared.has(name));
  if (unknown.length > 0) {
    return { ok: false, reason: "install_variable_unknown", names: unknown.sort() };
  }
  const mismatched = Object.entries(variables)
    .filter(([name, value]) => {
      const type = declared.get(name)!.type;
      return (type === "string" && typeof value !== "string") ||
        (type === "number" && typeof value !== "number") ||
        (type === "boolean" && typeof value !== "boolean");
    })
    .map(([name]) => name);
  if (mismatched.length > 0) {
    return {
      ok: false,
      reason: "install_variable_type_mismatch",
      names: mismatched.sort(),
    };
  }
  const missing = [...declared.values()]
    .filter((variable) =>
      variable.required &&
      !Object.prototype.hasOwnProperty.call(variables, variable.name)
    )
    .map((variable) => variable.name);
  if (missing.length > 0) {
    return { ok: false, reason: "install_variable_required", names: missing.sort() };
  }
  const publicUrlVariable = facts?.repositoryAccountsOidcPublicUrlVariable;
  if (
    publicUrlVariable !== undefined &&
    Object.prototype.hasOwnProperty.call(variables, publicUrlVariable) &&
    !isCanonicalHttpsOrigin(variables[publicUrlVariable])
  ) {
    return {
      ok: false,
      reason: "install_variable_invalid",
      names: [publicUrlVariable],
    };
  }
  return { ok: true };
}

function isCanonicalHttpsOrigin(value: JsonValue | undefined): boolean {
  if (typeof value !== "string") return false;
  try {
    const parsed = new URL(value);
    return parsed.protocol === "https:" && parsed.username === "" &&
      parsed.password === "" && parsed.port === "" &&
      parsed.pathname === "/" && parsed.search === "" && parsed.hash === "" &&
      parsed.origin === value;
  } catch {
    return false;
  }
}

/**
 * The single next user action. Pure for every phase except an `inputs`
 * pause, which reads live connections and app names.
 */
export async function userActionFor(
  operations: ControlPlaneOperations,
  plan: StoredGitInstallPlan,
  personalOwner?: string,
): Promise<GitInstallPlanUserAction> {
  switch (plan.phase) {
    case "syncing_source":
    case "compiling_install":
    case "analyzing_compatibility":
    case "creating_capsule":
    case "planning":
      return plan.diagnostic?.code === "install_plan_reconcile_retryable"
        ? { kind: "retry", code: plan.diagnostic.code, restart: false }
        : { kind: "wait", phase: plan.phase };
    case "reviewable":
      return plan.planRunId && plan.capsuleId
        ? { kind: "review_run", planRunId: plan.planRunId, capsuleId: plan.capsuleId }
        : { kind: "none" };
    case "failed":
      return {
        kind: "retry",
        code: plan.diagnostic?.code ?? "install_plan_failed",
        restart: true,
      };
    case "discarded":
      return { kind: "none" };
    case "awaiting_input":
      break;
  }
  if (plan.awaitingInput === "module") {
    return {
      kind: "choose_module",
      modules: plan.attemptFacts?.modules ?? [],
      ...(plan.options.modulePath !== undefined
        ? { requested: plan.options.modulePath }
        : {}),
    };
  }
  const facts = plan.attemptFacts?.inputs;
  // After a started creation only a resubmission is accepted, even when the
  // confirming request carried no variables.
  const resubmitting = plan.creationAttempted === true;
  const resubmit = plan.transientVariableNames ?? [];
  const [connections, interfaces, name] = await Promise.all([
    connectionRequirements(operations, plan, personalOwner),
    interfaceRequirements(operations, plan),
    nameProposal(operations, plan),
  ]);
  let variables: readonly GitInstallPlanVariablePresentation[] = facts?.variables?.map(({ publicEndpoint: _endpoint, ...variable }) => variable) ??
    resubmit.map((variableName) => ({
      name: variableName,
      type: "unknown" as const,
      required: true,
      sensitive: true,
    }));
  // Ownership is projected from the exact immutable repository declaration,
  // never written into the captured facts or inferred from a default's shape.
  if (facts && variables.length > 0 && plan.sourceId && plan.sourceSnapshotId &&
    facts.modulePath === (plan.installModulePath ?? plan.options.modulePath ?? ".")) {
    let snapshot: SourceSnapshot | undefined;
    try {
      snapshot = await operations.getSourceSnapshot(plan.sourceSnapshotId);
    } catch (error) {
      // Missing optional presentation evidence leaves legacy editability;
      // advancing the attempt still requires the canonical snapshot.
      if (!(error instanceof OpenTofuControllerError) || error.code !== "not_found") throw error;
    }
    const manifest = snapshot?.repositoryManifest;
    const modulePath = snapshot && snapshot.id === plan.sourceSnapshotId &&
        snapshot.sourceId === plan.sourceId &&
        snapshot.workspaceId === plan.workspaceId && manifest?.status === "present"
      ? declaredRepositoryManifestModulePath(snapshot, facts.modulePath)
      : undefined;
    if (modulePath && manifest?.status === "present") {
      const module = manifest.document.install.modules[modulePath]!;
      const userNames = new Set(module.inputs
        .filter((entry) => entry.source.kind === "user")
        .map((entry) => entry.name));
      variables = variables.map((variable) => {
        const endpoint = facts.variables.find((entry) => entry.name === variable.name)?.publicEndpoint;
        const declared = module.inputs.find((entry) => entry.name === variable.name);
        const serviceName = module.inputs.find((entry) => entry.name === endpoint?.serviceNameVariable);
        const valid = endpoint && declared?.source.kind === "user" &&
          declared.format === "cloudflare-workers-url" && serviceName?.role === "service_name" &&
          serviceName.source.kind === endpoint.serviceNameSource &&
          module.requires?.some((requirement) => requirement.kind === "http.endpoint" &&
            requirement.deliver.variables?.url === variable.name);
        const baseName = capsuleSlug(plan.capsule.name);
        const suffix = valid && endpoint.serviceNameSource === "workspace_scoped_capsule_name"
          ? workspaceSlugSuffix(plan.workspaceId) : "";
        return { ...variable, userEditable: userNames.has(variable.name),
          ...(valid ? { publicEndpoint: { ...endpoint, suggestedName: suffix ? `${baseName}-${suffix}` : baseName } } : {}) };
      });
    }
  }
  return {
    kind: "provide_inputs",
    modulePath: facts?.modulePath ?? plan.installModulePath ??
      plan.options.modulePath ?? ".",
    resources: facts?.resources ?? [],
    connections,
    interfaces,
    variables,
    name,
    missing: [
      ...(connectionsReady(connections) ? [] : ["connections" as const]),
      ...(interfacesReady(interfaces) ? [] : ["interfaces" as const]),
      ...(name.conflict ? ["name" as const] : []),
    ],
    ...(resubmitting ? { resubmitVariables: [...resubmit] } : {}),
  };
}

const PHASES_BEFORE_CAPSULE: ReadonlySet<string> = new Set([
  "syncing_source",
  "compiling_install",
  "analyzing_compatibility",
  "awaiting_input",
]);

/**
 * Only an attempt whose Capsule cannot exist yet may expire. Once a
 * confirming request started creation a Capsule may exist, so it never does.
 */
export function attemptCanExpire(
  plan: Pick<
    StoredGitInstallPlan,
    "mode" | "phase" | "capsuleId" | "transientVariableNames" | "creationAttempted"
  >,
): boolean {
  return plan.mode === "attempt" &&
    PHASES_BEFORE_CAPSULE.has(plan.phase) &&
    plan.capsuleId === undefined &&
    plan.creationAttempted !== true &&
    (plan.transientVariableNames?.length ?? 0) === 0;
}

/** Projection-only: reads never store or apply this decision. */
export function attemptIsExpired(
  plan: Pick<
    StoredGitInstallPlan,
    | "mode"
    | "phase"
    | "capsuleId"
    | "transientVariableNames"
    | "creationAttempted"
    | "expiresAt"
  >,
  now: number,
): boolean {
  return attemptCanExpire(plan) &&
    typeof plan.expiresAt === "string" &&
    Number.isFinite(Date.parse(plan.expiresAt)) &&
    Date.parse(plan.expiresAt) <= now;
}
