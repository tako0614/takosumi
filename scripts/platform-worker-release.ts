import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  chmodSync,
  constants,
  existsSync,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  type BigIntStats,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";

import { isCredentialRecipeRenewableEnv } from "../contract/credential-recipes.ts";
import { platformExtensionRoutes } from "../deploy/platform/platform_extensions.ts";
import { REFERENCE_PROVIDER_RENEWABLE_ENV_CAPABILITIES } from "../providers/credential-recipes.generated.ts";
import { lineageVerdict } from "./lib/deploy-lineage.ts";
import {
  assertPlatformLoginAdmission,
  PlatformLoginStartReadbackError,
  platformLoginAdmissionPredecessorSource,
  platformRateLimitBindings,
  verifyPlatformLoginStart,
} from "./platform-login-admission.ts";
import { AUTH_STAGING_ISSUER, AUTH_STAGING_WORKER } from "../deploy/accounts-cloudflare/src/staging-target.ts";
import {
  assertPlatformReleaseConfigPathless,
  assertPlatformReleaseSourcePinMatchesCheckout,
  injectPlatformSourcePaths,
  platformReleaseSourceAuthorityDigest,
  platformReleaseSourcePinPath,
  readPlatformReleaseSourcePin,
  resolvePlatformReleaseSourceAuthority,
  sameGitRemote,
  type PlatformReleaseSourcePin,
} from "./lib/platform-release-source.ts";
import {
  PLATFORM_BINDINGS,
  platformBindingNames,
} from "../deploy/accounts-cloudflare/src/bindings-check.ts";
import {
  isPublishedRunnerImageBuildRecord,
  isRunnerImageRuntimeInputPlanProof,
  runnerImageRuntimeInputPlanProofFromBuildRecord,
  type RunnerImageRuntimeInputPlanProof,
} from "./runner-image-release-contract.ts";

export {
  injectPlatformSourcePaths,
  parsePlatformReleaseSourcePin,
  platformReleaseSourcePinPath,
  readPlatformReleaseSourcePin,
  sameGitRemote,
} from "./lib/platform-release-source.ts";
export type { PlatformReleaseSourcePin } from "./lib/platform-release-source.ts";

const ROOT = resolve(import.meta.dir, "..");
const WRANGLER = resolve(ROOT, "node_modules/.bin/wrangler");
const MAX_OUTPUT = 64 * 1024 * 1024;
const NATIVE_CONTAINER_MAX_OUTPUT = 1024 * 1024;
const NATIVE_CONTAINER_TIMEOUT_MS = 20_000;
const CLOUDFLARE_API_ORIGIN = "https://api.cloudflare.com";
// Dashboard bundling can legitimately exceed three minutes on the production
// operator host while the portable suite and Wrangler share the same filesystem.
// Keep the release bounded, but do not turn a slow, otherwise successful build
// into an opaque pre-mutation refusal.
const COMMAND_TIMEOUT_MS = 600_000;
const SHA256 = /^sha256:[0-9a-f]{64}$/u;
const COMMIT = /^[0-9a-f]{40}$/u;
const VERSION = /^[0-9a-f]{8}-[0-9a-f-]{27,}$/u;
const RUNNER_IMAGE =
  /^registry\.cloudflare\.com\/[0-9a-f]{32}\/takosumi-runner@sha256:[0-9a-f]{64}$/u;
// Projected from the one binding authority, not restated. This list used to
// hold six names and neither R2 nor the Durable Objects, and nothing compared
// it with the readiness list, the shipped template, or the local substrate.
const REQUIRED_BINDINGS = platformBindingNames("officialRelease");

export type DashboardAssetSeal = Readonly<{
  digest: string;
  entries: readonly Readonly<{
    path: string;
    size: number;
    sha256: string;
  }>[];
}>;

export type DashboardAssetSealRuntime = Readonly<{
  afterFileOpen?: (path: string) => void;
}>;

export type PlatformMutationFence = Readonly<{
  outcome: "unknown" | "accepted";
  versionId: string | null;
}>;

export type PlatformContainerState = Readonly<{
  id: string;
  name: string;
  state: string;
  image: string;
  version: string | number;
  hasActiveRollout: boolean;
  health: Readonly<{
    failed: number;
    starting: number;
    scheduling: number;
    errorCount: number;
  }>;
}>;

export type PlatformExecutionEvidenceReleasePins = Readonly<{
  readonly controllerArtifactDigest: `sha256:${string}`;
  readonly runnerArtifactDigest: `sha256:${string}`;
  readonly executorArtifactDigest: `sha256:${string}`;
}>;

const EXECUTION_EVIDENCE_DIGEST_ENV_NAMES = [
  "TAKOSUMI_CONTROLLER_ARTIFACT_DIGEST",
  "TAKOSUMI_RUNNER_ARTIFACT_DIGEST",
  "TAKOSUMI_EXECUTOR_ARTIFACT_DIGEST",
] as const;

export function dashboardAssetTreeSeal(
  root: string,
  runtime: DashboardAssetSealRuntime = {},
): DashboardAssetSeal {
  const absoluteRoot = resolve(root);
  let rootInfo: ReturnType<typeof lstatSync>;
  try {
    rootInfo = lstatSync(absoluteRoot);
  } catch {
    throw new Error("platform_worker_release_asset_tree_invalid");
  }
  if (
    rootInfo.isSymbolicLink() ||
    !rootInfo.isDirectory() ||
    realpathSync(absoluteRoot) !== absoluteRoot
  ) {
    throw new Error("platform_worker_release_asset_tree_invalid");
  }
  const entries: Array<{
    path: string;
    size: number;
    sha256: string;
  }> = [];
  const visitDirectory = (directory: string): void => {
    const before = lstatSync(directory, { bigint: true });
    if (
      before.isSymbolicLink() ||
      !before.isDirectory() ||
      realpathSync(directory) !== directory
    ) {
      throw new Error("platform_worker_release_asset_tree_invalid");
    }
    const names = readdirSync(directory).sort(codePointCompare);
    for (const name of names) {
      const path = resolve(directory, name);
      const info = lstatSync(path);
      if (info.isSymbolicLink()) {
        throw new Error("platform_worker_release_asset_tree_invalid");
      }
      if (info.isDirectory()) {
        visitDirectory(path);
        continue;
      }
      if (!info.isFile() || realpathSync(path) !== path) {
        throw new Error("platform_worker_release_asset_tree_invalid");
      }
      const bytes = readStablePhysicalAsset(path, runtime);
      entries.push({
        path: relative(absoluteRoot, path).replaceAll("\\", "/"),
        size: bytes.byteLength,
        sha256: digest(bytes),
      });
    }
    const after = lstatSync(directory, { bigint: true });
    if (!samePhysicalIdentity(before, after)) {
      throw new Error("platform_worker_release_asset_tree_invalid");
    }
  };
  visitDirectory(absoluteRoot);
  entries.sort((left, right) => codePointCompare(left.path, right.path));
  if (entries.length === 0) {
    throw new Error("platform_worker_release_asset_tree_invalid");
  }
  return {
    digest: digest(
      new TextEncoder().encode(
        JSON.stringify({
          kind: "takosumi.dashboard-asset-tree@v1",
          entries,
        }),
      ),
    ),
    entries,
  };
}

function readStablePhysicalAsset(
  path: string,
  runtime: DashboardAssetSealRuntime,
): Uint8Array {
  const pathBefore = lstatSync(path, { bigint: true });
  if (
    pathBefore.isSymbolicLink() ||
    !pathBefore.isFile() ||
    pathBefore.nlink !== 1n
  ) {
    throw new Error("platform_worker_release_asset_tree_invalid");
  }
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  try {
    const openedBefore = fstatSync(descriptor, { bigint: true });
    if (
      !openedBefore.isFile() ||
      !samePhysicalIdentity(pathBefore, openedBefore)
    ) {
      throw new Error("platform_worker_release_asset_tree_invalid");
    }
    runtime.afterFileOpen?.(path);
    const bytes = readFileSync(descriptor);
    const openedAfter = fstatSync(descriptor, { bigint: true });
    const pathAfter = lstatSync(path, { bigint: true });
    if (
      BigInt(bytes.byteLength) !== openedBefore.size ||
      !samePhysicalIdentity(openedBefore, openedAfter) ||
      !samePhysicalIdentity(openedAfter, pathAfter) ||
      realpathSync(path) !== path
    ) {
      throw new Error("platform_worker_release_asset_tree_invalid");
    }
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

function samePhysicalIdentity(
  left: BigIntStats,
  right: BigIntStats,
): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.size === right.size &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function codePointCompare(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function parseDeployedVersion(output: string): string {
  const matches = [
    ...output.matchAll(
      /(?:^|\n)Current Version ID:\s*([0-9a-f]{8}-[0-9a-f-]{27,})(?:\r?$)/gmu,
    ),
  ];
  if (
    matches.length !== 1 ||
    typeof matches[0]?.[1] !== "string" ||
    !VERSION.test(matches[0][1])
  ) {
    throw new Error("platform_worker_release_emitted_version_invalid");
  }
  return matches[0][1];
}

export function parseUploadedVersion(output: string): string {
  const matches = [
    ...output.matchAll(
      /(?:^|\n)Worker Version ID:\s*([0-9a-f]{8}-[0-9a-f-]{27,})(?:\r?$)/gmu,
    ),
  ];
  if (
    matches.length !== 1 ||
    typeof matches[0]?.[1] !== "string" ||
    !VERSION.test(matches[0][1])
  ) {
    throw new Error("platform_worker_code_emitted_version_invalid");
  }
  return matches[0][1];
}

export function platformMutationAction(
  fence: PlatformMutationFence | null,
): "deploy" | "reconcile" {
  return fence === null ? "deploy" : "reconcile";
}

export function platformWorkerDeployArguments(
  configPath: string,
  releaseTag: string,
  releaseMessage: string,
  sealedEntrypointPath?: string,
): readonly string[] {
  const forwardIdentity =
    /^tks-(?:stg|prod)-[0-9a-f]{48}$/u.test(releaseTag) &&
    /^takosumi-platform-release sha256:[0-9a-f]{64}$/u.test(releaseMessage);
  const restoreIdentity =
    /^tks-rst-[0-9a-f]{48}$/u.test(releaseTag) &&
    /^takosumi-platform-restore sha256:[0-9a-f]{64}$/u.test(releaseMessage);
  if (
    !isAbsolute(configPath) ||
    (!forwardIdentity && !restoreIdentity) ||
    (sealedEntrypointPath !== undefined && !isAbsolute(sealedEntrypointPath))
  ) {
    throw new Error("platform_worker_release_deploy_identity_invalid");
  }
  return [
    WRANGLER,
    "deploy",
    ...(sealedEntrypointPath
      ? [sealedEntrypointPath, "--no-bundle"]
      : []),
    "--config",
    configPath,
    "--tag",
    releaseTag,
    "--message",
    releaseMessage,
    "--containers-rollout",
    "immediate",
    "--strict",
  ];
}

/**
 * Refuse to release from a checkout that is not the pinned source.
 *
 * This is what makes `ROOT` derive from the pinned commit rather than from
 * `import.meta.dir`: a tool running in the wrong tree stops here and is told
 * the exact command that materializes the right one, instead of quietly
 * publishing whatever happened to be beside it.
 */
export function assertPinnedSourceRoot(pin: PlatformReleaseSourcePin): void {
  const head = git(["rev-parse", "HEAD"]).trim();
  const origin = git(["remote", "get-url", "origin"]).trim();
  assertPlatformReleaseSourcePinMatchesCheckout(pin, {
    repository: origin,
    commit: head,
  });
}

/**
 * Materialize the pinned remote default branch as a fresh disposable checkout.
 *
 * The remote default branch tip must be the pinned commit. The checkout remains
 * attached to that tracking branch because the release lineage guard refuses a
 * detached HEAD; an older commit or a synthetic local branch cannot bypass it.
 * The build toolchain still has to be installed there, which is why this is a
 * separate step an operator runs rather than something the release does silently
 * mid-plan.
 */
export async function materializePinnedSource(
  pin: PlatformReleaseSourcePin,
  into: string,
): Promise<void> {
  if (!isAbsolute(into)) {
    throw new Error("platform_worker_release_source_materialize_invalid");
  }
  if (existsSync(into) && readdirSync(into).length !== 0) {
    throw new Error("platform_worker_release_source_materialize_invalid");
  }
  mkdirSync(into, { recursive: true, mode: 0o700 });
  await requiredCommand(["git", "init", "--quiet", into]);
  await requiredCommand(["git", "-C", into, "remote", "add", "origin", pin.repository]);
  const remoteHead = parseRemoteDefaultBranch(
    (
      await requiredCommand([
        "git",
        "-C",
        into,
        "ls-remote",
        "--symref",
        "origin",
        "HEAD",
      ])
    ).stdout,
  );
  if (remoteHead.commit !== pin.commit) {
    throw new Error("platform_worker_release_source_materialize_invalid");
  }
  await requiredCommand([
    "git",
    "-C",
    into,
    "check-ref-format",
    "--branch",
    remoteHead.branch,
  ]);
  await requiredCommand([
    "git",
    "-C",
    into,
    "fetch",
    "--quiet",
    "--depth",
    "1",
    "--no-tags",
    "origin",
    `${remoteHead.ref}:refs/remotes/origin/${remoteHead.branch}`,
  ]);
  const fetchedTip = (
    await requiredCommand([
      "git",
      "-C",
      into,
      "rev-parse",
      `refs/remotes/origin/${remoteHead.branch}`,
    ])
  ).stdout.trim();
  if (fetchedTip !== pin.commit) {
    throw new Error("platform_worker_release_source_materialize_invalid");
  }
  await requiredCommand([
    "git",
    "-C",
    into,
    "checkout",
    "--quiet",
    "--track",
    "-b",
    remoteHead.branch,
    `refs/remotes/origin/${remoteHead.branch}`,
  ]);
  const head = (
    await requiredCommand(["git", "-C", into, "rev-parse", "HEAD"])
  ).stdout.trim();
  const branch = (
    await requiredCommand(["git", "-C", into, "symbolic-ref", "--short", "HEAD"])
  ).stdout.trim();
  const upstream = (
    await requiredCommand([
      "git",
      "-C",
      into,
      "rev-parse",
      "--abbrev-ref",
      "--symbolic-full-name",
      "@{upstream}",
    ])
  ).stdout.trim();
  const status = (
    await requiredCommand([
      "git",
      "-C",
      into,
      "status",
      "--porcelain=v1",
      "--untracked-files=all",
    ])
  ).stdout.trim();
  const currentRemoteHead = parseRemoteDefaultBranch(
    (
      await requiredCommand([
        "git",
        "-C",
        into,
        "ls-remote",
        "--symref",
        "origin",
        "HEAD",
      ])
    ).stdout,
  );
  if (
    head !== pin.commit ||
    branch !== remoteHead.branch ||
    upstream !== `origin/${remoteHead.branch}` ||
    status !== "" ||
    currentRemoteHead.ref !== remoteHead.ref ||
    currentRemoteHead.commit !== pin.commit
  ) {
    throw new Error("platform_worker_release_source_materialize_invalid");
  }
}

function parseRemoteDefaultBranch(output: string): Readonly<{
  ref: string;
  branch: string;
  commit: string;
}> {
  const lines = output.trim().split("\n");
  const symrefs = lines.flatMap((line) => {
    const match = /^ref:\s+(refs\/heads\/(\S+))\s+HEAD$/u.exec(line.trim());
    return match ? [{ ref: match[1]!, branch: match[2]! }] : [];
  });
  const commits = lines.flatMap((line) => {
    const match = /^([0-9a-f]{40})\s+HEAD$/u.exec(line.trim());
    return match ? [match[1]!] : [];
  });
  if (symrefs.length !== 1 || commits.length !== 1) {
    throw new Error("platform_worker_release_source_materialize_invalid");
  }
  return { ...symrefs[0]!, commit: commits[0]! };
}

export function platformSealedConfigProjection(
  source: string,
  originalConfigPath: string,
  sealedConfigPath: string,
  sealedEntrypointPath: string,
  sealedAssetsPath: string,
): string {
  for (const path of [
    originalConfigPath,
    sealedConfigPath,
    sealedEntrypointPath,
    sealedAssetsPath,
  ]) {
    if (!isAbsolute(path)) {
      throw new Error("platform_worker_release_sealed_config_invalid");
    }
  }
  const entry = relative(dirname(sealedConfigPath), sealedEntrypointPath);
  const assets = relative(dirname(sealedConfigPath), sealedAssetsPath);
  if (
    entry === "" ||
    assets === "" ||
    entry.startsWith("..") ||
    assets.startsWith("..") ||
    isAbsolute(entry) ||
    isAbsolute(assets)
  ) {
    throw new Error("platform_worker_release_sealed_config_invalid");
  }
  return injectPlatformSourcePaths(source, entry, assets);
}

/**
 * Bind terminal-mutation evidence to the exact release closure. The first two
 * identities intentionally share the SHA-256 of the sealed Worker entry
 * bytes; the executor identity is the immutable OCI digest of the runner image
 * declared by the realized config. No labels, mutable tags, or Worker Version
 * UUIDs are accepted here.
 */
export function platformExecutionEvidenceReleasePins(
  sealedEntrypointBytes: Uint8Array,
  runnerImage: string,
): PlatformExecutionEvidenceReleasePins {
  if (
    sealedEntrypointBytes.byteLength === 0 ||
    !RUNNER_IMAGE.test(runnerImage)
  ) {
    throw new Error(
      "platform_worker_release_execution_evidence_authority_invalid",
    );
  }
  const executorArtifactDigest = runnerImage.slice(
    runnerImage.lastIndexOf("@") + 1,
  );
  if (!SHA256.test(executorArtifactDigest)) {
    throw new Error(
      "platform_worker_release_execution_evidence_authority_invalid",
    );
  }
  const sealedEntrypointDigest = digest(
    sealedEntrypointBytes,
  ) as `sha256:${string}`;
  return {
    controllerArtifactDigest: sealedEntrypointDigest,
    runnerArtifactDigest: sealedEntrypointDigest,
    executorArtifactDigest: executorArtifactDigest as `sha256:${string}`,
  };
}

/**
 * Add release-tool evidence pins to a private projected config. A realized
 * operator config may not hand-author these identities: doing so would let a
 * mutable claim outlive the closure that is actually uploaded.
 */
export function injectPlatformExecutionEvidencePins(
  source: string,
  pins: PlatformExecutionEvidenceReleasePins,
): string {
  for (const name of EXECUTION_EVIDENCE_DIGEST_ENV_NAMES) {
    if (new RegExp(`^${name}\\s*=`, "mu").test(source)) {
      throw new Error(
        "platform_worker_release_execution_evidence_authority_input_invalid",
      );
    }
  }
  const values = [
    pins.controllerArtifactDigest,
    pins.runnerArtifactDigest,
    pins.executorArtifactDigest,
  ] as const;
  const lines = EXECUTION_EVIDENCE_DIGEST_ENV_NAMES.map((name, index) => {
    const digestValue = values[index]!;
    if (!SHA256.test(digestValue)) {
      throw new Error(
        "platform_worker_release_execution_evidence_authority_invalid",
      );
    }
    return `${name} = ${JSON.stringify(digestValue)}`;
  }).join("\n");
  const varsHeading = /^\[vars\]\s*$/mu.exec(source);
  if (!varsHeading) {
    return `${source.trimEnd()}\n\n[vars]\n${lines}\n`;
  }
  const insertAt = varsHeading.index! + varsHeading[0].length;
  return `${source.slice(0, insertAt)}\n${lines}${source.slice(insertAt)}`;
}

function runnerImageForExecutionEvidence(source: string): string | undefined {
  if (!/^\[\[containers\]\]\s*$/mu.test(source)) return undefined;
  return platformRunnerImageRange(source).image;
}

function executionEvidencePinsPresent(source: string): boolean {
  return EXECUTION_EVIDENCE_DIGEST_ENV_NAMES.every((name) =>
    new RegExp(`^${name}\\s*=`, "mu").test(source),
  );
}

function expectedPlatformSealedConfigSource(input: Readonly<{
  readonly source: string;
  readonly originalConfigPath: string;
  readonly sealedConfigPath: string;
  readonly sealedEntrypointPath: string;
  readonly sealedAssetsPath: string;
  readonly uploadEntrypointPath: string;
  readonly hasExecutionEvidencePins: boolean;
}>): string {
  if (!input.hasExecutionEvidencePins) {
    return platformSealedConfigProjection(
      input.source,
      input.originalConfigPath,
      input.sealedConfigPath,
      input.sealedEntrypointPath,
      input.sealedAssetsPath,
    );
  }
  const runnerImage = runnerImageForExecutionEvidence(input.source);
  if (!runnerImage) {
    throw new Error(
      "platform_worker_release_execution_evidence_authority_invalid",
    );
  }
  const pins = platformExecutionEvidenceReleasePins(
    readStablePhysicalBytes(
      input.uploadEntrypointPath,
      "platform_worker_release_execution_evidence_authority_invalid",
    ),
    runnerImage,
  );
  return platformSealedConfigProjection(
    injectPlatformExecutionEvidencePins(input.source, pins),
    input.originalConfigPath,
    input.sealedConfigPath,
    input.sealedEntrypointPath,
    input.sealedAssetsPath,
  );
}

/** Project exactly one OpenTofuRunnerObject image literal for reviewed restore. */
export function platformRestoreConfigProjection(
  source: string,
  predecessorImage: string,
): string {
  if (!RUNNER_IMAGE.test(predecessorImage)) {
    throw new Error("platform_worker_release_restore_image_invalid");
  }
  const image = platformRunnerImageRange(source);
  return `${source.slice(0, image.valueStart)}${predecessorImage}${source.slice(image.valueEnd)}`;
}

function platformRunnerImageRange(source: string): Readonly<{
  valueStart: number;
  valueEnd: number;
  image: string;
}> {
  const headings = [...source.matchAll(/^\[\[?[^\]\r\n]+\]?\]\s*$/gmu)];
  const runners: Array<{ start: number; end: number; body: string }> = [];
  for (const [index, heading] of headings.entries()) {
    if (heading[0] !== "[[containers]]") continue;
    const start = heading.index!;
    const end = headings[index + 1]?.index ?? source.length;
    const body = source.slice(start, end);
    if (/^class_name\s*=\s*"OpenTofuRunnerObject"\s*$/mu.test(body)) {
      runners.push({ start, end, body });
    }
  }
  if (runners.length !== 1) {
    throw new Error("platform_worker_release_restore_image_invalid");
  }
  const imageMatches = [
    ...runners[0]!.body.matchAll(/^image\s*=\s*"([^"]+)"\s*$/gmu),
  ];
  if (
    imageMatches.length !== 1 ||
    !RUNNER_IMAGE.test(imageMatches[0]![1]!)
  ) {
    throw new Error("platform_worker_release_restore_image_invalid");
  }
  const image = imageMatches[0]!;
  const valueStart = runners[0]!.start + image.index! + image[0].indexOf('"') + 1;
  const valueEnd = valueStart + image[1]!.length;
  return { valueStart, valueEnd, image: image[1]! };
}

export function assertPlatformRunnerImageProof(
  configSource: string,
  proof: unknown,
): asserts proof is RunnerImageRuntimeInputPlanProof {
  const image = platformRunnerImageRange(configSource).image;
  if (!isRunnerImageRuntimeInputPlanProof(proof, image)) {
    throw new Error("platform_worker_release_runner_image_proof_invalid");
  }
}

type PlatformMutationCheckpointRecord = Readonly<{
  kind: "takosumi.platform-worker-mutation-checkpoint@v1";
  planConfirmation: string;
  recordedAt: string;
  outcome: "unknown" | "accepted";
  versionId: string | null;
}>;

type PlatformRestoreCheckpointRecord = Readonly<{
  kind: "takosumi.platform-worker-restore-checkpoint@v1";
  planConfirmation: string;
  recordedAt: string;
  stage: "container" | "worker";
  outcome: "unknown" | "accepted";
  versionId: string | null;
}>;

export type PlatformRestoreFence = Readonly<{
  container?: PlatformMutationFence;
  worker?: PlatformMutationFence;
}>;

export function platformMutationCheckpointPath(
  planPath: string,
  confirmation: string,
): string {
  if (!isAbsolute(planPath) || !SHA256.test(confirmation)) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const canonicalPlan = realpathSync(planPath);
  assertPrivateFile(canonicalPlan);
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(
        readStablePhysicalBytes(
          canonicalPlan,
          "platform_worker_release_checkpoint_invalid",
        ),
      ),
    ) as unknown;
  } catch {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  if (
    !record(value) ||
    typeof value.checkpointPath !== "string" ||
    !isAbsolute(value.checkpointPath)
  ) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const checkpoint = resolve(value.checkpointPath);
  if (insideRoot(checkpoint)) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  assertOutsideGitWorktree(checkpoint);
  return checkpoint;
}

export function platformRestoreCheckpointPath(
  planPath: string,
  confirmation: string,
): string {
  return `${platformMutationCheckpointPath(planPath, confirmation)}.restore`;
}

type PlatformRestoreLockIdentity = Readonly<{
  scope: string;
  directory: string;
  lockPath: string;
}>;

type PlatformRestoreLockFileIdentity = Readonly<{
  dev: string;
  ino: string;
  birthtimeNs: string;
}>;

type PlatformRestoreHostIdentity = Readonly<{
  machineIdSha256: string;
  pidNamespaceDev: string;
  pidNamespaceIno: string;
}>;

function platformRestoreLockIdentity(
  planPath: string,
  confirmation: string,
): PlatformRestoreLockIdentity {
  const checkpointPath = platformMutationCheckpointPath(planPath, confirmation);
  const scope = digest(
    new TextEncoder().encode(
      JSON.stringify({
        kind: "takosumi.platform-worker-restore-lock-scope@v1",
        checkpointPath,
        planConfirmation: confirmation,
      }),
    ),
  );
  return {
    scope,
    directory: dirname(checkpointPath),
    lockPath: `${checkpointPath}.restore-${scope.slice("sha256:".length)}.lock`,
  };
}

export function platformRestoreLockPath(
  planPath: string,
  confirmation: string,
): string {
  return platformRestoreLockIdentity(planPath, confirmation).lockPath;
}

/** Hold the plan-scoped restore authority across checkpoint and provider work. */
export async function withPlatformRestoreLock<T>(
  planPath: string,
  confirmation: string,
  operation: () => Promise<T>,
): Promise<T> {
  const identity = platformRestoreLockIdentity(planPath, confirmation);
  ensurePrivateCheckpointDirectory(identity.directory);
  const descriptor = acquirePlatformRestoreLock(identity, confirmation);
  const seal = fstatSync(descriptor, { bigint: true });
  try {
    return await operation();
  } finally {
    const opened = fstatSync(descriptor, { bigint: true });
    let linked: BigIntStats | null = null;
    try {
      linked = lstatSync(identity.lockPath, { bigint: true });
    } catch (error) {
      if (!fileSystemError(error, "ENOENT")) throw error;
    }
    closeSync(descriptor);
    if (
      linked === null ||
      !sameRestoreLockStatus(seal, opened) ||
      !sameRestoreLockStatus(opened, linked) ||
      opened.nlink !== 1n
    ) {
      throw new Error("platform_worker_restore_lock_invalid");
    }
    unlinkSync(identity.lockPath);
    syncDirectory(identity.directory);
  }
}

function acquirePlatformRestoreLock(
  identity: PlatformRestoreLockIdentity,
  confirmation: string,
): number {
  for (;;) {
    const pendingName = `${basename(identity.lockPath)}.pending-${process.pid}-${randomBytes(16).toString("hex")}`;
    const pendingPath = join(identity.directory, pendingName);
    const descriptor = openSync(
      pendingPath,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    let descriptorOpen = true;
    let canonicalLinked = false;
    let fileIdentity: PlatformRestoreLockFileIdentity | null = null;
    try {
      const processIdentity = platformRestoreProcessIdentity(process.pid);
      const hostIdentity = platformRestoreHostIdentity();
      fchmodSync(descriptor, 0o600);
      const prepared = fstatSync(descriptor, { bigint: true });
      fileIdentity = platformRestoreLockFileIdentity(prepared);
      writeFileSync(
        descriptor,
        new TextEncoder().encode(
          `${JSON.stringify({
            kind: "takosumi.platform-worker-restore-lock@v1",
            scope: identity.scope,
            planConfirmation: confirmation,
            lockPath: identity.lockPath,
            pendingName,
            fileIdentity,
            hostIdentity,
            pid: process.pid,
            bootId: processIdentity.bootId,
            processStartTicks: processIdentity.processStartTicks,
            acquiredAt: new Date().toISOString(),
          })}\n`,
        ),
      );
      fsyncSync(descriptor);
      const complete = fstatSync(descriptor, { bigint: true });
      assertPlatformRestoreLockFileIdentity(
        complete,
        fileIdentity,
        [1n],
      );
      try {
        linkSync(pendingPath, identity.lockPath);
        canonicalLinked = true;
      } catch (error) {
        if (!fileSystemError(error, "EEXIST")) throw error;
        closeSync(descriptor);
        descriptorOpen = false;
        unlinkSync(pendingPath);
        syncDirectory(identity.directory);
        if (reclaimStalePlatformRestoreLock(identity, confirmation)) continue;
        throw new Error("platform_worker_restore_locked");
      }
      // Publish only a complete, fsynced owner record. The hard link is the
      // single atomic no-overwrite transition into canonical lock ownership.
      syncDirectory(identity.directory);
      const canonical = lstatSync(identity.lockPath, { bigint: true });
      const pending = lstatSync(pendingPath, { bigint: true });
      if (
        !sameRestoreLockStatus(canonical, pending) ||
        canonical.nlink !== 2n
      ) {
        throw new Error("platform_worker_restore_lock_invalid");
      }
      unlinkSync(pendingPath);
      syncDirectory(identity.directory);
      const opened = fstatSync(descriptor, { bigint: true });
      const linked = lstatSync(identity.lockPath, { bigint: true });
      if (
        !sameRestoreLockStatus(opened, linked) ||
        opened.nlink !== 1n
      ) {
        throw new Error("platform_worker_restore_lock_invalid");
      }
      return descriptor;
    } catch (error) {
      if (descriptorOpen) closeSync(descriptor);
      if (canonicalLinked && fileIdentity) {
        const canonical = optionalBigIntLstat(identity.lockPath);
        if (
          canonical &&
          platformRestoreLockStatusMatchesIdentity(canonical, fileIdentity)
        ) {
          try {
            unlinkSync(identity.lockPath);
          } catch (unlinkError) {
            if (!fileSystemError(unlinkError, "ENOENT")) throw unlinkError;
          }
        }
      }
      try {
        unlinkSync(pendingPath);
      } catch (unlinkError) {
        if (!fileSystemError(unlinkError, "ENOENT")) throw unlinkError;
      }
      syncDirectory(identity.directory);
      throw error;
    }
  }
}

function reclaimStalePlatformRestoreLock(
  identity: PlatformRestoreLockIdentity,
  confirmation: string,
): boolean {
  let lock: Readonly<{ bytes: Uint8Array; status: BigIntStats }>;
  try {
    lock = readStablePlatformRestoreLock(identity.lockPath);
  } catch (error) {
    if (fileSystemError(error, "ENOENT")) return true;
    throw new Error("platform_worker_restore_lock_invalid", { cause: error });
  }
  let value: unknown;
  try {
    value = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(lock.bytes),
    ) as unknown;
  } catch (error) {
    throw new Error("platform_worker_restore_lock_invalid", { cause: error });
  }
  if (
    !record(value) ||
    JSON.stringify(Object.keys(value).sort()) !==
      JSON.stringify(
        [
          "acquiredAt",
          "bootId",
          "fileIdentity",
          "hostIdentity",
          "kind",
          "lockPath",
          "pendingName",
          "pid",
          "planConfirmation",
          "processStartTicks",
          "scope",
        ].sort(),
      ) ||
    value.kind !== "takosumi.platform-worker-restore-lock@v1" ||
    value.scope !== identity.scope ||
    value.planConfirmation !== confirmation ||
    value.lockPath !== identity.lockPath ||
    typeof value.pendingName !== "string" ||
    !platformRestorePendingLockName(identity, value.pendingName) ||
    !validPlatformRestoreLockFileIdentity(value.fileIdentity) ||
    !validPlatformRestoreHostIdentity(value.hostIdentity) ||
    !Number.isSafeInteger(value.pid) ||
    (value.pid as number) <= 0 ||
    typeof value.bootId !== "string" ||
    !/^[0-9a-f-]{36}$/u.test(value.bootId) ||
    typeof value.processStartTicks !== "string" ||
    !/^[0-9]+$/u.test(value.processStartTicks) ||
    typeof value.acquiredAt !== "string" ||
    !Number.isFinite(Date.parse(value.acquiredAt))
  ) {
    throw new Error("platform_worker_restore_lock_invalid");
  }
  assertPlatformRestoreLockFileIdentity(
    lock.status,
    value.fileIdentity,
    [1n, 2n],
  );
  const currentHost = platformRestoreHostIdentity();
  const currentProcess = platformRestoreProcessIdentity(process.pid);
  if (!samePlatformRestoreHostIdentity(value.hostIdentity, currentHost)) {
    throw new Error("platform_worker_restore_lock_foreign_host");
  }
  if (value.bootId !== currentProcess.bootId) {
    throw new Error("platform_worker_restore_lock_foreign_boot");
  }
  assertPlatformRestorePendingLink(identity, value.pendingName, lock.status);
  if (
    platformRestoreProcessStillOwnsLock(
      value.pid as number,
      value.processStartTicks,
    )
  ) {
    return false;
  }
  const linked = optionalBigIntLstat(identity.lockPath);
  if (linked === null) return true;
  if (!sameRestoreLockStatus(lock.status, linked)) {
    throw new Error("platform_worker_restore_lock_invalid");
  }
  unlinkSync(identity.lockPath);
  const pendingPath = join(identity.directory, value.pendingName);
  const pending = optionalBigIntLstat(pendingPath);
  if (pending) {
    if (!platformRestoreLockStatusMatchesIdentity(pending, value.fileIdentity)) {
      throw new Error("platform_worker_restore_lock_invalid");
    }
    assertPlatformRestoreLockFile(pending, [1n]);
    unlinkSync(pendingPath);
  }
  syncDirectory(identity.directory);
  return true;
}

function readStablePlatformRestoreLock(
  path: string,
): Readonly<{ bytes: Uint8Array; status: BigIntStats }> {
  const before = lstatSync(path, { bigint: true });
  assertPlatformRestoreLockFile(before, [1n, 2n]);
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!sameRestoreLockStatus(before, opened)) {
      throw new Error("platform_worker_restore_lock_invalid");
    }
    const bytes = readFileSync(descriptor);
    const after = fstatSync(descriptor, { bigint: true });
    const linked = lstatSync(path, { bigint: true });
    if (
      !sameRestoreLockStatus(opened, after) ||
      !sameRestoreLockStatus(after, linked)
    ) {
      throw new Error("platform_worker_restore_lock_invalid");
    }
    return { bytes, status: after };
  } finally {
    closeSync(descriptor);
  }
}

function platformRestoreLockFileIdentity(
  status: BigIntStats,
): PlatformRestoreLockFileIdentity {
  assertPlatformRestoreLockFile(status, [1n]);
  return {
    dev: status.dev.toString(),
    ino: status.ino.toString(),
    birthtimeNs: status.birthtimeNs.toString(),
  };
}

function validPlatformRestoreLockFileIdentity(
  value: unknown,
): value is PlatformRestoreLockFileIdentity {
  return (
    record(value) &&
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify(["birthtimeNs", "dev", "ino"]) &&
    typeof value.dev === "string" &&
    /^[0-9]+$/u.test(value.dev) &&
    typeof value.ino === "string" &&
    /^[0-9]+$/u.test(value.ino) &&
    typeof value.birthtimeNs === "string" &&
    /^[0-9]+$/u.test(value.birthtimeNs)
  );
}

function assertPlatformRestoreLockFileIdentity(
  status: BigIntStats,
  expected: PlatformRestoreLockFileIdentity,
  allowedLinkCounts: readonly bigint[],
): void {
  assertPlatformRestoreLockFile(status, allowedLinkCounts);
  if (!platformRestoreLockStatusMatchesIdentity(status, expected)) {
    throw new Error("platform_worker_restore_lock_invalid");
  }
}

