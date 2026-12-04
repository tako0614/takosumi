import type { R2Object, R2ObjectBody } from "./bindings.ts";
import type { RunnerArtifactKind } from "./durable/OpenTofuRunnerObject.ts";

const BOUNDED_STREAM_INITIAL_BYTES = 64 * 1024;

export class RunnerArtifactSizeLimitError extends Error {
  readonly code = "artifact_size_limit_exceeded";

  constructor(
    readonly artifact: RunnerArtifactKind,
    readonly maxBytes: number,
    readonly observedBytes: number,
  ) {
    super(
      `${artifact} artifact exceeds ${maxBytes} byte limit ` +
        `(observed at least ${observedBytes} bytes)`,
    );
    this.name = "RunnerArtifactSizeLimitError";
  }
}

export function assertArtifactSize(
  artifact: RunnerArtifactKind,
  maxBytes: number,
  observedBytes: number,
): void {
  if (observedBytes > maxBytes) {
    throw new RunnerArtifactSizeLimitError(artifact, maxBytes, observedBytes);
  }
}

/**
 * Reads an HTTP body without ever invoking the runtime's unbounded
 * `arrayBuffer()`/`text()` helpers. A trustworthy Content-Length can reject
 * oversized bodies before the first allocation; absent, invalid, or forged
 * lengths still pass through the byte-counting stream guard.
 */
export async function readBoundedResponseBytes(
  response: Response,
  artifact: RunnerArtifactKind,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal) assertRequestNotAborted(signal);
  const declaredLength = parseContentLength(
    response.headers.get("content-length"),
  );
  if (declaredLength !== undefined && declaredLength > maxBytes) {
    await cancelResponseBody(response);
    throw new RunnerArtifactSizeLimitError(artifact, maxBytes, declaredLength);
  }
  if (!response.body) return new Uint8Array();

  const initialCapacity =
    declaredLength !== undefined
      ? declaredLength
      : Math.min(BOUNDED_STREAM_INITIAL_BYTES, maxBytes);
  let buffer = new Uint8Array(initialCapacity);
  let length = 0;
  const reader = response.body.getReader();
  const abortRead = (): void => {
    void reader.cancel().catch(() => undefined);
  };
  signal?.addEventListener("abort", abortRead, { once: true });
  try {
    while (true) {
      if (signal) assertRequestNotAborted(signal);
      const { done, value } = await reader.read();
      if (signal) assertRequestNotAborted(signal);
      if (done) break;
      const chunk = value instanceof Uint8Array ? value : new Uint8Array(value);
      const nextLength = length + chunk.byteLength;
      if (!Number.isSafeInteger(nextLength) || nextLength > maxBytes) {
        try {
          await reader.cancel();
        } catch {
          // The deterministic limit error is authoritative.
        }
        throw new RunnerArtifactSizeLimitError(
          artifact,
          maxBytes,
          Number.isSafeInteger(nextLength) ? nextLength : maxBytes + 1,
        );
      }
      if (nextLength > buffer.byteLength) {
        const doubled =
          buffer.byteLength === 0
            ? Math.min(BOUNDED_STREAM_INITIAL_BYTES, maxBytes)
            : Math.min(buffer.byteLength * 2, maxBytes);
        const nextCapacity = Math.max(nextLength, doubled);
        const replacement = new Uint8Array(nextCapacity);
        replacement.set(buffer.subarray(0, length));
        buffer = replacement;
      }
      buffer.set(chunk, length);
      length = nextLength;
    }
  } finally {
    signal?.removeEventListener("abort", abortRead);
    reader.releaseLock();
  }
  if (signal) assertRequestNotAborted(signal);
  return buffer.subarray(0, length);
}

export async function readBoundedR2ObjectBytes(
  object: R2ObjectBody,
  artifact: RunnerArtifactKind,
  maxBytes: number,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  if (signal) assertRequestNotAborted(signal);
  assertR2ObjectDeclaredSize(object, artifact, maxBytes);
  // The current Cloudflare R2ObjectBody exposes `body`, while the repository's
  // narrow binding/test doubles still model only arrayBuffer(). Prefer the real
  // stream so a future adapter cannot forge `size` and force an unbounded read.
  const body = (
    object as unknown as {
      readonly body?: ReadableStream<Uint8Array>;
    }
  ).body;
  if (body) {
    return await readBoundedResponseBytes(
      new Response(body, {
        headers: { "content-length": String(object.size) },
      }),
      artifact,
      maxBytes,
      signal,
    );
  }
  if (signal) assertRequestNotAborted(signal);
  const bytes = new Uint8Array(await object.arrayBuffer());
  if (signal) assertRequestNotAborted(signal);
  // R2's size is authoritative in production; checking the materialized bytes
  // as well keeps test doubles and future adapters fail-closed.
  assertArtifactSize(artifact, maxBytes, bytes.byteLength);
  return bytes;
}

export function assertR2ObjectDeclaredSize(
  object: R2Object,
  artifact: RunnerArtifactKind,
  maxBytes: number,
): void {
  if (!Number.isSafeInteger(object.size) || object.size < 0) {
    throw new RunnerArtifactSizeLimitError(artifact, maxBytes, maxBytes + 1);
  }
  assertArtifactSize(artifact, maxBytes, object.size);
}

function parseContentLength(value: string | null): number | undefined {
  if (value === null || !/^(?:0|[1-9][0-9]*)$/u.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

async function cancelResponseBody(response: Response): Promise<void> {
  if (!response.body) return;
  try {
    await response.body.cancel();
  } catch {
    // Best effort only; the caller still receives the deterministic limit error.
  }
}

export function assertRequestNotAborted(signal: AbortSignal): void {
  if (signal.aborted) {
    throw new DOMException("runner request aborted", "AbortError");
  }
}
