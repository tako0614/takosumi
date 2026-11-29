/**
 * Tests for the StateVersion client functions on the session `/api/v1/*`
 * surface (Capsule detail GUI). Pure-logic tests in the same style
 * as `router-fallbacks_test.ts` / `views/graph/graph-layering_test.ts`,
 * runnable under `bun test`. They lock in the EXACT path + method each client fn
 * calls (so a drift from the server route contract in
 * accounts/service/src/control-routes.ts fails loudly) and the
 * public-only projection the read returns.
 *
 *   GET  /api/v1/capsules/:id/state-versions       -> { stateVersions: [...] }
 *   GET  /api/v1/state-versions/:id                -> { stateVersion: {...} }
 *   POST /api/v1/state-versions/:id/rollback-plan  -> { run: { id } }
 *
 * The rollback envelope is the public Run wrapper the existing `extractRunId`
 * reads, so the view can navigate to /runs/:id through the normal approve/apply
 * flow.
 */
import { afterEach, describe, expect, jest, test } from "bun:test";
import { setImmediate as realSetImmediate } from "node:timers";
import {
  createStateVersionRollbackPlan,
  extractRunId,
  getStateVersion,
  listActivity,
  listStateVersions,
  type PublicStateVersion,
} from "../../../../dashboard/src/lib/control-api.ts";

interface Captured {
  readonly url: string;
  readonly method: string;
  readonly signal?: AbortSignal | null;
}

const realFetch = globalThis.fetch;

/** Install a fetch stub that records the request and replies with `body`. */
function stubFetch(body: unknown, status = 200): () => Captured {
  let captured: Captured | undefined;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    captured = {
      url: typeof input === "string" ? input : String(input),
      method: (init?.method ?? "GET").toUpperCase(),
      signal: init?.signal,
    };
    return new Response(JSON.stringify(body), {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return () => {
    if (!captured) throw new Error("fetch was not called");
    return captured;
  };
}

afterEach(() => {
  globalThis.fetch = realFetch;
});

const STATE_VERSION: PublicStateVersion = {
  id: "state_1",
  workspaceId: "workspace_1",
  capsuleId: "capsule_1",
  environment: "production",
  generation: 3,
  createdByRunId: "run_apply_1",
  createdAt: "2026-06-09T00:00:00.000Z",
};

describe("listStateVersions", () => {
  test("GETs the Capsule StateVersion route and unwraps `stateVersions`", async () => {
    const captured = stubFetch({ stateVersions: [STATE_VERSION] });
    const rows = await listStateVersions("capsule 1");
    const req = captured();
    expect(req.method).toBe("GET");
    // The Capsule id is URL-encoded into the path.
    expect(req.url).toBe("/api/v1/capsules/capsule%201/state-versions");
    expect(rows).toEqual([STATE_VERSION]);
  });

  test("forwards an optional cancellation signal to the request", async () => {
    const controller = new AbortController();
    const captured = stubFetch({ stateVersions: [STATE_VERSION] });

    await listStateVersions("capsule_1", { signal: controller.signal });

    expect(captured().signal).toBe(controller.signal);
  });

  test("keeps the cancellation signal on every paginated request", async () => {
    const controller = new AbortController();
    const signals: (AbortSignal | null | undefined)[] = [];
    let requests = 0;
    globalThis.fetch = async (_input, init) => {
      signals.push(init?.signal);
      requests += 1;
      const body =
        requests === 1
          ? { stateVersions: [], nextCursor: "next-page" }
          : { stateVersions: [] };
      return new Response(JSON.stringify(body), {
        headers: { "content-type": "application/json" },
      });
    };

    await listStateVersions("capsule_1", { signal: controller.signal });

    expect(requests).toBe(2);
    expect(signals).toEqual([controller.signal, controller.signal]);
  });

  test("defaults to an empty list when the body omits `stateVersions`", async () => {
    stubFetch({});
    expect(await listStateVersions("capsule_1")).toEqual([]);
  });

  test.each([
    [200, { status: 0, code: "request_timeout" }],
    [403, { status: 403, isHttpStatusFallback: true }],
    [404, { status: 404, isHttpStatusFallback: true }],
  ] as const)("an opt-in deadline keeps HTTP %i decisions from the current page only", async (status, expected) => {
    jest.useFakeTimers();
    const calls: RequestInit[] = [];
    globalThis.fetch = async (_input, init) => {
      calls.push(init ?? {});
      if (calls.length === 1) return Response.json({ stateVersions: [STATE_VERSION], nextCursor: "earlier" });
      const response = Response.json({}, { status });
      Object.defineProperty(response, "json", { value: () => new Promise(() => {}) });
      return response;
    };
    try {
      const read = listStateVersions("capsule_1", { withDeadline: true, cache: "no-store" });
      const result = read.catch(error => error);
      await new Promise<void>(resolve => realSetImmediate(resolve));
      expect(calls.map(call => call.cache)).toEqual(["no-store", "no-store"]);
      expect(calls[1]?.signal).toBe(calls[0]?.signal);
      expect(jest.getTimerCount()).toBe(1);
      jest.advanceTimersByTime(30_000);
      await expect(result).resolves.toMatchObject(expected);
    } finally {
      jest.clearAllTimers();
      jest.useRealTimers();
    }
  });

  test("the bounded history stops pagination after the app retires during decoding", async () => {
    let current = true;
    let requests = 0;
    globalThis.fetch = async () => {
      requests += 1;
      const response = Response.json({});
      Object.defineProperty(response, "json", { value: async () => {
        current = false;
        return { stateVersions: [STATE_VERSION], nextCursor: "earlier" };
      } });
      return response;
    };
    await expect(listStateVersions("capsule_1", { withDeadline: true, isCurrent: () => current }))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(requests).toBe(1);
  });

  test("the projection never carries state storage or Output fields", async () => {
    stubFetch({ stateVersions: [STATE_VERSION] });
    const [row] = await listStateVersions("capsule_1");
    expect(row).toBeDefined();
    expect("objectKey" in (row as object)).toBe(false);
    expect("digest" in (row as object)).toBe(false);
    expect("outputsPublic" in (row as object)).toBe(false);
  });
});

describe("listActivity", () => {
  test("forwards an optional cancellation signal to the request", async () => {
    const controller = new AbortController();
    const captured = stubFetch({ events: [] });

    await listActivity("workspace_1", 100, { signal: controller.signal });

    expect(captured().url).toBe("/api/v1/workspaces/workspace_1/activity?limit=100");
    expect(captured().signal).toBe(controller.signal);
  });
});

describe("getStateVersion", () => {
  test("GETs the stateVersion route and unwraps `stateVersion`", async () => {
    const captured = stubFetch({ stateVersion: STATE_VERSION });
    const got = await getStateVersion("state 1");
    const req = captured();
    expect(req.method).toBe("GET");
    expect(req.url).toBe("/api/v1/state-versions/state%201");
    expect(got).toEqual(STATE_VERSION);
  });
});

describe("createStateVersionRollbackPlan", () => {
  test("POSTs the rollback-plan route", async () => {
    const captured = stubFetch({ run: { id: "run_plan_rollback" } }, 201);
    const envelope = await createStateVersionRollbackPlan("state 1");
    const req = captured();
    expect(req.method).toBe("POST");
    expect(req.url).toBe("/api/v1/state-versions/state%201/rollback-plan");
    // The envelope is the Run wrapper the run-id extractor understands, so
    // the view can navigate into the normal 変更を確認 → 承認 → 公開 flow.
    expect(extractRunId(envelope)).toBe("run_plan_rollback");
  });
});
