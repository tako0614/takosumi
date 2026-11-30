/**
 * Canonical Git revision adopted by a Capsule's current applied state.
 *
 * The tracking authority already exists in the durable lifecycle ledger:
 * Capsule.currentStateVersionId -> StateVersion.createdByRunId -> ApplyRun ->
 * PlanRun.sourceSnapshotId. Restore-created StateVersions follow their exact
 * restoredFromStateVersionId edge recursively. The app-owned Source lane follows this adopted snapshot. The immutable
 * execution provenance remains the StateVersion and PlanRun lineage.
 */

import type { ApplyRun, PlanRun } from "@takosumi/internal/deploy-control-api";
import type { Capsule, CapsuleAppVersion } from "takosumi-contract/capsules";
import type { Run } from "takosumi-contract/runs";
import type { StateVersion } from "takosumi-contract/state-versions";
import { isCanonicalRepositoryDirectoryPath, type SourceSnapshot, type SourceSyncRun } from "takosumi-contract/sources";
import type { StoredSource } from "../sources/stored_source.ts";
import { OpenTofuControllerError } from "./errors.ts";
import { recoveryPlanForStateVersion, type RecoveryPlanProvenanceReader } from "./recovery_plan_provenance.ts";

/** The provenance reader, reusable inside a storage transaction/observation. */
export type CapsuleSourceRevisionReader = RecoveryPlanProvenanceReader & {
  getSource(id: string): Promise<StoredSource | undefined>;
  getStateVersion(id: string): Promise<StateVersion | undefined>;
  getBackupRun(id: string): Promise<Run | undefined>;
};

type DestroyedCapsuleReinstallReader = CapsuleSourceRevisionReader & {
  /** Read the unique producing Run even after its Source and Snapshot retire. */
  findSourceSyncRunForSnapshot(workspaceId: string, sourceId: string, snapshotId: string): Promise<SourceSyncRun | undefined>;
};

export const CAPSULE_SOURCE_REVISION_LINEAGE_MISMATCH_REASON =
  "capsule_source_revision_lineage_mismatch" as const;

/**
 * Resolves the immutable SourceSnapshot adopted by the Capsule's current
 * StateVersion. An unapplied Capsule has no adopted revision. Once a current
 * StateVersion exists, any missing or cross-scope lineage fails closed.
 */
export async function getCapsuleAdoptedSourceSnapshot(
  store: CapsuleSourceRevisionReader,
  capsule: Capsule,
): Promise<SourceSnapshot | undefined> {
  if (capsule.status === "destroyed") return undefined;
  if (!capsule.currentStateVersionId) {
    if (capsule.currentStateGeneration !== 0) {
      throw lineageMismatch(
        `Capsule ${capsule.id} has a state generation without a current StateVersion`,
      );
    }
    return undefined;
  }
  const stateVersion = await store.getStateVersion(
    capsule.currentStateVersionId,
  );
  if (!stateVersion) {
    throw lineageMismatch(
      `Capsule ${capsule.id} current StateVersion is not available`,
    );
  }
  assertStateVersionScope(capsule, stateVersion, true);

  const { plan: planRun } = await planForStateVersion(
    store,
    capsule,
    stateVersion,
    new Set(),
  );
  if (!planRun.sourceSnapshotId) {
    throw lineageMismatch(
      `Capsule ${capsule.id} current PlanRun has no SourceSnapshot provenance`,
    );
  }
  const [source, snapshot] = await Promise.all([
    store.getSource(capsule.sourceId),
    store.getSourceSnapshot(planRun.sourceSnapshotId),
  ]);
  if (
    !source ||
    source.id !== capsule.sourceId ||
    source.workspaceId !== capsule.workspaceId
  ) {
    throw lineageMismatch(
      `Capsule ${capsule.id} Source identity is not available in its Workspace`,
    );
  }
  if (
    !snapshot ||
    snapshot.id !== planRun.sourceSnapshotId ||
    snapshot.workspaceId !== capsule.workspaceId ||
    snapshot.sourceId !== source.id ||
    snapshot.url !== source.url ||
    snapshot.ref.trim() === "" ||
    snapshot.path.trim() === "" ||
    snapshot.resolvedCommit.trim() === ""
  ) {
    throw lineageMismatch(
      `Capsule ${capsule.id} adopted SourceSnapshot does not match its Source`,
    );
  }
  if (
    planRun.source.kind !== "git" ||
    planRun.source.commit?.toLowerCase() !==
      snapshot.resolvedCommit.toLowerCase()
  ) {
    throw lineageMismatch(
      `Capsule ${capsule.id} PlanRun source does not match its SourceSnapshot`,
    );
  }
  return snapshot;
}

