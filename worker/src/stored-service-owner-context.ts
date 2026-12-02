/** Local, non-RPC allocation capture. Core remains the allocation authority;
 * none of these contexts can be obtained by supplying a Workspace UID. */
import { sourceArchiveCustodyPrefixes, sourceArchiveSnapshotSegment, type ArtifactReferenceAllocation, type ArtifactReferenceAllocator } from "../../core/adapters/storage/artifact-references.ts";
import { isInstallPlanSourceReservation } from "../../core/domains/install-plans/source-reservation.ts";
import type { BackupArtifactWriteControl } from "../../core/domains/backups/mod.ts";
import type { Run } from "takosumi-contract/runs";
import { publicStoredRun, runManagementAuthority } from "../../core/domains/deploy-control/store.ts";
import { stableStringify } from "../../core/shared/runtime/digest.ts";
import { verifyD1BackupOwnerIndexesPredeployed } from "../../core/adapters/storage/control-d1/store.ts";
import type { D1Database, R2Bucket } from "./bindings.ts";
import { sourceArchiveOwnerLedger, storedOwnerDatabase, storedOwnerForKey, storedOwnerRecord, storedOwnerRows } from "./stored-object-owner-resolver.ts";
import { storedCapsuleArtifactRoot } from "./stored-capsule-root.ts";
import { storedServiceUsageBucket, StoredServiceUsageError, type StoredBucketRole, type StoredObjectOwner, type StoredServiceComposition } from "./stored-service-usage.ts";

const SEGMENT = /^[A-Za-z0-9._-]+$/u;
export const STORED_RUN_LEASE_HEADER = "x-takosumi-run-lease";
export interface StoredRunLease { readonly runId: string; readonly leaseToken: string }
export function storedRunLeaseHeaderValue(input: StoredRunLease | undefined): string | undefined {
  if (input === undefined) return undefined;
  if (!validRunLease(input)) throw new StoredServiceUsageError();
  const bytes = new TextEncoder().encode(JSON.stringify([input.runId, input.leaseToken]));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/gu, "-").replace(/\//gu, "_").replace(/=+$/u, "");
}
export function readStoredRunLeaseHeader(value: string | null): StoredRunLease | undefined {
  if (value === null) return undefined;
  if (!/^[A-Za-z0-9_-]{1,4096}$/u.test(value)) throw new StoredServiceUsageError();
  try {
    const decoded: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Uint8Array.from(atob(value.replace(/-/gu, "+").replace(/_/gu, "/")), character => character.charCodeAt(0))));
    if (!Array.isArray(decoded) || decoded.length !== 2) throw new StoredServiceUsageError();
    const result = { runId: decoded[0], leaseToken: decoded[1] };
    if (!validRunLease(result) || storedRunLeaseHeaderValue(result) !== value) throw new StoredServiceUsageError();
    return Object.freeze(result);
  } catch { throw new StoredServiceUsageError(); }
}
function validRunLease(input: { readonly runId?: unknown; readonly leaseToken?: unknown }): input is StoredRunLease {
  return typeof input.runId === "string" && input.runId.length <= 128 && SEGMENT.test(input.runId) && typeof input.leaseToken === "string" && input.leaseToken.length > 0 && input.leaseToken.length <= 1024 && input.leaseToken.trim() === input.leaseToken && !/[\u0000-\u001f\u007f]/u.test(input.leaseToken);
}
export async function assertStoredRunLease(database: D1Database, original: StoredRunLease): Promise<void> {
  if (!validRunLease(original)) throw new StoredServiceUsageError();
  const records = await storedOwnerRows(storedOwnerDatabase(database), "select id, space_id, status, lease_token, run_json from runs where id = ? limit 2", [original.runId]);
  if (records.length !== 1) throw new StoredServiceUsageError();
  const row = records[0]!, run = storedOwnerRecord(row.run_json);
  if (row.status !== "running" || row.lease_token !== original.leaseToken || run.id !== original.runId || run.workspaceId !== row.space_id || run.status !== row.status) throw new StoredServiceUsageError();
}

export interface StoredReleaseParent {
  readonly applyRunId: string;
  readonly workspaceId: string;
  readonly capsuleId: string;
}

/** The original private Core lease selects the row. Activation fields only
 * compare its identity; they cannot supply a lease or grant execution. Each
 * invocation starts its own first-primary session, including the late check. */
export async function assertStoredReleaseRunLease(database: D1Database, original: StoredRunLease | undefined, expected: StoredReleaseParent | undefined): Promise<void> {
  if (!original || !validRunLease(original) || !expected || original.runId !== expected.applyRunId) throw new StoredServiceUsageError();
  const records = await storedOwnerRows(storedOwnerDatabase(database), "select id, space_id, installation_id, type, status, lease_token, run_json from runs where id = ? limit 2", [original.runId]);
  if (records.length !== 1) throw new StoredServiceUsageError();
  const row = records[0]!, run = storedOwnerRecord(row.run_json);
  if (row.id !== original.runId || run.id !== row.id ||
    row.status !== "running" || run.status !== row.status || row.lease_token !== original.leaseToken ||
    typeof run.workspaceId !== "string" || !run.workspaceId || run.workspaceId !== row.space_id || run.workspaceId !== expected.workspaceId ||
    typeof run.capsuleId !== "string" || !run.capsuleId || run.capsuleId !== row.installation_id || run.capsuleId !== expected.capsuleId ||
    !["apply", "destroy_apply"].includes(String(row.type)) ||
    (run.operation !== undefined && run.operation !== "apply" && run.operation !== "destroy") ||
    row.type !== (run.operation === "destroy" ? "destroy_apply" : "apply") ||
    (run.type !== undefined && run.type !== row.type) || (run.kind !== undefined && run.kind !== row.type)) throw new StoredServiceUsageError();
}
type RecordValue = Record<string, unknown>;
export interface StoredRunnerScope {
  readonly workspaceId: string;
  readonly subjectKind: "capsule" | "resource";
  readonly subjectId: string;
  readonly environment: string;
  readonly generation: number;
  readonly stateRef: string;
}

