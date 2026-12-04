import type { ActivityEvent } from "takosumi-contract/activity";
import type { Capsule } from "takosumi-contract/install-configs";
import type { Run } from "takosumi-contract/runs";
import type { ControlPlaneOperations } from "../control-operations.ts";
import { controllerErrorCode } from "./error-responses.ts";

type ActivityAttributionOperations =
  & Pick<ControlPlaneOperations, "getRun" | "getSource">
  & { readonly interfaces?: Pick<NonNullable<ControlPlaneOperations["interfaces"]>, "get"> };

const ACTIVITY_CAPSULE_KEYS = ["capsuleId", "consumerCapsuleId", "providerCapsuleId", "ownerCapsuleId"] as const;
const ACTIVITY_CAPSULE_LIST_KEYS = ["memberCapsuleIds"] as const;
const ACTIVITY_SOURCE_KEYS = ["sourceId", "fromSourceId", "toSourceId"] as const;
const ACTIVITY_RUN_KEYS = ["runId", "planRunId", "applyRunId"] as const;
/** Activity that never belongs to an app. */
const WORKSPACE_ACTIVITY_TARGETS: ReadonlySet<string> = new Set(["workspace", "connection"]);
/** Distinct Run/Source/Interface reads one Activity request may spend. */
const ACTIVITY_LOOKUP_LIMIT = 50;

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function activitySourceIds(event: ActivityEvent, metadata: Record<string, unknown>): string[] {
  return [
    ...(event.targetType === "source" ? [event.targetId] : []),
    ...ACTIVITY_SOURCE_KEYS.map((key) => text(metadata[key])),
  ].filter((id): id is string => id !== undefined);
}

function activityInterfaceIds(event: ActivityEvent, metadata: Record<string, unknown>): string[] {
  return [
    ...(event.targetType === "interface" && metadata.ownerKind === undefined ? [event.targetId] : []),
    ...(text(metadata.interfaceId) ? [text(metadata.interfaceId)!] : []),
  ];
}

function activityRunIds(event: ActivityEvent, metadata: Record<string, unknown>): Set<string> {
  return new Set([
    ...(event.runId ? [event.runId] : []),
    ...(event.targetType === "run" ? [event.targetId] : []),
    ...ACTIVITY_RUN_KEYS.map((key) => text(metadata[key])).filter((id): id is string => id !== undefined),
  ]);
}

/**
 * The apps each Activity event of one internal partition belongs to, by the
 * rule documented on `visibleActivityEvents`: `undefined` when the app
 * cannot be determined (fail closed), `[]` for an event that belongs to no
 * app, otherwise the Capsule ids. `capsules` are every Capsule recorded in
 * the events' partition (destroyed ones included). Attribution grants
 * nothing: callers still filter by what the caller may view.
 */
/** undefined: the app could not be determined. */
type ActivityAppResolution = readonly string[] | undefined;

/**
 * Run, Source and Interface reads one request may spend on Activity
 * attribution, and their results. Share one across every
 * {@link attributeActivityEvents} call of a request (all pages and
 * partitions): Run, Source and Interface ids are global, so a result read
 * for one partition is valid for another.
 */
export interface ActivityAttributionLookups {
  budget: number;
  readonly sources: Map<string, Promise<ActivityAppResolution>>;
  readonly runs: Map<string, Promise<ActivityAppResolution>>;
  readonly interfaces: Map<string, Promise<ActivityAppResolution>>;
}

export function createActivityAttributionLookups(): ActivityAttributionLookups {
  return { budget: ACTIVITY_LOOKUP_LIMIT, sources: new Map(), runs: new Map(), interfaces: new Map() };
}

/**
 * The most lookups attributing `event` can spend (a Run may need its
 * Source too). A caller that admits an event only while this fits the
 * remaining budget never leaves an event undetermined for lack of budget.
 */
export function activityAttributionLookupBound(event: ActivityEvent): number {
  const metadata = (event.metadata ?? {}) as Record<string, unknown>;
  const sources = new Set(activitySourceIds(event, metadata));
  const interfaces = new Set(activityInterfaceIds(event, metadata));
  const runs = activityRunIds(event, metadata);
  return sources.size + interfaces.size + runs.size * 2;
}

