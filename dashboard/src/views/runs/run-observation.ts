import {
  type Accessor,
  createEffect,
  createMemo,
  createSignal,
  onCleanup,
  type Resource,
} from "solid-js";
import { openRunStream, type Run } from "../../lib/control-api.ts";
import { isTerminalRunStatus } from "../../lib/run-logs.ts";

type RunScope = { readonly id: string };

/**
 * Owns the Run stream and fallback polling under the view's Solid owner.
 * Supporting reads use the same page visibility with their own refresh policy.
 */
export function observeRun<Scope extends RunScope>({
  readScope,
  readOptions,
  run,
  runLatest,
  mutateRun,
  refetchRun,
  refetchLogs,
}: {
  readonly readScope: Accessor<Scope>;
  readonly readOptions: (scope: Scope) => { readonly isCurrent: () => boolean };
  readonly run: Pick<Resource<Run>, "error" | "loading">;
  readonly runLatest: Accessor<Run | undefined>;
  readonly mutateRun: (run: Run) => unknown;
  readonly refetchRun: () => unknown;
  readonly refetchLogs: () => unknown;
}): Accessor<boolean> {
  // Primary: subscribe after the first read establishes a current, live Run.
  // The 3s poll below stays as a fallback for when the stream can't connect.
  const [sseActive, setSseActive] = createSignal(false);
  const activeRunStreamScope = createMemo(() => {
    const current = runLatest();
    return current && !isTerminalRunStatus(current.status) ? readScope() : undefined;
  });
  createEffect(() => {
    const scope = activeRunStreamScope();
    if (!scope) return;
    const { isCurrent } = readOptions(scope);
    let closed = false;
    const stopStream = () => {
      if (closed) return;
      closed = true;
      setSseActive(false);
      close();
    };
    const close = openRunStream(scope.id, {
      onOpen: () => {
        if (!closed && isCurrent()) setSseActive(true);
      },
      onRun: (r) => {
        if (closed || !isCurrent() || r.id !== scope.id) return;
        mutateRun(r);
        // `mutate` does not clear a failed read's error, and the last-good
        // accessor ignores the value while it stands: re-read once so the
        // pushed status shows instead of freezing until the run ends.
        if (run.error) void refetchRun();
        void refetchLogs();
        if (isTerminalRunStatus(r.status)) stopStream();
      },
      onError: () => {
        if (!closed && isCurrent()) setSseActive(false);
      },
    });
    onCleanup(stopStream);
  });

  // Fallback poll while the run is non-terminal and the SSE stream is not
  // driving updates. Considerate: pauses on a hidden tab (and refetches on
  // return) and yields entirely to SSE when the stream is live.
  const [pageVisible, setPageVisible] = createSignal(
    typeof document === "undefined" || document.visibilityState !== "hidden",
  );
  if (typeof document !== "undefined") {
    const onVisibility = () => {
      const visible = document.visibilityState !== "hidden";
      const returned = visible && !pageVisible();
      setPageVisible(visible);
      const current = runLatest();
      if (!returned || !current) return;
      // Returning to an open tab also rechecks access to a completed Run.
      void refetchRun();
      if (!isTerminalRunStatus(current.status)) void refetchLogs();
    };
    document.addEventListener("visibilitychange", onVisibility);
    onCleanup(() =>
      document.removeEventListener("visibilitychange", onVisibility),
    );
  }
  createEffect(() => {
    const current = runLatest();
    if (!current || isTerminalRunStatus(current.status)) return;
    if (!pageVisible() || sseActive()) return;
    // Tracks the load state, so every settled read re-arms the next poll. A
    // failed read leaves `runLatest()` on the same last-good object, which
    // alone would never re-run this effect and polling would silently stop.
    if (run.loading) return;
    const timer = setTimeout(() => {
      void refetchRun();
      void refetchLogs();
    }, 3000);
    onCleanup(() => clearTimeout(timer));
  });

  return pageVisible;
}
