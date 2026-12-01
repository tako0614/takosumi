import { expect, test } from "bun:test";
import { main } from "../../../cli/src/main.ts";
import { requestDeployControlApi } from "../../../cli/src/cli-deploy-control-api.ts";

const quietIo = {
  stdout: (_line: string) => {},
  stderr: (_line: string) => {},
};

test.each([
  [200, 1, 0],
  [503, 2, 0],
  [403, 1, 1],
  [404, 1, 1],
])("apps install status keeps the same read route after HTTP %i", async (firstStatus, readCount, exitCode) => {
  const receipt = {
    installPlan: { id: "ip_saved", operation: "install", mode: "attempt", phase: "awaiting_input" },
    userAction: { kind: "provide_inputs" },
  };
  const requests: Array<{ method: string; path: string; auth: string | null; key: string | null; cache: string | null }> = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests.push({
        method: request.method,
        path: new URL(request.url).pathname,
        auth: request.headers.get("authorization"),
        key: request.headers.get("idempotency-key"),
        cache: request.headers.get("cache-control"),
      });
      if (requests.length === 1 && firstStatus !== 200) {
        return Response.json({error: {code: "fixture_response", message: "fixture response"}}, {status: firstStatus});
      }
      return Response.json(receipt);
    },
  });
  const stdout: string[] = [];
  const stderr: string[] = [];
  try {
    expect(await main([
      "apps", "install", "--status", "ip_saved", "--url", server.url.origin, "--token", "fixture-read-pat", "--json",
    ], { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) })).toBe(exitCode);
    expect(requests).toEqual(Array.from({length: readCount}, () => ({
      method: "GET", path: "/api/v1/install-plans/ip_saved", auth: "Bearer fixture-read-pat", key: null, cache: "no-cache",
    })));
    expect(stdout.map((line) => JSON.parse(line))).toEqual(exitCode === 0 ? [receipt] : []);
    expect(stderr).toEqual(exitCode === 0 ? [] : ["fixture response"]);
  } finally { await server.stop(true); }
});

test.each([
  ["--status"],
  ["--status=.."],
  ["--status=ip%2Fsaved"],
  ["--status=ip_saved", "--git", "https://git.example.test/app.git"],
  ["--status=ip_saved", "--resume-legacy-workspace", "ws_saved"],
  ["--status=ip_saved", "--idempotency-key", "saved-key"],
  ["--status=ip_saved", "--status=ip_other"],
  ["--status=ip_saved", "unexpected"],
  ["--status=ip_saved", "--token="],
  ["--status=ip_saved", "--token"],
  ["--status=ip_saved", "--url="],
  ["--status=ip_saved", "--deploy-control-url"],
  ["--status=ip_saved", "--url", "https://a.example.test", "--deploy-control-url", "https://b.example.test"],
])("apps install status rejects invalid IDs and creation options", async (...flags) => {
  const originalFetch = globalThis.fetch;
  const originalToken = process.env.TAKOSUMI_ACCOUNT_TOKEN;
  const originalUrl = process.env.TAKOSUMI_DEPLOY_CONTROL_URL;
  process.env.TAKOSUMI_ACCOUNT_TOKEN = "fixture-account-pat";
  process.env.TAKOSUMI_DEPLOY_CONTROL_URL = "https://takosumi.example.test";
  let requests = 0;
  globalThis.fetch = (async () => {
    requests += 1;
    return Response.json({});
  }) as typeof fetch;
  try {
    expect(await main(["apps", "install", ...flags], quietIo)).toBe(2);
    expect(requests).toBe(0);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalToken === undefined) delete process.env.TAKOSUMI_ACCOUNT_TOKEN;
    else process.env.TAKOSUMI_ACCOUNT_TOKEN = originalToken;
    if (originalUrl === undefined) delete process.env.TAKOSUMI_DEPLOY_CONTROL_URL;
    else process.env.TAKOSUMI_DEPLOY_CONTROL_URL = originalUrl;
  }
});

test.each([
  { installPlan: { id: "ip_other", mode: "attempt", phase: "awaiting_input" }, userAction: { kind: "provide_inputs" } },
  { installPlan: { id: "ip_saved", phase: "planning" }, userAction: { kind: "wait" } },
  { installPlan: { id: "ip_saved", mode: "attempt", phase: "planning" }, userAction: { kind: "unknown" } },
  { installPlan: { id: "ip_saved", mode: "attempt", phase: "awaiting_input" }, userAction: { kind: "provide_inputs" }, invalidated: "unknown" },
  { installPlan: { id: "ip_saved", mode: "attempt", phase: "reviewable" }, userAction: { kind: "review_run" }, invalidated: "workspace_management_changed" },
  {
    installPlan: { id: "ip_saved", mode: "attempt", phase: "awaiting_input" },
    userAction: { kind: "retry", code: "install_attempt_expired", restart: false },
    invalidated: "install_attempt_expired",
  },
])("apps install status refuses an unrelated or unrecognized receipt", async (receipt) => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests += 1;
    return Response.json(receipt);
  }) as typeof fetch;
  const stdout: string[] = [];
  try {
    expect(await main([
      "apps", "install", "--status", "ip_saved", "--url", "https://takosumi.example.test", "--token", "account-pat", "--json",
    ], { ...quietIo, stdout: (line) => stdout.push(line) })).toBe(1);
    expect(requests).toBe(1);
    expect(stdout).toEqual([]);
  } finally { globalThis.fetch = originalFetch; }
});

