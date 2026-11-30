/**
 * §6 Source routes: create / list / read / patch / sync / snapshots. Owns its
 * handlers and its slice of the {@link DEPLOY_CONTROL_INTERNAL_ENDPOINTS}
 * descriptor inventory.
 */

import type {
  CreateSourceRequest,
  CreateSourceSyncRequest,
  PatchSourceRequest,
  StableSourceTagResolutionRequest,
} from "takosumi-contract/sources";
import {
  sourceSnapshotInstallModulesProjection,
  toPublicSourceSnapshot,
} from "takosumi-contract/sources";
import type { CreateSourceCompatibilityCheckRequest } from "takosumi-contract/capsules";
import { isAbsolute, normalize } from "node:path";
import { OpenTofuControllerError } from "../domains/deploy-control/errors.ts";
import {
  authorizeDeployControl,
  defineRoute,
  type DeployControlEndpoint,
  type DeployControlRouteContext,
  COMPATIBILITY_REPORT_ID_PATTERN,
  ensureWorkspacePermission,
  ensureValidParam,
  errorEnvelope,
  parsePageParams,
  readOptionalJsonBody,
  readJsonBody,
  runHandler,
  SOURCE_ID_PATTERN,
  WORKSPACE_ID_PATTERN,
} from "./deploy_control_shared.ts";
import {
  TAKOSUMI_COMPATIBILITY_REPORT_ROUTE,
  TAKOSUMI_SOURCE_COMPATIBILITY_CHECK_ROUTE,
  TAKOSUMI_SOURCE_ROUTE,
  TAKOSUMI_SOURCE_HOOK_SECRET_ROTATE_ROUTE,
  TAKOSUMI_SOURCE_SNAPSHOTS_ROUTE,
  TAKOSUMI_SOURCE_SNAPSHOT_INSTALL_MODULES_ROUTE,
  TAKOSUMI_WORKSPACE_STABLE_SOURCE_TAG_ROUTE,
  TAKOSUMI_SOURCE_SYNC_ROUTE,
  TAKOSUMI_SOURCES_ROUTE,
} from "./deploy_control_route_paths.ts";

const SOURCE_ID_PARAM = {
  param: "sourceId",
  pattern: SOURCE_ID_PATTERN,
} as const;

