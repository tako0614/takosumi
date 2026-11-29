import {
  appendServerTiming,
  measureServerTiming,
  type ServerTimingBucket,
} from "../../accounts/service/src/server-timing.ts";
import {
  authenticateSharedAuthRequest,
  sharedAuthConfigured,
  type SharedAuthEnvironment,
  type SharedAuthRpc,
} from "../../worker/src/shared_auth_rpc.ts";
import type { PlatformExtensionRoute } from "./platform_extensions.ts";

const basePath = "/api/v1/billing";
const failurePhaseHeader = "x-takosumi-failure-phase";
const readPaths = new Set([basePath, `${basePath}/subscription`, `${basePath}/top-up`]);
const actionPaths = new Set([
  basePath,
  `${basePath}/subscription`, `${basePath}/subscription/cancel`,
  `${basePath}/subscription/plan`, `${basePath}/top-up`,
]);
const bodyLimit = 4096;
// Match the existing private identity-RPC budget; body ingestion cannot hold
// the unauthenticated ingress open indefinitely before that RPC starts.
const bodyReadTimeoutMs = 5_000;
// Base documents and their command-free view capture can outlive the ordinary
// financial RPC budget. Keep one finite wait for that original response; never
// retry it. Financial leaves retain their existing deadline.
const viewDispatchTimeoutMs = 120_000;
const financialDispatchTimeoutMs = 40_000;
const safeWorkspace = /^[A-Za-z0-9_.:-]{1,128}$/u;
const safeOperation = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,95}$/u;
const safePlan = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/u;
type BillingFailurePhase = "preflight" | "auth-unavailable" | "dispatch-nonresponse" |
  "dispatch-rejected" | "dispatch-timeout" | "dispatch-invalid-redirect" | "receiver-returned503";

function exactViewWorkspace(value: unknown): value is string {
  return typeof value === "string" && safeWorkspace.exec(value)?.[0] === value;
}

interface BrowserBillingRpc extends SharedAuthRpc {
  fetchWorkspaceDashboard(
    request: Request,
    session: { readonly authKind: "session"; readonly subject: string },
  ): Promise<Response>;
}

function response(status: number, code: string, allow?: string): Response {
  return Response.json({ error: code }, {
    status,
    headers: { "cache-control": "private, no-store", ...(allow ? { allow } : {}) },
  });
}

const billingViewText = {
  en: {
    title: "Continue to billing",
    ready: "Your billing view is ready.",
    open: "Open billing in Takoserver Console",
    unconfirmed: "Could not confirm the billing view",
    check: "Return to billing to check the current view.",
    returnToBilling: "Return to billing",
    signInRequired: "Sign in to open billing",
    signInPrompt: "Sign in to return to billing for this Workspace.",
    signIn: "Sign in",
  },
  ja: {
    title: "請求画面へ進む",
    ready: "請求画面を開く準備ができました。",
    open: "Takoserver Consoleで請求を開く",
    unconfirmed: "請求画面の準備状況を確認できませんでした",
    check: "請求画面に戻って、現在の状態を確認してください。",
    returnToBilling: "請求画面に戻る",
    signInRequired: "請求画面を開くにはサインインしてください",
    signInPrompt: "サインインすると、このワークスペースの請求画面に戻ります。",
    signIn: "サインイン",
  },
};
type BillingLanguage = keyof typeof billingViewText;

// The Hosted 303 has no representation language. Match the language order
// used by the Hosted billing document for the same forwarded preference.
function billingLanguageFromHeader(value: string | null): BillingLanguage {
  let selected: BillingLanguage = "en";
  let bestWeight = 0;
  for (const range of value?.toLowerCase().split(",") ?? []) {
    const [tag, weight] = range.trim().split(";");
    const language = tag?.trim().split("-", 1)[0];
    if (language !== "ja" && language !== "en") continue;
    const quality = weight === undefined ? 1 : Number(/^q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u.exec(weight.trim())?.[1]);
    if (quality > bestWeight) {
      selected = language;
      bestWeight = quality;
    }
  }
  return selected;
}

