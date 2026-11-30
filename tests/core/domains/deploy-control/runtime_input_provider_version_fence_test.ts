// The two provider-block arguments for run-scoped sensitive inputs exist only
// in Takoform Provider 4.x from 4.0.0. An unproven release refuses them with
// `Unsupported argument`, and the refusal lands only after the reviewed root is
// already baked — so the wiring must stay inert instead, without failing a
// Capsule that never needed it.
import { expect, test } from "bun:test";

import type { CredentialRecipeRuntimeInputs } from "takosumi-contract/credential-recipes";
import type { InstallConfig } from "takosumi-contract/install-configs";
import type {
  OpenTofuApplyJob,
  OpenTofuDestroyJob,
  OpenTofuPlanJob,
} from "../../../../core/domains/deploy-control/mod.ts";
import type {
  OpenTofuPlanResult,
  OpenTofuRunner,
  RunnerProfile,
} from "../../../../core/domains/deploy-control/mod.ts";
import {
  applyExpectedGuardFromPlanRun,
  DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
  OpenTofuController,
  OpenTofuControllerError,
} from "../../../../core/domains/deploy-control/mod.ts";
import {
  InMemoryOpenTofuControlStore,
  type OpenTofuControlStore,
} from "../../../../core/domains/deploy-control/store.ts";
import {
  createRuntimeInputMaterializer,
  type RuntimeInputMaterializer,
  type RuntimeInputOidcClientSource,
} from "../../../../core/domains/deploy-control/runtime_input_materializer.ts";
import { StaticSecretConnectionVault } from "../../../../core/adapters/vault/mod.ts";
import { PartitionedSecretBoundaryCrypto } from "../../../../core/adapters/secret-store/memory.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import { analyzeOpenTofuCapsuleFiles } from "../../../../core/domains/sources/capsule_compatibility.ts";
import { REFERENCE_CREDENTIAL_RECIPE_COMPOSITION } from "../../../../providers/registry.ts";
import {
  FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
  fixtureExecutionEvidence,
  seedCapsuleModel,
  transitionProviderBindingSetForFixture,
} from "../../../helpers/deploy-control/model_fixture.ts";

const PROVIDER = "registry.opentofu.org/tako0614/takoform";
const WORKSPACE_ID = "workspace_runtime_input_fence";
const NOW = "2026-09-01T00:00:00.000Z";
const VARIABLE = "takosumi_runtime_inputs__takoform";
const LEGACY_RUNTIME_INPUTS = {
  contract: "takosumi.provider-runtime-inputs/v1",
  nonceArgument: "runtime_input_nonce",
  mapArgument: "runtime_inputs",
  minimumProviderVersion: "4.0.0",
} as const satisfies CredentialRecipeRuntimeInputs;
const TARGET_RUNTIME_INPUTS = {
  ...LEGACY_RUNTIME_INPUTS,
  contract: "takosumi.provider-runtime-inputs/v2",
  minimumProviderVersion: "5.0.0",
  target: { argument: "runtime_input_resource", moduleOutput: "worker_version_name" },
} as const satisfies CredentialRecipeRuntimeInputs;

const installConfig: InstallConfig = {
  id: "cfg_runtime_input_fence",
  workspaceId: WORKSPACE_ID,
  name: "runtime-input-fence",
  variableMapping: {},
  outputAllowlist: {},
  policy: { providerCredentials: { requiredProviders: [PROVIDER] } },
  runtimeBindingMaterialization: {
    contract: "takosumi.runtime-binding-profile/v2",
    generatedSecrets: [{ binding: "ENCRYPTION_KEY", bytes: 32, encoding: "hex" }],
  },
  createdAt: NOW,
  updatedAt: NOW,
};

function moduleFile(version: string) {
  return {
    path: "main.tf",
    text: `terraform {
  required_providers {
    takoform = {
      source  = "tako0614/takoform"
      version = "= ${version}"
    }
  }
}

resource "takoform_edge_worker_version" "app" {
  name = "fence"
}

output "launch_url" {
  value = takoform_edge_worker_version.app.url
}
output "worker_version_name" {
  value = "fence"
}
`,
  } as const;
}

