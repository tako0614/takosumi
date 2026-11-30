import { expect, test } from "bun:test";
import { publicCapsule as controllerPublicCapsule } from "../../../../core/domains/deploy-control/mod.ts";
import type { ControlPlaneOperations } from "../../../../accounts/service/src/control-operations.ts";
import {
  createControlOperationsSharedAttempt,
  handleAuthenticatedControlRoute,
  handleControlRoute,
  isControlRoutePath,
} from "../../../../accounts/service/src/control-routes.ts";
import { handleProjects } from "../../../../accounts/service/src/control/projects.ts";
import { handleCapsules } from "../../../../accounts/service/src/control/capsules.ts";
import { handleStateVersions } from "../../../../accounts/service/src/control/state-versions.ts";
import {
  controllerErrorResponse,
  canAccessWorkspace,
  publicCapsule,
  type ControlDispatchContext,
} from "../../../../accounts/service/src/control/shared.ts";
import { handleWorkspaces } from "../../../../accounts/service/src/control/workspaces.ts";
import { handleAccountWorkspaceViews } from "../../../../accounts/service/src/control/account-workspace-views.ts";
import { handleDashboard } from "../../../../accounts/service/src/control/dashboard.ts";
import { handleProviderConnections } from "../../../../accounts/service/src/control/providers.ts";
import {
  InMemoryAccountsStore,
  type AccountsStore,
} from "../../../../accounts/service/src/store.ts";
import { encodeCursor } from "../../../../contract/pagination.ts";
import { WorkspacesService } from "../../../../core/domains/workspaces/mod.ts";
import {
  InMemoryOpenTofuControlStore,
  WorkspaceManagementAdmissionConflictError,
  type WorkspaceManagementAuthority,
} from "../../../../core/domains/deploy-control/store.ts";
import {
  CloudflareD1OpenTofuControlStore,
  ensureD1OpenTofuLedgerSchema,
} from "../../../../worker/src/d1_opentofu_store.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";

const workspace = {
  id: "ws_owner",
  handle: "owner",
  displayName: "Owner",
  type: "personal" as const,
  ownerUserId: "tsub_owner",
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
};

const otherWorkspace = {
  ...workspace,
  id: "ws_other",
  handle: "other",
  displayName: "Other",
};

test("public Capsule projection strips physical ownership and storage coordinates", () => {
  const capsule = {
    id: "cap1", workspaceId: workspace.id, name: "App",
    ownerAccountId: "owner", ownershipEpoch: 4,
    managementState: "draining", managementEpoch: 8,
    storageRoot: "private-root",
  } as unknown as Parameters<typeof controllerPublicCapsule>[0];
  for (const projected of [publicCapsule(capsule), controllerPublicCapsule(capsule)]) {
    expect(projected).toMatchObject({ id: "cap1", name: "App" });
    for (const field of ["ownerAccountId", "ownershipEpoch", "managementState", "managementEpoch", "storageRoot"]) {
      expect(projected).not.toHaveProperty(field);
    }
  }
});

function workspaceAuthorizationOperations(input?: {
  readonly onGetWorkspace?: (workspaceId: string) => void;
}): ControlPlaneOperations {
  const workspaces = [workspace, otherWorkspace];
  return {
    workspaces: {
      getWorkspace: async (workspaceId: string) => {
        input?.onGetWorkspace?.(workspaceId);
        const found = workspaces.find(
          (candidate) => candidate.id === workspaceId,
        );
        if (!found) throw new Error("workspace not found");
        return found;
      },
      listWorkspacesForAccount: async () => workspaces,
      createWorkspace: async () => {
        throw new Error("scoped credential must not create a Workspace");
      },
    },
    members: {
      listMembers: async () => [],
    },
  } as unknown as ControlPlaneOperations;
}

async function authenticatedControlRequest(input: {
  readonly store: InMemoryAccountsStore;
  readonly operations: ControlPlaneOperations;
  readonly token: string;
  readonly path: string;
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string;
  /** Legacy route characterization opts out; separate tests exercise default freeze. */
  readonly workspaceMutationsFrozen?: boolean;
}): Promise<Response> {
  const url = new URL(`https://app.example.test${input.path}`);
  const response = await handleControlRoute({
    request: new Request(url, {
      method: input.method ?? "GET",
      headers: {
        ...input.headers,
        authorization: `Bearer ${input.token}`,
      },
      ...(input.body !== undefined ? { body: input.body } : {}),
    }),
    url,
    store: input.store,
    operations: input.operations,
    workspaceMutationsFrozen: input.workspaceMutationsFrozen ?? false,
  });
  expect(response).toBeDefined();
  return response!;
}

test("release-owned ProviderConnection projection bypasses the durable provider list", async () => {
  let durableListReads = 0;
  let releaseProjectionReads = 0;
  const fixed = {
    id: "conn_release_takoform",
    provider: "takoform",
    providerSource: "registry.opentofu.org/tako0614/takoform",
    kind: "takosumi_cloud_takoform",
    scope: "operator",
    status: "verified",
    materialization: "run-issued",
    credentialRecipe: {
      id: "takosumi-cloud-takoform-v02",
      authMode: "broker",
      runIssuance: {
        context: "capsule-run.v1",
        operatorConnection: "workspace-bindable",
        storedMaterial: "none",
        audience: "takosumi-cloud-takoform.v1",
        scopes: ["takoform:invoke"],
      },
    },
    createdAt: "1970-01-01T00:00:00.000Z",
    updatedAt: "1970-01-01T00:00:00.000Z",
  } as const;
  const operations = {
    ...workspaceAuthorizationOperations(),
    connections: {
      listProviderConnections: async () => {
        durableListReads += 1;
        return [];
      },
      listReleaseOwnedProviderConnections: async () => {
        releaseProjectionReads += 1;
        return [fixed];
      },
    },
  } as unknown as ControlPlaneOperations;
  const request = new Request(
    "https://app.example.test/api/v1/provider-connections?workspaceId=ws_owner&projection=release-owned",
  );

  const response = await handleProviderConnections(
    context(operations, request),
    ["provider-connections"],
    "GET",
  );

  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual({ providerConnections: [fixed] });
  expect(releaseProjectionReads).toBe(1);
  expect(durableListReads).toBe(0);
});

test("ProviderConnection inventory lists only the caller's own connections (TASK-0118 P9.1-d)", async () => {
  const row = (id: string, ownerAccountId?: string) => ({
    id, workspaceId: workspace.id, scope: "workspace", provider: "aws", providerSource: "registry.opentofu.org/hashicorp/aws",
    status: "verified", ...(ownerAccountId ? { ownerAccountId } : {}), createdAt: workspace.createdAt, updatedAt: workspace.createdAt,
  });
  const operations = {
    ...workspaceAuthorizationOperations(),
    members: { getMember: async () => ({ workspaceId: workspace.id, accountId: "tsub_member", status: "active", roles: ["member"] }) },
    // The Workspace owner's connection, a legacy row without an owner (the
    // Workspace owner's) and the member's own.
    connections: { listProviderConnections: async () => [row("conn_owner", "tsub_owner"), row("conn_legacy"), row("conn_member", "tsub_member")] },
  } as unknown as ControlPlaneOperations;
  const listed = async (subject: string) => {
    const request = new Request("https://app.example.test/api/v1/provider-connections?workspaceId=ws_owner");
    const response = await handleProviderConnections({ ...context(operations, request), session: { subject } }, ["provider-connections"], "GET");
    expect(response?.status).toBe(200);
    return ((await response!.json()).providerConnections as { id: string }[]).map((connection) => connection.id);
  };
  expect(await listed("tsub_member")).toEqual(["conn_member"]);
  expect(await listed("tsub_owner")).toEqual(["conn_owner", "conn_legacy"]);
});

test("app-scoped PATs cannot use legacy Workspace authorization even with a Workspace binding", async () => {
  const operations = workspaceAuthorizationOperations();
  expect(await canAccessWorkspace({
    operations,
    store: new InMemoryAccountsStore(),
    session: { subject: "tsub_owner", appIds: ["cap1"] },
    workspaceId: workspace.id,
    capsuleId: "cap1",
  })).toBe(false);
  expect(await canAccessWorkspace({
    operations,
    store: new InMemoryAccountsStore(),
    session: { subject: "tsub_owner", credential: "personal-access-token", appIds: ["cap1"], workspaceId: workspace.id },
    workspaceId: workspace.id,
    capsuleId: "cap1",
  })).toBe(false);
  expect(await canAccessWorkspace({
    operations,
    store: new InMemoryAccountsStore(),
    session: { subject: "tsub_owner", credential: "oauth-access-token", appIds: ["cap1"], workspaceId: workspace.id },
    workspaceId: workspace.id,
    capsuleId: "cap1",
  })).toBe(true);
  let live = true;
  const appOperations = {
    ...operations,
    appAccess: {
      resolveAppAccess: async () => live
        ? { capsuleId: "cap1", role: "owner", ownerAccountId: "tsub_owner", ownershipEpoch: 1 }
        : undefined,
    },
    capsules: { getCapsule: async (id: string) => ({ id, workspaceId: workspace.id }) },
  } as unknown as ControlPlaneOperations;
  const pat = { subject: "tsub_owner", credential: "personal-access-token" as const,
    appIds: ["cap1"], workspaceId: workspace.id };
  expect(await canAccessWorkspace({ operations: appOperations, store: new InMemoryAccountsStore(),
    session: pat, workspaceId: workspace.id, capsuleId: "cap1" })).toBe(true);
  expect(await canAccessWorkspace({ operations: appOperations, store: new InMemoryAccountsStore(),
    session: pat, workspaceId: workspace.id, capsuleId: "cap2" })).toBe(false);
  live = false;
  expect(await canAccessWorkspace({ operations: appOperations, store: new InMemoryAccountsStore(),
    session: pat, workspaceId: workspace.id, capsuleId: "cap1" })).toBe(false);
});

test("source-ref GET needs write scope before starting a runner resolution", async () => {
  const store = new InMemoryAccountsStore();
  for (const [token, scopes] of [["read-source-ref", ["read"]], ["write-source-ref", ["write"]]] as const) {
    store.savePersonalAccessToken(token, {
      tokenId: token, tokenPrefix: "source", subject: "tsub_owner", name: "source ref",
      scopes: [...scopes], createdAt: Date.now(),
    });
  }
  let started = 0;
  const operations = { resolveStableSourceTag: async () => { started++; return { tag: "v1.2.3" }; } } as unknown as ControlPlaneOperations;
  const path = "/api/v1/source-ref-resolutions?url=https%3A%2F%2Fexample.test%2Frepo.git";
  const denied = await authenticatedControlRequest({ store, operations, token: "read-source-ref", path });
  expect(denied.status).toBe(403);
  expect(started).toBe(0);
  const trailing = await authenticatedControlRequest({ store, operations, token: "read-source-ref", path: "/api/v1/source-ref-resolutions/?url=https%3A%2F%2Fexample.test%2Frepo.git" });
  expect(trailing.status).toBe(403);
  expect(started).toBe(0);
  const allowed = await authenticatedControlRequest({ store, operations, token: "write-source-ref", path });
  expect(allowed.status).toBe(200);
  expect(started).toBe(1);
});

test("Workspace-bound appIds reach the three legacy delegated Workspace routes", async () => {
  for (const bound of [true, false]) {
    const store = new InMemoryAccountsStore();
    const token = `fixture-delegated-${bound}`;
    store.savePersonalAccessToken(token, {
      tokenId: `pat_delegated_${bound}`, tokenPrefix: "fixture", subject: "tsub_owner",
      name: "delegated", scopes: ["read", "write"],
      ...(bound ? { workspaceId: workspace.id } : {}),
      appIds: ["cap1"], createdAt: Date.now(),
    });
    for (const [path, method] of [
      [`/api/v1/workspaces/${workspace.id}/capsules`, "GET"],
      [`/api/v1/workspaces/${workspace.id}/install-plans`, "GET"],
      [`/api/v1/workspaces/${workspace.id}/install-plans`, "POST"],
      [`/api/v1/workspaces/${workspace.id}/ui-surfaces`, "GET"],
    ] as const) {
      let initializations = 0;
      const url = new URL(`https://app.example.test${path}`);
      const response = await handleControlRoute({
        request: new Request(url, { method, headers: { authorization: `Bearer ${token}` } }),
        url, store,
        resolveOperations: async () => { initializations++; return undefined; },
      });
      expect(response?.status).toBe(bound ? 503 : 403);
      expect(initializations).toBe(bound ? 1 : 0);
    }
  }
});

test("Workspace-scoped PAT and OAuth credentials cannot select another Workspace", async () => {
  for (const credential of ["pat", "oauth"] as const) {
    const store = new InMemoryAccountsStore();
    const token = `opaque-${credential}-workspace-scope`;
    if (credential === "pat") {
      store.savePersonalAccessToken(token, {
        tokenId: "pat_workspace_scope",
        tokenPrefix: "display",
        subject: "tsub_owner",
        name: "Workspace automation",
        scopes: ["read"],
        workspaceId: workspace.id,
        createdAt: Date.now(),
      });
    } else {
      store.saveAccessToken(token, {
        clientId: "client_workspace_scope",
        scope: "capsules:read",
        subject: "client-local-subject",
        takosumiSubject: "tsub_owner",
        workspaceId: workspace.id,
        expiresAt: Date.now() + 60_000,
      });
    }
    let workspaceReads = 0;
    const operations = workspaceAuthorizationOperations({
      onGetWorkspace: () => {
        workspaceReads += 1;
      },
    });

    const denied = await authenticatedControlRequest({
      store,
      operations,
      token,
      path: `/api/v1/workspaces/${otherWorkspace.id}`,
    });
    expect(denied.status).toBe(403);
    expect(workspaceReads).toBe(0);

    const allowed = await authenticatedControlRequest({
      store,
      operations,
      token,
      path: `/api/v1/workspaces/${workspace.id}`,
    });
    expect(allowed.status).toBe(200);
    expect(workspaceReads).toBe(2);

    const invalidDashboardSelection = await authenticatedControlRequest({
      store,
      operations,
      token,
      path: `/api/v1/dashboard/bootstrap?workspaceId=${otherWorkspace.id}`,
    });
    expect(invalidDashboardSelection.status).toBe(403);
    expect(workspaceReads).toBe(2);
  }
});

test("Workspace-scoped PAT lists only its Workspace and cannot create another", async () => {
  const store = new InMemoryAccountsStore();
  const token = "opaque-pat-workspace-list";
  store.savePersonalAccessToken(token, {
    tokenId: "pat_workspace_list",
    tokenPrefix: "display",
    subject: "tsub_owner",
    name: "Workspace automation",
    scopes: ["read", "write"],
    workspaceId: workspace.id,
    createdAt: Date.now(),
  });
  const operations = workspaceAuthorizationOperations();

  const listed = await authenticatedControlRequest({
    store,
    operations,
    token,
    path: "/api/v1/workspaces",
  });
  expect(listed.status).toBe(200);
  expect(await listed.json()).toMatchObject({ workspaces: [workspace] });

  const createDenied = await authenticatedControlRequest({
    store,
    operations,
    token,
    path: "/api/v1/workspaces",
    method: "POST",
  });
  expect(createDenied.status).toBe(403);
});

test("an account session remains unscoped across owned Workspaces", async () => {
  const store = new InMemoryAccountsStore();
  const now = Date.now();
  const token = "sess_workspace_scope_regression";
  store.saveAccount({
    subject: "tsub_owner",
    createdAt: now,
    updatedAt: now,
  });
  store.saveAccountSession({
    sessionId: token,
    subject: "tsub_owner",
    createdAt: now,
    expiresAt: now + 60_000,
  });

  const response = await authenticatedControlRequest({
    store,
    operations: workspaceAuthorizationOperations(),
    token,
    path: `/api/v1/workspaces/${otherWorkspace.id}`,
  });
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ workspace: otherWorkspace });
});

test("the session API cannot reach the legacy backup restore operation", async () => {
  const store = new InMemoryAccountsStore();
  const now = Date.now();
  const token = "sess_backup_restore_absent";
  store.saveAccount({
    subject: "tsub_owner",
    createdAt: now,
    updatedAt: now,
  });
  store.saveAccountSession({
    sessionId: token,
    subject: "tsub_owner",
    createdAt: now,
    expiresAt: now + 60_000,
  });
  let restoreCalls = 0;
  const operations = {
    ...workspaceAuthorizationOperations(),
    createRestoreRun: async () => {
      restoreCalls += 1;
      throw new Error("legacy restore operation must remain unreachable");
    },
  } as unknown as ControlPlaneOperations;

  const response = await authenticatedControlRequest({
    store,
    operations,
    token,
    path: `/api/v1/workspaces/${workspace.id}/backups/bkp_legacy/restores`,
    method: "POST",
  });

  expect(response.status).toBe(404);
  expect(restoreCalls).toBe(0);
});

test("a retained backup Restore Run is readable but cannot be approved through the session API", async () => {
  const store = new InMemoryAccountsStore();
  const now = Date.now();
  const token = "sess_retained_restore_run";
  store.saveAccount({ subject: "tsub_owner", createdAt: now, updatedAt: now });
  store.saveAccountSession({
    sessionId: token, subject: "tsub_owner", createdAt: now, expiresAt: now + 60_000,
  });
  const restore = {
    id: "restore_retained", workspaceId: workspace.id, type: "restore" as const,
    status: "waiting_approval" as const, createdBy: "tsub_owner", createdAt: workspace.createdAt,
  };
  let approvals = 0;
  const operations: ControlPlaneOperations = {
    ...workspaceAuthorizationOperations(),
    getRun: async () => restore,
    approveRun: async () => {
      approvals++;
      return { ...restore, status: "queued" };
    },
  };
  const path = "/api/v1/runs/" + restore.id;
  const read = await authenticatedControlRequest({ store, token, operations, path });
  expect(read.status).toBe(200);
  expect(await read.json()).toMatchObject({ run: { id: restore.id, type: "restore", status: "waiting_approval" } });
  const approval = await authenticatedControlRequest({
    store, token, operations, path: path + "/approve", method: "POST",
    headers: { "content-type": "application/json" }, body: "{}",
  });
  expect(approval.status).toBe(409);
  expect(await approval.json()).toMatchObject({ error: {
    code: "failed_precondition", details: { reason: "legacy_restore_approval_unavailable" },
  } });
  expect(approvals).toBe(0);
});

