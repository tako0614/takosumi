import { bindRunOwnerDispatch, type RunOwnerDispatch } from "./committed_apply_recovery.ts";
import {
  type CreateTakosumiServiceOptions,
  type CreatedTakosumiService,
  createTakosumiService,
} from "../../core/bootstrap.ts";
import type { AppAdapters } from "../../core/app_context.ts";
import {
  PartitionedSecretBoundaryCrypto,
  selectSecretBoundaryCrypto,
  type SecretBoundaryCrypto,
} from "../../core/adapters/secret-store/memory.ts";
import { createPrivateRunFileGrantCodec } from "../../core/domains/private-run-files/grant.ts";
import { PRIVATE_RUN_FILE_MAX_BYTES } from "../../core/api/private_run_file_routes.ts";
import { appSourceArchiveRootsFromEnv, ObjectKeyArtifactReferenceAllocator } from "../../core/adapters/storage/artifact-references.ts";
import type {
  EnqueueRun,
  OpenTofuRunnerExecutorRegistry,
  ReleaseActivator,
} from "../../core/domains/deploy-control/mod.ts";
import type { OpenTofuControlStore } from "../../core/domains/deploy-control/store.ts";
import type { EnqueueSourceSync } from "../../core/domains/sources/mod.ts";
import type { CapsuleCoordination } from "../../core/domains/deploy-control/capsule_lease.ts";
import { requireRuntimeBindingDerivationKey } from "../../core/domains/deploy-control/runtime_binding_derivation_key.ts";
import { D1GitInstallPlanStore } from "../../core/domains/install-plans/d1_store.ts";
import { d1AccountResourceReader } from "../../core/domains/account-resources/read.ts";
import { D1AppAuthorizationStore } from "../../core/domains/app-authorization/store.ts";
import { D1AppMintLeaseStore } from "../../core/domains/app-authorization/mint-leases.ts";
import { PUBLIC_SESSION_CONTROL_ENDPOINTS } from "../../accounts/service/src/control-route-inventory.ts";
import type { RunnerProfile } from "@takosumi/internal/deploy-control-api";
import type {
  CloudflareWorkerEnv,
  OpenTofuRunAction,
  RunnerHostComposition,
} from "./bindings.ts";
import { workerBillingComposition } from "./billing_rpc.ts";
import { storedServiceCompositionFromEnv } from "./stored-service-usage.ts";
import { createBackupStoredOwnerContext } from "./stored-service-owner-context.ts";
import {
  createCloudflareD1OpenTofuControlStore,
  initializeD1OpenTofuLedgerSchemaBinding,
} from "../../core/adapters/storage/control-d1/store.ts";
import { D1PrivateRunFileRepository } from "./d1_private_run_file_repository.ts";
import { R2PrivateRunFileBlobStore } from "./private_run_file_r2_blob_store.ts";
import {
  backupArtifactStoreFromEnv,
  backupObjectReaderFromR2,
} from "./backup_artifact_store.ts";
import { CloudflareContainerOpenTofuRunner } from "./container_runner.ts";
import {
  createCompositeReleaseActivator,
  createRunnerReleaseActivator,
  releaseActivatorFromEnv,
} from "./release_activator.ts";
import { CloudflareD1ObservabilitySink } from "./d1_observability.ts";
import { createD1InterfaceStores } from "../../core/domains/interfaces/d1_stores.ts";
import { D1AppOwnershipStore } from "../../core/domains/app-ownership/store.ts";
import { ownNotificationActivityObserver } from "./own_notification_dispatch.ts";
import {
  TAKOSUMI_OPERATOR_CAPABILITY_KEYS,
  type TakosumiOperatorCapabilities,
} from "takosumi-contract/capabilities";
import {
  D1AccountsStore,
  issueInterfaceOAuthAccessToken,
  resolveD1AccountsSchemaMode,
  parseWorkspaceMutationsFrozen,
  validateUninstallRequester,
} from "@takosjp/takosumi-accounts-service";
import {
  connectionOAuthDescriptorsFromEnv,
  REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
  referenceCredentialDriversFromEnv,
} from "@takosumi/providers";
import {
  type CredentialRecipeRunCredentialIssuer,
} from "../../core/adapters/vault/driver_ports.ts";
import { isWorkspaceBindableOperatorConnection } from "takosumi-contract/connections";
import { resolveCredentialRecipeHostComposition } from "takosumi-contract/credential-recipe-host";
export { resolveCredentialRecipeHostComposition } from "takosumi-contract/credential-recipe-host";
import {
  createRunCredentialToken,
  runCredentialTokenSecret,
} from "../../core/shared/run_credential_tokens.ts";
import { createConnectionOAuthHelpers } from "../../core/api/connection_oauth_helpers.ts";
import {
  OPERATOR_CONTROL_MCP_INSTALL_CONFIG,
  operatorControlMcpEnabled,
  operatorControlMcpResourceAuthorized,
} from "../../deploy/operator-control-mcp.ts";
import {
  capsulePublicOriginFromPlatformExtensions,
  createPlatformExtensionCapsulePublicOriginLedger,
  platformExtensionProviderCredentialComposition,
} from "../../deploy/platform/platform_extension_provider_credentials.ts";
import { applyCredentialRequiredProviderSources } from "../../deploy/platform/host_install_config_composition.ts";
import {
  createTakosumiAccountsOidcModuleVariableMaterializer,
  type AccountsOidcModuleVariableAccountsLedger,
  type AccountsOidcModuleVariableControlLedger,
} from "../../deploy/platform/accounts_oidc_module_variable_materializer.ts";
import { AUTH_STAGING_ISSUER } from "../../deploy/accounts-cloudflare/src/staging-target.ts";
import { decideInterfaceAppAccess } from "../../core/domains/app-ownership/interface-app-decision.ts";
import {
  createTakosumiRuntimeInputOidcClientSource,
  type RuntimeInputCapsulePublicOrigin,
} from "../../deploy/platform/runtime_input_oidc_client_source.ts";

