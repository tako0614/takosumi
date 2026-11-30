import { expect, mock, test } from "bun:test";
import { GIT_INSTALL_PLAN_RECONCILE_LEASE_MS } from "../../../../core/domains/install-plans/store.ts";
import { setPlanRequestTimeout } from "../../../../deploy/node-postgres/src/server.ts";

test("the Bun request timeout follows the coordinator lease on Git reconcile POSTs", () => {
  const timeout = mock<(request: Request, seconds: number) => void>();
  const install = new Request("http://localhost/api/v1/install-plans/gip_example/reconcile", { method: "POST" });
  const revision = new Request("http://localhost/api/v1/revision-plans/grp_example/reconcile", { method: "POST" });
  const seconds = Math.ceil(GIT_INSTALL_PLAN_RECONCILE_LEASE_MS / 1_000);
  for (const request of [install, revision]) setPlanRequestTimeout(request, { timeout });
  expect(timeout.mock.calls).toEqual([[install, seconds], [revision, seconds]]);
});

test("rollback Plan POSTs can run until the Dashboard request deadline", () => {
  const timeout = mock<(request: Request, seconds: number) => void>();
  const rollback = new Request("http://localhost/api/v1/state-versions/state_example/rollback-plan", { method: "POST" });
  const recovery = new Request("http://localhost/api/v1/state-versions/state_example/rollback-plan-if-current", { method: "POST" });
  for (const request of [rollback, recovery]) setPlanRequestTimeout(request, { timeout });
  expect(timeout.mock.calls).toEqual([[rollback, 30], [recovery, 30]]);
});

test("other Bun requests keep the default timeout", () => {
  const timeout = mock<(request: Request, seconds: number) => void>();
  for (const [method, path] of [
    ["GET", "/api/v1/revision-plans/grp_example/reconcile"],
    ["POST", "/api/v1/revision-plans//reconcile"],
    ["POST", "/api/v1/revision-plans/grp_example/reconcile/extra"],
    ["GET", "/api/v1/state-versions/state_example/rollback-plan"],
    ["POST", "/api/v1/state-versions//rollback-plan"],
    ["POST", "/api/v1/state-versions/state_example/rollback-plan/extra"],
    ["POST", "/api/v1/runs/plan_example/apply"],
    ["GET", "/healthz"],
  ]) {
    setPlanRequestTimeout(new Request(`http://localhost${path}`, { method }), { timeout });
  }
  expect(timeout).not.toHaveBeenCalled();
});
