import { expect, test } from "bun:test";

import { ObjectKeyArtifactReferenceAllocator } from "../../../core/adapters/storage/artifact-references.ts";
import { createApiApp } from "../../../core/api/app.ts";
import {
  OpenTofuController,
  type OpenTofuRunner,
} from "../../../core/domains/deploy-control/mod.ts";
import {
  InMemoryOpenTofuControlStore,
  WorkspaceManagementAdmissionConflictError,
  type WorkspaceManagement,
  type WorkspaceManagementAuthority,
} from "../../../core/domains/deploy-control/store.ts";
import type { DeployControlInternalRouteDependencies } from "../../../core/api/deploy_control_shared.ts";
import {
  SourcesService,
  type ReadCapsuleSourceFiles,
} from "../../../core/domains/sources/mod.ts";
import { WorkspacesService } from "../../../core/domains/workspaces/mod.ts";
import type { CapsuleCompatibilityReport } from "takosumi-contract/capsules";
import type { SourceSnapshot } from "takosumi-contract/sources";

function deferred<T>(): {
  readonly promise: Promise<T>;
  readonly resolve: (value: T | PromiseLike<T>) => void;
} {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

class SourceRouteManagementRaceStore extends InMemoryOpenTofuControlStore {
  #management: WorkspaceManagement = {
    workspaceId: "ws_001",
    managementState: "active",
    managementEpoch: 1,
  };
  workspaceManagementReads = 0;
  observedAdmissionAuthorities: WorkspaceManagementAuthority[] = [];

  setManagement(management: WorkspaceManagement): void {
    this.#management = { ...management };
  }

  override async getWorkspaceManagement(workspaceId: string) {
    if (workspaceId === this.#management.workspaceId) {
      this.workspaceManagementReads += 1;
      return { ...this.#management };
    }
    return await super.getWorkspaceManagement(workspaceId);
  }

  override async beginCompatibilityCheckRun(
    run: Parameters<
      InMemoryOpenTofuControlStore["beginCompatibilityCheckRun"]
    >[0],
    expected: Parameters<
      InMemoryOpenTofuControlStore["beginCompatibilityCheckRun"]
    >[1],
  ) {
    this.observedAdmissionAuthorities.push({ ...expected });
    const current = await this.getWorkspaceManagement(run.workspaceId);
    if (
      current?.managementState !== "active" ||
      current.managementEpoch !== expected.managementEpoch
    ) {
      throw new WorkspaceManagementAdmissionConflictError(run.workspaceId);
    }
    return await super.beginCompatibilityCheckRun(run, expected);
  }
}

function makeApp() {
  return makeAppWithStore().then(({ app }) => app);
}

async function makeAppWithStore(
  options: {
    readonly store?: InMemoryOpenTofuControlStore;
    readonly readCapsuleSourceFiles?: ReadCapsuleSourceFiles;
    readonly runner?: OpenTofuRunner;
    readonly directSourceReads?: boolean;
    readonly authorizeDeployControlBearer?:
      DeployControlInternalRouteDependencies["authorizeDeployControlBearer"];
  } = {},
) {
  const store = options.store ?? new InMemoryOpenTofuControlStore();
  const workspacesService = new WorkspacesService({ store });
  await store.putWorkspace({
    id: "ws_001",
    handle: "workspace-001",
    displayName: "Workspace 001",
    type: "personal",
    ownerUserId: "acct_1",
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  let counter = 0;
  const sourcesService = new SourcesService({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    readCapsuleSourceFiles: options.readCapsuleSourceFiles,
    now: () => new Date("2026-06-06T00:00:00.000Z"),
    newId: (prefix) =>
      `${prefix}_route${(counter += 1).toString().padStart(10, "0")}`,
    newHookSecret: () => "whk_route_secret",
  });
  const controller = new OpenTofuController({
    store,
    sourcesService,
    ...(options.runner ? { runner: options.runner } : {}),
  });
  const authorizeDeployControlBearer =
    options.authorizeDeployControlBearer ??
    (({ token }: { readonly token: string }) =>
      token === "scoped-token"
        ? {
            actor: "acct_1",
            workspaceIds: ["ws_001"],
            operations: "*" as const,
            runnerProfileIds: "*" as const,
          }
        : undefined);
  const app = await createApiApp({
    registerDeployControlInternalRoutes: true,
    deployControlInternalRouteOptions: {
      controller,
      ...(options.directSourceReads ? { sourceReads: sourcesService } : {}),
      workspacesService,
      authorizeDeployControlBearer,
    },
    requestCorrelation: false,
  });
  return { app, store, controller };
}

const HEADERS = {
  authorization: "Bearer scoped-token",
  "content-type": "application/json",
} as const;

test("composed Source reads bypass controller delegation while writes keep their route", async () => {
  const { app, controller } = await makeAppWithStore({ directSourceReads: true });
  const created = await app.request("/internal/v1/sources", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      workspaceId: "ws_001",
      name: "direct-read",
      url: "https://github.com/acme/repo.git",
    }),
  });
  expect(created.status).toBe(201);
  const { source } = await created.json();

  controller.listSources = async () => { throw new Error("controller list used"); };
  controller.getSource = async () => { throw new Error("controller get used"); };

  const listed = await app.request("/internal/v1/sources?workspaceId=ws_001", { headers: HEADERS });
  expect(listed.status).toBe(200);
  expect((await listed.json()).sources.map((item: { id: string }) => item.id)).toContain(source.id);

  const read = await app.request(`/internal/v1/sources/${source.id}`, { headers: HEADERS });
  expect(read.status).toBe(200);
  expect((await read.json()).source.id).toBe(source.id);

  const patched = await app.request(`/internal/v1/sources/${source.id}`, {
    method: "PATCH",
    headers: HEADERS,
    body: JSON.stringify({ name: "updated" }),
  });
  expect(patched.status).toBe(200);
  expect((await patched.json()).source.name).toBe("updated");
});