export interface WorkerPrivateRunFilesComposition {
  /** Exact HTTPS or loopback Core endpoint delivered to the Runner. */
  readonly endpoint: string;
  /** Operator-isolated prefix within the existing R2_ARTIFACTS binding. */
  readonly prefix: string;
  /** Must be the Core private-file contract's exact 16 MiB cap. */
  readonly maxBytes: number;
}

interface WorkerServiceOptions {
  readonly identityReconciliationAuthority?: CreateTakosumiServiceOptions["identityReconciliationAuthority"];
  readonly runnerProfiles?: readonly RunnerProfile[];
  readonly defaultRunnerProfileId?: string;
  readonly runnerExecutors?: OpenTofuRunnerExecutorRegistry;
  /** Host-pinned immutable identities for terminal mutation evidence. */
  readonly executionEvidenceAuthority?: RunnerHostComposition["executionEvidenceAuthority"];
  readonly releaseActivator?: ReleaseActivator;
  readonly enqueueRun?: EnqueueRun;
  readonly enqueueSourceSync?: EnqueueSourceSync;
  /** Complete host-installed recipe catalog; defaults at this composition root. */
  readonly credentialRecipes?: CreateTakosumiServiceOptions["credentialRecipes"];
  /** Complete host-installed app config set; an empty array disables references. */
  readonly operatorInstallConfigs?: CreateTakosumiServiceOptions["operatorInstallConfigs"];
  /** Complete host-installed recipe driver registry. */
  readonly credentialRecipeDrivers?: CreateTakosumiServiceOptions["credentialRecipeDrivers"];
  /** Host-declared fixed-id operator Provider Connections. */
  readonly operatorProviderConnections?: CreateTakosumiServiceOptions["operatorProviderConnections"];
  /** Complete host-installed Source credential driver registry. */
  readonly sourceCredentialDrivers?: CreateTakosumiServiceOptions["sourceCredentialDrivers"];
  /** Host-installed guided connection setup dispatcher. */
  readonly buildConnectionSetupRequest?: CreateTakosumiServiceOptions["buildConnectionSetupRequest"];
  /** Complete host-installed OAuth helper registry. */
  readonly connectionOAuthHelpers?: CreateTakosumiServiceOptions["connectionOAuthHelpers"];
  /** Local/private control-plane ingress. */
  readonly mountInternalLedgerRoutes?: boolean;
  /** Additional host proof for custom/external Interface OAuth resources. */
  readonly interfaceOAuth2ResourceAuthorizer?: CreateTakosumiServiceOptions["interfaceOAuth2ResourceAuthorizer"];
  /**
   * Host authority for the origin a Capsule's Worker is published under.
   *
   * Only a binding-delivered `identity.oidc` grant needs it, and only the
   * host that publishes the Worker knows it: such a grant carries no
   * repository-declared endpoint, because the origin is assigned after the
   * upload. Without it those Capsules fail closed at plan rather than
   * registering a redirect URI for an origin nobody serves.
   */
  readonly capsulePublicOrigin?: RuntimeInputCapsulePublicOrigin;
  /** Explicit host opt-in; absent keeps Cloud private-file routes/grants unmounted. */
  readonly privateRunFiles?: WorkerPrivateRunFilesComposition;
}

export interface WorkerRunOwnerService extends CreatedTakosumiService {
  readonly dispatchOwnedRun: RunOwnerDispatch;
}

