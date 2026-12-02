import { expect, test } from "bun:test";

import type { ControlPlaneOperations } from "../../../../accounts/service/src/control-operations.ts";
import { userActionFor } from "../../../../accounts/service/src/control/install-attempt-facts.ts";
import { handleAuthenticatedControlRoute } from "../../../../accounts/service/src/control-routes.ts";
import { InMemoryAccountsStore } from "../../../../accounts/service/src/store.ts";
import { defaultCapsuleInstallConfig } from "../../../../core/domains/capsules/default_install_config.ts";
import { OpenTofuControllerError } from "../../../../core/domains/deploy-control/errors.ts";
import { InterfaceServiceError } from "../../../../core/domains/interfaces/service.ts";
import {
  InMemoryOpenTofuControlStore,
  type WorkspaceManagementAuthority,
} from "../../../../core/domains/deploy-control/store.ts";
import { WorkspacesService } from "../../../../core/domains/workspaces/mod.ts";
import { stableJsonDigest } from "../../../../core/adapters/source/digest.ts";
import { GIT_INSTALL_PLAN_RECONCILE_LEASE_MS, InMemoryGitInstallPlanStore } from "../../../../core/domains/install-plans/store.ts";
import type { CapsuleCompatibilityReport } from "../../../../contract/capsules.ts";
import type {
  ProviderBindingSet,
  ProviderConnection,
} from "../../../../contract/connections.ts";
import type { Run } from "../../../../contract/runs.ts";
import type {
  RepositoryModuleRootProviderRequirement,
  Source,
  SourceSnapshot,
  SourceSyncRun,
} from "../../../../contract/sources.ts";
import type {
  Capsule,
  InstallConfig,
} from "../../../../contract/install-configs.ts";
import type { GitInstallPlanProviderBindingRequest } from "../../../../contract/install-plans.ts";
import type { CapsuleRequiredInterface, Interface } from "../../../../contract/interfaces.ts";

const ADMIN_SUBJECT = "tsub_admin";
const VIEWER_SUBJECT = "tsub_viewer";

const WORKSPACE = {
  id: "ws_install",
  handle: "install",
  displayName: "Install",
  type: "personal" as const,
  ownerUserId: "tsub_installer",
  createdAt: "2026-08-21T00:00:00.000Z",
  updatedAt: "2026-08-21T00:00:00.000Z",
};

test("Accounts Git install plan explicitly reconciles to one reviewable canonical Run", async () => {
  const fixture = installFixture();
  const first = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({ providerBindings: [] }),
    { "idempotency-key": "install-exactly-once" },
  );
  expect(first.status).toBe(201);
  const created = await first.json();
  expect(created).toMatchObject({
    installPlan: { phase: "syncing_source", generation: 0 },
    nextAction: "reconcile",
    links: { reconcile: expect.stringContaining("/reconcile") },
  });
  const planId = created.installPlan.id as string;
  const expectedSourceId = sourceIdForPlanId(planId);
  expect(JSON.stringify(created)).not.toContain("install-exactly-once");
  expect((await fixture.planStore.get(planId))?.idempotencyKeyHash).not.toBe(
    "install-exactly-once",
  );

  const replay = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({ providerBindings: [] }),
    { "idempotency-key": "install-exactly-once" },
  );
  expect(replay.status).toBe(200);
  expect((await replay.json()).installPlan.id).toBe(planId);
  expect((await fixture.planStore.get(planId))?.options).toEqual({
    providerBindings: [],
  });

  const conflict = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({ capsuleName: "different" }),
    { "idempotency-key": "install-exactly-once" },
  );
  expect(conflict.status).toBe(409);

  let response = await fixture.reconcile(planId); // create owned Source
  expect((await response.clone().json()).installPlan.sourceId).toBe(expectedSourceId);
  response = await fixture.reconcile(planId); // create pending Source sync
  const pending = await response.json();
  const storedForSync = await fixture.planStore.get(planId);
  expect(storedForSync).toBeDefined();
  const syncIds = await sourceSyncIds(storedForSync!);
  expect(pending.installPlan).toMatchObject({
    phase: "syncing_source",
    sourceSyncRunId: syncIds.runId,
  });

  const mutationsBeforeGet = fixture.mutationCount();
  const generationBeforeGet = pending.installPlan.generation;
  const readOnly = await fixture.request(`/api/v1/install-plans/${planId}`);
  expect(readOnly.status).toBe(200);
  expect((await readOnly.json()).installPlan.generation).toBe(
    generationBeforeGet,
  );
  expect(fixture.mutationCount()).toBe(mutationsBeforeGet);

  fixture.succeedSourceSync();
  for (let step = 0; step < 5; step += 1) {
    response = await fixture.reconcile(planId);
  }
  const reviewable = await response.json();
  expect(reviewable).toMatchObject({
    installPlan: {
      phase: "reviewable",
      sourceId: expectedSourceId,
      sourceSyncRunId: syncIds.runId,
      sourceSnapshotId: syncIds.snapshotId,
      installConfigId: expect.stringMatching(/^icfg_[0-9a-f]{16}$/u),
      capsuleId: expect.stringMatching(/^cap_[A-Za-z0-9]{16}$/u),
      planRunId: expect.stringMatching(/^plan_[A-Za-z0-9]{16}$/u),
    },
    nextAction: "review_run",
    links: {
      self: `/api/v1/install-plans/${planId}`,
      run: expect.stringMatching(/^\/api\/v1\/runs\/plan_/u),
    },
  });
  expect(reviewable.installPlan.installModulePath).toBe(".");
  expect(reviewable.links.reconcile).toBeUndefined();
  expect(reviewable.links.apply).toBeUndefined();
  expect(fixture.counts).toEqual({ source: 1, sync: 1, capsule: 1, plan: 1 });
  expect(fixture.sources[0]).toMatchObject({
    id: expectedSourceId,
    ownerCapsuleId: deterministicCapsuleIdForPlan(planId),
    autoSync: true,
  });
  expect(fixture.sourcePatches).toEqual([{ id: expectedSourceId, autoSync: true }]);
  expect(fixture.sourceInventoryReads).toBe(0);
  expect(fixture.runInventoryReads).toBe(0);
  expect(fixture.approvalCalls).toBe(0);
  expect(fixture.applyCalls).toBe(0);

  const denied = await fixture.request(
    `/api/v1/install-plans/${planId}`,
    "GET",
    undefined,
    {},
    "tsub_foreign",
  );
  expect(denied.status).toBe(403);
});

test("reviewed preflight creates exact initial authority atomically and only returns a review Run", async () => {
  const fixture = installFixture();
  const preflight = fixture.seedPreflight({
    variableDeclarations: [
      {
        name: "region",
        type: "string",
        sensitive: false,
        hasDefault: false,
      },
    ],
  });
  const body = {
    ...createBody({ modulePath: ".", providerBindings: [] }),
    preflight,
    variables: { region: "top-secret-reviewed-value" },
    initialConfiguration: {
      runnerProfileId: "opentofu-default",
      outputAllowlist: {
        endpoint: { from: "endpoint", type: "url", required: true },
      },
    },
  };
  const first = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    body,
    { "idempotency-key": "reviewed-preflight-atomic" },
  );
  expect(first.status).toBe(201);
  const firstPayload = await first.clone().json();
  expect(firstPayload.installPlan).toMatchObject({
    phase: "creating_capsule",
    sourceId: preflight.sourceId,
    sourceSnapshotId: preflight.sourceSnapshotId,
    compatibilityCheckRunId: preflight.compatibilityCheckRunId,
    compatibilityReportId: preflight.compatibilityReportId,
  });
  expect(firstPayload.installPlan.preflightInstallConfigDigest).toBeUndefined();
  expect(JSON.stringify(firstPayload)).not.toContain("top-secret-reviewed-value");
  const planId = firstPayload.installPlan.id as string;
  expect(
    (await fixture.planStore.get(planId))?.preflightInstallConfigDigest,
  ).toMatch(/^sha256:[0-9a-f]{64}$/u);
  // The public request digest covers variable names, never their values.
  expect(firstPayload.installPlan.requestDigest).toBe(
    await stableJsonDigest({
      source: { name: "example", url: "https://github.com/takos/example", ref: "main", path: "." },
      capsule: { name: "example", environment: "production" },
      options: { modulePath: ".", providerBindings: [] },
      preflight,
      initialConfiguration: body.initialConfiguration,
      variableNames: ["region"],
    }),
  );

  const createdAuthority = await fixture.reconcile(planId);
  expect(createdAuthority.status).toBe(200);
  const planning = await createdAuthority.clone().json();
  expect(planning.installPlan.phase).toBe("planning");
  expect(JSON.stringify(await fixture.planStore.get(planId))).not.toContain(
    "top-secret-reviewed-value",
  );
  expect(fixture.counts).toEqual({ source: 0, sync: 0, capsule: 1, plan: 0 });
  expect(fixture.compatibilityMutationCount).toBe(0);
  expect(fixture.installConfigMutationCount).toBe(1);
  const config = fixture.getInstallConfig(planning.installPlan.installConfigId);
  expect(config).toMatchObject({
    workspaceId: WORKSPACE.id,
    modulePath: ".",
    variableMapping: { region: "top-secret-reviewed-value" },
    runnerId: "opentofu-default",
    outputAllowlist: {
      endpoint: { from: "endpoint", type: "url", required: true },
    },
    internal: {
      genericOpenTofuSourceSnapshotId: preflight.sourceSnapshotId,
    },
  });

  const reviewable = await fixture.reconcile(planId);
  const reviewPayload = await reviewable.clone().json();
  expect(reviewPayload.installPlan).toMatchObject({
    phase: "reviewable",
    planRunId: expect.stringMatching(/^plan_[A-Za-z0-9]{16}$/u),
  });
  expect(reviewPayload.nextAction).toBe("review_run");
  expect(fixture.counts).toEqual({ source: 0, sync: 0, capsule: 1, plan: 1 });
  expect(JSON.stringify(reviewPayload)).not.toContain("top-secret-reviewed-value");

  const replay = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    body,
    { "idempotency-key": "reviewed-preflight-atomic" },
  );
  expect(replay.status).toBe(200);
  expect((await replay.json()).installPlan.id).toBe(planId);
  expect(fixture.counts).toEqual({ source: 0, sync: 0, capsule: 1, plan: 1 });
});

test("reviewed preflight fails closed when its pinned host authority changes before atomic creation", async () => {
  const fixture = installFixture();
  const preflight = fixture.seedPreflight({
    variableDeclarations: [
      {
        name: "region",
        type: "string",
        sensitive: false,
        hasDefault: false,
      },
    ],
  });
  const body = {
    ...createBody({ modulePath: ".", providerBindings: [] }),
    preflight,
    variables: { region: "ap-northeast-1" },
  };
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    body,
    { "idempotency-key": "reviewed-preflight-drift" },
  );
  expect(created.status).toBe(201);
  const planId = (await created.json()).installPlan.id as string;

  fixture.replaceInstallConfig("cfg-default-opentofu-capsule", {
    variableMapping: { operatorChanged: true },
  });
  const reconciled = await fixture.reconcile(planId);
  expect(reconciled.status).toBe(200);
  expect((await reconciled.json()).installPlan).toMatchObject({
    phase: "failed",
    diagnostic: {
      code: "install_preflight_config_identity_changed",
    },
  });
  expect(fixture.counts).toEqual({ source: 0, sync: 0, capsule: 0, plan: 0 });
  expect(fixture.installConfigMutationCount).toBe(0);
  // A terminal record never keeps reviewed values.
  expect((await fixture.planStore.get(planId))?.initialVariables).toBeUndefined();
  expect(JSON.stringify(await fixture.planStore.get(planId))).not.toContain(
    "ap-northeast-1",
  );

  const replay = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    body,
    { "idempotency-key": "reviewed-preflight-drift" },
  );
  expect(replay.status).toBe(200);
  expect((await replay.json()).installPlan).toMatchObject({
    id: planId,
    phase: "failed",
  });
  expect(fixture.counts.capsule).toBe(0);
});

test("legacy reviewed preflight claims an ownerless Source only with the installer's own connection (TASK-0118 P9.1-c)", async () => {
  const gitConnection = {
    ...providerConnection("source_git_https_token", "conn_preflightgit01"),
    kind: "source_git_https_token" as const,
  } as ProviderConnection;
  const fixture = installFixture({ providerConnections: [gitConnection] });
  const preflight = fixture.seedPreflight({ variableDeclarations: [], sourceAuthConnectionId: gitConnection.id });
  const body = {
    ...createBody({ modulePath: ".", providerBindings: [] }),
    source: { ...createBody().source, authConnectionId: gitConnection.id },
    preflight,
  };
  // The Source carries the Workspace owner's Git credential; an admin's
  // install (which the admin will own) may not claim it.
  const refused = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans", "POST", body,
    { "idempotency-key": "preflight-lent-connection" }, ADMIN_SUBJECT,
  );
  expect(refused.status).toBe(409);
  expect((await refused.json()).error.code).toBe("source_connection_not_installer_owned");
  // The connection's owner may.
  const accepted = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans", "POST", body,
    { "idempotency-key": "preflight-own-connection" },
  );
  expect(accepted.status).toBe(201);
});

test("a recorded ownerless Source is claimed at creation only with the installer's own connection (TASK-0118 P9.1-c)", async () => {
  for (const [subject, expected] of [[ADMIN_SUBJECT, "failed"], [WORKSPACE.ownerUserId, "planning"]] as const) {
    const gitConnection = {
      ...providerConnection("source_git_https_token", "conn_recordedgit01"),
      kind: "source_git_https_token" as const,
    } as ProviderConnection;
    const fixture = installFixture({ providerConnections: [gitConnection] });
    const now = new Date().toISOString();
    // A prior coordinator recorded this ownerless Source, carrying the
    // Workspace owner's Git credential.
    fixture.sources.push({
      id: "src_recorded_legacy", workspaceId: WORKSPACE.id, name: "example",
      url: "https://github.com/takos/example", defaultRef: "main", defaultPath: ".",
      authConnectionId: gitConnection.id, status: "active", autoSync: false, createdAt: now, updatedAt: now,
    } as Source);
    const created = await fixture.request(
      "/api/v1/workspaces/ws_install/install-plans", "POST",
      { ...createBody({ modulePath: ".", providerBindings: [] }), source: { ...createBody().source, authConnectionId: gitConnection.id } },
      { "idempotency-key": `recorded-${subject}` }, subject,
    );
    expect(created.status).toBe(201);
    const planId = (await created.json()).installPlan.id as string;
    const stored = (await fixture.planStore.get(planId))!;
    expect((await fixture.planStore.transitionUnleased({
      id: planId, expectedGeneration: stored.generation, expectedPhase: stored.phase,
      plan: { ...stored, generation: stored.generation + 1, sourceId: "src_recorded_legacy" }, at: now,
    })).status).toBe("updated");
    let plan = (await (await fixture.request(`/api/v1/install-plans/${planId}/reconcile`, "POST", undefined, {}, subject)).json()).installPlan;
    for (let step = 0; step < 8 && plan.phase !== "planning" && plan.phase !== "failed"; step += 1) {
      if (plan.sourceSyncRunId) fixture.succeedSourceSync();
      plan = (await (await fixture.request(`/api/v1/install-plans/${planId}/reconcile`, "POST", undefined, {}, subject)).json()).installPlan;
    }
    expect(plan.phase, subject).toBe(expected);
    if (expected === "failed") {
      expect(plan.diagnostic.code).toBe("source_connection_not_installer_owned");
      expect(fixture.counts.capsule).toBe(0);
    }
  }
});

test("legacy reviewed preflight refuses a Source owned by another app before storing a plan", async () => {
  const fixture = installFixture();
  const preflight = fixture.seedPreflight({
    variableDeclarations: [],
    sourceOwnerCapsuleId: "cap_some_other_app",
  });
  const response = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    { ...createBody({ modulePath: ".", providerBindings: [] }), preflight },
    { "idempotency-key": "preflight-owned-source" },
  );
  expect(response.status).toBe(409);
  expect((await response.json()).error.code).toBe("source_owned_by_another_app");
  expect(
    await fixture.planStore.listOpenAttempts({
      workspaceId: WORKSPACE.id,
      actorSubject: WORKSPACE.ownerUserId,
    }),
  ).toEqual([]);
  expect(fixture.counts.capsule).toBe(0);
});

test("Git install POST rejects preparation captured before drain and resume", async () => {
  const fixture = installFixture({ pausePreparation: true });
  const preflight = fixture.seedPreflight({
    variableDeclarations: [
      {
        name: "region",
        type: "string",
        sensitive: false,
        hasDefault: false,
      },
    ],
  });
  const body = {
    ...createBody({ modulePath: ".", providerBindings: [] }),
    preflight,
    variables: { region: "ap-northeast-1" },
  };

  const pending = fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    body,
    { "idempotency-key": "install-stale-management-epoch" },
  );
  await fixture.preparationStarted;
  await fixture.drainAndResume();
  fixture.releasePreparation();

  const response = await pending;
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({
    error: {
      code: "failed_precondition",
      details: { reason: "workspace_management_admission_conflict" },
    },
  });
  expect(
    await fixture.planStore.getByScope({
      workspaceId: WORKSPACE.id,
      actorSubject: WORKSPACE.ownerUserId,
      idempotencyKeyHash: await stableJsonDigest(
        "install-stale-management-epoch",
      ),
    }),
  ).toBeUndefined();
});

test("Git install POST replays an exact idempotency key while draining", async () => {
  const fixture = installFixture();
  const body = createBody({ providerBindings: [] });
  const first = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    body,
    { "idempotency-key": "install-draining-replay" },
  );
  expect(first.status).toBe(201);
  const planId = (await first.json()).installPlan.id as string;

  await fixture.beginDrain();
  const replay = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    body,
    { "idempotency-key": "install-draining-replay" },
  );
  expect(replay.status).toBe(200);
  expect((await replay.json()).installPlan.id).toBe(planId);
});

test("Git install reconciliation uses the original private management authority", async () => {
  const fixture = installFixture();
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({ providerBindings: [] }),
    { "idempotency-key": "install-persisted-management-authority" },
  );
  expect(created.status).toBe(201);
  const payload = await created.json();
  const planId = payload.installPlan.id as string;
  expect(JSON.stringify(payload)).not.toContain("workspaceManagementAuthority");
  expect((await fixture.planStore.get(planId))?.workspaceManagementAuthority).toEqual({
    workspaceId: WORKSPACE.id,
    managementState: "active",
    managementEpoch: 1,
  });

  await fixture.drainAndResume();
  const rejected = await fixture.reconcile(planId);
  expect(rejected.status).toBe(409);
  expect(await rejected.json()).toMatchObject({
    error: {
      code: "failed_precondition",
      details: { reason: "workspace_management_admission_conflict" },
    },
  });
  expect((await fixture.planStore.get(planId))?.generation).toBe(0);
  expect(fixture.counts).toEqual({ source: 0, sync: 0, capsule: 0, plan: 0 });
});

test("Git install Source sync forwarding rejects a post-claim management epoch race", async () => {
  const fixture = installFixture({
    raceAfterClaimBeforeSourceSync: true,
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({ providerBindings: [] }),
    { "idempotency-key": "install-post-claim-source-sync-race" },
  );
  expect(created.status).toBe(201);
  const planId = (await created.json()).installPlan.id as string;

  const source = await fixture.reconcile(planId);
  expect(source.status).toBe(200);
  const raced = await fixture.reconcile(planId);
  expect(raced.status).toBe(202);
  expect(await raced.json()).toMatchObject({
    installPlan: {
      phase: "syncing_source",
      generation: 2,
      diagnostic: { code: "install_plan_reconcile_retryable" },
    },
  });
  expect(fixture.counts).toEqual({ source: 1, sync: 0, capsule: 0, plan: 0 });
});

test("Git install plan rejects variable values and secret-shaped Git URLs", async () => {
  const fixture = installFixture();
  for (const rejected of [
    { ...createBody(), vars: { password: "do-not-store" } },
    { ...createBody(), variables: { region: "ap-northeast-1" } },
    { ...createBody(), options: { variables: { token: "not-accepted" } } },
    {
      ...createBody(),
      capsule: { ...createBody().capsule, projectId: "prj_not_supported" },
    },
    {
      ...createBody(),
      source: {
        ...createBody().source,
        authConnectionId: "raw-super-secret",
      },
    },
    {
      ...createBody(),
      options: {
        providerBindings: [
          {
            provider: "terraform.io/builtin/terraform",
            moduleLocalName: "terraform",
            connectionId: "conn_aaaaaaaa",
          },
        ],
      },
    },
    {
      ...createBody(),
      options: {
        providerBindings: [
          {
            provider: "registry.opentofu.org/hashicorp/aws",
            moduleLocalName: "aws",
            connectionId: "raw-super-secret",
          },
        ],
      },
    },
    {
      ...createBody(),
      options: {
        providerBindings: [
          {
            provider: "registry.opentofu.org/hashicorp/aws",
            moduleLocalName: "aws",
            connectionId: "conn_aaaaaaaa",
          },
          {
            provider: "registry.opentofu.org/hashicorp/aws",
            moduleLocalName: "aws",
            connectionId: "conn_aaaaaaaa",
          },
        ],
      },
    },
    {
      ...createBody(),
      options: {
        providerBindings: [
          {
            provider: "registry.opentofu.org/hashicorp/aws",
            moduleLocalName: "aws",
            alias: "legacy",
            connectionId: "conn_aaaaaaaa",
          },
        ],
      },
    },
    createBody({ sourceUrl: "https://github.com/takos/example?token=secret" }),
  ]) {
    const response = await fixture.request(
      "/api/v1/workspaces/ws_install/install-plans",
      "POST",
      rejected,
      { "idempotency-key": crypto.randomUUID() },
    );
    expect(response.status).toBe(400);
    const payload = JSON.stringify(await response.json());
    expect(payload).toContain("Variable values are not accepted");
    expect(payload).not.toContain("do-not-store");
    expect(payload).not.toContain("ap-northeast-1");
    expect(payload).not.toContain("not-accepted");
    expect(payload).not.toContain("raw-super-secret");
  }
  expect(await fixture.planStore.get("missing")).toBeUndefined();
});

test.each(["plan", "attempt"] as const)(
  "Git install replays an old relative Source spelling in %s mode",
  async (mode) => {
    const fixture = installFixture();
    const endpoint = "/api/v1/workspaces/ws_install/install-plans";
    const seed = await fixture.request(endpoint, "POST", {
      ...createBody({ sourcePath: "deploy/app" }),
      ...(mode === "attempt" ? { mode: "attempt" } : {}),
    }, { "idempotency-key": "canonical-seed" });
    expect(seed.status).toBe(201);
    const seedId = (await seed.json()).installPlan.id as string;
    const canonical = (await fixture.planStore.get(seedId))!;
    const input = {
      ...(mode === "attempt" ? { mode: "attempt" } : {}),
      source: canonical.source, capsule: canonical.capsule, options: canonical.options,
    };
    expect(canonical.requestDigest).toBe(await stableJsonDigest(mode === "attempt" ? ["git-install-attempt/v2", input] : input));
    const key = "historical-relative-spelling";
    const source = { ...canonical.source, path: "./deploy/app" };
    const historical = {
      ...canonical, id: "gip_ffeeddccbbaa9988", source,
      idempotencyKeyHash: await stableJsonDigest(key),
      requestDigest: await stableJsonDigest({ ...input, source }),
    };
    expect((await fixture.planStore.create(historical, canonical.workspaceManagementAuthority)).status).toBe("created");
    const before = await fixture.planStore.get(historical.id);
    await fixture.beginDrain();
    const body = {
      ...createBody({ sourcePath: ".\\.\\deploy\\app" }),
      ...(mode === "attempt" ? { mode: "attempt" } : {}),
    };
    const replay = await fixture.request(endpoint, "POST", body, { "idempotency-key": key });
    expect(replay.status).toBe(200);
    expect((await replay.json()).installPlan.id).toBe(historical.id);
    const changed = await fixture.request(endpoint, "POST", {
      ...body, source: { ...body.source, ref: "different" },
    }, { "idempotency-key": key });
    expect(changed.status).toBe(409);
    const unsafe = await fixture.request(endpoint, "POST", {
      ...body, source: { ...body.source, path: "\\etc" },
    }, { "idempotency-key": key });
    expect(unsafe.status).toBe(400);
    expect(await fixture.planStore.get(historical.id)).toEqual(before);
    expect(fixture.sources).toEqual([]);
    expect(fixture.syncRuns.size).toBe(0);
    expect(fixture.capsules).toEqual([]);
  },
);

test("Git install plan keeps Source subtree and exact module selection distinct", async () => {
  const rootProviderRequirements: readonly RepositoryModuleRootProviderRequirement[] = [
    {
      source: "registry.opentofu.org/hashicorp/aws",
      moduleLocalName: "aws",
    },
  ];
  const fixture = installFixture({
    repositoryModules: {
      status: "ready",
      scopePath: "infra",
      modules: [
        {
          path: "deploy/selected",
          providerPackages: [
            { source: "registry.opentofu.org/hashicorp/aws" },
          ],
          rootProviderRequirements,
        },
        { path: "deploy/other", providerPackages: [], rootProviderRequirements: [] },
      ],
    },
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({ sourcePath: "infra", modulePath: "deploy/selected" }),
    { "idempotency-key": "nested-module-selection" },
  );
  expect(created.status).toBe(201);
  const planId = (await created.json()).installPlan.id as string;
  expect((await fixture.planStore.get(planId))?.options).toEqual({
    modulePath: "deploy/selected",
  });

  await fixture.reconcile(planId); // Source
  await fixture.reconcile(planId); // Source sync
  fixture.succeedSourceSync();
  await fixture.reconcile(planId); // snapshot -> compiling
  await fixture.reconcile(planId); // materialized selected module config
  await fixture.reconcile(planId); // Capsule created
  await fixture.reconcile(planId); // Capsule -> planning
  const reviewable = await fixture.reconcile(planId); // canonical Plan Run
  expect((await reviewable.json()).installPlan).toMatchObject({
    phase: "reviewable",
    installModulePath: "deploy/selected",
  });
  const persisted = await fixture.planStore.get(planId);
  expect(persisted?.source.path).toBe("infra");
  expect(
    fixture.getInstallConfig(persisted?.installConfigId ?? "")?.modulePath,
  ).toBe("deploy/selected");
});

test("Git install plan requires an explicit module for multiple scanned roots", async () => {
  const fixture = installFixture({
    repositoryModules: {
      status: "ready",
      scopePath: "infra",
      modules: [
        {
          path: "deploy/selected",
          providerPackages: [],
          rootProviderRequirements: [],
        },
        {
          path: "deploy/other",
          providerPackages: [],
          rootProviderRequirements: [],
        },
      ],
    },
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({ sourcePath: "infra" }),
    { "idempotency-key": "nested-module-selection-required" },
  );
  expect(created.status).toBe(201);
  const planId = (await created.json()).installPlan.id as string;
  await fixture.reconcile(planId); // Source
  await fixture.reconcile(planId); // Source sync
  fixture.succeedSourceSync();
  await fixture.reconcile(planId); // snapshot -> compiling
  const failed = await fixture.reconcile(planId); // module resolution
  expect((await failed.json()).installPlan).toMatchObject({
    phase: "failed",
    diagnostic: {
      code: "repository_install_module_selection_required",
    },
  });
});

test("Git install plan rejects non-canonical and undiscovered module hints", async () => {
  const malformedFixture = installFixture({
    repositoryModules: {
      status: "ready",
      scopePath: ".",
      modules: [
        {
          path: "deploy/selected",
          providerPackages: [],
          rootProviderRequirements: [],
        },
      ],
    },
  });
  const malformed = await malformedFixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({ modulePath: "./deploy/selected" }),
    { "idempotency-key": "malformed-module-selection" },
  );
  expect(malformed.status).toBe(400);
  expect(malformedFixture.mutationCount()).toBe(0);

  const unknownFixture = installFixture({
    repositoryModules: {
      status: "ready",
      scopePath: ".",
      modules: [
        {
          path: "deploy/selected",
          providerPackages: [],
          rootProviderRequirements: [],
        },
      ],
    },
  });
  const unknown = await unknownFixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({ modulePath: "deploy/missing" }),
    { "idempotency-key": "unknown-module-selection" },
  );
  expect(unknown.status).toBe(201);
  const unknownPlanId = (await unknown.json()).installPlan.id as string;
  await unknownFixture.reconcile(unknownPlanId); // Source
  await unknownFixture.reconcile(unknownPlanId); // Source sync
  unknownFixture.succeedSourceSync();
  await unknownFixture.reconcile(unknownPlanId); // snapshot -> compiling
  const failed = await unknownFixture.reconcile(unknownPlanId);
  expect((await failed.json()).installPlan).toMatchObject({
    phase: "failed",
    diagnostic: { code: "repository_install_ux_module_missing" },
  });
});

test("Git install plan continues with a scanner-selected module when optional manifest is invalid", async () => {
  const fixture = installFixture({
    repositoryManifest: {
      status: "invalid",
      reason: "invalid_document",
      diagnostic: "never expose parser details",
    },
    repositoryModules: {
      status: "ready",
      scopePath: ".",
      modules: [{ path: ".", providerPackages: [], rootProviderRequirements: [] }],
    },
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "invalid-optional-manifest" },
  );
  expect(created.status).toBe(201);
  const planId = (await created.json()).installPlan.id as string;
  await fixture.reconcile(planId); // Source
  await fixture.reconcile(planId); // Source sync
  fixture.succeedSourceSync();
  for (let step = 0; step < 5; step += 1) {
    await fixture.reconcile(planId);
  }
  const reviewable = await fixture.planStore.get(planId);
  expect(reviewable?.phase).toBe("reviewable");
  expect(reviewable?.diagnostic).toBeUndefined();
  expect(reviewable?.installModulePath).toBe(".");
});

for (const scopePath of [".", "nested/app"]) {
  test(`unlisted module uses generic install without dropping private slots: ${scopePath}`, async () => {
    const fixture = installFixture({
      repositoryManifest: repositoryManifest(["other/module"]),
      repositoryModules: {
        status: "ready", scopePath,
        modules: [{ path: ".", providerPackages: [], rootProviderRequirements: [] }],
      },
      installConfigs: [{ ...defaultCapsuleInstallConfig(), privateRunFiles: [{ slot: "retained-slot" }] }],
    });
    const created = await fixture.request(
      "/api/v1/workspaces/ws_install/install-plans", "POST",
      createBody({ sourcePath: scopePath, modulePath: "." }),
      { "idempotency-key": `unlisted-${scopePath}` },
    );
    expect(created.status).toBe(201);
    const id = (await created.json()).installPlan.id as string;
    await fixture.reconcile(id);
    await fixture.reconcile(id);
    fixture.succeedSourceSync();
    for (let step = 0; step < 8; step += 1) await fixture.reconcile(id);
    const plan = await fixture.planStore.get(id);
    expect(plan?.phase).toBe("reviewable");
    const config = fixture.getInstallConfig(plan?.installConfigId!);
    expect(config?.privateRunFiles).toEqual([{ slot: "retained-slot" }]);
    expect(config?.internal?.genericOpenTofuSourceSnapshotId).toBe(plan?.sourceSnapshotId);
    expect(config?.internal?.genericOpenTofuVariableContractDigest).toMatch(/^sha256:[0-9a-f]{64}$/u);
    expect(fixture.compatibilityMutationCount).toBe(1);
    expect(fixture.counts.capsule).toBe(1);
    expect(fixture.counts.plan).toBe(1);
    expect(fixture.approvalCalls).toBe(0);
    expect(fixture.applyCalls).toBe(0);
  });
}

test("unlisted module keeps the ordinary attempt input and confirmation flow", async () => {
  const fixture = installFixture({ repositoryManifest: repositoryManifest(["other/module"]) });
  const id = await startAttempt(fixture, attemptBody({ modulePath: "." }), "unlisted-attempt");
  const paused = await reconcileUntilIdle(fixture, id);
  expect(paused.installPlan.phase).toBe("awaiting_input");
  expect(fixture.counts.capsule).toBe(0);
  const confirmed = await answer(fixture, id, {
    expectedGeneration: paused.installPlan.generation, continue: true,
  });
  expect(confirmed.ok).toBe(true);
  const reviewed = await reconcileUntilIdle(fixture, id);
  expect(reviewed.installPlan.phase).toBe("reviewable");
  const config = fixture.getInstallConfig(reviewed.installPlan.installConfigId);
  expect(config?.internal?.genericOpenTofuSourceSnapshotId).toBe(reviewed.installPlan.sourceSnapshotId);
  expect(fixture.counts.capsule).toBe(1);
  expect(fixture.counts.plan).toBe(1);
  expect(fixture.approvalCalls).toBe(0);
  expect(fixture.applyCalls).toBe(0);
});

test.each([
  { reason: "required_output_not_declared", publicCode: "required_output_not_declared" },
  { reason: "fixture_internal_runner_failure", publicCode: "plan_run_failed" },
])("failed install Plan exposes only the supported public diagnosis for $reason", async ({ reason, publicCode }) => {
  const fixture = installFixture({ planFailureCode: reason });
  const preflight = fixture.seedPreflight({ variableDeclarations: [] });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans", "POST",
    { ...createBody({ modulePath: ".", providerBindings: [] }), preflight },
    { "idempotency-key": "failed-plan-guidance" },
  );
  expect(created.status).toBe(201);
  const id = (await created.json()).installPlan.id as string;
  await fixture.reconcile(id);
  const response = await fixture.reconcile(id);
  expect(response.status).toBe(200);
  const failed = await response.json();
  expect(failed).toMatchObject({
    installPlan: {
      phase: "failed",
      planRunId: expect.stringMatching(/^plan_/u),
      diagnostic: { code: publicCode },
    },
    nextAction: "none",
    userAction: { kind: "retry", restart: true, code: publicCode },
  });
  if (publicCode === "required_output_not_declared") {
    expect(failed.installPlan.diagnostic.message).toContain("Choose a compatible version");
  }
  expect(failed.links.apply).toBeUndefined();
  expect(fixture.counts.plan).toBe(1);
  expect(fixture.approvalCalls).toBe(0);
  expect(fixture.applyCalls).toBe(0);
  expect(JSON.stringify(failed)).not.toContain("fixture_internal_runner_failure");
  const readback = await fixture.request(`/api/v1/install-plans/${id}`);
  expect((await readback.json()).installPlan.diagnostic).toEqual(
    failed.installPlan.diagnostic,
  );
  expect(fixture.counts.plan).toBe(1);
});