/** Paired exclusively with the allocator passed into this Core composition.
 * Backup allocation occurs only after beginBackupRun's admission CAS. Capture
 * the exact opaque ref, not a prefix or a request's Workspace parameter. */
interface BackupStoredOwnerContext {
  readonly allocator: ArtifactReferenceAllocator;
  readonly bucket: R2Bucket | undefined;
  readonly writeBucket?: (ref: string, control: BackupArtifactWriteControl | undefined) => R2Bucket;
}
type BackupAllocation = Extract<ArtifactReferenceAllocation, { readonly backupId: string }>;
export function createBackupStoredOwnerContext(allocator: ArtifactReferenceAllocator, composition: StoredServiceComposition | undefined, bucket: R2Bucket | undefined, database?: D1Database): BackupStoredOwnerContext {
  if (!composition || !bucket) return { allocator, bucket };
  const pending = new Map<string, BackupAllocation>();
  // The owner of each pending allocation, fixed when it was allocated.
  const owners = new Map<string, StoredObjectOwner>();
  const pendingOwner = (key: string): StoredObjectOwner => {
    const owner = owners.get(key);
    if (!owner) throw new StoredServiceUsageError();
    return owner;
  };
  const wrapped = storedServiceUsageBucket(bucket, {
    usage: composition.usage,
    owners: { async resolveStoredObjectOwner(input) {
      const allocation = pending.get(input.key);
      return allocation === undefined ? await composition.owners.resolveStoredObjectOwner(input) : pendingOwner(input.key);
    } },
  }, {
    bucketRole: "backups", writerId: "control-backup",
    // General historical reads carry no mutation authority. Every actual
    // BackupArtifactStore write selects its own original accepted-Run wrapper.
    beforePrepare: async () => { throw new StoredServiceUsageError(); },
    beforeDispatch: async () => { throw new StoredServiceUsageError(); },
  });
  return {
    allocator: {
      async allocate(input) {
        // Freeze before the allocator's first await. This is an in-process Core
        // port, never an API accepting an external allocation assertion.
        const captured = structuredClone(input);
        const ref = await allocator.allocate(captured);
        if ("backupId" in captured) {
          const existing = pending.get(ref);
          if ((existing !== undefined && stableStringify(existing) !== stableStringify(captured)) ||
            (existing === undefined && pending.size >= 128)) throw new StoredServiceUsageError();
          // A backup under its Capsule's `apps/` root belongs to that Capsule
          // (P9.1-f); the in-process allocation names it, and the Capsule row
          // supplies the frozen scope the host contract still needs.
          const owner = await storedOwnerForKey(database, ref, {
            workspaceId: captured.workspaceId, capsuleId: captured.owner?.capsuleId,
          });
          pending.set(ref, captured);
          owners.set(ref, owner);
        }
        return ref;
      },
    } satisfies ArtifactReferenceAllocator,
    bucket: wrapped,
    writeBucket(ref, control) {
      if (!database || !control) throw new StoredServiceUsageError();
      // The adapter calls this synchronously before sealing. Neither a later
      // current Run lookup nor a mutable caller object may replace the witness.
      const original = structuredClone(control);
      const allocation = pending.get(ref);
      if (!allocation || original.allocation?.ref !== ref ||
        original.allocation.kind !== allocation.kind ||
        original.allocation.backupId !== allocation.backupId ||
        original.expectedRunningRun?.workspaceId !== allocation.workspaceId) throw new StoredServiceUsageError();
      const assertMutation = async (key: string, kind: "put" | "delete") => {
        if (kind !== "put" || key !== ref) throw new StoredServiceUsageError();
        await assertAcceptedBackupWrite(database, original);
      };
      const owned = storedServiceUsageBucket(bucket, composition, {
        bucketRole: "backups", writerId: "control-backup", owner: pendingOwner(ref),
        beforePrepare: assertMutation, beforeDispatch: assertMutation,
      });
      return {
        get: key => owned.get(key), head: key => owned.head(key), list: input => owned.list(input), delete: key => owned.delete(key),
        async put(key, bytes, options) {
          try { return await owned.put(key, bytes, options); }
          finally { pending.delete(ref); owners.delete(ref); }
        },
      };
    },
  };
}

/** The custody check that admitted this Source archive key proved an `apps/`
 * key lies under the persisted Source owner's prefix; that owner is its
 * segment. Its scope comes from the Capsule row, or from the Source when it is
 * an install reservation whose Capsule does not exist yet. */
async function validatedSourceArchiveOwner(database: D1Database, key: string, workspaceId: string, sourceId: string): Promise<StoredObjectOwner> {
  if (!key.startsWith("apps/")) return await storedOwnerForKey(database, key, { workspaceId });
  const sources = await storedOwnerRows(storedOwnerDatabase(database), "select id, record_json from sources where id = ? limit 2", [sourceId]);
  if (sources.length !== 1) throw new StoredServiceUsageError();
  const source = storedOwnerRecord(sources[0]!.record_json);
  if (sources[0]!.id !== sourceId || source.id !== sourceId) throw new StoredServiceUsageError();
  return await storedOwnerForKey(database, key, { workspaceId, ...sourceArchiveOwnerLedger(source) });
}

/** Exact already-accepted manual work, using the same original running-record
 * witness as Backup settlement. No synthetic lease, refresh or new admission.
 * As in commitBackupRun, accepted work can finish during management drain. */
