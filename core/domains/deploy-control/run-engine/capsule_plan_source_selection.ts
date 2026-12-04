import type {
  Capsule,
  InstallConfig,
  PlanRun,
} from "@takosumi/internal/deploy-control-api";
import type { Source, SourceSnapshot } from "takosumi-contract/sources";
import {
  getCapsuleAdoptedSourceSnapshot,
  type CapsuleSourceRevisionReader,
} from "../capsule_source_revision.ts";
import { OpenTofuControllerError, sourceSyncRequiredError } from "../errors.ts";
import type { OpenTofuControlStore } from "../store.ts";
import { snapshotModuleSource } from "../validation.ts";
import { planCreationStage } from "./plan_creation_stage.ts";

type SourceSnapshotReader = Pick<OpenTofuControlStore, "listSourceSnapshots">;

interface DestroySourceLineage {
  readonly appliedModulePath?: string;
  readonly destroySnapshotId?: string;
}

interface CapsulePlanSourceSelection {
  readonly source: Source;
  readonly snapshot: SourceSnapshot;
  readonly appliedDestroyModulePath?: string;
}

/** Select the Source, destroy lineage, and snapshot in their admission order. */
export async function selectCapsulePlanSource(
  reader: CapsuleSourceRevisionReader & SourceSnapshotReader,
  input: {
    readonly capsuleId: string;
    readonly sourceId: string;
    readonly capsule: Capsule;
    readonly installConfig: InstallConfig;
    readonly appliedPlan: PlanRun | undefined;
    readonly destroy: boolean;
    readonly explicitSnapshotId: string | undefined;
    readonly readoptedSnapshotId: string | undefined;
  },
): Promise<CapsulePlanSourceSelection> {
  const stored = await planCreationStage(
    "source_load",
    reader.getSource(input.sourceId),
  );
  if (!stored) {
    throw new OpenTofuControllerError(
      "not_found",
      `source ${input.sourceId} not found for Capsule ${input.capsuleId}`,
    );
  }
  const source: Source = stored;
  const destroySourceLineage = input.destroy
    ? await selectDestroySourceLineage(reader, {
        capsule: input.capsule,
        appliedPlan: input.appliedPlan,
        source,
        recoverySnapshotId: input.explicitSnapshotId,
      })
    : undefined;
  const snapshot = await resolveCapsulePlanSourceSnapshot(reader, {
    capsuleId: input.capsuleId,
    capsule: input.capsule,
    source,
    installConfig: input.installConfig,
    destroy: input.destroy,
    explicitSnapshotId: input.explicitSnapshotId,
    destroySnapshotId: destroySourceLineage?.destroySnapshotId,
    readoptedSnapshotId: input.readoptedSnapshotId,
  });
  return {
    source,
    snapshot,
    appliedDestroyModulePath: destroySourceLineage?.appliedModulePath,
  };
}

