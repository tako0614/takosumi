import { expect, spyOn, test } from "bun:test";
import platformWorker, { type CloudflareWorkerEnv } from "../../../deploy/platform/worker.ts";
import { handlePlatformBrowserBillingRequest } from "../../../deploy/platform/browser-billing.ts";
import type { PlatformExtensionRoute } from "../../../deploy/platform/platform_extensions.ts";
import type { SharedAuthIdentity } from "../../../worker/src/shared_auth_rpc.ts";

const origin = "https://hosted.staging.example.test";
const cookie = "__Host-takosumi_hosted_session=synthetic-browser-session";
const root = "/api/v1/billing";
const start = { workspaceId: "ws_selected", operationKey: "intent_original", planKey: "prepaid_10", consent: "subscription-checkout" };
const topUp = { workspaceId: "ws_selected", operationKey: "topup_original", amountMinor: 1000, checkoutConsent: "interactive-checkout" };
const cancel = { workspaceId: "ws_selected", operationKey: "cancel_original", consent: "cancel-subscription" };
const plan = { workspaceId: "ws_selected", operationKey: "plan_original", planKey: "prepaid_50", consent: "change-subscription-plan" };
function request(path = root + "?workspaceId=ws_selected", init: RequestInit = {}) {
  return new Request(origin + path, { ...init, headers: { cookie, ...Object.fromEntries(new Headers(init.headers)) } });
}
function post(path = root + "/subscription", body: unknown = start, headers: Record<string, string> = {}) {
  return request(path, { method: "POST", headers: { origin, "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body) });
}
function fixture() {
  const seen: { auth: Request[]; dashboard: { request: Request; session: unknown }[]; generic: Request[]; selected: number } = {
    auth: [], dashboard: [], generic: [], selected: 0,
  };
  const route: PlatformExtensionRoute = { basePath: root, handlerKey: "HOSTED", authDelivery: "context", workspaceContext: "query-required", ownsPathSubtree: true,
    contributions: [{ id: "shared-billing", slot: "workspace.billing", href: root, label: "Workspace billing", presentation: "link" }] };
  const rpc = {
    fetchSharedAuth: async () => new Response(null, { status: 204 }),
    authenticateSharedAuth: async function(value: Request): Promise<SharedAuthIdentity> {
      expect(this).toBe(rpc);
      seen.auth.push(value);
      return { kind: "authenticated", accountId: "tsub_canonical" };
    },
    resolveSharedAuthWorkspace: async () => { seen.selected++; return { kind: "forbidden" as const }; },
    fetchWorkspaceDashboard: async function(value: Request, session: unknown) {
      expect(this).toBe(rpc);
      seen.dashboard.push({ request: value, session });
      return new Response("synthetic private dashboard", { headers: { "cache-control": "public", "x-test-owner-response": "retained" } });
    },
    fetchAuthenticated: async (value: Request) => { seen.generic.push(value); return new Response("ordinary extension"); },
  };
  const env = {
    TAKOSUMI_SHARED_AUTH_PROFILE: "shared-account",
    TAKOSUMI_SHARED_AUTH_ORIGIN: origin,
    TAKOSUMI_ENVIRONMENT: "staging",
    TAKOSUMI_PLATFORM_EXTENSIONS: JSON.stringify([route]),
    HOSTED: rpc,
  };
  return { route, rpc, env, seen };
}
async function fetch(value: Request, env: ReturnType<typeof fixture>["env"]) {
  return await platformWorker.fetch(value, env as CloudflareWorkerEnv);
}

test("actual platform fetch captures RP cookie before generic stripping and sends the exact private session assertion", async () => {
  const f = fixture();
  const value = request(root + "?workspaceId=ws_outside_bounded_menu&format=json", { headers: {
    origin, "sec-fetch-site": "same-origin", accept: "application/json", "x-untrusted-extra": "strip-me",
  } });
  const result = await fetch(value, f.env);
  expect(result.status).toBe(200);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("x-test-owner-response")).toBe("retained");
  expect(f.seen.auth).toHaveLength(1);
  expect(f.seen.dashboard).toHaveLength(1);
  expect(f.seen.selected).toBe(0); // Reading billing must not invoke chooseWorkspace's POST.
  expect(f.seen.generic).toHaveLength(0);
  const forwarded = f.seen.dashboard[0]!;
  expect(forwarded.session).toEqual({ authKind: "session", subject: "tsub_canonical" });
  expect(Object.isFrozen(forwarded.session)).toBe(true);
  expect(forwarded.request.url).toBe(value.url);
  expect(forwarded.request.method).toBe("GET");
  expect([...forwarded.request.headers.keys()].sort()).toEqual(["accept", "cookie", "origin", "sec-fetch-site"]);
  expect(forwarded.request.headers.get("cookie")).toBe(cookie);
  expect(forwarded.request.headers.get("x-untrusted-extra")).toBeNull();
  expect(value.bodyUsed).toBe(false);
});

test("staging billing HTML adds only the authenticated RP and billing RPC timings", async () => {
  const f = fixture();
  const authenticate = f.rpc.authenticateSharedAuth;
  const dispatch = f.rpc.fetchWorkspaceDashboard;
  let now = 1_000;
  const clock = spyOn(performance, "now").mockImplementation(() => now);
  try {
    f.rpc.authenticateSharedAuth = async function (incoming) {
      const identity = await authenticate.call(this, incoming);
      now += 24;
      return identity;
    };
    f.rpc.fetchWorkspaceDashboard = async function (incoming, session) {
      await dispatch.call(this, incoming, session);
      now += 36;
      return new Response("<h1>Workspace billing</h1>", { headers: {
        "content-type": "text/html; charset=utf-8",
        "content-language": "ja",
        "server-timing": "tk_hosted_billing_workspace;dur=8.0, tk_hosted_billing_reply;dur=1.0",
      } });
    };
    const result = await fetch(request(root + "?workspaceId=ws_selected&lang=ja", { headers: {
      accept: "text/html",
      "server-timing": "client_supplied;dur=123",
    } }), f.env);
    expect(result.status).toBe(200);
    expect(result.headers.get("server-timing")).toBe(
      "tk_hosted_billing_workspace;dur=8.0, tk_hosted_billing_reply;dur=1.0, tk_billing_rp_auth;dur=24.0, tk_billing_rpc;dur=36.0",
    );
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(result.headers.get("content-language")).toBe("ja");
    expect(await result.text()).toBe("<h1>Workspace billing</h1>");
    expect(f.seen.auth).toHaveLength(1);
    expect(f.seen.auth[0]!.headers.has("server-timing")).toBe(false);
    expect(f.seen.dashboard).toHaveLength(1);
    expect(f.seen.dashboard[0]!.request.headers.has("server-timing")).toBe(false);
    expect(f.seen.dashboard[0]!.session).toEqual({ authKind: "session", subject: "tsub_canonical" });
  } finally {
    clock.mockRestore();
  }
});

test("billing timings leave JSON, actions, redirects, errors and financial leaves untouched", async () => {
  const existing = "tk_hosted_existing;dur=1.0";
  const view = root + "?workspaceId=ws_selected";
  for (const [value, status, contentType, expected] of [
    [request(view + "&format=json"), 200, "text/html", 200],
    [request(view), 200, "application/json", 200],
    [request(view), 206, "text/html", 206],
    [post(view, "workspaceId=ws_selected", { "content-type": "application/x-www-form-urlencoded" }), 200, "text/html", 200],
    [post(view, { workspaceId: "ws_selected" }), 303, "text/html", 200],
    [request(view), 303, "text/html", 303],
    [request(view), 401, "text/html", 401],
    [request(view), 503, "text/html", 503],
    [request(root + "/subscription?workspaceId=ws_selected"), 200, "text/html", 200],
  ] as const) {
    const f = fixture();
    f.rpc.fetchWorkspaceDashboard = async () => new Response(status === 303 ? null : "fixture", { status, headers: {
      "content-type": contentType,
      "server-timing": existing,
      ...(status === 303 ? { location: "https://console.example.test/original-view" } : {}),
    } });
    const response = await fetch(value, f.env);
    expect(response.status).toBe(expected);
    expect(response.headers.get("server-timing")).toBe(existing);
  }
  const anonymous = fixture();
  anonymous.rpc.authenticateSharedAuth = async () => ({ kind: "unauthenticated" });
  const denied = await fetch(request(view), anonymous.env);
  expect(denied.status).toBe(401);
  expect(denied.headers.get("server-timing")).toBeNull();
  expect(anonymous.seen.dashboard).toHaveLength(0);
});

test("exact staging billing base views generate a private auth trace, never forwarding a browser trace", async () => {
  const f = fixture();
  for (let i = 0; i < 2; i++) {
    expect((await fetch(request(), f.env)).status).toBe(200);
  }
  const traces = f.seen.auth.map((value) => value.headers.get("x-takosumi-internal-billing-trace"));
  expect(traces).toHaveLength(2);
  for (const trace of traces) expect(trace).toMatch(/^brpc_[0-9a-f]{32}$/u);
  expect(traces[0]).not.toBe(traces[1]);
  expect(f.seen.dashboard[0]!.request.headers.has("x-takosumi-internal-billing-trace")).toBe(false);
  expect((await fetch(post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }), f.env)).status).toBe(200);
  expect(f.seen.auth[2]!.headers.get("x-takosumi-internal-billing-trace")).toMatch(/^brpc_[0-9a-f]{32}$/u);
  expect(f.seen.dashboard[2]!.request.headers.has("x-takosumi-internal-billing-trace")).toBe(false);

  const forged = request(undefined, { headers: { "x-takosumi-internal-billing-trace": traces[0]! } });
  expect((await fetch(forged, f.env)).status).toBe(401);
  expect(f.seen.auth).toHaveLength(3);
});