async function assertAcceptedBackupWrite(database: D1Database, original: BackupArtifactWriteControl): Promise<void> {
  const expected = original.expectedRunningRun;
  const authority = original.expectedWorkspaceManagementAuthority;
  if (!expected || expected.type !== "backup" || expected.status !== "running" ||
    expected.finishedAt !== undefined || expected.errorCode !== undefined ||
    typeof expected.id !== "string" || !SEGMENT.test(expected.id) ||
    typeof expected.startedAt !== "string" || !expected.startedAt ||
    typeof expected.createdAt !== "string" || !expected.createdAt ||
    !authority || authority.workspaceId !== expected.workspaceId ||
    authority.managementState !== "active" ||
    !Number.isSafeInteger(authority.managementEpoch) || authority.managementEpoch <= 0 ||
    Object.hasOwn(expected, "workspaceManagementAuthority")) throw new StoredServiceUsageError();
  // Readiness uses the raw binding. Only after those awaits start a NEW
  // first-primary session with the Run query below as its very first query;
  // metadata must not consume that session's primary-read guarantee.
  await verifyD1BackupOwnerIndexesPredeployed(database);
  // Preserve all three conflict selectors in one primary snapshot. TEXT
  // normalization preserves the original comparison to r.id's TEXT affinity;
  // mandatory indexes refuse missing readiness without a scan fallback.
  const records = await storedOwnerRows(storedOwnerDatabase(database), `select r.id, r.space_id, r.source_id, r.installation_id, r.environment,
    r.type, r.status, r.lease_token, r.created_at, r.run_json,
    (exists(select 1 from backups where id = ?)
      or exists(select 1 from backups indexed by backups_created_by_run_id_idx where created_by_run_id = r.id)
      or exists(select 1 from backups indexed by backups_legacy_created_by_run_text_idx
        where cast((case when json_valid(record_json) = 1 then json_extract(record_json, '$.createdByRunId') else null end) as text) = r.id)) as has_record
    from runs r where r.id = ? limit 2`, [original.allocation.backupId, expected.id]);
  if (records.length !== 1) throw new StoredServiceUsageError();
  const row = records[0]!, run = storedOwnerRecord(row.run_json) as unknown as Run;
  const persistedAuthority = runManagementAuthority(run);
  if (row.id !== expected.id || row.space_id !== expected.workspaceId ||
    row.source_id !== (expected.sourceId ?? null) ||
    row.installation_id !== (expected.capsuleId ?? null) ||
    row.environment !== (expected.environment ?? null) ||
    row.type !== "backup" || row.status !== "running" || row.lease_token !== null ||
    row.created_at !== expected.createdAt || row.has_record !== 0 ||
    stableStringify(publicStoredRun(run)) !== stableStringify(JSON.parse(JSON.stringify(expected))) ||
    !persistedAuthority || persistedAuthority.workspaceId !== authority.workspaceId ||
    persistedAuthority.managementState !== authority.managementState ||
    persistedAuthority.managementEpoch !== authority.managementEpoch) throw new StoredServiceUsageError();
}

/** The private Runner binding supplies the Run selector. D1, rather than the
 * dispatch body, supplies its original owner, lease and exact Capsule lineage.
 * Unscoped historical Resource/legacy mutations have no such proof and block. */