function platformRestoreLockStatusMatchesIdentity(
  status: BigIntStats,
  expected: PlatformRestoreLockFileIdentity,
): boolean {
  return (
    status.dev.toString() === expected.dev &&
    status.ino.toString() === expected.ino &&
    status.birthtimeNs.toString() === expected.birthtimeNs
  );
}

function assertPlatformRestoreLockFile(
  status: BigIntStats,
  allowedLinkCounts: readonly bigint[],
): void {
  if (
    status.isSymbolicLink() ||
    !status.isFile() ||
    !allowedLinkCounts.includes(status.nlink) ||
    (process.getuid && status.uid !== BigInt(process.getuid())) ||
    (status.mode & 0o777n) !== 0o600n
  ) {
    throw new Error("platform_worker_restore_lock_invalid");
  }
}

function sameRestoreLockStatus(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.uid === right.uid &&
    left.size === right.size &&
    left.birthtimeNs === right.birthtimeNs &&
    left.mtimeNs === right.mtimeNs &&
    left.ctimeNs === right.ctimeNs
  );
}

function platformRestoreHostIdentity(): PlatformRestoreHostIdentity {
  const machineId = readFileSync("/etc/machine-id", "utf8").trim();
  const pidNamespace = statSync("/proc/self/ns/pid", { bigint: true });
  if (!/^[0-9a-f]{32}$/u.test(machineId) || !pidNamespace.isFile()) {
    throw new Error("platform_worker_restore_lock_host_identity_invalid");
  }
  return {
    machineIdSha256: digest(new TextEncoder().encode(machineId)),
    pidNamespaceDev: pidNamespace.dev.toString(),
    pidNamespaceIno: pidNamespace.ino.toString(),
  };
}

function validPlatformRestoreHostIdentity(
  value: unknown,
): value is PlatformRestoreHostIdentity {
  return (
    record(value) &&
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify(
        ["machineIdSha256", "pidNamespaceDev", "pidNamespaceIno"].sort(),
      ) &&
    typeof value.machineIdSha256 === "string" &&
    SHA256.test(value.machineIdSha256) &&
    typeof value.pidNamespaceDev === "string" &&
    /^[0-9]+$/u.test(value.pidNamespaceDev) &&
    typeof value.pidNamespaceIno === "string" &&
    /^[0-9]+$/u.test(value.pidNamespaceIno)
  );
}

function samePlatformRestoreHostIdentity(
  left: PlatformRestoreHostIdentity,
  right: PlatformRestoreHostIdentity,
): boolean {
  return (
    left.machineIdSha256 === right.machineIdSha256 &&
    left.pidNamespaceDev === right.pidNamespaceDev &&
    left.pidNamespaceIno === right.pidNamespaceIno
  );
}

function platformRestoreProcessIdentity(
  pid: number,
): Readonly<{ bootId: string; processStartTicks: string }> {
  const bootId = readFileSync(
    "/proc/sys/kernel/random/boot_id",
    "utf8",
  ).trim();
  const statSource = readFileSync(`/proc/${pid}/stat`, "utf8");
  const close = statSource.lastIndexOf(")");
  const fields =
    close === -1 ? [] : statSource.slice(close + 1).trim().split(/\s+/u);
  const processStartTicks = fields[19];
  if (
    !/^[0-9a-f-]{36}$/u.test(bootId) ||
    typeof processStartTicks !== "string" ||
    !/^[0-9]+$/u.test(processStartTicks)
  ) {
    throw new Error("platform_worker_restore_lock_process_invalid");
  }
  return { bootId, processStartTicks };
}

function platformRestoreProcessStillOwnsLock(
  pid: number,
  processStartTicks: string,
): boolean {
  let observed: Readonly<{ bootId: string; processStartTicks: string }>;
  try {
    observed = platformRestoreProcessIdentity(pid);
  } catch (error) {
    if (fileSystemError(error, "ENOENT")) return false;
    throw new Error("platform_worker_restore_lock_liveness_unknown", {
      cause: error,
    });
  }
  return observed.processStartTicks === processStartTicks;
}

function platformRestorePendingLockName(
  identity: PlatformRestoreLockIdentity,
  value: string,
): boolean {
  const prefix = `${basename(identity.lockPath)}.pending-`;
  return (
    value.startsWith(prefix) &&
    /^[0-9]+-[0-9a-f]{32}$/u.test(value.slice(prefix.length))
  );
}

function assertPlatformRestorePendingLink(
  identity: PlatformRestoreLockIdentity,
  pendingName: string,
  lockStatus: BigIntStats,
): void {
  if (lockStatus.nlink === 1n) return;
  if (lockStatus.nlink !== 2n) {
    throw new Error("platform_worker_restore_lock_invalid");
  }
  const pending = optionalBigIntLstat(join(identity.directory, pendingName));
  if (!pending || !sameRestoreLockStatus(lockStatus, pending)) {
    throw new Error("platform_worker_restore_lock_invalid");
  }
}

function optionalBigIntLstat(path: string): BigIntStats | null {
  try {
    return lstatSync(path, { bigint: true });
  } catch (error) {
    if (fileSystemError(error, "ENOENT")) return null;
    throw error;
  }
}

export function readPlatformRestoreFence(
  planPath: string,
  confirmation: string,
): PlatformRestoreFence {
  const path = platformRestoreCheckpointPath(planPath, confirmation);
  try {
    lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const bytes = readStablePhysicalBytes(
    path,
    "platform_worker_restore_checkpoint_invalid",
  );
  assertPrivateFile(path);
  const source = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  if (!source.endsWith("\n")) {
    throw new Error("platform_worker_restore_checkpoint_invalid");
  }
  const records = source
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line): PlatformRestoreCheckpointRecord => {
      let value: unknown;
      try {
        value = JSON.parse(line) as unknown;
      } catch {
        throw new Error("platform_worker_restore_checkpoint_invalid");
      }
      if (
        !record(value) ||
        value.kind !== "takosumi.platform-worker-restore-checkpoint@v1" ||
        value.planConfirmation !== confirmation ||
        typeof value.recordedAt !== "string" ||
        !Number.isFinite(Date.parse(value.recordedAt)) ||
        (value.stage !== "container" && value.stage !== "worker") ||
        (value.outcome !== "unknown" && value.outcome !== "accepted") ||
        (value.outcome === "unknown"
          ? value.versionId !== null
          : typeof value.versionId !== "string" || !VERSION.test(value.versionId))
      ) {
        throw new Error("platform_worker_restore_checkpoint_invalid");
      }
      return value as unknown as PlatformRestoreCheckpointRecord;
    });
  const expected = [
    ["container", "unknown"],
    ["container", "accepted"],
    ["worker", "unknown"],
    ["worker", "accepted"],
  ] as const;
  if (
    records.length > expected.length ||
    records.some(
      (entry, index) =>
        entry.stage !== expected[index]![0] ||
        entry.outcome !== expected[index]![1],
    )
  ) {
    throw new Error("platform_worker_restore_checkpoint_invalid");
  }
  const acceptedContainer = records.find(
    (entry) => entry.stage === "container" && entry.outcome === "accepted",
  );
  const acceptedWorker = records.find(
    (entry) => entry.stage === "worker" && entry.outcome === "accepted",
  );
  return {
    ...(records.some((entry) => entry.stage === "container")
      ? {
          container: acceptedContainer
            ? { outcome: "accepted" as const, versionId: acceptedContainer.versionId }
            : { outcome: "unknown" as const, versionId: null },
        }
      : {}),
    ...(records.some((entry) => entry.stage === "worker")
      ? {
          worker: acceptedWorker
            ? { outcome: "accepted" as const, versionId: acceptedWorker.versionId }
            : { outcome: "unknown" as const, versionId: null },
        }
      : {}),
  };
}

export function platformRestoreFailureState(
  planPath: string,
  confirmation: string,
): Readonly<{
  mutationOutcome: "not-started" | "unknown" | "accepted";
  failureBoundary:
    | "pre-mutation"
    | "post-mutation-unknown"
    | "post-mutation-readback";
}> {
  try {
    const fence = readPlatformRestoreFence(planPath, confirmation);
    const latest = fence.worker ?? fence.container;
    const outcome = latest?.outcome ?? "not-started";
    return {
      mutationOutcome: outcome,
      failureBoundary:
        outcome === "not-started"
          ? "pre-mutation"
          : outcome === "unknown"
            ? "post-mutation-unknown"
            : "post-mutation-readback",
    };
  } catch {
    // A malformed or torn staged checkpoint may be the durable pre-command
    // fence itself. It can never prove that restore did not touch the target.
    return {
      mutationOutcome: "unknown",
      failureBoundary: "post-mutation-unknown",
    };
  }
}

export function appendPlatformRestoreFence(
  planPath: string,
  confirmation: string,
  stage: "container" | "worker",
  fence: PlatformMutationFence,
): void {
  const current = readPlatformRestoreFence(planPath, confirmation);
  const validTransition =
    stage === "container"
      ? fence.outcome === "unknown"
        ? current.container === undefined && current.worker === undefined
        : current.container?.outcome === "unknown" && current.worker === undefined
      : fence.outcome === "unknown"
        ? current.container?.outcome === "accepted" && current.worker === undefined
        : current.container?.outcome === "accepted" &&
          current.worker?.outcome === "unknown";
  if (!validTransition) {
    throw new Error("platform_worker_restore_checkpoint_invalid");
  }
  const path = platformRestoreCheckpointPath(planPath, confirmation);
  ensurePrivateCheckpointDirectory(dirname(path));
  const recordValue: PlatformRestoreCheckpointRecord = {
    kind: "takosumi.platform-worker-restore-checkpoint@v1",
    planConfirmation: confirmation,
    recordedAt: new Date().toISOString(),
    stage,
    outcome: fence.outcome,
    versionId: fence.versionId,
  };
  const flags =
    stage === "container" && fence.outcome === "unknown"
      ? constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW
      : constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW;
  const descriptor = openSync(path, flags, 0o600);
  try {
    fchmodSync(descriptor, 0o600);
    const before = fstatSync(descriptor, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) {
      throw new Error("platform_worker_restore_checkpoint_invalid");
    }
    writeFileSync(
      descriptor,
      new TextEncoder().encode(`${JSON.stringify(recordValue)}\n`),
    );
    fsyncSync(descriptor);
    const after = fstatSync(descriptor, { bigint: true });
    const linked = lstatSync(path, { bigint: true });
    if (!sameInodeIdentity(before, after) || !samePhysicalIdentity(after, linked)) {
      throw new Error("platform_worker_restore_checkpoint_invalid");
    }
  } finally {
    closeSync(descriptor);
  }
  if (stage === "container" && fence.outcome === "unknown") {
    syncDirectory(dirname(path));
  }
}

