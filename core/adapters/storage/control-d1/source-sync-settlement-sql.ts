import { and, eq, sql } from "drizzle-orm";
import type { DrizzleD1Database } from "drizzle-orm/d1";
import type { ActivityEvent } from "takosumi-contract/activity";
import type { Capsule } from "takosumi-contract/capsules";
import type { SourceSnapshot, SourceSyncRun } from "takosumi-contract/sources";
import {
  publicStoredRun,
  type CommitSourceSyncSuccessInput,
} from "../../../domains/deploy-control/store.ts";
import {
  MAX_SOURCE_RECONCILIATION_CAPSULES,
  SOURCE_SYNC_SETTLEMENT_READ_PATHS,
  SourceSyncSettlementConflictError,
  type SourceSyncSettlementObservation,
  type SourceSyncSettlementReadKind,
} from "../../../domains/deploy-control/source_sync_settlement.ts";
import type { StoredSource } from "../../../domains/sources/stored_source.ts";
import type { D1Database, D1PreparedStatement } from "../d1.ts";
import * as schema from "../drizzle/schema/d1.ts";
import { D1_MAX_BOUND_TEXT_BYTES } from "./query-limits.ts";

interface D1SourceSyncSettlementChange {
  readonly id: string;
  readonly before: Capsule;
  readonly capsule: Capsule;
  readonly activity: ActivityEvent;
}

interface D1SourceSyncSettlementEnvelope {
  readonly serialized: string;
  readonly changes: readonly D1SourceSyncSettlementChange[];
}

export interface D1SourceSyncSettlementRunRow {
  readonly id: string;
  readonly workspaceId: string;
  readonly sourceId: string | null;
  readonly type: string;
  readonly status: string;
  readonly leaseToken: string | null;
  readonly runJson: unknown;
}

export async function d1ReadSourceSyncSettlementRunRow(
  orm: DrizzleD1Database<typeof schema>,
  runId: string,
): Promise<D1SourceSyncSettlementRunRow | undefined> {
  return await orm
    .select({
      id: schema.runs.id,
      workspaceId: schema.runs.workspaceId,
      sourceId: schema.runs.sourceId,
      type: schema.runs.type,
      status: schema.runs.status,
      leaseToken: schema.runs.leaseToken,
      // Bypass the jsonText decoder so malformed durable JSON becomes a
      // decoded-identity loss rather than throwing before we can classify the
      // commit as won:false.
      runJson: sql<string>`CAST(${schema.runs.runJson} AS TEXT)`,
    })
    .from(schema.runs)
    .where(eq(schema.runs.id, runId))
    .get();
}

/**
 * A destroyed row leaves the settlement census only when its searchable owner,
 * id, and status agree with one valid JSON object. Any torn/corrupt tombstone
 * remains visible so the atomic guard can reject it.
 */
export function d1SourceSyncSettlementCoherentDestroyedCapsuleSql(
  alias: string,
): string {
  const record = `${alias}.record_json`;
  return `(CASE
    WHEN COALESCE(json_valid(${record}), 0) <> 1 THEN 0
    WHEN json_type(${record}, '$') IS NOT 'object' THEN 0
    WHEN ${alias}.status IS 'destroyed'
      AND json_extract(${record}, '$.id') IS ${alias}.id
      AND json_extract(${record}, '$.workspaceId') IS ${alias}.space_id
      AND json_extract(${record}, '$.status') IS ${alias}.status
      THEN 1
    ELSE 0
  END = 1)`;
}

const D1_SOURCE_SYNC_SETTLEMENT_BIND_MARKER =
  "__takosumi_source_sync_settlement_bound_json__";

/** Compile one Drizzle builder into the same native D1 batch as raw guards. */
export function d1PreparedStatementFromDrizzle(
  db: D1Database,
  statement: {
    toSQL(): { readonly sql: string; readonly params: readonly unknown[] };
  },
): D1PreparedStatement {
  const query = statement.toSQL();
  const prepared = db.prepare(query.sql);
  return query.params.length === 0
    ? prepared
    : prepared.bind(...query.params);
}

/** Bind the envelope without interpolating its JSON into raw SQL text. */
function d1SourceSyncSettlementPreparedStatement(
  db: D1Database,
  statement: string,
  serialized: string,
): D1PreparedStatement {
  const pieces = statement.split(D1_SOURCE_SYNC_SETTLEMENT_BIND_MARKER);
  if (pieces.length !== 2) {
    throw new TypeError("SourceSync settlement SQL must contain one bind marker");
  }
  return db.prepare(`${pieces[0]!}?${pieces[1]!}`).bind(serialized);
}

/**
 * Serialize the complete settlement observation once. D1 receives this as one
 * JSON-table parameter rather than one bound parameter (or statement) per
 * Capsule/read. A source-sync success is refused before the batch when the
 * single value would exceed D1's documented string/row capacity.
 */
