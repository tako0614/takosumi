import type { TakosumiOperations } from "../../core/bootstrap.ts";
import type { RunDispatchControl } from "../../core/domains/deploy-control/mod.ts";
import type { CloudflareContainerOpenTofuRunner } from "./container_runner.ts";

type Operations = Pick<TakosumiOperations, "dispatchQueuedRun">;
type ApplyReceiptReader = Pick<CloudflareContainerOpenTofuRunner, "committedApplyReceiptProbe">;

export type RunOwnerDispatch = (
  dispatch: Parameters<Operations["dispatchQueuedRun"]>[0],
  control?: RunDispatchControl,
) => Promise<void>;

/** Binds the receipt reader owned by the same private RunOwner service. */
export function bindRunOwnerDispatch(
  service: { readonly operations: Operations },
  runner: ApplyReceiptReader,
): RunOwnerDispatch {
  return (dispatch, control = {}) => {
    const operations = service.operations;
    return operations.dispatchQueuedRun(dispatch, {
      ...control,
      ...(dispatch.action === "apply"
        ? applyReceiptControl(runner, dispatch.runId)
        : {}),
    });
  };
}

function applyReceiptControl(
  runner: ApplyReceiptReader,
  runId: string,
): Pick<RunDispatchControl, "committedApplyReceiptProbe"> {
  return { committedApplyReceiptProbe: runner.committedApplyReceiptProbe(runId) };
}