function runnerProfile(): RunnerProfile {
  return {
    id: "runtime-input-fence-runner",
    name: "Runtime input fence runner",
    substrate: "cloudflare-containers",
    executorId: DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
    lifecycle: { state: "active" },
    availability: { state: "available" },
    allowedProviders: [PROVIDER],
    requireProviderBindings: true,
    stateBackend: { kind: "operator-managed", ref: "r2://state" },
    networkPolicy: { mode: "operator-managed" },
    secretExposurePolicy: {
      providerCredentials: "runner-only",
      tenantWorkerOperatorSecrets: "forbidden",
      redactLogs: true,
      blockSensitiveOutputs: true,
    },
    createdAt: Date.parse(NOW),
  };
}

function planResult(): OpenTofuPlanResult {
  return {
    planDigest: `sha256:${"c".repeat(64)}`,
    planArtifact: {
      kind: "runner-local",
      ref: "runner-local://fence/tfplan",
      digest: `sha256:${"c".repeat(64)}`,
      contentType: "application/vnd.opentofu.plan",
    },
    providerLockDigest: `sha256:${"a".repeat(64)}`,
    requiredProviders: [PROVIDER],
    providerInstallation: [
      {
        provider: PROVIDER,
        mirrored: true,
        installationMethod: "filesystem_mirror",
        attested: true,
        attestationMethod: "test_filesystem_mirror",
        mirrorPath: `/opt/opentofu/provider-mirror/${PROVIDER}`,
        installedDigest: `sha256:${"e".repeat(64)}`,
      },
    ],
  };
}