export function readPlatformMutationFence(
  planPath: string,
  confirmation: string,
): PlatformMutationFence | null {
  const path = platformMutationCheckpointPath(planPath, confirmation);
  let status: ReturnType<typeof lstatSync>;
  try {
    status = lstatSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
  if (
    !status.isFile() ||
    status.isSymbolicLink() ||
    status.nlink !== 1 ||
    status.uid !== process.getuid?.() ||
    (status.mode & 0o777) !== 0o600 ||
    realpathSync(path) !== path
  ) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const lines = new TextDecoder("utf-8", { fatal: true })
    .decode(
      readStablePhysicalBytes(
        path,
        "platform_worker_release_checkpoint_invalid",
      ),
    );
  if (!lines.endsWith("\n")) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const recordsSource = lines
    .split(/\r?\n/u)
    .filter(Boolean);
  if (recordsSource.length === 0) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const records = recordsSource.map((line) => {
    let value: unknown;
    try {
      value = JSON.parse(line) as unknown;
    } catch {
      throw new Error("platform_worker_release_checkpoint_invalid");
    }
    if (
      !record(value) ||
      JSON.stringify(Object.keys(value).sort()) !==
        JSON.stringify(
          [
            "kind",
            "planConfirmation",
            "recordedAt",
            "outcome",
            "versionId",
          ].sort(),
        ) ||
      value.kind !== "takosumi.platform-worker-mutation-checkpoint@v1" ||
      value.planConfirmation !== confirmation ||
      typeof value.recordedAt !== "string" ||
      !Number.isFinite(Date.parse(value.recordedAt)) ||
      (value.outcome !== "unknown" && value.outcome !== "accepted") ||
      (value.outcome === "unknown"
        ? value.versionId !== null
        : typeof value.versionId !== "string" || !VERSION.test(value.versionId))
    ) {
      throw new Error("platform_worker_release_checkpoint_invalid");
    }
    return value as PlatformMutationCheckpointRecord;
  });
  if (records[0]?.outcome !== "unknown") {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const accepted = records.slice(1);
  if (
    accepted.some((entry) => entry.outcome !== "accepted") ||
    new Set(accepted.map((entry) => entry.versionId)).size > 1
  ) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  return accepted.length === 0
    ? { outcome: "unknown", versionId: null }
    : { outcome: "accepted", versionId: accepted[0]!.versionId };
}

export function platformMutationFailureState(
  planPath: string,
  confirmation: string,
): Readonly<{
  mutationOutcome: "not-started" | "unknown" | "accepted";
  failureBoundary:
    | "pre-mutation"
    | "post-mutation-unknown"
    | "post-mutation-readback";
}> {
  try {
    const outcome = readPlatformMutationFence(planPath, confirmation)?.outcome ??
      "not-started";
    return {
      mutationOutcome: outcome,
      failureBoundary:
        outcome === "not-started"
          ? "pre-mutation"
          : outcome === "unknown"
            ? "post-mutation-unknown"
            : "post-mutation-readback",
    };
  } catch {
    // A malformed/torn checkpoint may itself be the remains of the durable
    // pre-command write. Treat it as post-touch ambiguity, never as proof that
    // mutation did not start.
    return {
      mutationOutcome: "unknown",
      failureBoundary: "post-mutation-unknown",
    };
  }
}

export function appendPlatformMutationFence(
  planPath: string,
  confirmation: string,
  fence: PlatformMutationFence,
  recordedAt = new Date().toISOString(),
): void {
  if (
    !Number.isFinite(Date.parse(recordedAt)) ||
    (fence.outcome === "unknown"
      ? fence.versionId !== null
      : typeof fence.versionId !== "string" || !VERSION.test(fence.versionId))
  ) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const path = platformMutationCheckpointPath(planPath, confirmation);
  ensurePrivateCheckpointDirectory(dirname(path));
  const recordValue: PlatformMutationCheckpointRecord = {
    kind: "takosumi.platform-worker-mutation-checkpoint@v1",
    planConfirmation: confirmation,
    recordedAt,
    outcome: fence.outcome,
    versionId: fence.versionId,
  };
  const bytes = new TextEncoder().encode(`${JSON.stringify(recordValue)}\n`);
  if (fence.outcome === "unknown") {
    const descriptor = openSync(
      path,
      constants.O_WRONLY |
        constants.O_CREAT |
        constants.O_EXCL |
        constants.O_NOFOLLOW,
      0o600,
    );
    try {
      fchmodSync(descriptor, 0o600);
      writeFileSync(descriptor, bytes);
      fsyncSync(descriptor);
    } finally {
      closeSync(descriptor);
    }
    assertPrivateFile(path);
    syncDirectory(dirname(path));
    return;
  }
  const current = readPlatformMutationFence(planPath, confirmation);
  if (current?.outcome === "accepted") {
    if (current.versionId !== fence.versionId) {
      throw new Error("platform_worker_release_checkpoint_invalid");
    }
    return;
  }
  if (current?.outcome !== "unknown") {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
  const descriptor = openSync(
    path,
    constants.O_WRONLY | constants.O_APPEND | constants.O_NOFOLLOW,
  );
  try {
    const before = fstatSync(descriptor, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) {
      throw new Error("platform_worker_release_checkpoint_invalid");
    }
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    const after = fstatSync(descriptor, { bigint: true });
    const pathAfter = lstatSync(path, { bigint: true });
    if (
      !sameInodeIdentity(before, after) ||
      !samePhysicalIdentity(after, pathAfter)
    ) {
      throw new Error("platform_worker_release_checkpoint_invalid");
    }
  } finally {
    closeSync(descriptor);
  }
}

function sameInodeIdentity(left: BigIntStats, right: BigIntStats): boolean {
  return (
    left.dev === right.dev &&
    left.ino === right.ino &&
    left.mode === right.mode &&
    left.nlink === right.nlink &&
    left.uid === right.uid
  );
}

function ensurePrivateCheckpointDirectory(path: string): void {
  try {
    mkdirSync(path, { mode: 0o700 });
    syncDirectory(dirname(path));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
  }
  const status = lstatSync(path);
  if (
    !status.isDirectory() ||
    status.isSymbolicLink() ||
    status.uid !== process.getuid?.() ||
    (status.mode & 0o777) !== 0o700 ||
    realpathSync(path) !== path
  ) {
    throw new Error("platform_worker_release_checkpoint_invalid");
  }
}

function syncDirectory(path: string): void {
  const descriptor = openSync(
    path,
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    fsyncSync(descriptor);
  } finally {
    closeSync(descriptor);
  }
}

export type PlatformEnvironment = "staging" | "production";

const TARGETS = {
  staging: {
    origin: "https://app-staging.takosumi.com",
    workerName: "takosumi-staging",
    hostedService: "takosumi-hosted-staging",
  },
  production: {
    origin: "https://app.takosumi.com",
    workerName: "takosumi",
    hostedService: "takosumi-hosted",
  },
} as const satisfies Record<
  PlatformEnvironment,
  {
    readonly origin: string;
    readonly workerName: string;
    readonly hostedService: string;
  }
>;

const DASHBOARD_STORE_ORIGINS = {
  staging: "https://store-staging.takosumi.com",
  production: "https://store.takosumi.com",
} as const satisfies Record<PlatformEnvironment, string>;

export function platformTargetForEnvironment(environment: PlatformEnvironment) {
  return TARGETS[environment];
}

/**
 * Official hosted builds pin one environment-matched discovery Store. The OSS
 * dashboard build remains neutral when it is invoked outside this owner
 * release path, and users may still add other TCS servers at runtime.
 */
export function platformDashboardBuildEnvironment(
  environment: PlatformEnvironment,
): Record<string, string> {
  return {
    ...childEnvironment(),
    VITE_TAKOSUMI_TCS_STORE_URL: DASHBOARD_STORE_ORIGINS[environment],
  };
}

export interface PlatformReleasePlan {
  readonly kind: "takosumi.platform-worker-release-plan@v6";
  readonly createdAt: string;
  readonly environment: PlatformEnvironment;
  readonly sourceRepository: string;
  readonly sourceCommit: string;
  readonly sourceAuthoritySha256: string;
  readonly runnerImageProof: RunnerImageRuntimeInputPlanProof;
  readonly releaseNonce: string;
  readonly configPath: string;
  readonly configSha256: string;
  readonly closurePath: string;
  readonly closure: DashboardAssetSeal;
  readonly sealedConfigPath: string;
  readonly sealedConfigSha256: string;
  readonly uploadEntrypointPath: string;
  readonly checkpointPath: string;
  readonly restoreClosurePath: string;
  readonly restoreClosure: DashboardAssetSeal;
  readonly restoreSealedConfigPath: string;
  readonly restoreSealedConfigSha256: string;
  readonly restoreUploadEntrypointPath: string;
  readonly restoreDryRun: DashboardAssetSeal;
  readonly dashboardAssets: DashboardAssetSeal;
  readonly dryRun: DashboardAssetSeal;
  readonly secretNamesSha256: string;
  readonly predecessorVersionId: string;
  readonly predecessorContainer: PlatformContainerState;
  readonly releaseTag: string;
  readonly confirmation: string;
}

export type PlatformReleasePlanIdentity = Omit<
  PlatformReleasePlan,
  "releaseTag" | "confirmation"
>;

/**
 * Produce the exact immutable plan envelope written by the production planner.
 * Keeping tag and confirmation derivation here lets composition tests consume
 * production output instead of restating the runner-visible identity fields.
 */
export function createPlatformReleasePlan(
  identity: PlatformReleasePlanIdentity,
): PlatformReleasePlan {
  if (
    !isRunnerImageRuntimeInputPlanProof(
      identity.runnerImageProof,
      identity.runnerImageProof.image,
    ) ||
    identity.sourceAuthoritySha256 !==
    platformReleaseSourceAuthorityDigest({
      kind: "takosumi.platform-release-source@v1",
      repository: identity.sourceRepository,
      commit: identity.sourceCommit,
    })
  ) {
    throw new Error("platform_worker_release_plan_invalid");
  }
  const subject = {
    ...identity,
    releaseTag: platformReleaseTag(identity),
  };
  return {
    ...subject,
    confirmation: digest(new TextEncoder().encode(JSON.stringify(subject))),
  };
}

export type PlatformReadyEvidenceInput = Readonly<{
  plan: PlatformReleasePlan;
  completedAt: string;
  deployedVersionId: string;
  deployedContainer: PlatformContainerState;
  reviewer: string;
  lostAcknowledgement: boolean;
  recoverySource?: PlatformActionSource;
}>;

/** The exact ready-evidence envelope written after production readback. */
export function createPlatformReadyEvidence(
  input: PlatformReadyEvidenceInput,
) {
  const { plan } = input;
  return {
    kind: "takosumi.platform-worker-release-evidence@v3",
    status: "ready",
    completedAt: input.completedAt,
    environment: plan.environment,
    sourceRepository: plan.sourceRepository,
    sourceCommit: plan.sourceCommit,
    sourceAuthoritySha256: plan.sourceAuthoritySha256,
    ...(input.recoverySource
      ? {
          recoverySourceRepository: input.recoverySource.repository,
          recoverySourceCommit: input.recoverySource.commit,
          recoverySourceAuthoritySha256: input.recoverySource.authoritySha256,
        }
      : {}),
    configPath: plan.configPath,
    configSha256: plan.configSha256,
    sealedConfigSha256: plan.sealedConfigSha256,
    closureSha256: plan.closure.digest,
    dashboardAssetsSha256: plan.dashboardAssets.digest,
    dryRunSha256: plan.dryRun.digest,
    secretNamesSha256: plan.secretNamesSha256,
    predecessorVersionId: plan.predecessorVersionId,
    predecessorContainer: plan.predecessorContainer,
    deployedVersionId: input.deployedVersionId,
    deployedContainer: input.deployedContainer,
    releaseTag: plan.releaseTag,
    planConfirmation: plan.confirmation,
    reviewer: input.reviewer,
    lostAcknowledgement: input.lostAcknowledgement,
    reversal: {
      surface:
        plan.environment === "staging"
          ? "takosumi-platform-staging"
          : "takosumi-platform",
      action: "restore",
      planConfirmation: plan.confirmation,
      predecessorVersionId: plan.predecessorVersionId,
      predecessorContainer: plan.predecessorContainer,
    },
  } as const;
}

type Options =
  | {
      readonly action: "status";
      readonly config: string;
    }
  | {
      readonly action: "plan";
      readonly config: string;
      readonly runnerBuildEvidence: string;
      readonly planOut: string;
    }
  | {
      readonly action: "materialize-source";
      readonly config: string;
      readonly into: string;
    }
  | {
      readonly action: "execute";
      readonly plan: string;
      readonly confirmation: string;
      readonly reviewer: string;
      readonly evidence: string;
    }
  | {
      readonly action: "recover";
      readonly plan: string;
      readonly confirmation: string;
      readonly reviewer: string;
      readonly evidence: string;
    }
  | {
      readonly action: "restore";
      readonly plan: string;
      readonly confirmation: string;
      readonly reviewer: string;
      readonly evidence: string;
    };

export interface CommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export type PlatformReleaseCommand = (
  argv: readonly string[],
  stdin?: Uint8Array,
  cwd?: string,
  environment?: Record<string, string>,
) => Promise<CommandResult>;

export type PlatformReleasePlanClosureInput = Readonly<{
  closurePath: string;
  configSource: string;
  originalConfigPath: string;
  dashboardAssets: DashboardAssetSeal;
  sourceCommit: string;
  pathCustodyRoot: string;
}>;

/**
 * Programmatic plan dependencies. The CLI never accepts these; the explicit
 * seam lets tests exercise the production plan action without provider or
 * production filesystem authority.
 */
export type PlatformReleasePlanRuntime = Readonly<{
  repositoryRoot: string;
  assertCleanAndPushed: (environment: PlatformEnvironment) => Promise<void>;
  checkoutIdentity: () => Readonly<{ repository: string; commit: string }>;
  buildDashboard: (
    environment: PlatformEnvironment,
  ) => Promise<DashboardAssetSeal>;
  readPredecessor: (
    configSource: string,
    configPath: string,
    repositoryRoot: string,
    environment: PlatformEnvironment,
  ) => Promise<Readonly<{
    versionId: string;
    container: PlatformContainerState;
  }>>;
  createClosure: (
    input: PlatformReleasePlanClosureInput,
  ) => Promise<Awaited<ReturnType<typeof createPlatformDeployClosure>>>;
  readSecretNames: (configPath: string) => Promise<readonly string[]>;
  now: () => Date;
  nonce: () => string;
}>;

/**
 * Read-only status dependencies. The CLI uses the production command runner;
 * tests inject the same bounded command seam used by the release readbacks.
 * No Git, build, plan, or mutation capability belongs in this runtime.
 */
export type PlatformWorkerStatusRuntime = Readonly<{
  command: PlatformReleaseCommand;
  repositoryRoot?: string;
}>;

export type PlatformWorkerStatusReport = Readonly<{
  kind: "takosumi.platform-worker-status@v1";
  status: "ready";
  environment: PlatformEnvironment;
  workerName: string;
  versionId: string;
  hostedService: string;
  fetchHandler: true;
  bindings: readonly Readonly<{ name: string; type: string }>[];
  configSha256: string;
  runnerImage: string;
  container: Readonly<{
    id: string;
    name: string;
    state: string;
    version: string | number;
    image: string;
    ready: true;
    hasActiveRollout: false;
    health: Readonly<{
      failed: 0;
      starting: 0;
      scheduling: 0;
      errorCount: 0;
    }>;
  }>;
  sourcePin?: Readonly<{
    repository: string;
    commit: string;
    authoritySha256: string;
  }>;
}>;

export async function runPlatformWorkerRelease(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  planRuntime?: PlatformReleasePlanRuntime,
  statusRuntime?: PlatformWorkerStatusRuntime,
): Promise<void> {
  const options = parsePlatformWorkerReleaseArgs(argv);
  if (options.action === "status") {
    const report = await inspectPlatformWorkerStatus(
      options,
      environment,
      statusRuntime ?? { command: requiredCommand },
    );
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else if (options.action === "plan") {
    await plan(
      options,
      environment,
      planRuntime ?? productionPlatformReleasePlanRuntime(),
    );
  } else if (options.action === "materialize-source") {
    const pin = readPlatformReleaseSourcePin(options.config);
    await materializePinnedSource(pin, options.into);
    process.stdout.write(
      `${JSON.stringify(
        {
          kind: "takosumi.platform-release-source-materialized@v1",
          repository: pin.repository,
          commit: pin.commit,
          root: options.into,
        },
        null,
        2,
      )}\n`,
    );
  } else {
    platformReadbackHeaders(environment);
    if (options.action === "execute") await execute(options, environment);
    else if (options.action === "recover") await recover(options, environment);
    else await restore(options, environment);
  }
}

export type PlatformWorkerCodeNativeRead = (
  path: string,
) => Promise<Readonly<{ result: unknown; resultInfo: unknown }>>;

export type PlatformWorkerCodeRuntime = Readonly<{
  command?: PlatformReleaseCommand;
  repositoryRoot?: string;
  assertSelectedSource?: (configPath: string) => void;
  buildDashboard?: (
    environment: PlatformEnvironment,
  ) => Promise<DashboardAssetSeal>;
  runScopedGate?: () => Promise<void>;
  nativeRead?: PlatformWorkerCodeNativeRead;
  waitForVersionViewRetry?: (milliseconds: number) => Promise<void>;
  waitForServingVersionRetry?: (milliseconds: number) => Promise<void>;
  waitForRunnerStartupRetry?: (milliseconds: number) => Promise<void>;
  publicReadback?: (
    environment: PlatformEnvironment,
    versionId: string,
  ) => Promise<void>;
  loginStartReadback?: (versionId: string) => Promise<void>;
  apiKeyIssuerReadback?: (versionId: string) => Promise<void>;
  nonce?: () => string;
}>;

type PlatformWorkerCodeAuthority = Readonly<{
  versionId: string;
  version: PlatformWorkerCodeVersionAuthority;
  secrets: readonly string[];
  container: PlatformContainerState;
  topology: PlatformWorkerCodeTopology;
}>;

type PlatformWorkerCodeAuthoritySection = keyof PlatformWorkerCodeAuthority;

class PlatformWorkerCodeAuthorityDriftError extends Error {
  constructor(
    readonly sections: readonly PlatformWorkerCodeAuthoritySection[],
    readonly containerFields?: readonly string[],
  ) {
    super("platform_worker_code_authority_drift");
  }
}

/** Fixed integration-only lane. Full config/image release remains separate. */
export async function runPlatformWorkerCodeRelease(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  if (argv[0] === "confirm") {
    if (environment !== "staging") throw new Error("platform_worker_code_action_invalid");
    return confirmPlatformWorkerCode(argv.slice(1), runtime);
  }
  return runPlatformWorkerCodePublication(argv, environment, runtime);
}

/** Explicit two-binding authority transition; normal code-only keeps exact preservation. */
export async function runPlatformWorkerLoginAdmissionRelease(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  return runPlatformWorkerCodePublication(argv, environment, runtime, "login-admission");
}

type PinnedPlatformActivation = Readonly<{
  kind: "api-key" | "hosted-auth-maintenance";
  predecessor: string;
  dependencyVersion: string;
  entryDigest: string;
  dashboardDigest: string;
}>;

const hostedAuthMaintenanceFlag = "TAKOSUMI_HOSTED_AUTH_MAINTENANCE_ENABLED";

/** Exact already-deployed code, with only the staging shared API-key switch added. */
export async function runPlatformWorkerApiKeyActivation(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  const { config, ...pins } = parsePinnedPlatformActivationArgs(
    argv, environment, "--issuer-version", "platform_worker_api_key_activation_arguments_invalid",
  );
  return runPlatformWorkerCodePublication(
    ["apply", "--config", config], environment, runtime, { kind: "api-key", ...pins },
  );
}

/** Exact already-deployed code, with only the staging Hosted maintenance switch added. */
export async function runPlatformWorkerHostedAuthMaintenanceActivation(
  argv: readonly string[],
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerCodeRuntime = {},
): Promise<void> {
  const { config, ...pins } = parsePinnedPlatformActivationArgs(
    argv, environment, "--hosted-version", "platform_worker_hosted_auth_maintenance_activation_arguments_invalid",
  );
  return runPlatformWorkerCodePublication(
    ["apply", "--config", config], environment, runtime, { kind: "hosted-auth-maintenance", ...pins },
  );
}

function parsePinnedPlatformActivationArgs(
  argv: readonly string[],
  environment: PlatformEnvironment,
  dependencyFlag: "--issuer-version" | "--hosted-version",
  errorCode: string,
): Omit<PinnedPlatformActivation, "kind"> & { readonly config: string } {
  const [action, ...args] = argv;
  const options = new Map<string, string>();
  const invalid = () => new Error(errorCode);
  if (action !== "apply" || environment !== "staging" || args.length !== 10) throw invalid();
  for (let index = 0; index < args.length; index += 2) {
    const flag = args[index]!;
    if (options.has(flag)) throw invalid();
    options.set(flag, args[index + 1]!);
  }
  const config = options.get("--config") ?? "";
  const predecessor = options.get("--predecessor") ?? "";
  const dependencyVersion = options.get(dependencyFlag) ?? "";
  const entryDigest = options.get("--entry-digest") ?? "";
  const dashboardDigest = options.get("--dashboard-digest") ?? "";
  const versionId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
  if (!isAbsolute(config) || !versionId.test(predecessor) || !versionId.test(dependencyVersion) ||
    !SHA256.test(entryDigest) || !SHA256.test(dashboardDigest)) throw invalid();
  return { config, predecessor, dependencyVersion, entryDigest, dashboardDigest };
}

function platformPinnedActivationPredecessorSource(
  source: string,
  kind: PinnedPlatformActivation["kind"],
  errorCode: string,
): string {
  const apiKey = kind === "api-key";
  const name = apiKey ? "TAKOSUMI_SHARED_AUTH_API_KEYS" : hostedAuthMaintenanceFlag;
  const value = apiKey ? "enabled" : "1";
  const invalid = () => new Error(errorCode);
  const parse = (text: string): unknown => {
    try { return Bun.TOML.parse(text); } catch { throw invalid(); }
  };
  const config = parse(source);
  const origin = platformTargetForEnvironment("staging").origin;
  if (!record(config) || !record(config.vars) || config.vars.TAKOSUMI_ENVIRONMENT !== "staging" ||
    config.vars.TAKOSUMI_SHARED_AUTH_PROFILE !== "shared-account" ||
    config.vars.TAKOSUMI_SHARED_AUTH_ORIGIN !== origin ||
    (apiKey && config.vars.TAKOSUMI_ACCOUNTS_ISSUER !== origin) || config.vars[name] !== value) {
    throw invalid();
  }
  if (!apiKey && (!record(config.triggers) || !Array.isArray(config.triggers.crons) ||
    !config.triggers.crons.includes("*/5 * * * *"))) {
    throw invalid();
  }
  const lines = new RegExp(`^${name}[ \\t]*=[ \\t]*"${value}"[ \\t]*\\r?\\n`, "gmu");
  if (Array.from(source.matchAll(lines)).length !== 1) throw invalid();
  const before = source.replace(lines, "");
  const vars = { ...config.vars };
  delete vars[name];
  if (!platformWorkerCodeEqual(parse(before), { ...config, vars })) throw invalid();
  return before;
}

async function verifyPlatformApiKeyIssuer(version: string): Promise<void> {
  const response = await fetch(`${AUTH_STAGING_ISSUER}/readyz`, {
    redirect: "error", cache: "no-store", signal: AbortSignal.timeout(10_000),
  });
  if (!response.ok || response.headers.get("x-takosumi-worker-version") !== version ||
    response.headers.has("set-cookie")) {
    await response.body?.cancel().catch(() => {});
    throw new Error("platform_worker_api_key_activation_issuer_changed");
  }
  const readiness: unknown = await response.json();
  if (!record(readiness) || readiness.ok !== true || readiness.accountsSchemaHead !== 5) {
    throw new Error("platform_worker_api_key_activation_issuer_unready");
  }
}

const apiKeyIssuerDeployments = `/workers/scripts/${AUTH_STAGING_WORKER}/deployments`;
const hostedAuthMaintenanceDeployments = "/workers/scripts/takosumi-hosted-staging/deployments";
const pinnedPlatformActivationVersions = "/workers/scripts/takosumi-staging/versions?page=1&per_page=2";

function parseStagingCodeVersionArgs(args: readonly string[], action: "resume" | "confirm") {
  const extraFlag = action === "resume" ? "--predecessor" : "--entry-digest";
  const keys = new Set(["--config", "--version", "--tag", extraFlag]);
  const invalid = () => new Error(`platform_worker_code_${action}_arguments_invalid`);
  const values = new Map<string, string>();
  for (let index = 0; index < args.length; index += 2) {
    const key = args[index];
    const value = args[index + 1];
    if (!key || !keys.has(key) || values.has(key) || !value || value.startsWith("--")) throw invalid();
    values.set(key, value);
  }
  const config = values.get("--config");
  const version = values.get("--version");
  const tag = values.get("--tag");
  const expected = values.get(extraFlag);
  const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
  if (!config || !version || !uuid.test(version) || !expected ||
    (action === "resume" ? !uuid.test(expected) || expected === version : !SHA256.test(expected)) ||
    !tag || !/^tks-stg-code-[0-9a-f]{32}$/u.test(tag)) throw invalid();
  return { config: absolute(config), version, tag, expected };
}

async function confirmPlatformWorkerCode(args: readonly string[], runtime: PlatformWorkerCodeRuntime): Promise<void> {
  const { config, version, tag, expected } = parseStagingCodeVersionArgs(args, "confirm");
  const entryDigest = expected as `sha256:${string}`;
  const environment = "staging";
  const target = platformTargetForEnvironment(environment);
  const command = runtime.command ?? requiredCommand;
  const configBytes = readStablePhysicalBytes(config, "platform_worker_code_config_invalid");
  const source = new TextDecoder("utf-8", { fatal: true }).decode(configBytes);
  assertConfigTargetsSource(source, environment);
  const requiresLoginAdmission = assertPlatformLoginAdmission(source);
  const projection = createPlatformDryRunConfig(
    platformWorkerCodeWithoutMigrations(source),
    config,
    runtime.repositoryRoot ?? ROOT,
  );
  try {
    const assertServing = async () => {
      if (await readServingVersion(projection.path, command) !== version) {
        throw new Error("platform_worker_code_confirm_version_mismatch");
      }
    };
    await assertServing();
    const versionSource = await readPlatformWorkerCodeVersion(projection.path, version, command);
    assertPublishedVersion(versionSource, target.hostedService, version, tag, `takosumi-platform-staging-code ${entryDigest}`);
    const runnerImage = configuredRunnerImage(projection.path);
    const expectedSource = injectPlatformExecutionEvidencePins(source, {
      controllerArtifactDigest: entryDigest,
      runnerArtifactDigest: entryDigest,
      executorArtifactDigest: runnerImage.slice(runnerImage.lastIndexOf("@") + 1) as `sha256:${string}`,
    });
    const nativeRead = runtime.nativeRead ?? await platformWorkerCodeNativeReader(
      projection.path, platformContainerAccountIdFromConfig(projection.path), target.workerName, command,
    );
    const authority = await readPlatformWorkerCodeAuthority(
      projection.path, expectedSource, environment, false, command, nativeRead, { id: version, source: versionSource },
    );
    assertPlatformContainerComplete(authority.container, runnerImage);
    await readPlatformWorkerCodePublicEndpoints(environment, version, requiresLoginAdmission, runtime);
    await assertServing();
    assertPlatformWorkerCodeInputUnchanged(config, configBytes);
    projection.assertUnchanged();
    process.stdout.write(`${JSON.stringify({
      kind: "takosumi.platform-worker-staging-code-confirmation@v1",
      status: "verified",
      versionId: version,
      releaseTag: tag,
      entryDigest,
      configSha256: digest(configBytes),
      loginStartVerified: requiresLoginAdmission,
    })}\n`);
  } finally {
    projection.dispose();
  }
}

async function readPlatformWorkerCodePublicEndpoints(
  environment: "staging",
  version: string,
  requiresLoginAdmission: boolean,
  runtime: PlatformWorkerCodeRuntime,
): Promise<void> {
  await (runtime.publicReadback ?? verifyPublicReadback)(environment, version);
  if (requiresLoginAdmission) {
    await (runtime.loginStartReadback ?? ((versionId) => verifyPlatformLoginStart({
      origin: platformTargetForEnvironment(environment).origin,
      issuer: AUTH_STAGING_ISSUER,
      versionId,
      headers: platformReadbackHeaders(environment),
    })))(version);
  }
}

/**
 * A later recovery runner may execute from a descendant of the source pin,
 * but it may not change any input to the Worker or dashboard build.
 */
function assertStagingCodeResumeSource(configPath: string): string {
  const pin = readPlatformReleaseSourcePin(configPath);
  const checkout = platformActionSourceRuntime.checkoutIdentity();
  if (!sameGitRemote(pin.repository, checkout.repository) ||
    !isAncestor(pin.commit, checkout.commit)) {
    throw new Error("platform_worker_code_resume_source_drift");
  }
  const toolPaths = new Set([
    "scripts/deploy.mjs",
    "scripts/platform-worker-release.ts",
    "tests/scripts/platform_worker_release_test.ts",
  ]);
  const files = [
    ...git(["--no-replace-objects", "diff", "--no-renames", "--name-only", "-z", pin.commit, "--"]).split("\0"),
    ...git(["ls-files", "--others", "--exclude-standard", "-z"]).split("\0"),
  ];
  if (files.some((path) => path && !toolPaths.has(path))) {
    throw new Error("platform_worker_code_resume_source_drift");
  }
  return `${platformReleaseSourceAuthorityDigest(pin)}:${checkout.commit}`;
}

export function cleanStagingCodeSource(
  root: string,
  configPath: string,
  configSha256: string,
): Readonly<{
  sourceCommit: string;
  sourceTree: string;
  sourceAuthoritySha256: string;
  configSha256: string;
}> | undefined {
  try {
    const pin = readPlatformReleaseSourcePin(configPath);
    const gitSource = (...args: string[]) =>
      gitAt(root, ["--no-replace-objects", "--no-optional-locks", ...args]);
    if (
      gitSource("rev-parse", "HEAD").trim() !== pin.commit ||
      !sameGitRemote(gitSource("remote", "get-url", "origin").trim(), pin.repository) ||
      gitSource("for-each-ref", "--format=%(refname)", "refs/replace").trim() ||
      // Skip-worktree and assume-unchanged entries can hide different bytes.
      gitSource("ls-files", "-v", "-z").split("\0").some(
        (entry) => entry && !entry.startsWith("H "),
      ) ||
      gitSource(
        "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
        "-c", "core.filemode=true", "-c", "core.symlinks=true",
        "status", "--porcelain=v1", "--untracked-files=all", "--ignore-submodules=none",
      ).trim()
    ) return undefined;
    const sourceTree = gitSource("rev-parse", `${pin.commit}^{tree}`).trim();
    if (!/^[0-9a-f]{40}$/u.test(sourceTree)) return undefined;
    return {
      sourceCommit: pin.commit,
      sourceTree,
      sourceAuthoritySha256: platformReleaseSourceAuthorityDigest(pin),
      configSha256,
    };
  } catch {
    // Integration code publication also supports dirty or unprovable source.
    return undefined;
  }
}

async function runPlatformWorkerCodePublication(
  argv: readonly string[],
  environment: PlatformEnvironment,
  runtime: PlatformWorkerCodeRuntime,
  transition?: "login-admission" | PinnedPlatformActivation,
): Promise<void> {
  const addLoginAdmission = transition === "login-admission";
  const activation = typeof transition === "object" ? transition : undefined;
  const hostedMaintenance = activation?.kind === "hosted-auth-maintenance";
  const resultKind = hostedMaintenance ? "takosumi.platform-worker-staging-hosted-auth-maintenance@v1"
    : activation ? "takosumi.platform-worker-staging-api-keys@v1"
    : addLoginAdmission ? "takosumi.platform-worker-staging-login-admission@v1" : "takosumi.platform-worker-staging-code@v1";
  const activationError = (reason: string) => `platform_worker_${
    hostedMaintenance ? "hosted_auth_maintenance" : "api_key"
  }_activation_${reason}`;
  if (environment !== "staging" ||
    (argv[0] !== "apply" && (argv[0] !== "resume" || transition))) {
    throw new Error("platform_worker_code_action_invalid");
  }
  platformReadbackHeaders(environment);
  const resume = argv[0] === "resume" ? parseStagingCodeVersionArgs(argv.slice(1), "resume") : undefined;
  const parsed = resume ?? parsePlatformWorkerReleaseArgs(["status", ...argv.slice(1)]);
  if ("action" in parsed && parsed.action !== "status") {
    throw new Error("platform_worker_code_arguments_invalid");
  }
  const command = runtime.command ?? requiredCommand;
  const waitForVersionViewRetry = runtime.waitForVersionViewRetry ?? Bun.sleep;
  const root = runtime.repositoryRoot ?? ROOT;
  const configBytes = readStablePhysicalBytes(
    parsed.config,
    "platform_worker_code_config_invalid",
  );
  const configSource = new TextDecoder("utf-8", { fatal: true }).decode(
    configBytes,
  );
  assertConfigTargetsSource(configSource, environment);
  const requiresLoginAdmission = assertPlatformLoginAdmission(configSource);
  const predecessorSource = addLoginAdmission
    ? platformLoginAdmissionPredecessorSource(configSource, platformTargetForEnvironment(environment).origin)
    : activation
    ? platformPinnedActivationPredecessorSource(configSource, activation.kind, activationError("config_invalid"))
    : configSource;
  const assertSource = () => {
    if (runtime.assertSelectedSource) return runtime.assertSelectedSource(parsed.config);
    if (resume) return assertStagingCodeResumeSource(parsed.config);
    const pin = readPlatformReleaseSourcePin(parsed.config);
    assertPinnedSourceRoot(pin);
    return pin.commit;
  };
  const sourceFence = assertSource();
  const configSha256 = digest(configBytes);
  const readCleanSource = () => cleanStagingCodeSource(root, parsed.config, configSha256);
  let sourceProvenance = !resume && !addLoginAdmission ? readCleanSource() : undefined;
  const retainSourceProvenance = () => {
    if (sourceProvenance && !platformWorkerCodeEqual(sourceProvenance, readCleanSource())) {
      sourceProvenance = undefined;
    }
    if (activation && !runtime.assertSelectedSource && !sourceProvenance) {
      throw new Error(activationError("source_drift"));
    }
  };
  if (activation && !runtime.assertSelectedSource && !sourceProvenance) {
    throw new Error(activationError("source_drift"));
  }

  const initialConfig = createPlatformDryRunConfig(
    platformWorkerCodeWithoutMigrations(configSource),
    parsed.config,
    root,
  );
  let finalConfig: PlatformDryRunConfig | undefined;
  let activationConfig: PlatformDryRunConfig | undefined;
  let initialOutput: string | undefined;
  let finalOutput: string | undefined;
  let assetsCustody: string | undefined;
  let assertAssetsUnchanged = () => {};
  let mutation: "none" | "upload" | "activate" = "none";
  let predecessorVersionId = "unknown";
  let releaseTag = "unknown";
  let artifacts: { entryDigest: string; dashboardDigest: string } | undefined;
  let candidateVersionId: string | undefined;
  let observedServingVersionId: string | undefined;
  try {
    const runnerImage = configuredRunnerImage(initialConfig.path);
    const workerName = platformTargetForEnvironment(environment).workerName;
    const nativeRead =
      runtime.nativeRead ??
      (await platformWorkerCodeNativeReader(
        initialConfig.path,
        platformContainerAccountIdFromConfig(initialConfig.path),
        workerName,
        command,
        activation?.kind,
      ));
    const assertActivationDependency = async () => {
      if (!activation) return;
      if (activation.kind === "api-key") {
        await (runtime.apiKeyIssuerReadback ?? verifyPlatformApiKeyIssuer)(activation.dependencyVersion);
      }
      const { result: live } = await nativeRead(hostedMaintenance ? hostedAuthMaintenanceDeployments : apiKeyIssuerDeployments);
      if (!record(live) || !Array.isArray(live.deployments) ||
        !record(live.deployments[0]) ||
        parseServingVersion(JSON.stringify(live.deployments[0])) !== activation.dependencyVersion) {
        throw new Error(activationError(hostedMaintenance ? "hosted_changed" : "issuer_changed"));
      }
    };
    const readAuthority = (
      path: string,
      source: string,
      priorPins: boolean,
      servingVersion?: Readonly<{ id: string; source: string }>,
    ) =>
      readPlatformWorkerCodeAuthority(
        path,
        source,
        environment,
        priorPins,
        command,
        nativeRead,
        servingVersion,
        priorPins && activation
          ? [activation.entryDigest, activation.entryDigest, runnerImage.slice(runnerImage.lastIndexOf("@") + 1)]
          : undefined,
      );
    let baseline = await readAuthority(initialConfig.path, predecessorSource, true);
    predecessorVersionId = baseline.versionId;
    if (!transition && !resume && isPlatformCodeRunnerStarting(baseline.container, runnerImage)) {
      const ready = await waitForPlatformCodeRunnerStartup(
        initialConfig.path,
        baseline.container,
        runnerImage,
        runtime.command,
        runtime.waitForRunnerStartupRetry ?? Bun.sleep,
      );
      const current = await readAuthority(initialConfig.path, predecessorSource, true);
      assertPlatformWorkerCodeAuthorityUnchanged({ ...baseline, container: ready }, current, true);
      assertPlatformWorkerCodeInputUnchanged(parsed.config, configBytes);
      if (assertSource() !== sourceFence) throw new Error("platform_worker_code_startup_source_drift");
      baseline = current;
    }
    if (resume && predecessorVersionId !== resume.expected) {
      throw new Error("platform_worker_code_resume_predecessor_changed");
    }
    if (activation && (predecessorVersionId !== activation.predecessor ||
      (hostedMaintenance && baseline.secrets.includes(hostedAuthMaintenanceFlag)))) {
      throw new Error(activationError("predecessor_changed"));
    }
    await assertActivationDependency();
    assertPlatformContainerComplete(baseline.container, runnerImage);

    await (runtime.runScopedGate ??
      (() => runPlatformWorkerCodeGate(command, root)))();
    const dashboard = await (runtime.buildDashboard ??
      ((selected) => buildPlatformDashboardOnce(selected, command, root)))(
      environment,
    );
    if (activation) {
      if (dashboard.digest !== activation.dashboardDigest) {
        throw new Error(activationError("artifact_changed"));
      }
      assetsCustody = createGlobalTransientDirectory("takosumi-code-asset-custody-");
    }
    const uploadAssets = assetsCustody ? join(assetsCustody, "dashboard") : resolve(root, "dashboard/dist");
    if (assetsCustody) {
      copyExactAssetTree(resolve(root, "dashboard/dist"), uploadAssets, dashboard);
      const identity = physicalTreeIdentitySeal(uploadAssets);
      assertAssetsUnchanged = () => {
        if (!platformWorkerCodeEqual(identity, physicalTreeIdentitySeal(uploadAssets))) {
          throw new Error(activationError("artifact_changed"));
        }
      };
    }

    initialOutput = createGlobalTransientDirectory("takosumi-code-dry-run-");
    const initialSeal = await buildPlatformWorkerCodeDryRunSeal(
      initialConfig.path,
      initialOutput,
      command,
      root,
    );
    const initialEntry = platformWorkerCodeEntrypoint(
      initialSeal,
      initialOutput,
    );
    const pins = platformExecutionEvidenceReleasePins(
      readStablePhysicalBytes(
        initialEntry,
        "platform_worker_code_bundle_invalid",
      ),
      runnerImage,
    );
    const finalSource = injectPlatformExecutionEvidencePins(configSource, pins);
    finalConfig = createPlatformDryRunConfigForPaths(
      platformWorkerCodeWithoutMigrations(finalSource),
      parsed.config,
      resolve(root, "deploy/platform/entry-worker.ts"),
      uploadAssets,
    );
    const bundleOutput = createGlobalTransientDirectory("takosumi-code-sealed-");
    finalOutput = bundleOutput;
    const finalSeal = await buildPlatformWorkerCodeDryRunSeal(
      finalConfig.path,
      bundleOutput,
      command,
      root,
    );
    const bundleIdentity = hostedMaintenance ? physicalTreeIdentitySeal(bundleOutput) : undefined;
    const assertBundleUnchanged = () => {
      if (bundleIdentity && !platformWorkerCodeEqual(bundleIdentity, physicalTreeIdentitySeal(bundleOutput))) {
        throw new Error(activationError("artifact_changed"));
      }
    };
    const finalEntry = platformWorkerCodeEntrypoint(finalSeal, bundleOutput);
    const finalBytes = readStablePhysicalBytes(
      finalEntry,
      "platform_worker_code_bundle_invalid",
    );
    const entryDigest = digest(finalBytes);
    if (entryDigest !== pins.controllerArtifactDigest) {
      throw new Error("platform_worker_code_bundle_digest_drift");
    }
    if (activation && entryDigest !== activation.entryDigest) {
      throw new Error(activationError("artifact_changed"));
    }
    artifacts = { entryDigest, dashboardDigest: dashboard.digest };

    const assertLocalReleaseInputsUnchanged = () => {
      assertPlatformWorkerCodeInputUnchanged(parsed.config, configBytes);
      initialConfig.assertUnchanged();
      finalConfig!.assertUnchanged();
      retainSourceProvenance();
      assertAssetsUnchanged();
    };
    const assertPredecessorUnchanged = async () => {
      const immediate = await readAuthority(initialConfig.path, predecessorSource, true);
      assertPlatformWorkerCodeAuthorityUnchanged(baseline, immediate, true);
      if (resume && assertSource() !== sourceFence) {
        throw new Error("platform_worker_code_resume_source_drift");
      }
      if (activation && assertSource() !== sourceFence) {
        throw new Error(activationError("source_drift"));
      }
      await assertActivationDependency();
      if (!hostedMaintenance) assertLocalReleaseInputsUnchanged();
      if (activation && await readServingVersion(initialConfig.path, command) !== baseline.versionId) {
        throw new Error(activationError("predecessor_changed"));
      }
    };

    const releaseMessage = `takosumi-platform-staging-code ${entryDigest}`;
    const assertActivationUploadHistory = async (candidate?: string) => {
      if (!activation) return;
      const { result: versions } = await nativeRead(pinnedPlatformActivationVersions);
      assertPinnedPlatformActivationUploadHistory(
        versions, activation.predecessor, candidate, activationError("secret_predecessor_changed"),
      );
    };
    let deployedVersionId: string;
    if (resume) {
      releaseTag = resume.tag;
      deployedVersionId = resume.version;
    } else {
      if (!hostedMaintenance) await assertActivationUploadHistory();
      await assertPredecessorUnchanged();
      const nonce = (runtime.nonce ?? (() => randomBytes(16).toString("hex")))();
      if (!/^[0-9a-f]{32}$/u.test(nonce)) {
        throw new Error("platform_worker_code_nonce_invalid");
      }
      releaseTag = `tks-stg-code-${nonce}`;
      // Hosted inherits from the latest upload, so Version history must be the final provider read.
      if (hostedMaintenance) {
        await assertActivationUploadHistory();
        assertLocalReleaseInputsUnchanged();
      }
      assertBundleUnchanged();
      mutation = "upload";
      const upload = await command(
        [
          WRANGLER,
          "versions",
          "upload",
          finalEntry,
          "--no-bundle",
          "--config",
          finalConfig.path,
          "--tag",
          releaseTag,
          "--message",
          releaseMessage,
          "--strict",
        ],
        undefined,
        root,
      );
      deployedVersionId = parseUploadedVersion(`${upload.stdout}\n${upload.stderr}`);
      candidateVersionId = deployedVersionId;
    }
    const candidate = resume
      ? {
          source: await readPlatformWorkerCodeVersion(finalConfig.path, deployedVersionId, command),
          retried: false,
        }
      : await readPlatformWorkerCodeVersionWithRetry(
          finalConfig.path,
          deployedVersionId,
          command,
          waitForVersionViewRetry,
        );
    const uploaded = assertPlatformWorkerCodeVersionMatchesConfig(
      candidate.source,
      finalSource,
      platformTargetForEnvironment(environment).hostedService,
      baseline.secrets,
    );
    assertPublishedVersion(
      candidate.source,
      platformTargetForEnvironment(environment).hostedService,
      deployedVersionId,
      releaseTag,
      releaseMessage,
    );
    assertPlatformWorkerCodeStableVersion(baseline.version, uploaded);
    candidateVersionId = deployedVersionId;
    // Resume and delayed upload readback can outlive the preceding authority check.
    if (!hostedMaintenance) await assertActivationUploadHistory(deployedVersionId);
    if (resume || activation || candidate.retried) await assertPredecessorUnchanged();

    activationConfig = createPlatformWorkerCodeActivationConfig(
      workerName,
      platformContainerAccountIdFromConfig(initialConfig.path),
    );
    if (hostedMaintenance) {
      await assertActivationUploadHistory(deployedVersionId);
      assertLocalReleaseInputsUnchanged();
      activationConfig.assertUnchanged();
    }
    assertBundleUnchanged();
    mutation = "activate";
    await command(
      [
        WRANGLER,
        "versions",
        "deploy",
        `${deployedVersionId}@100%`,
        "--config",
        activationConfig.path,
        "--message",
        releaseMessage,
        "--yes",
      ],
      undefined,
      root,
    );
    const servingVersionId = await waitForExactServingVersion(
      finalConfig.path,
      deployedVersionId,
      predecessorVersionId,
      command,
      {
        delays: [1_000, 2_000, 4_000, 8_000, ...Array<number>(11).fill(15_000)],
        wait: runtime.waitForServingVersionRetry,
      },
    );
    const activatedVersion = await readPlatformWorkerCodeVersionWithRetry(
      finalConfig.path,
      servingVersionId,
      command,
      waitForVersionViewRetry,
    );
    const deployed = await readAuthority(finalConfig.path, finalSource, false, {
      id: servingVersionId, source: activatedVersion.source,
    });
    observedServingVersionId = deployed.versionId;
    assertPlatformWorkerCodeAuthorityUnchanged(baseline, deployed, false);
    if (activatedVersion.retried) {
      observedServingVersionId = await readServingVersion(finalConfig.path, command);
      if (observedServingVersionId !== servingVersionId) {
        throw new Error("platform_worker_release_concurrent_version");
      }
    }
    assertPlatformWorkerCodeInputUnchanged(parsed.config, configBytes);
    activationConfig.assertUnchanged();
    await readPlatformWorkerCodePublicEndpoints(environment, deployedVersionId, requiresLoginAdmission && !hostedMaintenance, runtime);
    await assertActivationDependency();
    assertAssetsUnchanged();
    retainSourceProvenance();
    if (activation && await readServingVersion(finalConfig.path, command) !== deployedVersionId) {
      throw new Error("platform_worker_release_concurrent_version");
    }
    assertBundleUnchanged();
    process.stdout.write(
      `${JSON.stringify({
        kind: resultKind,
        status: "ready",
        predecessorVersionId,
        deployedVersionId,
        releaseTag,
        entryDigest,
        dashboardDigest: dashboard.digest,
        ...(hostedMaintenance ? { hostedVersionId: activation.dependencyVersion } : {}),
        ...(sourceProvenance ? { sourceProvenance } : {}),
        ...(resume ? { resumedUpload: true } : {}),
        historicalRollbackOwner: "takosumi-platform-staging",
      })}\n`,
    );
  } catch (error) {
    if (mutation === "none") throw error;
    process.stdout.write(
      `${JSON.stringify({
        kind: resultKind,
        status: "incomplete",
        predecessorVersionId,
        releaseTag,
        mutation,
        ...artifacts,
        ...(hostedMaintenance ? { expectedHostedVersionId: activation.dependencyVersion } : {}),
        candidateVersionId,
        observedServingVersionId,
        authorityDrift: error instanceof PlatformWorkerCodeAuthorityDriftError
          ? error.sections
          : undefined,
        containerDriftFields: error instanceof PlatformWorkerCodeAuthorityDriftError
          ? error.containerFields
          : undefined,
        loginStartFailure: error instanceof PlatformLoginStartReadbackError
          ? error.diagnostic
          : undefined,
        recoveryStatus:
          "read the tagged Version and deployment history before rollback or forward repair; no mutation was retried",
        historicalRollbackOwner: "takosumi-platform-staging",
      })}\n`,
    );
    throw new Error("platform_worker_code_release_incomplete", { cause: error });
  } finally {
    activationConfig?.dispose();
    finalConfig?.dispose();
    initialConfig.dispose();
    if (initialOutput) rmSync(initialOutput, { recursive: true, force: true });
    if (finalOutput) rmSync(finalOutput, { recursive: true, force: true });
    if (assetsCustody) rmSync(assetsCustody, { recursive: true, force: true });
  }
}

/** Wrangler inherits secrets from the prior upload. Refuse any intervening Version. */
function assertPinnedPlatformActivationUploadHistory(
  history: unknown, predecessor: string, candidate: string | undefined, errorCode: string,
): void {
  const invalid = () => new Error(errorCode);
  if (!record(history) || !Array.isArray(history.items) || history.items.length < 1 || history.items.length > 2) {
    throw invalid();
  }
  const [latest, previous] = history.items;
  if (!record(latest) || latest.id !== (candidate ?? predecessor) ||
    typeof latest.number !== "number" || !Number.isSafeInteger(latest.number) || latest.number < 1) throw invalid();
  if (previous !== undefined && (!record(previous) || typeof previous.id !== "string" ||
    !VERSION.test(previous.id) || previous.id === latest.id || previous.number !== latest.number - 1)) throw invalid();
  if (candidate !== undefined && (!record(previous) || previous.id !== predecessor)) throw invalid();
}

async function readPlatformWorkerCodeAuthority(
  configPath: string,
  source: string,
  environment: "staging",
  allowPriorPins: boolean,
  command: PlatformReleaseCommand,
  nativeRead: PlatformWorkerCodeNativeRead,
  servingVersion?: Readonly<{ id: string; source: string }>,
  expectedPriorPins?: readonly string[],
): Promise<PlatformWorkerCodeAuthority> {
  const topology = await readPlatformWorkerCodeTopology(
    source,
    platformTargetForEnvironment(environment).workerName,
    nativeRead,
  );
  const versionId = servingVersion?.id ?? await readServingVersion(configPath, command);
  const [versionSource, secrets, container] = await Promise.all([
    servingVersion?.source ?? readPlatformWorkerCodeVersion(configPath, versionId, command),
    readSecretNames(configPath, command),
    readPlatformContainer(configPath, environment, command),
  ]);
  return {
    versionId,
    version: assertPlatformWorkerCodeVersionMatchesConfig(
      versionSource,
      source,
      platformTargetForEnvironment(environment).hostedService,
      secrets,
      { allowPriorPins, expectedPriorPins },
    ),
    secrets,
    container,
    topology,
  };
}

async function readPlatformWorkerCodeVersion(
  configPath: string,
  versionId: string,
  command: PlatformReleaseCommand,
): Promise<string> {
  return (
    await command([
      WRANGLER,
      "versions",
      "view",
      versionId,
      "--config",
      configPath,
      "--json",
    ])
  ).stdout;
}

async function readPlatformWorkerCodeVersionWithRetry(
  configPath: string,
  versionId: string,
  command: PlatformReleaseCommand,
  wait: (milliseconds: number) => Promise<void>,
): Promise<{ source: string; retried: boolean }> {
  const delays = [1_000, 2_000, 4_000, 8_000, ...Array<number>(7).fill(15_000)];
  const viewCommand = [WRANGLER, "versions", "view", versionId].join(" ").slice(0, 256);
  for (let attempt = 0; ; attempt += 1) {
    try {
      const source = await readPlatformWorkerCodeVersion(configPath, versionId, command);
      return { source, retried: attempt > 0 };
    } catch (error) {
      const delay = delays[attempt];
      if (
        delay === undefined ||
        !(error instanceof PlatformCommandError) ||
        error.command !== viewCommand ||
        error.exitCode !== 1 ||
        error.timedOut ||
        !/\[code: 100146\]/u.test(error.stderr)
      ) {
        throw error;
      }
      await wait(delay);
    }
  }
}

function assertPlatformWorkerCodeStableVersion(
  baseline: PlatformWorkerCodeVersionAuthority,
  current: PlatformWorkerCodeVersionAuthority,
): void {
  if (!platformWorkerCodeEqual(baseline, current)) {
    throw new PlatformWorkerCodeAuthorityDriftError(["version"]);
  }
}

function assertPlatformWorkerCodeAuthorityUnchanged(
  baseline: PlatformWorkerCodeAuthority,
  current: PlatformWorkerCodeAuthority,
  sameVersion: boolean,
): void {
  const sections: PlatformWorkerCodeAuthoritySection[] = [];
  if (sameVersion && baseline.versionId !== current.versionId) {
    sections.push("versionId");
  }
  for (const section of ["secrets", "container", "topology", "version"] as const) {
    if (!platformWorkerCodeEqual(baseline[section], current[section])) {
      sections.push(section);
    }
  }
  if (sections.length > 0) {
    const containerFields = sections.includes("container")
      ? platformContainerDriftFields(baseline.container, current.container)
      : undefined;
    throw new PlatformWorkerCodeAuthorityDriftError(sections, containerFields);
  }
}

function platformContainerDriftFields(
  baseline: PlatformContainerState,
  current: PlatformContainerState,
): string[] {
  const details = ["id", "name", "state", "image", "version", "hasActiveRollout"] as const;
  const health = ["failed", "starting", "scheduling", "errorCount"] as const;
  return [
    ...details.filter((field) => !Object.is(baseline[field], current[field])),
    ...health.filter((field) => !Object.is(baseline.health[field], current.health[field]))
      .map((field) => `health.${field}`),
  ];
}

function isPlatformCodeRunnerStarting(container: PlatformContainerState, image: string): boolean {
  const { failed, starting, scheduling, errorCount } = container.health;
  return container.image === image &&
    (container.state === "active" || container.state === "ready" || container.state === "provisioning") &&
    !container.hasActiveRollout && failed === 0 && errorCount === 0 &&
    (starting > 0 || scheduling > 0);
}

/** Wait before any build, and only while the original Runner is starting. */
async function waitForPlatformCodeRunnerStartup(
  configPath: string,
  original: PlatformContainerState,
  image: string,
  command: PlatformReleaseCommand | undefined,
  wait: (milliseconds: number) => Promise<void>,
): Promise<PlatformContainerState> {
  const deadline = performance.now() + 120_000;
  const deadlineError = () => new Error("platform_worker_code_runner_startup_timeout");
  const read: PlatformReleaseCommand = (argv, stdin, cwd, environment) => {
    const remaining = Math.ceil(deadline - performance.now());
    if (remaining <= 0) throw deadlineError();
    return command
      ? command(argv, stdin, cwd, environment)
      : runPlatformStartupRead(argv, remaining, cwd, environment);
  };
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await wait(Math.min(15_000, remaining));
    if (performance.now() >= deadline) break;
    // Require the ordinary list/detail pair to agree during startup; a
    // rollout bridge is not evidence that the original Runner merely started.
    const summary = await readPlatformContainerSummary(configPath, original.name, read);
    if (summary.id !== original.id || summary.version !== original.version || summary.image !== image) {
      throw new Error("platform_worker_code_startup_runner_drift");
    }
    const detail = await readPlatformContainerInfo(configPath, original.id, read);
    const current = parsePlatformContainerDetail(summary, detail);
    if (performance.now() >= deadline) break;
    if (isPlatformCodeRunnerStarting(current, image)) continue;
    assertPlatformContainerComplete(current, image);
    return current;
  }
  throw deadlineError();
}

function assertPlatformWorkerCodeInputUnchanged(
  configPath: string,
  expected: Uint8Array,
): void {
  if (
    digest(
      readStablePhysicalBytes(
        configPath,
        "platform_worker_code_config_invalid",
      ),
    ) !== digest(expected)
  ) {
    throw new Error("platform_worker_code_config_drift");
  }
}

function platformWorkerCodeWithoutMigrations(source: string): string {
  let removed = 0;
  let skipping = false;
  const projected = source
    .split(/(?<=\n)/u)
    .filter((line) => {
      const heading =
        /^\s*(\[\[?[^\]\r\n]+\]?\])\s*(?:#.*)?$/u.exec(line);
      if (heading) {
        skipping = heading[1] === "[[migrations]]";
        if (skipping) removed += 1;
      }
      return !skipping;
    })
    .join("");
  if (removed === 0 || /\[\[migrations\]\]/u.test(projected)) {
    throw new Error("platform_worker_code_migration_projection_invalid");
  }
  return projected;
}

function createPlatformWorkerCodeActivationConfig(
  workerName: string,
  accountId: string,
): PlatformDryRunConfig {
  if (
    !/^[a-z0-9-]{1,64}$/u.test(workerName) ||
    !/^[0-9a-f]{32}$/u.test(accountId)
  ) {
    throw new Error("platform_worker_code_activation_config_invalid");
  }
  const directory = createGlobalTransientDirectory("takosumi-code-activate-");
  const path = join(directory, "wrangler.toml");
  writePrivate(
    path,
    new TextEncoder().encode(
      `name = ${JSON.stringify(workerName)}\naccount_id = ${JSON.stringify(accountId)}\n`,
    ),
  );
  chmodSync(path, 0o400);
  const expected = digest(
    readStablePhysicalBytes(
      path,
      "platform_worker_code_activation_config_invalid",
    ),
  );
  return {
    path,
    assertUnchanged: () => {
      if (
        digest(
          readStablePhysicalBytes(
            path,
            "platform_worker_code_activation_config_invalid",
          ),
        ) !== expected
      ) {
        throw new Error("platform_worker_code_activation_config_invalid");
      }
    },
    dispose: () => rmSync(directory, { recursive: true, force: true }),
  };
}

async function buildPlatformWorkerCodeDryRunSeal(
  configPath: string,
  output: string,
  command: PlatformReleaseCommand,
  root: string,
): Promise<DashboardAssetSeal> {
  await command(
    [
      WRANGLER,
      "versions",
      "upload",
      "--dry-run",
      "--outdir",
      output,
      "--strict",
      "--config",
      configPath,
    ],
    undefined,
    root,
  );
  return dashboardAssetTreeSeal(output);
}

function platformWorkerCodeEntrypoint(
  seal: DashboardAssetSeal,
  output: string,
): string {
  const entries = seal.entries.filter(
    (entry) => !entry.path.includes("/") && entry.path.endsWith(".js"),
  );
  if (entries.length !== 1) {
    throw new Error("platform_worker_code_dry_run_entrypoint_invalid");
  }
  return join(output, entries[0]!.path);
}

async function runPlatformWorkerCodeGate(
  command: PlatformReleaseCommand,
  root: string,
): Promise<void> {
  await command(
    ["bun", "run", "check:cloudflare-worker-build"],
    undefined,
    root,
  );
}

export async function buildPlatformDashboardOnce(
  environment: PlatformEnvironment,
  command: PlatformReleaseCommand,
  root: string,
): Promise<DashboardAssetSeal> {
  // Both the official deterministic plan and routine code lane enter here.
  // Refuse before building anything; dependency installation is preparation.
  try {
    accessSync(resolve(root, "docs/node_modules/.bin/vitepress"), constants.X_OK);
  } catch {
    throw new Error(
      "platform_worker_release_docs_dependencies_missing: run npm ci --prefix docs --include=dev --no-audit --no-fund before release",
    );
  }
  await command(
    ["bun", "run", "build"],
    undefined,
    resolve(root, "dashboard"),
    platformDashboardBuildEnvironment(environment),
  );
  await command(["bun", "run", "app-docs:build"], undefined, root);
  return dashboardAssetTreeSeal(resolve(root, "dashboard/dist"));
}

function productionPlatformReleasePlanRuntime(): PlatformReleasePlanRuntime {
  return {
    repositoryRoot: ROOT,
    assertCleanAndPushed: (environment) => assertCleanAndPushed(ROOT, environment),
    checkoutIdentity: () => ({
      repository: gitAt(ROOT, ["remote", "get-url", "origin"]).trim(),
      commit: gitAt(ROOT, ["rev-parse", "HEAD"]).trim(),
    }),
    buildDashboard: buildDeterministicDashboard,
    readPredecessor: async (
      configSource,
      configPath,
      repositoryRoot,
      environment,
    ) => {
      const operatorConfig = createPlatformDryRunConfig(
        configSource,
        configPath,
        repositoryRoot,
      );
      try {
        return {
          versionId: await readServingVersion(operatorConfig.path),
          container: await readPlatformContainer(
            operatorConfig.path,
            environment,
          ),
        };
      } finally {
        operatorConfig.dispose();
      }
    },
    createClosure: (input) =>
      createPlatformDeployClosure(
        input.closurePath,
        input.configSource,
        input.originalConfigPath,
        input.dashboardAssets,
        input.sourceCommit,
        { pathCustodyRoot: input.pathCustodyRoot },
      ),
    readSecretNames,
    now: () => new Date(),
    nonce: () => randomBytes(16).toString("hex"),
  };
}

export function parsePlatformWorkerReleaseArgs(
  argv: readonly string[],
): Options {
  const [action, ...rest] = argv;
  if (
    action !== "status" &&
    action !== "plan" &&
    action !== "materialize-source" &&
    action !== "execute" &&
    action !== "recover" &&
    action !== "restore"
  ) {
    throw new Error("platform_worker_release_action_invalid");
  }
  const values = new Map<string, string>();
  for (let index = 0; index < rest.length; index += 2) {
    const key = rest[index];
    const value = rest[index + 1];
    if (
      !key?.startsWith("--") ||
      value === undefined ||
      value.startsWith("--")
    ) {
      throw new Error("platform_worker_release_arguments_invalid");
    }
    if (values.has(key))
      throw new Error("platform_worker_release_argument_duplicate");
    values.set(key, value);
  }
  const allowed =
    action === "status"
      ? ["--config"]
      : action === "plan"
        ? ["--config", "--runner-build-evidence", "--plan-out"]
        : action === "materialize-source"
          ? ["--config", "--into"]
          : ["--plan", "--confirm", "--review", "--evidence"];
  if (action === "plan" && !values.has("--runner-build-evidence")) {
    throw new Error("platform_worker_release_runner_image_proof_required");
  }
  if (
    values.size !== allowed.length ||
    allowed.some((key) => !values.has(key)) ||
    [...values.keys()].some((key) => !allowed.includes(key))
  ) {
    throw new Error("platform_worker_release_arguments_invalid");
  }
  if (action === "plan") {
    return {
      action,
      config: absolute(values.get("--config")!),
      runnerBuildEvidence: absolute(values.get("--runner-build-evidence")!),
      planOut: absolute(values.get("--plan-out")!),
    };
  }
  if (action === "status") {
    return {
      action,
      config: absolute(values.get("--config")!),
    };
  }
  if (action === "materialize-source") {
    return {
      action,
      config: absolute(values.get("--config")!),
      into: absolute(values.get("--into")!),
    };
  }
  const common = {
    plan: absolute(values.get("--plan")!),
    confirmation: values.get("--confirm")!,
    reviewer: values.get("--review")!,
    evidence: absolute(values.get("--evidence")!),
  };
  return action === "execute"
    ? { ...common, action: "execute" }
    : action === "recover"
      ? { ...common, action: "recover" }
      : { ...common, action: "restore" };
}

export function platformWorkerRestoreVersionArguments(
  configPath: string,
  predecessorVersionId: string,
  message: string,
): readonly string[] {
  if (
    !isAbsolute(configPath) ||
    !VERSION.test(predecessorVersionId) ||
    message.length === 0 ||
    message.length > 256
  ) {
    throw new Error("platform_worker_release_restore_arguments_invalid");
  }
  return [
    WRANGLER,
    "versions",
    "deploy",
    `${predecessorVersionId}@100%`,
    "--config",
    configPath,
    "--message",
    message,
    "--yes",
  ];
}

function readRunnerImagePlanProof(
  path: string,
  image: string,
  repository: string,
): RunnerImageRuntimeInputPlanProof {
  try {
    assertPrivateFile(path);
    const bytes = readStablePhysicalBytes(
      path,
      "platform_worker_release_runner_image_proof_invalid",
    );
    const matches = new Map<string, RunnerImageRuntimeInputPlanProof>();
    for (const line of new TextDecoder("utf-8", { fatal: true })
      .decode(bytes)
      .split(/\r?\n/u)
      .filter(Boolean)) {
      const value = JSON.parse(line) as unknown;
      if (
        !record(value) ||
        (value.kind !== "takosumi.runner-image-release@v3" && value.kind !== "takosumi.runner-image-release@v4") ||
        value.operation !== "build" ||
        value.status !== "published" ||
        !record(value.image) ||
        value.image.immutableRef !== image
      ) {
        continue;
      }
      if (!isPublishedRunnerImageBuildRecord(value)) {
        throw new Error("platform_worker_release_runner_image_proof_invalid");
      }
      if (!sameGitRemote(value.source.repository, repository)) {
        throw new Error("platform_worker_release_runner_image_proof_invalid");
      }
      if (value.kind === "takosumi.runner-image-release@v4") {
        throw new Error("platform_worker_release_metered_activation_unavailable");
      }
      const proof = runnerImageRuntimeInputPlanProofFromBuildRecord(value, image);
      if (proof === null) {
        continue;
      }
      matches.set(JSON.stringify([proof.kind, proof.image]), proof);
    }
    if (matches.size !== 1) {
      throw new Error("platform_worker_release_runner_image_proof_invalid");
    }
    return matches.values().next().value!;
  } catch (error) {
    if (
      error instanceof Error &&
      (error.message === "platform_worker_release_runner_image_proof_invalid" ||
        error.message === "platform_worker_release_metered_activation_unavailable")
    ) {
      throw error;
    }
    throw new Error("platform_worker_release_runner_image_proof_invalid", {
      cause: error,
    });
  }
}

/**
 * Read the realized Worker, immutable serving Version, and runner Container.
 * This is deliberately separate from plan/execute: status never consults Git,
 * builds the dashboard, creates a release plan, or invokes a mutating command.
 */
export async function inspectPlatformWorkerStatus(
  options: Extract<Options, { action: "status" }> | string,
  environment: PlatformEnvironment = "staging",
  runtime: PlatformWorkerStatusRuntime = { command: requiredCommand },
): Promise<PlatformWorkerStatusReport> {
  const configPath =
    typeof options === "string" ? options : options.config;
  if (!isAbsolute(configPath)) {
    throw new Error("platform_worker_release_config_invalid");
  }
  assertReadableConfig(configPath);
  const configBytes = readStablePhysicalBytes(
    configPath,
    "platform_worker_release_config_invalid",
  );
  const configSource = new TextDecoder("utf-8", { fatal: true }).decode(
    configBytes,
  );
  assertConfigTargetsSource(configSource, environment);

  let sourcePin: PlatformWorkerStatusReport["sourcePin"];
  const pinPath = platformReleaseSourcePinPath(configPath);
  if (existsSync(pinPath)) {
    const pin = readPlatformReleaseSourcePin(configPath);
    sourcePin = {
      repository: pin.repository,
      commit: pin.commit,
      authoritySha256: platformReleaseSourceAuthorityDigest(pin),
    };
  }

  const projection = createPlatformDryRunConfig(
    configSource,
    configPath,
    runtime.repositoryRoot ?? ROOT,
  );
  try {
    const runnerImage = configuredRunnerImage(projection.path);
    const servingVersionId = await readServingVersion(
      projection.path,
      runtime.command,
    );
    const immutableVersion = await runtime.command([
      WRANGLER,
      "versions",
      "view",
      servingVersionId,
      "--config",
      projection.path,
      "--json",
    ]);
    const bindings = assertPlatformWorkerStatusVersion(
      immutableVersion.stdout,
      platformTargetForEnvironment(environment).hostedService,
      servingVersionId,
    );
    const container = await readPlatformContainer(
      projection.path,
      environment,
      runtime.command,
    );
    assertPlatformContainerComplete(container, runnerImage);
    const finalServingVersionId = await readServingVersion(
      projection.path,
      runtime.command,
    );
    if (finalServingVersionId !== servingVersionId) {
      throw new Error("platform_worker_release_status_version_drift");
    }
    projection.assertUnchanged();

    const rereadConfig = readStablePhysicalBytes(
      configPath,
      "platform_worker_release_config_drift",
    );
    if (digest(rereadConfig) !== digest(configBytes)) {
      throw new Error("platform_worker_release_config_drift");
    }

    return {
      kind: "takosumi.platform-worker-status@v1",
      status: "ready",
      environment,
      workerName: platformTargetForEnvironment(environment).workerName,
      versionId: servingVersionId,
      hostedService: platformTargetForEnvironment(environment).hostedService,
      fetchHandler: true,
      bindings,
      configSha256: digest(configBytes),
      runnerImage,
      container: {
        id: container.id,
        name: container.name,
        state: container.state,
        version: container.version,
        image: container.image,
        ready: true,
        hasActiveRollout: false,
        health: {
          failed: 0,
          starting: 0,
          scheduling: 0,
          errorCount: 0,
        },
      },
      ...(sourcePin === undefined ? {} : { sourcePin }),
    };
  } finally {
    projection.dispose();
  }
}

async function plan(
  options: Extract<Options, { action: "plan" }>,
  environment: PlatformEnvironment,
  runtime: PlatformReleasePlanRuntime,
): Promise<void> {
  await runtime.assertCleanAndPushed(environment);
  assertReadableConfig(options.config);
  assertExternalAbsent(options.planOut);
  const closurePath = `${options.planOut}.closure`;
  const restoreClosurePath = `${options.planOut}.restore-closure`;
  const checkpointPath = `${options.planOut}.checkpoint.jsonl`;
  assertExternalAbsent(closurePath);
  assertExternalAbsent(restoreClosurePath);
  assertExternalAbsent(checkpointPath);
  assertExternalAbsent(`${checkpointPath}.restore`);
  const config = readStablePhysicalBytes(
    options.config,
    "platform_worker_release_config_invalid",
  );
  const configSource = new TextDecoder("utf-8", { fatal: true }).decode(config);
  assertConfigTargetsSource(configSource, environment);
  // The config names a commit; this checkout has to BE that commit. Everything
  // below — the dashboard build, the git archive, the injected paths — is then
  // derived from the pinned identity rather than from wherever this script sits.
  const checkout = runtime.checkoutIdentity();
  const sourceAuthority = resolvePlatformReleaseSourceAuthority({
    configPath: options.config,
    configSource,
    repositoryRoot: runtime.repositoryRoot,
    checkoutRepository: checkout.repository,
    checkoutCommit: checkout.commit,
  });
  const runnerImageProof = readRunnerImagePlanProof(
    options.runnerBuildEvidence,
    platformRunnerImageRange(configSource).image,
    sourceAuthority.pin.repository,
  );
  const dashboardAssets = await runtime.buildDashboard(environment);
  const sourceCommit = sourceAuthority.pin.commit;
  // Provider reads need a runnable config, and the realized one deliberately
  // is not: project the pinned source paths into a transient private copy.
  const predecessor = await runtime.readPredecessor(
    configSource,
    options.config,
    sourceAuthority.repositoryRoot,
    environment,
  );
  const predecessorVersionId = predecessor.versionId;
  const predecessorContainer = predecessor.container;
  assertPlatformContainerComplete(predecessorContainer);
  const restoreConfigSource = platformRestoreConfigProjection(
    configSource,
    predecessorContainer.image,
  );
  let sealed: Awaited<ReturnType<typeof createPlatformDeployClosure>>;
  let restoreSealed: Awaited<ReturnType<typeof createPlatformDeployClosure>>;
  try {
    sealed = await runtime.createClosure({
      closurePath,
      configSource,
      originalConfigPath: options.config,
      dashboardAssets,
      sourceCommit,
      pathCustodyRoot: dirname(options.planOut),
    });
    restoreSealed = await runtime.createClosure({
      closurePath: restoreClosurePath,
      configSource: restoreConfigSource,
      originalConfigPath: options.config,
      dashboardAssets,
      sourceCommit,
      pathCustodyRoot: dirname(options.planOut),
    });
  } catch (error) {
    rmSync(closurePath, { recursive: true, force: true });
    rmSync(restoreClosurePath, { recursive: true, force: true });
    throw error;
  }
  const secrets = await runtime.readSecretNames(sealed.configPath);
  await runtime.assertCleanAndPushed(environment);

  const releasePlan = createPlatformReleasePlan({
    kind: "takosumi.platform-worker-release-plan@v6" as const,
    createdAt: runtime.now().toISOString(),
    environment,
    sourceRepository: sourceAuthority.pin.repository,
    sourceCommit,
    sourceAuthoritySha256: sourceAuthority.authoritySha256,
    runnerImageProof,
    releaseNonce: runtime.nonce(),
    configPath: options.config,
    configSha256: digest(config),
    closurePath,
    closure: sealed.closure,
    sealedConfigPath: sealed.configPath,
    sealedConfigSha256: sealed.configSha256,
    uploadEntrypointPath: sealed.uploadEntrypointPath,
    checkpointPath,
    restoreClosurePath,
    restoreClosure: restoreSealed.closure,
    restoreSealedConfigPath: restoreSealed.configPath,
    restoreSealedConfigSha256: restoreSealed.configSha256,
    restoreUploadEntrypointPath: restoreSealed.uploadEntrypointPath,
    restoreDryRun: restoreSealed.dryRun,
    dashboardAssets,
    dryRun: sealed.dryRun,
    secretNamesSha256: digest(
      new TextEncoder().encode(JSON.stringify(secrets)),
    ),
    predecessorVersionId,
    predecessorContainer,
  });
  writePrivate(
    options.planOut,
    new TextEncoder().encode(`${JSON.stringify(releasePlan, null, 2)}\n`),
  );
  process.stdout.write(
    `${JSON.stringify({ kind: releasePlan.kind, status: "planned", confirmation: releasePlan.confirmation, predecessorVersionId })}\n`,
  );
}

async function execute(
  options: Extract<Options, { action: "execute" }>,
  environment: PlatformEnvironment,
): Promise<void> {
  assertExternalAbsent(options.evidence);
  let releasePlan: PlatformReleasePlan | undefined;
  try {
    await assertCleanAndPushed(ROOT, environment);
    assertPrivateFile(options.plan);
    if (!/^operator:[A-Za-z0-9._@-]{3,128}$/u.test(options.reviewer)) {
      throw new Error("platform_worker_release_reviewer_invalid");
    }
    releasePlan = parsePlan(
      readStablePhysicalBytes(
        options.plan,
        "platform_worker_release_plan_invalid",
      ),
      options.confirmation,
      environment,
    );
    assertPlatformActionSource(releasePlan, "execute");
    await assertPlanClosure(releasePlan);
    await completeRelease(options, releasePlan, true);
  } catch (error) {
    writePlatformFailureIfAbsent(options, environment, releasePlan, error);
    throw error;
  }
}

async function recover(
  options: Extract<Options, { action: "recover" }>,
  environment: PlatformEnvironment,
): Promise<void> {
  assertExternalAbsent(options.evidence);
  let releasePlan: PlatformReleasePlan | undefined;
  try {
    await assertCleanAndPushed(ROOT, environment);
    assertPrivateFile(options.plan);
    if (!/^operator:[A-Za-z0-9._@-]{3,128}$/u.test(options.reviewer)) {
      throw new Error("platform_worker_release_reviewer_invalid");
    }
    releasePlan = parsePlan(
      readStablePhysicalBytes(
        options.plan,
        "platform_worker_release_plan_invalid",
      ),
      options.confirmation,
      environment,
    );
    const source = assertPlatformActionSource(releasePlan, "recover");
    await assertPlanClosure(releasePlan);
    await completeRelease(options, releasePlan, false, source.commit);
  } catch (error) {
    writePlatformFailureIfAbsent(options, environment, releasePlan, error);
    throw error;
  }
}

async function restore(
  options: Extract<Options, { action: "restore" }>,
  environment: PlatformEnvironment,
): Promise<void> {
  assertExternalAbsent(options.evidence);
  let releasePlan: PlatformReleasePlan | undefined;
  try {
    await assertCleanAndPushed(ROOT, environment);
    assertPrivateFile(options.plan);
    if (!/^operator:[A-Za-z0-9._@-]{3,128}$/u.test(options.reviewer)) {
      throw new Error("platform_worker_release_reviewer_invalid");
    }
    releasePlan = parsePlan(
      readStablePhysicalBytes(
        options.plan,
        "platform_worker_release_plan_invalid",
      ),
      options.confirmation,
      environment,
    );
    const source = assertPlatformActionSource(releasePlan, "restore");
    assertPlatformRestorePathGraph(options, releasePlan);
    await assertPlanClosure(releasePlan);
    await withPlatformRestoreLock(
      options.plan,
      releasePlan.confirmation,
      () => completeRestore(options, releasePlan!, source.commit),
    );
  } catch (error) {
    const restoreState = releasePlan
      ? platformRestoreFailureState(options.plan, releasePlan.confirmation)
      : {
          mutationOutcome: "not-started" as const,
          failureBoundary: "pre-mutation" as const,
        };
    const evidence = {
      kind: "takosumi.platform-worker-restore-evidence@v1",
      status: "incomplete",
      completedAt: new Date().toISOString(),
      environment,
      ...(releasePlan
        ? {
            sourceCommit: releasePlan.sourceCommit,
            planConfirmation: releasePlan.confirmation,
            predecessorVersionId: releasePlan.predecessorVersionId,
            predecessorContainer: releasePlan.predecessorContainer,
          }
        : {}),
      reviewer: /^operator:[A-Za-z0-9._@-]{3,128}$/u.test(options.reviewer)
        ? options.reviewer
        : null,
      mutationOutcome: restoreState.mutationOutcome,
      failureBoundary: restoreState.failureBoundary,
      diagnostic: platformFailureDiagnostic(error),
      failureCode: "platform_worker_restore_incomplete",
    } as const;
    if (
      !(error instanceof Error) ||
      error.message !== "platform_worker_restore_path_alias"
    ) {
      try {
        writePrivate(
          options.evidence,
          new TextEncoder().encode(`${JSON.stringify(evidence, null, 2)}\n`),
        );
      } catch {
        // Preserve the primary restore failure when evidence itself is unusable.
      }
    }
    throw error;
  }
}

function writePlatformFailureIfAbsent(
  options: Extract<Options, { action: "execute" | "recover" }>,
  environment: PlatformEnvironment,
  plan: PlatformReleasePlan | undefined,
  error: unknown,
): void {
  try {
    lstatSync(options.evidence);
    return;
  } catch (readError) {
    if ((readError as NodeJS.ErrnoException).code !== "ENOENT") return;
  }
  let mutationOutcome: "not-started" | "unknown" | "accepted" = "not-started";
  let failureBoundary:
    | "pre-mutation"
    | "post-mutation-unknown"
    | "post-mutation-readback" = "pre-mutation";
  if (plan) {
    const state = platformMutationFailureState(
      options.plan,
      plan.confirmation,
    );
    mutationOutcome = state.mutationOutcome;
    failureBoundary = state.failureBoundary;
  }
  writePrivate(
    options.evidence,
    new TextEncoder().encode(
      `${JSON.stringify(
        {
          kind: "takosumi.platform-worker-release-evidence@v3",
          status: "incomplete",
          completedAt: new Date().toISOString(),
          environment,
          ...(plan
            ? {
                sourceRepository: plan.sourceRepository,
                sourceCommit: plan.sourceCommit,
                sourceAuthoritySha256: plan.sourceAuthoritySha256,
                configPath: plan.configPath,
                configSha256: plan.configSha256,
                sealedConfigSha256: plan.sealedConfigSha256,
                closureSha256: plan.closure.digest,
                planConfirmation: plan.confirmation,
              }
            : {}),
          reviewer: /^operator:[A-Za-z0-9._@-]{3,128}$/u.test(options.reviewer)
            ? options.reviewer
            : null,
          mutationOutcome,
          failureBoundary,
          diagnostic: platformFailureDiagnostic(error),
          failureCode: "platform_worker_release_incomplete",
        },
        null,
        2,
      )}\n`,
    ),
  );
}

export async function buildDeterministicDashboard(
  environment: PlatformEnvironment,
  command: PlatformReleaseCommand = requiredCommand,
  root: string = ROOT,
): Promise<DashboardAssetSeal> {
  const first = await buildPlatformDashboardOnce(environment, command, root);
  const second = await buildPlatformDashboardOnce(environment, command, root);
  if (JSON.stringify(first) !== JSON.stringify(second)) {
    throw new Error("platform_worker_release_dashboard_nondeterministic");
  }
  return second;
}

type PlatformDryRunConfig = Readonly<{
  path: string;
  assertUnchanged: () => void;
  dispose: () => void;
}>;

type PlatformClosureDependencies = Readonly<{
  evidence: Uint8Array;
  assertUnchanged: () => void;
  dispose: () => void;
}>;

type PhysicalTreeIdentitySeal = readonly Readonly<{
  path: string;
  kind: "directory" | "file";
  device: string;
  inode: string;
  mode: string;
  links: string;
  size: string;
  modifiedNanoseconds: string;
  changedNanoseconds: string;
}>[];

type PhysicalFileContentSeal = Readonly<{
  size: number;
  sha256: string;
}>;

type PhysicalDirectoryIdentitySeal = PhysicalTreeIdentitySeal[number];

type PhysicalDirectoryPathCustodySeal = readonly Readonly<{
  path: string;
  identity: PhysicalDirectoryIdentitySeal;
}>[];

export function createPlatformDryRunConfig(
  source: string,
  originalConfigPath: string,
  pinnedRoot: string = ROOT,
): PlatformDryRunConfig {
  if (!isAbsolute(pinnedRoot)) {
    throw new Error("platform_worker_release_dry_run_config_invalid");
  }
  return createPlatformDryRunConfigForPaths(
    source,
    originalConfigPath,
    resolve(pinnedRoot, "deploy/platform/entry-worker.ts"),
    resolve(pinnedRoot, "dashboard/dist"),
  );
}

function createPlatformDryRunConfigForPaths(
  source: string,
  originalConfigPath: string,
  entryPath: string,
  assetsPath: string,
): PlatformDryRunConfig {
  if (
    !isAbsolute(originalConfigPath) ||
    !isAbsolute(entryPath) ||
    !isAbsolute(assetsPath)
  ) {
    throw new Error("platform_worker_release_dry_run_config_invalid");
  }
  const workspace = createGlobalTransientDirectory(
    "takosumi-platform-dry-run-config-",
  );
  const path = join(workspace, "wrangler.toml");
  try {
    assertExternalAbsent(path);
    writePrivate(
      path,
      new TextEncoder().encode(
        platformDryRunConfigProjection(
          source,
          originalConfigPath,
          entryPath,
          assetsPath,
        ),
      ),
    );
    chmodSync(path, 0o400);
    // Wrangler creates its local scratch tree beside the selected config.
    // Pre-create that direct child so legitimate writes below it do not alter
    // the workspace directory identity that guards path resolution.
    mkdirSync(join(workspace, ".wrangler/tmp"), {
      recursive: true,
      mode: 0o700,
    });
    const bytes = readStablePhysicalBytes(
      path,
      "platform_worker_release_dry_run_config_invalid",
    );
    const content = { size: bytes.byteLength, sha256: digest(bytes) };
    const identity = physicalTreeIdentitySeal(path);
    const workspaceIdentity = physicalDirectoryIdentitySeal(workspace);
    let disposed = false;
    const assertUnchanged = (): void => {
      if (disposed) {
        throw new Error("platform_worker_release_dry_run_config_drift");
      }
      assertPhysicalDirectoryUnchanged(
        workspace,
        workspaceIdentity,
        "platform_worker_release_dry_run_config_drift",
      );
      assertPhysicalFileUnchanged(
        path,
        content,
        identity,
        "platform_worker_release_dry_run_config_drift",
      );
      assertPhysicalDirectoryUnchanged(
        workspace,
        workspaceIdentity,
        "platform_worker_release_dry_run_config_drift",
      );
    };
    return {
      path,
      assertUnchanged,
      dispose: () => {
        if (disposed) return;
        try {
          assertUnchanged();
        } finally {
          disposed = true;
          try {
            if (existsSync(workspace)) {
              makePhysicalTreeDirectoriesWritable(workspace);
            }
          } finally {
            rmSync(workspace, { recursive: true, force: true });
          }
        }
      },
    };
  } catch (error) {
    try {
      if (existsSync(workspace)) {
        makePhysicalTreeDirectoriesWritable(workspace);
      }
    } finally {
      rmSync(workspace, { recursive: true, force: true });
    }
    throw error;
  }
}

/**
 * Project the realized config into a wrangler-usable one that points at an
 * explicitly selected pinned source tree.
 *
 * The realized config declares no source path, so this is what makes it
 * runnable at all. Provider reads select the pinned checkout; deploy closures
 * select their private archived source and copied dashboard. Neither path is
 * inferred from wherever this script happens to live.
 */
function platformDryRunConfigProjection(
  source: string,
  originalConfigPath: string,
  entryPath: string,
  assetsPath: string,
): string {
  if (
    !isAbsolute(originalConfigPath) ||
    !isAbsolute(entryPath) ||
    !isAbsolute(assetsPath)
  ) {
    throw new Error("platform_worker_release_dry_run_config_invalid");
  }
  try {
    return injectPlatformSourcePaths(source, entryPath, assetsPath);
  } catch {
    throw new Error("platform_worker_release_dry_run_config_invalid");
  }
}

async function preparePlatformClosureDependencies(
  sourcePath: string,
  closurePath: string,
): Promise<PlatformClosureDependencies> {
  const nodeModulesPath = join(sourcePath, "node_modules");
  const installHome = join(closurePath, ".dependency-install-home");
  const cachePath = join(installHome, "cache");
  if (existsSync(nodeModulesPath) || existsSync(installHome)) {
    throw new Error("platform_worker_release_dependencies_invalid");
  }
  const archivedSource = dashboardAssetTreeSeal(sourcePath);
  const packageBytes = readStablePhysicalBytes(
    join(sourcePath, "package.json"),
    "platform_worker_release_dependencies_invalid",
  );
  const lockfileBytes = readStablePhysicalBytes(
    join(sourcePath, "bun.lock"),
    "platform_worker_release_dependencies_invalid",
  );
  mkdirSync(installHome, { mode: 0o700 });
  try {
    mkdirSync(cachePath, { mode: 0o700 });
    if (readdirSync(cachePath).length !== 0) {
      throw new Error("platform_worker_release_dependencies_invalid");
    }
    await requiredCommand(
      [
        process.execPath,
        "install",
        "--frozen-lockfile",
        "--production",
        "--ignore-scripts",
        "--no-save",
        "--backend=copyfile",
        "--linker=hoisted",
        "--no-progress",
        "--no-summary",
        "--registry=https://registry.npmjs.org/",
        `--cache-dir=${cachePath}`,
      ],
      undefined,
      sourcePath,
      {
        PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
        HOME: installHome,
        LANG: "C.UTF-8",
        LC_ALL: "C.UTF-8",
        CI: "true",
        NO_COLOR: "1",
      },
    );
    removePlatformDependencyLinks(nodeModulesPath, sourcePath);
    if (
      readdirSync(installHome).sort(codePointCompare).join(",") !== "cache"
    ) {
      throw new Error("platform_worker_release_dependencies_invalid");
    }
    const dependencySeal = dashboardAssetTreeSeal(nodeModulesPath);
    const buildInputSeal = dashboardAssetTreeSeal(sourcePath);
    freezePhysicalTree(sourcePath);
    const buildInputIdentity = physicalTreeIdentitySeal(sourcePath);
    rmSync(installHome, { recursive: true, force: true });
    let disposed = false;
    return {
      evidence: new TextEncoder().encode(
        `${JSON.stringify(
          {
            kind: "takosumi.platform-worker-dependencies@v1",
            installer: {
              name: "bun",
              version: Bun.version,
              platform: process.platform,
              architecture: process.arch,
              frozenLockfile: true,
              production: true,
              lifecycleScripts: false,
              backend: "copyfile",
              linker: "hoisted",
            },
            cache: {
              scope: "closure-private",
              initiallyEmpty: true,
              externalFallback: false,
              retained: false,
            },
            packageSha256: digest(packageBytes),
            lockfileSha256: digest(lockfileBytes),
            treeSha256: dependencySeal.digest,
            files: dependencySeal.entries.length,
            bytes: dependencySeal.entries.reduce(
              (total, entry) => total + entry.size,
              0,
            ),
          },
          null,
          2,
        )}\n`,
      ),
      assertUnchanged: () => {
        if (disposed) {
          throw new Error("platform_worker_release_dependencies_drift");
        }
        assertPhysicalTreeUnchanged(
          sourcePath,
          buildInputSeal,
          buildInputIdentity,
          "platform_worker_release_dependencies_drift",
        );
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        makePhysicalTreeDirectoriesWritable(sourcePath);
        rmSync(nodeModulesPath, { recursive: true, force: true });
        rmSync(installHome, { recursive: true, force: true });
        if (
          JSON.stringify(dashboardAssetTreeSeal(sourcePath)) !==
          JSON.stringify(archivedSource)
        ) {
          throw new Error("platform_worker_release_dependencies_drift");
        }
      },
    };
  } catch (error) {
    if (existsSync(sourcePath)) {
      makePhysicalTreeDirectoriesWritable(sourcePath);
    }
    rmSync(nodeModulesPath, { recursive: true, force: true });
    rmSync(installHome, { recursive: true, force: true });
    if (
      JSON.stringify(dashboardAssetTreeSeal(sourcePath)) !==
      JSON.stringify(archivedSource)
    ) {
      throw new Error("platform_worker_release_dependencies_drift", {
        cause: error,
      });
    }
    throw error;
  }
}

function removePlatformDependencyLinks(
  nodeModulesPath: string,
  sourcePath: string,
): void {
  rmSync(join(nodeModulesPath, ".bin"), { recursive: true, force: true });
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory).sort(codePointCompare)) {
      const path = join(directory, name);
      const status = lstatSync(path);
      if (status.isSymbolicLink()) {
        const target = realpathSync(path);
        if (
          !insideDirectory(target, sourcePath) ||
          insideDirectory(target, nodeModulesPath)
        ) {
          throw new Error("platform_worker_release_dependencies_invalid");
        }
        unlinkSync(path);
      } else if (status.isDirectory()) {
        visit(path);
      }
    }
  };
  visit(nodeModulesPath);
}