export function createWorkerServiceApp(
  env: CloudflareWorkerEnv,
  role: "takosumi-api",
  options: WorkerServiceOptions,
  mode: "run-owner",
): Promise<WorkerRunOwnerService>;
export function createWorkerServiceApp(
  env: CloudflareWorkerEnv,
  role: "takosumi-api",
  options?: WorkerServiceOptions,
): Promise<CreatedTakosumiService>;
export async function createWorkerServiceApp(
  env: CloudflareWorkerEnv,
  role: "takosumi-api",
  options: WorkerServiceOptions = {},
  mode?: "run-owner",
): Promise<CreatedTakosumiService> {
  const billingComposition = workerBillingComposition(env);
  const runtimeEnv = cloudflareRuntimeEnv(env, role);
  const accountsD1SchemaMode = resolveD1AccountsSchemaMode(
    env.TAKOSUMI_ACCOUNTS_D1_SCHEMA_MODE,
  );
  const controlD1SchemaMode = env.TAKOSUMI_CONTROL_D1_SCHEMA_MODE;
  if (
    controlD1SchemaMode !== undefined &&
    controlD1SchemaMode !== "bootstrap" &&
    controlD1SchemaMode !== "predeployed"
  ) {
    throw new TypeError(
      "TAKOSUMI_CONTROL_D1_SCHEMA_MODE must be bootstrap or predeployed",
    );
  }
  await initializeD1OpenTofuLedgerSchemaBinding(
    env.TAKOSUMI_CONTROL_DB,
    controlD1SchemaMode ?? "bootstrap",
  );
  const opentofuControlStore = createCloudflareD1OpenTofuControlStore(
    env.TAKOSUMI_CONTROL_DB,
    {
      schemaMode: controlD1SchemaMode ?? "bootstrap",
    },
  );
  const adapters = createWorkerAdapters(env);
  const enqueueRun = options.enqueueRun ?? openTofuRunOwnerEnqueuer(env);
  const enqueueSourceSync =
    options.enqueueSourceSync ?? openTofuRunOwnerSourceSyncEnqueuer(env);
  const capsuleCoordination = durableObjectCapsuleCoordination(env);
  const opentofuRunner = new CloudflareContainerOpenTofuRunner(env, {
    observability: adapters.observability,
  });
  // Provider-credential Vault crypto (spec §8): the same env-backed, fail-closed
  // secret-boundary AES-GCM the secret store uses. Bootstrap builds the default
  // StaticSecretConnectionVault from this over the shared OpenTofu store, so a
  // Connection's secret values are sealed at register and minted per-phase at
  // plan/apply. Without it the controller fails closed on every provider-using
  // run — the previously-missing wiring that broke provider plan/apply in the
  // deployed worker.
  const secretCrypto = selectSecretBoundaryCrypto({ env: runtimeEnv });
  const privateRunFiles = workerPrivateRunFilesFromOptions(
    env,
    secretCrypto,
    options.privateRunFiles,
  );
  const allowOperatorScopedProviderConnections = envFlag(
    env.TAKOSUMI_ALLOW_OPERATOR_BACKED_PROVIDER_ENVS,
  );
  // Control backups (spec §33 / §26): seal the bundle with the at-rest crypto
  // and write to R2_BACKUPS. Absent binding -> backups stay disabled (501).
  const backupStorage = createBackupStoredOwnerContext(
    new ObjectKeyArtifactReferenceAllocator({
      // Honored only once the configured Runner image advertises that it
      // accepts `apps/` archive keys; until then the Workspace layout.
      appSourceArchiveRoots: appSourceArchiveRootsFromEnv(env.TAKOSUMI_APP_SOURCE_ARCHIVE_ROOTS)
        ? () => opentofuRunner.acceptsAppSourceArchiveRoots()
        : false,
    }),
    storedServiceCompositionFromEnv(env),
    env.R2_BACKUPS,
    env.TAKOSUMI_CONTROL_DB,
  );
  const backupArtifactStore = backupArtifactStoreFromEnv(
    backupStorage.bucket,
    runtimeEnv,
    backupStorage.writeBucket,
  );
  const backupStateObjectReader = backupObjectReaderFromR2(env.R2_STATE);
  const envReleaseActivator = releaseActivatorFromEnv(env, runtimeEnv);
  const runnerReleaseActivator = createRunnerReleaseActivator(opentofuRunner);
  const releaseActivator =
    options.releaseActivator ??
    createCompositeReleaseActivator({
      operator: envReleaseActivator,
      runner: runnerReleaseActivator,
    });
  const operatorCapabilities = operatorCapabilitiesFromEnv(env);
  const accountsStore = env.TAKOSUMI_ACCOUNTS_DB
    ? new D1AccountsStore(env.TAKOSUMI_ACCOUNTS_DB, {
        schemaMode: accountsD1SchemaMode,
      })
    : undefined;
  const accountsIssuer = env.TAKOSUMI_ACCOUNTS_ISSUER;
  const pairwiseSubjectSecret =
    env.TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET;
  const moduleVariableMaterializer = workerRepositoryOidcMaterializer(env, {
    control: {
      getCapsule: (id) => opentofuControlStore.getCapsule(id),
      getInstallConfig: (id) => opentofuControlStore.getInstallConfig(id),
    },
    accounts: accountsStore,
  });
  const interfaceCredentialIssuer = accountsStore
    ? interfaceCredentialIssuerFromAccountsStore(accountsStore)
    : undefined;
  const interfaceOAuth2ResourceAuthorizer =
    workerInterfaceOAuth2ResourceAuthorizer(
      env,
      opentofuControlStore,
      options.interfaceOAuth2ResourceAuthorizer,
    );
  const connectionOAuthHelpers =
    options.connectionOAuthHelpers ??
    createConnectionOAuthHelpers({
      stateSecret: runtimeEnv.TAKOSUMI_CONNECTION_OAUTH_STATE_SECRET,
      descriptors: connectionOAuthDescriptorsFromEnv(runtimeEnv),
    });
  // One durable reservation ledger, read by the Apply-phase credential exchange
  // and written by the plan-time public-origin port. Both lanes use the same
  // Capsule lifecycle CAS adapter, so a plan-pinned reservation is read from
  // and written to the canonical OpenTofu store without a second ledger.
  const capsulePublicOriginReservations =
    createPlatformExtensionCapsulePublicOriginLedger(opentofuControlStore);
  const envCredentialRecipeHost = mergeCredentialRecipeHostContributions(
    env.TAKOSUMI_CREDENTIAL_RECIPE_HOST_COMPOSITION,
    platformExtensionProviderCredentialComposition(env, {
      capsulePublicOriginReservations,
    }),
  );
  // The shipped Worker composes the public-origin port from the SAME
  // provider-neutral extension seam that brokers the provider's credentials, so
  // a Capsule whose OIDC grant is binding-delivered can plan at all. Without a
  // configured route it stays absent and those Capsules keep failing closed.
  const capsulePublicOriginPort =
    options.capsulePublicOrigin === undefined
      ? capsulePublicOriginFromPlatformExtensions(
          env,
          capsulePublicOriginReservations,
        )
      : undefined;
  const capsulePublicOrigin =
    options.capsulePublicOrigin ?? capsulePublicOriginPort?.resolve;
  const credentialRecipeContribution =
    options.operatorProviderConnections === undefined
      ? envCredentialRecipeHost
      : {
          ...(envCredentialRecipeHost ?? {
            credentialRecipes: [],
            credentialRecipeDrivers: {},
          }),
          operatorProviderConnections: [
            ...(envCredentialRecipeHost?.operatorProviderConnections ?? []),
            ...options.operatorProviderConnections,
          ],
        };
  const credentialRecipeHost = resolveCredentialRecipeHostComposition(
    credentialRecipeContribution,
    {
      credentialRecipes:
        options.credentialRecipes ??
        REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes,
      credentialRecipeDrivers:
        options.credentialRecipeDrivers ??
        referenceCredentialDriversFromEnv(runtimeEnv),
      ...(options.credentialRecipes === undefined &&
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRequiredProviderSources
        ? {
            credentialRequiredProviderSources:
              REFERENCE_CREDENTIAL_RECIPE_COMPOSITION
                .credentialRequiredProviderSources,
          }
        : {}),
    },
  );
  const operatorInstallConfigs = applyCredentialRequiredProviderSources(
    options.operatorInstallConfigs ??
      env.TAKOSUMI_INSTALL_CONFIG_COMPOSITION ??
      (operatorControlMcpEnabled(env)
        ? [OPERATOR_CONTROL_MCP_INSTALL_CONFIG]
        : []),
    credentialRecipeHost.credentialRequiredProviderSources,
  );
  const runCredentialIssuer = runCredentialIssuerFromEnv(env);
  // Both lanes materialize the same `runtimeBindingMaterialization` profile, so
  // a composition that configures one must configure the other from the same
  // key or a Capsule's generated secrets would exist in two copies. That is
  // why the key is resolved by one shared function rather than by each lane's
  // own fallback: this one used to map a malformed key to `undefined` and seal
  // silently while the private RPC lane threw mid-apply on the same value.
  // `require…` refuses at composition; absence stays an explicitly declared
  // sealed mode that `/readyz` names.
  const resolvedDerivationKey = requireRuntimeBindingDerivationKey(
    env.TAKOSUMI_RUNTIME_BINDING_DERIVATION_KEY,
  );
  const runtimeBindingDerivationKey =
    resolvedDerivationKey.status === "configured"
      ? resolvedDerivationKey.key
      : undefined;
  // A Capsule whose profile delivers OIDC by bindings needs those four values
  // inside the same run-scoped map as its generated secrets, and their one
  // authority is the Accounts client the private runtime-binding lane already
  // registers. Same store, same issuer, same pairwise secret, same derivation
  // key: one Capsule keeps one client whichever lane hands it to the Worker.
  const runtimeInputOidcClientSource =
    accountsStore &&
      typeof accountsIssuer === "string" &&
      accountsIssuer.length > 0 &&
      typeof pairwiseSubjectSecret === "string" &&
      pairwiseSubjectSecret.length > 0 &&
      runtimeBindingDerivationKey !== undefined &&
      capsulePublicOrigin
      ? createTakosumiRuntimeInputOidcClientSource({
          control: {
            getCapsule: (id) => opentofuControlStore.getCapsule(id),
            getInstallConfig: (id) =>
              opentofuControlStore.getInstallConfig(id),
            getCapsuleExecutionAuthorityEpoch: (id) =>
              opentofuControlStore.getCapsuleExecutionAuthorityEpoch(id),
          },
          accounts: accountsStore,
          issuer: accountsIssuer,
          pairwiseSubjectSecret,
          derivationKey: runtimeBindingDerivationKey,
          capsulePublicOrigin,
          ...(capsulePublicOriginPort
            ? {
                capsulePublicOriginRelease: (authority) =>
                  capsulePublicOriginPort.release(authority),
              }
            : {}),
        })
      : undefined;
  const appOwnershipStore = new D1AppOwnershipStore(env.TAKOSUMI_CONTROL_DB, opentofuControlStore);
  // Late-bound: the observer runs only after the service below exists.
  let ownNotificationOperations: Awaited<ReturnType<typeof createTakosumiService>>["operations"] | undefined;
  const service = await createTakosumiService({
    ...(accountsStore
      ? {
          onActivityRecorded: ownNotificationActivityObserver(() =>
            ownNotificationOperations
              ? {
                  operations: ownNotificationOperations,
                  store: accountsStore,
                  env: env as unknown as Readonly<Record<string, unknown>>,
                  issuer: env.TAKOSUMI_ACCOUNTS_ISSUER,
                }
              : undefined
          ),
        }
      : {}),
    role,
    accountResourceReader: d1AccountResourceReader(env.TAKOSUMI_CONTROL_DB),
    appAuthorizationFactory: (access) => new D1AppAuthorizationStore(env.TAKOSUMI_CONTROL_DB, access),
    appMintLeaseStore: new D1AppMintLeaseStore(env.TAKOSUMI_CONTROL_DB),
    ...(accountsStore ? { publicSessionControlEndpoints: PUBLIC_SESSION_CONTROL_ENDPOINTS } : {}),
    ...(accountsStore ? {
      validateUninstallRequester: (requester, workspaceId) =>
        validateUninstallRequester(accountsStore, requester, workspaceId),
      validateUninstallRequesterAt: (requester, workspaceId, validAtMs) =>
        validateUninstallRequester(accountsStore, requester, workspaceId, validAtMs),
    } : {}),
    runtimeEnv,
    adapters,
    // The shipped Worker explicitly selects the reference provider package.
    // `createTakosumiService` itself has no implicit recipe/setup authority.
    credentialRecipes: credentialRecipeHost.credentialRecipes,
    operatorInstallConfigs,
    credentialRecipeDrivers: credentialRecipeHost.credentialRecipeDrivers,
    ...(credentialRecipeHost.operatorProviderConnections
      ? {
          operatorProviderConnections:
            credentialRecipeHost.operatorProviderConnections,
        }
      : {}),
    ...(runCredentialIssuer ? { runCredentialIssuer } : {}),
    sourceCredentialDrivers:
      options.sourceCredentialDrivers ??
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.sourceCredentialDrivers,
    buildConnectionSetupRequest:
      options.buildConnectionSetupRequest ??
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.buildConnectionSetupRequest,
    ...(connectionOAuthHelpers ? { connectionOAuthHelpers } : {}),
    opentofuControlStore,
    ...(options.identityReconciliationAuthority ? { identityReconciliationAuthority: options.identityReconciliationAuthority } : {}),
    ...(moduleVariableMaterializer ? { moduleVariableMaterializer } : {}),
    ...(runtimeBindingDerivationKey ? { runtimeBindingDerivationKey } : {}),
    ...(runtimeInputOidcClientSource ? { runtimeInputOidcClientSource } : {}),
    gitInstallPlanStore: new D1GitInstallPlanStore(
      env.TAKOSUMI_CONTROL_DB,
    ),
    artifactReferenceAllocator: backupStorage.allocator,
    interfaceStores: createD1InterfaceStores(env.TAKOSUMI_CONTROL_DB),
    appOwnershipStore,
    // Capsule-owned Interfaces are decided per app (TASK-0118 9.1): every
    // write by an account actor, Workspace-bound or not, needs the app's
    // owner or member; an app without an ownership row keeps the Workspace
    // decision.
    // A personal access token limited to apps (`app_ids`) reaches only those.
    authorizeInterfaceApp: ({ actor, capsuleId, action }) =>
      actor.appIds !== undefined && !actor.appIds.includes(capsuleId)
        ? false
        : decideInterfaceAppAccess(
          { appOwnership: appOwnershipStore, appAccess: appOwnershipStore },
          { accountId: actor.actorAccountId, capsuleId, action },
        ),
    workspaceMutationsFrozen: parseWorkspaceMutationsFrozen(
      env.TAKOSUMI_ACCOUNTS_WORKSPACE_MUTATIONS_FROZEN,
    ),
    ...(env.TAKOSUMI_INTERFACE_PROJECTION_SINK
      ? { interfaceProjectionSink: env.TAKOSUMI_INTERFACE_PROJECTION_SINK }
      : {}),
    ...(interfaceCredentialIssuer ? { interfaceCredentialIssuer } : {}),
    interfaceOAuth2ResourceAuthorizer,
    operatorCapabilities,
    opentofuRunner,
    ...(options.runnerExecutors
      ? { opentofuRunnerExecutors: options.runnerExecutors }
      : {}),
    ...(options.executionEvidenceAuthority
      ? { executionEvidenceAuthority: options.executionEvidenceAuthority }
      : {}),
    allowOperatorScopedProviderConnections,
    secretCrypto,
    ...(privateRunFiles ? { privateRunFiles } : {}),
    ...billingComposition,
    // GA async run lifecycle: every create path persists the Run `queued` and
    // schedules its per-run RUN_OWNER directly. The Worker never falls back to
    // inline execution or an unowned Queue handoff when RUN_OWNER is absent;
    // scheduling fails closed at the binding boundary instead.
    enqueueRun,
    enqueueSourceSync,
    // Environment lease (spec §10.2): front the shared CoordinationObject so the
    // apply consumer serializes write runs per environment across isolates.
    ...(capsuleCoordination ? { capsuleCoordination } : {}),
    ...(options.runnerProfiles
      ? { runnerProfiles: options.runnerProfiles }
      : {}),
    ...(options.defaultRunnerProfileId
      ? { defaultRunnerProfileId: options.defaultRunnerProfileId }
      : {}),
    ...(options.mountInternalLedgerRoutes === true
      ? { mountInternalLedgerRoutes: true }
      : {}),
    ...(backupArtifactStore ? { backupArtifactStore } : {}),
    ...(backupStateObjectReader ? { backupStateObjectReader } : {}),
    ...(backupArtifactStore ? { serviceDataBackupRunner: opentofuRunner } : {}),
    ...(releaseActivator ? { releaseActivator } : {}),
  });
  ownNotificationOperations = service.operations;
  if (mode === "run-owner") {
    return Object.assign(service, {
      dispatchOwnedRun: bindRunOwnerDispatch(service, opentofuRunner),
    });
  }
  return service;
}

