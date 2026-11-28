/**
 * Auto-update pipeline tests (consumer "app feel").
 *
 * A Capsule that opted in (`autoUpdate: true`) and goes `stale` because its
 * Source resolved a new commit gets an update plan created by the control
 * plane itself, flagged `autoApplyRequested`; the RunOwner then applies
 * it server-side — but ONLY when the completed plan is CLEAN (`succeeded`).
 * A destructive update (delete/replace → `waiting_approval`) always stops and
 * waits for the user; a Capsule without the opt-in only goes 更新があります.
 * One automatic attempt per snapshot is recorded on
 * `autoUpdateAttemptSourceSnapshotId`.
 */

import { expect, test } from "bun:test";
import {
  applyExpectedGuardFromPlanRun,
  OpenTofuController,
  OpenTofuControllerError,
  type OpenTofuApplyJob,
  type OpenTofuDestroyJob,
  type OpenTofuPlanJob,
  type OpenTofuPlanResult,
  type OpenTofuRunner,
  type OpenTofuSourceSyncJob,
  type OpenTofuSourceSyncResult,
} from "../../../../core/domains/deploy-control/mod.ts";
import {
  InMemoryOpenTofuControlStore,
  planRunExecutionInputsDigestMaterial,
  type OpenTofuControlStore,
  type CapsulePatch,
  type CapsuleStateVersionGuard,
  type TransitionRunInput,
  type TransitionRunResult,
  type UpdateCapsuleLifecycleCommand,
  type UpdateCapsuleLifecycleResult,
} from "../../../../core/domains/deploy-control/store.ts";
import { CloudflareD1OpenTofuControlStore } from "../../../../worker/src/d1_opentofu_store.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";
import { SqlOpenTofuControlStore } from "../../../../core/domains/deploy-control/store_sql.ts";
import { PGliteSqlClient } from "../../../helpers/deploy-control/pglite_sql_client.ts";
import { SourcesService } from "../../../../core/domains/sources/mod.ts";
import { CapsulesService } from "../../../../core/domains/capsules/mod.ts";
import { stableJsonDigest } from "../../../../core/adapters/source/digest.ts";
import { ActivityService } from "../../../../core/domains/activity/mod.ts";
import { InMemoryAppOwnershipStore } from "../../../../core/domains/app-ownership/store.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import type { PlanResourceChange } from "@takosumi/internal/deploy-control-api";
import {
  FIXTURE_CLOUDFLARE_MIRROR_EVIDENCE,
  FIXTURE_CLOUDFLARE_PROVIDER,
  FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
  fakeProviderVault,
  fixtureExecutionEvidence,
  seedCapsuleModel,
  seedProviderConnections,
} from "../../../helpers/deploy-control/model_fixture.ts";

const TEST_TIME = "2026-06-06T00:00:00.000Z";
const PLAN_DIGEST =
  "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const LOCK_DIGEST =
  "sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";

/** plan + apply + sourceSync stub; plan changes are configurable per test. */
class FullStubRunner implements OpenTofuRunner {
  /** `undefined` models a runner that reported no change list (unknown). */
  planResourceChanges: readonly PlanResourceChange[] | undefined = [];
  sourceSyncResult: OpenTofuSourceSyncResult = {
    resolvedCommit: "def456abc7890123def456abc7890123def456ab",
    archiveDigest: "sha256:" + "c".repeat(64),
    archiveSizeBytes: 2048,
    repositoryInstallMetadata: { status: "absent" },
    repositoryManifest: { status: "absent" },
    repositoryModules: {
      status: "ready",
      scopePath: ".",
      modules: [
        {
          path: ".",
          providerPackages: [
            { source: FIXTURE_CLOUDFLARE_PROVIDER },
          ],
          rootProviderRequirements: [
            {
              source: FIXTURE_CLOUDFLARE_PROVIDER,
              moduleLocalName: "cloudflare",
            },
          ],
        },
      ],
    },
  };
  planCalls = 0;
  applyCalls = 0;
  beforePlanResult?: () => Promise<void>;

  async plan(_job: OpenTofuPlanJob): Promise<OpenTofuPlanResult> {
    this.planCalls += 1;
    await this.beforePlanResult?.();
    return {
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
      ...(this.planResourceChanges !== undefined
        ? { planResourceChanges: this.planResourceChanges }
        : {}),
    };
  }
  apply(job: OpenTofuApplyJob) {
    this.applyCalls += 1;
    return Promise.resolve({
      outputs: {
        launch_url: { sensitive: false, value: "https://app.example.com" },
      } as never,
      stateDigest:
        "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
      rawOutputRef: job.rawOutputRef,
      providerInstallation: [FIXTURE_CLOUDFLARE_MIRROR_EVIDENCE],
      executionEvidence: fixtureExecutionEvidence(job, "apply"),
    });
  }
  destroy(job: OpenTofuDestroyJob) {
    return Promise.resolve({
      stateDigest:
        "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210",
      providerInstallation: [FIXTURE_CLOUDFLARE_MIRROR_EVIDENCE],
      executionEvidence: fixtureExecutionEvidence(job, "destroy"),
    });
  }
  sourceSyncCalls = 0;

  sourceSync(_job: OpenTofuSourceSyncJob): Promise<OpenTofuSourceSyncResult> {
    this.sourceSyncCalls++;
    return Promise.resolve(this.sourceSyncResult);
  }
}

class AutoUpdateClaimBarrierStore extends InMemoryOpenTofuControlStore {
  claimAttempts = 0;
  readonly #firstClaimReached: Promise<void>;
  readonly #releaseClaims: Promise<void>;
  #resolveFirstClaim!: () => void;
  #resolveClaims!: () => void;

  constructor() {
    super();
    this.#firstClaimReached = new Promise((resolve) => {
      this.#resolveFirstClaim = resolve;
    });
    this.#releaseClaims = new Promise((resolve) => {
      this.#resolveClaims = resolve;
    });
  }

  waitForFirstClaim(): Promise<void> {
    return this.#firstClaimReached;
  }

  releaseClaims(): void {
    this.#resolveClaims();
  }

  override async patchCapsule(
    id: string,
    patch: CapsulePatch,
    guard?: CapsuleStateVersionGuard,
  ) {
    if (patch.autoUpdateAttemptSourceSnapshotId !== undefined) {
      await this.#claimBarrier();
    }
    return await super.patchCapsule(id, patch, guard);
  }

  override async updateCapsuleLifecycle(
    input: UpdateCapsuleLifecycleCommand,
  ): Promise<UpdateCapsuleLifecycleResult> {
    if ((input.mutation as { readonly kind: string }).kind === "auto-update-claim") {
      await this.#claimBarrier();
    }
    return await super.updateCapsuleLifecycle(input);
  }

  async #claimBarrier(): Promise<void> {
    this.claimAttempts += 1;
    if (this.claimAttempts === 1) this.#resolveFirstClaim();
    if (this.claimAttempts === 2) this.#resolveClaims();
    await this.#releaseClaims;
  }
}

class CorruptingAutoApplyInputsStore extends InMemoryOpenTofuControlStore {
  override async transitionRun(
    input: TransitionRunInput,
  ): Promise<TransitionRunResult> {
    const result = await super.transitionRun(input);
    if (
      result.won &&
      input.kind === "plan" &&
      input.run.autoApplyRequested === true &&
      input.run.status === "succeeded"
    ) {
      const prepared = await super.getPlanRunInputs(input.run.id);
      if (!prepared) throw new Error("auto-update Plan inputs are missing");
      // Simulate corruption after Plan success but before #maybeAutoApply reads
      // the retained preparation. Apply admission must authenticate the exact
      // reviewed bundle and refuse to create any provider-mutating ApplyRun.
      await super.putPlanRunInputs({
        ...prepared,
        variables: { alteredAfterReview: true },
      });
    }
    return result;
  }
}