function viewNavigationConfirmation(result: Response, locale: BillingLanguage): Response | null {
  const location = result.headers.get("location");
  if (!location || location.length > 4096) return null;
  try {
    const destination = new URL(location);
    if (destination.protocol !== "https:" || destination.username || destination.password ||
      destination.hash || destination.href !== location) return null;
  } catch { return null; }
  // RPC may represent an empty redirect body as a stream. It is never the
  // confirmation document; cancel ownership without awaiting a hostile body.
  void result.body?.cancel().catch(() => undefined);
  // The selected private receiver already owns this destination. A form's
  // cross-origin 303 is blocked by the original document's form-action 'self'.
  // Keep that policy and expose one explicit GET link to the same saved view.
  const escaped = location.replaceAll("&", "&amp;").replaceAll('"', "&quot;")
    .replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll("'", "&#39;");
  const headers = new Headers(result.headers);
  for (const name of ["location", "content-length", "content-encoding", "content-disposition", "refresh", "link"]) headers.delete(name);
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("content-language", locale);
  headers.set("cache-control", "private, no-store");
  headers.set("referrer-policy", "no-referrer");
  headers.set("content-security-policy", "default-src 'none'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'");
  headers.set("x-content-type-options", "nosniff");
  const text = billingViewText[locale];
  return new Response(`<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>${text.title}</title><main><h1>${text.title}</h1><p>${text.ready}</p><a href="${escaped}" referrerpolicy="no-referrer">${text.open}</a></main></html>`, {
    status: 200, headers,
  });
}

function viewNavigationRecovery(workspaceId: string, locale: BillingLanguage, status: 200 | 401 | 503): Response {
  const returnPath = `${basePath}?workspaceId=${encodeURIComponent(workspaceId)}&lang=${locale}`;
  const requiresSignIn = status === 401;
  const href = requiresSignIn
    ? `/auth/oidc/login?return=${encodeURIComponent(`${returnPath}&resume=1`)}`
    : returnPath.replaceAll("&", "&amp;");
  const text = billingViewText[locale];
  const title = requiresSignIn ? text.signInRequired : status === 200 ? text.title : text.unconfirmed;
  const prompt = requiresSignIn ? text.signInPrompt : text.check;
  const label = requiresSignIn ? text.signIn : text.returnToBilling;
  const html = `<!doctype html><html lang="${locale}"><meta charset="utf-8"><meta name="referrer" content="no-referrer"><title>${title}</title><main><h1>${title}</h1><p>${prompt}</p><a href="${href}">${label}</a></main></html>`;
  return new Response(html, {
    status,
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-language": locale,
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
      "content-security-policy": "default-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'none'",
      "x-content-type-options": "nosniff",
    },
  });
}

/**
 * Optional browser-only private-RP bridge, before generic credential stripping.
 * The session is a canonical assertion, not membership or financial authority.
 * The receiver must independently authenticate this Request and qualify every
 * financial operation; an absent receiver never falls back to an extension.
 */