test("POST /internal/v1/sources requires a bearer (401)", async () => {
  const app = await makeApp();
  const response = await app.request("/internal/v1/sources", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      workspaceId: "ws_001",
      name: "r",
      url: "https://github.com/a/b",
    }),
  });
  expect(response.status).toBe(401);
});

test("stable tag resolution is authenticated and runner-backed", async () => {
  const stableJobs: unknown[] = [];
  const runner: OpenTofuRunner = {
    plan: () => {
      throw new Error("not used");
    },
    apply: () => {
      throw new Error("not used");
    },
    resolveStableSourceTag: (job) => {
      stableJobs.push(job);
      return Promise.resolve({
        tag: "v1.2.3",
        commit: "0123456789abcdef0123456789abcdef01234567",
      });
    },
  };
  const { app } = await makeAppWithStore({ runner });

  const stable = await app.request(
    "/internal/v1/workspaces/ws_001/source-ref-resolutions/stable-semver",
    {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ url: "https://github.com/acme/catalog.git" }),
    },
  );
  expect(stable.status).toBe(200);
  expect(await stable.json()).toEqual({
    tag: "v1.2.3",
    commit: "0123456789abcdef0123456789abcdef01234567",
  });
  expect(stableJobs).toHaveLength(1);

  const denied = await app.request(
    "/internal/v1/workspaces/ws_denied/source-ref-resolutions/stable-semver",
    {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ url: "https://github.com/acme/catalog.git" }),
    },
  );
  expect(denied.status).toBe(403);
});

test("POST /internal/v1/sources rejects an unknown field (400)", async () => {
  const app = await makeApp();
  const response = await app.request("/internal/v1/sources", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      workspaceId: "ws_001",
      name: "r",
      url: "https://github.com/a/b",
      sneaky: 1,
    }),
  });
  expect(response.status).toBe(400);
  expect((await response.json()).error.code).toBe("invalid_argument");
});

test.each([true, false])(
  "POST /internal/v1/sources persists autoSync=%s",
  async (autoSync) => {
    const { app, store } = await makeAppWithStore();
    const created = await app.request("/internal/v1/sources", {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        workspaceId: "ws_001",
        name: "r",
        url: "https://github.com/acme/repo.git",
        autoSync,
      }),
    });
    expect(created.status).toBe(201);
    const { source } = await created.json();
    expect(source.autoSync).toBe(autoSync);
    expect((await store.getSource(source.id))?.autoSync).toBe(autoSync);
  },
);