test("base POST forwards only an exact selected Workspace view request with its original Cookie", async () => {
  const f = fixture();
  for (const [body, contentType] of [
    [JSON.stringify({ workspaceId: "ws_selected" }), "application/json"],
    ["workspaceId=ws_selected", "application/x-www-form-urlencoded"],
  ] as const) {
    const value = post(root + "?workspaceId=ws_selected", body, {
      "content-type": contentType, "sec-fetch-site": "same-origin",
    });
    const result = await fetch(value, f.env);
    expect(result.status).toBe(200);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    const forwarded = f.seen.dashboard.at(-1)!;
    expect(forwarded.request.url).toBe(value.url);
    expect(forwarded.request.method).toBe("POST");
    expect(forwarded.request.headers.get("cookie")).toBe(cookie);
    expect(forwarded.request.headers.get("origin")).toBe(origin);
    expect(await forwarded.request.text()).toBe(body);
    expect(forwarded.session).toEqual({ authKind: "session", subject: "tsub_canonical" });
  }
  expect(f.seen.auth).toHaveLength(2);
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("only the base billing view relays locale and preserves the old receiver's selectors", async () => {
  const f = fixture();
  const dashboard = f.rpc.fetchWorkspaceDashboard;
  f.rpc.fetchWorkspaceDashboard = async function (value, session) {
    const allowed = value.method === "GET" ? ["workspaceId", "format"] : ["workspaceId"];
    if ([...new URL(value.url).searchParams.keys()].some((key) => !allowed.includes(key))) {
      return Response.json({ error: "invalid_billing_request" }, { status: 400 });
    }
    return dashboard.call(this, value, session);
  };
  const browserLanguage = "ja-JP,ja;q=0.9,en;q=0.7";
  const headers = { "accept-language": browserLanguage };
  const query = "?workspaceId=%77s_selected";
  const form = "workspaceId=ws%5Fselected";
  for (const [value, forwardedQuery, language] of [
    [request(root + query + "&lang=ja", { headers }), query, "ja"],
    [request(root + query + "&l%61ng=en&format=j%73on", { headers }), query + "&format=j%73on", "en"],
    [post(root + query + "&lang=ja", form, { ...headers, "content-type": "application/x-www-form-urlencoded" }), query, "ja"],
    [request(root + query, { headers }), query, browserLanguage],
  ] as const) {
    expect((await fetch(value, f.env)).status).toBe(200);
    const forwarded = f.seen.dashboard.at(-1)!;
    expect(forwarded.request.url).toBe(origin + root + forwardedQuery);
    expect(forwarded.request.headers.get("accept-language")).toBe(language);
    expect(forwarded.session).toEqual({ authKind: "session", subject: "tsub_canonical" });
    expect(f.seen.auth.at(-1)!.url).toBe(value.url);
    expect(f.seen.auth.at(-1)!.headers.get("accept-language")).toBeNull();
  }
  expect(await f.seen.dashboard[2]!.request.text()).toBe(form);
  expect((await fetch(request(root + "/subscription" + query, { headers }), f.env)).status).toBe(200);
  expect(f.seen.dashboard.at(-1)!.request.headers.get("accept-language")).toBeNull();
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("billing rejects invalid or duplicate locale and locale on financial leaves or JSON POST before authentication", async () => {
  const f = fixture();
  const query = "?workspaceId=ws_selected";
  const formHeaders = { "content-type": "application/x-www-form-urlencoded" };
  for (const value of [
    request(root + query + "&lang="),
    request(root + query + "&lang=fr"),
    request(root + query + "&lang=en&lang=en"),
    request(root + "/top-up" + query + "&lang=ja"),
    post(root + "/subscription" + query + "&lang=ja"),
    post(root + query + "&lang=en", { workspaceId: "ws_selected" }),
    post(root + query + "&lang=ja&lang=en", "workspaceId=ws_selected", formHeaders),
    post(root + query + "&lang=ja", "workspaceId=ws_selected&lang=ja", formHeaders),
  ]) {
    expect((await fetch(value, f.env)).status).toBe(400);
  }
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
});

test("base POST rejects absent, mismatched or extra Workspace selectors before authentication", async () => {
  const f = fixture();
  const invalid = [
    post(root, { workspaceId: "ws_selected" }),
    post(root + "?workspaceId=ws_selected", { workspaceId: "ws_other" }),
    post(root + "?workspaceId=ws_selected&workspaceId=ws_selected", { workspaceId: "ws_selected" }),
    post(root + "?workspaceId=ws_selected&format=json", { workspaceId: "ws_selected" }),
    post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected", operationKey: "forged" }),
    post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected", principal: "forged" }),
    post(root + "?workspaceId=ws_selected", '{"workspaceId":"ws_selected","workspaceId":"ws_selected"}'),
    post(root + "?workspaceId=ws_selected", "workspaceId=ws_selected&workspaceId=ws_selected", {
      "content-type": "application/x-www-form-urlencoded",
    }),
    post(root + "?workspaceId=ws_selected", "workspaceId=ws_selected&consent=forged", {
      "content-type": "application/x-www-form-urlencoded",
    }),
    post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected\n" }),
    post(root + "?workspaceId=ws_selected%0A", { workspaceId: "ws_selected\n" }),
  ];
  for (const value of invalid) {
    expect((await fetch(value, f.env)).status, value.url).toBe(400);
  }
  expect((await fetch(post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }, {
    origin: "https://evil.example.test",
  }), f.env)).status).toBe(403);
  expect((await fetch(post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }, {
    authorization: "Bearer forged",
  }), f.env)).status).toBe(401);
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("only three published GET views and the four dedicated original-command actions dispatch", async () => {
  const f = fixture();
  const contributions = await fetch(request("/__takosumi/platform/contributions"), f.env);
  expect(contributions.status).toBe(200);
  expect((await contributions.json()).contributions).toEqual(f.route.contributions);
  for (const path of [root, root + "/subscription", root + "/top-up"]) {
    expect((await fetch(request(path + "?workspaceId=ws_selected"), f.env)).status).toBe(200);
  }
  for (const [path, body] of [["/subscription", start], ["/subscription/cancel", cancel], ["/subscription/plan", plan], ["/top-up", topUp]] as const) {
    const value = post(root + path + "?workspaceId=ws_selected", body);
    expect((await fetch(value, f.env)).status).toBe(200);
    expect(value.bodyUsed).toBe(true);
    const auth = f.seen.auth.at(-1)!;
    expect(auth.method).toBe("POST");
    expect(auth.body).toBeNull();
    const forwarded = f.seen.dashboard.at(-1)!.request;
    expect(forwarded.bodyUsed).toBe(false);
    expect(await forwarded.text()).toBe(JSON.stringify(body));
    await expect(forwarded.text()).rejects.toThrow();
  }
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);
  // Actual Hosted financial authority, guarded stores and Customer admission
  // are deliberately not synthesized by a successful transport fixture.
});

test("URLencoded exact cash and retained-action consent remain byte-for-byte unmodified", async () => {
  const f = fixture();
  const form = new URLSearchParams({ workspaceId: "ws_selected", operationKey: "topup_next", expectedOperationKey: "topup_original",
    amountUsd: "10.01", checkoutConsent: "interactive-checkout" }).toString();
  const result = await fetch(post(root + "/top-up?workspaceId=ws_selected", form, { "content-type": "application/x-www-form-urlencoded" }), f.env);
  expect(result.status).toBe(200);
  expect(await f.seen.dashboard[0]!.request.text()).toBe(form);
  const next = { ...start, expectedOperationKey: "intent_original_A", reconcileOriginalConsent: "check-original-subscription" };
  expect((await fetch(post(undefined, next), f.env)).status).toBe(200);
  expect(await f.seen.dashboard[1]!.request.json()).toEqual(next);
});

test("invalid public paths, methods and selectors reject before authentication or financial RPC", async () => {
  const f = fixture();
  const invalid: [Request, number][] = [
    ...["config", "transactions", "checkout", "auto-recharge", "portal"].map((path): [Request, number] =>
      [request(root + "/" + path + "?workspaceId=ws_selected"), 404]),
    [request(root + "/summary?workspaceId=ws_selected"), 404],
    [request(root + "?workspaceId=ws_selected&embed=1"), 400],
    [request(root + "/subscription/extra?workspaceId=ws_selected"), 404],
    [request(root + "/?workspaceId=ws_selected"), 404],
    [request(root + "/subscription/cancel?workspaceId=ws_selected"), 405],
    [request(undefined, { method: "HEAD" }), 405],
    [request(undefined, { method: "OPTIONS" }), 405],
    [request(undefined, { method: "DELETE" }), 405],
    [post(root), 400],
    [request(root), 400],
    [request(root + "?workspaceId=ws_selected&workspaceId=ws_other"), 400],
    [request(root + "?workspaceId=ws_selected&workspace%49d=ws_selected"), 400],
    [request(root + "?workspaceId=ws_selected&organizationId=org_chosen"), 400],
    [request(root + "?workspaceId=ws_selected&cursor=opaque"), 400],
    [request(root + "?workspaceId=ws_selected&format=html"), 400],
    [request(root + "?workspaceId=ws_selected&format=json&format=json"), 400],
    [request(root + "?workspaceId="), 400],
    [request(root + "?workspaceId=unsafe%2Fworkspace"), 400],
    [post(root + "/subscription?workspaceId=ws_other"), 400],
    [post(root + "/subscription?workspaceId=ws_selected&format=json"), 400],
    [post(root + "/subscription?workspaceId=ws_selected&workspaceId=ws_selected"), 400],
  ];
  for (const [value, expected] of invalid) {
    const result = await fetch(value, f.env);
    expect(result.status, value.method + " " + value.url).toBe(expected);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
  }
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("duplicate JSON keys, escaped duplicates, unknown fields and invalid action DTOs never reach an RP", async () => {
  const f = fixture();
  const bad = [
    '{"workspaceId":"ws_selected","workspaceId":"ws_other","operationKey":"intent_original","planKey":"prepaid_10","consent":"subscription-checkout"}',
    '{"workspaceId":"ws_selected","workspace\\u0049d":"ws_selected","operationKey":"intent_original","planKey":"prepaid_10","consent":"subscription-checkout"}',
    JSON.stringify(start).replace('"intent_original"', '"intent_original","operationKey":"intent_replacement"'),
    JSON.stringify({ ...start, organizationId: "org_other" }),
    JSON.stringify({ ...start, workspaceRef: "opaque_other" }),
    JSON.stringify({ ...start, principal: "owner" }),
    JSON.stringify({ ...start, sourceEpoch: "current" }),
    JSON.stringify({ ...start, cursor: "backend-cursor" }),
    JSON.stringify({ ...start, workspaceId: "ws/unsafe" }),
    JSON.stringify({ ...start, operationKey: "unsafe key" }),
    JSON.stringify({ ...start, planKey: "unsafe/plan" }),
    JSON.stringify({ workspaceId: "ws_selected", operationKey: "intent_original", planKey: "prepaid_10" }),
    JSON.stringify({ ...start, consent: true }),
    JSON.stringify({ ...start, expectedOperationKey: "original" }),
    JSON.stringify({ ...start, reconcileOriginalConsent: "check-original-subscription" }),
    JSON.stringify({ ...start, expectedOperationKey: "original", reconcileOriginalConsent: "browser-says-terminated" }),
    JSON.stringify({ ...start, nested: { workspaceId: "ws_other" } }),
    '[{"workspaceId":"ws_selected"}]', '{}', 'null', JSON.stringify(start) + ' true',
    JSON.stringify(start).replace('"ws_selected"', '"ws_selected",'),
  ];
  for (const body of bad) expect((await fetch(post(undefined, body), f.env)).status, body).toBe(400);
  for (const body of [
    { ...topUp, amountMinor: "1000" }, { ...topUp, amountMinor: 1.5 }, { ...topUp, amountMinor: 0 },
    { ...topUp, amountMinor: Number.MAX_SAFE_INTEGER + 1 }, { ...topUp, amountUsd: "10" },
  ]) expect((await fetch(post(root + "/top-up", body), f.env)).status).toBe(400);
  for (const body of [{ ...cancel, planKey: "prepaid_10" }, { ...plan, consent: "cancel-subscription" }]) {
    expect((await fetch(post(root + ("planKey" in body && body.consent !== "cancel-subscription" ? "/subscription/plan" : "/subscription/cancel"), body), f.env)).status).toBe(400);
  }
  const form = "workspaceId=ws_selected&operationKey=topup_original&amountUsd=10&checkoutConsent=interactive-checkout";
  for (const suffix of ["&workspaceId=ws_selected", "&workspace%49d=ws_other", "&amountUsd=20", "&organizationId=org_forged"]) {
    expect((await fetch(post(root + "/top-up", form + suffix, { "content-type": "application/x-www-form-urlencoded" }), f.env)).status).toBe(400);
  }
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
});

test("Origin, fetch-site and explicit credentials/context cannot authorize billing", async () => {
  const f = fixture();
  for (const headers of [
    { origin: "https://evil.example.test" }, { origin: "" }, { "sec-fetch-site": "cross-site" },
    { "sec-fetch-site": "same-site" }, { authorization: "Bearer forged" }, { "proxy-authorization": "Basic forged" },
    { "x-takosumi-platform-subject": "tsub_attacker" }, { "x-takosumi-account-session": "sess_forged" },
    { "x-takosumi-caller": "trusted-gateway" }, { "x-auth-user-service-key": "forged" },
    { "x-financial-principal": "owner" }, { "x-payer": "owner" }, { "x-source-epoch": "current" },
  ]) {
    expect([401, 403]).toContain((await fetch(post(undefined, start, headers), f.env)).status);
  }
  const noOrigin = post(); noOrigin.headers.delete("origin");
  expect((await fetch(noOrigin, f.env)).status).toBe(403);
  expect((await fetch(request(undefined, { headers: { origin: "https://evil.example.test" } }), f.env)).status).toBe(403);
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
});

test("4096-byte exact body accepted; oversized chunked or misleading Content-Length bodies are bounded and cancelled", async () => {
  const f = fixture();
  const exact = JSON.stringify(start).padEnd(4096, " ");
  expect((await fetch(post(undefined, exact), f.env)).status).toBe(200);
  expect(await f.seen.dashboard[0]!.request.text()).toBe(exact);
  for (const headers of [{}, { "content-length": "1" }]) {
    const value = post(undefined, exact + " ", headers);
    expect((await fetch(value, f.env)).status).toBe(413);
  }
  let reads = 0; let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) { reads++; controller.enqueue(new Uint8Array(2048).fill(32)); },
    cancel() { cancelled = true; },
  });
  expect((await fetch(request(root + "/subscription", { method: "POST", headers: { origin, "content-type": "application/json" }, body: stream }), f.env)).status).toBe(413);
  expect(cancelled).toBe(true);
  expect(reads).toBeLessThanOrEqual(4);
  const declared = post(undefined, start, { "content-length": "4097" });
  expect((await fetch(declared, f.env)).status).toBe(413);
  expect(declared.bodyUsed).toBe(false);
  expect(f.seen.auth).toHaveLength(1);
  expect(f.seen.dashboard).toHaveLength(1);
});

