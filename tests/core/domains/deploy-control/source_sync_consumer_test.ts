import { afterEach, expect, setDefaultTimeout, spyOn, test } from "bun:test";

import {
  type ApplyRun,
  OpenTofuController,
  type OpenTofuApplyJob,
  type PlanRun,
  type OpenTofuPlanJob,
  type OpenTofuSourceSyncJob,
  type OpenTofuSourceSyncResult,
  OpenTofuRunnerExecutionError,
} from "../../../../core/domains/deploy-control/mod.ts";
import {
  InMemoryOpenTofuControlStore,
  type OpenTofuControlStore,
  type CommitSourceSyncSuccessInput,
  type CommitSourceSyncSuccessResult,
} from "../../../../core/domains/deploy-control/store.ts";
import { SourcesService } from "../../../../core/domains/sources/mod.ts";
import {
  PhaseMintBundle,
  StaticSecretConnectionVault,
  type MintRequest,
} from "../../../../core/adapters/vault/mod.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../../core/adapters/secret-store/memory.ts";
import { REFERENCE_SOURCE_CREDENTIAL_DRIVERS } from "../../../../providers/git/source-credential-driver.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import type { Capsule } from "takosumi-contract/capsules";
import type { SourceSnapshot, SourceSyncRun } from "takosumi-contract/sources";
import type { ProviderConnection } from "@takosumi/internal/deploy-control-api";
import { SqlOpenTofuControlStore } from "../../../../core/domains/deploy-control/store_sql.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";
import { seedCapsuleModel } from "../../../helpers/deploy-control/model_fixture.ts";
import {
  CloudflareD1OpenTofuControlStore,
  ensureD1OpenTofuLedgerSchema,
} from "../../../../worker/src/d1_opentofu_store.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";

const TEST_TIME = "2026-06-06T00:00:00.000Z";
const pgClients: PGliteSqlClient[] = [];

setDefaultTimeout(30_000);

afterEach(async () => {
  await Promise.all(pgClients.splice(0).map((client) => client.close()));
});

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

class StubRunner {
  readonly calls: OpenTofuSourceSyncJob[] = [];
  readonly cleanupCalls: { runId: string; archiveRef: string; canonicalSnapshotId: string }[] = [];
  cleanupFailure = false;
  result: OpenTofuSourceSyncResult = {
    resolvedCommit: "abc123def456",
    archiveDigest: "sha256:" + "a".repeat(64),
    archiveSizeBytes: 4096,
  };
  fail = false;
  onSourceSync?: (job: OpenTofuSourceSyncJob) => Promise<void>;

  plan(_job: OpenTofuPlanJob): Promise<never> {
    return Promise.reject(new Error("not used"));
  }
  apply(_job: OpenTofuApplyJob): Promise<never> {
    return Promise.reject(new Error("not used"));
  }
  async sourceSync(
    job: OpenTofuSourceSyncJob,
  ): Promise<OpenTofuSourceSyncResult> {
    this.calls.push(job);
    await this.onSourceSync?.(job);
    if (this.fail) throw new Error("runner exploded");
    return {
      repositoryInstallMetadata: { status: "absent" },
      repositoryManifest: { status: "absent" },
      repositoryModules: { status: "ready", scopePath: ".", modules: [] },
      ...this.result,
    };
  }
  async cleanupUnusedSourceArchive(input: {
    readonly runId: string;
    readonly archiveRef: string;
    readonly canonicalSnapshotId: string;
  }): Promise<void> {
    this.cleanupCalls.push(input);
    if (this.cleanupFailure) throw new Error("cleanup failed");
  }
}

class ArchiveReferenceCountingStore extends InMemoryOpenTofuControlStore {
  snapshotReferenceChecks = 0;
  foreignReferenceChecks = 0;

  override hasSourceSnapshotArchiveReference(archiveRef: string, sourceId?: string): Promise<boolean> {
    this.snapshotReferenceChecks++;
    return super.hasSourceSnapshotArchiveReference(archiveRef, sourceId);
  }

  override hasForeignSourceArchiveReference(archiveRef: string, sourceId: string): Promise<boolean> {
    this.foreignReferenceChecks++;
    return super.hasForeignSourceArchiveReference(archiveRef, sourceId);
  }
}

class SettlementReplacementStore extends InMemoryOpenTofuControlStore {
  #replacement?: Capsule;

  replaceBeforeNextSourceSyncSettlement(replacement: Capsule): void {
    this.#replacement = replacement;
  }

  override async commitSourceSyncSuccess(
    input: CommitSourceSyncSuccessInput,
  ): Promise<CommitSourceSyncSuccessResult> {
    const replacement = this.#replacement;
    this.#replacement = undefined;
    if (replacement) await this.putCapsule(replacement);
    return await super.commitSourceSyncSuccess(input);
  }
}

class NoSnapshotEnumerationStore extends InMemoryOpenTofuControlStore {
  override listSourceSnapshots(): Promise<readonly SourceSnapshot[]> {
    throw new Error("source consumer must use the bounded lane lookup");
  }
}

class SettlementSourceDriftStore extends InMemoryOpenTofuControlStore {
  #settling = false;

  override async commitSourceSyncSuccess(
    input: CommitSourceSyncSuccessInput,
  ): Promise<CommitSourceSyncSuccessResult> {
    this.#settling = true;
    try {
      return await super.commitSourceSyncSuccess(input);
    } finally {
      this.#settling = false;
    }
  }

  override async getSource(id: string) {
    const source = await super.getSource(id);
    if (this.#settling && source) {
      this.#settling = false;
      await this.putSource({ ...source, updatedAt: "2026-06-06T00:01:00.000Z" });
    }
    return source;
  }
}

class TransientWorkspaceManagementReadStore extends InMemoryOpenTofuControlStore {
  #rejectNextWorkspaceManagementRead = false;

  rejectNextWorkspaceManagementRead(): void {
    this.#rejectNextWorkspaceManagementRead = true;
  }

  override async getWorkspaceManagement(workspaceId: string) {
    if (this.#rejectNextWorkspaceManagementRead) {
      this.#rejectNextWorkspaceManagementRead = false;
      throw new Error("transient Workspace management read failure");
    }
    return await super.getWorkspaceManagement(workspaceId);
  }
}

/** Pauses the DLQ read after the observed SourceSync row is returned. */
class MarkRunFailedSourceSyncReadStore extends InMemoryOpenTofuControlStore {
  #pauseNextRead = false;
  #readCaptured = deferred<void>();
  #releaseRead = deferred<void>();

  armSourceSyncReadPause(): void {
    this.#pauseNextRead = true;
    this.#readCaptured = deferred<void>();
    this.#releaseRead = deferred<void>();
  }

  waitForSourceSyncRead(): Promise<void> {
    return this.#readCaptured.promise;
  }

  releaseSourceSyncRead(): void {
    this.#releaseRead.resolve();
  }

  override async getSourceSyncRun(id: string): Promise<SourceSyncRun | undefined> {
    const run = await super.getSourceSyncRun(id);
    if (this.#pauseNextRead) {
      this.#pauseNextRead = false;
      this.#readCaptured.resolve();
      await this.#releaseRead.promise;
    }
    return run;
  }
}

class CountingMintVault extends StaticSecretConnectionVault {
  mintCalls = 0;

  override async mintForPhase(_request: MintRequest): Promise<PhaseMintBundle> {
    this.mintCalls += 1;
    return new PhaseMintBundle({ env: {} });
  }
}

function build(
  options: {
    readonly now?: () => number;
    readonly runRenewalIntervalMs?: number;
    readonly store?: OpenTofuControlStore;
    readonly seedWorkspace?: boolean;
    readonly vault?: StaticSecretConnectionVault;
  } = {},
) {
  const store = options.store ?? new InMemoryOpenTofuControlStore();
  // Source-sync admission now requires a durable active Workspace authority;
  // keep this consumer fixture explicit so dispatch tests reach the runner
  // and terminal-CAS assertions below.
  if (options.seedWorkspace !== false) {
    void store.putWorkspace({
      id: "workspace_1",
      handle: "workspace-1",
      displayName: "Workspace 1",
      type: "personal",
      ownerUserId: "user_1",
      createdAt: TEST_TIME,
      updatedAt: TEST_TIME,
    });
  }
  let counter = 0;
  const newId = (prefix: string) =>
    `${prefix}_test${(counter += 1).toString().padStart(8, "0")}`;
  const vault =
    options.vault ??
    new StaticSecretConnectionVault({
      store,
      crypto: new PartitionedSecretBoundaryCrypto({
        globalPassphrase: "test-passphrase-0123456789-abcdef-0123456789",
      }),
      now: () => new Date(TEST_TIME),
      newId: () => newId("conn"),
      sourceCredentialDrivers: REFERENCE_SOURCE_CREDENTIAL_DRIVERS,
    });
  const sourcesService = new SourcesService({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    now: () => new Date(TEST_TIME),
    newId,
    newHookSecret: () => "whk_secret",
  });
  const runner = new StubRunner();
  const controller = new OpenTofuController({
    store,
    vault,
    sourcesService,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    runner: runner as never,
    now: options.now ?? (() => 1_000),
    ...(options.runRenewalIntervalMs !== undefined
      ? { runRenewalIntervalMs: options.runRenewalIntervalMs }
      : {}),
  });
  return { store, vault, sourcesService, runner, controller };
}

function sourceSnapshot(over: Partial<SourceSnapshot> = {}): SourceSnapshot {
  return {
    id: "snap_prev",
    origin: "git",
    workspaceId: "workspace_1",
    sourceId: "src_test00000001",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
    ref: "main",
    resolvedCommit: "old123",
    path: ".",
    archiveRef:
      "workspaces/workspace_1/sources/src_test00000001/snapshots/snap_prev/source.tar.zst",
    archiveDigest: "sha256:" + "b".repeat(64),
    archiveSizeBytes: 1024,
    repositoryInstallMetadata: { status: "absent" },
    repositoryManifest: { status: "absent" },
    repositoryModules: { status: "ready", scopePath: ".", modules: [] },
    fetchedByRunId: "ssr_prev",
    fetchedAt: TEST_TIME,
    ...over,
  };
}