test("unlisted module preserves exact generic preflight authority", async () => {
  const fixture = installFixture({ repositoryManifest: repositoryManifest(["other/module"]) });
  const preflight = fixture.seedPreflight({ variableDeclarations: [] });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans", "POST",
    { ...createBody({ modulePath: ".", providerBindings: [] }), preflight },
    { "idempotency-key": "unlisted-preflight" },
  );
  expect(created.status).toBe(201);
  const id = (await created.json()).installPlan.id as string;
  const authority = await fixture.reconcile(id);
  const planning = (await authority.json()).installPlan;
  expect(planning.phase).toBe("planning");
  expect(fixture.getInstallConfig(planning.installConfigId)?.internal?.genericOpenTofuSourceSnapshotId)
    .toBe(preflight.sourceSnapshotId);
  const reviewed = await fixture.reconcile(id);
  expect((await reviewed.json()).installPlan.phase).toBe("reviewable");
  expect(fixture.counts).toEqual({ source: 0, sync: 0, capsule: 1, plan: 1 });
  expect(fixture.compatibilityMutationCount).toBe(0);
});

test("unlisted module cannot bypass required manifest API through generic preflight", async () => {
  const fixture = installFixture({
    repositoryManifest: repositoryManifest(["other/module"]),
    installConfigs: [{
      ...defaultCapsuleInstallConfig(),
      policy: { repositoryInstallUx: { requiredManifestApiVersion: "takosumi.com/v2.2" } },
    }],
  });
  const preflight = fixture.seedPreflight({ variableDeclarations: [] });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans", "POST",
    { ...createBody({ modulePath: ".", providerBindings: [] }), preflight },
    { "idempotency-key": "unlisted-preflight-policy" },
  );
  expect(created.status).toBe(201);
  const id = (await created.json()).installPlan.id as string;
  const refused = await fixture.reconcile(id);
  expect((await refused.json()).installPlan.phase).toBe("failed");
  expect(fixture.counts.capsule).toBe(0);
  expect(fixture.counts.plan).toBe(0);
});

for (const requiredVersion of ["takosumi.com/v2.1", "takosumi.com/v2.2"] as const) {
  test(`unlisted module retains required manifest API policy: ${requiredVersion}`, async () => {
    const fixture = installFixture({
      repositoryManifest: repositoryManifest(["other/module"]),
      installConfigs: [{
        ...defaultCapsuleInstallConfig(),
        policy: { repositoryInstallUx: { requiredManifestApiVersion: requiredVersion } },
      }],
    });
    const created = await fixture.request(
      "/api/v1/workspaces/ws_install/install-plans", "POST", createBody(),
      { "idempotency-key": "unlisted-required-version" },
    );
    const id = (await created.json()).installPlan.id as string;
    await fixture.reconcile(id);
    await fixture.reconcile(id);
    fixture.succeedSourceSync();
    for (let step = 0; step < 8; step += 1) await fixture.reconcile(id);
    const plan = await fixture.planStore.get(id);
    if (requiredVersion === "takosumi.com/v2.1") {
      expect(plan?.phase).toBe("reviewable");
    } else {
      expect(plan?.phase).toBe("failed");
      expect(plan?.diagnostic?.code).toBe("repository_install_ux_manifest_api_version_required");
      expect(fixture.counts.capsule).toBe(0);
      expect(fixture.counts.plan).toBe(0);
    }
  });
}

test("generic Git install materializes exact runner variable provenance", async () => {
  const fixture = installFixture({
    repositoryManifest: {
      status: "invalid",
      reason: "invalid_document",
    },
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "generic-variable-provenance" },
  );
  const planId = (await created.json()).installPlan.id as string;
  await fixture.reconcile(planId); // Source
  await fixture.reconcile(planId); // Source sync
  fixture.succeedSourceSync();
  for (let step = 0; step < 5; step += 1) {
    await fixture.reconcile(planId);
  }
  const plan = await fixture.planStore.get(planId);
  expect(plan?.phase).toBe("reviewable");
  const installConfig = fixture.getInstallConfig(plan?.installConfigId!);
  expect(installConfig?.internal).toMatchObject({
    reason: "per_install_overrides",
    genericOpenTofuSourceSnapshotId: plan.sourceSnapshotId,
  });
  expect(
    installConfig?.internal?.genericOpenTofuVariableContractDigest,
  ).toBe(
    await stableJsonDigest({
      contract: "takosumi.generic-opentofu-variable-contract/v1",
      modulePath: ".",
      declarations: [],
    }),
  );
});

test("generic Git install fails before configuration when compatibility analysis fails", async () => {
  const fixture = installFixture({
    repositoryManifest: {
      status: "invalid",
      reason: "invalid_document",
    },
    compatibilityRunStatus: "failed",
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "generic-failed-compatibility" },
  );
  const planId = (await created.json()).installPlan.id as string;
  await fixture.reconcile(planId); // Source
  await fixture.reconcile(planId); // Source sync
  fixture.succeedSourceSync();
  await fixture.reconcile(planId); // snapshot -> compiling
  const failed = await fixture.reconcile(planId);

  expect((await failed.json()).installPlan).toMatchObject({
    phase: "failed",
    diagnostic: {
      code: "generic_opentofu_compatibility_analysis_failed",
    },
  });
  expect(fixture.compatibilityMutationCount).toBe(1);
  expect(fixture.installConfigMutationCount).toBe(0);
  expect(fixture.counts.capsule).toBe(0);
  expect(fixture.counts.plan).toBe(0);
});

test.each([
  {
    level: "unsupported" as const,
    declarations: [],
    key: "generic-unsupported-compatibility",
  },
  {
    level: "needs_patch" as const,
    declarations: [
      { name: "region", type: "string" as const, hasDefault: false },
    ],
    key: "generic-needs-patch-compatibility",
  },
])(
  "generic Git install fails before configuration for a $level compatibility report",
  async ({ level, declarations, key }) => {
    const fixture = installFixture({
      repositoryManifest: {
        status: "invalid",
        reason: "invalid_document",
      },
      compatibilityReportLevel: level,
      compatibilityRootModuleVariableDeclarations: declarations,
    });
    const created = await fixture.request(
      "/api/v1/workspaces/ws_install/install-plans",
      "POST",
      createBody(),
      { "idempotency-key": key },
    );
    const planId = (await created.json()).installPlan.id as string;
    await fixture.reconcile(planId); // Source
    await fixture.reconcile(planId); // Source sync
    fixture.succeedSourceSync();
    await fixture.reconcile(planId); // snapshot -> compiling
    const failed = await fixture.reconcile(planId);

    expect((await failed.json()).installPlan).toMatchObject({
      phase: "failed",
      diagnostic: {
        code: "generic_opentofu_compatibility_not_ready",
      },
    });
    expect(fixture.compatibilityMutationCount).toBe(1);
    expect(fixture.installConfigMutationCount).toBe(0);
    expect(fixture.counts).toEqual({ source: 1, sync: 1, capsule: 0, plan: 0 });
  },
);

test("generic Git install fails before configuration on non-canonical variable declarations", async () => {
  const fixture = installFixture({
    repositoryManifest: {
      status: "invalid",
      reason: "invalid_document",
    },
    compatibilityRootModuleVariableDeclarations: [
      { name: "duplicate", type: "string", hasDefault: false },
      { name: "duplicate", type: "string", hasDefault: true },
    ],
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "generic-invalid-declarations" },
  );
  const planId = (await created.json()).installPlan.id as string;
  await fixture.reconcile(planId); // Source
  await fixture.reconcile(planId); // Source sync
  fixture.succeedSourceSync();
  await fixture.reconcile(planId); // snapshot -> compiling
  const failed = await fixture.reconcile(planId);

  expect((await failed.json()).installPlan).toMatchObject({
    phase: "failed",
    diagnostic: {
      code: "generic_opentofu_variable_declarations_invalid",
    },
  });
  expect(fixture.compatibilityMutationCount).toBe(1);
  expect(fixture.installConfigMutationCount).toBe(0);
  expect(fixture.counts.capsule).toBe(0);
  expect(fixture.counts.plan).toBe(0);
});

test("generic Git install fails before configuration when variable declarations are missing", async () => {
  const fixture = installFixture({
    repositoryManifest: {
      status: "invalid",
      reason: "invalid_document",
    },
    omitCompatibilityRootModuleVariableDeclarations: true,
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "generic-missing-declarations" },
  );
  const planId = (await created.json()).installPlan.id as string;
  await fixture.reconcile(planId); // Source
  await fixture.reconcile(planId); // Source sync
  fixture.succeedSourceSync();
  await fixture.reconcile(planId); // snapshot -> compiling
  const failed = await fixture.reconcile(planId);

  expect((await failed.json()).installPlan).toMatchObject({
    phase: "failed",
    diagnostic: {
      code: "generic_opentofu_variable_declarations_missing",
    },
  });
  expect(fixture.compatibilityMutationCount).toBe(1);
  expect(fixture.installConfigMutationCount).toBe(0);
  expect(fixture.counts.capsule).toBe(0);
  expect(fixture.counts.plan).toBe(0);
});

test("Git install plan fails closed when host policy requires an invalid manifest", async () => {
  const fixture = installFixture({
    installConfigs: [
      {
        ...defaultCapsuleInstallConfig(),
        policy: {
          repositoryInstallUx: {
            requiredManifestApiVersion: "takosumi.com/v2.2",
          },
        },
      },
    ],
    repositoryManifest: {
      status: "invalid",
      reason: "invalid_document",
    },
    repositoryModules: {
      status: "ready",
      scopePath: ".",
      modules: [{ path: ".", providerPackages: [], rootProviderRequirements: [] }],
    },
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "required-invalid-manifest" },
  );
  expect(created.status).toBe(201);
  const planId = (await created.json()).installPlan.id as string;
  await fixture.reconcile(planId); // Source
  await fixture.reconcile(planId); // Source sync
  fixture.succeedSourceSync();
  await fixture.reconcile(planId); // snapshot -> compiling
  const failed = await fixture.reconcile(planId);
  expect((await failed.json()).installPlan).toMatchObject({
    phase: "failed",
    diagnostic: {
      code: "repository_install_ux_manifest_api_version_required",
    },
  });
});

for (const connectionOwner of [WORKSPACE.ownerUserId, ADMIN_SUBJECT]) {
  // TASK-0118 P9.1-c: the admin who installs owns the app, so bindings are
  // checked against the admin's connections, not the Workspace owner's.
  test(`legacy install by an admin validates bindings against the installer: ${connectionOwner}`, async () => {
    const provider = "registry.opentofu.org/hashicorp/aws";
    const connection = {
      ...providerConnection(provider, "conn_legacyowner01"),
      ownerAccountId: connectionOwner,
    };
    const fixture = installFixture({ providerConnections: [connection] });
    const created = await fixture.request(
      "/api/v1/workspaces/ws_install/install-plans",
      "POST",
      createBody({ providerBindings: [{ provider, moduleLocalName: "aws", connectionId: connection.id }] }),
      { "idempotency-key": `legacy-owner-${connectionOwner}` },
      ADMIN_SUBJECT,
    );
    expect(created.status).toBe(201);
    const planId = (await created.json()).installPlan.id as string;
    const reconcile = () => fixture.request(`/api/v1/install-plans/${planId}/reconcile`, "POST", undefined, {}, ADMIN_SUBJECT);
    await reconcile(); // Source
    await reconcile(); // Source sync
    fixture.succeedSourceSync();
    await reconcile(); // snapshot -> compilation
    await reconcile(); // compilation -> Capsule creation
    const result = await reconcile();
    expect(result.status).toBe(200);
    const plan = (await result.json()).installPlan;
    if (connectionOwner === ADMIN_SUBJECT) {
      expect(plan.phase).toBe("planning");
      expect(fixture.counts.capsule).toBe(1);
      expect(fixture.capsules[0]?.installingPrincipalId).toBe(ADMIN_SUBJECT);
      expect((await fixture.operations.capsules.getProviderBindingSetByCapsule(
        fixture.capsules[0]!.id, "production",
      ))?.bindings).toEqual([{ provider, moduleLocalName: "aws", connectionId: connection.id }]);
    } else {
      expect(plan).toMatchObject({ phase: "failed", diagnostic: { code: "provider_binding_invalid" } });
      expect(fixture.counts.capsule).toBe(0);
      expect(fixture.authorityRows()).toEqual({ capsules: 0, bindingSets: 0, epochs: 0 });
    }
  });
}

test("Git install plan runs complete provider semantic preflight before initial authority", async () => {
  const fixture = installFixture({
    providerValidationError: new OpenTofuControllerError(
      "failed_precondition",
      "provider semantic preflight rejected the proposed binding set",
      { reason: "provider_connection_setup_required" },
    ),
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "provider-preflight-before-authority" },
  );
  expect(created.status).toBe(201);
  const planId = (await created.json()).installPlan.id as string;

  await fixture.reconcile(planId); // Source
  await fixture.reconcile(planId); // Source sync
  fixture.succeedSourceSync();
  await fixture.reconcile(planId); // snapshot -> compilation
  await fixture.reconcile(planId); // compilation -> Capsule creation
  const rejected = await fixture.reconcile(planId);
  expect(rejected.status).toBe(200);
  expect((await rejected.json()).installPlan).toMatchObject({
    phase: "failed",
    diagnostic: {
      code: "provider_binding_invalid",
      reason: "provider_connection_setup_required",
    },
  });
  expect(fixture.counts).toEqual({ source: 1, sync: 1, capsule: 0, plan: 0 });
  expect(fixture.installConfigMutationCount).toBe(0);
  expect(fixture.authorityRows()).toEqual({
    capsules: 0,
    bindingSets: 0,
    epochs: 0,
  });
});

test("Git install plan preserves exact provider local and alias tuples through reconcile", async () => {
  const provider = "registry.opentofu.org/hashicorp/aws";
  const providerBindings: readonly GitInstallPlanProviderBindingRequest[] = [
    {
      provider,
      moduleLocalName: "aws",
      childAlias: "secondary",
      connectionId: "conn_secondary01",
    },
    {
      provider,
      moduleLocalName: "alternate",
      childAlias: "secondary",
      connectionId: "conn_alternate01",
    },
    {
      provider,
      moduleLocalName: "aws",
      connectionId: "conn_default01",
    },
  ];
  const fixture = installFixture({
    providerConnections: [
      providerConnection(provider, "conn_default01"),
      providerConnection(provider, "conn_secondary01"),
      providerConnection(provider, "conn_alternate01"),
    ],
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({ providerBindings }),
    { "idempotency-key": "provider-binding-tuples" },
  );
  expect(created.status).toBe(201);
  const planId = (await created.json()).installPlan.id as string;
  expect((await fixture.planStore.get(planId))?.options).toEqual({
    providerBindings: [
      {
        provider,
        moduleLocalName: "alternate",
        childAlias: "secondary",
        connectionId: "conn_alternate01",
      },
      {
        provider,
        moduleLocalName: "aws",
        connectionId: "conn_default01",
      },
      {
        provider,
        moduleLocalName: "aws",
        childAlias: "secondary",
        connectionId: "conn_secondary01",
      },
    ],
  });

  await fixture.reconcile(planId); // Source
  await fixture.reconcile(planId); // Source sync
  fixture.succeedSourceSync();
  for (let step = 0; step < 6; step += 1) {
    await fixture.reconcile(planId);
  }
  const reviewable = await fixture.planStore.get(planId);
  expect(reviewable?.phase).toBe("reviewable");
  expect(
    fixture.getProviderBindingSet(reviewable!.capsuleId!, "production")?.bindings,
  ).toEqual([
    {
      provider,
      moduleLocalName: "alternate",
      childAlias: "secondary",
      rootAlias: "secondary",
      connectionId: "conn_alternate01",
    },
    {
      provider,
      moduleLocalName: "aws",
      connectionId: "conn_default01",
    },
    {
      provider,
      moduleLocalName: "aws",
      childAlias: "secondary",
      rootAlias: "secondary",
      connectionId: "conn_secondary01",
    },
  ]);

  // Canonical request ordering makes an order-only retry the same immutable
  // request, while a changed alias is a distinct request identity.
  const reordered = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({ providerBindings: [...providerBindings].reverse() }),
    { "idempotency-key": "provider-binding-tuples" },
  );
  expect(reordered.status).toBe(200);
  expect((await reordered.json()).installPlan.id).toBe(planId);
  const changedAlias = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({
      providerBindings: providerBindings.map((binding) =>
        binding.childAlias === "secondary"
          ? { ...binding, childAlias: "tertiary" }
          : binding,
      ),
    }),
    { "idempotency-key": "provider-binding-tuples-alias-change" },
  );
  expect(changedAlias.status).toBe(201);
  expect((await changedAlias.json()).installPlan.requestDigest).not.toBe(
    reviewable?.requestDigest,
  );
});

test("Git install plan accepts hyphenated provider local and alias identities", async () => {
  const provider = "registry.opentofu.org/cloudflare/cloudflare-v02";
  const providerBinding: GitInstallPlanProviderBindingRequest = {
    provider,
    moduleLocalName: "aws-edge",
    childAlias: "cloudflare-v02",
    connectionId: "conn_edge0101",
  };
  const fixture = installFixture({
    providerConnections: [providerConnection(provider, "conn_edge0101")],
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({ providerBindings: [providerBinding] }),
    { "idempotency-key": "provider-binding-hyphens" },
  );
  expect(created.status).toBe(201);
  const planId = (await created.json()).installPlan.id as string;
  expect((await fixture.planStore.get(planId))?.options).toEqual({
    providerBindings: [providerBinding],
  });

  await fixture.reconcile(planId); // Source
  await fixture.reconcile(planId); // Source sync
  fixture.succeedSourceSync();
  for (let step = 0; step < 6; step += 1) {
    await fixture.reconcile(planId);
  }

  const reviewable = await fixture.planStore.get(planId);
  expect(reviewable?.phase).toBe("reviewable");
  expect(
    fixture.getProviderBindingSet(reviewable!.capsuleId!, "production")?.bindings,
  ).toEqual([
    {
      ...providerBinding,
      rootAlias: "cloudflare-v02",
    },
  ]);
});

test("lost acknowledgements recover exact Source, sync, Capsule, and Plan Run without duplicates", async () => {
  const fixture = installFixture({
    loseAckOnce: ["source", "sync", "capsule", "plan"],
    canonicalSnapshotId: "snap_prior_same_lane",
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "lost-acks" },
  );
  const planId = (await created.json()).installPlan.id as string;
  const expectedSourceId = sourceIdForPlanId(planId);
  const originalPlan = (await fixture.planStore.get(planId))!;
  const expectedSync = await sourceSyncIds(originalPlan);

  let response = await fixture.reconcile(planId);
  expect(response.status).toBe(202);
  const lostSource = await response.clone().json();
  expect(lostSource.installPlan.diagnostic).toMatchObject({
    code: "install_plan_reconcile_retryable",
    planCreationStage: "source",
  });
  expect(JSON.stringify(lostSource)).not.toContain(
    "super-secret-mutation-value",
  );
  response = await fixture.reconcile(planId); // recover Source
  expect(fixture.counts.source).toBe(1);
  expect((await fixture.planStore.get(planId))?.sourceId).toBe(expectedSourceId);

  response = await fixture.reconcile(planId); // sync commits, ack lost
  expect(response.status).toBe(202);
  expect(fixture.counts.sync).toBe(1);
  expect(fixture.syncRuns.get(expectedSync.runId)?.snapshotId).toBe(
    expectedSync.snapshotId,
  );
  response = await fixture.reconcile(planId); // recover pending sync
  fixture.succeedSourceSync();
  response = await fixture.reconcile(planId); // snapshot -> compiling
  response = await fixture.reconcile(planId); // config -> creating Capsule

  response = await fixture.reconcile(planId); // Capsule commits, ack lost
  expect(response.status).toBe(202);
  expect((await response.clone().json()).installPlan.diagnostic).toMatchObject({
    planCreationStage: "preparation",
  });
  expect(fixture.counts.capsule).toBe(1);
  response = await fixture.reconcile(planId); // recover Capsule and enter planning

  response = await fixture.reconcile(planId); // Plan commits, ack lost
  expect(response.status).toBe(202);
  expect((await response.clone().json()).installPlan.diagnostic).toMatchObject({
    planCreationStage: "create",
  });
  expect(fixture.counts.plan).toBe(1);
  response = await fixture.reconcile(planId); // exact deterministic Run recovery
  expect((await response.json()).installPlan.phase).toBe("reviewable");
  expect((await fixture.planStore.get(planId))?.sourceSnapshotId)
    .toBe("snap_prior_same_lane");
  expect(fixture.syncRuns.get(expectedSync.runId)).toMatchObject({
    id: expectedSync.runId,
    requestedSnapshotId: expectedSync.snapshotId,
    snapshotId: "snap_prior_same_lane",
  });
  expect(fixture.counts).toEqual({ source: 1, sync: 1, capsule: 1, plan: 1 });
});

test("a deterministic Source id collision with another owner fails permanently", async () => {
  const fixture = installFixture();
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "source-id-collision" },
  );
  const planId = (await created.json()).installPlan.id as string;
  const sourceId = sourceIdForPlanId(planId);
  fixture.sources.push({
    id: sourceId,
    workspaceId: WORKSPACE.id,
    ownerCapsuleId: "cap_other_owner",
    name: "different-name-is-not-identity",
    url: "https://github.com/takos/example",
    defaultRef: "main",
    defaultPath: ".",
    status: "active",
    autoSync: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const response = await fixture.reconcile(planId);
  expect((await response.json()).installPlan).toMatchObject({
    phase: "failed",
    diagnostic: { code: "source_identity_conflict" },
  });
  expect(fixture.counts.source).toBe(0);
});

test("an ownerless deterministic Source collision is never treated as legacy", async () => {
  const fixture = installFixture();
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "ownerless-deterministic-collision" },
  );
  const planId = (await created.json()).installPlan.id as string;
  fixture.sources.push({
    id: sourceIdForPlanId(planId),
    workspaceId: WORKSPACE.id,
    name: "example",
    url: "https://github.com/takos/example",
    defaultRef: "main",
    defaultPath: ".",
    status: "active",
    autoSync: false,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const response = await fixture.reconcile(planId);
  expect((await response.json()).installPlan).toMatchObject({
    phase: "failed",
    diagnostic: { code: "source_identity_conflict" },
  });
  expect(fixture.counts.source).toBe(0);
});

test("a recorded legacy Source and sync resume an awaiting-input attempt and claim app ownership", async () => {
  const fixture = attemptFixture();
  const planId = await startAttempt(fixture);
  const source = await seedRecordedLegacySource(fixture, planId);
  const recordedSyncId = "ssr_recorded_legacy_attempt";
  const recordedSnapshotId = "snap_recorded_legacy_attempt";
  const plan = (await fixture.planStore.get(planId))!;
  const olderSyncAt = new Date(Date.parse(plan.createdAt) - 1_000).toISOString();
  fixture.syncRuns.set(recordedSyncId, {
    id: recordedSyncId,
    kind: "source_sync",
    workspaceId: WORKSPACE.id,
    sourceId: source.id,
    url: source.url,
    ref: plan.source.ref,
    path: plan.source.path,
    archiveRef: `source-archive/${recordedSnapshotId}`,
    intent: "manual_plan",
    status: "queued",
    snapshotId: recordedSnapshotId,
    // The old dedupe path could return a matching sync started before the
    // coordinator row itself was created.
    createdAt: olderSyncAt,
    updatedAt: olderSyncAt,
  });
  const seeded = await fixture.planStore.transitionUnleased({
    id: planId,
    expectedGeneration: plan.generation,
    expectedPhase: plan.phase,
    plan: {
      ...plan,
      generation: plan.generation + 1,
      sourceSyncRunId: recordedSyncId,
    },
    at: new Date().toISOString(),
  });
  expect(seeded.status).toBe("updated");

  const pending = await fixture.reconcile(planId);
  expect((await pending.json()).installPlan).toMatchObject({
    phase: "syncing_source",
    sourceId: source.id,
    sourceSyncRunId: recordedSyncId,
  });
  expect(fixture.counts).toMatchObject({ source: 0, sync: 0 });
  fixture.succeedSourceSync();
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.installPlan).toMatchObject({
    phase: "awaiting_input",
    awaitingInput: "inputs",
    sourceSnapshotId: recordedSnapshotId,
  });
  expect(fixture.sources[0]?.ownerCapsuleId).toBeUndefined();

  const confirmed = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  expect((await confirmed.json()).installPlan.phase).toBe("planning");
  expect(fixture.sources[0]?.ownerCapsuleId)
    .toBe(deterministicCapsuleIdForPlan(planId));
  const reviewable = await reconcileUntilIdle(fixture, planId);
  expect(reviewable.installPlan).toMatchObject({
    phase: "reviewable",
    sourceId: source.id,
    sourceSyncRunId: recordedSyncId,
    sourceSnapshotId: recordedSnapshotId,
  });
  expect(fixture.counts).toMatchObject({ source: 0, sync: 0, capsule: 1, plan: 1 });
});

