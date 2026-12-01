/**
 * Capsule Run integration tests (Core Specification §19 / §20 / §21
 * / §23).
 *
 * The Workspace-direct model replaced the App/Environment/InstallProfile lanes: a
 * run targets an existing Capsule (seeded via `seedCapsuleModel`), and
 * the controller EMITS the dispatch fields the OpenTofu runner DO consumes.
 * These tests assert, via a recording runner, that an capsule-driven
 * plan/apply/destroy carries `stateScope { workspaceId, capsuleId, environment,
 * generation }` + `sourceArchive { ref, digest }` at the correct
 * generations, that a missing snapshot is a typed `source_sync_required` 409,
 * that a destroy-plan lands waiting_approval, that apply persists state at
 * base+1 and records a StateVersion + Output while marking the Capsule active
 * with a bumped generation, that destroy
 * (after approval) persists at base+1 and marks the Capsule destroyed, that
 * a second plan reads the bumped generation, and the security invariants: a
 * changed/missing SourceSnapshot at apply is failed_precondition and a stale
 * plan (generation moved) is state_generation_mismatch.
 */

import { expect, test } from "bun:test";
import type {
  OpenTofuApplyJob,
  OpenTofuDestroyJob,
  OpenTofuControllerDependencies,
  OpenTofuPlanJob,
  OpenTofuPlanResult,
  OpenTofuRunner,
  ReleaseActivationInput,
  RunExecutionControl,
} from "../../../../core/domains/deploy-control/mod.ts";
import {
  applyExpectedGuardFromPlanRun,
  DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
  OpenTofuControllerError,
  OpenTofuController,
  OpenTofuRunnerExecutionError,
  OpenTofuRunnerInfrastructureError,
} from "../../../../core/domains/deploy-control/mod.ts";
import {
  applyRunBillingCapturePending,
  InMemoryOpenTofuControlStore,
  type OpenTofuControlStore,
  type PlanRunInputs,
  type PreparePlanRunInput,
  type PreparePlanRunResult,
  type RunManagementAuthorityInput,
  type TransitionRunInput,
  type TransitionRunResult,
  type WorkspaceManagement,
  type WorkspaceManagementAuthority,
} from "../../../../core/domains/deploy-control/store.ts";
import {
  type AcquireCapsuleLeaseInput,
  type CapsuleCoordination,
  InMemoryCapsuleCoordination,
  type CapsuleLease,
  capsuleLeaseScope,
  type ReleaseCapsuleLeaseInput,
  type RenewCapsuleLeaseInput,
} from "../../../../core/domains/deploy-control/capsule_lease.ts";
import { ObjectKeyArtifactReferenceAllocator } from "../../../../core/adapters/storage/artifact-references.ts";
import { CloudflareD1OpenTofuControlStore } from "../../../../worker/src/d1_opentofu_store.ts";
import { SourcesService } from "../../../../core/domains/sources/mod.ts";
import {
  CredentialBundle,
  PhaseMintBundle,
} from "../../../../core/adapters/vault/mod.ts";
import { ActivityService } from "../../../../core/domains/activity/mod.ts";
import { InMemoryObservabilitySink } from "../../../../core/domains/observability/mod.ts";
import type {
  ApplyRun,
  ProviderConnection,
  OpenTofuOutputEnvelope,
  PlanRun,
  PlanResourceChange,
  RunnerProfile,
} from "@takosumi/internal/deploy-control-api";
import {
  capsuleRunRuntimeSafetyMatches,
  type CapsuleRunCredentialLedger,
} from "../../../../core/domains/deploy-control/run_credential_context.ts";
import type { Run } from "takosumi-contract/runs";
import type {
  Capsule,
  CapsuleCompatibilityReport,
} from "takosumi-contract/capsules";
import {
  CAPSULE_LIFECYCLE_ACTION_FAILED_ERROR_CODE,
  CAPSULE_LIFECYCLE_COMMAND_CAPABILITY,
  type InstallConfig,
  type InstallConfigLifecycleAction,
} from "takosumi-contract/install-configs";
import type {
  BillingEnforcement,
  ShowbackRater,
} from "takosumi-contract/billing";
import {
  FIXTURE_ARCHIVE_DIGEST,
  FIXTURE_CLOUDFLARE_PROVIDER,
  FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
  fixtureExecutionEvidence,
  seedCapsuleModel,
  seedProviderConnections,
  transitionProviderBindingSetForFixture,
  type SeedCapsuleModelOptions,
  type SeededCapsuleModel,
} from "../../../helpers/deploy-control/model_fixture.ts";
import { SqliteFakeD1 } from "../../../helpers/deploy-control/sqlite_fake_d1.ts";
import type { CapsuleModuleVariableMaterializer } from "../../../../core/domains/deploy-control/module_variable_materializer.ts";
import {
  createRuntimeSecretFileMaterializer,
  RuntimeSecretFileBundle,
  type RuntimeSecretFileMaterializer,
} from "../../../../core/domains/deploy-control/runtime_secret_file_materializer.ts";
import { PlaceholderSecretBoundaryCrypto } from "../../../../core/adapters/secret-store/memory.ts";
import { stableJsonDigest } from "../../../../core/adapters/source/digest.ts";
import { deriveCommittedPostApplyRecoveryProof } from "../../../../core/domains/deploy-control/committed_post_apply_recovery.ts";
import {
  recoverFailedInitialCreateState,
  VERIFIED_RECOVERY_ARTIFACT_FORMAT,
} from "../../../../core/domains/deploy-control/operator_state_recovery.ts";
import type {
  CloudflareWorkerEnv,
  R2Bucket,
} from "../../../../worker/src/bindings.ts";
import { CloudflareContainerOpenTofuRunner } from "../../../../worker/src/container_runner.ts";
import { OpenTofuRunnerObject } from "../../../../worker/src/durable/OpenTofuRunnerObject.ts";
import { createRunnerReleaseActivator } from "../../../../worker/src/release_activator.ts";
import { digestBytes } from "../../../../worker/src/state_crypto.ts";

const PLAN_DIGEST =
  "sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef";
const LOCK_DIGEST =
  "sha256:abcdef0123456789abcdef0123456789abcdef0123456789abcdef0123456789";
const STATE_DIGEST =
  "sha256:fedcba9876543210fedcba9876543210fedcba9876543210fedcba9876543210";
// The fixture archives the snapshot under this object key (snapshotId snap_fixture).
const ARCHIVE_KEY =
  "workspaces/ws_test001/sources/src_fixture/snapshots/snap_fixture/source.tar.zst";
const AWS = "registry.opentofu.org/hashicorp/aws";
const RANDOM_PROVIDER = "registry.opentofu.org/hashicorp/random";
const TLS_PROVIDER = "registry.opentofu.org/hashicorp/tls";
const OPENTOFU_BUILTIN_PROVIDER = "terraform.io/builtin/terraform";
const LEGACY_DESTROY_PROVIDERS = [
  FIXTURE_CLOUDFLARE_PROVIDER,
  RANDOM_PROVIDER,
  TLS_PROVIDER,
] as const;
const LEGACY_DESTROY_REQUIREMENTS = [
  {
    source: FIXTURE_CLOUDFLARE_PROVIDER,
    moduleLocalName: "cloudflare",
    version: "4.47.0",
    allowed: true,
    credentialRequired: true,
  },
  {
    source: RANDOM_PROVIDER,
    moduleLocalName: "random",
    version: "3.6.2",
    allowed: true,
    credentialRequired: true,
  },
  {
    source: TLS_PROVIDER,
    moduleLocalName: "tls",
    version: "4.0.6",
    allowed: true,
    credentialRequired: true,
  },
] as const;
const CLOUDFLARE_MIRROR_EVIDENCE = {
  provider: "registry.opentofu.org/cloudflare/cloudflare",
  mirrored: true,
  installationMethod: "filesystem_mirror",
  attested: true,
  attestationMethod: "forced_filesystem_mirror_init",
  mirrorPath:
    "/opt/opentofu/provider-mirror/registry.opentofu.org/cloudflare/cloudflare",
  installedDigest: `sha256:${"e".repeat(64)}`,
} as const;
const AWS_MIRROR_EVIDENCE = {
  provider: AWS,
  mirrored: true,
  installationMethod: "filesystem_mirror",
  attested: true,
  attestationMethod: "forced_filesystem_mirror_init",
  mirrorPath: "/opt/opentofu/provider-mirror/registry.opentofu.org/hashicorp/aws",
  installedDigest: `sha256:${"e".repeat(64)}`,
} as const;

function providerInstallationForMutation(
  providers: readonly string[],
): readonly {
  readonly provider: string;
  readonly mirrored: true;
  readonly installationMethod: "filesystem_mirror";
  readonly attested: true;
  readonly attestationMethod: "forced_filesystem_mirror_init";
  readonly mirrorPath: string;
  readonly installedDigest: `sha256:${string}`;
}[] {
  return providers
    .filter((provider) => !provider.includes("/builtin/"))
    .map((provider) => ({
      provider,
      mirrored: true as const,
      installationMethod: "filesystem_mirror" as const,
      attested: true as const,
      attestationMethod: "forced_filesystem_mirror_init" as const,
      mirrorPath: `/opt/opentofu/provider-mirror/${provider}`,
      installedDigest: `sha256:${"e".repeat(64)}` as `sha256:${string}`,
    }));
}
const PROVIDER_FREE_COMPATIBILITY_GRAPH = {
  providerPackages: [],
  rootProviderRequirements: [],
} as const;
const CLOUDFLARE_ROOT_COMPATIBILITY_GRAPH = {
  providerPackages: [
    {
      source: "registry.opentofu.org/cloudflare/cloudflare",
      allowed: true,
    },
  ],
  rootProviderRequirements: [
    {
      source: "registry.opentofu.org/cloudflare/cloudflare",
      moduleLocalName: "cloudflare",
    },
  ],
} as const;

function deterministicIds(): (prefix: string) => string {
  let next = 1;
  return (prefix) => `${prefix}_${String(next++).padStart(4, "0")}`;
}

function sequenceNow(start: number): () => number {
  let value = start;
  return () => value++;
}

interface RecordingRunner extends OpenTofuRunner {
  readonly planJobs: OpenTofuPlanJob[];
  readonly applyJobs: OpenTofuApplyJob[];
  readonly destroyJobs: OpenTofuDestroyJob[];
  readonly privateRunFileRefreshes: NonNullable<Parameters<NonNullable<OpenTofuRunner["refreshPrivateRunFiles"]>>[0]>[];
}

function recordingRunner(
  planResult: Partial<OpenTofuPlanResult> = {},
  applyOutputs?: OpenTofuOutputEnvelope,
): RecordingRunner {
  const planJobs: OpenTofuPlanJob[] = [];
  const applyJobs: OpenTofuApplyJob[] = [];
  const destroyJobs: OpenTofuDestroyJob[] = [];
  const privateRunFileRefreshes: RecordingRunner["privateRunFileRefreshes"] = [];
  return {
    planJobs,
    applyJobs,
    destroyJobs,
    privateRunFileRefreshes,
    assertPrivateRunFileRefreshCapability: async () => {},
    refreshPrivateRunFiles: async (update) => {
      privateRunFileRefreshes.push(update);
    },
    plan: (job) => {
      planJobs.push(job);
      return Promise.resolve({
        planDigest: PLAN_DIGEST,
        planArtifact: {
          kind: "runner-local",
          ref: "runner-local://plan/tfplan",
          digest: PLAN_DIGEST,
          contentType: "application/vnd.opentofu.plan",
        },
        providerLockDigest: LOCK_DIGEST,
        requiredProviders: ["registry.opentofu.org/cloudflare/cloudflare"],
        providerInstallation: providerInstallationForMutation(
          job.planRun.requiredProviders,
        ),
        ...planResult,
      });
    },
    apply: (job) => {
      applyJobs.push(job);
      return Promise.resolve({
        // `launch_url` and `bucket_name` are ordinary non-sensitive Outputs
        // that flow to the public projection only when explicitly allowlisted.
        // `admin_token` is
        // sensitive-flagged: it must appear in NEITHER projection (invariants
        // 11/12).
        outputs: applyOutputs ?? {
          launch_url: { sensitive: false, value: "https://x.example" },
          public_url: { sensitive: false, value: "https://public.example" },
          public_status: { sensitive: false, value: "sk-output-raw-token" },
          bucket_name: { sensitive: false, value: "my-bucket" },
          admin_token: { sensitive: true, value: "super-secret-token" },
        },
        stateDigest: STATE_DIGEST,
        providerInstallation: providerInstallationForMutation(
          job.planRun.requiredProviders,
        ),
        rawOutputRef: job.rawOutputRef,
        executionEvidence: fixtureExecutionEvidence(job, "apply"),
      });
    },
    destroy: (job) => {
      destroyJobs.push(job);
      return Promise.resolve({
        stateDigest: STATE_DIGEST,
        providerInstallation: providerInstallationForMutation(
          job.planRun.requiredProviders,
        ),
        executionEvidence: fixtureExecutionEvidence(job, "destroy"),
      });
    },
  };
}

function controllerWith(
  store: OpenTofuControlStore,
  runner: OpenTofuRunner,
  overrides: Partial<OpenTofuControllerDependencies> = {},
): OpenTofuController {
  return new OpenTofuController({
    store,
    runner,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    vault: fakeProviderVault() as never,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: sequenceNow(1),
    newId: deterministicIds(),
    ...overrides,
  });
}

class HangingRunnerProfileSeedStore extends InMemoryOpenTofuControlStore {
  override putRunnerProfile(profile: RunnerProfile): Promise<RunnerProfile> {
    void profile;
    return new Promise(() => {
      // Intentionally pending: plan/apply hot paths use the controller's
      // configured runner profile snapshot instead of waiting for seed writes.
    });
  }
}

class RejectingApplyHeartbeatStore extends InMemoryOpenTofuControlStore {
  rejectApplyHeartbeat = false;

  override async transitionRun(
    input: TransitionRunInput,
  ): Promise<TransitionRunResult> {
    if (
      this.rejectApplyHeartbeat &&
      input.kind === "apply" &&
      input.expectFrom.includes("running") &&
      input.expectLeaseToken !== undefined &&
      input.run.status === "running" &&
      input.setLeaseToken === undefined &&
      input.clearLeaseToken !== true
    ) {
      return {
        won: false,
        run: await this.getApplyRun(input.id),
      };
    }
    return await super.transitionRun(input);
  }
}

class FailingNthInstallConfigReadStore extends InMemoryOpenTofuControlStore {
  installConfigReads = 0;
  failAtInstallConfigRead: number | undefined;

  override getInstallConfig(id: string): Promise<InstallConfig | undefined> {
    this.installConfigReads += 1;
    if (this.installConfigReads === this.failAtInstallConfigRead) {
      return Promise.reject(
        new Error("injected value-free retirement intent resolution failure"),
      );
    }
    return super.getInstallConfig(id);
  }

  armInstallConfigReadFailure(read: number): void {
    this.installConfigReads = 0;
    this.failAtInstallConfigRead = read;
  }
}

class LegacyFlatCompatibilityReportReadStore extends InMemoryOpenTofuControlStore {
  failCompatibilityReportReads = false;

  override getCapsuleCompatibilityReport(
    id: string,
  ): Promise<CapsuleCompatibilityReport | undefined> {
    if (this.failCompatibilityReportReads) {
      return Promise.reject(
        new TypeError(
          "stored Capsule compatibility provider graph must be an object",
        ),
      );
    }
    return super.getCapsuleCompatibilityReport(id);
  }
}

class CapsuleStateMutationOnReadStore extends InMemoryOpenTofuControlStore {
  private capsuleReads = 0;
  private mutationRead: number | undefined;
  private mutation: Partial<Capsule> | undefined;

  armCapsuleMutation(read: number, mutation: Partial<Capsule>): void {
    this.capsuleReads = 0;
    this.mutationRead = read;
    this.mutation = mutation;
  }

  override async getCapsule(id: string): Promise<Capsule | undefined> {
    const capsule = await super.getCapsule(id);
    this.capsuleReads += 1;
    if (
      capsule &&
      this.mutation &&
      this.mutationRead === this.capsuleReads
    ) {
      await super.putCapsule({ ...capsule, ...this.mutation });
      return await super.getCapsule(id);
    }
    return capsule;
  }
}

async function expectWithin<T>(
  work: Promise<T>,
  timeoutMs: number,
): Promise<T> {
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error(`timed out after ${timeoutMs}ms`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timeout !== undefined) clearTimeout(timeout);
  }
}

function deferredSignal(): {
  readonly promise: Promise<void>;
  resolve(): void;
} {
  let resolve!: () => void;
  const promise = new Promise<void>((accepted) => {
    resolve = accepted;
  });
  return { promise, resolve };
}

/** Makes the fixed Plan-creation deadline deterministic without a 25s sleep. */
function capturedPlanCreationDeadlines(): {
  fireLatest(): void;
  restore(): void;
} {
  const realSetTimeout = globalThis.setTimeout;
  const deadlines: Array<() => void> = [];
  globalThis.setTimeout = ((
    callback: TimerHandler,
    milliseconds?: number,
    ...args: unknown[]
  ) => {
    if (milliseconds !== 25_000) {
      return realSetTimeout(callback, milliseconds, ...args);
    }
    if (typeof callback !== "function") {
      throw new TypeError("Plan creation deadline callback must be callable");
    }
    deadlines.push(() => callback(...args));
    // The production callback is fired explicitly by the test. The real handle
    // lets the production finally block keep clearing its own timer unchanged.
    return realSetTimeout(() => undefined, 60_000);
  }) as typeof globalThis.setTimeout;
  return {
    fireLatest() {
      const deadline = deadlines.at(-1);
      if (!deadline) throw new Error("Plan creation deadline was not armed");
      deadline();
    },
    restore() {
      globalThis.setTimeout = realSetTimeout;
    },
  };
}

async function flushMicrotasks(): Promise<void> {
  for (let index = 0; index < 16; index += 1) await Promise.resolve();
}

function observingCapsuleCoordination(now: () => number): {
  readonly coordination: CapsuleCoordination;
  readonly renewCalls: () => number;
  readonly renewedScopes: () => readonly string[];
} {
  const inner = new InMemoryCapsuleCoordination({ now });
  let renewCalls = 0;
  const renewedScopes: string[] = [];
  return {
    coordination: {
      acquireLease: (input: AcquireCapsuleLeaseInput) =>
        inner.acquireLease(input),
      releaseLease: (input: ReleaseCapsuleLeaseInput) =>
        inner.releaseLease(input),
      renewLease: (input: RenewCapsuleLeaseInput): Promise<CapsuleLease> => {
        renewCalls += 1;
        renewedScopes.push(input.scope);
        return inner.renewLease(input);
      },
    },
    renewCalls: () => renewCalls,
    renewedScopes: () => renewedScopes,
  };
}

async function waitForRenewedApplyHeartbeat(input: {
  readonly store: OpenTofuControlStore;
  readonly applyRunId: string;
  readonly initialHeartbeat: number;
  readonly renewCalls: () => number;
  readonly initialRenewCalls?: number;
}): Promise<number> {
  return await expectWithin(
    (async () => {
      while (true) {
        const heartbeat =
          (await input.store.getApplyRun(input.applyRunId))?.heartbeatAt ?? 0;
        if (
          heartbeat > input.initialHeartbeat &&
          input.renewCalls() > (input.initialRenewCalls ?? 0)
        ) {
          return heartbeat;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
    })(),
    1_000,
  );
}

function multiProviderRunnerProfile(
  providers: readonly string[] = [
    "registry.opentofu.org/cloudflare/cloudflare",
    "registry.opentofu.org/hashicorp/aws",
  ],
): RunnerProfile {
  return {
    id: "multi-provider-mirror-test",
    name: "Multi-provider mirror test",
    substrate: "cloudflare-containers",
    executorId: DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
    lifecycle: { state: "active" },
    availability: { state: "available" },
    allowedProviders: providers,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    requireProviderBindings: true,
    stateBackend: { kind: "operator-managed", ref: "r2://state" },
    networkPolicy: { mode: "operator-managed" },
    secretExposurePolicy: {
      providerCredentials: "runner-only",
      tenantWorkerOperatorSecrets: "forbidden",
      redactLogs: true,
      blockSensitiveOutputs: true,
    },
    createdAt: 1,
  };
}

function activityRecorderFor(store: OpenTofuControlStore): ActivityService {
  let nextId = 1;
  let nextMs = Date.parse("2026-06-07T00:00:00.000Z");
  return new ActivityService({
    store,
    newId: (prefix) => `${prefix}_test_${String(nextId++).padStart(4, "0")}`,
    now: () => new Date(nextMs++),
  });
}

function fakeProviderVault() {
  const evidenceForEntry = (entry: {
    readonly provider: string;
    readonly connectionId: string;
  }) => ({
    provider: canonicalProviderForFixture(entry.provider),
    connectionId: entry.connectionId,
    temporary: true,
    ttlEnforced: true,
  });
  const envForEntry = (entry: {
    readonly provider: string;
    readonly connectionId: string;
  }) => {
    const shortName = providerShortNameForFixture(entry.provider);
    if (shortName === "aws") {
      return {
        AWS_ACCESS_KEY_ID: "fixture-provider-token",
        AWS_SECRET_ACCESS_KEY: "fixture-provider-token",
        AWS_SESSION_TOKEN: "fixture-provider-token",
      };
    }
    if (shortName === "cloudflare") {
      return { CLOUDFLARE_API_TOKEN: "fixture-provider-token" };
    }
    return { [`${shortName.toUpperCase()}_TOKEN`]: "fixture-provider-token" };
  };
  return {
    register: () => Promise.reject(new Error("not used")),
    test: () => Promise.resolve({ status: "verified" }),
    revoke: () => Promise.resolve(true),
    mint: () =>
      Promise.resolve(
        new CredentialBundle(
          { CLOUDFLARE_API_TOKEN: "fixture-provider-token" },
          [],
          [
            {
              provider: "registry.opentofu.org/cloudflare/cloudflare",
              connectionId: "fixture",
              temporary: true,
              ttlEnforced: true,
            },
          ],
        ),
      ),
    mintForPhase: () =>
      Promise.resolve(
        new PhaseMintBundle(
          { env: { CLOUDFLARE_API_TOKEN: "fixture-provider-token" } },
          [],
          [
            {
              provider: "registry.opentofu.org/cloudflare/cloudflare",
              connectionId: "fixture",
              temporary: true,
              ttlEnforced: true,
            },
          ],
        ),
      ),
    mintForCapsuleProviderBindings: (
      _workspaceId: string,
      entries: readonly { provider: string; connectionId: string }[] = [],
    ) => {
      const resolvedEntries =
        entries.length > 0
          ? entries
          : [
              {
                provider: "registry.opentofu.org/cloudflare/cloudflare",
                connectionId: "fixture",
              },
            ];
      const env = Object.assign({}, ...resolvedEntries.map(envForEntry));
      const evidence = resolvedEntries.map(evidenceForEntry);
      return Promise.resolve(new PhaseMintBundle({ env }, [], evidence));
    },
  };
}

function canonicalProviderForFixture(provider: string): string {
  if (provider === "aws" || provider.includes("hashicorp/aws")) {
    return "registry.opentofu.org/hashicorp/aws";
  }
  if (provider === "cloudflare" || provider.includes("cloudflare/cloudflare")) {
    return "registry.opentofu.org/cloudflare/cloudflare";
  }
  return provider;
}

function providerShortNameForFixture(provider: string): string {
  if (provider === "aws" || provider.includes("hashicorp/aws")) return "aws";
  if (provider === "cloudflare" || provider.includes("cloudflare/cloudflare")) {
    return "cloudflare";
  }
  return (
    provider
      .split("/")
      .pop()
      ?.replace(/[^A-Za-z0-9_]/g, "_") ?? provider
  );
}

async function putConnectionWithProviderEnv(
  store: OpenTofuControlStore,
  conn: ProviderConnection,
): Promise<void> {
  if (!conn.workspaceId) {
    throw new Error(
      "putConnectionWithProviderEnv only seeds Workspace-scoped secret Provider Connections; global operator credentials must not become bindable Provider Connections",
    );
  }
  // After the credential-model collapse the connection IS the resolver record,
  // so enrich it with the required providerSource/materialization fields and
  // store the single unified row (no separate ProviderEnv).
  const connection: ProviderConnection = {
    ...conn,
    providerSource:
      conn.providerSource ?? canonicalProviderForFixture(conn.provider),
    materialization: conn.materialization ?? "secret",
    envNames: conn.envNames ?? [],
  };
  await store.putConnection(connection);
}

function cloudflareConnection(
  id: string,
  workspaceId = "ws_test001",
): ProviderConnection {
  return {
    id,
    workspaceId,
    scope: "workspace",
    provider: "registry.opentofu.org/cloudflare/cloudflare",
    providerSource: "registry.opentofu.org/cloudflare/cloudflare",
    kind: "cloudflare_api_token",
    materialization: "secret",
    status: "verified",
    envNames: ["CLOUDFLARE_API_TOKEN"],
    createdAt: "2026-06-07T00:00:00.000Z",
    updatedAt: "2026-06-07T00:00:00.000Z",
  };
}

function cloudflareModuleInputDefaults(input: {
  readonly accountId: string;
  readonly providerBaseUrl?: string;
  readonly workersSubdomain?: string;
  readonly zoneId?: string;
}) {
  return {
    cloudflare_account_id: input.accountId,
    account_id: input.accountId,
    ...(input.providerBaseUrl
      ? { cloudflare_api_base_url: input.providerBaseUrl }
      : {}),
    ...(input.workersSubdomain
      ? {
          cloudflare_workers_subdomain: input.workersSubdomain,
          workersSubdomain: input.workersSubdomain,
        }
      : {}),
    ...(input.zoneId ? { cloudflare_route_zone_id: input.zoneId } : {}),
    cloudflare: {
      account_id: input.accountId,
      ...(input.providerBaseUrl ? { api_base_url: input.providerBaseUrl } : {}),
      ...(input.workersSubdomain
        ? { workers_subdomain: input.workersSubdomain }
        : {}),
    },
    enable_cloudflare_resources: true,
    enable_cloudflare_worker_script: true,
  };
}

function countingProviderVault() {
  let mintCount = 0;
  const vault = {
    register: () => Promise.reject(new Error("not used")),
    test: () => Promise.resolve({ status: "verified" }),
    revoke: () => Promise.resolve(true),
    mint: () => {
      mintCount += 1;
      return Promise.resolve(
        new CredentialBundle(
          { CLOUDFLARE_API_TOKEN: "fixture-provider-token" },
          [],
          [
            {
              provider: "registry.opentofu.org/cloudflare/cloudflare",
              connectionId: "fixture",
              temporary: true,
              ttlEnforced: true,
            },
          ],
        ),
      );
    },
    mintForPhase: () => {
      mintCount += 1;
      return Promise.resolve(
        new PhaseMintBundle(
          { env: { CLOUDFLARE_API_TOKEN: "fixture-provider-token" } },
          [],
          [
            {
              provider: "registry.opentofu.org/cloudflare/cloudflare",
              connectionId: "fixture",
              temporary: true,
              ttlEnforced: true,
            },
          ],
        ),
      );
    },
    mintForCapsuleProviderBindings: (
      _workspaceId: string,
      entries: readonly { provider: string; connectionId: string }[],
    ) => {
      mintCount += 1;
      return Promise.resolve(
        new PhaseMintBundle(
          {
            env: {
              CLOUDFLARE_API_TOKEN: "fixture-provider-token",
            },
          },
          [],
          entries.map((entry) => ({
            provider: entry.provider,
            connectionId: entry.connectionId,
            temporary: true,
            ttlEnforced: true,
          })),
        ),
      );
    },
  };
  return {
    vault,
    get mintCount() {
      return mintCount;
    },
  };
}

/**
 * Seeds the Workspace-direct Capsule model and returns a wired controller +
 * runner. Defaults to a `preview` environment so the no-approval apply path is
 * exercised; pass `environment: "production"` to land plans waiting_approval.
 */
async function seededController(
  options: SeedCapsuleModelOptions = {},
  controllerOverrides: Partial<OpenTofuControllerDependencies> = {},
): Promise<{
  store: OpenTofuControlStore;
  runner: RecordingRunner;
  controller: OpenTofuController;
}> {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    ...options,
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
    ...controllerOverrides,
  });
  return { store, runner, controller };
}

async function seedRunnableCapsuleModel(
  store: OpenTofuControlStore,
  options: SeedCapsuleModelOptions = {},
) {
  const requiredProviders = options.requiredProviders ?? [
    FIXTURE_CLOUDFLARE_PROVIDER,
  ];
  const seeded = await seedCapsuleModel(store, {
    workspaceId: options.workspaceId ?? "ws_test001",
    capsuleId: options.capsuleId ?? "cap_fixture1",
    ...options,
    requiredProviders,
  });
  if (
    options.installConfig?.installExperience?.projections?.some(
      (projection) => projection.kind === "oidc_client",
    )
  ) {
    await pinOidcRepositoryManifest(store, seeded.snapshot);
  }
  await seedProviderConnections(store, seeded.capsule, { requiredProviders });
  return seeded;
}

function lifecycleInstallConfig(
  actions: readonly Omit<
    InstallConfigLifecycleAction,
    "apiVersion" | "kind" | "runnerCapability"
  >[],
): Partial<InstallConfig> {
  const lifecycleActions: readonly InstallConfigLifecycleAction[] = actions.map(
    (action) => ({
      apiVersion: "takosumi.dev/v1alpha1",
      kind: "command",
      runnerCapability: CAPSULE_LIFECYCLE_COMMAND_CAPABILITY,
      ...action,
    }),
  );
  return {
    lifecycleActions,
    policy: {
      lifecycleActions: {
        allowedExecutors: [
          ...new Set(actions.map((action) => action.executor)),
        ],
        allowedRunnerCapabilities: [CAPSULE_LIFECYCLE_COMMAND_CAPABILITY],
        ...(actions.some((action) => action.useProviderCredentials === true)
          ? { allowProviderCredentials: true }
          : {}),
      },
    },
  };
}

const RUNTIME_SECRET_PROFILE = {
  contract: "takosumi.runtime-binding-profile/v1",
  runtimeSecretFile: {
    contract: "takosumi.runtime-secret-file/v1",
    envName: "TAKOS_RUNTIME_SECRETS_FILE",
    fileName: "takos-runtime-secrets.json",
    mode: 0o600,
    values: [
      {
        kind: "random",
        name: "ONLY_SECRET",
        bytes: 32,
        encoding: "hex",
      },
    ],
  },
} as const;

function runtimeSecretLifecycleInstallConfig(): Partial<InstallConfig> {
  return {
    ...lifecycleInstallConfig([
      {
        id: "activate",
        phase: "post_apply",
        executor: "runner",
        command: ["bun", "run", "app:activate"],
      },
    ]),
    runtimeBindingMaterialization: RUNTIME_SECRET_PROFILE,
  };
}

const OIDC_REPOSITORY_INSTALL_UX_DIGEST = `sha256:${"a".repeat(64)}`;

async function pinOidcRepositoryManifest(
  store: OpenTofuControlStore,
  snapshot: SeededCapsuleModel["snapshot"],
): Promise<void> {
  await store.putSourceSnapshot({
    ...snapshot,
    repositoryManifest: {
      status: "present",
      digest: OIDC_REPOSITORY_INSTALL_UX_DIGEST,
      document: {
        apiVersion: "takosumi.com/v2.2",
        kind: "Repository",
        install: { modules: { ".": { inputs: [] } } },
      },
    },
  });
}

function oidcMaterializedInstallConfig(): Partial<InstallConfig> {
  return {
    workspaceId: "ws_test001",
    internal: {
      reason: "per_install_overrides",
      sourceSnapshotId: "snap_fixture",
      repositoryInstallUxDigest: OIDC_REPOSITORY_INSTALL_UX_DIGEST,
    },
    variableMapping: { public_url: "https://staging.example.test" },
    installExperience: {
      projections: [
        { kind: "public_endpoint", variables: { url: "public_url" } },
        {
          kind: "oidc_client",
          variables: {
            accountsUrl: "takosumi_accounts_url",
            issuerUrl: "takosumi_accounts_issuer_url",
            clientId: "takosumi_accounts_client_id",
            redirectUri: "takosumi_accounts_redirect_uri",
          },
          callbackPath: "/auth/oidc/callback",
          scopes: ["openid", "profile"],
        },
      ],
      repositoryInstallUx: { status: "accepted" },
    },
    policy: {
      repositoryInstallUx: {
        allowedInterfacePermissions: [],
        allowedOidcScopes: ["openid", "profile"],
      },
    },
  };
}

async function fixtureOidcActivationDigest(input: {
  readonly capsule: { readonly id: string; readonly workspaceId: string };
  readonly installConfig: InstallConfig;
  readonly capsuleExecutionAuthorityEpoch?: number;
}): Promise<string> {
  return await stableJsonDigest({
    contract: "fixture.accounts-oidc-activation/v1",
    workspaceId: input.capsule.workspaceId,
    capsuleId: input.capsule.id,
    executionAuthorityEpoch: input.capsuleExecutionAuthorityEpoch ?? 1,
    installConfigDigest: await stableJsonDigest(input.installConfig),
  });
}

function fixtureAuthorityBoundModuleVariableMaterializer(
  observations: {
    readonly phases?: string[];
    readonly epochs?: Array<number | undefined>;
    readonly registeredActivationDigests?: string[];
  } = {},
): CapsuleModuleVariableMaterializer {
  const variables = {
    takosumi_accounts_url: "https://app.takosumi.com",
    takosumi_accounts_issuer_url: "https://app.takosumi.com",
    takosumi_accounts_client_id: "tko_public_client",
    takosumi_accounts_redirect_uri:
      "https://staging.example.test/auth/oidc/callback",
  } as const;
  return {
    async materialize(input) {
      observations.phases?.push(input.phase);
      observations.epochs?.push(input.capsuleExecutionAuthorityEpoch);
      const activationDigest = await fixtureOidcActivationDigest(input);
      if (input.phase === "apply") {
        observations.registeredActivationDigests?.push(activationDigest);
      }
      return {
        digest: await stableJsonDigest({
          contract: "fixture.repository-accounts-oidc-variables/v1",
          activationDigest,
          variables,
        }),
        variables,
      };
    },
    async retire() {},
  };
}

function fakeRuntimeSecretFileBundle(): RuntimeSecretFileBundle {
  return new RuntimeSecretFileBundle({
    contract: "takosumi.runner-runtime-secret-files/v1",
    profileDigest: `sha256:${"a".repeat(64)}`,
    files: [
      {
        path: "takos-runtime-secrets.json",
        mode: 0o600,
        content: '{"ONLY_SECRET":"fixture-secret-value"}\n',
        envName: "TAKOS_RUNTIME_SECRETS_FILE",
        secretNames: ["ONLY_SECRET"],
      },
    ],
  });
}

async function failedFirstApplyScenario(
  actions: readonly Omit<
    InstallConfigLifecycleAction,
    "apiVersion" | "kind" | "runnerCapability"
  >[],
  controllerOverrides: Partial<OpenTofuControllerDependencies> = {},
): Promise<{
  readonly store: OpenTofuControlStore;
  readonly runner: RecordingRunner;
  readonly controller: OpenTofuController;
  readonly activations: ReleaseActivationInput[];
  readonly failedCreateApplyId: string;
}> {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  runner.apply = async (job) => {
    runner.applyJobs.push(job);
    return {
      providerExecutionFailure: {
        kind: "provider_execution_failed" as const,
        statePersistence: "persisted" as const,
      },
      stateDigest: STATE_DIGEST,
      providerInstallation: providerInstallationForMutation(
        job.planRun.requiredProviders,
      ),
      rawOutputRef: job.rawOutputRef,
      executionEvidence: fixtureExecutionEvidence(job, "apply", {
        outcome: "provider_failed_state_persisted",
      }),
    };
  };
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig(actions),
  });
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    releaseActivator: {
      activate: (input) => {
        activations.push(input);
        return Promise.resolve({ status: "succeeded" as const });
      },
    },
    ...controllerOverrides,
  });
  const create = await controller.createCapsulePlan("cap_fixture1");
  const createApply = await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  expect(createApply.applyRun.status).toBe("failed");
  return {
    store,
    runner,
    controller,
    activations,
    failedCreateApplyId: createApply.applyRun.id,
  };
}

class RecoveryRunProjectionStore extends InMemoryOpenTofuControlStore {
  recoveryRunProjection: ((run: Run | undefined) => Run | undefined) | undefined;

  override async getStateRecoveryRun(id: string): Promise<Run | undefined> {
    const run = await super.getStateRecoveryRun(id);
    return this.recoveryRunProjection
      ? this.recoveryRunProjection(run)
      : run;
  }
}

type RecoveryLifecycleActionInput = Omit<
  Extract<InstallConfigLifecycleAction, { readonly kind: "command" }>,
  "apiVersion" | "kind" | "runnerCapability"
>;

async function recoveredFailedInitialCreateScenario(
  actions: readonly RecoveryLifecycleActionInput[],
  options: {
    readonly providerApplySucceeded?: boolean | "ambiguous";
    readonly postApplyDispatched?: boolean;
  } = {},
): Promise<{
  readonly store: RecoveryRunProjectionStore;
  readonly runner: RecordingRunner;
  readonly controller: OpenTofuController;
  readonly failedApplyId: string;
  readonly recoveredStateVersionId: string;
  readonly recoveryRunId: string;
}> {
  const store = new RecoveryRunProjectionStore();
  const runner = recordingRunner();
  runner.apply = async (job) => {
    runner.applyJobs.push(job);
    return {
      providerExecutionFailure: {
        kind: "provider_execution_failed" as const,
        statePersistence: "unavailable" as const,
        errorCode: "apply_failed",
      },
      diagnostics: [
        { severity: "warning", message: "provider failed after dispatch" },
      ],
    };
  };
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig(actions),
  });
  const controller = controllerWith(store, runner);
  const create = await controller.createCapsulePlan("cap_fixture1");
  const failedResponse = await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  expect(failedResponse.applyRun.status).toBe("failed");
  expect(failedResponse.applyRun.stateVersionId).toBeUndefined();
  expect(failedResponse.applyRun.outputId).toBeUndefined();
  expect(failedResponse.capsule).toMatchObject({
    status: "error",
    currentStateGeneration: 0,
  });

  const failedApply = (await store.getApplyRun(failedResponse.applyRun.id))!;
  const auditEvents = failedApply.auditEvents.map((event) => {
    if (event.type !== "apply.failed") return event;
    const { providerApplySucceeded: _providerApplySucceeded, ...data } =
      event.data ?? {};
    return {
      ...event,
      data: {
        ...data,
        providerDispatched: true,
        ...(options.providerApplySucceeded === "ambiguous"
          ? {}
          : {
              providerApplySucceeded:
                options.providerApplySucceeded ?? false,
            }),
        ...(options.postApplyDispatched
          ? { lifecycleActionDispatched: true }
          : {}),
      },
    };
  });
  await store.putApplyRun({ ...failedApply, auditEvents });
  const originalFailedApply = (await store.getApplyRun(failedApply.id))!;
  expect(originalFailedApply.auditEvents).toContainEqual(
    expect.objectContaining({
      type: "apply.failed",
      data: expect.objectContaining({
        providerDispatched: true,
        statePersistence: "unavailable",
        ...(options.providerApplySucceeded === "ambiguous"
          ? {}
          : {
              providerApplySucceeded:
                options.providerApplySucceeded ?? false,
            }),
      }),
    }),
  );
  if (options.providerApplySucceeded === "ambiguous") {
    const failedEvidence = originalFailedApply.auditEvents.find(
      (event) => event.type === "apply.failed",
    );
    expect(failedEvidence?.data).not.toHaveProperty(
      "providerApplySucceeded",
    );
  }

  const recoveryRunId = "run_recovery_fixture1";
  const artifact = {
    format: VERIFIED_RECOVERY_ARTIFACT_FORMAT,
    immutable: true as const,
    adapterAllocated: true as const,
    readbackVerified: true as const,
    workspaceId: "ws_test001",
    capsuleId: "cap_fixture1",
    environment: "preview",
    generation: 1 as const,
    recoveryRunId,
    stateRef: "workspaces/ws_test001/state-versions/00000001.tfstate.enc",
    encryptedDigest: `sha256:${"b".repeat(64)}` as const,
    plaintextSha256: STATE_DIGEST as `sha256:${string}`,
    evidenceDigest: `sha256:${"c".repeat(64)}` as const,
  };
  const recovered = await recoverFailedInitialCreateState({
    store,
    verifier: { verify: async () => artifact },
    artifactHandle: "opaque-recovery-handle",
    failedApplyRunId: failedApply.id,
    recoveryRunId,
    createdBy: "operator_test",
    now: "2026-09-30T00:00:00.000Z",
  });
  expect(recovered.status).toBe("committed");
  if (recovered.status !== "committed") {
    throw new Error("recovery fixture did not commit verified state");
  }
  expect(recovered.stateVersion.createdByRunId).toBe(recoveryRunId);
  expect(recovered.stateVersion.generation).toBe(1);
  expect(recovered.capsule.currentOutputId).toBeUndefined();
  expect((await store.getApplyRun(failedApply.id))?.status).toBe("failed");
  expect((await store.getApplyRun(failedApply.id))?.stateVersionId).toBeUndefined();
  expect((await store.getApplyRun(failedApply.id))?.outputId).toBeUndefined();
  expect((await store.getStateRecoveryRun(recoveryRunId))?.executionEvidence)
    .toBeUndefined();

  return {
    store,
    runner,
    controller,
    failedApplyId: failedApply.id,
    recoveredStateVersionId: recovered.stateVersion.id,
    recoveryRunId,
  };
}

test("an opaque app_deployment Output does not rebind provider credentials", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const appDeployment = {
    name: "takos-office",
    compute: {
      web: {
        kind: "worker",
        consume: [
          {
            publication: "storage.object",
            request: { scopes: ["files:read", "files:write"] },
            inject: {
              env: {
                url: "OBJECT_STORAGE_API_URL",
                token: "OBJECT_STORAGE_ACCESS_TOKEN",
              },
            },
          },
        ],
      },
    },
  } as const;
  const runner = recordingRunner({
    plannedOutputs: {
      app_deployment: { sensitive: false, value: appDeployment },
    },
  });
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      outputAllowlist: {
        app_deployment: {
          from: "app_deployment",
          type: "json",
          required: true,
        },
      },
    },
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.status).toBe("succeeded");
  expect(runner.planJobs).toHaveLength(1);
  const credentials = runner.planJobs[0]!.credentials;
  const env =
    credentials && "env" in credentials ? credentials.env : credentials;
  expect(env).not.toHaveProperty("TF_VAR_object_storage_api_url");
  expect(env).not.toHaveProperty("TF_VAR_object_storage_key_prefix");
  expect(env).not.toHaveProperty("TF_VAR_object_storage_access_token");
});

test("capsule plan dispatch carries sourceArchive + stateScope at the current generation", async () => {
  const { runner, controller } = await seededController();

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.status).toEqual("succeeded");
  expect(planRun.sourceSnapshotId).toEqual("snap_fixture");
  expect(planRun.capsuleContext).toEqual({
    workspaceId: "ws_test001",
    capsuleId: "cap_fixture1",
    capsuleId: "cap_fixture1",
    environment: "preview",
  });
  // First plan: no prior StateVersion -> base generation 0.
  expect(planRun.baseStateGeneration).toEqual(0);

  expect(runner.planJobs).toHaveLength(1);
  const job = runner.planJobs[0]!;
  expect(job.sourceArchive).toEqual({
    ref: ARCHIVE_KEY,
    digest: FIXTURE_ARCHIVE_DIGEST,
  });
  // Plan restores against the CURRENT generation (0).
  expect(job.stateScope).toMatchObject({
    workspaceId: "ws_test001",
    environment: "preview",
    generation: 0,
    subject: { kind: "capsule", id: "cap_fixture1" },
  });
  expect(job.template).toBeUndefined();
  expect(job.generatedRoot?.files["main.tf"]).toContain('module "child"');
  expect(job.generatedRoot?.files["main.tf"]).toContain('source = "./module"');
  expect(job.generatedRoot?.files["versions.tf"]).toContain(
    "required_providers",
  );

  // The unified Run facade projects the capsule context.
  const run = await controller.getRun(planRun.id);
  expect(run.capsuleId).toEqual("cap_fixture1");
  expect(run.environment).toEqual("preview");
  expect(run.sourceSnapshotId).toEqual("snap_fixture");
  expect(run.baseStateGeneration).toEqual(0);
});

test("private Run file grants are minted only for winning capsule Plan, Apply, and Destroy leases", async () => {
  const mints: Array<{
    scope: { workspaceId: string; capsuleId: string; environment: string; slot: string };
    authority: { runId: string; executionAuthorityEpoch: number; leaseToken: string };
    operations: readonly string[];
    expiresAt: number;
  }> = [];
  const { store, runner, controller } = await seededController(
    {
      installConfig: {
        privateRunFiles: [
          { slot: "worker-state", whenCredentialRecipe: { id: "generic-env", authMode: "env" } },
          { slot: "other-mode", whenCredentialRecipe: { id: "generic-env", authMode: "other" } },
          { slot: "other-recipe", whenCredentialRecipe: { id: "other-recipe", authMode: "env" } },
        ],
      },
    },
    {
      privateRunFileGrantMinter: {
        mint: async (input) => {
          mints.push(input);
          return {
            endpoint: "http://core.internal/internal/private-run-files/v1",
            grant: `opaque-grant-for-${input.authority.runId}`,
          };
        },
      },
    },
  );

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(runner.planJobs[0]?.privateRunFiles).toEqual([{
    slot: "worker-state",
    endpoint: "http://core.internal/internal/private-run-files/v1",
    grant: `opaque-grant-for-${planRun.id}`,
  }]);
  const planInputs = await store.getPlanRunInputs(planRun.id);
  expect(planInputs?.privateRunFileSlots).toEqual([{ slot: "worker-state" }]);
  expect(JSON.stringify(planInputs)).not.toContain("opaque-grant");

  const apply = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  await controller.runQueuedApply(apply.applyRun.id);
  expect(runner.applyJobs[0]?.privateRunFiles).toEqual([{
    slot: "worker-state",
    endpoint: "http://core.internal/internal/private-run-files/v1",
    grant: `opaque-grant-for-${apply.applyRun.id}`,
  }]);

  const destroyPlan = await controller.createCapsuleDestroyPlan("cap_fixture1");
  expect(runner.planJobs[1]?.privateRunFiles).toEqual([{
    slot: "worker-state",
    endpoint: "http://core.internal/internal/private-run-files/v1",
    grant: `opaque-grant-for-${destroyPlan.planRun.id}`,
  }]);
  await controller.approveRun(destroyPlan.planRun.id);
  const destroyApply = await controller.createApplyRun({
    planRunId: destroyPlan.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroyPlan.planRun),
  });
  await controller.runQueuedApply(destroyApply.applyRun.id);
  expect(runner.destroyJobs[0]?.privateRunFiles).toEqual([{
    slot: "worker-state",
    endpoint: "http://core.internal/internal/private-run-files/v1",
    grant: `opaque-grant-for-${destroyApply.applyRun.id}`,
  }]);

  expect(mints).toHaveLength(4);
  expect(mints.map(({ authority }) => authority.runId)).toEqual([
    planRun.id,
    apply.applyRun.id,
    destroyPlan.planRun.id,
    destroyApply.applyRun.id,
  ]);
  expect(mints.every(({ authority }) =>
    authority.executionAuthorityEpoch === planRun.capsuleExecutionAuthorityEpoch &&
    authority.leaseToken.length > 0
  )).toBe(true);
  expect(mints.every(({ scope, operations }) =>
    scope.workspaceId === "ws_test001" && scope.capsuleId === "cap_fixture1" &&
    scope.environment === "preview" && scope.slot === "worker-state" &&
    operations.join(",") === "read,commit,resolve"
  )).toBe(true);
});

test("a private slot for a different credential mode does not require a private file mount", async () => {
  const { store, runner, controller } = await seededController({
    installConfig: {
      privateRunFiles: [
        { slot: "intent-journal", whenCredentialRecipe: { id: "generic-env", authMode: "other" } },
      ],
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.status).toBe("succeeded");
  expect(runner.planJobs).toHaveLength(1);
  expect(runner.planJobs[0]?.privateRunFiles).toBeUndefined();
  expect((await store.getPlanRunInputs(planRun.id))?.privateRunFileSlots).toBeUndefined();
});

test("a malformed private slot selector fails before Plan dispatch", async () => {
  const { runner, controller } = await seededController({
    installConfig: {
      privateRunFiles: [
        { slot: "intent-journal", whenCredentialRecipe: { id: "generic-env", authMode: "" } },
      ],
    },
  });

  await expect(controller.createCapsulePlan("cap_fixture1"))
    .rejects.toThrow("Capsule private Run file declaration is invalid");
  expect(runner.planJobs).toHaveLength(0);
});

test("private Run file Plan refuses a Runner without live descriptor refresh before claim", async () => {
  let mints = 0;
  const unsupportedRunner = recordingRunner();
  delete unsupportedRunner.assertPrivateRunFileRefreshCapability;
  delete unsupportedRunner.refreshPrivateRunFiles;
  const { controller } = await seededController(
    { installConfig: { privateRunFiles: [{ slot: "worker-state" }] } },
    {
      runner: unsupportedRunner,
      privateRunFileGrantMinter: {
        mint: async () => {
          mints += 1;
          return {
            endpoint: "https://core.example/internal/private-run-files/v1",
            grant: "should-not-be-minted",
          };
        },
      },
    },
  );
  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(planRun.status).toBe("failed");
  expect(planRun.startedAt).toBeUndefined();
  expect(unsupportedRunner.planJobs).toHaveLength(0);
  expect(mints).toBe(0);
});

test("a held Plan rotates its private Run file grant before the initial grant expires", async () => {
  let grantNow = Date.now();
  let mintCount = 0;
  const runner = recordingRunner();
  const originalPlan = runner.plan.bind(runner);
  let entered!: () => void;
  let release!: () => void;
  const atRunner = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  runner.plan = async (job, control) => {
    entered();
    await held;
    return await originalPlan(job, control);
  };
  const expiries: number[] = [];
  const { controller } = await seededController(
    { installConfig: { privateRunFiles: [{ slot: "worker-state" }] } },
    {
      runner,
      privateRunFileGrantNow: () => grantNow,
      privateRunFileRefreshIntervalMs: 1,
      privateRunFileGrantMinter: {
        mint: async ({ expiresAt }) => {
          expiries.push(expiresAt);
          return {
            endpoint: "https://core.example/internal/private-run-files/v1",
            grant: `opaque-rotation-${++mintCount}`,
          };
        },
      },
    },
  );
  const pending = controller.createCapsulePlan("cap_fixture1");
  try {
    await atRunner;
    expect(expiries).toHaveLength(1);
    grantNow = expiries[0]! - 80_000;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(runner.privateRunFileRefreshes).toHaveLength(1);
    expect(runner.privateRunFileRefreshes[0]).toMatchObject({
      sequence: 1,
      files: [{ slot: "worker-state", grant: "opaque-rotation-2" }],
    });
    grantNow = expiries[0]! + 1;
    expect(expiries[1]).toBeGreaterThan(grantNow);
  } finally {
    release();
    await pending;
  }
});

test("a changed Capsule epoch refuses private Run file rotation without redispatch", async () => {
  let grantNow = Date.now();
  let epochChanged = false;
  let mintCount = 0;
  const innerStore = new InMemoryOpenTofuControlStore();
  await seedRunnableCapsuleModel(innerStore, {
    environment: "preview",
    installConfig: { privateRunFiles: [{ slot: "worker-state" }] },
  });
  const store = new Proxy(innerStore, {
    get(target, property, receiver) {
      if (property === "getCapsuleExecutionAuthorityEpoch") {
        return async (capsuleId: string) => {
          const epoch = await target.getCapsuleExecutionAuthorityEpoch(capsuleId);
          return epochChanged && epoch !== undefined ? epoch + 1 : epoch;
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as OpenTofuControlStore;
  const runner = recordingRunner();
  const originalPlan = runner.plan.bind(runner);
  let entered!: () => void;
  let release!: () => void;
  const atRunner = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  runner.plan = async (job, control) => {
    entered();
    await held;
    return await originalPlan(job, control);
  };
  const expiries: number[] = [];
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
    runRenewalIntervalMs: 0,
    privateRunFileGrantNow: () => grantNow,
    privateRunFileRefreshIntervalMs: 1,
    privateRunFileGrantMinter: {
      mint: async ({ expiresAt }) => {
        expiries.push(expiresAt);
        return {
          endpoint: "https://core.example/internal/private-run-files/v1",
          grant: `opaque-epoch-test-${++mintCount}`,
        };
      },
    },
  });
  const pending = controller.createCapsulePlan("cap_fixture1");
  try {
    await atRunner;
    expect(expiries).toHaveLength(1);
    epochChanged = true;
    grantNow = expiries[0]! - 80_000;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(runner.privateRunFileRefreshes).toHaveLength(0);
    expect(mintCount).toBe(1);
  } finally {
    release();
  }
  const result = await pending;
  expect(result.planRun.status).toBe("failed");
  expect(runner.planJobs).toHaveLength(1);
});

test("a replaced Run lease refuses private Run file rotation without redispatch", async () => {
  let grantNow = Date.now();
  let leaseReplaced = false;
  let mintCount = 0;
  const innerStore = new InMemoryOpenTofuControlStore();
  await seedRunnableCapsuleModel(innerStore, {
    environment: "preview",
    installConfig: { privateRunFiles: [{ slot: "worker-state" }] },
  });
  const store = new Proxy(innerStore, {
    get(target, property, receiver) {
      if (property === "transitionRun") {
        return async (input: Parameters<OpenTofuControlStore["transitionRun"]>[0]) => {
          if (leaseReplaced && input.kind === "plan" &&
            input.expectFrom.includes("running") &&
            input.expectLeaseToken && input.heartbeatAt !== undefined) {
            return { won: false, run: await target.getPlanRun(input.id) };
          }
          return await target.transitionRun(input);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as OpenTofuControlStore;
  const runner = recordingRunner();
  const originalPlan = runner.plan.bind(runner);
  let entered!: () => void;
  let release!: () => void;
  const atRunner = new Promise<void>((resolve) => { entered = resolve; });
  const held = new Promise<void>((resolve) => { release = resolve; });
  runner.plan = async (job, control) => {
    entered();
    await held;
    return await originalPlan(job, control);
  };
  const expiries: number[] = [];
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
    runRenewalIntervalMs: 0,
    privateRunFileGrantNow: () => grantNow,
    privateRunFileRefreshIntervalMs: 1,
    privateRunFileGrantMinter: {
      mint: async ({ expiresAt }) => {
        expiries.push(expiresAt);
        return {
          endpoint: "https://core.example/internal/private-run-files/v1",
          grant: `opaque-lease-test-${++mintCount}`,
        };
      },
    },
  });
  const pending = controller.createCapsulePlan("cap_fixture1");
  try {
    await atRunner;
    expect(expiries).toHaveLength(1);
    leaseReplaced = true;
    grantNow = expiries[0]! - 80_000;
    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(runner.privateRunFileRefreshes).toHaveLength(0);
    expect(mintCount).toBe(1);
  } finally {
    release();
  }
  const result = await pending;
  expect(result.planRun.status).toBe("failed");
  expect(runner.planJobs).toHaveLength(1);
});

test("private Run file plans fail before claim when profile exceeds grant lifetime", async () => {
  let mintCount = 0;
  const profile = {
    ...multiProviderRunnerProfile(),
    resourceLimits: { maxRunSeconds: 1_141 },
  };
  const { runner, controller } = await seededController(
    { installConfig: { privateRunFiles: [{ slot: "worker-state" }] } },
    {
      runnerProfiles: [profile],
      defaultRunnerProfileId: profile.id,
      privateRunFileGrantMinter: {
        mint: async () => {
          mintCount += 1;
          return {
            endpoint: "https://core.example/internal/private-run-files/v1",
            grant: "must-not-mint",
          };
        },
      },
    },
  );

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(planRun.status).toBe("failed");
  expect(planRun.startedAt).toBeUndefined();
  expect(planRun.diagnostics?.[0]?.message).toContain(
    "private Run file grant lifetime",
  );
  expect(mintCount).toBe(0);
  expect(runner.planJobs).toHaveLength(0);
});

test("Capsule Plan creation deadline ends before awaited inline runner execution", async () => {
  const store = new InMemoryOpenTofuControlStore();
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const delegate = recordingRunner();
  const started = deferredSignal();
  const release = deferredSignal();
  const runner: RecordingRunner = {
    ...delegate,
    async plan(job) {
      started.resolve();
      await release.promise;
      return await delegate.plan(job);
    },
  };
  const controller = controllerWith(store, runner);
  const deadlines = capturedPlanCreationDeadlines();
  let settled = false;
  try {
    const outcome = controller.createCapsulePlan("cap_fixture1").then(
      (response) => ({ status: "fulfilled" as const, response }),
      (error: unknown) => ({ status: "rejected" as const, error }),
    );
    void outcome.then(() => {
      settled = true;
    });
    await started.promise;

    // Crossing the creation deadline while the actual runner is already
    // executing must leave the historical synchronous call pending, not turn a
    // live Plan into capsule_plan_creation_timeout.
    deadlines.fireLatest();
    await flushMicrotasks();
    const settledAtCreationDeadline = settled;
    release.resolve();
    const result = await outcome;

    expect(settledAtCreationDeadline).toBe(false);
    if (result.status === "rejected") throw result.error;
    expect(result.response.planRun.status).toBe("succeeded");
    expect(delegate.planJobs).toHaveLength(1);
  } finally {
    release.resolve();
    deadlines.restore();
  }
});

test("a timed-out Plan preparation cannot dispatch after its late durable completion", async () => {
  const inner = new InMemoryOpenTofuControlStore();
  await seedRunnableCapsuleModel(inner, { environment: "preview" });
  const preparationStarted = deferredSignal();
  const releasePreparation = deferredSignal();
  const preparationReturned = deferredSignal();
  const store = new Proxy(inner, {
    get(target, property, receiver) {
      if (property === "preparePlanRun") {
        return async (input: PreparePlanRunInput): Promise<PreparePlanRunResult> => {
          preparationStarted.resolve();
          await releasePreparation.promise;
          try {
            return await target.preparePlanRun(input);
          } finally {
            preparationReturned.resolve();
          }
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as OpenTofuControlStore;
  let enqueueCalls = 0;
  const controller = controllerWith(store, recordingRunner(), {
    enqueueRun: () => {
      enqueueCalls += 1;
      return Promise.resolve();
    },
  });
  const deadlines = capturedPlanCreationDeadlines();
  try {
    const attempt = controller.createCapsulePlan("cap_fixture1");
    await preparationStarted.promise;
    deadlines.fireLatest();
    await expect(attempt).rejects.toMatchObject({
      code: "failed_precondition",
      details: {
        reason: "capsule_plan_creation_timeout",
        stage: "plan_run_create",
        timeoutMs: 25_000,
      },
    });
    await expect(attempt).rejects.not.toHaveProperty("details.reservedPlanRunId");

    // Promise.race cannot cancel the store call. When it eventually commits,
    // its discarded preparation result must not cross the dispatch boundary.
    releasePreparation.resolve();
    await preparationReturned.promise;
    await flushMicrotasks();
    await new Promise<void>((resolve) => globalThis.setTimeout(resolve, 0));
    expect(enqueueCalls).toBe(0);
  } finally {
    releasePreparation.resolve();
    deadlines.restore();
  }
});

test("Capsule Plan preserves the server-owned actor in the durable and public Run", async () => {
  const { controller } = await seededController();
  const actor = "git-install-plan:gip_actor_fence";
  const { planRun } = await controller.createCapsulePlan(
    "cap_fixture1",
    { actor },
    { planRunId: "plan_actor_fence" },
  );

  expect(planRun.createdBy).toBe(actor);
  expect((await controller.getRun(planRun.id)).createdBy).toBe(actor);
});

test("explicit source build is sealed with the plan and replayed for apply", async () => {
  const sourceBuild = {
    commands: [
      { argv: ["bun", "install", "--frozen-lockfile"] },
      {
        argv: ["bun", "run", "build"],
        workingDirectory: "web",
      },
    ],
    outputs: ["web/dist/index.js"],
  } as const;
  const { runner, controller } = await seededController({
    installConfig: { sourceBuild },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(planRun.status).toEqual("succeeded");
  expect(runner.planJobs[0]?.sourceBuild).toEqual(sourceBuild);

  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  expect(applyRun.status).toEqual("succeeded");
  expect(runner.applyJobs[0]?.sourceBuild).toEqual(sourceBuild);
});

test("an epoch-two Capsule rejects a legacy Plan row with no execution-authority epoch", async () => {
  const { store, runner, controller } = await seededController();
  const capsule = await store.getCapsule("cap_fixture1");
  if (!capsule) throw new Error("fixture Capsule is missing");
  const previous = await store.getInstallConfig(capsule.installConfigId);
  if (!previous) throw new Error("fixture InstallConfig is missing");
  const target = {
    ...previous,
    id: "cfg_epoch_two",
    name: "epoch-two",
    createdAt: "2026-08-25T00:00:00.000Z",
    updatedAt: "2026-08-25T00:00:00.000Z",
  };
  await store.putInstallConfig(target);
  expect(
    (
      await store.rebindCapsuleInstallConfig({
        capsuleId: capsule.id,
        targetInstallConfigId: target.id,
        expected: {
          installConfigId: previous.id,
          installConfigDigest: await stableJsonDigest(previous),
          targetInstallConfigDigest: await stableJsonDigest(target),
          currentStateGeneration: capsule.currentStateGeneration,
          currentStateVersionId: capsule.currentStateVersionId,
          status: capsule.status,
          executionAuthorityEpoch: 1,
        },
        updatedAt: "2026-08-25T00:00:01.000Z",
      })
    ).status,
  ).toBe("updated");

  const { planRun } = await controller.createCapsulePlan(capsule.id);
  expect(planRun.capsuleExecutionAuthorityEpoch).toBe(2);
  const {
    capsuleExecutionAuthorityEpoch: _legacyMissingEpoch,
    ...legacyPlanRun
  } = planRun;
  await store.putPlanRun(legacyPlanRun);

  await expect(
    controller.createApplyRun({
      planRunId: legacyPlanRun.id,
      expected: applyExpectedGuardFromPlanRun(legacyPlanRun),
    }),
  ).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "capsule_execution_authority_changed" },
  });
  expect(runner.applyJobs).toHaveLength(0);
});

test("an epoch-two Capsule uses one exact authority for Plan materialization and Apply-only OIDC activation", async () => {
  const phases: string[] = [];
  const epochs: Array<number | undefined> = [];
  const registeredActivationDigests: string[] = [];
  const moduleVariableMaterializer =
    fixtureAuthorityBoundModuleVariableMaterializer({
      phases,
      epochs,
      registeredActivationDigests,
    });
  const { store, runner, controller } = await seededController(
    {
      installConfig: oidcMaterializedInstallConfig(),
    },
    { moduleVariableMaterializer },
  );
  const capsule = await store.getCapsule("cap_fixture1");
  if (!capsule) throw new Error("fixture Capsule is missing");
  const previous = await store.getInstallConfig(capsule.installConfigId);
  if (!previous) throw new Error("fixture InstallConfig is missing");
  const target = {
    ...previous,
    id: "cfg_epoch_two_oidc",
    name: "epoch-two-oidc",
    createdAt: "2026-08-25T01:00:00.000Z",
    updatedAt: "2026-08-25T01:00:00.000Z",
  };
  await store.putInstallConfig(target);
  expect(
    (
      await store.rebindCapsuleInstallConfig({
        capsuleId: capsule.id,
        targetInstallConfigId: target.id,
        expected: {
          installConfigId: previous.id,
          installConfigDigest: await stableJsonDigest(previous),
          targetInstallConfigDigest: await stableJsonDigest(target),
          currentStateGeneration: capsule.currentStateGeneration,
          currentStateVersionId: capsule.currentStateVersionId,
          status: capsule.status,
          executionAuthorityEpoch: 1,
        },
        updatedAt: "2026-08-25T01:00:01.000Z",
      })
    ).status,
  ).toBe("updated");
  const rebound = await store.getCapsule(capsule.id);
  if (!rebound) throw new Error("rebound Capsule is missing");
  const expectedActivationDigest = await fixtureOidcActivationDigest({
    capsule: rebound,
    installConfig: target,
    capsuleExecutionAuthorityEpoch: 2,
  });

  const { planRun } = await controller.createCapsulePlan(capsule.id);

  expect(planRun.status).toBe("succeeded");
  expect(planRun.capsuleExecutionAuthorityEpoch).toBe(2);
  expect(phases).toEqual(["plan", "plan"]);
  expect(epochs).toEqual([2, 2]);
  expect(registeredActivationDigests).toEqual([]);

  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("succeeded");
  expect(phases).toEqual(["plan", "plan", "apply_check", "apply"]);
  expect(epochs).toEqual([2, 2, 2, 2]);
  expect(registeredActivationDigests).toEqual([expectedActivationDigest]);
  expect(runner.applyJobs).toHaveLength(1);
});

test("Capsule Plan fails closed when re-adoption races outer and persisted materialization authority", async () => {
  const inner = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(inner, {
    environment: "preview",
    installConfig: oidcMaterializedInstallConfig(),
  });
  const previous = await inner.getInstallConfig(seeded.capsule.installConfigId);
  if (!previous) throw new Error("fixture InstallConfig is missing");
  const target = {
    ...previous,
    id: "cfg_racing_rebind",
    name: "racing-rebind",
    createdAt: "2026-08-25T02:00:00.000Z",
    updatedAt: "2026-08-25T02:00:00.000Z",
  };
  await inner.putInstallConfig(target);
  const expected = {
    installConfigId: previous.id,
    installConfigDigest: await stableJsonDigest(previous),
    targetInstallConfigDigest: await stableJsonDigest(target),
    currentStateGeneration: seeded.capsule.currentStateGeneration,
    currentStateVersionId: seeded.capsule.currentStateVersionId,
    status: seeded.capsule.status,
    executionAuthorityEpoch: 1,
  } as const;
  let epochReads = 0;
  const store = new Proxy(inner, {
    get(targetStore, property, receiver) {
      if (property === "getCapsuleExecutionAuthorityEpoch") {
        return async (capsuleId: string) => {
          epochReads += 1;
          // The initial compatibility epoch precedes the outer materialization
          // capture. Race that outer capture with the subsequent inner read.
          if (epochReads === 3) {
            const rebound = await targetStore.rebindCapsuleInstallConfig({
              capsuleId,
              targetInstallConfigId: target.id,
              expected,
              updatedAt: "2026-08-25T02:00:01.000Z",
            });
            expect(rebound.status).toBe("updated");
          }
          return await targetStore.getCapsuleExecutionAuthorityEpoch(capsuleId);
        };
      }
      const value = Reflect.get(targetStore, property, receiver);
      return typeof value === "function" ? value.bind(targetStore) : value;
    },
  }) as OpenTofuControlStore;
  const moduleVariableMaterializer =
    fixtureAuthorityBoundModuleVariableMaterializer();
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
    moduleVariableMaterializer,
  });

  await expect(
    controller.createCapsulePlan(seeded.capsule.id),
  ).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "capsule_execution_authority_changed" },
  });
  expect(epochReads).toBe(3);
  expect((await inner.getCapsule(seeded.capsule.id))?.installConfigId).toBe(
    target.id,
  );
  expect(runner.planJobs).toHaveLength(0);
});

test("Capsule Plan without a materializer rejects re-adoption between outer authority capture and inner epoch read", async () => {
  const inner = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(inner, {
    environment: "preview",
    installConfig: {
      variableMapping: { authority_marker: "old-config" },
    },
  });
  const previous = await inner.getInstallConfig(seeded.capsule.installConfigId);
  if (!previous) throw new Error("fixture InstallConfig is missing");
  const target = {
    ...previous,
    id: "cfg_racing_rebind_without_materializer",
    name: "racing-rebind-without-materializer",
    variableMapping: { authority_marker: "new-config" },
    createdAt: "2026-08-25T02:10:00.000Z",
    updatedAt: "2026-08-25T02:10:00.000Z",
  };
  await inner.putInstallConfig(target);
  const expected = {
    installConfigId: previous.id,
    installConfigDigest: await stableJsonDigest(previous),
    targetInstallConfigDigest: await stableJsonDigest(target),
    currentStateGeneration: seeded.capsule.currentStateGeneration,
    currentStateVersionId: seeded.capsule.currentStateVersionId,
    status: seeded.capsule.status,
    executionAuthorityEpoch: 1,
  } as const;
  let epochReads = 0;
  let planWrites = 0;
  const store = new Proxy(inner, {
    get(targetStore, property, receiver) {
      if (property === "getCapsuleExecutionAuthorityEpoch") {
        return async (capsuleId: string) => {
          epochReads += 1;
          // Include the initial compatibility-projection epoch capture.
          if (epochReads === 3) {
            const rebound = await targetStore.rebindCapsuleInstallConfig({
              capsuleId,
              targetInstallConfigId: target.id,
              expected,
              updatedAt: "2026-08-25T02:10:01.000Z",
            });
            expect(rebound.status).toBe("updated");
          }
          return await targetStore.getCapsuleExecutionAuthorityEpoch(capsuleId);
        };
      }
      if (property === "preparePlanRun") {
        return async (input: PreparePlanRunInput) => {
          planWrites += 1;
          return await targetStore.preparePlanRun(input);
        };
      }
      const value = Reflect.get(targetStore, property, receiver);
      return typeof value === "function" ? value.bind(targetStore) : value;
    },
  }) as OpenTofuControlStore;
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  await expect(
    controller.createCapsulePlan(seeded.capsule.id),
  ).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "capsule_execution_authority_changed" },
  });
  expect(epochReads).toBe(3);
  expect(planWrites).toBe(0);
  expect((await inner.getCapsule(seeded.capsule.id))?.installConfigId).toBe(
    target.id,
  );
  expect(runner.planJobs).toHaveLength(0);
});

test("Capsule Plan re-adoption after the final authority check remains fenced at Apply", async () => {
  const inner = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(inner, {
    environment: "preview",
    installConfig: {
      variableMapping: { authority_marker: "old-config" },
    },
  });
  const previous = await inner.getInstallConfig(seeded.capsule.installConfigId);
  if (!previous) throw new Error("fixture InstallConfig is missing");
  const target = {
    ...previous,
    id: "cfg_rebind_after_plan_authority_check",
    name: "rebind-after-plan-authority-check",
    variableMapping: { authority_marker: "new-config" },
    createdAt: "2026-08-25T02:20:00.000Z",
    updatedAt: "2026-08-25T02:20:00.000Z",
  };
  await inner.putInstallConfig(target);
  const expected = {
    installConfigId: previous.id,
    installConfigDigest: await stableJsonDigest(previous),
    targetInstallConfigDigest: await stableJsonDigest(target),
    currentStateGeneration: seeded.capsule.currentStateGeneration,
    currentStateVersionId: seeded.capsule.currentStateVersionId,
    status: seeded.capsule.status,
    executionAuthorityEpoch: 1,
  } as const;
  let rebound = false;
  const store = new Proxy(inner, {
    get(targetStore, property, receiver) {
      if (property === "preparePlanRun") {
        return async (input: PreparePlanRunInput) => {
          if (!rebound) {
            const result = await targetStore.rebindCapsuleInstallConfig({
              capsuleId: seeded.capsule.id,
              targetInstallConfigId: target.id,
              expected,
              updatedAt: "2026-08-25T02:20:01.000Z",
            });
            expect(result.status).toBe("updated");
            rebound = true;
          }
          return await targetStore.preparePlanRun(input);
        };
      }
      const value = Reflect.get(targetStore, property, receiver);
      return typeof value === "function" ? value.bind(targetStore) : value;
    },
  }) as OpenTofuControlStore;
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.status).toBe("succeeded");
  expect(planRun.capsuleExecutionAuthorityEpoch).toBe(1);
  expect(rebound).toBe(true);
  expect(runner.planJobs).toHaveLength(1);
  await expect(
    controller.createApplyRun({
      planRunId: planRun.id,
      expected: applyExpectedGuardFromPlanRun(planRun),
    }),
  ).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "capsule_execution_authority_changed" },
  });
  expect(runner.applyJobs).toHaveLength(0);
});

test("capsule plan does not wait for runner profile seed persistence", async () => {
  const store = new HangingRunnerProfileSeedStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store);
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const { planRun } = await expectWithin(
    controller.createCapsulePlan("cap_fixture1"),
    1_000,
  );

  expect(planRun.status).toEqual("succeeded");
  expect(planRun.runnerProfileId).toEqual(profile.id);
  expect(runner.planJobs).toHaveLength(1);
});

test("capsule plan does not invent Cloudflare Capsule inputs from scope hints", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      variableMapping: { project_name: "takos" },
    },
  });
  await putConnectionWithProviderEnv(store, {
    ...cloudflareConnection(
      "conn_cloudflare_scope",
      seeded.capsule.workspaceId,
    ),
    scopeHints: {
      accountId: "acct_scope_123",
      moduleInputDefaults: cloudflareModuleInputDefaults({
        accountId: "acct_scope_123",
      }),
    },
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_cloudflare_scope",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        rootAlias: "main",
        connectionId: "conn_cloudflare_scope",
      },
    ],
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.status).toEqual("succeeded");
  const mainTf = runner.planJobs[0]!.generatedRoot!.files["main.tf"]!;
  expect(mainTf).toContain('project_name = "takos"');
  expect(mainTf).not.toContain("cloudflare = jsondecode");
  expect(mainTf).not.toContain("acct_scope_123");
  expect(mainTf).not.toContain("fixture-provider-token");
  expect(JSON.stringify(await store.getPlanRun(planRun.id))).not.toContain(
    "fixture-provider-token",
  );
});

test("requested Cloudflare Capsule input can be filled from provider scope hints", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      variableMapping: { project_name: "takos", cloudflare: {} },
    },
  });
  await putConnectionWithProviderEnv(store, {
    ...cloudflareConnection(
      "conn_cloudflare_scope",
      seeded.capsule.workspaceId,
    ),
    scopeHints: {
      accountId: "acct_scope_123",
      moduleInputDefaults: cloudflareModuleInputDefaults({
        accountId: "acct_scope_123",
      }),
    },
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_cloudflare_scope",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        rootAlias: "main",
        connectionId: "conn_cloudflare_scope",
      },
    ],
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.status).toEqual("succeeded");
  const mainTf = runner.planJobs[0]!.generatedRoot!.files["main.tf"]!;
  expect(mainTf).toContain('project_name = "takos"');
  expect(mainTf).toContain(
    'cloudflare = jsondecode("{\\"account_id\\":\\"acct_scope_123\\"}")',
  );
  expect(mainTf).not.toContain("fixture-provider-token");
});

test("dotted Cloudflare Capsule input merges with provider scope hints", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      variableMapping: {
        "cloudflare.workers_subdomain": "shoutatomiyama0614",
      },
    },
  });
  await putConnectionWithProviderEnv(store, {
    ...cloudflareConnection(
      "conn_cloudflare_scope",
      seeded.capsule.workspaceId,
    ),
    scopeHints: {
      accountId: "acct_scope_123",
      moduleInputDefaults: cloudflareModuleInputDefaults({
        accountId: "acct_scope_123",
      }),
    },
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_cloudflare_scope",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        rootAlias: "main",
        connectionId: "conn_cloudflare_scope",
      },
    ],
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.status).toEqual("succeeded");
  const mainTf = runner.planJobs[0]!.generatedRoot!.files["main.tf"]!;
  expect(mainTf).toContain('\\"account_id\\":\\"acct_scope_123\\"');
  expect(mainTf).toContain('\\"workers_subdomain\\":\\"shoutatomiyama0614\\"');
  expect(mainTf).not.toContain("cloudflare.workers_subdomain");
  expect(mainTf).not.toContain("fixture-provider-token");
});

test("requested scalar Cloudflare Capsule inputs can be filled from provider scope hints", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      variableMapping: {
        cloudflare_account_id: null,
        account_id: null,
        cloudflare_api_base_url: null,
        cloudflare_workers_subdomain: null,
        workersSubdomain: null,
        enable_cloudflare_resources: null,
        enable_cloudflare_worker_script: null,
        cloudflare: {
          api_base_url: null,
          workers_subdomain: null,
        },
        untouched: null,
      },
    },
  });
  await putConnectionWithProviderEnv(store, {
    ...cloudflareConnection(
      "conn_cloudflare_scope",
      seeded.capsule.workspaceId,
    ),
    scopeHints: {
      providerConfig: {
        base_url: "https://api.cloudflare.com/client/v4",
      },
      accountId: "acct_scope_123",
      workersSubdomain: "team-workers",
      moduleInputDefaults: cloudflareModuleInputDefaults({
        accountId: "acct_scope_123",
        providerBaseUrl: "https://api.cloudflare.com/client/v4",
        workersSubdomain: "team-workers",
      }),
    },
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_cloudflare_scope",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        rootAlias: "main",
        connectionId: "conn_cloudflare_scope",
      },
    ],
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.status).toEqual("succeeded");
  const mainTf = runner.planJobs[0]!.generatedRoot!.files["main.tf"]!;
  expect(mainTf).toContain('cloudflare_account_id = "acct_scope_123"');
  expect(mainTf).toContain('account_id = "acct_scope_123"');
  expect(mainTf).toContain(
    'cloudflare_api_base_url = "https://api.cloudflare.com/client/v4"',
  );
  expect(mainTf).toContain('cloudflare_workers_subdomain = "team-workers"');
  expect(mainTf).toContain('workersSubdomain = "team-workers"');
  expect(mainTf).toContain("enable_cloudflare_resources = true");
  expect(mainTf).toContain("enable_cloudflare_worker_script = true");
  expect(mainTf).toContain(
    'cloudflare = jsondecode("{\\"account_id\\":\\"acct_scope_123\\",\\"api_base_url\\":\\"https://api.cloudflare.com/client/v4\\",\\"workers_subdomain\\":\\"team-workers\\"}")',
  );
  expect(mainTf).toContain("untouched = null");
  expect(mainTf).not.toContain("fixture-provider-token");
});

test("Capsule OIDC materialization registers only on provision Apply and retires best-effort after terminal destroy", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({ requiredProviders: [] });
  const seeded = await seedCapsuleModel(store, {
    workspaceId: "ws_test001",
    capsuleId: "cap_fixture1",
    environment: "preview",
    name: "generic-git-app",
    installConfig: oidcMaterializedInstallConfig(),
  });
  await pinOidcRepositoryManifest(store, seeded.snapshot);
  await store.putCapsule({
    ...seeded.capsule,
    installingPrincipalId: "tsub_owner",
  });
  const phases: string[] = [];
  const retirementStatuses: string[] = [];
  let applyWrites = 0;
  const materializerInputs: Readonly<Record<string, unknown>>[] = [];
  const digest = `sha256:${"b".repeat(64)}`;
  const moduleVariableMaterializer: CapsuleModuleVariableMaterializer = {
    async materialize(input) {
      phases.push(input.phase);
      if (input.phase === "apply") applyWrites += 1;
      materializerInputs.push(input.variables);
      expect(input.capsule.installingPrincipalId).toBe("tsub_owner");
      expect(input.resolvedProviderBindings).toEqual([]);
      if (input.expectedDigest !== undefined) {
        expect(input.expectedDigest).toBe(digest);
      }
      if (input.phase !== "plan") {
        expect(input.plannedVariables).toEqual({
          takosumi_accounts_url: "https://app.takosumi.com",
          takosumi_accounts_issuer_url: "https://app.takosumi.com",
          takosumi_accounts_client_id: "tko_public_client",
          takosumi_accounts_redirect_uri:
            "https://staging.example.test/auth/oidc/callback",
        });
      }
      return {
        digest,
        variables: {
          takosumi_accounts_url: "https://app.takosumi.com",
          takosumi_accounts_issuer_url: "https://app.takosumi.com",
          takosumi_accounts_client_id: "tko_public_client",
          takosumi_accounts_redirect_uri:
            "https://staging.example.test/auth/oidc/callback",
        },
      };
    },
    async retire(input) {
      retirementStatuses.push(input.capsule.status);
      throw new Error("Accounts cleanup is temporarily unavailable");
    },
  };
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
    moduleVariableMaterializer,
  });

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.status).toBe("succeeded");
  expect(materializerInputs[0]).toEqual({
    public_url: "https://staging.example.test",
  });
  expect(runner.planJobs[0]?.variables).toMatchObject({
    takosumi_accounts_url: "https://app.takosumi.com",
    takosumi_accounts_issuer_url: "https://app.takosumi.com",
    takosumi_accounts_client_id: "tko_public_client",
    takosumi_accounts_redirect_uri:
      "https://staging.example.test/auth/oidc/callback",
  });
  const serializedVariables = JSON.stringify(runner.planJobs[0]?.variables);
  expect(serializedVariables).not.toContain("ENCRYPTION_KEY");
  expect(serializedVariables).not.toContain("fixture-provider-token");
  expect(JSON.stringify(planRun)).not.toContain("tko_public_client");
  expect(JSON.stringify(planRun)).not.toContain("fixture-provider-token");

  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  expect(applyRun.status).toBe("succeeded");
  expect(phases).toEqual(["plan", "plan", "apply_check", "apply"]);
  expect(applyWrites).toBe(1);
  expect(runner.applyJobs).toHaveLength(1);

  phases.length = 0;
  applyWrites = 0;
  const destroy = await controller.createCapsuleDestroyPlan(seeded.capsule.id);
  expect(destroy.planRun.status).toBe("waiting_approval");
  expect(phases).toEqual(["plan", "plan"]);
  expect(applyWrites).toBe(0);
  expect(retirementStatuses).toEqual([]);
  await controller.approveRun(destroy.planRun.id);

  const destroyed = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(destroyed.applyRun.status).toBe("succeeded");
  expect(phases).toEqual([
    "plan",
    "plan",
    "apply_check",
    "apply_check",
  ]);
  expect(applyWrites).toBe(0);
  expect(retirementStatuses).toEqual(["destroyed"]);
  expect((await store.getCapsule(seeded.capsule.id))?.status).toBe(
    "destroyed",
  );
});

test("Capsule Run pins generic repository OIDC variables before Apply mutation", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    requiredProviders: [],
    providerInstallation: [],
  });
  const seeded = await seedCapsuleModel(store, {
    workspaceId: "ws_test001",
    capsuleId: "cap_fixture1",
    environment: "preview",
    name: "generic-git-app",
    installConfig: {
      workspaceId: "ws_test001",
      internal: {
        reason: "per_install_overrides",
        sourceSnapshotId: "snap_fixture",
        repositoryInstallUxDigest: `sha256:${"a".repeat(64)}`,
      },
      variableMapping: {
        public_url: "https://staging.example.test",
      },
      installExperience: {
        projections: [
          { kind: "public_endpoint", variables: { url: "public_url" } },
          {
            kind: "oidc_client",
            variables: {
              accountsUrl: "takosumi_accounts_url",
              issuerUrl: "takosumi_accounts_issuer_url",
              clientId: "takosumi_accounts_client_id",
              redirectUri: "takosumi_accounts_redirect_uri",
            },
            callbackPath: "/auth/oidc/callback",
            scopes: ["openid", "profile"],
          },
        ],
        repositoryInstallUx: { status: "accepted" },
      },
      policy: {
        repositoryInstallUx: {
          allowedInterfacePermissions: [],
          allowedOidcScopes: ["openid", "profile"],
        },
      },
    },
  });
  await store.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryManifest: {
      status: "present",
      digest: `sha256:${"a".repeat(64)}`,
      document: {
        apiVersion: "takosumi.com/v2.2",
        kind: "Repository",
        install: { modules: { ".": { inputs: [] } } },
      },
    },
  });
  await store.putCapsule({
    ...seeded.capsule,
    installingPrincipalId: "tsub_owner",
  });
  const unavailableController = controllerWith(store, runner);
  await expect(
    unavailableController.createCapsulePlan(seeded.capsule.id),
  ).rejects.toThrow(/host materializer is unavailable/i);
  expect(runner.planJobs).toHaveLength(0);
  const phases: string[] = [];
  let writes = 0;
  const digest = `sha256:${"7".repeat(64)}`;
  const variables = {
    takosumi_accounts_url: "https://app.takosumi.com",
    takosumi_accounts_issuer_url: "https://app.takosumi.com",
    takosumi_accounts_client_id: "tko_public_client",
    takosumi_accounts_redirect_uri:
      "https://staging.example.test/auth/oidc/callback",
  } as const;
  const moduleVariableMaterializer: CapsuleModuleVariableMaterializer = {
    async materialize(input) {
      phases.push(input.phase);
      if (input.phase === "apply") writes += 1;
      expect(input.variables).toEqual({
        public_url: "https://staging.example.test",
      });
      expect(input.resolvedProviderBindings).toEqual([]);
      if (input.phase !== "plan") {
        expect(input.expectedDigest).toBe(digest);
        expect(input.plannedVariables).toEqual(variables);
      }
      return { digest, variables };
    },
    async retire() {},
  };
  const controller = controllerWith(store, runner, {
    moduleVariableMaterializer,
  });

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);
  expect(planRun.status).toBe("succeeded");
  expect(phases).toEqual(["plan", "plan"]);
  expect(writes).toBe(0);
  expect(runner.planJobs[0]?.variables).toMatchObject(variables);
  expect(JSON.stringify(planRun)).not.toContain("tko_public_client");

  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  expect(applyRun.status).toBe("succeeded");
  expect(phases).toEqual(["plan", "plan", "apply_check", "apply"]);
  expect(writes).toBe(1);
  expect(runner.applyJobs).toHaveLength(1);
});

test("v2.6 Capsule Run pins ownerSubject variables before Apply mutation", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    requiredProviders: [],
    providerInstallation: [],
  });
  const seeded = await seedCapsuleModel(store, {
    workspaceId: "ws_test001",
    capsuleId: "cap_fixture1",
    environment: "preview",
    name: "generic-git-app",
    installConfig: {
      workspaceId: "ws_test001",
      internal: {
        reason: "per_install_overrides",
        sourceSnapshotId: "snap_fixture",
        repositoryInstallUxDigest: `sha256:${"a".repeat(64)}`,
      },
      variableMapping: {
        public_url: "https://staging.example.test",
      },
      installExperience: {
        projections: [
          { kind: "public_endpoint", variables: { url: "public_url" } },
          {
            kind: "oidc_client",
            variables: {
              accountsUrl: "takosumi_accounts_url",
              issuerUrl: "takosumi_accounts_issuer_url",
              clientId: "takosumi_accounts_client_id",
              redirectUri: "takosumi_accounts_redirect_uri",
              ownerSubject: "oidc_owner_sub",
            },
            callbackPath: "/auth/oidc/callback",
            scopes: ["openid", "profile"],
          },
        ],
        repositoryInstallUx: { status: "accepted", apiVersion: "takosumi.com/v2.6" },
      },
      policy: {
        repositoryInstallUx: {
          allowedInterfacePermissions: [],
          allowedOidcScopes: ["openid", "profile"],
        },
      },
    },
  });
  await store.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryManifest: {
      status: "present",
      digest: `sha256:${"a".repeat(64)}`,
      document: {
        apiVersion: "takosumi.com/v2.6",
        kind: "Repository",
        install: { modules: { ".": { inputs: [] } } },
      },
    },
  });
  await store.putCapsule({
    ...seeded.capsule,
    installingPrincipalId: "tsub_owner",
  });
  const unavailableController = controllerWith(store, runner);
  await expect(
    unavailableController.createCapsulePlan(seeded.capsule.id),
  ).rejects.toThrow(/host materializer is unavailable/i);
  expect(runner.planJobs).toHaveLength(0);
  const phases: string[] = [];
  let writes = 0;
  const digest = `sha256:${"7".repeat(64)}`;
  const variables = {
    oidc_owner_sub: "tsub_pairwise_owner",
    takosumi_accounts_url: "https://app.takosumi.com",
    takosumi_accounts_issuer_url: "https://app.takosumi.com",
    takosumi_accounts_client_id: "tko_public_client",
    takosumi_accounts_redirect_uri:
      "https://staging.example.test/auth/oidc/callback",
  } as const;
  const moduleVariableMaterializer: CapsuleModuleVariableMaterializer = {
    async materialize(input) {
      phases.push(input.phase);
      if (input.phase === "apply") writes += 1;
      expect(input.variables).toEqual({
        public_url: "https://staging.example.test",
      });
      expect(input.resolvedProviderBindings).toEqual([]);
      if (input.phase !== "plan") {
        expect(input.expectedDigest).toBe(digest);
        expect(input.plannedVariables).toEqual(variables);
      }
      return { digest, variables };
    },
    async retire() {},
  };
  const controller = controllerWith(store, runner, {
    moduleVariableMaterializer,
  });

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);
  expect(planRun.status).toBe("succeeded");
  expect(phases).toEqual(["plan", "plan"]);
  expect(writes).toBe(0);
  expect(runner.planJobs[0]?.variables).toMatchObject(variables);
  expect(JSON.stringify(planRun)).not.toContain("tko_public_client");

  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  expect(applyRun.status).toBe("succeeded");
  expect(phases).toEqual(["plan", "plan", "apply_check", "apply"]);
  expect(writes).toBe(1);
  expect(runner.applyJobs).toHaveLength(1);
});

test("failed provider destroy retains the current OIDC client without re-entering registration", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    workspaceId: "ws_test001",
    capsuleId: "cap_fixture1",
    environment: "preview",
    name: "generic-git-app",
    installConfig: oidcMaterializedInstallConfig(),
  });
  await store.putCapsule({
    ...seeded.capsule,
    installingPrincipalId: "tsub_owner",
  });
  const phases: string[] = [];
  let registrationWrites = 0;
  let retirementCalls = 0;
  let clientPresent = false;
  const digest = `sha256:${"d".repeat(64)}`;
  const moduleVariableMaterializer: CapsuleModuleVariableMaterializer = {
    async materialize(input) {
      phases.push(input.phase);
      if (input.phase === "apply") {
        registrationWrites += 1;
        clientPresent = true;
      }
      return {
        digest,
        variables: {
          takosumi_accounts_url: "https://app.takosumi.com",
          takosumi_accounts_issuer_url: "https://app.takosumi.com",
          takosumi_accounts_client_id: "tko_public_client",
          takosumi_accounts_redirect_uri:
            "https://staging.example.test/auth/oidc/callback",
        },
      };
    },
    async retire() {
      retirementCalls += 1;
      clientPresent = false;
    },
  };
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
    moduleVariableMaterializer,
  });
  const create = await controller.createCapsulePlan(seeded.capsule.id);
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  expect(clientPresent).toBe(true);

  phases.length = 0;
  registrationWrites = 0;
  runner.destroy = (job) => {
    runner.destroyJobs.push(job);
    return Promise.reject(new Error("provider destroy failed"));
  };
  const destroy = await controller.createCapsuleDestroyPlan(seeded.capsule.id);
  await controller.approveRun(destroy.planRun.id);
  const failed = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(failed.applyRun.status).toBe("failed");
  expect(phases).toEqual([
    "plan",
    "plan",
    "apply_check",
    "apply_check",
  ]);
  expect(registrationWrites).toBe(0);
  expect(retirementCalls).toBe(0);
  expect(clientPresent).toBe(true);
  expect((await store.getCapsule(seeded.capsule.id))?.status).toBe("active");
});

test("Capsule Apply fails closed when the OIDC module materialization declaration is deleted after Plan", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: oidcMaterializedInstallConfig(),
  });
  await store.putCapsule({
    ...seeded.capsule,
    installingPrincipalId: "tsub_owner",
  });
  const digest = `sha256:${"c".repeat(64)}`;
  const moduleVariableMaterializer: CapsuleModuleVariableMaterializer = {
    async materialize(input) {
      if (!input.installConfig.installExperience?.repositoryInstallUx) {
        return undefined;
      }
      return {
        digest,
        variables: {
          takosumi_accounts_url: "https://app.takosumi.com",
          takosumi_accounts_issuer_url: "https://app.takosumi.com",
          takosumi_accounts_client_id: "tko_public_client",
          takosumi_accounts_redirect_uri:
            "https://staging.example.test/auth/oidc/callback",
        },
      };
    },
    async retire() {},
  };
  const controller = controllerWith(store, runner, {
    moduleVariableMaterializer,
  });
  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);
  expect(planRun.status).toBe("succeeded");
  const current = (await store.getInstallConfig(seeded.installConfig.id))!;
  const { installExperience: _removed, ...withoutMaterialization } = current;
  await store.putInstallConfig({
    ...withoutMaterialization,
    updatedAt: "2026-08-25T12:00:01.000Z",
  });

  await expect(
    controller.createApplyRun({
      planRunId: planRun.id,
      expected: applyExpectedGuardFromPlanRun(planRun),
    }),
  ).rejects.toThrow(/materialization/i);
  expect(runner.applyJobs).toHaveLength(0);
});

test("Capsule Plan fails closed when its OIDC module materializer is unavailable", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    installConfig: oidcMaterializedInstallConfig(),
  });
  const controller = controllerWith(store, runner);

  await expect(
    controller.createCapsulePlan(seeded.capsule.id),
  ).rejects.toThrow(/materializer is unavailable/i);
  expect(runner.planJobs).toHaveLength(0);
});

test("Capsule Plan rejects secret or undeclared module values returned by its host materializer", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    installConfig: oidcMaterializedInstallConfig(),
  });
  const moduleVariableMaterializer: CapsuleModuleVariableMaterializer = {
    async materialize() {
      return {
        digest: `sha256:${"d".repeat(64)}`,
        variables: {
          takosumi_accounts_url: "https://app.takosumi.com",
          takosumi_accounts_issuer_url: "https://app.takosumi.com",
          takosumi_accounts_client_id: "tko_public_client",
          takosumi_accounts_redirect_uri:
            "https://staging.example.test/auth/oidc/callback",
          ENCRYPTION_KEY: "must-never-cross-this-port",
        },
      };
    },
    async retire() {},
  };
  const controller = controllerWith(store, runner, {
    moduleVariableMaterializer,
  });

  await expect(
    controller.createCapsulePlan(seeded.capsule.id),
  ).rejects.toThrow(/exact declared target set/i);
  expect(runner.planJobs).toHaveLength(0);
});

test("declared generic Capsule Cloudflare inputs and outputs are wired from source shape", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      variableMapping: {
        project_name: "yuru-e2e",
        enable_cloudflare_resources: true,
      },
      outputAllowlist: {
        url: { from: "url", type: "url" },
      },
    },
  });
  await putConnectionWithProviderEnv(store, {
    ...cloudflareConnection(
      "conn_cloudflare_scope",
      seeded.capsule.workspaceId,
    ),
    scopeHints: {
      accountId: "acct_scope_123",
      moduleInputDefaults: cloudflareModuleInputDefaults({
        accountId: "acct_scope_123",
      }),
    },
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_cloudflare_scope",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        rootAlias: "main",
        connectionId: "conn_cloudflare_scope",
      },
    ],
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  const sourcesService = new SourcesService({
    store,
    now: () => new Date("2026-06-07T00:00:00.000Z"),
    newId: (prefix) => `${prefix}_source_shape`,
    readCapsuleSourceFiles: () =>
      Promise.resolve([
        {
          path: "main.tf",
          text: `
terraform {
  required_providers {
    cloudflare = {
      source = "cloudflare/cloudflare"
    }
  }
}

variable "project_name" {
  type = string
}

variable "enable_cloudflare_resources" {
  type = bool
}

variable "cloudflare_account_id" {
  type = string
}

output "url" {
  value = "https://yuru-e2e.example"
}

output "cloudflare_d1_database_id" {
  value = "db-id"
}

output "cloudflare_kv_namespace_id" {
  value = "kv-id"
}

output "build_metadata" {
  value = {
    post_apply = []
  }
}
`,
        },
        {
          path: "modules/child/variables.tf",
          text: `
variable "account_id" {
  type = string
}
`,
        },
      ]),
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
    sourcesService,
  });

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.status).toEqual("succeeded");
  const root = runner.planJobs[0]!.generatedRoot!.files;
  expect(root["main.tf"]).toContain('project_name = "yuru-e2e"');
  expect(root["main.tf"]).toContain("enable_cloudflare_resources = true");
  expect(root["main.tf"]).toContain('cloudflare_account_id = "acct_scope_123"');
  expect(root["main.tf"]).not.toContain('\n  account_id = "acct_scope_123"');
  expect(root["outputs.tf"]).toContain('output "cloudflare_d1_database_id"');
  expect(root["outputs.tf"]).toContain('output "cloudflare_kv_namespace_id"');
  expect(root["outputs.tf"]!.match(/output "build_metadata"/g)).toHaveLength(1);
});

test("Destroy Plan keeps declared provider defaults from its applied module without compatibility admission", async () => {
  const store = new LegacyFlatCompatibilityReportReadStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: { modulePath: "deploy/runtime", variableMapping: {
      project_name: "generic-inputs", explicit_label: "operator-choice",
    } },
  });
  const { workspaceId: _workspaceId, ...connectionBase } =
    cloudflareConnection("conn_personal_destroy_defaults", seeded.workspace.id);
  const connection: ProviderConnection = {
    ...connectionBase, scope: "personal", ownerAccountId: seeded.workspace.ownerUserId,
    scopeHints: { moduleInputDefaults: {
      provider_account: "fixture-account", provider_endpoint: "fixture-endpoint",
      explicit_label: "provider-default", nested_only: "must-not-inject",
      never_declared: "must-not-inject",
    } },
  };
  await store.putConnection(connection);
  await transitionProviderBindingSetForFixture(store, {
    id: "bindings_destroy_defaults", workspaceId: seeded.workspace.id,
    capsuleId: seeded.capsule.id, environment: seeded.capsule.environment,
    bindings: [{ provider: FIXTURE_CLOUDFLARE_PROVIDER, moduleLocalName: "cloudflare",
      connectionId: connection.id }],
    createdAt: seeded.capsule.createdAt, updatedAt: seeded.capsule.updatedAt,
  });
  const sourcesService = new SourcesService({ store, readCapsuleSourceFiles: async () => [
    { path: "main.tf", text: `terraform {
  required_providers {
    cloudflare = { source = "cloudflare/cloudflare" }
  }
}
${["project_name", "provider_account", "provider_endpoint", "explicit_label"].map((name) =>
  `variable "${name}" {\n  type = string\n}`).join("\n")}
output "launch_url" { value = "https://generic-inputs.example.test" }
` },
    { path: "nested/variables.tf", text: 'variable "nested_only" { type = string }\n' },
  ] });
  const sourceReads: Array<{ id: string; modulePath?: string }> = [];
  const readSource = sourcesService.readCapsuleSourceFiles.bind(sourcesService);
  sourcesService.readCapsuleSourceFiles = (snapshot, options) => {
    sourceReads.push({ id: snapshot.id, modulePath: options?.modulePath });
    return readSource(snapshot, options);
  };
  const profile = multiProviderRunnerProfile();
  const vault = countingProviderVault();
  const controller = controllerWith(store, runner, { sourcesService,
    runnerProfiles: [profile], defaultRunnerProfileId: profile.id, vault: vault.vault as never });
  const create = await controller.createCapsulePlan(seeded.capsule.id);
  expect(create.planRun.status).toBe("succeeded");
  const applied = await controller.createApplyRun({ planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun) });
  expect(applied.applyRun.status).toBe("succeeded");
  await store.putSourceSnapshot({ ...seeded.snapshot, id: "snap_unapplied_newer",
    archiveRef: "workspaces/other/source-new.tar.zst", fetchedAt: "2026-06-08T00:00:00.000Z" });
  sourceReads.length = 0;
  store.failCompatibilityReportReads = true;
  const destroy = await controller.createCapsuleDestroyPlan(seeded.capsule.id);
  expect(destroy.planRun.status).toBe("waiting_approval");
  const job = runner.planJobs[1]!;
  expect(job.variables).toMatchObject({ provider_account: "fixture-account",
    provider_endpoint: "fixture-endpoint", project_name: "generic-inputs", explicit_label: "operator-choice" });
  expect(job.generatedRoot!.files["main.tf"]).toContain('provider_account = "fixture-account"');
  expect(job.generatedRoot!.files["main.tf"]).toContain('provider_endpoint = "fixture-endpoint"');
  expect(job.generatedRoot!.files["main.tf"]).not.toContain("nested_only");
  expect(job.generatedRoot!.files["main.tf"]).not.toContain("never_declared");
  expect(JSON.stringify(job.generatedRoot)).not.toContain("fixture-provider-token");
  expect(destroy.planRun.compatibilityReportId).toBeUndefined();
  expect(destroy.planRun.sourceSnapshotId).toBe(create.planRun.sourceSnapshotId);
  expect(sourceReads).toEqual([{ id: seeded.snapshot.id, modulePath: "deploy/runtime" }]);
  expect(job.sourceArchive?.ref).toBe(seeded.snapshot.archiveRef);
  expect(job.stateScope).toMatchObject({ workspaceId: seeded.workspace.id,
    subject: { kind: "capsule", id: seeded.capsule.id }, environment: "preview", generation: 1 });
  const minted = vault.mintCount;
  await store.putConnection({ ...connection, ownerAccountId: "other-account" });
  await expect(controller.createCapsuleDestroyPlan(seeded.capsule.id)).rejects.toMatchObject({
    code: "permission_denied", details: { reason: "connection_not_owned_by_app_owner" },
  });
  expect(vault.mintCount).toBe(minted);
  expect(runner.planJobs).toHaveLength(2);
});

test("standard Git Capsule variables stay ordinary OpenTofu inputs", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      variableMapping: {
        image_ref: "registry.example.com/app@sha256:abc",
        release_tag: "v1.2.3",
        version: "1.2.3",
      },
    },
  });
  await putConnectionWithProviderEnv(store, {
    ...cloudflareConnection(
      "conn_cloudflare_scope",
      seeded.capsule.workspaceId,
    ),
    scopeHints: { accountId: "acct_scope_123" },
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_cloudflare_scope",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        rootAlias: "main",
        connectionId: "conn_cloudflare_scope",
      },
    ],
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.status).toEqual("succeeded");
  const planJob = runner.planJobs[0]!;
  const mainTf = planJob.generatedRoot!.files["main.tf"]!;
  expect(mainTf).toContain('image_ref = "registry.example.com/app@sha256:abc"');
  expect(mainTf).toContain('release_tag = "v1.2.3"');
  expect(mainTf).toContain('version = "1.2.3"');
});

test("app_url stays an ordinary OpenTofu input without publicEndpoint mapping", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      variableMapping: {
        app_url: "https://community.example.com",
        cloudflare: {
          account_id: null,
          api_base_url: null,
        },
      },
      store: {
        order: 100,
        surface: "service",
        kind: "worker",
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        suggestedName: "plain-app",
        badge: { ja: "追加候補", en: "Installable" },
        name: { ja: "Plain App", en: "Plain App" },
        description: { ja: "テスト", en: "Test" },
        inputs: [],
      },
    },
  });
  await putConnectionWithProviderEnv(store, {
    ...cloudflareConnection(
      "conn_cloudflare_managed_plain",
      seeded.capsule.workspaceId,
    ),
    scopeHints: {
      providerConfig: {
        base_url: "https://operator.example.test/compat/example/v1",
      },
      accountId: "ts_acc_takosumi_cloud",
    },
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_cloudflare_managed_plain",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        rootAlias: "main",
        connectionId: "conn_cloudflare_managed_plain",
      },
    ],
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.status).toEqual("succeeded");
  const mainTf = runner.planJobs[0]!.generatedRoot!.files["main.tf"]!;
  expect(mainTf).toContain('app_url = "https://community.example.com"');
  await expect(
    store.getPublicHostReservation("community.example.com"),
  ).resolves.toBeUndefined();
});

test("generic Capsule setup variables are filtered to the declared OpenTofu module interface", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const releaseImages = {
    runtime: "registry.cloudflare.com/acc/takos-worker-runtime:0.10.0-abcdef",
    executor: "registry.cloudflare.com/acc/takos-agent:0.10.0-abcdef",
  };
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      variableMapping: {
        project_name: "takos-release",
        undeclared_runtime_options: releaseImages,
        takosumi_accounts_client_id: "toc_123",
        takosumi_accounts_issuer_url: "https://app.takosumi.com",
        takosumi_accounts_redirect_uri:
          "https://takos-release.app.takos.jp/auth/oidc/callback",
        takosumi_accounts_url: "https://app.takosumi.com",
        worker_name: "takos-release",
      },
    },
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_no_release_images",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready",
    findings: [],
    ...CLOUDFLARE_ROOT_COMPATIBILITY_GRAPH,
    resources: [
      {
        type: "cloudflare_workers_script",
        count: 1,
        allowed: true,
      },
    ],
    dataSources: [],
    provisioners: [],
    rootModuleVariables: ["project_name"],
    rootModuleOutputs: [{ name: "url", sensitive: false, ephemeral: false }],
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan(
    seeded.capsule.id,
    {},
    { compatibilityReportId: "caprep_no_release_images" },
  );

  expect(planRun.status).toEqual("succeeded");
  const planMainTf = runner.planJobs[0]!.generatedRoot!.files["main.tf"]!;
  expect(planMainTf).toContain('project_name = "takos-release"');
  expect(planMainTf).not.toContain("undeclared_runtime_options");
  expect(planMainTf).not.toContain("takos-worker-runtime:0.10.0-abcdef");
  expect(planMainTf).not.toContain("takos-agent:0.10.0-abcdef");
  expect(planMainTf).not.toContain("takosumi_accounts_client_id");
  expect(planMainTf).not.toContain("takosumi_accounts_issuer_url");
  expect(planMainTf).not.toContain("takosumi_accounts_redirect_uri");
  expect(planMainTf).not.toContain("takosumi_accounts_url");
  expect(planMainTf).not.toContain("worker_name");

  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toEqual("succeeded");
  expect(runner.applyJobs).toHaveLength(1);
  expect(runner.applyJobs[0]!.generatedRoot!.files["main.tf"]).toEqual(
    planMainTf,
  );
});

test("generic Capsule with known empty module interface receives no setup variables", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      variableMapping: {
        project_name: "takos-release",
        undeclared_runtime_options: {
          runtime:
            "registry.cloudflare.com/acc/takos-worker-runtime:0.10.0-abcdef",
        },
        takosumi_accounts_client_id: "toc_123",
        takosumi_accounts_issuer_url: "https://app.takosumi.com",
        takosumi_accounts_redirect_uri:
          "https://takos-release.app.takos.jp/auth/oidc/callback",
        takosumi_accounts_url: "https://app.takosumi.com",
        worker_name: "takos-release",
      },
    },
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_no_inputs",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready",
    findings: [],
    ...CLOUDFLARE_ROOT_COMPATIBILITY_GRAPH,
    resources: [
      {
        type: "cloudflare_workers_script",
        count: 1,
        allowed: true,
      },
    ],
    dataSources: [],
    provisioners: [],
    rootModuleVariables: [],
    rootModuleOutputs: [],
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan(
    seeded.capsule.id,
    {},
    { compatibilityReportId: "caprep_no_inputs" },
  );

  expect(planRun.status).toEqual("succeeded");
  const planMainTf = runner.planJobs[0]!.generatedRoot!.files["main.tf"]!;
  expect(planMainTf).toContain('module "child"');
  expect(planMainTf).not.toContain("project_name");
  expect(planMainTf).not.toContain("undeclared_runtime_options");
  expect(planMainTf).not.toContain("takosumi_accounts_client_id");
  expect(planMainTf).not.toContain("takosumi_accounts_issuer_url");
  expect(planMainTf).not.toContain("takosumi_accounts_redirect_uri");
  expect(planMainTf).not.toContain("takosumi_accounts_url");
  expect(planMainTf).not.toContain("worker_name");
});

test("explicit Cloudflare Capsule variables override provider scope hint defaults", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      variableMapping: {
        cloudflare: { account_id: "acct_explicit_456", zone_id: "zone_789" },
      },
    },
  });
  await putConnectionWithProviderEnv(store, {
    ...cloudflareConnection(
      "conn_cloudflare_scope",
      seeded.capsule.workspaceId,
    ),
    scopeHints: { accountId: "acct_scope_123" },
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_cloudflare_scope",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        rootAlias: "main",
        connectionId: "conn_cloudflare_scope",
      },
    ],
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.status).toEqual("succeeded");
  const mainTf = runner.planJobs[0]!.generatedRoot!.files["main.tf"]!;
  expect(mainTf).toContain('\\"account_id\\":\\"acct_explicit_456\\"');
  expect(mainTf).toContain('\\"zone_id\\":\\"zone_789\\"');
  expect(mainTf).not.toContain("acct_scope_123");
  expect(mainTf).not.toContain("fixture-provider-token");
});

test("capsule plan treats sourceArchive as the selected module subtree", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await store.putSource({
    ...seeded.source,
    defaultPath: "deploy/opentofu",
  });
  await store.putSourceSnapshot({
    ...seeded.snapshot,
    path: "deploy/opentofu",
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.status).toEqual("succeeded");
  expect(planRun.sourceSnapshotId).toEqual(seeded.snapshot.id);
  expect(planRun.source.kind).toEqual("git");
  expect(planRun.source).toHaveProperty(
    "commit",
    seeded.snapshot.resolvedCommit,
  );
  expect("modulePath" in planRun.source).toBe(false);
  expect(runner.planJobs).toHaveLength(1);
  expect(runner.planJobs[0]?.sourceArchive).toEqual({
    ref: ARCHIVE_KEY,
    digest: FIXTURE_ARCHIVE_DIGEST,
  });
  expect("modulePath" in runner.planJobs[0]!.planRun.source).toBe(false);
});

test("capsule plan resolves the latest SourceSnapshot for the Source ref and path", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  const modulePath = "deploy/opentofu";
  const selectedArchiveKey =
    "workspaces/ws_test001/sources/src_fixture/snapshots/snap_module_path/source.tar.zst";
  await store.putSource({
    ...seeded.source,
    defaultPath: modulePath,
  });
  await store.putSourceSnapshot({
    ...seeded.snapshot,
    id: "snap_module_path",
    path: modulePath,
    archiveRef: selectedArchiveKey,
    fetchedByRunId: "run_module_path_sync",
    fetchedAt: "2026-06-06T00:00:01.000Z",
  });
  await store.putSourceSnapshot({
    ...seeded.snapshot,
    id: "snap_wrong_path_newer",
    path: ".",
    archiveRef:
      "workspaces/ws_test001/sources/src_fixture/snapshots/snap_wrong_path_newer/source.tar.zst",
    fetchedByRunId: "run_wrong_path_sync",
    fetchedAt: "2026-06-06T00:00:02.000Z",
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.status).toEqual("succeeded");
  expect(planRun.sourceSnapshotId).toEqual("snap_module_path");
  expect(runner.planJobs).toHaveLength(1);
  expect(runner.planJobs[0]?.sourceArchive).toEqual({
    ref: selectedArchiveKey,
    digest: FIXTURE_ARCHIVE_DIGEST,
  });
});

test("repository install UX pins the initial Plan snapshot, then applied lineage permits a newer update snapshot", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const installUxDigest =
    "sha256:1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef";
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      internal: {
        reason: "per_install_overrides",
        sourceSnapshotId: "snap_fixture",
        repositoryInstallUxDigest: installUxDigest,
      },
      installExperience: {
        repositoryInstallUx: { status: "accepted" },
      },
    },
  });
  await store.putSourceSnapshot({
    ...seeded.snapshot,
    repositoryManifest: {
      status: "present",
      digest: installUxDigest,
      document: {
        apiVersion: "takosumi.com/v1",
        kind: "Repository",
        install: { modules: { ".": { inputs: [] } } },
      },
    },
  });
  await store.putSourceSnapshot({
    ...seeded.snapshot,
    id: "snap_newer_before_initial_plan",
    resolvedCommit: "bbbbbb0123456789abcdef0123456789abcdef01",
    archiveRef:
      "workspaces/ws_test001/sources/src_fixture/snapshots/snap_newer_before_initial_plan/source.tar.zst",
    fetchedByRunId: "run_newer_before_initial_plan_sync",
    fetchedAt: "2026-06-06T00:00:10.000Z",
  });
  const controller = controllerWith(store, runner);

  const initial = await controller.createCapsulePlan(seeded.capsule.id);
  expect(initial.planRun.sourceSnapshotId).toBe("snap_fixture");
  const applied = await controller.createApplyRun({
    planRunId: initial.planRun.id,
    expected: applyExpectedGuardFromPlanRun(initial.planRun),
  });
  expect(applied.capsule?.currentStateVersionId).toBeDefined();

  const update = await controller.createCapsulePlan(seeded.capsule.id);
  expect(update.planRun.sourceSnapshotId).toBe(
    "snap_newer_before_initial_plan",
  );
});

test("ordinary update plans follow the SourceSnapshot lane adopted by the current StateVersion", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  const releaseRef = "refs/heads/release/v2";
  const releaseSnapshot = {
    ...seeded.snapshot,
    id: "snap_release_v2_applied",
    ref: releaseRef,
    resolvedCommit: "1111111111111111111111111111111111111111",
    archiveRef:
      "workspaces/ws_test001/sources/src_fixture/snapshots/snap_release_v2_applied/source.tar.zst",
    fetchedByRunId: "run_release_v2_applied_sync",
    fetchedAt: "2026-06-06T00:00:01.000Z",
  };
  const releaseNextSnapshot = {
    ...releaseSnapshot,
    id: "snap_release_v2_next",
    resolvedCommit: "2222222222222222222222222222222222222222",
    archiveRef:
      "workspaces/ws_test001/sources/src_fixture/snapshots/snap_release_v2_next/source.tar.zst",
    fetchedByRunId: "run_release_v2_next_sync",
    fetchedAt: "2026-06-06T00:00:03.000Z",
  };
  await store.putSourceSnapshot(releaseSnapshot);

  const controller = controllerWith(store, runner);
  const initial = await controller.createCapsulePlan(seeded.capsule.id);
  await controller.createApplyRun({
    planRunId: initial.planRun.id,
    expected: applyExpectedGuardFromPlanRun(initial.planRun),
  });
  const revision = await controller.createCapsulePlan(
    seeded.capsule.id,
    {},
    { sourceSnapshotId: releaseSnapshot.id },
  );
  await controller.createApplyRun({
    planRunId: revision.planRun.id,
    expected: applyExpectedGuardFromPlanRun(revision.planRun),
  });

  // A newer snapshot on the shared Source default lane must not pull this
  // Capsule back to `main`; only the lane adopted by the successful revision
  // Apply is eligible for its next ordinary plan.
  await store.putSourceSnapshot({
    ...seeded.snapshot,
    id: "snap_main_newest",
    resolvedCommit: "3333333333333333333333333333333333333333",
    archiveRef:
      "workspaces/ws_test001/sources/src_fixture/snapshots/snap_main_newest/source.tar.zst",
    fetchedByRunId: "run_main_newest_sync",
    fetchedAt: "2026-06-06T00:00:04.000Z",
  });
  await store.putSourceSnapshot(releaseNextSnapshot);

  const ordinaryUpdate = await controller.createCapsulePlan(seeded.capsule.id);
  expect(ordinaryUpdate.planRun.sourceSnapshotId).toBe(releaseNextSnapshot.id);
});

test("repository install UX initial Plan fails closed when its snapshot pin is missing or mismatched", async () => {
  const missingStore = new InMemoryOpenTofuControlStore();
  const missing = await seedRunnableCapsuleModel(missingStore, {
    environment: "preview",
    installConfig: {
      installExperience: {
        repositoryInstallUx: { status: "accepted" },
      },
    },
  });
  await expect(
    controllerWith(missingStore, recordingRunner()).createCapsulePlan(
      missing.capsule.id,
    ),
  ).rejects.toThrow(/repository_install_ux_snapshot_missing/u);

  const mismatchStore = new InMemoryOpenTofuControlStore();
  const mismatch = await seedRunnableCapsuleModel(mismatchStore, {
    environment: "preview",
    installConfig: {
      internal: {
        reason: "per_install_overrides",
        sourceSnapshotId: "snap_fixture",
        repositoryInstallUxDigest:
          "sha256:1234567890abcdef1234567890abcdef1234567890abcdef1234567890abcdef",
      },
      installExperience: {
        repositoryInstallUx: { status: "accepted" },
      },
    },
  });
  await expect(
    controllerWith(mismatchStore, recordingRunner()).createCapsulePlan(
      mismatch.capsule.id,
    ),
  ).rejects.toThrow(/repository_install_ux_snapshot_mismatch/u);
});

test("capsule destroy-plan pins the active StateVersion source snapshot instead of the latest Git snapshot", async () => {
  const { store, runner, controller } = await seededController();

  const create = await controller.createCapsulePlan("cap_fixture1");
  const created = await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  expect(created.capsule?.currentStateVersionId).toBeDefined();

  const newerArchiveKey =
    "workspaces/ws_test001/sources/src_fixture/snapshots/snap_newer_after_apply/source.tar.zst";
  await store.putSourceSnapshot({
    id: "snap_newer_after_apply",
    origin: "git",
    workspaceId: "ws_test001",
    sourceId: "src_fixture",
    url: "https://git.example.com/example/app.git",
    ref: "main",
    resolvedCommit: "bbbbbb0123456789abcdef0123456789abcdef01",
    path: ".",
    archiveRef: newerArchiveKey,
    archiveDigest: FIXTURE_ARCHIVE_DIGEST,
    archiveSizeBytes: 1024,
    fetchedByRunId: "run_newer_after_apply_sync",
    fetchedAt: "2026-06-06T00:00:10.000Z",
  });

  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");

  expect(destroy.planRun.operation).toEqual("destroy");
  expect(destroy.planRun.sourceSnapshotId).toEqual("snap_fixture");
  expect(destroy.planRun.status).toEqual("waiting_approval");
  expect(runner.planJobs).toHaveLength(2);
  expect(runner.planJobs[1]?.sourceArchive).toEqual({
    ref: ARCHIVE_KEY,
    digest: FIXTURE_ARCHIVE_DIGEST,
  });
  expect(runner.planJobs[1]?.sourceArchive?.ref).not.toEqual(newerArchiveKey);
  expect(runner.planJobs[1]?.generatedRoot?.files["outputs.tf"]).toBe("");
  expect(runner.planJobs[1]?.outputAllowlist).toEqual({});
});

test("stateful Capsule destroy pins the applied PlanRun module path after InstallConfig changes", async () => {
  const { store, runner, controller } = await seededController({
    environment: "preview",
    installConfig: { modulePath: "deploy/opentofu" },
  });
  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const installConfig = await store.getInstallConfig("cfg_fixture");
  expect(installConfig?.modulePath).toBe("deploy/opentofu");
  await store.putInstallConfig({
    ...installConfig!,
    modulePath: ".",
    updatedAt: "2026-06-06T00:00:20.000Z",
  });

  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");

  expect(destroy.planRun.source).toMatchObject({
    kind: "git",
    modulePath: "deploy/opentofu",
  });
  expect(runner.planJobs[1]?.planRun.source).toMatchObject({
    kind: "git",
    modulePath: "deploy/opentofu",
  });
});

test("stateful Git Capsule destroy ignores a legacy flat CompatibilityReport and reuses applied provider provenance", async () => {
  const store = new LegacyFlatCompatibilityReportReadStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const create = await controller.createCapsulePlan(seeded.capsule.id);
  const applied = await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const appliedPlan = await store.getPlanRun(create.planRun.id);
  expect(appliedPlan?.sourceSnapshotId).toBe("snap_fixture");
  expect(appliedPlan?.requiredProviders).toEqual([
    FIXTURE_CLOUDFLARE_PROVIDER,
  ]);
  expect(appliedPlan?.requiredProviderRequirements).toBeDefined();

  // Simulate a pre-field applied PlanRun while retaining the source-only
  // provider mirror. The report id points at a physical legacy flat row; its
  // parser deliberately throws and must never be reached by destroy.
  const {
    requiredProviderRequirements: _exact,
    appliedApplyRunId: _appliedMarker,
    ...legacyAppliedPlan
  } = appliedPlan!;
  await store.putPlanRun(legacyAppliedPlan);
  const currentCapsule = await store.getCapsule(seeded.capsule.id);
  await store.putCapsule({
    ...currentCapsule!,
    compatibilityReportId: "caprep_legacy_flat",
    compatibilityStatus: "ready",
  });
  store.failCompatibilityReportReads = true;

  const destroy = await controller.createCapsuleDestroyPlan(seeded.capsule.id);

  expect(destroy.planRun.status).toBe("waiting_approval");
  expect(destroy.planRun.compatibilityReportId).toBeUndefined();
  expect(destroy.planRun.sourceSnapshotId).toBe(
    appliedPlan?.sourceSnapshotId,
  );
  expect(destroy.planRun.requiredProviders).toEqual(
    appliedPlan?.requiredProviders,
  );
  expect(destroy.planRun.requiredProviderRequirements).toEqual([
    {
      source: FIXTURE_CLOUDFLARE_PROVIDER,
      moduleLocalName: "cloudflare",
      allowed: true,
      credentialRequired: true,
    },
  ]);
  expect(runner.planJobs).toHaveLength(2);
  expect(runner.planJobs[1]?.sourceArchive).toEqual({
    ref: ARCHIVE_KEY,
    digest: FIXTURE_ARCHIVE_DIGEST,
  });
  expect(runner.planJobs[1]?.planRun.requiredProviderRequirements).toEqual(
    destroy.planRun.requiredProviderRequirements,
  );
  expect(runner.planJobs[1]?.generatedRoot?.files["versions.tf"]).toContain(
    FIXTURE_CLOUDFLARE_PROVIDER,
  );

  // The same unreadable legacy report must remain irrelevant at apply time:
  // RunVerification and provider-binding minting both derive teardown inputs
  // from the persisted destroy PlanRun instead of reopening the report row.
  await controller.approveRun(destroy.planRun.id);
  const destroyed = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });
  expect(destroyed.applyRun.status).toBe("succeeded");
  expect(runner.destroyJobs).toHaveLength(1);
  expect((await store.getCapsule(seeded.capsule.id))?.status).toBe("destroyed");

  // Keep the successful apply in the setup explicit: the current StateVersion
  // is the provenance source used above, not a report-derived fallback.
  expect(applied.applyRun.status).toBe("succeeded");
});

test("stateful Git Capsule destroy omits a legacy OpenTofu builtin from provider inventory", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await seedProviderConnections(store, seeded.capsule, {
    requiredProviders: LEGACY_DESTROY_PROVIDERS,
  });
  const runner = recordingRunner({
    requiredProviders: LEGACY_DESTROY_PROVIDERS,
  });
  // This profile deliberately uses wildcard provider admission so the fixture
  // does not need synthetic mirror evidence for random/tls; the test focuses
  // on destroy inventory normalization.
  const profile = multiProviderRunnerProfile(["*"]);
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const create = await controller.createCapsulePlan(seeded.capsule.id);
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const appliedPlan = await store.getPlanRun(create.planRun.id);
  expect(appliedPlan).toBeDefined();
  await store.putPlanRun({
    ...appliedPlan!,
    requiredProviders: [
      ...LEGACY_DESTROY_PROVIDERS,
      OPENTOFU_BUILTIN_PROVIDER,
    ],
    requiredProviderRequirements: [
      ...LEGACY_DESTROY_REQUIREMENTS,
      {
        source: OPENTOFU_BUILTIN_PROVIDER,
        moduleLocalName: "terraform",
        allowed: true,
        credentialRequired: true,
      },
    ],
  });

  const destroy = await controller.createCapsuleDestroyPlan(seeded.capsule.id);

  expect(destroy.planRun.requiredProviders).toEqual(
    LEGACY_DESTROY_PROVIDERS,
  );
  expect(destroy.planRun.requiredProviderRequirements).toEqual(
    LEGACY_DESTROY_REQUIREMENTS,
  );
  const job = runner.planJobs[1];
  expect(job?.planRun.requiredProviders).toEqual(LEGACY_DESTROY_PROVIDERS);
  expect(job?.planRun.requiredProviderRequirements).toEqual(
    LEGACY_DESTROY_REQUIREMENTS,
  );
  const generatedRoot = job?.generatedRoot;
  expect(generatedRoot).toBeDefined();
  const versions = generatedRoot?.files["versions.tf"] ?? "";
  expect(versions).toContain(
    'source = "registry.opentofu.org/cloudflare/cloudflare"',
  );
  expect(versions).toContain(
    'source = "registry.opentofu.org/hashicorp/random"',
  );
  expect(versions).toContain(
    'source = "registry.opentofu.org/hashicorp/tls"',
  );
  expect(versions).toContain('version = "= 4.47.0"');
  expect(versions).toContain('version = "= 3.6.2"');
  expect(versions).toContain('version = "= 4.0.6"');
  expect(versions).not.toContain(OPENTOFU_BUILTIN_PROVIDER);
  expect(generatedRoot?.files["main.tf"] ?? "").not.toContain(
    OPENTOFU_BUILTIN_PROVIDER,
  );
  expect(
    job?.credentials?.manifest.bindings.map(
      (binding) => binding.providerSource,
    ),
  ).toEqual(LEGACY_DESTROY_PROVIDERS);
});

test("stateful Capsule destroy fails closed when current StateVersion PlanRun provenance is missing", async () => {
  const { store, runner, controller } = await seededController({
    environment: "preview",
  });
  const create = await controller.createCapsulePlan("cap_fixture1");
  const applied = await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const stateVersion = await store.getStateVersion(
    applied.applyRun.stateVersionId!,
  );
  expect(stateVersion).toBeDefined();
  await store.putStateVersion({
    ...stateVersion!,
    createdByRunId: "apply_missing_provenance",
  });

  await expect(
    controller.createCapsuleDestroyPlan("cap_fixture1"),
  ).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "destroy_provenance_missing" },
  });
  expect(runner.planJobs).toHaveLength(1);
});

test("stateful Capsule destroy rejects a cross-scope current StateVersion", async () => {
  const { store, runner, controller } = await seededController({
    environment: "preview",
  });
  const create = await controller.createCapsulePlan("cap_fixture1");
  const applied = await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const stateVersion = await store.getStateVersion(
    applied.applyRun.stateVersionId!,
  );
  expect(stateVersion).toBeDefined();
  await store.putStateVersion({
    ...stateVersion!,
    workspaceId: "ws_other",
  });

  await expect(
    controller.createCapsuleDestroyPlan("cap_fixture1"),
  ).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "destroy_provenance_missing" },
  });
  expect(runner.planJobs).toHaveLength(1);
});

test("stateful Capsule destroy fences provenance when the Capsule advances during Plan creation", async () => {
  const store = new CapsuleStateMutationOnReadStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, runner, {
    runnerProfiles: [multiProviderRunnerProfile()],
    defaultRunnerProfileId: multiProviderRunnerProfile().id,
  });
  const create = await controller.createCapsulePlan("cap_fixture1");
  const applied = await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const capsule = await store.getCapsule("cap_fixture1");
  expect(capsule).toBeDefined();
  store.armCapsuleMutation(2, {
    currentStateVersionId: "state_intervening_apply",
    currentStateGeneration: capsule!.currentStateGeneration + 1,
  });

  await expect(
    controller.createCapsuleDestroyPlan("cap_fixture1"),
  ).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "destroy_provenance_changed" },
  });
  expect(runner.planJobs).toHaveLength(1);
  expect(applied.applyRun.status).toBe("succeeded");
});

test("unapplied Capsule destroy fences an exact no-state cursor against a 0-to-1 race", async () => {
  const store = new CapsuleStateMutationOnReadStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });
  const capsule = await store.getCapsule(seeded.capsule.id);
  expect(capsule?.currentStateVersionId).toBeUndefined();
  expect(capsule?.currentStateGeneration).toBe(0);
  store.armCapsuleMutation(2, {
    currentStateVersionId: "state_intervening_apply",
    currentStateGeneration: 1,
  });

  await expect(
    controller.createCapsuleDestroyPlan(seeded.capsule.id),
  ).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "destroy_provenance_changed" },
  });
  expect(runner.planJobs).toHaveLength(0);
});

test("pre-v1 Resource Shape backing Capsule destroys from state without rebuilding its retired artifact", async () => {
  const { store, runner, controller } = await seededController({
    installConfigId: "cfg-internal-resource-shape-backing-capsule",
  });
  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });

  const appliedPlan = await store.getPlanRun(create.planRun.id);
  const activeCapsule = await store.getCapsule("cap_fixture1");
  expect(appliedPlan?.appliedApplyRunId).toBeDefined();
  expect(activeCapsule?.currentStateGeneration).toBe(1);
  const {
    requiredProviderRequirements: _exact,
    appliedApplyRunId: _appliedMarker,
    ...legacyAppliedPlan
  } = appliedPlan!;
  await store.putPlanRun({
    ...legacyAppliedPlan,
    source: {
      kind: "local",
      path: "/resource-shape/cloudflare-kv-store",
    } as never,
    sourceSnapshotId: "snap_legacy_generated_root",
  });
  await store.putCapsule({
    ...activeCapsule!,
    sourceId: undefined as never,
  });

  const historicalBindingSet = await store.getProviderBindingSetByCapsule(
    "cap_fixture1",
    "preview",
  );
  expect(historicalBindingSet).toBeDefined();
  await transitionProviderBindingSetForFixture(store, {
    ...historicalBindingSet!,
    // Pre-v1 rows only carried provider + connection identity. The legacy
    // mint resolver may match this source-only default to the provider type's
    // historical local name while exact new runs remain fail-closed.
    bindings: historicalBindingSet!.bindings.map(
      ({ moduleLocalName: _moduleLocalName, ...binding }) => binding,
    ),
  });

  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");

  expect(destroy.planRun.operation).toBe("destroy");
  expect(destroy.planRun.source.kind).toBe("operator_module");
  expect(destroy.planRun.sourceSnapshotId).toBeUndefined();
  expect(destroy.planRun.status).toBe("waiting_approval");
  expect(runner.planJobs).toHaveLength(2);
  expect(runner.planJobs[1]?.generatedRoot).toBeDefined();
  expect(runner.planJobs[1]?.operatorModule?.files).toHaveLength(1);
  expect(runner.planJobs[1]?.legacySourcelessDestroyRecovery).toBe(true);
  expect(runner.planJobs[1]?.sourceArchive).toBeUndefined();
  expect(runner.planJobs[1]?.stateScope).toMatchObject({
    workspaceId: "ws_test001",
    subject: { kind: "capsule", id: "cap_fixture1" },
    environment: "preview",
    generation: 1,
  });

  await controller.approveRun(destroy.planRun.id);
  const destroyed = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(destroyed.applyRun.status).toBe("succeeded");
  expect(runner.destroyJobs).toHaveLength(1);
  expect(runner.destroyJobs[0]?.generatedRoot).toBeDefined();
  expect(runner.destroyJobs[0]?.operatorModule?.files).toHaveLength(1);
  expect(runner.destroyJobs[0]?.legacySourcelessDestroyRecovery).toBe(true);
  expect(runner.destroyJobs[0]?.sourceArchive).toBeUndefined();
  expect(runner.destroyJobs[0]?.stateScope).toMatchObject({
    workspaceId: "ws_test001",
    subject: { kind: "capsule", id: "cap_fixture1" },
    environment: "preview",
    generation: 2,
  });
  expect((await store.getCapsule("cap_fixture1"))?.status).toBe("destroyed");
});

test("legacy source-less destroy omits a legacy OpenTofu builtin from provider inventory", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await seedProviderConnections(store, seeded.capsule, {
    requiredProviders: LEGACY_DESTROY_PROVIDERS,
  });
  const runner = recordingRunner({
    requiredProviders: LEGACY_DESTROY_PROVIDERS,
  });
  // This profile deliberately uses wildcard provider admission so the fixture
  // does not need synthetic mirror evidence for random/tls; the test focuses
  // on destroy inventory normalization.
  const profile = multiProviderRunnerProfile(["*"]);
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const create = await controller.createCapsulePlan(seeded.capsule.id);
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const appliedPlan = await store.getPlanRun(create.planRun.id);
  const activeCapsule = await store.getCapsule(seeded.capsule.id);
  expect(appliedPlan).toBeDefined();
  expect(activeCapsule).toBeDefined();
  await store.putPlanRun({
    ...appliedPlan!,
    source: {
      kind: "local",
      path: "/resource-shape/legacy-generated-root",
    } as never,
    sourceSnapshotId: "snap_legacy_generated_root",
    requiredProviders: [
      ...LEGACY_DESTROY_PROVIDERS,
      OPENTOFU_BUILTIN_PROVIDER,
    ],
    requiredProviderRequirements: [
      ...LEGACY_DESTROY_REQUIREMENTS,
      {
        source: OPENTOFU_BUILTIN_PROVIDER,
        moduleLocalName: "terraform",
        allowed: true,
        credentialRequired: true,
      },
    ],
  });
  await store.putCapsule({
    ...activeCapsule!,
    sourceId: undefined as never,
  });

  const context = { actor: "legacy-uninstall-owner" };
  const options = { idempotencyKey: "legacy-uninstall-retry" };
  const destroy = await controller.createCapsuleDestroyPlan(seeded.capsule.id, context, options);
  expect((await controller.createCapsuleDestroyPlan(seeded.capsule.id, context, options)).planRun.id)
    .toBe(destroy.planRun.id);
  expect(runner.planJobs).toHaveLength(2);
  expect(runner.destroyJobs).toHaveLength(0);

  expect(destroy.planRun.requiredProviders).toEqual(
    LEGACY_DESTROY_PROVIDERS,
  );
  expect(destroy.planRun.requiredProviderRequirements).toEqual(
    LEGACY_DESTROY_REQUIREMENTS,
  );
  const job = runner.planJobs[1];
  expect(job?.planRun.requiredProviders).toEqual(LEGACY_DESTROY_PROVIDERS);
  expect(job?.planRun.requiredProviderRequirements).toEqual(
    LEGACY_DESTROY_REQUIREMENTS,
  );
  const generatedRoot = job?.generatedRoot;
  expect(generatedRoot).toBeDefined();
  const versions = generatedRoot?.files["versions.tf"] ?? "";
  expect(versions).toContain(
    'source = "registry.opentofu.org/cloudflare/cloudflare"',
  );
  expect(versions).toContain(
    'source = "registry.opentofu.org/hashicorp/random"',
  );
  expect(versions).toContain(
    'source = "registry.opentofu.org/hashicorp/tls"',
  );
  expect(versions).toContain('version = "= 4.47.0"');
  expect(versions).toContain('version = "= 3.6.2"');
  expect(versions).toContain('version = "= 4.0.6"');
  expect(versions).not.toContain(OPENTOFU_BUILTIN_PROVIDER);
  expect(generatedRoot?.files["main.tf"] ?? "").not.toContain(
    OPENTOFU_BUILTIN_PROVIDER,
  );
  expect(
    job?.credentials?.manifest.bindings.map(
      (binding) => binding.providerSource,
    ),
  ).toEqual(LEGACY_DESTROY_PROVIDERS);
});

test("legacy source-less destroy filters a builtin from pre-field provider inventory", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await seedProviderConnections(store, seeded.capsule, {
    requiredProviders: LEGACY_DESTROY_PROVIDERS,
  });
  const runner = recordingRunner({
    requiredProviders: LEGACY_DESTROY_PROVIDERS,
  });
  const profile = multiProviderRunnerProfile(["*"]);
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const create = await controller.createCapsulePlan(seeded.capsule.id);
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const appliedPlan = await store.getPlanRun(create.planRun.id);
  const activeCapsule = await store.getCapsule(seeded.capsule.id);
  expect(appliedPlan).toBeDefined();
  expect(activeCapsule).toBeDefined();
  const {
    requiredProviderRequirements: _legacyExact,
    ...preFieldAppliedPlan
  } = appliedPlan!;
  await store.putPlanRun({
    ...preFieldAppliedPlan,
    source: {
      kind: "local",
      path: "/resource-shape/legacy-generated-root",
    } as never,
    sourceSnapshotId: "snap_legacy_generated_root",
    requiredProviders: [
      ...LEGACY_DESTROY_PROVIDERS,
      OPENTOFU_BUILTIN_PROVIDER,
    ],
  });
  await store.putCapsule({
    ...activeCapsule!,
    sourceId: undefined as never,
  });

  const destroy = await controller.createCapsuleDestroyPlan(seeded.capsule.id);

  expect(destroy.planRun.requiredProviders).toEqual(
    LEGACY_DESTROY_PROVIDERS,
  );
  expect(destroy.planRun.requiredProviderRequirements).toEqual([
    {
      source: FIXTURE_CLOUDFLARE_PROVIDER,
      moduleLocalName: "cloudflare",
      allowed: true,
      credentialRequired: true,
    },
    {
      source: RANDOM_PROVIDER,
      moduleLocalName: "random",
      allowed: true,
      credentialRequired: true,
    },
    {
      source: TLS_PROVIDER,
      moduleLocalName: "tls",
      allowed: true,
      credentialRequired: true,
    },
  ]);
  const job = runner.planJobs[1];
  expect(job?.generatedRoot).toBeDefined();
  expect(job?.generatedRoot?.files["versions.tf"] ?? "").not.toContain(
    OPENTOFU_BUILTIN_PROVIDER,
  );
  expect(
    job?.credentials?.manifest.bindings.map(
      (binding) => binding.providerSource,
    ),
  ).toEqual(LEGACY_DESTROY_PROVIDERS);
});

test("legacy source-less destroy keeps an explicit builtin-only inventory eligible", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  const bindingSet = await store.getProviderBindingSetByCapsule(
    seeded.capsule.id,
    seeded.capsule.environment,
  );
  expect(bindingSet).toBeDefined();
  await transitionProviderBindingSetForFixture(store, {
    ...bindingSet!,
    bindings: [],
  });

  const runner = recordingRunner({ requiredProviders: [] });
  const profile = multiProviderRunnerProfile(["*"]);
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });
  const create = await controller.createCapsulePlan(seeded.capsule.id);
  expect(create.planRun.requiredProviders).toEqual([]);
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const appliedPlan = await store.getPlanRun(create.planRun.id);
  const activeCapsule = await store.getCapsule(seeded.capsule.id);
  expect(appliedPlan).toBeDefined();
  expect(activeCapsule).toBeDefined();
  await store.putPlanRun({
    ...appliedPlan!,
    source: {
      kind: "local",
      path: "/resource-shape/legacy-generated-root",
    } as never,
    sourceSnapshotId: "snap_legacy_generated_root",
    requiredProviders: [OPENTOFU_BUILTIN_PROVIDER],
    requiredProviderRequirements: [
      {
        source: OPENTOFU_BUILTIN_PROVIDER,
        moduleLocalName: "terraform",
        allowed: true,
      },
    ],
  });
  await store.putCapsule({
    ...activeCapsule!,
    sourceId: undefined as never,
  });

  const destroy = await controller.createCapsuleDestroyPlan(seeded.capsule.id);

  expect(destroy.planRun.requiredProviders).toEqual([]);
  expect(destroy.planRun.requiredProviderRequirements).toEqual([]);
  const job = runner.planJobs[1];
  expect(job?.generatedRoot).toBeDefined();
  expect(job?.generatedRoot?.files["versions.tf"] ?? "").not.toContain(
    OPENTOFU_BUILTIN_PROVIDER,
  );
  expect(job?.generatedRoot?.files["main.tf"] ?? "").not.toContain(
    OPENTOFU_BUILTIN_PROVIDER,
  );
  expect(job?.credentials?.manifest.bindings ?? []).toEqual([]);
});

test("pre-v1 upload projection uses the same state-only delete bridge", async () => {
  const { store, runner, controller } = await seededController();
  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const appliedPlan = await store.getPlanRun(create.planRun.id);
  const activeCapsule = await store.getCapsule("cap_fixture1");
  await store.putPlanRun({
    ...appliedPlan!,
    source: {
      kind: "git",
      url: "https://uploads.takosumi.com/ws_test001",
      commit:
        "c9913a5e25d1c58da061f59d72bb0903be1a25e8b42bfbefb244def32349cbc1",
    },
    sourceSnapshotId: "snap_legacy_upload",
  });
  await store.putCapsule({
    ...activeCapsule!,
    sourceId: undefined as never,
  });

  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");

  expect(destroy.planRun.status).toBe("waiting_approval");
  expect(destroy.planRun.source.kind).toBe("operator_module");
  expect(destroy.planRun.sourceSnapshotId).toBeUndefined();
  expect(runner.planJobs[1]?.operatorModule?.files).toHaveLength(1);
  expect(runner.planJobs[1]?.legacySourcelessDestroyRecovery).toBe(true);
  expect(runner.planJobs[1]?.sourceArchive).toBeUndefined();
  expect(runner.planJobs[1]?.stateScope?.generation).toBe(1);
});

test("capsule destroy remains runnable when its applied CompatibilityReport is no longer admissible", async () => {
  const { store, runner, controller } = await seededController();
  const capsule = await store.getCapsule("cap_fixture1");
  expect(capsule).toBeDefined();
  await store.putCapsuleCompatibilityReport({
    id: "caprep_applied_then_stale",
    sourceId: "src_fixture",
    sourceSnapshotId: "snap_fixture",
    capsuleId: "cap_fixture1",
    modulePath: ".",
    level: "ready",
    findings: [],
    ...CLOUDFLARE_ROOT_COMPATIBILITY_GRAPH,
    resources: [
      {
        type: "cloudflare_workers_script",
        count: 1,
        allowed: true,
      },
    ],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-06T00:00:00.000Z",
  });
  await store.putCapsule({
    ...capsule!,
    compatibilityReportId: "caprep_applied_then_stale",
    compatibilityStatus: "ready",
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  const created = await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  expect(created.applyRun.status).toEqual("succeeded");

  const reportId = create.planRun.compatibilityReportId;
  expect(reportId).toBeDefined();
  const report = await store.getCapsuleCompatibilityReport(reportId!);
  expect(report).toBeDefined();
  await store.putCapsuleCompatibilityReport({
    ...report!,
    level: "needs_patch",
    findings: [
      {
        severity: "warning",
        code: "provider_credentials_in_source",
        message: "the post-apply analyzer now requires a source patch",
      },
    ],
  });

  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  expect(destroy.planRun.compatibilityReportId).toBeUndefined();
  expect(destroy.planRun.policy.reasons).toEqual([]);
  expect(destroy.planRun.diagnostics).toBeUndefined();
  expect(destroy.planRun.status).toEqual("waiting_approval");
  await controller.approveRun(destroy.planRun.id);
  const destroyed = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(destroyed.applyRun.status).toEqual("succeeded");
  expect(runner.destroyJobs).toHaveLength(1);
  expect((await store.getCapsule("cap_fixture1"))?.status).toEqual("destroyed");
});

test("capsule plan uses InstallConfig modulePath inside a repo-root SourceSnapshot", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      modulePath: "deploy/opentofu",
    },
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.status).toEqual("succeeded");
  expect(planRun.source.kind).toEqual("git");
  expect(planRun.source).toHaveProperty("modulePath", "deploy/opentofu");
  expect(runner.planJobs).toHaveLength(1);
  expect(runner.planJobs[0]!.planRun.source).toHaveProperty(
    "modulePath",
    "deploy/opentofu",
  );
});

class CrashBeforePlanInputsStore extends InMemoryOpenTofuControlStore {
  observedPlanRunId: string | undefined;

  override putPlanRun(run: PlanRun): Promise<PlanRun> {
    this.observedPlanRunId = run.id;
    return super.putPlanRun(run);
  }

  override putPlanRunInputs(_inputs: PlanRunInputs): Promise<void> {
    throw new Error("fault after the PlanRun write and before runs_inputs");
  }

  override preparePlanRun(
    input: PreparePlanRunInput,
  ): Promise<PreparePlanRunResult> {
    this.observedPlanRunId = input.run.id;
    throw new Error("fault inside atomic PlanRun preparation");
  }
}

test("capsule plan preparation failure never exposes a queued PlanRun without exact inputs", async () => {
  const store = new CrashBeforePlanInputsStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, runner, {
    enqueueRun: () => Promise.resolve(),
  });

  await expect(controller.createCapsulePlan("cap_fixture1")).rejects.toThrow(
    /fault/,
  );

  expect(store.observedPlanRunId).toBeDefined();
  expect(await store.getPlanRun(store.observedPlanRunId!)).toBeUndefined();
  expect(
    await store.getPlanRunInputs(store.observedPlanRunId!),
  ).toBeUndefined();
  expect(runner.planJobs).toHaveLength(0);
});

test("capsule queued plan fails closed when exact prepared inputs are missing or changed", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await putConnectionWithProviderEnv(store, {
    id: "conn_missing_sidecar",
    scope: "workspace",
    workspaceId: seeded.capsule.workspaceId,
    provider: "registry.opentofu.org/cloudflare/cloudflare",
    kind: "cloudflare_api_token",
    displayName: "Missing sidecar Cloudflare",
    status: "verified",
    scopeJson: {},
    now: sequenceNow(1),
    newId: deterministicIds(),
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_missing_sidecar",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        rootAlias: "main",
        connectionId: "conn_missing_sidecar",
      },
    ],
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  const counted = countingProviderVault();
  const controller = new OpenTofuController({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    runner,
    vault: counted.vault as never,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: sequenceNow(1),
    newId: deterministicIds(),
    enqueueRun: () => Promise.resolve(),
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(planRun.status).toBe("queued");
  expect("executionInputsDigest" in planRun).toBe(false);
  expect(
    (await store.getPlanRun(planRun.id))?.executionInputsDigest,
  ).toMatch(/^sha256:[0-9a-f]{64}$/);
  expect(await store.getPlanRunInputs(planRun.id)).toBeDefined();

  await store.deletePlanRunInputs(planRun.id);
  const recovered = await store.listRecoverableOpenTofuRuns({
    staleQueuedBeforeMs: Number.MAX_SAFE_INTEGER,
    staleRunningBeforeMs: Number.MAX_SAFE_INTEGER,
  });
  expect(recovered.map((run) => run.id)).toContain(planRun.id);
  const completed = await controller.runQueuedPlan(planRun.id);

  expect(completed?.status).toBe("failed");
  expect(completed?.diagnostics?.[0]?.message).toContain(
    "plan_run_inputs_missing",
  );
  expect(counted.mintCount).toBe(0);
  expect(runner.planJobs).toHaveLength(0);

  const { planRun: corruptPlan } = await controller.createCapsulePlan(
    "cap_fixture1",
  );
  const preparedInputs = await store.getPlanRunInputs(corruptPlan.id);
  expect(preparedInputs?.generatedRoot).toBeDefined();
  await store.putPlanRunInputs({
    ...preparedInputs!,
    generatedRoot: {
      ...preparedInputs!.generatedRoot!,
      files: {
        ...preparedInputs!.generatedRoot!.files,
        "main.tf": "# altered after review",
      },
    },
  });

  const corrupt = await controller.runQueuedPlan(corruptPlan.id);
  expect(corrupt?.status).toBe("failed");
  expect(corrupt?.diagnostics?.[0]?.code).toBe("plan_run_inputs_corrupt");
  expect(counted.mintCount).toBe(0);
  expect(runner.planJobs).toHaveLength(0);

  const { planRun: applyPlan } = await controller.createCapsulePlan(
    "cap_fixture1",
  );
  const planned = await controller.runQueuedPlan(applyPlan.id);
  expect(planned?.status).toBe("succeeded");
  const { applyRun } = await controller.createApplyRun({
    planRunId: applyPlan.id,
    expected: applyExpectedGuardFromPlanRun(planned!),
  });
  expect(applyRun.status).toBe("queued");
  await store.deletePlanRunInputs(applyPlan.id);
  const mintCountBeforeApplyRepair = counted.mintCount;

  const failedApply = await controller.runQueuedApply(applyRun.id);
  expect(failedApply.applyRun.status).toBe("failed");
  expect(failedApply.applyRun.diagnostics?.[0]?.code).toBe(
    "plan_run_inputs_missing",
  );
  expect(counted.mintCount).toBe(mintCountBeforeApplyRepair);
  expect(runner.applyJobs).toHaveLength(0);
});

test("capsule plan verifies CompatibilityReport before provider credential mint", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_needs_patch",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "needs_patch",
    findings: [
      {
        severity: "warning",
        code: "provider_credentials_in_source",
        message: "provider credentials are configured in source",
      },
    ],
    ...PROVIDER_FREE_COMPATIBILITY_GRAPH,
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  await store.putCapsule({
    ...seeded.capsule,
    compatibilityReportId: "caprep_needs_patch",
    compatibilityStatus: "needs_patch",
  });
  const controller = controllerWith(store, runner);

  await expect(controller.createCapsulePlan("cap_fixture1")).rejects.toThrow(
    "compatibility_report_not_runnable",
  );
  expect(runner.planJobs).toHaveLength(0);
});

test("capsule CompatibilityReport gate honors InstallConfig resource policy", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    planResourceChanges: [
      {
        address: "cloudflare_workers_script.app",
        type: "cloudflare_workers_script",
        actions: ["create"],
      },
    ],
  });
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      policy: {
        allowedProviders: ["registry.opentofu.org/cloudflare/cloudflare"],
        allowedResourceTypes: ["cloudflare_workers_script"],
        allowedDataSourceTypes: ["external"],
        allowedProvisionerTypes: ["local-exec"],
      },
    },
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_policy_allowed_resource",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "unsupported",
    findings: [
      {
        severity: "error",
        code: "resource_type_not_allowed",
        message:
          "Resource type cloudflare_workers_script is not allowed by default policy.",
      },
      {
        severity: "error",
        code: "external_data_source_unsupported",
        message: "Data source external is not allowed by default policy.",
      },
      {
        severity: "error",
        code: "provisioner_unsupported",
        message: "Provisioner local-exec is not allowed by default policy.",
      },
    ],
    ...CLOUDFLARE_ROOT_COMPATIBILITY_GRAPH,
    resources: [
      {
        type: "cloudflare_workers_script",
        count: 1,
        allowed: false,
      },
    ],
    dataSources: [{ type: "external", allowed: false }],
    provisioners: [{ type: "local-exec", allowed: false }],
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  await store.putCapsule({
    ...seeded.capsule,
    compatibilityReportId: "caprep_policy_allowed_resource",
    compatibilityStatus: "unsupported",
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.status).toEqual("succeeded");
  expect(runner.planJobs).toHaveLength(1);
  expect(planRun.policy.reasons.join("\n")).not.toContain(
    "compatibility_report_not_runnable",
  );
});

test("a Capsule Plan with unknown resource changes fails closed under a configured resource policy", async () => {
  // The runner reported no resource change list at all, so the InstallConfig's
  // resource-type allowlist cannot be evaluated: the Plan must not pass as if
  // it were unconstrained.
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      policy: {
        allowedProviders: ["registry.opentofu.org/cloudflare/cloudflare"],
        allowedResourceTypes: ["cloudflare_workers_script"],
      },
    },
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.status).toEqual("failed");
  expect(planRun.policy.reasons.join("\n")).toContain(
    "plan resource changes are unavailable",
  );
  // The audit must not claim the resource policy passed.
  const evaluated = planRun.auditEvents.findLast(
    (event) => event.type === "plan.policy_evaluated",
  );
  expect(evaluated?.data).toMatchObject({
    resourceTypesAllowed: false,
    planResourceChangesKnown: false,
  });
});

test("a known-empty Capsule Plan passes a configured resource policy", async () => {
  // An output-only module, its destroy, and a refresh-only Plan report an
  // empty change list. Empty is known, not unknown: nothing violates the
  // resource-type allowlist, so the Plan must not be blocked.
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({ planResourceChanges: [] });
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      policy: {
        allowedProviders: ["registry.opentofu.org/cloudflare/cloudflare"],
        allowedResourceTypes: ["cloudflare_workers_script"],
      },
    },
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.status).toEqual("succeeded");
  expect(planRun.planResourceChanges).toEqual([]);
});

test("capsule plan creates and pins a CompatibilityReport when SourcesService is wired", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    requiredProviders: [AWS],
    providerInstallation: [AWS_MIRROR_EVIDENCE],
  });
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      modulePath: "deploy/opentofu",
    },
  });
  const sourceFileReadOptions: unknown[] = [];
  const sourcesService = new SourcesService({
    store,
    now: () => new Date("2026-06-07T00:00:00.000Z"),
    newId: (prefix) => `${prefix}_compat_auto`,
    readCapsuleSourceFiles: (_snapshot, options) => {
      sourceFileReadOptions.push(options);
      return Promise.resolve([
        {
          path: "main.tf",
          text: `
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

resource "aws_s3_bucket" "attachments" {
  bucket = "attachments"
}

output "attachments_bucket" {
  value = aws_s3_bucket.attachments.bucket
}
`,
        },
      ]);
    },
  });
  const controller = new OpenTofuController({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    runner,
    sourcesService,
    vault: fakeProviderVault() as never,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: sequenceNow(1),
    newId: deterministicIds(),
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.status).toBe("succeeded");
  expect(planRun.compatibilityReportId).toBe("caprep_compat_auto");
  const capsule = await store.getCapsule("cap_fixture1");
  expect(capsule?.compatibilityReportId).toBe("caprep_compat_auto");
  expect(capsule?.compatibilityStatus).toBe("ready");
  expect(sourceFileReadOptions).toEqual([
    {
      modulePath: "deploy/opentofu",
      runId: "ccr_compat_auto",
    },
  ]);
  expect(runner.planJobs).toHaveLength(1);
});

test("capsule plan reuses a preflight CompatibilityReport hint without rechecking source files", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      variableMapping: {
        project_name: "yuru-e2e",
        enable_cloudflare_resources: true,
      },
    },
  });
  await putConnectionWithProviderEnv(store, {
    ...cloudflareConnection(
      "conn_cloudflare_scope",
      seeded.capsule.workspaceId,
    ),
    scopeHints: {
      accountId: "acct_scope_123",
      workersSubdomain: "team-workers",
      moduleInputDefaults: cloudflareModuleInputDefaults({
        accountId: "acct_scope_123",
        workersSubdomain: "team-workers",
      }),
    },
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_cloudflare_scope",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        rootAlias: "main",
        connectionId: "conn_cloudflare_scope",
      },
    ],
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_preflight",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready",
    findings: [],
    ...CLOUDFLARE_ROOT_COMPATIBILITY_GRAPH,
    resources: [
      {
        type: "cloudflare_workers_script",
        count: 1,
        allowed: true,
      },
    ],
    dataSources: [],
    provisioners: [],
    rootModuleVariables: [
      "cloudflare_account_id",
      "cloudflare_workers_subdomain",
      "enable_cloudflare_resources",
      "project_name",
    ],
    rootModuleOutputs: [
      { name: "worker_name", sensitive: false, ephemeral: false },
      { name: "url", sensitive: false, ephemeral: false },
    ],
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  let sourceFileReadCount = 0;
  const sourcesService = new SourcesService({
    store,
    now: () => new Date("2026-06-07T00:00:00.000Z"),
    newId: (prefix) => `${prefix}_unexpected`,
    readCapsuleSourceFiles: () => {
      sourceFileReadCount += 1;
      return [];
    },
  });
  const controller = new OpenTofuController({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    runner,
    sourcesService,
    vault: fakeProviderVault() as never,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: sequenceNow(1),
    newId: deterministicIds(),
  });

  const { planRun } = await controller.createCapsulePlan(
    "cap_fixture1",
    {},
    { compatibilityReportId: "caprep_preflight" },
  );

  expect(planRun.status).toBe("succeeded");
  expect(planRun.compatibilityReportId).toBe("caprep_preflight");
  const capsule = await store.getCapsule("cap_fixture1");
  expect(capsule?.compatibilityReportId).toBe("caprep_preflight");
  expect(capsule?.compatibilityStatus).toBe("ready");
  expect(sourceFileReadCount).toBe(0);
  expect(runner.planJobs).toHaveLength(1);
  expect(runner.planJobs[0]?.generatedRoot?.moduleFiles).toBeUndefined();
  const mainTf = runner.planJobs[0]!.generatedRoot!.files["main.tf"]!;
  const outputsTf = runner.planJobs[0]!.generatedRoot!.files["outputs.tf"]!;
  expect(mainTf).toContain('project_name = "yuru-e2e"');
  expect(mainTf).toContain("enable_cloudflare_resources = true");
  expect(mainTf).toContain('cloudflare_account_id = "acct_scope_123"');
  expect(mainTf).toContain('cloudflare_workers_subdomain = "team-workers"');
  expect(mainTf).not.toContain("fixture-provider-token");
  expect(outputsTf).toContain('output "worker_name"');
});

test("capsule plan reuses the latest matching preflight CompatibilityReport when the client omits the hint", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_preflight",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready",
    findings: [],
    ...CLOUDFLARE_ROOT_COMPATIBILITY_GRAPH,
    resources: [
      {
        type: "cloudflare_workers_script",
        count: 1,
        allowed: true,
      },
    ],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  let sourceFileReadCount = 0;
  const sourcesService = new SourcesService({
    store,
    now: () => new Date("2026-06-07T00:00:00.000Z"),
    newId: (prefix) => `${prefix}_unexpected`,
    readCapsuleSourceFiles: () => {
      sourceFileReadCount += 1;
      return [];
    },
  });
  const controller = new OpenTofuController({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    runner,
    sourcesService,
    vault: fakeProviderVault() as never,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: sequenceNow(1),
    newId: deterministicIds(),
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1", {});

  expect(planRun.status).toBe("succeeded");
  expect(planRun.compatibilityReportId).toBe("caprep_preflight");
  const capsule = await store.getCapsule("cap_fixture1");
  expect(capsule?.compatibilityReportId).toBe("caprep_preflight");
  expect(capsule?.compatibilityStatus).toBe("ready");
  expect(sourceFileReadCount).toBe(1);
  expect(runner.planJobs).toHaveLength(1);
});

test("capsule plan ignores a stale cached CompatibilityReport when a matching preflight report exists", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_stale_cached",
    sourceId: seeded.source.id,
    capsuleId: seeded.capsule.id,
    sourceSnapshotId: "snap_old",
    modulePath: ".",
    level: "ready",
    findings: [],
    ...PROVIDER_FREE_COMPATIBILITY_GRAPH,
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-06T00:00:00.000Z",
  });
  await store.putCapsule({
    ...seeded.capsule,
    compatibilityReportId: "caprep_stale_cached",
    compatibilityStatus: "ready",
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_current_preflight",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready",
    findings: [],
    ...CLOUDFLARE_ROOT_COMPATIBILITY_GRAPH,
    resources: [
      {
        type: "cloudflare_workers_script",
        count: 1,
        allowed: true,
      },
    ],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  const sourcesService = new SourcesService({
    store,
    now: () => new Date("2026-06-07T00:00:00.000Z"),
    newId: (prefix) => `${prefix}_unexpected`,
    readCapsuleSourceFiles: () => {
      throw new Error("matching preflight report should avoid source recheck");
    },
  });
  const controller = new OpenTofuController({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    runner,
    sourcesService,
    vault: fakeProviderVault() as never,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: sequenceNow(1),
    newId: deterministicIds(),
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1", {});

  expect(planRun.status).toBe("succeeded");
  expect(planRun.compatibilityReportId).toBe("caprep_current_preflight");
  const capsule = await store.getCapsule("cap_fixture1");
  expect(capsule?.compatibilityReportId).toBe("caprep_current_preflight");
  expect(runner.planJobs).toHaveLength(1);
});

test("failed compatibility analysis does not replace the Capsule current report", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_previous",
    sourceId: seeded.source.id,
    capsuleId: seeded.capsule.id,
    sourceSnapshotId: "snap_previous",
    modulePath: ".",
    level: "ready",
    findings: [],
    ...PROVIDER_FREE_COMPATIBILITY_GRAPH,
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-06T00:00:00.000Z",
  });
  await store.putCapsule({
    ...seeded.capsule,
    compatibilityReportId: "caprep_previous",
    compatibilityStatus: "ready",
  });
  const sourcesService = new SourcesService({
    store,
    now: () => new Date("2026-06-07T00:00:00.000Z"),
    newId: (prefix) => `${prefix}_failed_check`,
    readCapsuleSourceFiles: () => {
      throw new Error("compatibility runner unavailable");
    },
  });
  const controller = new OpenTofuController({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    runner,
    sourcesService,
    vault: fakeProviderVault() as never,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: sequenceNow(1),
    newId: deterministicIds(),
  });

  await expect(
    controller.createCapsulePlan(seeded.capsule.id),
  ).rejects.toThrow();

  const capsule = await store.getCapsule(seeded.capsule.id);
  expect(capsule?.compatibilityReportId).toBe("caprep_previous");
  expect(capsule?.compatibilityStatus).toBe("ready");
  expect(runner.planJobs).toHaveLength(0);
});

test("capsule plan dispatches the original source archive without a rewritten module artifact", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    requiredProviders: [AWS],
    providerInstallation: [AWS_MIRROR_EVIDENCE],
  });
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const sourcesService = new SourcesService({
    store,
    now: () => new Date("2026-06-07T00:00:00.000Z"),
    newId: (prefix) => `${prefix}_compat_auto`,
    readCapsuleSourceFiles: () =>
      Promise.resolve([
        {
          path: "main.tf",
          text: `
terraform {
  backend "s3" {}
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

provider "aws" {
  region = "ap-northeast-1"
}

output "attachments_bucket" {
  value = "attachments"
}
`,
        },
      ]),
  });
  const controller = new OpenTofuController({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    runner,
    sourcesService,
    vault: fakeProviderVault() as never,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: sequenceNow(1),
    newId: deterministicIds(),
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.status).toBe("succeeded");
  expect(planRun.compatibilityReportId).toBe("caprep_compat_auto");
  const report =
    await store.getCapsuleCompatibilityReport("caprep_compat_auto");
  expect(report?.level).toBe("ready");
  expect(report).not.toHaveProperty("normalizedObjectKey");
  expect(report).not.toHaveProperty("normalizedDigest");
  expect(runner.planJobs).toHaveLength(1);
  expect(runner.planJobs[0]?.sourceArchive).toEqual({
    ref: ARCHIVE_KEY,
    digest: FIXTURE_ARCHIVE_DIGEST,
  });
  const moduleFiles = runner.planJobs[0]?.generatedRoot?.moduleFiles;
  expect(moduleFiles).toBeUndefined();
});

test("capsule plan records runnable CompatibilityReport in policy audit", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_ready",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready",
    findings: [
      {
        severity: "warning",
        code: "outputs_missing",
        message: "No output blocks were detected.",
      },
    ],
    ...CLOUDFLARE_ROOT_COMPATIBILITY_GRAPH,
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  await store.putCapsule({
    ...seeded.capsule,
    compatibilityReportId: "caprep_ready",
    compatibilityStatus: "ready",
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.status).toBe("succeeded");
  expect(planRun.policy.status).toBe("passed");
  expect(planRun.policy.reasons).toEqual([]);
  const policyEvents = planRun.auditEvents.filter(
    (event) => event.type === "plan.policy_evaluated",
  );
  expect(policyEvents.at(-1)?.data?.capsuleCompatibility).toEqual({
    reportId: "caprep_ready",
    level: "ready",
    findingCount: 1,
    infoCount: 0,
    warningCount: 1,
    errorCount: 0,
  });
});

test("generic Capsule capsule plan derives pre-init requiredProviders from CompatibilityReport providers", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const awsProvider = "registry.opentofu.org/hashicorp/aws";
  const runner = recordingRunner({
    requiredProviders: [awsProvider],
    providerInstallation: [
      {
        provider: awsProvider,
        mirrored: false,
        installationMethod: "direct",
        attested: false,
      },
    ],
  });
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_providers",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready",
    findings: [],
    providerPackages: [{ source: awsProvider, allowed: true }],
    rootProviderRequirements: [
      {
        source: awsProvider,
        moduleLocalName: "aws",
      },
    ],
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  await store.putCapsule({
    ...seeded.capsule,
    compatibilityReportId: "caprep_providers",
    compatibilityStatus: "ready",
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.requiredProviders).toEqual([awsProvider]);
  expect(runner.planJobs[0]?.planRun.requiredProviders).toEqual([awsProvider]);
});

test("Capsule plan persists every exact default and child alias provider requirement", async () => {
  const provider = "registry.opentofu.org/cloudflare/cloudflare";
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    requiredProviders: [provider],
    providerInstallation: [CLOUDFLARE_MIRROR_EVIDENCE],
  });
  const seeded = await seedCapsuleModel(store, {
    workspaceId: "ws_test001",
    capsuleId: "cap_fixture1",
    environment: "preview",
  });
  const requiredProviderRequirements = [
    {
      source: provider,
      moduleLocalName: "edge",
      allowed: true,
    },
    {
      source: provider,
      moduleLocalName: "edge",
      childAlias: "zone",
      allowed: true,
    },
  ] as const;
  await store.putCapsuleCompatibilityReport({
    id: "caprep_exact_provider_aliases",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready",
    findings: [],
    providerPackages: [{ source: provider, allowed: true }],
    rootProviderRequirements: requiredProviderRequirements.map(
      ({ allowed: _allowed, ...requirement }) => requirement,
    ),
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-08-27T00:00:00.000Z",
  });
  await store.putCapsule({
    ...seeded.capsule,
    compatibilityReportId: "caprep_exact_provider_aliases",
    compatibilityStatus: "ready",
  });

  const { planRun } = await controllerWith(store, runner).createCapsulePlan(
    seeded.capsule.id,
  );

  expect(planRun.status).toBe("succeeded");
  expect(planRun.requiredProviderRequirements).toEqual(
    requiredProviderRequirements,
  );
  expect(runner.planJobs[0]?.planRun.requiredProviderRequirements).toEqual(
    requiredProviderRequirements,
  );
});

test("generic OpenTofu runner profile derives pre-init requiredProviders from ProviderBinding before dispatch", async () => {
  const provider = "registry.opentofu.org/vercel/vercel";
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    requiredProviders: [provider],
    providerInstallation: [
      {
        provider,
        mirrored: true,
        installationMethod: "filesystem_mirror",
        attested: true,
        attestationMethod: "forced_filesystem_mirror_init",
        mirrorPath:
          "/opt/opentofu/provider-mirror/registry.opentofu.org/vercel/vercel",
      },
    ],
  });
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await putConnectionWithProviderEnv(store, {
    id: "conn_vercel",
    workspaceId: seeded.capsule.workspaceId,
    provider,
    kind: "generic_env_provider",
    scope: "workspace",
    status: "verified",
    envNames: ["VERCEL_API_TOKEN"],
    createdAt: "2026-06-07T00:00:00.000Z",
    updatedAt: "2026-06-07T00:00:00.000Z",
    verifiedAt: "2026-06-07T00:00:00.000Z",
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_vercel",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider,
        moduleLocalName: "vercel",
        rootAlias: "main",
        connectionId: "conn_vercel",
      },
    ],
    createdAt: "2026-06-07T00:00:00.000Z",
    updatedAt: "2026-06-07T00:00:00.000Z",
  });
  const genericProfile: RunnerProfile = {
    id: "opentofu-default",
    name: "Generic OpenTofu provider",
    substrate: "cloudflare-containers",
    executorId: DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
    lifecycle: { state: "active" },
    availability: { state: "available" },
    allowedProviders: ["*"],
    stateBackend: { kind: "operator-managed", ref: "r2://state" },
    networkPolicy: { mode: "operator-managed" },
    secretExposurePolicy: {
      providerCredentials: "runner-only",
      tenantWorkerOperatorSecrets: "forbidden",
      redactLogs: true,
      blockSensitiveOutputs: true,
    },
  };
  const controller = controllerWith(store, runner, {
    runnerProfiles: [genericProfile],
    defaultRunnerProfileId: genericProfile.id,
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(runner.planJobs[0]?.planRun.requiredProviders).toEqual([provider]);
  expect(planRun.requiredProviders).toEqual([provider]);
  expect(planRun.policy.status).toEqual("passed");
});

test("binding-only provider derivation rejects a missing module-local name", async () => {
  const provider = "registry.opentofu.org/vercel/vercel";
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({ requiredProviders: [provider] });
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await putConnectionWithProviderEnv(store, {
    id: "conn_vercel_legacy_binding",
    workspaceId: seeded.capsule.workspaceId,
    provider,
    kind: "generic_env_provider",
    scope: "workspace",
    status: "verified",
    envNames: ["VERCEL_API_TOKEN"],
    createdAt: "2026-08-27T00:00:00.000Z",
    updatedAt: "2026-08-27T00:00:00.000Z",
    verifiedAt: "2026-08-27T00:00:00.000Z",
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_vercel_legacy_binding",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider,
        connectionId: "conn_vercel_legacy_binding",
      },
    ],
    createdAt: "2026-08-27T00:00:00.000Z",
    updatedAt: "2026-08-27T00:00:00.000Z",
  });

  await expect(
    controllerWith(store, runner).createCapsulePlan(seeded.capsule.id),
  ).rejects.toThrow(/must declare moduleLocalName/);
  expect(runner.planJobs).toHaveLength(0);
});

test("compatibility-declared arbitrary provider credentials require an explicit binding on the default runner", async () => {
  const provider = "registry.opentofu.org/acme/service";
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({ requiredProviders: [provider] });
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_arbitrary_credentials",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready",
    findings: [],
    providerPackages: [{ source: provider, allowed: true }],
    rootProviderRequirements: [
      {
        source: provider,
        moduleLocalName: "service_api",
        credentialRequired: true,
      },
    ],
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-07-29T00:00:00.000Z",
  });
  await store.putCapsule({
    ...seeded.capsule,
    compatibilityReportId: "caprep_arbitrary_credentials",
    compatibilityStatus: "ready",
  });
  const controller = controllerWith(store, runner);

  await expect(controller.createCapsulePlan(seeded.capsule.id)).rejects.toThrow(
    `provider connection is required for providers: ${provider}`,
  );
  expect(runner.planJobs).toHaveLength(0);
});

test("generic OpenTofu runner profile permits direct provider install by default", async () => {
  const provider = "registry.opentofu.org/vercel/vercel";
  const directDigest = `sha256:${"d".repeat(64)}` as `sha256:${string}`;
  const directInstallation = {
    provider,
    mirrored: false,
    installationMethod: "direct" as const,
    attested: true as const,
    attestationMethod: "runner_observed_installed_artifact" as const,
    installedPath: "/runner/.terraform/providers/registry.opentofu.org/vercel/vercel",
    installedDigest: directDigest,
  };
  const store = new InMemoryOpenTofuControlStore();
  const recording = recordingRunner({
    requiredProviders: [provider],
    providerInstallation: [directInstallation],
  });
  const runner: RecordingRunner = {
    ...recording,
    apply: async (job) => {
      const result = await recording.apply(job);
      return {
        ...result,
        providerInstallation: [directInstallation],
        executionEvidence: fixtureExecutionEvidence(job, "apply", {
          providerArtifacts: [
            { source: provider, digest: directDigest, attested: true },
          ],
        }),
      };
    },
    destroy: async (job) => {
      const result = await recording.destroy!(job);
      return {
        ...result,
        providerInstallation: [directInstallation],
        executionEvidence: fixtureExecutionEvidence(job, "destroy", {
          providerArtifacts: [
            { source: provider, digest: directDigest, attested: true },
          ],
        }),
      };
    },
  };
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await putConnectionWithProviderEnv(store, {
    id: "conn_vercel_direct_profile",
    workspaceId: seeded.capsule.workspaceId,
    provider,
    kind: "generic_env_provider",
    scope: "workspace",
    status: "verified",
    envNames: ["VERCEL_API_TOKEN"],
    createdAt: "2026-06-07T00:00:00.000Z",
    updatedAt: "2026-06-07T00:00:00.000Z",
    verifiedAt: "2026-06-07T00:00:00.000Z",
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_vercel_direct_profile",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider,
        moduleLocalName: "vercel",
        rootAlias: "main",
        connectionId: "conn_vercel_direct_profile",
      },
    ],
    createdAt: "2026-06-07T00:00:00.000Z",
    updatedAt: "2026-06-07T00:00:00.000Z",
  });
  const genericProfile: RunnerProfile = {
    id: "opentofu-default",
    name: "Generic OpenTofu provider",
    substrate: "cloudflare-containers",
    executorId: DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
    lifecycle: { state: "active" },
    availability: { state: "available" },
    allowedProviders: ["*"],
    stateBackend: { kind: "operator-managed", ref: "r2://state" },
    networkPolicy: { mode: "operator-managed" },
    secretExposurePolicy: {
      providerCredentials: "runner-only",
      tenantWorkerOperatorSecrets: "forbidden",
      redactLogs: true,
      blockSensitiveOutputs: true,
    },
  };
  const controller = controllerWith(store, runner, {
    runnerProfiles: [genericProfile],
    defaultRunnerProfileId: genericProfile.id,
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(runner.planJobs[0]?.providerInstallationPolicy).toBeUndefined();
  expect(planRun.status).toEqual("succeeded");
  expect(planRun.policy.status).toEqual("passed");

  const applied = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  expect(applied.applyRun.status).toBe("succeeded");
  expect(runner.applyJobs).toHaveLength(1);

  const destroyPlan = await controller.createCapsuleDestroyPlan(
    seeded.capsule.id,
  );
  await controller.approveRun(destroyPlan.planRun.id);
  const destroyed = await controller.createApplyRun({
    planRunId: destroyPlan.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroyPlan.planRun),
  });
  expect(destroyed.applyRun.status).toBe("succeeded");
  expect(runner.destroyJobs).toHaveLength(1);
});

test("generic Capsule plan allows provider-free modules without ProviderConnection", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    requiredProviders: [],
    providerInstallation: [],
  });
  const seeded = await seedCapsuleModel(store, {
    workspaceId: "ws_test001",
    capsuleId: "cap_fixture1",
    environment: "preview",
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.status).toBe("succeeded");
  expect(planRun.requiredProviders).toEqual([]);
  expect(planRun.policy.status).toBe("passed");
  expect(runner.planJobs).toHaveLength(1);
  expect(runner.planJobs[0]?.planRun.requiredProviders).toEqual([]);

  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("succeeded");
  expect(runner.applyJobs).toHaveLength(1);
  expect(runner.applyJobs[0]?.planRun.requiredProviders).toEqual([]);
});

test("an explicit empty compiler requirement set never falls back to ProviderBindings", async () => {
  const provider = "registry.opentofu.org/vercel/vercel";
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({ requiredProviders: [] });
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await putConnectionWithProviderEnv(store, {
    id: "conn_vercel_ignored",
    workspaceId: seeded.capsule.workspaceId,
    provider,
    kind: "generic_env_provider",
    scope: "workspace",
    status: "verified",
    envNames: ["VERCEL_API_TOKEN"],
    createdAt: "2026-08-27T00:00:00.000Z",
    updatedAt: "2026-08-27T00:00:00.000Z",
    verifiedAt: "2026-08-27T00:00:00.000Z",
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "bindings_vercel_ignored",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider,
        moduleLocalName: "vercel",
        connectionId: "conn_vercel_ignored",
      },
    ],
    createdAt: "2026-08-27T00:00:00.000Z",
    updatedAt: "2026-08-27T00:00:00.000Z",
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_explicit_provider_free",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready",
    findings: [],
    ...PROVIDER_FREE_COMPATIBILITY_GRAPH,
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-08-27T00:00:00.000Z",
  });
  await store.putCapsule({
    ...seeded.capsule,
    compatibilityReportId: "caprep_explicit_provider_free",
    compatibilityStatus: "ready",
  });

  const { planRun } = await controllerWith(store, runner).createCapsulePlan(
    seeded.capsule.id,
  );

  expect(planRun.status).toBe("succeeded");
  expect(planRun.requiredProviders).toEqual([]);
  expect(planRun.requiredProviderRequirements).toEqual([]);
  expect(runner.planJobs[0]?.planRun.requiredProviderRequirements).toEqual([]);
  expect(runner.planJobs[0]?.generatedRoot).toBeUndefined();
});

test("a ProviderBinding successor invalidates an already reviewed provider-free Plan", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    requiredProviders: [],
    providerInstallation: [],
  });
  const seeded = await seedCapsuleModel(store, {
    workspaceId: "ws_test001",
    capsuleId: "cap_fixture1",
    environment: "preview",
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);
  expect(planRun.status).toBe("succeeded");
  expect(planRun.requiredProviders).toEqual([]);
  expect(planRun.resolvedProviderBindingsDigest).toMatch(/^sha256:/);

  await putConnectionWithProviderEnv(
    store,
    cloudflareConnection("conn_added_after_plan"),
  );
  await transitionProviderBindingSetForFixture(store, {
    id: "bindings_added_after_plan",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        connectionId: "conn_added_after_plan",
      },
    ],
    createdAt: "2026-07-17T00:00:00.000Z",
    updatedAt: "2026-07-17T00:00:00.000Z",
  });

  await expect(
    controller.createApplyRun({
      planRunId: planRun.id,
      expected: applyExpectedGuardFromPlanRun(planRun),
    }),
  ).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "capsule_execution_authority_changed" },
  });
  expect(runner.applyJobs).toHaveLength(0);
});

test("low-level plan does not infer requiredProviders from ProviderBinding alone", async () => {
  const provider = "registry.opentofu.org/vercel/vercel";
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({ requiredProviders: [] });
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await putConnectionWithProviderEnv(store, {
    id: "conn_vercel_direct",
    workspaceId: seeded.capsule.workspaceId,
    provider,
    kind: "generic_env_provider",
    scope: "workspace",
    status: "verified",
    envNames: ["VERCEL_API_TOKEN"],
    createdAt: "2026-06-07T00:00:00.000Z",
    updatedAt: "2026-06-07T00:00:00.000Z",
    verifiedAt: "2026-06-07T00:00:00.000Z",
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_vercel_direct",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider,
        moduleLocalName: "vercel",
        rootAlias: "main",
        connectionId: "conn_vercel_direct",
      },
    ],
    createdAt: "2026-06-07T00:00:00.000Z",
    updatedAt: "2026-06-07T00:00:00.000Z",
  });
  const genericProfile: RunnerProfile = {
    id: "opentofu-default",
    name: "Generic OpenTofu provider",
    substrate: "cloudflare-containers",
    executorId: DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
    lifecycle: { state: "active" },
    availability: { state: "available" },
    allowedProviders: ["*"],
    stateBackend: { kind: "operator-managed", ref: "r2://state" },
    networkPolicy: { mode: "operator-managed" },
    secretExposurePolicy: {
      providerCredentials: "runner-only",
      tenantWorkerOperatorSecrets: "forbidden",
      redactLogs: true,
      blockSensitiveOutputs: true,
    },
  };
  const controller = controllerWith(store, runner, {
    runnerProfiles: [genericProfile],
    defaultRunnerProfileId: genericProfile.id,
  });

  const { planRun } = await controller.createPlanRun({
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    source: {
      kind: "git",
      url: seeded.source.url,
      ref: seeded.source.defaultRef,
      modulePath: seeded.source.defaultPath,
    },
    runnerProfileId: genericProfile.id,
    requiredProviderRequirements: [],
    requiredProviders: [],
  });

  expect(planRun.status).toEqual("succeeded");
  expect(planRun.policy.status).toEqual("passed");
  expect(planRun.requiredProviderRequirements).toEqual([]);
  expect(runner.planJobs).toHaveLength(1);
  expect(runner.planJobs[0]?.requiredProviders).toBeUndefined();
});

test("low-level plan never treats allowedProviders as discovered requirements", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    requiredProviders: [],
    providerInstallation: [],
  });
  const seeded = await seedCapsuleModel(store, {
    environment: "preview",
  });
  await store.putInstallConfig({
    ...seeded.installConfig,
    policy: {
      ...seeded.installConfig.policy,
      allowedProviders: [
        "registry.opentofu.org/cloudflare/cloudflare",
        "registry.opentofu.org/hashicorp/aws",
      ],
    },
  });
  const strictProfile: RunnerProfile = {
    id: "strict-generic",
    name: "Strict generic OpenTofu",
    substrate: "operator-managed",
    executorId: DEFAULT_OPENTOFU_RUNNER_EXECUTOR_ID,
    lifecycle: { state: "active" },
    availability: { state: "available" },
    allowedProviders: [],
    requireProviderBindings: true,
    stateBackend: { kind: "operator-managed", ref: "state://strict" },
    networkPolicy: { mode: "operator-managed" },
    secretExposurePolicy: {
      providerCredentials: "runner-only",
      tenantWorkerOperatorSecrets: "forbidden",
      redactLogs: true,
      blockSensitiveOutputs: true,
    },
  };
  const controller = controllerWith(store, runner, {
    runnerProfiles: [strictProfile],
    defaultRunnerProfileId: strictProfile.id,
  });

  const { planRun } = await controller.createPlanRun({
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    source: {
      kind: "git",
      url: seeded.source.url,
      ref: seeded.source.defaultRef,
      modulePath: seeded.source.defaultPath,
    },
    runnerProfileId: strictProfile.id,
    requiredProviders: [],
    requiredProviderRequirements: [],
  });

  expect(planRun.requiredProviders).toEqual([]);
  expect(runner.planJobs).toHaveLength(1);
  expect(runner.planJobs[0]?.planRun.requiredProviders).toEqual([]);
});

test("new low-level Plans reject an absent exact provider requirement field", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const seeded = await seedCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, recordingRunner({ requiredProviders: [] }));

  await expect(
    controller.createPlanRun({
      workspaceId: seeded.capsule.workspaceId,
      capsuleId: seeded.capsule.id,
      source: {
        kind: "git",
        url: seeded.source.url,
        ref: seeded.source.defaultRef,
        modulePath: seeded.source.defaultPath,
      },
      requiredProviders: [],
    } as never),
  ).rejects.toThrow(/requiredProviderRequirements must be present/);
});

test("generic Capsule plan creation blocks stale CompatibilityReport as policy", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_stale",
    sourceId: seeded.source.id,
    sourceSnapshotId: "snap_old",
    modulePath: ".",
    level: "ready",
    findings: [],
    ...PROVIDER_FREE_COMPATIBILITY_GRAPH,
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  await store.putCapsule({
    ...seeded.capsule,
    compatibilityReportId: "caprep_stale",
    compatibilityStatus: "ready",
  });
  const controller = controllerWith(store, runner);

  await expect(controller.createCapsulePlan(seeded.capsule.id)).rejects.toThrow(
    "compatibility_report_snapshot_mismatch",
  );
  expect(runner.planJobs).toHaveLength(0);
});

test("capsule plan rejects a CompatibilityReport hint from another module path", async () => {
  // A caller-supplied report id must not let a report produced for a reviewed
  // module gate a plan that executes an unreviewed sibling module in the same
  // SourceSnapshot.
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      modulePath: "deploy/opentofu",
    },
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_other_module",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: "examples/hello",
    level: "ready",
    findings: [],
    ...PROVIDER_FREE_COMPATIBILITY_GRAPH,
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  const controller = controllerWith(store, runner);

  await expect(
    controller.createCapsulePlan(
      seeded.capsule.id,
      {},
      { compatibilityReportId: "caprep_other_module" },
    ),
  ).rejects.toThrow("compatibility_report_module_path_mismatch");
  expect(runner.planJobs).toHaveLength(0);
});

test("capsule plan rejects a CompatibilityReport hint with no recorded module path", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_unrecorded_module",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    level: "ready",
    findings: [],
    ...PROVIDER_FREE_COMPATIBILITY_GRAPH,
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  const controller = controllerWith(store, runner);

  await expect(
    controller.createCapsulePlan(
      seeded.capsule.id,
      {},
      { compatibilityReportId: "caprep_unrecorded_module" },
    ),
  ).rejects.toThrow("compatibility_report_module_path_mismatch");
  expect(runner.planJobs).toHaveLength(0);
});

test("capsule plan re-checks instead of reusing a preflight report for another module path", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      modulePath: "deploy/opentofu",
    },
  });
  // Preflight report produced through the source route for a benign module in
  // the same snapshot, with no capsuleId, so the preflight lookup returns it.
  await store.putCapsuleCompatibilityReport({
    id: "caprep_preflight_other_module",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: "examples/hello",
    level: "ready",
    findings: [],
    ...PROVIDER_FREE_COMPATIBILITY_GRAPH,
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  const sourceFileReadOptions: unknown[] = [];
  const sourcesService = new SourcesService({
    store,
    now: () => new Date("2026-06-07T00:00:00.000Z"),
    newId: (prefix) => `${prefix}_rechecked`,
    readCapsuleSourceFiles: (_snapshot, options) => {
      sourceFileReadOptions.push(options);
      return Promise.resolve([
        {
          path: "main.tf",
          text: `
terraform {
  required_providers {
    aws = {
      source = "hashicorp/aws"
    }
  }
}

resource "aws_s3_bucket" "attachments" {
  bucket = "attachments"
}

output "attachments_bucket" {
  value = aws_s3_bucket.attachments.bucket
}
`,
        },
      ]);
    },
  });
  const controller = new OpenTofuController({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    runner,
    sourcesService,
    vault: fakeProviderVault() as never,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: sequenceNow(1),
    newId: deterministicIds(),
  });

  const { planRun } = await controller.createCapsulePlan(seeded.capsule.id);

  expect(planRun.compatibilityReportId).toBe("caprep_rechecked");
  expect(sourceFileReadOptions).toEqual([
    {
      modulePath: "deploy/opentofu",
      runId: "ccr_rechecked",
    },
  ]);
  const rechecked =
    await store.getCapsuleCompatibilityReport("caprep_rechecked");
  expect(rechecked?.modulePath).toBe("deploy/opentofu");
});

test("capsule apply revalidates CompatibilityReport before provider credential mint", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  const report = {
    id: "caprep_apply_guard",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready" as const,
    findings: [],
    ...CLOUDFLARE_ROOT_COMPATIBILITY_GRAPH,
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-07T00:00:00.000Z",
  };
  await store.putCapsuleCompatibilityReport(report);
  await store.putCapsule({
    ...seeded.capsule,
    compatibilityReportId: report.id,
    compatibilityStatus: "ready",
  });
  await putConnectionWithProviderEnv(store, {
    id: "conn_apply_guard",
    scope: "workspace",
    workspaceId: seeded.capsule.workspaceId,
    provider: "registry.opentofu.org/cloudflare/cloudflare",
    kind: "cloudflare_api_token",
    displayName: "Apply guard Cloudflare",
    status: "verified",
    scopeJson: {},
    secretRef: "sec_apply_guard",
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_apply_guard",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        rootAlias: "main",
        connectionId: "conn_apply_guard",
      },
    ],
    createdAt: "2026-06-07T00:00:00.000Z",
    updatedAt: "2026-06-07T00:00:00.000Z",
  });
  const counted = countingProviderVault();
  const controller = new OpenTofuController({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    runner,
    vault: counted.vault as never,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: sequenceNow(1),
    newId: deterministicIds(),
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(planRun.status).toBe("succeeded");
  const mintCountAfterPlan = counted.mintCount;
  expect(mintCountAfterPlan).toBeGreaterThan(0);

  await store.putCapsuleCompatibilityReport({
    ...report,
    level: "needs_patch",
    findings: [
      {
        severity: "warning",
        code: "provider_credentials_in_source",
        message: "provider credentials are configured in source",
      },
    ],
  });

  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(applyRun.diagnostics?.[0]?.message).toContain(
    "compatibility_report_not_runnable",
  );
  expect(counted.mintCount).toBe(mintCountAfterPlan);
  expect(runner.applyJobs).toHaveLength(0);
});

test("capsule apply rejects a CompatibilityReport scoped to another Capsule before credential mint", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  const report = {
    id: "caprep_apply_scope_guard",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready" as const,
    findings: [],
    ...CLOUDFLARE_ROOT_COMPATIBILITY_GRAPH,
    resources: [],
    dataSources: [],
    provisioners: [],
    createdAt: "2026-06-07T00:00:00.000Z",
  };
  await store.putCapsuleCompatibilityReport(report);
  await store.putCapsule({
    ...seeded.capsule,
    compatibilityReportId: report.id,
    compatibilityStatus: "ready",
  });
  await putConnectionWithProviderEnv(store, {
    id: "conn_apply_scope_guard",
    scope: "workspace",
    workspaceId: seeded.capsule.workspaceId,
    provider: "registry.opentofu.org/cloudflare/cloudflare",
    kind: "cloudflare_api_token",
    displayName: "Apply scope guard Cloudflare",
    status: "verified",
    scopeJson: {},
    secretRef: "sec_apply_scope_guard",
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_apply_scope_guard",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        rootAlias: "main",
        connectionId: "conn_apply_scope_guard",
      },
    ],
    createdAt: "2026-06-07T00:00:00.000Z",
    updatedAt: "2026-06-07T00:00:00.000Z",
  });
  const counted = countingProviderVault();
  const controller = new OpenTofuController({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    runner,
    vault: counted.vault as never,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: sequenceNow(1),
    newId: deterministicIds(),
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const mintCountAfterPlan = counted.mintCount;
  await store.putCapsuleCompatibilityReport({
    ...report,
    capsuleId: "inst_other",
  });

  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(applyRun.diagnostics?.[0]?.message).toContain(
    "compatibility_report_capsule_mismatch",
  );
  expect(counted.mintCount).toBe(mintCountAfterPlan);
  expect(runner.applyJobs).toHaveLength(0);
});

test("capsule apply fails closed when the exact generated-root sidecar is missing", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  await putConnectionWithProviderEnv(store, {
    id: "conn_apply_missing_sidecar",
    scope: "workspace",
    workspaceId: seeded.capsule.workspaceId,
    provider: "registry.opentofu.org/cloudflare/cloudflare",
    kind: "cloudflare_api_token",
    displayName: "Apply missing sidecar Cloudflare",
    status: "verified",
    scopeJson: {},
    now: sequenceNow(1),
    newId: deterministicIds(),
  });
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_apply_missing_sidecar",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        rootAlias: "main",
        connectionId: "conn_apply_missing_sidecar",
      },
    ],
    createdAt: "2026-06-06T00:00:00.000Z",
    updatedAt: "2026-06-06T00:00:00.000Z",
  });
  const counted = countingProviderVault();
  const controller = new OpenTofuController({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    runner,
    vault: counted.vault as never,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: sequenceNow(1),
    newId: deterministicIds(),
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(planRun.status).toBe("succeeded");
  const mintCountAfterPlan = counted.mintCount;
  expect(mintCountAfterPlan).toBeGreaterThan(0);

  await store.deletePlanRunInputs(planRun.id);
  await expect(
    controller.createApplyRun({
      planRunId: planRun.id,
      expected: applyExpectedGuardFromPlanRun(planRun),
    }),
  ).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "plan_run_inputs_missing" },
  });

  expect(counted.mintCount).toBe(mintCountAfterPlan);
  expect(runner.applyJobs).toHaveLength(0);
});

test("capsule plan blocks when provider lockfile digest is required but missing", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({ providerLockDigest: undefined });
  await seedRunnableCapsuleModel(store, {
    installConfig: {
      policy: {
        providerLockfile: { requireDigest: true },
      },
    },
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(runner.planJobs).toHaveLength(1);
  expect(planRun.status).toBe("failed");
  expect(planRun.policy.status).toBe("blocked");
  expect(planRun.policy.reasons.join("\n")).toContain(
    "provider lockfile digest is required by policy",
  );
  const policyEvents = planRun.auditEvents.filter(
    (event) => event.type === "plan.policy_evaluated",
  );
  expect(policyEvents.at(-1)?.data?.providerLockfileDigestPresent).toBe(false);
});

test("capsule plan persists provider lockfile artifact privately and omits it publicly", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const baseRunner = recordingRunner();
  const runner: RecordingRunner = {
    ...baseRunner,
    plan: async (job) => ({
      ...(await baseRunner.plan(job)),
      providerLockArtifact: {
        kind: "object-storage",
        ref: `r2://fixture-bucket/runs/${job.planRun.id}/provider-lockfile.hcl`,
        digest: LOCK_DIGEST,
        sizeBytes: 24,
        contentType: "application/vnd.opentofu.lock.hcl",
        createdAt: 42,
      },
    }),
  };
  await seedRunnableCapsuleModel(store);
  const controller = controllerWith(store, runner);

  const created = await controller.createCapsulePlan("cap_fixture1");
  expect(created.planRun.status).toBe("succeeded");
  expect(created.planRun).not.toHaveProperty("providerLockArtifact");

  const persisted = await store.getPlanRun(created.planRun.id);
  expect(persisted?.status).toBe("succeeded");
  expect(persisted?.providerLockArtifact).toEqual({
    kind: "object-storage",
    ref: `r2://fixture-bucket/runs/${created.planRun.id}/provider-lockfile.hcl`,
    digest: LOCK_DIGEST,
    sizeBytes: 24,
    contentType: "application/vnd.opentofu.lock.hcl",
    createdAt: 42,
  });

  const publicResponse = await controller.getPlanRun(created.planRun.id);
  expect(publicResponse.planRun.status).toBe("succeeded");
  expect(publicResponse.planRun).not.toHaveProperty("providerLockArtifact");
  expect(JSON.stringify(publicResponse.planRun)).not.toContain(
    "provider-lockfile.hcl",
  );
});

test("capsule plan rejects invalid provider lockfile artifacts before persistence", async () => {
  const invalidArtifacts: readonly {
    readonly label: string;
    readonly artifact: OpenTofuPlanResult["providerLockArtifact"];
  }[] = [
    {
      label: "wrong durable run ref",
      artifact: {
        kind: "object-storage",
        ref: "r2://fixture-bucket/runs/not-this-plan/provider-lockfile.hcl",
        digest: LOCK_DIGEST,
        sizeBytes: 24,
        contentType: "application/vnd.opentofu.lock.hcl",
      },
    },
    {
      label: "digest mismatch",
      artifact: {
        kind: "object-storage",
        ref: "r2://fixture-bucket/runs/plan_0001/provider-lockfile.hcl",
        digest: `sha256:${"1".repeat(64)}`,
        sizeBytes: 24,
        contentType: "application/vnd.opentofu.lock.hcl",
      },
    },
    {
      label: "unpromoted runner-local artifact",
      artifact: {
        kind: "runner-local",
        ref: "runner-local://provider-lockfile",
        digest: LOCK_DIGEST,
        sizeBytes: 24,
        contentType: "application/vnd.opentofu.lock.hcl",
      },
    },
    { label: "explicit absence for provider-using plan", artifact: null },
  ];

  for (const invalid of invalidArtifacts) {
    const store = new InMemoryOpenTofuControlStore();
    const baseRunner = recordingRunner();
    const runner: RecordingRunner = {
      ...baseRunner,
      plan: async (job) => ({
        ...(await baseRunner.plan(job)),
        providerLockArtifact:
          invalid.label === "digest mismatch" &&
            invalid.artifact?.kind === "object-storage"
            ? {
                ...invalid.artifact,
                ref: `r2://fixture-bucket/runs/${job.planRun.id}/provider-lockfile.hcl`,
              }
            : invalid.artifact,
      }),
    };
    await seedRunnableCapsuleModel(store);
    const controller = controllerWith(store, runner);

    const response = await controller.createCapsulePlan("cap_fixture1");
    expect(response.planRun.status, invalid.label).toBe("failed");
    expect(response.planRun, invalid.label).not.toHaveProperty(
      "providerLockArtifact",
    );

    const persisted = await store.getPlanRun(response.planRun.id);
    expect(persisted?.status, invalid.label).toBe("failed");
    expect(persisted, invalid.label).not.toHaveProperty("providerLockArtifact");
  }
});

test("capsule plan rejects an unpromoted runner-local provider lockfile artifact", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    providerLockArtifact: {
      kind: "runner-local",
      ref: "runner-local://plan/tf-lockfile",
      digest: LOCK_DIGEST,
      sizeBytes: 16,
    },
  });
  await seedRunnableCapsuleModel(store);
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.status).toBe("failed");
  expect(planRun.diagnostics?.some((diagnostic) =>
    diagnostic.message.includes("must be promoted to durable storage"),
  )).toBe(true);
});

test("capsule plan rejects a durable provider lockfile artifact without its MIME", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const recordPlan = runner.plan;
  runner.plan = async (job) => {
    const result = await recordPlan(job);
    return {
      ...result,
      providerLockArtifact: {
        kind: "local",
        ref: `local-opentofu://runs/${job.planRun.id}/provider-lockfile`,
        digest: LOCK_DIGEST,
        sizeBytes: 16,
      },
    };
  };
  await seedRunnableCapsuleModel(store);
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.status).toBe("failed");
  expect(planRun.diagnostics?.some((diagnostic) =>
    diagnostic.message.includes("provider lockfile artifact metadata is invalid"),
  )).toBe(true);
});

test("capsule plan blocks when provider mirror evidence is required but missing", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const requiredProviders = [
    "registry.opentofu.org/cloudflare/cloudflare",
    AWS,
  ];
  const runner = recordingRunner({
    requiredProviders,
    providerInstallation: undefined,
  });
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      policy: {
        providerInstallation: { requireMirror: true },
      },
    },
  });
  await seedProviderConnections(store, seeded.capsule, {
    requiredProviders,
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(runner.planJobs).toHaveLength(1);
  expect(planRun.status).toBe("failed");
  expect(planRun.policy.reasons.join("\n")).toContain(
    "provider installation attestation is required by policy",
  );
  const policyEvents = planRun.auditEvents.filter(
    (event) => event.type === "plan.policy_evaluated",
  );
  expect(policyEvents.at(-1)?.data).toMatchObject({
    providerMirrorRequired: true,
    providerMirrorPassed: false,
    providerMirrorEvidenceCount: 0,
  });
});

test("capsule plan permits direct provider installation by default", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    requiredProviders: ["registry.opentofu.org/cloudflare/cloudflare"],
    providerInstallation: undefined,
  });
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(runner.planJobs[0]?.providerInstallationPolicy).toBeUndefined();
  expect(planRun.status).toBe("succeeded");
  expect(planRun.policy.reasons).toEqual([]);
});

test("capsule plan enforces filesystem mirror evidence for every required provider", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    requiredProviders: [
      "registry.opentofu.org/cloudflare/cloudflare",
      "registry.opentofu.org/hashicorp/aws",
    ],
    providerInstallation: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        mirrored: true,
        installationMethod: "filesystem_mirror",
        attested: true,
        attestationMethod: "forced_filesystem_mirror_init",
        mirrorPath:
          "/opt/opentofu/provider-mirror/registry.opentofu.org/cloudflare/cloudflare",
      },
      {
        provider: "registry.opentofu.org/hashicorp/aws",
        mirrored: false,
        installationMethod: "direct",
        mirrorPath:
          "/opt/opentofu/provider-mirror/registry.opentofu.org/hashicorp/aws",
      },
    ],
  });
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      policy: {
        allowedProviders: [
          "registry.opentofu.org/cloudflare/cloudflare",
          "registry.opentofu.org/hashicorp/aws",
        ],
        providerInstallation: { requireMirror: true },
      },
    },
  });
  await seedProviderConnections(store, seeded.capsule, {
    requiredProviders: [
      "registry.opentofu.org/cloudflare/cloudflare",
      "registry.opentofu.org/hashicorp/aws",
    ],
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.status).toBe("failed");
  expect(planRun.policy.reasons.join("\n")).toContain(
    "registry.opentofu.org/hashicorp/aws",
  );
  expect(planRun.policy.reasons.join("\n")).not.toContain(
    "registry.opentofu.org/cloudflare/cloudflare, registry.opentofu.org/hashicorp/aws",
  );
  const policyEvents = planRun.auditEvents.filter(
    (event) => event.type === "plan.policy_evaluated",
  );
  expect(policyEvents.at(-1)?.data).toMatchObject({
    providerMirrorRequired: true,
    providerMirrorPassed: false,
    providerMirrorEvidenceCount: 2,
  });
});

test("capsule plan blocks when mirror evidence omits a required provider", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    requiredProviders: [
      "registry.opentofu.org/cloudflare/cloudflare",
      "registry.opentofu.org/hashicorp/aws",
    ],
    providerInstallation: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        mirrored: true,
        installationMethod: "filesystem_mirror",
        attested: true,
        attestationMethod: "forced_filesystem_mirror_init",
        mirrorPath:
          "/opt/opentofu/provider-mirror/registry.opentofu.org/cloudflare/cloudflare",
      },
    ],
  });
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      policy: {
        allowedProviders: [
          "registry.opentofu.org/cloudflare/cloudflare",
          "registry.opentofu.org/hashicorp/aws",
        ],
        providerInstallation: { requireMirror: true },
      },
    },
  });
  await seedProviderConnections(store, seeded.capsule, {
    requiredProviders: [
      "registry.opentofu.org/cloudflare/cloudflare",
      "registry.opentofu.org/hashicorp/aws",
    ],
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.status).toBe("failed");
  expect(planRun.policy.reasons.join("\n")).toContain(
    "provider installation attestation is missing for required providers: registry.opentofu.org/hashicorp/aws",
  );
});

test("capsule plan blocks when mirror evidence is not actual install attestation", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    requiredProviders: ["registry.opentofu.org/cloudflare/cloudflare"],
    providerInstallation: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        mirrored: true,
        installationMethod: "filesystem_mirror",
        mirrorPath:
          "/opt/opentofu/provider-mirror/registry.opentofu.org/cloudflare/cloudflare",
      },
    ],
  });
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      policy: {
        allowedProviders: ["registry.opentofu.org/cloudflare/cloudflare"],
        providerInstallation: { requireMirror: true },
      },
    },
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  expect(planRun.status).toBe("failed");
  expect(planRun.policy.reasons.join("\n")).toContain(
    "not attested as installed from the filesystem mirror",
  );
});

test("mirror-required policy is dispatched to plan and apply runner jobs", async () => {
  const { runner, controller } = await seededController({
    installConfig: {
      policy: {
        allowedProviders: ["registry.opentofu.org/cloudflare/cloudflare"],
        providerInstallation: { requireMirror: true },
      },
    },
  });
  runner.plan = (job) => {
    runner.planJobs.push(job);
    return Promise.resolve({
      planDigest: PLAN_DIGEST,
      planArtifact: {
        kind: "runner-local",
        ref: "runner-local://plan/tfplan",
        digest: PLAN_DIGEST,
        contentType: "application/vnd.opentofu.plan",
      },
      providerLockDigest: LOCK_DIGEST,
      requiredProviders: ["registry.opentofu.org/cloudflare/cloudflare"],
      providerInstallation: [
        {
          provider: "registry.opentofu.org/cloudflare/cloudflare",
          mirrored: true,
          installationMethod: "filesystem_mirror",
          attested: true,
          attestationMethod: "forced_filesystem_mirror_init",
          mirrorPath:
            "/opt/opentofu/provider-mirror/registry.opentofu.org/cloudflare/cloudflare",
        },
      ],
    });
  };

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(planRun.status).toBe("succeeded");
  expect(runner.planJobs[0]?.providerInstallationPolicy).toEqual({
    requireMirror: true,
  });

  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("succeeded");
  expect(runner.applyJobs[0]?.providerInstallationPolicy).toEqual({
    requireMirror: true,
  });
  const applyProviderEvent = applyRun.auditEvents.find(
    (event) => event.type === "apply.provider_installation_evaluated",
  );
  expect(applyProviderEvent?.data).toMatchObject({
    requireMirror: true,
    evidenceCount: 1,
    mirroredCount: 1,
    attestedCount: 1,
  });
});

test("the original held Run lease and deadline reach post_apply and pre_destroy runner releases", async () => {
  // Release commands run inside the same dispatching invocation as the
  // provider mutation, so they retain its actual claim and host deadline.
  const claims: NonNullable<RunExecutionControl["runLease"]>[] = [];
  const store = new class extends InMemoryOpenTofuControlStore {
    override async transitionRun(
      input: TransitionRunInput,
    ): Promise<TransitionRunResult> {
      const result = await super.transitionRun(input);
      if (result.won && input.kind === "apply" && input.setLeaseToken) {
        claims.push({ runId: input.id, leaseToken: input.setLeaseToken });
      }
      return result;
    }
  }();
  const runner = recordingRunner({
    planResourceChanges: [
      {
        address: "cloudflare_workers_script.app",
        type: "cloudflare_workers_script",
        actions: ["create"],
      },
    ],
  });
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "migrate",
        phase: "post_apply",
        executor: "runner",
        command: ["bun", "run", "migrate"],
      },
      {
        id: "retire",
        phase: "pre_destroy",
        executor: "runner",
        command: ["bun", "run", "retire"],
      },
    ]),
  });
  const activations: {
    readonly phase: string | undefined;
    readonly deadlineAt: number | undefined;
    readonly signal: boolean;
    readonly runLease: RunExecutionControl["runLease"];
    readonly parentRunId: string;
    readonly transportRunId: string;
  }[] = [];
  const profile = {
    ...multiProviderRunnerProfile(),
    capabilities: [CAPSULE_LIFECYCLE_COMMAND_CAPABILITY],
  };
  const controller = controllerWith(store, runner, {
    enqueueRun: () => Promise.resolve(),
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
    releaseActivator: createRunnerReleaseActivator({
      release: async (job, control) => {
        activations.push({
          phase: job.commands[0]?.phase,
          deadlineAt: control?.deadlineAt,
          signal: control?.signal instanceof AbortSignal,
          runLease: control?.runLease,
          parentRunId: job.applyRunId,
          transportRunId: job.runId,
        });
        return {
          status: "succeeded",
          runId: job.runId,
          commandCount: job.commands.length,
        };
      },
    }),
  });
  const deadlineAt = Date.parse("2026-10-11T08:30:59.920Z");
  const dispatchWithDeadline = (run: {
    readonly id: string;
    readonly workspaceId: string;
  }, action: "plan" | "apply") =>
    controller.dispatchQueuedRun(
      { action, runId: run.id, workspaceId: run.workspaceId },
      { deadlineAt },
    );

  const create = await controller.createCapsulePlan("cap_fixture1");
  await dispatchWithDeadline(create.planRun, "plan");
  const createPlan = (await store.getPlanRun(create.planRun.id))!;
  const { applyRun } = await controller.createApplyRun({
    planRunId: createPlan.id,
    expected: applyExpectedGuardFromPlanRun(createPlan),
  });
  await dispatchWithDeadline(applyRun, "apply");
  expect((await store.getApplyRun(applyRun.id))?.status).toBe("succeeded");

  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await dispatchWithDeadline(destroy.planRun, "plan");
  await controller.approveRun(destroy.planRun.id);
  const destroyPlan = (await store.getPlanRun(destroy.planRun.id))!;
  const { applyRun: destroyRun } = await controller.createApplyRun({
    planRunId: destroyPlan.id,
    expected: applyExpectedGuardFromPlanRun(destroyPlan),
  });
  await dispatchWithDeadline(destroyRun, "apply");

  expect(claims).toHaveLength(2);
  expect(claims.every((claim) => claim.leaseToken.length > 0)).toBe(true);
  expect(activations).toEqual([
    {
      phase: "post_apply",
      deadlineAt,
      signal: true,
      runLease: claims[0],
      parentRunId: applyRun.id,
      transportRunId: `release_${applyRun.id}`,
    },
    {
      phase: "pre_destroy",
      deadlineAt,
      signal: true,
      runLease: claims[1],
      parentRunId: destroyRun.id,
      transportRunId: `release_${destroyRun.id}`,
    },
  ]);
});

for (const phase of ["post_apply", "pre_destroy"] as const) {
  test(`a ${phase} runner release cannot settle after its original Run lease is replaced`, async () => {
    const store = new InMemoryOpenTofuControlStore();
    const runner = recordingRunner();
    await seedRunnableCapsuleModel(store, {
      environment: "preview",
      installConfig: lifecycleInstallConfig([
        {
          id: "lifecycle",
          phase,
          executor: "runner",
          command: ["bun", "run", "lifecycle"],
        },
      ]),
    });
    let releaseControl: RunExecutionControl | undefined;
    const profile = {
      ...multiProviderRunnerProfile(),
      capabilities: [CAPSULE_LIFECYCLE_COMMAND_CAPABILITY],
    };
    const controller = controllerWith(store, runner, {
      runnerProfiles: [profile],
      defaultRunnerProfileId: profile.id,
      runRenewalIntervalMs: 0,
      releaseActivator: createRunnerReleaseActivator({
        release: async (job, control) => {
          releaseControl = control;
          const original = control?.runLease;
          expect(original).toBeDefined();
          expect(original!.runId).toBe(job.applyRunId);
          const current = (await store.getApplyRun(job.applyRunId))!;
          const takeover = await store.transitionRun({
            kind: "apply",
            id: current.id,
            expectFrom: ["running"],
            expectLeaseToken: original!.leaseToken,
            setLeaseToken: "successor-release-owner",
            run: current,
          });
          expect(takeover.won).toBe(true);
          return {
            status: "succeeded",
            runId: job.runId,
            commandCount: job.commands.length,
          };
        },
      }),
    });

    const create = await controller.createCapsulePlan("cap_fixture1");
    const created = await controller.createApplyRun({
      planRunId: create.planRun.id,
      expected: applyExpectedGuardFromPlanRun(create.planRun),
    });
    let result = created;
    if (phase === "pre_destroy") {
      expect(created.applyRun.status).toBe("succeeded");
      const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
      await controller.approveRun(destroy.planRun.id);
      result = await controller.createApplyRun({
        planRunId: destroy.planRun.id,
        expected: applyExpectedGuardFromPlanRun(destroy.planRun),
      });
    }

    expect(releaseControl?.signal?.aborted).toBe(true);
    expect(releaseControl?.runLease?.leaseToken).not.toBe("successor-release-owner");
    expect(result.applyRun.status).toBe("running");
    expect((await controller.getApplyRun(result.applyRun.id)).applyRun.status).toBe(
      "running",
    );
    expect(runner.applyJobs).toHaveLength(1);
    expect(runner.destroyJobs).toHaveLength(0);
  });
}

test("a pre_destroy release the runner refused for lack of deadline headroom requeues the destroy", async () => {
  // Nothing ran: the release was refused before dispatch. The destroy must be
  // redelivered under a fresh deadline, not fail as a decisive lifecycle run.
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    planResourceChanges: [
      {
        address: "cloudflare_workers_script.app",
        type: "cloudflare_workers_script",
        actions: ["create"],
      },
    ],
  });
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "retire",
        phase: "pre_destroy",
        executor: "operator",
        command: ["bun", "run", "retire"],
      },
    ]),
  });
  let activations = 0;
  const controller = controllerWith(store, runner, {
    enqueueRun: () => Promise.resolve(),
    releaseActivator: {
      activate: () => {
        activations += 1;
        if (activations === 1) {
          return Promise.reject(
            new OpenTofuRunnerInfrastructureError(
              "runner failure (run_deadline_exceeded)",
              { reason: "run_deadline_exceeded" },
            ),
          );
        }
        return Promise.resolve({ status: "succeeded" });
      },
    },
  });
  const deadlineAt = Date.parse("2026-10-11T08:30:59.920Z");
  const dispatch = (
    run: { readonly id: string; readonly workspaceId: string },
    action: "plan" | "apply",
  ) =>
    controller.dispatchQueuedRun(
      { action, runId: run.id, workspaceId: run.workspaceId },
      { deadlineAt },
    );
  const create = await controller.createCapsulePlan("cap_fixture1");
  await dispatch(create.planRun, "plan");
  const createPlan = (await store.getPlanRun(create.planRun.id))!;
  const { applyRun } = await controller.createApplyRun({
    planRunId: createPlan.id,
    expected: applyExpectedGuardFromPlanRun(createPlan),
  });
  await dispatch(applyRun, "apply");
  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await dispatch(destroy.planRun, "plan");
  await controller.approveRun(destroy.planRun.id);
  const destroyPlan = (await store.getPlanRun(destroy.planRun.id))!;
  const { applyRun: destroyRun } = await controller.createApplyRun({
    planRunId: destroyPlan.id,
    expected: applyExpectedGuardFromPlanRun(destroyPlan),
  });

  await dispatch(destroyRun, "apply");
  const requeued = (await store.getApplyRun(destroyRun.id))!;
  expect(requeued.status).toBe("queued");
  expect(
    requeued.auditEvents.some(
      (event) => event.type === "destroy.retry_scheduled",
    ),
  ).toBe(true);
  expect(
    requeued.auditEvents.some((event) =>
      event.type.startsWith("lifecycle_action.pre_destroy."),
    ),
  ).toBe(false);
  expect(runner.destroyJobs).toHaveLength(0);

  await dispatch(destroyRun, "apply");
  expect((await store.getApplyRun(destroyRun.id))?.status).toBe("succeeded");
  expect(activations).toBe(2);
  expect(runner.destroyJobs).toHaveLength(1);
});

test("a post_apply release the runner refused is recorded as not dispatched", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    planResourceChanges: [
      {
        address: "cloudflare_workers_script.app",
        type: "cloudflare_workers_script",
        actions: ["create"],
      },
    ],
  });
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "migrate",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "migrate"],
      },
    ]),
  });
  const controller = controllerWith(store, runner, {
    releaseActivator: {
      activate: () =>
        Promise.reject(
          new OpenTofuRunnerInfrastructureError(
            "runner failure (run_deadline_exceeded)",
            { reason: "run_deadline_exceeded" },
          ),
        ),
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("failed");
  const lifecycleEvent = applyRun.auditEvents.find((event) =>
    event.type.startsWith("lifecycle_action.post_apply."),
  );
  expect(lifecycleEvent?.data?.actionDispatched).toBe(false);
});

test("service-side lifecycle action receives only non-sensitive OpenTofu outputs", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    {
      launch_url: {
        sensitive: false,
        value: "https://yuru-smoke-secret.example",
      },
      public_url: { sensitive: false, value: "https://public.example" },
      public_status: { sensitive: false, value: "sk-output-raw-token" },
      worker_name: { sensitive: false, value: "yuru-smoke-secret" },
      bucket_name: { sensitive: false, value: "my-bucket" },
      admin_token: { sensitive: true, value: "super-secret-token" },
    },
  );
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "activate",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "app:activate"],
      },
    ]),
  });
  const boundConnection = await store.getConnection(
    "conn_fixture_ws_test001_cloudflare",
  );
  expect(boundConnection).toBeDefined();
  await store.putConnection({
    ...boundConnection!,
    scopeHints: {
      ...boundConnection!.scopeHints,
      providerConfig: {
        base_url: "https://provider.example.test/api",
      },
    },
  });
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: (input) => {
        activations.push(input);
        return Promise.resolve({
          status: "pending",
          kind: "operator.release",
          metadata: { artifactName: "preview" },
        });
      },
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun, capsule } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(applyRun.diagnostics).toContainEqual(
    expect.objectContaining({
      code: "capsule_lifecycle_action_failed",
      severity: "error",
    }),
  );
  expect(capsule?.status).toBe("error");
  expect(applyRun.stateVersionId).toBeDefined();
  expect(applyRun.outputId).toBeDefined();
  expect(await store.getStateVersion(applyRun.stateVersionId!)).toBeDefined();
  expect(await store.getOutput(applyRun.outputId!)).toBeDefined();
  expect(activations).toHaveLength(1);
  expect(activations[0]?.nonSensitiveOutputs).toEqual({
    launch_url: "https://yuru-smoke-secret.example",
    public_url: "https://public.example",
    worker_name: "yuru-smoke-secret",
    bucket_name: "my-bucket",
  });
  expect(activations[0]?.providerConfigurations).toEqual({
    format: "takosumi.provider-configurations@v1",
    providers: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        alias: "main",
        configuration: {
          base_url: "https://provider.example.test/api",
        },
      },
    ],
  });
  expect(activations[0]?.credentials).toBeUndefined();
  expect(JSON.stringify(activations[0])).not.toContain("admin_token");
  expect(JSON.stringify(activations[0])).not.toContain("super-secret-token");
  expect(JSON.stringify(activations[0])).not.toContain("sk-output-raw-token");

  const activity = (await store.listActivityEvents("ws_test001")).find(
    (event) =>
      event.action === "release_activation.failed" &&
      event.metadata.activationKind === "operator.release",
  );
  expect(activity).toBeDefined();
  expect(activity).toMatchObject({
    targetType: "state_version",
    targetId: applyRun.stateVersionId,
    runId: applyRun.id,
    metadata: {
      capsuleId: "cap_fixture1",
      applyRunId: applyRun.id,
      stateVersionId: applyRun.stateVersionId,
      outputCount: 4,
      activationKind: "operator.release",
      hasHealthUrl: false,
      metadataKeys: ["artifactName"],
    },
  });
  expect(JSON.stringify(activity)).not.toContain(
    "https://yuru-smoke-secret.example",
  );
  expect(JSON.stringify(activity)).not.toContain("super-secret-token");
});

test("post-apply terminal release failure retains bounded redacted command diagnostics", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const materializerFailure = JSON.stringify({
    stage: "runtime_secret_materialization",
    code: "runtime_secret_file_failed",
  });
  const secret = "run-engine-release-secret";
  const detail = `${materializerFailure}\ntoken=[redacted]`;
  let activationCalls = 0;
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "activate",
        phase: "post_apply",
        executor: "runner",
        command: ["bun", "run", "release"],
      },
    ]),
  });
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: () => {
        activationCalls += 1;
        return Promise.reject(
          new OpenTofuRunnerExecutionError(
            "runner request failed (release_command_failed)",
            {
              reason: "release_command_failed",
              detail: `${materializerFailure}\ntoken=${secret}`,
            },
          ),
        );
      },
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun, capsule } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(capsule?.status).toBe("error");
  expect(activationCalls).toBe(1);
  const diagnostic = applyRun.diagnostics?.find(
    (entry) => entry.code === CAPSULE_LIFECYCLE_ACTION_FAILED_ERROR_CODE,
  );
  expect(diagnostic).toMatchObject({
    severity: "error",
    code: CAPSULE_LIFECYCLE_ACTION_FAILED_ERROR_CODE,
    detail,
  });
  expect(diagnostic?.message).toContain("release_command_failed");
  expect(diagnostic?.detail).toContain(materializerFailure);
  expect(diagnostic?.detail).toContain("[redacted]");
  expect(diagnostic?.detail).not.toContain(secret);
  expect((diagnostic?.detail ?? "").length).toBeLessThanOrEqual(4_096);
});

test("release activator receives service-side post-apply actions as opaque argv", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    {
      launch_url: { sensitive: false, value: "https://x.example" },
    },
  );
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "activate",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "app:activate", "--target", "runtime"],
        workingDirectory: ".",
        timeoutSeconds: 900,
        env: { APP_RELEASE_TARGET: "runtime" },
      },
    ]),
  });
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: (input) => {
        activations.push(input);
        return Promise.resolve({ status: "succeeded" });
      },
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("succeeded");
  expect(activations).toHaveLength(1);
  expect(activations[0]?.commands).toEqual([
    {
      id: "activate",
      kind: "command",
      phase: "post_apply",
      executor: "operator",
      command: ["bun", "run", "app:activate", "--target", "runtime"],
      workingDirectory: ".",
      timeoutSeconds: 900,
      env: { APP_RELEASE_TARGET: "runtime" },
    },
  ]);
  const activities = await store.listActivityEvents("ws_test001");
  const pendingActivity = activities.find(
    (event) => event.action === "release_activation.pending",
  );
  expect(pendingActivity?.metadata).toMatchObject({
    activationKind: "takosumi.install-config-actions@v1",
    commandCount: 1,
    message: "post-apply lifecycle actions are running",
  });
  const activity = activities.find(
    (event) => event.action === "release_activation.succeeded",
  );
  expect(activity?.metadata).toMatchObject({
    commandCount: 1,
  });
});

test("post-apply runner lifecycle materializes the DB-owned runtime secret bundle only after provider apply", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  let providerApplied = false;
  const originalApply = runner.apply.bind(runner);
  runner.apply = async (job, control) => {
    const result = await originalApply(job, control);
    providerApplied = true;
    return result;
  };
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: runtimeSecretLifecycleInstallConfig(),
  });
  const bundle = fakeRuntimeSecretFileBundle();
  const materializeCalls: unknown[] = [];
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    runtimeSecretFileMaterializer: {
      materialize: (input) => {
        expect(providerApplied).toBe(true);
        materializeCalls.push(input);
        return Promise.resolve(bundle);
      },
      retire: () => Promise.resolve(),
    },
    releaseActivator: {
      activate: (input) => {
        activations.push(input);
        return Promise.resolve({ status: "succeeded" });
      },
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(materializeCalls).toHaveLength(0);
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("succeeded");
  expect(materializeCalls).toEqual([
    {
      workspaceId: "ws_test001",
      capsuleId: "cap_fixture1",
      installConfigId: "cfg_fixture",
      phase: "post_apply",
    },
  ]);
  expect(activations).toHaveLength(1);
  expect(activations[0]?.runtimeSecretFileBundle).toBe(bundle);
  expect(JSON.stringify(activations[0])).not.toContain("fixture-secret-value");
});

test("failed provider apply and destroy admission never expose or rotate runtime secrets", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  runner.apply = async (job) => {
    runner.applyJobs.push(job);
    return {
      providerExecutionFailure: {
        kind: "provider_execution_failed" as const,
        statePersistence: "persisted" as const,
      },
      stateDigest: STATE_DIGEST,
      providerInstallation: providerInstallationForMutation(
        job.planRun.requiredProviders,
      ),
      rawOutputRef: job.rawOutputRef,
      executionEvidence: fixtureExecutionEvidence(job, "apply", {
        outcome: "provider_failed_state_persisted",
      }),
    };
  };
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: runtimeSecretLifecycleInstallConfig(),
  });
  let materializeCalls = 0;
  let retireCalls = 0;
  const controller = controllerWith(store, runner, {
    runtimeSecretFileMaterializer: {
      materialize: () => {
        materializeCalls += 1;
        return Promise.resolve(fakeRuntimeSecretFileBundle());
      },
      retire: () => {
        retireCalls += 1;
        return Promise.resolve();
      },
    },
    releaseActivator: {
      activate: () => Promise.resolve({ status: "succeeded" }),
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(materializeCalls).toBe(0);
  expect(retireCalls).toBe(0);
  expect(runner.destroyJobs).toHaveLength(0);
});

test("successful destroy retires the exact Capsule runtime secret bundle without rematerializing it", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: runtimeSecretLifecycleInstallConfig(),
  });
  const materializeCalls: Parameters<RuntimeSecretFileMaterializer["materialize"]>[0][] = [];
  const retireCalls: Parameters<RuntimeSecretFileMaterializer["retire"]>[0][] = [];
  const controller = controllerWith(store, runner, {
    runtimeSecretFileMaterializer: {
      materialize: (input) => {
        materializeCalls.push(input);
        return Promise.resolve(fakeRuntimeSecretFileBundle());
      },
      retire: (input) => {
        retireCalls.push(input);
        return Promise.resolve();
      },
    },
    releaseActivator: {
      activate: () => Promise.resolve({ status: "succeeded" }),
    },
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  const destroyed = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(destroyed.applyRun.status).toBe("succeeded");
  expect(destroyed.capsule?.status).toBe("destroyed");
  expect(materializeCalls).toHaveLength(1);
  expect(retireCalls).toEqual([
    {
      workspaceId: "ws_test001",
      capsuleId: "cap_fixture1",
      installConfigId: "cfg_fixture",
      profileDigest: await stableJsonDigest(
        RUNTIME_SECRET_PROFILE.runtimeSecretFile,
      ),
    },
  ]);
});

test("destroy captures the sealed runtime-secret digest after profile rebind or removal", async () => {
  for (const runtimeBindingMaterialization of [
    {
      ...RUNTIME_SECRET_PROFILE,
      runtimeSecretFile: {
        ...RUNTIME_SECRET_PROFILE.runtimeSecretFile,
        fileName: "changed.json",
      },
    },
    undefined,
  ]) {
    const store = new InMemoryOpenTofuControlStore();
    const runner = recordingRunner();
    const seeded = await seedRunnableCapsuleModel(store, {
      environment: "preview",
      installConfig: runtimeSecretLifecycleInstallConfig(),
    });
    const controller = controllerWith(store, runner, {
      runtimeSecretFileMaterializer: createRuntimeSecretFileMaterializer({
        store,
        crypto: new PlaceholderSecretBoundaryCrypto(),
      }),
      releaseActivator: {
        activate: () => Promise.resolve({ status: "succeeded" }),
      },
    });
    const create = await controller.createCapsulePlan(seeded.capsule.id);
    await controller.createApplyRun({
      planRunId: create.planRun.id,
      expected: applyExpectedGuardFromPlanRun(create.planRun),
    });
    const ownerRef = `runtime_secret_file_${seeded.capsule.id}`;
    expect(await store.getSecretBlob(ownerRef)).toBeDefined();

    const target = {
      ...seeded.installConfig,
      id: `cfg_rebound_${runtimeBindingMaterialization ? "changed" : "removed"}`,
      runtimeBindingMaterialization,
    };
    await store.putInstallConfig(target);
    const active = await store.getCapsule(seeded.capsule.id);
    if (!active) throw new Error("fixture Capsule is missing");
    await store.putCapsule({ ...active, installConfigId: target.id });

    const destroy = await controller.createCapsuleDestroyPlan(seeded.capsule.id);
    await controller.approveRun(destroy.planRun.id);
    const destroyed = await controller.createApplyRun({
      planRunId: destroy.planRun.id,
      expected: applyExpectedGuardFromPlanRun(destroy.planRun),
    });
    expect(destroyed.applyRun.status).toBe("succeeded");
    expect(runner.destroyJobs).toHaveLength(1);
    expect(await store.getSecretBlob(ownerRef)).toBeUndefined();
    const pending = destroyed.applyRun.auditEvents.find(
      (event) => event.type === "runtime_secret.retirement.pending",
    );
    expect(pending?.data).toMatchObject({
      capsuleId: seeded.capsule.id,
      installConfigId: target.id,
      profileDigest: await stableJsonDigest(
        RUNTIME_SECRET_PROFILE.runtimeSecretFile,
      ),
    });
    expect(
      destroyed.applyRun.auditEvents.some(
        (event) => event.type === "runtime_secret.retirement.completed",
      ),
    ).toBe(true);
  }
});

test("runtime-secret retirement intent resolution fails before provider destroy dispatch", async () => {
  const store = new FailingNthInstallConfigReadStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: runtimeSecretLifecycleInstallConfig(),
  });
  const controller = controllerWith(store, runner, {
    runtimeSecretFileMaterializer: {
      materialize: () => Promise.resolve(fakeRuntimeSecretFileBundle()),
      retire: () => Promise.resolve(),
    },
    releaseActivator: {
      activate: () => Promise.resolve({ status: "succeeded" }),
    },
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  // Apply admission and its serialized revalidation consume the first two
  // reads. The third is #runtimeSecretRetirementIntent, immediately before the
  // destroy path may dispatch any lifecycle or Provider work.
  store.armInstallConfigReadFailure(3);

  const failed = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(store.installConfigReads).toBe(3);
  expect(failed.applyRun.status).toBe("failed");
  expect(runner.destroyJobs).toHaveLength(0);
});

test("a malformed sealed runtime-secret fence blocks provider destroy before dispatch", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: runtimeSecretLifecycleInstallConfig(),
  });
  const controller = controllerWith(store, runner, {
    runtimeSecretFileMaterializer: createRuntimeSecretFileMaterializer({
      store,
      crypto: new PlaceholderSecretBoundaryCrypto(),
    }),
    releaseActivator: {
      activate: () => Promise.resolve({ status: "succeeded" }),
    },
  });
  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const ownerRef = "runtime_secret_file_cap_fixture1";
  const original = await store.getSecretBlob(ownerRef);
  if (!original) throw new Error("fixture sealed blob is missing");
  await store.deleteSecretBlob(ownerRef);
  await store.createSecretBlobIfAbsent({ ...original, aad: "{}" });

  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  const failed = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });
  expect(failed.applyRun.status).toBe("failed");
  expect(runner.destroyJobs).toHaveLength(0);
  expect(await store.getSecretBlob(ownerRef)).toMatchObject({ aad: "{}" });
});

test("destroy commits a durable runtime-secret retirement intent and retries without replaying provider destroy", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: runtimeSecretLifecycleInstallConfig(),
  });
  const retired = new Set<string>();
  let retireAttempts = 0;
  const controller = controllerWith(store, runner, {
    runtimeSecretFileMaterializer: {
      materialize: () => Promise.resolve(fakeRuntimeSecretFileBundle()),
      retire: (input) => {
        retireAttempts += 1;
        retired.add(`${input.capsuleId}:${input.profileDigest}`);
        if (retireAttempts === 1) {
          // Models an acknowledgement lost after an idempotent secret-store
          // delete. The durable intent must remain retryable.
          return Promise.reject(new Error("injected retirement ack loss"));
        }
        return Promise.resolve();
      },
    },
    releaseActivator: {
      activate: () => Promise.resolve({ status: "succeeded" }),
    },
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  const first = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(first.applyRun.status).toBe("succeeded");
  expect(first.capsule?.status).toBe("destroyed");
  expect(runner.destroyJobs).toHaveLength(1);
  expect(retireAttempts).toBe(1);
  expect(retired.size).toBe(1);
  expect(
    first.applyRun.auditEvents.some(
      (event) => event.type === "runtime_secret.retirement.pending",
    ),
  ).toBe(true);
  expect(
    first.applyRun.auditEvents.some(
      (event) => event.type === "runtime_secret.retirement.completed",
    ),
  ).toBe(false);
  expect(
    (
      await store.listPendingRuntimeSecretRetirementRuns({
        staleBeforeMs: Number.MAX_SAFE_INTEGER,
      })
    ).map((run) => run.id),
  ).toContain(first.applyRun.id);

  const repaired = await controller.runQueuedApply(first.applyRun.id);
  expect(repaired.applyRun.status).toBe("succeeded");
  expect(
    repaired.applyRun.auditEvents.some(
      (event) => event.type === "runtime_secret.retirement.completed",
    ),
  ).toBe(true);
  expect(retireAttempts).toBe(2);
  expect(retired.size).toBe(1);
  expect(runner.destroyJobs).toHaveLength(1);

  await controller.runQueuedApply(first.applyRun.id);
  expect(retireAttempts).toBe(2);
  expect(runner.destroyJobs).toHaveLength(1);
});

test("a pending sealed-secret retirement survives a later destroyed-Capsule rebind", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: runtimeSecretLifecycleInstallConfig(),
  });
  const real = createRuntimeSecretFileMaterializer({
    store,
    crypto: new PlaceholderSecretBoundaryCrypto(),
  });
  let retireAttempts = 0;
  const controller = controllerWith(store, runner, {
    runtimeSecretFileMaterializer: {
      materialize: (input) => real.materialize(input),
      retire: async (input) => {
        retireAttempts += 1;
        if (retireAttempts === 1) {
          throw new Error("injected retirement acknowledgement loss");
        }
        await real.retire(input);
      },
    },
    releaseActivator: {
      activate: () => Promise.resolve({ status: "succeeded" }),
    },
  });
  const create = await controller.createCapsulePlan(seeded.capsule.id);
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const ownerRef = `runtime_secret_file_${seeded.capsule.id}`;
  const destroy = await controller.createCapsuleDestroyPlan(seeded.capsule.id);
  await controller.approveRun(destroy.planRun.id);
  const first = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });
  expect(first.applyRun.status).toBe("succeeded");
  expect(await store.getSecretBlob(ownerRef)).toBeDefined();

  const target = {
    ...seeded.installConfig,
    id: "cfg_after_pending_retirement",
    runtimeBindingMaterialization: undefined,
  };
  await store.putInstallConfig(target);
  const destroyed = await store.getCapsule(seeded.capsule.id);
  if (!destroyed) throw new Error("fixture destroyed Capsule is missing");
  await store.putCapsule({ ...destroyed, installConfigId: target.id });

  const repaired = await controller.runQueuedApply(first.applyRun.id);
  expect(repaired.applyRun.status).toBe("succeeded");
  expect(retireAttempts).toBe(2);
  expect(runner.destroyJobs).toHaveLength(1);
  expect(await store.getSecretBlob(ownerRef)).toBeUndefined();
  expect(
    repaired.applyRun.auditEvents.some(
      (event) => event.type === "runtime_secret.retirement.completed",
    ),
  ).toBe(true);
});

test("stale runtime-secret retirement retry cannot overwrite a newer completion", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: runtimeSecretLifecycleInstallConfig(),
  });
  const retirementStarted = deferredSignal();
  const releaseRetirement = deferredSignal();
  let retireAttempts = 0;
  const runtimeSecretFileMaterializer: RuntimeSecretFileMaterializer = {
    materialize: () => Promise.resolve(fakeRuntimeSecretFileBundle()),
    retire: async () => {
      retireAttempts += 1;
      if (retireAttempts === 1) {
        // Leave the durable intent pending after the initial destroy. The
        // provider teardown has already committed and must not be replayed.
        throw new Error("injected initial retirement acknowledgement loss");
      }
      if (retireAttempts === 2) {
        retirementStarted.resolve();
        await releaseRetirement.promise;
        // This stale owner observed the pending row before the concurrent
        // owner completed it. Its failure tail must not restore that row.
        throw new Error("injected stale retirement failure");
      }
    },
  };
  const controller = controllerWith(store, runner, {
    runtimeSecretFileMaterializer,
    releaseActivator: {
      activate: () => Promise.resolve({ status: "succeeded" }),
    },
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  const first = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });
  expect(first.applyRun.status).toBe("succeeded");
  expect(runner.destroyJobs).toHaveLength(1);
  expect(retireAttempts).toBe(1);

  const retryAController = controllerWith(store, runner, {
    runtimeSecretFileMaterializer,
  });
  const retryBController = controllerWith(store, runner, {
    runtimeSecretFileMaterializer,
  });
  const retryA = retryAController.runQueuedApply(first.applyRun.id);
  await retirementStarted.promise;

  const retryB = await retryBController.runQueuedApply(first.applyRun.id);
  expect(
    retryB.applyRun.auditEvents.some(
      (event) => event.type === "runtime_secret.retirement.completed",
    ),
  ).toBe(true);
  expect(retireAttempts).toBe(3);

  releaseRetirement.resolve();
  await retryA;

  const final = await store.getApplyRun(first.applyRun.id);
  expect(final).toBeDefined();
  expect(
    final!.auditEvents.filter(
      (event) => event.type === "runtime_secret.retirement.completed",
    ),
  ).toHaveLength(1);
  expect(
    (
      await store.listPendingRuntimeSecretRetirementRuns({
        staleBeforeMs: Number.MAX_SAFE_INTEGER,
      })
    ).map((run) => run.id),
  ).not.toContain(first.applyRun.id);

  await retryBController.runQueuedApply(first.applyRun.id);
  expect(retireAttempts).toBe(3);
  expect(runner.destroyJobs).toHaveLength(1);
});

test("lifecycle action plan fails when the selected RunnerProfile lacks its declared capability", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "runner",
        command: ["bun", "run", "publish"],
      },
    ]),
  });
  const profile = { ...multiProviderRunnerProfile(), capabilities: [] };
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  await expect(
    controller.createCapsulePlan("cap_fixture1"),
  ).rejects.toMatchObject({
    code: "failed_precondition",
    message: expect.stringContaining("unavailable runner capability"),
  });
  expect(runner.planJobs).toHaveLength(0);
});

test("runner lifecycle actions reject mixed provider credential opt-in within one phase", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "with-provider-credentials",
        phase: "post_apply",
        executor: "runner",
        command: ["bun", "run", "publish"],
        useProviderCredentials: true,
      },
      {
        id: "without-provider-credentials",
        phase: "post_apply",
        executor: "runner",
        command: ["bun", "run", "verify"],
      },
    ]),
  });
  const profile = {
    ...multiProviderRunnerProfile(),
    capabilities: [CAPSULE_LIFECYCLE_COMMAND_CAPABILITY],
  };
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  await expect(
    controller.createCapsulePlan("cap_fixture1"),
  ).rejects.toMatchObject({
    code: "failed_precondition",
    message: expect.stringContaining(
      "must all opt in to provider credentials or all run without them",
    ),
  });
  expect(runner.planJobs).toHaveLength(0);
});

test("apply fails closed when a pinned runner lifecycle capability was revoked after plan", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "runner",
        command: ["bun", "run", "publish"],
      },
    ]),
  });
  const capableProfile = {
    ...multiProviderRunnerProfile(),
    capabilities: [CAPSULE_LIFECYCLE_COMMAND_CAPABILITY],
  };
  const planningController = controllerWith(store, runner, {
    runnerProfiles: [capableProfile],
    defaultRunnerProfileId: capableProfile.id,
  });
  const { planRun } =
    await planningController.createCapsulePlan("cap_fixture1");

  const applyController = controllerWith(store, runner, {
    runnerProfiles: [{ ...capableProfile, capabilities: [] }],
    defaultRunnerProfileId: capableProfile.id,
  });
  const { applyRun } = await applyController.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(applyRun.diagnostics).toContainEqual(
    expect.objectContaining({
      message: expect.stringContaining("unavailable runner capability"),
    }),
  );
  expect(runner.applyJobs).toHaveLength(0);
});

test("operator lifecycle actions use operator authority instead of RunnerProfile capability", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "publish"],
      },
    ]),
  });
  const profile = { ...multiProviderRunnerProfile(), capabilities: [] };
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
    releaseActivator: {
      activate: (input) => {
        activations.push(input);
        return Promise.resolve({ status: "succeeded" });
      },
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(planRun.status).toBe("succeeded");
  expect(applyRun.status).toBe("succeeded");
  expect(activations).toHaveLength(1);
  expect(activations[0]?.commands[0]?.executor).toBe("operator");
});

test("post-apply lifecycle Activity does not stay pending when ledger commit conflicts", async () => {
  const inner = new CloudflareD1OpenTofuControlStore(new SqliteFakeD1());
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(inner, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "publish"],
      },
    ]),
  });
  const store = new Proxy(inner, {
    get(target, property, receiver) {
      if (property === "commitRunState") {
        return () => Promise.reject(new Error("injected ledger conflict"));
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as OpenTofuControlStore;
  let controller: OpenTofuController;
  controller = controllerWith(store, runner, {
    enqueueRun: async (dispatch) => {
      if (dispatch.cause === "controller_retry") return;
      if (dispatch.action === "plan") {
        await controller.runQueuedPlan(dispatch.runId);
      } else if (dispatch.action === "apply") {
        await controller.runQueuedApply(dispatch.runId);
      }
    },
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: () => Promise.resolve({ status: "succeeded" }),
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("queued");
  expect(
    applyRun.auditEvents.some(
      (event) => event.type === "apply.artifact_ledger_retry_scheduled",
    ),
  ).toBe(true);
  const lifecycleActivities = (
    await inner.listActivityEvents("ws_test001")
  ).filter(
    (event) =>
      event.runId === applyRun.id &&
      event.action.startsWith("release_activation."),
  );
  expect(lifecycleActivities.map((event) => event.action)).toEqual([
    "release_activation.succeeded",
    "release_activation.pending",
  ]);
});

test("lifecycle actions are pinned with the Plan instead of reread from mutable InstallConfig", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "reviewed",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "reviewed"],
      },
    ]),
  });
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    releaseActivator: {
      activate: (input) => {
        activations.push(input);
        return Promise.resolve({ status: "succeeded" });
      },
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  await store.putInstallConfig({
    ...seeded.installConfig,
    ...lifecycleInstallConfig([
      {
        id: "changed-after-plan",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "changed"],
      },
    ]),
  });
  await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(activations[0]?.commands.map((command) => command.id)).toEqual([
    "reviewed",
  ]);
});

test("a former lifecycle output name is ordinary data and never triggers actions", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    {
      takosumi_release: {
        sensitive: false,
        value: { status: "ordinary-module-data" },
      },
      launch_url: { sensitive: false, value: "https://takos.example" },
    },
  );
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      outputAllowlist: {
        takosumi_release: { from: "takosumi_release", type: "json" },
      },
    },
  });
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: (input) => {
        activations.push(input);
        return Promise.resolve({ status: "succeeded" });
      },
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("succeeded");
  expect(activations).toHaveLength(0);
  expect(applyRun.outputId).toBeDefined();
  const output = await store.getOutput(applyRun.outputId!);
  expect(output?.publicOutputs).toEqual({
    takosumi_release: { status: "ordinary-module-data" },
  });
  expect(output?.workspaceOutputs.takosumi_release).toEqual({
    status: "ordinary-module-data",
  });
});

test("post-apply lifecycle actions never fall back to Output data", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const originalCommit = store.commitRunState.bind(store);
  store.commitRunState = (
    input: Parameters<OpenTofuControlStore["commitRunState"]>[0],
  ) => {
    if (input.output) {
      const mutable = input.output as unknown as {
        workspaceOutputs: Record<string, unknown>;
      };
      const workspaceOutputs = {
        ...mutable.workspaceOutputs,
        takosumi_release: {
          post_apply: [
            {
              id: "publish-from-snapshot",
              executor: "operator",
              command: ["bun", "run", "release"],
              working_directory: ".",
              env_allowlist: ["CLOUDFLARE_API_TOKEN"],
            },
          ],
        },
      };
      mutable.workspaceOutputs = workspaceOutputs;
    }
    return originalCommit(input);
  };
  const runner = recordingRunner(
    {},
    {
      launch_url: { sensitive: false, value: "https://x.example" },
    },
  );
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: (input) => {
        activations.push(input);
        return Promise.resolve({ status: "succeeded" });
      },
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("succeeded");
  expect(activations).toHaveLength(0);
});

test("runner release commands receive dispatch-only provider credentials", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    {
      launch_url: { sensitive: false, value: "https://x.example" },
    },
  );
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "runner",
        command: ["bun", "run", "app:activate"],
        workingDirectory: ".",
        timeoutSeconds: 1200,
        useProviderCredentials: true,
      },
    ]),
  });
  const boundConnection = await store.getConnection(
    "conn_fixture_ws_test001_cloudflare",
  );
  expect(boundConnection).toBeDefined();
  await store.putConnection({
    ...boundConnection!,
    scopeHints: {
      ...boundConnection!.scopeHints,
      providerConfig: {
        base_url: "https://provider.example.test/api",
      },
    },
  });
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: (input) => {
        activations.push(input);
        return Promise.resolve({ status: "succeeded" });
      },
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("succeeded");
  expect(activations).toHaveLength(1);
  expect(activations[0]?.commands).toEqual([
    {
      id: "publish",
      kind: "command",
      phase: "post_apply",
      executor: "runner",
      command: ["bun", "run", "app:activate"],
      workingDirectory: ".",
      timeoutSeconds: 1200,
      useProviderCredentials: true,
    },
  ]);
  expect(activations[0]?.credentials).toMatchObject({
    env: { CLOUDFLARE_API_TOKEN: "fixture-provider-token" },
    manifest: {
      bindings: [
        expect.objectContaining({
          providerSource: "registry.opentofu.org/cloudflare/cloudflare",
          alias: "main",
          authMode: "env",
          envNames: ["CLOUDFLARE_API_TOKEN"],
        }),
      ],
    },
  });
  expect(activations[0]?.providerConfigurations).toEqual({
    format: "takosumi.provider-configurations@v1",
    providers: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        alias: "main",
        configuration: {
          base_url: "https://provider.example.test/api",
        },
      },
    ],
  });

  const activity = (await store.listActivityEvents("ws_test001")).find(
    (event) => event.action === "release_activation.succeeded",
  );
  expect(JSON.stringify(activity)).not.toContain("fixture-provider-token");
});

test("operator lifecycle actions do not receive ProviderConnection material", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    {
      launch_url: { sensitive: false, value: "https://x.example" },
    },
  );
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "app:activate"],
        workingDirectory: ".",
        timeoutSeconds: 1200,
      },
    ]),
  });
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: (input) => {
        activations.push(input);
        return Promise.resolve({ status: "succeeded" });
      },
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("succeeded");
  expect(activations).toHaveLength(1);
  expect(activations[0]?.commands).toEqual([
    {
      id: "publish",
      kind: "command",
      phase: "post_apply",
      executor: "operator",
      command: ["bun", "run", "app:activate"],
      workingDirectory: ".",
      timeoutSeconds: 1200,
    },
  ]);
  expect(activations[0]?.credentials).toBeUndefined();

  const activity = (await store.listActivityEvents("ws_test001")).find(
    (event) => event.action === "release_activation.succeeded",
  );
  expect(JSON.stringify(activity)).not.toContain("fixture-provider-token");
});

test("output command-shaped data is ignored in favor of the validated InstallConfig action", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    {
      takosumi_release: {
        sensitive: false,
        value: {
          post_apply: [
            {
              id: "app-activation-is-opaque",
              executor: "operator",
              command: ["bun", "run", "app:activate"],
              working_directory: "backend",
              env: {
                APP_RELEASE_TARGET: "production",
                BAD_NAME: "ok",
                "bad-name": "ignored",
                TAKOSUMI_OUTPUTS_JSON: "ignored",
                PATH: "/tmp/bin",
                DATABASE_URL: "postgres://user:pass@db.example/app",
                MULTILINE: "one\ntwo",
              },
            },
            {
              id: "path-escape",
              executor: "operator",
              command: ["bun", "run", "activate"],
              working_directory: "../outside",
            },
            {
              id: "absolute-path",
              executor: "operator",
              command: ["bun", "run", "activate"],
              working_directory: "/tmp",
            },
            {
              id: "control-char-argv",
              executor: "operator",
              command: ["bun", "run\nactivate"],
            },
            {
              id: "bad-timeout",
              executor: "operator",
              command: ["bun", "run", "activate"],
              timeout_seconds: 0,
            },
          ],
        },
      },
    },
  );
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "app-activation-is-opaque",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "app:activate"],
        workingDirectory: "backend",
        env: {
          APP_RELEASE_TARGET: "production",
          BAD_NAME: "ok",
        },
      },
    ]),
  });
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: (input) => {
        activations.push(input);
        return Promise.resolve({ status: "succeeded" });
      },
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(activations).toHaveLength(1);
  expect(activations[0]?.commands).toEqual([
    {
      id: "app-activation-is-opaque",
      kind: "command",
      phase: "post_apply",
      command: ["bun", "run", "app:activate"],
      workingDirectory: "backend",
      env: {
        APP_RELEASE_TARGET: "production",
        BAD_NAME: "ok",
      },
      executor: "operator",
    },
  ]);
  expect(JSON.stringify(activations[0])).not.toContain("postgres://");
  expect(JSON.stringify(activations[0])).not.toContain("TAKOSUMI_OUTPUTS_JSON");
  expect(JSON.stringify(activations[0])).not.toContain("../outside");
});

test("post-apply lifecycle execution renews the run heartbeat and Capsule lease", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "release"],
      },
    ]),
  });
  let clock = 10_000;
  const now = () => (clock += 1);
  const observed = observingCapsuleCoordination(now);
  let releaseActivation!: () => void;
  const activationHold = new Promise<void>((resolve) => {
    releaseActivation = resolve;
  });
  let activationEntered!: (input: {
    readonly applyRunId: string;
    readonly heartbeatAt: number;
  }) => void;
  const entered = new Promise<{
    readonly applyRunId: string;
    readonly heartbeatAt: number;
  }>((resolve) => {
    activationEntered = resolve;
  });
  const controller = controllerWith(store, runner, {
    now,
    capsuleCoordination: observed.coordination,
    runRenewalIntervalMs: 5,
    releaseActivator: {
      activate: async (input) => {
        activationEntered({
          applyRunId: input.applyRun.id,
          heartbeatAt:
            (await store.getApplyRun(input.applyRun.id))?.heartbeatAt ?? 0,
        });
        await activationHold;
        return { status: "succeeded" };
      },
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const applying = controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  const blocked = await expectWithin(entered, 1_000);
  const renewedHeartbeat = await waitForRenewedApplyHeartbeat({
    store,
    applyRunId: blocked.applyRunId,
    initialHeartbeat: blocked.heartbeatAt,
    renewCalls: observed.renewCalls,
  });

  expect(renewedHeartbeat).toBeGreaterThan(blocked.heartbeatAt);
  expect(runner.applyJobs).toHaveLength(1);
  releaseActivation();
  expect((await applying).applyRun.status).toBe("succeeded");
});

test("lost run-heartbeat CAS aborts destroy before provider dispatch", async () => {
  const store = new RejectingApplyHeartbeatStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, runner, {
    runRenewalIntervalMs: 0,
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  store.rejectApplyHeartbeat = true;

  const { applyRun } = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(applyRun.diagnostics?.map((diagnostic) => diagnostic.code)).toEqual([
    "run_heartbeat_lost",
  ]);
  expect(runner.destroyJobs).toHaveLength(0);
});

test("non-held Capsule lease aborts destroy before provider dispatch", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const inner = new InMemoryCapsuleCoordination({ now: sequenceNow(50_000) });
  let rejectRenewal = false;
  const coordination: CapsuleCoordination = {
    acquireLease: (input) => inner.acquireLease(input),
    releaseLease: (input) => inner.releaseLease(input),
    renewLease: (input) =>
      rejectRenewal
        ? Promise.resolve({
            scope: input.scope,
            holderId: input.holderId,
            token: input.token,
            acquired: false,
            expiresAt: "1970-01-01T00:00:00.000Z",
          })
        : inner.renewLease(input),
  };
  const controller = controllerWith(store, runner, {
    capsuleCoordination: coordination,
    runRenewalIntervalMs: 0,
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  rejectRenewal = true;

  const { applyRun } = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(applyRun.diagnostics?.map((diagnostic) => diagnostic.code)).toEqual([
    "capsule_lease_lost",
  ]);
  expect(runner.destroyJobs).toHaveLength(0);
});

test("pre-destroy failure remains secondary evidence when the final Capsule lease probe is unavailable", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "retire-runtime",
        phase: "pre_destroy",
        executor: "operator",
        command: ["bun", "run", "release", "--destroy"],
      },
    ]),
  });
  const inner = new InMemoryCapsuleCoordination({ now: sequenceNow(60_000) });
  let failDestroyFinalProbe = false;
  let destroyRenewAttempts = 0;
  const initiallyRenewedDestroyScopes = new Set<string>();
  const coordination: CapsuleCoordination = {
    acquireLease: (input) => inner.acquireLease(input),
    releaseLease: (input) => inner.releaseLease(input),
    renewLease: (input) => {
      if (!failDestroyFinalProbe) return inner.renewLease(input);
      destroyRenewAttempts += 1;
      if (!initiallyRenewedDestroyScopes.has(input.scope)) {
        initiallyRenewedDestroyScopes.add(input.scope);
        return inner.renewLease(input);
      }
      return Promise.reject(
        Object.assign(new Error("coordination transport reset"), {
          retryable: true,
        }),
      );
    },
  };
  const controller = controllerWith(store, runner, {
    capsuleCoordination: coordination,
    runRenewalIntervalMs: 0,
    releaseActivator: {
      activate: () =>
        Promise.resolve({
          status: "failed",
          message: "pre-destroy lifecycle failed",
        }),
    },
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  failDestroyFinalProbe = true;

  const { applyRun } = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(applyRun.diagnostics?.map((diagnostic) => diagnostic.code)).toEqual([
    "capsule_lease_unavailable",
    CAPSULE_LIFECYCLE_ACTION_FAILED_ERROR_CODE,
  ]);
  expect(applyRun.diagnostics?.[1]?.message).toContain(
    "pre-destroy lifecycle failed",
  );
  expect(
    applyRun.auditEvents.some(
      (event) => event.type === "lifecycle_action.pre_destroy.failed",
    ),
  ).toBe(true);
  expect(
    applyRun.auditEvents.find((event) => event.type === "destroy.failed")?.data,
  ).toMatchObject({
    lifecycleActionDispatched: true,
    lifecycleActionPhase: "pre_destroy",
    lifecycleActionStatus: "failed",
  });
  expect(initiallyRenewedDestroyScopes).toEqual(
    new Set([capsuleLeaseScope("cap_fixture1", "preview")]),
  );
  expect(destroyRenewAttempts).toBeGreaterThanOrEqual(3);
  expect(runner.destroyJobs).toHaveLength(0);
});

test("a successful pre-destroy action survives a renewal failure raised right after it", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "retire-runtime",
        phase: "pre_destroy",
        executor: "operator",
        command: ["bun", "run", "release", "--destroy"],
      },
    ]),
  });
  const inner = new InMemoryCapsuleCoordination({ now: sequenceNow(60_000) });
  let failDestroyFinalProbe = false;
  const initiallyRenewedDestroyScopes = new Set<string>();
  const coordination: CapsuleCoordination = {
    acquireLease: (input) => inner.acquireLease(input),
    releaseLease: (input) => inner.releaseLease(input),
    renewLease: (input) => {
      if (!failDestroyFinalProbe) return inner.renewLease(input);
      if (!initiallyRenewedDestroyScopes.has(input.scope)) {
        initiallyRenewedDestroyScopes.add(input.scope);
        return inner.renewLease(input);
      }
      return Promise.reject(
        Object.assign(new Error("coordination transport reset"), {
          retryable: true,
        }),
      );
    },
  };
  let activations = 0;
  const controller = controllerWith(store, runner, {
    capsuleCoordination: coordination,
    runRenewalIntervalMs: 0,
    releaseActivator: {
      activate: () => {
        activations += 1;
        return Promise.resolve({ status: "succeeded" });
      },
    },
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  const created = await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  failDestroyFinalProbe = true;

  const { applyRun } = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  // The external action ran; only the fence check after it failed.
  expect(activations).toBe(1);
  expect(applyRun.status).toBe("failed");
  expect(applyRun.diagnostics?.[0]?.code).toBe("capsule_lease_unavailable");
  expect(
    applyRun.auditEvents.find(
      (event) => event.type === "lifecycle_action.pre_destroy.succeeded",
    )?.data,
  ).toMatchObject({ phase: "pre_destroy", actionDispatched: true });
  expect(
    applyRun.auditEvents.find((event) => event.type === "destroy.failed")?.data,
  ).toMatchObject({
    providerDispatched: false,
    lifecycleActionDispatched: true,
    lifecycleActionPhase: "pre_destroy",
    lifecycleActionStatus: "succeeded",
  });
  expect(runner.destroyJobs).toHaveLength(0);
  // The ledger keeps the Capsule unsafe instead of trusting the earlier Apply.
  expect(await store.getCapsuleRuntimeSafety("cap_fixture1")).toEqual({
    phase: "unknown",
    runId: applyRun.id,
    runType: "destroy_apply",
  });
  expect(created.applyRun.status).toBe("succeeded");
});

test("pre-destroy lifecycle execution renews before provider destroy dispatch", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "retire-runtime",
        phase: "pre_destroy",
        executor: "operator",
        command: ["bun", "run", "release", "--destroy"],
      },
    ]),
  });
  let clock = 20_000;
  const now = () => (clock += 1);
  const observed = observingCapsuleCoordination(now);
  let releaseActivation!: () => void;
  const activationHold = new Promise<void>((resolve) => {
    releaseActivation = resolve;
  });
  let activationEntered!: (input: {
    readonly applyRunId: string;
    readonly heartbeatAt: number;
  }) => void;
  const entered = new Promise<{
    readonly applyRunId: string;
    readonly heartbeatAt: number;
  }>((resolve) => {
    activationEntered = resolve;
  });
  const controller = controllerWith(store, runner, {
    now,
    capsuleCoordination: observed.coordination,
    runRenewalIntervalMs: 5,
    releaseActivator: {
      activate: async (input) => {
        activationEntered({
          applyRunId: input.applyRun.id,
          heartbeatAt:
            (await store.getApplyRun(input.applyRun.id))?.heartbeatAt ?? 0,
        });
        await activationHold;
        return { status: "succeeded" };
      },
    },
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  const renewCallsBeforeDestroy = observed.renewCalls();
  const destroying = controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });
  const blocked = await expectWithin(entered, 1_000);
  await waitForRenewedApplyHeartbeat({
    store,
    applyRunId: blocked.applyRunId,
    initialHeartbeat: blocked.heartbeatAt,
    renewCalls: observed.renewCalls,
    initialRenewCalls: renewCallsBeforeDestroy,
  });

  expect(
    new Set(observed.renewedScopes().slice(renewCallsBeforeDestroy)),
  ).toEqual(
    new Set([capsuleLeaseScope("cap_fixture1", "preview")]),
  );

  expect(runner.destroyJobs).toHaveLength(0);
  releaseActivation();
  expect((await destroying).applyRun.status).toBe("succeeded");
  expect(runner.destroyJobs).toHaveLength(1);
});

test("pre-destroy release commands run before OpenTofu destroy", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    {
      launch_url: { sensitive: false, value: "https://x.example" },
    },
  );
  const originalDestroy = runner.destroy!.bind(runner);
  const events: string[] = [];
  let preDestroyEvidenceWasDurable = false;
  runner.destroy = async (job) => {
    events.push("destroy");
    preDestroyEvidenceWasDurable = Boolean(
      (await store.getApplyRun(job.applyRun.id))?.auditEvents.some(
        (event) => event.type === "lifecycle_action.pre_destroy.succeeded",
      ),
    );
    return await originalDestroy(job);
  };
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "delete-worker",
        phase: "pre_destroy",
        executor: "operator",
        command: ["bun", "run", "takosumi:release", "--", "--destroy"],
        workingDirectory: ".",
      },
    ]),
  });
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: (input) => {
        events.push(`activate:${input.commands[0]?.phase ?? "none"}`);
        activations.push(input);
        return Promise.resolve({ status: "succeeded" });
      },
    },
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  const createApply = await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  expect(createApply.applyRun.status).toBe("succeeded");
  activations.length = 0;
  events.length = 0;

  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  const { applyRun } = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(applyRun.status).toBe("succeeded");
  expect(runner.destroyJobs).toHaveLength(1);
  expect(events).toEqual(["activate:pre_destroy", "destroy"]);
  expect(preDestroyEvidenceWasDurable).toBe(true);
  expect(activations).toHaveLength(1);
  expect(activations[0]?.applyRun.id).toBe(applyRun.id);
  expect(activations[0]?.sourceSnapshot?.id).toBe("snap_fixture");
  expect(activations[0]?.commands).toEqual([
    {
      id: "delete-worker",
      kind: "command",
      phase: "pre_destroy",
      executor: "operator",
      command: ["bun", "run", "takosumi:release", "--", "--destroy"],
      workingDirectory: ".",
    },
  ]);
  expect(
    applyRun.auditEvents.find(
      (event) => event.type === "lifecycle_action.pre_destroy.succeeded",
    )?.data,
  ).toMatchObject({
    phase: "pre_destroy",
    status: "succeeded",
    commandCount: 1,
    actionDispatched: true,
  });
});

test.each([
  ["success", "runner", "intact"],
  ["exhausted", "runner", "intact"],
  ["dlq", "runner", "intact"],
  ["dlq", "runner", "tampered"],
  ["dlq", "runner", "missing"],
  ["dlq", "operator", "intact"],
  ["dlq", "operator", "tampered"],
] as const)("pre_destroy %s after capacity refusal settles %s release usage once with %s inputs", async (settlement, executor, integrity) => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    { launch_url: { sensitive: false, value: "https://x.example" } },
  );
  const originalDestroy = runner.destroy!.bind(runner);
  let destroyCalls = 0;
  runner.destroy = (job) => {
    destroyCalls++;
    if (destroyCalls === 1 || settlement === "exhausted") {
      return Promise.reject(
        new OpenTofuRunnerInfrastructureError("runner capacity refused", {
          reason: "capacity_exhausted",
        }),
      );
    }
    return originalDestroy(job);
  };
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "retire-runtime",
        phase: "pre_destroy",
        executor,
        command: ["bun", "run", "release", "--destroy"],
      },
    ]),
  });
  const rated: Array<{ runId: string; quantity: number }> = [];
  const controller = controllerWith(store, runner, {
    defaultBillingSettings: { mode: "showback" },
    showbackRater: {
      ratePlan: () => Promise.resolve({ ratingStatus: "rated", usdMicros: 0 }),
      rateUsage: (context) => {
        rated.push({ runId: context.runId, quantity: context.quantity });
        return Promise.resolve({ ratingStatus: "rated", usdMicros: 7_500 });
      },
    },
    enqueueRun: () => Promise.resolve(),
    releaseActivator: {
      activate: () => Promise.resolve({ status: "succeeded" }),
    },
  });
  const dispatch = async (run: { readonly id: string; readonly workspaceId: string }, action: "plan" | "apply") => {
    await controller.dispatchQueuedRun({ action, runId: run.id, workspaceId: run.workspaceId });
  };
  const create = await controller.createCapsulePlan("cap_fixture1");
  await dispatch(create.planRun, "plan");
  const createPlan = (await store.getPlanRun(create.planRun.id))!;
  const createApply = await controller.createApplyRun({
    planRunId: createPlan.id,
    expected: applyExpectedGuardFromPlanRun(createPlan),
  });
  await dispatch(createApply.applyRun, "apply");

  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await dispatch(destroy.planRun, "plan");
  const destroyPlan = (await store.getPlanRun(destroy.planRun.id))!;
  await controller.approveRun(destroyPlan.id);
  const destroyApply = await controller.createApplyRun({
    planRunId: destroyPlan.id,
    expected: applyExpectedGuardFromPlanRun(destroyPlan),
  });
  const usage = async () =>
    (await store.listUsageEvents(destroyApply.applyRun.workspaceId)).filter(
      (event) => event.runId === destroyApply.applyRun.id && event.kind === "runner_minute",
    );
  await dispatch(destroyApply.applyRun, "apply");
  const queued = (await store.getApplyRun(destroyApply.applyRun.id))!;
  expect(queued.status).toBe("queued");
  expect(await usage()).toHaveLength(0);
  expect(rated.filter((event) => event.runId === queued.id)).toHaveLength(0);

  if (integrity === "missing") {
    await store.deletePlanRunInputs(destroyPlan.id);
  } else if (integrity === "tampered") {
    const inputs = (await store.getPlanRunInputs(destroyPlan.id))!;
    await store.putPlanRunInputs({
      ...inputs,
      lifecycleActions: inputs.lifecycleActions?.map((action) => ({
        ...action,
        executor: action.executor === "runner" ? "operator" as const : "runner" as const,
      })),
    });
  }

  if (settlement === "dlq") {
    expect(await controller.markRunFailed("apply", queued.id, "retries-exhausted")).toBe(true);
  } else {
    await dispatch(queued, "apply");
  }
  const terminal = (await store.getApplyRun(queued.id))!;
  expect(terminal.status).toBe(settlement === "success" ? "succeeded" : "failed");
  if (settlement === "dlq") {
    expect(await controller.markRunFailed("apply", queued.id, "retries-exhausted")).toBe(false);
    expect(terminal.auditEvents.filter((event) => event.type === "runner_usage.pending"))
      .toHaveLength(executor === "runner" && integrity !== "tampered" && integrity !== "missing" ? 1 : 0);
  }
  const starts = terminal.auditEvents.filter((event) => event.type === "apply.started");
  const releases = terminal.auditEvents.filter(
    (event) => event.type === "lifecycle_action.pre_destroy.succeeded" && event.data?.actionDispatched === true,
  );
  expect(starts).toHaveLength(settlement === "dlq" ? 1 : 2);
  expect(releases).toHaveLength(settlement === "dlq" ? 1 : 2);
  const expectedMs = executor === "operator" || integrity === "tampered" || integrity === "missing"
    ? 0
    : (releases[0]!.at - starts[0]!.at) +
      (settlement === "success"
        ? terminal.finishedAt! - starts[1]!.at
        : settlement === "exhausted"
          ? releases[1]!.at - starts[1]!.at
          : 0);
  if (executor === "runner" && integrity !== "tampered" && integrity !== "missing") expect(expectedMs).toBeGreaterThan(0);
  const events = await usage();
  expect(events).toHaveLength(expectedMs > 0 ? 1 : 0);
  if (expectedMs > 0) {
    expect(events[0]).toMatchObject({
      idempotencyKey: `${terminal.id}:runner_minute`,
      quantity: expectedMs / 60_000,
      ratingStatus: "rated",
      usdMicros: 7_500,
    });
  }
  expect(rated.filter((event) => event.runId === terminal.id)).toEqual(
    expectedMs > 0 ? [{ runId: terminal.id, quantity: expectedMs / 60_000 }] : [],
  );
});

test.each([
  "rating", "usage-write", "usage-write-ack", "completion-write", "completion-write-ack",
  "input-read", "terminal-write", "lost-cas", "invalid-intent-duration", "invalid-intent-time",
] as const)(
  "DLQ destroy usage settlement retries after a transient %s failure",
  async (failure) => {
    let failUsageWrite: "before" | "after" | undefined;
    let failCompletionWrite: "before" | "after" | undefined;
    let failInputRead = false;
    let failTerminalWrite = false;
    let loseTerminalCas = false;
    const store = new class extends InMemoryOpenTofuControlStore {
      override async putUsageEvent(event: Parameters<OpenTofuControlStore["putUsageEvent"]>[0]) {
        const fault = event.kind === "runner_minute" ? failUsageWrite : undefined;
        if (fault) failUsageWrite = undefined;
        if (fault === "before") throw new Error("transient usage-write failure");
        const saved = await super.putUsageEvent(event);
        if (fault === "after") throw new Error("transient usage-write-ack failure");
        return saved;
      }
      override async getPlanRunInputs(id: string) {
        if (failInputRead) {
          failInputRead = false;
          throw new Error("transient input-read failure");
        }
        return await super.getPlanRunInputs(id);
      }
      override async transitionRun(input: TransitionRunInput) {
        if (loseTerminalCas && input.kind === "apply" && input.run.status === "failed") {
          loseTerminalCas = false;
          const queued = (await super.getApplyRun(input.id))!;
          const claimed = await super.transitionRun({
            id: input.id,
            kind: "apply",
            expectFrom: ["queued"],
            setLeaseToken: "sibling-destroy",
            run: { ...queued, status: "running", heartbeatAt: queued.updatedAt + 1, startedAt: queued.updatedAt + 1 },
          });
          expect(claimed.won).toBe(true);
        }
        if (failTerminalWrite && input.kind === "apply" && input.run.status === "failed") {
          failTerminalWrite = false;
          throw new Error("transient terminal-write failure");
        }
        const fault = input.expectExactRun && input.run.auditEvents.at(-1)?.type === "runner_usage.completed"
          ? failCompletionWrite : undefined;
        if (fault) failCompletionWrite = undefined;
        if (fault === "before") throw new Error("transient completion-write failure");
        const saved = await super.transitionRun(input);
        if (fault === "after") throw new Error("transient completion-write-ack failure");
        return saved;
      }
    }();
    const runner = recordingRunner();
    let destroyCalls = 0;
    runner.destroy = () => {
      destroyCalls++;
      return Promise.reject(
        new OpenTofuRunnerInfrastructureError("runner capacity refused", {
          reason: "capacity_exhausted",
        }),
      );
    };
    await seedRunnableCapsuleModel(store, {
      environment: "preview",
      installConfig: lifecycleInstallConfig([
        {
          id: "retire-runtime",
          phase: "pre_destroy",
          executor: "runner",
          command: ["bun", "run", "release", "--destroy"],
        },
      ]),
    });
    let failRating = false;
    const captures: string[] = [];
    const reservationReleases: string[] = [];
    const billingEnforcement: BillingEnforcement = {
      reservePlanBilling: () => Promise.resolve({ reasons: [] }),
      assertReservationSatisfied: () => Promise.resolve(),
      captureRunBilling: (context) => { captures.push(context.applyRunId); return Promise.resolve(); },
      releaseReservation: (context) => { reservationReleases.push(context.runId); return Promise.resolve(); },
    };
    const controller = controllerWith(store, runner, {
      defaultBillingSettings: { mode: "showback" },
      billingEnforcement,
      showbackRater: {
        ratePlan: () => Promise.resolve({ ratingStatus: "rated", usdMicros: 0 }),
        rateUsage: () => {
          if (failRating) {
            failRating = false;
            return Promise.reject(new Error("transient rating failure"));
          }
          return Promise.resolve({ ratingStatus: "rated", usdMicros: 7_500 });
        },
      },
      enqueueRun: () => Promise.resolve(),
      releaseActivator: {
        activate: () => Promise.resolve({ status: "succeeded" }),
      },
    });
    const dispatch = async (run: { readonly id: string; readonly workspaceId: string }, action: "plan" | "apply") => {
      await controller.dispatchQueuedRun({ action, runId: run.id, workspaceId: run.workspaceId });
    };
    const create = await controller.createCapsulePlan("cap_fixture1");
    await dispatch(create.planRun, "plan");
    const createPlan = (await store.getPlanRun(create.planRun.id))!;
    const createApply = await controller.createApplyRun({
      planRunId: createPlan.id,
      expected: applyExpectedGuardFromPlanRun(createPlan),
    });
    await dispatch(createApply.applyRun, "apply");
    const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
    await dispatch(destroy.planRun, "plan");
    const destroyPlan = (await store.getPlanRun(destroy.planRun.id))!;
    await controller.approveRun(destroyPlan.id);
    const destroyApply = await controller.createApplyRun({
      planRunId: destroyPlan.id,
      expected: applyExpectedGuardFromPlanRun(destroyPlan),
    });
    await dispatch(destroyApply.applyRun, "apply");
    const queued = (await store.getApplyRun(destroyApply.applyRun.id))!;
    expect(queued.status).toBe("queued");
    expect(await controller.hasPendingRunnerUsage({ runId: queued.id, workspaceId: queued.workspaceId })).toBe(false);
    const starts = queued.auditEvents.filter((event) => event.type === "apply.started");
    const releases = queued.auditEvents.filter((event) => event.type === "lifecycle_action.pre_destroy.succeeded");
    expect(starts).toHaveLength(1);
    expect(releases).toHaveLength(1);
    const expectedQuantity = (releases[0]!.at - starts[0]!.at) / 60_000;
    expect(expectedQuantity).toBeGreaterThan(0);
    captures.length = 0;
    reservationReleases.length = 0;
    const notifications: string[] = [];
    controller.setTerminalRunObserver(async (run) => { notifications.push(run.id); });

    const corruptIntent = failure === "invalid-intent-duration" || failure === "invalid-intent-time";
    failRating = failure === "rating" || corruptIntent;
    failUsageWrite = failure === "usage-write" ? "before" : failure === "usage-write-ack" ? "after" : undefined;
    failCompletionWrite = failure === "completion-write" ? "before" : failure === "completion-write-ack" ? "after" : undefined;
    failInputRead = failure === "input-read";
    failTerminalWrite = failure === "terminal-write";
    loseTerminalCas = failure === "lost-cas";
    if (loseTerminalCas) {
      expect(await controller.markRunFailed("apply", queued.id, "retries-exhausted")).toBe(false);
      expect(await controller.markRunFailed("apply", queued.id, "retries-exhausted")).toBe(false);
      const running = (await store.getApplyRun(queued.id))!;
      expect(running.status).toBe("running");
      expect(running.auditEvents.some((event) => event.type === "runner_usage.pending")).toBe(false);
      expect((await store.listUsageEvents(queued.workspaceId)).filter((event) => event.runId === queued.id)).toEqual([]);
      expect(notifications).toEqual([]);
      expect(captures).toEqual([]);
      expect(reservationReleases).toEqual([]);
      return;
    }
    await expect(controller.markRunFailed("apply", queued.id, "retries-exhausted"))
      .rejects.toThrow(`transient ${corruptIntent ? "rating" : failure} failure`);
    const beforeTerminal = failure === "input-read" || failure === "terminal-write";
    const afterFault = (await store.getApplyRun(queued.id))!;
    expect(afterFault.status).toBe(beforeTerminal ? "queued" : "failed");
    expect(await controller.hasPendingRunnerUsage({ runId: queued.id, workspaceId: queued.workspaceId }))
      .toBe(!beforeTerminal && failure !== "completion-write-ack");
    expect(await controller.hasPendingRunnerUsage({ runId: queued.id, workspaceId: "other-workspace" })).toBe(false);
    expect(await controller.hasPendingRunnerUsage({ runId: "missing-run", workspaceId: queued.workspaceId })).toBe(false);
    expect(afterFault.auditEvents.filter((event) => event.type === "runner_usage.pending")).toHaveLength(beforeTerminal ? 0 : 1);
    if (!beforeTerminal) {
      expect(afterFault.auditEvents.find((event) => event.type === "runner_usage.pending")?.data)
        .toEqual({ durationMs: expectedQuantity * 60_000 });
      // Repair must use the frozen measurement even after its preparation
      // sidecar is retired, rather than reinterpret mutable lifecycle inputs.
      await store.deletePlanRunInputs(destroyPlan.id);
    }
    // A fresh controller models a new DLQ delivery, without in-memory repair state.
    const observability = new InMemoryObservabilitySink();
    const retry = controllerWith(store, runner, {
      observability,
      defaultBillingSettings: { mode: "showback" },
      billingEnforcement,
      showbackRater: {
        ratePlan: () => Promise.resolve({ ratingStatus: "rated", usdMicros: 0 }),
        rateUsage: () => Promise.resolve({ ratingStatus: "rated", usdMicros: 9_000 }),
      },
    });
    retry.setTerminalRunObserver(async (run) => { notifications.push(run.id); });
    if (corruptIntent) {
      await store.putApplyRun({
        ...afterFault,
        auditEvents: afterFault.auditEvents.map((event) => event.type !== "runner_usage.pending" ? event : {
          ...event,
          ...(failure === "invalid-intent-time" ? { at: event.at + 1 } : { data: { durationMs: 0 } }),
        }),
      });
      await expect(retry.markRunFailed("apply", queued.id, "retries-exhausted"))
        .rejects.toThrow("runner usage intent does not match the terminal Run");
      await expect(retry.runQueuedApply(queued.id))
        .rejects.toThrow("runner usage intent does not match the terminal Run");
      expect((await store.listUsageEvents(queued.workspaceId)).filter((event) => event.runId === queued.id)).toEqual([]);
      expect((await store.getApplyRun(queued.id))!.auditEvents.some((event) => event.type === "runner_usage.completed")).toBe(false);
      const stuck = await observability.listMetrics({ name: "takosumi_runner_usage_settlement_stuck_count" });
      expect(stuck).toHaveLength(2);
      for (const metric of stuck) {
        expect(metric.kind).toBe("counter");
        expect(metric.value).toBe(1);
        expect(metric.tags).toEqual({ reason: "invalid_pending_intent" });
        expect(metric.workspaceId).toBeUndefined();
        expect(metric.payload).toBeUndefined();
        expect(metric.actor).toBeUndefined();
        expect(JSON.stringify(metric)).not.toContain(queued.id);
        expect(JSON.stringify(metric)).not.toContain(queued.workspaceId);
        expect(JSON.stringify(metric)).not.toContain("durationMs");
      }
      expect(notifications).toEqual([queued.id]);
      expect(captures).toEqual([]);
      expect(reservationReleases).toEqual([]);
      return;
    }
    if (beforeTerminal) {
      expect(await retry.markRunFailed("apply", queued.id, "retries-exhausted")).toBe(true);
    } else if (failure === "rating" || failure === "completion-write") {
      // Scheduled repair dispatches terminal ApplyRuns through this entrypoint.
      expect((await retry.runQueuedApply(queued.id)).applyRun.status).toBe("failed");
    } else {
      expect(await retry.markRunFailed("apply", queued.id, "retries-exhausted")).toBe(false);
    }
    expect(await retry.markRunFailed("apply", queued.id, "retries-exhausted")).toBe(false);
    const usage = (await store.listUsageEvents(queued.workspaceId)).filter(
      (event) => event.runId === queued.id && event.kind === "runner_minute",
    );
    expect(usage).toHaveLength(1);
    expect(usage[0]).toMatchObject({
      idempotencyKey: `${queued.id}:runner_minute`,
      quantity: expectedQuantity,
      ratingStatus: "rated",
      usdMicros: ["usage-write-ack", "completion-write", "completion-write-ack"].includes(failure) ? 7_500 : 9_000,
    });
    const settled = (await store.getApplyRun(queued.id))!;
    expect(await retry.hasPendingRunnerUsage({ runId: queued.id, workspaceId: queued.workspaceId })).toBe(false);
    expect(settled.auditEvents.filter((event) => event.type === "runner_usage.completed")).toHaveLength(1);
    expect(await observability.listMetrics({ name: "takosumi_runner_usage_settlement_stuck_count" })).toEqual([]);
    expect(settled.auditEvents.filter((event) => event.type === "destroy.failed")).toHaveLength(1);
    expect(notifications).toEqual([queued.id]);
    expect(destroyCalls).toBe(1);
    expect(captures).toEqual([]);
    expect(reservationReleases).toEqual([]);
  },
);

test("destroy recovery executes pre-destroy commands from the reviewed recovery snapshot", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    {
      launch_url: { sensitive: false, value: "https://x.example" },
    },
  );
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "delete-worker",
        phase: "pre_destroy",
        executor: "operator",
        command: ["bun", "run", "takosumi:release", "--", "--destroy"],
      },
    ]),
  });
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    releaseActivator: {
      activate: (input) => {
        activations.push(input);
        return Promise.resolve({ status: "succeeded" });
      },
    },
  });

  const create = await controller.createCapsulePlan(seeded.capsule.id);
  const created = await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  expect(created.applyRun.status).toBe("succeeded");
  activations.length = 0;

  const recoverySnapshot = {
    ...seeded.snapshot,
    id: "snap_recovery",
    ref: "repair-commit",
    resolvedCommit: "1234567890abcdef1234567890abcdef12345678",
    archiveRef:
      "workspaces/ws_test001/sources/src_fixture/snapshots/snap_recovery/source.tar.zst",
    archiveDigest:
      "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
    fetchedByRunId: "run_recovery_sync",
    fetchedAt: "2026-06-07T00:00:00.000Z",
  };
  await store.putSource({
    ...seeded.source,
    defaultRef: recoverySnapshot.ref,
    updatedAt: recoverySnapshot.fetchedAt,
  });
  await store.putSourceSnapshot(recoverySnapshot);

  const destroy = await controller.createCapsuleDestroyPlan(
    seeded.capsule.id,
    {},
    { sourceSnapshotId: recoverySnapshot.id },
  );
  expect(destroy.planRun.sourceSnapshotId).toBe(recoverySnapshot.id);
  await controller.approveRun(destroy.planRun.id);
  const { applyRun } = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(applyRun.status).toBe("succeeded");
  expect(activations).toHaveLength(1);
  expect(activations[0]?.sourceSnapshot?.id).toBe(recoverySnapshot.id);
  expect(activations[0]?.sourceSnapshot?.resolvedCommit).toBe(
    recoverySnapshot.resolvedCommit,
  );
});

test("successful pre_destroy evidence survives an ambiguous destroy failure and blocks cancellation", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  let destroyCalls = 0;
  runner.destroy = () => {
    destroyCalls += 1;
    return Promise.reject(
      new OpenTofuRunnerInfrastructureError(
        "runner substrate reset after pre_destroy",
        { reason: "substrate_reset" },
      ),
    );
  };
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "retire-runtime",
        phase: "pre_destroy",
        executor: "operator",
        command: ["bun", "run", "release", "--destroy"],
      },
    ]),
  });
  const queued: Array<{
    readonly action: "plan" | "apply" | "source_sync" | "restore";
    readonly runId: string;
    readonly workspaceId: string;
  }> = [];
  const controller = controllerWith(store, runner, {
    enqueueRun: (dispatch) => {
      queued.push(dispatch);
      return Promise.resolve();
    },
    releaseActivator: {
      activate: () => Promise.resolve({ status: "succeeded" }),
    },
  });

  const createQueued = await controller.createCapsulePlan("cap_fixture1");
  await controller.dispatchQueuedRun(queued.shift()!);
  const createPlan = (await store.getPlanRun(createQueued.planRun.id))!;
  const createApplyQueued = await controller.createApplyRun({
    planRunId: createPlan.id,
    expected: applyExpectedGuardFromPlanRun(createPlan),
  });
  await controller.dispatchQueuedRun(queued.shift()!);
  expect((await store.getApplyRun(createApplyQueued.applyRun.id))?.status).toBe(
    "succeeded",
  );

  const destroyQueued =
    await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.dispatchQueuedRun(queued.shift()!);
  const destroyPlan = (await store.getPlanRun(destroyQueued.planRun.id))!;
  await controller.approveRun(destroyPlan.id);
  const destroyApplyQueued = await controller.createApplyRun({
    planRunId: destroyPlan.id,
    expected: applyExpectedGuardFromPlanRun(destroyPlan),
  });
  await controller.dispatchQueuedRun(queued.shift()!);

  const failed = (await store.getApplyRun(destroyApplyQueued.applyRun.id))!;
  expect(failed.status).toBe("failed");
  expect(failed.startedAt).toBeDefined();
  expect(destroyCalls).toBe(1);
  expect(
    failed.auditEvents.find(
      (event) => event.type === "lifecycle_action.pre_destroy.succeeded",
    )?.data,
  ).toMatchObject({
    phase: "pre_destroy",
    status: "succeeded",
    actionDispatched: true,
  });
  await expect(controller.cancelRun(failed.id)).rejects.toThrow(
    /has already started/,
  );
  expect(await store.getCapsuleRuntimeSafety("cap_fixture1")).toMatchObject({
    phase: "unknown",
    runId: failed.id,
    runType: "destroy_apply",
  });
});

test("pre-destroy lifecycle failure blocks OpenTofu destroy", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    {
      launch_url: { sensitive: false, value: "https://x.example" },
    },
  );
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "delete-worker",
        phase: "pre_destroy",
        executor: "operator",
        command: ["bun", "run", "takosumi:release", "--", "--destroy"],
        workingDirectory: ".",
      },
    ]),
  });
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: () =>
        Promise.resolve({
          status: "failed",
          message: "worker artifact was already absent",
        }),
    },
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });

  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  const { applyRun, capsule } = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(applyRun.diagnostics).toContainEqual(
    expect.objectContaining({ code: "capsule_lifecycle_action_failed" }),
  );
  expect(runner.destroyJobs).toHaveLength(0);
  expect(capsule?.status).toBe("active");
  expect(
    applyRun.auditEvents.find(
      (event) => event.type === "lifecycle_action.pre_destroy.failed",
    )?.data,
  ).toMatchObject({
    phase: "pre_destroy",
    status: "failed",
    commandCount: 1,
    actionDispatched: true,
  });
  expect(
    applyRun.auditEvents.find((event) => event.type === "destroy.failed")?.data,
  ).toMatchObject({
    lifecycleActionPhase: "pre_destroy",
    lifecycleActionStatus: "failed",
    lifecycleActionCommandCount: 1,
  });
  expect(await store.getCapsuleRuntimeSafety("cap_fixture1")).toMatchObject({
    phase: "unknown",
    runId: applyRun.id,
    runType: "destroy_apply",
  });
  const activity = (await store.listActivityEvents("ws_test001")).find(
    (event) => event.action === "release_activation.failed",
  );
  expect(activity?.metadata).toMatchObject({
    commandCount: 1,
    message: "worker artifact was already absent",
  });
});

test("pre-destroy lifecycle skipped result blocks OpenTofu destroy", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    {
      launch_url: { sensitive: false, value: "https://x.example" },
    },
  );
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "delete-worker",
        phase: "pre_destroy",
        executor: "operator",
        command: ["bun", "run", "takosumi:release", "--", "--destroy"],
        workingDirectory: ".",
      },
    ]),
  });
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: () =>
        Promise.resolve({
          status: "skipped",
          kind: "operator.release",
        }),
    },
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });

  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  const { applyRun, capsule } = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(runner.destroyJobs).toHaveLength(0);
  expect(capsule?.status).toBe("active");
  expect(await store.getCapsuleRuntimeSafety("cap_fixture1")).toMatchObject({
    phase: "unknown",
    runId: applyRun.id,
    runType: "destroy_apply",
  });
  const activity = (await store.listActivityEvents("ws_test001")).find(
    (event) =>
      event.action === "release_activation.failed" &&
      event.runId === applyRun.id,
  );
  expect(activity?.metadata).toMatchObject({
    activationKind: "operator.release",
    commandCount: 1,
    message: "release activator skipped declared pre-destroy commands",
  });
});

test("pre-destroy lifecycle pending result blocks OpenTofu destroy", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "delete-worker",
        phase: "pre_destroy",
        executor: "operator",
        command: ["bun", "run", "release", "--destroy"],
      },
    ]),
  });
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: () =>
        Promise.resolve({ status: "pending", message: "queued elsewhere" }),
    },
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  const { applyRun, capsule } = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(applyRun.diagnostics).toContainEqual(
    expect.objectContaining({ code: "capsule_lifecycle_action_failed" }),
  );
  expect(runner.destroyJobs).toHaveLength(0);
  expect(capsule?.status).toBe("active");
  expect(
    (await store.listActivityEvents("ws_test001")).find(
      (event) =>
        event.runId === applyRun.id &&
        event.action === "release_activation.failed",
    )?.metadata,
  ).toMatchObject({ message: "queued elsewhere", commandCount: 1 });
});

test("pre-destroy lifecycle exception blocks OpenTofu destroy", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "delete-worker",
        phase: "pre_destroy",
        executor: "operator",
        command: ["bun", "run", "release", "--destroy"],
      },
    ]),
  });
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: () => Promise.reject(new Error("operator unavailable")),
    },
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  const { applyRun, capsule } = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(runner.destroyJobs).toHaveLength(0);
  expect(capsule?.status).toBe("active");
  expect(
    (await store.listActivityEvents("ws_test001")).find(
      (event) =>
        event.runId === applyRun.id &&
        event.action === "release_activation.failed",
    )?.metadata,
  ).toMatchObject({ message: "operator unavailable", commandCount: 1 });
});

test("pre-destroy release commands fail destroy when no release activator is configured", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    {
      launch_url: { sensitive: false, value: "https://x.example" },
    },
  );
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "delete-worker",
        phase: "pre_destroy",
        executor: "runner",
        command: ["bun", "run", "takosumi:release", "--destroy"],
      },
    ]),
  });
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroy.planRun.id);
  const { applyRun, capsule } = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(runner.destroyJobs).toHaveLength(0);
  expect(capsule?.status).toBe("active");
  expect(await store.getCapsuleRuntimeSafety("cap_fixture1")).toMatchObject({
    phase: "safe",
    runType: "apply",
  });
  const activity = (await store.listActivityEvents("ws_test001")).find(
    (event) => event.action === "release_activation.failed",
  );
  expect(activity?.metadata).toMatchObject({
    activationKind: "takosumi.install-config-actions@v1",
    commandCount: 1,
    message:
      "pre-destroy lifecycle actions declared but no release activator is configured",
  });
});

test("post-apply lifecycle actions fail closed when no activator is configured", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    {
      launch_url: { sensitive: false, value: "https://x.example" },
    },
  );
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "runner",
        command: ["bun", "run", "release"],
      },
    ]),
  });
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun, capsule } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(capsule?.status).toBe("error");
  expect(await store.getStateVersion(applyRun.stateVersionId!)).toBeDefined();
  expect(await store.getOutput(applyRun.outputId!)).toBeDefined();
  const activity = (await store.listActivityEvents("ws_test001")).find(
    (event) => event.action === "release_activation.failed",
  );
  expect(activity).toBeDefined();
  expect(activity?.metadata).toMatchObject({
    activationKind: "takosumi.install-config-actions@v1",
    commandCount: 1,
    message:
      "post-apply lifecycle actions declared but no release activator is configured",
  });
});

test("post-apply lifecycle exception retains state but fails readiness", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "release"],
      },
    ]),
  });
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: () =>
        Promise.reject(new Error("activation healthcheck failed")),
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun, capsule } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(capsule?.status).toBe("error");
  const activity = (await store.listActivityEvents("ws_test001")).find(
    (event) => event.action === "release_activation.failed",
  );
  expect(activity).toBeDefined();
  const stateVersion = await store.getStateVersion(activity!.targetId);
  expect(stateVersion?.id).toBe(applyRun.stateVersionId);
  expect(activity?.metadata).toMatchObject({
    capsuleId: "cap_fixture1",
    applyRunId: applyRun.id,
    outputCount: 3,
    message: "activation healthcheck failed",
  });
});

test("post-apply substrate reset retains state and consumes the failed apply without replay", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "release"],
      },
    ]),
  });
  const queued: Array<{
    readonly action: "plan" | "apply" | "source_sync" | "restore";
    readonly runId: string;
    readonly workspaceId: string;
  }> = [];
  let activationAttempts = 0;
  const controller = controllerWith(store, runner, {
    enqueueRun: (dispatch) => {
      queued.push(dispatch);
      return Promise.resolve();
    },
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: () => {
        activationAttempts += 1;
        if (activationAttempts === 1) {
          return Promise.reject(
            new OpenTofuRunnerInfrastructureError(
              "Durable Object reset because its code was updated.",
              { reason: "substrate_reset" },
            ),
          );
        }
        return Promise.resolve({ status: "succeeded" as const });
      },
    },
  });

  const created = await controller.createCapsulePlan("cap_fixture1");
  await controller.dispatchQueuedRun(queued.shift()!);
  const planRun = (await store.getPlanRun(created.planRun.id))!;
  const createdApply = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  await controller.dispatchQueuedRun(queued.shift()!);
  const failed = (await store.getApplyRun(createdApply.applyRun.id))!;
  expect(failed.status).toBe("failed");
  expect(failed.stateVersionId).toBeDefined();
  expect(failed.outputId).toBeDefined();
  expect(await store.getStateVersion(failed.stateVersionId!)).toBeDefined();
  expect(await store.getOutput(failed.outputId!)).toBeDefined();
  expect((await store.getCapsule("cap_fixture1"))?.status).toBe("error");
  expect((await store.getPlanRun(planRun.id))?.appliedApplyRunId).toBe(
    failed.id,
  );
  expect(
    failed.auditEvents.some((event) => event.type === "apply.retry_scheduled"),
  ).toBe(false);
  expect(runner.applyJobs).toHaveLength(1);
  expect(activationAttempts).toBe(1);
  expect(queued).toHaveLength(0);
  expect(
    (await store.listActivityEvents("ws_test001")).some(
      (event) =>
        event.action === "release_activation.failed" &&
        event.runId === createdApply.applyRun.id,
    ),
  ).toBe(true);

  const replay = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  expect(replay.applyRun.id).toBe(failed.id);
  expect(replay.applyRun.status).toBe("failed");
  expect(runner.applyJobs).toHaveLength(1);
  expect(activationAttempts).toBe(1);
});

test("post-apply lifecycle skipped result retains state but fails readiness", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    {
      launch_url: { sensitive: false, value: "https://x.example" },
    },
  );
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "release"],
      },
    ]),
  });
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: () =>
        Promise.resolve({
          status: "skipped",
          kind: "operator.release",
        }),
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun, capsule } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(capsule?.status).toBe("error");
  expect(await store.getStateVersion(applyRun.stateVersionId!)).toBeDefined();
  expect(await store.getOutput(applyRun.outputId!)).toBeDefined();
  const activity = (await store.listActivityEvents("ws_test001")).find(
    (event) => event.action === "release_activation.failed",
  );
  expect(activity?.metadata).toMatchObject({
    activationKind: "operator.release",
    commandCount: 1,
    message: "release activator skipped declared post-apply commands",
  });
});

test("post-apply lifecycle failed result retains state but fails readiness", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "release"],
      },
    ]),
  });
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: () =>
        Promise.resolve({ status: "failed", message: "healthcheck failed" }),
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun, capsule } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(capsule?.status).toBe("error");
  expect(await store.getStateVersion(applyRun.stateVersionId!)).toBeDefined();
  expect(await store.getOutput(applyRun.outputId!)).toBeDefined();
  expect(
    applyRun.auditEvents.find(
      (event) => event.type === "lifecycle_action.post_apply.failed",
    )?.data,
  ).toMatchObject({
    status: "failed",
    actionDispatched: true,
  });
});

test("a fresh reviewed plan/apply recovers a Capsule after post-apply lifecycle failure", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "release"],
      },
    ]),
  });
  let attempts = 0;
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    releaseActivator: {
      activate: (input) => {
        activations.push(input);
        attempts += 1;
        return Promise.resolve(
          attempts === 1
            ? { status: "failed" as const, message: "not healthy" }
            : { status: "succeeded" as const },
        );
      },
    },
  });

  const { planRun: firstPlan } =
    await controller.createCapsulePlan("cap_fixture1");
  const first = await controller.createApplyRun({
    planRunId: firstPlan.id,
    expected: applyExpectedGuardFromPlanRun(firstPlan),
  });
  expect(first.applyRun.status).toBe("failed");
  expect(first.capsule?.status).toBe("error");
  expect(first.capsule?.currentStateGeneration).toBe(1);

  const failedCapsule = await store.getCapsule("cap_fixture1");
  if (
    !failedCapsule ||
    !first.applyRun.stateVersionId ||
    !first.applyRun.outputId
  ) {
    throw new Error("post-apply recovery fixture did not commit state/output");
  }
  const management = await store.getWorkspaceManagement(failedCapsule.workspaceId);
  if (management?.managementState !== "active") {
    throw new Error("post-apply recovery preparation requires active management");
  }
  const previousConfig = await store.getInstallConfig(
    failedCapsule.installConfigId,
  );
  const stateVersion = await store.getStateVersion(
    first.applyRun.stateVersionId,
  );
  const output = await store.getOutput(first.applyRun.outputId);
  if (!previousConfig || !stateVersion || !output) {
    throw new Error("post-apply recovery authority rows are missing");
  }
  const recoveryProof = await deriveCommittedPostApplyRecoveryProof(
    failedCapsule,
    { failedApplyRun: first.applyRun, stateVersion, output },
  );
  if (!recoveryProof) {
    throw new Error("post-apply recovery fixture did not produce exact proof");
  }

  const targetLifecycle = lifecycleInstallConfig([
    {
      id: "publish-v0126",
      phase: "post_apply",
      executor: "operator",
      command: ["bun", "run", "release:v0126"],
    },
  ]);
  const targetConfig: InstallConfig = {
    ...previousConfig,
    ...targetLifecycle,
    id: "cfg_post_apply_recovery_target",
    name: "post-apply-recovery-target",
    internal: {
      reason: "per_install_overrides",
      sourceSnapshotId: "snap_fixture",
      reAdoption: {
        capsuleId: failedCapsule.id,
        actorSubject: "subject_post_apply_recovery",
        reason: "Re-adopt reviewed v0.12.6 lifecycle authority",
        idempotencyKeyHash: `sha256:${"a".repeat(64)}`,
        requestDigest: `sha256:${"b".repeat(64)}`,
        previousInstallConfigId: previousConfig.id,
        previousInstallConfigDigest: await stableJsonDigest(previousConfig),
        previousCapsuleStatus: failedCapsule.status,
        previousStateGeneration: failedCapsule.currentStateGeneration,
        previousStateVersionId: failedCapsule.currentStateVersionId,
        previousExecutionAuthorityEpoch: 1,
        authorityGuard: `sha256:${"c".repeat(64)}`,
        committedPostApplyRecovery: recoveryProof,
        derivedTargetDigest: `sha256:${"d".repeat(64)}`,
        baseInstallConfigId: previousConfig.id,
        sourceSnapshotId: "snap_fixture",
      },
    },
    createdAt: "2026-08-26T00:00:00.000Z",
    updatedAt: "2026-08-26T00:00:00.000Z",
  };
  expect(await store.createInstallConfigIfAbsent(targetConfig, {
    ...management,
    managementState: "active",
  })).toBe(true);

  const rebound = await store.rebindCapsuleInstallConfig({
    capsuleId: failedCapsule.id,
    targetInstallConfigId: targetConfig.id,
    expected: {
      installConfigId: previousConfig.id,
      installConfigDigest: await stableJsonDigest(previousConfig),
      targetInstallConfigDigest: await stableJsonDigest(targetConfig),
      currentStateGeneration: failedCapsule.currentStateGeneration,
      currentStateVersionId: failedCapsule.currentStateVersionId,
      status: failedCapsule.status,
      executionAuthorityEpoch: 1,
      committedPostApplyRecovery: recoveryProof,
    },
    updatedAt: "2026-08-26T00:00:01.000Z",
  });
  expect(rebound).toMatchObject({
    status: "updated",
    capsule: {
      installConfigId: targetConfig.id,
      status: "error",
      currentStateVersionId: stateVersion.id,
      currentOutputId: output.id,
      currentStateGeneration: stateVersion.generation,
    },
  });
  expect(
    await store.getCapsuleExecutionAuthorityEpoch(failedCapsule.id),
  ).toBe(2);
  expect(await store.getCapsuleRuntimeSafety(failedCapsule.id)).toEqual({
    phase: "unknown",
    runId: first.applyRun.id,
    runType: "apply",
  });

  const replay = await controller.createApplyRun({
    planRunId: firstPlan.id,
    expected: applyExpectedGuardFromPlanRun(firstPlan),
  });
  expect(replay.applyRun.id).toBe(first.applyRun.id);
  expect(replay.applyRun.status).toBe("failed");
  expect(runner.applyJobs).toHaveLength(1);

  // A stale Plan that survived outside the rebind transaction cannot cross the
  // incremented execution-authority epoch, even though its saved artifact is
  // otherwise internally consistent.
  const stalePlan: PlanRun = {
    ...firstPlan,
    id: "plan_pre_re_adoption_stale",
    operation: "update",
    capsuleCurrentStateVersionId: stateVersion.id,
    capsuleExecutionAuthorityEpoch: 1,
    baseStateGeneration: stateVersion.generation,
    auditEvents: firstPlan.auditEvents.map((event, index) => ({
      ...event,
      id: `audit_pre_re_adoption_stale_${index}`,
    })),
  };
  await store.putPlanRun(stalePlan);
  await expect(
    controller.createApplyRun({
      planRunId: stalePlan.id,
      expected: applyExpectedGuardFromPlanRun(stalePlan),
    }),
  ).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "capsule_execution_authority_changed" },
  });
  expect(runner.applyJobs).toHaveLength(1);

  const { planRun: recoveryPlan } =
    await controller.createCapsulePlan("cap_fixture1");
  expect(recoveryPlan.baseStateGeneration).toBe(1);
  expect(recoveryPlan.capsuleExecutionAuthorityEpoch).toBe(2);
  expect((await store.getPlanRunInputs(recoveryPlan.id))?.lifecycleActions).toEqual(
    targetConfig.lifecycleActions,
  );
  const recovered = await controller.createApplyRun({
    planRunId: recoveryPlan.id,
    expected: applyExpectedGuardFromPlanRun(recoveryPlan),
  });

  expect(recovered.applyRun.status).toBe("succeeded");
  expect(recovered.capsule?.status).toBe("active");
  expect(recovered.capsule?.currentStateGeneration).toBe(2);
  expect(recovered.applyRun.id).not.toBe(first.applyRun.id);
  expect(runner.applyJobs).toHaveLength(2);
  expect(attempts).toBe(2);
  expect(
    activations.map((activation) =>
      activation.commands.map((command) => command.id)
    ),
  ).toEqual([["publish"], ["publish-v0126"]]);
  expect(await store.getCapsuleRuntimeSafety(failedCapsule.id)).toEqual({
    phase: "safe",
    runId: recovered.applyRun.id,
    runType: "apply",
  });
});

test("post-apply lifecycle failure captures provider usage and billing", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "release"],
      },
    ]),
  });
  const captures: Parameters<BillingEnforcement["captureRunBilling"]>[0][] = [];
  const releases: Parameters<BillingEnforcement["releaseReservation"]>[0][] =
    [];
  const billingEnforcement: BillingEnforcement = {
    reservePlanBilling: () => Promise.resolve({ reasons: [] }),
    assertReservationSatisfied: () => Promise.resolve(),
    captureRunBilling: (context) => {
      captures.push(context);
      return Promise.resolve();
    },
    releaseReservation: (context) => {
      releases.push(context);
      return Promise.resolve();
    },
  };
  const controller = controllerWith(store, runner, {
    defaultBillingSettings: { mode: "showback" },
    billingEnforcement,
    releaseActivator: {
      activate: () => Promise.resolve({ status: "failed" }),
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("failed");
  expect(await store.listUsageEvents("ws_test001")).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        runId: applyRun.id,
        kind: "opentofu.apply",
        source: "runner",
      }),
      expect.objectContaining({
        runId: applyRun.id,
        kind: "runner_minute",
        source: "runner",
      }),
    ]),
  );
  expect(captures).toEqual([
    expect.objectContaining({
      runId: planRun.id,
      applyRunId: applyRun.id,
      capsuleId: "cap_fixture1",
    }),
  ]);
  expect(releases).toEqual([]);
});

test("post-commit billing capture stays pending and retries idempotently without releasing", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const captures: Parameters<BillingEnforcement["captureRunBilling"]>[0][] = [];
  const releases: Parameters<BillingEnforcement["releaseReservation"]>[0][] =
    [];
  let captureAttempts = 0;
  const billingEnforcement: BillingEnforcement = {
    reservePlanBilling: () => Promise.resolve({ reasons: [] }),
    assertReservationSatisfied: () => Promise.resolve(),
    captureRunBilling: (context) => {
      captures.push(context);
      captureAttempts += 1;
      return captureAttempts === 1
        ? Promise.reject(new Error("transient billing host outage"))
        : Promise.resolve();
    },
    releaseReservation: (context) => {
      releases.push(context);
      return Promise.resolve();
    },
  };
  const controller = controllerWith(store, runner, {
    defaultBillingSettings: { mode: "showback" },
    billingEnforcement,
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const first = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(first.applyRun.status).toBe("succeeded");
  expect(
    first.applyRun.auditEvents.some(
      (event) => event.type === "billing.capture.pending",
    ),
  ).toBe(true);
  expect(
    first.applyRun.auditEvents.some(
      (event) => event.type === "billing.capture.completed",
    ),
  ).toBe(false);
  expect(releases).toEqual([]);

  const repaired = await controller.runQueuedApply(first.applyRun.id);
  expect(repaired.applyRun.status).toBe("succeeded");
  expect(
    repaired.applyRun.auditEvents.some(
      (event) => event.type === "billing.capture.completed",
    ),
  ).toBe(true);
  expect(captures).toHaveLength(2);
  expect(captures[0]).toMatchObject({
    runId: planRun.id,
    applyRunId: first.applyRun.id,
  });
  expect(captures[1]).toMatchObject({
    runId: planRun.id,
    applyRunId: first.applyRun.id,
  });
  expect(releases).toEqual([]);
  expect(
    (await store.listUsageEvents("ws_test001")).filter(
      (event) =>
        event.runId === first.applyRun.id && event.kind === "opentofu.apply",
    ),
  ).toHaveLength(1);
});

test("release activator skipped result without commands remains a no-op", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner(
    {},
    {
      launch_url: { sensitive: false, value: "https://x.example" },
    },
  );
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
    releaseActivator: {
      activate: () =>
        Promise.resolve({
          status: "skipped",
          kind: "operator.release",
        }),
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("succeeded");
  expect(
    (await store.listActivityEvents("ws_test001")).some((event) =>
      event.action.startsWith("release_activation."),
    ),
  ).toBe(false);
});

test("Workspace-owned ProviderConnection apply is not capped by host-managed policy", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
  });
  // A Workspace-owned ProviderConnection is bound explicitly; unrelated host
  // capacity policy must not reinterpret it as an operator-owned credential.
  await putConnectionWithProviderEnv(store, {
    id: "conn_self_cf",
    scope: "workspace",
    workspaceId: seeded.capsule.workspaceId,
    provider: "registry.opentofu.org/cloudflare/cloudflare",
    kind: "cloudflare_api_token",
    displayName: "Self-host Cloudflare",
    status: "verified",
    scopeJson: {},
    secretRef: "sec_self_cf",
    createdAt: "2026-06-07T00:00:00.000Z",
  } as never);
  await transitionProviderBindingSetForFixture(store, {
    id: "profile_self",
    workspaceId: seeded.capsule.workspaceId,
    capsuleId: seeded.capsule.id,
    environment: seeded.capsule.environment,
    bindings: [
      {
        provider: "registry.opentofu.org/cloudflare/cloudflare",
        moduleLocalName: "cloudflare",
        rootAlias: "main",
        connectionId: "conn_self_cf",
      },
    ],
    createdAt: "2026-06-07T00:00:00.000Z",
    updatedAt: "2026-06-07T00:00:00.000Z",
  });
  const controller = new OpenTofuController({
    store,
    artifactReferenceAllocator: new ObjectKeyArtifactReferenceAllocator(),
    runner,
    vault: fakeProviderVault() as never,
    executionEvidenceAuthority: FIXTURE_EXECUTION_EVIDENCE_AUTHORITY,
    now: sequenceNow(1),
    newId: deterministicIds(),
  });

  // A sibling Capsule can carry an unrelated generation count; OSS
  // Workspace Provider Connections are not governed by host-managed caps.
  const inst = await store.getCapsule("cap_fixture1");
  await store.putCapsule({
    ...inst!,
    id: "inst_sibling",
    slug: "sibling",
    name: "sibling",
    currentStateGeneration: 10,
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(planRun.status).toBe("succeeded");

  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  expect(applyRun.status).toBe("succeeded");
});

test("showback records usage while the plan USD amount remains estimate-only", async () => {
  const { store, controller } = await seededController(
    {},
    { defaultBillingSettings: { mode: "showback" } },
  );

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(planRun.status).toBe("succeeded");
  expect(await controller.getRunCost(planRun.id)).toMatchObject({
    billingMode: "showback",
    estimatedUsdMicros: 0,
    blocked: false,
    reasons: [],
  });

  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  expect(applyRun.status).toBe("succeeded");

  const usageEvents = await store.listUsageEvents("ws_test001");
  expect(usageEvents).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        workspaceId: "ws_test001",
        capsuleId: "cap_fixture1",
        runId: applyRun.id,
        kind: "opentofu.apply",
        usdMicros: 0,
        ratingStatus: "unrated",
        source: "runner",
      }),
    ]),
  );
  const runnerUsageEvents = usageEvents.filter(
    (event) => event.kind === "runner_minute",
  );
  expect(runnerUsageEvents).toEqual([
    expect.objectContaining({
      workspaceId: "ws_test001",
      runId: planRun.id,
      source: "runner",
    }),
    expect.objectContaining({
      workspaceId: "ws_test001",
      runId: applyRun.id,
      source: "runner",
    }),
  ]);
  for (const event of runnerUsageEvents) {
    expect(event.usdMicros).toBe(0);
    expect(event.ratingStatus).toBe("unrated");
    expect(event).not.toHaveProperty("credits");
  }
  expect(await controller.getCapsuleUsageSummary("cap_fixture1")).toEqual({
    capsuleId: "cap_fixture1",
    usdMicros: 0,
    eventCount: 3,
    ratedEventCount: 0,
    unratedEventCount: 3,
  });
});

async function showbackEstimatedUsdMicrosFor(
  planResourceChanges: readonly PlanResourceChange[],
  showbackRater?: ShowbackRater,
): Promise<number> {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    planResourceChanges: [...planResourceChanges],
  });
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, runner, {
    defaultBillingSettings: { mode: "showback" },
    ...(showbackRater ? { showbackRater } : {}),
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(planRun.status).toBe("succeeded");
  return (await controller.getRunCost(planRun.id)).estimatedUsdMicros;
}

test("OSS plan showback stays zero and unrated without a host rater", async () => {
  expect(
    await showbackEstimatedUsdMicrosFor([
      { address: "a.one", type: "a", actions: ["create"] },
      { address: "a.two", type: "a", actions: ["create"] },
      { address: "a.three", type: "a", actions: ["create"] },
    ]),
  ).toBe(0);
});

test("an injected host rater is the only plan price authority", async () => {
  const rater: ShowbackRater = {
    async ratePlan(ctx) {
      return {
        ratingStatus: "rated",
        usdMicros: ctx.planResourceChanges.length * 125_000,
      };
    },
    async rateUsage() {
      return { ratingStatus: "rated", usdMicros: 7_500 };
    },
  };
  expect(
    await showbackEstimatedUsdMicrosFor(
      [
        { address: "a.create", type: "a", actions: ["create"] },
        { address: "a.update", type: "a", actions: ["update"] },
        { address: "a.delete", type: "a", actions: ["delete"] },
        { address: "a.replace", type: "a", actions: ["delete", "create"] },
        { address: "a.noop", type: "a", actions: ["no-op"] },
      ],
      rater,
    ),
  ).toBe(625_000);
});

test("host-rated plan and runner measurements persist explicit rated evidence", async () => {
  const rater: ShowbackRater = {
    async ratePlan() {
      return { ratingStatus: "rated", usdMicros: 125_000 };
    },
    async rateUsage() {
      return { ratingStatus: "rated", usdMicros: 7_500 };
    },
  };
  const { store, controller } = await seededController(
    {},
    {
      defaultBillingSettings: { mode: "showback" },
      showbackRater: rater,
    },
  );
  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  const usage = await store.listUsageEvents("ws_test001");

  expect(usage).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        runId: applyRun.id,
        kind: "opentofu.apply",
        usdMicros: 125_000,
        ratingStatus: "rated",
      }),
      expect.objectContaining({
        runId: planRun.id,
        kind: "runner_minute",
        usdMicros: 7_500,
        ratingStatus: "rated",
      }),
      expect.objectContaining({
        runId: applyRun.id,
        kind: "runner_minute",
        usdMicros: 7_500,
        ratingStatus: "rated",
      }),
    ]),
  );
  expect(await controller.getCapsuleUsageSummary("cap_fixture1")).toEqual({
    capsuleId: "cap_fixture1",
    usdMicros: 140_000,
    eventCount: 3,
    ratedEventCount: 3,
    unratedEventCount: 0,
  });
});

test("resource meter usage is Workspace-scoped, idempotent, and provider-neutral", async () => {
  const { store, controller } = await seededController();

  const first = await controller.recordMeteredUsage("ws_test001", {
    capsuleId: "cap_fixture1",
    kind: "storage.gb_hour",
    quantity: 12.5,
    usdMicros: 300_000,
    ratingStatus: "rated",
    source: "operator.storage-meter.v2",
    idempotencyKey: "meter:cap_fixture1:storage:2026-06-07T00",
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  const second = await controller.recordMeteredUsage("ws_test001", {
    capsuleId: "cap_fixture1",
    kind: "storage.gb_hour",
    quantity: 99,
    usdMicros: 99_000_000,
    ratingStatus: "rated",
    source: "operator.storage-meter.v2",
    idempotencyKey: "meter:cap_fixture1:storage:2026-06-07T00",
    createdAt: "2026-06-07T00:30:00.000Z",
  });

  expect(second.usageEvent).toEqual(first.usageEvent);
  expect(await store.listUsageEvents("ws_test001")).toEqual([
    expect.objectContaining({
      workspaceId: "ws_test001",
      capsuleId: "cap_fixture1",
      kind: "storage.gb_hour",
      quantity: 12.5,
      usdMicros: 300_000,
      ratingStatus: "rated",
      source: "operator.storage-meter.v2",
    }),
  ]);
  await expect(
    controller.recordMeteredUsage("ws_test001", {
      kind: "runner_minute",
      quantity: 1,
      usdMicros: 1_000,
      ratingStatus: "rated",
      source: "runner" as never,
      idempotencyKey: "operator:bad-runner-source",
    }),
  ).rejects.toThrow("usage source must be a valid non-runner producer token");
  await expect(
    controller.recordMeteredUsage("ws_test001", {
      kind: "compute.operation",
      quantity: 1,
      usdMicros: 1_000,
      ratingStatus: "rated",
      meterId: "portable:service:deploy",
      resourceFamily: "portable.service",
      source: "resource_meter",
      idempotencyKey: "operator:bad-metadata-key",
      resourceMetadata: {
        workers_for_platforms_backend: "true",
      },
    }),
  ).rejects.toThrow(
    "usage resourceMetadata keys must be non-empty public names",
  );
  await expect(
    controller.recordMeteredUsage("ws_test001", {
      kind: "custom.measurement",
      quantity: 1,
      usdMicros: 1,
      ratingStatus: "unrated",
      source: "operator.custom-meter",
      idempotencyKey: "operator:unrated-nonzero",
    }),
  ).rejects.toThrow("unrated usage must have zero usdMicros");
});

test("capsule plan returns a typed source_sync_required 409 when no snapshot exists", async () => {
  const { runner, controller } = await seededController({
    withoutSnapshot: true,
  });

  await expect(
    controller.createCapsulePlan("cap_fixture1"),
  ).rejects.toMatchObject({
    code: "failed_precondition",
    details: { reason: "source_sync_required" },
  });
  await expect(controller.createCapsulePlan("cap_fixture1")).rejects.toThrow(
    /source_sync_required/,
  );
  expect(runner.planJobs).toHaveLength(0);
});

test("capsule destroy-plan completes and the unified Run is waiting_approval", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    plannedOutputs: {
      launch_url: { sensitive: false, value: null },
    },
  });
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      outputAllowlist: {
        launch_url: {
          from: "launch_url",
          type: "url",
          required: true,
        },
      },
    },
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const { planRun } = await controller.createCapsuleDestroyPlan("cap_fixture1");
  expect(planRun.operation).toEqual("destroy");
  // A destroy plan ALWAYS lands the PERSISTED `waiting_approval` status (spec
  // §19 two-stage destroy), independent of the environment's approval gate.
  expect(planRun.status).toEqual("waiting_approval");

  const run = await controller.getRun(planRun.id);
  expect(run.type).toEqual("destroy_plan");
  expect(run.status).toEqual("waiting_approval");

  // The destroy plan dispatch still carries the capsule state scope + archive.
  expect(runner.planJobs).toHaveLength(1);
  expect(runner.planJobs[0]!.stateScope?.generation).toEqual(0);
  expect(runner.planJobs[0]!.sourceArchive?.ref).toEqual(ARCHIVE_KEY);
});

test("capsule destroy-plan stays available when host plan rating is unavailable", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({
    planResourceChanges: [
      {
        address: "module.child.example_resource.retired",
        type: "example_resource",
        actions: ["delete"],
      },
    ],
  });
  await seedRunnableCapsuleModel(store, { environment: "production" });
  const unexpectedCommercialCall = async (): Promise<never> => {
    throw new Error("destroy must not use commercial reservation");
  };
  const controller = controllerWith(store, runner, {
    defaultBillingSettings: { mode: "showback" },
    showbackRater: {
      async ratePlan() {
        throw new Error("host price catalog unavailable");
      },
      async rateUsage() {
        return { ratingStatus: "unrated", usdMicros: 0 };
      },
    },
    quotaPolicy: {
      evaluatePlanQuota: unexpectedCommercialCall,
    },
    billingEnforcement: {
      reservePlanBilling: unexpectedCommercialCall,
      assertReservationSatisfied: unexpectedCommercialCall,
      captureRunBilling: unexpectedCommercialCall,
      releaseReservation: unexpectedCommercialCall,
    },
  });

  const { planRun } = await controller.createCapsuleDestroyPlan("cap_fixture1");

  expect(planRun.status).toBe("waiting_approval");
  expect(await controller.getRunCost(planRun.id)).toMatchObject({
    billingMode: "showback",
    estimatedUsdMicros: 0,
    blocked: false,
    reasons: [],
  });
  await controller.approveRun(planRun.id, { approvedBy: "operator" });
  const { applyRun, capsule } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  expect(applyRun.status).toBe("succeeded");
  expect(capsule?.status).toBe("destroyed");
});

test("capsule apply emits generation base+1, records StateVersion + Output, and advances the Capsule", async () => {
  const { store, runner, controller } = await seededController();

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  expect(applyRun.status).toEqual("succeeded");

  // Apply persists state at base+1 (= 1).
  expect(runner.applyJobs).toHaveLength(1);
  const applyJob = runner.applyJobs[0]!;
  expect(applyJob.stateScope).toMatchObject({
    workspaceId: "ws_test001",
    environment: "preview",
    generation: 1,
    subject: { kind: "capsule", id: "cap_fixture1" },
  });
  expect(applyJob.sourceArchive).toEqual({
    ref: ARCHIVE_KEY,
    digest: FIXTURE_ARCHIVE_DIGEST,
  });

  // The StateVersion is recorded at generation 1 with the runner's digest and
  // the spec §20 R2_STATE object key (capsule-keyed).
  const latest = await store.getLatestStateVersion("cap_fixture1", "preview");
  expect(latest?.generation).toEqual(1);
  expect(latest?.digest).toEqual(STATE_DIGEST);
  expect(latest?.capsuleId).toEqual("cap_fixture1");
  expect(latest?.environment).toEqual("preview");
  expect(latest?.id).toEqual(applyRun.stateVersionId);
  expect(latest?.stateRef).toMatch(/\/00000001\.tfstate\.enc$/);

  const output = await store.getOutput(applyRun.outputId!);
  expect(output?.capsuleId).toEqual("cap_fixture1");
  expect(output?.stateGeneration).toEqual(1);
  expect(output?.publicOutputs).toMatchObject({
    launch_url: "https://x.example",
  });
  expect(await store.getPlanRunInputs(planRun.id)).toBeUndefined();

  const capsule = await store.getCapsule("cap_fixture1");
  expect(capsule?.status).toEqual("active");
  expect(capsule?.currentStateGeneration).toEqual(1);
  expect(capsule?.currentStateVersionId).toEqual(applyRun.stateVersionId);
  expect(capsule?.currentOutputId).toEqual(applyRun.outputId);
});

test("a reviewed Destroy after state-only recovery skips only the paired pre_destroy cleanup", async () => {
  const scenario = await recoveredFailedInitialCreateScenario([
    {
      id: "takos-product-activate-v1",
      phase: "post_apply",
      executor: "operator",
      command: ["bun", "run", "activate"],
    },
    {
      id: "takos-product-pre-destroy-v1",
      phase: "pre_destroy",
      cleanupFor: "takos-product-activate-v1",
      executor: "operator",
      command: ["bun", "run", "cleanup"],
    },
  ]);
  const recoveredState = await scenario.store.getStateVersion(
    scenario.recoveredStateVersionId,
  );
  const failedApply = (await scenario.store.getApplyRun(scenario.failedApplyId))!;
  expect(recoveredState).toMatchObject({
    generation: 1,
    createdByRunId: scenario.recoveryRunId,
  });
  expect(failedApply).toMatchObject({
    status: "failed",
  });
  expect(failedApply.stateVersionId).toBeUndefined();
  expect(failedApply.outputId).toBeUndefined();
  expect(failedApply.auditEvents).toContainEqual(
    expect.objectContaining({
      type: "apply.failed",
      data: expect.objectContaining({
        providerDispatched: true,
        providerApplySucceeded: false,
        statePersistence: "unavailable",
      }),
    }),
  );

  const destroy = await scenario.controller.createCapsuleDestroyPlan(
    "cap_fixture1",
  );
  await scenario.controller.approveRun(destroy.planRun.id);
  const response = await scenario.controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(response.applyRun.status).toBe("succeeded");
  expect(scenario.runner.destroyJobs).toHaveLength(1);
  expect(response.applyRun.auditEvents).toContainEqual(
    expect.objectContaining({
      type: "lifecycle_action.pre_destroy.not_applicable",
      data: expect.objectContaining({
        pairedActionId: "takos-product-activate-v1",
        stateVersionId: scenario.recoveredStateVersionId,
        creatorRunId: scenario.recoveryRunId,
        failedApplyRunId: scenario.failedApplyId,
        reason: "recovered_failed_create_before_post_apply",
        actionDispatched: false,
      }),
    }),
  );
  expect(
    response.applyRun.auditEvents.some(
      (event) =>
        event.type.startsWith("lifecycle_action.") &&
        event.data?.actionDispatched === true,
    ),
  ).toBe(false);
});

test("recovered state destroy fails closed when recovery lineage is missing or cross-scope", async () => {
  for (const projectRecoveryRun of [
    () => undefined,
    (run: Run | undefined) =>
      run ? { ...run, workspaceId: "ws_other" } : undefined,
  ]) {
    const scenario = await recoveredFailedInitialCreateScenario([]);
    scenario.store.recoveryRunProjection = projectRecoveryRun;

    await expect(
      scenario.controller.createCapsuleDestroyPlan("cap_fixture1"),
    ).rejects.toMatchObject({
      code: "failed_precondition",
      details: { reason: "destroy_provenance_missing" },
    });
    expect(scenario.runner.destroyJobs).toHaveLength(0);
  }
});

test("recovered state cleanup remains blocked by dispatched lifecycle or uncertain provider evidence", async () => {
  const pairedActions = [
    {
      id: "takos-product-activate-v1",
      phase: "post_apply" as const,
      executor: "operator" as const,
      command: ["bun", "run", "activate"],
    },
    {
      id: "takos-product-pre-destroy-v1",
      phase: "pre_destroy" as const,
      cleanupFor: "takos-product-activate-v1",
      executor: "operator" as const,
      command: ["bun", "run", "cleanup"],
    },
  ];
  const scenarios = [
    await recoveredFailedInitialCreateScenario(pairedActions, {
      postApplyDispatched: true,
    }),
    await recoveredFailedInitialCreateScenario(pairedActions, {
      providerApplySucceeded: true,
    }),
  ];

  for (const scenario of scenarios) {
    const destroy = await scenario.controller.createCapsuleDestroyPlan(
      "cap_fixture1",
    );
    await scenario.controller.approveRun(destroy.planRun.id);
    const response = await scenario.controller.createApplyRun({
      planRunId: destroy.planRun.id,
      expected: applyExpectedGuardFromPlanRun(destroy.planRun),
    });

    expect(response.applyRun.status).toBe("failed");
    expect(response.applyRun.diagnostics).toContainEqual(
      expect.objectContaining({ code: "capsule_lifecycle_action_failed" }),
    );
    expect(scenario.runner.destroyJobs).toHaveLength(0);
    expect(response.applyRun.auditEvents).not.toContainEqual(
      expect.objectContaining({
        type: "lifecycle_action.pre_destroy.not_applicable",
      }),
    );
  }
});

test("recovered cleanup does not infer provider success from ambiguous apply evidence", async () => {
  const scenario = await recoveredFailedInitialCreateScenario(
    [
      {
        id: "takos-product-activate-v1",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "activate"],
      },
      {
        id: "takos-product-pre-destroy-v1",
        phase: "pre_destroy",
        cleanupFor: "takos-product-activate-v1",
        executor: "operator",
        command: ["bun", "run", "cleanup"],
      },
    ],
    { providerApplySucceeded: "ambiguous" },
  );
  const destroy = await scenario.controller.createCapsuleDestroyPlan(
    "cap_fixture1",
  );
  await scenario.controller.approveRun(destroy.planRun.id);
  const response = await scenario.controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(response.applyRun.status).toBe("succeeded");
  expect(scenario.runner.destroyJobs).toHaveLength(1);
  expect(response.applyRun.auditEvents).toContainEqual(
    expect.objectContaining({
      type: "lifecycle_action.pre_destroy.not_applicable",
      data: expect.objectContaining({
        creatorRunId: scenario.recoveryRunId,
        failedApplyRunId: scenario.failedApplyId,
        reason: "recovered_failed_create_before_post_apply",
        actionDispatched: false,
      }),
    }),
  );
});

test("recovered state destroy remains blocked for an unpaired pre_destroy action", async () => {
  const scenario = await recoveredFailedInitialCreateScenario([
    {
      id: "takos-product-pre-destroy-v1",
      phase: "pre_destroy",
      executor: "operator",
      command: ["bun", "run", "cleanup"],
    },
  ]);
  const destroy = await scenario.controller.createCapsuleDestroyPlan(
    "cap_fixture1",
  );
  await scenario.controller.approveRun(destroy.planRun.id);
  const response = await scenario.controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(response.applyRun.status).toBe("failed");
  expect(response.applyRun.diagnostics).toContainEqual(
    expect.objectContaining({ code: "capsule_lifecycle_action_failed" }),
  );
  expect(scenario.runner.destroyJobs).toHaveLength(0);
  expect(response.applyRun.auditEvents).not.toContainEqual(
    expect.objectContaining({
      type: "lifecycle_action.pre_destroy.not_applicable",
    }),
  );
});

test("paired first-apply cleanup proves missing Output and skips lifecycle dispatch", async () => {
  const scenario = await failedFirstApplyScenario([
    {
      id: "takos-product-activate-v1",
      phase: "post_apply",
      executor: "operator",
      command: ["bun", "run", "activate"],
    },
    {
      id: "takos-product-pre-destroy-v1",
      phase: "pre_destroy",
      cleanupFor: "takos-product-activate-v1",
      executor: "operator",
      command: ["bun", "run", "cleanup"],
    },
  ]);
  const failedCapsule = (await scenario.store.getCapsule("cap_fixture1"))!;
  const failedState = (await scenario.store.getStateVersion(
    failedCapsule.currentStateVersionId!,
  ))!;
  const destroy = await scenario.controller.createCapsuleDestroyPlan(
    "cap_fixture1",
  );
  await scenario.controller.approveRun(destroy.planRun.id);
  const response = await scenario.controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(response.applyRun.status).toBe("succeeded");
  expect(scenario.runner.destroyJobs).toHaveLength(1);
  expect(scenario.activations).toHaveLength(0);
  const marker = response.applyRun.auditEvents.find(
    (event) => event.type === "lifecycle_action.pre_destroy.not_applicable",
  );
  expect(marker?.data).toMatchObject({
    pairedActionId: "takos-product-activate-v1",
    stateVersionId: failedState.id,
    creatorRunId: scenario.failedCreateApplyId,
    reason: "provider_failed_before_post_apply",
    actionDispatched: false,
  });
});

test("first-apply cleanup pairing blocks after a later generation failure", async () => {
  const scenario = await failedFirstApplyScenario([
    {
      id: "takos-product-activate-v1",
      phase: "post_apply",
      executor: "operator",
      command: ["bun", "run", "activate"],
    },
    {
      id: "takos-product-pre-destroy-v1",
      phase: "pre_destroy",
      cleanupFor: "takos-product-activate-v1",
      executor: "operator",
      command: ["bun", "run", "cleanup"],
    },
  ]);
  const update = await scenario.controller.createCapsulePlan("cap_fixture1");
  const updateApply = await scenario.controller.createApplyRun({
    planRunId: update.planRun.id,
    expected: applyExpectedGuardFromPlanRun(update.planRun),
  });
  expect(updateApply.applyRun.status).toBe("failed");

  const destroy = await scenario.controller.createCapsuleDestroyPlan(
    "cap_fixture1",
  );
  await scenario.controller.approveRun(destroy.planRun.id);
  const response = await scenario.controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(response.applyRun.status).toBe("failed");
  expect(response.applyRun.diagnostics).toContainEqual(
    expect.objectContaining({ code: "capsule_lifecycle_action_failed" }),
  );
  expect(scenario.runner.destroyJobs).toHaveLength(0);
  expect(scenario.activations).toHaveLength(0);
});

test("first-apply cleanup pairing blocks when post_apply dispatch evidence exists", async () => {
  const scenario = await failedFirstApplyScenario([
    {
      id: "takos-product-activate-v1",
      phase: "post_apply",
      executor: "operator",
      command: ["bun", "run", "activate"],
    },
    {
      id: "takos-product-pre-destroy-v1",
      phase: "pre_destroy",
      cleanupFor: "takos-product-activate-v1",
      executor: "operator",
      command: ["bun", "run", "cleanup"],
    },
  ]);
  const creator = (await scenario.store.getApplyRun(
    scenario.failedCreateApplyId,
  ))!;
  await scenario.store.putApplyRun({
    ...creator,
    auditEvents: [
      ...creator.auditEvents,
      {
        id: "audit_post_apply_dispatched",
        type: "lifecycle_action.post_apply.failed",
        at: 99,
        data: {
          phase: "post_apply",
          status: "failed",
          actionDispatched: true,
        },
      },
    ],
  });
  const destroy = await scenario.controller.createCapsuleDestroyPlan(
    "cap_fixture1",
  );
  await scenario.controller.approveRun(destroy.planRun.id);
  const response = await scenario.controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(response.applyRun.status).toBe("failed");
  expect(scenario.runner.destroyJobs).toHaveLength(0);
});

test("first-apply cleanup pairing without cleanupFor remains fail-closed", async () => {
  const scenario = await failedFirstApplyScenario([
    {
      id: "takos-product-activate-v1",
      phase: "post_apply",
      executor: "operator",
      command: ["bun", "run", "activate"],
    },
    {
      id: "takos-product-pre-destroy-v1",
      phase: "pre_destroy",
      executor: "operator",
      command: ["bun", "run", "cleanup"],
    },
  ]);
  const destroy = await scenario.controller.createCapsuleDestroyPlan(
    "cap_fixture1",
  );
  await scenario.controller.approveRun(destroy.planRun.id);
  const response = await scenario.controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });

  expect(response.applyRun.status).toBe("failed");
  expect(scenario.runner.destroyJobs).toHaveLength(0);
});

test("first-apply cleanup pairing rejects a mismatched action id", async () => {
  const scenario = await failedFirstApplyScenario([
    {
      id: "takos-product-activate-v1",
      phase: "post_apply",
      executor: "operator",
      command: ["bun", "run", "activate"],
    },
    {
      id: "takos-product-pre-destroy-v1",
      phase: "pre_destroy",
      cleanupFor: "takos-product-activate-v1",
      executor: "operator",
      command: ["bun", "run", "cleanup"],
    },
  ]);

  const config = (await scenario.store.getInstallConfig("cfg_fixture"))!;
  await scenario.store.putInstallConfig({
    ...config,
    lifecycleActions: config.lifecycleActions?.map((action) =>
      action.id === "takos-product-pre-destroy-v1" && action.kind === "command"
        ? { ...action, cleanupFor: "missing-post-apply" }
        : action,
    ),
  });

  await expect(
    scenario.controller.createCapsuleDestroyPlan("cap_fixture1"),
  ).rejects.toThrow(/cleanupFor must reference a post_apply action/);
  expect(scenario.runner.destroyJobs).toHaveLength(0);
});

test("first-apply cleanup not_applicable marker survives an ambiguous destroy failure", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  runner.apply = async (job) => {
    runner.applyJobs.push(job);
    return {
      providerExecutionFailure: {
        kind: "provider_execution_failed" as const,
        statePersistence: "persisted" as const,
      },
      stateDigest: STATE_DIGEST,
      providerInstallation: providerInstallationForMutation(
        job.planRun.requiredProviders,
      ),
      executionEvidence: fixtureExecutionEvidence(job, "apply", {
        outcome: "provider_failed_state_persisted",
      }),
      rawOutputRef: job.rawOutputRef,
    };
  };
  let destroyCalls = 0;
  runner.destroy = async (job) => {
    runner.destroyJobs.push(job);
    destroyCalls += 1;
    if (destroyCalls === 1) {
      throw new OpenTofuRunnerInfrastructureError(
        "runner substrate reset after cleanup proof",
        { reason: "substrate_reset" },
      );
    }
    return {
      stateDigest: STATE_DIGEST,
      providerInstallation: [CLOUDFLARE_MIRROR_EVIDENCE],
    };
  };
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "takos-product-activate-v1",
        phase: "post_apply",
        executor: "operator",
        command: ["bun", "run", "activate"],
      },
      {
        id: "takos-product-pre-destroy-v1",
        phase: "pre_destroy",
        cleanupFor: "takos-product-activate-v1",
        executor: "operator",
        command: ["bun", "run", "cleanup"],
      },
    ]),
  });
  const queued: Array<{
    readonly action: "plan" | "apply" | "source_sync" | "restore";
    readonly runId: string;
    readonly workspaceId: string;
  }> = [];
  const activations: ReleaseActivationInput[] = [];
  const controller = controllerWith(store, runner, {
    enqueueRun: (dispatch) => {
      queued.push(dispatch);
      return Promise.resolve();
    },
    releaseActivator: {
      activate: (input) => {
        activations.push(input);
        return Promise.resolve({ status: "succeeded" as const });
      },
    },
  });

  const createQueued = await controller.createCapsulePlan("cap_fixture1");
  await controller.dispatchQueuedRun(queued.shift()!);
  const createPlan = (await store.getPlanRun(createQueued.planRun.id))!;
  const failedCreate = await controller.createApplyRun({
    planRunId: createPlan.id,
    expected: applyExpectedGuardFromPlanRun(createPlan),
  });
  await controller.dispatchQueuedRun(queued.shift()!);
  expect((await store.getApplyRun(failedCreate.applyRun.id))?.status).toBe(
    "failed",
  );

  const destroyQueued = await controller.createCapsuleDestroyPlan(
    "cap_fixture1",
  );
  await controller.dispatchQueuedRun(queued.shift()!);
  const destroyPlan = (await store.getPlanRun(destroyQueued.planRun.id))!;
  await controller.approveRun(destroyPlan.id);
  const destroyApply = await controller.createApplyRun({
    planRunId: destroyPlan.id,
    expected: applyExpectedGuardFromPlanRun(destroyPlan),
  });
  await controller.dispatchQueuedRun(queued.shift()!);
  const failed = (await store.getApplyRun(destroyApply.applyRun.id))!;
  expect(failed.status).toBe("failed");
  expect(
    failed.auditEvents.filter(
      (event) => event.type === "lifecycle_action.pre_destroy.not_applicable",
    ),
  ).toHaveLength(1);
  expect(activations).toHaveLength(0);

  expect(destroyCalls).toBe(1);
  expect(queued).toHaveLength(0);
});

test("failed provider apply atomically retains partial state, consumes the Plan, and destroy uses it", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  let providerApplyAttempts = 0;
  runner.apply = (job) => {
    providerApplyAttempts += 1;
    runner.applyJobs.push(job);
    return Promise.resolve({
      providerExecutionFailure: {
        kind: "provider_execution_failed",
        statePersistence: "persisted",
        errorCode: "apply_failed",
      },
      stateDigest: STATE_DIGEST,
      // A failed result must never publish even if an adapter accidentally
      // includes stale output fields.
      outputs: {
        must_not_publish: { sensitive: false, value: "stale" },
      },
      rawOutputRef: job.rawOutputRef,
      providerInstallation: providerInstallationForMutation(
        job.planRun.requiredProviders,
      ),
      executionEvidence: fixtureExecutionEvidence(job, "apply", {
        outcome: "provider_failed_state_persisted",
      }),
      diagnostics: [
        {
          severity: "error",
          code: "apply_failed",
          message: "OpenTofu provider execution failed after dispatch",
          detail:
            "Error: SQLiteMigrationSet rejected migration 7 after earlier resources were created password=partial-provider-secret",
        },
      ],
    });
  };
  const seeded = await seedRunnableCapsuleModel(store, { environment: "preview" });
  const partialSnapshot = { ...seeded.snapshot, id: "snap_failed_apply_lane",
    ref: "refs/heads/partial-release", resolvedCommit: "1".repeat(40),
    archiveRef: "workspaces/ws_test001/sources/src_fixture/snapshots/snap_failed_apply_lane/source.tar.zst" };
  await store.putSourceSnapshot(partialSnapshot);
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1", {}, { sourceSnapshotId: partialSnapshot.id });
  const failed = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(failed.applyRun.status).toBe("failed");
  expect(failed.applyRun.outputId).toBeUndefined();
  expect(JSON.stringify(failed.applyRun)).not.toContain(
    "partial-provider-secret",
  );
  expect(failed.applyRun.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        severity: "error",
        code: "apply_failed",
        detail: expect.stringContaining(
          "SQLiteMigrationSet rejected migration 7",
        ),
      }),
    ]),
  );
  const partialState = await store.getStateVersion(
    failed.applyRun.stateVersionId!,
  );
  expect(partialState).toMatchObject({
    capsuleId: "cap_fixture1",
    generation: 1,
    digest: STATE_DIGEST,
    createdByRunId: failed.applyRun.id,
  });
  expect(await store.getPlanRun(planRun.id)).toMatchObject({
    appliedApplyRunId: failed.applyRun.id,
  });
  expect(failed.capsule).toMatchObject({
    status: "error",
    currentStateGeneration: 1,
    currentStateVersionId: partialState!.id,
  });
  expect(failed.capsule?.currentOutputId).toBeUndefined();
  expect((await store.getSource(seeded.source.id))?.defaultRef).toBe(partialSnapshot.ref);

  const replay = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  expect(replay.applyRun).toEqual(failed.applyRun);
  expect(providerApplyAttempts).toBe(1);

  const destroyPlan = await controller.createCapsuleDestroyPlan(
    "cap_fixture1",
  );
  await controller.approveRun(destroyPlan.planRun.id);
  const destroyed = await controller.createApplyRun({
    planRunId: destroyPlan.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroyPlan.planRun),
  });
  expect(destroyed.applyRun.status).toBe("succeeded");
  expect(runner.destroyJobs).toHaveLength(1);
  expect(runner.destroyJobs[0]?.stateScope?.priorState).toEqual({
    generation: partialState!.generation,
    stateRef: partialState!.stateRef,
    digest: partialState!.digest,
    createdByRunId: failed.applyRun.id,
  });
});

test("failed provider apply without execution evidence is rejected before partial-state commit", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  runner.apply = (job) => {
    runner.applyJobs.push(job);
    return Promise.resolve({
      providerExecutionFailure: {
        kind: "provider_execution_failed" as const,
        statePersistence: "persisted" as const,
        errorCode: "apply_failed",
      },
      stateDigest: STATE_DIGEST,
      rawOutputRef: job.rawOutputRef,
    });
  };
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, runner);
  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  const failed = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(failed.applyRun.status).toBe("failed");
  expect(failed.applyRun.stateVersionId).toBeUndefined();
  expect(failed.applyRun.outputId).toBeUndefined();
  expect(await store.getStateVersion(`state_${failed.applyRun.id}`)).toBeUndefined();
  expect(await store.getPlanRun(planRun.id)).not.toMatchObject({
    appliedApplyRunId: failed.applyRun.id,
  });
  expect(failed.capsule).toMatchObject({
    status: "pending",
    currentStateGeneration: 0,
  });
});

test("provider artifact mismatch is rejected before a successful apply ledger commit", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  runner.apply = (job) => {
    runner.applyJobs.push(job);
    return Promise.resolve({
      stateDigest: STATE_DIGEST,
      providerInstallation: providerInstallationForMutation(
        job.planRun.requiredProviders,
      ),
      rawOutputRef: job.rawOutputRef,
      executionEvidence: fixtureExecutionEvidence(job, "apply", {
        providerArtifacts: job.planRun.requiredProviders.map((source) => ({
          source,
          digest: `sha256:${"f".repeat(64)}` as `sha256:${string}`,
          attested: true as const,
        })),
      }),
    });
  };
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, runner);
  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  const failed = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(failed.applyRun.status).toBe("failed");
  expect(failed.applyRun.stateVersionId).toBeUndefined();
  expect(failed.applyRun.outputId).toBeUndefined();
  expect(failed.applyRun.diagnostics).toEqual(
    expect.arrayContaining([
      expect.objectContaining({
        code: "execution_evidence_provider_mismatch",
      }),
    ]),
  );
  expect(await store.getPlanRun(planRun.id)).not.toMatchObject({
    appliedApplyRunId: failed.applyRun.id,
  });
});

test("failed provider apply without readable state consumes the Plan without inventing a StateVersion", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  let providerApplyAttempts = 0;
  runner.apply = (job) => {
    providerApplyAttempts += 1;
    runner.applyJobs.push(job);
    return Promise.resolve({
      providerExecutionFailure: {
        kind: "provider_execution_failed",
        statePersistence: "unavailable",
        errorCode: "apply_failed",
      },
      diagnostics: [
        { severity: "warning", message: "provider failed after dispatch" },
      ],
    });
  };
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const failed = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(failed.applyRun.status).toBe("failed");
  expect(failed.applyRun.stateVersionId).toBeUndefined();
  expect(failed.applyRun.outputId).toBeUndefined();
  expect(failed.capsule).toMatchObject({
    status: "error",
    currentStateGeneration: 0,
  });
  expect(failed.capsule?.currentStateVersionId).toBeUndefined();
  expect(failed.capsule?.currentOutputId).toBeUndefined();
  expect(await store.getPlanRun(planRun.id)).toMatchObject({
    appliedApplyRunId: failed.applyRun.id,
  });

  const replay = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  expect(replay.applyRun).toEqual(failed.applyRun);
  expect(providerApplyAttempts).toBe(1);
});

test("failed provider destroy atomically retains partial state, consumes the Plan, and keeps the Capsule in error", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  let providerDestroyAttempts = 0;
  runner.destroy = (job) => {
    providerDestroyAttempts += 1;
    runner.destroyJobs.push(job);
    return Promise.resolve({
      providerExecutionFailure: {
        kind: "provider_execution_failed",
        statePersistence: "persisted",
        errorCode: "apply_failed",
      },
      stateDigest: STATE_DIGEST,
      providerInstallation: providerInstallationForMutation(
        job.planRun.requiredProviders,
      ),
      executionEvidence: fixtureExecutionEvidence(job, "destroy", {
        outcome: "provider_failed_state_persisted",
      }),
      diagnostics: [
        {
          severity: "error",
          code: "apply_failed",
          message: "OpenTofu provider execution failed after dispatch",
          detail:
            "Error: destroy rejected a later resource after earlier resources were removed",
        },
      ],
    });
  };
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, runner, {
    activity: activityRecorderFor(store),
  });

  const create = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const destroyPlan = await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroyPlan.planRun.id);
  const failed = await controller.createApplyRun({
    planRunId: destroyPlan.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroyPlan.planRun),
  });

  expect(failed.applyRun.status).toBe("failed");
  expect(failed.applyRun.operation).toBe("destroy");
  expect(failed.applyRun.outputId).toBeUndefined();
  const partialState = await store.getStateVersion(
    failed.applyRun.stateVersionId!,
  );
  expect(partialState).toMatchObject({
    capsuleId: "cap_fixture1",
    generation: 2,
    digest: STATE_DIGEST,
    createdByRunId: failed.applyRun.id,
  });
  expect(await store.getPlanRun(destroyPlan.planRun.id)).toMatchObject({
    appliedApplyRunId: failed.applyRun.id,
  });
  expect(failed.capsule).toMatchObject({
    status: "error",
    currentStateGeneration: 2,
    currentStateVersionId: partialState!.id,
  });
  expect(failed.capsule?.currentOutputId).toBeUndefined();
  expect(providerDestroyAttempts).toBe(1);

  const replay = await controller.createApplyRun({
    planRunId: destroyPlan.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroyPlan.planRun),
  });
  expect(replay.applyRun).toEqual(failed.applyRun);
  expect(providerDestroyAttempts).toBe(1);
});

test("capsule plan and apply record deploy operation metrics", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const observability = new InMemoryObservabilitySink();
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, runner, {
    observability,
    metricTags: {
      environment: "test",
      runner_profile_id: "runner_test",
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  const operationMetrics = await observability.listMetrics({
    name: "takosumi_deploy_operation_count",
  });
  expect(operationMetrics.map((metric) => metric.tags)).toContainEqual({
    environment: "test",
    operation_kind: "plan",
    runner_profile_id: "runner_test",
    status: "succeeded",
  });
  expect(operationMetrics.map((metric) => metric.tags)).toContainEqual({
    environment: "test",
    operation_kind: "apply",
    runner_profile_id: "runner_test",
    status: "succeeded",
  });

  const applyDurations = await observability.listMetrics({
    name: "takosumi_apply_duration_seconds",
  });
  expect(applyDurations).toHaveLength(1);
  expect(applyDurations[0]?.kind).toBe("histogram");
  expect(applyDurations[0]?.tags).toMatchObject({
    operation_kind: "apply",
    status: "succeeded",
  });

  const queueLatency = await observability.listMetrics({
    name: "takosumi_run_queue_latency_seconds",
  });
  expect(queueLatency).toHaveLength(2);
  expect(queueLatency.every((metric) => metric.kind === "histogram")).toBe(true);
  expect(queueLatency.map((metric) => metric.tags.operation_kind)).toEqual([
    "plan",
    "apply",
  ]);
  expect(queueLatency.every((metric) =>
    !("workspace_id" in metric.tags) && !("capsule_id" in metric.tags)
  )).toBe(true);
});

test("capsule apply records an Output and links it from the Run + Capsule", async () => {
  const { store, runner, controller } = await seededController();

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.outputId).toBeDefined();
  const capsule = await store.getCapsule("cap_fixture1");
  expect(capsule?.currentOutputId).toEqual(applyRun.outputId);

  const snapshot = await store.getOutput(applyRun.outputId!);
  expect(snapshot).toBeDefined();
  expect(snapshot?.capsuleId).toEqual("cap_fixture1");
  expect(snapshot?.stateGeneration).toEqual(1);
  expect(snapshot?.rawArtifactRef).toBeDefined();
  expect(snapshot?.rawArtifactRef).toEqual(runner.applyJobs[0]?.rawOutputRef);

  expect(snapshot?.workspaceOutputs).toEqual({
    launch_url: "https://x.example",
  });
  expect(snapshot?.publicOutputs).toEqual({ launch_url: "https://x.example" });

  // The digest is stable + recomputable over the canonical projections.
  const { stableJsonDigest } =
    await import("../../../../core/adapters/source/digest.ts");
  expect(snapshot?.outputDigest).toEqual(
    await stableJsonDigest({
      workspaceOutputs: snapshot!.workspaceOutputs,
      publicOutputs: snapshot!.publicOutputs,
    }),
  );

  // getLatestOutput resolves the same record.
  const latest = await store.getLatestOutput("cap_fixture1");
  expect(latest?.id).toEqual(snapshot?.id);
});

test("capsule apply: a D1 ledger-tail failure requeues the same ApplyRun without torn state", async () => {
  // Regression guard for the atomic apply-commit (spec §20 / §21 / §16). Every
  // successful-apply ledger write — StateVersion, Output,
  // and the guarded Capsule advance — is funneled through the single
  // `commitRunState` store method. If that method fails (a crash /
  // error mid-write), the controller must NOT have persisted ANY of those
  // records: the same run is requeued and the Capsule stays at its pre-apply
  // generation. The D1 backend performs the whole ledger tail as one atomic
  // batch; this injected failure happens before that batch commits anything.
  const inner = new CloudflareD1OpenTofuControlStore(new SqliteFakeD1());
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(inner, { environment: "preview" });
  // Fail the first atomic tail only. The runner artifact is already durable,
  // so retry authority must stay on this exact ApplyRun.
  let commitAttempts = 0;
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "commitRunState") {
        return (input: Parameters<OpenTofuControlStore["commitRunState"]>[0]) => {
          commitAttempts += 1;
          if (commitAttempts === 1) {
            return Promise.reject(
              new Error("injected: ledger commit crashed mid-write"),
            );
          }
          return target.commitRunState(input);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as OpenTofuControlStore;
  let controller: OpenTofuController;
  controller = controllerWith(store, runner, {
    enqueueRun: async (dispatch) => {
      if (dispatch.cause === "controller_retry") return;
      if (dispatch.action === "plan") {
        await controller.runQueuedPlan(dispatch.runId);
      } else if (dispatch.action === "apply") {
        await controller.runQueuedApply(dispatch.runId);
      }
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(planRun.status).toBe("succeeded");

  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.status).toBe("queued");
  expect(
    applyRun.auditEvents.some(
      (event) => event.type === "apply.artifact_ledger_retry_scheduled",
    ),
  ).toBe(true);

  // The ledger is intact: no new-generation StateVersion, no Output, and the
  // Capsule is NOT advanced (still pending at gen 0 with no current pointers).
  expect(
    await inner.getLatestStateVersion("cap_fixture1", "preview"),
  ).toBeUndefined();
  expect(await inner.getLatestOutput("cap_fixture1")).toBeUndefined();
  const capsule = await inner.getCapsule("cap_fixture1");
  expect(capsule?.status).toBe("pending");
  expect(capsule?.currentStateGeneration).toBe(0);
  expect(capsule?.currentStateVersionId).toBeUndefined();
  expect(capsule?.currentOutputId).toBeUndefined();

  const retried = await controller.runQueuedApply(applyRun.id);
  expect(retried.applyRun.status).toBe("succeeded");
  expect(retried.applyRun.id).toBe(applyRun.id);
  expect(commitAttempts).toBe(2);
  expect(runner.applyJobs).toHaveLength(2);
  expect(runner.applyJobs.map((job) => job.applyRun.id)).toEqual([
    applyRun.id,
    applyRun.id,
  ]);
  expect(
    (await inner.getCapsule("cap_fixture1"))?.currentStateGeneration,
  ).toBe(1);
});

test("capsule apply: a D1 ledger-tail retry reaches durable release authority without invoking the command twice", async () => {
  const inner = new CloudflareD1OpenTofuControlStore(new SqliteFakeD1());
  const providerRunner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(inner, {
    environment: "preview",
    installConfig: lifecycleInstallConfig([
      {
        id: "publish",
        phase: "post_apply",
        executor: "runner",
        command: ["bun", "run", "publish"],
      },
    ]),
  });
  const sourceArchive = new TextEncoder().encode(
    "fixture source archive for durable release replay",
  );
  const sourceArchiveDigest = await digestBytes(sourceArchive);
  await inner.putSourceSnapshot({
    ...seeded.snapshot,
    archiveDigest: sourceArchiveDigest,
    archiveSizeBytes: sourceArchive.byteLength,
  });

  const releaseAuthority = new Map<string, unknown>();
  const releaseStorage = {
    get<T>(key: string): Promise<T | undefined> {
      return Promise.resolve(releaseAuthority.get(key) as T | undefined);
    },
    put<T>(key: string, value: T): Promise<void> {
      releaseAuthority.set(key, value);
      return Promise.resolve();
    },
    delete(key: string): Promise<boolean> {
      return Promise.resolve(releaseAuthority.delete(key));
    },
    sync(): Promise<void> {
      return Promise.resolve();
    },
  };
  const sourceBucket = {
    get(key: string) {
      if (key !== seeded.snapshot.archiveRef) return Promise.resolve(null);
      return Promise.resolve({
        key,
        size: sourceArchive.byteLength,
        etag: "fixture-release-source",
        uploaded: new Date(0),
        arrayBuffer: () =>
          Promise.resolve(
            sourceArchive.buffer.slice(
              sourceArchive.byteOffset,
              sourceArchive.byteOffset + sourceArchive.byteLength,
            ) as ArrayBuffer,
          ),
      });
    },
  } as unknown as R2Bucket;
  const runnerObject = new OpenTofuRunnerObject(
    { storage: releaseStorage } as never,
    {
      TAKOSUMI_CONTROL_DB: {} as CloudflareWorkerEnv["TAKOSUMI_CONTROL_DB"],
      R2_ARTIFACTS: sourceBucket,
      R2_SOURCE: sourceBucket,
      COORDINATION: {} as CloudflareWorkerEnv["COORDINATION"],
      TAKOSUMI_SECRET_STORE_PASSPHRASE:
        "capsule-run-durable-release-test-passphrase-0123456789",
    } as CloudflareWorkerEnv,
  );
  let externalReleaseInvocations = 0;
  let durableReleaseDeliveries = 0;
  const durableReleaseStatuses: number[] = [];
  const durableReleaseStateVersionIds: string[] = [];
  Object.defineProperty(runnerObject, "containerFetch", {
    value(request: Request) {
      const path = new URL(request.url).pathname;
      if (path === "/healthz") return Response.json({ ok: true });
      if (request.method === "PUT") return Response.json({ ok: true });
      if (request.method === "POST" && path.startsWith("/runs/release_")) {
        externalReleaseInvocations += 1;
        const releaseRunId = decodeURIComponent(path.slice("/runs/".length));
        return Response.json({
          runId: releaseRunId,
          action: "release",
          status: "succeeded",
          exitCode: 0,
          commandCount: 1,
          stdout: "release output is deliberately not replayed",
        });
      }
      return Response.json({ error: "unexpected runner request" }, { status: 500 });
    },
  });
  Object.defineProperty(runnerObject, "destroy", {
    value: () => Promise.resolve(),
  });
  const durableReleaseRunner = new CloudflareContainerOpenTofuRunner({
    RUNNER: {
      idFromName(name: string) {
        return name;
      },
      get(id: unknown) {
        return {
          async fetch(request: Request) {
            expect(id).toBe(new URL(request.url).pathname.slice("/runs/".length));
            const envelope = (await request.clone().json()) as {
              readonly request?: {
                readonly activation?: { readonly stateVersionId?: string };
              };
            };
            if (envelope.request?.activation?.stateVersionId) {
              durableReleaseStateVersionIds.push(
                envelope.request.activation.stateVersionId,
              );
            }
            durableReleaseDeliveries += 1;
            const response = await runnerObject.fetch(request);
            durableReleaseStatuses.push(response.status);
            return response;
          },
        };
      },
    },
  } as unknown as CloudflareWorkerEnv);
  const runner = Object.assign(providerRunner, {
    release: durableReleaseRunner.release.bind(durableReleaseRunner),
  });

  let commitAttempts = 0;
  const store = new Proxy(inner, {
    get(target, property, receiver) {
      if (property === "commitRunState") {
        return (input: Parameters<OpenTofuControlStore["commitRunState"]>[0]) => {
          commitAttempts += 1;
          if (commitAttempts === 1) {
            return Promise.reject(
              new Error("injected: release succeeded before ledger tail failed"),
            );
          }
          return target.commitRunState(input);
        };
      }
      const value = Reflect.get(target, property, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as OpenTofuControlStore;
  const profile = {
    ...multiProviderRunnerProfile(),
    capabilities: [CAPSULE_LIFECYCLE_COMMAND_CAPABILITY],
  };
  let controller: OpenTofuController;
  controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
    activity: activityRecorderFor(store),
    releaseActivator: createRunnerReleaseActivator(runner),
    enqueueRun: async (dispatch) => {
      if (dispatch.cause === "controller_retry") return;
      if (dispatch.action === "plan") {
        await controller.runQueuedPlan(dispatch.runId);
      } else if (dispatch.action === "apply") {
        await controller.runQueuedApply(dispatch.runId);
      }
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const first = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(first.applyRun.status).toBe("queued");
  expect(externalReleaseInvocations).toBe(1);
  expect(
    Array.from(releaseAuthority.values()).some(
      (value) =>
        typeof value === "object" &&
        value !== null &&
        "phase" in value &&
        value.phase === "completed",
    ),
  ).toBe(true);

  const repaired = await controller.runQueuedApply(first.applyRun.id);

  expect(repaired.applyRun.id).toBe(first.applyRun.id);
  expect(durableReleaseStateVersionIds[1]).toBe(
    durableReleaseStateVersionIds[0],
  );
  expect(repaired.applyRun.status).toBe("succeeded");
  expect(repaired.applyRun.stateVersionId).toBe(
    durableReleaseStateVersionIds[0],
  );
  expect(
    await inner.getStateVersion(durableReleaseStateVersionIds[0]!),
  ).toMatchObject({
    id: durableReleaseStateVersionIds[0],
    generation: 1,
    digest: STATE_DIGEST,
    createdByRunId: first.applyRun.id,
  });
  expect(commitAttempts).toBe(2);
  expect(providerRunner.applyJobs.map((job) => job.applyRun.id)).toEqual([
    first.applyRun.id,
    first.applyRun.id,
  ]);
  expect(durableReleaseDeliveries).toBe(2);
  expect(durableReleaseStatuses).toEqual([200, 200]);
  expect(externalReleaseInvocations).toBe(1);
});

test("capsule destroy: a D1 ledger-tail failure requeues the same ApplyRun without destroying twice", async () => {
  const inner = new CloudflareD1OpenTofuControlStore(new SqliteFakeD1());
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(inner, {
    environment: "preview",
    name: "generic-git-app",
    installConfig: oidcMaterializedInstallConfig(),
  });
  let oidcClientPresent = false;
  let retirementCalls = 0;
  const moduleVariableMaterializer: CapsuleModuleVariableMaterializer = {
    async materialize(input) {
      if (input.phase === "apply") oidcClientPresent = true;
      return {
        digest: `sha256:${"9".repeat(64)}`,
        variables: {
          takosumi_accounts_url: "https://app.takosumi.com",
          takosumi_accounts_issuer_url: "https://app.takosumi.com",
          takosumi_accounts_client_id: "tko_public_client",
          takosumi_accounts_redirect_uri:
            "https://staging.example.test/auth/oidc/callback",
        },
      };
    },
    async retire() {
      retirementCalls += 1;
      oidcClientPresent = false;
    },
  };
  let failNextLedgerTail = false;
  let injectedFailures = 0;
  const store = new Proxy(inner, {
    get(target, prop, receiver) {
      if (prop === "commitRunState") {
        return (input: Parameters<OpenTofuControlStore["commitRunState"]>[0]) => {
          if (failNextLedgerTail) {
            failNextLedgerTail = false;
            injectedFailures += 1;
            return Promise.reject(
              new Error("injected: destroy ledger commit response was lost"),
            );
          }
          return target.commitRunState(input);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  }) as OpenTofuControlStore;
  let controller: OpenTofuController;
  controller = controllerWith(store, runner, {
    moduleVariableMaterializer,
    enqueueRun: async (dispatch) => {
      if (dispatch.cause === "controller_retry") return;
      if (dispatch.action === "plan") {
        await controller.runQueuedPlan(dispatch.runId);
      } else if (dispatch.action === "apply") {
        await controller.runQueuedApply(dispatch.runId);
      }
    },
  });

  const { planRun: createPlan } =
    await controller.createCapsulePlan("cap_fixture1");
  const created = await controller.createApplyRun({
    planRunId: createPlan.id,
    expected: applyExpectedGuardFromPlanRun(createPlan),
  });
  expect(created.applyRun.status).toBe("succeeded");
  expect(
    (await inner.getCapsule("cap_fixture1"))?.currentStateGeneration,
  ).toBe(1);
  expect(oidcClientPresent).toBe(true);
  retirementCalls = 0;

  const { planRun: destroyPlan } =
    await controller.createCapsuleDestroyPlan("cap_fixture1");
  await controller.approveRun(destroyPlan.id);
  failNextLedgerTail = true;
  const { applyRun } = await controller.createApplyRun({
    planRunId: destroyPlan.id,
    expected: applyExpectedGuardFromPlanRun(destroyPlan),
  });

  expect(applyRun.status).toBe("queued");
  expect(
    applyRun.auditEvents.some(
      (event) => event.type === "destroy.artifact_ledger_retry_scheduled",
    ),
  ).toBe(true);
  expect(injectedFailures).toBe(1);
  expect(
    (await inner.getLatestStateVersion("cap_fixture1", "preview"))
      ?.generation,
  ).toBe(1);
  expect((await inner.getCapsule("cap_fixture1"))?.status).toBe("active");
  expect(retirementCalls).toBe(0);
  expect(oidcClientPresent).toBe(true);

  const retried = await controller.runQueuedApply(applyRun.id);
  expect(retried.applyRun.status).toBe("succeeded");
  expect(retried.applyRun.id).toBe(applyRun.id);
  expect(runner.destroyJobs).toHaveLength(2);
  expect(runner.destroyJobs.map((job) => job.applyRun.id)).toEqual([
    applyRun.id,
    applyRun.id,
  ]);
  expect(
    (await inner.getLatestStateVersion("cap_fixture1", "preview"))
      ?.generation,
  ).toBe(2);
  expect((await inner.getCapsule("cap_fixture1"))?.status).toBe("destroyed");
  expect(retirementCalls).toBe(1);
  expect(oidcClientPresent).toBe(false);
});

test("generic Capsule apply projects InstallConfig outputAllowlist outputs", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({ requiredProviders: [] });
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    requiredProviders: [],
    installConfig: {
      outputAllowlist: {
        endpoint: { from: "public_url", type: "url", required: true },
        optional: { from: "optional_url", type: "url" },
        private: {
          from: "admin_token",
          type: "string",
          required: true,
          sensitive: true,
        },
      },
    },
  });
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(runner.planJobs[0]?.generatedRoot).toBeUndefined();
  expect(runner.planJobs[0]?.requiredOutputNames).toEqual(["public_url"]);
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  const snapshot = await store.getOutput(applyRun.outputId!);
  expect(snapshot?.publicOutputs).toEqual({
    endpoint: "https://public.example",
  });
  expect(snapshot?.workspaceOutputs).toEqual({
    public_url: "https://public.example",
  });
  expect(snapshot?.publicOutputs).not.toHaveProperty("admin_token");

  await controller.createCapsuleDriftCheck("cap_fixture1");
  await controller.createCapsuleDestroyPlan("cap_fixture1");
  expect(runner.planJobs).toHaveLength(3);
  expect(runner.planJobs[1]?.requiredOutputNames).toBeUndefined();
  expect(runner.planJobs[2]?.requiredOutputNames).toBeUndefined();
});

test("generic Capsule captures ordinary root Outputs without publishing unallowlisted values", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      outputAllowlist: {
        launch_url: { from: "public_url", type: "url", required: true },
      },
    },
  });
  await store.putCapsuleCompatibilityReport({
    id: "caprep_output_privacy",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready",
    findings: [],
    ...CLOUDFLARE_ROOT_COMPATIBILITY_GRAPH,
    resources: [{ type: "cloudflare_workers_script", count: 1, allowed: true }],
    dataSources: [],
    provisioners: [],
    rootModuleVariables: [],
    rootModuleOutputs: [
      { name: "admin_token", sensitive: true, ephemeral: false },
      { name: "bucket_name", sensitive: false, ephemeral: false },
      { name: "launch_url", sensitive: false, ephemeral: false },
      { name: "public_url", sensitive: false, ephemeral: false },
    ],
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  const { planRun } = await controller.createCapsulePlan(
    seeded.capsule.id,
    {},
    { compatibilityReportId: "caprep_output_privacy" },
  );
  expect(runner.planJobs[0]?.outputAllowlist).toMatchObject({
    bucket_name: { from: "bucket_name" },
    launch_url: { from: "launch_url" },
    public_url: { from: "public_url" },
  });
  expect(runner.planJobs[0]?.outputAllowlist.admin_token).toEqual({
    from: "admin_token",
    type: "json",
    sensitive: true,
  });

  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  const snapshot = await store.getOutput(applyRun.outputId!);

  expect(snapshot?.workspaceOutputs).toEqual({
    bucket_name: "my-bucket",
    launch_url: "https://x.example",
    public_url: "https://public.example",
  });
  expect(snapshot?.publicOutputs).toEqual({
    launch_url: "https://public.example",
  });
  expect(JSON.stringify(snapshot)).not.toContain("super-secret-token");
});

test("generic Capsule retains explicit public source Outputs before applying the capture cap", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      outputAllowlist: {
        published_endpoint: {
          from: "zz_endpoint",
          type: "url",
          required: true,
        },
      },
    },
  });
  const automaticOutputs = Array.from(
    { length: 128 },
    (_, index) => `auto_${String(index).padStart(3, "0")}`,
  );
  await store.putCapsuleCompatibilityReport({
    id: "caprep_output_cap_priority",
    sourceId: seeded.source.id,
    sourceSnapshotId: seeded.snapshot.id,
    modulePath: ".",
    level: "ready",
    findings: [],
    ...CLOUDFLARE_ROOT_COMPATIBILITY_GRAPH,
    resources: [{ type: "cloudflare_workers_script", count: 1, allowed: true }],
    dataSources: [],
    provisioners: [],
    rootModuleVariables: [],
    rootModuleOutputs: [...automaticOutputs, "zz_endpoint"].map((name) => ({
      name,
      sensitive: false,
      ephemeral: false,
    })),
    createdAt: "2026-06-07T00:00:00.000Z",
  });
  const profile = multiProviderRunnerProfile();
  const controller = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });

  await controller.createCapsulePlan(
    seeded.capsule.id,
    {},
    { compatibilityReportId: "caprep_output_cap_priority" },
  );

  const capture = runner.planJobs[0]?.outputAllowlist ?? {};
  expect(Object.keys(capture)).toHaveLength(128);
  expect(capture.zz_endpoint).toEqual({
    from: "zz_endpoint",
    type: "json",
  });
  expect(capture).not.toHaveProperty("published_endpoint");
  expect(capture).not.toHaveProperty("auto_127");
});

test("Workspace capture preserves opaque non-sensitive values while public projection filters them", async () => {
  const { store, controller } = await seededController({
    installConfig: {
      outputAllowlist: {
        status: { from: "public_status", type: "string" },
      },
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  const snapshot = await store.getOutput(applyRun.outputId!);
  expect(snapshot?.publicOutputs).not.toHaveProperty("status");
  expect(snapshot?.workspaceOutputs.public_status).toEqual(
    "sk-output-raw-token",
  );
  expect(snapshot?.publicOutputs).not.toHaveProperty("status");
});

test("Output projection fails closed on required output type mismatch", async () => {
  const { controller } = await seededController({
    installConfig: {
      outputAllowlist: {
        bucket_name: { from: "bucket_name", type: "url", required: true },
      },
    },
  });

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(applyRun.outputId).toBeUndefined();
  expect(applyRun.status).toEqual("failed");
  expect(JSON.stringify(applyRun.diagnostics)).toContain(
    "does not match declared projection type url",
  );
});

test("initial Apply with an unprojectable output retains state for explicitly reviewed Destroy", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner({ requiredProviders: [] }, {});
  await seedRunnableCapsuleModel(store, {
    environment: "preview",
    requiredProviders: [],
    installConfig: {
      outputAllowlist: {
        endpoint: { from: "missing_output", type: "url", required: true },
      },
    },
  });
  const controller = controllerWith(store, runner);
  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const input = { planRunId: planRun.id, expected: applyExpectedGuardFromPlanRun(planRun) };
  const { applyRun } = await controller.createApplyRun(input);

  expect(applyRun.status).toBe("failed");
  expect(await store.getCapsule("cap_fixture1")).toMatchObject({
    status: "error",
    currentStateGeneration: 1,
    currentStateVersionId: applyRun.stateVersionId,
  });
  expect(applyRun.diagnostics).toContainEqual(
    expect.objectContaining({ code: "apply_output_projection_failed" }),
  );
  expect(applyRun.auditEvents).toContainEqual(
    expect.objectContaining({
      type: "apply.output_projection_failed",
      data: expect.objectContaining({ stateVersionId: applyRun.stateVersionId, stateDigest: STATE_DIGEST }),
    }),
  );
  expect(applyRun.stateVersionId).toBeDefined();
  expect(await store.getStateVersion(applyRun.stateVersionId!)).toMatchObject({
    createdByRunId: applyRun.id,
    digest: STATE_DIGEST,
    generation: 1,
  });
  expect(applyRun.executionEvidence?.outcome).toBe("committed");
  expect(applyRun.outputId).toBeUndefined();
  expect(await store.getCapsuleRuntimeSafety("cap_fixture1")).toMatchObject({
    phase: "unknown",
    runId: applyRun.id,
  });
  expect((await controller.createApplyRun(input)).applyRun.id).toBe(applyRun.id);
  expect(runner.applyJobs).toHaveLength(1);

  expect((await store.getCapsule("cap_fixture1"))?.currentOutputId).toBeUndefined();
  expect((await store.getApplyRun(applyRun.id))?.status).toBe("failed");
  expect(runner.destroyJobs).toHaveLength(0);

  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  expect(destroy.planRun.status).toBe("waiting_approval");
  await expect(controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  })).rejects.toMatchObject({ code: "failed_precondition" });
  expect(runner.destroyJobs).toHaveLength(0);
  await controller.approveRun(destroy.planRun.id);
  const removed = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });
  expect(removed.applyRun.status).toBe("succeeded");
  expect((await store.getCapsule("cap_fixture1"))?.status).toBe("destroyed");
  expect(runner.destroyJobs).toHaveLength(1);
});

test.each(["executionEvidence", "stateDigest"] as const)(
  "Apply with missing %s cannot classify an output projection failure",
  async (missing) => {
    const { store, runner, controller } = await seededController({
      installConfig: {
        outputAllowlist: {
          endpoint: { from: "missing_output", type: "url", required: true },
        },
      },
    });
    const apply = runner.apply;
    runner.apply = async (job) => ({
      ...(await apply(job)),
      [missing]: undefined,
    });
    const { planRun } = await controller.createCapsulePlan("cap_fixture1");
    const { applyRun } = await controller.createApplyRun({
      planRunId: planRun.id,
      expected: applyExpectedGuardFromPlanRun(planRun),
    });
    expect(applyRun.status).toBe("failed");
    expect(applyRun.diagnostics).toContainEqual(
      expect.objectContaining(missing === "executionEvidence"
        ? { code: "execution_evidence_missing" }
        : { message: expect.stringContaining("without a durable state digest") }),
    );
    expect(await store.getCapsule("cap_fixture1")).toMatchObject({
      status: "pending",
      currentStateGeneration: 0,
    });
    expect((await store.getPlanRun(planRun.id))?.appliedApplyRunId).toBeUndefined();
    expect(applyRun.auditEvents.find(({ type }) => type === "apply.failed")?.data)
      .not.toHaveProperty("providerApplySucceeded");
  },
);

test("an update with an unprojectable output retains new state and retires the old output from the app view", async () => {
  const { store, runner, controller } = await seededController({
    installConfig: {
      outputAllowlist: {
        endpoint: { from: "public_url", type: "url", required: true },
      },
    },
  });
  const initial = await controller.createCapsulePlan("cap_fixture1");
  const installed = await controller.createApplyRun({
    planRunId: initial.planRun.id,
    expected: applyExpectedGuardFromPlanRun(initial.planRun),
  });
  expect(installed.applyRun.status).toBe("succeeded");
  const previousOutputId = installed.applyRun.outputId!;
  const apply = runner.apply;
  runner.apply = async (job) => ({ ...(await apply(job)), outputs: {} });

  const update = await controller.createCapsulePlan("cap_fixture1");
  expect(update.planRun.operation).toBe("update");
  const failed = await controller.createApplyRun({
    planRunId: update.planRun.id,
    expected: applyExpectedGuardFromPlanRun(update.planRun),
  });
  expect(failed.applyRun.status).toBe("failed");
  expect(await store.getCapsule("cap_fixture1")).toMatchObject({
    status: "error",
    currentStateGeneration: 2,
    currentStateVersionId: failed.applyRun.stateVersionId,
  });
  expect((await store.getCapsule("cap_fixture1"))?.currentOutputId).toBeUndefined();
  expect(await store.getOutput(previousOutputId)).toBeDefined();
  expect(await store.getCapsuleRuntimeSafety("cap_fixture1")).toMatchObject({
    phase: "unknown",
    runId: failed.applyRun.id,
  });
});

test("a sensitive-flagged runner output leaks into NO projection (invariants 11/12)", async () => {
  const { store, controller } = await seededController();

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const { applyRun } = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  const snapshot = await store.getOutput(applyRun.outputId!);

  // The sensitive value never appears anywhere in the public projections.
  const serializedSnapshot = JSON.stringify(snapshot);
  expect(serializedSnapshot).not.toContain("admin_token");
  expect(serializedSnapshot).not.toContain("super-secret-token");
  expect(snapshot?.workspaceOutputs).not.toHaveProperty("admin_token");
  expect(snapshot?.publicOutputs).not.toHaveProperty("admin_token");

  // Nor on the public §19 Run projection of the apply run, nor the ApplyRun's
  // own public outputs (the well-known projection drops it).
  const run = await controller.getRun(applyRun.id);
  expect(JSON.stringify(run)).not.toContain("admin_token");
  expect(JSON.stringify(run)).not.toContain("super-secret-token");
  const reread = await controller.getApplyRun(applyRun.id);
  expect(JSON.stringify(reread.applyRun.outputs ?? [])).not.toContain(
    "admin_token",
  );
  expect(JSON.stringify(reread.applyRun.outputs ?? [])).not.toContain(
    "super-secret-token",
  );
});

test("a second capsule plan reads the bumped generation and its apply moves to gen 2", async () => {
  const { store, runner, controller } = await seededController();

  const first = await controller.createCapsulePlan("cap_fixture1");
  const firstApplied = await controller.createApplyRun({
    planRunId: first.planRun.id,
    expected: applyExpectedGuardFromPlanRun(first.planRun),
  });
  const prior = await store.getStateVersion(
    firstApplied.applyRun.stateVersionId!,
  );
  const priorDescriptor = {
    generation: prior!.generation,
    stateRef: prior!.stateRef,
    digest: prior!.digest,
    createdByRunId: prior!.createdByRunId,
  };

  // Second plan sees the capsule at generation 1 now.
  const second = await controller.createCapsulePlan("cap_fixture1");
  expect(second.planRun.baseStateGeneration).toEqual(1);
  expect(runner.planJobs[1]!.stateScope?.generation).toEqual(1);
  expect(runner.planJobs[1]!.stateScope?.priorState).toEqual(priorDescriptor);

  await controller.createApplyRun({
    planRunId: second.planRun.id,
    expected: applyExpectedGuardFromPlanRun(second.planRun),
  });
  expect(runner.applyJobs[1]!.stateScope?.generation).toEqual(2);
  expect(runner.applyJobs[1]!.stateScope?.priorState).toEqual(priorDescriptor);
  const latest = await store.getLatestStateVersion("cap_fixture1", "preview");
  expect(latest?.generation).toEqual(2);
});

test("apply is rejected when the plan's SourceSnapshot is no longer present", async () => {
  const { store, controller } = await seededController();

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const tampered: PlanRun = {
    ...(await store.getPlanRun(planRun.id))!,
    sourceSnapshotId: "snap_missing",
  };
  await store.putPlanRun(tampered);

  await expect(
    controller.createApplyRun({
      planRunId: planRun.id,
      expected: applyExpectedGuardFromPlanRun(planRun),
    }),
  ).rejects.toThrow(/source_snapshot/);
});

test("capsule apply is rejected when the state generation advanced since plan", async () => {
  const { store, controller } = await seededController();

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  // Simulate a sibling apply advancing the capsule state generation to 1.
  await store.putStateVersion({
    id: "state_sibling",
    workspaceId: "ws_test001",
    capsuleId: "cap_fixture1",
    environment: "preview",
    generation: 1,
    stateRef: "state://ws_test001/cap_fixture1/preview/1",
    digest: STATE_DIGEST,
    createdByRunId: "apply_sibling",
    createdAt: "2026-06-06T00:09:59.000Z",
  });

  const staleApply = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  expect(staleApply.applyRun.status).toBe("failed");
  expect(staleApply.applyRun.diagnostics?.[0]?.message).toContain(
    "state_generation_mismatch",
  );
});

test("capsule destroy-plan apply tears down state at base+1 after approval and marks the capsule destroyed", async () => {
  const { store, runner, controller } = await seededController();

  // Establish a generation-1 state via a create apply first.
  const create = await controller.createCapsulePlan("cap_fixture1");
  const created = await controller.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const createdStateVersionId = created.applyRun.stateVersionId;
  const createdState = await store.getStateVersion(createdStateVersionId!);
  const priorDescriptor = {
    generation: createdState!.generation,
    stateRef: createdState!.stateRef,
    digest: createdState!.digest,
    createdByRunId: createdState!.createdByRunId,
  };

  // Destroy-plan lands waiting_approval; approve, then apply.
  const destroy = await controller.createCapsuleDestroyPlan("cap_fixture1");
  expect(destroy.planRun.baseStateGeneration).toEqual(1);
  const waiting = await controller.getRun(destroy.planRun.id);
  expect(waiting.status).toEqual("waiting_approval");
  await controller.approveRun(destroy.planRun.id);

  const { applyRun } = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });
  expect(applyRun.status).toEqual("succeeded");

  expect(runner.destroyJobs).toHaveLength(1);
  // Teardown persists at base+1 (= 2).
  expect(runner.destroyJobs[0]!.stateScope?.generation).toEqual(2);
  expect(runner.destroyJobs[0]!.stateScope?.priorState).toEqual(
    priorDescriptor,
  );
  const destroyProviderEvent = applyRun.auditEvents.find(
    (event) => event.type === "destroy.provider_installation_evaluated",
  );
  expect(destroyProviderEvent?.data).toMatchObject({
    requireMirror: true,
    evidenceCount: 1,
    mirroredCount: 1,
    attestedCount: 1,
  });
  const latest = await store.getLatestStateVersion("cap_fixture1", "preview");
  expect(latest?.generation).toEqual(2);
  expect(latest?.id).toEqual(applyRun.stateVersionId);

  // Destroy records a terminal StateVersion and advances the Capsule cursor.
  const capsule = await store.getCapsule("cap_fixture1");
  expect(capsule?.status).toEqual("destroyed");
  expect(capsule?.currentStateVersionId).toEqual(applyRun.stateVersionId);
  expect(capsule?.currentStateGeneration).toEqual(2);

  expect(createdStateVersionId).toBeDefined();
  expect(await store.getStateVersion(createdStateVersionId!)).toBeDefined();
  expect(
    (await store.listStateVersions("cap_fixture1", "preview")).map(
      (stateVersion) => stateVersion.generation,
    ),
  ).toEqual([1, 2]);
});

test("committed destroy defers owned Source archive retirement to recovery", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const seeded = await seedRunnableCapsuleModel(store);
  const archived: string[] = [];
  const sourcesService = new SourcesService({
    store,
    deleteRetiredSourceArchives: async ({ archiveRefs }) => {
      archived.push(...archiveRefs);
    },
  });
  const profile = multiProviderRunnerProfile();
  const createController = controllerWith(store, runner, {
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
  });
  const create = await createController.createCapsulePlan(seeded.capsule.id);
  await createController.createApplyRun({
    planRunId: create.planRun.id,
    expected: applyExpectedGuardFromPlanRun(create.planRun),
  });
  const controller = controllerWith(store, runner, {
    sourcesService,
    runnerProfiles: [profile],
    defaultRunnerProfileId: profile.id,
    newId: (prefix) => `${prefix}_${crypto.randomUUID().replaceAll("-", "")}`,
  });
  const destroy = await controller.createCapsuleDestroyPlan(seeded.capsule.id);
  await controller.approveRun(destroy.planRun.id);
  const result = await controller.createApplyRun({
    planRunId: destroy.planRun.id,
    expected: applyExpectedGuardFromPlanRun(destroy.planRun),
  });
  expect(result.applyRun.status).toBe("succeeded");
  expect((await store.getCapsule(seeded.capsule.id))?.status).toBe("destroyed");
  expect(await store.getSource(seeded.capsule.sourceId)).toBeDefined();
  expect(archived).toEqual([]);
  expect(await sourcesService.retireOwnedSource(seeded.capsule.sourceId, "destroy recovery"))
    .toBe("retired");
  expect(await store.getSource(seeded.capsule.sourceId)).toBeUndefined();
  expect(await store.listSourceSnapshots(seeded.capsule.sourceId)).toEqual([]);
  expect(archived).toEqual([seeded.snapshot.archiveRef]);
});

test("a second successful apply preserves StateVersion history and advances the cursor", async () => {
  const { store, controller } = await seededController();

  const first = await controller.createCapsulePlan("cap_fixture1");
  const firstApply = await controller.createApplyRun({
    planRunId: first.planRun.id,
    expected: applyExpectedGuardFromPlanRun(first.planRun),
  });
  const firstStateVersionId = firstApply.applyRun.stateVersionId!;

  const second = await controller.createCapsulePlan("cap_fixture1");
  const secondApply = await controller.createApplyRun({
    planRunId: second.planRun.id,
    expected: applyExpectedGuardFromPlanRun(second.planRun),
  });

  expect(await store.getStateVersion(firstStateVersionId)).toBeDefined();
  expect(secondApply.applyRun.stateVersionId).toBeDefined();
  expect(secondApply.applyRun.stateVersionId).not.toBe(firstStateVersionId);
  expect(
    (await store.listStateVersions("cap_fixture1", "preview")).map(
      (stateVersion) => stateVersion.generation,
    ),
  ).toEqual([1, 2]);
  expect((await store.getCapsule("cap_fixture1"))?.currentStateVersionId).toBe(
    secondApply.applyRun.stateVersionId,
  );
});

test("OpenTofuControllerError is surfaced for an unknown capsule", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const controller = controllerWith(store, recordingRunner());
  await expect(
    controller.createCapsulePlan("cap_missing"),
  ).rejects.toBeInstanceOf(OpenTofuControllerError);
});

class BlockingCapsulePlanPreparationStore extends InMemoryOpenTofuControlStore {
  readonly preparationStarted = deferredSignal();
  readonly releasePreparation = deferredSignal();
  blockInstallConfigRead = false;
  preparedPlanRunId: string | undefined;

  override async getInstallConfig(id: string): Promise<InstallConfig | undefined> {
    if (this.blockInstallConfigRead) {
      this.blockInstallConfigRead = false;
      this.preparationStarted.resolve();
      await this.releasePreparation.promise;
    }
    return await super.getInstallConfig(id);
  }

  override async preparePlanRun(
    input: PreparePlanRunInput,
  ): Promise<PreparePlanRunResult> {
    this.preparedPlanRunId = input.run.id;
    return await super.preparePlanRun(input);
  }
}

class BlockingApplyPreflightStore extends InMemoryOpenTofuControlStore {
  readonly preflightStarted = deferredSignal();
  readonly releasePreflight = deferredSignal();
  blockPlanInputsRead = false;

  override async getPlanRunInputs(
    planRunId: string,
  ): Promise<PlanRunInputs | undefined> {
    if (this.blockPlanInputsRead) {
      this.blockPlanInputsRead = false;
      this.preflightStarted.resolve();
      await this.releasePreflight.promise;
    }
    return await super.getPlanRunInputs(planRunId);
  }
}

class ResumableWorkspaceManagementStore extends InMemoryOpenTofuControlStore {
  private readonly resumedWorkspaceIds = new Set<string>();

  async resumeFixtureWorkspaceManagement(workspaceId: string): Promise<void> {
    const current = await super.getWorkspaceManagement(workspaceId);
    if (!current || current.managementState !== "draining") {
      throw new Error("fixture Workspace is not draining");
    }
    this.resumedWorkspaceIds.add(workspaceId);
  }

  override async getWorkspaceManagement(
    workspaceId: string,
  ): Promise<WorkspaceManagement | undefined> {
    const current = await super.getWorkspaceManagement(workspaceId);
    if (
      current &&
      current.managementState === "draining" &&
      this.resumedWorkspaceIds.has(workspaceId)
    ) {
      return {
        ...current,
        managementState: "active",
        managementEpoch: current.managementEpoch + 1,
      };
    }
    return current;
  }
}

class MissingRunManagementAuthorityStore extends ResumableWorkspaceManagementStore {
  readonly missingRunIds = new Set<string>();

  override getRunManagementAuthority(
    input: RunManagementAuthorityInput,
  ): Promise<WorkspaceManagementAuthority | undefined> {
    if (this.missingRunIds.has(input.id)) return Promise.resolve(undefined);
    return super.getRunManagementAuthority(input);
  }
}

async function beginFixtureWorkspaceDraining(
  store: OpenTofuControlStore,
): Promise<void> {
  const current = await store.getWorkspaceManagement("ws_test001");
  if (!current || current.managementState !== "active") {
    throw new Error("fixture Workspace is not active");
  }
  const result = await store.beginWorkspaceDraining("ws_test001", {
    workspaceId: current.workspaceId,
    managementState: "active",
    managementEpoch: current.managementEpoch,
  });
  expect(result.status).toBe("started");
}

test("Workspace draining during Capsule Plan preparation leaves no Run or inputs sidecar", async () => {
  const store = new BlockingCapsulePlanPreparationStore();
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  store.blockInstallConfigRead = true;
  const runner = recordingRunner();
  const controller = controllerWith(store, runner, {
    enqueueRun: () => Promise.resolve(),
  });

  const attempt = controller.createCapsulePlan("cap_fixture1");
  try {
    await store.preparationStarted.promise;
    await beginFixtureWorkspaceDraining(store);
    store.releasePreparation.resolve();

    await expect(attempt).rejects.toMatchObject({
      code: "failed_precondition",
      details: { reason: "workspace_management_admission_conflict" },
    });
    expect(store.preparedPlanRunId).toBeDefined();
    expect(await store.getPlanRun(store.preparedPlanRunId!)).toBeUndefined();
    expect(
      await store.getPlanRunInputs(store.preparedPlanRunId!),
    ).toBeUndefined();
    expect(runner.planJobs).toHaveLength(0);
  } finally {
    store.releasePreparation.resolve();
  }
});

test("Workspace draining during Apply preflight creates no ApplyRun or dispatch", async () => {
  const store = new BlockingApplyPreflightStore();
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const runner = recordingRunner();
  const controller = controllerWith(store, runner);
  const { planRun } = await controller.createCapsulePlan("cap_fixture1");

  store.blockPlanInputsRead = true;
  const attempt = controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  try {
    await store.preflightStarted.promise;
    await beginFixtureWorkspaceDraining(store);
    store.releasePreflight.resolve();

    await expect(attempt).rejects.toMatchObject({
      code: "failed_precondition",
      details: { reason: "workspace_management_admission_conflict" },
    });
    const runs = await store.listRunsByWorkspace("ws_test001");
    expect(runs.filter((run) => "planRunId" in run)).toHaveLength(0);
    expect(runner.applyJobs).toHaveLength(0);
  } finally {
    store.releasePreflight.resolve();
  }
});

test("an already-applied ApplyRun remains a read-only idempotent read while draining", async () => {
  const { store, runner, controller } = await seededController();
  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const first = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  const applyJobsBeforeReplay = runner.applyJobs.length;

  await beginFixtureWorkspaceDraining(store);
  const replay = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });

  expect(replay.applyRun).toEqual(first.applyRun);
  expect(runner.applyJobs).toHaveLength(applyJobsBeforeReplay);
});

test("draining skips queued Plan replay and queued Apply dispatch repair", async () => {
  const store = new InMemoryOpenTofuControlStore();
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const runner = recordingRunner();
  const enqueued: string[] = [];
  let dispatchPlans = true;
  let controller!: OpenTofuController;
  controller = controllerWith(store, runner, {
    enqueueRun: async (dispatch) => {
      enqueued.push(`${dispatch.action}:${dispatch.runId}`);
      if (dispatch.action === "plan" && dispatchPlans) {
        await controller.dispatchQueuedRun(dispatch);
      }
    },
  });

  const applyPlan = await controller.createCapsulePlan("cap_fixture1");
  expect(applyPlan.planRun.status).toBe("succeeded");
  const queuedApply = await controller.createApplyRun({
    planRunId: applyPlan.planRun.id,
    expected: applyExpectedGuardFromPlanRun(applyPlan.planRun),
  });
  expect(queuedApply.applyRun.status).toBe("queued");

  dispatchPlans = false;
  const queuedPlan = await controller.createCapsulePlan("cap_fixture1");
  expect(queuedPlan.planRun.status).toBe("queued");
  const enqueuedBeforeDrain = enqueued.length;

  await beginFixtureWorkspaceDraining(store);
  const replayedPlan = await controller.createCapsulePlan(
    "cap_fixture1",
    {},
    { planRunId: queuedPlan.planRun.id },
  );
  const replayedApply = await controller.createApplyRun(
    {
      planRunId: applyPlan.planRun.id,
      expected: applyExpectedGuardFromPlanRun(applyPlan.planRun),
    },
    {},
    { applyRunId: queuedApply.applyRun.id },
  );

  expect(replayedPlan.planRun.id).toBe(queuedPlan.planRun.id);
  expect(replayedPlan.planRun.status).toBe("queued");
  expect(replayedApply.applyRun.id).toBe(queuedApply.applyRun.id);
  expect(replayedApply.applyRun.status).toBe("queued");
  expect(enqueued).toHaveLength(enqueuedBeforeDrain);

  // A redelivered queue message still reaches the durable NEW-lease fence.
  // Draining must therefore suppress provider execution even when the
  // read-only replay/repair path was bypassed entirely.
  const planJobsBeforeDispatch = runner.planJobs.length;
  const applyJobsBeforeDispatch = runner.applyJobs.length;
  await controller.dispatchQueuedRun({
    action: "plan",
    runId: queuedPlan.planRun.id,
    workspaceId: "ws_test001",
  });
  await controller.dispatchQueuedRun({
    action: "apply",
    runId: queuedApply.applyRun.id,
    workspaceId: "ws_test001",
  });

  expect((await store.getPlanRun(queuedPlan.planRun.id))?.status).toBe(
    "queued",
  );
  expect((await store.getApplyRun(queuedApply.applyRun.id))?.status).toBe(
    "queued",
  );
  expect(runner.planJobs).toHaveLength(planJobsBeforeDispatch);
  expect(runner.applyJobs).toHaveLength(applyJobsBeforeDispatch);
});

test("resumed Workspace skips stale queued Plan replay and Apply dispatch repair", async () => {
  const store = new ResumableWorkspaceManagementStore();
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const runner = recordingRunner();
  const enqueued: string[] = [];
  const planQueuedObservers: string[] = [];
  const applyQueuedObservers: string[] = [];
  let dispatchPlans = true;
  let controller!: OpenTofuController;
  controller = controllerWith(store, runner, {
    enqueueRun: async (dispatch) => {
      enqueued.push(`${dispatch.action}:${dispatch.runId}`);
      if (dispatch.action === "plan" && dispatchPlans) {
        await controller.dispatchQueuedRun(dispatch);
      }
    },
  });
  controller.setPlanRunQueuedObserver(async (run) => {
    planQueuedObservers.push(run.id);
  });
  controller.setApplyRunQueuedObserver(async (run) => {
    applyQueuedObservers.push(run.id);
  });

  const applyPlan = await controller.createCapsulePlan("cap_fixture1");
  expect(applyPlan.planRun.status).toBe("succeeded");
  const queuedApply = await controller.createApplyRun({
    planRunId: applyPlan.planRun.id,
    expected: applyExpectedGuardFromPlanRun(applyPlan.planRun),
  });
  expect(queuedApply.applyRun.status).toBe("queued");

  dispatchPlans = false;
  const queuedPlan = await controller.createCapsulePlan("cap_fixture1");
  expect(queuedPlan.planRun.status).toBe("queued");
  // A same-epoch lost-ACK repair remains eligible for redelivery before the
  // Workspace is stopped.
  const enqueuedBeforeSameEpochReplay = enqueued.length;
  await controller.createCapsulePlan(
    "cap_fixture1",
    {},
    { planRunId: queuedPlan.planRun.id },
  );
  await controller.createApplyRun(
    {
      planRunId: applyPlan.planRun.id,
      expected: applyExpectedGuardFromPlanRun(applyPlan.planRun),
    },
    {},
    { applyRunId: queuedApply.applyRun.id },
  );
  expect(enqueued).toHaveLength(enqueuedBeforeSameEpochReplay + 2);
  const persistedPlan = queuedPlan.planRun;
  const persistedApply = queuedApply.applyRun;
  const enqueuedBeforeReplay = [...enqueued];
  const planObserversBeforeReplay = [...planQueuedObservers];
  const applyObserversBeforeReplay = [...applyQueuedObservers];
  const originalAuthority = {
    workspaceId: "ws_test001",
    managementState: "active" as const,
    managementEpoch: 1,
  };
  expect(
    await store.getRunManagementAuthority({
      id: queuedPlan.planRun.id,
      workspaceId: "ws_test001",
      kind: "plan",
    }),
  ).toEqual(originalAuthority);
  expect(
    await store.getRunManagementAuthority({
      id: queuedApply.applyRun.id,
      workspaceId: "ws_test001",
      kind: "apply",
    }),
  ).toEqual(originalAuthority);

  await beginFixtureWorkspaceDraining(store);
  await store.resumeFixtureWorkspaceManagement("ws_test001");
  expect(await store.getWorkspaceManagement("ws_test001")).toEqual({
    workspaceId: "ws_test001",
    managementState: "active",
    managementEpoch: 3,
  });

  const replayedPlan = await controller.createCapsulePlan(
    "cap_fixture1",
    {},
    { planRunId: queuedPlan.planRun.id },
  );
  const replayedApply = await controller.createApplyRun(
    {
      planRunId: applyPlan.planRun.id,
      expected: applyExpectedGuardFromPlanRun(applyPlan.planRun),
    },
    {},
    { applyRunId: queuedApply.applyRun.id },
  );

  expect(replayedPlan.planRun).toEqual(persistedPlan);
  expect(replayedApply.applyRun).toEqual(persistedApply);
  expect(enqueued).toEqual(enqueuedBeforeReplay);
  expect(planQueuedObservers).toEqual(planObserversBeforeReplay);
  expect(applyQueuedObservers).toEqual(applyObserversBeforeReplay);
});

test("queued replay and Apply repair fail closed when original authority is missing", async () => {
  const store = new MissingRunManagementAuthorityStore();
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const runner = recordingRunner();
  const enqueued: string[] = [];
  const applyQueuedObservers: string[] = [];
  let dispatchPlans = true;
  let controller!: OpenTofuController;
  controller = controllerWith(store, runner, {
    enqueueRun: async (dispatch) => {
      enqueued.push(`${dispatch.action}:${dispatch.runId}`);
      if (dispatch.action === "plan" && dispatchPlans) {
        await controller.dispatchQueuedRun(dispatch);
      }
    },
  });
  controller.setApplyRunQueuedObserver(async (run) => {
    applyQueuedObservers.push(run.id);
  });

  const applyPlan = await controller.createCapsulePlan("cap_fixture1");
  expect(applyPlan.planRun.status).toBe("succeeded");
  const queuedApply = await controller.createApplyRun({
    planRunId: applyPlan.planRun.id,
    expected: applyExpectedGuardFromPlanRun(applyPlan.planRun),
  });
  dispatchPlans = false;
  const queuedPlan = await controller.createCapsulePlan("cap_fixture1");
  expect(queuedPlan.planRun.status).toBe("queued");

  const enqueuedBeforeReplay = [...enqueued];
  const applyObserversBeforeReplay = [...applyQueuedObservers];
  await beginFixtureWorkspaceDraining(store);
  await store.resumeFixtureWorkspaceManagement("ws_test001");
  store.missingRunIds.add(queuedPlan.planRun.id);
  store.missingRunIds.add(queuedApply.applyRun.id);

  const replayedPlan = await controller.createCapsulePlan(
    "cap_fixture1",
    {},
    { planRunId: queuedPlan.planRun.id },
  );
  const replayedApply = await controller.createApplyRun(
    {
      planRunId: applyPlan.planRun.id,
      expected: applyExpectedGuardFromPlanRun(applyPlan.planRun),
    },
    {},
    { applyRunId: queuedApply.applyRun.id },
  );

  expect(replayedPlan.planRun).toEqual(queuedPlan.planRun);
  expect(replayedApply.applyRun).toEqual(queuedApply.applyRun);
  expect(enqueued).toEqual(enqueuedBeforeReplay);
  expect(applyQueuedObservers).toEqual(applyObserversBeforeReplay);
});

test("a claimed ApplyRun completes after draining without changing its lease", async () => {
  const store = new InMemoryOpenTofuControlStore();
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const delegate = recordingRunner();
  const executionStarted = deferredSignal();
  const releaseExecution = deferredSignal();
  let claimedApplyRunId: string | undefined;
  const runner: RecordingRunner = {
    ...delegate,
    apply: async (job) => {
      claimedApplyRunId = job.applyRun.id;
      executionStarted.resolve();
      await releaseExecution.promise;
      return await delegate.apply(job);
    },
  };
  const controller = controllerWith(store, runner);

  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  const attempt = controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  try {
    await executionStarted.promise;
    expect(claimedApplyRunId).toBeDefined();
    expect((await store.getApplyRun(claimedApplyRunId!))?.status).toBe(
      "running",
    );

    await beginFixtureWorkspaceDraining(store);
    releaseExecution.resolve();

    const completed = await attempt;
    expect(completed.applyRun.status).toBe("succeeded");
    expect((await store.getApplyRun(claimedApplyRunId!))?.status).toBe(
      "succeeded",
    );
    expect(applyRunBillingCapturePending(completed.applyRun)).toBe(false);
    expect(runner.applyJobs).toHaveLength(1);
  } finally {
    releaseExecution.resolve();
  }
});


test("v2.6 marked repository Plan refuses a different snapshot API before materialization", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  const digest = `sha256:${"a".repeat(64)}`;
  const seeded = await seedRunnableCapsuleModel(store, { environment: "preview",
    installConfig: { internal: { reason: "per_install_overrides",
      sourceSnapshotId: "snap_fixture", repositoryInstallUxDigest: digest },
      installExperience: { repositoryInstallUx: { status: "accepted", apiVersion: "takosumi.com/v2.6" } } },
  });
  await store.putSourceSnapshot({ ...seeded.snapshot, repositoryManifest: {
    status: "present", digest, document: { apiVersion: "takosumi.com/v2.5", kind: "Repository",
      install: { modules: { ".": { inputs: [] } } } },
  } });
  await expect(controllerWith(store, runner).createCapsulePlan(seeded.capsule.id))
    .rejects.toThrow(/repository_install_ux_snapshot_mismatch/);
  expect(runner.planJobs).toHaveLength(0);
  expect(runner.applyJobs).toHaveLength(0);
});


for (const originalAuth of ["oauth", "api_token"] as const) test(originalAuth === "oauth"
  ? "Cloudflare OAuth applied state accepts a verified same-account API-token replacement without widening Runner env"
  : "Cloudflare API-token applied state accepts a verified same-account API-token replacement without widening Runner env (token-only original)", async () => {
  const { StaticSecretConnectionVault } = await import("../../../../core/adapters/vault/mod.ts");
  const { PartitionedSecretBoundaryCrypto } = await import("../../../../core/adapters/secret-store/memory.ts");
  const { REFERENCE_CREDENTIAL_RECIPE_COMPOSITION } = await import("../../../../providers/registry.ts");
  const { cloudflareOAuthValues } = await import("../../../../providers/cloudflare/oauth.ts");
  const { handleCapsules } = await import("../../../../accounts/service/src/control/capsules.ts");
  const { InMemoryAccountsStore } = await import("../../../../accounts/service/src/store.ts");
  const { controllerErrorResponse } = await import("../../../../accounts/service/src/control/shared.ts");
  const store = new InMemoryOpenTofuControlStore();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: oidcMaterializedInstallConfig(),
  });
  const now = new Date("2026-11-18T07:00:00Z");
  const accountId = "0123456789abcdef0123456789abcdef";
  const foreignAccountId = "fedcba9876543210fedcba9876543210";
  let sequence = 0;
  const vault = new StaticSecretConnectionVault({
    store,
    crypto: new PartitionedSecretBoundaryCrypto({
      globalPassphrase: "synthetic-cloudflare-credential-delivery-fixture-passphrase",
    }),
    now: () => now,
    newId: () => `conn_cloudflare_delivery_${++sequence}`,
    credentialRecipeResolver: id => REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes.find(recipe => recipe.id === id),
    credentialDrivers: REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipeDrivers,
    fetch: async input => {
      const account = /\/accounts\/([a-f0-9]{32})/.exec(input)?.[1];
      return Response.json({
        success: true,
        result: input.endsWith("/workers/subdomain")
          ? { subdomain: "synthetic-team" }
          : account ? { id: account } : { status: "active" },
      });
    },
  });
  const originalToken = "synthetic-original-oauth-token";
  const originalOAuthValues = cloudflareOAuthValues({
    tokenResponse: {
      access_token: originalToken,
      refresh_token: "synthetic-original-oauth-refresh-token",
      expires_in: 86_400,
    },
    clientId: "synthetic-cloudflare-oauth-client",
    now: now.getTime(),
    requestedScopes: [],
  });
  const original = await vault.register({
    workspaceId: seeded.workspace.id,
    provider: FIXTURE_CLOUDFLARE_PROVIDER,
    credentialRecipe: { id: "cloudflare", authMode: originalAuth, secretPartition: "provider-credentials" },
    ...(originalAuth === "oauth" ? { materialization: "oauth" as const } : {}),
    values: originalAuth === "oauth"
      ? { ...originalOAuthValues, CLOUDFLARE_ACCOUNT_ID: accountId }
      : { CLOUDFLARE_API_TOKEN: originalToken },
    scopeHints: { providerSettings: { accountId } },
  }, undefined, null);
  expect((await vault.test(original.id, undefined, null)).status).toBe("verified");
  const verifiedOriginal = (await store.getConnection(original.id))!;
  expect(verifiedOriginal.materialization).toBe(originalAuth === "oauth" ? "oauth" : "secret");
  expect(verifiedOriginal.credentialRecipe?.authMode).toBe(originalAuth);
  expect(verifiedOriginal.credentialVerification?.verifierId).toBe("cloudflare/account-workers-subdomain@v1");
  expect(verifiedOriginal.scopeHints?.providerSettings).toMatchObject({ accountId, workersSubdomain: "synthetic-team" });
  expect(verifiedOriginal.envNames).toEqual(["CLOUDFLARE_API_TOKEN"]);

  const registerApiToken = async (id: string, selectedAccount: string, zoneId?: string) => {
    const values = {
      CLOUDFLARE_API_TOKEN: `synthetic-${id}-api-token`,
      CLOUDFLARE_ACCOUNT_ID: selectedAccount,
      ...(zoneId ? { CLOUDFLARE_ZONE_ID: zoneId } : {}),
    };
    const row = await vault.register({
      workspaceId: seeded.workspace.id,
      provider: FIXTURE_CLOUDFLARE_PROVIDER,
      credentialRecipe: { id: "cloudflare", authMode: "api_token", secretPartition: "provider-credentials" },
      values,
      scopeHints: { providerSettings: { accountId: selectedAccount } },
    }, undefined, null);
    expect((await vault.test(row.id, undefined, null)).status).toBe("verified");
    return (await store.getConnection(row.id))!;
  };
  const replacement = await registerApiToken("same-account", accountId);
  const retryReplacement = await registerApiToken("same-account-retry", accountId);
  const foreign = await registerApiToken("foreign-account", foreignAccountId);
  const zoned = await registerApiToken("explicit-zone", accountId, "synthetic-zone-id");
  expect(replacement.envNames).toEqual(["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]);

  const bindingSet = (await store.getProviderBindingSetByCapsule(seeded.capsule.id, seeded.capsule.environment))!;
  await transitionProviderBindingSetForFixture(store, {
    ...bindingSet,
    bindings: bindingSet.bindings.map(binding => ({ ...binding, connectionId: original.id })),
  });
  const runner = recordingRunner();
  const mintedConnectionIds: string[][] = [];
  const mint = vault.mintForCapsuleProviderBindings.bind(vault);
  vault.mintForCapsuleProviderBindings = async (...args) => {
    mintedConnectionIds.push(args[1].map(entry => entry.connectionId));
    return await mint(...args);
  };
  const controller = controllerWith(store, runner, {
    vault,
    moduleVariableMaterializer: fixtureAuthorityBoundModuleVariableMaterializer(),
  });
  let failuresRemaining = 1;
  runner.destroy = job => {
    runner.destroyJobs.push(job);
    if (failuresRemaining > 0) {
      failuresRemaining -= 1;
      return Promise.resolve({
        providerExecutionFailure: {
          kind: "provider_execution_failed",
          statePersistence: "persisted",
          errorCode: "apply_failed",
        },
        stateDigest: STATE_DIGEST,
        providerInstallation: providerInstallationForMutation(job.planRun.requiredProviders),
        executionEvidence: fixtureExecutionEvidence(job, "destroy", {
          outcome: "provider_failed_state_persisted",
        }),
        diagnostics: [{ severity: "error", code: "apply_failed", message: "provider destroy partially failed" }],
      });
    }
    return Promise.resolve({
      stateDigest: STATE_DIGEST,
      providerInstallation: providerInstallationForMutation(job.planRun.requiredProviders),
      executionEvidence: fixtureExecutionEvidence(job, "destroy"),
    });
  };
  const initialPlan = await controller.createCapsulePlan(seeded.capsule.id);
  expect(initialPlan.planRun.status).toBe("succeeded");
  const envOf = (job: OpenTofuPlanJob | OpenTofuApplyJob | OpenTofuDestroyJob) => {
    const credentials = job.credentials;
    return credentials && "env" in credentials ? credentials.env : credentials;
  };
  expect(envOf(runner.planJobs[0]!)).toMatchObject({
    CLOUDFLARE_API_TOKEN: originalToken,
  });
  expect(envOf(runner.planJobs[0]!)).not.toHaveProperty("CLOUDFLARE_ACCOUNT_ID");
  const initialApply = await controller.createApplyRun({
    planRunId: initialPlan.planRun.id,
    expected: applyExpectedGuardFromPlanRun(initialPlan.planRun),
  });
  expect(initialApply.applyRun.status).toBe("succeeded");
  expect(envOf(runner.applyJobs[0]!)).toMatchObject({
    CLOUDFLARE_API_TOKEN: originalToken,
  });
  expect(envOf(runner.applyJobs[0]!)).not.toHaveProperty("CLOUDFLARE_ACCOUNT_ID");

  const accountsStore = new InMemoryAccountsStore();
  type Operations = import("../../../../accounts/service/src/control-operations.ts").ControlPlaneOperations;
  const operations = {
    capsules: { getCapsule: async () => (await store.getCapsule(seeded.capsule.id))! },
    workspaces: {
      getWorkspace: async () => seeded.workspace,
      getWorkspaceForAccount: async () => seeded.workspace,
      captureManagementAuthority: () => store.getWorkspaceManagement(seeded.workspace.id),
    },
    members: { listMembers: async () => [] },
    createCapsuleDestroyPlan: (id: string, options?: Parameters<Operations["createCapsuleDestroyPlan"]>[1]) =>
      controller.createCapsuleDestroyPlan(id, { actor: options?.actor }, {
        destroyProviderConnectionReplacements: options?.destroyProviderConnectionReplacements,
      }),
    getRun: (id: string) => controller.getRun(id),
    getRunCost: async () => undefined,
  } as unknown as Operations;
  const requestDestroyPlan = async (replacementConnectionId: string) => {
    const url = new URL(`https://fixture.invalid/api/v1/capsules/${seeded.capsule.id}/destroy-plan`);
    const request = new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ destroyProviderConnectionReplacements: [
        { connectionId: original.id, replacementConnectionId },
      ] }),
    });
    return await handleCapsules({
      request,
      url,
      operations,
      store: accountsStore,
      session: {
        subject: seeded.workspace.ownerUserId,
        credential: "session",
        uninstallRequester: { subject: seeded.workspace.ownerUserId },
      },
    }, ["capsules", seeded.capsule.id, "destroy-plan"], "POST").catch(controllerErrorResponse);
  };
  const dispatchCounts = () => ({ plans: runner.planJobs.length, destroys: runner.destroyJobs.length, mints: mintedConnectionIds.length });
  const beforeRefusals = dispatchCounts();
  for (const invalidId of [foreign.id, zoned.id]) {
    const response = await requestDestroyPlan(invalidId);
    expect(response.status).toBe(409);
    expect(dispatchCounts()).toEqual(beforeRefusals);
  }

  const reviewResponse = await requestDestroyPlan(replacement.id);
  expect(reviewResponse.status).toBe(201);
  const { run } = await reviewResponse.json() as { run: Run };
  const { planRun: destroyPlan } = await controller.getPlanRun(run.id);
  const delivery = [{ connectionId: original.id, envNames: ["CLOUDFLARE_API_TOKEN"] }];
  expect(destroyPlan.operation).toBe("destroy");
  expect(destroyPlan.status).toBe("waiting_approval");
  expect(destroyPlan.destroyConnectionRecovery?.credentialDelivery).toEqual(delivery);
  expect(runner.planJobs).toHaveLength(2);
  expect(runner.planJobs[1]?.credentials).toMatchObject({
    manifest: { bindings: [{ connectionId: replacement.id, envNames: ["CLOUDFLARE_API_TOKEN"] }] },
  });
  expect(envOf(runner.planJobs[1]!)).toMatchObject({
    CLOUDFLARE_API_TOKEN: "synthetic-same-account-api-token",
  });
  expect(envOf(runner.planJobs[1]!)).not.toHaveProperty("CLOUDFLARE_ACCOUNT_ID");
  await controller.approveRun(destroyPlan.id, { approvedBy: seeded.workspace.ownerUserId });
  const partial = await controller.createApplyRun({
    planRunId: destroyPlan.id,
    expected: applyExpectedGuardFromPlanRun(destroyPlan),
  });
  expect(partial.applyRun.status).toBe("failed");
  expect(partial.applyRun.operation).toBe("destroy");
  expect(partial.applyRun.stateVersionId).toBeDefined();
  expect(partial.capsule.status).toBe("error");
  expect(partial.capsule.currentStateGeneration).toBe(2);
  const partialState = await store.getStateVersion(partial.applyRun.stateVersionId!);
  expect(partialState).toMatchObject({
    capsuleId: seeded.capsule.id,
    generation: 2,
    digest: STATE_DIGEST,
    createdByRunId: partial.applyRun.id,
  });
  expect(runner.destroyJobs).toHaveLength(1);
  expect(envOf(runner.destroyJobs[0]!)).toMatchObject({
    CLOUDFLARE_API_TOKEN: "synthetic-same-account-api-token",
  });
  expect(envOf(runner.destroyJobs[0]!)).not.toHaveProperty("CLOUDFLARE_ACCOUNT_ID");
  expect(mintedConnectionIds.slice(-2)).toEqual([[replacement.id], [replacement.id]]);

  expect(await store.deleteConnection(replacement.id)).toBe(true);
  const retryResponse = await requestDestroyPlan(retryReplacement.id);
  expect(retryResponse.status).toBe(201);
  const retryRun = await retryResponse.json() as { run: Run };
  const { planRun: retryPlan } = await controller.getPlanRun(retryRun.run.id);
  expect(retryPlan.operation).toBe("destroy");
  expect(retryPlan.status).toBe("waiting_approval");
  expect(retryPlan.baseStateGeneration).toBe(2);
  expect(retryPlan.destroyConnectionRecovery?.credentialDelivery).toEqual(delivery);
  expect(runner.planJobs).toHaveLength(3);
  expect(envOf(runner.planJobs[2]!)).toMatchObject({
    CLOUDFLARE_API_TOKEN: "synthetic-same-account-retry-api-token",
  });
  expect(envOf(runner.planJobs[2]!)).not.toHaveProperty("CLOUDFLARE_ACCOUNT_ID");
  await controller.approveRun(retryPlan.id, { approvedBy: seeded.workspace.ownerUserId });

  const retryConnection = (await store.getConnection(retryReplacement.id))!;
  await store.putConnection({
    ...retryConnection,
    envNames: [...retryConnection.envNames, "CLOUDFLARE_ZONE_ID"],
    credentialRecipe: {
      ...retryConnection.credentialRecipe!,
      envNames: [...retryConnection.credentialRecipe!.envNames, "CLOUDFLARE_ZONE_ID"],
    },
  });
  const beforeDriftRefusal = dispatchCounts();
  await expect(controller.createApplyRun({
    planRunId: retryPlan.id,
    expected: applyExpectedGuardFromPlanRun(retryPlan),
  })).rejects.toBeInstanceOf(OpenTofuControllerError);
  expect(dispatchCounts()).toEqual(beforeDriftRefusal);
  await store.putConnection(retryConnection);

  const retried = await controller.createApplyRun({
    planRunId: retryPlan.id,
    expected: applyExpectedGuardFromPlanRun(retryPlan),
  });
  expect(retried.applyRun.status).toBe("succeeded");
  expect(runner.destroyJobs).toHaveLength(2);
  expect(runner.destroyJobs[1]?.credentials).toMatchObject({
    manifest: { bindings: [{ connectionId: retryReplacement.id, envNames: ["CLOUDFLARE_API_TOKEN"] }] },
  });
  expect(envOf(runner.destroyJobs[1]!)).toMatchObject({
    CLOUDFLARE_API_TOKEN: "synthetic-same-account-retry-api-token",
  });
  expect(envOf(runner.destroyJobs[1]!)).not.toHaveProperty("CLOUDFLARE_ACCOUNT_ID");
  expect(mintedConnectionIds.slice(-2)).toEqual([[retryReplacement.id], [retryReplacement.id]]);
});

test.each([
  ["explicitly replaces a deleted connection only for its confirmed applied account", "deleted"],
  ["explicitly replaces an expired connection only for its confirmed applied account", "expired"],
  ["explicitly replaces a verified connection only for its confirmed applied account", "verified"],
  ["uses the verified original when only an unused connection was revoked", "unused-only"],
] as const)("destroy %s", async (_description, originalStatus) => {
  const { StaticSecretConnectionVault } = await import("../../../../core/adapters/vault/mod.ts");
  const { PartitionedSecretBoundaryCrypto } = await import("../../../../core/adapters/secret-store/memory.ts");
  const { REFERENCE_CREDENTIAL_RECIPE_COMPOSITION } = await import("../../../../providers/registry.ts");
  const store = new InMemoryOpenTofuControlStore();
  const seeded = await seedRunnableCapsuleModel(store, { environment: "preview", installConfig: oidcMaterializedInstallConfig() });
  let sequence = 0;
  const vault = new StaticSecretConnectionVault({
    store,
    crypto: new PartitionedSecretBoundaryCrypto({ globalPassphrase: "synthetic-destroy-reconnect-fixture-passphrase" }),
    now: () => new Date("2026-11-18T07:00:00Z"),
    newId: () => `conn_reconnect_${++sequence}`,
    credentialRecipeResolver: id => REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes.find(recipe => recipe.id === id),
    credentialDrivers: REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipeDrivers,
    fetch: async input => {
      const account = /\/accounts\/([a-f0-9]{32})/.exec(input)?.[1];
      return Response.json({ success: true, result: input.endsWith("/workers/subdomain") ? { subdomain: "synthetic-team" } : account ? { id: account } : { status: "active" } });
    },
  });
  const register = async (accountId = "0123456789abcdef0123456789abcdef") => {
    const row = await vault.register({
      workspaceId: seeded.workspace.id, provider: FIXTURE_CLOUDFLARE_PROVIDER,
      credentialRecipe: { id: "cloudflare", authMode: "api_token", secretPartition: "provider-credentials" },
      values: { CLOUDFLARE_API_TOKEN: `synthetic-fixture-token-${sequence}`, CLOUDFLARE_ACCOUNT_ID: accountId },
    }, undefined, null);
    expect((await vault.test(row.id, undefined, null)).status).toBe("verified");
    return (await store.getConnection(row.id))!;
  };
  const old = await register();
  const replacement = await register();
  const foreign = await register("fedcba9876543210fedcba9876543210");
  const laterReplacement = await register();
  const unused = originalStatus === "deleted" || originalStatus === "unused-only" ? await register() : undefined;
  const originalBinding = (await store.getProviderBindingSetByCapsule(seeded.capsule.id, seeded.capsule.environment))!;
  const bindings = originalBinding.bindings.map(binding => ({ ...binding, connectionId: old.id }));
  if (unused) {
    // The stored binding set includes an alias left over from configuration.
    // The applied module only uses the default provider configuration.
    bindings.push({ ...bindings[0]!, connectionId: unused.id, childAlias: "unused", rootAlias: "unused" });
    const reportId = "caprep_destroy_unused_connection";
    await store.putCapsuleCompatibilityReport({
      id: reportId,
      sourceId: seeded.source.id,
      sourceSnapshotId: seeded.snapshot.id,
      modulePath: ".",
      level: "ready",
      findings: [],
      providerPackages: [{ source: FIXTURE_CLOUDFLARE_PROVIDER, allowed: true }],
      rootProviderRequirements: [{ source: FIXTURE_CLOUDFLARE_PROVIDER, moduleLocalName: "cloudflare" }],
      resources: [],
      dataSources: [],
      provisioners: [],
      createdAt: seeded.capsule.createdAt,
    });
    await store.putCapsule({ ...seeded.capsule, compatibilityStatus: "ready", compatibilityReportId: reportId });
  }
  await transitionProviderBindingSetForFixture(store, { ...originalBinding, bindings });
  const mintIds: string[][] = [];
  const mint = vault.mintForCapsuleProviderBindings.bind(vault);
  vault.mintForCapsuleProviderBindings = async (...args) => {
    mintIds.push(args[1].map(entry => entry.connectionId));
    return await mint(...args);
  };
  const runner = recordingRunner();
  const retiredBindings: string[][] = [];
  const moduleVariableMaterializer: CapsuleModuleVariableMaterializer = {
    ...fixtureAuthorityBoundModuleVariableMaterializer(),
    async retire(input) {
      expect(input.capsule.status).toBe("destroyed");
      retiredBindings.push(input.resolvedProviderBindings.map(entry => entry.connection.id));
    },
  };
  const controller = controllerWith(store, runner, { vault, moduleVariableMaterializer });
  const created = await controller.createCapsulePlan(seeded.capsule.id);
  expect(created.planRun.status).toBe("succeeded");
  expect(created.planRun.requiredProviderRequirements?.map(({ childAlias }) => childAlias)).toEqual([undefined]);
  expect(mintIds.at(-1)).toEqual([old.id]);
  const applied = await controller.createApplyRun({ planRunId: created.planRun.id, expected: applyExpectedGuardFromPlanRun(created.planRun) });
  expect(applied.applyRun.status).toBe("succeeded");
  const { CapsulesService } = await import("../../../../core/domains/capsules/mod.ts");
  const capsules = new CapsulesService({ store, now: () => new Date("2026-11-18T07:00:00Z") });
  const scheduled = await capsules.scheduleCapsuleUninstall(seeded.capsule.id, { requester: { subject: seeded.workspace.ownerUserId } });
  await capsules.advanceCapsuleUninstall(seeded.capsule.id, { uninstallId: scheduled.uninstall!.id, revision: scheduled.uninstall!.revision }, { blockedReason: "destroy_plan_refused" });
  const capsuleBefore = (await store.getCapsule(seeded.capsule.id))!;
  const bindingBefore = await store.getProviderBindingSetByCapsule(seeded.capsule.id, seeded.capsule.environment);
  const configBefore = await store.getInstallConfig(capsuleBefore.installConfigId);
  const appliedPlanBefore = await store.getPlanRun(created.planRun.id);
  const stateBefore = await store.getStateVersion(capsuleBefore.currentStateVersionId!);
  if (originalStatus === "deleted") {
    expect(await vault.revoke(old.id, undefined, null)).toBe(true);
  } else if (originalStatus === "expired") {
    await store.putConnection({ ...old, status: "expired" });
  }
  const originalBeforeRecovery = await store.getConnection(old.id);
  const selection = [{ connectionId: old.id, replacementConnectionId: replacement.id }];
  const { PlanRunPreparationConflictError } = await import("../../../../core/domains/deploy-control/store.ts");
  const noDispatch = async (work: () => Promise<unknown>, expected: typeof OpenTofuControllerError | typeof PlanRunPreparationConflictError = OpenTofuControllerError) => {
    const plans = runner.planJobs.length; const mints = mintIds.length;
    await expect(work()).rejects.toBeInstanceOf(expected);
    expect(runner.planJobs).toHaveLength(plans); expect(mintIds).toHaveLength(mints);
    expect(runner.destroyJobs).toHaveLength(0);
  };
  const attempt = () => controller.createCapsuleDestroyPlan(seeded.capsule.id, {}, { destroyProviderConnectionReplacements: selection });
  for (const row of [
    { ...foreign, id: replacement.id },
    { ...replacement, status: "revoked" as const },
    { ...replacement, expiresAt: "2020-01-01T00:00:00Z" },
    { ...replacement, credentialVerification: undefined },
    { ...replacement, credentialVerification: { ...replacement.credentialVerification!, capabilities: [] } },
    { ...replacement, scopeHints: { ...replacement.scopeHints, providerSettings: { accountId: "11111111111111111111111111111111", workersSubdomain: "synthetic-team" } } },
  ]) {
    await store.putConnection(row); await noDispatch(attempt);
  }
  await store.putConnection(replacement);
  const foreignOwner = {
    ...replacement,
    id: "conn_other_owner",
    scope: "personal" as const,
    ownerAccountId: "unrelated-fixture-owner",
  };
  await store.putConnection(foreignOwner);
  await noDispatch(() => controller.createCapsuleDestroyPlan(seeded.capsule.id, {}, {
    destroyProviderConnectionReplacements: [{ connectionId: old.id, replacementConnectionId: foreignOwner.id }],
  }));
  if (originalBeforeRecovery) {
    await store.putConnection({ ...originalBeforeRecovery, scope: "operator" });
    await noDispatch(attempt);
    await store.putConnection(originalBeforeRecovery);
  }
  for (const legacy of [
    { ...appliedPlanBefore!, resolvedProviderBindingsDigest: undefined },
    { ...appliedPlanBefore!, requiredProviderRequirements: undefined },
  ]) { await store.putPlanRun(legacy); await noDispatch(attempt); }
  await store.putPlanRun(appliedPlanBefore!);
  await noDispatch(() => controller.createCapsuleDestroyPlan(seeded.capsule.id, {}, { destroyProviderConnectionReplacements: [{ connectionId: old.id, replacementConnectionId: old.id }] }));
  await noDispatch(() => controller.createCapsuleDestroyPlan(seeded.capsule.id, {}, { destroyProviderConnectionReplacements: [{ connectionId: "conn_unknown_legacy", replacementConnectionId: replacement.id }] }));
  await noDispatch(() => controller.createCapsulePlan(seeded.capsule.id, {}, { destroyProviderConnectionReplacements: selection }));
  await store.putCapsule({ ...capsuleBefore, sourceId: undefined } as unknown as Capsule);
  await noDispatch(attempt);
  await store.putCapsule(capsuleBefore);
  const { handleCapsules } = await import("../../../../accounts/service/src/control/capsules.ts");
  const { InMemoryAccountsStore } = await import("../../../../accounts/service/src/store.ts");
  const { controllerErrorResponse } = await import("../../../../accounts/service/src/control/shared.ts");
  const accountsStore = new InMemoryAccountsStore();
  let routeDispatches = 0;
  const operations = {
    capsules: { getCapsule: async () => (await store.getCapsule(seeded.capsule.id))! },
    workspaces: {
      getWorkspace: async () => seeded.workspace,
      getWorkspaceForAccount: async () => seeded.workspace,
      captureManagementAuthority: () => store.getWorkspaceManagement(seeded.workspace.id),
    },
    members: { listMembers: async () => [] },
    createCapsuleDestroyPlan: async (id: string, options?: Parameters<import("../../../../accounts/service/src/control-operations.ts").ControlPlaneOperations["createCapsuleDestroyPlan"]>[1]) => {
      routeDispatches += 1;
      return await controller.createCapsuleDestroyPlan(id, { actor: options?.actor }, { destroyProviderConnectionReplacements: options?.destroyProviderConnectionReplacements });
    },
    getRun: (id: string) => controller.getRun(id),
    getRunCost: async () => undefined,
  // Only these existing route ports are implemented by this provider-free fixture.
  } as unknown as import("../../../../accounts/service/src/control-operations.ts").ControlPlaneOperations;
  const request = async (body: unknown, credential: "session" | "oauth-access-token" = "session") => {
    const segments = ["capsules", seeded.capsule.id];
    const method = body === undefined ? "DELETE" : "POST";
    if (method === "POST") segments.push("destroy-plan");
    const url = new URL("https://fixture.invalid/api/v1/" + segments.join("/"));
    if (method === "DELETE") url.searchParams.set("immediate", "true");
    const req = new Request(url, { method, body: JSON.stringify(body), headers: { "content-type": "application/json" } });
    return await handleCapsules({ request: req, url, operations, store: accountsStore,
      session: { subject: seeded.workspace.ownerUserId, credential, uninstallRequester: { subject: seeded.workspace.ownerUserId } },
    }, segments, method).catch(controllerErrorResponse);
  };
  if (originalStatus === "unused-only") {
    expect(await vault.revoke(unused!.id, undefined, null)).toBe(true);
    await store.putPlanRun({ ...appliedPlanBefore!, resolvedProviderBindingsDigest: undefined });
    const withoutEvidence = (await request(undefined))!;
    expect(withoutEvidence.status).toBe(409);
    expect(await withoutEvidence.json()).toMatchObject({
      error: { details: { reason: "provider_connection_not_ready" } },
    });
    await store.putPlanRun(appliedPlanBefore!);
    const response = (await request(undefined))!;
    expect(response.status).toBe(202);
    const { run } = await response.json() as { run: Run };
    const { planRun } = await controller.getPlanRun(run.id);
    expect(planRun.status).toBe("waiting_approval");
    expect(planRun.destroyConnectionRecovery).toBeUndefined();
    expect(mintIds.at(-1)).toEqual([old.id]);
    expect(runner.destroyJobs).toHaveLength(0);
    await controller.approveRun(planRun.id);
    const apply = () => controller.createApplyRun({
      planRunId: planRun.id, expected: applyExpectedGuardFromPlanRun(planRun),
    });
    await store.putConnection({ ...old, status: "revoked" });
    const beforeMint = mintIds.length;
    await expect(apply()).rejects.toMatchObject({
      details: { reason: "provider_connection_not_ready" },
    });
    expect(mintIds).toHaveLength(beforeMint);
    expect(runner.destroyJobs).toHaveLength(0);
    await store.putConnection(old);
    expect((await apply()).applyRun.status).toBe("succeeded");
    expect(mintIds.at(-1)).toEqual([old.id]);
    expect(runner.destroyJobs).toHaveLength(1);
    expect(retiredBindings).toEqual([[old.id]]);
    return;
  }
  for (const invalid of [null, [], [{}], [{ ...selection[0], arbitraryAccountClaim: "ignored-must-refuse" }], [selection[0], selection[0]], [{ connectionId: old.id, replacementConnectionId: old.id }]]) {
    expect((await request({ destroyProviderConnectionReplacements: invalid }))!.status).toBe(400);
  }
  expect((await request({ destroyProviderConnectionReplacements: selection }, "oauth-access-token"))!.status).toBe(403);
  expect(routeDispatches).toBe(0);
  const dispatchesBeforeRefusal = runner.planJobs.length;
  const mintsBeforeRefusal = mintIds.length;
  for (const [row, connectionRecoveryFailure] of [
    [{ ...foreign, id: replacement.id }, "bindings_mismatch"],
    [{ ...replacement, credentialVerification: undefined }, "replacement_unverified"],
    [replacement, "applied_evidence_unavailable"],
  ] as const) {
    await store.putConnection(row);
    if (connectionRecoveryFailure === "applied_evidence_unavailable") {
      await store.putPlanRun({ ...appliedPlanBefore!, resolvedProviderBindingsDigest: undefined });
    }
    const rejection = (await request({ destroyProviderConnectionReplacements: selection }))!;
    expect(rejection.status).toBe(409);
    const body = await rejection.json() as { error: { code: string; details: unknown } };
    expect(body.error.code).toBe("failed_precondition");
    expect(body.error.details).toEqual({
      reason: "destroy_connection_recovery_unproven", connectionRecoveryFailure,
    });
    expect(runner.planJobs).toHaveLength(dispatchesBeforeRefusal);
    expect(mintIds).toHaveLength(mintsBeforeRefusal);
    expect(runner.destroyJobs).toHaveLength(0);
  }
  await store.putPlanRun(appliedPlanBefore!);
  expect(routeDispatches).toBe(3);
  // No-body callers still use the original connection, without falling back.
  if (originalStatus !== "verified") {
    const refused = (await request(undefined))!;
    expect(refused.status).toBe(409);
    expect(await refused.json()).toMatchObject({
      error: { code: "failed_precondition", details: { reason: "provider_connection_not_ready" } },
    });
    expect(routeDispatches).toBe(4);
  }
  if (unused) {
    expect(await vault.revoke(unused.id, undefined, null)).toBe(true);
    await noDispatch(() => controller.createCapsuleDestroyPlan(seeded.capsule.id, {}, {
      destroyProviderConnectionReplacements: [...selection, { connectionId: unused.id, replacementConnectionId: laterReplacement.id }],
    }));
  }
  if (originalStatus === "verified") {
    const prepare = store.preparePlanRun.bind(store);
    const entered = deferredSignal();
    const release = deferredSignal();
    const stored = deferredSignal();
    let reservedPlanRunId: string | undefined;
    store.preparePlanRun = async (input) => {
      reservedPlanRunId = input.run.id;
      entered.resolve();
      await release.promise;
      try { return await prepare(input); }
      finally { stored.resolve(); }
    };
    const deadlines = capturedPlanCreationDeadlines();
    const before = runner.planJobs.length;
    try {
      const pending = attempt();
      await Promise.race([entered.promise, pending.then(() => { throw Error("Plan returned before save"); })]);
      expect(reservedPlanRunId).toBeString();
      expect(await store.getPlanRun(reservedPlanRunId!)).toBeUndefined();
      deadlines.fireLatest();
      await expect(pending).rejects.toMatchObject({
        code: "failed_precondition",
        details: { reason: "capsule_plan_creation_timeout", stage: "plan_run_create", reservedPlanRunId },
      });
      release.resolve();
      await stored.promise;
      expect((await store.getPlanRun(reservedPlanRunId!))?.status).toBe("queued");
      expect(runner.planJobs).toHaveLength(before);
      await controller.cancelRun(reservedPlanRunId!);
    } finally {
      store.preparePlanRun = prepare;
      deadlines.restore();
      release.resolve();
    }
  }
  const routed = await request({ destroyProviderConnectionReplacements: selection });
  expect(routed!.status).toBe(201);
  const routedBody = await routed!.json() as { run: Run };
  expect(routedBody.run.type).toBe("destroy_plan");
  expect(routedBody.run.capsuleId).toBe(seeded.capsule.id);
  expect(routeDispatches).toBe(originalStatus === "verified" ? 4 : 5);
  const destroy = await controller.getPlanRun(routedBody.run.id);
  expect(destroy.planRun.createdBy).toBe(seeded.workspace.ownerUserId);
  const repeated = await controller.createCapsuleDestroyPlan(seeded.capsule.id, { actor: seeded.workspace.ownerUserId }, {
    planRunId: destroy.planRun.id, destroyProviderConnectionReplacements: selection,
  });
  expect(repeated.planRun.id).toBe(destroy.planRun.id);
  await noDispatch(() => controller.createCapsuleDestroyPlan(seeded.capsule.id, { actor: seeded.workspace.ownerUserId }, {
    planRunId: destroy.planRun.id, destroyProviderConnectionReplacements: [{ connectionId: old.id, replacementConnectionId: laterReplacement.id }],
  }), PlanRunPreparationConflictError);
  expect(destroy.planRun.status).toBe("waiting_approval");
  expect(destroy.planRun.operation).toBe("destroy");
  expect(destroy.planRun.sourceSnapshotId).toBe(appliedPlanBefore!.sourceSnapshotId);
  expect(destroy.planRun.baseStateGeneration).toBe(capsuleBefore.currentStateGeneration);
  expect(destroy.planRun.variablesDigest).toBe(appliedPlanBefore!.variablesDigest);
  expect(await store.getProviderBindingSetByCapsule(seeded.capsule.id, seeded.capsule.environment)).toEqual(bindingBefore);
  expect(await store.getInstallConfig(capsuleBefore.installConfigId)).toEqual(configBefore);
  expect(await store.getStateVersion(capsuleBefore.currentStateVersionId!)).toEqual(stateBefore);
  expect(await store.getPlanRun(created.planRun.id)).toEqual(appliedPlanBefore);
  expect((await store.getCapsule(seeded.capsule.id))!.uninstall).toEqual(capsuleBefore.uninstall);
  expect(runner.destroyJobs).toHaveLength(0);
  expect(mintIds.at(-1)).toEqual([replacement.id]);
  await controller.approveRun(destroy.planRun.id);
  // Current authority is re-read at Apply too, after the reviewed Plan exists.
  for (const [row, reason] of [[{ ...foreign, id: replacement.id }, "destroy_connection_recovery_unproven"], [{ ...replacement, status: "revoked" as const }, "provider_connection_not_ready"]] as const) {
    await store.putConnection(row);
    const before = runner.destroyJobs.length; const mints = mintIds.length;
    await expect(controller.createApplyRun({ planRunId: destroy.planRun.id, expected: applyExpectedGuardFromPlanRun(destroy.planRun) })).rejects.toMatchObject({ code: "failed_precondition", details: { reason } });
    expect(runner.destroyJobs).toHaveLength(before); expect(mintIds).toHaveLength(mints);
  }
  await store.putConnection(replacement);
  const destroyed = await controller.createApplyRun({ planRunId: destroy.planRun.id, expected: applyExpectedGuardFromPlanRun(destroy.planRun) });
  expect(destroyed.applyRun.status).toBe("succeeded");
  expect(runner.destroyJobs).toHaveLength(1);
  expect(mintIds.at(-1)).toEqual([replacement.id]);
  expect(await store.getProviderBindingSetByCapsule(seeded.capsule.id, seeded.capsule.environment)).toEqual(bindingBefore);
  expect(await store.getInstallConfig(capsuleBefore.installConfigId)).toEqual(configBefore);
  expect(await store.getConnection(old.id)).toEqual(originalBeforeRecovery);
  expect(retiredBindings).toEqual([[replacement.id]]);
});

test.each(["1", "2", "2-selective", "2-conflict", "2-restore-original", "1-original", "1-original-repeat", "1-revoked-effective", "1-revoked-effective-oauth"] as const)("destroy recovery resolves %s bindings again after a failed apply persists partial state", async (variant) => {
  const selective = variant === "2-selective";
  const conflictingAlias = variant === "2-conflict";
  const repeatOriginal = variant === "1-original-repeat";
  const restoreOneOriginal = variant === "2-restore-original";
  const useOriginal = variant === "1-original" || repeatOriginal;
  const projectedOAuth = variant === "1-revoked-effective-oauth";
  const revokedEffective = variant === "1-revoked-effective" || projectedOAuth;
  const ownerScoped = useOriginal || revokedEffective || restoreOneOriginal;
  const bindingCount = variant === "2" || selective || conflictingAlias || restoreOneOriginal ? 2 : 1;
  const { StaticSecretConnectionVault } = await import("../../../../core/adapters/vault/mod.ts");
  const { PartitionedSecretBoundaryCrypto } = await import("../../../../core/adapters/secret-store/memory.ts");
  const { REFERENCE_CREDENTIAL_RECIPE_COMPOSITION } = await import("../../../../providers/registry.ts");
  const { cloudflareOAuthValues } = await import("../../../../providers/cloudflare/oauth.ts");
  const store = new InMemoryOpenTofuControlStore();
  const seeded = await seedRunnableCapsuleModel(store, { environment: "preview", installConfig: oidcMaterializedInstallConfig() });
  const { InMemoryAppOwnershipStore } = await import("../../../../core/domains/app-ownership/store.ts");
  const { InMemoryAppMintLeaseStore } = await import("../../../../core/domains/app-authorization/mint-leases.ts");
  const appOwnership = new InMemoryAppOwnershipStore(store);
  const ownership = {
    capsuleId: seeded.capsule.id,
    ownerAccountId: seeded.workspace.ownerUserId!,
    ownershipEpoch: 1,
    managementState: "active" as const,
    managementEpoch: 1,
    storageRoot: `apps/${seeded.capsule.id}`,
  };
  const actorContext = ownerScoped ? { actor: ownership.ownerAccountId } : {};
  let sequence = 0;
  const vault = new StaticSecretConnectionVault({
    store,
    crypto: new PartitionedSecretBoundaryCrypto({ globalPassphrase: "synthetic-destroy-reconnect-fixture-passphrase" }),
    now: () => new Date("2026-11-18T07:00:00Z"),
    newId: () => `conn_partial_rotation_${++sequence}`,
    credentialRecipeResolver: id => REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes.find(recipe => recipe.id === id),
    credentialDrivers: REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipeDrivers,
    ...(ownerScoped ? {
      appOwnership,
      appAccessResolver: appOwnership,
      appMintLeases: new InMemoryAppMintLeaseStore(store),
    } : {}),
    fetch: async input => {
      const account = /\/accounts\/([a-f0-9]{32})/.exec(input)?.[1];
      return Response.json({ success: true, result: input.endsWith("/workers/subdomain") ? { subdomain: "synthetic-team" } : account ? { id: account } : { status: "active" } });
    },
  });
  const register = async (
    accountId = "0123456789abcdef0123456789abcdef",
    token = `synthetic-fixture-token-${sequence}`,
    tokenOnly = false,
    oauth = false,
  ) => {
    const owner = revokedEffective ? ownership.ownerAccountId : null;
    const row = await vault.register({
      ...(revokedEffective ? { scope: "personal" as const } : { workspaceId: seeded.workspace.id }),
      provider: FIXTURE_CLOUDFLARE_PROVIDER,
      credentialRecipe: { id: "cloudflare", authMode: oauth ? "oauth" : "api_token", secretPartition: "provider-credentials" },
      ...(oauth ? { materialization: "oauth" as const } : {}),
      values: oauth ? cloudflareOAuthValues({
        tokenResponse: { access_token: token, expires_in: 86_400 },
        clientId: "fixture-cloudflare-client",
        now: Date.parse("2026-11-18T07:00:00Z"),
      }) : { CLOUDFLARE_API_TOKEN: token, ...(tokenOnly ? {} : { CLOUDFLARE_ACCOUNT_ID: accountId }) },
      ...(oauth || tokenOnly ? { scopeHints: { providerSettings: { accountId } } } : {}),
    }, undefined, owner);
    expect((await vault.test(row.id, undefined, owner)).status).toBe("verified");
    return (await store.getConnection(row.id))!;
  };
  const original = await register(undefined, "synthetic-original-token", revokedEffective && !projectedOAuth);
  const sharedReplacementToken = selective ? "synthetic-shared-replacement-token" : undefined;
  const differentToken = "synthetic-distinct-same-account-key";
  const firstReplacement = await register(undefined, sharedReplacementToken, revokedEffective, projectedOAuth);
  const nextReplacement = await register(undefined, conflictingAlias ? differentToken : sharedReplacementToken);
  const foreign = await register("fedcba9876543210fedcba9876543210");
  const originalBinding = (await store.getProviderBindingSetByCapsule(seeded.capsule.id, seeded.capsule.environment))!;
  const bindings = originalBinding.bindings.map(binding => ({ ...binding, connectionId: original.id }));
  if (bindingCount === 2) {
    // The two stored IDs refer to aliases on the same verified account.
    // Their initial process environment agrees, as does the shared replacement.
    const sibling = await register(undefined, "synthetic-original-token");
    bindings.push({ ...bindings[0]!, connectionId: sibling.id, childAlias: "zone", rootAlias: "zone" });
    const reportId = "caprep_destroy_shared_connection";
    const cloudflare = { source: FIXTURE_CLOUDFLARE_PROVIDER, moduleLocalName: "cloudflare" };
    await store.putCapsuleCompatibilityReport({
      id: reportId,
      sourceId: seeded.source.id,
      sourceSnapshotId: seeded.snapshot.id,
      modulePath: ".",
      level: "ready",
      findings: [],
      providerPackages: [{ source: FIXTURE_CLOUDFLARE_PROVIDER, allowed: true }],
      rootProviderRequirements: [cloudflare, { ...cloudflare, childAlias: "zone" }],
      resources: [],
      dataSources: [],
      provisioners: [],
      createdAt: seeded.capsule.createdAt,
    });
    await store.putCapsule({
      ...(await store.getCapsule(seeded.capsule.id))!,
      compatibilityStatus: "ready",
      compatibilityReportId: reportId,
    });
  }
  await transitionProviderBindingSetForFixture(store, { ...originalBinding, bindings });
  const replacementsFor = (replacementConnectionId: string) =>
    bindings.map(({ connectionId }) => ({ connectionId, replacementConnectionId }));
  const bindingBefore = await store.getProviderBindingSetByCapsule(seeded.capsule.id, seeded.capsule.environment);
  const mints: { alias?: string; connectionId: string }[][] = [];
  const mint = vault.mintForCapsuleProviderBindings.bind(vault);
  const expectedMint = (connectionId: string) => bindings.map(({ rootAlias: alias }) => ({ alias, connectionId }));
  vault.mintForCapsuleProviderBindings = async (...args) => {
    mints.push(args[1].map(({ alias, connectionId }) => ({ alias, connectionId })));
    return await mint(...args);
  };
  const runner = recordingRunner();
  let failuresRemaining = repeatOriginal ? 2 : 1;
  runner.destroy = job => {
    runner.destroyJobs.push(job);
    if (failuresRemaining > 0) {
      failuresRemaining -= 1;
      return Promise.resolve({
        providerExecutionFailure: {
          kind: "provider_execution_failed",
          statePersistence: "persisted",
          errorCode: "apply_failed",
        },
        stateDigest: STATE_DIGEST,
        providerInstallation: providerInstallationForMutation(job.planRun.requiredProviders),
        executionEvidence: fixtureExecutionEvidence(job, "destroy", { outcome: "provider_failed_state_persisted" }),
        diagnostics: [{ severity: "error", code: "apply_failed", message: "provider destroy partially failed" }],
      });
    }
    return Promise.resolve({
      stateDigest: STATE_DIGEST,
      providerInstallation: providerInstallationForMutation(job.planRun.requiredProviders),
      executionEvidence: fixtureExecutionEvidence(job, "destroy"),
    });
  };
  const retiredBindings: string[][] = [];
  const moduleVariableMaterializer: CapsuleModuleVariableMaterializer = {
    ...fixtureAuthorityBoundModuleVariableMaterializer(),
    async retire(input) { retiredBindings.push(input.resolvedProviderBindings.map(entry => entry.connection.id)); },
  };
  if (ownerScoped) expect(await appOwnership.initializeOwnershipIfMissing(ownership)).toBe(true);
  const controller = controllerWith(store, runner, {
    vault,
    moduleVariableMaterializer,
    ...(ownerScoped ? { appOwnership } : {}),
  });
  const initialPlan = await controller.createCapsulePlan(seeded.capsule.id, actorContext);
  expect(initialPlan.planRun.status, JSON.stringify(initialPlan.planRun.diagnostics)).toBe("succeeded");
  const initialApply = await controller.createApplyRun({
    planRunId: initialPlan.planRun.id,
    expected: applyExpectedGuardFromPlanRun(initialPlan.planRun),
  }, actorContext);
  expect(initialApply.applyRun.status).toBe("succeeded");

  const { CapsulesService } = await import("../../../../core/domains/capsules/mod.ts");
  const capsules = new CapsulesService({ store, now: () => new Date("2026-11-18T07:00:00Z") });
  const scheduled = await capsules.scheduleCapsuleUninstall(seeded.capsule.id, { requester: { subject: seeded.workspace.ownerUserId } });
  await capsules.advanceCapsuleUninstall(seeded.capsule.id, { uninstallId: scheduled.uninstall!.id, revision: scheduled.uninstall!.revision }, { blockedReason: "destroy_plan_refused" });

  const firstRecovery = await controller.createCapsuleDestroyPlan(seeded.capsule.id, actorContext, {
    destroyProviderConnectionReplacements: replacementsFor(firstReplacement.id),
  });
  expect(firstRecovery.planRun.resolvedProviderBindingsDigest).toBeDefined();
  expect(mints.at(-1)).toEqual(expectedMint(firstReplacement.id));
  await controller.approveRun(firstRecovery.planRun.id, { approvedBy: actorContext.actor });
  const partial = await controller.createApplyRun({
    planRunId: firstRecovery.planRun.id,
    expected: applyExpectedGuardFromPlanRun(firstRecovery.planRun),
  }, actorContext);
  expect(partial.applyRun.status).toBe("failed");
  expect(partial.applyRun.operation).toBe("destroy");
  expect(mints.at(-1)).toEqual(expectedMint(firstReplacement.id));
  const partialState = await store.getStateVersion(partial.applyRun.stateVersionId!);
  expect(partialState).toMatchObject({
    capsuleId: seeded.capsule.id,
    generation: 2,
    digest: STATE_DIGEST,
    createdByRunId: partial.applyRun.id,
  });
  expect(partial.capsule).toMatchObject({
    status: "error",
    currentStateGeneration: 2,
    currentStateVersionId: partialState!.id,
  });
  expect((await store.getPlanRun(firstRecovery.planRun.id))?.resolvedProviderBindingsDigest)
    .toBe(firstRecovery.planRun.resolvedProviderBindingsDigest);
  if (selective) {
    expect((await store.getPlanRun(firstRecovery.planRun.id))?.destroyConnectionRecovery?.replacements)
      .toEqual(replacementsFor(firstReplacement.id));
  }

  if (useOriginal || restoreOneOriginal) {
    const owner = { ...ownership, role: "owner" as const };
    const beforeRead = { plans: runner.planJobs.length, destroys: runner.destroyJobs.length, mints: mints.length };
    const originalIds = bindings.map(({ connectionId }) => connectionId);
    await store.putConnection({ ...original, status: "revoked" });
    expect(await controller.listCapsuleAppliedDestroyConnectionIds(partial.capsule, owner)).toEqual({
      requiredConnectionIds: originalIds,
      recoveryConnectionIds: originalIds,
      unavailableRecoveryConnectionIds: [],
      restorableOriginalConnectionIds: originalIds,
    });
    await store.putConnection(original);
    if (restoreOneOriginal) {
      const workspace = (await store.getWorkspace(seeded.workspace.id))!;
      await store.putWorkspace({
        ...workspace,
        policy: {
          ...workspace.policy,
          providerCredentials: {
            ...workspace.policy?.providerCredentials,
            forbiddenConnectionIds: [firstReplacement.id],
          },
        },
      });
      expect(await controller.listCapsuleAppliedDestroyConnectionIds(partial.capsule, owner))
        .toMatchObject({ unavailableRecoveryConnectionIds: originalIds });
      await store.putWorkspace(workspace);
    }
    await store.putConnection({ ...firstReplacement, status: "revoked" });
    expect(await controller.listCapsuleAppliedDestroyConnectionIds(partial.capsule, owner)).toEqual({
      requiredConnectionIds: originalIds,
      recoveryConnectionIds: originalIds,
      unavailableRecoveryConnectionIds: originalIds,
      restorableOriginalConnectionIds: originalIds,
    });
    expect(await controller.listCapsuleAppliedDestroyConnectionIds(partial.capsule, {
      ...owner,
      ownershipEpoch: owner.ownershipEpoch + 1,
    })).toEqual({ requiredConnectionIds: originalIds, recoveryConnectionIds: originalIds });
    expect({ plans: runner.planJobs.length, destroys: runner.destroyJobs.length, mints: mints.length }).toEqual(beforeRead);

    const { handleCapsules } = await import("../../../../accounts/service/src/control/capsules.ts");
    const { InMemoryAccountsStore } = await import("../../../../accounts/service/src/store.ts");
    const { controllerErrorResponse } = await import("../../../../accounts/service/src/control/shared.ts");
    const accountsStore = new InMemoryAccountsStore();
    type Operations = import("../../../../accounts/service/src/control-operations.ts").ControlPlaneOperations;
    const operations = {
      capsules: { getCapsule: async () => (await store.getCapsule(seeded.capsule.id))! },
      workspaces: { captureManagementAuthority: () => store.getWorkspaceManagement(seeded.workspace.id) },
      appOwnership,
      appAccess: { resolveAppAccess: async (account: string) => ({
        ...ownership, role: account === ownership.ownerAccountId ? "owner" : "member",
      }) },
      createCapsuleDestroyPlan: (id: string, options?: Parameters<Operations["createCapsuleDestroyPlan"]>[1]) =>
        controller.createCapsuleDestroyPlan(id, {
          actor: options?.actor, actorOwnershipEpoch: options?.actorOwnershipEpoch,
        }, {
          destroyProviderConnectionReplacements: options?.destroyProviderConnectionReplacements,
          idempotencyKey: options?.idempotencyKey,
        }),
      getRun: (id: string) => controller.getRun(id),
      getRunCost: async () => undefined,
    } as unknown as Operations;
    const startReview = async (actor = ownership.ownerAccountId, explicit = restoreOneOriginal, key?: string) => {
      const segments = ["capsules", seeded.capsule.id];
      const base = `https://fixture.invalid/api/v1/capsules/${seeded.capsule.id}`;
      if (explicit) segments.push("destroy-plan");
      const request = explicit ? new Request(base + "/destroy-plan", {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ destroyProviderConnectionReplacements: replacementsFor(original.id) }),
      }) : new Request(base + "?immediate=true", {
        method: "DELETE",
        ...(key ? { headers: { "idempotency-key": key } } : {}),
      });
      return (await handleCapsules({
        request, url: new URL(request.url), operations, store: accountsStore,
        session: { subject: actor, credential: "session", uninstallRequester: { subject: actor } },
      }, segments, request.method).catch(controllerErrorResponse))!;
    };
    const beforeRetry = { plans: runner.planJobs.length, destroys: runner.destroyJobs.length, mints: mints.length };
    expect((await startReview("fixture-app-member")).status).toBe(403);
    await expect(controller.createCapsuleDestroyPlan(seeded.capsule.id, {
      actor: ownership.ownerAccountId,
      actorOwnershipEpoch: ownership.ownershipEpoch + 1,
    })).rejects.toMatchObject({ details: { reason: "app_owner_changed" } });
    if (restoreOneOriginal) {
      const sibling = (await store.getConnection(bindings[1]!.connectionId))!;
      await store.putConnection({ ...sibling, status: "revoked" });
      expect((await startReview(ownership.ownerAccountId, false)).status).toBe(409);
    }
    await store.putApplyRun({ ...partial.applyRun, executionEvidence: undefined });
    expect(await controller.listCapsuleAppliedDestroyConnectionIds(partial.capsule, owner)).not
      .toHaveProperty("restorableOriginalConnectionIds");
    const withoutReceipt = await startReview();
    expect(withoutReceipt.status).toBe(409);
    expect(await withoutReceipt.json()).toMatchObject({ error: { details: { reason: "destroy_connection_recovery_unproven" } } });
    await store.putApplyRun(partial.applyRun);
    await store.putConnection({ ...foreign, id: original.id });
    expect((await startReview()).status).toBe(409);
    await store.putConnection(original);
    expect({ plans: runner.planJobs.length, destroys: runner.destroyJobs.length, mints: mints.length }).toEqual(beforeRetry);

    const finalBaseGeneration = repeatOriginal ? 3 : 2;
    for (let generation = 2; generation <= finalBaseGeneration; generation += 1) {
      const key = `retained-state-uninstall-${generation}`;
      const requested = await startReview(ownership.ownerAccountId, restoreOneOriginal, key);
      expect(requested.status).toBe(restoreOneOriginal ? 201 : 202);
      const { run } = await requested.json() as { run: Run };
      const { planRun: retry } = await controller.getPlanRun(run.id);
      expect(retry.status).toBe("waiting_approval");
      expect(retry.baseStateGeneration).toBe(generation);
      expect(retry.destroyConnectionRecovery?.replacements).toEqual(replacementsFor(original.id));
      expect(mints.at(-1)).toEqual(expectedMint(original.id));
      expect(runner.destroyJobs).toHaveLength(generation - 1);
      if (!restoreOneOriginal) {
        const retryRequest = await startReview(ownership.ownerAccountId, false, key);
        expect(retryRequest.status).toBe(202);
        expect((await retryRequest.json() as { run: Run }).run.id).toBe(run.id);
        await expect(controller.createCapsuleDestroyPlan(seeded.capsule.id, {
          ...actorContext, actorOwnershipEpoch: ownership.ownershipEpoch + 1,
        }, { idempotencyKey: key })).rejects.toMatchObject({ details: { reason: "app_owner_changed" } });
        expect(mints.at(-1)).toEqual(expectedMint(original.id));
        expect(runner.destroyJobs).toHaveLength(generation - 1);
      }
      await controller.approveRun(retry.id, { approvedBy: ownership.ownerAccountId });

      const result = await controller.createApplyRun({
        planRunId: retry.id,
        expected: applyExpectedGuardFromPlanRun(retry),
      }, actorContext);
      const last = generation === finalBaseGeneration;
      expect(result.applyRun.status).toBe(last ? "succeeded" : "failed");
      expect(result.capsule.status).toBe(last ? "destroyed" : "error");
      expect(mints.at(-1)).toEqual(expectedMint(original.id));
    }
    expect(runner.destroyJobs).toHaveLength(finalBaseGeneration);
    expect(retiredBindings).toEqual([bindings.map(() => original.id)]);
    expect(await store.getProviderBindingSetByCapsule(seeded.capsule.id, seeded.capsule.environment)).toEqual(bindingBefore);
    return;
  }

  const nextSelection = selective
    ? [replacementsFor(nextReplacement.id)[1]!]
    : replacementsFor(nextReplacement.id);
  const effectiveNextSelection = selective
    ? [replacementsFor(firstReplacement.id)[0]!, nextSelection[0]!]
    : nextSelection;
  const expectedNextMint = selective
    ? bindings.map(({ rootAlias: alias }, index) => ({
        alias, connectionId: index === 0 ? firstReplacement.id : nextReplacement.id,
      }))
    : expectedMint(nextReplacement.id);
  const planCount = runner.planJobs.length;
  const destroyCount = runner.destroyJobs.length;
  const mintCount = mints.length;
  await store.putConnection({ ...foreign, id: nextReplacement.id });
  await expect(controller.createCapsuleDestroyPlan(seeded.capsule.id, actorContext, {
    destroyProviderConnectionReplacements: nextSelection,
  })).rejects.toMatchObject({ code: "failed_precondition", details: { reason: "destroy_connection_recovery_unproven" } });
  expect(runner.planJobs).toHaveLength(planCount);
  expect(runner.destroyJobs).toHaveLength(destroyCount);
  expect(mints).toHaveLength(mintCount);

  await store.putConnection(nextReplacement);
  if (bindingCount === 2) {
    const mixedSelection = selective
      ? [{ ...nextSelection[0]!, replacementConnectionId: foreign.id }]
      : [nextSelection[0]!, { ...nextSelection[1]!, replacementConnectionId: foreign.id }];
    await expect(controller.createCapsuleDestroyPlan(seeded.capsule.id, actorContext, {
      destroyProviderConnectionReplacements: mixedSelection,
    })).rejects.toMatchObject({ code: "failed_precondition", details: { reason: "destroy_connection_recovery_unproven" } });
    expect(runner.planJobs).toHaveLength(planCount);
    expect(runner.destroyJobs).toHaveLength(destroyCount);
    expect(mints).toHaveLength(mintCount);
  }
  if (selective) {
    // The omitted original is retired. Keeping its effective replacement is
    // required even when that original credential is no longer usable.
    await store.putConnection({ ...original, status: "revoked" });
    const getConnection = store.getConnection.bind(store);
    store.getConnection = async (id) => id === firstReplacement.id ? undefined : getConnection(id);
    try {
      await expect(controller.createCapsuleDestroyPlan(seeded.capsule.id, actorContext, {
        destroyProviderConnectionReplacements: nextSelection,
      })).rejects.toMatchObject({ code: "failed_precondition", details: { reason: "provider_connection_not_ready" } });
    } finally {
      store.getConnection = getConnection;
    }
    await expect(controller.createCapsuleDestroyPlan(seeded.capsule.id, actorContext, {
      destroyProviderConnectionReplacements: [{ ...nextSelection[0]!, replacementConnectionId: "conn_unknown_replacement" }],
    })).rejects.toMatchObject({ code: "not_found", details: { reason: "provider_connection_setup_required" } });
    await store.putConnection({ ...firstReplacement, status: "revoked" });
    await expect(controller.createCapsuleDestroyPlan(seeded.capsule.id, actorContext, {
      destroyProviderConnectionReplacements: nextSelection,
    })).rejects.toMatchObject({ code: "failed_precondition", details: { reason: "provider_connection_not_ready" } });
    expect(runner.planJobs).toHaveLength(planCount);
    expect(runner.destroyJobs).toHaveLength(destroyCount);
    expect(mints).toHaveLength(mintCount);
    await store.putConnection(firstReplacement);
  }

  if (conflictingAlias) {
    const conflict = await controller.createCapsuleDestroyPlan(seeded.capsule.id, actorContext, {
      destroyProviderConnectionReplacements: [nextSelection[1]!],
    });
    const conflictRun = await controller.getRun(conflict.planRun.id);
    expect(conflictRun).toMatchObject({ status: "failed", errorCode: "provider_credential_env_conflict" });
    expect(JSON.stringify(conflictRun)).not.toContain(differentToken);
    expect(await store.listCredentialMintEventsForRun(conflict.planRun.id)).toEqual([]);
    expect(mints).toHaveLength(mintCount + 1);
    expect(runner.planJobs).toHaveLength(planCount);
    expect(runner.destroyJobs).toHaveLength(destroyCount);
    expect((await store.getCapsule(seeded.capsule.id))?.currentStateVersionId).toBe(partialState!.id);
  }
  if (revokedEffective) {
    expect(firstReplacement.envNames).toEqual(["CLOUDFLARE_API_TOKEN"]);
    expect(nextReplacement.envNames).toEqual(["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]);
    expect(firstRecovery.planRun.destroyConnectionRecovery?.credentialDelivery).toEqual(
      projectedOAuth ? [{ connectionId: original.id, envNames: original.envNames }] : undefined,
    );
    expect(await vault.revoke(firstReplacement.id, undefined, ownership.ownerAccountId)).toBe(true);
    expect(await store.getConnection(firstReplacement.id)).toBeUndefined();
    expect(await store.listCredentialMintEventsForRun(partial.applyRun.id)).toEqual([
      expect.objectContaining({
        runId: partial.applyRun.id, phase: "destroy", connectionId: firstReplacement.id,
        connectionOwnerAccountId: ownership.ownerAccountId, actorAccountId: ownership.ownerAccountId,
        ownershipEpoch: ownership.ownershipEpoch,
      }),
    ]);

    expect((await store.getPlanRun(firstRecovery.planRun.id))?.approval)
      .toMatchObject({ approvedBy: ownership.ownerAccountId });
    expect(partial.applyRun.providerResolutions).toEqual([
      expect.objectContaining({
        connectionId: firstReplacement.id, status: "resolved_provider_connection",
        evidence: expect.objectContaining({ requiredEnvNames: ["CLOUDFLARE_API_TOKEN"] }),
      }),
    ]);
    const readMintEvents = store.listCredentialMintEventsForRun.bind(store);
    const assertUnproven = async () => {
      await expect(controller.createCapsuleDestroyPlan(seeded.capsule.id, actorContext, {
        destroyProviderConnectionReplacements: nextSelection,
      })).rejects.toMatchObject({
        code: "failed_precondition", details: { reason: "destroy_connection_recovery_unproven" },
      });
      expect(runner.planJobs).toHaveLength(planCount);
      expect(runner.destroyJobs).toHaveLength(destroyCount);
      expect(mints).toHaveLength(mintCount);
    };
    await store.putApplyRun({ ...partial.applyRun, executionEvidence: undefined });
    await assertUnproven();
    await store.putApplyRun(partial.applyRun);
    store.listCredentialMintEventsForRun = async (runId) =>
      (await readMintEvents(runId)).map(event => ({ ...event, ownershipEpoch: ownership.ownershipEpoch + 1 }));
    await assertUnproven();
    store.listCredentialMintEventsForRun = readMintEvents;
    await store.putConnection({ ...foreign, id: nextReplacement.id });
    await assertUnproven();
    await store.putConnection(nextReplacement);
  }

  const mintCountBeforeRetry = mints.length;
  const secondRecovery = await controller.createCapsuleDestroyPlan(seeded.capsule.id, actorContext, {
    destroyProviderConnectionReplacements: nextSelection,
  });
  expect(secondRecovery.planRun.status).toBe("waiting_approval");
  expect(secondRecovery.planRun.operation).toBe("destroy");
  expect(secondRecovery.planRun.baseStateGeneration).toBe(2);
  expect(secondRecovery.planRun.destroyConnectionRecovery).toMatchObject({
    appliedPlanRunId: firstRecovery.planRun.id,
    replacements: effectiveNextSelection,
  });
  expect(mints.at(-1)).toEqual(expectedNextMint);
  if (revokedEffective) {
    expect(secondRecovery.planRun.destroyConnectionRecovery?.credentialDelivery).toEqual([
      { connectionId: original.id, envNames: original.envNames },
    ]);
  }
  expect(await store.getProviderBindingSetByCapsule(seeded.capsule.id, seeded.capsule.environment)).toEqual(bindingBefore);
  await controller.approveRun(secondRecovery.planRun.id, { approvedBy: actorContext.actor });
  const safetyProbeId = "apply_partial_rotation_receipt_probe";
  const safetyProbe: ApplyRun = {
    ...partial.applyRun,
    id: safetyProbeId,
    planRunId: secondRecovery.planRun.id,
    status: "running",
    expected: applyExpectedGuardFromPlanRun(secondRecovery.planRun),
    stateVersionId: undefined,
    executionEvidence: undefined,
  };
  let omitPriorExecutionEvidence = false;
  const safetyLedger = {
    getCapsuleRuntimeSafety: async (_capsuleId: string, options?: { readonly excludeRunId?: string }) =>
      options?.excludeRunId === safetyProbeId
        ? { phase: "unknown" as const, runId: partial.applyRun.id, runType: "destroy_apply" as const }
        : { phase: "terminating" as const, runId: safetyProbeId, runType: "destroy_apply" as const },
    getApplyRun: async (id: string) => id === safetyProbeId
      ? safetyProbe
      : id === partial.applyRun.id
        ? {
            ...partial.applyRun,
            ...(omitPriorExecutionEvidence ? { executionEvidence: undefined } : {}),
          }
        : await store.getApplyRun(id),
    getPlanRun: store.getPlanRun.bind(store),
    getStateVersion: store.getStateVersion.bind(store),
  } as unknown as CapsuleRunCredentialLedger;
  const safetyInput = {
    capsule: (await store.getCapsule(seeded.capsule.id))!,
    runId: safetyProbeId,
    phase: "destroy",
    planOperation: "destroy",
    plannedCapsuleStateVersionId: partialState!.id,
  } as const;
  const destroyCountBeforeReceiptProbe = runner.destroyJobs.length;
  expect(await capsuleRunRuntimeSafetyMatches(safetyLedger, safetyInput)).toBe(true);
  omitPriorExecutionEvidence = true;
  expect(await capsuleRunRuntimeSafetyMatches(safetyLedger, safetyInput)).toBe(false);
  expect(runner.destroyJobs).toHaveLength(destroyCountBeforeReceiptProbe);
  expect(mints).toHaveLength(mintCountBeforeRetry + 1);
  const applyRequest = {
    planRunId: secondRecovery.planRun.id,
    expected: applyExpectedGuardFromPlanRun(secondRecovery.planRun),
  };
  if (revokedEffective) {
    await store.putApplyRun({ ...partial.applyRun, executionEvidence: undefined });
    await expect(controller.createApplyRun(applyRequest, actorContext)).rejects.toMatchObject({
      code: "failed_precondition", details: { reason: "destroy_connection_recovery_unproven" },
    });
    expect(runner.destroyJobs).toHaveLength(destroyCount);
    expect(mints).toHaveLength(mintCountBeforeRetry + 1);
    await store.putApplyRun(partial.applyRun);
  }
  const completed = await controller.createApplyRun(applyRequest, actorContext);
  expect(completed.applyRun.status).toBe("succeeded");
  expect(completed.capsule.status).toBe("destroyed");
  expect(runner.destroyJobs).toHaveLength(2);
  expect(mints.at(-1)).toEqual(expectedNextMint);
  expect(retiredBindings).toEqual([expectedNextMint.map(({ connectionId }) => connectionId)]);
  expect(await store.getProviderBindingSetByCapsule(seeded.capsule.id, seeded.capsule.environment)).toEqual(bindingBefore);
});

test("initial create with an indeterminate dispatched Apply atomically remains unknown in Capsule error", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  runner.apply = async job => {
    runner.applyJobs.push(job);
    throw new OpenTofuRunnerExecutionError("original mutation result is unavailable", {
      reason: "runner_mutation_indeterminate",
    });
  };
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, runner);
  const { planRun } = await controller.createCapsulePlan("cap_fixture1");
  expect(planRun.operation).toBe("create");
  const response = await controller.createApplyRun({
    planRunId: planRun.id,
    expected: applyExpectedGuardFromPlanRun(planRun),
  });
  const failed = (await store.getApplyRun(response.applyRun.id))!;
  expect(failed.status).toBe("failed");
  expect(failed.diagnostics).toContainEqual(expect.objectContaining({ code: "runner_mutation_indeterminate" }));
  expect(failed.executionEvidence).toBeUndefined();
  expect(failed.stateVersionId).toBeUndefined();
  expect(failed.outputId).toBeUndefined();
  const failure = failed.auditEvents.find(event => event.type === "apply.failed");
  expect(failure?.data?.providerDispatched).toBe(true);
  expect(failure?.data).not.toHaveProperty("providerApplySucceeded");
  expect(failure?.data).not.toHaveProperty("statePersistence");
  expect(await store.getCapsuleRuntimeSafety("cap_fixture1")).toMatchObject({ phase: "unknown", runId: failed.id });
  expect(await store.getCapsule("cap_fixture1")).toMatchObject({ status: "error", currentStateGeneration: 0 });
  expect((await store.getCapsule("cap_fixture1"))?.currentStateVersionId).toBeUndefined();
  expect((await store.getCapsule("cap_fixture1"))?.currentOutputId).toBeUndefined();
  expect(await store.getPlanRun(planRun.id)).toMatchObject({ appliedApplyRunId: failed.id });
  const replay = await controller.createApplyRun({ planRunId: planRun.id, expected: applyExpectedGuardFromPlanRun(planRun) });
  expect(replay.applyRun.id).toBe(failed.id);
  expect(replay.applyRun.status).toBe("failed");
  const retry = await controller.createCapsulePlan("cap_fixture1");
  expect(retry.planRun.status).toBe("succeeded");
  const denied = await controller.createApplyRun({ planRunId: retry.planRun.id, expected: applyExpectedGuardFromPlanRun(retry.planRun) });
  expect(denied.applyRun.status).toBe("failed");
  expect(denied.applyRun.diagnostics).toContainEqual(expect.objectContaining({ code: "runtime_safety_mismatch" }));
  expect(runner.applyJobs).toHaveLength(1);
  expect(runner.planJobs).toHaveLength(2);
});

test("initial unknown projection reads or commit response loss preserve the original failed Run", async () => {
  for (const phase of ["read", "before-commit", "after-commit"] as const) {
    const store = new InMemoryOpenTofuControlStore();
    const runner = recordingRunner();
    await seedRunnableCapsuleModel(store, { environment: "preview" });
    const controller = controllerWith(store, runner);
    const { planRun } = await controller.createCapsulePlan("cap_fixture1");
    const read = store.getCapsuleExecutionAuthorityEpoch.bind(store);
    const commit = store.commitRunState.bind(store);
    runner.apply = async job => {
      runner.applyJobs.push(job);
      if (phase === "read") store.getCapsuleExecutionAuthorityEpoch = async () => { throw new Error("fixture read unavailable"); };
      else store.commitRunState = async input => {
        if (phase === "before-commit") throw new Error("fixture commit unavailable");
        await commit(input);
        throw new Error("fixture committed response lost");
      };
      throw new OpenTofuRunnerExecutionError("original indeterminate result", { reason: "runner_mutation_indeterminate" });
    };
    const response = await controller.createApplyRun({ planRunId: planRun.id, expected: applyExpectedGuardFromPlanRun(planRun) });
    store.getCapsuleExecutionAuthorityEpoch = read;
    const failed = (await store.getApplyRun(response.applyRun.id))!;
    expect(failed.status).toBe("failed");
    expect(failed.diagnostics).toContainEqual(expect.objectContaining({ code: "runner_mutation_indeterminate" }));
    expect(failed.auditEvents.filter(event => event.type === "apply.failed")).toHaveLength(1);
    expect(failed.executionEvidence).toBeUndefined();
    expect(failed.stateVersionId).toBeUndefined();
    expect(failed.outputId).toBeUndefined();
    expect(await store.getCapsule("cap_fixture1")).toMatchObject({ status: phase === "after-commit" ? "error" : "pending", currentStateGeneration: 0 });
    expect(runner.applyJobs).toHaveLength(1);
  }
});

test("indeterminate update preserves the existing generation and output", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, runner);
  const first = await controller.createCapsulePlan("cap_fixture1");
  await controller.createApplyRun({ planRunId: first.planRun.id, expected: applyExpectedGuardFromPlanRun(first.planRun) });
  const original = (await store.getCapsule("cap_fixture1"))!;
  expect(original.currentStateGeneration).toBe(1);
  runner.apply = async job => {
    runner.applyJobs.push(job);
    throw new OpenTofuRunnerExecutionError("unknown update result", { reason: "runner_mutation_indeterminate" });
  };
  const update = await controller.createCapsulePlan("cap_fixture1");
  const failed = await controller.createApplyRun({ planRunId: update.planRun.id, expected: applyExpectedGuardFromPlanRun(update.planRun) });
  expect(failed.applyRun.status).toBe("failed");
  expect(await store.getCapsule("cap_fixture1")).toEqual(original);
  expect((await store.getPlanRun(update.planRun.id))?.appliedApplyRunId).toBeUndefined();
  expect(await store.getCapsuleRuntimeSafety("cap_fixture1")).toMatchObject({ phase: "unknown", runId: failed.applyRun.id });
  expect(runner.applyJobs).toHaveLength(2);
});

test("initial unknown projection respects current authority and a winning Run or Capsule CAS", async () => {
  for (const race of ["epoch", "workspace", "capsule", "lease"] as const) {
    const store = new InMemoryOpenTofuControlStore();
    const runner = recordingRunner();
    await seedRunnableCapsuleModel(store, { environment: "preview" });
    const controller = controllerWith(store, runner);
    const { planRun } = await controller.createCapsulePlan("cap_fixture1");
    const originalCommit = store.commitRunState.bind(store);
    const management = await store.getWorkspaceManagement(planRun.workspaceId);
    runner.apply = async job => {
      runner.applyJobs.push(job);
      if (race === "epoch") store.getCapsuleExecutionAuthorityEpoch = async () => (planRun.capsuleExecutionAuthorityEpoch ?? 1) + 1;
      if (race === "workspace") store.getWorkspaceManagement = async () => ({ ...management!, managementState: "draining" });
      if (race === "capsule" || race === "lease") store.commitRunState = async input => {
        if (race === "capsule") await store.patchCapsule("cap_fixture1", { status: "active", currentStateGeneration: 1, currentStateVersionId: "state_other_winner", currentOutputId: "output_other_winner" });
        else {
          const current = (await store.getApplyRun(job.applyRun.id))!;
          await store.transitionRun({ id: current.id, kind: "apply", expectFrom: ["running"], run: { ...current, status: "cancelled" }, clearLeaseToken: true });
        }
        return await originalCommit(input);
      };
      throw new OpenTofuRunnerExecutionError("unknown original result", { reason: "runner_mutation_indeterminate" });
    };
    const response = await controller.createApplyRun({ planRunId: planRun.id, expected: applyExpectedGuardFromPlanRun(planRun) });
    expect(response.applyRun.status).toBe(race === "lease" ? "cancelled" : "failed");
    expect(await store.getCapsule("cap_fixture1")).toMatchObject({ status: race === "capsule" ? "active" : "pending", currentStateGeneration: race === "capsule" ? 1 : 0 });
    if (race === "capsule") expect((await store.getCapsule("cap_fixture1"))?.currentStateVersionId).toBe("state_other_winner");
    expect((await store.getPlanRun(planRun.id))?.appliedApplyRunId).toBeUndefined();
    expect(runner.applyJobs).toHaveLength(1);
  }
});

test("pre-provider Apply refusal leaves initial Capsule pending and retryable", async () => {
  const store = new InMemoryOpenTofuControlStore();
  const runner = recordingRunner();
  runner.apply = async job => {
    runner.applyJobs.push(job);
    throw new OpenTofuRunnerInfrastructureError("owned fixture has no provider capacity", { reason: "capacity_exhausted" });
  };
  await seedRunnableCapsuleModel(store, { environment: "preview" });
  const controller = controllerWith(store, runner, { enqueueRun: async () => {} });
  const queuedPlan = await controller.createCapsulePlan("cap_fixture1");
  await controller.dispatchQueuedRun({ action: "plan", runId: queuedPlan.planRun.id, workspaceId: queuedPlan.planRun.workspaceId });
  const plan = (await store.getPlanRun(queuedPlan.planRun.id))!;
  const queuedApply = await controller.createApplyRun({ planRunId: plan.id, expected: applyExpectedGuardFromPlanRun(plan) });
  await expect(controller.dispatchQueuedRun({ action: "apply", runId: queuedApply.applyRun.id, workspaceId: queuedApply.applyRun.workspaceId })).rejects.toThrow("retryable_runner_infrastructure_error");
  expect((await store.getApplyRun(queuedApply.applyRun.id))?.status).toBe("queued");
  expect(await store.getCapsule("cap_fixture1")).toMatchObject({ status: "pending", currentStateGeneration: 0 });
  expect((await store.getPlanRun(plan.id))?.appliedApplyRunId).toBeUndefined();
  expect(runner.applyJobs).toHaveLength(1);
});

const destroyKeyRotationCases = [
  { originalAuth: "oauth", replacementAuth: "api_token", originalIncludesAccount: false, revokeBeforePlan: true, name: "Destroy with a revoked Cloudflare OAuth connection requires applied ownership evidence" },
  { originalAuth: "api_token", replacementAuth: "api_token", originalIncludesAccount: false, revokeBeforePlan: true, name: "Destroy with a revoked Cloudflare API-token connection requires applied ownership evidence (token-only original)" },
  { originalAuth: "api_token", replacementAuth: "api_token", originalIncludesAccount: false, revokeBeforePlan: false, name: "Destroy keeps the reviewed replacement key when the original is revoked after approval" },
  { originalAuth: "api_token", replacementAuth: "api_token", originalIncludesAccount: true, revokeBeforePlan: false, name: "Destroy preserves the verified Cloudflare account for a token-only replacement" },
  { originalAuth: "api_token", replacementAuth: "api_token", originalIncludesAccount: true, revokeBeforePlan: true, name: "Destroy recovers the applied Cloudflare account and token layout after revocation" },
  { originalAuth: "api_token", replacementAuth: "oauth", originalIncludesAccount: false, revokeBeforePlan: false, name: "Destroy uses a verified Cloudflare OAuth replacement for an applied token-only key" },
  { originalAuth: "api_token", replacementAuth: "oauth", originalIncludesAccount: true, revokeBeforePlan: false, name: "Destroy preserves the verified Cloudflare account with an OAuth replacement after late revocation" },
  { originalAuth: "api_token", replacementAuth: "oauth", originalIncludesAccount: true, revokeBeforePlan: true, name: "Destroy uses a verified Cloudflare OAuth replacement after revoking the applied two-field key" },
  { originalAuth: "api_token", replacementAuth: "api_token", originalIncludesAccount: true, revokeBeforePlan: true, outputProjectionFailure: true, name: "Destroy recovers a revoked connection after a committed Apply output projection failure" },
] as const;
for (const testCase of destroyKeyRotationCases) test(testCase.name, async () => {
  const { originalAuth, replacementAuth, originalIncludesAccount, revokeBeforePlan } = testCase;
  const outputProjectionFailure = "outputProjectionFailure" in testCase;
  const { StaticSecretConnectionVault } = await import("../../../../core/adapters/vault/mod.ts");
  const { PartitionedSecretBoundaryCrypto } = await import("../../../../core/adapters/secret-store/memory.ts");
  const { REFERENCE_CREDENTIAL_RECIPE_COMPOSITION, referenceCredentialDriversFromEnv } = await import("../../../../providers/registry.ts");
  const { cloudflareOAuthValues } = await import("../../../../providers/cloudflare/oauth.ts");
  const { handleCapsules } = await import("../../../../accounts/service/src/control/capsules.ts");
  const { InMemoryAccountsStore } = await import("../../../../accounts/service/src/store.ts");
  const { controllerErrorResponse } = await import("../../../../accounts/service/src/control/shared.ts");
  const store = new InMemoryOpenTofuControlStore();
  const seeded = await seedRunnableCapsuleModel(store, {
    environment: "preview",
    installConfig: {
      ...oidcMaterializedInstallConfig(),
      ...(outputProjectionFailure ? {
        outputAllowlist: { launch_url: { from: "launch_url", type: "number", required: true } },
      } : {}),
    },
  });
  const { InMemoryAppOwnershipStore } = await import("../../../../core/domains/app-ownership/store.ts");
  const { InMemoryAppMintLeaseStore } = await import("../../../../core/domains/app-authorization/mint-leases.ts");
  const appOwnership = new InMemoryAppOwnershipStore(store);
  const ownerAccountId = seeded.workspace.ownerUserId!;
  const ownership = {
    capsuleId: seeded.capsule.id,
    ownerAccountId,
    ownershipEpoch: 1,
    managementState: "active" as const,
    managementEpoch: 1,
    storageRoot: `apps/${seeded.capsule.id}`,
  };
  const actorContext = { actor: ownerAccountId };
  expect(await appOwnership.initializeOwnershipIfMissing(ownership)).toBe(true);
  const now = new Date("2026-11-18T07:00:00Z");
  const accountId = "0123456789abcdef0123456789abcdef";
  const foreignAccountId = "fedcba9876543210fedcba9876543210";
  const clientId = "synthetic-cloudflare-oauth-client";
  const scopes = ["account-settings.read", "workers-scripts.admin"];
  let sequence = 0;
  const vault = new StaticSecretConnectionVault({
    store,
    appOwnership,
    appAccessResolver: appOwnership,
    appMintLeases: new InMemoryAppMintLeaseStore(store),
    crypto: new PartitionedSecretBoundaryCrypto({
      globalPassphrase: "synthetic-cloudflare-credential-delivery-fixture-passphrase",
    }),
    now: () => now,
    newId: () => `conn_cloudflare_delivery_${++sequence}`,
    credentialRecipeResolver: id => REFERENCE_CREDENTIAL_RECIPE_COMPOSITION.credentialRecipes.find(recipe => recipe.id === id),
    credentialDrivers: referenceCredentialDriversFromEnv({
      TAKOSUMI_CLOUDFLARE_OAUTH_CLIENT_ID: clientId,
      TAKOSUMI_CLOUDFLARE_OAUTH_SCOPES: scopes.join(" "),
    }),
    fetch: async input => {
      const account = /\/accounts\/([a-f0-9]{32})/.exec(input)?.[1];
      return Response.json({
        success: true,
        result: input.endsWith("/workers/subdomain")
          ? { subdomain: "synthetic-team" }
          : account ? { id: account } : { status: "active" },
      });
    },
  });
  const originalToken = "synthetic-qa-oauth-token";
  const oauthValues = (accessToken: string) => cloudflareOAuthValues({
    tokenResponse: {
      access_token: accessToken,
      refresh_token: "synthetic-oauth-refresh-token",
      expires_in: 86_400,
    },
    clientId,
    now: now.getTime(),
    requestedScopes: scopes,
  });
  const original = await vault.register({
    scope: "personal",
    provider: FIXTURE_CLOUDFLARE_PROVIDER,
    credentialRecipe: { id: "cloudflare", authMode: originalAuth, secretPartition: "provider-credentials" },
    ...(originalAuth === "oauth" ? { materialization: "oauth" as const } : {}),
    values: originalAuth === "oauth"
      ? { ...oauthValues(originalToken), CLOUDFLARE_ACCOUNT_ID: accountId }
      : {
        CLOUDFLARE_API_TOKEN: originalToken,
        ...(originalIncludesAccount ? { CLOUDFLARE_ACCOUNT_ID: accountId } : {}),
      },
    scopeHints: { providerSettings: { accountId } },
  }, undefined, ownerAccountId);
  expect((await vault.test(original.id, undefined, ownerAccountId)).status).toBe("verified");
  const verifiedOriginal = (await store.getConnection(original.id))!;
  expect(verifiedOriginal.materialization).toBe(originalAuth === "oauth" ? "oauth" : "secret");
  expect(verifiedOriginal.credentialRecipe?.authMode).toBe(originalAuth);
  expect(verifiedOriginal.credentialVerification?.verifierId).toBe("cloudflare/account-workers-subdomain@v1");
  expect(verifiedOriginal.scopeHints?.providerSettings).toMatchObject({ accountId, workersSubdomain: "synthetic-team" });
  const appliedEnvNames = originalIncludesAccount
    ? ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]
    : ["CLOUDFLARE_API_TOKEN"];
  expect(verifiedOriginal.envNames).toEqual(appliedEnvNames);

  const replacementToken = (id: string) => `synthetic-${id}-${replacementAuth}`;
  const registerReplacement = async (id: string, selectedAccount: string) => {
    const token = replacementToken(id);
    const row = await vault.register({
      scope: "personal",
      provider: FIXTURE_CLOUDFLARE_PROVIDER,
      credentialRecipe: { id: "cloudflare", authMode: replacementAuth, secretPartition: "provider-credentials" },
      ...(replacementAuth === "oauth" ? { materialization: "oauth" as const } : {}),
      values: replacementAuth === "oauth" ? oauthValues(token) : {
        CLOUDFLARE_API_TOKEN: token,
        ...(originalIncludesAccount ? {} : { CLOUDFLARE_ACCOUNT_ID: selectedAccount }),
      },
      scopeHints: { providerSettings: { accountId: selectedAccount } },
    }, undefined, ownerAccountId);
    expect((await vault.test(row.id, undefined, ownerAccountId)).status).toBe("verified");
    return (await store.getConnection(row.id))!;
  };
  const replacement = await registerReplacement("same", accountId);
  const foreignAccount = await registerReplacement("different-account", foreignAccountId);
  expect(replacement.envNames).toEqual(originalIncludesAccount || replacementAuth === "oauth"
    ? ["CLOUDFLARE_API_TOKEN"]
    : ["CLOUDFLARE_ACCOUNT_ID", "CLOUDFLARE_API_TOKEN"]);

  const bindingSet = (await store.getProviderBindingSetByCapsule(seeded.capsule.id, seeded.capsule.environment))!;
  await transitionProviderBindingSetForFixture(store, {
    ...bindingSet,
    bindings: bindingSet.bindings.map(binding => ({ ...binding, connectionId: original.id })),
  });
  const appliedBindingSet = (await store.getProviderBindingSetByCapsule(seeded.capsule.id, seeded.capsule.environment))!;
  const runner = recordingRunner();
  const mintedConnectionIds: string[][] = [];
  const mint = vault.mintForCapsuleProviderBindings.bind(vault);
  vault.mintForCapsuleProviderBindings = async (...args) => {
    mintedConnectionIds.push(args[1].map(entry => entry.connectionId));
    return await mint(...args);
  };
  const retiredConnectionIds: string[][] = [];
  const controller = controllerWith(store, runner, {
    vault,
    appOwnership,
    moduleVariableMaterializer: {
      ...fixtureAuthorityBoundModuleVariableMaterializer(),
      async retire({ resolvedProviderBindings }) {
        retiredConnectionIds.push(resolvedProviderBindings.map(({ connection }) => connection.id));
      },
    },
  });
  const initialPlan = await controller.createCapsulePlan(seeded.capsule.id, actorContext);
  expect(initialPlan.planRun.status, JSON.stringify(initialPlan.planRun.diagnostics)).toBe("succeeded");
  const envOf = (job: OpenTofuPlanJob | OpenTofuApplyJob | OpenTofuDestroyJob) => {
    const credentials = job.credentials;
    return credentials && "env" in credentials ? credentials.env : credentials;
  };
  expect(envOf(runner.planJobs[0]!)).toMatchObject({
    CLOUDFLARE_API_TOKEN: originalToken,
  });
  expect(envOf(runner.planJobs[0]!)?.CLOUDFLARE_ACCOUNT_ID).toBe(originalIncludesAccount ? accountId : undefined);
  const initialApply = await controller.createApplyRun({
    planRunId: initialPlan.planRun.id,
    expected: applyExpectedGuardFromPlanRun(initialPlan.planRun),
  }, actorContext);
  const appliedStatus = outputProjectionFailure ? "failed" : "succeeded";
  expect(initialApply.applyRun.status).toBe(appliedStatus);
  if (outputProjectionFailure) {
    expect(initialApply.applyRun.executionEvidence?.outcome).toBe("committed");
    expect(initialApply.applyRun.diagnostics).toContainEqual(
      expect.objectContaining({ code: "apply_output_projection_failed" }),
    );
    expect(initialApply.applyRun.outputId).toBeUndefined();
  }
  expect(envOf(runner.applyJobs[0]!)).toMatchObject({
    CLOUDFLARE_API_TOKEN: originalToken,
  });
  expect(envOf(runner.applyJobs[0]!)?.CLOUDFLARE_ACCOUNT_ID).toBe(originalIncludesAccount ? accountId : undefined);

  const accountsStore = new InMemoryAccountsStore();
  type Operations = import("../../../../accounts/service/src/control-operations.ts").ControlPlaneOperations;
  const operations = {
    appOwnership,
    appAccess: appOwnership,
    capsules: { getCapsule: async () => (await store.getCapsule(seeded.capsule.id))! },
    workspaces: {
      getWorkspace: async () => seeded.workspace,
      getWorkspaceForAccount: async () => seeded.workspace,
      captureManagementAuthority: () => store.getWorkspaceManagement(seeded.workspace.id),
    },
    members: { listMembers: async () => [] },
    createCapsuleDestroyPlan: (id: string, options?: Parameters<Operations["createCapsuleDestroyPlan"]>[1]) =>
      controller.createCapsuleDestroyPlan(id, { actor: options?.actor }, {
        destroyProviderConnectionReplacements: options?.destroyProviderConnectionReplacements,
      }),
    getRun: (id: string) => controller.getRun(id),
    getRunCost: async () => undefined,
  } as unknown as Operations;
  const requestDestroyPlan = async (replacementConnectionId: string) => {
    const url = new URL(`https://fixture.invalid/api/v1/capsules/${seeded.capsule.id}/destroy-plan`);
    const request = new Request(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ destroyProviderConnectionReplacements: [
        { connectionId: original.id, replacementConnectionId },
      ] }),
    });
    return await handleCapsules({
      request,
      url,
      operations,
      store: accountsStore,
      session: {
        subject: seeded.workspace.ownerUserId,
        credential: "session",
        uninstallRequester: { subject: seeded.workspace.ownerUserId },
      },
    }, ["capsules", seeded.capsule.id, "destroy-plan"], "POST").catch(controllerErrorResponse);
  };
  const dispatchCounts = () => ({ plans: runner.planJobs.length, destroys: runner.destroyJobs.length, mints: mintedConnectionIds.length });
  const storedApply = (await store.getApplyRun(initialApply.applyRun.id))!;
  const storedPlan = (await store.getPlanRun(storedApply.planRunId))!;
  const storedCapsule = (await store.getCapsule(seeded.capsule.id))!;
  const storedState = (await store.getStateVersion(storedCapsule.currentStateVersionId!))!;
  expect(storedPlan.id).toBe(initialPlan.planRun.id);
  expect(storedPlan.status).toBe("succeeded");
  expect(storedPlan.resolvedProviderBindingsDigest).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(storedApply.status).toBe(appliedStatus);
  expect(storedApply.stateVersionId).toBe(storedState.id);
  expect(storedState).toMatchObject({
    capsuleId: seeded.capsule.id,
    workspaceId: seeded.workspace.id,
    createdByRunId: storedApply.id,
  });
  const audit = await store.listCredentialMintEventsForRun(storedApply.id);
  expect(audit).toHaveLength(1);
  expect(audit[0]).toMatchObject({
    runId: storedApply.id,
    phase: "apply",
    workspaceId: seeded.workspace.id,
    capsuleId: seeded.capsule.id,
    connectionId: original.id,
    connectionOwnerAccountId: ownerAccountId,
    actorAccountId: ownerAccountId,
    ownershipEpoch: ownership.ownershipEpoch,
  });
  const evidence = (await controller.getRun(storedApply.id)).providerResolutions;
  expect(evidence).toEqual([expect.objectContaining({
    connectionId: original.id,
    materialization: originalAuth === "oauth" ? "oauth" : "secret",
    evidence: expect.objectContaining({ requiredEnvNames: appliedEnvNames }),
  })]);
  const revokeOriginal = async () => {
    expect(await vault.revoke(original.id, undefined, ownerAccountId)).toBe(true);
    expect(await store.getConnection(original.id)).toBeUndefined();
  };
  if (revokeBeforePlan) await revokeOriginal();

  const dispatchBeforeReplacement = dispatchCounts();
  const wrongAccount = await requestDestroyPlan(foreignAccount.id);
  expect(wrongAccount.status).toBe(409);
  expect(dispatchCounts()).toEqual(dispatchBeforeReplacement);

  if (revokeBeforePlan) {
    expect(await store.getConnection(original.id)).toBeUndefined();
    const readMintEvents = store.listCredentialMintEventsForRun.bind(store);
    store.listCredentialMintEventsForRun = async (runId) =>
      (await readMintEvents(runId)).map(({ ownershipEpoch: _legacyMissingEpoch, ...event }) => event);
    const withoutOwnershipEpoch = await requestDestroyPlan(replacement.id);
    store.listCredentialMintEventsForRun = readMintEvents;
    expect(withoutOwnershipEpoch.status).toBe(409);
    expect(dispatchCounts()).toEqual(dispatchBeforeReplacement);
  }

  if (outputProjectionFailure) {
    const overrideRead = store.getApplyRun.bind(store);
    store.getApplyRun = async (id) => {
      const apply = await overrideRead(id);
      return id === storedApply.id && apply ? { ...apply, executionEvidence: undefined } : apply;
    };
    try {
      expect((await requestDestroyPlan(replacement.id)).status).toBe(409);
      expect(dispatchCounts()).toEqual(dispatchBeforeReplacement);
    } finally {
      store.getApplyRun = overrideRead;
    }
  }

  const response = await requestDestroyPlan(replacement.id);
  expect(response.status).toBe(201);
  const { run } = await response.json() as { run: Run };
  const { planRun: destroyPlan } = await controller.getPlanRun(run.id);
  expect(destroyPlan).toMatchObject({
    operation: "destroy",
    status: "waiting_approval",
    baseStateGeneration: 1,
  });
  expect(destroyPlan.destroyConnectionRecovery?.replacements).toEqual([{
    connectionId: original.id,
    replacementConnectionId: replacement.id,
  }]);
  expect(destroyPlan.destroyConnectionRecovery?.credentialDelivery).toEqual([{
    connectionId: original.id,
    envNames: appliedEnvNames,
  }]);
  expect(runner.planJobs).toHaveLength(2);
  expect(envOf(runner.planJobs[1]!)).toMatchObject({
    CLOUDFLARE_API_TOKEN: replacementToken("same"),
  });
  expect(envOf(runner.planJobs[1]!)?.CLOUDFLARE_OAUTH_SESSION).toBeUndefined();
  expect(envOf(runner.planJobs[1]!)?.CLOUDFLARE_ACCOUNT_ID).toBe(originalIncludesAccount ? accountId : undefined);
  expect(mintedConnectionIds.slice(2)).toEqual([[replacement.id]]);

  await controller.approveRun(destroyPlan.id, { approvedBy: ownerAccountId });
  if (!revokeBeforePlan) await revokeOriginal();
  const beforeApprovalDrift = dispatchCounts();
  if (originalIncludesAccount) {
    await store.putConnection({ ...foreignAccount, id: replacement.id });
    await expect(controller.createApplyRun({
      planRunId: destroyPlan.id,
      expected: applyExpectedGuardFromPlanRun(destroyPlan),
    })).rejects.toBeInstanceOf(OpenTofuControllerError);
    expect(dispatchCounts()).toEqual(beforeApprovalDrift);
  }
  await store.putConnection({ ...replacement, status: "revoked" });
  await expect(controller.createApplyRun({
    planRunId: destroyPlan.id,
    expected: applyExpectedGuardFromPlanRun(destroyPlan),
  })).rejects.toBeInstanceOf(OpenTofuControllerError);
  expect(dispatchCounts()).toEqual(beforeApprovalDrift);
  await store.putConnection(replacement);

  const destroyed = await controller.createApplyRun({
    planRunId: destroyPlan.id,
    expected: applyExpectedGuardFromPlanRun(destroyPlan),
  });
  expect(destroyed.applyRun.status, JSON.stringify(destroyed.applyRun.diagnostics)).toBe("succeeded");
  expect(destroyed.capsule.status).toBe("destroyed");
  expect(runner.destroyJobs).toHaveLength(1);
  expect(envOf(runner.destroyJobs[0]!)).toMatchObject({
    CLOUDFLARE_API_TOKEN: replacementToken("same"),
  });
  expect(envOf(runner.destroyJobs[0]!)?.CLOUDFLARE_OAUTH_SESSION).toBeUndefined();
  expect(envOf(runner.destroyJobs[0]!)?.CLOUDFLARE_ACCOUNT_ID).toBe(originalIncludesAccount ? accountId : undefined);
  expect(mintedConnectionIds.slice(2)).toEqual([[replacement.id], [replacement.id]]);
  expect(await store.getConnection(original.id)).toBeUndefined();
  expect(await store.getProviderBindingSetByCapsule(seeded.capsule.id, seeded.capsule.environment))
    .toEqual(appliedBindingSet);
  const destroyAudit = await store.listCredentialMintEventsForRun(destroyed.applyRun.id);
  expect(destroyAudit).toHaveLength(1);
  expect(destroyAudit[0]).toMatchObject({
    phase: "destroy",
    connectionId: replacement.id,
    connectionOwnerAccountId: ownerAccountId,
    actorAccountId: ownerAccountId,
    ownershipEpoch: ownership.ownershipEpoch,
  });
  expect(await store.getStateVersion(storedState.id)).toEqual(storedState);
  if (outputProjectionFailure) expect(retiredConnectionIds).toEqual([[replacement.id]]);
  expect(await store.listCredentialMintEventsForRun(storedApply.id)).toEqual(audit);
});