export function d1SourceSyncSettlementEnvelope(
  input: CommitSourceSyncSuccessInput,
  snapshot: SourceSnapshot,
  observation: SourceSyncSettlementObservation,
  latestLaneSnapshot: SourceSnapshot | undefined,
  latestLaneRecordJson: string | undefined,
): D1SourceSyncSettlementEnvelope {
  if (
    observation.capsules.length > MAX_SOURCE_RECONCILIATION_CAPSULES ||
    new Set(observation.capsules.map((capsule) => capsule.id)).size !==
      observation.capsules.length
  ) {
    throw new SourceSyncSettlementConflictError();
  }
  const observedById = new Map(
    observation.capsules.map((capsule) => [capsule.id, capsule]),
  );
  const changes = observation.changes.map(({ capsule, activity }) => {
    const before = observedById.get(capsule.id);
    if (!before) throw new SourceSyncSettlementConflictError();
    return {
      id: capsule.id,
      before,
      capsule,
      activity,
    };
  });
  const serialized = JSON.stringify({
    workspaceId: input.terminalRun.workspaceId,
    terminalRun: publicStoredRun(input.terminalRun),
    leaseToken: input.leaseToken,
    snapshot,
    snapshotLane: {
      workspaceId: snapshot.workspaceId,
      sourceId: snapshot.sourceId,
      url: snapshot.url,
      ref: snapshot.ref,
      path: snapshot.path,
      latestId: latestLaneSnapshot?.id ?? null,
      latestFetchedAt: latestLaneSnapshot?.fetchedAt ?? null,
      latestRecordJson: latestLaneRecordJson ?? null,
    },
    capsules: observation.capsules.map((capsule) => ({
      id: capsule.id,
      capsule,
    })),
    reads: observation.reads,
    changes,
  });
  if (
    new TextEncoder().encode(serialized).byteLength >
    D1_MAX_BOUND_TEXT_BYTES
  ) {
    throw new SourceSyncSettlementConflictError();
  }
  return { serialized, changes };
}

function d1SqlStringLiteral(value: string): string {
  return `'${value.replaceAll("'", "''")}'`;
}

function d1SourceSyncSettlementReadValuePath(path: string): string {
  return d1SqlStringLiteral(`$."${path}"`);
}

/**
 * Decode the physical JSON text the same way as the D1 getters. Ordinary Run
 * families accept the normal object representation only. SourceSync alone may
 * unwrap its historical extra JSON-string layers.
 */
function d1SourceSyncSettlementRunJson(
  alias: string,
  allowHistoricalSourceSyncEncoding = false,
): string {
  const json = `${alias}.run_json`;
  if (!allowHistoricalSourceSyncEncoding) {
    return `CASE
      WHEN COALESCE(json_valid(${json}), 0) <> 1 THEN NULL
      WHEN json_type(${json}, '$') = 'object' THEN ${json}
      ELSE NULL
    END`;
  }
  const once = `json_extract(${json}, '$')`;
  const twice = `json_extract(${once}, '$')`;
  return `CASE
    WHEN COALESCE(json_valid(${json}), 0) = 1 THEN CASE
      WHEN json_type(${json}, '$') = 'object' THEN ${json}
      WHEN json_type(${json}, '$') = 'text'
        AND COALESCE(json_valid(${once}), 0) = 1
        THEN CASE
          WHEN json_type(${once}, '$') = 'object' THEN ${once}
          WHEN json_type(${once}, '$') = 'text'
            THEN CASE
              WHEN COALESCE(json_valid(${twice}), 0) <> 1 THEN NULL
              WHEN json_type(${twice}, '$') = 'object' THEN ${twice}
              ELSE NULL
            END
          ELSE NULL
        END
      ELSE NULL
    END
    ELSE NULL
  END`;
}

function d1SourceSyncSettlementRunReadJson(
  normalizedJson: string,
  kindExpression: string,
): string {
  return `(CASE
    WHEN ${kindExpression} IN ('apply', 'plan')
      AND json_extract(${normalizedJson}, '$.status') = 'blocked'
      THEN json_set(${normalizedJson}, '$.status', 'failed')
    ELSE ${normalizedJson}
  END)`;
}

function d1SourceSyncSettlementReadProjectionMatches(
  kind: SourceSyncSettlementReadKind,
  actualJson: string,
  expectedJson: string,
): string {
  const paths = SOURCE_SYNC_SETTLEMENT_READ_PATHS[kind];
  const matches = paths.map((path) => {
    if (path === "$") {
      const expected = `json_extract(${expectedJson}, '$."$"')`;
      return `(CASE
        WHEN COALESCE(json_valid(${actualJson}), 0) = 1
          AND COALESCE(json_valid(${expected}), 0) = 1
          THEN json(${actualJson}) = json(${expected})
        ELSE 0
      END)`;
    }
    const actualPath = d1SqlStringLiteral(path);
    const expectedPath = d1SourceSyncSettlementReadValuePath(path);
    return `(json_type(${actualJson}, ${actualPath}) IS
        json_type(${expectedJson}, ${expectedPath})
      AND (
        json_type(${expectedJson}, ${expectedPath}) IS NULL
        OR json_extract(${actualJson}, ${actualPath}) IS
          json_extract(${expectedJson}, ${expectedPath})
      ))`;
  });
  return `(CASE
    WHEN COALESCE(json_valid(${actualJson}), 0) = 1
      AND COALESCE(json_valid(${expectedJson}), 0) = 1
      THEN CASE WHEN ${matches.join(" AND ")} THEN 1 ELSE 0 END
    ELSE 0
  END = 1)`;
}