export const DEPLOY_CONTROL_SOURCE_ENDPOINTS: readonly DeployControlEndpoint[] =
  [
    {
      method: "POST",
      path: TAKOSUMI_SOURCES_ROUTE,
      summary:
        "Registers a git Source (URL-policy checked; ls-remote verification is a queued source_sync). Returns the hook secret once.",
      auth: "deploy-control-token",
      operationId: "createSource",
      openapi: {
        requestSchema: "CreateSourceRequest",
        okStatus: "201",
        okSchema: "CreateSourceResponse",
      },
      notImplementedMessage: "sources not wired",
    },
    {
      method: "GET",
      path: TAKOSUMI_SOURCES_ROUTE,
      summary:
        "Lists Sources for a Workspace (never includes the hook secret).",
      auth: "deploy-control-token",
      operationId: "listSources",
      openapi: { query: ["workspaceId"], okSchema: "ListSourcesResponse" },
      notImplementedMessage: "sources not wired",
    },
    {
      method: "GET",
      path: TAKOSUMI_SOURCE_ROUTE,
      summary: "Reads a Source record.",
      auth: "deploy-control-token",
      operationId: "getSource",
      openapi: { pathParams: ["sourceId"], okSchema: "SourceResponse" },
      notImplementedMessage: "sources not wired",
    },
    {
      method: "PATCH",
      path: TAKOSUMI_SOURCE_ROUTE,
      summary:
        "Updates a Source (name / defaultRef / defaultPath / auth / status).",
      auth: "deploy-control-token",
      operationId: "patchSource",
      openapi: {
        pathParams: ["sourceId"],
        requestSchema: "PatchSourceRequest",
        okSchema: "SourceResponse",
      },
      notImplementedMessage: "sources not wired",
    },
    {
      method: "POST",
      path: TAKOSUMI_SOURCE_HOOK_SECRET_ROTATE_ROUTE,
      summary: "Rotates the webhook bearer immediately. Fresh, non-replayable POST; returns the replacement once.",
      auth: "deploy-control-token",
      operationId: "rotateSourceHookSecret",
      openapi: {
        pathParams: ["sourceId"],
        okSchema: "RotateSourceHookSecretResponse",
      },
      notImplementedMessage: "sources not wired",
    },
    {
      method: "POST",
      path: TAKOSUMI_SOURCE_COMPATIBILITY_CHECK_ROUTE,
      summary:
        "Creates a compatibility_check Run for a Source and records a Capsule compatibility report.",
      auth: "deploy-control-token",
      operationId: "createSourceCompatibilityCheck",
      openapi: {
        pathParams: ["sourceId"],
        requestSchema: "CreateSourceCompatibilityCheckRequest",
        okStatus: "201",
        okSchema: "CapsuleCompatibilityReportResponse",
      },
      notImplementedMessage: "capsule compatibility service not wired",
    },
    {
      method: "GET",
      path: TAKOSUMI_COMPATIBILITY_REPORT_ROUTE,
      summary: "Reads a Capsule compatibility report.",
      auth: "deploy-control-token",
      operationId: "getCapsuleCompatibilityReport",
      openapi: {
        pathParams: ["reportId"],
        okSchema: "CapsuleCompatibilityReportResponse",
      },
      notImplementedMessage: "capsule compatibility service not wired",
    },
    {
      method: "POST",
      path: TAKOSUMI_SOURCE_SYNC_ROUTE,
      summary:
        "Creates a source_sync run that resolves the source's default ref to an archive snapshot in the runner.",
      auth: "deploy-control-token",
      operationId: "createSourceSync",
      openapi: {
        pathParams: ["sourceId"],
        requestSchema: "CreateSourceSyncRequest",
        okStatus: "201",
        okSchema: "CreateSourceSyncResponse",
      },
      notImplementedMessage: "sources not wired",
    },
    {
      method: "GET",
      path: TAKOSUMI_SOURCE_SNAPSHOTS_ROUTE,
      summary: "Lists archive snapshots resolved for a Source.",
      auth: "deploy-control-token",
      operationId: "listSourceSnapshots",
      openapi: {
        pathParams: ["sourceId"],
        okSchema: "ListSourceSnapshotsResponse",
      },
      notImplementedMessage: "sources not wired",
    },
    {
      method: "GET",
      path: TAKOSUMI_SOURCE_SNAPSHOT_INSTALL_MODULES_ROUTE,
      summary:
        "Lists validated repository-owned install module directories for one immutable SourceSnapshot.",
      auth: "deploy-control-token",
      operationId: "listSourceSnapshotInstallModules",
      openapi: {
        pathParams: ["sourceId", "sourceSnapshotId"],
        okSchema: "SourceSnapshotInstallModulesResponse",
      },
      notImplementedMessage: "SourceSnapshot install module projection not wired",
    },
    {
      method: "POST",
      path: TAKOSUMI_WORKSPACE_STABLE_SOURCE_TAG_ROUTE,
      summary:
        "Resolves the highest unambiguous stable SemVer tag for a public Git source.",
      auth: "deploy-control-token",
      operationId: "resolveStableSourceTag",
      openapi: {
        pathParams: ["workspaceId"],
        requestSchema: "StableSourceTagResolutionRequest",
        okSchema: "StableSourceTagResolutionResponse",
      },
      notImplementedMessage: "stable source tag resolution not wired",
    },
  ];