test("POST /internal/v1/sources enforces workspace scope (403)", async () => {
  const app = await makeApp();
  const response = await app.request("/internal/v1/sources", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      workspaceId: "ws_denied",
      name: "r",
      url: "https://github.com/a/b",
    }),
  });
  expect(response.status).toBe(403);
});

test("POST /internal/v1/sources rejects a forbidden URL (400)", async () => {
  const app = await makeApp();
  const response = await app.request("/internal/v1/sources", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      workspaceId: "ws_001",
      name: "r",
      url: "git://github.com/a/b",
    }),
  });
  expect(response.status).toBe(400);
  expect((await response.json()).error.message).toMatch(/not allowed/);
});

test("POST /internal/v1/sources refuses a bracketed scp authority before creating a Source", async () => {
  const app = await makeApp();
  const response = await app.request("/internal/v1/sources", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      workspaceId: "ws_001",
      name: "bracketed",
      url: "[git@127.0.0.1]:acme/repo.git",
    }),
  });
  expect(response.status).toBe(400);
  expect((await response.json()).error.message).toMatch(/not allowed \(malformed\)/);

  const listed = await app.request("/internal/v1/sources?workspaceId=ws_001", {
    headers: HEADERS,
  });
  expect(listed.status).toBe(200);
  expect((await listed.json()).sources).toEqual([]);
});

test("source register -> sync -> snapshots flow", async () => {
  const app = await makeApp();
  const created = await app.request("/internal/v1/sources", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      workspaceId: "ws_001",
      name: "r",
      url: "https://github.com/acme/repo.git",
    }),
  });
  expect(created.status).toBe(201);
  const createdBody = await created.json();
  // The hook secret is returned exactly once at creation.
  expect(createdBody.hookSecret).toBe("whk_route_secret");
  const sourceId = createdBody.source.id;

  const list = await app.request("/internal/v1/sources?workspaceId=ws_001", {
    headers: { authorization: "Bearer scoped-token" },
  });
  expect((await list.json()).sources).toHaveLength(1);

  const got = await app.request(`/internal/v1/sources/${sourceId}`, {
    headers: { authorization: "Bearer scoped-token" },
  });
  expect(got.status).toBe(200);
  // The hook secret hash is never projected.
  expect(await got.text()).not.toContain("hookSecretHash");

  const synced = await app.request(`/internal/v1/sources/${sourceId}/sync`, {
    method: "POST",
    headers: { authorization: "Bearer scoped-token" },
  });
  expect(synced.status).toBe(201);
  const syncBody = await synced.json();
  expect(syncBody.run.status).toBe("queued");
  expect(JSON.stringify(syncBody)).not.toContain("workspaceManagementAuthority");

  const snaps = await app.request(
    `/internal/v1/sources/${sourceId}/snapshots`,
    {
      headers: { authorization: "Bearer scoped-token" },
    },
  );
  expect(snaps.status).toBe(200);
  expect((await snaps.json()).snapshots).toEqual([]);
});

test("source sync accepts an exact expectedRef and rejects a raced ref", async () => {
  const app = await makeApp();
  const revision = "a".repeat(40);
  const created = await app.request("/internal/v1/sources", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      workspaceId: "ws_001",
      name: "r",
      url: "https://github.com/acme/repo.git",
      defaultRef: revision,
    }),
  });
  expect(created.status).toBe(201);
  const sourceId = (await created.json()).source.id;

  const synced = await app.request(`/internal/v1/sources/${sourceId}/sync`, {
    method: "POST",
    headers: { ...HEADERS, "content-type": "application/json" },
    body: JSON.stringify({ intent: "manual_plan", expectedRef: revision }),
  });
  expect(synced.status).toBe(201);
  expect((await synced.json()).run.ref).toBe(revision);

  const raced = await app.request(`/internal/v1/sources/${sourceId}/sync`, {
    method: "POST",
    headers: { ...HEADERS, "content-type": "application/json" },
    body: JSON.stringify({ intent: "manual_plan", expectedRef: "b".repeat(40) }),
  });
  expect(raced.status).toBe(409);
  expect((await raced.json()).error.details.reason).toBe(
    "source_revision_mismatch",
  );
});