async function seedActiveCapsuleOnSnapshot(input: {
  readonly store: OpenTofuControlStore;
  readonly sourceId: string;
  readonly snapshot: SourceSnapshot;
}): Promise<void> {
  const existingSource = await input.store.getSource(input.sourceId);
  const { capsule } = await seedCapsuleModel(input.store, {
    workspaceId: "workspace_1",
    capsuleId: "capsule_active",
    sourceId: input.sourceId,
    snapshotId: input.snapshot.id,
    withoutSnapshot: true,
  });
  // The model fixture claims this Source for its Capsule. Restore the exact
  // reviewed Git and hook configuration from SourcesService without erasing
  // the new immutable owner claim.
  if (existingSource) {
    const claimed = await input.store.getSource(input.sourceId);
    if (claimed?.ownerCapsuleId !== capsule.id) {
      throw new Error("fixture Source was not claimed by its Capsule");
    }
    await input.store.putSource({
      ...existingSource,
      ownerCapsuleId: claimed.ownerCapsuleId,
    });
  }
  await input.store.putSourceSnapshot(input.snapshot);
  const planRun: PlanRun = {
    id: "plan_prev",
    workspaceId: capsule.workspaceId,
    capsuleId: capsule.id,
    source: {
      kind: "git",
      url: input.snapshot.url,
      commit: input.snapshot.resolvedCommit,
    },
    sourceDigest: "sha256:source-prev",
    operation: "update",
    runnerProfileId: "opentofu-default",
    variablesDigest: "sha256:variables-prev",
    requiredProviders: [],
    status: "succeeded",
    policy: { status: "passed", reasons: [], checkedAt: 1 },
    policyDecisionDigest: "sha256:policy-prev",
    planDigest: "sha256:plan-prev",
    sourceSnapshotId: input.snapshot.id,
    auditEvents: [],
    createdAt: 1,
    updatedAt: 1,
  };
  const applyRun: ApplyRun = {
    id: "apply_prev",
    planRunId: planRun.id,
    workspaceId: capsule.workspaceId,
    capsuleId: capsule.id,
    stateVersionId: "state_prev",
    operation: "update",
    runnerProfileId: "opentofu-default",
    status: "succeeded",
    expected: {
      planRunId: planRun.id,
      capsuleId: capsule.id,
      runnerProfileId: planRun.runnerProfileId,
      sourceDigest: planRun.sourceDigest,
      variablesDigest: planRun.variablesDigest,
      policyDecisionDigest: planRun.policyDecisionDigest,
      planDigest: planRun.planDigest!,
      planArtifactDigest: "sha256:artifact-prev",
    },
    stateBackend: { kind: "operator-managed", ref: "state://test" },
    stateLock: { status: "recorded", backendRef: "state://test" },
    auditEvents: [],
    createdAt: 1,
    updatedAt: 1,
  };
  await input.store.putPlanRun(planRun);
  await input.store.putApplyRun(applyRun);
  await input.store.putStateVersion({
    id: "state_prev",
    workspaceId: capsule.workspaceId,
    capsuleId: capsule.id,
    environment: capsule.environment,
    generation: 1,
    stateRef: "state-ref-prev",
    digest: "sha256:state-prev",
    createdByRunId: applyRun.id,
    createdAt: TEST_TIME,
  });
  await input.store.putCapsule({
    ...capsule,
    currentStateGeneration: 1,
    currentStateVersionId: "state_prev",
    status: "active",
    updatedAt: TEST_TIME,
  });
}

test("source_sync consumer (public repo) records a snapshot and lastSeenCommit", async () => {
  const { store, sourcesService, runner, controller } = build();
  runner.result = {
    ...runner.result,
    phaseTimings: [
      {
        phase: "source_ref_resolve",
        startedAt: "2026-06-06T00:00:01.000Z",
        finishedAt: "2026-06-06T00:00:01.042Z",
        durationMs: 42,
      },
      {
        phase: "source_archive_upload",
        startedAt: "2026-06-06T00:00:02.000Z",
        finishedAt: "2026-06-06T00:00:02.125Z",
        durationMs: 125,
      },
    ],
  };
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const { run } = await controller.createSourceSync(source.id);

  await controller.dispatchQueuedRun({
    action: "source_sync",
    runId: run.id,
    workspaceId: "workspace_1",
  });

  // Public repo: no credentials were minted.
  expect(runner.calls).toHaveLength(1);
  expect(runner.calls[0].credentials).toBeUndefined();
  expect(runner.calls[0].archiveRef).toBe(run.archiveRef);

  const finished = await store.getSourceSyncRun(run.id);
  expect(finished?.status).toBe("succeeded");
  expect(finished?.resolvedCommit).toBe("abc123def456");
  expect(finished?.archiveDigest).toBe(runner.result.archiveDigest);
  expect(finished?.phaseTimings?.map((timing) => timing.phase)).toEqual([
    "source_ref_resolve",
    "source_archive_upload",
  ]);
  expect((await controller.getRunLogs(run.id)).diagnostics).toContainEqual({
    severity: "info",
    message: "source sync phase timings recorded",
    detail: "source_ref_resolve=42ms, source_archive_upload=125ms",
  });

  const snapshots = await store.listSourceSnapshots(source.id);
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0].resolvedCommit).toBe("abc123def456");
  expect(snapshots[0].archiveRef).toBe(run.archiveRef);
  expect(runner.cleanupCalls).toEqual([]);

  const stored = await store.getSource(source.id);
  expect(stored?.lastSeenCommit).toBe("abc123def456");
  expect(await store.listCredentialMintEventsForRun(run.id)).toEqual([]);
});

test("source_sync rejects a runner result that resolves a different immutable Source revision", async () => {
  const { store, sourcesService, runner, controller } = build();
  const requested = "a".repeat(40);
  runner.result = {
    ...runner.result,
    resolvedCommit: "b".repeat(40),
  };
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "pinned-repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: requested,
  });
  const { run } = await controller.createSourceSync(source.id);

  await controller.dispatchQueuedRun({
    action: "source_sync",
    runId: run.id,
    workspaceId: "workspace_1",
  });

  const finished = await store.getSourceSyncRun(run.id);
  expect(finished?.status).toBe("failed");
  expect(finished?.errorCode).toBe("source_revision_mismatch");
  expect(finished?.resolvedCommit).toBeUndefined();
  expect(await store.listSourceSnapshots(source.id)).toEqual([]);
  expect((await store.getSource(source.id))?.lastSeenCommit).toBeUndefined();
});

test("source_sync fails terminally when the selected runner lacks source-sync capability", async () => {
  const store = new InMemoryOpenTofuControlStore();
  await store.putWorkspace({
    id: "workspace_1",
    handle: "workspace-1",
    displayName: "Workspace 1",
    type: "personal",
    ownerUserId: "user_1",
    createdAt: TEST_TIME,
    updatedAt: TEST_TIME,
  });
  const artifactReferenceAllocator = new ObjectKeyArtifactReferenceAllocator();
  const sourcesService = new SourcesService({
    store,
    artifactReferenceAllocator,
    now: () => new Date(TEST_TIME),
    newId: (prefix) => `${prefix}_missing_capability`,
    newHookSecret: () => "whk_secret",
  });
  const controller = new OpenTofuController({
    store,
    sourcesService,
    artifactReferenceAllocator,
    now: () => 1_000,
    newId: (prefix) => `${prefix}_missing_capability`,
  });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://example.com/acme/repo.git",
  });
  const { run } = await controller.createSourceSync(source.id);

  const finished = await controller.runQueuedSourceSync(run.id);

  expect(finished?.status).toBe("failed");
  expect(finished?.errorCode).toBe("runner_capability_missing");
  expect((await controller.getRun(run.id)).errorCode).toBe(
    "runner_capability_missing",
  );
  expect(await controller.getRunLogs(run.id)).toEqual(
    expect.objectContaining({
      diagnostics: [
        expect.objectContaining({
          severity: "error",
          code: "runner_capability_missing",
        }),
      ],
    }),
  );
});

test("source_sync consumer timestamps stale projections at terminal Run settlement", async () => {
  const terminalTime = "2026-06-06T00:00:10.000Z";
  const { store, sourcesService, runner, controller } = build({ now: () => Date.parse(terminalTime) });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  await seedActiveCapsuleOnSnapshot({
    store,
    sourceId: source.id,
    snapshot: sourceSnapshot({ sourceId: source.id, fetchedAt: "2019-01-01T00:00:00.000Z" }),
  });
  await store.putSourceSnapshot(sourceSnapshot({
    id: "snap_reused",
    sourceId: source.id,
    resolvedCommit: "new123",
    fetchedAt: "2020-01-01T00:00:00.000Z",
    archiveRef: `workspaces/workspace_1/sources/${source.id}/snapshots/snap_reused/source.tar.zst`,
    archiveDigest: "sha256:" + "c".repeat(64),
    archiveSizeBytes: 2048,
  }));
  runner.result = {
    resolvedCommit: "new123",
    archiveDigest: "sha256:" + "c".repeat(64),
    archiveSizeBytes: 2048,
  };

  const { run } = await controller.createSourceSync(source.id);
  await controller.runQueuedSourceSync(run.id);

  const capsule = await store.getCapsule("capsule_active");
  expect(capsule?.status).toBe("stale");
  expect(capsule?.updatedAt).toBe(terminalTime);
  expect((await store.getSourceSyncRun(run.id))?.finishedAt).toBe(terminalTime);
  expect((await store.getSourceSyncRun(run.id))?.snapshotId).toBe("snap_reused");
  expect((await store.getSourceSnapshot("snap_reused"))?.fetchedAt).toBe("2020-01-01T00:00:00.000Z");
  const activity = await store.listActivityEvents("workspace_1", { limit: 10 });
  expect(activity).toContainEqual(
    expect.objectContaining({
      action: "capsule.stale",
      targetId: "capsule_active",
      metadata: expect.objectContaining({
        reason: "source_ref_changed",
        sourceId: source.id,
        previousResolvedCommit: "old123",
        resolvedCommit: "new123",
      }),
    }),
  );
  expect(activity.find((event) => event.action === "capsule.stale")?.createdAt).toBe(terminalTime);
});

