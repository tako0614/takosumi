export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    readonly body?: unknown,
    /**
     * True when `message` is only the bare `${status} ${statusText}` HTTP
     * fallback — the server sent no usable description. Callers (see
     * `lib/error-copy.ts` `friendlyError`) treat this as an opaque server
     * failure and show generic reassuring copy instead of the raw status line.
     */
    readonly isHttpStatusFallback: boolean = false,
  ) {
    super(message);
    this.name = "ApiError";
  }
}