export function runnerStoredServiceBucket(bucket: R2Bucket, composition: StoredServiceComposition | undefined, database: D1Database, allocation: {
  readonly bucketRole: Exclude<StoredBucketRole, "backups">;
  readonly runId?: string;
  /** Exact original Core dispatch lease, captured before the private transport.
   * Never filled by rereading whichever lease currently happens to be in D1. */
  readonly expectedLeaseToken?: string;
  readonly scope?: StoredRunnerScope;
  /** Only the Runner's already-claimed durable Restore allocation supplies it. */
  readonly restoreStageRef?: string;
  /** Only the GC path after its retained DO claim + ledger disposition check. */
  readonly restoreCleanup?: { readonly runId: string; readonly scopeKey: string; readonly stateRef: string };
  readonly sourceCleanup?: SourceArchiveCleanupAllocation;
  readonly sourceRetirement?: RetiredSourceArchiveAllocation;
  readonly sourceRetirementBatch?: { readonly workspaceId: string; readonly sourceId: string; readonly archiveRefs: readonly string[] };
}): R2Bucket {
  if (!composition) return bucket;
  const frozen = structuredClone(allocation);
  const fences = new Map<string, string>();
  let batchPrepare: Promise<boolean> | undefined;
  let batchDispatch: Promise<boolean> | undefined;
  const resolve = async (key: string, dispatch = false): Promise<StoredObjectOwner> => {
    const db = storedOwnerDatabase(database);
    const cleanup = frozen.restoreCleanup;
    if (frozen.sourceRetirementBatch) {
      const batch = frozen.sourceRetirementBatch;
      if (frozen.bucketRole !== "source" || !batch.archiveRefs.includes(key)) throw new StoredServiceUsageError();
      const check = () => assertStoredRetiredSourceArchiveDeletions(database, batch);
      const validated = dispatch
        ? await (batchDispatch ??= check())
        : await (batchPrepare ??= check());
      if (!validated) throw new StoredServiceUsageError();
      fences.set(key, JSON.stringify(batch));
      return await validatedSourceArchiveOwner(database, key, batch.workspaceId, batch.sourceId);
    }
    if (frozen.sourceRetirement) {
      if (frozen.bucketRole !== "source" || key !== frozen.sourceRetirement.archiveRef ||
        !(await assertStoredRetiredSourceArchiveDeletion(database, frozen.sourceRetirement))) {
        throw new StoredServiceUsageError();
      }
      fences.set(key, JSON.stringify(frozen.sourceRetirement));
      return await validatedSourceArchiveOwner(database, key, frozen.sourceRetirement.workspaceId, frozen.sourceRetirement.sourceId);
    }
    const runId = cleanup?.runId ?? frozen.sourceCleanup?.runId ?? frozen.runId;
    if (!runId || !SEGMENT.test(runId)) throw new StoredServiceUsageError();
    const rows = await storedOwnerRows(db, "select id, space_id, installation_id, environment, type, status, lease_token, run_json from runs where id = ? limit 2", [runId]);
    if (rows.length !== 1) throw new StoredServiceUsageError();
    const row = rows[0]!, run = storedOwnerRecord(row.run_json);
    if (run.id !== runId || run.workspaceId !== row.space_id || run.status !== row.status || typeof run.workspaceId !== "string" || !SEGMENT.test(run.workspaceId) || run.type !== undefined && run.type !== row.type || run.kind !== undefined && run.kind !== row.type) throw new StoredServiceUsageError();
    // The Capsule an `apps/` key belongs to, once its path below has proved it,
    // and the scope of an install reservation whose Capsule does not exist yet.
    let ownerLedger: { readonly capsuleId?: unknown; readonly reservationScope?: unknown } = {};
    if (frozen.sourceCleanup) {
      if (frozen.bucketRole !== "source" || key !== frozen.sourceCleanup.archiveRef) throw new StoredServiceUsageError();
      await assertStoredSourceArchiveCleanup(database, frozen.sourceCleanup);
    } else if (cleanup) {
      // Accepted cleanup uses the original retained Run and durable stage, not
      // current human membership, Workspace existence or new admission.
      const capsule = run.capsuleId;
      const environment = run.environment;
      if (row.type !== "restore" || !["failed", "cancelled", "expired"].includes(String(row.status)) || typeof capsule !== "string" || typeof environment !== "string" || row.installation_id !== capsule || row.environment !== environment) throw new StoredServiceUsageError();
      const root = await storedCapsuleArtifactRoot(db, run.workspaceId as string, capsule, environment);
      if (cleanup.scopeKey !== `${root}/environments/${environment}/state-versions` || key !== cleanup.stateRef || !key.startsWith(`${cleanup.scopeKey}/restore-operations/`) || !/\/restore-operations\/[0-9]{8,16}-[0-9a-f]{24}\.tfstate\.enc$/u.test(key)) throw new StoredServiceUsageError();
      ownerLedger = { capsuleId: capsule };
    } else {
      if (row.status !== "running" || typeof frozen.expectedLeaseToken !== "string" || !frozen.expectedLeaseToken || frozen.expectedLeaseToken.length > 1024 || row.lease_token !== frozen.expectedLeaseToken) throw new StoredServiceUsageError();
      if (frozen.bucketRole === "source") {
        if (row.type !== "source_sync" || run.kind !== "source_sync" || run.archiveRef !== key || typeof run.sourceId !== "string") throw new StoredServiceUsageError();
        const sourceRows = await storedOwnerRows(db, "select id, space_id, record_json from sources where id = ? limit 2", [run.sourceId]);
        if (sourceRows.length !== 1) throw new StoredServiceUsageError();
        const source = storedOwnerRecord(sourceRows[0]!.record_json);
        if (source.id !== run.sourceId || source.workspaceId !== run.workspaceId || sourceRows[0]!.space_id !== run.workspaceId) throw new StoredServiceUsageError();
        // An `apps/` archive must sit under this Source's own owner prefix.
        if (key.startsWith("apps/") && sourceArchiveSnapshotSegment(key, sourceCustodyPrefixes(
          { workspaceId: run.workspaceId, sourceId: run.sourceId }, source)) === undefined) throw new StoredServiceUsageError();
        ownerLedger = sourceArchiveOwnerLedger(source);
      } else {
        await assertRunnerAllocation(db, row, run, frozen, key, dispatch);
        ownerLedger = { capsuleId: run.capsuleId };
      }
    }
    // The lease is captured independently of the body and checked again after
    // the remote prepare ACK. A takeover never dispatches under an older lease.
    const fence = JSON.stringify([row.id, row.space_id, row.installation_id, row.environment, row.type, row.status, row.lease_token, cleanup || frozen.sourceCleanup ? null : allocationIdentity(run)]);
    const previous = fences.get(key);
    if (previous !== undefined && previous !== fence) throw new StoredServiceUsageError();
    if (fences.size >= 32 && previous === undefined) throw new StoredServiceUsageError();
    fences.set(key, fence);
    if (frozen.sourceCleanup) {
      return await validatedSourceArchiveOwner(database, key, run.workspaceId as string, frozen.sourceCleanup.sourceId);
    }
    return await storedOwnerForKey(database, key, { workspaceId: run.workspaceId, ...ownerLedger });
  };
  return storedServiceUsageBucket(bucket, {
    usage: composition.usage,
    owners: { async resolveStoredObjectOwner(input) {
      // The active allocation path validates the current lease even when a
      // previous inventory already knows the object. General retained reads
      // use the immutable ledger resolver directly.
      if (frozen.runId || frozen.restoreCleanup || frozen.sourceCleanup || frozen.sourceRetirement || frozen.sourceRetirementBatch) {
        try { return await resolve(input.key); }
        catch (error) {
          // A read of another immutable source during Restore is historical;
          // the dispatch fence below still forbids mutating it.
          const retained = await composition.owners.resolveStoredObjectOwner(input);
          if (retained) return retained;
          throw error;
        }
      }
      return await composition.owners.resolveStoredObjectOwner(input);
    } },
  }, {
    bucketRole: frozen.bucketRole, writerId: "runner",
    beforePrepare: async (key, kind) => {
      if (frozen.restoreCleanup || frozen.sourceCleanup || frozen.sourceRetirement || frozen.sourceRetirementBatch ? kind !== "delete" : kind !== "put") throw new StoredServiceUsageError();
      await resolve(key, frozen.sourceRetirementBatch ? false : true);
    },
    beforeDispatch: async (key, kind) => {
      if (frozen.restoreCleanup || frozen.sourceCleanup || frozen.sourceRetirement || frozen.sourceRetirementBatch ? kind !== "delete" : kind !== "put") throw new StoredServiceUsageError();
      if (!fences.has(key)) throw new StoredServiceUsageError();
      await resolve(key, true);
    },
  });
}