test("never-settling unauthenticated body and underlying cancel are bounded without any RPC", async () => {
  const f = fixture();
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull() { return new Promise<void>(() => {}); },
    cancel() { cancelled = true; return new Promise<void>(() => {}); },
  });
  const began = performance.now();
  const result = await fetch(request(root + "/subscription", { method: "POST",
    headers: { origin, "content-type": "application/json" }, body: stream }), f.env);
  expect(result.status).toBe(408);
  expect(performance.now() - began).toBeGreaterThanOrEqual(4_900);
  expect(performance.now() - began).toBeLessThan(6_500);
  expect(cancelled).toBe(true);
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
}, 10_000);

test("aborting a pending body cancels its reader before any authentication or financial RPC", async () => {
  const f = fixture();
  const controller = new AbortController();
  let cancelled = false;
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  const stream = new ReadableStream<Uint8Array>({
    pull() { entered(); return new Promise<void>(() => {}); },
    cancel() { cancelled = true; },
  }, { highWaterMark: 0 }); // Entered means an actual reader, not eager stream prefill.
  const pending = fetch(request(root + "/subscription", { method: "POST", signal: controller.signal,
    headers: { origin, "content-type": "application/json" }, body: stream }), f.env);
  await started;
  controller.abort();
  expect((await pending).status).toBe(400);
  expect(cancelled).toBe(true);
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
});

