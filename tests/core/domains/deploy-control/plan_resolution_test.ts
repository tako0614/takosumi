import { expect, test } from "bun:test";

import {
  PlanResolutionService,
  destroyRuntimeInputNonce,
  providerBindingsFromResolved,
  type PlanRuntimeInputContext,
} from "../../../../core/domains/deploy-control/plan_resolution.ts";
import { destroyRuntimeInputNonce as runEngineDestroyRuntimeInputNonce } from "../../../../core/domains/deploy-control/run-engine/run_engine.ts";
import type { ResolvedCapsuleProviderBinding } from "../../../../core/domains/connections/mod.ts";

test("managed Provider Connection threads generic provider configuration into root binding", () => {
  const resolved: readonly ResolvedCapsuleProviderBinding[] = [
    {
      provider: "registry.opentofu.org/cloudflare/cloudflare",
      connection: {
        id: "conn_operator_compat",
        provider: "cloudflare",
        providerSource: "registry.opentofu.org/cloudflare/cloudflare",
        kind: "cloudflare_api_token",
        scope: "operator",
        status: "verified",
        materialization: "secret",
        envNames: ["CLOUDFLARE_API_TOKEN"],
        scopeHints: {
          managedProvider: true,
          managedProviderProfile: "compat.example.v1",
          providerConfig: {
            base_url: "https://operator.example.test/compat/example/v1",
          },
          accountId: "ts_acc_takosumi_cloud",
        },
        createdAt: "2026-07-05T00:00:00.000Z",
        updatedAt: "2026-07-05T00:00:00.000Z",
      },
      materialization: "secret",
      moduleLocalName: "cloudflare",
    },
  ];

  expect(providerBindingsFromResolved(resolved)).toEqual([
    {
      provider: "registry.opentofu.org/cloudflare/cloudflare",
      moduleLocalName: "cloudflare",
      configuration: {
        base_url: "https://operator.example.test/compat/example/v1",
      },
    },
  ]);
});

test("root binding generation rejects legacy aliases and missing local names", () => {
  const connection = {
    id: "conn_exact_binding",
    provider: "cloudflare",
    providerSource: "registry.opentofu.org/cloudflare/cloudflare",
    kind: "cloudflare_api_token",
    scope: "workspace" as const,
    workspaceId: "workspace_exact_binding",
    status: "verified" as const,
    materialization: "secret" as const,
    envNames: ["CLOUDFLARE_API_TOKEN"],
    createdAt: "2026-08-27T00:00:00.000Z",
    updatedAt: "2026-08-27T00:00:00.000Z",
  };
  expect(() =>
    providerBindingsFromResolved([
      {
        provider: connection.providerSource,
        connection,
        materialization: "secret",
      },
    ])
  ).toThrow(/must declare moduleLocalName/);
  expect(() =>
    providerBindingsFromResolved([
      {
        provider: connection.providerSource,
        connection,
        materialization: "secret",
        moduleLocalName: "cloudflare",
        alias: "zone",
      },
    ])
  ).toThrow(/deprecated ambiguous ProviderBinding alias/);
});

test("Plan resolves value-free runtime inputs in profile-then-nonce order; destroy never opens material", async () => {
  expect(runEngineDestroyRuntimeInputNonce).toBe(destroyRuntimeInputNonce);
  const calls: string[] = [];
  const materializer = {
    async profile() {
      calls.push("profile");
      return {
        profileDigest: `sha256:${"a".repeat(64)}` as const,
        names: ["Z_KEY", "A_KEY"],
      };
    },
    async nonce() {
      calls.push("nonce");
      return "sealed-nonce";
    },
  };
  const resolution = new PlanResolutionService({
    resolveCapsuleProviderBindingsForRun: async () => [],
    runtimeInputMaterializer: materializer,
  });
  const context: PlanRuntimeInputContext = {
    runtimeInputWiring: {
      moduleLocalName: "takoform",
      providerInstance: "takoform\u0000",
      variableName: "takosumi_runtime_inputs__takoform",
      nonceArgument: "runtime_input_nonce",
      mapArgument: "runtime_inputs",
      minimumProviderVersion: "4.0.0",
    },
    runtimeInputAuthority: {
      workspaceId: "workspace_plan_runtime",
      capsuleId: "cap_plan_runtime",
      installConfigId: "cfg_plan_runtime",
    },
    runtimeInputScopeRef: "workspace_plan_runtime",
    destroyRuntimeInputNonceAuthority: {
      currentStateVersionId: "sv_plan_runtime",
      currentStateGeneration: 2,
    },
  };
  const input = {
    rootProviderRequirements: [{
      source: "registry.opentofu.org/tako0614/takoform",
      moduleLocalName: "takoform",
      version: "4.0.0",
    }],
  };

  const plan = await resolution.prepareRuntimeInputsForPlan(context, {
    ...input,
    destroy: false,
  });
  expect(calls).toEqual(["profile", "nonce"]);
  expect(plan?.descriptor).toEqual({
    contract: "takosumi.dispatch-runtime-inputs/v1",
    variableName: "takosumi_runtime_inputs__takoform",
    providerInstance: '["takoform",""]',
    nonce: "sealed-nonce",
    names: ["A_KEY", "Z_KEY"],
    profileDigest: `sha256:${"a".repeat(64)}`,
  });

  calls.length = 0;
  const destroy = await resolution.prepareRuntimeInputsForPlan(context, {
    ...input,
    destroy: true,
  });
  expect(calls).toEqual([]);
  expect(destroy?.descriptor).toBeUndefined();
  expect(destroy?.rootWiring?.nonce).toMatch(/^[A-Za-z0-9_-]{43}$/u);
});