test("a recorded legacy Source without a recorded sync starts a deterministic sync", async () => {
  const fixture = installFixture();
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "recorded-source-only" },
  );
  const planId = (await created.json()).installPlan.id as string;
  const source = await seedRecordedLegacySource(fixture, planId);
  fixture.syncRuns.set("ssr_unrecorded_legacy", {
    id: "ssr_unrecorded_legacy",
    kind: "source_sync",
    workspaceId: WORKSPACE.id,
    sourceId: source.id,
    url: source.url,
    ref: source.defaultRef,
    path: source.defaultPath,
    archiveRef: "source-archive/snap_unrecorded_legacy",
    intent: "manual_plan",
    status: "queued",
    snapshotId: "snap_unrecorded_legacy",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const response = await fixture.reconcile(planId);
  const resumed = (await response.json()).installPlan;
  expect(resumed.phase).toBe("syncing_source");
  expect(resumed.sourceSyncRunId).not.toBe("ssr_unrecorded_legacy");
  expect(fixture.counts).toMatchObject({ source: 0, sync: 1 });
});

test("recorded legacy Source recovery refuses changed Git, name, or foreign ownership", async () => {
  const changes: readonly [string, Partial<Source>][] = [
    ["name", { name: "another-app" }],
    ["Git address", { defaultRef: "other-ref" }],
    ["Workspace", { workspaceId: "ws_other" }],
    ["owner", { ownerCapsuleId: "cap_other_owner" }],
  ];
  for (const [label, change] of changes) {
    const fixture = installFixture();
    const created = await fixture.request(
      "/api/v1/workspaces/ws_install/install-plans",
      "POST",
      createBody(),
      { "idempotency-key": `recorded-source-${label}` },
    );
    const planId = (await created.json()).installPlan.id as string;
    const source = await seedRecordedLegacySource(fixture, planId);
    fixture.sources[0] = { ...source, ...change };
    const response = await fixture.reconcile(planId);
    expect((await response.json()).installPlan).toMatchObject({
      phase: "failed",
      diagnostic: { code: "source_identity_changed" },
    });
    expect(fixture.counts.sync).toBe(0);
  }
});

test("recorded legacy sync recovery rejects foreign evidence", async () => {
  const fixture = installFixture();
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "recorded-sync-foreign" },
  );
  const planId = (await created.json()).installPlan.id as string;
  const source = await seedRecordedLegacySource(fixture, planId);
  const plan = (await fixture.planStore.get(planId))!;
  const recordedSyncId = "ssr_recorded_foreign";
  fixture.syncRuns.set(recordedSyncId, {
    id: recordedSyncId,
    kind: "source_sync",
    workspaceId: WORKSPACE.id,
    sourceId: source.id,
    url: source.url,
    ref: "other-ref",
    path: plan.source.path,
    archiveRef: "source-archive/snap_recorded_foreign",
    intent: "manual_plan",
    status: "queued",
    snapshotId: "snap_recorded_foreign",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const seeded = await fixture.planStore.transitionUnleased({
    id: planId,
    expectedGeneration: plan.generation,
    expectedPhase: plan.phase,
    plan: { ...plan, generation: plan.generation + 1, sourceSyncRunId: recordedSyncId },
    at: new Date().toISOString(),
  });
  expect(seeded.status).toBe("updated");
  const response = await fixture.reconcile(planId);
  expect((await response.json()).installPlan).toMatchObject({
    phase: "failed",
    diagnostic: { code: "source_sync_identity_conflict" },
  });
  expect(fixture.counts.sync).toBe(0);
});

test("a deterministic sync id collision fails permanently instead of retrying forever", async () => {
  const fixture = installFixture();
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "sync-id-collision" },
  );
  const planId = (await created.json()).installPlan.id as string;
  await fixture.reconcile(planId); // register Source
  const plan = (await fixture.planStore.get(planId))!;
  const ids = await sourceSyncIds(plan);
  const source = fixture.sources[0]!;
  fixture.syncRuns.set(ids.runId, {
    id: ids.runId,
    kind: "source_sync",
    workspaceId: WORKSPACE.id,
    sourceId: source.id,
    url: source.url,
    ref: "other-ref",
    path: plan.source.path,
    archiveRef: `source-archive/${ids.snapshotId}`,
    intent: "manual_plan",
    status: "queued",
    snapshotId: ids.snapshotId,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  });
  const response = await fixture.reconcile(planId);
  expect((await response.json()).installPlan).toMatchObject({
    phase: "failed",
    diagnostic: { code: "source_sync_identity_conflict" },
  });
  expect(fixture.counts.sync).toBe(0);
});

test("retryable Plan creation records only bounded structured controller diagnostics", async () => {
  const fixture = installFixture({ retryablePlanErrorOnce: true });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "structured-plan-diagnostic" },
  );
  const planId = (await created.json()).installPlan.id as string;

  await fixture.reconcile(planId); // Source
  await fixture.reconcile(planId); // Source sync
  fixture.succeedSourceSync();
  let response: Response | undefined;
  for (let step = 0; step < 4; step += 1) {
    response = await fixture.reconcile(planId);
  }
  expect(response?.status).toBe(202);
  const retryable = await response!.json();
  expect(retryable.installPlan).toMatchObject({
    phase: "planning",
    diagnostic: {
      code: "install_plan_reconcile_retryable",
      planCreationStage: "create",
      controllerCode: "failed_precondition",
      reason: "module_variable_materialization_failed",
    },
  });
  expect(JSON.stringify(retryable)).not.toContain(
    "never-serialize-controller-exception-prose",
  );

  response = await fixture.reconcile(planId);
  expect((await response.json()).installPlan.phase).toBe("reviewable");
  expect(fixture.counts.plan).toBe(1);
});

test("lost compatibility acknowledgement adopts the exact persisted Run and report once", async () => {
  const fixture = installFixture({
    repositoryManifest: repositoryManifest(["."]),
    loseAckOnce: ["compatibility"],
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody(),
    { "idempotency-key": "lost-compatibility-ack" },
  );
  const planId = (await created.json()).installPlan.id as string;

  await fixture.reconcile(planId); // Source
  await fixture.reconcile(planId); // sync
  fixture.succeedSourceSync();
  await fixture.reconcile(planId); // snapshot -> compiling
  const prepared = await fixture.reconcile(planId); // persist exact evidence refs
  expect((await prepared.json()).installPlan).toMatchObject({
    phase: "analyzing_compatibility",
    installConfigBaseId: "cfg-default-opentofu-capsule",
    installModulePath: ".",
    compatibilityCheckRunId: expect.stringMatching(/^ccr_[A-Za-z0-9]{16}$/u),
    compatibilityReportId: expect.stringMatching(
      /^caprep_[A-Za-z0-9]{16}$/u,
    ),
  });
  expect(fixture.compatibilityMutationCount).toBe(0);

  const lost = await fixture.reconcile(planId);
  expect(lost.status).toBe(202);
  expect(fixture.compatibilityMutationCount).toBe(1);
  const evidenceAfterLoss = fixture.compatibilityEvidence();
  expect(evidenceAfterLoss).toHaveLength(1);

  const recovered = await fixture.reconcile(planId);
  const recoveredPlan = (await recovered.json()).installPlan;
  expect(recoveredPlan).toMatchObject({
    phase: "creating_capsule",
    compatibilityCheckRunId: evidenceAfterLoss[0]!.run.id,
    compatibilityReportId: evidenceAfterLoss[0]!.report.id,
    installConfigId: expect.stringMatching(/^icfg_[0-9a-f]{16}$/u),
  });
  expect(fixture.compatibilityMutationCount).toBe(1);
  expect(fixture.compatibilityEvidence()).toEqual(evidenceAfterLoss);
  expect(fixture.installConfigMutationCount).toBe(0);

  await fixture.reconcile(planId); // one atomic config/Capsule/binding transition
  expect(fixture.installConfigMutationCount).toBe(1);
});

test("Git install plans reject source-specific deployment profile selectors", async () => {
  const fixture = installFixture();
  const response = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    {
      ...createBody(),
      options: { deploymentProfileKey: "byoc-v1" },
    },
    { "idempotency-key": "profile-selector-rejected" },
  );
  expect(response.status).toBe(400);
  const payload = await response.json();
  expect(payload).toMatchObject({
    error: {
      code: "invalid_request",
    },
  });
  expect(fixture.mutationCount()).toBe(0);
});

type LostAckMutation =
  | "source"
  | "sync"
  | "compatibility"
  | "capsule"
  | "plan";

const CLOUDFLARE = "registry.opentofu.org/cloudflare/cloudflare";
const SECRET_VALUE = "super-secret-attempt-value";

function sourceIdForPlanId(planId: string): string {
  const suffix = planId.replace(/[^A-Za-z0-9]/gu, "").slice(-16);
  return `src_${suffix.padStart(16, "0")}`;
}

function deterministicCapsuleIdForPlan(planId: string): string {
  const suffix = planId.replace(/[^A-Za-z0-9]/gu, "").slice(-16);
  return `cap_${suffix.padStart(16, "0")}`;
}

async function sourceSyncIds(plan: {
  readonly id: string;
  readonly requestDigest: string;
  readonly workspaceId: string;
  readonly source: {
    readonly url: string;
    readonly ref: string;
    readonly path: string;
    readonly authConnectionId?: string;
  };
}) {
  const digest = await stableJsonDigest({
    kind: "git_install_source_sync_v1",
    installPlanId: plan.id,
    installRequestDigest: plan.requestDigest,
    workspaceId: plan.workspaceId,
    capsuleId: deterministicCapsuleIdForPlan(plan.id),
    sourceId: sourceIdForPlanId(plan.id),
    url: plan.source.url,
    ref: plan.source.ref,
    path: plan.source.path,
    authConnectionId: plan.source.authConnectionId ?? null,
  });
  const suffix = digest.replace(/^sha256:/u, "").slice(0, 16);
  return { runId: `ssr_${suffix}`, snapshotId: `snap_${suffix}` };
}

async function seedRecordedLegacySource(
  fixture: ReturnType<typeof installFixture>,
  planId: string,
): Promise<Source> {
  const plan = (await fixture.planStore.get(planId))!;
  const source: Source = {
    id: "src_recorded_legacy",
    workspaceId: plan.workspaceId,
    name: plan.source.name,
    url: plan.source.url,
    defaultRef: plan.source.ref,
    defaultPath: plan.source.path,
    ...(plan.source.authConnectionId
      ? { authConnectionId: plan.source.authConnectionId }
      : {}),
    status: "active",
    autoSync: false,
    createdAt: plan.createdAt,
    updatedAt: plan.createdAt,
  };
  fixture.sources.push(source);
  const seeded = await fixture.planStore.transitionUnleased({
    id: planId,
    expectedGeneration: plan.generation,
    expectedPhase: plan.phase,
    plan: {
      ...plan,
      generation: plan.generation + 1,
      sourceId: source.id,
    },
    at: new Date().toISOString(),
  });
  expect(seeded.status).toBe("updated");
  return source;
}

function attemptBody(
  input: {
    readonly capsuleName?: string;
    readonly modulePath?: string;
  } = {},
) {
  return {
    mode: "attempt",
    source: { url: "https://github.com/takos/example.git", ref: "main" },
    ...(input.capsuleName ? { capsule: { name: input.capsuleName } } : {}),
    ...(input.modulePath ? { options: { modulePath: input.modulePath } } : {}),
  };
}

function attemptFixture(
  options: Parameters<typeof installFixture>[0] = {},
) {
  return installFixture({
    compatibilityRootProviderRequirements: [
      {
        source: CLOUDFLARE,
        moduleLocalName: "cloudflare",
        credentialRequired: true,
      },
    ],
    compatibilityResources: [
      { type: "cloudflare_workers_script", count: 1, allowed: true },
    ],
    compatibilityRootModuleVariableDeclarations: [
      { name: "region", type: "string", hasDefault: false },
    ],
    providerConnections: [providerConnection(CLOUDFLARE, "conn_cloudflare01")],
    ...options,
  });
}

async function startAttempt(
  fixture: ReturnType<typeof installFixture>,
  body: unknown = attemptBody(),
  key = "attempt-one",
  subject = WORKSPACE.ownerUserId,
): Promise<string> {
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    body,
    { "idempotency-key": key },
    subject,
  );
  expect(created.status).toBe(201);
  return (await created.json()).installPlan.id as string;
}

async function reconcileUntilIdle(
  fixture: ReturnType<typeof installFixture>,
  planId: string,
  subject = WORKSPACE.ownerUserId,
) {
  // deno-lint-ignore no-explicit-any
  let payload: any;
  for (let step = 0; step < 8; step += 1) {
    const response = await fixture.request(
      `/api/v1/install-plans/${planId}/reconcile`,
      "POST",
      undefined,
      {},
      subject,
    );
    payload = await response.json();
    if (payload.installPlan.sourceSyncRunId) fixture.succeedSourceSync();
    if (payload.nextAction !== "reconcile") break;
  }
  return payload;
}

async function readPlan(
  fixture: ReturnType<typeof installFixture>,
  planId: string,
  subject = WORKSPACE.ownerUserId,
) {
  const response = await fixture.request(
    `/api/v1/install-plans/${planId}`,
    "GET",
    undefined,
    {},
    subject,
  );
  expect(response.status).toBe(200);
  return await response.json();
}

function answer(
  fixture: ReturnType<typeof installFixture>,
  planId: string,
  body: unknown,
  subject = WORKSPACE.ownerUserId,
) {
  return fixture.request(
    `/api/v1/install-plans/${planId}`,
    "PATCH",
    body,
    {},
    subject,
  );
}

function discard(
  fixture: ReturnType<typeof installFixture>,
  planId: string,
  expectedGeneration: number | undefined,
  subject = WORKSPACE.ownerUserId,
) {
  return fixture.request(
    `/api/v1/install-plans/${planId}`,
    "DELETE",
    expectedGeneration === undefined ? undefined : { expectedGeneration },
    {},
    subject,
  );
}

test("Accounts control body limits stop oversized install plan discards without mutation", async () => {
  for (const declared of [undefined, "0", "16385"]) {
    const fixture = installFixture();
    const created = await fixture.request(
      "/api/v1/workspaces/ws_install/install-plans", "POST", createBody(),
      { "idempotency-key": "bounded-discard-stream" },
    );
    expect(created.status).toBe(201);
    const plan = (await created.json()).installPlan;
    const before = await fixture.planStore.get(plan.id);
    const mutations = fixture.mutationCount();
    let pulls = 0;
    let bytes = 0;
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (pulls > 3) return controller.close();
        const chunk = new Uint8Array(pulls === 1 ? 16_384 : 1);
        bytes += chunk.length;
        controller.enqueue(chunk);
      },
      cancel() { cancelled = true; },
    }, { highWaterMark: 0 });
    const response = await fixture.requestRaw(
      `/api/v1/install-plans/${plan.id}`, "DELETE", body,
      declared === undefined ? {} : { "content-length": declared },
    );
    expect(bytes).toBe(declared === "16385" ? 0 : 16_385);
    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({ error: { code: "request_too_large" } });
    expect(pulls).toBe(declared === "16385" ? 0 : 2);
    expect(cancelled).toBe(declared !== "16385");
    expect(await fixture.planStore.get(plan.id)).toEqual(before);
    expect(fixture.mutationCount()).toBe(mutations);
  }
});

test("Accounts control body limits preserve exact generation discard forms and authorization", async () => {
  for (const form of ["json-at-limit", "empty-query", "foreign", "mixed", "invalid-utf8"] as const) {
    const fixture = installFixture();
    const created = await fixture.request(
      "/api/v1/workspaces/ws_install/install-plans", "POST", createBody(),
      { "idempotency-key": "bounded-discard-forms" },
    );
    expect(created.status).toBe(201);
    const plan = (await created.json()).installPlan;
    const before = await fixture.planStore.get(plan.id);
    const json = JSON.stringify({ expectedGeneration: plan.generation });
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        pulls += 1;
        if (form === "foreign") controller.enqueue(new Uint8Array(65_536));
        else {
          if (form === "invalid-utf8") controller.enqueue(new Uint8Array([0xff]));
          else if (form !== "empty-query") {
            controller.enqueue(new TextEncoder().encode(form === "json-at-limit" ? json.padEnd(16_384, " ") : json));
          }
          controller.close();
        }
      },
    }, { highWaterMark: 0 });
    const query = form === "empty-query" || form === "mixed" ? `?expectedGeneration=${plan.generation}` : "";
    const response = await fixture.requestRaw(
      `/api/v1/install-plans/${plan.id}${query}`, "DELETE", body, {},
      form === "foreign" ? "tsub_foreign" : WORKSPACE.ownerUserId,
    );
    expect(response.status).toBe(form === "foreign" ? 403 : form === "mixed" || form === "invalid-utf8" ? 400 : 200);
    if (form === "foreign") expect(pulls).toBe(0);
    if (response.status === 200) {
      expect((await response.json()).installPlan.phase).toBe("discarded");
    } else {
      expect(await fixture.planStore.get(plan.id)).toEqual(before);
    }
  }
});

test("workspace-less install keeps the requester's canonical personal owner for provider bindings", async () => {
  const fixture = attemptFixture({ compatibilityRootModuleVariableDeclarations: [] });
  fixture.operations.workspaces.listWorkspacesByOwner = async (accountId) =>
    accountId === WORKSPACE.ownerUserId ? [WORKSPACE] : [];
  const created = await fixture.request(
    "/api/v1/install-plans",
    "POST",
    attemptBody(),
    { "idempotency-key": "workspace-less-owner" },
  );
  expect(created.status).toBe(201);
  const plan = (await created.json()).installPlan;
  expect(plan).toMatchObject({ workspaceId: WORKSPACE.id, createdBy: WORKSPACE.ownerUserId });
  const paused = await reconcileUntilIdle(fixture, plan.id);
  expect(paused.installPlan.phase).toBe("awaiting_input");
  const confirmed = await answer(fixture, plan.id, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
  });
  expect(confirmed.status).toBe(200);
  expect((await confirmed.json()).installPlan.phase).toBe("planning");
  const capsule = fixture.capsules[0]!;
  expect(capsule).toMatchObject({ workspaceId: WORKSPACE.id, installingPrincipalId: WORKSPACE.ownerUserId });
  expect(fixture.getProviderBindingSet(capsule.id, "production")?.bindings).toEqual([
    { provider: CLOUDFLARE, moduleLocalName: "cloudflare", connectionId: "conn_cloudflare01" },
  ]);
});

test("an install uses the present owner's verified personal connection, including when paged", async () => {
  const fixture = attemptFixture({
    compatibilityRootModuleVariableDeclarations: [],
    providerConnections: [],
  });
  const personal: ProviderConnection = {
    ...providerConnection(CLOUDFLARE, "conn_personal"),
    scope: "personal", workspaceId: undefined, displayName: "My Cloudflare",
  };
  const foreign = { ...personal, id: "conn_foreign", ownerAccountId: ADMIN_SUBJECT };
  const pending: ProviderConnection = { ...personal, id: "conn_pending", status: "pending" };
  fixture.operations.accountResources = {
    listConnections: async (owner, page) => {
      expect(owner).toBe(WORKSPACE.ownerUserId);
      return page.cursor ? { items: [personal] } : { items: [foreign, pending], nextCursor: "page-two" };
    },
    listUsage: async () => ({ items: [] }),
  };
  const getConnection = fixture.operations.getConnection;
  fixture.operations.getConnection = async (id) => id === personal.id ? personal : await getConnection(id);
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.userAction.connections[0]).toMatchObject({
    candidates: [{ id: personal.id, displayName: "My Cloudflare", scope: "personal" }],
    selectedConnectionId: personal.id,
    autoSelected: true,
  });
  expect(paused.userAction.connections[0].candidates).toHaveLength(1);
  const restricted = await fixture.requestRaw(
    `/api/v1/install-plans/${planId}`, "GET", undefined, {},
    WORKSPACE.ownerUserId, WORKSPACE.id,
  );
  expect(restricted.status).toBe(200);
  expect((await restricted.json()).userAction.connections[0].candidates).toEqual([]);

  const result = await answer(fixture, planId, { expectedGeneration: paused.installPlan.generation, continue: true });
  expect(result.status).toBe(200);
  expect((await result.json()).installPlan.phase).toBe("planning");
  expect(fixture.getProviderBindingSet(fixture.capsules[0]!.id, "production")?.bindings).toEqual([
    { provider: CLOUDFLARE, moduleLocalName: "cloudflare", connectionId: personal.id },
  ]);
});

test("install attempts offer only the installer's Workspace connections (TASK-0118 P9.1-c)", async () => {
  const adminsConnection = { ...providerConnection(CLOUDFLARE, "conn_cloudflare_admin"), ownerAccountId: ADMIN_SUBJECT };
  const legacyConnection = { ...providerConnection(CLOUDFLARE, "conn_cloudflare_legacy") } as ProviderConnection & { ownerAccountId?: string };
  delete legacyConnection.ownerAccountId;
  const fixture = attemptFixture({
    providerConnections: [providerConnection(CLOUDFLARE, "conn_cloudflare01"), adminsConnection, legacyConnection],
  });
  fixture.operations.accountResources = {
    listConnections: async (owner) => ({ items: owner === ADMIN_SUBJECT ? [{
      ...adminsConnection, id: "conn_admin_personal", scope: "personal", workspaceId: undefined,
    }] : [] }),
    listUsage: async () => ({ items: [] }),
  };
  // The Workspace owner installs: only its own connection is offered. The
  // admin's row is not, nor a legacy row without a recorded owner, which
  // binding would refuse.
  const ownerPlan = await startAttempt(fixture);
  const ownerPaused = await reconcileUntilIdle(fixture, ownerPlan);
  expect(ownerPaused.userAction.connections[0].candidates.map((candidate: { id: string }) => candidate.id))
    .toEqual(["conn_cloudflare01"]);
  // A Workspace admin installs: the app will be the admin's, so only the
  // admin's own connection is offered.
  const adminPlan = await startAttempt(fixture, attemptBody({ capsuleName: "admins" }), "attempt-admin", ADMIN_SUBJECT);
  const adminPaused = await reconcileUntilIdle(fixture, adminPlan, ADMIN_SUBJECT);
  expect(adminPaused.userAction.connections[0].candidates.map((candidate: { id: string }) => candidate.id))
    .toEqual(["conn_cloudflare_admin"]);
});

test("Git install assigns a new UUID once per new attempt and preserves historical defaults on replay", async () => {
  const fixture = attemptFixture();
  const endpoint = "/api/v1/workspaces/ws_install/install-plans";
  const create = (body: unknown, key: string) => fixture.request(endpoint, "POST", body, { "idempotency-key": key });
  const source = attemptBody();
  const firstId = await startAttempt(fixture, source, "first-copy");
  const secondId = await startAttempt(fixture, source, "second-copy");
  const first = (await fixture.planStore.get(firstId))!;
  const second = (await fixture.planStore.get(secondId))!;
  expect(second.capsule.name).not.toBe(first.capsule.name);
  expect(second.source.name).toBe(first.source.name);
  const replay = await create(source, "first-copy");
  expect(replay.status).toBe(200);
  expect((await replay.json()).installPlan).toMatchObject({ id: firstId, capsule: first.capsule });
  expect((await create(attemptBody({ capsuleName: "example" }), "first-copy")).status).toBe(409);

  // An old record hashed the normalized repository-derived name, including
  // when the caller omitted it. Keep both the original id and original name.
  const legacyId = "gip_1234567890abcdef";
  const legacyCapsule = { name: "example", environment: "production" };
  const legacySource = { ...first.source, path: "./" };
  expect((await fixture.planStore.create({
    ...first, id: legacyId, source: legacySource, capsule: legacyCapsule,
    idempotencyKeyHash: await stableJsonDigest("old-default"),
    requestDigest: await stableJsonDigest({ mode: "attempt", source: legacySource, capsule: legacyCapsule, options: first.options }),
  }, first.workspaceManagementAuthority)).status).toBe("created");
  const legacyReplay = await create(source, "old-default");
  expect(legacyReplay.status).toBe(200);
  expect((await legacyReplay.json()).installPlan).toMatchObject({ id: legacyId, capsule: legacyCapsule });
  await startAttempt(fixture, attemptBody({ capsuleName: "example" }), "explicit-name");
  expect((await create(source, "explicit-name")).status).toBe(409);
});