function d1SourceSyncSettlementCapsuleMatches(
  actualAlias: string,
  expectedJson: string,
): string {
  const actual = `${actualAlias}`;
  const expected = (path: string) =>
    `json_extract(${expectedJson}, ${d1SqlStringLiteral(path)})`;
  return `(
    CASE WHEN json_valid(${actual}.record_json) = 1
      AND json_valid(${expected("$")}) = 1
      THEN json(${actual}.record_json) = json(${expected("$")})
      ELSE 0 END
    AND ${actual}.id IS ${expected("$.id")}
    AND ${actual}.space_id IS ${expected("$.workspaceId")}
    AND ${actual}.project_id IS ${expected("$.projectId")}
    AND ${actual}.name IS ${expected("$.name")}
    AND ${actual}.slug IS ${expected("$.slug")}
    AND ${actual}.source_id IS ${expected("$.sourceId")}
    AND ${actual}.install_config_id IS ${expected("$.installConfigId")}
    AND ${actual}.environment IS ${expected("$.environment")}
    AND ${actual}.current_state_version_id IS
      ${expected("$.currentStateVersionId")}
    AND ${actual}.current_state_generation IS
      ${expected("$.currentStateGeneration")}
    AND ${actual}.current_output_snapshot_id IS
      ${expected("$.currentOutputId")}
    AND ${actual}.status IS ${expected("$.status")}
    AND ${actual}.created_at IS ${expected("$.createdAt")}
    AND ${actual}.updated_at IS ${expected("$.updatedAt")}
  )`;
}

function d1SourceSyncSettlementSourceMatches(
  actualAlias: string,
  expectedJson: string,
): string {
  const expected = `json_extract(${expectedJson}, '$."$"')`;
  return `(
    CASE WHEN json_valid(${actualAlias}.record_json) = 1
      AND json_valid(${expected}) = 1
      THEN json_remove(${actualAlias}.record_json, '$.lastAutoSyncAttemptAt') = json(${expected})
      ELSE 0 END
    AND ${actualAlias}.id IS json_extract(${expected}, '$.id')
    AND ${actualAlias}.space_id IS json_extract(${expected}, '$.workspaceId')
    AND ${actualAlias}.status IS json_extract(${expected}, '$.status')
    AND ${actualAlias}.created_at IS json_extract(${expected}, '$.createdAt')
    AND ${actualAlias}.updated_at IS json_extract(${expected}, '$.updatedAt')
  )`;
}

function d1SourceSyncSettlementStateJson(actualAlias: string): string {
  return `json_object(
    'id', ${actualAlias}.id,
    'workspaceId', ${actualAlias}.space_id,
    'capsuleId', ${actualAlias}.installation_id,
    'environment', ${actualAlias}.environment,
    'generation', ${actualAlias}.generation,
    'stateRef', ${actualAlias}.object_key,
    'digest', ${actualAlias}.digest,
    'createdByRunId', ${actualAlias}.created_by_run_id,
    'createdAt', ${actualAlias}.created_at
  )`;
}

function d1SourceSyncSettlementRunClassifier(
  kind: SourceSyncSettlementReadKind,
  alias: string,
  normalizedJson: string,
): string {
  switch (kind) {
    case "apply":
      return `(
        ${alias}.type IN ('apply', 'destroy_apply')
        AND json_type(${normalizedJson}, '$.planRunId') IS NOT NULL
        AND json_type(${normalizedJson}, '$.expected') IS NOT NULL
      )`;
    case "plan":
      return `(
        ${alias}.type IN ('plan', 'destroy_plan', 'drift_check')
        AND json_type(${normalizedJson}, '$.sourceDigest') IS NOT NULL
        AND json_type(${normalizedJson}, '$.variablesDigest') IS NOT NULL
      )`;
    case "restore":
      return `(
        ${alias}.type IN ('backup', 'restore')
        AND ${normalizedJson} IS NOT NULL
        AND json_type(${normalizedJson}, '$') = 'object'
      )`;
    case "recovery":
      return `(
        ${alias}.type = 'state_recovery'
        AND ${normalizedJson} IS NOT NULL
        AND json_type(${normalizedJson}, '$') = 'object'
      )`;
    default:
      return "0";
  }
}

