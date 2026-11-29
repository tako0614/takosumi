/** Registers Plan and Apply Run handlers and runner profiles under the internal control API. */

import type {
  CreateApplyRunRequest,
  CreatePlanRunRequest,
} from "@takosumi/internal/deploy-control-api";
import {
  defineRoute,
  type DeployControlRouteContext,
  ensureApplyPermission,
  ensurePlanCreatePermission,
  ensureWorkspacePermission,
  filterRunnerProfilesForPrincipal,
  readJsonBody,
} from "./deploy_control_shared.ts";
import {
  TAKOSUMI_APPLY_RUN_ROUTE,
  TAKOSUMI_APPLY_RUNS_ROUTE,
  TAKOSUMI_PLAN_RUN_ROUTE,
  TAKOSUMI_PLAN_RUNS_ROUTE,
  TAKOSUMI_RUNNER_PROFILES_ROUTE,
} from "./deploy_control_route_paths.ts";

export function mountDeployControlLedgerRoutes(
  ctx: DeployControlRouteContext,
): void {
  const { app, controller, deployControlBodyLimit } = ctx;

  app.get(
    TAKOSUMI_RUNNER_PROFILES_ROUTE,
    defineRoute({
      ctx,
      handler: async ({ c, principal }) =>
        c.json(
          filterRunnerProfilesForPrincipal(
            await controller.listRunnerProfiles(),
            principal,
          ),
          200,
        ),
    }),
  );

  app.post(
    TAKOSUMI_PLAN_RUNS_ROUTE,
    deployControlBodyLimit,
    defineRoute({
      ctx,
      enforceBody: true,
      handler: async ({ c, principal }) => {
        const body = await readJsonBody<CreatePlanRunRequest>(
          c,
          "planRunCreate",
        );
        ensurePlanCreatePermission(principal, body);
        const response = await controller.createPlanRun(body, {
          actor: principal.actor,
        });
        return c.json(response, 201);
      },
    }),
  );

  app.get(
    TAKOSUMI_PLAN_RUN_ROUTE,
    defineRoute({
      ctx,
      param: { id: "planRunId" },
      handler: async ({ c, principal, id }) => {
        const response = await controller.getPlanRun(id);
        ensureWorkspacePermission(principal, response.planRun.workspaceId);
        return c.json(response, 200);
      },
    }),
  );

  app.post(
    TAKOSUMI_APPLY_RUNS_ROUTE,
    deployControlBodyLimit,
    defineRoute({
      ctx,
      enforceBody: true,
      handler: async ({ c, principal }) => {
        const body = await readJsonBody<CreateApplyRunRequest>(
          c,
          "applyRunCreate",
        );
        const plan = await controller.getPlanRun(body.planRunId);
        ensureApplyPermission(principal, plan.planRun);
        const response = await controller.createApplyRun(body, {
          actor: principal.actor,
        });
        return c.json(response, 201);
      },
    }),
  );

  app.get(
    TAKOSUMI_APPLY_RUN_ROUTE,
    defineRoute({
      ctx,
      param: { id: "applyRunId" },
      handler: async ({ c, principal, id }) => {
        const response = await controller.getApplyRun(id);
        ensureWorkspacePermission(principal, response.applyRun.workspaceId);
        return c.json(response, 200);
      },
    }),
  );
}