test("install attempt pauses once for the whole sheet, auto-selects the only connection, and continues with transient values", async () => {
  const fixture = attemptFixture();
  const planId = await startAttempt(fixture);
  const started = await readPlan(fixture, planId);
  const generatedName = started.installPlan.capsule.name;
  expect(generatedName).toMatch(/^app-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u);
  expect(started).toMatchObject({
    installPlan: {
      mode: "attempt",
      phase: "syncing_source",
      capsule: { name: generatedName, environment: "production" },
      source: { name: "example", ref: "main", path: "." },
    },
    nextAction: "reconcile",
    userAction: { kind: "wait", phase: "syncing_source" },
  });
  expect(Date.parse(started.installPlan.expiresAt)).toBeGreaterThan(Date.now());

  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.installPlan).toMatchObject({
    phase: "awaiting_input",
    awaitingInput: "inputs",
    installModulePath: ".",
  });
  expect(fixture.sources[0]?.ownerCapsuleId)
    .toBe(deterministicCapsuleIdForPlan(planId));
  expect(paused.installPlan.attemptFacts).toBeUndefined();
  expect(paused.nextAction).toBe("none");
  expect(paused.links.reconcile).toBeUndefined();
  expect(paused.userAction).toEqual({
    kind: "provide_inputs",
    modulePath: ".",
    resources: [{ type: "cloudflare_workers_script", count: 1, allowed: true }],
    connections: [
      {
        provider: CLOUDFLARE,
        moduleLocalName: "cloudflare",
        candidates: [
          {
            id: "conn_cloudflare01",
            displayName: "conn_cloudflare01",
            status: "verified",
            scope: "workspace",
          },
        ],
        selectedConnectionId: "conn_cloudflare01",
        autoSelected: true,
      },
    ],
    interfaces: [],
    variables: [
      { name: "region", type: "string", required: true, sensitive: true },
    ],
    name: { current: generatedName, proposed: generatedName, conflict: false },
    missing: [],
  });
  // Nothing was created in the cloud ledger yet.
  expect(fixture.counts).toEqual({ source: 1, sync: 1, capsule: 0, plan: 0 });
  // The idle pause holds no lease and does not block Workspace management.
  expect(await fixture.planStore.hasWorkspaceManagementBlockers(WORKSPACE.id)).toBe(false);

  const renamed = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    capsuleName: "my-example",
  });
  expect(renamed.status).toBe(200);
  const renamedPayload = await renamed.json();
  expect(renamedPayload.installPlan).toMatchObject({
    phase: "awaiting_input",
    capsule: { name: "my-example" },
    source: { name: "example" },
    generation: paused.installPlan.generation + 1,
  });

  const stale = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: SECRET_VALUE },
  });
  expect(stale.status).toBe(409);
  expect((await stale.json()).error.code).toBe("install_plan_generation_conflict");

  const valuesWithoutContinue = await answer(fixture, planId, {
    expectedGeneration: renamedPayload.installPlan.generation,
    variables: { region: SECRET_VALUE },
  });
  expect(valuesWithoutContinue.status).toBe(400);

  const missingRequired = await answer(fixture, planId, {
    expectedGeneration: renamedPayload.installPlan.generation,
    continue: true,
  });
  expect(missingRequired.status).toBe(400);
  expect((await missingRequired.json()).error.details.reason).toBe("install_variable_required");
  expect(fixture.counts.capsule).toBe(0);

  const confirmed = await answer(fixture, planId, {
    expectedGeneration: renamedPayload.installPlan.generation,
    continue: true,
    variables: { region: SECRET_VALUE },
  });
  expect(confirmed.status).toBe(200);
  const confirmedText = await confirmed.text();
  expect(confirmedText).not.toContain(SECRET_VALUE);
  const planning = JSON.parse(confirmedText);
  expect(planning.installPlan.capsuleId).toBe(fixture.capsules[0]!.id);
  expect(planning.installPlan).toMatchObject({
    phase: "planning",
    options: {
      providerBindings: [
        {
          provider: CLOUDFLARE,
          moduleLocalName: "cloudflare",
          connectionId: "conn_cloudflare01",
        },
      ],
    },
  });
  // Once the Capsule exists the attempt can no longer expire.
  expect(planning.installPlan.expiresAt).toBeUndefined();
  const stored = await fixture.planStore.get(planId);
  expect(JSON.stringify(stored)).not.toContain(SECRET_VALUE);
  expect(stored?.transientVariableNames).toBeUndefined();
  expect(fixture.getInstallConfig(planning.installPlan.installConfigId)).toMatchObject({
    variableMapping: { region: SECRET_VALUE },
  });
  expect(fixture.capsules[0]).toMatchObject({ name: "my-example", status: "pending" });
  expect(fixture.getProviderBindingSet(fixture.capsules[0]!.id, "production")?.bindings)
    .toEqual([
      expect.objectContaining({ connectionId: "conn_cloudflare01" }),
    ]);

  // The coordinator enables polling for the Source it registered itself.
  expect(fixture.sources[0]?.autoSync).toBe(false);
  const reviewable = await reconcileUntilIdle(fixture, planId);
  expect(reviewable).toMatchObject({
    installPlan: { phase: "reviewable" },
    nextAction: "review_run",
    userAction: {
      kind: "review_run",
      planRunId: reviewable.installPlan.planRunId,
      capsuleId: reviewable.installPlan.capsuleId,
    },
  });
  expect(fixture.sources[0]?.autoSync).toBe(true);
  expect(fixture.sourcePatches).toEqual([
    { id: sourceIdForPlanId(planId), autoSync: true },
  ]);
  expect(JSON.stringify(reviewable)).not.toContain(SECRET_VALUE);
  expect(JSON.stringify(await fixture.planStore.get(planId))).not.toContain(SECRET_VALUE);
  expect(fixture.approvalCalls).toBe(0);
  expect(fixture.applyCalls).toBe(0);
});

const REQUIRED_STORAGE_INTERFACE: CapsuleRequiredInterface = {
  key: "storage",
  interface: { type: "example.storage", version: "1" },
  permissions: ["objects.read"],
  delivery: { type: "oauth2" },
};

function interfaceAttemptFixture(
  options: Parameters<typeof installFixture>[0] = {},
  requirements: readonly CapsuleRequiredInterface[] = [REQUIRED_STORAGE_INTERFACE],
) {
  return attemptFixture({
    ...options,
    installConfigs: [{
      ...defaultCapsuleInstallConfig(),
      requiredInterfaces: requirements,
    }],
  });
}

function addInterfaceProvider(
  fixture: ReturnType<typeof installFixture>,
  suffix: string,
  changes: Partial<Interface> = {},
  status: Capsule["status"] = "active",
) {
  const now = "2026-10-28T00:00:00.000Z";
  const capsuleId = `cap_provider${suffix}`;
  fixture.addCapsule({
    id: capsuleId,
    workspaceId: WORKSPACE.id,
    name: `provider-${suffix}`,
    environment: "production",
    sourceId: `src_provider${suffix}`,
    installConfigId: "cfg-provider",
    currentStateGeneration: 1,
    status,
    createdAt: now,
    updatedAt: now,
  });
  const candidate: Interface = {
    apiVersion: "takosumi/v1alpha1",
    kind: "Interface",
    metadata: {
      id: `if_provider${suffix}`,
      workspaceId: WORKSPACE.id,
      name: `Storage-${suffix}`,
      ownerRef: { kind: "Capsule", id: capsuleId },
      generation: 1,
      createdAt: now,
      updatedAt: now,
    },
    spec: {
      type: REQUIRED_STORAGE_INTERFACE.interface.type,
      version: "1",
      document: {},
      access: { visibility: "workspace" },
    },
    status: { phase: "Resolved", observedGeneration: 1, resolvedRevision: 1 },
    ...changes,
  };
  fixture.interfaceCandidates.push(candidate);
  return candidate;
}

test("install Interface choices do not grant a provider added after a zero-candidate sheet", async () => {
  const fixture = interfaceAttemptFixture();
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.userAction.interfaces).toEqual([{
    requirementKey: "storage",
    type: "example.storage",
    version: "1",
    permissions: ["objects.read"],
    candidates: [],
    choice: { kind: "later" },
    autoSelected: false,
  }]);
  expect(paused.userAction.missing).toEqual([]);
  expect((await fixture.planStore.get(planId))?.attemptFacts?.inputs?.autoInterfaceCandidates)
    .toEqual([{ requirementKey: "storage", candidateIds: [] }]);
  const provider = addInterfaceProvider(fixture, "one");
  const observed = await readPlan(fixture, planId);
  expect(observed.installPlan.generation).toBe(paused.installPlan.generation);
  expect(observed.userAction.interfaces[0]).toMatchObject({
    choice: { kind: "interface", interfaceId: provider.metadata.id },
    autoSelected: true,
  });
  const continued = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    observedInterfaces: [{ requirementKey: "storage", candidateIds: [] }],
    variables: { region: "eu" },
  });
  expect(continued.status).toBe(409);
  expect(fixture.interfaceLinks.size).toBe(0);
  const refreshed = await readPlan(fixture, planId);
  const confirmed = await answer(fixture, planId, {
    expectedGeneration: refreshed.installPlan.generation,
    continue: true,
    observedInterfaces: [{ requirementKey: "storage", candidateIds: [provider.metadata.id] }],
    variables: { region: "eu" },
  });
  expect(confirmed.status).toBe(200);
  expect((await confirmed.json()).installPlan.phase).toBe("planning");
  expect([...fixture.interfaceLinks.values()]).toMatchObject([{
    interfaceId: provider.metadata.id,
    selection: "auto_single",
    requirements: [REQUIRED_STORAGE_INTERFACE],
  }]);
});

test("install Interface candidates require exact type/version and another live Capsule in this Workspace", async () => {
  const fixture = interfaceAttemptFixture();
  const valid = addInterfaceProvider(fixture, "valid");
  addInterfaceProvider(fixture, "destroyed", {}, "destroyed");
  addInterfaceProvider(fixture, "version", { spec: { ...valid.spec, version: "2" } });
  addInterfaceProvider(fixture, "type", { spec: { ...valid.spec, type: "other.storage" } });
  addInterfaceProvider(fixture, "pending", {
    status: { ...valid.status, phase: "Pending" },
  });
  addInterfaceProvider(fixture, "foreign", {
    metadata: { ...valid.metadata, id: "if_foreign", workspaceId: "ws_other" },
  });
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.userAction.interfaces[0].candidates).toEqual([{
    id: valid.metadata.id,
    name: valid.metadata.name,
    capsuleId: valid.metadata.ownerRef.id,
    capsuleName: "provider-valid",
  }]);
  const own = fixture.interfaceCandidates.length;
  fixture.interfaceCandidates.push({
    ...valid,
    metadata: {
      ...valid.metadata,
      id: "if_self",
      ownerRef: { kind: "Capsule", id: `cap_${planId.replace(/[^A-Za-z0-9]/gu, "").slice(-16).padStart(16, "0")}` },
    },
  });
  const observed = await readPlan(fixture, planId);
  expect(observed.userAction.interfaces[0].candidates).toHaveLength(1);
  fixture.interfaceCandidates.splice(own);
});

test("private and uninstall-scheduled providers require an explicit live choice", async () => {
  const fixture = interfaceAttemptFixture();
  const privateProvider = addInterfaceProvider(fixture, "private", {
    spec: { type: "example.storage", version: "1", document: {}, access: { visibility: "private" } },
  });
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.userAction.interfaces[0]).toMatchObject({
    candidates: [{ id: privateProvider.metadata.id }], autoSelected: false,
  });
  expect(paused.userAction.interfaces[0].choice).toBeUndefined();
  expect(paused.userAction.missing).toEqual(["interfaces"]);
  const chosen = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    interfaceLinks: [{ requirementKey: "storage", choice: { kind: "interface", interfaceId: privateProvider.metadata.id } }],
  });
  expect(chosen.status).toBe(200);
  expect((await chosen.json()).userAction.missing).toEqual([]);
  const providerCapsule = fixture.capsules.find((capsule) => capsule.id === privateProvider.metadata.ownerRef.id)!;
  fixture.capsules[fixture.capsules.indexOf(providerCapsule)] = {
    ...providerCapsule,
    uninstall: {
      id: "uns_provider", revision: 1, phase: "scheduled",
      requestedAt: "2026-10-28T00:00:00.000Z",
      scheduledDestroyAt: "2026-10-29T00:00:00.000Z",
      previousStatus: "active",
    },
  };
  const refreshed = await readPlan(fixture, planId);
  expect(refreshed.userAction.interfaces[0].candidates).toEqual([]);
  fixture.capsules[fixture.capsules.indexOf(fixture.capsules.find((capsule) => capsule.id === providerCapsule.id)!)] = {
    ...providerCapsule, status: "uninstalled",
  };
  expect((await readPlan(fixture, planId)).userAction.interfaces[0].candidates).toEqual([]);
});

test("one provider cannot be selected for two requirements on the install sheet", async () => {
  const fixture = interfaceAttemptFixture({}, [
    REQUIRED_STORAGE_INTERFACE,
    { ...REQUIRED_STORAGE_INTERFACE, key: "archive" },
  ]);
  const provider = addInterfaceProvider(fixture, "one");
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.userAction.missing).toEqual(["interfaces"]);
  expect(paused.userAction.interfaces.map((row: { choice?: { kind: string } }) => row.choice?.kind))
    .toEqual(["interface", undefined]);
  const refused = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  expect(refused.status).toBe(409);
  expect((await refused.json()).error.details.reason).toBe("interface_choice_required");
  expect(fixture.counts.capsule).toBe(0);
  const explicit = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    interfaceLinks: [
      { requirementKey: "storage", choice: { kind: "interface", interfaceId: provider.metadata.id } },
      { requirementKey: "archive", choice: { kind: "interface", interfaceId: provider.metadata.id } },
    ],
    continue: true,
    variables: { region: "eu" },
  });
  expect(explicit.status).toBe(409);
  expect(fixture.counts.capsule).toBe(0);
});

test("install continues without a link for zero providers or an explicit later answer", async () => {
  for (const defer of [false, true]) {
    const fixture = interfaceAttemptFixture();
    if (defer) {
      addInterfaceProvider(fixture, "one");
      addInterfaceProvider(fixture, "two");
    }
    const planId = await startAttempt(fixture);
    const paused = await reconcileUntilIdle(fixture, planId);
    const confirmed = await answer(fixture, planId, {
      expectedGeneration: paused.installPlan.generation,
      ...(defer ? { interfaceLinks: [{ requirementKey: "storage", choice: { kind: "later" } }] } : {}),
      continue: true,
      variables: { region: "eu" },
    });
    expect(confirmed.status).toBe(200);
    expect((await confirmed.json()).installPlan).toMatchObject({
      phase: "planning",
      options: { interfaceLinks: [{ requirementKey: "storage", choice: { kind: "later" } }] },
    });
    expect(fixture.interfaceLinks.size).toBe(0);
    expect(fixture.interfaceLinkEnsureCalls).toBe(0);
  }
});

test("repository interface.consume requirements reach the install sheet and exact committed links", async () => {
  const base = defaultCapsuleInstallConfig();
  const fixture = attemptFixture({
    installConfigs: [{
      ...base,
      policy: {
        ...base.policy,
        repositoryInstallUx: {
          ...base.policy?.repositoryInstallUx,
          allowedInterfacePermissions: ["objects.read"],
          allowedInterfaceBindingProfiles: [{
            permissions: ["objects.read"],
            deliveryType: "oauth2",
          }],
        },
      },
    }],
    repositoryManifest: {
      status: "present",
      digest: `sha256:${"d".repeat(64)}`,
      document: {
        apiVersion: "takosumi.com/v2.1",
        kind: "Repository",
        install: {
          modules: {
            ".": {
              inputs: [],
              requires: [{ kind: "interface.consume", ...REQUIRED_STORAGE_INTERFACE }],
            },
          },
        },
      },
    },
    compatibilityRootProviderRequirements: [],
    providerConnections: [],
  });
  addInterfaceProvider(fixture, "manifest");
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.installPlan.diagnostic).toBeUndefined();
  expect(paused.userAction.interfaces[0]).toMatchObject({
    requirementKey: "storage",
    type: "example.storage",
    permissions: ["objects.read"],
    autoSelected: true,
  });
  const confirmed = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
  });
  expect(confirmed.status).toBe(200);
  const payload = await confirmed.json();
  expect(payload.installPlan.phase).toBe("planning");
  expect(fixture.getInstallConfig(payload.installPlan.installConfigId)?.requiredInterfaces)
    .toEqual([REQUIRED_STORAGE_INTERFACE]);
  expect([...fixture.interfaceLinks.values()]).toMatchObject([{
    interfaceId: "if_providermanifest",
    requirements: [REQUIRED_STORAGE_INTERFACE],
  }]);
});

test("legacy initial Interface choices fail before Capsule creation for unknown requirements or unavailable providers", async () => {
  for (const requirementKey of ["unknown", "storage"]) {
    const fixture = interfaceAttemptFixture();
    const created = await fixture.request(
      "/api/v1/workspaces/ws_install/install-plans",
      "POST",
      {
        ...createBody(),
        options: {
          interfaceLinks: [{ requirementKey, choice: { kind: "interface", interfaceId: "if_missing" } }],
        },
      },
      { "idempotency-key": "legacy-invalid-interface" },
    );
    expect(created.status).toBe(201);
    const planId = (await created.json()).installPlan.id;
    const failed = await reconcileUntilIdle(fixture, planId);
    expect(failed.installPlan.phase).toBe("failed");
    expect(failed.installPlan.diagnostic.code).toBe(requirementKey === "unknown"
      ? "interface_link_invalid"
      : "interface_candidate_unavailable");
    expect(fixture.counts.capsule).toBe(0);
  }
});

test("an initial Interface choice for a removed requirement is cleared when an attempt confirms its current sheet", async () => {
  const fixture = attemptFixture();
  const planId = await startAttempt(fixture, {
    ...attemptBody(),
    options: {
      interfaceLinks: [{ requirementKey: "removed", choice: { kind: "interface", interfaceId: "if_removed" } }],
    },
  });
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.userAction.interfaces).toEqual([]);
  const confirmed = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  expect(confirmed.status).toBe(200);
  expect((await confirmed.json()).installPlan.options.interfaceLinks).toEqual([]);
  expect(fixture.interfaceLinkEnsureCalls).toBe(0);
});

test("observed automatic Interface choices fence initial-zero providers that disappear, change, or become ambiguous", async () => {
  for (const change of ["removed", "replaced", "ambiguous"] as const) {
    const fixture = interfaceAttemptFixture();
    const planId = await startAttempt(fixture);
    const paused = await reconcileUntilIdle(fixture, planId);
    expect(paused.userAction.interfaces[0].choice).toEqual({ kind: "later" });
    const provider = addInterfaceProvider(fixture, "observed");
    const displayed = await readPlan(fixture, planId);
    expect(displayed.userAction.interfaces[0].autoSelected).toBe(true);
    expect(displayed.installPlan.generation).toBe(paused.installPlan.generation);
    const observedInterfaces = [{ requirementKey: "storage", candidateIds: [provider.metadata.id] }];
    if (change !== "ambiguous") fixture.interfaceCandidates.length = 0;
    if (change !== "removed") addInterfaceProvider(fixture, "new");
    const refused = await answer(fixture, planId, {
      expectedGeneration: displayed.installPlan.generation,
      observedInterfaces,
      continue: true,
      variables: { region: "eu" },
    });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe("interface_candidate_unavailable");
    expect(fixture.counts.capsule).toBe(0);
    const refreshed = await readPlan(fixture, planId);
    expect(refreshed.installPlan.generation).toBe(displayed.installPlan.generation + 1);
    expect(await fixture.planStore.get(planId)).not.toHaveProperty("observedInterfaces");
    expect((await fixture.planStore.get(planId))?.options).not.toHaveProperty("observedInterfaces");
    const confirmed = await answer(fixture, planId, {
      expectedGeneration: refreshed.installPlan.generation,
      ...(change === "ambiguous"
        ? {
            interfaceLinks: [{ requirementKey: "storage", choice: { kind: "later" } }],
            observedInterfaces,
          }
        : change === "replaced"
          ? { observedInterfaces: [{ requirementKey: "storage", candidateIds: ["if_providernew"] }] }
          : {}),
      continue: true,
      variables: { region: "eu" },
    });
    expect(confirmed.status).toBe(200);
    expect((await confirmed.json()).installPlan.phase).toBe("planning");
    expect(fixture.interfaceLinks.size).toBe(change === "replaced" ? 1 : 0);
  }
});

test("matching observed Interfaces remain automatic and explicit choices override stale observations", async () => {
  for (const explicit of [false, true]) {
    const fixture = interfaceAttemptFixture();
    if (!explicit) addInterfaceProvider(fixture, "current");
    const planId = await startAttempt(fixture);
    const paused = await reconcileUntilIdle(fixture, planId);
    const provider = explicit ? addInterfaceProvider(fixture, "current") : fixture.interfaceCandidates[0]!;
    const observedInterfaces = [{ requirementKey: "storage", candidateIds: [explicit ? "if_previous" : provider.metadata.id] }];
    if (explicit) addInterfaceProvider(fixture, "other");
    const confirmed = await answer(fixture, planId, {
      expectedGeneration: paused.installPlan.generation,
      ...(explicit
        ? { interfaceLinks: [{ requirementKey: "storage", choice: { kind: "interface", interfaceId: provider.metadata.id } }] }
        : {}),
      observedInterfaces,
      continue: true,
      variables: { region: "eu" },
    });
    expect(confirmed.status).toBe(200);
    const payload = await confirmed.json();
    expect(payload.installPlan.phase).toBe("planning");
    expect([...fixture.interfaceLinks.values()]).toMatchObject([{
      interfaceId: provider.metadata.id,
      selection: explicit ? "explicit" : "auto_single",
    }]);
    expect(payload.installPlan).not.toHaveProperty("observedInterfaces");
    expect(payload.installPlan.options).not.toHaveProperty("observedInterfaces");
    const stored = await fixture.planStore.get(planId);
    expect(stored).not.toHaveProperty("observedInterfaces");
    expect(stored?.options).not.toHaveProperty("observedInterfaces");
  }
});

test("install-time Interface links need the provider app's consent (explicit and auto_single)", async () => {
  const PROVIDER_OWNER = "acct_provider_owner";
  for (const providerCase of ["owned_unmanaged", "owned_managed", "unowned"] as const) {
    for (const explicit of [false, true]) {
      const fixture = interfaceAttemptFixture();
      const provider = addInterfaceProvider(fixture, "owned");
      // An explicit choice needs a second candidate, or the sheet auto-selects.
      if (explicit) addInterfaceProvider(fixture, "other");
      const providerCapsuleId = provider.metadata.ownerRef.id;
      const ownership = {
        capsuleId: providerCapsuleId, ownerAccountId: PROVIDER_OWNER, ownershipEpoch: 0,
        managementState: "active", managementEpoch: 0, storageRoot: `apps/${providerCapsuleId}`,
      } as const;
      const owned = providerCase !== "unowned";
      Object.assign(fixture.operations, {
        appOwnership: {
          getOwnership: async (id: string) => owned && id === providerCapsuleId ? ownership : undefined,
          readOwnershipFence: async (id: string) => ({
            schemaAvailable: true,
            ...(owned && id === providerCapsuleId ? { ownership } : {}),
          }),
          listMembers: async () => [],
        },
        appAccess: {
          // The installer is the Workspace owner; once the provider app has
          // an ownership row that grants nothing on it by itself.
          resolveAppAccess: async (accountId: string, capsuleId: string) => {
            if (!owned || capsuleId !== providerCapsuleId) return undefined;
            if (accountId === PROVIDER_OWNER) return { capsuleId, role: "owner", ownerAccountId: PROVIDER_OWNER, ownershipEpoch: 0 };
            return providerCase === "owned_managed" && accountId === WORKSPACE.ownerUserId
              ? { capsuleId, role: "member", ownerAccountId: PROVIDER_OWNER, ownershipEpoch: 0 }
              : undefined;
          },
          listAccessibleApps: async () => ({ apps: [] }),
        },
      });
      const planId = await startAttempt(fixture);
      const paused = await reconcileUntilIdle(fixture, planId);
      const confirmed = await answer(fixture, planId, {
        expectedGeneration: paused.installPlan.generation,
        ...(explicit
          ? { interfaceLinks: [{ requirementKey: "storage", choice: { kind: "interface", interfaceId: provider.metadata.id } }] }
          : {}),
        continue: true,
        variables: { region: "eu" },
      });
      expect(confirmed.status, `${providerCase} explicit=${explicit}`).toBe(200);
      expect((await confirmed.json()).installPlan.phase).toBe("planning");
      expect([...fixture.interfaceLinks.values()], `${providerCase} explicit=${explicit}`).toMatchObject([{
        interfaceId: provider.metadata.id,
        selection: explicit ? "explicit" : "auto_single",
        // Unowned providers keep the rollout fallback (the Workspace owner
        // may approve); owned providers need the installer's app role.
        state: providerCase === "owned_unmanaged" ? "pending_approval" : "active",
      }]);
    }
  }
});

test("observed Interface candidates are compared with the current sheet on submission", async () => {
  const fixture = interfaceAttemptFixture();
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  const provider = addInterfaceProvider(fixture, "appeared-after-sheet");
  const confirmed = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    observedInterfaces: [{ requirementKey: "storage", candidateIds: [provider.metadata.id] }],
    continue: true,
    variables: { region: "eu" },
  });
  expect(confirmed.status).toBe(200);
  expect((await confirmed.json()).installPlan.phase).toBe("planning");
  expect(fixture.interfaceLinks.size).toBe(1);
});

test("observed Interface input is bounded, unique, ids-only, and accepted only with continue", async () => {
  const fixture = interfaceAttemptFixture();
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  const observation = { requirementKey: "storage", candidateIds: ["if_observed"] };
  for (const body of [
    { observedInterfaces: [] },
    { continue: false, observedInterfaces: [observation] },
    { continue: true, observedInterfaces: "invalid" },
    { continue: true, observedInterfaces: [{ ...observation, permissions: ["admin"] }] },
    { continue: true, observedInterfaces: [{ ...observation, choice: { kind: "later" } }] },
    { continue: true, observedInterfaces: [observation, observation] },
    { continue: true, observedInterfaces: [{ ...observation, requirementKey: "unknown" }] },
    { continue: true, observedInterfaces: [{ ...observation, candidateIds: [""] }] },
    { continue: true, observedInterfaces: [{ ...observation, candidateIds: ["x".repeat(133)] }] },
    { continue: true, observedInterfaces: Array.from({ length: 101 }, (_, i) => ({ ...observation, requirementKey: `key${i}` })) },
  ]) {
    const response = await answer(fixture, planId, {
      expectedGeneration: paused.installPlan.generation,
      ...(body.continue ? { variables: { region: "eu" } } : {}),
      ...body,
    });
    expect(response.status).toBe(400);
  }
  expect((await fixture.planStore.get(planId))?.generation).toBe(paused.installPlan.generation);
  expect(fixture.counts.capsule).toBe(0);
  const forged = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    observedInterfaces: [observation],
    continue: true,
    variables: { region: "eu" },
  });
  expect(forged.status).toBe(409);
  expect((await forged.json()).error.code).toBe("interface_candidate_unavailable");
  expect(fixture.counts.capsule).toBe(0);
  expect(fixture.interfaceLinks.size).toBe(0);
});

test("a second Interface provider while paused removes auto-selection and requires a choice", async () => {
  const fixture = interfaceAttemptFixture();
  addInterfaceProvider(fixture, "one");
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.userAction.interfaces[0].autoSelected).toBe(true);
  addInterfaceProvider(fixture, "two");
  const observed = await readPlan(fixture, planId);
  expect(observed.userAction.interfaces[0].choice).toBeUndefined();
  expect(observed.userAction.missing).toEqual(["interfaces"]);
  const refused = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  expect(refused.status).toBe(409);
  expect(fixture.counts.capsule).toBe(0);
  const refreshed = await readPlan(fixture, planId);
  const later = await answer(fixture, planId, {
    expectedGeneration: refreshed.installPlan.generation,
    interfaceLinks: [{ requirementKey: "storage", choice: { kind: "later" } }],
  });
  expect(later.status).toBe(200);
  const answered = await later.json();
  expect(answered.userAction.missing).toEqual([]);
  const cleared = await answer(fixture, planId, {
    expectedGeneration: answered.installPlan.generation,
    interfaceLinks: [],
  });
  const clearedPayload = await cleared.json();
  expect(clearedPayload.userAction.missing).toEqual(["interfaces"]);
  expect(clearedPayload.installPlan.options.interfaceLinks).toEqual([]);
});

test("loss of the paused sheet's sole Interface provider returns 409 once and refreshes choices without a stuck attempt", async () => {
  for (const replace of [false, true]) {
    const fixture = interfaceAttemptFixture();
    addInterfaceProvider(fixture, "one");
    const planId = await startAttempt(fixture);
    const paused = await reconcileUntilIdle(fixture, planId);
    expect(paused.userAction.interfaces[0].autoSelected).toBe(true);
    expect((await fixture.planStore.get(planId))?.attemptFacts?.inputs?.autoInterfaceCandidates)
      .toEqual([{ requirementKey: "storage", candidateIds: ["if_providerone"] }]);
    expect(paused.installPlan.attemptFacts).toBeUndefined();
    fixture.interfaceCandidates.length = 0;
    if (replace) addInterfaceProvider(fixture, "replacement");
    const freshRead = await readPlan(fixture, planId);
    expect(freshRead.installPlan.generation).toBe(paused.installPlan.generation);
    const refused = await answer(fixture, planId, {
      expectedGeneration: paused.installPlan.generation,
      continue: true,
      variables: { region: "eu" },
    });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe("interface_candidate_unavailable");
    expect(fixture.counts.capsule).toBe(0);
    const refreshed = await readPlan(fixture, planId);
    expect(refreshed.installPlan.generation).toBe(paused.installPlan.generation + 1);
    expect(refreshed.userAction.interfaces[0].choice).toEqual(replace
      ? { kind: "interface", interfaceId: "if_providerreplacement" }
      : { kind: "later" });
    const confirmed = await answer(fixture, planId, {
      expectedGeneration: refreshed.installPlan.generation,
      continue: true,
      variables: { region: "eu" },
    });
    expect(confirmed.status).toBe(200);
    expect((await confirmed.json()).installPlan.phase).toBe("planning");
    expect(fixture.interfaceLinks.size).toBe(replace ? 1 : 0);
  }
});

test("an unobserved provider appearing after a zero-candidate sheet cannot be auto-selected", async () => {
  const fixture = interfaceAttemptFixture();
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.userAction.interfaces[0].choice).toEqual({ kind: "later" });
  addInterfaceProvider(fixture, "appeared");
  const refused = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  expect(refused.status).toBe(409);
  expect((await refused.json()).error.code).toBe("interface_candidate_unavailable");
  expect(fixture.counts.capsule).toBe(0);
});