async function seedFenceModel(
  store: OpenTofuControlStore,
  options: {
    readonly providerVersion: string;
    readonly capsuleId: string;
    /** Profile override, for a Capsule that also delivers OIDC by bindings. */
    readonly installConfig?: InstallConfig;
    readonly oidcClient?: RuntimeInputOidcClientSource;
    readonly runnerEchoesPlanDiagnostics?: boolean;
    readonly authMode?: "host-v2-worker-token";
  },
) {
  const config = options.installConfig ?? installConfig;
  const seeded = await seedCapsuleModel(store, {
    workspaceId: WORKSPACE_ID,
    installConfigId: config.id,
    capsuleId: options.capsuleId,
    name: "runtime-input-fence",
    installConfig: config,
  });
  const compatibility = analyzeOpenTofuCapsuleFiles({
    sourceId: seeded.source.id,
    sourceSnapshot: seeded.snapshot,
    files: [moduleFile(options.providerVersion)],
    policy: config.policy,
  });
  expect(compatibility.rootProviderRequirements).toEqual([
    {
      source: PROVIDER,
      moduleLocalName: "takoform",
      version: options.providerVersion,
      credentialRequired: true,
    },
  ]);
  const compatibilityReportId = `caprep_${options.capsuleId}`;
  await store.putCapsuleCompatibilityReport({
    id: compatibilityReportId,
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: compatibility.level,
    findings: compatibility.findings,
    providerPackages: compatibility.providerPackages,
    rootProviderRequirements: compatibility.rootProviderRequirements,
    resources: compatibility.resources,
    dataSources: compatibility.dataSources,
    provisioners: compatibility.provisioners,
    rootModuleVariables: compatibility.rootModuleVariables,
    rootModuleVariableDeclarations: compatibility.rootModuleVariableDeclarations,
    rootModuleOutputs: compatibility.rootModuleOutputs,
    createdAt: NOW,
  });
  const vault = new StaticSecretConnectionVault({
    store,
    allowedProviderConfigUrls: [
      "https://forms.example.test",
      "https://forms.example.test/apis/forms.takoform.com/v2",
    ],
    crypto: new PartitionedSecretBoundaryCrypto({
      globalPassphrase: "runtime-input-fence-passphrase-0123456789",
    }),
    now: () => new Date(NOW),
    newId: () => `conn_${options.capsuleId}`,
    credentialRecipeResolver: (id) =>
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes.find(
        (recipe) => recipe.id === id,
      ),
    credentialDrivers:
      REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipeDrivers,
  });
  const connection = await vault.register({
    workspaceId: WORKSPACE_ID,
    provider: PROVIDER,
    credentialRecipe: {
      id: "takoform",
      authMode: options.authMode ?? "token",
      secretPartition: "provider-credentials",
    },
    values: {
      TAKOFORM_TOKEN: "takoform-token-never-persisted",
      ...(options.authMode ? {} : {
        TAKOFORM_ENDPOINT: "https://forms.example.test",
        TAKOFORM_SPACE: "space_fence",
      }),
    },
    ...(options.authMode ? { scopeHints: {
      providerConfig: {
        endpoint: "https://forms.example.test",
        host_api_root: "https://forms.example.test/apis/forms.takoform.com/v2",
        space: "space_fence",
        store_id: "fence-store",
        store_path: "/private-fixture/intent.sqlite",
      },
    } } : {}),
  }, undefined, null);
  // The protocol descriptor is recipe authority, pinned at registration.
  expect(connection.credentialRecipe?.runtimeInputs).toEqual(
    options.authMode ? TARGET_RUNTIME_INPUTS : LEGACY_RUNTIME_INPUTS,
  );
  await vault.test(connection.id, undefined, null);
  await transitionProviderBindingSetForFixture(store, {
    id: `ipcset_${options.capsuleId}`,
    workspaceId: WORKSPACE_ID,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      { provider: PROVIDER, moduleLocalName: "takoform", connectionId: connection.id },
    ],
    createdAt: NOW,
    updatedAt: NOW,
  });
  const observed: {
    plan?: OpenTofuPlanJob;
    apply?: OpenTofuApplyJob;
    destroy?: OpenTofuDestroyJob;
  } = {};
  const runtimeInputMaterializerDelegate = createRuntimeInputMaterializer({
    store,
    crypto: new PartitionedSecretBoundaryCrypto({
      globalPassphrase: "runtime-input-fence-material-0123456789",
    }),
    clock: () => new Date(NOW),
    ...(options.oidcClient ? { oidcClient: options.oidcClient } : {}),
  });
  const runtimeInputMaterializerCalls = {
    profile: 0,
    nonce: 0,
    materialize: 0,
  };
  let refuseRuntimeInputMaterialization = false;
  const runtimeInputMaterializer: RuntimeInputMaterializer = {
    async profile(input) {
      runtimeInputMaterializerCalls.profile += 1;
      if (refuseRuntimeInputMaterialization) {
        throw new Error("runtime input profile is deliberately unavailable");
      }
      return await runtimeInputMaterializerDelegate.profile(input);
    },
    async nonce(input) {
      runtimeInputMaterializerCalls.nonce += 1;
      if (refuseRuntimeInputMaterialization) {
        throw new Error("runtime input nonce is deliberately unavailable");
      }
      return await runtimeInputMaterializerDelegate.nonce(input);
    },
    async materialize(input) {
      runtimeInputMaterializerCalls.materialize += 1;
      if (refuseRuntimeInputMaterialization) {
        throw new Error("runtime input material is deliberately unavailable");
      }
      return await runtimeInputMaterializerDelegate.materialize(input);
    },
    async retire(input) {
      await runtimeInputMaterializerDelegate.retire(input);
    },
  };
  let runId = 0;
  const controller = new OpenTofuController({
    store,
    runner: {
      plan: async (job) => {
        observed.plan = job;
        return {
          ...planResult(),
          ...(options.runnerEchoesPlanDiagnostics
            ? { diagnostics: job.planRun.diagnostics }
            : {}),
        };
      },
      apply: async (job) => {
        observed.apply = job;
        return {
          stateDigest: `sha256:${"d".repeat(64)}`,
          providerInstallation: planResult().providerInstallation,
          rawOutputRef: job.rawOutputRef,
          executionEvidence: fixtureExecutionEvidence(job, "apply"),
        };
      },
      destroy: async (job) => {
        observed.destroy = job;
        return {
          stateDigest: `sha256:${"d".repeat(64)}`,
          providerInstallation: planResult().providerInstallation,
          executionEvidence: fixtureExecutionEvidence(job, "destroy"),
        };
      },
    } as OpenTofuRunner,
    vault,
    runtimeInputMaterializer,
    runnerProfiles: [runnerProfile()],
    defaultRunnerProfileId: runnerProfile().id,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: () => Date.parse(NOW),
    newId: (prefix) =>
      `${prefix}_${options.capsuleId}_${String((runId += 1)).padStart(2, "0")}`,
  });
  return {
    seeded,
    controller,
    observed,
    compatibilityReportId,
    runtimeInputMaterializerCalls,
    refuseRuntimeInputMaterialization() {
      refuseRuntimeInputMaterialization = true;
    },
  };
}