function roleAuthorizationOperations(role: "member" | "admin"): {
  readonly operations: ControlPlaneOperations;
  readonly mutations: { workspaceUpdates: number; runCancels: number };
} {
  const roleWorkspace = { ...workspace, ownerUserId: "tsub_owner_other" };
  const run = {
    id: "run_role_guard",
    workspaceId: roleWorkspace.id,
    capsuleId: "cap_role_guard",
    environment: "production",
    type: "plan" as const,
    status: "running" as const,
    createdBy: "tsub_owner_other",
    createdAt: "2026-01-01T00:00:00.000Z",
  };
  const mutations = { workspaceUpdates: 0, runCancels: 0 };
  const operations = {
    workspaces: {
      getWorkspace: async () => roleWorkspace,
      listWorkspacesForAccount: async () => [roleWorkspace],
      updateWorkspace: async () => {
        mutations.workspaceUpdates += 1;
        return roleWorkspace;
      },
      updateWorkspaceForAccount: async () => {
        mutations.workspaceUpdates += 1;
        return roleWorkspace;
      },
    },
    members: {
      listMembers: async () => [
        {
          id: `wsm_${role}`,
          workspaceId: roleWorkspace.id,
          accountId: "tsub_role_actor",
          roles: [role],
          status: "active",
          createdAt: roleWorkspace.createdAt,
          updatedAt: roleWorkspace.updatedAt,
        },
      ],
    },
    getRun: async () => run,
    cancelRun: async () => {
      mutations.runCancels += 1;
      return { ...run, status: "cancelled" as const };
    },
  } as unknown as ControlPlaneOperations;
  return { operations, mutations };
}

function roleSessionStore(): {
  readonly store: InMemoryAccountsStore;
  readonly token: string;
} {
  const store = new InMemoryAccountsStore();
  const now = Date.now();
  const token = "sess_role_guard";
  store.saveAccount({
    subject: "tsub_role_actor",
    createdAt: now,
    updatedAt: now,
  });
  store.saveAccountSession({
    sessionId: token,
    subject: "tsub_role_actor",
    createdAt: now,
    expiresAt: now + 60_000,
  });
  return { store, token };
}

test("a Workspace member can read but cannot mutate Workspace settings or control Runs", async () => {
  const auth = roleSessionStore();
  const fixture = roleAuthorizationOperations("member");

  const read = await authenticatedControlRequest({
    ...auth,
    operations: fixture.operations,
    path: "/api/v1/runs/run_role_guard",
  });
  expect(read.status).toBe(200);

  const patch = await authenticatedControlRequest({
    ...auth,
    operations: fixture.operations,
    path: `/api/v1/workspaces/${workspace.id}`,
    method: "PATCH",
  });
  expect(patch.status).toBe(403);

  const cancel = await authenticatedControlRequest({
    ...auth,
    operations: fixture.operations,
    path: "/api/v1/runs/run_role_guard/cancel",
    method: "POST",
  });
  expect(cancel.status).toBe(403);
  expect(fixture.mutations).toEqual({ workspaceUpdates: 0, runCancels: 0 });
});

test("authenticated GET Run returns one generic no-store 503 when its first read stalls", async () => {
  const auth = roleSessionStore();
  let getRunCalls = 0;
  let laterOperationReads = 0;
  let resolveStalledRun: ((run: { readonly workspaceId: string }) => void) | undefined;
  const stalledRun = new Promise<{ readonly workspaceId: string }>((resolve) => {
    resolveStalledRun = resolve;
  });
  const operations = {
    getRun: async () => {
      getRunCalls += 1;
      return await stalledRun;
    },
    workspaces: {
      getWorkspace: async () => {
        laterOperationReads += 1;
        throw new Error("a timed-out Run read must not continue to Workspace lookup");
      },
    },
    members: {
      listMembers: async () => {
        laterOperationReads += 1;
        throw new Error("a timed-out Run read must not continue to membership lookup");
      },
    },
  } as unknown as ControlPlaneOperations;

  const originalSetTimeout = globalThis.setTimeout;
  const scheduledDelays: number[] = [];
  globalThis.setTimeout = ((
    callback: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    scheduledDelays.push(Number(timeout));
    return originalSetTimeout(callback, 0, ...args);
  }) as typeof globalThis.setTimeout;
  let response: Response;
  try {
    response = await authenticatedControlRequest({
      ...auth,
      operations,
      path: "/api/v1/runs/run_stalled_first_read",
    });
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }

  expect(response.status).toBe(503);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(await response.json()).toMatchObject({
    error: { code: "feature_unavailable" },
  });
  expect(getRunCalls).toBe(1);
  resolveStalledRun!({ workspaceId: workspace.id });
  await new Promise<void>((resolve) => originalSetTimeout(resolve, 0));
  expect(laterOperationReads).toBe(0);
  expect(scheduledDelays).toContain(5_000);
});

test("a Workspace admin can control a Run", async () => {
  const auth = roleSessionStore();
  const fixture = roleAuthorizationOperations("admin");
  const response = await authenticatedControlRequest({
    ...auth,
    operations: fixture.operations,
    path: "/api/v1/runs/run_role_guard/cancel",
    method: "POST",
  });
  expect(response.status).toBe(200);
  expect(fixture.mutations.runCancels).toBe(1);
});

test("Workspace PATCH refuses an admin whose membership is revoked before durable replacement", async () => {
  const controlStore = new InMemoryOpenTofuControlStore();
  let idCounter = 0;
  const service = new WorkspacesService({
    store: controlStore,
    newId: (prefix) => `${prefix}_actor_race_${(idCounter += 1)}`,
    now: () => new Date("2026-06-06T00:00:00.000Z"),
  });
  const seeded = await service.createWorkspace({
    handle: "actor-race",
    displayName: "Actor Race",
    type: "organization",
    ownerUserId: "tsub_namespace_owner",
  });
  const actor = await service.upsertWorkspaceMember({
    workspaceId: seeded.id,
    accountId: "tsub_role_actor",
    roles: ["admin"],
    status: "active",
    actorAccountId: seeded.ownerUserId,
  });
  const operations = {
    workspaces: {
      getWorkspace: service.getWorkspace.bind(service),
      getWorkspaceForAccount: service.getWorkspaceForAccount.bind(service),
      listWorkspacesForAccount: service.listWorkspacesForAccount.bind(service),
      listWorkspacesForAccountPage:
        service.listWorkspacesForAccountPage.bind(service),
      updateWorkspace: service.updateWorkspace.bind(service),
      updateWorkspaceForAccount: service.updateWorkspaceForAccount.bind(service),
      captureManagementAuthority: service.captureManagementAuthority.bind(
        service,
      ),
    },
    members: {
      getMember: service.getWorkspaceMember.bind(service),
      listMembers: service.listWorkspaceMembers.bind(service),
      upsertMember: async (input: {
        readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
        readonly workspaceId: string;
        readonly accountId: string;
        readonly roles?: readonly ("owner" | "admin" | "member" | "viewer")[];
        readonly status?: "active" | "invited" | "suspended";
        readonly actor: { readonly actorAccountId: string };
      }) =>
        await service.upsertWorkspaceMember({
          workspaceId: input.workspaceId,
          accountId: input.accountId,
          roles: input.roles,
          status: input.status,
          actorAccountId: input.actor.actorAccountId,
          expectedWorkspaceManagementAuthority:
            input.expectedWorkspaceManagementAuthority,
        }),
    },
    activity: { record: async () => undefined },
  } as unknown as ControlPlaneOperations;
  const before = await controlStore.getWorkspace(seeded.id);
  const originalReplaceWorkspaceForAccount =
    controlStore.replaceWorkspaceForAccount.bind(controlStore);
  let interleaved = false;
  controlStore.replaceWorkspaceForAccount = async (input) => {
    const currentActor = await controlStore.getWorkspaceMember(
      seeded.id,
      actor.accountId,
    );
    if (!currentActor) throw new Error("race actor membership is missing");
    await controlStore.putWorkspaceMember({
      ...currentActor,
      status: "suspended",
      updatedAt: "2026-06-06T00:00:01.000Z",
    });
    interleaved = true;
    return await originalReplaceWorkspaceForAccount(input);
  };

  const auth = roleSessionStore();
  const response = await authenticatedControlRequest({
    ...auth,
    operations,
    path: `/api/v1/workspaces/${seeded.id}`,
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ displayName: "Must Not Apply" }),
  });

  expect([403, 409]).toContain(response.status);
  expect(interleaved).toBe(true);
  expect(await controlStore.getWorkspace(seeded.id)).toEqual(before);
  expect(
    await controlStore.getWorkspaceMember(seeded.id, actor.accountId),
  ).toMatchObject({ status: "suspended" });
});

test("D1 Workspace mutations retain authority captured before route authorization", async () => {
  const mutationCases = [
    {
      method: "PATCH",
      path: (workspaceId: string) => `/api/v1/workspaces/${workspaceId}`,
      body: { displayName: "Must Not Apply" },
    },
    {
      method: "POST",
      path: (workspaceId: string) => `/api/v1/workspaces/${workspaceId}/members`,
      body: { accountId: "tsub_new_member", role: "member" },
    },
  ] as const;

  for (const mutationCase of mutationCases) {
    const database = new SqliteFakeD1();
    await ensureD1OpenTofuLedgerSchema(database);
    const controlStore = new CloudflareD1OpenTofuControlStore(database);
    let idCounter = 0;
    const service = new WorkspacesService({
      store: controlStore,
      newId: (prefix) => `${prefix}_d1_actor_race_${(idCounter += 1)}`,
      now: () => new Date("2026-06-06T00:00:00.000Z"),
    });
    const seeded = await service.createWorkspace({
      handle: "d1-actor-race",
      displayName: "D1 Actor Race",
      type: "organization",
      ownerUserId: "tsub_namespace_owner",
    });
    const actor = await service.upsertWorkspaceMember({
      workspaceId: seeded.id,
      accountId: "tsub_role_actor",
      roles: ["admin"],
      status: "active",
      actorAccountId: seeded.ownerUserId,
    });
    const before = await controlStore.getWorkspace(seeded.id);
    const beforeMembers = await controlStore.listWorkspaceMembers(seeded.id);
    const originalGetMember = service.getWorkspaceMember.bind(service);
    let interleaved = false;
    const operations = {
      workspaces: {
        getWorkspace: service.getWorkspace.bind(service),
        getWorkspaceForAccount: service.getWorkspaceForAccount.bind(service),
        listWorkspacesForAccount: service.listWorkspacesForAccount.bind(service),
        listWorkspacesForAccountPage:
          service.listWorkspacesForAccountPage.bind(service),
        updateWorkspace: service.updateWorkspace.bind(service),
        updateWorkspaceForAccount:
          service.updateWorkspaceForAccount.bind(service),
        captureManagementAuthority: service.captureManagementAuthority.bind(
          service,
        ),
      },
      members: {
        getMember: async (workspaceId: string, accountId: string) => {
          const observed = await originalGetMember(workspaceId, accountId);
          if (
            !interleaved &&
            workspaceId === seeded.id &&
            accountId === actor.accountId
          ) {
            if (!observed) throw new Error("race actor membership is missing");
            expect(observed).toEqual(actor);
            expect(
              await controlStore.beginWorkspaceDraining(seeded.id, {
                workspaceId: seeded.id,
                managementState: "active",
                managementEpoch: 1,
              }),
            ).toMatchObject({ status: "started" });
            const resumed = await database
              .prepare(
                "update workspaces set management_state = 'active', management_epoch = 3 where id = ? and management_state = 'draining' and management_epoch = 2",
              )
              .bind(seeded.id)
              .run();
            expect(resumed.meta?.changes).toBe(1);
            interleaved = true;
          }
          return observed;
        },
        listMembers: service.listWorkspaceMembers.bind(service),
        upsertMember: async (input: {
          readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
          readonly workspaceId: string;
          readonly accountId: string;
          readonly roles?: readonly ("owner" | "admin" | "member" | "viewer")[];
          readonly status?: "active" | "invited" | "suspended";
          readonly actor: { readonly actorAccountId: string };
        }) =>
          await service.upsertWorkspaceMember({
            expectedWorkspaceManagementAuthority:
              input.expectedWorkspaceManagementAuthority,
            workspaceId: input.workspaceId,
            accountId: input.accountId,
            roles: input.roles,
            status: input.status,
            actorAccountId: input.actor.actorAccountId,
          }),
      },
      activity: { record: async () => undefined },
    } as unknown as ControlPlaneOperations;
    const auth = roleSessionStore();
    const response = await authenticatedControlRequest({
      ...auth,
      operations,
      path: mutationCase.path(seeded.id),
      method: mutationCase.method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(mutationCase.body),
    });

    expect(interleaved).toBe(true);
    expect(response.status).toBe(409);
    expect(await controlStore.getWorkspace(seeded.id)).toEqual(before);
    expect(await controlStore.listWorkspaceMembers(seeded.id)).toEqual(
      beforeMembers,
    );
    expect(
      await controlStore.getWorkspaceMember(seeded.id, actor.accountId),
    ).toEqual(actor);
    expect(await controlStore.getWorkspaceManagement(seeded.id)).toEqual({
      workspaceId: seeded.id,
      managementState: "active",
      managementEpoch: 3,
    });
  }
});

test("Workspace member PATCH and DELETE require the owner observed before actor demotion", async () => {
  const mutationCases = [
    {
      method: "PATCH",
      body: { roles: ["viewer"] },
    },
    {
      method: "DELETE",
      body: undefined,
    },
  ] as const;

  for (const mutationCase of mutationCases) {
    const controlStore = new InMemoryOpenTofuControlStore();
    let idCounter = 0;
    const service = new WorkspacesService({
      store: controlStore,
      newId: (prefix) => `${prefix}_member_owner_race_${(idCounter += 1)}`,
      now: () => new Date("2026-06-06T00:00:00.000Z"),
    });
    const seeded = await service.createWorkspace({
      handle: `member-owner-race-${mutationCase.method.toLowerCase()}`,
      displayName: "Member owner race",
      type: "organization",
      ownerUserId: "tsub_namespace_owner",
    });
    const actor = await service.upsertWorkspaceMember({
      workspaceId: seeded.id,
      accountId: "tsub_role_actor",
      roles: ["owner"],
      status: "active",
      actorAccountId: seeded.ownerUserId,
    });
    const target = await service.upsertWorkspaceMember({
      workspaceId: seeded.id,
      accountId: "tsub_target_member",
      roles: ["member"],
      status: "active",
      actorAccountId: actor.accountId,
    });
    const beforeWorkspace = await controlStore.getWorkspace(seeded.id);
    const beforeTarget = await controlStore.getWorkspaceMember(
      seeded.id,
      target.accountId,
    );
    if (!beforeWorkspace || !beforeTarget) {
      throw new Error("member owner race fixture failed to seed");
    }
    const originalListMembers = service.listWorkspaceMembers.bind(service);
    let interleaved = false;
    let observedRoster: readonly typeof actor[] | undefined;
    const operations = {
      workspaces: {
        getWorkspace: service.getWorkspace.bind(service),
        getWorkspaceForAccount: service.getWorkspaceForAccount.bind(service),
        listWorkspacesForAccount: service.listWorkspacesForAccount.bind(service),
        listWorkspacesForAccountPage:
          service.listWorkspacesForAccountPage.bind(service),
        updateWorkspace: service.updateWorkspace.bind(service),
        updateWorkspaceForAccount:
          service.updateWorkspaceForAccount.bind(service),
        captureManagementAuthority: service.captureManagementAuthority.bind(
          service,
        ),
      },
      members: {
        getMember: service.getWorkspaceMember.bind(service),
        listMembers: async (workspaceId: string) => {
          const observed = observedRoster ?? (await originalListMembers(workspaceId));
          observedRoster = observed as readonly typeof actor[];
          if (!interleaved && workspaceId === seeded.id) {
            const currentActor = await controlStore.getWorkspaceMember(
              seeded.id,
              actor.accountId,
            );
            if (!currentActor) {
              throw new Error("member owner race actor membership is missing");
            }
            await controlStore.putWorkspaceMember({
              ...currentActor,
              roles: ["admin"],
              status: "active",
              updatedAt: "2026-06-06T00:00:01.000Z",
            });
            interleaved = true;
          }
          return observed;
        },
        upsertMember: async (input: {
          readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
          readonly workspaceId: string;
          readonly accountId: string;
          readonly roles?: readonly ("owner" | "admin" | "member" | "viewer")[];
          readonly status?: "active" | "invited" | "suspended";
          readonly actor: { readonly actorAccountId: string };
          readonly requiredActorRole?: "owner";
        }) => {
          const request = {
            expectedWorkspaceManagementAuthority:
              input.expectedWorkspaceManagementAuthority,
            workspaceId: input.workspaceId,
            accountId: input.accountId,
            roles: input.roles,
            status: input.status,
            actorAccountId: input.actor.actorAccountId,
            ...(input.requiredActorRole
              ? { requiredActorRole: input.requiredActorRole }
              : {}),
          };
          return await service.upsertWorkspaceMember(
            request as Parameters<WorkspacesService["upsertWorkspaceMember"]>[0],
          );
        },
      },
      activity: { record: async () => undefined },
    } as unknown as ControlPlaneOperations;

    const auth = roleSessionStore();
    const response = await authenticatedControlRequest({
      ...auth,
      operations,
      path: `/api/v1/workspaces/${seeded.id}/members/${target.accountId}`,
      method: mutationCase.method,
      ...(mutationCase.body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(mutationCase.body),
          }),
    });

    expect(interleaved).toBe(true);
    expect(response.status).toBe(403);
    expect(await controlStore.getWorkspace(seeded.id)).toEqual(beforeWorkspace);
    expect(
      await controlStore.getWorkspaceMember(seeded.id, target.accountId),
    ).toEqual(beforeTarget);
    expect(
      await controlStore.getWorkspaceMember(seeded.id, actor.accountId),
    ).toMatchObject({ roles: ["admin"], status: "active" });
  }
});

