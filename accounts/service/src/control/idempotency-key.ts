import { errorJson } from "../http-helpers.ts";

const MAX_PLAN_IDEMPOTENCY_KEY_BYTES = 256;

export function parsePlanIdempotencyKey(raw: string | null): string | undefined {
  if (!raw || raw.trim() !== raw || /[\u0000-\u001f\u007f]/u.test(raw)) {
    return undefined;
  }
  return new TextEncoder().encode(raw).byteLength <= MAX_PLAN_IDEMPOTENCY_KEY_BYTES
    ? raw
    : undefined;
}

export function planIdempotencyKeyRequiredResponse(request: Request): Response {
  return errorJson(
    "idempotency_key_required",
    `Idempotency-Key is required and must be at most ${MAX_PLAN_IDEMPOTENCY_KEY_BYTES} bytes.`,
    400,
    request,
  );
}