function workerPrivateRunFilesFromOptions(
  env: CloudflareWorkerEnv,
  cryptoBoundary: SecretBoundaryCrypto,
  configuration: WorkerPrivateRunFilesComposition | undefined,
): CreateTakosumiServiceOptions["privateRunFiles"] | undefined {
  if (configuration === undefined) return undefined;
  if (configuration.maxBytes !== PRIVATE_RUN_FILE_MAX_BYTES) {
    throw new TypeError("Cloud private run files require the exact 16 MiB cap");
  }
  if (!(cryptoBoundary instanceof PartitionedSecretBoundaryCrypto)) {
    throw new TypeError("Cloud private run files require configured partitioned encryption");
  }
  if (!env.R2_ARTIFACTS) {
    throw new TypeError("Cloud private run files require the R2_ARTIFACTS binding");
  }
  const grants = createPrivateRunFileGrantCodec({ cryptoBoundary });
  const repository = new D1PrivateRunFileRepository(env.TAKOSUMI_CONTROL_DB);
  const blobs = new R2PrivateRunFileBlobStore({
    bucket: env.R2_ARTIFACTS,
    storageUsage: storedServiceCompositionFromEnv(env),
    writeAuthority: repository,
    prefix: configuration.prefix,
    cryptoBoundary,
    maxBytes: configuration.maxBytes,
  });
  return {
    endpoint: configuration.endpoint,
    grants,
    repository,
    blobs,
    maxBytes: configuration.maxBytes,
  };
}