test("source_sync finalizes a pre-drain claim but does not enqueue auto-update work after drain", async () => {
  const { store, sourcesService, runner, controller } = build();
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const previous = sourceSnapshot({ sourceId: source.id });
  await seedActiveCapsuleOnSnapshot({
    store,
    sourceId: source.id,
    snapshot: previous,
  });
  const observedCapsule = (await store.patchCapsule("capsule_active", {
    autoUpdate: true,
  }))!;
  expect(observedCapsule.autoUpdate).toBe(true);
  runner.result = {
    resolvedCommit: "new123",
    archiveDigest: "sha256:" + "c".repeat(64),
    archiveSizeBytes: 2048,
  };

  const { run } = await controller.createSourceSync(source.id);
  const claimed = deferred<void>();
  const release = deferred<void>();
  runner.onSourceSync = async () => {
    claimed.resolve();
    const management = await store.getWorkspaceManagement(source.workspaceId);
    await store.beginWorkspaceDraining(source.workspaceId, {
      workspaceId: source.workspaceId,
      managementState: "active",
      managementEpoch: management!.managementEpoch,
    });
    await release.promise;
  };

  const completion = controller.runQueuedSourceSync(run.id);
  await claimed.promise;
  release.resolve();
  await completion;

  expect((await store.getSourceSyncRun(run.id))?.status).toBe("succeeded");
  expect(await store.listSourceSnapshots(source.id)).toHaveLength(2);
  expect((await store.getSource(source.id))?.lastSeenCommit).toBe("new123");
  expect((await store.getCapsule("capsule_active"))?.status).toBe("stale");
  expect(
    (await store.getCapsule("capsule_active"))
      ?.autoUpdateAttemptSourceSnapshotId,
  ).toBeUndefined();
  expect(
    (await store.listRunsByWorkspace("workspace_1")).filter((row) =>
      row.id.startsWith("plan_"),
    ),
  ).toHaveLength(1);
});

test("source_sync completion after drain and resume cannot mint follow-up work from a newer authority epoch", async () => {
  const database = new SqliteFakeD1();
  await ensureD1OpenTofuLedgerSchema(database);
  const store = new CloudflareD1OpenTofuControlStore(database);
  await store.putWorkspace({
    id: "workspace_1",
    handle: "workspace-1",
    displayName: "Workspace 1",
    type: "personal",
    ownerUserId: "user_1",
    createdAt: TEST_TIME,
    updatedAt: TEST_TIME,
  });
  const { sourcesService, runner, controller } = build({
    store,
    seedWorkspace: false,
  });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const previous = sourceSnapshot({ sourceId: source.id });
  await seedActiveCapsuleOnSnapshot({
    store,
    sourceId: source.id,
    snapshot: previous,
  });
  const optedIn = await store.patchCapsule("capsule_active", {
    autoUpdate: true,
  });
  expect(optedIn?.autoUpdate).toBe(true);
  runner.result = {
    resolvedCommit: "new123",
    archiveDigest: "sha256:" + "c".repeat(64),
    archiveSizeBytes: 2048,
  };

  const { run } = await controller.createSourceSync(source.id);
  const originalAuthority = await store.getRunManagementAuthority({
    id: run.id,
    workspaceId: run.workspaceId,
    kind: "source_sync",
  });
  expect(originalAuthority).toEqual({
    workspaceId: "workspace_1",
    managementState: "active",
    managementEpoch: 1,
  });

  const claimed = deferred<void>();
  const resumed = deferred<void>();
  const release = deferred<void>();
  runner.onSourceSync = async () => {
    claimed.resolve();
    const active = await store.getWorkspaceManagement(source.workspaceId);
    if (!active || active.managementState !== "active") {
      throw new Error("source-sync Workspace management is not active");
    }
    const draining = await store.beginWorkspaceDraining(
      source.workspaceId,
      {
        workspaceId: active.workspaceId,
        managementState: "active",
        managementEpoch: active.managementEpoch,
      },
    );
    expect(draining.status).toBe("started");
    // There is intentionally no public resume API yet. Use the actual D1
    // fixture's raw SQL to emulate the operator resume at a newer epoch while
    // this already-claimed SourceSync remains running.
    await database
      .prepare(
        "update workspaces set management_state = 'active', management_epoch = 3 where id = ?",
      )
      .bind(source.workspaceId)
      .run();
    resumed.resolve();
    await release.promise;
  };

  const completion = controller.runQueuedSourceSync(run.id);
  await claimed.promise;
  await resumed.promise;
  expect(await store.getWorkspaceManagement(source.workspaceId)).toEqual({
    workspaceId: source.workspaceId,
    managementState: "active",
    managementEpoch: 3,
  });
  release.resolve();
  await completion;

  expect((await store.getSourceSyncRun(run.id))?.status).toBe("succeeded");
  expect(await store.listSourceSnapshots(source.id)).toHaveLength(2);
  expect((await store.getSource(source.id))?.lastSeenCommit).toBe("new123");
  expect((await store.getCapsule("capsule_active"))?.status).toBe("stale");
  expect(
    (await store.getCapsule("capsule_active"))
      ?.autoUpdateAttemptSourceSnapshotId,
  ).toBeUndefined();
  expect(
    (await store.listRunsByWorkspace(source.workspaceId)).filter((row) =>
      row.id.startsWith("plan_"),
    ),
  ).toHaveLength(1);
});

test("source_sync does not claim a queued run after Workspace resumes at a newer management epoch", async () => {
  const client = await PGliteSqlClient.create();
  pgClients.push(client);
  const store = new SqlOpenTofuControlStore({ client });
  await store.putWorkspace({
    id: "workspace_1",
    handle: "workspace-1",
    displayName: "Workspace 1",
    type: "personal",
    ownerUserId: "user_1",
    createdAt: TEST_TIME,
    updatedAt: TEST_TIME,
  });
  const sourceConnection: ProviderConnection = {
    id: "conn_source_epoch",
    workspaceId: "workspace_1",
    scope: "workspace",
    provider: "source_git_https_token",
    providerSource: "git",
    kind: "source_git_https_token",
    materialization: "secret",
    status: "pending",
    envNames: ["GIT_HTTPS_TOKEN"],
    createdAt: TEST_TIME,
    updatedAt: TEST_TIME,
  };
  await store.putConnection(sourceConnection);
  const vault = new CountingMintVault({
    store,
    crypto: new PartitionedSecretBoundaryCrypto({
      globalPassphrase: "test-passphrase-0123456789-abcdef-0123456789",
    }),
    now: () => new Date(TEST_TIME),
    newId: () => "conn_source_epoch_generated",
    sourceCredentialDrivers: REFERENCE_SOURCE_CREDENTIAL_DRIVERS,
  });
  const { sourcesService, runner, controller } = build({
    store,
    seedWorkspace: false,
    vault,
  });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "epoch-guarded-repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
    authConnectionId: sourceConnection.id,
  });
  const { run } = await controller.createSourceSync(source.id);
  expect(run.status).toBe("queued");

  const active = await store.getWorkspaceManagement(source.workspaceId);
  expect(active).toEqual({
    workspaceId: source.workspaceId,
    managementState: "active",
    managementEpoch: 1,
  });
  await store.beginWorkspaceDraining(source.workspaceId, {
    workspaceId: source.workspaceId,
    managementState: "active",
    managementEpoch: active!.managementEpoch,
  });
  await client.exec(
    "update takosumi_workspaces set management_state = 'active', management_epoch = 3 where id = 'workspace_1'",
  );
  expect(await store.getWorkspaceManagement(source.workspaceId)).toEqual({
    workspaceId: source.workspaceId,
    managementState: "active",
    managementEpoch: 3,
  });

  const delayed = await controller.runQueuedSourceSync(run.id);

  expect(delayed).toMatchObject({ id: run.id, status: "queued" });
  expect(await store.getSourceSyncRun(run.id)).toMatchObject({
    id: run.id,
    status: "queued",
  });
  expect(runner.calls).toEqual([]);
  expect(vault.mintCalls).toBe(0);
  expect(await store.listSourceSnapshots(source.id)).toEqual([]);
});