function freezePhysicalTree(root: string): void {
  const visit = (directory: string): void => {
    for (const name of readdirSync(directory).sort(codePointCompare)) {
      const path = join(directory, name);
      const status = lstatSync(path);
      if (status.isSymbolicLink()) {
        throw new Error("platform_worker_release_dependencies_invalid");
      }
      if (status.isDirectory()) visit(path);
      else if (status.isFile()) chmodSync(path, 0o400);
      else throw new Error("platform_worker_release_dependencies_invalid");
    }
    chmodSync(directory, 0o500);
  };
  visit(root);
}

function physicalTreeIdentitySeal(root: string): PhysicalTreeIdentitySeal {
  const absoluteRoot = resolve(root);
  const entries: Array<PhysicalTreeIdentitySeal[number]> = [];
  const visit = (path: string): void => {
    const before = lstatSync(path, { bigint: true });
    const kind = before.isDirectory()
      ? "directory"
      : before.isFile()
        ? "file"
        : null;
    if (
      kind === null ||
      before.isSymbolicLink() ||
      (kind === "file" && before.nlink !== 1n) ||
      realpathSync(path) !== path
    ) {
      throw new Error("platform_worker_release_asset_tree_invalid");
    }
    entries.push({
      path:
        path === absoluteRoot
          ? "."
          : relative(absoluteRoot, path).replaceAll("\\", "/"),
      kind,
      device: before.dev.toString(),
      inode: before.ino.toString(),
      mode: before.mode.toString(),
      links: before.nlink.toString(),
      size: before.size.toString(),
      modifiedNanoseconds: before.mtimeNs.toString(),
      changedNanoseconds: before.ctimeNs.toString(),
    });
    if (kind === "directory") {
      for (const name of readdirSync(path).sort(codePointCompare)) {
        visit(join(path, name));
      }
    }
    const after = lstatSync(path, { bigint: true });
    if (
      !samePhysicalIdentity(before, after) ||
      before.nlink !== after.nlink
    ) {
      throw new Error("platform_worker_release_asset_tree_invalid");
    }
  };
  visit(absoluteRoot);
  return entries;
}

function physicalDirectoryIdentitySeal(
  path: string,
): PhysicalDirectoryIdentitySeal {
  const absolutePath = resolve(path);
  const before = lstatSync(absolutePath, { bigint: true });
  if (
    before.isSymbolicLink() ||
    !before.isDirectory() ||
    realpathSync(absolutePath) !== absolutePath
  ) {
    throw new Error("platform_worker_release_asset_tree_invalid");
  }
  const identity = {
    path: ".",
    kind: "directory" as const,
    device: before.dev.toString(),
    inode: before.ino.toString(),
    mode: before.mode.toString(),
    links: before.nlink.toString(),
    size: before.size.toString(),
    modifiedNanoseconds: before.mtimeNs.toString(),
    changedNanoseconds: before.ctimeNs.toString(),
  };
  const after = lstatSync(absolutePath, { bigint: true });
  if (!samePhysicalIdentity(before, after) || before.nlink !== after.nlink) {
    throw new Error("platform_worker_release_asset_tree_invalid");
  }
  return identity;
}

function assertPhysicalDirectoryUnchanged(
  path: string,
  identity: PhysicalDirectoryIdentitySeal,
  errorCode: string,
): void {
  try {
    const before = physicalDirectoryIdentitySeal(path);
    const after = physicalDirectoryIdentitySeal(path);
    if (
      JSON.stringify(before) !== JSON.stringify(identity) ||
      JSON.stringify(after) !== JSON.stringify(identity)
    ) {
      throw new Error(errorCode);
    }
  } catch (error) {
    if (error instanceof Error && error.message === errorCode) throw error;
    throw new Error(errorCode, { cause: error });
  }
}

function declaredPathCustodyDirectories(
  custodyRoot: string,
  target: string,
): readonly string[] {
  if (
    !isAbsolute(custodyRoot) ||
    resolve(custodyRoot) !== custodyRoot ||
    !isAbsolute(target) ||
    resolve(target) !== target ||
    target === custodyRoot ||
    !insideDirectory(target, custodyRoot)
  ) {
    throw new Error("platform_worker_release_path_custody_invalid");
  }
  const directories = [target];
  let cursor = dirname(target);
  while (cursor !== custodyRoot) {
    if (cursor === dirname(cursor) || !insideDirectory(cursor, custodyRoot)) {
      throw new Error("platform_worker_release_path_custody_invalid");
    }
    directories.push(cursor);
    cursor = dirname(cursor);
  }
  directories.push(custodyRoot);
  directories.reverse();
  return directories;
}

function physicalDirectoryPathCustodySeal(
  custodyRoot: string,
  target: string,
): PhysicalDirectoryPathCustodySeal {
  return declaredPathCustodyDirectories(custodyRoot, target).map((path) => ({
    path,
    identity: privatePhysicalDirectoryIdentitySeal(path),
  }));
}

function privatePhysicalDirectoryIdentitySeal(
  path: string,
): PhysicalDirectoryIdentitySeal {
  try {
    const status = lstatSync(path);
    if (
      status.uid !== process.getuid?.() ||
      (status.mode & 0o077) !== 0
    ) {
      throw new Error("platform_worker_release_path_custody_invalid");
    }
    return physicalDirectoryIdentitySeal(path);
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === "platform_worker_release_path_custody_invalid"
    ) {
      throw error;
    }
    throw new Error("platform_worker_release_path_custody_invalid", {
      cause: error,
    });
  }
}

function assertDeclaredPathCustodyRoot(
  custodyRoot: string,
  target: string,
): void {
  assertOutsideGitWorktree(target);
  const existingDirectories = declaredPathCustodyDirectories(
    custodyRoot,
    target,
  ).slice(0, -1);
  for (const path of existingDirectories) {
    privatePhysicalDirectoryIdentitySeal(path);
  }
}

function assertPhysicalDirectoryPathUnchanged(
  custody: PhysicalDirectoryPathCustodySeal,
  errorCode: string,
): void {
  try {
    for (const entry of custody) {
      assertPhysicalDirectoryUnchanged(entry.path, entry.identity, errorCode);
    }
    for (const entry of [...custody].reverse()) {
      assertPhysicalDirectoryUnchanged(entry.path, entry.identity, errorCode);
    }
  } catch (error) {
    if (error instanceof Error && error.message === errorCode) throw error;
    throw new Error(errorCode, { cause: error });
  }
}

function assertPhysicalTreeUnchanged(
  root: string,
  content: DashboardAssetSeal,
  identity: PhysicalTreeIdentitySeal,
  errorCode: string,
): void {
  try {
    const identityBefore = physicalTreeIdentitySeal(root);
    const currentContent = dashboardAssetTreeSeal(root);
    const identityAfter = physicalTreeIdentitySeal(root);
    if (
      JSON.stringify(identityBefore) !== JSON.stringify(identity) ||
      JSON.stringify(currentContent) !== JSON.stringify(content) ||
      JSON.stringify(identityAfter) !== JSON.stringify(identity)
    ) {
      throw new Error(errorCode);
    }
  } catch (error) {
    if (error instanceof Error && error.message === errorCode) throw error;
    throw new Error(errorCode, { cause: error });
  }
}