/**
 * Compare the complete observed census/read-set and the existing Activity
 * identities before any terminal or projection statement in the D1 batch.
 * A failed predicate selects a deliberately invalid Run row, forcing D1 to
 * abort the entire batch. The same JSON envelope is then reused by bulk stale
 * and Activity writes, keeping the 100-parameter limit independent of census
 * size.
 */
function d1SourceSyncSettlementGuardSql(): string {
  const reads = (kind: SourceSyncSettlementReadKind) => {
    const alias = "r";
    const normalized = `${alias}.normalized_json`;
    const projected = d1SourceSyncSettlementRunReadJson(
      normalized,
      "o.kind",
    );
    const classifier = d1SourceSyncSettlementRunClassifier(
      kind,
      alias,
      normalized,
    );
    const projection = d1SourceSyncSettlementReadProjectionMatches(
      kind,
      projected,
      "o.read_value",
    );
    if (kind === "source") {
      return `EXISTS (
        SELECT 1 FROM sources r
        WHERE r.id = o.id
          AND ${d1SourceSyncSettlementSourceMatches("r", "o.read_value")}
      )`;
    }
    if (kind === "snapshot") {
      return `EXISTS (
        SELECT 1 FROM source_snapshots r
        WHERE r.id = o.id
          AND CASE WHEN json_valid(r.record_json) = 1
            THEN ${d1SourceSyncSettlementReadProjectionMatches(
              kind,
              "r.record_json",
              "o.read_value",
            )}
            ELSE 0 END
          AND r.source_id IS json_extract(o.read_value, '$."$.sourceId"')
      )`;
    }
    if (kind === "state") {
      const state = d1SourceSyncSettlementStateJson("r");
      return `EXISTS (
        SELECT 1 FROM state_versions r
        WHERE r.id = o.id
          AND ${d1SourceSyncSettlementReadProjectionMatches(
            kind,
            state,
            "o.read_value",
          )}
      )`;
    }
    return `EXISTS (
      SELECT 1 FROM normalized_runs r
      WHERE r.id = o.id
        AND ${classifier}
        AND ${projection}
    )`;
  };
  const present = (kind: SourceSyncSettlementReadKind) => {
    if (kind === "source") return "EXISTS (SELECT 1 FROM sources r WHERE r.id = o.id)";
    if (kind === "snapshot") return "EXISTS (SELECT 1 FROM source_snapshots r WHERE r.id = o.id)";
    if (kind === "state") return "EXISTS (SELECT 1 FROM state_versions r WHERE r.id = o.id)";
    const alias = "r";
    const normalized = `${alias}.normalized_json`;
    return `EXISTS (
      SELECT 1 FROM normalized_runs r
      WHERE r.id = o.id
        AND ${d1SourceSyncSettlementRunClassifier(kind, alias, normalized)}
    )`;
  };
  const readMismatch = `(
    (SELECT count(*) FROM observed_reads)
      <> (SELECT count(*) FROM (
        SELECT kind, id FROM observed_reads GROUP BY kind, id
      ))
    OR EXISTS (
      SELECT 1 FROM observed_reads o
      WHERE typeof(o.kind) <> 'text'
        OR typeof(o.id) <> 'text'
        OR (o.read_value IS NULL AND (
      CASE o.kind
        WHEN 'source' THEN ${present("source")}
        WHEN 'snapshot' THEN ${present("snapshot")}
        WHEN 'state' THEN ${present("state")}
        WHEN 'apply' THEN ${present("apply")}
        WHEN 'plan' THEN ${present("plan")}
        WHEN 'restore' THEN ${present("restore")}
        WHEN 'recovery' THEN ${present("recovery")}
        ELSE 1
      END
    ))
      OR (o.read_value IS NOT NULL AND (
      CASE o.kind
        WHEN 'source' THEN NOT ${reads("source")}
        WHEN 'snapshot' THEN NOT ${reads("snapshot")}
        WHEN 'state' THEN NOT ${reads("state")}
        WHEN 'apply' THEN NOT ${reads("apply")}
        WHEN 'plan' THEN NOT ${reads("plan")}
        WHEN 'restore' THEN NOT ${reads("restore")}
        WHEN 'recovery' THEN NOT ${reads("recovery")}
        ELSE 1
      END
    ))
    )
  )`;
  const coherentDestroyed =
    d1SourceSyncSettlementCoherentDestroyedCapsuleSql("c");
  const censusMismatch = `(
    (SELECT count(*) FROM capsules c
      WHERE c.space_id = json_extract(e.payload, '$.workspaceId')
        AND (c.id = (SELECT json_extract(s.record_json, '$.ownerCapsuleId') FROM sources s WHERE s.id = json_extract(e.payload, '$.terminalRun.sourceId'))
          OR ((SELECT json_extract(s.record_json, '$.ownerCapsuleId') FROM sources s WHERE s.id = json_extract(e.payload, '$.terminalRun.sourceId')) IS NULL
            AND (c.source_id = json_extract(e.payload, '$.terminalRun.sourceId')
              OR json_extract(c.record_json, '$.sourceId') = json_extract(e.payload, '$.terminalRun.sourceId'))))
        AND NOT ${coherentDestroyed})
      <> (SELECT count(*) FROM observed_capsules)
    OR (SELECT count(*) FROM observed_capsules)
      <> (SELECT count(DISTINCT id) FROM observed_capsules)
    OR EXISTS (
      SELECT 1 FROM observed_capsules o
      WHERE typeof(o.id) <> 'text'
        OR json_extract(o.capsule_json, '$.id') IS NOT o.id
        OR json_extract(o.capsule_json, '$.workspaceId') IS NOT
          json_extract(e.payload, '$.workspaceId')
        OR NOT (o.id IS (SELECT json_extract(s.record_json, '$.ownerCapsuleId') FROM sources s WHERE s.id = json_extract(e.payload, '$.terminalRun.sourceId'))
          OR ((SELECT json_extract(s.record_json, '$.ownerCapsuleId') FROM sources s WHERE s.id = json_extract(e.payload, '$.terminalRun.sourceId')) IS NULL
            AND json_extract(o.capsule_json, '$.sourceId') IS json_extract(e.payload, '$.terminalRun.sourceId')))
        OR json_extract(o.capsule_json, '$.status') IS 'destroyed'
        OR NOT EXISTS (
        SELECT 1 FROM capsules c
        WHERE c.id = o.id
          AND c.space_id = json_extract(e.payload, '$.workspaceId')
          AND NOT ${coherentDestroyed}
          AND ${d1SourceSyncSettlementCapsuleMatches("c", "o.capsule_json")}
      )
    )
  )`;
  const changesMismatch = `(
    (SELECT count(*) FROM observed_changes)
      <> (SELECT count(DISTINCT id) FROM observed_changes)
    OR (SELECT count(*) FROM observed_changes)
      <> (SELECT count(DISTINCT json_extract(activity_json, '$.id'))
          FROM observed_changes)
    OR EXISTS (
      SELECT 1 FROM observed_changes ch
      WHERE COALESCE(json_valid(ch.before_json), 0) <> 1
        OR COALESCE(json_valid(ch.capsule_json), 0) <> 1
        OR COALESCE(json_valid(ch.activity_json), 0) <> 1
        OR typeof(ch.id) <> 'text'
        OR typeof(json_extract(ch.activity_json, '$.id')) <> 'text'
        OR json_extract(ch.capsule_json, '$.id') IS NOT ch.id
        OR json_extract(ch.capsule_json, '$.workspaceId') IS NOT
          json_extract(e.payload, '$.workspaceId')
        OR json_extract(ch.capsule_json, '$.status') IS NOT 'stale'
        OR json_extract(ch.activity_json, '$.action') IS NOT 'capsule.stale'
        OR json_extract(ch.activity_json, '$.targetType') IS NOT 'capsule'
        OR json_extract(ch.activity_json, '$.targetId') IS NOT ch.id
        OR json_extract(ch.activity_json, '$.workspaceId') IS NOT
          json_extract(e.payload, '$.workspaceId')
        OR NOT EXISTS (
          SELECT 1 FROM observed_capsules o
          WHERE o.id = ch.id
            AND CASE
              WHEN COALESCE(json_valid(o.capsule_json), 0) = 1
                AND COALESCE(json_valid(ch.before_json), 0) = 1
                THEN json(o.capsule_json) = json(ch.before_json)
              ELSE 0
            END
        )
        OR NOT EXISTS (
          SELECT 1 FROM capsules c
          WHERE c.id = ch.id
            AND c.space_id = json_extract(e.payload, '$.workspaceId')
            AND ${d1SourceSyncSettlementCapsuleMatches("c", "ch.before_json")}
        )
      )
    OR EXISTS (
      SELECT 1 FROM audit_events a
      JOIN observed_changes ch
        ON a.id = json_extract(ch.activity_json, '$.id')
      WHERE COALESCE(json_valid(a.record_json), 0) <> 1
        OR a.space_id IS NOT json_extract(ch.activity_json, '$.workspaceId')
        OR a.actor_id IS NOT json_extract(ch.activity_json, '$.actorId')
        OR a.action IS NOT json_extract(ch.activity_json, '$.action')
        OR a.target_type IS NOT json_extract(ch.activity_json, '$.targetType')
        OR a.target_id IS NOT json_extract(ch.activity_json, '$.targetId')
        OR a.run_id IS NOT json_extract(ch.activity_json, '$.runId')
        OR a.created_at IS NOT json_extract(ch.activity_json, '$.createdAt')
        OR CASE
          WHEN COALESCE(json_valid(a.record_json), 0) = 1
            AND COALESCE(json_valid(ch.activity_json), 0) = 1
            THEN json(a.record_json) IS NOT json(ch.activity_json)
          ELSE 1
        END
    )
  )`;
  const candidateRun = `EXISTS (
    SELECT 1 FROM source_sync_runs r
    WHERE r.id = json_extract(e.payload, '$.terminalRun.id')
      AND r.type = 'source_sync'
      AND r.status = 'running'
      AND r.lease_token IS json_extract(e.payload, '$.leaseToken')
      AND r.space_id IS json_extract(e.payload, '$.terminalRun.workspaceId')
      AND r.source_id IS json_extract(e.payload, '$.terminalRun.sourceId')
      AND COALESCE(json_valid(r.normalized_json), 0) = 1
      AND json_type(r.normalized_json, '$') = 'object'
      AND json_extract(r.normalized_json, '$.status') IS 'running'
      AND json_extract(r.normalized_json, '$.kind') IS 'source_sync'
      AND json_extract(r.normalized_json, '$.id') IS
        json_extract(e.payload, '$.terminalRun.id')
      AND json_extract(r.normalized_json, '$.workspaceId') IS
        json_extract(e.payload, '$.terminalRun.workspaceId')
      AND json_extract(r.normalized_json, '$.sourceId') IS
        json_extract(e.payload, '$.terminalRun.sourceId')
      AND json_extract(r.normalized_json, '$.url') IS
        json_extract(e.payload, '$.terminalRun.url')
      AND json_extract(r.normalized_json, '$.ref') IS
        json_extract(e.payload, '$.terminalRun.ref')
      AND json_extract(r.normalized_json, '$.path') IS
        json_extract(e.payload, '$.terminalRun.path')
      AND json_extract(r.normalized_json, '$.archiveRef') IS
        json_extract(e.payload, '$.terminalRun.archiveRef')
      AND (
        json_type(r.normalized_json, '$.snapshotId') IS NULL
        OR (
          json_type(r.normalized_json, '$.snapshotId') = 'text'
          AND json_extract(r.normalized_json, '$.snapshotId') IS
            coalesce(
              json_extract(e.payload, '$.terminalRun.requestedSnapshotId'),
              json_extract(e.payload, '$.terminalRun.snapshotId')
            )
        )
      )
      AND coalesce(json_extract(r.normalized_json, '$.intent'), 'observe') IS
        coalesce(json_extract(e.payload, '$.terminalRun.intent'), 'observe')
  )`;
  const laneMismatch = `(
    CASE
      WHEN json_type(e.payload, '$.snapshotLane.latestId') IS NULL
        OR json_type(e.payload, '$.snapshotLane.latestId') = 'null'
      THEN EXISTS (
        SELECT 1 FROM source_snapshots s
        WHERE s.source_id IS json_extract(e.payload, '$.snapshotLane.sourceId')
          AND json_extract(s.record_json, '$.workspaceId') IS json_extract(e.payload, '$.snapshotLane.workspaceId')
          AND json_extract(s.record_json, '$.url') IS json_extract(e.payload, '$.snapshotLane.url')
          AND json_extract(s.record_json, '$.ref') IS json_extract(e.payload, '$.snapshotLane.ref')
          AND json_extract(s.record_json, '$.path') IS json_extract(e.payload, '$.snapshotLane.path')
      )
      ELSE NOT EXISTS (
        SELECT 1 FROM source_snapshots s
        WHERE s.id IS json_extract(e.payload, '$.snapshotLane.latestId')
          AND s.source_id IS json_extract(e.payload, '$.snapshotLane.sourceId')
          AND s.fetched_at IS json_extract(e.payload, '$.snapshotLane.latestFetchedAt')
          AND s.record_json IS json_extract(e.payload, '$.snapshotLane.latestRecordJson')
          AND json_extract(s.record_json, '$.workspaceId') IS json_extract(e.payload, '$.snapshotLane.workspaceId')
          AND json_extract(s.record_json, '$.url') IS json_extract(e.payload, '$.snapshotLane.url')
          AND json_extract(s.record_json, '$.ref') IS json_extract(e.payload, '$.snapshotLane.ref')
          AND json_extract(s.record_json, '$.path') IS json_extract(e.payload, '$.snapshotLane.path')
      ) OR EXISTS (
        SELECT 1 FROM source_snapshots s
        WHERE s.source_id IS json_extract(e.payload, '$.snapshotLane.sourceId')
          AND json_extract(s.record_json, '$.workspaceId') IS json_extract(e.payload, '$.snapshotLane.workspaceId')
          AND json_extract(s.record_json, '$.url') IS json_extract(e.payload, '$.snapshotLane.url')
          AND json_extract(s.record_json, '$.ref') IS json_extract(e.payload, '$.snapshotLane.ref')
          AND json_extract(s.record_json, '$.path') IS json_extract(e.payload, '$.snapshotLane.path')
          AND (s.fetched_at > json_extract(e.payload, '$.snapshotLane.latestFetchedAt')
            OR (s.fetched_at = json_extract(e.payload, '$.snapshotLane.latestFetchedAt')
              AND s.id > json_extract(e.payload, '$.snapshotLane.latestId')))
      )
    END
  )`;
  return `
WITH
  envelope AS (SELECT ${D1_SOURCE_SYNC_SETTLEMENT_BIND_MARKER} AS payload),
  e AS (SELECT payload FROM envelope),
  observed_capsules AS (
    SELECT
      json_extract(item.value, '$.id') AS id,
      json_extract(item.value, '$.capsule') AS capsule_json
    FROM e, json_each(e.payload, '$.capsules') AS item
  ),
  observed_reads AS (
    SELECT
      json_extract(item.value, '$.kind') AS kind,
      json_extract(item.value, '$.id') AS id,
      json_extract(item.value, '$.value') AS read_value
    FROM e, json_each(e.payload, '$.reads') AS item
  ),
  observed_changes AS (
    SELECT
      json_extract(item.value, '$.id') AS id,
      json_extract(item.value, '$.before') AS before_json,
      json_extract(item.value, '$.capsule') AS capsule_json,
      json_extract(item.value, '$.activity') AS activity_json
    FROM e, json_each(e.payload, '$.changes') AS item
  ),
  normalized_runs AS MATERIALIZED (
    SELECT
      r.*,
      ${d1SourceSyncSettlementRunJson("r")} AS normalized_json
    FROM runs r
    WHERE EXISTS (
      SELECT 1 FROM observed_reads o
      WHERE o.id = r.id
        AND (
          (o.kind = 'apply' AND r.type IN ('apply', 'destroy_apply'))
          OR (o.kind = 'plan'
            AND r.type IN ('plan', 'destroy_plan', 'drift_check'))
          OR (o.kind = 'restore' AND r.type IN ('backup', 'restore'))
        )
    )
  ),
  source_sync_runs AS MATERIALIZED (
    SELECT
      r.*,
      ${d1SourceSyncSettlementRunJson("r", true)} AS normalized_json
    FROM runs r, e
    WHERE r.type = 'source_sync'
      AND r.id = json_extract(e.payload, '$.terminalRun.id')
  )
INSERT INTO runs (
  id, run_group_id, space_id, source_id, installation_id, environment,
  type, status, lease_token, heartbeat_at, run_json, created_at
)
SELECT
  json_extract(e.payload, '$.terminalRun.id'), NULL, NULL, NULL, NULL, NULL,
  NULL, NULL, NULL, NULL, NULL, NULL
FROM e
WHERE NOT (
  EXISTS (
    SELECT 1 FROM workspaces w
    WHERE w.id = json_extract(e.payload, '$.workspaceId')
      AND w.management_state IN ('active', 'draining')
  )
  AND ${candidateRun}
  AND NOT ${laneMismatch}
  AND NOT ${censusMismatch}
  AND NOT ${readMismatch}
  AND NOT ${changesMismatch}
  AND json_extract(e.payload, '$.workspaceId') IS
    json_extract(e.payload, '$.terminalRun.workspaceId')
)`;
}