test("an active namespace owner can bootstrap the first member, while a stopped owner cannot", async () => {
  for (const stopped of [false, true]) {
    const controlStore = new InMemoryOpenTofuControlStore();
    const service = new WorkspacesService({
      store: controlStore,
      newId: (prefix) => `${prefix}_owner_bootstrap_${stopped ? "stopped" : "active"}`,
      now: () => new Date("2026-06-06T00:00:00.000Z"),
    });
    const seeded = {
      id: `ws_owner_bootstrap_${stopped ? "stopped" : "active"}`,
      handle: `owner-bootstrap-${stopped ? "stopped" : "active"}`,
      displayName: "Owner bootstrap",
      type: "personal" as const,
      ownerUserId: "tsub_role_actor",
      createdAt: "2026-06-06T00:00:00.000Z",
      updatedAt: "2026-06-06T00:00:00.000Z",
    };
    await controlStore.putWorkspace(seeded);
    if (stopped) {
      expect(
        await controlStore.beginWorkspaceDraining(seeded.id, {
          workspaceId: seeded.id,
          managementState: "active",
          managementEpoch: 1,
        }),
      ).toMatchObject({ status: "started" });
    }
    const operations = {
      workspaces: {
        getWorkspace: service.getWorkspace.bind(service),
        getWorkspaceForAccount: service.getWorkspaceForAccount.bind(service),
        listWorkspacesForAccount: service.listWorkspacesForAccount.bind(service),
        listWorkspacesForAccountPage:
          service.listWorkspacesForAccountPage.bind(service),
        updateWorkspace: service.updateWorkspace.bind(service),
        updateWorkspaceForAccount:
          service.updateWorkspaceForAccount.bind(service),
        captureManagementAuthority: service.captureManagementAuthority.bind(
          service,
        ),
      },
      members: {
        getMember: service.getWorkspaceMember.bind(service),
        listMembers: service.listWorkspaceMembers.bind(service),
        upsertMember: async (input: {
          readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
          readonly workspaceId: string;
          readonly accountId: string;
          readonly roles?: readonly ("owner" | "admin" | "member" | "viewer")[];
          readonly status?: "active" | "invited" | "suspended";
          readonly actor: { readonly actorAccountId: string };
          readonly requiredActorRole?: "owner";
        }) => {
          const request = {
            expectedWorkspaceManagementAuthority:
              input.expectedWorkspaceManagementAuthority,
            workspaceId: input.workspaceId,
            accountId: input.accountId,
            roles: input.roles,
            status: input.status,
            actorAccountId: input.actor.actorAccountId,
            ...(input.requiredActorRole
              ? { requiredActorRole: input.requiredActorRole }
              : {}),
          };
          return await service.upsertWorkspaceMember(
            request as Parameters<WorkspacesService["upsertWorkspaceMember"]>[0],
          );
        },
      },
      activity: { record: async () => undefined },
    } as unknown as ControlPlaneOperations;

    const auth = roleSessionStore();
    const response = await authenticatedControlRequest({
      ...auth,
      operations,
      path: `/api/v1/workspaces/${seeded.id}/members`,
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ accountId: "tsub_new_member", role: "member" }),
    });

    if (stopped) {
      expect(response.status).toBe(409);
      expect(await controlStore.listWorkspaceMembers(seeded.id)).toEqual([]);
      expect(
        await controlStore.getWorkspaceMember(seeded.id, seeded.ownerUserId),
      ).toBeUndefined();
      continue;
    }

    expect(response.status).toBe(201);
    expect(
      await controlStore.getWorkspaceMember(seeded.id, seeded.ownerUserId),
    ).toMatchObject({
      workspaceId: seeded.id,
      accountId: seeded.ownerUserId,
      roles: ["owner"],
      status: "active",
    });
    expect(
      await controlStore.getWorkspaceMember(seeded.id, "tsub_new_member"),
    ).toMatchObject({
      workspaceId: seeded.id,
      accountId: "tsub_new_member",
      roles: ["member"],
      status: "active",
    });
    expect(await controlStore.listWorkspaceMembers(seeded.id)).toHaveLength(2);
  }
});

test("retired relationship roots return 404", async () => {
  for (const [method, path] of [
    ["DELETE", "/dependencies/dep_old"],
    ["GET", "/output-shares?workspaceId=ws_owner"],
    ["POST", "/output-shares"],
    ["POST", "/output-shares/share_old/approve"],
    ["POST", "/output-shares/share_old/revoke"],
  ]) {
    const url = new URL(`https://app.example.test/api/v1${path}`);
    const response = await handleAuthenticatedControlRoute({
      request: new Request(url, { method }),
      url,
      store: new InMemoryAccountsStore(),
      subject: "tsub_owner",
      operations: workspaceAuthorizationOperations(),
    });
    expect(response?.status).toBe(404);
  }
});

test("Capsule dependency and empty Workspace graph reads are retired", async () => {
  const fixture = operationsFixture();
  const operations = {
    ...fixture.operations,
    capsules: {
      ...fixture.operations.capsules,
      listCapsules: async () => [await fixture.operations.capsules.getCapsule("cap_1")],
    },
    // A legacy facade must not be consulted by any current projection.
    listDependenciesByWorkspace: () => { throw new Error("retired read"); },
  } as ControlPlaneOperations;
  for (const method of ["GET", "POST"]) {
    const request = new Request("https://app.example.test/api/v1/capsules/cap_1/dependencies", { method });
    const response = await handleAuthenticatedControlRoute({
      ...context(operations, request), subject: "tsub_owner",
    });
    expect(response?.status).toBe(404);
  }
  const request = new Request("https://app.example.test/api/v1/workspaces/ws_owner/graph");
  const response = await handleAuthenticatedControlRoute({
    ...context(operations, request), subject: "tsub_owner",
  });
  expect(response?.status).toBe(404);
});

test("account-plane control errors preserve structured reason details", async () => {
  const error = Object.assign(new Error("Source synchronization is required"), {
    code: "failed_precondition",
    details: { reason: "source_sync_required" },
  });

  const response = controllerErrorResponse(error);

  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: {
      code: "failed_precondition",
      message: "Source synchronization is required",
      details: { reason: "source_sync_required" },
    },
  });
});

test("account-plane Workspace admission refusal is a value-free precondition response", async () => {
  const response = controllerErrorResponse(
    new WorkspaceManagementAdmissionConflictError("private-workspace-identity"),
  );
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({
    error: {
      code: "failed_precondition",
      message: "Workspace is not accepting this management operation.",
      details: { reason: "workspace_management_admission_conflict" },
      requestId: expect.any(String),
    },
  });
});

test("no-state Capsule DELETE fails closed without the safe abandon operation", async () => {
  const fixture = operationsFixture();
  let statusPatches = 0;
  const operations = {
    ...fixture.operations,
    capsules: {
      ...fixture.operations.capsules,
      patchCapsuleStatus: async () => {
        statusPatches += 1;
        return await fixture.operations.capsules.getCapsule("cap_1");
      },
    },
  } as ControlPlaneOperations;
  const request = new Request(
    "https://app.example.test/api/v1/capsules/cap_1",
    { method: "DELETE" },
  );

  const response = await handleCapsules(
    context(operations, request),
    ["capsules", "cap_1"],
    "DELETE",
  ).catch(controllerErrorResponse);

  expect(response?.status).toBe(409);
  expect(await response?.json()).toMatchObject({
    error: {
      code: "failed_precondition",
      details: { reason: "capsule_abandon_unavailable" },
    },
  });
  expect(statusPatches).toBe(0);
});

test("Capsule abandon action is idempotent and never falls through to a destroy Plan", async () => {
  const fixture = operationsFixture();
  let capsule = await fixture.operations.capsules.getCapsule("cap_1");
  let abandonCalls = 0;
  let destroyPlanCalls = 0;
  let revokeCalls = 0;
  const operations = {
    ...fixture.operations,
    interfaces: {
      revokeCapsuleInterfaceLinks: async (workspaceId: string, capsuleId: string) => {
        expect(workspaceId).toBe(capsule.workspaceId);
        expect(capsuleId).toBe(capsule.id);
        revokeCalls += 1;
      },
    },
    capsules: {
      ...fixture.operations.capsules,
      getCapsule: async () => capsule,
      abandonUnappliedCapsule: async () => {
        abandonCalls += 1;
        revokeCalls += 1;
        capsule = { ...capsule, status: "destroyed" as const };
        return capsule;
      },
    },
    createCapsuleDestroyPlan: async () => {
      destroyPlanCalls += 1;
      throw new Error("destroy Plan must not be created");
    },
  } as ControlPlaneOperations;

  const request = () =>
    new Request("https://app.example.test/api/v1/capsules/cap_1/abandon", {
      method: "POST",
    });
  const first = await handleCapsules(
    context(operations, request()),
    ["capsules", "cap_1", "abandon"],
    "POST",
  );
  expect(first?.status).toBe(202);
  expect(await first?.json()).toMatchObject({
    abandoned: true,
    capsule: { id: "cap_1", status: "destroyed" },
  });

  const retry = await handleCapsules(
    context(operations, request()),
    ["capsules", "cap_1", "abandon"],
    "POST",
  );
  expect(retry?.status).toBe(200);
  expect(await retry?.json()).toMatchObject({
    alreadyDeleted: true,
    capsule: { id: "cap_1", status: "destroyed" },
  });
  expect(abandonCalls).toBe(2);
  expect(revokeCalls).toBe(2);
  expect(destroyPlanCalls).toBe(0);
});

test("unapplied Capsule DELETE revokes links and replays revocation", async () => {
  const fixture = operationsFixture();
  let capsule = await fixture.operations.capsules.getCapsule("cap_1");
  let revokeCalls = 0;
  const operations = {
    ...fixture.operations,
    capsules: {
      ...fixture.operations.capsules,
      getCapsule: async () => capsule,
      abandonUnappliedCapsule: async () => {
        revokeCalls += 1;
        capsule = { ...capsule, status: "destroyed" as const };
        return capsule;
      },
    },
    interfaces: {
      revokeCapsuleInterfaceLinks: async () => { revokeCalls += 1; },
    },
  } as ControlPlaneOperations;
  const request = () => new Request("https://app.example.test/api/v1/capsules/cap_1", { method: "DELETE" });
  for (const expectedStatus of [202, 200]) {
    const response = await handleCapsules(context(operations, request()), ["capsules", "cap_1"], "DELETE");
    expect(response?.status).toBe(expectedStatus);
  }
  expect(revokeCalls).toBe(2);
});

test("Capsule abandon action rejects an applied-state race without creating a destroy Plan", async () => {
  const fixture = operationsFixture();
  const base = await fixture.operations.capsules.getCapsule("cap_1");
  let destroyPlanCalls = 0;
  const operations = {
    ...fixture.operations,
    capsules: {
      ...fixture.operations.capsules,
      getCapsule: async () => ({
        ...base,
        currentStateVersionId: "state_1",
        currentStateGeneration: 1,
        status: "active" as const,
      }),
      abandonUnappliedCapsule: async () => {
        throw Object.assign(new Error("Capsule has applied state"), {
          code: "failed_precondition",
          details: { reason: "capsule_applied_state_present" },
        });
      },
    },
    createCapsuleDestroyPlan: async () => {
      destroyPlanCalls += 1;
      throw new Error("destroy Plan must not be created");
    },
  } as ControlPlaneOperations;
  const request = new Request(
    "https://app.example.test/api/v1/capsules/cap_1/abandon",
    { method: "POST" },
  );

  const response = await handleCapsules(
    context(operations, request),
    ["capsules", "cap_1", "abandon"],
    "POST",
  ).catch(controllerErrorResponse);

  expect(response?.status).toBe(409);
  expect(await response?.json()).toMatchObject({
    error: {
      code: "failed_precondition",
      details: { reason: "capsule_applied_state_present" },
    },
  });
  expect(destroyPlanCalls).toBe(0);
});

for (const action of ["status", "auto-update", "delete", "abandon"] as const) {
  test(`Capsule lifecycle authority is captured before Accounts authorization for ${action}`, async () => {
    const fixture = operationsFixture();
    let epoch = 1;
    let captures = 0;
    const observed: Array<WorkspaceManagementAuthority | undefined> = [];
    const base = await fixture.operations.capsules.getCapsule("cap_1");
    const operations: ControlPlaneOperations = {
      ...fixture.operations,
      workspaces: {
        ...fixture.operations.workspaces,
        captureManagementAuthority: async (workspaceId) => {
          captures += 1;
          return { workspaceId, managementState: "active", managementEpoch: epoch };
        },
        getWorkspace: async () => {
          // Simulate stop/resume while the original request awaits authorization.
          epoch = 3;
          return workspace;
        },
      },
      capsules: {
        ...fixture.operations.capsules,
        patchCapsuleStatus: async (_id: string, _status: typeof base.status, authority?: WorkspaceManagementAuthority) => {
          observed.push(authority);
          return base;
        },
        setCapsuleAutoUpdate: async (_id: string, _enabled: boolean, authority?: WorkspaceManagementAuthority) => {
          observed.push(authority);
          return base;
        },
        abandonUnappliedCapsule: async (_id: string, _reason: string, authority?: WorkspaceManagementAuthority) => {
          observed.push(authority);
          return { ...base, status: "destroyed" };
        },
      },
    };
    const method = action === "delete" ? "DELETE" : action === "abandon" ? "POST" : "PATCH";
    const segments = action === "abandon" ? ["capsules", "cap_1", "abandon"] : ["capsules", "cap_1"];
    const request = new Request(`https://app.example.test/api/v1/${segments.join("/")}`, {
      method,
      ...(method === "PATCH" ? {
        headers: { "content-type": "application/json" },
        body: JSON.stringify(action === "status" ? { status: "stale" } : { autoUpdate: true }),
      } : {}),
    });
    const response = await handleCapsules(context(operations, request), segments, method);
    expect(response?.status).toBe(method === "PATCH" ? 200 : 202);
    expect(epoch).toBe(3);
    expect(captures).toBe(1);
    expect(observed).toEqual([{
      workspaceId: workspace.id,
      managementState: "active",
      managementEpoch: 1,
    }]);
  });
}

test("Capsule lifecycle authority preserves malformed PATCH validation during drain", async () => {
  const fixture = operationsFixture();
  let captures = 0;
  const operations: ControlPlaneOperations = {
    ...fixture.operations,
    workspaces: {
      ...fixture.operations.workspaces,
      captureManagementAuthority: async () => {
        captures += 1;
        throw new WorkspaceManagementAdmissionConflictError(workspace.id);
      },
    },
  };
  const request = new Request("https://app.example.test/api/v1/capsules/cap_1", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: "{invalid-json",
  });
  const response = await handleCapsules(context(operations, request), ["capsules", "cap_1"], "PATCH")
    .catch(controllerErrorResponse);
  expect(response?.status).toBe(400);
  expect(captures).toBe(1);
  expect(await response?.text()).not.toContain("workspace_management_admission_conflict");
});

test("Capsule lifecycle authority capture errors remain hidden from unauthorized Accounts callers", async () => {
  const fixture = operationsFixture();
  let captures = 0;
  const operations: ControlPlaneOperations = {
    ...fixture.operations,
    workspaces: {
      ...fixture.operations.workspaces,
      captureManagementAuthority: async () => {
        captures += 1;
        throw new WorkspaceManagementAdmissionConflictError(workspace.id);
      },
    },
  };
  const request = new Request("https://app.example.test/api/v1/capsules/cap_1", {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ status: "stale" }),
  });
  const ctx = { ...context(operations, request), session: { subject: "tsub_stranger" } };
  const response = await handleCapsules(ctx, ["capsules", "cap_1"], "PATCH");
  expect(response?.status).toBe(403);
  expect(captures).toBe(1);
  expect(await response?.text()).not.toContain("workspace_management_admission_conflict");
});