function assertPhysicalFileUnchanged(
  path: string,
  content: PhysicalFileContentSeal,
  identity: PhysicalTreeIdentitySeal,
  errorCode: string,
): void {
  try {
    const identityBefore = physicalTreeIdentitySeal(path);
    const bytes = readStablePhysicalBytes(path, errorCode);
    const identityAfter = physicalTreeIdentitySeal(path);
    if (
      JSON.stringify(identityBefore) !== JSON.stringify(identity) ||
      bytes.byteLength !== content.size ||
      digest(bytes) !== content.sha256 ||
      JSON.stringify(identityAfter) !== JSON.stringify(identity)
    ) {
      throw new Error(errorCode);
    }
  } catch (error) {
    if (error instanceof Error && error.message === errorCode) throw error;
    throw new Error(errorCode, { cause: error });
  }
}

function makePhysicalTreeDirectoriesWritable(root: string): void {
  const visit = (directory: string): void => {
    chmodSync(directory, 0o700);
    for (const name of readdirSync(directory).sort(codePointCompare)) {
      const path = join(directory, name);
      const status = lstatSync(path);
      if (status.isDirectory() && !status.isSymbolicLink()) visit(path);
    }
  };
  visit(root);
}

export async function createPlatformDeployClosure(
  closurePath: string,
  configSource: string,
  originalConfigPath: string,
  dashboardAssets: DashboardAssetSeal,
  sourceCommit: string,
  runtime: Readonly<{
    pathCustodyRoot: string;
    repositoryRoot?: string;
    /** Test-only source for an independently sealed dashboard fixture. */
    fixtureDashboardAssetsRoot?: string;
    command?: PlatformReleaseCommand;
  }>,
): Promise<Readonly<{
  configPath: string;
  configSha256: string;
  uploadEntrypointPath: string;
  dryRun: DashboardAssetSeal;
  closure: DashboardAssetSeal;
}>> {
  const repositoryRoot = runtime.repositoryRoot ?? ROOT;
  const dashboardAssetsRoot =
    runtime.fixtureDashboardAssetsRoot ??
    resolve(repositoryRoot, "dashboard/dist");
  if (
    runtime.fixtureDashboardAssetsRoot !== undefined &&
    (runtime.repositoryRoot === undefined ||
      runtime.command === undefined ||
      !isAbsolute(dashboardAssetsRoot) ||
      resolve(dashboardAssetsRoot) !== dashboardAssetsRoot)
  ) {
    throw new Error("platform_worker_release_dashboard_source_invalid");
  }
  // The caller explicitly declares the physical trust anchor. Every existing
  // directory from that anchor through the closure parent is validated now;
  // the complete chain, including the closure, is sealed before Wrangler.
  assertDeclaredPathCustodyRoot(runtime.pathCustodyRoot, closurePath);
  mkdirSync(closurePath, { mode: 0o700 });
  const sourcePath = join(closurePath, "source");
  const dashboardPath = join(closurePath, "dashboard");
  const dryRunPath = join(closurePath, "dry-run");
  const configPath = join(closurePath, "wrangler.toml");
  mkdirSync(sourcePath, { mode: 0o700 });
  const archive = join(closurePath, "source.tar");
  await requiredCommand(
    [
      "git",
      "--no-replace-objects",
      "archive",
      "--format=tar",
      `--output=${archive}`,
      sourceCommit,
    ],
    undefined,
    repositoryRoot,
  );
  await requiredCommand(
    [
      "tar",
      "--extract",
      "--file",
      archive,
      "--directory",
      sourcePath,
      "--no-same-owner",
      "--no-same-permissions",
    ],
    undefined,
    repositoryRoot,
  );
  rmSync(archive);
  dashboardAssetTreeSeal(sourcePath);
  copyExactAssetTree(
    dashboardAssetsRoot,
    dashboardPath,
    dashboardAssets,
  );
  let sealedSource = platformSealedConfigProjection(
    configSource,
    originalConfigPath,
    configPath,
    join(sourcePath, "deploy/platform/entry-worker.ts"),
    dashboardPath,
  );
  writePrivate(configPath, new TextEncoder().encode(sealedSource));
  mkdirSync(dryRunPath, { mode: 0o700 });
  // A realized config deliberately has no source paths. Each closure owns this
  // projection so forward and restore cannot diverge based on caller plumbing,
  // and points it only at the archived source/copied dashboard already inside
  // the closure. The private transient bytes never become part of the retained
  // closure.
  const dependencies = await preparePlatformClosureDependencies(
    sourcePath,
    closurePath,
  );
  let dryRunConfig: PlatformDryRunConfig | undefined;
  let dashboardFrozen = false;
  let dashboardIdentity: PhysicalTreeIdentitySeal | undefined;
  // Seal every existing directory from the declared custody root through the
  // closure parent before Wrangler gets to observe the closure.  The closure
  // directory itself is intentionally excluded: pinning a runner image may
  // replace its already-created dry-run child, which legitimately updates the
  // closure directory mtime.  Descendant content is independently sealed
  // below, while this ancestor seal still detects a closure/parent swap.
  let closureAncestorIdentity: PhysicalDirectoryPathCustodySeal | undefined;
  const assertClosureCustody = (): void => {
    if (closureAncestorIdentity === undefined) return;
    assertPhysicalDirectoryPathUnchanged(
      closureAncestorIdentity,
      "platform_worker_release_closure_custody_drift",
    );
  };
  let dryRun: DashboardAssetSeal;
  let retainDryRun = false;
  try {
    try {
      dashboardFrozen = true;
      freezePhysicalTree(dashboardPath);
      dashboardIdentity = physicalTreeIdentitySeal(dashboardPath);
      const command = runtime.command ?? requiredCommand;
      const runDryRun = async (
        source: string,
      ): Promise<DashboardAssetSeal> => {
        dryRunConfig = createPlatformDryRunConfigForPaths(
          source,
          originalConfigPath,
          join(sourcePath, "deploy/platform/entry-worker.ts"),
          dashboardPath,
        );
        const guardedCommand: PlatformReleaseCommand = async (
          argv,
          stdin,
          cwd,
          environment,
        ) => {
          assertClosureCustody();
          dryRunConfig!.assertUnchanged();
          try {
            return await command(argv, stdin, cwd, environment);
          } finally {
            try {
              dryRunConfig!.assertUnchanged();
            } finally {
              assertClosureCustody();
            }
          }
        };
        try {
          return await buildDryRunSeal(
            dryRunConfig.path,
            dryRunPath,
            true,
            guardedCommand,
            repositoryRoot,
          );
        } finally {
          dryRunConfig.dispose();
          dryRunConfig = undefined;
        }
      };

      // Seal the path-resolving ancestors before the first Wrangler call. The
      // closure itself is not included because the authority pinning pass may
      // replace its existing dry-run child between the two calls.
      closureAncestorIdentity = declaredPathCustodyDirectories(
        runtime.pathCustodyRoot,
        closurePath,
      )
        .slice(0, -1)
        .map((path) => ({
          path,
          identity: privatePhysicalDirectoryIdentitySeal(path),
        }));
      assertClosureCustody();

      // First seal the exact entry bytes without any runtime authority vars.
      // The release pins are derived from these bytes, then the projected
      // config is rebuilt with the pins before the retained closure is sealed.
      dryRun = await runDryRun(configSource);
      const entryCandidates = dryRun.entries.filter(
        (entry) => !entry.path.includes("/") && entry.path.endsWith(".js"),
      );
      if (entryCandidates.length !== 1) {
        throw new Error("platform_worker_release_dry_run_entrypoint_invalid");
      }
      const initialEntrypointPath = join(
        dryRunPath,
        entryCandidates[0]!.path,
      );
      const runnerImage = runnerImageForExecutionEvidence(configSource);
      if (runnerImage !== undefined) {
        const pins = platformExecutionEvidenceReleasePins(
          readStablePhysicalBytes(
            initialEntrypointPath,
            "platform_worker_release_execution_evidence_authority_invalid",
          ),
          runnerImage,
        );
        const configWithPins = injectPlatformExecutionEvidencePins(
          configSource,
          pins,
        );
        sealedSource = platformSealedConfigProjection(
          configWithPins,
          originalConfigPath,
          configPath,
          join(sourcePath, "deploy/platform/entry-worker.ts"),
          dashboardPath,
        );
        rewritePrivate(configPath, new TextEncoder().encode(sealedSource));
        rmSync(dryRunPath, { recursive: true, force: true });
        mkdirSync(dryRunPath, { mode: 0o700 });
        dryRun = await runDryRun(configWithPins);
        const finalEntryCandidates = dryRun.entries.filter(
          (entry) => !entry.path.includes("/") && entry.path.endsWith(".js"),
        );
        if (finalEntryCandidates.length !== 1) {
          throw new Error(
            "platform_worker_release_dry_run_entrypoint_invalid",
          );
        }
        const finalEntrypointBytes = readStablePhysicalBytes(
          join(dryRunPath, finalEntryCandidates[0]!.path),
          "platform_worker_release_execution_evidence_authority_invalid",
        );
        if (digest(finalEntrypointBytes) !== pins.controllerArtifactDigest) {
          throw new Error(
            "platform_worker_release_execution_evidence_authority_drift",
          );
        }
      }

      // The source and dashboard seals cover every descendant Wrangler reads;
      // the ancestor seal catches path substitution while allowing the
      // pinning pass to rebuild the existing dry-run child.
      assertClosureCustody();
      dependencies.assertUnchanged();
      assertPhysicalTreeUnchanged(
        dashboardPath,
        dashboardAssets,
        dashboardIdentity,
        "platform_worker_release_dashboard_drift",
      );
      assertClosureCustody();
    } finally {
      try {
        dryRunConfig?.dispose();
      } finally {
        try {
          assertClosureCustody();
        } finally {
          try {
            dependencies.dispose();
          } finally {
            try {
              assertClosureCustody();
            } finally {
              try {
                if (dashboardFrozen) {
                  makePhysicalTreeDirectoriesWritable(dashboardPath);
                }
              } finally {
                assertClosureCustody();
              }
            }
          }
        }
      }
    }
    retainDryRun = true;
  } finally {
    if (!retainDryRun) {
      rmSync(dryRunPath, { recursive: true, force: true });
    }
  }
  const entryCandidates = dryRun.entries.filter(
    (entry) => !entry.path.includes("/") && entry.path.endsWith(".js"),
  );
  if (entryCandidates.length !== 1) {
    throw new Error("platform_worker_release_dry_run_entrypoint_invalid");
  }
  const uploadEntrypointPath = join(
    dryRunPath,
    entryCandidates[0]!.path,
  );
  writePrivate(
    join(closurePath, "dependencies.json"),
    dependencies.evidence,
  );
  return {
    configPath,
    configSha256: digest(new TextEncoder().encode(sealedSource)),
    uploadEntrypointPath,
    dryRun,
    closure: dashboardAssetTreeSeal(closurePath),
  };
}

function copyExactAssetTree(
  sourceRoot: string,
  destinationRoot: string,
  expected: DashboardAssetSeal,
): void {
  mkdirSync(destinationRoot, { mode: 0o700 });
  for (const entry of expected.entries) {
    const source = resolve(sourceRoot, entry.path);
    const destination = resolve(destinationRoot, entry.path);
    if (
      !insideDirectory(source, sourceRoot) ||
      !insideDirectory(destination, destinationRoot)
    ) {
      throw new Error("platform_worker_release_asset_tree_invalid");
    }
    mkdirSync(dirname(destination), { recursive: true, mode: 0o700 });
    const bytes = readStablePhysicalAsset(source, {});
    if (bytes.byteLength !== entry.size || digest(bytes) !== entry.sha256) {
      throw new Error("platform_worker_release_dashboard_drift");
    }
    writeFileSync(destination, bytes, { flag: "wx", mode: 0o400 });
    chmodSync(destination, 0o400);
  }
  if (
    JSON.stringify(dashboardAssetTreeSeal(destinationRoot)) !==
    JSON.stringify(expected)
  ) {
    throw new Error("platform_worker_release_dashboard_drift");
  }
}

export function createPlatformUploadCustody(
  closurePath: string,
  expected: DashboardAssetSeal,
  uploadEntrypointPath: string,
  parentPath: string,
): Readonly<{
  closurePath: string;
  configPath: string;
  uploadEntrypointPath: string;
  assertUnchanged: () => void;
  dispose: () => void;
}> {
  const sourceRoot = resolve(closurePath);
  const sourceEntrypoint = resolve(uploadEntrypointPath);
  const entryRelative = relative(sourceRoot, sourceEntrypoint).replaceAll(
    "\\",
    "/",
  );
  if (
    entryRelative === "" ||
    entryRelative.startsWith("../") ||
    isAbsolute(entryRelative) ||
    !expected.entries.some((entry) => entry.path === entryRelative) ||
    !expected.entries.some((entry) => entry.path === "wrangler.toml")
  ) {
    throw new Error("platform_worker_release_upload_custody_invalid");
  }
  const parent = resolve(parentPath);
  assertOutsideGitWorktree(join(parent, "upload-custody"));
  const parentInfo = lstatSync(parent);
  if (
    !parentInfo.isDirectory() ||
    parentInfo.isSymbolicLink() ||
    parentInfo.uid !== process.getuid?.() ||
    (parentInfo.mode & 0o077) !== 0 ||
    realpathSync(parent) !== parent
  ) {
    throw new Error("platform_worker_release_upload_custody_invalid");
  }
  const workspace = mkdtempSync(join(parent, ".takosumi-platform-upload-"));
  chmodSync(workspace, 0o700);
  const destinationRoot = join(workspace, "closure");
  try {
    copyExactAssetTree(sourceRoot, destinationRoot, expected);
    if (
      JSON.stringify(dashboardAssetTreeSeal(destinationRoot)) !==
      JSON.stringify(expected)
    ) {
      throw new Error("platform_worker_release_upload_custody_invalid");
    }
    const identity = physicalTreeIdentitySeal(destinationRoot);
    const pathCustody = physicalDirectoryPathCustodySeal(
      parent,
      destinationRoot,
    );
    let disposed = false;
    return {
      closurePath: destinationRoot,
      configPath: join(destinationRoot, "wrangler.toml"),
      uploadEntrypointPath: join(destinationRoot, entryRelative),
      assertUnchanged: () => {
        if (disposed) {
          throw new Error("platform_worker_release_upload_custody_drift");
        }
        assertPlatformUploadCustody({
          closurePath: destinationRoot,
          expected,
          identity,
          pathCustody,
        });
      },
      dispose: () => {
        if (disposed) return;
        disposed = true;
        rmSync(workspace, { recursive: true, force: true });
      },
    };
  } catch (error) {
    rmSync(workspace, { recursive: true, force: true });
    throw error;
  }
}

function assertPlatformUploadCustody(
  custody: Readonly<{
    closurePath: string;
    expected: DashboardAssetSeal;
    identity: PhysicalTreeIdentitySeal;
    pathCustody: PhysicalDirectoryPathCustodySeal;
  }>,
): void {
  const errorCode = "platform_worker_release_upload_custody_drift";
  try {
    assertPhysicalDirectoryPathUnchanged(custody.pathCustody, errorCode);
    assertPhysicalTreeUnchanged(
      custody.closurePath,
      custody.expected,
      custody.identity,
      errorCode,
    );
    assertPhysicalDirectoryPathUnchanged(custody.pathCustody, errorCode);
  } catch (error) {
    if (error instanceof Error && error.message === errorCode) throw error;
    throw new Error(errorCode, { cause: error });
  }
}

async function requiredPlatformUploadMutation(
  custody: Readonly<{ assertUnchanged: () => void }>,
  argv: readonly string[],
  command: PlatformReleaseCommand = requiredCommand,
): Promise<CommandResult> {
  return withPlatformUploadCustody(custody, () => command(argv));
}

async function requiredPlatformForwardUploadMutation(
  custody: Readonly<{
    configPath: string;
    assertUnchanged: () => void;
  }>,
  argv: readonly string[],
  plan: Pick<PlatformReleasePlan, "environment" | "predecessorContainer" | "predecessorVersionId">,
  command: PlatformReleaseCommand = requiredCommand,
): Promise<CommandResult> {
  // Finish the recursive local closure check before the final authoritative
  // Container read. Reusing the generic upload wrapper here would put that
  // filesystem work between the provider readback and the deploy command.
  custody.assertUnchanged();
  try {
    return await withPlatformForwardContainerPreflight(
      plan.predecessorContainer,
      () => readPlatformContainer(custody.configPath, plan.environment, command),
      () => command(argv),
      async () => {
        await Bun.sleep(5_000);
        const serving = await readServingVersion(custody.configPath, command);
        if (serving !== plan.predecessorVersionId) {
          throw new Error("platform_worker_release_predecessor_drift");
        }
        custody.assertUnchanged();
      },
    );
  } finally {
    // Preserve the post-attempt custody proof for both acknowledged and
    // ambiguous command outcomes.
    custody.assertUnchanged();
  }
}

export async function withPlatformUploadCustody<T>(
  custody: Readonly<{ assertUnchanged: () => void }>,
  mutation: () => Promise<T>,
): Promise<T> {
  custody.assertUnchanged();
  try {
    return await mutation();
  } finally {
    custody.assertUnchanged();
  }
}

export async function buildDryRunSeal(
  configPath: string,
  retainedOutput?: string,
  outputAlreadyExists = false,
  command: PlatformReleaseCommand = requiredCommand,
  buildRoot = ROOT,
): Promise<DashboardAssetSeal> {
  const output =
    retainedOutput ??
    createGlobalTransientDirectory("takosumi-platform-dry-run-");
  if (retainedOutput) assertOutsideGitWorktree(output);
  if (retainedOutput && !outputAlreadyExists) {
    mkdirSync(output, { mode: 0o700 });
  }
  try {
    const result = await command(
      [
        WRANGLER,
        "deploy",
        "--dry-run",
        "--outdir",
        output,
        "--containers-rollout",
        "immediate",
        "--strict",
        "--config",
        configPath,
      ],
      undefined,
      buildRoot,
    );
    if (result.exitCode !== 0) {
      throw new Error("platform_worker_release_dry_run_failed");
    }
    return dashboardAssetTreeSeal(output);
  } finally {
    if (!retainedOutput) rmSync(output, { recursive: true, force: true });
  }
}

function createGlobalTransientDirectory(prefix: string): string {
  const directory = mkdtempSync(join(resolve(tmpdir()), prefix));
  try {
    chmodSync(directory, 0o700);
    if (
      insideRoot(directory) ||
      realpathSync(directory) !== directory
    ) {
      throw new Error("platform_worker_release_output_must_be_globally_external");
    }
    assertOutsideGitWorktree(directory);
    return directory;
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}

async function assertPlanClosure(plan: PlatformReleasePlan): Promise<void> {
  assertReadableConfig(plan.configPath);
  assertPrivateFile(plan.sealedConfigPath);
  const config = readStablePhysicalBytes(
    plan.configPath,
    "platform_worker_release_config_invalid",
  );
  const configSource = new TextDecoder("utf-8", { fatal: true }).decode(config);
  assertConfigTargetsSource(configSource, plan.environment);
  assertPlatformRunnerImageProof(configSource, plan.runnerImageProof);
  if (digest(config) !== plan.configSha256) {
    throw new Error("platform_worker_release_config_drift");
  }
  const sealedConfig = readStablePhysicalBytes(
    plan.sealedConfigPath,
    "platform_worker_release_sealed_config_invalid",
  );
  const sealedConfigSource = new TextDecoder("utf-8", { fatal: true }).decode(
    sealedConfig,
  );
  const expectedSealedSource = expectedPlatformSealedConfigSource({
    source: configSource,
    originalConfigPath: plan.configPath,
    sealedConfigPath: plan.sealedConfigPath,
    sealedEntrypointPath: join(
      plan.closurePath,
      "source/deploy/platform/entry-worker.ts",
    ),
    sealedAssetsPath: join(plan.closurePath, "dashboard"),
    uploadEntrypointPath: plan.uploadEntrypointPath,
    hasExecutionEvidencePins: executionEvidencePinsPresent(sealedConfigSource),
  });
  if (
    digest(sealedConfig) !== plan.sealedConfigSha256 ||
    sealedConfigSource !== expectedSealedSource ||
    JSON.stringify(dashboardAssetTreeSeal(plan.closurePath)) !==
      JSON.stringify(plan.closure)
  ) {
    throw new Error("platform_worker_release_sealed_closure_drift");
  }
  const restoreConfig = readStablePhysicalBytes(
    plan.restoreSealedConfigPath,
    "platform_worker_release_restore_closure_invalid",
  );
  const restoreConfigSource = new TextDecoder("utf-8", {
    fatal: true,
  }).decode(restoreConfig);
  const expectedRestoreSource = expectedPlatformSealedConfigSource({
    source: platformRestoreConfigProjection(
      configSource,
      plan.predecessorContainer.image,
    ),
    originalConfigPath: plan.configPath,
    sealedConfigPath: plan.restoreSealedConfigPath,
    sealedEntrypointPath: join(
      plan.restoreClosurePath,
      "source/deploy/platform/entry-worker.ts",
    ),
    sealedAssetsPath: join(plan.restoreClosurePath, "dashboard"),
    uploadEntrypointPath: plan.restoreUploadEntrypointPath,
    hasExecutionEvidencePins: executionEvidencePinsPresent(restoreConfigSource),
  });
  if (
    digest(restoreConfig) !== plan.restoreSealedConfigSha256 ||
    restoreConfigSource !== expectedRestoreSource ||
    JSON.stringify(dashboardAssetTreeSeal(plan.restoreClosurePath)) !==
      JSON.stringify(plan.restoreClosure)
  ) {
    throw new Error("platform_worker_release_restore_closure_drift");
  }
  await assertSecretNamesUnchanged(
    plan.sealedConfigPath,
    plan.secretNamesSha256,
  );
  if (
    JSON.stringify(dashboardAssetTreeSeal(resolve(ROOT, "dashboard/dist"))) !==
    JSON.stringify(plan.dashboardAssets)
  ) {
    throw new Error("platform_worker_release_dashboard_drift");
  }
}

export type PlatformActionSource = Readonly<{
  repository: string;
  commit: string;
  authoritySha256: string;
}>;

export type PlatformActionSourceRuntime = Readonly<{
  checkoutIdentity: () => Readonly<{ repository: string; commit: string }>;
  isAncestor: (ancestor: string, descendant: string) => boolean;
}>;

const platformActionSourceRuntime: PlatformActionSourceRuntime = {
  checkoutIdentity: () => ({
    repository: git(["remote", "get-url", "origin"]).trim(),
    commit: git(["--no-replace-objects", "rev-parse", "HEAD"]).trim(),
  }),
  isAncestor,
};

export function assertPlatformActionSource(
  plan: PlatformReleasePlan,
  action: "execute" | "recover" | "restore",
  runtime: PlatformActionSourceRuntime = platformActionSourceRuntime,
  expectedSource?: PlatformActionSource,
): PlatformActionSource {
  const pin = readPlatformReleaseSourcePin(plan.configPath);
  const checkout = runtime.checkoutIdentity();
  if (
    pin.repository !== plan.sourceRepository ||
    pin.commit !== plan.sourceCommit ||
    platformReleaseSourceAuthorityDigest(pin) !== plan.sourceAuthoritySha256 ||
    !sameGitRemote(checkout.repository, plan.sourceRepository) ||
    !/^[0-9a-f]{40}$/u.test(checkout.commit) ||
    (action === "execute"
      ? checkout.commit !== plan.sourceCommit
      : !runtime.isAncestor(plan.sourceCommit, checkout.commit))
  ) {
    throw new Error("platform_worker_release_source_drift");
  }
  const source = {
    ...checkout,
    authoritySha256: platformReleaseSourceAuthorityDigest({
      kind: "takosumi.platform-release-source@v1",
      ...checkout,
    }),
  };
  if (expectedSource && source.authoritySha256 !== expectedSource.authoritySha256) {
    throw new Error("platform_worker_release_source_drift");
  }
  return source;
}

export async function completeRelease(
  options: Extract<Options, { action: "execute" | "recover" }>,
  plan: PlatformReleasePlan,
  allowMutation: boolean,
  recoverySourceCommit?: string,
  command: PlatformReleaseCommand = requiredCommand,
  uploadCustodyFactory: typeof createPlatformUploadCustody =
    createPlatformUploadCustody,
  publicReadback: typeof verifyPublicReadback = verifyPublicReadback,
  sourceRuntime: PlatformActionSourceRuntime = platformActionSourceRuntime,
): Promise<void> {
  // Exported composition callers receive the same activation boundary as CLI execute.
  // Local-only v2 metering qualification can never become a generic v1 plan proof.
  const proof: unknown = plan.runnerImageProof;
  if (!record(proof) || typeof proof.image !== "string" || !isRunnerImageRuntimeInputPlanProof(proof, proof.image)) {
    throw new Error("platform_worker_release_runner_image_proof_invalid");
  }
  let fence = readPlatformMutationFence(options.plan, plan.confirmation);
  let mutationOutcome: "not-started" | "unknown" | "accepted" =
    fence?.outcome ?? "not-started";
  let lostAcknowledgement = false;
  let custody: ReturnType<typeof createPlatformUploadCustody> | null = null;
  const takeUploadCustody = () =>
    uploadCustodyFactory(
      plan.closurePath,
      plan.closure,
      plan.uploadEntrypointPath,
      dirname(plan.checkpointPath),
    );
  try {
    const source = assertPlatformActionSource(plan, options.action, sourceRuntime);
    if (recoverySourceCommit && recoverySourceCommit !== source.commit) {
      throw new Error("platform_worker_release_source_drift");
    }
    const assertSource = () =>
      assertPlatformActionSource(plan, options.action, sourceRuntime, source);
    custody = takeUploadCustody();
    if (fence === null) {
      if (!allowMutation) {
        throw new Error("platform_worker_release_recovery_not_started");
      }
      if (
        (await readServingVersion(custody.configPath, command)) !==
        plan.predecessorVersionId
      ) {
        throw new Error("platform_worker_release_predecessor_drift");
      }
      custody.assertUnchanged();
      // The first durable fence creates a sibling in the declared custody root
      // and therefore legitimately changes that root's ctime. Dispose the
      // preflight copy and take a new complete path/tree seal after the fence,
      // before the provider can observe any upload path.
      custody.dispose();
      custody = null;
      appendPlatformMutationFence(
        options.plan,
        plan.confirmation,
        { outcome: "unknown", versionId: null },
      );
      mutationOutcome = "unknown";
      custody = takeUploadCustody();
      const deployed = await requiredPlatformForwardUploadMutation(
        custody,
        platformWorkerDeployArguments(
          custody.configPath,
          plan.releaseTag,
          platformReleaseMessage(plan),
          custody.uploadEntrypointPath,
        ),
        plan,
        async (argv) => {
          assertSource();
          return command(argv);
        },
      );
      const deployedVersionId = parseDeployedVersion(
        `${deployed.stdout}\n${deployed.stderr}`,
      );
      appendPlatformMutationFence(
        options.plan,
        plan.confirmation,
        { outcome: "accepted", versionId: deployedVersionId },
      );
      fence = { outcome: "accepted", versionId: deployedVersionId };
      mutationOutcome = "accepted";
    }

    let deployedVersionId: string;
    if (fence.outcome === "unknown") {
      const versions = await command([
        WRANGLER,
        "versions",
        "list",
        "--config",
        custody.configPath,
        "--json",
      ]);
      deployedVersionId = selectRecoveredVersion(
        versions.stdout,
        plan.createdAt,
        plan.releaseTag,
      );
      appendPlatformMutationFence(
        options.plan,
        plan.confirmation,
        { outcome: "accepted", versionId: deployedVersionId },
      );
      mutationOutcome = "accepted";
      lostAcknowledgement = true;
    } else {
      deployedVersionId = fence.versionId!;
    }

    await waitForExactServingVersion(
      custody.configPath,
      deployedVersionId,
      plan.predecessorVersionId,
      command,
    );
    await verifyPublishedVersion(
      custody.configPath,
      deployedVersionId,
      plan.releaseTag,
      platformReleaseMessage(plan),
      command,
    );
    const runnerImage = configuredRunnerImage(custody.configPath);
    const runnerImageChanged = runnerImage !== plan.predecessorContainer.image;
    if (!runnerImageChanged) {
      await publicReadback(plan.environment, deployedVersionId);
    }
    const deployedContainer = await waitForPlatformContainer(
      custody.configPath,
      plan.environment,
      runnerImage,
      command,
      plan.predecessorContainer,
    );
    if (runnerImageChanged) {
      // The Runner image may take longer to converge than Worker traffic.
      // Confirm the selected Version is still serving before recording ready.
      if (await readServingVersion(custody.configPath, command) !== deployedVersionId) {
        throw new Error("platform_worker_release_concurrent_version");
      }
      await publicReadback(plan.environment, deployedVersionId);
    }
    custody.assertUnchanged();
    assertSource();
    const evidence = createPlatformReadyEvidence({
      plan,
      completedAt: new Date().toISOString(),
      deployedVersionId,
      deployedContainer,
      reviewer: options.reviewer,
      lostAcknowledgement,
      ...(options.action === "recover" ? { recoverySource: source } : {}),
    });
    writePrivate(
      options.evidence,
      new TextEncoder().encode(`${JSON.stringify(evidence, null, 2)}\n`),
    );
    process.stdout.write(
      `${JSON.stringify({ kind: evidence.kind, status: evidence.status, deployedVersionId, lostAcknowledgement, evidence: options.evidence })}\n`,
    );
  } catch (error) {
    try {
      const observedFence = readPlatformMutationFence(
        options.plan,
        plan.confirmation,
      );
      mutationOutcome = observedFence?.outcome ?? mutationOutcome;
    } catch {
      // A torn checkpoint can only prove ambiguity after the durable
      // pre-command boundary, never that the target was untouched.
      mutationOutcome = "unknown";
    }
    const evidence = {
      kind: "takosumi.platform-worker-release-evidence@v3",
      status: "incomplete",
      completedAt: new Date().toISOString(),
      environment: plan.environment,
      sourceRepository: plan.sourceRepository,
      sourceCommit: plan.sourceCommit,
      sourceAuthoritySha256: plan.sourceAuthoritySha256,
      configPath: plan.configPath,
      configSha256: plan.configSha256,
      sealedConfigSha256: plan.sealedConfigSha256,
      closureSha256: plan.closure.digest,
      dashboardAssetsSha256: plan.dashboardAssets.digest,
      dryRunSha256: plan.dryRun.digest,
      secretNamesSha256: plan.secretNamesSha256,
      predecessorVersionId: plan.predecessorVersionId,
      releaseTag: plan.releaseTag,
      planConfirmation: plan.confirmation,
      reviewer: options.reviewer,
      mutationOutcome,
      failureBoundary:
        mutationOutcome === "not-started"
          ? "pre-mutation"
          : mutationOutcome === "unknown"
            ? "post-mutation-unknown"
            : "post-mutation-readback",
      diagnostic: platformFailureDiagnostic(error),
      failureCode: "platform_worker_release_incomplete",
    } as const;
    writePrivate(
      options.evidence,
      new TextEncoder().encode(`${JSON.stringify(evidence, null, 2)}\n`),
    );
    throw new Error("platform_worker_release_incomplete", { cause: error });
  } finally {
    custody?.dispose();
  }
}

function assertPlatformRestorePathGraph(
  options: Extract<Options, { action: "restore" }>,
  plan: PlatformReleasePlan,
): void {
  const lock = platformRestoreLockIdentity(options.plan, plan.confirmation);
  const requested = [
    { label: "plan", path: options.plan },
    { label: "evidence", path: options.evidence },
    { label: "config", path: plan.configPath },
    { label: "closure", path: plan.closurePath },
    { label: "sealed-config", path: plan.sealedConfigPath },
    { label: "upload-entrypoint", path: plan.uploadEntrypointPath },
    { label: "checkpoint", path: plan.checkpointPath },
    {
      label: "restore-checkpoint",
      path: `${plan.checkpointPath}.restore`,
    },
    { label: "restore-closure", path: plan.restoreClosurePath },
    { label: "restore-sealed-config", path: plan.restoreSealedConfigPath },
    {
      label: "restore-upload-entrypoint",
      path: plan.restoreUploadEntrypointPath,
    },
    { label: "restore-lock", path: lock.lockPath },
  ].map((entry) => {
    if (!isAbsolute(entry.path)) {
      throw new Error("platform_worker_release_path_invalid");
    }
    const absolute = resolve(entry.path);
    return {
      ...entry,
      absolute,
      canonical: canonicalFuturePath(absolute),
      status: optionalBigIntLstat(absolute),
    };
  });
  for (let leftIndex = 0; leftIndex < requested.length; leftIndex += 1) {
    const left = requested[leftIndex]!;
    for (
      let rightIndex = leftIndex + 1;
      rightIndex < requested.length;
      rightIndex += 1
    ) {
      const right = requested[rightIndex]!;
      if (
        left.canonical === right.canonical ||
        (left.status !== null &&
          right.status !== null &&
          left.status.dev === right.status.dev &&
          left.status.ino === right.status.ino)
      ) {
        throw new Error("platform_worker_restore_path_alias");
      }
    }
  }
  const canonicalLockDirectory = canonicalFuturePath(lock.directory);
  const pendingPrefix = `${basename(lock.lockPath)}.pending-`;
  if (
    requested.some(
      (entry) =>
        entry.label !== "restore-lock" &&
        dirname(entry.canonical) === canonicalLockDirectory &&
        basename(entry.canonical).startsWith(pendingPrefix),
    )
  ) {
    throw new Error("platform_worker_restore_path_alias");
  }
}

function canonicalFuturePath(path: string): string {
  let cursor = resolve(path);
  const missing: string[] = [];
  for (;;) {
    try {
      return resolve(realpathSync(cursor), ...missing);
    } catch (error) {
      if (!fileSystemError(error, "ENOENT")) throw error;
      const parent = dirname(cursor);
      if (parent === cursor) throw error;
      missing.unshift(basename(cursor));
      cursor = parent;
    }
  }
}

async function completeRestore(
  options: Extract<Options, { action: "restore" }>,
  plan: PlatformReleasePlan,
  restoreSourceCommit: string,
): Promise<void> {
  const source = assertPlatformActionSource(plan, "restore");
  if (restoreSourceCommit !== source.commit) {
    throw new Error("platform_worker_release_source_drift");
  }
  const sourceBoundCommand: PlatformReleaseCommand = async (argv) => {
    assertPlatformActionSource(plan, "restore", platformActionSourceRuntime, source);
    return requiredCommand(argv);
  };
  const forward = readPlatformMutationFence(options.plan, plan.confirmation);
  if (forward?.outcome !== "accepted" || !forward.versionId) {
    throw new Error("platform_worker_restore_forward_release_incomplete");
  }
  let custody: ReturnType<typeof createPlatformUploadCustody> | null = null;
  const takeUploadCustody = () =>
    createPlatformUploadCustody(
      plan.restoreClosurePath,
      plan.restoreClosure,
      plan.restoreUploadEntrypointPath,
      dirname(plan.checkpointPath),
    );
  try {
    custody = takeUploadCustody();
    const restoreTag = platformRestoreTag(plan);
    const restoreMessage = platformRestoreMessage(plan);
    let fence = readPlatformRestoreFence(options.plan, plan.confirmation);
    let restoreVersionId: string;
    if (fence.container === undefined) {
      const serving = await readServingVersion(custody.configPath);
      if (serving !== forward.versionId) {
        throw new Error("platform_worker_restore_concurrent_version");
      }
      const currentContainer = await readPlatformContainer(
        custody.configPath,
        plan.environment,
      );
      assertPlatformRestoreCandidate(
        currentContainer,
        plan.predecessorContainer,
        configuredRunnerImage(plan.sealedConfigPath),
      );
      custody.assertUnchanged();
      // Creating the staged restore fence changes the custody root's directory
      // identity. Re-copy and re-seal after that durable write so the provider
      // mutation is guarded by one stable root-to-file path graph.
      custody.dispose();
      custody = null;
      appendPlatformRestoreFence(
        options.plan,
        plan.confirmation,
        "container",
        { outcome: "unknown", versionId: null },
      );
      custody = takeUploadCustody();
      const restored = await requiredPlatformUploadMutation(
        custody,
        platformWorkerDeployArguments(
          custody.configPath,
          restoreTag,
          restoreMessage,
          custody.uploadEntrypointPath,
        ),
        sourceBoundCommand,
      );
      restoreVersionId = parseDeployedVersion(
        `${restored.stdout}\n${restored.stderr}`,
      );
      appendPlatformRestoreFence(
        options.plan,
        plan.confirmation,
        "container",
        { outcome: "accepted", versionId: restoreVersionId },
      );
      fence = readPlatformRestoreFence(options.plan, plan.confirmation);
    } else if (fence.container.outcome === "unknown") {
      const versions = await requiredCommand([
        WRANGLER,
        "versions",
        "list",
        "--config",
        custody.configPath,
        "--json",
      ]);
      restoreVersionId = selectRecoveredVersion(
        versions.stdout,
        plan.createdAt,
        restoreTag,
      );
      appendPlatformRestoreFence(
        options.plan,
        plan.confirmation,
        "container",
        { outcome: "accepted", versionId: restoreVersionId },
      );
      fence = readPlatformRestoreFence(options.plan, plan.confirmation);
    } else {
      restoreVersionId = fence.container.versionId!;
    }

    await waitForServingTransition(
      custody.configPath,
      restoreVersionId,
      [forward.versionId, plan.predecessorVersionId],
    );
    await verifyPublishedVersion(
      custody.configPath,
      restoreVersionId,
      restoreTag,
      restoreMessage,
    );
    const restoredContainer = await waitForPlatformContainer(
      custody.configPath,
      plan.environment,
      plan.predecessorContainer.image,
    );
    assertPlatformRestoreCandidate(
      restoredContainer,
      plan.predecessorContainer,
      configuredRunnerImage(plan.sealedConfigPath),
    );
    assertPlatformContainerComplete(
      restoredContainer,
      plan.predecessorContainer.image,
    );

    if (fence.worker === undefined) {
      appendPlatformRestoreFence(
        options.plan,
        plan.confirmation,
        "worker",
        { outcome: "unknown", versionId: null },
      );
      await requiredPlatformUploadMutation(
        custody,
        platformWorkerRestoreVersionArguments(
          custody.configPath,
          plan.predecessorVersionId,
          restoreMessage,
        ),
        sourceBoundCommand,
      );
      appendPlatformRestoreFence(
        options.plan,
        plan.confirmation,
        "worker",
        { outcome: "accepted", versionId: plan.predecessorVersionId },
      );
    } else if (fence.worker.outcome === "unknown") {
      const serving = await readServingVersion(custody.configPath);
      if (serving !== plan.predecessorVersionId) {
        if (serving !== restoreVersionId) {
          throw new Error("platform_worker_restore_concurrent_version");
        }
        // This is an explicit reviewed recovery after authoritative readback
        // proved the exact predecessor is not serving. Re-issuing the exact
        // one-Version routing intent is idempotent; no upload is repeated.
        await requiredPlatformUploadMutation(
          custody,
          platformWorkerRestoreVersionArguments(
            custody.configPath,
            plan.predecessorVersionId,
            restoreMessage,
          ),
          sourceBoundCommand,
        );
      }
      appendPlatformRestoreFence(
        options.plan,
        plan.confirmation,
        "worker",
        { outcome: "accepted", versionId: plan.predecessorVersionId },
      );
    } else if (fence.worker.versionId !== plan.predecessorVersionId) {
      throw new Error("platform_worker_restore_checkpoint_invalid");
    }

    await waitForServingTransition(
      custody.configPath,
      plan.predecessorVersionId,
      [restoreVersionId],
    );
    await verifyPublicReadback(plan.environment, plan.predecessorVersionId);
    const finalContainer = await waitForPlatformContainer(
      custody.configPath,
      plan.environment,
      plan.predecessorContainer.image,
    );
    assertPlatformRestoreCandidate(
      finalContainer,
      plan.predecessorContainer,
      configuredRunnerImage(plan.sealedConfigPath),
    );
    assertPlatformContainerComplete(
      finalContainer,
      plan.predecessorContainer.image,
    );
    custody.assertUnchanged();
    assertPlatformActionSource(plan, "restore", platformActionSourceRuntime, source);
    const evidence = {
      kind: "takosumi.platform-worker-restore-evidence@v1",
      status: "restored",
      completedAt: new Date().toISOString(),
      environment: plan.environment,
      sourceRepository: plan.sourceRepository,
      sourceCommit: plan.sourceCommit,
      sourceAuthoritySha256: plan.sourceAuthoritySha256,
      restoreSourceRepository: source.repository,
      restoreSourceCommit: source.commit,
      restoreSourceAuthoritySha256: source.authoritySha256,
      planConfirmation: plan.confirmation,
      reviewer: options.reviewer,
      deployedVersionId: forward.versionId,
      restoreVersionId,
      predecessorVersionId: plan.predecessorVersionId,
      predecessorContainer: plan.predecessorContainer,
      restoredContainer,
      finalContainer,
    } as const;
    writePrivate(
      options.evidence,
      new TextEncoder().encode(`${JSON.stringify(evidence, null, 2)}\n`),
    );
    process.stdout.write(
      `${JSON.stringify({ kind: evidence.kind, status: evidence.status, predecessorVersionId: evidence.predecessorVersionId, evidence: options.evidence })}\n`,
    );
  } finally {
    custody?.dispose();
  }
}

async function waitForServingTransition(
  configPath: string,
  expectedVersionId: string,
  allowedPriorVersionIds: readonly string[],
): Promise<void> {
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    const serving = await readServingVersion(configPath);
    if (serving === expectedVersionId) return;
    if (!allowedPriorVersionIds.includes(serving)) {
      throw new Error("platform_worker_restore_concurrent_version");
    }
    if (attempt < 8) await Bun.sleep(attempt * 1_000);
  }
  throw new Error("platform_worker_restore_readback_incomplete");
}