test("source snapshot API exposes repository manifest status and digest without content", async () => {
  const { app, store } = await makeAppWithStore();
  const created = await app.request("/internal/v1/sources", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      workspaceId: "ws_001",
      name: "install-ux",
      url: "https://github.com/acme/repo.git",
    }),
  });
  const { source } = await created.json();
  const digest = `sha256:${"c".repeat(64)}`;
  const snapshot: SourceSnapshot = {
    id: "snap_installux000001",
    origin: "git",
    workspaceId: "ws_001",
    sourceId: source.id,
    url: source.url,
    ref: source.defaultRef,
    resolvedCommit: "abc123",
    path: ".",
    archiveRef: "workspaces/ws_001/install-ux/source.tar.zst",
    archiveDigest: `sha256:${"a".repeat(64)}`,
    archiveSizeBytes: 42,
    repositoryManifest: {
      status: "present",
      digest,
      document: {
        apiVersion: "takosumi.com/v1",
        kind: "Repository",
        install: { modules: { ".": { inputs: [] } } },
      },
    },
    fetchedByRunId: "ssr_installux000001",
    fetchedAt: "2026-07-29T00:00:00.000Z",
  };
  await store.putSourceSnapshot(snapshot);
  await store.putSourceSnapshot({
    ...snapshot,
    id: "snap_installux000002",
    repositoryManifest: {
      status: "invalid",
      reason: "invalid_document",
      digest: `sha256:${"d".repeat(64)}`,
      diagnostic: "contains unsupported field providerCredentials",
    },
    fetchedByRunId: "ssr_installux000002",
    fetchedAt: "2026-07-29T00:01:00.000Z",
  });

  const listed = await app.request(
    `/internal/v1/sources/${source.id}/snapshots`,
    { headers: { authorization: "Bearer scoped-token" } },
  );
  expect(listed.status).toBe(200);
  const body = await listed.json();
  expect(body.snapshots[0].repositoryManifest).toEqual({
    status: "present",
    digest,
  });
  expect(body.snapshots[1].repositoryManifest).toEqual({
    status: "invalid",
    reason: "invalid_document",
    digest: `sha256:${"d".repeat(64)}`,
  });
  expect(JSON.stringify(body)).not.toContain('"document"');
  expect(JSON.stringify(body)).not.toContain('"diagnostic"');

});

test("source compatibility rejects absolute backslash paths before creating a Run", async () => {
  const reads: unknown[] = [];
  const { app, store } = await makeAppWithStore({
    readCapsuleSourceFiles: (_snapshot, options) => {
      reads.push(options);
      return Promise.resolve([{ path: "main.tf", text: 'output "value" { value = "ok" }' }]);
    },
  });
  const created = await app.request("/internal/v1/sources", {
    method: "POST", headers: HEADERS,
    body: JSON.stringify({ workspaceId: "ws_001", name: "r", url: "https://github.com/acme/repo.git" }),
  });
  expect(created.status).toBe(201);
  const { source } = await created.json();
  const snapshot: SourceSnapshot = {
    id: "snap_route0000000001", origin: "git", workspaceId: "ws_001", sourceId: source.id,
    url: source.url, ref: source.defaultRef, resolvedCommit: "a".repeat(40), path: ".",
    archiveRef: "workspaces/ws_001/sources/" + source.id + "/snapshots/snap_route0000000001/source.tar.zst",
    archiveDigest: "sha256:" + "b".repeat(64), archiveSizeBytes: 42,
    fetchedByRunId: "ssr_route0000000001", fetchedAt: "2026-06-06T00:00:00.000Z",
  };
  await store.putSourceSnapshot(snapshot);
  const endpoint = "/internal/v1/sources/" + source.id + "/compatibility-check";
  for (const modulePath of ["\\etc", "\\\\server\\share", "\\", ".\\C:\\etc",
    ".\\C:\\", ".\\.\\C:\\etc", ".\\.\\..", "dir/../C:/etc", "dir\\..\\C:\\etc"]) {
    const response = await app.request(endpoint, {
      method: "POST", headers: HEADERS,
      body: JSON.stringify({ sourceSnapshotId: snapshot.id, modulePath }),
    });
    expect(response.status, modulePath).toBe(400);
    expect(reads, modulePath).toEqual([]);
    expect(await store.listRunsByWorkspace("ws_001"), modulePath).toEqual([]);
  }
  const relative = await app.request(endpoint, {
    method: "POST", headers: HEADERS,
    body: JSON.stringify({ sourceSnapshotId: snapshot.id, modulePath: "./\\deploy\\app" }),
  });
  expect(relative.status).toBe(201);
  expect(reads).toEqual([{ modulePath: "deploy/app", runId: expect.stringMatching(/^ccr_/) }]);
});

