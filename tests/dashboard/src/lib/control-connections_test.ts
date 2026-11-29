import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  getCapsuleProviderBindingSet,
  listConnections,
  listConnectionsWithSignal,
  listProviderConnections,
  listProviderConnectionsWithSignal,
  listReleaseOwnedProviderConnectionsWithSignal,
  appOwnershipAvailable,
  resetAppOwnershipCache,
  testConnection,
} from "../../../../dashboard/src/lib/control-api.ts";

const realFetch = globalThis.fetch;

function stubFetch(): () => readonly string[] {
  const calls: string[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL) => {
    calls.push(typeof input === "string" ? input : String(input));
    return new Response(
      JSON.stringify({
        apps: [],
        connections: [],
        providerConnections: [],
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }) as typeof fetch;
  return () => calls;
}

afterEach(() => {
  resetAppOwnershipCache();
  globalThis.fetch = realFetch;
});
beforeEach(() => { resetAppOwnershipCache(); });

describe("connection verification client", () => {
  test("the POST's response must contain an actual verification status", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      calls.push(`${init?.method} ${String(input)}`);
      return Response.json({ connection: { status: "verified" } });
    }) as typeof fetch;
    await expect(testConnection("conn_one")).resolves.toEqual({ status: "unconfirmed" });
    expect(calls).toEqual(["POST /api/v1/connections/conn_one/test"]);
  });

  test("retiring the verification owner before dispatch sends no POST", async () => {
    globalThis.fetch = (async () => { throw new Error("Unexpected request."); }) as typeof fetch;
    await expect(testConnection("conn_one", { isCurrent: () => false })).rejects.toHaveProperty("name", "AbortError");
  });
});

describe("connection list clients", () => {
  test("lists personal connections without a workspace", async () => {
    const calls = stubFetch();
    expect(await listConnections()).toEqual([]);
    expect(await listProviderConnections()).toEqual([]);
    expect(calls()).toEqual([
      "/api/v1/apps", "/api/v1/connections",
      "/api/v1/connections",
    ]);
  });

  test("uses normalized workspace ids only after apps 404", async () => {
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input); calls.push(url);
      return Response.json(url === "/api/v1/apps" ? { error: { code: "route_not_found" } } : {}, { status: url === "/api/v1/apps" ? 404 : 200 });
    }) as typeof fetch;
    expect(await listConnections(" space_1 ")).toEqual([]);
    expect(await listProviderConnections(" space_1 ")).toEqual([]);
    expect(await listReleaseOwnedProviderConnectionsWithSignal(" space_1 ")).toEqual([]);
    expect(calls).toEqual([
      "/api/v1/apps", "/api/v1/connections?workspaceId=space_1",
      "/api/v1/provider-connections?workspaceId=space_1",
      "/api/v1/provider-connections?workspaceId=space_1&projection=release-owned",
    ]);
  });

  test("a scoped Git connection read does not wait for a shared ownership request", async () => {
    const shared = Promise.withResolvers<Response>();
    const calls: string[] = [];
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(url);
      if (calls.length === 1) return shared.promise;
      expect(init?.cache).toBe("no-store");
      return Response.json(url === "/api/v1/apps" ? { apps: [] } : { connections: [{ id: "conn_git" }] });
    }) as typeof fetch;
    const oldCapability = appOwnershipAvailable();
    try {
      await expect(listConnections("selected", { cache: "no-store", isCurrent: () => true }))
        .resolves.toEqual([{ id: "conn_git" }]);
      expect(calls).toEqual(["/api/v1/apps", "/api/v1/apps", "/api/v1/connections"]);
    } finally {
      shared.resolve(Response.json({ apps: [] }));
      await oldCapability;
    }
  });

  test("scoped Git reads keep legacy route detection and retire before a fallback", async () => {
    const calls: string[] = [];
    let current = true;
    globalThis.fetch = (async (input: RequestInfo | URL) => {
      const url = String(input);
      calls.push(url);
      if (url === "/api/v1/apps") return Response.json({ error: { code: "route_not_found" } }, { status: 404 });
      return Response.json({ connections: [{ id: "conn_legacy" }] });
    }) as typeof fetch;
    await expect(listConnections(" ws_fixture ", { isCurrent: () => current }))
      .resolves.toEqual([{ id: "conn_legacy" }]);
    expect(calls).toEqual(["/api/v1/apps", "/api/v1/connections?workspaceId=ws_fixture"]);

    const beforeNavigation = Promise.withResolvers<Response>();
    globalThis.fetch = ((input: RequestInfo | URL) => {
      calls.push(String(input));
      return beforeNavigation.promise;
    }) as typeof fetch;
    const retired = listConnections("ws_fixture", { isCurrent: () => current });
    current = false;
    beforeNavigation.resolve(Response.json({ error: { code: "route_not_found" } }, { status: 404 }));
    await expect(retired).rejects.toMatchObject({ name: "AbortError" });
    expect(calls).toEqual(["/api/v1/apps", "/api/v1/connections?workspaceId=ws_fixture", "/api/v1/apps"]);
  });

  test("propagate cancellation to both connection discovery requests", async () => {
    const signals: AbortSignal[] = [];
    globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === "/api/v1/apps") return Promise.resolve(Response.json({ apps: [] }));
      return (
      new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (!signal) {
          reject(new Error("connection discovery omitted its AbortSignal"));
          return;
        }
        signals.push(signal);
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("aborted", "AbortError")),
          { once: true },
        );
      }));
    }) as typeof fetch;
    await appOwnershipAvailable();

    const controller = new AbortController();
    const pending = Promise.all([
      listConnectionsWithSignal("space_1", controller.signal),
      listProviderConnectionsWithSignal("space_1", controller.signal),
      listReleaseOwnedProviderConnectionsWithSignal(
        "space_1",
        controller.signal,
      ),
    ]);
    for (let round = 0; round < 20 && signals.length < 3; round += 1) await Promise.resolve();
    controller.abort();

    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(signals).toEqual([
      controller.signal,
      controller.signal,
      controller.signal,
    ]);
  });
});

describe("Capsule ProviderBinding client", () => {
  test("keeps only the canonical read route", async () => {
    const calls: Array<{ readonly url: string; readonly init?: RequestInit }> =
      [];
    const providerBindingSet = {
      id: "pbs_1",
      workspaceId: "ws_1",
      capsuleId: "cap_1",
      environment: "production",
      bindings: [
        {
          provider: "registry.opentofu.org/hashicorp/aws",
          connectionId: "conn_1",
        },
      ],
      createdAt: "2026-01-01T00:00:00.000Z",
      updatedAt: "2026-01-01T00:00:00.000Z",
    } as const;
    globalThis.fetch = (async (
      input: RequestInfo | URL,
      init?: RequestInit,
    ) => {
      calls.push({
        url: typeof input === "string" ? input : String(input),
        ...(init ? { init } : {}),
      });
      return new Response(JSON.stringify({ providerBindingSet }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;

    expect(await getCapsuleProviderBindingSet("cap_1")).toEqual(
      providerBindingSet,
    );

    expect(calls.map((call) => call.url)).toEqual([
      "/api/v1/capsules/cap_1/provider-bindings",
    ]);
    expect(JSON.stringify(calls)).not.toContain("providerConnectionSet");
    expect(JSON.stringify(calls)).not.toContain('"method":"PUT"');
  });
});