function platformReleaseMessage(plan: PlatformReleasePlan): string {
  return `takosumi-platform-release ${plan.confirmation}`;
}

function platformRestoreMessage(plan: PlatformReleasePlan): string {
  return `takosumi-platform-restore ${plan.confirmation}`;
}

function platformRestoreTag(plan: PlatformReleasePlan): string {
  return `tks-rst-${plan.confirmation.slice("sha256:".length, "sha256:".length + 48)}`;
}

function platformReleaseTag(identity: Readonly<Record<string, unknown>>): string {
  const environment = identity.environment;
  if (environment !== "staging" && environment !== "production") {
    throw new Error("platform_worker_release_plan_invalid");
  }
  const identityDigest = digest(
    new TextEncoder().encode(JSON.stringify(identity)),
  ).slice("sha256:".length);
  return `tks-${environment === "staging" ? "stg" : "prod"}-${identityDigest.slice(0, 48)}`;
}

function parsePlan(
  bytes: Uint8Array,
  confirmation: string,
  environment: PlatformEnvironment,
): PlatformReleasePlan {
  const value = JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  ) as unknown;
  if (!record(value)) throw new Error("platform_worker_release_plan_invalid");
  const { confirmation: recorded, releaseTag, ...identity } = value;
  const subject = { ...identity, releaseTag };
  if (
    JSON.stringify(Object.keys(value).sort()) !==
      JSON.stringify(
        [
          "kind",
          "createdAt",
          "environment",
          "sourceRepository",
          "sourceCommit",
          "sourceAuthoritySha256",
          "runnerImageProof",
          "releaseNonce",
          "configPath",
          "configSha256",
          "closurePath",
          "closure",
          "sealedConfigPath",
          "sealedConfigSha256",
          "uploadEntrypointPath",
          "checkpointPath",
          "restoreClosurePath",
          "restoreClosure",
          "restoreSealedConfigPath",
          "restoreSealedConfigSha256",
          "restoreUploadEntrypointPath",
          "restoreDryRun",
          "dashboardAssets",
          "dryRun",
          "secretNamesSha256",
          "predecessorVersionId",
          "predecessorContainer",
          "releaseTag",
          "confirmation",
        ].sort(),
      ) ||
    value.kind !== "takosumi.platform-worker-release-plan@v6" ||
    typeof value.createdAt !== "string" ||
    !Number.isFinite(Date.parse(value.createdAt)) ||
    value.environment !== environment ||
    typeof value.sourceRepository !== "string" ||
    value.sourceRepository.trim().length === 0 ||
    value.sourceRepository.length > 4_096 ||
    typeof value.sourceCommit !== "string" ||
    !COMMIT.test(value.sourceCommit) ||
    typeof value.sourceAuthoritySha256 !== "string" ||
    !SHA256.test(value.sourceAuthoritySha256) ||
    value.sourceAuthoritySha256 !==
      platformReleaseSourceAuthorityDigest({
        kind: "takosumi.platform-release-source@v1",
        repository: value.sourceRepository,
        commit: value.sourceCommit,
      }) ||
    !record(value.runnerImageProof) ||
    typeof value.runnerImageProof.image !== "string" ||
    !isRunnerImageRuntimeInputPlanProof(
      value.runnerImageProof,
      value.runnerImageProof.image,
    ) ||
    typeof value.releaseNonce !== "string" ||
    !/^[0-9a-f]{32}$/u.test(value.releaseNonce) ||
    typeof value.configPath !== "string" ||
    !isAbsolute(value.configPath) ||
    typeof value.configSha256 !== "string" ||
    !SHA256.test(value.configSha256) ||
    typeof value.closurePath !== "string" ||
    !isAbsolute(value.closurePath) ||
    typeof value.sealedConfigPath !== "string" ||
    value.sealedConfigPath !== join(value.closurePath, "wrangler.toml") ||
    typeof value.sealedConfigSha256 !== "string" ||
    !SHA256.test(value.sealedConfigSha256) ||
    typeof value.uploadEntrypointPath !== "string" ||
    !isAbsolute(value.uploadEntrypointPath) ||
    !insideDirectory(value.uploadEntrypointPath, join(value.closurePath, "dry-run")) ||
    typeof value.checkpointPath !== "string" ||
    !isAbsolute(value.checkpointPath) ||
    typeof value.restoreClosurePath !== "string" ||
    !isAbsolute(value.restoreClosurePath) ||
    typeof value.restoreSealedConfigPath !== "string" ||
    value.restoreSealedConfigPath !==
      join(value.restoreClosurePath, "wrangler.toml") ||
    typeof value.restoreSealedConfigSha256 !== "string" ||
    !SHA256.test(value.restoreSealedConfigSha256) ||
    typeof value.restoreUploadEntrypointPath !== "string" ||
    !isAbsolute(value.restoreUploadEntrypointPath) ||
    !insideDirectory(
      value.restoreUploadEntrypointPath,
      join(value.restoreClosurePath, "dry-run"),
    ) ||
    !validAssetSeal(value.closure) ||
    !validAssetSeal(value.restoreClosure) ||
    !validAssetSeal(value.dashboardAssets) ||
    !validAssetSeal(value.dryRun) ||
    !validAssetSeal(value.restoreDryRun) ||
    !value.dryRun.entries.some(
      (entry) =>
        entry.path ===
        relative(
          join(value.closurePath as string, "dry-run"),
          value.uploadEntrypointPath as string,
        ).replaceAll("\\", "/"),
    ) ||
    !value.restoreDryRun.entries.some(
      (entry) =>
        entry.path ===
        relative(
          join(value.restoreClosurePath as string, "dry-run"),
          value.restoreUploadEntrypointPath as string,
        ).replaceAll("\\", "/"),
    ) ||
    typeof value.secretNamesSha256 !== "string" ||
    !SHA256.test(value.secretNamesSha256) ||
    typeof value.predecessorVersionId !== "string" ||
    !VERSION.test(value.predecessorVersionId) ||
    !validPlatformContainerState(value.predecessorContainer) ||
    typeof releaseTag !== "string" ||
    releaseTag !== platformReleaseTag(identity) ||
    typeof recorded !== "string" ||
    !SHA256.test(recorded) ||
    confirmation !== recorded ||
    digest(new TextEncoder().encode(JSON.stringify(subject))) !== recorded
  ) {
    throw new Error("platform_worker_release_plan_invalid");
  }
  return value as unknown as PlatformReleasePlan;
}

function validAssetSeal(value: unknown): value is DashboardAssetSeal {
  if (
    !record(value) ||
    JSON.stringify(Object.keys(value).sort()) !==
      JSON.stringify(["digest", "entries"]) ||
    typeof value.digest !== "string" ||
    !SHA256.test(value.digest) ||
    !Array.isArray(value.entries) ||
    value.entries.length === 0
  ) {
    return false;
  }
  const paths: string[] = [];
  for (const entry of value.entries) {
    if (
      !record(entry) ||
      JSON.stringify(Object.keys(entry).sort()) !==
        JSON.stringify(["path", "sha256", "size"]) ||
      typeof entry.path !== "string" ||
      entry.path.length === 0 ||
      entry.path.includes("\\") ||
      isAbsolute(entry.path) ||
      entry.path.split("/").some((part) => part === "" || part === "." || part === "..") ||
      typeof entry.size !== "number" ||
      !Number.isSafeInteger(entry.size) ||
      entry.size < 0 ||
      typeof entry.sha256 !== "string" ||
      !SHA256.test(entry.sha256)
    ) {
      return false;
    }
    paths.push(entry.path);
  }
  if (
    new Set(paths).size !== paths.length ||
    JSON.stringify(paths) !==
      JSON.stringify([...paths].sort(codePointCompare))
  ) {
    return false;
  }
  return (
    value.digest ===
    digest(
      new TextEncoder().encode(
        JSON.stringify({
          kind: "takosumi.dashboard-asset-tree@v1",
          entries: value.entries,
        }),
      ),
    )
  );
}

export function parseServingVersion(stdout: string): string {
  let value: unknown;
  try {
    value = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error("platform_worker_release_serving_version_invalid");
  }
  if (
    !record(value) ||
    !Array.isArray(value.versions) ||
    value.versions.length !== 1 ||
    !record(value.versions[0]) ||
    value.versions[0].percentage !== 100
  ) {
    throw new Error("platform_worker_release_serving_version_invalid");
  }
  const id = value.versions[0].version_id;
  if (typeof id !== "string" || !VERSION.test(id)) {
    throw new Error("platform_worker_release_serving_version_invalid");
  }
  return id;
}

export function assertServingVersion(
  stdout: string,
  expectedVersionId: string,
  predecessorVersionId: string,
): void {
  const current = parseServingVersion(stdout);
  if (current === predecessorVersionId) {
    throw new Error("platform_worker_release_predecessor_unchanged");
  }
  if (current !== expectedVersionId) {
    throw new Error("platform_worker_release_concurrent_version");
  }
}

export function selectRecoveredVersion(
  stdout: string,
  planCreatedAt: string,
  expectedTag: string,
): string {
  const value = JSON.parse(stdout) as unknown;
  if (!Array.isArray(value) || !Number.isFinite(Date.parse(planCreatedAt))) {
    throw new Error("platform_worker_release_versions_invalid");
  }
  const ids = value.flatMap((entry) => {
    if (!record(entry))
      throw new Error("platform_worker_release_versions_invalid");
    const metadata = entry.metadata;
    const annotations = entry.annotations;
    if (!record(metadata)) {
      throw new Error("platform_worker_release_versions_invalid");
    }
    const id = entry.id;
    const createdOn = metadata.created_on;
    if (
      typeof id !== "string" ||
      !VERSION.test(id) ||
      typeof createdOn !== "string" ||
      !Number.isFinite(Date.parse(createdOn))
    ) {
      throw new Error("platform_worker_release_versions_invalid");
    }
    return Date.parse(createdOn) >= Date.parse(planCreatedAt) &&
        record(annotations) &&
        annotations["workers/tag"] === expectedTag
      ? [id]
      : [];
  });
  if (ids.length !== 1) {
    throw new Error("platform_worker_release_recovery_version_ambiguous");
  }
  return ids[0]!;
}

export function bindingNames(stdout: string): readonly string[] {
  const value = JSON.parse(stdout) as unknown;
  if (
    !record(value) ||
    !record(value.resources) ||
    !Array.isArray(value.resources.bindings)
  ) {
    throw new Error("platform_worker_release_version_invalid");
  }
  const names = new Set<string>();
  for (const binding of value.resources.bindings) {
    if (!record(binding))
      throw new Error("platform_worker_release_version_invalid");
    for (const key of ["name", "binding"] as const) {
      const candidate = binding[key];
      if (typeof candidate === "string") names.add(candidate);
    }
  }
  return [...names].sort(codePointCompare);
}

export function secretNames(stdout: string): readonly string[] {
  const value = JSON.parse(stdout) as unknown;
  if (!Array.isArray(value) || value.length > 256) {
    throw new Error("platform_worker_release_secret_list_invalid");
  }
  const names = value.map((entry) => {
    if (!record(entry) || typeof entry.name !== "string") {
      throw new Error("platform_worker_release_secret_list_invalid");
    }
    if (!/^[A-Z][A-Z0-9_]{0,127}$/u.test(entry.name)) {
      throw new Error("platform_worker_release_secret_list_invalid");
    }
    return entry.name;
  });
  if (new Set(names).size !== names.length) {
    throw new Error("platform_worker_release_secret_list_invalid");
  }
  return names.sort(codePointCompare);
}

export function assertPublishedVersion(
  stdout: string,
  expectedHostedService: string,
  expectedVersionId?: string,
  expectedTag?: string,
  expectedMessage?: string,
): void {
  const value = JSON.parse(stdout) as unknown;
  if (
    !record(value) ||
    !record(value.resources) ||
    !record(value.resources.script) ||
    !Array.isArray(value.resources.script.handlers) ||
    !Array.isArray(value.resources.bindings) ||
    value.resources.script.handlers.some(
      (handler) => typeof handler !== "string",
    )
  ) {
    throw new Error("platform_worker_release_version_invalid");
  }
  if (
    expectedVersionId !== undefined &&
    (value.id !== expectedVersionId ||
      !record(value.annotations) ||
      value.annotations["workers/tag"] !== expectedTag ||
      value.annotations["workers/message"] !== expectedMessage)
  ) {
    throw new Error("platform_worker_release_version_identity_invalid");
  }
  const bindings = value.resources.bindings;
  for (const required of REQUIRED_BINDINGS) {
    const matches = bindings.filter(
      (binding) =>
        record(binding) &&
        (binding.name === required || binding.binding === required),
    );
    const expectedType = PLATFORM_BINDINGS[required]?.kind;
    if (
      matches.length !== 1 ||
      !record(matches[0]) ||
      matches[0].type !== expectedType ||
      (required === "HOSTED" && matches[0].service !== expectedHostedService)
    ) {
      throw new Error("platform_worker_release_binding_invalid");
    }
  }
  const rawNamedHandlers = value.resources.script.named_handlers;
  if (rawNamedHandlers !== undefined && !Array.isArray(rawNamedHandlers)) {
    throw new Error("platform_worker_release_version_invalid");
  }
  const namedHandlers = (rawNamedHandlers ?? []).map((handler) => {
    if (!record(handler) || typeof handler.name !== "string") {
      throw new Error("platform_worker_release_version_invalid");
    }
    return handler.name;
  });
  const handlers = new Set([
    ...(value.resources.script.handlers as readonly string[]),
    ...namedHandlers,
  ]);
  if (!handlers.has("fetch")) {
    throw new Error("platform_worker_release_fetch_handler_missing");
  }
}

/**
 * Validate the immutable Version used by the read-only status lane.
 *
 * Unlike publication readback, status has no release tag or message to prove:
 * it identifies the exact 100%-serving Version first, then validates only the
 * binding/handler closure that the realized target is expected to serve.
 */
export function assertPlatformWorkerStatusVersion(
  stdout: string,
  expectedHostedService: string,
  expectedVersionId: string,
): readonly Readonly<{ name: string; type: string }>[] {
  assertPublishedVersion(stdout, expectedHostedService);
  let value: unknown;
  try {
    value = JSON.parse(stdout) as unknown;
  } catch {
    throw new Error("platform_worker_release_status_version_invalid");
  }
  if (
    !VERSION.test(expectedVersionId) ||
    !record(value) ||
    typeof value.id !== "string" ||
    !VERSION.test(value.id) ||
    value.id !== expectedVersionId
  ) {
    throw new Error("platform_worker_release_status_version_identity_invalid");
  }
  const resources = record(value) ? value.resources : undefined;
  if (!record(resources) || !Array.isArray(resources.bindings)) {
    throw new Error("platform_worker_release_status_version_invalid");
  }
  return REQUIRED_BINDINGS.map((name) => {
    const binding = resources.bindings.find(
      (entry) =>
        record(entry) && (entry.name === name || entry.binding === name),
    );
    if (!record(binding) || typeof binding.type !== "string") {
      throw new Error("platform_worker_release_status_binding_invalid");
    }
    return { name, type: binding.type };
  });
}

type PlatformWorkerCodeVersionMatchOptions = Readonly<{
  allowPriorPins?: boolean;
  expectedPriorPins?: readonly string[];
}>;

export type PlatformWorkerCodeVersionAuthority = Readonly<{
  handlers: readonly string[];
  lastDeployedFrom: string;
  namedHandlers: readonly unknown[];
  durableObjectNamespaces: readonly Readonly<{
    name: string;
    className: string;
    namespaceId: string;
  }>[];
}>;

export function assertPlatformWorkerCodeVersionMatchesConfig(
  stdout: string,
  configSource: string,
  hostedService: string,
  secretNamesExpected: readonly string[],
  options: PlatformWorkerCodeVersionMatchOptions = {},
): PlatformWorkerCodeVersionAuthority {
  let version: unknown;
  let config: Record<string, unknown>;
  try {
    version = JSON.parse(stdout) as unknown;
    config = Bun.TOML.parse(configSource) as Record<string, unknown>;
  } catch {
    throw new Error("platform_worker_code_version_shape_unsupported");
  }
  if (!record(version) || !record(version.resources)) {
    throw new Error("platform_worker_code_version_shape_unsupported");
  }
  platformWorkerCodeExactKeys(version.resources, [
    "bindings",
    "script",
    "script_runtime",
  ]);
  assertPlatformWorkerStatusVersion(stdout, hostedService, String(version.id));
  const script = version.resources.script;
  const runtime = version.resources.script_runtime;
  if (!record(script) || !Array.isArray(script.named_handlers) || !record(runtime)) {
    throw new Error("platform_worker_code_version_shape_unsupported");
  }
  platformWorkerCodeExactKeys(script, [
    "etag",
    "handlers",
    "last_deployed_from",
    "named_handlers",
  ]);
  if (
    !boundedString(script.etag, 256) ||
    !Array.isArray(script.handlers) ||
    script.handlers.some((handler) => !boundedString(handler, 128)) ||
    script.last_deployed_from !== "wrangler"
  ) {
    throw new Error("platform_worker_code_version_shape_unsupported");
  }
  const namedHandlers = script.named_handlers.map((entry) => {
    if (!record(entry)) {
      throw new Error("platform_worker_code_version_shape_unsupported");
    }
    platformWorkerCodeExactKeys(entry, ["handlers", "name"]);
    if (!boundedString(entry.name, 256) || !Array.isArray(entry.handlers)) {
      throw new Error("platform_worker_code_version_shape_unsupported");
    }
    return { name: entry.name, handlers: entry.handlers };
  }).sort((left, right) => codePointCompare(left.name, right.name));
  platformWorkerCodeExactKeys(runtime, [
    "assets",
    "compatibility_date",
    "compatibility_flags",
    "containers",
    "migration_tag",
    "usage_model",
  ]);
  const assets = config.assets;
  const migrations = platformWorkerCodeRecords(config.migrations);
  const containers = platformWorkerCodeRecords(config.containers);
  if (
    !record(runtime.assets) ||
    !record(assets) ||
    migrations.length === 0 ||
    containers.length !== 1 ||
    runtime.migration_tag !== migrations.at(-1)?.tag ||
    runtime.compatibility_date !== config.compatibility_date ||
    !platformWorkerCodeEqual(
      runtime.compatibility_flags,
      config.compatibility_flags,
    ) ||
    runtime.usage_model !== "standard" ||
    runtime.assets.not_found_handling !== assets.not_found_handling ||
    runtime.assets.serve_directly !== false ||
    runtime.assets.raw_run_worker_first !== assets.run_worker_first ||
    !Array.isArray(runtime.containers) ||
    runtime.containers.length !== 1 ||
    !record(runtime.containers[0]) ||
    runtime.containers[0].class_name !== containers[0]?.class_name
  ) {
    throw new Error("platform_worker_code_settings_mismatch");
  }
  // New Versions expose the provider's canonical root even though Wrangler
  // does not configure an asset base path. Keep accepting legacy omissions.
  const hasAssetBasePath = Object.hasOwn(runtime.assets, "base_path");
  if (hasAssetBasePath && runtime.assets.base_path !== "/") {
    throw new Error("platform_worker_code_settings_mismatch");
  }
  platformWorkerCodeExactKeys(runtime.assets, [
    ...(hasAssetBasePath ? ["base_path"] : []),
    "not_found_handling",
    "raw_run_worker_first",
    "serve_directly",
  ]);
  platformWorkerCodeExactKeys(runtime.containers[0], ["class_name"]);

  const expected = platformWorkerCodeExpectedBindings(config);
  const expectedSecrets = [...secretNamesExpected].sort(codePointCompare);
  const actualSecrets: string[] = [];
  const namespaces: Array<{
    name: string;
    className: string;
    namespaceId: string;
  }> = [];
  const seen = new Set<string>();
  if (!Array.isArray(version.resources.bindings)) {
    throw new Error("platform_worker_code_version_shape_unsupported");
  }
  for (const binding of version.resources.bindings) {
    if (!record(binding) || !boundedString(binding.name, 128) || seen.has(binding.name)) {
      throw new Error("platform_worker_code_version_shape_unsupported");
    }
    seen.add(binding.name);
    if (binding.type === "secret_text") {
      if (
        expected.has(binding.name) ||
        (options.allowPriorPins === true &&
          (EXECUTION_EVIDENCE_DIGEST_ENV_NAMES as readonly string[]).includes(binding.name))
      ) {
        throw new Error("platform_worker_code_binding_mismatch");
      }
      platformWorkerCodeExactKeys(binding, ["name", "type"]);
      actualSecrets.push(binding.name);
      continue;
    }
    if (
      options.allowPriorPins === true &&
      EXECUTION_EVIDENCE_DIGEST_ENV_NAMES.includes(binding.name)
    ) {
      platformWorkerCodeExactKeys(binding, ["name", "text", "type"]);
      const expectedPin = options.expectedPriorPins?.[
        (EXECUTION_EVIDENCE_DIGEST_ENV_NAMES as readonly string[]).indexOf(binding.name)
      ];
      if (binding.type !== "plain_text" || !SHA256.test(String(binding.text)) ||
        (expectedPin !== undefined && binding.text !== expectedPin)) {
        throw new Error("platform_worker_code_binding_mismatch");
      }
      continue;
    }
    const wanted = expected.get(binding.name);
    if (!wanted) throw new Error("platform_worker_code_binding_mismatch");
    if (wanted.type === "durable_object_namespace") {
      platformWorkerCodeExactKeys(binding, [
        "class_name",
        "name",
        "namespace_id",
        "type",
      ]);
      if (
        binding.type !== wanted.type ||
        binding.class_name !== wanted.class_name ||
        !/^[0-9a-f]{32}$/u.test(String(binding.namespace_id))
      ) {
        throw new Error("platform_worker_code_binding_mismatch");
      }
      namespaces.push({
        name: binding.name,
        className: binding.class_name,
        namespaceId: binding.namespace_id as string,
      });
      continue;
    }
    if (wanted.type === "ratelimit") {
      platformWorkerCodeExactKeys(binding, ["name", "type", "namespace_id", "simple"]);
      if (binding.type !== "ratelimit" || binding.namespace_id !== wanted.namespace_id ||
        !platformWorkerCodeEqual(binding.simple, wanted.simple)) {
        throw new Error("platform_worker_code_binding_mismatch");
      }
      continue;
    }
    platformWorkerCodeExactKeys(binding, Object.keys(wanted));
    if (Object.entries(wanted).some(([key, value]) => binding[key] !== value)) {
      throw new Error("platform_worker_code_binding_mismatch");
    }
  }
  actualSecrets.sort(codePointCompare);
  const priorPins = options.allowPriorPins === true
    ? EXECUTION_EVIDENCE_DIGEST_ENV_NAMES
    : [];
  if (
    !platformWorkerCodeEqual(actualSecrets, expectedSecrets) ||
    [...expected.keys()].some((name) => !seen.has(name)) ||
    priorPins.some((name) => !seen.has(name))
  ) {
    throw new Error("platform_worker_code_binding_mismatch");
  }
  return {
    handlers: script.handlers as readonly string[],
    lastDeployedFrom: script.last_deployed_from,
    namedHandlers,
    durableObjectNamespaces: namespaces.sort((left, right) =>
      codePointCompare(left.name, right.name)),
  };
}

function platformWorkerCodeExpectedBindings(
  config: Record<string, unknown>,
): Map<string, Record<string, unknown>> {
  const output = new Map<string, Record<string, unknown>>();
  const add = (value: Record<string, unknown>): void => {
    const name = value.name;
    if (typeof name !== "string" || output.has(name)) {
      throw new Error("platform_worker_code_config_shape_unsupported");
    }
    output.set(name, value);
  };
  if (!record(config.assets) || !record(config.version_metadata)) {
    throw new Error("platform_worker_code_config_shape_unsupported");
  }
  add({ name: config.assets.binding, type: "assets" });
  add({ name: config.version_metadata.binding, type: "version_metadata" });
  for (const binding of platformRateLimitBindings(config)) add({ ...binding });
  for (const value of platformWorkerCodeRecords(config.d1_databases)) {
    add({
      name: value.binding,
      database_id: value.database_id,
      id: value.database_id,
      type: "d1",
    });
  }
  for (const value of platformWorkerCodeRecords(config.r2_buckets)) {
    add({ name: value.binding, bucket_name: value.bucket_name, type: "r2_bucket" });
  }
  for (const value of platformWorkerCodeRecords(config.services)) {
    add({
      name: value.binding,
      environment: "production",
      service: value.service,
      type: "service",
    });
  }
  if (!record(config.durable_objects)) {
    throw new Error("platform_worker_code_config_shape_unsupported");
  }
  for (const value of platformWorkerCodeRecords(config.durable_objects.bindings)) {
    add({
      name: value.name,
      class_name: value.class_name,
      type: "durable_object_namespace",
    });
  }
  if (!record(config.vars)) {
    throw new Error("platform_worker_code_config_shape_unsupported");
  }
  for (const [name, text] of Object.entries(config.vars)) {
    if (typeof text !== "string") {
      throw new Error("platform_worker_code_config_shape_unsupported");
    }
    add({ name, text, type: "plain_text" });
  }
  return output;
}

function platformWorkerCodeRecords(value: unknown): readonly Record<string, unknown>[] {
  if (!Array.isArray(value) || value.some((entry) => !record(entry))) {
    throw new Error("platform_worker_code_config_shape_unsupported");
  }
  return value as readonly Record<string, unknown>[];
}

function platformWorkerCodeExactKeys(
  value: Record<string, unknown>,
  keys: readonly string[],
): void {
  if (
    JSON.stringify(Object.keys(value).sort(codePointCompare)) !==
    JSON.stringify([...keys].sort(codePointCompare))
  ) {
    throw new Error("platform_worker_code_native_field_unsupported");
  }
}

function platformWorkerCodeEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length &&
      left.every((value, index) => platformWorkerCodeEqual(value, right[index]));
  }
  if (!record(left) || !record(right)) return false;
  const keys = Object.keys(left).sort(codePointCompare);
  return platformWorkerCodeEqual(keys, Object.keys(right).sort(codePointCompare)) &&
    keys.every((key) => platformWorkerCodeEqual(left[key], right[key]));
}

export type PlatformWorkerCodeTopology = Readonly<{
  routes: readonly unknown[];
  settings: unknown;
  subdomain: unknown;
  crons: readonly string[];
  domains: readonly unknown[];
  /** Durable Object classes the live script lists a Container attached to. */
  containers: readonly string[];
}>;

export async function readPlatformWorkerCodeTopology(
  configSource: string,
  workerName: string,
  read: PlatformWorkerCodeNativeRead,
): Promise<PlatformWorkerCodeTopology> {
  const config = Bun.TOML.parse(configSource) as Record<string, unknown>;
  const encoded = encodeURIComponent(workerName);
  const [scripts, settings, subdomain, schedules, domains] = await Promise.all([
    read("/workers/scripts"),
    read(`/workers/scripts/${encoded}/script-settings`),
    read(`/workers/scripts/${encoded}/subdomain`),
    read(`/workers/scripts/${encoded}/schedules`),
    read(`/workers/domains?service=${encoded}&environment=production`),
  ]);
  if (!Array.isArray(scripts.result)) {
    throw new Error("platform_worker_code_topology_shape_unsupported");
  }
  const matches = scripts.result.filter(
    (value) => record(value) && value.id === workerName,
  );
  const script = matches[0];
  if (matches.length !== 1 || !record(script) || !Array.isArray(script.routes)) {
    throw new Error("platform_worker_code_topology_shape_unsupported");
  }
  // Cloudflare lists `containers` only for a Container-bearing Worker. It is a
  // passive readback of the class attachment, checked against config below;
  // every other unknown key still refuses.
  platformWorkerCodeExactKeys(script, [
    ...(Object.hasOwn(script, "containers") ? ["containers"] : []),
    "compatibility_date",
    "compatibility_flags",
    "created_on",
    "deployment_id",
    "etag",
    "handlers",
    "has_assets",
    "has_modules",
    "id",
    "last_deployed_from",
    "logpush",
    "migration_tag",
    "modified_on",
    "named_handlers",
    "observability",
    "routes",
    "tag",
    "tags",
    "tail_consumers",
    "usage_model",
  ]);
  const routes = script.routes.map((route) => {
    if (!record(route)) throw new Error("platform_worker_code_topology_shape_unsupported");
    platformWorkerCodeExactKeys(route, [
      "id",
      "pattern",
      "request_limit_fail_open",
      "script",
    ]);
    if (
      typeof route.id !== "string" ||
      !/^[0-9a-f]{32}$/u.test(route.id) ||
      !boundedString(route.pattern, 2_048) ||
      /\p{Cc}/u.test(route.pattern) ||
      typeof route.request_limit_fail_open !== "boolean"
    ) {
      throw new Error("platform_worker_code_topology_shape_unsupported");
    }
    if (route.script !== workerName) {
      throw new Error("platform_worker_code_topology_mismatch");
    }
    return {
      id: route.id,
      pattern: route.pattern,
      request_limit_fail_open: route.request_limit_fail_open,
      script: route.script,
    };
  }).sort((left, right) =>
    codePointCompare(String(left.pattern), String(right.pattern)) ||
    codePointCompare(String(left.id), String(right.id))
  );
  const containers = platformWorkerCodeScriptContainers(script.containers);
  const expectedContainers = config.containers === undefined
    ? []
    : platformWorkerCodeRecords(config.containers).map((value) => {
      if (!boundedString(value.class_name, 256)) {
        throw new Error("platform_worker_code_config_shape_unsupported");
      }
      return value.class_name;
    }).sort(codePointCompare);
  if (!platformWorkerCodeEqual(containers, expectedContainers)) {
    throw new Error("platform_worker_code_topology_mismatch");
  }
  if (!record(settings.result) || !record(subdomain.result)) {
    throw new Error("platform_worker_code_topology_shape_unsupported");
  }
  platformWorkerCodeExactKeys(settings.result, [
    "logpush",
    "observability",
    "tags",
    "tail_consumers",
  ]);
  platformWorkerCodeExactKeys(subdomain.result, ["enabled", "previews_enabled"]);
  if (!record(config.observability) || !record(config.triggers)) {
    throw new Error("platform_worker_code_config_shape_unsupported");
  }
  const expectedSettings = {
    logpush: false,
    tags: null,
    tail_consumers: null,
    observability: {
      enabled: config.observability.enabled,
      head_sampling_rate: config.observability.head_sampling_rate,
      redact_query_string: false,
      logs: config.observability.logs,
      traces: config.observability.traces,
    },
  };
  if (
    !platformWorkerCodeEqual(settings.result, expectedSettings) ||
    script.compatibility_date !== config.compatibility_date ||
    !platformWorkerCodeEqual(
      script.compatibility_flags,
      config.compatibility_flags,
    ) ||
    script.migration_tag !== platformWorkerCodeRecords(config.migrations).at(-1)?.tag ||
    script.usage_model !== "standard" ||
    !platformWorkerCodeEqual(
      script.observability,
      expectedSettings.observability,
    ) ||
    script.logpush !== false ||
    !platformWorkerCodeEqual(script.tags, []) ||
    script.tail_consumers !== null ||
    subdomain.result.enabled !== config.workers_dev ||
    subdomain.result.previews_enabled !== config.preview_urls
  ) {
    throw new Error("platform_worker_code_topology_mismatch");
  }
  if (!record(schedules.result) || !Array.isArray(schedules.result.schedules)) {
    throw new Error("platform_worker_code_topology_shape_unsupported");
  }
  platformWorkerCodeExactKeys(schedules.result, ["schedules"]);
  const crons = schedules.result.schedules.map((value) => {
    if (!record(value)) throw new Error("platform_worker_code_topology_shape_unsupported");
    platformWorkerCodeExactKeys(value, ["created_on", "cron", "modified_on"]);
    return value.cron;
  }).sort(codePointCompare);
  const expectedCrons = Array.isArray(config.triggers.crons)
    ? [...config.triggers.crons].sort(codePointCompare)
    : [];
  if (!Array.isArray(domains.result) || !record(domains.resultInfo)) {
    throw new Error("platform_worker_code_topology_shape_unsupported");
  }
  platformWorkerCodeExactKeys(domains.resultInfo, [
    "count",
    "page",
    "per_page",
    "total_count",
  ]);
  const normalizedDomains = domains.result.map((value) => {
    if (!record(value)) throw new Error("platform_worker_code_topology_shape_unsupported");
    platformWorkerCodeExactKeys(value, [
      "cert_id",
      "enabled",
      "environment",
      "hostname",
      "id",
      "previews_enabled",
      "service",
      "zone_id",
      "zone_name",
    ]);
    return {
      hostname: value.hostname,
      service: value.service,
      environment: value.environment,
      previews_enabled: value.previews_enabled,
      enabled: value.enabled,
    };
  }).sort((left, right) => codePointCompare(String(left.hostname), String(right.hostname)));
  const expectedDomains = platformWorkerCodeRecords(config.routes).map((value) => ({
    hostname: value.pattern,
    service: workerName,
    environment: "production",
    previews_enabled: false,
    enabled: true,
  })).sort((left, right) => codePointCompare(String(left.hostname), String(right.hostname)));
  if (
    !platformWorkerCodeEqual(crons, expectedCrons) ||
    domains.resultInfo.count !== normalizedDomains.length ||
    domains.resultInfo.total_count !== normalizedDomains.length ||
    !platformWorkerCodeEqual(normalizedDomains, expectedDomains)
  ) {
    throw new Error("platform_worker_code_topology_mismatch");
  }
  return {
    routes,
    settings: settings.result,
    subdomain: subdomain.result,
    crons,
    domains: normalizedDomains,
    containers,
  };
}