const D1_SOURCE_SYNC_SETTLEMENT_GUARD_SQL =
  d1SourceSyncSettlementGuardSql();

export function d1SourceSyncSettlementGuardStmt(
  db: D1Database,
  serialized: string,
): D1PreparedStatement {
  return d1SourceSyncSettlementPreparedStatement(
    db,
    D1_SOURCE_SYNC_SETTLEMENT_GUARD_SQL,
    serialized,
  );
}

const D1_BULK_SOURCE_SYNC_STALE_CAPSULES_SQL = `
WITH envelope AS (
  SELECT ${D1_SOURCE_SYNC_SETTLEMENT_BIND_MARKER} AS payload
),
observed_changes AS (
  SELECT
    json_extract(item.value, '$.before') AS before_json,
    json_extract(item.value, '$.capsule') AS capsule_json
  FROM envelope, json_each(envelope.payload, '$.changes') AS item
)
UPDATE capsules AS c
SET
  status = json_extract(ch.capsule_json, '$.status'),
  record_json = json(ch.capsule_json),
  updated_at = json_extract(ch.capsule_json, '$.updatedAt')
FROM observed_changes AS ch CROSS JOIN envelope AS e
WHERE c.id = json_extract(ch.capsule_json, '$.id')
  AND c.space_id = json_extract(e.payload, '$.workspaceId')
  AND json(c.record_json) = json(ch.before_json)
  AND c.status IS json_extract(ch.before_json, '$.status')
`;