function mergeCredentialRecipeHostContributions(
  left: import("takosumi-contract/credential-recipe-host").CredentialRecipeHostComposition | undefined,
  right: import("takosumi-contract/credential-recipe-host").CredentialRecipeHostComposition | undefined,
): import("takosumi-contract/credential-recipe-host").CredentialRecipeHostComposition | undefined {
  if (!left) return right;
  if (!right) return left;
  const duplicateDriver = Object.keys(left.credentialRecipeDrivers).find((key) =>
    Object.prototype.hasOwnProperty.call(right.credentialRecipeDrivers, key)
  );
  if (duplicateDriver) {
    throw new TypeError(
      `Credential Recipe driver ${duplicateDriver} must have one host owner`,
    );
  }
  return {
    credentialRecipes: [
      ...left.credentialRecipes,
      ...right.credentialRecipes,
    ],
    credentialRecipeDrivers: {
      ...left.credentialRecipeDrivers,
      ...right.credentialRecipeDrivers,
    },
    ...(left.credentialRequiredProviderSources !== undefined ||
    right.credentialRequiredProviderSources !== undefined
      ? {
          credentialRequiredProviderSources: Array.from(
            new Set([
              ...(left.credentialRequiredProviderSources ?? []),
              ...(right.credentialRequiredProviderSources ?? []),
            ]),
          ).sort(),
        }
      : {}),
    operatorProviderConnections: [
      ...(left.operatorProviderConnections ?? []),
      ...(right.operatorProviderConnections ?? []),
    ],
  };
}