export interface SourceArchiveCleanupAllocation {
  readonly runId: string;
  readonly workspaceId: string;
  readonly sourceId: string;
  readonly archiveRef: string;
  readonly canonicalSnapshotId: string;
}

export interface RetiredSourceArchiveAllocation {
  readonly workspaceId: string;
  readonly sourceId: string;
  readonly archiveRef: string;
}

function unreleasedForeignSourceArchiveQuery(refPredicate: string): string {
  return `with refs as (
    select source_id, json_extract(record_json, '$.sourceId') as json_source_id,
      coalesce(json_extract(record_json, '$.archiveRef'), json_extract(record_json, '$.archiveObjectKey')) as ref
      from source_snapshots
    union all
    select source_id, json_extract(run_json, '$.sourceId') as json_source_id,
      coalesce(json_extract(run_json, '$.archiveRef'), json_extract(run_json, '$.archiveObjectKey')) as ref
      from runs where type = 'source_sync'
  ) select 1 from refs where (refs.source_id is not ? or refs.json_source_id is not ?)
    and ${refPredicate}
    and not coalesce((
      refs.source_id is not null and refs.source_id = refs.json_source_id
      and (
        exists (select 1 from sources s where s.id = refs.source_id
          and s.status = 'disabled' and json_extract(s.record_json, '$.status') = 'disabled'
          and json_extract(s.record_json, '$.id') = s.id
          and json_extract(s.record_json, '$.workspaceId') = s.space_id
          and json_extract(s.record_json, '$.autoSync') = 0
          and nullif(json_extract(s.record_json, '$.retiringAt'), '') is not null
          and (nullif(json_extract(s.record_json, '$.ownerCapsuleId'), '') is null
            or exists (select 1 from capsules owner
              where owner.id = json_extract(s.record_json, '$.ownerCapsuleId')
                and owner.space_id = s.space_id and owner.source_id = s.id
                and owner.status = 'destroyed'
                and json_extract(owner.record_json, '$.id') = owner.id
                and json_extract(owner.record_json, '$.workspaceId') = owner.space_id
                and json_extract(owner.record_json, '$.sourceId') = owner.source_id
                and json_extract(owner.record_json, '$.status') = 'destroyed')))
        or (not exists (select 1 from sources s where s.id = refs.source_id)
          and exists (select 1 from audit_events a where a.action = 'source.retired'
            and a.target_type = 'source' and a.target_id = refs.source_id))
      )
      and not exists (select 1 from capsules c
        where (c.source_id = refs.source_id
          or json_extract(c.record_json, '$.sourceId') = refs.source_id
          or c.id = (select json_extract(s.record_json, '$.ownerCapsuleId')
            from sources s where s.id = refs.source_id))
          and not coalesce((c.status = 'destroyed' and json_extract(c.record_json, '$.status') = 'destroyed'
            and json_extract(c.record_json, '$.id') = c.id
            and json_extract(c.record_json, '$.workspaceId') = c.space_id
            and json_extract(c.record_json, '$.sourceId') = refs.source_id
            and c.source_id = refs.source_id), 0))
      and not exists (select 1 from runs r
        where (r.status in ('queued', 'running')
          or json_extract(r.run_json, '$.status') in ('queued', 'running'))
          and (r.source_id = refs.source_id
            or json_extract(r.run_json, '$.sourceId') = refs.source_id
            or r.installation_id in (select c.id from capsules c
              where c.source_id = refs.source_id
                or json_extract(c.record_json, '$.sourceId') = refs.source_id)
            or json_extract(r.run_json, '$.capsuleId') in (select c.id from capsules c
              where c.source_id = refs.source_id
                or json_extract(c.record_json, '$.sourceId') = refs.source_id)))
    ), 0) limit 1`;
}

async function assertRetiredSourceOwner(
  db: D1Database,
  input: { readonly workspaceId: string; readonly sourceId: string },
  source: Record<string, unknown>,
): Promise<void> {
  if (typeof source.ownerCapsuleId !== "string") return;
  const owners = await storedOwnerRows(db,
    "select id, space_id, source_id, status, record_json from capsules where id = ? limit 2", [source.ownerCapsuleId]);
  if (owners.length === 0 && isInstallPlanSourceReservation({
    id: input.sourceId, ownerCapsuleId: source.ownerCapsuleId,
    createdByInstallPlanId: typeof source.createdByInstallPlanId === "string" ? source.createdByInstallPlanId : undefined,
  })) {
    const references = await storedOwnerRows(db,
      "select id from capsules where source_id = ? or json_extract(record_json, '$.sourceId') = ? limit 1", [input.sourceId, input.sourceId]);
    if (references.length === 0) return;
  }
  if (owners.length !== 1) throw new StoredServiceUsageError();
  const owner = owners[0]!, record = storedOwnerRecord(owner.record_json);
  if (owner.id !== source.ownerCapsuleId || owner.space_id !== input.workspaceId ||
    owner.source_id !== input.sourceId || owner.status !== "destroyed" ||
    record.id !== owner.id || record.workspaceId !== owner.space_id ||
    record.sourceId !== owner.source_id || record.status !== owner.status)
    throw new StoredServiceUsageError();
}

/** Re-check the persisted retirement fence before every R2 delete dispatch.
 * Another Source's historical reference means this object remains in custody. */
