/**
 * Capsule projections and per-app reads after the `/capsules/:id` dispatcher
 * authorizes the caller (`view` for reads, `update` for a materialization retry).
 */
import type { ListStateVersionsResponse } from "@takosumi/internal/deploy-control-api";
import type { Capsule, CapsuleAdoptedSourceRevision, PublicCapsule } from "takosumi-contract/capsules";
import {
  CURRENT_OUTPUT_INCONSISTENT_REASON,
  type Output,
  type OutputResponse,
  type PublicOutput,
} from "takosumi-contract/outputs";
import type { ListBackupsResponse } from "takosumi-contract/backups";
import { clampPageLimit, type PageParams } from "takosumi-contract/pagination";
import {
  errorJson,
  json,
  methodNotAllowed,
  readJsonObject,
  stringValue,
} from "../http-helpers.ts";
import { parseLimit } from "./parse.ts";
import {
  controlPlaneUnavailable,
  parseControlPageParams,
  publicCapsule,
  publicStateVersion,
  type ControlDispatchContext,
} from "./shared.ts";

/**
 * Lists a Capsule's StateVersion ledger for the dashboard session. The caller
 * has already resolved the Capsule and Workspace-permission gated it; storage
 * coordinates and digests stay on the internal seam.
 */
export async function listCapsuleStateVersions(
  operations: {
    listStateVersions(capsuleId: string, params: PageParams): Promise<ListStateVersionsResponse>;
  },
  capsuleId: string,
  url: URL,
): Promise<Response> {
  const page = parseControlPageParams(url);
  if (!page.ok) return page.response;
  const { stateVersions, nextCursor } = await operations.listStateVersions(
    capsuleId,
    page.params,
  );
  return json({
    stateVersions: stateVersions.map(publicStateVersion),
    ...(nextCursor !== undefined ? { nextCursor } : {}),
  });
}

/**
 * Follows the already-authorized Capsule's internal current Output cursor.
 * A missing cursor is the normal pre-apply state. A dangling or mismatched
 * cursor is ledger corruption and fails closed instead of returning unrelated
 * Workspace data.
 */
export async function getCapsuleOutput(
  operations: { getOutput(id: string): Promise<Output | undefined> },
  capsule: Capsule,
): Promise<Response> {
  const outputId = capsule.currentOutputId;
  if (!outputId) {
    return json({ output: null } satisfies OutputResponse);
  }
  const output = await operations.getOutput(outputId);
  if (!isCurrentOutputForCapsule(output, capsule, outputId)) {
    return errorJson(
      "failed_precondition",
      "Capsule current Output is inconsistent.",
      409,
      undefined,
      {},
      { reason: CURRENT_OUTPUT_INCONSISTENT_REASON },
    );
  }
  return json({ output: publicOutput(output) } satisfies OutputResponse);
}

function isCurrentOutputForCapsule(
  output: Output | undefined,
  capsule: Capsule,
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

function publicOutput(output: Output): PublicOutput {
  const { rawArtifactRef: _rawArtifactRef, ...publicRecord } = output;
  return publicRecord;
}

export async function publicCapsuleWithAdoptedSourceRevision(
  operations: {
    getCapsuleAdoptedSourceRevision(capsuleId: string): Promise<CapsuleAdoptedSourceRevision | undefined>;
  },
  capsule: Capsule,
): Promise<PublicCapsule> {
  const projected = publicCapsule(capsule);
  if (capsule.status === "destroyed" || !capsule.currentStateVersionId) return projected;
  const adoptedSourceRevision =
    await operations.getCapsuleAdoptedSourceRevision(capsule.id);
  return adoptedSourceRevision
    ? { ...projected, adoptedSourceRevision }
    : projected;
}

/** `GET /api/v1/capsules/:id/backups`: backups taken of this app, newest first. */
export async function handleCapsuleBackupList(
  ctx: ControlDispatchContext,
  capsule: Capsule,
): Promise<Response> {
  const backups = ctx.operations.backups;
  if (typeof backups.listCapsuleBackups !== "function") return controlPlaneUnavailable();
  const page = parseControlPageParams(ctx.url);
  if (!page.ok) return page.response;
  const listed = await backups.listCapsuleBackups.call(backups, capsule.id, {
    ...page.params,
    limit: clampPageLimit(page.params.limit),
  });
  return json({
    backups: listed.backups.filter((backup) => backup.capsuleId === capsule.id),
    ...(listed.nextCursor !== undefined ? { nextCursor: listed.nextCursor } : {}),
  } satisfies ListBackupsResponse, 200, { "cache-control": "no-store" });
}

/**
 * `GET /api/v1/capsules/:id/interface-materialization-failures` and
 * `POST .../interface-materialization-failures/:intentId/retries`.
 */
export async function handleCapsuleInterfaceMaterializationFailures(
  ctx: ControlDispatchContext,
  capsule: Capsule,
  segments: readonly string[],
  method: string,
): Promise<Response | undefined> {
  const { operations } = ctx;
  if (segments.length === 3) {
    if (method !== "GET") return methodNotAllowed("GET");
    if (typeof operations.listCapsuleInterfaceMaterializationFailures !== "function") {
      return controlPlaneUnavailable();
    }
    const limit = parseLimit(ctx.url.searchParams.get("limit"));
    if (limit === "invalid" || (limit !== undefined && limit > 100)) {
      return errorJson("invalid_request", "limit must be an integer from 1 to 100", 400);
    }
    const failures = await operations.listCapsuleInterfaceMaterializationFailures(
      capsule.id,
      limit ? { limit } : {},
    );
    return json({
      failures: failures.filter((failure) => failure.capsuleId === capsule.id),
    }, 200, { "cache-control": "no-store" });
  }
  if (segments.length === 5 && segments[4] === "retries") {
    if (method !== "POST") return methodNotAllowed("POST");
    if (typeof operations.retryCapsuleInterfaceMaterializationFailure !== "function") {
      return controlPlaneUnavailable();
    }
    const intentId = decodeURIComponent(segments[3] ?? "");
    const body = await readJsonObject(ctx.request);
    const failureDigest = body ? stringValue(body.failureDigest) : undefined;
    const stateVersionId = body ? stringValue(body.stateVersionId) : undefined;
    const stateGeneration = body?.stateGeneration;
    if (
      !intentId ||
      !failureDigest ||
      !stateVersionId ||
      typeof stateGeneration !== "number" ||
      !Number.isSafeInteger(stateGeneration) ||
      stateGeneration < 1 ||
      Object.keys(body!).some(
        (key) => key !== "failureDigest" && key !== "stateVersionId" && key !== "stateGeneration",
      )
    ) {
      return errorJson(
        "invalid_request",
        "body must contain failureDigest, stateVersionId, and a positive stateGeneration",
        400,
      );
    }
    return json({
      retry: await operations.retryCapsuleInterfaceMaterializationFailure(
        capsule.id,
        intentId,
        { failureDigest, stateVersionId, stateGeneration },
      ),
    });
  }
  return undefined;
}