/**
 * Keeps signing material inside the OSS composition root. Vault supplies the
 * verified connection and canonical Run, adds the installed recipe's exact
 * audience/scopes, and lets the recipe driver request only a bounded TTL.
 */
function runCredentialIssuerFromEnv(
  env: CloudflareWorkerEnv,
): CredentialRecipeRunCredentialIssuer | undefined {
  const secret = runCredentialTokenSecret(env);
  if (!secret) return undefined;
  return async ({ connection, run, request }) => {
    if (!isWorkspaceBindableOperatorConnection(connection)) {
      throw new Error(
        `connection ${connection.id} is not authorized for Run credential issuance`,
      );
    }
    return await createRunCredentialToken({
      secret,
      audience: request.audience,
      subject: run.installingPrincipalId,
      workspaceId: run.workspaceId,
      capsuleId: run.capsuleId,
      runId: run.runId,
      installingPrincipalId: run.installingPrincipalId,
      connectionId: connection.id,
      provider: connection.provider,
      phase: run.phase,
      scopes: request.scopes,
      ...(request.ttlSeconds !== undefined
        ? { ttlSeconds: request.ttlSeconds }
        : {}),
    });
  };
}

function interfaceCredentialIssuerFromAccountsStore(
  store: import("@takosjp/takosumi-accounts-service").AccountsStore,
): NonNullable<
  NonNullable<
    Parameters<typeof createTakosumiService>[0]
  >["interfaceCredentialIssuer"]
> {
  return {
    issuePrincipalOAuth2Token: async (input) => {
      const issued = await issueInterfaceOAuthAccessToken({
        store,
        subject: input.subjectId,
        workspaceId: input.workspaceId,
        ...(input.interfaceOwnerRef.kind === "Capsule"
          ? { capsuleId: input.interfaceOwnerRef.id }
          : {}),
        audience: input.resource,
        permission: input.permission,
        interfaceId: input.interfaceId,
        bindingId: input.bindingId,
        interfaceRevision: input.interfaceResolvedRevision,
        now: Date.parse(input.issuedAt),
      });
      return {
        accessToken: issued.accessToken,
        expiresAt: new Date(issued.expiresAt).toISOString(),
      };
    },
  };
}