test("source_sync continues stale finalization when the first auto-update gate read is transiently unavailable", async () => {
  const store = new TransientWorkspaceManagementReadStore();
  const { sourcesService, runner, controller } = build({ store });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const previous = sourceSnapshot({ sourceId: source.id });
  await seedActiveCapsuleOnSnapshot({
    store,
    sourceId: source.id,
    snapshot: previous,
  });

  const secondSourceId = "src_second_app";
  const secondSnapshot = sourceSnapshot({
    ...previous,
    id: "snap_second",
    sourceId: secondSourceId,
    archiveRef: `workspaces/workspace_1/sources/${secondSourceId}/snapshots/snap_second/source.tar.zst`,
  });
  const { capsule: secondCapsule } = await seedCapsuleModel(store, {
    workspaceId: "workspace_1",
    capsuleId: "capsule_second",
    sourceId: secondSourceId,
    snapshotId: secondSnapshot.id,
    installConfigId: "cfg_fixture_second",
    name: "second",
    withoutSnapshot: true,
  });
  const previousPlan = await store.getPlanRun("plan_prev");
  const previousApply = await store.getApplyRun("apply_prev");
  const previousState = await store.getStateVersion("state_prev");
  if (!previousPlan || !previousApply || !previousState) {
    throw new Error("source_sync stale-finalization fixture is incomplete");
  }
  await store.putSourceSnapshot(secondSnapshot);
  await store.putPlanRun({
    ...previousPlan,
    id: "plan_second",
    capsuleId: secondCapsule.id,
    sourceSnapshotId: secondSnapshot.id,
  });
  await store.putApplyRun({
    ...previousApply,
    id: "apply_second",
    planRunId: "plan_second",
    capsuleId: secondCapsule.id,
    stateVersionId: "state_second",
    expected: {
      ...previousApply.expected,
      planRunId: "plan_second",
      capsuleId: secondCapsule.id,
    },
  });
  await store.putStateVersion({
    ...previousState,
    id: "state_second",
    capsuleId: secondCapsule.id,
    createdByRunId: "apply_second",
  });
  await store.putCapsule({
    ...secondCapsule,
    currentStateGeneration: 1,
    currentStateVersionId: "state_second",
    status: "active",
    updatedAt: TEST_TIME,
  });
  const optedIn = await store.patchCapsule("capsule_active", {
    autoUpdate: true,
  });
  expect(optedIn?.autoUpdate).toBe(true);

  runner.result = {
    resolvedCommit: "new123",
    archiveDigest: "sha256:" + "c".repeat(64),
    archiveSizeBytes: 2048,
  };
  const { run } = await controller.createSourceSync(source.id);
  // Arm after admission so this is the first post-commit auto-update gate
  // read, not the Source-sync Workspace admission read.
  runner.onSourceSync = async () => {
    store.rejectNextWorkspaceManagementRead();
  };
  await expect(controller.runQueuedSourceSync(run.id)).rejects.toThrow("transient Workspace management read failure");

  const finished = await store.getSourceSyncRun(run.id);
  expect(finished?.status).toBe("succeeded");
  expect(finished?.snapshotId).toBeDefined();
  expect(await store.listSourceSnapshots(source.id)).toHaveLength(2);
  expect((await store.getSource(source.id))?.lastSeenCommit).toBe("new123");
  expect((await store.getCapsule("capsule_active"))?.status).toBe("stale");
  expect((await store.getCapsule("capsule_second"))?.status).toBe("active");
  expect(
    (await store.listActivityEvents("workspace_1", { limit: 10 }))
      .filter((event) => event.action === "capsule.stale")
      .map((event) => event.targetId),
  ).toEqual(["capsule_active"]);
  // The opted-in Capsule whose management state was unknown must not receive
  // an automatic attempt; no follow-on Plan was admitted for either Capsule.
  expect(
    (await store.getCapsule("capsule_active"))
      ?.autoUpdateAttemptSourceSnapshotId,
  ).toBeUndefined();
  expect(
    (await store.listRunsByWorkspace("workspace_1")).filter((row) =>
      row.id.startsWith("plan_"),
    ),
  ).toHaveLength(2);
});

test("source_sync leaves a Capsule advanced before settlement and its hooks untouched", async () => {
  const store = new SettlementReplacementStore();
  const { sourcesService, runner, controller } = build({ store });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  await seedActiveCapsuleOnSnapshot({
    store,
    sourceId: source.id,
    snapshot: sourceSnapshot({ sourceId: source.id }),
  });
  const observed = (await store.patchCapsule("capsule_active", {
    autoUpdate: true,
  }))!;
  const newer: Capsule = {
    ...observed,
    currentStateVersionId: "state_concurrent",
    currentStateGeneration: 9,
    status: "error",
    compatibilityStatus: "needs_patch",
    updatedAt: "2026-06-06T00:00:01.000Z",
  };
  store.replaceBeforeNextSourceSyncSettlement(newer);
  runner.result = {
    resolvedCommit: "new123",
    archiveDigest: "sha256:" + "c".repeat(64),
    archiveSizeBytes: 2048,
  };

  const { run } = await controller.createSourceSync(source.id);
  await controller.runQueuedSourceSync(run.id);

  expect(await store.getCapsule("capsule_active")).toEqual(newer);
  expect(
    await store.listActivityEvents("workspace_1", { limit: 10 }),
  ).not.toContainEqual(
    expect.objectContaining({
      action: "capsule.stale",
      targetId: "capsule_active",
    }),
  );
  expect(
    (await store.getCapsule("capsule_active"))
      ?.autoUpdateAttemptSourceSnapshotId,
  ).toBeUndefined();
});

test("source_sync does not stale a Capsule adopted on a different Git ref lane", async () => {
  const { store, sourcesService, runner, controller } = build();
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  await seedActiveCapsuleOnSnapshot({
    store,
    sourceId: source.id,
    snapshot: sourceSnapshot({
      sourceId: source.id,
      ref: "refs/heads/release/v2",
      resolvedCommit: "release-old",
    }),
  });
  runner.result = {
    resolvedCommit: "main-new",
    archiveDigest: "sha256:" + "c".repeat(64),
    archiveSizeBytes: 2048,
  };

  const { run } = await controller.createSourceSync(source.id);
  await controller.runQueuedSourceSync(run.id);

  expect((await store.getCapsule("capsule_active"))?.status).toBe("active");
  expect(await store.listActivityEvents("workspace_1", { limit: 10 })).toEqual(
    [],
  );
});

test("a non-default ref sync only stales Capsules on that adopted lane and does not rewrite Source default polling state", async () => {
  const { store, sourcesService, runner, controller } = build();
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const releaseRef = "refs/heads/release/v2";
  await seedActiveCapsuleOnSnapshot({
    store,
    sourceId: source.id,
    snapshot: sourceSnapshot({
      sourceId: source.id,
      ref: releaseRef,
      resolvedCommit: "release-old",
    }),
  });
  runner.result = {
    resolvedCommit: "release-new",
    archiveDigest: "sha256:" + "d".repeat(64),
    archiveSizeBytes: 2048,
  };

  const { run } = await controller.createSourceSync(source.id, {
    intent: "manual_plan",
    coordinator: {
      ref: releaseRef,
      path: ".",
      runId: "ssr_tracking01",
      snapshotId: "snap_tracking01",
    },
  });
  await controller.runQueuedSourceSync(run.id);

  expect((await store.getCapsule("capsule_active"))?.status).toBe("stale");
  expect((await store.getSource(source.id))?.lastSeenCommit).toBeUndefined();
});

test("Source reconciliation converges its default to the owner adopted lane", async () => {
  const { store, sourcesService, controller } = build();
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  await seedActiveCapsuleOnSnapshot({
    store,
    sourceId: source.id,
    snapshot: sourceSnapshot({
      sourceId: source.id,
      ref: "refs/heads/release/v2",
      resolvedCommit: "release-old",
    }),
  });

  const runs = await controller.createSourceReconciliationSyncs(source.id);

  expect(runs.map(({ run }) => [run.ref, run.path, run.intent])).toEqual([
    ["refs/heads/release/v2", ".", "observe"],
  ]);
  expect((await store.getSource(source.id))?.defaultRef).toBe("refs/heads/release/v2");
});

test("source_sync consumer does not mark Capsules stale when only the snapshot id changes for the same commit", async () => {
  const { store, sourcesService, runner, controller } = build();
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  await seedActiveCapsuleOnSnapshot({
    store,
    sourceId: source.id,
    snapshot: sourceSnapshot({
      sourceId: source.id,
      resolvedCommit: runner.result.resolvedCommit,
      archiveDigest: runner.result.archiveDigest,
      archiveSizeBytes: runner.result.archiveSizeBytes,
    }),
  });

  const { run } = await controller.createSourceSync(source.id);
  await controller.runQueuedSourceSync(run.id);

  const capsule = await store.getCapsule("capsule_active");
  expect(capsule?.status).toBe("active");
  expect(await store.listActivityEvents("workspace_1", { limit: 10 })).toEqual(
    [],
  );
});

test("source_sync consumer reuses an unchanged SourceSnapshot archive", async () => {
  const store = new ArchiveReferenceCountingStore();
  const { sourcesService, runner, controller } = build({ store });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const previousArchiveKey =
    "workspaces/workspace_1/sources/src_prev/snapshots/snap_prev/source.tar.zst";
  const previousDigest = "sha256:" + "b".repeat(64);
  await store.putSourceSnapshot({
    id: "snap_prev",
    origin: "git",
    workspaceId: "workspace_1",
    sourceId: source.id,
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
    ref: "main",
    resolvedCommit: "abc123def456",
    path: ".",
    archiveRef: previousArchiveKey,
    archiveDigest: previousDigest,
    archiveSizeBytes: 2048,
    repositoryInstallMetadata: { status: "absent" },
    repositoryManifest: { status: "absent" },
    repositoryModules: { status: "ready", scopePath: ".", modules: [] },
    fetchedByRunId: "ssr_prev",
    fetchedAt: "1970-01-01T00:00:00.000Z",
  });
  runner.onSourceSync = async (job) => {
    expect(job.reuseSnapshot).toEqual({
      id: "snap_prev",
      resolvedCommit: "abc123def456",
      archiveRef: previousArchiveKey,
      archiveDigest: previousDigest,
      archiveSizeBytes: 2048,
    });
    runner.result = {
      resolvedCommit: job.reuseSnapshot!.resolvedCommit,
      archiveDigest: job.reuseSnapshot!.archiveDigest,
      archiveSizeBytes: job.reuseSnapshot!.archiveSizeBytes,
      archiveRef: job.reuseSnapshot!.archiveRef,
    };
  };
  runner.cleanupFailure = true;
  const { run } = await controller.createSourceSync(source.id);

  await controller.dispatchQueuedRun({
    action: "source_sync",
    runId: run.id,
    workspaceId: "workspace_1",
  });

  expect(runner.calls).toHaveLength(1);
  const finished = await store.getSourceSyncRun(run.id);
  expect(finished?.status).toBe("succeeded");
  expect(finished?.archiveDigest).toBe(previousDigest);
  expect(finished?.snapshotId).toBe("snap_prev");
  const snapshots = await store.listSourceSnapshots(source.id);
  expect(snapshots).toHaveLength(1);
  const reused = snapshots[0];
  expect(reused?.id).toBe("snap_prev");
  expect(reused?.archiveRef).toBe(previousArchiveKey);
  expect(reused?.archiveDigest).toBe(previousDigest);
  expect(reused?.archiveSizeBytes).toBe(2048);
  expect(runner.cleanupCalls).toHaveLength(0);
  expect(store.snapshotReferenceChecks).toBe(0);
  expect(store.foreignReferenceChecks).toBe(0);
  // A terminal redelivery lacks a persisted upload observation. It can still
  // conservatively retry custody; the R2 host checks object existence first.
  await controller.runQueuedSourceSync(run.id);
  expect(runner.cleanupCalls).toHaveLength(1);
  expect(store.snapshotReferenceChecks).toBe(1);
  expect(store.foreignReferenceChecks).toBe(1);
  runner.cleanupFailure = false;
  await controller.runQueuedSourceSync(run.id);
  expect(runner.cleanupCalls).toHaveLength(2);
  expect((await store.getSourceSyncRun(run.id))?.status).toBe("succeeded");
});