test("already-aborted GET and buffered POST never dispatch identity or dashboard RPC", async () => {
  for (const method of ["GET", "POST"]) {
    const f = fixture();
    const controller = new AbortController(); controller.abort();
    const value = method === "GET" ? request(undefined, { signal: controller.signal }) :
      request(root + "/subscription", { method, signal: controller.signal,
        headers: { origin, "content-type": "application/json" }, body: JSON.stringify(start) });
    expect(value.signal.aborted).toBe(true);
    expect((await fetch(value, f.env)).status).toBe(400);
    expect(value.bodyUsed).toBe(false);
    expect(f.seen.auth).toHaveLength(0);
    expect(f.seen.dashboard).toHaveLength(0);
  }
});

test("abort while fully buffered body resolves cannot lose a Promise.race and authorize a request", async () => {
  const f = fixture();
  const controller = new AbortController();
  const value = request(root + "/subscription", { method: "POST", signal: controller.signal,
    headers: { origin, "content-type": "application/json" }, body: JSON.stringify(start) });
  // Direct handler entry starts its real reader before the next microtask;
  // all bytes already exist, so no network wait is needed for the race.
  const pending = handlePlatformBrowserBillingRequest(value, f.env, f.route);
  queueMicrotask(() => controller.abort());
  expect((await pending)?.status).toBe(400);
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
});

test("GET or completed POST aborted during actual identity await cannot dispatch a dashboard", async () => {
  for (const method of ["GET", "POST"]) {
    const f = fixture();
    const controller = new AbortController();
    let release!: () => void; let entered!: () => void;
    const blocked = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { entered = resolve; });
    f.rpc.authenticateSharedAuth = async (value) => {
      f.seen.auth.push(value); entered(); await blocked;
      return { kind: "authenticated", accountId: "tsub_canonical" };
    };
    const value = method === "GET" ? request(undefined, { signal: controller.signal }) :
      request(root + "/subscription", { method, signal: controller.signal,
        headers: { origin, "content-type": "application/json" }, body: JSON.stringify(start) });
    const pending = fetch(value, f.env);
    await started;
    expect(value.bodyUsed).toBe(method === "POST");
    controller.abort(); release();
    expect((await pending).status).toBe(400);
    expect(f.seen.auth).toHaveLength(1);
    expect(f.seen.dashboard).toHaveLength(0);
  }
});

test("missing or foreign binding/method is unavailable without falling back to ordinary extension delivery", async () => {
  for (const change of ["missing", "foreign", "wrong-origin", "missing-route", "handler-auth", "header-auth"] as const) {
    const f = fixture();
    const env: Record<string, unknown> = { ...f.env };
    if (change === "missing") delete (env.HOSTED as Record<string, unknown>).fetchWorkspaceDashboard;
    if (change === "foreign") { env.OTHER = { ...f.rpc }; env.TAKOSUMI_PLATFORM_EXTENSIONS = JSON.stringify([{ ...f.route, handlerKey: "OTHER" }]); }
    if (change === "wrong-origin") env.TAKOSUMI_SHARED_AUTH_ORIGIN = "https://other.staging.example.test";
    if (change === "missing-route") env.TAKOSUMI_PLATFORM_EXTENSIONS = "[]";
    if (change === "handler-auth") env.TAKOSUMI_PLATFORM_EXTENSIONS = JSON.stringify([{ ...f.route, authMode: "handler" }]);
    if (change === "header-auth") env.TAKOSUMI_PLATFORM_EXTENSIONS = JSON.stringify([{ ...f.route, authDelivery: "headers" }]);
    expect((await platformWorker.fetch(request(), env as CloudflareWorkerEnv)).status).toBe(change === "wrong-origin" ? 404 : 503);
    expect(f.seen.auth).toHaveLength(0);
    expect(f.seen.dashboard).toHaveLength(0);
    expect(f.seen.generic).toHaveLength(0);
  }
});

test("actual RP unauthenticated/unavailable/malformed results and missing financial receiver fail closed", async () => {
  for (const identity of [{ kind: "unauthenticated" }, { kind: "unavailable" }, { kind: "authenticated", accountId: "unsafe/account" }, { kind: "authenticated", subject: "tsub_forged" }]) {
    const f = fixture();
    f.rpc.authenticateSharedAuth = async () => identity as SharedAuthIdentity;
    expect((await fetch(request(), f.env)).status).toBe(identity.kind === "unauthenticated" ? 401 : 503);
    expect(f.seen.dashboard).toHaveLength(0);
    expect(f.seen.generic).toHaveLength(0);
  }
  const f = fixture();
  f.rpc.fetchWorkspaceDashboard = async () => new Response("", { status: 503 });
  expect((await fetch(request(), f.env)).status).toBe(503);
  f.rpc.fetchWorkspaceDashboard = async () => { throw new Error("private exception must not escape"); };
  const result = await fetch(post(), f.env);
  expect(result.status).toBe(503);
  expect(await result.text()).not.toContain("private exception");
});

test("request headers, selected URL, binding methods, route and environment stay captured across authentication awaits", async () => {
  const f = fixture();
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  let entered!: () => void;
  const started = new Promise<void>((resolve) => { entered = resolve; });
  f.rpc.authenticateSharedAuth = async (value) => {
    f.seen.auth.push(value); entered(); await waiting;
    return { kind: "authenticated", accountId: "tsub_original" };
  };
  const original = post(root + "/top-up?workspaceId=ws_selected", topUp, { accept: "application/json" });
  const pending = handlePlatformBrowserBillingRequest(original, f.env, f.route);
  await started;
  original.headers.set("cookie", "attacker-cookie"); original.headers.set("origin", "https://evil.example.test");
  original.headers.set("content-type", "text/plain");
  const old = f.rpc.fetchWorkspaceDashboard;
  f.rpc.fetchWorkspaceDashboard = async () => { throw new Error("mutated method used"); };
  f.env.HOSTED = fixture().rpc; f.env.TAKOSUMI_SHARED_AUTH_ORIGIN = "https://evil.example.test";
  Reflect.set(f.route, "handlerKey", "OTHER"); Reflect.set(f.route, "basePath", "/api/v1/other");
  release();
  expect((await pending)?.status).toBe(200);
  expect(f.seen.dashboard).toHaveLength(1);
  const captured = f.seen.dashboard[0]!;
  expect(captured.request.headers.get("cookie")).toBe(cookie);
  expect(captured.request.headers.get("origin")).toBe(origin);
  expect(captured.request.headers.get("content-type")).toBe("application/json");
  expect(captured.request.url).toBe(origin + root + "/top-up?workspaceId=ws_selected");
  expect(await captured.request.json()).toEqual(topUp);
  expect(captured.session).toEqual({ authKind: "session", subject: "tsub_original" });
  expect(old).not.toBe(f.rpc.fetchWorkspaceDashboard);
});

test("concurrent requests never share a cookie, canonical assertion or action body closure", async () => {
  const f = fixture();
  f.rpc.authenticateSharedAuth = async (value) => {
    const which = value.headers.get("cookie");
    await Promise.resolve();
    return { kind: "authenticated", accountId: which === "A" ? "tsub_A" : "tsub_B" };
  };
  const values = [post(root + "/top-up", { ...topUp, workspaceId: "ws_A" }, { cookie: "A" }),
    post(root + "/subscription", { ...start, workspaceId: "ws_B" }, { cookie: "B" })];
  const results = await Promise.all(values.map((value) => fetch(value, f.env)));
  expect(results.map((result) => result.status)).toEqual([200, 200]);
  for (const { request: value, session } of f.seen.dashboard) {
    const which = value.headers.get("cookie");
    expect(session).toEqual({ authKind: "session", subject: "tsub_" + which });
    expect((await value.json()).workspaceId).toBe("ws_" + which);
  }
});

test("profile OFF preserves ordinary configured extension and unrelated/reserved roots remain outside the bridge", async () => {
  const f = fixture();
  expect(await handlePlatformBrowserBillingRequest(post(), { HOSTED: f.rpc }, f.route)).toBeUndefined();
  const off = { HOSTED: { fetch: async (value: Request) => {
    f.seen.generic.push(value); return new Response("existing handler-owned flow");
  } }, TAKOSUMI_PLATFORM_EXTENSIONS: JSON.stringify([{ basePath: root, handlerKey: "HOSTED", authMode: "handler" }]) };
  expect((await platformWorker.fetch(post(), off as CloudflareWorkerEnv)).status).toBe(200);
  expect(f.seen.generic[0]!.headers.get("cookie")).toBeNull(); // Existing handler-owned delivery strips local sessions.
  expect(await f.seen.generic[0]!.json()).toEqual(start);
  for (const path of ["/api/v1/billing-other", "/v1/hosted/workspaces/billing", "/api/v1/account/subscription", "/extensions/other"]) {
    expect(await handlePlatformBrowserBillingRequest(request(path), f.env, f.route)).toBeUndefined();
  }
  expect((await fetch(request("/v1/hosted/workspaces/billing"), f.env)).status).toBe(404);
  expect((await fetch(request("/api/v1/account/shared-workspaces/bootstrap"), f.env)).status).toBe(404);
  expect(f.seen.auth).toHaveLength(0);
  expect(f.seen.dashboard).toHaveLength(0);
});

