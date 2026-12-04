import { createMemo, createResource } from "solid-js";
import type { StateVersionReadiness } from "../../lib/capsules-ui.ts";
import type { Run } from "../../lib/control-api.ts";
import { listAuthorizedUiSurfaces } from "../../lib/ui-surface-interfaces.ts";

const COMPLETED_RUN_UI_SURFACE_READ_TIMEOUT_MS = 30_000;

type CompletedRunUiSurfaceScope = { workspaceId: string; capsuleId: string; runId: string };

export function createCompletedRunLaunch({
  runLatest,
  capsuleId,
  completedRunReadiness,
  readOptions,
}: {
  readonly runLatest: () => Pick<Run, "id" | "type" | "status" | "workspaceId"> | undefined;
  readonly capsuleId: () => string | null;
  readonly completedRunReadiness: () => StateVersionReadiness | "historical";
  readonly readOptions: () => { readonly isCurrent: () => boolean };
}) {
  const completedRunUiSurfaceKey = createMemo<CompletedRunUiSurfaceScope | undefined>((previous) => {
    const r = runLatest();
    const id = capsuleId();
    if (
      !r ||
      !id ||
      r.type !== "apply" ||
      r.status !== "succeeded" ||
      completedRunReadiness() !== "ready"
    ) {
      return undefined;
    }
    // A fresh Run response for the same ready Apply leaves its launcher read in place.
    if (previous?.runId === r.id && previous.capsuleId === id && previous.workspaceId === r.workspaceId) {
      return previous;
    }
    return { workspaceId: r.workspaceId, capsuleId: id, runId: r.id };
  });
  const [completedRunUiSurfaces, { refetch: refetchCompletedRunUiSurfaces }] = createResource<{
    scope: CompletedRunUiSurfaceScope;
    surfaces: Awaited<ReturnType<typeof listAuthorizedUiSurfaces>>;
    incomplete: boolean;
  }, CompletedRunUiSurfaceScope>(
    completedRunUiSurfaceKey,
    async (scope, { refetching }) => {
      const { workspaceId, capsuleId: id } = scope;
      const owner = readOptions();
      const controller = new AbortController();
      // Bound auth, the Interface request, and its body with one deadline.
      const deadline = setTimeout(() => controller.abort(), COMPLETED_RUN_UI_SURFACE_READ_TIMEOUT_MS);
      let incomplete = false;
      try {
        const surfaces = await listAuthorizedUiSurfaces(workspaceId || undefined, {
          capsuleId: id,
          signal: controller.signal,
          isCurrent: () => owner.isCurrent() && completedRunUiSurfaceKey() === scope,
          reuseRecentSharedAuthProbe: !refetching,
          onIncomplete: () => { incomplete = true; },
        });
        return { scope, surfaces, incomplete };
      } finally {
        clearTimeout(deadline);
      }
    },
  );
  const completedRunUiSurfaceRead = createMemo(() => {
    const scope = completedRunUiSurfaceKey();
    if (!scope || completedRunUiSurfaces.error) return undefined;
    // Reading .latest during the first load would suspend the whole Run view.
    const state = completedRunUiSurfaces.state;
    if (state !== "ready" && state !== "refreshing") return undefined;
    const value = completedRunUiSurfaces.latest;
    if (value?.scope !== scope) return undefined;
    return value;
  });
  const completedRunLaunchUrl = createMemo(() => {
    // Runtime launch surfaces are Interface-owned. StateVersion history,
    // OpenTofu Outputs, Store metadata, and release activation responses do
    // not carry or infer a launch URL. Any malformed/unbound Interface read
    // fails closed to the service-detail action below.
    if (completedRunUiSurfaces.error) return undefined;
    return completedRunUiSurfaceRead()?.surfaces[0]?.url;
  });

  const notice = () =>
    completedRunUiSurfaceKey() && !completedRunUiSurfaces.loading &&
    (completedRunUiSurfaces.error || completedRunUiSurfaceRead()?.incomplete);

  return {
    url: completedRunLaunchUrl,
    name: () => completedRunUiSurfaceRead()?.surfaces[0]?.name,
    notice,
    refetch: refetchCompletedRunUiSurfaces,
  };
}