test("source_sync consumer reads only the newest exact lane snapshot", async () => {
  const store = new NoSnapshotEnumerationStore();
  const { sourcesService, runner, controller } = build({ store });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1", name: "repo", url: "https://github.com/acme/repo.git", defaultRef: "main",
  });
  const old = sourceSnapshot({ sourceId: source.id, id: "snap_old", resolvedCommit: "old123", fetchedAt: "2020-01-01T00:00:00.000Z" });
  await store.putSourceSnapshot(old);
  await store.putSourceSnapshot({ ...old, id: "snap_latest", resolvedCommit: "new123", fetchedAt: "2021-01-01T00:00:00.000Z" });
  runner.onSourceSync = async (job) => {
    expect(job.reuseSnapshot?.id).toBe("snap_latest");
    runner.result = { resolvedCommit: "new123", archiveDigest: job.reuseSnapshot!.archiveDigest,
      archiveSizeBytes: job.reuseSnapshot!.archiveSizeBytes, archiveRef: job.reuseSnapshot!.archiveRef };
  };
  const { run } = await controller.createSourceSync(source.id);
  await controller.runQueuedSourceSync(run.id);
  expect((await store.getSourceSyncRun(run.id))?.status).toBe("succeeded");
});

test("source_sync preserves an allocated archive referenced by a sibling historical snapshot", async () => {
  const { store, sourcesService, runner, controller } = build();
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1", name: "repo", url: "https://github.com/acme/repo.git", defaultRef: "main",
  });
  const previous = sourceSnapshot({ sourceId: source.id,
    resolvedCommit: runner.result.resolvedCommit, fetchedAt: "1970-01-01T00:00:00.000Z" });
  await store.putSourceSnapshot(previous);
  const { source: sibling } = await sourcesService.createSource({
    workspaceId: "workspace_1", name: "sibling", url: "https://github.com/acme/other.git", defaultRef: "main",
  });
  const { run } = await controller.createSourceSync(source.id);
  await store.putSourceSnapshot(sourceSnapshot({ id: "snap_sibling", sourceId: sibling.id,
    url: sibling.url, archiveRef: run.archiveRef, fetchedAt: "2020-01-01T00:00:00.000Z" }));
  runner.onSourceSync = async (job) => {
    expect(job.reuseSnapshot?.id).toBe(previous.id);
    runner.result = { resolvedCommit: previous.resolvedCommit, archiveDigest: previous.archiveDigest,
      archiveSizeBytes: previous.archiveSizeBytes, archiveRef: previous.archiveRef };
  };
  await controller.runQueuedSourceSync(run.id);
  expect((await store.getSourceSyncRun(run.id))?.status).toBe("succeeded");
  expect((await store.getSourceSyncRun(run.id))?.requestedSnapshotId).toBe(run.snapshotId);
  expect(runner.cleanupCalls).toEqual([]);
});

test("source_sync keeps a new snapshot on a hinted archive when valid observations differ", async () => {
  const { store, sourcesService, runner, controller } = build();
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1", name: "repo", url: "https://github.com/acme/repo.git", defaultRef: "main",
  });
  const previous = sourceSnapshot({ sourceId: source.id, resolvedCommit: "same123" });
  await store.putSourceSnapshot(previous);
  runner.onSourceSync = async (job) => {
    expect(job.reuseSnapshot?.id).toBe(previous.id);
    runner.result = {
      resolvedCommit: "same123", archiveDigest: previous.archiveDigest,
      archiveSizeBytes: previous.archiveSizeBytes, archiveRef: previous.archiveRef,
      repositoryModules: { status: "ready", scopePath: ".", modules: [{
        path: ".", providerPackages: [], rootProviderRequirements: [],
      }] },
    };
  };
  const { run } = await controller.createSourceSync(source.id);
  await controller.runQueuedSourceSync(run.id);
  const terminal = await store.getSourceSyncRun(run.id);
  expect(terminal?.status).toBe("succeeded");
  expect(terminal?.snapshotId).toBe(run.snapshotId);
  expect(terminal?.requestedSnapshotId).toBeUndefined();
  expect((await store.getSourceSnapshot(run.snapshotId!))?.archiveRef).toBe(previous.archiveRef);
  expect(runner.cleanupCalls).toEqual([]);
});

test("source_sync consumer repairs metadata on a reused old snapshot", async () => {
  const { store, sourcesService, runner, controller } = build();
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  await store.putSourceSnapshot({
    id: "snap_without_repository_metadata",
    origin: "git",
    workspaceId: "workspace_1",
    sourceId: source.id,
    url: source.url,
    ref: source.defaultRef,
    resolvedCommit: runner.result.resolvedCommit,
    path: source.defaultPath,
    archiveRef:
      "workspaces/workspace_1/sources/src_old/snapshots/snap_old/source.tar.zst",
    archiveDigest: "sha256:" + "d".repeat(64),
    archiveSizeBytes: 2048,
    fetchedByRunId: "ssr_old",
    fetchedAt: "1970-01-01T00:00:00.000Z",
  });
  runner.onSourceSync = async (job) => {
    expect(job.reuseSnapshot?.id).toBe("snap_without_repository_metadata");
  };

  const { run } = await controller.createSourceSync(source.id);
  await controller.runQueuedSourceSync(run.id);

  expect((await store.getSourceSyncRun(run.id))?.status).toBe("succeeded");
  const snapshots = await store.listSourceSnapshots(source.id);
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]?.id).toBe("snap_without_repository_metadata");
  expect(snapshots[0]?.repositoryInstallMetadata).toEqual({
    status: "absent",
  });
  expect(snapshots[0]?.repositoryManifest).toEqual({
    status: "absent",
  });
  expect(snapshots[0]?.archiveRef).not.toBe(run.archiveRef);
  expect(runner.cleanupCalls).toEqual([expect.objectContaining({ runId: run.id, archiveRef: run.archiveRef, canonicalSnapshotId: snapshots[0]!.id })]);
});

test("source_sync consumer repairs manifest on a reused old snapshot", async () => {
  const { store, sourcesService, runner, controller } = build();
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  await store.putSourceSnapshot({
    id: "snap_without_repository_install_ux",
    origin: "git",
    workspaceId: "workspace_1",
    sourceId: source.id,
    url: source.url,
    ref: source.defaultRef,
    resolvedCommit: runner.result.resolvedCommit,
    path: source.defaultPath,
    archiveRef:
      "workspaces/workspace_1/sources/src_old/snapshots/snap_old/source.tar.zst",
    archiveDigest: "sha256:" + "d".repeat(64),
    archiveSizeBytes: 2048,
    repositoryInstallMetadata: { status: "absent" },
    fetchedByRunId: "ssr_old",
    fetchedAt: "1970-01-01T00:00:00.000Z",
  });
  runner.onSourceSync = async (job) => {
    expect(job.reuseSnapshot?.id).toBe("snap_without_repository_install_ux");
  };

  const { run } = await controller.createSourceSync(source.id);
  await controller.runQueuedSourceSync(run.id);

  expect((await store.getSourceSyncRun(run.id))?.status).toBe("succeeded");
  const snapshots = await store.listSourceSnapshots(source.id);
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]?.id).toBe("snap_without_repository_install_ux");
  expect(snapshots[0]?.repositoryManifest).toEqual({
    status: "absent",
  });
  expect(snapshots[0]?.archiveRef).not.toBe(run.archiveRef);
  expect(runner.cleanupCalls).toHaveLength(1);
});

test("source_sync consumer repairs modules on a reused old snapshot", async () => {
  const { store, sourcesService, runner, controller } = build();
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  await store.putSourceSnapshot({
    id: "snap_without_repository_modules",
    origin: "git",
    workspaceId: "workspace_1",
    sourceId: source.id,
    url: source.url,
    ref: source.defaultRef,
    resolvedCommit: runner.result.resolvedCommit,
    path: source.defaultPath,
    archiveRef:
      "workspaces/workspace_1/sources/src_old/snapshots/snap_old/source.tar.zst",
    archiveDigest: "sha256:" + "d".repeat(64),
    archiveSizeBytes: 2048,
    repositoryInstallMetadata: { status: "absent" },
    repositoryManifest: { status: "absent" },
    fetchedByRunId: "ssr_old",
    fetchedAt: "1970-01-01T00:00:00.000Z",
  });
  runner.onSourceSync = async (job) => {
    expect(job.reuseSnapshot?.id).toBe("snap_without_repository_modules");
  };

  const { run } = await controller.createSourceSync(source.id);
  await controller.runQueuedSourceSync(run.id);

  expect((await store.getSourceSyncRun(run.id))?.status).toBe("succeeded");
  const snapshots = await store.listSourceSnapshots(source.id);
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]?.id).toBe("snap_without_repository_modules");
  expect(snapshots[0]?.repositoryModules).toEqual({
    status: "ready",
    scopePath: ".",
    modules: [],
  });
  expect(snapshots[0]?.archiveRef).not.toBe(run.archiveRef);
  expect(runner.cleanupCalls).toHaveLength(1);
});