const failurePhaseMarker = "takosumi_browser_billing_failure_phase";

async function captureFailurePhase(run: () => Promise<Response>, throwOnLog = false) {
  const original = console.error;
  const calls: unknown[][] = [];
  console.error = (...args: unknown[]) => {
    calls.push(args);
    if (throwOnLog) throw new Error("synthetic console failure");
  };
  try {
    return { result: await run(), calls };
  } finally {
    console.error = original;
  }
}

test("billing failure phase is a closed staging-only, error-only console event", async () => {
  const cases = [
    { phase: "preflight", setup: (f: ReturnType<typeof fixture>) => {
      f.rpc.fetchWorkspaceDashboard = undefined as unknown as typeof f.rpc.fetchWorkspaceDashboard;
    } },
    { phase: "auth-unavailable", setup: (f: ReturnType<typeof fixture>) => {
      f.rpc.authenticateSharedAuth = async () => ({ kind: "unavailable" });
    } },
    { phase: "auth-unavailable", setup: (f: ReturnType<typeof fixture>) => {
      f.rpc.authenticateSharedAuth = async () => { throw new Error("sensitive issuer exception"); };
    } },
    { phase: "dispatch-nonresponse", setup: (f: ReturnType<typeof fixture>) => {
      f.rpc.fetchWorkspaceDashboard = async () => undefined as unknown as Response;
    } },
    { phase: "dispatch-rejected", setup: (f: ReturnType<typeof fixture>) => {
      f.rpc.fetchWorkspaceDashboard = async () => { throw new Error("sensitive receiver exception"); };
    } },
    { phase: "receiver-returned503", setup: (f: ReturnType<typeof fixture>) => {
      f.rpc.fetchWorkspaceDashboard = async () => new Response("sensitive receiver body", {
        status: 503, headers: { "x-test-owner-response": "retained" },
      });
    } },
  ];
  for (const { phase, setup } of cases) {
    const f = fixture();
    setup(f);
    const { result, calls } = await captureFailurePhase(() => fetch(request(), f.env));
    expect(result.status, phase).toBe(503);
    expect(result.headers.get("x-takosumi-failure-phase"), phase).toBe(phase);
    expect(result.headers.get("cache-control"), phase).toBe("private, no-store");
    if (phase === "receiver-returned503") {
      expect(result.headers.get("x-test-owner-response")).toBe("retained");
      expect(await result.text()).toBe("sensitive receiver body");
    } else {
      expect(await result.json()).toEqual({ error: "billing_unavailable" });
    }
    expect(calls, phase).toEqual([[failurePhaseMarker, phase, expect.stringMatching(/^brpc_[0-9a-f]{32}$/u)]]);
    if (f.seen.auth.length === 1) {
      expect(calls[0]![2]).toBe(f.seen.auth[0]!.headers.get("x-takosumi-internal-billing-trace"));
    }
    expect(JSON.stringify(calls)).not.toContain("sensitive");
    expect(JSON.stringify(calls)).not.toContain("tsub_canonical");
    expect(JSON.stringify(calls)).not.toContain("ws_selected");
  }

  const success = fixture();
  const good = await captureFailurePhase(() => fetch(request(), success.env));
  expect(good.result.status).toBe(200);
  expect(good.result.headers.get("x-takosumi-failure-phase")).toBeNull();
  expect(good.calls).toEqual([]);

  const forbidden = fixture();
  const blocked = await captureFailurePhase(() => fetch(post(undefined, start, { origin: "null" }), forbidden.env));
  expect(blocked.result.status).toBe(403);
  expect(blocked.result.headers.get("x-takosumi-failure-phase")).toBeNull();
  expect(blocked.calls).toEqual([]);

  const unauthenticated = fixture();
  unauthenticated.rpc.authenticateSharedAuth = async () => ({ kind: "unauthenticated" });
  const denied = await captureFailurePhase(() => fetch(request(), unauthenticated.env));
  expect(denied.result.status).toBe(401);
  expect(denied.result.headers.get("x-takosumi-failure-phase")).toBeNull();
  expect(denied.calls).toEqual([]);

  const other = fixture();
  other.env.TAKOSUMI_ENVIRONMENT = "production";
  const nonstaging = await captureFailurePhase(() => fetch(request(), other.env));
  expect(nonstaging.result.status).toBe(503);
  expect(nonstaging.result.headers.get("x-takosumi-failure-phase")).toBeNull();
  expect(nonstaging.calls).toEqual([]);
});

test("only the selected staging base view 503 owns the failure phase header, never the receiver", async () => {
  for (const [value, status, expected] of [
    [request(), 200, null],
    [request(), 401, null],
    [request(), 403, null],
    [request(root + "/subscription?workspaceId=ws_selected"), 503, null],
    [post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }), 503, "receiver-returned503"],
    [request(), 503, "receiver-returned503"],
  ] as const) {
    const f = fixture();
    let dispatched = 0;
    f.rpc.fetchWorkspaceDashboard = async () => {
      dispatched++;
      return new Response("receiver body", { status, headers: {
        "cache-control": "public", "x-takosumi-failure-phase": "spoofed-receiver-value",
      } });
    };
    const result = await fetch(value, f.env);
    expect(result.status).toBe(status);
    expect(result.headers.get("x-takosumi-failure-phase")).toBe(expected);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(await result.text()).toBe("receiver body");
    expect(dispatched).toBe(1);
  }

  const child = fixture();
  child.rpc.authenticateSharedAuth = async () => ({ kind: "unavailable" });
  const childResult = await fetch(request(root + "/subscription?workspaceId=ws_selected"), child.env);
  expect(childResult.status).toBe(503);
  expect(childResult.headers.get("x-takosumi-failure-phase")).toBeNull();
  expect(await childResult.json()).toEqual({ error: "billing_unavailable" });

  const action = fixture();
  action.rpc.fetchWorkspaceDashboard = undefined as unknown as typeof action.rpc.fetchWorkspaceDashboard;
  const actionResult = await fetch(post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }), action.env);
  expect(actionResult.status).toBe(503);
  expect(actionResult.headers.get("x-takosumi-failure-phase")).toBe("preflight");
  expect(await actionResult.json()).toEqual({ error: "billing_unavailable" });
});

test("base view timeout remains finite, traced and single-dispatch at 120 seconds", async () => {
  const query = "?workspaceId=ws_selected";
  const browserForm = post(root + query + "&lang=ja", "workspaceId=ws_selected", {
    accept: "text/html", "content-type": "application/x-www-form-urlencoded",
  });
  for (const value of [request(), post(root + query, { workspaceId: "ws_selected" }), browserForm]) {
    const f = fixture();
    let dispatched = 0;
    let release!: (value: Response) => void;
    f.rpc.fetchWorkspaceDashboard = async () => {
      dispatched++;
      return await new Promise<Response>((resolve) => { release = resolve; });
    };
    const original = globalThis.setTimeout;
    const delays: number[] = [];
    globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      delays.push(delay ?? 0);
      return original(handler, delay === 120_000 || delay === 40_000 ? 0 : delay, ...args);
    }) as typeof setTimeout;
    try {
      const { result, calls } = await captureFailurePhase(() => fetch(value, f.env));
      expect(result.status).toBe(503);
      expect(result.headers.get("x-takosumi-failure-phase")).toBe("dispatch-timeout");
      expect(delays).toContain(120_000);
      expect(delays).not.toContain(40_000);
      expect(calls).toEqual([[failurePhaseMarker, "dispatch-timeout", expect.stringMatching(/^brpc_[0-9a-f]{32}$/u)]]);
      expect(calls[0]![2]).toBe(f.seen.auth[0]!.headers.get("x-takosumi-internal-billing-trace"));
      release(new Response("late result"));
      await Promise.resolve();
      expect(dispatched).toBe(1);
      expect(result.status).toBe(503);
      if (value === browserForm) {
        expect(result.headers.get("content-language")).toBe("ja");
        expect(await result.text()).toContain(`href="${root}${query}&amp;lang=ja"`);
      } else {
        expect(await result.json()).toEqual({ error: "billing_unavailable" });
      }
    } finally {
      globalThis.setTimeout = original;
    }
  }
});