/** Resolve the Plan snapshot using the Capsule's pin and tracking rules. */
async function resolveCapsulePlanSourceSnapshot(
  reader: CapsuleSourceRevisionReader & SourceSnapshotReader,
  {
    capsuleId,
    capsule,
    source,
    installConfig,
    destroy,
    explicitSnapshotId,
    destroySnapshotId,
    readoptedSnapshotId,
  }: {
    readonly capsuleId: string;
    readonly capsule: Capsule;
    readonly source: Source;
    readonly installConfig: InstallConfig;
    readonly destroy: boolean;
    readonly explicitSnapshotId: string | undefined;
    readonly destroySnapshotId: string | undefined;
    readonly readoptedSnapshotId: string | undefined;
  },
): Promise<SourceSnapshot> {
  const acceptedRepositoryInstallUx =
    installConfig.installExperience?.repositoryInstallUx?.status ===
      "accepted" &&
    !capsule.currentStateVersionId &&
    !destroy;
  const repositoryInstallUxSnapshotId = readoptedSnapshotId ??
    (acceptedRepositoryInstallUx ? installConfig.internal?.sourceSnapshotId : undefined);
  if (acceptedRepositoryInstallUx && !repositoryInstallUxSnapshotId) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "repository_install_ux_snapshot_missing: the initial Plan has no reviewed SourceSnapshot pin",
    );
  }
  if (
    repositoryInstallUxSnapshotId &&
    explicitSnapshotId &&
    explicitSnapshotId !== repositoryInstallUxSnapshotId
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "repository_install_ux_snapshot_mismatch: an initial Plan cannot replace the reviewed SourceSnapshot pin",
      { reason: "repository_install_ux_snapshot_mismatch" },
    );
  }
  const adoptedSnapshot =
    !destroy &&
    !explicitSnapshotId &&
    !repositoryInstallUxSnapshotId &&
    capsule.currentStateVersionId
      ? await planCreationStage(
          "source_snapshot_adopted",
          getCapsuleAdoptedSourceSnapshot(reader, capsule),
        )
      : undefined;
  const pin = explicitSnapshotId
    ? { id: explicitSnapshotId, stage: "source_snapshot_pin" }
    : destroySnapshotId
      ? { id: destroySnapshotId, stage: "source_snapshot_destroy_pin" }
      : repositoryInstallUxSnapshotId
        ? { id: repositoryInstallUxSnapshotId, stage: "source_snapshot_install_ux_pin" }
        : undefined;
  const resolved = pin
    ? await planCreationStage(
        pin.stage,
        requireSourceSnapshotForSource(reader, source.id, pin.id),
      )
    : await planCreationStage(
        adoptedSnapshot ? "source_snapshot_tracked_latest" : "source_snapshot_latest",
        resolveLatestSnapshot(
          reader,
          source.id,
          adoptedSnapshot ? adoptedSnapshot.ref : source.defaultRef,
          adoptedSnapshot ? adoptedSnapshot.path : source.defaultPath,
        ),
      );
  if (!resolved) {
    const ref = adoptedSnapshot?.ref ?? source.defaultRef;
    const path = adoptedSnapshot?.path ?? source.defaultPath;
    throw sourceSyncRequiredError(
      `source_sync_required: Capsule ${capsuleId} has no ` +
        `SourceSnapshot for source ${source.id} ref ${ref} ` +
        `path ${path}; run a source sync first`,
    );
  }
  const snapshot: SourceSnapshot = resolved;
  if (
    repositoryInstallUxSnapshotId &&
    (snapshot.repositoryManifest?.status !== "present" ||
      !installConfig.internal?.repositoryInstallUxDigest ||
      snapshot.repositoryManifest.digest !==
        installConfig.internal.repositoryInstallUxDigest ||
      (installConfig.installExperience?.repositoryInstallUx?.apiVersion !== undefined &&
        installConfig.installExperience.repositoryInstallUx.apiVersion !==
          snapshot.repositoryManifest.document.apiVersion))
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "repository_install_ux_snapshot_mismatch: the initial Plan snapshot does not match the reviewed install configuration",
      { reason: "repository_install_ux_snapshot_mismatch" },
    );
  }
  return snapshot;
}

/** Validate the applied snapshot and any explicit destroy recovery pin. */
async function selectDestroySourceLineage(
  reader: SourceSnapshotReader,
  input: {
    readonly capsule: Capsule;
    readonly appliedPlan: PlanRun | undefined;
    readonly source: Source;
    readonly recoverySnapshotId?: string;
  },
): Promise<DestroySourceLineage> {
  const { capsule, appliedPlan, source, recoverySnapshotId } = input;
  const appliedSourceSnapshot = appliedPlan?.sourceSnapshotId
    ? await planCreationStage(
        "current_state_source_snapshot_load",
        requireSourceSnapshotForSource(
          reader,
          source.id,
          appliedPlan.sourceSnapshotId,
        ),
      )
    : undefined;
  const appliedModulePath = appliedPlan && appliedSourceSnapshot
    ? assertAppliedPlanSource({
        operation: "destroy",
        capsule,
        source,
        snapshot: appliedSourceSnapshot,
        planRun: appliedPlan,
      })
    : undefined;
  if (recoverySnapshotId) {
    if (!capsule.currentStateVersionId) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "destroy recovery requires an applied Capsule StateVersion",
      );
    }
    if (source.status !== "active") {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "destroy recovery requires an active Source",
      );
    }
    const recoverySnapshot = await planCreationStage(
      "source_snapshot_recovery_pin",
      requireSourceSnapshotForSource(
        reader,
        source.id,
        recoverySnapshotId,
      ),
    );
    const latest = await planCreationStage(
      "source_snapshot_recovery_latest",
      resolveLatestSnapshot(
        reader,
        source.id,
        source.defaultRef,
        source.defaultPath,
      ),
    );
    if (
      recoverySnapshot.ref !== source.defaultRef ||
      recoverySnapshot.path !== source.defaultPath ||
      latest?.id !== recoverySnapshot.id
    ) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "destroy recovery SourceSnapshot must be the latest snapshot for the Source current ref and path",
      );
    }
  }
  return {
    appliedModulePath,
    destroySnapshotId: appliedPlan?.sourceSnapshotId,
  };
}

