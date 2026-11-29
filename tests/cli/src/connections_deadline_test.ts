import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { setImmediate as realSetImmediate } from "node:timers";
import { CONNECTIONS_PATH } from "takosumi-contract/connections";
import { runConnections } from "../../../cli/src/cli-connections-commands.ts";

const realFetch = globalThis.fetch;
const origin = "https://deploy.example.test";
const connectionId = "conn_fixture";
const showPath = `${CONNECTIONS_PATH}/${connectionId}`;
const testPath = `${showPath}/test`;
const authOptions = ["--url", origin, "--token", "fixture-operator-bearer"];

beforeEach(() => { jest.useFakeTimers(); });
afterEach(() => {
  jest.clearAllTimers();
  jest.useRealTimers();
  globalThis.fetch = realFetch;
});

async function flushContinuations(): Promise<void> {
  await new Promise<void>((resolve) => { realSetImmediate(resolve); });
}

function observe(promise: Promise<number>) {
  let result: number | undefined;
  void promise.then((value) => { result = value; });
  return () => result;
}

function fixture(respond: (request: RequestInit) => Promise<Response> | Response, target = authOptions) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const calls: Array<{ url: string; request: RequestInit }> = [];
  globalThis.fetch = (async (input, init) => {
    const request = init ?? {};
    calls.push({ url: String(input), request });
    return await respond(request);
  }) as typeof fetch;
  const run = (command: string, ...args: string[]) => runConnections([command, ...args, ...target], {
    stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
  });
  return { calls, stdout, stderr, run };
}

test("connections test returns the original success JSON and leaves no timer", async () => {
  const result = { status: "verified", detail: "fixture check" };
  const { calls, stdout, stderr, run } = fixture(() => Response.json(result));
  expect(await run("test", connectionId, "--json")).toBe(0);
  expect(JSON.parse(stdout[0]!)).toEqual(result);
  expect(stderr).toEqual([]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ url: `${origin}${testPath}`, request: { method: "POST", body: "{}", redirect: "error" } });
  expect(new Headers(calls[0]?.request.headers).get("authorization")).toBe("Bearer fixture-operator-bearer");
  expect(jest.getTimerCount()).toBe(0);
});

const workspaceId = "ws_fixture";
const workspaceRow = { id: connectionId, scope: "workspace", workspaceId, provider: "registry.example.test/example/test", status: "verified" };
const laterWorkspaceRow = { ...workspaceRow, id: "conn_later" };
const workspaceList = `${origin}${CONNECTIONS_PATH}?workspaceId=${workspaceId}`;

test("connections list reads all pages from the same selected Workspace", async () => {
  const cursor = "fixture+/cursor=";
  let reads = 0;
  const { calls, stdout, stderr, run } = fixture(() => ++reads === 1
    ? Response.json({ connections: [workspaceRow], nextCursor: cursor })
    : Response.json({ connections: [laterWorkspaceRow] }));
  expect(await run("list", "--workspace", workspaceId, "--json")).toBe(0);
  expect(JSON.parse(stdout[0]!)).toEqual({ connections: [workspaceRow, laterWorkspaceRow] });
  expect(stderr).toEqual([]);
  expect(calls.map(({ url }) => url)).toEqual([workspaceList, `${workspaceList}&cursor=${encodeURIComponent(cursor)}`]);
  for (const { request } of calls) {
    expect(request).toMatchObject({ method: "GET", redirect: "error" });
    expect(new Headers(request.headers).get("authorization")).toBe("Bearer fixture-operator-bearer");
  }
});

test("connections list keeps a single operator GET and its existing JSON", async () => {
  const body = { connections: [{ ...workspaceRow, scope: "operator", workspaceId: undefined }], extension: "existing" };
  const { calls, stdout, run } = fixture(() => Response.json(body));
  expect(await run("list", "--json")).toBe(0);
  expect(JSON.parse(stdout[0]!)).toEqual(JSON.parse(JSON.stringify(body)));
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ url: `${origin}${CONNECTIONS_PATH}`, request: { method: "GET" } });
  expect(calls[0]?.request.redirect).toBeUndefined();
});

