import { handleCapsuleReAdoptionInputContext } from "./install-config-re-adoption-context.ts";
/**
 * Session-authed Capsule (`/api/v1/capsules`)
 * control routes: read/patch/destroy-plan, plan / destroy-plan / drift-check,
 * backups, and state-versions (deployments) list,
 * provider-connection bindings. Extracted from `control-routes.ts` (P3 split).
 */
import type {
  ApplyExpectedGuard,
  ApplyRunResponse,
  ConnectionOAuthStartResponse,
  ConnectionResponse,
  ConnectionScopeHints,
  CreateApplyRunRequest,
  CreateConnectionFile,
  CreateConnectionRequest,
  DeployControlErrorCode,
  ListConnectionsResponse,
  ListRunnerProfilesResponse,
  OpenTofuModuleSource,
  PlanRunResponse,
  PublicPlanRun,
  TestConnectionResponse,
} from "@takosumi/internal/deploy-control-api";
import type {
  Source,
  CreateSourceRequest,
  CreateSourceResponse,
  ListSourceSnapshotsResponse,
  ListSourcesResponse,
  PatchSourceRequest,
  SourceResponse,
  SourceSnapshot,
} from "takosumi-contract/sources";
import type {
  CapsuleCompatibilityReportResponse,
  CreateSourceCompatibilityCheckRequest,
  PublicCapsuleCompatibilityReportResponse,
} from "takosumi-contract/capsules";
import type { ListCredentialRecipesResponse } from "takosumi-contract/credential-recipes";
import type { Workspace, WorkspaceType } from "takosumi-contract/workspaces";
import type {
  InstallConfig,
  Capsule,
  OutputAllowlistEntry,
  PolicyConfig,
  PublicInstallConfig,
  PublicCapsule,
} from "takosumi-contract/install-configs";
import type { ActivityEvent } from "takosumi-contract/activity";
import type { Page, PageParams } from "takosumi-contract/pagination";
import { parseDestroyProviderConnectionReplacements } from "takosumi-contract/connections";
import type {
  ProviderBinding,
  ProviderBindings,
  ProviderBindingSet,
  ProviderConnection,
} from "takosumi-contract/connections";
import type {
  ProviderResolution,
  PublicProviderResolution,
} from "takosumi-contract/provider-resolution";
import {
  CURRENT_OUTPUT_INCONSISTENT_REASON,
  type Output,
  type OutputResponse,
  type PublicOutput,
} from "takosumi-contract/outputs";
import type {
  BackupRecord,
  CreateBackupResponse,
  CreateRestoreRequest,
  ListBackupsResponse,
} from "takosumi-contract/backups";
import type {
  ListRunsResponse,
  Run,
  RunCostInfo,
  RunEventsResponse,
  RunLogsResponse,
  PublicRun,
} from "takosumi-contract/runs";
import type { JsonValue } from "takosumi-contract";
import type { AccountsStore } from "../store.ts";
import type {
  ControlPlaneOperations,
  RunGroupWithRunsLike,
  ControlWorkspaceRole,
  ControlMembershipStatus,
  PublicWorkspaceMember,
  MembershipActor,
} from "../control-operations.ts";
import {
  errorJson,
  json,
  methodNotAllowed,
  readJsonObject,
  readOptionalJsonObject,
  stringValue,
} from "../http-helpers.ts";
import {
  type ControlDispatchContext,
  type ControlSession,
  canAccessWorkspace,
  controlPlaneUnavailable,
  controllerErrorResponse,
  isRecord,
  jsonStatus,
  parseControlPageParams,
  publicApplyActionResponse,
  publicCompatibilityReportResponse,
  publicStateVersion,
  publicCapsule,
  publicPlanActionResponse,
  publicRun,
} from "./shared.ts";
import {
  booleanValue,
  connectionCredentialFiles,
  connectionScopeHints,
  isJsonValue,
  isPlainJsonObject,
  jsonRecordValue,
  modulePathValue,
  outputAllowlistValue,
  parseProviderBinding,
  parseLimit,
  workspaceTypeValue,
  stringRecord,
  stringRecordValue,
} from "./parse.ts";
import {
  DEFAULT_CAPSULE_INSTALL_CONFIG_ID,
  defaultCapsuleOutputAllowlist,
} from "../../../../core/domains/capsules/default_install_config.ts";
import { OpenTofuControllerError } from "../../../../core/domains/deploy-control/errors.ts";
import { capsuleDeleteIsImmediate } from "../../../../core/domains/capsules/delete_request.ts";
import { stableJsonDigest } from "../../../../core/adapters/source/digest.ts";
import { decodeCursor, pageSorted } from "takosumi-contract/pagination";
import { base64UrlEncodeBytes } from "../encoding.ts";
import { handleCapsuleRevisionPlans } from "./revision-plans.ts";
import { handleCapsuleInstallConfigReAdoption } from "./install-config-re-adoptions.ts";
import { handleCapsuleConfigurationPlans, readCapsuleConfigurationPlanContext } from "./configuration-plans.ts";
import { handleCapsuleInterfaceLinks } from "./interface-links.ts";
import { handleCapsuleApp, handleCapsuleRuns } from "./capsule-app.ts";
import { handleCapsuleActivity } from "./app-activity.ts";
import {
  handleCapsuleBackupList,
  handleCapsuleInterfaceMaterializationFailures,
} from "./capsule-reads.ts";
import { requireAppAccess, requireOwnerForDelegateCodeChange } from "./app-authorization.ts";
import type { AppAction } from "takosumi-contract/app-access";
import {
  WorkspaceManagementAdmissionConflictError,
  type WorkspaceManagementAuthority,
} from "../../../../core/domains/deploy-control/store.ts";

