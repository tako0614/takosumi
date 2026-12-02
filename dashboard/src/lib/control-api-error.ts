/** Error thrown for any non-2xx control-plane response. */
export class ControlApiError extends Error {
  /** Definite errors are safe to surface without mutation reconciliation. */
  readonly isIndeterminate: boolean = false;

  constructor(
    readonly status: number,
    readonly code: string | undefined,
    message: string,
    readonly body?: unknown,
    /**
     * True when `message` is only the bare `${status} ${statusText}` HTTP
     * fallback — i.e. the server sent no usable description, so `message`
     * carries no user-facing meaning. Callers (see `lib/error-copy.ts`
     * `friendlyError`) treat this as an opaque server failure and show generic
     * reassuring copy instead of leaking the raw status line.
     */
    readonly isHttpStatusFallback: boolean = false,
  ) {
    super(message);
    this.name = "ControlApiError";
  }

  /** True when the backend rejected because the Source has no synced snapshot. */
  get isSourceSyncRequired(): boolean {
    return this.status === 409 && this.reason === "source_sync_required";
  }

  /** Definite Apply refusal because the reviewed base state has changed. */
  get isApplyStateConflict(): boolean {
    const reason = this.reason;
    return this.status === 409 && this.code === "failed_precondition" &&
      (reason === "state_version_mismatch" || reason === "state_generation_mismatch");
  }

  /** Typed detail payload from deploy-control error envelopes, when present. */
  get details(): unknown {
    return controlErrorDetails(this.body);
  }

  /** Machine-readable detail reason from deploy-control error envelopes. */
  get reason(): string | undefined {
    const details = this.details;
    if (!isRecord(details)) return undefined;
    const reason = details.reason;
    return typeof reason === "string" ? reason : undefined;
  }

  /**
   * Correlation id from the control error envelope (`error.requestId`),
   * suitable for a "quote this id to support" line. Never a message text.
   */
  get requestId(): string | undefined {
    if (!isRecord(this.body)) return undefined;
    const payload = this.body.error;
    if (!isRecord(payload)) return undefined;
    const requestId = payload.requestId;
    return typeof requestId === "string" && requestId.trim().length > 0
      ? requestId
      : undefined;
  }

  /** True when creating a service hit the Workspace/name/environment guard. */
  get isDuplicateService(): boolean {
    return this.status === 409 && this.reason === "duplicate_capsule";
  }

}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

function controlErrorDetails(body: unknown): unknown {
  if (!isRecord(body)) return undefined;
  const payload = body.error;
  if (!isRecord(payload) || !("details" in payload)) return undefined;
  return payload.details;
}