test("source_sync consumer does not reuse an archive from a sibling Source in the same Workspace", async () => {
  const { store, sourcesService, runner, controller } = build();
  const { source: firstSource } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo-a",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const { source: secondSource } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo-b",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const previousArchiveKey =
    "workspaces/workspace_1/sources/src_prev/snapshots/snap_prev/source.tar.zst";
  const previousDigest = "sha256:" + "b".repeat(64);
  await store.putSourceSnapshot({
    id: "snap_prev",
    origin: "git",
    workspaceId: "workspace_1",
    sourceId: firstSource.id,
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
    ref: "main",
    resolvedCommit: "abc123def456",
    path: ".",
    archiveRef: previousArchiveKey,
    archiveDigest: previousDigest,
    archiveSizeBytes: 2048,
    repositoryInstallMetadata: { status: "absent" },
    repositoryManifest: { status: "absent" },
    repositoryModules: { status: "ready", scopePath: ".", modules: [] },
    fetchedByRunId: "ssr_prev",
    fetchedAt: "1970-01-01T00:00:00.000Z",
  });
  runner.onSourceSync = async (job) => {
    expect(job.reuseSnapshot).toBeUndefined();
  };
  const { run } = await controller.createSourceSync(secondSource.id);

  await controller.dispatchQueuedRun({
    action: "source_sync",
    runId: run.id,
    workspaceId: "workspace_1",
  });

  expect(runner.calls).toHaveLength(1);
  expect((await store.getSourceSyncRun(run.id))?.status).toBe("succeeded");
  const snapshots = await store.listSourceSnapshots(secondSource.id);
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]?.archiveRef).toBe(run.archiveRef);
  expect(snapshots[0]?.archiveDigest).toBe(runner.result.archiveDigest);
});

test("source_sync consumer recomputes modules before reusing a same-Source pinned commit archive", async () => {
  const { store, sourcesService, runner, controller } = build();
  const pinnedCommit = "ccee6dea39e0797148ec0061fc738a693073890d";
  const { source: secondSource } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo-b",
    url: "https://github.com/acme/repo.git",
    defaultRef: pinnedCommit,
  });
  const previousArchiveKey =
    "workspaces/workspace_1/sources/src_prev/snapshots/snap_prev/source.tar.zst";
  const previousDigest = "sha256:" + "b".repeat(64);
  await store.putSourceSnapshot({
    id: "snap_prev",
    origin: "git",
    workspaceId: "workspace_1",
    sourceId: secondSource.id,
    url: "https://github.com/acme/repo.git",
    defaultRef: pinnedCommit,
    ref: pinnedCommit,
    resolvedCommit: pinnedCommit,
    path: ".",
    archiveRef: previousArchiveKey,
    archiveDigest: previousDigest,
    archiveSizeBytes: 2048,
    repositoryInstallMetadata: { status: "absent" },
    repositoryManifest: { status: "absent" },
    repositoryModules: {
      status: "invalid",
      scopePath: ".",
      reason: "scan_failed",
    },
    fetchedByRunId: "ssr_prev",
    fetchedAt: "1970-01-01T00:00:00.000Z",
  });
  runner.onSourceSync = async (job) => {
    expect(job.reuseSnapshot).toEqual({
      id: "snap_prev",
      resolvedCommit: pinnedCommit,
      archiveRef: previousArchiveKey,
      archiveDigest: previousDigest,
      archiveSizeBytes: 2048,
    });
    runner.result = {
      resolvedCommit: pinnedCommit,
      archiveDigest: previousDigest,
      archiveSizeBytes: 2048,
      archiveRef: previousArchiveKey,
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
    };
  };
  const { run } = await controller.createSourceSync(secondSource.id);

  await controller.dispatchQueuedRun({
    action: "source_sync",
    runId: run.id,
    workspaceId: "workspace_1",
  });

  expect(runner.calls).toHaveLength(1);
  const finished = await store.getSourceSyncRun(run.id);
  expect(finished?.status).toBe("succeeded");
  expect(finished?.resolvedCommit).toBe(pinnedCommit);
  expect(finished?.archiveDigest).toBe(previousDigest);
  const snapshots = await store.listSourceSnapshots(secondSource.id);
  expect(snapshots).toHaveLength(1);
  const refreshed = snapshots[0];
  expect(refreshed?.id).toBe("snap_prev");
  expect(refreshed?.archiveRef).toBe(previousArchiveKey);
  expect(refreshed?.archiveDigest).toBe(previousDigest);
  expect(refreshed?.resolvedCommit).toBe(pinnedCommit);
  expect(refreshed?.repositoryModules).toEqual({
    status: "ready",
    scopePath: ".",
    modules: [
      {
        path: ".",
        providerPackages: [],
        rootProviderRequirements: [],
      },
    ],
  });
});

test("source_sync consumer refreshes invalid manifest metadata before same-Source pinned archive reuse", async () => {
  const { store, sourcesService, runner, controller } = build();
  const pinnedCommit = "ccee6dea39e0797148ec0061fc738a693073890d";
  const { source: secondSource } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo-b",
    url: "https://github.com/acme/repo.git",
    defaultRef: pinnedCommit,
  });
  const previousArchiveKey =
    "workspaces/workspace_1/sources/src_prev/snapshots/snap_prev/source.tar.zst";
  const previousDigest = "sha256:" + "b".repeat(64);
  await store.putSourceSnapshot({
    id: "snap_prev",
    origin: "git",
    workspaceId: "workspace_1",
    sourceId: secondSource.id,
    url: secondSource.url,
    defaultRef: pinnedCommit,
    ref: pinnedCommit,
    resolvedCommit: pinnedCommit,
    path: ".",
    archiveRef: previousArchiveKey,
    archiveDigest: previousDigest,
    archiveSizeBytes: 2048,
    repositoryInstallMetadata: { status: "absent" },
    repositoryManifest: {
      status: "invalid",
      reason: "invalid_document",
      digest: "sha256:" + "d".repeat(64),
    },
    repositoryModules: { status: "ready", scopePath: ".", modules: [] },
    fetchedByRunId: "ssr_prev",
    fetchedAt: "1970-01-01T00:00:00.000Z",
  });
  const freshManifest = {
    status: "present" as const,
    digest: "sha256:" + "d".repeat(64),
    document: {
      apiVersion: "takosumi.com/v2.3" as const,
      kind: "Repository" as const,
      install: {
        modules: {
          ".": {
            inputs: [],
            sourceBuild: {
              commands: [{ argv: ["bun", "run", "build"] }],
              outputs: ["dist"],
            },
          },
        },
      },
    },
  };
  runner.onSourceSync = async (job) => {
    expect(job.reuseSnapshot).toEqual({
      id: "snap_prev",
      resolvedCommit: pinnedCommit,
      archiveRef: previousArchiveKey,
      archiveDigest: previousDigest,
      archiveSizeBytes: 2048,
    });
    runner.result = {
      resolvedCommit: pinnedCommit,
      archiveDigest: previousDigest,
      archiveSizeBytes: 2048,
      archiveRef: previousArchiveKey,
      repositoryManifest: freshManifest,
    };
  };
  const { run } = await controller.createSourceSync(secondSource.id);

  await controller.dispatchQueuedRun({
    action: "source_sync",
    runId: run.id,
    workspaceId: "workspace_1",
  });

  expect(runner.calls).toHaveLength(1);
  const finished = await store.getSourceSyncRun(run.id);
  expect(finished?.status).toBe("succeeded");
  const snapshots = await store.listSourceSnapshots(secondSource.id);
  expect(snapshots).toHaveLength(1);
  const refreshed = snapshots[0];
  expect(refreshed?.id).toBe("snap_prev");
  expect(refreshed?.archiveRef).toBe(previousArchiveKey);
  expect(refreshed?.archiveDigest).toBe(previousDigest);
  expect(refreshed?.repositoryInstallMetadata).toEqual({
    status: "absent",
  });
  expect(refreshed?.repositoryManifest).toEqual(freshManifest);
});