export async function handlePlatformBrowserBillingRequest(
  request: Request,
  env: SharedAuthEnvironment,
  route: PlatformExtensionRoute | undefined,
): Promise<Response | undefined> {
  const url = new URL(request.url);
  if (!(url.pathname === basePath || url.pathname.startsWith(`${basePath}/`)) ||
    !sharedAuthConfigured(env)) return undefined;
  const method = request.method;
  const headers = new Headers(request.headers);
  const signal = request.signal;
  if (!readPaths.has(url.pathname) && !actionPaths.has(url.pathname)) {
    return response(404, "not_found");
  }
  const allow = [readPaths.has(url.pathname) ? "GET" : "", actionPaths.has(url.pathname) ? "POST" : ""]
    .filter(Boolean).join(", ");
  if (!(method === "GET" && readPaths.has(url.pathname)) &&
    !(method === "POST" && actionPaths.has(url.pathname))) {
    return response(405, "method_not_allowed", allow);
  }

  // Capture all binding methods, configuration and original headers before any
  // await. No live env, route or request-header lookup can retarget this call.
  const binding = env.HOSTED;
  const selected = {
    TAKOSUMI_SHARED_AUTH_PROFILE: env.TAKOSUMI_SHARED_AUTH_PROFILE,
    TAKOSUMI_SHARED_AUTH_ORIGIN: env.TAKOSUMI_SHARED_AUTH_ORIGIN,
    TAKOSUMI_ENVIRONMENT: env.TAKOSUMI_ENVIRONMENT,
  };
  const selectedStaging = selected.TAKOSUMI_SHARED_AUTH_PROFILE === "shared-account" &&
    selected.TAKOSUMI_ENVIRONMENT === "staging";
  const baseView = url.pathname === basePath;
  // Generate a request-local log join only for the selected base view.
  // Public x-takosumi-* headers are rejected below and are never its source.
  let billingTrace: string | undefined;
  if (selectedStaging && baseView) {
    try { billingTrace = `brpc_${crypto.randomUUID().replaceAll("-", "")}`; } catch { /* diagnostics cannot block the request */ }
  }
  const logFailure = (phase: BillingFailurePhase): void => {
    if (!selectedStaging) return;
    try { console.error("takosumi_browser_billing_failure_phase", phase, ...(billingTrace ? [billingTrace] : [])); }
    catch { /* logging cannot change the reply */ }
  };
  const failed = (phase: BillingFailurePhase, result: Response): Response => {
    logFailure(phase);
    if (selectedStaging && baseView && result.status === 503) {
      try { result.headers.set(failurePhaseHeader, phase); } catch { /* diagnostics cannot change the reply */ }
    }
    return result;
  };
  if (!route || route.basePath !== basePath || route.matchMode === "exact" ||
    (route.authMode ?? "platform") !== "platform" || route.authDelivery !== "context" ||
    !binding || typeof binding !== "object" ||
    Reflect.get(env, route.handlerKey) !== binding) {
    return failed("preflight", response(503, "billing_unavailable"));
  }
  const candidate = binding as Partial<BrowserBillingRpc>;
  const authenticate = candidate.authenticateSharedAuth;
  const authFetch = candidate.fetchSharedAuth;
  const resolve = candidate.resolveSharedAuthWorkspace;
  const dashboard = candidate.fetchWorkspaceDashboard;
  if (typeof authenticate !== "function" || typeof authFetch !== "function" ||
    typeof resolve !== "function" || typeof dashboard !== "function") {
    return failed("preflight", response(503, "billing_unavailable"));
  }
  // RPC method properties are proxies: looking up their `.bind` would invoke
  // a remote method named "bind". Reflect.apply captures the real local call
  // target and receiver without traversing another RPC property.
  const rpc: SharedAuthRpc = Object.freeze({
    fetchSharedAuth: (value: Request) => Reflect.apply(authFetch, binding, [value]),
    authenticateSharedAuth: (value: Request) => Reflect.apply(authenticate, binding, [value]),
    resolveSharedAuthWorkspace: (value: Request, id: string) => Reflect.apply(resolve, binding, [value, id]),
  });
  const dispatch = (value: Request, session: Parameters<BrowserBillingRpc["fetchWorkspaceDashboard"]>[1]) =>
    Reflect.apply(dashboard, binding, [value, session]);
  const capturedEnv = Object.freeze({ ...selected, HOSTED: rpc });
  if (!selectedStaging) return response(503, "billing_unavailable");
  if (url.origin !== selected.TAKOSUMI_SHARED_AUTH_ORIGIN) return response(404, "not_found");
  // Explicit credentials cannot fall back to cookies. Public authority-shaped
  // headers are rejected, not interpreted as private caller identity.
  for (const name of headers.keys()) {
    if (name === "authorization" || name === "proxy-authorization" ||
      name.startsWith("x-auth-") || name.startsWith("x-takosumi-") ||
      name.startsWith("x-financial-") ||
      ["x-principal", "x-payer", "x-authority", "x-source-epoch", "x-organization-id", "x-workspace-ref"].includes(name)) {
      return response(401, "unauthenticated");
    }
  }
  const origin = headers.get("origin");
  const site = headers.get("sec-fetch-site");
  const foreignOrigin = origin !== null && origin !== url.origin;
  const foreignSite = site !== null && site !== "same-origin" && site !== "none";
  const query = url.searchParams;
  const language = query.get("lang");
  const selectedWorkspace = query.get("workspaceId");
  const acceptsHtml = headers.get("accept")?.split(",").some((type) => type.trim() === "text/html");
  // An OIDC redirect chain may still be cross-site after the local callback.
  // Only this data-free landing is available there. The link starts a fresh
  // same-origin GET subject to the ordinary billing and RP checks.
  if (baseView && method === "GET" && acceptsHtml && !signal.aborted &&
    !foreignOrigin && (!foreignSite || site === "cross-site") &&
    headers.get("sec-fetch-mode") === "navigate" && headers.get("sec-fetch-dest") === "document" &&
    query.size === 3 && query.get("resume") === "1" && exactViewWorkspace(selectedWorkspace) &&
    (language === "en" || language === "ja")) {
    return viewNavigationRecovery(selectedWorkspace, language, 200);
  }
  if (foreignOrigin || (method === "POST" && origin !== url.origin) || foreignSite) {
    return response(403, "csrf_failed");
  }
  const allowedQuery = method === "GET" ? ["workspaceId", "format"] : ["workspaceId"];
  if (baseView) allowedQuery.push("lang");
  if ([...query.keys()].some((key) => !allowedQuery.includes(key) || query.getAll(key).length !== 1) ||
    (query.has("format") && query.get("format") !== "json") ||
    (language !== null && language !== "en" && language !== "ja")) {
    return response(400, "invalid_billing_request");
  }
  if ((selectedWorkspace !== null && !safeWorkspace.test(selectedWorkspace)) ||
    (method === "GET" && selectedWorkspace === null) ||
    (method === "POST" && url.pathname === basePath && !exactViewWorkspace(selectedWorkspace))) {
    return response(400, "invalid_billing_request");
  }
  if (signal.aborted) return response(400, "invalid_billing_request");

  const contentType = headers.get("content-type")?.split(";")[0];
  let body: Uint8Array<ArrayBuffer> | undefined;
  if (method === "POST") {
    if (language !== null && contentType !== "application/x-www-form-urlencoded") {
      return response(400, "invalid_billing_request");
    }
    if (contentType !== "application/json" && contentType !== "application/x-www-form-urlencoded") {
      return response(415, "unsupported_media_type");
    }
    const length = headers.get("content-length");
    if (length !== null && (!/^(0|[1-9][0-9]*)$/u.test(length) || Number(length) > bodyLimit)) {
      return response(413, "billing_body_too_large");
    }
    try {
      body = await readBoundedBody(request, signal);
      const text = new TextDecoder("utf-8", { fatal: true }).decode(body);
      const fields = contentType === "application/json" ? flatJson(text) : formFields(text);
      if (!validAction(url.pathname, fields, contentType === "application/x-www-form-urlencoded") ||
        (selectedWorkspace !== null && fields.workspaceId !== selectedWorkspace)) {
        return response(400, "invalid_billing_request");
      }
    } catch (error) {
      if (error instanceof BillingBodyTimeout) return response(408, "billing_body_timeout");
      return error instanceof RangeError
        ? response(413, "billing_body_too_large")
        : response(400, "invalid_billing_request");
    }
  }

  const acceptLanguage = baseView ? language ?? headers.get("accept-language") : null;
  const recoveryWorkspace = baseView &&
    (method === "GET" ? !query.has("format") : contentType === "application/x-www-form-urlencoded") &&
    acceptsHtml &&
    exactViewWorkspace(selectedWorkspace) ? selectedWorkspace : undefined;
  const signInRequired = () => recoveryWorkspace === undefined
    ? response(401, "unauthenticated")
    : viewNavigationRecovery(recoveryWorkspace, billingLanguageFromHeader(acceptLanguage), 401);

  const privateHeaders = new Headers();
  for (const name of ["cookie", "origin", "sec-fetch-site", "accept", ...(method === "POST" ? ["content-type"] : [])]) {
    const value = headers.get(name);
    if (value !== null) privateHeaders.set(name, value);
  }
  // Authentication gets a headers-only snapshot, so no tee or duplicate body
  // read exists. Only the narrow dashboard RPC receives the bounded body bytes.
  if (signal.aborted) return response(400, "invalid_billing_request");
  const timings: ServerTimingBucket = baseView && method === "GET" && !query.has("format") ? [] : undefined;
  const identity = await measureServerTiming(timings, "tk_billing_rp_auth", () =>
    authenticateSharedAuthRequest(new Request(url, {
      method, headers: privateHeaders, redirect: "manual",
    }), capturedEnv, billingTrace));
  if (signal.aborted) return response(400, "invalid_billing_request");
  if (identity?.kind === "unauthenticated") return signInRequired();
  if (identity?.kind !== "authenticated") {
    return failed("auth-unavailable", response(503, "billing_unavailable"));
  }
  const dashboardUrl = new URL(url);
  if (language !== null) {
    // Keep the original spelling and order of selectors that older receivers accept.
    dashboardUrl.search = url.search.slice(1).split("&")
      .filter((field) => !new URLSearchParams(field).has("lang")).join("&");
  }
  if (acceptLanguage !== null) privateHeaders.set("accept-language", acceptLanguage);
  const dispatchUnavailable = () => recoveryWorkspace === undefined
    ? response(503, "billing_unavailable")
    : viewNavigationRecovery(recoveryWorkspace, billingLanguageFromHeader(acceptLanguage), 503);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const dispatchDeadline = Symbol();
  let awaitingDispatch = false;
  try {
    const result = await measureServerTiming(timings, "tk_billing_rpc", () => {
      const privateRequest = new Request(dashboardUrl, { method, headers: privateHeaders, body, redirect: "manual" });
      awaitingDispatch = true;
      return Promise.race([
        dispatch(privateRequest, Object.freeze({ authKind: "session", subject: identity.accountId })),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(dispatchDeadline),
            baseView ? viewDispatchTimeoutMs : financialDispatchTimeoutMs);
        }),
      ]);
    });
    awaitingDispatch = false;
    if (!(result instanceof Response)) {
      return failed("dispatch-nonresponse", dispatchUnavailable());
    }
    if (result.status === 401 && recoveryWorkspace !== undefined) {
      // The selected Hosted view rechecks the RP after the gateway. Its
      // unauthenticated response has no browser session headers to forward.
      void result.body?.cancel().catch(() => undefined);
      return signInRequired();
    }
    let selectedResult = result;
    if (baseView && method === "POST" && result.status === 303) {
      const confirmation = viewNavigationConfirmation(result, billingLanguageFromHeader(acceptLanguage));
      if (!confirmation) return failed("dispatch-invalid-redirect", response(503, "billing_unavailable"));
      selectedResult = confirmation;
    }
    const responseHeaders = new Headers(selectedResult.headers);
    responseHeaders.delete(failurePhaseHeader);
    responseHeaders.set("cache-control", "private, no-store");
    const returned = new Response(selectedResult.body, { status: selectedResult.status, statusText: selectedResult.statusText, headers: responseHeaders });
    if (returned.status === 503) return failed("receiver-returned503", returned);
    // Only authenticated HTML page loads expose these two fixed durations.
    if (timings && returned.status === 200 &&
      responseHeaders.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "text/html") {
      return appendServerTiming(returned, timings);
    }
    return returned;
  } catch (error) {
    // A lost response never retries or creates a new operation/reference.
    return failed(error === dispatchDeadline ? "dispatch-timeout" : "dispatch-rejected",
      awaitingDispatch ? dispatchUnavailable() : response(503, "billing_unavailable"));
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

class BillingBodyTimeout extends Error {}

async function readBoundedBody(request: Request, signal: AbortSignal): Promise<Uint8Array<ArrayBuffer>> {
  if (signal.aborted || request.bodyUsed || !request.body) throw new TypeError("invalid body");
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let abort: () => void = () => {};
  const interrupted = new Promise<never>((_resolve, reject) => {
    abort = () => reject(new TypeError("request aborted"));
    timer = setTimeout(() => reject(new BillingBodyTimeout()), bodyReadTimeoutMs);
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
  });
  try {
    for (;;) {
      const next = await Promise.race([reader.read(), interrupted]);
      // Already-buffered read/done promises can win against an earlier abort
      // rejection by iterable order. Never interpret that as a live request.
      if (signal.aborted) throw new TypeError("request aborted");
      if (next.done) break;
      length += next.value.byteLength;
      if (length > bodyLimit) throw new RangeError("body too large");
      chunks.push(next.value);
    }
  } catch (error) {
    // A hostile underlying cancel() may itself never settle. Cancel ownership
    // immediately, handle its rejection, and never await it at this boundary.
    void reader.cancel().catch(() => undefined);
    throw error;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    signal.removeEventListener("abort", abort);
    reader.releaseLock();
  }
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  return bytes;
}

function formFields(text: string): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null);
  for (const [key, value] of new URLSearchParams(text)) {
    if (Object.hasOwn(result, key)) throw new TypeError("duplicate field");
    result[key] = value;
  }
  return result;
}