/**
 * Picks the latest SourceSnapshot for a Source's current Git ref/path.
 * Source sync archives the selected subtree, so a same-ref snapshot from a
 * previous defaultPath is not interchangeable with the current Capsule path.
 */
async function resolveLatestSnapshot(
  reader: SourceSnapshotReader,
  sourceId: string,
  ref: string,
  path: string,
): Promise<SourceSnapshot | undefined> {
  const snapshots = await reader.listSourceSnapshots(sourceId);
  if (snapshots.length === 0) return undefined;
  // listSourceSnapshots is ordered oldest-first (fetchedAt asc); the last
  // ref/path-matching snapshot is the newest archive for that Capsule path.
  const matches = snapshots.filter(
    (snap) => snap.ref === ref && snap.path === path,
  );
  return matches[matches.length - 1];
}

export async function resolvePlanSourceSnapshotId(
  reader: SourceSnapshotReader & Pick<OpenTofuControlStore, "getInstallConfig" | "getSource">,
  capsule: Capsule,
): Promise<string> {
  if (!capsule.sourceId) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `capsule ${capsule.id} has no Git Source`,
    );
  }
  const source = await reader.getSource(capsule.sourceId);
  if (!source) {
    throw new OpenTofuControllerError(
      "not_found",
      `source ${capsule.sourceId} not found for capsule ${capsule.id}`,
    );
  }
  if (!capsule.currentStateVersionId) {
    const installConfig = await reader.getInstallConfig(
      capsule.installConfigId,
    );
    if (!installConfig) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        `install_config_not_found: ${capsule.installConfigId}`,
      );
    }
    const acceptedRepositoryInstallUx =
      installConfig.installExperience?.repositoryInstallUx?.status ===
      "accepted";
    const pinnedSnapshotId = installConfig.internal?.sourceSnapshotId;
    if (acceptedRepositoryInstallUx && !pinnedSnapshotId) {
      throw new OpenTofuControllerError(
        "failed_precondition",
        "repository_install_ux_snapshot_missing: the initial Plan has no reviewed SourceSnapshot pin",
      );
    }
    if (pinnedSnapshotId) {
      const snapshot = await requireSourceSnapshotForSource(
        reader,
        source.id,
        pinnedSnapshotId,
      );
      const expectedDigest =
        installConfig.internal?.repositoryInstallUxDigest;
      if (
        !expectedDigest ||
        snapshot.repositoryManifest?.status !== "present" ||
        snapshot.repositoryManifest.digest !== expectedDigest ||
        (installConfig.installExperience?.repositoryInstallUx?.apiVersion !== undefined &&
          installConfig.installExperience.repositoryInstallUx.apiVersion !==
            snapshot.repositoryManifest.document.apiVersion)
      ) {
        throw new OpenTofuControllerError(
          "failed_precondition",
          "repository_install_ux_snapshot_mismatch: the initial Plan snapshot does not match the reviewed install configuration",
        );
      }
      return snapshot.id;
    }
  }
  const snapshot = await resolveLatestSnapshot(
    reader,
    source.id,
    source.defaultRef,
    source.defaultPath,
  );
  if (!snapshot) {
    throw sourceSyncRequiredError(
      `source_sync_required: capsule ${capsule.id} has no SourceSnapshot for source ${source.id} ref ${source.defaultRef} path ${source.defaultPath}; run a source sync first`,
    );
  }
  return snapshot.id;
}

/**
 * Resolves a SourceSnapshot by id and asserts it belongs to the given Source.
 * Used by the rollback-plan path to pin a prior StateVersion's source; a
 * snapshot from another Source (or a missing id) is a typed 404.
 */