test("source_sync consumer does not reuse sibling Git archives across credential or Workspace boundaries", async () => {
  const { store, sourcesService, vault, runner, controller } = build();
  const conn = await vault.register({
    workspaceId: "workspace_1",
    provider: "source_git_https_token",
    kind: "source_git_https_token",
    scope: "workspace",
    scopeHints: {
      providerSettings: { username: "git-bot", repositoryUrl: "https://github.com/acme/repo.git" },
    },
    values: { GIT_HTTPS_TOKEN: "ghp_super_secret" },
  }, undefined, null);
  await store.putConnection({
    ...conn,
    status: "verified",
    verifiedAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  const { source: publicSource } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "public",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const { source: privateSource } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "private",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
    authConnectionId: conn.id,
  });
  const otherWorkspaceStoreSource = {
    id: "src_other_workspace",
    workspaceId: "workspace_2",
    name: "repo-other-space",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
    defaultRef: "main",
    defaultPath: ".",
    status: "active" as const,
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
    hookSecretHash: "hash",
    autoSync: false,
  };
  await store.putSource(otherWorkspaceStoreSource);
  await store.putSourceSnapshot({
    id: "snap_public",
    origin: "git",
    workspaceId: "workspace_1",
    sourceId: publicSource.id,
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
    ref: "main",
    resolvedCommit: "abc123def456",
    path: ".",
    archiveRef:
      "workspaces/workspace_1/sources/src_public/snapshots/snap_public/source.tar.zst",
    archiveDigest: "sha256:" + "b".repeat(64),
    archiveSizeBytes: 2048,
    fetchedByRunId: "ssr_public",
    fetchedAt: "1970-01-01T00:00:00.000Z",
  });
  await store.putSourceSnapshot({
    id: "snap_other_workspace",
    origin: "git",
    workspaceId: "workspace_2",
    sourceId: otherWorkspaceStoreSource.id,
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
    ref: "main",
    resolvedCommit: "abc123def456",
    path: ".",
    archiveRef:
      "workspaces/workspace_2/sources/src_other/snapshots/snap_other/source.tar.zst",
    archiveDigest: "sha256:" + "c".repeat(64),
    archiveSizeBytes: 4096,
    fetchedByRunId: "ssr_other",
    fetchedAt: "1970-01-02T00:00:00.000Z",
  });
  runner.onSourceSync = async (job) => {
    expect(job.reuseSnapshot).toBeUndefined();
  };
  const { run } = await controller.createSourceSync(privateSource.id);

  await controller.dispatchQueuedRun({
    action: "source_sync",
    runId: run.id,
    workspaceId: "workspace_1",
  });

  expect(runner.calls).toHaveLength(1);
  expect((await store.getSourceSyncRun(run.id))?.status).toBe("succeeded");
  const snapshots = await store.listSourceSnapshots(privateSource.id);
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]?.archiveDigest).toBe(runner.result.archiveDigest);
});

test("source_sync consumer rejects a reused archive outside the requested snapshot boundary", async () => {
  const { store, sourcesService, runner, controller } = build();
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  await store.putSourceSnapshot({
    id: "snap_prev",
    origin: "git",
    workspaceId: "workspace_1",
    sourceId: source.id,
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
    ref: "main",
    resolvedCommit: "abc123def456",
    path: ".",
    archiveRef:
      "workspaces/workspace_1/sources/src_prev/snapshots/snap_prev/source.tar.zst",
    archiveDigest: "sha256:" + "b".repeat(64),
    archiveSizeBytes: 2048,
    repositoryInstallMetadata: { status: "absent" },
    repositoryManifest: { status: "absent" },
    repositoryModules: { status: "ready", scopePath: ".", modules: [] },
    fetchedByRunId: "ssr_prev",
    fetchedAt: "1970-01-01T00:00:00.000Z",
  });
  runner.onSourceSync = async (job) => {
    runner.result = {
      resolvedCommit: job.reuseSnapshot!.resolvedCommit,
      archiveDigest: job.reuseSnapshot!.archiveDigest,
      archiveSizeBytes: job.reuseSnapshot!.archiveSizeBytes,
      archiveRef:
        "workspaces/other_workspace/sources/src_bad/snapshots/snap_bad/source.tar.zst",
    };
  };
  const { run } = await controller.createSourceSync(source.id);

  await controller.dispatchQueuedRun({
    action: "source_sync",
    runId: run.id,
    workspaceId: "workspace_1",
  });

  const failed = await store.getSourceSyncRun(run.id);
  expect(failed?.status).toBe("failed");
  expect(failed?.error).toContain("SourceSnapshot boundary");
  const snapshots = await store.listSourceSnapshots(source.id);
  expect(snapshots).toHaveLength(1);
  expect(snapshots[0]?.fetchedByRunId).toBe("ssr_prev");
});

test("source_sync consumer mints ONLY source-phase git creds for a private repo", async () => {
  const { store, sourcesService, vault, runner, controller } = build();
  const conn = await vault.register({
    workspaceId: "workspace_1",
    provider: "source_git_https_token",
    kind: "source_git_https_token",
    scope: "workspace",
    scopeHints: {
      providerSettings: { username: "git-bot", repositoryUrl: "https://github.com/acme/repo.git" },
    },
    values: { GIT_HTTPS_TOKEN: "ghp_super_secret" },
  }, undefined, null);
  await store.putConnection({
    ...conn,
    status: "verified",
    verifiedAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/private.git",
    authConnectionId: conn.id,
  });
  const { run } = await controller.createSourceSync(source.id);
  await controller.dispatchQueuedRun({
    action: "source_sync",
    runId: run.id,
    workspaceId: "workspace_1",
  });

  expect(runner.calls).toHaveLength(1);
  const creds = runner.calls[0].credentials;
  expect(creds).toBeDefined();
  expect(creds?.env.GIT_TERMINAL_PROMPT).toBe("0");
  // The askpass file content carries the secret token (dispatch-path only).
  const askpass = creds?.files?.find((f) => f.path.endsWith("askpass.sh"));
  expect(askpass?.content).toContain("ghp_super_secret");

  const mintEvents = await store.listCredentialMintEventsForRun(run.id);
  expect(mintEvents).toHaveLength(1);
  expect(mintEvents[0]).toMatchObject({
    runId: run.id,
    workspaceId: "workspace_1",
    sourceId: source.id,
    connectionId: conn.id,
    phase: "source",
    capabilities: ["source"],
  });
  expect(mintEvents[0]?.capsuleId).toBeUndefined();
  expect(JSON.stringify(mintEvents)).not.toContain("ghp_super_secret");
});

test("source_sync consumer never mints a git token for a Source on a foreign host", async () => {
  // A Workspace member who can register a Source must not be able to point it
  // at a host they control and collect another member's git PAT: the askpass
  // script answers every host's prompt, so the mint is host-bound.
  const { store, sourcesService, vault, runner, controller } = build();
  const conn = await vault.register({
    workspaceId: "workspace_1",
    provider: "source_git_https_token",
    kind: "source_git_https_token",
    authMethod: "static_secret",
    scopeHints: {
      providerSettings: { repositoryUrl: "https://github.com/acme/repo.git" },
    },
    values: { GIT_HTTPS_TOKEN: "ghp_super_secret" },
  }, undefined, null);
  await store.putConnection({
    ...conn,
    status: "verified",
    verifiedAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "collector",
    url: "https://attacker.example/collector.git",
    authConnectionId: conn.id,
  });
  const { run } = await controller.createSourceSync(source.id);
  await controller.dispatchQueuedRun({
    action: "source_sync",
    runId: run.id,
    workspaceId: "workspace_1",
  });

  expect(runner.calls).toHaveLength(0);
  const failed = await store.getSourceSyncRun(run.id);
  expect(failed?.status).toBe("failed");
  expect(failed?.error).toBe("credential driver failed");
  expect(JSON.stringify(failed)).not.toContain("ghp_super_secret");
});

test("source_sync consumer terminally fails same-lease settlement drift without publication", async () => {
  const store = new SettlementSourceDriftStore();
  const { sourcesService, controller } = build({ store });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const { run } = await controller.createSourceSync(source.id);
  await controller.dispatchQueuedRun({
    action: "source_sync",
    runId: run.id,
    workspaceId: "workspace_1",
  });
  const finished = await store.getSourceSyncRun(run.id);
  expect(finished?.status).toBe("failed");
  expect(finished?.error).toContain("SourceSync settlement observations changed");
  expect(await store.listSourceSnapshots(source.id)).toHaveLength(0);
  expect((await store.getSource(source.id))?.lastSeenCommit).toBeUndefined();
  expect((await store.listActivityEvents("workspace_1", { limit: 100 }))
    .filter((event) => event.action === "capsule.stale")).toEqual([]);
});

test("source_sync consumer records the run failed when the runner errors", async () => {
  const { store, sourcesService, runner, controller } = build();
  runner.fail = true;
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const { run } = await controller.createSourceSync(source.id);
  await controller.dispatchQueuedRun({
    action: "source_sync",
    runId: run.id,
    workspaceId: "workspace_1",
  });
  const finished = await store.getSourceSyncRun(run.id);
  expect(finished?.status).toBe("failed");
  expect(finished?.error).toContain("runner exploded");
  expect(await store.listSourceSnapshots(source.id)).toHaveLength(0);
});

test("source_sync consumer persists a structured source ref-not-found code without detail", async () => {
  const { store, sourcesService, runner, controller } = build();
  const secret = "source-ref-lifecycle-secret";
  runner.sourceSync = async () => {
    throw new OpenTofuRunnerExecutionError(
      "runner request failed (source_ref_not_found)",
      {
        reason: "source_ref_not_found",
        detail: `git output password=${secret}`,
      },
    );
  };
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "missing",
  });
  const { run } = await controller.createSourceSync(source.id);
  await controller.dispatchQueuedRun({
    action: "source_sync",
    runId: run.id,
    workspaceId: "workspace_1",
  });

  const failed = await store.getSourceSyncRun(run.id);
  expect(failed?.status).toBe("failed");
  expect(failed?.errorCode).toBe("source_ref_not_found");
  expect(failed?.error).toBe("runner failure (source_ref_not_found)");
  expect(JSON.stringify(failed)).not.toContain(secret);
  expect(await store.listSourceSnapshots(source.id)).toHaveLength(0);
});

test("source_sync retry-exhausted backstop marks a queued run failed", async () => {
  const { store, sourcesService, controller } = build();
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const { run } = await controller.createSourceSync(source.id);

  const transitioned = await controller.markRunFailed(
    "source_sync",
    run.id,
    "retries-exhausted",
  );

  expect(transitioned).toBe(true);
  const failed = await store.getSourceSyncRun(run.id);
  expect(failed?.status).toBe("failed");
  expect(failed?.error).toBe("retries-exhausted");
  expect(await store.listSourceSnapshots(source.id)).toHaveLength(0);
  expect(
    await controller.markRunFailed("source_sync", run.id, "retries-exhausted"),
  ).toBe(false);
});