export function d1BulkSourceSyncStaleCapsulesStmt(
  db: D1Database,
  serialized: string,
): D1PreparedStatement {
  return d1SourceSyncSettlementPreparedStatement(
    db,
    D1_BULK_SOURCE_SYNC_STALE_CAPSULES_SQL,
    serialized,
  );
}

/** Capture app authority from the same rows changed by the guarded settlement batch. */
export function d1StoreSourceSyncAutoUpdateTargets(
  db: D1Database,
  serialized: string,
  physicalAppOwnership: boolean,
): D1PreparedStatement {
  const owner = physicalAppOwnership ? `CASE WHEN c.owner_account_id IS NULL THEN
      json_object('kind', 'legacy')
    ELSE json_object('kind', 'owned', 'ownerAccountId', c.owner_account_id,
      'ownershipEpoch', c.ownership_epoch, 'managementEpoch', c.management_epoch,
      'managementState', c.management_state) END` : "json_object('kind', 'legacy')";
  const activeApp = physicalAppOwnership ? `c.owner_account_id IS NULL OR (
      length(trim(c.owner_account_id)) > 0 AND c.management_state = 'active'
      AND c.ownership_epoch >= 0 AND c.management_epoch >= 0
    )` : "1";
  return d1SourceSyncSettlementPreparedStatement(db, `
WITH envelope AS (SELECT ${D1_SOURCE_SYNC_SETTLEMENT_BIND_MARKER} AS payload)
UPDATE runs AS r
SET run_json = json_set(r.run_json, '$.sourceSyncAutoUpdateTargets', json((
  SELECT json_group_array(json_object(
    'capsuleId', c.id,
    'installConfigId', c.install_config_id,
    'autoUpdateRevision', json_extract(c.record_json, '$.autoUpdateRevision'),
    'currentStateGeneration', c.current_state_generation,
    'currentStateVersionId', c.current_state_version_id,
    'executionAuthorityEpoch', c.execution_authority_epoch,
    'appAuthority', json(${owner})
  ))
  FROM json_each(envelope.payload, '$.changes') AS ch
  JOIN capsules AS c ON c.id = json_extract(ch.value, '$.id')
  WHERE c.space_id = r.space_id AND c.status = 'stale'
    AND json_type(c.record_json, '$.autoUpdate') = 'true'
    AND c.execution_authority_epoch >= 1
    AND (${activeApp})
)))
FROM envelope
WHERE r.id = json_extract(envelope.payload, '$.terminalRun.id')
  AND r.type = 'source_sync' AND r.status = 'succeeded'`, serialized);
}