test("connections list rejects a blank Workspace or invalid deadline before HTTP", async () => {
  const { calls, run } = fixture(() => Response.json({ connections: [] }));
  for (const args of [["--workspace"], ["--workspace="], ["--workspace", "   "], ["--timeout-ms", "120001"]]) {
    expect(await run("list", ...args, "--json")).toBe(2);
  }
  expect(calls).toEqual([]);
});

test.each([302, 401, 403, 404])("connections list returns the HTTP %i failure from the selected Workspace without fallback", async status => {
  const { calls, stdout, stderr, run } = fixture(() => new Response(null, {
    status, ...(status === 302 ? { headers: { location: "https://alternate.example.test/connections" } } : {}),
  }));
  expect(await run("list", "--workspace", workspaceId, "--json")).toBe(1);
  expect(stdout).toEqual([]);
  expect(stderr).toEqual([`HTTP ${status}`]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ url: workspaceList, request: { method: "GET", redirect: "error" } });
});

test("connections list applies --timeout-ms to the operator GET too", async () => {
  const { calls, stdout, stderr, run } = fixture(() => new Promise<Response>(() => {}));
  const outcome = observe(run("list", "--timeout-ms", "25", "--json"));
  jest.advanceTimersByTime(25);
  await flushContinuations();
  expect(outcome()).toBe(1);
  expect(stdout).toEqual([]);
  expect(stderr[0]).toContain("timed out after 25ms");
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ url: `${origin}${CONNECTIONS_PATH}`, request: { method: "GET" } });
});

test.each([
  { connections: [{ ...laterWorkspaceRow, workspaceId: "ws_other" }] },
  { connections: [{ ...laterWorkspaceRow, scope: "operator" }] },
  { connections: [workspaceRow] },
  { connections: [laterWorkspaceRow], nextCursor: "more" },
  { connections: [laterWorkspaceRow], nextCursor: null },
])("connections list refuses malformed or cross-Workspace pages without partial output %#", async secondPage => {
  let reads = 0;
  const { calls, stdout, run } = fixture(() => ++reads === 1
    ? Response.json({ connections: [workspaceRow], nextCursor: "more" })
    : Response.json(secondPage));
  expect(await run("list", "--workspace", workspaceId, "--json")).toBe(1);
  expect(stdout).toEqual([]);
  expect(calls).toHaveLength(2);
});

test.each([200, 403, 404])("connections list bounds all pages and preserves a second-page HTTP %i after headers", async status => {
  let reads = 0;
  const held = Promise.withResolvers<string>();
  const first = Promise.withResolvers<Response>();
  const { calls, stdout, stderr, run } = fixture(() => {
    const number = ++reads;
    if (number === 1) return first.promise;
    if (number === 2) return { status, ok: status === 200, text: () => held.promise } as Response;
    return Response.json({ connections: [laterWorkspaceRow] });
  });
  const outcome = observe(run("list", "--workspace", workspaceId, "--timeout-ms", "25", "--json"));
  jest.advanceTimersByTime(20);
  first.resolve(Response.json({ connections: [workspaceRow], nextCursor: "earlier" }));
  await flushContinuations();
  expect(calls).toHaveLength(2);
  expect(calls[1]?.request.signal).toBe(calls[0]?.request.signal);
  jest.advanceTimersByTime(4);
  await flushContinuations();
  expect(outcome()).toBeUndefined();
  jest.advanceTimersByTime(1);
  await flushContinuations();
  expect(outcome()).toBe(1);
  expect(stdout).toEqual([]);
  expect(calls.map(({ url }) => url)).toEqual([workspaceList, `${workspaceList}&cursor=earlier`]);
  expect(calls[1]?.request.signal?.aborted).toBe(true);
  expect(stderr[0]).toContain(status === 200 ? "timed out" : `HTTP ${status}`);
  held.resolve(JSON.stringify({ connections: [laterWorkspaceRow], nextCursor: "late" }));
  await flushContinuations();
  expect(calls).toHaveLength(2);
  if (status === 200) {
    expect(await run("list", "--workspace", workspaceId, "--json")).toBe(0);
    expect(JSON.parse(stdout[0]!)).toEqual({ connections: [laterWorkspaceRow] });
    expect(calls[2]?.url).toBe(workspaceList);
  }
});

