import { ControlApiError } from "./control-api-error.ts";
import {
  canReuseRecentSharedAuthProbe,
  invalidateRecentSharedAuthProbe,
  preflightSharedAuthSession,
  requireSharedAuthReadResponse,
  SHARED_AUTH_READ_HEADER,
  throwIfSharedAuthCallerAborted,
} from "./shared-auth-session-preflight.ts";

export interface RequestOpts {
  readonly cache?: "no-store";
  readonly identifyReadTransportFailure?: boolean;
  readonly acceptResponseAfterAbort?: boolean;
  readonly reuseRecentSharedAuthProbe?: boolean;
  readonly isCurrent?: () => boolean;
  readonly beforeDispatch?: () => void;
  readonly onResponseStatus?: (status: number) => void;
  readonly method?: string;
  readonly body?: unknown;
  readonly signal?: AbortSignal;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Fetch or response-body transport failed before a usable read was received. */
export class ControlReadTransportError extends Error {}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException("Request was aborted.", "AbortError");
  }
}

export function throwIfReadRetired(options: RequestOpts): void {
  if (!options.isCurrent) return;
  throwIfAborted(options.signal);
  if (!options.isCurrent()) throw new DOMException("Read owner was retired.", "AbortError");
}

/** Owns the session fence for a control client and its projection reset. */
export function createControlTransport(resetAppOwnershipCache: () => void) {
  let controlSessionEpoch = 0;
  let sessionVerification: symbol | undefined;

  /** The foreground session check owns the sign-in decision while Home is covered. */
  function beginControlSessionVerification(): () => void {
    const verification = Symbol();
    controlSessionEpoch++;
    sessionVerification = verification;
    return () => {
      if (sessionVerification === verification) sessionVerification = undefined;
    };
  }

  /** Discard app projections and retire auth side effects from the previous session. */
  function clearControlSessionProjections(): void {
    controlSessionEpoch++;
    resetAppOwnershipCache();
  }

  async function controlFetch<T>(
    path: string,
    opts: RequestOpts = {},
  ): Promise<T> {
    const sessionEpoch = controlSessionEpoch;
    const verifyingSession = sessionVerification !== undefined;
    throwIfReadRetired(opts);
    const headers: Record<string, string> = {
      accept: "application/json",
      // Value-free self-identification read only by the server's legacy
      // Workspace telemetry (TASK-0118 Phase 9).
      "takosumi-client": "takosumi-dashboard",
      ...(opts.headers ?? {}),
    };
    let body: BodyInit | undefined;
    if (opts.body !== undefined) {
      if (headers["content-type"] === undefined) {
        headers["content-type"] = "application/json";
      }
      body = JSON.stringify(opts.body);
    }
    const method = opts.method ?? "GET";
    // JSON mutations must stay on the API route selected by the caller.
    const redirect = ["GET", "HEAD", "OPTIONS"].includes(method.toUpperCase()) ? "follow" : "error";
    const reusedProbe = method === "GET" && opts.reuseRecentSharedAuthProbe &&
      canReuseRecentSharedAuthProbe();
    if (reusedProbe) headers[SHARED_AUTH_READ_HEADER] = "1";
    else {
      const preflight = preflightSharedAuthSession(opts.signal);
      if (preflight) await preflight;
    }
    throwIfSharedAuthCallerAborted(opts.signal);
    throwIfReadRetired(opts);
    opts.beforeDispatch?.();
    const response = fetch(path, {
      method,
      headers,
      body,
      credentials: "include",
      redirect,
      signal: opts.signal,
      ...(reusedProbe ? { cache: "no-store" } : opts.cache ? { cache: opts.cache } : {}),
    });
    const res = opts.identifyReadTransportFailure ? await response.catch((failure: unknown) => {
      if (failure instanceof TypeError) {
        throw new ControlReadTransportError("Control read could not reach the server.", { cause: failure });
      }
      throw failure;
    }) : await response;

    // A late response must not redirect a replacement screen or clear its
    // ownership cache after the requesting scope retires. Apply also keeps a
    // received HTTP decision when only its transport deadline has expired.
    throwIfReadRetired(opts.acceptResponseAfterAbort
      ? { isCurrent: opts.isCurrent }
      : opts);
    opts.onResponseStatus?.(res.status);
    if (reusedProbe) requireSharedAuthReadResponse(res);
    if (res.status === 401) {
      if (sessionEpoch !== controlSessionEpoch || verifyingSession) {
        throw new DOMException("Request session was retired.", "AbortError");
      }
      invalidateRecentSharedAuthProbe();
      resetAppOwnershipCache();
      // The control routes share the account-plane session gate. On expiry, send
      // the operator back through sign-in, preserving the intended destination
      // (mirrors the account-plane apiFetch behaviour).
      if (typeof location !== "undefined") {
        const intended = location.pathname + location.search + location.hash;
        location.assign("/sign-in?return=" + encodeURIComponent(intended));
      }
      throw new ControlApiError(401, "unauthorized", "session expired");
    }

    const ct = res.headers.get("content-type") ?? "";
    const data = ct.includes("application/json")
      ? await res.json().catch((failure: unknown) => {
        if (res.ok && opts.identifyReadTransportFailure && failure instanceof TypeError) {
          throw new ControlReadTransportError("Control read response was interrupted.", { cause: failure });
        }
        return undefined;
      })
      : undefined;

    if (!res.ok) {
      const deployControlError = (
        data as
          | {
              error?: { code?: string; message?: string };
            }
          | undefined
      )?.error;
      const legacyError = (data as { error?: string } | undefined)?.error;
      const code =
        typeof legacyError === "string" ? legacyError : deployControlError?.code;
      const desc =
        (data as { error_description?: string } | undefined)?.error_description ??
        deployControlError?.message;
      throw new ControlApiError(
        res.status,
        code,
        desc ?? `${res.status} ${res.statusText}`,
        data,
        // No server-provided description → the message is just the HTTP status
        // line, which must never surface raw. Flag it as an opaque failure.
        desc === undefined,
      );
    }
    // 204 No Content resolves to undefined.
    return data as T;
  }

  return {
    beginControlSessionVerification,
    clearControlSessionProjections,
    controlFetch,
  };
}