export function workerRepositoryOidcMaterializer(
  env: Partial<Pick<CloudflareWorkerEnv,
    "TAKOSUMI_ACCOUNTS_ISSUER" | "TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET" |
    "TAKOSUMI_ENVIRONMENT" | "TAKOSUMI_SHARED_AUTH_PROFILE" | "TAKOSUMI_SHARED_AUTH_ORIGIN">>,
  input: {
    readonly control: AccountsOidcModuleVariableControlLedger;
    readonly accounts: AccountsOidcModuleVariableAccountsLedger | undefined;
  },
) {
  const issuer = env.TAKOSUMI_ACCOUNTS_ISSUER;
  const pairwiseSubjectSecret = env.TAKOSUMI_ACCOUNTS_OIDC_PAIRWISE_SUBJECT_SECRET;
  if (!input.accounts ||
      typeof issuer !== "string" || issuer.length === 0 ||
      typeof pairwiseSubjectSecret !== "string" || pairwiseSubjectSecret.length === 0) {
    return undefined;
  }
  const sharedStaging =
    env.TAKOSUMI_ENVIRONMENT === "staging" &&
    env.TAKOSUMI_SHARED_AUTH_PROFILE === "shared-account" &&
    issuer === "https://app-staging.takosumi.com" &&
    env.TAKOSUMI_SHARED_AUTH_ORIGIN === issuer;
  return createTakosumiAccountsOidcModuleVariableMaterializer({
    control: input.control,
    accounts: input.accounts,
    issuer: sharedStaging ? AUTH_STAGING_ISSUER : issuer,
    ...(sharedStaging ? { retainedIssuer: issuer } : {}),
    pairwiseSubjectSecret,
  });
}

export function workerInterfaceOAuth2ResourceAuthorizer(
  env: CloudflareWorkerEnv,
  store: Pick<OpenTofuControlStore, "getPublicHostReservation">,
  additional?: CreateTakosumiServiceOptions["interfaceOAuth2ResourceAuthorizer"],
): NonNullable<
  CreateTakosumiServiceOptions["interfaceOAuth2ResourceAuthorizer"]
> {
  return async (input) => {
    if (operatorControlMcpResourceAuthorized(env, input)) {
      // The host proves only its own enabled, versioned adapter route. The
      // Capsule still cannot grant a Binding; an operator/installer owns that
      // separate service-side authorization.
      return true;
    }
    if (input.ownerRef.kind === "Capsule") {
      const hostname = new URL(input.resource).hostname.toLowerCase();
      const reservation = await store.getPublicHostReservation(hostname);
      if (
        reservation?.status === "reserved" &&
        reservation.workspaceId === input.workspaceId &&
        reservation.capsuleId === input.ownerRef.id
      ) {
        return true;
      }
    }
    return additional ? await additional(input) : false;
  };
}

function operatorCapabilitiesFromEnv(
  env: CloudflareWorkerEnv,
): Partial<TakosumiOperatorCapabilities> {
  const capabilities = {} as Record<string, boolean>;
  for (const key of parseCapabilityList(
    env.TAKOSUMI_OPERATOR_CAPABILITIES,
    TAKOSUMI_OPERATOR_CAPABILITY_KEYS,
  )) {
    capabilities[key] = true;
  }
  return capabilities;
}

function parseCapabilityList<T extends string>(
  value: unknown,
  allowed: readonly T[],
): readonly T[] {
  if (typeof value !== "string" || value.trim().length === 0) return [];
  const raw = value.trim();
  const allowedSet = new Set<T>(allowed);
  const tokens = raw === "all" ? [...allowed] : parseCapabilityTokens(raw);
  const out: T[] = [];
  const seen = new Set<T>();
  for (const token of tokens) {
    if (!allowedSet.has(token as T)) continue;
    const key = token as T;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
}

function parseCapabilityTokens(raw: string): readonly string[] {
  if (raw.startsWith("[")) {
    try {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        return parsed.filter(
          (item): item is string => typeof item === "string",
        );
      }
    } catch {
      return [];
    }
  }
  return raw
    .split(/[,\s]+/u)
    .map((item) => item.trim())
    .filter(Boolean);
}

function envFlag(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value !== "string") return false;
  const normalized = value.trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

class CoordinationTransportUnavailableError extends Error {
  readonly retryable = true;
  readonly reason = "coordination_transport_unavailable";
  readonly originalError?: unknown;

  constructor(path: string, originalError?: unknown) {
    super(`coordination ${path} transport unavailable`);
    this.name = "CoordinationTransportUnavailableError";
    this.originalError = originalError;
  }
}

class CoordinationRequestError extends Error {
  readonly retryable = false;

  constructor(path: string, status: number) {
    super(`coordination ${path} request failed with status ${status}`);
    this.name = "CoordinationRequestError";
  }
}

/**
 * Builds a {@link CapsuleCoordination} that fronts the shared
 * {@link CoordinationObject} via its `acquire-lease` / `renew-lease` /
 * `release-lease` POST API. Returns undefined when the DO binding is absent,
 * leaving the controller on its in-process serialization. The same single DO
 * instance (`takosumi-control-plane`) backs the lease keyspace used by the rest
 * of the coordination surface, so environment leases share that storage.
 */