export async function handleCapsules(
  ctx: ControlDispatchContext,
  segments: readonly string[],
  method: string,
): Promise<Response | undefined> {
  const { request, url, operations, store } = ctx;
  // /api/v1/capsules/:id ; .../plan ; .../destroy-plan.
  if (segments[0] === "capsules" && segments.length >= 2) {
    const capsuleId = decodeURIComponent(segments[1] ?? "");
    const capsule = await operations.capsules.getCapsule(capsuleId);
    if (segments[2] === "interface-links") return handleCapsuleInterfaceLinks(ctx, capsule, segments, method);
    // Once the Capsule identifies its Workspace, retain the original epoch
    // across authorization. A stop/resume must not authorize an older request.
    const lifecycleMutation = (method === "PATCH" && segments.length === 2) ||
      (capsule.status !== "destroyed" && (
        (method === "DELETE" && segments.length === 2) ||
        (method === "POST" && segments.length === 3 && (
          segments[2] === "abandon" ||
          segments[2] === "uninstall" ||
          segments[2] === "cancel-uninstall" ||
          segments[2] === "cancel-uninstall-reservation"
        ))
      ));
    const capturedManagement = lifecycleMutation ||
        (method === "POST" && segments.length === 3 && segments[2] === "backups")
      ? await (async () => {
        try {
          return {
            ok: true as const,
            authority: await operations.workspaces.captureManagementAuthority(capsule.workspaceId),
          };
        } catch (error) {
          return { ok: false as const, error };
        }
      })()
      : undefined;
    const auth = await requireAppAccess({
      operations,
      store,
      session: ctx.session,
      workspaceId: capsule.workspaceId,
      capsuleId: capsule.id,
      capsule,
      action: await capsuleRouteAppAction(request, segments, method),
      ...(ctx.assertActive ? { assertActive: ctx.assertActive } : {}),
      ...(ctx.diagnostics ? { diagnostics: ctx.diagnostics } : {}),
    });
    // A refused caller must not append Activity to another Workspace by
    // repeatedly guessing a Capsule ID.
    if (!auth.ok) return auth.response;
    const directUninstallRequester = (ctx.session.credential === "session" && ctx.session.uninstallRequester?.grant === undefined) ||
      (ctx.session.credential === "personal-access-token" && ctx.session.uninstallRequester?.grant?.kind === "personal-access-token");
    const actor = ctx.session.subject;
    const retryOwnershipEpoch = capsule.status === "error" && directUninstallRequester &&
      ctx.session.uninstallRequester?.subject === actor && auth.authority === "app" &&
      auth.access.role === "owner" && auth.access.ownerAccountId === actor
      ? auth.access.ownershipEpoch
      : undefined;
    if (segments.length === 3 && ((method === "POST" &&
      (segments[2] === "revision-plans" || segments[2] === "install-config-re-adoptions")) ||
      (method === "GET" && segments[2] === "install-config-re-adoption-context"))) {
      const codeChange = await requireOwnerForDelegateCodeChange({
        operations, store, session: ctx.session, workspaceId: capsule.workspaceId, capsuleIds: [capsule.id],
      });
      if (!codeChange.ok) return codeChange.response;
    }
    const requireCapturedManagement = (): WorkspaceManagementAuthority => {
      if (!capturedManagement) throw new Error("Capsule management authority was not captured");
      if (!capturedManagement.ok) throw capturedManagement.error;
      return capturedManagement.authority;
    };
    if (segments.length === 2) {
      if (method === "GET") {
        const projected = await publicCapsuleWithAdoptedSourceRevision(operations, capsule);
        const { installConfigReAdoption, displayName } = await readCapsuleConfigurationPlanContext(ctx, capsule);
        return json({
          capsule: displayName ? { ...projected, displayName } : projected,
          installConfigReAdoption,
        });
      }
      if (method === "PATCH") {
        return await patchCapsule(request, operations, capsuleId, requireCapturedManagement);
      }
      if (method === "DELETE") {
        if (
          capsuleDeleteIsImmediate(url) ||
          capsule.status === "destroyed" ||
          !capsuleHasAppliedState(capsule)
        ) {
          const key = request.headers.get("idempotency-key");
          const ownerEpoch = key !== null && directUninstallRequester &&
            ctx.session.uninstallRequester?.subject === actor && auth.authority === "app" &&
            auth.access.role === "owner" && auth.access.ownerAccountId === actor
            ? auth.access.ownershipEpoch
            : retryOwnershipEpoch;
          return await deleteCapsule(
            operations,
            capsule,
            capsuleId,
            { actor, ...(ownerEpoch !== undefined ? { actorOwnershipEpoch: ownerEpoch } : {}) },
            lifecycleMutation ? requireCapturedManagement() : undefined,
            key,
          );
        }
        // Applied DELETE shares the exact uninstall admission below, including
        // its requester binding, revision CAS and captured management fence.
      }
      if (method !== "DELETE") return methodNotAllowed("GET, PATCH, DELETE");
    }
    const leaf = segments.length === 2 && method === "DELETE"
      ? "uninstall"
      : segments[2];
    if (leaf === "abandon" && segments.length === 3) {
      if (method !== "POST") return methodNotAllowed("POST");
      if (capsule.status === "destroyed") {
        if (!capsuleHasAppliedState(capsule)) {
          await operations.capsules.abandonUnappliedCapsule(
            capsule.id,
            "restart requested before first successful apply",
          );
        }
        return json({ capsule: publicCapsule(capsule), alreadyDeleted: true });
      }
      // This action is deliberately abandonment-only. The domain operation
      // rechecks durable state under its admission boundary and rejects an
      // applied Capsule; unlike generic DELETE it can never create a destroy
      // Plan if state changes while the user confirms the restart.
      return await abandonUnappliedCapsule({
        operations,
        capsule,
        reason: "restart requested before first successful apply",
        expectedWorkspaceManagementAuthority: requireCapturedManagement(),
      });
    }
    if (leaf === "uninstall" && (segments.length === 3 || method === "DELETE")) {
      if (segments.length === 3 && method !== "POST") return methodNotAllowed("POST");
      if (!ctx.session.uninstallRequester) {
        return errorJson(
          "forbidden",
          "Uninstall requires an authenticated Accounts requester.",
          403,
          undefined,
          {},
          { reason: "capsule_uninstall_requester_unavailable" },
        );
      }
      if (!(ctx.session.credential === "session" &&
          ctx.session.uninstallRequester?.grant === undefined) &&
        !(ctx.session.credential === "personal-access-token" &&
          ctx.session.uninstallRequester?.grant?.kind === "personal-access-token")) {
        return errorJson("forbidden", "Uninstall requires an account session or personal access token.", 403, request);
      }
      if (capsule.status === "destroyed") {
        return json({ capsule: publicCapsule(capsule), alreadyDeleted: true });
      }
      const schedule = operations.capsules.scheduleCapsuleUninstall;
      if (typeof schedule !== "function") {
        return capsuleUninstallUnavailable();
      }
      const updated = await schedule.call(operations.capsules, capsule.id, {
        actor: ctx.session.subject,
        requester: {
          subject: ctx.session.uninstallRequester.subject,
          ...(ctx.session.uninstallRequester.grant
            ? { grant: ctx.session.uninstallRequester.grant }
            : {}),
          managementAuthority: auth.authority === "app"
            ? ctx.session.requireCurrentMembership ? "app-and-workspace" : "app"
            : "workspace",
          ...(auth.authority === "app" ? { appOwnershipEpoch: auth.access.ownershipEpoch } : {}),
        },
        expectedWorkspaceManagementAuthority: requireCapturedManagement(),
      });
      return jsonStatus(
        {
          capsule: publicCapsule(updated),
          ...(typeof operations.capsules.uninstallGraceDays === "number"
            ? { graceDays: operations.capsules.uninstallGraceDays }
            : {}),
        },
        202,
      );
    }
    if ((leaf === "cancel-uninstall" || leaf === "cancel-uninstall-reservation") && segments.length === 3) {
      if (method !== "POST") return methodNotAllowed("POST");
      const cancel = operations.capsules.cancelCapsuleUninstall;
      if (typeof cancel !== "function") {
        return capsuleUninstallUnavailable();
      }
      if (capsule.status === "destroyed") {
        return errorJson(
          "failed_precondition",
          "The Capsule was already deleted.",
          409,
          undefined,
          {},
          { reason: "capsule_not_uninstalled" },
        );
      }
      let expectedUninstallId: string | undefined;
      // Use a separate route so an older server cannot silently drop the
      // reservation condition and act on whatever is now scheduled.
      if (leaf === "cancel-uninstall-reservation") {
        const body = await readJsonObject(request);
        expectedUninstallId = stringValue(body?.expectedUninstallId);
        if (!expectedUninstallId?.trim()) {
          return errorJson("invalid_request", "expectedUninstallId must be a non-empty string.", 400);
        }
      }
      const updated = await cancel.call(operations.capsules, capsule.id, {
        actor: ctx.session.subject,
        ...(expectedUninstallId === undefined ? {} : { expectedUninstallId }),
        expectedWorkspaceManagementAuthority: requireCapturedManagement(),
      });
      return json({ capsule: publicCapsule(updated) });
    }
    if (leaf === "retry-initial-plan" && segments.length === 3) {
      if (method !== "POST") return methodNotAllowed("POST");
      const key = request.headers.get("idempotency-key");
      if (key === null || !validCapsuleIdempotencyKey(key)) {
        return errorJson("invalid_argument", "Idempotency-Key must be 1-256 bytes without control characters.", 400);
      }
      const body = await readJsonObject(request);
      const compatibilityReportId = stringValue(body?.compatibilityReportId);
      if (!compatibilityReportId?.trim()) {
        return errorJson("invalid_request", "compatibilityReportId is required.", 400);
      }
      if (!operations.createInitialCapsuleRetryPlan) {
        return errorJson("not_implemented", "Initial install retry is unavailable in this control service.", 501);
      }
      const response = await operations.createInitialCapsuleRetryPlan(capsuleId, {
        actor, compatibilityReportId, idempotencyKey: key,
      });
      return jsonStatus(await publicPlanActionResponse(operations, response), 201);
    }
    if (leaf === "plan" && segments.length === 3) {
      if (method !== "POST") return methodNotAllowed("POST");
      const body = await readJsonObject(request.clone()).catch(() => null);
      if (body?.requireInitialState !== undefined && body.requireInitialState !== true) {
        return errorJson("invalid_request", "requireInitialState must be true when supplied.", 400);
      }
      const compatibilityReportId =
        typeof body?.compatibilityReportId === "string" &&
        body.compatibilityReportId.trim()
          ? body.compatibilityReportId.trim()
          : undefined;
      const runnerProfileId =
        typeof body?.runnerId === "string" && body.runnerId.trim()
          ? body.runnerId.trim()
          : typeof body?.runnerProfileId === "string" &&
              body.runnerProfileId.trim()
            ? body.runnerProfileId.trim()
            : undefined;
      const response = await operations.createCapsulePlan(
        capsuleId,
        {
          actor: ctx.session.subject,
          ...(compatibilityReportId ? { compatibilityReportId } : {}),
          ...(body?.requireInitialState === true ? { requireInitialState: true } : {}),
          ...(runnerProfileId ? { runnerProfileId } : {}),
        },
      );
      return jsonStatus(
        await publicPlanActionResponse(operations, response),
        201,
      );
    }
    if (leaf === "configuration-plans" && segments.length === 3) {
      return await handleCapsuleConfigurationPlans(ctx, capsule, method);
    }
    if (leaf === "revision-plans" && segments.length === 3) {
      return await handleCapsuleRevisionPlans(ctx, capsule, method);
    }
    if (leaf === "install-config-re-adoptions" && segments.length === 3) {
      return await handleCapsuleInstallConfigReAdoption(ctx, capsule, method);
    }
    if (leaf === "install-config-re-adoption-context" && segments.length === 3) {
      return await handleCapsuleReAdoptionInputContext(ctx, capsule, method);
    }
    if (leaf === "destroy-plan" && segments.length === 3) {
      if (method !== "POST") return methodNotAllowed("POST");
      let body: Awaited<ReturnType<typeof readJsonObject>> | null;
      try { body = request.body === null ? null : await readJsonObject(request.clone()); }
      catch { return errorJson("invalid_argument", "Destroy Plan body must be a JSON object.", 400); }
      let destroyProviderConnectionReplacements: ReturnType<typeof parseDestroyProviderConnectionReplacements> | undefined;
      if (body && Object.hasOwn(body, "destroyProviderConnectionReplacements")) {
        try {
          destroyProviderConnectionReplacements = parseDestroyProviderConnectionReplacements(
            body.destroyProviderConnectionReplacements,
            { allowOriginalConnection: retryOwnershipEpoch !== undefined },
          );
        }
        catch { return errorJson("invalid_argument", "Invalid destroy Provider Connection replacement selection.", 400); }
      }
      const runnerProfileId =
        typeof body?.runnerId === "string" && body.runnerId.trim()
          ? body.runnerId.trim()
          : typeof body?.runnerProfileId === "string" &&
              body.runnerProfileId.trim()
            ? body.runnerProfileId.trim()
            : undefined;
      if (destroyProviderConnectionReplacements && (!ctx.session.uninstallRequester || !directUninstallRequester)) {
        return errorJson("forbidden", "Connection recovery requires an account session or personal access token.", 403, request);
      }
      const restoresOriginal = destroyProviderConnectionReplacements?.some(
        ({ connectionId, replacementConnectionId }) => connectionId === replacementConnectionId,
      );
      const response = await operations.createCapsuleDestroyPlan(
        capsuleId,
        {
          ...(destroyProviderConnectionReplacements ? { destroyProviderConnectionReplacements } : {}),
          ...(runnerProfileId ? { runnerProfileId } : {}),
          actor,
          ...(retryOwnershipEpoch !== undefined && (destroyProviderConnectionReplacements === undefined || restoresOriginal)
            ? { actorOwnershipEpoch: retryOwnershipEpoch }
            : {}),
        },
      );
      return jsonStatus(
        await publicPlanActionResponse(operations, response),
        201,
      );
    }
    if (leaf === "drift-check" && segments.length === 3) {
      if (method !== "POST") return methodNotAllowed("POST");
      const response = await operations.createCapsuleDriftCheck(capsuleId, { actor: ctx.session.subject });
      return jsonStatus(
        await publicPlanActionResponse(operations, response),
        201,
      );
    }
    if (leaf === "backups" && segments.length === 3) {
      if (method === "GET") return await handleCapsuleBackupList(ctx, capsule);
      if (method !== "POST") return methodNotAllowed("GET, POST");
      // Scoped to this app: an unscoped export would carry every app of the
      // Workspace, and anyone who can view this app can list its backups.
      const backup = await operations.backups.createBackup({
        workspaceId: capsule.workspaceId,
        capsuleId: capsule.id,
        environment: capsule.environment,
        scope: "capsule",
        expectedWorkspaceManagementAuthority: requireCapturedManagement(),
      });
      return jsonStatus({ backup } satisfies CreateBackupResponse, 201);
    }
    if (leaf === "app" && segments.length === 3) {
      const owner = directUninstallRequester && ctx.session.uninstallRequester?.subject === actor &&
        auth.authority === "app" && auth.access.role === "owner" && auth.access.ownerAccountId === actor
        ? auth.access : undefined;
      return await handleCapsuleApp(ctx, capsule, method, owner);
    }
    if (leaf === "activity" && segments.length === 3) {
      return await handleCapsuleActivity(ctx, capsule, method);
    }
    if (leaf === "interface-materialization-failures") {
      const response = await handleCapsuleInterfaceMaterializationFailures(ctx, capsule, segments, method);
      if (response) return response;
    }
    if (leaf === "runs" && segments.length === 3) {
      return await handleCapsuleRuns(ctx, capsule, method);
    }
    if (leaf === "usage-summary" && segments.length === 3) {
      if (method !== "GET") return methodNotAllowed("GET");
      return json({
        summary: await operations.getCapsuleUsageSummary(capsuleId),
      });
    }
    if (leaf === "state-versions" && segments.length === 3) {
      if (method !== "GET") return methodNotAllowed("GET");
      return await listCapsuleStateVersions(operations, capsuleId, url);
    }
    if (leaf === "outputs" && segments.length === 3) {
      if (method !== "GET") return methodNotAllowed("GET");
      return await getCapsuleOutput(operations, capsule);
    }
    if (leaf === "current-resource-inventory" && segments.length === 3) {
      if (method !== "GET") return methodNotAllowed("GET");
      return json(await operations.getCurrentResourceInventory(capsuleId));
    }
    if (leaf === "provider-bindings" && segments.length === 3) {
      if (method === "GET") {
        return await getCapsuleProviderBindingSet(operations, capsule);
      }
      return methodNotAllowed("GET");
    }
  }
  return undefined;
}