async function buildActiveCapsule(options: {
  readonly autoUpdate: boolean;
  readonly store?: OpenTofuControlStore;
  readonly ownedApp?: boolean;
}) {
  const store = options.store ?? new InMemoryOpenTofuControlStore();
  const seeded = await seedCapsuleModel(store, {
    workspaceId: "ws_test001",
    capsuleId: "cap_auto0001",
    sourceId: "src_a",
    snapshotId: "snap_a",
    installConfigId: "cfg_a",
    name: "app",
  });
  if (options.ownedApp) {
    if (!(store instanceof InMemoryOpenTofuControlStore)) throw new Error("owned app fixture requires memory store");
    expect(await new InMemoryAppOwnershipStore(store).initializeOwnershipIfMissing({
      capsuleId: seeded.capsule.id, ownerAccountId: seeded.workspace.ownerUserId!,
      ownershipEpoch: 3, managementState: "active", managementEpoch: 2,
      storageRoot: `apps/${seeded.capsule.id}`,
    })).toBe(true);
  }
  await seedProviderConnections(store, seeded.capsule);
  let counter = 0;
  const newId = (prefix: string) =>
    `${prefix}_t${(counter += 1).toString().padStart(8, "0")}`;
  const sourcesService = new SourcesService({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    now: () => new Date(TEST_TIME),
    newId,
    newHookSecret: () => "whk_secret",
    // A minimal clean module so the compatibility gate reports `ready` (the
    // in-memory store has no real source archive to expand).
    readCapsuleSourceFiles: () =>
      Promise.resolve([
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

output "launch_url" {
  value = "https://app.example.com"
}
`,
        },
      ]),
  });
  const runner = new FullStubRunner();
  const controller = new OpenTofuController({
    store,
    vault: fakeProviderVault() as never,
    sourcesService,
    runner: runner as never,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    now: (() => {
      let time = Date.parse(TEST_TIME) + 1;
      return () => time++;
    })(),
    newId,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    activity: new ActivityService({ store }),
  });
  // First apply: plan + manual apply → active at generation 1.
  const first = await controller.createCapsulePlan("cap_auto0001",
    options.ownedApp ? { actor: seeded.workspace.ownerUserId! } : {});
  await controller.createApplyRun({
    planRunId: first.planRun.id,
    expected: applyExpectedGuardFromPlanRun(first.planRun),
  });
  expect((await controller.getCapsule("cap_auto0001")).capsule.status).toBe(
    "active",
  );
  if (options.autoUpdate) {
    await store.patchCapsule("cap_auto0001", {
      autoUpdate: true,
      updatedAt: TEST_TIME,
    });
  }
  const initialPlanCalls = runner.planCalls;
  const initialApplyCalls = runner.applyCalls;
  return { store, controller, runner, initialPlanCalls, initialApplyCalls };
}

async function syncNewCommit(controller: OpenTofuController, actor?: string): Promise<void> {
  const { run } = await controller.createSourceSync("src_a", {}, undefined, actor);
  await controller.runQueuedSourceSync(run.id);
}

/** Internal PlanRun records for the Workspace (via the public run projection ids). */
async function planRunsOf(
  controller: OpenTofuController,
  store: OpenTofuControlStore,
) {
  const runs = await controller.listRuns("ws_test001", { limit: 50 });
  const planIds = runs
    .filter((run) => run.type === "plan")
    .map((run) => run.id);
  const records = await Promise.all(planIds.map((id) => store.getPlanRun(id)));
  return records.filter((record) => record !== undefined);
}

test("an opted-in stale capsule auto-updates: plan + clean auto-apply, no client", async () => {
  const { store, controller, runner, initialPlanCalls } =
    await buildActiveCapsule({ autoUpdate: true });

  await syncNewCommit(controller);

  // The whole update ran server-side: stale → auto plan → clean auto-apply.
  const capsule = await store.getCapsule("cap_auto0001");
  expect(capsule?.status).toBe("active");
  expect(capsule?.currentStateGeneration).toBe(2);
  expect(runner.planCalls).toBe(initialPlanCalls + 1);
  // One attempt recorded against the new snapshot (backoff marker).
  expect(capsule?.autoUpdateAttemptSourceSnapshotId).toBeTruthy();
  const snapshots = await store.listSourceSnapshots("src_a");
  const newSnapshot = snapshots.find(
    (snapshot) =>
      snapshot.resolvedCommit === "def456abc7890123def456abc7890123def456ab",
  );
  expect(capsule?.autoUpdateAttemptSourceSnapshotId).toBe(newSnapshot?.id);
  // The auto plan carries the flag and was applied exactly once.
  const planRuns = await planRunsOf(controller, store);
  const autoPlan = planRuns.find((run) => run.autoApplyRequested === true);
  expect(autoPlan?.status).toBe("succeeded");
  expect(autoPlan?.appliedApplyRunId).toBeTruthy();
  // It records the version change it made: the tracked ref's new commit.
  expect(autoPlan?.origin).toEqual({ kind: "revision", ref: newSnapshot?.ref });
  // A clean update waits for nobody, and its Apply says it was not the first.
  const activity = await store.listActivityEvents("ws_test001");
  expect(activity.filter((event) => event.action === "run.approval_required")).toEqual([]);
  expect(
    activity.find((event) => event.action === "run.applied" && event.targetId === autoPlan?.appliedApplyRunId)?.metadata,
  ).toMatchObject({ capsuleId: "cap_auto0001", operation: "update" });
  // The install's first Apply is marked `create` (the install-complete notification).
  expect(activity.filter((event) => event.action === "run.applied").map((event) => event.metadata.operation).sort())
    .toEqual(["create", "update"]);
});

for (const scenario of ["memory", "d1", "postgres", "missing", "changed_inputs"] as const) {
  test(`outcome of a lost automatic Plan save response depends on the exact saved preparation (${scenario})`, async () => {
    const client = scenario === "postgres" ? await PGliteSqlClient.create() : undefined;
    try {
      const backingStore = client ? new SqlOpenTofuControlStore({ client }) : scenario === "d1"
        ? new CloudflareD1OpenTofuControlStore(new SqliteFakeD1())
        : new InMemoryOpenTofuControlStore();
      const { store, controller, runner, initialPlanCalls, initialApplyCalls } =
        await buildActiveCapsule({ autoUpdate: true, store: backingStore });
      const prepare = store.preparePlanRun.bind(store);
      let saveRequests = 0;
      let plannedId: string | undefined;
      store.preparePlanRun = async (input) => {
        if (input.run.autoApplyRequested !== true) return prepare(input);
        plannedId = input.run.id;
        saveRequests++;
        if (scenario !== "missing") {
          await prepare(input);
          if (scenario === "changed_inputs") {
            const savedInputs = (await store.getPlanRunInputs(input.run.id))!;
            await store.putPlanRunInputs({ ...savedInputs, variables: { changed: true } });
          }
        }
        throw new Error("automatic Plan save response lost");
      };

      if (scenario === "missing" || scenario === "changed_inputs") {
        await expect(syncNewCommit(controller)).rejects.toThrow("automatic Plan save response lost");
      } else {
        await syncNewCommit(controller);
      }
      expect(saveRequests).toBe(1);
      expect(plannedId).toBeString();
      const saved = await store.getPlanRun(plannedId!);
      const capsule = await store.getCapsule("cap_auto0001");
      const activity = await store.listActivityEvents("ws_test001");
      if (scenario === "missing" || scenario === "changed_inputs") {
        expect(saved?.status).toBe(scenario === "missing" ? undefined : "queued");
        expect(runner.planCalls).toBe(initialPlanCalls);
        expect(runner.applyCalls).toBe(initialApplyCalls);
        expect(capsule?.currentStateGeneration).toBe(1);
        expect(activity.filter(event => event.action === "capsule.auto_update_failed")).toHaveLength(0);
        return;
      }
      expect(saved?.status).toBe("succeeded");
      expect(saved?.appliedApplyRunId).toBeString();
      expect(runner.planCalls).toBe(initialPlanCalls + 1);
      expect(runner.applyCalls).toBe(initialApplyCalls + 1);
      expect(capsule?.currentStateGeneration).toBe(2);
      expect((await planRunsOf(controller, store)).filter(run => run.autoApplyRequested === true).map(run => run.id))
        .toEqual([plannedId!]);
      expect(activity.filter(event => event.action === "capsule.auto_update_failed")).toHaveLength(0);
    } finally {
      await client?.close();
    }
  }, 30_000);
}

function pauseAfterAutomaticPlanCommit(store: OpenTofuControlStore) {
  const saved = Promise.withResolvers<string>();
  const ack = Promise.withResolvers<void>();
  const transition = store.transitionRun.bind(store);
  let paused = false;
  store.transitionRun = async (input) => {
    const result = await transition(input);
    if (result.won && input.kind === "plan" && input.run.autoApplyRequested === true &&
        input.run.status === "succeeded" && !paused) {
      paused = true;
      saved.resolve(input.run.id);
      await ack.promise;
    }
    return result;
  };
  return { saved: saved.promise, resume: () => ack.resolve() };
}

for (const adapter of ["memory", "d1", "postgres"] as const) {
  test(`redelivery resumes an exact automatic Apply after the succeeded Plan was saved (${adapter})`, async () => {
    const client = adapter === "postgres" ? await PGliteSqlClient.create() : undefined;
    const store = client ? new SqlOpenTofuControlStore({ client }) : adapter === "d1"
      ? new CloudflareD1OpenTofuControlStore(new SqliteFakeD1())
      : new InMemoryOpenTofuControlStore();
    let release: (() => void) | undefined;
    let original: Promise<void> | undefined;
    try {
      const { controller, runner, initialPlanCalls, initialApplyCalls } =
        await buildActiveCapsule({ autoUpdate: true, store, ownedApp: adapter === "memory" });
      const gate = pauseAfterAutomaticPlanCommit(store);
      release = gate.resume;
      const owner = (await store.getWorkspace("ws_test001"))?.ownerUserId;
      original = syncNewCommit(controller, owner);
      const planId = await Promise.race([gate.saved, original.then(() => {
        throw new Error("automatic Plan did not reach the persisted boundary");
      })]);
      const saved = await store.getPlanRun(planId);
      expect(saved).toMatchObject({ status: "succeeded", autoApplyRequested: true });
      expect(saved?.appliedApplyRunId).toBeUndefined();
      expect(saved?.pendingAutoApplyRunId).toBeString();
      expect(await controller.getRun(planId)).not.toHaveProperty("pendingAutoApplyRunId");
      expect((await controller.getPlanRun(planId)).planRun).not.toHaveProperty("pendingAutoApplyRunId");
      expect((await store.getCapsule("cap_auto0001"))?.currentStateGeneration).toBe(1);
      expect(runner.applyCalls).toBe(initialApplyCalls);

      const dispatch = { action: "plan", workspaceId: "ws_test001", runId: planId } as const;
      await Promise.all([controller.dispatchQueuedRun(dispatch), controller.dispatchQueuedRun(dispatch)]);
      release();
      await original;
      const settled = await store.getPlanRun(planId);
      expect(runner.planCalls).toBe(initialPlanCalls + 1);
      expect(runner.applyCalls).toBe(initialApplyCalls + 1);
      expect(settled?.appliedApplyRunId).toBe(saved?.pendingAutoApplyRunId);
      expect(settled?.pendingAutoApplyRunId).toBeUndefined();
      expect((await store.getCapsule("cap_auto0001"))?.currentStateGeneration).toBe(2);
      expect((await store.listActivityEvents("ws_test001"))
        .filter(event => event.action === "capsule.auto_update_apply_started")).toHaveLength(1);
    } finally {
      release?.();
      await original?.catch(() => undefined);
      await client?.close();
    }
  }, 30_000);
}

test("redelivery adopts a queued automatic Apply after losing its registration acknowledgment", async () => {
  const store = new CloudflareD1OpenTofuControlStore(new SqliteFakeD1());
  const { controller, runner, initialApplyCalls, initialPlanCalls } =
    await buildActiveCapsule({ autoUpdate: true, store });
  const gate = pauseAfterAutomaticPlanCommit(store);
  const original = syncNewCommit(controller);
  try {
    const planId = await Promise.race([gate.saved, original.then(() => {
      throw new Error("automatic Plan did not reach the persisted boundary");
    })]);
    const reserved = (await store.getPlanRun(planId))?.pendingAutoApplyRunId;
    if (!reserved) throw new Error("automatic Plan has no Apply reservation");
    const begin = store.beginApplyRun.bind(store);
    let dropAck = true;
    store.beginApplyRun = async (...args) => {
      const result = await begin(...args);
      if (dropAck && result.status === "created" && result.run.id === reserved) {
        dropAck = false;
        throw new Error("lost Apply registration acknowledgment");
      }
      return result;
    };
    const dispatch = { action: "plan", workspaceId: "ws_test001", runId: planId } as const;
    await expect(controller.dispatchQueuedRun(dispatch)).rejects.toThrow("lost Apply registration acknowledgment");
    expect((await store.getApplyRun(reserved))?.status).toBe("queued");
    expect((await store.getPlanRun(planId))?.pendingAutoApplyRunId).toBe(reserved);
    expect(runner.applyCalls).toBe(initialApplyCalls);

    await controller.dispatchQueuedRun(dispatch);
    expect(runner.planCalls).toBe(initialPlanCalls + 1);
    expect(runner.applyCalls).toBe(initialApplyCalls + 1);
    expect((await store.getApplyRun(reserved))?.status).toBe("succeeded");
    expect((await store.getPlanRun(planId))?.appliedApplyRunId).toBe(reserved);
    expect((await store.getPlanRun(planId))?.pendingAutoApplyRunId).toBeUndefined();
  } finally {
    gate.resume();
    await original;
  }
});

for (const [adapter, lateConsumption] of [
  ["memory", false], ["d1", false], ["postgres", false], ["memory", true],
] as const) {
  test(`redelivery cancels only the unstarted auto Apply superseded by a manual Apply (${adapter}, ${lateConsumption ? "late" : "early"})`, async () => {
    const client = adapter === "postgres" ? await PGliteSqlClient.create() : undefined;
    const store = client ? new SqlOpenTofuControlStore({ client }) : adapter === "d1"
      ? new CloudflareD1OpenTofuControlStore(new SqliteFakeD1())
      : new InMemoryOpenTofuControlStore();
    const authorityRead = Promise.withResolvers<void>();
    const releaseAuthority = Promise.withResolvers<void>();
    let releasePlan: (() => void) | undefined;
    let original: Promise<void> | undefined;
    let redelivery: Promise<void> | undefined;
    try {
      const { controller, runner, initialApplyCalls, initialPlanCalls } =
        await buildActiveCapsule({ autoUpdate: true, store, ownedApp: adapter === "memory" });
      const gate = pauseAfterAutomaticPlanCommit(store);
      releasePlan = gate.resume;
      const owner = (await store.getWorkspace("ws_test001"))?.ownerUserId;
      original = syncNewCommit(controller, owner);
      const planId = await Promise.race([gate.saved, original.then(() => {
        throw new Error("automatic Plan did not reach the persisted boundary");
      })]);
      const plan = await store.getPlanRun(planId);
      const reserved = plan?.pendingAutoApplyRunId;
      if (!plan || !reserved) throw new Error("automatic Plan has no Apply reservation");
      const begin = store.beginApplyRun.bind(store);
      store.beginApplyRun = async (...args) => {
        const result = await begin(...args);
        if (result.status === "created" && result.run.id === reserved) {
          throw new Error("lost Apply registration acknowledgment");
        }
        return result;
      };
      const dispatch = { action: "plan", workspaceId: plan.workspaceId, runId: planId } as const;
      await expect(controller.dispatchQueuedRun(dispatch)).rejects.toThrow("lost Apply registration acknowledgment");
      expect(await store.getApplyRun(reserved)).toMatchObject({ status: "queued", planRunId: planId });
      expect(runner.applyCalls).toBe(initialApplyCalls);

      if (lateConsumption) {
        const getAuthority = store.getRunManagementAuthority.bind(store);
        store.getRunManagementAuthority = async (input) => {
          const result = await getAuthority(input);
          if (input.kind === "plan" && input.id === planId) {
            authorityRead.resolve();
            await releaseAuthority.promise;
          }
          return result;
        };
        redelivery = controller.dispatchQueuedRun(dispatch);
        await Promise.race([authorityRead.promise, redelivery.then(() => {
          throw new Error("redelivery did not reach the original authority fence");
        })]);
      }
      const manual = (await controller.createApplyRun({ planRunId: planId,
        expected: applyExpectedGuardFromPlanRun(plan) }, { actor: owner })).applyRun;
      expect(manual.id).not.toBe(reserved);
      expect(manual.status).toBe("succeeded");
      expect((await store.getPlanRun(planId))?.appliedApplyRunId).toBe(manual.id);
      const generation = (await store.getCapsule("cap_auto0001"))?.currentStateGeneration;
      expect(generation).toBe(2);

      releaseAuthority.resolve();
      await (redelivery ?? controller.dispatchQueuedRun(dispatch));
      await controller.dispatchQueuedRun(dispatch);
      const cancelled = await store.getApplyRun(reserved);
      expect(cancelled?.status).toBe("cancelled");
      expect(cancelled?.startedAt).toBeUndefined();
      expect(cancelled?.auditEvents.filter(event => event.type === "apply.cancelled")).toHaveLength(1);
      expect(await store.getApplyRun(manual.id)).toEqual(manual);
      expect((await store.getPlanRun(planId))?.appliedApplyRunId).toBe(manual.id);
      expect((await store.getPlanRun(planId))?.pendingAutoApplyRunId).toBeUndefined();
      expect((await store.getCapsule("cap_auto0001"))?.currentStateGeneration).toBe(generation);
      expect(runner.planCalls).toBe(initialPlanCalls + 1);
      expect(runner.applyCalls).toBe(initialApplyCalls + 1);
    } finally {
      releaseAuthority.resolve();
      releasePlan?.();
      await redelivery?.catch(() => undefined);
      await original?.catch(() => undefined);
      await client?.close();
    }
  }, 30_000);
}

test("redelivery settles an opt-out before a later opt-in", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const { controller, runner, initialApplyCalls } = await buildActiveCapsule({ autoUpdate: true, store });
  const capsules = new CapsulesService({ store });
  const gate = pauseAfterAutomaticPlanCommit(store);
  const original = syncNewCommit(controller);
  try {
    const planId = await Promise.race([gate.saved, original.then(() => {
      throw new Error("automatic Plan did not reach the persisted boundary");
    })]);
    expect((await store.getPlanRun(planId))?.pendingAutoApplyRunId).toBeString();
    await capsules.setCapsuleAutoUpdate("cap_auto0001", false);
    const dispatch = { action: "plan", workspaceId: "ws_test001", runId: planId } as const;
    await controller.dispatchQueuedRun(dispatch);
    expect((await store.getPlanRun(planId))?.pendingAutoApplyRunId).toBeUndefined();
    await capsules.setCapsuleAutoUpdate("cap_auto0001", true);
    await controller.dispatchQueuedRun(dispatch);
    expect(runner.applyCalls).toBe(initialApplyCalls);
    expect((await store.listActivityEvents("ws_test001"))
      .filter(event => event.action === "capsule.auto_update_apply_failed")).toHaveLength(0);
  } finally {
    gate.resume();
    await original;
  }
});

test.each(["while the Plan runs", "just before Apply registration"] as const)(
  "disabling auto-update %s leaves the review for manual Apply",
  async (timing) => {
    const { store, controller, runner, initialApplyCalls } =
      await buildActiveCapsule({ autoUpdate: true });
    const capsules = new CapsulesService({ store });
    const turnOff = async () => {
      expect((await capsules.setCapsuleAutoUpdate("cap_auto0001", false)).autoUpdate)
        .toBe(false);
    };
    if (timing === "while the Plan runs") {
      runner.beforePlanResult = turnOff;
    } else {
      const beginApplyRun = store.beginApplyRun.bind(store);
      store.beginApplyRun = async (...args) => {
        store.beginApplyRun = beginApplyRun;
        await turnOff();
        return await beginApplyRun(...args);
      };
    }

    await syncNewCommit(controller);

    const plan = (await planRunsOf(controller, store)).find((run) => run.autoApplyRequested);
    if (!plan) throw new Error("auto-update Plan was not created");
    expect(plan.status).toBe("succeeded");
    expect(plan.appliedApplyRunId).toBeUndefined();
    expect((await store.listRunsByWorkspace("ws_test001"))
      .filter((run) => "planRunId" in run && run.planRunId === plan.id)).toHaveLength(0);
    expect(runner.applyCalls).toBe(initialApplyCalls);
    expect((await store.getCapsule("cap_auto0001"))?.currentStateGeneration).toBe(1);
    expect((await store.listActivityEvents("ws_test001")).some((event) =>
      event.action === "capsule.auto_update_apply_failed")).toBe(false);

    const result = await controller.createApplyRun({
      planRunId: plan.id,
      expected: applyExpectedGuardFromPlanRun(plan),
    });
    expect(result.applyRun.status).toBe("succeeded");
    expect((await store.getCapsule("cap_auto0001"))?.currentStateGeneration).toBe(2);
    expect((await store.getCapsule("cap_auto0001"))?.autoUpdate).toBe(false);
  },
);

test("owned app automatic policy uses its pinned owner authority and records the system trigger", async () => {
  const { store, controller } = await buildActiveCapsule({ autoUpdate: true, ownedApp: true });
  const ownerAccountId = (await store.getWorkspace("ws_test001"))!.ownerUserId!;
  await syncNewCommit(controller, ownerAccountId);
  const autoPlan = (await planRunsOf(controller, store)).find((run) => run.autoApplyRequested === true);
  expect(autoPlan?.status).toBe("succeeded");
  expect(autoPlan?.createdBy).toBe(ownerAccountId);
  expect(autoPlan?.ownershipEpoch).toBe(3);
  expect(autoPlan?.appliedApplyRunId).toBeTruthy();
  expect(autoPlan?.auditEvents.find((event) => event.type === "plan.requested")).toMatchObject({
    actor: "system:auto-update", data: { automatic: true, authorizationAccountId: ownerAccountId },
  });
});

test("a running Plan can finish after drain and resume without minting a new-epoch automatic Apply", async () => {
  const database = new SqliteFakeD1();
  const store = new CloudflareD1OpenTofuControlStore(database);
  const { controller, runner, initialApplyCalls } = await buildActiveCapsule({
    autoUpdate: true,
    store,
  });
  const before = await store.getCapsule("cap_auto0001");
  runner.beforePlanResult = async () => {
    expect((await store.beginWorkspaceDraining("ws_test001", {
      workspaceId: "ws_test001", managementState: "active", managementEpoch: 1,
    })).status).toBe("started");
    // Only the internal resume transition is emulated; the actual controller,
    // saved Run, held lease, completion and automatic Apply path remain real.
    await database.prepare("update workspaces set management_state = 'active', management_epoch = 3 where id = ?")
      .bind("ws_test001").run();
  };

  const { planRun } = await controller.createCapsulePlan("cap_auto0001", {}, {
    autoApplyRequested: true,
  });

  expect(planRun.status).toBe("succeeded");
  expect(planRun.appliedApplyRunId).toBeUndefined();
  expect((await store.getPlanRun(planRun.id))?.appliedApplyRunId).toBeUndefined();
  expect((await store.getCapsule("cap_auto0001"))?.currentStateGeneration)
    .toBe(before?.currentStateGeneration);
  expect(runner.applyCalls).toBe(initialApplyCalls);
  expect((await store.listRunsByWorkspace("ws_test001"))
    .filter((run) => "planRunId" in run && run.planRunId === planRun.id)).toHaveLength(0);
});

test("a Plan whose resource changes are unknown is never auto-applied", async () => {
  // The runner reported no resource change list at all (not an empty one), so
  // the delete/replace approval gate could not be evaluated.
  const { store, controller, runner, initialApplyCalls } =
    await buildActiveCapsule({ autoUpdate: true });
  runner.planResourceChanges = undefined;

  await syncNewCommit(controller);

  const autoPlan = (await planRunsOf(controller, store)).find(
    (record) => record.autoApplyRequested === true,
  );
  expect(autoPlan?.status).toBe("succeeded");
  expect(autoPlan?.planResourceChanges).toBeUndefined();
  expect(autoPlan?.appliedApplyRunId).toBeUndefined();
  expect(runner.applyCalls).toBe(initialApplyCalls);
  expect((await store.getCapsule("cap_auto0001"))?.currentStateGeneration).toBe(1);
});

test("a destructive update stops at waiting_approval and is never auto-applied", async () => {
  const { store, controller, runner } = await buildActiveCapsule({
    autoUpdate: true,
  });
  runner.planResourceChanges = [
    {
      address: "cloudflare_workers_script.app",
      type: "cloudflare_workers_script",
      actions: ["delete", "create"],
    },
  ];

  await syncNewCommit(controller);

  // The update plan flags requiresApproval (persisted status stays
  // `succeeded`; the §19 projection parks it waiting_approval at read time) —
  // the auto-apply hook must NOT continue. Nothing applied; the capsule stays
  // 更新があります (stale) until the user reviews.
  const capsule = await store.getCapsule("cap_auto0001");
  expect(capsule?.status).toBe("stale");
  expect(capsule?.currentStateGeneration).toBe(1);
  const planRuns = await planRunsOf(controller, store);
  const autoPlan = planRuns.find((run) => run.autoApplyRequested === true);
  expect(autoPlan?.status).toBe("succeeded");
  expect(autoPlan?.requiresApproval).toBe(true);
  expect(autoPlan?.appliedApplyRunId).toBeUndefined();
  // The owner is asked once (TASK-0119 own notifications read this event).
  const waits = (await store.listActivityEvents("ws_test001")).filter(
    (event) => event.action === "run.approval_required",
  );
  expect(waits.map((event) => [event.targetId, event.runId, event.metadata])).toEqual([
    [autoPlan?.id, autoPlan?.id, { capsuleId: "cap_auto0001", operation: autoPlan?.operation }],
  ]);
});

test("a no-op import requires approval and is never auto-applied", async () => {
  const { store, controller, runner, initialApplyCalls } = await buildActiveCapsule({
    autoUpdate: true,
  });
  runner.planResourceChanges = [
    {
      address: "cloudflare_workers_script.imported",
      type: "cloudflare_workers_script",
      actions: ["no-op"],
      importing: true,
    },
  ];

  await syncNewCommit(controller);

  const plans = await planRunsOf(controller, store);
  const autoPlan = plans.find((run) => run.autoApplyRequested === true);
  expect(autoPlan?.status).toBe("succeeded");
  expect(autoPlan?.requiresApproval).toBe(true);
  expect(autoPlan?.planResourceChanges?.[0]?.importing).toBe(true);
  expect(autoPlan?.appliedApplyRunId).toBeUndefined();
  expect(runner.applyCalls).toBe(initialApplyCalls);
  if (!autoPlan) throw new Error("auto-update Plan was not created");
  await expect(
    controller.createApplyRun({
      planRunId: autoPlan.id,
      expected: applyExpectedGuardFromPlanRun(autoPlan),
    }),
  ).rejects.toThrow(/awaiting approval/);
});

test("auto-update never applies a Plan whose exact prepared inputs changed", async () => {
  const store = new CorruptingAutoApplyInputsStore();
  const { controller, runner, initialPlanCalls, initialApplyCalls } =
    await buildActiveCapsule({ autoUpdate: true, store });

  await syncNewCommit(controller);

  const capsule = await store.getCapsule("cap_auto0001");
  expect(capsule?.status).toBe("stale");
  expect(capsule?.currentStateGeneration).toBe(1);
  expect(runner.planCalls).toBe(initialPlanCalls + 1);
  const plans = await planRunsOf(controller, store);
  const autoPlan = plans.find((run) => run.autoApplyRequested === true);
  expect(autoPlan).toMatchObject({
    status: "succeeded",
    autoApplyRequested: true,
  });
  expect(autoPlan?.appliedApplyRunId).toBeUndefined();
  expect(runner.applyCalls).toBe(initialApplyCalls);
});

test("without the opt-in a stale capsule stays stale and no auto plan is created", async () => {
  const { store, controller, runner, initialPlanCalls } =
    await buildActiveCapsule({ autoUpdate: false });

  await syncNewCommit(controller);

  const capsule = await store.getCapsule("cap_auto0001");
  expect(capsule?.status).toBe("stale");
  expect(capsule?.autoUpdateAttemptSourceSnapshotId).toBeUndefined();
  expect(runner.planCalls).toBe(initialPlanCalls);
  const planRuns = await planRunsOf(controller, store);
  expect(planRuns.some((run) => run.autoApplyRequested === true)).toBe(false);
});

test("manual-plan source sync never races an enabled auto-update policy", async () => {
  const { store, controller, runner, initialPlanCalls } =
    await buildActiveCapsule({ autoUpdate: true });

  const { run } = await controller.createSourceSync("src_a", {
    intent: "manual_plan",
  });
  await controller.runQueuedSourceSync(run.id);

  const capsule = await store.getCapsule("cap_auto0001");
  expect(capsule?.status).toBe("stale");
  expect(capsule?.autoUpdateAttemptSourceSnapshotId).toBeUndefined();
  expect(runner.planCalls).toBe(initialPlanCalls);
  const planRuns = await planRunsOf(controller, store);
  expect(
    planRuns.some((candidate) => candidate.autoApplyRequested === true),
  ).toBe(false);
});

test("two source sync completions create exactly one auto-update claim and Plan", async () => {
  const store = new AutoUpdateClaimBarrierStore();
  const { controller, runner, initialPlanCalls } = await buildActiveCapsule({
    autoUpdate: true,
    store,
  });
  const first = await controller.createSourceSync("src_a");
  const second = await controller.createSourceSync("src_a");

  const firstCompletion = controller.runQueuedSourceSync(first.run.id);
  await store.waitForFirstClaim();
  const secondCompletion = controller.runQueuedSourceSync(second.run.id);
  await Promise.all([firstCompletion, secondCompletion]);

  expect(store.claimAttempts).toBe(2);
  const plans = await planRunsOf(controller, store);
  const autoPlans = plans.filter((run) => run.autoApplyRequested === true);
  expect(autoPlans).toHaveLength(1);
  expect(autoPlans[0]?.sourceSnapshotId).toBe(
    (await store.getCapsule("cap_auto0001"))
      ?.autoUpdateAttemptSourceSnapshotId,
  );
  expect(runner.planCalls).toBe(initialPlanCalls + 1);
});

test("draining during auto-update admission retains Source results without consuming the attempt", async () => {
  const store = new AutoUpdateClaimBarrierStore();
  const { controller } = await buildActiveCapsule({ autoUpdate: true, store });
  const before = await store.getCapsule("cap_auto0001");
  const { run } = await controller.createSourceSync("src_a");
  const completion = controller.runQueuedSourceSync(run.id);
  await store.waitForFirstClaim();
  try {
    const drain = await store.beginWorkspaceDraining("ws_test001", {
      workspaceId: "ws_test001",
      managementState: "active",
      managementEpoch: 1,
    });
    expect(drain.status).toBe("started");
  } finally {
    store.releaseClaims();
    await completion;
  }

  expect((await store.getSourceSyncRun(run.id))?.status).toBe("succeeded");
  const snapshot = (await store.listSourceSnapshots("src_a")).find(
    (candidate) => candidate.id === run.snapshotId,
  );
  expect(snapshot?.resolvedCommit).toBe("def456abc7890123def456abc7890123def456ab");
  const capsule = await store.getCapsule("cap_auto0001");
  expect(capsule?.status).toBe("stale");
  expect(capsule?.currentStateGeneration).toBe(before?.currentStateGeneration);
  expect(capsule?.autoUpdateAttemptSourceSnapshotId).toBe(
    before?.autoUpdateAttemptSourceSnapshotId,
  );
  expect(
    (await planRunsOf(controller, store)).filter((plan) => plan.autoApplyRequested === true),
  ).toHaveLength(0);
  expect(
    (await store.listActivityEvents("ws_test001")).filter(
      (event) => event.action === "capsule.auto_update_failed",
    ),
  ).toHaveLength(0);
});

test("a source sync records the runner's full resolved ref and drops anything that is not a plain refs/ name", async () => {
  for (const [reported, recorded] of [
    ["refs/heads/main", "refs/heads/main"],
    ["refs/pull/1/head", "refs/pull/1/head"],
    ["HEAD", undefined],
    ["refs/heads/../main", undefined],
    ["refs/heads/main\n", undefined],
    [undefined, undefined],
  ] as const) {
    const { store, controller, runner } = await buildActiveCapsule({ autoUpdate: false });
    runner.sourceSyncResult = {
      ...runner.sourceSyncResult,
      resolvedCommit: "0123456789abcdef0123456789abcdef01234567",
      ...(reported !== undefined ? { resolvedRef: reported } : {}),
    };
    await syncNewCommit(controller);
    const snapshots = await store.listSourceSnapshots("src_a");
    const latest = snapshots.find((snapshot) => snapshot.resolvedCommit === "0123456789abcdef0123456789abcdef01234567");
    expect(latest, String(reported)).toBeDefined();
    expect(latest?.resolvedRef, String(reported)).toBe(recorded);
  }
});

for (const pauseAfter of ["source settlement", "automatic claim"] as const) {
  test(`an older automatic SourceSync callback cannot undo a newer applied update after ${pauseAfter}`, async () => {
    const paused = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    class SourceAcknowledgementOrderStore extends InMemoryOpenTofuControlStore {
      #heldFirst = false;

      async #holdResponse() {
        if (this.#heldFirst) return;
        this.#heldFirst = true;
        paused.resolve();
        await release.promise;
      }

      override async commitSourceSyncSuccess(input: Parameters<InMemoryOpenTofuControlStore["commitSourceSyncSuccess"]>[0]) {
        const result = await super.commitSourceSyncSuccess(input);
        if (result.won && pauseAfter === "source settlement") await this.#holdResponse();
        return result;
      }
      override async updateCapsuleLifecycle(input: UpdateCapsuleLifecycleCommand) {
        const result = await super.updateCapsuleLifecycle(input);
        if (result.kind === "updated" && input.mutation.kind === "auto-update-claim" && pauseAfter === "automatic claim") {
          await this.#holdResponse();
        }
        return result;
      }
    }
    const store = new SourceAcknowledgementOrderStore();
    const { controller, runner, initialPlanCalls, initialApplyCalls } =
      await buildActiveCapsule({ autoUpdate: true, store });
    const original = syncNewCommit(controller);
    let newerReportId: string | undefined;
    try {
      await paused.promise;
      runner.sourceSyncResult = {
        ...runner.sourceSyncResult,
        resolvedCommit: "e".repeat(40),
        archiveDigest: "sha256:" + "e".repeat(64),
      };
      await syncNewCommit(controller);
      const newer = await store.getCapsule("cap_auto0001");
      expect(newer?.currentStateGeneration).toBe(2);
      expect(runner.applyCalls - initialApplyCalls).toBe(1);
      newerReportId = newer?.compatibilityReportId;
      expect(newerReportId).toBeDefined();
    } finally {
      release.resolve();
      await original;
    }
    const plans = (await planRunsOf(controller, store)).filter(run => run.autoApplyRequested === true);
    const appliedCommits = await Promise.all(plans.filter(run => run.appliedApplyRunId)
      .map(run => store.getSourceSnapshot(run.sourceSnapshotId!)));
    const capsule = await store.getCapsule("cap_auto0001");
    expect(capsule?.status).toBe("active");
    expect(capsule?.currentStateGeneration).toBe(2);
    expect(capsule?.compatibilityReportId).toBe(newerReportId);
    expect((await store.listSourceSyncRuns("src_a")).map(run => run.status)).toEqual(["succeeded", "succeeded"]);
    expect(runner.planCalls - initialPlanCalls).toBe(1);
    expect(runner.applyCalls - initialApplyCalls).toBe(1);
    expect(appliedCommits.map(snapshot => snapshot?.resolvedCommit)).toEqual(["e".repeat(40)]);
  });
}

for (const adapter of ["memory", "d1", "postgres"] as const) {
  for (const boundary of ["settlement", "claim", "preparation"] as const) {
    test(`SourceSync redelivery resumes its one automatic Plan after ${boundary} (${adapter})`, async () => {
      const client = adapter === "postgres" ? await PGliteSqlClient.create() : undefined;
      const d1 = adapter === "d1" ? new SqliteFakeD1() : undefined;
      try {
        const backingStore = client ? new SqlOpenTofuControlStore({ client }) : d1
          ? new CloudflareD1OpenTofuControlStore(d1)
          : new InMemoryOpenTofuControlStore();
        const { controller, store, runner, initialPlanCalls, initialApplyCalls } =
          await buildActiveCapsule({ autoUpdate: true, store: backingStore });
        let paused = true;
        const cut = new Error("fixture stops the original SourceSync dispatch");
        const targets = store.getSourceSyncAutoUpdateTargets.bind(store);
        const claim = store.updateCapsuleLifecycle.bind(store);
        const prepare = store.preparePlanRun.bind(store);
        store.getSourceSyncAutoUpdateTargets = async (run) => {
          if (paused && boundary === "settlement") throw cut;
          return await targets(run);
        };
        store.updateCapsuleLifecycle = async (command) => {
          const result = await claim(command);
          if (paused && boundary === "claim" &&
              command.mutation.kind === "auto-update-claim" && result.kind === "updated") throw cut;
          return result;
        };
        const readInputs = store.getPlanRunInputs.bind(store);
        let interruptedPlanId: string | undefined;
        store.preparePlanRun = async (input) => {
          const result = await prepare(input);
          if (paused && boundary === "preparation" && input.run.autoApplyRequested) {
            interruptedPlanId = input.run.id;
            throw cut;
          }
          return result;
        };
        store.getPlanRunInputs = async (id) => {
          if (paused && id === interruptedPlanId) throw cut;
          return await readInputs(id);
        };
        const { run } = await controller.createSourceSync("src_a");
        await controller.runQueuedSourceSync(run.id).catch(error => {
          if (error !== cut) throw error;
        });

        // Preserve the Plan row at the third boundary without allowing the
        // interrupted dispatch to redeem it on the same stack.
        const settled = await store.getSourceSyncRun(run.id);
        expect(settled?.status).toBe("succeeded");
        expect(settled).not.toHaveProperty("sourceSyncAutoUpdateTargets");
        const before = await store.getCapsule("cap_auto0001");
        const reservedPlanId = before?.autoUpdateAttemptPlanRunId;
        const existing = reservedPlanId ? await store.getPlanRun(reservedPlanId) : undefined;
        expect(before?.currentStateGeneration).toBe(1);
        expect(runner.planCalls).toBe(initialPlanCalls);
        expect(runner.applyCalls).toBe(initialApplyCalls);
        if (boundary === "settlement") expect(reservedPlanId).toBeUndefined();
        else expect(reservedPlanId).toBeString();
        if (boundary === "preparation") expect(existing?.status).toBe("queued");
        else expect(existing).toBeUndefined();

        paused = false;
        await controller.runQueuedSourceSync(run.id);
        await controller.runQueuedSourceSync(run.id);
        const after = await store.getCapsule("cap_auto0001");
        const plans = (await planRunsOf(controller, store)).filter(plan => plan.autoApplyRequested);
        expect(runner.sourceSyncCalls).toBe(1);
        expect(runner.planCalls).toBe(initialPlanCalls + 1);
        expect(runner.applyCalls).toBe(initialApplyCalls + 1);
        expect(after?.currentStateGeneration).toBe(2);
        expect(plans).toHaveLength(1);
        expect(plans[0]?.id).toBe(reservedPlanId ?? after?.autoUpdateAttemptPlanRunId);
        expect(plans[0]?.sourceSnapshotId).toBe(settled?.snapshotId);
        expect(plans[0]).not.toHaveProperty("sourceSyncPlanPreparation");
      } finally {
        await client?.close();
      }
    });
  }
}

for (const mode of ["late opt-in", "legacy marker", "disabled before claim", "disabled reservation", "definite refusal", "rewritten preparation"] as const) {
  test(`SourceSync redelivery refuses ${mode} without a second Plan or Apply`, async () => {
    const { controller, store, runner, initialPlanCalls, initialApplyCalls } =
      await buildActiveCapsule({ autoUpdate: mode !== "late opt-in" });
    const capsuleId = "cap_auto0001";
    const capsules = new CapsulesService({ store });
    const interrupted = new Error("fixture stops the first automatic dispatch");
    const targets = store.getSourceSyncAutoUpdateTargets.bind(store);
    const prepare = store.preparePlanRun.bind(store);
    const getInputs = store.getPlanRunInputs.bind(store);
    let holding = true;
    let preparedId: string | undefined;
    let preparationCalls = 0;
    store.getSourceSyncAutoUpdateTargets = async (run) => {
      if (holding && (mode === "legacy marker" || mode === "disabled before claim")) throw interrupted;
      return await targets(run);
    };
    store.preparePlanRun = async (input) => {
      if (input.run.autoApplyRequested) {
        preparationCalls++;
        if (holding && mode === "disabled reservation") throw interrupted;
        if (holding && mode === "definite refusal") {
          throw new OpenTofuControllerError("failed_precondition", "fixture refuses automatic planning");
        }
        if (holding && mode === "rewritten preparation") {
          await prepare(input);
          preparedId = input.run.id;
          throw interrupted;
        }
      }
      return await prepare(input);
    };
    store.getPlanRunInputs = async (id) => {
      if (holding && id === preparedId) throw interrupted;
      return await getInputs(id);
    };
    const { run } = await controller.createSourceSync("src_a");
    await controller.runQueuedSourceSync(run.id).catch(error => {
      if (error !== interrupted) throw error;
    });
    holding = false;
    const settled = await store.getSourceSyncRun(run.id);
    expect(settled?.status).toBe("succeeded");
    if (mode === "late opt-in") await capsules.setCapsuleAutoUpdate(capsuleId, true);
    if (mode === "legacy marker") {
      await store.patchCapsule(capsuleId, {
        autoUpdateAttemptSourceSnapshotId: settled?.snapshotId, updatedAt: TEST_TIME,
      });
    }
    if (mode === "disabled before claim" || mode === "disabled reservation") {
      const claimed = (await store.getCapsule(capsuleId))?.autoUpdateAttemptPlanRunId;
      if (mode === "disabled reservation") expect(claimed).toBeString();
      else expect(claimed).toBeUndefined();
      await capsules.setCapsuleAutoUpdate(capsuleId, false);
      await capsules.setCapsuleAutoUpdate(capsuleId, true);
    }
    if (mode === "rewritten preparation") {
      expect(preparedId).toBeString();
      const plan = (await store.getPlanRun(preparedId!))!;
      const original = (await store.getPlanRunInputs(preparedId!))!;
      const replacement = { ...original, variables: { different: true } };
      await store.putPlanRunInputs(replacement);
      await store.putPlanRun({
        ...plan,
        variablesDigest: await stableJsonDigest(replacement.variables),
        executionInputsDigest: await stableJsonDigest(planRunExecutionInputsDigestMaterial(replacement)),
      });
    }
    const before = preparationCalls;
    await controller.runQueuedSourceSync(run.id);
    await controller.runQueuedSourceSync(run.id);
    expect(preparationCalls).toBe(before);
    expect(runner.sourceSyncCalls).toBe(1);
    expect(runner.planCalls).toBe(initialPlanCalls);
    expect(runner.applyCalls).toBe(initialApplyCalls);
    expect((await store.getCapsule(capsuleId))?.currentStateGeneration).toBe(1);
  });
}

for (const adapter of ["memory", "d1", "postgres"] as const) {
  test(`a newer snapshot on the same state fences automatic Plan storage (${adapter})`, async () => {
    const client = adapter === "postgres" ? await PGliteSqlClient.create() : undefined;
    try {
      const backingStore = client ? new SqlOpenTofuControlStore({ client }) : adapter === "d1"
        ? new CloudflareD1OpenTofuControlStore(new SqliteFakeD1())
        : new InMemoryOpenTofuControlStore();
      const { controller, store, runner, initialPlanCalls, initialApplyCalls } =
        await buildActiveCapsule({ autoUpdate: true, store: backingStore });
      const stopped = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const prepare = store.preparePlanRun.bind(store);
      store.preparePlanRun = async (input) => {
        if (input.run.autoApplyRequested) {
          stopped.resolve();
          await release.promise;
        }
        return await prepare(input);
      };
      const { run } = await controller.createSourceSync("src_a");
      const first = controller.runQueuedSourceSync(run.id);
      try {
        await Promise.race([stopped.promise, first.then(() => {
          throw new Error("the first SourceSync completed before reaching Plan storage");
        })]);
        runner.sourceSyncResult = {
          ...runner.sourceSyncResult,
          resolvedCommit: "f".repeat(40),
          archiveDigest: "sha256:" + "f".repeat(64),
        };
        const { run: newer } = await controller.createSourceSync("src_a", { intent: "manual_plan" });
        await controller.runQueuedSourceSync(newer.id);
        expect((await store.getSourceSyncRun(newer.id))?.status).toBe("succeeded");
        expect((await store.getCapsule("cap_auto0001"))?.currentStateGeneration).toBe(1);
      } finally {
        release.resolve();
        await first;
      }
      await controller.runQueuedSourceSync(run.id);
      expect((await planRunsOf(controller, store)).filter(plan => plan.autoApplyRequested)).toHaveLength(0);
      expect(runner.planCalls).toBe(initialPlanCalls);
      expect(runner.applyCalls).toBe(initialApplyCalls);
    } finally {
      await client?.close();
    }
  });
}

for (const adapter of ["memory", "d1", "postgres"] as const) {
  for (const boundary of ["reservation", "queued Plan lease"] as const) {
    test(`latest source authority is atomic at ${boundary} (${adapter})`, async () => {
      const client = adapter === "postgres" ? await PGliteSqlClient.create() : undefined;
      try {
        const backingStore = client ? new SqlOpenTofuControlStore({ client }) : adapter === "d1"
          ? new CloudflareD1OpenTofuControlStore(new SqliteFakeD1())
          : new InMemoryOpenTofuControlStore();
        const { controller, runner, store, initialPlanCalls, initialApplyCalls } =
          await buildActiveCapsule({ autoUpdate: true, store: backingStore });
        const parked = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const newerParked = Promise.withResolvers<void>();
        const releaseNewer = Promise.withResolvers<void>();
        const claim = store.updateCapsuleLifecycle.bind(store);
        const transition = store.transitionRun.bind(store);
        let olderSnapshotId: string | undefined;
        if (boundary === "reservation") {
          store.updateCapsuleLifecycle = async (command) => {
            if (command.mutation.kind === "auto-update-claim") {
              if (!olderSnapshotId) {
                olderSnapshotId = command.mutation.sourceSnapshotId;
                parked.resolve();
                await release.promise;
              } else if (command.mutation.sourceSnapshotId !== olderSnapshotId) {
                newerParked.resolve();
                await releaseNewer.promise;
              }
            }
            return await claim(command);
          };
        } else {
          store.transitionRun = async (command) => {
            if (command.kind === "plan" && command.setLeaseToken && "autoApplyRequested" in command.run &&
                command.run.autoApplyRequested && command.expectFrom.includes("queued")) {
              parked.resolve();
              await release.promise;
            }
            return await transition(command);
          };
        }
        const { run } = await controller.createSourceSync("src_a");
        const older = controller.runQueuedSourceSync(run.id);
        let newer: Promise<unknown> | undefined;
        let winnerSnapshotId: string | undefined;
        try {
          await Promise.race([parked.promise, older.then(() => {
            throw new Error("the older delivery completed before the fixture stopped it");
          })]);
          runner.sourceSyncResult = {
            ...runner.sourceSyncResult,
            resolvedCommit: "a".repeat(40),
            archiveDigest: "sha256:" + "a".repeat(64),
          };
          const { run: newerRun } = await controller.createSourceSync("src_a",
            boundary === "reservation" ? {} : { intent: "manual_plan" });
          newer = controller.runQueuedSourceSync(newerRun.id);
          if (boundary === "reservation") {
            await Promise.race([newerParked.promise, newer.then(() => {
              throw new Error("the newer delivery completed before reaching its reservation");
            })]);
          } else await newer;
          winnerSnapshotId = (await store.getSourceSyncRun(newerRun.id))?.snapshotId;
          expect(winnerSnapshotId).toBeString();
          release.resolve();
          await older;
        } finally {
          release.resolve();
          releaseNewer.resolve();
          await Promise.allSettled(newer ? [older, newer] : [older]);
        }
        await newer;
        const plans = (await planRunsOf(controller, store)).filter(plan => plan.autoApplyRequested);
        expect(plans).toHaveLength(1);
        if (boundary === "reservation") {
          expect(plans[0]?.sourceSnapshotId).toBe(winnerSnapshotId);
          expect(plans[0]?.status).toBe("succeeded");
          expect(runner.planCalls).toBe(initialPlanCalls + 1);
          expect(runner.applyCalls).toBe(initialApplyCalls + 1);
        } else {
          expect(plans[0]?.status).toBe("failed");
          expect(runner.planCalls).toBe(initialPlanCalls);
          expect(runner.applyCalls).toBe(initialApplyCalls);
        }
      } finally {
        await client?.close();
      }
    });
  }
}

for (const mode of ["retry after an unknown lane read", "retry a previously started Plan"] as const) {
  test(`a reserved automatic Plan can ${mode}`, async () => {
    const store = new CloudflareD1OpenTofuControlStore(new SqliteFakeD1());
    const { controller, runner, initialPlanCalls, initialApplyCalls } =
      await buildActiveCapsule({ autoUpdate: true, store });
    const prepare = store.preparePlanRun.bind(store);
    const inputs = store.getPlanRunInputs.bind(store);
    const stopped = new Error("fixture stops dispatch after Plan persistence");
    let holding = true;
    let planRunId: string | undefined;
    store.preparePlanRun = async (input) => {
      const result = await prepare(input);
      if (holding && input.run.autoApplyRequested) {
        planRunId = input.run.id;
        throw stopped;
      }
      return result;
    };
    store.getPlanRunInputs = async (id) => {
      if (holding && id === planRunId) throw stopped;
      return await inputs(id);
    };
    const { run } = await controller.createSourceSync("src_a");
    await expect(controller.runQueuedSourceSync(run.id)).rejects.toThrow(stopped.message);
    holding = false;
    expect(planRunId).toBeString();
    const queued = (await store.getPlanRun(planRunId!))!;
    expect(queued.status).toBe("queued");
    if (mode === "retry after an unknown lane read") {
      const latest = store.getLatestSourceSnapshotForLane.bind(store);
      store.getLatestSourceSnapshotForLane = async () => { throw stopped; };
      await expect(controller.runQueuedPlan(queued.id)).rejects.toThrow(stopped.message);
      expect((await store.getPlanRun(queued.id))?.status).toBe("queued");
      store.getLatestSourceSnapshotForLane = latest;
    } else {
      // Infrastructure requeue keeps its original startedAt while restoring queued.
      await store.putPlanRun({ ...queued, startedAt: queued.createdAt });
      await new CapsulesService({ store }).setCapsuleAutoUpdate("cap_auto0001", false);
    }
    await controller.runQueuedPlan(queued.id);
    expect((await store.getPlanRun(queued.id))?.status).toBe("succeeded");
    expect(runner.planCalls).toBe(initialPlanCalls + 1);
    expect(runner.applyCalls).toBe(initialApplyCalls + (mode === "retry after an unknown lane read" ? 1 : 0));
  });
}