test("a provider pinned at or above the floor receives the run-scoped sensitive input wiring", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const { seeded, controller, observed, compatibilityReportId } =
    await seedFenceModel(store, {
      providerVersion: "4.0.0",
      capsuleId: "cap_fence_ready",
    });

  const planned = await controller.createCapsulePlan(
    seeded.capsule.id,
    {},
    { compatibilityReportId },
  );
  expect(planned.planRun.status).toBe("succeeded");

  const files = observed.plan?.generatedRoot?.files ?? {};
  expect(files["variables.tf"]).toContain(`variable "${VARIABLE}"`);
  expect(files["variables.tf"]).toContain("ephemeral = true");
  expect(files["main.tf"]).toContain("runtime_input_nonce = ");
  expect(files["main.tf"]).toContain(`runtime_inputs = var.${VARIABLE}`);
  // Plan carries the reviewed name set with no values.
  expect(observed.plan?.credentials?.runtimeInputs).toEqual([
    { variableName: VARIABLE, names: ["ENCRYPTION_KEY"], values: {} },
  ]);
  const diagnostics = planned.planRun.diagnostics ?? [];
  expect(diagnostics).toHaveLength(1);
  expect(diagnostics[0]?.code).toBe("core_plan_elapsed_timings");
  expect(diagnostics[0]?.severity).toBe("info");
  const timings = JSON.parse(diagnostics[0]?.detail ?? "null");
  expect(Object.keys(timings).sort()).toEqual([
    "brokerBindingResolutionMs",
    "brokerPrePolicyMs",
    "brokerRuntimeInputsMs",
    "claimMs",
    "credentialMintMs",
    "credentialValidationMs",
    "dispatchPreparationMs",
    "postMintPolicyAuditMs",
    "preClaimPreparationMs",
    "providerBindingResolutionMs",
    "renewalOutsideRunnerMs",
    "resolveRunEnvironmentMs",
    "runnerPlanMs",
    "vaultMintMs",
  ].sort());
  expect(Object.values(timings).every(
    (value) => typeof value === "number" && Number.isFinite(value) && value >= 0,
  )).toBe(true);
});

