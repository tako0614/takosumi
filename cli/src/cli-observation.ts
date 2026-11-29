/** Shared CLI observation deadline and timeout option policy. */
import { isJapaneseCli } from "./cli-help.ts";
import type { CliIo } from "./cli-io.ts";

export const MAX_APP_OBSERVATION_MS = 120_000;

export class Refusal extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

export function parseObservationTimeout(
  value: string | boolean | undefined,
  io: CliIo,
): number | undefined {
  const timeoutMs = value === undefined ? MAX_APP_OBSERVATION_MS : Number(value);
  if (value === true || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_APP_OBSERVATION_MS) {
    io.stderr(isJapaneseCli()
      ? "--timeout-ms には 1〜120000 の整数を指定してください。"
      : "--timeout-ms must be an integer between 1 and 120000");
    return undefined;
  }
  return timeoutMs;
}

export async function withinAppObservation<T>(
  ms: number,
  work: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<never>((_, reject) => { timer = setTimeout(() => {
    reject(new Refusal("observation_timeout")); controller.abort();
  }, ms); });
  try { return await Promise.race([work(controller.signal), deadline]); }
  finally { clearTimeout(timer); controller.abort(); }
}
