import { afterEach, beforeEach, expect, jest, test } from "bun:test";
import { setImmediate as realSetImmediate } from "node:timers";
import { CONNECTIONS_PATH } from "takosumi-contract/connections";
import { runConnections } from "../../../cli/src/cli-connections-commands.ts";

const realFetch = globalThis.fetch;
const origin = "https://deploy.example.test";
const connectionId = "conn/fixture";
const testPath = `${CONNECTIONS_PATH}/conn%2Ffixture/test`;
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

function fixture(respond: (request: RequestInit) => Promise<Response> | Response) {
  const stdout: string[] = [];
  const stderr: string[] = [];
  const calls: Array<{ url: string; request: RequestInit }> = [];
  globalThis.fetch = (async (input, init) => {
    const request = init ?? {};
    calls.push({ url: String(input), request });
    return await respond(request);
  }) as typeof fetch;
  const run = (command: string, ...args: string[]) => runConnections([command, ...args, ...authOptions], {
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

test.each([200, 401, 403, 404, 408, 429, 503])("connections test preserves the distinction when an HTTP %i body stalls", async (status) => {
  const body = Promise.withResolvers<string>();
  const saved = { connections: [{ id: connectionId, status: "verified" }] };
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
    expect(stderr.join("\n")).toContain("takosumi connections list");
    expect(stderr.join("\n")).toContain("does not confirm this attempt");
    expect(await run("list", "--json")).toBe(0);
    expect(JSON.parse(stdout[0]!)).toEqual(saved);
    expect(calls.map(({ url, request }) => [url, request.method])).toEqual([
      [`${origin}${testPath}`, "POST"], [`${origin}${CONNECTIONS_PATH}`, "GET"],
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
  expect(stderr[0]).toContain("takosumi connections list");
  expect(calls).toHaveLength(1);
});

test("connections rejects an invalid deadline before making either request", async () => {
  const { calls, stdout, stderr, run } = fixture(() => Response.json({}));
  expect(await run("test", connectionId, "--timeout-ms")).toBe(2);
  expect(await run("list", "--timeout-ms", "120001")).toBe(2);
  expect(stdout).toEqual([]);
  expect(stderr).toHaveLength(2);
  expect(calls).toEqual([]);
});

test("connections list bounds unread headers and only a new command reads again", async () => {
  const held = Promise.withResolvers<Response>();
  const saved = { connections: [] };
  let reads = 0;
  const { calls, stdout, stderr, run } = fixture(() => ++reads === 1 ? held.promise : Response.json(saved));
  const outcome = observe(run("list", "--timeout-ms", "10", "--json"));
  jest.advanceTimersByTime(9);
  await flushContinuations();
  expect(outcome()).toBeUndefined();
  jest.advanceTimersByTime(1);
  await flushContinuations();
  expect(outcome()).toBe(1);
  expect(stdout).toEqual([]);
  expect(stderr).toEqual(["Connection list timed out after 10ms"]);
  expect(calls).toHaveLength(1);
  expect(calls[0]?.request.signal?.aborted).toBe(true);
  await expect(run("list", "--json")).resolves.toBe(0);
  expect(JSON.parse(stdout[0]!)).toEqual(saved);
  expect(calls.map(({ url, request }) => [url, request.method])).toEqual([
    [`${origin}${CONNECTIONS_PATH}`, "GET"], [`${origin}${CONNECTIONS_PATH}`, "GET"],
  ]);
  held.reject(new Error("late disconnected fixture headers"));
  await flushContinuations();
  expect(jest.getTimerCount()).toBe(0);
});