export async function assertStoredRetiredSourceArchiveDeletion(
  database: D1Database,
  input: RetiredSourceArchiveAllocation,
): Promise<boolean> {
  if (!SEGMENT.test(input.workspaceId) || !SEGMENT.test(input.sourceId)) throw new StoredServiceUsageError();
  const db = storedOwnerDatabase(database);
  const sources = await storedOwnerRows(db, "select id, space_id, status, record_json from sources where id = ? limit 2", [input.sourceId]);
  if (sources.length !== 1) throw new StoredServiceUsageError();
  const row = sources[0]!, source = storedOwnerRecord(row.record_json);
  if (sourceArchiveSnapshotSegment(input.archiveRef, sourceCustodyPrefixes(input, source)) === undefined) throw new StoredServiceUsageError();
  if (row.id !== input.sourceId || row.space_id !== input.workspaceId || row.status !== "disabled" ||
    source.id !== input.sourceId || source.workspaceId !== input.workspaceId || source.status !== "disabled" ||
    source.autoSync !== false || typeof source.retiringAt !== "string" || !source.retiringAt) throw new StoredServiceUsageError();
  const capsules = await storedOwnerRows(db,
    "select id from capsules where source_id = ? and status is not 'destroyed' limit 1", [input.sourceId]);
  if (capsules.length) throw new StoredServiceUsageError();
  await assertRetiredSourceOwner(db, input, source);
  const active = await storedOwnerRows(db,
    `select id from runs where type = 'source_sync' and status in ('queued', 'running')
      and (source_id = ? or (source_id is null and
        (case when json_valid(run_json) = 1 then json_extract(run_json, '$.sourceId') else null end) = ?)) limit 1`,
    [input.sourceId, input.sourceId]);
  if (active.length) throw new StoredServiceUsageError();
  const snapshots = await storedOwnerRows(db,
    `select id, source_id, record_json from source_snapshots where (source_id = ? or (source_id is null and
      (case when json_valid(record_json) = 1 then json_extract(record_json, '$.sourceId') else null end) = ?))
      and (case when json_valid(record_json) = 1 then json_extract(record_json, '$.archiveRef') else null end) = ? limit 1`,
    [input.sourceId, input.sourceId, input.archiveRef]);
  const runs = await storedOwnerRows(db,
    `select id, space_id, source_id, type, run_json from runs where type = 'source_sync' and (source_id = ? or (source_id is null and
      (case when json_valid(run_json) = 1 then json_extract(run_json, '$.sourceId') else null end) = ?))
      and (case when json_valid(run_json) = 1 then json_extract(run_json, '$.archiveRef') else null end) = ? limit 1`,
    [input.sourceId, input.sourceId, input.archiveRef]);
  if (!snapshots.length && !runs.length) throw new StoredServiceUsageError();
  for (const snapshotRow of snapshots) {
    const snapshot = storedOwnerRecord(snapshotRow.record_json);
    if (snapshotRow.id !== snapshot.id || snapshotRow.source_id !== input.sourceId ||
      snapshot.sourceId !== input.sourceId || snapshot.workspaceId !== input.workspaceId ||
      snapshot.archiveRef !== input.archiveRef) throw new StoredServiceUsageError();
  }
  for (const runRow of runs) {
    const run = storedOwnerRecord(runRow.run_json);
    if (runRow.id !== run.id || runRow.space_id !== input.workspaceId || runRow.source_id !== input.sourceId ||
      runRow.type !== "source_sync" || run.kind !== "source_sync" || run.sourceId !== input.sourceId ||
      run.workspaceId !== input.workspaceId || run.archiveRef !== input.archiveRef) throw new StoredServiceUsageError();
  }
  const foreign = await storedOwnerRows(db, unreleasedForeignSourceArchiveQuery("refs.ref = ?"),
    [input.sourceId, input.sourceId, input.archiveRef]);
  return foreign.length === 0;
}

/** One bounded DO dispatch validates the complete Source scope before R2 mutation. */
export async function assertStoredRetiredSourceArchiveDeletions(
  database: D1Database,
  input: { readonly workspaceId: string; readonly sourceId: string; readonly archiveRefs: readonly string[] },
): Promise<boolean> {
  if (!SEGMENT.test(input.workspaceId) || !SEGMENT.test(input.sourceId) ||
    input.archiveRefs.length < 1 || input.archiveRefs.length > 32 ||
    new Set(input.archiveRefs).size !== input.archiveRefs.length) throw new StoredServiceUsageError();
  const db = storedOwnerDatabase(database);
  const sources = await storedOwnerRows(db,
    "select id, space_id, status, record_json from sources where id = ? limit 2", [input.sourceId]);
  if (sources.length !== 1) throw new StoredServiceUsageError();
  const row = sources[0]!, source = storedOwnerRecord(row.record_json);
  // Every ref lies under one of this Source's own prefixes: `apps/{owner}/…`
  // for an app-owned Source, or the Workspace one (TASK-0118 P9.1-f).
  const prefixes = sourceCustodyPrefixes(input, source);
  for (const ref of input.archiveRefs) {
    if (sourceArchiveSnapshotSegment(ref, prefixes) === undefined) throw new StoredServiceUsageError();
  }
  if (row.id !== input.sourceId || row.space_id !== input.workspaceId || row.status !== "disabled" ||
    source.id !== input.sourceId || source.workspaceId !== input.workspaceId || source.status !== "disabled" ||
    source.autoSync !== false || typeof source.retiringAt !== "string" || !source.retiringAt)
    throw new StoredServiceUsageError();
  const capsules = await storedOwnerRows(db,
    "select id from capsules where source_id = ? and status is not 'destroyed' limit 1", [input.sourceId]);
  if (capsules.length) throw new StoredServiceUsageError();
  await assertRetiredSourceOwner(db, input, source);
  const active = await storedOwnerRows(db,
    `select id from runs where type = 'source_sync' and status in ('queued', 'running')
      and (source_id = ? or (source_id is null and
        (case when json_valid(run_json) = 1 then json_extract(run_json, '$.sourceId') else null end) = ?)) limit 1`,
    [input.sourceId, input.sourceId]);
  if (active.length) throw new StoredServiceUsageError();
  const refs = input.archiveRefs;
  const placeholders = refs.map(() => "?").join(",");
  const owned = await db.prepare(
    `select count(distinct ref) as owned_count from (
      select coalesce(json_extract(record_json, '$.archiveRef'), json_extract(record_json, '$.archiveObjectKey')) as ref
        from source_snapshots where source_id = ? and json_valid(record_json) = 1
          and json_extract(record_json, '$.sourceId') = ? and json_extract(record_json, '$.workspaceId') = ?
      union all
      select coalesce(json_extract(run_json, '$.archiveRef'), json_extract(run_json, '$.archiveObjectKey')) as ref
        from runs where type = 'source_sync' and source_id = ? and space_id = ? and json_valid(run_json) = 1
          and json_extract(run_json, '$.sourceId') = ? and json_extract(run_json, '$.workspaceId') = ?
    ) where ref in (${placeholders})`,
    ).bind(input.sourceId, input.sourceId, input.workspaceId, input.sourceId, input.workspaceId,
      input.sourceId, input.workspaceId, ...refs).first<{ owned_count: number }>();
  if (Number(owned?.owned_count) !== refs.length)
    throw new StoredServiceUsageError();
  for (const prefix of prefixes) {
    const blocker = await db.prepare(
      unreleasedForeignSourceArchiveQuery("substr(refs.ref, 1, length(?)) = ?"),
    ).bind(input.sourceId, input.sourceId, prefix, prefix).first();
    if (blocker !== null) return false;
  }
  return true;
}