const CONTROL_REQUEST_TIMEOUT_MS = 30_000;
export type ControlReadScope = Pick<RequestOpts, "signal" | "cache" | "isCurrent">;
export type RecoverableControlReadScope = ControlReadScope & Pick<RequestOpts, "identifyReadTransportFailure">;

/** Bounds a request through response decoding and retires late responses. */
export async function withControlDeadline<T>(
  label: string,
  scope: ControlReadScope,
  request: (scope: ControlReadScope) => Promise<T>,
): Promise<T> {
  const caller = scope.signal;
  throwIfAborted(caller);
  const controller = new AbortController();
  const signal = controller.signal;
  const requestScope = { ...scope, signal, isCurrent: () => !signal.aborted && (scope.isCurrent?.() ?? true) };
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(new DOMException("Request was aborted.", "AbortError"));
      controller.abort();
    };
    caller?.addEventListener("abort", onAbort, { once: true });
    timer = setTimeout(() => {
      // Settle the timeout before aborting, including when fetch rejects on abort.
      reject(new ControlApiError(0, "request_timeout", `${label} timed out after ${CONTROL_REQUEST_TIMEOUT_MS}ms`));
      controller.abort();
    }, CONTROL_REQUEST_TIMEOUT_MS);
  });
  try {
    // Some transports and response bodies ignore abort. Race the whole request
    // and fence controlFetch's session-expiry handling after retirement.
    const result = await Promise.race([request(requestScope), stopped]);
    throwIfReadRetired(requestScope);
    return result;
  } finally {
    clearTimeout(timer);
    if (onAbort) caller?.removeEventListener("abort", onAbort);
  }
}