test("base view can receive its original navigation after the old 40-second boundary", async () => {
  for (const value of [request(), post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" })]) {
    const f = fixture();
    let entered!: () => void;
    const started = new Promise<void>((resolve) => { entered = resolve; });
    let release!: (value: Response) => void;
    let dispatched = 0;
    f.rpc.fetchWorkspaceDashboard = async () => {
      dispatched++;
      entered();
      return await new Promise<Response>((resolve) => { release = resolve; });
    };
    const original = globalThis.setTimeout;
    const originalClear = globalThis.clearTimeout;
    const pending = new Map<ReturnType<typeof setTimeout>, { delay: number; fire: () => void }>();
    globalThis.setTimeout = ((handler: TimerHandler, delay = 0, ...args: unknown[]) => {
      const handle = original(() => {}, 60_000);
      pending.set(handle, { delay, fire: () => { (handler as (...args: unknown[]) => void)(...args); } });
      return handle;
    }) as typeof setTimeout;
    globalThis.clearTimeout = ((handle: ReturnType<typeof setTimeout>) => {
      pending.delete(handle);
      originalClear(handle);
    }) as typeof clearTimeout;
    try {
      const result = fetch(value, f.env);
      await started;
      // Advance the old product deadline, without waiting or widening a test timeout.
      for (const timer of pending.values()) if (timer.delay <= 40_000) timer.fire();
      release(new Response(null, { status: 303, headers: { location: "https://console.example.test/original-view" } }));
      const response = await result;
      expect(response.status).toBe(value.method === "POST" ? 200 : 303);
      if (value.method === "POST") {
        expect(response.headers.get("location")).toBeNull();
        expect(await response.text()).toContain('href="https://console.example.test/original-view"');
      } else {
        expect(response.headers.get("location")).toBe("https://console.example.test/original-view");
      }
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(dispatched).toBe(1);
      expect(pending.size).toBe(0);
    } finally {
      for (const handle of pending.keys()) originalClear(handle);
      globalThis.setTimeout = original;
      globalThis.clearTimeout = originalClear;
    }
  }
});

test("base POST keeps strict form CSP and exposes one escaped explicit Console GET link", async () => {
  const f = fixture();
  const destination = "https://console.example.test/billing/hosted-continuations/original_view?x=1&y=%22%3C";
  let dispatched = 0;
  f.rpc.fetchWorkspaceDashboard = async () => {
    dispatched++;
    return new Response(null, { status: 303, headers: {
      location: destination, "x-takosumi-failure-phase": "forged", "x-test-owner-response": "retained",
      refresh: "0;url=https://other.example.test", link: '<https://other.example.test>;rel=preload',
    } });
  };
  const result = await fetch(post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }), f.env);
  expect(result.status).toBe(200);
  expect(result.headers.get("location")).toBeNull();
  expect(result.headers.get("refresh")).toBeNull();
  expect(result.headers.get("link")).toBeNull();
  expect(result.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("referrer-policy")).toBe("no-referrer");
  expect(result.headers.get("content-security-policy")).toContain("form-action 'self'");
  expect(result.headers.get("x-takosumi-failure-phase")).toBeNull();
  expect(result.headers.get("x-test-owner-response")).toBe("retained");
  const html = await result.text();
  expect(html).toContain('href="https://console.example.test/billing/hosted-continuations/original_view?x=1&amp;y=%22%3C"');
  expect(html).toContain("Open billing in Takoserver Console");
  expect(html).not.toContain("<script");
  expect(html).not.toContain("<form");
  expect(dispatched).toBe(1);
  expect(f.seen.auth).toHaveLength(1);
});

test("base POST gives the Console confirmation the same language as the billing view", async () => {
  const query = "?workspaceId=ws_selected";
  const destination = "https://console.example.test/billing/hosted-continuations/original_view";
  const labels = { en: "Open billing in Takoserver Console", ja: "Takoserver Consoleで請求を開く" };
  for (const [languageQuery, browserPreferences, expected] of [
    ["&lang=ja", "en-US,ja;q=0.2", "ja"],
    ["&lang=en", "ja-JP,en;q=0.2", "en"],
    ["", "en-US;q=0.25, JA-jp;q=0.8", "ja"],
    ["", "ja;q=0.5,en;q=0.5", "ja"],
    ["", "ja;q=0, fr;q=1, *;q=1", "en"],
  ] as const) {
    const f = fixture();
    f.rpc.fetchWorkspaceDashboard = async () => new Response(null, {
      status: 303, headers: { location: destination, "content-language": "fr" },
    });
    const result = await fetch(post(root + query + languageQuery, "workspaceId=ws_selected", {
      "content-type": "application/x-www-form-urlencoded",
      "accept-language": browserPreferences,
    }), f.env);

    expect(result.status).toBe(200);
    const html = await result.text();
    expect(html).toContain(`<html lang="${expected}">`);
    expect(result.headers.get("content-language")).toBe(expected);
    expect(html).toContain(`<a href="${destination}" referrerpolicy="no-referrer">${labels[expected]}</a>`);
  }
});

test("an unconfirmed browser view POST offers one GET for the same Workspace and language", async () => {
  const query = "?workspaceId=ws_selected";
  for (const [phase, languageQuery, expected] of [
    ["dispatch-rejected", "&lang=ja", "ja"],
    ["dispatch-nonresponse", "", "en"],
  ] as const) {
    const f = fixture();
    const dispatched: Request[] = [];
    f.rpc.fetchWorkspaceDashboard = async (request) => {
      dispatched.push(request);
      if (phase === "dispatch-rejected") throw new Error("synthetic unavailable dispatch");
      return undefined as unknown as Response;
    };
    const { result, calls } = await captureFailurePhase(() => fetch(post(root + query + languageQuery, "workspaceId=ws_selected", {
      accept: "text/html,application/xhtml+xml,*/*;q=0.8",
      "content-type": "application/x-www-form-urlencoded",
      "accept-language": "en-US,ja;q=0.2",
    }), f.env));

    expect(result.status).toBe(503);
    expect(result.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(result.headers.get("content-language")).toBe(expected);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    expect(result.headers.get("referrer-policy")).toBe("no-referrer");
    expect(result.headers.get("content-security-policy")).toContain("form-action 'none'");
    expect(result.headers.get("location")).toBeNull();
    expect(result.headers.get("x-takosumi-failure-phase")).toBe(phase);
    expect(calls).toEqual([[failurePhaseMarker, phase, f.seen.auth[0]!.headers.get("x-takosumi-internal-billing-trace")]]);
    const html = await result.text();
    expect(html).toContain(`<html lang="${expected}">`);
    expect(html).not.toContain("<form");
    expect(html).not.toContain("<script");
    expect([...html.matchAll(/href="([^"]+)"/gu)].map((match) => match[1])).toEqual([
      `${root}${query}&amp;lang=${expected}`,
    ]);
    expect(dispatched.map((request) => [request.method, new URL(request.url).search])).toEqual([["POST", query]]);
  }
});

test("a lost browser billing GET response gives an explicit GET back to the same Workspace and language", async () => {
  const f = fixture();
  const path = root + "?workspaceId=ws_selected&lang=ja";
  const headers = { accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-language": "en" };
  const dispatch = f.rpc.fetchWorkspaceDashboard;
  f.rpc.fetchWorkspaceDashboard = async function (incoming, session) {
    await dispatch.call(this, incoming, session);
    if (f.seen.dashboard.length === 1) throw new Error("synthetic lost response");
    return new Response("<h1>請求</h1>", { headers: { "content-type": "text/html; charset=utf-8" } });
  };

  const { result } = await captureFailurePhase(() => fetch(request(path, { headers }), f.env));
  expect(result.status).toBe(503);
  expect(result.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(result.headers.get("content-language")).toBe("ja");
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("content-security-policy")).toContain("form-action 'none'");
  expect(result.headers.get("x-takosumi-failure-phase")).toBe("dispatch-rejected");
  const html = await result.text();
  expect(html).not.toContain("<form");
  const links = [...html.matchAll(/href="([^"]+)"/gu)].map((match) => match[1]!.replaceAll("&amp;", "&"));
  expect(links).toEqual([path]);
  expect(f.seen.dashboard).toHaveLength(1);

  const retried = await fetch(request(links[0], { headers }), f.env);
  expect(retried.status).toBe(200);
  expect(await retried.text()).toBe("<h1>請求</h1>");
  expect(f.seen.dashboard.map(({ request }) => [request.method, new URL(request.url).search, request.headers.get("accept-language")])).toEqual([
    ["GET", "?workspaceId=ws_selected", "ja"],
    ["GET", "?workspaceId=ws_selected", "ja"],
  ]);
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);
});

