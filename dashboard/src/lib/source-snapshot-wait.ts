import { ControlApiError } from "./control-api-error.ts";
import type { Run, RunLogs, SourceSnapshot } from "./run-source-read-models.ts";

export interface SourceSnapshotWaitProgress {
  readonly elapsedMs: number;
  /**
   * Snapshots returned by the most recent listing this wait performed. It is
   * `0` while no listing was authoritative (the sync Run is still queued or
   * running), which is the normal case for most of the wait.
   */
  readonly snapshotsCount: number;
  readonly run?: Run;
}

interface ReadOptions {
  readonly signal?: AbortSignal;
}

interface SourceSnapshotReads {
  readonly readRun: (id: string, options: ReadOptions) => Promise<Run>;
  readonly readSnapshot: (
    sourceId: string,
    sourceSnapshotId: string,
    options: ReadOptions,
  ) => Promise<SourceSnapshot | undefined>;
  readonly listSnapshots: (
    sourceId: string,
    options: ReadOptions,
  ) => Promise<readonly SourceSnapshot[]>;
  readonly readRunLogs: (id: string, options: ReadOptions) => Promise<Pick<RunLogs, "diagnostics">>;
}

export function sourceRevisionMismatch(message: string): ControlApiError {
  return new ControlApiError(409, "source_revision_mismatch", message);
}

export function sameGitRef(left: unknown, right: unknown): boolean {
  return (
    typeof left === "string" &&
    typeof right === "string" &&
    left.toLowerCase() === right.toLowerCase()
  );
}

/** Owns the Source sync polling and evidence rules; the Control client supplies the reads. */
export function createSourceSnapshotWait({
  readRun,
  readSnapshot,
  listSnapshots,
  readRunLogs,
}: SourceSnapshotReads) {
  /**
   * Best-effort Snapshot listing for an error payload. The Run failure is the
   * primary error, so a diagnostics listing that also fails must not replace it.
   */
  async function sourceSnapshotsForDiagnostics(
    sourceId: string,
    signal?: AbortSignal,
  ): Promise<readonly SourceSnapshot[]> {
    try {
      return await listSnapshots(sourceId, signal ? { signal } : {});
    } catch {
      return [];
    }
  }

  async function sourceSyncFailureMessage(
    run: Run,
    signal?: AbortSignal,
  ): Promise<string> {
    const fallback = run.errorCode
      ? `Source sync ${run.status}: ${run.errorCode}`
      : `Source sync ${run.status}.`;
    try {
      const logs = await readRunLogs(run.id, { signal });
      const diagnostic =
        logs.diagnostics.find((entry) => entry.severity === "error") ??
        logs.diagnostics[0];
      if (!diagnostic) return fallback;
      const message = diagnostic.detail
        ? `${diagnostic.message}: ${diagnostic.detail}`
        : diagnostic.message;
      return message.trim() || fallback;
    } catch {
      return fallback;
    }
  }

  return async function waitForLatestSourceSnapshot(
    sourceId: string,
    options: {
      readonly runId?: string;
      readonly timeoutMs?: number;
      readonly pollMs?: number;
      readonly maxPollMs?: number;
      readonly signal?: AbortSignal;
      /** Require the returned Run and Snapshot to resolve this exact commit. */
      readonly expectedRef?: string;
      readonly onProgress?: (progress: SourceSnapshotWaitProgress) => void;
    } = {},
  ): Promise<SourceSnapshot> {
    // Hosted runner source-sync includes container scheduling and git/archive work.
    // Production regularly takes more than 20s, so the dashboard must wait long
    // enough for the normal happy path instead of showing a false failure.
    const startedAt = Date.now();
    const deadline = startedAt + (options.timeoutMs ?? 120_000);
    let nextPollMs = options.pollMs ?? 1_500;
    const maxPollMs = options.maxPollMs ?? 5_000;
    let lastSnapshots: readonly SourceSnapshot[] = [];
    while (Date.now() < deadline) {
      if (options.signal?.aborted) {
        throw new DOMException("Request was aborted.", "AbortError");
      }
      let run: Run | undefined;
      if (options.runId) {
        try {
          run = await readRun(options.runId, {
            signal: options.signal,
          });
        } catch (err) {
          const apiError = err instanceof ControlApiError ? err : undefined;
          if (!apiError || apiError.status === 401 || apiError.status === 403) {
            throw err;
          }
        }
        if (
          run?.status === "failed" ||
          run?.status === "cancelled" ||
          run?.status === "expired"
        ) {
          const message = await sourceSyncFailureMessage(run, options.signal);
          throw new ControlApiError(409, "source_sync_failed", message, {
            run,
            // A fresh listing for diagnostics only. The Run failure is the
            // primary error, so a listing that also fails must not replace it.
            snapshots: await sourceSnapshotsForDiagnostics(
              sourceId,
              options.signal,
            ),
          });
        }
        if (
          options.expectedRef !== undefined &&
          run &&
          (!run.ref || !sameGitRef(run.ref, options.expectedRef))
        ) {
          throw sourceRevisionMismatch(
            "Source sync returned a Run for a different revision.",
          );
        }
        if (
          options.expectedRef !== undefined &&
          run?.status === "succeeded" &&
          !run.sourceSnapshotId
        ) {
          throw sourceRevisionMismatch(
            "Source sync succeeded without an authoritative Snapshot relation.",
          );
        }
      }

      if (options.runId) {
        // Do not accept a pre-existing snapshot while this requested sync is
        // queued/running. Update plans must pin the exact immutable snapshot
        // produced by the requested SourceSyncRun.
        if (run?.status === "succeeded" && run.sourceSnapshotId) {
          // The Run already names the exact Snapshot, so page until that
          // identity appears instead of listing the whole history. The listing
          // endpoint is paginated: polling it while the Run was still running
          // re-read every page of the Workspace's Snapshot history at 1/1.5 s
          // without being able to decide the wait.
          const exact = await readSnapshot(
            sourceId,
            run.sourceSnapshotId,
            { signal: options.signal },
          );
          if (exact) {
            lastSnapshots = [exact];
            if (
              options.expectedRef !== undefined &&
              (!sameGitRef(exact.ref, options.expectedRef) ||
                !sameGitRef(exact.resolvedCommit, options.expectedRef))
            ) {
              throw sourceRevisionMismatch(
                "Source sync returned a Snapshot for a different revision.",
              );
            }
            return exact;
          }
        }
      } else {
        // Without a Run to observe, the Snapshot listing *is* the poll.
        lastSnapshots = await listSnapshots(sourceId, {
          signal: options.signal,
        });
        const latest = [...lastSnapshots].sort((a, b) =>
          b.fetchedAt.localeCompare(a.fetchedAt),
        )[0];
        if (latest) return latest;
      }

      options.onProgress?.({
        elapsedMs: Date.now() - startedAt,
        snapshotsCount: lastSnapshots.length,
        ...(run ? { run } : {}),
      });

      await new Promise((resolve) => setTimeout(resolve, nextPollMs));
      nextPollMs = Math.min(Math.round(nextPollMs * 1.4), maxPollMs);
    }
    throw new ControlApiError(
      409,
      "source_sync_required",
      "Source contents are still being fetched.",
      { sourceId, snapshots: lastSnapshots },
    );
  };
}