test.each(["3.0.0", "5.0.0", "10.0.0"])(
  "a provider outside the declared release line stays inert through Plan and Apply: %s",
  async (providerVersion) => {
    const store = new InMemoryOpenTofuControlStore();
    const {
      seeded,
      controller,
      observed,
      compatibilityReportId,
      runtimeInputMaterializerCalls,
      refuseRuntimeInputMaterialization,
    } =
      await seedFenceModel(store, {
        providerVersion,
        capsuleId: `cap_fence_${providerVersion.replaceAll(".", "_")}`,
        runnerEchoesPlanDiagnostics: true,
      });

    const planned = await controller.createCapsulePlan(
      seeded.capsule.id,
      {},
      { compatibilityReportId },
    );
    // A Capsule that does not need run-scoped sensitive inputs must still plan.
    expect(planned.planRun.status).toBe("succeeded");

    const files = observed.plan?.generatedRoot?.files ?? {};
    expect(Object.keys(files).sort()).toEqual([
      "main.tf",
      "outputs.tf",
      "versions.tf",
    ]);
    expect(files["main.tf"]).not.toContain("runtime_input_nonce");
    expect(files["main.tf"]).not.toContain("runtime_inputs");
    expect(observed.plan?.credentials?.runtimeInputs).toBeUndefined();

    const stored = await store.getPlanRun(planned.planRun.id);
    const diagnostic = (stored?.diagnostics ?? []).find(
      (entry) => entry.code === "runtime_inputs_provider_version_unproven",
    );
    expect(diagnostic?.severity).toBe("warning");
    expect(diagnostic?.message).toContain("4.0.0");
    expect(planned.planRun.diagnostics).toEqual(stored?.diagnostics);
    expect((stored?.diagnostics ?? []).filter(
      (entry) => entry.code === "runtime_inputs_provider_version_unproven",
    )).toHaveLength(1);
    expect((stored?.diagnostics ?? []).filter(
      (entry) => entry.code === "core_plan_elapsed_timings",
    )).toHaveLength(1);
    // The notice names the floor and the pinned version, and nothing else.
    expect(JSON.stringify(stored?.diagnostics)).not.toContain("ENCRYPTION_KEY");
    // No material was minted for a Capsule the path never reached.
    expect(
      await store.getSecretBlob(`runtime_input_${seeded.capsule.id}`),
    ).toBeUndefined();
    expect(runtimeInputMaterializerCalls).toEqual({
      profile: 0,
      nonce: 0,
      materialize: 0,
    });
    refuseRuntimeInputMaterialization();
    const applied = await controller.createApplyRun({
      planRunId: planned.planRun.id,
      expected: applyExpectedGuardFromPlanRun(planned.planRun),
    });
    expect(applied.applyRun.status).toBe("succeeded");
    expect(observed.apply?.credentials?.runtimeInputs).toBeUndefined();
    expect(runtimeInputMaterializerCalls).toEqual({
      profile: 0,
      nonce: 0,
      materialize: 0,
    });
  },
);

test("a pre-dispatch provider warning survives when the runner returns no diagnostics", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const { seeded, controller, compatibilityReportId } = await seedFenceModel(store, {
    providerVersion: "3.0.0",
    capsuleId: "cap_fence_no_runner_diagnostics",
  });
  const planned = await controller.createCapsulePlan(
    seeded.capsule.id,
    {},
    { compatibilityReportId },
  );
  expect(planned.planRun.status).toBe("succeeded");
  const stored = await store.getPlanRun(planned.planRun.id);
  expect(stored?.diagnostics?.map((diagnostic) => diagnostic.code)).toEqual([
    "runtime_inputs_provider_version_unproven",
    "core_plan_elapsed_timings",
  ]);
  expect(planned.planRun.diagnostics).toEqual(stored?.diagnostics);
});