// The published action DTOs are flat strings, except top-up's integer cash
// amount. Parse that closed grammar without JSON.parse's duplicate-key loss.
function flatJson(text: string): Record<string, unknown> {
  const result: Record<string, unknown> = Object.create(null);
  const string = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[0-9a-fA-F]{4}))*"/y;
  const number = /-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/y;
  let cursor = 0;
  const space = () => { while (/[ \t\r\n]/u.test(text[cursor] ?? "!") && cursor < text.length) cursor++; };
  const token = (pattern: RegExp) => {
    space(); pattern.lastIndex = cursor;
    const match = pattern.exec(text);
    if (!match) throw new TypeError("invalid field");
    cursor = pattern.lastIndex;
    return JSON.parse(match[0]);
  };
  space();
  if (text[cursor++] !== "{") throw new TypeError("invalid object");
  space();
  if (text[cursor] !== "}") {
    for (;;) {
      const key: string = token(string);
      if (Object.hasOwn(result, key)) throw new TypeError("duplicate field");
      space();
      if (text[cursor++] !== ":") throw new TypeError("invalid field");
      space();
      result[key] = token(text[cursor] === '"' ? string : number);
      space();
      if (text[cursor] === "}") break;
      if (text[cursor++] !== ",") throw new TypeError("invalid object");
    }
  }
  cursor++; space();
  if (cursor !== text.length) throw new TypeError("invalid object");
  return result;
}

