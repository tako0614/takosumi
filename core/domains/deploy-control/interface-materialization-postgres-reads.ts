import { and, desc, eq } from "drizzle-orm";
import type { PgRemoteDatabase } from "drizzle-orm/pg-proxy";
import * as pgSchema from "../../adapters/storage/drizzle/schema/postgres.ts";
import type { CapsuleInterfaceMaterializationIntent } from "./interface_materialization_intent.ts";

type InterfaceIntentReadDatabase = Pick<PgRemoteDatabase<typeof pgSchema>, "select">;

export function selectPostgresInterfaceMaterializationIntent(
  db: InterfaceIntentReadDatabase,
  id: string,
) {
  return db
    .select()
    .from(pgSchema.capsuleInterfaceMaterializationIntents)
    .where(eq(pgSchema.capsuleInterfaceMaterializationIntents.id, id))
    .limit(1);
}

export function selectPostgresDeadLetteredInterfaceMaterializationIntents(
  db: InterfaceIntentReadDatabase,
  scope: "workspaceId" | "capsuleId",
  id: string,
  limit: number | undefined,
  listLimit: (value: number | undefined) => number,
) {
  return db
    .select()
    .from(pgSchema.capsuleInterfaceMaterializationIntents)
    .where(
      and(
        eq(pgSchema.capsuleInterfaceMaterializationIntents[scope], id),
        eq(pgSchema.capsuleInterfaceMaterializationIntents.status, "dead_letter"),
      ),
    )
    .orderBy(
      desc(pgSchema.capsuleInterfaceMaterializationIntents.deadLetteredAt),
      desc(pgSchema.capsuleInterfaceMaterializationIntents.id),
    )
    .limit(listLimit(limit));
}

export function decodePostgresInterfaceMaterializationIntent(
  row: typeof pgSchema.capsuleInterfaceMaterializationIntents.$inferSelect,
  parseJson: (value: unknown) => unknown,
): CapsuleInterfaceMaterializationIntent {
  return {
    id: row.id,
    ...(row.applyRunId ? { applyRunId: row.applyRunId } : {}),
    ...(row.restoreRunId ? { restoreRunId: row.restoreRunId } : {}),
    ...(row.sourceIntentId ? { sourceIntentId: row.sourceIntentId } : {}),
    workspaceId: row.workspaceId,
    capsuleId: row.capsuleId,
    installConfigId: row.installConfigId,
    stateVersionId: row.stateVersionId,
    outputId: row.outputId,
    stateGeneration: row.stateGeneration,
    blueprintsDigest: row.blueprintsDigest,
    blueprints: parseJson(row.blueprintsJson) as CapsuleInterfaceMaterializationIntent["blueprints"],
    totalItems: row.totalItems,
    nextItemIndex: row.nextItemIndex,
    status: row.status as CapsuleInterfaceMaterializationIntent["status"],
    attempts: row.attempts,
    nextRetryAt: row.nextRetryAt,
    ...(row.leaseToken ? { leaseToken: row.leaseToken } : {}),
    ...(row.leaseExpiresAt ? { leaseExpiresAt: row.leaseExpiresAt } : {}),
    ...(row.errorJson
      ? {
          error: row.errorJson as NonNullable<
            CapsuleInterfaceMaterializationIntent["error"]
          >,
        }
      : {}),
    ...(row.receiptJson
      ? {
          receipt: row.receiptJson as NonNullable<
            CapsuleInterfaceMaterializationIntent["receipt"]
          >,
        }
      : {}),
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    ...(row.completedAt ? { completedAt: row.completedAt } : {}),
    ...(row.deadLetteredAt ? { deadLetteredAt: row.deadLetteredAt } : {}),
  };
}