test.each([LEGACY_RUNTIME_INPUTS, TARGET_RUNTIME_INPUTS])("destroy keeps wiring without opening material %#", async (runtimeInputs) => {
  const store = new InMemoryOpenTofuControlStore();
  const {
    seeded,
    controller,
    observed,
    compatibilityReportId,
    runtimeInputMaterializerCalls,
    refuseRuntimeInputMaterialization,
  } = await seedFenceModel(store, {
    providerVersion: runtimeInputs.minimumProviderVersion,
    capsuleId: "cap_fence_destroy",
    ...(runtimeInputs.contract === "takosumi.provider-runtime-inputs/v2"
      ? { authMode: "host-v2-worker-token" }
      : {}),
  });

  const create = await controller.createCapsulePlan(
    seeded.capsule.id,
    {},
    { compatibilityReportId },
  );
  const targetArgument = "runtime_input_resource = module.child.worker_version_name";
  const hasTarget = runtimeInputs.contract === "takosumi.provider-runtime-inputs/v2";
  const planFiles = observed.plan?.generatedRoot?.files ?? {};
  expect(planFiles["main.tf"]?.includes(targetArgument)).toBe(hasTarget);
  if (hasTarget) {
    expect(planFiles["main.tf"]).toContain('host_api_root = "https://forms.example.test/apis/forms.takoform.com/v2"');
    expect(planFiles["main.tf"]).toContain('store_path = "/private-fixture/intent.sqlite"');
    expect(Object.keys(observed.plan?.credentials?.env ?? {})).toEqual(["TAKOFORM_TOKEN"]);
  }
  const applied = await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  expect(applied.applyRun.status).toBe("succeeded");
  expect(observed.apply?.generatedRoot?.files).toEqual(planFiles);

  const callsBeforeDestroy = { ...runtimeInputMaterializerCalls };
  const materialBeforeDestroy = await store.getSecretBlob(
    `runtime_input_${seeded.capsule.id}`,
  );
  expect(materialBeforeDestroy).toBeDefined();
  refuseRuntimeInputMaterialization();

  observed.plan = undefined;
  const first = await controller.createCapsuleDestroyPlan(seeded.capsule.id);
  const firstJob = observed.plan;
  expect(first.planRun.status).toBe("waiting_approval");
  expect(firstJob).toBeDefined();

  observed.plan = undefined;
  const second = await controller.createCapsuleDestroyPlan(seeded.capsule.id);
  const secondJob = observed.plan;
  expect(secondJob).toBeDefined();

  const firstFiles = firstJob?.generatedRoot?.files ?? {};
  expect(
    firstFiles["main.tf"]?.match(
      /runtime_input_nonce\s*=\s*"[A-Za-z0-9_-]{43}"/gu,
    ),
  ).toHaveLength(1);
  expect(firstFiles["main.tf"]).not.toContain("runtime_inputs =");
  expect(firstFiles["main.tf"]?.includes(targetArgument)).toBe(hasTarget);
  expect(firstFiles["variables.tf"]).toBeUndefined();
  expect(firstJob?.credentials?.runtimeInputs).toBeUndefined();
  expect(secondJob?.generatedRoot?.files).toEqual(firstFiles);
  expect(runtimeInputMaterializerCalls).toEqual(callsBeforeDestroy);
  expect(
    await store.getSecretBlob(`runtime_input_${seeded.capsule.id}`),
  ).toEqual(materialBeforeDestroy);

  await controller.approveRun(first.planRun.id);
  const destroyed = await controller.createApplyRun({
    planRunId: first.planRun.id,
    expected: applyExpectedGuardFromPlanRun(first.planRun),
  });
  expect(destroyed.applyRun.status).toBe("succeeded");
  expect(observed.destroy?.generatedRoot?.files).toEqual(firstFiles);
  expect(observed.destroy?.credentials?.runtimeInputs).toBeUndefined();
});

/** Replaces the generated-secret slots of the Capsule's current InstallConfig. */
async function declareGeneratedSecrets(
  store: OpenTofuControlStore,
  capsuleId: string,
  bindings: readonly string[],
): Promise<void> {
  const capsule = await store.getCapsule(capsuleId);
  const current = capsule
    ? await store.getInstallConfig(capsule.installConfigId)
    : undefined;
  if (!current) throw new Error("fixture InstallConfig is missing");
  await store.putInstallConfig({
    ...current,
    runtimeBindingMaterialization: {
      contract: "takosumi.runtime-binding-profile/v2",
      generatedSecrets: bindings.map((binding) => ({
        binding,
        bytes: 32 as const,
        encoding: "hex" as const,
      })),
    },
  });
}