test("apps install status displays an abandoned attempt and its current action", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json({
    installPlan: { id: "ip_expired", mode: "attempt", phase: "awaiting_input" },
    userAction: { kind: "retry", code: "install_attempt_expired", restart: true },
    invalidated: "install_attempt_expired",
  })) as typeof fetch;
  const stdout: string[] = [];
  try {
    expect(await main([
      "apps", "install", "--status", "ip_expired", "--url", "https://takosumi.example.test", "--token", "account-pat",
    ], { ...quietIo, stdout: (line) => stdout.push(line) })).toBe(0);
    expect(stdout.join("\n")).toContain("ip_expired");
    expect(stdout.join("\n")).toContain("This install attempt is invalidated.");
    expect(stdout.join("\n")).toContain("Next action: retry");
  } finally { globalThis.fetch = originalFetch; }
});

test("apps install creates a workspace-less attempt through the new route", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    return Response.json({ installPlan: { id: "ip_new", phase: "syncing_source" } }, { status: 201 });
  }) as typeof fetch;
  const stdout: string[] = [];
  try {
    expect(await main([
      "apps", "install", "--git", "https://git.example.test/team/app.git",
      "--ref", "main", "--path", "deploy", "--app-name", "Weather",
      "--environment", "staging", "--url", "https://takosumi.example.test", "--json",
      "--token", "account-pat",
    ], { stdout: (line) => stdout.push(line), stderr: quietIo.stderr })).toBe(0);
    expect(requests).toHaveLength(1);
    expect(new URL(requests[0]!.url).pathname).toBe("/api/v1/install-plans");
    expect(requests[0]!.method).toBe("POST");
    expect(requests[0]!.headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/u);
    expect(requests[0]!.headers.get("authorization")).toBe("Bearer account-pat");
    expect(await requests[0]!.json()).toEqual({
      mode: "attempt",
      source: { url: "https://git.example.test/team/app.git", ref: "main", path: "deploy" },
      capsule: { name: "Weather", environment: "staging" },
    });
    expect(JSON.parse(stdout.join("\n")).installPlan.id).toBe("ip_new");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("apps install preserves a user idempotency key on the legacy 404 fallback", async () => {
  const originalFetch = globalThis.fetch;
  const paths: string[] = [];
  const requests: Request[] = [];
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    const url = new URL(request.url);
    paths.push(url.pathname);
    if (paths.length === 1) return new Response("route missing", { status: 404 });
    return Response.json({ installPlan: { id: "ip_legacy", phase: "syncing_source", workspaceId: "ws_legacy" } }, { status: 201 });
  }) as typeof fetch;
  try {
    expect(await main([
      "apps", "install", "--git", "https://git.example.test/team/app.git",
      "--workspace", "ws_legacy", "--url", "https://takosumi.example.test",
      "--token", "account-pat", "--idempotency-key", "retry-key-7",
    ], quietIo)).toBe(0);
    expect(paths).toEqual([
      "/api/v1/install-plans",
      "/api/v1/workspaces/ws_legacy/install-plans",
    ]);
    expect(requests.map((request) => request.headers.get("idempotency-key"))).toEqual([
      "retry-key-7",
      "retry-key-7",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("apps install without a workspace reports 404 without retrying a legacy route", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests += 1;
    return new Response("route missing", { status: 404 });
  }) as typeof fetch;
  const stderr: string[] = [];
  try {
    expect(await main([
      "apps", "install", "--git", "https://git.example.test/team/app.git",
      "--url", "https://takosumi.example.test", "--token", "account-pat",
    ], { stdout: quietIo.stdout, stderr: (line) => stderr.push(line) })).toBe(1);
    expect(requests).toBe(1);
    expect(stderr.join("\n")).toContain("Workspace-less app install is not available");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("apps install never falls back on non-404 errors", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests += 1;
    return Response.json({ error: { message: "denied" } }, { status: 403 });
  }) as typeof fetch;
  const stderr: string[] = [];
  try {
    expect(await main([
      "apps", "install", "--git", "https://git.example.test/team/app.git",
      "--workspace", "ws_legacy", "--url", "https://takosumi.example.test", "--token", "account-pat",
    ], { stdout: quietIo.stdout, stderr: (line) => stderr.push(line) })).toBe(1);
    expect(requests).toBe(1);
    expect(JSON.parse(stderr[0]!)).toMatchObject({ kind: "install_attempt_key", idempotencyKey: expect.any(String) });
    expect(stderr[1]).toBe("denied");
    expect(stderr).toHaveLength(2);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("an unclassified 404 cannot move the install POST into another Workspace", async () => {
  const originalFetch = globalThis.fetch;
  const paths: string[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  globalThis.fetch = (async (input) => {
    paths.push(new URL(String(input)).pathname);
    if (paths.length === 1) return new Response("<h1>404 from proxy</h1>", {
      status: 404, headers: { "content-type": "text/html" },
    });
    return Response.json({ installPlan: { id: "ip_other_scope", phase: "syncing_source" } });
  }) as typeof fetch;
  try {
    expect(await main(["apps", "install", "--git", "https://git.example.test/team/app.git", "--workspace", "ws_legacy",
      "--url", "https://takosumi.example.test", "--token", "account-pat"], {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
    })).toBe(1);
    expect(paths).toEqual(["/api/v1/install-plans"]);
    expect(stdout).toEqual([]);
    expect(stderr.join("\n")).toContain("--idempotency-key");
    expect(stderr.join("\n")).toContain("Omit --workspace");
  } finally { globalThis.fetch = originalFetch; }
});

test("apps install cannot confirm a saved attempt from a different legacy Workspace", async () => {
  const originalFetch = globalThis.fetch;
  const paths: string[] = [];
  const stdout: string[] = [];
  globalThis.fetch = (async (input) => {
    paths.push(new URL(String(input)).pathname);
    return Response.json({ installPlan: { id: "ip_fixture", phase: "syncing_source", workspaceId: "ws_other" } });
  }) as typeof fetch;
  try {
    expect(await main(["apps", "install", "--git", "https://git.example.test/team/app.git",
      "--resume-legacy-workspace", "ws_legacy", "--idempotency-key", "saved-key",
      "--url", "https://takosumi.example.test", "--token", "account-pat"], { ...quietIo, stdout: (line) => stdout.push(line) })).toBe(1);
    expect(paths).toEqual(["/api/v1/workspaces/ws_legacy/install-plans"]);
    expect(stdout).toEqual([]);
  } finally { globalThis.fetch = originalFetch; }
});

test.each(["app", "legacy"])("apps install stays on the selected route when the %s route redirects", async (scope) => {
  const directPath = "/api/v1/install-plans";
  const legacyPath = "/api/v1/workspaces/ws_legacy/install-plans";
  const redirectPath = scope === "app" ? directPath : legacyPath;
  const expectedPaths = scope === "app" ? [directPath] : [directPath, legacyPath];
  const requests: Array<{ method: string; path: string; key: string | null }> = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push({ method: request.method, path, key: request.headers.get("idempotency-key") });
      if (path === redirectPath) return Response.redirect(new URL("/moved", request.url), 307);
      if (path === directPath) return Response.json({ error: "not_found" }, { status: 404 });
      return Response.json({ installPlan: { id: "ip_fixture", phase: "syncing_source", workspaceId: "ws_legacy" } }, { status: 201 });
    },
  });
  try {
    expect(await main([
      "apps", "install", "--git", "https://git.example.test/team/app.git", "--workspace", "ws_legacy",
      "--idempotency-key", "retained-key", "--url", server.url.origin, "--token", "synthetic-fixture-pat", "--json",
    ], { stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line) })).toBe(1);
    expect(requests).toEqual(expectedPaths.map((path) => ({ method: "POST", path, key: "retained-key" })));
    expect(stdout).toEqual([]);
    expect(stderr.join("\n")).toContain("--idempotency-key");
  } finally { await server.stop(true); }
});

test.each([
  { installPlan: { id: "ip_fixture", phase: "checking" } },
  { installPlan: { id: "ip_fixture", phase: "planning", operation: "revision" } },
])("apps install rejects an unrelated or unrecognized receipt", async (body) => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async () => Response.json(body)) as typeof fetch;
  const stdout: string[] = [];
  const stderr: string[] = [];
  try {
    expect(await main(["apps", "install", "--git", "https://git.example.test/team/app.git",
      "--url", "https://takosumi.example.test", "--token", "account-pat"], {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
    })).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join("\n")).toContain("--idempotency-key");
  } finally { globalThis.fetch = originalFetch; }
});