async function expectBillingSignIn(result: Response, workspace: string, language: string) {
  expect(result.status).toBe(401);
  expect(result.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(result.headers.get("content-language")).toBe(language);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("referrer-policy")).toBe("no-referrer");
  expect(result.headers.get("content-security-policy"))
    .toBe("default-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'");
  for (const header of ["location", "refresh", "link", "set-cookie", "www-authenticate"]) {
    expect(result.headers.has(header)).toBe(false);
  }
  const html = await result.text();
  expect(html).toContain(`<html lang="${language}">`);
  expect(html).toContain(language === "ja" ? "サインイン" : "Sign in");
  expect(html).not.toContain("<form");
  expect(html).not.toContain("<script");
  const destination = `${root}?workspaceId=${encodeURIComponent(workspace)}&lang=${language}&resume=1`;
  expect([...html.matchAll(/href="([^"]+)"/gu)].map((match) => match[1])).toEqual([
    `/auth/oidc/login?return=${encodeURIComponent(destination)}`,
  ]);
}

test("an anonymous billing GET offers only a local sign-in link returning to its Workspace", async () => {
  const f = fixture();
  f.rpc.authenticateSharedAuth = async incoming => {
    f.seen.auth.push(incoming);
    expect(incoming.headers.has("cookie")).toBe(false);
    return { kind: "unauthenticated" };
  };
  f.rpc.fetchSharedAuth = async () => { throw new Error("billing must not initiate login"); };
  const response = await fetch(new Request(origin + root + "?workspaceId=ws%3Aview&lang=ja", {
    headers: { accept: "text/html,application/xhtml+xml,*/*;q=0.8", "accept-language": "en" },
  }), f.env);
  await expectBillingSignIn(response, "ws:view", "ja");
  expect(f.seen.auth.map(incoming => incoming.method)).toEqual(["GET"]);
  expect(f.seen.selected).toBe(0);
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("a billing view form whose session expired offers sign-in without dispatching the form", async () => {
  const f = fixture();
  f.rpc.authenticateSharedAuth = async incoming => {
    f.seen.auth.push(incoming);
    expect(incoming.body).toBeNull();
    return { kind: "unauthenticated" };
  };
  const response = await fetch(post(root + "?workspaceId=ws_selected", "workspaceId=ws_selected", {
    accept: "text/html", "content-type": "application/x-www-form-urlencoded",
    "accept-language": "en-US,ja;q=0.2",
  }), f.env);
  await expectBillingSignIn(response, "ws_selected", "en");
  expect(f.seen.auth.map(incoming => incoming.method)).toEqual(["POST"]);
  expect(f.seen.selected).toBe(0);
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("a qualified Hosted 401 during billing navigation cancels its body without waiting or replaying", async () => {
  const f = fixture();
  const dispatch = f.rpc.fetchWorkspaceDashboard;
  let cancels = 0;
  f.rpc.fetchWorkspaceDashboard = async function (incoming, session) {
    await dispatch.call(this, incoming, session);
    return new Response(new ReadableStream({
      cancel() { cancels++; return new Promise<never>(() => {}); },
    }), { status: 401, headers: {
      "content-type": "application/json",
      refresh: "0;url=https://other.example.test/",
      link: "<https://other.example.test/>",
      "set-cookie": "synthetic=unused",
      "www-authenticate": "Bearer",
    } });
  };
  const response = await fetch(post(root + "?workspaceId=ws_selected&lang=ja", "workspaceId=ws_selected", {
    accept: "text/html", "content-type": "application/x-www-form-urlencoded",
  }), f.env);
  await expectBillingSignIn(response, "ws_selected", "ja");
  expect(cancels).toBe(1);
  expect(f.seen.auth).toHaveLength(1);
  expect(f.seen.dashboard.map(({ request }) => [request.method, new URL(request.url).search])).toEqual([
    ["POST", "?workspaceId=ws_selected"],
  ]);
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);
});

const billingReturnNavigation = {
  accept: "text/html,application/xhtml+xml,*/*;q=0.8",
  "sec-fetch-mode": "navigate",
  "sec-fetch-dest": "document",
  "sec-fetch-site": "cross-site",
};

test("the cross-site OIDC billing return opens only a data-free landing before a same-origin GET", async () => {
  const f = fixture();
  const billing = root + "?workspaceId=ws%3Aselected&lang=ja";
  const landing = await fetch(request(billing + "&resume=1", { headers: billingReturnNavigation }), f.env);
  expect(landing.status).toBe(200);
  expect(landing.headers.get("content-type")).toBe("text/html; charset=utf-8");
  expect(landing.headers.get("content-language")).toBe("ja");
  expect(landing.headers.get("cache-control")).toBe("private, no-store");
  expect(landing.headers.get("referrer-policy")).toBe("no-referrer");
  expect(landing.headers.get("content-security-policy")).toContain("form-action 'none'");
  for (const header of ["location", "set-cookie", "server-timing"]) expect(landing.headers.has(header)).toBe(false);
  const html = await landing.text();
  for (const value of ["<form", "<script", cookie, "tsub_canonical", "synthetic private dashboard"]) {
    expect(html).not.toContain(value);
  }
  expect(f.seen).toEqual({ auth: [], dashboard: [], selected: 0, generic: [] });
  const links = [...html.matchAll(/href="([^"]+)"/gu)].map((match) => match[1]!.replaceAll("&amp;", "&"));
  expect(links).toEqual([billing]);

  const view = await fetch(request(links[0], {
    headers: { ...billingReturnNavigation, "sec-fetch-site": "same-origin" },
  }), f.env);
  expect(view.status).toBe(200);
  expect(await view.text()).toBe("synthetic private dashboard");
  expect(f.seen.auth.map(incoming => incoming.method)).toEqual(["GET"]);
  expect(f.seen.dashboard.map(({ request }) => [request.method, new URL(request.url).search])).toEqual([
    ["GET", "?workspaceId=ws%3Aselected"],
  ]);
  expect(f.seen.generic).toHaveLength(0);
});

test("billing resume is restricted to a validated top-level HTML GET", async () => {
  const billing = root + "?workspaceId=ws_selected&lang=en";
  const landing = billing + "&resume=1";
  const crossSite = billingReturnNavigation;
  for (const [value, status] of [
    [request(billing, { headers: crossSite }), 403],
    [request(landing + "&resume=1", { headers: crossSite }), 403],
    [request(landing + "&format=json", { headers: crossSite }), 403],
    [request(landing + "&workspaceId=other", { headers: crossSite }), 403],
    [request(landing.replace("lang=en", "lang=fr"), { headers: crossSite }), 403],
    [request(landing.replace("&lang=en", ""), { headers: crossSite }), 403],
    [request(landing.replace("ws_selected", "ws%2Fother"), { headers: crossSite }), 403],
    [request(landing, { headers: { ...crossSite, accept: "application/json" } }), 403],
    [request(landing, { headers: { ...crossSite, "sec-fetch-mode": "cors" } }), 403],
    [request(landing, { headers: { ...crossSite, "sec-fetch-dest": "iframe" } }), 403],
    [request(landing, { headers: { ...crossSite, origin: "https://foreign.example.test" } }), 403],
    [request(landing, { headers: { ...crossSite, authorization: "Bearer synthetic" } }), 401],
    [request(landing, { method: "HEAD", headers: crossSite }), 405],
    [request(landing.replace(root, root + "/subscription"), { headers: crossSite }), 403],
    [post(landing, "workspaceId=ws_selected", {
      ...crossSite, "sec-fetch-site": "same-origin", "content-type": "application/x-www-form-urlencoded",
    }), 400],
  ] as const) {
    const f = fixture();
    expect((await fetch(value, f.env)).status).toBe(status);
    expect(f.seen).toEqual({ auth: [], dashboard: [], selected: 0, generic: [] });
  }
});

test("billing sign-in recovery leaves API, financial and non-browser refusals intact", async () => {
  const view = root + "?workspaceId=ws_selected";
  for (const [value, status, code, dashboard] of [
    [request(view), 401, "unauthenticated", true],
    [request(view + "&format=json", { headers: { accept: "text/html" } }), 401, "unauthenticated", true],
    [request(root + "/subscription?workspaceId=ws_selected", { headers: { accept: "text/html" } }), 401, "unauthenticated", true],
    [post(view, { workspaceId: "ws_selected" }, { accept: "text/html" }), 401, "unauthenticated", true],
    [request(view, { headers: { accept: "text/html", authorization: "Bearer synthetic" } }), 401, "unauthenticated", false],
    [request(view, { headers: { accept: "text/html", "sec-fetch-site": "cross-site" } }), 403, "csrf_failed", false],
    [post(view, "workspaceId=other", { accept: "text/html", "content-type": "application/x-www-form-urlencoded" }), 400, "invalid_billing_request", false],
  ] as const) {
    const f = fixture();
    const dispatch = f.rpc.fetchWorkspaceDashboard;
    f.rpc.fetchWorkspaceDashboard = async function (incoming, session) {
      await dispatch.call(this, incoming, session);
      return Response.json({ error: "unauthenticated" }, { status: 401 });
    };
    const response = await fetch(value, f.env);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: code });
    expect(f.seen.dashboard).toHaveLength(dashboard ? 1 : 0);
    expect(f.seen.generic).toHaveLength(0);
  }
});

test("browser billing recovery leaves API requests, financial forms and known Hosted responses intact", async () => {
  const query = "?workspaceId=ws_selected";
  const form = "workspaceId=ws_selected";
  const browserHeaders = { accept: "text/html", "content-type": "application/x-www-form-urlencoded" };
  for (const value of [
    request(root + query),
    request(root + query + "&format=json", { headers: { accept: "text/html" } }),
    request(root + "/subscription" + query, { headers: { accept: "text/html" } }),
    post(root + query, { workspaceId: "ws_selected" }, { accept: "text/html" }),
    post(root + query, form, { ...browserHeaders, accept: "application/json" }),
    post(root + "/subscription" + query, new URLSearchParams(start).toString(), browserHeaders),
  ]) {
    const f = fixture();
    f.rpc.fetchWorkspaceDashboard = async () => { throw new Error("synthetic unavailable dispatch"); };
    const { result } = await captureFailurePhase(() => fetch(value, f.env));
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ error: "billing_unavailable" });
  }

  const beforeDispatch = fixture();
  beforeDispatch.rpc.authenticateSharedAuth = async () => ({ kind: "unavailable" });
  const denied = await captureFailurePhase(() => fetch(post(root + query, form, browserHeaders), beforeDispatch.env));
  expect(denied.result.headers.get("x-takosumi-failure-phase")).toBe("auth-unavailable");
  expect(await denied.result.json()).toEqual({ error: "billing_unavailable" });
  expect(beforeDispatch.seen.dashboard).toHaveLength(0);

  const known = fixture();
  const selector = { error: "billing_capture_unknown", continuationRef: "view_original" };
  known.rpc.fetchWorkspaceDashboard = async () => Response.json(selector, { status: 503 });
  const { result } = await captureFailurePhase(() => fetch(post(root + query + "&lang=ja", form, browserHeaders), known.env));
  expect(result.status).toBe(503);
  expect(result.headers.get("x-takosumi-failure-phase")).toBe("receiver-returned503");
  expect(await result.json()).toEqual(selector);
});