/** The Source's custody prefixes; the owner comes from its persisted record. */
function sourceCustodyPrefixes(
  input: { readonly workspaceId: string; readonly sourceId: string },
  source: RecordValue | undefined,
): readonly string[] {
  return sourceArchiveCustodyPrefixes({
    id: input.sourceId,
    workspaceId: input.workspaceId,
    ...(typeof source?.ownerCapsuleId === "string" ? { ownerCapsuleId: source.ownerCapsuleId } : {}),
  });
}

/** Delete custody is derived from the terminal Run and its canonical snapshot. */
export async function assertStoredSourceArchiveCleanup(
  database: D1Database,
  input: SourceArchiveCleanupAllocation,
): Promise<void> {
  if (![input.runId, input.workspaceId, input.sourceId, input.canonicalSnapshotId]
    .every((value) => SEGMENT.test(value))) throw new StoredServiceUsageError();
  const db = storedOwnerDatabase(database);
  // An app-owned Source's archive may be under `apps/{owner}/…`; that owner is
  // read from the persisted Source, never from the request. A Workspace-layout
  // ref needs no Source read.
  let sourceRecord: RecordValue | undefined;
  if (input.archiveRef.startsWith("apps/")) {
    const sourceRows = await storedOwnerRows(db, "select id, record_json from sources where id = ? limit 2", [input.sourceId]);
    if (sourceRows.length !== 1) throw new StoredServiceUsageError();
    sourceRecord = storedOwnerRecord(sourceRows[0]!.record_json);
    if (sourceRows[0]!.id !== input.sourceId || sourceRecord.id !== input.sourceId) throw new StoredServiceUsageError();
  }
  const allocated = sourceArchiveSnapshotSegment(input.archiveRef, sourceCustodyPrefixes(input, sourceRecord));
  if (!allocated || allocated === input.canonicalSnapshotId) throw new StoredServiceUsageError();
  const runs = await storedOwnerRows(db,
    "select id, space_id, source_id, type, status, lease_token, run_json from runs where id = ? limit 2",
    [input.runId]);
  if (runs.length !== 1) throw new StoredServiceUsageError();
  const row = runs[0]!, run = storedOwnerRecord(row.run_json);
  if (row.id !== input.runId || row.space_id !== input.workspaceId ||
    row.source_id !== input.sourceId || row.type !== "source_sync" ||
    row.status !== "succeeded" || row.lease_token !== null ||
    run.id !== input.runId || run.workspaceId !== input.workspaceId ||
    run.sourceId !== input.sourceId || run.kind !== "source_sync" ||
    run.status !== "succeeded" || run.archiveRef !== input.archiveRef ||
    run.snapshotId !== input.canonicalSnapshotId ||
    run.requestedSnapshotId !== allocated || typeof run.finishedAt !== "string") {
    throw new StoredServiceUsageError();
  }
  const snapshots = await storedOwnerRows(db,
    "select id, source_id, record_json from source_snapshots where id = ? limit 2",
    [input.canonicalSnapshotId]);
  if (snapshots.length !== 1) throw new StoredServiceUsageError();
  const snapshotRow = snapshots[0]!, snapshot = storedOwnerRecord(snapshotRow.record_json);
  if (snapshotRow.id !== input.canonicalSnapshotId ||
    snapshotRow.source_id !== input.sourceId ||
    snapshot.id !== input.canonicalSnapshotId ||
    snapshot.workspaceId !== input.workspaceId ||
    snapshot.sourceId !== input.sourceId ||
    snapshot.archiveRef === input.archiveRef) throw new StoredServiceUsageError();
  const references = await storedOwnerRows(db,
    "select id from source_snapshots where source_id = ? and (case when json_valid(record_json) = 1 then json_extract(record_json, '$.archiveRef') else null end) = ? limit 1",
    [input.sourceId, input.archiveRef]);
  if (references.length !== 0) throw new StoredServiceUsageError();
  const foreignReferences = await storedOwnerRows(db,
    "select id from source_snapshots where (source_id is not ? or (case when json_valid(record_json) = 1 then json_extract(record_json, '$.sourceId') else null end) is not ?) and (case when json_valid(record_json) = 1 then json_extract(record_json, '$.archiveRef') else null end) = ? limit 1",
    [input.sourceId, input.sourceId, input.archiveRef]);
  if (foreignReferences.length !== 0) throw new StoredServiceUsageError();
}

