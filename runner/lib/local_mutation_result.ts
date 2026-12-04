/** Process-local bytes for successful mutation readback after durable completion. */
import type { PreparationCompletion } from "./run_completion.ts";
import { isRecord } from "./util.ts";

const MAX_SUCCESS_CACHE_ENTRIES = 16;
const MAX_SUCCESS_CACHE_BYTES = 2 * 1024 * 1024;

interface CachedSuccess {
  readonly completion: PreparationCompletion;
  readonly resultBytes: Uint8Array;
}

const successfulResults = new Map<string, CachedSuccess>();
let successfulResultBytes = 0;

export function materializeSuccessfulResult(result: Record<string, unknown>): {
  readonly projection: Record<string, unknown>;
  readonly resultBytes: Uint8Array;
} {
  const projection = {
    runId: result.runId,
    action: result.action,
    status: "succeeded",
    exitCode: 0,
    ...(Array.isArray(result.providerInstallation)
      ? { providerInstallation: result.providerInstallation }
      : {}),
    ...(isRecord(result.outputs) ? { outputs: result.outputs } : {}),
    ...(typeof result.stderr === "string" ? { stderr: result.stderr } : {}),
  };
  return {
    projection,
    resultBytes: new TextEncoder().encode(JSON.stringify(projection)),
  };
}

export function cacheSuccessfulResult(runId: string, entry: CachedSuccess): void {
  if (entry.resultBytes.byteLength > MAX_SUCCESS_CACHE_BYTES) return;
  const existing = successfulResults.get(runId);
  if (existing) successfulResultBytes -= existing.resultBytes.byteLength;
  successfulResults.delete(runId);
  successfulResults.set(runId, entry);
  successfulResultBytes += entry.resultBytes.byteLength;
  while (successfulResults.size > MAX_SUCCESS_CACHE_ENTRIES ||
    successfulResultBytes > MAX_SUCCESS_CACHE_BYTES) {
    const oldest = successfulResults.keys().next().value;
    if (oldest === undefined) break;
    const removed = successfulResults.get(oldest);
    if (removed) successfulResultBytes -= removed.resultBytes.byteLength;
    successfulResults.delete(oldest);
  }
}

export function readCachedSuccessfulResult(runId: string): CachedSuccess | undefined {
  return successfulResults.get(runId);
}
