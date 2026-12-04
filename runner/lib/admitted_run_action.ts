import type { OpenTofuRunAction, RunRequest } from "./types.ts";
import type { RuntimeSecretFileSystem } from "./runtime_secrets.ts";
import type { completeLocalMutation as commitLocalMutation } from "./run_completion.ts";
import { redactRunnerOutput } from "./redaction.ts";
import {
  MAX_PRIVATE_RUN_FILE_ROTATIONS,
  PRIVATE_RUN_FILE_REFRESH_SEQUENCE_HEADER,
} from "../../core/shared/private_run_file_refresh.ts";
import {
  beginRunCredentialRefreshSession,
  beginRunPrivateRunFileRefreshSession,
  clearRunRedactionValues,
  endRunCredentialRefreshSession,
  endRunPrivateRunFileRefreshSession,
  setRunRedactionValues,
} from "./credentials.ts";
import { runBackup } from "./backup.ts";
import { runRelease } from "./release.ts";
import { runPlan, runReviewedPlanApply } from "./plan_apply.ts";
import { runCompatibilityCheck } from "./compatibility.ts";
import { classifyOpenTofuFailure } from "./exec.ts";
import { PROVIDER_LOCK_RESTORE_DIGEST_HEADER } from "./transport.ts";

/** Execute an admitted action through its response and refresh teardown. */
export async function executeAdmittedRunnerAction(
  runId: string,
  action: OpenTofuRunAction,
  body: RunRequest,
  request: Request,
  requestRedactionValues: string[],
  dependencies: { readonly runtimeSecretFileSystem?: Partial<RuntimeSecretFileSystem> },
  completeLocalMutation: typeof commitLocalMutation | undefined,
): Promise<Response> {
  const mutationRedactionScope =
    action === "plan" || action === "apply" || action === "destroy";
  let credentialRefreshSessionHandle: object | undefined;
  let privateRunFileRefreshSessionHandle: object | undefined;
  try {
    if (mutationRedactionScope) {
      credentialRefreshSessionHandle = await beginRunCredentialRefreshSession(
        runId,
        action as "plan" | "apply" | "destroy",
        body.request,
        request.signal,
        requestRedactionValues,
      );
      privateRunFileRefreshSessionHandle = await beginRunPrivateRunFileRefreshSession(
        runId,
        action as "plan" | "apply" | "destroy",
        body.request,
        request.signal,
        requestRedactionValues,
        privateRunFileRefreshSequence(
          request.headers.get(PRIVATE_RUN_FILE_REFRESH_SEQUENCE_HEADER),
        ),
      );
      setRunRedactionValues(runId, requestRedactionValues);
    }
    const result =
      action === "compatibility_check" || action === "compatibility_check_mirror_only"
        ? await runCompatibilityCheck(
            runId, body.request, request.signal,
            action === "compatibility_check_mirror_only",
          )
        : action === "backup"
          ? await runBackup(runId, body.request, request.signal)
          : action === "release"
            ? await runRelease(
                runId,
                body.request,
                request.signal,
                dependencies.runtimeSecretFileSystem,
              )
            : action === "plan"
              ? await runPlan(runId, body.request, request.signal)
              : await runReviewedPlanApply(
                  runId,
                  action,
                  body.request,
                  request.signal,
                  request.headers.get(PROVIDER_LOCK_RESTORE_DIGEST_HEADER) ??
                    undefined,
                );
    if ((action === "apply" || action === "destroy") && completeLocalMutation) {
      const completion = await completeLocalMutation(
        runId,
        action,
        body.request,
        result,
        request.headers.get(PROVIDER_LOCK_RESTORE_DIGEST_HEADER) ?? undefined,
      );
      if (completion.outcome === "provider_failed") {
        return Response.json(
          {
            ...result,
            ...(completion.stateDigest
              ? { stateDigest: completion.stateDigest }
              : {}),
          },
          { status: 500 },
        );
      }
    }
    return Response.json(result, {
      status: result.exitCode === 0 ? 200 : 500,
    });
  } catch (error) {
    const errorText = error instanceof Error ? error.message : String(error);
    const errorCode = classifyOpenTofuFailure(errorText, "runtime");
    return Response.json(
      {
        runId,
        action: action === "compatibility_check_mirror_only"
          ? "compatibility_check" : action,
        status: "failed",
        exitCode: 1,
        ...(errorCode ? { errorCode } : {}),
        stderr: redactRunnerOutput(errorText, requestRedactionValues),
      },
      { status: 500 },
    );
  } finally {
    if (mutationRedactionScope) {
      await endRunCredentialRefreshSession(
        runId,
        credentialRefreshSessionHandle,
      );
      await endRunPrivateRunFileRefreshSession(
        runId,
        privateRunFileRefreshSessionHandle,
      );
      clearRunRedactionValues(runId, requestRedactionValues);
    }
  }
}

function privateRunFileRefreshSequence(header: string | null): number {
  if (header === null) return 0;
  if (!/^(0|[1-9][0-9]*)$/u.test(header)) {
    throw new Error("private Run file refresh sequence header is malformed");
  }
  const sequence = Number(header);
  if (!Number.isSafeInteger(sequence) || sequence > MAX_PRIVATE_RUN_FILE_ROTATIONS) {
    throw new Error("private Run file refresh sequence header is malformed");
  }
  return sequence;
}
