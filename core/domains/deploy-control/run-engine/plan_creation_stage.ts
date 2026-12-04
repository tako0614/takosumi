import { OpenTofuControllerError } from "../errors.ts";

const PLAN_CREATION_STAGE_TIMEOUT_MS = 25_000;

/** Bound one Plan creation stage after its operation has started. */
export async function planCreationStage<T>(
  stage: string,
  promise: Promise<T>,
  readReservedPlanRunId?: () => string | undefined,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      const reservedPlanRunId = readReservedPlanRunId?.();
      reject(
        new OpenTofuControllerError(
          "failed_precondition",
          `capsule_plan_creation_timeout: stage ${stage} did not return within ${PLAN_CREATION_STAGE_TIMEOUT_MS}ms`,
          {
            reason: "capsule_plan_creation_timeout",
            stage,
            timeoutMs: PLAN_CREATION_STAGE_TIMEOUT_MS,
            ...(reservedPlanRunId === undefined ? {} : { reservedPlanRunId }),
          },
        ),
      );
    }, PLAN_CREATION_STAGE_TIMEOUT_MS);
  });
  try {
    return await Promise.race([promise, timeoutPromise]);
  } finally {
    if (timeout) clearTimeout(timeout);
  }
}