/**
 * AppAction for `/capsules/:id[/leaf]`. Reads are `view`; anything that
 * destroys or abandons the app is `uninstall` (owner only); a configuration
 * plan that selects connections is `choose_connection`. Unknown writes map to
 * `change_settings` and then 404 in the handler.
 */
async function capsuleRouteAppAction(
  request: Request,
  segments: readonly string[],
  method: string,
): Promise<AppAction> {
  const leaf = segments.length === 2 ? undefined : segments[2];
  if (leaf === "install-config-re-adoption-context" && segments.length === 3) return "change_settings";
  if (method === "GET" || method === "HEAD") return "view";
  if (leaf === "configuration-plans" && segments.length === 3) {
    // A configuration plan that selects provider connections is the
    // connection choice; the handler re-reads and validates the body.
    const body = await readJsonObject(request.clone()).catch(() => null);
    return (body && Object.hasOwn(body, "resume")) ||
      (Array.isArray(body?.providerBindings) && body.providerBindings.length > 0)
      ? "choose_connection"
      : "change_settings";
  }
  if (leaf === undefined) return method === "DELETE" ? "uninstall" : "change_settings";
  switch (leaf) {
    case "abandon":
    case "uninstall":
    case "cancel-uninstall":
    case "cancel-uninstall-reservation":
    case "destroy-plan":
      return "uninstall";
    case "plan":
    case "retry-initial-plan":
    case "revision-plans":
    case "drift-check":
    case "interface-materialization-failures":
      return "update";
    case "install-config-re-adoptions":
    case "backups":
      return "change_settings";
    default:
      return "change_settings";
  }
}