/**
 * The script list's Container attachment: one `{ class_name }` per Durable
 * Object class with a Container. Absent or `null` means no attachment, which is
 * still compared with the configured `[[containers]]`. The routine lane
 * neither writes nor adopts it; the config must already declare the same set,
 * and the Container application itself is read separately.
 */
function platformWorkerCodeScriptContainers(value: unknown): readonly string[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    throw new Error("platform_worker_code_topology_shape_unsupported");
  }
  return value.map((entry) => {
    if (!record(entry)) {
      throw new Error("platform_worker_code_topology_shape_unsupported");
    }
    platformWorkerCodeExactKeys(entry, ["class_name"]);
    if (!boundedString(entry.class_name, 256)) {
      throw new Error("platform_worker_code_topology_shape_unsupported");
    }
    return entry.class_name;
  }).sort(codePointCompare);
}

async function readSecretNames(
  config: string,
  command: PlatformReleaseCommand = requiredCommand,
): Promise<readonly string[]> {
  const result = await command([
    WRANGLER,
    "secret",
    "list",
    "--format",
    "json",
    "--config",
    config,
  ]);
  return secretNames(result.stdout);
}

/**
 * Read the live secret-name set again and refuse if it moved since plan.
 *
 * Keep this shape. It is the ecosystem's counter-example to the class of defect
 * where a deploy asserts a fact it captured at plan time and never re-reads:
 * the plan snapshots the provider's own metadata-only `wrangler secret list`,
 * this re-reads it immediately BEFORE the irreversible upload, and a difference
 * is a refusal rather than a warning. Nothing here is a stored claim about the
 * world; both sides are live reads of the same authority.
 */
async function assertSecretNamesUnchanged(
  config: string,
  expectedDigest: string,
): Promise<void> {
  const names = await readSecretNames(config);
  if (
    digest(new TextEncoder().encode(JSON.stringify(names))) !== expectedDigest
  ) {
    throw new Error("platform_worker_release_secret_list_drift");
  }
}

async function verifyPublishedVersion(
  config: string,
  versionId: string,
  releaseTag: string,
  releaseMessage: string,
  command: PlatformReleaseCommand = requiredCommand,
): Promise<void> {
  const version = await command([
    WRANGLER,
    "versions",
    "view",
    versionId,
    "--config",
    config,
    "--json",
  ]);
  const source = new TextDecoder("utf-8", { fatal: true }).decode(
    readStablePhysicalBytes(
      config,
      "platform_worker_release_upload_custody_drift",
    ),
  );
  const configuredEnvironment =
    /^TAKOSUMI_ENVIRONMENT\s*=\s*"(staging|production)"\s*$/mu.exec(
      source,
    )?.[1];
  if (
    configuredEnvironment !== "staging" &&
    configuredEnvironment !== "production"
  ) {
    throw new Error("platform_worker_release_config_source_invalid");
  }
  assertPublishedVersion(
    version.stdout,
    platformTargetForEnvironment(configuredEnvironment).hostedService,
    versionId,
    releaseTag,
    releaseMessage,
  );
}

async function readServingVersion(
  config: string,
  command: PlatformReleaseCommand = requiredCommand,
): Promise<string> {
  const result = await command([
    WRANGLER,
    "deployments",
    "status",
    "--config",
    config,
    "--json",
  ]);
  return parseServingVersion(result.stdout);
}

function configuredRunnerImage(configPath: string): string {
  const source = new TextDecoder("utf-8", { fatal: true }).decode(
    readStablePhysicalBytes(
      configPath,
      "platform_worker_release_config_source_invalid",
    ),
  );
  try {
    return platformRunnerImageRange(source).image;
  } catch {
    throw new Error("platform_worker_release_config_source_invalid");
  }
}

export async function readPlatformContainer(
  configPath: string,
  environment: PlatformEnvironment,
  command: PlatformReleaseCommand = requiredCommand,
  _nativeRead?: (path: string) => Promise<unknown>,
): Promise<PlatformContainerState> {
  const expectedName = `${platformTargetForEnvironment(environment).workerName}-opentofurunnerobject`;
  const summary = await readPlatformContainerSummary(
    configPath,
    expectedName,
    command,
  );
  const detail = await readPlatformContainerInfo(
    configPath,
    summary.id as string,
    command,
  );
  try {
    return parsePlatformContainerDetail(summary, detail);
  } catch (error) {
    if (
      !(error instanceof Error) ||
      error.message !== "platform_worker_release_container_list_detail_mismatch"
    ) {
      throw error;
    }
  }
  return readPlatformContainerRollout(
    configPath,
    environment,
    summary,
    detail,
    command,
    _nativeRead,
  );
}

/** Prove a qualified list/detail mismatch with the provider's completed rollout. */
export async function readPlatformContainerRollout(
  configPath: string,
  environment: PlatformEnvironment,
  summary: Readonly<Record<string, unknown>>,
  detail: unknown,
  command: PlatformReleaseCommand = requiredCommand,
  nativeReadOverride?: (path: string) => Promise<unknown>,
): Promise<PlatformContainerState> {
  const expectedName = `${platformTargetForEnvironment(environment).workerName}-opentofurunnerobject`;
  if (
    summary.name !== expectedName ||
    !boundedString(summary.id, 256) ||
    !RUNNER_IMAGE.test(String(summary.image)) ||
    !platformContainerVersion(summary.version)
  ) {
    throw new Error("platform_worker_release_container_list_invalid");
  }
  const accountId = platformContainerAccountIdFromConfig(configPath);
  const target = platformContainerFallbackDetail(summary, detail, true);
  const nativeRead =
    nativeReadOverride ??
    (await platformContainerNativeReader(configPath, accountId, command));
  const applicationPath = `/containers/applications?name=${encodeURIComponent(expectedName)}`;
  const firstApplication = platformContainerNativeApplication(
    await nativeRead(applicationPath),
    expectedName,
    accountId,
  );
  if (
    firstApplication.id !== summary.id ||
    firstApplication.image !== summary.image ||
    firstApplication.version !== summary.version ||
    firstApplication.rolloutId === null ||
    (firstApplication.state !== null &&
      firstApplication.state !== summary.state)
  ) {
    throw new Error("platform_worker_release_container_list_detail_mismatch");
  }

  const rolloutPath = `/containers/applications/${encodeURIComponent(firstApplication.id)}/rollouts/${encodeURIComponent(firstApplication.rolloutId)}`;
  const firstRollout = platformContainerNativeRollout(
    await nativeRead(rolloutPath),
    firstApplication.id,
    firstApplication.rolloutId,
  );
  assertPlatformContainerRolloutBridge(
    summary,
    target,
    firstApplication,
    firstRollout,
  );

  // The provider projections are not transactional. Repeat every authority
  // used by the bridge, and accept only the same completed bridge or a fully
  // converged target projection. In particular, never combine fields from
  // different second-read generations.
  const secondSummary = await readPlatformContainerSummary(
    configPath,
    expectedName,
    command,
  );
  const secondApplicationValue = await nativeRead(applicationPath);
  const secondRolloutValue = await nativeRead(rolloutPath);
  const secondDetail = await readPlatformContainerInfo(
    configPath,
    secondSummary.id as string,
    command,
  );
  const secondApplication = platformContainerNativeApplication(
    secondApplicationValue,
    expectedName,
    accountId,
  );
  const secondRollout = platformContainerNativeRollout(
    secondRolloutValue,
    firstApplication.id,
    firstApplication.rolloutId,
  );
  const secondTarget = platformContainerFallbackDetail(
    secondSummary,
    secondDetail,
    false,
  );
  assertPlatformContainerRepeatedBridge(
    summary,
    target,
    firstApplication,
    firstRollout,
    secondSummary,
    secondTarget,
    secondApplication,
    secondRollout,
  );
  return {
    id: secondTarget.id,
    name: secondTarget.name,
    state: secondTarget.state,
    image: secondTarget.image,
    version: secondTarget.version,
    hasActiveRollout: false,
    health: {
      failed: secondTarget.health.failed,
      starting: secondTarget.health.starting,
      scheduling: secondTarget.health.scheduling,
      errorCount: secondTarget.health.errorCount,
    },
  };
}

async function readPlatformContainerSummary(
  configPath: string,
  expectedName: string,
  command: PlatformReleaseCommand,
): Promise<Readonly<Record<string, unknown>>> {
  const list = await command([
    WRANGLER,
    "containers",
    "list",
    "--json",
    "--config",
    configPath,
  ]);
  let summaries: unknown;
  try {
    summaries = JSON.parse(list.stdout) as unknown;
  } catch {
    throw new Error("platform_worker_release_container_list_invalid");
  }
  if (!Array.isArray(summaries)) {
    throw new Error("platform_worker_release_container_list_invalid");
  }
  const matching = summaries.filter(
    (entry) => record(entry) && entry.name === expectedName,
  );
  if (
    matching.length !== 1 ||
    !record(matching[0]) ||
    !boundedString(matching[0].id, 256) ||
    !boundedString(matching[0].state, 64) ||
    !RUNNER_IMAGE.test(String(matching[0].image)) ||
    !platformContainerVersion(matching[0].version)
  ) {
    throw new Error("platform_worker_release_container_list_invalid");
  }
  return matching[0];
}

async function readPlatformContainerInfo(
  configPath: string,
  applicationId: string,
  command: PlatformReleaseCommand,
): Promise<unknown> {
  const info = await command([
    WRANGLER,
    "containers",
    "info",
    applicationId,
    "--config",
    configPath,
  ]);
  try {
    return JSON.parse(info.stdout) as unknown;
  } catch {
    throw new Error("platform_worker_release_container_detail_invalid");
  }
}

type PlatformContainerVerifiedHealth = PlatformContainerState["health"] &
  Readonly<{ healthy: number | null }>;

type PlatformContainerFallbackProjection = Readonly<{
  id: string;
  name: string;
  state: string;
  image: string;
  version: string | number;
  health: PlatformContainerVerifiedHealth;
}>;

type PlatformContainerNativeApplication = Readonly<{
  id: string;
  name: string;
  state: string | null;
  image: string;
  version: string | number;
  rolloutId: string | null;
  health: PlatformContainerVerifiedHealth;
}>;

type PlatformContainerRolloutProof = Readonly<{
  id: string;
  currentImage: string;
  currentVersion: string | number;
  targetImage: string;
  targetVersion: string | number;
  totalInstances: number;
  completedStepId: number;
  completedAt: string;
  health: PlatformContainerVerifiedHealth;
}>;

function platformContainerAccountIdFromConfig(configPath: string): string {
  let source: string;
  let image: string;
  try {
    source = new TextDecoder("utf-8", { fatal: true }).decode(
      readStablePhysicalBytes(
        configPath,
        "platform_worker_release_config_source_invalid",
      ),
    );
    image = platformRunnerImageRange(source).image;
  } catch {
    throw new Error("platform_worker_release_config_source_invalid");
  }
  const registryPrefix = "registry.cloudflare.com/";
  const accountId = image.slice(registryPrefix.length).split("/", 1)[0];
  if (!/^[0-9a-f]{32}$/u.test(accountId)) {
    throw new Error("platform_worker_release_container_account_invalid");
  }
  for (const line of source.split(/\r?\n/u)) {
    if (!/^\s*(?:account_id|"account_id"|'account_id')\s*=/u.test(line)) {
      continue;
    }
    const assignment =
      /^\s*(?:account_id|"account_id"|'account_id')\s*=\s*(?:"([0-9a-f]{32})"|'([0-9a-f]{32})')\s*(?:#.*)?$/u.exec(
        line,
      );
    const explicit = assignment?.[1] ?? assignment?.[2];
    if (explicit !== accountId) {
      throw new Error("platform_worker_release_container_account_invalid");
    }
  }
  return accountId;
}

async function platformContainerNativeReader(
  configPath: string,
  accountId: string,
  command: PlatformReleaseCommand,
): Promise<(path: string) => Promise<unknown>> {
  const read = await platformNativeReader(
    configPath,
    accountId,
    command,
    validPlatformContainerNativePath,
    "platform_worker_release_container",
  );
  return async (path) => (await read(path)).result;
}

async function platformWorkerCodeNativeReader(
  configPath: string,
  accountId: string,
  workerName: string,
  command: PlatformReleaseCommand,
  activation?: PinnedPlatformActivation["kind"],
): Promise<PlatformWorkerCodeNativeRead> {
  const encoded = encodeURIComponent(workerName);
  const paths = new Set([
    "/workers/scripts",
    `/workers/scripts/${encoded}/script-settings`,
    `/workers/scripts/${encoded}/subdomain`,
    `/workers/scripts/${encoded}/schedules`,
    `/workers/domains?service=${encoded}&environment=production`,
  ]);
  if (activation) {
    paths.add(activation === "api-key" ? apiKeyIssuerDeployments : hostedAuthMaintenanceDeployments);
    paths.add(pinnedPlatformActivationVersions);
  }
  return platformNativeReader(
    configPath,
    accountId,
    command,
    (path) => paths.has(path),
    "platform_worker_code",
  );
}

