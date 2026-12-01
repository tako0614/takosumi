import type { SqlTransaction } from "../../adapters/storage/sql.ts";
import { normalizeWorkspaceManagement, type WorkspaceManagement } from "./management_admission.ts";

/** Lock the shared Workspace row before dependent management writes. */
export async function pgWorkspaceManagementForTransaction(
  transaction: SqlTransaction,
  workspaceId: string,
): Promise<WorkspaceManagement | undefined> {
  const rows = await transaction.query<{
    readonly managementState: string | null;
    readonly managementEpoch: number | string | null;
  }>(
    `select management_state as "managementState",
            management_epoch as "managementEpoch"
       from takosumi_workspaces
      where id = $1
      for update`,
    [workspaceId],
  );
  const row = rows.rows[0];
  return row
    ? normalizeWorkspaceManagement(
        workspaceId,
        row.managementState,
        row.managementEpoch,
      )
    : undefined;
}