function operationsFixture() {
  const projects: Array<{
    id: string;
    workspaceId: string;
    name: string;
    slug: string;
    projectJson?: Readonly<Record<string, unknown>>;
    createdAt: string;
    updatedAt: string;
  }> = [];
  const workspacePageCalls: Record<string, unknown>[] = [];
  const operations = {
    workspaces: {
      captureManagementAuthority: async (workspaceId: string) => ({
        workspaceId,
        managementState: "active" as const,
        managementEpoch: 1,
      }),
      getWorkspace: async () => workspace,
      getWorkspaceForAccount: async (
        _accountId: string,
        workspaceId: string,
      ) => (workspaceId === workspace.id ? workspace : undefined),
      listWorkspacesForAccount: async () => [workspace],
      listWorkspacesForAccountPage: async (
        accountId: string,
        params: Record<string, unknown>,
      ) => {
        workspacePageCalls.push({ accountId, ...params });
        return {
          items: [workspace],
          ...(params.includeTotal === false ? {} : { total: 1 }),
        };
      },
    },
    members: {
      listMembers: async () => [
        {
          id: "wsm_owner",
          workspaceId: workspace.id,
          accountId: "tsub_owner",
          roles: ["owner"],
          status: "active",
          createdAt: workspace.createdAt,
          updatedAt: workspace.updatedAt,
        },
      ],
    },
    projects: {
      createProject: async (input: {
        workspaceId: string;
        name: string;
        slug: string;
        projectJson?: Readonly<Record<string, unknown>>;
      }) => {
        const project = {
          id: `prj_${projects.length + 1}`,
          ...input,
          createdAt: workspace.createdAt,
          updatedAt: workspace.updatedAt,
        };
        projects.push(project);
        return project;
      },
      listProjects: async () => projects,
      getProject: async (id: string) => {
        const project = projects.find((candidate) => candidate.id === id);
        if (!project) throw new Error("project not found");
        return project;
      },
    },
    getSource: async () => ({
      source: {
        id: "src_git",
        workspaceId: workspace.id,
        name: "module",
        url: "https://example.test/module.git",
        defaultRef: "main",
        defaultPath: ".",
        status: "active",
        autoSync: false,
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt,
      },
    }),
    listSourceSnapshots: async () => ({
      snapshots: [
        {
          id: "snap_git",
          origin: "git",
          workspaceId: workspace.id,
          sourceId: "src_git",
          url: "https://example.test/module.git",
          ref: "main",
          resolvedCommit: "a".repeat(40),
          path: ".",
          archiveRef: "source-archive/snap_git",
          archiveDigest: `sha256:${"b".repeat(64)}`,
          archiveSizeBytes: 1,
          repositoryInstallMetadata: { status: "absent" },
          repositoryManifest: { status: "absent" },
          repositoryModules: {
            status: "ready",
            scopePath: ".",
            modules: [
              {
                path: ".",
                providerPackages: [],
                rootProviderRequirements: [],
              },
            ],
          },
          fetchedByRunId: "run_sync",
          fetchedAt: workspace.createdAt,
        },
      ],
    }),
    capsules: {
      getCapsule: async () => ({
        id: "cap_1",
        workspaceId: workspace.id,
        projectId: "prj_default_ws_owner",
        name: "service",
        slug: "service",
        sourceId: "src_git",
        installConfigId: "cfg_default",
        environment: "production",
        currentStateGeneration: 0,
        status: "active",
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt,
      }),
      getInstallConfig: async () => ({
        id: "cfg_default",
        workspaceId: workspace.id,
        name: "default",
        sourceKind: "generic_capsule",
        installType: "opentofu_module",
        variableMapping: {},
        outputAllowlist: {},
        policy: {},
        createdAt: workspace.createdAt,
        updatedAt: workspace.updatedAt,
      }),
      getCapsuleExecutionAuthorityEpoch: async () => 1,
      getProviderBindingSetByCapsule: async () => undefined,
    },
    connections: {
      listProviderConnections: async () => [
        {
          id: "conn_1",
          workspaceId: workspace.id,
          provider: "aws",
          providerSource: "registry.opentofu.org/hashicorp/aws",
          scope: "workspace",
          status: "verified",
          materialization: "secret",
          envNames: ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY"],
          createdAt: workspace.createdAt,
          updatedAt: workspace.updatedAt,
        },
      ],
    },
  } as unknown as ControlPlaneOperations;
  return { operations, projects, workspacePageCalls };
}

function context(
  operations: ControlPlaneOperations,
  request: Request,
): ControlDispatchContext {
  return {
    request,
    url: new URL(request.url),
    operations,
    store: new InMemoryAccountsStore(),
    session: { subject: "tsub_owner" },
  };
}

test("drift and rollback Plans use the authenticated actor rather than request input", async () => {
  for (const kind of ["drift", "rollback"] as const) {
    const dispatched = new Error("authenticated plan dispatched");
    let actor: string | undefined;
    const operations = {
      ...workspaceAuthorizationOperations(),
      capsules: { getCapsule: async () => ({ id: "app_actor", workspaceId: workspace.id }) },
      getStateVersion: async () => ({ stateVersion: { id: "state_actor", workspaceId: workspace.id } }),
      createCapsuleDriftCheck: async (_id: string, options?: { actor?: string }) => {
        actor = options?.actor;
        throw dispatched;
      },
      createStateVersionRollbackPlan: async (_id: string, options?: { actor?: string }) => {
        actor = options?.actor;
        throw dispatched;
      },
    } as unknown as ControlPlaneOperations;
    const path = kind === "drift" ? "/api/v1/capsules/app_actor/drift-check"
      : "/api/v1/state-versions/state_actor/rollback-plan";
    const ctx = context(operations, new Request(`https://app.example.test${path}`, {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ actor: "forged-owner" }),
    }));
    const result = kind === "drift"
      ? handleCapsules(ctx, ["capsules", "app_actor", "drift-check"], "POST")
      : handleStateVersions(ctx, ["state-versions", "state_actor", "rollback-plan"], "POST");
    await expect(result).rejects.toBe(dispatched);
    expect(actor).toBe(ctx.session.subject);
  }
});

test("current state recovery refuses a legacy facade that only creates ordinary rollback Plans", async () => {
  let ordinaryRollbacks = 0;
  const operations = {
    ...workspaceAuthorizationOperations(),
    getStateVersion: async () => ({ stateVersion: { id: "state_actor", workspaceId: workspace.id } }),
    createStateVersionRollbackPlan: async () => { ordinaryRollbacks += 1; throw new Error("ordinary rollback reached"); },
  } as unknown as ControlPlaneOperations;
  const request = new Request("https://app.example.test/api/v1/state-versions/state_actor/rollback-plan-if-current", { method: "POST" });
  const response = await handleStateVersions(context(operations, request), ["state-versions", "state_actor", "rollback-plan-if-current"], "POST");
  expect(response?.status).toBe(501);
  expect(ordinaryRollbacks).toBe(0);
});

test("initial install retry refuses a legacy facade that only creates ordinary Plans", async () => {
  let ordinaryPlans = 0;
  const operations = {
    ...workspaceAuthorizationOperations(),
    capsules: { getCapsule: async () => ({ id: "app_actor", workspaceId: workspace.id }) },
    createCapsulePlan: async () => { ordinaryPlans += 1; throw new Error("ordinary plan reached"); },
  } as unknown as ControlPlaneOperations;
  const request = new Request("https://app.example.test/api/v1/capsules/app_actor/retry-initial-plan", {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": "initial-test" },
    body: JSON.stringify({ compatibilityReportId: "caprep_initial" }),
  });
  const response = await handleCapsules(context(operations, request), ["capsules", "app_actor", "retry-initial-plan"], "POST");
  expect(response?.status).toBe(501);
  expect(ordinaryPlans).toBe(0);
});

function workspaceCreateFixture() {
  const createCalls: Parameters<
    ControlPlaneOperations["workspaces"]["createWorkspace"]
  >[0][] = [];
  const operations = {
    workspaces: {
      createWorkspace: async (
        input: Parameters<
          ControlPlaneOperations["workspaces"]["createWorkspace"]
        >[0],
      ) => {
        createCalls.push(input);
        return {
          ...workspace,
          ...input,
          id: `ws_created_${createCalls.length}`,
        };
      },
    },
  } as unknown as ControlPlaneOperations;
  return { operations, createCalls };
}

test("Workspace create rejects unknown types before calling canonical operations", async () => {
  for (const [label, type] of [
    ["team", "team"],
    ["typo", "persoanl"],
    ["null", null],
    ["object", { kind: "organization" }],
    ["number", 42],
  ] as const) {
    const fixture = workspaceCreateFixture();
    const request = new Request("https://app.example.test/api/v1/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        handle: `invalid-${label}`,
        displayName: "Invalid Workspace",
        type,
      }),
    });

    const response = await handleWorkspaces(
      context(fixture.operations, request),
      ["workspaces"],
      "POST",
    );

    expect(response?.status).toBe(400);
    expect(await response?.json()).toMatchObject({
      error: { code: "invalid_request" },
    });
    expect(fixture.createCalls).toHaveLength(0);
  }
});

test("Workspace create defaults only an omitted type and preserves canonical types", async () => {
  for (const [label, body, expectedType] of [
    ["omitted", {}, "personal"],
    ["personal", { type: "personal" }, "personal"],
    ["organization", { type: "organization" }, "organization"],
  ] as const) {
    const fixture = workspaceCreateFixture();
    const request = new Request("https://app.example.test/api/v1/workspaces", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        handle: `valid-${label}`,
        displayName: "Valid Workspace",
        ...body,
      }),
    });

    const response = await handleWorkspaces(
      { ...context(fixture.operations, request), workspaceMutationsFrozen: false },
      ["workspaces"],
      "POST",
    );

    expect(response?.status).toBe(201);
    expect(fixture.createCalls).toHaveLength(1);
    expect(fixture.createCalls[0]).toMatchObject({
      handle: `valid-${label}`,
      displayName: "Valid Workspace",
      type: expectedType,
      ownerUserId: "tsub_owner",
    });
  }
});

test("default-frozen personal POST refuses a bootstrap result owned by another subject", async () => {
  const fixture = workspaceCreateFixture();
  let ensures = 0;
  fixture.operations.workspaces.ensurePersonalWorkspace = async () => {
    ensures += 1;
    return { ...workspace, type: "personal", ownerUserId: "tsub_other" };
  };
  const request = new Request("https://app.example.test/api/v1/workspaces", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ handle: "owner-bound", type: "personal" }),
  });
  const response = await handleWorkspaces(context(fixture.operations, request), ["workspaces"], "POST");
  expect(response?.status).toBe(500);
  expect(await response?.json()).toMatchObject({ error: { code: "failed_precondition" } });
  expect(ensures).toBe(1);
  expect(fixture.createCalls).toHaveLength(0);
});

test("Project create/list/get routes are a facade over canonical operations", async () => {
  const fixture = operationsFixture();
  const createRequest = new Request(
    `https://app.example.test/api/v1/workspaces/${workspace.id}/projects`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "Production",
        slug: "production",
        projectJson: { environment: "prod" },
      }),
    },
  );
  const created = await handleWorkspaces(
    context(fixture.operations, createRequest),
    ["workspaces", workspace.id, "projects"],
    "POST",
  );
  expect(created?.status).toBe(201);
  expect((await created?.json()).project).toMatchObject({
    id: "prj_1",
    workspaceId: workspace.id,
    slug: "production",
  });

  const listRequest = new Request(createRequest.url);
  const listed = await handleWorkspaces(
    context(fixture.operations, listRequest),
    ["workspaces", workspace.id, "projects"],
    "GET",
  );
  expect((await listed?.json()).projects).toHaveLength(1);

  const getRequest = new Request(
    "https://app.example.test/api/v1/projects/prj_1",
  );
  const fetched = await handleProjects(
    context(fixture.operations, getRequest),
    ["projects", "prj_1"],
    "GET",
  );
  expect((await fetched?.json()).project.name).toBe("Production");
});

test("Workspace list defaults to one bounded created-order page", async () => {
  const fixture = operationsFixture();
  const request = new Request("https://app.example.test/api/v1/workspaces");
  const response = await handleWorkspaces(
    context(fixture.operations, request),
    ["workspaces"],
    "GET",
  );

  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual({
    workspaces: [workspace],
    returned: 1,
    limit: 100,
    truncated: false,
  });
  expect(fixture.workspacePageCalls).toEqual([
    {
      accountId: "tsub_owner",
      includeArchived: false,
      includeTotal: false,
      order: "created_asc",
      limit: 100,
    },
  ]);
});

test("account Workspace inventory is a fixed, read-only public projection", async () => {
  const pageCalls: Array<{ accountId: string; params: Record<string, unknown> }> = [];
  let writerCalls = 0;
  const archivedWorkspace = {
    ...workspace,
    id: "ws_archived",
    handle: "archived",
    displayName: "Archived",
    archivedAt: "2026-08-01T00:00:00.000Z",
    internalSecretId: "must-not-leak",
  } as typeof workspace & { archivedAt: string; internalSecretId: string };
  const operations = {
    workspaces: {
      listWorkspacesForAccountPage: async (
        accountId: string,
        params: Record<string, unknown>,
      ) => {
        pageCalls.push({ accountId, params });
        return {
          items: [archivedWorkspace],
          total: 1,
        };
      },
      ensurePersonalWorkspace: async () => {
        writerCalls += 1;
        throw new Error("inventory must not ensure");
      },
      createWorkspace: async () => {
        writerCalls += 1;
        throw new Error("inventory must not create");
      },
    },
    members: {
      listMembers: async () => {
        writerCalls += 1;
        throw new Error("inventory must not read membership separately");
      },
    },
    projects: {
      listProjects: async () => {
        writerCalls += 1;
        throw new Error("inventory must not read projects");
      },
    },
  } as unknown as ControlPlaneOperations;
  const cursor = encodeCursor({
    createdAt: "2026-01-01T00:00:00.000Z",
    id: "ws_before",
  });
  const request = new Request(
    `https://app.example.test/api/v1/views/workspaces.v1?limit=101&cursor=${cursor}`,
  );
  const response = await handleAccountWorkspaceViews(
    {
      request,
      url: new URL(request.url),
      operations,
      store: new InMemoryAccountsStore(),
      session: { subject: "tsub_owner" },
    },
    ["views", "workspaces.v1"],
    "GET",
  );

  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual({
    kind: "takosumi.account-workspace-inventory@v1",
    workspaces: [
      {
        id: archivedWorkspace.id,
        handle: archivedWorkspace.handle,
        displayName: archivedWorkspace.displayName,
        type: archivedWorkspace.type,
        ownerUserId: archivedWorkspace.ownerUserId,
        archivedAt: archivedWorkspace.archivedAt,
        createdAt: archivedWorkspace.createdAt,
        updatedAt: archivedWorkspace.updatedAt,
      },
    ],
    total: 1,
    returned: 1,
    limit: 100,
    truncated: false,
  });
  expect(pageCalls).toEqual([
    {
      accountId: "tsub_owner",
      params: {
        includeArchived: true,
        includeTotal: true,
        order: "created_asc",
        limit: 100,
        cursor,
      },
    },
  ]);
  expect(writerCalls).toBe(0);
});

test("account Workspace inventory is mounted through the public control dispatcher", async () => {
  const operations = {
    workspaces: {
      listWorkspacesForAccountPage: async () => ({
        items: [],
        total: 0,
      }),
    },
  } as unknown as ControlPlaneOperations;
  const request = new Request(
    "https://app.example.test/api/v1/views/workspaces.v1",
  );
  const response = await handleAuthenticatedControlRoute({
    request,
    url: new URL(request.url),
    operations,
    store: new InMemoryAccountsStore(),
    subject: "tsub_owner",
  });
  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual({
    kind: "takosumi.account-workspace-inventory@v1",
    workspaces: [],
    total: 0,
    returned: 0,
    limit: 100,
    truncated: false,
  });
});

test("account Workspace inventory rejects unknown query keys and malformed cursors", async () => {
  let pageCalls = 0;
  const operations = {
    workspaces: {
      listWorkspacesForAccountPage: async () => {
        pageCalls += 1;
        return { items: [], total: 0 };
      },
    },
  } as unknown as ControlPlaneOperations;
  for (const path of [
    "/api/v1/views/workspaces.v1?includeArchived=true",
    "/api/v1/views/workspaces.v1?cursor=malformed-cursor",
  ]) {
    const request = new Request(`https://app.example.test${path}`);
    const response = await handleAccountWorkspaceViews(
      {
        request,
        url: new URL(request.url),
        operations,
        store: new InMemoryAccountsStore(),
        session: { subject: "tsub_owner" },
      },
      ["views", "workspaces.v1"],
      "GET",
    );
    expect(response?.status).toBe(400);
    expect(await response?.json()).toMatchObject({
      error: { code: "invalid_request" },
    });
  }
  expect(pageCalls).toBe(0);
});

test("Workspace-scoped account Workspace inventory is forbidden before any store or operation read", async () => {
  let pageCalls = 0;
  const operations = {
    workspaces: {
      listWorkspacesForAccountPage: async () => {
        pageCalls += 1;
        return { items: [], total: 0 };
      },
    },
  } as unknown as ControlPlaneOperations;
  const store = new Proxy(new InMemoryAccountsStore(), {
    get() {
      throw new Error("workspace-scoped inventory must not read the store");
    },
  }) as unknown as InMemoryAccountsStore;
  const request = new Request(
    "https://app.example.test/api/v1/views/workspaces.v1",
  );
  // The public auth entry point necessarily reads the credential store first;
  // this authenticated composition seam isolates the route's own scope check.
  const direct = await handleAuthenticatedControlRoute({
    request,
    url: new URL(request.url),
    operations,
    store,
    subject: "tsub_owner",
    workspaceId: "ws_scoped",
  });
  expect(direct?.status).toBe(403);
  expect(pageCalls).toBe(0);
});

test("dispatcher fences Workspace-scoped inventory before lazy Control initialization", async () => {
  let resolverCalls = 0;
  let storeReads = 0;
  const store = new Proxy({} as AccountsStore, {
    get() {
      storeReads += 1;
      throw new Error("workspace-scoped inventory must not touch the store");
    },
  });
  for (const path of [
    "/api/v1/views/workspaces.v1",
    "/api/v1/views/workspaces.v1/",
    "/api/v1//views/workspaces.v1",
  ]) {
    const request = new Request(`https://app.example.test${path}`);
    const response = await handleAuthenticatedControlRoute({
      request,
      url: new URL(request.url),
      store,
      subject: "tsub_owner",
      workspaceId: "ws_scoped",
      resolveOperations: async () => {
        resolverCalls += 1;
        throw new Error(
          "workspace-scoped inventory must not initialize Control",
        );
      },
    });
    expect(response?.status).toBe(403);
    expect(await response?.json()).toMatchObject({
      error: { code: "forbidden" },
    });
  }
  expect(resolverCalls).toBe(0);
  expect(storeReads).toBe(0);
});