async function platformNativeReader(
  configPath: string,
  accountId: string,
  command: PlatformReleaseCommand,
  validPath: (path: string) => boolean,
  errorPrefix: string,
): Promise<PlatformWorkerCodeNativeRead> {
  const environmentAccountId = process.env.CLOUDFLARE_ACCOUNT_ID;
  if (
    environmentAccountId !== undefined &&
    (!/^[0-9a-f]{32}$/u.test(environmentAccountId) ||
      environmentAccountId !== accountId)
  ) {
    throw new Error(`${errorPrefix}_account_invalid`);
  }
  const authEnvironment = {
    ...childEnvironment(),
    NO_COLOR: "1",
    WRANGLER_SEND_METRICS: "false",
    WRANGLER_WRITE_LOGS: "false",
  };
  let token: string;
  try {
    const result = await command(
      [WRANGLER, "auth", "token", "--json", "--config", configPath],
      undefined,
      ROOT,
      authEnvironment,
    );
    const authValue =
      result.stdout.length <= 16 * 1024
        ? (JSON.parse(result.stdout) as unknown)
        : undefined;
    if (
      result.exitCode !== 0 ||
      !record(authValue)
    ) {
      throw new Error("invalid auth response");
    }
    if (
      (authValue.type !== "api_token" && authValue.type !== "oauth") ||
      typeof authValue.token !== "string" ||
      authValue.token.length === 0 ||
      authValue.token.length > 4096 ||
      !/^[\x21-\x7e]+$/u.test(authValue.token)
    ) {
      throw new Error("invalid auth response");
    }
    token = authValue.token;
  } catch {
    // PlatformCommandError deliberately retains bounded stdout/stderr for
    // ordinary diagnostics. Never let the auth-token command's result or
    // failure object escape this in-memory-only boundary.
    throw new Error(`${errorPrefix}_auth_invalid`);
  }

  return async (path) => {
    if (!validPath(path)) {
      throw new Error(`${errorPrefix}_native_path_invalid`);
    }
    const controller = new AbortController();
    const timer = setTimeout(
      () => controller.abort(),
      NATIVE_CONTAINER_TIMEOUT_MS,
    );
    try {
      const response = await fetch(
        `${CLOUDFLARE_API_ORIGIN}/client/v4/accounts/${accountId}${path}`,
        {
          method: "GET",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${token}`,
          },
          redirect: "error",
          signal: controller.signal,
        },
      );
      if (!response.ok) {
        throw new Error("native response rejected");
      }
      return platformNativeEnvelope(
        await readPlatformContainerNativeJson(response),
      );
    } catch {
      controller.abort();
      // Fetch errors, response bodies, and auth data are intentionally not a
      // cause: a caller-visible provider error must never retain the token.
      throw new Error(`${errorPrefix}_native_read_failed`);
    } finally {
      clearTimeout(timer);
    }
  };
}

function validPlatformContainerNativePath(path: string): boolean {
  if (path.length === 0 || path.length > 2_048) return false;
  const applicationList =
    /^\/containers\/applications\?name=([^/?#&]+)$/u.exec(path);
  if (applicationList) {
    return canonicalEncodedPlatformContainerSegment(applicationList[1]!);
  }
  const rollout =
    /^\/containers\/applications\/([^/?#]+)\/rollouts\/([^/?#]+)$/u.exec(
      path,
    );
  return (
    rollout !== null &&
    canonicalEncodedPlatformContainerSegment(rollout[1]!) &&
    canonicalEncodedPlatformContainerSegment(rollout[2]!)
  );
}

function canonicalEncodedPlatformContainerSegment(value: string): boolean {
  try {
    return (
      value.length > 0 &&
      value.length <= 768 &&
      encodeURIComponent(decodeURIComponent(value)) === value
    );
  } catch {
    return false;
  }
}

async function readPlatformContainerNativeJson(
  response: Response,
): Promise<unknown> {
  const contentLength = response.headers.get("content-length");
  if (contentLength !== null) {
    if (!/^[0-9]+$/u.test(contentLength)) {
      throw new Error("native response length invalid");
    }
    const length = Number(contentLength);
    if (
      !Number.isSafeInteger(length) ||
      length < 0 ||
      length > NATIVE_CONTAINER_MAX_OUTPUT
    ) {
      throw new Error("native response length invalid");
    }
  }
  if (response.body === null) {
    throw new Error("native response body missing");
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  while (true) {
    const next = await reader.read();
    if (next.done) break;
    total += next.value.byteLength;
    if (total > NATIVE_CONTAINER_MAX_OUTPUT) {
      await reader.cancel().catch(() => undefined);
      throw new Error("native response too large");
    }
    chunks.push(next.value);
  }
  if (total === 0) throw new Error("native response body missing");
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return JSON.parse(
    new TextDecoder("utf-8", { fatal: true }).decode(bytes),
  ) as unknown;
}

export function platformNativeEnvelope(
  value: unknown,
): Readonly<{ result: unknown; resultInfo: unknown }> {
  if (
    !record(value) ||
    value.success !== true ||
    !Object.hasOwn(value, "result") ||
    !Object.hasOwn(value, "errors") ||
    (value.errors !== null &&
      (!Array.isArray(value.errors) || value.errors.length !== 0)) ||
    !Object.hasOwn(value, "messages") ||
    (value.messages !== null && !Array.isArray(value.messages))
  ) {
    throw new Error("native response envelope invalid");
  }
  return {
    result: value.result,
    resultInfo: Object.hasOwn(value, "result_info") ? value.result_info : null,
  };
}

function platformContainerFallbackDetail(
  summary: Readonly<Record<string, unknown>>,
  detail: unknown,
  requireMismatch: boolean,
): PlatformContainerFallbackProjection {
  if (!record(detail) || !record(detail.configuration)) {
    throw new Error("platform_worker_release_container_detail_invalid");
  }
  const image = detail.configuration.image;
  const hasState = Object.hasOwn(detail, "state");
  const hasActiveRollout =
    Object.hasOwn(detail, "active_rollout_id") &&
    detail.active_rollout_id !== undefined &&
    detail.active_rollout_id !== null;
  if (
    detail.id !== summary.id ||
    detail.name !== summary.name ||
    !platformContainerVersion(detail.version) ||
    !RUNNER_IMAGE.test(String(image)) ||
    (hasState &&
      (!boundedString(detail.state, 64) || detail.state !== summary.state)) ||
    hasActiveRollout ||
    (requireMismatch &&
      detail.version === summary.version &&
      image === summary.image) ||
    (summary.state !== "active" && summary.state !== "ready")
  ) {
    throw new Error("platform_worker_release_container_list_detail_mismatch");
  }
  return {
    id: detail.id as string,
    name: detail.name as string,
    state: summary.state as string,
    image: image as string,
    version: detail.version,
    health: platformContainerVerifiedHealth(detail),
  };
}

function platformContainerNativeApplication(
  value: unknown,
  expectedName: string,
  accountId: string,
): PlatformContainerNativeApplication {
  if (!Array.isArray(value)) {
    throw new Error("platform_worker_release_container_native_application_invalid");
  }
  const matching = value.filter(
    (entry) => record(entry) && entry.name === expectedName,
  );
  const application = matching[0];
  if (
    matching.length !== 1 ||
    !record(application) ||
    !record(application.configuration) ||
    !boundedString(application.id, 256) ||
    application.account_id !== accountId ||
    !platformContainerVersion(application.version) ||
    !RUNNER_IMAGE.test(String(application.configuration.image))
  ) {
    throw new Error("platform_worker_release_container_native_application_invalid");
  }
  let state: string | null = null;
  if (Object.hasOwn(application, "state")) {
    if (application.state !== null && !boundedString(application.state, 64)) {
      throw new Error(
        "platform_worker_release_container_native_application_invalid",
      );
    }
    state = application.state as string | null;
  }
  let rolloutId: string | null = null;
  if (
    Object.hasOwn(application, "active_rollout_id") &&
    application.active_rollout_id !== undefined &&
    application.active_rollout_id !== null
  ) {
    if (!boundedString(application.active_rollout_id, 256)) {
      throw new Error(
        "platform_worker_release_container_native_application_invalid",
      );
    }
    rolloutId = application.active_rollout_id;
  }
  return {
    id: application.id,
    name: application.name as string,
    state,
    image: application.configuration.image as string,
    version: application.version,
    rolloutId,
    health: platformContainerVerifiedHealth(application),
  };
}

function platformContainerNativeRollout(
  value: unknown,
  applicationId: string,
  rolloutId: string,
): PlatformContainerRolloutProof {
  const currentConfiguration = record(value)
    ? value.current_configuration
    : undefined;
  const targetConfiguration = record(value)
    ? value.target_configuration
    : undefined;
  const progress = record(value) ? value.progress : undefined;
  const distribution = record(progress)
    ? progress.version_distribution
    : undefined;
  const steps = record(value) ? value.steps : undefined;
  const step = Array.isArray(steps) ? steps[0] : undefined;
  const stepSize = record(step) ? step.step_size : undefined;
  if (
    !record(value) ||
    value.id !== rolloutId ||
    (Object.hasOwn(value, "application_id") &&
      value.application_id !== applicationId) ||
    value.status !== "completed" ||
    !record(currentConfiguration) ||
    !record(targetConfiguration) ||
    !RUNNER_IMAGE.test(String(currentConfiguration.image)) ||
    !RUNNER_IMAGE.test(String(targetConfiguration.image)) ||
    !platformContainerVersion(value.current_version) ||
    !platformContainerVersion(value.target_version) ||
    !record(progress) ||
    progress.total_steps !== 1 ||
    progress.current_step !== 1 ||
    !positiveSafeInteger(progress.updated_instances) ||
    !positiveSafeInteger(progress.total_instances) ||
    progress.updated_instances !== progress.total_instances ||
    !record(distribution) ||
    distribution.target_version_instances !== progress.total_instances ||
    distribution.current_version_instances !== 0 ||
    distribution.target_version_percentage !== 100 ||
    !Array.isArray(steps) ||
    steps.length !== 1 ||
    !record(step) ||
    !positiveSafeInteger(step.id) ||
    step.status !== "completed" ||
    !record(stepSize) ||
    stepSize.percentage !== 100 ||
    !validPlatformContainerTimestamp(step.completed_at)
  ) {
    throw new Error("platform_worker_release_container_rollout_invalid");
  }
  const health = platformContainerVerifiedHealth(value);
  return {
    id: rolloutId,
    currentImage: currentConfiguration.image as string,
    currentVersion: value.current_version,
    targetImage: targetConfiguration.image as string,
    targetVersion: value.target_version,
    totalInstances: progress.total_instances,
    completedStepId: step.id,
    completedAt: step.completed_at,
    health,
  };
}

function platformContainerVerifiedHealth(
  value: Record<string, unknown>,
): PlatformContainerVerifiedHealth {
  const health = platformContainerHealth(value);
  const topLevelErrors = value.errors;
  const rawHealth = value.health;
  const instances = record(rawHealth) ? rawHealth.instances : undefined;
  const rawHealthy = record(instances) ? instances.healthy : undefined;
  const healthy = rawHealthy === undefined ? null : rawHealthy;
  if (
    (healthy !== null && !nonNegativeInteger(healthy)) ||
    (topLevelErrors !== undefined &&
      topLevelErrors !== null &&
      (!Array.isArray(topLevelErrors) || topLevelErrors.length !== 0)) ||
    health.failed !== 0 ||
    health.starting !== 0 ||
    health.scheduling !== 0 ||
    health.errorCount !== 0
  ) {
    throw new Error("platform_worker_release_container_health_invalid");
  }
  return { ...health, healthy };
}

function assertPlatformContainerRolloutBridge(
  summary: Readonly<Record<string, unknown>>,
  target: PlatformContainerFallbackProjection,
  application: PlatformContainerNativeApplication,
  rollout: PlatformContainerRolloutProof,
): void {
  if (
    rollout.id !== application.rolloutId ||
    rollout.currentImage !== summary.image ||
    rollout.currentVersion !== summary.version ||
    rollout.targetImage !== target.image ||
    rollout.targetVersion !== target.version ||
    !samePlatformContainerVerifiedHealth(application.health, target.health) ||
    !samePlatformContainerVerifiedHealth(rollout.health, target.health)
  ) {
    throw new Error("platform_worker_release_container_rollout_mismatch");
  }
}

function assertPlatformContainerRepeatedBridge(
  firstSummary: Readonly<Record<string, unknown>>,
  firstTarget: PlatformContainerFallbackProjection,
  firstApplication: PlatformContainerNativeApplication,
  firstRollout: PlatformContainerRolloutProof,
  secondSummary: Readonly<Record<string, unknown>>,
  secondTarget: PlatformContainerFallbackProjection,
  secondApplication: PlatformContainerNativeApplication,
  secondRollout: PlatformContainerRolloutProof,
): void {
  const commonUnchanged =
    samePlatformContainerFallbackProjection(firstTarget, secondTarget) &&
    samePlatformContainerRolloutProof(firstRollout, secondRollout) &&
    secondApplication.id === firstApplication.id &&
    secondApplication.name === firstApplication.name &&
    (secondApplication.state === null ||
      secondApplication.state === secondSummary.state) &&
    samePlatformContainerVerifiedHealth(
      secondApplication.health,
      secondTarget.health,
    ) &&
    samePlatformContainerVerifiedHealth(
      secondRollout.health,
      secondTarget.health,
    );
  const unchangedBridge =
    samePlatformContainerSummary(firstSummary, secondSummary) &&
    samePlatformContainerNativeApplication(
      firstApplication,
      secondApplication,
    );
  const convergedTarget =
    secondSummary.id === firstTarget.id &&
    secondSummary.name === firstTarget.name &&
    secondSummary.state === firstTarget.state &&
    secondSummary.image === firstTarget.image &&
    secondSummary.version === firstTarget.version &&
    secondApplication.image === firstTarget.image &&
    secondApplication.version === firstTarget.version &&
    secondApplication.rolloutId === null;
  if (!commonUnchanged || (!unchangedBridge && !convergedTarget)) {
    throw new Error("platform_worker_release_container_repeated_read_mismatch");
  }
}

function samePlatformContainerSummary(
  left: Readonly<Record<string, unknown>>,
  right: Readonly<Record<string, unknown>>,
): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.state === right.state &&
    left.image === right.image &&
    left.version === right.version
  );
}

function samePlatformContainerFallbackProjection(
  left: PlatformContainerFallbackProjection,
  right: PlatformContainerFallbackProjection,
): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.state === right.state &&
    left.image === right.image &&
    left.version === right.version &&
    samePlatformContainerVerifiedHealth(left.health, right.health)
  );
}

function samePlatformContainerNativeApplication(
  left: PlatformContainerNativeApplication,
  right: PlatformContainerNativeApplication,
): boolean {
  return (
    left.id === right.id &&
    left.name === right.name &&
    left.state === right.state &&
    left.image === right.image &&
    left.version === right.version &&
    left.rolloutId === right.rolloutId &&
    samePlatformContainerVerifiedHealth(left.health, right.health)
  );
}

function samePlatformContainerRolloutProof(
  left: PlatformContainerRolloutProof,
  right: PlatformContainerRolloutProof,
): boolean {
  return (
    left.id === right.id &&
    left.currentImage === right.currentImage &&
    left.currentVersion === right.currentVersion &&
    left.targetImage === right.targetImage &&
    left.targetVersion === right.targetVersion &&
    left.totalInstances === right.totalInstances &&
    left.completedStepId === right.completedStepId &&
    left.completedAt === right.completedAt &&
    samePlatformContainerVerifiedHealth(left.health, right.health)
  );
}

function samePlatformContainerVerifiedHealth(
  left: PlatformContainerVerifiedHealth,
  right: PlatformContainerVerifiedHealth,
): boolean {
  return (
    left.failed === right.failed &&
    left.starting === right.starting &&
    left.scheduling === right.scheduling &&
    left.errorCount === right.errorCount
  );
}

function positiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function validPlatformContainerTimestamp(value: unknown): value is string {
  return (
    boundedString(value, 128) && Number.isFinite(Date.parse(value as string))
  );
}

export function parsePlatformContainerDetail(
  summary: Readonly<Record<string, unknown>>,
  detail: unknown,
): PlatformContainerState {
  if (!record(detail) || !record(detail.configuration)) {
    throw new Error("platform_worker_release_container_detail_invalid");
  }
  const image = detail.configuration.image;
  const hasState = Object.hasOwn(detail, "state");
  if (
    detail.id !== summary.id ||
    detail.name !== summary.name ||
    detail.version !== summary.version ||
    image !== summary.image ||
    (hasState &&
      (!boundedString(detail.state, 64) || detail.state !== summary.state)) ||
    !RUNNER_IMAGE.test(String(image))
  ) {
    throw new Error("platform_worker_release_container_list_detail_mismatch");
  }
  const health = platformContainerHealth(detail);
  return {
    id: detail.id as string,
    name: detail.name as string,
    state: summary.state as string,
    image: image as string,
    version: detail.version as string | number,
    hasActiveRollout:
      detail.active_rollout_id !== undefined &&
      detail.active_rollout_id !== null,
    health,
  };
}

function platformContainerHealth(
  detail: Record<string, unknown>,
): PlatformContainerState["health"] {
  const health = detail.health;
  const instances = record(health) ? health.instances : undefined;
  const errors = record(health) ? health.errors : undefined;
  const failed = record(instances) ? instances.failed : undefined;
  const starting = record(instances) ? instances.starting : undefined;
  const scheduling = record(instances) ? instances.scheduling : undefined;
  if (
    !nonNegativeInteger(failed) ||
    !nonNegativeInteger(starting) ||
    !nonNegativeInteger(scheduling) ||
    !Array.isArray(errors)
  ) {
    throw new Error("platform_worker_release_container_health_invalid");
  }
  return { failed, starting, scheduling, errorCount: errors.length };
}

function validPlatformContainerState(value: unknown): value is PlatformContainerState {
  return (
    record(value) &&
    boundedString(value.id, 256) &&
    boundedString(value.name, 256) &&
    boundedString(value.state, 64) &&
    RUNNER_IMAGE.test(String(value.image)) &&
    platformContainerVersion(value.version) &&
    typeof value.hasActiveRollout === "boolean" &&
    record(value.health) &&
    nonNegativeInteger(value.health.failed) &&
    nonNegativeInteger(value.health.starting) &&
    nonNegativeInteger(value.health.scheduling) &&
    nonNegativeInteger(value.health.errorCount)
  );
}

function platformContainerVersion(value: unknown): value is string | number {
  return (
    (typeof value === "number" && Number.isFinite(value)) ||
    boundedString(value, 128)
  );
}

function nonNegativeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}

function boundedString(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}

function assertPlatformContainerComplete(
  state: PlatformContainerState,
  expectedImage = state.image,
): void {
  if (
    state.image !== expectedImage ||
    (state.state !== "active" && state.state !== "ready") ||
    state.hasActiveRollout ||
    state.health.failed !== 0 ||
    state.health.starting !== 0 ||
    state.health.scheduling !== 0 ||
    state.health.errorCount !== 0
  ) {
    throw new Error("platform_worker_release_container_not_ready");
  }
}

/**
 * Bind the sole forward upload to the exact Container closure captured in the
 * reviewed plan. The matching read belongs immediately before upload.
 * Only startup counters can justify waiting and refreshing the authority.
 */
export async function withPlatformForwardContainerPreflight<T>(
  predecessor: PlatformContainerState,
  readCurrent: () => Promise<PlatformContainerState>,
  upload: () => Promise<T>,
  refreshBeforeRetry?: () => Promise<void>,
): Promise<T> {
  assertPlatformContainerComplete(predecessor);
  for (let attempt = 0; attempt <= 3; attempt++) {
    const current = await readCurrent();
    const { starting, scheduling, failed, errorCount } = current.health;
    if (
      current.id !== predecessor.id ||
      current.name !== predecessor.name ||
      current.state !== predecessor.state ||
      current.image !== predecessor.image ||
      current.version !== predecessor.version ||
      current.hasActiveRollout !== predecessor.hasActiveRollout ||
      failed !== 0 ||
      errorCount !== 0 ||
      !nonNegativeInteger(starting) ||
      !nonNegativeInteger(scheduling)
    ) break;
    if (starting === 0 && scheduling === 0) return upload();
    if (!refreshBeforeRetry || attempt === 3) break;
    await refreshBeforeRetry();
  }
  throw new Error("platform_worker_release_predecessor_container_drift");
}

export function assertPlatformRestoreCandidate(
  state: PlatformContainerState,
  predecessor: PlatformContainerState,
  forwardImage: string,
): void {
  if (
    state.id !== predecessor.id ||
    state.name !== predecessor.name
  ) {
    throw new Error("platform_worker_restore_container_identity_changed");
  }
  if (
    !RUNNER_IMAGE.test(forwardImage) ||
    (state.image !== forwardImage && state.image !== predecessor.image)
  ) {
    throw new Error("platform_worker_restore_container_image_changed");
  }
}

async function waitForPlatformContainer(
  configPath: string,
  environment: PlatformEnvironment,
  expectedImage: string,
  command: PlatformReleaseCommand = requiredCommand,
  predecessor?: PlatformContainerState,
): Promise<PlatformContainerState> {
  return waitForPlatformContainerReadback(
    expectedImage,
    () => readPlatformContainer(configPath, environment, command),
    Bun.sleep,
    predecessor,
  );
}

export async function waitForPlatformContainerReadback(
  expectedImage: string,
  read: () => Promise<PlatformContainerState>,
  wait: (milliseconds: number) => Promise<void> = Bun.sleep,
  predecessor?: Pick<PlatformContainerState, "id" | "name" | "image">,
): Promise<PlatformContainerState> {
  const imageChange = predecessor && predecessor.image !== expectedImage
    ? predecessor
    : undefined;
  const normalRetryDelays = Array<number>(35).fill(5_000);
  // Allow up to the documented 15-minute instance drain plus a minute for
  // startup and readback when the reviewed plan changes the immutable image.
  const retryDelays = imageChange
    ? [...normalRetryDelays, ...Array<number>(52).fill(15_000), 5_000]
    : normalRetryDelays;
  const deadline = imageChange ? performance.now() + 16 * 60_000 : Infinity;
  for (const nextDelay of [...retryDelays, undefined]) {
    try {
      const state = await read();
      if (imageChange) {
        if (
          state.id !== imageChange.id ||
          state.name !== imageChange.name ||
          (state.image !== imageChange.image && state.image !== expectedImage)
        ) {
          throw new Error("platform_worker_release_container_rollout_mismatch");
        }
        if (state.health.failed !== 0 || state.health.errorCount !== 0) {
          throw new Error("platform_worker_release_container_rollout_failed");
        }
      }
      assertPlatformContainerComplete(state, expectedImage);
      return state;
    } catch (error) {
      const retryable =
        error instanceof Error &&
        (error.message === "platform_worker_release_container_list_detail_mismatch" ||
          error.message === "platform_worker_release_container_not_ready");
      const remaining = Math.floor(deadline - performance.now());
      if (!retryable || nextDelay === undefined || remaining <= 0) throw error;
      await wait(Math.min(nextDelay, remaining));
      if (performance.now() >= deadline) throw error;
    }
  }
  throw new Error("platform_worker_release_container_not_ready");
}

async function waitForExactServingVersion(
  config: string,
  expectedVersionId: string,
  predecessorVersionId: string,
  command: PlatformReleaseCommand = requiredCommand,
  retry: {
    delays: readonly number[];
    wait?: (milliseconds: number) => Promise<void>;
  } = { delays: [1_000, 2_000, 3_000, 4_000, 5_000, 6_000, 7_000] },
): Promise<string> {
  const wait = retry.wait ?? Bun.sleep;
  for (const delay of [...retry.delays, undefined]) {
    const current = await readServingVersion(config, command);
    if (current === expectedVersionId) return current;
    if (current !== predecessorVersionId) {
      throw new Error("platform_worker_release_concurrent_version");
    }
    if (delay === undefined) break;
    await wait(delay);
  }
  throw new Error("platform_worker_release_predecessor_unchanged");
}

function platformReadbackHeaders(
  environment: PlatformEnvironment,
  variables: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, string> {
  const headers: Record<string, string> = { "cache-control": "no-cache" };
  if (environment !== "staging") return headers;
  const id = variables.TAKOSUMI_STAGING_ACCESS_CLIENT_ID;
  const secret = variables.TAKOSUMI_STAGING_ACCESS_CLIENT_SECRET;
  if (id === undefined && secret === undefined) return headers;
  const headerValue = /^[\x21-\x7e]+$/u;
  if (!id || !secret || !headerValue.test(id) || !headerValue.test(secret)) {
    throw new Error("platform_worker_release_staging_access_credentials_invalid");
  }
  headers["CF-Access-Client-Id"] = id;
  headers["CF-Access-Client-Secret"] = secret;
  return headers;
}

export async function verifyPublicReadback(
  environment: PlatformEnvironment,
  expectedVersionId: string,
  fetcher: (url: string, init: RequestInit) => Promise<Response> = fetch,
  variables: Readonly<Record<string, string | undefined>> = process.env,
): Promise<void> {
  const target = platformTargetForEnvironment(environment);
  const headers = platformReadbackHeaders(environment, variables);
  for (const path of ["/", "/.well-known/takosumi"] as const) {
    let matched = false;
    for (let attempt = 1; attempt <= 8; attempt += 1) {
      try {
        const response = await fetcher(`${target.origin}${path}`, {
          headers,
          redirect: "manual",
        });
        if (
          response.status === 200 &&
          response.headers.get("x-takosumi-version-id") === expectedVersionId
        ) {
          if (path === "/") matched = true;
          else
            matched = hasHostedDiscovery(
              (await response.json()) as unknown,
              target.origin,
            );
        }
        if (matched) break;
      } catch {
        // Readback retries only; the publication is never retried.
      }
      if (attempt < 8) await Bun.sleep(attempt * 1_000);
    }
    if (!matched)
      throw new Error("platform_worker_release_public_readback_invalid");
  }
}

export function hasHostedDiscovery(value: unknown, origin: string): boolean {
  if (
    !record(value) ||
    !record(value.endpoints) ||
    !record(value.endpoints.extensions)
  ) {
    return false;
  }
  const extensions = value.endpoints.extensions;
  return (
    extensions["openai.models.v1"] === `${origin}/api/v1/ai` &&
    extensions["openai.chat-completions.v1"] === `${origin}/api/v1/ai`
  );
}

export function assertConfigTargetsSource(
  source: string,
  environment: PlatformEnvironment,
): void {
  const target = platformTargetForEnvironment(environment);
  // A realized config carries identity, not paths. `main` and the asset
  // directory are injected by this tool from the commit the config's source pin
  // names; a config that states them instead names a directory on one machine
  // and cannot say which commit it meant.
  assertPlatformReleaseConfigPathless(source);
  const name = /^name\s*=\s*"([^"]+)"\s*$/mu.exec(source)?.[1];
  const configuredEnvironment =
    /^TAKOSUMI_ENVIRONMENT\s*=\s*"([^"]+)"\s*$/mu.exec(source)?.[1];
  const services = [
    ...source.matchAll(
      /\[\[services\]\]\s+binding\s*=\s*"([^"]+)"\s+service\s*=\s*"([^"]+)"/gmu,
    ),
  ];
  const hostedServices = services.filter((entry) => entry[1] === "HOSTED");
  let hostedRouteValid = false;
  let versionMetadataValid = false;
  let requestSignalEnabled = false;
  let publicOriginAnswerValid = false;
  let handlerKeysBound = false;
  try {
    const parsed = Bun.TOML.parse(source) as Record<string, unknown>;
    const compatibilityFlags = parsed.compatibility_flags;
    requestSignalEnabled =
      Array.isArray(compatibilityFlags) &&
      compatibilityFlags.some((flag) => flag === "enable_request_signal");
    const versionMetadata = parsed.version_metadata;
    versionMetadataValid =
      record(versionMetadata) &&
      versionMetadata.binding === "TAKOSUMI_VERSION_METADATA";
    const vars = parsed.vars as Record<string, unknown> | undefined;
    const descriptors = JSON.parse(
      String(vars?.TAKOSUMI_PLATFORM_EXTENSIONS),
    ) as unknown;
    if (Array.isArray(descriptors)) {
      const hosted = descriptors.filter(
        (entry) =>
          entry &&
          typeof entry === "object" &&
          !Array.isArray(entry) &&
          (entry as Record<string, unknown>).handlerKey === "HOSTED",
      );
      const sharedAuthStagingBillingEnabled =
        environment === "staging" &&
        vars?.TAKOSUMI_SHARED_AUTH_PROFILE === "shared-account" &&
        vars?.TAKOSUMI_SHARED_AUTH_ORIGIN ===
          "https://app-staging.takosumi.com";
      const billingRouteValid =
        hosted.length === 3 &&
        sharedAuthStagingBillingEnabled &&
        hosted.some(matchesHostedWorkspaceBillingRoute);
      if (billingRouteValid) {
        // The runtime owns complete route parsing and merge policy. Apply it
        // only when admitting this new third route so legacy two-route configs
        // retain their established release validation behavior.
        platformExtensionRoutes({
          TAKOSUMI_PLATFORM_EXTENSIONS: descriptors,
          TAKOSUMI_SHARED_AUTH_PROFILE:
            vars?.TAKOSUMI_SHARED_AUTH_PROFILE as string,
          TAKOSUMI_SHARED_AUTH_ORIGIN:
            vars?.TAKOSUMI_SHARED_AUTH_ORIGIN as string,
        });
      }
      hostedRouteValid =
        (hosted.length === 2 || billingRouteValid) &&
        hosted.some(matchesHostedSponsorshipRoute) &&
        hosted.some(matchesHostedAiRoute);
      // `capsulePublicOriginFromPlatformExtensions` throws when more than one
      // route answers the public-origin question, because a Capsule has one
      // public origin and array order is not an authority for splitting it. A
      // released Worker that throws there cannot plan any Capsule needing its
      // own origin, so the release refuses the composition instead.
      const publicOriginAnswers = descriptors.filter((entry) =>
        declaresPublicInputExchange(entry)
      ).length;
      const exactLegacyBroker = hosted.some((entry) =>
        matchesHostedSponsorshipRoute(entry) && record(entry) &&
        isHostedLegacyProviderCredentialBrokerShape(entry.providerCredentialBroker)
      );
      publicOriginAnswerValid = exactLegacyBroker
        ? publicOriginAnswers === 0
        : publicOriginAnswers === 1;
      // Every descriptor dispatches through a bound service. A handlerKey with
      // no `[[services]]` binding of that exact name is an unroutable route
      // that only fails on the first real request after the upload.
      const declaredBindings = new Set(services.map((entry) => entry[1]));
      handlerKeysBound = descriptors.every(
        (entry) =>
          record(entry) &&
          typeof entry.handlerKey === "string" &&
          declaredBindings.has(entry.handlerKey),
      );
    }
  } catch {
    hostedRouteValid = false;
    publicOriginAnswerValid = false;
    handlerKeysBound = false;
  }
  if (
    name !== target.workerName ||
    configuredEnvironment !== environment ||
    hostedServices.length !== 1 ||
    hostedServices[0]?.[2] !== target.hostedService ||
    !hostedRouteValid ||
    !publicOriginAnswerValid ||
    !handlerKeysBound ||
    !versionMetadataValid ||
    !requestSignalEnabled
  ) {
    throw new Error("platform_worker_release_config_source_invalid");
  }
}

/**
 * Whether a realized descriptor claims it can answer the Capsule public-origin
 * question. Mirrors `brokerAnswersPublicOrigin` in
 * `deploy/platform/platform_extension_provider_credentials.ts`: the declaration
 * is the presence of `publicInputExchangePath`, not the capability list.
 */
function declaresPublicInputExchange(value: unknown): boolean {
  if (!record(value)) return false;
  const broker = value.providerCredentialBroker;
  return record(broker) && typeof broker.publicInputExchangePath === "string";
}

function matchesHostedSponsorshipRoute(value: unknown): boolean {
  if (!record(value)) return false;
  const legacyKeys = [
    "authDelivery", "basePath", "handlerKey", "id", "ownsPathSubtree",
    "providerCredentialBroker", "runCredential", "workspaceContext",
  ];
  const keys = Object.keys(value).sort();
  const legacy = JSON.stringify(keys) === JSON.stringify([...legacyKeys].sort());
  const inventory = JSON.stringify(keys) === JSON.stringify([
    ...legacyKeys, "capabilities", "contributions", "requestScopeRules", "selfServicePatScopes",
  ].sort()) && matchesHostedNativeResourceInventory(value);
  return (
    (legacy || inventory) &&
    value.id === "takosumi-hosted-sponsorship" &&
    value.basePath === "/api/v1/account/subscription" &&
    value.handlerKey === "HOSTED" &&
    value.authDelivery === "context" &&
    value.ownsPathSubtree === true &&
    value.workspaceContext === "query-required" &&
    matchesHostedRunCredential(value.runCredential) &&
    matchesHostedProviderCredentialBroker(value.providerCredentialBroker)
  );
}

function matchesHostedNativeResourceInventory(value: Record<string, unknown>): boolean {
  if (
    JSON.stringify(value.capabilities) !== JSON.stringify([
      "takosumi.account.subscription.v1", "hosted-resource.inventory.v1",
    ]) ||
    JSON.stringify(value.selfServicePatScopes) !== JSON.stringify(["resources:read"]) ||
    JSON.stringify(value.requestScopeRules) !== JSON.stringify([
      { path: "/resources", methods: ["GET"], requiredScopes: ["resources:read"] },
    ]) ||
    !Array.isArray(value.contributions) || value.contributions.length !== 1
  ) return false;
  const contribution = value.contributions[0];
  if (!record(contribution) ||
    contribution.id !== "takoserver-hosted-resources" ||
    contribution.slot !== "workspace.hosted-resources" ||
    contribution.href !== "/api/v1/account/subscription/resources" ||
    contribution.presentation !== "native") return false;
  try {
    // Use the runtime's existing parser for display metadata and route grammar.
    // Scope, verb, contribution identity and destination stay closed above.
    platformExtensionRoutes({ TAKOSUMI_PLATFORM_EXTENSIONS: [value] });
    return true;
  } catch {
    return false;
  }
}

function matchesHostedAiRoute(value: unknown): boolean {
  if (!record(value)) return false;
  return (
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify(
        [
          "authDelivery",
          "basePath",
          "capabilities",
          "handlerKey",
          "id",
          "ownsPathSubtree",
          "requestScopeRules",
          "selfServicePatScopes",
          "workspaceContext",
        ].sort(),
      ) &&
    value.id === "takosumi-ai" &&
    value.basePath === "/api/v1/ai" &&
    value.handlerKey === "HOSTED" &&
    value.authDelivery === "context" &&
    value.ownsPathSubtree === true &&
    value.workspaceContext === "query-optional" &&
    JSON.stringify(value.selfServicePatScopes) ===
      JSON.stringify(["ai.models.read", "ai.chat"]) &&
    JSON.stringify(value.requestScopeRules) ===
      JSON.stringify([
        {
          path: "/models",
          methods: ["GET"],
          requiredScopes: ["ai.models.read"],
        },
        {
          path: "/chat/completions",
          methods: ["POST"],
          requiredScopes: ["ai.chat"],
        },
      ]) &&
    JSON.stringify(value.capabilities) ===
      JSON.stringify(["openai.models.v1", "openai.chat-completions.v1"])
  );
}

function matchesHostedWorkspaceBillingRoute(value: unknown): boolean {
  if (!record(value)) return false;
  const exactKeys = (candidate: Record<string, unknown>, keys: readonly string[]) =>
    JSON.stringify(Object.keys(candidate).sort()) ===
    JSON.stringify([...keys].sort());
  if (
    !exactKeys(value, [
      "authDelivery",
      "authMode",
      "basePath",
      "contributions",
      "handlerKey",
      "id",
      "ownsPathSubtree",
      "workspaceContext",
    ]) ||
    value.id !== "hosted-workspace-billing" ||
    value.basePath !== "/api/v1/billing" ||
    value.handlerKey !== "HOSTED" ||
    value.authMode !== "platform" ||
    value.authDelivery !== "context" ||
    value.workspaceContext !== "query-required" ||
    value.ownsPathSubtree !== true ||
    !Array.isArray(value.contributions) ||
    value.contributions.length !== 1
  ) {
    return false;
  }
  const contribution = value.contributions[0];
  return (
    record(contribution) &&
    exactKeys(contribution, ["href", "id", "label", "labels", "presentation", "slot"]) &&
    contribution.id === "hosted-workspace-billing" &&
    contribution.slot === "workspace.billing" &&
    contribution.href === "/api/v1/billing" &&
    contribution.presentation === "link" &&
    contribution.label === "使用量と課金" &&
    record(contribution.labels) &&
    exactKeys(contribution.labels, ["en", "ja"]) &&
    contribution.labels.en === "Usage and billing" &&
    contribution.labels.ja === "使用量と課金"
  );
}

function matchesHostedRunCredential(value: unknown): boolean {
  if (!record(value)) return false;
  return (
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify(["audience", "requiredScopes"]) &&
    value.audience === "takosumi-hosted.takoform.v1" &&
    Array.isArray(value.requiredScopes) &&
    value.requiredScopes.length === 1 &&
    value.requiredScopes[0] === "takoform.run"
  );
}

/**
 * The realized sponsorship broker, pinned byte-for-byte. Renewable delivery
 * must use a second fixed Connection: flipping the existing id's installed
 * broker mode would invalidate every previously pinned static Connection.
 *
 * Public-input/runtime-input fields are an exact optional protocol bundle.
 * The existing seven-key broker keeps run-issued credentials without claiming
 * either newer capability. Ordinary BYOC does not depend on that bundle;
 * Capsules requiring those capabilities still fail closed in the runtime.
 * Never advertise the bundle before the exact Hosted backend supports it.
 */
function isHostedLegacyProviderCredentialBrokerShape(value: unknown): boolean {
  return record(value) && JSON.stringify(Object.keys(value).sort()) ===
    JSON.stringify([
      "connectionId", "displayName", "envNames", "exchangePath",
      "providerSource", "recipeId", "runCredentialSettings",
    ].sort());
}

function matchesHostedProviderCredentialBroker(value: unknown): boolean {
  if (!record(value)) return false;
  const legacyKeys = [
    "connectionId",
    "displayName",
    "envNames",
    "exchangePath",
    "providerSource",
    "publicInputCapabilities",
    "publicInputExchangePath",
    "recipeId",
    "runCredentialSettings",
    "runtimeInputs",
  ];
  const keys = Object.keys(value).sort();
  const exactLegacyShape = isHostedLegacyProviderCredentialBrokerShape(value);
  const exactProtocolShape =
    JSON.stringify(keys) === JSON.stringify([...legacyKeys].sort());
  const exactRenewableShape =
    JSON.stringify(keys) ===
    JSON.stringify([...legacyKeys, "renewableConnectionId", "renewableEnv"].sort());
  return (
    (exactLegacyShape || exactProtocolShape || exactRenewableShape) &&
    (!exactRenewableShape ||
      (value.renewableConnectionId === "conn_takoserverTakoformRenew01" &&
        matchesHostedRenewableEnvDescriptor(
          value.renewableEnv,
          value.envNames,
          value.providerSource,
        ))) &&
    (exactLegacyShape || (
      value.publicInputExchangePath === "/public-inputs/http-endpoint" &&
      Array.isArray(value.publicInputCapabilities) &&
      JSON.stringify(value.publicInputCapabilities) ===
        JSON.stringify(["http_endpoint_url"]) &&
      matchesHostedRuntimeInputs(value.runtimeInputs)
    )) &&
    value.connectionId === "conn_takoserverTakoform01" &&
    value.recipeId === "takoserver-takoform-run-v1" &&
    value.providerSource === "registry.terraform.io/tako0614/takoform" &&
    value.displayName === "Takoserver" &&
    value.exchangePath === "/provider-credentials/takoform" &&
    record(value.runCredentialSettings) &&
    JSON.stringify(value.runCredentialSettings) ===
      JSON.stringify({ requiredAvailableMinor: 2300 }) &&
    Array.isArray(value.envNames) &&
    value.envNames.length === 3 &&
    value.envNames.every(
      (name) =>
        typeof name === "string" && /^[A-Z][A-Z0-9_]{0,63}$/u.test(name),
    ) &&
    new Set(value.envNames).size === value.envNames.length
  );
}

type ReferenceProviderRenewableEnvCapability =
  (typeof REFERENCE_PROVIDER_RENEWABLE_ENV_CAPABILITIES)[number];

export function matchesHostedRenewableEnvDescriptor(
  value: unknown,
  envNames: unknown,
  providerSource: unknown,
  capabilities: readonly ReferenceProviderRenewableEnvCapability[] =
    REFERENCE_PROVIDER_RENEWABLE_ENV_CAPABILITIES,
): boolean {
  if (!record(value) || !Array.isArray(envNames) || typeof providerSource !== "string") {
    return false;
  }
  const matches = capabilities.filter(
    (capability) => capability.terraformSource.includes(providerSource),
  );
  if (matches.length !== 1) return false;
  const expected = matches[0]?.renewableEnv;
  return (
    isCredentialRecipeRenewableEnv(expected) &&
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify(
        ["fileEnvName", "minimumProviderVersion", "sourceEnvName"].sort(),
      ) &&
    value.sourceEnvName === expected.sourceEnvName &&
    value.fileEnvName === expected.fileEnvName &&
    value.minimumProviderVersion === expected.minimumProviderVersion &&
    envNames.includes(expected.sourceEnvName) &&
    !envNames.includes(expected.fileEnvName)
  );
}

/**
 * The run-scoped sensitive-input protocol descriptor, pinned exactly.
 *
 * It is value-free by contract: it names only the two provider-block arguments
 * and the exact provider version floor at which they exist. Pinning it here
 * keeps the released platform's broker Connection and this repository's own
 * reference recipe catalog on one protocol; a drifted argument name would make
 * every runtime-input plan fail with `Unsupported argument` in production.
 */
function matchesHostedRuntimeInputs(value: unknown): boolean {
  if (!record(value)) return false;
  return (
    JSON.stringify(Object.keys(value).sort()) ===
      JSON.stringify(
        [
          "contract",
          "mapArgument",
          "minimumProviderVersion",
          "nonceArgument",
        ].sort(),
      ) &&
    value.contract === "takosumi.provider-runtime-inputs/v1" &&
    value.nonceArgument === "runtime_input_nonce" &&
    value.mapArgument === "runtime_inputs" &&
    value.minimumProviderVersion === "4.0.0"
  );
}

export function remoteBranchContainsCommit(
  output: string,
  branch: string,
  commit: string,
): boolean {
  if (branch === "HEAD") return false;
  const expectedRef = `refs/heads/${branch}`;
  return output.split("\n").some((line) => {
    const fields = line.trim().split(/\s+/u);
    return fields.length === 2 && fields[0] === commit && fields[1] === expectedRef;
  });
}

/**
 * Official platform releases require clean, attached source at the exact tip
 * of its pushed branch. Staging may use a feature branch; production first
 * applies the shared production-routine class and additionally requires the
 * freshly advertised remote default branch at its exact tip.
 */
export async function assertCleanAndPushed(
  root: string = ROOT,
  environment: PlatformEnvironment = "production",
): Promise<void> {
  if (environment === "production") {
    const answer = await lineageVerdict("production-routine", { cwd: root });
    if (answer.verdict !== "accept") {
      throw new Error(
        answer.reason === "dirty-worktree"
          ? "platform_worker_release_source_dirty"
          : "platform_worker_release_source_not_pushed",
      );
    }
  } else {
    let status: string;
    try {
      status = gitAt(root, ["status", "--porcelain=v1", "--untracked-files=all"]);
    } catch {
      throw new Error("platform_worker_release_source_not_pushed");
    }
    if (status.trim()) throw new Error("platform_worker_release_source_dirty");
  }
  try {
    const commit = gitAt(root, ["--no-replace-objects", "rev-parse", "HEAD"]).trim();
    const branch = gitAt(root, ["symbolic-ref", "--quiet", "--short", "HEAD"]).trim();
    const tracked = gitAt(root, [
      "--no-replace-objects",
      "rev-parse",
      "--verify",
      `refs/remotes/origin/${branch}`,
    ]).trim();
    const remote = gitAt(root, environment === "production"
      ? ["ls-remote", "--symref", "origin", "HEAD", `refs/heads/${branch}`]
      : ["ls-remote", "--exit-code", "origin", `refs/heads/${branch}`]);
    if (!COMMIT.test(commit) || !branch || tracked !== commit ||
        !remoteBranchContainsCommit(remote, branch, commit)) {
      throw new Error("platform_worker_release_source_not_pushed");
    }
    if (environment === "production") {
      const remoteHead = parseRemoteDefaultBranch(remote);
      if (remoteHead.branch !== branch || remoteHead.commit !== commit) {
        throw new Error("platform_worker_release_source_not_pushed");
      }
    }
  } catch {
    throw new Error("platform_worker_release_source_not_pushed");
  }
}

function assertReadableConfig(path: string): void {
  const status = lstatSync(path);
  if (
    !status.isFile() ||
    status.isSymbolicLink() ||
    realpathSync(path) !== path
  ) {
    throw new Error("platform_worker_release_config_invalid");
  }
}

function readStablePhysicalBytes(path: string, errorCode: string): Uint8Array {
  try {
    return readStablePhysicalAsset(path, {});
  } catch {
    throw new Error(errorCode);
  }
}

function assertPrivateFile(path: string): void {
  assertOutsideGitWorktree(path);
  const status = lstatSync(path);
  if (
    !status.isFile() ||
    status.isSymbolicLink() ||
    status.nlink !== 1 ||
    status.uid !== process.getuid?.() ||
    (status.mode & 0o777) !== 0o600 ||
    realpathSync(path) !== path
  ) {
    throw new Error("platform_worker_release_private_file_invalid");
  }
}

function assertExternalAbsent(path: string): void {
  if (insideRoot(path))
    throw new Error("platform_worker_release_output_must_be_external");
  assertOutsideGitWorktree(path);
  const parent = dirname(path);
  const status = lstatSync(parent);
  if (
    !status.isDirectory() ||
    status.isSymbolicLink() ||
    status.uid !== process.getuid?.() ||
    (status.mode & 0o077) !== 0 ||
    realpathSync(parent) !== parent
  ) {
    throw new Error("platform_worker_release_output_parent_invalid");
  }
  try {
    lstatSync(path);
    throw new Error("platform_worker_release_output_exists");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function assertOutsideGitWorktree(path: string): void {
  let cursor = dirname(resolve(path));
  for (;;) {
    try {
      lstatSync(join(cursor, ".git"));
      throw new Error("platform_worker_release_output_must_be_globally_external");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const parent = dirname(cursor);
    if (parent === cursor) return;
    cursor = parent;
  }
}

function writePrivate(path: string, bytes: Uint8Array): void {
  const descriptor = openSync(
    path,
    constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_NOFOLLOW,
    0o600,
  );
  try {
    fchmodSync(descriptor, 0o600);
    const before = fstatSync(descriptor, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) {
      throw new Error("platform_worker_release_private_file_invalid");
    }
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    const after = fstatSync(descriptor, { bigint: true });
    const pathAfter = lstatSync(path, { bigint: true });
    if (
      !sameInodeIdentity(before, after) ||
      !samePhysicalIdentity(after, pathAfter)
    ) {
      throw new Error("platform_worker_release_private_file_invalid");
    }
  } finally {
    closeSync(descriptor);
  }
  const parent = openSync(
    dirname(path),
    constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
  );
  try {
    fsyncSync(parent);
  } finally {
    closeSync(parent);
  }
}

/** Rewrite a previously-created private file without replacing its inode. */
function rewritePrivate(path: string, bytes: Uint8Array): void {
  assertPrivateFile(path);
  const pathBefore = lstatSync(path, { bigint: true });
  const descriptor = openSync(
    path,
    constants.O_WRONLY | constants.O_TRUNC | constants.O_NOFOLLOW,
  );
  try {
    const opened = fstatSync(descriptor, { bigint: true });
    if (!sameInodeIdentity(pathBefore, opened)) {
      throw new Error("platform_worker_release_private_file_invalid");
    }
    fchmodSync(descriptor, 0o600);
    writeFileSync(descriptor, bytes);
    fsyncSync(descriptor);
    const after = fstatSync(descriptor, { bigint: true });
    const pathAfter = lstatSync(path, { bigint: true });
    if (
      !sameInodeIdentity(pathBefore, after) ||
      !sameInodeIdentity(pathBefore, pathAfter) ||
      (pathAfter.mode & 0o777n) !== 0o600n ||
      realpathSync(path) !== path
    ) {
      throw new Error("platform_worker_release_private_file_invalid");
    }
  } finally {
    closeSync(descriptor);
  }
  syncDirectory(dirname(path));
}

/** The startup poll has no stdin and shares one countdown across provider reads. */
export function runPlatformStartupRead(
  argv: readonly string[],
  timeoutMs: number,
  cwd?: string,
  environment?: Record<string, string>,
): Promise<CommandResult> {
  return requiredCommand(argv, undefined, cwd, environment, timeoutMs);
}

async function requiredCommand(
  argv: readonly string[],
  stdin?: Uint8Array,
  cwd = ROOT,
  environment = childEnvironment(),
  timeoutMs?: number,
): Promise<CommandResult> {
  const pipeDeadline = timeoutMs === undefined ? undefined : new AbortController();
  const separateGroup = pipeDeadline !== undefined && process.platform !== "win32";
  const child = Bun.spawn([...argv], {
    cwd,
    stdin: stdin === undefined ? "ignore" : "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: environment,
    detached: separateGroup,
  });
  if (stdin !== undefined) {
    if (!child.stdin)
      throw new Error("platform_worker_release_stdin_unavailable");
    child.stdin.write(stdin);
    child.stdin.end();
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    pipeDeadline?.abort();
    // The Wrangler launcher forwards SIGTERM but not SIGKILL. Stop its
    // process group, and release our pipe readers even if a child kept a pipe.
    if (separateGroup) {
      try {
        process.kill(-child.pid, "SIGKILL");
        return;
      } catch {
        // The group may already have exited.
      }
    }
    child.kill("SIGKILL");
  }, timeoutMs ?? COMMAND_TIMEOUT_MS);
  const readOutput = (stream: ReadableStream<Uint8Array>) => {
    const body = pipeDeadline
      ? stream.pipeThrough(new TransformStream<Uint8Array, Uint8Array>(), { signal: pipeDeadline.signal })
      : stream;
    return new Response(body).arrayBuffer().catch((error: unknown) => {
      if (pipeDeadline?.signal.aborted) return new ArrayBuffer(0);
      throw error;
    });
  };
  const [exitCode, stdoutBuffer, stderrBuffer] = await Promise.all([
    child.exited,
    readOutput(child.stdout),
    readOutput(child.stderr),
  ]).finally(() => clearTimeout(timer));
  const stdoutBytes = new Uint8Array(stdoutBuffer);
  const stderrBytes = new Uint8Array(stderrBuffer);
  if (
    stdoutBytes.byteLength > MAX_OUTPUT ||
    stderrBytes.byteLength > MAX_OUTPUT ||
    timedOut ||
    exitCode !== 0
  ) {
    throw platformCommandErrorFromBytes(
      argv,
      exitCode,
      timedOut,
      stdoutBytes,
      stderrBytes,
    );
  }
  return {
    exitCode,
    stdout: new TextDecoder("utf-8", { fatal: true }).decode(stdoutBytes),
    stderr: new TextDecoder("utf-8", { fatal: true }).decode(stderrBytes),
  };
}

export class PlatformCommandError extends Error {
  constructor(
    readonly command: string,
    readonly exitCode: number,
    readonly timedOut: boolean,
    readonly stdout: string,
    readonly stderr: string,
  ) {
    super(
      timedOut
        ? `${command} timed out`
        : `${command} failed with exit ${exitCode}`,
    );
    this.name = "PlatformCommandError";
  }
}

/**
 * Build the bounded diagnostic used for a failed platform command.
 *
 * The release runner receives byte buffers from Bun, whose Response helpers
 * have returned both ArrayBuffer and Uint8Array across supported versions.
 * Keeping this seam byte-oriented makes that runtime variation observable in
 * tests without exposing the command runner itself.
 */
export function platformCommandFailureDiagnostic(
  argv: readonly string[],
  exitCode: number,
  timedOut: boolean,
  stdout: ArrayBuffer | Uint8Array,
  stderr: ArrayBuffer | Uint8Array,
): Readonly<{
  code: string;
  message: string;
  command: string | null;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}> {
  return platformFailureDiagnostic(
    platformCommandErrorFromBytes(
      argv,
      exitCode,
      timedOut,
      normalizePlatformCommandBytes(stdout),
      normalizePlatformCommandBytes(stderr),
    ),
  );
}

function platformCommandErrorFromBytes(
  argv: readonly string[],
  exitCode: number,
  timedOut: boolean,
  stdoutBytes: Uint8Array,
  stderrBytes: Uint8Array,
): PlatformCommandError {
  return new PlatformCommandError(
    argv.slice(0, 4).join(" ").slice(0, 256),
    exitCode,
    timedOut,
    new TextDecoder("utf-8").decode(stdoutBytes.subarray(0, 2_048)),
    new TextDecoder("utf-8").decode(stderrBytes.subarray(0, 2_048)),
  );
}

function normalizePlatformCommandBytes(
  value: ArrayBuffer | Uint8Array,
): Uint8Array {
  return value instanceof Uint8Array ? value : new Uint8Array(value);
}

function platformFailureDiagnostic(error: unknown): Readonly<{
  code: string;
  message: string;
  command: string | null;
  exitCode: number | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}> {
  const command = error instanceof PlatformCommandError ? error : null;
  return {
    code: error instanceof Error ? error.name : "UnknownError",
    message: boundedPlatformDiagnostic(
      error instanceof Error ? error.message : String(error),
    ),
    command: command?.command ?? null,
    exitCode: command?.exitCode ?? null,
    timedOut: command?.timedOut ?? false,
    stdout: boundedPlatformDiagnostic(command?.stdout ?? ""),
    stderr: boundedPlatformDiagnostic(command?.stderr ?? ""),
  };
}

function boundedPlatformDiagnostic(value: string): string {
  return value
    .replace(/\b(?:bearer|token|secret|password)\s*[=:]\s*\S+/giu, "[REDACTED]")
    .replace(/\b(?:gh[pousr]_|sk_live_|AKIA)[0-9A-Za-z]{12,}/gu, "[REDACTED]")
    .slice(0, 2_048);
}

function git(args: readonly string[]): string {
  return gitAt(ROOT, args);
}

function gitAt(cwd: string, args: readonly string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: childEnvironment(),
  });
  if (result.exitCode !== 0)
    throw new Error("platform_worker_release_git_failed");
  return new TextDecoder("utf-8", { fatal: true }).decode(result.stdout);
}

function isAncestor(ancestor: string, descendant: string): boolean {
  const result = Bun.spawnSync(
    ["git", "--no-replace-objects", "merge-base", "--is-ancestor", ancestor, descendant],
    {
      cwd: ROOT,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: childEnvironment(),
    },
  );
  if (result.exitCode === 0) return true;
  if (result.exitCode === 1) return false;
  throw new Error("platform_worker_release_git_failed");
}

function childEnvironment(): Record<string, string> {
  const environment: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: process.env.HOME ?? "/root",
    LANG: "C.UTF-8",
    LC_ALL: "C.UTF-8",
    CI: "true",
  };
  for (const key of ["CLOUDFLARE_API_TOKEN", "CLOUDFLARE_ACCOUNT_ID"]) {
    const value = process.env[key];
    if (value !== undefined) environment[key] = value;
  }
  return environment;
}

function absolute(value: string): string {
  if (!isAbsolute(value) || resolve(value) !== value) {
    throw new Error("platform_worker_release_path_invalid");
  }
  return value;
}

function insideRoot(path: string): boolean {
  const child = relative(ROOT, path);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

function insideDirectory(path: string, root: string): boolean {
  const child = relative(root, path);
  return child === "" || (!child.startsWith("..") && !isAbsolute(child));
}

function digest(bytes: Uint8Array): string {
  return `sha256:${createHash("sha256").update(bytes).digest("hex")}`;
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fileSystemError(
  value: unknown,
  code: string,
): value is NodeJS.ErrnoException {
  return (
    value instanceof Error &&
    "code" in value &&
    (value as NodeJS.ErrnoException).code === code
  );
}

function visit(
  value: unknown,
  callback: (entry: Record<string, unknown>) => void,
): void {
  if (Array.isArray(value)) {
    for (const item of value) visit(item, callback);
    return;
  }
  if (!record(value)) return;
  callback(value);
  for (const child of Object.values(value)) visit(child, callback);
}