test("v75 D1 install sheet offers no link and permits configure-later before Capsule creation", async () => {
  const { InterfaceService } = await import("../../../../core/domains/interfaces/service.ts");
  const { createD1InterfaceStores } = await import("../../../../core/domains/interfaces/d1_stores.ts");
  const { ensureD1OpenTofuLedgerSchema } = await import("../../../../worker/src/d1_opentofu_store.ts");
  const { SqliteFakeD1 } = await import("../../../helpers/deploy-control/sqlite_fake_d1.ts");
  const db = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(db, { throughMigrationVersion: 75 });
  const stores = createD1InterfaceStores(db);
  const service = new InterfaceService({ stores });

  for (const explicit of [false, true]) {
    const fixture = interfaceAttemptFixture();
    const provider = addInterfaceProvider(fixture, explicit ? "explicit" : "later");
    await stores.interfaces.create(provider);
    Object.assign(fixture.operations.interfaces!, {
      listInterfaceLinkCandidates: service.listInterfaceLinkCandidates.bind(service),
      interfaceLinksAvailable: service.interfaceLinksAvailable.bind(service),
      ensureCapsuleInterfaceLinks: service.ensureCapsuleInterfaceLinks.bind(service),
    });
    const planId = await startAttempt(fixture);
    const paused = await reconcileUntilIdle(fixture, planId);
    expect(paused.userAction.interfaces).toEqual([expect.objectContaining({
      requirementKey: "storage",
      candidates: [],
      choice: { kind: "later" },
      linkStoreUnavailable: true,
    })]);
    const confirmed = await answer(fixture, planId, {
      expectedGeneration: paused.installPlan.generation,
      ...(explicit ? {
        interfaceLinks: [{ requirementKey: "storage", choice: { kind: "interface", interfaceId: provider.metadata.id } }],
      } : {
        interfaceLinks: [{ requirementKey: "storage", choice: { kind: "later" } }],
      }),
      continue: true,
      variables: { region: "eu" },
    });
    if (explicit) {
      expect(confirmed.status).toBe(409);
      expect((await confirmed.json()).error.code).toBe("interface_candidate_unavailable");
      expect(fixture.counts.capsule).toBe(0);
    } else {
      expect(confirmed.status).toBe(200);
      expect((await confirmed.json()).installPlan.phase).toBe("planning");
      expect(fixture.counts.capsule).toBe(1);
      expect(fixture.interfaceLinkEnsureCalls).toBe(0);
    }
    expect(await db.prepare("select name from sqlite_master where type='table' and name='interface_links'").first()).toBeNull();
  }
});

test("an explicit later answer overrides a vanished automatic Interface provider", async () => {
  const fixture = interfaceAttemptFixture();
  addInterfaceProvider(fixture, "one");
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  fixture.interfaceCandidates.length = 0;
  const confirmed = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    interfaceLinks: [{ requirementKey: "storage", choice: { kind: "later" } }],
    continue: true,
    variables: { region: "eu" },
  });
  expect(confirmed.status).toBe(200);
  expect((await confirmed.json()).installPlan.phase).toBe("planning");
  expect(fixture.interfaceLinks.size).toBe(0);
});

test("Interface answers reject extra authority and revalidate selected provider availability on continue", async () => {
  const fixture = interfaceAttemptFixture();
  const provider = addInterfaceProvider(fixture, "one");
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  for (const interfaceLinks of [
    [{ requirementKey: "unknown", choice: { kind: "later" } }],
    [{ requirementKey: "storage", choice: { kind: "interface", interfaceId: provider.metadata.id, permissions: ["admin"] } }],
    [{ requirementKey: "storage", choice: { kind: "later", token: "secret" } }],
    [{ requirementKey: "storage", choice: { kind: "later" } }, { requirementKey: "storage", choice: { kind: "later" } }],
  ]) {
    expect((await answer(fixture, planId, {
      expectedGeneration: paused.installPlan.generation,
      interfaceLinks,
    })).status).toBe(400);
  }
  const selected = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    interfaceLinks: [{ requirementKey: "storage", choice: { kind: "interface", interfaceId: provider.metadata.id } }],
  });
  expect(selected.status).toBe(200);
  const selectedPayload = await selected.json();
  fixture.interfaceCandidates.length = 0;
  const refused = await answer(fixture, planId, {
    expectedGeneration: selectedPayload.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  expect(refused.status).toBe(409);
  expect((await refused.json()).error.code).toBe("interface_candidate_unavailable");
  expect(fixture.counts.capsule).toBe(0);
});

test("lost Interface link acknowledgement reconciles the committed Capsule and frozen sole provider once", async () => {
  const fixture = interfaceAttemptFixture({ loseInterfaceLinkAckOnce: true });
  const provider = addInterfaceProvider(fixture, "one");
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  const confirmed = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  expect(confirmed.status).toBe(200);
  const pending = await confirmed.json();
  expect(pending.installPlan.phase).toBe("creating_capsule");
  expect(pending.installPlan.autoSelectedInterfaceKeys).toBeUndefined();
  expect(pending.installPlan.implicitInterfaceKeys).toEqual(["storage"]);
  expect(fixture.interfaceLinks.size).toBe(1);
  addInterfaceProvider(fixture, "two");
  const reviewable = await reconcileUntilIdle(fixture, planId);
  expect(reviewable.installPlan.phase).toBe("reviewable");
  expect(fixture.counts.capsule).toBe(1);
  expect(fixture.interfaceLinkEnsureCalls).toBe(2);
  expect([...fixture.interfaceLinks.values()]).toMatchObject([{
    interfaceId: provider.metadata.id,
    selection: "auto_single",
  }]);
});

test("Interface link creation refuses a superseded install claim at its final write fence", async () => {
  const fixture = interfaceAttemptFixture();
  addInterfaceProvider(fixture, "one");
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  fixture.setBeforeInterfaceLinkWrite(async () => {
    const current = (await fixture.planStore.get(planId))!;
    const at = new Date(Date.now() + GIT_INSTALL_PLAN_RECONCILE_LEASE_MS + 1_000).toISOString();
    const result = await fixture.planStore.transitionUnleased({
      id: current.id,
      expectedGeneration: current.generation,
      expectedPhase: current.phase,
      at,
      plan: { ...current, generation: current.generation + 1, phase: "failed", updatedAt: at },
    });
    expect(result.status).toBe("updated");
  });
  const response = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  expect(response.status).toBe(409);
  expect(fixture.counts.capsule).toBe(1);
  expect(fixture.interfaceLinks.size).toBe(0);
});

test("Interface link creation rechecks the original Workspace epoch at its final write fence", async () => {
  const fixture = interfaceAttemptFixture();
  addInterfaceProvider(fixture, "one");
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  fixture.setBeforeInterfaceLinkWrite(async () => { await fixture.drainAndResume(); });
  const response = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  expect(response.status).toBe(200);
  expect((await response.json()).installPlan.phase).toBe("creating_capsule");
  expect(fixture.counts.capsule).toBe(1);
  expect(fixture.interfaceLinks.size).toBe(0);
});

test("provider loss or a sibling link after Capsule creation fails permanently", async () => {
  for (const failure of ["provider_gone", "sibling_conflict"] as const) {
    const fixture = interfaceAttemptFixture();
    const provider = addInterfaceProvider(fixture, "one");
    const planId = await startAttempt(fixture);
    const paused = await reconcileUntilIdle(fixture, planId);
    fixture.setBeforeInterfaceLinkWrite(async () => {
      if (failure === "provider_gone") {
        fixture.interfaceCandidates.length = 0;
      } else {
        const capsuleId = `cap_${planId.replace(/[^A-Za-z0-9]/gu, "").slice(-16).padStart(16, "0")}`;
        fixture.interfaceLinks.set(`${capsuleId}:archive`, {
          requirementKey: "archive", interfaceId: provider.metadata.id,
          selection: "explicit", capsuleId,
          requirements: [REQUIRED_STORAGE_INTERFACE], revoked: false,
        });
      }
    });
    const response = await answer(fixture, planId, {
      expectedGeneration: paused.installPlan.generation,
      continue: true,
      variables: { region: "eu" },
    });
    expect(response.status).toBe(200);
    const failed = await response.json();
    expect(failed.installPlan.phase).toBe("failed");
    expect(failed.installPlan.diagnostic?.code).toBe("interface_link_unavailable");
    expect(fixture.counts.capsule).toBe(1);
    const ensureCalls = fixture.interfaceLinkEnsureCalls;
    const again = await readPlan(fixture, planId);
    expect(again.installPlan.phase).toBe("failed");
    expect(fixture.interfaceLinkEnsureCalls).toBe(ensureCalls);
  }
});

test("discard retries link revocation after Capsule commit and before the first revoke", async () => {
  const fixture = interfaceAttemptFixture({ failInterfaceRevokeOnce: true });
  addInterfaceProvider(fixture, "one");
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  const reviewable = await reconcileUntilIdle(fixture, planId);
  expect(fixture.interfaceLinks.size).toBe(1);
  const interrupted = await discard(fixture, planId, reviewable.installPlan.generation);
  expect(interrupted.status).toBe(500);
  expect([...fixture.interfaceLinks.values()].every((link) => link.revoked)).toBe(false);
  expect(fixture.capsules.find((capsule) => capsule.id === reviewable.installPlan.capsuleId)?.status).toBe("destroyed");
  await fixture.beginDrain();
  const current = await fixture.planStore.get(planId);
  const retried = await discard(fixture, planId, current!.generation);
  expect(retried.status).toBe(200);
  expect((await retried.json()).installPlan.phase).toBe("discarded");
  expect(fixture.abandonedCapsules).toHaveLength(1);
  expect([...fixture.interfaceLinks.values()].every((link) => link.revoked)).toBe(true);
});

test("discard before any Capsule exists skips Interface revocation", async () => {
  const fixture = attemptFixture({ compatibilityReportLevel: "unsupported" });
  const planId = await startAttempt(fixture);
  const failed = await reconcileUntilIdle(fixture, planId);
  expect(failed.installPlan.phase).toBe("failed");
  const discarded = await discard(fixture, planId, failed.installPlan.generation);
  expect(discarded.status).toBe(200);
  expect((await discarded.json()).installPlan.phase).toBe("discarded");
  expect(fixture.counts.capsule).toBe(0);
});

test("a confirming exact provider binding rejects a changed sole automatic candidate", async () => {
  const fixture = attemptFixture();
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.userAction.connections[0]).toMatchObject({ selectedConnectionId: "conn_cloudflare01", autoSelected: true });
  fixture.operations.connections.listProviderConnections = async () => [providerConnection(CLOUDFLARE, "conn_cloudflare02")];
  const response = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation, continue: true,
    variables: { region: "https://example.previous-account.workers.dev" },
    providerBindings: [{ provider: CLOUDFLARE, moduleLocalName: "cloudflare", connectionId: "conn_cloudflare01" }],
  });
  expect(response.status).toBe(409);
  expect(fixture.counts.capsule).toBe(0);
  expect((await fixture.planStore.get(planId))!.options.providerBindings).toBeUndefined();
});

test("install defaults to the connection matching the known runtime-input release line", async () => {
  const provider = "registry.terraform.io/tako0614/takoform";
  const binding = {
    provider,
    moduleLocalName: "takoform",
  };
  const legacy: ProviderConnection = {
    ...providerConnection(provider, "conn_takoformLegacy"),
    credentialRecipe: {
      id: "takoform", authMode: "token",
      runtimeInputs: {
        contract: "takosumi.provider-runtime-inputs/v1",
        nonceArgument: "runtime_input_nonce",
        mapArgument: "runtime_inputs",
        minimumProviderVersion: "4.0.0",
      },
    },
  };
  const current: ProviderConnection = {
    ...providerConnection(provider, "conn_takoformCurrent"),
    credentialRecipe: {
      id: "takoform", authMode: "host-v2-worker-token",
      runtimeInputs: {
        contract: "takosumi.provider-runtime-inputs/v2",
        nonceArgument: "runtime_input_nonce",
        mapArgument: "runtime_inputs",
        minimumProviderVersion: "5.0.0",
        target: { argument: "runtime_input_resource", moduleOutput: "worker_version_name" },
      },
    },
  };
  const fixture = attemptFixture({
    installConfigs: [{
      ...defaultCapsuleInstallConfig(),
      runtimeBindingMaterialization: {
        contract: "takosumi.runtime-binding-profile/v2",
        generatedSecrets: [{ binding: "FIXTURE_ENCRYPTION_KEY", bytes: 32, encoding: "hex" }],
      },
    }],
    compatibilityRootProviderRequirements: [{
      source: provider,
      moduleLocalName: binding.moduleLocalName,
      version: "5.0.0",
      credentialRequired: true,
    }],
    compatibilityResources: [],
    providerConnections: [legacy, current],
  });
  const planId = await startAttempt(fixture, attemptBody({ capsuleName: "example" }));
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.userAction.connections[0]).toMatchObject({
    candidates: [{ id: current.id }, { id: legacy.id }],
    selectedConnectionId: current.id,
    autoSelected: true,
  });

  fixture.operations.connections.listProviderConnections = async () => [legacy];
  expect((await readPlan(fixture, planId)).userAction).toMatchObject({
    missing: ["connections"],
    connections: [{ candidates: [{ id: legacy.id }], autoSelected: false }],
  });

  fixture.operations.connections.listProviderConnections = async () => [
    legacy, current, providerConnection(provider, "conn_takoformUnknown"),
  ];
  expect((await readPlan(fixture, planId)).userAction.connections[0].selectedConnectionId).toBeUndefined();

  const explicit = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    providerBindings: [{ ...binding, connectionId: legacy.id }],
  });
  expect(explicit.status).toBe(200);
  expect((await explicit.json()).userAction.connections[0]).toMatchObject({
    selectedConnectionId: legacy.id,
    autoSelected: false,
  });
  expect(fixture.counts.capsule).toBe(0);
});

test("install attempt asks for connections when no single candidate exists and validates answers", async () => {
  const fixture = attemptFixture({
    providerConnections: [
      providerConnection(CLOUDFLARE, "conn_cloudflare01"),
      providerConnection(CLOUDFLARE, "conn_cloudflare02"),
    ],
  });
  const planId = await startAttempt(fixture, attemptBody({ capsuleName: "example" }));
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.userAction).toMatchObject({
    kind: "provide_inputs",
    connections: [
      {
        provider: CLOUDFLARE,
        autoSelected: false,
        candidates: [{ id: "conn_cloudflare01" }, { id: "conn_cloudflare02" }],
      },
    ],
    missing: ["connections"],
  });
  expect(paused.userAction.connections[0].selectedConnectionId).toBeUndefined();

  const notReady = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: SECRET_VALUE },
  });
  expect(notReady.status).toBe(409);
  expect((await notReady.json()).error.details.reason).toBe("provider_connection_required");

  const wrongTuple = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    providerBindings: [
      {
        provider: CLOUDFLARE,
        moduleLocalName: "other",
        connectionId: "conn_cloudflare02",
      },
    ],
  });
  expect(wrongTuple.status).toBe(400);

  const chosen = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    providerBindings: [
      {
        provider: CLOUDFLARE,
        moduleLocalName: "cloudflare",
        connectionId: "conn_cloudflare02",
      },
    ],
  });
  expect(chosen.status).toBe(200);
  const chosenPayload = await chosen.json();
  expect(chosenPayload.userAction).toMatchObject({
    connections: [{ selectedConnectionId: "conn_cloudflare02", autoSelected: false }],
    missing: [],
  });

  // Another app already uses the proposed name: the sheet reports it.
  fixture.addCapsule({
    id: "cap_existing00000001",
    workspaceId: WORKSPACE.id,
    projectId: "prj_default_ws_install",
    name: "example",
    slug: "example",
    environment: "production",
    sourceId: "src_other",
    installConfigId: "cfg-default-opentofu-capsule",
    installingPrincipalId: WORKSPACE.ownerUserId,
    currentStateGeneration: 1,
    status: "active",
    createdAt: WORKSPACE.createdAt,
    updatedAt: WORKSPACE.createdAt,
  });
  const conflicted = await readPlan(fixture, planId);
  expect(conflicted.userAction).toMatchObject({
    name: { current: "example", proposed: expect.stringMatching(/^app-[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/u), conflict: true },
    missing: ["name"],
  });
  expect((await readPlan(fixture, planId)).userAction.name).toEqual(conflicted.userAction.name);
  const refused = await answer(fixture, planId, {
    expectedGeneration: chosenPayload.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  expect(refused.status).toBe(409);
  expect((await refused.json()).error.details.reason).toBe("capsule_name_conflict");
  expect(fixture.counts.capsule).toBe(0);
});

test("install attempt asks to choose among scanned modules and restarts analysis for the choice", async () => {
  const takoform = "registry.opentofu.org/tako0614/takoform";
  const fixture = attemptFixture({
    repositoryManifest: repositoryManifest(["apps/a", "apps/a-unscanned"], "apps/a"),
    repositoryModules: {
      status: "ready",
      scopePath: ".",
      modules: [
        {
          path: "apps/a",
          providerPackages: [
            { source: CLOUDFLARE },
            { source: takoform, version: "4.1.0" },
          ],
          rootProviderRequirements: [],
        },
        {
          path: "apps/b",
          providerPackages: [{ source: takoform, version: "5.0.0" }],
          rootProviderRequirements: [],
        },
      ],
    },
  });
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.installPlan).toMatchObject({
    phase: "awaiting_input",
    awaitingInput: "module",
  });
  expect(paused.userAction).toEqual({
    kind: "choose_module",
    modules: [
      {
        path: "apps/a",
        providers: [CLOUDFLARE, takoform],
        providerVersions: { [takoform]: "4.1.0" },
        recommended: true,
      },
      {
        path: "apps/b",
        providers: [takoform],
        providerVersions: { [takoform]: "5.0.0" },
      },
    ],
  });
  expect(fixture.compatibilityMutationCount).toBe(0);

  const continueEarly = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
  });
  expect(continueEarly.status).toBe(409);

  const missing = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    modulePath: "apps/missing",
  });
  expect(missing.status).toBe(400);
  expect((await missing.json()).error.code).toBe("install_module_unavailable");

  const chosen = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    modulePath: "apps/b",
  });
  expect(chosen.status).toBe(200);
  const chosenPayload = await chosen.json();
  expect(chosenPayload).toMatchObject({
    installPlan: { phase: "compiling_install", options: { modulePath: "apps/b" } },
    nextAction: "reconcile",
    userAction: { kind: "wait" },
  });
  const analyzed = await reconcileUntilIdle(fixture, planId);
  expect(analyzed.installPlan).toMatchObject({
    phase: "awaiting_input",
    awaitingInput: "inputs",
    installModulePath: "apps/b",
  });
  expect(analyzed.userAction).toMatchObject({ kind: "provide_inputs", modulePath: "apps/b" });
});

test("install attempt JSON projects manifest input editability without changing stored facts", async () => {
  const base = repositoryManifest(["."]);
  if (base.status !== "present") throw new Error("expected manifest fixture");
  const fixture = attemptFixture({
    repositoryManifest: { ...base, document: { ...base.document, install: {
      modules: { ".": { inputs: [
        { name: "managed_name", type: "string", source: { kind: "capsule_name" }, label: { en: "Managed" } },
        { name: "user_setting", type: "string", source: { kind: "user" }, required: true, label: { en: "User" } },
      ] } },
    } } },
    providerConnections: [], compatibilityResources: [], compatibilityRootProviderRequirements: [],
    compatibilityRootModuleVariableDeclarations: [
      { name: "managed_name", type: "string", hasDefault: true },
      { name: "user_setting", type: "string", hasDefault: false },
    ],
  });
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.userAction.kind).toBe("provide_inputs");
  const stored = (await fixture.planStore.get(planId))!;
  const captured = JSON.stringify(stored.attemptFacts);
  expect(stored.attemptFacts?.inputs?.variables.every(x => x.userEditable === undefined)).toBe(true);
  const response = await fixture.request(`/api/v1/install-plans/${planId}`);
  expect(response.status).toBe(200);
  const payload = await response.json();
  expect(payload.userAction.variables).toEqual([
    expect.objectContaining({ name: "managed_name", userEditable: false, derivedDefault: "capsule_name" }),
    expect.objectContaining({ name: "user_setting", userEditable: true, required: true }),
  ]);
  expect(payload.installPlan.attemptFacts).toBeUndefined();
  expect(JSON.stringify((await fixture.planStore.get(planId))?.attemptFacts)).toBe(captured);
  const snapshot = await fixture.operations.getSourceSnapshot(stored.sourceSnapshotId!);
  const readSnapshot = fixture.operations.getSourceSnapshot;
  fixture.operations.getSourceSnapshot = async () => {
    throw new OpenTofuControllerError("not_found", "missing snapshot fixture");
  };
  const missingSnapshot = await fixture.request(`/api/v1/install-plans/${planId}`);
  expect(missingSnapshot.status).toBe(200);
  expect((await missingSnapshot.json()).userAction.variables.every((x: { userEditable?: boolean }) => x.userEditable === undefined)).toBe(true);
  fixture.operations.getSourceSnapshot = async () => { throw new Error("fixture snapshot read unavailable"); };
  await expect(userActionFor(fixture.operations, stored)).rejects.toThrow("fixture snapshot read unavailable");
  fixture.operations.getSourceSnapshot = readSnapshot;
  for (const wrongSnapshot of [
    { ...snapshot, id: "snapshot_other" },
    { ...snapshot, sourceId: "source_other" },
    { ...snapshot, workspaceId: "workspace_other" },
    { ...snapshot, repositoryManifest: { status: "absent" as const } },
  ]) {
    const projected = await userActionFor({ ...fixture.operations, getSourceSnapshot: async () => wrongSnapshot }, stored);
    expect(projected.kind).toBe("provide_inputs");
    if (projected.kind !== "provide_inputs") throw new Error("expected inputs");
    expect(projected.variables.every(x => x.userEditable === undefined)).toBe(true);
    expect(projected.variables[0]?.derivedDefault).toBe("capsule_name");
  }
  for (const legacy of [
    { ...stored, sourceSnapshotId: undefined },
    { ...stored, installModulePath: "other" },
  ]) {
    const projected = await userActionFor(fixture.operations, legacy);
    expect(projected.kind).toBe("provide_inputs");
    if (projected.kind !== "provide_inputs") throw new Error("expected inputs");
    expect(projected.variables.every(x => x.userEditable === undefined)).toBe(true);
  }
  expect(JSON.stringify(stored.attemptFacts)).toBe(captured);
});

test("public URL presentation uses accepted endpoint roles and exact compiler names without persisting proposed values", async () => {
  const base = repositoryManifest(["."]);
  if (base.status !== "present") throw new Error("expected manifest fixture");
  for (const source of ["capsule_name", "workspace_scoped_capsule_name"] as const) {
    const fixture = attemptFixture({
      repositoryManifest: { ...base, document: { ...base.document, install: { modules: { ".": {
        inputs: [
          { name: "service_identifier", type: "string", source: { kind: source }, role: "service_name", label: { en: "Name" } },
          { name: "visible_address", type: "string", source: { kind: "user" }, format: "cloudflare-workers-url", required: true, label: { en: "URL" } },
        ], requires: [{ kind: "http.endpoint", deliver: { variables: { url: "visible_address" } } }],
      } } } } },
      providerConnections: [], compatibilityResources: [], compatibilityRootProviderRequirements: [],
      compatibilityRootModuleVariableDeclarations: [
        { name: "service_identifier", type: "string", hasDefault: true },
        { name: "visible_address", type: "string", hasDefault: false },
      ],
    });
    const appName = "a".repeat(60);
    const id = await startAttempt(fixture, attemptBody({ capsuleName: appName }));
    const paused = await reconcileUntilIdle(fixture, id);
    expect(paused.userAction).toMatchObject({ kind: "provide_inputs" });
    const expected = "a".repeat(48) + (source === "workspace_scoped_capsule_name" ? "-ws-ins" : "");
    expect(paused.userAction.variables.find((entry: { name: string }) => entry.name === "visible_address")).toMatchObject({
      format: "cloudflare-workers-url", userEditable: true,
      publicEndpoint: { serviceNameVariable: "service_identifier", serviceNameSource: source, suggestedName: expected },
    });
    const stored = (await fixture.planStore.get(id))!;
    expect(JSON.stringify(stored.attemptFacts)).not.toContain("suggestedName");
    const missing = await userActionFor({ ...fixture.operations, getSourceSnapshot: async () => {
      throw new OpenTofuControllerError("not_found", "missing fixture snapshot");
    } }, stored);
    if (missing.kind !== "provide_inputs") throw new Error("expected inputs");
    expect(missing.variables.every((entry) => entry.publicEndpoint === undefined)).toBe(true);
    const renamed = await answer(fixture, id, { expectedGeneration: paused.installPlan.generation, capsuleName: "renamed" });
    expect(renamed.status).toBe(200);
    expect((await renamed.json()).userAction.variables.find((entry: { name: string }) => entry.name === "visible_address").publicEndpoint.suggestedName)
      .toBe("renamed" + (source === "workspace_scoped_capsule_name" ? "-ws-ins" : ""));
  }
});

test("install attempt with a repository manifest pauses after manifest analysis and creates from the reviewed preview", async () => {
  const fixture = attemptFixture({
    repositoryManifest: repositoryManifest(["."]),
    providerConnections: [],
    compatibilityRootProviderRequirements: [],
  });
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.installPlan).toMatchObject({
    phase: "awaiting_input",
    awaitingInput: "inputs",
    installModulePath: ".",
    compatibilityReportId: expect.any(String),
  });
  expect(paused.userAction).toMatchObject({
    kind: "provide_inputs",
    connections: [],
    variables: [],
    missing: [],
  });
  const unknown = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { undeclared: "value" },
  });
  expect(unknown.status).toBe(400);
  expect((await unknown.json()).error.details.reason).toBe("install_variable_unknown");
  const confirmed = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
  });
  expect(confirmed.status).toBe(200);
  expect((await confirmed.json()).installPlan.phase).toBe("planning");
  const reviewable = await reconcileUntilIdle(fixture, planId);
  expect(reviewable.installPlan.phase).toBe("reviewable");
  expect(fixture.counts).toEqual({ source: 1, sync: 1, capsule: 1, plan: 1 });
});

async function expireStoredAttempt(
  fixture: ReturnType<typeof installFixture>,
  planId: string,
): Promise<number> {
  const stored = (await fixture.planStore.get(planId))!;
  const expired = await fixture.planStore.transitionUnleased({
    id: planId,
    expectedGeneration: stored.generation,
    expectedPhase: stored.phase,
    plan: {
      ...stored,
      generation: stored.generation + 1,
      expiresAt: new Date(Date.now() - 1_000).toISOString(),
    },
    at: new Date().toISOString(),
  });
  expect(expired.status).toBe("updated");
  return stored.generation + 1;
}

async function reachReviewable(
  fixture: ReturnType<typeof installFixture>,
  planId: string,
) {
  const paused = await reconcileUntilIdle(fixture, planId);
  const confirmed = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  expect(confirmed.status).toBe(200);
  const reviewable = await reconcileUntilIdle(fixture, planId);
  expect(reviewable.installPlan.phase).toBe("reviewable");
  return reviewable;
}

test("GET and open listing reconstruct a committed attempt review without Plan or Apply", async () => {
  const fixture = attemptFixture();
  const planId = await startAttempt(fixture, attemptBody({ capsuleName: "example" }));
  const reviewable = await reachReviewable(fixture, planId);
  const before = fixture.mutationCount();
  const generation = reviewable.installPlan.generation;
  const first = await readPlan(fixture, planId);
  const second = await readPlan(fixture, planId);
  const listing = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans?open=1",
  );
  const listed = (await listing.json()).installPlans[0];
  for (const response of [first, second, listed]) {
    expect(response).toMatchObject({
      installPlan: { id: planId, phase: "reviewable", generation },
      nextAction: "review_run",
      reviewSummary: {
        modulePath: ".",
        appName: "example",
        environment: "production",
        connections: [{
          provider: CLOUDFLARE,
          moduleLocalName: "cloudflare",
          connectionId: "conn_cloudflare01",
          displayName: "conn_cloudflare01",
          autoSelected: true,
        }],
        settings: [{ name: "region", sensitive: true, set: true }],
      },
    });
    expect(JSON.stringify(response)).not.toContain('"eu"');
    expect(response.reviewSummary.settings[0].value).toBeUndefined();
    expect(response.installPlan).not.toHaveProperty("autoSelectedProviderBindings");
  }
  expect(fixture.mutationCount()).toBe(before);
  expect(fixture.approvalCalls).toBe(0);
  expect(fixture.applyCalls).toBe(0);
  expect((await fixture.planStore.get(planId))?.generation).toBe(generation);
});