export function mountDeployControlSourceRoutes(
  ctx: DeployControlRouteContext,
): void {
  const { app, dependencies, controller, deployControlBodyLimit } = ctx;
  const sourceReads = dependencies.sourceReads ?? controller;

  app.post(
    TAKOSUMI_SOURCES_ROUTE,
    deployControlBodyLimit,
    defineRoute({
      ctx,
      enforceBody: true,
      handler: async ({ c, principal }) => {
        const body = await readJsonBody<CreateSourceRequest>(c, "sourceCreate");
        ensureWorkspacePermission(principal, body.workspaceId);
        const response = await controller.createSource(body);
        return c.json(response, 201);
      },
    }),
  );

  app.get(TAKOSUMI_SOURCES_ROUTE, async (c) => {
    const auth = await authorizeDeployControl(c, dependencies);
    if (!auth.ok) return auth.response;
    const workspaceId = c.req.query("workspaceId") ?? "";
    if (workspaceId.trim().length === 0) {
      return c.json(
        errorEnvelope(c, "invalid_argument", "workspaceId query is required"),
        400,
      );
    }
    const page = parsePageParams(c);
    if (page.kind === "invalid") return page.response;
    return await runHandler(c, async () => {
      ensureWorkspacePermission(auth.principal, workspaceId);
      return c.json(await sourceReads.listSources(workspaceId, page.value), 200);
    });
  });

  app.get(
    TAKOSUMI_SOURCE_ROUTE,
    defineRoute({
      ctx,
      param: SOURCE_ID_PARAM,
      handler: async ({ c, principal, id }) => {
        const response = await sourceReads.getSource(id);
        ensureWorkspacePermission(principal, response.source.workspaceId);
        return c.json(response, 200);
      },
    }),
  );

  app.patch(
    TAKOSUMI_SOURCE_ROUTE,
    deployControlBodyLimit,
    defineRoute({
      ctx,
      param: SOURCE_ID_PARAM,
      enforceBody: true,
      handler: async ({ c, principal, id }) => {
        const existing = await sourceReads.getSource(id);
        ensureWorkspacePermission(principal, existing.source.workspaceId);
        const body = await readJsonBody<PatchSourceRequest>(c, "sourcePatch");
        return c.json(await controller.patchSource(id, body), 200);
      },
    }),
  );

  app.post(
    TAKOSUMI_SOURCE_HOOK_SECRET_ROTATE_ROUTE,
    deployControlBodyLimit,
    defineRoute({
      ctx,
      param: SOURCE_ID_PARAM,
      enforceBody: true,
      handler: async ({ c, principal, id }) => {
        const existing = await sourceReads.getSource(id);
        ensureWorkspacePermission(principal, existing.source.workspaceId);
        if ((await c.req.text()).length !== 0) {
          throw new OpenTofuControllerError("invalid_argument", "Hook secret rotation accepts no request body.");
        }
        const response = await controller.rotateSourceHookSecret(id, principal.actor);
        c.header("cache-control", "no-store");
        return c.json(response, 200);
      },
    }),
  );

  app.post(
    TAKOSUMI_SOURCE_COMPATIBILITY_CHECK_ROUTE,
    deployControlBodyLimit,
    async (c) => {
      const idCheck = ensureValidParam(c, "sourceId", SOURCE_ID_PATTERN);
      const workspaces = dependencies.workspacesService;
      // Retain the original tuple across asynchronous bearer authorization.
      // Do not disclose either Source/capture errors until auth and scope pass.
      const prepared = idCheck.kind !== "invalid" && workspaces
        ? await (async () => {
          try {
            const existing = await sourceReads.getSource(idCheck.value);
            const authority = await workspaces.captureManagementAuthority(existing.source.workspaceId)
              .then(
                (value) => ({ ok: true as const, value }),
                (error: unknown) => ({ ok: false as const, error }),
              );
            return { ok: true as const, existing, authority };
          } catch (error) {
            return { ok: false as const, error };
          }
        })()
        : undefined;
      const auth = await authorizeDeployControl(c, dependencies);
      if (!auth.ok) return auth.response;
      if (idCheck.kind === "invalid") return idCheck.response;
      return await runHandler(c, async () => {
        if (!workspaces) {
          throw new OpenTofuControllerError("not_implemented", "workspace management not wired");
        }
        if (!prepared) throw new Error("Compatibility admission was not captured");
        if (!prepared.ok) throw prepared.error;
        ensureWorkspacePermission(auth.principal, prepared.existing.source.workspaceId);
        const body =
          await readOptionalJsonBody<CreateSourceCompatibilityCheckRequest>(
            c,
            "sourceCompatibilityCheck",
          );
        const { modulePath: rawModulePath, ...request } = body;
        const modulePath = modulePathValue(rawModulePath);
        if (rawModulePath !== undefined && modulePath === undefined) {
          throw new OpenTofuControllerError(
            "invalid_argument",
            "modulePath must be a safe relative path inside the SourceSnapshot",
          );
        }
        if (!prepared.authority.ok) throw prepared.authority.error;
        return c.json(
          await controller.createSourceCompatibilityCheck(idCheck.value, {
            ...request,
            ...(modulePath ? { modulePath } : {}),
          }, { kind: "captured", authority: prepared.authority.value }),
          201,
        );
      });
    },
  );

  app.get(
    TAKOSUMI_COMPATIBILITY_REPORT_ROUTE,
    defineRoute({
      ctx,
      param: {
        param: "reportId",
        pattern: COMPATIBILITY_REPORT_ID_PATTERN,
      },
      handler: async ({ c, principal, id }) => {
        const response = await controller.getCompatibilityReport(id);
        const existing = await sourceReads.getSource(response.report.sourceId);
        ensureWorkspacePermission(principal, existing.source.workspaceId);
        return c.json(response, 200);
      },
    }),
  );

  app.post(
    TAKOSUMI_SOURCE_SYNC_ROUTE,
    defineRoute({
      ctx,
      param: SOURCE_ID_PARAM,
      enforceBody: false,
      handler: async ({ c, principal, id }) => {
        const existing = await sourceReads.getSource(id);
        ensureWorkspacePermission(principal, existing.source.workspaceId);
        const body = await readOptionalJsonBody<CreateSourceSyncRequest>(
          c,
          "sourceSync",
        );
        return c.json(await controller.createSourceSync(id, body), 201);
      },
    }),
  );

  app.get(
    TAKOSUMI_SOURCE_SNAPSHOTS_ROUTE,
    defineRoute({
      ctx,
      param: SOURCE_ID_PARAM,
      handler: async ({ c, principal, id }) => {
        const existing = await sourceReads.getSource(id);
        ensureWorkspacePermission(principal, existing.source.workspaceId);
        const page = parsePageParams(c);
        if (page.kind === "invalid") return page.response;
        const response = await controller.listSourceSnapshots(id, page.value);
        return c.json(
          {
            ...response,
            snapshots: response.snapshots.map(toPublicSourceSnapshot),
          },
          200,
        );
      },
    }),
  );

  app.get(TAKOSUMI_SOURCE_SNAPSHOT_INSTALL_MODULES_ROUTE, async (c) => {
    const auth = await authorizeDeployControl(c, dependencies);
    if (!auth.ok) return auth.response;
    const sourceId = c.req.param("sourceId");
    const sourceSnapshotId = c.req.param("sourceSnapshotId");
    if (
      !SOURCE_ID_PATTERN.test(sourceId) ||
      !/^snap_[0-9a-zA-Z]{8,64}$/u.test(sourceSnapshotId)
    ) {
      return c.json(
        errorEnvelope(
          c,
          "invalid_argument",
          "invalid Source or SourceSnapshot id",
        ),
        400,
      );
    }
    return await runHandler(c, async () => {
      const source = await sourceReads.getSource(sourceId);
      ensureWorkspacePermission(auth.principal, source.source.workspaceId);
      const snapshot = await controller.getSourceSnapshot(sourceSnapshotId);
      if (
        snapshot.sourceId !== sourceId ||
        snapshot.workspaceId !== source.source.workspaceId
      ) {
        throw new OpenTofuControllerError(
          "not_found",
          "SourceSnapshot does not belong to Source",
        );
      }
      return c.json(sourceSnapshotInstallModulesProjection(snapshot), 200);
    });
  });

  app.post(
    TAKOSUMI_WORKSPACE_STABLE_SOURCE_TAG_ROUTE,
    deployControlBodyLimit,
    async (c) => {
      const auth = await authorizeDeployControl(c, dependencies);
      if (!auth.ok) return auth.response;
      const workspaceId = c.req.param("workspaceId");
      if (!WORKSPACE_ID_PATTERN.test(workspaceId)) {
        return c.json(
          errorEnvelope(c, "invalid_argument", "invalid Workspace id"),
          400,
        );
      }
      return await runHandler(c, async () => {
        ensureWorkspacePermission(auth.principal, workspaceId);
        const body = await readJsonBody<StableSourceTagResolutionRequest>(
          c,
          "stableSourceTagResolution",
        );
        return c.json(await controller.resolveStableSourceTag(body.url), 200);
      });
    },
  );
}

function modulePathValue(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string") return undefined;
  const raw = value.trim().replace(/\\/gu, "/");
  if (!raw) return undefined;
  if (isAbsolute(raw) || raw.includes("\0") || /^[A-Za-z]:[\\/]/u.test(raw)) {
    return undefined;
  }
  const normalized = normalize(raw)
    .replace(/\\/gu, "/")
    .replace(/^\.\/+/u, "");
  if (!normalized || normalized === ".") return "";
  if (
    isAbsolute(normalized) ||
    /^[A-Za-z]:[\\/]/u.test(normalized) ||
    normalized === ".." ||
    normalized.startsWith("../") ||
    normalized.includes("/../")
  ) {
    return undefined;
  }
  return normalized.replace(/\/+$/u, "");
}