test("an upgrade that adds a generated secret applies the existing value unchanged", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const { seeded, controller, observed, compatibilityReportId } =
    await seedFenceModel(store, {
      providerVersion: "4.0.0",
      capsuleId: "cap_fence_carry",
    });
  const first = await controller.createCapsulePlan(
    seeded.capsule.id,
    {},
    { compatibilityReportId },
  );
  const applied = await controller.createApplyRun({
    planRunId: first.planRun.id,
    expected: applyExpectedGuardFromPlanRun(first.planRun),
  });
  expect(applied.applyRun.status).toBe("succeeded");
  const firstValues = observed.apply?.credentials?.runtimeInputs?.[0]?.values;
  expect(firstValues?.ENCRYPTION_KEY).toMatch(/^[0-9a-f]{64}$/u);

  // The app's next source revision asks for one more generated secret.
  await declareGeneratedSecrets(store, seeded.capsule.id, [
    "ENCRYPTION_KEY",
    "WEB_PUSH_KEY",
  ]);
  const second = await controller.createCapsulePlan(
    seeded.capsule.id,
    {},
    { compatibilityReportId },
  );
  expect(second.planRun.status).toBe("succeeded");
  expect(observed.plan?.credentials?.runtimeInputs).toEqual([
    {
      variableName: VARIABLE,
      names: ["ENCRYPTION_KEY", "WEB_PUSH_KEY"],
      values: {},
    },
  ]);
  const reapplied = await controller.createApplyRun({
    planRunId: second.planRun.id,
    expected: applyExpectedGuardFromPlanRun(second.planRun),
  });
  expect(reapplied.applyRun.status).toBe("succeeded");
  const secondValues = observed.apply?.credentials?.runtimeInputs?.[0]?.values;
  expect(Object.keys(secondValues ?? {}).sort()).toEqual([
    "ENCRYPTION_KEY",
    "WEB_PUSH_KEY",
  ]);
  expect(secondValues?.ENCRYPTION_KEY).toBe(firstValues?.ENCRYPTION_KEY);
  expect(secondValues?.WEB_PUSH_KEY).toMatch(/^[0-9a-f]{64}$/u);
  expect(secondValues?.WEB_PUSH_KEY).not.toBe(firstValues?.ENCRYPTION_KEY);
});

test("an unreadable previous generation refuses Plan with its own reason and destroy still completes", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const { seeded, controller, observed, compatibilityReportId } =
    await seedFenceModel(store, {
      providerVersion: "4.0.0",
      capsuleId: "cap_fence_unreadable",
    });
  const create = await controller.createCapsulePlan(
    seeded.capsule.id,
    {},
    { compatibilityReportId },
  );
  const applied = await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  expect(applied.applyRun.status).toBe("succeeded");
  const appliedValues = observed.apply?.credentials?.runtimeInputs?.[0]?.values;
  const ownerRef = `runtime_input_${seeded.capsule.id}`;
  const sealed = await store.getSecretBlob(ownerRef);
  if (!sealed) throw new Error("fixture sealed blob is missing");
  const damaged = { ...sealed, ciphertext: btoa("damaged sealed material") };
  await store.putSecretBlob(damaged);
  await declareGeneratedSecrets(store, seeded.capsule.id, [
    "ENCRYPTION_KEY",
    "WEB_PUSH_KEY",
  ]);

  const refusal = await controller
    .createCapsulePlan(seeded.capsule.id, {}, { compatibilityReportId })
    .catch((error: unknown) => error);
  expect(refusal).toBeInstanceOf(OpenTofuControllerError);
  const controllerError = refusal as OpenTofuControllerError;
  expect(controllerError.code).toBe("failed_precondition");
  expect(controllerError.details).toEqual({
    reason: "runtime_inputs_previous_generation_unreadable",
  });
  expect(controllerError.message).toContain("could not be opened");
  for (const value of Object.values(appliedValues ?? {})) {
    expect(controllerError.message).not.toContain(value);
  }
  // Refused, not replaced: the operator still has the row to recover from.
  expect(await store.getSecretBlob(ownerRef)).toEqual(damaged);

  const destroy = await controller.createCapsuleDestroyPlan(seeded.capsule.id);
  await controller.approveRun(destroy.planRun.id);
  const destroyed = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });
  expect(destroyed.applyRun.status).toBe("succeeded");
  expect(destroyed.capsule?.status).toBe("destroyed");
  expect(observed.destroy?.credentials?.runtimeInputs).toBeUndefined();
  // Retirement deletes the row without opening it.
  expect(await store.getSecretBlob(ownerRef)).toBeUndefined();
});