test("source compatibility-check creates and reads a Capsule report", async () => {
  const { app, store } = await makeAppWithStore();
  const created = await app.request("/internal/v1/sources", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      workspaceId: "ws_001",
      name: "r",
      url: "https://github.com/acme/repo.git",
    }),
  });
  expect(created.status).toBe(201);
  const { source } = await created.json();
  const snapshot: SourceSnapshot = {
    id: "snap_route0000000001",
    origin: "git",
    sourceId: source.id,
    url: source.url,
    ref: source.defaultRef,
    resolvedCommit: "abc123",
    path: source.defaultPath,
    archiveRef: `workspaces/ws_001/sources/${source.id}/snapshots/snap_route0000000001/source.tar.zst`,
    archiveDigest: "sha256:sourcearchive",
    archiveSizeBytes: 42,
    fetchedByRunId: "ssr_route0000000001",
    fetchedAt: "2026-06-06T00:00:00.000Z",
  };
  await store.putSourceSnapshot(snapshot);

  const checked = await app.request(
    `/internal/v1/sources/${source.id}/compatibility-check`,
    {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ sourceSnapshotId: snapshot.id }),
    },
  );
  expect(checked.status).toBe(201);
  const checkedBody = await checked.json();
  expect(checkedBody.report).toMatchObject({
    sourceId: source.id,
    sourceSnapshotId: snapshot.id,
    level: "needs_patch",
    providerPackages: [],
    rootProviderRequirements: [],
    resources: [],
    dataSources: [],
    provisioners: [],
  });
  expect(checkedBody.report).not.toHaveProperty("normalizedObjectKey");
  expect(checkedBody.report).not.toHaveProperty("normalizedDigest");
  const compatibilityRunId = checkedBody.run.id;
  expect(compatibilityRunId).toMatch(/^ccr_/);
  expect(checkedBody.run).toMatchObject({
    id: compatibilityRunId,
    workspaceId: "ws_001",
    sourceId: source.id,
    type: "compatibility_check",
    status: "succeeded",
    sourceSnapshotId: snapshot.id,
    compatibilityReportId: checkedBody.report.id,
  });
  expect(checkedBody.report.findings).toEqual([
    expect.objectContaining({
      severity: "warning",
      code: "capsule_source_files_unavailable",
    }),
  ]);
  expect(checkedBody.report.compatibility).toBeUndefined();
  expect(checkedBody.report.normalizedArtifactKey).toBeUndefined();

  const got = await app.request(
    `/internal/v1/compatibility-reports/${checkedBody.report.id}`,
    { headers: { authorization: "Bearer scoped-token" } },
  );
  expect(got.status).toBe(200);
  expect((await got.json()).report.id).toBe(checkedBody.report.id);

  const run = await app.request(`/internal/v1/runs/${compatibilityRunId}`, {
    headers: { authorization: "Bearer scoped-token" },
  });
  expect(run.status).toBe(200);
  const runBody = await run.json();
  expect(runBody.run).toMatchObject({
    id: compatibilityRunId,
    type: "compatibility_check",
    compatibilityReportId: checkedBody.report.id,
  });

  const logs = await app.request(
    `/internal/v1/runs/${compatibilityRunId}/logs`,
    {
      headers: { authorization: "Bearer scoped-token" },
    },
  );
  expect(logs.status).toBe(200);
  expect(await logs.json()).toEqual({ diagnostics: [], auditEvents: [], credentialMints: [] });

  const events = await app.request(
    `/internal/v1/runs/${compatibilityRunId}/events`,
    {
      headers: { authorization: "Bearer scoped-token" },
    },
  );
  expect(events.status).toBe(200);
  expect(await events.json()).toEqual({ auditEvents: [] });

  const approve = await app.request(
    `/internal/v1/runs/${compatibilityRunId}/approve`,
    {
      method: "POST",
      headers: { authorization: "Bearer scoped-token" },
    },
  );
  expect(approve.status).toBe(409);
  expect((await approve.json()).error.code).toBe("failed_precondition");

  const cancel = await app.request(
    `/internal/v1/runs/${compatibilityRunId}/cancel`,
    {
      method: "POST",
      headers: { authorization: "Bearer scoped-token" },
    },
  );
  expect(cancel.status).toBe(409);
  expect((await cancel.json()).error.code).toBe("failed_precondition");
});

