/**
 * Private Workspace-management lifecycle. This is deliberately separate
 * from the public Workspace contract and from a Capsule's execution epoch.
 */
export type WorkspaceManagementState =
  | "active"
  | "draining"
  | "frozen"
  | "released";

export interface WorkspaceManagement {
  readonly workspaceId: string;
  readonly managementState: WorkspaceManagementState;
  readonly managementEpoch: number;
}

/** Exact active-management authority captured before a new admission. */
export interface WorkspaceManagementAuthority {
  readonly workspaceId: string;
  readonly managementState: "active";
  readonly managementEpoch: number;
}

/** Shared synchronous authority for co-located in-memory domain stores. */
export interface WorkspaceManagementAdmissionValidator {
  isWorkspaceManagementAdmissionAllowed(
    workspaceId: string,
    expected?: WorkspaceManagementAuthority,
  ): boolean;
  /** Optional private drain settlement; absent implementations fail closed. */
  isWorkspaceManagementDraining?(
    expected: FreezeWorkspaceManagementExpectation,
  ): boolean;
  /**
   * Optional co-located read for the open install-attempt listing: whether a
   * Capsule exists, is not destroyed and was never applied.
   */
  isNeverAppliedCapsule?(capsuleId: string): boolean;
}

export type FreezeWorkspaceManagementExpectation = WorkspaceManagement & {
  readonly managementState: "draining";
};

export class WorkspaceManagementAdmissionConflictError extends Error {
  override readonly name = "WorkspaceManagementAdmissionConflictError";

  constructor(readonly workspaceId: string) {
    super(`Workspace ${workspaceId} is not accepting new management work`);
  }
}

export function assertWorkspaceFreezeExpectation(
  expected: FreezeWorkspaceManagementExpectation,
): void {
  if (
    !expected || typeof expected !== "object" ||
    typeof expected.workspaceId !== "string" || expected.workspaceId.trim() === "" ||
    expected.managementState !== "draining" ||
    !Number.isSafeInteger(expected.managementEpoch) || expected.managementEpoch < 1
  ) throw new TypeError("Workspace freeze requires one exact draining management observation");
}

function validWorkspaceManagementState(
  value: unknown,
): value is WorkspaceManagementState {
  return (
    value === "active" ||
    value === "draining" ||
    value === "frozen" ||
    value === "released"
  );
}

/** Validate a stored private state before it can influence admission. */
export function normalizeWorkspaceManagement(
  workspaceId: string,
  managementState: unknown,
  managementEpoch: unknown,
): WorkspaceManagement {
  const epoch = Number(managementEpoch);
  if (
    !validWorkspaceManagementState(managementState) ||
    !Number.isSafeInteger(epoch) ||
    epoch < 1
  ) {
    throw new TypeError(`Workspace ${workspaceId} management state is invalid`);
  }
  return {
    workspaceId,
    managementState,
    managementEpoch: epoch,
  };
}

/** Validate caller-captured active authority before issuing a guarded write. */
export function assertWorkspaceManagementAuthorityInput(
  expected: WorkspaceManagementAuthority,
  workspaceId: string,
): void {
  if (
    typeof expected.workspaceId !== "string" ||
    expected.workspaceId.trim() === "" ||
    expected.workspaceId !== workspaceId ||
    expected.managementState !== "active" ||
    !Number.isSafeInteger(expected.managementEpoch) ||
    expected.managementEpoch < 1
  ) {
    throw new TypeError(
      `Workspace ${workspaceId} management authority expectation is invalid`,
    );
  }
}

/** Shared fail-closed admission predicate for all storage adapters. */
export function assertWorkspaceManagementAdmission(
  actual: WorkspaceManagement | undefined,
  workspaceId: string,
  expected?: WorkspaceManagementAuthority,
): WorkspaceManagement {
  if (expected !== undefined) {
    assertWorkspaceManagementAuthorityInput(expected, workspaceId);
  }
  if (
    actual === undefined ||
    actual.workspaceId !== workspaceId ||
    actual.managementState !== "active" ||
    (expected !== undefined &&
      actual.managementEpoch !== expected.managementEpoch)
  ) {
    throw new WorkspaceManagementAdmissionConflictError(workspaceId);
  }
  return actual;
}
