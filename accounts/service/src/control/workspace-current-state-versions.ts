import type { Capsule } from "takosumi-contract/install-configs";
import type { PublicStateVersion, StateVersion } from "takosumi-contract/state-versions";
import type { ControlPlaneOperations } from "../control-operations.ts";
import { publicStateVersion } from "./shared.ts";

type CurrentStateCapsule = Pick<Capsule, "currentStateVersionId">;
type CurrentStateVersionReads = Pick<
  ControlPlaneOperations,
  "listStateVersionsByIds" | "listStateVersionsByWorkspace" | "getStateVersion"
>;

/** Read StateVersions for the already-authorized page of Capsules. */
export function readWorkspaceCurrentStateVersions(
  operations: CurrentStateVersionReads,
  workspaceId: string,
  capsules: readonly CurrentStateCapsule[],
): Promise<readonly PublicStateVersion[]> {
  const readByIds = Boolean(operations.listStateVersionsByIds);
  return readByIds || operations.listStateVersionsByWorkspace
    ? listCurrentStateVersionsFromBatch(operations, workspaceId, capsules, readByIds)
    : listCurrentStateVersionsFromSingleReads(operations, workspaceId, capsules);
}

async function listCurrentStateVersionsFromBatch(
  operations: CurrentStateVersionReads,
  workspaceId: string,
  capsules: readonly CurrentStateCapsule[],
  readByIds: boolean,
): Promise<readonly PublicStateVersion[]> {
  const ids = currentStateVersionIds(capsules);
  if (ids.length === 0) return [];

  let stateVersions: readonly StateVersion[];
  if (readByIds) {
    stateVersions = await operations.listStateVersionsByIds!(ids);
  } else {
    const currentIds = new Set(ids);
    stateVersions = (await operations.listStateVersionsByWorkspace!(workspaceId))
      .filter((stateVersion) => currentIds.has(stateVersion.id));
  }
  return currentStateVersionsInCapsuleOrder(capsules, publicStateVersionMap(stateVersions, workspaceId));
}

function currentStateVersionIds(
  capsules: readonly CurrentStateCapsule[],
): readonly string[] {
  return capsules
    .map(capsuleCurrentStateVersionId)
    .filter((id): id is string => id !== undefined && id.length > 0);
}

function capsuleCurrentStateVersionId(capsule: CurrentStateCapsule): string | undefined {
  return capsule.currentStateVersionId ?? capsule.currentStateVersionId;
}

function publicStateVersionMap(
  stateVersions: readonly StateVersion[],
  workspaceId: string,
): ReadonlyMap<string, PublicStateVersion> {
  return new Map(
    stateVersions
      .filter((stateVersion) => stateVersion.workspaceId === workspaceId)
      .map((stateVersion) => [
        stateVersion.id,
        publicStateVersion(stateVersion),
      ]),
  );
}

function currentStateVersionsInCapsuleOrder(
  capsules: readonly CurrentStateCapsule[],
  stateVersionsById: ReadonlyMap<string, PublicStateVersion>,
): readonly PublicStateVersion[] {
  return capsules
    .map((capsule) => {
      const id = capsuleCurrentStateVersionId(capsule);
      return id ? stateVersionsById.get(id) : undefined;
    })
    .filter((row): row is PublicStateVersion => row !== undefined);
}

async function listCurrentStateVersionsFromSingleReads(
  operations: CurrentStateVersionReads,
  workspaceId: string,
  capsules: readonly CurrentStateCapsule[],
): Promise<readonly PublicStateVersion[]> {
  const stateVersions = await Promise.all(
    capsules.map(async (capsule) => {
      const currentId = capsuleCurrentStateVersionId(capsule);
      if (!currentId) return undefined;
      try {
        const { stateVersion } = await operations.getStateVersion(currentId);
        if (stateVersion.workspaceId !== workspaceId) return undefined;
        return publicStateVersion(stateVersion);
      } catch {
        return undefined;
      }
    }),
  );
  return stateVersions.filter(
    (row): row is PublicStateVersion => row !== undefined,
  );
}