test("unscoped inventory aliases use the normalized public projection route", async () => {
  let resolverCalls = 0;
  let pageCalls = 0;
  const operations = {
    workspaces: {
      listWorkspacesForAccountPage: async () => {
        pageCalls += 1;
        return { items: [], total: 0 };
      },
    },
  } as unknown as ControlPlaneOperations;
  const store = {} as AccountsStore;
  for (const path of [
    "/api/v1/views/workspaces.v1",
    "/api/v1/views/workspaces.v1/",
    "/api/v1//views/workspaces.v1",
  ]) {
    const request = new Request(`https://app.example.test${path}`);
    const response = await handleAuthenticatedControlRoute({
      request,
      url: new URL(request.url),
      store,
      subject: "tsub_owner",
      resolveOperations: async () => {
        resolverCalls += 1;
        return operations;
      },
    });
    expect(response?.status).toBe(200);
    expect(await response?.json()).toMatchObject({
      kind: "takosumi.account-workspace-inventory@v1",
      workspaces: [],
      total: 0,
    });
  }
  expect(resolverCalls).toBe(3);
  expect(pageCalls).toBe(3);
});

test("public Workspace-scoped PAT inventory rejects before lazy Control initialization", async () => {
  const pat = "pat_workspace_inventory_scope";
  const store = new InMemoryAccountsStore();
  let bearerResolutions = 0;
  store.resolveAccountsBearerCandidates = async (token) => {
    bearerResolutions += 1;
    expect(token).toBe(pat);
    return {
      personalAccessToken: {
        tokenId: "pat_workspace_inventory_scope",
        tokenPrefix: "pat_workspace_inventory",
        subject: "tsub_owner",
        name: "Workspace inventory",
        scopes: ["read"],
        workspaceId: "ws_scoped",
        createdAt: Date.now(),
      },
    };
  };
  let resolverCalls = 0;
  let operationCalls = 0;
  const operations = {
    workspaces: {
      listWorkspacesForAccountPage: async () => {
        operationCalls += 1;
        throw new Error("workspace-scoped inventory must not read Operations");
      },
    },
  } as unknown as ControlPlaneOperations;
  const request = new Request(
    "https://app.example.test/api/v1/views/workspaces.v1",
    { headers: { authorization: `Bearer ${pat}` } },
  );
  const response = await handleControlRoute({
    request,
    url: new URL(request.url),
    store,
    resolveOperations: async () => {
      resolverCalls += 1;
      return operations;
    },
  });
  expect(response?.status).toBe(403);
  expect(await response?.json()).toMatchObject({
    error: { code: "forbidden" },
  });
  expect(bearerResolutions).toBe(1);
  expect(resolverCalls).toBe(0);
  expect(operationCalls).toBe(0);
  expect(response?.headers.get("server-timing")).toMatch(
    /tk_control_auth;dur=/u,
  );
  expect(response?.headers.get("server-timing")).not.toContain(
    "tk_control_init",
  );
});

test("shared Control initialization removes timed-out waiters and coalesces its warning", async () => {
  let starts = 0;
  let resolveUnderlying: ((value: string) => void) | undefined;
  const warnings: unknown[] = [];
  const underlying = new Promise<string>((resolve) => {
    resolveUnderlying = resolve;
  });
  const attempt = createControlOperationsSharedAttempt(
    async () => {
      starts += 1;
      return await underlying;
    },
    {
      onFailure: (error) => warnings.push(error),
    },
  );
  const waits = Array.from({ length: 12 }, () =>
    attempt.wait(1).catch(() => undefined),
  );
  await Promise.all(waits);

  expect(starts).toBe(1);
  expect(attempt.waiterCount).toBe(0);
  expect(warnings).toHaveLength(1);

  resolveUnderlying!("ready");
  await expect(attempt.wait(20)).resolves.toBe("ready");
  expect(attempt.waiterCount).toBe(0);
  expect(warnings).toHaveLength(1);
});

test("shared Control initialization exposes one rejection for eviction", async () => {
  let rejected = 0;
  const attempt = createControlOperationsSharedAttempt(
    async () => {
      throw new Error("bootstrap failed");
    },
    { onRejected: () => rejected += 1 },
  );

  await expect(attempt.wait(20)).rejects.toThrow("bootstrap failed");
  expect(rejected).toBe(1);
  expect(attempt.waiterCount).toBe(0);
});

test("request floods coalesce one Control initialization warning", async () => {
  const never = new Promise<ControlPlaneOperations>(() => undefined);
  let starts = 0;
  const resolveOperations = async () => {
    starts += 1;
    return await never;
  };
  const warnings: string[] = [];
  const originalWarn = console.warn;
  const originalSetTimeout = globalThis.setTimeout;
  console.warn = (line?: unknown) => warnings.push(String(line));
  globalThis.setTimeout = ((
    callback: TimerHandler,
    _timeout?: number,
    ...args: unknown[]
  ) => originalSetTimeout(callback, 0, ...args)) as typeof globalThis.setTimeout;
  try {
    const responses = await Promise.all(
      Array.from({ length: 20 }, () => {
        const request = new Request(
          "https://app.example.test/api/v1/views/workspaces.v1",
        );
        return handleAuthenticatedControlRoute({
          request,
          url: new URL(request.url),
          store: {} as AccountsStore,
          subject: "tsub_owner",
          resolveOperations,
        });
      }),
    );
    expect(responses.every((response) => response?.status === 503)).toBe(true);
  } finally {
    globalThis.setTimeout = originalSetTimeout;
    console.warn = originalWarn;
  }
  expect(starts).toBe(1);
  expect(warnings).toHaveLength(1);
});

test("authenticated Source POST returns a bounded generic 503 when Control initialization never resolves", async () => {
  const marker = "source-body-must-not-be-read";
  const request = new Request("https://app.example.test/api/v1/sources", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ marker }),
  });
  const storeReads = { count: 0 };
  const store = new Proxy({} as AccountsStore, {
    get() {
      storeReads.count += 1;
      throw new Error("Control initialization timeout must not read the store");
    },
  });
  let resolverCalls = 0;
  const never = new Promise<ControlPlaneOperations>(() => undefined);

  // Keep this test fast while asserting that production schedules the fixed
  // five-second request deadline. The resolver itself remains pending, so the
  // route can only complete through the deadline path.
  const originalSetTimeout = globalThis.setTimeout;
  const scheduledDelays: number[] = [];
  globalThis.setTimeout = ((
    callback: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    scheduledDelays.push(Number(timeout));
    return originalSetTimeout(callback, 0, ...args);
  }) as typeof globalThis.setTimeout;
  let response: Response | undefined;
  try {
    response = await handleAuthenticatedControlRoute({
      request,
      url: new URL(request.url),
      store,
      subject: "tsub_owner",
      resolveOperations: async () => {
        resolverCalls += 1;
        return await never;
      },
    });
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }

  expect(response?.status).toBe(503);
  expect(request.bodyUsed).toBe(false);
  const body = await response?.text();
  expect(body).toMatch(/feature_unavailable/u);
  expect(body).not.toContain(marker);
  expect(response?.headers.get("server-timing")).toMatch(
    /tk_control_init;dur=/u,
  );
  expect(response?.headers.get("server-timing")).not.toContain(
    "tk_control_dispatch",
  );
  expect(resolverCalls).toBe(1);
  expect(storeReads.count).toBe(0);
  expect(scheduledDelays).toContain(5_000);
});

test("Control initialization rejection returns the same generic 503 without dispatch", async () => {
  const marker = "resolver-secret-marker";
  const request = new Request("https://app.example.test/api/v1/sources", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ marker }),
  });
  const storeReads = { count: 0 };
  const store = new Proxy({} as AccountsStore, {
    get() {
      storeReads.count += 1;
      throw new Error("Control initialization rejection must not read the store");
    },
  });
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (line?: unknown) => warnings.push(String(line));
  let response: Response | undefined;
  try {
    response = await handleAuthenticatedControlRoute({
      request,
      url: new URL(request.url),
      store,
      subject: "tsub_owner",
      resolveOperations: async () => {
        throw new Error(marker);
      },
    });
  } finally {
    console.warn = originalWarn;
  }

  expect(response?.status).toBe(503);
  const body = await response?.text();
  expect(body).toMatch(/feature_unavailable/u);
  expect(body).not.toContain(marker);
  expect(response?.headers.get("server-timing")).toMatch(
    /tk_control_init;dur=/u,
  );
  expect(response?.headers.get("server-timing")).not.toContain(
    "tk_control_dispatch",
  );
  expect(storeReads.count).toBe(0);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).not.toContain(marker);
  expect(warnings[0]).toContain('"stage":"resolve_operations"');
});

test("Control initialization rejection backs off before re-running the resolver", async () => {
  const marker = "backoff-resolver-marker";
  let resolverCalls = 0;
  const resolveOperations = async (): Promise<ControlPlaneOperations> => {
    resolverCalls += 1;
    throw new Error(marker);
  };
  const store = new Proxy({} as AccountsStore, {
    get() {
      throw new Error("backed-off rejection must not read the store");
    },
  });
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (line?: unknown) => warnings.push(String(line));
  const postSources = () =>
    handleAuthenticatedControlRoute({
      request: new Request("https://app.example.test/api/v1/sources", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ marker }),
      }),
      url: new URL("https://app.example.test/api/v1/sources"),
      store,
      subject: "tsub_owner",
      resolveOperations,
    });
  try {
    const first = await postSources();
    expect(first?.status).toBe(503);
    // A persistently failing substrate must not see one initialization per
    // request: the rejection cools down before the resolver may run again.
    const second = await postSources();
    expect(second?.status).toBe(503);
    expect(resolverCalls).toBe(1);
    const secondBody = await second?.text();
    expect(secondBody).toMatch(/feature_unavailable/u);
    expect(secondBody).not.toContain(marker);
    expect(warnings).toHaveLength(1);
    // After the cooldown the next request retries exactly once.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const third = await postSources();
    expect(third?.status).toBe(503);
    expect(resolverCalls).toBe(2);
    expect(warnings).toHaveLength(2);
  } finally {
    console.warn = originalWarn;
  }
});

test("credential OAuth callback initialization rejection is also generic and bounded", async () => {
  const marker = "oauth-query-secret";
  const request = new Request(
    `https://app.example.test/api/v1/connections/oauth/helper/callback?code=${marker}&state=state-1`,
  );
  const storeReads = { count: 0 };
  const store = new Proxy({} as AccountsStore, {
    get() {
      storeReads.count += 1;
      throw new Error("OAuth initialization rejection must not read the store");
    },
  });
  const warnings: string[] = [];
  const originalWarn = console.warn;
  console.warn = (line?: unknown) => warnings.push(String(line));
  let response: Response | undefined;
  try {
    response = await handleControlRoute({
      request,
      url: new URL(request.url),
      store,
      resolveOperations: async () => {
        throw new Error(marker);
      },
    });
  } finally {
    console.warn = originalWarn;
  }

  expect(response?.status).toBe(503);
  const body = await response?.text();
  expect(body).toMatch(/feature_unavailable/u);
  expect(body).not.toContain(marker);
  expect(response?.headers.get("server-timing")).toMatch(
    /tk_control_init;dur=/u,
  );
  expect(response?.headers.get("server-timing")).not.toContain(
    "tk_control_dispatch",
  );
  expect(storeReads.count).toBe(0);
  expect(warnings).toHaveLength(1);
  expect(warnings[0]).not.toContain(marker);
  expect(warnings[0]).toContain('"thresholdMs":5000');
});

test("credential OAuth callback timeout does not cancel its shared initializer", async () => {
  const request = new Request(
    "https://app.example.test/api/v1/connections/oauth/helper/callback?code=code-1&state=state-1",
  );
  const store = {} as AccountsStore;
  const never = new Promise<ControlPlaneOperations>(() => undefined);
  let resolverCalls = 0;
  const originalSetTimeout = globalThis.setTimeout;
  const scheduledDelays: number[] = [];
  globalThis.setTimeout = ((
    callback: TimerHandler,
    timeout?: number,
    ...args: unknown[]
  ) => {
    scheduledDelays.push(Number(timeout));
    return originalSetTimeout(callback, 0, ...args);
  }) as typeof globalThis.setTimeout;
  let response: Response | undefined;
  try {
    response = await handleControlRoute({
      request,
      url: new URL(request.url),
      store,
      resolveOperations: async () => {
        resolverCalls += 1;
        return await never;
      },
    });
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }

  expect(response?.status).toBe(503);
  expect(response?.headers.get("server-timing")).toMatch(
    /tk_control_init;dur=/u,
  );
  expect(response?.headers.get("server-timing")).not.toContain(
    "tk_control_dispatch",
  );
  expect(resolverCalls).toBe(1);
  expect(scheduledDelays).toContain(5_000);
});

test("credential OAuth callback success preserves tk_control_init timing", async () => {
  const operations = {
    connectionOAuth: {
      helper: {
        // A personal state: OAuth states carry no Workspace (TASK-0118 P9.1-d).
        complete: async () => ({
          request: { scope: "personal", ownerAccountId: workspace.ownerUserId },
          subject: workspace.ownerUserId,
        }),
      },
    },
    workspaces: {
      getWorkspace: async () => workspace,
    },
    createConnection: async () => ({ connection: { id: "conn_oauth" } }),
    testConnection: async () => ({ status: "verified" }),
  } as unknown as ControlPlaneOperations;
  const request = new Request(
    "https://app.example.test/api/v1/connections/oauth/helper/callback?code=code-1&state=state-1",
  );
  const store = new InMemoryAccountsStore();
  store.saveAccount({ subject: workspace.ownerUserId as never, createdAt: Date.now(), updatedAt: Date.now() });
  const response = await handleControlRoute({
    request,
    url: new URL(request.url),
    store,
    resolveOperations: async () => operations,
  });

  expect(response?.status).toBe(303);
  expect(response?.headers.get("location")).toContain("connected=1");
  expect(response?.headers.get("server-timing")).toMatch(
    /tk_control_init;dur=/u,
  );
});

test("credential OAuth callback rejects a valid legacy state before minting", async () => {
  let createCalls = 0;
  const operations = {
    connectionOAuth: {
      helper: {
        // This models an HMAC-valid state issued before the Workspace authority
        // tuple became part of OAuth state. It remains readable but cannot mint.
        complete: async () => ({
          request: { workspaceId: workspace.id },
          subject: workspace.ownerUserId,
        }),
      },
    },
    workspaces: {
      getWorkspace: async () => workspace,
    },
    createConnection: async () => {
      createCalls += 1;
      return { connection: { id: "conn_legacy_oauth" } };
    },
  } as unknown as ControlPlaneOperations;
  const request = new Request(
    "https://app.example.test/api/v1/connections/oauth/helper/callback?code=code-legacy&state=state-legacy",
  );
  const response = await handleControlRoute({
    request,
    url: new URL(request.url),
    store: new InMemoryAccountsStore(),
    resolveOperations: async () => operations,
  });

  expect(response?.status).toBe(303);
  expect(response?.headers.get("location")).toContain(
    "connection_error=oauth_failed",
  );
  expect(createCalls).toBe(0);
});

test("credential OAuth callback failure preserves tk_control_init timing", async () => {
  const operations = {
    connectionOAuth: {
      helper: {
        complete: async () => {
          throw new Error("upstream failure");
        },
      },
    },
  } as unknown as ControlPlaneOperations;
  const request = new Request(
    "https://app.example.test/api/v1/connections/oauth/helper/callback?code=code-1&state=state-1",
  );
  const response = await handleControlRoute({
    request,
    url: new URL(request.url),
    store: new InMemoryAccountsStore(),
    resolveOperations: async () => operations,
  });

  expect(response?.status).toBe(303);
  expect(response?.headers.get("location")).toContain(
    "connection_error=oauth_failed",
  );
  expect(response?.headers.get("server-timing")).toMatch(
    /tk_control_init;dur=/u,
  );
});

test("a timed-out caller can use the same initializer after it resolves", async () => {
  const request = new Request(
    "https://app.example.test/api/v1/views/workspaces.v1",
  );
  const operations = {
    workspaces: {
      listWorkspacesForAccountPage: async () => ({ items: [], total: 0 }),
    },
  } as unknown as ControlPlaneOperations;
  let resolveShared: ((value: ControlPlaneOperations) => void) | undefined;
  const shared = new Promise<ControlPlaneOperations>((resolve) => {
    resolveShared = resolve;
  });
  let resolverCalls = 0;
  const resolveOperations = async () => {
    resolverCalls += 1;
    return await shared;
  };

  const originalSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = ((
    callback: TimerHandler,
    _timeout?: number,
    ...args: unknown[]
  ) => originalSetTimeout(callback, 0, ...args)) as typeof globalThis.setTimeout;
  let timedOut: Response | undefined;
  try {
    timedOut = await handleAuthenticatedControlRoute({
      request,
      url: new URL(request.url),
      store: {} as AccountsStore,
      subject: "tsub_owner",
      resolveOperations,
    });
  } finally {
    globalThis.setTimeout = originalSetTimeout;
  }
  expect(timedOut?.status).toBe(503);

  resolveShared!(operations);
  const served = await handleAuthenticatedControlRoute({
    request,
    url: new URL(request.url),
    store: {} as AccountsStore,
    subject: "tsub_owner",
    resolveOperations,
  });
  expect(served?.status).toBe(200);
  expect(await served?.json()).toMatchObject({
    kind: "takosumi.account-workspace-inventory@v1",
  });
  expect(resolverCalls).toBe(1);
});