/** Read the exact pre-destroy Git inputs. Source retirement may have removed the archive and snapshot. */
export async function getDestroyedCapsuleReinstallSource(
  store: DestroyedCapsuleReinstallReader,
  capsule: Capsule,
): Promise<CapsuleAppVersion["reinstall"]> {
  if (capsule.status !== "destroyed" || !capsule.currentStateVersionId) return undefined;
  const current = await store.getStateVersion(capsule.currentStateVersionId);
  if (!current) return undefined;
  assertStateVersionScope(capsule, current, true);

  const seen = new Set<string>();
  let lineage = await planForStateVersion(store, capsule, current, seen);
  if (lineage.state.id !== current.id || lineage.plan.operation !== "destroy" ||
      lineage.apply?.status !== "succeeded") return undefined;
  while (lineage.plan.operation === "destroy") {
    // A teardown (including a previous partial teardown) didn't adopt new
    // code. Its own source may be a recovery module.
    const { capsuleCurrentStateVersionId, baseStateGeneration } = lineage.plan;
    if (lineage.plan.status !== "succeeded" || !capsuleCurrentStateVersionId ||
        lineage.apply?.expected.currentStateVersionId !== capsuleCurrentStateVersionId ||
        baseStateGeneration === undefined ||
        baseStateGeneration + 1 !== lineage.state.generation) return undefined;
    const previous = await store.getStateVersion(capsuleCurrentStateVersionId);
    if (!previous || previous.id !== capsuleCurrentStateVersionId ||
        previous.generation !== baseStateGeneration) return undefined;
    assertStateVersionScope(capsule, previous, false);
    lineage = await planForStateVersion(store, capsule, previous, seen);
  }

  const { plan } = lineage;
  if (plan.status !== "succeeded" || lineage.apply?.status === "failed" ||
      plan.source.kind !== "git" || !plan.sourceSnapshotId) return undefined;
  if (lineage.apply && (
    (lineage.apply.expected.currentStateVersionId ?? null) !== (plan.capsuleCurrentStateVersionId ?? null) ||
    (plan.baseStateGeneration !== undefined && plan.baseStateGeneration + 1 !== lineage.state.generation)
  )) return undefined;
  const { commit, modulePath = "." } = plan.source;
  if (!commit || !/^[0-9a-f]{40}$/iu.test(commit) ||
      !isCanonicalRepositoryDirectoryPath(modulePath)) return undefined;
  const snapshot = await store.getSourceSnapshot(plan.sourceSnapshotId);
  const source = snapshot ??
    await store.findSourceSyncRunForSnapshot(capsule.workspaceId, capsule.sourceId, plan.sourceSnapshotId);
  if (!source || source.workspaceId !== capsule.workspaceId || source.sourceId !== capsule.sourceId ||
      source.resolvedCommit?.toLowerCase() !== commit.toLowerCase() ||
      !isCanonicalRepositoryDirectoryPath(source.path)) return undefined;
  if (snapshot && (snapshot.id !== plan.sourceSnapshotId || snapshot.origin !== "git")) return undefined;

  // The install entry accepts HTTPS. Only advertise the exact archived
  // repository coordinate and keep userinfo, query strings and fragments out.
  const url = new URL(plan.source.url);
  const observed = new URL(source.url);
  if (url.protocol !== "https:" || url.href !== observed.href ||
      url.username || url.password || url.search || url.hash) return undefined;
  return { url: url.href, commit: commit.toLowerCase(), sourcePath: source.path, modulePath };
}