test("source compatibility-check keeps its pre-auth authority across drain and resume", async () => {
  const store = new SourceRouteManagementRaceStore();
  const authStarted = deferred<void>();
  const releaseAuth = deferred<void>();
  let pauseAuth = false;
  let sourceFileReads = 0;
  const authorizeDeployControlBearer: NonNullable<
    DeployControlInternalRouteDependencies["authorizeDeployControlBearer"]
  > = async ({ token }) => {
    if (pauseAuth) {
      pauseAuth = false;
      authStarted.resolve();
      await releaseAuth.promise;
    }
    return token === "scoped-token"
      ? {
          actor: "acct_1",
          workspaceIds: ["ws_001"],
          operations: "*",
          runnerProfileIds: "*",
        }
      : undefined;
  };
  const { app } = await makeAppWithStore({
    store,
    authorizeDeployControlBearer,
    readCapsuleSourceFiles: async () => {
      sourceFileReads += 1;
      return [];
    },
  });
  const created = await app.request("/internal/v1/sources", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      workspaceId: "ws_001",
      name: "auth-race",
      url: "https://github.com/acme/auth-race.git",
    }),
  });
  expect(created.status).toBe(201);
  const { source } = await created.json();
  const snapshot: SourceSnapshot = {
    id: "snap_auth_race0001",
    origin: "git",
    sourceId: source.id,
    url: source.url,
    ref: source.defaultRef,
    resolvedCommit: "abc123",
    path: source.defaultPath,
    archiveRef: `workspaces/ws_001/sources/${source.id}/snapshots/snap_auth_race0001/source.tar.zst`,
    archiveDigest: "sha256:sourcearchive",
    archiveSizeBytes: 42,
    fetchedByRunId: "ssr_auth_race0001",
    fetchedAt: "2026-06-06T00:00:00.000Z",
  };
  await store.putSourceSnapshot(snapshot);

  store.workspaceManagementReads = 0;
  pauseAuth = true;
  const checking = app.request(
    `/internal/v1/sources/${source.id}/compatibility-check`,
    {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({ sourceSnapshotId: snapshot.id }),
    },
  );
  await authStarted.promise;
  expect(store.workspaceManagementReads).toBeGreaterThan(0);
  store.setManagement({
    workspaceId: source.workspaceId,
    managementState: "draining",
    managementEpoch: 2,
  });
  store.setManagement({
    workspaceId: source.workspaceId,
    managementState: "active",
    managementEpoch: 3,
  });
  releaseAuth.resolve();

  const raced = await checking;
  expect(raced.status).toBe(409);
  const racedBody = await raced.json();
  expect(racedBody.error).toMatchObject({
    code: "failed_precondition",
    details: { reason: "workspace_management_admission_conflict" },
  });
  expect(store.observedAdmissionAuthorities).toEqual([
    {
      workspaceId: source.workspaceId,
      managementState: "active",
      managementEpoch: 1,
    },
  ]);
  expect(sourceFileReads).toBe(0);
  expect(
    (await store.listRunsByWorkspace(source.workspaceId)).filter(
      (run) => run.type === "compatibility_check",
    ),
  ).toEqual([]);
  expect(
    await store.getLatestCapsuleCompatibilityReportForSourceSnapshot(
      snapshot.id,
      { sourceId: source.id },
    ),
  ).toBeUndefined();

  store.setManagement({
    workspaceId: source.workspaceId,
    managementState: "draining",
    managementEpoch: 4,
  });
  const unauthorized = await app.request(
    `/internal/v1/sources/${source.id}/compatibility-check`,
    {
      method: "POST",
      headers: {
        authorization: "Bearer invalid-token",
        "content-type": "application/json",
      },
      body: JSON.stringify({ sourceSnapshotId: snapshot.id }),
    },
  );
  expect(unauthorized.status).toBe(401);
  expect((await unauthorized.json()).error.code).toBe("unauthenticated");
});