/**
 * Yurucommu's shape: one generated secret plus a binding-delivered OIDC grant.
 * Its Takoform WorkerVersion declares all five names in
 * `required_sensitive_vars`, and the Host refuses a map whose names differ, so
 * the reviewed plan must carry the whole set — and still no value.
 */
const OIDC_SENSITIVE_VARS = [
  "ENCRYPTION_KEY",
  "TAKOSUMI_ACCOUNTS_CLIENT_ID",
  "TAKOSUMI_ACCOUNTS_ISSUER_URL",
  "TAKOSUMI_ACCOUNTS_OWNER_SUB",
  "TAKOSUMI_ACCOUNTS_REDIRECT_URI",
];

const oidcInstallConfig: InstallConfig = {
  ...installConfig,
  id: "cfg_runtime_input_fence_oidc",
  runtimeBindingMaterialization: {
    contract: "takosumi.runtime-binding-profile/v2",
    generatedSecrets: [
      { binding: "ENCRYPTION_KEY", bytes: 32, encoding: "hex" },
    ],
    oidcClient: {
      issuerBinding: "TAKOSUMI_ACCOUNTS_ISSUER_URL",
      clientIdBinding: "TAKOSUMI_ACCOUNTS_CLIENT_ID",
      ownerSubjectBinding: "TAKOSUMI_ACCOUNTS_OWNER_SUB",
      redirectUriBinding: "TAKOSUMI_ACCOUNTS_REDIRECT_URI",
      callbackPath: "/api/auth/callback/takos",
      scopes: ["openid", "profile", "email"],
    },
  },
};

const fenceOidcClient: RuntimeInputOidcClientSource = {
  async generation() {
    return "sha256:fence-oidc-generation";
  },
  async materialize() {
    return {
      generation: "sha256:fence-oidc-generation",
      values: {
        TAKOSUMI_ACCOUNTS_ISSUER_URL: "https://accounts.takosumi.test",
        TAKOSUMI_ACCOUNTS_CLIENT_ID: "tko_fence_client_identifier_value",
        TAKOSUMI_ACCOUNTS_OWNER_SUB: "tsub_fence_owner_subject_value",
        TAKOSUMI_ACCOUNTS_REDIRECT_URI:
          "https://fence.example.test/api/auth/callback/takos",
      },
    };
  },
};

test("a plan for an OIDC-delivering profile reviews all five names and no value", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const { seeded, controller, observed, compatibilityReportId } =
    await seedFenceModel(store, {
      providerVersion: "4.0.0",
      capsuleId: "cap_fence_oidc",
      installConfig: oidcInstallConfig,
      oidcClient: fenceOidcClient,
    });

  const planned = await controller.createCapsulePlan(
    seeded.capsule.id,
    {},
    { compatibilityReportId },
  );
  expect(planned.planRun.status).toBe("succeeded");
  expect(observed.plan?.credentials?.runtimeInputs).toEqual([
    { variableName: VARIABLE, names: OIDC_SENSITIVE_VARS, values: {} },
  ]);
  // The reviewed plan is value-free in every artifact it carries, including
  // the OIDC half the port supplies only at Apply.
  const planned_json = JSON.stringify(observed.plan);
  for (const fragment of [
    "accounts.takosumi.test",
    "tko_fence_client_identifier_value",
    "tsub_fence_owner_subject_value",
  ]) {
    expect(planned_json).not.toContain(fragment);
  }

  // A destroy plan pins no descriptor at all. Its generated root may carry the
  // value-free destroy nonce, but its provider teardown receives no map and
  // minting material for teardown would widen exposure for no purpose.
  observed.plan = undefined;
  const destroyed = await controller.createCapsuleDestroyPlan(
    seeded.capsule.id,
    { compatibilityReportId },
  );
  // A destructive plan parks for approval; what matters here is that it was
  // planned at all, and that it pinned nothing to mint.
  expect(destroyed.planRun.status).toBe("waiting_approval");
  expect(observed.plan?.credentials?.runtimeInputs).toBeUndefined();
});