test("committed review preserves an explicit connection and never guesses a legacy selection", async () => {
  const fixture = attemptFixture();
  const planId = await startAttempt(fixture, {
    ...attemptBody(),
    options: {
      providerBindings: [{ provider: CLOUDFLARE, moduleLocalName: "cloudflare", connectionId: "conn_cloudflare01" }],
    },
  });
  await reachReviewable(fixture, planId);
  const stored = (await fixture.planStore.get(planId))!;
  const { autoSelectedProviderBindings, ...legacy } = stored;
  expect(autoSelectedProviderBindings).toEqual([]);
  expect((await readPlan(fixture, planId)).reviewSummary.connections[0].autoSelected).toBe(false);

  const updated = await fixture.planStore.transitionUnleased({
    id: planId,
    expectedGeneration: stored.generation,
    expectedPhase: stored.phase,
    plan: { ...legacy, generation: stored.generation + 1 },
    at: new Date().toISOString(),
  });
  expect(updated.status).toBe("updated");
  expect((await readPlan(fixture, planId)).reviewSummary.connections[0].autoSelected).toBeNull();
});

test("a pre-commit provider refusal re-evaluates automatic connections and retains explicit ones", async () => {
  const takoform = "registry.terraform.io/tako0614/takoform";
  const explicit = providerConnection(takoform, "conn_takoform01");
  const previous = providerConnection(CLOUDFLARE, "conn_cloudflare01");
  const replacement = providerConnection(CLOUDFLARE, "conn_cloudflare02");
  const explicitBinding = { provider: takoform, moduleLocalName: "takoform", connectionId: explicit.id };
  const fixture = attemptFixture({
    providerConnections: [previous, explicit],
    compatibilityRootProviderRequirements: [
      { source: CLOUDFLARE, moduleLocalName: "cloudflare", credentialRequired: true },
      { source: takoform, moduleLocalName: "takoform", credentialRequired: true },
    ],
  });
  const planId = await startAttempt(fixture, {
    ...attemptBody(),
    options: { providerBindings: [explicitBinding] },
  });
  const paused = await reconcileUntilIdle(fixture, planId);
  const validate = fixture.operations.validateCapsuleConfigurationProviderBindings;
  fixture.operations.validateCapsuleConfigurationProviderBindings = async () => {
    throw new OpenTofuControllerError("failed_precondition", "The fixture rejected provider preflight before commit");
  };
  const refused = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  expect(refused.status).toBe(200);
  const resumed = await refused.json();
  expect(resumed.installPlan).toMatchObject({
    phase: "awaiting_input", diagnostic: { code: "provider_binding_invalid" },
    options: { providerBindings: expect.arrayContaining([
      { provider: CLOUDFLARE, moduleLocalName: "cloudflare", connectionId: previous.id },
      explicitBinding,
    ]) },
  });
  expect(fixture.counts.capsule).toBe(0);
  expect(fixture.counts.plan).toBe(0);

  fixture.operations.validateCapsuleConfigurationProviderBindings = validate;
  fixture.operations.connections.listProviderConnections = async () => [replacement, explicit];
  expect((await readPlan(fixture, planId)).userAction.connections).toEqual(expect.arrayContaining([
    expect.objectContaining({ provider: CLOUDFLARE, selectedConnectionId: replacement.id, autoSelected: true }),
    expect.objectContaining({ provider: takoform, selectedConnectionId: explicit.id, autoSelected: false }),
  ]));
  const retried = await answer(fixture, planId, {
    expectedGeneration: resumed.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  expect(retried.status).toBe(200);
  await reconcileUntilIdle(fixture, planId);
  expect((await readPlan(fixture, planId)).reviewSummary.connections).toEqual(expect.arrayContaining([
    expect.objectContaining({ provider: CLOUDFLARE, connectionId: replacement.id, autoSelected: true }),
    expect.objectContaining({ ...explicitBinding, autoSelected: false }),
  ]));
  expect(fixture.counts.capsule).toBe(1);
  expect(fixture.counts.plan).toBe(1);
  expect(fixture.applyCalls).toBe(0);
});

test("committed review resolves only selected personal connections owned by the app owner", async () => {
  const fixture = attemptFixture();
  const planId = await startAttempt(fixture);
  const reviewable = await reachReviewable(fixture, planId);
  const capsuleIndex = fixture.capsules.findIndex((capsule) => capsule.id === reviewable.installPlan.capsuleId);
  fixture.capsules[capsuleIndex] = { ...fixture.capsules[capsuleIndex]!, ownerAccountId: "tsub_app_owner" };
  fixture.operations.connections.listProviderConnections = async () => [];
  const reads: string[] = [];
  fixture.operations.getConnection = async (id) => {
    reads.push(id);
    return { ...providerConnection(CLOUDFLARE, id), workspaceId: undefined,
      ownerAccountId: "tsub_app_owner", displayName: "Owner's cloud" };
  };
  const before = fixture.mutationCount();
  const reopened = await readPlan(fixture, planId, ADMIN_SUBJECT);
  expect(reopened.reviewSummary.connections[0].displayName).toBe("Owner's cloud");
  expect(reads).toEqual(["conn_cloudflare01"]);
  for (const change of ["foreign", "unavailable", "epoch", "transfer"] as const) {
    fixture.operations.getConnection = async (id) => {
      if (change === "unavailable") throw new Error("optional connection label unavailable");
      if (change === "epoch") fixture.capsules[capsuleIndex] = {
        ...fixture.capsules[capsuleIndex]!, ownershipEpoch: (fixture.capsules[capsuleIndex]!.ownershipEpoch ?? 0) + 1,
      };
      if (change === "transfer") fixture.capsules[capsuleIndex] = {
        ...fixture.capsules[capsuleIndex]!, ownerAccountId: "tsub_new_owner",
      };
      return { ...providerConnection(CLOUDFLARE, id), workspaceId: undefined,
        ownerAccountId: change === "foreign" ? "tsub_foreign" : "tsub_app_owner", displayName: "Do not disclose" };
    };
    const unavailable = await readPlan(fixture, planId);
    expect(unavailable.reviewSummary.connections[0].displayName).toBe("conn_cloudflare01");
    expect(JSON.stringify(unavailable)).not.toContain("Do not disclose");
  }
  expect(fixture.mutationCount()).toBe(before);
  expect((await fixture.planStore.get(planId))?.generation).toBe(reviewable.installPlan.generation);
});

test("committed review resolves selected Interface names without reading unrelated Interfaces", async () => {
  const fixture = interfaceAttemptFixture();
  const selected = addInterfaceProvider(fixture, "named");
  const planId = await startAttempt(fixture);
  await reachReviewable(fixture, planId);
  const reads: string[] = [];
  fixture.operations.interfaces!.get = async (id) => { reads.push(id); return selected; };
  const before = fixture.mutationCount();
  const reopened = await readPlan(fixture, planId);
  expect(reopened.reviewSummary.interfaces[0]).toMatchObject({
    choice: { kind: "interface", interfaceId: selected.metadata.id },
    displayName: selected.metadata.name,
  });
  expect(reads).toEqual([selected.metadata.id]);
  fixture.operations.interfaces!.get = async () => ({ ...selected,
    metadata: { ...selected.metadata, workspaceId: "ws_foreign", name: "Foreign label" },
  });
  const foreign = await readPlan(fixture, planId);
  expect(foreign.reviewSummary.interfaces[0].displayName).toBeUndefined();
  expect(JSON.stringify(foreign)).not.toContain("Foreign label");
  expect(fixture.mutationCount()).toBe(before);
});

for (const failure of ["config", "base", "bindings", "connections", "interface"] as const) {
  test(`committed review omits only unavailable ${failure} data when a supporting read fails`, async () => {
    const fixture = interfaceAttemptFixture();
    const selected = addInterfaceProvider(fixture, "named");
    const planId = await startAttempt(fixture, attemptBody({ capsuleName: "example" }));
    const reviewable = await reachReviewable(fixture, planId);
    const getConfig = fixture.operations.capsules.getInstallConfig;
    fixture.operations.interfaces!.get = async () => selected;
    const unavailable = async () => { throw new Error("supporting read unavailable"); };
    if (failure === "config" || failure === "base") {
      fixture.operations.capsules.getInstallConfig = async (id) => {
        if (id === (failure === "config" ? reviewable.installPlan.installConfigId : reviewable.installPlan.installConfigBaseId)) return unavailable();
        return getConfig(id);
      };
    }
    if (failure === "bindings") fixture.operations.capsules.getProviderBindingSetByCapsule = unavailable;
    if (failure === "connections") fixture.operations.connections.listProviderConnections = unavailable;
    if (failure === "interface") fixture.operations.interfaces!.get = unavailable;
    const before = fixture.mutationCount();
    const reopened = await readPlan(fixture, planId);
    expect(reopened.installPlan).toMatchObject({ phase: "reviewable", generation: reviewable.installPlan.generation });
    expect(reopened.reviewSummary.appName).toBe("example");
    expect(reopened.reviewSummary.settings).toEqual(failure === "config" ? [] : [{ name: "region", sensitive: true, set: true }]);
    expect(reopened.reviewSummary.connections).toHaveLength(failure === "bindings" ? 0 : 1);
    expect(reopened.reviewSummary.interfaces[0].displayName).toBe(failure === "interface" ? undefined : selected.metadata.name);
    const listing = await fixture.request("/api/v1/workspaces/ws_install/install-plans?open=1");
    expect(listing.status).toBe(200);
    expect((await listing.json()).installPlans[0].reviewSummary).toEqual(reopened.reviewSummary);
    expect(fixture.mutationCount()).toBe(before);
    expect(fixture.approvalCalls).toBe(0);
    expect(fixture.applyCalls).toBe(0);
  });
}

test("GET reopens a committed public repository setting from the exact reviewed config", async () => {
  const publicUrl = "https://app.example.test";
  const fixture = attemptFixture({
    repositoryManifest: {
      status: "present",
      digest: `sha256:${"d".repeat(64)}`,
      document: {
        apiVersion: "takosumi.com/v2.1",
        kind: "Repository",
        install: { modules: { ".": { inputs: [{
          name: "public_url",
          source: { kind: "user" },
          type: "string",
          required: true,
          label: { ja: "公開URL", en: "Public URL" },
        }] } } },
      },
    },
    providerConnections: [],
    compatibilityRootProviderRequirements: [],
    compatibilityRootModuleVariableDeclarations: [
      { name: "public_url", type: "string", hasDefault: false },
    ],
  });
  const planId = await startAttempt(fixture, attemptBody({ capsuleName: "example" }));
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.userAction).toMatchObject({
    kind: "provide_inputs",
    variables: [{ name: "public_url", sensitive: false, required: true }],
  });
  const confirmed = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { public_url: publicUrl },
  });
  expect(confirmed.status).toBe(200);
  const planning = await confirmed.json();
  expect(planning.installPlan.phase).toBe("planning");
  expect(planning.reviewSummary.settings).toEqual([{
    name: "public_url", type: "string", required: true,
    sensitive: false, set: true, value: publicUrl,
  }]);
  expect(fixture.getInstallConfig(planning.installPlan.installConfigId)?.variableMapping)
    .toMatchObject({ public_url: publicUrl });
  const baseConfig = fixture.getInstallConfig(planning.installPlan.installConfigBaseId);
  expect(baseConfig?.variableMapping).toEqual({});
  expect(baseConfig?.variablePresentation ?? []).toEqual([]);
  expect(JSON.stringify(await fixture.planStore.get(planId))).not.toContain(publicUrl);
  const reviewable = await reconcileUntilIdle(fixture, planId);
  expect(reviewable.installPlan.phase).toBe("reviewable");
  const before = fixture.mutationCount();
  const reopened = await readPlan(fixture, planId);
  expect(reopened.reviewSummary).toMatchObject({
    modulePath: ".", appName: "example", environment: "production",
    settings: [{ name: "public_url", sensitive: false, set: true, value: publicUrl }],
  });
  expect(fixture.mutationCount()).toBe(before);
  expect((await fixture.planStore.get(planId))?.generation)
    .toBe(reviewable.installPlan.generation);
  expect(fixture.approvalCalls).toBe(0);
  expect(fixture.applyCalls).toBe(0);
});

test("discarding an attempt abandons its never-applied Capsule and retires its Source", async () => {
  const fixture = attemptFixture();
  const planId = await startAttempt(fixture);
  const reviewable = await reachReviewable(fixture, planId);
  expect(fixture.sources[0]?.autoSync).toBe(true);

  expect((await discard(fixture, planId, undefined)).status).toBe(400);
  const stale = await discard(fixture, planId, reviewable.installPlan.generation - 1);
  expect(stale.status).toBe(409);
  expect((await stale.json()).error.code).toBe("install_plan_generation_conflict");
  // A Workspace admin who did not start the attempt cannot answer or discard it.
  expect((await discard(fixture, planId, reviewable.installPlan.generation, ADMIN_SUBJECT)).status)
    .toBe(403);
  expect(
    (await answer(fixture, planId, { expectedGeneration: 0 }, ADMIN_SUBJECT)).status,
  ).toBe(403);
  expect((await readPlan(fixture, planId, ADMIN_SUBJECT)).installPlan.id).toBe(planId);
  expect((await fixture.planStore.get(planId))?.generation).toBe(
    reviewable.installPlan.generation,
  );

  const discarded = await discard(fixture, planId, reviewable.installPlan.generation);
  expect(discarded.status).toBe(200);
  expect(await discarded.json()).toMatchObject({
    installPlan: {
      phase: "discarded",
      generation: reviewable.installPlan.generation + 1,
      diagnostic: { code: "install_attempt_discarded" },
    },
    nextAction: "none",
    userAction: { kind: "none" },
  });
  expect(fixture.abandonedCapsules).toEqual([reviewable.installPlan.capsuleId]);
  expect(fixture.capsules.find((capsule) => capsule.id === reviewable.installPlan.capsuleId)?.status).toBe("destroyed");
  const attemptSourceId = sourceIdForPlanId(planId);
  expect(fixture.deletedSources).toEqual([attemptSourceId]);
  expect(fixture.sources).toEqual([]);
  expect(fixture.sourcePatches).toEqual([{ id: attemptSourceId, autoSync: true }]);
  expect(await fixture.planStore.hasWorkspaceManagementBlockers(WORKSPACE.id)).toBe(false);

  // Discard is idempotent once terminal.
  const again = await discard(fixture, planId, 0);
  expect(again.status).toBe(200);
  expect((await again.json()).installPlan.phase).toBe("discarded");
});

test("refused discards write nothing, legacy plans are discarded only before their app, and applied attempts leave the open list", async () => {
  const fixture = attemptFixture();
  const planId = await startAttempt(fixture);
  const reviewable = await reachReviewable(fixture, planId);
  fixture.applyCapsule(reviewable.installPlan.capsuleId);
  const refused = await discard(fixture, planId, reviewable.installPlan.generation);
  expect(refused.status).toBe(409);
  expect((await refused.json()).error.code).toBe("install_attempt_applied");
  const afterRefusal = (await fixture.planStore.get(planId))!;
  expect(afterRefusal.phase).toBe("reviewable");
  expect(afterRefusal.generation).toBe(reviewable.installPlan.generation);
  expect(await fixture.planStore.hasWorkspaceManagementBlockers(WORKSPACE.id)).toBe(false);
  expect(fixture.abandonedCapsules).toEqual([]);
  const listed = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans?open=1",
  );
  expect((await listed.json()).installPlans).toEqual([]);

  const legacy = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({ providerBindings: [] }),
    { "idempotency-key": "legacy-not-discardable" },
  );
  const legacyPlan = (await legacy.json()).installPlan;
  const legacyAnswer = await answer(fixture, legacyPlan.id, {
    expectedGeneration: legacyPlan.generation,
    capsuleName: "renamed",
  });
  expect(legacyAnswer.status).toBe(409);
  expect((await legacyAnswer.json()).error.code).toBe("install_plan_not_attempt");
  // Before its app exists the legacy plan is listed and only its creator
  // discards it.
  const listedLegacy = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans?open=1",
  );
  expect((await listedLegacy.json()).installPlans.map(
    (entry: { installPlan: { id: string } }) => entry.installPlan.id,
  )).toEqual([legacyPlan.id]);
  const foreignDiscard = await discard(fixture, legacyPlan.id, legacyPlan.generation, ADMIN_SUBJECT);
  expect(foreignDiscard.status).toBe(403);
  const legacyDiscard = await discard(fixture, legacyPlan.id, legacyPlan.generation);
  expect(legacyDiscard.status).toBe(200);
  expect((await legacyDiscard.json()).installPlan).toMatchObject({
    phase: "discarded",
    generation: legacyPlan.generation + 1,
    diagnostic: { code: "install_plan_discarded" },
  });
  expect(fixture.abandonedCapsules).toEqual([]);
  const repeated = await discard(fixture, legacyPlan.id, legacyPlan.generation + 1);
  expect(repeated.status).toBe(200);
  expect((await repeated.json()).installPlan.phase).toBe("discarded");

  // Once a legacy plan recorded its app, the app page owns it.
  const withApp = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({ capsuleName: "with-app", providerBindings: [] }),
    { "idempotency-key": "legacy-with-app" },
  );
  const withAppPlan = (await fixture.planStore.get((await withApp.json()).installPlan.id))!;
  const recordedAt = new Date().toISOString();
  expect((await fixture.planStore.transitionUnleased({
    id: withAppPlan.id,
    expectedGeneration: withAppPlan.generation,
    expectedPhase: withAppPlan.phase,
    plan: {
      ...withAppPlan,
      generation: withAppPlan.generation + 1,
      phase: "planning",
      capsuleId: deterministicCapsuleIdForPlan(withAppPlan.id),
      updatedAt: recordedAt,
    },
    at: recordedAt,
  })).status).toBe("updated");
  const refusedWithApp = await discard(fixture, withAppPlan.id, withAppPlan.generation + 1);
  expect(refusedWithApp.status).toBe(409);
  expect((await refusedWithApp.json()).error.code).toBe("install_plan_not_attempt");
  expect((await fixture.planStore.get(withAppPlan.id))?.phase).toBe("planning");
});

test("installing the same Git address creates a distinct Source per app", async () => {
  const fixture = attemptFixture({
    repositoryModules: {
      status: "ready",
      scopePath: ".",
      modules: [
        { path: ".", providerPackages: [], rootProviderRequirements: [] },
        { path: "infra", providerPackages: [], rootProviderRequirements: [] },
      ],
    },
  });
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  const attemptSourceId = sourceIdForPlanId(planId);
  expect(paused.installPlan).toMatchObject({
    sourceId: attemptSourceId,
  });
  // A second install of the same Git address gets its own Source and owner.
  const legacy = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    createBody({
      providerBindings: [],
      capsuleName: "legacy-app",
      modulePath: "infra",
    }),
    { "idempotency-key": "legacy-shares-source" },
  );
  const legacyId = (await legacy.json()).installPlan.id as string;
  const matched = await fixture.reconcile(legacyId);
  const legacySourceId = sourceIdForPlanId(legacyId);
  expect(legacySourceId).not.toBe(attemptSourceId);
  expect((await matched.json()).installPlan.sourceId).toBe(legacySourceId);
  expect(fixture.sources.map((source) => source.id)).toEqual([
    attemptSourceId,
    legacySourceId,
  ]);
  expect(fixture.sources.map((source) => source.ownerCapsuleId)).toEqual([
    deterministicCapsuleIdForPlan(planId),
    deterministicCapsuleIdForPlan(legacyId),
  ]);
  expect(fixture.sourceInventoryReads).toBe(0);
  expect(fixture.runInventoryReads).toBe(0);

  const legacyReviewable = await reconcileUntilIdle(fixture, legacyId);
  expect(legacyReviewable.installPlan).toMatchObject({
    phase: "reviewable",
    sourceId: legacySourceId,
  });
});

test("reads never settle an expired or epoch-changed attempt; only the creator's write discards it", async () => {
  const fixture = attemptFixture();
  const planId = await startAttempt(fixture, attemptBody({ capsuleName: "example" }));
  const adminPlanId = await startAttempt(
    fixture,
    attemptBody({ capsuleName: "admin-app" }),
    "attempt-admin",
    ADMIN_SUBJECT,
  );
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.installPlan.phase).toBe("awaiting_input");
  const generation = await expireStoredAttempt(fixture, planId);
  const mutationsBefore = fixture.mutationCount();
  const effectsBefore = JSON.stringify([
    fixture.abandonedCapsules,
    fixture.deletedSources,
    fixture.sourcePatches,
  ]);

  for (const subject of [VIEWER_SUBJECT, ADMIN_SUBJECT, WORKSPACE.ownerUserId]) {
    const read = await readPlan(fixture, planId, subject);
    expect(read).toMatchObject({
      installPlan: { phase: "awaiting_input", generation },
      invalidated: "install_attempt_expired",
      nextAction: "none",
      userAction: { kind: "retry", code: "install_attempt_expired", restart: true },
    });
    expect(read.links.reconcile).toBeUndefined();
  }
  const ownerList = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans?open=1",
  );
  const ownerItems = (await ownerList.json()).installPlans;
  expect(ownerItems.map((item: { installPlan: { id: string } }) => item.installPlan.id))
    .toEqual([planId]);
  expect(ownerItems[0].invalidated).toBe("install_attempt_expired");
  const adminList = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans?open=1",
    "GET",
    undefined,
    {},
    ADMIN_SUBJECT,
  );
  expect((await adminList.json()).installPlans.map(
    (item: { installPlan: { id: string } }) => item.installPlan.id,
  )).toEqual([adminPlanId]);
  const reconciled = await fixture.reconcile(planId);
  expect((await reconciled.json()).invalidated).toBe("install_attempt_expired");
  expect((await fixture.planStore.get(planId))?.generation).toBe(generation);
  expect(fixture.mutationCount()).toBe(mutationsBefore);
  expect(JSON.stringify([
    fixture.abandonedCapsules,
    fixture.deletedSources,
    fixture.sourcePatches,
  ])).toBe(effectsBefore);

  // Only the creator's own write cleans up.
  const answered = await answer(fixture, planId, {
    expectedGeneration: generation,
    capsuleName: "too-late",
  });
  expect(answered.status).toBe(409);
  expect((await answered.json()).error).toMatchObject({
    code: "install_attempt_invalid",
    details: { reason: "install_attempt_expired" },
  });
  expect(await readPlan(fixture, planId, VIEWER_SUBJECT)).toMatchObject({
    installPlan: {
      phase: "discarded",
      diagnostic: { code: "install_attempt_expired" },
      capsule: { name: "example" },
    },
    userAction: { kind: "none" },
  });
  expect(fixture.deletedSources).toContain(sourceIdForPlanId(planId));
});

test("an attempt with a Capsule never expires", async () => {
  const fixture = attemptFixture();
  const planId = await startAttempt(fixture);
  const reviewable = await reachReviewable(fixture, planId);
  expect(reviewable.installPlan.expiresAt).toBeUndefined();
  const generation = await expireStoredAttempt(fixture, planId);
  for (const subject of [VIEWER_SUBJECT, WORKSPACE.ownerUserId]) {
    const read = await readPlan(fixture, planId, subject);
    expect(read.invalidated).toBeUndefined();
    expect(read.userAction).toMatchObject({ kind: "review_run" });
  }
  const listed = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans?open=1",
  );
  expect((await listed.json()).installPlans.map(
    (item: { installPlan: { id: string } }) => item.installPlan.id,
  )).toEqual([planId]);
  expect((await fixture.planStore.get(planId))?.generation).toBe(generation);
  expect(fixture.abandonedCapsules).toEqual([]);
});

test("an idle attempt does not block Workspace management; after a drain reads only report it and the creator's answer discards it", async () => {
  const fixture = attemptFixture();
  const planId = await startAttempt(fixture, attemptBody({ capsuleName: "example" }));
  // An attempt with coordinator work pending is still a blocker.
  expect(await fixture.planStore.hasWorkspaceManagementBlockers(WORKSPACE.id)).toBe(true);
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.installPlan.phase).toBe("awaiting_input");
  expect(await fixture.planStore.hasWorkspaceManagementBlockers(WORKSPACE.id)).toBe(false);

  await fixture.beginDrain();
  const viewed = await readPlan(fixture, planId, VIEWER_SUBJECT);
  expect(viewed).toMatchObject({
    installPlan: { phase: "awaiting_input", generation: paused.installPlan.generation },
    invalidated: "workspace_management_changed",
    userAction: { kind: "retry", code: "workspace_management_changed", restart: true },
  });
  expect((await fixture.planStore.get(planId))?.generation).toBe(
    paused.installPlan.generation,
  );
  const refused = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    capsuleName: "renamed",
  });
  expect(refused.status).toBe(409);
  expect((await refused.json()).error).toMatchObject({
    code: "install_attempt_invalid",
    details: { reason: "workspace_management_changed" },
  });
  expect((await readPlan(fixture, planId)).installPlan).toMatchObject({
    phase: "discarded",
    diagnostic: { code: "workspace_management_changed" },
    capsule: { name: "example" },
  });
  expect(fixture.counts.capsule).toBe(0);
});

test("the store admission fence refuses answers after an epoch change even when the route read looked current", async () => {
  for (const body of [
    { capsuleName: "renamed" },
    { continue: true, variables: { region: "eu" } },
  ]) {
    const fixture = attemptFixture({ staleManagementCapture: true });
    const planId = await startAttempt(fixture, attemptBody({ capsuleName: "example" }));
    const paused = await reconcileUntilIdle(fixture, planId);
    expect(paused.installPlan.phase).toBe("awaiting_input");
    await fixture.beginDrain();
    // The stale capture hides the drain from the route's read-only check.
    expect((await readPlan(fixture, planId)).invalidated).toBeUndefined();
    const refused = await answer(fixture, planId, {
      expectedGeneration: paused.installPlan.generation,
      ...body,
    });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error).toMatchObject({
      code: "install_attempt_invalid",
      details: { reason: "workspace_management_admission_conflict" },
    });
    expect((await fixture.planStore.get(planId))).toMatchObject({
      phase: "discarded",
      diagnostic: { code: "workspace_management_changed" },
      capsule: { name: "example" },
    });
    expect(fixture.counts.capsule).toBe(0);
    expect(await fixture.planStore.hasWorkspaceManagementBlockers(WORKSPACE.id)).toBe(false);
  }
});

test("a confirming request whose creation acknowledgement is lost accepts only the same values and adopts the committed Capsule", async () => {
  const fixture = attemptFixture({ loseAckOnce: ["capsule"] });
  const planId = await startAttempt(fixture, attemptBody({ capsuleName: "example" }));
  const paused = await reconcileUntilIdle(fixture, planId);
  const lost = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: SECRET_VALUE },
  });
  expect(lost.status).toBe(200);
  const lostText = await lost.text();
  expect(lostText).not.toContain(SECRET_VALUE);
  expect(lostText).not.toContain("super-secret-mutation-value");
  const lostPayload = JSON.parse(lostText);
  expect(lostPayload.installPlan).toMatchObject({
    phase: "awaiting_input",
    awaitingInput: "inputs",
    diagnostic: { code: "install_inputs_resubmission_required" },
  });
  // A Capsule may exist, so this pause never expires.
  expect(lostPayload.installPlan.expiresAt).toBeUndefined();
  expect(lostPayload.userAction.resubmitVariables).toEqual(["region"]);
  expect(JSON.stringify(await fixture.planStore.get(planId))).not.toContain(SECRET_VALUE);
  expect(fixture.counts.capsule).toBe(1);

  // A reconcile without the values never re-creates authority.
  const reconciled = await fixture.reconcile(planId);
  expect((await reconciled.json()).installPlan.phase).toBe("awaiting_input");
  for (const change of [
    { capsuleName: "renamed" },
    { capsuleName: "renamed", continue: true, variables: { region: SECRET_VALUE } },
    {
      providerBindings: [
        { provider: CLOUDFLARE, moduleLocalName: "cloudflare", connectionId: "conn_cloudflare01" },
      ],
    },
    { continue: true },
  ]) {
    const refused = await answer(fixture, planId, {
      expectedGeneration: lostPayload.installPlan.generation,
      ...change,
    });
    expect(refused.status).toBe(409);
    expect((await refused.json()).error.code).toBe("install_inputs_resubmission_only");
  }
  expect((await fixture.planStore.get(planId))?.generation).toBe(
    lostPayload.installPlan.generation,
  );

  const resubmitted = await answer(fixture, planId, {
    expectedGeneration: lostPayload.installPlan.generation,
    continue: true,
    variables: { region: SECRET_VALUE },
  });
  expect(resubmitted.status).toBe(200);
  expect((await resubmitted.json()).installPlan).toMatchObject({
    phase: "planning",
    capsuleId: fixture.capsules[0]!.id,
    capsule: { name: "example" },
  });
  expect(fixture.counts.capsule).toBe(1);
  expect(JSON.stringify(await fixture.planStore.get(planId))).not.toContain(SECRET_VALUE);
});