function validAction(path: string, fields: Record<string, unknown>, form: boolean): boolean {
  if (path === basePath) {
    return Object.keys(fields).length === 1 && Object.hasOwn(fields, "workspaceId") &&
      exactViewWorkspace(fields.workspaceId);
  }
  const topUp = path === `${basePath}/top-up`;
  const start = path === `${basePath}/subscription`;
  const cancel = path === `${basePath}/subscription/cancel`;
  const expected = Object.hasOwn(fields, "expectedOperationKey");
  const allowed = ["workspaceId", "operationKey", topUp ? "checkoutConsent" : "consent",
    ...(topUp ? [form ? "amountUsd" : "amountMinor"] : cancel ? [] : ["planKey"]),
    ...(expected ? ["expectedOperationKey", ...(start ? ["reconcileOriginalConsent"] : [])] : [])];
  if (Object.keys(fields).sort().join() !== allowed.sort().join() ||
    typeof fields.workspaceId !== "string" || !safeWorkspace.test(fields.workspaceId) ||
    typeof fields.operationKey !== "string" || !safeOperation.test(fields.operationKey) ||
    (expected && (typeof fields.expectedOperationKey !== "string" || !safeOperation.test(fields.expectedOperationKey)))) return false;
  if (topUp) {
    if (fields.checkoutConsent !== "interactive-checkout") return false;
    if (!form) return typeof fields.amountMinor === "number" && Number.isSafeInteger(fields.amountMinor) && fields.amountMinor > 0;
    if (typeof fields.amountUsd !== "string" || !/^(0|[1-9][0-9]*)(\.[0-9]{1,2})?$/u.test(fields.amountUsd)) return false;
    const [whole, fraction = ""] = fields.amountUsd.split(".");
    const minor = BigInt(whole!) * 100n + BigInt(fraction.padEnd(2, "0"));
    return minor > 0n && minor <= BigInt(Number.MAX_SAFE_INTEGER);
  }
  if (fields.consent !== (start ? "subscription-checkout" : cancel ? "cancel-subscription" : "change-subscription-plan")) return false;
  if (!cancel && (typeof fields.planKey !== "string" || !safePlan.test(fields.planKey))) return false;
  return !start || !expected || ["retry-original-subscription", "check-original-subscription"].includes(String(fields.reconcileOriginalConsent));
}
