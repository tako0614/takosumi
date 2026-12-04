import type { Capsule } from "./capsules.ts";
import type { Output, PublicOutput } from "./outputs.ts";

/** Projects an Output only if it matches the Capsule's current Output cursor. */
export function projectCurrentCapsuleOutput(
  output: Output | undefined,
  capsule: Pick<Capsule, "id" | "workspaceId" | "currentStateGeneration">,
  outputId: string,
): PublicOutput | undefined {
  if (!isCurrentOutputForCapsule(output, capsule, outputId)) return undefined;
  const { rawArtifactRef: _rawArtifactRef, ...publicRecord } = output;
  return publicRecord;
}

function isCurrentOutputForCapsule(
  output: Output | undefined,
  capsule: Pick<Capsule, "id" | "workspaceId" | "currentStateGeneration">,
  outputId: string,
): output is Output {
  return Boolean(
    output &&
    output.id === outputId &&
    output.workspaceId === capsule.workspaceId &&
    output.capsuleId === capsule.id &&
    output.stateGeneration === capsule.currentStateGeneration,
  );
}