test("GET /internal/v1/compatibility-reports resolves owner from sourceSnapshot and enforces workspace scope", async () => {
  const { app, store } = await makeAppWithStore();
  await store.putSource({
    id: "src_denied00000001",
    workspaceId: "ws_002",
    name: "denied",
    url: "https://github.com/acme/denied.git",
    defaultRef: "main",
    defaultPath: ".",
    status: "active",
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
    hookSecretHash: "sha256:hook",
    autoSync: false,
  });
  const snapshot: SourceSnapshot = {
    id: "snap_denied00000001",
    origin: "git",
    sourceId: "src_denied00000001",
    url: "https://github.com/acme/denied.git",
    ref: "main",
    resolvedCommit: "abc123",
    path: ".",
    archiveRef:
      "workspaces/ws_002/sources/src_denied00000001/snapshots/snap_denied00000001/source.tar.zst",
    archiveDigest: "sha256:sourcearchive",
    archiveSizeBytes: 42,
    fetchedByRunId: "ssr_denied00000001",
    fetchedAt: "2026-06-06T00:00:00.000Z",
  };
  await store.putSourceSnapshot(snapshot);
  const report: CapsuleCompatibilityReport = {
    id: "caprep_denied00000001",
    sourceId: "src_denied00000001",
    sourceSnapshotId: snapshot.id,
    level: "ready",
    findings: [],
    providerPackages: [],
    rootProviderRequirements: [],
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-06T00:00:00.000Z",
  };
  await store.putCapsuleCompatibilityReport(report);

  const got = await app.request(
    `/internal/v1/compatibility-reports/${report.id}`,
    {
      headers: { authorization: "Bearer scoped-token" },
    },
  );
  expect(got.status).toBe(403);
});