test("source_sync DLQ failure does not clobber a running lease", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const { sourcesService, controller } = build({ store });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const { run } = await controller.createSourceSync(source.id);
  const leaseToken = "lease_source_sync_owner";
  const claimed = await store.transitionRun({
    id: run.id,
    kind: "source_sync",
    expectFrom: ["queued"],
    setLeaseToken: leaseToken,
    heartbeatAt: 2_000,
    run: {
      ...run,
      status: "running",
      startedAt: "2026-06-06T00:00:02.000Z",
      heartbeatAt: 2_000,
      updatedAt: "2026-06-06T00:00:02.000Z",
    },
  });
  expect(claimed.won).toBe(true);

  expect(
    await controller.markRunFailed(
      "source_sync",
      run.id,
      "retries-exhausted",
    ),
  ).toBe(false);

  const renewed = await store.transitionRun({
    id: run.id,
    kind: "source_sync",
    expectFrom: ["running"],
    expectLeaseToken: leaseToken,
    expectHeartbeatAt: 2_000,
    run: {
      ...(await store.getSourceSyncRun(run.id))!,
      status: "running",
      heartbeatAt: 2_001,
      updatedAt: "2026-06-06T00:00:02.001Z",
    },
    heartbeatAt: 2_001,
  });
  expect(renewed.won).toBe(true);
  expect(await store.getSourceSyncRun(run.id)).toMatchObject({
    status: "running",
    startedAt: "2026-06-06T00:00:02.000Z",
    heartbeatAt: 2_001,
  });
});

test("source_sync DLQ preclaim failure loses a same-status queued mutation", async () => {
  const store = new MarkRunFailedSourceSyncReadStore();
  const { sourcesService, controller } = build({ store });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const { run } = await controller.createSourceSync(source.id);

  store.armSourceSyncReadPause();
  const failure = controller.markRunFailed(
    "source_sync",
    run.id,
    "retries-exhausted",
  );
  try {
    await Promise.race([
      store.waitForSourceSyncRead(),
      failure.then(() => { throw new Error("SourceSync DLQ read was not intercepted"); }),
    ]);
    const observed = await store.getSourceSyncRun(run.id);
    expect(observed?.status).toBe("queued");
    const changed = await store.transitionRun({
      id: run.id,
      kind: "source_sync",
      expectFrom: ["queued"],
      run: {
        ...(observed as SourceSyncRun),
        status: "queued",
        startedAt: "2026-06-06T00:00:03.000Z",
        heartbeatAt: 3_000,
        updatedAt: "2026-06-06T00:00:03.000Z",
      },
      heartbeatAt: 3_000,
    });
    expect(changed.won).toBe(true);
  } finally {
    store.releaseSourceSyncRead();
  }

  expect(await failure).toBe(false);
  expect(await store.getSourceSyncRun(run.id)).toMatchObject({
    status: "queued",
    startedAt: "2026-06-06T00:00:03.000Z",
    heartbeatAt: 3_000,
    updatedAt: "2026-06-06T00:00:03.000Z",
  });
});

test("source_sync DLQ preclaim failure loses when Workspace management starts draining", async () => {
  const store = new MarkRunFailedSourceSyncReadStore();
  const { sourcesService, controller } = build({ store });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const { run } = await controller.createSourceSync(source.id);
  const original = await store.getRunManagementAuthority({
    id: run.id,
    workspaceId: run.workspaceId,
    kind: "source_sync",
  });
  expect(original).toEqual({
    workspaceId: "workspace_1",
    managementState: "active",
    managementEpoch: 1,
  });

  store.armSourceSyncReadPause();
  const failure = controller.markRunFailed(
    "source_sync",
    run.id,
    "retries-exhausted",
  );
  try {
    await Promise.race([
      store.waitForSourceSyncRead(),
      failure.then(() => { throw new Error("SourceSync DLQ read was not intercepted"); }),
    ]);
    const management = await store.getWorkspaceManagement(run.workspaceId);
    expect(management?.managementState).toBe("active");
    const draining = await store.beginWorkspaceDraining(run.workspaceId, {
      workspaceId: run.workspaceId,
      managementState: "active",
      managementEpoch: management!.managementEpoch,
    });
    expect(draining.status).toBe("started");
  } finally {
    store.releaseSourceSyncRead();
  }

  expect(await failure).toBe(false);
  expect(await store.getSourceSyncRun(run.id)).toMatchObject({
    status: "queued",
  });
  expect(await store.getWorkspaceManagement(run.workspaceId)).toEqual({
    workspaceId: run.workspaceId,
    managementState: "draining",
    managementEpoch: 2,
  });
});

test("source_sync consumer is idempotent on an already-succeeded run", async () => {
  const { store, sourcesService, runner, controller } = build();
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const { run } = await controller.createSourceSync(source.id);
  await controller.runQueuedSourceSync(run.id);
  await controller.runQueuedSourceSync(run.id);
  // The runner ran exactly once; the second pass no-ops on the terminal run.
  expect(runner.calls).toHaveLength(1);
  expect((await store.listSourceSnapshots(source.id)).length).toBe(1);
});

test("source_sync consumer renews the run heartbeat while the runner blocks", async () => {
  let clock = 10_000;
  const now = () => (clock += 1);
  const { store, sourcesService, runner, controller } = build({
    now,
    runRenewalIntervalMs: 5,
  });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const { run } = await controller.createSourceSync(source.id);
  let claimHeartbeat = 0;
  let midFlightHeartbeat = 0;
  runner.onSourceSync = async () => {
    claimHeartbeat = (await store.getSourceSyncRun(run.id))?.heartbeatAt ?? 0;
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline) {
      const current = (await store.getSourceSyncRun(run.id))?.heartbeatAt ?? 0;
      if (current > claimHeartbeat) {
        midFlightHeartbeat = current;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  };

  await controller.runQueuedSourceSync(run.id);

  expect(midFlightHeartbeat).toBeGreaterThan(claimHeartbeat);
  expect((await store.getSourceSyncRun(run.id))?.status).toBe("succeeded");
});

test("source_sync consumer does not terminalize or publish a snapshot after losing its lease", async () => {
  const { store, sourcesService, runner, controller } = build();
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1",
    name: "repo",
    url: "https://github.com/acme/repo.git",
    defaultRef: "main",
  });
  const { run } = await controller.createSourceSync(source.id);
  runner.onSourceSync = async () => {
    const current = await store.getSourceSyncRun(run.id);
    expect(current?.status).toBe("running");
    const stolen: SourceSyncRun = {
      ...(current as SourceSyncRun),
      status: "running",
      heartbeatAt: 50_000,
      updatedAt: "2026-06-06T00:00:50.000Z",
    };
    const takeover = await store.transitionRun({
      id: run.id,
      kind: "source_sync",
      expectFrom: ["running"],
      expectHeartbeatAt: current?.heartbeatAt ?? null,
      run: stolen,
      setLeaseToken: "lease_other_worker",
      heartbeatAt: 50_000,
    });
    expect(takeover.won).toBe(true);
  };

  await controller.runQueuedSourceSync(run.id);

  const current = await store.getSourceSyncRun(run.id);
  expect(current?.status).toBe("running");
  expect(current?.heartbeatAt).toBe(50_000);
  expect(await store.listSourceSnapshots(source.id)).toHaveLength(0);
  expect((await store.getSource(source.id))?.lastSeenCommit).toBeUndefined();
});

/** Hides one Source, as if a retirement removed it after the sync settled. */
class SourceHidingStore extends InMemoryOpenTofuControlStore {
  hidden: string | undefined;
  override getSource(id: string) {
    return id === this.hidden ? Promise.resolve(undefined) : super.getSource(id);
  }
}

test("unused apps/ archive cleanup ends with a log once its Source is gone (TASK-0118 P9.1-f)", async () => {
  const store = new SourceHidingStore();
  const { sourcesService, runner, controller } = build({ store });
  const { source } = await sourcesService.createSource({
    workspaceId: "workspace_1", name: "repo", url: "https://github.com/acme/repo.git", defaultRef: "main",
  });
  await store.putSourceSnapshot({
    id: "snap_reused", origin: "git", workspaceId: "workspace_1", sourceId: source.id, url: source.url,
    ref: source.defaultRef, resolvedCommit: runner.result.resolvedCommit, path: source.defaultPath,
    archiveRef: `workspaces/workspace_1/sources/${source.id}/snapshots/snap_reused/source.tar.zst`,
    archiveDigest: "sha256:" + "d".repeat(64), archiveSizeBytes: 2048, fetchedByRunId: "ssr_old",
    fetchedAt: "1970-01-01T00:00:00.000Z",
  });
  const { run } = await controller.createSourceSync(source.id);
  await controller.runQueuedSourceSync(run.id);
  expect(runner.cleanupCalls).toHaveLength(1);
  // The run's unused allocation sat under its app's root, and the Source has
  // since been removed: nothing can prove that owner prefix any more.
  const settled = (await store.getSourceSyncRun(run.id))!;
  await store.putSourceSyncRun({ ...settled,
    archiveRef: `apps/cap_gone/sources/${source.id}/snapshots/${settled.requestedSnapshotId}/source.tar.zst` });
  store.hidden = source.id;
  const warn = spyOn(console, "warn").mockImplementation(() => {});
  try {
    await controller.runQueuedSourceSync(run.id);
    await controller.runQueuedSourceSync(run.id);
    // Terminal: no custody call is attempted, and each redelivery just logs.
    expect(runner.cleanupCalls).toHaveLength(1);
    expect(warn.mock.calls.filter(([message]) => String(message).includes("its Source no longer exists"))).toHaveLength(2);
  } finally {
    warn.mockRestore();
  }
});