const D1_BULK_SOURCE_SYNC_ACTIVITY_SQL = `
WITH envelope AS (
  SELECT ${D1_SOURCE_SYNC_SETTLEMENT_BIND_MARKER} AS payload
),
observed_changes AS (
  SELECT json_extract(item.value, '$.activity') AS activity_json
  FROM envelope, json_each(envelope.payload, '$.changes') AS item
)
INSERT INTO audit_events (
  id, space_id, actor_id, action, target_type, target_id,
  run_id, created_at, record_json
)
SELECT
  json_extract(activity_json, '$.id'),
  json_extract(activity_json, '$.workspaceId'),
  json_extract(activity_json, '$.actorId'),
  json_extract(activity_json, '$.action'),
  json_extract(activity_json, '$.targetType'),
  json_extract(activity_json, '$.targetId'),
  json_extract(activity_json, '$.runId'),
  json_extract(activity_json, '$.createdAt'),
  json(activity_json)
FROM observed_changes
WHERE COALESCE(json_valid(activity_json), 0) = 1
ON CONFLICT(id) DO NOTHING
`;

export function d1BulkSourceSyncActivityStmt(
  db: D1Database,
  serialized: string,
): D1PreparedStatement {
  return d1SourceSyncSettlementPreparedStatement(
    db,
    D1_BULK_SOURCE_SYNC_ACTIVITY_SQL,
    serialized,
  );
}