test("a rejected Control initializer cools down before the next request retries", async () => {
  const request = new Request(
    "https://app.example.test/api/v1/views/workspaces.v1",
  );
  const operations = {
    workspaces: {
      listWorkspacesForAccountPage: async () => ({ items: [], total: 0 }),
    },
  } as unknown as ControlPlaneOperations;
  let attempts = 0;
  const resolveOperations = async () => {
    attempts += 1;
    if (attempts === 1) throw new Error("first bootstrap failed");
    return operations;
  };
  const context = () => ({
    request,
    url: new URL(request.url),
    store: {} as AccountsStore,
    subject: "tsub_owner",
    resolveOperations,
  });

  const first = await handleAuthenticatedControlRoute(context());
  // A request inside the rejection cooldown shares the settled rejection
  // instead of re-running the resolver against the failing substrate.
  const second = await handleAuthenticatedControlRoute(context());
  await new Promise((resolve) => setTimeout(resolve, 1_100));
  const third = await handleAuthenticatedControlRoute(context());

  expect(first?.status).toBe(503);
  expect(second?.status).toBe(503);
  expect(third?.status).toBe(200);
  expect(attempts).toBe(2);
});

test("authentication failures do not resolve the Control plane", async () => {
  let resolverCalls = 0;
  const request = new Request("https://app.example.test/api/v1/sources", {
    method: "POST",
    body: "must-not-be-parsed",
  });
  const response = await handleControlRoute({
    request,
    url: new URL(request.url),
    store: new InMemoryAccountsStore(),
    resolveOperations: async () => {
      resolverCalls += 1;
      throw new Error("authentication must run first");
    },
  });

  expect(response?.status).toBe(401);
  expect(resolverCalls).toBe(0);
  expect(response?.headers.get("server-timing")).not.toContain(
    "tk_control_init",
  );
});

test("account Workspace inventory fails closed when total is missing or inconsistent", async () => {
  for (const page of [
    { items: [workspace] },
    { items: [workspace], total: 0 },
    { items: [workspace], total: 1, nextCursor: "next" },
  ]) {
    const operations = {
      workspaces: {
        listWorkspacesForAccountPage: async () => page,
      },
    } as unknown as ControlPlaneOperations;
    const request = new Request(
      "https://app.example.test/api/v1/views/workspaces.v1",
    );
    const response = await handleAuthenticatedControlRoute({
      request,
      url: new URL(request.url),
      operations,
      store: new InMemoryAccountsStore(),
      subject: "tsub_owner",
    });
    expect(response?.status).toBe(500);
    expect(await response?.json()).toMatchObject({
      error: { code: "internal_error" },
    });
  }
});

test("Workspace list never repairs a visible personal Workspace (TASK-0118 P9.1-c)", async () => {
  const fixture = operationsFixture();
  const controlStore = new InMemoryOpenTofuControlStore();
  let id = 0;
  let defaultProjectRepairs = 0;
  let pageCalls = 0;
  let ensures = 0;
  const service = new WorkspacesService({
    store: controlStore,
    newId: (prefix) => `${prefix}_visible_repair_${(id += 1)}`,
    now: () => new Date("2026-08-10T00:00:00.000Z"),
    ensureDefaultProject: async () => {
      defaultProjectRepairs += 1;
    },
  });
  const existing = await service.createWorkspace({
    handle: "visible-personal",
    displayName: "Visible personal",
    type: "personal",
    ownerUserId: "tsub_owner",
  });
  const member = await controlStore.getWorkspaceMember(existing.id, "tsub_owner");
  await controlStore.putWorkspaceMember({ ...member!, roles: ["member"], status: "active" });
  defaultProjectRepairs = 0;
  const operations = {
    ...fixture.operations,
    workspaces: {
      ...fixture.operations.workspaces,
      ensurePersonalWorkspace: async () => {
        ensures += 1;
        throw new Error("a list read must not ensure a personal Workspace");
      },
      listWorkspacesForAccountPage: async (...args: Parameters<typeof service.listWorkspacesForAccountPage>) => {
        pageCalls += 1;
        return await service.listWorkspacesForAccountPage(...args);
      },
      getWorkspaceForAccount: service.getWorkspaceForAccount.bind(service),
      listWorkspacesByOwner: async () => {
        throw new Error("a list read must not use an owner scan");
      },
    },
  } as ControlPlaneOperations;
  const request = new Request("https://app.example.test/api/v1/workspaces");
  const response = await handleWorkspaces(
    { request, url: new URL(request.url), operations, store: new InMemoryAccountsStore(), session: { subject: "tsub_owner" } },
    ["workspaces"],
    "GET",
  );

  expect(response?.status).toBe(200);
  expect(await response?.json()).toMatchObject({ workspaces: [existing] });
  expect(await controlStore.getWorkspaceMember(existing.id, "tsub_owner"))
    .toEqual(expect.objectContaining({ roles: ["member"], status: "active" }));
  expect(defaultProjectRepairs).toBe(0);
  expect(ensures).toBe(0);
  expect(pageCalls).toBe(1);
  expect(await controlStore.listWorkspaces()).toHaveLength(1);
});

test("Workspace list never creates a personal Workspace for an account without one (TASK-0118 P9.1-c)", async () => {
  const fixture = operationsFixture();
  let ensures = 0;
  let pageCalls = 0;
  const operations = {
    ...fixture.operations,
    workspaces: {
      ...fixture.operations.workspaces,
      listWorkspacesForAccountPage: async () => {
        pageCalls += 1;
        return { items: [] };
      },
      ensurePersonalWorkspace: async () => {
        ensures += 1;
        return workspace;
      },
    },
  };
  const request = new Request("https://app.example.test/api/v1/workspaces");
  const response = await handleWorkspaces(
    { request, url: new URL(request.url), operations: operations as ControlPlaneOperations, store: new InMemoryAccountsStore(), session: { subject: "tsub_owner" } },
    ["workspaces"],
    "GET",
  );
  expect(response?.status).toBe(200);
  expect(await response?.json()).toMatchObject({ workspaces: [] });
  expect(ensures).toBe(0);
  expect(pageCalls).toBe(1);
});

test("frozen Workspace list preserves the real WorkspacesService and never ensures the personal singleton", async () => {
  const controlStore = new InMemoryOpenTofuControlStore();
  const workspacesService = new WorkspacesService({ store: controlStore });
  const existing = await workspacesService.createWorkspace({
    handle: "frozen-list-owner",
    displayName: "Frozen list owner",
    type: "personal",
    ownerUserId: "tsub_frozen_list_owner",
  });
  let ensureCalls = 0;
  const ensure = workspacesService.ensurePersonalWorkspace.bind(workspacesService);
  workspacesService.ensurePersonalWorkspace = async (ownerUserId, handle) => {
    ensureCalls += 1;
    return await ensure(ownerUserId, handle);
  };
  const operations = {
    ...operationsFixture().operations,
    workspaces: workspacesService,
  } as unknown as ControlPlaneOperations;
  const request = new Request("https://app.example.test/api/v1/workspaces");
  const response = await handleAuthenticatedControlRoute({
    request,
    url: new URL(request.url),
    store: new InMemoryAccountsStore(),
    operations,
    subject: "tsub_frozen_list_owner",
  });

  expect(response?.status).toBe(200);
  expect(await response?.json()).toMatchObject({ workspaces: [existing] });
  expect(ensureCalls).toBe(0);
});

test("Workspace list neither adopts nor repairs a personal Workspace missing from membership (TASK-0118 P9.1-c)", async () => {
  const fixture = operationsFixture();
  const controlStore = new InMemoryOpenTofuControlStore();
  let id = 0;
  let defaultProjectRepairs = 0;
  const service = new WorkspacesService({
    store: controlStore,
    newId: (prefix) => `${prefix}_route_repair_${(id += 1)}`,
    now: () => new Date("2026-08-10T00:00:00.000Z"),
    ensureDefaultProject: async () => {
      defaultProjectRepairs += 1;
    },
  });
  const existing = await service.createWorkspace({
    handle: "existing-off-page",
    displayName: "Existing off page",
    type: "personal",
    ownerUserId: "tsub_owner",
  });
  const member = await controlStore.getWorkspaceMember(existing.id, "tsub_owner");
  await controlStore.putWorkspaceMember({ ...member!, roles: ["member"], status: "suspended" });
  defaultProjectRepairs = 0;
  const operations = {
    ...fixture.operations,
    workspaces: {
      ...fixture.operations.workspaces,
      ensurePersonalWorkspace: service.ensurePersonalWorkspace.bind(service),
      listWorkspacesForAccountPage: service.listWorkspacesForAccountPage.bind(service),
      getWorkspaceForAccount: service.getWorkspaceForAccount.bind(service),
      listWorkspacesByOwner: async () => {
        throw new Error("a list read must not use an owner scan");
      },
    },
  } as ControlPlaneOperations;
  const request = new Request("https://app.example.test/api/v1/workspaces");
  const response = await handleWorkspaces(
    { request, url: new URL(request.url), operations, store: new InMemoryAccountsStore(), session: { subject: "tsub_owner" } },
    ["workspaces"],
    "GET",
  );

  expect(response?.status).toBe(200);
  expect(await response?.json()).toMatchObject({ workspaces: [] });
  expect(await controlStore.getWorkspaceMember(existing.id, "tsub_owner"))
    .toEqual(expect.objectContaining({ roles: ["member"], status: "suspended" }));
  expect(defaultProjectRepairs).toBe(0);
  expect(await controlStore.listWorkspaces()).toHaveLength(1);
});

test("Workspace first page does not invent or repair a stopped owned personal Workspace without membership", async () => {
  const controlStore = new InMemoryOpenTofuControlStore();
  let id = 0;
  const service = new WorkspacesService({
    store: controlStore,
    newId: (prefix) => `${prefix}_stopped_owner_${(id += 1)}`,
    now: () => new Date("2026-08-10T00:00:00.000Z"),
  });
  const existing = {
    id: "ws_stopped_owner",
    handle: "stopped-owner",
    displayName: "Stopped owner",
    type: "personal" as const,
    ownerUserId: "tsub_role_actor",
    createdAt: "2026-08-10T00:00:00.000Z",
    updatedAt: "2026-08-10T00:00:00.000Z",
  };
  await controlStore.putWorkspace(existing);
  expect(
    await controlStore.beginWorkspaceDraining(existing.id, {
      workspaceId: existing.id,
      managementState: "active",
      managementEpoch: 1,
    }),
  ).toMatchObject({ status: "started" });

  const operations = {
    workspaces: {
      ensurePersonalWorkspace: service.ensurePersonalWorkspace.bind(service),
      getWorkspace: service.getWorkspace.bind(service),
      getWorkspaceForAccount: service.getWorkspaceForAccount.bind(service),
      listWorkspacesForAccount: service.listWorkspacesForAccount.bind(service),
      listWorkspacesForAccountPage: service.listWorkspacesForAccountPage.bind(service),
      captureManagementAuthority: service.captureManagementAuthority.bind(service),
    },
    members: {
      getMember: service.getWorkspaceMember.bind(service),
      listMembers: service.listWorkspaceMembers.bind(service),
    },
  } as unknown as ControlPlaneOperations;
  const auth = roleSessionStore();
  const response = await authenticatedControlRequest({
    ...auth,
    operations,
    path: "/api/v1/workspaces",
  });

  expect(response.status).toBe(200);
  // Only membership lists a Workspace; reading never adopts one by ownership.
  expect(await response.json()).toMatchObject({ workspaces: [] });
  expect(await controlStore.getWorkspace(existing.id)).toEqual(existing);
  expect(await controlStore.listWorkspaceMembers(existing.id)).toEqual([]);
});

test("Workspace list reads one membership page, without an ensure or an owner scan", async () => {
  const fixture = operationsFixture();
  const pageWorkspace = {
    ...workspace,
    id: "ws_page_organization",
    handle: "page-organization",
    displayName: "Page Organization",
    type: "organization" as const,
    ownerUserId: "tsub_other",
  };
  let exactOwnerQueries = 0;
  let ensureCalls = 0;
  let pageCalls = 0;
  const operations = {
    ...fixture.operations,
    workspaces: {
      ...fixture.operations.workspaces,
      listWorkspacesForAccountPage: async () => {
        pageCalls += 1;
        return { items: [pageWorkspace] };
      },
      listWorkspacesByOwner: async () => {
        exactOwnerQueries += 1;
        throw new Error("the GET path must not scan owner Workspaces");
      },
      ensurePersonalWorkspace: async () => {
        ensureCalls += 1;
        throw new Error("the GET path must not ensure a personal Workspace");
      },
    },
  } as ControlPlaneOperations;
  const request = new Request("https://app.example.test/api/v1/workspaces");
  const response = await handleWorkspaces(
    { request, url: new URL(request.url), operations, store: new InMemoryAccountsStore(), session: { subject: "tsub_owner" } },
    ["workspaces"],
    "GET",
  );

  expect(response?.status).toBe(200);
  expect(await response?.json()).toMatchObject({ workspaces: [pageWorkspace] });
  expect(exactOwnerQueries).toBe(0);
  expect(ensureCalls).toBe(0);
  expect(pageCalls).toBe(1);
});

test("Workspace list does not refresh its page after reading", async () => {
  const fixture = operationsFixture();
  const initialWorkspace = {
    ...workspace,
    id: "ws_initial_organization",
    handle: "initial-organization",
    displayName: "Initial Organization",
    type: "organization" as const,
    ownerUserId: "tsub_other",
  };
  let pageCalls = 0;
  const operations = {
    ...fixture.operations,
    workspaces: {
      ...fixture.operations.workspaces,
      listWorkspacesForAccountPage: async () => {
        pageCalls += 1;
        if (pageCalls === 1) return { items: [initialWorkspace] };
        throw new Error("a second page read must not happen");
      },
    },
  } as ControlPlaneOperations;
  const request = new Request("https://app.example.test/api/v1/workspaces");
  const response = await handleWorkspaces(
    { request, url: new URL(request.url), operations, store: new InMemoryAccountsStore(), session: { subject: "tsub_owner" } },
    ["workspaces"],
    "GET",
  );

  expect(response?.status).toBe(200);
  expect(await response?.json()).toMatchObject({ workspaces: [initialWorkspace] });
  expect(pageCalls).toBe(1);
});

test("Workspace-scoped list never bootstraps another personal Workspace", async () => {
  const fixture = operationsFixture();
  let workspaceEnsures = 0;
  const operations = {
    ...fixture.operations,
    workspaces: {
      ...fixture.operations.workspaces,
      ensurePersonalWorkspace: async () => {
        workspaceEnsures += 1;
        return workspace;
      },
    },
  } as ControlPlaneOperations;
  const request = new Request("https://app.example.test/api/v1/workspaces");
  const response = await handleWorkspaces(
    {
      request,
      url: new URL(request.url),
      operations,
      store: new InMemoryAccountsStore(),
      session: { subject: "tsub_owner", workspaceId: workspace.id },
    },
    ["workspaces"],
    "GET",
  );

  expect(response?.status).toBe(200);
  expect(workspaceEnsures).toBe(0);
});

test("Repeated Workspace lists never ensure or create a Workspace", async () => {
  const fixture = operationsFixture();
  const ensureCalls: Array<{ ownerUserId: string; handle: string }> = [];
  let createCalls = 0;
  let pageCalls = 0;
  const operations = {
    ...fixture.operations,
    workspaces: {
      ...fixture.operations.workspaces,
      listWorkspacesForAccountPage: async (accountId: string, params: Record<string, unknown>) => {
        pageCalls += 1;
        fixture.workspacePageCalls.push({ accountId, ...params });
        return { items: [] };
      },
      ensurePersonalWorkspace: async (ownerUserId: string, handle: string) => {
        ensureCalls.push({ ownerUserId, handle });
        return workspace;
      },
      createWorkspace: async () => {
        createCalls += 1;
        throw new Error("a list read must not create a Workspace");
      },
    },
  } as ControlPlaneOperations;

  for (let attempt = 0; attempt < 2; attempt += 1) {
    const request = new Request("https://app.example.test/api/v1/workspaces");
    const response = await handleWorkspaces(
      { request, url: new URL(request.url), operations, store: new InMemoryAccountsStore(), session: { subject: "tsub_owner" } },
      ["workspaces"],
      "GET",
    );
    expect(response?.status).toBe(200);
  }

  expect(ensureCalls).toEqual([]);
  expect(createCalls).toBe(0);
  expect(fixture.workspacePageCalls).toHaveLength(2);
});

test("Workspace list page is bounded and pins an authorized selected Workspace", async () => {
  const fixture = operationsFixture();
  const selected = {
    ...workspace,
    id: "ws_selected",
    handle: "selected",
    displayName: "Selected",
    updatedAt: "2025-01-01T00:00:00.000Z",
  };
  const first = {
    ...workspace,
    id: "ws_recent",
    handle: "recent",
    displayName: "Recent",
    updatedAt: "2026-07-20T00:00:00.000Z",
  };
  const operations = {
    ...fixture.operations,
    workspaces: {
      ...fixture.operations.workspaces,
      listWorkspacesForAccountPage: async (
        accountId: string,
        params: Record<string, unknown>,
      ) => {
        fixture.workspacePageCalls.push({ accountId, ...params });
        return { items: [first], nextCursor: "next_cursor", total: 73 };
      },
      getWorkspaceForAccount: async (
        _accountId: string,
        workspaceId: string,
      ) => (workspaceId === selected.id ? selected : undefined),
    },
  } as ControlPlaneOperations;
  const request = new Request(
    "https://app.example.test/api/v1/workspaces?limit=50&order=updated_desc&selectedWorkspaceId=ws_selected&includeTotal=true",
  );
  const response = await handleWorkspaces(
    context(operations, request),
    ["workspaces"],
    "GET",
  );

  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual({
    workspaces: [selected, first],
    total: 73,
    returned: 2,
    limit: 50,
    truncated: true,
    nextCursor: "next_cursor",
    pinnedWorkspaceId: selected.id,
  });
  expect(fixture.workspacePageCalls).toEqual([
    {
      accountId: "tsub_owner",
      includeArchived: false,
      includeTotal: true,
      order: "updated_desc",
      limit: 50,
    },
  ]);
});