async function planForStateVersion(
  store: CapsuleSourceRevisionReader,
  capsule: Capsule,
  stateVersion: StateVersion,
  seen: Set<string>,
): Promise<{ plan: PlanRun; state: StateVersion; apply?: ApplyRun }> {
  if (seen.has(stateVersion.id) || seen.size >= 64) {
    throw lineageMismatch(
      `Capsule ${capsule.id} StateVersion restore lineage contains a cycle`,
    );
  }
  seen.add(stateVersion.id);

  const applyRun = await store.getApplyRun(stateVersion.createdByRunId);
  if (applyRun) {
    if (
      applyRun.id !== stateVersion.createdByRunId ||
      applyRun.workspaceId !== capsule.workspaceId ||
      applyRun.capsuleId !== capsule.id ||
      applyRun.stateVersionId !== stateVersion.id ||
      applyRun.expected?.capsuleId !== capsule.id ||
      applyRun.expected.planRunId !== applyRun.planRunId ||
      (applyRun.status !== "succeeded" && applyRun.status !== "failed")
    ) {
      throw lineageMismatch(
        `Capsule ${capsule.id} StateVersion does not match its creating ApplyRun`,
      );
    }
    const planRun = await store.getPlanRun(applyRun.planRunId);
    if (
      !planRun ||
      planRun.id !== applyRun.planRunId ||
      planRun.workspaceId !== capsule.workspaceId ||
      planRun.capsuleId !== capsule.id ||
      planRun.operation !== applyRun.operation ||
      (planRun.appliedApplyRunId !== undefined &&
        planRun.appliedApplyRunId !== applyRun.id) ||
      (planRun.capsuleContext !== undefined &&
        (planRun.capsuleContext.workspaceId !== capsule.workspaceId ||
          planRun.capsuleContext.capsuleId !== capsule.id ||
          planRun.capsuleContext.environment !== capsule.environment))
    ) {
      throw lineageMismatch(
        `Capsule ${capsule.id} ApplyRun does not match its reviewed PlanRun`,
      );
    }
    return { plan: planRun, state: stateVersion, apply: applyRun };
  }

  const recoveredPlan = await recoveryPlanForStateVersion(store, capsule, stateVersion);
  if (recoveredPlan) return { plan: recoveredPlan, state: stateVersion };
  const restoreRun = await store.getBackupRun(stateVersion.createdByRunId);
  if (
    !restoreRun ||
    restoreRun.id !== stateVersion.createdByRunId ||
    restoreRun.type !== "restore" ||
    restoreRun.status !== "succeeded" ||
    restoreRun.workspaceId !== capsule.workspaceId ||
    restoreRun.capsuleId !== capsule.id ||
    restoreRun.environment !== capsule.environment ||
    restoreRun.restoredStateVersionId !== stateVersion.id ||
    !restoreRun.restoredFromStateVersionId
  ) {
    throw lineageMismatch(
      `Capsule ${capsule.id} StateVersion has no exact Apply or restore provenance`,
    );
  }
  const restoredFrom = await store.getStateVersion(
    restoreRun.restoredFromStateVersionId,
  );
  if (!restoredFrom) {
    throw lineageMismatch(
      `Capsule ${capsule.id} restored-from StateVersion is not available`,
    );
  }
  assertStateVersionScope(capsule, restoredFrom, false);
  if (restoredFrom.generation >= stateVersion.generation) {
    throw lineageMismatch(
      `Capsule ${capsule.id} restore provenance does not point to an older generation`,
    );
  }
  return await planForStateVersion(
    store,
    capsule,
    restoredFrom,
    seen,
  );
}

function assertStateVersionScope(
  capsule: Capsule,
  stateVersion: StateVersion,
  current: boolean,
): void {
  if (
    (current && stateVersion.id !== capsule.currentStateVersionId) ||
    stateVersion.workspaceId !== capsule.workspaceId ||
    stateVersion.capsuleId !== capsule.id ||
    stateVersion.environment !== capsule.environment ||
    (current && stateVersion.generation !== capsule.currentStateGeneration)
  ) {
    throw lineageMismatch(
      `StateVersion ${stateVersion.id} does not match Capsule ${capsule.id}`,
    );
  }
}

function lineageMismatch(message: string): OpenTofuControllerError {
  return new OpenTofuControllerError("failed_precondition", message, {
    reason: CAPSULE_SOURCE_REVISION_LINEAGE_MISMATCH_REASON,
  });
}