test("connections list pins the initially selected environment URL and bearer", async () => {
  const originalUrl = process.env.TAKOSUMI_DEPLOY_CONTROL_URL;
  const originalToken = process.env.TAKOSUMI_DEPLOY_CONTROL_TOKEN;
  process.env.TAKOSUMI_DEPLOY_CONTROL_URL = origin;
  process.env.TAKOSUMI_DEPLOY_CONTROL_TOKEN = "fixture-workspace-selected";
  try {
    let reads = 0;
    const { calls, run } = fixture(() => {
      if (++reads !== 1) return Response.json({ connections: [laterWorkspaceRow] });
      process.env.TAKOSUMI_DEPLOY_CONTROL_URL = "https://alternate.example.test";
      process.env.TAKOSUMI_DEPLOY_CONTROL_TOKEN = "fixture-alternate";
      return Response.json({ connections: [workspaceRow], nextCursor: "later" });
    }, []);
    expect(await run("list", "--workspace", workspaceId, "--json")).toBe(0);
    expect(calls.map(({ url, request }) => [url, new Headers(request.headers).get("authorization")])).toEqual([
      [workspaceList, "Bearer fixture-workspace-selected"],
      [`${workspaceList}&cursor=later`, "Bearer fixture-workspace-selected"],
    ]);
  } finally {
    if (originalUrl === undefined) delete process.env.TAKOSUMI_DEPLOY_CONTROL_URL;
    else process.env.TAKOSUMI_DEPLOY_CONTROL_URL = originalUrl;
    if (originalToken === undefined) delete process.env.TAKOSUMI_DEPLOY_CONTROL_TOKEN;
    else process.env.TAKOSUMI_DEPLOY_CONTROL_TOKEN = originalToken;
  }
});

test.each([200, 401, 403, 404, 408, 429, 503])("connections test preserves the distinction when an HTTP %i body stalls", async (status) => {
  const body = Promise.withResolvers<string>();
  const saved = { connection: { id: connectionId, scope: "workspace", workspaceId: "ws_fixture", status: "verified" } };
  const { calls, stdout, stderr, run } = fixture((request) => request.method === "GET"
    ? Response.json(saved)
    : { status, ok: status === 200, text: () => body.promise } as Response);
  const outcome = observe(run("test", connectionId, "--timeout-ms", "25", "--json"));
  await flushContinuations();
  jest.advanceTimersByTime(24);
  await flushContinuations();
  expect(outcome()).toBeUndefined();
  expect(stderr).toEqual([]);
  jest.advanceTimersByTime(1);
  await flushContinuations();
  expect(outcome()).toBe(1);
  expect(stdout).toEqual([]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ url: `${origin}${testPath}`, request: { method: "POST" } });
  expect(calls[0]?.request.signal?.aborted).toBe(true);
  if (status === 401 || status === 403 || status === 404) {
    expect(stderr).toEqual([`HTTP ${status}`]);
  } else {
    expect(stderr.join("\n")).toContain("takosumi connections show <connection-id>");
    expect(stderr.join("\n")).toContain("does not confirm this attempt");
    expect(await run("show", connectionId, "--json")).toBe(0);
    expect(JSON.parse(stdout[0]!)).toEqual(saved);
    expect(calls.map(({ url, request }) => [url, request.method])).toEqual([
      [`${origin}${testPath}`, "POST"], [`${origin}${showPath}`, "GET"],
    ]);
  }
  body.reject(new Error("late disconnected fixture body"));
  await flushContinuations();
  expect(outcome()).toBe(1);
  expect(jest.getTimerCount()).toBe(0);
});

