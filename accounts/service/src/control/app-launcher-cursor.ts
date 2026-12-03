/** Opaque positions for the account launcher. The handler rechecks app scope on every page. */
import { decodeCursor, encodeCursor } from "takosumi-contract/pagination";

export const LAUNCHER_MAX_APPS = 50;
const LAUNCHER_CURSOR_MARK = "ui-surfaces";
const LAUNCHER_SURFACE_CURSOR_MARK = "ui-surfaces:surface";

interface LauncherCursor {
  readonly after: string | undefined;
  readonly pending: Map<string, string>;
}

export function isLauncherSurfaceCursor(cursor: string | undefined): cursor is string {
  const position = decodeCursor(cursor);
  return Boolean(position?.createdAt && position.id);
}

export function decodeLauncherCursor(
  token: string | undefined,
  capsuleId: string | undefined,
): LauncherCursor | undefined {
  const pending = new Map<string, string>();
  if (token === undefined) return { after: undefined, pending };

  const cursor = decodeCursor(token);
  if (cursor?.createdAt === LAUNCHER_CURSOR_MARK) return { after: cursor.id, pending };
  if (cursor?.createdAt !== LAUNCHER_SURFACE_CURSOR_MARK) return undefined;

  try {
    const value = JSON.parse(cursor.id) as { after?: unknown; pending?: unknown; capsuleId?: unknown } | null;
    if (!value || typeof value.after !== "string" || !value.after ||
      value.capsuleId !== (capsuleId ?? null) || !Array.isArray(value.pending) ||
      value.pending.length === 0 || value.pending.length > LAUNCHER_MAX_APPS) return undefined;
    const after = value.after;
    let previous: string | undefined;
    for (const entry of value.pending) {
      if (!Array.isArray(entry) || entry.length !== 2 ||
        typeof entry[0] !== "string" || !entry[0] || entry[0] > after ||
        (previous !== undefined && entry[0] <= previous) || typeof entry[1] !== "string" ||
        !isLauncherSurfaceCursor(entry[1])) return undefined;
      pending.set(entry[0], entry[1]);
      previous = entry[0];
    }
    return { after, pending };
  } catch {
    return undefined;
  }
}

export function encodeLauncherCursor(input: {
  readonly after: string | undefined;
  readonly pending: ReadonlyMap<string, string>;
  readonly capsuleId: string | undefined;
  readonly hasMoreApps: boolean;
}): string | undefined {
  const { after, pending, capsuleId, hasMoreApps } = input;
  if (pending.size > 0) {
    return encodeCursor({
      createdAt: LAUNCHER_SURFACE_CURSOR_MARK,
      id: JSON.stringify({
        after,
        pending: [...pending].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0),
        capsuleId: capsuleId ?? null,
      }),
    });
  }
  return hasMoreApps && after
    ? encodeCursor({ createdAt: LAUNCHER_CURSOR_MARK, id: after })
    : undefined;
}