test("base POST refuses malformed or non-HTTPS receiver navigation without exposing it", async () => {
  for (const location of [null, "javascript:alert(1)", "http://console.example.test/view", "//console.example.test/view", "https://user:password@console.example.test/view", "https://console.example.test/view#fragment", "https://console.example.test/a b", "https://console.example.test/" + "x".repeat(4097)]) {
    const f = fixture();
    let dispatched = 0;
    f.rpc.fetchWorkspaceDashboard = async () => {
      dispatched++;
      return new Response(null, { status: 303, headers: location === null ? {} : { location } });
    };
    const { result, calls } = await captureFailurePhase(() => fetch(post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }), f.env));
    expect(result.status).toBe(503);
    expect(await result.json()).toEqual({ error: "billing_unavailable" });
    expect(result.headers.get("location")).toBeNull();
    expect(result.headers.get("x-takosumi-failure-phase")).toBe("dispatch-invalid-redirect");
    expect(calls).toEqual([[failurePhaseMarker, "dispatch-invalid-redirect", expect.stringMatching(/^brpc_[0-9a-f]{32}$/u)]]);
    expect(dispatched).toBe(1);
  }
});

test("base POST cancels an unused RPC redirect stream without waiting or forwarding it", async () => {
  const f = fixture();
  let cancelled = 0;
  f.rpc.fetchWorkspaceDashboard = async () => new Response(new ReadableStream({
    cancel() { cancelled++; return new Promise<void>(() => {}); },
  }), { status: 303, headers: { location: "https://console.example.test/original-view" } });
  const result = await fetch(post(root + "?workspaceId=ws_selected", { workspaceId: "ws_selected" }), f.env);
  expect(result.status).toBe(200);
  expect(await result.text()).toContain('href="https://console.example.test/original-view"');
  expect(cancelled).toBe(1);
});

test("base GET and financial POST retain the receiver's original redirect", async () => {
  for (const value of [request(), post(root + "/subscription", start)]) {
    const f = fixture();
    f.rpc.fetchWorkspaceDashboard = async () => new Response(null, { status: 303, headers: { location: "https://console.example.test/original-view" } });
    const result = await fetch(value, f.env);
    expect(result.status).toBe(303);
    expect(result.headers.get("location")).toBe("https://console.example.test/original-view");
    expect(result.body).toBeNull();
  }
});

test("financial leaves retain their 40-second deadline and never retry", async () => {
  for (const value of [
    request(root + "/subscription?workspaceId=ws_selected"),
    request(root + "/top-up?workspaceId=ws_selected"),
    post(root + "/subscription", start), post(root + "/subscription/cancel", cancel),
    post(root + "/subscription/plan", plan), post(root + "/top-up", topUp),
  ]) {
    const f = fixture();
    let dispatched = 0;
    f.rpc.fetchWorkspaceDashboard = async () => { dispatched++; return await new Promise<Response>(() => {}); };
    const original = globalThis.setTimeout;
    const delays: number[] = [];
    globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
      delays.push(delay ?? 0);
      return original(handler, delay === 40_000 ? 0 : delay, ...args);
    }) as typeof setTimeout;
    try {
      const { result, calls } = await captureFailurePhase(() => fetch(value, f.env));
      expect(result.status).toBe(503);
      expect(result.headers.get("x-takosumi-failure-phase")).toBeNull();
      expect(calls).toEqual([[failurePhaseMarker, "dispatch-timeout"]]);
      expect(delays).toContain(40_000);
      expect(delays).not.toContain(120_000);
      expect(dispatched).toBe(1);
    } finally {
      globalThis.setTimeout = original;
    }
  }
});

test("billing auth deadline returns a private unavailable response and ignores a late Hosted success", async () => {
  const f = fixture();
  let releaseAuth!: (identity: SharedAuthIdentity) => void;
  let enteredAuth!: () => void;
  const authStarted = new Promise<void>((resolve) => { enteredAuth = resolve; });
  const delayedAuth = new Promise<SharedAuthIdentity>((resolve) => { releaseAuth = resolve; });
  f.rpc.authenticateSharedAuth = async (value) => {
    f.seen.auth.push(value);
    enteredAuth();
    return await delayedAuth;
  };

  const original = globalThis.setTimeout;
  const delays: number[] = [];
  globalThis.setTimeout = ((handler: TimerHandler, delay?: number, ...args: unknown[]) => {
    delays.push(delay ?? 0);
    return original(handler, delay === 5_000 ? 0 : delay, ...args);
  }) as typeof setTimeout;
  let result: Response;
  let calls: unknown[][];
  try {
    const captured = await captureFailurePhase(async () => {
      const pending = fetch(request(), f.env);
      await authStarted;
      return await pending;
    });
    result = captured.result;
    calls = captured.calls;
  } finally {
    globalThis.setTimeout = original;
  }

  expect(delays).toContain(5_000);
  expect(result.status).toBe(503);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("x-takosumi-failure-phase")).toBe("auth-unavailable");
  expect(await result.json()).toEqual({ error: "billing_unavailable" });
  expect(calls).toEqual([[failurePhaseMarker, "auth-unavailable", expect.stringMatching(/^brpc_[0-9a-f]{32}$/u)]]);
  expect(calls[0]![2]).toBe(f.seen.auth[0]!.headers.get("x-takosumi-internal-billing-trace"));
  expect(f.seen.auth).toHaveLength(1);
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);

  releaseAuth({ kind: "authenticated", accountId: "tsub_late_success" });
  await new Promise<void>((resolve) => original(resolve, 0));
  expect(f.seen.dashboard).toHaveLength(0);
  expect(f.seen.selected).toBe(0);
  expect(f.seen.generic).toHaveLength(0);
});

test("billing phase logger failure cannot alter a preflight 503 or its closed phase header", async () => {
  const f = fixture();
  f.rpc.fetchWorkspaceDashboard = undefined as unknown as typeof f.rpc.fetchWorkspaceDashboard;
  const { result, calls } = await captureFailurePhase(() => fetch(request(), f.env), true);
  expect(calls).toEqual([[failurePhaseMarker, "preflight", expect.stringMatching(/^brpc_[0-9a-f]{32}$/u)]]);
  expect(result.status).toBe(503);
  expect(result.headers.get("cache-control")).toBe("private, no-store");
  expect(result.headers.get("x-takosumi-failure-phase")).toBe("preflight");
  expect(await result.json()).toEqual({ error: "billing_unavailable" });
});