export async function attributeActivityEvents<T extends ActivityEvent>(input: {
  readonly operations: ActivityAttributionOperations;
  readonly capsules: readonly Capsule[];
  readonly events: readonly T[];
  /** Request-wide lookup budget and results; a fresh one per call by default. */
  readonly lookups?: ActivityAttributionLookups;
}): Promise<readonly (readonly string[] | undefined)[]> {
  const { operations, capsules } = input;
  if (!input.events.length) return [];
  const known = new Set(capsules.map((capsule) => capsule.id));
  const live = capsules.filter((capsule) => capsule.status !== "destroyed");
  const sourceApps = sourceAppsOf(live);
  const lookups = input.lookups ?? createActivityAttributionLookups();
  type Resolved = ActivityAppResolution;
  const cached = (cache: Map<string, Promise<Resolved>>, id: string, read: () => Promise<Resolved>): Promise<Resolved> => {
    const pending = cache.get(id);
    if (pending) return pending;
    if (lookups.budget <= 0) return Promise.resolve(undefined);
    lookups.budget--;
    const started = read();
    cache.set(id, started);
    return started;
  };
  const { sources, runs, interfaces } = lookups;
  const sourceAppIds = (sourceId: string): Promise<Resolved> => {
    const apps = sourceApps.get(sourceId);
    if (apps) return Promise.resolve(apps);
    // No live app is built from it: only its owner app (if any) can claim it.
    return cached(sources, sourceId, async () => {
      try {
        const owner = sourceOwner((await operations.getSource(sourceId)).source);
        return owner ? [owner] : [];
      } catch (error) {
        if (controllerErrorCode(error) === "not_found") return [];
        throw error;
      }
    });
  };
  const runAppIds = (runId: string): Promise<Resolved> => cached(runs, runId, async () => {
    let run: Run;
    try {
      run = await operations.getRun(runId);
    } catch (error) {
      if (controllerErrorCode(error) === "not_found") return undefined;
      throw error;
    }
    if (run.capsuleId) return [run.capsuleId];
    if (run.subject?.kind === "capsule") return [run.subject.id];
    const sourceId = run.sourceId ?? (run.subject?.kind === "source" ? run.subject.id : undefined);
    return sourceId ? await sourceAppIds(sourceId) : [];
  });
  const interfaceAppIds = (interfaceId: string): Promise<Resolved> => cached(interfaces, interfaceId, async () => {
    const service = operations.interfaces;
    if (!service?.get) return undefined;
    try {
      const iface = await service.get(interfaceId);
      return iface.metadata.ownerRef.kind === "Capsule" ? [iface.metadata.ownerRef.id] : [];
    } catch (error) {
      if (controllerErrorCode(error) === "not_found" || (error as { code?: unknown } | undefined)?.code === "not_found") return undefined;
      throw error;
    }
  });
  const attribute = async (event: T): Promise<Resolved> => {
    const metadata = (event.metadata ?? {}) as Record<string, unknown>;
    const ids = new Set<string>();
    let undetermined = false;
    let resolvedNoApp = false;
    const add = (id: string | undefined) => {
      if (!id) return;
      // A Capsule this Workspace does not have cannot be attributed here.
      if (known.has(id)) ids.add(id);
      else undetermined = true;
    };
    const include = (resolved: Resolved) => {
      if (resolved === undefined) undetermined = true;
      else if (!resolved.length) resolvedNoApp = true;
      else resolved.forEach(add);
    };
    if (event.targetType === "capsule") add(event.targetId);
    for (const key of ACTIVITY_CAPSULE_KEYS) add(text(metadata[key]));
    for (const key of ACTIVITY_CAPSULE_LIST_KEYS) {
      const list = metadata[key];
      if (Array.isArray(list)) for (const value of list) add(text(value));
    }
    if (metadata.ownerKind === "Capsule") add(text(metadata.ownerId));
    if (metadata.subjectKind === "Capsule") add(text(metadata.subjectId));
    const sourceIds = activitySourceIds(event, metadata);
    const interfaceIds = activityInterfaceIds(event, metadata);
    for (const resolved of await Promise.all([...sourceIds.map(sourceAppIds), ...interfaceIds.map(interfaceAppIds)])) include(resolved);
    if (!ids.size) {
      const runIds = activityRunIds(event, metadata);
      for (const resolved of await Promise.all([...runIds].map(runAppIds))) include(resolved);
    }
    // A backup that names no app is Workspace-wide: it carries every live app.
    if (event.targetType === "backup" && !ids.size) return live.map((capsule) => capsule.id);
    if (undetermined) return undefined;
    if (ids.size) return [...ids];
    return WORKSPACE_ACTIVITY_TARGETS.has(event.targetType) || resolvedNoApp ? [] : undefined;
  };
  return await Promise.all(input.events.map(attribute));
}

function sourceOwner(source: { readonly ownerCapsuleId?: string }): string | undefined {
  return typeof source.ownerCapsuleId === "string" && source.ownerCapsuleId ? source.ownerCapsuleId : undefined;
}

function sourceAppsOf(capsules: readonly Pick<Capsule, "id" | "sourceId" | "status">[]): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, string[]>();
  for (const capsule of capsules) {
    if (capsule.status === "destroyed" || !capsule.sourceId) continue;
    map.set(capsule.sourceId, [...(map.get(capsule.sourceId) ?? []), capsule.id]);
  }
  return map;
}