test("source compatibility-check analyzes expanded OpenTofu files at modulePath when available", async () => {
  const sourceFileReadOptions: unknown[] = [];
  const { app, store } = await makeAppWithStore({
    readCapsuleSourceFiles: (_snapshot, options) => {
      sourceFileReadOptions.push(options);
      return Promise.resolve([
        {
          path: "main.tf",
          text: `
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

resource "aws_s3_bucket" "attachments" {
  bucket = "attachments"
}

output "attachments_bucket" {
  value = aws_s3_bucket.attachments.bucket
}
`,
        },
      ]);
    },
  });
  const created = await app.request("/internal/v1/sources", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      workspaceId: "ws_001",
      name: "r",
      url: "https://github.com/acme/repo.git",
    }),
  });
  expect(created.status).toBe(201);
  const { source } = await created.json();
  const snapshot: SourceSnapshot = {
    id: "snap_route0000000001",
    origin: "git",
    sourceId: source.id,
    url: source.url,
    ref: source.defaultRef,
    resolvedCommit: "abc123",
    path: source.defaultPath,
    archiveRef: `workspaces/ws_001/sources/${source.id}/snapshots/snap_route0000000001/source.tar.zst`,
    archiveDigest: "sha256:sourcearchive",
    archiveSizeBytes: 42,
    fetchedByRunId: "ssr_route0000000001",
    fetchedAt: "2026-06-06T00:00:00.000Z",
  };
  await store.putSourceSnapshot(snapshot);

  const checked = await app.request(
    `/internal/v1/sources/${source.id}/compatibility-check`,
    {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        sourceSnapshotId: snapshot.id,
        modulePath: "deploy/opentofu",
      }),
    },
  );
  expect(checked.status).toBe(201);
  expect(sourceFileReadOptions).toEqual([
    {
      modulePath: "deploy/opentofu",
      runId: "ccr_route0000000002",
    },
  ]);
  const checkedBody = await checked.json();
  expect(checkedBody.report).toMatchObject({
    level: "ready",
    findings: [],
    providerPackages: [{
      source: "registry.opentofu.org/hashicorp/aws",
      allowed: true,
    }],
    rootProviderRequirements: [{
      source: "registry.opentofu.org/hashicorp/aws",
      moduleLocalName: "aws",
    }],
    resources: [{ type: "aws_s3_bucket", count: 1, allowed: true }],
  });

  sourceFileReadOptions.length = 0;
  const rootChecked = await app.request(
    `/internal/v1/sources/${source.id}/compatibility-check`,
    {
      method: "POST",
      headers: HEADERS,
      body: JSON.stringify({
        sourceSnapshotId: snapshot.id,
        modulePath: ".",
      }),
    },
  );
  expect(rootChecked.status).toBe(201);
  expect(sourceFileReadOptions).toEqual([
    {
      runId: "ccr_route0000000004",
    },
  ]);
});

test("PATCH /internal/v1/sources updates fields", async () => {
  const app = await makeApp();
  const created = await app.request("/internal/v1/sources", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      workspaceId: "ws_001",
      name: "r",
      url: "https://github.com/acme/repo.git",
    }),
  });
  const { source } = await created.json();
  const patched = await app.request(`/internal/v1/sources/${source.id}`, {
    method: "PATCH",
    headers: HEADERS,
    body: JSON.stringify({ status: "disabled", defaultRef: "release" }),
  });
  expect(patched.status).toBe(200);
  const body = await patched.json();
  expect(body.source.status).toBe("disabled");
  expect(body.source.defaultRef).toBe("release");
});

test("PATCH /internal/v1/sources persists autoSync changes and rejects unknown fields", async () => {
  const { app, store } = await makeAppWithStore();
  const created = await app.request("/internal/v1/sources", {
    method: "POST",
    headers: HEADERS,
    body: JSON.stringify({
      workspaceId: "ws_001",
      name: "r",
      url: "https://github.com/acme/repo.git",
    }),
  });
  expect(created.status).toBe(201);
  const { source } = await created.json();
  expect(source.autoSync).toBe(false);
  for (const autoSync of [true, false]) {
    const patched = await app.request(`/internal/v1/sources/${source.id}`, {
      method: "PATCH",
      headers: HEADERS,
      body: JSON.stringify({ autoSync }),
    });
    expect(patched.status).toBe(200);
    expect((await patched.json()).source.autoSync).toBe(autoSync);
    expect((await store.getSource(source.id))?.autoSync).toBe(autoSync);
  }
  const rejected = await app.request(`/internal/v1/sources/${source.id}`, {
    method: "PATCH",
    headers: HEADERS,
    body: JSON.stringify({ autoSync: true, sneaky: 1 }),
  });
  expect(rejected.status).toBe(400);
  expect((await rejected.json()).error.message).toBe("unknown_field: sneaky");
  expect((await store.getSource(source.id))?.autoSync).toBe(false);
});

test("source id with an unsupported shape is rejected (400)", async () => {
  const app = await makeApp();
  const response = await app.request(
    "/internal/v1/sources/not-a-source/snapshots",
    {
      headers: { authorization: "Bearer scoped-token" },
    },
  );
  expect(response.status).toBe(400);
});

test("GET /internal/v1/sources requires workspaceId (400)", async () => {
  const app = await makeApp();
  const response = await app.request("/internal/v1/sources", {
    headers: { authorization: "Bearer scoped-token" },
  });
  expect(response.status).toBe(400);
});