export function durableObjectCapsuleCoordination(
  env: CloudflareWorkerEnv,
): CapsuleCoordination | undefined {
  const namespace = env.COORDINATION;
  if (!namespace) return undefined;
  const stub = () =>
    namespace.get(namespace.idFromName("takosumi-control-plane"));
  const post = async (path: string, body: unknown): Promise<unknown> => {
    let response: Response;
    try {
      response = await stub().fetch(
        new Request(`https://takos-coordination.internal/${path}`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        }),
      );
    } catch (error) {
      throw new CoordinationTransportUnavailableError(path, error);
    }
    let payload: { result?: unknown; error?: string };
    try {
      payload = (await response.json()) as {
        result?: unknown;
        error?: string;
      };
    } catch (error) {
      throw new CoordinationTransportUnavailableError(path, error);
    }
    if (!response.ok || payload.error) {
      if (
        response.status >= 500 ||
        response.status === 408 ||
        response.status === 429
      ) {
        throw new CoordinationTransportUnavailableError(path);
      }
      throw new CoordinationRequestError(path, response.status);
    }
    return payload.result;
  };
  return {
    async acquireLease(input) {
      const result = (await post("acquire-lease", {
        scope: input.scope,
        holderId: input.holderId,
        ttlMs: input.ttlMs,
        ...(input.joinExistingHolder === true
          ? { joinExistingHolder: true }
          : {}),
      })) as {
        scope: string;
        holderId: string;
        token: string;
        referenceId?: string;
        acquired: boolean;
        expiresAt: string;
      };
      return result;
    },
    async renewLease(input) {
      return (await post("renew-lease", {
        scope: input.scope,
        holderId: input.holderId,
        token: input.token,
        ...(input.referenceId ? { referenceId: input.referenceId } : {}),
        ttlMs: input.ttlMs,
      })) as {
        scope: string;
        holderId: string;
        token: string;
        acquired: boolean;
        expiresAt: string;
      };
    },
    async releaseLease(input) {
      return (await post("release-lease", {
        scope: input.scope,
        holderId: input.holderId,
        token: input.token,
        ...(input.referenceId ? { referenceId: input.referenceId } : {}),
      })) as boolean;
    },
  };
}

/**
 * Fast async run lifecycle: schedule the per-run owner DO directly when the
 * binding exists. The owner already persists only run identity, owns retries,
 * and performs long dispatch from its alarm, so routing through Queue first only
 * adds delivery latency on the first deploy path.
 */
function openTofuRunOwnerEnqueuer(env: CloudflareWorkerEnv): EnqueueRun {
  return async (dispatch) => {
    await scheduleOpenTofuRunOwner(env, {
      action: dispatch.action,
      runId: dispatch.runId,
      workspaceId: dispatch.workspaceId,
      messageId: directRunOwnerMessageId(dispatch.runId),
      queueAttempt: 1,
      cause: dispatch.cause,
    });
  };
}

function openTofuRunOwnerSourceSyncEnqueuer(
  env: CloudflareWorkerEnv,
): EnqueueSourceSync {
  return async (dispatch) => {
    await scheduleOpenTofuRunOwner(env, {
      action: "source_sync",
      runId: dispatch.runId,
      workspaceId: dispatch.workspaceId,
      messageId: directRunOwnerMessageId(dispatch.runId),
      queueAttempt: 1,
    });
  };
}

async function scheduleOpenTofuRunOwner(
  env: CloudflareWorkerEnv,
  dispatch: {
    readonly action: OpenTofuRunAction;
    readonly runId: string;
    readonly workspaceId: string;
    readonly queueAttempt: number;
    readonly messageId: string;
    readonly cause?: "controller_retry";
  },
): Promise<void> {
  const namespace = env.RUN_OWNER;
  if (!namespace) {
    throw new Error("RUN_OWNER binding is not configured");
  }
  const response = await namespace
    .get(namespace.idFromName(dispatch.runId))
    .fetch(
      new Request("https://opentofu-run-owner/start", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          kind: "takosumi.opentofu-run-owner.start@v1",
          action: dispatch.action,
          runId: dispatch.runId,
          workspaceId: dispatch.workspaceId,
          queueAttempt: dispatch.queueAttempt,
          messageId: dispatch.messageId,
          ...(dispatch.cause ? { cause: dispatch.cause } : {}),
        }),
      }),
    );
  if (!response.ok) {
    throw new Error("opentofu run owner scheduling failed");
  }
}

function directRunOwnerMessageId(runId: string): string {
  return `direct:${runId}:${Date.now().toString(36)}`;
}

function createWorkerAdapters(env: CloudflareWorkerEnv): AppAdapters {
  return {
    observability: new CloudflareD1ObservabilitySink({
      db: env.TAKOSUMI_CONTROL_DB,
    }),
  };
}

function cloudflareRuntimeEnv(
  env: CloudflareWorkerEnv,
  role: "takosumi-api",
): Record<string, string | undefined> {
  const runtimeEnv: Record<string, string | undefined> = {
    TAKOSUMI_PROCESS_ROLE: role,
    TAKOSUMI_RUNTIME_MODE: "cloudflare-worker",
  };
  for (const [key, value] of Object.entries(env)) {
    if (
      typeof value === "string" ||
      typeof value === "number" ||
      typeof value === "boolean"
    ) {
      runtimeEnv[key] = String(value);
    }
  }
  return runtimeEnv;
}
