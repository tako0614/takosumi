import type {
  DispatchGeneratedRoot,
  DispatchPriorState,
  DispatchRuntimeInputs,
  DispatchStateAdoption,
  InstallConfig,
  PlanRun,
} from "@takosumi/internal/deploy-control-api";
import type { JsonValue } from "takosumi-contract";
import { stableJsonDigest, stableStringify } from "../../../shared/runtime/digest.ts";
import { OpenTofuControllerError } from "../errors.ts";
import type { RunModuleDispatch } from "../runner_contract.ts";
import {
  planRunExecutionInputsDigestMaterial,
  type OpenTofuControlStore,
  type PlanRunInputs,
} from "../store.ts";
import { normalizeVariables } from "../validation.ts";

type PreparedPlanInputReader = Pick<
  OpenTofuControlStore,
  "getPlanRunInputs" | "hasRetiredDependenciesForConsumer" | "getInstallConfig"
>;

/** Refuses historical pins and retained dependency rows before execution. */
export async function assertPlanHasNoRetiredDependencies(
  store: Pick<OpenTofuControlStore, "hasRetiredDependenciesForConsumer">,
  planRun: PlanRun,
): Promise<void> {
  const capsuleId = planRun.capsuleId ?? planRun.capsuleContext?.capsuleId;
  if (
    planRun.dependencySnapshotId === undefined &&
    (!capsuleId || !(await store.hasRetiredDependenciesForConsumer(capsuleId)))
  ) return;
  throw new OpenTofuControllerError(
    "dependency_retired",
    `dependency_retired: plan run ${planRun.id} has retired dependency inputs; create a new plan`,
    { reason: "dependency_retired" },
  );
}

/**
 * Loads and authenticates the exact plaintext preparation bundle committed
 * atomically with a PlanRun. Historical/torn rows deliberately fail closed:
 * neither restart repair nor Apply may synthesize `{}` or a different root.
 */
export async function requirePreparedPlanRunInputs(
  store: PreparedPlanInputReader,
  planRun: PlanRun,
): Promise<PlanRunInputs> {
  await assertPlanHasNoRetiredDependencies(store, planRun);
  const executionInputsDigest = planRun.executionInputsDigest?.trim();
  if (!executionInputsDigest) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `plan_run_inputs_unprepared: plan run ${planRun.id} has no exact preparation digest`,
      { reason: "plan_run_inputs_unprepared" },
    );
  }
  const inputs = await store.getPlanRunInputs(planRun.id);
  if (!inputs) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `plan_run_inputs_missing: plan run ${planRun.id} has no exact prepared inputs`,
      { reason: "plan_run_inputs_missing" },
    );
  }
  if (
    inputs.planRunId !== planRun.id ||
    !Object.prototype.hasOwnProperty.call(inputs, "variables")
  ) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `plan_run_inputs_corrupt: plan run ${planRun.id} inputs do not match their owner`,
      { reason: "plan_run_inputs_corrupt" },
    );
  }
  let variables: Readonly<Record<string, JsonValue>>;
  try {
    variables = normalizeVariables(inputs.variables);
  } catch {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `plan_run_inputs_corrupt: plan run ${planRun.id} variables are not valid JSON input`,
      { reason: "plan_run_inputs_corrupt" },
    );
  }
  const normalizedInputs: PlanRunInputs = { ...inputs, variables };
  if ((await stableJsonDigest(variables)) !== planRun.variablesDigest) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `plan_run_inputs_corrupt: plan run ${planRun.id} variables changed after preparation`,
      { reason: "plan_run_inputs_corrupt" },
    );
  }
  const actualDigest = await stableJsonDigest(
    planRunExecutionInputsDigestMaterial(normalizedInputs),
  );
  if (actualDigest !== executionInputsDigest) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `plan_run_inputs_corrupt: plan run ${planRun.id} exact preparation digest changed`,
      { reason: "plan_run_inputs_corrupt" },
    );
  }
  if (stableStringify(planRun.rollbackInstallConfig ?? null) !==
    stableStringify(inputs.rollbackInstallConfig ?? null) ||
    (planRun.rollbackInstallConfig && !await verifiedRollbackInstallConfig(store, planRun))) {
    throw new OpenTofuControllerError(
      "failed_precondition",
      "The earlier version's verified input mapping is no longer available.",
      { reason: "rollback_applied_variables_unproven" },
    );
  }
  return normalizedInputs;
}

export async function verifiedRollbackInstallConfig(
  store: Pick<OpenTofuControlStore, "getInstallConfig">,
  plan: PlanRun,
): Promise<InstallConfig | undefined> {
  const reference = plan.rollbackInstallConfig;
  if (!reference || plan.origin?.kind !== "rollback") return undefined;
  // Workspace-owned settings are insert-only. Shared templates can be
  // patched after detachment and cannot serve as durable rollback evidence.
  const config = await store.getInstallConfig(reference.id);
  return config?.id === reference.id && config.workspaceId === plan.workspaceId &&
    await stableJsonDigest(config) === reference.digest ? config : undefined;
}

/**
 * Reads module dispatch fields off the persisted plan-run-inputs sidecar.
 * Defensive copies are not needed because the store hands back its own records
 * and the runner job only reads.
 */
export function moduleDispatchFromInputs(
  inputs:
    | {
        readonly generatedRoot?: DispatchGeneratedRoot;
        readonly operatorModule?: RunModuleDispatch["operatorModule"];
        readonly workspaceOutputAllowlist?: InstallConfig["outputAllowlist"];
        readonly outputAllowlist?: InstallConfig["outputAllowlist"];
        readonly sourceBuild?: InstallConfig["sourceBuild"];
        readonly lifecycleActions?: InstallConfig["lifecycleActions"];
        readonly stateAdoption?: DispatchStateAdoption;
        readonly priorState?: DispatchPriorState;
        readonly runtimeInputs?: readonly DispatchRuntimeInputs[];
        readonly privateRunFileSlots?: InstallConfig["privateRunFiles"];
      }
    | undefined,
): RunModuleDispatch {
  if (!inputs) return {};
  return {
    ...(inputs.generatedRoot ? { generatedRoot: inputs.generatedRoot } : {}),
    ...(inputs.operatorModule
      ? {
          operatorModule: inputs.operatorModule,
          legacySourcelessDestroyRecovery: true as const,
        }
      : {}),
    ...(inputs.workspaceOutputAllowlist
      ? { workspaceOutputAllowlist: inputs.workspaceOutputAllowlist }
      : {}),
    ...(inputs.outputAllowlist
      ? { outputAllowlist: inputs.outputAllowlist }
      : {}),
    ...(inputs.sourceBuild ? { sourceBuild: inputs.sourceBuild } : {}),
    ...(inputs.lifecycleActions
      ? { lifecycleActions: inputs.lifecycleActions }
      : {}),
    ...(inputs.stateAdoption ? { stateAdoption: inputs.stateAdoption } : {}),
    ...(inputs.priorState ? { priorState: inputs.priorState } : {}),
    ...(inputs.runtimeInputs && inputs.runtimeInputs.length > 0
      ? { runtimeInputs: inputs.runtimeInputs }
      : {}),
    ...(inputs.privateRunFileSlots && inputs.privateRunFileSlots.length > 0
      ? { privateRunFileSlots: inputs.privateRunFileSlots }
      : {}),
  };
}
