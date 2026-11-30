import type { Capsule } from "takosumi-contract/capsules";
import type { Source } from "takosumi-contract/sources";
import type { WorkspaceManagementAuthority } from "../workspaces/management_admission.ts";

/**
 * Persisted Source record. Extends the public {@link Source} with internal fields
 * that are NEVER projected into the public API:
 *   - `hookSecretHash` — SHA-256 of the per-source webhook bearer (the plaintext
 *     is returned exactly once at creation and never stored).
 *   - `lastSeenCommit` — last commit the scheduler/webhook observed via a
 *     `source_sync`; used to skip re-syncing when the ref has not moved.
 *   - `autoSync` — whether the scheduler should poll this source.
 *   - `lastAutoSyncAttemptAt` — latest scheduled poll admission, including
 *     failures that never created a SourceSyncRun.
 */
export interface StoredSource extends Source {
  readonly hookSecretHash: string;
  readonly lastSeenCommit?: string;
  readonly lastAutoSyncAttemptAt?: string;
  readonly autoSync: boolean;
  /** Private deterministic creator identity for app-owned Source admission. */
  readonly createdByInstallPlanId?: string;
  /** Durable resume marker; a disabled Source with this marker cannot sync. */
  readonly retiringAt?: string;
  /** Last fully deleted archive ref. Retirement retries resume after this key. */
  readonly retirementArchiveCursor?: string;
  /** Frozen census prevents a late historical row from escaping archive custody. */
  readonly retirementSnapshotCount?: number;
  readonly retirementSourceSyncRunCount?: number;
}

/** Create-only when expectedSource is absent; otherwise an exact-record configuration CAS. */
export interface SourceConfigurationWriteInput {
  /** Internal lane convergence: the owner and applied state must still match. */
  readonly expectedOwnerCapsule?: Capsule;
  readonly source: StoredSource;
  readonly expectedSource?: StoredSource;
  readonly expectedWorkspaceManagementAuthority?: WorkspaceManagementAuthority;
}

export type SourceConfigurationWriteResult =
  | { readonly status: "created" | "updated" | "replayed"; readonly source: StoredSource }
  | { readonly status: "conflict" };