const API_PATCHABLE_CAPSULE_STATUSES: ReadonlySet<Capsule["status"]> = new Set([
  "active",
  "stale",
  "error",
]);

/**
 * Lists a Capsule's StateVersion ledger for the dashboard session. The caller
 * has already resolved the Capsule and Workspace-permission gated it; storage
 * coordinates and digests stay on the internal seam.
 */
async function listCapsuleStateVersions(
  operations: ControlPlaneOperations,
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
async function getCapsuleOutput(
  operations: ControlPlaneOperations,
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

async function getCapsule(
  operations: ControlPlaneOperations,
  capsuleId: string,
): Promise<Response> {
  const capsule = await operations.capsules.getCapsule(capsuleId);
  return json({
    capsule: await publicCapsuleWithAdoptedSourceRevision(
      operations,
      capsule,
    ),
  });
}

async function publicCapsuleWithAdoptedSourceRevision(
  operations: ControlPlaneOperations,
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

async function patchCapsule(
  request: Request,
  operations: ControlPlaneOperations,
  capsuleId: string,
  requireCapturedManagement: () => WorkspaceManagementAuthority,
): Promise<Response> {
  const body = await readJsonObject(request);
  if (!body) return errorJson("invalid_request", "invalid request", 400);
  const status = stringValue(body.status) as Capsule["status"] | undefined;
  const autoUpdate =
    typeof body.autoUpdate === "boolean" ? body.autoUpdate : undefined;
  if (!status && autoUpdate === undefined) {
    return errorJson(
      "invalid_request",
      "status or autoUpdate is required",
      400,
    );
  }
  if (status && !API_PATCHABLE_CAPSULE_STATUSES.has(status)) {
    return errorJson(
      "invalid_request",
      "status may only be patched to active, stale, or error; destroy states must use the destroy flow",
      400,
    );
  }
  // Capture happened before auth; malformed requests retain their normal 400
  // response before a captured management refusal is disclosed or used.
  const expectedWorkspaceManagementAuthority = requireCapturedManagement();
  let capsule: Capsule | undefined;
  if (autoUpdate !== undefined) {
    capsule = await operations.capsules.setCapsuleAutoUpdate(
      capsuleId,
      autoUpdate,
      expectedWorkspaceManagementAuthority,
    );
  }
  if (status) {
    capsule = await operations.capsules.patchCapsuleStatus(
      capsuleId, status, expectedWorkspaceManagementAuthority,
    );
  }
  return json({ capsule: publicCapsule(capsule!) });
}

async function deleteCapsule(
  operations: ControlPlaneOperations,
  capsule: Capsule,
  capsuleId: string,
  requester: { readonly actor: string; readonly actorOwnershipEpoch?: number },
  expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority | undefined,
  idempotencyKey: string | null,
): Promise<Response> {
  if (capsule.status === "destroyed") {
    if (!capsuleHasAppliedState(capsule)) {
      await operations.capsules.abandonUnappliedCapsule(
        capsuleId,
        "delete requested before first successful apply",
        expectedWorkspaceManagementAuthority,
      );
    }
    return jsonStatus(
      {
        capsule: publicCapsule(capsule),
        alreadyDeleted: true,
      },
      200,
    );
  }
  if (!capsuleHasAppliedState(capsule)) {
    if (expectedWorkspaceManagementAuthority === undefined) {
      throw new WorkspaceManagementAdmissionConflictError(capsule.workspaceId);
    }
    return await abandonUnappliedCapsule({
      operations,
      capsule,
      reason: "delete requested before first successful apply",
      expectedWorkspaceManagementAuthority,
    });
  }
  if (idempotencyKey !== null && !validCapsuleIdempotencyKey(idempotencyKey)) {
    return errorJson("invalid_argument", "Idempotency-Key must be 1-256 bytes without control characters.", 400);
  }
  const response = await operations.createCapsuleDestroyPlan(capsuleId, {
    ...requester,
    ...(idempotencyKey === null ? {} : {
      idempotencyKey,
      ...(expectedWorkspaceManagementAuthority ? { expectedWorkspaceManagementAuthority } : {}),
    }),
  });
  return jsonStatus(await publicPlanActionResponse(operations, response), 202);
}

function capsuleUninstallUnavailable(): Response {
  return errorJson(
    "failed_precondition",
    "Scheduled uninstall is not available on this host.",
    409,
    undefined,
    {},
    { reason: "capsule_uninstall_unavailable" },
  );
}

function validCapsuleIdempotencyKey(key: string): boolean {
  return key.length > 0 && key.trim() === key && !/[\u0000-\u001f\u007f]/u.test(key) &&
    new TextEncoder().encode(key).byteLength <= 256;
}

function capsuleHasAppliedState(capsule: Capsule): boolean {
  return Boolean(
    capsule.currentStateVersionId || capsule.currentStateGeneration > 0,
  );
}

async function abandonUnappliedCapsule(input: {
  readonly operations: ControlPlaneOperations;
  readonly capsule: Capsule;
  readonly reason: string;
  readonly expectedWorkspaceManagementAuthority: WorkspaceManagementAuthority;
}): Promise<Response> {
  const abandon = input.operations.capsules.abandonUnappliedCapsule;
  if (typeof abandon !== "function") {
    throw new OpenTofuControllerError(
      "failed_precondition",
      `capsule ${input.capsule.id} abandonment is unavailable`,
      { reason: "capsule_abandon_unavailable" },
    );
  }
  const capsule = await abandon.call(
    input.operations.capsules,
    input.capsule.id,
    input.reason,
    input.expectedWorkspaceManagementAuthority,
  );
  return jsonStatus(
    {
      capsule: publicCapsule(capsule),
      abandoned: true,
    },
    202,
  );
}

async function getCapsuleProviderBindingSet(
  operations: ControlPlaneOperations,
  capsule: Capsule,
): Promise<Response> {
  if (capsule.status === "destroyed") {
    return json({ providerBindingSet: null });
  }
  const profile = await operations.capsules.getProviderBindingSetByCapsule(
    capsule.id,
    capsule.environment,
  );
  return json({
    providerBindingSet: profile
      ? await publicProviderBindingSet(profile)
      : null,
  });
}

function publicProviderBindingSet(
  profile: ProviderBindingSet,
): ProviderBindingSet {
  return {
    id: profile.id,
    workspaceId: profile.workspaceId,
    capsuleId: profile.capsuleId,
    environment: profile.environment,
    bindings: profile.bindings.map((binding) => ({
      provider: binding.provider,
      ...(binding.moduleLocalName
        ? { moduleLocalName: binding.moduleLocalName }
        : {}),
      ...(binding.childAlias ? { childAlias: binding.childAlias } : {}),
      ...(binding.rootAlias ? { rootAlias: binding.rootAlias } : {}),
      connectionId: binding.connectionId,
      ...(binding.alias ? { alias: binding.alias } : {}),
      ...(binding.region ? { region: binding.region } : {}),
      ...(binding.runCredentialSettings
        ? { runCredentialSettings: binding.runCredentialSettings }
        : {}),
    })),
    createdAt: profile.createdAt,
    updatedAt: profile.updatedAt,
  };
}