test("legacy reviewed-preflight rows keep their previous lifecycle across a lost acknowledgement", async () => {
  const fixture = installFixture({ loseAckOnce: ["capsule"] });
  const preflight = fixture.seedPreflight({
    variableDeclarations: [{ name: "region", type: "string", hasDefault: false }],
  });
  const body = {
    ...createBody({ modulePath: ".", providerBindings: [] }),
    preflight,
    variables: { region: SECRET_VALUE },
  };
  const first = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    body,
    { "idempotency-key": "preflight-lost-ack" },
  );
  expect(first.status).toBe(201);
  const firstPayload = await first.json();
  expect(firstPayload).toMatchObject({
    installPlan: { phase: "creating_capsule" },
    nextAction: "reconcile",
    userAction: { kind: "wait", phase: "creating_capsule" },
  });
  expect(firstPayload.installPlan.mode).toBeUndefined();
  expect(JSON.stringify(firstPayload)).not.toContain(SECRET_VALUE);
  const planId = firstPayload.installPlan.id as string;

  const lost = await fixture.reconcile(planId);
  expect(lost.status).toBe(202);
  const lostPayload = await lost.json();
  expect(lostPayload).toMatchObject({
    installPlan: {
      phase: "creating_capsule",
      diagnostic: { code: "install_plan_reconcile_retryable" },
    },
    nextAction: "reconcile",
  });
  expect(JSON.stringify(lostPayload)).not.toContain(SECRET_VALUE);
  expect((await fixture.planStore.get(planId))?.initialVariables).toEqual({
    region: SECRET_VALUE,
  });

  const recovered = await fixture.reconcile(planId);
  expect((await recovered.json()).installPlan.phase).toBe("planning");
  expect(fixture.counts.capsule).toBe(1);
  expect((await fixture.planStore.get(planId))?.initialVariables).toBeUndefined();
  expect(fixture.getInstallConfig(fixture.capsules[0]!.installConfigId)).toMatchObject({
    variableMapping: { region: SECRET_VALUE },
  });
});

test("a reviewed-preflight install left retrying a name conflict ends failed on its next reconcile", async () => {
  const fixture = installFixture();
  const preflight = fixture.seedPreflight({
    variableDeclarations: [{ name: "region", type: "string", hasDefault: false }],
  });
  const created = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    {
      ...createBody({ modulePath: ".", providerBindings: [] }),
      preflight,
      variables: { region: SECRET_VALUE },
    },
    { "idempotency-key": "preflight-name-conflict" },
  );
  expect(created.status).toBe(201);
  const planId = (await created.json()).installPlan.id as string;
  // Another live app already uses the name in this Workspace and environment.
  fixture.addCapsule({
    id: "cap_live_example",
    workspaceId: WORKSPACE.id,
    projectId: `prj_default_${WORKSPACE.id}`,
    name: "example",
    slug: "example",
    environment: "production",
    sourceId: "src_live_example",
    installConfigId: "icfg_live_example",
    installingPrincipalId: WORKSPACE.ownerUserId,
    currentStateGeneration: 1,
    status: "active",
    createdAt: WORKSPACE.createdAt,
    updatedAt: WORKSPACE.createdAt,
  });
  // The row as an earlier release left it: lease-free in `creating_capsule`,
  // with the store's conflict recorded as retryable.
  const stored = (await fixture.planStore.get(planId))!;
  const retriedAt = new Date().toISOString();
  expect((await fixture.planStore.transitionUnleased({
    id: planId,
    expectedGeneration: stored.generation,
    expectedPhase: "creating_capsule",
    plan: {
      ...stored,
      generation: stored.generation + 1,
      diagnostic: {
        code: "install_plan_reconcile_retryable",
        message: "Takosumi could not confirm the last coordinator step. Reconcile again to recover canonical state.",
        planCreationStage: "preparation",
        controllerCode: "failed_precondition",
        reason: "capsule_initial_authority_conflict",
      },
      updatedAt: retriedAt,
    },
    at: retriedAt,
  })).status).toBe("updated");
  expect(await fixture.planStore.hasWorkspaceManagementBlockers(WORKSPACE.id)).toBe(true);

  const settled = await fixture.reconcile(planId);
  expect(settled.status).toBe(200);
  const payload = await settled.json();
  expect(payload).toMatchObject({
    installPlan: {
      phase: "failed",
      diagnostic: { code: "capsule_name_conflict" },
    },
    nextAction: "none",
    userAction: { kind: "retry", code: "capsule_name_conflict", restart: true },
  });
  expect(payload.installPlan.diagnostic.reason).toBeUndefined();
  expect(fixture.counts.capsule).toBe(0);
  expect((await fixture.planStore.get(planId))?.initialVariables).toBeUndefined();
  expect(await fixture.planStore.hasWorkspaceManagementBlockers(WORKSPACE.id)).toBe(false);
});

test("a legacy row written with the value-bearing digest still replays and keeps its reviewed values", async () => {
  const fixture = installFixture();
  const preflight = fixture.seedPreflight({
    variableDeclarations: [{ name: "region", type: "string", hasDefault: false }],
  });
  const body = {
    ...createBody({ modulePath: ".", providerBindings: [] }),
    preflight,
    variables: { region: "legacy-region" },
  };
  // Seed the row exactly as the previous release wrote it: value-bearing
  // request digest and stored initialVariables.
  const template = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    body,
    { "idempotency-key": "template-only" },
  );
  const templateRecord = (await fixture.planStore.get(
    (await template.json()).installPlan.id,
  ))!;
  const legacyDigest = await stableJsonDigest({
    source: { name: "example", url: "https://github.com/takos/example", ref: "main", path: "." },
    capsule: { name: "example", environment: "production" },
    options: { modulePath: ".", providerBindings: [] },
    preflight,
    variables: { region: "legacy-region" },
  });
  expect(templateRecord.requestDigest).not.toBe(legacyDigest);
  const legacyId = "gip_legacyrow000001";
  const seeded = await fixture.planStore.create({
    ...templateRecord,
    id: legacyId,
    idempotencyKeyHash: await stableJsonDigest("legacy-replay-key"),
    requestDigest: legacyDigest,
    initialVariables: { region: "legacy-region" },
  });
  expect(seeded.status).toBe("created");

  const replay = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    body,
    { "idempotency-key": "legacy-replay-key" },
  );
  expect(replay.status).toBe(200);
  const replayPayload = await replay.json();
  expect(replayPayload.installPlan).toMatchObject({ id: legacyId, phase: "creating_capsule" });
  expect(JSON.stringify(replayPayload)).not.toContain("legacy-region");

  const created = await fixture.reconcile(legacyId);
  const planning = await created.json();
  expect(planning.installPlan.phase).toBe("planning");
  expect(fixture.getInstallConfig(planning.installPlan.installConfigId)).toMatchObject({
    variableMapping: { region: "legacy-region" },
  });
  expect((await fixture.planStore.get(legacyId))?.initialVariables).toBeUndefined();

  // Same key, different values: the digest covers names only, so it replays.
  const differentValues = await fixture.request(
    "/api/v1/workspaces/ws_install/install-plans",
    "POST",
    { ...body, variables: { region: "another-region" } },
    { "idempotency-key": "template-only" },
  );
  expect(differentValues.status).toBe(200);
  expect((await differentValues.json()).installPlan.id).toBe(templateRecord.id);
});

test("discard never abandons a Capsule under a lease holder and finishes after a stopped discard", async () => {
  const fixture = attemptFixture({ abandonErrorOnce: true });
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  const planning = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  const planningPlan = (await planning.json()).installPlan;
  expect(planningPlan.phase).toBe("planning");
  const capsuleId = fixture.capsules[0]!.id;

  // A reconcile holds the lease while it creates the Plan Run.
  const claimedAt = new Date();
  const claim = await fixture.planStore.claimReconcile({
    id: planId,
    expectedGeneration: planningPlan.generation,
    leaseToken: "lease_planning_holder",
    claimedAt: claimedAt.toISOString(),
    leaseExpiresAt: new Date(claimedAt.getTime() + 30_000).toISOString(),
    expectedWorkspaceManagementAuthority: {
      workspaceId: WORKSPACE.id,
      managementState: "active",
      managementEpoch: 1,
    },
  });
  expect(claim.status).toBe("claimed");
  const leasedGeneration = planningPlan.generation + 1;
  const peerReconcile = await fixture.reconcile(planId);
  expect(peerReconcile.status).toBe(409);
  expect(peerReconcile.headers.get("cache-control")).toBe("no-store");
  expect((await peerReconcile.json()).error).toMatchObject({
    code: "reconcile_in_progress",
    details: { retryAfterMs: 30_000 },
  });
  const busy = await discard(fixture, planId, leasedGeneration);
  expect(busy.status).toBe(409);
  expect((await busy.json()).error.code).toBe("reconcile_in_progress");
  expect(fixture.abandonedCapsules).toEqual([]);
  expect(fixture.capsules[0]?.status).toBe("pending");
  expect((await fixture.planStore.get(planId))).toMatchObject({
    phase: "planning",
    generation: leasedGeneration,
  });
  // The lease holder finishes normally on its intact Capsule.
  expect((await fixture.planStore.completeReconcile({
    id: planId,
    expectedGeneration: leasedGeneration,
    leaseToken: "lease_planning_holder",
    plan: (await fixture.planStore.get(planId))!,
  })).status).toBe("completed");

  // The reservation moves the row out of every claimable phase first; when
  // the abandonment then stops, the row is a terminal, retryable failure.
  const stopped = await discard(fixture, planId, leasedGeneration);
  expect(stopped.status).toBe(409);
  expect((await stopped.json()).error).toMatchObject({
    code: "install_attempt_discard_refused",
    details: { reason: "capsule_lifecycle_busy" },
  });
  const reserved = (await fixture.planStore.get(planId))!;
  expect(reserved).toMatchObject({
    phase: "failed",
    generation: leasedGeneration + 1,
    diagnostic: { code: "install_attempt_discard_incomplete" },
  });
  expect(await fixture.planStore.hasWorkspaceManagementBlockers(WORKSPACE.id)).toBe(false);
  const reconcileReserved = await fixture.reconcile(planId);
  expect((await reconcileReserved.json()).installPlan.phase).toBe("failed");

  const finished = await discard(fixture, planId, reserved.generation);
  expect(finished.status).toBe(200);
  expect((await finished.json()).installPlan).toMatchObject({
    phase: "discarded",
    diagnostic: { code: "install_attempt_discarded" },
  });
  expect(fixture.abandonedCapsules).toEqual([capsuleId]);
});

test("a started creation without variables is still protected and adopted after a lost acknowledgement", async () => {
  const fixture = attemptFixture({
    loseAckOnce: ["capsule"],
    compatibilityRootModuleVariableDeclarations: [],
  });
  const planId = await startAttempt(fixture, attemptBody({ capsuleName: "example" }));
  const paused = await reconcileUntilIdle(fixture, planId);
  expect(paused.userAction.variables).toEqual([]);
  const lost = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: {},
  });
  expect(lost.status).toBe(200);
  const lostPayload = await lost.json();
  expect(lostPayload.installPlan).toMatchObject({
    phase: "awaiting_input",
    diagnostic: { code: "install_inputs_resubmission_required" },
  });
  expect(lostPayload.installPlan.expiresAt).toBeUndefined();
  expect(lostPayload.userAction.resubmitVariables).toEqual([]);
  expect(fixture.counts.capsule).toBe(1);

  const renamed = await answer(fixture, planId, {
    expectedGeneration: lostPayload.installPlan.generation,
    capsuleName: "renamed",
  });
  expect(renamed.status).toBe(409);
  expect((await renamed.json()).error.code).toBe("install_inputs_resubmission_only");
  expect((await fixture.planStore.get(planId))?.expiresAt).toBeUndefined();

  const resumed = await answer(fixture, planId, {
    expectedGeneration: lostPayload.installPlan.generation,
    continue: true,
  });
  expect(resumed.status).toBe(200);
  expect((await resumed.json()).installPlan).toMatchObject({
    phase: "planning",
    capsuleId: fixture.capsules[0]!.id,
    capsule: { name: "example" },
  });
  expect(fixture.counts.capsule).toBe(1);
});

test("an expired attempt in a coordinator phase stops blocking Workspace management", async () => {
  const fixture = attemptFixture();
  const planId = await startAttempt(fixture);
  expect(await fixture.planStore.hasWorkspaceManagementBlockers(WORKSPACE.id)).toBe(true);
  const generation = await expireStoredAttempt(fixture, planId);
  expect((await fixture.planStore.get(planId))).toMatchObject({
    phase: "syncing_source",
    generation,
  });
  expect(await fixture.planStore.hasWorkspaceManagementBlockers(WORKSPACE.id)).toBe(false);
  // It cannot advance: reconcile refuses it without a write.
  const reconciled = await fixture.reconcile(planId);
  expect((await reconciled.json()).invalidated).toBe("install_attempt_expired");
  expect((await fixture.planStore.get(planId))?.generation).toBe(generation);
  expect(fixture.counts.source).toBe(0);
});

test("discard retires an owned Source even when polling was already enabled", async () => {
  const fixture = attemptFixture();
  const planId = await startAttempt(fixture);
  const paused = await reconcileUntilIdle(fixture, planId);
  // Someone else already enabled polling on the Source before review.
  fixture.sources[0] = { ...fixture.sources[0]!, autoSync: true };
  const confirmed = await answer(fixture, planId, {
    expectedGeneration: paused.installPlan.generation,
    continue: true,
    variables: { region: "eu" },
  });
  expect(confirmed.status).toBe(200);
  const reviewable = await reconcileUntilIdle(fixture, planId);
  expect(reviewable.installPlan.phase).toBe("reviewable");
  expect(fixture.sourcePatches).toEqual([]);
  const discarded = await discard(fixture, planId, reviewable.installPlan.generation);
  expect(discarded.status).toBe(200);
  expect(fixture.sourcePatches).toEqual([]);
  expect(fixture.deletedSources).toEqual([sourceIdForPlanId(planId)]);
  expect(fixture.sources).toEqual([]);
});

test("discard retry cleans up a Source after the terminal plan write succeeded", async () => {
  const fixture = attemptFixture({ retirementErrorOnce: true });
  const planId = await startAttempt(fixture);
  const reviewable = await reachReviewable(fixture, planId);
  const first = await discard(fixture, planId, reviewable.installPlan.generation);
  expect(first.status).toBe(200);
  const terminal = await fixture.planStore.get(planId);
  expect(terminal?.phase).toBe("discarded");
  expect(fixture.sources.map((source) => source.id)).toEqual([sourceIdForPlanId(planId)]);

  const retried = await discard(fixture, planId, 0);
  expect(retried.status).toBe(200);
  expect((await fixture.planStore.get(planId))?.generation).toBe(terminal?.generation);
  expect(fixture.deletedSources).toEqual([sourceIdForPlanId(planId)]);
});

for (const conflict of ["capsule changed after reservation", "final CAS lost"] as const) {
  test(`discard preserves the reservation when the ${conflict}`, async () => {
    const fixture = attemptFixture();
    const planId = await startAttempt(fixture);
    const paused = await reconcileUntilIdle(fixture, planId);
    const answerResponse = await answer(fixture, planId, {
      expectedGeneration: paused.installPlan.generation,
      continue: true,
      variables: { region: "eu" },
    });
    expect(answerResponse.status).toBe(200);
    const planning = (await fixture.planStore.get(planId))!;
    expect(planning.phase).toBe("planning");
    const capsule = fixture.capsules[0]!;
    const transition = fixture.planStore.transitionUnleased.bind(fixture.planStore);
    const writes: {
      from: string;
      to: string;
      generation: number;
      capsuleStatus: Capsule["status"];
    }[] = [];
    let refuseFinal = conflict === "final CAS lost";
    fixture.planStore.transitionUnleased = async (input) => {
      writes.push({
        from: input.expectedPhase,
        to: input.plan.phase,
        generation: input.expectedGeneration,
        capsuleStatus: fixture.capsules[0]!.status,
      });
      expect(input.lease).toBeUndefined();
      expect(input.expectedWorkspaceManagementAuthority).toBeUndefined();
      expect(fixture.deletedSources).toEqual([]);
      for (const key of ["initialVariables", "transientVariableNames", "awaitingInput", "expiresAt"]) {
        expect(input.plan).not.toHaveProperty(key);
      }
      if (input.plan.phase === "discarded" && refuseFinal) {
        refuseFinal = false;
        return { status: "conflict", plan: (await fixture.planStore.get(planId))! };
      }
      const result = await transition(input);
      if (input.plan.phase === "failed" && conflict === "capsule changed after reservation") {
        fixture.capsules[0] = { ...capsule, installingPrincipalId: "tsub_other" };
      }
      return result;
    };

    const refused = await discard(fixture, planId, planning.generation);
    expect(refused.status).toBe(409);
    const reserved = (await fixture.planStore.get(planId))!;
    expect(reserved).toMatchObject({
      phase: "failed",
      generation: planning.generation + 1,
      diagnostic: { code: "install_attempt_discard_incomplete" },
    });
    expect(writes[0]).toEqual({
      from: "planning", to: "failed", generation: planning.generation, capsuleStatus: "pending",
    });
    expect(fixture.deletedSources).toEqual([]);
    expect(fixture.sources.map((source) => source.id)).toEqual([sourceIdForPlanId(planId)]);

    if (conflict === "capsule changed after reservation") {
      expect((await refused.json()).error.code).toBe("capsule_identity_conflict");
      expect(writes).toHaveLength(1);
      expect(fixture.abandonedCapsules).toEqual([]);
    } else {
      expect((await refused.json()).error.code).toBe("install_plan_generation_conflict");
      const finalWrite = {
        from: "failed", to: "discarded", generation: reserved.generation, capsuleStatus: "destroyed",
      };
      expect(writes.slice(1)).toEqual([finalWrite]);
      expect(fixture.abandonedCapsules).toEqual([capsule.id]);
      const retried = await discard(fixture, planId, reserved.generation);
      expect(retried.status).toBe(200);
      expect(writes.slice(1)).toEqual([finalWrite, finalWrite]);
      expect(fixture.deletedSources).toEqual([sourceIdForPlanId(planId)]);
    }
  });
}