async function requireSourceSnapshotForSource(
  reader: SourceSnapshotReader,
  sourceId: string,
  snapshotId: string,
): Promise<SourceSnapshot> {
  const snapshots = await reader.listSourceSnapshots(sourceId);
  const snapshot = snapshots.find((snap) => snap.id === snapshotId);
  if (!snapshot) {
    throw new OpenTofuControllerError(
      "not_found",
      `source snapshot ${snapshotId} not found for source ${sourceId}`,
    );
  }
  return snapshot;
}

/**
 * Validates and returns the module coordinate that the applied PlanRun used.
 * A mutable InstallConfig may be edited after Apply. Uninstall and rollback
 * restore the exact child module selected by the relevant StateVersion.
 */
export function assertAppliedPlanSource(input: {
  readonly operation: "destroy" | "rollback";
  readonly capsule: Capsule;
  readonly source: Source;
  readonly snapshot: SourceSnapshot;
  readonly planRun: PlanRun;
}): string | undefined {
  const plannedSourceValue = input.planRun.source as unknown;
  const plannedSource = isPlainRecord(plannedSourceValue)
    ? plannedSourceValue
    : undefined;
  const modulePath =
    typeof plannedSource?.modulePath === "string"
      ? plannedSource.modulePath
      : undefined;
  if (
    !plannedSource ||
    plannedSource.kind !== "git" ||
    typeof plannedSource.url !== "string" ||
    plannedSource.url.trim() === "" ||
    typeof plannedSource.commit !== "string" ||
    plannedSource.commit.trim() === "" ||
    (plannedSource.modulePath !== undefined &&
      typeof plannedSource.modulePath !== "string") ||
    !isPlainRecord(input.source) ||
    !isPlainRecord(input.snapshot) ||
    typeof input.source.id !== "string" ||
    input.source.id.trim() === "" ||
    typeof input.source.workspaceId !== "string" ||
    input.source.workspaceId.trim() === "" ||
    typeof input.source.url !== "string" ||
    input.source.url.trim() === "" ||
    typeof input.snapshot.id !== "string" ||
    input.snapshot.id.trim() === "" ||
    typeof input.snapshot.workspaceId !== "string" ||
    input.snapshot.workspaceId.trim() === "" ||
    typeof input.snapshot.sourceId !== "string" ||
    input.snapshot.sourceId.trim() === "" ||
    typeof input.snapshot.url !== "string" ||
    input.snapshot.url.trim() === "" ||
    typeof input.snapshot.ref !== "string" ||
    input.snapshot.ref.trim() === "" ||
    typeof input.snapshot.path !== "string" ||
    input.snapshot.path.trim() === ""
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `capsule ${input.capsule.id} applied PlanRun has invalid Git source provenance`,
      { reason: `${input.operation}_source_provenance_invalid` },
    );
  }
  if (
    input.source.id !== input.capsule.sourceId ||
    input.source.workspaceId !== input.capsule.workspaceId ||
    input.snapshot.origin !== "git" ||
    input.snapshot.workspaceId !== input.capsule.workspaceId ||
    input.snapshot.sourceId !== input.source.id ||
    input.snapshot.url !== input.source.url ||
    typeof input.snapshot.resolvedCommit !== "string" ||
    input.snapshot.resolvedCommit.trim() === "" ||
    input.snapshot.id !== input.planRun.sourceSnapshotId
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `capsule ${input.capsule.id} applied PlanRun SourceSnapshot provenance is invalid`,
      { reason: `${input.operation}_source_provenance_invalid` },
    );
  }
  const expectedSource = snapshotModuleSource(
    input.source,
    input.snapshot,
    modulePath,
  );
  if (
    plannedSource.url !== expectedSource.url ||
    plannedSource.commit.toLowerCase() !== expectedSource.commit ||
    normalizeAppliedModulePath(modulePath) !==
      expectedSource.modulePath
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `capsule ${input.capsule.id} applied PlanRun source does not match its SourceSnapshot`,
      { reason: `${input.operation}_source_provenance_invalid` },
    );
  }
  return expectedSource.modulePath;
}

function normalizeAppliedModulePath(
  path: string | undefined,
): string | undefined {
  const value = path?.trim();
  if (!value || value === ".") return undefined;
  const normalized = value.replace(/\\/g, "/").replace(/^\.\/+/, "");
  if (!normalized || normalized === ".") return undefined;
  return normalized.replace(/\/+$/g, "");
}

function isPlainRecord(
  value: unknown,
): value is Readonly<Record<string, unknown>> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