/**
 * Advance a Source's scheduler cursor as part of the same lease-fenced
 * SourceSync success batch. The conditional update never creates a row and
 * only touches the Source whose persisted owner/address exactly matches the
 * terminal Run. `json_set` merges the two cursor fields into the existing
 * record so unrelated configuration/credential metadata cannot be clobbered.
 */
export function d1UpdateSourceSyncCursorStmt(
  orm: DrizzleD1Database<typeof schema>,
  run: SourceSyncRun,
  snapshot: SourceSnapshot,
) {
  const observedAt = run.finishedAt ?? snapshot.fetchedAt;
  return orm
    .update(schema.sources)
    .set({
      recordJson: sql<StoredSource>`json_set(
        ${schema.sources.recordJson},
        '$.lastSeenCommit', ${snapshot.resolvedCommit},
        '$.updatedAt', ${observedAt}
      )`,
      updatedAt: observedAt,
    })
    .where(
      and(
        eq(schema.sources.id, run.sourceId),
        eq(schema.sources.workspaceId, run.workspaceId),
        sql`json_extract(${schema.sources.recordJson}, '$.url') = ${run.url}`,
        sql`json_extract(${schema.sources.recordJson}, '$.defaultRef') = ${run.ref}`,
        sql`json_extract(${schema.sources.recordJson}, '$.defaultPath') = ${run.path}`,
      ),
    );
}