test("Workspace cursor pages do not repeat selected lookup or pinned row", async () => {
  const fixture = operationsFixture();
  let selectedLookups = 0;
  const cursor = encodeCursor({
    createdAt: "2026-01-01T00:00:00.000Z",
    id: "ws_cursor",
  });
  const operations = {
    ...fixture.operations,
    workspaces: {
      ...fixture.operations.workspaces,
      getWorkspaceForAccount: async () => {
        selectedLookups += 1;
        return workspace;
      },
    },
  } as ControlPlaneOperations;
  const request = new Request(
    `https://app.example.test/api/v1/workspaces?limit=50&order=updated_desc&cursor=${cursor}&selectedWorkspaceId=ws_test`,
  );
  const response = await handleWorkspaces(
    context(operations, request),
    ["workspaces"],
    "GET",
  );

  expect(response?.status).toBe(200);
  expect(await response?.json()).toEqual({
    workspaces: [workspace],
    returned: 1,
    limit: 50,
    truncated: false,
  });
  expect(selectedLookups).toBe(0);
  expect(fixture.workspacePageCalls).toEqual([
    {
      accountId: "tsub_owner",
      includeArchived: false,
      includeTotal: false,
      order: "updated_desc",
      limit: 50,
      cursor,
    },
  ]);
});

test("Workspace list page rejects malformed order before reading a page", async () => {
  const fixture = operationsFixture();
  const request = new Request(
    "https://app.example.test/api/v1/workspaces?limit=50&order=random",
  );
  const response = await handleWorkspaces(
    context(fixture.operations, request),
    ["workspaces"],
    "GET",
  );

  expect(response?.status).toBe(400);
  expect(fixture.workspacePageCalls).toEqual([]);
});

test("Dashboard Workspace projection pushes active latest-first limit into the store", async () => {
  const fixture = operationsFixture();
  const request = new Request(
    "https://app.example.test/api/v1/dashboard/bootstrap?includeWorkspaces=true&workspaceLimit=50",
  );
  const response = await handleDashboard(
    context(fixture.operations, request),
    ["dashboard", "bootstrap"],
    "GET",
  );

  expect(response?.status).toBe(200);
  const body = await response?.json();
  expect(body).toMatchObject({
    workspaces: [workspace],
    workspaceList: { returned: 1, limit: 50, truncated: false },
  });
  expect(fixture.workspacePageCalls).toEqual([
    {
      accountId: "tsub_owner",
      includeArchived: false,
      includeTotal: false,
      order: "updated_desc",
      limit: 50,
    },
  ]);
});

test("Dashboard notification projection batches authorized Workspace activity", async () => {
  const fixture = operationsFixture();
  const activityCalls: unknown[] = [];
  const capsuleBatchCalls: string[][] = [];
  const operations = {
    ...fixture.operations,
    capsules: {
      ...fixture.operations.capsules,
      getCapsulesByIds: async (ids: readonly string[]) => {
        capsuleBatchCalls.push([...ids]);
        return ids.map((id) => ({
          id,
          workspaceId: workspace.id,
          projectId: "prj_default_ws_owner",
          name: id === "cap_1" ? "api" : "worker",
          slug: id === "cap_1" ? "api" : "worker",
          sourceId: "src_git",
          installConfigId: `cfg_${id}`,
          environment: "production",
          currentStateGeneration: 0,
          status: "active" as const,
          createdAt: workspace.createdAt,
          updatedAt: workspace.updatedAt,
        }));
      },
    },
    activity: {
      list: async () => [],
      listAcrossWorkspaces: async (
        workspaceIds: readonly string[],
        limit?: number,
      ) => {
        activityCalls.push({ workspaceIds, limit });
        return [
          {
            id: "act_1",
            workspaceId: workspace.id,
            action: "run.failed",
            targetType: "run",
            targetId: "run_1",
            metadata: {
              capsuleId: "cap_1",
              errorCode: "runner_failed",
              secret: "must-not-project",
            },
            createdAt: "2026-07-20T00:00:00.000Z",
          },
          {
            id: "act_2",
            workspaceId: workspace.id,
            action: "capsule.auto_update_failed",
            targetType: "capsule",
            targetId: "cap_2",
            metadata: { errorCode: "runner_failed" },
            createdAt: "2026-07-20T00:00:01.000Z",
          },
        ];
      },
    },
  } as unknown as ControlPlaneOperations;
  const request = new Request(
    `https://app.example.test/api/v1/dashboard/bootstrap?includeWorkspaces=true&includeNotifications=true&workspaceId=${workspace.id}`,
  );
  const response = await handleDashboard(
    context(operations, request),
    ["dashboard", "bootstrap"],
    "GET",
  );

  expect(response?.status).toBe(200);
  const body = await response?.json();
  expect(body).toMatchObject({
    notifications: [
      {
        workspaceHandle: workspace.handle,
        event: {
          id: "act_1",
          metadata: {
            capsuleId: "cap_1",
            capsuleName: "api",
            errorCode: "runner_failed",
          },
        },
      },
      {
        workspaceHandle: workspace.handle,
        event: {
          id: "act_2",
          metadata: {
            capsuleName: "worker",
            errorCode: "runner_failed",
          },
        },
      },
    ],
  });
  expect(JSON.stringify(body)).not.toContain("must-not-project");
  expect(activityCalls).toEqual([{ workspaceIds: [workspace.id], limit: 60 }]);
  expect(capsuleBatchCalls).toEqual([["cap_1", "cap_2"]]);
});

test("Dashboard notifications survive optional Capsule-name lookup failure", async () => {
  const fixture = operationsFixture();
  const operations = {
    ...fixture.operations,
    capsules: {
      ...fixture.operations.capsules,
      getCapsulesByIds: async () => {
        throw new Error("Capsule projection unavailable");
      },
    },
    activity: {
      list: async () => [],
      listAcrossWorkspaces: async () => [
        {
          id: "act_1",
          workspaceId: workspace.id,
          action: "run.failed",
          targetType: "run",
          targetId: "run_1",
          metadata: { capsuleId: "cap_1", errorCode: "runner_failed" },
          createdAt: "2026-07-20T00:00:00.000Z",
        },
      ],
    },
  } as unknown as ControlPlaneOperations;
  const request = new Request(
    `https://app.example.test/api/v1/dashboard/bootstrap?includeNotifications=true&workspaceId=${workspace.id}`,
  );
  const response = await handleDashboard(
    context(operations, request),
    ["dashboard", "bootstrap"],
    "GET",
  );

  expect(response?.status).toBe(200);
  const body = await response?.json();
  expect(body.notifications).toHaveLength(1);
  expect(body.notifications[0].event).toMatchObject({
    id: "act_1",
    metadata: { capsuleId: "cap_1", errorCode: "runner_failed" },
  });
  expect(body.notifications[0].event.metadata.capsuleName).toBeUndefined();
});

test("Dashboard notifications keep fetched Activity when Capsule-name lookup times out", async () => {
  const fixture = operationsFixture();
  const operations = {
    ...fixture.operations,
    capsules: {
      ...fixture.operations.capsules,
      getCapsulesByIds: async () =>
        await new Promise<never>(() => {
          // Deliberately never resolves: the shared notification deadline must
          // return the already-fetched Activity without a service name.
        }),
    },
    activity: {
      list: async () => [],
      listAcrossWorkspaces: async () => [
        {
          id: "act_timeout",
          workspaceId: workspace.id,
          action: "run.failed",
          targetType: "run",
          targetId: "run_timeout",
          metadata: { capsuleId: "cap_slow", errorCode: "runner_failed" },
          createdAt: "2026-07-20T00:00:00.000Z",
        },
      ],
    },
  } as unknown as ControlPlaneOperations;
  const request = new Request(
    `https://app.example.test/api/v1/dashboard/bootstrap?includeNotifications=true&workspaceId=${workspace.id}`,
  );
  const startedAt = Date.now();
  const response = await handleDashboard(
    context(operations, request),
    ["dashboard", "bootstrap"],
    "GET",
  );

  expect(response?.status).toBe(200);
  const body = await response?.json();
  expect(body.notifications).toHaveLength(1);
  expect(body.notifications[0].event.id).toBe("act_timeout");
  expect(body.notifications[0].event.metadata.capsuleName).toBeUndefined();
  expect(Date.now() - startedAt).toBeLessThan(2_000);
});

test("Workspace authorization uses one exact membership lookup instead of scanning the roster", async () => {
  const fixture = operationsFixture();
  let exactLookups = 0;
  let rosterLists = 0;
  const operations = {
    ...fixture.operations,
    members: {
      getMember: async (workspaceId: string, accountId: string) => {
        exactLookups += 1;
        return {
          id: "wsm_member",
          workspaceId,
          accountId,
          roles: ["member"],
          status: "active",
          createdAt: workspace.createdAt,
          updatedAt: workspace.updatedAt,
        } as const;
      },
      listMembers: async () => {
        rosterLists += 1;
        return [];
      },
    },
  } as unknown as ControlPlaneOperations;

  expect(
    await canAccessWorkspace({
      operations,
      store: new InMemoryAccountsStore(),
      session: { subject: "tsub_member" },
      workspaceId: workspace.id,
      workspace,
    }),
  ).toBe(true);
  expect(exactLookups).toBe(1);
  expect(rosterLists).toBe(0);
});

test("Dashboard overview pushes the config limit into one union page and batches referenced ids", async () => {
  const fixture = operationsFixture();
  const unionCalls: unknown[] = [];
  const batchCalls: string[][] = [];
  let exactGets = 0;
  const capsule = (id: string, installConfigId: string) => ({
    id,
    workspaceId: workspace.id,
    projectId: "prj_default_ws_owner",
    name: id,
    slug: id,
    sourceId: "src_git",
    installConfigId,
    environment: "production",
    currentStateGeneration: 0,
    status: "active" as const,
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  });
  const config = (id: string) => ({
    id,
    name: id,
    variableMapping: {},
    outputAllowlist: {},
    policy: {},
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  });
  const operations = {
    ...fixture.operations,
    capsules: {
      ...fixture.operations.capsules,
      listCapsulesPage: async () => ({
        items: [
          capsule("cap_a", "cfg_ref_a"),
          capsule("cap_b", "cfg_ref_b"),
          capsule("cap_c", "cfg_ref_a"),
        ],
      }),
      listInstallConfigUnionPage: async (
        workspaceId: string | undefined,
        params: Record<string, unknown>,
        options: Record<string, unknown>,
      ) => {
        unionCalls.push({ workspaceId, params, options });
        return { items: [config("cfg_visible")] };
      },
      getInstallConfigsByIds: async (ids: readonly string[]) => {
        batchCalls.push([...ids]);
        return ids.map(config);
      },
      getInstallConfig: async () => {
        exactGets += 1;
        return config("unexpected");
      },
    },
    activity: { list: async () => [] },
  } as unknown as ControlPlaneOperations;
  const request = new Request(
    `https://app.example.test/api/v1/dashboard/overview?workspaceId=${workspace.id}&includeWorkspaces=false&installConfigLimit=7&capsuleLimit=3`,
  );
  const response = await handleDashboard(
    context(operations, request),
    ["dashboard", "overview"],
    "GET",
  );

  expect(response?.status).toBe(200);
  expect(unionCalls).toEqual([
    {
      workspaceId: workspace.id,
      params: { limit: 7 },
      options: { includeInternal: true },
    },
  ]);
  expect(batchCalls).toEqual([["cfg_ref_a", "cfg_ref_b"]]);
  expect(exactGets).toBe(0);
  expect(
    ((await response?.json()).installConfigs as Array<{ id: string }>).map(
      (row) => row.id,
    ),
  ).toEqual(["cfg_visible", "cfg_ref_a", "cfg_ref_b"]);
});

test("Dashboard overview shares one deadline across sequential optional projections", async () => {
  const fixture = operationsFixture();
  const capsule = {
    id: "cap_slow",
    workspaceId: workspace.id,
    projectId: "prj_default_ws_owner",
    name: "slow service",
    slug: "slow-service",
    sourceId: "src_git",
    installConfigId: "cfg_slow",
    environment: "production",
    currentStateGeneration: 1,
    currentStateVersionId: "sv_slow",
    status: "active" as const,
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  };
  let referencedConfigLookups = 0;
  const operations = {
    ...fixture.operations,
    capsules: {
      ...fixture.operations.capsules,
      listCapsulesPage: async () => ({ items: [capsule] }),
      listInstallConfigUnionPage: async () => ({ items: [] }),
      getInstallConfigsByIds: async () => {
        referencedConfigLookups += 1;
        return await new Promise<never>(() => {
          // This sequential fallback must inherit the already-spent route
          // deadline instead of starting another 1.2 second wait.
        });
      },
    },
    activity: { list: async () => [] },
    listStateVersionsByIds: async () =>
      await new Promise<never>(() => {
        // First sequential optional projection consumes the shared deadline.
      }),
  } as unknown as ControlPlaneOperations;
  const request = new Request(
    `https://app.example.test/api/v1/dashboard/overview?workspaceId=${workspace.id}&includeWorkspaces=false`,
  );
  const startedAt = Date.now();
  const response = await handleDashboard(
    context(operations, request),
    ["dashboard", "overview"],
    "GET",
  );

  expect(response?.status).toBe(200);
  const body = await response?.json();
  expect(body.currentStateVersions).toEqual([]);
  expect(body.installConfigs).toEqual([]);
  expect(referencedConfigLookups).toBe(1);
  expect(Date.now() - startedAt).toBeLessThan(2_000);
});

test("Dashboard overview follows bounded union pages beyond the store page cap", async () => {
  const fixture = operationsFixture();
  const unionCalls: Array<Record<string, unknown>> = [];
  const config = (id: string) => ({
    id,
    name: id,
    variableMapping: {},
    outputAllowlist: {},
    policy: {},
    createdAt: workspace.createdAt,
    updatedAt: workspace.updatedAt,
  });
  const firstPage = Array.from({ length: 100 }, (_, index) =>
    config(`cfg_${index.toString().padStart(3, "0")}`),
  );
  const secondPage = Array.from({ length: 20 }, (_, index) =>
    config(`cfg_${(index + 100).toString().padStart(3, "0")}`),
  );
  const operations = {
    ...fixture.operations,
    capsules: {
      ...fixture.operations.capsules,
      listCapsulesPage: async () => ({ items: [] }),
      listInstallConfigUnionPage: async (
        workspaceId: string | undefined,
        params: Record<string, unknown>,
        options: Record<string, unknown>,
      ) => {
        unionCalls.push({ workspaceId, params, options });
        return params.cursor === "after-100"
          ? { items: secondPage }
          : { items: firstPage, nextCursor: "after-100" };
      },
    },
    activity: { list: async () => [] },
  } as unknown as ControlPlaneOperations;
  const request = new Request(
    `https://app.example.test/api/v1/dashboard/overview?workspaceId=${workspace.id}&includeWorkspaces=false&installConfigLimit=150`,
  );
  const response = await handleDashboard(
    context(operations, request),
    ["dashboard", "overview"],
    "GET",
  );

  expect(response?.status).toBe(200);
  expect(unionCalls).toEqual([
    {
      workspaceId: workspace.id,
      params: { limit: 150 },
      options: { includeInternal: true },
    },
    {
      workspaceId: workspace.id,
      params: { limit: 50, cursor: "after-100" },
      options: { includeInternal: true },
    },
  ]);
  expect(
    ((await response?.json()).installConfigs as Array<{ id: string }>).map(
      (row) => row.id,
    ),
  ).toEqual([...firstPage, ...secondPage].map((row) => row.id));
});

test("Workspace Capsule POST is retired and exposes GET only", async () => {
  const fixture = operationsFixture();
  const request = new Request(
    `https://app.example.test/api/v1/workspaces/${workspace.id}/capsules`,
    {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        name: "retired-create",
        environment: "prod",
        sourceId: "src_git",
        installConfigId: "cfg_default",
        vars: { secret: "must-not-be-stored" },
      }),
    },
  );

  const response = await handleWorkspaces(
    context(fixture.operations, request),
    ["workspaces", workspace.id, "capsules"],
    "POST",
  );

  expect(response?.status).toBe(405);
  expect(response?.headers.get("allow")).toBe("GET");
});

test("Capsule ProviderBindings retain GET and retire every PUT payload", async () => {
  const fixture = operationsFixture();
  const bindings = [
    {
      provider: "registry.opentofu.org/hashicorp/aws",
      moduleLocalName: "primary",
      childAlias: "archive",
      rootAlias: "production",
      connectionId: "conn_1",
      region: "us-east-1",
    },
  ];
  const putRequest = new Request(
    "https://app.example.test/api/v1/capsules/cap_1/provider-bindings",
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bindings }),
    },
  );
  const written = await handleCapsules(
    context(fixture.operations, putRequest),
    ["capsules", "cap_1", "provider-bindings"],
    "PUT",
  );
  expect(written?.status).toBe(405);
  expect(written?.headers.get("allow")).toBe("GET");
  expect(await written?.json()).toMatchObject({
    error: { code: "method_not_allowed" },
  });

  const legacyRequest = new Request(
    "https://app.example.test/api/v1/capsules/cap_1/provider-bindings",
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        bindings: [
          {
            provider: "registry.opentofu.org/hashicorp/aws",
            alias: "legacy",
            connectionId: "conn_1",
          },
        ],
      }),
    },
  );
  const rejected = await handleCapsules(
    context(fixture.operations, legacyRequest),
    ["capsules", "cap_1", "provider-bindings"],
    "PUT",
  );
  expect(rejected?.status).toBe(405);
  expect(rejected?.headers.get("allow")).toBe("GET");
  expect(await rejected?.json()).toMatchObject({
    error: { code: "method_not_allowed" },
  });

  const read = await handleCapsules(
    context(
      fixture.operations,
      new Request(
        "https://app.example.test/api/v1/capsules/cap_1/provider-bindings",
      ),
    ),
    ["capsules", "cap_1", "provider-bindings"],
    "GET",
  );
  expect(read?.status).toBe(200);
  expect(await read?.json()).toEqual({ providerBindingSet: null });

  const legacyRouteRequest = new Request(
    "https://app.example.test/api/v1/capsules/cap_1/provider-connections",
  );
  expect(
    await handleCapsules(
      context(fixture.operations, legacyRouteRequest),
      ["capsules", "cap_1", "provider-connections"],
      "GET",
    ),
  ).toBeUndefined();
});

