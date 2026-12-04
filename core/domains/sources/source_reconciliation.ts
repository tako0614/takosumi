import type { CreateSourceSyncResponse } from "takosumi-contract/sources";
import type { AppOwnershipStore } from "../app-ownership/store.ts";
import { getCapsuleAdoptedSourceSnapshot } from "../deploy-control/capsule_source_revision.ts";
import {
  assertSourceReconciliationCapsuleCount,
  isLiveSourceLaneCapsule,
  type SourceLaneReader,
} from "../deploy-control/owned_source_lane.ts";
import type { StoredSource } from "./stored_source.ts";

const IMMUTABLE_SOURCE_REVISION = /^[0-9a-f]{40}$/iu;

export function isImmutableSourceRevision(value: string): boolean {
  return IMMUTABLE_SOURCE_REVISION.test(value);
}

type ObservedSourceAddress = { readonly ref: string; readonly path: string };

/** Reconcile the Source's default and applied Git lanes in observation order. */
export async function createSourceReconciliationRuns(
  stored: StoredSource,
  scheduled: boolean,
  store: SourceLaneReader,
  appOwnership: Pick<AppOwnershipStore, "getOwnership"> | undefined,
  createObservation: (
    address: ObservedSourceAddress,
    actorAccountId: string | undefined,
  ) => Promise<CreateSourceSyncResponse>,
): Promise<readonly CreateSourceSyncResponse[]> {
  const addresses = new Map<string, ObservedSourceAddress>();
  const addAddress = (ref: string, path: string) => {
    if (scheduled && isImmutableSourceRevision(ref)) return;
    addresses.set(JSON.stringify([ref, path]), { ref, path });
  };
  addAddress(stored.defaultRef, stored.defaultPath);

  const laneCapsules = stored.ownerCapsuleId
    ? [await store.getCapsule(stored.ownerCapsuleId)].filter((capsule) => capsule !== undefined)
    : await store.listCapsulesForSource(stored.workspaceId, stored.id);
  assertSourceReconciliationCapsuleCount(laneCapsules.length);
  for (const capsule of laneCapsules) {
    if (capsule.sourceId !== stored.id || !isLiveSourceLaneCapsule(capsule) ||
      !capsule.currentStateVersionId) continue;
    const adopted = await getCapsuleAdoptedSourceSnapshot(store, capsule);
    if (adopted) addAddress(adopted.ref, adopted.path);
  }

  const runs: CreateSourceSyncResponse[] = [];
  const ownership = stored.ownerCapsuleId
    ? await appOwnership?.getOwnership(stored.ownerCapsuleId) : undefined;
  const reconciliationActor = ownership?.ownerAccountId;
  for (const address of addresses.values()) {
    runs.push(await createObservation(address, reconciliationActor));
  }
  return runs;
}
