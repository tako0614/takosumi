/** InstallConfig metadata for Capsules already selected by the Dashboard overview. */
import type {
  Capsule,
  InstallConfig,
  PublicInstallConfig,
} from "takosumi-contract/install-configs";
import type { ControlPlaneOperations } from "../control-operations.ts";
import {
  compareInstallConfigs,
  isSelectableInstallConfig,
  publicInstallConfig,
} from "./install-configs.ts";

type DashboardInstallConfigReads = {
  readonly capsules: Pick<
    ControlPlaneOperations["capsules"],
    | "getInstallConfig"
    | "getInstallConfigsByIds"
    | "listInstallConfigUnionPage"
    | "listInstallConfigs"
    | "listInstallConfigsPage"
    | "listSharedInstallConfigs"
    | "listSharedInstallConfigsPage"
  >;
};

export async function listDashboardInstallConfigs(
  operations: DashboardInstallConfigReads,
  listedConfigs: readonly InstallConfig[],
  capsules: readonly Pick<Capsule, "installConfigId">[],
  limit: number,
): Promise<readonly PublicInstallConfig[]> {
  const referencedIds = orderedReferencedInstallConfigIds(capsules);
  const referencedIdSet = new Set(referencedIds);
  const byId = new Map<string, InstallConfig>();
  const result: InstallConfig[] = [];
  let listedCount = 0;

  const append = (
    config: InstallConfig,
    options: { readonly referenced: boolean },
  ): void => {
    if (byId.has(config.id)) return;
    if (!isDashboardInstallConfigVisible(config, options)) return;
    byId.set(config.id, config);
    result.push(config);
  };

  for (const config of listedConfigs) {
    if (listedCount < limit) {
      append(config, { referenced: referencedIdSet.has(config.id) });
      listedCount += 1;
      continue;
    }
    if (referencedIdSet.has(config.id)) {
      append(config, { referenced: true });
    }
  }

  const missingIds = referencedIds.filter((id) => !byId.has(id));
  if (missingIds.length > 0) {
    try {
      const configs = operations.capsules.getInstallConfigsByIds
        ? await operations.capsules.getInstallConfigsByIds(missingIds)
        : await Promise.all(
            missingIds.map((id) => operations.capsules.getInstallConfig(id)),
          );
      for (const config of configs) {
        append(config, { referenced: true });
      }
    } catch {
      // A stale Capsule row can point at a retired or deleted config. The
      // installed-service list can still show the Capsule from its own record;
      // do not fail the whole overview projection for missing Store
      // presentation metadata. This never creates a runtime launcher surface.
    }
  }

  return result.map(publicInstallConfig);
}

export async function listDashboardInstallConfigCandidates(
  operations: DashboardInstallConfigReads,
  workspaceId: string,
  limit: number,
): Promise<readonly InstallConfig[]> {
  const listUnionPage = operations.capsules.listInstallConfigUnionPage;
  if (listUnionPage) {
    return collectInstallConfigScope(limit, (params) =>
      listUnionPage.call(operations.capsules, workspaceId, params, {
        includeInternal: true,
      }),
    );
  }
  const listSharedPage = operations.capsules.listSharedInstallConfigsPage;
  const listScopedPage = operations.capsules.listInstallConfigsPage;
  if (!listSharedPage || !listScopedPage) {
    const [shared, scoped] = await Promise.all([
      operations.capsules.listSharedInstallConfigs({ includeInternal: true }),
      operations.capsules.listInstallConfigs(workspaceId, {
        includeInternal: true,
      }),
    ]);
    return [...shared, ...scoped].sort(compareInstallConfigs);
  }
  const [shared, scoped] = await Promise.all([
    collectInstallConfigScope(limit, (params) =>
      listSharedPage.call(operations.capsules, params, {
        includeInternal: true,
      }),
    ),
    collectInstallConfigScope(limit, (params) =>
      listScopedPage.call(operations.capsules, workspaceId, params, {
        includeInternal: true,
      }),
    ),
  ]);
  return [...shared, ...scoped].sort(compareInstallConfigs);
}

async function collectInstallConfigScope(
  limit: number,
  load: (params: {
    readonly limit: number;
    readonly cursor?: string;
  }) => Promise<{
    readonly items: readonly InstallConfig[];
    readonly nextCursor?: string;
  }>,
): Promise<readonly InstallConfig[]> {
  const rows: InstallConfig[] = [];
  let cursor: string | undefined;
  do {
    const page = await load({
      limit: limit - rows.length,
      ...(cursor ? { cursor } : {}),
    });
    rows.push(...page.items);
    cursor = page.nextCursor;
  } while (rows.length < limit && cursor !== undefined);
  return rows;
}

function isDashboardInstallConfigVisible(
  config: InstallConfig,
  options: { readonly referenced: boolean },
): boolean {
  if (isSelectableInstallConfig(config)) return true;
  return options.referenced && config.store?.surface === "service";
}

function orderedReferencedInstallConfigIds(
  capsules: readonly Pick<Capsule, "installConfigId">[],
): readonly string[] {
  const seen = new Set<string>();
  const ids: string[] = [];
  for (const capsule of capsules) {
    const id = capsule.installConfigId;
    if (typeof id !== "string" || id.length === 0 || seen.has(id)) continue;
    seen.add(id);
    ids.push(id);
  }
  return ids;
}