test("apps list without a workspace does not retry a legacy route on 404", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests += 1;
    return Response.json({ error: { message: "missing" } }, { status: 404 });
  }) as typeof fetch;
  try {
    expect(await main(["apps", "list", "--url", "https://takosumi.example.test", "--token", "account-pat"], quietIo)).toBe(1);
    expect(requests).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("apps list uses the legacy route only after a 404 and explicit workspace", async () => {
  const originalFetch = globalThis.fetch;
  const paths: string[] = [];
  globalThis.fetch = (async (input) => {
    const pathname = new URL(String(input)).pathname;
    paths.push(pathname);
    if (paths.length === 1) return Response.json({ error: { message: "missing" } }, { status: 404 });
    return Response.json({ installedApps: [{ capsuleId: "cap_1", name: "Weather", state: "installed" }], complete: true });
  }) as typeof fetch;
  try {
    expect(await main(["apps", "list", "--workspace", "ws_legacy", "--url", "https://takosumi.example.test", "--token", "account-pat"], quietIo)).toBe(0);
    expect(paths).toEqual([
      "/api/v1/apps",
      "/api/v1/workspaces/ws_legacy/installed-apps",
    ]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("apps list follows nextCursor on the apps route and combines both pages", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    return requests.length === 1
      ? Response.json({ apps: [{ capsuleId: "cap_1" }], nextCursor: "cursor 2" })
      : Response.json({ apps: [{ capsuleId: "cap_2" }] });
  }) as typeof fetch;
  const stdout: string[] = [];
  try {
    expect(await main([
      "apps", "list", "--url", "https://takosumi.example.test", "--token", "account-pat", "--json",
    ], { stdout: (line) => stdout.push(line), stderr: quietIo.stderr })).toBe(0);
    expect(requests.map((request) => new URL(request.url).pathname + new URL(request.url).search)).toEqual([
      "/api/v1/apps",
      "/api/v1/apps?cursor=cursor%202",
    ]);
    expect(requests.map((request) => request.headers.get("authorization"))).toEqual([
      "Bearer account-pat",
      "Bearer account-pat",
    ]);
    const result = JSON.parse(stdout.join("\n"));
    expect(result.apps.map((app: { capsuleId: string }) => app.capsuleId)).toEqual(["cap_1", "cap_2"]);
    expect(result.nextCursor).toBeUndefined();
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("apps list uses the localized app name and keeps the app ID and state visible", async () => {
  const response = { apps: [
    { capsuleId: "cap_managed", name: "app-4826183c-2ac8-43ef-9dc2-b37e08b1659b",
      displayName: { ja: "チームの掲示板", en: "Team board" }, state: "uninstalling" },
    { capsuleId: "cap_legacy", name: "legacy-deploy", displayName: "Existing app", state: "installed" },
    { capsuleId: "cap_plain", name: "plain-app", state: "installed" },
    { capsuleId: "cap_multiline", name: "multiline-app",
      displayName: { ja: "名前\n2行目", en: "Name\nsecond line" }, state: "installed" },
  ] };
  const originalLanguage = process.env.TAKOSUMI_LANG;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = (async (input) => {
    expect(new URL(String(input)).pathname).toBe("/api/v1/apps");
    return Response.json(response);
  }) as typeof fetch;
  const args = ["apps", "list", "--url", "https://takosumi.example.test", "--token", "account-pat"];
  const stdout: string[] = [];
  const io = { ...quietIo, stdout: (line: string) => stdout.push(line) };
  try {
    for (const [language, label] of [["ja", "チームの掲示板"], ["en", "Team board"]] as const) {
      process.env.TAKOSUMI_LANG = language;
      expect(await main(args, io)).toBe(0);
      expect(stdout.pop()).toBe([
        `${label} (cap_managed) — uninstalling`,
        "Existing app (cap_legacy) — installed",
        "plain-app (cap_plain) — installed",
        "multiline-app (cap_multiline) — installed",
      ].join("\n"));
    }
    expect(await main([...args, "--json"], io)).toBe(0);
    expect(JSON.parse(stdout.pop()!)).toEqual(response);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalLanguage === undefined) delete process.env.TAKOSUMI_LANG;
    else process.env.TAKOSUMI_LANG = originalLanguage;
  }
});

test("apps list paginates the legacy installed-apps route after a 404", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    requests.push(request);
    if (requests.length === 1) return Response.json({ error: { message: "missing" } }, { status: 404 });
    return requests.length === 2
      ? Response.json({ installedApps: [{ id: "cap_1" }], nextCursor: "legacy-page-2" })
      : Response.json({ installedApps: [{ id: "cap_2" }] });
  }) as typeof fetch;
  const stdout: string[] = [];
  try {
    expect(await main([
      "apps", "list", "--workspace", "ws_legacy", "--url", "https://takosumi.example.test", "--token", "account-pat", "--json",
    ], { stdout: (line) => stdout.push(line), stderr: quietIo.stderr })).toBe(0);
    expect(requests.map((request) => new URL(request.url).pathname + new URL(request.url).search)).toEqual([
      "/api/v1/apps",
      "/api/v1/workspaces/ws_legacy/installed-apps",
      "/api/v1/workspaces/ws_legacy/installed-apps?cursor=legacy-page-2",
    ]);
    expect(JSON.parse(stdout.join("\n")).installedApps.map((app: { id: string }) => app.id)).toEqual(["cap_1", "cap_2"]);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("apps list rejects repeated cursors instead of looping", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests += 1;
    return Response.json({ apps: [], nextCursor: "repeat" });
  }) as typeof fetch;
  const stderr: string[] = [];
  try {
    expect(await main([
      "apps", "list", "--url", "https://takosumi.example.test", "--token", "account-pat",
    ], { stdout: quietIo.stdout, stderr: (line) => stderr.push(line) })).toBe(1);
    expect(requests).toBe(2);
    expect(stderr.join("\n")).toContain("repeated pagination cursor");
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test.each([
  { scenario: "initial authorization refusal", legacy: false, status: 403 },
  { scenario: "second page", legacy: false, status: 200 },
  { scenario: "second legacy page", legacy: true, status: 200 },
])("apps list ends an unfinished HTTP body on the $scenario", async ({ legacy, status }) => {
  const paths: string[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const appPath = "/api/v1/apps";
  const legacyPath = "/api/v1/workspaces/ws_legacy/installed-apps";
  const listPath = legacy ? legacyPath : appPath;
  const pagePath = `${listPath}?cursor=page-2`;
  const field = legacy ? "installedApps" : "apps";
  let stall = true;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      const path = url.pathname + url.search;
      paths.push(`${request.method} ${path}`);
      if (legacy && path === appPath) return new Response("route missing", { status: 404 });
      if (status === 200 && path === listPath) {
        return Response.json({ [field]: [{ capsuleId: "cap_first" }], nextCursor: "page-2" });
      }
      if (!stall && path === pagePath) return Response.json({ [field]: [{ capsuleId: "cap_second" }] });
      return new Response(new ReadableStream<Uint8Array>({
        start(controller) { controller.enqueue(new TextEncoder().encode("{")); },
      }), { status, headers: { "content-type": "application/json" } });
    },
  });
  const args = [
    "apps", "list", "--url", server.url.origin, "--token", "synthetic-fixture-pat", "--json",
    "--timeout-ms", "500", ...(legacy || status === 403 ? ["--workspace", "ws_legacy"] : []),
  ];
  const io = { stdout: (line: string) => stdout.push(line), stderr: (line: string) => stderr.push(line) };
  const command = main(args, io);
  let guard: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([command, new Promise<"fixture guard">(resolve => {
      guard = setTimeout(() => resolve("fixture guard"), 2_000);
    })]);
    expect(result).toBe(1);
    expect(stdout).toEqual([]);
    const expectedRequests = (status === 403 ? [appPath] : [
      ...(legacy ? [appPath] : []), listPath, pagePath,
    ]).map(path => `GET ${path}`);
    expect(paths).toEqual(expectedRequests);
    expect(stderr).toHaveLength(1);
    if (status === 403) {
      expect(stderr[0]).toBe("HTTP 403");
    } else {
      expect(stderr[0]).toContain("apps list");
      stall = false;
      stderr.length = 0;
      expect(await main(args, io)).toBe(0);
      expect(paths).toEqual([...expectedRequests, ...expectedRequests]);
      expect(stderr).toEqual([]);
      expect(stdout).toHaveLength(1);
      expect(JSON.parse(stdout[0]!)).toEqual({
        [field]: [{ capsuleId: "cap_first" }, { capsuleId: "cap_second" }],
      });
    }
  } finally {
    clearTimeout(guard);
    await server.stop(true);
    await command;
  }
});

test("apps list never falls back on a non-404 response", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests += 1;
    return Response.json({ error: { message: "denied" } }, { status: 403 });
  }) as typeof fetch;
  try {
    expect(await main([
      "apps", "list", "--workspace", "ws_legacy", "--url", "https://takosumi.example.test", "--token", "account-pat",
    ], quietIo)).toBe(1);
    expect(requests).toBe(1);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("apps routes use an Accounts PAT and never fall back to the operator token", async () => {
  const originalFetch = globalThis.fetch;
  const originalAccountsToken = process.env.TAKOSUMI_ACCOUNT_TOKEN;
  const originalOperatorToken = process.env.TAKOSUMI_DEPLOY_CONTROL_TOKEN;
  const authHeaders: Array<string | null> = [];
  globalThis.fetch = (async (_input, init) => {
    authHeaders.push(new Headers(init?.headers).get("authorization"));
    return Response.json({ apps: [] });
  }) as typeof fetch;
  try {
    process.env.TAKOSUMI_ACCOUNT_TOKEN = "account-pat";
    process.env.TAKOSUMI_DEPLOY_CONTROL_TOKEN = "operator-bearer";
    expect(await main(["apps", "list", "--url", "https://takosumi.example.test"], quietIo)).toBe(0);
    expect(authHeaders).toEqual(["Bearer account-pat"]);

    delete process.env.TAKOSUMI_ACCOUNT_TOKEN;
    const stderr: string[] = [];
    expect(await main(["apps", "list", "--url", "https://takosumi.example.test"], {
      stdout: quietIo.stdout,
      stderr: (line) => stderr.push(line),
    })).toBe(1);
    expect(authHeaders).toHaveLength(1);
    expect(stderr.join("\n")).toContain("Accounts PAT required");
  } finally {
    if (originalAccountsToken === undefined) delete process.env.TAKOSUMI_ACCOUNT_TOKEN;
    else process.env.TAKOSUMI_ACCOUNT_TOKEN = originalAccountsToken;
    if (originalOperatorToken === undefined) delete process.env.TAKOSUMI_DEPLOY_CONTROL_TOKEN;
    else process.env.TAKOSUMI_DEPLOY_CONTROL_TOKEN = originalOperatorToken;
    globalThis.fetch = originalFetch;
  }
});

test("default deploy-control API auth continues to use the operator token", async () => {
  const originalFetch = globalThis.fetch;
  const originalAccountsToken = process.env.TAKOSUMI_ACCOUNT_TOKEN;
  const originalOperatorToken = process.env.TAKOSUMI_DEPLOY_CONTROL_TOKEN;
  let authorization: string | null = null;
  globalThis.fetch = (async (_input, init) => {
    authorization = new Headers(init?.headers).get("authorization");
    return Response.json({ ok: true });
  }) as typeof fetch;
  try {
    process.env.TAKOSUMI_ACCOUNT_TOKEN = "account-pat";
    process.env.TAKOSUMI_DEPLOY_CONTROL_TOKEN = "operator-bearer";
    await requestDeployControlApi({
      path: "/api/v1/operator/fixtures",
      options: { url: "https://takosumi.example.test" },
    });
    expect(authorization).toBe("Bearer operator-bearer");
  } finally {
    if (originalAccountsToken === undefined) delete process.env.TAKOSUMI_ACCOUNT_TOKEN;
    else process.env.TAKOSUMI_ACCOUNT_TOKEN = originalAccountsToken;
    if (originalOperatorToken === undefined) delete process.env.TAKOSUMI_DEPLOY_CONTROL_TOKEN;
    else process.env.TAKOSUMI_DEPLOY_CONTROL_TOKEN = originalOperatorToken;
    globalThis.fetch = originalFetch;
  }
});

const uninstallReservation = {
  id: "uninstall_owned", phase: "scheduled",
  requestedAt: "2026-11-27T00:00:00Z", scheduledDestroyAt: "2026-12-04T00:00:00Z",
};
const scheduledUninstallResponse = {
  capsule: { id: "cap_owned", status: "uninstalled", uninstall: uninstallReservation },
  graceDays: 7,
};

const authorizationBlockedReservation = {
  ...uninstallReservation,
  blockedReason: "uninstall_requester_denied",
  authorizationRejectedAt: "2026-12-04T00:00:00Z",
};

test.each([
  { label: "authorization refusal", status: "uninstalled", reservation: authorizationBlockedReservation,
    markers: { blocked: true, authorizationRejected: true } },
  { label: "unknown failure", status: "uninstalled",
    reservation: { ...uninstallReservation, blockedReason: "fixture-opaque-detail" },
    markers: { blocked: true } },
  { label: "unblocked reservation", status: "uninstalled", reservation: uninstallReservation, markers: {} },
  { label: "cancelled reservation", status: "active",
    reservation: { ...authorizationBlockedReservation, phase: "cancelled" }, markers: {} },
  { label: "completed teardown", status: "destroyed",
    reservation: { ...authorizationBlockedReservation, phase: "destroying" }, markers: {} },
])("apps uninstall --status safely reports $label", async ({ status, reservation, markers }) => {
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  const stdout: string[] = [];
  globalThis.fetch = (async (input, init) => {
    requests.push(new Request(input, init));
    return Response.json({ capsule: {
      id: "cap_owned", status,
      uninstall: { ...reservation, requester: { grant: { tokenId: "fixture-private-id" } } },
    } });
  }) as typeof fetch;
  try {
    expect(await main(["apps", "uninstall", "cap_owned", "--status", "--json", "--url", "https://takosumi.example.test", "--token", "account-pat"], {
      ...quietIo, stdout: line => stdout.push(line),
    })).toBe(0);
    expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([["GET", "/api/v1/capsules/cap_owned"]]);
    expect(JSON.parse(stdout[0]!)).toEqual({
      capsuleId: "cap_owned", status, uninstall: { ...uninstallReservation, phase: reservation.phase, ...markers },
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test.each([
  { mode: "--status", locale: "ja", phase: "scheduled", method: "GET", detail: "予約し直してください" },
  { mode: "--yes", locale: "en", phase: "scheduled", method: "POST", detail: "schedule it again" },
  { mode: "--status", locale: "en", phase: "destroying", method: "GET", detail: "Review the reservation" },
])("apps uninstall $mode explains an authorization refusal in $locale for $phase", async ({ mode, locale, phase, method, detail }) => {
  const originalFetch = globalThis.fetch;
  const originalLanguage = process.env.TAKOSUMI_LANG;
  const requests: Request[] = [];
  const stdout: string[] = [];
  globalThis.fetch = (async (input, init) => {
    requests.push(new Request(input, init));
    return Response.json({
      capsule: { ...scheduledUninstallResponse.capsule, uninstall: { ...authorizationBlockedReservation, phase } },
    }, { status: method === "POST" ? 202 : 200 });
  }) as typeof fetch;
  try {
    process.env.TAKOSUMI_LANG = locale;
    expect(await main(["apps", "uninstall", "cap_owned", mode, "--url", "https://takosumi.example.test", "--token", "account-pat"], {
      ...quietIo, stdout: line => stdout.push(line),
    })).toBe(0);
    expect(requests.map(request => request.method)).toEqual([method]);
    expect(stdout[0]).toContain(uninstallReservation.id);
    expect(stdout[0]).toContain(detail);
    expect(stdout[0]).not.toContain(authorizationBlockedReservation.blockedReason);
    if (phase === "destroying") expect(stdout[0]).not.toContain("cancel this reservation");
  } finally {
    globalThis.fetch = originalFetch;
    if (originalLanguage === undefined) delete process.env.TAKOSUMI_LANG;
    else process.env.TAKOSUMI_LANG = originalLanguage;
  }
});

test("apps uninstall calls the app-scoped uninstall route and returns the saved reservation", async () => {
  const originalFetch = globalThis.fetch;
  let request: Request | undefined;
  const stdout: string[] = [];
  globalThis.fetch = (async (input, init) => {
    request = new Request(input, init);
    return Response.json(scheduledUninstallResponse, { status: 202 });
  }) as typeof fetch;
  try {
    expect(await main(["apps", "uninstall", "cap_owned", "--yes", "--json", "--url", "https://takosumi.example.test", "--token", "account-pat"], {
      ...quietIo, stdout: (line) => stdout.push(line),
    })).toBe(0);
    expect(new URL(request!.url).pathname).toBe("/api/v1/capsules/cap_owned/uninstall");
    expect(request!.method).toBe("POST");
    expect(await request!.json()).toEqual({});
    expect(JSON.parse(stdout[0]!)).toEqual(scheduledUninstallResponse);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

const uninstallFixtureArgs = [
  "apps", "uninstall", "cap_owned", "--json", "--url", "https://takosumi.example.test", "--token", "account-pat",
];

test.each([
  { mode: "--status", method: "GET", path: "/api/v1/capsules/cap_owned", status: 200 },
  { mode: "--yes", method: "POST", path: "/api/v1/capsules/cap_owned/uninstall", status: 202 },
])("apps uninstall $mode bounds an unfinished successful body", async ({ mode, method, path, status }) => {
  const originalFetch = globalThis.fetch;
  const stdout: string[] = [];
  const stderr: string[] = [];
  const requests: Request[] = [];
  const payload = JSON.stringify(scheduledUninstallResponse);
  const encoder = new TextEncoder();
  let bodyController!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      bodyController = controller;
      controller.enqueue(encoder.encode(payload.slice(0, 12)));
    },
  });
  globalThis.fetch = (async (input, init) => {
    requests.push(new Request(input, init));
    return new Response(body, { status });
  }) as typeof fetch;
  const command = main([...uninstallFixtureArgs, mode, "--timeout-ms", "100"], {
    stdout: line => stdout.push(line), stderr: line => stderr.push(line),
  });
  let guard: ReturnType<typeof setTimeout> | undefined;
  let result: number | "fixture guard";
  try {
    result = await Promise.race([command, new Promise<"fixture guard">(resolve => {
      guard = setTimeout(() => resolve("fixture guard"), 500);
    })]);
  } finally {
    clearTimeout(guard);
    bodyController.enqueue(encoder.encode(payload.slice(12)));
    bodyController.close();
    await command;
    await Bun.sleep(0);
    globalThis.fetch = originalFetch;
  }
  expect(result).toBe(1);
  expect(requests.map(request => [request.method, new URL(request.url).pathname])).toEqual([[method, path]]);
  expect(requests[0]?.signal.aborted).toBe(true);
  expect(stdout).toEqual([]);
  expect(stderr.join("\n")).toContain("apps uninstall <app-id> --status");
  expect(stderr.join("\n")).not.toContain("--yes");
});

test.each([
  [401, false], [403, false], [404, false], [409, false],
  [408, true], [429, true], [503, true],
] as const)("apps uninstall distinguishes HTTP %i with an unreadable body", async (status, retryStatus) => {
  const originalFetch = globalThis.fetch;
  const requests: string[] = [];
  globalThis.fetch = (async (input, init) => {
    const request = new Request(input, init);
    requests.push(`${request.method} ${new URL(request.url).pathname}`);
    return new Response(new ReadableStream({
      start(controller) { controller.error(new Error("fixture private body failure")); },
    }), { status });
  }) as typeof fetch;
  try {
    for (const mode of ["--yes", "--status"]) {
      const stdout: string[] = [];
      const stderr: string[] = [];
      expect(await main([...uninstallFixtureArgs, mode], {
        stdout: line => stdout.push(line), stderr: line => stderr.push(line),
      })).toBe(1);
      expect(stdout).toEqual([]);
      expect(stderr[0]).toBe(`HTTP ${status}`);
      if (retryStatus) expect(stderr[1]).toContain("apps uninstall <app-id> --status");
      else expect(stderr).toHaveLength(1);
    }
    expect(requests).toEqual(["POST /api/v1/capsules/cap_owned/uninstall", "GET /api/v1/capsules/cap_owned"]);
  } finally { globalThis.fetch = originalFetch; }
});

test("apps uninstall rejects an invalid observation timeout before dispatch", async () => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  globalThis.fetch = (async () => {
    requests++;
    return Response.json(scheduledUninstallResponse);
  }) as typeof fetch;
  try {
    for (const flags of [["--yes", "--timeout-ms=0"], ["--status", "--timeout-ms"],
      ["--status", "--timeout-ms=120001"]]) {
      const stderr: string[] = [];
      expect(await main([...uninstallFixtureArgs, ...flags], {
        ...quietIo, stderr: line => stderr.push(line),
      })).toBe(2);
      expect(stderr[0]).toContain("--timeout-ms");
    }
    expect(requests).toBe(0);
  } finally { globalThis.fetch = originalFetch; }
});

test.each([
  { mode: "--status", method: "GET", path: "/api/v1/capsules/cap_owned" },
  { mode: "--yes", method: "POST", path: "/api/v1/capsules/cap_owned/uninstall" },
])("apps uninstall $mode does not follow a redirect", async ({ mode, method, path: originalPath }) => {
  const requests: string[] = [];
  const stdout: string[] = [];
  const stderr: string[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const path = new URL(request.url).pathname;
      requests.push(`${request.method} ${path}`);
      if (path === originalPath) return Response.redirect(new URL("/moved", request.url), 307);
      return Response.json(scheduledUninstallResponse, { status: 202 });
    },
  });
  try {
    const code = await main(["apps", "uninstall", "cap_owned", mode, "--url", server.url.origin, "--token", "synthetic-fixture-pat"], {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
    });
    expect(code).toBe(1);
    expect(stdout).toEqual([]);
    expect(requests).toEqual([`${method} ${originalPath}`]);
    if (mode === "--yes") expect(stderr.join("\n")).toContain("--status");
  } finally { await server.stop(true); }
});

test.each([
  ["a reservation for a different app", { capsule: { ...scheduledUninstallResponse.capsule, id: "cap_other" } }],
  ["a missing reservation", { capsule: { id: "cap_owned", status: "uninstalled" } }],
  ["a cancelled reservation", { capsule: { ...scheduledUninstallResponse.capsule, uninstall: { ...uninstallReservation, phase: "cancelled" } } }],
  ["an already-deleted marker on the wrong app", { capsule: { id: "cap_other", status: "destroyed" }, alreadyDeleted: true }],
])("apps uninstall treats %s as unconfirmed", async (_label, payload) => {
  const originalFetch = globalThis.fetch;
  let requests = 0;
  const stdout: string[] = [];
  const stderr: string[] = [];
  globalThis.fetch = (async () => { requests += 1; return Response.json(payload); }) as typeof fetch;
  try {
    expect(await main(["apps", "uninstall", "cap_owned", "--yes", "--json", "--url", "https://takosumi.example.test", "--token", "account-pat"], {
      stdout: (line) => stdout.push(line), stderr: (line) => stderr.push(line),
    })).toBe(1);
    expect(requests).toBe(1);
    expect(stdout).toEqual([]);
    expect(stderr.join("\n")).toContain("--status");
  } finally { globalThis.fetch = originalFetch; }
});

test("apps uninstall still accepts a matching already-deleted response", async () => {
  const originalFetch = globalThis.fetch;
  const payload = { capsule: { id: "cap_owned", status: "destroyed" }, alreadyDeleted: true };
  const stdout: string[] = [];
  globalThis.fetch = (async () => Response.json(payload)) as typeof fetch;
  try {
    expect(await main(["apps", "uninstall", "cap_owned", "--yes", "--json", "--url", "https://takosumi.example.test", "--token", "account-pat"], {
      ...quietIo, stdout: (line) => stdout.push(line),
    })).toBe(0);
    expect(JSON.parse(stdout[0]!)).toEqual(payload);
  } finally { globalThis.fetch = originalFetch; }
});

test("apps help names Accounts PAT auth and uses Japanese app terminology", async () => {
  const originalLanguage = process.env.TAKOSUMI_LANG;
  const stdout: string[] = [];
  try {
    process.env.TAKOSUMI_LANG = "ja";
    expect(await main(["apps"], { stdout: (line) => stdout.push(line), stderr: quietIo.stderr })).toBe(0);
    const help = stdout.join("\n");
    expect(help).toContain("アプリを表示");
    expect(help).toContain("アプリの導入試行を作成");
    expect(help).toContain("install --status <試行ID>");
    expect(help).toContain("アプリをアンインストール");
    expect(help).toContain("Accounts PAT");
    expect(help).toContain("TAKOSUMI_ACCOUNT_TOKEN");
    expect(help).not.toContain("app を");
    expect(help).not.toContain("install を");
    expect(help).not.toContain("uninstall を");
  } finally {
    if (originalLanguage === undefined) delete process.env.TAKOSUMI_LANG;
    else process.env.TAKOSUMI_LANG = originalLanguage;
  }
});


test("apps uninstall requires explicit confirmation before any API call", async () => {
  const originalFetch = globalThis.fetch;
  let calls = 0;
  const stderr: string[] = [];
  globalThis.fetch = (async () => { calls += 1; return Response.json({}); }) as typeof fetch;
  try {
    for (const flags of [[], ["--yes=false"], ["--yes=true"]]) {
      expect(await main(["apps", "uninstall", "cap_owned", ...flags, "--url", "https://takosumi.example.test", "--token", "account-pat"],
        { stdout: quietIo.stdout, stderr: (line) => stderr.push(line) })).toBe(2);
    }
    expect(calls).toBe(0);
    expect(stderr.every((line) => line.includes("--yes"))).toBe(true);
  } finally { globalThis.fetch = originalFetch; }
});


test("a business not_found response never retries install under another scope", async () => {
  const originalFetch = globalThis.fetch;
  const requests: Request[] = [];
  globalThis.fetch = (async (input, init) => {
    requests.push(new Request(input, init));
    return Response.json({ error: { code: "not_found", message: "Selected source was not found." } }, { status: 404 });
  }) as typeof fetch;
  try {
    expect(await main(["apps", "install", "--git", "https://git.example.test/private.git", "--workspace", "ws_legacy",
      "--url", "https://takosumi.example.test", "--token", "account-pat"], quietIo)).toBe(1);
    expect(requests).toHaveLength(1);
    expect(new URL(requests[0]!.url).pathname).toBe("/api/v1/install-plans");
  } finally { globalThis.fetch = originalFetch; }
});

for (const envelope of ["flat", "nested", "nested-with-request-id"] as const) {
  for (const command of ["list", "install"] as const) {
    test(`apps ${command} falls back on the ${envelope} route-not-found envelope`, async () => {
      const originalFetch = globalThis.fetch;
      const requests: Request[] = [];
      globalThis.fetch = (async (input, init) => {
        const request = new Request(input, init);
        requests.push(request);
        if (requests.length === 1) {
          return Response.json({ error: envelope === "flat"
            ? "not_found"
            : envelope === "nested"
              ? { code: "not_found" }
              : { code: "not_found", message: "not found", requestId: "req_route_missing" } }, { status: 404 });
        }
        return Response.json(command === "list"
          ? { installedApps: [], complete: true }
          : { installPlan: { id: "ip_legacy", phase: "syncing_source", workspaceId: "ws_legacy" } });
      }) as typeof fetch;
      try {
        expect(await main(["apps", command,
          ...(command === "install" ? ["--git", "https://git.example.test/team/app.git"] : []),
          "--workspace", "ws_legacy", "--url", "https://takosumi.example.test", "--token", "account-pat",
        ], quietIo)).toBe(0);
        expect(requests.map((request) => new URL(request.url).pathname)).toEqual([
          command === "list" ? "/api/v1/apps" : "/api/v1/install-plans",
          `/api/v1/workspaces/ws_legacy/${command === "list" ? "installed-apps" : "install-plans"}`,
        ]);
        if (command === "install") {
          expect(requests[1]!.headers.get("idempotency-key")).toBe(requests[0]!.headers.get("idempotency-key"));
        }
      } finally { globalThis.fetch = originalFetch; }
    });
  }
}

for (const command of ["list", "install"] as const) {
  test(`apps ${command} does not fall back when not_found includes resource details`, async () => {
    const originalFetch = globalThis.fetch;
    let requests = 0;
    globalThis.fetch = (async () => {
      requests += 1;
      return Response.json({
        error: { code: "not_found", message: "not found", requestId: "req_resource_missing", resourceId: "app_123" },
      }, { status: 404 });
    }) as typeof fetch;
    try {
      expect(await main(["apps", command,
        ...(command === "install" ? ["--git", "https://git.example.test/team/app.git"] : []),
        "--workspace", "ws_legacy", "--url", "https://takosumi.example.test", "--token", "account-pat",
      ], quietIo)).toBe(1);
      expect(requests).toBe(1);
    } finally { globalThis.fetch = originalFetch; }
  });
}