test("connections test rejects a missing status without another request", async () => {
  const { calls, stdout, stderr, run } = fixture(() => Response.json({}));
  expect(await run("test", connectionId, "--json")).toBe(1);
  expect(stdout).toEqual([]);
  expect(stderr[0]).toContain("missing a valid status");
  expect(stderr[0]).toContain("takosumi connections show <connection-id>");
  expect(calls).toHaveLength(1);
});

test("connections rejects an invalid deadline before making either request", async () => {
  const { calls, stdout, stderr, run } = fixture(() => Response.json({}));
  expect(await run("test", connectionId, "--timeout-ms")).toBe(2);
  expect(await run("show", connectionId, "--timeout-ms", "120001")).toBe(2);
  expect(stdout).toEqual([]);
  expect(stderr).toHaveLength(2);
  expect(calls).toEqual([]);
});

test("connections show reads an exact Workspace connection with the same bearer", async () => {
  const saved = {
    id: connectionId, scope: "workspace", workspaceId: "ws_fixture", provider: "fixture/provider",
    status: "verified", verifiedAt: "2026-11-01T00:00:00Z",
  };
  const { calls, stdout, stderr, run } = fixture(() => Response.json({ connection: { ...saved, material: "omit" } }));
  expect(await run("show", connectionId, "--json")).toBe(0);
  expect(JSON.parse(stdout[0]!)).toEqual({ connection: saved });
  expect(stderr).toEqual([]);
  expect(calls).toHaveLength(1);
  expect(calls[0]).toMatchObject({ url: `${origin}${showPath}`, request: { method: "GET", redirect: "error" } });
  expect(new Headers(calls[0]?.request.headers).get("authorization")).toBe("Bearer fixture-operator-bearer");
});

test("connections show does not display a mismatched connection", async () => {
  const { calls, stdout, stderr, run } = fixture(() => Response.json({ connection: { id: "conn_wrong", status: "verified" } }));
  expect(await run("show", connectionId, "--json")).toBe(1);
  expect(stdout).toEqual([]);
  expect(stderr).toEqual(["Connection response did not match the requested ID or had no saved status."]);
  expect(calls).toHaveLength(1);
});

test("connections show bounds the body and only a new command reads again", async () => {
  const held = Promise.withResolvers<string>();
  const saved = { connection: { id: connectionId, status: "pending" } };
  let reads = 0;
  const { calls, stdout, stderr, run } = fixture(() => ++reads === 1
    ? { status: 200, ok: true, text: () => held.promise } as Response
    : Response.json(saved));
  const outcome = observe(run("show", connectionId, "--timeout-ms", "10", "--json"));
  await flushContinuations();
  jest.advanceTimersByTime(9);
  await flushContinuations();
  expect(outcome()).toBeUndefined();
  jest.advanceTimersByTime(1);
  await flushContinuations();
  expect(outcome()).toBe(1);
  expect(stdout).toEqual([]);
  expect(stderr).toEqual(["Connection show timed out after 10ms"]);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.request.signal?.aborted).toBe(true);
  await expect(run("show", connectionId, "--json")).resolves.toBe(0);
  expect(JSON.parse(stdout[0]!)).toEqual(saved);
  expect(calls.map(({ url, request }) => [url, request.method])).toEqual([
    [`${origin}${showPath}`, "GET"], [`${origin}${showPath}`, "GET"],
  ]);
  held.reject(new Error("late disconnected fixture body"));
  await flushContinuations();
  expect(jest.getTimerCount()).toBe(0);
});