function installFixture(
  options: {
    readonly interfaceCandidates?: readonly Interface[];
    readonly loseInterfaceLinkAckOnce?: boolean;
    readonly failInterfaceRevokeOnce?: boolean;
    readonly loseAckOnce?: readonly LostAckMutation[];
    readonly retryablePlanErrorOnce?: boolean;
    readonly planFailureCode?: string;
    readonly repositoryManifest?: SourceSnapshot["repositoryManifest"];
    readonly repositoryModules?: SourceSnapshot["repositoryModules"];
    readonly installConfigs?: readonly InstallConfig[];
    readonly providerConnections?: readonly ProviderConnection[];
    readonly compatibilityRunStatus?: "succeeded" | "failed";
    readonly compatibilityReportLevel?: CapsuleCompatibilityReport["level"];
    readonly compatibilityRootModuleVariableDeclarations?: CapsuleCompatibilityReport["rootModuleVariableDeclarations"];
    readonly compatibilityRootProviderRequirements?: CapsuleCompatibilityReport["rootProviderRequirements"];
    readonly compatibilityResources?: CapsuleCompatibilityReport["resources"];
    readonly omitCompatibilityRootModuleVariableDeclarations?: boolean;
    readonly providerValidationError?: OpenTofuControllerError;
    readonly pausePreparation?: boolean;
    readonly raceAfterClaimBeforeSourceSync?: boolean;
    /** Capture keeps returning the first epoch, so only the store fence refuses. */
    readonly staleManagementCapture?: boolean;
    /** The next Capsule abandonment fails after the discard reserved the row. */
    readonly abandonErrorOnce?: boolean;
    /** The first post-commit Source retirement fails. */
    readonly retirementErrorOnce?: boolean;
    /** Successful sync adopts an earlier same-lane snapshot id. */
    readonly canonicalSnapshotId?: string;
  } = {},
) {
  const managementStore = new InMemoryOpenTofuControlStore();
  // The in-memory store installs the Workspace synchronously before resolving.
  void managementStore.putWorkspace(WORKSPACE);
  const workspacesService = new WorkspacesService({ store: managementStore });
  let resumedManagementEpoch: number | undefined;
  const managementValidator = {
    isWorkspaceManagementAdmissionAllowed(
      workspaceId: string,
      expected?: WorkspaceManagementAuthority,
    ): boolean {
      if (resumedManagementEpoch !== undefined) {
        return workspaceId === WORKSPACE.id &&
          (expected === undefined ||
            expected.workspaceId === workspaceId &&
              expected.managementEpoch === resumedManagementEpoch);
      }
      return managementStore.isWorkspaceManagementAdmissionAllowed(
        workspaceId,
        expected,
      );
    },
  };
  const planStore = new InMemoryGitInstallPlanStore(managementValidator);
  const accountsStore = new InMemoryAccountsStore();
  const loseAck = new Set(options.loseAckOnce ?? []);
  const sources: Source[] = [];
  const sourceCreators = new Map<string, string>();
  const syncRuns = new Map<string, SourceSyncRun>();
  const snapshots: SourceSnapshot[] = [];
  const capsules: Capsule[] = [];
  const interfaceCandidates = [...options.interfaceCandidates ?? []];
  const interfaceLinks = new Map<string, {
    readonly requirementKey: string;
    readonly interfaceId: string;
    readonly selection: "explicit" | "auto_single";
    readonly capsuleId: string;
    readonly requirements: readonly CapsuleRequiredInterface[];
    /** What the real service would store, from the fence's provider consent. */
    readonly state: "active" | "pending_approval";
    revoked: boolean;
  }>();
  let loseInterfaceLinkAck = options.loseInterfaceLinkAckOnce === true;
  let failInterfaceRevoke = options.failInterfaceRevokeOnce === true;
  let interfaceLinkEnsureCalls = 0;
  let beforeInterfaceLinkWrite: (() => Promise<void>) | undefined;
  const runs = new Map<string, Run>();
  const compatibilityReports = new Map<string, CapsuleCompatibilityReport>();
  const providerBindingSets = new Map<string, ProviderBindingSet>();
  const capsuleAuthorityEpochs = new Map<string, number>();
  const installConfigs = new Map<string, InstallConfig>([
    ["cfg-default-opentofu-capsule", defaultCapsuleInstallConfig()],
    ...(options.installConfigs ?? []).map(
      (config) => [config.id, config] as const,
    ),
  ]);
  const counts = { source: 0, sync: 0, capsule: 0, plan: 0 };
  let sourceInventoryReads = 0;
  let runInventoryReads = 0;
  const sourcePatches: { readonly id: string; readonly autoSync?: boolean }[] = [];
  const deletedSources: string[] = [];
  const abandonedCapsules: string[] = [];
  let abandonErrorPending = options.abandonErrorOnce === true;
  let retirementErrorPending = options.retirementErrorOnce === true;
  let compatibilityMutationCount = 0;
  let installConfigMutationCount = 0;
  let approvalCalls = 0;
  let applyCalls = 0;
  let retryablePlanErrorPending = options.retryablePlanErrorOnce === true;
  let preparationPausePending = options.pausePreparation === true;
  let raceAfterClaimBeforeSourceSyncPending =
    options.raceAfterClaimBeforeSourceSync === true;
  let resolvePreparationStarted: (() => void) | undefined;
  let releasePreparationGate: (() => void) | undefined;
  const preparationStarted = new Promise<void>((resolve) => {
    resolvePreparationStarted = resolve;
  });
  const preparationGate = new Promise<void>((resolve) => {
    releasePreparationGate = resolve;
  });

  async function raceManagementEpochAfterClaim(): Promise<void> {
    const management = await managementStore.getWorkspaceManagement(
      WORKSPACE.id,
    );
    if (!management || management.managementState !== "active") {
      throw new Error("Workspace is not active");
    }
    const result = await managementStore.beginWorkspaceDraining(WORKSPACE.id, {
      workspaceId: WORKSPACE.id,
      managementState: "active",
      managementEpoch: management.managementEpoch,
    });
    if (result.status !== "started") {
      throw new Error("Workspace did not start draining");
    }
    // There is intentionally no public abort/resume endpoint yet. The
    // fixture's read-only validator models the documented N+2 active epoch
    // so stale child preparation cannot be blessed by a later active state.
    resumedManagementEpoch = management.managementEpoch + 2;
  }

  const operations = {
    gitInstallPlans: planStore,
    interfaces: {
      listInterfaceLinkCandidates: async () => interfaceCandidates,
      ensureCapsuleInterfaceLinks: async (input: {
        readonly capsuleId: string;
        readonly requirements: readonly CapsuleRequiredInterface[];
        readonly selections: readonly {
          readonly requirementKey: string;
          readonly interfaceId: string;
          readonly selection: "explicit" | "auto_single";
        }[];
      }, _actor: unknown, writeFence?: {
        assertCurrent(): Promise<unknown>;
        mayApproveProvider?(provider: { readonly capsuleId: string; readonly workspaceId: string }): Promise<boolean>;
      }) => {
        interfaceLinkEnsureCalls += 1;
        await writeFence?.assertCurrent();
        await beforeInterfaceLinkWrite?.();
        await writeFence?.assertCurrent();
        for (const selection of input.selections) {
          if (!interfaceCandidates.some((candidate) => candidate.metadata.id === selection.interfaceId)) {
            throw new InterfaceServiceError("failed_precondition", "selected Interface provider is unavailable");
          }
          if ([...interfaceLinks.values()].some((link) =>
            !link.revoked && link.capsuleId === input.capsuleId &&
            link.requirementKey !== selection.requirementKey && link.interfaceId === selection.interfaceId
          )) {
            throw new InterfaceServiceError("conflict", "selected provider conflicts with another consumer requirement");
          }
          const key = `${input.capsuleId}:${selection.requirementKey}`;
          const existing = interfaceLinks.get(key);
          if (existing && existing.interfaceId !== selection.interfaceId) {
            throw new Error("provider changed during retry");
          }
          if (!existing) {
            const provider = interfaceCandidates.find((candidate) => candidate.metadata.id === selection.interfaceId)!;
            const approved = writeFence?.mayApproveProvider
              ? await writeFence.mayApproveProvider({ capsuleId: provider.metadata.ownerRef.id, workspaceId: provider.metadata.workspaceId })
              : true;
            interfaceLinks.set(key, {
              ...selection,
              capsuleId: input.capsuleId,
              requirements: input.requirements,
              state: approved ? "active" : "pending_approval",
              revoked: false,
            });
          }
        }
        if (loseInterfaceLinkAck) {
          loseInterfaceLinkAck = false;
          throw new Error("lost Interface link acknowledgement");
        }
      },
      revokeCapsuleInterfaceLinks: async (_workspaceId: string, capsuleId: string) => {
        if (!capsules.some((capsule) => capsule.id === capsuleId)) {
          throw new Error("consumer Capsule not found");
        }
        if (failInterfaceRevoke) {
          failInterfaceRevoke = false;
          throw new Error("Interface revocation failed before writing");
        }
        for (const link of interfaceLinks.values()) {
          if (link.capsuleId === capsuleId) link.revoked = true;
        }
      },
    },
    workspaces: {
      getWorkspace: async (id: string) => {
        if (id !== WORKSPACE.id) throw new Error("workspace not found");
        return WORKSPACE;
      },
      captureManagementAuthority: async (workspaceId: string) => {
        if (options.staleManagementCapture) {
          return {
            workspaceId,
            managementState: "active" as const,
            managementEpoch: 1,
          };
        }
        if (resumedManagementEpoch !== undefined) {
          return {
            workspaceId,
            managementState: "active" as const,
            managementEpoch: resumedManagementEpoch,
          };
        }
        return await workspacesService.captureManagementAuthority(workspaceId);
      },
    },
    members: {
      // One active admin who is not the Workspace owner, for actor isolation.
      getMember: async (workspaceId: string, subject: string) =>
        subject === ADMIN_SUBJECT || subject === VIEWER_SUBJECT
          ? {
              workspaceId,
              accountId: subject,
              status: "active",
              roles: [subject === ADMIN_SUBJECT ? "admin" : "viewer"],
            }
          : undefined,
      listMembers: async () => [],
    },
    connections: {
      listProviderConnections: async () => options.providerConnections ?? [],
    },
    getConnection: async (id: string) => {
      const connection = options.providerConnections?.find((item) => item.id === id);
      if (!connection) throw new OpenTofuControllerError("not_found", "missing");
      return connection;
    },
    listSources: async () => {
      sourceInventoryReads += 1;
      return { sources };
    },
    ensureOwnedSource: async (input: {
      readonly id: string;
      readonly workspaceId: string;
      readonly name: string;
      readonly ownerCapsuleId: string;
      readonly createdByInstallPlanId: string;
      readonly url: string;
      readonly ref: string;
      readonly path: string;
      readonly authConnectionId?: string;
      readonly createdAt: string;
    }, authority?: WorkspaceManagementAuthority) => {
      if (!managementValidator.isWorkspaceManagementAdmissionAllowed(
        input.workspaceId,
        authority,
      )) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "Workspace management admission conflict",
          { reason: "workspace_management_admission_conflict" },
        );
      }
      const current = sources.find((candidate) => candidate.id === input.id);
      if (current) {
        if (
          sourceCreators.get(current.id) !== input.createdByInstallPlanId ||
          current.workspaceId !== input.workspaceId ||
          current.ownerCapsuleId !== input.ownerCapsuleId ||
          current.url !== input.url ||
          current.defaultRef !== input.ref ||
          current.defaultPath !== input.path ||
          (current.authConnectionId ?? undefined) !==
            (input.authConnectionId ?? undefined)
        ) {
          throw new OpenTofuControllerError(
            "failed_precondition",
            "deterministic Source identity conflict",
            { reason: "source_identity_conflict" },
          );
        }
        return { source: current };
      }
      counts.source += 1;
      const source: Source = {
        id: input.id,
        workspaceId: input.workspaceId,
        ownerCapsuleId: input.ownerCapsuleId,
        name: input.name,
        url: input.url,
        defaultRef: input.ref,
        defaultPath: input.path,
        ...(input.authConnectionId
          ? { authConnectionId: input.authConnectionId }
          : {}),
        status: "active",
        autoSync: false,
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      };
      sources.push(source);
      sourceCreators.set(source.id, input.createdByInstallPlanId);
      lose("source");
      return { source };
    },
    createSource: async (input: {
      readonly workspaceId: string;
      readonly name: string;
      readonly url: string;
      readonly defaultRef?: string;
      readonly defaultPath?: string;
      readonly authConnectionId?: string;
    }) => {
      counts.source += 1;
      const source: Source = {
        id: "src_one",
        workspaceId: input.workspaceId,
        name: input.name,
        url: input.url,
        defaultRef: input.defaultRef ?? "HEAD",
        defaultPath: input.defaultPath ?? ".",
        ...(input.authConnectionId
          ? { authConnectionId: input.authConnectionId }
          : {}),
        status: "active",
        autoSync: false,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      sources.push(source);
      lose("source");
      return { source, hookSecret: "never-record-this-hook-secret" };
    },
    getSource: async (id: string) => {
      const source = sources.find((candidate) => candidate.id === id);
      if (!source) throw new OpenTofuControllerError("not_found", "missing");
      return { source };
    },
    patchSource: async (id: string, patch: { readonly autoSync?: boolean }) => {
      const index = sources.findIndex((candidate) => candidate.id === id);
      if (index < 0) throw new OpenTofuControllerError("not_found", "missing");
      sourcePatches.push({ id, ...patch });
      sources[index] = {
        ...sources[index]!,
        ...(patch.autoSync !== undefined ? { autoSync: patch.autoSync } : {}),
      };
      return { source: sources[index]! };
    },
    deleteSource: async (
      id: string,
      _actor?: string,
      authority?: WorkspaceManagementAuthority,
    ) => {
      if (!managementValidator.isWorkspaceManagementAdmissionAllowed(WORKSPACE.id, authority)) {
        throw new OpenTofuControllerError("failed_precondition", "management");
      }
      const index = sources.findIndex((candidate) => candidate.id === id);
      if (index < 0) throw new OpenTofuControllerError("not_found", "missing");
      if (
        capsules.some((capsule) =>
          capsule.sourceId === id && capsule.status !== "destroyed"
        )
      ) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "referenced",
          { reason: "source_referenced_by_capsule" },
        );
      }
      const [removed] = sources.splice(index, 1);
      deletedSources.push(id);
      return { source: removed! };
    },
    retireOwnedSource: async (id: string) => {
      if (retirementErrorPending) {
        retirementErrorPending = false;
        throw new Error("archive custody unavailable");
      }
      const index = sources.findIndex((candidate) => candidate.id === id);
      if (index < 0) return "already_retired" as const;
      if (capsules.some((capsule) =>
        capsule.sourceId === id && capsule.status !== "destroyed"
      )) return "deferred" as const;
      sources.splice(index, 1);
      deletedSources.push(id);
      return "retired" as const;
    },
    createSourceSync: async (
      sourceId: string,
      request: {
        readonly intent?: "observe" | "manual_plan";
        readonly coordinator?: {
          readonly ref: string;
          readonly path: string;
          readonly runId: string;
          readonly snapshotId: string;
        };
      },
      expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority,
    ) => {
      if (raceAfterClaimBeforeSourceSyncPending) {
        raceAfterClaimBeforeSourceSyncPending = false;
        await raceManagementEpochAfterClaim();
      }
      if (
        !managementValidator.isWorkspaceManagementAdmissionAllowed(
          WORKSPACE.id,
          expectedWorkspaceManagementAuthority,
        )
      ) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "Workspace management admission conflict",
          { reason: "workspace_management_admission_conflict" },
        );
      }
      const source = sources.find((candidate) => candidate.id === sourceId)!;
      const coordinator = request.coordinator;
      if (!coordinator) throw new Error("install sync coordinator missing");
      const existing = syncRuns.get(coordinator.runId);
      if (existing) {
        if (
          existing.workspaceId !== WORKSPACE.id ||
          existing.sourceId !== sourceId ||
          existing.url !== source.url ||
          existing.ref !== coordinator.ref ||
          existing.path !== coordinator.path ||
          existing.intent !== request.intent ||
          (existing.requestedSnapshotId ?? existing.snapshotId) !==
            coordinator.snapshotId
        ) {
          throw new OpenTofuControllerError(
            "failed_precondition",
            "deterministic Source sync identity conflict",
            { reason: "source_sync_identity_conflict" },
          );
        }
        return { run: existing };
      }
      counts.sync += 1;
      const run: SourceSyncRun = {
        id: coordinator.runId,
        kind: "source_sync",
        workspaceId: WORKSPACE.id,
        sourceId,
        url: source.url,
        ref: coordinator.ref,
        path: coordinator.path,
        archiveRef: `source-archive/${coordinator.snapshotId}`,
        intent: request.intent,
        status: "queued",
        snapshotId: coordinator.snapshotId,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
      syncRuns.set(run.id, run);
      lose("sync");
      return { run };
    },
    getSourceSyncRun: async (id: string) => {
      const run = syncRuns.get(id);
      if (!run) throw new OpenTofuControllerError("not_found", "missing");
      return run;
    },
    getSourceSnapshot: async (id: string) => {
      const snapshot = snapshots.find((candidate) => candidate.id === id);
      if (!snapshot) throw new OpenTofuControllerError("not_found", "missing");
      return snapshot;
    },
    listSourceSnapshots: async () => ({ snapshots }),
    listRuns: async () => {
      runInventoryReads += 1;
      return [
        ...[...syncRuns.values()].map(projectSyncRun),
        ...runs.values(),
      ];
    },
    createSourceCompatibilityCheck: async (
      sourceId: string,
      request: {
        readonly sourceSnapshotId?: string;
        readonly modulePath?: string;
        readonly installConfigId?: string;
        readonly installPlanIdentity?: {
          readonly runId: string;
          readonly reportId: string;
          readonly createdBy: string;
        };
      },
    ) => {
      const identity = request.installPlanIdentity;
      if (!identity) {
        throw new Error("install-plan compatibility identity missing");
      }
      const existingRun = runs.get(identity.runId);
      const existingReport = compatibilityReports.get(identity.reportId);
      if (existingRun && existingReport) {
        return { report: existingReport, run: existingRun };
      }
      if (existingRun || existingReport) {
        throw new Error("partial compatibility evidence");
      }
      compatibilityMutationCount += 1;
      const now = new Date().toISOString();
      const report: CapsuleCompatibilityReport = {
        id: identity.reportId,
        sourceId,
        sourceSnapshotId: request.sourceSnapshotId!,
        modulePath: request.modulePath ?? ".",
        level: options.compatibilityReportLevel ?? "ready",
        findings: [],
        providers: [],
        resources: options.compatibilityResources ?? [],
        rootProviderRequirements:
          options.compatibilityRootProviderRequirements ?? [],
        dataSources: [],
        provisioners: [],
        rootModuleVariables: [],
        ...(options.omitCompatibilityRootModuleVariableDeclarations
          ? {}
          : {
              rootModuleVariableDeclarations:
                options.compatibilityRootModuleVariableDeclarations ?? [],
            }),
        rootModuleOutputs: [],
        createdAt: now,
      };
      const run: Run = {
        id: identity.runId,
        workspaceId: WORKSPACE.id,
        sourceId,
        type: "compatibility_check",
        status: options.compatibilityRunStatus ?? "succeeded",
        sourceSnapshotId: request.sourceSnapshotId,
        compatibilityReportId: report.id,
        createdBy: identity.createdBy,
        createdAt: now,
        startedAt: now,
        finishedAt: now,
      };
      compatibilityReports.set(report.id, report);
      runs.set(run.id, run);
      lose("compatibility");
      return { report, run };
    },
    getCompatibilityReport: async (id: string) => {
      const report = compatibilityReports.get(id);
      if (!report) throw new OpenTofuControllerError("not_found", "missing");
      return { report };
    },
    capsules: {
      getInstallConfig: async (id: string) => {
        const config = installConfigs.get(id);
        if (!config) throw new OpenTofuControllerError("not_found", "missing");
        if (preparationPausePending && id === "cfg-default-opentofu-capsule") {
          preparationPausePending = false;
          resolvePreparationStarted?.();
          await preparationGate;
        }
        return config;
      },
      listInstallConfigsPage: async () => ({
        items: [...installConfigs.values()],
      }),
      listSharedInstallConfigsPage: async () => ({
        items: [...installConfigs.values()].filter(
          (config) => config.workspaceId === undefined,
        ),
      }),
      putInstallConfig: async (config: InstallConfig) => {
        installConfigMutationCount += 1;
        installConfigs.set(config.id, config);
        return config;
      },
      listCapsulesPage: async () => ({ items: capsules }),
      listCapsules: async () => capsules,
      abandonUnappliedCapsule: async (
        id: string,
        _reason: string,
        authority?: WorkspaceManagementAuthority,
      ) => {
        const existing = capsules.find((candidate) => candidate.id === id);
        if (existing?.status === "destroyed") {
          await operations.interfaces?.revokeCapsuleInterfaceLinks?.(WORKSPACE.id, id);
          return existing;
        }
        if (!managementValidator.isWorkspaceManagementAdmissionAllowed(WORKSPACE.id, authority)) {
          throw new OpenTofuControllerError("failed_precondition", "management");
        }
        if (abandonErrorPending) {
          abandonErrorPending = false;
          throw new OpenTofuControllerError(
            "failed_precondition",
            "lifecycle busy",
            { reason: "capsule_lifecycle_busy" },
          );
        }
        const index = capsules.findIndex((candidate) => candidate.id === id);
        if (index < 0) throw new OpenTofuControllerError("not_found", "missing");
        if (capsules[index]!.currentStateGeneration > 0) {
          throw new OpenTofuControllerError(
            "failed_precondition",
            "applied state",
          );
        }
        abandonedCapsules.push(id);
        capsules[index] = { ...capsules[index]!, status: "destroyed" };
        await operations.interfaces?.revokeCapsuleInterfaceLinks?.(WORKSPACE.id, id);
        return capsules[index]!;
      },
      getCapsule: async (id: string) => {
        const capsule = capsules.find((candidate) => candidate.id === id);
        if (!capsule) throw new OpenTofuControllerError("not_found", "missing");
        return capsule;
      },
      createCapsuleInitialAuthority: async (input: {
        readonly capsuleId: string;
        readonly workspaceId: string;
        readonly projectId?: string;
        readonly name: string;
        readonly environment: string;
        readonly sourceId: string;
        readonly installingPrincipalId: string;
        readonly autoUpdate?: boolean;
        readonly installConfig: InstallConfig;
        readonly providerBindingSetId: string;
        readonly providerBindings: ProviderBindingSet["bindings"];
      }) => {
        const sourceIndex = sources.findIndex(
          (candidate) => candidate.id === input.sourceId,
        );
        if (sourceIndex < 0) {
          throw new OpenTofuControllerError("not_found", "source missing");
        }
        const source = sources[sourceIndex]!;
        if (
          source.ownerCapsuleId !== undefined &&
          source.ownerCapsuleId !== input.capsuleId
        ) {
          throw new OpenTofuControllerError(
            "failed_precondition",
            "Source belongs to another app",
            { reason: "source_owned_by_another_app" },
          );
        }
        const existing = capsules.find(
          (candidate) => candidate.id === input.capsuleId,
        );
        if (existing) {
          const existingConfig = installConfigs.get(input.installConfig.id);
          const existingBinding = providerBindingSets.get(
            `${input.capsuleId}:${input.environment}`,
          );
          const expectedBinding: ProviderBindingSet = {
            id: input.providerBindingSetId,
            workspaceId: input.workspaceId,
            capsuleId: input.capsuleId,
            environment: input.environment,
            bindings: input.providerBindings,
            createdAt: input.installConfig.createdAt,
            updatedAt: input.installConfig.updatedAt,
          };
          if (
            !existingConfig ||
            !existingBinding ||
            (await stableJsonDigest(existingConfig)) !==
              (await stableJsonDigest(input.installConfig)) ||
            (await stableJsonDigest(existingBinding)) !==
              (await stableJsonDigest(expectedBinding))
          ) {
            throw new OpenTofuControllerError(
              "failed_precondition",
              "initial authority replay was not exact",
            );
          }
          return { capsule: existing, replayed: true };
        }
        counts.capsule += 1;
        installConfigMutationCount += 1;
        installConfigs.set(input.installConfig.id, input.installConfig);
        sources[sourceIndex] = { ...source, ownerCapsuleId: input.capsuleId };
        const capsule: Capsule = {
          id: input.capsuleId,
          workspaceId: input.workspaceId,
          projectId: input.projectId ?? "prj_default",
          name: input.name,
          slug: input.name,
          environment: input.environment,
          sourceId: input.sourceId,
          installConfigId: input.installConfig.id,
          installingPrincipalId: input.installingPrincipalId,
          currentStateGeneration: 0,
          status: "pending",
          ...(input.autoUpdate === true ? { autoUpdate: true } : {}),
          createdAt: input.installConfig.createdAt,
          updatedAt: input.installConfig.updatedAt,
        };
        capsules.push(capsule);
        const providerBindingSet: ProviderBindingSet = {
          id: input.providerBindingSetId,
          workspaceId: input.workspaceId,
          capsuleId: input.capsuleId,
          environment: input.environment,
          bindings: input.providerBindings,
          createdAt: input.installConfig.createdAt,
          updatedAt: input.installConfig.updatedAt,
        };
        providerBindingSets.set(
          `${providerBindingSet.capsuleId}:${providerBindingSet.environment}`,
          providerBindingSet,
        );
        capsuleAuthorityEpochs.set(input.capsuleId, 1);
        lose("capsule");
        return { capsule, replayed: false };
      },
      createCapsule: async (input: {
        readonly workspaceId: string;
        readonly projectId?: string;
        readonly name: string;
        readonly environment: string;
        readonly sourceId: string;
        readonly installConfigId: string;
        readonly installingPrincipalId: string;
      }) => {
        counts.capsule += 1;
        const capsule: Capsule = {
          id: "cap_one",
          workspaceId: input.workspaceId,
          projectId: input.projectId ?? "prj_default",
          name: input.name,
          environment: input.environment,
          sourceId: input.sourceId,
          installConfigId: input.installConfigId,
          installingPrincipalId: input.installingPrincipalId,
          currentStateGeneration: 0,
          status: "pending",
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
        capsules.push(capsule);
        lose("capsule");
        return capsule;
      },
      getProviderBindingSetByCapsule: async (
        capsuleId: string,
        environment: string,
      ) => providerBindingSets.get(`${capsuleId}:${environment}`),
    },
    getRun: async (id: string) => {
      const run = runs.get(id);
      if (!run) throw new OpenTofuControllerError("not_found", "missing");
      return run;
    },
    validateCapsuleConfigurationProviderBindings: async () => {
      if (options.providerValidationError) {
        throw options.providerValidationError;
      }
    },
    createCapsulePlan: async (
      capsuleId: string,
      input: {
        readonly sourceSnapshotId?: string;
        readonly planRunId?: string;
        readonly actor?: string;
      },
    ) => {
      if (retryablePlanErrorPending) {
        retryablePlanErrorPending = false;
        throw new OpenTofuControllerError(
          "failed_precondition",
          "never-serialize-controller-exception-prose",
          { reason: "module_variable_materialization_failed" },
        );
      }
      counts.plan += 1;
      const run: Run = {
        id: input.planRunId!,
        workspaceId: WORKSPACE.id,
        capsuleId,
        environment: "production",
        type: "plan",
        status: options.planFailureCode === undefined ? "waiting_approval" : "failed",
        ...(options.planFailureCode ? { errorCode: options.planFailureCode } : {}),
        sourceSnapshotId: input.sourceSnapshotId,
        createdBy: input.actor!,
        createdAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
      };
      runs.set(run.id, run);
      lose("plan");
      return { planRun: run as never };
    },
    approveRun: async () => {
      approvalCalls += 1;
      throw new Error("install plan must not approve");
    },
    createApplyRun: async () => {
      applyCalls += 1;
      throw new Error("install plan must not apply");
    },
  } as unknown as ControlPlaneOperations;

  function lose(kind: LostAckMutation): void {
    if (!loseAck.delete(kind)) return;
    throw new Error(`lost ack super-secret-mutation-value ${kind}`);
  }

  return {
    operations,
    planStore,
    sources,
    syncRuns,
    capsules,
    interfaceCandidates,
    interfaceLinks,
    get interfaceLinkEnsureCalls() { return interfaceLinkEnsureCalls; },
    setBeforeInterfaceLinkWrite(hook: () => Promise<void>) { beforeInterfaceLinkWrite = hook; },
    sourcePatches,
    deletedSources,
    abandonedCapsules,
    addCapsule(capsule: Capsule) {
      capsules.push(capsule);
    },
    applyCapsule(id: string) {
      const index = capsules.findIndex((candidate) => candidate.id === id);
      capsules[index] = { ...capsules[index]!, currentStateGeneration: 1, status: "active" };
    },
    preparationStarted,
    releasePreparation: () => releasePreparationGate?.(),
    async beginDrain() {
      const management = await managementStore.getWorkspaceManagement(
        WORKSPACE.id,
      );
      if (!management || management.managementState !== "active") {
        throw new Error("Workspace is not active");
      }
      return await managementStore.beginWorkspaceDraining(WORKSPACE.id, {
        workspaceId: WORKSPACE.id,
        managementState: "active",
        managementEpoch: management.managementEpoch,
      });
    },
    async drainAndResume() {
      const management = await managementStore.getWorkspaceManagement(
        WORKSPACE.id,
      );
      if (!management || management.managementState !== "active") {
        throw new Error("Workspace is not active");
      }
      const result = await managementStore.beginWorkspaceDraining(WORKSPACE.id, {
        workspaceId: WORKSPACE.id,
        managementState: "active",
        managementEpoch: management.managementEpoch,
      });
      if (result.status !== "started") {
        throw new Error("Workspace did not start draining");
      }
      // There is intentionally no public abort/resume endpoint yet. The
      // fixture's read-only validator models the documented N+2 active epoch
      // so stale preparation cannot be blessed by a later active state.
      resumedManagementEpoch = management.managementEpoch + 2;
      return result;
    },
    counts,
    get sourceInventoryReads() {
      return sourceInventoryReads;
    },
    get runInventoryReads() {
      return runInventoryReads;
    },
    get compatibilityMutationCount() {
      return compatibilityMutationCount;
    },
    get installConfigMutationCount() {
      return installConfigMutationCount;
    },
    compatibilityEvidence: () =>
      [...compatibilityReports.values()].map((report) => ({
        report,
        run: runs.get(
          [...runs.values()].find(
            (run) => run.compatibilityReportId === report.id,
          )!.id,
        )!,
      })),
    getInstallConfig: (id: string) => installConfigs.get(id),
    replaceInstallConfig(
      id: string,
      patch: Partial<InstallConfig>,
    ): void {
      const current = installConfigs.get(id);
      if (!current) throw new Error(`InstallConfig ${id} not found`);
      installConfigs.set(id, {
        ...current,
        ...patch,
        updatedAt: new Date(Date.parse(current.updatedAt) + 1).toISOString(),
      });
    },
    getProviderBindingSet: (capsuleId: string, environment: string) =>
      providerBindingSets.get(`${capsuleId}:${environment}`),
    authorityRows: () => ({
      capsules: capsules.length,
      bindingSets: providerBindingSets.size,
      epochs: capsuleAuthorityEpochs.size,
    }),
    get approvalCalls() {
      return approvalCalls;
    },
    get applyCalls() {
      return applyCalls;
    },
    seedPreflight(input: {
      readonly variableDeclarations: NonNullable<
        CapsuleCompatibilityReport["rootModuleVariableDeclarations"]
      >;
      readonly sourceOwnerCapsuleId?: string;
      readonly sourceAuthConnectionId?: string;
    }) {
      const now = new Date().toISOString();
      const source: Source = {
        id: "src_preflight",
        workspaceId: WORKSPACE.id,
        ...(input.sourceOwnerCapsuleId
          ? { ownerCapsuleId: input.sourceOwnerCapsuleId }
          : {}),
        ...(input.sourceAuthConnectionId
          ? { authConnectionId: input.sourceAuthConnectionId }
          : {}),
        name: "example",
        url: "https://github.com/takos/example",
        defaultRef: "main",
        defaultPath: ".",
        status: "active",
        autoSync: false,
        createdAt: now,
        updatedAt: now,
      };
      sources.push(source);
      const snapshot: SourceSnapshot = {
        id: "snap_preflight",
        origin: "git",
        workspaceId: WORKSPACE.id,
        sourceId: source.id,
        url: source.url,
        ref: source.defaultRef,
        resolvedCommit: "c".repeat(40),
        path: source.defaultPath,
        archiveRef: "source-archive/snap_preflight",
        archiveDigest: `sha256:${"d".repeat(64)}`,
        archiveSizeBytes: 64,
        repositoryManifest: options.repositoryManifest ?? { status: "absent" },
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
        fetchedByRunId: "ssr_preflight",
        fetchedAt: now,
      };
      snapshots.push(snapshot);
      const report: CapsuleCompatibilityReport = {
        id: "caprep_preflight",
        sourceId: source.id,
        sourceSnapshotId: snapshot.id,
        modulePath: ".",
        level: "ready",
        findings: [],
        providers: [],
        resources: [],
        dataSources: [],
        provisioners: [],
        rootModuleVariables: input.variableDeclarations.map((item) => item.name),
        rootModuleVariableDeclarations: input.variableDeclarations,
        rootModuleOutputs: [],
        createdAt: now,
      };
      compatibilityReports.set(report.id, report);
      const run: Run = {
        id: "ccr_preflight",
        workspaceId: WORKSPACE.id,
        sourceId: source.id,
        type: "compatibility_check",
        status: "succeeded",
        sourceSnapshotId: snapshot.id,
        compatibilityReportId: report.id,
        createdBy: WORKSPACE.ownerUserId,
        createdAt: now,
        startedAt: now,
        finishedAt: now,
      };
      runs.set(run.id, run);
      return {
        sourceId: source.id,
        sourceSnapshotId: snapshot.id,
        compatibilityCheckRunId: run.id,
        compatibilityReportId: report.id,
        installConfigId: "cfg-default-opentofu-capsule",
      };
    },
    mutationCount: () =>
      counts.source + counts.sync + counts.capsule + counts.plan,
    succeedSourceSync() {
      const current = [...syncRuns.values()].find((run) => run.status === "queued");
      if (!current) return;
      const requestedSnapshotId = current.snapshotId;
      const canonicalSnapshotId = options.canonicalSnapshotId ?? requestedSnapshotId;
      const source = sources.find((candidate) => candidate.id === current.sourceId)!;
      const sourcePath = current.path;
      syncRuns.set(current.id, {
        ...current,
        snapshotId: canonicalSnapshotId,
        ...(canonicalSnapshotId !== requestedSnapshotId
          ? { requestedSnapshotId }
          : {}),
        status: "succeeded",
        resolvedCommit: "a".repeat(40),
        archiveDigest: `sha256:${"b".repeat(64)}`,
        archiveSizeBytes: 42,
        finishedAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      });
      if (!snapshots.some((snapshot) => snapshot.id === canonicalSnapshotId)) {
        snapshots.push({
          id: canonicalSnapshotId,
          origin: "git",
          workspaceId: WORKSPACE.id,
          sourceId: current.sourceId,
          url: source.url,
          ref: current.ref,
          resolvedCommit: "a".repeat(40),
          path: sourcePath,
          archiveRef: `source-archive/${canonicalSnapshotId}`,
          archiveDigest: `sha256:${"b".repeat(64)}`,
          archiveSizeBytes: 42,
          repositoryManifest: options.repositoryManifest ?? {
            status: "absent",
          },
          repositoryModules: options.repositoryModules ?? {
            status: "ready",
            scopePath: sourcePath,
            modules: [
              {
                path: ".",
                providerPackages: [],
                rootProviderRequirements: [],
              },
            ],
          },
          fetchedByRunId: canonicalSnapshotId === requestedSnapshotId
            ? current.id
            : "ssr_previous_same_lane",
          fetchedAt: new Date().toISOString(),
        });
      }
    },
    reconcile: (planId: string) =>
      request(`/api/v1/install-plans/${planId}/reconcile`, "POST"),
    request,
    requestRaw,
  };

  async function request(
    path: string,
    method = "GET",
    body?: unknown,
    headers: Readonly<Record<string, string>> = {},
    subject = WORKSPACE.ownerUserId,
  ): Promise<Response> {
    return await requestRaw(path, method, body === undefined ? undefined : JSON.stringify(body), {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      ...headers,
    }, subject);
  }

  async function requestRaw(
    path: string,
    method: string,
    body?: BodyInit,
    headers: Readonly<Record<string, string>> = {},
    subject = WORKSPACE.ownerUserId,
    workspaceId?: string,
  ): Promise<Response> {
    const url = new URL(`https://app.example.test${path}`);
    const response = await handleAuthenticatedControlRoute({
      request: new Request(url, {
        method,
        headers,
        ...(body === undefined ? {} : { body }),
      }),
      url,
      store: accountsStore,
      operations,
      subject,
      ...(workspaceId === undefined ? {} : { workspaceId }),
    });
    if (!response) throw new Error("control route did not dispatch");
    return response;
  }
}

function projectSyncRun(run: SourceSyncRun): Run {
  return {
    id: run.id,
    workspaceId: run.workspaceId,
    sourceId: run.sourceId,
    ref: run.ref,
    type: "source_sync",
    status:
      run.status === "queued" || run.status === "running"
        ? run.status
        : run.status === "succeeded"
          ? "succeeded"
          : "failed",
    ...(run.status === "succeeded" && run.snapshotId
      ? { sourceSnapshotId: run.snapshotId }
      : {}),
    createdBy: "system",
    createdAt: run.createdAt,
    ...(run.finishedAt ? { finishedAt: run.finishedAt } : {}),
  };
}

function createBody(
  input: {
    readonly capsuleName?: string;
    readonly sourceUrl?: string;
    readonly sourcePath?: string;
    readonly modulePath?: string;
    readonly providerBindings?: readonly GitInstallPlanProviderBindingRequest[];
  } = {},
) {
  return {
    source: {
      name: "example",
      url: input.sourceUrl ?? "https://github.com/takos/example.git",
      ref: "main",
      path: input.sourcePath ?? ".",
    },
    capsule: {
      name: input.capsuleName ?? "example",
      environment: "production",
    },
    ...(input.modulePath !== undefined || input.providerBindings !== undefined
      ? {
          options: {
            ...(input.modulePath !== undefined
              ? { modulePath: input.modulePath }
              : {}),
            ...(input.providerBindings !== undefined
              ? { providerBindings: input.providerBindings }
              : {}),
          },
        }
      : {}),
  };
}

function providerConnection(
  provider: string,
  id: string,
): ProviderConnection {
  const now = new Date().toISOString();
  return {
    id,
    workspaceId: WORKSPACE.id,
    provider,
    providerSource: provider,
    ownerAccountId: WORKSPACE.ownerUserId,
    scope: "workspace",
    status: "verified",
    materialization: "secret",
    envNames: [],
    createdAt: now,
    updatedAt: now,
  };
}

function repositoryManifest(
  modulePaths: readonly string[],
  defaultModule?: string,
): NonNullable<SourceSnapshot["repositoryManifest"]> {
  return {
    status: "present",
    digest: `sha256:${"d".repeat(64)}`,
    document: {
      apiVersion: "takosumi.com/v2.1",
      kind: "Repository",
      install: {
        ...(defaultModule !== undefined ? { defaultModule } : {}),
        modules: Object.fromEntries(
          modulePaths.map((modulePath) => [modulePath, { inputs: [] }]),
        ),
      },
    },
  } as NonNullable<SourceSnapshot["repositoryManifest"]>;
}