async function assertRunnerAllocation(db: D1Database, row: RecordValue, run: RecordValue, input: { readonly bucketRole: string; readonly scope?: StoredRunnerScope; readonly restoreStageRef?: string }, key: string, dispatch: boolean): Promise<void> {
  const planKinds = ["plan", "destroy_plan", "drift_check"];
  const applyKinds = ["apply", "destroy_apply"];
  let plan = run;
  if (applyKinds.includes(String(row.type))) {
    if (typeof run.planRunId !== "string") throw new StoredServiceUsageError();
    const plans = await storedOwnerRows(db, "select id, space_id, installation_id, status, run_json from runs where id = ? limit 2", [run.planRunId]);
    if (plans.length !== 1) throw new StoredServiceUsageError();
    const planRow = plans[0]!;
    plan = storedOwnerRecord(planRow.run_json);
    const expected = nested(run.expected);
    if (plan.id !== run.planRunId || plan.workspaceId !== run.workspaceId || plan.capsuleId !== run.capsuleId || planRow.space_id !== run.workspaceId || planRow.installation_id !== run.capsuleId || expected.planRunId !== plan.id || expected.currentStateVersionId !== plan.capsuleCurrentStateVersionId || expected.capsuleExecutionAuthorityEpoch !== plan.capsuleExecutionAuthorityEpoch) throw new StoredServiceUsageError();
  } else if (!planKinds.includes(String(row.type)) && row.type !== "restore") throw new StoredServiceUsageError();
  const context = row.type === "restore" ? { workspaceId: run.workspaceId, capsuleId: run.capsuleId, environment: run.environment } : nested(plan.capsuleContext);
  if (context.workspaceId !== run.workspaceId || context.capsuleId !== run.capsuleId || row.installation_id !== run.capsuleId || typeof context.capsuleId !== "string" || !SEGMENT.test(context.capsuleId) || typeof context.environment !== "string" || !SEGMENT.test(context.environment)) throw new StoredServiceUsageError();
  const capsules = await storedOwnerRows(db, `select id, space_id, environment, current_state_generation, current_state_version_id, execution_authority_epoch, record_json
    from capsules where id = ? limit 2`, [context.capsuleId]);
  if (capsules.length !== 1) throw new StoredServiceUsageError();
  const capsuleRow = capsules[0]!, capsule = storedOwnerRecord(capsuleRow.record_json);
  if (capsule.id !== context.capsuleId || capsule.workspaceId !== run.workspaceId || capsule.environment !== context.environment || capsuleRow.space_id !== run.workspaceId || capsuleRow.environment !== context.environment || !Number.isSafeInteger(capsuleRow.current_state_generation) || (capsuleRow.current_state_generation as number) < 0) throw new StoredServiceUsageError();
  if (row.type !== "restore" && (plan.capsuleCurrentStateVersionId !== capsuleRow.current_state_version_id || plan.capsuleExecutionAuthorityEpoch !== capsuleRow.execution_authority_epoch)) throw new StoredServiceUsageError();
  const root = await storedCapsuleArtifactRoot(db, run.workspaceId as string, context.capsuleId, context.environment);
  const scope = input.scope;
  if (scope && (scope.subjectKind !== "capsule" || scope.workspaceId !== run.workspaceId || scope.subjectId !== context.capsuleId || scope.environment !== context.environment)) throw new StoredServiceUsageError();
  const runPrefix = `${root}/runs/${run.id}/`;
  if (input.bucketRole === "artifacts") {
    const allowed = planKinds.includes(String(row.type)) ? ["plan.bin.enc", "provider-lockfile.hcl.enc", "plan.json.zst.enc"] : applyKinds.includes(String(row.type)) ? ["outputs.raw.json.enc"] : [];
    if (!allowed.some(name => key === runPrefix + name)) throw new StoredServiceUsageError();
    return;
  }
  if (!scope) throw new StoredServiceUsageError();
  if (planKinds.includes(String(row.type))) {
    const stateRef = `${root}/environments/${context.environment}/state-versions/${String(capsuleRow.current_state_generation).padStart(8, "0")}.tfstate.enc`;
    if (dispatch || scope.generation !== capsuleRow.current_state_generation || scope.stateRef !== stateRef || key !== stateRef) throw new StoredServiceUsageError();
    return;
  }
  if (!applyKinds.includes(String(row.type)) && row.type !== "restore") throw new StoredServiceUsageError();
  let generation = (capsuleRow.current_state_generation as number) + 1;
  if (row.type === "restore") {
    const latest = await storedOwnerRows(db, "select max(generation) as generation from state_versions where installation_id = ? and environment = ?", [context.capsuleId, context.environment]);
    const maximum = latest[0]?.generation;
    if (maximum !== null && (!Number.isSafeInteger(maximum) || (maximum as number) < 0)) throw new StoredServiceUsageError();
    generation = Math.max(generation, ((maximum as number | null) ?? 0) + 1);
  }
  const prefix = `${root}/environments/${context.environment}/state-versions/`;
  const stateRef = `${prefix}${String(generation).padStart(8, "0")}.tfstate.enc`;
  if (scope.generation !== generation || scope.stateRef !== stateRef) throw new StoredServiceUsageError();
  if (row.type === "restore") {
    if (!input.restoreStageRef || key !== input.restoreStageRef || !key.startsWith(`${prefix}restore-operations/`) || !/\/restore-operations\/[0-9]{8,16}-[0-9a-f]{24}\.tfstate\.enc$/u.test(key)) throw new StoredServiceUsageError();
  } else if (![stateRef, `${stateRef}.execution-evidence.json`, `${prefix}current.json`].includes(key)) throw new StoredServiceUsageError();
}
function nested(value: unknown): RecordValue { return value && typeof value === "object" && !Array.isArray(value) ? value as RecordValue : {}; }
function allocationIdentity(run: RecordValue): string { return JSON.stringify([run.id, run.workspaceId, run.capsuleId, run.sourceId, run.archiveRef, run.planRunId, run.capsuleContext, run.capsuleCurrentStateVersionId, run.capsuleExecutionAuthorityEpoch, run.expected]); }