test("Capsule ProviderBindings PUT is retired for valid OpenTofu identities", async () => {
  const fixture = operationsFixture();
  const bindings = [
    {
      provider: "registry.opentofu.org/cloudflare/cloudflare-v02",
      moduleLocalName: "aws-edge",
      childAlias: "cloudflare-v02",
      rootAlias: "aws-edge",
      connectionId: "conn_1",
    },
  ];
  const request = new Request(
    "https://app.example.test/api/v1/capsules/cap_1/provider-bindings",
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ bindings }),
    },
  );

  const response = await handleCapsules(
    context(fixture.operations, request),
    ["capsules", "cap_1", "provider-bindings"],
    "PUT",
  );

  expect(response?.status).toBe(405);
  expect(response?.headers.get("allow")).toBe("GET");
  expect(await response?.json()).toMatchObject({
    error: { code: "method_not_allowed" },
  });
});

test("Capsule ProviderBindings PUT is retired before payload parsing", async () => {
  const fixture = operationsFixture();
  const baseBinding = {
    provider: "registry.opentofu.org/hashicorp/aws",
    moduleLocalName: "primary",
    connectionId: "conn_1",
  };
  const cases = [
    {
      binding: {
        provider: baseBinding.provider,
        connectionId: baseBinding.connectionId,
      },
      message: "moduleLocalName must be a valid OpenTofu identifier",
    },
    {
      binding: { ...baseBinding, moduleLocalName: "" },
      message: "moduleLocalName must be a valid OpenTofu identifier",
    },
    {
      binding: { ...baseBinding, childAlias: null },
      message: "childAlias must be a valid OpenTofu identifier",
    },
    {
      binding: { ...baseBinding, rootAlias: "invalid.alias" },
      message: "rootAlias must be a valid OpenTofu identifier",
    },
  ] as const;

  for (const { binding } of cases) {
    const request = new Request(
      "https://app.example.test/api/v1/capsules/cap_1/provider-bindings",
      {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ bindings: [binding] }),
      },
    );
    const response = await handleCapsules(
      context(fixture.operations, request),
      ["capsules", "cap_1", "provider-bindings"],
      "PUT",
    );
    expect(response?.status).toBe(405);
    expect(response?.headers.get("allow")).toBe("GET");
    expect(await response?.json()).toMatchObject({
      error: { code: "method_not_allowed" },
    });
  }
});

test("Capsule ProviderBindings PUT cannot project connection policy", async () => {
  const fixture = operationsFixture();
  const provider = "registry.terraform.io/tako0614/takoform";
  fixture.operations.connections.listProviderConnections = async () => [
    {
      id: "conn_release_takoform_policy",
      provider,
      providerSource: provider,
      kind: "generic",
      scope: "operator",
      status: "verified",
      materialization: "run-issued",
      envNames: ["TAKOFORM_ENDPOINT", "TAKOFORM_SPACE", "TAKOFORM_TOKEN"],
      runCredentialSettings: { requiredAvailableMinor: 2300 },
      credentialRecipe: {
        id: "takoserver-takoform-run-v1",
        authMode: "broker",
        runIssuance: {
          context: "capsule-run.v1",
          operatorConnection: "workspace-bindable",
          storedMaterial: "none",
          audience: "takosumi-hosted.takoform.v1",
          scopes: ["takoform.run"],
        },
      },
      createdAt: workspace.createdAt,
      updatedAt: workspace.updatedAt,
    },
  ];
  const request = new Request(
    "https://app.example.test/api/v1/capsules/cap_1/provider-bindings",
    {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        bindings: [
          {
            provider,
            moduleLocalName: "takoform",
            connectionId: "conn_release_takoform_policy",
            runCredentialSettings: { requiredAvailableMinor: 100 },
          },
        ],
      }),
    },
  );

  const response = await handleCapsules(
    context(fixture.operations, request),
    ["capsules", "cap_1", "provider-bindings"],
    "PUT",
  );

  expect(response?.status).toBe(405);
  expect(response?.headers.get("allow")).toBe("GET");
  expect(await response?.json()).toMatchObject({
    error: { code: "method_not_allowed" },
  });
});

test("a Workspace-restricted credential cannot reach another Workspace it is a member of", async () => {
  // A workspace-scoped PAT (or a Capsule OAuth access token, bound to its
  // Capsule's Workspace at issuance) may name only its own Workspace. Its
  // subject is a legitimate member of ws_owner here, so membership alone would
  // let it read that Workspace's Capsules, Runs, and Outputs by id.
  const fixture = operationsFixture();
  const boundContext = (request: Request): ControlDispatchContext => ({
    ...context(fixture.operations, request),
    session: { subject: "tsub_owner", workspaceId: "ws_other" },
  });

  const capsuleRequest = new Request(
    "https://app.example.test/api/v1/capsules/cap_1",
  );
  const capsule = await handleCapsules(
    boundContext(capsuleRequest),
    ["capsules", "cap_1"],
    "GET",
  );
  expect(capsule?.status).toBe(403);

  const workspaceRequest = new Request(
    `https://app.example.test/api/v1/workspaces/${workspace.id}/projects`,
  );
  const projects = await handleWorkspaces(
    boundContext(workspaceRequest),
    ["workspaces", workspace.id, "projects"],
    "GET",
  );
  expect(projects?.status).toBe(403);

  // …and it does not learn the other Workspace exists through the list route.
  const listRequest = new Request("https://app.example.test/api/v1/workspaces");
  const listed = await handleWorkspaces(
    boundContext(listRequest),
    ["workspaces"],
    "GET",
  );
  expect((await listed?.json()).workspaces).toEqual([]);

  // The same subject without a restriction keeps its membership access.
  const unrestricted = await handleCapsules(
    context(fixture.operations, capsuleRequest),
    ["capsules", "cap_1"],
    "GET",
  );
  expect(unrestricted?.status).toBe(200);
});

test("retired projection and upload operations have no Accounts handler", async () => {
  expect(isControlRoutePath("/v1/capsule-projections")).toBe(false);
  const fixture = operationsFixture();
  const upload = new Request(
    "https://app.example.test/api/v1/workspaces/ws_owner/uploads",
    { method: "POST", body: "archive" },
  );
  expect(
    await handleWorkspaces(
      context(fixture.operations, upload),
      ["workspaces", workspace.id, "uploads"],
      "POST",
    ),
  ).toBeUndefined();
});

for (const deletion of ["uninstall", "delete", "delete-false"] as const) {
test(`Capsule ${deletion} schedules grace with the session actor and captured authority`, async () => {
  const fixture = operationsFixture();
  const base = await fixture.operations.capsules.getCapsule("cap_1");
  const calls: unknown[] = [];
  let destroyPlanCalls = 0;
  let capsule = { ...base, currentStateGeneration: 1 };
  const operations = {
    ...fixture.operations,
    capsules: {
      ...fixture.operations.capsules,
      uninstallGraceDays: 7,
      getCapsule: async () => capsule,
      scheduleCapsuleUninstall: async (id: string, options: unknown) => {
        calls.push({ id, options });
        capsule = {
          ...capsule,
          status: "uninstalled" as const,
          uninstall: {
            id: "uninstall_1",
            revision: 1,
            phase: "scheduled" as const,
            requestedAt: "2026-10-13T00:00:00.000Z",
            scheduledDestroyAt: "2026-10-20T00:00:00.000Z",
            previousStatus: "active" as const,
          },
        };
        return capsule;
      },
    },
    createCapsuleDestroyPlan: async () => {
      destroyPlanCalls += 1;
      throw new Error("a scheduled uninstall must not create a destroy Plan");
    },
  } as ControlPlaneOperations;

  const response = await handleCapsules(
    {
      ...context(
        operations,
        new Request(`https://app.example.test/api/v1/capsules/cap_1${deletion === "uninstall" ? "/uninstall" : deletion === "delete-false" ? "?immediate=false" : ""}`, {
          method: deletion === "uninstall" ? "POST" : "DELETE",
        }),
      ),
      session: {
        subject: "tsub_owner",
        credential: "session",
        uninstallRequester: { subject: "tsub_owner" },
      },
    },
    deletion === "uninstall" ? ["capsules", "cap_1", "uninstall"] : ["capsules", "cap_1"],
    deletion === "uninstall" ? "POST" : "DELETE",
  );
  expect(response?.status).toBe(202);
  expect(await response?.json()).toMatchObject({
    graceDays: 7,
    capsule: {
      id: "cap_1",
      status: "uninstalled",
      uninstall: {
        phase: "scheduled",
        scheduledDestroyAt: "2026-10-20T00:00:00.000Z",
      },
    },
  });
  expect(calls).toEqual([
    {
      id: "cap_1",
      options: {
        actor: "tsub_owner",
        requester: { subject: "tsub_owner", managementAuthority: "workspace" },
        expectedWorkspaceManagementAuthority: {
          workspaceId: workspace.id,
          managementState: "active",
          managementEpoch: 1,
        },
      },
    },
  ]);
  expect(destroyPlanCalls).toBe(0);

  const wrongMethod = await handleCapsules(
    context(
      operations,
      new Request("https://app.example.test/api/v1/capsules/cap_1/uninstall"),
    ),
    ["capsules", "cap_1", "uninstall"],
    "GET",
  );
  expect(wrongMethod?.status).toBe(405);
});

}

test("Capsule uninstall and cancel fail closed on a host without scheduled uninstall", async () => {
  const fixture = operationsFixture();
  for (const leaf of ["uninstall", "cancel-uninstall"]) {
    const response = await handleCapsules(
      {
        ...context(
        fixture.operations,
        new Request(`https://app.example.test/api/v1/capsules/cap_1/${leaf}`, {
          method: "POST",
        }),
        ),
        session: {
          subject: "tsub_owner",
          credential: "session",
          uninstallRequester: { subject: "tsub_owner" },
        },
      },
      ["capsules", "cap_1", leaf],
      "POST",
    ).catch(controllerErrorResponse);
    expect(response?.status, leaf).toBe(409);
    expect(await response?.json(), leaf).toMatchObject({
      error: {
        code: "failed_precondition",
        details: { reason: "capsule_uninstall_unavailable" },
      },
    });
  }
});

for (const deletion of ["uninstall", "delete", "delete-false"] as const) {
test(`Capsule ${deletion} refuses a control context without authenticated requester evidence`, async () => {
  const fixture = operationsFixture();
  const base = await fixture.operations.capsules.getCapsule("cap_1");
  let scheduleCalls = 0;
  const operations = {
    ...fixture.operations,
    capsules: {
      ...fixture.operations.capsules,
      getCapsule: async () => ({ ...base, currentStateGeneration: 1 }),
      scheduleCapsuleUninstall: async () => {
        scheduleCalls += 1;
        throw new Error("requester-less deletion must never schedule uninstall");
      },
    },
  } as ControlPlaneOperations;
  const response = await handleCapsules(
    context(
      operations,
      new Request(`https://app.example.test/api/v1/capsules/cap_1${deletion === "uninstall" ? "/uninstall" : deletion === "delete-false" ? "?immediate=false" : ""}`, {
        method: deletion === "uninstall" ? "POST" : "DELETE",
      }),
    ),
    deletion === "uninstall" ? ["capsules", "cap_1", "uninstall"] : ["capsules", "cap_1"],
    deletion === "uninstall" ? "POST" : "DELETE",
  );
  expect(response?.status).toBe(403);
  expect(await response?.json()).toMatchObject({
    error: { details: { reason: "capsule_uninstall_requester_unavailable" } },
  });
  expect(scheduleCalls).toBe(0);
});
}

test("Capsule cancel-uninstall restores the Capsule through the domain operation", async () => {
  const fixture = operationsFixture();
  const base = await fixture.operations.capsules.getCapsule("cap_1");
  const calls: unknown[] = [];
  let capsule = {
    ...base,
    currentStateGeneration: 1,
    status: "uninstalled" as const,
  };
  const operations = {
    ...fixture.operations,
    capsules: {
      ...fixture.operations.capsules,
      getCapsule: async () => capsule,
      cancelCapsuleUninstall: async (id: string, options: unknown) => {
        calls.push({ id, options });
        capsule = { ...capsule, status: "active" as never };
        return capsule;
      },
    },
  } as ControlPlaneOperations;

  const response = await handleCapsules(
    context(
      operations,
      new Request(
        "https://app.example.test/api/v1/capsules/cap_1/cancel-uninstall",
        { method: "POST" },
      ),
    ),
    ["capsules", "cap_1", "cancel-uninstall"],
    "POST",
  );
  expect(response?.status).toBe(200);
  expect(await response?.json()).toMatchObject({
    capsule: { id: "cap_1", status: "active" },
  });
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ id: "cap_1", options: { actor: "tsub_owner" } });
});


test("OAuth popup callback broadcasts only an opaque attempt result with a nonce CSP", async () => {
  const operations = { connectionOAuth: { helper: { complete: async () => { throw new Error("private-provider-error-fixture"); } } } } as unknown as ControlPlaneOperations;
  const request = new Request("https://app.example.test/api/v1/connections/oauth/helper/callback?code=private-code-fixture&state=opaque-state-fixture&popup=1");
  const response = await handleControlRoute({ request, url: new URL(request.url), store: new InMemoryAccountsStore(), operations });
  expect(response?.status).toBe(200);
  expect(response?.headers.get("cache-control")).toBe("no-store");
  expect(response?.headers.get("referrer-policy")).toBe("no-referrer");
  expect(response?.headers.get("content-security-policy")).toContain("script-src 'nonce-");
  const html = await response!.text();
  expect(html).toContain("BroadcastChannel");
  expect(html).toContain('"error":true');
  expect(html).not.toContain("private-code-fixture");
  expect(html).not.toContain("opaque-state-fixture");
  expect(html).not.toContain("private-provider-error-fixture");
});


test("browser-bound provider callbacks reject copied authorization URLs before token exchange", async () => {
  let exchanges = 0;
  const operations = {
    connectionOAuth: { helper: { browserBindingRequired: true, start: async () => ({ state: "state-fixture", authorizationUrl: "https://provider.example.test/authorize", expiresAt: new Date(Date.now() + 600_000).toISOString() }), complete: async () => {
      exchanges++;
      return { request: { scope: "personal", ownerAccountId: workspace.ownerUserId }, subject: workspace.ownerUserId };
    } } },
    workspaces: { getWorkspace: async () => workspace },
    createConnection: async () => ({ connection: { id: "conn_browser_bound" } }),
    testConnection: async () => ({ status: "verified" }),
  } as unknown as ControlPlaneOperations;
  const url = new URL("https://app.example.test/api/v1/connections/oauth/helper/callback?code=code-fixture&state=state-fixture");
  const request = new Request(url);
  const store = new InMemoryAccountsStore();
  store.saveAccount({ subject: workspace.ownerUserId as never, createdAt: Date.now(), updatedAt: Date.now() });
  store.saveAccountSession({ sessionId: "browser-binding-session", subject: workspace.ownerUserId as never, createdAt: Date.now(), expiresAt: Date.now() + 60_000 });
  const startUrl = new URL("https://app.example.test/api/v1/connections/oauth/helper/start");
  const started = await handleControlRoute({ request: new Request(startUrl, { method: "POST", headers: { cookie: "takosumi_session=browser-binding-session", "content-type": "application/json", origin: startUrl.origin }, body: "{}" }), url: startUrl, store, operations });
  expect(started?.status).toBe(200);
  const refused = await handleControlRoute({ request, url, store, operations });
  expect(refused?.headers.get("location")).toContain("connection_error=oauth_failed");
  expect(exchanges).toBe(0);
  const flow = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(JSON.stringify("state-fixture")))).toString("hex");
  const bound = new Request(url, { headers: { cookie: `__Host-takosumi_oauth_${flow}=1` } });
  const response = await handleControlRoute({ request: bound, url, store, operations });
  expect(response?.headers.get("location")).toContain("connected=1");
  expect(response?.headers.get("set-cookie")).toContain("Max-Age=0");
  expect(exchanges).toBe(1);
});


test("app-bound PAT reaches only its app Connection labels projection", async () => {
  const store = new InMemoryAccountsStore();
  store.savePersonalAccessToken("labels-fixture", { tokenId: "pat_labels", tokenPrefix: "fixture", subject: "tsub_owner", name: "labels", scopes: ["read"], appIds: ["cap1"], createdAt: Date.now() });
  for (const [query, expected] of [["?capsuleId=cap1&projection=labels", 503], ["?capsuleId=cap2&projection=labels", 403], ["?capsuleId=cap1", 403], ["", 403]] as const) {
    let initializations = 0;
    const url = new URL(`https://app.example.test/api/v1/connections${query}`);
    const response = await handleControlRoute({ request: new Request(url, { headers: { authorization: "Bearer labels-fixture" } }), url, store,
      resolveOperations: async () => { initializations++; return undefined; } });
    expect(response?.status).toBe(expected);
    expect(initializations).toBe(expected === 503 ? 1 : 0);
  }
});
